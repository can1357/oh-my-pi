/**
 * The session picker's terminal look (`term.look = "omp.sessions"`; the
 * rename card `omp.overlay.sessions` too): compact titles with a trailing age
 * and an optional search excerpt. In project scope the visible items nest
 * under their folder headings. A delete question or rename form replaces the
 * list; the fullscreen picker keeps its key hints on the last rows.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { SessionSelectorEntry } from "../../../modes/view-model/overlays/session-selector";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import {
	boxBottom,
	boxRow,
	boxTop,
	definePickerLook,
	PICKER_WINDOW,
	type PickerTerm,
	sheetHit,
} from "@oh-my-pi/pi-tui/term/painters/picker";
import { nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, sliceColumns, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { replaceTabs } from "../../../utils/text-width";
import { paintHookPanel } from "./hook";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { caretField, highlightRanges, tokenHits } from "./common";

/** One session row. */
export type SessionsLookRow = {
	readonly id: string;
	readonly title: string;
	readonly detail: string;
	readonly detailHits: readonly (readonly [number, number])[];
	readonly age: string;
	readonly size: string;
	readonly current: boolean;
	readonly pinned: boolean;
	readonly status?: string;
	readonly fork: boolean;
};

/** The look's term facts. */
export type SessionsLookTerm = PickerTerm & {
	readonly look: "omp.sessions";
	readonly title: string;
	readonly field: { readonly text: string; readonly cursor: number };
	readonly sessions: readonly SessionSelectorEntry[];
	readonly tokens: readonly string[];
	/** The first path in each project and the heading to draw above it. */
	readonly groups?: ReadonlyMap<string, string>;
	/** Format only the rows the terminal actually paints, never every search result. */
	describe(session: SessionSelectorEntry): SessionsLookRow;
	readonly message?: { readonly kind: "loading" | "error"; readonly text: string };
	/** The session a delete waits on, and the highlighted answer. */
	readonly confirm?: { readonly name: string; readonly answer: "yes" | "no" };
	/** The rename field while a session is renamed. */
	readonly rename?: { readonly text: string; readonly cursor: number };
	/** What an empty list says. */
	readonly empty: string;
	/** The key hints under the list. */
	readonly hints: string;
	/** Rows the session list may take. */
	readonly budget: number;
	/** Terminal rows the frame stretches to, its hints pinned at the bottom. */
	readonly fill?: number;
};

type SessionStatusLook = readonly [tone: string, symbol: string, label: string];
const STATUS: Readonly<Record<string, SessionStatusLook>> = {
	interrupted: ["warning", "status.warning", "interrupted"],
	aborted: ["muted", "status.aborted", "aborted"],
	error: ["error", "status.error", "error"],
	pending: ["accent", "status.pending", "pending"],
};

/**
 * The sessions shown: as many whole ones around `selected` as fit `budget` rows. A list that just
 * opened (`from` undefined) centres the selection; afterwards it moves from `from` only as far as
 * the selection needs.
 */
function sessionWindow(
	count: number,
	selected: number,
	budget: number,
	from: number | undefined,
	height: (index: number) => number,
	sticky: (index: number) => number,
): { start: number; end: number } {
	let start = selected;
	let end = selected + 1;
	let used = height(selected);
	const extendAbove = (limit: number, stop: number): void => {
		while (start > stop) {
			const next = height(start - 1);
			if (used + next + sticky(start - 1) > limit) break;
			used += next;
			start--;
		}
	};
	// Work outward from the selection, even for a jump across thousands of results.
	if (from === undefined) extendAbove(Math.floor((budget + used + sticky(start)) / 2), 0);
	else extendAbove(budget, from);
	while (end < count) {
		const next = height(end);
		if (used + next + sticky(start) > budget) break;
		used += next;
		end++;
	}
	extendAbove(budget, 0);
	return { start, end };
}

/** Thumb proportional to the visible session count; no need to measure offscreen excerpts. */
function scrollColumn(
	theme: PaintContext["theme"],
	height: number,
	count: number,
	start: number,
	end: number,
): string[] {
	const shown = end - start;
	const size = Math.max(1, Math.floor((height * shown) / count));
	const travel = height - size;
	const top = Math.round((start / (count - shown)) * travel);
	const thumb = theme.style("accent", "█");
	const track = theme.style("muted", "│");
	return Array.from({ length: height }, (_, row) => (row >= top && row < top + size ? thumb : track));
}

/** The session rows of the list at `width`, and which session each row belongs to. */
function listRows(
	node: UiNode,
	term: SessionsLookTerm,
	selectedId: string | null | undefined,
	cx: PaintContext,
	width: number,
	budget: number,
) {
	const theme = cx.theme;
	const rows: string[] = [];
	const ids: (string | undefined)[] = [];
	const sessions = term.sessions;
	const groups = budget >= 2 ? term.groups : undefined;
	const showDetails = budget >= (groups ? 3 : 2);
	const selectedIndex = Math.max(
		0,
		sessions.findIndex(row => row.path === selectedId),
	);
	const key = `${term.title}\0${term.field.text}\0${Boolean(groups)}`;
	const state = nodeState<{ start: number; firstGroup: number; groups?: typeof groups; key: string } | null>(
		node,
		PICKER_WINDOW,
		() => null,
	);
	const last = state.peek();
	const cache = new Map<number, SessionsLookRow>();
	const at = (index: number): SessionsLookRow => {
		let row = cache.get(index);
		if (!row) {
			row = term.describe(sessions[index]!);
			cache.set(index, row);
		}
		return row;
	};
	const heading = (index: number) => groups?.get(sessions[index]!.path);
	const sticky = (index: number) => (groups && heading(index) === undefined ? 1 : 0);
	const { start, end } = sessionWindow(
		sessions.length,
		selectedIndex,
		budget,
		last?.key === key ? last.start : undefined,
		i => 1 + Number(showDetails && Boolean(at(i).detail)) + Number(heading(i) !== undefined),
		sticky,
	);
	// Keep the project name in view even when its first few sessions scroll off.
	let firstGroup = start;
	if (groups) {
		while (firstGroup > 0 && heading(firstGroup) === undefined) {
			if (last?.groups === groups && firstGroup >= last.firstGroup && firstGroup <= last.start) {
				firstGroup = last.firstGroup;
				break;
			}
			firstGroup--;
		}
	}
	if (last?.start !== start || last.key !== key || last.groups !== groups || last.firstGroup !== firstGroup) {
		state.set({ start, firstGroup, key, groups });
	}
	const overflow = start > 0 || end < sessions.length;
	const rowWidth = Math.max(0, width - Number(overflow));
	const indent = groups ? "  " : "";
	const gutter = indent.length + 2;
	const dim = (text: string): string => theme.style("dim", text);
	// Narrow sheets must still show the hit that explains a result, even if its context gets cut.
	const mark = (text: string, room: number, hits: readonly (readonly [number, number])[]): string => {
		const first = hits[0];
		if (!first || room < 2) return truncate(text, room);
		const marked = highlightRanges(theme, text, hits, "accent strong");
		const start = visibleWidth(text.slice(0, first[0]));
		const hitWidth = visibleWidth(text.slice(first[0], first[1]));
		if (start + hitWidth >= room) {
			const context = Math.min(Math.floor(room / 4), Math.max(0, room - hitWidth - 1));
			const from = Math.max(0, start - context);
			if (from > 0) return `…${sliceColumns(marked, from, from + room - 1)}`;
		}
		return truncate(marked, room);
	};
	for (let i = start; i < end; i++) {
		const group = heading(i === start ? firstGroup : i);
		if (group !== undefined) {
			rows.push(theme.style("strong muted", truncate(group, rowWidth)));
			ids.push(undefined);
		}
		const row = at(i);
		const lead = i === selectedIndex ? theme.style("accent", `${theme.symbols.symbol("nav.cursor")} `) : "  ";
		const pin = row.pinned ? `${theme.style("accent", theme.symbols.symbol("icon.pin"))} ` : "";
		let badges = row.current ? ` ${theme.style("accent", "current")}` : "";
		if (row.fork) badges += ` ${dim(`${theme.symbols.icon("branch")} fork`)}`;
		const status = row.status ? STATUS[row.status] : undefined;
		if (status) badges += ` ${theme.style(status[0], `${theme.symbols.symbol(status[1])} ${status[2]}`)}`;
		const metadata = `${row.age}  ${row.size}`;
		const trail = visibleWidth(metadata) + gutter + 8 <= rowWidth ? metadata : row.size;
		const withFacts = visibleWidth(trail) + gutter + 4 <= rowWidth;
		const mainWidth = rowWidth - (withFacts ? visibleWidth(trail) + 1 : 0);
		const titleWidth = Math.max(4, mainWidth - gutter - visibleWidth(pin) - visibleWidth(badges));
		const title = theme.style("strong", mark(row.title, titleWidth, tokenHits(row.title, term.tokens)));
		const main = `${indent}${lead}${pin}${title}${badges}`;
		rows.push(withFacts ? `${truncate(main, mainWidth, "", true)} ${dim(trail)}` : truncate(main, rowWidth));
		ids.push(row.id);
		if (showDetails && row.detail) {
			rows.push(`${indent}  ${dim(mark(row.detail, rowWidth - gutter, row.detailHits))}`);
			ids.push(row.id);
		}
	}
	if (!overflow) return { rows, ids };
	const bar = scrollColumn(theme, rows.length, sessions.length, start, end);
	return { rows: rows.map((row, index) => `${padTo(row, rowWidth)}${bar[index]}`), ids };
}

/** The delete question in place of the list: the session's name and a Yes/No choice. */
function confirmRows(cx: PaintContext, width: number, confirm: NonNullable<SessionsLookTerm["confirm"]>): string[] {
	return paintHookPanel(cx.theme, width, {
		look: "omp.hook",
		title: "Delete session?",
		details: [confirm.name],
		outline: false,
		options: [
			{ label: "Yes", disabled: false },
			{ label: "No", disabled: false },
		],
		cursor: confirm.answer === "yes" ? 0 : 1,
		total: 2,
		maxVisible: 2,
		searchable: false,
		query: { text: "", cursor: 0 },
	});
}

/** The rename form in place of the list. */
function renameRows(cx: PaintContext, width: number, line: NonNullable<SessionsLookTerm["rename"]>): string[] {
	const theme = cx.theme;
	const body = [
		theme.style("strong accent", "Rename session"),
		"",
		caretField(theme, "> ", line.text, line.cursor, width - 4),
		"",
	];
	return [
		boxTop(theme, width, "Rename Session"),
		...body.map(row => boxRow(theme, width, row)),
		boxBottom(theme, width),
	];
}

/** The framed sheet: load status or error, then the search field and the list (or the open question), then the key hints. */
function paintFrame(
	node: UiNode,
	cx: PaintContext,
	term: SessionsLookTerm,
	selected: string | null | undefined,
): Block {
	const width = cx.width;
	const theme = cx.theme;
	const inner = Math.max(1, width - 4);
	const body: string[] = [""];
	const hits: Hit[] = [];
	const footer = ["", theme.style("muted", term.hints), ""];
	if (term.message) {
		if (term.message.kind === "error") body.push(theme.style("error", replaceTabs(term.message.text)), "");
		else body.push(theme.style("muted", term.message.text));
	}
	if (term.confirm) body.push(...confirmRows(cx, inner, term.confirm));
	else if (term.rename) body.push(...renameRows(cx, inner, term.rename));
	else {
		body.push(caretField(theme, "> ", term.field.text, term.field.cursor, inner), "");
		if (term.sessions.length === 0) body.push(truncate(theme.style("muted", term.empty), inner));
		else {
			const height = term.fill ?? cx.height;
			const budget =
				height === undefined ? term.budget : Math.min(term.budget, height - footer.length - 2 - body.length);
			const list = budget > 0 ? listRows(node, term, selected, cx, inner, budget) : { rows: [], ids: [] };
			list.rows.forEach((row, index) => {
				const item = list.ids[index];
				if (item !== undefined) hits.push({ row: body.length + 1, col: 2, width: inner, height: 1, node, item });
				body.push(row);
			});
		}
	}
	if (term.fill !== undefined) {
		// The hints stay on the terminal's last rows: the body is cut or padded to what is left above them.
		const room = Math.max(0, term.fill - footer.length - 2);
		if (body.length > room) body.length = room;
		else while (body.length < room) body.push("");
	}
	const rows = [
		boxTop(theme, width, term.title),
		...[...body, ...footer].map(row => boxRow(theme, width, truncate(row, inner))),
		boxBottom(theme, width),
	];
	return { rows, hits: [sheetHit(node, width, rows.length), ...hits.filter(hit => hit.row < body.length + 1)] };
}

function paintSessions(node: UiNode, cx: PaintContext): Block {
	const props = node.props() as TspPickerProps & { term?: SessionsLookTerm };
	if (!props.term || cx.width < 6) return { rows: [] };
	return paintFrame(node, cx, props.term, props.selected);
}

definePickerLook("omp.sessions", paintSessions);

/** The sheet while a session is renamed (the picker gives way to the session card holding the form). */
function paintRename(node: UiNode, cx: PaintContext): Block {
	const term = (node.props() as { term?: SessionsLookTerm }).term;
	if (!term || cx.width < 6) return { rows: [] };
	return paintFrame(node, cx, term, undefined);
}

defineRolePainter("card", "omp.overlay.sessions", paintRename);
