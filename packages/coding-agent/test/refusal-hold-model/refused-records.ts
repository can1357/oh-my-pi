import type { State, Event } from "./refusal-hold-model";
export function withholdReason(s: State, e: Event): string | undefined {
	if (e.type !== "refused-batch-withhold") return;
	const invalid = "Withhold must name exactly the pending recorded refusal batch";
	if (new Set(e.ids).size !== e.ids.length || s.pendingWithhold.some(id => !e.ids.includes(id))) return invalid;
	for (const id of e.ids) {
		if (s.pendingWithhold.includes(id)) continue;
		const i = s.items.find(i => i.id === id),
			f = i?.fate.tag === "reserved" ? i.fate.from : i?.fate;
		const carried =
			s.run?.roots.includes(id) ||
			s.boundaryDrains.some(
				d =>
					d.runId === s.run?.id &&
					d.built.includes(id) &&
					d.units.some(u => u.source === "yield" && u.ids.includes(id)),
			);
		if (
			!s.run?.refused ||
			!carried ||
			!i ||
			i.deliveries ||
			i.carriedCount ||
			i.provenance ||
			!i.recorded ||
			f?.tag !== "history" ||
			f.hold !== s.generation ||
			!s.conversation.inputEmissions?.some(x => x.id === id && x.runId === s.run!.id)
		)
			return invalid;
	}
}
