import { afterEach, describe, expect, it, mock } from "bun:test";
import { completeSimple, registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { type OneshotRetryInfo, retryTransientCompletion } from "@oh-my-pi/pi-ai/oneshot-retry";
import type { Api, AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";

import { refusingAdmission } from "./helpers/refusing-admission";
import { chatSse } from "./helpers/tai12";
import { assistant } from "./helpers/tai7";
import { modelFixture } from "./helpers/uai9";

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

describe("retryTransientCompletion of a held completion", () => {
	const SOURCE = "oneshot-held-completion-test";
	const API = "oneshot-held-completion-test" as Api;
	const model = {
		id: "held-model",
		name: "Held Model",
		api: API,
		provider: "held-provider",
		contextWindow: 1000,
		maxTokens: 100,
		identity: classifyModel("held-provider", "held-model"),
	} as Model<Api>;
	const context: Context = { messages: [{ role: "user", content: "summarize", timestamp: 1 }] };
	const TRANSIENT = "503 service unavailable: overloaded_error";

	afterEach(() => {
		unregisterCustomApis(SOURCE);
	});

	/** A provider whose `n`th send answers `answer(n)`: "ok" completes, a message fails the turn; returns its send count. */
	function provider(answer: (send: number) => "ok" | AssistantMessage = () => "ok"): () => number {
		let sends = 0;
		registerCustomApi(
			API,
			() => {
				const outcome = answer(++sends);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const reply = message({ content: [{ type: "text", text: "summary" }] });
					stream.push({ type: "start", partial: reply });
					if (outcome === "ok") stream.push({ type: "done", reason: "stop", message: reply });
					else stream.push({ type: "error", reason: "error", error: outcome });
				});
				return stream;
			},
			SOURCE,
		);
		return () => sends;
	}

	/** One held completion through the retry: each attempt is admitted through the admission the retry hands it. */
	function complete(hold: () => void, signal?: AbortSignal, onRetry?: (info: OneshotRetryInfo) => void) {
		return retryTransientCompletion(
			(_attempt, admission) =>
				completeSimple(model, context, { apiKey: "k", signal, beforeDispatch: admission ?? hold }),
			{ ...fast, signal, beforeDispatch: hold, onRetry },
		);
	}

	// Failure mode: a refusal worded as a transient failure is retried after a backoff and sent once the admission
	// passes, and an `undefined` refusal is read as a missing message (a TypeError) instead of surfacing.
	it.each([
		["a transient-looking Error", Object.assign(new Error(TRANSIENT), { status: 503 })],
		["a transient-looking string", TRANSIENT],
		["undefined", undefined],
	])("ends a completion its admission refused with %s, unretried, with the refused value", async (_, refusal) => {
		const sends = provider();
		let admissions = 0;
		const hold = () => {
			if (++admissions === 1) throw refusal;
		};
		const retries: OneshotRetryInfo[] = [];
		let rejected: { error: unknown } | undefined;
		await complete(hold, undefined, info => retries.push(info)).catch((error: unknown) => {
			rejected = { error };
		});
		expect(retries).toEqual([]);
		expect(sends()).toBe(0);
		expect(admissions).toBe(1);
		expect(rejected).toBeDefined();
		expect(rejected?.error).toBe(refusal);
		// A later explicit request is a new request.
		expect((await complete(hold)).stopReason).toBe("stop");
		expect(sends()).toBe(1);
	});

	// Failure mode: an admission that throws once the caller cancelled is read as a refusal, or its transient-looking
	// error replaces the cancellation the caller asked for.
	it("ends a held completion cancelled before its admission throws as cancelled, unretried", async () => {
		const sends = provider();
		const controller = new AbortController();
		const reason = new Error("caller cancelled");
		let rejected: { error: unknown } | undefined;
		await complete(() => {
			controller.abort(reason);
			throw Object.assign(new Error(TRANSIENT), { status: 503 });
		}, controller.signal).catch((error: unknown) => {
			rejected = { error };
		});
		expect(rejected?.error).toBe(reason);
		expect(sends()).toBe(0);
	});

	it("still retries a real transient provider failure of a held completion", async () => {
		const sends = provider(send =>
			send === 1 ? message({ stopReason: "error", errorStatus: 503, errorMessage: TRANSIENT }) : "ok",
		);
		let admissions = 0;
		const final = await complete(() => {
			admissions++;
		});
		expect(final.stopReason).toBe("stop");
		expect(sends()).toBe(2);
		expect(admissions).toBe(2);
	});
});

describe("retryTransientCompletion of a completion whose fetch retained an admission", () => {
	const model = modelFixture({
		id: "oneshot-retained",
		api: "openai-completions",
		provider: "test-oneshot-retained",
		baseUrl: "https://oneshot-retained.invalid/v1",
	});
	const context: Context = { messages: [{ role: "user", content: "summarize", timestamp: 1 }] };
	const TRANSIENT = "503 service unavailable: overloaded_error";

	/** One completion through the retry over a `fetch` an earlier pass stamped an admission on; the call adds none. */
	function complete(fetch: FetchImpl, onRetry?: (info: OneshotRetryInfo) => void) {
		return retryTransientCompletion(
			(_attempt, admission) =>
				completeSimple(model, context, { apiKey: "k", fetch, beforeDispatch: admission, maxHttpAttempts: 1 }),
			{ ...fast, fetch, onRetry },
		);
	}

	// Failure mode: only each attempt's stream root hears the retained admission's refusal, so the retry reads a
	// transient-worded refusal as a failed attempt, backs off and sends once the admission passes; an `undefined`
	// refusal reads as a missing message (a TypeError) instead of surfacing.
	it.each([
		["a transient-looking Error", Object.assign(new Error(TRANSIENT), { status: 503 })],
		["a transient-looking string", TRANSIENT],
		["undefined", undefined],
	])(
		"ends a completion its retained admission refused with %s, unretried, with the refused value",
		async (_, refusal) => {
			const send = mock(async () => chatSse());
			const retained = refusingAdmission(refusal);
			const fetch = transportFetch(model, send, retained.beforeDispatch);
			const retries: OneshotRetryInfo[] = [];
			const outcome = await complete(fetch, info => retries.push(info)).then(
				() => ({ rejected: false, error: undefined }),
				(error: unknown) => ({ rejected: true, error }),
			);
			expect(retries).toEqual([]);
			expect(send).not.toHaveBeenCalled();
			expect(retained.calls()).toBe(1);
			expect(outcome.rejected).toBe(true);
			expect(outcome.error).toBe(refusal);
			// A later explicit request is a new request: the retained admission admits it.
			expect((await complete(fetch)).stopReason).toBe("stop");
			expect(send).toHaveBeenCalledTimes(1);
		},
	);

	it("still retries a real transient provider failure of a completion whose fetch retained an admission", async () => {
		const send = mock(async () =>
			send.mock.calls.length === 1 ? Response.json({ error: { message: TRANSIENT } }, { status: 503 }) : chatSse(),
		);
		const retained = mock(() => {});
		const retries: OneshotRetryInfo[] = [];
		const final = await complete(transportFetch(model, send, retained), info => retries.push(info));
		expect(final.stopReason).toBe("stop");
		expect(retries).toHaveLength(1);
		expect(send).toHaveBeenCalledTimes(2);
		expect(retained).toHaveBeenCalledTimes(2);
	});
});
