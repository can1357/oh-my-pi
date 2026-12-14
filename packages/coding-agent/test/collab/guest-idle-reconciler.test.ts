/**
 * Regression: a guest that missed the host's `agent_end` (or `agent_start`) across a reconnect
 * must reconcile its time meter, `Working…` row and run status from the next host `state`/welcome snapshot.
 * The reconcilers are extracted from the private frame handler; this drives them directly.
 */
import { expect, it, mock } from "bun:test";
import {
	type GuestSnapshotActivityReconcilerCtx,
	reconcileGuestIdleHostState,
	reconcileGuestSnapshotHostState,
} from "@oh-my-pi/pi-coding-agent/collab/guest";

it.each([
	// Idle state frame: close the meter and only the turn's row (a compaction or retry row is not the turn's).
	[
		"idle state",
		reconcileGuestIdleHostState,
		false,
		{ end: 1, start: 0, clear: [["turn"]], ensure: 0, run: [[false, {}]] },
	],
	// Streaming state frame: live turns keep the meter open.
	["streaming state", reconcileGuestIdleHostState, true, { end: 0, start: 0, clear: [], ensure: 0, run: [] }],
	[
		"idle snapshot",
		reconcileGuestSnapshotHostState,
		false,
		{ end: 1, start: 0, clear: [["turn"]], ensure: 0, run: [[false, {}]] },
	],
	// F4: a guest that missed `agent_start` mid-stream showed no spinner while the host kept working.
	[
		"streaming snapshot",
		reconcileGuestSnapshotHostState,
		true,
		{ end: 0, start: 1, clear: [], ensure: 1, run: [[true, {}]] },
	],
] as const)("reconciles a guest's activity UI from an %s", (_, reconcile, streaming, expected) => {
	const markActivityEnd = mock(() => {});
	const markActivityStart = mock(() => {});
	const clearWorking = mock((_kind?: string) => true);
	const ensureWorkingRow = mock(() => {});
	const reconcileMainRun = mock((_running: boolean, _activity?: object) => {});
	const ctx: GuestSnapshotActivityReconcilerCtx = {
		statusLine: { markActivityEnd, markActivityStart },
		clearWorking,
		ensureWorkingRow,
		eventController: { reconcileMainRun, reconcileHostViewActivity: async () => {} },
	};
	reconcile(ctx, streaming);
	const received: Record<string, unknown> = {
		end: markActivityEnd.mock.calls.length,
		start: markActivityStart.mock.calls.length,
		clear: clearWorking.mock.calls,
		ensure: ensureWorkingRow.mock.calls.length,
		run: reconcileMainRun.mock.calls,
	};
	expect(received).toEqual(expected);
});
