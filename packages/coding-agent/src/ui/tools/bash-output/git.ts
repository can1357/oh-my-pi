import { changedWordRuns, type WordRun } from "@oh-my-pi/pi-tui/text/diff";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { COLUMN_ELLIPSIS } from "../../../tools/streaming-output";
import { fileLanguage, styleMatchBody } from "./file";
import { filePathSpans } from "./list";
import { PATH_PREFIX } from "./search";

/**
 * Git's row layouts. `patch-rows`: rows a filter kept from a patch; without the hunk lengths, each row
 * stands alone. `grep`: `path:text` match rows. `summary`: commit headers, oneline hashes and diffstat rows.
 */
export interface GitOutput {
	readonly kind: "git";
	readonly view: "patch" | "patch-rows" | "status" | "branch" | "worktree" | "summary" | "grep";
}

const WORKTREE_ROW = /^(.*\S)( +)([\da-f]{4,64})( +(?:\[\S+\]|\(detached HEAD\))(?: (?:locked|prunable))*)$/;
const CURRENT_BRANCH_ROW = /^\* \S+$/;
/** Ignored `!!` rows need `--ignored`; long-form status rows stay plain. */
const STATUS_ROW = /^(?:[ MADRCUT]{2}|\?\?) \S/;
/** Both columns of an unmerged path together name its conflict. */
const UNMERGED_STATUS = /^(?:DD|AU|UD|UA|DU|AA|UU) /;
/** A rename or copy in either column: the row shows `ORIG -> PATH`. */
const RENAMED_STATUS = /^(?:[RC].|.[RC]) /;
/** An abbreviated hash leading a row: hex with a digit, so a word like `added` is never one. */
const ONELINE_HASH = /^((?=[\da-f]*\d)[\da-f]{7,64})(?= |$)/;
const COMMIT_HASH = /^commit ([\da-f]{40}(?:[\da-f]{24})?)(?= |$)/;
/** A diffstat row: ` PATH | 12 ++--`, ` PATH | 0`, ` PATH | Bin 0 -> 9 bytes`. Git pads PATH to align the bars. */
const STAT_ROW = /^ (\S(?:.*\S)?)( +\| +(?:\d+(?: (?=[+-]))?|Bin(?: \d+ -> \d+ bytes)?))(\+*)(-*)$/;
/** The note `--compact-summary` appends to a created, deleted or re-moded path. */
const COMPACT_NOTE = / \((?:new(?: \+[lx])?|gone|mode [+-][lx])\)$/;
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: |$)/;
/** A normal-format `diff` hunk: `3c3`, `5,7d4`, `9a10,12`. */
const NORMAL_HUNK = /^(\d+)(?:,(\d+))?([acd])(\d+)(?:,(\d+))?$/;
/** `rustfmt --check` / `cargo fmt --check`: `Diff in PATH:LINE:` (newer: `Diff in PATH at line LINE:`), then context and changed rows. */
const FORMAT_CHECK_HEADER = /^Diff in (.+?)(?::\d+| at line \d+):$/;
const FORMAT_CHECK_ROW = /^[ +-]/;

/** Two paths around the 4-character rename arrow at `arrow` (` -> ` in status, ` => ` in a diffstat); one path at -1. */
function renameSpans(path: string, arrow: number): TspSpan[] {
	if (arrow < 0) return filePathSpans(path);
	return [
		...filePathSpans(path.slice(0, arrow)),
		{ t: path.slice(arrow, arrow + 4) },
		...filePathSpans(path.slice(arrow + 4)),
	];
}

function gitRow(line: string, format: GitOutput): TspText {
	if (format.view === "patch-rows") {
		// A `---` or `+++` row may be a file header as well as a change; `--` separates grep's context groups.
		if (line === "--" || line.startsWith("---") || line.startsWith("+++")) return line;
		if (line[0] === "+") return [{ t: line, s: "toolDiffAdded" }];
		return line[0] === "-" ? [{ t: line, s: "toolDiffRemoved" }] : line;
	}
	if (format.view === "worktree") {
		const entry = WORKTREE_ROW.exec(line);
		if (!entry) return line;
		return [...filePathSpans(entry[1]!), { t: entry[2]! }, { t: entry[3]!, s: "accent" }, { t: entry[4]! }];
	}
	if (format.view === "branch" && CURRENT_BRANCH_ROW.test(line)) {
		return [{ t: "*", s: "success" }, { t: " " }, { t: line.slice(2), s: "accent" }];
	}
	if (format.view === "grep") {
		const match = PATH_PREFIX.exec(line);
		return match ? styleMatchBody(line, match[0].length, fileLanguage(match[1]!)) : line;
	}
	if (format.view === "status" && STATUS_ROW.test(line) && !line.startsWith("  ")) {
		// Untracked `??` and an unmerged pair each name one state, not an index and a worktree column.
		const spans: TspSpan[] = [];
		if (line.startsWith("??")) spans.push({ t: "??", s: "warning" });
		else if (UNMERGED_STATUS.test(line)) spans.push({ t: line.slice(0, 2), s: "error" });
		else spans.push({ t: line[0]!, s: "success" }, { t: line[1]!, s: "warning" });
		// A rename or copy shows `ORIG -> PATH`.
		const path = line.slice(3);
		spans.push({ t: " " }, ...renameSpans(path, RENAMED_STATUS.test(line) ? path.indexOf(" -> ") : -1));
		return spans;
	}
	if (format.view === "summary") {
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
		if (row) {
			let path = row[1]!;
			const note = COMPACT_NOTE.exec(path)?.[0] ?? "";
			if (note) path = path.slice(0, -note.length);
			// A rename that keeps a directory or suffix braces what changed (`lib/{a.ts => b.ts}`): one path.
			const arrow = path.includes("{") || path.includes("}") ? -1 : path.indexOf(" => ");
			const spans: TspSpan[] = [{ t: " " }, ...renameSpans(path, arrow), { t: note + row[2]! }];
			if (row[3]) spans.push({ t: row[3], s: "toolDiffAdded" });
			if (row[4]) spans.push({ t: row[4], s: "toolDiffRemoved" });
			return spans;
		}
	}
	return line;
}

/** The new file's grammar from its header: `+++ b/x.ts`, `+++ "b/x\303\251.ts"` (quoted), `+++ new.ts\t<time>` (`diff -u`). */
function headerLanguage(header: string): string | undefined {
	const tab = header.indexOf("\t");
	const path = tab < 0 ? header.slice(4) : header.slice(4, tab);
	// A quoted name keeps its extension in front of the closing quote.
	return fileLanguage(path.endsWith('"') ? path.slice(0, -1) : path);
}

/** A changed row of a one-for-one replacement: the diff color throughout, the words that differ in inverse too. */
function markedRow(mark: string, runs: readonly WordRun[], color: string): TspSpan[] {
	const spans: TspSpan[] = [{ t: mark, s: color }];
	const changed = `${color} inverse`;
	for (const run of runs) {
		const s = run.changed ? changed : color;
		const last = spans[spans.length - 1]!;
		if (last.s === s) spans[spans.length - 1] = { t: last.t + run.text, s };
		else spans.push({ t: run.text, s });
	}
	return spans;
}

/**
 * One hunk's rows (`body`, by index) as the edit tool draws a diff: changed rows in the diff colors,
 * the differing words of a one-for-one replacement marked, context rows in `language`. Context is
 * highlighted together with the added rows, so a string or comment an added row opens carries on
 * as it does in the new file. A column-cut row (`columnCut`) ends that block and keeps only its diff color.
 */
function styleHunk(
	lines: readonly string[],
	rows: TspText[],
	body: readonly number[],
	firstStyled: number,
	language: string | undefined,
	columnCut: boolean,
): void {
	const cut = (i: number) => columnCut && lines[i]!.endsWith(COLUMN_ELLIPSIS);
	if (language) {
		// Work backwards: skip additions after the last visible context and whole blocks
		// with none. Before that context, all new-side rows can affect lexical state.
		for (let last = body.length - 1; last >= 0;) {
			const tail = body[last]!;
			if (tail < firstStyled) break;
			if (lines[tail]![0] !== " " || cut(tail)) {
				last--;
				continue;
			}
			let start = last;
			while (start > 0) {
				const prev = body[start - 1]!;
				if (lines[prev]![0] !== "-" && cut(prev)) break;
				start--;
			}
			const source: string[] = [];
			for (let k = start; k <= last; k++) {
				const line = lines[body[k]!]!;
				if (line[0] !== "-") source.push(line.slice(1));
			}
			const colored = highlightSpans(source.join("\n"), language);
			let row = 0;
			for (let k = start; k <= last; k++) {
				const i = body[k]!;
				if (lines[i]![0] === "-") continue;
				if (i >= firstStyled && lines[i]![0] === " ") rows[i] = [{ t: " " }, ...colored[row]!];
				row++;
			}
			last = start - 2; // Also skip the cut row.
		}
	}
	// Each change is its removed rows, then its added rows.
	for (let k = 0; k < body.length;) {
		const start = k;
		while (k < body.length && lines[body[k]!]![0] === "-") k++;
		const split = k;
		while (k < body.length && lines[body[k]!]![0] === "+") k++;
		if (k === start) {
			k++;
			continue;
		}
		const removed = body[start]!;
		const added = body[split]!;
		if (split - start === 1 && k - split === 1 && added >= firstStyled && !cut(removed) && !cut(added)) {
			const runs = changedWordRuns(lines[removed]!.slice(1), lines[added]!.slice(1));
			if (removed >= firstStyled) rows[removed] = markedRow("-", runs.removed, "toolDiffRemoved");
			rows[added] = markedRow("+", runs.added, "toolDiffAdded");
			continue;
		}
		for (let j = start; j < k; j++) {
			const i = body[j]!;
			if (i >= firstStyled) rows[i] = [{ t: lines[i]!, s: j < split ? "toolDiffRemoved" : "toolDiffAdded" }];
		}
	}
}

/** Rows a hunk spans: `start,end`, or one row at `start`. */
function span(start: string, end: string | undefined): number {
	return end === undefined ? 1 : Number(end) - Number(start) + 1;
}

/**
 * A normal-format hunk at `at`: its `<` removed rows, then (`c`) a `---` row and its `>` added rows. Rows past
 * a cut (`| head`) end it early. Returns where the hunk ends, or -1 when no row bears the header out.
 */
function styleNormalHunk(
	lines: readonly string[],
	rows: TspText[],
	at: number,
	end: number,
	firstStyled: number,
	columnCut: boolean,
): number {
	const header = NORMAL_HUNK.exec(lines[at]!);
	if (!header) return -1;
	const kind = header[3];
	let oldLeft = kind === "a" ? 0 : span(header[1]!, header[2]);
	let newLeft = kind === "d" ? 0 : span(header[4]!, header[5]);
	const removed: number[] = [];
	const added: number[] = [];
	// A blank row is a bare `<` / `>`.
	const row = (line: string, mark: string) => line === mark || line.startsWith(`${mark} `);
	let i = at + 1;
	for (; i < end && oldLeft && row(lines[i]!, "<"); i++, oldLeft--) removed.push(i);
	if (kind === "c" && !oldLeft && lines[i] === "---") i++;
	if (kind !== "c" || !oldLeft) {
		for (; i < end && newLeft && row(lines[i]!, ">"); i++, newLeft--) added.push(i);
	}
	if (!removed.length && !added.length) return -1;
	const cut = (k: number) => columnCut && lines[k]!.endsWith(COLUMN_ELLIPSIS);
	if (removed.length === 1 && added.length === 1 && !cut(removed[0]!) && !cut(added[0]!)) {
		const runs = changedWordRuns(lines[removed[0]!]!.slice(2), lines[added[0]!]!.slice(2));
		if (removed[0]! >= firstStyled) rows[removed[0]!] = markedRow("< ", runs.removed, "toolDiffRemoved");
		if (added[0]! >= firstStyled) rows[added[0]!] = markedRow("> ", runs.added, "toolDiffAdded");
		return i;
	}
	for (const k of removed) if (k >= firstStyled) rows[k] = [{ t: lines[k]!, s: "toolDiffRemoved" }];
	for (const k of added) if (k >= firstStyled) rows[k] = [{ t: lines[k]!, s: "toolDiffAdded" }];
	return i;
}

/** `columnCut`: the column cap cut rows, which end in the ellipsis. */
export function styleGitRows(
	lines: readonly string[],
	rows: TspText[],
	first: number,
	end: number,
	firstStyled: number,
	format: GitOutput,
	columnCut = false,
): void {
	if (format.view !== "patch") {
		for (let i = Math.max(first, firstStyled); i < end; i++) rows[i] = gitRow(lines[i]!, format);
		return;
	}
	// Adjacent ---/+++ file headers establish the patch. Hunk lengths bound its body so a later
	// commit message (or a literal '---' inside a removal) cannot extend or start a hunk.
	let oldHeader = false;
	let file = false;
	let language: string | undefined;
	let oldLeft = 0;
	let newLeft = 0;
	const body: number[] = [];
	for (let i = first; i < end; i++) {
		const line = lines[i]!;
		const mark = line[0];
		if (line === "\\ No newline at end of file" && file) continue;
		if (oldLeft || newLeft) {
			if ((mark === " " && oldLeft && newLeft) || (mark === "-" && oldLeft) || (mark === "+" && newLeft)) {
				if (mark !== "+") oldLeft--;
				if (mark !== "-") newLeft--;
				body.push(i);
				continue;
			}
			oldLeft = newLeft = 0;
			file = false;
		}
		if (body.length) {
			styleHunk(lines, rows, body, firstStyled, language, columnCut);
			body.length = 0;
		}
		const normalEnd = styleNormalHunk(lines, rows, i, end, firstStyled, columnCut);
		if (normalEnd >= 0) {
			oldHeader = file = false;
			i = normalEnd - 1;
			continue;
		}
		const check = FORMAT_CHECK_HEADER.exec(line);
		if (check) {
			// Context and changed rows to the next header or any other row; no lengths bound them.
			let k = i + 1;
			while (k < end && FORMAT_CHECK_ROW.test(lines[k]!)) body.push(k++);
			if (body.length) {
				styleHunk(lines, rows, body, firstStyled, fileLanguage(check[1]!), columnCut);
				body.length = 0;
			}
			oldHeader = file = false;
			i = k - 1;
			continue;
		}
		const hunk = file && HUNK_HEADER.exec(line);
		if (hunk) {
			oldLeft = Number(hunk[1] ?? 1);
			newLeft = Number(hunk[2] ?? 1);
		} else {
			file = oldHeader && line.startsWith("+++ ") && line.length > 4;
			// A deleted file's `+++ /dev/null` names no grammar, but its hunks have no context rows either.
			if (file) language = headerLanguage(line);
			oldHeader = line.startsWith("--- ") && line.length > 4;
		}
	}
	if (body.length) styleHunk(lines, rows, body, firstStyled, language, columnCut);
}
