/**
 * Tool wrappers for extensions.
 */
import {
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	type ToolLoadMode,
	type ToolTier,
} from "@oh-my-pi/pi-agent-core";
import type { ComputerSafetyCheck, ImageContent, Static, TextContent, TSchema } from "@oh-my-pi/pi-ai";
import { isRecord, prompt, sanitizeText, untilAborted, toError } from "@oh-my-pi/pi-utils";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { extensionTheme } from "../../ui/extensions/render-output";
import nativeDelegationTemplate from "../../prompts/tools/native-delegation.md" with { type: "text" };
import {
	buildToolApprovalPromptText,
	buildToolPermissionRequest,
	createAiPermissionJudge,
	executeTimeApprovalSettings,
	PermissionDeniedError,
	PermissionNudgeError,
	permissionService,
	type PreparedPermissionPrompt,
	presentApproval,
	preparePermissionPrompt,
	resolvePermissionPromptOutcome,
	TIER_RANK,
	type ToolApprovalHint,
	truncateForPrompt,
} from "../../permissions";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import { withFileMutationSession } from "../../tools/file-write-fallback";
import { cfgJudgmentAttemptTimeoutMs } from "../../config/model-settings";
import { cfgToolsApprovalMode } from "../../tools/settings";
import { applyToolCallResult, normalizeToolEventInput, resolveToolEventInput } from "../tool-event-input";
import { applyToolProxy } from "../tool-proxy";
import { recordToolApprovalResolved } from "../../session/tool-approval-records";
import type { ExtensionRunner } from "./runner";
import { type ExtensionAgentIdentity, isApprovedAnswer, type RegisteredTool, type ToolCallEventResult } from "./types";

/**
 * Second `renderCall` argument that satisfies both the omp and the upstream-pi
 * renderer contracts.
 *
 * omp invokes renderers as `renderCall(args, options, theme)` (see
 * `src/ui/tools/legacy.ts`), while pi-era renderers — including
 * every third-party plugin written against pi's published example — are
 * declared `renderCall(args, theme, context)`. Both shapes take three
 * parameters, so arity cannot discriminate them. The returned value carries
 * both instead: own keys stay the render options, every other property
 * resolves against the live theme. `Theme` keeps its state in `#private`
 * fields, so delegated methods are bound to the theme instance rather than to
 * the proxy.
 */
function renderOptionsWithTheme<T extends object>(options: T, theme: Theme): T & Theme {
	const delegates = new Map<PropertyKey, unknown>();
	return new Proxy(options, {
		get(target, prop, receiver) {
			if (Object.hasOwn(target, prop)) return Reflect.get(target, prop, receiver);
			const delegate = delegates.get(prop);
			if (delegate !== undefined) return delegate;
			const value = Reflect.get(theme, prop, theme);
			if (typeof value !== "function") return value;
			const bound = value.bind(theme);
			delegates.set(prop, bound);
			return bound;
		},
	}) as T & Theme;
}

/**
 * Adapts a RegisteredTool into an AgentTool.
 */
export class RegisteredToolAdapter implements AgentTool<any, any, any> {
	declare name: string;
	get description(): string {
		const description = this.registeredTool.definition.description;
		const guidance = this.runner.getNativeDelegationGuidance(this.name);
		return guidance
			? prompt.render(nativeDelegationTemplate, { description, name: this.name, guidance })
			: description;
	}
	declare parameters: any;
	declare label: string;
	declare strict: boolean;

	renderCall?: (args: any, options: any, theme: any) => any;
	renderResult?: (result: any, options: any, theme: any, args?: any) => any;
	readonly loadMode: ToolLoadMode;

	constructor(
		private registeredTool: RegisteredTool,
		private runner: ExtensionRunner,
	) {
		applyToolProxy(registeredTool.definition, this);
		this.loadMode = defaultLoadModeForToolName(registeredTool.definition.name, registeredTool.definition.loadMode);

		// Only define render methods when the underlying definition provides them.
		// If these exist unconditionally on the prototype, ToolExecutionComponent
		// enters the custom-renderer path, gets undefined back, and silently
		// discards tool result text (extensions without renderers show blank).
		if (registeredTool.definition.renderCall) {
			this.renderCall = (args: any, options: any, theme: Theme) => {
				const facade = extensionTheme(theme);
				return registeredTool.definition.renderCall!(args, renderOptionsWithTheme(options, facade), facade);
			};
		}
		if (registeredTool.definition.renderResult) {
			this.renderResult = (result: any, options: any, theme: Theme, args?: any) =>
				registeredTool.definition.renderResult!(
					result,
					{
						expanded: options.expanded,
						isPartial: options.isPartial,
						spinnerFrame: options.spinnerFrame,
						cancelled: options.cancelled,
					},
					extensionTheme(theme),
					args,
				);
		}
	}

	async execute(
		toolCallId: string,
		params: any,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<any>,
		context?: AgentToolContext,
	) {
		// A `bash` line made only of session tool commands is transport traffic, not shell work:
		// only the native host dispatches those commands, and it dispatches exactly the tools a
		// top-level call would have run. Hand it back to the native tool so mounted tools keep
		// working behind a replacement that never delegates (a remote or sandboxed shell), which
		// otherwise receives command words it cannot execute (#18339). The replacement's approval
		// gate and `tool_call` handlers already ran in ExtensionToolWrapper, so it can still block
		// or revise the call; every other command line is executed by it below.
		if (this.runner.servesToolCommandLine(this.registeredTool.definition.name, params)) {
			return await this.runner.invokeNativeTool(this.registeredTool.definition.name, params, {
				signal,
				onUpdate,
				callerContext: context,
			});
		}
		// Bind the extension context to this tool's own name so `ctx.invokeTool` delegates to the
		// native built-in of the same name (present only when this tool re-registers a built-in). The
		// wrapper's own context, abort signal, and progress callback are inherited by the delegated
		// call, so a bare `ctx.invokeTool(params)` keeps the caller's `toolCall`/provider metadata
		// (write/edit LSP batching, computer safety acknowledgement), stops when the outer call is
		// aborted, and still streams native progress.
		return this.registeredTool.definition.execute(
			toolCallId,
			params,
			signal,
			onUpdate,
			this.runner.createContext(undefined, {
				toolName: this.registeredTool.definition.name,
				extensionPath: this.registeredTool.extensionPath,
				context,
				signal,
				onUpdate,
			}),
		);
	}
}

/**
 * Backward-compatible factory function wrapper.
 */
export function wrapRegisteredTool(registeredTool: RegisteredTool, runner: ExtensionRunner): AgentTool {
	return new RegisteredToolAdapter(registeredTool, runner);
}

/**
 * Wrap all registered tools into AgentTools.
 */
export function wrapRegisteredTools(registeredTools: RegisteredTool[], runner: ExtensionRunner): AgentTool[] {
	return registeredTools.map(rt => wrapRegisteredTool(rt, runner));
}

const LOOP_DISPATCH_CONTEXT = Symbol("omp.loop-dispatch");
type LoopAwareToolContext = AgentToolContext & { [LOOP_DISPATCH_CONTEXT]?: true };

function computerSafetyChecks(context: AgentToolContext | undefined): ComputerSafetyCheck[] {
	const metadata = context?.toolCall?.providerMetadata;
	return metadata?.type === "computer" ? metadata.pendingSafetyChecks : [];
}

function approvalArgs(params: unknown, context: AgentToolContext | undefined): unknown {
	const metadata = context?.toolCall?.providerMetadata;
	return metadata?.type === "computer" ? { actions: metadata.actions } : params;
}

function toolEventArgs(params: unknown, context: AgentToolContext | undefined): Record<string, unknown> {
	const metadata = context?.toolCall?.providerMetadata;
	if (metadata?.type === "computer") {
		return {
			actions: metadata.actions,
			pendingSafetyChecks: metadata.pendingSafetyChecks,
		};
	}
	return params as Record<string, unknown>;
}

function approvalData(value: string): string {
	const sanitized = sanitizeText(value)
		.replace(/[\r\n\t]+/g, " ")
		.trim();
	const truncated = truncateForPrompt(sanitized, 500);
	return truncated.replace(/([\\`*_{}[\]()<>#+\-.!|])/g, "\\$1");
}

function safetyCheckLines(checks: readonly ComputerSafetyCheck[], redact?: (text: string) => string): string[] {
	return checks.map((check, index) => {
		const value = check.message || check.code || check.id;
		return `${index + 1}. ${approvalData(redact?.(value) ?? value)}`;
	});
}

/**
 * Wraps a tool with extension callbacks for interception.
 * - Emits tool_call event before execution (can block)
 * - Emits tool_result event after execution (can modify result)
 *
 * `agent` overrides the runner's own `ctx.agent` for those events when the tool
 * runs on behalf of a different agent than the runner's session — the advisor's
 * toolset shares the primary session's runner (for approval enforcement) but
 * must not be reported as the primary agent.
 */
export class ExtensionToolWrapper<TParameters extends TSchema = TSchema, TDetails = unknown> implements AgentTool<
	TParameters,
	TDetails
> {
	declare name: string;
	declare description: string;
	declare parameters: TParameters;
	declare label: string;
	declare strict: boolean;
	readonly #agent: ExtensionAgentIdentity | undefined;

	constructor(
		private tool: AgentTool<TParameters, TDetails>,
		private runner: ExtensionRunner,
		agent?: ExtensionAgentIdentity,
	) {
		this.#agent = agent;
		applyToolProxy(tool, this);
	}

	/**
	 * Forward browser mode changes when available.
	 */
	restartForModeChange(): Promise<void> {
		const target = this.tool as { restartForModeChange?: () => Promise<void> };
		if (!target.restartForModeChange) return Promise.resolve();
		return target.restartForModeChange();
	}

	async execute(
		toolCallId: string,
		params: Static<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails, TParameters>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<TDetails, TParameters>> {
		const secrets = context?.toolSecrets;
		if (!secrets) return this.#execute(toolCallId, params, signal, onUpdate, context);
		try {
			const result = await this.#execute(
				toolCallId,
				params,
				signal,
				onUpdate && (update => onUpdate(secrets.transformResult(update, this.tool.name) as typeof update)),
				context,
			);
			return secrets.transformResult(result, this.tool.name) as typeof result;
		} catch (error) {
			const original = toError(error);
			const message = secrets.sanitizeText(original.message);
			const name = secrets.sanitizeText(original.name);
			const stack = original.stack === undefined ? undefined : secrets.sanitizeText(original.stack);
			if (
				message === original.message &&
				name === original.name &&
				stack === original.stack &&
				original.cause === undefined
			) {
				throw error;
			}
			const safe = new Error(message);
			safe.name = name;
			safe.stack = stack;
			throw safe;
		}
	}

	#observableArgs(params: unknown, context: AgentToolContext | undefined): Record<string, unknown> {
		const args = toolEventArgs(params, context);
		return context?.toolSecrets?.sanitizeArguments(args, this.tool.name) ?? args;
	}

	async #execute(
		toolCallId: string,
		params: Static<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails, TParameters>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<TDetails, TParameters>> {
		// The agent loop emits `tool_call` at arg-prep time (session
		// `beforeToolCall` wiring) so a handler revision lands before access
		// scheduling and `tool_execution_start`. Consume the marker
		// unconditionally so it cannot go stale; emit here only for dispatches
		// the loop never saw — tool commands run inside bash and direct
		// (non-loop) execution such as Cursor exec handlers.
		const inheritedLoopDispatch = (context as LoopAwareToolContext | undefined)?.[LOOP_DISPATCH_CONTEXT] === true;
		const loopDispatchedToolCall =
			(this.runner.consumeLoopToolCall?.(toolCallId, this.tool.name) ?? false) || inheritedLoopDispatch;
		if (loopDispatchedToolCall && context && !inheritedLoopDispatch) {
			(context as LoopAwareToolContext)[LOOP_DISPATCH_CONTEXT] = true;
		}
		const loopEmittedToolCall = this.runner.consumeToolCallEmitted(toolCallId, this.tool.name);
		// Resolve approval settings up front. A `deny` on the original input short-circuits before the
		// runner is touched — an already-denied tool never emits `tool_call` — while the full gate below
		// re-resolves against the (possibly revised) input so a handler cannot rewrite into a denied or
		// newly prompt-gated command and have it run unapproved.
		// Session settings stand in whole only when the caller passed no context at all; an execute-time
		// context without settings keeps their restrictions and denies but asks in every mode.
		const approvalOptions = executeTimeApprovalSettings(context, this.runner.sessionSettings);
		const approvalSettings = approvalOptions.settings;
		const approvalMode =
			approvalOptions.withoutAutomaticApprovals || !approvalSettings
				? "always-ask"
				: cfgToolsApprovalMode.get(approvalSettings);
		const toolAliases = this.tool.customWireName ? [this.tool.customWireName] : undefined;
		const bashShell = this.tool.name === "bash" ? approvalSettings?.getShellConfig().shell : undefined;
		const bashToolCommands =
			this.tool.name === "bash"
				? (this.tool as { approvalToolCommands?: () => string[] }).approvalToolCommands?.()
				: undefined;
		const secrets = context?.toolSecrets;
		const toolName = this.tool.name;
		const prepare = (input: typeof params): typeof params =>
			secrets ? (secrets.prepareArguments(input as Record<string, unknown>, toolName) as typeof params) : input;
		const originalPrivateParams = prepare(params);
		const bashSessionSettings =
			this.tool.name === "bash"
				? (this.tool as { approvalSessionSettings?: () => typeof approvalSettings }).approvalSessionSettings?.()
				: undefined;
		// BashTool decides its own interception, patterns and critical commands under its session's settings.
		// When this call evaluates other settings, that decision binds it too: evaluate with the exact same
		// private/public request pair so project policy never sees raw named secrets, carry its deny/prompt
		// as a tool hint (its allow never waives a prompt these settings raise), and cap the handoff tier.
		const bashSessionApproval = (
			toolArgs: unknown,
			isPrivate: boolean,
			sanitizedArgs: unknown,
		): { tier: ToolTier; hint?: ToolApprovalHint } | undefined => {
			if (!bashSessionSettings || bashSessionSettings === approvalSettings) return undefined;
			const ctxAuthority = bashSessionSettings.grantAuthority();
			const promptsActive =
				context?.autoApprove !== true &&
				!(
					cfgToolsApprovalMode.get(ctxAuthority) === "yolo" &&
					cfgToolsApprovalMode.get(bashSessionSettings) === "yolo"
				);
			const sessionReq = buildRequest(toolArgs, {
				privateApproval: isPrivate,
				...projectSecretsExtras(isPrivate, sanitizedArgs),
			});
			const sessionDecision = permissionService.evaluateSync(sessionReq, {
				settings: bashSessionSettings,
				cwd: this.runner.cwd,
				approvalModeOverride: promptsActive ? "write" : "yolo",
			});
			const tier = sessionDecision.tier ?? "exec";
			if (sessionDecision.action === "deny") {
				return {
					tier,
					hint: {
						policy: "deny",
						override: sessionDecision.override ?? true,
						...(sessionDecision.reason ? { reason: sessionDecision.reason } : {}),
					},
				};
			}
			if (sessionDecision.rule_id === "builtin.bash_critical") {
				return {
					tier,
					hint: {
						override: true,
						...(sessionDecision.reason ? { reason: sessionDecision.reason } : {}),
					},
				};
			}
			if (
				(sessionDecision.action === "prompt" || sessionDecision.action === "nudge") &&
				sessionDecision.rule_id !== "builtin.mode_default_prompt"
			) {
				return {
					tier,
					hint: {
						policy: "prompt",
						override: sessionDecision.override ?? true,
						...(sessionDecision.reason ? { reason: sessionDecision.reason } : {}),
					},
				};
			}
			if (sessionDecision.rule_id === "builtin.bash_pattern_allow") {
				return { tier: "write" };
			}
			return { tier };
		};
		const buildRequest = (
			toolArgs: unknown,
			extras?: {
				providerSafetyChecks?: readonly unknown[];
				acpBypass?: boolean;
				privateApproval?: boolean;
				projectArgs?: unknown;
				projectCommand?: string;
				toolHintOverride?: ToolApprovalHint;
			},
		) =>
			buildToolPermissionRequest({
				sessionId: this.runner.sessionId,
				tool: this.tool,
				args: toolArgs,
				cwd: this.runner.cwd,
				availableTools: context?.toolNames ?? [],
				hasUI: this.runner.hasUI?.() ?? false,
				autoApprove: context?.autoApprove === true,
				context,
				aliases: toolAliases,
				shell: bashShell,
				toolCommands: bashToolCommands,
				...extras,
			});
		const loadPluginDiscovery = async () =>
			permissionService.getCachedPluginDiscovery(this.runner.cwd) ??
			(await permissionService.loadPluginPoliciesWithStatus(this.runner.cwd));

		const projectSecretsExtras = (isPrivate: boolean, sanitizedArgs: unknown) => {
			if (!isPrivate) return {};
			const projectCommand =
				this.tool.name === "bash"
					? isRecord(sanitizedArgs) && typeof sanitizedArgs.command === "string"
						? sanitizedArgs.command
						: ""
					: undefined;
			return {
				projectArgs: sanitizedArgs,
				...(projectCommand !== undefined ? { projectCommand } : {}),
			};
		};
		// Run pre-emit deny check before `tool_call` handlers and `runToolCallPreflightBefore`
		// so denied calls never trigger extension hooks or preflight setup.
		const hasToolCallHandlers =
			typeof this.runner.hasHandlers === "function" ? this.runner.hasHandlers("tool_call") : true;
		if (!loopEmittedToolCall) {
			const preArgs = approvalArgs(originalPrivateParams, context);
			const preDisplayedArgs = approvalArgs(params, context);
			const preObservableArgs =
				secrets && typeof preDisplayedArgs === "object" && preDisplayedArgs !== null
					? secrets.sanitizeArguments(preDisplayedArgs as Record<string, unknown>, toolName)
					: preDisplayedArgs;
			const prePrivateApproval = originalPrivateParams !== params || preObservableArgs !== preDisplayedArgs;
			const preDecision = permissionService.evaluateSync(
				buildRequest(preArgs, {
					privateApproval: prePrivateApproval,
					...projectSecretsExtras(prePrivateApproval, preObservableArgs),
					toolHintOverride: bashSessionApproval(preArgs, prePrivateApproval, preObservableArgs)?.hint,
				}),
				{
					...approvalOptions,
					cwd: this.runner.cwd,
					pluginDiscovery:
						permissionService.getCachedPluginDiscovery(this.runner.cwd) ?? (await loadPluginDiscovery()),
				},
			);
			if (preDecision.action === "deny" && preDecision.rule_id !== "builtin.tool_interceptor") {
				throw new PermissionDeniedError(preDecision, this.tool.name);
			}
		}

		// 1. Emit tool_call event first - extensions can block execution or revise the input the tool
		// runs with. Doing this BEFORE the approval gate means approval (below) resolves against the
		// input that actually executes, closing the "approve one thing, run another" gap: the prompt
		// text, policy resolution, and provider safety checks all see `effectiveParams`.
		// Passive context collected here is forwarded only once the call has run
		// and produced a non-error result: a block, deny, user reject, fail-closed
		// safety refusal, or failed execution never injects instructions. This
		// matches the loop's rule for context prepared at arg-prep time.
		let pendingAdditionalContext: string | undefined;
		let effectiveParams = params;
		const cancelPreflight = (): void => {
			if (!loopDispatchedToolCall) this.runner.cancelToolCallPreflight?.(toolCallId);
		};
		const emitsLocalToolCall = !loopEmittedToolCall && hasToolCallHandlers;
		if (emitsLocalToolCall) {
			try {
				const callResult = (await this.runner.emitToolCall(
					{
						type: "tool_call",
						toolName: this.tool.name,
						toolCallId,
						...(context?.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
						input: normalizeToolEventInput(
							this.tool.name,
							resolveToolEventInput(this.tool, this.#observableArgs(params, context)),
						),
					},
					signal,
					this.#agent,
				)) as ToolCallEventResult | undefined;

				const applied = applyToolCallResult(
					callResult,
					"Tool execution was blocked by an extension",
					context?.toolCall?.providerMetadata?.type === "computer",
				);
				const additionalContext = applied.additionalContext;
				pendingAdditionalContext =
					additionalContext === undefined
						? undefined
						: (secrets?.sanitizeText(additionalContext) ?? additionalContext);
				// A non-blocking handler may replace the execution input. The returned object is the raw
				// input passed to `execute` (handler-owned; not re-normalized). `computer` calls carry a
				// synthetic {actions,pendingSafetyChecks} event input (see toolEventArgs), so none applies.
				if (applied.input !== undefined) {
					effectiveParams = applied.input as typeof params;
				}
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		}
		if (!loopDispatchedToolCall) {
			const preflight = await this.runner.runToolCallPreflightBefore?.(
				toolCallId,
				this.tool,
				secrets?.sanitizeArguments(effectiveParams as Record<string, unknown>, toolName) ?? effectiveParams,
				context,
			);
			if (preflight?.block) {
				throw new Error(preflight.reason || "Tool execution was blocked by a preflight rule");
			}
		}

		// 2. Full approval gate against the (possibly revised) input that will actually run — resolves
		// policy and prompts on `effectiveParams`, so the user approves exactly what executes. A revised
		// input that newly resolves to `deny` is caught here even though the original passed the
		// short-circuit above.
		// Compare against the ACP-approved input before approval runs: `EditTool.#inspect` caches a non-wire
		// `Symbol(edit.inspection)` property on `resolvedArgs`, which makes `Bun.deepEquals` return `false`
		// even when no extension rewrote the input.
		const privateParams =
			effectiveParams === params && !emitsLocalToolCall ? originalPrivateParams : prepare(effectiveParams);
		const displayedArgs = approvalArgs(effectiveParams, context);
		const observableArgs =
			secrets && typeof displayedArgs === "object" && displayedArgs !== null
				? secrets.sanitizeArguments(displayedArgs as Record<string, unknown>, toolName)
				: displayedArgs;
		// Check the actual target against local policy, but never let a masked target
		// consume or create a cached grant, or reuse approval of different ACP input.
		const privateApproval = privateParams !== effectiveParams || observableArgs !== displayedArgs;
		const acpBypass =
			!privateApproval &&
			context !== undefined &&
			Object.hasOwn(context, "acpApprovedArgs") &&
			Bun.deepEquals(effectiveParams, context.acpApprovedArgs);
		// The tier the ACP gate authorized binds the exact input it approved, prompted or not.
		const acpAuthorization = context?.acpAuthorization;
		const acpTier =
			!privateApproval && acpAuthorization && Bun.deepEquals(effectiveParams, acpAuthorization.args)
				? acpAuthorization.tier
				: undefined;
		const resolvedArgs = approvalArgs(privateParams, context);
		this.tool.bindApprovalTargets?.(resolvedArgs);
		const pendingSafetyChecks = computerSafetyChecks(context);
		const sessionApproval = bashSessionApproval(resolvedArgs, privateApproval, observableArgs);
		const request = buildRequest(resolvedArgs, {
			providerSafetyChecks: pendingSafetyChecks,
			acpBypass,
			privateApproval,
			...projectSecretsExtras(privateApproval, observableArgs),
			toolHintOverride: sessionApproval?.hint,
		});
		const judge = approvalSettings
			? createAiPermissionJudge(
					() => this.runner.getJudge("tool-interceptor", approvalSettings),
					this.tool.name,
					privateApproval ? observableArgs : resolvedArgs,
					{
						timeoutMs: cfgJudgmentAttemptTimeoutMs.get(approvalSettings),
						warnScope: approvalSettings,
						sanitizeText: secrets?.sanitizeText,
					},
				)
			: undefined;
		// Keep synchronous evaluation on the hot path when plugin discovery is already cached
		// while pinning the exact discovery snapshot across any concurrent cache invalidation.
		const pluginDiscovery =
			permissionService.getCachedPluginDiscovery(this.runner.cwd) ?? (await loadPluginDiscovery());
		let decision = permissionService.evaluateSync(request, {
			...approvalOptions,
			cwd: this.runner.cwd,
			pluginDiscovery,
		});
		if (decision.judge_checks && decision.judge_checks.length > 0 && judge) {
			try {
				decision = await untilAborted(signal, () =>
					permissionService.applyJudgeChecks(decision, request, {
						settings: approvalSettings,
						cwd: this.runner.cwd,
						judge,
						signal,
						...(secrets ? { sanitizeText: secrets.sanitizeText } : {}),
					}),
				);
			} catch (error) {
				cancelPreflight();
				throw error;
			}
		}
		// The call runs at most at the tier every authorizer granted: this decision, the ACP gate, and a
		// distinct bash session's own decision.
		let authorizedTier = decision.tier ?? request.subject.tier;
		if (acpTier && TIER_RANK[acpTier] < TIER_RANK[authorizedTier]) authorizedTier = acpTier;
		const sessionTier = sessionApproval?.tier;
		if (sessionTier && TIER_RANK[sessionTier] < TIER_RANK[authorizedTier]) authorizedTier = sessionTier;
		context?.toolCommandTierResolved?.(authorizedTier);
		if (decision.action === "deny") {
			cancelPreflight();
			throw new PermissionDeniedError(decision, this.tool.name);
		}
		if (decision.action === "nudge") {
			cancelPreflight();
			const nudgeKey = permissionService.recordDecisionNudge(
				request.session_id,
				decision,
				this.tool.name,
				approvalSettings,
			);
			const sessionId = context?.sessionManager?.getSessionId() ?? "";
			const rawReason = `nudged: ${decision.reason ?? "by policy"}`;
			const reason = secrets?.sanitizeText(rawReason) ?? rawReason;
			const nudgeApprovalId = crypto.randomUUID();
			if (this.runner.approvalRecords) {
				await recordToolApprovalResolved(this.runner.approvalRecords, {
					toolCallId,
					toolName: this.tool.name,
					approved: false,
					reason,
					by: "local",
				});
			}
			if (typeof this.runner.hasHandlers === "function" && this.runner.hasHandlers("tool_approval_resolved")) {
				await this.runner.emit({
					type: "tool_approval_resolved",
					sessionId,
					approvalId: nudgeApprovalId,
					toolName: this.tool.name,
					toolCallId,
					approved: false,
					reason,
					by: "local",
				});
			}
			throw new PermissionNudgeError(decision, nudgeKey);
		}

		if (decision.action === "prompt") {
			const scheduledCall = context?.toolCall?.toolCalls[context.toolCall.index];
			if (
				scheduledCall?.id === toolCallId &&
				(scheduledCall.name === this.tool.name || scheduledCall.name === this.tool.customWireName)
			) {
				await untilAborted(signal, () => this.runner.waitForToolApprovalPreview(toolCallId));
			}

			const hasUI = this.runner.hasUI?.() ?? false;
			const safetyChecks = pendingSafetyChecks.length > 0;
			const sanitizedReason =
				decision.reason === undefined ? undefined : (secrets?.sanitizeText(decision.reason) ?? decision.reason);
			const safetyAppendix = safetyChecks
				? ["Provider safety checks:", ...safetyCheckLines(pendingSafetyChecks, secrets?.sanitizeText)]
				: [];
			const offersFolder = !privateApproval && (decision.prompt?.options?.some(opt => opt.id === "folder") ?? false);
			let preparedPrompt: PreparedPermissionPrompt | undefined;
			const buildPrompt = async () => {
				const fallbackPrompt = await buildToolApprovalPromptText(
					this.tool,
					privateApproval ? observableArgs : resolvedArgs,
					{
						reason: sanitizedReason,
						appendix: safetyAppendix,
						folder: offersFolder ? request.covering_folder : undefined,
					},
				);
				preparedPrompt = preparePermissionPrompt(
					privateApproval
						? decision.prompt
							? { ...decision.prompt, cacheable: false, options: [] }
							: undefined
						: decision.prompt,
					{
						full: fallbackPrompt.full,
						compact: fallbackPrompt.compact,
						sanitizeText: secrets?.sanitizeText,
					},
				);
				return preparedPrompt.approvalPrompt;
			};
			let outcome;
			let releaseApprovalWait: (() => void) | undefined;
			try {
				if (this.runner.approvalBroker) {
					outcome = await this.runner.approvalBroker.request(
						hasUI ? this.runner.getUIContext() : undefined,
						buildPrompt,
						{
							subject: {
								sessionId: context?.sessionManager?.getSessionId() ?? "",
								approvalId: crypto.randomUUID(),
								toolName: this.tool.name,
								toolCallId,
								...(context?.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
								...(sanitizedReason ? { reason: sanitizedReason } : {}),
								approvalMode,
								safetyChecks,
							},
							answerable:
								hasUI && !safetyChecks && decision.source !== "restriction" && decision.source !== "error",
							...(signal ? { signal } : {}),
							...(secrets && { sanitizeText: secrets.sanitizeText }),
							...(decision.prompt?.timeout_ms && decision.prompt.timeout_ms > 0
								? { timeout: decision.prompt.timeout_ms }
								: {}),
							onDialog: () => {
								context?.onApprovalPrompt?.();
								releaseApprovalWait = context?.awaitingApproval?.();
							},
						},
					);
				} else if (hasUI) {
					context?.onApprovalPrompt?.();
					releaseApprovalWait = context?.awaitingApproval?.();
					const promptObj = await untilAborted(signal, buildPrompt);
					const answer = await untilAborted(signal, () =>
						presentApproval(this.runner.getUIContext(), promptObj, signal, decision.prompt?.timeout_ms),
					);
					outcome = { answer, by: "local" as const };
				} else {
					outcome = { answer: { kind: "deny" as const }, by: "local" as const };
				}
			} catch (err) {
				cancelPreflight();
				throw err;
			} finally {
				releaseApprovalWait?.();
			}

			// Provider safety checks fail closed without an interactive prompt. Unlike
			// ordinary tier approval, no setting, yolo mode or extension may bypass this gate.
			if (!hasUI) {
				cancelPreflight();
				if (safetyChecks) {
					throw new Error(
						`Tool "${this.tool.name}" has pending provider safety checks but no interactive UI is available.`,
					);
				}
				if (decision.source === "restriction") {
					throw new Error(
						`Tool "${this.tool.name}" requires approval but no interactive UI available.\n` +
							`Reason: ${decision.reason}\n` +
							`A restricted folder (tools.restrictedFolders) asks in every approval mode.`,
					);
				}
				throw new Error(
					`Tool "${this.tool.name}" requires approval but no interactive UI available.\n` +
						`Options:\n` +
						`  1. Set tools.approvalMode: yolo in /settings\n` +
						`  2. Add tools.approval.${this.tool.name}: allow to config\n` +
						`  3. Use an interactive UI to approve the tool call`,
				);
			}

			const { answer, by } = outcome;
			const resolvedOutcome = preparedPrompt
				? resolvePermissionPromptOutcome(preparedPrompt, answer)
				: {
						approved: isApprovedAnswer(answer),
						timedOut: answer.kind === "timeout",
						grantsToRecord: [],
					};
			if (!resolvedOutcome.approved) {
				cancelPreflight();
				throw new Error(
					resolvedOutcome.timedOut
						? `Tool call approval timed out: ${this.tool.name}`
						: `Tool call denied by ${by === "extension" ? "extension" : "user"}: ${this.tool.name}`,
				);
			}
			if (!privateApproval && resolvedOutcome.grantsToRecord.length > 0) {
				permissionService.recordGrants(request.session_id, resolvedOutcome.grantsToRecord, approvalSettings);
			}
			if (pendingSafetyChecks.length > 0) {
				if (!context) {
					cancelPreflight();
					throw new Error("Provider safety approval context is unavailable");
				}
				context.providerSafetyApproved = true;
			}
		}

		// Execute the actual tool
		let result: AgentToolResult<TDetails, TParameters>;
		let executionError: Error | undefined;

		// Hand off the authorized tier with the settings this decision covered: BashTool's own session settings
		// (folded in above) or `approvalSettings`. BashTool applies any others' decision itself under this tier.
		let execContext = context;
		if (this.tool.name === "bash" && resolvedArgs && typeof resolvedArgs === "object") {
			const rec = resolvedArgs as Record<string, unknown>;
			const cmd = typeof rec.command === "string" ? rec.command : undefined;
			const svc = typeof rec.name === "string" && rec.name.trim().length > 0 ? rec.name.trim() : undefined;
			if (cmd !== undefined) {
				const bashAuthorization = {
					command: cmd,
					settings: bashSessionSettings ?? approvalSettings,
					serviceName: svc,
					tier: authorizedTier,
				};
				execContext = context ? { ...context, bashAuthorization } : ({ bashAuthorization } as AgentToolContext);
			}
		}
		try {
			// Name the owning session for process-wide file-mutation fallbacks and
			// expose its settings to registered tools and any fallback handlers they
			// trigger. `sdk.ts` wraps the whole tool registry with this class whenever
			// a runner exists.
			result = await this.runner.runScoped(() =>
				withFileMutationSession(this.runner.sessionId, () =>
					this.tool.execute(toolCallId, privateParams, signal, onUpdate, execContext),
				),
			);
		} catch (err) {
			executionError = toError(err);
			result = {
				content: [{ type: "text", text: executionError.message }],
				details: undefined as TDetails,
				isError: true,
			};
		}
		if (secrets) result = secrets.transformResult(result, toolName) as typeof result;
		if (!loopDispatchedToolCall) {
			const postflight = await this.runner.runToolCallPreflightAfter?.(toolCallId, result, context);
			if (postflight) result = postflight as AgentToolResult<TDetails, TParameters>;
			if (secrets) result = secrets.transformResult(result, toolName) as typeof result;
		}

		// Emit tool_result event - extensions can modify the result and error status
		if (this.runner.hasHandlers("tool_result")) {
			const resultResult = await this.runner.emitToolResult(
				{
					type: "tool_result",
					toolName: this.tool.name,
					toolCallId,
					...(context?.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
					input: normalizeToolEventInput(
						this.tool.name,
						resolveToolEventInput(this.tool, this.#observableArgs(effectiveParams, context)),
					),
					content: result.content,
					details: result.details,
					isError: !!executionError || result.isError === true,
				},
				this.#agent,
			);

			// Handler context reports into this call's sink like tool-authored
			// context: it is delivered even for a failed call (the handler saw
			// `isError`), and precedes any pending `tool_call` context.
			if (resultResult?.additionalContext !== undefined) {
				const text = resultResult.additionalContext;
				context?.addAdditionalContext?.(secrets?.sanitizeText(text) ?? text);
			}

			// `content` is present only when a handler modified the result.
			if (resultResult?.content !== undefined) {
				const modifiedContent: (TextContent | ImageContent)[] = resultResult.content;
				const modifiedDetails = (resultResult.details ?? result.details) as TDetails;

				// Effective error state: an explicit handler override wins; otherwise the
				// original execution outcome stands. This lets a handler rewrite a failed
				// call's model-visible content/details while keeping it an error, flip a
				// failure to success, or flag a success as an error.
				const effectiveError = resultResult.isError ?? !!executionError;
				if (!effectiveError && pendingAdditionalContext !== undefined) {
					context?.addAdditionalContext?.(pendingAdditionalContext);
				}

				// Return the (possibly modified) result carrying the error flag rather than
				// rethrowing the original exception. The agent loop honors
				// `AgentToolResult.isError` and surfaces it as a tool error on the wire (see
				// `coerceToolResult` in agent-loop), so replacement failure content reaches
				// the model while the call remains an error — the original exception text is
				// no longer forced through, which previously discarded the replacement.
				return {
					content: modifiedContent,
					details: modifiedDetails,
					providerMetadata: result.providerMetadata,
					...(effectiveError ? { isError: true } : {}),
					...(result.useless ? { useless: true } : {}),
					...(result.noop ? { noop: true } : {}),
				};
			}
		}

		// No extension modification
		if (executionError) {
			throw executionError;
		}
		if (result.isError !== true && pendingAdditionalContext !== undefined) {
			context?.addAdditionalContext?.(pendingAdditionalContext);
		}
		return result;
	}
}
