import { highlightRows } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import { fileLanguage } from "./file";

/** Search rows prefixed `N:` / `path:N:` (context rows `N-` / `path-N-`), or `cat -n` rows (`     N<TAB>`). */
export interface NumberedSearchOutput {
	readonly kind: "numbered";
	/** Grammar for a number-only row: the one file its command read. */
	readonly language?: string;
}

/** `path:text` match rows without line numbers (`git grep`, `grep -r`). */
export const MATCH_ROWS = { kind: "matches" } as const;
export type MatchRowsOutput = typeof MATCH_ROWS;

const LINE_NUMBER_PREFIX = /^0*([1-9]\d*):/;
/** `cat -n` pads the number to six columns and ends it with a tab. */
const CAT_NUMBER_PREFIX = /^ *([1-9]\d*)\t/;
/** A leading `path:`; a Windows drive letter (`C:/…`) belongs to the path unless digits and a colon follow it. */
const PATH_PREFIX = /^((?:[A-Za-z]:(?!\d+:))?[^:]+):/;
const PATH_LINE_PREFIX = new RegExp(`${PATH_PREFIX.source}0*([1-9]\\d*):`);
/** `file.ts-2-other.py:7:...` may be a context row whose source looks like a match. */
const CONTEXT_NAME = /(?:^|-)\d+-/;

/** A match row's source line: where its text starts, its file (none without a path prefix) and its number. */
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

/** Match rows `[start, end)`: the text after each path in that path's grammar. */
export function styleMatchRows(lines: readonly string[], rows: TspText[], start: number, end: number): void {
	for (let i = start; i < end; i++) {
		const line = lines[i]!;
		const head = PATH_PREFIX.exec(line);
		const language = head && head[0].length < line.length ? fileLanguage(head[1]!) : undefined;
		if (language) rows[i] = highlightRows([line.slice(head![0].length)], language, [head![0]])[0]!;
	}
}

/**
 * Numbered search rows from `firstStyled` on: the source after each path and line number. Rows whose
 * numbers show they are adjacent lines of one file (a match and the context printed around it) are
 * highlighted as one block, so a comment or string spanning them keeps its color. Context rows that
 * no match vouches for stay plain.
 */
export function styleSearchRows(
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
