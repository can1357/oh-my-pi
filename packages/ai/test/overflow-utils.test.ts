import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isContextOverflow, isPayloadRejection } from "@oh-my-pi/pi-ai/error";

function createErrorMessage(errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: Date.now(),
	};
}

describe("context overflow evidence", () => {
	it.each([429, 500])("treats an exact %i-step rejection as provider-directed overflow, not an HTTP error", steps => {
		const message = createErrorMessage(`Rebuilding this conversation would require ${steps} hidden seed steps.`);
		message.errorRequiresCompaction = true;
		const ambiguous = AIError.create(AIError.Flag.PayloadRejected | AIError.Flag.ContextOverflow);
		expect(isContextOverflow(message, 128_000)).toBe(true);
		expect(AIError.isTextAmbiguousContextOverflow(ambiguous, message, 128_000)).toBe(false);
		message.errorId = AIError.create(AIError.Flag.Transient | AIError.Flag.UsageLimit);
		expect(AIError.classifyMessage(message)).toBe(AIError.create(AIError.Flag.ContextOverflow));
	});

	it.each([
		"prompt (105522 tokens) + max tokens (25571) exceeds the context (131072); requests are never truncated",
		"prompt (131072 tokens) leaves no room to answer in the context (131072); requests are never truncated",
		"PROMPT ( 105522  TOKENS )+MAX  TOKENS( 25571 ) EXCEEDS  THE CONTEXT( 131072 )",
		"PROMPT( 131072  TOKENS ) LEAVES  NO ROOM TO ANSWER IN THE  CONTEXT ( 131072 )",
	])("recognizes Strata token-context evidence without usage: %s", detail => {
		// OpenAI HTTP status/message plus the captured envelope, without the local request-dump path.
		const errorMessage = `400 ${detail}\n${detail} (type=invalid_request_error)`;
		const message: AIError.ContextOverflowMessage = { stopReason: "error", errorMessage };
		expect(isContextOverflow(message)).toBe(true);
		const id = AIError.classifyMessage({ errorMessage, errorStatus: 400 });
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(false);
	});

	it("does not treat an output-token cap as Strata context overflow", () => {
		const errorMessage = "400 max tokens (25571) exceeds the output limit (16384)";
		expect(isContextOverflow({ stopReason: "error", errorMessage })).toBe(false);
		expect(
			AIError.is(AIError.classifyMessage({ errorMessage, errorStatus: 400 }), AIError.Flag.ContextOverflow),
		).toBe(false);
	});

	it("distinguishes transient errors from text-backed overflow when usage is missing", () => {
		const message: AIError.ContextOverflowMessage = {
			stopReason: "error",
			errorMessage: "503 service unavailable",
		};
		expect(isContextOverflow(message, 128000)).toBe(false);

		message.errorMessage = "maximum context length is 128000 tokens";
		expect(isContextOverflow(message, 128000)).toBe(true);
	});

	it("counts cached input and requires usage to exceed the context window", () => {
		const message: AIError.ContextOverflowMessage = {
			stopReason: "stop",
			usage: { input: 10, cacheRead: 50, cacheWrite: 40 },
		};
		expect(isContextOverflow(message, 100)).toBe(false);
		expect(isContextOverflow(message, 99)).toBe(true);
	});

	it("judges occupancy by contextTokens over per-turn input totals", () => {
		// Cursor grok-4.7-high turn: summed turn-end input far over the 256k
		// window, checkpoint context at ~20%.
		const usage = { input: 458_717, cacheRead: 404_992, cacheWrite: 0, contextTokens: 49_925 };
		expect(isContextOverflow({ stopReason: "stop", usage }, 256_000)).toBe(false);
		expect(isContextOverflow({ stopReason: "stop", usage: { ...usage, contextTokens: 256_001 } }, 256_000)).toBe(
			true,
		);
	});
});

describe("isContextOverflow - a rate-limit status vetoes token-cap wording", () => {
	// Bedrock's per-minute throttle reads like window excess to the text patterns;
	// flagged as overflow, the turn skips retry and the fallback chain.
	const throttle = "429 Too many tokens, please wait before trying again. (type=rate_limit_error)";

	it.each([
		{ source: "errorStatus", message: { errorMessage: throttle, errorStatus: 429 } },
		{ source: "a raw-status errorId", message: { errorMessage: throttle, errorId: 429 } },
		{ source: "the message text", message: { errorMessage: throttle } },
	])("is not overflow when the 429 comes from $source", ({ message }) => {
		expect(isContextOverflow({ stopReason: "error", ...message })).toBe(false);
		expect(AIError.is(AIError.classifyMessage(message), AIError.Flag.ContextOverflow)).toBe(false);
	});

	it("is still overflow on a 400", () => {
		const message = { errorMessage: "400 Too many tokens in the request", errorStatus: 400 };
		expect(isContextOverflow({ stopReason: "error", ...message })).toBe(true);
		expect(AIError.is(AIError.classifyMessage(message), AIError.Flag.ContextOverflow)).toBe(true);
	});
});

describe("isContextOverflow - model_context_window_exceeded", () => {
	it("detects model_context_window_exceeded in finish_reason error message", () => {
		const message = createErrorMessage("Provider finish_reason: model_context_window_exceeded");
		expect(isContextOverflow(message)).toBe(true);
	});
	it("detects empty Ollama length completion guidance", () => {
		const message = createErrorMessage(
			"Model returned no content: prompt filled the context window; raise Ollama num_ctx or shorten the prompt.",
		);
		expect(isContextOverflow(message)).toBe(true);
	});
});

describe("overflow and payload rejection wording (#9235)", () => {
	it.each([
		["413 Request Entity Too Large: payload too large for request body", false, true, undefined],
		[
			"413 request body exceeds the configured payload limit (type=invalid_request_error param=request_too_large)",
			false,
			true,
			undefined,
		],
		["request_too_large: image count exceeds the limit of 20", true, true, undefined],
		["input exceeds the limit of 200000", true, false, undefined],
		["413 Chat history exceeds the 800-message limit", true, false, 413],
		["request_too_large: prompt is too long: 300000 tokens > 200000 maximum", true, false, undefined],
		["300000 tokens exceeds the context window: request_too_large", true, false, undefined],
		["413 Payload too large: maximum context length is 100 tokens", true, false, undefined],
		["entity too large: exceeds the limit of 200000 tokens", true, false, undefined],
		["Request exceeds the maximum size allowed by this model", false, true, undefined],
		// Vertex AI's 30 MB request cap, relayed by OpenRouter for Muse Spark.
		["invalid_prompt: The message size (33281689 bytes) exceeds 30.000MB limit.", false, true, 400],
		["413 Forbidden", false, false, undefined],
		["400 (no body)", true, false, undefined],
		['400 status code: {"error":"Error from inference backend: 400 status code (no body)"}', true, false, undefined],
		["400 Bad Request: invalid API key", false, false, undefined],
		["429 status code (no body)", false, false, undefined],
		["413 status code (no body)", true, true, undefined],
		["400 status code (no body)", true, false, undefined],
	] as const)("classifies %s", (errorMessage, overflow, payloadRejected, errorStatus?) => {
		const message = { ...createErrorMessage(errorMessage), errorStatus };
		if (errorStatus) AIError.classifyMessage(message);
		expect(isContextOverflow(message)).toBe(overflow);
		expect(isPayloadRejection(message)).toBe(payloadRejected);
	});
});

describe("retriable - transient-wrapped payload rejections (#9235 review)", () => {
	it("keeps transient-wrapped payload rejections non-retryable", () => {
		const id = AIError.classifyMessage({ errorMessage: "Provider returned error: Payload Too Large" });
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(false);
	});

	it("keeps plain transport failures retryable", () => {
		const id = AIError.classifyMessage({ errorMessage: "503 service unavailable" });
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
	});
});

describe("HTTP 413 status fallback (#9235)", () => {
	it.each([
		[413, "Content Too Large", false, true],
		[413, undefined, false, true],
		[400, "Content Too Large", false, false],
		[413, "maximum context length is 128000 tokens", true, false],
		[413, "image count exceeds the limit of 20", true, true],
		[413, "request body exceeds the limit of 10 MB", undefined, true],
	] as const)("classifies %s %s", (errorStatus, errorMessage, overflow, payloadRejected) => {
		const id = AIError.classifyMessage({ errorStatus, errorMessage });
		if (overflow !== undefined) expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(overflow);
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(payloadRejected);
		if (payloadRejected) expect(AIError.retriable(id)).toBe(false);
	});

	it.each([
		["Error: maximum context length is 128000 tokens", true, false],
		["Content Too Large", false, true],
	] as const)("arbitrates status fallback across a cause link: %s", (detail, overflow, payloadRejected) => {
		const cause = Object.assign(new Error(detail), { status: 413 });
		const id = AIError.classify(new Error("Provider returned error", { cause }));
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(overflow);
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(payloadRejected);
	});

	it.each([
		["maximum context length is 128000 tokens", false],
		["image count exceeds the limit of 20", true],
	] as const)("arbitrates the early payload flag after the body arrives: %s", (detail, payloadRejected) => {
		const prefix = "HTTP 413 from http://localhost:11434/api/chat";
		const errorId = AIError.classify(new AIError.OllamaApiError(prefix, 413));
		expect(AIError.is(errorId, AIError.Flag.PayloadRejected)).toBe(true);
		const id = AIError.classifyMessage({ errorId, errorMessage: `${prefix}\n${detail}`, errorStatus: 413 });
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(payloadRejected);
	});
});

describe("isTextAmbiguousContextOverflow - dual-flag arbitration shared by fallback callers (#9235 review)", () => {
	function mediaBudgetMessage(input = 1_000) {
		const message = createErrorMessage("request_too_large: image count exceeds the limit of 20");
		message.usage.input = message.usage.totalTokens = input;
		AIError.classifyMessage(message);
		return message;
	}

	it("treats a low-usage dual-classified media budget as switchable", () => {
		const message = mediaBudgetMessage();
		expect(AIError.is(message.errorId, AIError.Flag.PayloadRejected)).toBe(true);
		expect(AIError.is(message.errorId, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.isTextAmbiguousContextOverflow(AIError.classifyMessage(message), message, 200_000)).toBe(true);
	});

	it("never treats a provider-reported token excess as ambiguous", () => {
		const message = mediaBudgetMessage(250_000);
		expect(AIError.isUsageBackedContextOverflow(message, 200_000)).toBe(true);
		expect(AIError.isTextAmbiguousContextOverflow(AIError.classifyMessage(message), message, 200_000)).toBe(false);
	});

	it("keeps pure token overflows and payload-only rejections unambiguous", () => {
		const overflowOnly = createErrorMessage("prompt is too long: 300000 tokens > 200000 maximum");
		overflowOnly.errorId = AIError.classifyMessage(overflowOnly);
		expect(AIError.isTextAmbiguousContextOverflow(overflowOnly.errorId, overflowOnly, 200_000)).toBe(false);

		const payloadOnly = createErrorMessage(
			"413 request body exceeds the configured payload limit (type=invalid_request_error param=request_too_large)",
		);
		payloadOnly.errorId = AIError.classifyMessage(payloadOnly);
		expect(AIError.is(payloadOnly.errorId, AIError.Flag.ContextOverflow)).toBe(false);
		expect(AIError.isTextAmbiguousContextOverflow(payloadOnly.errorId, payloadOnly, 200_000)).toBe(false);
	});

	it("arbitrates from flags alone when no assistant message is available", () => {
		const error = new Error("request_too_large: image count exceeds the limit of 20");
		const id = AIError.classify(error);
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(true);
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.isTextAmbiguousContextOverflow(id, undefined, 200_000)).toBe(true);
	});

	it.each([
		[400, true],
		[413, true],
		[429, false],
		[402, false],
	] as const)("classifies status %s carrying an overflow code", async (status, overflow) => {
		const error = new AIError.ProviderHttpError("request was rejected by the upstream gateway", status, {
			code: "context_length_exceeded",
		});
		const {
			id,
			status: errorStatus,
			message: errorMessage,
		} = await AIError.finalize(error, { api: "openai-responses" });
		const message = { ...createErrorMessage(errorMessage), errorId: id, errorStatus };
		expect(isContextOverflow(message)).toBe(overflow);
		if (status === 413) expect(isPayloadRejection(message)).toBe(false);
	});

	for (const httpStatus of [429, 402]) {
		it(`does not read a usage limit carried by a ${httpStatus} response with an overflow code as context overflow`, async () => {
			const error = Object.assign(new Error("You have exceeded your usage limit for this billing period"), {
				code: "context_length_exceeded",
			});
			const finalized = await AIError.finalize(error, {
				api: "openai-responses",
				capturedErrorResponse: { status: httpStatus },
			});
			expect(finalized.status).toBe(httpStatus);
			expect(AIError.is(finalized.id, AIError.Flag.ContextOverflow)).toBe(false);
		});
	}

	it("does not read a 429 wrapper whose status-less cause carries an overflow code as context overflow", () => {
		const error = new AIError.ProviderHttpError("Too Many Requests", 429, {
			cause: Object.assign(new Error("request failed"), { code: "context_length_exceeded" }),
		});
		expect(AIError.is(AIError.classify(error), AIError.Flag.ContextOverflow)).toBe(false);
	});
});
