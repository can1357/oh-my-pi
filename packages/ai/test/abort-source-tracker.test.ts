import { expect, it } from "bun:test";
import { createAbortSourceTracker } from "@oh-my-pi/pi-ai/utils/abort";

const localReason = new Error("idle timeout");
const callerReason = "Interrupted by user";

// Caller cancellation must suppress automatic retry even after a watchdog abort.
it.each([
	[[], false, false],
	[["caller"], true, false],
	[["local"], false, true],
	[["local", "caller"], true, false],
	[["caller", "local"], true, false],
] as const)("tracks abort order %j", (order, callerAborted, localAborted) => {
	const caller = new AbortController();
	const tracker = createAbortSourceTracker(caller.signal);
	for (const source of order) {
		if (source === "caller") caller.abort(callerReason);
		else tracker.abortLocally(localReason);
	}
	expect(tracker.requestSignal.aborted).toBe(order.length > 0);
	expect(tracker.wasCallerAbort()).toBe(callerAborted);
	expect(tracker.getLocalAbortReason()).toBe(localAborted ? localReason : undefined);
	expect(tracker.getCallerAbortReason()).toBe(callerAborted ? callerReason : undefined);
});

it("does not invent a reason for a bare caller abort", () => {
	const caller = new AbortController();
	const tracker = createAbortSourceTracker(caller.signal);
	caller.abort();
	expect(tracker.wasCallerAbort()).toBe(true);
	expect(tracker.getCallerAbortReason()).toBeUndefined();
});

it("propagates a watchdog abort when no caller signal exists", () => {
	const tracker = createAbortSourceTracker(undefined);
	tracker.abortLocally(localReason);
	expect(tracker.requestSignal.reason).toBe(localReason);
	expect(tracker.getLocalAbortReason()).toBe(localReason);
	expect(tracker.wasCallerAbort()).toBe(false);
});
