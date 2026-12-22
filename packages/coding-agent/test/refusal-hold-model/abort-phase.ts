import type { State, Event } from "./refusal-hold-model";
export type AbortRequestedEvent = {
	type: "abort-requested";
	target?: "run" | "sides" | "all";
	sideIds?: string[];
	cause?: "session-abort";
	preserveCompaction?: boolean;
	userInterrupt?: boolean;
	sessionStreaming?: boolean;
	agentStreaming?: boolean;
	queuedWork?: boolean;
	pausedRun?: boolean;
	call?: string;
};
export type AbortCompletedEvent = { type: "abort-completed" };
export function abortImmediate(s: State, e: Event): boolean {
	return e.type === "abort-requested" || (e.type === "abort" && !s.abortBarrier);
}
export function abortPhaseReason(s: State, e: Event): string | undefined {
	const barrier = s.abortBarrier;
	if (e.type === "abort-requested" && (barrier || e.target === "sides"))
		return "Abort needs its current run or pending side operation";
	if (
		e.type === "abort" &&
		s.run &&
		e.target !== "sides" &&
		(!barrier || barrier.phase !== "loop" || s.run.id !== barrier.runId)
	)
		return "Abort needs its current run or pending side operation";
	if (e.type === "abort-completed" && (!barrier || barrier.phase === "loop"))
		return "Abort needs its current run or pending side operation";
	if (
		barrier &&
		(e.type === "take" || e.type === "live-accept" || e.type === "resend" || e.type === "request-written")
	) {
		const request = s.requests.find(r => r.id === e.request);
		if (request && request.target !== "side" && request.runId === barrier.runId)
			return "Provider start requires a current unaccepted permitted request";
	}
	if (barrier && e.type === "model-call-start" && e.target !== "side" && s.run?.id === barrier.runId)
		return "Run request needs its current streaming owner";
	if (
		barrier &&
		e.type === "claim" &&
		(!e.ids.length ||
			e.continuation !== undefined ||
			(e.controls?.length ?? 0) > 0 ||
			e.ids.some(id => {
				const i = s.items.find(i => i.id === id);
				return i?.source === "session-stop-continuation" && i.customType === "session-stop-continuation";
			}))
	)
		return "Run claim must have current ready input or explicit control";
	if (barrier && e.type === "prepare-claim" && !s.run)
		return "Preparation claim needs fresh identity and an available deliverable prefix";
	if (barrier && e.type === "hidden-take" && !e.owner) return "Ownerless hidden take needs its scheduled turn";
	if (barrier && e.type === "enqueue" && e.requireClient)
		return "Active steering requires the client prompt actual run claim";
}
