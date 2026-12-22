import type { State, Event } from "./refusal-hold-model";
import type { AbortGate, ClearGate, PendingTurn } from "./interrupt-state";
export interface InterruptProjection {
	suppressed: boolean | undefined;
	settled: boolean | undefined;
	abortGate: AbortGate | undefined;
	clearGates: ClearGate[] | undefined;
	pendingTurns: PendingTurn[] | undefined;
	navigateKeep: { call: string } | undefined;
}
export function expectedInterrupt(s: State, e: Event): InterruptProjection {
	let suppressed = s.wake.autoResumeSuppressed,
		settled = s.wake.turnSettled,
		abortGate = s.wake.abortGate && { ...s.wake.abortGate },
		clearGates = s.wake.clearGates?.map(x => ({ ...x })),
		pendingTurns = s.wake.pendingTurns?.map(x => ({ ...x })),
		navigateKeep = s.wake.navigateKeep && { ...s.wake.navigateKeep };
	if (
		e.type === "abort-requested" &&
		e.userInterrupt === true &&
		(e.sessionStreaming === true || e.queuedWork === true || e.pausedRun === true)
	) {
		abortGate = { call: e.call! };
		if (e.agentStreaming === true || e.queuedWork === true || e.pausedRun === true) settled = false;
	}
	if (e.type === "entry" && !e.parent && e.call) {
		const owner = s.wake.calls?.find(c => c.open && c.call === e.call),
			role = e.role ?? "input";
		if (owner?.kind === "retry" && role === "control")
			(clearGates ??= []).push({ entry: e.id, call: e.call, source: "retry" });
		else if (owner && ["prompt", "send"].includes(owner.kind) && role === "input")
			(clearGates ??= []).push({ entry: e.id, call: e.call, source: "prompt" });
	}
	const ending =
		e.type === "run-end" ||
		(e.type === "abort" && e.target !== "sides") ||
		(e.type === "transcript-reset" && !s.run?.detached && !["branch", "navigate-tree"].includes(e.kind));
	if (ending && s.run && s.session.connected !== false && !pendingTurns?.some(t => t.run === s.run!.id)) {
		const last = s.conversation.records.filter(o => o.role === "assistant" && o.runId === s.run!.id).at(-1);
		const loop = s.conversation.loopAssistants?.find(x => x.run === s.run!.id);
		(pendingTurns ??= []).push({
			run: s.run.id,
			assigned: loop ? loop.userInterrupted !== true : !!last && last.userInterrupted !== true,
		});
	}
	if (e.type === "turn-settlement") {
		if (e.assigned) settled = true;
		pendingTurns = pendingTurns?.slice(1);
	}
	if (e.type === "driven-call-end") clearGates = clearGates?.filter(g => g.call !== e.call);
	if (e.type === "wake-gate" && e.gate === "autoResumeSuppressed") {
		if (e.source === "reset" && e.resetKind === "navigate-tree" && s.wake.autoResumeSuppressed)
			navigateKeep = { call: e.call! };
		if (e.source === "navigate-keep") navigateKeep = undefined;
		suppressed = e.value as boolean;
		if (e.source === "abort") abortGate = undefined;
		if (e.source === "prompt" || e.source === "retry")
			clearGates = clearGates?.filter(g => g.entry !== e.entry || g.call !== e.call || g.source !== e.source);
	}
	return { suppressed, settled, abortGate, clearGates, pendingTurns, navigateKeep };
}
