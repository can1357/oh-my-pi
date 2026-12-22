import { refilterSide } from "./side-held";
import { retryAbsent, retryProjectionMatches } from "./retry-view";
import { payloadRecords, orphanNoteRecords } from "./provider-records";
import type { State, Event, Request } from "./refusal-hold-model";
import { providerOnlyMode } from "./provider-mode";
export function selectedRecordContext(s: State): string[] {
	const records = [...s.conversation.selected];
	for (const output of s.conversation.liveOnly ?? []) {
		const at = output.after === null ? -1 : records.indexOf(output.after);
		records.splice(at + 1, 0, output.id);
	}
	for (const entry of s.entryHistory) {
		if (entry.type !== "compaction" || !entry.recordKept?.length) continue;
		const at = records.indexOf(entry.id),
			first = entry.recordKept.find(id => records.includes(id));
		if (at < 0 || !first) continue;
		records.splice(at, 1);
		records.splice(records.indexOf(first), 0, entry.id);
	}
	return records.filter(id => !s.conversation.summarized?.includes(id) && !retryAbsent(s, id));
}
export function plannedRecordSource(s: State, context: string[]): string[] {
	const prior = s.run?.detached
		? s.requests.filter(r => r.runId === s.run!.id && r.target !== "side").at(-1)
		: undefined;
	const chain = s.conversation.runs.find(r => r.id === s.run?.id)?.chain ?? [];
	const source = prior
		? [
				...(prior.recordContext ?? prior.context).filter(
					id => !s.conversation.records.some(o => o.id === id && o.runId === s.run!.id) || chain.includes(id),
				),
				...chain.filter(id => s.conversation.records.some(o => o.id === id)),
			]
		: selectedRecordContext(s);
	const records = [...new Set(source)].filter(id =>
		s.items.some(i => i.id === id) ? context.includes(id) : !s.conversation.summarized?.includes(id),
	);
	for (let n = 0; n < context.length; n++) {
		const id = context[n];
		if (records.includes(id)) continue;
		const later = context.slice(n + 1).find(x => records.includes(x));
		records.splice(later ? records.indexOf(later) : records.length, 0, id);
	}
	return records;
}
export function plannedRecordContext(
	s: State,
	context: string[],
	includeInterruptedThinking = false,
	staleToolResults: readonly string[] = [],
): string[] {
	return payloadRecords(s, plannedRecordSource(s, context), includeInterruptedThinking, true, staleToolResults);
}
export function recordContextReason(s: State, e: Extract<Event, { type: "model-call-start" }>): string | undefined {
	const records = e.recordContext ?? e.context;
	const side = e.target === "side" ? s.sides.find(op => op.id === e.sideId) : undefined;
	const source =
		side?.kind === "ephemeral-turn" ? refilterSide(s, side.recordContext ?? []) : plannedRecordSource(s, e.context);
	const eligibleNotes = orphanNoteRecords(s, source, e.includeInterruptedThinking, e.target !== "side");
	const notes = e.staleToolResults ?? [];
	if (
		new Set(notes).size !== notes.length ||
		JSON.stringify(records.filter(id => notes.includes(id))) !== JSON.stringify(notes) ||
		notes.some(id => !eligibleNotes.includes(id))
	)
		return "Request record context needs exact input projection and known unique outputs";
	if (
		new Set(records).size !== records.length ||
		records.some(id => !s.items.some(i => i.id === id) && !s.conversation.records.some(o => o.id === id)) ||
		JSON.stringify(records.filter(id => s.items.some(i => i.id === id))) !== JSON.stringify(e.context)
	)
		return "Request record context needs exact input projection and known unique outputs";
	if (
		e.target !== "side" &&
		!retryProjectionMatches(s, plannedRecordContext(s, e.context, e.includeInterruptedThinking, notes), records)
	)
		return "Main request needs its complete ordered provider records";
}
export function answeredRecords(s: State, r: Request): string[] {
	const accepted = new Set(
		s.requests.filter(q => q.runId === r.runId && q.target !== "side" && q.status === "accepted").flatMap(q => q.ids),
	);
	const eligible = new Set([...(s.conversation.runs.find(q => q.id === r.runId)?.chain ?? []), ...accepted]);
	return (r.recordContext ?? r.context).filter(
		id =>
			!s.conversation.summarized?.includes(id) &&
			(s.items.some(i => i.id === id)
				? eligible.has(id) && !providerOnlyMode(s.items.find(i => i.id === id)!)
				: s.conversation.records.some(o => o.id === id && o.runId === r.runId)),
	);
}
