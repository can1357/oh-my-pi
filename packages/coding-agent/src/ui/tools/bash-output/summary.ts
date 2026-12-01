import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { pathSpans } from "../search-common";
import { FILE_NAME_STYLE } from "./list";

/** `git log` / `git show --stat` rows: commit headers, oneline hashes and diffstat rows. */
export const GIT_SUMMARY = { kind: "summary" } as const;
export type GitSummaryOutput = typeof GIT_SUMMARY;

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

export function styleSummaryRows(lines: readonly string[], rows: TspText[], start: number, end: number): void {
	for (let i = start; i < end; i++) rows[i] = summaryRow(lines[i]!);
}
