import { rawItem, settle, type State, type Event, type Fate } from "./refusal-hold-model";
type Stop = Extract<Event, { type: "turn-end-before-permission" }>;
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function withdrawalStopIds(s: State): string[] {
	return s.items
		.filter(i => {
			const f = base(i.fate);
			return (
				!i.recorded &&
				!i.deliveries &&
				!!f &&
				f.tag !== "history" &&
				((f.custody.type === "extracted" && f.custody.operation === "detached") ||
					((f.custody.type === "delivery" || f.custody.type === "live" || f.custody.type === "boundary") &&
						f.custody.runId === s.run?.id))
			);
		})
		.map(i => i.id);
}
export function withdrawalStopReason(s: State, e: Stop): string | undefined {
	if (e.stopCause !== "withdrawn") return;
	const ids = withdrawalStopIds(s);
	if (
		!s.run?.streaming ||
		s.run.pending ||
		e.outcome !== "gated" ||
		e.recorded.length ||
		JSON.stringify([...e.ids].sort()) !== JSON.stringify([...ids].sort())
	)
		return "Withdrawal stop needs its exact unwritten current input";
	if (
		!ids.some(id => {
			const f = base(rawItem(s, id).fate);
			return (
				f?.tag !== "history" &&
				((f?.custody.type === "extracted" && f.custody.operation === "detached") || f?.unaccepted === "discard")
			);
		})
	)
		return "Withdrawal stop needs an actual withdrawn original";
	if (
		ids.some(id => {
			const i = rawItem(s, id),
				f = base(i.fate);
			return (
				!i.provenance &&
				f?.tag !== "history" &&
				!f?.producer &&
				f?.custody.type !== "extracted" &&
				f?.unaccepted !== "discard"
			);
		})
	)
		return "Remaining input must reprepare instead of stopping";
}
export function applyWithdrawalStop(s: State, e: Stop): void {
	for (const id of e.ids) {
		const f = base(rawItem(s, id).fate);
		if (f && f.tag !== "history" && f.producer)
			settle(s, [id], { type: "custody", custody: { type: "producer", ...f.producer } });
		else settle(s, [id], { type: "drop", reason: "withdrawn-before-write" });
	}
	if (s.run) {
		s.run.prepared = [];
		s.run.boundary = [];
		s.run.streaming = false;
	}
}
export function checkWithdrawalStop(s: State, e: Event, a: State): string[] {
	if (e.type !== "turn-end-before-permission" || e.stopCause !== "withdrawn") return [];
	if (withdrawalStopReason(s, e)) return ["X3"];
	if (a.run?.streaming || a.run?.pending || a.run?.prepared.length || a.run?.boundary.length) return ["X3"];
	for (const i of s.items) {
		const n = a.items.find(n => n.id === i.id);
		if (!n) return ["X3"];
		const f = base(i.fate),
			g = base(n.fate);
		if (e.ids.includes(i.id)) {
			if (f && f.tag !== "history" && f.producer) {
				if (
					n.recorded ||
					g?.tag === "history" ||
					g?.custody.type !== "producer" ||
					g.custody.source !== f.producer.source
				)
					return ["X3"];
			} else if (n.fate.tag !== "vanished") return ["X3"];
		} else if (JSON.stringify(i) !== JSON.stringify(n)) return ["X3"];
		if (i.deliveries !== n.deliveries || i.carriedCount !== n.carriedCount) return ["X3"];
	}
	return [];
}
