import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";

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

	it("does not read a status out of a plain error cause that is the caller's own abort reason", async () => {
		// A plain transport error can wrap the caller's reason: the label must not reach the status
		// scan through the cause chain.
		const controller = new AbortController();
		const callerError = new Error("Stopped after HTTP 404");
		controller.abort(callerError);

		const fromPlainWrapper = await AIError.finalize(new Error("fetch failed", { cause: callerError }), {
			signal: controller.signal,
		});
		expect(fromPlainWrapper.stopReason).toBe("aborted");
		expect(fromPlainWrapper.message).toBe("Stopped after HTTP 404");
		expect(fromPlainWrapper.status).toBeUndefined();
		expect(fromPlainWrapper.id).toBe(0);
	});

	it("keeps a spent provider retry budget on a cancellation that wins the error race", async () => {
		const controller = new AbortController();
		controller.abort();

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

	it("keeps the provider's quota classification on a bare cancellation that wins the error race", async () => {
		const controller = new AbortController();
		controller.abort();

		// 429 is no terminal status: reduced to a bare abort, recovery would replay the exhausted credential.
		const quota = await AIError.finalize(
			new AIError.ProviderHttpError("You exceeded your current quota (type=insufficient_quota)", 429, {
				code: "insufficient_quota",
			}),
			{ signal: controller.signal },
		);
		expect(quota.stopReason).toBe("aborted");
		expect(quota.message).toBe("Request was aborted");
		expect(quota.status).toBe(429);
		expect(AIError.is(quota.id, UsageLimit)).toBe(true);
		expect(AIError.is(quota.id, AIError.Flag.Abort)).toBe(false);

		const blank = await AIError.finalize(new AIError.ProviderHttpError("", 429), {
			signal: controller.signal,
			provider: "anthropic",
		});
		expect(AIError.is(blank.id, UsageLimit)).toBe(true);
		expect(AIError.is(blank.id, AIError.Flag.Abort)).toBe(false);

		// A 429 that only throttles is not a quota: it stays a plain cancellation.
		const throttle = await AIError.finalize(new AIError.ProviderHttpError("Too many requests", 429), {
			signal: controller.signal,
		});
		expect(AIError.is(throttle.id, AIError.Flag.Abort)).toBe(true);
		expect(AIError.is(throttle.id, UsageLimit)).toBe(false);
	});

	it("keeps quota evidence beyond the OpenAI message cap when a bare cancellation wins", async () => {
		const error = await captureOpenAIHttpError(
			Response.json({ error: { message: `${"x".repeat(4096)} You exceeded your current quota` } }, { status: 429 }),
		);
		expect(error.message).not.toContain("exceeded your current quota");
		const options = {
			provider: "openai",
			rawRequestDump: { provider: "openai", api: "openai-completions", model: "gpt-test" },
			capturedErrorResponse: error.captured,
		};
		const ordinary = await AIError.finalize(error, options);
		expect(AIError.is(ordinary.id, UsageLimit)).toBe(true);

		const controller = new AbortController();
		controller.abort();
		const cancelled = await AIError.finalize(error, { ...options, signal: controller.signal });
		expect(cancelled.stopReason).toBe("aborted");
		expect(cancelled.message).toBe("Request was aborted");
		expect(cancelled.status).toBe(429);
		expect(AIError.is(cancelled.id, UsageLimit)).toBe(true);
		expect(AIError.is(cancelled.id, AIError.Flag.Abort)).toBe(false);
	});

	it.each<[string, () => AIError.ProviderHttpError]>([
		[
			"structural classification throws",
			() => {
				const error = new AIError.ProviderHttpError("You exceeded your current quota", 429);
				Object.defineProperty(error, "code", {
					get: () => {
						throw new Error("code getter exploded");
					},
				});
				return error;
			},
		],
		[
			"formatting throws",
			() =>
				new AIError.ProviderHttpError("Too many requests", 429, {
					code: "insufficient_quota",
					headers: Object.defineProperty({}, "retry-after-ms", {
						enumerable: true,
						get: () => {
							throw new Error("header getter exploded");
						},
					}) as Headers,
				}),
		],
	])("keeps the provider's quota verdict on a cancellation when %s", async (_name, build) => {
		// Only the body names the quota once the error's own fields cannot be read, and only the
		// error's own code does once formatting cannot run. Ordinary finalization classifies both,
		// so a cancellation that wins the race must reach the same verdict.
		const error = build();
		const ordinary = await AIError.finalize(error);
		expect(AIError.is(ordinary.id, UsageLimit)).toBe(true);

		const controller = new AbortController();
		controller.abort();
		const cancelled = await AIError.finalize(error, { signal: controller.signal });
		expect(cancelled.stopReason).toBe("aborted");
		expect(cancelled.message).toBe("Request was aborted");
		expect(cancelled.status).toBe(429);
		expect(AIError.is(cancelled.id, UsageLimit)).toBe(true);
		expect(AIError.is(cancelled.id, AIError.Flag.Abort)).toBe(false);
	});

	it.each<[string, () => unknown, AIError.Flag[]]>([
		[
			"AWS credentials",
			() => new AIError.AwsCredentialsError("Profile mfa requires an interactive MFA prompt", "profile"),
			[AuthFailed],
		],
		["missing API key", () => new AIError.MissingApiKeyError("openai"), [AuthFailed]],
		[
			"expired OAuth grant",
			() => new AIError.OAuthError("refresh rejected", { kind: "token-refresh", definitive: true }),
			[AuthFailed, AIError.Flag.OAuthExpiry],
		],
		["context overflow", () => new Error("prompt is too long"), [ContextOverflow]],
	])("keeps a status-less %s verdict on a bare cancellation that wins the error race", async (_name, build, flags) => {
		// No HTTP status keeps this verdict terminal: reduced to a bare abort, recovery would replay the
		// same unusable credential (or the same oversized prompt) as a reasonless cancellation.
		const controller = new AbortController();
		controller.abort();
		const result = await AIError.finalize(build(), { signal: controller.signal });
		expect(result.stopReason).toBe("aborted");
		expect(result.message).toBe("Request was aborted");
		expect(result.status).toBeUndefined();
		for (const flag of flags) expect(AIError.is(result.id, flag)).toBe(true);
		expect(AIError.is(result.id, AIError.Flag.Abort)).toBe(false);
	});

	it("reads a retry veto off the captured body on a cancellation that wins the error race", async () => {
		// The thrown message carries no transient wording: only the captured 503 body does, so the
		// structural classification is a raw status with no `Transient` for the veto to attach to.
		const error = new Error("upstream refused request");
		const options = {
			provider: "anthropic",
			rawRequestDump: { provider: "anthropic", api: "anthropic-messages" as const, model: "claude-test" },
			capturedErrorResponse: {
				status: 503,
				bodyText: "Service Unavailable",
				headers: new Headers({ "x-should-retry": "false" }),
			},
		};
		const ordinary = await AIError.finalize(error, options);
		expect(AIError.is(ordinary.id, Transient)).toBe(true);
		expect(AIError.is(ordinary.id, AIError.Flag.RetriesExhausted)).toBe(true);

		const controller = new AbortController();
		controller.abort();
		const cancelled = await AIError.finalize(error, { ...options, signal: controller.signal });
		expect(cancelled.stopReason).toBe("aborted");
		expect(cancelled.message).toBe("Request was aborted");
		expect(cancelled.status).toBe(503);
		expect(AIError.is(cancelled.id, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(AIError.is(cancelled.id, AIError.Flag.Abort)).toBe(false);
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
