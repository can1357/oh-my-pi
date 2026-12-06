import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type OneshotRetryInfo, retryTransientCompletion } from "@oh-my-pi/pi-ai/oneshot-retry";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";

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
		// while a provider with no declared offset reads it as UTC (now+6h, over
		// the 3h cap → fail fast). Same body; provider policy flips the flow.
		const fixedNow = Date.parse("2099-09-01T00:00:00Z");
		const realNow = Date.now;
		Date.now = () => fixedNow;
		try {
			const errorMessage = "rate_limit_error: too many requests. Your limit will reset at 2099-09-01 06:00:00";
			const opts = { baseDelayMs: 1, maxAttempts: 2, maxDelayMs: 3 * 60 * 60_000 } as const;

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

// omp names a rejected request's dump file in the error it shows, and a HOME or logs directory can hold
// a retry hint. A local Anthropic server answers every request with a model-side decode fault, a 400 the
// helper retries, and omp's request dumps are written under a path holding a one-hour hint: the retry
// decision and its wait are the plain path's, and `onRetry` reports the text the user is shown.
describe("retryTransientCompletion with local text in omp's request-dump path", () => {
	const decodeFault = JSON.stringify({
		type: "error",
		error: { type: "invalid_request_error", message: "Floating point NaN detected in generation" },
		request_id: "req_local",
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Two attempts of one completion, with omp's request dumps written under a path holding `localText`. */
	async function retriedWithDumpsUnder(localText: string) {
		let requests = 0;
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				await request.text();
				requests++;
				return new Response(decodeFault, { status: 400, headers: { "content-type": "application/json" } });
			},
		});
		const root = TempDir.createSync("@pi-oneshot-dump-path-");
		try {
			const logsDir = path.join(root.path(), `home-${localText}`, ".omp", "logs");
			// Dumps are off under the test runner; turn them on for this completion only.
			vi.spyOn(piUtils, "isBunTestRuntime").mockReturnValue(false);
			vi.spyOn(piUtils, "getLogsDir").mockReturnValue(logsDir);
			const model = buildModel({
				api: "anthropic-messages",
				name: "Local Anthropic",
				id: "claude-local-test",
				provider: "anthropic",
				baseUrl: server.url.toString().replace(/\/$/, ""),
				contextWindow: 200_000,
				maxTokens: 8192,
				input: ["text"],
				reasoning: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} satisfies ModelSpec<"anthropic-messages">);
			const retries: OneshotRetryInfo[] = [];
			const outcome = await retryTransientCompletion(
				() =>
					completeSimple(
						model,
						{ systemPrompt: ["Test"], messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
						{ apiKey: "local-test-key" },
					),
				{ ...fast, maxAttempts: 2, onRetry: info => retries.push(info) },
			);
			vi.restoreAllMocks();

			// The instrument: omp dumped the rejected request under the path and named it in the error it shows.
			expect((await fs.readdir(path.join(logsDir, "http-400-requests"))).length).toBeGreaterThan(0);
			expect(outcome.errorMessage).toContain(`home-${localText}`);
			return { requests, retries };
		} finally {
			server.stop(true);
			root.removeSync();
		}
	}

	it("retries and waits as the plain path does, and hands onRetry the shown text", async () => {
		const plain = await retriedWithDumpsUnder("plain");
		const hostile = await retriedWithDumpsUnder("retry-after-ms=3600000");
		const decisions = ({ requests, retries }: typeof plain) => ({
			requests,
			retries: retries.map(({ errorMessage: _shown, ...decision }) => decision),
		});

		expect(plain.retries).toHaveLength(1);
		expect(decisions(hostile)).toEqual(decisions(plain));
		// `onRetry` gets the text the user is shown, dump path included.
		expect(hostile.retries[0]?.errorMessage).toContain("home-retry-after-ms=3600000");
	}, 30_000);
});
