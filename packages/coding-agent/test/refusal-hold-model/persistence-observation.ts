import type { State, Event } from "./refusal-hold-model";
import type { PersistenceOrder, SaveWork } from "./persistence-order";
// Check the queue delta without calling the persistence mutator or transition.
export function persistenceEffectMatches(before: State, e: Event, after: State): boolean {
	const b = before.conversation,
		a = after.conversation;
	const creates = [
		"input-settled",
		"reply-record",
		"terminal-record",
		"tool-record",
		"tool-context",
		"fold",
		"take",
		"record-saved",
		"transcript-redrawn",
		"session-connection",
		"abort-completed",
		"transcript-reset",
		"acceptance-restored",
	].includes(e.type);
	if (!b.persistence && !creates) return a.persistence === undefined;
	const expected: PersistenceOrder = b.persistence ? structuredClone(b.persistence) : { work: [], next: 0 };
	const records: (readonly [string, string | undefined, boolean])[] = [];
	const isAppend = (id: string) => {
		const item = after.items.find(i => i.id === id || i.recordId === id);
		if (item) return !["vibe-mode-context", "plan-mode-context", "prewalk-plan"].includes(item.customType ?? "");
		const output = a.records.find(o => o.id === id);
		return !!output && !(output.role === "assistant" && output.outcome === "error" && !output.meaningful);
	};
	if (e.type === "input-settled")
		for (const id of e.ids)
			if (
				after.transcript.includes(id) &&
				!a.recordCommits?.some(c => c.id === id && c.generation === after.transcriptGeneration)
			)
				records.push([id, undefined, before.session.connected === false]);
	if (e.type === "fold" && e.disposition === "record")
		for (const id of e.ids)
			if (!a.recordCommits?.some(c => c.id === id && c.generation === after.transcriptGeneration))
				records.push([id, undefined, false]);
	if (e.type === "reply-record" || (e.type === "terminal-record" && before.session.connected !== false))
		records.push([e.record.id, undefined, false]);
	if (e.type === "tool-context" || (e.type === "tool-record" && !e.refused)) records.push([e.id, undefined, false]);
	if (e.type === "take")
		for (const restore of a.acceptanceRestorations ?? []) {
			if (b.acceptanceRestorations?.some(p => p.request === restore.request)) continue;
			for (const work of expected.work) if (!work.done && b.movedInputMarks?.includes(work.id)) work.done = true;
			const canonical = (id: string) => after.items.find(i => i.id === id || i.recordId === id)?.recordId ?? id;
			const physical =
				a.branchPath?.flatMap(entry => {
					const row = a.entries?.find(row => row.entry === entry);
					return row?.binding && row.binding !== "pending" ? [canonical(row.binding.id)] : [];
				}) ?? a.selected.map(canonical);
			for (const id of restore.missing ?? restore.chain.filter(id => !physical.includes(canonical(id))))
				records.push([id, restore.request, false]);
		}
	for (const [id, restoredFor, replay] of records) {
		if (
			!isAppend(id) ||
			expected.work.some(w => !w.done && w.id === id && w.restoredFor === restoredFor) ||
			(!restoredFor && a.chronologicalRecords?.includes(id))
		)
			continue;
		expected.work.push({
			id,
			epoch: a.saveEpoch ?? 0,
			generation: a.recordGeneration ?? 0,
			...(restoredFor ? { restoredFor } : {}),
			done: false,
			order: expected.next++,
			...(replay ? { replay: true } : {}),
		});
	}
	if (e.type === "session-connection" && !e.connected) expected.replay = { before: expected.next, active: false };
	if (e.type === "record-saved") {
		const id = after.items.find(i => i.id === e.id || i.recordId === e.id)?.id ?? e.id;
		const own = expected.work.find(w => w.id === id && w.restoredFor === e.restoredFor);
		if (own) {
			own.done = true;
			for (const later of expected.work)
				if (later.id === id && later.restoredFor && later.order > own.order) later.done = true;
		}
		if ((e.record || own?.replay) && expected.replay) expected.replay.active = true;
	}
	if (e.type === "acceptance-restored")
		for (const work of expected.work) if (work.restoredFor === e.request) work.done = true;
	if (e.type === "abort-completed") delete expected.replay;
	if (e.type === "transcript-redrawn")
		expected.redrawn = [...(expected.redrawn ?? []), ...expected.work.filter(w => w.done).map(w => w.id)];
	if (e.type === "transcript-reset" && !e.rollback) {
		const retained = (work: SaveWork) =>
			work.restoredFor
				? work.generation === (a.recordGeneration ?? 0)
				: work.epoch === (a.saveEpoch ?? 0) ||
					(work.generation === (a.recordGeneration ?? 0) &&
						a.pendingChainRepairs?.some(p => p.record === work.id) === true);
		expected.work = expected.work.filter(w => !w.done && retained(w));
		delete expected.replay;
		delete expected.redrawn;
	}
	return JSON.stringify(a.persistence) === JSON.stringify(expected);
}
