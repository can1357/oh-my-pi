import { chainRepairReason } from "./chain-repair";
import { requestMoved } from "./request-moves";
import { settle, type State, type Event } from "./refusal-hold-model";
import { minimalRecordMoves } from "./minimal-record-moves";
export type AcceptanceRestoredEvent = { type: "acceptance-restored"; request: string; ids: string[]; saved: string[] };
export type TranscriptRedrawnEvent = {
	type: "transcript-redrawn";
	scheduler: "acceptance" | "run-chain";
	request?: string;
	restorations: string[];
	chainRepairs: number;
};
export interface PendingRestoration {
	request: string;
	generation: number;
	chain: string[];
	saved: string[];
	shown?: string[];
	span?: string[];
	before?: string[];
	after?: string[];
	missing?: string[];
}
export function restorationFor(s: State, request: string): PendingRestoration | undefined {
	return s.conversation.acceptanceRestorations?.find(
		p => p.request === request && p.generation === (s.conversation.recordGeneration ?? 0),
	);
}
function canonical(s: State, id: string): string {
	return s.items.find(i => i.id === id || i.recordId === id)?.recordId ?? id;
}
export function acceptancePlacement(
	s: State,
	p: PendingRestoration,
): { before: string[]; after: string[]; span: string[]; missing: string[] } {
	if (p.before && p.after && p.span && p.missing)
		return { before: p.before, after: p.after, span: p.span, missing: p.missing };
	const physical =
		s.conversation.branchPath?.flatMap(entry => {
			const row = s.conversation.entries?.find(row => row.entry === entry);
			return row?.binding && row.binding !== "pending" ? [canonical(s, row.binding.id)] : [];
		}) ?? s.conversation.selected.map(id => canonical(s, id));
	const missing = p.chain.filter(id => !physical.includes(canonical(s, id))),
		since =
			s.conversation.journal
				?.filter(j => s.conversation.branchPath?.includes(j.entry) && j.generation === s.transcriptGeneration)
				.map(j => j.id) ?? [];
	const shown = p.shown ?? s.conversation.selected;
	const first = p.chain.findIndex(id => missing.includes(id) || (since.includes(id) && !shown.includes(id)));
	const span = first < 0 ? [] : p.chain.slice(first),
		before = [...shown],
		remaining = before.filter(id => !span.includes(id));
	const anchor = remaining.findLastIndex(id => s.conversation.journal?.some(j => j.id === id));
	const after = [...remaining.slice(0, anchor + 1), ...span, ...remaining.slice(anchor + 1)];
	return { before, after, span, missing };
}
function logicalId(e: Extract<Event, { type: "entry-appended" | "record-saved" }>): string | undefined {
	return e.type === "record-saved" ? e.id : e.binding && e.binding !== "pending" ? e.binding.id : undefined;
}
export function acceptanceRestorationReason(s: State, e: Event): string | undefined {
	const invalid = "Acceptance restoration needs its current queued request and exact ordered chain saves";
	if ((e.type === "entry-appended" || e.type === "record-saved") && e.restoredFor) {
		const p = restorationFor(s, e.restoredFor),
			id = logicalId(e);
		if (
			!p ||
			(!id && !(e.type === "entry-appended" && e.binding === "pending")) ||
			e.movedInput ||
			e.acceptRequest ||
			e.endRequest
		)
			return invalid;
		const placement = acceptancePlacement(s, p);
		if (id && (!placement.missing.includes(id) || placement.missing[p.saved.length] !== id)) return invalid;
		if (e.type === "record-saved") {
			const append = s.conversation.entries?.find(row => row.entry === e.entry);
			if (append?.restoredFor !== e.restoredFor) return invalid;
		}
		return;
	}
	if (e.type === "acceptance-restored") {
		const p = restorationFor(s, e.request);
		if (!p) return invalid;
		const placement = acceptancePlacement(s, p);
		if (
			!placement.span.length ||
			JSON.stringify(p.saved) !== JSON.stringify(placement.missing) ||
			JSON.stringify(e.saved) !== JSON.stringify(p.saved) ||
			!minimalRecordMoves(placement.before, placement.after, e.ids)
		)
			return invalid;
		return;
	}
	if (e.type === "transcript-redrawn") return chainRepairReason(s, e);
	const pending = s.conversation.acceptanceRestorations ?? [];
	if ((e.type === "record-saved" || e.type === "entry-appended") && !e.restoredFor) {
		const id = logicalId(e);
		const work = s.conversation.persistence?.work,
			ordinary = work?.find(w => !w.done && w.id === id && !w.restoredFor),
			restore = work?.find(w => !w.done && w.restoredFor);
		if (
			id &&
			pending.some(p => acceptancePlacement(s, p).missing.includes(id)) &&
			!(ordinary && restore && ordinary.order < restore.order)
		)
			return "Moved accepted chain record waits for its restoration writer";
	}
}
function advanceShown(before: State, e: Event, after: State, shown: readonly string[]): string[] {
	if (e.type === "transcript-reset" && !e.rollback) return [...(e.recordHistory ?? e.history)];
	if (e.type === "acceptance-restored") {
		const restored = restorationFor(before, e.request);
		if (restored) return [...acceptancePlacement(before, restored).after];
	}
	if (e.type === "take" || e.type === "entry-appended" || e.type === "record-saved") return [...shown];
	const previous = before.conversation.selected,
		next = after.conversation.selected;
	const current = shown.filter(id => next.includes(id));
	for (let at = 0; at < next.length; at++) {
		const id = next[at];
		if (previous.includes(id) || current.includes(id)) continue;
		const left = next.slice(0, at).findLast(id => current.includes(id));
		current.splice(left === undefined ? 0 : current.indexOf(left) + 1, 0, id);
	}
	return current;
}
export function syncAcceptanceRestoration(s: State, e: Event, before: State): void {
	const c = s.conversation;
	for (const p of c.acceptanceRestorations ?? [])
		if (!p.before) p.shown = advanceShown(before, e, s, p.shown ?? before.conversation.selected);
	if (e.type === "transcript-reset" && !e.rollback && !["branch", "navigate-tree"].includes(e.kind)) {
		c.recordGeneration = (c.recordGeneration ?? 0) + 1;
		c.acceptanceRestorations = [];
	}
	if (e.type === "take") {
		const r = s.requests.find(r => r.id === e.request),
			old = before.requests.find(r => r.id === e.request);
		if (r?.target === "run" && old?.status !== "accepted" && requestMoved(before, r.id)) {
			const chain = c.requests.find(q => q.id === r.id)?.chain ?? [];
			if (chain.length)
				(c.acceptanceRestorations ??= []).push({
					request: r.id,
					generation: c.recordGeneration ?? 0,
					chain: [...chain],
					saved: [],
					shown: [...(c.acceptanceRestorations?.find(p => p.shown)?.shown ?? before.conversation.selected)],
				});
		}
	}
	if ((e.type === "entry-appended" || e.type === "record-saved") && e.restoredFor) {
		const p = restorationFor(s, e.restoredFor)!;
		if (!p.before) Object.assign(p, acceptancePlacement(before, p));
		if (e.type === "record-saved") p.saved.push(e.id);
	}
	if (e.type === "acceptance-restored") {
		const p = restorationFor(before, e.request)!,
			placement = acceptancePlacement(before, p);
		const inputs = placement.span.filter(id => s.items.some(i => i.id === id));
		settle(s, inputs, { type: "reset-history" });
		c.selected = [...placement.after];
		s.transcript = c.selected.filter(id => s.items.some(i => i.id === id));
		s.entryHistory = s.transcript.map(
			id =>
				s.entryHistory.find(row => row.id === id) ??
				s.historyArchive.find(row => row.id === id) ?? { type: "record", id, recordId: canonical(s, id) },
		);
		c.acceptanceRestorations = c.acceptanceRestorations?.filter(p => p.request !== e.request);
	}
	if (e.type !== "entry-appended" && e.type !== "record-saved" && e.type !== "acceptance-restored")
		c.acceptanceRestorations = c.acceptanceRestorations?.filter(
			p => p.saved.length || acceptancePlacement(s, p).span.length,
		);
}
export function checkAcceptanceRestoration(s: State, e: Event, a: State): string[] {
	if (acceptanceRestorationReason(s, e)) return ["R5"];
	const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y),
		generation =
			(s.conversation.recordGeneration ?? 0) +
			Number(e.type === "transcript-reset" && !e.rollback && !["branch", "navigate-tree"].includes(e.kind));
	const generationPresent =
		s.conversation.recordGeneration !== undefined ||
		(e.type === "transcript-reset" && !e.rollback && !["branch", "navigate-tree"].includes(e.kind));
	if (!same(a.conversation.recordGeneration, generationPresent ? generation : undefined)) return ["R5"];
	let pending = structuredClone(s.conversation.acceptanceRestorations);
	for (const p of pending ?? [])
		if (!p.before) {
			if (e.type === "transcript-reset" && !e.rollback) p.shown = [...(e.recordHistory ?? e.history)];
			else if (e.type === "acceptance-restored")
				p.shown = [...acceptancePlacement(s, restorationFor(s, e.request)!).after];
			else if (!["take", "entry-appended", "record-saved"].includes(e.type)) {
				const selected = a.conversation.selected;
				p.shown = (p.shown ?? s.conversation.selected).filter(id => selected.includes(id));
				for (let n = 0; n < selected.length; n++) {
					const id = selected[n];
					if (s.conversation.selected.includes(id) || p.shown.includes(id)) continue;
					let at = 0;
					for (let k = n - 1; k >= 0; k--)
						if (p.shown.includes(selected[k])) {
							at = p.shown.indexOf(selected[k]) + 1;
							break;
						}
					p.shown.splice(at, 0, id);
				}
			}
		}
	if (e.type === "transcript-reset" && !e.rollback && !["branch", "navigate-tree"].includes(e.kind)) {
		pending = [];
	}
	if (e.type === "take") {
		const old = s.requests.find(r => r.id === e.request),
			r = a.requests.find(r => r.id === e.request);
		if (r?.target === "run" && old?.status !== "accepted" && requestMoved(s, r.id)) {
			const chain = a.conversation.requests.find(q => q.id === r.id)?.chain ?? [];
			if (chain.length)
				(pending ??= []).push({
					request: r.id,
					generation,
					chain: [...chain],
					saved: [],
					shown: [...(pending?.find(p => p.shown)?.shown ?? s.conversation.selected)],
				});
		}
	}
	if ((e.type === "entry-appended" || e.type === "record-saved") && e.restoredFor) {
		const p = pending?.find(p => p.request === e.restoredFor);
		if (!p) return ["R5"];
		if (!p.before) Object.assign(p, acceptancePlacement(s, p));
		if (e.type === "record-saved") p.saved.push(e.id);
	}
	if (e.type === "acceptance-restored") {
		pending = pending?.filter(p => p.request !== e.request);
	}
	if (e.type !== "entry-appended" && e.type !== "record-saved" && e.type !== "acceptance-restored")
		pending = pending?.filter(p => p.saved.length || acceptancePlacement(a, p).span.length);
	if (!same(a.conversation.acceptanceRestorations, pending)) return ["R5"];
	if (e.type === "acceptance-restored") {
		const p = restorationFor(s, e.request)!,
			placement = acceptancePlacement(s, p);
		if (
			JSON.stringify(a.conversation.selected) !== JSON.stringify(placement.after) ||
			JSON.stringify(a.transcript) !== JSON.stringify(placement.after.filter(id => a.items.some(i => i.id === id)))
		)
			return ["R5"];
		if (a.conversation.acceptanceRestorations?.some(p => p.request === e.request)) return ["R5"];
		for (const i of s.items) {
			const n = a.items.find(n => n.id === i.id);
			if (
				!n ||
				n.deliveries !== i.deliveries ||
				n.carriedCount !== i.carriedCount ||
				n.entryGeneration !== i.entryGeneration
			)
				return ["R5"];
			if (
				placement.span.includes(i.id) &&
				(!n.recorded || n.fate.tag !== "history" || n.fate.snapshotRun !== undefined)
			)
				return ["R5"];
		}
	}
	return [];
}
