import { highlightRows, highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { classifyJsonPrefix, jsonContainerEnd } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { COLUMN_ELLIPSIS } from "../../../tools/streaming-output";
import { earlierLinesText, PREVIEW_WINDOW_ROWS } from "../../styles/tools/frame";
import { styleLspRows } from "../lsp-output";
import { pathSpans } from "../search-common";
import { fileLanguage, type NumberedSearchOutput } from "./format";
import type { BashDisplayFormat, BashRowFormat } from "./trace";

const LINE_BREAK = /\r?\n/;

// Reject prose and bracketed log levels before scanning for a closing delimiter.
const JSON_START = /^([ \t]*)(?:\{[ \t]*["}]|\[[ \t]*(?:[[{"\]\d-]|true|false|null))/;
const ANY_JSON_LINE = new RegExp(JSON_START.source, "m");

/** Color just the first container. Its suffix is output, not input to the JSON grammar. */
function leadingJsonSpans(line: string, columnCut: boolean): TspSpan[] | undefined {
	const opener = JSON_START.exec(line);
	if (!opener || (columnCut && line.endsWith(COLUMN_ELLIPSIS))) return undefined;
	const start = opener[1]!.length;
	const end = jsonContainerEnd(line, start);
	if (end < 0) return undefined;
	const json = line.slice(0, end);
	if (classifyJsonPrefix(json) !== "complete") return undefined;

	const spans = highlightSpans(json, "json")[0]!;
	if (end < line.length) spans.push({ t: line.slice(end) });
	return spans;
}

export interface DetectedJsonRows {
	readonly kind: "detected-json";
	readonly rows: TspText[];
}

/**
 * Inspect the rows either view can show (the `previewLines` fold or the terminal's taller tail window;
 * all of them when open). Don't split or tokenize hidden output to decide on a plain pane.
 */
export function detectJsonRows(
	text: string,
	previewLines: number | undefined,
	columnCut = false,
): DetectedJsonRows | undefined {
	const limit = previewLines === undefined ? undefined : Math.max(previewLines, PREVIEW_WINDOW_ROWS);
	if (limit === undefined && !ANY_JSON_LINE.test(text)) return undefined;
	let rows: TspText[] | undefined;
	let end = text.length;
	for (let fromEnd = 0; end >= 0 && (limit === undefined || fromEnd < limit); fromEnd++) {
		const newline = end > 0 ? text.lastIndexOf("\n", end - 1) : -1;
		const crlf = end < text.length && text.charCodeAt(end - 1) === 13;
		const spans = leadingJsonSpans(text.slice(newline + 1, crlf ? end - 1 : end), columnCut);
		if (spans) {
			rows ??= text.split(LINE_BREAK);
			rows[rows.length - 1 - fromEnd] = spans;
		}
		end = newline;
	}
	return rows && { kind: "detected-json", rows };
}

/** A listed file's name in the file color, as the terminal's file rows paint it (`pathText`). */
const FILE_NAME_STYLE = "customMessageLabel";

/** A path row. A terminal ls may use columns even without -C: ambiguous rows and directory headings stay plain. */
function pathRow(line: string): TspText {
	if (!line || line.includes("\t") || line.includes("  ") || line.endsWith(":")) return line;
	return line.endsWith("/") || languageFromPath(line) ? pathSpans(line, undefined, FILE_NAME_STYLE) : line;
}

/** An abbreviated hash leading a row: hex with a digit, so a word like `added` is never one. */
const ONELINE_HASH = /^((?=[\da-f]*\d)[\da-f]{7,64})(?= |$)/;
const COMMIT_HASH = /^commit ([\da-f]{40}(?:[\da-f]{24})?)(?= |$)/;
/** A diffstat row: ` PATH | 12 ++--`, ` PATH | 0`, ` PATH | Bin 0 -> 9 bytes`. Git pads PATH to align the bars. */
const STAT_ROW = /^ (\S(?:.*\S)?)( +\| +(?:\d+(?: (?=[+-]))?|Bin(?: \d+ -> \d+ bytes)?))(\+*)(-*)$/;
/** The note `--compact-summary` appends to a created, deleted or re-moded path. */
const COMPACT_NOTE = / \((?:new(?: \+[lx])?|gone|mode [+-][lx])\)$/;

function summaryRow(line: string): TspText {
	const commit = COMMIT_HASH.exec(line);
	const hash = commit ?? ONELINE_HASH.exec(line);
	if (hash) {
		const spans: TspSpan[] = [];
		if (commit) spans.push({ t: "commit " });
		spans.push({ t: hash[1]!, s: "accent" });
		if (hash[0].length < line.length) spans.push({ t: line.slice(hash[0].length) });
		return spans;
	}
	const row = STAT_ROW.exec(line);
	if (!row) return line;
	let path = row[1]!;
	const note = COMPACT_NOTE.exec(path)?.[0] ?? "";
	if (note) path = path.slice(0, -note.length);
	// A rename that keeps a directory or suffix braces what changed (`lib/{a.ts => b.ts}`): one path.
	const arrow = path.includes("{") || path.includes("}") ? -1 : path.indexOf(" => ");
	const spans: TspSpan[] = [{ t: " " }];
	const file = (part: string) => pathSpans(part, undefined, FILE_NAME_STYLE);
	if (arrow < 0) spans.push(...file(path));
	else spans.push(...file(path.slice(0, arrow)), { t: " => " }, ...file(path.slice(arrow + 4)));
	spans.push({ t: note + row[2]! });
	if (row[3]) spans.push({ t: row[3], s: "toolDiffAdded" });
	if (row[4]) spans.push({ t: row[4], s: "toolDiffRemoved" });
	return spans;
}

const LINE_NUMBER_PREFIX = /^0*([1-9]\d*):/;
/** `cat -n` pads the number to six columns and ends it with a tab. */
const CAT_NUMBER_PREFIX = /^ *([1-9]\d*)\t/;
/** A leading `path:`; a Windows drive letter (`C:/…`) belongs to the path unless digits and a colon follow it. */
const PATH_PREFIX = /^((?:[A-Za-z]:(?!\d+:))?[^:]+):/;
const PATH_LINE_PREFIX = new RegExp(`${PATH_PREFIX.source}0*([1-9]\\d*):`);
/** `file.ts-2-other.py:7:...` may be a context row whose source looks like a match. */
const CONTEXT_NAME = /(?:^|-)\d+-/;

function matchRow(line: string): TspText {
	const head = PATH_PREFIX.exec(line);
	const language = head && head[0].length < line.length ? fileLanguage(head[1]!) : undefined;
	return language ? highlightRows([line.slice(head![0].length)], language, [head![0]])[0]! : line;
}

const ROW_STYLES = { matches: matchRow, paths: pathRow, summary: summaryRow };

interface SearchMatch {
	readonly start: number;
	readonly path: string | undefined;
	readonly number: number;
}

/** Match only a leading, one-based line number. Later colons (including numbers) belong to the source. */
function searchMatch(line: string): SearchMatch | undefined {
	const number = LINE_NUMBER_PREFIX.exec(line) ?? CAT_NUMBER_PREFIX.exec(line);
	if (number) return { start: number[0].length, path: undefined, number: Number(number[1]) };
	const match = PATH_LINE_PREFIX.exec(line);
	if (!match || CONTEXT_NAME.test(match[1]!)) return undefined;
	return { start: match[0].length, path: match[1], number: Number(match[2]) };
}

/** Where the source of `line` starts if it is line `number` of `path` printed as context (`path-N-`, `N-`); else -1. */
function contextStart(line: string, path: string | undefined, number: number): number {
	let start = 0;
	if (path !== undefined) {
		if (!line.startsWith(path) || line[path.length] !== "-") return -1;
		start = path.length + 1;
	}
	const digits = String(number);
	return line.startsWith(digits, start) && line[start + digits.length] === "-" ? start + digits.length + 1 : -1;
}

/**
 * Numbered search rows from `firstStyled` on: the source after each path and line number. Rows whose
 * numbers show they are adjacent lines of one file (a match and the context printed around it) are
 * highlighted as one block, so a comment or string spanning them keeps its color. Context rows that
 * no match vouches for stay plain.
 */
function styleSearchRows(
	lines: readonly string[],
	rows: TspText[],
	first: number,
	end: number,
	firstStyled: number,
	format: NumberedSearchOutput,
): void {
	// Where each row of the current run starts its source.
	const starts: number[] = [];
	let previousEnd = first;
	for (let i = first; i < end; i++) {
		const match = searchMatch(lines[i]!);
		if (!match) continue;
		const { path, number } = match;
		starts.length = 0;
		let runFirst = i;
		// Context printed before the match (`-B`), back to the previous run.
		while (runFirst > previousEnd) {
			const start = contextStart(lines[runFirst - 1]!, path, number - (i - runFirst) - 1);
			if (start < 0) break;
			starts.push(start);
			runFirst--;
		}
		starts.reverse();
		starts.push(match.start);
		let runEnd = i + 1;
		for (; runEnd < end; runEnd++) {
			const line = lines[runEnd]!;
			const next = number + (runEnd - i);
			const following = searchMatch(line);
			let start = following && following.path === path && following.number === next ? following.start : -1;
			if (start < 0) start = contextStart(line, path, next);
			if (start < 0) break;
			starts.push(start);
		}
		previousEnd = runEnd;
		i = runEnd - 1;

		const language = path === undefined ? format.language : fileLanguage(path);
		if (!language || runEnd <= firstStyled) continue;
		const run = lines.slice(runFirst, runEnd);
		const block = highlightRows(
			run.map((line, k) => line.slice(starts[k])),
			language,
			run.map((line, k) => line.slice(0, starts[k])),
		);
		for (let k = Math.max(0, firstStyled - runFirst); k < run.length; k++) {
			if (starts[k] !== run[k]!.length) rows[runFirst + k] = block[k]!;
		}
	}
}

/**
 * `lines` styled under `format` from row `firstStyled` on. Earlier rows stay plain, but a string's
 * lexical state still takes them into account. With `columnCut`, a row ending in the ellipsis may
 * have lost a closing delimiter: it stays plain and splits the rows around it.
 */
function styleBashRows(
	lines: readonly string[],
	format: BashDisplayFormat,
	firstStyled: number,
	columnCut: boolean,
	detectJson: boolean,
): TspText[] {
	const rows: TspText[] = lines.slice();
	const style = (first: number, end: number, source: BashRowFormat) => {
		const start = Math.max(first, firstStyled);
		if (start >= end) return;
		if (typeof source === "string") {
			// A folded preview may start inside a multiline string or comment.
			const colored = highlightRows(lines.slice(first, end), source);
			for (let i = start; i < end; i++) rows[i] = colored[i - first]!;
		} else if (source.kind === "lsp") {
			styleLspRows(lines, rows, first, end, start);
		} else if (source.kind === "numbered") {
			styleSearchRows(lines, rows, first, end, start, source);
		} else {
			const row =
				source.kind === "lines"
					? (line: string) => highlightSpans(line, source.language)[0]!
					: ROW_STYLES[source.kind];
			for (let i = start; i < end; i++) rows[i] = row(lines[i]!);
		}
	};
	const styleRange = (first: number, end: number, source: BashRowFormat) => {
		let start = first;
		if (columnCut) {
			for (let i = first; i < end; i++) {
				if (!lines[i]!.endsWith(COLUMN_ELLIPSIS)) continue;
				style(start, i, source);
				start = i + 1;
			}
		}
		style(start, end, source);
	};
	if (typeof format === "object" && format.kind === "traced") {
		let previousEnd = 0;
		const styleGap = (end: number) => {
			if (!detectJson) return;
			for (let i = Math.max(previousEnd, firstStyled); i < end; i++) {
				const line = lines[i]!;
				rows[i] = leadingJsonSpans(line, columnCut) ?? line;
			}
		};
		for (const range of format.ranges) {
			styleGap(range.first);
			styleRange(range.first, range.end, range.format);
			previousEnd = range.end;
		}
		styleGap(lines.length);
	} else {
		styleRange(0, lines.length, format);
	}
	return rows;
}

/**
 * Native spans for the folded (`previewLines`) or open view, and the logical rows behind them. While
 * folded, the last `styledLines` rows are styled too (a taller terminal preview); earlier rows stay plain.
 * `columnCut`: the column cap cut rows, which end in the ellipsis.
 */
export function styledBashOutput(
	text: string,
	format: BashDisplayFormat,
	previewLines: number | undefined,
	styledLines = previewLines,
	columnCut = false,
	detectJson = false,
): { spans: TspSpan[]; rows: TspText[] } {
	const lines = text.split(LINE_BREAK);
	const firstStyled =
		previewLines === undefined ? 0 : Math.max(0, lines.length - Math.max(previewLines, styledLines ?? previewLines));
	return foldBashRows(styleBashRows(lines, format, firstStyled, columnCut, detectJson), previewLines);
}

/** Native text spans for the same tail window the terminal draws. */
export function foldBashRows(rows: TspText[], previewLines?: number): { rows: TspText[]; spans: TspSpan[] } {
	const hidden = previewLines === undefined ? 0 : Math.max(0, rows.length - previewLines);
	const spans: TspSpan[] = hidden ? [{ t: earlierLinesText(hidden), s: "dim" }] : [];
	for (let i = hidden; i < rows.length; i++) {
		const row = rows[i]!;
		if (i > 0) spans.push({ t: "\n" });
		if (typeof row === "string") spans.push({ t: row });
		else for (const span of row) spans.push(span);
	}
	return { rows, spans };
}
