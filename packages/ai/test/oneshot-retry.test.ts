import { describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { retryTransientCompletion } from "@oh-my-pi/pi-ai/oneshot-retry";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";

import { assistant } from "./helpers/tai7";

function message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return assistant([], { model: "claude-sonnet-4-6", ...overrides });
}

const overloaded = (): AssistantMessage =>
	message({
		stopReason: "error",
		errorStatus: 529,
		errorMessage: "Anthropic stream error (overloaded_error): Overloaded",
	});

const rateLimited = (): AssistantMessage =>
	message({ stopReason: "error", errorStatus: 429, errorMessage: "rate_limit_error: too many requests" });

// Keep the suite fast: the helper's real backoff floor is 500ms.
const fast = { baseDelayMs: 1, maxAttempts: 3 } as const;

describe("retryTransientCompletion", () => {
	it.each([
		[529, overloaded(), 2],
		[429, rateLimited(), 1],
		[503, message({ stopReason: "error", errorStatus: 503, errorMessage: "request failed" }), 1],
	] as const)("retries an HTTP %s error-stop", async (_status, failure, retries) => {
		let calls = 0;
		const final = await retryTransientCompletion(async () => (++calls <= retries ? failure : message()), fast);
		expect(calls).toBe(retries + 1);
		expect(final.stopReason).toBe("stop");
	});

	it("retries a relayed socket timeout after the response started", async () => {
		const failure = message({
			stopReason: "error",
			errorMessage: "Upstream stream failed before the response completed. (transport: ETIMEDOUT)",
		});
		let calls = 0;
		const final = await retryTransientCompletion(async () => {
			calls += 1;
			return calls === 1 ? failure : message();
		}, fast);

		expect(calls).toBe(2);
		expect(final.stopReason).toBe("stop");
	});

	it("returns the failing message unchanged once attempts are exhausted, so caller fallbacks still apply", async () => {
		let calls = 0;
		const final = await retryTransientCompletion(() => {
			calls += 1;
			return Promise.resolve(overloaded());
		}, fast);

		expect(calls).toBe(3);
		expect(final.stopReason).toBe("error");
		expect(final.errorMessage).toContain("overloaded_error");
	});

	it.each([
		[400, "invalid_request_error: messages: at least one message is required"],
		[400, "invalid_request_error: prompt is too long: 3059586 tokens > 1000000 maximum"],
		[413, "Provider returned error: 413 Payload Too Large"],
		[500, "failed to parse tool call arguments as JSON"],
	] as const)("does not retry deterministic HTTP %s errors: %s", async (errorStatus, errorMessage) => {
		const failure = message({ stopReason: "error", errorStatus, errorMessage });
		let calls = 0;
		const final = await retryTransientCompletion(async () => {
			calls++;
			return failure;
		}, fast);
		expect(calls).toBe(1);
		expect(final).toBe(failure);
	});

	it("retries a thrown transient error and rethrows the last one when exhausted", async () => {
		let calls = 0;
		const attempt = retryTransientCompletion(() => {
			calls += 1;
			const error = new Error("529 overloaded_error: Overloaded") as Error & { status?: number };
			error.status = 529;
			throw error;
		}, fast);

		await expect(attempt).rejects.toThrow(/overloaded_error/);
		expect(calls).toBe(3);
	});

	it("retries a thrown status-only 503 error", async () => {
		let calls = 0;
		const final = await retryTransientCompletion(() => {
			calls += 1;
			if (calls === 1) {
				const error = new Error("request failed") as Error & { status: number };
				error.status = 503;
				throw error;
			}
			return Promise.resolve(message());
		}, fast);

		expect(calls).toBe(2);
		expect(final.stopReason).toBe("stop");
	});

	it("does not retry a thrown non-transient error", async () => {
		let calls = 0;
		const attempt = retryTransientCompletion(() => {
			calls += 1;
			throw new Error("invalid_request_error: bad tool schema");
		}, fast);

		await expect(attempt).rejects.toThrow(/invalid_request_error/);
		expect(calls).toBe(1);
	});

	it("stops immediately when the caller aborts", async () => {
		const controller = new AbortController();
		let calls = 0;
		const final = await retryTransientCompletion(
			() => {
				calls += 1;
				controller.abort();
				return Promise.resolve(overloaded());
			},
			{ ...fast, signal: controller.signal },
		);

		expect(calls).toBe(1);
		expect(final.stopReason).toBe("error");
	});

	it("rejects with the abort reason when the caller cancels during backoff", async () => {
		// The cancel lands while we are waiting, not while an attempt is in flight:
		// it must stay a cancellation rather than being reported as the provider
		// failure we happened to be sleeping on.
		const controller = new AbortController();
		const reason = new Error("user pressed escape");
		let calls = 0;
		const attempt = retryTransientCompletion(
			() => {
				calls += 1;
				setTimeout(() => controller.abort(reason), 5);
				return Promise.resolve(overloaded());
			},
			{ maxAttempts: 3, baseDelayMs: 200, signal: controller.signal },
		);

		await expect(attempt).rejects.toThrow("user pressed escape");
		expect(calls).toBe(1);
	});

	it.each([
		["response header", "too many requests", { "retry-after-ms": "120" }, 120],
		["canonical suffix", "too many requests retry-after-ms=5", undefined, 5],
		["long delay in text", "please retry in 600s", undefined, undefined],
		["long canonical suffix", "too many requests retry-after-ms=12000", undefined, undefined],
		["long response header", "too many requests", { "retry-after": "300" }, undefined],
	] as const)("applies the retry delay cap to %s", async (_label, detail, headers, delayMs) => {
		let calls = 0;
		const waits: { attempt: number; delayMs: number }[] = [];
		const failure = message({ stopReason: "error", errorStatus: 429, errorMessage: `rate_limit_error: ${detail}` });
		const outcome = await retryTransientCompletion(async () => (++calls === 1 ? failure : message()), {
			...fast,
			maxDelayMs: 1_000,
			getResponseHeaders: () => headers,
			onRetry: ({ attempt, delayMs }) => waits.push({ attempt, delayMs }),
		});
		expect(calls).toBe(delayMs === undefined ? 1 : 2);
		expect(waits).toEqual(delayMs === undefined ? [] : [{ attempt: 1, delayMs }]);
		if (delayMs === undefined) expect(outcome).toBe(failure);
		else expect(outcome.stopReason).toBe("stop");
	});

	it("retries a marker-bearing 429 with a window-sized hint at the 5s concurrency bound", async () => {
		vi.useFakeTimers();
		try {
			const failure = message({
				stopReason: "error",
				errorStatus: 429,
				errorMessage: "rate_limit_error: too many requests. Limit type: max_parallel_requests",
			});
			let calls = 0;
			const waits: number[] = [];
			const outcome = retryTransientCompletion(async () => (++calls === 1 ? failure : message()), {
				baseDelayMs: 1,
				maxAttempts: 2,
				maxDelayMs: 60_000,
				getResponseHeaders: () => ({ "retry-after": "18000" }),
				onRetry: info => waits.push(info.delayMs),
			});
			const flush = async () => {
				for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			};
			await flush();
			expect(waits).toEqual([5_000]);
			vi.advanceTimersByTime(5_000);
			await flush();
			expect((await outcome).stopReason).toBe("stop");
			expect(calls).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("surfaces a generic 429 with a window-sized hint over maxDelayMs immediately", async () => {
		const failure = message({
			stopReason: "error",
			errorStatus: 429,
			errorMessage: "rate_limit_error: too many requests",
		});
		let calls = 0;
		const waits: number[] = [];
		const outcome = await retryTransientCompletion(async () => (++calls === 1 ? failure : message()), {
			baseDelayMs: 1,
			maxAttempts: 3,
			getResponseHeaders: () => ({ "retry-after": "18000" }),
			onRetry: info => waits.push(info.delayMs),
		});
		expect(calls).toBe(1);
		expect(waits).toEqual([]);
		expect(outcome).toBe(failure);
	});

	it("does not retry a finalized 429 that carries a retry veto despite a capped hint", async () => {
		vi.useFakeTimers();
		try {
			const failure = message({
				stopReason: "error",
				errorStatus: 429,
				errorMessage: "rate_limit_error: too many requests retry-after-ms=18000000",
				errorId: AIError.create(AIError.Flag.Transient, AIError.Flag.RetriesExhausted),
			});
			let calls = 0;
			const waits: number[] = [];
			const outcome = retryTransientCompletion(
				() => {
					calls += 1;
					return Promise.resolve(failure);
				},
				{ onRetry: info => waits.push(info.delayMs) },
			);
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			expect(calls).toBe(1);
			expect(waits).toEqual([]);
			expect(await outcome).toBe(failure);
		} finally {
			vi.useRealTimers();
		}
	});

	it("surfaces a structured insufficient_quota 429 immediately despite a generic message and long hint", async () => {
		vi.useFakeTimers();
		try {
			const captured = await captureOpenAIHttpError(
				Response.json(
					{
						error: {
							message: "Rate limit reached for this model",
							code: "insufficient_quota",
							type: "insufficient_quota",
						},
					},
					{ status: 429, headers: { "retry-after-ms": "18000000" } },
				),
			);
			expect(AIError.is(AIError.classify(captured), AIError.Flag.UsageLimit)).toBe(true);

			let calls = 0;
			const waits: number[] = [];
			let settled = false;
			let settledError: unknown;
			const outcome = retryTransientCompletion(
				() => {
					calls += 1;
					return Promise.reject(captured);
				},
				{ onRetry: info => waits.push(info.delayMs) },
			);
			outcome.then(
				() => {
					settled = true;
				},
				(error: unknown) => {
					settled = true;
					settledError = error;
				},
			);
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			expect(calls).toBe(1);
			expect(waits).toEqual([]);
			expect(settled).toBe(true);
			expect(settledError).toBe(captured);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not retry a thrown 429 with x-should-retry: false despite a capped hint", async () => {
		vi.useFakeTimers();
		try {
			const failure = Object.assign(new Error("rate_limit_error: too many requests"), {
				status: 429,
				headers: { "x-should-retry": "false", "retry-after-ms": "18000000" },
			});
			let calls = 0;
			const waits: number[] = [];
			const attempt = retryTransientCompletion(
				() => {
					calls += 1;
					throw failure;
				},
				{ onRetry: info => waits.push(info.delayMs) },
			).catch((error: unknown) => error);
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			expect(calls).toBe(1);
			expect(waits).toEqual([]);
			expect(await attempt).toBe(failure);
		} finally {
			vi.useRealTimers();
		}
	});

	it("recovers retry-after from a thrown provider error's own headers", async () => {
		let calls = 0;
		const delays: number[] = [];
		const attempt = retryTransientCompletion(
			() => {
				calls++;
				throw Object.assign(new Error("529 overloaded_error: Overloaded"), {
					status: 529,
					headers: { "retry-after-ms": "90" },
				});
			},
			{ ...fast, maxAttempts: 2, onRetry: info => delays.push(info.delayMs) },
		);
		await expect(attempt).rejects.toThrow(/overloaded_error/);
		expect(calls).toBe(2);
		expect(delays).toEqual([90]);
	});

	it("applies the provider reset-timezone policy to a naive absolute reset", async () => {
		// "2099-09-01 06:00:00" with no offset: Z.AI reads it as Beijing time
		// (2099-08-31T22:00Z, already elapsed → discarded → normal backoff retry),
		// while a provider with no declared offset reads it as UTC (now+6h). The
		// transient hint is capped to the 30s class bound, still over this test's
		// 1s cap → fail fast. Same body; provider policy flips the flow.
		const fixedNow = Date.parse("2099-09-01T00:00:00Z");
		const realNow = Date.now;
		Date.now = () => fixedNow;
		try {
			const errorMessage = "rate_limit_error: too many requests. Your limit will reset at 2099-09-01 06:00:00";
			const opts = { baseDelayMs: 1, maxAttempts: 2, maxDelayMs: 1_000 } as const;

			let genericCalls = 0;
			const generic = await retryTransientCompletion(() => {
				genericCalls += 1;
				return Promise.resolve(message({ stopReason: "error", errorStatus: 429, errorMessage }));
			}, opts);
			expect(genericCalls).toBe(1);
			expect(generic.stopReason).toBe("error");

			let zaiCalls = 0;
			const zai = await retryTransientCompletion(
				() => {
					zaiCalls += 1;
					return Promise.resolve(
						zaiCalls === 1 ? message({ stopReason: "error", errorStatus: 429, errorMessage }) : message(),
					);
				},
				{ ...opts, provider: "zai" },
			);
			expect(zaiCalls).toBe(2);
			expect(zai.stopReason).toBe("stop");
		} finally {
			Date.now = realNow;
		}
	});
});
