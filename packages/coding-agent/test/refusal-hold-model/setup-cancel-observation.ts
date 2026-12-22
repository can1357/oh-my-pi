import { dropHasPhase } from "./input-contract";
import { abortImmediate } from "./abort-phase";
import type { State, Item, Fate, Event } from "./refusal-hold-model";
interface Effects {
	certain: string[];
	possible: string[];
	nonTriggering: string[];
}
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
function expected(s: State, e: Event): Effects {
	const reset = e.type === "transcript-reset",
		prompt = abortImmediate(s, e) ? !("target" in e && e.target === "sides") : reset;
	const session = reset && !e.rollback && ["new", "switch", "rewind", "conversation"].includes(e.kind),
		rollback = reset && e.kind === "switch" && !!e.rollback;
	const abort = abortImmediate(s, e)
			? !("target" in e && e.target === "sides")
			: reset && ["new", "switch", "rewind"].includes(e.kind),
		dispose = reset && e.kind === "dispose";
	const certain: string[] = [],
		possible: string[] = [],
		nonTriggering: string[] = [];
	for (const i of s.items) {
		const f = base(i.fate),
			run = s.run;
		if (
			s.sides.some(op => op.owner === i.id && op.roundPhase !== "finished") ||
			(run &&
				[...run.roots, ...run.controls, ...run.prepared, ...run.boundary, ...run.authority.map(a => a.id)].includes(
					i.id,
				)) ||
			i.provenance ||
			i.deliveries ||
			i.recorded ||
			i.fate.tag === "reserved" ||
			!f ||
			f.tag === "history" ||
			!["setup", "ready", "possibly-cancelled-setup"].includes(f.phase) ||
			f.custody.type !== "entered"
		)
			continue;
		const g = f.setupGuard ?? [],
			product = s.items.some(
				p => p.provenance?.owner === i.id && !p.recorded && !p.deliveries && p.fate.tag !== "vanished",
			);
		const postPrompt = (abortImmediate(s, e) && !("target" in e && e.target === "sides")) || reset;
		if (postPrompt && g.includes("post-prompt")) {
			certain.push(i.id);
			continue;
		}
		if (
			(prompt && g.includes("P") && (i.submission?.admitted ?? 0) > 0) ||
			(session && (g.includes("S-wait") || g.includes("S-direct"))) ||
			(abort && g.includes("abort")) ||
			(dispose && g.includes("dispose"))
		)
			certain.push(i.id);
		else if (prompt && i.source === "custom-message" && g.some(k => k === "S-wait" || k === "S-direct")) {
			if (f.triggerTurn) nonTriggering.push(i.id);
		} else if (prompt && g.includes("P")) (product ? certain : possible).push(i.id);
		else if (rollback && g.includes("S-direct")) possible.push(i.id);
	}
	return { certain, possible, nonTriggering };
}
export function setupOwners(s: State, e: Event): string[] {
	return expected(s, e).certain;
}
export function setupPossible(s: State, e: Event, id: string): boolean {
	return expected(s, e).possible.includes(id);
}
export function setupProduct(s: State, e: Event, i: Item): boolean {
	return (
		!!i.provenance &&
		!i.deliveries &&
		!i.recorded &&
		[...expected(s, e).certain, ...expected(s, e).nonTriggering].includes(i.provenance.owner)
	);
}
export function checkSetupCancellation(before: State, e: Event, after: State): string[] {
	const { certain, possible, nonTriggering } = expected(before, e),
		reset = e.type === "transcript-reset";
	for (const i of before.items) {
		const n = after.items.find(n => n.id === i.id);
		if (!n) return ["S4"];
		if (setupProduct(before, e, i) && n.fate.tag !== "vanished") return ["S4"];
		const f = base(i.fate),
			g = base(n.fate);
		if (
			nonTriggering.includes(i.id) &&
			(n.fate.tag === "vanished" ||
				!g ||
				g.tag === "history" ||
				g.triggerTurn !== false ||
				g.custody.type !== "entered")
		)
			return ["S4"];
		if (!certain.includes(i.id) && !possible.includes(i.id)) continue;
		if (i.role === "control") {
			if (n.fate.tag !== "spent") return ["S4"];
			continue;
		}
		if (
			abortImmediate(before, e) &&
			!("target" in e && e.target === "sides") &&
			n.fate.tag === "vanished" &&
			before.hiddenNextTurn.some(
				r => r.status === "taken" && r.claim === i.id && r.customType === "session-stop-continuation",
			)
		)
			continue;
		if (reset && !e.rollback && n.fate.tag === "vanished") continue;
		if (!f || f.tag === "history" || !g || g.tag === "history") return ["S4"];
		const phase = certain.includes(i.id) ? "cancelled-setup" : "possibly-cancelled-setup";
		const expectedFate = {
			...f,
			phase,
			...(reset &&
			e.kind === "dispose" &&
			certain.includes(i.id) &&
			i.source === "user-wake" &&
			i.attribution === "user" &&
			i.content === "custom"
				? { wakeRecord: true }
				: {}),
			...(reset && !e.rollback ? { transcript: after.transcriptGeneration } : {}),
			...(nonTriggering.includes(i.id) ? { triggerTurn: false } : {}),
		};
		if (JSON.stringify(g) !== JSON.stringify(expectedFate)) return ["S4"];
	}
	for (const old of before.items) {
		const f = base(old.fate);
		if (!f || f.tag === "history" || f.phase !== "cancelled-setup") continue;
		const n = after.items.find(i => i.id === old.id),
			g = n && base(n.fate);
		if (!n) return ["S4"];
		if (e.type === "input-result" && e.id === old.id) {
			if (e.outcome !== "dropped" || !dropHasPhase(e.dropPhase, "turn-setup") || n.fate.tag !== "vanished")
				return ["S4"];
		} else if (
			e.type === "fold" &&
			e.disposition === "record" &&
			e.ids.includes(old.id) &&
			["user-wake-cancel", "user-wake-error"].includes(e.route ?? "") &&
			f.wakeRecord
		) {
			if (!n.recorded || g?.tag !== "history") return ["S4"];
		} else if (
			e.type !== "transcript-reset" &&
			n.fate.tag !== "vanished" &&
			(!g || g.tag === "history" || g.phase !== "cancelled-setup")
		)
			return ["S4"];
	}
	return [];
}
