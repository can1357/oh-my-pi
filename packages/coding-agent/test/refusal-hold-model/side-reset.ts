import type { State, Event, SideOperation } from "./refusal-hold-model";
type Reset = Extract<Event, { type: "transcript-reset" }>;
export type SideResetEffect =
	| "preserve"
	| "cancel"
	| "invalidate"
	| "discard-output"
	| "possibly-invalidate"
	| "possibly-discard-output"
	| "blocked";
export function sideResetEffect(s: State, e: Reset, op: SideOperation): SideResetEffect {
	if (
		op.roundPhase === "finished" &&
		!(op.kind === "ttsr-judge" && !s.items.some(i => i.provenance?.operation === op.id))
	)
		return "preserve";
	const session = !e.rollback && ["new", "switch", "rewind", "conversation"].includes(e.kind);
	if (e.kind === "switch" && e.rollback && op.kind === "ephemeral-turn") return "possibly-invalidate";
	if (e.kind === "switch" && e.rollback && op.kind === "ttsr-judge") return "possibly-discard-output";
	if (
		op.kind === "compaction" &&
		op.owner &&
		s.items.some(i => i.id === op.owner && i.role === "control") &&
		["branch", "navigate-tree"].includes(e.kind)
	)
		return "cancel";
	switch (op.kind) {
		case "dispose-closing":
			return "preserve";
		case "ephemeral-turn":
			return session ? "invalidate" : "preserve";
		case "branch-summary":
			return e.kind === "dispose" ? "preserve" : "blocked";
		case "cache-warm":
			return "preserve";
		case "ttsr-judge":
			return e.kind === "dispose" || session ? "discard-output" : "preserve";
		case "advisor":
			return e.kind === "dispose" ||
				e.kind === "new" ||
				(e.kind === "switch" && e.sessionFile !== s.session.file) ||
				e.kind === "branch" ||
				e.kind === "btw"
				? "cancel"
				: "preserve";
		case "setup":
			return "cancel";
		case "compaction":
			return ["dispose", "new", "switch", "rewind"].includes(e.kind)
				? "cancel"
				: op.compactionRoute === "speculative"
					? "cancel"
					: op.owner
						? "invalidate"
						: "preserve";
	}
}
export function sideResetBlocked(s: State, e: Reset): boolean {
	return s.sides.some(op => sideResetEffect(s, e, op) === "blocked");
}
