import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicMessagesClient } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type { FetchImpl, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	sayHiContext as context,
	contentOf,
	fakeClient,
	messageStart,
	anthropicSonnet as model,
	mockRequest,
	textEvents,
} from "./helpers/tai10-anthropic";

const FIRST_EVENT_TIMEOUT = "Anthropic stream timed out while waiting for the first event";
const STALLED = "Anthropic stream stalled while waiting for the next event";

const retryWait = () => vi.fn(async (_delayMs: number, _signal: AbortSignal | undefined) => {});

function sseResponse(text: string): Response {
	const body = textEvents(text)
		.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "request-id": "req_ok" } });
}

function errorResponse(status: number, type: string, headers: Record<string, string>): Response {
	return new Response(`{"type":"error","error":{"type":"${type}","message":"refused"}}`, { status, headers });
}

/** Real HTTP client over a fetch that answers with `responses` in order. */
function responseClient(responses: Response[]) {
	let count = 0;
	const fetch: FetchImpl = async () => responses[Math.min(count++, responses.length - 1)];
	return { calls: () => count, client: new AnthropicMessagesClient({ apiKey: "sk-test", maxRetries: 0, fetch }) };
}

async function drainMicrotasksUntil(predicate: () => boolean, errorMessage: string): Promise<void> {
	for (let i = 0; i < 1000; i++) {
		if (predicate()) return;
		await Promise.resolve();
	}
	throw new Error(errorMessage);
}

/** Awaits `promise`, failing if it does not settle within the pending microtasks (no timer advance). */
async function settleWithinMicrotasks<T>(promise: Promise<T>, errorMessage: string): Promise<T> {
	let settled = false;
	const tracked = promise.finally(() => {
		settled = true;
	});
	tracked.catch(() => {});
	await drainMicrotasksUntil(() => settled, errorMessage);
	return tracked;
}

const ENV_KEYS = ["PI_STREAM_IDLE_TIMEOUT_MS", "PI_OPENAI_STREAM_IDLE_TIMEOUT_MS", "PI_STREAM_FIRST_EVENT_TIMEOUT_MS"];
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
	for (const key of ENV_KEYS) {
		savedEnv.set(key, Bun.env[key]);
		delete Bun.env[key];
	}
});

afterEach(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("anthropic first-event timeout retries", () => {
	it.each([
		["never sends the first event", undefined],
		// A keepalive must not consume the first-event watchdog: if it did, the stall would
		// be classified as a (non-retryable) 60s idle timeout and advancing 1ms would never settle.
		["sends only pings before message_start", [{ type: "ping" }]],
	])("retries via the first-event watchdog when the provider %s", async (_case, firstEvents) => {
		vi.useFakeTimers();
		let started = false;
		const { client, calls } = fakeClient((attempt, { options }) =>
			attempt === 1
				? mockRequest(firstEvents, {
						signal: options?.signal,
						hang: true,
						onStart: () => {
							started = true;
						},
					})
				: textEvents("retry recovered"),
		);
		const providerRetryWait = retryWait();

		const resultPromise = streamAnthropic(model, context, {
			client,
			streamFirstEventTimeoutMs: 1,
			streamIdleTimeoutMs: 60_000,
			providerRetryWait,
		}).result();
		await drainMicrotasksUntil(() => started, "Anthropic mock stream did not enter the hung first attempt");
		await drainMicrotasksUntil(() => vi.getTimerCount() > 0, "Anthropic first-event watchdog timer was not armed");
		expect(calls).toHaveLength(1);

		vi.advanceTimersByTime(1);
		const result = await settleWithinMicrotasks(resultPromise, "Anthropic retry did not settle after the timeout");

		expect(calls.map(call => [call.options?.timeout, call.options?.maxRetries])).toEqual([
			[1, 0],
			[1, 0],
		]);
		expect(providerRetryWait).toHaveBeenCalledTimes(1);
		const retryDelayMs = providerRetryWait.mock.calls[0]?.[0] ?? 0;
		expect(retryDelayMs).toBeGreaterThanOrEqual(375);
		expect(retryDelayMs).toBeLessThanOrEqual(500);
		expect(result.stopReason).toBe("stop");
		expect(contentOf(result)).toEqual([{ type: "text", text: "retry recovered" }]);
		expect(result.responseId).toBe("msg_text_success");
	});

	it("does not arm the first-event watchdog before the stream connects", async () => {
		const { client, calls } = fakeClient((_attempt, { options }) =>
			mockRequest(textEvents("delayed connect"), { signal: options?.signal, connectDelayMs: 2 }),
		);

		const result = await streamAnthropic(model, context, { client, streamFirstEventTimeoutMs: 20 }).result();

		expect(calls.map(call => [call.options?.timeout, call.options?.maxRetries])).toEqual([[20, 0]]);
		expect(result.stopReason).toBe("stop");
		expect(contentOf(result)).toEqual([{ type: "text", text: "delayed connect" }]);
	});

	it("times out before the stream connects and forwards the budget to every SDK request", async () => {
		const { client, calls } = fakeClient((_attempt, { options }) =>
			mockRequest(textEvents("too late"), { signal: options?.signal, connectDelayMs: 20 }),
		);
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, {
			client,
			streamFirstEventTimeoutMs: 1,
			providerRetryWait,
		}).result();

		expect(calls).toHaveLength(11);
		expect(calls.every(call => call.options?.timeout === 1 && call.options.maxRetries === 0)).toBe(true);
		expect(providerRetryWait).toHaveBeenCalledTimes(10);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(FIRST_EVENT_TIMEOUT);
	});

	it("keeps caller aborts as aborted instead of retrying them as first-event timeouts", async () => {
		const controller = new AbortController();
		const { client, calls } = fakeClient((_attempt, { options }) =>
			mockRequest(undefined, { signal: options?.signal, onStart: () => controller.abort() }),
		);

		const result = await streamAnthropic(model, context, {
			client,
			signal: controller.signal,
			streamFirstEventTimeoutMs: 10,
		}).result();

		expect(calls).toHaveLength(1);
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).not.toBe(FIRST_EVENT_TIMEOUT);
		expect((result.errorMessage ?? "").toLowerCase()).toContain("abort");
	});
});

describe("anthropic stream idle timeout", () => {
	const stalledToolCall = [
		messageStart(),
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "toolu_stalled_todo", name: "todo", input: {} },
		},
	];
	const withCompatIdle = (streamIdleTimeoutMs: number) =>
		buildModel({
			...model,
			compat: { ...model.compatConfig, streamIdleTimeoutMs },
		} as ModelSpec<"anthropic-messages">);

	it.each([
		["the streamIdleTimeoutMs option", model, { streamIdleTimeoutMs: 50 }],
		["model.compat.streamIdleTimeoutMs when no caller option is set", withCompatIdle(50), {}],
	])("fails a stream hung between tool-call events using %s", async (_case, testModel, options) => {
		const { client, calls } = fakeClient((_attempt, call) =>
			mockRequest(stalledToolCall, { signal: call.options?.signal, hang: true }),
		);
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(testModel, context, {
			client,
			streamFirstEventTimeoutMs: 5000,
			providerRetryWait,
			...options,
		}).result();

		expect(calls).toHaveLength(1);
		expect(providerRetryWait).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(STALLED);
		expect(contentOf(result)).toEqual([{ type: "toolCall", id: "toolu_stalled_todo", name: "todo", arguments: {} }]);
	});

	it("disables the idle watchdog when model.compat.streamIdleTimeoutMs is 0", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		let started = false;
		const { client, calls } = fakeClient((_attempt, call) =>
			mockRequest([messageStart()], {
				signal: call.options?.signal,
				hang: true,
				onStart: () => {
					started = true;
				},
			}),
		);

		let settled = false;
		const resultPromise = streamAnthropic(withCompatIdle(0), context, {
			client,
			signal: controller.signal,
			// First-event watchdog stays out of this case's scope: it would need to be cleared by the
			// mock's first event, and fake-timer advancement can outrun that microtask under filtered runs.
			streamFirstEventTimeoutMs: 0,
		}).result();
		void resultPromise.finally(() => {
			settled = true;
		});

		await drainMicrotasksUntil(() => started, "Anthropic mock stream did not start");
		// Well past the default 300s idle floor: the disabled watchdog must not classify the silence as a stall.
		vi.advanceTimersByTime(400_000);
		await drainMicrotasksUntil(() => vi.getTimerCount() === 0, "Anthropic watchdog timer did not drain");
		expect(settled).toBe(false);
		expect(calls).toHaveLength(1);

		controller.abort();
		const result = await settleWithinMicrotasks(resultPromise, "Anthropic stream did not settle after the abort");
		expect(result.stopReason).toBe("aborted");
	});
});

describe("anthropic provider retry delays", () => {
	it.each([
		// Header says 30s; the exponential backoff must not undercut it.
		[
			"a retryable API error, waiting at least its retry-after",
			new AIError.AnthropicApiError(
				529,
				'529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
				new Headers({ "retry-after": "30" }),
			),
			30_000,
		],
		[
			"a transient TLS server error",
			new Error(
				'Post "https://api.anthropic.com/v1/messages?beta=true": remote error: tls: bad record MAC (type=server_error)',
			),
			500,
		],
	])("retries %s", async (_case, error, expectedWaitMs) => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { client, calls } = fakeClient(attempt => (attempt === 1 ? error : textEvents("recovered")));
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, { client, providerRetryWait }).result();

		expect(calls).toHaveLength(2);
		expect(providerRetryWait.mock.calls.map(call => call[0])).toEqual([expectedWaitMs]);
		expect(result.stopReason).toBe("stop");
		expect(contentOf(result)).toEqual([{ type: "text", text: "recovered" }]);
	});

	it("does not retry permanent TLS configuration failures", async () => {
		const { client, calls } = fakeClient(() => new Error("tls: failed to verify certificate"));
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, { client, providerRetryWait }).result();

		expect(calls).toHaveLength(1);
		expect(providerRetryWait).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("tls: failed to verify certificate");
	});

	it("retries 502s ten times with Anthropic-style capped backoff", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { client, calls } = fakeClient(attempt =>
			attempt <= 10 ? new AIError.AnthropicApiError(502, "502 Bad Gateway", new Headers()) : textEvents("ok"),
		);
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, { client, providerRetryWait }).result();

		expect(calls).toHaveLength(11);
		expect(providerRetryWait.mock.calls.map(call => call[0])).toEqual([
			500, 1000, 2000, 4000, 8000, 8000, 8000, 8000, 8000, 8000,
		]);
		expect(result.stopReason).toBe("stop");
	});

	it("retries a local TLS certificate-verification rejection instead of failing the turn", async () => {
		// Bun/Node surface a proxy MITM / untrusted CA this way; the old wording was a bare
		// `Connection error.`, which this loop retried.
		const certError = Object.assign(new TypeError("unable to verify the first certificate"), {
			code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
		});
		let attempt = 0;
		const fetch: FetchImpl = async () => {
			if (++attempt === 1) throw certError;
			return sseResponse("recovered");
		};
		const client = new AnthropicMessagesClient({ apiKey: "sk-test", maxRetries: 0, fetch });
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, { client, providerRetryWait }).result();

		expect(attempt).toBe(2);
		expect(providerRetryWait).toHaveBeenCalledTimes(1);
		expect(contentOf(result)).toEqual([{ type: "text", text: "recovered" }]);
	});
});

describe("anthropic retry-after cap (maxRetryDelayMs)", () => {
	it.each([
		["exceeds the default 60s cap", 429, "rate_limit_error", { "retry-after": "120" }, undefined],
		["exceeds an explicit cap", 529, "overloaded_error", { "retry-after-ms": "10000" }, 5_000],
	])(
		"surfaces the original HTTP error without a retry when retry-after %s",
		async (_case, status, type, headers, cap) => {
			const { calls, client } = responseClient([errorResponse(status, type, headers)]);
			const providerRetryWait = retryWait();

			const result = await streamAnthropic(model, context, {
				client,
				providerRetryWait,
				maxRetryDelayMs: cap,
			}).result();

			expect(calls()).toBe(1);
			expect(providerRetryWait).not.toHaveBeenCalled();
			expect(result.stopReason).toBe("error");
			expect(result.errorStatus).toBe(status);
			expect(result.errorMessage).toContain(type);
		},
	);

	it.each([
		["the cap is disabled by a negative value", "1", -1, 1_000],
		["the cap is disabled by 0", "120", 0, 120_000],
		["the hint is under the cap", "30", 60_000, 30_000],
	])("waits the full retry-after hint when %s", async (_case, retryAfter, cap, expectedWaitMs) => {
		const { calls, client } = responseClient([
			errorResponse(529, "overloaded_error", { "retry-after": retryAfter }),
			sseResponse("after wait"),
		]);
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, {
			client,
			providerRetryWait,
			maxRetryDelayMs: cap,
		}).result();

		expect(calls()).toBe(2);
		expect(providerRetryWait).toHaveBeenCalledWith(expectedWaitMs, undefined);
		expect(result.stopReason).toBe("stop");
	});

	it.each([
		["Headers-valued", { status: 529, headers: new Headers({ "retry-after-ms": "10000" }) }],
		["record-valued", { status: 529, headers: { "Retry-After-Ms": "10000" } }],
		["nested response", { response: { status: 529, headers: { "retry-after-ms": "10000" } } }],
	])("honors %s retry headers from structurally compatible injected SDK errors", async (_case, fields) => {
		const { client, calls } = fakeClient(() => Object.assign(new Error("529 overloaded"), fields));
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, {
			client,
			providerRetryWait,
			maxRetryDelayMs: 5_000,
		}).result();

		expect(calls).toHaveLength(1);
		expect(providerRetryWait).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(529);
	});

	it("passes maxRetryDelayMs to internally constructed Anthropic clients", async () => {
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls += 1;
			return errorResponse(429, "overloaded_error", { "retry-after-ms": "10" });
		};

		const result = await streamAnthropic(model, context, { fetch, maxRetryDelayMs: 5 }).result();

		expect(calls).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
	});
});

describe("anthropic rate limit when the caller can send the request elsewhere", () => {
	// An organization's per-minute cap, as Anthropic reports it.
	const rateLimitBody = JSON.stringify({
		type: "error",
		error: {
			type: "rate_limit_error",
			message:
				"This request would exceed your organization's rate limit of 10,000,000 input tokens per minute. Try again later.",
		},
	});

	/** A fetch that answers request `n` with `respond(n)`, counting requests. */
	function countingFetch(respond: (request: number) => Response): { calls: () => number; fetch: FetchImpl } {
		let count = 0;
		const fetch: FetchImpl = async () => respond(++count);
		return { calls: () => count, fetch };
	}

	const rateLimited = () => new Response(rateLimitBody, { status: 429, headers: { "retry-after": "2" } });

	it("returns a 429 after one request, with its retry-after, when retryRateLimits is false", async () => {
		const { calls, fetch } = countingFetch(rateLimited);
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, {
			fetch,
			providerRetryWait,
			retryRateLimits: false,
		}).result();

		expect(calls()).toBe(1);
		expect(providerRetryWait).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
		expect(extractProviderRetryHint("anthropic", result.errorMessage)).toBe(2_000);
	});

	it("resends a 429 ten times when retryRateLimits is unset", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { calls, fetch } = countingFetch(rateLimited);
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, { fetch, providerRetryWait }).result();

		expect(calls()).toBe(11);
		expect(providerRetryWait.mock.calls.map(call => call[0])).toEqual([
			2000, 2000, 2000, 4000, 8000, 8000, 8000, 8000, 8000, 8000,
		]);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
	});

	// The cap reported as an `error` frame inside a 200 stream, before `message_start`.
	const rateLimitFrame = () =>
		new Response(`event: error\ndata: ${rateLimitBody}\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

	it("returns a rate_limit_error frame after one request when retryRateLimits is false", async () => {
		const { calls, fetch } = countingFetch(rateLimitFrame);
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, {
			fetch,
			providerRetryWait,
			retryRateLimits: false,
		}).result();

		expect(calls()).toBe(1);
		expect(providerRetryWait).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
	});

	it("resends a rate_limit_error frame when retryRateLimits is unset", async () => {
		const { calls, fetch } = countingFetch(rateLimitFrame);

		const result = await streamAnthropic(model, context, { fetch, providerRetryWait: retryWait() }).result();

		expect(calls()).toBe(11);
		expect(result.errorStatus).toBe(429);
	});

	it("still resends a 529 overload when retryRateLimits is false", async () => {
		const { calls, fetch } = countingFetch(request =>
			request === 1 ? errorResponse(529, "overloaded_error", { "retry-after": "1" }) : sseResponse("after overload"),
		);
		const providerRetryWait = retryWait();

		const result = await streamAnthropic(model, context, {
			fetch,
			providerRetryWait,
			retryRateLimits: false,
		}).result();

		expect(calls()).toBe(2);
		expect(providerRetryWait).toHaveBeenCalledWith(1_000, undefined);
		expect(result.stopReason).toBe("stop");
	});
});
