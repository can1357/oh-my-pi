import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, FetchImpl, Message, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

type Delta = Record<string, unknown>;

const spec = {
	input: ["text"] as ("text" | "image")[],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
};
const completionsModel = (provider: string, baseUrl: string, id: string): Model<"openai-completions"> =>
	buildModel({
		...spec,
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl,
		contextWindow: 128_000,
		maxTokens: 8_192,
	});

const liteLLM = completionsModel("litellm", "http://127.0.0.1:4000/v1", "claude-test");
const kimi = completionsModel("openrouter", "https://openrouter.ai/api/v1", "moonshotai/kimi-k2");
const deepseek = completionsModel("deepseek", "https://api.deepseek.com/v1", "deepseek-v4-pro");
const ollamaDeepseek: Model<"ollama-chat"> = buildModel({
	...spec,
	id: "deepseek-v4-pro",
	name: "deepseek-v4-pro",
	api: "ollama-chat",
	provider: "ollama-cloud",
	baseUrl: "https://ollama.com",
	contextWindow: 128_000,
	maxTokens: 8_192,
});

const toolCall = {
	tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
};

function sse(deltas: Delta[], finish: string): Response {
	const chunk = (delta: Delta, finish_reason: string | null) => ({
		id: "c",
		object: "chat.completion.chunk",
		created: 0,
		choices: [{ index: 0, delta, finish_reason }],
	});
	const events = [...deltas.map(delta => chunk(delta, null)), chunk({}, finish)];
	const body = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** First request streams `deltas`; later requests answer "done" and are recorded. */
function turnFetch(deltas: Delta[], finish: string, requests: unknown[]): FetchImpl {
	let calls = 0;
	const fn = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		if (calls++ === 0) return sse(deltas, finish);
		if (typeof init?.body === "string") requests.push(JSON.parse(init.body));
		return sse([{ content: "done" }], "stop");
	};
	return Object.assign(fn, { preconnect: fetch.preconnect });
}

const complete = (model: Model<"openai-completions">, deltas: Delta[]) =>
	streamOpenAICompletions(
		model,
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{
			apiKey: "k",
			fetch: turnFetch(deltas, "stop", []),
		},
	).result();

/** Streams a tool-call turn, sends its result back to the same model, and returns the replayed turn. */
async function replayToolTurn(model: Model<"openai-completions">, deltas: Delta[]) {
	const requests: unknown[] = [];
	const fetchImpl = turnFetch([...deltas, toolCall], "tool_calls", requests);
	const user: Message = { role: "user", content: "read it", timestamp: 0 };
	const options = { apiKey: "k", fetch: fetchImpl, reasoning: "high" as const };
	const assistant = await streamOpenAICompletions(model, { messages: [user] }, options).result();
	const result: Message = {
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "read",
		content: [{ type: "text", text: "contents" }],
		isError: false,
		timestamp: 2,
	};
	await streamOpenAICompletions(model, { messages: [user, assistant, result] }, options).result();
	const messages = Reflect.get(requests[0] as object, "messages") as Record<string, unknown>[];
	const replayed = messages.find(message => message.role === "assistant");
	if (!replayed) throw new Error("replayed assistant turn missing");
	return { assistant, replayed };
}

const thinkingText = (message: AssistantMessage) =>
	message.content.flatMap(block => (block.type === "thinking" ? [block.thinking] : [])).join("");

describe("stream merger: a recovered inline section between signed fragments", () => {
	// Anthropic validates a replayed thinking block's text against its signature.
	it("keeps LiteLLM's signature on the text it signs", async () => {
		const { replayed } = await replayToolTurn(liteLLM, [
			{ thinking_blocks: [{ type: "thinking", thinking: "Signed.", signature: "" }] },
			{ content: "<think>Additional.</think>" },
			{ thinking_blocks: [{ type: "thinking", thinking: "", signature: "SIG" }] },
		]);
		expect(replayed.thinking_blocks).toEqual([{ type: "thinking", thinking: "Signed.", signature: "SIG" }]);
	});
});

describe("stream merger: a channel repeating its own text", () => {
	it.each<[string, Delta[], string]>([
		["two equal inline sections", [{ content: "<think>Read.</think><think>Read.</think>Answer." }], "Read.Read."],
		[
			"native deltas extending the previous ones around visible whitespace",
			[
				{ reasoning_content: "Read." },
				{ content: "\n" },
				{ reasoning_content: "Read more." },
				{ content: "Answer." },
			],
			"Read.Read more.",
		],
		[
			"native deltas around visible whitespace",
			[{ reasoning_content: "Read." }, { content: "\n" }, { reasoning_content: "Read." }, { content: "Answer." }],
			"Read.Read.",
		],
	])("keeps %s on Chat Completions", async (_name, deltas, thinking) => {
		expect(thinkingText(await complete(kimi, deltas))).toBe(thinking);
	});

	it("keeps two equal inline sections on Ollama", async () => {
		const lines = [
			{
				model: ollamaDeepseek.id,
				message: { role: "assistant", content: "<think>Read.</think><think>Read.</think>Done." },
				done: false,
			},
			{ model: ollamaDeepseek.id, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 },
		];
		const fetchImpl = Object.assign(
			async () => new Response(`${lines.map(line => JSON.stringify(line)).join("\n")}\n`),
			{ preconnect: fetch.preconnect },
		);
		const result = await stream(
			ollamaDeepseek,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{
				apiKey: "k",
				fetch: fetchImpl,
			},
		).result();
		expect(thinkingText(result)).toBe("Read.Read.");
	});
});

describe("stream merger: exact-replay reasoning hosts", () => {
	it("replays only the native reasoning field, not a recovered inline section", async () => {
		expect(deepseek.compat.allowsSyntheticReasoningContentForToolCalls).toBe(false);
		const { replayed } = await replayToolTurn(deepseek, [
			{ reasoning_content: "Read the file." },
			{ content: "<think>Then check the result.</think>" },
		]);
		expect(replayed.reasoning_content).toBe("Read the file.");
	});

	it("replays a native dot exactly as the host sent it", async () => {
		const { replayed } = await replayToolTurn(deepseek, [{ reasoning_content: "." }]);
		expect(replayed.reasoning_content).toBe(".");
	});
});
