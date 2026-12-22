import { settle, type State, type Event } from "./refusal-hold-model";
export function applySavedInput(s: State, e: Extract<Event, { type: "record-saved" }>): void {
	const i = s.items.find(i => i.id === e.id || i.recordId === e.id);
	if (e.restoredFor) return;
	if (i && e.movedInput) {
		const f = i.fate.tag === "reserved" ? i.fate.from : i.fate;
		if (!s.transcript.includes(i.id)) {
			const refused = f.tag !== "spent" && f.tag !== "vanished" && f.hold !== null;
			settle(
				s,
				[i.id],
				f.tag === "history"
					? { type: "reset-history" }
					: refused
						? { type: "record-held", ids: [i.id], generation: s.generation }
						: { type: "record", ids: [i.id], lease: "live" },
			);
		}
		return;
	}
	if (!i || i.recorded || s.session.connected !== false || !s.abortBarrier) return;
	const r = s.requests.find(r => r.runId === s.abortBarrier!.runId && r.ids.includes(i.id) && r.target !== "side");
	if (r) settle(s, [i.id], { type: "record", ids: [i.id], lease: "live" });
}
