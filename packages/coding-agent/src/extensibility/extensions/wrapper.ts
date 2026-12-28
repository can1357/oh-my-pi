/**
 * Tool wrappers for extensions.
 */
import {
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	type ToolLoadMode,
} from "@oh-my-pi/pi-agent-core";
import type { ComputerSafetyCheck, Static, TSchema, UserContentBlock } from "@oh-my-pi/pi-ai";
import { prompt, sanitizeText, untilAborted, toError } from "@oh-my-pi/pi-utils";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { extensionTheme } from "../../ui/extensions/render-output";
import nativeDelegationTemplate from "../../prompts/tools/native-delegation.md" with { type: "text" };
import {
	type ApprovalOutcome,
	type ApprovalUI,
	approvalRestrictions,
	denyError,
	extensionAnswerable,
	recordApprovalGrant,
	buildApprovalPrompt,
	resolveApproval,
	resolveApprovalFromContext,
	sessionApprovalScope,
	truncateForPrompt,
} from "../../tools/approval";
import { getApprovalGrants } from "../../tools/approval-cache";
import { cursorCalledName } from "../../tools/context";
import { earlierCalls, earlierCallsOfMessage } from "../../tools/earlier-calls";
import { withToolApprovalScope } from "../../tools/approval-scope";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import { withFileMutationSession } from "../../tools/file-write-fallback";
import { cfgJudgmentAttemptTimeoutMs } from "../../config/model-settings";
import type { InterceptionResult } from "../../tools/bash-interceptor";
import { checkToolInterception, formatInterceptionDenyReason } from "../../tools/tool-interceptor";
import { cfgToolInterceptorEnabled, cfgToolInterceptorRules, guardedCwdOf } from "../../tools/settings";
import { applyToolCallResult, normalizeToolEventInput, resolveToolEventInput } from "../tool-event-input";
import { applyToolProxy } from "../tool-proxy";
import { ToolError } from "../../tools/tool-errors";
import { foundFilesJudge, judgesFoundFiles } from "./found-files";
import type { ExtensionRunner, ToolGuardCall } from "./runner";
import type { ExtensionAgentIdentity, RegisteredTool, SourceInfo, ToolCallEventResult } from "./types";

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
	/** Where the adapted tool came from; `source` is `"builtin"` only for a settings-gated built-in the SDK adapts. */
	get sourceInfo(): SourceInfo {
		return this.registeredTool.sourceInfo;
	}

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
				callerId: toolCallId,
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
				toolCallId,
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
		if (!secrets && !this.runner.acpToolApprovals) {
			return withToolApprovalScope(() => this.#execute(toolCallId, params, signal, onUpdate, context));
		}
		// An ACP card for a call the client never saw needs a terminal update once the call settles.
		let finishCard: ((status: "completed" | "failed") => void) | undefined;
		let failed = true;
		try {
			const result = await withToolApprovalScope(() =>
				this.#execute(
					toolCallId,
					params,
					signal,
					secrets && onUpdate
						? update => secrets.deliverUpdate(update, this.tool.name, safe => onUpdate(safe as typeof update))
						: onUpdate,
					context,
					finish => {
						finishCard = finish;
					},
				),
			);
			const delivered = secrets ? (secrets.transformResult(result, this.tool.name) as typeof result) : result;
			failed = result.isError === true;
			return delivered;
		} catch (error) {
			if (!secrets) throw error;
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
		} finally {
			finishCard?.(failed ? "failed" : "completed");
		}
	}

	#observableArgs(params: unknown, context: AgentToolContext | undefined): Record<string, unknown> {
		const args = toolEventArgs(params, context);
		return context?.toolSecrets?.sanitizeArguments(args, this.tool.name) ?? args;
	}

	async #execute(
		toolCallId: string,
		params: Static<TParameters>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<TDetails, TParameters> | undefined,
		context: AgentToolContext | undefined,
		onCardOpened?: (finish: (status: "completed" | "failed") => void) => void,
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
		const approvalSettings = context?.settings ?? this.runner.sessionSettings;
		const approvalSession = this.runner.sessionId;
		const approvalCwd = this.runner.cwd;
		const { approvalMode, userPolicies } = resolveApprovalFromContext(
			context ?? (approvalSettings ? { settings: approvalSettings } : undefined),
		);
		// `always-ask-cached` grants for this conversation, shared by the pre-check, the full gate,
		// and the record after an approval.
		const approvalGrants =
			approvalMode === "always-ask-cached"
				? getApprovalGrants(approvalSettings?.getAgentDir(), approvalSession)
				: undefined;
		const restrictions = approvalRestrictions(approvalSettings, approvalCwd);
		const secrets = context?.toolSecrets;
		const toolName = this.tool.name;
		const prepare = (input: typeof params): typeof params =>
			secrets ? (secrets.prepareArguments(input as Record<string, unknown>, toolName) as typeof params) : input;
		const originalPrivateParams = prepare(params);
		const preResolved = resolveApproval(
			this.tool,
			approvalArgs(originalPrivateParams, context),
			approvalMode,
			userPolicies,
			originalPrivateParams === params ? approvalGrants : undefined,
			restrictions,
			context,
		);
		if (preResolved.policy === "deny") {
			throw denyError(preResolved, this.tool.name);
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
		let replacementInputProvided = false;
		const cancelPreflight = (): void => {
			if (!loopDispatchedToolCall) this.runner.cancelToolCallPreflight?.(toolCallId);
		};
		const emitsLocalToolCall = !loopEmittedToolCall && this.runner.hasHandlers("tool_call");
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
					replacementInputProvided = true;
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
		// Compare against `acpApprovedArgs` before `resolveApproval` runs: `EditTool.#inspect`
		// caches a non-wire `Symbol(edit.inspection)` property on `resolvedArgs`, which
		// makes `Bun.deepEquals` return `false` even when no extension rewrote the input.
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
		const resolvedArgs = approvalArgs(privateParams, context);
		this.tool.bindApprovalTargets?.(resolvedArgs);
		const resolved = resolveApproval(
			this.tool,
			resolvedArgs,
			approvalMode,
			userPolicies,
			privateApproval ? undefined : approvalGrants,
			restrictions,
			context,
		);
		context?.toolCommandTierResolved?.(resolved.tier);
		if (resolved.policy === "deny") {
			cancelPreflight();
			throw denyError(resolved, this.tool.name);
		}
		const pendingSafetyChecks = computerSafetyChecks(context);
		// Only a prompt `always-ask-cached` itself raised can be remembered by target; provider safety
		// checks are per-call, so they never offer a grant of any kind.
		const grantable =
			!privateApproval &&
			approvalGrants !== undefined &&
			resolved.policy === "prompt" &&
			resolved.source === "mode" &&
			pendingSafetyChecks.length === 0;
		const cacheTargets = grantable ? (this.tool.approvalCacheTargets?.(resolvedArgs)?.length ?? 0) > 0 : false;
		// A prompt the approval mode raised can be approved for the rest of the session — unless the call
		// can be remembered by target instead, which keeps the grant to what it touches.
		const sessionScope =
			!privateApproval && pendingSafetyChecks.length === 0 && !cacheTargets
				? sessionApprovalScope(resolved, toolName)
				: undefined;
		const sessionApproved = sessionScope !== undefined && this.runner.hasSessionApproval(sessionScope.key);
		const approvalCheck = {
			required: pendingSafetyChecks.length > 0 || (resolved.policy === "prompt" && !acpBypass && !sessionApproved),
			reason:
				resolved.reason === undefined ? undefined : (secrets?.sanitizeText(resolved.reason) ?? resolved.reason),
		};
		const checkApprovalContext = () => {
			if (!this.runner.continuesSession(approvalSession) || approvalCwd !== this.runner.cwd) {
				// A `ToolError`, which a tool judging the files it finds passes on instead of reporting as its own failure.
				throw new ToolError("Session or working directory changed before the tool could run");
			}
		};
		const interceptorEnabled = approvalSettings ? cfgToolInterceptorEnabled.get(approvalSettings) : false;
		if (interceptorEnabled && approvalSettings && !acpBypass) {
			const aliases = [resolved.policyKey, this.tool.customWireName].filter(
				(alias): alias is string => typeof alias === "string" && alias.length > 0 && alias !== this.tool.name,
			);
			let interception: InterceptionResult;
			try {
				checkApprovalContext();
				interception = await untilAborted(signal, () =>
					checkToolInterception(this.tool.name, resolvedArgs, {
						availableTools: context?.toolNames ?? [],
						toolAliases: aliases,
						policy: approvalCheck.required ? "prompt" : "allow",
						rules: cfgToolInterceptorRules.get(approvalSettings),
						judge: () => this.runner.getJudge("tool-interceptor", approvalSettings),
						timeoutMs: cfgJudgmentAttemptTimeoutMs.get(approvalSettings),
						warnScope: approvalSettings,
						judgmentArgs: observableArgs,
						sanitizeText: secrets?.sanitizeText,
						signal,
					}),
				);
			} catch (error) {
				cancelPreflight();
				throw error;
			}
			if (interception.block) {
				cancelPreflight();
				throw denyError(
					{
						policy: "deny",
						tier: resolved.tier,
						override: true,
						source: "tool",
						reason: formatInterceptionDenyReason(interception),
						...(resolved.policyKey ? { policyKey: resolved.policyKey } : {}),
					},
					this.tool.name,
				);
			}
		}

		// Only the user's own answer in a prompt shows the call was asked for; an extension's answer does not.
		let userApproved = false;
		try {
			checkApprovalContext();
			if (approvalCheck.required) {
				if (context?.approvalUnavailable) {
					throw new Error(`Tool "${this.tool.name}" requires approval, but ${context.approvalUnavailable}.`);
				}
				const scheduledCall = context?.toolCall?.toolCalls[context.toolCall.index];
				if (
					scheduledCall?.id === toolCallId &&
					(scheduledCall.name === this.tool.name || scheduledCall.name === this.tool.customWireName)
				) {
					await untilAborted(signal, () => this.runner.waitForToolApprovalPreview(toolCallId));
					checkApprovalContext();
				}
			}
		} catch (error) {
			cancelPreflight();
			throw error;
		}

		if (approvalCheck.required) {
			const safetyChecks = pendingSafetyChecks.length > 0;
			// Cached grants (folder and persistent choices), restricted folders and provider safety checks have
			// no ACP permission options; they keep the session UI path.
			const acpApprovals =
				approvalMode !== "always-ask-cached" && resolved.source !== "restriction" && !safetyChecks
					? this.runner.acpToolApprovals
					: undefined;
			const hasUI = this.runner.hasUI() || acpApprovals !== undefined;
			// The broker reports the approval to handlers and the journal and settles it; this applies the answer.
			// Named secrets never reach the prompt, an extension or the journal: the prompt renders the observable
			// arguments and is redacted, `approvalCheck.reason` already is, and so is any resolution reason.
			let outcome: ApprovalOutcome;
			let releaseApprovalWait: (() => void) | undefined;
			try {
				const askBroker = (ui: ApprovalUI | undefined, brokerSignal: AbortSignal | undefined) => {
					if (acpApprovals) checkApprovalContext();
					return this.runner.approvalBroker.request(
						ui,
						() => {
							checkApprovalContext();
							return buildApprovalPrompt(this.tool, privateApproval ? observableArgs : resolvedArgs, {
								reason: approvalCheck.reason,
								sanitizeText: secrets?.sanitizeText,
								appendix: safetyChecks
									? [
											"Provider safety checks:",
											...safetyCheckLines(pendingSafetyChecks, secrets?.sanitizeText),
										]
									: [],
								sessionSubject: sessionScope?.subject,
								grants: cacheTargets,
								guardedCwd: approvalSettings && guardedCwdOf(approvalSettings, approvalCwd),
							});
						},
						{
							subject: {
								sessionId: context?.sessionManager?.getSessionId() ?? "",
								approvalId: crypto.randomUUID(),
								toolName: this.tool.name,
								toolCallId,
								...(context?.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
								...(approvalCheck.reason ? { reason: approvalCheck.reason } : {}),
								approvalMode,
								...(resolved.policy === "prompt" && { source: resolved.source }),
								input: normalizeToolEventInput(
									toolName,
									resolveToolEventInput(this.tool, this.#observableArgs(effectiveParams, context)),
								),
								masked: privateApproval,
								safetyChecks,
							},
							answerable: extensionAnswerable(resolved, { hasUI, safetyChecks }),
							...(brokerSignal ? { signal: brokerSignal } : {}),
							...(secrets && { sanitizeText: secrets.sanitizeText }),
							checkApproved: checkApprovalContext,
							onDialog: () => {
								checkApprovalContext();
								context?.onApprovalPrompt?.();
								releaseApprovalWait = context?.awaitingApproval?.();
							},
						},
					);
				};
				outcome = acpApprovals
					? await acpApprovals.request(
							{
								tool: this.tool,
								toolCallId,
								args: observableArgs,
								cwd: approvalCwd,
								loopDispatched: loopDispatchedToolCall && !inheritedLoopDispatch,
								replacedInput: replacementInputProvided,
								sessionGrant: sessionScope !== undefined,
								sanitizeText: secrets?.sanitizeText,
								signal,
								context,
								onCardOpened,
							},
							askBroker,
						)
					: await askBroker(hasUI ? this.runner.getUIContext() : undefined, signal);
				if (outcome.answer !== "deny") checkApprovalContext();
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
				if (resolved.source === "restriction") {
					throw new Error(
						`Tool "${this.tool.name}" requires approval but no interactive UI available.\n` +
							`Reason: ${resolved.reason}\n` +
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
			userApproved = outcome.by !== "extension";

			const { answer, by, reason } = outcome;
			if (answer === "deny") {
				cancelPreflight();
				throw new Error(
					`Tool call denied by ${by === "extension" ? "extension" : "user"}: ${this.tool.name}${reason ? `\nReason: ${reason}` : ""}`,
				);
			}
			if (answer === "session" && sessionScope) this.runner.grantSessionApproval(sessionScope.key);
			if (typeof answer === "object" && approvalGrants) {
				recordApprovalGrant(this.tool, resolvedArgs, approvalGrants, resolved.tier, answer);
			}
			if (pendingSafetyChecks.length > 0) {
				if (!context) {
					cancelPreflight();
					throw new Error("Provider safety approval context is unavailable");
				}
				context.providerSafetyApproved = true;
			}
		}

		// 3. The tool guard: rule gates judge every call; its harm judge screens only calls the user did not
		// approve themselves. A call the user just approved in a prompt (here, or in this call's ACP permission
		// dialog for the input that runs) was asked for; one an extension's approval handler answered is still
		// judged. A tool command run inside `bash` passes its own approval above, so only its own prompt counts. An
		// abort while a gate waits on its judge rejects: the call neither runs nor counts as refused.
		// The model's name for the call, which rule scopes match: a custom wire name (`apply_patch`)
		// when it used one, or the name of a Cursor call that runs another tool (`edit` for a StrReplace that
		// runs `write`). Any other call that is not the batch's own (bridged from an eval cell, or a tool
		// command under its `bash` call) has none.
		const prompted = userApproved || (acpBypass && context?.acpPrompted === true);
		const batchCall = context?.toolCall?.toolCalls[context.toolCall.index];
		const calledName =
			batchCall?.id === toolCallId &&
			(batchCall.name === this.tool.name || batchCall.name === this.tool.customWireName)
				? batchCall.name
				: cursorCalledName(context, toolCallId, this.tool);
		let refusal: string | undefined;
		let runContext = context;
		try {
			const guarded: ToolGuardCall = {
				toolCallId,
				tool: this.tool,
				args: resolvedArgs,
				judgmentArgs: observableArgs,
				sanitizeText: secrets?.sanitizeText,
				batchId: context?.origin?.batchId ?? context?.toolCall?.batchId,
				callers: context?.origin?.callers,
				tier: resolved.tier,
				prompted,
				preparatory: context?.cursorEditRead,
				name: calledName,
				// The calls of one message start together: the guard judges this one only once the earlier calls
				// that can change what it reads for it have run.
				earlier: matches => earlierCalls(context, signal, matches),
				earlierInMessage: matches => earlierCallsOfMessage(context, signal, matches),
				onTargets: judgedTargets => {
					runContext = { ...context, judgedTargets } as AgentToolContext;
				},
			};
			// An advisor or side loop brings its own guard: its refusals neither count for nor stop this session's agent.
			const check = async (call: ToolGuardCall) => {
				const refused = context?.toolGuard
					? await context.toolGuard.check(call, signal)
					: await this.runner.runToolGuard?.(call, signal);
				// The gates and the judge took time: what they allowed in one session or directory never runs in another.
				if (refused === undefined) checkApprovalContext();
				return refused;
			};
			refusal = await check(guarded);
			if (refusal === undefined && judgesFoundFiles(this.tool)) {
				runContext = {
					...runContext,
					judgeFiles: foundFilesJudge(guarded, context, this.runner.cwd, check),
				} as AgentToolContext;
			}
		} catch (err) {
			cancelPreflight();
			throw err;
		}
		if (refusal !== undefined) {
			cancelPreflight();
			throw new Error(refusal);
		}

		// 4. Extensions get the last word, on calls that nothing above refused: veto only, on their own copies of the
		// input, so what runs is still what the guard judged.
		if (this.runner.hasHandlers("tool_call_final")) {
			try {
				const veto = await this.runner.emitFinalToolCall(
					{
						type: "tool_call_final",
						toolName,
						toolCallId,
						...(context?.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
						input: normalizeToolEventInput(
							toolName,
							resolveToolEventInput(this.tool, this.#observableArgs(effectiveParams, context)),
						),
						masked: privateApproval,
					},
					signal,
					this.#agent,
				);
				if (veto?.block) throw new Error(veto.reason || "Final tool check refused execution");
				checkApprovalContext();
			} catch (error) {
				cancelPreflight();
				throw error;
			}
		}

		// Execute the actual tool
		let result: AgentToolResult<TDetails, TParameters>;
		let executionError: Error | undefined;

		try {
			// Name the owning session for process-wide file-mutation fallbacks and
			// expose its settings to registered tools and any fallback handlers they
			// trigger. `sdk.ts` wraps the whole tool registry with this class whenever
			// a runner exists.
			result = await this.runner.runScoped(() =>
				withFileMutationSession(this.runner.sessionId, () => {
					signal?.throwIfAborted();
					return this.tool.execute(toolCallId, privateParams, signal, onUpdate, runContext);
				}),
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
				const modifiedContent: UserContentBlock[] = resultResult.content;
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
