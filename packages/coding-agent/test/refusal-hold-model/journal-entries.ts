import { savedAppendReason } from "./rewind-history";
import type { State, Event, Fate } from "./refusal-hold-model";
import { hasRestoration } from "./record-restoration";
export interface JournalEntry {
	entry: string;
	record: string;
	id: string;
	parent: string | null | undefined;
	generation: number;
	restoration: number;
	observed: boolean;
}
export interface SelectedEntry {
	id: string;
	entry: string;
}
export interface RecordHold {
	record: string;
	generation: number;
}
const base = (f: Fate) =>
	f.tag === "reserved" ? f.from : f.tag === "vanished" ? f.discardedHistory : f.tag === "spent" ? null : f;
export function canonicalRecord(s: State, id: string): string {
	return s.items.find(i => i.id === id || i.recordId === id)?.recordId ?? id;
}
export function selectedEntry(s: State, id: string): string | undefined {
	return (
		s.conversation.selectedEntries?.find(x => x.id === id)?.entry ??
		s.conversation.selectedEntries?.find(x => canonicalRecord(s, x.id) === canonicalRecord(s, id))?.entry
	);
}
function restoration(s: State, id: string): number {
	let result = 0;
	for (const [r, n] of (s.conversation.restored ?? []).map((r, n) => [r, n] as const))
		if (r.generation === s.transcriptGeneration && canonicalRecord(s, r.id) === canonicalRecord(s, id))
			result = n + 1;
	return result;
}
export function journalReason(s: State, e: Event): string | undefined {
	const invalid = "Journal observation needs fresh physical entry and matching logical and physical predecessor";
	if (e.type === "record-saved") {
		const append = savedAppendReason(s, e);
		if (append) return append;
		const known = s.conversation.journal?.find(j => j.entry === e.entry);
		if (
			!e.entry ||
			!Object.hasOwn(e, "leafEntry") ||
			(known && (known.observed || known.record !== canonicalRecord(s, e.id)))
		)
			return invalid;
		const pendingParent = e.leaf && s.conversation.pendingSaves?.find(p => p.id === e.leaf && p.call === e.call);
		if (
			e.leaf === null
				? e.leafEntry !== null
				: !e.leafEntry ||
					(!pendingParent && selectedEntry(s, e.leaf) !== undefined && selectedEntry(s, e.leaf) !== e.leafEntry)
		)
			return invalid;
		const parent = e.leafEntry && s.conversation.journal?.find(j => j.entry === e.leafEntry);
		if (parent && canonicalRecord(s, e.leaf!) !== parent.record) return invalid;
		const previous = s.conversation.journal?.filter(j => j.record === canonicalRecord(s, e.id)).at(-1);
		if (
			previous &&
			previous.entry !== e.entry &&
			!e.movedInput &&
			!e.restoredFor &&
			(!hasRestoration(s, e.id) || restoration(s, e.id) <= previous.restoration)
		)
			return "A new entry for an already saved record needs observed moved-input or chain restoration";
	}
	if (e.type === "transcript-reset" && !e.rollback && !["rewind", "dispose"].includes(e.kind)) {
		const records = e.recordHistory ?? e.history,
			entries = e.historyEntries;
		if (
			!entries ||
			entries.length !== records.length ||
			new Set(entries).size !== entries.length ||
			entries.some(x => !x)
		)
			return "Rebuilt history needs one observed journal entry per rebuilt record";
		for (const [id, n] of records.map((id, n) => [id, n] as const)) {
			const source = e.load?.find(x => x.id === id),
				known = s.conversation.journal?.find(j => j.entry === entries[n]);
			if (
				(source && source.entry !== entries[n]) ||
				(known && known.record !== canonicalRecord(s, source?.from ?? id))
			)
				return "Rebuilt journal entry does not identify its reported logical record";
		}
	}
	if (e.type === "model-call-start" && e.target !== "side")
		for (const id of e.recordContext ?? e.context) {
			const physical = s.conversation.journal?.find(j => j.entry === selectedEntry(s, id)),
				hold = physical && s.conversation.recordHolds?.find(h => h.record === physical.record);
			if (hold) {
				const item = s.items.find(i => i.id === id),
					explicit =
						e.ids.some(x => {
							const i = s.items.find(i => i.id === x),
								f = i && base(i.fate);
							return (
								i?.originKind === "explicit" &&
								!i.provenance &&
								(f?.tag === "entry" || (f?.tag === "history" && f.source === "entry" && f.lease === "live")) &&
								i.entryGeneration >= hold.generation
							);
						}) ||
						s.run?.controls.some(x => {
							const i = s.items.find(i => i.id === x);
							return i?.originKind === "explicit" && i.entryGeneration >= hold.generation;
						});
				if (!item || !e.ids.includes(id) || !explicit)
					return "Held journal entry can be sent only as the selected copy under explicit authority";
			}
		}
}
export function journalHeld(s: State, entry: string | undefined): number | null | undefined {
	const physical = entry && s.conversation.journal?.find(j => j.entry === entry);
	return physical
		? (s.conversation.recordHolds?.find(h => h.record === physical.record)?.generation ?? null)
		: undefined;
}
function logicalHold(s: State, record: string): number | null {
	const items = s.items.filter(i => i.recordId === record);
	if (items.some(i => i.carriedCount > 0 || i.deliveries > 0)) return null;
	for (const i of items) {
		const f = base(i.fate);
		if (f?.hold !== null && f?.hold !== undefined) return f.hold;
		if (f?.tag === "history" && f.withdrawal !== null) return f.withdrawal;
	}
	return null;
}
export function syncJournal(s: State, e: Event, before: State): void {
	const c = s.conversation;
	if (e.type === "record-saved") {
		const known = c.journal?.find(j => j.entry === e.entry);
		if (known) {
			known.parent = e.leafEntry;
			known.observed = true;
		} else
			(c.journal ??= []).push({
				entry: e.entry!,
				record: canonicalRecord(s, e.id),
				id: e.id,
				parent: e.leafEntry,
				generation: s.transcriptGeneration,
				restoration: restoration(before, e.id),
				observed: true,
			});
		if (c.selected.includes(e.id)) {
			c.selectedEntries = (c.selectedEntries ?? []).filter(x => x.id !== e.id);
			c.selectedEntries.push({ id: e.id, entry: e.entry! });
		}
	}
	if (e.type === "transcript-reset" && !e.rollback && e.historyEntries) {
		c.selectedEntries = (e.recordHistory ?? e.history).map((id, n) => ({ id, entry: e.historyEntries![n] }));
		for (const [n, x] of c.selectedEntries.entries()) {
			const from = e.load?.find(l => l.id === x.id)?.from ?? x.id;
			if (!c.journal?.some(j => j.entry === x.entry))
				(c.journal ??= []).push({
					entry: x.entry,
					record: canonicalRecord(before, from),
					id: x.id,
					parent: e.historyEntries[n - 1] ?? null,
					generation: s.transcriptGeneration,
					restoration: 0,
					observed: false,
				});
		}
	}
	if (c.journal) {
		c.recordHolds = [];
		for (const record of new Set(c.journal.map(j => j.record))) {
			const generation = logicalHold(s, record);
			if (generation !== null) c.recordHolds.push({ record, generation });
		}
		for (const id of c.selected) {
			if (c.selectedEntries?.some(x => x.id === id)) continue;
			const j = c.journal
				.filter(j => j.record === canonicalRecord(s, id) && j.generation === s.transcriptGeneration)
				.at(-1);
			if (j) (c.selectedEntries ??= []).push({ id, entry: j.entry });
		}
		for (const p of before.conversation.pendingSaves ?? []) {
			if (c.pendingSaves?.some(x => x.id === p.id && x.call === p.call)) continue;
			const j = c.journal.find(j => j.id === p.id && j.generation === p.generation);
			if (j && c.selected.includes(p.id)) {
				c.selectedEntries = (c.selectedEntries ?? []).filter(x => x.id !== p.id);
				c.selectedEntries.push({ id: p.id, entry: j.entry });
			}
		}
	}
}
export function checkJournal(s: State, e: Event, a: State): string[] {
	if (journalReason(s, e)) return ["J1"];
	const old = s.conversation.journal ?? [],
		next = a.conversation.journal ?? [];
	const created =
		e.type === "record-saved"
			? !old.some(j => j.entry === e.entry)
				? [e.entry]
				: []
			: e.type === "transcript-reset" && !e.rollback
				? (e.historyEntries ?? []).filter(x => !old.some(j => j.entry === x))
				: [];
	if (
		next.length !== old.length + created.length ||
		next.some(j => !old.some(o => o.entry === j.entry) && !created.includes(j.entry))
	)
		return ["J1"];
	for (const o of old) {
		const expected =
			e.type === "record-saved" && e.entry === o.entry ? { ...o, parent: e.leafEntry, observed: true } : o;
		if (JSON.stringify(next.find(j => j.entry === o.entry)) !== JSON.stringify(expected)) return ["J1"];
	}
	if (e.type === "transcript-reset" && !e.rollback && e.historyEntries) {
		const ids = e.recordHistory ?? e.history;
		for (const [n, entry] of e.historyEntries.entries()) {
			if (old.some(j => j.entry === entry)) continue;
			const id = ids[n],
				from = e.load?.find(l => l.id === id)?.from ?? id;
			const record = s.items.find(i => i.id === from || i.recordId === from)?.recordId ?? from;
			const j = next.find(j => j.entry === entry);
			if (
				!j ||
				j.record !== record ||
				j.id !== id ||
				j.parent !== (e.historyEntries[n - 1] ?? null) ||
				j.generation !== s.transcriptGeneration + 1 ||
				j.restoration !== 0 ||
				j.observed !== false
			)
				return ["J1"];
		}
	}
	const holds: RecordHold[] = [];
	for (const record of new Set(next.map(j => j.record))) {
		const items = a.items.filter(i => i.recordId === record);
		if (items.some(i => i.carriedCount > 0 || i.deliveries > 0)) continue;
		for (const i of items) {
			const f = base(i.fate),
				h = f?.hold ?? (f?.tag === "history" ? f.withdrawal : null);
			if (h !== null && h !== undefined) {
				holds.push({ record, generation: h });
				break;
			}
		}
	}
	if (next.length && JSON.stringify(a.conversation.recordHolds) !== JSON.stringify(holds)) return ["J1"];
	if (e.type === "record-saved") {
		const j = next.find(j => j.entry === e.entry);
		if (
			!j ||
			j.record !== canonicalRecord(a, e.id) ||
			j.parent !== e.leafEntry ||
			j.generation !== a.transcriptGeneration
		)
			return ["J1"];
	}
	if (
		e.type === "transcript-reset" &&
		!e.rollback &&
		e.historyEntries &&
		JSON.stringify(a.conversation.selectedEntries) !==
			JSON.stringify((e.recordHistory ?? e.history).map((id, n) => ({ id, entry: e.historyEntries![n] })))
	)
		return ["J1"];
	let selected = s.conversation.selectedEntries && structuredClone(s.conversation.selectedEntries);
	if (e.type === "driven-call-end" && s.disposal?.call === e.call && s.disposal.sealed) selected = [];
	if (e.type === "record-saved" && a.conversation.selected.includes(e.id)) {
		selected = (selected ?? []).filter(x => x.id !== e.id);
		selected.push({ id: e.id, entry: e.entry! });
	}
	if (e.type === "transcript-reset" && !e.rollback && e.historyEntries)
		selected = (e.recordHistory ?? e.history).map((id, n) => ({ id, entry: e.historyEntries![n] }));
	if (a.conversation.journal) {
		for (const id of a.conversation.selected) {
			if (selected?.some(x => x.id === id)) continue;
			const j = next
				.filter(j => j.record === canonicalRecord(a, id) && j.generation === a.transcriptGeneration)
				.at(-1);
			if (j) (selected ??= []).push({ id, entry: j.entry });
		}
		for (const p of s.conversation.pendingSaves ?? []) {
			if (a.conversation.pendingSaves?.some(x => x.id === p.id && x.call === p.call)) continue;
			const j = next.find(j => j.id === p.id && j.generation === p.generation);
			if (j && a.conversation.selected.includes(p.id)) {
				selected = (selected ?? []).filter(x => x.id !== p.id);
				selected.push({ id: p.id, entry: j.entry });
			}
		}
	}
	if (JSON.stringify(a.conversation.selectedEntries) !== JSON.stringify(selected)) return ["J1"];
	return [];
}
