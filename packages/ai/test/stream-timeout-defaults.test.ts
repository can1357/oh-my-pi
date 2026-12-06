import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	getOpenAIStreamFirstEventTimeoutMs,
	getOpenAIStreamIdleTimeoutMs,
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
	iterateWithTerminalGrace,
} from "@oh-my-pi/pi-ai/utils/idle-iterator";

const ENV_KEYS = [
	"PI_STREAM_IDLE_TIMEOUT_MS",
	"PI_OPENAI_STREAM_IDLE_TIMEOUT_MS",
	"PI_STREAM_FIRST_EVENT_TIMEOUT_MS",
	"PI_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS",
] as const;

const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
	for (const key of ENV_KEYS) {
		originalEnv[key] = Bun.env[key];
		delete Bun.env[key];
	}
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const prior = originalEnv[key];
		if (prior === undefined) {
			delete Bun.env[key];
		} else {
			Bun.env[key] = prior;
		}
	}
	vi.useRealTimers();
});

describe("stream timeout precedence", () => {
	const [idleEnv, openAIIdleEnv, firstEnv, openAIFirstEnv] = ENV_KEYS;
	it.each([
		["generic fallback", getStreamIdleTimeoutMs, {}, 300_000],
		["generic env", getStreamIdleTimeoutMs, { [idleEnv]: "42" }, 42],
		["generic disable", getStreamIdleTimeoutMs, { [idleEnv]: "0" }, undefined],
		["OpenAI fallback", getOpenAIStreamIdleTimeoutMs, {}, 300_000],
		["OpenAI override", getOpenAIStreamIdleTimeoutMs, { [idleEnv]: "42", [openAIIdleEnv]: "84" }, 84],
		["OpenAI disable", getOpenAIStreamIdleTimeoutMs, { [openAIIdleEnv]: "0" }, undefined],
	] as const)("resolves idle timeout: %s", (_label, resolve, env, expected) => {
		Object.assign(Bun.env, env);
		expect(resolve(300_000)).toBe(expected);
	});

	it.each([
		["fallback", undefined, 300_000, {}, 300_000],
		["fallback is the floor", 50_000, 300_000, {}, 300_000],
		["steady state is the floor", 500_000, 300_000, {}, 500_000],
		["environment override", undefined, 300_000, { [firstEnv]: "42" }, 42],
		["environment disable", undefined, 300_000, { [firstEnv]: "0" }, undefined],
		["global default", undefined, undefined, {}, 900_000],
	] as const)("resolves first event timeout: %s", (_label, idle, fallback, env, expected) => {
		Object.assign(Bun.env, env);
		expect(getStreamFirstEventTimeoutMs(idle, fallback)).toBe(expected);
	});

	it.each([
		["explicit idle floor", 1500, 100_000, { [firstEnv]: "20" }, 1500],
		["OpenAI env wins", 5_000, 100_000, { [openAIFirstEnv]: "42", [firstEnv]: "20" }, 42],
		["OpenAI env disables", 1500, 100_000, { [openAIFirstEnv]: "0" }, 0],
		["zero fallback disables", 300_000, 0, {}, 0],
		["inherits generic env", undefined, 300_000, { [firstEnv]: "42" }, 42],
		["inherits generic disable", 1500, 100_000, { [firstEnv]: "0" }, 0],
	] as const)("resolves OpenAI first event timeout: %s", (_label, idle, fallback, env, expected) => {
		Object.assign(Bun.env, env);
		expect(getOpenAIStreamFirstEventTimeoutMs(idle, fallback)).toBe(expected);
	});
});

const firstProgressOptions = {
	idleTimeoutMs: 1_000,
	errorMessage: "idle timeout",
	firstItemErrorMessage: "first progress timeout",
};

async function drainMicrotasksUntil(predicate: () => boolean, errorMessage: string): Promise<void> {
	for (let i = 0; i < 1000; i++) {
		if (predicate()) return;
		await Promise.resolve();
	}
	throw new Error(errorMessage);
}

describe("iterateWithIdleTimeout", () => {
	it("does not reset the first-progress deadline for no-progress items", async () => {
		async function* keepalives() {
			while (true) {
				await Bun.sleep(2);
				yield "keepalive";
			}
		}
		const items = iterateWithIdleTimeout(keepalives(), {
			...firstProgressOptions,
			firstItemTimeoutMs: 20,
			abortSignal: AbortSignal.timeout(150),
			isProgressItem: () => false,
		});
		await expect(Array.fromAsync(items)).rejects.toThrow("first progress timeout");
	});

	it("clears the first-item watchdog timer when the source rejects before progress", async () => {
		vi.useFakeTimers();
		const baselineTimers = vi.getTimerCount();

		const firstPull = Promise.withResolvers<IteratorResult<string>>();
		const source = { [Symbol.asyncIterator]: () => ({ next: () => firstPull.promise }) };
		const items = iterateWithIdleTimeout(source, { ...firstProgressOptions, firstItemTimeoutMs: 10 });
		const settled = items[Symbol.asyncIterator]()
			.next()
			.catch((error: unknown) => error);
		await drainMicrotasksUntil(() => vi.getTimerCount() > baselineTimers, "first-item watchdog was not armed");
		const error = new Error("stream failed");
		firstPull.reject(error);
		expect(await settled).toBe(error);
		expect(vi.getTimerCount()).toBe(baselineTimers);
	});

	it("clears the first-item watchdog and closes the upstream iterator on early return", async () => {
		vi.useFakeTimers();
		const baseline = vi.getTimerCount();
		let closed = false;
		async function* source() {
			try {
				yield "keepalive";
			} finally {
				closed = true;
			}
		}
		for await (const _ of iterateWithIdleTimeout(source(), {
			firstItemTimeoutMs: 10,
			idleTimeoutMs: 1_000,
			errorMessage: "idle timeout",
			firstItemErrorMessage: "first progress timeout",
			isProgressItem: () => false,
		}))
			break;
		expect(closed).toBe(true);
		expect(vi.getTimerCount()).toBe(baseline);
	});
});

describe("iterateWithIdleTimeout pending local work", () => {
	// A provider waiting on OUR local tool result legitimately sends nothing; the
	// watchdog slides its deadline while local work is pending instead of
	// aborting. The simulated work completes only once the watchdog has reached
	// an expired deadline and consulted the local-work probe, so these stay
	// causal on a loaded machine.
	it("still aborts a silent stream once local work has finished", async () => {
		const workDone = Promise.withResolvers<void>();
		let busy = true;
		async function* source() {
			yield "first";
			await workDone.promise;
			busy = false;
			// The provider genuinely stalls after the local work completed.
			await new Promise<never>(() => {});
			yield "never";
		}
		const items: string[] = [];
		let error: Error | undefined;
		try {
			for await (const item of iterateWithIdleTimeout(source(), {
				idleTimeoutMs: 50,
				errorMessage: "stalled",
				localWork: {
					get hasPendingLocalWork() {
						workDone.resolve();
						return busy;
					},
					localWorkSettledAt: 0,
				},
			})) {
				items.push(item);
			}
		} catch (err) {
			error = err as Error;
		}
		expect(items).toEqual(["first"]);
		expect(error?.message).toBe("stalled");
	});

	it("slides the first-event deadline while local work is pending", async () => {
		const workDone = Promise.withResolvers<void>();
		let probeCalls = 0;
		let busy = true;
		async function* source() {
			// Local bridge work before the model has produced any event.
			await workDone.promise;
			yield "first";
		}
		const items: string[] = [];
		for await (const item of iterateWithIdleTimeout(source(), {
			idleTimeoutMs: 50,
			firstItemTimeoutMs: 50,
			errorMessage: "stalled",
			firstItemErrorMessage: "first event timed out",
			localWork: {
				get hasPendingLocalWork() {
					probeCalls++;
					if (probeCalls >= 2) workDone.resolve();
					return busy;
				},
				localWorkSettledAt: 0,
			},
		})) {
			items.push(item);
			busy = false;
		}
		expect(items).toEqual(["first"]);
		expect(probeCalls).toBeGreaterThanOrEqual(2);
	});
});

describe("iterateWithTerminalGrace", () => {
	it.each([true, false])(
		"preserves late usage or detaches from a silent terminal stream (replies=%s)",
		async replies => {
			let finishedAt: number | undefined;
			let graceEnded = false;
			let upstreamClosed = false;
			async function* source() {
				try {
					yield "progress";
					yield "finish";
					if (replies) {
						await Bun.sleep(5);
						yield "usage";
					}
					await new Promise<never>(() => {});
				} finally {
					upstreamClosed = true;
				}
			}
			const seen: string[] = [];
			for await (const item of iterateWithTerminalGrace(source(), {
				finishedAtMs: () => finishedAt,
				graceMs: replies ? 100 : 20,
				onGraceEnd: () => {
					graceEnded = true;
				},
			})) {
				seen.push(item);
				if (item === "finish") finishedAt = Date.now();
				if (item === "usage") break;
			}
			expect(seen).toEqual(replies ? ["progress", "finish", "usage"] : ["progress", "finish"]);
			if (!replies) {
				expect(graceEnded).toBe(true);
				expect(upstreamClosed).toBe(false); // Parked mid-read; the transport must abort it.
			}
		},
	);

	it("reads a tail still arriving at the grace deadline to its end instead of aborting it", async () => {
		let finishedAt: number | undefined;
		let graceEnded = false;
		const tail = Promise.withResolvers<void>();
		const sourceEnded = Promise.withResolvers<string[]>();
		async function* source() {
			const delivered: string[] = [];
			try {
				yield "finish";
				await tail.promise;
				delivered.push("usage");
				yield "usage";
				delivered.push("[DONE]");
			} finally {
				sourceEnded.resolve(delivered);
			}
		}
		const seen: string[] = [];
		for await (const item of iterateWithTerminalGrace(source(), {
			finishedAtMs: () => finishedAt,
			graceMs: 20,
			drainMs: 60_000,
			onGraceEnd: () => {
				graceEnded = true;
			},
		})) {
			seen.push(item);
			finishedAt = Date.now();
		}
		// The consumer still stops at the grace deadline...
		expect(seen).toEqual(["finish"]);
		// ...while the late tail is read through to the source's end, not aborted.
		tail.resolve();
		expect(await sourceEnded.promise).toEqual(["usage", "[DONE]"]);
		expect(graceEnded).toBe(false);
	});

	it("aborts a source that stays open past the drain window", async () => {
		let finishedAt: number | undefined;
		let graceEnded = false;
		const aborted = Promise.withResolvers<void>();
		async function* source() {
			yield "finish";
			await new Promise<never>(() => {});
		}
		const seen: string[] = [];
		for await (const item of iterateWithTerminalGrace(source(), {
			finishedAtMs: () => finishedAt,
			graceMs: 20,
			drainMs: 500,
			onGraceEnd: () => {
				graceEnded = true;
				aborted.resolve();
			},
		})) {
			seen.push(item);
			finishedAt = Date.now();
		}
		expect(seen).toEqual(["finish"]);
		// The consumer is released at the grace deadline; the transport only at the drain deadline.
		expect(graceEnded).toBe(false);
		await aborted.promise;
	});
});
