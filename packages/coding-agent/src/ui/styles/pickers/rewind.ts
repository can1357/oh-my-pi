/**
 * Rewind's terminal look (the `omp.rewind.bar` row): the transcript
 * selectors' screen (`./transcript-view`) headed `↶ Rewind · pick the point
 * to continue from`, the outlined turn boxed in the accent, then the counter
 * and key hints (after the filter field while filtering).
 *
 * A turn with sibling branches splits the rest of the branch into columns,
 * one per branch (the current path first) under a `⑂ n/m · label` head; the
 * column ←/→ moved into has the accent head.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { expandKeyLabel, keyLabel } from "../../keys/hints";
import { bindingGlyph, selectNavGlyphs, termOf } from "../panels/common";
import { laneWindow } from "../../../modes/view-model/overlays/session-families";
import { caretField } from "./common";
import { type Lane, type LaneItem, laneRows, transcriptScreen } from "./transcript-view";

/** One branch of a fork, drawn as a column. */
export type RewindLookColumn = {
	/** What the head names the branch by (`current` for the current path). */
	readonly label: string;
	/** The column ←/→ moved into. */
	readonly active: boolean;
	readonly turns: readonly LaneItem[];
};

/** The look's term facts. */
export type RewindLookTerm = {
	/** Turns drawn across the whole width. */
	readonly turns: readonly LaneItem[];
	/** Branches diverging after `turns`, side by side; none when the outlined turn has no siblings. */
	readonly columns: readonly RewindLookColumn[];
	/** Shown instead of the turns (a filter matching nothing). */
	readonly empty?: string;
	readonly counter: { readonly t: string; readonly s: string };
	readonly filter?: { readonly text: string; readonly cursor: number };
	/** What ←/→ move between: user turns, or a fork's branches. */
	readonly sideLabel: string;
	/** Older turns are not drawn yet (`a` draws them). */
	readonly truncated: boolean;
	/** Screen rows when the layer allots no height. */
	readonly rows?: number;
};

/** Cells between branch columns. */
const COLUMN_GAP = 2;
/** Narrowest branch column. */
const MIN_COLUMN = 24;

/** Cells of the `…` column standing for branches left off one side. */
const ELIDED_COLUMN = 2;

/**
 * Branch columns in `width` cells: a head row per column, a blank row, then the columns side by side. More branches
 * than fit at {@link MIN_COLUMN} show those around the active one, the rest behind a `…` column on either side.
 */
function forkRows(cx: PaintContext, columns: readonly RewindLookColumn[], width: number): Lane {
	const theme = cx.theme;
	const count = columns.length;
	const fits = (room: number): number => Math.max(1, Math.floor((room + COLUMN_GAP) / (MIN_COLUMN + COLUMN_GAP)));
	const active = Math.max(
		0,
		columns.findIndex(branch => branch.active),
	);
	const window =
		fits(width - 1) >= count
			? { start: 0, end: count }
			: laneWindow(count, active, fits(width - 1 - 2 * ELIDED_COLUMN));
	const shown = columns.slice(window.start, window.end);
	const before = window.start > 0;
	const after = window.end < count;
	const room = width - 1 - (before ? ELIDED_COLUMN : 0) - (after ? ELIDED_COLUMN : 0);
	const column = Math.max(MIN_COLUMN, Math.floor((room - COLUMN_GAP * (shown.length - 1)) / shown.length));
	const gap = " ".repeat(COLUMN_GAP);
	const elided = theme.style("dim", theme.symbols.ellipsis);
	const join = (cells: readonly string[], head = false): string =>
		`${before ? (head ? `${elided} ` : "  ") : ""}${cells.map(cell => truncate(cell, column, "", true)).join(gap)}${after && head ? ` ${elided}` : ""}`;
	const heads = shown.map(
		(branch, index) =>
			` ${theme.style(branch.active ? "accent" : "dim", `${theme.symbols.icon("branch")} ${window.start + index + 1}/${count}${theme.symbols.symbol("sep.dot")}${branch.label}`)}`,
	);
	const rows = [join(heads, true), join(shown.map(() => ""))];
	const lanes = shown.map(branch => laneRows(cx, branch.turns, column, "accent"));
	const height = Math.max(0, ...lanes.map(lane => lane.rows.length));
	for (let row = 0; row < height; row++) rows.push(join(lanes.map(lane => lane.rows[row] ?? "")));
	const outline = lanes[shown.findIndex(branch => branch.active)]?.outline;
	return { rows, outline: outline && [outline[0] + 2, outline[1] + 2] };
}

function paintRewind(node: UiNode, cx: PaintContext): Block {
	const term = termOf<RewindLookTerm>(node);
	const theme = cx.theme;
	const width = cx.width;
	if (!term.turns || !term.columns || !term.counter || !term.sideLabel || width < 8) return { rows: [] };
	const counter = theme.style(term.counter.s, term.counter.t);
	const steps = `${selectNavGlyphs(theme)} step  ${keyLabel(theme, "left")}/${keyLabel(theme, "right")} ${term.sideLabel}`;
	const rewind = `${keyLabel(theme, "enter")} rewind`;
	const cancel = bindingGlyph("tui.select.cancel", "escape", theme);
	const earlier = term.truncated ? `  ${keyLabel(theme, "a")} earlier turns` : "";
	const hints = term.filter
		? `${steps}  ${rewind}  ${cancel} show all`
		: `${steps}  ${keyLabel(theme, "f")} filter  ${rewind}${earlier}  ${expandKeyLabel(theme)} expand  ${cancel} cancel`;
	const status = `${counter}  ${theme.style("dim", hints)}`;
	const footer = term.filter
		? `${caretField(theme, ` ${theme.style("accent", "filter:")} `, term.filter.text, term.filter.cursor, width)}  ${status}`
		: ` ${status}`;

	let body: Lane;
	if (term.empty !== undefined) body = { rows: [theme.style("muted", `  ${term.empty}`)] };
	else {
		const lane = laneRows(cx, term.turns, width - 1, "accent");
		const fork = term.columns.length > 0 ? forkRows(cx, term.columns, width - 1) : undefined;
		const offset = lane.rows.length;
		body = {
			rows: fork ? [...lane.rows, ...fork.rows] : lane.rows,
			outline: lane.outline ?? (fork?.outline && [fork.outline[0] + offset, fork.outline[1] + offset]),
		};
	}
	const head = ` ${theme.symbols.icon("rewind")} ${theme.style("strong", "Rewind")}${theme.symbols.symbol("sep.dot")}${theme.style("dim", "pick the point to continue from")}`;
	return transcriptScreen(node, cx, { head, body, footer, rows: term.rows });
}

defineRolePainter("row", "omp.rewind.bar", paintRewind);
