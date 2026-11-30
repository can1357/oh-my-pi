import { changedWordRuns, type WordRun } from "@oh-my-pi/pi-tui/text/diff";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { COLUMN_ELLIPSIS } from "../../../tools/streaming-output";
import { DIGITS, nameTable } from "./args";
import type { BashOutputFormat } from "./classify";
import { fileLanguage, fileOutputFormat, PATH_LINE_DELIMITER, styleMatchBody } from "./file";
import { filePathSpans, PATH_LIST } from "./list";

/** `patch-rows`: rows a filter kept from a patch. Without the hunk lengths, each row stands alone. */
export type GitOutput = { kind: "git" } & (
	| { view: "patch" | "patch-rows" | "status" | "branch" | "worktree" }
	| { view: "summary"; stat: "full" | "compact" | undefined; hash: "oneline" | "commit" | undefined }
	| { view: "grep"; numbered: boolean; revision?: string; directory?: string }
);

/** `git show REV:PATH`: the blob's rows, unless PATH names a directory and Git lists the tree instead. */
export interface GitBlobOutput {
	readonly kind: "git-blob";
	/** The heading a tree listing starts with: `tree REV:PATH`. */
	readonly tree: string;
	readonly format: BashOutputFormat;
}

type HistoryCommand = "diff" | "log" | "show";

const STAT = /^(?:--stat(?:=\d+(?:,\d+(?:,\d+)?)?)?|--compact-summary)$/;
/** A `--pretty`/`--format` layout that starts with the abbreviated or full hash. */
const ONELINE_FORMAT = /^(?:t?format:)?%[hH](?: %[ac][diIr])?(?: %s)?$/;
const COMMIT_PRETTY = nameTable("short medium full fuller");
const DATE_FORMATS = nameTable(
	"short iso iso8601 iso-strict iso8601-strict relative human local rfc rfc2822 raw unix default",
);
const LOG_COUNT = /^(?:-\d+|-n\d+|--max-count=\d+)$/;
const LOG_SWITCHES = nameTable("--all --reverse --no-merges --decorate --no-decorate");
const PATCH = /^(?:-U\d+|-p|--patch)$/;

const GREP_SWITCHES = /^-[nHFEGiwv]+$/;
const LS_FILES_SWITCHES = /^-[cdmo]+$/;
const LS_FILES_LONG = nameTable("--cached --deleted --modified --others --exclude-standard");
const STATUS_SHORT = nameTable("-s -sb -bs --short --porcelain --porcelain=v1");
const STATUS_OTHER = nameTable("-b --branch -u -uall -unormal -uno");
/** `git show <revision>:<path>` prints one blob. */
const BLOB = /^(?!-)[\w./@~^-]+:(.+)$/;
const REVISION = /^(?!-)[\w./~^@-]+$/;

const WORKTREE_ROW = /^(.*\S)( +)([\da-f]{4,64})( +(?:\[\S+\]|\(detached HEAD\))(?: (?:locked|prunable))*)$/;
const CURRENT_BRANCH_ROW = /^\* \S+$/;
const GREP_PREFIX = /^([^:]+):/;
const NUMBERED_GREP_PREFIX = /^([^:]+):0*[1-9]\d*:/;
/** Ignored `!!` rows need `--ignored`, which the status parser rejects. */
const STATUS_ROW = /^(?:[ MADRCUT]{2}|\?\?) \S/;
/** Both columns of an unmerged path together name its conflict. */
const UNMERGED_STATUS = /^(?:DD|AU|UD|UA|DU|AA|UU) /;
/** A rename or copy in either column: the row shows `ORIG -> PATH`. */
const RENAMED_STATUS = /^(?:[RC].|.[RC]) /;
const ONELINE_HASH = /^([\da-f]{4,64})(?= |$)/;
const COMMIT_HASH = /^commit ([\da-f]{40}(?:[\da-f]{24})?)(?= |$)/;
/** A diffstat row: ` PATH | 12 ++--`, ` PATH | 0`, ` PATH | Bin 0 -> 9 bytes`. Git pads PATH to align the bars. */
const STAT_ROW = /^ (\S(?:.*\S)?)( +\| +(?:\d+(?: (?=[+-]))?|Bin(?: \d+ -> \d+ bytes)?))(\+*)(-*)$/;
/** The note `--compact-summary` appends to a created, deleted or re-moded path. */
const COMPACT_NOTE = / \((?:new(?: \+[lx])?|gone|mode [+-][lx])\)$/;
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: |$)/;

/** Two paths around the 4-character rename arrow at `arrow` (` -> ` in status, ` => ` in a diffstat); one path at -1. */
function renameSpans(path: string, arrow: number): TspSpan[] {
	if (arrow < 0) return filePathSpans(path);
	return [
		...filePathSpans(path.slice(0, arrow)),
		{ t: path.slice(arrow, arrow + 4) },
		...filePathSpans(path.slice(arrow + 4)),
	];
}

export function gitOutputFormat(argv: readonly string[]): GitOutput | GitBlobOutput | typeof PATH_LIST | undefined {
	if (argv[0] === "diff") {
		return argv.length === 4 &&
			argv[1] === "-u" &&
			argv[2] &&
			!argv[2].startsWith("-") &&
			argv[3] &&
			!argv[3].startsWith("-")
			? { kind: "git", view: "patch" }
			: undefined;
	}
	if (argv[0] !== "git") return undefined;
	let i = 1;
	while (argv[i] === "--no-pager" || (argv[i] === "-C" && argv[i + 1])) i += argv[i] === "-C" ? 2 : 1;
	const cmd = argv[i++];
	if (cmd === "show" && i + 1 === argv.length) {
		const blob = BLOB.exec(argv[i]!);
		const format = blob && fileOutputFormat(blob[1]!);
		if (format) return { kind: "git-blob", tree: `tree ${argv[i]}`, format };
	}
	if (cmd === "worktree")
		return argv[i] === "list" && i + 1 === argv.length ? { kind: "git", view: "worktree" } : undefined;
	if (cmd === "branch") {
		if (i < argv.length && argv[i++] !== "--list") return undefined;
		for (; i < argv.length; i++) if (argv[i]!.startsWith("-")) return undefined;
		return { kind: "git", view: "branch" };
	}
	if (cmd === "grep") return gitGrepFormat(argv, i);

	// Once Git consumes --, the remaining pathspecs cannot change the output format.
	const dash = argv.indexOf("--", i);
	const end = dash < 0 ? argv.length : dash;
	if (cmd === "ls-files") {
		for (; i < end; i++) {
			const arg = argv[i]!;
			if (arg.startsWith("-") && !LS_FILES_SWITCHES.test(arg) && !Object.hasOwn(LS_FILES_LONG, arg))
				return undefined;
		}
		return PATH_LIST;
	}
	if (cmd === "status") {
		let short = false;
		for (; i < end; i++) {
			const arg = argv[i]!;
			if (!arg.startsWith("-")) continue;
			if (Object.hasOwn(STATUS_SHORT, arg)) short = true;
			else if (!Object.hasOwn(STATUS_OTHER, arg)) return undefined;
		}
		return short ? { kind: "git", view: "status" } : undefined;
	}
	if (cmd === "diff" || cmd === "log" || cmd === "show") return historyFormat(cmd, argv, i, end);
	return undefined;
}

function gitGrepFormat(argv: readonly string[], i: number): GitOutput | undefined {
	let pattern = false;
	let numbered = false;
	let operand: string | undefined;
	for (; i < argv.length && argv[i] !== "--"; i++) {
		const arg = argv[i]!;
		if (!pattern && GREP_SWITCHES.test(arg)) numbered ||= arg.includes("n");
		else if (!pattern && arg === "--line-number") numbered = true;
		else if (!pattern && (arg === "--cached" || arg === "--no-color")) continue;
		else if (!pattern && arg === "-e" && i + 1 < argv.length) {
			pattern = true;
			i++;
		} else if (!pattern && !arg.startsWith("-")) pattern = true;
		// One operand after the pattern and before -- can only be a revision.
		else if (!operand && REVISION.test(arg)) operand = arg;
		else return undefined;
	}
	if (!pattern) return undefined;
	// A literal pathspec like a.ts:9:other.py could make part of the name look like source.
	for (let j = i + 1; j < argv.length; j++) {
		const path = argv[j]!;
		if (numbered ? PATH_LINE_DELIMITER.test(path) : path.includes(":")) return undefined;
	}
	const revision = operand && `${operand}:`;
	const directory = operand && i === argv.length ? (operand.endsWith("/") ? operand : `${operand}/`) : undefined;
	return { kind: "git", view: "grep", numbered, revision, directory };
}

/** The blob's format, or none when `text` (its rows, from the first) starts with a tree listing's heading. */
export function gitBlobFormat(blob: GitBlobOutput, text: string): BashOutputFormat | undefined {
	const next = text[blob.tree.length];
	const listing = (next === undefined || next === "\n" || next === "\r") && text.startsWith(blob.tree);
	return listing ? undefined : blob.format;
}

/** `git diff`, `log` and `show` with options in `argv[i..end)`: a patch, or a commit/stat summary. */
function historyFormat(
	cmd: HistoryCommand,
	argv: readonly string[],
	i: number,
	end: number,
): GitOutput | typeof PATH_LIST | undefined {
	let explicitPatch = false;
	let noPatch = false;
	let stat: "full" | "compact" | undefined;
	let names = false;
	let hash: "oneline" | "commit" | undefined = cmd === "diff" ? undefined : "commit";
	for (; i < end; i++) {
		const arg = argv[i]!;
		if (!arg.startsWith("-")) {
			if (cmd === "show" && arg.includes(":")) return undefined;
			continue;
		}
		if (STAT.test(arg)) stat = arg === "--compact-summary" || stat === "compact" ? "compact" : "full";
		else if (arg === "--no-color") continue;
		else if (cmd === "diff") {
			if (arg === "--name-only") names = true;
			else if (PATCH.test(arg)) explicitPatch = true;
			else if (arg !== "--cached" && arg !== "--staged" && arg !== "--no-ext-diff") return undefined;
		} else if (arg === "--oneline") hash = "oneline";
		else if (arg.startsWith("--pretty=") || arg.startsWith("--format=")) {
			const pretty = arg.slice(arg.indexOf("=") + 1);
			if (pretty === "oneline" || ONELINE_FORMAT.test(pretty)) hash = "oneline";
			else if (Object.hasOwn(COMMIT_PRETTY, pretty)) hash = "commit";
			else if (pretty) return undefined;
			else hash = undefined;
		} else if (arg === "-s" || arg === "--no-patch") noPatch = true;
		else if (arg.startsWith("--date=") && Object.hasOwn(DATE_FORMATS, arg.slice("--date=".length))) continue;
		else if (cmd === "show") {
			if (PATCH.test(arg)) explicitPatch = true;
			else if (arg !== "--no-ext-diff") return undefined;
		} else if (arg === "-n" && i + 1 < end && DIGITS.test(argv[i + 1]!)) i++;
		else if (!LOG_COUNT.test(arg) && !Object.hasOwn(LOG_SWITCHES, arg)) return undefined;
	}
	if (noPatch && (explicitPatch || stat)) return undefined;
	if (explicitPatch && (names || stat)) return undefined;
	if (names) return stat ? undefined : PATH_LIST;
	if (stat || noPatch || cmd === "log") return { kind: "git", view: "summary", stat, hash };
	return { kind: "git", view: "patch" };
}

function gitRow(line: string, format: GitOutput): TspText {
	if (format.view === "patch-rows") {
		// A `---` or `+++` row may be a file header as well as a change.
		if (line.startsWith("---") || line.startsWith("+++")) return line;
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
		const prefix = format.numbered ? NUMBERED_GREP_PREFIX : GREP_PREFIX;
		let offset = 0;
		let match = prefix.exec(line);
		if (format.revision && line.startsWith(format.revision)) {
			const treeMatch = prefix.exec(line.slice(format.revision.length));
			// Without --, `file.ts:other.py:text` could be a file and its contents,
			// or a revision, path and contents. Don't guess which grammar owns it.
			if (format.directory && match && treeMatch) return line;
			if (!format.directory || treeMatch) {
				offset = format.revision.length;
				match = treeMatch;
			}
		} else if (format.revision && !(format.directory && line.startsWith(format.directory))) return line;
		return match ? styleMatchBody(line, offset + match[0].length, fileLanguage(match[1]!)) : line;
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
		const hash =
			format.hash === "oneline" ? ONELINE_HASH.exec(line) : format.hash === "commit" && COMMIT_HASH.exec(line);
		if (hash) {
			const spans: TspSpan[] = [];
			if (format.hash === "commit") spans.push({ t: "commit " });
			spans.push({ t: hash[1]!, s: "accent" });
			if (hash[0].length < line.length) spans.push({ t: line.slice(hash[0].length) });
			return spans;
		}
		const row = format.stat && STAT_ROW.exec(line);
		if (row) {
			let path = row[1]!;
			const note = format.stat === "compact" ? (COMPACT_NOTE.exec(path)?.[0] ?? "") : "";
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

/** Overlay inverse runs on the original patch row. Word matching can normalize the unchanged whitespace. */
function markedRow(line: string, runs: readonly WordRun[], color: string): TspSpan[] {
	const spans: TspSpan[] = [];
	const inverse = `${color} inverse`;
	let start = 0;
	let offset = 1; // Skip the patch marker.
	for (const { text, changed } of runs) {
		if (changed) {
			if (!line.startsWith(text, offset)) return [{ t: line, s: color }];
			if (start < offset) spans.push({ t: line.slice(start, offset), s: color });
			spans.push({ t: text, s: inverse });
			start = offset + text.length;
		}
		offset += text.length;
	}
	if (start < line.length) spans.push({ t: line.slice(start), s: color });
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
			if (removed >= firstStyled) rows[removed] = markedRow(lines[removed]!, runs.removed, "toolDiffRemoved");
			rows[added] = markedRow(lines[added]!, runs.added, "toolDiffAdded");
			continue;
		}
		for (let j = start; j < k; j++) {
			const i = body[j]!;
			if (i >= firstStyled) rows[i] = [{ t: lines[i]!, s: j < split ? "toolDiffRemoved" : "toolDiffAdded" }];
		}
	}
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
