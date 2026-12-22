import type { State, Event } from "./refusal-hold-model";
export type InterruptSource =
	| "abort"
	| "prompt"
	| "retry"
	| "resume"
	| "queue-user"
	| "followUps"
	| "reset"
	| "navigate-keep";
export interface AbortGate {
	call: string;
}
export interface ClearGate {
	entry: string;
	call: string;
	source: "prompt" | "retry";
}
export interface PendingTurn {
	run: number;
	assigned: boolean;
}
export type TurnSettlementEvent = { type: "turn-settlement"; assigned: boolean };
export function interruptReason(s: State, e: Event): string | undefined {
	const w = s.wake,
		invalid = "Interrupt gate needs its observed source assignment in product order";
	if (w.abortGate && !(e.type === "wake-gate" && e.source === "abort")) return invalid;
	if (
		w.navigateKeep &&
		!(e.type === "wake-gate" && e.source === "navigate-keep" && e.call === w.navigateKeep.call) &&
		!(
			e.type === "queue-operation" &&
			(e.call.type === "extract-advisor" ||
				e.call.type === "drop-advisor-next" ||
				(e.call.type === "clear-yield" && e.call.kind === "advisor"))
		)
	)
		return invalid;
	if (e.type === "abort-requested" && e.userInterrupt) {
		if ([e.sessionStreaming, e.agentStreaming, e.queuedWork, e.pausedRun].some(x => typeof x !== "boolean"))
			return invalid;
		if ((e.sessionStreaming || e.queuedWork || e.pausedRun) && !w.calls?.some(c => c.call === e.call && c.open))
			return invalid;
	}
	if (e.type === "turn-settlement")
		return !w.pendingTurns?.length || e.assigned !== w.pendingTurns[0].assigned ? invalid : undefined;
	if (e.type !== "wake-gate" || !["autoResumeSuppressed", "turnSettled"].includes(e.gate)) return;
	const call = e.call && w.calls?.find(c => c.call === e.call);
	if (typeof e.value !== "boolean" || !call || !call.open || e.open !== true || e.kind !== call.kind) return invalid;
	if (e.source === "abort")
		return e.gate !== "autoResumeSuppressed" || e.value !== true || w.abortGate?.call !== e.call
			? invalid
			: undefined;
	if (e.gate === "turnSettled") return invalid;
	if (e.source === "prompt" || e.source === "retry") {
		if (
			e.value !== false ||
			!e.entry ||
			!w.clearGates?.some(g => g.entry === e.entry && g.call === e.call && g.source === e.source)
		)
			return invalid;
		return e.source === "retry"
			? call.kind !== "retry"
				? invalid
				: undefined
			: !["prompt", "send"].includes(call.kind)
				? invalid
				: undefined;
	}
	if (e.source === "navigate-keep")
		return !["navigate", "rewind-to", "branch-summary", "ext"].includes(call.kind) ||
			e.value !== true ||
			w.navigateKeep?.call !== e.call
			? invalid
			: undefined;
	if (e.value !== false) return invalid;
	if (e.source === "reset") {
		const sites = {
			"navigate-tree": ["navigate", "rewind-to", "branch-summary", "ext"],
			branch: ["branch", "branch-summary"],
			"btw-branch": ["btw"],
			switch: ["switch"],
			new: ["new"],
			"reset-context": ["reset-context"],
		} as const;
		if (!e.resetKind || !sites[e.resetKind]?.some(kind => kind === call.kind)) return invalid;
		if (w.rewind && e.resetKind !== "navigate-tree") return invalid;
		return;
	}
	if (e.source === "queue-user")
		return !["prompt", "send", "followUp", "steer", "ext"].includes(call.kind) ? invalid : undefined;
	if (e.source === "followUps") return call.kind !== "prompt" ? invalid : undefined;
	return e.source !== "resume" || call.kind !== "resume" ? invalid : undefined;
}
function turnAssignment(s: State): boolean {
	const loop = s.conversation.loopAssistants?.find(x => x.run === s.run?.id);
	const last = s.conversation.records.filter(o => o.runId === s.run?.id && o.role === "assistant").at(-1);
	return loop ? !loop.userInterrupted : !!last && !last.userInterrupted;
}
export function syncInterrupt(s: State, e: Event, before: State): void {
	const w = s.wake;
	if (e.type === "abort-requested" && e.userInterrupt && (e.sessionStreaming || e.queuedWork || e.pausedRun)) {
		if (e.agentStreaming || e.queuedWork || e.pausedRun) w.turnSettled = false;
		w.abortGate = { call: e.call! };
	}
	if (e.type === "entry" && !e.parent && e.call) {
		const c = before.wake.calls?.find(c => c.call === e.call && c.open),
			role = e.role ?? "input";
		const source =
			c?.kind === "retry" && role === "control"
				? "retry"
				: c && ["prompt", "send"].includes(c.kind) && role === "input"
					? "prompt"
					: undefined;
		if (source) (w.clearGates ??= []).push({ entry: e.id, call: e.call, source });
	}
	if (
		(e.type === "run-end" ||
			(e.type === "abort" && e.target !== "sides") ||
			(e.type === "transcript-reset" && !before.run?.detached && !["branch", "navigate-tree"].includes(e.kind))) &&
		before.run &&
		before.session.connected !== false
	) {
		if (!w.pendingTurns?.some(t => t.run === before.run!.id))
			(w.pendingTurns ??= []).push({ run: before.run.id, assigned: turnAssignment(before) });
	}
	if (e.type === "turn-settlement") {
		if (e.assigned) w.turnSettled = true;
		if (w.pendingTurns) w.pendingTurns = w.pendingTurns.slice(1);
	}
	if (e.type === "driven-call-end" && w.clearGates) w.clearGates = w.clearGates.filter(g => g.call !== e.call);
	if (e.type !== "wake-gate" || !["autoResumeSuppressed", "turnSettled"].includes(e.gate)) return;
	if (e.source === "reset" && e.resetKind === "navigate-tree" && before.wake.autoResumeSuppressed)
		w.navigateKeep = { call: e.call! };
	if (e.source === "navigate-keep") delete w.navigateKeep;
	w.autoResumeSuppressed = e.value as boolean;
	if (e.source === "abort") delete w.abortGate;
	if ((e.source === "prompt" || e.source === "retry") && w.clearGates)
		w.clearGates = w.clearGates.filter(g => !(g.entry === e.entry && g.call === e.call && g.source === e.source));
}
