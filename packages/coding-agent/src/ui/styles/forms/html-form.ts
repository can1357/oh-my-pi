/**
 * Terminal look of the HTML form dialog (`omp.ask.card`, look
 * `omp.html-form`): a box titled `Ask · N of M answered` (or the form's
 * title; the countdown in parentheses) holding one column — every group in
 * order, the open field's group whole (legend, text, the open field's
 * controls, its other fields folded), the rest folded to their answers —
 * then the Submit row. An open dropdown or an option note draws over the
 * rows under its field.
 *
 * The box is as tall as the tallest column any field could open (at most
 * 70% of the terminal); a longer column scrolls with a bar, keeping the
 * highlighted row in view and moving as little as it can. Collapsed (alt+h)
 * the card is one line.
 */
import { type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { type Block, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { wheelStep } from "@oh-my-pi/pi-tui/term/widgets";
import { columnOf, type EditorRow, layoutText, rowOf } from "@oh-my-pi/pi-tui/term/painters/editor";
import { paintPicture } from "@oh-my-pi/pi-tui/term/painters/image";
import { mermaidRows } from "@oh-my-pi/pi-tui/text/markdown/mermaid";
import { fitColumns, longestWord } from "@oh-my-pi/pi-tui/text/markdown/table";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { padTo, sliceCells, spaces, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import { chipColor } from "../../../atoms/format";
import type { AtomDocument } from "../../composer/atom-doc";
import type { ChoiceField, FormBlock, FormField, FormSpan } from "../../../tools/html-form/parse";
import { spansText } from "../../../tools/html-form/parse";
import { type FormPart, isFoldCaption } from "../../forms/html-form/layout";
import { type MediaState, pictureRowLimit } from "../../forms/html-form/media";
import { rasterLabel } from "../../transcript/figures/svg";
import {
	ACTION_ACT,
	type Active,
	CANCEL_ENTRY,
	type HtmlFormModel,
	isDropdown,
	OTHER_ROW,
} from "../../forms/html-form/model";
import type { LineState } from "../../overlays/settings/line-edit";
import { fillRow } from "../messages/fill";
import { defineAskCardLook, defineAskCardMouse, pillChipsLine, type PillHitSpan } from "../panels/ask-dialog";
import { bindingGlyph, boxRows } from "../panels/common";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { actionKey, formatKeyHint, formatKeyHints } from "../../keys/hints";

/** Terminal facts of the dialog card. */
export type HtmlFormLook = {
	readonly look: "omp.html-form";
	readonly model: HtmlFormModel;
	/** Box title in place of "Ask · N of M answered". */
	readonly title?: string;
	readonly terminalRows: number;
	readonly media?: ReadonlyMap<string, MediaState>;
	readonly skipNotice?: string;
	/** Time left before the draft is sent (ms). */
	readonly remaining?: number;
	/** The terminal's cursor marks the caret (`showHardwareCursor`): editors draw none of their own. */
	readonly terminalCursor?: boolean;
	/** Restarts the idle countdown on pointer input. */
	readonly onInteract?: () => void;
};

const HEIGHT_RATIO = 0.7;
const CHROME_ROWS = 2;

/** The open note's key hints; a note on an unchosen option is kept but not submitted. */
export function noteEditHint(model: HtmlFormModel): string {
	const note = model.note();
	const chosen = note !== undefined && model.answer(note.field).checked.has(note.option);
	return `enter save · blank removes · esc keep${chosen ? "" : " · sent only if chosen"}`;
}

/**
 * The form's keys on one line, which the composer under it shows while the form holds them: the
 * highlighted row's keys, moving, the composer and hiding, jumping questions; the open note's or
 * dropdown's keys while one is open.
 */
export function htmlFormKeyHints(model: HtmlFormModel): string {
	if (model.note()) return noteEditHint(model);
	const hide = actionKey("app.ask.hide");
	const cancel = actionKey("tui.select.cancel");
	const active = model.active();
	const field = active === "submit" ? undefined : model.field(active);
	const dropdown = field !== undefined && isDropdown(field);
	const option = field?.kind === "choice" && (dropdown || model.row() !== OTHER_ROW);
	// A dropdown keeps the text keys for its type-ahead.
	const [noteKey] = getKeybindings()
		.keysFor("app.ask.note")
		.filter(key => !dropdown || (key.length !== 1 && !/^shift\+.$/.test(key)));
	const note = option && noteKey ? ` · ${formatKeyHint(noteKey)} note` : "";
	const enter = formatKeyHint("enter");
	const upDown = `${actionKey("tui.select.up")}/${actionKey("tui.select.down")}`;
	if (model.dropdown() !== undefined) return `${upDown} highlight · ${enter} choose${note} · ${cancel} close`;
	const next = model.sole ? "submit" : "next";
	let action: string;
	if (!field) {
		const press = `${enter} ${model.pressed()?.label.toLowerCase() ?? "submit"}`;
		action = model.actions.length > 0 ? `${formatKeyHints(["left", "right"])} choose · ${press}` : press;
	} else if (field.kind === "text") action = `${enter} ${next}`;
	else if (dropdown)
		action = `${formatKeyHint("space")} open · ${formatKeyHint("left")}/${formatKeyHint("right")} change · ${enter} ${next}`;
	else if (!option) action = `type your own · ${enter} ${next}`;
	else if (field.multi) action = `${formatKeyHint("space")} toggle · ${enter} ${next}`;
	else action = `${enter} ${model.sole ? "submit" : "choose"}`;
	const hints = [`${action}${note}`, `${upDown} move`];
	if (field) hints.push(`${formatKeyHint("tab")} next field`);
	hints.push(`${cancel} composer${hide ? ` · ${hide} hide` : ""}`);
	if (model.layout.groups.length > 1) {
		const keys =
			field?.kind === "text" || dropdown
				? `${actionKey("tui.select.pageUp")}/${actionKey("tui.select.pageDown")}`
				: `${formatKeyHint("left")}/${formatKeyHint("right")}`;
		hints.push(`${keys} question`);
	}
	return hints.join(" · ");
}
/** Cells between table columns. */
const TABLE_GAP = 2;
const DROPDOWN_RIGHT_MARGIN = 2;
/** Fewer cells than this after `Other: ` puts the answer on rows of its own under it. */
const OTHER_INLINE_MIN = 8;
/** A text block of at most this many rows right before a field is its caption: no blank row parts them. */
export const CAPTION_MAX_ROWS = 4;

const NOTE_LAYOUT_LIMIT = 2048;
type NoteDisplayLine = LineState & {
	readonly omittedBefore: boolean;
	readonly omittedAfter: boolean;
	readonly document?: AtomDocument;
	/** Offset of this excerpt's first character in the draft document. */
	readonly offset?: number;
};

/** What the column shows: which field is open and where its highlight is. */
interface View {
	readonly active: Active;
	readonly row: number;
	readonly dropdown: number | undefined;
	readonly note: (NoteDisplayLine & { readonly field: number; readonly option: number }) | undefined;
	readonly focused: boolean;
	/** Whether editors draw their caret; off while the terminal's own cursor marks it (`showHardwareCursor`). */
	readonly drawCaret: boolean;
	readonly hoveredItem?: string;
	readonly hoveredAct?: string;
}

type FormHitTarget =
	| { readonly kind: "unhide" }
	| { readonly kind: "dropdown-box" }
	| { readonly kind: "dropdown"; readonly field: number; readonly option: number }
	| { readonly kind: "dropdown-toggle"; readonly field: number }
	| { readonly kind: "choice"; readonly field: number; readonly row: number }
	| { readonly kind: "text"; readonly field: number };

interface FormColumnHit {
	readonly start: number;
	readonly end: number;
	readonly col?: number;
	readonly width?: number;
	readonly item?: string;
	readonly act?: string;
	readonly target?: FormHitTarget;
}

/** A column of rows, the highlighted row's range, and overlays to draw over it. */
interface Column {
	readonly lines: string[];
	readonly hits: FormColumnHit[];
	readonly fields: Map<number, { start: number; end: number }>;
	/** First row of the open group. */
	groupStart: number;
	/** Row after the open group's last part. */
	groupEnd: number;
	focusStart: number;
	focusEnd: number;
	overlay?: { readonly at: number; readonly rows: string[] };
	/** The open editor's caret: a row of `lines` and its cell, reported as the hardware cursor so an IME composes there. */
	caret?: { readonly line: number; readonly col: number };
}

/** `row` cut to `width` cells, its ellipsis in the style the cut text had. */
function clip(row: string, width: number): string {
	if (visibleWidth(row) <= width) return row;
	const head = sliceCells(row, 0, Math.max(0, width - 1)).text;
	// The ellipsis takes the cell it replaces: that cell's styles around it.
	const cell = sliceCells(row, Math.max(0, width - 1), 1).text;
	return `${head}${cell.replace(/(^|m)[^\x1b]+/, "$1…")}`;
}

/** Form spans in theme colour `base`, their inline emphasis kept. */
export function styled(theme: Theme, spans: readonly FormSpan[], base: string): string {
	return spans
		.map(span => {
			if (span.style === "code") return theme.fg("mdCode", span.text);
			if (span.style === "strong") return theme.style("strong", theme.fg(base, span.text));
			if (span.style === "em") return theme.style("em", theme.fg(base, span.text));
			if (span.style === "mark") return theme.style("inverse", theme.fg(base, span.text));
			return theme.fg(base, span.text);
		})
		.join("");
}

/** Colour only the owned parts of this display slice. Layout and cursor offsets stay in unstyled text. */
function chipText(theme: Theme, text: string, document?: AtomDocument, from = 0, to = text.length, offset = 0): string {
	const atoms = document?.atoms;
	if (!atoms?.length || from >= to) return text.slice(from, to);
	// A wrapped row or a paged note may start far into the document.
	let lo = 0;
	let hi = atoms.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (atoms[mid]!.to <= from + offset) lo = mid + 1;
		else hi = mid;
	}
	let out = "";
	for (let i = lo; i < atoms.length; i++) {
		const atom = atoms[i]!;
		if (atom.from >= to + offset) break;
		if (atom.data.type !== "image") continue;
		const start = Math.max(from, atom.from - offset);
		const end = Math.min(to, atom.to - offset);
		const color = chipColor("image", atom.data.ref ?? atom.data.n);
		out += `${text.slice(from, start)}${fgSgr(color, theme.depth)}${theme.style("strong", text.slice(start, end))}\x1b[39m`;
		from = end;
	}
	return out + text.slice(from, to);
}

/**
 * A one-line answer wrapped to `width` cells, one kept for the caret at a row's end: the text with its caret (an
 * inverted cell, when `draw`), or a Vim Visual `selection` inverted instead. A line break Vim put in the box (`o`, a
 * linewise put) or a raw CR or tab shows as a space. Returns the rows and the caret's row and cell.
 */
function caretRows(
	theme: Theme,
	layouts: TextareaLayouts,
	text: string,
	cursor: number,
	width: number,
	draw: boolean,
	placeholder?: string,
	selection?: { readonly from: number; readonly to: number } | null,
	document?: AtomDocument,
): { rows: string[]; caret: { row: number; col: number } } {
	const flat = text.replace(/[\n\r\t]/g, " ");
	if (!flat) {
		const hint = placeholder ? theme.fg("dim", truncate(placeholder, Math.max(0, width - 1), "…")) : "";
		return { rows: [`${draw ? theme.style("inverse", " ") : " "}${hint}`], caret: { row: 0, col: 0 } };
	}
	const at = Math.max(0, Math.min(cursor, flat.length));
	const layout = textareaRows(layouts, flat, editorWrapWidth(width, 0));
	const caretRow = rowOf(layout, at);
	// Past the row's text (its end, or a space a soft break swallowed) the caret is a blank cell; inside a grapheme
	// (a ZWJ sequence, a combining mark), it is on the grapheme's start.
	const grapheme = at < layout[caretRow]!.textEnd ? segmentGraphemes(flat).containing(at) : undefined;
	const start = grapheme?.index ?? at;
	const marked = selection && selection.to > selection.from ? selection : undefined;
	const rows = layout.map((row, r) => {
		const part = (from: number, to: number) =>
			chipText(theme, flat, document, Math.max(from, row.start), Math.min(to, row.textEnd));
		if (marked) {
			const inside = part(marked.from, marked.to);
			return `${part(row.start, marked.from)}${inside && theme.style("inverse", inside)}${part(marked.to, row.textEnd)}`;
		}
		if (r !== caretRow || !draw) return part(row.start, row.textEnd);
		const end = start + (grapheme?.segment.length ?? 0);
		const ch = grapheme ? part(start, end) : " ";
		return `${part(row.start, start)}${theme.style("inverse", ch)}${part(end, row.textEnd)}`;
	});
	return { rows, caret: { row: caretRow, col: caretColumn(flat, layout[caretRow]!, at) } };
}

/** Cells before the caret cell: a caret inside a grapheme (a ZWJ sequence, a combining mark) is drawn on its start. */
function caretColumn(text: string, row: EditorRow, caret: number): number {
	if (caret >= row.textEnd) return columnOf(text, row, caret);
	return columnOf(
		text,
		row,
		row.start + segmentGraphemes(text.slice(row.start, row.textEnd)).containing(caret - row.start)!.index,
	);
}

/** Paint the caret after wrapping so moving it cannot change word breaks. */
function paintEditorRow(
	theme: Theme,
	text: string,
	row: EditorRow,
	caret: number | undefined,
	document?: AtomDocument,
	offset?: number,
): string {
	const part = (from: number, to: number) => chipText(theme, text, document, from, to, offset);
	if (caret === undefined || caret >= row.textEnd) {
		return theme.fgResolved("text", part(row.start, row.textEnd) + (caret === undefined ? "" : "▏"));
	}
	const { index, segment } = segmentGraphemes(text.slice(row.start, row.textEnd)).containing(caret - row.start)!;
	const start = row.start + index;
	const end = start + segment.length;
	return theme.fgResolved(
		"text",
		`${part(row.start, start)}${theme.style("inverse", part(start, end))}${part(end, row.textEnd)}`,
	);
}

/**
 * Add an editor, its caret drawn when `draw`; returns the row after its caret for viewport anchoring and the caret's
 * row and cell in `lines`.
 */
function appendWrappedEditorRows(
	lines: string[],
	theme: Theme,
	line: NoteDisplayLine,
	width: number,
	layouts: TextareaLayouts,
	draw: boolean,
): { end: number; caret: { line: number; col: number } } {
	const { text, cursor } = line;
	const indent = Math.min(4, Math.max(0, width - 3));
	const gutter = spaces(indent);
	const rows = textareaRows(layouts, text, editorWrapWidth(width, indent));
	const caretRow = rowOf(rows, cursor);
	const caret = { line: lines.length + caretRow, col: indent + caretColumn(text, rows[caretRow]!, cursor) };
	for (let i = 0; i < rows.length; i++) {
		const at = i === caretRow && draw ? cursor : undefined;
		lines.push(gutter + paintEditorRow(theme, text, rows[i]!, at, line.document, line.offset));
	}
	return { end: caret.line + 1, caret };
}

// ─── Content blocks ─────────────────────────────────────────────────────────

/**
 * The terminal rows of a content block `width` cells wide: text, lists, code, tables, a Mermaid diagram (its
 * source when it does not draw), and a picture of at most `pictureRows` rows once `media` has it.
 */
export function blockLines(
	cx: PaintContext,
	block: FormBlock,
	width: number,
	media: MediaState | undefined,
	pictureRows: number,
): string[] {
	const theme = cx.theme;
	switch (block.kind) {
		case "text":
			return block.heading
				? wrap(theme.style("strong", styled(theme, block.spans, "text")), width)
				: wrap(styled(theme, block.spans, "muted"), width);
		case "list":
			return block.items.flatMap((item, index) => {
				const bullet = block.ordered ? `${index + 1}. ` : "• ";
				const rows = wrap(styled(theme, item, "muted"), Math.max(1, width - bullet.length));
				return rows.map((row, i) => `${i === 0 ? theme.fg("accent", bullet) : " ".repeat(bullet.length)}${row}`);
			});
		case "pre":
			return codeLines(theme, block.text, width);
		case "mermaid":
			return mermaidRows(block.source, width, theme) ?? codeLines(theme, block.source, width);
		case "table": {
			// Columns take their widest line when the table fits, else shrink toward their longest
			// word as markdown tables do; each cell wraps in its column (keeping `<br>` breaks) and a
			// row is as tall as its tallest cell.
			const cols = Math.max(0, ...block.rows.map(row => row.length));
			const natural = Array.from({ length: cols }, () => 0);
			const words = Array.from({ length: cols }, () => 1);
			for (const row of block.rows) {
				row.forEach((cell, j) => {
					const text = spansText(cell);
					for (const part of text.split("\n")) natural[j] = Math.max(natural[j]!, visibleWidth(part));
					words[j] = Math.max(words[j]!, longestWord(text));
				});
			}
			const available = width - TABLE_GAP * Math.max(0, cols - 1);
			const widths =
				natural.reduce((a, b) => a + b, 0) <= available ? natural : fitColumns(natural, words, available);
			const rowLines = (row: readonly FormSpan[][], head: boolean): string[] => {
				const cells = widths.map((w, j) => {
					const text = styled(theme, row[j] ?? [], head ? "text" : "muted");
					const lines = wrap(head ? theme.style("strong", text) : text, Math.max(1, w));
					while (lines.length > 1 && lines.at(-1) === "") lines.pop();
					return lines;
				});
				const height = Math.max(1, ...cells.map(lines => lines.length));
				return Array.from({ length: height }, (_, i) =>
					clip(
						cells
							.map((lines, j) => {
								const line = lines[i] ?? "";
								return j === cols - 1 ? line : `${padTo(line, widths[j]!)}${spaces(TABLE_GAP)}`;
							})
							.join(""),
						width,
					),
				);
			};
			const out: string[] = [];
			block.rows.forEach((row, r) => {
				out.push(...rowLines(row, r < block.headerRows));
				if (r === block.headerRows - 1) out.push(theme.fg("dim", "─".repeat(width)));
			});
			return out;
		}
		case "image":
		case "svg": {
			// An svg draws from its raster: loading until it is ready, its source type if it does not draw.
			if (media?.kind === "ready" && block.kind === "svg" && media.raster)
				return [
					...paintPicture(media.raster, { ...cx, width }, theme.fg("muted", rasterLabel("svg", media.raster)))
						.rows,
				];
			if (media?.kind === "ready" && block.kind === "image" && media.w && media.h)
				return [
					...paintPicture(
						{ blob: media.blob, w: media.w, h: media.h, max: { h: `${pictureRows}lines` } },
						{ ...cx, width },
						theme.fg("muted", `[Image: ${block.alt || media.mime}]`),
					).rows,
				];
			if (media?.kind === "ready" && (block.kind === "image" || media.raster === null))
				return [
					theme.fg(
						"muted",
						truncate(`[Image: ${block.kind === "svg" ? "svg" : block.alt} [${media.mime}]]`, width, "…"),
					),
				];
			const status = media?.kind === "failed" ? `couldn't load: ${media.message}` : "loading…";
			return [clip(theme.fg("dim", `▣ ${block.alt} — ${status}`), width)];
		}
		default:
			return [];
	}
}

/** Preformatted text indented two cells, each line cut to `width`. */
function codeLines(theme: Theme, text: string, width: number): string[] {
	return text
		.replaceAll("\t", "   ")
		.split("\n")
		.map(line => `  ${truncate(theme.fg("mdCodeBlock", line), Math.max(1, width - 2), "…")}`);
}

// ─── Folded fields ──────────────────────────────────────────────────────────

function foldLines(
	theme: Theme,
	model: HtmlFormModel,
	index: number,
	width: number,
	view?: View,
	outHits?: FormColumnHit[],
	baseLine = 0,
): string[] {
	const field = model.field(index);
	const error = model.error(index);
	const mark = error
		? theme.fg("error", "!")
		: model.answered(index)
			? theme.fg("success", "✓")
			: theme.fg("dim", "○");
	const inner = Math.max(1, width - 2);
	const openAct = `open:${index}`;
	const reachable = model.reachable(index);
	const hoveredOpen = reachable && view?.hoveredAct === openAct;
	const lines = wrap(theme.fg(hoveredOpen ? "accent" : "text", model.question(index)), inner).map((line, i) => {
		const raw = `${i === 0 ? `${mark} ` : "  "}${line}`;
		return hoveredOpen ? fillRow(theme, "selectedBg", truncate(raw, width, ""), width) : raw;
	});
	const headEnd = baseLine + lines.length;
	if (reachable) outHits?.push({ start: baseLine, end: headEnd, act: openAct });
	const answer = model.answer(index);
	if (field.kind === "text") {
		const text =
			field.type === "password"
				? "•".repeat([...answer.text.text].length)
				: flattenLine(chipText(theme, answer.text.text, answer.document));
		const shown = text ? theme.fg("muted", text) : theme.fg("dim", field.placeholder || "type your answer");
		const summaryRow = baseLine + lines.length;
		lines.push(`  ${truncate(shown, inner, "…")}`);
		if (reachable) outHits?.push({ start: summaryRow, end: summaryRow + 1, act: openAct });
	} else {
		const { pills, note, noteDocument } = model.foldChoice(index);
		const shown =
			answer.otherChosen && answer.document?.atoms.length
				? pills.map(pill =>
						pill.act === openAct
							? { ...pill, label: `Other: ${flattenLine(chipText(theme, answer.other.text, answer.document))}` }
							: pill,
					)
				: pills;
		const suffix = noteDocument?.atoms.length ? flattenLine(chipText(theme, noteDocument.text, noteDocument)) : note;
		const pillSpans: PillHitSpan[] = [];
		const summaryRow = baseLine + lines.length;
		const rendered = pillChipsLine(theme, shown, suffix, {
			hovered: view?.hoveredAct,
			moreAct: openAct,
			spans: pillSpans,
		});
		const maxPillCol = visibleWidth(rendered) > inner ? Math.max(0, inner - visibleWidth("…")) : inner;
		lines.push(`  ${truncate(rendered, inner, "…")}`);
		if (reachable) {
			outHits?.push({ start: summaryRow, end: summaryRow + 1, act: openAct });
			for (const span of pillSpans) {
				if (span.start + span.width <= maxPillCol) {
					outHits?.push({
						start: summaryRow,
						end: summaryRow + 1,
						col: 2 + span.start,
						width: span.width,
						act: span.act,
					});
				}
			}
		}
	}
	if (error) for (const row of wrap(theme.fg("error", error), inner)) lines.push(`  ${row}`);
	return lines;
}

// ─── The open field ─────────────────────────────────────────────────────────

/** The open field's label, wrapped under the focus pointer so a long question stays readable in full. */
function labelLines(theme: Theme, field: FormField, view: View, width: number): string[] {
	const pointer = view.focused ? theme.fg("accent", "❯ ") : "  ";
	let label = styled(theme, field.label, view.focused ? "accent" : "text");
	if (field.required) label += theme.fg("error", " *");
	if (field.kind === "text" && field.type === "number" && (field.min !== undefined || field.max !== undefined)) {
		const range =
			field.min !== undefined && field.max !== undefined
				? `${field.min}–${field.max}`
				: field.min !== undefined
					? `≥ ${field.min}`
					: `≤ ${field.max}`;
		label += theme.fg("dim", `  ${range}`);
	}
	const rows = wrap(label, Math.max(1, width - 2));
	if (rows.length === 0) return [clip(pointer, width)];
	return rows.map((row, i) => clip(`${i === 0 ? pointer : "  "}${row}`, width));
}

function optionRows(
	theme: Theme,
	model: HtmlFormModel,
	index: number,
	field: ChoiceField,
	view: View,
	width: number,
	column: Column,
	layouts: TextareaLayouts,
): void {
	const answer = model.answer(index);
	const rows = model.rows(index);
	const lines = column.lines;
	for (const row of rows) {
		const rowStart = lines.length;
		const itemKey = row === OTHER_ROW ? `choice:${index}:other` : `choice:${index}:${row}`;
		const hovered = view.hoveredItem === itemKey;
		const selected = view.focused && view.row === row;
		if (selected) column.focusStart = lines.length;
		/** The row after the Other box's caret, kept in view while it is edited. */
		let caretEnd: number | undefined;
		const cursor = selected ? theme.fg("accent", "❯ ") : "  ";
		if (row === OTHER_ROW) {
			const checked = answer.otherChosen;
			const editing = view.row === OTHER_ROW && view.active === index;
			// Chosen only counts once something is typed.
			const on = checked && answer.other.text.trim() !== "";
			const glyph = field.multi ? (on ? "☑" : "☐") : on ? "◉" : "○";
			const label = theme.fg(selected || hovered ? "accent" : on ? "muted" : "text", "Other: ");
			const head = `${cursor}${theme.fg(on ? "success" : "dim", glyph)} ${label}`;
			if (editing) {
				// Too narrow after the label: the answer goes under it, indented like a note.
				const below = width - visibleWidth(head) < OTHER_INLINE_MIN;
				if (below) lines.push(clip(head, width));
				const indent = below ? Math.min(4, Math.max(0, width - 3)) : visibleWidth(head);
				const other = caretRows(
					theme,
					layouts,
					answer.other.text,
					answer.other.cursor,
					width - indent,
					view.drawCaret,
					"type your own",
					model.vim({ kind: "other", field: index })?.selection(),
					answer.document,
				);
				column.caret = { line: lines.length + other.caret.row, col: indent + other.caret.col };
				caretEnd = lines.length + other.caret.row + 1;
				other.rows.forEach((text, i) => lines.push(`${i === 0 && !below ? head : spaces(indent)}${text}`));
			} else {
				const text = answer.other.text
					? theme.fg(
							on ? "muted" : "text",
							chipText(theme, answer.other.text.replaceAll("\n", " "), answer.document),
						)
					: theme.fg("dim", "type your own");
				lines.push(truncate(head + text, width, "…"));
			}
		} else {
			const option = field.options[row]!;
			const checked = answer.checked.has(row);
			const glyph = field.multi ? (checked ? "☑" : "☐") : checked ? "◉" : "○";
			// A submitted note, or a draft on an unchosen option.
			const marker = !answer.notes.has(row)
				? ""
				: checked
					? theme.fg("success", "  ✎ note")
					: theme.fg("dim", "  ✎ draft");
			// Long labels wrap under themselves.
			const color = selected || hovered ? "accent" : checked ? "muted" : "text";
			const flat = option.label.map(span => ({ text: span.text.replaceAll("\n", " "), style: span.style }));
			const wrapped = wrap(styled(theme, flat, color), Math.max(1, width - 4 - visibleWidth(marker)));
			wrapped.forEach((part, i) => {
				const head = i === 0 ? `${cursor}${theme.fg(checked ? "success" : "dim", glyph)} ` : "    ";
				lines.push(truncate(`${head}${part}${i === wrapped.length - 1 ? marker : ""}`, width, "…"));
			});
		}
		const rowEnd = lines.length;
		if (hovered) {
			for (let r = rowStart; r < rowEnd; r++) {
				lines[r] = fillRow(theme, "selectedBg", truncate(lines[r]!, width, ""), width);
			}
		}
		column.hits.push({
			start: rowStart,
			end: rowEnd,
			item: itemKey,
			target: { kind: "choice", field: index, row },
		});
		if (selected) column.focusEnd = caretEnd ?? lines.length;
		if (view.note && view.note.field === index && view.note.option === row) {
			const label = flattenLine(spansText(field.options[row]!.label));
			lines.push(clip(`    ${theme.fg("muted", `Note for ${label} · ${noteEditHint(model)}`)}`, width));
			const note = appendWrappedEditorRows(lines, theme, view.note, width, layouts, view.drawCaret);
			column.focusEnd = note.end;
			column.caret = note.caret;
		}
	}
}

function dropdownRows(
	theme: Theme,
	model: HtmlFormModel,
	index: number,
	field: ChoiceField,
	view: View,
	width: number,
	space: number,
	at: number,
): { rows: string[]; hits: FormColumnHit[] } {
	const chosen = [...model.answer(index).checked][0];
	const answer = model.answer(index);
	const labelOf = (i: number): string => flattenLine(spansText(field.options[i]!.label));
	const markerOf = (i: number): string =>
		answer.notes.has(i) ? (answer.checked.has(i) ? "  ✎ note" : "  ✎ draft") : "";
	const natural = Math.max(...field.options.map((_, i) => visibleWidth(labelOf(i)) + visibleWidth(markerOf(i))));
	const boxWidth = Math.min(natural + 8, Math.max(8, width - 2 - DROPDOWN_RIGHT_MARGIN));
	const inside = boxWidth - 4;
	const count = field.options.length;
	const visible = Math.max(1, Math.min(count, space - 2));
	const highlight = view.dropdown ?? 0;
	let start = Math.max(0, Math.min(highlight - visible + 1, count - visible));
	if (highlight < start) start = highlight;
	const up = start > 0;
	const down = start + visible < count;
	const edge = (left: string, arrow: string, right: string): string =>
		theme.fg(
			"accent",
			`${left}${arrow ? `─${arrow}${"─".repeat(Math.max(0, boxWidth - 4))}` : "─".repeat(Math.max(0, boxWidth - 2))}${right}`,
		);
	const out = [`  ${edge("╭", up ? "↑" : "", "╮")}`];
	const hits: FormColumnHit[] = [];
	for (let i = start; i < start + visible; i++) {
		const itemKey = `dropdown:${index}:${i}`;
		const disabled = field.options[i]!.disabled;
		const hovered = !disabled && view.hoveredItem === itemKey;
		const selected = i === highlight;
		const pointer = selected ? "❯ " : "  ";
		const tick = i === chosen ? theme.fg("success", "✓") : " ";
		const room = Math.max(1, inside - 4);
		const marker = markerOf(i);
		const text = truncate(labelOf(i), Math.max(1, room - visibleWidth(marker)), "…");
		const innerBody = `${theme.fg(selected || hovered ? "accent" : disabled ? "dim" : "text", `${pointer}${text}`)}${theme.fg(answer.checked.has(i) ? "success" : "dim", marker)}${" ".repeat(Math.max(0, room - visibleWidth(text) - visibleWidth(marker)))}`;
		const cell = hovered ? fillRow(theme, "selectedBg", `${innerBody} ${tick}`, 0) : `${innerBody} ${tick}`;
		const rowLine = at + out.length;
		out.push(`  ${theme.fg("accent", "│ ")}${cell}${theme.fg("accent", " │")}`);
		if (!disabled) {
			hits.push({
				start: rowLine,
				end: rowLine + 1,
				col: 2,
				width: boxWidth,
				item: itemKey,
				target: { kind: "dropdown", field: index, option: i },
			});
		}
	}
	out.push(`  ${edge("╰", down ? "↓" : "", "╯")}`);
	hits.unshift({
		start: at,
		end: at + out.length,
		col: 2,
		width: boxWidth,
		item: "dropdown-box",
		target: { kind: "dropdown-box" },
	});
	return { rows: out, hits };
}

/** Text columns past the editor gutter, leaving one cell for the caret at row end. */
function editorWrapWidth(width: number, indent = 4): number {
	return Math.max(1, width - indent - 1);
}

/** One paint's textarea layouts by wrap width, then text: a paint builds the column several times. */
type TextareaLayouts = Map<number, Map<string, EditorRow[]>>;

function textareaRows(layouts: TextareaLayouts, text: string, wrap: number): EditorRow[] {
	let byText = layouts.get(wrap);
	if (!byText) layouts.set(wrap, (byText = new Map()));
	let rows = byText.get(text);
	if (!rows) byText.set(text, (rows = layoutText(text, wrap)));
	return rows;
}

function openFieldLines(
	theme: Theme,
	model: HtmlFormModel,
	index: number,
	view: View,
	width: number,
	column: Column,
	layouts: TextareaLayouts,
): void {
	const field = model.field(index);
	const lines = column.lines;
	const error = model.error(index);
	column.focusStart = lines.length;
	if (field.kind === "choice" && !isDropdown(field)) {
		if (field.label.length > 0) lines.push(...labelLines(theme, field, view, width));
		optionRows(theme, model, index, field, view, width, column, layouts);
	} else if (field.kind === "choice") {
		lines.push(...labelLines(theme, field, view, width));
		const chosen = [...model.answer(index).checked][0] ?? 0;
		const bar = view.focused ? theme.fg("accent", "│") : theme.fg("dim", "│");
		const counter = `  ${chosen + 1}/${field.options.length}`;
		const room = Math.max(1, width - 4 - 4 - counter.length);
		const shown = truncate(flattenLine(spansText(field.options[chosen]!.label)), room, "…");
		const value = `${theme.fg("accent", "‹ ")}${theme.fg("accent", shown)}${theme.fg("accent", " ›")}${theme.fg("dim", counter)}`;
		const triggerItem = `dropdown-toggle:${index}`;
		const triggerLine = truncate(`  ${bar} ${value}`, width, "…");
		const triggerRow = lines.length;
		lines.push(view.hoveredItem === triggerItem ? fillRow(theme, "selectedBg", triggerLine, width) : triggerLine);
		column.hits.push({
			start: triggerRow,
			end: triggerRow + 1,
			item: triggerItem,
			target: { kind: "dropdown-toggle", field: index },
		});
		column.focusEnd = lines.length;
		if (view.note && view.note.field === index) {
			const label = flattenLine(spansText(field.options[view.note.option]!.label));
			const rows = [clip(`    ${theme.fg("muted", `Note for ${label} · ${noteEditHint(model)}`)}`, width)];
			const note = appendWrappedEditorRows(rows, theme, view.note, width, layouts, view.drawCaret);
			column.focusEnd = lines.length + note.end;
			column.caret = { line: lines.length + note.caret.line, col: note.caret.col };
			column.overlay = { at: lines.length, rows };
		} else if (view.dropdown !== undefined) column.overlay = { at: lines.length, rows: [] };
	} else {
		lines.push(...labelLines(theme, field, view, width));
		const textStart = lines.length;
		const answer = model.answer(index);
		const bar = view.focused ? theme.fg("accent", "│") : theme.fg("dim", "│");
		if (field.multiline) {
			const text = answer.text.text;
			const cursor = answer.text.cursor;
			const room = Math.max(1, width - 4);
			const rows = textareaRows(layouts, text, editorWrapWidth(width));
			const caretRow = rowOf(rows, cursor);
			const shown = Math.max(4, rows.length);
			for (let r = 0; r < shown; r++) {
				const row = rows[r];
				const onCaret = r === caretRow;
				let content = row
					? paintEditorRow(
							theme,
							text,
							row,
							onCaret && view.focused && view.drawCaret ? cursor : undefined,
							answer.document,
						)
					: theme.fgResolved("text", "");
				if (onCaret) column.caret = { line: lines.length, col: 4 + (row ? caretColumn(text, row, cursor) : 0) };
				if (r === 0 && text === "") {
					// The placeholder sits at the right edge, a cell in from it; it goes when it does not fit.
					const placeholder = field.placeholder ?? "";
					const gap = room - 1 - visibleWidth(placeholder);
					const caret = view.drawCaret ? "▏" : " ";
					content = theme.fgResolved("text", `${caret}${gap >= 1 ? `${" ".repeat(gap)}${placeholder}` : ""}`);
				}
				lines.push(truncate(`  ${bar} ${content}`, width, "…"));
				// A textarea taller than the box scrolls to the caret's row.
				if (r === caretRow) column.focusEnd = lines.length;
			}
		} else {
			// Too narrow to leave 3 cells (a wide character and the end caret), the bar gives up its indent.
			const head = `${width < 7 ? "" : "  "}${bar} `;
			const indent = visibleWidth(head);
			const room = width - indent;
			if (room <= 0) lines.push(clip(head, width));
			else {
				let { text, cursor } = answer.text;
				let selection = model.vim({ kind: "text", field: index })?.selection();
				if (field.type === "password") {
					// One bullet per code point: map UTF-16 offsets onto the mask.
					const masked = (offset: number) => Array.from(text.slice(0, offset)).length;
					cursor = masked(cursor);
					if (selection) selection = { from: masked(selection.from), to: masked(selection.to) };
					text = "•".repeat(Array.from(text).length);
				}
				const placeholder = field.placeholder || undefined;
				const box = caretRows(
					theme,
					layouts,
					text,
					cursor,
					room,
					view.drawCaret,
					placeholder,
					selection,
					field.type === "password" ? undefined : answer.document,
				);
				column.caret = { line: lines.length + box.caret.row, col: indent + box.caret.col };
				for (const row of box.rows) lines.push(head + row);
			}
		}
		column.hits.push({
			start: textStart,
			end: lines.length,
			item: `text:${index}`,
			target: { kind: "text", field: index },
		});
		if (error) lines.push(clip(`    ${theme.fg("error", error)}`, width));
	}
	if (field.kind === "choice" && error)
		for (const row of wrap(theme.fg("error", error), Math.max(1, width - 4))) lines.push(`    ${row}`);
	column.focusEnd = Math.max(column.focusEnd, column.focusStart + 1);
}

// ─── The column ─────────────────────────────────────────────────────────────

function buildColumn(
	cx: PaintContext,
	look: HtmlFormLook,
	view: View,
	width: number,
	layouts: TextareaLayouts,
): Column {
	const theme = cx.theme;
	const model = look.model;
	const { intro, groups } = model.layout;
	const column: Column = {
		lines: [],
		hits: [],
		fields: new Map(),
		groupStart: 0,
		groupEnd: 0,
		focusStart: 0,
		focusEnd: 0,
	};
	const lines = column.lines;
	const focused = typeof view.active === "number" ? model.field(view.active) : undefined;
	/** A blank row under the rows before the next ones (none when `tight`). */
	const part = (tight = false): void => {
		if (lines.length > 0 && !tight) lines.push("");
	};
	const emitParts = (parts: readonly FormPart[]): void => {
		for (const { section: s, start, end } of parts) {
			const section = model.form.sections[s]!;
			// A title keeps the block after it under it; a short text block right before a field, that field.
			let keep: "title" | "caption" | undefined;
			if (start === 0 && section.title.length > 0) {
				part();
				lines.push(...wrap(theme.style("strong", styled(theme, section.title, "text")), width));
				keep = "title";
			}
			for (let at = start; at < end; at++) {
				const block = section.blocks[at]!;
				if (block.kind !== "field") {
					if (isFoldCaption(section.blocks, at, focused, field => model.questions.get(field))) continue;
					const rows = blockLines(
						cx,
						block,
						width,
						look.media?.get(`c${s}.${at}`),
						pictureRowLimit(look.terminalRows),
					);
					part(keep === "title");
					lines.push(...rows);
					keep = block.kind === "text" && rows.length <= CAPTION_MAX_ROWS ? "caption" : undefined;
					continue;
				}
				part(keep !== undefined);
				keep = undefined;
				const index = model.form.fields.indexOf(block.field);
				const start = lines.length;
				if (block.field === focused) openFieldLines(theme, model, index, view, width, column, layouts);
				else lines.push(...foldLines(theme, model, index, width, view, column.hits, lines.length));
				column.fields.set(index, { start, end: lines.length });
			}
		}
	};
	emitParts(intro);
	for (const group of groups) {
		if (typeof view.active !== "number" || !group.fields.includes(view.active)) {
			for (const index of group.fields) {
				part();
				lines.push(...foldLines(theme, model, index, width, view, column.hits, lines.length));
			}
			continue;
		}
		const before = lines.length;
		emitParts(group.parts);
		column.groupEnd = lines.length;
		// The first group's head is the intro's too.
		column.groupStart = group.index === 0 || before === 0 ? 0 : before + 1;
	}
	lines.push("");
	const errors = model.errorCount();
	const submitFocused = view.active === "submit" && view.focused;
	if (view.active === "submit") column.groupStart = column.focusStart = lines.length;
	const fix = errors > 0 ? theme.fg("error", `  ${errors} flagged`) : "";
	// Submit, then a form's actions and Cancel in ←/→ order; the one Enter presses is highlighted while focused.
	const pressed = model.pressed();
	const entries = model.actions.length > 0 ? [undefined, ...model.actions, CANCEL_ENTRY] : [undefined];
	const buttonsRow = lines.length;
	const buttonEntries = entries.map(entry => {
		const label = entry?.label ?? "Submit";
		const act = entry === CANCEL_ENTRY ? "cancel" : entry ? `${ACTION_ACT}${entry.id}` : "submit";
		const hovered = !view.note && view.hoveredAct === act;
		const styledBtn =
			submitFocused && entry === pressed
				? theme.style("strong", theme.fg("accent", `❯ ${label}`))
				: theme.fg(hovered ? "accent" : "muted", `  ${label}`);
		return { act, hovered, styledBtn, width: visibleWidth(styledBtn) };
	});
	const fullButtonsWidth = buttonEntries.reduce((sum, entry, idx) => sum + (idx > 0 ? 2 : 0) + entry.width, 0);
	const fullRowWidth = fullButtonsWidth + visibleWidth(fix);
	const maxBtnCol = fullRowWidth > width ? Math.max(0, width - visibleWidth("…")) : width;
	let btnCol = 0;
	const buttons = buttonEntries
		.map((entry, idx) => {
			if (idx > 0) btnCol += 2;
			const visible = !view.note && btnCol + entry.width <= maxBtnCol;
			if (visible) {
				column.hits.push({
					start: buttonsRow,
					end: buttonsRow + 1,
					col: btnCol,
					width: entry.width,
					act: entry.act,
				});
			}
			btnCol += entry.width;
			return visible && entry.hovered ? fillRow(theme, "selectedBg", entry.styledBtn, 0) : entry.styledBtn;
		})
		.join("  ");
	lines.push(truncate(`${buttons}${fix}`, width, "…"));
	if (view.active === "submit") column.groupEnd = column.focusEnd = lines.length;
	// Apply the note at its overlay position before counting rows. The picker itself needs the viewport height.
	if (column.overlay) {
		const { at, rows } = column.overlay;
		for (let i = 0; i < rows.length; i++) lines[at + i] = rows[i]!;
	}
	return column;
}

/**
 * A raw CR is stripped by the terminal writer and a tab jumps to the next stop; a space keeps
 * each one's caret cell and UTF-16 offset.
 */
const NOTE_CONTROL = /[\r\t]/g;

/** Prepare a caret-relative excerpt once per paint, without changing the draft or its offsets. */
function noteDisplayLine({ text, cursor }: LineState, document?: AtomDocument): NoteDisplayLine {
	if (text.length <= NOTE_LAYOUT_LIMIT)
		return { text: text.replace(NOTE_CONTROL, " "), cursor, omittedBefore: false, omittedAfter: false, document };

	// Keep the excerpt fixed as the caret moves within a page.
	const stride = NOTE_LAYOUT_LIMIT / 2;
	const start = Math.max(0, Math.floor(cursor / stride) * stride - stride / 2);
	const end = Math.min(text.length, start + NOTE_LAYOUT_LIMIT);
	const omittedBefore = start > 0;
	const omittedAfter = end < text.length;
	const sample = text.slice(start, end);
	const at = cursor - start;
	const segments = segmentGraphemes(sample);
	// Drop possibly clipped graphemes; if that would lose the caret, give it a visible cell.
	const from = omittedBefore ? segments.containing(0)!.segment.length : 0;
	const to = omittedAfter ? segments.containing(sample.length - 1)!.index : sample.length;
	if (from >= to || at < from || (omittedAfter && at >= to))
		return { text: "…", cursor: 0, omittedBefore, omittedAfter };

	return {
		text: sample.slice(from, to).replace(NOTE_CONTROL, " "),
		cursor: at - from,
		omittedBefore,
		omittedAfter,
		document,
		offset: start + from,
	};
}

function currentView(model: HtmlFormModel, drawCaret: boolean): View {
	const note = model.note();
	return {
		active: model.active(),
		row: model.row(),
		dropdown: model.dropdown(),
		note: note ? { field: note.field, option: note.option, ...noteDisplayLine(note.line, note.document) } : undefined,
		focused: model.focused(),
		drawCaret,
	};
}

/** The tallest column any field could open (each opened as it would be now). */
function tallest(cx: PaintContext, look: HtmlFormLook, width: number, current: View, layouts: TextareaLayouts): number {
	const plain: View = { ...current, hoveredItem: undefined, hoveredAct: undefined };
	let max = buildColumn(cx, look, plain, width, layouts).lines.length;
	const views: View[] = [{ ...plain, active: "submit", dropdown: undefined, note: undefined }];
	look.model.fields.forEach((_, index) => {
		const rows = look.model.rows(index);
		// An Other answer wraps only while it is edited, so measure the field with it open.
		const row = rows.includes(OTHER_ROW) ? OTHER_ROW : (rows[0] ?? 0);
		views.push({ ...plain, active: index, row, dropdown: undefined, note: undefined });
	});
	for (const view of views) max = Math.max(max, buildColumn(cx, look, view, width, layouts).lines.length);
	return max;
}

function title(look: HtmlFormLook): string {
	const progress = look.model.progress();
	const head = `${look.title ?? "Ask"}${progress ? ` · ${progress}` : ""}`;
	return look.remaining === undefined ? head : `${head} (${Math.ceil(look.remaining / 1000)}s)`;
}

function paintHtmlForm(node: UiNode, cx: PaintContext): Block {
	const look = (node.props() as { term?: HtmlFormLook }).term;
	if (!look || cx.width < 8) return { rows: [] };
	const theme = cx.theme;
	const model = look.model;
	if (model.hidden()) {
		const total = model.fields.length;
		const active = model.active();
		const question = active === "submit" ? model.question(0) : model.question(active);
		return {
			rows: [hiddenAskRow(cx, title(look), `${flattenLine(question)}${total > 1 ? ` (+${total - 1} more)` : ""}`)],
			hits: [
				{
					row: 0,
					col: 0,
					width: cx.width,
					height: 1,
					node,
					item: "unhide",
					data: { kind: "unhide" } satisfies FormHitTarget,
				},
			],
		};
	}
	const inner = cx.width - 4;
	const hover = cx.hovered(node);
	const baseView = currentView(model, !look.terminalCursor);
	const dropdownHoverItem =
		hover?.item !== undefined && (hover.item.startsWith("dropdown:") || hover.item.startsWith("dropdown-toggle:"))
			? hover.item
			: undefined;
	const view: View = {
		...baseView,
		hoveredItem: baseView.note ? undefined : baseView.dropdown !== undefined ? dropdownHoverItem : hover?.item,
		hoveredAct: baseView.note || baseView.dropdown !== undefined ? undefined : hover?.act,
	};
	const skip = look.skipNotice
		? wrap(theme.fg("warning", `${theme.symbols.symbol("status.warning")} ${flattenLine(look.skipNotice)}`), inner)
		: [];
	// At most HEIGHT_RATIO of the terminal, and no taller than the rows the rest of the dock leaves (`cx.height`, set
	// when the dock would outgrow the screen): rows past the screen's top could never be scrolled to.
	const limit = Math.max(
		1,
		Math.min(Math.floor(look.terminalRows * HEIGHT_RATIO), cx.height ?? Infinity) - CHROME_ROWS,
	);
	const layouts: TextareaLayouts = new Map();
	let column = buildColumn(cx, look, view, inner, layouts);
	const body = Math.min(tallest(cx, look, inner, view, layouts), limit);
	// A warning must leave at least one row for the form itself.
	skip.length = Math.min(skip.length, Math.max(0, body - 1));
	// The notice takes its rows from the body, so measure the column against what it leaves.
	let rows = body - skip.length;
	const overflow = column.lines.length > rows;
	if (overflow) {
		column = buildColumn(cx, look, view, inner - 1, layouts);
		// Narrower, an answer can move under its label and the column get shorter: the card keeps its height.
		rows = Math.max(body, Math.min(tallest(cx, look, inner - 1, view, layouts), limit)) - skip.length;
	}
	// Up/Down in a textarea step through the rows drawn here.
	model.wrapWidth = editorWrapWidth(overflow ? inner - 1 : inner);
	const lines = column.lines;
	// Only the picker waits for the viewport height; a note's rows were already written in buildColumn.
	const overlayHits: FormColumnHit[] = [];
	if (column.overlay && !view.note && view.dropdown !== undefined && typeof view.active === "number") {
		const at = column.overlay.at;
		const space = Math.max(3, rows - at);
		const field = model.field(view.active) as ChoiceField;
		const picker = dropdownRows(theme, model, view.active, field, view, overflow ? inner - 1 : inner, space, at);
		picker.rows.forEach((row, i) => {
			lines[at + i] = row;
		});
		overlayHits.push(...picker.hits);
	}
	const maxOffset = Math.max(0, lines.length - rows);
	// Anchor the open group's top when it fits with the highlight; else the highlight on top
	// (a note under it: the note on the bottom), then scroll toward the neighbouring fields or group edges.
	let anchor =
		column.focusEnd - column.groupStart <= rows
			? column.groupStart
			: column.focusEnd - column.focusStart <= 1
				? column.focusStart
				: column.focusEnd - rows;
	// The open box's caret row stays in view, so the terminal cursor (and an IME's text) lands in it.
	if (column.caret) anchor = Math.min(Math.max(anchor, column.caret.line - rows + 1), column.caret.line);
	anchor = Math.max(0, Math.min(anchor, maxOffset));
	let boundaryUp = column.groupStart;
	let boundaryDown = column.groupEnd;
	const active = view.active;
	if (typeof active === "number") {
		const group = model.layout.groups.find(g => g.fields.includes(active));
		const activeAt = group?.fields.indexOf(active) ?? -1;
		const previous = group?.fields.findLast((index, at) => at < activeAt && model.reachable(index));
		const next = group?.fields.find((index, at) => at > activeAt && model.reachable(index));
		if (previous !== undefined) boundaryUp = column.fields.get(previous)?.end ?? boundaryUp;
		if (next !== undefined) boundaryDown = column.fields.get(next)?.start ?? boundaryDown;
	}
	const above = Math.max(0, anchor - boundaryUp);
	const below = Math.max(0, Math.min(boundaryDown, lines.length) - (anchor + rows));
	const maxAbove = anchor;
	const maxBelow = maxOffset - anchor;
	const upReveal = anchor + rows - column.focusEnd;
	const downReveal = column.focusStart - anchor;
	const clampUp = model.freeScroll ? maxAbove : above;
	const clampDown = model.freeScroll ? maxBelow : below;
	const offset = anchor - Math.max(-clampDown, Math.min(model.scroll(), clampUp));
	model.painted = {
		active: view.active,
		row: view.row,
		offset,
		anchor,
		above,
		below,
		maxAbove,
		maxBelow,
		upReveal,
		downReveal,
	};
	const content: string[] = [];
	const scrolls = lines.length > rows;
	const thumb = scrolls ? Math.max(1, Math.floor((rows * rows) / lines.length)) : 0;
	const thumbAt = scrolls ? Math.round((offset / Math.max(1, maxOffset)) * (rows - thumb)) : 0;
	for (let i = 0; i < rows; i++) {
		const line = lines[offset + i] ?? "";
		if (!scrolls) content.push(line);
		else {
			const bar = i >= thumbAt && i < thumbAt + thumb ? theme.fg("accent", "█") : theme.fg("muted", "│");
			content.push(`${padTo(truncate(line, inner - 1, ""), inner - 1)}${bar}`);
		}
	}
	content.push(...skip);
	const omissions = `${view.note?.omittedBefore ? "‹" : ""}${view.note?.omittedAfter ? "›" : ""}`;
	const head = title(look);
	// The caret as the hardware cursor: past the top border, past `│ ` on its row, and left of a scroll bar. Only
	// while the form holds the keys and the card the terminal's focus: an overlay holding them keeps its own cursor.
	const caret = view.focused && cx.focused(node) ? column.caret : undefined;
	const caretAt = caret ? caret.line - offset : -1;
	const cursor =
		caret && caretAt >= 0 && caretAt < rows
			? { row: 1 + caretAt, col: 2 + Math.min(caret.col, inner - 1 - Number(scrolls)) }
			: undefined;
	const box = boxRows(theme, omissions ? `${omissions} ${head}` : head, content, cx.width);
	const hitWidth = scrolls ? inner - 1 : inner;
	const hits: Hit[] = [{ row: 0, col: 0, width: cx.width, height: box.length, node, maxOffset }];
	const visibleHits = view.note
		? []
		: view.dropdown !== undefined
			? [...column.hits.filter(entry => entry.target?.kind === "dropdown-toggle"), ...overlayHits]
			: column.hits;
	for (const entry of visibleHits) {
		const start = Math.max(entry.start, offset);
		const end = Math.min(entry.end, offset + rows);
		if (start >= end) continue;
		const row = 1 + (start - offset);
		const height = end - start;
		const col = entry.col === undefined ? 2 : 2 + entry.col;
		const width =
			entry.width === undefined ? hitWidth : Math.min(entry.width, Math.max(0, hitWidth - (entry.col ?? 0)));
		if (width <= 0) continue;
		hits.push({
			row,
			col,
			width,
			height,
			node,
			maxOffset,
			...(entry.item === undefined ? {} : { item: entry.item }),
			...(entry.act === undefined ? {} : { act: entry.act }),
			...(entry.target === undefined ? {} : { data: entry.target }),
		});
	}
	return {
		rows: box,
		hits,
		...(cursor ? { cursor } : {}),
	};
}

/** A hidden (alt+h) ask card's one row: `title hidden: summary · ⌥H/⏎ show · ⎋ composer`. */
export function hiddenAskRow(cx: PaintContext, title: string, summary: string): string {
	const theme = cx.theme;
	const head = theme.fg("accent", `${title} hidden:`);
	const show = `${bindingGlyph("app.ask.hide", "alt+h")}/${bindingGlyph("tui.select.confirm", "enter")}`;
	const hint = theme.fg("dim", ` · ${show} show · ${bindingGlyph("tui.select.cancel", "escape")} composer`);
	const room = Math.max(1, cx.width - visibleWidth(head) - 1 - visibleWidth(hint));
	return truncate(`${head} ${theme.fg("muted", truncate(summary, room, "…"))}${hint}`, cx.width, "…");
}

defineAskCardLook("omp.html-form", paintHtmlForm);

defineAskCardMouse("omp.html-form", (node, mouse, _at, cx, hit) => {
	const look = (node.props() as { term?: HtmlFormLook }).term;
	const model = look?.model;
	if (!model) return true;
	const step = wheelStep(mouse);
	if (step !== 0) {
		look.onInteract?.();
		model.wheel(step, hit.maxOffset ?? 0);
		return true;
	}
	if (mouse.action === "press" && mouse.button === "left") {
		look.onInteract?.();
		const target = hit.data as FormHitTarget | undefined;
		if (target?.kind === "unhide") {
			model.hidden.set(false);
			model.claimKeys();
			return true;
		}
		if (target?.kind === "dropdown-box") {
			model.claimKeys();
			return true;
		}
		if (target?.kind === "dropdown") {
			model.pickDropdown(target.field, target.option);
			return true;
		}
		if (target?.kind === "dropdown-toggle") {
			model.toggleDropdown(target.field);
			return true;
		}
		if (untrack(model.dropdown) !== undefined) {
			model.dropdown.set(undefined);
			model.claimKeys();
			return true;
		}
		if (target?.kind === "choice") {
			model.select(target.field, target.row, false);
			return true;
		}
		if (target?.kind === "text") {
			model.claimKeys();
			if (untrack(model.active) !== target.field) model.open(target.field);
			return true;
		}
		if (hit.act) {
			cx.emit({ type: "action", key: cx.keypath, act: hit.act, mods: mouse.mods });
			return true;
		}
		model.claimKeys();
		return true;
	}
	return true;
});
