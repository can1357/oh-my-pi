import { selectedSaveLeaf } from "./rebuild-records";
import type { State, Event } from "./refusal-hold-model";
import type { OutputRecord } from "./conversation-records";
export interface RefusalIdentity {
	id: string;
	request: string | null;
	runId: number | null;
	kind: "classifier" | "terminal";
}
export interface RefusalRow {
	kind: "refusal-row";
	refusal: string;
	leaf: string | null;
	text: boolean;
	meaningful: boolean;
}
export function refusalIdentityReason(s: State, e: Event): string | undefined {
	if (e.type !== "refusal" || e.id === undefined) return;
	if (!e.id || e.accepted === false || s.conversation.refusals?.some(r => r.id === e.id))
		return "Refusal identity must be fresh and accepted";
}
export function refusalRowReason(s: State, e: Extract<Event, { type: "record-saved" }>): string | undefined {
	const d = e.record;
	if (!d || !("kind" in d)) return;
	const f = s.conversation.refusals?.find(r => r.id === d.refusal),
		previous = s.conversation.selected.at(-1),
		leaf = previous ? (s.items.find(i => i.id === previous)?.recordId ?? previous) : null;
	if (
		!f ||
		f.kind !== "terminal" ||
		d.kind !== "refusal-row" ||
		typeof d.text !== "boolean" ||
		typeof d.meaningful !== "boolean" ||
		f.runId === null ||
		(f.request !== null && !s.requests.some(r => r.id === f.request && r.target === "run" && r.runId === f.runId)) ||
		d.leaf !== e.leaf ||
		selectedSaveLeaf(s, e) !== leaf ||
		!e.id ||
		s.items.some(i => i.id === e.id) ||
		s.conversation.records.some(o => o.id === e.id || o.refusal === d.refusal)
	)
		return "Refusal row needs its accepted terminal refusal and exact saved predecessor";
}
export function refusalOutput(s: State, e: Extract<Event, { type: "record-saved" }>): OutputRecord | undefined {
	const d = e.record;
	if (!d || !("kind" in d)) return;
	const f = s.conversation.refusals!.find(r => r.id === d.refusal)!;
	return {
		id: e.id,
		request: f.request,
		runId: f.runId ?? -1,
		role: "assistant",
		outcome: "error",
		text: d.text,
		meaningful: d.meaningful,
		saved: true,
		refusal: d.refusal,
	};
}
export function syncRefusalIdentity(s: State, e: Event): void {
	if (e.type === "refusal" && e.id)
		(s.conversation.refusals ??= []).push({
			id: e.id,
			request: e.request ?? s.run?.pending ?? null,
			runId: s.run?.id ?? null,
			kind: e.kind,
		});
}
export function checkRefusalIdentity(s: State, e: Event, a: State): string[] {
	if (refusalIdentityReason(s, e)) return ["R5"];
	const expected =
		e.type === "refusal" && e.id
			? [
					...(s.conversation.refusals ?? []),
					{ id: e.id, request: e.request ?? s.run?.pending ?? null, runId: s.run?.id ?? null, kind: e.kind },
				]
			: s.conversation.refusals;
	return JSON.stringify(expected) === JSON.stringify(a.conversation.refusals) ? [] : ["R5"];
}
