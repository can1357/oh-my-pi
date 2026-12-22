import type { State, Event } from "./refusal-hold-model";
export interface UsageEvidence {
	entry: string;
	sessionId: string;
	callBound: boolean;
}
const rows = (s: State) => (s.conversation.entries ?? []).filter(row => !!row.usageRequest);
function bindingEvent(e: Event): { sideId: string; call: string | undefined } | undefined {
	if (e.type === "side-call" && !e.phase) return { sideId: e.id, call: e.call };
	if (e.type === "compact-history") return { sideId: e.sideId, call: e.call };
	if (e.type === "record-saved" && e.sideId) return { sideId: e.sideId, call: e.call };
}
function resolved(s: State, row: ReturnType<typeof rows>[number]): boolean {
	const r = s.requests.find(r => r.id === row.usageRequest),
		evidence = s.conversation.usageEvidence?.find(x => x.entry === row.entry);
	return (
		!!r &&
		r.target === "side" &&
		r.sideId === row.usageSideId &&
		r.status !== "started" &&
		r.sessionId === evidence?.sessionId &&
		!!evidence?.callBound
	);
}
export function usageReason(s: State, e: Event): string | undefined {
	const invalid = "Usage entry needs one settled side request in its original session";
	if (
		e.type === "entry-appended" &&
		(e.usageRequest !== undefined ||
			e.usageSideId !== undefined ||
			e.usageCall !== undefined ||
			(e.row.type === "other" && e.row.entryType === "model_usage"))
	) {
		if (
			e.row.type !== "other" ||
			e.row.entryType !== "model_usage" ||
			e.binding !== null ||
			!e.usageRequest ||
			!e.usageSideId ||
			rows(s).some(row => row.usageRequest === e.usageRequest) ||
			s.conversation.closedCalls?.includes(e.usageCall ?? "")
		)
			return invalid;
		const r = s.requests.find(r => r.id === e.usageRequest),
			op = s.sides.find(o => o.id === e.usageSideId);
		if (op?.call !== undefined && op.call !== e.usageCall)
			return "Usage forward reference must match its side operation and call";
		if (r) {
			if (
				r.target !== "side" ||
				r.sideId !== e.usageSideId ||
				r.sessionId !== s.session.id ||
				r.status === "started" ||
				(r.startedDisposed &&
					(!r.disposeOwner ||
						r.disposeOwner !== s.disposal?.call ||
						s.disposal.sealed ||
						s.disposal.completed ||
						!op ||
						op.kind !== "dispose-closing" ||
						op.call !== r.disposeOwner))
			)
				return invalid;
		} else if (
			(!op && !e.usageCall) ||
			(op && (op.kind !== "compaction" || (op.roundPhase === "finished" && !op.retrospective)))
		)
			return "Usage forward reference needs its open compaction operation";
	}
	if (e.type === "model-call-start") {
		const pending = rows(s).filter(row => row.usageRequest === e.id);
		if (
			pending.some(
				row =>
					e.target !== "side" ||
					row.usageSideId !== e.sideId ||
					s.conversation.usageEvidence?.find(x => x.entry === row.entry)?.sessionId !== s.session.id,
			)
		)
			return "Usage forward reference must match its side operation and call";
		if (
			e.startedDisposed !== undefined &&
			(e.target !== "side" || typeof e.startedDisposed !== "boolean" || (!s.disposed && e.startedDisposed))
		)
			return "Deferred side request needs its actual onset provenance";
		const op = s.sides.find(o => o.id === e.sideId);
		if (op?.retrospective && e.startedDisposed !== false)
			return "Deferred side request needs its actual onset provenance";
	}
	if (
		e.type === "side-call" &&
		!e.phase &&
		e.startedDisposed !== undefined &&
		(typeof e.startedDisposed !== "boolean" || (!s.disposed && e.startedDisposed))
	)
		return "Deferred side request needs its actual onset provenance";
	const binding = bindingEvent(e);
	if (binding) {
		const pending = rows(s).filter(row => row.usageSideId === binding.sideId);
		if (e.type === "side-call" && !e.phase && pending.length && e.kind !== "compaction")
			return "Usage forward reference needs its open compaction operation";
		if (pending.some(row => (e.type !== "side-call" || binding.call !== undefined) && row.usageCall !== binding.call))
			return "Usage forward reference must match its side operation and call";
	}
	if (
		e.type === "side-call" &&
		e.phase === "disposed" &&
		e.kind === "compaction" &&
		rows(s).some(row => row.usageSideId === e.id && !resolved(s, row))
	)
		return "Usage forward reference must bind before its operation closes";
	if (e.type === "driven-call-end" && rows(s).some(row => row.usageCall === e.call && !resolved(s, row)))
		return "Usage forward reference must bind before its operation closes";
	if (e.type === "driven-call-end" && s.sides.some(o => o.call === e.call && o.retrospective))
		return "Usage forward reference must bind before its operation closes";
}
export function syncUsage(s: State, e: Event, before: State): void {
	if (e.type === "entry-appended" && e.usageRequest) {
		const op = before.sides.find(o => o.id === e.usageSideId);
		(s.conversation.usageEvidence ??= []).push({
			entry: e.entry,
			sessionId: before.session.id,
			callBound: !!op && op.call === e.usageCall,
		});
	}
	const binding = bindingEvent(e);
	if (binding)
		for (const evidence of s.conversation.usageEvidence ?? []) {
			const row = rows(s).find(row => row.entry === evidence.entry);
			if (row?.usageSideId === binding.sideId && row.usageCall === binding.call) evidence.callBound = true;
		}
}
export function checkUsage(s: State, e: Event, a: State): string[] {
	if (usageReason(s, e)) return ["J1"];
	let want = s.conversation.usageEvidence?.map(x => ({ ...x }));
	if (e.type === "entry-appended" && e.usageRequest) {
		const op = s.sides.find(o => o.id === e.usageSideId);
		(want ??= []).push({ entry: e.entry, sessionId: s.session.id, callBound: !!op && op.call === e.usageCall });
	}
	const binding = bindingEvent(e);
	if (binding)
		for (const evidence of want ?? []) {
			const row = rows(s).find(row => row.entry === evidence.entry);
			if (row?.usageSideId === binding.sideId && row.usageCall === binding.call) evidence.callBound = true;
		}
	return JSON.stringify(want) === JSON.stringify(a.conversation.usageEvidence) ? [] : ["J1"];
}
