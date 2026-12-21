/**
 * The hook selector's terminal look: a framed panel with the heading (and
 * the countdown's seconds), detail lines, the slider track, the options
 * (markers, inline markdown, descriptions; the cursor option on the
 * selection band), a search/count line once the list scrolls or filters,
 * and the key hints. Drawn for the `picker` sheet (`term.look = "omp.hook"`)
 * and for the card variants (roles `omp.overlay.hook-select` and
 * `omp.overlay.hook-confirm`, whose options the terminal lists all the same).
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, type Block, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import {
	boxBottom,
	boxRow,
	boxTop,
	definePickerLook,
	pickerEntries,
	type PickerTerm,
	sheetHit,
} from "@oh-my-pi/pi-tui/term/painters/picker";
import { padTo, replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { findNode } from "../../node-tree";
import { bindingGlyph, hoverRow, roleOf, selectNavGlyphs } from "../panels/common";
import { hangingWrap } from "../tools/frame";
import { caretField, inlineMarkdown } from "./common";

/** One visible option. */
export interface HookLookOption {
	readonly label: string;
	readonly description?: string;
	readonly disabled: boolean;
	readonly marker?: { readonly kind: "radio" | "checkbox"; readonly checked: boolean };
	/** Glyph before the label, in a two-cell slot. */
	readonly icon?: string;
	/** A typed answer in the option's place (its `label` unused): the caret shows while it is the cursor option. */
	readonly field?: HookLookField;
}

/** An option's text field: what is typed, else the placeholder in italics; `error` replaces the description. */
export interface HookLookField {
	readonly text: string;
	readonly cursor: number;
	readonly placeholder: string;
	readonly error?: string;
}

/** The look's term facts (on the picker or the card). */
export type HookLookTerm = PickerTerm & {
	readonly look: "omp.hook";
	/** The heading (first title line, with the countdown's seconds). */
	readonly title: string;
	readonly details: readonly string[];
	readonly detailWindow?: (width: number, budget: number) => { rows: string[]; page: number; lastPage: number };
	readonly slider?: {
		readonly caption?: string;
		readonly segments: readonly { readonly label: string; readonly detail?: string }[];
		readonly index: number;
	};
	readonly outline: boolean;
	/** The options shown, filtered, in order. */
	readonly options: readonly HookLookOption[];
	/** The cursor's position in `options`. */
	readonly cursor: number;
	/** Options before filtering. */
	readonly total: number;
	readonly maxVisible: number;
	readonly searchable: boolean;
	readonly query: { readonly text: string; readonly cursor: number };
	readonly help?: string;
	/** The search hint while nothing is typed (default "Type to search"); its row then always shows. */
	readonly placeholder?: string;
	/** Shown in place of an empty list (default "No matching options"). */
	readonly empty?: string;
	/** A line under the list: a fetch in flight (`dim`) or one that failed (`error`). */
	readonly status?: { readonly text: string; readonly tone: "dim" | "error" };
};

/** Segment colors by position (the status line's chip palette). */
const SEGMENT_COLORS = ["accent", "success", "warning", "error", "mdCode", "mdLink"];
/** Label color on a filled chip. */
const CHIP_TEXT = "\x1b[38;2;0;0;0m";

/** `text` on a background of foreground color `color` (theme backgrounds are their own keys). */
function fillWith(theme: Theme, color: string, text: string): string {
	const probe = theme.style(color, "\u0000");
	const open = probe.slice(0, probe.indexOf("\u0000")).replace("\x1b[38;", "\x1b[48;");
	return open.startsWith("\x1b[48;") ? `${open}${text}\x1b[49m` : theme.style("inverse", text);
}

function sliderRows(theme: Theme, slider: NonNullable<HookLookTerm["slider"]>, width: number): string[] {
	const { segments, index } = slider;
	const symbols = theme.symbols;
	const leftCap = symbols.symbol("sep.powerlineRight");
	const rightCap = symbols.symbol("sep.powerlineLeft");
	const separator = ` ${theme.style("statusLineSep", symbols.symbol("sep.powerlineThin"))} `;
	let track = "";
	segments.forEach((segment, i) => {
		if (i > 0) track += i === index || i - 1 === index ? "  " : separator;
		const color = SEGMENT_COLORS[i % SEGMENT_COLORS.length]!;
		track +=
			i === index
				? `${theme.style(color, leftCap)}${fillWith(theme, color, `${CHIP_TEXT}${theme.style("strong", ` ${segment.label} `)}`)}${theme.style(color, rightCap)}`
				: theme.style(color, segment.label);
	});
	const left = theme.style(index > 0 ? "accent" : "dim", "◂");
	const right = theme.style(index < segments.length - 1 ? "accent" : "dim", "▸");
	const caption = slider.caption ? `${theme.style("dim", slider.caption)}  ` : "";
	const rows = wrap(`${caption}${left}  ${track}  ${right}`, width);
	const detail = segments[index]?.detail;
	if (detail) rows.push(...hangingWrap(`  ${theme.style("dim", "↳")} `, "    ", theme.style("muted", detail), width));
	return rows;
}

/** The rendered rows of one option (label, then its description), hung under their prefixes within the list's padding. */
function optionLines(
	theme: Theme,
	option: HookLookOption,
	selected: boolean,
	descRows: number | "full",
	width: number,
): string[] {
	const textColor = option.disabled ? "dim" : selected ? "accent" : "text";
	let prefix: string;
	if (option.marker?.kind === "radio") {
		const color = option.disabled ? "dim" : selected ? "accent" : "dim";
		const marker = theme.symbols.symbol(selected ? "radio.selected" : "radio.unselected");
		prefix = theme.style(color, `${marker} `);
	} else if (option.marker?.kind === "checkbox") {
		const color = option.disabled ? "dim" : selected ? "accent" : option.marker.checked ? "success" : "dim";
		const marker = theme.symbols.symbol(option.marker.checked ? "checkbox.checked" : "checkbox.unchecked");
		prefix = theme.style(color, `${marker} `);
	} else if (selected) {
		prefix = theme.style(option.disabled ? "dim" : "accent", `${theme.symbols.symbol("nav.cursor")} `);
	} else {
		prefix = "  ";
	}
	if (option.icon)
		prefix += theme.style(option.disabled ? "dim" : selected ? "accent" : "muted", `${padTo(option.icon, 2)} `);
	// Wrapped label rows and the description hang under the label.
	const hang = " ".repeat(option.icon ? visibleWidth(prefix) : 2);
	const inner = Math.max(1, width - 2);
	const field = option.field;
	const label = field
		? fieldLabel(theme, field, selected, Math.max(1, inner - visibleWidth(prefix)))
		: replaceTabs(inlineMarkdown(theme, option.label, textColor));
	const lines = hangingWrap(prefix, hang, label, inner);
	const indent = option.icon ? hang : "    ";
	if (field?.error) lines.push(...hangingWrap(indent, indent, theme.style("error", replaceTabs(field.error)), inner));
	else if (option.description && descRows !== 0) {
		const color = option.disabled ? "dim" : "muted";
		const description = inlineMarkdown(theme, option.description, color);
		if (descRows === "full") lines.push(...hangingWrap(indent, indent, replaceTabs(description), inner));
		else {
			const body = Math.max(1, width - 2 - indent.length);
			const wrapped = wrap(description, body);
			const kept = wrapped.slice(0, descRows);
			if (wrapped.length > descRows && descRows > 0)
				kept[descRows - 1] = truncate(wrapped.slice(descRows - 1).join(" "), body, theme.symbols.ellipsis);
			for (const row of kept) lines.push(`${indent}${row}`);
		}
	}
	return lines;
}

/** A field option's text in `width` cells: the caret while it is the cursor option, the placeholder in dim italics while empty. */
function fieldLabel(theme: Theme, field: HookLookField, selected: boolean, width: number): string {
	const text = replaceTabs(field.text);
	if (text)
		return selected
			? caretField(theme, "", text, field.cursor, width)
			: truncate(text, width, theme.symbols.ellipsis);
	const placeholder = truncate(replaceTabs(field.placeholder), width, theme.symbols.ellipsis);
	if (!selected) return theme.style("dim em", placeholder);
	const first = placeholder.slice(0, 1) || " ";
	return `${theme.style("inverse", first)}${theme.style("dim em", placeholder.slice(first.length))}`;
}

/** Rows a line takes in the list (wrapped inside the list's padding, or the outline keeping indents). */
function lineRows(line: string, width: number, outline: boolean): string[] {
	const normalized = replaceTabs(line);
	const inner = Math.max(1, width - 2);
	if (!outline) return wrap(normalized, inner).length > 0 ? wrap(normalized, inner) : [""];
	const indent = normalized.match(/^ */)![0].slice(0, Math.max(0, inner - 1));
	const body = normalized.slice(normalized.match(/^ */)![0].length);
	const wrapped = wrap(body, Math.max(1, inner - indent.length));
	return (wrapped.length > 0 ? wrapped : [""]).map(row => `${indent}${row}`);
}

/** A centered window of rows around `selected` within `budget` rows. */
function menuWindow(counts: readonly number[], selected: number, budget: number): { start: number; end: number } {
	if (counts.length === 0) return { start: 0, end: 0 };
	const at = Math.max(0, Math.min(selected, counts.length - 1));
	const own = counts[at] ?? 0;
	const before = Math.floor(Math.max(0, budget - Math.min(own, budget)) / 2);
	let start = at;
	let rows = 0;
	while (start > 0 && rows + (counts[start - 1] ?? 0) <= before) rows += counts[--start] ?? 0;
	let used = rows + own;
	let end = at + 1;
	while (end < counts.length && used + (counts[end] ?? 0) <= budget) used += counts[end++] ?? 0;
	while (start > 0 && used + (counts[start - 1] ?? 0) <= budget) used += counts[--start] ?? 0;
	return { start, end };
}

function listRows(
	theme: Theme,
	term: HookLookTerm,
	width: number,
): { text: string; highlight: boolean; optionIndex?: number }[] {
	const rows: { text: string; highlight: boolean; optionIndex?: number }[] = [];
	const options = term.options;
	const count = (option: HookLookOption, selected: boolean, mode: number | "full"): number =>
		optionLines(theme, option, selected, mode, width).reduce(
			(sum, line) => sum + lineRows(line, width, term.outline).length,
			0,
		);
	const fullRows = options.reduce((sum, option) => sum + count(option, false, "full"), 0);
	// Compact (labels only, the cursor option's description in the rows left) once everything no longer fits.
	const compact = fullRows > term.maxVisible;
	const counts = options.map((option, i) => count(option, i === term.cursor, compact ? 0 : "full"));
	const { start, end } = menuWindow(counts, term.cursor, term.maxVisible);
	let descRows = 0;
	if (compact) {
		let labelRows = 0;
		for (let i = start; i < end; i++) labelRows += count(options[i]!, i === term.cursor, 0);
		descRows = Math.max(0, term.maxVisible - labelRows - 1);
	}
	for (let i = start; i < end; i++) {
		const option = options[i]!;
		const selected = i === term.cursor;
		const mode = compact ? (selected ? descRows : 0) : "full";
		for (const text of optionLines(theme, option, selected, mode, width))
			rows.push({ text, highlight: selected && !option.disabled, optionIndex: i });
	}
	if (options.length === 0 && !term.status)
		rows.push({ text: theme.style("dim", `  ${term.empty ?? "No matching options"}`), highlight: false });
	if (term.status) rows.push({ text: theme.style(term.status.tone, `  ${term.status.text}`), highlight: false });
	const searching = term.query.text.length > 0;
	if (start > 0 || end < options.length || compact || searching || term.placeholder !== undefined) {
		const shown = options.length === 0 ? 0 : term.cursor + 1;
		const total =
			term.query.text.trim() && options.length !== term.total
				? `${shown}/${options.length} of ${term.total}`
				: `${shown}/${options.length}`;
		rows.push({
			text: term.query.text.trim()
				? `${theme.style("dim", `  (${total})  Search: `)}${caretField(theme, "", term.query.text, term.query.cursor, visibleWidth(term.query.text) + 1)}`
				: theme.style("dim", `  (${total})  ${term.placeholder ?? "Type to search"}`),
			highlight: false,
		});
	}
	return rows;
}

interface HookPanelLayout {
	readonly rows: string[];
	readonly optionRanges: { index: number; start: number; end: number }[];
	readonly hitCol: number;
	readonly hitWidth: number;
}

function paintHookLayout(
	theme: Theme,
	width: number,
	term: HookLookTerm,
	height?: number,
	hoveredIndex?: number,
): HookPanelLayout {
	const inner = Math.max(1, width - 4);
	const body: string[] = [""];
	if (term.slider) body.push(...sliderRows(theme, term.slider, inner), "");
	const rows = listRows(theme, term, inner);
	const band = (text: string, highlight: boolean): string => (highlight ? theme.style("selectedBg", text) : text);
	const optionRanges: { index: number; start: number; end: number }[] = [];
	const trackOption = (optionIndex: number | undefined, bodyRow: number): void => {
		if (optionIndex === undefined) return;
		const last = optionRanges.at(-1);
		if (last && last.index === optionIndex && last.end === bodyRow) last.end = bodyRow + 1;
		else optionRanges.push({ index: optionIndex, start: bodyRow, end: bodyRow + 1 });
	};
	if (term.outline) {
		const rule = theme.style("border", theme.symbols.box.horizontal.repeat(inner));
		const v = theme.style("border", theme.symbols.box.vertical);
		const innerWidth = Math.max(1, inner - 2);
		body.push(rule);
		for (const row of rows) {
			const hovered = hoveredIndex !== undefined && row.optionIndex === hoveredIndex;
			for (const line of lineRows(row.text, inner, true)) {
				trackOption(row.optionIndex, body.length);
				const cell =
					hovered && !row.highlight
						? hoverRow(theme, line, innerWidth)
						: band(padTo(line, innerWidth), row.highlight);
				body.push(`${v}${cell}${v}`);
			}
		}
		body.push(rule);
	} else {
		for (const row of rows) {
			const hovered = hoveredIndex !== undefined && row.optionIndex === hoveredIndex;
			for (const line of lineRows(row.text, inner, false)) {
				trackOption(row.optionIndex, body.length);
				const padded = ` ${padTo(line, inner - 2)} `;
				body.push(
					hovered && !row.highlight
						? hoverRow(theme, ` ${line}`, inner)
						: row.highlight
							? band(padded, true)
							: ` ${line}`,
				);
			}
		}
	}
	body.push("");
	const help =
		term.help ??
		`${selectNavGlyphs()} navigate  ${bindingGlyph("tui.select.confirm", "enter")} select  ${bindingGlyph("tui.select.cancel", "escape")} cancel`;
	body.push(...wrap(theme.style("dim", help), inner), "");
	const details: string[] = [];
	if (term.detailWindow) {
		// The decision rows and hints stay pinned. The controller's maxVisible
		// already budgets for the dock; share it between the choices and the plan.
		const available = Math.min(term.maxVisible - rows.length, (height ?? Infinity) - body.length - 3);
		const { rows: visible, page, lastPage } = term.detailWindow(inner, Math.max(2, available));
		for (const row of visible) details.push(theme.style("accent", row));
		if (lastPage > 0) {
			const keys = `${bindingGlyph("tui.select.pageUp", "pageUp")}/${bindingGlyph("tui.select.pageDown", "pageDown")}`;
			details.push(theme.style("dim", truncate(`${keys} scroll · ${page + 1}/${lastPage + 1}`, inner)));
		}
	} else {
		for (const line of term.details) details.push(...wrap(theme.style("accent", line), inner));
	}
	body.splice(1, 0, ...details, "");
	const shift = details.length + 2;
	for (const range of optionRanges) {
		range.start += shift;
		range.end += shift;
	}
	return {
		rows: [boxTop(theme, width, term.title), ...body.map(row => boxRow(theme, width, row)), boxBottom(theme, width)],
		optionRanges,
		hitCol: term.outline ? 3 : 2,
		hitWidth: term.outline ? Math.max(1, inner - 2) : inner,
	};
}

/** The panel at `width`. */
export function paintHookPanel(theme: Theme, width: number, term: HookLookTerm, height?: number): string[] {
	return paintHookLayout(theme, width, term, height).rows;
}

function paintHook(node: UiNode, cx: PaintContext): Block {
	const term = (node.props() as { term?: HookLookTerm }).term;
	if (!term || cx.width < 4) return { rows: [] };
	let target: UiNode | undefined;
	let keys: readonly string[] | undefined;
	let isConfirm = false;
	if (node.kind === "picker") {
		target = node;
		keys = pickerEntries(node.props() as TspPickerProps)
			.filter(entry => entry.kind === "item")
			.map(entry => entry.item.id);
	} else {
		const listNode = findNode(node, child => child.kind === "list");
		if (listNode) {
			const items = listNode
				.children()
				.filter(child => child.kind === "item")
				.map(child => child.key());
			if (items.length === term.options.length && items.every((key): key is string => key !== undefined)) {
				target = listNode;
				keys = items;
			}
		} else if (roleOf(node) === "omp.overlay.hook-confirm") {
			target = node;
			isConfirm = true;
			keys = term.options.map((_, i) => String(i));
		}
	}
	const hoveredItem = target ? cx.hovered(target)?.item : undefined;
	const hoveredIndex = hoveredItem !== undefined && keys ? keys.indexOf(hoveredItem) : -1;
	const layout = paintHookLayout(cx.theme, cx.width, term, cx.height, hoveredIndex >= 0 ? hoveredIndex : undefined);
	const hits: Hit[] = [];
	if (node.kind === "picker") hits.push(sheetHit(node, cx.width, layout.rows.length));
	if (target && keys) {
		for (const range of layout.optionRanges) {
			const key = keys[range.index];
			if (key === undefined) continue;
			if (isConfirm) {
				if (term.options[range.index]?.disabled) continue;
				hits.push({
					row: range.start,
					col: layout.hitCol,
					width: layout.hitWidth,
					height: range.end - range.start,
					node: target,
					item: key,
					act: `pick:${key}`,
				});
			} else {
				hits.push({
					row: range.start,
					col: layout.hitCol,
					width: layout.hitWidth,
					height: range.end - range.start,
					node: target,
					item: key,
				});
			}
		}
	}
	return {
		rows: layout.rows,
		...(hits.length > 0 ? { hits } : {}),
		fittable: term.detailWindow !== undefined,
		pointer: "own",
	};
}

definePickerLook("omp.hook", paintHook);
defineRolePainter("col", "omp.overlay.hook-select", paintHook);
defineRolePainter("col", "omp.overlay.hook-confirm", paintHook);
