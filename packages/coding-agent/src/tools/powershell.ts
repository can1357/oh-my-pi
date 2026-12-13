import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@oh-my-pi/pi-agent-core";
import powershellDescription from "../prompts/tools/powershell.md" with { type: "text" };
import type { Settings } from "../config/settings";
import { sessionShellEnv } from "../exec/bash-executor";
import { analyzePowerShell, type PowerShellAnalysis } from "../exec/powershell-analysis";
import { effectivePowerShellExitCode } from "../exec/powershell-executor";
import { cfgOperatorPowerShellPatterns } from "../exec/settings";
import type { ResolvedPowerShellEdition } from "../exec/shell-backend";
import { serviceLogs, startService, type ServiceReady } from "../launch/services";
import {
	assertPowerShellOperatorPolicy,
	matchPowerShellApprovalPatterns,
	powerShellAcpTerminalClient,
	powerShellOperatorBashRestrictionsActive,
	PowerShellSessionState,
	type PowerShellResult,
} from "../session/powershell-runner";
import { runInteractiveBashPty } from "./bash-interactive";
import { canUseInteractiveBashPty } from "./bash-pty-selection";
import { earlierCalls, everyCall, OBSERVED_BY } from "./earlier-calls";
import type { BashToolDetails } from "./details/bash";
import {
	formatEmptyOutputNotice,
	formatExitCodeNotice,
	formatTimeoutClampNotice,
	formatTimeoutNotice,
	formatWallTimeNotice,
	WALL_TIME_NOTICE_MIN_MS,
} from "./details/bash";
import { enforceInlineByteCap, saveOutputArtifact } from "./streaming-output";
import { resolveInlineByteCapBudget } from "./output-meta";
import { type ApprovalPolicy, truncateForPrompt } from "./approval";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout, TOOL_TIMEOUTS } from "./tool-timeouts";
import { cfgLaunchEnabled, cfgToolsApproval, cfgToolsMaxTimeout } from "./settings";

const POWER_SHELL_TIMEOUT_DESCRIPTION = `timeout in seconds; 0 disables the command deadline unless tools.maxTimeout caps it; nonzero values are clamped to ${TOOL_TIMEOUTS.powershell.min}-${TOOL_TIMEOUTS.powershell.max}`;

// Blank stays valid: some tool-call layers spell an unset field as "".
const SERVICE_NAME = type(/^(?:\s*|[A-Za-z0-9][A-Za-z0-9._-]{0,47})$/).describe(
	"starts a long-lived supervised service under this name; omit for finite commands. 1-48 of [A-Za-z0-9._-]",
);

const SERVICE_READY = type({
	"log?": type("string").describe("regex an output line matches once the service is ready"),
	"port?": type("number").describe("TCP port the service accepts connections on once ready"),
	"host?": type("string").describe("host for the port probe; default localhost (127.0.0.1 and ::1)"),
	"timeout?": type("number").describe("seconds to wait for readiness; default 30"),
}).describe("service readiness; needs log or port");

const powershellSchemaBase = type({
	command: "string",
	"timeout?": type("number").describe(POWER_SHELL_TIMEOUT_DESCRIPTION),
	"pty?": "boolean",
});

const powershellSchemaWithService = powershellSchemaBase.merge({
	"name?": SERVICE_NAME,
	"ready?": SERVICE_READY,
});

type PowerShellToolSchema = typeof powershellSchemaBase | typeof powershellSchemaWithService;

export interface PowerShellToolInput {
	command: string;
	timeout?: number;
	pty?: boolean;
	name?: string;
	ready?: ServiceReady;
}

/** Treats a blank string as an unset field, as tool-call layers materialize one for an absent optional string. */
function blankToUndefined(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/** Drops placeholder readiness fields, and the whole spec when it names no condition (`log` or `port`). */
function normalizeReady(ready: ServiceReady | undefined): ServiceReady | undefined {
	if (!ready) return undefined;
	const log = blankToUndefined(ready.log);
	const port = Number.isFinite(ready.port) && ready.port !== 0 ? ready.port : undefined;
	if (log === undefined && port === undefined) return undefined;
	const host = blankToUndefined(ready.host);
	const timeout = Number.isFinite(ready.timeout) ? ready.timeout : undefined;
	return { log, host, port, timeout };
}

/** PowerShell edition of the preflight-resolved executable, as the service launcher validates it. */
function powerShellServiceEdition(executable: string): ResolvedPowerShellEdition {
	const basename = executable.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
	if (basename === "pwsh" || basename === "pwsh.exe") return "7";
	if (basename === "powershell" || basename === "powershell.exe") return "5.1";
	throw new ToolError(`PowerShell service executable must be pwsh or powershell: ${executable}`);
}

export type PowerShellToolDetails = BashToolDetails;

const fallbackStates = new WeakMap<ToolSession, PowerShellSessionState>();

function powerShellStateFor(session: ToolSession): PowerShellSessionState {
	const owned = (session.getAgentSession?.() as { powerShellState?: PowerShellSessionState } | undefined)
		?.powerShellState;
	if (owned && !owned.disposed) return owned;
	let state = fallbackStates.get(session);
	if (!state || state.disposed) {
		state = new PowerShellSessionState({
			cwd: session.cwd,
			approvedRoots: () => [session.cwd],
			settings: session.settings,
			policy: command => assertPowerShellOperatorPolicy(command, session.settings),
		});
		fallbackStates.set(session, state);
	}
	return state;
}

function normalizeOutput(result: PowerShellResult): string {
	return result.output || "";
}

function configuredApprovalPolicy(value: unknown): ApprovalPolicy | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return normalized === "allow" || normalized === "deny" || normalized === "prompt"
		? (normalized as ApprovalPolicy)
		: undefined;
}

/** The restrictive half of resolveApproval's PowerShell-to-bash user-policy fallback. */
function restrictivePowerShellUserPolicy(policies: Record<string, unknown>): "deny" | "prompt" | undefined {
	const powershell = configuredApprovalPolicy(policies.powershell);
	const bash = configuredApprovalPolicy(policies.bash);
	if (powershell === "deny" || bash === "deny") return "deny";
	if (powershell === "prompt" || bash === "prompt") return "prompt";
	return undefined;
}

function hasRestrictivePowerShellUserPolicy(settings: Settings): boolean {
	const sessionPolicies = cfgToolsApproval.get(settings) as Record<string, unknown>;
	if (restrictivePowerShellUserPolicy(sessionPolicies) !== undefined) return true;
	const authorityPolicies = cfgToolsApproval.get(settings.grantAuthority()) as Record<string, unknown>;
	return restrictivePowerShellUserPolicy(authorityPolicies) !== undefined;
}

function powerShellUserRestrictionConfigured(sessionSettings: Settings, ctx?: AgentToolContext): boolean {
	if (hasRestrictivePowerShellUserPolicy(sessionSettings)) return true;
	const contextSettings = ctx?.settings;
	return (
		contextSettings !== undefined &&
		contextSettings !== sessionSettings &&
		hasRestrictivePowerShellUserPolicy(contextSettings)
	);
}

type InformativeExitMeaning = "no-matches" | "files-differ";

const INFORMATIVE_EXIT_MESSAGES: Record<InformativeExitMeaning, string> = {
	"no-matches": "No matches found",
	"files-differ": "Files differ",
};
const NO_MATCH_COMMANDS = new Set(["rg", "grep", "egrep", "fgrep", "findstr"]);

function bareNativeCommandName(commandName: string): string | undefined {
	if (commandName.length === 0 || commandName.includes("\\") || commandName.includes("/") || commandName.includes(":"))
		return undefined;
	const bare = commandName.endsWith(".exe") ? commandName.slice(0, -4) : commandName;
	return bare.length > 0 ? bare : undefined;
}

function staticInformativeExitMeaning(analysis: PowerShellAnalysis): InformativeExitMeaning | undefined {
	const control = analysis.control;
	if (
		!analysis.valid ||
		!analysis.analysisComplete ||
		analysis.parseErrors.length > 0 ||
		analysis.hasUnresolvedDynamicConstructs ||
		analysis.dynamicConstructsTotal !== 0 ||
		analysis.invocationsTotal !== 1 ||
		analysis.invocations.length !== 1 ||
		control.statementCount !== 1 ||
		control.hasComments ||
		control.hasPipelines ||
		control.hasPipelineChainOperators ||
		control.hasBackgroundOperators ||
		control.hasSequentialOperators ||
		control.hasMultipleStatements ||
		control.hasRedirections ||
		control.hasControlFlow ||
		control.hasAssignments ||
		control.hasExpressionPipelines ||
		control.hasInvocationOperators
	)
		return undefined;

	const invocation = analysis.invocations[0]!;
	if (
		invocation.resolution !== "static" ||
		invocation.invocationOperator !== "none" ||
		invocation.background ||
		invocation.depth !== 0 ||
		invocation.nesting.length !== 0 ||
		invocation.redirections.length !== 0
	)
		return undefined;

	const literal = invocation.literal;
	if (!literal || literal.argv.length === 0) return undefined;
	const commandName = bareNativeCommandName(literal.canonicalCommandName);
	if (commandName !== undefined && NO_MATCH_COMMANDS.has(commandName)) return "no-matches";
	if (commandName !== "git") return undefined;
	if (literal.argv[1] === "grep") return "no-matches";
	if (literal.argv[1] === "diff") return "files-differ";
	return undefined;
}

async function informativePowerShellExitMeaning(
	command: string,
	signal: AbortSignal | undefined,
): Promise<InformativeExitMeaning | undefined> {
	let analysis: PowerShellAnalysis;
	try {
		analysis = await analyzePowerShell(command, { signal });
	} catch {
		return undefined;
	}
	return staticInformativeExitMeaning(analysis);
}

function informativeExitOutput(meaning: InformativeExitMeaning, output: string): string {
	const message = INFORMATIVE_EXIT_MESSAGES[meaning];
	return output ? `${message}\n\n${output}` : message;
}

export class PowerShellTool implements AgentTool<PowerShellToolSchema, PowerShellToolDetails> {
	readonly name = "powershell";
	readonly label = "PowerShell";
	readonly loadMode = "essential";
	readonly strict = true;
	readonly approval = (args: unknown, ctx?: AgentToolContext): ToolApprovalDecision => {
		const input = (args ?? {}) as Partial<PowerShellToolInput>;
		const command = typeof input.command === "string" ? input.command : "";
		if (command.length === 0) return "exec";
		const matches = matchPowerShellApprovalPatterns(
			command,
			cfgOperatorPowerShellPatterns.get(this.session.settings),
		);
		if (matches.deny !== undefined) {
			return {
				tier: "exec",
				override: true,
				policy: "deny",
				reason: `Blocked by powershell pattern: ${matches.deny}`,
			};
		}
		if (powerShellOperatorBashRestrictionsActive(this.session.settings)) {
			return {
				tier: "exec",
				override: true,
				policy: "deny",
				reason: "Operator bash restrictions cannot be enforced for native PowerShell",
			};
		}
		if (matches.prompt !== undefined) {
			return {
				tier: "exec",
				override: true,
				policy: "prompt",
				reason: `Prompt required by powershell pattern: ${matches.prompt}`,
			};
		}
		if (matches.allow !== undefined && !powerShellUserRestrictionConfigured(this.session.settings, ctx)) {
			return { tier: "exec", policy: "allow" };
		}
		return "exec";
	};
	readonly description = powershellDescription;

	get parameters(): PowerShellToolSchema {
		return cfgLaunchEnabled.get(this.session.settings) ? powershellSchemaWithService : powershellSchemaBase;
	}

	readonly formatApprovalDetails = (args: unknown): string[] => {
		const command = (args as Partial<PowerShellToolInput>).command;
		return [`Command: ${truncateForPrompt(typeof command === "string" ? command : "(missing)")}`];
	};

	constructor(private readonly session: ToolSession) {}

	async execute(
		toolCallId: string,
		input: PowerShellToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<PowerShellToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<PowerShellToolDetails>> {
		try {
			return await this.#execute(toolCallId, input, signal, onUpdate, ctx);
		} catch (error) {
			if (error instanceof ToolError) throw error;
			throw new ToolError(error instanceof Error ? error.message : String(error));
		}
	}

	async #execute(
		toolCallId: string,
		input: PowerShellToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<PowerShellToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<PowerShellToolDetails>> {
		if (process.platform !== "win32") throw new ToolError("The powershell tool is supported only on Windows.");
		const earlier = earlierCalls(ctx, signal, input.pty === true ? everyCall : OBSERVED_BY.exec);
		if (earlier) await earlier;

		const name = blankToUndefined(input.name);
		const ready = normalizeReady(input.ready);
		const pendingNotices: string[] = [];
		if (name !== undefined) {
			// Without a readiness condition nothing marks this as a service but `name`, while
			// a timeout asks for a finite command: refuse rather than guess.
			if (ready === undefined && input.timeout !== undefined) {
				throw new ToolError(
					"`name` starts a long-lived service, which takes no command timeout. Omit `name` for a finite command, or drop timeout to start a service.",
				);
			}
			if (input.timeout !== undefined) pendingNotices.push("[timeout ignored: use ready.timeout]");
			// Host and timeout configure a readiness condition without naming one.
			if (
				ready === undefined &&
				(blankToUndefined(input.ready?.host) !== undefined || Number.isFinite(input.ready?.timeout))
			)
				pendingNotices.push("[ready ignored: needs log or port]");
		} else if (ready !== undefined) {
			pendingNotices.push("[ready ignored: needs name]");
		}

		const maxTimeout = cfgToolsMaxTimeout.get(this.session.settings);
		const timeoutSec =
			input.timeout === 0 && !(maxTimeout > 0)
				? 0
				: clampTimeout("powershell", input.timeout === 0 ? maxTimeout : input.timeout, maxTimeout);
		const timeoutMs = timeoutSec === 0 ? undefined : timeoutSec * 1000;
		const clampNotice =
			input.timeout !== undefined && input.timeout !== timeoutSec
				? `[${formatTimeoutClampNotice(input.timeout, timeoutSec)}]`
				: undefined;
		const started = Date.now();
		const details: PowerShellToolDetails = {};
		if (timeoutSec === 0) details.timeoutDisabled = true;
		else details.timeoutSeconds = timeoutSec;
		if (input.timeout !== undefined && input.timeout !== timeoutSec) details.requestedTimeoutSeconds = input.timeout;

		const state = powerShellStateFor(this.session);
		const sanitizeOutput = ctx?.toolSecrets?.sanitizeText;
		const sessionId = this.session.getSessionId?.() ?? undefined;
		const env = sessionShellEnv({ id: sessionId, file: this.session.getSessionFile() });
		const allocateArtifact = this.session.allocateOutputArtifact?.bind(this.session);

		if (name !== undefined) {
			// The service is an independent PowerShell process launched from the same cwd,
			// environment journal snapshot, executable, and operator-policy preflight as a
			// model PTY. Its own argv is built by the daemon service layer, so the prepared
			// launch files are only preflight assets here and are always disposed.
			const snapshot = await state.prepareInteractiveLaunch(input.command, { env });
			try {
				const service = await startService(
					this.session,
					{
						name,
						command: input.command,
						cwd: snapshot.cwd,
						ready,
						pty: input.pty ?? true,
						env,
						powerShell: {
							edition: powerShellServiceEdition(snapshot.executable),
							executable: snapshot.executable,
							env: snapshot.launch.env,
						},
					},
					signal,
					ready === undefined ? undefined : ctx?.toolCall?.steeringSignal,
				);
				const daemon = service.daemon;
				const pid = daemon.pids[0];
				if (service.readyInterrupted) {
					// A queued message arrived mid-wait: return so it injects promptly.
					// The daemon keeps starting the service, inspectable via proc://.
					return {
						content: [
							{
								type: "text",
								text: `${name}: starting${pid === undefined ? "" : ` pid=${pid}`}\n[readiness wait cut short: incoming message; see proc://${name}]`,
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
				if (snapshot.cwdResetTo) lines.push(`[next call: cwd → ${snapshot.cwdResetTo}]`);
				lines.push(`[manage: proc://${name}]`);
				const log = await serviceLogs(this.session, name, signal);
				if (log) lines.push(sanitizeOutput?.(log) ?? log);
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
			} finally {
				await snapshot.launch.dispose();
			}
		}

		const clientTerminal = powerShellAcpTerminalClient(this.session.getClientBridge?.());
		const interactiveUi = canUseInteractiveBashPty(input.pty === true, ctx) ? ctx?.ui : undefined;
		const clientTerminalInteractive =
			input.pty === true && interactiveUi === undefined && clientTerminal !== undefined;
		const ptyUnavailable = input.pty === true && interactiveUi === undefined && clientTerminal === undefined;
		let result: PowerShellResult;
		if (interactiveUi) {
			const snapshot = await state.prepareInteractiveLaunch(input.command, { env });
			try {
				const interactive = await runInteractiveBashPty(interactiveUi, {
					command: sanitizeOutput?.(input.command) ?? input.command,
					application: snapshot.executable,
					args: snapshot.launch.argv.slice(1),
					cwd: snapshot.cwd,
					timeoutMs,
					signal,
					env: snapshot.launch.env,
					allocateArtifact,
					sanitizeOutput,
				});
				result = {
					...interactive,
					...(snapshot.cwdResetTo ? { cwdResetTo: snapshot.cwdResetTo } : {}),
				};
			} finally {
				await snapshot.launch.dispose();
			}
		} else {
			result = await state.execute(input.command, {
				timeoutMs,
				signal,
				trustCwd: false,
				sanitizeOutput,
				allocateArtifact,
				env,
				getClientBridge: clientTerminal === undefined ? undefined : this.session.getClientBridge,
				clientTerminalInteractive,
				onPreview: onUpdate
					? text => {
							onUpdate({
								content: [{ type: "text", text }],
								details: { ...details },
							});
						}
					: undefined,
			});
		}
		const wallTimeMs = Date.now() - started;
		if (wallTimeMs >= WALL_TIME_NOTICE_MIN_MS) details.wallTimeMs = wallTimeMs;

		const isTimeout = result.timedOut === true;
		if (isTimeout) details.timedOut = true;
		const control = result.control;
		const effectiveExitCode =
			interactiveUi === undefined && !clientTerminalInteractive
				? effectivePowerShellExitCode(result)
				: result.exitCode;
		// A handled native result can survive in LASTEXITCODE even after an explicit `exit 0`.
		// Use that status only when the complete command is a recognized literal invocation.
		const informativeExitMeaning =
			!isTimeout &&
			!result.cancelled &&
			(effectiveExitCode === 0 || effectiveExitCode === 1) &&
			control?.lastExitCode === 1 &&
			control.errorCount === 0 &&
			result.outputIncomplete !== true
				? await informativePowerShellExitMeaning(input.command, signal)
				: undefined;
		const actualExitCode = informativeExitMeaning ? 1 : effectiveExitCode;
		const output = normalizeOutput(result);
		const outputLines = [
			informativeExitMeaning
				? informativeExitOutput(informativeExitMeaning, output)
				: output || formatEmptyOutputNotice(actualExitCode),
		];
		const notices: string[] = [];
		if (clampNotice) notices.push(clampNotice);
		notices.push(...pendingNotices);
		if (ptyUnavailable) notices.push("[pty unavailable; ran without]");
		if (wallTimeMs >= WALL_TIME_NOTICE_MIN_MS) notices.push(formatWallTimeNotice(wallTimeMs));
		if (result.workingDir) {
			notices.push(`[next call: cwd → ${result.workingDir}]`);
			details.cwd = result.workingDir;
		} else if (result.cwdResetTo) {
			notices.push(`[next call: cwd → ${result.cwdResetTo}]`);
		}
		if (notices.length > 0) outputLines.push("", ...notices);
		if (actualExitCode !== undefined && actualExitCode !== 0) {
			details.exitCode = actualExitCode;
			outputLines.push("", formatExitCodeNotice(actualExitCode));
		}
		const outputText = outputLines.join("\n");
		const inlineCap = {
			maxBytes: resolveInlineByteCapBudget(this.session.settings),
			saveArtifact: result.artifactError
				? undefined
				: (full: string) => result.artifactId || saveOutputArtifact(this.session, sanitizeOutput?.(full) ?? full),
		};

		if (isTimeout) {
			const message = formatTimeoutNotice(timeoutMs);
			if (!outputText.includes(`[${message}]`)) outputLines.push("", `[${message}]`);
			const timeoutOutputText = await enforceInlineByteCap(outputLines.join("\n"), inlineCap);
			return toolResult(details)
				.content([{ type: "text", text: timeoutOutputText }])
				.truncationFromSummary(result, { direction: "tail" })
				.error()
				.done();
		}
		if (result.cancelled) {
			const out = normalizeOutput(result);
			const annotated = out.startsWith("[cancelled]") ? out : out ? `${out}\n\n[aborted]` : "[aborted]";
			throw new ToolError(annotated);
		}
		if (effectiveExitCode === undefined) throw new ToolError(`${outputText}\n\n[missing exit status]`);

		const cappedOutputText = await enforceInlineByteCap(outputText, inlineCap);
		const builder = toolResult(details)
			.content([{ type: "text", text: cappedOutputText }])
			.truncationFromSummary(result, { direction: "tail" });
		if (actualExitCode !== 0 && informativeExitMeaning === undefined) builder.error();
		return builder.done();
	}
}
