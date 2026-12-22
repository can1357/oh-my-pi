import { persistenceEffectMatches } from "./persistence-observation";
import type { State, Event } from "./refusal-hold-model";
import { providerOnlyMode } from "./provider-mode";
import { acceptancePlacement } from "./acceptance-restoration";
export interface SaveWork {
	id: string;
	epoch: number;
	generation: number;
	restoredFor?: string;
	done: boolean;
	order: number;
	replay?: boolean;
}
export interface PersistenceOrder {
	work: SaveWork[];
	next: number;
	replay?: { before: number; active: boolean };
	redrawn?: string[];
}
const relevant: Record<string, true> = {
	"input-settled": true,
	"reply-record": true,
	"terminal-record": true,
	"tool-record": true,
	"tool-context": true,
	fold: true,
	take: true,
	"record-saved": true,
	"transcript-redrawn": true,
	"session-connection": true,
	"abort-completed": true,
	"transcript-reset": true,
	"acceptance-restored": true,
};
export function predictsAppend(s: State, id: string): boolean {
	const i = s.items.find(i => i.id === id || i.recordId === id);
	if (i) return !providerOnlyMode(i);
	const o = s.conversation.records.find(o => o.id === id);
	return !!o && !(o.role === "assistant" && o.outcome === "error" && !o.meaningful);
}
function current(s: State, w: SaveWork): boolean {
	return w.restoredFor
		? w.generation === (s.conversation.recordGeneration ?? 0)
		: w.epoch === (s.conversation.saveEpoch ?? 0) ||
				(w.generation === (s.conversation.recordGeneration ?? 0) &&
					s.conversation.pendingChainRepairs?.some(p => p.record === w.id) === true);
}
export function pendingAppends(s: State): SaveWork[] {
	return (s.conversation.persistence?.work ?? []).filter(
		w => !w.done && current(s, w) && (w.restoredFor || !s.conversation.movedInputMarks?.includes(w.id)),
	);
}
export function replacesAfterDrain(s: State, e: Event): boolean {
	return (
		(e.type === "transcript-reset" && !e.rollback && ["new", "switch", "conversation", "btw"].includes(e.kind)) ||
		(e.type === "compact-history" && s.session.connected === false)
	);
}
function logicalId(s: State, e: Event): string | undefined {
	if (e.type === "record-saved") return s.items.find(i => i.id === e.id || i.recordId === e.id)?.id ?? e.id;
	if (e.type === "entry-appended" && e.binding && e.binding !== "pending") {
		const binding = e.binding;
		return s.items.find(i => i.id === binding.id || i.recordId === binding.id)?.id ?? binding.id;
	}
}
export function persistenceReason(s: State, e: Event): string | undefined {
	const p = s.conversation.persistence,
		pending = pendingAppends(s);
	if (
		e.type === "transcript-redrawn" &&
		p?.replay?.active &&
		s.conversation.records.some(
			o =>
				o.role === "assistant" &&
				o.outcome === "aborted" &&
				o.toolCalls?.some(
					call =>
						!s.conversation.records.some(
							t => t.role === "toolResult" && t.request === o.request && t.toolCall === call,
						),
				),
		)
	)
		return "Deferred transcript redraw waits for the whole disconnected replay";
	if (e.type === "transcript-redrawn" && pending.length)
		return "Deferred transcript redraw waits for predicted queued appends";
	if (
		replacesAfterDrain(s, e) &&
		(pending.length || s.conversation.acceptanceRestorations?.length || s.conversation.pendingTranscriptRedraw)
	)
		return "Conversation replacement waits for its earlier persistence queue";
	if (
		e.type === "dispose-sealed" &&
		(pending.length || s.conversation.acceptanceRestorations?.length || s.conversation.pendingTranscriptRedraw)
	)
		return "Dispose seals only after its predicted queued appends";
	if (e.type !== "record-saved" && e.type !== "entry-appended" && e.type !== "acceptance-restored") return;
	const id = logicalId(s, e),
		restore = "restoredFor" in e ? e.restoredFor : undefined;
	if (restore) {
		const first = s.conversation.acceptanceRestorations?.[0];
		if (
			!first ||
			first.request !== restore ||
			pending.some(
				w => w.order < (p?.work.find(w => w.restoredFor === restore)?.order ?? Infinity) && !w.restoredFor,
			)
		)
			return "Acceptance restoration must follow its persistence queue position";
	}
	if (e.type === "acceptance-restored") {
		if (s.conversation.acceptanceRestorations?.[0]?.request !== e.request)
			return "Acceptance restoration must follow its persistence queue position";
		return;
	}
	const own = pending.find(w => w.id === id && w.restoredFor === restore);
	const awaiting =
		e.type === "entry-appended"
			? pending.filter(
					w =>
						!s.conversation.entries?.some(
							row =>
								row.binding &&
								row.binding !== "pending" &&
								row.binding.id === w.id &&
								(!w.restoredFor || row.restoredFor === w.restoredFor),
						),
				)
			: pending;
	if (own && awaiting[0] !== own && !own.replay) return "Record save must follow its persistence queue order";
	const described = e.type === "record-saved" && !!e.record;
	if (
		(described || own?.replay) &&
		p?.replay &&
		(pending.some(w => w.order < p.replay!.before) || s.conversation.acceptanceRestorations?.length)
	)
		return "Disconnected replay waits for every earlier queued save";
	if (p?.replay?.active && own && !own.replay) return "Disconnected replay cannot interleave another persistence item";
	if (id && p?.redrawn?.includes(id) && !restore && !("movedInput" in e && e.movedInput))
		return "Earlier queued append cannot arrive after its redraw";
}
export function syncPersistence(s: State, e: Event, before: State): void {
	if (!s.conversation.persistence && !relevant[e.type]) return;
	const c = s.conversation,
		p = (c.persistence ??= { work: [], next: 0 });
	const add = (id: string, restoredFor?: string, replay = false) => {
		if (!predictsAppend(s, id) || p.work.some(w => !w.done && w.id === id && w.restoredFor === restoredFor)) return;
		if (!restoredFor && c.chronologicalRecords?.includes(id)) return;
		p.work.push({
			id,
			epoch: c.saveEpoch ?? 0,
			generation: c.recordGeneration ?? 0,
			...(restoredFor ? { restoredFor } : {}),
			done: false,
			order: p.next++,
			...(replay ? { replay: true } : {}),
		});
	};
	if (e.type === "input-settled")
		for (const id of e.ids)
			if (
				s.transcript.includes(id) &&
				!c.recordCommits?.some(x => x.id === id && x.generation === s.transcriptGeneration)
			)
				add(id, undefined, before.session.connected === false);
	if (e.type === "fold" && e.disposition === "record")
		for (const id of e.ids)
			if (!c.recordCommits?.some(x => x.id === id && x.generation === s.transcriptGeneration)) add(id);
	if (e.type === "reply-record") add(e.record.id);
	if (e.type === "terminal-record" && before.session.connected !== false) add(e.record.id);
	if ((e.type === "tool-record" && !e.refused) || e.type === "tool-context") add(e.id);
	if (e.type === "take")
		for (const r of c.acceptanceRestorations ?? [])
			if (!before.conversation.acceptanceRestorations?.some(q => q.request === r.request)) {
				for (const w of p.work) if (!w.done && before.conversation.movedInputMarks?.includes(w.id)) w.done = true;
				const missing = acceptancePlacement(s, r).missing;
				for (const id of missing) add(id, r.request);
			}
	if (e.type === "session-connection" && !e.connected) p.replay = { before: p.next, active: false };
	if (e.type === "record-saved") {
		const id = logicalId(s, e),
			w = p.work.find(w => w.id === id && w.restoredFor === e.restoredFor);
		if (w) w.done = true;
		if (w)
			for (const later of p.work)
				if (later.id === id && later.restoredFor && later.order > w.order) later.done = true;
		if ((e.record || w?.replay) && p.replay) p.replay.active = true;
	}
	if (e.type === "acceptance-restored") for (const w of p.work) if (w.restoredFor === e.request) w.done = true;
	if (e.type === "abort-completed") delete p.replay;
	if (e.type === "transcript-redrawn")
		p.redrawn = [...(p.redrawn ?? []), ...p.work.filter(w => w.done).map(w => w.id)];
	if (e.type === "transcript-reset" && !e.rollback) {
		p.work = p.work.filter(w => !w.done && current(s, w));
		delete p.replay;
		delete p.redrawn;
	}
}
export function checkPersistence(s: State, e: Event, a: State): string[] {
	if (persistenceReason(s, e) || !persistenceEffectMatches(s, e, a)) return ["PERSIST"];
	return [];
}
export function redrawDomainReason(s: State, e: Event): string | undefined {
	if (
		e.type === "driven-call-end" &&
		(s.conversation.pendingTranscriptRedraw || s.conversation.acceptanceRestorations?.length)
	)
		return "HARNESS: driven call boundary waits for queued redraw readiness";
}
export function pendingRedrawObligation(s: State): string | undefined {
	return s.conversation.pendingTranscriptRedraw
		? "LOST TRANSITION: deferred transcript redraw remains unobserved"
		: undefined;
}
