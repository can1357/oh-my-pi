import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { splitPath } from "../search-common";

export const PATH_LIST = { kind: "paths" } as const;
export const PATH_COUNT = { kind: "path-count" } as const;
export const LONG_LIST = { kind: "ls-long" } as const;
export const DISK_USAGE = { kind: "du" } as const;
export const WORD_COUNTS = { kind: "wc" } as const;
export type BashListOutput =
	| typeof PATH_LIST
	| typeof PATH_COUNT
	| typeof LONG_LIST
	| typeof DISK_USAGE
	| typeof WORD_COUNTS;

// Common POSIX/BSD and GNU ISO long rows. Don't guess the filename boundary in a custom or unfamiliar layout.
const LONG_FIELDS =
	/^([bcdlps-])[r-][w-][xSs-][r-][w-][xSs-][r-][w-][xTt-][.@+]? +\d+ +\S+ +\S+ +(?:\d+, *\d+|\d+(?:[.,]\d+)?[KMGTPEZYRQ]?) +/;
// The date layouts of `ls -l` (locale) and `--time-style`, longest first: a time-shaped name stays the name.
const LONG_DATE = new RegExp(
	[
		/[\p{L}\d][\p{L}\p{M}\d.]* +\d{1,2} +(?:\d{2}:\d{2}|\d{4}) /u,
		/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? [+-]\d{4} /,
		/\d{4}-\d{2}-\d{2} \d{2}:\d{2} /,
		/(?:\d{4}-\d{2}-\d{2} {1,2}|\d{2}-\d{2} \d{2}:\d{2} )/,
		/\d{2}:\d{2}:\d{2} /,
		/\d{2}:\d{2} /,
	]
		.map(re => `^(?:${re.source})`)
		.join("|"),
	"u",
);
const PATH_COUNT_ROW = /^(.+)(:)(\d+)$/;
const DU_ROW = /^(\d+(?:[.,]\d+)?[kKMGTPEZYRQ]?(?:i?B)?)(\t)(.+)$/;
/** A `wc` row's leading counts; the path follows the separator after the last of them. */
const WC_COUNTS = /^[ \t]*\d+(?:[ \t]+\d+)*(?=[ \t])/;
const WC_FIELD = /[ \t]*\d+/g;

/** A path as the terminal's file rows paint it (`pathText`): the directory dim, the name in the file color. */
export function filePathSpans(path: string): TspSpan[] {
	const { dir, name } = splitPath(path);
	const file: TspSpan = { t: name, s: "customMessageLabel" };
	return dir ? [{ t: dir, s: "dim" }, file] : [file];
}

/** A count, its separator and the path it measures; a several-row listing's `total` is a label, not a path. */
function measuredRow(number: string, separator: string, path: string, totals: boolean): TspSpan[] {
	const label = totals && path === "total" ? [{ t: path }] : filePathSpans(path);
	return [{ t: number, s: "num" }, { t: separator }, ...label];
}

function longRow(line: string): TspText {
	const fields = LONG_FIELDS.exec(line);
	if (!fields) return line;
	const date = LONG_DATE.exec(line.slice(fields[0].length));
	if (!date) return line;
	const start = fields[0].length + date[0].length;
	const name = line.slice(start);
	if (!name) return line;
	if (fields[1] === "l") {
		const arrow = name.indexOf(" -> ");
		if (arrow < 1 || arrow + 4 === name.length || arrow !== name.lastIndexOf(" -> ")) return line;
		return [{ t: line.slice(0, start) }, { t: name.slice(0, arrow), s: "link" }, { t: name.slice(arrow) }];
	}
	const isPath = fields[1] === "d" || languageFromPath(name);
	return isPath ? [{ t: line.slice(0, start) }, ...filePathSpans(name)] : line;
}

/**
 * Listing rows `[first, end)` from `start` on. `wc` prints the same counts on every row, so the row
 * with the fewest leading numbers bounds them all: a path like `2026 report.txt` keeps its digits.
 */
export function styleListRows(
	lines: readonly string[],
	rows: TspText[],
	first: number,
	end: number,
	start: number,
	format: BashListOutput,
): void {
	const totals = end - first > 1;
	if (format.kind === "wc") {
		let columns = Number.POSITIVE_INFINITY;
		for (let i = first; i < end; i++) {
			const counts = WC_COUNTS.exec(lines[i]!);
			if (counts) columns = Math.min(columns, counts[0].match(WC_FIELD)!.length);
		}
		if (columns === Number.POSITIVE_INFINITY) return;
		const row = new RegExp(`^([ \\t]*\\d+(?:[ \\t]+\\d+){${columns - 1}})([ \\t])(.+)$`);
		for (let i = start; i < end; i++) {
			const match = row.exec(lines[i]!);
			if (match) rows[i] = measuredRow(match[1]!, match[2]!, match[3]!, totals);
		}
		return;
	}
	for (let i = start; i < end; i++) {
		const line = lines[i]!;
		if (format.kind === "paths") {
			// A terminal ls may use columns even without -C. Keep ambiguous rows and directory headings plain.
			if (!line || line.includes("\t") || line.includes("  ") || line.endsWith(":")) continue;
			if (line.endsWith("/") || languageFromPath(line)) rows[i] = filePathSpans(line);
		} else if (format.kind === "path-count") {
			const match = PATH_COUNT_ROW.exec(line);
			if (match) rows[i] = [...filePathSpans(match[1]!), { t: match[2]! }, { t: match[3]!, s: "num" }];
		} else if (format.kind === "du") {
			const match = DU_ROW.exec(line);
			if (match) rows[i] = measuredRow(match[1]!, match[2]!, match[3]!, totals);
		} else {
			rows[i] = longRow(line);
		}
	}
}
