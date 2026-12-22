import type { State, Event } from "./refusal-hold-model";
import type { HistoryEntry } from "./entry-history";
export function chronologyReason(s: State, e: Event): string | undefined {
	const rows = e.type === "entry-appended" ? [e] : e.type === "transcript-reset" ? e.branchEntries : undefined;
	if (!rows) return;
	for (const row of rows) {
		const b = row.binding;
		if (b === "pending") continue;
		if (b === undefined) return "Physical record row needs its observed logical binding or background null";
		if (row.row.type === "message" && b === null)
			return "Physical branch message needs its exact logical record binding";
		if (
			b &&
			b.kind === "item" &&
			!s.items.some(i => i.id === b.id || i.recordId === b.id) &&
			!(e.type === "transcript-reset" && (e.recordHistory ?? e.history).includes(b.id))
		)
			return "Physical record binding names an unknown logical identity";
	}
}
function history(s: State, ids: string[]): HistoryEntry[] {
	return ids.flatMap(id => {
		const item = s.items.find(i => i.id === id || i.recordId === id);
		if (!item) return [{ type: "record" as const, id, recordId: id }];
		const old = s.historyArchive.find(x => x.recordId === item.recordId);
		return [old ? { ...old, id: item.id } : { type: "record" as const, id: item.id, recordId: item.recordId }];
	});
}
export function syncChronology(s: State, e: Event): void {
	if (e.type === "transcript-reset" && e.branchEntries) {
		s.conversation.branchPath = e.branchEntries.map(x => x.entry);
		s.conversation.chronologicalRecords = e.branchEntries.flatMap(x =>
			x.binding && x.binding !== "pending" ? [x.binding.id] : [],
		);
	}
	if (e.type === "entry-appended") {
		const path: string[] = [];
		let cursor = e.leaf ?? null;
		const seen = new Set<string>();
		while (cursor) {
			if (seen.has(cursor)) throw Error("Physical leaf ancestry cycles");
			seen.add(cursor);
			const row = s.conversation.entries?.find(row => row.entry === cursor);
			if (!row) throw Error("Physical leaf ancestry is missing");
			path.unshift(row.entry);
			cursor = row.parent;
		}
		s.conversation.branchPath = path;
	}
	if (
		(e.type === "entry-bound" && s.conversation.branchPath) ||
		(e.type === "entry-appended" && s.conversation.branchPath)
	)
		s.conversation.chronologicalRecords = s.conversation.branchPath!.flatMap(id => {
			const row = s.conversation.entries?.find(x => x.entry === id);
			return row?.binding && row.binding !== "pending" ? [row.binding.id] : [];
		});
	if (s.conversation.chronologicalRecords)
		s.chronologicalEntryHistory = history(s, s.conversation.chronologicalRecords);
}
export function checkChronology(s: State, e: Event, a: State): string[] {
	if (chronologyReason(s, e)) return ["J1"];
	let path = s.conversation.branchPath?.slice(),
		records = s.conversation.chronologicalRecords?.slice();
	if (e.type === "driven-call-end" && s.disposal?.call === e.call && s.disposal.sealed) {
		path = [];
		records = [];
	}
	if (a.entryHistory.map(x => x.id).join("\0") !== a.transcript.join("\0")) return ["J1"];
	if (e.type === "transcript-reset" && e.branchEntries) {
		path = e.branchEntries.map(x => x.entry);
		records = e.branchEntries.flatMap(x => (x.binding && x.binding !== "pending" ? [x.binding.id] : []));
	}
	if (e.type === "entry-appended") {
		path = [];
		let cursor = e.leaf ?? null;
		const seen = new Set<string>();
		while (cursor) {
			if (seen.has(cursor)) return ["J1"];
			seen.add(cursor);
			const row = cursor === e.entry ? e : s.conversation.entries?.find(row => row.entry === cursor);
			if (!row) return ["J1"];
			path.unshift(row.entry);
			cursor = row.parent;
		}
	}
	if ((e.type === "entry-appended" || e.type === "entry-bound") && path)
		records = path.flatMap(id => {
			const row =
					e.type === "entry-appended" && id === e.entry ? e : s.conversation.entries?.find(x => x.entry === id),
				binding = e.type === "entry-bound" && id === e.entry ? e.binding : row?.binding;
			return binding && binding !== "pending" ? [binding.id] : [];
		});
	if (
		JSON.stringify(path) !== JSON.stringify(a.conversation.branchPath) ||
		JSON.stringify(records) !== JSON.stringify(a.conversation.chronologicalRecords)
	)
		return ["J1"];
	const expected = records
		? records.flatMap(id => {
				const item = a.items.find(i => i.id === id || i.recordId === id);
				if (!item) return [{ type: "record" as const, id, recordId: id }];
				const prior =
					s.historyArchive.find(x => x.recordId === item.recordId) ??
					a.entryHistory.find(x => x.recordId === item.recordId);
				return [
					prior ? { ...prior, id: item.id } : { type: "record" as const, id: item.id, recordId: item.recordId },
				];
			})
		: s.chronologicalEntryHistory;
	return JSON.stringify(expected) === JSON.stringify(a.chronologicalEntryHistory) ? [] : ["J1"];
}
