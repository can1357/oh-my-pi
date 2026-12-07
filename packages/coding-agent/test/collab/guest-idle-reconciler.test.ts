/**
 * Regression: a guest that missed the host's `agent_end` (or `agent_start`) across a reconnect
 * must reconcile its time meter and `Working…` row from the next host `state`/welcome snapshot.
 * The reconcilers are extracted from the private frame handler; this drives them directly.
 */
import { expect, it, mock } from "bun:test";
import {
	type GuestSnapshotActivityReconcilerCtx,
	reconcileGuestIdleHostState,
	reconcileGuestSnapshotHostState,
} from "@oh-my-pi/pi-coding-agent/collab/guest";

it.each([
	// Idle state frame: close the meter and clear any stale working row (turn, compaction, or retry).
	[
		"idle state",
		reconcileGuestIdleHostState,
		false,
		{ end: 1, start: 0, clear: [["turn"], ["retry"], ["compaction"]], ensure: 0 },
	],
	// Streaming state frame: live turns keep the meter open.
	["streaming state", reconcileGuestIdleHostState, true, { end: 0, start: 0, clear: [], ensure: 0 }],
	[
		"idle snapshot",
		reconcileGuestSnapshotHostState,
		false,
		{ end: 1, start: 0, clear: [["turn"], ["retry"], ["compaction"]], ensure: 0 },
	],
	// F4: a guest that missed `agent_start` mid-stream showed no spinner while the host kept working.
	["streaming snapshot", reconcileGuestSnapshotHostState, true, { end: 0, start: 1, clear: [], ensure: 1 }],
] as const)("reconciles a guest's activity UI from an %s", (_, reconcile, streaming, expected) => {
	const markActivityEnd = mock(() => {});
	const markActivityStart = mock(() => {});
	const clearWorking = mock((_kind?: string) => true);
	const ensureWorkingRow = mock(() => {});
	const ctx: GuestSnapshotActivityReconcilerCtx = {
		statusLine: { markActivityEnd, markActivityStart },
		clearWorking,
		ensureWorkingRow,
	};
	reconcile(ctx, streaming);
	const received: Record<string, unknown> = {
		end: markActivityEnd.mock.calls.length,
		start: markActivityStart.mock.calls.length,
		clear: clearWorking.mock.calls,
		ensure: ensureWorkingRow.mock.calls.length,
	};
	expect(received).toEqual(expected);
});

it("preserves compaction and retry working rows when the host reports them active", () => {
	const markActivityEnd = mock(() => {});
	const clearWorking = mock((_kind?: string) => true);
	reconcileGuestIdleHostState(
		{
			statusLine: { markActivityEnd },
			clearWorking,
		},
		false,
		{
			isCompacting: true,
			isRetrying: true,
		},
	);
	expect(markActivityEnd).toHaveBeenCalledTimes(1);
	expect(clearWorking.mock.calls).toEqual([["turn"]]);
});
