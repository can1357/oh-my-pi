/**
 * Host-side handler for the eval `sh` helper.
 *
 * Runs one command on the embedded bash engine ({@link executeBash}) directly
 * instead of through the `bash` tool, so a cell blocks until the command
 * exits: no auto-backgrounding, async jobs, output minimizing, or model-facing
 * notices. The cell's deadline and abort signal bound the run. Commands share
 * one persistent shell per agent session (separate from the `bash` tool's):
 * variables and functions carry over, but each command starts in the session cwd.
 * The session's tool commands run in it too, each reported as a status event
 * under its tool name.
 */
import { ToolError } from "../tools/tool-errors";
import { cfgJudgmentAttemptTimeoutMs } from "../config/model-settings";
import {
	buildBashRestrictionPaths,
	createAiPermissionJudge,
	executeTimeApprovalSettings,
	formatDenyMessage,
	PermissionNudgeError,
	type PermissionPromptOutcome,
	type PermissionRequest,
	permissionService,
	preparePermissionPrompt,
	requestPermissionPrompt,
	resolvePermissionPromptOutcome,
	truncateForPrompt,
} from "../permissions";
import { cfgToolsApprovalMode } from "../tools/settings";
import { withBridgeTimeoutPause } from "./bridge-timeout";
import { isRecord, untilAborted } from "@oh-my-pi/pi-utils";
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
	/** Bridge call identifier for approval tracking and tool-command dispatch. */
	toolCallId?: string;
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
	const bashSessionId = session.getSessionId?.() ?? undefined;
	const chunks: string[] = [];
	let length = 0;
	let truncated = false;
	const names = toolCommandNames(session);
	const toolContext = session.getToolContext?.();
	const realSessionId = (toolContext?.sessionManager?.getSessionId?.() ?? bashSessionId) || undefined;
	const permissionSessionId = realSessionId ?? "__eval_shell__";
	const approvalOptions = executeTimeApprovalSettings(toolContext, session.settings);
	const effectiveSettings = approvalOptions.settings;
	const sanitizeText = toolContext?.toolSecrets?.sanitizeText;
	const redactedCommand = sanitizeText ? sanitizeText(command) : command;
	const privateApproval = redactedCommand !== command;
	const toolCallId = options.toolCallId ?? `sh-${crypto.randomUUID()}`;
	// Evaluate bash policy via PermissionService (catches bashInterceptor, bash.patterns deny, restricted folders, and custom Rego deny/nudge).
	const judge = session.getJudge
		? createAiPermissionJudge(
				() => session.getJudge?.("tool-interceptor", effectiveSettings),
				"bash",
				{ command: redactedCommand },
				{
					timeoutMs: effectiveSettings ? cfgJudgmentAttemptTimeoutMs.get(effectiveSettings) : undefined,
					warnScope: effectiveSettings,
					...(sanitizeText ? { sanitizeText } : {}),
				},
			)
		: undefined;
	const request: PermissionRequest = {
		session_id: permissionSessionId,
		channel: "prelude",
		subject: {
			kind: "bash",
			name: "bash",
			tier: "exec",
			command,
			shell: (effectiveSettings ?? session.settings).getShellConfig().shell,
			tool_commands: names,
		},
		args: { command },
		targets: [],
		restriction_paths: buildBashRestrictionPaths(session.cwd, command),
		available_tools: toolContext?.toolNames ?? [],
		provider_safety_checks: [],
		has_ui: Boolean(toolContext?.ui) && toolContext?.hasUI !== false,
		auto_approve: toolContext?.autoApprove === true,
		acp_bypass: false,
		...(privateApproval
			? {
					private_approval: true,
					project_args: { command: redactedCommand },
					project_command: redactedCommand,
				}
			: {}),
	};
	const pluginDiscovery =
		permissionService.getCachedPluginDiscovery(session.cwd) ??
		(await permissionService.loadPluginPoliciesWithStatus(session.cwd));
	let decision = permissionService.evaluateSync(request, {
		...approvalOptions,
		cwd: session.cwd,
		pluginDiscovery,
	});
	if (decision.judge_checks && decision.judge_checks.length > 0 && judge) {
		decision = await withBridgeTimeoutPause(options.emitStatus, () =>
			untilAborted(signal, () =>
				permissionService.applyJudgeChecks(decision, request, {
					...approvalOptions,
					cwd: session.cwd,
					judge,
					signal,
					...(sanitizeText ? { sanitizeText } : {}),
				}),
			),
		);
	}
	if (decision.action !== "approve") {
		const sanitizedReason = decision.reason?.trim()
			? sanitizeText
				? sanitizeText(decision.reason.trim())
				: decision.reason.trim()
			: undefined;
		let approved = false;
		let timedOut = false;
		let deniedBy: "local" | "extension" = "local";
		const ui = toolContext?.hasUI === false ? undefined : toolContext?.ui;
		if (decision.action === "prompt") {
			const displayCommand = truncateForPrompt(redactedCommand);
			const fallbackFull = sanitizedReason
				? `Allow bash command: ${displayCommand}\nReason: ${sanitizedReason}`
				: `Allow bash command: ${displayCommand}`;
			const fallbackCompact = fallbackFull;
			const promptSpec =
				privateApproval && decision.prompt
					? { ...decision.prompt, cacheable: false, options: [] }
					: decision.prompt;
			const broker = toolContext?.approvalBroker;
			let outcome: PermissionPromptOutcome;
			if (broker) {
				const prepared = preparePermissionPrompt(promptSpec, {
					full: fallbackFull,
					compact: fallbackCompact,
					...(sanitizeText ? { sanitizeText } : {}),
				});
				const approvalMode =
					approvalOptions.withoutAutomaticApprovals || !effectiveSettings
						? "always-ask"
						: cfgToolsApprovalMode.get(effectiveSettings);
				const brokerOutcome = await withBridgeTimeoutPause(options.emitStatus, () =>
					untilAborted(signal, () =>
						broker.request(ui, async () => prepared.approvalPrompt, {
							subject: {
								sessionId: realSessionId ?? "",
								approvalId: crypto.randomUUID(),
								toolName: "bash",
								toolCallId,
								...(options.parentToolCallId !== undefined && { parentToolCallId: options.parentToolCallId }),
								...(sanitizedReason ? { reason: sanitizedReason } : {}),
								approvalMode,
								safetyChecks: false,
							},
							answerable: ui !== undefined && decision.source !== "restriction" && decision.source !== "error",
							...(signal ? { signal } : {}),
							...(sanitizeText ? { sanitizeText } : {}),
							...(prepared.timeoutMs !== undefined ? { timeout: prepared.timeoutMs } : {}),
							onDialog: () => toolContext?.onApprovalPrompt?.(),
						}),
					),
				);
				deniedBy = brokerOutcome.by;
				outcome = ui
					? resolvePermissionPromptOutcome(prepared, brokerOutcome.answer)
					: { approved: false, timedOut: false, grantsToRecord: [] };
			} else if (ui) {
				toolContext?.onApprovalPrompt?.();
				outcome = await withBridgeTimeoutPause(options.emitStatus, () =>
					untilAborted(signal, () =>
						requestPermissionPrompt(ui, promptSpec, {
							full: fallbackFull,
							compact: fallbackCompact,
							signal,
							...(sanitizeText ? { sanitizeText } : {}),
						}),
					),
				);
			} else {
				outcome = { approved: false, timedOut: false, grantsToRecord: [] };
			}
			if (outcome.approved && ui) {
				const grantsToRecord = privateApproval
					? []
					: realSessionId !== undefined
						? outcome.grantsToRecord
						: outcome.grantsToRecord.filter(g => g.scope === "persistent");
				if (grantsToRecord.length > 0) {
					permissionService.recordGrants(permissionSessionId, grantsToRecord, effectiveSettings);
				}
				approved = true;
			} else {
				timedOut = outcome.timedOut;
			}
		}
		if (!approved) {
			let rawMessage: string;
			if (decision.action === "deny") {
				rawMessage = formatDenyMessage(decision, "bash");
			} else if (decision.action === "nudge") {
				const nudgeKey = permissionService.recordDecisionNudge(
					permissionSessionId,
					decision,
					"bash",
					effectiveSettings,
				);
				rawMessage = new PermissionNudgeError(decision, nudgeKey).message;
			} else if (!ui) {
				rawMessage = sanitizedReason
					? `Blocked: Command requires approval (${sanitizedReason}), but no interactive UI is available`
					: "Blocked: Command requires approval, but no interactive UI is available";
			} else if (timedOut) {
				rawMessage = "Blocked: Command approval timed out";
			} else {
				const actor = deniedBy === "extension" ? "extension" : "user";
				rawMessage = sanitizedReason
					? `Blocked: Command denied by ${actor} (${sanitizedReason})`
					: `Blocked: Command denied by ${actor}`;
			}
			const message = sanitizeText ? sanitizeText(rawMessage) : rawMessage;
			options.emitStatus?.({ op: "run", cmd: redactedCommand, code: 1, output: message, hasError: true });
			return { output: message, exitCode: 1 };
		}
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
	const result = await executeBash(command, {
		cwd: session.cwd,
		env: {
			...sessionShellEnv({ id: owningSessionId(session), file: session.getSessionFile() }),
			PI_TOOL_CALL_ID: options.parentToolCallId ?? "",
		},
		// 0 disables the executor deadline: the cell's own deadline governs.
		timeout: timeout === undefined ? 0 : timeout * 1000,
		signal,
		sessionKey: `eval:${bashSessionId ?? ""}`,
		isSessionCurrent: () => (session.getSessionId?.() ?? undefined) === bashSessionId,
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
	const output = chunks.join("");
	const statusOutput = (sanitizeText ? sanitizeText(output) : output).slice(0, 500);
	if (result.timedOut) {
		options.emitStatus?.({
			op: "run",
			cmd: redactedCommand,
			output: statusOutput,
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
	options.emitStatus?.({ op: "run", cmd: redactedCommand, code: result.exitCode, output: statusOutput });
	return { output, exitCode: result.exitCode };
}
