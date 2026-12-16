/** The lines above the editor that show who holds which mutex, on every session of the machine. */
import type { Settings } from "../config/settings";
import { sanitizeStatusText } from "../modes/view-model/chrome/shared";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { MAX_WIDGET_LINES } from "../ui/dock/widgets";
import { TRUNCATE_LENGTHS } from "../utils/render-utils";
import { truncateToWidth } from "../utils/text-width";
import { claimAge } from "./format";
import type { CoordLink } from "./link";
import type { CoordHold, CoordState } from "./protocol";
import { cfgMutexEnabled } from "./settings";

/** What the widget needs of the theme. */
export interface WidgetTheme {
	fg(color: string, text: string): string;
}

/** Mutex lines drawn, unless more mutexes involve this session: those always get their line. */
const MAX_MUTEX_LINES = 4;

/** How a claim's owner reads on a line: `this session`, a peer's title, with the subagent when it is one. */
function ownerLabel(state: CoordState, hold: CoordHold, selfPid: number): string {
	const title = state.instances.find(instance => instance.pid === hold.pid)?.title;
	const instance = hold.pid === selfPid ? "this session" : bounded(title ?? `pid ${hold.pid}`, TRUNCATE_LENGTHS.TITLE);
	return hold.agent === MAIN_AGENT_ID
		? instance
		: `${instance}/${truncateToWidth(sanitizeStatusText(hold.agent), TRUNCATE_LENGTHS.SHORT)}`;
}

/** Plain text bounded to `width` cells, cut on a character boundary. */
function bounded(text: string, width: number): string {
	return truncateToWidth(sanitizeStatusText(text), width);
}

/** Whether the mutex involves this session: it holds it, or waits for it. */
function involves(holder: CoordHold, waiters: readonly CoordHold[], selfPid: number): boolean {
	return holder.pid === selfPid || waiters.some(waiter => waiter.pid === selfPid);
}

/**
 * One line per held mutex: name, holder, age, reason, and the line behind it,
 * within `maxLines`. At most {@link MAX_MUTEX_LINES} show, except that a mutex
 * this session holds or waits for always has its line; when lines are cut, the
 * last one counts them and names `/mutex`. Of the lines that do not fit, those
 * of other sessions' mutexes go first.
 */
export function mutexWidgetLines(
	state: CoordState | undefined,
	selfPid: number,
	theme: WidgetTheme,
	now = Date.now(),
	maxLines = MAX_WIDGET_LINES,
): string[] {
	if (!state || state.mutexes.length === 0) return [];
	const entries = state.mutexes.map(mutex => {
		const mine = mutex.holder.pid === selfPid;
		const waiting = mutex.waiters.some(waiter => waiter.pid === selfPid);
		const holder = ownerLabel(state, mutex.holder, selfPid);
		const age = claimAge(mutex.holder.since, now);
		const reason = mutex.holder.reason ? `: ${bounded(mutex.holder.reason, TRUNCATE_LENGTHS.SHORT)}` : "";
		let line = `${theme.fg("dim", "mutex")} ${theme.fg("accent", bounded(mutex.name, TRUNCATE_LENGTHS.TITLE))} ${theme.fg(mine ? "success" : "muted", holder)}${theme.fg("dim", ` ${age}${reason}`)}`;
		if (mutex.waiters.length > 0) {
			const names = mutex.waiters.map(waiter => ownerLabel(state, waiter, selfPid)).join(", ");
			// Someone waits on this session, or this session waits: both ask for attention.
			line += theme.fg(
				mine || waiting ? "warning" : "dim",
				`  ${mutex.waiters.length} waiting: ${bounded(names, TRUNCATE_LENGTHS.SHORT)}`,
			);
		}
		return { own: involves(mutex.holder, mutex.waiters, selfPid), line };
	});
	// Mutexes of other sessions: as many as the cap leaves after this session's own.
	let others = Math.max(0, MAX_MUTEX_LINES - entries.filter(entry => entry.own).length);
	const shown = entries.filter(entry => entry.own || others-- > 0);
	if (shown.length <= maxLines && shown.length === entries.length) return shown.map(entry => entry.line);

	// Cut: the last line is the hint, so the entries get one line fewer, this session's first.
	const kept = new Set(
		[...shown.filter(entry => entry.own), ...shown.filter(entry => !entry.own)].slice(0, maxLines - 1),
	);
	const lines = shown.filter(entry => kept.has(entry)).map(entry => entry.line);
	lines.push(theme.fg("dim", `… ${entries.length - kept.size} more lines (/mutex)`));
	return lines;
}

/** Where the widget draws: the interactive mode's hook-widget slot above the editor. */
export interface MutexWidgetHost {
	setHookWidget(key: string, content: readonly string[] | undefined): void;
}

const WIDGET_KEY = "coord";
/** How often a shown widget redraws for its ages. */
const AGE_REFRESH_MS = 20_000;

/** Keep the widget on `host` in step with the room; returns the unbind. */
function bindMutexWidget(host: MutexWidgetHost, link: CoordLink, theme: () => WidgetTheme): () => void {
	let shown = false;
	const draw = (): void => {
		const lines = mutexWidgetLines(link.state, link.pid, theme());
		if (lines.length === 0 && !shown) return;
		shown = lines.length > 0;
		host.setHookWidget(WIDGET_KEY, shown ? lines : undefined);
	};
	const off = link.onChange(draw);
	const timer = setInterval(draw, AGE_REFRESH_MS);
	timer.unref();
	draw();
	return () => {
		off();
		clearInterval(timer);
		if (shown) host.setHookWidget(WIDGET_KEY, undefined);
	};
}

/**
 * Show the widget while `mutex.enabled` is set, and follow the setting as it
 * changes: the lines appear or go with it. Returns the unbind.
 */
export function watchCoordWidget(
	host: MutexWidgetHost,
	settings: Settings,
	link: CoordLink,
	theme: () => WidgetTheme,
): () => void {
	let unbind: (() => void) | undefined;
	const apply = (): void => {
		unbind?.();
		unbind = undefined;
		if (cfgMutexEnabled.get(settings)) unbind = bindMutexWidget(host, link, theme);
	};
	const unlisten = cfgMutexEnabled.listen(settings, apply);
	apply();
	return () => {
		unlisten();
		unbind?.();
		unbind = undefined;
	};
}
