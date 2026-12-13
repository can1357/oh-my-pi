import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";

const { AuthFailed, ContextOverflow, EmptyResponse, PayloadRejected, ThinkingLoop, Timeout, Transient, UsageLimit } =
	AIError.Flag;
const codexError = (name: string, retryable?: boolean) =>
	Object.assign(new Error("Provider stream failed"), { name, retryable });

describe("AIError.classify", () => {
	it.each<[string, Error, AIError.Flag[]]>([
		["Anthropic timeout", new AIError.AnthropicConnectionTimeoutError(), [Timeout, Transient]],
		["Anthropic connection failure", new AIError.AnthropicConnectionError(new Error("ECONNRESET")), [Transient]],
		["5xx status", new AIError.ProviderHttpError("Service Unavailable", 503), [Transient]],
		[
			"overloaded provider code",
			new AIError.ProviderHttpError("Request failed", 200, { code: "overloaded_error" }),
			[Transient],
		],
		["401 status", new AIError.ProviderHttpError("Unauthorized", 401), [AuthFailed]],
		["403 status", new AIError.ProviderHttpError("Forbidden", 403), [AuthFailed]],
		["AWS credentials", new AIError.AwsCredentialsError("opaque provider setup failure", "resolution"), [AuthFailed]],
		[
			"quota code on 429",
			new AIError.ProviderHttpError("Payment Required", 429, { code: "usage_limit_reached" }),
			[UsageLimit],
		],
		["Codex transport", codexError("CodexWebSocketTransportError"), [Transient]],
		["retryable Codex stream", codexError("CodexProviderStreamError", true), [Transient]],
	])("classifies %s structurally", (_name, error, flags) => {
		const id = AIError.classify(error);
		for (const flag of flags) expect(AIError.is(id, flag)).toBe(true);
	});

	it.each([
		["Error Code no_capacity: The system is currently experiencing high demand", true],
		["Provider is at capacity", true],
		["Insufficient capacity during peak load", true],
		["Capacity exhausted", true],
		["This model has a 128k token capacity", false],
	] as const)("classifies statusless capacity message %j with retryable=%j", (message, retryable) => {
		const id = AIError.classify(new Error(message));
		expect(AIError.is(id, Transient)).toBe(retryable);
		expect(AIError.retriable(id)).toBe(retryable);
	});

	it.each([
		["incomplete-stream", true, false],
		["empty-body", true, false],
		["empty-output", true, true],
		["output", false, false],
	] as const)("classifies provider response kind %s", (kind, retryable, emptyOutput) => {
		const id = AIError.classify(
			new AIError.ProviderResponseError("Provider response failed", { provider: "google", kind }),
		);
		expect(AIError.retriable(id)).toBe(retryable);
		expect(AIError.is(id, Transient)).toBe(retryable);
		expect(AIError.is(id, EmptyResponse)).toBe(emptyOutput);
	});

	it.each([
		[400, "unexpected EOF", false],
		[503, "unexpected EOF", true],
		[429, "eof while parsing", true],
	] as const)("keeps HTTP wrapper status %d authoritative over truncation", (status, message, retryable) => {
		const error = new AIError.ProviderHttpError("Request failed", status, { cause: new Error(message) });
		const id = AIError.classify(error);
		expect(AIError.retriable(id)).toBe(retryable);
		expect(AIError.is(id, Transient)).toBe(retryable);
	});

	it("does not retry a fatal Codex stream error", () => {
		expect(AIError.is(AIError.classify(codexError("CodexProviderStreamError", false)), Transient)).toBe(false);
	});
});

describe("AIError.finalize", () => {
	it("exposes the classified error reason and timeout flags", async () => {
		const result = await AIError.finalize(new AIError.AnthropicConnectionTimeoutError(), {});
		expect(result.stopReason).toBe("error");
		expect(AIError.is(result.id, Timeout)).toBe(true);
		expect(AIError.is(result.id, Transient)).toBe(true);
	});

	it("reports a bare caller abort consistently instead of surfacing the transport error", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await AIError.finalize(new Error("fetch failed"), { signal: controller.signal });
		expect(result.stopReason).toBe("aborted");
		expect(result.message).toBe("Request was aborted");
		expect(result.id).toBe(AIError.create(AIError.Flag.Abort));
	});

	it("keeps a provider status when a bare caller abort has no status of its own", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await AIError.finalize(new AIError.ProviderHttpError("missing model", 404), {
			signal: controller.signal,
		});

		expect(result.stopReason).toBe("aborted");
		expect(result.status).toBe(404);
		expect(result.message).toBe("Request was aborted");
	});

	it("keeps a structured provider status wrapped in an abort error after a bare caller cancel", async () => {
		const controller = new AbortController();
		controller.abort();
		const fromCause = await AIError.finalize(
			new AIError.AbortError("Stopped after HTTP 500", {
				cause: new AIError.ProviderHttpError("missing model", 404),
			}),
			{ signal: controller.signal },
		);
		expect(fromCause.stopReason).toBe("aborted");
		expect(fromCause.message).toBe("Request was aborted");
		expect(fromCause.status).toBe(404);

		const parent = new AIError.AbortError("Stopped after HTTP 500");
		Object.assign(parent, { status: 404 });
		const fromParent = await AIError.finalize(parent, { signal: controller.signal });
		expect(fromParent.stopReason).toBe("aborted");
		expect(fromParent.message).toBe("Request was aborted");
		expect(fromParent.status).toBe(404);
	});

	it("does not invent an HTTP status or raw status id from a status-looking caller abort label", async () => {
		const stringController = new AbortController();
		stringController.abort("Stopped after HTTP 404");
		const fromWrappedString = await AIError.finalize(new AIError.AbortError("Stopped after HTTP 404"), {
			signal: stringController.signal,
		});
		expect(fromWrappedString.stopReason).toBe("aborted");
		expect(fromWrappedString.message).toBe("Stopped after HTTP 404");
		expect(fromWrappedString.status).toBeUndefined();
		expect(fromWrappedString.id).toBe(0);

		const errorController = new AbortController();
		const callerError = new Error("Stopped after HTTP 404");
		errorController.abort(callerError);
		const fromCallerError = await AIError.finalize(callerError, { signal: errorController.signal });
		expect(fromCallerError.stopReason).toBe("aborted");
		expect(fromCallerError.message).toBe("Stopped after HTTP 404");
		expect(fromCallerError.status).toBeUndefined();
		expect(fromCallerError.id).toBe(0);
	});

	it("does not read a status out of a cause that is the caller's own abort reason", async () => {
		// Node's `scheduler.wait(…, { signal })` rejects with a generic AbortError whose cause is the
		// reason, and a plain transport error can wrap it the same way: the label must not reach the
		// status scan through the cause chain either.
		const controller = new AbortController();
		const callerError = new Error("Stopped after HTTP 404");
		controller.abort(callerError);

		const fromAbortWrapper = await AIError.finalize(
			new AIError.AbortError("The operation was aborted", { cause: callerError }),
			{ signal: controller.signal },
		);
		expect(fromAbortWrapper.stopReason).toBe("aborted");
		expect(fromAbortWrapper.message).toBe("Stopped after HTTP 404");
		expect(fromAbortWrapper.status).toBeUndefined();
		expect(fromAbortWrapper.id).toBe(0);

		const fromPlainWrapper = await AIError.finalize(new Error("fetch failed", { cause: callerError }), {
			signal: controller.signal,
		});
		expect(fromPlainWrapper.stopReason).toBe("aborted");
		expect(fromPlainWrapper.message).toBe("Stopped after HTTP 404");
		expect(fromPlainWrapper.status).toBeUndefined();
		expect(fromPlainWrapper.id).toBe(0);
	});

	it("keeps a provider retry veto on a cancellation that wins the error race", async () => {
		const controller = new AbortController();
		controller.abort();

		const vetoed = await AIError.finalize(
			new AIError.ProviderHttpError("Service Unavailable", 503, {
				headers: new Headers({ "x-should-retry": "false" }),
			}),
			{ signal: controller.signal },
		);
		expect(vetoed.stopReason).toBe("aborted");
		expect(vetoed.message).toBe("Request was aborted");
		expect(vetoed.status).toBe(503);
		expect(AIError.is(vetoed.id, AIError.Flag.RetriesExhausted)).toBe(true);
		// A vetoed cancellation is not a bare abort: nothing may replay it as a reasonless one.
		expect(AIError.is(vetoed.id, AIError.Flag.Abort)).toBe(false);
		expect(AIError.retriable(vetoed.id)).toBe(false);

		// The provider's own spent budget is the same veto.
		const spent = AIError.attach(
			new Error("upstream gave up after two backoffs"),
			AIError.create(AIError.Flag.Transient, AIError.Flag.RetriesExhausted),
		);
		const spentResult = await AIError.finalize(spent, { signal: controller.signal });
		expect(spentResult.stopReason).toBe("aborted");
		expect(AIError.is(spentResult.id, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(AIError.is(spentResult.id, AIError.Flag.Abort)).toBe(false);

		// A transient failure the provider did not veto stays a plain cancellation.
		const plain = await AIError.finalize(new AIError.ProviderHttpError("Service Unavailable", 503), {
			signal: controller.signal,
		});
		expect(AIError.is(plain.id, AIError.Flag.Abort)).toBe(true);
		expect(AIError.is(plain.id, AIError.Flag.RetriesExhausted)).toBe(false);
	});

	it("keeps structural flags on a caller abort error even when its message is empty", async () => {
		const controller = new AbortController();
		const reason = new AIError.StreamTimeoutError("");
		controller.abort(reason);
		const result = await AIError.finalize(reason, { signal: controller.signal });

		expect(result.stopReason).toBe("aborted");
		expect(result.message).toBe("Request was aborted");
		expect(result.status).toBeUndefined();
		expect(AIError.is(result.id, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(result.id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(result.id, AIError.Flag.Abort)).toBe(false);
	});

	it("falls back without rejecting when a caller abort reason has a throwing cause getter", async () => {
		const controller = new AbortController();
		controller.abort({
			kind: "tool-scoped-abort",
			message: "Streaming edit preview failed",
			toolCallMessages: {},
			defaultToolCallMessage: "Streaming edit preview failed",
			get cause() {
				throw new Error("getter exploded");
			},
		});

		const result = await AIError.finalize(undefined, { signal: controller.signal });
		expect(result.stopReason).toBe("aborted");
		expect(result.message).toBe("Streaming edit preview failed");
		expect(result.status).toBeUndefined();
		expect(result.id).toBe(0);
	});

	it("surfaces the HTTP status from a ProviderHttpError", async () => {
		const result = await AIError.finalize(new AIError.ProviderHttpError("Bad Gateway", 502), {});
		expect(result.status).toBe(502);
		expect(AIError.is(result.id, Transient)).toBe(true);
	});

	it("applies a captured terminal 4xx before classifying a truncation error", async () => {
		const result = await AIError.finalize(new Error("unexpected EOF"), { capturedErrorResponse: { status: 400 } });
		expect(result.status).toBe(400);
		expect(AIError.is(result.id, Transient)).toBe(false);
		expect(AIError.retriable(result.id)).toBe(false);
	});

	it("preserves nested token-overflow evidence through finalization", async () => {
		const cause = Object.assign(new Error("Error: maximum context length is 128000 tokens"), { status: 413 });
		const result = await AIError.finalize(new Error("Provider returned error", { cause }));
		expect(AIError.is(result.id, ContextOverflow)).toBe(true);
		expect(AIError.is(result.id, PayloadRejected)).toBe(false);
	});

	it("keeps an incomplete-stream error retryable after serialization and reclassification", async () => {
		const error = new AIError.ProviderResponseError("stream ended without a finish reason", {
			kind: "incomplete-stream",
		});
		const result = await AIError.finalize(error, {});
		expect(result.stopReason).toBe("error");
		expect(AIError.retriable(result.id)).toBe(true);
		expect(AIError.retriable(AIError.classifyMessage({ errorId: result.id, errorMessage: result.message }))).toBe(
			true,
		);
	});

	it("keeps a blank 429 a rotatable usage limit after describing it", async () => {
		const result = await AIError.finalize(new AIError.ProviderHttpError("", 429), { provider: "anthropic" });
		expect(result.message).toBe("anthropic request failed: HTTP 429 (no body)");
		expect(AIError.is(result.id, UsageLimit)).toBe(true);
		expect(
			AIError.isAuthRetryableError({ errorId: result.id, errorStatus: result.status, errorMessage: result.message }),
		).toBe(true);
	});

	it("keeps a blank 402 a billing cap after describing it", async () => {
		const result = await AIError.finalize(new AIError.ProviderHttpError(" ", 402), { provider: "anthropic" });
		expect(result.message).toBe("anthropic request failed: HTTP 402 (no body)");
		expect(AIError.isBillingCapUsageLimit(result.status, result.message)).toBe(true);
	});

	it("describes a blank 429 that carries a retry hint as a throttle, keeping the hint", async () => {
		const error = new AIError.ProviderHttpError("", 429, { headers: new Headers({ "retry-after": "1" }) });
		const result = await AIError.finalize(error, { provider: "anthropic" });
		expect(result.message).toBe("anthropic request failed: HTTP 429 retry-after-ms=1000");
		expect(AIError.is(result.id, UsageLimit)).toBe(false);
		expect(AIError.is(result.id, Transient)).toBe(true);
	});

	it("keeps the captured response body of a null rejection", async () => {
		const result = await AIError.finalize(null, {
			provider: "anthropic",
			rawRequestDump: { provider: "anthropic", api: "anthropic-messages", model: "claude-sonnet-4-5" },
			capturedErrorResponse: { status: 403, bodyText: "Your organization has disabled this model" },
		});
		expect(result.message).toBe("Your organization has disabled this model");
		expect(result.status).toBe(403);
	});
});

it.each([
	["The provided URL does not appear to be valid. Ensure it is correctly formatted.", true],
	["Download multimodal file timed out", true],
	["unknown field 'temperaturee' in request body", false],
] as const)("retries only flaky Aliyun gateway 400s (%s)", (message, retryable) => {
	const body = `<400> InternalError.Algo.InvalidParameter: ${message}`;
	const errorMessage = retryable
		? `400 ${body}\n${body} (type=invalid_request_error param=invalid_parameter_error)`
		: `400 invalid_request_error: ${message}`;
	expect(AIError.is(AIError.classifyMessage({ errorStatus: 400, errorMessage }), Transient)).toBe(retryable);
});

it("composes flags independently and retries transient or usage-limited errors", () => {
	const id = AIError.create(ThinkingLoop, Transient);
	expect(AIError.is(id, ThinkingLoop)).toBe(true);
	expect(AIError.is(id, Transient)).toBe(true);
	expect(AIError.is(id, Timeout)).toBe(false);
	expect(AIError.retriable(AIError.create(Transient))).toBe(true);
	expect(AIError.retriable(AIError.create(UsageLimit))).toBe(true);
});

it.each<[string | Error, boolean]>([
	[new Error("JSON Parse error: Unterminated string"), true],
	[new Error("response truncated"), true],
	["JSON Parse error: Unterminated string", true],
	["Unexpected end of JSON input", true],
	["JSON.parse: unexpected end of data at line 1 column 8", true],
	["Unexpected EOF", true],
	["EOF while parsing", true],
	["truncated", false],
	["end of file", false],
	["Unexpected token in JSON", false],
])("matches transient parse diagnostics (%s)", (input, expected) => {
	expect(AIError.isTransientStreamParseError(input)).toBe(expected);
});

describe("AIError.isSignedContentRejection (#15377)", () => {
	const mismatch = "400 invalid_request_error: compaction_content_mismatch: unexpected EOF; quota exceeded";
	it.each([
		["an Anthropic compaction mismatch, whatever wording rides along", "anthropic-messages", 400, mismatch, true],
		[
			"modified latest-turn thinking",
			"anthropic-messages",
			400,
			"messages.1.content.5: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified",
			true,
		],
		["the same text on a 429", "anthropic-messages", 429, "compaction_content_mismatch", false],
		["the same text from another API", "openai-responses", 400, mismatch, false],
	] as const)("%s", (_name, api, errorStatus, errorMessage, expected) => {
		expect(AIError.isSignedContentRejection(api, { errorStatus, errorMessage })).toBe(expected);
	});
});
