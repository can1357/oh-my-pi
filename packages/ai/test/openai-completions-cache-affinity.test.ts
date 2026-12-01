import { describe, expect, it } from "bun:test";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withOfficialVendorEndpoints } from "./helpers";
import { assistantMessage, deltaStream, recordingFetch, toolResult, userContext } from "./helpers/tai8";

withOfficialVendorEndpoints();

const responsesModel = getBundledModel<"openai-responses">("openai", "gpt-5.6");
const { compat: _compat, remoteCompaction: _remote, ...spec } = responsesModel;
const model: Model<"openai-completions"> = {
	...spec,
	api: "openai-completions",
	compat: resolveModelPolicy({ ...spec, api: "openai-completions" }).compat,
};

async function send(
	context: Context,
	options: OpenAICompletionsOptions & SimpleStreamOptions,
	simple = false,
): Promise<Record<string, unknown> & { messages: unknown[] }> {
	const fetchImpl = recordingFetch(deltaStream([{ content: "ok" }]));
	const run = simple ? streamSimple : streamOpenAICompletions;
	await run(model, context, { apiKey: "test-key", ...options, fetch: fetchImpl }).result();
	const body = fetchImpl.bodies[0];
	if (!body) throw new Error("Expected a serialized Chat Completions request");
	return body;
}

const history: Context = {
	messages: [
		{ role: "user", content: [{ type: "text", text: "stable history" }], timestamp: 0 },
		{ role: "user", content: [{ type: "text", text: "current prompt" }], timestamp: 1 },
	],
};
const marked = (messages: unknown) =>
	[...JSON.stringify(messages).matchAll(/"text":"([^"]*)","prompt_cache_breakpoint"/g)].map(match => match[1]);

describe("OpenAI Chat Completions explicit prompt cache policy", () => {
	it("leaves the wire shape unchanged when the policy is unset", async () => {
		const body = await send(history, { sessionId: "cache-key" });
		expect(body).not.toHaveProperty("prompt_cache_options");
		expect(body).not.toHaveProperty("prompt_cache_key");
	});

	it("routes explicit policy through streamSimple and marks existing text-only history", async () => {
		const body = await send(
			{
				messages: [
					{ role: "user", content: "stable history", timestamp: 0 },
					assistantMessage([{ type: "text", text: "previous answer" }]),
					{ role: "user", content: "current prompt", timestamp: 2 },
				],
			},
			{ sessionId: "cache-key", promptCache: { mode: "explicit" } },
			true,
		);

		expect(body.prompt_cache_key).toBe("cache-key");
		expect(body.prompt_cache_options).toEqual({ mode: "explicit", ttl: "30m" });
		expect(body.messages).toEqual([
			{
				role: "user",
				content: [{ type: "text", text: "stable history", prompt_cache_breakpoint: { mode: "explicit" } }],
			},
			expect.objectContaining({ role: "assistant", content: "previous answer" }),
			{
				role: "user",
				content: [{ type: "text", text: "current prompt", prompt_cache_breakpoint: { mode: "explicit" } }],
			},
		]);
	});

	describe("explicit boundaries in a tool loop", () => {
		const toolRound = (round: number): [AssistantMessage, ...Context["messages"]] => [
			assistantMessage([
				{ type: "toolCall", id: `call_${round}a`, name: "read", arguments: { path: "a" } },
				{ type: "toolCall", id: `call_${round}b`, name: "read", arguments: { path: "b" } },
			]),
			toolResult(`call_${round}a`, `round ${round} a`, { toolName: "read" }),
			toolResult(`call_${round}b`, `round ${round} b`, { toolName: "read" }),
		];
		const loop = (rounds: number): Context => ({
			systemPrompt: ["stable instructions"],
			messages: [
				{ role: "user", content: "read both files", timestamp: 0 },
				...Array.from({ length: rounds }, (_, index) => toolRound(index + 1)).flat(),
			],
		});
		const sendLoop = async (context: Context) =>
			(await send(context, { promptCache: { mode: "explicit" } }, true)).messages;

		it("marks the instructions, each user message and the end of each tool-result run", async () => {
			const context = loop(2);
			context.messages.push({ role: "user", content: "summarize", timestamp: 9 });
			expect(marked(await sendLoop(context))).toEqual([
				"stable instructions",
				"read both files",
				"round 1 b",
				"round 2 b",
				"summarize",
			]);
		});

		// Chat Completions resends the whole history: request N+1 must still mark
		// every boundary request N wrote, or explicit mode never reads a cached prefix.
		it("keeps every earlier marker byte-identical as the loop grows", async () => {
			const first = await sendLoop(loop(1));
			const next = await sendLoop(loop(2));
			expect(next.slice(0, first.length)).toEqual(first);
			expect(marked(next)).toEqual([...marked(first), "round 2 b"]);
		});
	});

	it.each([
		["leaves boundary selection automatic in implicit mode", { mode: "implicit" }],
		["places no markers when the caller opts out", { mode: "explicit", breakpoint: "none" }],
	] as const)("%s", async (_name, promptCache) => {
		const body = await send(history, { sessionId: "cache-key", promptCache });
		expect(body.prompt_cache_options).toEqual({ mode: promptCache.mode, ttl: "30m" });
		expect(JSON.stringify(body.messages)).not.toContain("prompt_cache_breakpoint");
	});

	it("rejects the Responses-only 12h lifetime before sending a request", async () => {
		const fetchImpl = recordingFetch(deltaStream([{ content: "ok" }]));
		const result = await streamOpenAICompletions(model, userContext(), {
			apiKey: "test-key",
			promptCache: { mode: "implicit", ttl: "12h" },
			fetch: fetchImpl,
		}).result();

		expect(fetchImpl.urls).toHaveLength(0);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("12h prompt caching is only available on the Responses API");
	});
});
