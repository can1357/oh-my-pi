import { afterEach, describe, expect, it, vi } from "bun:test";
import { armPreResponseTimeout } from "@oh-my-pi/pi-ai/utils/idle-iterator";

// Disarm the header deadline when headers arrive so it cannot abort an active body (#2422).
describe("armPreResponseTimeout", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("passes the caller signal through unchanged when no positive timeout is configured", () => {
		const caller = new AbortController().signal;
		expect(armPreResponseTimeout(caller, undefined).signal).toBe(caller);
		expect(armPreResponseTimeout(caller, 0).signal).toBe(caller);
		expect(armPreResponseTimeout(caller, -5).signal).toBe(caller);
		expect(armPreResponseTimeout(undefined, undefined).signal).toBeUndefined();
	});

	it("aborts at the deadline with a TimeoutError when never cleared", () => {
		vi.useFakeTimers();
		const { signal } = armPreResponseTimeout(undefined, 50);
		expect(signal?.aborted).toBe(false);
		vi.advanceTimersByTime(49);
		expect(signal?.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(signal?.aborted).toBe(true);
		expect(signal?.reason).toMatchObject({ name: "TimeoutError", message: "The operation timed out." });
	});

	it("never aborts once cleared, even long past the deadline", () => {
		vi.useFakeTimers();
		const { signal, clear } = armPreResponseTimeout(undefined, 50);
		clear(); // headers arrived — disarm before the body streams
		vi.advanceTimersByTime(10_000);
		expect(signal?.aborted).toBe(false);
	});

	it("combines the caller signal so a caller abort still cancels after clearing", () => {
		const caller = new AbortController();
		const { signal, clear } = armPreResponseTimeout(caller.signal, 60_000);
		clear();
		expect(signal?.aborted).toBe(false);
		caller.abort(new Error("caller cancelled"));
		expect(signal!.aborted).toBe(true);
		expect((signal!.reason as Error).message).toBe("caller cancelled");
	});
});
