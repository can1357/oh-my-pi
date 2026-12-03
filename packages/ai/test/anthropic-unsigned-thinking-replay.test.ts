// #2005: compatible endpoints must replay unsigned thinking, while the first-party API requires signatures.
import { expect, it } from "bun:test";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import { type AnthropicOptions, convertAnthropicMessages, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { ToolUseBlockParam } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { AssistantMessage, Message, Model, ModelSpec, ToolCall } from "@oh-my-pi/pi-ai/types";
import { DEEP_LEVELS, nestedChain, nestingOf } from "./helpers/deep-nesting";
import { assistantMessage, toolResult } from "./helpers/tai8";
import { testModel, userMessage } from "./helpers/uai7";

const api = "anthropic-messages";
const provider = "custom-anthropic";
const id = "reasoning-model";
const model = (overrides: Partial<ModelSpec<typeof api>> = {}) =>
	testModel({ api, provider, id, baseUrl: "https://llm.example.com/anthropic", reasoning: true, ...overrides });
const user = userMessage("continue");
const scratch = "read the file, then edit";
const thought = { type: "thinking", thinking: scratch, thinkingSignature: "" } as const;

function assistant(content: AssistantMessage["content"], overrides?: Partial<AssistantMessage>) {
	return assistantMessage(content, { api, provider, model: id, ...overrides });
}

function replay(target: Model<typeof api>, ...messages: Message[]) {
	const thread = convertAnthropicMessages([user, ...messages], target, false);
	const content = thread.find(message => message.role === "assistant")?.content;
	if (!Array.isArray(content)) throw new Error("Expected Anthropic assistant blocks");
	return { thread, content };
}

it.each<[string, Partial<ModelSpec<typeof api>>, boolean]>([
	["an unknown reasoning endpoint", {}, true],
	[
		"a user-configured MiMo endpoint",
		{ provider: "user-custom", id: "mimo-v2.5-pro", baseUrl: "https://token-plan-sgp.xiaomimimo.com/anthropic" },
		true,
	],
	[
		"a legacy non-signing endpoint without reasoning metadata",
		{ provider: "custom", baseUrl: "https://api.deepseek.com/v1", reasoning: false },
		true,
	],
	["official Anthropic", { provider: "anthropic", baseUrl: "https://api.anthropic.com" }, false],
	["Anthropic with the base URL omitted", { provider: "anthropic", baseUrl: "" }, false],
	["an unknown non-reasoning endpoint", { reasoning: false, baseUrl: "https://plain.example.com/anthropic" }, false],
])("encodes unsigned thinking for %s", (_name, overrides, native) => {
	const target = model(overrides);
	const text = { type: "text", text: "Sure." } as const;
	const { content } = replay(target, assistant([thought, text]));
	expect(content).toEqual([
		native
			? { type: "thinking", thinking: scratch, signature: "" }
			: { type: "text", text: renderDemotedThinking(target.id, scratch) },
		text,
	]);
});

function start(options: AnthropicOptions) {
	return streamAnthropic(
		model(),
		{ systemPrompt: [], messages: [user] },
		{ apiKey: "sk-ant-test", ...options },
	).result();
}

it("requests context_management on compatible API-key thinking requests", async () => {
	let captured: unknown;
	await start({
		thinkingEnabled: true,
		signal: AbortSignal.abort(),
		onPayload: payload => {
			captured = payload;
		},
	});
	expect(captured).toMatchObject({
		thinking: { type: "enabled" },
		context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
	});
});

const writeCall = (args: ToolCall["arguments"]): ToolCall => ({
	type: "toolCall",
	id: "call_1",
	name: "write",
	arguments: args,
});

it.each(["openai-responses", api] as const)("sanitizes lone surrogates in %s tool arguments on replay", origin => {
	const broken = "broken \ud83d end";
	const turn = assistant([writeCall({ text: broken, nested: { parts: [broken] } })], {
		api: origin,
		provider: origin === api ? provider : "openai",
	});
	const { content } = replay(model(), turn);
	const call = content.find(block => block.type === "tool_use");
	expect(call).toMatchObject({ input: { text: "broken \ufffd end", nested: { parts: ["broken \ufffd end"] } } });
});

// A tool call's arguments are any JSON, and a resumed session holds them as deep as a transcript line does.
it("sanitizes a lone surrogate at the bottom of tool arguments nested 50,000 levels", () => {
	const { content } = replay(model(), assistant([writeCall(nestedChain({ text: "broken \ud83d end" }))]));
	const toolUse = content.find(block => block.type === "tool_use") as ToolUseBlockParam;
	expect(nestingOf(toolUse.input)).toEqual({ levels: DEEP_LEVELS, bottom: { text: "broken \ufffd end" } });
});

// `JSON.parse` makes `__proto__` an own key of tool arguments; a copy that assigns it sets its prototype instead.
it("keeps a __proto__ key of tool arguments when it fixes a string beside it or in it", () => {
	const replayed = (json: string) => {
		const { content } = replay(model(), assistant([writeCall(JSON.parse(json))]));
		const toolUse = content.find(block => block.type === "tool_use") as ToolUseBlockParam;
		expect(Object.getPrototypeOf(toolUse.input)).toBe(Object.prototype);
		return JSON.stringify(toolUse.input);
	};
	expect(replayed('{"__proto__":{"a":1},"text":"bad \\ud83d"}')).toBe('{"__proto__":{"a":1},"text":"bad \ufffd"}');
	expect(replayed('{"__proto__":"bad \\ud83d","text":"ok"}')).toBe('{"__proto__":"bad \ufffd","text":"ok"}');
});

it("sanitizes caller payload replacements before SDK JSON serialization", async () => {
	const text = `render \`"icon.ghost": "\\ud83d${String.fromCharCode(0xdc7b)}"\``;
	let captured: string | undefined;
	const controller = new AbortController();
	await start({
		signal: controller.signal,
		fetch: async (_input, init) => {
			const raw = init?.body;
			captured = typeof raw === "string" ? raw : new TextDecoder().decode(raw as Uint8Array);
			controller.abort();
			return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
				headers: { "content-type": "text/event-stream" },
			});
		},
		onPayload: payload => {
			const request = payload as { messages: Array<{ role: string; content: unknown }> };
			request.messages.push({
				role: "assistant",
				content: [{ type: "tool_use", id: "toolu_surrogate", name: "write", input: { text } }],
			});
			return request;
		},
	});
	expect(captured).not.toContain("\\udc7b");
	expect(captured).toContain("\ufffd");
});

it("keeps thinking paired with tool use and tool result across continuation conversion", () => {
	const id = "toolu_reasoning_1";
	const turn = assistant([thought, { type: "toolCall", id, name: "read", arguments: { path: "README.md" } }]);
	const { thread, content } = replay(model(), turn, toolResult(id, "file body", { toolName: "read" }));
	expect(thread.map(p => p.role)).toEqual(["user", "assistant", "user"]);
	expect(content).toMatchObject([
		{ type: "thinking", thinking: scratch },
		{ type: "tool_use", id },
	]);
});
