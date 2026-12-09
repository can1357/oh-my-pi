/**
 * The plan review's terminal face at a size: a rounded box titled "Plan
 * Review" holding the Contents beside the scrolled plan (each section's
 * Markdown, its notes as callouts under their rows), then the prompt, the
 * model slider and the options, then the key hints, the note editor or the
 * note chooser. Also where clicks land (option, Contents and body rows).
 */
import { markdownLook } from "@oh-my-pi/pi-tui/text/markdown/look";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/render";
import { padTo, replaceTabs, truncate, truncateMiddle, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import { sanitizeStatusText } from "../../../modes/view-model/chrome/shared";
import { stripInlineMarkdown } from "../../../plan-mode/plan-toc";
import type { PlanAnnotation, PlanReviewModel } from "./plan-review-model";
import {
	callout,
	editorRows,
	keys,
	MAX_EDITOR_ROWS,
	MIN_BODY_ROWS,
	reviewBox,
	scrolledBody,
	windowStart,
} from "./review-frame";

/** What a note is on. */
export type AnnotationTarget =
	| { readonly kind: "section" }
	| { readonly kind: "line"; readonly row: number; readonly context: string; readonly contextTruncated?: boolean }
	| { readonly kind: "quote"; readonly quote: string; readonly at: number };

/** The plan row under a body row (a callout keeps its owner's). */
export interface BodyAnchor {
	readonly sectionIndex: number;
	readonly row: number;
	readonly context: string;
	readonly contextTruncated: boolean;
}

/** A rendered row's text as notes quote it. */
export interface LineContext {
	readonly text: string;
	readonly truncated: boolean;
}

/** The face at one size. */
export interface PlanFrame {
	readonly rows: string[];
	/** Rows the plan (and the Contents) get. */
	readonly regionRows: number;
	readonly maxOffset: number;
	readonly body: {
		readonly lines: readonly string[];
		readonly anchors: readonly BodyAnchor[];
		/** First body line of each section. */
		readonly offsets: readonly number[];
	};
	/** Frame row → option index / Contents position; rows of the plan. */
	readonly optionRows: ReadonlyMap<number, number>;
	readonly tocRows: ReadonlyMap<number, number>;
	readonly bodyRows: ReadonlySet<number>;
	/** Clickable model-slider spans (`prev`, `next`, or segment index) on `row`. */
	readonly sliderHits?: {
		readonly row: number;
		readonly spans: readonly {
			readonly start: number;
			readonly end: number;
			readonly target: "prev" | "next" | number;
		}[];
	};
	/** Clicks left of this column on a Contents row go to the Contents. */
	readonly sidebarClickCols: number;
}

const TITLE = "Plan Review";
const CONTEXT_WIDTH = 120;
const SIDEBAR_MIN_WIDTH = 64;
const SIDEBAR_MIN_BODY = 40;
const QUOTE_MARKERS = /^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|>\s*)*/;
/** Segment colors by position (the status line's chip palette). */
const SEGMENT_COLORS = ["accent", "success", "warning", "error", "mdCode", "mdLink"];
const CHIP_TEXT = "\x1b[38;2;0;0;0m";

// ─── Section text ───────────────────────────────────────────────────────────

const kRendered = Symbol("omp.planReview.sectionRows");

interface ThemeWithRows {
	[kRendered]?: Map<string, string[]>;
}

/** A section's Markdown rows at `width` (a blank row closes a section that ends in a blank line). */
export function sectionRows(raw: string, width: number, theme: Theme): string[] {
	const holder = theme as Theme & ThemeWithRows;
	holder[kRendered] ??= new Map();
	const cache = holder[kRendered];
	const look = markdownLook();
	const key = `${width}\u0000${look.colorful}\u0000${look.mermaid}\u0000${look.codeFrame ?? false}\u0000${raw}`;
	let rows = cache.get(key);
	if (!rows) {
		rows = renderMarkdown(raw, width, { theme, paddingX: 1 });
		if (rows.length > 0 && /\n[ \t]*\n\s*$/.test(raw)) rows.push("");
		if (cache.size > 512) cache.clear();
		cache.set(key, rows);
	}
	return rows;
}

function contextsOf(rows: readonly string[]): LineContext[] {
	return rows.map(line => {
		const text = sanitizeStatusText(line);
		return {
			text: truncate(text, CONTEXT_WIDTH, "…") || "(blank line)",
			truncated: visibleWidth(text) > CONTEXT_WIDTH,
		};
	});
}

/** A section's row contexts at the width notes are anchored at. */
export function lineContexts(raw: string, theme: Theme): LineContext[] {
	return contextsOf(sectionRows(raw, CONTEXT_WIDTH, theme));
}

function normalizeContext(context: LineContext): string {
	const text = sanitizeStatusText(context.text).replace(/\s+/g, " ").trim();
	return context.truncated && text.endsWith("…") ? text.slice(0, -1) : text;
}

/** The row of `contexts` nearest `row` whose text matches `context` (either containing the other), or -1. */
export function resolveLineRow(row: number, context: LineContext, contexts: readonly LineContext[]): number {
	if (contexts.length === 0) return -1;
	const want = normalizeContext(context);
	if (!want) return -1;
	const target = Math.max(0, Math.floor(row));
	let best = -1;
	contexts.forEach((candidate, i) => {
		const text = normalizeContext(candidate);
		if (text !== want && !text.includes(want) && !want.includes(text)) return;
		if (best < 0 || Math.abs(i - target) < Math.abs(best - target)) best = i;
	});
	return best;
}

/** The occurrence of `quote` in `text` nearest `around`, or -1. */
export function nearestOccurrence(text: string, quote: string, around: number): number {
	if (!quote) return -1;
	let best = -1;
	for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
		if (best < 0 || Math.abs(at - around) < Math.abs(best - around)) best = at;
		if (at > around) break;
	}
	return best;
}

/** The section holding `offset` (`starts` ascending). */
export function sectionAt(starts: readonly number[], offset: number): number {
	let index = 0;
	for (let i = 1; i < starts.length && starts[i]! <= offset; i++) index = i;
	return index;
}

/** A quote on one line. */
export function quoteLine(quote: string): string {
	return quote.replace(/\s+/g, " ").trim();
}

/** What a note is on, as the chooser lists it. */
export function annotationWhere(target: AnnotationTarget): string {
	if (target.kind === "line") return `line ${target.context}`;
	return target.kind === "quote" ? `“${quoteLine(target.quote)}”` : "section";
}

/** The row showing the start of `quote` (its first line, Markdown markers dropped); 0 when none does. */
export function quoteRow(contexts: readonly LineContext[], quote: string): number {
	const first = quote.split("\n").find(line => line.trim() !== "") ?? "";
	const probe = normalizeContext({
		text: stripInlineMarkdown(first.replace(QUOTE_MARKERS, "")).slice(0, 40),
		truncated: false,
	});
	if (!probe) return 0;
	return Math.max(
		0,
		contexts.findIndex(context => normalizeContext(context).includes(probe)),
	);
}

// ─── Body ───────────────────────────────────────────────────────────────────

/** A note's callout, a quoted note under the quote it is on. */
function noteCallout(theme: Theme, annotation: PlanAnnotation, width: number): string[] {
	const rows = callout(theme, annotation.note, width, "note", true);
	if (annotation.target.kind !== "quote") return rows;
	const quote = `“${replaceTabs(sanitizeText(quoteLine(annotation.target.quote)))}”`;
	return [`${theme.fg("warning", "▎ ")}${theme.fg("muted", truncate(quote, Math.max(0, width - 2), "…"))}`, ...rows];
}

function buildBody(model: PlanReviewModel, width: number, theme: Theme): PlanFrame["body"] {
	const lines: string[] = [];
	const anchors: BodyAnchor[] = [];
	const offsets: number[] = [];
	model.sections.forEach((section, sectionIndex) => {
		offsets.push(lines.length);
		const rows = sectionRows(section.raw, width, theme);
		const contexts = contextsOf(rows);
		const notes = new Map<number, PlanAnnotation[]>();
		for (const annotation of section.annotations) {
			const target = annotation.target;
			const row =
				target.kind === "section"
					? 0
					: target.kind === "quote"
						? quoteRow(contexts, target.quote)
						: resolveLineRow(
								target.row,
								{ text: target.context, truncated: target.contextTruncated === true },
								contexts,
							);
			if (row < 0) continue;
			const list = notes.get(row);
			if (list) list.push(annotation);
			else notes.set(row, [annotation]);
		}
		rows.forEach((line, row) => {
			const anchor = { sectionIndex, row, context: contexts[row]!.text, contextTruncated: contexts[row]!.truncated };
			lines.push(line);
			anchors.push(anchor);
			for (const annotation of notes.get(row) ?? []) {
				for (const note of noteCallout(theme, annotation, width)) {
					lines.push(note);
					anchors.push(anchor);
				}
			}
		});
	});
	return { lines, anchors, offsets };
}

// ─── Chrome ─────────────────────────────────────────────────────────────────

function sidebarWidthFor(width: number): number {
	return Math.max(18, Math.min(30, Math.round(width * 0.24)));
}

/** The body's width beside a sidebar `sidebar` wide (`│ sidebar │ body │`). */
function splitBodyWidth(width: number, sidebar: number): number {
	return Math.max(0, width - sidebar - 7);
}

function sliderLayout(
	model: PlanReviewModel,
	theme: Theme,
	innerWidth: number,
): {
	rows: string[];
	spans: { start: number; end: number; target: "prev" | "next" | number }[];
} {
	const slider = model.slider;
	if (!slider) return { rows: [], spans: [] };
	const index = model.sliderIndex;
	let track = "";
	const spans: { start: number; end: number; target: "prev" | "next" | number }[] = [];
	const plainCaption = slider.caption ? `${slider.caption}  ` : "";
	let col = 2 + visibleWidth(plainCaption);
	spans.push({ start: col, end: col + 1, target: "prev" });
	col += 3; // "◂  "
	slider.segments.forEach((segment, i) => {
		if (i > 0) {
			const gap = i === index || i - 1 === index ? 2 : 3;
			track += i === index || i - 1 === index ? "  " : ` ${theme.fg("statusLineSep", "┆")} `;
			col += gap;
		}
		const color = SEGMENT_COLORS[i % SEGMENT_COLORS.length]!;
		if (i !== index) {
			const w = visibleWidth(segment.label);
			spans.push({ start: col, end: col + w, target: i });
			col += w;
			track += theme.fg(color, segment.label);
			return;
		}
		const w = visibleWidth(`◀ ${segment.label} ▶`);
		spans.push({ start: col, end: col + w, target: i });
		col += w;
		const probe = theme.fg(color, "\u0000");
		const open = probe.slice(0, probe.indexOf("\u0000")).replace("\x1b[38;", "\x1b[48;");
		track += `${theme.fg(color, "◀")}${open}${CHIP_TEXT}${theme.style("strong", ` ${segment.label} `)}\x1b[49m${theme.fg(color, "▶")}`;
	});
	col += 2; // "  "
	spans.push({ start: col, end: col + 1, target: "next" });
	const fullWidth = col + 1 - 2;
	const maxEnd = fullWidth <= innerWidth ? 2 + innerWidth : 2 + Math.max(0, innerWidth - visibleWidth("…"));
	const visibleSpans = innerWidth <= 0 ? [] : spans.filter(span => span.end <= maxEnd);
	const left = theme.fg(index > 0 ? "accent" : "dim", "◂");
	const right = theme.fg(index < slider.segments.length - 1 ? "accent" : "dim", "▸");
	const caption = slider.caption ? `${theme.fg("dim", slider.caption)}  ` : "";
	const rows = [`${caption}${left}  ${track}  ${right}`];
	const detail = slider.segments[index]?.detail;
	if (detail) rows.push(`  ${theme.fg("dim", "↳")} ${theme.fg("muted", detail)}`);
	return { rows, spans: visibleSpans };
}

function optionRows(model: PlanReviewModel, theme: Theme): string[] {
	const active = model.focus === "actions";
	return model.entries().map((entry, i) => {
		const { label, meta } = model.entryLabel(entry);
		const selected = i === model.selected;
		const disabled = model.isDisabled(i);
		const cursor = selected ? theme.fg(active ? "accent" : "dim", `${theme.symbols.symbol("nav.cursor")} `) : "  ";
		let text = disabled
			? theme.fg("dim", label)
			: selected && active
				? theme.style("strong", theme.fg("accent", label))
				: theme.fg("text", label);
		if (meta) text += ` ${theme.fg("dim", `(${meta})`)}`;
		if (!disabled && i === model.hovered) text = theme.bg("selectedBg", ` ${text} `);
		return cursor + text;
	});
}

function helpText(model: PlanReviewModel): string {
	const parts: string[] = [];
	if (model.focus === "actions") {
		parts.push(`${keys("up", "down")} select`, `${keys("confirm")} confirm`);
		if (model.slider) parts.push(`${keys("left", "right")} model`);
	} else if (model.focus === "toc") {
		parts.push(
			`${keys("up", "down")} section`,
			`${keys("confirm")} open`,
			"a annotate",
			"e edit",
			"d delete",
			"u undo",
		);
	} else {
		parts.push(
			`${keys("up", "down")} scroll`,
			`${keys("shift")} faster`,
			keys("pageUp", "pageDown"),
			`${keys("g", "shift+g")} ends`,
			"a annotate",
			"e edit",
			"u undo",
		);
	}
	if (model.callbacks.onCopyPlan) parts.push("c copy");
	parts.push(`${keys("tab")} regions`);
	if (model.externalEditorLabel && model.focus !== "toc") parts.push(`${model.externalEditorLabel} editor`);
	parts.push(model.helpText ?? `${keys(model.cancelKey)} cancel`);
	return parts.join(" · ");
}

function footerRows(
	model: PlanReviewModel,
	inner: number,
	maxChooserRows: number,
	rows: number,
	theme: Theme,
): string[] {
	const chooser = model.chooser;
	if (chooser) {
		if (maxChooserRows <= 0) return [];
		const limit = Number.isFinite(maxChooserRows)
			? Math.max(0, Math.floor(maxChooserRows) - 2)
			: chooser.entries.length;
		const start = windowStart(chooser.selected, chooser.entries.length, limit);
		const lines = [theme.style("strong", theme.fg("accent", "Edit annotation"))];
		for (let i = start; i < Math.min(chooser.entries.length, start + limit); i++) {
			const ref = chooser.entries[i]!;
			const section = model.sections[ref.sectionIndex];
			const annotation = section?.annotations[ref.annotationIndex];
			if (!section || !annotation) continue;
			const marker = i === chooser.selected ? theme.fg("accent", "› ") : "  ";
			const label = `${marker}${sanitizeStatusText(section.title || "Plan preamble")} · ${annotationWhere(annotation.target)} · ${sanitizeStatusText(annotation.note)}`;
			lines.push(truncate(label, inner, "…"));
		}
		if (maxChooserRows >= 2)
			lines.push(
				theme.fg("dim", `${keys("up", "down")} choose · ${keys("confirm")} edit · ${keys(model.cancelKey)} cancel`),
			);
		return lines.slice(0, Math.max(0, Math.floor(maxChooserRows)));
	}
	if (model.annotating) {
		const target = model.target;
		const title = sanitizeStatusText((target && model.sections[target.sectionIndex]?.title) || "Plan preamble");
		const location =
			target?.row === null || !target
				? `‹${title}›`
				: `‹${title}› · ${truncate(target.context, Math.max(1, inner - 16), "…")}`;
		const caption = truncate(`${theme.fg("dim", "Annotate")} ${theme.fg("accent", location)}`, inner, "…");
		const hints = [`${keys("enter")} save`, `${keys("shift+enter")} newline`, `${keys(model.cancelKey)} cancel`];
		if (model.editing) hints.push("empty deletes");
		if (model.externalEditorLabel) hints.push(`${model.externalEditorLabel} editor`);
		const editorMax = Math.max(1, Math.min(MAX_EDITOR_ROWS, rows - 12));
		const draft = editorRows(model.draft, inner, editorMax, wrap, "▏", line => theme.fgResolved("text", line));
		return [caption, ...draft, theme.fg("dim", hints.join(" · "))];
	}
	const hints = theme.fg("dim", helpText(model));
	if (!model.saveNotice) return [hints];
	const notice = truncateMiddle(sanitizeDisplaySingleLine(model.saveNotice), inner, theme.symbols.ellipsis);
	return [theme.fg("success", notice), hints];
}

function tocEntry(model: PlanReviewModel, pos: number, cursor: number, width: number, theme: Theme): string {
	const section = model.sections[model.toc[pos]!]!;
	const highlighted = pos === cursor;
	const selected = highlighted && model.focus === "toc";
	const glow = highlighted && !selected;
	const indent = " ".repeat(Math.max(0, section.level - model.tocBaseLevel));
	const mark = section.annotations.length > 0 ? " ✎" : "";
	const title = truncate(
		section.title || "(untitled)",
		Math.max(0, width - 1 - indent.length - visibleWidth(mark)),
		"…",
	);
	const line = `${selected ? "›" : glow ? "▎" : " "}${indent}${title}${mark}`;
	if (selected) return theme.bg("selectedBg", theme.style("strong", width > 0 ? padTo(line, width) : ""));
	return theme.fg(glow ? "accent" : "muted", line);
}

// ─── Frame ──────────────────────────────────────────────────────────────────

/** The review's terminal face at `width` × `height`. */
export function planFrame(model: PlanReviewModel, width: number, height: number, theme: Theme): PlanFrame {
	const sidebarShown =
		model.toc.length >= 2 &&
		width >= SIDEBAR_MIN_WIDTH &&
		splitBodyWidth(width, sidebarWidthFor(width)) >= SIDEBAR_MIN_BODY;
	const sidebarWidth = sidebarShown ? sidebarWidthFor(width) : 0;
	const inner = Math.max(1, width - 4);
	const bodyWidth = sidebarShown ? splitBodyWidth(width, sidebarWidth) : inner;

	const committed = model.committed;
	const sliderData = committed ? { rows: [], spans: [] } : sliderLayout(model, theme, Math.max(0, width - 4));
	const slider = sliderData.rows;
	const options = committed
		? [
				theme.style(
					"strong",
					theme.fg("accent", model.committedLabel ? `${model.committedLabel} — submitting…` : "Submitting…"),
				),
			]
		: optionRows(model, theme);
	const prompt = model.promptTitle ? [theme.style("strong", theme.fg("accent", model.promptTitle))] : [];
	const baseChrome = 4 + prompt.length + slider.length + options.length;
	const footer = committed
		? [theme.fg("dim", "Applying your selection — this can take a moment while context is prepared.")]
		: footerRows(
				model,
				inner,
				model.chooser ? Math.max(0, height - baseChrome - MIN_BODY_ROWS) : Number.POSITIVE_INFINITY,
				height,
				theme,
			);
	const chrome = baseChrome + footer.length;
	const regionRows = model.chooser ? Math.max(0, height - chrome) : Math.max(MIN_BODY_ROWS, height - chrome);

	const body = buildBody(model, bodyWidth, theme);
	const maxOffset = Math.max(0, body.lines.length - regionRows);
	const offset = maxOffset > 0 ? Math.round(model.progress * maxOffset) : 0;
	const scrolled = scrolledBody(theme, body.lines, offset, maxOffset, regionRows, bodyWidth, bodyWidth > 0);
	// While the body has focus, the row the annotation cursor is on is drawn, the top row included, so a note's target is always visible.
	const walked = model.focus === "body" ? model.cursorRow({ maxOffset, regionRows, body }) - offset : -1;
	const bodyLine = (row: number): string => {
		const line = scrolled(row);
		return row === walked ? theme.bg("selectedBg", padTo(line, bodyWidth)) : line;
	};

	const frame = reviewBox(theme, width, TITLE, sidebarWidth, bodyWidth);
	const rows = [frame.top];
	const optionRowsMap = new Map<number, number>();
	const tocRows = new Map<number, number>();
	const bodyRows = new Set<number>();
	const cursor = model.focus === "toc" ? model.tocCursor : model.scrolledTocPos(body.offsets, maxOffset);
	const count = model.toc.length;
	const start = windowStart(cursor, count, regionRows);
	for (let i = 0; i < regionRows; i++) {
		bodyRows.add(rows.length);
		if (!sidebarShown) {
			rows.push(frame.row(bodyLine(i)));
			continue;
		}
		const pos = start + i;
		if (pos < count) tocRows.set(rows.length, pos);
		rows.push(frame.split(pos < count ? tocEntry(model, pos, cursor, sidebarWidth, theme) : "", bodyLine(i)));
	}
	rows.push(frame.close);
	for (const line of prompt) rows.push(frame.row(line));
	const sliderRow = slider.length > 0 ? rows.length : -1;
	for (const line of slider) rows.push(frame.row(line));
	options.forEach((line, i) => {
		if (!committed) optionRowsMap.set(rows.length, i);
		rows.push(frame.row(line));
	});
	rows.push(frame.divider);
	for (const line of footer) rows.push(frame.row(line));
	rows.push(frame.bottom);
	return {
		rows,
		regionRows,
		maxOffset,
		body,
		optionRows: optionRowsMap,
		tocRows,
		bodyRows,
		...(sliderRow >= 0 && sliderData.spans.length > 0
			? { sliderHits: { row: sliderRow, spans: sliderData.spans } }
			: {}),
		sidebarClickCols: sidebarShown ? sidebarWidth + 3 : 0,
	};
}
