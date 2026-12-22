import type { State, Event, Fate } from "./refusal-hold-model";
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function setupResumed(s: State, e: Event): string[] {
	const ids =
		e.type === "ready" || e.type === "claim"
			? e.ids
			: e.type === "enqueue"
				? [e.id]
				: e.type === "derived" && typeof e.owner === "string"
					? [e.owner]
					: e.type === "side-call" && e.owner
						? [e.owner]
						: e.type === "entry" && e.parent
							? [e.parent]
							: [];
	return ids.filter(id => {
		const i = s.items.find(i => i.id === id),
			f = i && base(i.fate);
		return f && f.tag !== "history" && f.phase === "possibly-cancelled-setup";
	});
}
