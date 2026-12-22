import { dropHasPhase } from "./input-contract";
import type { State, Event, Fate } from "./refusal-hold-model";
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function cancelledSetupEvent(s: State, e: Event): boolean {
	const cancelled = new Set(
		s.items
			.filter(i => {
				const f = base(i.fate);
				return f && f.tag !== "history" && f.phase === "cancelled-setup";
			})
			.map(i => i.id),
	);
	if (
		e.type === "claim" &&
		e.ids.some(id => {
			const i = s.items.find(i => i.id === id),
				f = i && base(i.fate);
			return f && f.tag !== "history" && f.triggerTurn === false;
		})
	)
		return true;
	if (!cancelled.size) return false;
	if (
		e.type === "fold" &&
		e.disposition === "record" &&
		["user-wake-cancel", "user-wake-error"].includes(e.route ?? "") &&
		e.ids.every(id => {
			const i = s.items.find(i => i.id === id),
				f = i && base(i.fate);
			return i?.source === "user-wake" && i.attribution === "user" && f?.tag !== "history" && !!f?.wakeRecord;
		})
	)
		return false;
	if (e.type === "input-result")
		return cancelled.has(e.id) && (e.outcome !== "dropped" || !dropHasPhase(e.dropPhase, "turn-setup"));
	if (e.type === "entry") return !!e.parent && cancelled.has(e.parent);
	if (e.type === "derived") return typeof e.owner === "string" && cancelled.has(e.owner);
	if (e.type === "side-call") return !!e.owner && cancelled.has(e.owner);
	if (e.type === "enqueue" || e.type === "boundary-offer") return cancelled.has(e.id);
	if (
		e.type === "ready" ||
		e.type === "claim" ||
		e.type === "prepare-live" ||
		e.type === "prepare-batch" ||
		e.type === "prepare-boundary" ||
		e.type === "prepare-deferred-live" ||
		(e.type === "fold" && e.disposition !== "observe")
	)
		return e.ids.some(id => cancelled.has(id)) || (e.type === "claim" && !!e.controls?.some(id => cancelled.has(id)));
	if (e.type === "model-call-start") return [...e.ids, ...e.context].some(id => cancelled.has(id));
	if (e.type === "irc-take-held" || e.type === "yield-take") return !!e.carrier && cancelled.has(e.carrier);
	return false;
}
