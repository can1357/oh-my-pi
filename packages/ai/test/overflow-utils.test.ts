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

describe("isContextOverflow/isPayloadRejection - HTTP 413 variants", () => {
	it("classifies byte/media-driven 413s as payload rejection, not overflow (#9235)", () => {
		const message = createErrorMessage("413 Request Entity Too Large: payload too large for request body");
		expect(isContextOverflow(message)).toBe(false);
		expect(isPayloadRejection(message)).toBe(true);
	});

	it("classifies ninfer-style param=request_too_large bodies as payload rejection (#9235)", () => {
		const message = createErrorMessage(
			"413 request body exceeds the configured payload limit (type=invalid_request_error param=request_too_large)",
		);
		expect(isContextOverflow(message)).toBe(false);
		expect(isPayloadRejection(message)).toBe(true);
	});

	it("keeps media-budget numeric limits carrying a payload flag (#9235 review)", () => {
		const message = createErrorMessage("request_too_large: image count exceeds the limit of 20");
		expect(isContextOverflow(message)).toBe(true);
		expect(isPayloadRejection(message)).toBe(true);
	});

	it("keeps plain numeric-limit bodies without payload phrases classified as overflow", () => {
		const message = createErrorMessage("input exceeds the limit of 200000");
		expect(isContextOverflow(message)).toBe(true);
		expect(isPayloadRejection(message)).toBe(false);
	});

	it("classifies provider chat-history count limits as overflow, not payload rejection", () => {
		const message = createErrorMessage("413 Chat history exceeds the 800-message limit");
		message.errorStatus = 413;
		AIError.classifyMessage(message);

		expect(isContextOverflow(message)).toBe(true);
		expect(isPayloadRejection(message)).toBe(false);
	});

	it("keeps request_too_large carrying token-count evidence classified as overflow", () => {
		const message = createErrorMessage("request_too_large: prompt is too long: 300000 tokens > 200000 maximum");
		expect(isContextOverflow(message)).toBe(true);
		expect(isPayloadRejection(message)).toBe(false);
	});

	it("keeps request_too_large with evidence-BEFORE token counts classified as overflow", () => {
		const message = createErrorMessage("300000 tokens exceeds the context window: request_too_large");
		expect(isContextOverflow(message)).toBe(true);
		expect(isPayloadRejection(message)).toBe(false);
	});

	it("keeps other payload phrases with token-count evidence classified as overflow", () => {
		const message = createErrorMessage("413 Payload too large: maximum context length is 100 tokens");
		expect(isContextOverflow(message)).toBe(true);
		expect(isPayloadRejection(message)).toBe(false);
	});

	it("keeps entity-too-large with token limit digits classified as overflow", () => {
		const message = createErrorMessage("entity too large: exceeds the limit of 200000 tokens");
		expect(isContextOverflow(message)).toBe(true);
		expect(isPayloadRejection(message)).toBe(false);
	});

	it("flags Anthropic 'maximum size' wording as payload rejection", () => {
		const message = createErrorMessage("Request exceeds the maximum size allowed by this model");
		expect(isPayloadRejection(message)).toBe(true);
	});

	it("does not classify unrelated 413 errors as overflow or payload rejection", () => {
		const message = createErrorMessage("413 Forbidden");
		expect(isContextOverflow(message)).toBe(false);
		expect(isPayloadRejection(message)).toBe(false);
	});
});
describe("isContextOverflow - 400/413 no-body (Cerebras, Mistral, proxy wrappers)", () => {
	it("detects '400 (no body)' without 'status code' word", () => {
		expect(isContextOverflow(createErrorMessage("400 (no body)"))).toBe(true);
	});

	// Regression: api.synthetic.new wraps upstream HF 400-no-body in a JSON envelope.
	// finalizeErrorMessage transforms the response to "400 status code: {JSON}" where
	// the JSON value contains the inner "400 status code (no body)" text.
	it('detects wrapped proxy envelope: \'400 status code: {"error":"... 400 status code (no body)"}\'', () => {
		const errorMessage = '400 status code: {"error":"Error from inference backend: 400 status code (no body)"}';
		expect(isContextOverflow(createErrorMessage(errorMessage))).toBe(true);
	});

	it("does not classify unrelated 400 errors as overflow", () => {
		expect(isContextOverflow(createErrorMessage("400 Bad Request: invalid API key"))).toBe(false);
	});

	it("does not classify 429 (rate limit) as overflow", () => {
		expect(isContextOverflow(createErrorMessage("429 status code (no body)"))).toBe(false);
	});
});

describe("isPayloadRejection - ambiguous no-body statuses", () => {
	it("co-flags bare '413 status code (no body)' as payload rejection while staying overflow", () => {
		const message = createErrorMessage("413 status code (no body)");
		expect(isContextOverflow(message)).toBe(true);
		expect(isPayloadRejection(message)).toBe(true);
	});

	it("does not co-flag bare '400 status code (no body)'", () => {
		const message = createErrorMessage("400 status code (no body)");
		expect(isContextOverflow(message)).toBe(true);
		expect(isPayloadRejection(message)).toBe(false);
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

describe("classifyMessage - status-only 413 responses (#9235 review)", () => {
	it("classifies a bare 413 status with an opaque reason phrase as payload rejection", () => {
		const id = AIError.classifyMessage({ errorStatus: 413, errorMessage: "Content Too Large" });
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(true);
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(false);
		expect(AIError.retriable(id)).toBe(false);
	});

	it("classifies a completely body-less 413 as payload rejection", () => {
		const id = AIError.classifyMessage({ errorStatus: 413 });
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(true);
	});

	it("does not promote other statuses to payload rejection", () => {
		const id = AIError.classifyMessage({ errorStatus: 400, errorMessage: "Content Too Large" });
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(false);
	});

	it("keeps token-context evidence outranking the status fallback", () => {
		const id = AIError.classifyMessage({
			errorStatus: 413,
			errorMessage: "maximum context length is 128000 tokens",
		});
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(false);
	});
	it("keeps the payload flag for a status-413 media-budget body", () => {
		const id = AIError.classifyMessage({
			errorStatus: 413,
			errorMessage: "image count exceeds the limit of 20",
		});
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(true);
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.retriable(id)).toBe(false);
	});

	it("keeps the payload flag for a status-413 byte-size body", () => {
		const id = AIError.classifyMessage({
			errorStatus: 413,
			errorMessage: "request body exceeds the limit of 10 MB",
		});
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(true);
	});
});

describe("classify - token evidence arbitrates the status fallback across cause links (#9235 review)", () => {
	it("keeps a wrapped token overflow pure when the wrapper's status comes from a nested 413", () => {
		const inner = Object.assign(new Error("Error: maximum context length is 128000 tokens"), { status: 413 });
		const id = AIError.classify(new Error("Provider returned error", { cause: inner }));
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(false);
	});

	it("keeps the status-derived payload flag for an opaque nested 413", () => {
		const inner = Object.assign(new Error("Content Too Large"), { status: 413 });
		const id = AIError.classify(new Error("Provider returned error", { cause: inner }));
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(true);
	});
});

describe("classifyMessage - final text clears the status-inferred payload bit (#9235 review)", () => {
	it("drops the pre-body payload inference once formatting attaches a token-overflow body", () => {
		const error = new AIError.OllamaApiError("HTTP 413 from http://localhost:11434/api/chat", 413);
		const earlyId = AIError.classify(error);
		expect(AIError.is(earlyId, AIError.Flag.PayloadRejected)).toBe(true);
		const id = AIError.classifyMessage({
			errorId: earlyId,
			errorMessage: "HTTP 413 from http://localhost:11434/api/chat\nmaximum context length is 128000 tokens",
			errorStatus: 413,
		});
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(false);
	});

	it("keeps the payload flag when the attached body names a media budget", () => {
		const error = new AIError.OllamaApiError("HTTP 413 from http://localhost:11434/api/chat", 413);
		const id = AIError.classifyMessage({
			errorId: AIError.classify(error),
			errorMessage: "HTTP 413 from http://localhost:11434/api/chat\nimage count exceeds the limit of 20",
			errorStatus: 413,
		});
		expect(AIError.is(id, AIError.Flag.PayloadRejected)).toBe(true);
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
	});
});

describe("isTextAmbiguousContextOverflow - dual-flag arbitration shared by fallback callers (#9235 review)", () => {
	function mediaBudgetMessage(usage?: { input: number }) {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "error",
			errorMessage: "request_too_large: image count exceeds the limit of 20",
			usage: {
				input: usage?.input ?? 1_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: usage?.input ?? 1_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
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
		const message = mediaBudgetMessage({ input: 250_000 });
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

	it("recognises a context overflow from the provider error code when the message names no overflow", async () => {
		const error = new AIError.ProviderHttpError("request was rejected by the upstream gateway", 400, {
			code: "context_length_exceeded",
		});
		const finalized = await AIError.finalize(error, { api: "openai-responses" });
		const message: AIError.ContextOverflowMessage = {
			stopReason: "error",
			errorId: finalized.id,
			errorStatus: finalized.status,
			errorMessage: finalized.message,
		};
		expect(AIError.isContextOverflow(message)).toBe(true);
	});

	for (const httpStatus of [429, 402]) {
		it(`does not read a ${httpStatus} with an overflow code as context overflow`, async () => {
			const error = new AIError.ProviderHttpError("request was rejected by the upstream gateway", httpStatus, {
				code: "context_length_exceeded",
			});
			const finalized = await AIError.finalize(error, { api: "openai-responses" });
			const message: AIError.ContextOverflowMessage = {
				stopReason: "error",
				errorId: finalized.id,
				errorStatus: finalized.status,
				errorMessage: finalized.message,
			};
			expect(AIError.isContextOverflow(message)).toBe(false);
		});
	}

	it("keeps a 413 with an overflow code an overflow, not a payload rejection", async () => {
		const error = new AIError.ProviderHttpError("request was rejected by the upstream gateway", 413, {
			code: "context_length_exceeded",
		});
		const finalized = await AIError.finalize(error, { api: "openai-responses" });
		const message = createErrorMessage(finalized.message);
		message.errorId = finalized.id;
		expect(AIError.isContextOverflow(message)).toBe(true);
		expect(AIError.isPayloadRejection(message)).toBe(false);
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
