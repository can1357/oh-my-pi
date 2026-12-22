import type { State, Event, Fate } from "./refusal-hold-model";
import { legalSetupGuards, type SetupGuard } from "./setup-cancellation";
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function entrySetupGuard(s: State, e: Extract<Event, { type: "entry" }>): SetupGuard | undefined {
	if (e.parent) {
		const p = s.items.find(i => i.id === e.parent),
			f = p && base(p.fate);
		return f && f.tag !== "history" ? f.setupGuard : undefined;
	}
	if (e.setupGuard === undefined) return undefined;
	const guard = e.setupGuard;
	if (
		new Set(guard).size !== guard.length ||
		!legalSetupGuards(e.kind, e.role ?? "input").some(
			g => g.length === guard.length && g.every(k => guard.includes(k)),
		)
	)
		return undefined;
	return guard;
}
