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
	// Idle state frame omitting flags (older host): closes meter, clears only "turn", passes undefined flags.
	[
		"idle state",
		reconcileGuestIdleHostState,
		false,
		undefined,
		{
			end: 1,
			start: 0,
			clear: [["turn"]],
			ensure: 0,
			run: [[false, { isCompacting: undefined, isRetrying: undefined }]],
		},
	],
	// Streaming state frame: live turns keep the meter open.
	[
		"streaming state",
		reconcileGuestIdleHostState,
		true,
		undefined,
		{ end: 0, start: 0, clear: [], ensure: 0, run: [] },
	],
	[
		"idle snapshot",
		reconcileGuestSnapshotHostState,
		false,
		undefined,
		{
			end: 1,
			start: 0,
			clear: [["turn"]],
			ensure: 0,
			run: [[false, { isCompacting: undefined, isRetrying: undefined }]],
		},
	],
	// F4: a guest that missed `agent_start` mid-stream showed no spinner while the host kept working.
	[
		"streaming snapshot",
		reconcileGuestSnapshotHostState,
		true,
		undefined,
		{ end: 0, start: 1, clear: [], ensure: 1, run: [[true, { isCompacting: undefined, isRetrying: undefined }]] },
	],
	[
		"streaming snapshot with settled flags",
		reconcileGuestSnapshotHostState,
		true,
		{ isCompacting: false, isRetrying: false },
		{
			end: 0,
			start: 1,
			clear: [["retry"], ["compaction"]],
			ensure: 1,
			run: [[true, { isCompacting: false, isRetrying: false }]],
		},
	],
	[
		"idle state with settled flags",
		reconcileGuestIdleHostState,
		false,
		{ isCompacting: false, isRetrying: false },
		{
			end: 1,
			start: 0,
			clear: [["turn"], ["retry"], ["compaction"]],
			ensure: 0,
			run: [[false, { isCompacting: false, isRetrying: false }]],
		},
	],
	[
		"idle state with active flags",
		reconcileGuestIdleHostState,
		false,
		{ isCompacting: true, isRetrying: true },
		{
			end: 1,
			start: 0,
			clear: [["turn"]],
			ensure: 0,
			run: [[false, { isCompacting: true, isRetrying: true }]],
		},
	],
	[
		"idle state with empty flags object",
		reconcileGuestIdleHostState,
		false,
		{},
		{
			end: 1,
			start: 0,
			clear: [["turn"]],
			ensure: 0,
			run: [[false, { isCompacting: undefined, isRetrying: undefined }]],
		},
	],
] as const)("reconciles a guest's activity UI from an %s", (_, reconcile, streaming, flags, expected) => {
	const markActivityEnd = mock(() => {});
	const markActivityStart = mock(() => {});
	const clearWorking = mock((_kind?: string) => true);
	const ensureWorkingRow = mock(() => {});
	const reconcileMainRun = mock(
		(_running: boolean, _options?: { isCompacting?: boolean; isRetrying?: boolean }) => {},
	);
	const ctx: GuestSnapshotActivityReconcilerCtx = {
		statusLine: { markActivityEnd, markActivityStart },
		clearWorking,
		ensureWorkingRow,
		eventController: { reconcileMainRun },
	};
	reconcile(ctx, streaming, flags);
	const received: Record<string, unknown> = {
		end: markActivityEnd.mock.calls.length,
		start: markActivityStart.mock.calls.length,
		clear: clearWorking.mock.calls,
		ensure: ensureWorkingRow.mock.calls.length,
		run: reconcileMainRun.mock.calls,
	};
	expect(received).toEqual(expected);
});
