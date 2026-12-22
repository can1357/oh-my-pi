import { selectedSaveLeaf } from "./rebuild-records";
import type { State, Event } from "./refusal-hold-model";
export type CallEndEvent = { type: "driven-call-end"; call: string };
export interface PendingSave {
	id: string;
	leaf: string | null;
	call: string;
	generation: number;
	sideId?: string;
}
export interface FoldEvidence {
	id: string;
	call?: string;
	generation: number;
}
function parentId(s: State, id: string): string {
	return s.items.find(i => i.id === id)?.recordId ?? id;
}
function eventCall(e: Event): string | undefined {
	return e.type === "fold" ||
		e.type === "record-saved" ||
		e.type === "input-settled" ||
		e.type === "compact-history" ||
		e.type === "transcript-reset"
		? e.call
		: undefined;
}
function publication(e: Event): string | undefined {
	return e.type === "compact-history" ? e.sideId : e.type === "transcript-reset" ? e.publish?.sideId : undefined;
}
function namedIds(e: Event): string[] {
	return (e.type === "fold" && e.disposition === "record") || e.type === "input-settled"
		? e.ids
		: e.type === "compact-history"
			? [e.summary]
			: e.type === "transcript-reset"
				? (e.publish?.ids ?? [])
				: [];
}
function sideEligible(s: State, e: Extract<Event, { type: "record-saved" }>): boolean {
	if (!e.sideId || !e.call) return false;
	const op = s.sides.find(op => op.id === e.sideId);
	if (
		!op ||
		!["branch-summary", "ephemeral-turn", "compaction"].includes(op.kind) ||
		op.status === "cancelled" ||
		op.status === "refused" ||
		s.conversation.closedCalls?.includes(e.call)
	)
		return false;
	const i = s.items.find(i => i.id === e.id || i.recordId === e.id);
	return !i || i.id === op.owner || i.provenance?.operation === op.id;
}
export function boundSaves(s: State, e: Event): PendingSave[] {
	const ids = namedIds(e),
		call = eventCall(e),
		side = publication(e);
	return call
		? (s.conversation.pendingSaves ?? []).filter(
				p => p.call === call && (!p.sideId || p.sideId === side) && ids.some(id => parentId(s, id) === p.id),
			)
		: [];
}
export function callEvidenceReason(s: State, e: Event): string | undefined {
	const invalid = "Pending journal save needs same-call provenance before the driven call ends";
	if (e.type === "driven-call-end")
		return !e.call || s.conversation.pendingSaves?.some(p => p.call === e.call) ? invalid : undefined;
	if (e.type === "record-saved" && e.call) {
		if (
			!e.call ||
			s.conversation.closedCalls?.includes(e.call) ||
			e.record ||
			(!s.items.some(i => i.id === e.id || i.recordId === e.id) && !sideEligible(s, e)) ||
			(e.sideId && !sideEligible(s, e)) ||
			s.conversation.pendingSaves?.some(p => p.id === e.id)
		)
			return invalid;
		const parent = e.leaf && s.conversation.pendingSaves?.find(p => p.id === e.leaf);
		if (parent && (parent.call !== e.call || parent.sideId !== e.sideId)) return invalid;
		return;
	}
	const ids = namedIds(e);
	if (!ids.length) return;
	const call = eventCall(e),
		side = publication(e),
		pending = s.conversation.pendingSaves?.filter(p => ids.some(id => parentId(s, id) === p.id)) ?? [];
	if (pending.some(p => p.call !== call || (p.sideId ? p.sideId !== side : p.generation !== s.transcriptGeneration)))
		return invalid;
	const selected = e.type === "transcript-reset" ? [...(e.recordHistory ?? e.history)] : [...s.conversation.selected];
	for (const id of ids) if (!selected.includes(id)) selected.push(id);
	for (const p of pending) {
		const at = selected.findIndex(id => parentId(s, id) === p.id),
			previous = selected[at - 1];
		const leaf =
			e.type === "transcript-reset"
				? selectedSaveLeaf(
						{ ...s, conversation: { ...s.conversation, selected } },
						{
							type: "record-saved",
							id: p.id,
							leaf: p.leaf,
							leafEntry: s.conversation.journal?.find(j => j.record === p.id)?.parent ?? null,
						},
					)
				: p.leaf;
		if (at < 0 || (previous ? parentId(s, previous) : null) !== leaf) return invalid;
	}
}
export function isPendingSave(s: State, e: Extract<Event, { type: "record-saved" }>): boolean {
	if (!e.call) return false;
	if (e.sideId) return sideEligible(s, e);
	const i = s.items.find(i => i.id === e.id || i.recordId === e.id);
	return (
		!!i &&
		!i.recorded &&
		!s.conversation.folded?.some(
			f => f.id === i.id && f.call === e.call && f.generation === s.transcriptGeneration,
		) &&
		!s.conversation.inputEmissions?.some(x => x.id === i.id)
	);
}
function pending(s: State, e: Extract<Event, { type: "record-saved" }>): PendingSave {
	return {
		id: e.id,
		leaf: e.leaf,
		call: e.call!,
		generation: s.transcriptGeneration,
		...(e.sideId ? { sideId: e.sideId } : {}),
	};
}
export function syncCallEvidence(s: State, e: Event, before: State): void {
	const c = s.conversation;
	if (e.type === "record-saved" && isPendingSave(before, e)) {
		(c.pendingSaves ??= []).push(pending(before, e));
		return;
	}
	const ids = namedIds(e),
		call = eventCall(e);
	if (e.type === "fold" && e.disposition === "record")
		for (const id of e.ids)
			(c.folded ??= []).push({ id, generation: s.transcriptGeneration, ...(call ? { call } : {}) });
	if (ids.length && call) {
		const bound = boundSaves(before, e);
		for (const p of bound) (c.recordCommits ??= []).push({ id: p.id, leaf: p.leaf, generation: p.generation });
		if (c.pendingSaves)
			c.pendingSaves = c.pendingSaves.filter(p => !bound.some(b => b.id === p.id && b.call === p.call));
	}
	if (e.type === "driven-call-end") (c.closedCalls ??= []).push(e.call);
}
export function checkCallEvidence(s: State, e: Event, a: State): string[] {
	if (callEvidenceReason(s, e)) return ["R5"];
	const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
	if (
		e.type === "driven-call-end" &&
		(!a.conversation.closedCalls?.includes(e.call) || a.conversation.pendingSaves?.some(p => p.call === e.call))
	)
		return ["R5"];
	for (const p of a.conversation.pendingSaves ?? [])
		if (!s.items.some(i => i.id === p.id || i.recordId === p.id) && !p.sideId) return ["R5"];
	const old = s.conversation.pendingSaves;
	if (e.type === "record-saved" && isPendingSave(s, e)) {
		if (!same(a.conversation.pendingSaves, [...(old ?? []), pending(s, e)])) return ["R5"];
	} else if (
		old &&
		!same(
			a.conversation.pendingSaves,
			old.filter(p => !boundSaves(s, e).some(b => b.id === p.id && b.call === p.call)),
		)
	)
		return ["R5"];
	const folded =
		e.type === "fold" && e.disposition === "record"
			? [
					...(s.conversation.folded ?? []),
					...e.ids.map(id => ({ id, generation: s.transcriptGeneration, ...(e.call ? { call: e.call } : {}) })),
				]
			: s.conversation.folded;
	if (!same(a.conversation.folded, folded)) return ["R5"];
	const closed =
		e.type === "driven-call-end" ? [...(s.conversation.closedCalls ?? []), e.call] : s.conversation.closedCalls;
	if (!same(a.conversation.closedCalls, closed)) return ["R5"];
	return [];
}
