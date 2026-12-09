/**
 * The hook selector's terminal look: a framed panel with the heading (and
 * the countdown's seconds), detail lines, the slider track, the options
 * (markers, inline markdown, descriptions; the cursor option on the
 * selection band), a search/count line once the list scrolls or filters,
 * and the key hints. Drawn for the `picker` sheet (`term.look = "omp.hook"`)
 * and for the card variant (role `omp.overlay.hook-select`).
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, type Block, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import {
	boxBottom,
	boxRow,
	boxTop,
	definePickerLook,
	pickerItems,
	type PickerTerm,
	sheetHit,
} from "@oh-my-pi/pi-tui/term/painters/picker";
import { defineRoleWidget, wheelStep } from "@oh-my-pi/pi-tui/term/widgets";
import { pickerWidget } from "@oh-my-pi/pi-tui/term/widgets/picker";
import { padTo, replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { findNode } from "../../node-tree";
import { fillRow } from "../messages/fill";
import { bindingGlyph, selectNavGlyphs } from "../panels/common";
import { hangingWrap } from "../tools/frame";
import { caretField, inlineMarkdown } from "./common";

/** One visible option. */
export interface HookLookOption {
	/** Stable item key (`String(originalIndex)`), used for mouse hit routing. */
	readonly id?: string;
	readonly label: string;
	readonly description?: string;
	readonly disabled: boolean;
	readonly marker?: { readonly kind: "radio" | "checkbox"; readonly checked: boolean };
}

/** The look's term facts (on the picker or the card). */
export type HookLookTerm = PickerTerm & {
	readonly look: "omp.hook";
	readonly role?: "omp.hook";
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
	/** Wheel step for card-mounted selectors (moves cursor without confirming). */
	readonly onWheel?: (delta: number) => void;
	/** Pointer selection of a slider segment index. */
	readonly onSliderSelect?: (index: number) => void;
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
	const label = inlineMarkdown(theme, option.label, textColor);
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
	const inner = Math.max(1, width - 2);
	const lines = hangingWrap(prefix, "  ", replaceTabs(label), inner);
	if (option.description && descRows !== 0) {
		const color = option.disabled ? "dim" : "muted";
		const description = inlineMarkdown(theme, option.description, color);
		if (descRows === "full") lines.push(...hangingWrap("    ", "    ", replaceTabs(description), inner));
		else {
			const body = Math.max(1, width - 2 - 4);
			const wrapped = wrap(description, body);
			const kept = wrapped.slice(0, descRows);
			if (wrapped.length > descRows && descRows > 0)
				kept[descRows - 1] = truncate(wrapped.slice(descRows - 1).join(" "), body, theme.symbols.ellipsis);
			for (const row of kept) lines.push(`    ${row}`);
		}
	}
	return lines;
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
	hoveredItem?: string,
): { text: string; highlight: boolean; itemId?: string }[] {
	const rows: { text: string; highlight: boolean; itemId?: string }[] = [];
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
		const hovered = !option.disabled && option.id !== undefined && option.id === hoveredItem;
		const mode = compact ? (selected ? descRows : 0) : "full";
		for (const text of optionLines(theme, option, selected, mode, width))
			rows.push({
				text,
				highlight: (selected || hovered) && !option.disabled,
				itemId: option.disabled ? undefined : option.id,
			});
	}
	if (options.length === 0) rows.push({ text: theme.style("dim", "  No matching options"), highlight: false });
	const searching = term.query.text.length > 0;
	if (start > 0 || end < options.length || compact || searching) {
		const shown = options.length === 0 ? 0 : term.cursor + 1;
		const total =
			term.query.text.trim() && options.length !== term.total
				? `${shown}/${options.length} of ${term.total}`
				: `${shown}/${options.length}`;
		rows.push({
			text: term.query.text.trim()
				? `${theme.style("dim", `  (${total})  Search: `)}${caretField(theme, "", term.query.text, term.query.cursor, visibleWidth(term.query.text) + 1)}`
				: theme.style("dim", `  (${total})  Type to search`),
			highlight: false,
		});
	}
	return rows;
}

interface HookSliderSpan {
	readonly start: number;
	readonly width: number;
	readonly item: string;
}

function sliderHitSpans(theme: Theme, slider: NonNullable<HookLookTerm["slider"]>, width: number): HookSliderSpan[] {
	const { segments, index } = slider;
	const symbols = theme.symbols;
	const leftCap = symbols.symbol("sep.powerlineRight");
	const rightCap = symbols.symbol("sep.powerlineLeft");
	const separator = ` ${symbols.symbol("sep.powerlineThin")} `;
	const caption = slider.caption ? `${slider.caption}  ` : "";
	let col = visibleWidth(caption);
	const spans: HookSliderSpan[] = [];
	if (col < width) spans.push({ start: col, width: 1, item: "slider:prev" });
	col += 3; // "◂  "
	segments.forEach((segment, i) => {
		if (i > 0) col += i === index || i - 1 === index ? 2 : visibleWidth(separator);
		const text = i === index ? `${leftCap} ${segment.label} ${rightCap}` : segment.label;
		const w = visibleWidth(text);
		if (col < width) spans.push({ start: col, width: Math.min(w, width - col), item: `slider:${i}` });
		col += w;
	});
	col += 2; // "  "
	if (col < width) spans.push({ start: col, width: 1, item: "slider:next" });
	return col + 1 <= width ? spans : [];
}

function renderHookPanel(
	theme: Theme,
	width: number,
	term: HookLookTerm,
	hoveredItem?: string,
	height?: number,
): {
	rows: string[];
	itemHits: { row: number; height: number; item: string }[];
	sliderHits: { row: number; col: number; width: number; item: string }[];
} {
	const inner = Math.max(1, width - 4);
	const body: string[] = [""];
	const sliderHits: { bodyIndex: number; col: number; width: number; item: string }[] = [];
	if (term.slider) {
		const sliderBodyIndex = body.length;
		const sRows = sliderRows(theme, term.slider, inner);
		body.push(...sRows, "");
		for (const span of sliderHitSpans(theme, term.slider, inner)) {
			sliderHits.push({ bodyIndex: sliderBodyIndex, col: 2 + span.start, width: span.width, item: span.item });
		}
	}
	const rows = listRows(theme, term, inner, hoveredItem);
	const band = (text: string, highlight: boolean): string =>
		highlight ? fillRow(theme, "selectedBg", text, 0) : text;
	const rowOwners: (string | undefined)[] = [];
	const pushBody = (line: string, owner: string | undefined) => {
		rowOwners[body.length] = owner;
		body.push(line);
	};
	if (term.outline) {
		const rule = theme.style("border", theme.symbols.box.horizontal.repeat(inner));
		const v = theme.style("border", theme.symbols.box.vertical);
		body.push(rule);
		for (const row of rows)
			for (const line of lineRows(row.text, inner, true))
				pushBody(`${v}${band(padTo(line, inner - 2), row.highlight)}${v}`, row.itemId);
		body.push(rule);
	} else {
		for (const row of rows)
			for (const line of lineRows(row.text, inner, false)) {
				const padded = ` ${padTo(line, inner - 2)} `;
				pushBody(row.highlight ? band(padded, true) : ` ${line}`, row.itemId);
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
	const detailsShift = details.length + 1;
	body.splice(1, 0, ...details, "");
	const framed = [
		boxTop(theme, width, term.title),
		...body.map(row => boxRow(theme, width, row)),
		boxBottom(theme, width),
	];
	const itemHits: { row: number; height: number; item: string }[] = [];
	for (let r = 0; r < rowOwners.length;) {
		const id = rowOwners[r];
		if (id === undefined) {
			r++;
			continue;
		}
		let end = r + 1;
		while (end < rowOwners.length && rowOwners[end] === id) end++;
		itemHits.push({ row: 1 + r + detailsShift, height: end - r, item: id });
		r = end;
	}
	return {
		rows: framed,
		itemHits,
		sliderHits: sliderHits.map(hit => ({
			row: 1 + hit.bodyIndex + detailsShift,
			col: hit.col,
			width: hit.width,
			item: hit.item,
		})),
	};
}

/** The panel at `width`. */
export function paintHookPanel(theme: Theme, width: number, term: HookLookTerm, height?: number): string[] {
	return renderHookPanel(theme, width, term, undefined, height).rows;
}

function paintHook(node: UiNode, cx: PaintContext): Block {
	const term = (node.props() as { term?: HookLookTerm }).term;
	if (!term || cx.width < 4) return { rows: [] };
	const listNode = node.kind === "card" ? findNode(node, child => child.kind === "list") : undefined;
	const targetNode = listNode ?? node;
	const hoveredItem = cx.hovered(targetNode)?.item;
	const { rows, itemHits, sliderHits } = renderHookPanel(cx.theme, cx.width, term, hoveredItem, cx.height);
	const hits: Hit[] = [
		sheetHit(node, cx.width, rows.length),
		...sliderHits.map(hit => ({ row: hit.row, col: hit.col, width: hit.width, height: 1, node, item: hit.item })),
		...itemHits.map(hit => ({
			row: hit.row,
			col: 1,
			width: cx.width - 2,
			height: hit.height,
			node: targetNode,
			item: hit.item,
		})),
	];
	return { rows, hits, fittable: term.detailWindow !== undefined };
}

definePickerLook("omp.hook", paintHook);
defineRoleWidget("picker", "omp.hook", {
	key: pickerWidget.key,
	mouse(node, mouse, at, cx, hit) {
		if (mouse.action === "press" && mouse.button === "left" && hit.item !== undefined) {
			const props = node.props() as TspPickerProps;
			if (pickerItems(props).get(hit.item)?.disabled) return true;
		}
		pickerWidget.mouse?.(node, mouse, at, cx, hit);
		return true;
	},
});
defineRolePainter("card", "omp.overlay.hook-select", paintHook);
defineRoleWidget("card", "omp.overlay.hook-select", {
	mouse(node, mouse, _at, _cx, hit) {
		const term = (node.props() as { term?: HookLookTerm }).term;
		if (!term) return true;
		const step = wheelStep(mouse, 1);
		if (step !== 0) {
			term.onWheel?.(step);
			return true;
		}
		if (mouse.action === "press" && mouse.button === "left" && hit.item?.startsWith("slider:") && term.slider) {
			const spec = hit.item.slice(7);
			if (spec === "prev") term.onSliderSelect?.(term.slider.index - 1);
			else if (spec === "next") term.onSliderSelect?.(term.slider.index + 1);
			else {
				const idx = Number(spec);
				if (Number.isInteger(idx)) term.onSliderSelect?.(idx);
			}
			return true;
		}
		return true;
	},
});
