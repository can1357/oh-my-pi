/**
 * CLI argument parsing and validation
 */
import * as path from "node:path";
import { $env, APP_NAME } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import type { MotionMode } from "../config/motion-presets";
import type { ServiceTierOpenAISettingValue } from "../config/service-tier";
import type { ApprovalMode } from "../tools/approval";
import { CLI_THINKING_LEVELS } from "../thinking/cli-levels";
import { parseCliThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { BUILTIN_TOOL_NAMES, normalizeToolNames } from "../tools/builtin-names";
import {
	BOOLEAN_FLAGS,
	EXTENSION_SHADOWABLE_STRING_FLAGS,
	OPTIONAL_FLAGS,
	optionalFlagTakes,
	type ParseDeps,
	PROFILE_BOOTSTRAP_BOUNDARY_ARG,
	STRING_SETTERS,
	type TableFlagFields,
} from "./flag-tables";
import { CliUsageError } from "./usage-error";

export type Mode = "text" | "json" | "rpc" | "acp" | "rpc-ui";

export interface Args extends TableFlagFields {
	profile?: string;
	alias?: string;
	/** Objective for a fresh interactive goal session. */
	goal?: string;
	maxTime?: number;
	warnCost?: number;
	maxCost?: number;
	thinking?: ConfiguredThinkingLevel;
	serviceTier?: ServiceTierOpenAISettingValue;
	resume?: string | true;
	/** `--restore`: resume the session {@link resume} names, then go on with what its last process left unfinished. */
	restore?: boolean;
	mode?: Mode;
	/**
	 * `--session-id`: resume the stored session that holds this id (a UUID, lowercased), or start
	 * a new session under it instead of a minted one. Refused beside any other session selector
	 * and beside `--goal`.
	 */
	sessionId?: string;
	/** Collab link to join at startup (set by the `join` subcommand; no CLI flag). */
	join?: string;
	models?: string[];
	tools?: string[];
	skills?: string[];
	/** `--spinner-interval <ms>`: ephemeral `tui.spinnerInterval` override for every spinner (0 = static). */
	spinnerInterval?: number;
	/** `--max-fps <n>`: ephemeral `tui.maxFps` override — the ceiling on how often the TUI repaints. */
	maxFps?: number;
	/** `--motion <full|reduced|none>`: ephemeral `tui.motion` override — one switch over every animation. */
	motion?: MotionMode;
	approvalMode?: ApprovalMode;
	messages: string[];
	fileArgs: string[];
	/** Extension-registered flags this parse recognized — name to value. */
	unknownFlags: Map<string, boolean | string>;
	/**
	 * Flag-shaped tokens matching no built-in or extension flag. The startup parse runs before
	 * extensions load, so the extension-aware reparse decides; whatever remains is a typo and
	 * {@link reportUnrecognizedFlags} fails the launch instead of treating it as a prompt (issue #2459).
	 */
	unrecognizedFlags: string[];
	/**
	 * Usage errors for built-in enum flags given an out-of-set value. Recorded rather than thrown:
	 * a same-named extension flag may shadow the built-in, which only the extension-aware reparse
	 * knows. {@link reportInvalidFlagValues} reports what remains after it.
	 */
	invalidFlagValues: string[];
}

/** Plural suffix for `count` items. */
const plural = (count: number): string => (count === 1 ? "" : "s");

/**
 * Reject a `--goal` launch whose mode or session shape cannot host a fresh interactive goal. Judged
 * on the startup parse, before resume/fork/import resolution leaves side effects behind.
 */
export function validateGoalLaunch(args: Args, interactive: boolean): void {
	if (args.goal === undefined) return;
	if (!interactive) {
		throw new CliUsageError("--goal requires an interactive terminal (not --print or --mode).");
	}
	if (args.continue || args.resume || args.fork || args.fromClaude || args.fromCodex) {
		throw new CliUsageError("--goal requires a fresh session (no resume, continue, fork, or import).");
	}
}

/**
 * Reject a `--restore` launch that cannot go on with an interrupted session: it needs the
 * interactive TUI and exactly the session it names. Judged on the startup parse.
 */
export function validateRestoreLaunch(args: Args, interactive: boolean): void {
	if (!args.restore) return;
	if (!interactive) {
		throw new CliUsageError("--restore requires an interactive terminal (not --print or --mode).");
	}
	if (args.continue || args.fork || args.fromClaude || args.fromCodex || args.noSession || args.goal !== undefined) {
		throw new CliUsageError(
			"--restore resumes one existing session (no continue, fork, import, goal, or --no-session).",
		);
	}
}

/**
 * Reject a `--session-id` launch that also names another session selector:
 * `--session-id` selects its session itself (the one holding the id, or a new
 * one under it), and every other selector opens, forks, imports or drops one.
 * ACP mode is refused too: it starts a session for each client request, so
 * the id would name none of them. `--goal` is refused because the id can name
 * a stored session, and a goal needs a fresh one ({@link validateGoalLaunch}).
 * Judged on the startup parse, before session resolution. `-r` and `--session`
 * are spellings of `--resume`, and `-c` of `--continue`.
 */
export function validateSessionIdLaunch(args: Args): void {
	if (args.sessionId === undefined) return;
	const selectors: ReadonlyArray<readonly [boolean, string]> = [
		[args.restore === true, "--restore"],
		[args.resume !== undefined, "--resume"],
		[args.continue === true, "--continue"],
		[args.fork !== undefined, "--fork"],
		[args.noSession === true, "--no-session"],
		[args.fromClaude === true, "--from-claude"],
		[args.fromCodex === true, "--from-codex"],
		[args.mode === "acp", "--mode acp"],
		[args.goal !== undefined, "--goal"],
	];
	const other = selectors.find(([given]) => given)?.[1];
	if (other === undefined) return;
	throw new CliUsageError(
		`--session-id cannot be combined with ${other}: --session-id selects the session itself, resuming or starting it under that id.`,
	);
}

/** Reject a `--restore` launch carrying a prompt. Runs on the extension-aware reparse, where positionals are settled. */
export function validateRestorePrompt(args: Args): void {
	if (args.restore && (args.messages.length > 0 || args.fileArgs.length > 0)) {
		throw new CliUsageError("--restore takes no prompt: the session goes on with its interrupted turn.");
	}
}

/**
 * Reject startup inputs conflicting with an interactive goal session. Runs on the extension-aware
 * reparse: an extension flag's value can look like a positional prompt to the startup parse.
 */
export function validateGoalStartup(
	args: Args,
	goalEnabled: boolean,
	pipedInput?: string,
	planStartsOnStartup = false,
): void {
	if (args.goal === undefined) return;
	if (args.messages.length > 0 || args.fileArgs.length > 0 || pipedInput !== undefined) {
		throw new CliUsageError("--goal cannot be combined with a positional message, @file, or stdin prompt.");
	}
	if (args.planYolo || args.noTools) {
		throw new CliUsageError("--goal cannot be combined with --plan-yolo or --no-tools.");
	}
	if (planStartsOnStartup) {
		throw new CliUsageError("--goal cannot be combined with plan.defaultOnStartup; disable startup plan mode first.");
	}
	if (!goalEnabled) {
		throw new CliUsageError("--goal requires goal.enabled to be enabled.");
	}
}

const PARSE_DEPS: ParseDeps = {
	parseThinking: parseCliThinkingLevel,
	normalizeToolNames,
	thinkingEfforts: CLI_THINKING_LEVELS,
};

/** String flags rejecting a missing or flag-looking value, with their error. */
const REQUIRED_VALUE_ERRORS: Readonly<Record<string, string>> = {
	"--goal": "--goal requires an objective.",
	"--preset": "--preset requires a preset name.",
};

const WINDOWS_PATH_VALUE_FLAGS: Readonly<Record<string, true>> = {
	"--extension": true,
	"-e": true,
	"--hook": true,
	"--trusted-extension": true,
};
const WINDOWS_PATH_START_RE =
	/^(?:[A-Za-z]:[\\/]|\\\\[?]\\(?:[A-Za-z]:[\\/]|UNC[\\/])|\\\\[^\\/]+[\\/][^\\/]+[\\/]|\/\/[?]\/(?:[A-Za-z]:\/|UNC\/)|\/\/[^/]+\/[^/]+\/)/;
const WINDOWS_MODULE_PATH_SUFFIX_RE = /\.(?:[cm]?[jt]sx?)$/i;

/**
 * Index of the last argv token of the path value starting at `start`: an unquoted Windows module
 * path with spaces arrives split across tokens, rejoined until it ends in a module suffix.
 */
function pathValueEnd(flag: string, args: string[], start: number): number {
	let candidate = args[start];
	if (
		!Object.hasOwn(WINDOWS_PATH_VALUE_FLAGS, flag) ||
		!WINDOWS_PATH_START_RE.test(candidate) ||
		WINDOWS_MODULE_PATH_SUFFIX_RE.test(candidate)
	) {
		return start;
	}
	for (let index = start + 1; index < args.length; index++) {
		const next = args[index];
		if (next === PROFILE_BOOTSTRAP_BOUNDARY_ARG || next.startsWith("-")) break;
		candidate += ` ${next}`;
		if (WINDOWS_MODULE_PATH_SUFFIX_RE.test(candidate)) return index;
	}
	return start;
}

export function parseArgs(inputArgs: string[], extensionFlags?: Map<string, { type: "boolean" | "string" }>): Args {
	// `--option=value` splices into the array and callers reparse the same argv: work on a copy.
	const args = [...inputArgs];
	const result: Args = {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		unrecognizedFlags: [],
		invalidFlagValues: [],
		sessionDir: $env.PI_CODING_AGENT_SESSION_DIR || undefined,
	};

	// `--` ends option parsing (POSIX end-of-options); everything after it is a literal message.
	let sawSeparator = false;
	let trustedFlagCount = 0;
	for (let i = 0; i < args.length; i++) {
		let arg = args[i];
		if (sawSeparator) {
			result.messages.push(arg);
			continue;
		}
		if (arg === PROFILE_BOOTSTRAP_BOUNDARY_ARG) continue;
		const flagIndex = i;

		// `--flag=value`: splice the value in as the next token; a non-consuming flag leaves it for
		// the post-branch guard to drop, so it never becomes a message.
		let inlineValue = false;
		if (arg.startsWith("--") && arg.includes("=")) {
			const eqIdx = arg.indexOf("=");
			args.splice(i + 1, 0, arg.slice(eqIdx + 1));
			arg = arg.slice(0, eqIdx);
			inlineValue = true;
		}
		const next = i + 1 < args.length ? args[i + 1] : undefined;
		const hasValue = next !== undefined && next !== PROFILE_BOOTSTRAP_BOUNDARY_ARG;
		const valueLike = hasValue && (inlineValue || !next.startsWith("-"));

		// Extension-registered flags shadow same-named built-ins: a value-taking built-in branch would
		// eat the user's message. `--preset` is reserved: it applies before extensions load.
		const extFlag = arg.startsWith("--") && arg !== "--preset" ? extensionFlags?.get(arg.slice(2)) : undefined;
		if (extFlag) {
			// A standalone `--` stays the end-of-options marker; `--flag=--` passes a literal "--".
			if (extFlag.type === "boolean") {
				result.unknownFlags.set(arg.slice(2), true);
			} else if (next !== undefined && (inlineValue || !next.startsWith("-"))) {
				result.unknownFlags.set(arg.slice(2), args[++i]);
			}
		} else if (Object.hasOwn(STRING_SETTERS, arg)) {
			const required = Object.hasOwn(REQUIRED_VALUE_ERRORS, arg);
			if (arg === "--trusted-extension") trustedFlagCount++;
			// Built-ins consume even a flag-looking value (`--system-prompt --profile` ⇒ the prompt is
			// "--profile"); shadowable ones (`--plan`) mirror extension string-flag consumption.
			if (required || EXTENSION_SHADOWABLE_STRING_FLAGS.has(arg) ? valueLike : hasValue) {
				const end = pathValueEnd(arg, args, i + 1);
				STRING_SETTERS[arg](result, args.slice(i + 1, end + 1).join(" "), arg, PARSE_DEPS);
				i = end;
			} else if (required) {
				result.invalidFlagValues.push(REQUIRED_VALUE_ERRORS[arg]);
				// The flag-looking token is still its (rejected) value: `--preset --profile work` must
				// not activate a profile.
				if (hasValue) i++;
			} else if (arg === "--session-id") {
				// Dropping the flag would start a session under a minted id the launcher never recorded.
				throw new CliUsageError("--session-id requires a UUID.");
			}
		} else if (Object.hasOwn(OPTIONAL_FLAGS, arg)) {
			const config = OPTIONAL_FLAGS[arg];
			config.set(result, optionalFlagTakes(config, next) ? args[++i] : undefined);
		} else if (Object.hasOwn(BOOLEAN_FLAGS, arg)) {
			result[BOOLEAN_FLAGS[arg]] = true;
		} else if ((arg === "--profile" || arg === "--alias") && next !== undefined) {
			// Normally stripped by `extractProfileFlags`; kept for direct parseArgs callers.
			result[arg === "--profile" ? "profile" : "alias"] = args[++i];
		} else if (arg.startsWith("@")) {
			const filePath = arg.slice(1);
			const quote = filePath[0];
			const quoted = filePath.length > 1 && (quote === '"' || quote === "'") && filePath.endsWith(quote);
			result.fileArgs.push(quoted ? filePath.slice(1, -1) : filePath);
		} else if (!arg.startsWith("-") || arg === "-") {
			// Plain positional or lone `-` (stdin marker).
			result.messages.push(arg);
		} else if (arg === "--") {
			sawSeparator = true;
		} else {
			// Unrecognized at this parse; the extension-aware reparse decides (issue #2459).
			result.unrecognizedFlags.push(arg);
		}
		// Drop an unconsumed inline value so it does not become a positional message.
		if (inlineValue && i === flagIndex) args.splice(flagIndex + 1, 1);
	}

	const extensionCount = (result.extensions?.length ?? 0) + (result.hooks?.length ?? 0);
	const trustedFlagSwallowed = [...(result.extensions ?? []), ...(result.hooks ?? [])].some(
		value => value === "--trusted-extension" || value.startsWith("--trusted-extension="),
	);
	if ((result.trustedExtensions?.length ?? 0) !== trustedFlagCount || trustedFlagSwallowed) {
		throw new CliUsageError("--trusted-extension requires a non-empty, non-flag value");
	}
	if (trustedFlagCount > 0 && extensionCount > 0) {
		throw new CliUsageError("--trusted-extension cannot be combined with --extension, -e, or --hook");
	}
	for (const trustedPath of result.trustedExtensions ?? []) {
		if (trustedPath.length === 0) {
			throw new CliUsageError("--trusted-extension requires a non-empty, non-flag value");
		}
		if (!path.isAbsolute(trustedPath)) {
			throw new CliUsageError(`--trusted-extension requires an absolute path: ${trustedPath}`);
		}
	}
	// A --no-tools session loads no extensions; an explicit one would be silently ignored.
	if (result.noTools && (extensionCount > 0 || trustedFlagCount > 0)) {
		throw new CliUsageError("--no-tools cannot be combined with --extension, -e, --hook, or --trusted-extension");
	}
	if (result.systemPrompt !== undefined && result.systemPromptTemplate !== undefined) {
		throw new CliUsageError("--system-prompt and --system-prompt-template cannot be combined");
	}
	return result;
}

/**
 * Reject requested tool names absent from the fully discovered (already `--tools`-narrowed) session
 * registry. A missing built-in is reported as unavailable in this session, never as unknown.
 */
export function validateToolNames(requested: readonly string[] | undefined, known: readonly string[]): void {
	if (!requested) return;
	const knownNames = new Set(known);
	const missing = requested.filter(name => !knownNames.has(name));
	if (missing.length === 0) return;
	const builtinNames = new Set<string>(BUILTIN_TOOL_NAMES);
	const unavailable = missing.filter(name => builtinNames.has(name));
	const unknown = missing.filter(name => !builtinNames.has(name));
	const lines: string[] = [];
	if (unknown.length > 0) {
		lines.push(`Unknown tool${plural(unknown.length)} in --tools: ${unknown.join(", ")}.`);
		const otherRegistered = known.filter(name => !builtinNames.has(name));
		lines.push(
			`Built-in tools: ${BUILTIN_TOOL_NAMES.join(", ")}.` +
				(otherRegistered.length > 0 ? ` Other registered tools: ${otherRegistered.join(", ")}.` : ""),
		);
	}
	if (unavailable.length > 0) {
		lines.push(`Built-in tool${plural(unavailable.length)} unavailable in this session: ${unavailable.join(", ")}.`);
	}
	throw new CliUsageError(lines.join("\n"));
}

type Write = (text: string) => void;
const writeStderr: Write = text => {
	process.stderr.write(text);
};

function writeUsageError(write: Write, message: string): void {
	write(`${chalk.red(`Error: ${message}`)}\n`);
	write(`Run \`${APP_NAME} --help\` for available flags.\n`);
}

/** Write an error listing the unrecognized flags; `true` when there were any (caller exits non-zero). */
export function reportUnrecognizedFlags(args: Pick<Args, "unrecognizedFlags">, write: Write = writeStderr): boolean {
	const flags = args.unrecognizedFlags;
	if (flags.length === 0) return false;
	writeUsageError(write, `unknown flag${plural(flags.length)}: ${flags.join(", ")}`);
	return true;
}

/** Write one error per rejected built-in flag value; `true` when there were any. Run on the extension-aware parse. */
export function reportInvalidFlagValues(args: Pick<Args, "invalidFlagValues">, write: Write = writeStderr): boolean {
	for (const message of args.invalidFlagValues) write(`${chalk.red(`Error: ${message}`)}\n`);
	return args.invalidFlagValues.length > 0;
}

/** Emit a clean CLI usage error without an internal stack trace. */
export function reportCliUsageError(error: unknown, write: Write = writeStderr): boolean {
	if (!(error instanceof CliUsageError)) return false;
	writeUsageError(write, error.message);
	return true;
}
