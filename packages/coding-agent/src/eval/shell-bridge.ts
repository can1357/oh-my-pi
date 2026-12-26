/**
 * Host-side handler for the eval `sh` helper.
 *
 * Runs one command on the embedded bash engine ({@link executeBash}) directly
 * instead of through the `bash` tool, so a cell blocks until the command
 * exits. The root is never auto-backgrounded or minimized. Shell jobs it leaves
 * running are published separately, without changing its exit status. Commands share
 * one persistent shell per agent session (separate from the `bash` tool's):
 * variables and functions carry over, but each command starts in the session cwd.
 * The session's tool commands run in it too, each reported as a status event
 * under its tool name, and so does `o2ctl` while the session serves it.
 */
import { ShellDeadline, type ShellCommandRequest } from "@oh-my-pi/pi-natives";
import { cfgToolsMaxTimeout } from "../tools/settings";
import { TOOL_TIMEOUTS } from "../tools/tool-timeouts";
import { shellJobLaunch, shellJobNotice, validateShellJobTimeout } from "../exec/shell-job-controller";
import { ToolError } from "../tools/tool-errors";
import { bashInterception } from "../tools/bash-interceptor";
import { extractLeadingCdTarget } from "../tools/shell-tokenize";
import { isRecord } from "@oh-my-pi/pi-utils";
import { quotePosixArgv } from "../utils/shell-quote";
import { recordEvalChange } from "./touch-log";
import { executeBash, sessionShellEnv } from "../exec/bash-executor";
import { backgroundJobToolContext, createToolCommandHandler, toolCommandNames } from "../exec/tool-command-host";
import { shellCommandsWithO2ctl } from "../o2ctl";
import { cfgBashGitGuard } from "../exec/settings";
import { sessionResolveContext } from "../internal-urls/context";
import { InternalUrlFilesystem } from "../internal-urls/url-filesystem";
import { ovnfsCommand } from "../task/settings";
import type { ToolSession } from "../tools";
import { owningSessionId } from "../tools/session-id";
import { sessionShellSpeech } from "../tts/shell-speech";
import type { JsStatusEvent } from "./js/shared/types";
import type { FileChange } from "../tools/file-changes";

/** Synthetic bridge name reserved for the `sh` helper across both runtimes. */
export const EVAL_SHELL_BRIDGE_NAME = "__shell__";

/** Output characters kept per command, so a runaway command cannot exhaust host or kernel memory. */
const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;

export interface EvalShellBridgeOptions {
	session: ToolSession;
	signal?: AbortSignal;
	/** Enclosing eval call, for the tool commands the command runs. */
	parentToolCallId?: string;
	emitStatus?: (event: JsStatusEvent) => void;
	/** Each file the command changed, for the eval card; the session's journal records it either way. */
	onFileChange?: (change: FileChange) => void;
}

/** A finished `sh` command; the kernel helper raises `ShellError` unless `exitCode` is 0. */
export interface EvalShellResult {
	/** Combined stdout and stderr, ANSI-stripped. */
	output: string;
	/** Undefined when the command hit its `timeout`. */
	exitCode?: number;
	timedOut?: boolean;
}

/** The command line an `sh` call runs, and the text `bashInterception` checks. */
interface EvalShellCommand {
	command: string;
	/** Literal arguments for the interceptor. */
	argv?: string[];
}

/**
 * The command line an `sh` call runs. A `command` string goes to the shell as written; an `argv`
 * list runs its first element with the rest as literal arguments, every element single-quoted so
 * the shell expands, substitutes, and splits none of them, and reads no keyword such as `time`.
 * `bashInterception` checks one argv candidate with literal boundaries, so `sh(["sed", "-i", …])`
 * matches the same rules as the string form `sed -i …`.
 */
function evalShellCommand(args: Record<string, unknown>): EvalShellCommand {
	if (typeof args.command === "string") return { command: args.command };
	const { argv } = args;
	if (!Array.isArray(argv)) throw new ToolError("sh() expects a command string or an argv list");
	if (argv.length === 0) throw new ToolError("sh() argv list must name a program");
	const words: string[] = [];
	for (const word of argv) {
		if (typeof word !== "string") throw new ToolError("sh() argv list must contain only strings");
		if (word.includes("\0")) throw new ToolError("sh() argv elements cannot contain NUL characters");
		words.push(word);
	}
	if (words[0] === "") throw new ToolError("sh() argv list must name a program");
	return { command: quotePosixArgv(words), argv: words };
}

/**
 * Run an `sh` command for an eval cell.
 *
 * Throws on malformed arguments, when the run is cancelled (cell abort), or when
 * the shell reports no exit status. A non-zero exit or timeout is a result, not a throw.
 */
export async function runEvalShell(args: unknown, options: EvalShellBridgeOptions): Promise<EvalShellResult> {
	if (!isRecord(args)) throw new ToolError("sh() expects a command string or an argv list");
	const { command, argv } = evalShellCommand(args);
	const { timeout } = args;
	if (timeout !== undefined && (typeof timeout !== "number" || !(timeout >= 0))) {
		throw new ToolError("sh() timeout must be a non-negative number of seconds");
	}
	const { session, signal } = options;
	const maxTimeout = cfgToolsMaxTimeout.get(session.settings);
	validateShellJobTimeout(session, timeout, maxTimeout);
	const toolCallId = `sh-${crypto.randomUUID()}`;
	const sessionId = session.getSessionId?.() ?? undefined;
	const chunks: string[] = [];
	let length = 0;
	let truncated = false;
	const names = toolCommandNames(session);
	const toolContext = session.getToolContext?.();
	// Same redirect-to-dedicated-tool guidance the bash tool gives; surfaces as a ShellError.
	const interception = bashInterception(
		session.settings,
		command,
		argv ? command : (extractLeadingCdTarget(command)?.rest ?? command),
		undefined,
		toolContext?.toolNames ?? [],
		new Set(names),
		argv,
	);
	if (interception) {
		options.emitStatus?.({ op: "run", cmd: command, code: 1, output: interception, hasError: true });
		return { output: interception, exitCode: 1 };
	}
	const live = shellCommandsWithO2ctl(
		session,
		names,
		createToolCommandHandler({
			session,
			toolCallId,
			signal,
			context: toolContext && { ...toolContext, parentToolCallId: options.parentToolCallId },
			onDispatch: dispatch => {
				options.emitStatus?.({
					op: dispatch.tool,
					mode: dispatch.mode,
					code: dispatch.exitCode,
					...(dispatch.exitCode === 0 ? {} : { hasError: true }),
				});
			},
		}),
		signal,
	);
	// A background job the command leaves keeps its tool commands once `sh()` returned; they never prompt.
	const job = shellCommandsWithO2ctl(
		session,
		names,
		createToolCommandHandler({
			session,
			toolCallId: `${toolCallId}:job`,
			signal,
			context: backgroundJobToolContext(session, toolContext, options.parentToolCallId),
		}),
		signal,
	);
	let returned = false;
	const commands = live &&
		job && { names: live.names, handler: (request: ShellCommandRequest) => (returned ? job : live).handler(request) };
	const requested = timeout ?? (session.strictJobScope ? TOOL_TIMEOUTS.bash.default : 0);
	const seconds = maxTimeout > 0 ? Math.min(requested || maxTimeout, maxTimeout) : requested;
	const deadline = seconds > 0 ? new ShellDeadline(seconds * 1000) : undefined;
	const result = await executeBash(command, {
		cwd: session.cwd,
		env: {
			...sessionShellEnv({ id: owningSessionId(session), file: session.getSessionFile() }),
			PI_TOOL_CALL_ID: options.parentToolCallId ?? "",
		},
		timeout: seconds * 1000,
		deadline,
		backgroundJobs: shellJobLaunch(session, {
			toolCallId: options.parentToolCallId ?? toolCallId,
			sessionId,
			cwd: session.cwd,
			seconds: timeout,
			maxTimeout,
			deadline,
			sanitize: toolContext?.toolSecrets?.sanitizeText,
		}),
		signal,
		sessionKey: `eval:${sessionId ?? ""}`,
		isSessionCurrent: () => (session.getSessionId?.() ?? undefined) === sessionId,
		minimize: false,
		gitGuard: cfgBashGitGuard.get(session.settings),
		ovnfs: ovnfsCommand(session.settings),
		// Builtins read internal URLs (`cat local://x`, `local://3.log`) like the bash tool's; read tier,
		// and without reply/write sinks handler-written URLs refuse writes.
		filesystem: new InternalUrlFilesystem({
			context: sessionResolveContext(session, { signal }),
			tier: "read",
			onFileChange:
				session.recordFileChange || options.onFileChange
					? change => recordEvalChange(change, session, options.onFileChange)
					: undefined,
		}).shellFilesystem(),
		speech: sessionShellSpeech(session),
		commands,
		// The sink's inline window is a bounded preview; collect the whole stream instead.
		chunkThrottleMs: 0,
		onChunk: chunk => {
			if (truncated) return;
			const room = MAX_OUTPUT_CHARS - length;
			if (chunk.length > room) {
				chunks.push(chunk.slice(0, room));
				truncated = true;
				return;
			}
			chunks.push(chunk);
			length += chunk.length;
		},
	}).finally(() => {
		returned = true;
	});
	if (truncated) chunks.push(`\n[output truncated: sh() keeps the first ${MAX_OUTPUT_CHARS} characters]\n`);
	const jobs = result.backgroundJobs;
	const promoted = jobs?.length ? shellJobNotice(jobs, session.backgroundLifecycle === "interactive") : undefined;
	const jobStatus = jobs?.length && options.emitStatus ? { backgroundJobIds: jobs.map(job => job.id) } : undefined;
	if (promoted) chunks.push("\n\n", promoted);
	const output = chunks.join("");
	if (result.timedOut) {
		options.emitStatus?.({
			op: "run",
			cmd: command,
			output: output.slice(0, 500),
			hasError: true,
			error: "timed out",
			...jobStatus,
		});
		return { output, timedOut: true };
	}
	if (result.cancelled) {
		signal?.throwIfAborted();
		throw new ToolError("sh() command was cancelled");
	}
	if (result.exitCode === undefined) throw new ToolError("sh() command failed: missing exit status");
	options.emitStatus?.({
		op: "run",
		cmd: command,
		code: result.exitCode,
		output: output.slice(0, 500),
		...(promoted && { shellJobNotice: promoted }),
		...jobStatus,
	});
	return { output, exitCode: result.exitCode };
}
