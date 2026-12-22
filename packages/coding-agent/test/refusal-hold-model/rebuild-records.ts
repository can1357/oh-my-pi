import { pathCompaction } from "./path-compaction";
import { rebuildPath } from "./rebuilt-tools";
import type { State, Event } from "./refusal-hold-model";
import { providerOnlyMode } from "./provider-mode";
export function pairedToolCalls(s: State, ordered: readonly string[], inFlight: readonly string[] = []): Set<string> {
	return new Set([
		...inFlight,
		...ordered.flatMap(id => {
			const o = s.conversation.records.find(o => o.id === id);
			return o?.role === "toolResult" && o.toolCall ? [o.toolCall] : [];
		}),
	]);
}
export function rebuiltCalls(
	s: State,
	id: string,
	ordered: readonly string[],
	inFlight: readonly string[] = [],
): string[] {
	const calls = s.conversation.records.find(o => o.id === id)?.toolCalls ?? [],
		paired = pairedToolCalls(s, ordered, inFlight);
	return calls.filter(call => paired.has(call));
}
export function rebuildOmitted(
	s: State,
	id: string,
	ordered: readonly string[] = s.conversation.selected,
	inFlight: readonly string[] = s.conversation.rebuiltInFlightToolCallIds ?? [],
	stripTools = true,
): boolean {
	const item = s.items.find(i => i.id === id || i.recordId === id);
	if (item && providerOnlyMode(item)) return true;
	const output = s.conversation.records.find(o => o.id === id);
	if (!output) return false;
	if (output.recovery !== undefined) return true;
	if (stripTools && ordered.includes(output.id) && output.role === "assistant" && output.toolCalls?.length) {
		const kept = rebuiltCalls(s, id, ordered, inFlight);
		if (kept.length < output.toolCalls.length && !kept.length && output.nonToolContent === false) return true;
	}
	const failed =
		output.role === "assistant"
			? output
			: output.role === "toolResult"
				? s.conversation.records.find(
						o =>
							o.role === "assistant" && o.request === output.request && o.toolCalls?.includes(output.toolCall!),
					)
				: undefined;
	if (!failed || !["error", "aborted"].includes(failed.outcome ?? "")) return false;
	if (output.role === "toolResult" && failed.recovery !== undefined) return false;
	const at = ordered.indexOf(failed.id),
		next = s.conversation.records.find(o => o.id === ordered[at + 1]);
	return !(at >= 0 && next?.role === "custom" && next.customType === "interrupted-thinking");
}
export function rebuiltRecordReason(s: State, e: Extract<Event, { type: "transcript-reset" }>): string | undefined {
	if (e.rollback || ["rewind", "dispose"].includes(e.kind)) return;
	const physical = rebuildPath(s, e);
	const records = e.recordHistory ?? e.history,
		canonical = (id: string) =>
			s.items.find(i => i.id === (e.load?.find(x => x.id === id)?.from ?? id) || i.recordId === id)?.recordId ?? id;
	if (e.branchEntries) {
		const boundary = e.branchEntries.findLastIndex(row => row.row.type === "reset_boundary"),
			hidden = new Set(e.branchEntries.slice(0, boundary + 1).map(row => row.entry));
		if (e.historyEntries?.some(entry => hidden.has(entry)))
			return "Rebuilt history cannot replay records before its last reset boundary";
	}
	if (
		records.some(id =>
			rebuildOmitted(s, e.load?.find(x => x.id === id)?.from ?? id, physical, e.inFlightToolCallIds ?? []),
		)
	)
		return "Rebuilt history cannot replay failed turns, paired results, recovery or transient mode records";
	if (!e.branchEntries) return;
	const selected = records.map(canonical),
		summarized = new Set(pathCompaction(s, e.branchEntries, e.load)?.recordSummarized ?? []);
	for (const row of e.branchEntries.slice(
		e.branchEntries.findLastIndex(row => row.row.type === "reset_boundary") + 1,
	)) {
		const b = row.binding;
		if (!b || b === "pending") continue;
		if (row.row.type === "custom_message" && row.row.excludeFromContext) continue;
		if (
			!selected.includes(canonical(b.id)) &&
			!rebuildOmitted(s, b.id, physical, e.inFlightToolCallIds ?? []) &&
			!summarized.has(b.id)
		)
			return "Rebuilt history omitted a physical record without a source-defined rebuild drop";
	}
}
export function selectedSaveLeaf(s: State, e: Extract<Event, { type: "record-saved" }>): string | null {
	if (
		e.leaf === null ||
		s.conversation.selected.some(id => (s.items.find(i => i.id === id)?.recordId ?? id) === e.leaf)
	)
		return e.leaf;
	const physical = s.conversation.entries ?? [];
	let cursor = e.leafEntry;
	const seen = new Set<string>();
	while (cursor) {
		if (seen.has(cursor)) return e.leaf;
		seen.add(cursor);
		const row = physical.find(x => x.entry === cursor);
		if (!row) return e.leaf;
		const b = row.binding;
		if (b && b !== "pending") {
			const id = s.items.find(i => i.id === b.id || i.recordId === b.id)?.recordId ?? b.id;
			if (s.conversation.selected.some(x => (s.items.find(i => i.id === x)?.recordId ?? x) === id)) return id;
			if (!rebuildOmitted(s, b.id) && !s.conversation.summarized?.includes(b.id)) return e.leaf;
		}
		cursor = row.parent;
	}
	return null;
}
