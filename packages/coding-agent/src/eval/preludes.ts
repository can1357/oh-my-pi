import type { AgentToolContext, AgentToolResult, AgentToolUpdateCallback, ToolApproval } from "@oh-my-pi/pi-agent-core";
import { isRecord, untilAborted } from "@oh-my-pi/pi-utils";
import { cfgJudgmentAttemptTimeoutMs } from "../config/model-settings";
import type { ToolSession } from "../tools";
import { cfgToolsApprovalMode } from "../tools/settings";
import {
	approvalCacheKeyForPath,
	approvalSummary,
	createAiPermissionJudge,
	executeTimeApprovalSettings,
	formatApprovalArguments,
	PermissionDeniedError,
	PermissionNudgeError,
	permissionService,
	preparePermissionPrompt,
	requestPermissionPrompt,
	resolvePermissionPromptOutcome,
	resolveToolApprovalHint,
} from "../permissions";

/** Host context supplied when an eval prelude calls back out of its language VM. */
export interface EvalPreludeContext {
	/** Live owning session; authorization is always resolved against its current preludes. */
	session: ToolSession;
	/** Tool-call-shaped identifier assigned to this individual host invocation. */
	toolCallId: string;
	/** The eval call whose cell made this invocation; journal approval records point at it, as `toolCallId` is synthetic. */
	parentToolCallId?: string;
	/** Cancellation signal for the active eval cell. */
	signal?: AbortSignal;
	/**
	 * The eval cell's `timeout` in ms, which the cell's watchdog suspends while this call runs; a call that sets
	 * no budget of its own takes this one. 0 when the cell has no timeout; absent when the call comes from no cell.
	 */
	cellTimeoutMs?: number;
	/** Ordinary agent tool context used for settings, UI, and provider metadata. */
	context?: AgentToolContext;
	/** Progress receiver shared with the active eval call. */
	onUpdate?: AgentToolUpdateCallback<unknown>;
	/**
	 * Write `text` into the calling cell's output now, ahead of the call's own result: a call that later fails,
	 * times out or loses its kernel keeps it. Absent when the call comes from no cell.
	 */
	print?: (text: string) => void;
	/**
	 * Journal what the calling cell changed so far but reports only when it ends (a Python cell's own file
	 * I/O), so a call that reads the change journal sees it. Absent when the cell has nothing deferred.
	 */
	syncFileChanges?: () => Promise<void>;
}

/** One host call of a prelude, as {@link EvalPreludeDefinition.describeCall} names and bounds it. */
export interface EvalPreludeCallInfo {
	/** The call as the cell wrote it (`tab.waitForDownload() on tab "main"`), for its stall error and a stopped cell's notice. */
	call: string;
	/**
	 * The call's own budget in ms. The eval bridge stops waiting once the call has run this long plus
	 * {@link cleanupMs}: it aborts the call and fails it inside the cell with a named error, the runtime left running.
	 * Absent: the bridge never gives up on the call.
	 */
	budgetMs?: number;
	/** How long the call may take past its budget to report and clean up after its own timeout. */
	cleanupMs?: number;
}

/**
 * A language prelude whose snippets run in eval VMs while its privileged handler
 * remains in the host process. Prelude definitions are capabilities, not tools:
 * they have no parameter schema, renderer, label, or load mode and never enter a
 * model tool inventory.
 */
export interface EvalPreludeDefinition {
	/** Stable bridge name and registration key. */
	name: string;
	/** Static Markdown documentation shown only while this prelude is enabled. */
	documentation: string;
	/**
	 * One-line listing summary, replacing the first `documentation` line; `""` lists
	 * the global by name alone. MCP eval namespaces set a model-written hint here.
	 */
	summary?: string;
	/**
	 * Render `documentation` in the eval tool description instead of linking it
	 * as an `help://eval/<name>` topic, so the first call needs no `read`.
	 */
	inlineDocumentation?: boolean;
	/**
	 * Short guide the session sends as a hidden message after the tool batch
	 * holding this prelude's first call, so the model can start without reading
	 * the `help://eval/<name>` topic (which keeps `documentation`) while the
	 * always-on tool description keeps one line. Sent again once the context no
	 * longer holds it. Sessions that cannot send it list the prelude as read-first.
	 */
	firstCallDocumentation?: string;
	/** JavaScript source installed into an ordinary JavaScript eval realm. */
	javascript: string;
	/** Python source installed into a Python eval kernel. */
	python: string;
	/** Globals owned by the snippets and removed when the prelude is replaced or disabled. */
	exports: readonly string[];
	/**
	 * Model-facing policy appended as its own system-prompt block while this
	 * prelude is advertised. Replayed by the hidden prelude notice when enabled
	 * mid-session, since the cached system prompt is not rebuilt for the toggle.
	 */
	guidance?: string;
	/** Approval tier or argument-dependent approval decision for host calls. */
	approval?: ToolApproval;
	/** Live availability predicate. Omission means enabled. */
	enabled?: () => boolean;
	/**
	 * Execute a host call outside the language VM. Omitted by preludes whose snippets
	 * only call session tools (`__omp_call_tool__`), which carry their own approval.
	 */
	invoke?(parameters: unknown, context: EvalPreludeContext): Promise<AgentToolResult<unknown>>;
	/**
	 * One-line description of a successful host call for the eval status tree
	 * (`main.goto("https://…")`). `undefined` records nothing; omit the hook
	 * when the call has nothing worth showing. Failures are recorded by the
	 * bridge regardless.
	 */
	status?(parameters: unknown, result: AgentToolResult<unknown>): string | undefined;
	/**
	 * Name and budget of one host call before it runs. `cellTimeoutMs` is the calling cell's
	 * ({@link EvalPreludeContext.cellTimeoutMs}). Omitted: calls are named after the prelude and never bounded by the bridge.
	 */
	describeCall?(parameters: unknown, cellTimeoutMs: number | undefined): EvalPreludeCallInfo;
}

/** A prelude whose snippets call back into its own host handler through `__omp_prelude__`. */
export interface HostEvalPreludeDefinition extends EvalPreludeDefinition {
	invoke(parameters: unknown, context: EvalPreludeContext): Promise<AgentToolResult<unknown>>;
}

/**
 * Resolve enabled candidates without consulting a session getter (and therefore
 * without recursion). Later definitions replace earlier definitions of the same
 * name, matching extension tool registration precedence.
 */
export function getEnabledEvalPreludes(definitions: readonly EvalPreludeDefinition[]): EvalPreludeDefinition[] {
	const enabledByName = new Map<string, EvalPreludeDefinition>();
	for (const definition of definitions) {
		if (definition.enabled?.() !== false) enabledByName.set(definition.name, definition);
	}
	return Array.from(enabledByName.values());
}

/**
 * The prelude's one-line listing summary: `summary` when set (possibly `""`), else the
 * first documentation line; undefined when undocumented.
 */
export function evalPreludeSummary(
	definition: Pick<EvalPreludeDefinition, "documentation" | "summary">,
): string | undefined {
	if (definition.summary !== undefined) return definition.summary;
	const doc = definition.documentation.trim();
	return doc ? doc.split("\n", 1)[0] : undefined;
}

/** Resolve a prelude from the session's live enabled set. Captured stale VM functions therefore fail closed. */
export function findEnabledEvalPrelude(session: ToolSession, name: string): EvalPreludeDefinition | undefined {
	const definition = session.getEvalPreludes?.().find(candidate => candidate.name === name);
	return definition?.enabled?.() === false ? undefined : definition;
}

/** Strings and comments per cell language: `#` starts a comment only in Python, `//` only in JS. */
const STRINGS_AND_COMMENTS = {
	py: /("""|''')[\s\S]*?\1|(["'])(?:\\.|(?!\2)[^\\])*\2|#.*/g,
	js: /(["'`])(?:\\.|(?!\1)[^\\])*\1|\/\/.*|\/\*[\s\S]*?\*\//g,
} as const;

/**
 * Notes each guide-bearing prelude whose global a cell's code names outside strings, comments, other objects'
 * members and object keys. A first cell often only probes the global (`browser.list?.()`, `Object.keys(browser)`):
 * no host call, so no guide would follow.
 */
export function noteEvalPreludesNamed(code: string, language: "py" | "js", session: ToolSession): void {
	if (!session.noteEvalPreludeCall) return;
	const bare = code.replace(STRINGS_AND_COMMENTS[language], '""');
	for (const definition of getEnabledEvalPreludes(session.getEvalPreludes?.() ?? [])) {
		if (!definition.firstCallDocumentation?.trim()) continue;
		const named =
			new RegExp(`(?<![\\w$./-])(?:globalThis\\s*\\.\\s*)?${definition.name}(?![\\w$/-]|\\s*:)`).test(bare) ||
			new RegExp(`\\{[^{}]*\\b${definition.name}\\s*[:,}=][^{}]*\\}\\s*=\\s*globalThis\\b`).test(bare);
		if (named) session.noteEvalPreludeCall(definition.name);
	}
}

async function approvePreludeInvocation(
	definition: EvalPreludeDefinition,
	parameters: unknown,
	context: EvalPreludeContext,
): Promise<void> {
	context.signal?.throwIfAborted();
	// Same execute-time settings as the tool wrapper: an omitted `context.context` inherits the live session
	// settings whole; one without settings keeps their restrictions and denies but asks in every mode.
	const approvalOptions = executeTimeApprovalSettings(context.context, context.session.settings);
	const settings = approvalOptions.settings;
	const realSessionId =
		(context.context?.sessionManager?.getSessionId?.() ?? context.session.getSessionId?.() ?? undefined) || undefined;
	const permissionSessionId = realSessionId ?? "__prelude__";
	const secrets = context.context?.toolSecrets;
	const sanitizeText = secrets?.sanitizeText;
	const rawArgs = parameters ?? {};
	const sanitizedArgs =
		secrets && typeof secrets.sanitizeArguments === "function"
			? isRecord(rawArgs)
				? secrets.sanitizeArguments(rawArgs, definition.name)
				: secrets.sanitizeArguments({ _: rawArgs }, definition.name)._
			: rawArgs;
	const privateApproval =
		secrets !== undefined &&
		typeof secrets.sanitizeArguments === "function" &&
		!Bun.deepEquals(sanitizedArgs, rawArgs);
	const { tier, hint } = resolveToolApprovalHint({ approval: definition.approval }, parameters, context.context);
	const judge = context.session.getJudge
		? createAiPermissionJudge(
				() => context.session.getJudge?.("tool-interceptor", settings),
				definition.name,
				sanitizedArgs,
				{
					timeoutMs: settings ? cfgJudgmentAttemptTimeoutMs.get(settings) : undefined,
					warnScope: settings,
					...(sanitizeText ? { sanitizeText } : {}),
				},
			)
		: undefined;
	const decision = await permissionService.evaluate(
		{
			session_id: permissionSessionId,
			channel: "prelude",
			subject: {
				kind: "prelude",
				name: definition.name,
				tier,
				...(hint ? { tool_hint: hint } : {}),
			},
			args: rawArgs,
			targets: [],
			restriction_paths: [{ path: approvalCacheKeyForPath(context.session.cwd), recursive: false }],
			available_tools: context.context?.toolNames ?? [],
			provider_safety_checks: [],
			has_ui: Boolean(context.context?.ui) && context.context?.hasUI !== false,
			auto_approve: context.context?.autoApprove === true,
			acp_bypass: false,
			...(privateApproval ? { private_approval: true, project_args: sanitizedArgs } : {}),
		},
		{
			...approvalOptions,
			cwd: context.session.cwd,
			judge,
			signal: context.signal,
			...(sanitizeText ? { sanitizeText } : {}),
		},
	);
	if (decision.action === "approve") return;
	if (decision.action === "deny") throw new PermissionDeniedError(decision, definition.name);
	if (decision.action === "nudge") {
		const nudgeKey = permissionService.recordDecisionNudge(permissionSessionId, decision, definition.name, settings);
		throw new PermissionNudgeError(decision, nudgeKey);
	}

	const ui = context.context?.hasUI === false ? undefined : context.context?.ui;
	const sanitizedReason =
		decision.reason === undefined ? undefined : (sanitizeText?.(decision.reason) ?? decision.reason);
	const header = [`Allow eval prelude: ${sanitizeText?.(definition.name) ?? definition.name}`];
	if (sanitizedReason) header.push(`Reason: ${sanitizedReason}`);
	const details = formatApprovalArguments(sanitizedArgs);
	const summary = approvalSummary(details);
	const fallbackFull = [...header, ...details].join("\n");
	const fallbackCompact = [...header, ...(summary ? [summary] : [])].join("\n");
	const promptSpec =
		privateApproval && decision.prompt ? { ...decision.prompt, cacheable: false, options: [] } : decision.prompt;
	const broker = context.context?.approvalBroker;
	if (broker) {
		const approvalMode =
			approvalOptions.withoutAutomaticApprovals || !settings ? "always-ask" : cfgToolsApprovalMode.get(settings);
		const prepared = preparePermissionPrompt(promptSpec, {
			full: fallbackFull,
			compact: fallbackCompact,
			...(sanitizeText ? { sanitizeText } : {}),
		});
		const { answer, by } = await untilAborted(context.signal, () =>
			broker.request(ui, async () => prepared.approvalPrompt, {
				subject: {
					sessionId: realSessionId ?? "",
					approvalId: crypto.randomUUID(),
					toolCallId: context.toolCallId,
					...(context.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
					toolName: definition.name,
					...(sanitizedReason ? { reason: sanitizedReason } : {}),
					approvalMode,
					safetyChecks: false,
				},
				answerable: ui !== undefined && decision.source !== "restriction" && decision.source !== "error",
				...(context.signal ? { signal: context.signal } : {}),
				...(sanitizeText ? { sanitizeText } : {}),
				...(prepared.timeoutMs !== undefined ? { timeout: prepared.timeoutMs } : {}),
				onDialog: () => context.context?.onApprovalPrompt?.(),
			}),
		);
		if (!ui) {
			throw new Error(
				`Eval prelude "${definition.name}" requires approval but no interactive UI is available.\n` +
					`Set tools.approval.${definition.name}: allow or use an interactive UI to approve the call.`,
			);
		}
		const outcome = resolvePermissionPromptOutcome(prepared, answer);
		if (!outcome.approved) {
			throw new Error(
				outcome.timedOut
					? `Eval prelude call approval timed out: ${definition.name}`
					: `Eval prelude call denied by ${by === "extension" ? "extension" : "user"}: ${definition.name}`,
			);
		}
		const grantsToRecord = privateApproval
			? []
			: realSessionId !== undefined
				? outcome.grantsToRecord
				: outcome.grantsToRecord.filter(g => g.scope === "persistent");
		if (grantsToRecord.length > 0) {
			permissionService.recordGrants(permissionSessionId, grantsToRecord, settings);
		}
		return;
	}
	if (!ui) {
		throw new Error(
			`Eval prelude "${definition.name}" requires approval but no interactive UI is available.\n` +
				`Set tools.approval.${definition.name}: allow or use an interactive UI to approve the call.`,
		);
	}
	context.context?.onApprovalPrompt?.();
	const outcome = await untilAborted(context.signal, () =>
		requestPermissionPrompt(ui, promptSpec, {
			full: fallbackFull,
			compact: fallbackCompact,
			signal: context.signal,
			...(sanitizeText ? { sanitizeText } : {}),
		}),
	);
	if (!outcome.approved) {
		throw new Error(
			outcome.timedOut
				? `Eval prelude call approval timed out: ${definition.name}`
				: `Eval prelude call denied by user: ${definition.name}`,
		);
	}
	const grantsToRecord = privateApproval
		? []
		: realSessionId !== undefined
			? outcome.grantsToRecord
			: outcome.grantsToRecord.filter(g => g.scope === "persistent");
	if (grantsToRecord.length > 0) {
		permissionService.recordGrants(permissionSessionId, grantsToRecord, settings);
	}
}

/**
 * Invoke a prelude through the live session registry. Authorization is resolved
 * before the handler runs and repeated when an awaited approval raced with a
 * replacement, so a disabled or replaced captured function cannot retain host
 * access under stale policy.
 */
export async function invokeEvalPrelude(
	name: string,
	parameters: unknown,
	context: EvalPreludeContext,
): Promise<AgentToolResult<unknown>> {
	context.signal?.throwIfAborted();
	let definition = findEnabledEvalPrelude(context.session, name);
	if (!definition) throw new Error(`Eval prelude "${name}" is not enabled in the current session.`);
	if (!definition.invoke) throw new Error(`Eval prelude "${name}" has no host calls.`);

	await approvePreludeInvocation(definition, parameters, context);
	context.signal?.throwIfAborted();
	const current = findEnabledEvalPrelude(context.session, name);
	if (!current) throw new Error(`Eval prelude "${name}" is not enabled in the current session.`);
	if (current !== definition) {
		definition = current;
		await approvePreludeInvocation(definition, parameters, context);
		context.signal?.throwIfAborted();
		if (findEnabledEvalPrelude(context.session, name) !== definition) {
			throw new Error(`Eval prelude "${name}" changed while authorizing the call.`);
		}
	}
	if (!definition.invoke) throw new Error(`Eval prelude "${name}" has no host calls.`);
	// Even a call that fails shows the model has reached for this prelude, so its guide is due.
	if (definition.firstCallDocumentation?.trim()) context.session.noteEvalPreludeCall?.(definition.name);
	return definition.invoke(parameters, context);
}
