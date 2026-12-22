import { acceptanceRestorationReason } from "./acceptance-restoration";
import { hasRestoration } from "./record-restoration";
import type { State, Event } from "./refusal-hold-model";
export function movedInputReason(s: State, e: Event): string | undefined {
	if (e.type !== "record-saved" && e.type !== "entry-appended") return;
	if (e.restoredFor) return acceptanceRestorationReason(s, e);
	if (e.acceptRequest !== undefined) return "Accepted moved input uses its queued run-chain restoration";
	if (!e.movedInput) {
		if (e.acceptRequest !== undefined || e.endRequest !== undefined)
			return "Moved input append needs its exact accepted request";
		if (e.type === "entry-appended" && e.binding && e.binding !== "pending") {
			const binding = e.binding,
				record = s.items.find(i => i.id === binding.id || i.recordId === binding.id)?.recordId ?? binding.id,
				old = s.conversation.journal?.some(j => j.record === record && j.observed);
			if (old && (e.deferred || !hasRestoration(s, binding.id)))
				return "A second physical record entry needs its exact moved-input acceptance";
		}
		return;
	}
	const invalid = "Moved input append needs its accepted pre-move request and context order";
	if (!e.endRequest) return invalid;
	const r = s.requests.find(r => r.id === e.endRequest);
	if (!r || r.target === "side" || r.status === "accepted" || r.viewGeneration >= s.transcriptGeneration)
		return invalid;
	const id = e.type === "record-saved" ? e.id : e.binding && e.binding !== "pending" ? e.binding.id : undefined;
	if (!id || !r.context.some(x => x === id || s.items.find(i => i.id === x)?.recordId === id)) return invalid;
	if (e.endRequest) {
		const input = s.items.find(i => i.id === id || i.recordId === id),
			emission = s.conversation.inputEmissions?.find(x => x.id === input?.id && x.runId === r.runId),
			terminal =
				s.conversation.records.some(o => o.request === r.id && o.role === "assistant" && o.outcome) ||
				s.conversation.refusals?.some(f => f.request === r.id),
			latest = s.requests.filter(q => q.runId === r.runId && q.target !== "side").at(-1);
		if (
			!input ||
			!input.recorded ||
			!emission ||
			!terminal ||
			latest?.id !== r.id ||
			input.carriedCount ||
			s.run?.handedBack?.includes(input.id) ||
			!["started", "refused", "failed", "stopped", "gated"].includes(r.status)
		)
			return invalid;
	}
	const previous = s.conversation.movedInputCommits?.filter(x => x.request === r.id) ?? [],
		index = r.context.findIndex(x => x === id || s.items.find(i => i.id === x)?.recordId === id);
	if (
		e.type === "record-saved" &&
		(previous.some(x => x.id === id) || previous.some(x => r.context.indexOf(x.id) > index))
	)
		return invalid;
	if (e.type === "record-saved") {
		const append = s.conversation.entries?.find(x => x.entry === e.entry);
		if (!append?.movedInput || append.acceptRequest !== e.acceptRequest || append.endRequest !== e.endRequest)
			return invalid;
	}
}
export function syncMovedInput(s: State, e: Event): void {
	if (e.type === "record-saved" && e.movedInput)
		(s.conversation.movedInputCommits ??= []).push({ id: e.id, request: (e.acceptRequest ?? e.endRequest)! });
}
export function checkMovedInput(s: State, e: Event, a: State): string[] {
	if (movedInputReason(s, e)) return ["J1"];
	if (e.type === "record-saved" && e.movedInput) {
		const old = s.items.find(i => i.id === e.id || i.recordId === e.id)!,
			next = a.items.find(i => i.id === old.id)!,
			f = old.fate.tag === "reserved" ? old.fate.from : old.fate,
			held = f.tag !== "history" && f.tag !== "spent" && f.tag !== "vanished" && f.hold !== null;
		const after = next.fate.tag === "reserved" ? next.fate.from : next.fate;
		if (
			!next.recorded ||
			!a.transcript.includes(next.id) ||
			after.tag !== "history" ||
			old.deliveries !== next.deliveries ||
			old.carriedCount !== next.carriedCount ||
			(held && after.hold !== s.generation)
		)
			return ["J1"];
	}
	const expected =
		e.type === "record-saved" && e.movedInput
			? [...(s.conversation.movedInputCommits ?? []), { id: e.id, request: (e.acceptRequest ?? e.endRequest)! }]
			: s.conversation.movedInputCommits;
	return JSON.stringify(expected) === JSON.stringify(a.conversation.movedInputCommits) ? [] : ["J1"];
}
