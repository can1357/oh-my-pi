import type { State, Event } from "./refusal-hold-model";
import { recordMoves } from "./minimal-record-moves";
import { canonicalRecord } from "./journal-entries";
export type ChainRepairedEvent = { type: "chain-repaired"; ids: string[] };
export interface PendingChainRepair {
	record: string;
	run: number;
	generation: number;
	shown: string[];
	ready: boolean;
}
export interface RedrawWindow {
	scheduler: "acceptance" | "run-chain";
	request?: string;
	restorations: string[];
	chainRepairs: number;
}
function inChain(s: State, e: Event): boolean {
	if (e.type === "reply-record" || e.type === "tool-context") return true;
	return (
		e.type === "tool-record" &&
		!e.refused &&
		!s.conversation.records.some(
			o =>
				o.role === "assistant" &&
				o.outcome !== undefined &&
				o.request === e.request &&
				o.toolCalls?.includes(e.toolCall),
		)
	);
}
export function scheduleRedraw(
	window: RedrawWindow | null | undefined,
	e: Extract<Event, { type: "acceptance-restored" | "chain-repaired" }>,
): RedrawWindow {
	const next = window
		? structuredClone(window)
		: {
				scheduler: e.type === "acceptance-restored" ? ("acceptance" as const) : ("run-chain" as const),
				...(e.type === "acceptance-restored" ? { request: e.request } : {}),
				restorations: [],
				chainRepairs: 0,
			};
	if (e.type === "acceptance-restored") next.restorations.push(e.request);
	else next.chainRepairs++;
	return next;
}
export function chainPlacement(s: State, p: PendingChainRepair): { before: string[]; after: string[]; calls: boolean } {
	const chain = s.conversation.runs.find(run => run.id === p.run)?.chain ?? [],
		index = chain.indexOf(p.record),
		prefix = chain.slice(0, index + 1);
	const physical = s.conversation.chronologicalRecords ?? s.conversation.selected;
	const saved = (id: string) =>
		physical.includes(id) &&
		s.conversation.entries?.some(row => row.binding && row.binding !== "pending" && row.binding.id === id);
	const record = s.conversation.records.find(o => o.id === p.record);
	if (index < 0 || (record?.role !== "assistant" && prefix.slice(0, -1).some(id => !saved(id))))
		return { before: p.shown, after: p.shown, calls: false };
	const before = [...p.shown],
		after = [...before];
	for (const id of prefix) {
		if (after.some(shown => canonicalRecord(s, shown) === canonicalRecord(s, id)) || !saved(id)) continue;
		if (id !== p.record && !s.conversation.journal?.some(j => j.id === id && j.generation === s.transcriptGeneration))
			continue;
		const at = after.findIndex(other => chain.indexOf(other) > chain.indexOf(id));
		after.splice(at < 0 ? after.length : at, 0, id);
	}
	return { before, after, calls: JSON.stringify(before) !== JSON.stringify(after) };
}
export function chainRepairReason(s: State, e: Event): string | undefined {
	const pending = s.conversation.pendingChainRepairs ?? [],
		ready = pending.find(p => p.ready && chainPlacement(s, p).calls);
	if (e.type === "chain-repaired") {
		if (
			"request" in e ||
			!ready ||
			JSON.stringify(recordMoves(chainPlacement(s, ready).before, chainPlacement(s, ready).after)) !==
				JSON.stringify(e.ids)
		)
			return "Chain repair needs its saved run record and exact moved transcript records";
	}
	if (ready && !["chain-repaired", "entry-bound"].includes(e.type))
		return "Saved chain repair needs its synchronous transcript observation";
	if (e.type === "transcript-redrawn") {
		const w = s.conversation.pendingTranscriptRedraw;
		if (
			!w ||
			ready ||
			s.conversation.acceptanceRestorations?.length ||
			e.scheduler !== w.scheduler ||
			e.request !== w.request ||
			JSON.stringify(e.restorations) !== JSON.stringify(w.restorations) ||
			e.chainRepairs !== w.chainRepairs ||
			(e.scheduler === "run-chain" && Object.hasOwn(e, "request"))
		)
			return "Deferred transcript redraw needs its exact scheduling window";
	}
}
export function syncChainRepair(s: State, e: Event, before: State): void {
	const c = s.conversation;
	if (e.type === "transcript-reset" && !e.rollback && !["branch", "navigate-tree"].includes(e.kind))
		c.pendingChainRepairs = [];
	for (const p of c.pendingChainRepairs ?? []) {
		if (e.type === "transcript-reset" && !e.rollback) p.shown = [...(e.recordHistory ?? e.history)];
		else if (e.type === "acceptance-restored") p.shown = [...s.conversation.selected];
		else if (e.type === "chain-repaired") {
			const first = before.conversation.pendingChainRepairs?.find(p => p.ready && chainPlacement(before, p).calls);
			if (first) p.shown = [...chainPlacement(before, first).after];
		} else if (e.type === "reply-record" || e.type === "tool-context" || (e.type === "tool-record" && !e.refused)) {
			const id = e.type === "reply-record" ? e.record.id : e.id;
			if (!p.shown.includes(id)) p.shown.push(id);
		}
	}
	if ((e.type === "reply-record" || e.type === "tool-context" || e.type === "tool-record") && inChain(s, e)) {
		const id = e.type === "reply-record" ? e.record.id : e.id,
			r = s.requests.find(r => r.id === e.request);
		if (r?.runId !== null && r?.runId !== undefined) {
			const shown =
				before.conversation.pendingChainRepairs?.[0]?.shown ??
				before.conversation.acceptanceRestorations?.[0]?.shown ??
				before.conversation.selected;
			(c.pendingChainRepairs ??= []).push({
				record: id,
				run: r.runId,
				generation: c.recordGeneration ?? 0,
				shown: [...shown.filter(x => x !== id), id],
				ready: false,
			});
		}
	}
	if (e.type === "record-saved" && !e.restoredFor) {
		const p = c.pendingChainRepairs?.find(p => p.record === e.id);
		if (p) {
			p.ready = true;
			if (!chainPlacement(s, p).calls) c.pendingChainRepairs = c.pendingChainRepairs?.filter(q => q !== p);
		}
	}
	if (e.type === "chain-repaired") {
		const p = before.conversation.pendingChainRepairs!.find(p => p.ready && chainPlacement(before, p).calls)!;
		c.selected = [...chainPlacement(before, p).after];
		s.transcript = c.selected.filter(id => s.items.some(i => i.id === id));
		s.entryHistory = s.transcript.map(
			id =>
				s.entryHistory.find(h => h.id === id) ??
				s.historyArchive.find(h => h.id === id) ?? {
					type: "record",
					id,
					recordId: s.items.find(i => i.id === id)?.recordId ?? id,
				},
		);
		c.pendingChainRepairs = c.pendingChainRepairs?.filter(q => q.record !== p.record);
	}
	if (e.type === "acceptance-restored" || e.type === "chain-repaired")
		c.pendingTranscriptRedraw = scheduleRedraw(before.conversation.pendingTranscriptRedraw, e);
	if (e.type === "transcript-redrawn") c.pendingTranscriptRedraw = null;
}
export function checkChainRepair(s: State, e: Event, a: State): string[] {
	if (chainRepairReason(s, e)) return ["R5"];
	let window = s.conversation.pendingTranscriptRedraw;
	if (e.type === "acceptance-restored" || e.type === "chain-repaired") {
		const expected = window
			? { ...window, restorations: [...window.restorations] }
			: {
					scheduler: e.type === "acceptance-restored" ? ("acceptance" as const) : ("run-chain" as const),
					...(e.type === "acceptance-restored" ? { request: e.request } : {}),
					restorations: [],
					chainRepairs: 0,
				};
		if (e.type === "acceptance-restored") expected.restorations.push(e.request);
		else expected.chainRepairs++;
		window = expected;
	} else if (e.type === "transcript-redrawn") window = null;
	if (JSON.stringify(a.conversation.pendingTranscriptRedraw) !== JSON.stringify(window)) return ["R5"];
	const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
	let pending = structuredClone(s.conversation.pendingChainRepairs);
	if (e.type === "transcript-reset" && !e.rollback && !["branch", "navigate-tree"].includes(e.kind)) pending = [];
	for (const p of pending ?? []) {
		if (e.type === "transcript-reset" && !e.rollback) p.shown = [...(e.recordHistory ?? e.history)];
		else if (e.type === "acceptance-restored") p.shown = [...a.conversation.selected];
		else if (e.type === "chain-repaired") {
			const first = s.conversation.pendingChainRepairs?.find(q => q.ready && chainPlacement(s, q).calls);
			if (first) p.shown = [...chainPlacement(s, first).after];
		} else if (e.type === "reply-record" || e.type === "tool-context" || (e.type === "tool-record" && !e.refused)) {
			const id = e.type === "reply-record" ? e.record.id : e.id;
			if (!p.shown.includes(id)) p.shown.push(id);
		}
	}
	if ((e.type === "reply-record" || e.type === "tool-context" || e.type === "tool-record") && inChain(s, e)) {
		const id = e.type === "reply-record" ? e.record.id : e.id,
			r = s.requests.find(q => q.id === e.request);
		if (r?.runId !== null && r?.runId !== undefined) {
			const shown =
				s.conversation.pendingChainRepairs?.[0]?.shown ??
				s.conversation.acceptanceRestorations?.[0]?.shown ??
				s.conversation.selected;
			(pending ??= []).push({
				record: id,
				run: r.runId,
				generation: s.conversation.recordGeneration ?? 0,
				shown: [...shown.filter(x => x !== id), id],
				ready: false,
			});
		}
	}
	if (e.type === "record-saved" && !e.restoredFor) {
		const p = pending?.find(q => q.record === e.id);
		if (p) {
			p.ready = true;
			if (!chainPlacement(a, p).calls) pending = pending?.filter(q => q.record !== p.record);
		}
	}
	if (e.type === "chain-repaired") {
		const p = s.conversation.pendingChainRepairs?.find(q => q.ready && chainPlacement(s, q).calls);
		pending = pending?.filter(q => q.record !== p?.record);
	}
	if (!same(a.conversation.pendingChainRepairs, pending)) return ["R5"];
	if (e.type === "chain-repaired") {
		const p = s.conversation.pendingChainRepairs?.find(p => p.ready && chainPlacement(s, p).calls);
		if (!p) return ["R5"];
		const placement = chainPlacement(s, p);
		if (
			JSON.stringify(a.conversation.selected) !== JSON.stringify(placement.after) ||
			a.conversation.pendingChainRepairs?.some(q => q.record === p.record)
		)
			return ["R5"];
		for (const i of s.items) {
			const n = a.items.find(n => n.id === i.id);
			if (
				!n ||
				n.deliveries !== i.deliveries ||
				n.carriedCount !== i.carriedCount ||
				n.entryGeneration !== i.entryGeneration
			)
				return ["R5"];
		}
	}
	return [];
}
