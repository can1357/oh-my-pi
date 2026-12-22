import { rawItem, settle, type State, type Event } from "./refusal-hold-model";
export type WrittenEvent = { type: "request-written"; request: string; ids: string[] };
const base = (s: State, id: string) => {
	const f = rawItem(s, id).fate;
	return f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f;
};
export function writtenReason(s: State, e: WrittenEvent): string | undefined {
	const r = s.requests.find(r => r.id === e.request);
	if (!r || r.status !== "started" || r.settled) return "Written seam needs its current unaccepted request";
	if (JSON.stringify(e.ids) !== JSON.stringify(r.ids)) return "Written seam IDs must equal its final model-call input";
	if (
		r.target === "side" &&
		!s.sides.some(
			op => op.id === r.sideId && op.roundPhase !== "finished" && !["refused", "cancelled"].includes(op.status),
		)
	)
		return "Written seam lost its current side operation";
	if (r.target !== "side" && (!s.run || s.run.id !== r.runId || s.run.refused))
		return "Written seam lost its current run";
	if (
		r.ids.some(id => {
			const i = rawItem(s, id),
				f = base(s, id);
			return (
				(i.fate.tag === "reserved" ? i.fate.unaccepted : f && f.tag !== "history" ? f.unaccepted : undefined) ===
					"discard" ||
				(f?.tag !== "history" && f?.custody.type === "extracted" && f.custody.operation === "detached")
			);
		})
	)
		return "Withdrawn unwritten input cannot cross the written seam";
}
export function applyWritten(s: State, e: WrittenEvent): void {
	const r = s.requests.find(r => r.id === e.request)!;
	for (const id of r.ids) {
		const f = base(s, id);
		if (f && f.tag !== "history" && (f.custody.type === "delivery" || f.custody.type === "live"))
			settle(s, [id], { type: "custody", custody: { ...f.custody, sent: true } });
	}
}
export function checkWritten(s: State, e: Event, a: State): string[] {
	if (e.type !== "request-written") return [];
	if (writtenReason(s, e)) return ["X2"];
	const r = s.requests.find(r => r.id === e.request)!;
	for (const old of s.items) {
		const n = a.items.find(i => i.id === old.id);
		if (!n) return ["X2"];
		const f = base(s, old.id),
			expected = structuredClone(old);
		if (
			r.ids.includes(old.id) &&
			f &&
			f.tag !== "history" &&
			(f.custody.type === "delivery" || f.custody.type === "live")
		) {
			const next = { ...f, custody: { ...f.custody, sent: true } };
			expected.fate = old.fate.tag === "reserved" ? { ...old.fate, from: next } : next;
		}
		if (JSON.stringify(n) !== JSON.stringify(expected)) return ["X2"];
	}
	return [];
}
