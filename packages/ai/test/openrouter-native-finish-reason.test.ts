import { expect, it } from "bun:test";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { testModel, userMessage } from "./helpers/uai7";

const spec = {
	id: "google/gemini-4-argon",
	api: "openai-responses",
	reasoning: true,
	contextWindow: 1_048_576,
	maxTokens: 65_536,
} as const;
const model = testModel({ ...spec, provider: "openrouter", baseUrl: "https://openrouter.example/api/v1" });
const context = { messages: [userMessage("Continue")] };
const responseId = "gen-malformed-response";
const usage = {
	input_tokens: 100,
	output_tokens: 604,
	total_tokens: 704,
	output_tokens_details: { reasoning_tokens: 590 },
};
const requestLog = [`POST ${model.baseUrl}/responses`, `GET ${model.baseUrl}/generation?id=${responseId}`];

const generation = (reason: string, id = responseId) =>
	Response.json({ data: { id, native_finish_reason: reason, finish_reason: "stop" } });
const missing = () => new Response("not ready", { status: 404 });
const malformed = () => generation("MALFORMED_RESPONSE");
const itemDone = (item: object) => ({ type: "response.output_item.done", output_index: 0, item });

async function run({
	target = model,
	response = {},
	metadata = malformed,
	prefix = [],
	signal,
}: {
	target?: typeof model;
	response?: Record<string, unknown>;
	metadata?: (init?: RequestInit) => Response;
	prefix?: unknown[];
	signal?: AbortSignal;
} = {}) {
	const requests: string[] = [];
	const result = await streamOpenAIResponses(target, context, {
		apiKey: "test-key",
		signal,
		fetch: async (input, init) => {
			const url = String(input);
			requests.push(`${init?.method ?? "GET"} ${url}`);
			if (url === `${target.baseUrl}/generation?id=${responseId}`) return metadata(init);
			if (!url.endsWith("/responses")) throw new Error(`Unexpected request: ${url}`);
			const completed = { id: responseId, status: "completed", usage, output: [], ...response };
			const body = [...prefix, { type: "response.completed", response: completed }]
				.map(event => `data: ${JSON.stringify(event)}\n\n`)
				.join("");
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		},
	}).result();
	return { result, requests };
}

it.each([
	["metadata supplies the native reason", malformed, false],
	["metadata lags (404) with billed non-reasoning output", missing, true],
] as const)("surfaces a malformed upstream response when %s", async (_name, metadata, inferred) => {
	const { result, requests } = await run({ metadata });
	expect(result).toMatchObject({ stopReason: "error", responseId, usage: { output: 604, reasoningTokens: 590 } });
	expect(result.errorMessage).toContain("MALFORMED_RESPONSE");
	expect(result.errorMessage?.includes("inferred")).toBe(inferred);
	expect(requests).toEqual(requestLog);
});

it("rejects an explicit native failure before promoting an earlier tool call", async () => {
	const { result, requests } = await run({
		response: { native_finish_reason: "MALFORMED_FUNCTION_CALL" },
		prefix: [itemDone({ type: "function_call", id: "fc_1", call_id: "call_1", name: "write", arguments: "{}" })],
	});
	expect(result).toMatchObject({ stopReason: "error", responseId, usage: { output: 604 } });
	expect(result.errorMessage).toContain("MALFORMED_FUNCTION_CALL");
	expect(requests).toEqual(requestLog.slice(0, 1));
});

it.each<[string, () => Response, number]>([
	["metadata authentication failure", () => new Response("unauthorized", { status: 401 }), 604],
	["metadata permission failure", () => new Response("forbidden", { status: 403 }), 604],
	["metadata rate limit", () => new Response("rate limited", { status: 429 }), 604],
	["invalid diagnostic JSON", () => new Response("{"), 604],
	[
		"diagnostic network failure",
		() => {
			throw new Error("fetch failed");
		},
		604,
	],
	["unavailable metadata with reasoning-only usage", missing, 590],
	["mismatched generation", () => generation("MALFORMED_RESPONSE", "gen-unrelated"), 604],
	["unrecognized native reason", () => generation("NEW_PROVIDER_REASON"), 604],
])("preserves the empty stop without replay after %s", async (_name, metadata, output) => {
	const { result, requests } = await run({ metadata, response: { usage: { ...usage, output_tokens: output } } });
	expect(result).toMatchObject({ stopReason: "stop", usage: { output } });
	expect(result.errorMessage).toBeUndefined();
	expect(requests).toEqual(requestLog);
});

it.each([
	["MALFORMED_RESPONSE", 1],
	["UNEXPECTED_TOOL_CALL", 1],
	["network_error", 2],
] as const)("leaves terminal %s retry to the appropriate layer", async (reason, posts) => {
	const { result, requests } = await run({ response: { native_finish_reason: reason } });
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain(reason);
	expect(requests).toEqual(Array.from({ length: posts }, () => requestLog[0]));
});

it("runs generation lookup on the OpenRouter host even with another provider id", async () => {
	const target = testModel({ ...spec, provider: "custom-openrouter", baseUrl: "https://openrouter.ai/api/v1" });
	const { result, requests } = await run({ target, metadata: missing });
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain("MALFORMED_RESPONSE");
	expect(requests).toEqual([`POST ${target.baseUrl}/responses`, `GET ${target.baseUrl}/generation?id=${responseId}`]);
});

it("surfaces a native failure with only an unbilled encrypted reasoning item", async () => {
	const item = { type: "reasoning", summary: [], encrypted_content: "opaque" };
	const { result, requests } = await run({
		response: {
			output: [{ ...item, status: "completed" }],
			usage: { input_tokens: 77_000, output_tokens: 0, total_tokens: 77_000 },
		},
		prefix: [itemDone({ ...item, id: "rs_1" })],
	});
	expect(result).toMatchObject({ stopReason: "error", responseId, usage: { output: 0 } });
	expect(result.errorMessage).toContain("MALFORMED_RESPONSE");
	expect(requests).toEqual(requestLog);
});

it("does not look up metadata for signed reasoning-only progress", async () => {
	const item = { type: "reasoning", id: "rs_1", summary: [] };
	const { result, requests } = await run({
		prefix: [
			{ type: "response.output_item.added", output_index: 0, item },
			itemDone({ ...item, encrypted_content: "opaque-signature" }),
		],
	});
	expect(result.stopReason).toBe("stop");
	expect(result.content).toContainEqual(
		expect.objectContaining({ type: "thinking", thinkingSignature: expect.any(String) }),
	);
	expect(requests).toEqual(requestLog.slice(0, 1));
});

it("does not send OpenRouter generation requests to other Responses providers", async () => {
	const target = testModel({ ...spec, provider: "openai", baseUrl: "https://other.example/v1" });
	const { result, requests } = await run({ target });
	expect(result.stopReason).toBe("stop");
	expect(requests).toEqual([`POST ${target.baseUrl}/responses`]);
});

it("honors caller cancellation during diagnostic lookup", async () => {
	const controller = new AbortController();
	const { result, requests } = await run({
		signal: controller.signal,
		metadata: init => {
			controller.abort();
			init?.signal?.throwIfAborted();
			throw new Error("Expected an aborted diagnostic request");
		},
	});
	expect(result.stopReason).toBe("aborted");
	expect(requests).toEqual(requestLog);
});
