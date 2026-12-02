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
import type { ComputerSafetyCheck, ImageContent, Static, TextContent, TSchema } from "@oh-my-pi/pi-ai";
import { prompt, sanitizeText, untilAborted, toError } from "@oh-my-pi/pi-utils";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { extensionTheme } from "../../ui/extensions/render-output";
import nativeDelegationTemplate from "../../prompts/tools/native-delegation.md" with { type: "text" };
import {
	approvalRestrictions,
	denyError,
	recordApprovalGrant,
	buildApprovalPrompt,
	presentApproval,
	resolveApproval,
	resolveApprovalFromContext,
	sessionApprovalScope,
	truncateForPrompt,
} from "../../tools/approval";
import { getApprovalGrants } from "../../tools/approval-cache";
import { withToolApprovalScope } from "../../tools/approval-scope";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import { withFileMutationSession } from "../../tools/file-write-fallback";
import { cfgJudgmentAttemptTimeoutMs } from "../../config/model-settings";
import type { InterceptionResult } from "../../tools/bash-interceptor";
import { checkToolInterception, formatInterceptionDenyReason } from "../../tools/tool-interceptor";
import { cfgToolInterceptorEnabled, cfgToolInterceptorRules } from "../../tools/settings";
import { applyToolCallResult, normalizeToolEventInput, resolveToolEventInput } from "../tool-event-input";
import { recordToolApprovalRequested, recordToolApprovalResolved } from "../../session/tool-approval-records";
import { applyToolProxy } from "../tool-proxy";
import type { ExtensionAskChannel } from "./pending-interactions";
import type { ExtensionRunner } from "./runner";
import type {
	ExtensionAgentIdentity,
	ExtensionApprovalAnswer,
	ExtensionApprovalPrompt,
	RegisteredTool,
	ToolApprovalRequestedEvent,
	ToolCallEventResult,
} from "./types";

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
					{ expanded: options.expanded, isPartial: options.isPartial, spinnerFrame: options.spinnerFrame },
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

function safetyCheckLines(checks: readonly ComputerSafetyCheck[]): string[] {
	return checks.map((check, index) => {
		const value = check.message || check.code || check.id;
		return `${index + 1}. ${approvalData(value)}`;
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

	/** Offers an `ask` form to extensions: pending before `ask_requested` runs, so a handler can answer at once. */
	get #askChannel(): ExtensionAskChannel {
		const runner = this.runner;
		return {
			async open(event, accept, signal) {
				const pending = runner.pendingInteractions.openAsk(event, accept, signal);
				if (runner.hasHandlers("ask_requested")) {
					try {
						// `ask_requested` releases on `signal`: a handler awaiting remote work never holds an aborted ask open.
						await runner.emit({ ...event, signal });
					} catch (err) {
						pending.close();
						throw err;
					}
				}
				return pending;
			},
			async resolved(event) {
				if (runner.hasHandlers("ask_resolved")) await runner.emit(event);
			},
		};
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
		return withToolApprovalScope(() => this.#execute(toolCallId, params, signal, onUpdate, context));
	}

	async #execute(
		toolCallId: string,
		params: Static<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails, TParameters>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<TDetails, TParameters>> {
		// The agent loop emits `tool_call` at arg-prep time (session
		// `beforeToolCall` wiring) so a handler revision lands before concurrency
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
		const { approvalMode, userPolicies } = resolveApprovalFromContext(
			context ?? (approvalSettings ? { settings: approvalSettings } : undefined),
		);
		// `always-ask-cached` grants for this conversation, shared by the pre-check, the full gate,
		// and the record after an approval.
		const approvalGrants =
			approvalMode === "always-ask-cached"
				? getApprovalGrants(approvalSettings?.getAgentDir(), this.runner.sessionId)
				: undefined;
		const restrictions = approvalRestrictions(approvalSettings, this.runner.cwd);
		const preResolved = resolveApproval(
			this.tool,
			approvalArgs(params, context),
			approvalMode,
			userPolicies,
			approvalGrants,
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
		const cancelPreflight = (): void => {
			if (!loopDispatchedToolCall) this.runner.cancelToolCallPreflight?.(toolCallId);
		};
		if (!loopEmittedToolCall && this.runner.hasHandlers("tool_call")) {
			try {
				const callResult = (await this.runner.emitToolCall(
					{
						type: "tool_call",
						toolName: this.tool.name,
						toolCallId,
						...(context?.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
						input: normalizeToolEventInput(
							this.tool.name,
							resolveToolEventInput(this.tool, toolEventArgs(params, context)),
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
				pendingAdditionalContext = applied.additionalContext;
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
				effectiveParams,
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
		const acpBypass =
			context !== undefined &&
			Object.hasOwn(context, "acpApprovedArgs") &&
			Bun.deepEquals(effectiveParams, context.acpApprovedArgs);
		const resolvedArgs = approvalArgs(effectiveParams, context);
		this.tool.bindApprovalTargets?.(resolvedArgs);
		const resolved = resolveApproval(
			this.tool,
			resolvedArgs,
			approvalMode,
			userPolicies,
			approvalGrants,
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
			approvalGrants !== undefined &&
			resolved.policy === "prompt" &&
			resolved.source === "mode" &&
			pendingSafetyChecks.length === 0;
		const cacheTargets = grantable ? (this.tool.approvalCacheTargets?.(resolvedArgs)?.length ?? 0) > 0 : false;
		// A prompt the approval mode raised can be approved for the rest of the session — unless the call
		// can be remembered by target instead, which keeps the grant to what it touches.
		const sessionScope =
			pendingSafetyChecks.length === 0 && !cacheTargets ? sessionApprovalScope(resolved, this.tool.name) : undefined;
		const sessionApproved = sessionScope !== undefined && this.runner.hasSessionApproval(sessionScope.key);
		const approvalCheck = {
			required: pendingSafetyChecks.length > 0 || (resolved.policy === "prompt" && !acpBypass && !sessionApproved),
			reason: resolved.reason,
		};
		const interceptorEnabled = approvalSettings ? cfgToolInterceptorEnabled.get(approvalSettings) : false;
		if (interceptorEnabled && approvalSettings && !acpBypass) {
			const aliases = [resolved.policyKey, this.tool.customWireName].filter(
				(alias): alias is string => typeof alias === "string" && alias.length > 0 && alias !== this.tool.name,
			);
			let interception: InterceptionResult;
			try {
				interception = await untilAborted(signal, () =>
					checkToolInterception(this.tool.name, resolvedArgs, {
						availableTools: context?.toolNames ?? [],
						toolAliases: aliases,
						policy: approvalCheck.required ? "prompt" : "allow",
						rules: cfgToolInterceptorRules.get(approvalSettings),
						judge: () => this.runner.getJudge("tool-interceptor", approvalSettings),
						timeoutMs: cfgJudgmentAttemptTimeoutMs.get(approvalSettings),
						warnScope: approvalSettings,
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

		if (approvalCheck.required) {
			const scheduledCall = context?.toolCall?.toolCalls[context.toolCall.index];
			if (
				scheduledCall?.id === toolCallId &&
				(scheduledCall.name === this.tool.name || scheduledCall.name === this.tool.customWireName)
			) {
				await untilAborted(signal, () => this.runner.waitForToolApprovalPreview(toolCallId));
			}

			// The prompt is built first: a tool's `formatApprovalDetails` may throw, or the call may abort while a
			// directory grant's folder is listed; then no approval was requested, so nothing is recorded or
			// reported and the preflight is cancelled.
			const safetyAppendix =
				pendingSafetyChecks.length > 0 ? ["Provider safety checks:", ...safetyCheckLines(pendingSafetyChecks)] : [];
			let approvalPrompt: ExtensionApprovalPrompt;
			try {
				approvalPrompt = await untilAborted(signal, () =>
					buildApprovalPrompt(this.tool, resolvedArgs, {
						reason: approvalCheck.reason,
						appendix: safetyAppendix,
						sessionSubject: sessionScope?.subject,
						grants: cacheTargets,
					}),
				);
			} catch (err) {
				cancelPreflight();
				throw err;
			}

			const hasApprovalHandlers =
				this.runner.hasHandlers("tool_approval_requested") || this.runner.hasHandlers("tool_approval_resolved");
			const sessionId = context?.sessionManager?.getSessionId() ?? "";
			await recordToolApprovalRequested(this.runner.approvalRecords, {
				toolCallId,
				...(context?.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
				toolName: this.tool.name,
				approvalMode,
				...(approvalCheck.reason ? { reason: approvalCheck.reason } : {}),
			});
			// An extension only races a dialog the user can see. Without a UI, for provider safety checks and for
			// a restricted folder (which yolo cannot bypass either) the host alone answers, and its policy holds.
			const answerable =
				this.runner.hasUI() && pendingSafetyChecks.length === 0 && resolved.source !== "restriction";
			const approvalId = crypto.randomUUID();
			const requestedEvent: ToolApprovalRequestedEvent = {
				type: "tool_approval_requested",
				sessionId,
				approvalId,
				toolName: this.tool.name,
				toolCallId,
				...(approvalCheck.reason ? { reason: approvalCheck.reason } : {}),
				approvalMode,
				// Handlers get their own copy: editing it (to redact, say) must not change what the host shows or accepts.
				prompt: structuredClone(approvalPrompt),
				safetyChecks: pendingSafetyChecks.length > 0,
				answerable,
				...(signal ? { signal } : {}),
			};
			// Opened before the event, so a handler can answer at once.
			// Aborting the call closes it too: a later `resolveToolApproval` gets false.
			const pending = answerable ? this.runner.pendingInteractions.openApproval(requestedEvent, signal) : undefined;

			const emitApprovalResolved = async (approved: boolean, by: "user" | "extension", reason?: string) => {
				pending?.close();
				await recordToolApprovalResolved(this.runner.approvalRecords, {
					toolCallId,
					toolName: this.tool.name,
					approved,
					...(reason ? { reason } : {}),
				});
				if (!hasApprovalHandlers) return;
				// Handlers are awaited, but an aborted call does not wait on them: they finish in the background
				// while the call takes its abort path.
				await untilAborted(
					signal,
					this.runner.emit({
						type: "tool_approval_resolved",
						sessionId,
						approvalId,
						toolName: this.tool.name,
						toolCallId,
						approved,
						...(reason ? { reason } : {}),
						by,
					}),
				).catch(error => {
					if (!signal?.aborted) throw error;
				});
			};

			if (hasApprovalHandlers) {
				try {
					// `tool_approval_requested` releases on the call's signal: a handler awaiting remote work
					// never holds an aborted call, which then takes the abort path below.
					await this.runner.emit(requestedEvent);
				} catch (err) {
					pending?.close();
					throw err;
				}
			}
			const extensionAnswer = pending?.given();

			// Provider safety checks fail closed without an interactive prompt. Unlike
			// ordinary tier approval, no setting, yolo mode or extension may bypass this gate.
			if (!this.runner.hasUI()) {
				const reason = "no interactive UI available";
				await emitApprovalResolved(false, "user", reason);
				cancelPreflight();
				if (pendingSafetyChecks.length > 0) {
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

			const uiContext = this.runner.getUIContext();
			let approved: boolean;
			let by: "user" | "extension" = "user";
			try {
				let answer: ExtensionApprovalAnswer;
				if (extensionAnswer !== undefined) {
					// Aborted while a handler ran (Esc, a session switch): the answer comes too late to run anything.
					answer = await untilAborted(signal, Promise.resolve(extensionAnswer));
					by = "extension";
					uiContext.notify(`Approval for ${this.tool.name} answered by extension`, "info");
				} else {
					context?.onApprovalPrompt?.();
					// The call's signal closes the prompt: aborting the turn (Esc, a session switch) must not
					// wait on an approval the user can no longer see or answer. An extension's answer closes it too.
					const dialogClose = new AbortController();
					const dialogSignal = signal ? AbortSignal.any([signal, dialogClose.signal]) : dialogClose.signal;
					const fromUser = untilAborted(signal, () =>
						presentApproval(uiContext, approvalPrompt, dialogSignal),
					).then(value => ({ by: "user" as const, value }));
					const fromExtension = pending?.answer.then(value => ({ by: "extension" as const, value }));
					const first = await (fromExtension ? Promise.race([fromUser, fromExtension]) : fromUser);
					if (first.by === "extension") {
						dialogClose.abort();
						// The closed dialog settles (deny or abort) with nobody to read it.
						fromUser.catch(() => {});
						// An answer that lands in the same tick as an abort must not run the call either.
						await untilAborted(signal, Promise.resolve());
						by = "extension";
						uiContext.notify(`Approval for ${this.tool.name} answered by extension`, "info");
					}
					answer = first.value;
				}
				approved = answer !== "deny";
				if (answer === "session" && sessionScope) this.runner.grantSessionApproval(sessionScope.key);
				if (typeof answer === "object" && approvalGrants) {
					recordApprovalGrant(this.tool, resolvedArgs, approvalGrants, resolved.tier, answer);
				}
			} catch (err) {
				await emitApprovalResolved(false, "user", err instanceof Error ? err.message : "approval aborted");
				cancelPreflight();
				throw err;
			}
			await emitApprovalResolved(
				approved,
				by,
				approved ? undefined : by === "extension" ? "denied by extension" : "denied by user",
			);
			if (!approved) {
				cancelPreflight();
				throw new Error(
					by === "extension"
						? `Tool call denied by extension: ${this.tool.name}`
						: `Tool call denied by user: ${this.tool.name}`,
				);
			}
			// Recording the resolution and its handlers are awaited: an abort during them still stops the call.
			try {
				await untilAborted(signal, Promise.resolve());
			} catch (err) {
				cancelPreflight();
				throw err;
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

		if (context) context.extensionAsk = this.#askChannel;
		try {
			// Name the owning session for process-wide file-mutation fallbacks and
			// expose its settings to registered tools and any fallback handlers they
			// trigger. `sdk.ts` wraps the whole tool registry with this class whenever
			// a runner exists.
			result = await this.runner.runScoped(() =>
				withFileMutationSession(this.runner.sessionId, () =>
					this.tool.execute(toolCallId, effectiveParams, signal, onUpdate, context),
				),
			);
		} catch (err) {
			executionError = toError(err);
			result = {
				content: [{ type: "text", text: executionError.message }],
				details: undefined as TDetails,
			};
		}
		if (!loopDispatchedToolCall) {
			const postflight = await this.runner.runToolCallPreflightAfter?.(toolCallId, result, context);
			if (postflight) result = postflight as AgentToolResult<TDetails, TParameters>;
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
						resolveToolEventInput(this.tool, toolEventArgs(effectiveParams, context)),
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
				context?.addAdditionalContext?.(resultResult.additionalContext);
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
