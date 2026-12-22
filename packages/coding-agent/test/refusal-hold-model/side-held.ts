import type { State, Fate } from "./refusal-hold-model";
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function sideInputHeld(s: State, id: string): boolean {
	const i = s.items.find(i => i.id === id);
	if (!i) return false;
	const f = base(i.fate);
	if (f && ((f.hold !== null && !i.carriedCount) || (f.tag === "history" && f.withdrawal !== null && !i.deliveries)))
		return true;
	return (
		!i.deliveries &&
		s.requests.some(
			r => r.target !== "side" && r.ids.includes(id) && r.status !== "accepted" && r.refusalGeneration !== null,
		)
	);
}
export function refilterSide(s: State, ids: readonly string[]): string[] {
	return ids.filter(id => !sideInputHeld(s, id));
}
