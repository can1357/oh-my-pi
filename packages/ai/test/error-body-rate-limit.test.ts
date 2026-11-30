/**
 * Rate-limit/overload failures inside an HTTP 200 stream body (`{"error":{…}}`, `{"code":429}`, or a plain-text
 * frame from a proxy), through the real provider paths. Contracts:
 * 1. a recognised throttle yields a real 429/5xx `ProviderHttpError` (Transient lane, fallback chains advance);
 * 2. no status is fabricated from prose, and `errorStatus` is only ever 429 or 5xx;
 * 3. an opaque body cannot burn a credential (`isAuthRetryableError` stays false).
 * Envelopes that are not a recognised throttle fall through untouched.
 */
import { describe, expect, it } from "bun:test";
import { createInBandProviderError, createInBandProviderErrorFromText } from "@oh-my-pi/pi-ai/error/body-error";
import { isAuthRetryableError } from "@oh-my-pi/pi-ai/error/auth-classify";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error/classes";
import { classify, Flag, is, retriable } from "@oh-my-pi/pi-ai/error/flags";
import { isUsageLimitOutcome } from "@oh-my-pi/pi-ai/error/rate-limit";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { processResponsesStream } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { minimaxTokenPlanOpenAIModel } from "./helpers";
import { assistantMessage, testModel } from "./helpers/uai2";

/** Stream one in-band frame through the real provider and return the finalized message. */
async function streamFrame(frame: unknown) {
	const data = [frame, "[DONE]"].map(
		event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`,
	);
	const fetch = Object.assign(
		async () => new Response(data.join(""), { headers: { "content-type": "text/event-stream" } }),
		{ preconnect: globalThis.fetch.preconnect },
	);
	return streamOpenAICompletions(
		minimaxTokenPlanOpenAIModel("minimax-code-cn", "MiniMax-M3"),
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: [] },
		{ apiKey: "test-key", fetch },
	).result();
}

/** Credential rotation and usage-limit rules must not read `message` as an auth failure or exhausted quota. */
function expectNoCredentialBurn(message: string): void {
	expect(isAuthRetryableError(new Error(message))).toBe(false);
	expect(isUsageLimitOutcome(429, message)).toBe(false);
}

describe("in-band 429/5xx bodies (openai-completions stream)", () => {
	// The message keeps the numeric status first so text-based retry hints are unambiguous.
	it.each<[string, unknown, number]>([
		["nested error.type", { error: { type: "rate_limit_error" } }, 429],
		["nested error.code", { error: { code: "rate_limit_exceeded" } }, 429],
		["openai too_many_requests", { error: { type: "too_many_requests" } }, 429],
		["bare numeric code", { code: 429 }, 429],
		["flat status and message", { status: 429, message: "slow down" }, 429],
		["string status field", { error: { status: "429", message: "compat status" } }, 429],
		["typed error event", { type: "error", error: { type: "rate_limit_error" } }, 429],
		["anthropic overloaded_error", { error: { type: "overloaded_error" } }, 503],
	])("%s classifies as a transient %i backoff, not a usage limit", async (_label, frame, status) => {
		const result = await streamFrame(frame);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(status);
		expect(retriable(result.errorId) && is(result.errorId, Flag.Transient)).toBe(true);
		expect(is(result.errorId, Flag.UsageLimit)).toBe(false);
		expect(result.errorMessage?.startsWith(`${status} `)).toBe(true);
	});

	it.each<[string, unknown, number | undefined, string]>([
		// The synthesized message must not itself read as an opaque status body (quota exhaustion).
		["an opaque body", { status: 429, message: "{}" }, 429, "429 Provider returned an in-band provider error"],
		// No status is invented from prose; rotating on an auth code in prose burns a working key.
		[
			"prose mentioning an auth code",
			{ error: { message: "Too many requests (401 from billing shim)" } },
			undefined,
			"Too many requests (401 from billing shim)",
		],
		["text already leading with the status", "429 Too Many Requests", 429, "429 Too Many Requests"],
		[
			"an HTML throttle page",
			"<html><head><title>503 Service Temporarily Unavailable</title></head><body>nginx</body></html>",
			503,
			"503 Service Temporarily Unavailable nginx",
		],
		// Unambiguous "temporarily unavailable" wording without a code retries as a statusless transient.
		[
			"a throttle page without a numeric status",
			"<html><head><title>Service Temporarily Unavailable</title></head></html>",
			undefined,
			"Service Temporarily Unavailable",
		],
		// `extractRetryHint` reads message text, so the upstream detail must survive.
		[
			"a retry hint",
			{ status: 429, message: "slow down, retry in 30 seconds" },
			429,
			"429 slow down, retry in 30 seconds",
		],
	])("keeps %s transient with an exact message", async (_label, frame, status, message) => {
		const result = await streamFrame(frame);
		expect(result.errorStatus).toBe(status);
		expect(retriable(result.errorId) && is(result.errorId, Flag.Transient)).toBe(true);
		expect(result.errorMessage).toBe(message);
		expectNoCredentialBurn(message);
	});

	it("leaves the normal stream path alone", async () => {
		const result = await streamFrame({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] });
		expect(result.stopReason).toBe("stop");
		expect(result.errorStatus).toBeUndefined();
	});

	it.each<[string, unknown, string]>([
		["non-throttle error member", { error: { type: "invalid_request_error", message: "bad" } }, "bad"],
		["quota code stays unclassified in-band", { error: { code: "insufficient_quota", message: "pay up" } }, "pay up"],
		// "gpt-500x" used to be read as status 500 out of prose.
		["a model id that looks like a status", "model gpt-500x rejected the request", "JSON Parse error"],
	])("%s keeps its pre-existing handling", async (_label, frame, message) => {
		const result = await streamFrame(frame);
		expect(result.stopReason).toBe("error");
		expect(result.errorId).toBe(0);
		expect(result.errorStatus).toBeUndefined();
		expect(result.errorMessage).toContain(message);
	});
});

describe("createInBandProviderError", () => {
	it("returns undefined for envelopes that are not a recognised throttle", () => {
		for (const envelope of [
			{ error: { type: "invalid_request_error", message: "bad" } },
			{ type: "response.output_text.delta" },
			{ error: { code: "constructor" } },
			{ error: { status: 404, message: "no such model" } },
			{ error: { code: 401, message: "nope" } },
		]) {
			expect(createInBandProviderError(envelope)).toBeUndefined();
		}
		// "4290" must not be read as 429: prose statuses need a standalone token.
		for (const text of [
			"model gpt-500x rejected the request",
			"500x model rejected the request",
			"hello world",
			"4290 requests in flight",
		]) {
			expect(createInBandProviderErrorFromText(text)).toBeUndefined();
		}
	});
});

const responsesModel = testModel("openai-responses", "openai", "gpt-test", {
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
});

/** Run the Responses terminal/error probes and return what they threw. */
async function processEvents(...events: unknown[]): Promise<Error | undefined> {
	const output = assistantMessage([], {
		api: "openai-responses",
		provider: "openai",
		model: "gpt-test",
		stopReason: "stop",
	});
	async function* source(): AsyncIterable<never> {
		for (const event of events) yield event as never;
	}
	try {
		await processResponsesStream(source(), output, { push: () => {}, end: () => {} } as never, responsesModel);
		return undefined;
	} catch (error) {
		return error as Error;
	}
}

describe("in-band 429/5xx bodies (responses probes)", () => {
	// The probes receive the whole envelope, so a `status`/`code` beside the error member counts.
	it.each<[string, unknown, string]>([
		[
			"a status beside the error member on a failed response",
			{ type: "response.failed", response: { status: 429, error: { message: "slow down" } } },
			"429 slow down",
		],
		[
			"a flat typed error event",
			{ type: "error", code: "rate_limit_exceeded", message: "back off" },
			"429 back off (rate_limit_exceeded)",
		],
		[
			"a throttle in a completed terminal envelope",
			{
				type: "response.completed",
				response: { status: "failed", code: 429, error: { message: "Too many requests, retry later" } },
			},
			"429 Too many requests, retry later",
		],
	])("classifies %s as a transient 429", async (_label, event, message) => {
		const error = await processEvents(event);
		expect(error).toBeInstanceOf(ProviderHttpError);
		expect((error as ProviderHttpError).status).toBe(429);
		expect(retriable(classify(error)) && is(classify(error), Flag.Transient)).toBe(true);
		expect(error?.message).toBe(message);
		expectNoCredentialBurn(message);
	});

	it.each<[string, unknown, string]>([
		// Azure's terminal `server_error` keeps the pinned `"<code>: <message>"` shape the text rules already retry.
		[
			"a generic terminal server_error",
			{ type: "response.failed", response: { error: { code: "server_error", message: "backend exploded" } } },
			"server_error: backend exploded",
		],
		[
			"an unrelated error event",
			{ type: "error", error: { code: "context_length_exceeded", message: "Your input exceeds the limit" } },
			"Error Code context_length_exceeded: Your input exceeds the limit",
		],
	])("leaves %s to the existing envelope format", async (_label, event, message) => {
		const error = await processEvents(event);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(ProviderHttpError);
		expect(error?.message).toBe(message);
	});
});
