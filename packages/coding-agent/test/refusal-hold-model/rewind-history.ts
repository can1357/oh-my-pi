import { pathCompaction } from "./path-compaction";
import type { State, Event } from "./refusal-hold-model";
import { rebuildOmitted } from "./rebuild-records";
import { usageReason } from "./usage-provenance";
export type RewindRow =
	| { type: "message"; role: string }
	| { type: "reset_boundary" | "compaction" | "branch_summary" }
	| { type: "custom"; customType: string }
	| { type: "other"; entryType: string }
	| {
			type: "custom_message";
			customType: string;
			promptPrelude?: boolean;
			companionNotice: boolean;
			display: boolean;
			attribution: "user" | "agent" | null;
			excludeFromContext: boolean;
			userRequest: boolean;
	  };
export interface AppendedEntry {
	entry: string;
	parent: string | null;
	row: RewindRow;
	binding?: { kind: "item" | "output"; id: string } | null | "pending";
	movedInput?: boolean;
	acceptRequest?: string;
	endRequest?: string;
	deferred?: boolean;
	restoredFor?: string;
	usageRequest?: string;
	usageSideId?: string;
	usageCall?: string;
}
export type EntryAppendedEvent = { type: "entry-appended"; leaf?: string | null } & AppendedEntry;
function rowValid(r: RewindRow): boolean {
	if (!r) return false;
	if (r.type === "custom_message")
		return (
			typeof r.customType === "string" &&
			typeof r.companionNotice === "boolean" &&
			typeof r.display === "boolean" &&
			typeof r.excludeFromContext === "boolean" &&
			typeof r.userRequest === "boolean" &&
			(r.promptPrelude === undefined || typeof r.promptPrelude === "boolean") &&
			[null, "user", "agent"].includes(r.attribution)
		);
	if (r.type === "message") return typeof r.role === "string";
	if (r.type === "custom") return typeof r.customType === "string";
	if (r.type === "other") return !!r.entryType;
	return ["reset_boundary", "compaction", "branch_summary"].includes(r.type);
}
export function appendReason(s: State, e: Event): string | undefined {
	const invalid = "Journal append needs fresh identity and exact saved row metadata";
	const usage = usageReason(s, e);
	if (usage) return usage;
	if (
		e.type === "transcript-reset" &&
		e.kind === "navigate-tree" &&
		e.call &&
		s.sides.some(o => o.kind === "branch-summary" && o.call === e.call && !!o.summaryAbort)
	)
		return "Cancelled summary operation cannot append its summary";
	if (
		e.type === "entry-appended" &&
		e.row.type === "branch_summary" &&
		s.sides.some(
			o =>
				o.kind === "branch-summary" &&
				o.status === "cancelled" &&
				o.call &&
				!s.conversation.closedCalls?.includes(o.call),
		)
	)
		return "Cancelled summary operation cannot append its summary";
	if (e.type === "entry-appended")
		return !e.entry ||
			s.conversation.entries?.some(x => x.entry === e.entry) ||
			e.parent === e.entry ||
			(e.parent !== null && !s.conversation.entries?.some(row => row.entry === e.parent)) ||
			!rowValid(e.row) ||
			!Object.hasOwn(e, "leaf") ||
			(e.leaf !== null && e.leaf !== e.entry && !s.conversation.entries?.some(row => row.entry === e.leaf))
			? invalid
			: undefined;
	if (e.type === "transcript-reset" && e.branchEntries) {
		const ids = new Set<string>();
		let parent: string | null = null;
		for (const row of e.branchEntries) {
			if (!row.entry || ids.has(row.entry) || row.parent !== parent || !rowValid(row.row)) return invalid;
			ids.add(row.entry);
			parent = row.entry;
			const old = s.conversation.entries?.find(x => x.entry === row.entry);
			if (
				old &&
				(JSON.stringify(old.row) !== JSON.stringify(row.row) ||
					(old.binding !== "pending" && JSON.stringify(old.binding) !== JSON.stringify(row.binding)))
			)
				return invalid;
		}
		if (e.historyEntries?.some(id => !ids.has(id))) return invalid;
	}
}
export function syncAppend(s: State, e: Event): void {
	if (e.type === "entry-appended")
		(s.conversation.entries ??= []).push({
			entry: e.entry,
			parent: e.parent,
			row: structuredClone(e.row),
			binding: typeof e.binding === "object" && e.binding ? { ...e.binding } : e.binding,
			...(e.movedInput
				? {
						movedInput: true,
						...(e.acceptRequest ? { acceptRequest: e.acceptRequest } : { endRequest: e.endRequest }),
					}
				: {}),
			...(e.restoredFor ? { restoredFor: e.restoredFor } : {}),
			...(e.deferred ? { deferred: true } : {}),
			...(e.usageRequest ? { usageRequest: e.usageRequest } : {}),
			...(e.usageSideId ? { usageSideId: e.usageSideId } : {}),
			...(e.usageCall ? { usageCall: e.usageCall } : {}),
		});
	if (e.type === "transcript-reset" && e.branchEntries)
		for (const row of e.branchEntries) {
			const old = s.conversation.entries?.find(x => x.entry === row.entry);
			if (old) old.parent = row.parent;
			else (s.conversation.entries ??= []).push(structuredClone(row));
		}
}
export function checkAppend(s: State, e: Event, a: State): string[] {
	if (appendReason(s, e)) return ["J1"];
	let expected = s.conversation.entries;
	if (e.type === "entry-bound") return [];
	if (e.type === "entry-appended")
		expected = [
			...(expected ?? []),
			{
				entry: e.entry,
				parent: e.parent,
				row: e.row,
				binding: e.binding,
				...(e.movedInput
					? {
							movedInput: true,
							...(e.acceptRequest ? { acceptRequest: e.acceptRequest } : { endRequest: e.endRequest }),
						}
					: {}),
				...(e.restoredFor ? { restoredFor: e.restoredFor } : {}),
				...(e.deferred ? { deferred: true } : {}),
				...(e.usageRequest ? { usageRequest: e.usageRequest } : {}),
				...(e.usageSideId ? { usageSideId: e.usageSideId } : {}),
				...(e.usageCall ? { usageCall: e.usageCall } : {}),
			},
		];
	if (e.type === "transcript-reset" && e.branchEntries) {
		const added = e.branchEntries.filter(row => !s.conversation.entries?.some(x => x.entry === row.entry));
		if (expected || added.length)
			expected = [
				...(expected ?? []).map(x => {
					const observed = e.branchEntries!.find(row => row.entry === x.entry);
					return observed ? { ...x, parent: observed.parent } : x;
				}),
				...added,
			];
	}
	return JSON.stringify(a.conversation.entries) === JSON.stringify(expected) ? [] : ["J1"];
}
export function savedAppendReason(s: State, e: Extract<Event, { type: "record-saved" }>): string | undefined {
	const invalid = "Saved record needs its earlier physical append and exact tracked predecessor";
	const physical = s.conversation.entries ?? [],
		row = physical.find(x => x.entry === e.entry);
	if (!row) return invalid;
	const binding = row.binding;
	if (
		binding === "pending" ||
		!binding ||
		(binding.id !== e.id && s.items.find(i => i.id === binding.id)?.recordId !== e.id)
	)
		return invalid;
	let cursor = row.parent;
	const seen = new Set<string>();
	while (cursor) {
		if (seen.has(cursor)) return invalid;
		seen.add(cursor);
		const ancestor = physical.find(x => x.entry === cursor);
		if (!ancestor) return invalid;
		if (ancestor.row.type === "reset_boundary") {
			cursor = null;
			break;
		}
		if (cursor === e.leafEntry || s.conversation.journal?.some(j => j.entry === cursor)) break;
		cursor = ancestor.parent;
	}
	if (cursor !== e.leafEntry) return invalid;
}
export function finishedRewindReason(s: State, e: Extract<Event, { type: "transcript-reset" }>): string | undefined {
	if (e.target === undefined || e.rollback || !["branch", "navigate-tree"].includes(e.kind)) return;
	const record = s.items.find(i => i.id === e.target || i.recordId === e.target)?.recordId ?? e.target;
	const targets = s.conversation.journal?.filter(j => j.record === record && j.observed) ?? [];
	if (!targets.length) return;
	const invalid = "Finished prompt rewind must keep the exact saved-row cut before its first prelude";
	const target = targets.find(j => j.entry === e.targetEntry);
	if (!target) return invalid;
	const physical = s.conversation.entries ?? [],
		start = physical.find(x => x.entry === target.entry);
	if (!start) return invalid;
	let parent = start.parent,
		cursor = start.parent;
	const seen = new Set<string>();
	while (cursor) {
		if (seen.has(cursor)) return invalid;
		seen.add(cursor);
		const row = physical.find(x => x.entry === cursor);
		if (!row) return invalid;
		cursor = row.parent;
		const meta = row.row;
		if (["message", "reset_boundary", "compaction", "branch_summary"].includes(meta.type)) break;
		if (meta.type !== "custom_message" || meta.excludeFromContext) continue;
		if (meta.display || meta.promptPrelude === false || (meta.attribution === "user" && meta.userRequest)) break;
		if (!meta.promptPrelude && !meta.companionNotice) continue;
		parent = row.parent;
	}
	const path: AppendedEntry[] = [];
	cursor = parent;
	seen.clear();
	while (cursor) {
		if (seen.has(cursor)) return invalid;
		seen.add(cursor);
		const row = physical.find(x => x.entry === cursor);
		if (!row) return invalid;
		if (row.row.type === "reset_boundary") break;
		path.unshift(row);
		cursor = row.parent;
	}
	const compaction = pathCompaction(s, path),
		summarized = new Set(compaction?.recordSummarized ?? []);
	const expected = path.flatMap(row => {
		const tracked = s.conversation.journal?.find(j => j.entry === row.entry);
		return tracked &&
			!summarized.has(tracked.id) &&
			!rebuildOmitted(s, tracked.id, undefined, e.inFlightToolCallIds ?? [])
			? [tracked.entry]
			: [];
	});
	if (compaction) {
		const at = expected.findIndex(entry =>
			s.conversation.journal?.some(j => j.entry === entry && j.id === compaction.summary),
		);
		if (at >= 0) expected.unshift(...expected.splice(at, 1));
	}
	if (e.publish) {
		const op = s.sides.find(op => op.id === e.publish!.sideId);
		if (op?.kind === "branch-summary") {
			let cut = parent;
			for (const id of e.publish.ids) {
				const entry = e.branchEntries?.find(
					row => row.binding && row.binding !== "pending" && row.binding.id === id,
				);
				if (!entry || entry.row.type !== "branch_summary" || entry.parent !== cut) return invalid;
				expected.push(entry.entry);
				cut = entry.entry;
			}
		}
	}
	const ids = e.recordHistory ?? e.history,
		actual = ids.map(
			(id, n) => e.historyEntries?.[n] ?? s.conversation.selectedEntries?.find(x => x.id === id)?.entry,
		);
	if (JSON.stringify(actual) !== JSON.stringify(expected)) return invalid;
}
