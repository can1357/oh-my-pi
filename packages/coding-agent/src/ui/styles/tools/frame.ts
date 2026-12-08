/**
 * Shared pieces of the `omp.tool.*` terminal looks: the rounded frame with a
 * head in its top edge, labelled section dividers and a footer in its bottom
 * edge; status glyphs (spinner while running); the expand hints collapsed
 * bodies end with; the bounds of JSON bodies.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { PaintContext, ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import type { JsonLimits } from "@oh-my-pi/pi-tui/term/painters/json";
import { spinnerIndex } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { padTo, replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { expandKeyLabel } from "../../keys/hints";
import { type ToolProps, toolProps } from "./look";

/** The run of rule glyphs before a head, a section label or a footer. */
const LEAD = 3;

/** Cells a framed row gives its content (`│ ` … ` │`). */
export function frameInner(width: number): number {
	return Math.max(0, width - 4);
}

/** One part of a frame: a divider (with `label`, or plain when `separator`) above its lines. */
export interface FrameSection {
	readonly label?: string;
	/** Draw a plain divider above an unlabelled section (never above the first). */
	readonly separator?: boolean;
	readonly lines: readonly string[];
	/** A tag per line (in step with `lines`): the rows it draws carry it (see {@link frameRows}). */
	readonly tags?: readonly (string | undefined)[];
}

/** What a frame draws (all styled strings). */
export interface FrameSpec {
	/** Text in the top edge. */
	readonly head?: string;
	readonly sections: readonly FrameSection[];
	/** Text in the bottom edge (wrapped above it when it does not fit). */
	readonly foot?: string;
	/** Border color key (default `dim`). */
	readonly border?: string;
	/** Background key filling every row. */
	readonly bg?: string;
	/** The tag whose rows draw on the hover band (`selectedBg`) instead of `bg`. */
	readonly band?: string;
}

/** Visible cells before the head label on a frame's top edge (`╭─── `). */
export function edgeLeadWidth(theme: Theme): number {
	const box = theme.symbols.box;
	return visibleWidth(`${box.topLeft}${box.horizontal.repeat(LEAD)} `);
}

/** Visible cells of a frame's top-edge lead plus its leading status glyph (`╭─── ✔ `). */
export function edgePrefixWidth(theme: Theme, glyph: string): number {
	return edgeLeadWidth(theme) + visibleWidth(`${glyph} `);
}

/** Structural toggle targets for a framed tool card: header prefix, tagged hint rows, and collapsed bottom border. */
export function framedToolToggles(
	node: UiNode,
	rows: readonly string[],
	options: {
		readonly foldable: boolean;
		readonly expanded: boolean;
		readonly headWidth?: number;
		readonly rowTags?: readonly (string | undefined)[];
		readonly hintTag?: string;
	},
): ToggleTarget[] {
	if (!options.foldable || rows.length === 0) return [];
	const toggles: ToggleTarget[] = [
		{
			row: 0,
			height: 1,
			...(options.headWidth === undefined ? {} : { col: 0, width: options.headWidth }),
			node,
			collapsed: options.expanded,
		},
	];
	if (!options.expanded) {
		const hintTag = options.hintTag ?? "expand-hint";
		if (options.rowTags) {
			for (let r = 1; r < options.rowTags.length; r++) {
				if (options.rowTags[r] === hintTag) toggles.push({ row: r, height: 1, node, collapsed: false });
			}
		}
		if (rows.length > 1) toggles.push({ row: rows.length - 1, height: 1, node, collapsed: false });
	}
	return toggles;
}

/** An edge row: `left───` + ` text ` (cut to fit) + rule fill + `right`. */
export function edgeRow(
	theme: Theme,
	width: number,
	left: string,
	right: string,
	text: string | undefined,
	border = "dim",
): string {
	const line = theme.symbols.box.horizontal;
	const lead = `${left}${line.repeat(LEAD)}`;
	const leadWidth = visibleWidth(lead);
	const rightWidth = visibleWidth(right);
	if (!text) {
		return `${theme.fg(border, lead)}${theme.fg(border, line.repeat(Math.max(0, width - leadWidth - rightWidth)))}${theme.fg(border, right)}`;
	}
	const label = truncate(` ${text} `, Math.max(0, width - leadWidth - rightWidth));
	const fill = Math.max(0, width - leadWidth - visibleWidth(label) - rightWidth);
	return `${theme.fg(border, lead)}${label}${theme.fg(border, line.repeat(fill))}${theme.fg(border, right)}`;
}

/** A content row: `│ ` + row padded to the inner width + ` │`. */
export function frameRow(theme: Theme, width: number, row: string, border = "dim"): string {
	const v = theme.fg(border, theme.symbols.box.vertical);
	return `${v} ${padTo(row, frameInner(width))} ${v}`;
}

/** A row filled with a background that survives the row's own resets. */
function fillRow(theme: Theme, key: string | undefined, row: string, width: number): string {
	const padded = padTo(row, width);
	if (!key) return padded;
	const fill = (theme as { bgFill?: (color: string, text: string) => string }).bgFill;
	return fill ? fill.call(theme, key, padded) : theme.bg(key, padded);
}

/** The rows of a rounded frame: lines wrap at the inner width. */
export function frameRows(theme: Theme, width: number, spec: FrameSpec, rowTags?: (string | undefined)[]): string[] {
	const box = theme.symbols.box;
	const border = spec.border ?? "dim";
	const inner = frameInner(width);
	const rows = [edgeRow(theme, width, box.topLeft, box.topRight, spec.head, border)];
	// Each row's section-line tag (filled into `rowTags` when given).
	const tags: (string | undefined)[] = [undefined];
	let tag: string | undefined;
	const push = (row: string): void => {
		rows.push(row);
		tags.push(tag);
	};
	const content = (line: string): void => {
		const wrapped = wrap(line.trimEnd(), Math.max(1, inner));
		for (const part of wrapped.length > 0 ? wrapped : [""]) push(frameRow(theme, width, part, border));
	};
	spec.sections.forEach((section, index) => {
		tag = undefined;
		if (section.label) push(edgeRow(theme, width, box.teeRight, box.teeLeft, section.label, border));
		else if (section.separator && index > 0)
			push(edgeRow(theme, width, box.teeRight, box.teeLeft, undefined, border));
		section.lines.forEach((line, at) => {
			tag = section.tags?.[at];
			for (const part of line.split("\n")) content(part);
		});
		tag = undefined;
	});
	const foot = spec.foot;
	const footFits =
		foot === undefined ||
		visibleWidth(` ${foot} `) <= width - visibleWidth(`${box.bottomLeft}${box.horizontal.repeat(LEAD)}`) - 1;
	if (foot !== undefined && !footFits)
		for (const wrapped of wrap(foot, Math.max(1, inner))) push(frameRow(theme, width, wrapped, border));
	push(edgeRow(theme, width, box.bottomLeft, box.bottomRight, footFits ? foot : undefined, border));
	if (rowTags) rowTags.push(...tags);
	return rows.map((row, index) =>
		fillRow(
			theme,
			spec.band !== undefined && tags[index] === spec.band ? "selectedBg" : spec.bg,
			truncate(row, width, ""),
			width,
		),
	);
}

/** JSON body of a collapsed tool: one level of wide containers open, six rows. */
export const COLLAPSED_JSON: JsonLimits = { open: 1, rows: 6, scalar: 60 };
/** JSON body of an expanded tool, and a tool's args. */
export const EXPANDED_JSON: JsonLimits = { open: 5, rows: 200, scalar: 2000 };

/** The bracketed hint to expand tool output, dim. */
export function expandHint(theme: Theme): string {
	return theme.fg("dim", bracketed(theme, `${expandKeyLabel(theme)}: Expand`));
}

/** A hidden line count followed by the tool expansion hint, dim. */
export function moreLinesHint(theme: Theme, hidden: number): string {
	return `${theme.fg("dim", `… ${hidden} more lines `)}${expandHint(theme)}`;
}

/** A standalone failure with an error glyph and exactly one `Error:` prefix. */
export function standaloneErrorRows(cx: PaintContext, message: string): string[] {
	const theme = cx.theme;
	const cleaned =
		replaceTabs(sanitizeText(message))
			.trim()
			.replace(/^(?:Error:\s*)+/, "") || "Unknown error";
	return wrap(
		`${theme.fg("error", theme.symbols.symbol("status.error"))} ${theme.fg("error", `Error: ${cleaned}`)}`,
		cx.width,
	);
}

/** The status spinner frame at the terminal clock; still spinners draw the pending glyph. */
export function spinnerGlyph(cx: PaintContext): string {
	const theme = cx.theme;
	const frames = theme.symbols.spinnerFrames;
	if (cx.spinnerInterval === 0 || frames.length === 0)
		return theme.fg("muted", theme.symbols.symbol("status.pending"));
	return frames[spinnerIndex(cx, frames.length)]!;
}

/** Whether the tool is still working (its head animates). */
export function isActive(props: ToolProps): boolean {
	return props.status === "pending" || props.status === "running";
}

/** The head glyph of a tool: spinner while active, else a status glyph in its color. */
export function statusGlyph(node: UiNode, cx: PaintContext): string {
	const props = toolProps(node);
	const theme = cx.theme;
	if (isActive(props)) return spinnerGlyph(cx);
	if (props.tone === "info") return theme.fg("accent", theme.symbols.symbol("status.info"));
	switch (props.status) {
		case "error":
			return theme.fg("error", theme.symbols.symbol("status.error"));
		case "cancelled":
			return theme.fg("muted", theme.symbols.symbol("status.pending"));
		default:
			return theme.fg("success", theme.symbols.symbol("status.success"));
	}
}

/** Ms a running tool has been running at the terminal clock (its `age` when no start time is known). */
export function runningMs(props: ToolProps, cx: PaintContext): number {
	if (!isActive(props)) return props.took ?? 0;
	const startedAt = props.term?.startedAt;
	return startedAt === undefined ? (props.age ?? 0) : Math.max(0, cx.now() - startedAt);
}

/** A one-row status header: glyph, title, `: description`, `⟦badge⟧`, dim ` · `-joined meta. */
export interface StatusLine {
	readonly glyph?: string;
	readonly title: string;
	/** Title color (default `accent`). */
	readonly titleColor?: string;
	readonly description?: string;
	readonly badge?: { readonly label: string; readonly color: string };
	readonly meta?: readonly string[];
}

/** Newlines flattened so a header stays one row. */
function headerText(text: string): string {
	return text.replace(/\r\n?|\n/g, " ");
}

/** The styled status header row. */
export function statusLine(theme: Theme, line: StatusLine): string {
	const title = theme.fg(line.titleColor ?? "accent", headerText(line.title));
	let out = line.glyph ? `${line.glyph} ${title}` : title;
	if (line.description) out += `: ${theme.fg("muted", headerText(line.description))}`;
	if (line.badge) out += ` ${theme.fg(line.badge.color, bracketed(theme, headerText(line.badge.label)))}`;
	const meta = (line.meta ?? []).map(headerText).filter(part => part.trim().length > 0);
	if (meta.length > 0) out += ` ${theme.fg("dim", meta.join(theme.symbols.symbol("sep.dot")))}`;
	return out;
}

/** A status glyph by name, styled as tool headers draw it (`running` is the spinner). */
export function statusIcon(
	cx: PaintContext,
	icon: "success" | "error" | "warning" | "info" | "pending" | "running" | "aborted",
): string {
	const theme = cx.theme;
	const symbol = (key: string, color: string): string => theme.fg(color, theme.symbols.symbol(key));
	switch (icon) {
		case "success":
			return symbol("status.success", "success");
		case "error":
			return symbol("status.error", "error");
		case "warning":
			return symbol("status.warning", "warning");
		case "info":
			return symbol("status.info", "accent");
		case "pending":
			return symbol("status.pending", "muted");
		case "aborted":
			return symbol("status.aborted", "error");
		case "running":
			// A still spinner draws the running glyph.
			return cx.spinnerInterval === 0 ? symbol("status.running", "accent") : spinnerGlyph(cx);
	}
}

/**
 * A collapsed command preview: at most `max` rows, the end kept behind a dim
 * marker for how many rows were clipped and how to expand them.
 */
export function capLines(theme: Theme, lines: readonly string[], max: number): string[] {
	if (lines.length <= max) return [...lines];
	const visible = max <= 1 ? [] : lines.slice(lines.length - (max - 1));
	const hidden = lines.length - visible.length;
	const marker = theme.fg("dim", `… ${hidden} earlier ${hidden === 1 ? "line" : "lines"}`);
	return [`${marker} ${expandHint(theme)}`, ...visible];
}

/**
 * The tail of an output pane at `width`: lines wrapped, the last `limit`
 * rows kept below the hidden line count and the tool expansion hint, plus
 * whether an expand hint row leads the result.
 */
export function tailRowsWithHint(
	theme: Theme,
	lines: readonly string[],
	limit: number,
	width: number,
): { readonly rows: string[]; readonly hasHint: boolean } {
	limit = Math.max(0, limit);
	const columns = Math.max(1, width);
	const shown: string[] = [];
	let hidden = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!;
		const remaining = limit - shown.length;
		if (!remaining && visibleWidth(line) <= columns) {
			hidden++;
			continue;
		}

		const wrapped = wrap(line, columns);
		const first = Math.max(0, wrapped.length - remaining);
		hidden += first;
		for (let j = wrapped.length - 1; j >= first; j--) shown.push(wrapped[j]!);
	}
	if (hidden) {
		const marker = theme.fg(
			"dim",
			`… (${hidden} earlier lines, showing ${shown.length} of ${hidden + shown.length})`,
		);
		shown.push(`${marker} ${expandHint(theme)}`);
	}
	return { rows: shown.reverse(), hasHint: hidden > 0 };
}

/**
 * The tail of an output pane at `width`: lines wrapped, the last `limit`
 * rows kept below the hidden line count and the tool expansion hint.
 */
export function tailRows(theme: Theme, lines: readonly string[], limit: number, width: number): string[] {
	return tailRowsWithHint(theme, lines, limit, width).rows;
}

/** `⟦text⟧` with the theme's brackets. */
export function bracketed(theme: Theme, text: string): string {
	return `${theme.symbols.symbol("format.bracketLeft")}${text}${theme.symbols.symbol("format.bracketRight")}`;
}

/** Collapsed command/code previews show at most this many rows (the viewport tail window). */
export const PREVIEW_WINDOW_ROWS = 20;

/** `content` wrapped beside `prefix` (first row) and `continuation` (later rows). */
export function hangingWrap(prefix: string, continuation: string, content: string, width: number): string[] {
	const lead = Math.max(visibleWidth(prefix), visibleWidth(continuation));
	if (width <= lead) return wrap(prefix + content, width);
	return wrap(content, width - lead).map((row, index) => `${index === 0 ? prefix : continuation}${row}`);
}

/** `lines` capped at `limit` under a dim `… N more lines` row (indented). */
export function capMoreLines(theme: Theme, lines: readonly string[], limit: number, indent: string): string[] {
	if (lines.length <= limit) return [...lines];
	const hidden = lines.length - limit;
	return [
		...lines.slice(0, limit),
		`${indent}${theme.fg("dim", `… ${hidden} more ${hidden === 1 ? "line" : "lines"}`)}`,
	];
}

/** Background of a framed card's tint by outcome. */
export function outcomeBg(outcome: "pending" | "running" | "success" | "warning" | "error"): string {
	return outcome === "success" ? "toolSuccessBg" : outcome === "error" ? "toolErrorBg" : "toolPendingBg";
}
