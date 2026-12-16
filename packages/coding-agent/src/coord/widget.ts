/** The lines above the editor that show open motions and who holds which mutex, on every session of the machine. */
import type { Settings } from "../config/settings";
import { sanitizeStatusText } from "../modes/view-model/chrome/shared";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { MAX_WIDGET_LINES } from "../ui/dock/widgets";
import { TRUNCATE_LENGTHS } from "../utils/render-utils";
import { truncateToWidth } from "../utils/text-width";
import { claimAge, instanceName } from "./format";
import type { CoordLink } from "./link";
import { motionKey, motionTally } from "./motions";
import { type CoordHold, type CoordMotion, type CoordState, holdGranted } from "./protocol";
import { cfgMotionEnabled, cfgMutexEnabled } from "./settings";

/** What the widget needs of the theme. */
export interface WidgetTheme {
	fg(color: string, text: string): string;
}

/** Which blocks the widget draws: each follows its own setting. */
export interface CoordWidgetShow {
	mutex: boolean;
	motion: boolean;
}

/** Mutex lines drawn, unless more mutexes involve this session: those always get their line. */
const MAX_MUTEX_LINES = 4;
/** Sessions named one by one on a motion's answer line; past this the line counts them. */
const MAX_NAMED_VOTERS = 6;
/** Each answer's mark. The shapes differ, so the answers read apart without colour. */
const VOTE_MARKS = {
	aye: { glyph: "✓", color: "success" },
	hold: { glyph: "◐", color: "warning" },
	nay: { glyph: "✗", color: "error" },
} as const;
const UNANSWERED_GLYPH = "○";
/** How long a settled motion stays on the widget. */
const SETTLED_SHOWN_MS = 30_000;
/** `hold` and `nay` reasons listed under one motion. */
const MAX_REASON_LINES = 3;

/** How a claim's owner reads on a line: `this session`, a peer's title, with the subagent when it is one. */
function ownerLabel(state: CoordState, hold: CoordHold, selfPid: number): string {
	const instance = hold.pid === selfPid ? "this session" : sanitizeStatusText(instanceName(state, hold.pid));
	return hold.agent === MAIN_AGENT_ID
		? instance
		: `${instance}/${truncateToWidth(sanitizeStatusText(hold.agent), TRUNCATE_LENGTHS.SHORT)}`;
}

/** Plain text bounded to `width` cells, cut on a character boundary. */
function bounded(text: string, width: number): string {
	return truncateToWidth(sanitizeStatusText(text), width);
}

/** A group of widget lines drawn or dropped together; a lower `rank` is kept first. */
interface Part {
	rank: number;
	owner: "motion" | "mutex";
	lines: string[];
	/** Drawn only with this part: a motion's reasons need its headline. */
	after?: Part;
}

/** Whether the mutex involves this session: it holds it, or waits for it. */
function involves(holder: CoordHold, waiters: readonly CoordHold[], selfPid: number): boolean {
	return holder.pid === selfPid || waiters.some(waiter => waiter.pid === selfPid);
}

/** One line per held mutex: name, holder, age, reason, and the line behind it. */
function mutexParts(
	state: CoordState,
	selfPid: number,
	theme: WidgetTheme,
	now: number,
): { parts: Part[]; cut: number } {
	const parts = state.mutexes.map((mutex): Part => {
		const mine = mutex.holder.pid === selfPid;
		const waiting = mutex.waiters.some(waiter => waiter.pid === selfPid);
		const holder = ownerLabel(state, mutex.holder, selfPid);
		const age = claimAge(mutex.holder.since, now);
		const reason = mutex.holder.reason ? `: ${bounded(mutex.holder.reason, TRUNCATE_LENGTHS.SHORT)}` : "";
		// First in line while its motion is open: asking, not holding.
		const held = holdGranted(mutex.holder);
		let line = `${theme.fg("dim", "mutex")} ${theme.fg("accent", bounded(mutex.name, TRUNCATE_LENGTHS.TITLE))} ${theme.fg(!held ? "warning" : mine ? "success" : "muted", held ? holder : `${holder} asks`)}${theme.fg("dim", ` ${age}${reason}`)}`;
		if (mutex.waiters.length > 0) {
			const names = mutex.waiters.map(waiter => ownerLabel(state, waiter, selfPid)).join(", ");
			// Someone waits on this session, or this session waits: both ask for attention.
			line += theme.fg(
				mine || waiting ? "warning" : "dim",
				`  ${mutex.waiters.length} waiting: ${bounded(names, TRUNCATE_LENGTHS.SHORT)}`,
			);
		}
		return { rank: involves(mutex.holder, mutex.waiters, selfPid) ? 0 : 5, owner: "mutex", lines: [line] };
	});
	// Mutexes of other sessions: as many as the cap leaves after this session's own.
	const own = parts.filter(part => part.rank === 0).length;
	let others = Math.max(0, MAX_MUTEX_LINES - own);
	const kept = parts.filter(part => part.rank === 0 || others-- > 0);
	return { parts: kept, cut: parts.length - kept.length };
}

/**
 * Motions the operator took off this session's widget with `/motion hide`. A
 * hidden motion comes back when it settles, so its outcome is still seen, and
 * on `/motion show`. Hiding changes nothing in the room or for the agents.
 */
export class HiddenMotions {
	/** Per hidden motion, keyed by id and start: its outcome when hidden. */
	readonly #hidden = new Map<string, CoordMotion["outcome"]>();
	readonly #listeners = new Set<() => void>();

	/** Hide `motions`; returns the ids of those not hidden before. */
	hide(motions: readonly CoordMotion[]): string[] {
		const added = motions.filter(motion => !this.#isHidden(motion));
		for (const motion of added) this.#hidden.set(motionKey(motion), motion.outcome);
		if (added.length > 0) this.#changed();
		return added.map(motion => motion.id);
	}

	/** Bring back every hidden motion; returns how many were hidden. */
	showAll(): number {
		const count = this.#hidden.size;
		this.#hidden.clear();
		if (count > 0) this.#changed();
		return count;
	}

	/** `motions` without the hidden ones; forgets a hidden motion that settled since, or is not among them. */
	visible(motions: readonly CoordMotion[]): CoordMotion[] {
		const outcomes = new Map(motions.map(motion => [motionKey(motion), motion.outcome]));
		for (const [key, outcome] of this.#hidden) {
			if (!outcomes.has(key) || outcomes.get(key) !== outcome) this.#hidden.delete(key);
		}
		return motions.filter(motion => !this.#hidden.has(motionKey(motion)));
	}

	/** How many motions of `motions` are hidden. */
	count(motions: readonly CoordMotion[]): number {
		return motions.filter(motion => this.#isHidden(motion)).length;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Hidden, and still in the state it was hidden in. */
	#isHidden(motion: CoordMotion): boolean {
		const key = motionKey(motion);
		return this.#hidden.has(key) && this.#hidden.get(key) === motion.outcome;
	}

	#changed(): void {
		for (const listener of this.#listeners) listener();
	}
}

/** This process's hidden motions: `/motion hide` writes them, the widget reads them. */
export const hiddenMotions = new HiddenMotions();

/** The motions the widget draws at `now`: open ones, and those settled less than half a minute ago. */
export function shownMotions(state: CoordState | undefined, now = Date.now()): CoordMotion[] {
	if (!state) return [];
	return state.motions.filter(motion => motion.settledAt === undefined || now - motion.settledAt <= SETTLED_SHOWN_MS);
}

/**
 * The answers of an open motion on one line: every session asked with the mark
 * of its answer, or, when more were asked than fit, the count of each answer.
 */
function motionAnswers(motion: CoordMotion, selfPid: number, theme: WidgetTheme, who: (pid: number) => string): string {
	if (motion.voters.length > MAX_NAMED_VOTERS) {
		const tally = motionTally(motion);
		const count = (vote: keyof typeof VOTE_MARKS): string => {
			const { glyph, color } = VOTE_MARKS[vote];
			const n = tally[vote].length;
			return theme.fg(n > 0 ? color : "dim", `${glyph} ${n} ${vote}`);
		};
		const waiting = theme.fg("dim", `${UNANSWERED_GLYPH} ${tally.waiting.length} no answer`);
		return [count("aye"), count("hold"), count("nay"), waiting].join("   ");
	}
	return motion.voters
		.map(pid => {
			const ballot = motion.ballots.find(candidate => candidate.pid === pid);
			if (!ballot) return theme.fg(pid === selfPid ? "warning" : "dim", `${UNANSWERED_GLYPH} ${who(pid)}`);
			const { glyph, color } = VOTE_MARKS[ballot.vote];
			return `${theme.fg(color, glyph)} ${theme.fg("muted", who(pid))}`;
		})
		.join("   ");
}

/** How a motion's headline starts: whether this session owes its answer, or how the motion ended. */
function motionLead(motion: CoordMotion, owed: boolean, theme: WidgetTheme, who: (pid: number) => string): string {
	switch (motion.outcome) {
		case undefined:
			return owed ? theme.fg("warning", "answer owed") : theme.fg("accent", "open");
		case "carried":
			return theme.fg("success", "carried");
		case "forced":
			return theme.fg("success", motion.by === undefined ? "forced" : `forced by ${who(motion.by)}`);
		case "failed":
			return theme.fg("error", "failed");
		case "withdrawn":
			return theme.fg("muted", "withdrawn");
	}
}

/**
 * A motion's parts: its headline with, while open, who answered what (kept or
 * dropped together), then one part per reason, each drawn only with the headline.
 */
function motionParts(
	state: CoordState,
	motion: CoordMotion,
	selfPid: number,
	theme: WidgetTheme,
	now: number,
): { parts: Part[]; cut: number } {
	const who = (pid: number): string =>
		pid === selfPid ? "this session" : sanitizeStatusText(instanceName(state, pid));
	const tally = motionTally(motion);
	const open = motion.outcome === undefined;
	const owed = open && tally.waiting.includes(selfPid);
	const text = bounded(motion.text, TRUNCATE_LENGTHS.CONTENT);
	const core: Part = {
		rank: owed ? 1 : open ? 2 : 3,
		owner: "motion",
		lines: [
			`${motionLead(motion, owed, theme, who)} ${theme.fg("dim", `motion #${motion.id}`)} ${text} ${theme.fg("dim", `— ${who(motion.pid)}, ${claimAge(motion.since, now)}`)}`,
		],
	};
	const parts = [core];
	if (open) {
		const hint = owed ? theme.fg("dim", "  · /motion aye|hold|nay") : "";
		core.lines.push(
			`  ${motionAnswers(motion, selfPid, theme, pid => bounded(who(pid), TRUNCATE_LENGTHS.SHORT))}${hint}`,
		);
		if (motion.voters.length > MAX_NAMED_VOTERS && tally.waiting.length > 0) {
			const missing = bounded(tally.waiting.map(who).join(", "), TRUNCATE_LENGTHS.CONTENT);
			parts.push({ rank: 4, owner: "motion", lines: [theme.fg("dim", `  no answer yet: ${missing}`)], after: core });
		}
	}
	const reasons = [...tally.nay, ...tally.hold];
	for (const ballot of reasons.slice(0, MAX_REASON_LINES)) {
		const reason = ballot.reason ? bounded(ballot.reason, TRUNCATE_LENGTHS.CONTENT) : "no reason given";
		parts.push({
			rank: 4,
			owner: "motion",
			lines: [
				`  ${theme.fg(VOTE_MARKS[ballot.vote].color, ballot.vote)} ${theme.fg("muted", bounded(who(ballot.pid), TRUNCATE_LENGTHS.TITLE))}${theme.fg("dim", `: ${reason}`)}`,
			],
			after: core,
		});
	}
	return { parts, cut: Math.max(0, reasons.length - MAX_REASON_LINES) };
}

/** What the widget draws at `now`, and the lines it cut or dropped for lack of room. */
export interface CoordWidgetOptions {
	show: CoordWidgetShow;
	now?: number;
	hidden?: HiddenMotions;
	/** Lines the widget may take, its overflow hint included; default the dock's {@link MAX_WIDGET_LINES}. */
	maxLines?: number;
}

/**
 * The widget's lines: motions first, then mutexes, within the dock's line cap.
 * When the cap cuts lines, the last line says so and names `/motion` or
 * `/mutex`. What is kept, first to last: the mutexes this session holds or
 * waits for, an owed motion, an open motion, a settled motion, the reasons
 * under each motion, the other mutexes.
 */
export function coordWidgetLines(
	state: CoordState | undefined,
	selfPid: number,
	theme: WidgetTheme,
	options: CoordWidgetOptions,
): string[] {
	if (!state) return [];
	const { show, now = Date.now(), hidden = hiddenMotions, maxLines = MAX_WIDGET_LINES } = options;
	const parts: Part[] = [];
	const cut = { motion: 0, mutex: 0 };
	if (show.motion) {
		const motions = hidden.visible(shownMotions(state, now));
		// Owed, then open, then settled; the room's order within each.
		for (const motion of motions) {
			const made = motionParts(state, motion, selfPid, theme, now);
			parts.push(...made.parts);
			cut.motion += made.cut;
		}
	}
	if (show.mutex) {
		const made = mutexParts(state, selfPid, theme, now);
		parts.push(...made.parts);
		cut.mutex += made.cut;
	}
	const total = parts.reduce((sum, part) => sum + part.lines.length, 0);
	if (total <= maxLines && cut.motion + cut.mutex === 0) return display(parts, new Set(parts));

	// Cut: the last line is the hint, so the parts get one line fewer.
	const kept = new Set<Part>();
	let room = maxLines - 1;
	for (const part of [...parts].sort((a, b) => a.rank - b.rank)) {
		if (part.after && !kept.has(part.after)) continue;
		if (part.lines.length > room) continue;
		kept.add(part);
		room -= part.lines.length;
	}
	const omitted = { ...cut };
	for (const part of parts) if (!kept.has(part)) omitted[part.owner] += part.lines.length;
	const names = [omitted.motion > 0 ? "/motion" : undefined, omitted.mutex > 0 ? "/mutex" : undefined].filter(Boolean);
	const lines = display(parts, kept);
	lines.push(theme.fg("dim", `… ${omitted.motion + omitted.mutex} more lines (${names.join(", ")})`));
	return lines;
}

/** The lines of the `kept` parts: motions in rank order, then mutexes in the room's order. */
function display(parts: readonly Part[], kept: ReadonlySet<Part>): string[] {
	const drawn = parts.filter(part => kept.has(part));
	const motions = drawn.filter(part => part.owner === "motion").sort((a, b) => motionOrder(a) - motionOrder(b));
	return [...motions, ...drawn.filter(part => part.owner === "mutex")].flatMap(part => part.lines);
}

/** Where a motion part sits among the motions: its headline's rank, with its reasons right after it. */
function motionOrder(part: Part): number {
	return (part.after ?? part).rank;
}

/** Where the widget draws: the interactive mode's hook-widget slot above the editor. */
export interface CoordWidgetHost {
	setHookWidget(key: string, content: readonly string[] | undefined): void;
}

const WIDGET_KEY = "coord";
/** How often a shown widget redraws, for its ages and to drop a settled motion. */
const REFRESH_MS = 10_000;

/** Keep the widget on `host` in step with the room, drawing the blocks of `show`; returns the unbind. */
function bindCoordWidget(
	host: CoordWidgetHost,
	link: CoordLink,
	theme: () => WidgetTheme,
	show: CoordWidgetShow,
): () => void {
	let shown = false;
	const draw = (): void => {
		const lines = coordWidgetLines(link.state, link.pid, theme(), { show });
		if (lines.length === 0 && !shown) return;
		shown = lines.length > 0;
		host.setHookWidget(WIDGET_KEY, shown ? lines : undefined);
	};
	const off = link.onChange(draw);
	const offHidden = hiddenMotions.onChange(draw);
	const timer = setInterval(draw, REFRESH_MS);
	timer.unref();
	draw();
	return () => {
		off();
		offHidden();
		clearInterval(timer);
		if (shown) host.setHookWidget(WIDGET_KEY, undefined);
	};
}

/**
 * Show the widget while `mutex.enabled` or `motion.enabled` is set, and follow
 * either setting as it changes: a block appears or goes with its own setting.
 * Returns the unbind.
 */
export function watchCoordWidget(
	host: CoordWidgetHost,
	settings: Settings,
	link: CoordLink,
	theme: () => WidgetTheme,
): () => void {
	let unbind: (() => void) | undefined;
	const apply = (): void => {
		unbind?.();
		unbind = undefined;
		const show = { mutex: cfgMutexEnabled.get(settings), motion: cfgMotionEnabled.get(settings) };
		if (show.mutex || show.motion) unbind = bindCoordWidget(host, link, theme, show);
	};
	const unlisten = [cfgMutexEnabled.listen(settings, apply), cfgMotionEnabled.listen(settings, apply)];
	apply();
	return () => {
		for (const off of unlisten) off();
		unbind?.();
		unbind = undefined;
	};
}
