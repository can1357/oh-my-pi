/**
 * The annotation review's terminal face: a rounded box titled "Code Review"
 * (or "Annotate Text") holding the file rail beside the current file's
 * header and its scrolled lines (notes as callouts above their line, file
 * and whole-text notes on top), then the review mode and the actions, then
 * the key hints, the note editor or the note chooser.
 */
import { renderSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { padTo, replaceTabs, sliceColumns, truncate, visibleWidth, wrap, wrapChars } from "@oh-my-pi/pi-tui/text/width";
import { BG_DEFAULT, bgSgr } from "@oh-my-pi/pi-tui/theme/color";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { mixHex } from "@oh-my-pi/pi-utils/color";
import type { ReviewDiffFile } from "../../../extensibility/custom-commands/bundled/annotate/annotation-types";
import { canvasHex, withBg } from "../../styles/apps/git/colors";
import {
	type AnnotationReviewModel,
	DISCARD_ANNOTATIONS_ACTION,
	fileLabel,
	isSourceRow,
} from "./annotation-review-model";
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

/** The face at one width. */
export interface AnnotationFrame {
	readonly rows: string[];
	/** Rows the lines get. */
	readonly bodyRows: number;
	readonly maxOffset: number;
	/** The scroll this face shows (the stored one, clamped and following the cursor). */
	readonly offset: number;
	/** First body row of each source line. */
	readonly rowBySource: readonly number[];
}

const GUTTER = 2;
const RAIL_MIN_WIDTH = 64;
const RAIL_MIN_BODY = 40;

/** Status text on one line: controls blanked, spaces collapsed. */
export function statusText(text: string): string {
	return sanitizeText(text)
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

function railWidth(width: number): number {
	return Math.max(18, Math.min(32, Math.round(width * 0.28)));
}

/** Whether the file rail fits a face `width` wide. */
export function canShowRail(width: number): boolean {
	return width >= RAIL_MIN_WIDTH && width - railWidth(width) - 7 >= RAIL_MIN_BODY;
}

/** `text` padded or cut to exactly `width` cells. */
function fit(text: string, width: number): string {
	if (width <= 0) return "";
	return padTo(truncate(text, width, "…"), width);
}

interface Body {
	readonly lines: string[];
	readonly rowBySource: number[];
}

/** The lines of the file or text under review: whole notes on top, line notes above their line. */
function sourceBody(model: AnnotationReviewModel, width: number, cursor: number, theme: Theme): Body {
	const lines: string[] = [];
	const rowBySource: number[] = [];
	const text = model.textSource !== undefined;
	const file = model.currentFile();
	if (!text && !file) return { lines: [theme.fg("dim", "No reviewable files")], rowBySource };
	const notes: readonly { readonly sourceIndex: number; readonly annotation: { scope: string; note: string } }[] = text
		? model.textNotes
		: model.notes.filter(entry => entry.fileIndex === model.fileIndex);
	for (const entry of notes) {
		if (entry.annotation.scope === (text ? "text" : "file"))
			lines.push(...callout(theme, entry.annotation.note, width, text ? "text note" : "file note"));
	}
	const syntax = model.sourceSyntax();
	const nav = theme.symbols.symbol("nav.cursor");
	/** Source line `sourceIndex` wrapped `room` wide, each row drawn by `draw`. */
	const addSource = (
		sourceIndex: number,
		source: string,
		room: number,
		draw: (piece: string, first: boolean, gutter: string, selected: boolean) => string,
	) => {
		for (const entry of notes) {
			if (entry.sourceIndex === sourceIndex && entry.annotation.scope === "line")
				lines.push(...callout(theme, entry.annotation.note, width));
		}
		rowBySource[sourceIndex] = lines.length;
		const selected = model.focus === "diff" && sourceIndex === cursor;
		const pieces = wrapChars(source, Math.max(1, room));
		(pieces.length > 0 ? pieces : [""]).forEach((piece, i) => {
			const gutter = selected && i === 0 ? fit(`${nav} `, GUTTER) : " ".repeat(GUTTER);
			lines.push(draw(piece, i === 0, gutter, selected));
		});
	};

	if (!file) {
		model.textLines.forEach((source, sourceIndex) => {
			const highlighted = syntax?.[sourceIndex];
			const shown = highlighted === undefined ? replaceTabs(sanitizeText(source)) : renderSpans(highlighted, theme);
			addSource(sourceIndex, shown, width - GUTTER, (piece, _first, gutter, selected) => {
				const line = fit(`${gutter}${piece}`, width);
				return selected ? theme.bg("selectedBg", line) : line;
			});
		});
		return { lines, rowBySource };
	}
	if (file.isBinary || file.rows.length === 0) {
		const notice = file.isBinary
			? "Binary diff; no annotatable source rows"
			: "No diff hunks; this may be a rename-only change";
		lines.push(theme.fg("dim", notice));
		return { lines, rowBySource };
	}
	const rowBackgrounds = new Map<string, string>();
	const diffBackground = (kind: "added" | "removed", selected: boolean): string => {
		const key = `${kind}:${selected}`;
		let background = rowBackgrounds.get(key);
		if (background === undefined) {
			const color = theme.hex(kind === "added" ? "toolDiffAdded" : "toolDiffRemoved");
			const base = selected ? theme.hex("selectedBg") : canvasHex(theme);
			background = bgSgr(mixHex(base, color, theme.dark ? 0.18 : 0.24), theme.depth);
			rowBackgrounds.set(key, background);
		}
		return background;
	};
	let sourceIndex = 0;
	for (const row of file.rows) {
		if (!isSourceRow(row)) {
			lines.push(
				truncate(theme.fg(row.kind === "hunk" ? "accent" : "dim", replaceTabs(sanitizeText(row.raw))), width, "…"),
			);
			continue;
		}
		const kind = row.kind;
		const number = kind === "removed" ? row.oldLine : (row.newLine ?? row.oldLine);
		const prefix = `${kind === "added" ? "+" : kind === "removed" ? "-" : " "}${String(number ?? "").padStart(4)} `;
		const color = kind === "added" ? "toolDiffAdded" : kind === "removed" ? "toolDiffRemoved" : "toolDiffContext";
		const highlighted = syntax?.[sourceIndex];
		const source =
			highlighted === undefined
				? replaceTabs(sanitizeText(row.content))
				: renderSpans(
						highlighted.map(span => (span.s === undefined ? { ...span, s: color } : span)),
						theme,
					);
		addSource(sourceIndex, source, width - GUTTER - prefix.length, (piece, first, gutter, selected) => {
			const lead = first ? theme.fg(color, prefix) : " ".repeat(prefix.length);
			const line = `${gutter}${lead}${highlighted === undefined ? theme.fg(color, piece) : piece}`;
			if (highlighted !== undefined && kind !== "context")
				return `${withBg(fit(line, width), diffBackground(kind, selected))}${BG_DEFAULT}`;
			return truncate(selected ? theme.bg("selectedBg", fit(line, width)) : line, width, "…");
		});
		sourceIndex++;
	}
	return { lines, rowBySource };
}

/** The source line resting at the top of the view (or its last line after paging to the end); the model scrolls by it too. */
export function viewportSource(
	rowBySource: readonly number[],
	top: number,
	rows: number,
	toEnd: boolean,
	max: number,
): number {
	const bottom = top + Math.max(0, rows - 1);
	let topSource = 0;
	let lastVisible = 0;
	for (let index = 1; index < rowBySource.length; index++) {
		const row = rowBySource[index];
		if (row === undefined || row > bottom) break;
		lastVisible = index;
		if (row <= top) topSource = index;
	}
	return toEnd && top >= max ? lastVisible : topSource;
}

/** ` +added/-removed` and the note count of file `index`. */
function fileBadge(model: AnnotationReviewModel, index: number): { change: string; count: number } {
	const file = model.files[index]!;
	return { change: ` +${file.linesAdded}/-${file.linesRemoved}`, count: model.noteCount(index) };
}

function header(model: AnnotationReviewModel, width: number, theme: Theme): string {
	if (model.textSource) {
		const count = model.textNotes.length;
		const suffix = count ? theme.fg("dim", `  ✎${count}`) : "";
		return truncate(`${theme.style("strong", statusText(model.textSource.label))}${suffix}`, width, "…");
	}
	const file = model.currentFile();
	if (!file) return theme.fg("dim", "No reviewable files");
	const { change, count } = fileBadge(model, model.fileIndex);
	const suffix = ` ${change}${count ? `  ✎${count}` : ""}`;
	return truncate(`${theme.style("strong", statusText(fileLabel(file)))}${theme.fg("dim", suffix)}`, width, "…");
}

function railRows(model: AnnotationReviewModel, rows: number, width: number, theme: Theme): string[] {
	const start = windowStart(model.fileIndex, model.files.length, rows);
	const focused = model.focus === "files";
	return Array.from({ length: rows }, (_, row) => {
		const index = start + row;
		const file = model.files[index];
		if (!file) return "";
		const selected = index === model.fileIndex;
		const { change, count } = fileBadge(model, index);
		const badge = theme.fg("dim", change) + (count ? theme.fg("warning", ` ✎${count}`) : "");
		const label = truncate(statusText(fileLabel(file)), Math.max(0, width - visibleWidth(badge) - 2), "…");
		const line = fit(`${selected ? (focused ? "› " : "▎ ") : "  "}${label}${badge}`, width);
		return selected && focused
			? theme.bg("selectedBg", theme.style("strong", line))
			: theme.fg(selected ? "accent" : "muted", line);
	});
}

function actionRows(model: AnnotationReviewModel, theme: Theme): string[] {
	const nav = theme.symbols.symbol("nav.cursor");
	return model.actions.map((action, index) => {
		const label = action === DISCARD_ANNOTATIONS_ACTION && model.discardArmed ? "Confirm: discard all notes" : action;
		const selected = index === model.actionIndex;
		const text = model.actionDisabled(index)
			? theme.fg("dim", label)
			: selected && model.focus === "actions"
				? theme.style("strong", theme.fg("accent", label))
				: theme.fg("text", label);
		return `${selected ? `${nav} ` : "  "}${text}`;
	});
}

/** Where a diff note sits: `file · file` or `file · old/new`. */
function diffLocation(file: ReviewDiffFile, scope: string, line: { oldLine?: number; newLine?: number }): string {
	return scope === "file"
		? `${fileLabel(file)} · file`
		: `${fileLabel(file)} · ${line.oldLine ?? "-"}/${line.newLine ?? "-"}`;
}

function noteLocation(model: AnnotationReviewModel, index: number): string {
	if (model.textSource) {
		const entry = model.textNotes[index];
		if (!entry) return "";
		const label = statusText(model.textSource.label);
		return entry.annotation.scope === "text" ? `${label} · text` : `${label} · line ${entry.annotation.line}`;
	}
	const entry = model.notes[index];
	if (!entry) return "";
	const annotation = entry.annotation;
	return diffLocation(model.files[entry.fileIndex]!, annotation.scope, annotation.scope === "file" ? {} : annotation);
}

function chooserRows(model: AnnotationReviewModel, width: number, maxRows: number, theme: Theme): string[] {
	const chooser = model.chooser!;
	if (maxRows <= 0) return [];
	const nav = theme.symbols.symbol("nav.cursor");
	const notes = model.textSource ? model.textNotes : model.notes;
	const entry = (index: number, position: number): string => {
		const annotation = notes[index]?.annotation;
		if (!annotation) return "";
		const marker = position === chooser.selected ? `${nav} ` : "  ";
		const note = statusText(annotation.note.split(/\r?\n/, 1)[0] ?? "");
		return fit(`${marker}${noteLocation(model, index)} · ${note}`, width);
	};
	const available = Number.isFinite(maxRows) ? Math.floor(maxRows) : Number.POSITIVE_INFINITY;
	if (available === 1) {
		const index = chooser.entries[chooser.selected];
		return index === undefined ? [] : [entry(index, chooser.selected)];
	}
	const count = chooser.entries.length;
	const limit = Number.isFinite(available) ? Math.max(1, available - 2) : count;
	const start = windowStart(chooser.selected, count, limit);
	const options = chooser.entries.slice(start, start + limit).map((index, i) => entry(index, start + i));
	const hint = `${keys("up")}/${keys("down")} choose · ${keys("confirm")} edit · ${keys(model.cancelKey)} cancel`;
	const title = theme.fg("dim", `Edit annotation · ${hint}`);
	const lines = available === 2 ? [title, ...options.slice(0, 1)] : [title, ...options, theme.fg("dim", hint)];
	return lines.slice(0, available);
}

/** What the open note does and where it lands. */
function noteCaption(model: AnnotationReviewModel): { action: string; location: string } {
	const editing = model.editingIndex !== undefined;
	if (model.textSource) {
		const label = statusText(model.textSource.label);
		const whole = model.scope === "text";
		return {
			action: editing ? "Edit annotation" : whole ? "Annotate text" : "Annotate line",
			location: statusText(whole ? `${label} · text` : `${label} · line ${model.sourceIndex + 1}`),
		};
	}
	const file = model.currentFile();
	const source = model.currentSourceRows()[model.sourceIndex];
	const location =
		model.scope === "file"
			? file
				? diffLocation(file, "file", {})
				: "file"
			: source && file
				? diffLocation(file, "line", source)
				: "diff row";
	return {
		action: editing ? "Edit annotation" : model.scope === "file" ? "Annotate file" : "Annotate line",
		location: statusText(location),
	};
}

function helpText(model: AnnotationReviewModel): string {
	const upDown = `${keys("up")}/${keys("down")}`;
	const focus =
		model.focus === "files"
			? `${upDown} file · ${keys("confirm")} diff · a/${keys("shift+a")} file note · e edit note`
			: model.focus === "diff"
				? `${upDown} line · ${keys("shift")} faster · ${keys("pageUp")}/${keys("pageDown")} · g/${keys("shift+g")} ends · a line note · ${keys("shift+a")} ${model.textSource ? "text" : "file"} note · e edit note`
				: `${upDown} select · ${keys("confirm")} confirm`;
	const editor = model.callbacks.onExternalEditor ? ` · ${keys(model.externalEditorKey)} editor` : "";
	return `${focus} · u undo · ${keys("tab")} regions${editor} · ${keys(model.cancelKey)} cancel`;
}

function footerRows(model: AnnotationReviewModel, width: number, chooserRowsMax: number, height: number, theme: Theme) {
	if (model.chooser) return chooserRows(model, width, chooserRowsMax, theme);
	if (!model.annotating) return [theme.fg("dim", helpText(model))];
	const { action, location } = noteCaption(model);
	const caption = truncate(`${theme.fg("dim", action)} ${theme.fg("accent", location)}`, width, "…");
	const hints = [
		`${keys("enter")} save`,
		`${keys("shift+enter")} newline`,
		`${keys(model.cancelKey)} close, keep note`,
		`${keys(model.externalEditorKey)} editor`,
	];
	const editorMax = Math.max(1, Math.min(MAX_EDITOR_ROWS, height - 12));
	const caret = theme.symbols.symbol("nav.cursor");
	return [caption, ...editorRows(model.draft, width, editorMax, wrapChars, caret), theme.fg("dim", hints.join(" · "))];
}

/** The focused file's full path over the rows from its rail entry down, when the rail cuts it. */
function revealPath(
	model: AnnotationReviewModel,
	rows: string[],
	width: number,
	sidebar: number,
	bodyRows: number,
	theme: Theme,
): void {
	const file = model.currentFile();
	if (!file || model.focus !== "files" || model.annotating || model.chooser) return;
	const column = 4;
	const room = Math.max(0, width - column - 1);
	const label = replaceTabs(statusText(fileLabel(file)));
	if (room === 0 || !label) return;
	const { change, count } = fileBadge(model, model.fileIndex);
	const badge = `${change}${count ? ` ✎${count}` : ""}`;
	if (visibleWidth(label) <= Math.max(0, sidebar - visibleWidth(badge) - 2)) return;
	const railRows = bodyRows + 1;
	const selected = 1 + model.fileIndex - windowStart(model.fileIndex, model.files.length, railRows);
	if (selected < 1 || selected > railRows) return;
	let lines = wrap(label, room);
	if (lines.length > railRows) {
		lines = lines.slice(-railRows);
		lines[0] = truncate(`…${lines[0] ?? ""}`, room, "");
	}
	const top = Math.max(1, Math.min(selected, railRows - lines.length + 1));
	const span = Math.min(room, Math.max(0, ...lines.map(visibleWidth)) + 1);
	lines.forEach((line, i) => {
		const base = rows[top + i];
		if (base === undefined || span <= 0) return;
		const shown = theme.bg("selectedBg", theme.style("strong", fit(line, span)));
		rows[top + i] = `${sliceColumns(base, 0, column)}${shown}${sliceColumns(base, column + span, width)}`;
	});
}

/** The review's terminal face at `width` × the terminal's `height`. */
export function annotationFrame(
	model: AnnotationReviewModel,
	width: number,
	height: number,
	theme: Theme,
): AnnotationFrame {
	const rail = !model.textSource && canShowRail(width);
	const sidebar = rail ? railWidth(width) : 0;
	const inner = Math.max(1, width - 4);
	const bodyWidth = rail ? Math.max(0, width - sidebar - 7) : inner;
	const chooserBase = height - (model.actions.length + 7);
	const footer = footerRows(
		model,
		inner,
		model.chooser
			? Math.max(0, Math.min(chooserBase, Math.max(3, chooserBase - MIN_BODY_ROWS)))
			: Number.POSITIVE_INFINITY,
		height,
		theme,
	);
	const available = height - (model.actions.length + footer.length + 7);
	const bodyRows = model.chooser ? Math.max(0, available) : Math.max(MIN_BODY_ROWS, available);
	const contentWidth = Math.max(1, bodyWidth - 1);

	// Lay out once to place the view, then again with the cursor the view settles on.
	const build = (cursor: number) => sourceBody(model, contentWidth, cursor, theme);
	let body = build(model.sourceIndex);
	const maxOffset = Math.max(0, body.lines.length - bodyRows);
	let offset = Math.max(0, Math.min(model.offset, maxOffset));
	if (model.viewportDriven) {
		if (!model.annotating && !model.chooser && body.rowBySource.length > 0) {
			const cursor = viewportSource(body.rowBySource, offset, bodyRows, model.viewportTowardEnd, maxOffset);
			if (cursor !== model.sourceIndex) body = build(cursor);
		}
	} else {
		const row = body.rowBySource[model.sourceIndex];
		if (row !== undefined) {
			if (row < offset) offset = row;
			else if (row >= offset + bodyRows) offset = row - bodyRows + 1;
		}
		offset = Math.max(0, Math.min(offset, maxOffset));
	}
	const bodyLine = scrolledBody(theme, body.lines, offset, maxOffset, bodyRows, bodyWidth, true);

	const frame = reviewBox(theme, width, model.textSource ? "Annotate Text" : "Code Review", sidebar, bodyWidth);
	const rows = [frame.top];
	if (rail) {
		const files = railRows(model, bodyRows + 1, sidebar, theme);
		rows.push(frame.split(files[0] ?? "", header(model, bodyWidth, theme)));
		for (let i = 0; i < bodyRows; i++) rows.push(frame.split(files[i + 1] ?? "", bodyLine(i)));
	} else {
		rows.push(frame.row(header(model, inner, theme)));
		for (let i = 0; i < bodyRows; i++) rows.push(frame.row(bodyLine(i)));
	}
	rows.push(frame.close, frame.row(theme.style("strong", theme.fg("accent", statusText(model.mode)))));
	for (const action of actionRows(model, theme)) rows.push(frame.row(action));
	rows.push(frame.divider);
	for (const line of footer) rows.push(frame.row(line));
	rows.push(frame.bottom);
	if (rail) revealPath(model, rows, width, sidebar, bodyRows, theme);
	return { rows, bodyRows, maxOffset, offset, rowBySource: body.rowBySource };
}
