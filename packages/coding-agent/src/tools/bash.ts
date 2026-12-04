import {
	type BashToolDetails,
	formatBackgroundNotice,
	formatWallTimeNotice,
	formatExitCodeNotice,
	formatOutputIncompleteNotice,
	formatTimeoutClampNotice,
	formatTimeoutNotice,
	WALL_TIME_NOTICE_MIN_MS,
} from "./details/bash";
import { persistedShellTrace } from "./shell-viz";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
	ToolApprovalQuery,
	ToolTier,
} from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	analyzeBashApproval,
	type ApprovalAndClause,
	type ApprovalSimpleCommand,
	type BashApprovalAnalysis,
	PipeStreams,
	repairHeredocContinuations,
	type ShellCommands,
	ShellDeadline,
	shellBuiltins,
} from "@oh-my-pi/pi-natives";
import { $which, isEnoent, logger, prompt, spillUrl } from "@oh-my-pi/pi-utils";
import { $env } from "@oh-my-pi/pi-utils/env";
import {
	compileNotifyPattern,
	formatAsyncJobLabel,
	type NotifyPattern,
	OutputNotifier,
	raceJobSettlement,
	resolveAutoBackgroundWaitMs,
} from "../async";
import { shellChangeSnapshots } from "../commit/selective/journal";
import { earlierCalls, everyCall, OBSERVED_BY } from "./earlier-calls";
import { BashRunAccess } from "./bash-access";
import { type BoardEntry, registerOnBoard } from "../daemon/client";
import { applyDirenvPreflight, type BashResult, executeBash, sessionShellEnv } from "../exec/bash-executor";
import { BASH_SESSION_ENV, bashSessionTag } from "../exec/session-processes";
import { shellMounts, shellProcessCommand } from "../exec/shell-process";
import { createToolCommandHandler, toolCommandNames } from "../exec/tool-command-host";
import { InternalUrlRouter } from "../internal-urls";
import { sessionResolveContext } from "../internal-urls/context";
import {
	InternalUrlFilesystem,
	type InternalUrlFilesystemOptions,
	type UrlWriteReport,
	UrlFsError,
} from "../internal-urls/url-filesystem";
import { PipeTextSources, TextTap } from "../job-widgets";
import bashDescription from "../prompts/tools/bash.md" with { type: "text" };
import type {
	ClientBridgeTerminalExitStatus,
	ClientBridgeTerminalHandle,
	ClientBridgeTerminalOutput,
} from "../session/client-bridge";
import { DEFAULT_MAX_BYTES, enforceInlineByteCap, saveOutputArtifact } from "./streaming-output";
import { resolveCliEntryCmd } from "../subprocess/worker-client";
import { TerminalGraphicsDecoder } from "../utils/terminal-graphics";
import { appendImageLinks } from "../utils/image-temp";
import { quotePosixArgument } from "../utils/shell-quote";
import type { ToolSession } from ".";
import { owningSessionId } from "./session-id";
import { canToolAllowAvoidPrompt, truncateForPrompt } from "./approval";
import { type BashInteractiveResult, runInteractiveBashPty } from "./bash-interactive";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import { applyPatchShellInput } from "./bash-apply-patch";
import { hostCommandUrls, urlBacking } from "./bash-host-urls";
import { bashInterception } from "./bash-interceptor";
import { rewriteGitWorktreeAdd } from "./bash-worktree-rewrite";
import { canUseInteractiveBashPty } from "./bash-pty-selection";
import { invalidateGithubCacheForBashCommand, invalidateGithubCacheForBashResult } from "./gh-cache-invalidation";
import { serviceLogs, startService, type ServiceReady } from "../launch/services";
import { O2CTL_COMMAND, runO2ctlCommand } from "../o2ctl";
import { formatArtifactErrorNotice } from "./output-meta-format";
import { formatOutputNotice } from "./output-meta-format";
import { outputMeta, resolveInlineByteCapBudget } from "./output-meta";
import { resolveShellDirectory } from "./path-utils";
import {
	bashApprovalDialect,
	clauseMutatesShellState,
	extractLiteralAndChainFromAnalysis,
	hasReinterpretableExecutionArg,
	isCompoundLiteralClauseEligible,
	NON_POSIX_CONTROL_RE,
} from "./bash-approval-policy";
import {
	extractLeadingCdTarget,
	isShellEnvironmentAssignment,
	lexShellCommand,
	tokenizeShellSegments,
	withoutLeadingEnvironmentAssignments,
} from "./shell-tokenize";
import { ToolAbortError } from "./tool-errors";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout, TOOL_TIMEOUTS } from "./tool-timeouts";
import type { ToolCommandDispatch } from "./tool-commands";

import { cfgAsyncEnabled, cfgLaunchEnabled, cfgToolsMaxTimeout } from "./settings";
import {
	type BashApprovalPatternRule,
	type BashPatternApproval,
	cfgBashAllowedEnvVars,
	cfgBashAllowCompoundCommands,
	cfgBashAutoBackgroundEnabled,
	cfgBashAutoBackgroundThresholdMs,
	cfgBashDirenv,
	cfgBashDirenvLoadTimeoutMs,
	cfgBashGitGuard,
	cfgBashPatterns,
} from "../exec/settings";
import { cfgDisplayShellVisualization } from "../modes/settings";
import { cfgWorktreeClone, ovnfsCommand } from "../task/settings";
import { sessionShellSpeech } from "../tts/shell-speech";
import { nativeShapingOff, shapeToolText, shapingExperiment } from "../spotlight";
import { SPOTLIGHT_FULL_OUTPUT_MAX_BYTES } from "../spotlight/types";
import type { SpotlightDetails } from "./details/spotlight";

const BASH_PATTERN_APPROVAL_VALUES = new Set(["allow", "deny", "prompt"]);

/**
 * Shape a shell command line for an ACP-conformant `terminal/create` request.
 *
 * ACP's `command` field is documented as the executable and `args` as its
 * argv tail (see https://agentclientprotocol.com/protocol/v1/terminals), so a
 * spec-conformant client `spawn(command, args)`s them directly — no implicit
 * shell. A raw `bash` tool line ("git status && echo x | head") therefore has
 * to be wrapped in an explicit shell invocation, otherwise the client tries
 * to spawn the whole line as argv[0] and fails with `ENOENT` for anything
 * containing a space, pipe, `&&`, redirect, or `$(...)`.
 *
 * The wrap reuses the same shell binary + args the local `bash-executor` would
 * pick via `settings.getShellConfig()` — Git Bash / `bash.exe` on Windows
 * (`cmd.exe /c` as the last-resort fallback when no bash exists on the host),
 * `$SHELL` (bash/zsh) with the `sh` fallback on POSIX — so the ACP path
 * preserves `bash` tool semantics (`$VAR`, `$(...)`, `source`, POSIX quoting,
 * `-l`) wherever a POSIX shell is available. The agent host's shell path is
 * used as a proxy for the client's, matching the near-universal ACP
 * deployment shape of an editor spawning omp as a co-hosted subprocess.
 */
export function wrapShellLineForClientTerminal(
	line: string,
	shellConfig: { shell: string; args: string[]; prefix?: string | undefined },
): { command: string; args: string[] } {
	const finalLine = shellConfig.prefix ? `${shellConfig.prefix} ${line}` : line;
	return { command: shellConfig.shell, args: [...shellConfig.args, finalLine] };
}

// Scan complete operands so a protected target can follow ordinary paths, but
// never borrow an operand from a later shell command.
const RM_WORD = /(?!#)(?:[^\s;&|()<>"'`\\]|\\[^\n]|"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*')+/u;
// Include individual home roots and the macOS backing paths for /etc and /var.
const RM_PROTECTED_TARGET =
	/(?:\/+(?:\.\/+)*(?:(?:Applications|bin|boot|dev|etc|lib(?:32|64|x32)?|opt|proc|root|sbin|sys|usr|var|Library|System|(?:home|Users)(?:\/+[^/\s;&|()<>"'`\\]+)?|private(?:\/+(?:etc|var))?)(?:\/+\.)*(?:\/+\*?)?|[.*])?|(?:~|\$(?:HOME|\{HOME\}))(?:\/+\.)*(?:\/+\*?)?)/u;
const CRITICAL_RM_PATTERN = new RegExp(
	String.raw`\brm[ \t]+(?:(?!--[ \t])-[^\s;&|()<>"'\x60]+[ \t]+)*(?:-[a-z]*[rf][a-z]*|--recursive|--force)[ \t]+` +
		String.raw`(?:${RM_WORD.source}[ \t]+)*?(["']?)${RM_PROTECTED_TARGET.source}\1(?=["'\x60]?(?:[\s;&|()<>]|$))`,
	"iu",
);

/**
 * The rm patterns, matched on raw text. They judge only a command that the simple-command reading
 * cannot show, see isCriticalRemoval.
 */
const CRITICAL_RM_TEXT_PATTERNS = [
	// Recursive/forced removal of the filesystem, system-directory, or home roots.
	CRITICAL_RM_PATTERN,
	// `--no-preserve-root` defeats coreutils' own refusal to recurse on `/`, so it is critical
	// wherever it appears — including forms this list would otherwise reach only via the target.
	/\brm\s+(?:(?!--\s)-\S+\s+)*--no-preserve-root\b/i,
	/\bsudo\s+rm\b/i, // any `sudo rm`.
];

/** Bash syntax the simple-command reading does not follow: a substitution, a parameter, a backtick, a comment or a continuation. A redirect is cut from its word, see tokenizeArgvWords. */
const UNREAD_BASH_SYNTAX = /[`$#]|\\\n/;

/** Commands that print, read, move or test text and never run an argument as a command line. `rg` and `git grep` are left out: `--pre` and `-O` run one. `printf` is left out: `printf -v` assigns a string that a later command can run (a zsh function, a bash hash entry). */
const TEXT_ONLY_COMMANDS = new Set([
	"cat",
	"cd",
	"cmp",
	"diff",
	"echo",
	"egrep",
	"false",
	"fgrep",
	"grep",
	"head",
	"ls",
	"mkdir",
	"pwd",
	"sleep",
	"tail",
	"test",
	"touch",
	"true",
	"unset",
	"wc",
]);

/** `git` subcommands that never run an argument as a command line; `commit` is judged in isJudgedSimpleCommand. */
const TEXT_ONLY_GIT_SUBCOMMANDS = new Set(["add", "blame", "diff", "log", "show", "status"]);

/** Whether an rm operand is one of the protected roots that RM_PROTECTED_TARGET names. */
const RM_PROTECTED_OPERAND = new RegExp(`^(?:${RM_PROTECTED_TARGET.source})$`, "u");

/**
 * Index of the first `<` or `>` in a word's source text that no quote or backslash covers, or -1. The shell ends the
 * operand there: `/>/dev/null` is the path `/`, while `'/>x'` is the path `/>x`.
 */
function unquotedRedirectIndex(raw: string): number {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (inSingle) {
			if (ch === "'") inSingle = false;
		} else if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
		} else if (ch === "'") inSingle = true;
		else if (ch === '"') inDouble = true;
		else if (ch === "\\") i++;
		else if (ch === "<" || ch === ">") return i;
	}
	return -1;
}

/** The text a `$'...'` ANSI-C string stands for, per escape letter. */
const ANSI_C_ESCAPES = new Map([
	["a", "\x07"],
	["b", "\b"],
	["e", "\x1b"],
	["E", "\x1b"],
	["f", "\f"],
	["n", "\n"],
	["r", "\r"],
	["t", "\t"],
	["v", "\v"],
	["\\", "\\"],
	["'", "'"],
	['"', '"'],
	["?", "?"],
]);

/** The text of a `$'...'` body with bash's escapes decoded. An escape bash does not know stays as written. */
function decodeAnsiCBody(body: string): string {
	let text = "";
	for (let i = 0; i < body.length; i++) {
		const ch = body[i]!;
		if (ch !== "\\" || i + 1 === body.length) {
			text += ch;
			continue;
		}
		const next = body[++i]!;
		const simple = ANSI_C_ESCAPES.get(next);
		if (simple !== undefined) {
			text += simple;
		} else if (/[0-7]/.test(next)) {
			const digits = /^[0-7]{1,3}/.exec(body.slice(i))![0];
			text += String.fromCharCode(Number.parseInt(digits, 8));
			i += digits.length - 1;
		} else if (next === "x" || next === "u" || next === "U") {
			const digits = new RegExp(`^[0-9a-fA-F]{1,${next === "x" ? 2 : next === "u" ? 4 : 8}}`).exec(
				body.slice(i + 1),
			);
			if (digits) {
				text += String.fromCharCode(Number.parseInt(digits[0], 16));
				i += digits[0].length;
			} else {
				text += `\\${next}`;
			}
		} else if (next === "c" && i + 1 < body.length) {
			text += String.fromCharCode(body.charCodeAt(++i) & 0x1f);
		} else {
			text += `\\${next}`;
		}
	}
	return text;
}

/**
 * The command with the two spellings the shell resolves before it reads words: a backslash-newline continuation
 * (outside single quotes) is removed, and a `$'...'` ANSI-C string is replaced by the single-quoted text it stands
 * for, so `rm -rf $'/usr'` reads as `rm -rf '/usr'`. Other text is unchanged.
 */
function withShellWordsResolved(command: string): string {
	let out = "";
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			out += ch;
		} else if (ch === "\\") {
			if (next !== "\n") out += ch + (next ?? "");
			i++;
		} else if (quote === '"') {
			if (ch === '"') quote = undefined;
			out += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			out += ch;
		} else if (ch === "$" && next === "'") {
			let end = i + 2;
			while (end < command.length && command[end] !== "'") end += command[end] === "\\" ? 2 : 1;
			if (end < command.length) {
				out += `'${decodeAnsiCBody(command.slice(i + 2, end)).replace(/'/g, "'\\''")}'`;
				i = end;
			} else {
				out += ch;
			}
		} else {
			out += ch;
		}
	}
	return out;
}

/**
 * The words of each simple command as the shell passes them: a word with an unquoted redirect keeps only the text
 * before it, and a redirect alone is no argument. Otherwise the same as tokenizeShellSegments.
 */
function tokenizeArgvWords(command: string): string[][] {
	const segments: string[][] = [];
	let current: string[] = [];
	for (const token of lexShellCommand(withShellWordsResolved(command))) {
		if (token.kind === "word") {
			const redirect = unquotedRedirectIndex(token.raw);
			const first = redirect < 0 ? undefined : lexShellCommand(token.raw.slice(0, redirect))[0];
			const value = redirect < 0 ? token.value : first?.kind === "word" ? first.value : "";
			if (value.length > 0) current.push(value);
		} else if (/[\n;&|()]/.test(token.raw) && current.length > 0) {
			segments.push(current);
			current = [];
		}
	}
	if (current.length > 0) segments.push(current);
	return segments;
}

/**
 * Whether one simple command is a critical rm: its command word is rm, and it either passes
 * `--no-preserve-root` among its options, or takes a recursive or force flag before a protected root.
 * Options are read as rm reads them, and rm takes options after operands too (`rm /usr -rf`). Every operand is
 * checked, including those after `--`, because `rm -rf -- -- /` deletes `/`.
 */
function isCriticalRmCall(words: readonly string[]): boolean {
	const [name, ...args] = words;
	if (name === undefined || name.toLowerCase() !== "rm") return false;
	let recursiveOrForce = false;
	let optionsEnded = false;
	const operands: string[] = [];
	for (const word of args) {
		if (!optionsEnded && word === "--") {
			optionsEnded = true;
		} else if (!optionsEnded && word.length >= 2 && word.startsWith("-")) {
			if (word === "--no-preserve-root") return true;
			if (/^(?:-[a-z]*[rf][a-z]*|--recursive|--force)$/i.test(word)) recursiveOrForce = true;
		} else {
			operands.push(word);
		}
	}
	return recursiveOrForce && operands.some(operand => RM_PROTECTED_OPERAND.test(operand));
}

/**
 * Commands that run their arguments, or one of them, as a shell line: their words are read joined, because the
 * shell joins them (`eval 'rm -rf' /`). Any other command's words are read one by one (see isCriticalRemoval).
 */
const SHELL_LINE_COMMANDS = new Set([
	"bash",
	"busybox",
	"command",
	"dash",
	"doas",
	"env",
	"eval",
	"exec",
	"ksh",
	"nice",
	"nohup",
	"sh",
	"ssh",
	"su",
	"sudo",
	"time",
	"timeout",
	"watch",
	"xargs",
	"zsh",
]);

/**
 * A word a critical rm pattern can start at: an rm or a sudo that is a command word, by its name or by a path
 * (`rm`, `/bin/rm`) or after `$` (`$'rm'`). An argument that only ends in rm, such as `*.rm`, does not.
 */
const RM_RUN_WORD = /(?:^|[/$])(?:rm|sudo)$/i;

/**
 * Whether a bash command runs a critical rm. When every simple command is judged from its words (see
 * isJudgedSimpleCommand), the rm calls are read from those words, so text quoted inside a grep pattern
 * or a commit message is not a delete. Otherwise the line may run its text, so the rm text patterns are
 * matched on the raw command and on each simple command's quote-removed words. A command in SHELL_LINE_COMMANDS
 * has all its words joined. Any other command's words are matched one by one, and from each word that is an rm
 * or sudo command (see RM_RUN_WORD) to the end of its simple command, those words joined, so an argument that
 * quotes rm text, such as `rg 'rm -rf' /tmp/docs`, is not joined with the words after it.
 */
function isCriticalRemoval(command: string): boolean {
	const simple = tokenizeArgvWords(command);
	if (!UNREAD_BASH_SYNTAX.test(command) && simple.every(isJudgedSimpleCommand)) return simple.some(isCriticalRmCall);
	return (
		CRITICAL_RM_TEXT_PATTERNS.some(pattern => pattern.test(command)) ||
		simple.some(words => {
			if (isCommitTrailerRm(words)) return true;
			const name = (words[0] ?? "").toLowerCase().replace(/^.*\//, "");
			if (SHELL_LINE_COMMANDS.has(name))
				return CRITICAL_RM_TEXT_PATTERNS.some(pattern => pattern.test(words.join(" ")));
			return words.some((word, index) =>
				CRITICAL_RM_TEXT_PATTERNS.some(pattern =>
					pattern.test(RM_RUN_WORD.test(word) ? words.slice(index).join(" ") : word),
				),
			);
		})
	);
}

/**
 * Whether a git argument is `--trailer`, an unambiguous prefix of it (`--tr` runs the trailer command too), or
 * `--trailer=value`. git commit runs the command configured as trailer.<key>.command on each trailer value.
 */
function isTrailerOption(word: string): boolean {
	const [option = ""] = word.split("=", 1);
	return option.length > 2 && "--trailer".startsWith(option);
}

/**
 * A recursive or forced rm with an absolute-path operand anywhere after its options. isCriticalRmCall reads a
 * standalone rm by its protected roots; a trailer value is judged by this wider rule.
 */
const RM_ABSOLUTE_TARGET_TEXT = /\brm\s+(?:-\S+\s+)*(?:-[a-z]*[rRfF][a-z]*|--recursive|--force)\s+(?:\S+\s+)*\//i;

/** git options whose next word is literal message or file text, not an option or a trailer. */
const GIT_COMMIT_TEXT_OPTIONS = new Set(["-m", "-F", "--message", "--file"]);

/**
 * Whether a git commit passes a trailer value that runs a critical rm. git runs each trailer value through
 * trailer.<key>.command as a shell line, so the value is judged as one, with its quoting removed. Other
 * arguments, such as the -m message, are literal data and are not judged. A git prefix (`git -C dir`, `env X=1 git`)
 * counts as a git command.
 */
function isCommitTrailerRm(words: readonly string[]): boolean {
	if (!words.includes("commit") || !words.some(word => word.split("/").pop()?.toLowerCase() === "git")) return false;
	for (let index = 0; index < words.length; index++) {
		const word = words[index]!;
		if (GIT_COMMIT_TEXT_OPTIONS.has(word)) {
			index++;
			continue;
		}
		if (!isTrailerOption(word)) continue;
		const eq = word.indexOf("=");
		if (eq === -1) index++;
		const raw = eq === -1 ? (words[index] ?? "") : word.slice(eq + 1);
		const value = raw.replace(/["'\\]/g, "");
		if (RM_ABSOLUTE_TARGET_TEXT.test(value) || CRITICAL_RM_TEXT_PATTERNS.some(pattern => pattern.test(value))) {
			return true;
		}
	}
	return false;
}

/**
 * Whether a simple command is judged from its words: a bare rm, or a bare text-only command. A leading
 * NAME=value is not judged, because its value can be run as a command line (GIT_EDITOR, GIT_EXTERNAL_DIFF),
 * and a command named by a path is not judged, because a project script such as ./test may run its arguments.
 */
function isJudgedSimpleCommand(words: readonly string[]): boolean {
	const [name, subcommand = ""] = words;
	if (name === undefined) return true;
	if (isShellEnvironmentAssignment(name)) return false;
	return (
		name.toLowerCase() === "rm" ||
		TEXT_ONLY_COMMANDS.has(name) ||
		(name === "git" &&
			(TEXT_ONLY_GIT_SUBCOMMANDS.has(subcommand) || (subcommand === "commit" && !words.some(isTrailerOption))))
	);
}

/** Whether a bash command matches a critical pattern on its text, or runs a critical rm. */
function isCriticalCommand(command: string): boolean {
	return CRITICAL_BASH_PATTERNS.some(pattern => pattern.test(command)) || isCriticalRemoval(command);
}

/**
 * Bash patterns flagged as safety critical for approval policy.
 *
 * Kept intentionally tight — the cost of a false negative is data loss or a compromised host,
 * while false positives remain actionable through user policy control.
 * New patterns should target shapes that are virtually never legitimate in automation.
 */
export const CRITICAL_BASH_PATTERNS = [
	/\bchmod\s+-R\s+[0-7]+\s+\//i, // `chmod -R 777 /`.
	/\bchmod\s+-R\s+[ugoa+\-=rwxXst,]+\s+\//, // `chmod -R u+x /`, `chmod -R u+rwx,o+w /etc` (symbolic mode, root target).
	/\bchown\s+-R\s+\S+\s+\//i, // `chown -R user /`.

	// Fork bomb (a few common spacings).
	/:\(\)\s*\{\s*:\s*\|\s*:/i,

	// Disk / filesystem destruction.
	/>\s*\/dev\/sd[a-z]/i, // write to disk device.
	/\bmkfs(\.|\b)/i, // format filesystem.
	// dd to a device. Write-only pseudo-device sinks (`of=/dev/null`, `/dev/stdout`, `/dev/fd/1`, …) are
	// excluded: they cannot destroy data, and `dd … of=/dev/null` is the standard read-throughput idiom.
	/\bdd\s+if=.+of=\/dev\/(?!(?:null|zero|stdout|stderr|tty|fd\/\d+)(?:[\s;&|)<>]|$))/i,
	/\bshred\s+\/dev\//i,
	/\bcryptsetup\b/i,

	// System-config destruction.
	/>\s*\/etc\/(?:passwd|shadow|sudoers)\b/i,
	/\btee\s+(?:-a\s+)?\/etc\/(?:passwd|shadow|sudoers)\b/i, // `tee /etc/passwd`, `tee -a /etc/sudoers`.

	// Remote-fetch-then-execute (curl/wget piped to a shell or process-subbed).
	/\b(?:curl|wget|fetch)\b[^|]*\|\s*(?:bash|sh|zsh|fish)\b/i,
	// Process-sub variants — `bash <(curl …)`, `source <(curl …)`, `. <(curl …)`. `.` and `source` are
	// anchored to a command boundary so `find . -name` and similar don't false-positive.
	/(?:^|[\s;&|(])(?:bash|sh|zsh|source|\.)\s+<\(\s*(?:curl|wget|fetch)\b/i,
	// `eval "$(curl …)"` / `eval $(curl …)` / `eval \`curl …\``.
	/\beval\s+["'`]?\$\(\s*(?:curl|wget|fetch)\b|\beval\s+`\s*(?:curl|wget|fetch)\b/i,

	// Process/host control.
	/\bkill\s+-9\s+1\b/, // kill PID 1.
	// Process/host control — must sit at command position so `npm run reboot-tests`
	// or `echo 'shutdown the queue'` don't false-positive.
	/(?:^|[\s;&|(])(?:shutdown|poweroff|reboot|halt)(?:\s|$|[;|&])/i,
	/(?:^|[\s;&|(])init\s+0\b/i,

	// Network-shell exfil.
	/\bnc\b[^|;]*\s-[a-zA-Z]*[ec][a-zA-Z]*\s/i, // `nc -e` / `nc -c`.
] as const;

function normalizeBashApprovalPattern(value: string): string {
	return value.trim().replace(/\s+/gu, " ");
}

/**
 * Matches `text` against an anchored, case-sensitive `bash.patterns` glob whose only wildcard is `*`
 * (any run of characters). Linear in `text` per literal: the first and last literals are checked as
 * prefix and suffix, and each middle literal takes its leftmost occurrence after the previous one,
 * which is enough to decide a `*`-only glob. A `.*` regex backtracks polynomially on non-matching
 * input and blocks the event loop for minutes on multi-KB commands (#20591).
 */
function bashApprovalPatternMatches(pattern: string, text: string): boolean {
	const parts = pattern.split("*");
	const head = parts[0];
	if (parts.length === 1) return text === head;
	const tail = parts[parts.length - 1];
	const end = text.length - tail.length;
	if (end < head.length || !text.startsWith(head) || !text.endsWith(tail)) return false;
	let pos = head.length;
	for (let i = 1; i < parts.length - 1; i++) {
		const part = parts[i];
		if (part.length === 0) continue;
		const index = text.indexOf(part, pos);
		if (index === -1 || index + part.length > end) return false;
		pos = index + part.length;
	}
	return true;
}

function normalizeBashPatternApproval(value: unknown): BashPatternApproval | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return BASH_PATTERN_APPROVAL_VALUES.has(normalized) ? (normalized as BashPatternApproval) : undefined;
}

function normalizeBashAllowedEnvList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is string => typeof entry === "string")
		.map(entry => entry.trim())
		.filter(entry => entry.length > 0);
}

function getBashApprovalPatternRules(value: unknown): BashApprovalPatternRule[] {
	if (!Array.isArray(value)) return [];
	return value
		.map(item => {
			if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
			const record = item as Record<string, unknown>;
			if (typeof record.match !== "string") return undefined;
			const match = normalizeBashApprovalPattern(record.match);
			const approval = normalizeBashPatternApproval(record.approval);
			const env = normalizeBashAllowedEnvList(record.env);
			if (match.length === 0 || !approval) return undefined;
			return env.length > 0 ? { match, approval, env } : { match, approval };
		})
		.filter((rule): rule is BashApprovalPatternRule => !!rule);
}

function commandMatchesBashApprovalPattern(command: string, pattern: string): boolean {
	const normalizedCommand = normalizeBashApprovalPattern(command);
	if (normalizedCommand.length === 0) return false;
	return bashApprovalPatternMatches(pattern, normalizedCommand);
}

// Names match exactly: a wildcard such as `CARGO_*` would also admit
// execution-redirecting variables (`CARGO_BUILD_RUSTC_WRAPPER`, `*_RUNNER`).
function stripAllowedLeadingEnvAssignments(command: string, allowedEnvNames: readonly string[]): string | undefined {
	if (allowedEnvNames.length === 0) return undefined;
	return withoutLeadingEnvironmentAssignments(command, varName => allowedEnvNames.includes(varName)) ?? undefined;
}

// `deny`/`prompt` rules are matched per segment so a dangerous command buried in
// a compound line (`cd x && rm -rf /`, `sleep 1 & rm -rf /`) is still caught,
// including when prefixed by leading `NAME=value` environment assignments.
function fallbackBashRestrictionSegments(command: string): string[] {
	const candidates: string[] = [];
	for (const words of tokenizeShellSegments(command)) {
		if (words.length === 0) continue;
		candidates.push(words.join(" "));
		let firstCmdIndex = 0;
		while (firstCmdIndex < words.length && isShellEnvironmentAssignment(words[firstCmdIndex]!)) {
			firstCmdIndex++;
		}
		if (firstCmdIndex > 0 && firstCmdIndex < words.length) {
			candidates.push(words.slice(firstCmdIndex).join(" "));
		}
	}
	return candidates;
}

// `deny`/`prompt` matching: the rule fires when its glob matches the whole
// command or any single segment of a compound command.
function commandSegmentMatchesBashApprovalPattern(
	command: string,
	pattern: string,
	restrictionSegments: readonly string[],
): boolean {
	const normalizedCommand = normalizeBashApprovalPattern(command);
	if (normalizedCommand.length === 0) return false;
	if (bashApprovalPatternMatches(pattern, normalizedCommand)) return true;
	return restrictionSegments.some(segment => bashApprovalPatternMatches(pattern, segment));
}

function isSimpleAllowEligible(
	simple: ApprovalSimpleCommand | undefined,
	hasComment: boolean,
): simple is ApprovalSimpleCommand {
	return (
		!hasComment &&
		simple !== undefined &&
		simple.expansionFree &&
		simple.argv.length > 0 &&
		!hasReinterpretableExecutionArg(simple.argv, simple.globWordIndices)
	);
}

function isNonPosixAllowEligible(command: string): boolean {
	if (NON_POSIX_CONTROL_RE.test(command)) return false;
	const words = tokenizeShellSegments(command)[0];
	return words !== undefined && words.length > 0 && !hasReinterpretableExecutionArg(words);
}

// A rule "applies" to a command under approval-specific semantics: `allow` must
// vouch for the ENTIRE command and never rides a compound line (shell control
// syntax could smuggle an unsafe segment past a narrow allow), while `deny` and
// `prompt` fire on any matching segment so they mean what they appear to.
// Callers must check `isSimpleAllowEligible` / `isNonPosixAllowEligible` first.
function simpleCommandAllowsRule(
	command: string,
	simple: ApprovalSimpleCommand | undefined,
	rule: BashApprovalPatternRule,
	allowedEnvVars: readonly string[],
): boolean {
	if (!simple) {
		const trimmedCommand = command.trimStart();
		const hasLeadingEnv =
			withoutLeadingEnvironmentAssignments(trimmedCommand) !== null || isShellEnvironmentAssignment(trimmedCommand);
		if (
			(!hasLeadingEnv || isShellEnvironmentAssignment(rule.match)) &&
			commandMatchesBashApprovalPattern(command, rule.match)
		) {
			return true;
		}
		if (!hasLeadingEnv) return false;
		const effectiveEnv = rule.env ? [...rule.env, ...allowedEnvVars] : allowedEnvVars;
		const stripped = stripAllowedLeadingEnvAssignments(trimmedCommand, effectiveEnv);
		return stripped !== undefined && commandMatchesBashApprovalPattern(stripped, rule.match);
	}
	const hasLeadingEnv = simple.assignNames.length > 0;
	if (
		(!hasLeadingEnv || isShellEnvironmentAssignment(rule.match)) &&
		commandMatchesBashApprovalPattern(simple.text, rule.match)
	) {
		return true;
	}
	if (!hasLeadingEnv) return false;
	const effectiveEnv = rule.env ? [...rule.env, ...allowedEnvVars] : allowedEnvVars;
	const allAssignsAllowed = simple.assignNames.every(name => effectiveEnv.includes(name));
	return allAssignsAllowed && commandMatchesBashApprovalPattern(simple.withoutAssignsText, rule.match);
}

function findNonCompoundBashRestrictionRule(
	command: string,
	rules: readonly BashApprovalPatternRule[],
	segments: readonly string[],
): BashApprovalPatternRule | undefined {
	let promptRule: BashApprovalPatternRule | undefined;
	for (const rule of rules) {
		if (
			rule.approval !== "allow" &&
			commandMatchesBashApprovalPattern(command, rule.match) &&
			!segments.some(segment => commandMatchesBashApprovalPattern(segment, rule.match))
		) {
			if (rule.approval === "deny") return rule;
			promptRule ??= rule;
		}
	}
	for (const segment of segments) {
		const segmentRule = rules.find(
			rule => rule.approval !== "allow" && commandMatchesBashApprovalPattern(segment, rule.match),
		);
		if (segmentRule?.approval === "deny") return segmentRule;
		if (segmentRule?.approval === "prompt") promptRule ??= segmentRule;
	}
	return promptRule;
}

function matchAllowOrRestrictionRule(
	command: string,
	simple: ApprovalSimpleCommand | undefined,
	restrictionSegments: readonly string[],
	rules: readonly BashApprovalPatternRule[],
	allowedEnvVars: readonly string[],
): BashApprovalPatternRule | undefined {
	return rules.find(rule =>
		rule.approval === "allow"
			? simpleCommandAllowsRule(command, simple, rule, allowedEnvVars)
			: commandSegmentMatchesBashApprovalPattern(command, rule.match, restrictionSegments),
	);
}

function restrictionSegmentsFor(text: string, segments: readonly string[], incomplete: boolean): readonly string[] {
	return incomplete ? [...segments, ...fallbackBashRestrictionSegments(text)] : segments;
}

function resolveClauseRule(
	clause: ApprovalAndClause,
	literalEligible: boolean,
	restrictionSegments: readonly string[],
	policy: BashPatternPolicy,
): BashApprovalPatternRule | undefined {
	return literalEligible
		? matchAllowOrRestrictionRule(
				clause.text,
				clause.simple,
				restrictionSegments,
				policy.rules,
				policy.allowedEnvVars,
			)
		: findNonCompoundBashRestrictionRule(clause.text, policy.rules, restrictionSegments);
}

function findBashApprovalPatternRule(
	command: string,
	analysis: BashApprovalAnalysis | null,
	extraRestrictionSegments: readonly string[],
	rules: readonly BashApprovalPatternRule[],
	allowedEnvVars: readonly string[],
): BashApprovalPatternRule | undefined {
	const baseSegments = analysis?.valid
		? restrictionSegmentsFor(command, analysis.restrictionSegments, analysis.restrictionIncomplete)
		: fallbackBashRestrictionSegments(command);
	const restrictionSegments =
		extraRestrictionSegments.length > 0 ? [...baseSegments, ...extraRestrictionSegments] : baseSegments;
	const simple = analysis?.valid ? analysis.single : undefined;
	const allowEligible =
		extraRestrictionSegments.length === 0 &&
		(analysis ? isSimpleAllowEligible(simple, analysis.hasComment) : isNonPosixAllowEligible(command));
	if (!allowEligible) {
		return findNonCompoundBashRestrictionRule(command, rules, restrictionSegments);
	}
	return matchAllowOrRestrictionRule(command, simple, restrictionSegments, rules, allowedEnvVars);
}

type BashPatternDecision =
	| { kind: "deny"; rule: BashApprovalPatternRule }
	| { kind: "prompt"; rule: BashApprovalPatternRule }
	| { kind: "allow" }
	| { kind: "unmatched" };

/** One `bash.patterns` view: its rules plus the env names its `allow` rules may strip. */
interface BashPatternPolicy {
	rules: BashApprovalPatternRule[];
	allowedEnvVars: string[];
}

function resolveBashPatternDecision(
	command: string,
	analysis: BashApprovalAnalysis | null,
	extraRestrictionSegments: readonly string[],
	compoundClauses: readonly (ApprovalAndClause & { simple: ApprovalSimpleCommand })[] | null,
	patternRules: readonly BashApprovalPatternRule[],
	allowedEnvVars: readonly string[],
): BashPatternDecision {
	if (compoundClauses) {
		let promptRule: BashApprovalPatternRule | undefined;
		for (const rule of patternRules) {
			if (
				rule.approval !== "allow" &&
				commandMatchesBashApprovalPattern(command, rule.match) &&
				!compoundClauses.some(clause =>
					commandSegmentMatchesBashApprovalPattern(clause.text, rule.match, clause.restrictionSegments),
				)
			) {
				if (rule.approval === "deny") return { kind: "deny", rule };
				promptRule ??= rule;
			}
		}
		let hasUnmatchedSegment = false;
		for (const clause of compoundClauses) {
			const segmentRule = matchAllowOrRestrictionRule(
				clause.text,
				clause.simple,
				clause.restrictionSegments,
				patternRules,
				allowedEnvVars,
			);
			if (segmentRule?.approval === "deny") return { kind: "deny", rule: segmentRule };
			if (segmentRule?.approval === "prompt") promptRule ??= segmentRule;
			if (!segmentRule) hasUnmatchedSegment = true;
		}
		if (promptRule) return { kind: "prompt", rule: promptRule };
		return hasUnmatchedSegment ? { kind: "unmatched" } : { kind: "allow" };
	}
	const patternRule = findBashApprovalPatternRule(
		command,
		analysis,
		extraRestrictionSegments,
		patternRules,
		allowedEnvVars,
	);
	if (patternRule?.approval === "deny") return { kind: "deny", rule: patternRule };
	if (patternRule?.approval === "prompt") return { kind: "prompt", rule: patternRule };
	if (patternRule?.approval === "allow") return { kind: "allow" };
	return { kind: "unmatched" };
}

const BASH_TIMEOUT_DESCRIPTION = `timeout in seconds; 0 disables the command deadline unless tools.maxTimeout caps it; nonzero values are clamped to ${TOOL_TIMEOUTS.bash.min}-${TOOL_TIMEOUTS.bash.max}`;

// Blank stays valid: some tool-call layers spell an unset field as "".
const SERVICE_NAME = type(/^(?:\s*|[A-Za-z0-9][A-Za-z0-9._-]{0,47})$/).describe(
	"starts a long-lived supervised service under this name; omit for finite commands, async jobs included. 1-48 of [A-Za-z0-9._-]",
);

const SERVICE_READY = type({
	"log?": type("string").describe("regex an output line matches once the service is ready"),
	"port?": type("number").describe("TCP port the service accepts connections on once ready"),
	"host?": type("string").describe("host for the port probe; default localhost (127.0.0.1 and ::1)"),
	"timeout?": type("number").describe("seconds to wait for readiness; default 30"),
}).describe("service readiness; needs log or port");

const bashSchemaBase = type({
	command: type("string"),
	"timeout?": type("number").describe(BASH_TIMEOUT_DESCRIPTION),
	"pty?": "boolean",
});

const bashSchemaWithAsync = type({
	command: "string",
	"timeout?": type("number").describe(BASH_TIMEOUT_DESCRIPTION),
	"pty?": "boolean",
	"async?": "boolean",
	"notify?": "string",
});

const bashSchemaWithService = type({
	command: "string",
	"timeout?": type("number").describe(BASH_TIMEOUT_DESCRIPTION),
	"pty?": "boolean",
	"notify?": "string",
	"name?": SERVICE_NAME,
	"ready?": SERVICE_READY,
});

const bashSchemaWithAsyncAndService = type({
	command: "string",
	"timeout?": type("number").describe(BASH_TIMEOUT_DESCRIPTION),
	"pty?": "boolean",
	"async?": "boolean",
	"notify?": "string",
	"name?": SERVICE_NAME,
	"ready?": SERVICE_READY,
});

// Without an interactive UI a finite command's `pty` can only fall back, so those sessions are not
// offered it; services keep it, since the daemon gives them a terminal of their own.
const bashSchemaBaseNoPty = bashSchemaBase.omit("pty");
const bashSchemaWithAsyncNoPty = bashSchemaWithAsync.omit("pty");

type BashToolSchema =
	| typeof bashSchemaBase
	| typeof bashSchemaWithAsync
	| typeof bashSchemaWithService
	| typeof bashSchemaWithAsyncAndService
	| typeof bashSchemaBaseNoPty
	| typeof bashSchemaWithAsyncNoPty;

export interface BashToolInput {
	command: string;
	timeout?: number;
	name?: string;
	ready?: ServiceReady;
	async?: boolean;
	/**
	 * Regex; each output line it matches is reported while the command runs. Without `name` the command
	 * runs as a background job, as `async` does; with `name` the service reports.
	 */
	notify?: string;
	pty?: boolean;
}

const PTY_BOARD_COMMAND_MAX = 60;

/** A pty command as one board-label line of at most {@link PTY_BOARD_COMMAND_MAX} chars. */
function ptyBoardCommand(command: string): string {
	const line = command.replace(/\s+/gu, " ").trim();
	return line.length > PTY_BOARD_COMMAND_MAX ? `${line.slice(0, PTY_BOARD_COMMAND_MAX - 1)}…` : line;
}

/**
 * Treats a blank string as an unset field.
 *
 * Some tool-call layers materialize every optional argument, spelling "not set"
 * as `""`; a whitespace-only service name is no more a name than a missing one.
 */
function blankToUndefined(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * Drops placeholder readiness fields, and the whole spec when it names no
 * condition (`log` or `port`): `host` and `timeout` only configure one. An
 * empty `log` pattern would otherwise match the first byte of output, an empty
 * `host` would break the TCP probe, and a zero `port` (how tool-call layers
 * materialize an unset number; no listener has it) would fail port validation,
 * so placeholder values must not reach {@link startService}.
 */
function normalizeReady(ready: ServiceReady | undefined): ServiceReady | undefined {
	if (!ready) return undefined;
	const log = blankToUndefined(ready.log);
	const port = Number.isFinite(ready.port) && ready.port !== 0 ? ready.port : undefined;
	if (log === undefined && port === undefined) return undefined;
	const host = blankToUndefined(ready.host);
	const timeout = Number.isFinite(ready.timeout) ? ready.timeout : undefined;
	return { log, host, port, timeout };
}

export interface BashToolOptions {}

type ManagedBashJobCompletion =
	| {
			kind: "completed";
			result: AgentToolResult<BashToolDetails>;
	  }
	| {
			kind: "failed";
			error: unknown;
	  };

interface ManagedBashJobHandle {
	jobId: string;
	completion: Promise<ManagedBashJobCompletion>;
	getLatestText: () => string;
	getLatestTrace: () => ShellTrace | undefined;
	/** Notices for this call's results, including the ones the run adds (URL writes). */
	notices: readonly string[];
	/** Hand the call's card to the job: later frames carry `details.async` and the last one settles it. */
	background: () => void;
	/** Text the run wrote to `out://` while the call was in the foreground, oldest first. */
	replies: readonly string[];
	/** Tool command dispatches of the run so far, in invocation order. */
	toolCommands: () => ToolCommandDispatch[];
}

interface BashProgressDetails extends BashToolDetails {
	images?: ImageContent[];
	/** A running job's output so far (`proc://` shows it). */
	output?: string;
}

/** Pid probe of a background job with no command in flight. */
const NO_PIDS = (): readonly number[] => [];

/**
 * Shown when a call ran in a fork of the session's busy shell (it overlapped a parallel or backgrounded call)
 * and what it set could not be carried back into the session's shell.
 */
const FORK_STATE_LOST_NOTICE = "[shell busy; state not kept]";
/** Shown when such a call left background jobs running: they stay in the copy. */
const FORK_JOBS_NOTICE = "[jobs invisible to later calls]";
/**
 * Shown when `exit` or `set -e` ended the call: names the termination path
 * only. It makes no claim about what was left, since a trailing `exit` sets
 * the flag with nothing after it.
 */
const ENDED_BY_EXIT_NOTICE = "[ended by exit/errexit]";

/**
 * Names what a command changed in the session shell that the next call starts without: a `cd`
 * (calls start in `sessionCwd`) and `set -e`.
 */
function formatShellResetNotice(result: BashResult | BashInteractiveResult, sessionCwd: string): string | undefined {
	const reset: string[] = [];
	if ("movedCwd" in result && result.movedCwd) reset.push(`cwd → ${sessionCwd}`);
	if ("errexit" in result && result.errexit) reset.push("set -e off");
	return reset.length > 0 ? `[next call: ${reset.join(", ")}]` : undefined;
}

function normalizeResultOutput(result: BashResult | BashInteractiveResult): string {
	return result.output || "";
}

/**
 * Incrementally decodes cumulative client-terminal snapshots. Normal snapshots
 * append only the unseen suffix; a host-side rolling/truncated window retires
 * the old decoder and starts from the replacement snapshot without losing
 * images already completed before the rollover.
 */
class TerminalSnapshotDecoder {
	#decoder = new TerminalGraphicsDecoder();
	#raw = "";
	#clean = "";
	#retiredImages: Array<Promise<ImageContent[]>> = [];

	push(snapshot: string): string {
		if (!snapshot.startsWith(this.#raw)) {
			this.#decoder.finish();
			this.#retiredImages.push(this.#decoder.images());
			this.#decoder = new TerminalGraphicsDecoder();
			this.#raw = "";
			this.#clean = "";
		}
		const suffix = snapshot.slice(this.#raw.length);
		this.#raw = snapshot;
		this.#clean += this.#decoder.push(suffix);
		return this.#clean;
	}

	async finish(snapshot: string): Promise<{ text: string; images: ImageContent[] }> {
		const text = this.push(snapshot) + this.#decoder.finish();
		const batches = await Promise.all([...this.#retiredImages, this.#decoder.images()]);
		return { text, images: batches.flat() };
	}
}

/**
 * Records handler answers to a command's URL writes (`> proc://<id>/kill`, `> out://`) as
 * result notices: the shell itself shows only an errno for a refused write.
 */
function noticeUrlWrites(notices: string[]): (report: UrlWriteReport) => void {
	return ({ url, text, failed }) => {
		if (failed) notices.push(`[${url} failed: ${text}]`);
		else if (text) notices.push(`[${url}: ${text}]`);
	};
}

/** Words that may precede a simple command in a command list without being its name. */
const SHELL_COMMAND_PREFIX_WORDS: ReadonlySet<string> = new Set([
	"!",
	"{",
	"if",
	"then",
	"elif",
	"else",
	"do",
	"while",
	"until",
	"time",
]);

/** Name of a command a simple command starts with, past leading assignments and list keywords. */
function simpleCommandName(words: readonly string[]): string | undefined {
	return words.find(word => !isShellEnvironmentAssignment(word) && !SHELL_COMMAND_PREFIX_WORDS.has(word));
}

/** First session tool command a simple command of `command` starts with. */
function invokedToolCommand(command: string, names: ReadonlySet<string>): string | undefined {
	if (names.size === 0) return undefined;
	for (const words of tokenizeShellSegments(command)) {
		const name = simpleCommandName(words);
		if (name !== undefined && names.has(name)) return name;
	}
	return undefined;
}

/** Operators that may join the commands of a line made only of tool commands. */
const TOOL_COMMAND_LINE_OPERATORS: Record<string, true> = {
	"": true,
	";": true,
	"&&": true,
	"||": true,
	"|": true,
	"|&": true,
};

/**
 * Whether every simple command of `command` invokes one of `names`, joined only by `;`, `&&`, `||`,
 * `|` and newlines, with no redirection, expansion or substitution, grouping, comment, backgrounding
 * or assignment prefix. Anything this scan cannot vouch for is not such a line.
 */
function isToolCommandLine(command: string, names: ReadonlySet<string>): boolean {
	if (names.size === 0) return false;
	let commandStart = true;
	let commands = 0;
	for (const token of lexShellCommand(command)) {
		if (token.kind === "separator") {
			if (!Object.hasOwn(TOOL_COMMAND_LINE_OPERATORS, token.raw.replace(/[ \t\n]/gu, ""))) return false;
			if (/[\n;&|]/u.test(token.raw)) commandStart = true;
			continue;
		}
		if (/[<>`$\r]/u.test(token.raw) || token.raw.startsWith("#")) return false;
		if (commandStart) {
			if (!names.has(token.value)) return false;
			commands++;
			commandStart = false;
		}
	}
	return commands > 0;
}

/**
 * The release of one {@link AgentToolContext.awaitingVerdict} wait: `deadline` (the run's) pauses, since
 * the user's time is not the run's, and `hold` (the waiting call's foreground hold) is taken, until the
 * returned release runs once.
 */
function verdictWait(deadline: ShellDeadline | undefined, hold?: () => () => void): () => void {
	deadline?.pause();
	const release = hold?.();
	let open = true;
	return () => {
		if (!open) return;
		open = false;
		release?.();
		deadline?.resume();
	};
}

/**
 * Tool commands of one run waiting on a user's verdict the call must return
 * ({@link AgentToolContext.awaitingVerdict}). Reference-counted: overlapping waits hold until the last
 * releases.
 */
class VerdictHold {
	#depth = 0;
	#released = Promise.withResolvers<{ kind: "released" }>();

	get held(): boolean {
		return this.#depth > 0;
	}

	/** Settles when the current hold ends. */
	get released(): Promise<{ kind: "released" }> {
		return this.#released.promise;
	}

	acquire(): () => void {
		this.#depth++;
		let done = false;
		return () => {
			if (done) return;
			done = true;
			if (--this.#depth > 0) return;
			this.#released.resolve({ kind: "released" });
			this.#released = Promise.withResolvers();
		};
	}
}

/** Tool command dispatches of one bash run, in invocation order. */
class ToolCommandRecorder {
	#records: Array<ToolCommandDispatch | undefined> = [];
	#finished = new Set<number>();

	/** Record a finished dispatch. */
	finish(dispatch: ToolCommandDispatch, index: number): void {
		this.#records[index] = dispatch;
		this.#finished.add(index);
	}

	/** Record the partial details a running dispatch reported. */
	progress(dispatch: ToolCommandDispatch, index: number): void {
		if (this.#finished.has(index)) return;
		const current = this.#records[index];
		this.#records[index] = current ? { ...current, inner: dispatch.inner } : dispatch;
	}

	/** Records so far, in invocation order. */
	list(): ToolCommandDispatch[] {
		return this.#records.filter((record): record is ToolCommandDispatch => record !== undefined);
	}

	/** `details.toolCommands` for a frame or result; empty when nothing was dispatched. */
	details(): { toolCommands?: ToolCommandDispatch[] } {
		const toolCommands = this.list();
		return toolCommands.length > 0 ? { toolCommands } : {};
	}
}

// Signal name → number from the OS table. A Map holds only the table's own names, so a wire name the table lacks misses without a cast.
const SIGNAL_NUMBERS: ReadonlyMap<string, number> = new Map(Object.entries(os.constants.signals));

/**
 * Bash tool implementation.
 *
 * Executes bash commands with optional timeout and working directory.
 */
export class BashTool implements AgentTool<BashToolSchema, BashToolDetails> {
	readonly name = "bash";
	/** Bash reads `skill://` paths through its shell filesystem, including as a working directory. */
	readonly readsSkillUris = true;
	/**
	 * Whether this line is pure tool-command traffic: every simple command is a mounted tool
	 * command (or a special command), joined only by `;`, `&&`, `||`, `|` and newlines, with no
	 * redirection, expansion, substitution or assignment — see {@link isToolCommandLine}. Such a
	 * line runs no program: it dispatches the same session tools a top-level call would, which is
	 * why a same-name extension replacement hands it back to this tool (#18339). Every other line
	 * stays the override's.
	 */
	servesToolCommandLine(command: string): boolean {
		return isToolCommandLine(command, new Set(toolCommandNames(this.session)));
	}

	readonly approval = (args: unknown, ctx?: AgentToolContext, query?: ToolApprovalQuery): ToolApprovalDecision => {
		const input = (args ?? {}) as Partial<BashToolInput>;
		const rawCommand = input.command;
		const command = typeof rawCommand === "string" ? rawCommand : "";
		// An intercepted call is refused outright; asking first would only approve a doomed call.
		const cwdCommand = extractLeadingCdTarget(command)?.rest ?? command;
		const name = typeof input.name === "string" ? blankToUndefined(input.name) : undefined;
		const toolCommands = new Set(toolCommandNames(this.session));
		const interception = bashInterception(
			this.session.settings,
			command,
			cwdCommand,
			name,
			ctx?.toolNames ?? [],
			toolCommands,
		);
		if (interception) {
			return { tier: "exec", override: true, policy: "deny", reason: interception.replace(/^Blocked:\s*/u, "") };
		}
		// A line made only of tool commands runs no program: its text is tool arguments, so
		// `bash.patterns` and critical patterns would only match data. Each tool command passes
		// its own approval when it runs; the line itself only reads.
		if (isToolCommandLine(command, toolCommands)) return "read";
		const { session: policy, authority } = this.#patternPolicies();
		// Without `bash.patterns` rules the native analysis only feeds critical-command prompts,
		// which a caller that cannot prompt (yolo, tier-only reads) never shows.
		if (query?.prompts === false && policy.rules.length === 0 && authority.rules.length === 0) {
			return "exec";
		}
		const allowCompound = cfgBashAllowCompoundCommands.get(this.session.settings);
		const shell = this.session.settings.getShellConfig().shell;
		const dialect = bashApprovalDialect(shell);
		const analysis = dialect ? analyzeBashApproval(command, dialect) : null;
		const repaired = dialect ? repairHeredocContinuations(command) : null;
		const extraRestrictionSegments = repaired ? analyzeBashApproval(repaired, dialect!).restrictionSegments : [];
		const compoundSegments =
			extraRestrictionSegments.length === 0 ? extractLiteralAndChainFromAnalysis(analysis, allowCompound) : null;
		const compoundClauses =
			compoundSegments && analysis?.andChain
				? (analysis.andChain as (ApprovalAndClause & { simple: ApprovalSimpleCommand })[])
				: null;
		const decision = resolveBashPatternDecision(
			command,
			analysis,
			extraRestrictionSegments,
			compoundClauses,
			policy.rules,
			policy.allowedEnvVars,
		);
		// Project layers may tighten the operator's `bash.patterns`, never loosen
		// them: an operator deny or prompt still applies under a project allow.
		const authorityDecision =
			authority === policy
				? decision
				: resolveBashPatternDecision(
						command,
						analysis,
						extraRestrictionSegments,
						compoundClauses,
						authority.rules,
						authority.allowedEnvVars,
					);
		const denied =
			authorityDecision.kind === "deny" ? authorityDecision : decision.kind === "deny" ? decision : undefined;
		if (denied) {
			return {
				tier: "exec",
				override: true,
				policy: "deny",
				reason: `Blocked by bash pattern: ${denied.rule.match}`,
			};
		}
		const prompted =
			authorityDecision.kind === "prompt" ? authorityDecision : decision.kind === "prompt" ? decision : undefined;
		if (prompted) {
			return {
				tier: "exec",
				override: true,
				policy: "prompt",
				reason: `Prompt required by bash pattern: ${prompted.rule.match}`,
			};
		}
		const singleArgvLine = analysis?.valid && analysis.single ? analysis.single.argv.join(" ") : undefined;
		// The joined argv feeds only CRITICAL_BASH_PATTERNS. An rm is judged on the raw command, where its words stay
		// separate: joining them would read `rg 'rm -rf' /etc` as a delete.
		const criticalCommand =
			command !== "" &&
			(isCriticalCommand(command) ||
				(singleArgvLine !== undefined && CRITICAL_BASH_PATTERNS.some(pattern => pattern.test(singleArgvLine))));
		if (!compoundSegments && criticalCommand) {
			return { tier: "exec", override: true, reason: "Critical pattern detected" };
		}
		if (compoundSegments) {
			for (const segment of compoundSegments) {
				const literalCommand = segment.argv.join(" ");
				if (criticalCommand || CRITICAL_BASH_PATTERNS.some(pattern => pattern.test(literalCommand))) {
					return { tier: "exec", override: true, reason: "Critical pattern detected" };
				}
			}
		}
		if (decision.kind === "allow") return { tier: "write", policy: "allow" };
		return "exec";
	};
	/**
	 * `bash.patterns` rules and env allowlist for the session (`session`) and for the operator layers
	 * alone (`authority`, from `Settings.grantAuthority()`); `authority` is `session` when they agree.
	 * Shared by {@link approval} and the compound approval rows so both judge segments alike.
	 */
	#patternPolicies(): { session: BashPatternPolicy; authority: BashPatternPolicy } {
		const settings = this.session.settings;
		const rawPatterns = cfgBashPatterns.get(settings);
		const rawAllowedEnvVars = cfgBashAllowedEnvVars.get(settings);
		const session: BashPatternPolicy = {
			rules: getBashApprovalPatternRules(rawPatterns),
			allowedEnvVars: normalizeBashAllowedEnvList(rawAllowedEnvVars),
		};
		const authoritySettings = settings.grantAuthority?.();
		if (!authoritySettings) return { session, authority: session };
		const rawAuthorityPatterns = cfgBashPatterns.get(authoritySettings);
		const rawAuthorityAllowedEnvVars = cfgBashAllowedEnvVars.get(authoritySettings);
		if (rawAuthorityPatterns === rawPatterns && rawAuthorityAllowedEnvVars === rawAllowedEnvVars) {
			return { session, authority: session };
		}
		return {
			session,
			authority: {
				rules: getBashApprovalPatternRules(rawAuthorityPatterns),
				allowedEnvVars: normalizeBashAllowedEnvList(rawAuthorityAllowedEnvVars),
			},
		};
	}

	#formatCompoundApprovalDetails(command: string): string[] | null {
		if (!cfgBashAllowCompoundCommands.get(this.session.settings)) return null;
		const dialect = bashApprovalDialect(this.session.settings.getShellConfig().shell);
		if (!dialect) return null;
		const analysis = analyzeBashApproval(command, dialect);
		if (!analysis.valid || analysis.hasControlChars || analysis.hasComment || !analysis.andChain) return null;
		const clauses = analysis.andChain;
		const { session: policy, authority } = this.#patternPolicies();
		const clauseRestrictions = clauses.map(clause =>
			restrictionSegmentsFor(clause.text, clause.restrictionSegments, analysis.restrictionIncomplete),
		);
		// Whole-chain restrictions apply to the complete chain rather than individual segments.
		for (const rules of authority === policy ? [policy.rules] : [authority.rules, policy.rules]) {
			for (const rule of rules) {
				if (
					rule.approval !== "allow" &&
					commandMatchesBashApprovalPattern(command, rule.match) &&
					!clauses.some((clause, idx) =>
						commandSegmentMatchesBashApprovalPattern(clause.text, rule.match, clauseRestrictions[idx]!),
					)
				) {
					return null;
				}
			}
		}
		const clauseEligibility = clauses.map(clause => isCompoundLiteralClauseEligible(clause));
		const segmentCritical = clauses.map((clause, idx) => {
			const literalCommand = clauseEligibility[idx] ? clause.simple!.argv.join(" ") : undefined;
			return (
				isCriticalCommand(clause.text) ||
				(literalCommand !== undefined && CRITICAL_BASH_PATTERNS.some(pattern => pattern.test(literalCommand)))
			);
		});
		const wholeChainOnlyCritical = command !== "" && isCriticalCommand(command) && !segmentCritical.some(Boolean);
		if (wholeChainOnlyCritical) return null;

		let chainUntainted = true;
		const rows: string[] = [];
		for (let i = 0; i < clauses.length; i++) {
			const clause = clauses[i]!;
			const isCritical = segmentCritical[i]!;
			const literalEligible = clauseEligibility[i]!;
			const mutatesShellState = clauseMutatesShellState(clause, literalEligible);
			const segmentRule = resolveClauseRule(clause, literalEligible, clauseRestrictions[i]!, policy);
			const authorityRule =
				authority === policy
					? segmentRule
					: resolveClauseRule(clause, literalEligible, clauseRestrictions[i]!, authority);
			const promptRule =
				authorityRule?.approval === "prompt"
					? authorityRule
					: segmentRule?.approval === "prompt"
						? segmentRule
						: undefined;
			const covered =
				chainUntainted &&
				literalEligible &&
				!isCritical &&
				!promptRule &&
				authorityRule?.approval !== "deny" &&
				segmentRule?.approval === "allow";
			if (mutatesShellState) chainUntainted = false;
			if (covered && segmentRule) {
				rows.push(`  ✓ ${truncateForPrompt(clause.text)} (allowed: ${segmentRule.match})`);
			} else {
				const reason = promptRule
					? `prompt: ${promptRule.match}`
					: isCritical
						? "critical pattern"
						: "requires approval";
				rows.push(`  ? ${truncateForPrompt(clause.text)} (${reason})`);
			}
		}
		return ["Command:", ...rows];
	}

	readonly formatApprovalDetails = (args: unknown): string[] => {
		const rawCommand = (args as Partial<BashToolInput>).command;
		const command = typeof rawCommand === "string" ? rawCommand : "(missing)";
		if (typeof rawCommand === "string") {
			const compound = this.#formatCompoundApprovalDetails(command);
			if (compound) return compound;
		}
		return [`Command: ${truncateForPrompt(command)}`];
	};
	readonly label = "Bash";
	readonly loadMode = "essential";
	get description(): string {
		const shellConfig = this.session.settings.getShellConfig();
		const approvalPatternsActive =
			canToolAllowAvoidPrompt("bash", "exec", { settings: this.session.settings }) &&
			this.#patternPolicies().session.rules.some(rule => rule.approval === "allow");
		return prompt.render(bashDescription, {
			asyncEnabled: cfgAsyncEnabled.get(this.session.settings),
			// The deadline an omitted `timeout` resolves to, after the `tools.maxTimeout` cap.
			defaultTimeoutSec: clampTimeout("bash", undefined, cfgToolsMaxTimeout.get(this.session.settings)),
			autoBackgroundEnabled: cfgBashAutoBackgroundEnabled.get(this.session.settings),
			autoBackgroundSeconds: cfgBashAutoBackgroundThresholdMs.get(this.session.settings) / 1000,
			approvalPatternsActive,
			allowCompoundCommands:
				cfgBashAllowCompoundCommands.get(this.session.settings) && bashApprovalDialect(shellConfig.shell) !== null,
			hasLaunch: this.#launchEnabled,
			hasMcpMount: this.#mcpEnabled,
			hasPty: this.#ptyAvailable || this.#launchEnabled,
			// The embedded shell's session env is the shell config env (see bash-executor).
			builtins: shellBuiltins(shellConfig.env),
		});
	}
	/** Schema variant for the live `async.enabled`/`launch.enabled` settings, PTY availability, and `tools.maxTimeout`. */
	get parameters(): BashToolSchema {
		const variant = this.#schemaVariant();
		const maxTimeout = cfgToolsMaxTimeout.get(this.session.settings);
		if (!(maxTimeout > 0)) return variant;
		// Name the configured ceiling so the model can request a timeout it can actually get (#21328).
		if (this.#cappedParams?.variant !== variant || this.#cappedParams.maxTimeout !== maxTimeout) {
			const ceiling = clampTimeout("bash", TOOL_TIMEOUTS.bash.max, maxTimeout);
			const description = `${BASH_TIMEOUT_DESCRIPTION}; configured tools.maxTimeout: ${maxTimeout}s (effective ceiling ${ceiling}s)`;
			// Same shape as the variant, only the description differs; merge on a union loses the inference.
			const schema = variant.merge({
				"timeout?": type("number").describe(description),
			}) as unknown as BashToolSchema;
			this.#cappedParams = { variant, maxTimeout, schema };
		}
		return this.#cappedParams.schema;
	}
	#cappedParams?: { variant: BashToolSchema; maxTimeout: number; schema: BashToolSchema };

	#schemaVariant(): BashToolSchema {
		const asyncEnabled = cfgAsyncEnabled.get(this.session.settings);
		if (this.#launchEnabled) return asyncEnabled ? bashSchemaWithAsyncAndService : bashSchemaWithService;
		if (this.#ptyAvailable) return asyncEnabled ? bashSchemaWithAsync : bashSchemaBase;
		return asyncEnabled ? bashSchemaWithAsyncNoPty : bashSchemaBaseNoPty;
	}

	/** Whether `o2ctl mcp` is served: the session has MCP. */
	get #mcpEnabled(): boolean {
		return this.session.mcpManager !== undefined && this.session.enableMCP !== false;
	}

	/** Whether `pty: true` can get a terminal: only an interactive UI hosts one. */
	get #ptyAvailable(): boolean {
		return this.session.hasUI && $env.PI_NO_PTY !== "1";
	}
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	/**
	 * URL filesystem for one embedded-shell run: this session's context, cancelled by the run's own
	 * signal. Without `onReply`/`onWrite` the run's writes to `out://` and other handler-written URLs
	 * are refused.
	 */
	#urlFilesystem(
		signal: AbortSignal | undefined,
		options: Omit<InternalUrlFilesystemOptions, "context" | "onFileChange" | "onAccess">,
		access?: BashRunAccess,
	): InternalUrlFilesystem {
		const recordFileChange = this.session.recordFileChange;
		return new InternalUrlFilesystem({
			...options,
			context: sessionResolveContext(this.session, { signal }),
			// What the command's builtins and redirections write is journaled like an edit tool's write,
			// and shown on the run's card as one.
			onFileChange:
				recordFileChange || access
					? change => {
							access?.change(change);
							recordFileChange?.({ tool: "bash", ...shellChangeSnapshots(change) });
						}
					: undefined,
			onAccess: access && (kind => access.note(kind)),
		});
	}

	/**
	 * Session tool commands for one embedded shell run, plus `o2ctl` while services can launch or
	 * the session has MCP; undefined when there are none. The handler lives as long as the run:
	 * `signal` is the run's own, every tool dispatch runs as a child of `toolCallId` (its
	 * `parentToolCallId`), and every dispatch lands in `recorder`, after which `onChange` re-emits
	 * the run's frame.
	 */
	#shellCommands(
		names: readonly string[],
		options: {
			toolCallId: string;
			signal: AbortSignal | undefined;
			context: AgentToolContext | undefined;
			recorder: ToolCommandRecorder;
			onChange?: () => void;
		},
	): ShellCommands | undefined {
		// A mounted tool of that name keeps it.
		const namespaces = { services: this.#launchEnabled, mcp: this.#mcpEnabled };
		const o2ctl = (namespaces.services || namespaces.mcp) && !names.includes(O2CTL_COMMAND);
		if (names.length === 0 && !o2ctl) return undefined;
		const { recorder, onChange } = options;
		const tools = createToolCommandHandler({
			session: this.session,
			toolCallId: options.toolCallId,
			signal: options.signal,
			context: options.context && { ...options.context, parentToolCallId: options.toolCallId },
			onDispatch: (dispatch, index) => {
				recorder.finish(dispatch, index);
				onChange?.();
			},
			onProgress: (dispatch, index) => {
				recorder.progress(dispatch, index);
				onChange?.();
			},
		});
		return {
			names: o2ctl ? [...names, O2CTL_COMMAND] : [...names],
			handler: request =>
				o2ctl && request.name === O2CTL_COMMAND
					? runO2ctlCommand(this.session, request, namespaces, options.signal)
					: tools(request),
		};
	}

	/**
	 * Session identity for a command ({@link sessionShellEnv}), read when its
	 * tool call starts, so `/fork`, `/new`, and `/resume` take effect on the next
	 * call while a call already under way keeps the session it began in.
	 * `PI_TOOL_CALL_ID` is the id this call runs under: the agent's call in the
	 * transcript, or the eval tool bridge's own id for a call made from an eval
	 * cell.
	 */
	#sessionEnv(toolCallId: string): Record<string, string> {
		const sessionId = owningSessionId(this.session) ?? "";
		return {
			...sessionShellEnv({ id: sessionId, file: this.session.getSessionFile() }),
			// Membership tag for processes the call leaves running, scoped to this omp process
			// (session-processes.ts).
			[BASH_SESSION_ENV]: bashSessionTag(sessionId),
			PI_TOOL_CALL_ID: toolCallId,
		};
	}

	/**
	 * Where the session's persistent shell stands, read from a copy of it, for a shell process
	 * (a service, a pty command) to start from: `env` holds what it exports (PATH included), as a
	 * child of that shell would see in the host directory `cwd` (its direnv environment
	 * included), and `script` defines its functions and aliases. Shell bookkeeping variables
	 * stay with the process's own shell.
	 */
	async #sessionSeed(
		sessionId: string | undefined,
		cwd: string,
		signal: AbortSignal | undefined,
	): Promise<{ env: Record<string, string>; script: string }> {
		const dumpPath = path.join(os.tmpdir(), `omp-shell-env-${crypto.randomUUID()}`);
		const scriptPath = `${dumpPath}.sh`;
		try {
			const sessionKey = sessionId ?? "";
			const dump = `env -0 > ${quotePosixArgument(dumpPath)} && { shopt -p expand_aliases; declare -f; alias -p; } > ${quotePosixArgument(scriptPath)} 2>/dev/null`;
			const result = await executeBash(dump, {
				cwd,
				// The same shell options as the session's calls, so the copy is of that session's shell.
				sessionKey: `${sessionKey}:async:service-env:${crypto.randomUUID()}`,
				seedSessionKey: sessionKey,
				minimize: !nativeShapingOff(this.session),
				gitGuard: cfgBashGitGuard.get(this.session.settings),
				ovnfs: ovnfsCommand(this.session.settings),
				timeout: 10_000,
				signal,
			});
			if (result.exitCode !== 0) throw new Error(result.output || `env exited ${result.exitCode}`);
			const [dumped, script] = await Promise.all([Bun.file(dumpPath).text(), Bun.file(scriptPath).text()]);
			const env: Record<string, string> = {};
			for (const entry of dumped.split("\0")) {
				const eq = entry.indexOf("=");
				if (eq <= 0) continue;
				const key = entry.slice(0, eq);
				if (key === "PWD" || key === "OLDPWD" || key === "SHLVL" || key === "_") continue;
				env[key] = entry.slice(eq + 1);
			}
			return { env, script };
		} catch (error) {
			logger.warn("Could not read the session shell's state for a shell process", {
				error: error instanceof Error ? error.message : String(error),
			});
			return { env: {}, script: "" };
		} finally {
			await Promise.all([fs.promises.rm(dumpPath, { force: true }), fs.promises.rm(scriptPath, { force: true })]);
		}
	}

	/**
	 * Run `command` as a shell process on a pseudo-terminal the user drives: the session's shell
	 * (its exports, functions and aliases, and the host files `mounts` puts behind its URL paths)
	 * leading a terminal of its own, so its programs own that terminal.
	 */
	async #runOnTerminal(
		ui: Pick<NonNullable<AgentToolContext["ui"]>, "custom">,
		run: {
			command: string;
			/** Host directory the process starts in. */
			hostCwd: string;
			/** URL directory its shell enters first. */
			urlCwd: string | undefined;
			sessionId: string | undefined;
			sessionEnv: Record<string, string>;
			timeoutMs: number | undefined;
			signal: AbortSignal | undefined;
			sanitizeOutput?: (text: string) => string;
			/** `urlmap` commands for the session's URL paths ({@link shellMounts}). */
			mounts: string;
		},
	): Promise<BashInteractiveResult> {
		const seed = await this.#sessionSeed(run.sessionId, run.hostCwd, run.signal);
		const script = run.mounts + seed.script;
		const source = script ? path.join(os.tmpdir(), `omp-shell-seed-${crypto.randomUUID()}.sh`) : undefined;
		// Set from the pty's start callback; a holder keeps the type from narrowing to `undefined`.
		const board: { entry?: BoardEntry } = {};
		try {
			if (source !== undefined) await fs.promises.writeFile(source, script, { mode: 0o600 });
			return await runInteractiveBashPty(ui, {
				command: run.sanitizeOutput?.(run.command) ?? run.command,
				...shellProcessCommand({ command: run.command, source, cwd: run.urlCwd }),
				cwd: run.hostCwd,
				env: { ...seed.env, ...run.sessionEnv },
				timeoutMs: run.timeoutMs,
				signal: run.signal,
				allocateArtifact: this.session.allocateOutputArtifact,
				sanitizeOutput: run.sanitizeOutput,
				onStart: pid => {
					board.entry = registerOnBoard({
						kind: "external",
						scope: { kind: "session", id: run.sessionId || `process-${process.pid}` },
						key: `pty:${pid}`,
						label: `pty: ${ptyBoardCommand(run.sanitizeOutput?.(run.command) ?? run.command)}`,
						pid,
					});
				},
			});
		} finally {
			// Resolves only after the pty program exited.
			board.entry?.dispose();
			if (source !== undefined) await fs.promises.rm(source, { force: true });
		}
	}

	/** Service launch mode: live `launch.enabled` while `bash` itself is an active tool. */
	get #launchEnabled(): boolean {
		return cfgLaunchEnabled.get(this.session.settings) === true && (this.session.isToolActive?.("bash") ?? true);
	}

	#formatResultOutput(result: BashResult | BashInteractiveResult): string {
		const outputText = normalizeResultOutput(result);
		// A failed exit gets its own notice; a clean one says so, or an empty diff reads like a broken command.
		if (!outputText) return result.exitCode === 0 ? "(no output, exit code 0)" : "(no output)";
		return outputText;
	}

	/**
	 * Throw for outcomes that are *not* a completed command: user aborts and a
	 * missing exit status. Timeouts are handled separately by
	 * #buildCompletedResult, which returns a non-throwing error result with
	 * details.timedOut=true so the renderer can show a warning border. The
	 * foreground and bridge callers plus the async job manager rely on these
	 * throwing so cancellations surface as aborts and jobs are recorded as
	 * failed. A definite non-zero exit is a completed command that failed;
	 * #buildCompletedResult surfaces it as an error *result* (carrying
	 * execution details) rather than a throw.
	 */
	#throwIfUnfinished(
		result: BashResult | BashInteractiveResult,
		timeoutSec: number | undefined,
		outputText: string,
	): void {
		const captureNotice = result.artifactError ? `\n\n[${formatArtifactErrorNotice(result.artifactError)}]` : "";
		if (result.cancelled) {
			// Local executor output already carries a leading `[cancelled]`
			// notice from the sink; PTY/bridge output does not, so annotate only
			// the latter.
			const out = normalizeResultOutput(result);
			const annotated = out.startsWith("[cancelled]") ? out : out ? `${out}\n\n[aborted]` : "[aborted]";
			throw new ToolError(`${annotated}${captureNotice}`);
		}
		if (result.timedOut === true) {
			const out = normalizeResultOutput(result);
			const notice = `[${formatTimeoutNotice(timeoutSec === undefined ? undefined : timeoutSec * 1000)}]`;
			throw new ToolError(`${out ? `${out}\n\n${notice}` : notice}${captureNotice}`);
		}
		if (result.exitCode === undefined) {
			throw new ToolError(`${outputText}\n\n[missing exit status]${captureNotice}`);
		}
	}

	async #buildCompletedResult(
		result: BashResult | BashInteractiveResult,
		timeoutSec: number | undefined,
		options: {
			command: string;
			cwd: string;
			sanitizeOutput?: (text: string) => string;
			requestedTimeoutSec?: number;
			notices?: readonly string[];
			wallTimeMs?: number;
			/** Text the run wrote to `out://`. */
			replies?: readonly string[];
			/** The call the result answers; shapes the output under the session's Spotlight experiment. */
			toolCallId?: string;
			/** Tool command dispatches of the run, in invocation order. */
			toolCommands?: readonly ToolCommandDispatch[];
			/** What the run did through the embedded shell's filesystem. */
			access?: BashRunAccess;
		},
	): Promise<AgentToolResult<BashToolDetails>> {
		const exitCode = result.exitCode;
		const failedExit = exitCode !== undefined && exitCode !== 0;
		const sanitizeOutput = options.sanitizeOutput;
		const safeOutput = sanitizeOutput?.(result.output) ?? result.output;
		if (safeOutput !== result.output) result = { ...result, output: safeOutput };
		const command = sanitizeOutput?.(options.command) ?? options.command;

		const shaped =
			options.toolCallId === undefined ? undefined : await this.#shapeOutput(result, options.toolCallId, command);
		const outputLines = [shaped?.text ?? this.#formatResultOutput(result)];
		const notices: string[] = [];
		const wallTimeMs = options.wallTimeMs;
		const wallTimeNoticeEmitted = wallTimeMs !== undefined && wallTimeMs >= WALL_TIME_NOTICE_MIN_MS;
		if (wallTimeNoticeEmitted) {
			notices.push(formatWallTimeNotice(wallTimeMs));
		}
		if (options.notices) {
			for (const notice of options.notices) {
				if (notice) notices.push(notice);
			}
		}
		if ("exited" in result && result.exited) notices.push(ENDED_BY_EXIT_NOTICE);
		const outputIncomplete = "outputIncomplete" in result && result.outputIncomplete === true;
		if (outputIncomplete) {
			// executeBash leads its output with this notice; output shaped from the artifact does not carry it.
			const notice = `[${formatOutputIncompleteNotice(exitCode)}]`;
			const lead = outputLines[0];
			if (lead !== notice && !lead.startsWith(`${notice}\n`)) notices.push(notice);
		}
		const resetNotice = formatShellResetNotice(result, this.session.cwd);
		if (resetNotice) notices.push(resetNotice);
		const fork = "fork" in result ? result.fork : undefined;
		if (fork && !fork.carried) notices.push(FORK_STATE_LOST_NOTICE);
		if (fork?.jobs) notices.push(FORK_JOBS_NOTICE);
		if (notices.length > 0) outputLines.push("", ...notices);
		// Shaped output already leads with its exit status.
		if (failedExit && !shaped?.text?.startsWith("[exit code ")) outputLines.push("", formatExitCodeNotice(exitCode));
		const outputText = outputLines.join("\n");

		// Timeouts are not failures — the command ran its course. Return an error
		// result (isError=true for the model) but flag timedOut so the renderer
		// uses a warning border instead of error red. Both interactive and
		// non-interactive results carry an explicit `timedOut` field from the
		// executor/PTY layer.
		const isTimeout = result.timedOut === true;

		const details: BashToolDetails = { wallTimeNoticeEmitted };
		if (timeoutSec === undefined) {
			details.timeoutDisabled = true;
		} else {
			details.timeoutSeconds = timeoutSec;
		}
		if (options.requestedTimeoutSec !== undefined && options.requestedTimeoutSec !== timeoutSec) {
			details.requestedTimeoutSeconds = options.requestedTimeoutSec;
		}
		if (wallTimeMs !== undefined) {
			details.wallTimeMs = wallTimeMs;
		}
		if (failedExit) {
			details.exitCode = exitCode;
		}
		if (outputIncomplete) details.outputIncomplete = true;
		if (options.replies?.length) details.replies = [...options.replies];
		if (options.toolCommands?.length) details.toolCommands = [...options.toolCommands];
		if (options.access) Object.assign(details, await options.access.details(options.toolCommands));
		if (shaped?.spotlight) details.spotlight = shaped.spotlight;
		const trace = "trace" in result && result.trace ? persistedShellTrace(result.trace) : undefined;
		if (trace) details.trace = trace;

		// Final-defense inline cap config, shared by the timeout and normal
		// completion paths. The sink already bounds inline bodies to the spill
		// threshold, so with the notice slack this only fires on paths that
		// bypass the sink (client-bridge terminals, minimizer misses). When the
		// sink spilled, its artifact already holds the full raw stream — reuse
		// that id instead of saving a second (already-truncated) copy, so the
		// `[raw output: local://N.log]` footer and the truncation notice agree.
		const inlineCap = {
			maxBytes: resolveInlineByteCapBudget(this.session.settings),
			saveArtifact: result.artifactError
				? undefined
				: (full: string) => result.artifactId ?? saveOutputArtifact(this.session, sanitizeOutput?.(full) ?? full),
		};

		if (isTimeout) {
			details.timedOut = true;
			const message = formatTimeoutNotice(timeoutSec === undefined ? undefined : timeoutSec * 1000);
			// executeBash has already emitted this leading sink notice. PTY output has not, and output shaped from the
			// artifact never carries it, so provide the LLM-facing annotation exactly once in the text sent.
			const lead = outputLines[0];
			if (lead !== `[${message}]` && !lead.startsWith(`[${message}]\n`)) {
				outputLines.push("", `[${message}]`);
			}
			const timeoutOutputText = await enforceInlineByteCap(outputLines.join("\n"), inlineCap);
			const timeoutBuilder = toolResult(details).content([
				{ type: "text", text: timeoutOutputText },
				...(result.images ?? []),
			]);
			if (!shaped?.whole) timeoutBuilder.truncationFromSummary(result, { direction: "tail" });
			return timeoutBuilder.error().done();
		}

		// Non-timeout cancellations and missing exit status still propagate as thrown errors.
		this.#throwIfUnfinished(result, timeoutSec, outputText);
		await invalidateGithubCacheForBashResult(options.command, options.cwd, result);

		// No-op for already-bounded output; see `inlineCap` above.
		const cappedOutputText = await enforceInlineByteCap(outputText, inlineCap);

		const resultBuilder = toolResult(details)
			.content([{ type: "text", text: cappedOutputText }, ...(result.images ?? [])])
			.minimized("minimized" in result ? result.minimized : undefined);
		// Output shaped from the whole spilled artifact no longer matches the sink's line ranges.
		if (!shaped?.whole) resultBuilder.truncationFromSummary(result, { direction: "tail" });
		if (failedExit) resultBuilder.error();
		return resultBuilder.done();
	}

	/**
	 * The command's output under the session's Spotlight shaping, or undefined when the session does not shape: `text`
	 * when shaping changed it, and the trace for the result's details. A spilled output, or one whose long lines the sink
	 * cut to its column cap, is shaped whole from its artifact (`whole`), up to {@link SPOTLIGHT_FULL_OUTPUT_MAX_BYTES}:
	 * shaping a capped line would only cut the preview further, past anything the cap dropped. Its savings still count
	 * against the capped text `plain` shows, truncation notice included, and a cut longer than that is not applied,
	 * except a short one when the column cap cut `plain` (`plainWidthCut`): the cap's preview leaves the rest to a read
	 * of the artifact. A result shaping does not cut (kept, held out, capped) stays as the sink built it, as under `plain`.
	 */
	async #shapeOutput(
		result: BashResult | BashInteractiveResult,
		toolCallId: string,
		command: string,
	): Promise<{ text?: string; whole: boolean; spotlight?: SpotlightDetails } | undefined> {
		const experiment = shapingExperiment(this.session);
		if (!experiment?.shapesTool("bash")) return undefined;
		const built = this.#formatResultOutput(result);
		let text = built;
		let whole = false;
		const widthCut = (result.columnTruncatedLines ?? 0) > 0;
		if (
			(result.truncated || widthCut) &&
			result.artifactId &&
			!result.artifactElidedBytes &&
			!result.artifactError &&
			result.totalBytes <= SPOTLIGHT_FULL_OUTPUT_MAX_BYTES
		) {
			const full = await experiment.readArtifact(result.artifactId);
			if (full !== null) {
				text = full;
				whole = true;
			}
		}
		const shaped = await shapeToolText(this.session, toolCallId, {
			tool: "bash",
			text,
			plain: built + formatOutputNotice(outputMeta().truncationFromSummary(result, { direction: "tail" }).get()),
			plainWidthCut: whole && widthCut,
			artifact: whole && result.artifactId ? spillUrl(result.artifactId) : undefined,
			command,
			exitCode: result.exitCode,
			source: command,
		});
		// Kept, held-out or capped text: the result stays as the sink built it (and keeps its truncation notice).
		return shaped.text === text
			? { whole: false, spotlight: shaped.spotlight }
			: { text: shaped.text, whole, spotlight: shaped.spotlight };
	}

	#buildBackgroundStartResult(
		jobId: string,
		previewText: string,
		timeoutSec: number | undefined,
		options: {
			requestedTimeoutSec?: number;
			notices?: readonly string[];
			/** Why the call left the foreground early; see {@link formatBackgroundNotice}. */
			reason?: string;
			replies?: readonly string[];
			trace?: ShellTrace;
			toolCommands?: readonly ToolCommandDispatch[];
		} = {},
	): AgentToolResult<BashToolDetails> {
		const details: BashToolDetails = {
			async: { state: "running", jobId, type: "bash" },
		};
		const trace = options.trace && persistedShellTrace(options.trace);
		if (trace) details.trace = trace;
		if (options.replies?.length) details.replies = [...options.replies];
		if (options.toolCommands?.length) details.toolCommands = [...options.toolCommands];
		if (timeoutSec === undefined) {
			details.timeoutDisabled = true;
		} else {
			details.timeoutSeconds = timeoutSec;
		}
		if (options.requestedTimeoutSec !== undefined && options.requestedTimeoutSec !== timeoutSec) {
			details.requestedTimeoutSeconds = options.requestedTimeoutSec;
		}
		const lines: string[] = [];
		const trimmedPreview = previewText.trimEnd();
		if (trimmedPreview.length > 0) {
			lines.push(trimmedPreview, "");
		}
		if (options.notices?.length) {
			lines.push(...options.notices, "");
		}
		lines.push(formatBackgroundNotice(jobId, timeoutSec, options.reason));
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details,
		};
	}

	#extractTextResult(result: AgentToolResult<BashToolDetails>): string {
		const text = result.content.find(block => block.type === "text")?.text ?? "";
		return text + formatOutputNotice(result.details?.meta);
	}

	#startManagedBashJob(options: {
		command: string;
		commandCwd: string;
		timeoutMs: number | undefined;
		timeoutSec: number | undefined;
		requestedTimeoutSec?: number;
		notices?: readonly string[];
		onUpdate?: AgentToolUpdateCallback<BashToolDetails>;
		/** A foreground wait races the job: updates stream to the caller and the row stays hidden until promoted. */
		foreground: boolean;
		/** Approval tier bounding the job's URL filesystem. */
		approvalTier: ToolTier;
		/** Session the call started in; its shell, even if the session changes before the job runs. */
		sessionId: string | undefined;
		/** That session's identity for the command (see {@link BashTool.#sessionEnv}). */
		sessionEnv: Record<string, string>;
		/** The model's `i` intent on the call, for the job's widget author. */
		intent?: string;
		/** The call that started the job. */
		toolCallId: string;
		/** Output lines to report while the job runs; see {@link BashToolInput.notify}. */
		notify?: NotifyPattern;
		/** Session tool command names installed for the run ({@link toolCommandNames}). */
		toolCommands: readonly string[];
		/** Tool context the run's tool commands execute under. */
		context?: AgentToolContext;
		/** A tool command is about to ask the user for approval while the call still waits on the run. */
		onApprovalPrompt?: () => void;
		/** A tool command waits on a user's verdict while the call still waits on the run; returns its release. */
		onAwaitingVerdict?: () => () => void;
	}): ManagedBashJobHandle {
		const manager = this.session.asyncJobManager;
		if (!manager) {
			throw new ToolError("Background job manager unavailable for this session.");
		}

		const toolSecrets = options.context?.toolSecrets;
		const sanitizeOutput = toolSecrets?.sanitizeText;
		const observableCommand = sanitizeOutput?.(options.command) ?? options.command;
		const observableCwd = sanitizeOutput?.(options.commandCwd) ?? options.commandCwd;
		const label = formatAsyncJobLabel(observableCommand);
		// Holds the run's Shell only while it runs: a retained reference would
		// keep a finished `:async:` Shell (and its background children) alive.
		let pids: () => readonly number[] = NO_PIDS;
		// Outlives the run with the job row, so a finished pipeline stays readable.
		const streams = new PipeStreams();
		// The job's widget reads the command's own output and every pipe it opens.
		const outputTap = new TextTap("out", "the command's own stdout+stderr");
		const notifyTap = sanitizeOutput && options.notify ? new TextTap("notify", "private matcher input") : outputTap;
		const pipeSources = new PipeTextSources(streams);
		let latestText = "";
		// When the command last wrote its own output: the jobs sheet follows whichever source flows.
		let outputModified: number | undefined;
		let latestProgressDetails: BashProgressDetails | undefined;
		let backgrounded = !options.foreground;
		const completion = Promise.withResolvers<ManagedBashJobCompletion>();
		const notices = [...(options.notices ?? [])];
		const replies: string[] = [];
		const toolCommandRecorder = new ToolCommandRecorder();
		const access = new BashRunAccess();
		// The run's live trace; cleared once the result carries the final bounded snapshot.
		let liveTrace: ShellTrace | undefined;
		// While the call waits on the run, every frame of its card carries the replies so far and the
		// transcript draws the new ones. A backgrounded job's frames carry none: the call's result already did.
		// Every frame of a live run carries its latest trace and its tool command dispatches so far.
		const withReplies = (details: BashProgressDetails): BashProgressDetails => {
			const withTrace = liveTrace && details.trace === undefined ? { ...details, trace: liveTrace } : details;
			const withCommands = {
				...withTrace,
				...toolCommandRecorder.details(),
				...(withTrace.access === undefined ? access.access(toolCommandRecorder.list()) : {}),
			};
			return !backgrounded && replies.length > 0 ? { ...withCommands, replies: [...replies] } : withCommands;
		};
		// Replies reach the user only while the call waits on the run: once it returns, nothing draws them.
		const onReply = (text: string): void => {
			if (backgrounded) {
				throw new ToolError("out:// replies reach the user only while the command runs in the foreground.");
			}
			replies.push(text);
			options.onUpdate?.({
				content: [{ type: "text", text: latestText }],
				details: withReplies(latestProgressDetails ?? {}),
			});
		};
		// A verdict wait pauses the run's deadline. A prompt only promotes, and a verdict wait only holds, the
		// run while the call still waits on it; once backgrounded the run just waits for the user.
		const deadline = options.timeoutMs ? new ShellDeadline(options.timeoutMs) : undefined;
		const { onApprovalPrompt, onAwaitingVerdict } = options;
		const toolContext: AgentToolContext | undefined = options.context && {
			...options.context,
			...(onApprovalPrompt && {
				onApprovalPrompt: () => {
					if (!backgrounded) onApprovalPrompt();
				},
			}),
			awaitingVerdict: () => verdictWait(deadline, backgrounded ? undefined : onAwaitingVerdict),
		};

		const jobId = manager.register(
			"bash",
			label,
			async ({ jobId, signal: runSignal, reportProgress }) => {
				// Records the job's progress and shows it on the call's card: plain output
				// while the call still waits on it, the job frame (`details.async`) once
				// backgrounded, so the card keeps filling and settles with the job.
				const report = async (text: string, details: BashProgressDetails): Promise<void> => {
					text = sanitizeOutput?.(text) ?? text;
					const safe = toolSecrets?.transformResult({ content: [], details }, "bash");
					details = (safe?.details ?? details) as BashProgressDetails;
					latestText = text;
					const reported = reportProgress(text, { ...details });
					// `output` feeds job listings; the card already shows `text`.
					const { output: _output, ...frame } = details;
					options.onUpdate?.({
						content: [{ type: "text", text }],
						details: withReplies(backgrounded ? frame : (latestProgressDetails ?? {})),
					});
					await reported;
				};
				// `#execute` refused the call when this session has no notify channel.
				const notify = options.notify;
				const emitNotify =
					notify &&
					this.session.openAsyncNotify?.({
						id: jobId,
						type: "bash",
						command: observableCommand,
						pattern: sanitizeOutput?.(notify.source) ?? notify.source,
						running: () => manager.getJob(jobId)?.status === "running",
					});
				const notifier =
					notify && emitNotify
						? new OutputNotifier(notify, notifyTap, batch => {
								if (!sanitizeOutput) return emitNotify(batch);
								const text = sanitizeOutput(batch.lines.join("\n"));
								emitNotify({ ...batch, lines: text.split("\n") });
							})
						: undefined;
				// A cancelled job reports nothing more, even while its command is still shutting down.
				if (notifier) runSignal.addEventListener("abort", () => notifier.stop(), { once: true });
				const wallTimeStart = performance.now();
				try {
					const result = await executeBash(options.command, {
						cwd: options.commandCwd,
						env: options.sessionEnv,
						minimize: !nativeShapingOff(this.session),
						// A call that starts in the foreground runs in the session's
						// persistent shell, like the direct path, so its variables,
						// functions, and options reach the next call even after it is
						// backgrounded. A job that starts in the background gets its own
						// copy of the session's shell, so it sees what earlier calls set
						// but never holds the session's shell nor changes it.
						sessionKey: options.foreground ? options.sessionId : `${options.sessionId ?? ""}:async:${jobId}`,
						seedSessionKey: options.foreground ? undefined : (options.sessionId ?? ""),
						isSessionCurrent: () => (this.session.getSessionId?.() ?? undefined) === options.sessionId,
						timeout: options.timeoutMs ?? 0,
						deadline,
						signal: runSignal,
						gitGuard: cfgBashGitGuard.get(this.session.settings),
						ovnfs: ovnfsCommand(this.session.settings),
						// Bound to the job's own signal: the job outlives the call that started it.
						filesystem: this.#urlFilesystem(
							runSignal,
							{
								tier: options.approvalTier,
								onReply,
								onWrite: noticeUrlWrites(notices),
								toolCallId: options.toolCallId,
							},
							access,
						).shellFilesystem(),
						speech: sessionShellSpeech(this.session),
						commands: this.#shellCommands(options.toolCommands, {
							toolCallId: options.toolCallId,
							// The job's own signal: the run outlives a call that returned when it was backgrounded.
							signal: runSignal,
							context: toolContext,
							recorder: toolCommandRecorder,
							onChange: () => {
								void report(latestText, {
									output: latestText,
									async: { state: "running", jobId, type: "bash" },
								});
							},
						}),
						allocateArtifact: this.session.allocateOutputArtifact,
						sanitizeOutput,
						onChunk: chunk => {
							outputModified = Date.now();
							if (!sanitizeOutput || notifier) notifyTap.append(chunk);
							notifier?.poll();
						},
						onPreview: text => {
							if (sanitizeOutput) outputTap.updateSnapshot(text);
							void report(text, { output: text, async: { state: "running", jobId, type: "bash" } });
						},
						onTrace: cfgDisplayShellVisualization.get(this.session.settings)
							? trace => {
									liveTrace = (toolSecrets?.transformResult({ content: [], details: trace }, "bash").details ??
										trace) as ShellTrace;
									void report(latestText, {
										output: latestText,
										async: { state: "running", jobId, type: "bash" },
									});
								}
							: undefined,
						onMinimizedSave: originalText =>
							saveOutputArtifact(this.session, sanitizeOutput?.(originalText) ?? originalText),
						streams: sanitizeOutput ? undefined : streams,
						onStart: probe => {
							pids = probe;
						},
					}).finally(() => {
						pids = NO_PIDS;
						liveTrace = undefined;
						outputTap.close();
						if (notifyTap !== outputTap) notifyTap.close();
						// The result that follows carries the job's last output, matches included.
						notifier?.stop();
					});
					if (result.artifactError) latestProgressDetails = { meta: { artifactError: result.artifactError } };
					const wallTimeMs = performance.now() - wallTimeStart;
					const rawResult = await this.#buildCompletedResult(result, options.timeoutSec, {
						command: observableCommand,
						cwd: observableCwd,
						sanitizeOutput,
						requestedTimeoutSec: options.requestedTimeoutSec,
						notices,
						wallTimeMs,
						replies: backgrounded ? undefined : replies,
						toolCallId: options.toolCallId,
						toolCommands: toolCommandRecorder.list(),
						access,
					});
					const finalResult = (toolSecrets?.transformResult(rawResult, "bash") ?? rawResult) as typeof rawResult;
					const finalText = this.#extractTextResult(finalResult);
					latestText = finalText;
					const images = finalResult.content.filter((block): block is ImageContent => block.type === "image");
					latestProgressDetails = {
						...finalResult.details,
						...(images.length > 0 ? { images } : {}),
					};
					// Hand the detailed result to the foreground auto-background
					// waiter (which renders it, footer included) before deciding
					// the job's terminal state.
					completion.resolve({ kind: "completed", result: finalResult });
					if (finalResult.isError === true) {
						// A non-zero exit is a completed command that failed. Re-enter
						// the failure path so the job manager records it as failed and
						// delivers the error text, matching prior throw-based behavior.
						throw new ToolError(finalText);
					}
					await report(finalText, {
						...latestProgressDetails,
						async: { state: "completed", jobId, type: "bash" },
					});
					return finalText;
				} catch (error) {
					const rawMessage = error instanceof Error ? error.message : String(error);
					const message = sanitizeOutput?.(rawMessage) ?? rawMessage;
					const failure = message === rawMessage ? error : new Error(message);
					completion.resolve({ kind: "failed", error: failure });
					// Only a cancel aborts the job's own signal (deadlines end in a timed-out result).
					await report(message, {
						...latestProgressDetails,
						async: { state: runSignal.aborted ? "cancelled" : "failed", jobId, type: "bash" },
					});
					throw failure;
				}
			},
			{
				ownerId: this.session.getAgentId?.() ?? undefined,
				foreground: options.foreground,
				process: {
					command: observableCommand,
					cwd: observableCwd,
					pids: () => pids(),
					streams,
					outputModified: () => outputModified,
					trace: () => liveTrace ?? latestProgressDetails?.trace,
				},
				intent: options.intent,
				widgetInputs: {
					sources: () => [outputTap, ...pipeSources.list()],
					brief: () => ({
						kind: "bash",
						command: observableCommand,
						timeoutSec: options.timeoutSec,
						intent: options.intent,
					}),
				},
			},
		);

		return {
			jobId,
			completion: completion.promise,
			getLatestText: () => latestText,
			getLatestTrace: () => liveTrace ?? latestProgressDetails?.trace,
			notices,
			background: () => {
				backgrounded = true;
			},
			replies,
			toolCommands: () => toolCommandRecorder.list(),
		};
	}

	async execute(
		toolCallId: string,
		input: BashToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<BashToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<BashToolDetails>> {
		// The directory the command actually ran in, set once resolved. A hoisted
		// `cd <dir>; …` runs only the remainder, so renderers drawing the executed
		// script read the directory from here instead of re-parsing the command.
		const ran: { cwd?: string; cdSeparator?: ";" } = {};
		const stamp = (details: BashToolDetails | undefined): BashToolDetails | undefined =>
			ran.cwd === undefined
				? details
				: { ...details, cwd: ran.cwd, ...(ran.cdSeparator ? { cdSeparator: ran.cdSeparator } : {}) };
		const result = await this.#execute(
			toolCallId,
			input,
			ran,
			signal,
			onUpdate && (update => onUpdate({ ...update, details: stamp(update.details) })),
			ctx,
		);
		return { ...result, details: stamp(result.details) };
	}

	async #execute(
		toolCallId: string,
		{
			command: rawCommand,
			timeout: rawTimeout,
			name: rawName,
			ready: rawReady,
			async: rawAsync,
			notify: rawNotify,
			pty,
		}: BashToolInput,
		ran: { cwd?: string; cdSeparator?: ";" },
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<BashToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<BashToolDetails>> {
		let command = rawCommand;
		// The session this call belongs to, captured before any await: a session
		// change while the call waits must not move it into the new session's
		// shell, nor hand it the new session's identity.
		const sessionId = this.session.getSessionId?.() ?? undefined;
		const sessionEnv = this.#sessionEnv(toolCallId);
		// Commands run beside the batch's other commands and reads (the executor isolates overlapping runs on one
		// shell session) but after its earlier writes (edits, writes, a `wait`). A pty takes over the terminal UI,
		// so it follows every earlier call, an earlier `ask` or pty included.
		const earlier = earlierCalls(ctx, signal, pty === true ? everyCall : OBSERVED_BY.exec);
		if (earlier) await earlier;

		// Extract a leading `cd <path> && ...` / `cd <path>; ...` into the working
		// directory. The scanner captures only a single path token and defers to the
		// shell for anything else (redirects, extra args, shell expansion), so it
		// never absorbs shell syntax like `cd /tmp 2>/dev/null && ...`. `&&` always
		// hoists: a missing directory fails early, as the shell would short-circuit.
		// `;` runs the rest even when `cd` fails, so it hoists only onto an existing
		// host directory; anything else (URL targets included) stays with the shell.
		// The target is a shell path: `/` is the filesystem root.
		let cwd: string | undefined;
		const cd = extractLeadingCdTarget(command);
		const virtualTarget = cd !== null && InternalUrlRouter.instance().canHandle(cd.path);
		const semicolonDirectory =
			cd?.separator === ";" &&
			!virtualTarget &&
			(await fs.promises.stat(resolveShellDirectory(cd.path, this.session.cwd)).catch(() => null))?.isDirectory();
		if (cd && (cd.separator === "&&" || semicolonDirectory === true)) {
			cwd = cd.path;
			command = cd.rest;
			if (cd.separator === ";") ran.cdSeparator = ";";
		}
		// Mode selection runs on normalized fields: a caller that materializes
		// every optional argument with empty or placeholder values still asked
		// for a plain command. Only `async: true` or a `notify` regex is an async
		// request, a blank `name` is no service name, and service-only fields
		// with nothing in them are not a service request.
		const sanitizeOutput = ctx?.toolSecrets?.sanitizeText;
		const name = blankToUndefined(rawName);
		const ready = normalizeReady(rawReady);
		const notifySource = blankToUndefined(rawNotify);
		// `notify` reports output while the command runs: a service does that as it is, and anything
		// else starts in the background as `async` does.
		const asyncRequested = rawAsync === true || (notifySource !== undefined && name === undefined);
		const pendingNotices: string[] = [];
		if (name !== undefined) {
			if (!this.#launchEnabled) throw new ToolError("Service launch is disabled in this session.");
			// Without a readiness condition nothing marks this as a service but `name`, while
			// async/timeout ask for a finite command: refuse rather than guess.
			if (ready === undefined && (rawAsync === true || rawTimeout !== undefined)) {
				throw new ToolError(
					"`name` starts a long-lived service, which takes no async or timeout. Omit `name` for a finite command (async jobs included), or drop async/timeout to start a service.",
				);
			}
			if (rawTimeout !== undefined) pendingNotices.push("[timeout ignored: use ready.timeout]");
			if (rawAsync === true) pendingNotices.push("[async ignored: services start async]");
			// Host and timeout configure a readiness condition without naming one.
			if (
				ready === undefined &&
				(blankToUndefined(rawReady?.host) !== undefined || Number.isFinite(rawReady?.timeout))
			)
				pendingNotices.push("[ready ignored: needs log or port]");
		} else if (ready !== undefined) {
			pendingNotices.push("[ready ignored: needs name]");
		}
		if (name === undefined && asyncRequested && !cfgAsyncEnabled.get(this.session.settings)) {
			throw new ToolError("Async bash execution is disabled. Enable async.enabled to use async mode.");
		}
		if (
			notifySource !== undefined &&
			!(name === undefined ? this.session.openAsyncNotify : this.session.queueServiceNotify)
		) {
			throw new ToolError("notify is unavailable in this session.");
		}
		// Compiled before anything runs: a bad regex fails the call instead of a job that never reports.
		// A service's regex is checked by `startService`.
		const notify = name === undefined && notifySource !== undefined ? compileNotifyPattern(notifySource) : undefined;
		// Tells the model which output reaches it before the command ends.
		const notifyNotice = notifySource === undefined ? undefined : `[/${notifySource}/ matches arrive as follow-ups]`;

		const toolCommandNameList = toolCommandNames(this.session);
		const toolCommands = new Set(toolCommandNameList);
		const interception = bashInterception(
			this.session.settings,
			rawCommand,
			command,
			name,
			ctx?.toolNames ?? [],
			toolCommands,
		);
		if (interception) throw new ToolError(interception);
		// Tool commands exist only in the embedded shell: a line naming one never leaves it.
		const invokedCommand = invokedToolCommand(command, toolCommands);
		if (invokedCommand !== undefined && pty === true) {
			throw new ToolError(
				`\`${invokedCommand}\` is a session tool command and cannot run in a PTY; run it without \`pty\`.`,
			);
		}
		// Models trained on Codex call the apply_patch tool as a shell command; omp ships no such
		// program, so a patch given that way goes to the tool (through its own approval).
		const shellPatch = applyPatchShellInput(command);
		if (shellPatch !== undefined && !$which("apply_patch")) {
			const applyPatch = this.session.getToolForEvalBridge?.("apply_patch");
			if (applyPatch?.customWireName === "apply_patch") {
				if (shellPatch === null) {
					throw new ToolError("apply_patch is a tool, not a shell command: call it with the patch text.");
				}
				const patched = await applyPatch.execute(toolCallId, { input: shellPatch }, signal, undefined, ctx);
				return { content: patched.content, isError: patched.isError, details: {} };
			}
		}

		const repaired = repairHeredocContinuations(command);
		if (repaired !== null) {
			pendingNotices.push("[dropped stray `\\` after `<<EOF &&`]");
			command = repaired;
		}

		if (cfgWorktreeClone.get(this.session.settings)) {
			const rewritten = rewriteGitWorktreeAdd(command, resolveCliEntryCmd());
			if (rewritten !== command) {
				pendingNotices.push("[ran as `omp worktree add`: CoW clone without .git or untracked .env]");
				command = rewritten;
			}
		}

		// Best-effort cache invalidation: drop github-cache rows for any issue/PR
		// number touched by a mutating `gh` subcommand inside this bash call so
		// subsequent issue:// / pr:// reads pick up the post-mutation state
		// instead of the cached pre-mutation snapshot.
		invalidateGithubCacheForBashCommand(command);

		// URL paths resolve through the embedded shell's filesystem, within the
		// tier this command was approved at. A URL cwd stays a URL: only that
		// filesystem can enter it, so a service's or pty command's shell process
		// starts on the host and enters it, and the client terminal never runs there.
		const approval = this.approval({ command: rawCommand }, undefined, { prompts: false });
		const approvalTier = typeof approval === "string" ? approval : approval.tier;
		const router = InternalUrlRouter.instance();
		const virtualCwd = cwd && router.canHandle(cwd) ? router.normalize(cwd) : undefined;
		const commandCwd = virtualCwd ?? (cwd ? resolveShellDirectory(cwd, this.session.cwd) : this.session.cwd);
		if (cwd) ran.cwd = commandCwd;
		// Where a process for this command starts: a URL directory has none of its own.
		const hostCwd = virtualCwd === undefined ? commandCwd : this.session.cwd;
		if (virtualCwd !== undefined) {
			const cwdStat = await this.#urlFilesystem(signal, { tier: approvalTier })
				.stat(virtualCwd)
				.catch((err: unknown) => {
					if (err instanceof UrlFsError && err.code === "ENOENT") {
						throw new ToolError(`Working directory does not exist: ${virtualCwd}`);
					}
					throw new ToolError(
						`Working directory ${virtualCwd} is unavailable: ${err instanceof Error ? err.message : String(err)}`,
					);
				});
			if (cwdStat.type !== "directory") {
				throw new ToolError(`Working directory is not a directory: ${virtualCwd}`);
			}
		} else {
			let cwdStat: fs.Stats;
			try {
				cwdStat = await fs.promises.stat(commandCwd);
			} catch (err) {
				if (isEnoent(err)) {
					throw new ToolError(`Working directory does not exist: ${commandCwd}`);
				}
				throw err;
			}
			if (!cwdStat.isDirectory()) {
				throw new ToolError(`Working directory is not a directory: ${commandCwd}`);
			}
		}

		if (name !== undefined) {
			// The service is the session's shell as a process of its own: it starts from this
			// shell's exports, functions and aliases, with the host files behind its URL paths.
			const seed = await this.#sessionSeed(sessionId, hostCwd, signal);
			// Only a readiness wait can outlast a steer; without `ready` the start
			// returns once the process spawns.
			const service = await startService(
				this.session,
				{
					name,
					command,
					cwd: commandCwd,
					pty: pty ?? true,
					ready,
					notify: notifySource,
					env: { ...seed.env, ...sessionEnv },
					seed: (await shellMounts(sessionResolveContext(this.session), approvalTier)) + seed.script,
				},
				signal,
				ready === undefined ? undefined : ctx?.toolCall?.steeringSignal,
			);
			const daemon = service.daemon;
			const pid = daemon.pids[0];
			const notifyLine = service.notifyArmed ? notifyNotice : undefined;
			if (service.readyInterrupted) {
				// A queued message arrived mid-wait: return so it injects promptly.
				// The daemon keeps starting the service, inspectable via proc://.
				return {
					content: [
						{
							type: "text",
							text: `${name}: starting${pid === undefined ? "" : ` pid=${pid}`}\n[readiness wait cut short: incoming message; see proc://${name}]${notifyLine ? `\n${notifyLine}` : ""}`,
						},
					],
					details: { service: { name, state: daemon.state, ready: false, timedOut: false, pid } },
				};
			}
			const lines = [
				`${daemon.key}: ${daemon.state}${pid === undefined ? "" : ` pid=${pid}`}${daemon.readyAt === undefined ? "" : " ready"}`,
			];
			if (service.readyTimedOut) lines.push(`[not ready: timed out after ${ready?.timeout ?? 30}s]`);
			if (daemon.exitReason) lines.push(`Reason: ${daemon.exitReason}`);
			lines.push(...pendingNotices);
			if (notifyLine) lines.push(notifyLine);
			const log = await serviceLogs(this.session, name, signal);
			if (log) lines.push(log);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					service: {
						name,
						state: daemon.state,
						ready: daemon.readyAt !== undefined || daemon.state === "running",
						timedOut: service.readyTimedOut,
						pid,
					},
				},
			};
		}

		// A timeout of 0 is an explicit long-running-command contract: the user
		// must still cancel the call or job, but OMP does not impose a deadline.
		// A positive `tools.maxTimeout` caps it like any other value (#21164).
		const requestedTimeoutSec = rawTimeout ?? 300;
		const maxTimeout = cfgToolsMaxTimeout.get(this.session.settings);
		const timeoutDisabled = requestedTimeoutSec === 0 && !(maxTimeout > 0);
		const timeoutSec = timeoutDisabled
			? undefined
			: clampTimeout("bash", requestedTimeoutSec === 0 ? maxTimeout : requestedTimeoutSec, maxTimeout);
		const timeoutMs = timeoutSec === undefined ? undefined : timeoutSec * 1000;
		if (timeoutSec !== undefined && timeoutSec !== requestedTimeoutSec) {
			pendingNotices.push(formatTimeoutClampNotice(requestedTimeoutSec, timeoutSec));
		}

		if (asyncRequested) {
			if (!this.session.asyncJobManager) {
				throw new ToolError("Async job manager unavailable for this session.");
			}
			const job = this.#startManagedBashJob({
				command,
				commandCwd,
				timeoutMs,
				timeoutSec,
				requestedTimeoutSec,
				notices: pendingNotices,
				onUpdate,
				foreground: false,
				approvalTier,
				sessionId,
				sessionEnv,
				intent: this.session.getToolCallIntent?.(toolCallId),
				toolCallId,
				notify,
				toolCommands: toolCommandNameList,
				context: ctx,
			});
			return this.#buildBackgroundStartResult(job.jobId, "", timeoutSec, {
				requestedTimeoutSec,
				notices: notifyNotice ? [...pendingNotices, notifyNotice] : pendingNotices,
				trace: job.getLatestTrace(),
			});
		}

		// The client-bridge terminal provides a live terminal card in the editor;
		// when available it wins over auto-backgrounding (both are opt-in, and
		// auto-background would otherwise silently disable the terminal route).
		// A line naming a tool command stays on the embedded shell, the only one that has them.
		const clientBridge = this.session.getClientBridge?.();
		const bridgeTerminalAvailable = Boolean(
			clientBridge?.capabilities.terminal &&
			clientBridge.createTerminal &&
			!pty &&
			virtualCwd === undefined &&
			invokedCommand === undefined,
		);

		const autoBgManager = this.session.asyncJobManager;
		// At the running-job cap, fall through to direct foreground execution
		// instead of failing every bash call until a slot frees up.
		if (
			cfgBashAutoBackgroundEnabled.get(this.session.settings) &&
			!pty &&
			!bridgeTerminalAvailable &&
			autoBgManager &&
			!autoBgManager.atCapacity
		) {
			const autoBackgroundWaitMs = resolveAutoBackgroundWaitMs(
				Math.floor(cfgBashAutoBackgroundThresholdMs.get(this.session.settings)),
				timeoutMs,
			);
			const startBackgrounded = autoBackgroundWaitMs === 0;
			// A tool command about to ask the user promotes the run to the background at once.
			const approvalPrompt = Promise.withResolvers<{ kind: "approval" }>();
			const verdictHold = new VerdictHold();
			const job = this.#startManagedBashJob({
				command,
				commandCwd,
				timeoutMs,
				timeoutSec,
				requestedTimeoutSec,
				notices: pendingNotices,
				onUpdate,
				foreground: !startBackgrounded,
				approvalTier,
				sessionId,
				sessionEnv,
				intent: this.session.getToolCallIntent?.(toolCallId),
				toolCallId,
				toolCommands: toolCommandNameList,
				context: ctx,
				onApprovalPrompt: () => approvalPrompt.resolve({ kind: "approval" }),
				onAwaitingVerdict: () => verdictHold.acquire(),
			});
			if (startBackgrounded) {
				return this.#buildBackgroundStartResult(job.jobId, "", timeoutSec, {
					requestedTimeoutSec,
					notices: pendingNotices,
					trace: job.getLatestTrace(),
					toolCommands: job.toolCommands(),
				});
			}
			// The job was registered as foreground-backed: hidden from listings and
			// delivery-suppressed until backgroundJob() promotes it, so a command
			// finishing within the wait never surfaces as a background job.
			const settlement = Promise.race([job.completion, approvalPrompt.promise]);
			const steeringSignal = ctx?.toolCall?.steeringSignal;
			let waitResult = await raceJobSettlement(settlement, autoBackgroundWaitMs, signal, steeringSignal);
			// The threshold counts the run's own time: while a tool command waits on the user's verdict the
			// wait holds, and once the verdict is in a fresh window starts.
			// A queued message waits for the verdict too: backgrounding the run mid-decision is what
			// ends the turn undecided.
			while (waitResult.kind === "running" && verdictHold.held) {
				const held = await raceJobSettlement(Promise.race([settlement, verdictHold.released]), undefined, signal);
				waitResult =
					held.kind === "released"
						? await raceJobSettlement(settlement, autoBackgroundWaitMs, signal, steeringSignal)
						: held;
			}
			if (waitResult.kind === "completed") {
				autoBgManager.releaseForegroundJob(job.jobId);
				return waitResult.result;
			}
			if (waitResult.kind === "failed") {
				autoBgManager.releaseForegroundJob(job.jobId);
				throw waitResult.error;
			}
			if (waitResult.kind === "aborted") {
				autoBgManager.cancel(job.jobId);
				autoBgManager.releaseForegroundJob(job.jobId);
				throw new ToolAbortError(job.getLatestText() || "[aborted]");
			}
			job.background();
			autoBgManager.backgroundJob(job.jobId);
			// "steer": a queued user/peer message arrived mid-wait — background
			// the command (it keeps running) so the message injects promptly.
			// "approval": a tool command is asking the user; the prompt stays open while the job runs on.
			const reason =
				waitResult.kind === "steer"
					? "incoming message"
					: waitResult.kind === "approval"
						? "awaiting approval"
						: undefined;
			return this.#buildBackgroundStartResult(job.jobId, job.getLatestText(), timeoutSec, {
				requestedTimeoutSec,
				// `job.notices` also carries the notices the run added so far.
				notices: job.notices,
				reason,
				replies: job.replies,
				trace: job.getLatestTrace(),
				toolCommands: job.toolCommands(),
			});
		}

		// Fold direnv/devenv env into (command, env) ONCE for the one backend
		// that runs outside the engine: the ACP client terminal. The
		// `executeBash` branch below is intentionally excluded: it runs its own
		// preflight internally, so routing the pre-applied command there too
		// would double-apply the unset prefix. No
		// `commandPrefix` here: ACP applies the shell prefix via
		// `wrapShellLineForClientTerminal`.
		// `callerTimeoutMs` clamps the direnv load to a positive command timeout
		// (the backend's own timeout is installed only after this await), matching
		// the executeBash branch so a cold `.envrc` can't outlast a short call.
		const backendPreflight = bridgeTerminalAvailable
			? await applyDirenvPreflight(
					// The client's shell knows no internal URL.
					await hostCommandUrls(
						command,
						urlBacking(this.#urlFilesystem(signal, { tier: approvalTier })),
						this.session.settings.getShellConfig().shell,
					),
					commandCwd,
					{
						callerEnv: sessionEnv,
						signal,
						timeoutMs: cfgBashDirenvLoadTimeoutMs.get(this.session.settings),
						callerTimeoutMs: timeoutMs,
						direnvSetting: cfgBashDirenv.get(this.session.settings),
					},
				)
			: undefined;

		// Route through the client terminal when the client advertises the terminal capability.
		// Skip when pty=true (PTY needs the local terminal UI), the cwd is a URL
		// (only the embedded shell's filesystem can enter it), or the line names a tool command.
		if (bridgeTerminalAvailable && clientBridge?.createTerminal) {
			// Invariant (ACP terminal bridge): createTerminal has no signal in its
			// contract; allocation cannot be cancelled retroactively. Guard before
			// allocation. Shared timeout helper / pure AbortSignal fusion rejected:
			// we need explicit kill-before-read ordering and distinct abort vs
			// timeout result shapes. Per-route race retained for testability.
			if (signal?.aborted) {
				throw new ToolAbortError("[aborted]");
			}

			const bridgeWallTimeStart = performance.now();
			const bridgeGraphics = new TerminalSnapshotDecoder();
			const killGraceMs = 1000;
			const outputSnapshotGraceMs = 2000;
			// Cancellable timeout: a bare Bun.sleep(timeoutMs) would leave a live,
			// ref'd timer for the full command timeout after fast completions —
			// accumulating timers and delaying process shutdown in SDK/headless use.
			// `timeoutMs` is optional (#4642): without one, no timer is armed and
			// the promise simply never resolves.
			const { promise: timeoutPromise, resolve: resolveTimeout } = Promise.withResolvers<{
				kind: "timeout";
			}>();
			const timeoutTimer = timeoutMs ? setTimeout(() => resolveTimeout({ kind: "timeout" }), timeoutMs) : undefined;
			const { promise: abortedP, resolve: resolveAborted } = Promise.withResolvers<void>();
			let handle: ClientBridgeTerminalHandle | undefined;
			let killStarted = false;
			const fireKill = (): Promise<void> => {
				if (killStarted) return Promise.resolve();
				const currentHandle = handle;
				if (!currentHandle) return Promise.resolve();
				killStarted = true;
				return currentHandle.kill().catch((error: unknown) => {
					logger.warn("ACP terminal kill failed", { terminalId: currentHandle.terminalId, error });
				});
			};
			const cleanupLateCreate = (createP: Promise<ClientBridgeTerminalHandle>): void => {
				void createP
					.then(async lateHandle => {
						try {
							await lateHandle.kill();
						} catch (error) {
							logger.warn("ACP terminal kill failed", { terminalId: lateHandle.terminalId, error });
						}
						try {
							await lateHandle.release();
						} catch (error) {
							logger.warn("ACP terminal release failed", { terminalId: lateHandle.terminalId, error });
						}
					})
					.catch((error: unknown) => {
						logger.warn("ACP terminal create failed after cancellation", { error });
					});
			};
			const onAbortSignal = () => {
				resolveAborted();
				void fireKill();
			};
			signal?.addEventListener("abort", onAbortSignal, { once: true });

			try {
				// direnv-transformed command (carries any `unset -v` prefix) + direnv
				// env; falls back to the raw command when direnv is off/absent.
				const bridgeCommand = backendPreflight?.command ?? command;
				const bridgeEnv = backendPreflight?.env;
				const shellSpawn = wrapShellLineForClientTerminal(bridgeCommand, this.session.settings.getShellConfig());
				const createP = clientBridge.createTerminal({
					command: shellSpawn.command,
					args: shellSpawn.args,
					cwd: commandCwd,
					env: bridgeEnv
						? Object.entries(bridgeEnv).map(([name, value]) => ({ name, value: value as string }))
						: undefined,
					outputByteLimit: DEFAULT_MAX_BYTES,
				});
				const createRaced = await Promise.race([
					createP.then(createdHandle => ({ kind: "created" as const, handle: createdHandle })),
					timeoutPromise,
					abortedP.then(() => ({ kind: "aborted" as const })),
				]);
				if (createRaced.kind === "aborted" || signal?.aborted) {
					cleanupLateCreate(createP);
					throw new ToolAbortError("[aborted]");
				}
				if (createRaced.kind === "timeout") {
					cleanupLateCreate(createP);
					const timedOutResult: BashInteractiveResult = {
						output: "",
						exitCode: undefined,
						cancelled: false,
						timedOut: true,
						truncated: false,
						totalLines: 0,
						totalBytes: 0,
						outputLines: 0,
						outputBytes: 0,
					};
					return this.#buildCompletedResult(timedOutResult, timeoutSec, {
						command,
						cwd: commandCwd,
						requestedTimeoutSec,
						notices: pendingNotices,
						wallTimeMs: performance.now() - bridgeWallTimeStart,
						toolCallId,
						sanitizeOutput,
					});
				}

				handle = createRaced.handle;

				// Emit partial update so the editor can embed the live terminal card.
				onUpdate?.({ content: [], details: { terminalId: handle.terminalId } });

				// Exit, timeout, and abort are each subscribed once and latch the first
				// outcome. Every wait below races only a fresh per-iteration promise, so
				// a long command does not pile reactions onto promises that stay pending.
				type BridgeOutcome =
					| { kind: "exit"; status: ClientBridgeTerminalExitStatus }
					| { kind: "timeout" }
					| { kind: "aborted" }
					| { kind: "failed"; error: unknown };
				// Held on an object: TypeScript would narrow a closure-assigned `let` to `undefined`.
				const bridge: { outcome?: BridgeOutcome; wake?: () => void } = {};
				const settle = (next: BridgeOutcome): void => {
					bridge.outcome ??= next;
					bridge.wake?.();
				};
				void handle.waitForExit().then(
					status => settle({ kind: "exit", status }),
					(error: unknown) => settle({ kind: "failed", error }),
				);
				void timeoutPromise.then(settle);
				void abortedP.then(() => settle({ kind: "aborted" }));
				let exitStatus!: ClientBridgeTerminalExitStatus;
				let lastPolledOutput: ClientBridgeTerminalOutput = { output: "", truncated: false };

				// Poll until the process exits, times out, or the caller aborts.
				for (;;) {
					if (!bridge.outcome) {
						// The sleep settles within one tick even when an outcome wakes us first.
						const tick = Promise.withResolvers<void>();
						bridge.wake = tick.resolve;
						void Bun.sleep(250).then(tick.resolve);
						await tick.promise;
					}
					const outcome = bridge.outcome;

					if (outcome?.kind === "failed") throw outcome.error;

					if (outcome?.kind === "aborted" || signal?.aborted) {
						await Promise.race([fireKill(), Bun.sleep(killGraceMs)]);
						throw new ToolAbortError("[aborted]");
					}

					if (outcome?.kind === "timeout") {
						// Kill before reading final output so a slow `terminal/output`
						// RPC cannot let a timed-out command keep running past the
						// enforced timeout. The handle stays valid post-kill so the
						// buffered output is still readable.
						await Promise.race([fireKill(), Bun.sleep(killGraceMs)]);
						let current = lastPolledOutput;
						try {
							current = await Promise.race([
								handle.currentOutput(),
								Bun.sleep(outputSnapshotGraceMs).then(() => lastPolledOutput),
							]);
						} catch (error) {
							logger.warn("ACP terminal final output read failed", {
								terminalId: handle.terminalId,
								error,
							});
						}
						const decoded = await bridgeGraphics.finish(current.output);
						const timedOutText = await appendImageLinks(decoded.text, decoded.images);
						const timedOutResult: BashInteractiveResult = {
							output: timedOutText,
							exitCode: undefined,
							cancelled: false,
							timedOut: true,
							truncated: current.truncated,
							totalLines: timedOutText.length > 0 ? timedOutText.split("\n").length : 0,
							totalBytes: timedOutText.length,
							outputLines: timedOutText.length > 0 ? timedOutText.split("\n").length : 0,
							outputBytes: timedOutText.length,
							...(decoded.images.length > 0 ? { images: decoded.images } : {}),
						};
						return this.#buildCompletedResult(timedOutResult, timeoutSec, {
							command,
							cwd: commandCwd,
							requestedTimeoutSec,
							notices: pendingNotices,
							wallTimeMs: performance.now() - bridgeWallTimeStart,
							toolCallId,
							sanitizeOutput,
						});
					}

					if (outcome?.kind === "exit") {
						exitStatus = outcome.status;
						break;
					}

					// Poll tick: push current output so agent-loop transcript stays consistent.
					// Race the read against the outcomes so a stuck `terminal/output` RPC does
					// not delay cancellation or let the command outlive its deadline.
					const interrupted = Promise.withResolvers<undefined>();
					bridge.wake = () => interrupted.resolve(undefined);
					const pollOutput = await Promise.race([handle.currentOutput(), interrupted.promise]);
					if (pollOutput === undefined) {
						// An outcome landed during the poll-tick read; let the next loop
						// iteration exit via the matching branch.
						continue;
					}
					lastPolledOutput = pollOutput;
					onUpdate?.({
						content: [{ type: "text", text: bridgeGraphics.push(pollOutput.output) }],
						details: { terminalId: handle.terminalId },
					});
				}

				// Fetch final output; the terminal is released in the outer finally.
				let finalOutput = lastPolledOutput;
				try {
					finalOutput = await Promise.race([
						handle.currentOutput(),
						Bun.sleep(outputSnapshotGraceMs).then(() => lastPolledOutput),
					]);
				} catch (error) {
					logger.warn("ACP terminal final output read failed", {
						terminalId: handle.terminalId,
						error,
					});
				}

				// Map exit status: null exitCode with a signal → 128 + the signal's number (shell convention).
				// A name the OS table does not contain keeps the bare 128, so the kill never reads as success.
				const rawExitCode = exitStatus.exitCode;
				const exitCode: number | undefined =
					rawExitCode != null
						? rawExitCode
						: exitStatus.signal
							? 128 + (SIGNAL_NUMBERS.get(exitStatus.signal) ?? 0)
							: undefined;

				const decoded = await bridgeGraphics.finish(finalOutput.output);
				const outputText = await appendImageLinks(decoded.text, decoded.images);
				const outputByteLen = outputText.length;
				const outputLineCount = outputText.length > 0 ? outputText.split("\n").length : 0;

				const bridgeResult: BashResult = {
					output: outputText,
					exitCode,
					cancelled: false,
					truncated: finalOutput.truncated,
					totalLines: outputLineCount,
					totalBytes: outputByteLen,
					outputLines: outputLineCount,
					outputBytes: outputByteLen,
					...(decoded.images.length > 0 ? { images: decoded.images } : {}),
				};

				const bridgeNotices: string[] = [];
				if (finalOutput.truncated) bridgeNotices.push("[output truncated]");
				for (const notice of pendingNotices) bridgeNotices.push(notice);

				return this.#buildCompletedResult(bridgeResult, timeoutSec, {
					command,
					cwd: commandCwd,
					requestedTimeoutSec,
					notices: bridgeNotices,
					wallTimeMs: performance.now() - bridgeWallTimeStart,
					toolCallId,
					sanitizeOutput,
				});
			} finally {
				clearTimeout(timeoutTimer);
				signal?.removeEventListener("abort", onAbortSignal);
				if (handle) {
					const releaseHandle = handle;
					// Bound release like kill/output: a hung `terminal/release` RPC must not
					// keep the tool pending after the result is already decided.
					await Promise.race([
						releaseHandle.release().catch((error: unknown) => {
							logger.warn("ACP terminal release failed", { terminalId: releaseHandle.terminalId, error });
						}),
						Bun.sleep(killGraceMs),
					]);
				}
			}
		}

		const interactiveUi = canUseInteractiveBashPty(pty === true, ctx) ? ctx?.ui : undefined;
		if (pty && !interactiveUi) {
			pendingNotices.push("[pty unavailable; ran without]");
		}
		const wallTimeStart = performance.now();
		// The call is the run here: a verdict wait needs no foreground hold, only the deadline paused.
		const deadline = timeoutMs && !interactiveUi ? new ShellDeadline(timeoutMs) : undefined;
		// Each frame of the card repeats the latest preview with the replies so far; the transcript draws the new ones.
		const replies: string[] = [];
		const toolCommandRecorder = new ToolCommandRecorder();
		const access = new BashRunAccess();
		let preview = "";
		let trace: ShellTrace | undefined;
		const emitFrame = onUpdate
			? () =>
					onUpdate({
						content: [{ type: "text", text: preview }],
						details: {
							...(replies.length > 0 ? { replies: [...replies] } : {}),
							...(trace ? { trace } : {}),
							...toolCommandRecorder.details(),
							...access.access(toolCommandRecorder.list()),
						},
					})
			: undefined;
		const result: BashResult | BashInteractiveResult = interactiveUi
			? await this.#runOnTerminal(interactiveUi, {
					command,
					hostCwd,
					urlCwd: virtualCwd,
					sessionId,
					sessionEnv,
					timeoutMs,
					signal,
					mounts: await shellMounts(sessionResolveContext(this.session, { signal }), approvalTier),
					sanitizeOutput,
				})
			: // executeBash runs its OWN direnv preflight internally — pass the RAW
				// command here so the unset prefix is not applied twice.
				await executeBash(command, {
					cwd: commandCwd,
					env: sessionEnv,
					sessionKey: sessionId,
					minimize: !nativeShapingOff(this.session),
					isSessionCurrent: () => (this.session.getSessionId?.() ?? undefined) === sessionId,
					timeout: timeoutMs ?? 0,
					deadline,
					signal,
					gitGuard: cfgBashGitGuard.get(this.session.settings),
					ovnfs: ovnfsCommand(this.session.settings),
					filesystem: this.#urlFilesystem(
						signal,
						{
							tier: approvalTier,
							onReply: text => {
								replies.push(text);
								emitFrame?.();
							},
							onWrite: noticeUrlWrites(pendingNotices),
							toolCallId,
						},
						access,
					).shellFilesystem(),
					speech: sessionShellSpeech(this.session),
					// The call is the run here: a tool command's approval prompt blocks it until answered.
					commands: this.#shellCommands(toolCommandNameList, {
						toolCallId,
						signal,
						context: ctx && { ...ctx, awaitingVerdict: () => verdictWait(deadline) },
						recorder: toolCommandRecorder,
						onChange: emitFrame,
					}),
					allocateArtifact: this.session.allocateOutputArtifact,
					sanitizeOutput,
					// Stream the sink's own inline view rather than re-buffering chunks.
					onPreview: emitFrame
						? text => {
								preview = text;
								emitFrame();
							}
						: undefined,
					onTrace:
						emitFrame && cfgDisplayShellVisualization.get(this.session.settings)
							? next => {
									trace = next;
									emitFrame();
								}
							: undefined,
					onMinimizedSave: originalText =>
						saveOutputArtifact(this.session, sanitizeOutput?.(originalText) ?? originalText),
				});
		const wallTimeMs = performance.now() - wallTimeStart;
		if (result.cancelled) {
			// A cancelled result is either a timeout (the command's deadline fired)
			// or a user/system abort. Timeouts are handled by #buildCompletedResult
			// which returns a non-throwing error result with details.timedOut=true
			// so the renderer can show a warning border instead of error red.
			// Both interactive and non-interactive results carry an explicit
			// `timedOut` field from the executor/PTY layer.
			const isTimeout = result.timedOut === true;
			if (!isTimeout) {
				const out = normalizeResultOutput(result);
				// The local executor already prepends `[cancelled]`; PTY
				// output does not, so preserve one cancellation notice in either case.
				let message = out.startsWith("[cancelled]") ? out : out ? `${out}\n\n[aborted]` : "[aborted]";
				if (result.artifactError) message += `\n\n[${formatArtifactErrorNotice(result.artifactError)}]`;
				if (signal?.aborted) {
					throw new ToolAbortError(message);
				}
				throw new ToolError(message);
			}
		}
		return this.#buildCompletedResult(result, timeoutSec, {
			command,
			cwd: commandCwd,
			requestedTimeoutSec,
			notices: pendingNotices,
			wallTimeMs,
			replies,
			toolCommands: toolCommandRecorder.list(),
			toolCallId,
			sanitizeOutput,
			access,
		});
	}
}
