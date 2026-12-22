import type { State, Event, Fate } from "./refusal-hold-model";
export type RewindEvent = { type: "rewind-start" } | { type: "rewind-end" };
export interface RewindState {
	pause: "pending" | "active" | "released";
}
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function rewindReason(s: State, e: Event): string | undefined {
	const r = s.wake.rewind;
	if (e.type === "rewind-start" && r) return "Rewind entry must have no active rewind";
	if (e.type === "rewind-end" && (!r || r.pause !== "released" || s.wake.drainPaused))
		return "Rewind finally needs its observed drain pause to finish first";
	if (r && e.type === "transcript-reset" && !["navigate-tree", "rewind"].includes(e.kind))
		return "Whole rewind generated moves are navigateTree only";
	if (
		r &&
		((e.type === "transcript-reset" && ["navigate-tree", "rewind"].includes(e.kind)) ||
			e.type === "abort-requested") &&
		(r.pause !== "active" || !s.wake.drainPaused)
	)
		return "Whole rewind keeps its observed drain pause through abort and navigation";
	if (
		r &&
		e.type === "wake-gate" &&
		e.gate === "drainPaused" &&
		((e.value === true && r.pause !== "pending") || (e.value === false && r.pause !== "active"))
	)
		return "Rewind drain pause may rise and fall only once";
	if (
		e.type === "fold" &&
		e.disposition === "record" &&
		s.wake.drainPaused &&
		["idle-yield", "prompt-idle"].includes(e.route ?? "")
	)
		return "Paused drain cannot record outside notice on abandoned history";
	if (
		e.type === "claim" &&
		s.wake.autoResumeSuppressed &&
		!s.wake.turnSettled &&
		!s.wake.pendingTurns?.some(t => t.assigned) &&
		e.ids.some(id => {
			const i = s.items.find(i => i.id === id),
				f = i && base(i.fate);
			return (
				i?.originKind !== "explicit" &&
				i?.source !== "irc-peer" &&
				(s.yieldDeliveries.some(d => d.mode === "idle" && d.ids.includes(id)) ||
					(f && f.tag !== "history" && f.custody.type === "queue" && ["yield", "aside"].includes(f.custody.queue)))
			);
		})
	)
		return "User interruption folds outside notices without starting an automatic turn";
}
export function syncRewind(s: State, e: Event): void {
	if (e.type === "rewind-start") s.wake.rewind = { pause: "pending" };
	if (e.type === "wake-gate" && e.gate === "drainPaused" && s.wake.rewind)
		s.wake.rewind.pause = e.value === true ? "active" : "released";
	if (e.type === "rewind-end") delete s.wake.rewind;
}
export function expectedRewind(
	s: State,
	e: Event,
): { rewind: RewindState | undefined; suppressed: boolean | undefined } {
	let rewind = s.wake.rewind && { ...s.wake.rewind };
	const suppressed = s.wake.autoResumeSuppressed;
	if (e.type === "rewind-start") rewind = { pause: "pending" };
	if (e.type === "wake-gate" && e.gate === "drainPaused" && rewind)
		rewind.pause = e.value === true ? "active" : "released";
	if (e.type === "rewind-end") rewind = undefined;
	return { rewind, suppressed };
}
