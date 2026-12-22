import { expectedInterrupt } from "./interrupt-observation";
import type { AbortGate, ClearGate, PendingTurn, InterruptSource } from "./interrupt-state";
import { expectedDrivenCalls, type DrivenCall } from "./driven-calls";
import { expectedRewind, type RewindState } from "./rewind-lifecycle";
import { inspect, rawItem, settle, type State, type Event } from "./refusal-hold-model";
export interface WakeControls {
	rewind?: RewindState;
	autoResumeSuppressed?: boolean;
	calls?: DrivenCall[];
	turnSettled?: boolean;
	abortGate?: AbortGate;
	clearGates?: ClearGate[];
	pendingTurns?: PendingTurn[];
	navigateKeep?: { call: string };
	peerHolds: number;
	pooled: boolean;
	assignmentPending: boolean;
	compacting: boolean;
	transitioning: boolean;
	admitted: boolean;
	paused: boolean;
	drainPaused?: boolean;
	yieldScheduled: boolean;
	window: number | null;
	transitionRecords: string[];
	nextWindow: number;
}
export const initialWake = (): WakeControls => ({
	peerHolds: 0,
	pooled: false,
	assignmentPending: false,
	compacting: false,
	transitioning: false,
	admitted: false,
	paused: false,
	yieldScheduled: false,
	window: null,
	transitionRecords: [],
	nextWindow: 0,
});
export type WakeEvent =
	| {
			type: "wake-gate";
			gate:
				| "peerHolds"
				| "pooled"
				| "assignmentPending"
				| "compacting"
				| "transitioning"
				| "admitted"
				| "paused"
				| "drainPaused"
				| "autoResumeSuppressed"
				| "turnSettled";
			value: boolean | number;
			call?: string;
			entry?: string;
			source?: InterruptSource;
			kind?: DrivenCall["kind"];
			open?: boolean;
			resetKind?: "navigate-tree" | "branch" | "btw-branch" | "switch" | "new" | "reset-context";
	  }
	| { type: "wake-schedule" }
	| { type: "wake-cancel"; window: number }
	| { type: "wake-close"; window: number }
	| { type: "wake-release-deferred" };
export function wakeReason(s: State, e: WakeEvent): string | undefined {
	if (
		e.type === "wake-gate" &&
		(e.gate === "peerHolds"
			? typeof e.value !== "number" || e.value < 0 || !Number.isInteger(e.value)
			: typeof e.value !== "boolean")
	)
		return "Wake gate value has wrong type";
	if ((e.type === "wake-close" || e.type === "wake-cancel") && s.wake.window !== e.window)
		return "Wake callback is stale";
}
export function applyWake(s: State, e: WakeEvent): void {
	if (e.type === "wake-gate") {
		(s.wake as unknown as Record<string, boolean | number>)[e.gate] = e.value;
		if (e.gate === "transitioning") s.wake.transitionRecords = [];
		return;
	}
	if (e.type === "wake-schedule") {
		if (!s.wake.yieldScheduled) s.wake.yieldScheduled = true;
		if (s.wake.window === null) s.wake.window = s.wake.nextWindow++;
		return;
	}
	if (e.type === "wake-cancel") {
		s.wake.window = null;
		s.wake.yieldScheduled = false;
		return;
	}
	if (e.type === "wake-release-deferred") {
		if (
			s.wake.pooled ||
			s.wake.peerHolds ||
			s.wake.assignmentPending ||
			s.wake.compacting ||
			s.wake.transitioning ||
			s.wake.admitted ||
			s.wake.paused ||
			s.wake.drainPaused
		)
			return;
		for (const id of s.queues.deferredWake)
			settle(s, [id], {
				type: "enqueue",
				origin: { queue: "idleWake", kind: inspect(rawItem(s, id)).queueKind, index: s.queues.idleWake.length },
			});
		return;
	}
	s.wake.window = null;
	s.wake.yieldScheduled = false;
	if (s.wake.compacting || s.wake.transitioning || s.wake.admitted || s.wake.paused || s.wake.drainPaused) return;
	for (const id of s.queues.idleWake) {
		const i = rawItem(s, id),
			defer = s.wake.pooled || (s.wake.peerHolds > 0 && i.peer) || (s.wake.assignmentPending && i.peer),
			queue = defer ? "deferredWake" : "aside";
		settle(s, [id], {
			type: "enqueue",
			origin: { queue, kind: inspect(i).queueKind, index: s.queues[queue].length },
		});
	}
}
export function checkWake(before: State, e: Event, after: State): string[] {
	const phase = expectedRewind(before, e);
	const interrupt = expectedInterrupt(before, e);
	const lifecycle = (wake: WakeControls): WakeControls => {
		const result = { ...wake };
		if (phase.rewind) result.rewind = phase.rewind;
		else delete result.rewind;
		if (interrupt.suppressed !== undefined) result.autoResumeSuppressed = interrupt.suppressed;
		else delete result.autoResumeSuppressed;
		if (interrupt.settled !== undefined) result.turnSettled = interrupt.settled;
		else delete result.turnSettled;
		for (const key of ["abortGate", "clearGates", "pendingTurns", "navigateKeep"] as const) {
			const value = interrupt[key];
			if (value === undefined) delete result[key];
			else Object.assign(result, { [key]: value });
		}
		const calls = expectedDrivenCalls(before, e);
		if (calls !== undefined) result.calls = calls;
		else delete result.calls;
		return result;
	};
	if (!["wake-gate", "wake-schedule", "wake-cancel", "wake-close", "wake-release-deferred"].includes(e.type)) {
		const expected = before.wake.transitioning
			? {
					...before.wake,
					transitionRecords: [
						...new Set([
							...before.wake.transitionRecords,
							...after.transcript.filter(id => !before.transcript.includes(id)),
						]),
					],
				}
			: before.wake;
		return JSON.stringify(after.wake) === JSON.stringify(lifecycle(expected)) ? [] : ["K1"];
	}
	const event = e as WakeEvent,
		expected = { ...before.wake };
	if (event.type === "wake-gate") {
		(expected as unknown as Record<string, boolean | number>)[event.gate] = event.value;
		if (event.gate === "transitioning") expected.transitionRecords = [];
	} else if (event.type === "wake-schedule") {
		expected.yieldScheduled = true;
		if (expected.window === null) expected.window = expected.nextWindow++;
	} else if (event.type !== "wake-release-deferred") {
		expected.window = null;
		expected.yieldScheduled = false;
	}
	if (JSON.stringify(lifecycle(expected)) !== JSON.stringify(after.wake)) return ["K1"];
	const block =
			before.wake.compacting ||
			before.wake.transitioning ||
			before.wake.admitted ||
			before.wake.paused ||
			before.wake.drainPaused,
		ids =
			event.type === "wake-close" && !block
				? before.queues.idleWake
				: event.type === "wake-release-deferred" &&
					  !block &&
					  !before.wake.pooled &&
					  !before.wake.peerHolds &&
					  !before.wake.assignmentPending
					? before.queues.deferredWake
					: [];
	for (const i of before.items) {
		const j = after.items.find(j => j.id === i.id);
		if (!j || JSON.stringify({ ...i, fate: null }) !== JSON.stringify({ ...j, fate: null })) return ["K1"];
		if (!ids.includes(i.id)) {
			if (JSON.stringify(i.fate) !== JSON.stringify(j.fate)) return ["K1"];
			continue;
		}
		const f = j.fate.tag === "reserved" ? j.fate.from : j.fate,
			queue =
				event.type === "wake-release-deferred"
					? "idleWake"
					: before.wake.pooled ||
						  (before.wake.peerHolds > 0 && i.peer) ||
						  (before.wake.assignmentPending && i.peer)
						? "deferredWake"
						: "aside";
		if (
			f.tag === "history" ||
			f.tag === "vanished" ||
			f.tag === "spent" ||
			f.custody.type !== "queue" ||
			f.custody.queue !== queue
		)
			return ["K1"];
	}
	if (
		before.requests.length !== after.requests.length ||
		JSON.stringify(before.transcript) !== JSON.stringify(after.transcript)
	)
		return ["K1"];
	return [];
}
