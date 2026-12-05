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
 * under its tool name.
 */
import { ShellDeadline } from "@oh-my-pi/pi-natives";
import { cfgToolsMaxTimeout } from "../tools/settings";
import { TOOL_TIMEOUTS } from "../tools/tool-timeouts";
import { shellJobLaunch, shellJobNotice, validateShellJobTimeout } from "../exec/shell-job-controller";
import type { ToolSecretBoundary } from "../tools/context";
import { ToolError } from "../tools/tool-errors";
import { bashInterception } from "../tools/bash-interceptor";
import { extractLeadingCdTarget } from "../tools/shell-tokenize";
import { isRecord } from "@oh-my-pi/pi-utils";
import { recordEvalChange } from "./touch-log";
import { executeBash, sessionShellEnv } from "../exec/bash-executor";
import { createToolCommandHandler, toolCommandNames } from "../exec/tool-command-host";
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

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function resolveEvalShellCommands(
	args: Record<string, unknown>,
	command: string,
	secrets: ToolSecretBoundary | undefined,
): { execCommand: string; safeCommand: string } {
	const restore = (text: string): string =>
		secrets ? String(secrets.prepareArguments({ command: text }, "bash").command) : text;
	const sanitize = (text: string): string => secrets?.sanitizeText(text) ?? text;

	const { templateStrings, templateValues } = args;
	if (Array.isArray(templateStrings) && Array.isArray(templateValues)) {
		const validStrings =
			templateStrings.length === templateValues.length + 1 &&
			templateStrings.every(part => typeof part === "string");
		const validValues = templateValues.every(
			val => typeof val === "string" || (Array.isArray(val) && val.every(item => typeof item === "string")),
		);
		if (validStrings && validValues) {
			let execCommand = restore(templateStrings[0] as string);
			let safeCommand = sanitize(templateStrings[0] as string);
			for (let index = 0; index < templateValues.length; index++) {
				const rawVal = templateValues[index] as string | string[];
				const items = Array.isArray(rawVal) ? rawVal : [rawVal];
				const restoredWords: string[] = [];
				const safeWords: string[] = [];
				for (const item of items) {
					const restored = restore(item);
					restoredWords.push(shellQuote(restored));
					safeWords.push(shellQuote(sanitize(restored)));
				}
				const tail = templateStrings[index + 1] as string;
				execCommand += restoredWords.join(" ") + restore(tail);
				safeCommand += safeWords.join(" ") + sanitize(tail);
			}
			return { execCommand, safeCommand };
		}
	}
	const execCommand = restore(command);
	return { execCommand, safeCommand: sanitize(execCommand) };
}

/**
 * Run an `sh` command for an eval cell.
 *
 * Throws on malformed arguments, when the run is cancelled (cell abort), or when
 * the shell reports no exit status. A non-zero exit or timeout is a result, not a throw.
 */
export async function runEvalShell(args: unknown, options: EvalShellBridgeOptions): Promise<EvalShellResult> {
	if (!isRecord(args) || typeof args.command !== "string") throw new ToolError("sh() expects a command string");
	const { command, timeout } = args;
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
	const secrets = toolContext?.toolSecrets;
	const { execCommand, safeCommand } = resolveEvalShellCommands(args, command, secrets);
	// Same redirect-to-dedicated-tool guidance the bash tool gives; surfaces as a ShellError.
	const interception = bashInterception(
		session.settings,
		execCommand,
		extractLeadingCdTarget(execCommand)?.rest ?? execCommand,
		undefined,
		toolContext?.toolNames ?? [],
		new Set(names),
	);
	if (interception) {
		const safeInterception = secrets?.sanitizeText(interception) ?? interception;
		options.emitStatus?.({ op: "run", cmd: safeCommand, code: 1, output: safeInterception, hasError: true });
		return { output: interception, exitCode: 1 };
	}
	const commands =
		names.length === 0
			? undefined
			: {
					names,
					handler: createToolCommandHandler({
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
				};
	const requested = timeout ?? (session.strictJobScope ? TOOL_TIMEOUTS.bash.default : 0);
	const seconds = maxTimeout > 0 ? Math.min(requested || maxTimeout, maxTimeout) : requested;
	const deadline = seconds > 0 ? new ShellDeadline(seconds * 1000) : undefined;
	const result = await executeBash(execCommand, {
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
	});
	if (truncated) chunks.push(`\n[output truncated: sh() keeps the first ${MAX_OUTPUT_CHARS} characters]\n`);
	const promoted = result.backgroundJobs?.length
		? shellJobNotice(result.backgroundJobs, session.backgroundLifecycle === "interactive")
		: undefined;
	if (promoted) chunks.push("\n\n", promoted);
	const output = chunks.join("");
	const safeStatusOutput = secrets?.sanitizeText(output) ?? output;
	const preview = safeStatusOutput.slice(0, 500);
	if (result.timedOut) {
		options.emitStatus?.({
			op: "run",
			cmd: safeCommand,
			output: preview,
			hasError: true,
			error: "timed out",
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
		cmd: safeCommand,
		code: result.exitCode,
		output: preview,
		...(promoted && { shellJobNotice: promoted }),
	});
	return { output, exitCode: result.exitCode };
}
