import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { IdleTimeout } from "../../src/eval/idle-timeout";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

/** Advances `ms - 1` (still armed), then 1 more (fired). */
function expectFiresAfter(idle: IdleTimeout, ms: number): void {
	vi.advanceTimersByTime(ms - 1);
	expect(idle.signal.aborted).toBe(false);
	vi.advanceTimersByTime(1);
	expect(idle.signal.aborted).toBe(true);
}

describe("IdleTimeout", () => {
	it("aborts with a TimeoutError reason once the idle window elapses with no activity", () => {
		using idle = new IdleTimeout(40);
		expectFiresAfter(idle, 40);
		// Downstream timeout detection classifies the cancellation by this reason.
		expect(idle.signal.reason).toBeInstanceOf(DOMException);
		expect((idle.signal.reason as DOMException).name).toBe("TimeoutError");
		// Late activity must not un-abort or rearm a settled watchdog.
		idle.pause();
		idle.resume();
		expect(idle.signal.aborted).toBe(true);
	});

	it("reference-counts pauses and resumes with a fresh window", () => {
		using idle = new IdleTimeout(60);
		idle.pause();
		idle.pause();
		vi.advanceTimersByTime(1_000);
		idle.resume();
		vi.advanceTimersByTime(1_000);
		expect(idle.signal.aborted).toBe(false);
		idle.resume();
		expectFiresAfter(idle, 60);
	});

	it("never fires after dispose()", () => {
		const idle = new IdleTimeout(30);
		idle.dispose();
		vi.advanceTimersByTime(1_000);
		expect(idle.signal.aborted).toBe(false);
	});
});
