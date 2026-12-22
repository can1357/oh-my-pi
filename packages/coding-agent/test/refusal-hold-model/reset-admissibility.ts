import { handbackReason } from "./session-transitions";
import { publicationIds, publicationReason } from "./side-publication";
import type { State, Event, Fate } from "./refusal-hold-model";
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function resetAdmissibility(s: State, e: Event): string[] {
	if (e.type !== "transcript-reset") return [];
	if (handbackReason(s, e)) return ["A6"];
	if (
		e.kind === "navigate-tree" &&
		s.wake.transitioning &&
		s.wake.transitionRecords.some(id => s.transcript.includes(id) && !e.history.includes(id))
	)
		return ["S4"];
	if (publicationReason(s, e)) return ["S4"];
	if ((e.rollback && e.kind !== "switch") || (e.sessionId !== undefined && !e.sessionId)) return ["A6"];
	if (
		(e.kind === "conversation" && (s.run || e.history.length)) ||
		(e.kind === "rewind" && (s.run || JSON.stringify(e.history) !== JSON.stringify(s.transcript)))
	)
		return ["A6"];
	if (e.rollback) return [];
	if (
		(["new", "dispose"].includes(e.kind) && e.history.length) ||
		((e.load?.length ?? 0) > 0 && !["navigate-tree", "switch", "btw"].includes(e.kind))
	)
		return ["A6"];
	if (
		e.kind === "branch" &&
		e.history.some((id, n) => s.transcript[n] !== id) &&
		e.history.some((id, n) => s.providerHistory[n] !== id)
	)
		return ["A6"];
	const live = !!s.run && ["branch", "navigate-tree"].includes(e.kind);
	if (
		!live &&
		["branch", "navigate-tree"].includes(e.kind) &&
		[...s.queues.steer, ...s.queues.followUp].some(
			id => s.items.find(i => i.id === id)?.originKind === "explicit" && !e.keep.includes(id),
		)
	)
		return ["A6"];
	const loaded = e.load ?? [];
	if (
		new Set(loaded.map(x => x.id)).size !== loaded.length ||
		loaded.some(x => s.items.some(i => i.id === x.id) || !e.history.includes(x.id))
	)
		return ["A6"];
	for (const id of e.history) {
		if (publicationIds(e).includes(id)) continue;
		const load = loaded.find(x => x.id === id),
			i = s.items.find(i => i.id === (load?.from ?? id)),
			f = i && (base(i.fate) ?? (i.fate.tag === "vanished" ? i.fate.discardedHistory : null));
		if (
			!i ||
			!i.recorded ||
			!["input", "side"].includes(i.role) ||
			!f ||
			f.tag !== "history" ||
			e.keep.includes(id) ||
			(!load && i.fate.tag === "vanished") ||
			(f.parked && f.parked.id !== (e.sessionId ?? s.session.id)) ||
			(!load && !s.transcript.includes(id) && f.parked?.id !== e.sessionId)
		)
			return ["A6"];
	}
	if (e.kind === "navigate-tree") {
		let prefix = 0;
		const navigationHistory = e.history.every((id, n) => s.transcript[n] === id) ? s.transcript : s.providerHistory;
		while (prefix < e.history.length && e.history[prefix] === navigationHistory[prefix]) prefix++;
		if (e.history.slice(prefix).some(id => !loaded.some(x => x.id === id) && !publicationIds(e).includes(id)))
			return ["A6"];
	}
	return [];
}
