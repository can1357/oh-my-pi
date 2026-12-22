import type { State, Event } from "./refusal-hold-model";
import { canonicalRecord } from "./journal-entries";
export interface RestoredRecord {
	id: string;
	generation: number;
}
export function restoredRecords(s: State, e: Event): string[] {
	if (e.type === "acceptance-restored") return e.saved;
	if (e.type === "input-settled") return e.ids.filter(id => !s.conversation.selected.includes(id));
	if (e.type === "take" || e.type === "live-accept") {
		const r = s.requests.find(r => r.id === e.request);
		if (r?.viewGeneration !== s.transcriptGeneration)
			return (r?.ids ?? []).filter(id => !s.conversation.selected.includes(id));
	}
	if (e.type === "refusal" && e.kind === "terminal" && e.request)
		return (s.conversation.inputEmissions ?? [])
			.filter(
				x =>
					x.request === e.request &&
					x.epoch !== (s.conversation.saveEpoch ?? 0) &&
					!s.items.find(i => i.id === x.id)?.provenance,
			)
			.map(x => x.id);
	if (e.type === "request-end" || e.type === "request-stop") {
		const r = s.requests.find(r => r.id === e.request);
		return (s.conversation.inputEmissions ?? [])
			.filter(
				x =>
					r?.ids.includes(x.id) &&
					x.epoch !== (s.conversation.saveEpoch ?? 0) &&
					!s.run?.handedBack?.includes(x.id),
			)
			.map(x => x.id);
	}
	if (e.type !== "reply-record") return [];
	if (s.conversation.acceptanceRestorations?.some(p => p.request === e.request)) return [];
	const chain = s.conversation.requests.find(q => q.id === e.request)?.chain ?? [];
	return chain.filter(
		id =>
			!s.conversation.selected.some(shown => canonicalRecord(s, shown) === canonicalRecord(s, id)) &&
			(s.items.some(i => i.id === id) || s.conversation.records.some(o => o.id === id)),
	);
}
export function hasRestoration(s: State, id: string): boolean {
	return !!s.conversation.restored?.some(r => r.id === id && r.generation === s.transcriptGeneration);
}
