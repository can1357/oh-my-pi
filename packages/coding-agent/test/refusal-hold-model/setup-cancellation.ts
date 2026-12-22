import { abortImmediate } from "./abort-phase";
import type { State, Event, Fate, Item } from "./refusal-hold-model";
export type SetupSource = "P" | "S-wait" | "S-direct" | "abort" | "dispose" | "post-prompt";
export type SetupGuard = readonly SetupSource[];
export interface SetupEffects {
	certain: string[];
	possible: string[];
	nonTriggering: string[];
}
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function setupBumps(
	e: Event,
	s?: State,
): {
	prompt: boolean;
	session: boolean;
	rollback: boolean;
	abort: boolean;
	dispose: boolean;
} {
	if (e.type === "abort-requested" || (e.type === "abort" && (!s || abortImmediate(s, e))))
		return {
			prompt: (e.target ?? "all") !== "sides",
			session: false,
			rollback: false,
			abort: (e.target ?? "all") !== "sides",
			dispose: false,
		};
	if (e.type !== "transcript-reset")
		return { prompt: false, session: false, rollback: false, abort: false, dispose: false };
	if (e.kind === "dispose") return { prompt: true, session: false, rollback: false, abort: false, dispose: true };
	return {
		prompt: true,
		session: ["new", "switch", "rewind", "conversation"].includes(e.kind) && !e.rollback,
		rollback: e.kind === "switch" && !!e.rollback,
		abort: ["new", "switch", "rewind"].includes(e.kind),
		dispose: false,
	};
}
export function isPreparing(s: State, i: Item): boolean {
	const f = base(i.fate),
		claimed =
			!!s.run &&
			[
				...s.run.roots,
				...s.run.controls,
				...s.run.prepared,
				...s.run.boundary,
				...s.run.authority.map(a => a.id),
			].includes(i.id);
	return (
		!s.sides.some(op => op.owner === i.id && op.roundPhase !== "finished") &&
		!claimed &&
		!i.provenance &&
		!i.deliveries &&
		!i.recorded &&
		i.fate.tag !== "reserved" &&
		!!f &&
		f.tag !== "history" &&
		f.custody.type === "entered" &&
		["setup", "ready", "possibly-cancelled-setup"].includes(f.phase)
	);
}
export function setupCancellation(s: State, e: Event): SetupEffects {
	const bump = setupBumps(e, s),
		certain: string[] = [],
		possible: string[] = [],
		nonTriggering: string[] = [];
	for (const i of s.items) {
		const f = base(i.fate);
		if (!isPreparing(s, i) || !f || f.tag === "history") continue;
		const guard = f.setupGuard ?? [],
			product = s.items.some(
				p => p.provenance?.owner === i.id && !p.deliveries && !p.recorded && p.fate.tag !== "vanished",
			);
		const postPrompt =
			(abortImmediate(s, e) && !("target" in e && e.target === "sides")) || e.type === "transcript-reset";
		const custom = i.source === "custom-message" && guard.some(g => g === "S-wait" || g === "S-direct");
		if (postPrompt && guard.includes("post-prompt")) {
			certain.push(i.id);
			continue;
		}
		if (
			(bump.prompt && guard.includes("P") && !!i.submission?.admitted) ||
			(bump.session && (guard.includes("S-wait") || guard.includes("S-direct"))) ||
			(bump.abort && guard.includes("abort")) ||
			(bump.dispose && guard.includes("dispose"))
		)
			certain.push(i.id);
		else if (bump.prompt && custom) {
			if (f.triggerTurn) nonTriggering.push(i.id);
		} else if (bump.prompt && guard.includes("P")) (product ? certain : possible).push(i.id);
		else if (bump.rollback && guard.includes("S-direct")) possible.push(i.id);
	}
	return { certain, possible, nonTriggering };
}
export function legalSetupGuards(
	kind: "explicit" | "own" | "automatic" | "auto-continue",
	role: "input" | "control" | "side",
): SetupGuard[] {
	if (kind === "auto-continue" && role === "input")
		return [
			["P", "post-prompt"],
			["P", "post-prompt", "dispose"],
		];
	if (role === "control")
		return [["post-prompt"], ["P", "post-prompt"], ["post-prompt", "dispose"], ["P", "post-prompt", "dispose"]];
	if (role === "side") return [[], ["P"]];
	const guards: SetupGuard[] = [
		[],
		["P"],
		["P", "abort"],
		["S-direct"],
		["P", "S-direct"],
		["dispose"],
		["P", "dispose"],
		["S-direct", "dispose"],
		["P", "S-direct", "dispose"],
	];
	if (kind !== "explicit") guards.push(["S-wait", "dispose"]);
	return guards;
}
