/**
 * Chrome shared by the code/annotation and plan reviews' terminal faces: the
 * rounded box (optionally split by a sidebar), the scrolled body with its
 * scrollbar, note callouts, the note editor and key hints.
 */
import { caretGlyphOf } from "@oh-my-pi/pi-tui";
import { padTo, replaceTabs, truncate, visibleWidth, wrapChars } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { Keybinding } from "../../../config/keybindings/app-keybindings";
import { actionKeyId } from "../../keys/hints";
import { keyGlyph } from "../../styles/panels/common";

export const MIN_BODY_ROWS = 3;
export const MAX_EDITOR_ROWS = 6;

const HINT_KEYS: Readonly<Record<string, string>> = { pageUp: "PgUp", pageDown: "PgDn" };

/** List keys hinted by the user's selector bindings (`confirm` is the select-confirm key). */
const SELECT_HINTS: Readonly<Record<string, readonly [Keybinding, string]>> = {
	up: ["tui.select.up", "up"],
	down: ["tui.select.down", "down"],
	pageUp: ["tui.select.pageUp", "pageUp"],
	pageDown: ["tui.select.pageDown", "pageDown"],
	confirm: ["tui.select.confirm", "enter"],
};

/** Key hint glyphs of `ids`, joined by `/`. */
export function keys(...ids: string[]): string {
	return ids
		.map(id => {
			const select = SELECT_HINTS[id];
			const bound = select ? actionKeyId(select[0], select[1]) : id;
			return HINT_KEYS[bound] ?? keyGlyph(bound);
		})
		.join("/");
}

/** First index of a `size`-long window over `count` items that centers `selected`. */
export function windowStart(selected: number, count: number, size: number): number {
	return Math.max(0, Math.min(selected - Math.floor(size / 2), count - size));
}

/** A note's rows: a warning bar, the `label:` tag on the first line (its width indents the rest, dim when `dimIndent`). */
export function callout(theme: Theme, note: string, width: number, label = "note", dimIndent = false): string[] {
	const bar = theme.fg("warning", "▎ ");
	const tag = theme.fg("dim", `${label}: `);
	const indent = " ".repeat(visibleWidth(tag));
	const continuation = `${bar}${dimIndent ? theme.fg("dim", indent) : indent}`;
	return note.split(/\r?\n/).map((line, index) => {
		const prefix = index === 0 ? `${bar}${tag}` : continuation;
		const content = truncate(replaceTabs(sanitizeText(line)), Math.max(0, width - visibleWidth(prefix)), "…");
		return truncate(`${prefix}${theme.fg("accent", content)}`, width, "…");
	});
}

/** The note draft's rows (`> ` gutter, `caret` or the dictation mic drawn at the cursor), the caret row kept in the last `rows`. */
export function editorRows(
	draft: { readonly text: string; readonly cursor: number },
	width: number,
	rows: number,
	wrapLine: (line: string, width: number) => string[],
	caret: string,
	paint: (line: string) => string = line => line,
): string[] {
	const { text, cursor } = draft;
	const room = Math.max(1, width - 2);
	const out: { line: string; caret: number }[] = [];
	let offset = 0;
	for (const line of text.split("\n")) {
		const pieces = line === "" ? [] : wrapLine(line, room);
		let consumed = 0;
		for (const piece of pieces.length > 0 ? pieces : [""]) {
			// Character wrapping consumes consecutive slices; word wrapping can skip whitespace.
			const start = offset + (wrapLine === wrapChars ? consumed : line.indexOf(piece, consumed));
			const end = start + piece.length;
			out.push({ line: piece, caret: cursor >= start && cursor <= end ? cursor - start : -1 });
			consumed = end - offset;
		}
		offset += line.length + 1;
	}
	let caretRow = out.findIndex(entry => entry.caret >= 0);
	if (caretRow < 0) caretRow = out.length - 1;
	const first = Math.max(0, Math.min(caretRow - rows + 1, out.length - rows));
	return out.slice(first, first + rows).map((entry, i) => {
		let line = entry.line;
		if (first + i === caretRow) {
			const at = Math.max(0, entry.caret);
			line = `${line.slice(0, at)}${caretGlyphOf() ?? caret}${line.slice(at)}`;
		}
		return `${first + i === 0 ? "> " : "  "}${paint(line)}`;
	});
}

/** Row `row` of `lines` scrolled to `offset` in a `rows`-high view, `width` wide with a scrollbar when it overflows. */
export function scrolledBody(
	theme: Theme,
	lines: readonly string[],
	offset: number,
	maxOffset: number,
	rows: number,
	width: number,
	scrollable: boolean,
): (row: number) => string {
	const total = lines.length;
	const scrollbar = scrollable && rows > 0 && total > rows;
	const shownWidth = Math.max(0, width - (scrollbar ? 1 : 0));
	let thumbStart = 0;
	let thumbEnd = 0;
	if (scrollbar) {
		const size = Math.max(1, Math.min(Math.floor((rows * rows) / total), rows));
		thumbStart = maxOffset === 0 ? 0 : Math.round((offset / maxOffset) * (rows - size));
		thumbEnd = thumbStart + size;
	}
	return row => {
		const source = truncate(replaceTabs(lines[offset + row] ?? ""), shownWidth, "");
		if (!scrollbar) return source;
		const bar = row >= thumbStart && row < thumbEnd ? theme.fg("accent", "█") : theme.fg("dim", "│");
		return `${padTo(source, shownWidth)}${bar}`;
	};
}

/** The review's rounded box, `width` wide, titled `title`; `sidebar` > 0 splits the top region. */
export function reviewBox(theme: Theme, width: number, title: string, sidebar: number, bodyWidth: number) {
	const box = theme.symbols.box;
	const edge = (text: string) => theme.fg("border", text);
	const h = (count: number) => box.horizontal.repeat(count);
	const leftLen = sidebar + 2;
	const rightLen = Math.max(0, width - 2 - (sidebar + 3));
	const shown = truncate(` ${title} `, Math.max(0, sidebar > 0 ? leftLen - 1 : width - 4), "…");
	const titled = `${edge(`${box.topLeft}${box.horizontal}`)}${theme.style("strong", theme.fg("accent", shown))}`;
	const divider = edge(`${box.teeRight}${h(Math.max(0, width - 2))}${box.teeLeft}`);
	return {
		top:
			sidebar > 0
				? `${titled}${edge(`${h(Math.max(0, leftLen - 1 - visibleWidth(shown)))}${box.teeDown}${h(rightLen)}${box.topRight}`)}`
				: `${titled}${edge(`${h(Math.max(0, width - 3 - visibleWidth(shown)))}${box.topRight}`)}`,
		row: (content: string) =>
			`${edge(box.vertical)} ${width > 4 ? padTo(truncate(content, width - 4, "…"), width - 4) : ""} ${edge(box.vertical)}`,
		split: (left: string, right: string) =>
			`${edge(box.vertical)} ${padTo(left, sidebar)} ${edge(box.vertical)} ${bodyWidth > 0 ? padTo(right, bodyWidth) : ""} ${edge(box.vertical)}`,
		/** Closes the top region: under a split, the sidebar's column joins it. */
		close: sidebar > 0 ? edge(`${box.teeRight}${h(leftLen)}${box.teeUp}${h(rightLen)}${box.teeLeft}`) : divider,
		divider,
		bottom: edge(`${box.bottomLeft}${h(Math.max(0, width - 2))}${box.bottomRight}`),
	};
}
