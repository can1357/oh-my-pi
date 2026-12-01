import { describe, expect, it, mock } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as AIError from "../src/error";
import { type FactoryDroidGeminiOptions, streamFactoryDroidGemini } from "../src/providers/factory-droid/gemini";
import { SKIP_THOUGHT_SIGNATURE } from "../src/providers/google-shared";
import { withCredentialRedaction } from "../src/providers/transform-messages";
import type { AssistantMessage, Context, Message, Model, StopReason, ToolResultMessage } from "../src/types";
import {
	assistantTurn,
	type CapturedRequest,
	captureFetch,
	factoryModel,
	finishChunk,
	gemini,
} from "./helpers/factory-droid";
import { eventTypes, stalledFetch } from "./helpers/tai6";

type Contents = Array<{ role: string; parts: Array<Record<string, unknown>> }>;
type Part = Record<string, unknown>;

const BASE_URL = "https://api.factory.ai/api/llm/g/v1";
const TOKEN = "ghp_aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d";
const REDACTED = "[github_token_redacted]";

/** Stream one Factory Gemini turn against a capturing fetch; `context` may be a lone user prompt. */
async function run(
	context: Context | string,
	chunks: string[] = [finishChunk("STOP")],
	options: Partial<FactoryDroidGeminiOptions> = {},
	model: Model<"factory-droid-agent"> = gemini(),
): Promise<{ result: AssistantMessage; captured: CapturedRequest[]; contents: Contents }> {
	const captured: CapturedRequest[] = [];
	const result = await streamFactoryDroidGemini(
		model,
		typeof context === "string" ? { messages: [user(context)] } : context,
		{ baseUrl: BASE_URL, headers: { "x-api-provider": "google" }, fetch: captureFetch(captured, chunks), ...options },
	).result();
	return { result, captured, contents: (captured[0]?.body.contents ?? []) as Contents };
}

const user = (content: string, timestamp = 1): Message => ({ role: "user", content, timestamp });

/** One generateContent chunk carrying `parts`, optionally finished. */
function chunk(parts: Part[], finishReason?: string): string {
	return JSON.stringify({ candidates: [{ content: { parts }, ...(finishReason ? { finishReason } : {}) }] });
}

const callPart = (path: string, extra: Part = {}): Part => ({
	functionCall: { name: "Read", args: { path } },
	...extra,
});

function assistantMessage(content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}) {
	const stored = assistantTurn(content, "gemini-3.1-pro-preview");
	return { ...stored, api: "google-generative-ai", stopReason: "stop", ...overrides } satisfies AssistantMessage;
}

function toolResult(toolCallId: string, text: string, toolName = "Read"): ToolResultMessage {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp: 2 };
}

const twoCalls = assistantMessage(
	[
		{ type: "toolCall", id: "call-a", name: "Read", arguments: { path: "/a" } },
		{ type: "toolCall", id: "call-b", name: "Read", arguments: { path: "/b" } },
	],
	{ stopReason: "toolUse" },
);

const responsesOf = (contents: Contents) =>
	contents.flatMap(entry => entry.parts.filter(part => part.functionResponse));
const modelTurn = (contents: Contents) => contents.find(entry => entry.role === "model");

describe("Factory Droid gemini wire — history replay", () => {
	it.each(["google-generative-ai", "google-vertex"] as const)(
		"drops unsigned thinking and preserves signed %s history",
		async api => {
			const { result, captured, contents } = await run({
				systemPrompt: ["first block", "second block"],
				messages: [
					user("hi"),
					assistantMessage(
						[
							{ type: "thinking", thinking: "unsigned reasoning" },
							{ type: "thinking", thinking: "signed reasoning", thinkingSignature: "sig-think" },
							{ type: "toolCall", id: "signed-call", name: "Read", arguments: {}, thoughtSignature: "sig-call" },
							// The reply's signature replays on the text it signed.
							{ type: "text", text: "answer", textSignature: "text-sig" },
							{ type: "thinking", thinking: "second unsigned" },
						],
						{ api, stopReason: "toolUse" },
					),
					toolResult("signed-call", "body"),
				],
			});
			expect(result.stopReason).toBe("stop");
			expect(modelTurn(contents)?.parts).toEqual([
				{ text: "signed reasoning", thoughtSignature: "sig-think" },
				{ functionCall: { name: "Read", args: {} }, thoughtSignature: "sig-call" },
				{ text: "answer", thoughtSignature: "text-sig" },
			]);
			expect(captured[0].body.systemInstruction).toEqual({ parts: [{ text: "first block\nsecond block" }] });
		},
	);

	it("replays a text signature only to the model that signed it", async () => {
		const { contents } = await run({
			messages: [
				user("hi"),
				assistantMessage([{ type: "text", text: "other Gemini", textSignature: "other-model-sig" }], {
					provider: "google-vertex",
					api: "google-vertex",
					model: "gemini-3.8-flash",
				}),
				user("next", 2),
				assistantMessage(
					[{ type: "text", text: "Responses reply", textSignature: JSON.stringify({ v: 1, id: "msg_1" }) }],
					{ provider: "openai-codex", api: "openai-codex-responses", model: "gpt-5.5" },
				),
				user("again", 3),
			],
		});
		expect(contents.filter(entry => entry.role === "model").map(entry => entry.parts)).toEqual([
			[{ text: "other Gemini" }],
			[{ text: "Responses reply" }],
		]);
	});

	it("drops foreign wire signatures while retaining tool calls across two turns", async () => {
		const messages = [
			user("read twice"),
			assistantMessage(
				[
					{ type: "thinking", thinking: "foreign private reasoning", thinkingSignature: "anthropic-signature" },
					{ type: "toolCall", id: "foreign", name: "Read", arguments: {}, thoughtSignature: "foreign-signature" },
				],
				{ api: "anthropic-messages" },
			),
		];
		const first = await run({ messages }, [
			chunk([
				{ text: "Google reasoning", thought: true, thoughtSignature: "google-signature" },
				{ functionCall: { name: "Read", args: {} }, thoughtSignature: "google-call-signature" },
			]),
			finishChunk("STOP"),
		]);
		const second = await run({ messages: [...messages, first.result] });
		for (const { contents } of [first, second]) {
			const history = JSON.stringify(contents);
			for (const leaked of ["foreign private reasoning", "anthropic-signature", "foreign-signature"]) {
				expect(history).not.toContain(leaked);
			}
			expect(history).toContain(SKIP_THOUGHT_SIGNATURE);
		}
		expect(JSON.stringify(second.contents)).toContain("google-signature");
		expect(JSON.stringify(second.contents)).toContain("google-call-signature");
	});

	it("replays developer string and multipart messages as user turns in order", async () => {
		const { contents } = await run({
			messages: [
				{ role: "developer", content: "review instructions", timestamp: 1 },
				user("draft", 2),
				{ role: "developer", content: [{ type: "text", text: "use the new rules" }], timestamp: 3 },
			],
		});
		expect(contents).toEqual([
			{ role: "user", parts: [{ text: "review instructions" }] },
			{ role: "user", parts: [{ text: "draft" }] },
			{ role: "user", parts: [{ text: "use the new rules" }] },
		]);
	});

	it("starts a fresh block, signature included, on each thinking/text flip, even for empty thought parts", async () => {
		// Gemini 3 interleaves thought -> text -> thought; merging spans would keep only the first signature.
		const { result } = await run("hi", [
			chunk([
				{ thought: true, text: "", thoughtSignature: "sig-1" },
				{ text: "visible answer" },
				{ thought: true, text: "second think", thoughtSignature: "sig-2" },
			]),
			finishChunk("STOP"),
		]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "", thinkingSignature: "sig-1" },
			{ type: "text", text: "visible answer" },
			{ type: "thinking", thinking: "second think", thinkingSignature: "sig-2" },
		]);
		expect(result.content[1]).not.toHaveProperty("textSignature");
	});

	it("keeps the newest signature of a multiply signed thinking block and replays its text exactly", async () => {
		// Live Factory thought parts arrive unsigned; Gemini validates only function-call signatures.
		const { result } = await run("hi", [
			chunk([
				{ thought: true, text: "```thinking\n", thoughtSignature: "sig-1" },
				{ thought: true, text: "Weigh the divisors.\n```\n", thoughtSignature: "sig-2" },
				{ text: "answer" },
			]),
			finishChunk("STOP"),
		]);
		const thinking = "```thinking\nWeigh the divisors.\n```\n";
		expect(result.content[0]).toMatchObject({ type: "thinking", thinking, thinkingSignature: "sig-2" });
		const { contents } = await run({ messages: [user("hi"), result] });
		expect(modelTurn(contents)?.parts[0]).toEqual({ text: thinking, thoughtSignature: "sig-2" });
	});

	it("drops sentinel-signed thinking rather than exposing it as assistant text", async () => {
		const { contents } = await run({
			messages: [
				user("hi"),
				assistantMessage([
					{ type: "thinking", thinking: "sentinel-signed", thinkingSignature: SKIP_THOUGHT_SIGNATURE },
				]),
			],
		});
		expect(modelTurn(contents)).toBeUndefined();
	});

	it("keeps the signature Gemini sends after a reply's last text chunk", async () => {
		const { result } = await run("is 7917 prime?", [
			chunk([{ text: "**Testing primality**", thought: true }]),
			chunk([{ text: "No, 7917 is" }]),
			chunk([{ text: " not prime." }]),
			chunk([{ text: "", thoughtSignature: "reply-sig" }], "STOP"),
		]);
		expect(result.content[1]).toEqual({ type: "text", text: "No, 7917 is not prime.", textSignature: "reply-sig" });
		const { contents } = await run({ messages: [user("is 7917 prime?"), result, user("and 7921?", 2)] });
		expect(modelTurn(contents)?.parts).toEqual([{ text: "No, 7917 is not prime.", thoughtSignature: "reply-sig" }]);
	});

	it("captures thoughtSignature on tool calls and replays parallel results in one user content", async () => {
		const { result: first } = await run("read the file", [
			chunk([
				callPart("/tmp/x", { thoughtSignature: "sig-abc" }),
				callPart("/tmp/y", { thoughtSignature: "sig-def" }),
			]),
			finishChunk("STOP"),
		]);
		expect(first.stopReason).toBe("toolUse");
		const calls = first.content.filter(block => block.type === "toolCall");
		expect(calls).toMatchObject([
			{ name: "Read", thoughtSignature: "sig-abc" },
			{ name: "Read", thoughtSignature: "sig-def" },
		]);
		// The proxy 400s on a call/response part-count mismatch.
		const { contents } = await run({
			messages: [
				user("read the file"),
				first,
				toolResult(calls[0].id, "file body"),
				toolResult(calls[1].id, "other body"),
			],
		});
		expect(modelTurn(contents)?.parts.map(part => part.thoughtSignature)).toEqual(["sig-abc", "sig-def"]);
		const responseTurns = contents.filter(entry => entry.parts.some(part => part.functionResponse));
		expect(responseTurns).toHaveLength(1);
		expect(responseTurns[0].parts.map(part => part.functionResponse)).toEqual([
			{ name: "Read", response: { result: "file body" } },
			{ name: "Read", response: { result: "other body" } },
		]);
	});
});

describe("Factory Droid gemini wire — outbound normalization", () => {
	it("redacts configured credentials before they reach the wire", async () => {
		const { contents } = await withCredentialRedaction(true, () => run(`deploy with ${TOKEN}`));
		expect(JSON.stringify(contents)).not.toContain(TOKEN);
		expect(JSON.stringify(contents)).toContain(REDACTED);
	});

	it("backfills the missing result of an interrupted parallel tool call", async () => {
		const { contents } = await run({
			messages: [user("read both"), twoCalls, toolResult("call-a", "a body"), user("continue", 3)],
		});
		expect(contents.flatMap(entry => entry.parts.filter(part => part.functionCall))).toHaveLength(2);
		expect(responsesOf(contents)).toHaveLength(2);
		expect(contents.filter(entry => entry.parts.some(part => part.functionResponse))).toHaveLength(1);
	});

	it("sends parallel results stored out of call order back in call order", async () => {
		const { contents } = await run({
			messages: [user("read both"), twoCalls, toolResult("call-b", "b body"), toolResult("call-a", "a body")],
		});
		expect(responsesOf(contents).map(part => part.functionResponse)).toEqual([
			{ name: "Read", response: { result: "a body" } },
			{ name: "Read", response: { result: "b body" } },
		]);
	});

	// Responses tool results carry `call_id|item_id` composites; pairing depends on Responses provenance.
	it.each([
		{ name: "a plain call with a composite result", callId: "call_ABC", resultId: "call_ABC|fc_ITEM" },
		{ name: "a different item half", callId: "call_ABC|fc_1", resultId: "call_ABC|fc_2" },
	])("replays the real output of a Responses-origin tool call: $name", async ({ callId, resultId }) => {
		const { contents } = await run({
			messages: [
				user("read"),
				assistantMessage([{ type: "toolCall", id: callId, name: "Read", arguments: { path: "/a" } }], {
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5",
					stopReason: "toolUse",
				}),
				toolResult(resultId, "real output"),
			],
		});
		expect(responsesOf(contents)).toEqual([
			{ functionResponse: { name: "Read", response: { result: "real output" } } },
		]);
	});
});

describe("Factory Droid gemini wire — finishReason and error mapping", () => {
	const toolCallChunk = chunk([callPart("/tmp/x")]);
	const textChunk = chunk([{ text: "Hel" }]);
	const blockReason = { blockReason: "PROHIBITED_CONTENT" };
	const contentFilter = { type: "content_filter", category: "PROHIBITED_CONTENT" } as const;

	it.each<{
		name: string;
		chunks: string[];
		stopReason: StopReason;
		errorMessage?: string;
		stopDetails?: AssistantMessage["stopDetails"];
		content?: object[];
	}>([
		{
			name: "STOP finishes cleanly",
			chunks: [textChunk, finishChunk("STOP")],
			stopReason: "stop",
			content: [{ type: "text", text: "Hel" }],
		},
		{ name: "MAX_TOKENS reports length", chunks: [finishChunk("MAX_TOKENS")], stopReason: "length" },
		{
			name: "a content-filter finish is an error with a category",
			chunks: [finishChunk("SAFETY")],
			stopReason: "error",
			errorMessage: "content filters",
			stopDetails: { type: "content_filter", category: "SAFETY" },
		},
		{
			name: "promptFeedback blockReason beats a STOP finish",
			chunks: [JSON.stringify({ promptFeedback: blockReason, candidates: [{ finishReason: "STOP" }] })],
			stopReason: "error",
			errorMessage: "PROHIBITED_CONTENT",
			stopDetails: contentFilter,
		},
		{
			name: "MALFORMED_FUNCTION_CALL is an error",
			chunks: [finishChunk("MALFORMED_FUNCTION_CALL")],
			stopReason: "error",
			errorMessage: "MALFORMED_FUNCTION_CALL",
		},
		{
			name: "a tool call wins over a blocking finish",
			chunks: [toolCallChunk, finishChunk("SAFETY")],
			stopReason: "toolUse",
			content: [{ type: "toolCall", name: "Read" }],
		},
	])("$name", async ({ chunks, stopReason, errorMessage, stopDetails, content }) => {
		const { result } = await run("hi", chunks);
		expect(result.stopReason).toBe(stopReason);
		if (errorMessage) expect(result.errorMessage).toContain(errorMessage);
		expect(result.stopDetails).toEqual(stopDetails);
		if (content) expect(result.content).toMatchObject(content);
	});

	const errorFrame = (code: number, status: string) =>
		JSON.stringify({ error: { code, message: "upstream said no", status } });
	const emptyBody = mock(async () => new Response("", { status: 200 })) as unknown as typeof fetch;

	it.each<{ name: string; chunks: string[]; retriable: boolean; status?: number; fetch?: typeof fetch }>([
		{ name: "a text stream without a finishReason", chunks: [textChunk], retriable: true },
		{ name: "a functionCall stream without a finishReason", chunks: [toolCallChunk], retriable: true },
		{ name: "an empty body at EOF", chunks: [], retriable: true, fetch: emptyBody },
		{
			name: "an in-band 400",
			chunks: [textChunk, errorFrame(400, "INVALID_ARGUMENT")],
			retriable: false,
			status: 400,
		},
		{ name: "an in-band 503", chunks: [textChunk, errorFrame(503, "UNAVAILABLE")], retriable: true, status: 503 },
		{
			name: "a promptFeedback block without finishReason",
			chunks: [JSON.stringify({ promptFeedback: blockReason })],
			retriable: false,
		},
	])("$name is an error turn with its retry classification", async ({ chunks, retriable, status, fetch }) => {
		const { result } = await run("hi", chunks, fetch ? { fetch } : {});
		expect(result.stopReason).toBe("error");
		if (status) expect(result.errorStatus).toBe(status);
		else if (retriable) expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
		else expect(result.stopDetails).toEqual(contentFilter);
		const id = AIError.classifyMessage({ errorId: result.errorId, errorMessage: result.errorMessage });
		expect(AIError.retriable(id)).toBe(retriable);
	});

	it("surfaces a non-200 JSON error body as an error turn carrying the status", async () => {
		const error = {
			error: { code: 400, message: "Invalid argument: unsupported model", status: "INVALID_ARGUMENT" },
		};
		const fetchImpl = mock(async () => Response.json(error, { status: 400 })) as unknown as typeof fetch;
		const { result } = await run("hi", undefined, { fetch: fetchImpl });
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(400);
		expect(result.errorMessage).toContain("400");
		expect(result.errorMessage).toContain("Invalid argument");
	});
});

describe("Factory Droid gemini wire — usage and request options", () => {
	it("prices cached, uncached and reasoning tokens on a known-price model", async () => {
		const model = { ...gemini(), cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 3 } };
		const usageMetadata = {
			promptTokenCount: 1_000_000,
			cachedContentTokenCount: 250_000,
			candidatesTokenCount: 100_000,
			thoughtsTokenCount: 50_000,
			totalTokenCount: 1_150_000,
		};
		const finish = JSON.stringify({ candidates: [{ finishReason: "STOP" }], usageMetadata });
		const { result } = await run("hi", [chunk([{ text: "answer" }]), finish], {}, model);
		expect(result.usage).toMatchObject({
			input: 750_000,
			cacheRead: 250_000,
			output: 150_000,
			reasoningTokens: 50_000,
			totalTokens: 1_150_000,
			cost: { input: 1.5, cacheRead: 0.05, output: 1.8, cacheWrite: 0 },
		});
		expect(result.usage.cost.total).toBeCloseTo(3.35, 10);
		expect(result.ttft).toBeGreaterThanOrEqual(0);
		expect(result.ttft!).toBeLessThanOrEqual(result.duration!);
	});

	it("forwards sampling overrides and stop sequences; disabled reasoning sends includeThoughts false only", async () => {
		const sampling = { temperature: 0.25, topP: 0.8, topK: 16, stopSequences: ["END", "<stop>"] };
		const { captured } = await run("hi", undefined, { ...sampling, disableReasoning: true });
		const generation = captured[0].body.generationConfig as Record<string, unknown>;
		expect(generation).toMatchObject(sampling);
		expect(generation.thinkingConfig).toEqual({ includeThoughts: false });
	});

	it("applies a caller payload replacement and reports response and SSE metadata", async () => {
		const captured: CapturedRequest[] = [];
		const observed: { responseStatus?: number; requestId?: string | null; sse: string[] } = { sse: [] };
		const { result } = await run("hi", undefined, {
			fetch: captureFetch(captured, [finishChunk("STOP")], { "x-request-id": "gem-test-id" }),
			onPayload: payload => ({
				...(payload as object),
				generationConfig: { thinkingConfig: { includeThoughts: false } },
			}),
			onResponse: response => {
				observed.responseStatus = response.status;
				observed.requestId = response.requestId;
			},
			onSseEvent: event => {
				observed.sse.push(event.data);
				throw new Error("observer failed");
			},
		});
		expect(result.stopReason).toBe("stop");
		expect(captured[0].body.generationConfig).toEqual({ thinkingConfig: { includeThoughts: false } });
		expect(observed).toMatchObject({ responseStatus: 200, requestId: "gem-test-id" });
		expect(observed.sse).toContain(finishChunk("STOP"));
	});
});

describe("Factory Droid gemini wire — native replay policy", () => {
	const argonPolicy = { googleOmitSampling: true, googlePinMaxOutputTokens: true, googleNativeReplay: true };
	const argon = () => ({ ...gemini(), id: "gemini-4-argon", maxTokens: 65536 });
	const tools = [{ name: "Read", description: "Read", parameters: type({ path: "string" }) }];
	const argonRun = (context: Context | string, chunks?: string[]) =>
		run(context, chunks, { requestPolicy: argonPolicy }, argon());
	/** Streams one Argon turn; returns it with its tool calls. */
	async function nativeTurn(chunks: string[]) {
		const { result } = await argonRun({ messages: [user("go")], tools }, chunks);
		return { result, calls: result.content.filter(block => block.type === "toolCall") };
	}
	const replay = async (turn: AssistantMessage, ...rest: Message[]) =>
		(await argonRun({ messages: [user("go"), turn, ...rest], tools })).contents;
	const signedCall = (id: string, path: string): Part => ({
		functionCall: { id, name: "Read", args: { path } },
		thoughtSignature: "s",
	});
	/** A thought summary, then an unsigned call with Gemini's own id and an unmodeled field; no content.role. */
	const nativeChunks = [
		chunk([{ text: "Plan.", thought: true, thoughtSignature: "sig-t" }]),
		chunk([{ functionCall: { id: "fc-1", name: "Read", args: { path: "a" } }, futureField: 1 }], "STOP"),
	];

	it("sends no sampling parameters and pins the output cap to the model maximum", async () => {
		const { captured } = await run(
			"hi",
			undefined,
			{
				requestPolicy: argonPolicy,
				temperature: 0.2,
				topP: 0.5,
				topK: 8,
				reasoning: Effort.Medium,
				thinkingDialect: "level-medium",
			},
			argon(),
		);
		expect(captured[0].body.generationConfig).toEqual({
			maxOutputTokens: 65536,
			thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
		});
	});

	it.each([
		["gemini-4-neon", "xhigh"],
		["gemini-4-argon", "HIGH"],
	])("sends xhigh on %s as %s according to its effort ladder", async (id, expected) => {
		const { captured } = await run("hi", undefined, { reasoning: Effort.XHigh }, factoryModel(id));
		expect(captured[0].body.generationConfig).toMatchObject({
			thinkingConfig: { includeThoughts: true, thinkingLevel: expected },
		});
	});

	it("replays its own turn as the native content Gemini streamed, model role and call ids included", async () => {
		const { result, calls } = await nativeTurn(nativeChunks);
		const contents = await replay(result, toolResult(calls[0].id, "body"));
		expect(contents[1]).toEqual({
			role: "model",
			parts: [
				{ text: "Plan.", thought: true, thoughtSignature: "sig-t" },
				{ functionCall: { id: "fc-1", name: "Read", args: { path: "a" } }, futureField: 1 },
			],
		});
		expect(contents[2].parts[0].functionResponse).toEqual({ id: "fc-1", name: "Read", response: { result: "body" } });
	});

	it("rebuilds a rewritten turn and stamps its unsigned calls", async () => {
		const { result, calls } = await nativeTurn(nativeChunks);
		const rewritten = { ...result, content: [{ ...calls[0], arguments: { path: "b" } }] };
		const contents = await replay(rewritten, toolResult(calls[0].id, "body"), user("next", 3));
		expect(contents[1]).toEqual({
			role: "model",
			parts: [{ functionCall: { name: "Read", args: { path: "b" } }, thoughtSignature: SKIP_THOUGHT_SIGNATURE }],
		});
		expect(contents[2].parts[0].functionResponse).not.toHaveProperty("id");
	});

	it("rebuilds a native turn that credential redaction rewrites, so the secret stays off the wire", async () => {
		const { result, calls } = await nativeTurn([chunk([signedCall("fc-1", TOKEN)], "STOP")]);
		const contents = await withCredentialRedaction(true, () => replay(result, toolResult(calls[0].id, "body")));
		expect(JSON.stringify(contents)).not.toContain(TOKEN);
		expect(contents[1].parts[0]).toEqual({
			functionCall: { name: "Read", args: { path: REDACTED } },
			thoughtSignature: SKIP_THOUGHT_SIGNATURE,
		});
		expect(contents[2].parts[0].functionResponse).not.toHaveProperty("id");
	});

	it("rebuilds a native turn whose unsigned thought redaction would rewrite", async () => {
		// The rebuilt turn drops the unsigned thought, so only the native content could carry it out.
		const { result } = await nativeTurn([chunk([{ text: `use ${TOKEN}`, thought: true }, { text: "done" }], "STOP")]);
		const contents = await withCredentialRedaction(true, () => replay(result, user("next", 3)));
		expect(JSON.stringify(contents)).not.toContain(TOKEN);
		expect(contents[1]).toEqual({ role: "model", parts: [{ text: "done" }] });
	});

	it("rebuilds a native turn when normalization drops its malformed call beside a valid one", async () => {
		const { result, calls } = await nativeTurn([
			chunk([signedCall("fc-1", "a"), { functionCall: { id: "fc-bad", name: "", args: {} } }], "STOP"),
		]);
		const contents = await replay(result, ...calls.map(call => toolResult(call.id, "body", call.name)));
		expect(JSON.stringify(contents)).not.toContain("fc-");
		expect(contents.slice(1)).toEqual([
			{ role: "model", parts: [{ functionCall: { name: "Read", args: { path: "a" } }, thoughtSignature: "s" }] },
			{ role: "user", parts: [{ functionResponse: { name: "Read", response: { result: "body" } } }] },
		]);
	});

	it("sends a native turn's parallel results in call order", async () => {
		const { result, calls } = await nativeTurn([
			chunk([signedCall("fc-1", "a"), { functionCall: { id: "fc-2", name: "Read", args: { path: "b" } } }], "STOP"),
		]);
		const contents = await replay(result, toolResult(calls[1].id, "body b"), toolResult(calls[0].id, "body a"));
		expect(contents[1].parts.map(part => part.functionCall)).toEqual([
			{ id: "fc-1", name: "Read", args: { path: "a" } },
			{ id: "fc-2", name: "Read", args: { path: "b" } },
		]);
		expect(contents[2].parts.map(part => part.functionResponse)).toEqual([
			{ id: "fc-1", name: "Read", response: { result: "body a" } },
			{ id: "fc-2", name: "Read", response: { result: "body b" } },
		]);
	});

	it("records no native content for models without the policy", async () => {
		const { result } = await run({ messages: [user("go")], tools }, nativeChunks);
		expect(result.providerPayload).toBeUndefined();
	});
});

describe("Factory Droid gemini wire — stream watchdog", () => {
	it.each([
		// No complete SSE line arrives, so the first-event budget governs.
		{ name: "aborts a stalled first event", prefix: "data: ", streamFirstEventTimeoutMs: 50, sawText: false },
		// The huge first-event budget must be released after the first chunk so the 50ms idle budget governs.
		{
			name: "applies the idle budget once the first event arrived",
			prefix: `data: ${chunk([{ text: "hi" }])}\n\n`,
			streamFirstEventTimeoutMs: 60_000,
			sawText: true,
		},
	])("$name with a timeout error", async ({ prefix, streamFirstEventTimeoutMs, sawText }) => {
		const stream = streamFactoryDroidGemini(
			gemini(),
			{ messages: [user("hi")] },
			{
				baseUrl: BASE_URL,
				headers: { "x-api-provider": "google" },
				streamIdleTimeoutMs: 50,
				streamFirstEventTimeoutMs,
				fetch: stalledFetch(prefix),
			},
		);
		const events = await eventTypes(stream);
		expect(events.includes("text_delta")).toBe(sawText);
		expect(events).toContain("error");
		expect(events).not.toContain("done");
		expect((await stream.result()).errorMessage).toBeTruthy();
	});
});

describe("Factory Droid gemini wire — tool schemas and names", () => {
	const declarations = (captured: CapturedRequest[]) =>
		(captured[0].body.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>)[0]
			.functionDeclarations;
	const dotted = { description: "d", parameters: { type: "object", properties: {} } };

	it("keeps validation keywords, stringifies enums, drops everything else, never propertyOrdering", async () => {
		const parameters = {
			type: "object",
			properties: {
				summary: {
					type: "string",
					description: "Kept",
					pattern: "^[A-Z]\\S*$",
					minLength: 3,
					maxLength: 80,
					format: "regex",
				},
				level: {
					type: "number",
					minimum: 0,
					maximum: 10,
					format: "int32",
					multipleOf: 2,
					exclusiveMinimum: true,
					example: 4,
				},
				mode: { const: "fast", description: "const to enum" },
				choice: { type: "string", enum: ["low", "high"] },
				opt: { oneOf: [{ type: "string" }, { type: "null" }] },
				maybe: { type: ["string", "null"], description: "type union" },
				nested: {
					type: "object",
					additionalProperties: true,
					properties: { deep: { type: "string", pattern: "x" } },
				},
			},
			required: ["summary"],
		};
		const { captured } = await run({
			messages: [user("hi")],
			tools: [{ name: "my.tool/name", description: "A tool", parameters }],
		});
		const bodyText = JSON.stringify(captured[0].body);
		for (const dropped of [`"const"`, "propertyOrdering", "multipleOf", "exclusiveMinimum", "additionalProperties"]) {
			expect(bodyText).not.toContain(dropped);
		}
		const [declaration] = declarations(captured);
		expect(declaration.name).toBe("my_tool_name");
		expect(declaration.parameters).toMatchObject({
			properties: {
				summary: { type: "string", pattern: "^[A-Z]\\S*$", minLength: 3, maxLength: 80, format: "regex" },
				level: { type: "number", minimum: 0, maximum: 10, format: "int32", example: 4 },
				// const becomes a single-entry stringified enum.
				mode: { enum: ["fast"], description: "const to enum", type: "string" },
				choice: { type: "string", enum: ["low", "high"] },
				// oneOf-with-null and type-array unions collapse to nullable: the proto takes a single string type.
				opt: { type: "string", nullable: true },
				maybe: { type: "string", nullable: true },
				nested: { type: "object", properties: { deep: { type: "string", pattern: "x" } } },
			},
		});
	});

	it("sends canonical ArkType function parameters instead of an empty declaration", async () => {
		const parameters = type({ path: "string", "line?": "number" });
		const { captured } = await run({
			messages: [user("read")],
			tools: [{ name: "read", description: "Read", parameters }],
		});
		expect(declarations(captured)[0].parameters).toMatchObject({
			type: "object",
			required: ["path"],
			properties: { path: { type: "string" }, line: { type: "number" } },
		});
	});

	it("inlines local JSON Schema references before restricting the Gemini wire", async () => {
		const target = { type: "object", properties: { path: { type: "string", pattern: "^/" } }, required: ["path"] };
		const parameters = {
			type: "object",
			properties: { target: { $ref: "#/$defs/Target", description: "Destination" } },
			required: ["target"],
			$defs: { Target: target },
		};
		const { captured } = await run({
			messages: [user("read")],
			tools: [{ name: "read", description: "Read", parameters }],
		});
		expect(declarations(captured)[0].parameters).toEqual({
			type: "object",
			required: ["target"],
			properties: { target: { ...target, description: "Destination" } },
		});
	});

	it("sanitizes tool names on replayed functionCall and functionResponse parts", async () => {
		const { contents } = await run({
			messages: [
				user("read the file"),
				assistantMessage(
					[{ type: "toolCall", id: "call_0", name: "my.tool/name", arguments: { path: "/tmp/x" } }],
					{
						stopReason: "toolUse",
					},
				),
				toolResult("call_0", "body", "file.reader-v2"),
			],
		});
		expect(modelTurn(contents)?.parts[0]).toEqual({
			functionCall: { name: "my_tool_name", args: { path: "/tmp/x" } },
			thoughtSignature: SKIP_THOUGHT_SIGNATURE,
		});
		expect(responsesOf(contents)[0]).toMatchObject({ functionResponse: { name: "file_reader-v2" } });
	});

	it("mints distinct tool-call IDs across turns and replays their matching results", async () => {
		const chunks = [chunk([callPart("/tmp/x")]), finishChunk("STOP")];
		const first = await run("read", chunks);
		const [firstCall] = first.result.content.filter(block => block.type === "toolCall");
		const second = await run({ messages: [user("read"), first.result, toolResult(firstCall.id, "body")] }, chunks);
		const [secondCall] = second.result.content.filter(block => block.type === "toolCall");
		expect(secondCall.id).not.toBe(firstCall.id);
		expect(second.contents.at(-2)?.parts[0]).toMatchObject(callPart("/tmp/x"));
		expect(second.contents.at(-1)?.parts[0]).toMatchObject({
			functionResponse: { name: "Read", response: { result: "body" } },
		});
	});

	it("caps long tool names at 64 characters, hash suffix included, and keeps their calls in replayed history", async () => {
		const name = "mcp__some_long_server_name__some_long_tool_name_that_exceeds_limits";
		const tool = { name, description: "long", parameters: { type: "object", properties: { a: { type: "string" } } } };
		const first = await run({ messages: [user("hi")], tools: [tool] });
		const wire = declarations(first.captured)[0].name;
		expect(wire).toMatch(/^mcp__some_long_server_name__some_long_tool_name_that_ex_[0-9a-f]{8}$/);
		expect(wire).toHaveLength(64);
		const call = { type: "toolCall" as const, id: "call_long", name, arguments: { a: "x" }, thoughtSignature: "sig" };
		const { captured, contents } = await run({
			messages: [
				user("hi"),
				assistantMessage([call], { stopReason: "toolUse" }),
				toolResult("call_long", "long result", name),
			],
			tools: [tool],
		});
		// Stable across requests, and the call and its result both survive replay.
		expect(declarations(captured)[0].name).toBe(wire);
		expect(contents[1].parts).toEqual([{ functionCall: { name: wire, args: { a: "x" } }, thoughtSignature: "sig" }]);
		expect(contents[2].parts).toEqual([{ functionResponse: { name: wire, response: { result: "long result" } } }]);
	});

	it.each([
		["my.tool", "my_tool"],
		[`mcp.${"t".repeat(69)}`, `mcp_${"t".repeat(51)}_`],
	])("returns a call to %s under the caller's tool name, not the sanitized wire name", async (name, wirePrefix) => {
		const context = { messages: [user("hi")], tools: [{ name, ...dotted }] };
		const wire = String(declarations((await run(context)).captured)[0].name);
		expect(wire.startsWith(wirePrefix)).toBe(true);
		const { result } = await run(context, [
			chunk([{ functionCall: { name: wire, args: { a: "1" } } }]),
			finishChunk("STOP"),
		]);
		expect(result.content.find(block => block.type === "toolCall")).toMatchObject({ name, arguments: { a: "1" } });
	});

	it("rejects two tools that encode to the same wire name before sending", async () => {
		const { result, captured } = await run({
			messages: [user("hi")],
			tools: [
				{ name: "my.tool", ...dotted },
				{ name: "my_tool", ...dotted },
			],
		});
		expect(captured).toHaveLength(0);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain('both encode as "my_tool"');
	});
});
