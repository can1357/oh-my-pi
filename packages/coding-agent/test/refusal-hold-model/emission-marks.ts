import type { State, Item } from "./refusal-hold-model";
export interface InputMarks {
	id: string;
	derived: boolean;
	giveBack: boolean;
	undeliveredQueued: boolean;
}
const base = (i: Item) => (i.fate.tag === "reserved" ? i.fate.from : i.fate);
export function predictMarks(s: State, id: string): InputMarks {
	const i = s.items.find(i => i.id === id)!;
	const f = base(i),
		open = f.tag !== "history" && f.tag !== "spent" && f.tag !== "vanished" ? f : null,
		c = open?.custody;
	const unit = s.boundaryDrains
			.flatMap(d => d.units.map(u => ({ d, u })))
			.find(
				({ d, u }) =>
					u.ids.includes(id) && c && (c.type === "boundary" || c.type === "drain") && c.operation === d.id,
			)?.u,
		step = i.runDerivedKind === "step-notice" || unit?.source === "step";
	const giveBack = !!open && !i.recorded && (unit?.source === "irc" || step);
	const derived =
		!step &&
		(!!i.provenance ||
			i.runOwner !== undefined ||
			(!!unit && ["image-description", "guide", "memory", "todo", "reminder"].includes(unit.source)));
	const undeliveredQueued =
		!i.recorded &&
		!open?.keptAfterWithdrawal &&
		!!c &&
		(c.type === "live" ||
			c.type === "delivery" ||
			c.type === "claim" ||
			(c.type === "queue" && ["steer", "followUp"].includes(c.queue)));
	return { id, derived, giveBack, undeliveredQueued };
}
