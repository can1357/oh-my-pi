import { movedInputReason } from "./moved-input";
import type { State, Event } from "./refusal-hold-model";
export type LogicalBinding = { kind: "item" | "output"; id: string };
export type EntryBoundEvent = { type: "entry-bound"; entry: string; binding: LogicalBinding };
export function bindingReason(s: State, e: Event): string | undefined {
	const pending = s.conversation.entries?.filter(x => x.binding === "pending") ?? [];
	const invalid = "Pending physical entry needs its exact tag binding before another event";
	if (pending.length && (e.type !== "entry-bound" || e.entry !== pending[0].entry)) return invalid;
	if (e.type !== "entry-bound") return;
	if (!pending.some(x => x.entry === e.entry) || !e.binding?.id) return invalid;
	if (
		e.binding.kind === "item"
			? !s.items.some(i => i.id === e.binding.id || i.recordId === e.binding.id)
			: !s.conversation.records.some(o => o.id === e.binding.id) &&
				!s.conversation.pendingSaves?.some(p => p.id === e.binding.id)
	)
		return invalid;
	const row = pending.find(x => x.entry === e.entry)!;
	return movedInputReason(s, { ...row, type: "entry-appended", binding: e.binding });
}
export function syncBinding(s: State, e: Event): void {
	if (e.type === "entry-bound") {
		const row = s.conversation.entries?.find(x => x.entry === e.entry);
		if (row) row.binding = { ...e.binding };
	}
}
export function checkBinding(s: State, e: Event, a: State): string[] {
	if (bindingReason(s, e)) return ["J1"];
	if (e.type !== "entry-bound") return [];
	const expected = s.conversation.entries?.map(x => (x.entry === e.entry ? { ...x, binding: e.binding } : x));
	return JSON.stringify(expected) === JSON.stringify(a.conversation.entries) ? [] : ["J1"];
}
