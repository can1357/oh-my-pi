/**
 * The session picker's terminal look (`term.look = "omp.sessions"`; the
 * rename card `omp.overlay.sessions` too): compact titles with a trailing
 * age, size and model and a detail line: the session's folder across projects,
 * then any search excerpt. A delete question or rename form replaces the list;
 * the fullscreen picker keeps its key hints on the last rows.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { SessionFamilyShape } from "../../../modes/view-model/overlays/session-families";
import { graphRow, laneGuide, termLaneWindow } from "./fork-graph";
import type { SessionSelectorEntry } from "../../../modes/view-model/overlays/session-selector";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import {
	boxBottom,
	boxRow,
	boxTop,
	definePickerLook,
	PICKER_HOVER,
	PICKER_SCROLL,
	PICKER_SCROLLBAR_HIT,
	PICKER_WINDOW,
	peekPickerScrollPin,
	type PickerScrollbarMeta,
	type PickerScrollPin,
	type PickerTerm,
	resolvePickerScrollPin,
	scrollbarGeometry,
	sheetHit,
	withPickerScrollbar,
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
	/** Empty when the size is unknown (an imported session). */
	readonly size: string;
	/** `provider/model` of the session's last assistant reply; empty when it is not known. */
	readonly model: string;
	readonly current: boolean;
	readonly pinned: boolean;
	readonly status?: string;
	/** What made the session a fork of its parent (`Fork` when unrecorded); absent when it has no parent. */
	readonly fork?: string;
	/** Its place in an unfolded family's fork tree, drawn indented under the family's heading. */
	readonly shape?: SessionFamilyShape;
	/** On an unfolded family's first row: the family's row as it reads folded, drawn above the tree. */
	readonly heading?: { readonly title: string; readonly detail: string };
	/** The splits of the family's conversation tree its branch leads out of, drawn above it top to bottom. */
	readonly splits?: readonly {
		readonly shape: SessionFamilyShape;
		readonly label: string;
		readonly detail?: string;
	}[];
};

/** The look's term facts. */
export type SessionsLookTerm = PickerTerm & {
	readonly look: "omp.sessions";
	readonly title: string;
	readonly field: { readonly text: string; readonly cursor: number };
	readonly sessions: readonly SessionSelectorEntry[];
	readonly tokens: readonly string[];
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
/** Title columns a session row keeps before its model label takes any room. */
const MIN_TITLE_BESIDE_MODEL = 24;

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
): { start: number; end: number } {
	let start = selected;
	let end = selected + 1;
	let used = height(selected);
	const extendAbove = (limit: number, stop: number): void => {
		while (start > stop) {
			const next = height(start - 1);
			if (used + next > limit) break;
			used += next;
			start--;
		}
	};
	// Work outward from the selection, even for a jump across thousands of results.
	if (from === undefined) extendAbove(Math.floor((budget + used) / 2), 0);
	else extendAbove(budget, from);
	while (end < count) {
		const next = height(end);
		if (used + next > budget) break;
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
	const { top, thumb: size } = scrollbarGeometry(count, start, shown, height);
	const thumb = theme.style("accent", "█");
	const track = theme.style("muted", "│");
	return Array.from({ length: height }, (_, row) => (row >= top && row < top + size ? thumb : track));
}

/** The session rows of the list at `width`, and which session each row belongs to. */
function listRows(
	node: UiNode,
	term: SessionsLookTerm,
	selectedId: string | null | undefined,
	query: string | null | undefined,
	cx: PaintContext,
	width: number,
	budget: number,
) {
	const theme = cx.theme;
	const rows: string[] = [];
	const ids: (string | undefined)[] = [];
	const sessions = term.sessions;
	const showDetails = budget >= 2;
	/** Line counts of what is drawn above a row, top to bottom: its family heading, then each split it leads out of. */
	const contextGroups = (row: SessionsLookRow): number[] => [
		...(row.heading ? [1 + Number(showDetails)] : []),
		...(row.splits ?? []).map(split => 1 + Number(showDetails && Boolean(split.detail))),
	];
	/**
	 * How many of `groups` stay above the selected row when only `room` lines are left: a row taller than the list
	 * keeps its own lines and the context nearest them, dropping whole groups (a split keeps its label) from the top.
	 */
	const keptGroups = (groups: readonly number[], room: number): number => {
		let lines = groups.reduce((sum, size) => sum + size, 0);
		let drop = 0;
		while (lines > room && drop < groups.length) lines -= groups[drop++]!;
		return groups.length - drop;
	};
	const selectedIndex = Math.max(
		0,
		sessions.findIndex(row => row.path === selectedId),
	);
	const key = `${term.title}\0${term.field.text}`;
	const state = nodeState<{ start: number; key: string } | null>(node, PICKER_WINDOW, () => null);
	const last = state.peek();
	const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null)();
	const hover = nodeState<string | null>(node, PICKER_HOVER, () => null)();
	const cache = new Map<number, SessionsLookRow>();
	const at = (index: number): SessionsLookRow => {
		let row = cache.get(index);
		if (!row) {
			row = term.describe(sessions[index]!);
			cache.set(index, row);
		}
		return row;
	};
	const rowHeight = (i: number): number => {
		const row = at(i);
		const main = 1 + Number(showDetails && Boolean(row.detail));
		const groups = contextGroups(row);
		const kept = i === selectedIndex ? groups.slice(groups.length - keptGroups(groups, budget - main)) : groups;
		return main + kept.reduce((sum, size) => sum + size, 0);
	};
	const candidateStart = width >= 1 ? peekPickerScrollPin(pin, selectedId, sessions.length, query, key) : undefined;
	let start: number;
	let end: number;
	if (candidateStart !== undefined) {
		start = Math.max(0, Math.min(candidateStart, Math.max(0, sessions.length - 1)));
		end = start;
		let used = 0;
		while (end < sessions.length) {
			const next = rowHeight(end);
			if (used > 0 && used + next > budget) break;
			used += next;
			end++;
		}
		// Only backfill once the pinned window has reached the end of the list; otherwise
		// advancing past a shorter row onto taller rows would pull `start` back to the prior row.
		if (end === sessions.length) {
			while (start > 0 && used + rowHeight(start - 1) <= budget) {
				used += rowHeight(start - 1);
				start--;
			}
		}
	} else {
		({ start, end } = sessionWindow(
			sessions.length,
			selectedIndex,
			budget,
			last?.key === key ? last.start : undefined,
			rowHeight,
		));
	}
	const overflow = (start > 0 || end < sessions.length) && width >= 1;
	const pinnedStart = resolvePickerScrollPin(node, pin, selectedId, sessions.length, overflow, query, key);
	if (last?.start !== start || last.key !== key) {
		state.set({ start, key });
	}
	const rowWidth = Math.max(0, width - Number(overflow));
	const gutter = 2;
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
	// An unfolded family wider than half the row shows the lanes around the selected row's node, those off either
	// side behind a `…` column.
	let lanes = 0;
	for (let i = start; i < end; i++) {
		const row = at(i);
		for (const shape of [row.shape, ...(row.splits ?? []).map(split => split.shape)])
			if (shape) lanes = Math.max(lanes, shape.cells.length, shape.below.length);
	}
	const lanesWindow = termLaneWindow(
		lanes,
		lanes > 0 ? Math.max(0, at(selectedIndex).shape?.cells.indexOf("node") ?? 0) : 0,
		rowWidth - gutter - 4 - Math.max(MIN_TITLE_BESIDE_MODEL, Math.floor(rowWidth / 2)),
	);
	for (let i = start; i < end; i++) {
		const row = at(i);
		// The family heading and the splits the row leads out of, drawn above it, one group each.
		const context: string[][] = [];
		if (row.heading) {
			const heading = row.heading;
			const group = [`  ${theme.style("strong", truncate(heading.title, rowWidth - gutter))}`];
			if (showDetails) group.push(`  ${dim(truncate(heading.detail, rowWidth - gutter))}`);
			context.push(group);
		}
		// A family's tree sits indented under its heading.
		const indent = row.shape ? "  " : "";
		for (const split of row.splits ?? []) {
			const guide = graphRow(theme, split.shape.cells, false, true, lanesWindow);
			const group = [`    ${guide}${truncate(split.label, rowWidth - 4 - visibleWidth(guide))}`];
			if (showDetails && split.detail) {
				const below = laneGuide(theme, split.shape, lanesWindow);
				group.push(`    ${below}${dim(truncate(split.detail, rowWidth - 4 - visibleWidth(below)))}`);
			}
			context.push(group);
		}
		const own = 1 + Number(showDetails && Boolean(row.detail));
		const kept =
			i === selectedIndex
				? keptGroups(
						context.map(group => group.length),
						budget - own,
					)
				: context.length;
		for (const line of context.slice(context.length - kept).flat()) {
			rows.push(line);
			ids.push(row.id);
		}
		const lead = `${i === selectedIndex ? theme.style("accent", `${theme.symbols.symbol("nav.cursor")} `) : "  "}${indent}`;
		const pin = row.pinned ? `${theme.style("accent", theme.symbols.symbol("icon.pin"))} ` : "";
		let badges = row.current ? ` ${theme.style("accent", "current")}` : "";
		if (row.fork) badges += ` ${dim(`${theme.symbols.icon("branch")} ${row.fork.toLowerCase()}`)}`;
		const guide = row.shape ? graphRow(theme, row.shape.cells, row.current, false, lanesWindow) : "";
		const detailGuide = row.shape ? laneGuide(theme, row.shape, lanesWindow) : "";
		const status = row.status ? STATUS[row.status] : undefined;
		if (status) badges += ` ${theme.style(status[0], `${theme.symbols.symbol(status[1])} ${status[2]}`)}`;
		const metadata = row.size ? `${row.age}  ${row.size}` : row.age;
		// The model joins the trailing metadata only with what the title can spare beyond a
		// readable minimum; it truncates on its own. 3 = the space before the trail and the model's separator.
		const modelRoom =
			rowWidth -
			gutter -
			visibleWidth(pin) -
			visibleWidth(badges) -
			MIN_TITLE_BESIDE_MODEL -
			visibleWidth(metadata) -
			3;
		const model = row.model && modelRoom > 3 ? `  ${truncate(row.model, modelRoom)}` : "";
		const trail = visibleWidth(metadata) + gutter + 8 <= rowWidth ? `${metadata}${model}` : row.size || row.age;
		const withFacts = visibleWidth(trail) + gutter + 4 <= rowWidth;
		const mainWidth = rowWidth - (withFacts ? visibleWidth(trail) + 1 : 0);
		const titleWidth = Math.max(
			4,
			mainWidth - gutter - indent.length - visibleWidth(guide) - visibleWidth(pin) - visibleWidth(badges),
		);
		const title = theme.style("strong", mark(row.title, titleWidth, tokenHits(row.title, term.tokens)));
		const main = `${lead}${guide}${pin}${title}${badges}`;
		const hovered = i !== selectedIndex && hover === row.id;
		const mainLine = withFacts ? `${truncate(main, mainWidth, "", true)} ${dim(trail)}` : truncate(main, rowWidth);
		rows.push(hovered ? theme.bg("selectedBg", padTo(mainLine, rowWidth)) : mainLine);
		ids.push(row.id);
		if (showDetails && row.detail) {
			const detailLine = `  ${indent}${detailGuide}${dim(mark(row.detail, rowWidth - gutter - indent.length - visibleWidth(detailGuide), row.detailHits))}`;
			rows.push(hovered ? theme.bg("selectedBg", padTo(detailLine, rowWidth)) : detailLine);
			ids.push(row.id);
		}
	}
	if (!overflow) {
		return { rows, ids, overflow: false, start, end, rowWidth, pinned: false, context: key };
	}
	const bar = scrollColumn(theme, rows.length, sessions.length, start, end);
	return {
		rows: rows.map((row, index) => `${padTo(row, rowWidth)}${bar[index]}`),
		ids,
		overflow: true,
		start,
		end,
		rowWidth,
		pinned: pinnedStart !== undefined && pin?.following !== true,
		context: key,
	};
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
	query: string | null | undefined,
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
	let scrollbarMeta: PickerScrollbarMeta | undefined;
	const retirePin = (): void => {
		const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null)();
		resolvePickerScrollPin(node, pin, selected, 0, false, query);
	};
	if (term.confirm) {
		retirePin();
		body.push(...confirmRows(cx, inner, term.confirm));
	} else if (term.rename) {
		retirePin();
		body.push(...renameRows(cx, inner, term.rename));
	} else {
		body.push(caretField(theme, "> ", term.field.text, term.field.cursor, inner), "");
		if (term.sessions.length === 0) {
			retirePin();
			body.push(truncate(theme.style("muted", term.empty), inner));
		} else {
			const height = term.fill ?? cx.height;
			const budget =
				height === undefined ? term.budget : Math.min(term.budget, height - footer.length - 2 - body.length);
			if (budget <= 0) retirePin();
			const list =
				budget > 0
					? listRows(node, term, selected, query, cx, inner, budget)
					: {
							rows: [],
							ids: [],
							overflow: false,
							start: 0,
							end: 0,
							rowWidth: inner,
							pinned: false,
							context: "",
						};
			const listTop = body.length + 1;
			list.rows.forEach((row, index) => {
				const item = list.ids[index];
				if (item !== undefined && list.rowWidth > 0)
					hits.push({ row: body.length + 1, col: 2, width: list.rowWidth, height: 1, node, item });
				body.push(row);
			});
			const maxRowsAfterFill = term.fill !== undefined ? Math.max(0, term.fill - footer.length - 2) : body.length;
			const barHeight = Math.max(0, Math.min(list.rows.length, maxRowsAfterFill + 1 - listTop));
			if (list.overflow && barHeight > 0) {
				hits.push({
					row: listTop,
					col: 2 + list.rowWidth,
					width: 1,
					height: barHeight,
					node,
					item: PICKER_SCROLLBAR_HIT,
				});
				scrollbarMeta = {
					total: term.sessions.length,
					start: list.start,
					visible: Math.max(1, list.end - list.start),
					height: barHeight,
					selected,
					query,
					pinned: list.pinned,
					context: list.context,
				};
			}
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
	const maxHitRow = body.length + 1;
	const clippedHits: Hit[] = [];
	for (const hit of hits) {
		if (hit.row >= maxHitRow) continue;
		const height = Math.min(hit.height, maxHitRow - hit.row);
		if (height > 0) clippedHits.push(height === hit.height ? hit : { ...hit, height });
	}
	return {
		rows,
		hits: withPickerScrollbar(node, [sheetHit(node, width, rows.length), ...clippedHits], scrollbarMeta),
	};
}

function paintSessions(node: UiNode, cx: PaintContext): Block {
	const props = node.props() as TspPickerProps & { term?: SessionsLookTerm };
	if (!props.term || cx.width < 6) {
		const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null)();
		resolvePickerScrollPin(node, pin, props.selected, 0, false, props.query);
		return { rows: [] };
	}
	return paintFrame(node, cx, props.term, props.selected, props.query);
}

definePickerLook("omp.sessions", paintSessions);

/** The sheet while a session is renamed (the picker gives way to the session card holding the form). */
function paintRename(node: UiNode, cx: PaintContext): Block {
	const term = (node.props() as { term?: SessionsLookTerm }).term;
	if (!term || cx.width < 6) return { rows: [] };
	return paintFrame(node, cx, term, undefined, undefined);
}

defineRolePainter("card", "omp.overlay.sessions", paintRename);
