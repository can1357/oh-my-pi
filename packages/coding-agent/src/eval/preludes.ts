import type { AgentToolContext, AgentToolResult, AgentToolUpdateCallback, ToolApproval } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import { untilAborted } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../tools";
import {
	type ApprovalAnswerer,
	type ApprovalMode,
	type ApprovalSubject,
	approvalRestrictions,
	denyError,
	extensionAnswerable,
	requestApproval,
	type ResolvedApproval,
	resolveApproval,
	resolveApprovalFromContext,
} from "../tools/approval";
import { pinCallContext } from "../tools/context";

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
	/** Extra doc topics served as `help://eval/<name>.<key>`; may be a lazy getter. */
	topics?: Readonly<Record<string, string>>;
	/**
	 * Short guide the session sends as a hidden message after the tool batch
	 * holding this prelude's first call, so the model can start without reading
	 * the `help://eval/<name>` topic (which keeps `documentation`) while the
	 * always-on tool description keeps one line. Sent again once the context no
	 * longer holds it. Sessions that cannot send it list the prelude as read-first.
	 */
	firstCallDocumentation?: string;
	/** The first-call guide is always nonblank; listings need not render a live getter just to check that. */
	hasFirstCallGuide?: true;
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

/** Whether a first call should trigger a guide, without rendering an unconditionally present guide. */
export function hasEvalPreludeGuide(
	definition: Pick<EvalPreludeDefinition, "firstCallDocumentation" | "hasFirstCallGuide">,
): boolean {
	return definition.hasFirstCallGuide === true || Boolean(definition.firstCallDocumentation?.trim());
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
		if (!hasEvalPreludeGuide(definition)) continue;
		const named =
			new RegExp(`(?<![\\w$./-])(?:globalThis\\s*\\.\\s*)?${definition.name}(?![\\w$/-]|\\s*:)`).test(bare) ||
			new RegExp(`\\{[^{}]*\\b${definition.name}\\s*[:,}=][^{}]*\\}\\s*=\\s*globalThis\\b`).test(bare);
		if (named) session.noteEvalPreludeCall(definition.name);
	}
}

/** The guard reads a tool's name, description and arguments; a prelude has no parameter schema to show it. */
const PRELUDE_PARAMETERS = type("unknown");

/** Resolve approval for one host call, then have the tool guard screen it unless the user approved it in its own prompt. */
async function authorizePreludeInvocation(
	definition: EvalPreludeDefinition,
	parameters: unknown,
	context: EvalPreludeContext,
): Promise<void> {
	context.signal?.throwIfAborted();
	// Fourth execute-time site: same helper as wrapper/cursor/mcp so a missing
	// context cannot silently yolo. Empty `context.context` fail-closes;
	// omitting it inherits the live session settings (schema default yolo).
	const settings = context.context?.settings ?? context.session.settings;
	const { approvalMode: mode, userPolicies: policies } = resolveApprovalFromContext(
		context.context ?? (settings ? { settings } : undefined),
	);
	const subject: ApprovalSubject = { name: definition.name };
	if (definition.approval !== undefined) subject.approval = definition.approval;
	// A prelude names no path of its own, so a restricted folder matches it by the session's directory.
	const resolved = resolveApproval(
		subject,
		parameters,
		mode,
		policies,
		undefined,
		approvalRestrictions(settings, context.session.cwd),
	);
	if (resolved.policy === "deny") throw denyError(resolved, definition.name);
	// Pinned before anyone is asked: an answer or a judgment can take long.
	const checkContext = pinCallContext(context.context?.sessionManager, () => context.session.cwd);
	// The prompt, extensions, the journal and the guard's judge get the redacted parameters; the prelude runs with the originals.
	const secrets = context.context?.toolSecrets;
	const input = secrets ? secrets.sanitizeArguments({ parameters }, definition.name).parameters : parameters;
	if (
		resolved.policy === "prompt" &&
		(await promptForPrelude(subject, resolved, mode, input, input !== parameters, context)) === "local"
	) {
		return;
	}

	// An approval or a judgment of the calling cell covers its source, not the values its variables hold here; an
	// extension's answer to the prompt above does not show the user asked for the call.
	const guard = context.context?.toolGuard;
	if (!guard) return;
	const refusal = await guard.check(
		{
			name: definition.name,
			label: definition.name,
			get description() {
				return evalPreludeSummary(definition) ?? "";
			},
			parameters: PRELUDE_PARAMETERS,
			approval: resolved.tier,
			execute: async () => {
				throw new Error(`Eval prelude "${definition.name}" runs outside the tool registry.`);
			},
		},
		parameters,
		resolved.tier,
		context.signal,
		undefined,
		input,
		context.parentToolCallId,
	);
	if (refusal !== undefined) throw new Error(refusal);
	checkContext();
}

/** Ask for one host call's approval; returns who gave it and throws when it is denied or nobody can be asked. */
async function promptForPrelude(
	subject: ApprovalSubject,
	resolved: ResolvedApproval,
	approvalMode: ApprovalMode,
	/** The parameters as shown, configured secrets masked. */
	input: unknown,
	masked: boolean,
	context: EvalPreludeContext,
): Promise<ApprovalAnswerer> {
	const ui = context.context?.hasUI === false ? undefined : context.context?.ui;
	// Through the session's broker the approval is reported like a tool's (events and journal) and an extension
	// may answer it; a context without one (no extension runner) shows the dialog alone.
	const broker = context.context?.approvalBroker;
	const secrets = context.context?.toolSecrets;
	const requestReason = resolved.reason && (secrets?.sanitizeText(resolved.reason) ?? resolved.reason);
	const { answer, by, reason } = await untilAborted(context.signal, () =>
		requestApproval(ui, subject, input, {
			reason: requestReason,
			sanitizeText: secrets?.sanitizeText,
			signal: context.signal,
			broker: broker
				? {
						broker,
						subject: {
							sessionId: context.session.getSessionId?.() ?? "",
							approvalId: crypto.randomUUID(),
							toolCallId: context.toolCallId,
							...(context.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
							toolName: subject.name,
							...(requestReason ? { reason: requestReason } : {}),
							approvalMode,
							source: resolved.source,
							input,
							masked,
							safetyChecks: false,
						},
						answerable: extensionAnswerable(resolved, { hasUI: ui !== undefined, safetyChecks: false }),
					}
				: null,
		}),
	);
	if (!ui) {
		throw new Error(
			`Eval prelude "${subject.name}" requires approval but no interactive UI is available.\n` +
				`Set tools.approval.${subject.name}: allow or use an interactive UI to approve the call.`,
		);
	}
	if (answer === "deny") {
		throw new Error(
			`Eval prelude call denied by ${by === "extension" ? "extension" : "user"}: ${subject.name}${reason ? `\nReason: ${reason}` : ""}`,
		);
	}
	return by;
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

	await authorizePreludeInvocation(definition, parameters, context);
	context.signal?.throwIfAborted();
	const current = findEnabledEvalPrelude(context.session, name);
	if (!current) throw new Error(`Eval prelude "${name}" is not enabled in the current session.`);
	if (current !== definition) {
		definition = current;
		await authorizePreludeInvocation(definition, parameters, context);
		context.signal?.throwIfAborted();
		if (findEnabledEvalPrelude(context.session, name) !== definition) {
			throw new Error(`Eval prelude "${name}" changed while authorizing the call.`);
		}
	}
	if (!definition.invoke) throw new Error(`Eval prelude "${name}" has no host calls.`);
	// Even a call that fails shows the model has reached for this prelude, so its guide is due.
	if (hasEvalPreludeGuide(definition)) context.session.noteEvalPreludeCall?.(definition.name);
	return definition.invoke(parameters, context);
}
