import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";

import { assistant } from "./helpers/tai7";

function message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return assistant([], { model: "claude-sonnet-4-5", stopReason: "error", ...overrides });
}

const classifyMessage = (errorMessage: string, extra?: Partial<AssistantMessage>) =>
	AIError.classifyMessage(message({ errorMessage, ...extra }));
const codex = { api: "openai-codex-responses", provider: "openai-codex" } as const;
const bodyRead = "Transport error reading Codex response body: error decoding response body";

function expectTransient(id: number | undefined, retry: boolean) {
	expect(AIError.is(id, AIError.Flag.Transient)).toBe(retry);
	expect(AIError.retriable(id)).toBe(retry);
}

describe("error-id classification", () => {
	it("composes timeout with transient", () => {
		const id = AIError.classify(new Error("provider stream stall timeout"), "anthropic-messages");
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Class)).toBe(true);
	});

	it("classifies OpenAI stream_read_error as transient", () => {
		const assistant = message({
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5",
			errorMessage: "Error Code stream_read_error: stream_read_error",
		});
		const id = AIError.classifyMessage(assistant);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
	});

	it.each([bodyRead, `Anthropic stream error (api_error): ${bodyRead}`])(
		"retries Codex HTTP body transport failures: %s",
		errorMessage => {
			const error = new AIError.ProviderResponseError(errorMessage, { provider: "anthropic", kind: "output" });
			for (const id of [
				AIError.classify(error, "anthropic-messages"),
				AIError.classifyMessage(message({ errorMessage })),
			]) {
				expectTransient(id, true);
				expect(AIError.is(id, AIError.Flag.UsageLimit)).toBe(false);
			}
			expect(AIError.isProviderRetryableError(error)).toBe(true);
			expect(AIError.isStreamReadErrorText(errorMessage)).toBe(false);
		},
	);

	it.each([400, 401, 403, 408, 429, 500])("uses HTTP %s when classifying Codex body-read diagnostics", errorStatus => {
		const error = new AIError.ProviderHttpError(bodyRead, errorStatus);
		const retry = errorStatus === 408 || errorStatus === 429 || errorStatus >= 500;
		expect(AIError.retriable(classifyMessage(bodyRead, { errorStatus }))).toBe(retry);
		expect(AIError.isProviderRetryableError(error)).toBe(retry);
		if (!retry) {
			const wrapped = new AIError.ProviderHttpError("Request rejected", errorStatus, { cause: new Error(bodyRead) });
			for (const id of [
				AIError.classify(error, "anthropic-messages"),
				AIError.classify(wrapped, "anthropic-messages"),
				classifyMessage(`${errorStatus} ${bodyRead}`),
			]) {
				expectTransient(id, false);
			}
		}
	});

	it.each([
		"error decoding response body",
		"Anthropic stream error (api_error): invalid response",
		"Failed to parse tool call arguments as JSON",
		"Anthropic stream error (authentication_error): 401 Unauthorized",
	])("does not infer a transport retry from unrelated failures: %s", errorMessage => {
		const error = new AIError.ProviderResponseError(errorMessage, { provider: "anthropic", kind: "output" });
		const id = AIError.classifyMessage(message({ errorMessage }));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(false);
		expect(AIError.retriable(id)).toBe(false);
		expect(AIError.isProviderRetryableError(error)).toBe(false);
	});

	it.each([
		["Unable to connect. Is the computer able to access the url?", true, undefined],
		["Socket is closed", true, undefined],
		["unexpected EOF", true, undefined],
		["unexpected end of json input", true, undefined],
		["eof while parsing", true, undefined],
		["HTTP 400: unexpected EOF", false, undefined],
		["400 Bad Request: eof while parsing", false, undefined],
		["unexpected EOF", false, 400],
		["unexpected EOF", true, 408],
		["unexpected EOF", true, 429],
		["truncated", false, undefined],
		["end of file", false, undefined],
		["The service is temporarily unavailable, please try again later", true, undefined],
		["Model temporarily_unavailable", true, undefined],
		["Temporary unavailable: capacity", true, undefined],
		["403 This model is temporarily unavailable on your plan", false, 403],
	] as const)("classifies supported transport wording %j as transient=%s (status %s)", (text, retry, errorStatus) => {
		expectTransient(classifyMessage(text, { errorStatus }), retry);
	});

	it.each([
		"ETIMEDOUT",
		"EPROTO",
		"ECONNRESET",
		"ECONNREFUSED",
		"ECONNABORTED",
		"EPIPE",
		"EAI_AGAIN",
		"UND_ERR_BODY_TIMEOUT",
		"UND_ERR_CLOSED",
		"UND_ERR_CONNECT_TIMEOUT",
		"UND_ERR_HEADERS_TIMEOUT",
		"UND_ERR_SOCKET",
	])("classifies relayed transport code %s as transient, not an operation timeout", code => {
		const errorMessage = `Upstream stream failed before the response completed. (transport: ${code})`;
		for (const id of [
			classifyMessage(errorMessage),
			AIError.classify(new Error(`Turn prefix summarization failed: ${errorMessage}`), "openai-completions"),
		]) {
			expectTransient(id, true);
			expect(AIError.is(id, AIError.Flag.Timeout)).toBe(false);
		}
		expect(AIError.isProviderRetryableError(new Error(errorMessage))).toBe(true);
	});

	it.each([
		"stream error: stream disconnected before completion: stream closed before response.completed",
		"Upstream response stream was interrupted",
		"Upstream stream ended before terminal chunk",
		"Client network socket disconnected before secure TLS connection was established",
		"EPROTO: The TLS handshake failed. Does the server speak TLS on this port?",
		'Codex: connection lost mid-reply (codex websocket: failed to get reader: received close frame: status = StatusServiceRestart and reason = "")',
		"codex websocket: failed to get reader: received close frame: status = StatusTryAgainLater",
		"ChatGPT: connection lost mid-reply (codex websocket: failed to get reader: failed to read frame header: local error: tls: bad record MAC)",
		"Codex: connection lost mid-reply (codex websocket: failed to get reader: failed to read frame header: EOF)",
		"ChatGPT: connection lost mid-reply (read tcp 10.0.0.1:54321->10.0.0.2:443: connection reset by peer)",
		"codex websocket: failed to get reader: received close frame: status = StatusAbnormalClosure",
		"Codex websocket transport error: websocket closed (1001)",
		"Codex websocket transport error: websocket closed (1006)",
		"Codex websocket transport error: websocket closed (1011)",
		"Codex websocket transport error: websocket closed (1012)",
		"Codex websocket transport error: websocket closed (1013)",
		"local error: tls: bad record MAC",
		"stream error: stream ID 7; INTERNAL_ERROR; received from peer",
		"http2: server sent GOAWAY",
		"read ECONNRESET",
		"write EPIPE: broken pipe",
		"error reading a body from connection",
		"httpcore.RemoteProtocolError: peer closed connection",
		"Response payload is not completed",
		"UND_ERR_SOCKET: other side closed",
	])("classifies statusless stream-drop families as transient + retryable on both paths: %s", errorMessage => {
		const id = AIError.classifyMessage(message({ errorMessage }));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
		expect(AIError.isProviderRetryableError(new Error(errorMessage))).toBe(true);
	});

	it("classifies context deadline exceeded as timeout + transient", () => {
		const errorMessage = "Post https://api.openai.com/v1/responses: context deadline exceeded";
		const id = AIError.classifyMessage(message({ errorMessage }));
		expect(AIError.is(id, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
		expect(AIError.isProviderRetryableError(new Error(errorMessage))).toBe(true);
	});

	it.each([
		"Codex websocket transport error: websocket closed (1000)",
		"Codex websocket transport error: websocket closed (1008)",
		"Codex: connection lost mid-reply (websocket closed (1008))",
		"Codex: connection lost mid-reply (websocket closed (1000))",
		"Codex: connection lost mid-reply (codex websocket: failed to get reader: received close frame: status = StatusPolicyViolation)",
		'Codex: connection lost mid-reply (codex websocket: failed to get reader: received close frame: status = StatusPolicyViolation and reason = "connection reset by peer")',
		'Codex: connection lost mid-reply (codex websocket: failed to get reader: received close frame: status = StatusNormalClosure and reason = "unexpected EOF")',
		"Codex: connection lost mid-reply (codex websocket: failed to get reader: received close frame: status = StatusNormalClosure)",
		"ChatGPT: connection lost mid-reply (401 Unauthorized)",
	])("does not infer a retry from a normal, policy, or auth close: %s", errorMessage => {
		expect(AIError.retriable(AIError.classifyMessage(message({ errorMessage })))).toBe(false);
		expect(AIError.isProviderRetryableError(new Error(errorMessage))).toBe(false);
		expect(AIError.isTransientStreamDropError(errorMessage)).toBe(false);
	});

	it("keeps peer HTTP/2 CANCEL stream resets non-retryable while retrying INTERNAL_ERROR and REFUSED_STREAM", () => {
		const cancelled = "stream error: stream ID 5; CANCEL; received from peer";
		expect(AIError.retriable(AIError.classifyMessage(message({ errorMessage: cancelled })))).toBe(false);
		expect(AIError.isProviderRetryableError(new Error(cancelled))).toBe(false);
		expect(AIError.isTransientStreamDropError(cancelled)).toBe(false);

		for (const retryable of [
			"stream error: stream ID 5; INTERNAL_ERROR; received from peer",
			"stream error: stream ID 5; REFUSED_STREAM; received from peer",
		]) {
			expect(AIError.retriable(AIError.classifyMessage(message({ errorMessage: retryable })))).toBe(true);
			expect(AIError.isProviderRetryableError(new Error(retryable))).toBe(true);
			expect(AIError.isTransientStreamDropError(retryable)).toBe(true);
		}
	});

	it("matches live ProviderResponseError incomplete-stream instances without accepting plain objects", () => {
		expect(
			AIError.isTransientStreamDropError(
				new AIError.ProviderResponseError("custom truncated stream", { kind: "incomplete-stream" }),
			),
		).toBe(true);
		expect(
			AIError.isTransientStreamDropError({
				name: "ProviderResponseError",
				kind: "incomplete-stream",
				message: "custom truncated stream",
			}),
		).toBe(false);
	});

	it("keeps TLS wire-drop phrases on a terminal 4xx terminal", () => {
		const errorMessage = "400 Bad Request: local error: tls: bad record MAC";
		const id = AIError.classifyMessage(message({ errorStatus: 400, errorMessage }));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(false);
		expect(AIError.retriable(id)).toBe(false);
		expect(AIError.isProviderRetryableError(new AIError.ProviderHttpError(errorMessage, 400))).toBe(false);
	});

	it("does not retry a TLS handshake that completed without negotiating HTTP/2", () => {
		const errorMessage =
			'Cursor run transport could not negotiate HTTP/2 with https://api2.cursor.sh: "h2 is not supported". The TLS handshake did not negotiate h2 via ALPN, typically because a TLS-intercepting proxy stripped ALPN.';
		expect(AIError.retriable(AIError.classifyMessage(message({ errorMessage })))).toBe(false);
		expect(AIError.isProviderRetryableError(new Error(errorMessage))).toBe(false);
	});

	it("retries a statusless gateway stream interruption but not a 400 rejection with the same wording", () => {
		const errorMessage = "Provider error (Dots3 Note Preview (Kilo)): stream interrupted";
		const id = AIError.classifyMessage(message({ errorMessage }));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
		expect(AIError.isProviderRetryableError(new Error(errorMessage))).toBe(true);

		const denied = AIError.classifyMessage(message({ errorMessage, errorStatus: 400 }));
		expect(AIError.retriable(denied)).toBe(false);
		expect(AIError.isProviderRetryableError(new AIError.ProviderHttpError(errorMessage, 400))).toBe(false);
	});

	it("keeps a stream-drop phrase riding on a terminal 4xx terminal", () => {
		const errorMessage = "stream closed before response.completed";
		const id = AIError.classifyMessage(message({ errorStatus: 400, errorMessage }));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(false);
		expect(AIError.retriable(id)).toBe(false);
		expect(AIError.isProviderRetryableError(new AIError.ProviderHttpError(errorMessage, 400))).toBe(false);
	});

	it("keeps transport wording on a terminal 4xx terminal while 408/429/5xx stay retryable (#13807)", () => {
		const body =
			"Upstream request failed: This Go model requires Global regions. Select Global in your workspace's Privacy settings to use it. (type=server_error)";
		const denied = AIError.classify(message({ errorStatus: 400, errorMessage: `400 ${body}` }));
		expect(AIError.is(denied, AIError.Flag.Transient)).toBe(false);
		expect(AIError.retriable(denied)).toBe(false);
		for (const errorStatus of [408, 429, 503]) {
			const id = AIError.classify(message({ errorStatus, errorMessage: `${errorStatus} ${body}` }));
			expect(AIError.retriable(id)).toBe(true);
		}
	});

	it("keeps Flag.Timeout when a timeout message also reads as a truncation", () => {
		const id = AIError.classifyMessage(message({ errorMessage: "read timed out: unexpected EOF" }));
		expect(AIError.is(id, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
	});

	it("keeps authenticated connection rejections non-retryable", () => {
		const assistant = message({
			errorMessage: "Unable to connect: 401 Unauthorized",
		});
		const id = AIError.classifyMessage(assistant);
		expect(AIError.is(id, AIError.Flag.AuthFailed)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(false);
		expect(AIError.retriable(id)).toBe(false);
	});

	it("keeps provider content filters non-retryable", () => {
		const error = new AIError.ProviderResponseError("Provider returned error finish_reason: content_filter", {
			provider: "openrouter",
			kind: "content-blocked",
		});
		const id = AIError.classify(error, "openai-responses");
		expect(AIError.is(id, AIError.Flag.ContentBlocked)).toBe(true);
		expect(AIError.is(id, AIError.Flag.ProviderFinishError)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(false);
	});

	it("classifies Codex cyber approval denials as account-scoped policy blocks", () => {
		const assistant = message({
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "gpt-5.6-sol",
			errorMessage:
				"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)",
		});
		const id = AIError.classifyMessage(assistant);
		expect(AIError.is(id, AIError.Flag.AccountPolicy)).toBe(true);
		expect(AIError.is(id, AIError.Flag.ContentBlocked)).toBe(true);
		expect(AIError.retriable(id)).toBe(false);
	});

	it("classifies only the matching Codex ChatGPT-account model entitlement denial as account policy", () => {
		const errorMessage =
			"The 'gpt-daybreak-blue-latest' model is not supported when using Codex with a ChatGPT account. (code=invalid_request_error)";
		const model = "gpt-daybreak-blue-latest";
		const denial = message({ ...codex, model, errorStatus: 400, errorMessage });
		const id = AIError.classifyMessage(denial);
		expect(AIError.is(id, AIError.Flag.AccountPolicy)).toBe(true);
		expect(AIError.is(id, AIError.Flag.ContentBlocked)).toBe(true);
		expect(AIError.retriable(id)).toBe(false);
		expect(AIError.isModelEntitlementDenial(denial, denial.provider, model)).toBe(true);
		expect(AIError.isMismatchedModelEntitlementDenial(denial, denial.provider, model)).toBe(false);

		for (const mismatch of [
			message({ ...denial, errorId: undefined, provider: "openrouter" }),
			message({ ...denial, errorId: undefined, model: "gpt-5.3-codex" }),
		]) {
			expect(AIError.is(AIError.classifyMessage(mismatch), AIError.Flag.AccountPolicy)).toBe(false);
			expect(AIError.isModelEntitlementDenial(mismatch, mismatch.provider, mismatch.model)).toBe(false);
			expect(AIError.isMismatchedModelEntitlementDenial(mismatch, mismatch.provider, mismatch.model)).toBe(true);
		}

		const oversized = "m".repeat(257);
		for (const [id, text] of [
			["unsupported", "The 'unsupported' model is not supported. (code=invalid_request_error)"],
			[oversized, `The '${oversized}' model is not supported when using Codex with a ChatGPT account.`],
		]) {
			const unrelated = message({ ...codex, model: id, errorStatus: 400, errorMessage: text });
			expect(AIError.is(AIError.classifyMessage(unrelated), AIError.Flag.AccountPolicy)).toBe(false);
			expect(AIError.isMismatchedModelEntitlementDenial(unrelated, unrelated.provider, "other-model")).toBe(false);
		}
	});

	it("classifies Anthropic permission and oauth organization policy denials as account policy without content blocked", () => {
		const errorMessage =
			'403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}},"request_id":"req_011CfDQosvzzsyor4jWjLsz8"}';
		const denial = message({
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			errorStatus: 403,
			errorMessage,
		});
		const denialId = AIError.classifyMessage(denial);
		expect(AIError.is(denialId, AIError.Flag.AccountPolicy)).toBe(true);
		expect(AIError.is(denialId, AIError.Flag.ContentBlocked)).toBe(false);
		expect(AIError.retriable(denialId)).toBe(false);
		expect(AIError.isAccountPolicyError(denial)).toBe(true);
		expect(AIError.isAuthRetryableError(denial)).toBe(true);

		const typedError = new AIError.AnthropicApiError(403, errorMessage, new Headers(), {
			code: "oauth_not_allowed_for_organization",
		});
		const classifiedTyped = AIError.classify(typedError, "anthropic-messages");
		expect(AIError.is(classifiedTyped, AIError.Flag.AccountPolicy)).toBe(true);
		expect(AIError.is(classifiedTyped, AIError.Flag.ContentBlocked)).toBe(false);
		expect(AIError.isAccountPolicyError(typedError)).toBe(true);
		expect(AIError.isAuthRetryableError(typedError)).toBe(true);
	});

	it("classifies only Cursor plan-gate resource exhaustion as account policy", () => {
		for (const errorMessage of [
			'Connect error resource_exhausted: Error [details: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","details":{"title":"Named models unavailable","detail":"Free plans can only use Auto."}}]',
			'Connect error resource_exhausted: Error [details: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","details":{"title":"Model unavailable on Start","detail":"Switch to an included model to continue."}}]',
		]) {
			const id = AIError.classifyMessage(
				message({
					provider: "cursor",
					model: "cursor-grok-4.6",
					errorMessage,
				}),
			);
			expect(AIError.is(id, AIError.Flag.AccountPolicy)).toBe(true);
			expect(AIError.is(id, AIError.Flag.ContentBlocked)).toBe(true);
			expect(AIError.retriable(id)).toBe(false);
		}

		const relayedMessage =
			'Connect error resource_exhausted: Error [details: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","details":{"title":"Named models unavailable","detail":"Free plans can only use Auto."}}]';
		const relayedId = AIError.classifyMessage(
			message({ provider: "openrouter", model: "cursor-grok-4.6", errorMessage: relayedMessage }),
		);
		expect(AIError.is(relayedId, AIError.Flag.AccountPolicy)).toBe(false);
		expect(AIError.is(relayedId, AIError.Flag.ContentBlocked)).toBe(false);

		for (const errorMessage of [
			"Connect error resource_exhausted: Error",
			'Connect error resource_exhausted: Error [details: {"details":{"title":"Named models unavailable"}}]',
			'Connect error resource_exhausted: Error [details: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","details":{"title":"Temporary capacity unavailable"}}]',
		]) {
			const id = AIError.classifyMessage(message({ provider: "cursor", model: "cursor-grok-4.6", errorMessage }));
			expect(AIError.is(id, AIError.Flag.AccountPolicy)).toBe(false);
		}
	});

	it("gates stale Responses replay errors by API", () => {
		const text = "Item with id 'resp_123' not found";
		const anthropicId = AIError.classify(new Error(text), "anthropic-messages");
		const responsesId = AIError.classify(new Error(text), "openai-responses");
		expect(AIError.is(anthropicId, AIError.Flag.StaleResponsesItem)).toBe(false);
		expect(AIError.is(responsesId, AIError.Flag.StaleResponsesItem)).toBe(true);
	});

	it("walks causes and preserves carried ids", () => {
		const inner = AIError.attach(new Error("inner"), AIError.create(AIError.Flag.ThinkingLoop));
		const outer = new Error("outer", { cause: inner });
		const id = AIError.classify(outer, "anthropic-messages");
		expect(AIError.is(id, AIError.Flag.ThinkingLoop)).toBe(true);
	});

	it("combines wrapper text classification with cause ids", () => {
		const cause = AIError.attach(new Error("quota reached"), AIError.create(AIError.Flag.UsageLimit));
		const outer = new Error("network stream stall", { cause });
		const id = AIError.classify(outer, "anthropic-messages");
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(id, AIError.Flag.UsageLimit)).toBe(true);
	});

	it("upgrades a stamped status fallback after final error text exists", () => {
		const assistant = message({
			errorId: 503,
			errorStatus: 503,
			errorMessage: "usage limit reached",
		});
		const id = AIError.classifyMessage(assistant);
		expect(AIError.is(id, AIError.Flag.UsageLimit)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Class)).toBe(true);
		expect(assistant.errorId).toBe(id);
	});

	it("classifies Cursor NGHTTP2 stream resets as transient", () => {
		for (const errorMessage of [
			"Stream closed with error code NGHTTP2_INTERNAL_ERROR",
			"Stream closed with error code NGHTTP2_REFUSED_STREAM",
			"Connect error failed_precondition: Error: Stream closed with error code NGHTTP2_REFUSED_STREAM",
		]) {
			const assistant = message({
				api: "cursor-agent",
				provider: "cursor",
				model: "composer-2.5",
				errorMessage,
			});
			const id = AIError.classifyMessage(assistant);
			expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
			expect(AIError.retriable(id)).toBe(true);
		}
	});

	it("retries Go closed-connection transport errors forwarded by a gateway (#15385)", () => {
		const errorMessage = "read tcp 127.0.0.1:9426->127.0.0.1:9050: use of closed network connection";
		const id = AIError.classifyMessage(
			message({ api: "openai-completions", provider: "custom-gateway", model: "mimo", errorId: 0, errorMessage }),
		);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
		expect(AIError.isProviderRetryableError(new Error(errorMessage))).toBe(true);
	});

	it.each([
		["error_code:2, remote_reset:True", true],
		["error_code:7, remote_reset:True", true],
		["error_code:8, remote_reset:True", false],
		["error_code:20, remote_reset:True", false],
		["error_code:2, remote_reset:False", false],
		["error_code:2", false],
	] as const)("classifies the remote Python HTTP/2 reset %s as retryable=%s", (details, expected) => {
		const text = `Codex error event: <StreamReset stream_id:1283, ${details}> (code=api_error)`;
		expect(AIError.retriable(classifyMessage(text, { ...codex, errorId: 0 }))).toBe(expected);
	});

	it.each(["invalid chunk header", "malformed chunk footer", "invalid request body"])(
		"does not retry the generic Codex error %s",
		text => {
			expect(AIError.retriable(classifyMessage(`Codex error event: ${text} (code=api_error)`, codex))).toBe(false);
		},
	);

	it("merges existing cause-chain kinds with finalized error text kinds", () => {
		const assistant = message({
			errorId: AIError.create(AIError.Flag.ThinkingLoop),
			errorMessage: "usage limit reached",
		});
		const id = AIError.classifyMessage(assistant);
		expect(AIError.is(id, AIError.Flag.ThinkingLoop)).toBe(true);
		expect(AIError.is(id, AIError.Flag.UsageLimit)).toBe(true);
		expect(assistant.errorId).toBe(id);
	});

	it("classifies inflected stream-stall wording as timeout + transient while preserving word boundaries", () => {
		for (const errorMessage of [
			"pi-native stream stall while waiting for the next event",
			"Anthropic stream stalled while waiting for the next event",
			"Provider stream stalls while waiting for the next event",
			"Provider stream stalling while waiting for the next event",
		]) {
			for (const id of [
				AIError.classify(new Error(errorMessage), "anthropic-messages"),
				AIError.classifyMessage(message({ errorMessage })),
			]) {
				expect(AIError.is(id, AIError.Flag.Timeout)).toBe(true);
				expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
				expect(AIError.retriable(id)).toBe(true);
			}
		}

		for (const nonMatch of ["upstream stalled", "stream stallone"]) {
			const id = AIError.classify(new Error(nonMatch), "anthropic-messages");
			expect(AIError.is(id, AIError.Flag.Timeout)).toBe(false);
		}

		const clientDenied = AIError.classifyMessage(
			message({ errorStatus: 400, errorMessage: "Anthropic stream stalled while waiting for the next event" }),
		);
		expect(AIError.is(clientDenied, AIError.Flag.Timeout)).toBe(false);
		expect(AIError.retriable(clientDenied)).toBe(false);
	});
});

describe("gateway read-body-failed classification (#22302)", () => {
	const gateway400 =
		"The request is invalid: read body failed. Please check the request body, required fields, and request format. (type=invalid_request_error param=400001)";

	it("classifies a 400 read body failed as context overflow", () => {
		const id = classifyMessage(gateway400, { errorStatus: 400 });
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.retriable(id)).toBe(false);
	});

	it("reports a persisted read-body-failed 400 as overflow from its text and in-band status", () => {
		// An assistant error stored before this classification carries no overflow flag in its id.
		const message = { stopReason: "error" as const, errorMessage: `400 ${gateway400}` };
		expect(AIError.isContextOverflow(message)).toBe(true);
		expect(AIError.isContextOverflow({ ...message, errorMessage: `500 ${gateway400}` })).toBe(false);
	});

	it("does not flag non-400 statuses carrying the same phrase", () => {
		for (const errorStatus of [408, 429, 500]) {
			const id = classifyMessage(gateway400, { errorStatus });
			expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(false);
		}
	});
});
