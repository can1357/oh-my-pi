/**
 * Foreign tool calls and results as OMP's own tools.
 *
 * Claude Code, Codex and Antigravity name their tools and arguments their own way (`Bash`, `exec_command`,
 * `run_command`; `file_path`, `CommandLine`) and report results in their own envelopes (`Exit code 1`,
 * `Process exited with code 0`, `N\t` line prefixes). An imported session is rewritten into the OMP tool that
 * does the same thing — `bash`, `read`, `write`, `edit`, `grep`, `glob`, `web_search`, `todo`, `task`, `eval`,
 * MCP tools — with OMP's arguments, result text and render details, so its transcript draws like a native one
 * and the model continues with tools it has. A tool without an OMP counterpart keeps its foreign name,
 * arguments and result.
 *
 * @example
 * ```ts ignore
 * const tools = new ForeignToolTranslator("claude");
 * const assistant = tools.message(importedAssistant); // `Bash {command, description}` → `bash {i, command}`
 * const result = tools.message(importedResult, record.toolUseResult); // `Exit code 1\n…` → `details.exitCode`
 * ```
 */
import * as path from "node:path";
import type {
	AssistantMessage,
	ImageContent,
	TextContent,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { editDiffString } from "@oh-my-pi/pi-natives";
import { compactDiffText, parseUnifiedDiff } from "@oh-my-pi/pi-tui/text/diff";
import { isRecord } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD, type TspDiffHunk } from "@oh-my-pi/pi-wire";
import { normalizeToLF } from "../edit/normalize";
import { createMCPToolName } from "../mcp/tool-bridge";
import { type BashToolDetails, formatEmptyOutputNotice, formatExitCodeNotice } from "../tools/details/bash";
import type { EditToolDetails, EditToolPerFileResult, Operation } from "../tools/details/edit";
import type { EvalCellResult, EvalStatusEvent, EvalToolDetails } from "../tools/details/eval";
import type { ReadToolDetails } from "../tools/details/read";
import type { TodoItem, TodoPhase, TodoStatus, TodoToolDetails } from "../tools/details/todo";
import type { ToolCommandRenderDispatch } from "../tools/details/tool-commands";
import { boundLoadedFileChanges, FileChangeBudget } from "../tools/file-change-limits";
import { formatNumberedLines } from "../tools/hashline-format";
import { DEFAULT_INIT_PHASE, formatTodoSummary } from "../tools/todo";
import { quotePosixArgument } from "../utils/shell-quote";
import { stringField } from "./foreign-session-jsonl";
import type { ForeignSessionSource } from "./foreign-session-store";

/** A message an importer builds from a foreign transcript. */
export type ForeignMessage = UserMessage | AssistantMessage | ToolResultMessage;

type Args = Record<string, unknown>;
type ResultContent = ToolResultMessage["content"];

/** A foreign tool result, as the translation of its call reads it. */
interface ForeignResult {
	/** The text parts, joined by newlines. */
	readonly text: string;
	readonly content: ResultContent;
	readonly isError: boolean;
	/** Structured data the source keeps beside the result: Claude's `toolUseResult`, Codex's patch changes. */
	readonly extra: unknown;
}

/** The parts of a result a translation replaces; the foreign ones stay where it gives none. */
interface NativeResult {
	readonly content?: ResultContent;
	readonly details?: unknown;
	readonly isError?: boolean;
}

/** The OMP tool call doing what a foreign call did. */
interface NativeCall {
	readonly name: string;
	readonly args: Args;
	/** Why the call ran, in the source's own words (Claude's `description`, agy's `toolSummary`). */
	readonly intent?: string;
	/**
	 * The OMP tool goes by the foreign custom-tool wire name too (Codex's `apply_patch` is OMP's edit in
	 * apply_patch mode), so the call keeps it; any other translated call replays as OMP's own function.
	 */
	readonly keepsWireName?: true;
	/** The call's result as that OMP tool reports it; absent, or `undefined` from it: the foreign result as is. */
	readonly result?: (result: ForeignResult) => NativeResult | undefined;
}

/** Maps one foreign tool's arguments to OMP's call; `undefined` keeps the foreign call. */
type CallTranslation = (args: Args) => NativeCall | undefined;

/** A whole positive integer argument. */
function positiveInt(args: Args, key: string): number | undefined {
	const value = args[key];
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

// ─── bash ───────────────────────────────────────────────────────────────────

/** A command's output and how it ended, as a foreign result reports them. */
interface ShellOutcome {
	readonly output: string;
	/** Absent while the command still runs (backgrounded) or when the source does not say. */
	readonly exitCode?: number;
	readonly wallTimeMs?: number;
}

function bashCall(
	call: { command: string; cwd?: string; timeoutMs?: number; intent?: string },
	outcome: (result: ForeignResult) => ShellOutcome | undefined,
): NativeCall {
	const timeout = call.timeoutMs === undefined ? undefined : Math.ceil(call.timeoutMs / 1000);
	return {
		name: "bash",
		args: { command: call.command, ...(call.cwd ? { cwd: call.cwd } : {}), ...(timeout ? { timeout } : {}) },
		intent: call.intent,
		result: result => {
			const ended = outcome(result);
			if (!ended) return undefined;
			const { exitCode, wallTimeMs } = ended;
			const failed = exitCode !== undefined && exitCode !== 0;
			const output = ended.output.replaceAll("\r\n", "\n") || formatEmptyOutputNotice(exitCode);
			const details: BashToolDetails = {
				...(failed ? { exitCode } : {}),
				...(wallTimeMs !== undefined ? { wallTimeMs } : {}),
				...(timeout ? { timeoutSeconds: timeout } : {}),
			};
			return {
				content: [
					{ type: "text", text: failed ? `${output}\n\n${formatExitCodeNotice(exitCode)}` : output },
					...result.content.filter((part): part is ImageContent => part.type === "image"),
				],
				details,
				isError: result.isError || failed,
			};
		},
	};
}

/** Programs a `[shell, -c, script]` argv runs the script with. */
const SCRIPT_SHELLS: Readonly<Record<string, true>> = {
	bash: true,
	zsh: true,
	sh: true,
	dash: true,
	ksh: true,
	fish: true,
};
/** An argument a POSIX shell reads literally without quotes. */
const PLAIN_ARGUMENT = /^[\w@%+=:,./-]+$/;

/** A command given as a script or as argv (`["bash", "-lc", script]` unwrapped), as one bash command. */
function shellCommand(command: unknown): string | undefined {
	if (typeof command === "string") return command || undefined;
	if (!Array.isArray(command) || command.length === 0) return undefined;
	const argv: string[] = [];
	for (const arg of command) {
		if (typeof arg !== "string") return undefined;
		argv.push(arg);
	}
	const [program, flag, script] = argv;
	if (argv.length === 3 && SCRIPT_SHELLS[path.basename(program!)] && (flag === "-c" || flag === "-lc")) {
		return script || undefined;
	}
	return argv.map(arg => (PLAIN_ARGUMENT.test(arg) ? arg : quotePosixArgument(arg))).join(" ");
}

// ─── read ───────────────────────────────────────────────────────────────────

/** Lines a read returned, as file text and the number of its first line. */
interface FileLines {
	readonly text: string;
	readonly startLine: number;
}

/** OMP's read target: the path with a `:start-end` (inclusive) or `:start-` selector. */
function readTarget(file: string, start: number | undefined, end: number | undefined): string {
	if (end !== undefined) return `${file}:${start ?? 1}-${end}`;
	return start === undefined || start === 1 ? file : `${file}:${start}-`;
}

function readCall(target: string, lines?: (result: ForeignResult) => FileLines | undefined): NativeCall {
	return {
		name: "read",
		args: { path: target },
		result: lines
			? result => {
					if (result.isError || result.content.some(part => part.type === "image")) return undefined;
					const file = lines(result);
					if (!file) return undefined;
					const details: ReadToolDetails = {
						kind: "file",
						displayContent: { text: file.text, startLine: file.startLine },
					};
					return {
						content: [{ type: "text", text: formatNumberedLines(file.text, file.startLine) }],
						details,
					};
				}
			: undefined,
	};
}

/** File lines from text whose every line is numbered by `row` (number, then text), numbers consecutive. */
function numberedLines(text: string, row: RegExp): FileLines | undefined {
	const rows = text.split("\n");
	if (rows.at(-1) === "") rows.pop();
	const lines: string[] = [];
	let startLine: number | undefined;
	for (const line of rows) {
		const match = row.exec(line);
		if (!match) return undefined;
		const number = Number(match[1]);
		if (startLine === undefined) startLine = number;
		else if (number !== startLine + lines.length) return undefined;
		lines.push(match[2] ?? "");
	}
	return startLine === undefined ? undefined : { text: lines.join("\n"), startLine };
}

// ─── edit / write ───────────────────────────────────────────────────────────

/** One search-and-replace, in the `replace` edit schema's names. */
interface Replacement {
	old_string: string;
	new_string: string;
	replace_all?: boolean;
}

/** An `edit` call in the `replace` schema (several replacements as `edits`); `diff` reads the changes made. */
function editCall(
	file: string,
	replacements: readonly Replacement[],
	diff?: (result: ForeignResult) => EditToolDetails | undefined,
): NativeCall | undefined {
	if (replacements.length === 0) return undefined;
	return {
		name: "edit",
		args: replacements.length === 1 ? { path: file, ...replacements[0] } : { path: file, edits: replacements },
		result: diff
			? result => {
					if (result.isError) return undefined;
					const details = diff(result);
					return details ? { details } : undefined;
				}
			: undefined,
	};
}

function replacement(args: Args, oldKey: string, newKey: string, allKey?: string): Replacement | undefined {
	const oldText = args[oldKey];
	const newText = args[newKey];
	if (typeof oldText !== "string" || typeof newText !== "string") return undefined;
	const all = allKey === undefined ? undefined : args[allKey];
	return { old_string: oldText, new_string: newText, ...(typeof all === "boolean" ? { replace_all: all } : {}) };
}

function replacements(value: unknown, read: (args: Args) => Replacement | undefined): Replacement[] {
	if (!Array.isArray(value)) return [];
	const out: Replacement[] = [];
	for (const item of value) {
		const edit = isRecord(item) ? read(item) : undefined;
		if (!edit) return [];
		out.push(edit);
	}
	return out;
}

/** The first changed line on the new side, as an edit result names it. */
function firstChangedLine(hunks: readonly TspDiffHunk[]): number | undefined {
	for (const hunk of hunks) {
		let line = hunk.newStart;
		for (const row of hunk.lines) {
			if (row.startsWith("+") || row.startsWith("-")) return line;
			line++;
		}
	}
	return undefined;
}

function fileEdit(file: string, hunks: readonly TspDiffHunk[], op?: Operation): EditToolPerFileResult {
	return {
		path: file,
		diff: compactDiffText(hunks),
		firstChangedLine: firstChangedLine(hunks),
		...(op ? { op } : {}),
	};
}

/** An edit result's details over its files, shaped as the edit tool aggregates them. */
function editDetails(files: readonly EditToolPerFileResult[]): EditToolDetails | undefined {
	if (files.length === 0) return undefined;
	if (files.length === 1) return files[0];
	return {
		diff: files
			.map(file => file.diff)
			.filter(Boolean)
			.join("\n"),
		firstChangedLine: files.find(file => file.firstChangedLine !== undefined)?.firstChangedLine,
		perFileResults: [...files],
	};
}

/** Hunks of a structured patch (`{oldStart, newStart, lines}` each, as Claude records them). */
function structuredHunks(value: unknown): TspDiffHunk[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const hunks: TspDiffHunk[] = [];
	for (const hunk of value) {
		if (!isRecord(hunk) || typeof hunk.oldStart !== "number" || typeof hunk.newStart !== "number") return undefined;
		if (!Array.isArray(hunk.lines) || !hunk.lines.every(line => typeof line === "string")) return undefined;
		hunks.push({ oldStart: hunk.oldStart, newStart: hunk.newStart, lines: hunk.lines });
	}
	return hunks;
}

/** A numbered diff row: side marker, line number, `|`. */
const DIFF_ROW = /^([ +-])(\d+)\|/;

/** The diff of replacing `oldText` by `newText` where `oldText` starts at file line `startLine`. */
function replacementDetails(file: string, oldText: string, newText: string, startLine: number): EditToolDetails {
	const { diff, firstChangedLine } = editDiffString(normalizeToLF(oldText), normalizeToLF(newText), file);
	const shift = startLine - 1;
	return {
		path: file,
		diff: diff
			.split("\n")
			.map(row => {
				const match = DIFF_ROW.exec(row);
				return match ? `${match[1]}${Number(match[2]) + shift}|${row.slice(match[0].length)}` : row;
			})
			.join("\n"),
		firstChangedLine: firstChangedLine === undefined ? undefined : firstChangedLine + shift,
	};
}

// ─── search ─────────────────────────────────────────────────────────────────

/** A directory and a file glob as one OMP search path; a bare file glob still matches at any depth under it. */
function scopedPath(dir: string | undefined, glob: string | undefined): string | undefined {
	if (!glob) return dir;
	if (!dir || path.isAbsolute(glob)) return glob;
	const base = dir.replace(/\/+$/, "");
	return glob.includes("/") ? `${base}/${glob}` : `${base}/**/${glob}`;
}

function grepCall(
	pattern: string | undefined,
	target: string | undefined,
	ignoreCase: boolean,
): NativeCall | undefined {
	if (!pattern) return undefined;
	return {
		name: "grep",
		args: { pattern, ...(target ? { path: target } : {}), ...(ignoreCase ? { case: false } : {}) },
	};
}

function globCall(dir: string | undefined, pattern: string | undefined): NativeCall | undefined {
	if (!pattern) return undefined;
	const target = !dir || path.isAbsolute(pattern) ? pattern : `${dir.replace(/\/+$/, "")}/${pattern}`;
	return { name: "glob", args: { path: target } };
}

/** A web search with the source's domain filters as `site:` operators. */
function webSearchCall(
	query: string | undefined,
	allowed: readonly string[] = [],
	blocked: readonly string[] = [],
): NativeCall | undefined {
	if (!query) return undefined;
	const filters = [allowed.map(domain => `site:${domain}`).join(" OR "), ...blocked.map(domain => `-site:${domain}`)];
	return { name: "web_search", args: { query: [query, ...filters].filter(Boolean).join(" ") } };
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];
}

// ─── todo / task ────────────────────────────────────────────────────────────

/**
 * A foreign plan as a todo `init` whose result carries the list with its statuses, so the resumed session's
 * todo list is the plan where the source left it.
 */
function todoCall(items: readonly TodoItem[] | undefined): NativeCall | undefined {
	if (!items) return undefined;
	const phases: TodoPhase[] = items.length > 0 ? [{ name: DEFAULT_INIT_PHASE, tasks: [...items] }] : [];
	const details: TodoToolDetails = { op: "init", phases, storage: "session" };
	return {
		name: "todo",
		args: {
			op: "init",
			list: phases.map(phase => ({ phase: phase.name, items: phase.tasks.map(task => task.content) })),
		},
		result: result =>
			result.isError ? undefined : { content: [{ type: "text", text: formatTodoSummary(phases, []) }], details },
	};
}

/** Plan items whose text and status sit under `textKey` and `statusKey`; `undefined` unless every item has text. */
function todoItems(value: unknown, textKey: string, statusKey: string): TodoItem[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const items: TodoItem[] = [];
	for (const item of value) {
		if (!isRecord(item)) return undefined;
		const content = stringField(item, textKey);
		if (!content) return undefined;
		items.push({ content, status: todoStatus(item[statusKey]) });
	}
	return items;
}

function todoStatus(value: unknown): TodoStatus {
	switch (value) {
		case "in_progress":
			return "in_progress";
		case "completed":
		case "done":
			return "completed";
		case "cancelled":
		case "canceled":
		case "abandoned":
			return "abandoned";
		default:
			return "pending";
	}
}

// ─── Claude Code ────────────────────────────────────────────────────────────

const CLAUDE_EXIT = /^Exit code (-?\d+)(?:\n|$)/;

/** Claude reports a failed command as `Exit code N` over its output; a success is the bare output. */
function claudeShellOutcome(result: ForeignResult): ShellOutcome | undefined {
	const exit = CLAUDE_EXIT.exec(result.text);
	if (exit) return { output: result.text.slice(exit[0].length), exitCode: Number(exit[1]) };
	// A rejected or interrupted call states why in its own words.
	if (result.isError) return undefined;
	const backgrounded = isRecord(result.extra) && result.extra.backgroundTaskId !== undefined;
	return { output: result.text, exitCode: backgrounded ? undefined : 0 };
}

/** Claude numbers read lines `N\t` (formerly right-aligned `N→`). */
const CLAUDE_READ_ROW = /^\s*(\d+)(?:\t|→)(.*)$/;
/** The harness note Claude appends after a read's lines. */
const CLAUDE_REMINDER = /(?:^|\n)<system-reminder>/;

function claudeFileLines(result: ForeignResult): FileLines | undefined {
	const file = isRecord(result.extra) && isRecord(result.extra.file) ? result.extra.file : undefined;
	if (file && typeof file.content === "string") {
		return { text: file.content, startLine: positiveInt(file, "startLine") ?? 1 };
	}
	const reminder = result.text.search(CLAUDE_REMINDER);
	return numberedLines(reminder < 0 ? result.text : result.text.slice(0, reminder), CLAUDE_READ_ROW);
}

/** Claude records an edit's changes as a structured patch beside its result. */
function claudeEditDetails(file: string): (result: ForeignResult) => EditToolDetails | undefined {
	return result => {
		const hunks = isRecord(result.extra) ? structuredHunks(result.extra.structuredPatch) : undefined;
		return hunks && hunks.length > 0 ? editDetails([fileEdit(file, hunks)]) : undefined;
	};
}

/** Claude's `Task` (since renamed `Agent`) as an OMP `task` running the same brief. */
function claudeTask(args: Args): NativeCall | undefined {
	const task = stringField(args, "prompt");
	if (!task) return undefined;
	return {
		name: "task",
		args: { agent: stringField(args, "subagent_type") ?? "task", task },
		intent: stringField(args, "description"),
	};
}

const CLAUDE_TOOLS: Readonly<Record<string, CallTranslation>> = {
	Bash: args => {
		const command = stringField(args, "command");
		return command
			? bashCall(
					{ command, timeoutMs: positiveInt(args, "timeout"), intent: stringField(args, "description") },
					claudeShellOutcome,
				)
			: undefined;
	},
	Read: args => {
		const file = stringField(args, "file_path");
		if (!file) return undefined;
		const offset = positiveInt(args, "offset");
		const limit = positiveInt(args, "limit");
		return readCall(readTarget(file, offset, limit && (offset ?? 1) + limit - 1), claudeFileLines);
	},
	Write: args => {
		const file = stringField(args, "file_path");
		return file && typeof args.content === "string"
			? { name: "write", args: { path: file, content: args.content } }
			: undefined;
	},
	Edit: args => {
		const file = stringField(args, "file_path");
		const edit = replacement(args, "old_string", "new_string", "replace_all");
		return file && edit ? editCall(file, [edit], claudeEditDetails(file)) : undefined;
	},
	MultiEdit: args => {
		const file = stringField(args, "file_path");
		const edits = replacements(args.edits, edit => replacement(edit, "old_string", "new_string", "replace_all"));
		return file ? editCall(file, edits, claudeEditDetails(file)) : undefined;
	},
	Grep: args =>
		grepCall(
			stringField(args, "pattern"),
			scopedPath(stringField(args, "path"), stringField(args, "glob")),
			args["-i"] === true,
		),
	Glob: args => globCall(stringField(args, "path"), stringField(args, "pattern")),
	LS: args => {
		const dir = stringField(args, "path");
		return dir ? readCall(dir) : undefined;
	},
	WebFetch: args => {
		const url = stringField(args, "url");
		return url ? { ...readCall(url), intent: stringField(args, "prompt") } : undefined;
	},
	WebSearch: args =>
		webSearchCall(stringField(args, "query"), strings(args.allowed_domains), strings(args.blocked_domains)),
	TodoWrite: args => todoCall(todoItems(args.todos, "content", "status")),
	Task: claudeTask,
	Agent: claudeTask,
};

/** Claude names MCP tools `mcp__<server>__<tool>`. */
function claudeMcpName(name: string): string | undefined {
	if (!name.startsWith("mcp__")) return undefined;
	const rest = name.slice("mcp__".length);
	const split = rest.indexOf("__");
	return split > 0 ? createMCPToolName(rest.slice(0, split), rest.slice(split + 2)) : undefined;
}

// ─── Codex ──────────────────────────────────────────────────────────────────

const CODEX_EXIT = /^(?:Exit code: |Process exited with code )(-?\d+)$/;
const CODEX_WALL_TIME = /^Wall time: ([\d.]+) seconds$/;
const CODEX_HEADER = /^(?:Chunk ID|Original token count|Total output lines|Process running with session ID)\b/;
const CODEX_OUTPUT = "Output:";

/**
 * Codex wraps command output in a header (`Exit code: N` / `Process exited with code N`, `Wall time: S seconds`,
 * …) closed by an `Output:` line; older releases sent `{"output", "metadata": {exit_code, duration_seconds}}`.
 */
function codexShellOutcome(result: ForeignResult): ShellOutcome | undefined {
	const text = result.text;
	if (text.startsWith("{")) return codexJsonOutcome(text);
	// Header lines never hold `Output:`, so the first one at a line start closes the header.
	const newline = text.indexOf(`\n${CODEX_OUTPUT}`);
	const at = text.startsWith(CODEX_OUTPUT) ? 0 : newline + 1;
	if (at === 0 && !text.startsWith(CODEX_OUTPUT)) return undefined;
	let output = text.slice(at + CODEX_OUTPUT.length);
	if (output.startsWith("\n")) output = output.slice(1);
	else if (output !== "") return undefined;
	let exitCode: number | undefined;
	let wallTimeMs: number | undefined;
	for (const line of at === 0 ? [] : text.slice(0, newline).split("\n")) {
		const exit = CODEX_EXIT.exec(line);
		const wall = exit ? undefined : CODEX_WALL_TIME.exec(line);
		if (exit) exitCode = Number(exit[1]);
		else if (wall) wallTimeMs = Number(wall[1]) * 1000;
		else if (!CODEX_HEADER.test(line)) return undefined;
	}
	return { output, exitCode, wallTimeMs };
}

function codexJsonOutcome(text: string): ShellOutcome | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(value) || typeof value.output !== "string") return undefined;
	const metadata = isRecord(value.metadata) ? value.metadata : {};
	const exitCode = typeof metadata.exit_code === "number" ? metadata.exit_code : undefined;
	const seconds = typeof metadata.duration_seconds === "number" ? metadata.duration_seconds : undefined;
	return { output: value.output, exitCode, wallTimeMs: seconds === undefined ? undefined : seconds * 1000 };
}

function codexShell(command: unknown, cwd: string | undefined, args: Args): NativeCall | undefined {
	const script = shellCommand(command);
	return script
		? bashCall(
				{
					command: script,
					cwd,
					timeoutMs: positiveInt(args, "timeout_ms"),
					intent: stringField(args, "justification"),
				},
				codexShellOutcome,
			)
		: undefined;
}

/** One `patch_apply_end` file change: `{type, …}` or externally tagged `{update: {…}}`. */
function codexFileChange(change: unknown): { kind: string; body: Args } | undefined {
	if (!isRecord(change)) return undefined;
	if (typeof change.type === "string") return { kind: change.type, body: change };
	let kind: string | undefined;
	for (const key in change) {
		if (kind !== undefined) return undefined;
		kind = key;
	}
	const body = kind === undefined ? undefined : change[kind];
	return kind !== undefined && isRecord(body) ? { kind, body } : undefined;
}

/** One file a Codex patch changed, from its `patch_apply_end` change; `undefined` for a kind with no card. */
function codexPatchFile(file: string, raw: unknown): EditToolPerFileResult | undefined {
	const change = codexFileChange(raw);
	if (change?.kind === "update") {
		const diff = stringField(change.body, "unified_diff");
		const move = stringField(change.body, "move_path");
		// The diff's final newline would parse as one more (blank) context row.
		const edit = fileEdit(move ?? file, diff ? parseUnifiedDiff(diff.replace(/\n$/, "")) : [], "update");
		return move ? { ...edit, move, sourcePath: file } : edit;
	} else if (change?.kind === "add") {
		const content = typeof change.body.content === "string" ? change.body.content : "";
		const lines = content.split("\n");
		if (lines.at(-1) === "") lines.pop();
		return fileEdit(file, [{ oldStart: 0, newStart: 1, lines: lines.map(line => `+${line}`) }], "create");
	} else if (change?.kind === "delete") {
		return { path: file, diff: "", op: "delete" };
	}
	return undefined;
}

/** The content of a Codex `add` change, or undefined for any other kind or content that is not text. */
function codexAddedContent(raw: unknown): string | undefined {
	const change = codexFileChange(raw);
	return change?.kind === "add" && typeof change.body.content === "string" ? change.body.content : undefined;
}

/** An addition's card when its preview is too long to build: its path, its operation and the line it starts on. */
function codexPatchHeader(file: string): EditToolPerFileResult {
	// Refused only for content longer than the budget left, so the content is not empty and line 1 exists.
	return { path: file, diff: "", op: "create", firstChangedLine: 1 };
}

/**
 * The details of a Codex patch, from its `patch_apply_end` changes, bounded as the shared file-change
 * budget (`file-change-limits`, {@link FileChangeBudget}) bounds a loaded result: files are converted one at a
 * time and stop being converted once the next would not fit; an addition too long to fit is not converted at
 * all, and the rest get no preview.
 * Truncation sets `diffOmitted`, and `changesOmitted` counts the changed files left without a card (a move
 * once). `editedPaths` still names every changed file, omitted ones included, for compaction file lists.
 */
function codexPatchDetails(changes: unknown): EditToolDetails | undefined {
	if (!isRecord(changes)) return undefined;
	const budget = new FileChangeBudget();
	const files: EditToolPerFileResult[] = [];
	const editedPaths: string[] = [];
	let cardable = 0;
	let budgetFull = false;
	let hasDiff = false;
	let oversizedFirst: EditToolPerFileResult | undefined;
	for (const file in changes) {
		const raw = changes[file];
		const paths = codexPatchPaths(file, raw);
		editedPaths.push(...paths);
		if (paths.length > 0) cardable++;
		if (budgetFull) continue;
		// An entry with no card (an unrecognised kind) is skipped before the budget is consulted, as before.
		if (paths.length === 0) continue;
		// Refused before any conversion: a full budget, or an addition too long to fit, is never split or prefixed.
		if (budget.full) {
			budgetFull = true;
			continue;
		}
		const added = codexAddedContent(raw);
		if (added !== undefined && !budget.mayFit(added.length)) {
			budgetFull = true;
			oversizedFirst ??= codexPatchHeader(file);
			continue;
		}
		const entry = codexPatchFile(file, raw);
		if (!entry) continue;
		const separator = entry.diff && hasDiff ? 1 : 0;
		if (!budget.admit(entry.diff, separator)) {
			budgetFull = true;
			oversizedFirst ??= entry;
			continue;
		}
		if (entry.diff) hasDiff = true;
		files.push(entry);
	}
	const details = editDetails(files);
	if (!budgetFull) return details && { ...details, editedPaths };
	const shown = details ? details : oversizedFirst && { ...oversizedFirst, diff: "" };
	if (!shown) return undefined;
	// Without `details` the oversized first file is the one card.
	const changesOmitted = cardable - (details ? files.length : 1);
	return { ...shown, diffOmitted: true, ...(changesOmitted > 0 ? { changesOmitted } : {}), editedPaths };
}

/**
 * The files one Codex patch change edits, without building its preview: the same kinds
 * {@link codexPatchFile} cards, a move naming its source and destination.
 */
function codexPatchPaths(file: string, raw: unknown): string[] {
	const change = codexFileChange(raw);
	if (change?.kind === "update") {
		const move = stringField(change.body, "move_path");
		return move ? [file, move] : [file];
	}
	return change?.kind === "add" || change?.kind === "delete" ? [file] : [];
}

function codexPatchCall(input: string | undefined): NativeCall | undefined {
	if (!input) return undefined;
	return {
		name: "edit",
		args: { input },
		keepsWireName: true,
		result: result => {
			const ended = codexShellOutcome(result);
			const failed = ended?.exitCode !== undefined && ended.exitCode !== 0;
			const details = failed || result.isError ? undefined : codexPatchDetails(result.extra);
			if (!ended && !details) return undefined;
			return {
				...(ended ? { content: [{ type: "text", text: ended.output }], isError: result.isError || failed } : {}),
				...(details ? { details } : {}),
			};
		},
	};
}

/** Codex's code-mode result: `Script completed|failed`, the wall time, then `Output:` over the script's output. */
const CODEX_SCRIPT = /^Script (completed|failed)\nWall time ([\d.]+) seconds\nOutput:\n/;
/** How much of a nested call's output a status event keeps, as the eval tool bridge records them. */
const STATUS_PREVIEW_CHARS = 500;

/**
 * Codex's code mode (`exec`: JavaScript driving Codex's tools) as OMP's JS `eval` cell. What the script did through
 * those tools (the turn items Codex logged while it ran, the result's `extra`) becomes the cell's status events, and
 * the files it patched the cell's edit cards.
 */
function codexScriptCall(code: string | undefined): NativeCall | undefined {
	if (!code) return undefined;
	return {
		name: "eval",
		args: { language: "js", code },
		result: result => {
			// The envelope and the output arrive as separate parts of one stream.
			let text = "";
			for (const part of result.content) if (part.type === "text") text += part.text;
			const run = CODEX_SCRIPT.exec(text);
			const failed = run ? run[1] === "failed" : result.isError;
			const output = run ? text.slice(run[0].length) : text;
			const { events, changes, omittedChanges } = codexScriptActivity(result.extra);
			const cell: EvalCellResult = {
				index: 0,
				code,
				language: "js",
				output,
				status: failed ? "error" : "complete",
				exitCode: failed ? 1 : 0,
				...(run ? { durationMs: Number(run[2]) * 1000 } : {}),
				...(events.length > 0 ? { statusEvents: events } : {}),
			};
			const details: EvalToolDetails = {
				language: "js",
				languages: ["js"],
				cells: [cell],
				...(changes.length > 0 ? { changes } : {}),
				...(omittedChanges > 0 ? { changesOmitted: omittedChanges } : {}),
				...(failed ? { isError: true } : {}),
			};
			boundLoadedFileChanges("eval", details);
			return {
				content: [
					{ type: "text", text: output },
					...result.content.filter((part): part is ImageContent => part.type === "image"),
				],
				details,
				isError: failed,
			};
		},
	};
}

/**
 * The tool work a Codex script did, from the turn items logged while it ran: eval status events and edit cards.
 * Edit cards stop being built once the shared card/byte budget (`file-change-limits`) is full, so a script that
 * patched unbounded files costs bounded preview work; `omittedChanges` keeps the count {@link boundLoadedFileChanges}
 * would have derived from the full list (a move counts as two files).
 */
function codexScriptActivity(items: unknown): {
	events: EvalStatusEvent[];
	changes: ToolCommandRenderDispatch[];
	omittedChanges: number;
} {
	const events: EvalStatusEvent[] = [];
	const changes: ToolCommandRenderDispatch[] = [];
	let omittedChanges = 0;
	const budget = new FileChangeBudget();
	let budgetFull = false;
	if (!Array.isArray(items)) return { events, changes, omittedChanges };
	for (const item of items) {
		if (!isRecord(item)) continue;
		switch (item.type) {
			case "CommandExecution": {
				const output = (typeof item.aggregated_output === "string" ? item.aggregated_output : "").slice(
					0,
					STATUS_PREVIEW_CHARS,
				);
				const code = typeof item.exit_code === "number" ? item.exit_code : undefined;
				const failed = item.status === "failed" || (code !== undefined && code !== 0);
				events.push({
					op: "run",
					cmd: shellCommand(item.command) ?? "",
					...(code !== undefined ? { code } : {}),
					output,
					...(failed ? { hasError: true, error: output } : {}),
				});
				break;
			}
			case "McpToolCall": {
				const server = stringField(item, "server");
				const tool = stringField(item, "tool");
				if (!server || !tool) break;
				const error =
					typeof item.error === "string"
						? item.error
						: isRecord(item.error)
							? stringField(item.error, "message")
							: undefined;
				let chars = 0;
				const parts = isRecord(item.result) && Array.isArray(item.result.content) ? item.result.content : [];
				for (const part of parts) if (isRecord(part) && typeof part.text === "string") chars += part.text.length;
				const failed = error !== undefined || item.status === "failed";
				events.push({
					op: createMCPToolName(server, tool),
					chars,
					...(failed ? { hasError: true, error: error ?? "failed" } : {}),
				});
				break;
			}
			case "Extension": {
				const kind = stringField(item, "kind");
				if (kind === "web.search") events.push({ op: "web_search", query: stringField(item, "query") ?? "" });
				else if (kind) events.push({ op: kind });
				break;
			}
			case "FileChange": {
				if (!isRecord(item.changes)) break;
				for (const filePath in item.changes) {
					const raw = item.changes[filePath];
					// Refused before any conversion, as in codexPatchDetails: a full budget, or an addition too long to fit.
					const added = codexAddedContent(raw);
					if (budget.full || (added !== undefined && !budget.mayFit(added.length))) budgetFull = true;
					if (budgetFull) {
						omittedChanges += codexPatchPaths(filePath, raw).length;
						continue;
					}
					const file = codexPatchFile(filePath, raw);
					if (!file) continue;
					if (!budget.admit(file.diff)) {
						budgetFull = true;
						omittedChanges += codexPatchPaths(filePath, raw).length;
						continue;
					}
					const args = { path: file.path, ...(file.op === "delete" ? { op: "delete" } : {}) };
					changes.push({ tool: "edit", mode: "execute", exitCode: 0, args, inner: file });
				}
				break;
			}
		}
	}
	return { events, changes, omittedChanges };
}

/** Codex's `read_file` numbers lines `L<n>: `. */
const CODEX_READ_ROW = /^L(\d+): (.*)$/;

/** A web search item's action: a query (`search`), or a page it opened (`open_page`). */
function codexWebSearch(args: Args): NativeCall | undefined {
	const kind = stringField(args, "type");
	if (kind === "open_page") {
		const url = stringField(args, "url");
		return url ? readCall(url) : undefined;
	}
	// A `web_search_end` without an action carries the bare query.
	const query =
		stringField(args, "query") ?? strings(args.queries)[0] ?? (kind ? undefined : stringField(args, "input"));
	return webSearchCall(query);
}

const CODEX_TOOLS: Readonly<Record<string, CallTranslation>> = {
	shell: args => codexShell(args.command, stringField(args, "workdir"), args),
	shell_command: args => codexShell(args.command, stringField(args, "workdir"), args),
	local_shell: args => codexShell(args.command, stringField(args, "working_directory"), args),
	exec_command: args => codexShell(args.cmd, stringField(args, "workdir"), args),
	apply_patch: args => codexPatchCall(stringField(args, "input")),
	exec: args => codexScriptCall(stringField(args, "input")),
	update_plan: args => todoCall(todoItems(args.plan, "step", "status")),
	view_image: args => {
		const file = stringField(args, "path");
		return file ? readCall(file) : undefined;
	},
	read_file: args => {
		const file = stringField(args, "file_path");
		if (!file) return undefined;
		const offset = positiveInt(args, "offset");
		const limit = positiveInt(args, "limit");
		return readCall(readTarget(file, offset, limit && (offset ?? 1) + limit - 1), result =>
			numberedLines(result.text, CODEX_READ_ROW),
		);
	},
	list_dir: args => {
		const dir = stringField(args, "dir_path");
		return dir ? readCall(dir) : undefined;
	},
	grep_files: args =>
		grepCall(
			stringField(args, "pattern"),
			scopedPath(stringField(args, "path"), stringField(args, "include")),
			false,
		),
	web_search: codexWebSearch,
};

/** Codex names MCP calls `<server>/<tool>`. */
function codexMcpName(name: string): string | undefined {
	const split = name.indexOf("/");
	return split > 0 ? createMCPToolName(name.slice(0, split), name.slice(split + 1)) : undefined;
}

// ─── Antigravity ────────────────────────────────────────────────────────────

/** A truncated agy command result leads with where the full output went, then a preview of the usual result. */
const AGY_TRUNCATED =
	/^The tool's output was truncated[^\n]*\n\nHere is a preview with the middle of the output truncated:\n/;
const AGY_EXIT = /^Command exited with code (-?\d+)\.(?:\n\n(?:Command output:\n|No output from the command\.))?/;

function agyShellOutcome(result: ForeignResult): ShellOutcome | undefined {
	const notice = AGY_TRUNCATED.exec(result.text)?.[0] ?? "";
	const exit = AGY_EXIT.exec(result.text.slice(notice.length));
	if (!exit) return undefined;
	return { output: notice + result.text.slice(notice.length + exit[0].length), exitCode: Number(exit[1]) };
}

const AGY_READ_HEADER = /^Showing lines \d+-\d+ of \d+\n/;
/** agy numbers read lines `N: `. */
const AGY_READ_ROW = /^(\d+): ?(.*)$/;

function agyFileLines(result: ForeignResult): FileLines | undefined {
	const header = AGY_READ_HEADER.exec(result.text);
	return header ? numberedLines(result.text.slice(header[0].length), AGY_READ_ROW) : undefined;
}

/** agy names where a single replacement landed: `Made 1 replacement in <path> starting at line N (+a/-b lines).` */
const AGY_REPLACED_AT = /^Made 1 replacement in .* starting at line (\d+) /;

function agyEdit(args: Args): NativeCall | undefined {
	const file = stringField(args, "Path");
	if (!file) return undefined;
	const single = replacement(args, "Target", "Replacement");
	// Several replacements report no line, so their diff stays unknown.
	if (!single)
		return editCall(
			file,
			replacements(args.Edits, edit => replacement(edit, "Target", "Replacement")),
		);
	return editCall(file, [single], result => {
		const line = AGY_REPLACED_AT.exec(result.text)?.[1];
		return line ? replacementDetails(file, single.old_string, single.new_string, Number(line)) : undefined;
	});
}

const AGY_TOOLS: Readonly<Record<string, CallTranslation>> = {
	run_command: args => {
		const command = stringField(args, "CommandLine");
		return command
			? bashCall(
					{ command, cwd: stringField(args, "Cwd"), intent: stringField(args, "toolSummary") },
					agyShellOutcome,
				)
			: undefined;
	},
	read_file: args => {
		const file = stringField(args, "Path");
		return file
			? readCall(readTarget(file, positiveInt(args, "StartLine"), positiveInt(args, "EndLine")), agyFileLines)
			: undefined;
	},
	edit_file: agyEdit,
	write_file: args => {
		const file = stringField(args, "Path");
		return file && typeof args.Content === "string"
			? { name: "write", args: { path: file, content: args.Content } }
			: undefined;
	},
	search_web: args => {
		const domain = stringField(args, "domain");
		return webSearchCall(stringField(args, "query"), domain ? [domain] : []);
	},
	update_steps: args => todoCall(todoItems(args.steps, "title", "status")),
	invoke_subagent: args => {
		const task = stringField(args, "Prompt");
		return task ? { name: "task", args: { agent: "task", task }, intent: stringField(args, "Role") } : undefined;
	},
};

// ─── Translator ─────────────────────────────────────────────────────────────

interface SourceTools {
	readonly tools: Readonly<Record<string, CallTranslation>>;
	/** The OMP name of a foreign MCP tool name. */
	readonly mcpName: (name: string) => string | undefined;
}

const SOURCE_TOOLS: Readonly<Record<ForeignSessionSource, SourceTools>> = {
	claude: { tools: CLAUDE_TOOLS, mcpName: claudeMcpName },
	codex: { tools: CODEX_TOOLS, mcpName: codexMcpName },
	agy: { tools: AGY_TOOLS, mcpName: () => undefined },
};

/**
 * Rewrites one foreign transcript's tool calls and results into OMP's tools, call before result.
 * Stateful: a result is translated by the call it answers, so one translator serves one transcript.
 */
export class ForeignToolTranslator {
	readonly #source: SourceTools;
	/** Every call seen, by id: its OMP translation, or its own name when it has none. */
	readonly #calls = new Map<string, NativeCall | string>();

	constructor(source: ForeignSessionSource) {
		this.#source = SOURCE_TOOLS[source];
	}

	/**
	 * The message with its tool calls, or its tool result, in OMP's tools; other messages pass through.
	 * A result is named after its call. `extra` is the structured data the source keeps beside a result
	 * (Claude's `toolUseResult`, Codex's `patch_apply_end` changes).
	 */
	message(message: ForeignMessage, extra?: unknown): ForeignMessage {
		if (message.role === "assistant") {
			if (!message.content.some(block => block.type === "toolCall")) return message;
			const content = message.content.map(block => (block.type === "toolCall" ? this.#call(block) : block));
			return { ...message, content };
		}
		return message.role === "toolResult" ? this.#result(message, extra) : message;
	}

	#call(call: ToolCall): ToolCall {
		const mcpName = this.#source.mcpName(call.name);
		const native: NativeCall | undefined = mcpName
			? { name: mcpName, args: call.arguments }
			: Object.hasOwn(this.#source.tools, call.name)
				? this.#source.tools[call.name]!(call.arguments)
				: undefined;
		if (!native) {
			this.#calls.set(call.id, call.name);
			return call;
		}
		this.#calls.set(call.id, native);
		const { intent } = native;
		const { customWireName, ...foreign } = call;
		return {
			...foreign,
			name: native.name,
			arguments: intent ? { [INTENT_FIELD]: intent, ...native.args } : native.args,
			...(native.keepsWireName && customWireName ? { customWireName } : {}),
			...(intent ? { intent } : {}),
		};
	}

	#result(message: ToolResultMessage, extra: unknown): ToolResultMessage {
		const call = this.#calls.get(message.toolCallId);
		if (call === undefined) return message;
		if (typeof call === "string") return { ...message, toolName: call };
		const text = message.content
			.filter((part): part is TextContent => part.type === "text")
			.map(part => part.text)
			.join("\n");
		const native = call.result?.({ text, content: message.content, isError: message.isError, extra });
		return { ...message, toolName: call.name, ...native };
	}
}
