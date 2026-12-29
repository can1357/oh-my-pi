/**
 * Extension runner - executes extensions and manages their lifecycle.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { EditTarget } from "@oh-my-pi/pi-natives";
import type { AcpToolApprovals } from "../../session/acp-tool-approvals";
import {
	type AgentMessage,
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	type EarlierToolCall,
	isNonBlankContext,
	joinAdditionalContext,
	type ToolTier,
} from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	CredentialDisabledEvent,
	ImageContent,
	Judge,
	Model,
	ProviderResponseMetadata,
	TextContent,
} from "@oh-my-pi/pi-ai";
import {
	clearContextHistoryIndex,
	getContextHistoryIndex,
	markPerCallContextMessage,
	setContextHistoryIndex,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { canonicalKeyId, type KeyId } from "../../config/keybindings/key-id";
import { KeybindingsManager } from "../../config/keybindings/keybindings";
import { KEYBINDINGS, type Keybinding } from "../../config/keybindings/app-keybindings";
import { appApproveKeys, appFollowUpKeys } from "../../config/keybindings/matchers";
import { isProjectTrusted, isRecord, logger } from "@oh-my-pi/pi-utils";
import { refreshShellConfigCache } from "@oh-my-pi/pi-utils/procmgr";
import { MAIN_AGENT_RULE_NAME } from "../../capability/rule";
import type { ModelRegistry } from "../../config/model-registry";
import { type Settings, withActiveSettings } from "../../config/settings";
import type { LocalProtocolOptions } from "../../internal-urls/local-protocol";
import type { MemoryRuntimeContext } from "../../memory-backend";
import type { ComposerShape } from "../../ui/styles/composer/shapes";
import type { SendUserMessageOptions } from "../../session/agent-session";
import { MAIN_AGENT_ID } from "../../registry/agent-registry";
import type { SessionManager } from "../../session/session-manager";
import type { ApprovalRecordSink } from "../../session/tool-approval-records";
import { ApprovalBroker, type ApprovalMode, resolveToolTier } from "../../tools/approval";
import { cursorCalledName, messageEarlierSettled, nestedCallOrigin } from "../../tools/context";
import { earlierCalls, earlierCallsOfMessage, findsTargets } from "../../tools/earlier-calls";
import { addFileDeleteFallback, addFileWriteFallback } from "../../tools/file-write-fallback";
import type { BranchHandler, NavigateTreeHandler, NewSessionHandler } from "../session-handler-types";
import {
	accumulateToolCallResult,
	buildAggregatedToolCallResult,
	dropMalformedContextMessages,
} from "../shared-events";
import { readonlySkillCopy, type Skill } from "../skills";
import { startExtensionAgent } from "./agent-run";
import { startExtensionJob } from "./async-jobs";
import { aggregateExtensionFlags } from "./flags";
import { ToolError } from "../../tools/tool-errors";
import { foundFilesJudge, judgesFoundFiles } from "./found-files";
import { ManagedTimers } from "./managed-timers";
import { createExtensionModelQuery } from "./model-api";
import { trackUserWaits, type UserWaitTracker } from "./user-wait";
import { sanitizeDisplayLine } from "../inventory/display-text";
import type { TodoApplyOutcome, TodoPhase } from "../../tools/details/todo";
import { extensionLinkClicksAvailable } from "./link-clicks";
import { createNoOpUIContext } from "./noop-ui-context";
import {
	notifyTranscriptPresentersChanged,
	readTranscriptPresentation,
} from "../../session/transcript/transcript-presentation";
import type {
	AfterProviderResponseEvent,
	AssistantMessageRewriteEvent,
	AssistantMessageRewriteResult,
	AssistantTextRenderer,
	AssistantThinkingRenderer,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeProviderRequestEvent,
	BeforeProviderRequestEventResult,
	BeforeSubagentSpawnEvent,
	BeforeSubagentSpawnEventResult,
	CompactOptions,
	ContextBreakdown,
	ContextEvent,
	ContextEventResult,
	ContextUsage,
	Extension,
	ExtensionActions,
	ExtensionAgentIdentity,
	ExtensionAsyncJobAccess,
	ExtensionAnnotationsAPI,
	ExtensionAnnotationsFactory,
	ExtensionCommandContext,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionError,
	ExtensionEvent,
	ExtensionFlag,
	ExtensionMode,
	ExtensionRuntime,
	ExtensionShortcut,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
	InputEvent,
	InputEventResult,
	CacheWarmingAction,
	CacheWarmingDecisionEvent,
	CacheWarmingDecisionEventResult,
	LinkActivateEvent,
	McpNotificationEvent,
	MessageRenderer,
	RegisteredCommand,
	RegisteredTool,
	ResourcesDiscoverEvent,
	ResourcesDiscoverResult,
	SessionBeforeBranchResult,
	SessionBeforeCompactResult,
	SessionBeforeShutdownResult,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionCompactingResult,
	SessionStopEvent,
	SessionStopEventResult,
	ShortcutConflict,
	TodoBackendChange,
	TodoBackendDefinition,
	FinalToolCallEvent,
	ToolCallEvent,
	ToolCallEventResult,
	ToolRegistrationListener,
	ToolResultEvent,
	ToolResultEventResult,
	TranscriptPresenter,
	UserBashEvent,
	UserBashEventResult,
	UserPythonEvent,
	UserPythonEventResult,
} from "./types";
import type { ExtensionUISearchSource } from "./search-select";

import {
	cfgExtensionAssistantTextRenderers,
	cfgExtensionHandlersToolCallTimeoutMs,
	cfgExtensionTranscriptPresenters,
} from "../settings";

/** Combined result from all before_agent_start handlers */
interface BeforeAgentStartCombinedResult {
	messages?: NonNullable<BeforeAgentStartEventResult["message"]>[];
	systemPrompt?: string[];
}

export type ExtensionErrorListener = (error: ExtensionError) => void;

export interface ToolCallPreflight {
	before?: (
		toolCallId: string,
		tool: AgentTool,
		args: unknown,
		context?: AgentToolContext,
	) => Promise<{ block?: boolean; reason?: string } | undefined> | { block?: boolean; reason?: string } | undefined;
	after?: (
		toolCallId: string,
		result: AgentToolResult,
		context?: AgentToolContext,
	) => Promise<AgentToolResult | undefined> | AgentToolResult | undefined;
	cancel?: (toolCallId: string) => void;
	judge?: (purpose: string, settings?: Settings) => Judge | undefined;
}

/** A call the approval gate allowed, with the arguments that will run. */
export interface ToolGuardCall {
	toolCallId: string;
	tool: AgentTool;
	/** The arguments that run, secrets restored; only local checks read them. */
	args: unknown;
	/** What a judge may see of `args`, configured secrets masked; `args` when unset. */
	judgmentArgs?: unknown;
	/** Masks configured secrets in other text a judge is shown about the call; unset when there are none. */
	sanitizeText?: (text: string) => string;
	/**
	 * Groups calls the model sent before it saw any of their results: the parallel calls of one message, with every
	 * call they make in turn (an `eval` cell's, the tool commands of a `bash` call).
	 */
	batchId?: string;
	/** The calls this one runs for, outermost first; unset for a call the model sent itself. */
	callers?: readonly string[];
	tier: ToolTier;
	/** The user approved this call in a prompt. */
	prompted?: boolean;
	/** Rule gates do not judge this call: a host call of an `eval` cell, which they judge as part of the cell. */
	ungated?: boolean;
	/**
	 * The call only prepares another one that the guard judges as the same call of the model's (the read of a Cursor
	 * StrReplace, before its write): a refusal counts, but letting it through ends no run of refusals.
	 */
	preparatory?: boolean;
	/**
	 * The name the model called the tool by: `tool.name`, its custom wire name `apply_patch`, or for a Cursor call
	 * that runs another tool the name it is recorded under (`edit` for a StrReplace that runs `write`). Unset for a
	 * call that is not the model's own (bridged from an eval cell), which may have used either of the tool's names.
	 */
	name?: string;
	/** Waits for the batch's earlier calls `matches` accepts, as the tool itself does: a bridged call waits for none. */
	earlier?: (matches: (call: EarlierToolCall) => boolean) => Promise<void> | undefined;
	/** `earlier` that a bridged call, or one Cursor runs, also makes: for the calls before the model's own call. */
	earlierInMessage?: ToolGuardCall["earlier"];
	/**
	 * Finds what the gate judges in place of the call's own tool and arguments, or undefined for nothing to judge, or
	 * the `refusal` of a call the gate cannot judge; it reads the disk, so it is called only when a gate rule can cover
	 * the tool.
	 */
	findJudged?: () => Promise<Pick<ToolGuardCall, "tool" | "args" | "judgmentArgs"> | { refusal: string } | undefined>;
	/** Told the files the gate judged the call on; the call must then run with them as its `judgedTargets`. */
	onTargets?: (targets: EditTarget[]) => void;
}

/**
 * Screens a call the approval gate allowed. Returns the refusal shown to the model in place of the
 * result, or undefined to run the call.
 */
export interface ToolCallGuard {
	check(call: ToolGuardCall, signal?: AbortSignal): Promise<string | undefined>;
}

export const EXTENSION_HANDLER_TIMEOUT_MS = 30_000;
let extensionHandlerTimeoutMs = EXTENSION_HANDLER_TIMEOUT_MS;

function throwUnsupportedServiceTierAction(): never {
	throw new Error("This extension host does not support service-tier actions");
}

export function testSetExtensionHandlerTimeoutMs(timeoutMs: number): void {
	extensionHandlerTimeoutMs = timeoutMs;
}

function normalizeHandlerTimeout(timeoutMs: number): number {
	return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : EXTENSION_HANDLER_TIMEOUT_MS;
}

/**
 * Dedicated cap for `session_shutdown` handlers. The generic 30s budget is
 * appropriate for events extensions can observe (e.g. `session_start`,
 * `before_provider_request`), but `session_shutdown` is fire-and-forget
 * teardown — extensions receive no result and the user has already asked to
 * leave. A hung handler (e.g. an extension waiting on a stuck IPC pipe to a
 * companion app) MUST NOT hold Ctrl+C / `/exit` hostage for the full window.
 * See issue #2600.
 */
export const SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS = 2_000;
let sessionShutdownHandlerTimeoutMs = SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS;

export function testSetSessionShutdownHandlerTimeoutMs(timeoutMs: number): void {
	sessionShutdownHandlerTimeoutMs = timeoutMs;
}

/** Per-event handler budget. Defaults to the generic cap; `session_shutdown`
 *  uses its own short cap so teardown stays prompt. */
function handlerTimeoutForEvent(eventType: string): number {
	return eventType === "session_shutdown" ? sessionShutdownHandlerTimeoutMs : extensionHandlerTimeoutMs;
}

const EXTENSION_HANDLER_TIMEOUT = Symbol("extensionHandlerTimeout");
const EXTENSION_HANDLER_ABORTED = Symbol("extensionHandlerAborted");

/** Events after which the session file and id may differ from what child shells last saw. */
const SESSION_IDENTITY_EVENTS: Record<string, true> = {
	session_start: true,
	session_switch: true,
	session_branch: true,
};

/**
 * Cancellable pre-events. Each may veto its operation, so — like `tool_call` —
 * each is a gate whose handlers may consult the operator: time spent in host
 * dialogs does not count against the handler budget.
 */
const SESSION_BEFORE_EVENTS: Record<string, true> = {
	session_before_switch: true,
	session_before_branch: true,
	session_before_compact: true,
	session_before_tree: true,
	session_before_shutdown: true,
};

/**
 * Events whose `signal` releases the dispatch: on abort the emitter stops
 * waiting, pending handler dialogs close, and late results are dropped. Other
 * events' signals (`session_before_compact`, `session_before_tree`) are
 * cooperative: handlers should honor them, but their operation still awaits
 * the handlers so nothing runs alongside a handler that ignores the abort.
 */
const RELEASING_SIGNAL_EVENTS: Record<string, true> = {
	tool_approval_requested: true,
	session_stop: true,
	session_before_shutdown: true,
};

interface HandlerTimeoutBudget {
	pause(): void;
	resume(): void;
}

function attachHandlerSignal(
	dialogOptions: ExtensionUIDialogOptions | undefined,
	handlerSignal: AbortSignal,
): ExtensionUIDialogOptions {
	if (!dialogOptions) return { signal: handlerSignal };
	if (!dialogOptions.signal) return { ...dialogOptions, signal: handlerSignal };
	if (dialogOptions.signal === handlerSignal) return dialogOptions;
	return { ...dialogOptions, signal: AbortSignal.any([dialogOptions.signal, handlerSignal]) };
}

function createHandlerUIContext(
	ui: ExtensionUIContext,
	handlerSignal: AbortSignal,
	timeoutBudget?: HandlerTimeoutBudget,
): ExtensionUIContext {
	const askDialog = ui.askDialog;
	const formDialog = ui.formDialog;
	const declinableFormDialog = ui.declinableFormDialog;
	const approve = ui.approve;
	const runDialog = async <T>(dialog: () => Promise<T>): Promise<T> => {
		timeoutBudget?.pause();
		try {
			return await dialog();
		} finally {
			timeoutBudget?.resume();
		}
	};
	const dialogMethods = {
		select: (title, options, dialogOptions) =>
			runDialog(() => ui.select(title, options, attachHandlerSignal(dialogOptions, handlerSignal))),
		// A method call keeps `searchSelect` generic (`.call` would erase its type parameter).
		searchSelect: ui.searchSelect
			? <T>(title: string, source: ExtensionUISearchSource<T>, dialogOptions?: ExtensionUIDialogOptions) =>
					runDialog(async () =>
						ui.searchSelect?.(title, source, attachHandlerSignal(dialogOptions, handlerSignal)),
					)
			: undefined,
		confirm: (title, message, dialogOptions) =>
			runDialog(() => ui.confirm(title, message, attachHandlerSignal(dialogOptions, handlerSignal))),
		input: (title, placeholder, dialogOptions) =>
			runDialog(() => ui.input(title, placeholder, attachHandlerSignal(dialogOptions, handlerSignal))),
		askDialog: askDialog
			? (questions, dialogOptions) =>
					runDialog(() => askDialog.call(ui, questions, attachHandlerSignal(dialogOptions, handlerSignal)))
			: undefined,
		formDialog: formDialog
			? (html, dialogOptions) =>
					runDialog(() => formDialog.call(ui, html, attachHandlerSignal(dialogOptions, handlerSignal)))
			: undefined,
		declinableFormDialog: declinableFormDialog
			? (html, dialogOptions) =>
					runDialog(() => declinableFormDialog.call(ui, html, attachHandlerSignal(dialogOptions, handlerSignal)))
			: undefined,
		approve: approve
			? (prompt, dialogOptions) =>
					runDialog(() => approve.call(ui, prompt, attachHandlerSignal(dialogOptions, handlerSignal)))
			: undefined,
		custom: async (factory, options) => {
			let customSettled = false;
			let componentReady = false;
			try {
				return await ui.custom(
					async (...args) => {
						const component = await factory(...args);
						if (!customSettled) {
							timeoutBudget?.pause();
							componentReady = true;
						}
						return component;
					},
					{
						...options,
						signal: options?.signal ? AbortSignal.any([options.signal, handlerSignal]) : handlerSignal,
					},
				);
			} finally {
				customSettled = true;
				if (componentReady) timeoutBudget?.resume();
			}
		},
		editor: (title, prefill, dialogOptions, editorOptions) =>
			runDialog(() => ui.editor(title, prefill, attachHandlerSignal(dialogOptions, handlerSignal), editorOptions)),
	} satisfies Pick<
		ExtensionUIContext,
		| "select"
		| "searchSelect"
		| "confirm"
		| "input"
		| "askDialog"
		| "formDialog"
		| "declinableFormDialog"
		| "approve"
		| "custom"
		| "editor"
	>;
	const delegatedMethods = new Map<PropertyKey, unknown>();

	return new Proxy(ui, {
		get(target, property) {
			if (Object.hasOwn(dialogMethods, property)) {
				return Reflect.get(dialogMethods, property, dialogMethods);
			}
			const cached = delegatedMethods.get(property);
			if (cached) return cached;
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const delegated: unknown = value.bind(target);
			delegatedMethods.set(property, delegated);
			return delegated;
		},
	});
}

/**
 * Scope `ctx` to a single handler run without spreading it: `{ ...ctx }` would
 * snapshot live accessors (notably the `model` getter), so a handler calling
 * `pi.setModel()` and then reading `ctx.model` would see a stale model.
 * Prototype delegation keeps every getter live while overriding `ui`.
 */
function createHandlerContext(
	ctx: ExtensionContext,
	ui: ExtensionUIContext,
	handlerSignal: AbortSignal,
	timeoutBudget?: HandlerTimeoutBudget,
): ExtensionContext {
	const scoped: ExtensionContext = Object.create(ctx);
	Object.defineProperty(scoped, "ui", {
		value: createHandlerUIContext(ui, handlerSignal, timeoutBudget),
		enumerable: true,
		configurable: true,
	});
	return scoped;
}

/**
 * Race `work` against a `timeoutMs` budget and optional cancellation signal,
 * clearing the timer and abort listener as soon as one branch settles.
 *
 * We deliberately avoid `Bun.sleep(timeoutMs).then(...)` here: that leaves an
 * uncancellable timer registered with the event loop, so every successful
 * handler race leaks a timer that keeps the process alive until the deadline
 * fires — up to the default 30s cap, which stalls non-interactive CLI exit
 * after any subscribed `tool_call`/`tool_result` handler runs (issue #3948
 * review, `chatgpt-codex-connector[bot]`). `setTimeout` returns a handle we
 * can `clearTimeout` on the winning branch.
 */
async function raceHandlerWithTimeout<T>(
	work: (handlerSignal: AbortSignal, timeoutBudget: HandlerTimeoutBudget) => Promise<T> | T,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<T | typeof EXTENSION_HANDLER_TIMEOUT | typeof EXTENSION_HANDLER_ABORTED> {
	if (signal?.aborted) return EXTENSION_HANDLER_ABORTED;

	const timeoutController = new AbortController();
	const handlerSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
	const { promise: interruptPromise, resolve: resolveInterrupt } = Promise.withResolvers<
		typeof EXTENSION_HANDLER_TIMEOUT | typeof EXTENSION_HANDLER_ABORTED
	>();
	const onAbort = () => resolveInterrupt(EXTENSION_HANDLER_ABORTED);
	signal?.addEventListener("abort", onAbort, { once: true });
	let timer: Timer | undefined;
	let remainingMs = timeoutMs;
	let activeSince = performance.now();
	let pauseDepth = 0;
	let settled = false;
	const clearTimer = () => {
		if (timer === undefined) return;
		clearTimeout(timer);
		timer = undefined;
	};
	const expire = () => {
		if (settled) return;
		settled = true;
		clearTimer();
		timeoutController.abort(new DOMException(`Handler timed out after ${timeoutMs}ms`, "TimeoutError"));
		resolveInterrupt(EXTENSION_HANDLER_TIMEOUT);
	};
	const armTimer = () => {
		if (settled || pauseDepth > 0) return;
		activeSince = performance.now();
		timer = setTimeout(expire, Math.max(0, remainingMs));
	};
	const settle = () => {
		if (settled) return;
		settled = true;
		clearTimer();
	};
	const timeoutBudget: HandlerTimeoutBudget = {
		pause: () => {
			if (settled) return;
			pauseDepth++;
			if (pauseDepth !== 1) return;
			remainingMs = Math.max(0, remainingMs - (performance.now() - activeSince));
			clearTimer();
			if (remainingMs <= 0) expire();
		},
		resume: () => {
			if (settled || pauseDepth === 0) return;
			pauseDepth--;
			if (pauseDepth === 0) armTimer();
		},
	};
	armTimer();
	try {
		if (signal?.aborted) return EXTENSION_HANDLER_ABORTED;
		const workPromise = Promise.resolve(work(handlerSignal, timeoutBudget));
		const result = await Promise.race([workPromise, interruptPromise]);
		if (result === EXTENSION_HANDLER_TIMEOUT) {
			await Promise.race([
				workPromise.then(
					() => undefined,
					() => undefined,
				),
				Bun.sleep(0),
			]);
		}
		return result;
	} finally {
		settle();
		signal?.removeEventListener("abort", onAbort);
	}
}

/**
 * Wait for an extension's earlier deliveries until `deadline` (a
 * `performance.now()` instant). Resolves `false` when the deadline passes or
 * `signal` aborts first; an already-settled `ready` wins even at a past deadline.
 */
async function awaitDeliveryTurn(ready: Promise<void>, deadline: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return false;
	const { promise: expired, resolve } = Promise.withResolvers<boolean>();
	const timer = setTimeout(resolve, Math.max(0, deadline - performance.now()), false);
	const onAbort = () => resolve(false);
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([ready.then(() => true), expired]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

const MAX_PENDING_CREDENTIAL_DISABLED = 32;

/**
 * Buffer cap for `mcp_notification` events received before {@link ExtensionRunner.initialize}
 * has run. Sized to match the manager-side buffer in `MCPManager.NOTIFICATION_BUFFER_CAP` so
 * the two layers can't drop different amounts of the same burst — the pipe drains, or it
 * spills, but it does so consistently at both ends. Drop-oldest under pressure.
 */
const MAX_PENDING_MCP_NOTIFICATIONS = 100;

/**
 * Events handled by the generic emit() method.
 * Events with dedicated emitXxx() methods are excluded for stronger type safety.
 */
type RunnerEmitEvent = Exclude<
	ExtensionEvent,
	| ToolCallEvent
	| FinalToolCallEvent
	| ToolResultEvent
	| UserBashEvent
	| ContextEvent
	| CacheWarmingDecisionEvent
	| BeforeProviderRequestEvent
	| AfterProviderResponseEvent
	| BeforeAgentStartEvent
	| ResourcesDiscoverEvent
	| InputEvent
>;

type SessionBeforeEvent = Extract<
	RunnerEmitEvent,
	{
		type:
			| "session_before_switch"
			| "session_before_branch"
			| "session_before_compact"
			| "session_before_tree"
			| "session_before_shutdown";
	}
>;

type SessionBeforeEventResult =
	| SessionBeforeSwitchResult
	| SessionBeforeBranchResult
	| SessionBeforeCompactResult
	| SessionBeforeTreeResult
	| SessionBeforeShutdownResult;

type RunnerEmitResult<TEvent extends RunnerEmitEvent> = TEvent extends { type: "session_before_switch" }
	? SessionBeforeSwitchResult | undefined
	: TEvent extends { type: "session_before_branch" }
		? SessionBeforeBranchResult | undefined
		: TEvent extends { type: "session_before_compact" }
			? SessionBeforeCompactResult | undefined
			: TEvent extends { type: "session_before_tree" }
				? SessionBeforeTreeResult | undefined
				: TEvent extends { type: "session_before_shutdown" }
					? SessionBeforeShutdownResult | undefined
					: TEvent extends { type: "session.compacting" }
						? SessionCompactingResult | undefined
						: TEvent extends { type: "session_stop" }
							? SessionStopEventResult | undefined
							: undefined;

// Session-lifecycle handler types live once in session-handler-types (imported
// above for local use); re-exported here to keep this module's public API stable.
export type { BranchHandler, NavigateTreeHandler, NewSessionHandler };

export type SwitchSessionHandler = (sessionPath: string) => Promise<{ cancelled: boolean }>;

export type ShutdownHandler = () => void;

/**
 * Emit `session_shutdown`, dispose file-write-fallback registrations, and clear
 * timers owned by an extension runner.
 *
 * Returns whether any shutdown handlers were present. Fallback disposal and timer
 * cleanup run even when a handler fails so extension background work — and a
 * fallback bound to this session's context — cannot outlive its host.
 */
export async function emitSessionShutdownEvent(extensionRunner: ExtensionRunner | undefined): Promise<boolean> {
	if (!extensionRunner) return false;
	try {
		if (!extensionRunner.hasHandlers("session_shutdown")) return false;
		await extensionRunner.emit({
			type: "session_shutdown",
			reason: "shutdown",
		});
		return true;
	} finally {
		extensionRunner.disposeFileFallbacks();
		extensionRunner.clearManagedTimers();
		for (const extension of extensionRunner.getLoadedExtensions()) extension.disposeEvents?.();
		await extensionRunner.closeExtensionAgents();
	}
}

// A subagent's runner has no UI of its own, yet its links are picked from the interactive screen
// while its transcript is focused: answer as the interactive UI does.
const noOpUIContext = createNoOpUIContext(extensionLinkClicksAvailable);

interface ToolRegistrationScope {
	pending: Set<Promise<void>>;
	signal?: AbortSignal;
	closed: boolean;
}
type ToolRegistrationObserver = (tool: RegisteredTool, signal?: AbortSignal) => void | Promise<void>;

/** One extension's place in its delivery queue for one {@link ExtensionRunner.emit} call. */
interface DeliveryTurn {
	/** Settles once the extension has handled every earlier event; undefined when its queue was idle. */
	ready: Promise<void> | undefined;
	/** `performance.now()` instant after which the event stops waiting for earlier deliveries. */
	deadline: number;
	release: () => void;
}

/** A todo list on its way to a backend: what the session committed, for which backend and session. */
interface TodoBackendList {
	backend: string;
	sessionId: string;
	phases: TodoPhase[];
}

/** Longest a backend gets to answer `apply`; the extension handler timeout caps it further. */
const TODO_APPLY_TIMEOUT_MS = 10_000;

const NOTHING_SAVED_SUFFIX = "; nothing was saved.";
const TODO_APPLY_EVENT = "todo_backend_apply";

interface TodoApplyRequest {
	backend: string;
	change: TodoBackendChange;
	current(): TodoPhase[];
	commit(): void;
	closing(): boolean;
	/** The selected todo backend id, or undefined for native. */
	selected(): string | undefined;
	signal?: AbortSignal;
}

/** Identity reported by a session that is not a subagent and received no explicit identity. */
export const TOP_LEVEL_AGENT: ExtensionAgentIdentity = Object.freeze({
	kind: "main",
	id: MAIN_AGENT_ID,
	name: MAIN_AGENT_RULE_NAME,
	depth: 0,
});

/** `ctx.annotations` for hosts that inject no implementation: every call rejects. */
export const UNAVAILABLE_ANNOTATIONS: ExtensionAnnotationsAPI = Object.freeze({
	submit: () => Promise.reject(new Error("ctx.annotations is not available in this host.")),
	open: () => Promise.reject(new Error("ctx.annotations is not available in this host.")),
});

/** Host UI seam for attributing widgets without changing the extension's `setWidget` API. */
export interface ExtensionHostUIContext extends ExtensionUIContext {
	/** Set an editor widget attributed to a resolved extension entry path. */
	setOwnedWidget?(owner: string, key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void;
}

export interface ExtensionReloadResult {
	loaded: number;
	errors: Array<{ path: string; error: string }>;
}

/**
 * Imports what a reload will run and returns the step that binds it. Only the returned step may touch
 * the running extensions: they shut down between the two.
 */
type ExtensionReloader = () => Promise<
	() => Promise<{ extensions: Extension[]; errors: ExtensionReloadResult["errors"] }>
>;

export class ExtensionRunner {
	#uiContext: ExtensionHostUIContext;
	#ownedUi = new Map<string, ExtensionUIContext>();
	#mode: ExtensionMode = "print";
	#toolApprovalPreviewWaiter?: (toolCallId: string) => Promise<void>;
	/** Grant keys (see `sessionApprovalScope`) approved "for this session", each prefixed by the session it covers. */
	#sessionApprovals = new Set<string>();
	/** Set by the owning session while its ACP client can answer permission requests. */
	acpToolApprovals: AcpToolApprovals | undefined;
	/** Tool approvals open right now, answered by the host's dialog or by an extension, reported to handlers and the journal. */
	readonly approvalBroker = new ApprovalBroker({
		hasHandlers: type => this.hasHandlers(type),
		emit: event => this.emit(event),
		records: () => this.approvalRecords,
	});
	#trackUserWait?: UserWaitTracker;
	#errorListeners: Set<ExtensionErrorListener> = new Set();
	#getModel: () => Model | undefined = () => undefined;
	#isIdleFn: () => boolean = () => true;
	#waitForIdleFn: () => Promise<void> = async () => {};
	#abortFn: () => void = () => {};
	#hasPendingMessagesFn: () => boolean = () => false;
	#getApprovalModeFn: () => ApprovalMode | undefined = () => undefined;
	#getContextUsageFn: () => ContextUsage | undefined = () => undefined;
	#compactFn: (instructionsOrOptions?: string | CompactOptions) => Promise<void> = async () => {};
	#getSystemPromptFn: () => string[] = () => [];
	#getSkillsFn: () => readonly Skill[] = () => [];

	/** The session's skills as frozen copies: an extension can read them but never edit the records `skill://` resolves. */
	#skillsView(): readonly Readonly<Skill>[] {
		return this.#getSkillsFn().map(readonlySkillCopy);
	}
	#setSkillHiddenFn: ExtensionContextActions["setSkillHidden"] = async () => {};
	#getContextBreakdownFn: () => Promise<ContextBreakdown | undefined> = async () => undefined;
	#runEphemeralTurnFn?: ExtensionContextActions["runEphemeralTurn"];
	#startLiveFn?: ExtensionContextActions["startLive"];
	#ephemeralTurnBlocker = new AsyncLocalStorage<string | undefined>();
	#asyncJobs?: ExtensionAsyncJobAccess;
	/** Closers of `ctx.startAgent` agents that outlive their turns; run at session shutdown. */
	#agentTeardowns = new Set<() => Promise<void>>();
	#newSessionHandler: NewSessionHandler = async () => ({ cancelled: false });
	#branchHandler: BranchHandler = async () => ({ cancelled: false });
	#navigateTreeHandler: NavigateTreeHandler = async () => ({ cancelled: false });
	#switchSessionHandler: SwitchSessionHandler = async () => ({ cancelled: false });
	#reloadHandler: () => Promise<void> = async () => {};
	#shutdownHandler: ShutdownHandler = () => {};
	#resolvePlanReviewFn: NonNullable<ExtensionContextActions["resolvePlanReview"]> = () => false;
	#getPendingPlanReviewFn: NonNullable<ExtensionContextActions["getPendingPlanReview"]> = () => undefined;
	#openPlanReviewFn: NonNullable<ExtensionContextActions["openPlanReview"]> = async () => false;
	#sessionModes?: ExtensionContextActions["sessionModes"];
	#keybindings?: ExtensionContextActions["keybindings"];
	#getMemoryFn?: () => MemoryRuntimeContext | undefined;
	#createAnnotations?: ExtensionAnnotationsFactory;
	#commandDiagnostics: Array<{ type: string; message: string; path: string }> = [];
	/** Link schemes already reported as claimed by more than one extension. */
	#warnedLinkSchemes = new Set<string>();
	#toolRegistrationScope = new AsyncLocalStorage<ToolRegistrationScope>();
	#toolRegistrationBarrier: Promise<void> | undefined;
	/** Latest pending delivery per extension; see {@link #reserveDeliveryTurns}. Absent while idle. */
	#deliveryTails = new Map<Extension, Promise<void>>();
	#initialized = false;
	/** Full load order, captured on the first {@link setSuspendedExtensions} call. */
	#loadOrder: Extension[] | undefined;
	#suspendedExtensions = new Set<Extension>();
	/** Per-extension listener factories from {@link onToolRegistered}, applied to late-added extensions too. */
	#toolRegistrationSubscribers = new Set<(extension: Extension) => ToolRegistrationListener>();
	/**
	 * What each persisted history message looked like on the previous
	 * {@link emitContext} pass, keyed by the history message itself: the hash of
	 * a hook's rewrite, or `null` when no hook touched it. A hook that rewrites a
	 * message the same way every call (e.g. a stable tag prefix) leaves its bytes
	 * unchanged across requests, so that message is not per-call.
	 */
	#contextProjections = new WeakMap<AgentMessage, number | bigint | null>();
	/** History messages the `context` hooks left out of the previous {@link emitContext} pass. */
	#contextWithheld = new WeakSet<AgentMessage>();
	/** Latest `session_start` broadcast, replayed to extensions added afterwards. */
	#sessionStartEvent: RunnerEmitEvent | undefined;
	/** The newest todo list not yet handed to its backend; see {@link syncTodoBackend}. */
	#todoPending: TodoBackendList | undefined;
	/** Tail of the todo backend calls, which run one at a time. Never rejects. */
	#todoCalls: Promise<void> = Promise.resolve();
	/** A delivery is queued and has not started: a list set meanwhile goes out with it. */
	#todoQueued = false;
	/**
	 * The list the backend last took, which is not sent again, and the registration that took it:
	 * an id can pass to another extension, which has not seen that list, also when both registered
	 * one shared object. `undefined` while a call runs and after one failed, so the next list is
	 * sent whatever it holds; `"none"` until the first call, when an empty list has nothing to tell
	 * a backend.
	 */
	#todoSent: { list: TodoBackendList; extension: Extension; definition: TodoBackendDefinition } | "none" | undefined =
		"none";
	/** Set by {@link closeTodoBackend}: the session is going away and takes no more lists to its backend. */
	#todoClosed = false;
	/** Aborted when {@link closeTodoBackend} stops waiting: a call still running is given up, and its handler timer with it. */
	#todoGivenUp = new AbortController();
	/**
	 * Holders asked by `apply`, by definition, until their next list goes out: it is sent even when it
	 * equals the last one they took, since the answer may have written something else.
	 */
	#todoUnsynced = new WeakMap<TodoBackendDefinition, Set<Extension>>();
	/** The `resync` of each asked call not run yet: still deciding, or failed and waiting for its apply to settle. */
	#todoResyncs = new Set<() => void>();
	/** The selected `todo.backend` id last reported as unregistered; cleared once a selected id resolves. */
	#reportedTodoBackend: string | undefined;
	/** Selected todo backend ids whose shadowed registrations were already reported. */
	#shadowedTodoBackends = new Set<string>();
	/** Notified after {@link setSuspendedExtensions} suspends or resumes any extension. */
	#suspensionListeners = new Set<() => void>();
	/** Fail-open wrappers of transcript presenters, kept so their identity is stable. */
	#guardedPresenters = new WeakMap<TranscriptPresenter, TranscriptPresenter>();
	/** Main runner whose suspensions this runner's drawing follows; see {@link followSuspension}. */
	#suspensionParent: ExtensionRunner | undefined;
	/**
	 * Buffer for `credential_disabled` events received via {@link emitCredentialDisabled}
	 * before {@link initialize} has run. Drained through {@link emit} once initialize sets
	 * up the runtime context, so extension handlers see a populated UI/runtime context
	 * rather than the constructor's no-op default. Bounded at
	 * {@link MAX_PENDING_CREDENTIAL_DISABLED}; oldest entries are dropped under pressure.
	 */
	#pendingCredentialDisabled: CredentialDisabledEvent[] = [];

	/**
	 * Buffer for `mcp_notification` events received via {@link emitMcpNotification} before
	 * {@link initialize} has run. Two-layer race: `MCPManager` also buffers frames until
	 * its first `addNotificationListener` subscriber attaches, but the sdk.ts bridge is
	 * registered inside `createAgentSession` — BEFORE the mode controller calls
	 * `ExtensionRunner.initialize()`. Without this second buffer, the manager's drain
	 * arrives at the bridge → the bridge calls `emitMcpNotification` → the runner drops
	 * the frame because `#initialized === false`, and the frame evaporates a second time.
	 * Bounded at {@link MAX_PENDING_MCP_NOTIFICATIONS}; oldest entries are dropped under
	 * pressure. Drained in {@link initialize} once the runtime/UI context is wired.
	 */
	#pendingMcpNotifications: Array<Omit<McpNotificationEvent, "type">> = [];

	/**
	 * Timers scheduled by extensions through the sanctioned `ctx.setInterval` /
	 * `ctx.setTimeout` helpers. Callbacks run with the same isolation as handler
	 * dispatch — a throw is logged and routed through {@link onError} instead of
	 * escaping to the process `uncaughtException` handler and tearing down the
	 * whole session (issue #5664). Handles are `unref`'d and every outstanding
	 * timer is cleared on session teardown via {@link clearManagedTimers}.
	 */
	#managedTimers = new ManagedTimers((event, error, stack) =>
		this.emitError({ extensionPath: "<timer>", event, error, stack }),
	);
	/**
	 * Disposers for the trampolines installed via {@link addFileWriteFallback} and
	 * {@link addFileDeleteFallback} — one per extension per seam it registered for.
	 * Installed during {@link initialize} (after the UI/runtime context is live, so
	 * the bound handler sees a working `ctx.ui`) and drained by
	 * {@link disposeFileFallbacks} on session shutdown so a handler from a
	 * torn-down session can never fire for a later one sharing the same process.
	 *
	 * Each trampoline re-reads its extension's handler list at call time rather than
	 * closing over a snapshot, matching how `ext.handlers` is re-read on every emit,
	 * so an extension that already had a handler for that seam at `initialize` picks
	 * up later additions to it. A seam the extension registered NOTHING for gets no
	 * trampoline at all, which keeps the registry empty for a host with no fallbacks;
	 * the cost is that a first registration for that seam after `initialize` never
	 * takes effect, which is why the API documents load-time registration.
	 */
	#fileFallbackDisposers: Array<() => void> = [];
	/**
	 * Dedup markers for `tool_call` emission, keyed `${toolCallId}:${toolName}`.
	 * The agent loop emits `tool_call` at arg-prep time (before scheduling and
	 * `tool_execution_start`) via the session's `beforeToolCall` wiring; the
	 * marker tells `ExtensionToolWrapper.execute` not to emit a second event for
	 * the same dispatch. Keyed by call id + tool name because a tool command run
	 * inside a `bash` call reuses the model's toolCallId while dispatching under
	 * its own name and must still emit its own event. Bounded: markers for calls whose
	 * execute path never runs (policy deny, validation failure) would otherwise
	 * accumulate for the session's lifetime.
	 */
	#emittedToolCalls = new Set<string>();
	#loopToolCalls = new Set<string>();

	/** Records that the loop already emitted `tool_call` for this dispatch. */
	markToolCallEmitted(toolCallId: string, toolName: string): void {
		if (this.#emittedToolCalls.size >= 512) {
			const oldest = this.#emittedToolCalls.values().next().value;
			if (oldest !== undefined) this.#emittedToolCalls.delete(oldest);
		}
		this.#emittedToolCalls.add(`${toolCallId}:${toolName}`);
	}

	/** Consumes a {@link markToolCallEmitted} marker; true when the loop already emitted. */
	consumeToolCallEmitted(toolCallId: string, toolName: string): boolean {
		return this.#emittedToolCalls.delete(`${toolCallId}:${toolName}`);
	}

	/** Marks every dispatch prepared by the agent loop, independent of extension handlers. */
	markLoopToolCall(toolCallId: string, toolName: string): void {
		if (this.#loopToolCalls.size >= 512) {
			const oldest = this.#loopToolCalls.values().next().value;
			if (oldest !== undefined) this.#loopToolCalls.delete(oldest);
		}
		this.#loopToolCalls.add(`${toolCallId}:${toolName}`);
	}

	/** Clears a loop marker when pre-dispatch blocked execution before the wrapper ran. */
	clearLoopToolCall(toolCallId: string, toolName: string): void {
		this.#loopToolCalls.delete(`${toolCallId}:${toolName}`);
	}

	/** Consumes the marker for a loop dispatch; false means non-loop execution. */
	consumeLoopToolCall(toolCallId: string, toolName: string): boolean {
		return this.#loopToolCalls.delete(`${toolCallId}:${toolName}`);
	}

	/**
	 * Resolves a tool NAME to its native built-in implementation (the pre-extension-override,
	 * unwrapped tool) plus a factory for the `AgentToolContext` that native tool expects, or
	 * undefined when no native built-in of that name exists. Set by the SDK; backs same-tool
	 * `invokeTool`. The context factory is the same one the agent loop uses for tool execution, so a
	 * delegated native call sees the ordinary session tool context (ui, cwd, snapshot state, etc.).
	 */
	#nativeToolResolver?: (name: string) => { tool: AgentTool; makeContext: () => AgentToolContext } | undefined;
	#toolCallPreflight?: ToolCallPreflight;
	#toolGuard?: ToolCallGuard;
	/** Native calls tools delegated to so far. */
	#delegations = 0;

	/** Wires the native-tool resolver used by {@link invokeNativeTool}. */
	setNativeToolResolver(
		resolve: (name: string) => { tool: AgentTool; makeContext: () => AgentToolContext } | undefined,
	): void {
		this.#nativeToolResolver = resolve;
	}

	/** Wires the session's enforced approval mode into `ctx.getApprovalMode()`. */
	setApprovalModeReader(read: () => ApprovalMode): void {
		this.#getApprovalModeFn = read;
	}

	setToolCallPreflight(preflight: ToolCallPreflight | undefined): void {
		this.#toolCallPreflight = preflight;
	}

	setToolGuard(guard: ToolCallGuard | undefined): void {
		this.#toolGuard = guard;
	}

	/** The installed tool guard's refusal for an approved call; undefined when none is installed or it allows the call. */
	async runToolGuard(call: ToolGuardCall, signal?: AbortSignal): Promise<string | undefined> {
		return this.#toolGuard?.check(call, signal);
	}

	async runToolCallPreflightBefore(
		toolCallId: string,
		tool: AgentTool,
		args: unknown,
		context?: AgentToolContext,
	): Promise<{ block?: boolean; reason?: string } | undefined> {
		return this.#toolCallPreflight?.before?.(toolCallId, tool, args, context);
	}

	async runToolCallPreflightAfter(
		toolCallId: string,
		result: AgentToolResult,
		context?: AgentToolContext,
	): Promise<AgentToolResult | undefined> {
		return this.#toolCallPreflight?.after?.(toolCallId, result, context);
	}

	cancelToolCallPreflight(toolCallId: string): void {
		this.#toolCallPreflight?.cancel?.(toolCallId);
	}

	/** Whether a native built-in of `name` is available to delegate to. */
	hasNativeTool(name: string): boolean {
		return this.#nativeToolResolver?.(name) !== undefined;
	}

	/** Guidance a same-name replacement inherits from the native `name` tool it can delegate to. */
	getNativeDelegationGuidance(name: string): string {
		return this.#nativeToolResolver?.(name)?.tool.delegationGuidance ?? "";
	}

	/**
	 * Whether the native built-in of `name` must run this call itself rather than the same-name
	 * extension replacement: a `bash` line made only of session tool commands, which only the
	 * native transport host can dispatch (see {@link AgentTool.servesToolCommandLine}). False for
	 * every other call and whenever no native built-in of `name` exists.
	 */
	servesToolCommandLine(name: string, params: unknown): boolean {
		const command = isRecord(params) ? params.command : undefined;
		if (typeof command !== "string") return false;
		return this.#nativeToolResolver?.(name)?.tool.servesToolCommandLine?.(command) === true;
	}

	/**
	 * Run the native built-in of `name` with `params` and return its result — the delegation target
	 * of a same-tool `ctx.invokeTool`. Calls the unwrapped native `execute` directly with the loop's
	 * ordinary tool context, so it inherits the caller's already-granted approval (the caller is the
	 * same tool) rather than re-running the approval gate. A native tool that finds its files on disk or
	 * while it runs is still judged by the rule gates, on `params`, which the caller's own call need not
	 * show, and on the files it finds. `depth` guards a wrapper that recurses into itself; it is per call
	 * chain (threaded from the caller), not session-global, so concurrent independent delegations do not
	 * interfere.
	 */
	async invokeNativeTool<TDetails = unknown>(
		name: string,
		params: Record<string, unknown>,
		options?: {
			signal?: AbortSignal;
			onUpdate?: AgentToolUpdateCallback<TDetails>;
			depth?: number;
			/** The caller's tool call id; the native call runs under it with an `:invoke:<depth>` suffix. */
			callerId?: string;
			/**
			 * The caller tool's own context. Reused for the native call so metadata the native tool
			 * reads — `toolCall` (write/edit LSP batch flushing) and provider metadata /
			 * `providerSafetyApproved` (computer) — is preserved. Falls back to a fresh session tool
			 * context only when the caller had none.
			 */
			callerContext?: AgentToolContext;
		},
	): Promise<AgentToolResult<TDetails>> {
		const resolved = this.#nativeToolResolver?.(name);
		if (!resolved) throw new Error(`invokeTool: no native built-in named "${name}" to delegate to`);
		const depth = options?.depth ?? 0;
		if (depth >= 8) {
			throw new Error(`invokeTool: delegation depth exceeded 8 (recursive invokeTool for "${name}"?)`);
		}
		// Numbered, since one caller can delegate more than once.
		const toolCallId = `${options?.callerId ?? `invoke-${name}`}:invoke:${depth}:${++this.#delegations}`;
		let context = options?.callerContext ?? resolved.makeContext();
		if (options?.callerId !== undefined) {
			context = { ...context, origin: nestedCallOrigin(context, options.callerId) };
		}
		const findsFiles = judgesFoundFiles(resolved.tool);
		if (findsFiles || findsTargets(resolved.tool)) {
			const { origin, toolCall, toolSecrets: secrets, toolGuard } = context;
			const signal = options?.signal;
			const { sessionId, cwd } = this;
			const check = async (guarded: ToolGuardCall) => {
				const refused = toolGuard
					? await toolGuard.check(guarded, signal)
					: await this.runToolGuard(guarded, signal);
				// As in `ExtensionToolWrapper`: what the gates allowed in one session or directory never runs in another.
				if (refused === undefined && (!this.continuesSession(sessionId) || cwd !== this.cwd)) {
					throw new ToolError("Session or working directory changed before the tool could run");
				}
				return refused;
			};
			const call: ToolGuardCall = {
				toolCallId,
				tool: resolved.tool,
				name: cursorCalledName(context, options?.callerId, resolved.tool),
				args: params,
				judgmentArgs: secrets?.sanitizeArguments(params, name),
				sanitizeText: secrets?.sanitizeText,
				batchId: origin?.batchId ?? toolCall?.batchId,
				// When this call is refused, the caller passing the gates ended no row of refusals.
				callers: origin?.callers,
				tier: resolveToolTier(resolved.tool, params, context),
				// Approval and the harm guard decided on the caller's call; only rule gates judge again.
				prompted: true,
				earlier: matches => earlierCalls(context, signal, matches),
				earlierInMessage: matches => earlierCallsOfMessage(context, signal, matches),
				onTargets: judgedTargets => {
					context = { ...context, judgedTargets };
				},
			};
			const refusal = await check(call);
			if (refusal !== undefined) throw new Error(refusal);
			if (findsFiles) context = { ...context, judgeFiles: foundFilesJudge(call, context, cwd, check) };
		}
		return (await resolved.tool.execute(
			toolCallId,
			params as never,
			options?.signal,
			options?.onUpdate as never,
			context,
		)) as AgentToolResult<TDetails>;
	}

	constructor(
		private readonly extensions: Extension[],
		private readonly runtime: ExtensionRuntime,
		/** Ignored: `cwd` is always read live via the `cwd` getter below, not cached here. */
		_initialCwd: string,
		private readonly sessionManager: SessionManager,
		private readonly modelRegistry: ModelRegistry,
		getMemory?: () => MemoryRuntimeContext | undefined,
		private readonly settings?: Settings,
		private readonly localProtocolOptions?: LocalProtocolOptions,
		/** The owning session's async jobs; absent outside a session. */
		asyncJobs?: ExtensionAsyncJobAccess,
		/** Identity of the agent this runner's session runs; defaults to the top-level agent. */
		private readonly agent: ExtensionAgentIdentity = TOP_LEVEL_AGENT,
		/** Builds `ctx.annotations`; supplied by the host that wires the bundled `/annotate` command. */
		createAnnotations?: ExtensionAnnotationsFactory,
	) {
		this.#uiContext = noOpUIContext;
		this.#getMemoryFn = getMemory;
		this.#createAnnotations = createAnnotations;
		this.#asyncJobs = asyncJobs;
		this.runtime.getShortcutConflict = (shortcut, extensionPath) => this.getShortcutConflict(shortcut, extensionPath);
	}

	/**
	 * Live session directory, not a session-start snapshot: `/move`
	 * (`SessionManager.moveTo()`) relocates the owning session by updating
	 * `sessionManager`'s own `#cwd`, not a process-global. Reading it here
	 * via the getter — instead of caching the constructor-time value in a
	 * field — keeps every `ExtensionContext` built below in sync with this
	 * session's actual, current directory. Deliberately `sessionManager.getCwd()`
	 * rather than `getProjectDir()`: the latter is a single process-wide value
	 * that only the interactive TUI's `/move` handler happens to also update
	 * (`InteractiveModeContext#applyCwdChange`) — an SDK/ACP host running
	 * several concurrent sessions each with their own `cwd` (see
	 * `CreateAgentSessionOptions.cwd`) must never have one session's move
	 * leak into another's `ctx.cwd` by reading a shared global.
	 */
	get cwd(): string {
		return this.sessionManager.getCwd();
	}

	/**
	 * Stable id of the session this runner serves. Read through `sessionManager`
	 * for the same reason as {@link cwd}: it is this session's own, never a
	 * process-global, so a subagent runner reports itself and not its parent.
	 *
	 * Used to attribute a denied file write or delete to the session that issued
	 * it, since the fallback registry those handlers live in is process-wide.
	 */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Whether the live session is still the conversation that had `sessionId` ({@link SessionManager.continuesSession}). */
	continuesSession(sessionId: string): boolean {
		return this.sessionManager.continuesSession(sessionId);
	}

	/**
	 * Writer for the records the approval gate keeps in this session's file. The gate scopes its
	 * grants to this runner's session, so its records belong to that same file; the tool context
	 * only carries a read-only view.
	 */
	get approvalRecords(): ApprovalRecordSink {
		return this.sessionManager;
	}

	/**
	 * Session settings this runner was constructed with. Used when a direct
	 * `tool.execute()` omits execute-time context so approval still sees the
	 * user's configured mode (schema default `yolo`) instead of fail-closed.
	 */
	get sessionSettings(): Settings | undefined {
		return this.settings;
	}

	/**
	 * Resolve a {@link Judge} for session-owned preflight checks (`toolInterceptor`),
	 * billed to this session's usage ledger and backed by the shared judgment cache.
	 */
	getJudge(purpose = "tool-interceptor", settingsOverride?: Settings): Judge | undefined {
		return this.#toolCallPreflight?.judge?.(purpose, settingsOverride);
	}

	initialize(
		actions: ExtensionActions,
		contextActions: ExtensionContextActions,
		commandContextActions?: ExtensionCommandContextActions,
		uiContext?: ExtensionHostUIContext,
		mode: ExtensionMode = "print",
	): void {
		// Copy actions into the shared runtime (all extension APIs reference this)
		this.runtime.sendMessage = actions.sendMessage;
		this.runtime.sendUserMessage = actions.sendUserMessage;
		this.runtime.appendEntry = actions.appendEntry;
		this.runtime.getActiveTools = actions.getActiveTools;
		this.runtime.getAllTools = actions.getAllTools;
		this.runtime.setActiveTools = async toolNames => {
			const registrationBarrier = this.#toolRegistrationBarrier;
			if (registrationBarrier) await registrationBarrier;
			await actions.setActiveTools(toolNames);
		};
		this.runtime.getCommands = actions.getCommands;
		this.runtime.setModel = actions.setModel;
		this.runtime.getThinkingLevel = actions.getThinkingLevel;
		this.runtime.setThinkingLevel = actions.setThinkingLevel;
		this.runtime.getServiceTiers = actions.getServiceTiers ?? throwUnsupportedServiceTierAction;
		this.runtime.setServiceTier = actions.setServiceTier ?? throwUnsupportedServiceTierAction;
		this.runtime.getSessionName = actions.getSessionName;
		this.runtime.setSessionName = actions.setSessionName;
		this.runtime.registerProvider = (name, config, sourceId) => {
			this.modelRegistry.registerProvider(name, config, sourceId);
		};
		this.runtime.unregisterProvider = name => {
			this.modelRegistry.unregisterProvider(name);
		};

		// Context actions (required)
		this.#getModel = contextActions.getModel;
		this.#isIdleFn = contextActions.isIdle;
		this.#abortFn = contextActions.abort;
		this.#hasPendingMessagesFn = contextActions.hasPendingMessages;
		this.#shutdownHandler = contextActions.shutdown;
		if (contextActions.resolvePlanReview) this.#resolvePlanReviewFn = contextActions.resolvePlanReview;
		if (contextActions.getPendingPlanReview) this.#getPendingPlanReviewFn = contextActions.getPendingPlanReview;
		if (contextActions.openPlanReview) this.#openPlanReviewFn = contextActions.openPlanReview;
		// Assigned unconditionally: a headless rebind must not inherit a previous host's controls.
		this.#sessionModes = contextActions.sessionModes;
		this.#keybindings = contextActions.keybindings;
		this.#getContextUsageFn = contextActions.getContextUsage;
		this.#compactFn = contextActions.compact;
		this.#getSystemPromptFn = contextActions.getSystemPrompt;
		this.#getSkillsFn = contextActions.getSkills;
		this.#setSkillHiddenFn = contextActions.setSkillHidden;
		this.#getContextBreakdownFn = contextActions.getContextBreakdown ?? (async () => undefined);
		this.#runEphemeralTurnFn = contextActions.runEphemeralTurn;
		this.#startLiveFn = contextActions.startLive;

		// Command context actions (optional, only for interactive mode)
		if (commandContextActions) {
			this.#waitForIdleFn = commandContextActions.waitForIdle;
			this.#newSessionHandler = commandContextActions.newSession;
			this.#branchHandler = commandContextActions.branch;
			this.#navigateTreeHandler = commandContextActions.navigateTree;
			this.#switchSessionHandler = commandContextActions.switchSession;
			this.#reloadHandler = commandContextActions.reload;
			this.#getContextUsageFn = commandContextActions.getContextUsage;
			this.#compactFn = commandContextActions.compact;
		}

		this.#uiContext =
			uiContext && this.#trackUserWait
				? trackUserWaits(uiContext, this.#trackUserWait)
				: (uiContext ?? noOpUIContext);
		this.#ownedUi.clear();
		this.#mode = mode;
		this.#initialized = true;

		// Reinitialize without duplicating process-wide registrations. Keep
		// suspended extensions' fallbacks installed so they can resume in place.
		this.disposeFileFallbacks();
		for (const extension of this.getLoadedExtensions()) this.#installFileFallbacks(extension);

		// Drain events buffered by emitCredentialDisabled() before initialize ran. The
		// spread adds the `type` discriminator — `event` is the pi-ai shape (no `type`).
		// Deferred by one microtask so callers that register an onError listener
		// synchronously after initialize() see handler errors routed through it.
		const pending = this.#pendingCredentialDisabled.splice(0);
		queueMicrotask(() => {
			for (const event of pending) {
				this.emit({ type: "credential_disabled", ...event }).catch((error: unknown) => {
					logger.warn("credential_disabled handler threw during initialize flush", {
						provider: event.provider,
						error: error instanceof Error ? error.message : String(error),
					});
				});
			}
		});

		// Drain events buffered by emitMcpNotification() before initialize ran, using the
		// same deferred-microtask ordering as the credential-disabled drain above so any
		// onError listener registered synchronously after initialize() still catches
		// handler errors during flush.
		const pendingMcp = this.#pendingMcpNotifications.splice(0);
		queueMicrotask(() => {
			for (const event of pendingMcp) {
				this.emit({ type: "mcp_notification", ...event }).catch((error: unknown) => {
					logger.warn("mcp_notification handler threw during initialize flush", {
						server: event.server,
						method: event.method,
						error: error instanceof Error ? error.message : String(error),
					});
				});
			}
		});
	}

	/**
	 * Forward a `credential_disabled` event from `AuthStorage` to extension handlers.
	 *
	 * If {@link initialize} has not yet run, the event is buffered and replayed once
	 * initialize wires the runtime/UI context. This matters because mode controllers
	 * (interactive, RPC, ACP, print, subagent) call `initialize()` AFTER `createAgentSession`
	 * returns, but `AuthStorage` can fire `credential_disabled` during startup model probes
	 * inside `createAgentSession()`. Without deferral, extension handlers would observe
	 * `hasUI=false`, an unset model, and no-op runtime actions on exactly the headline
	 * "OAuth invalid_grant during startup" path the event was designed to surface.
	 *
	 * Always returns; never throws. Errors from handlers are routed through
	 * {@link onError} via {@link emit}'s normal isolation.
	 */
	async emitCredentialDisabled(event: CredentialDisabledEvent): Promise<void> {
		if (!this.#initialized) {
			if (this.#pendingCredentialDisabled.length >= MAX_PENDING_CREDENTIAL_DISABLED) {
				this.#pendingCredentialDisabled.shift();
			}
			this.#pendingCredentialDisabled.push(event);
			return;
		}
		await this.emit({ type: "credential_disabled", ...event });
	}

	/**
	 * Forward an MCP server notification to extension handlers.
	 *
	 * If {@link initialize} has not yet run, the notification is buffered and replayed
	 * once initialize wires the runtime/UI context. Matches the credential-disabled
	 * deferral above: the sdk.ts bridge registers `MCPManager.addNotificationListener`
	 * inside `createAgentSession` — BEFORE the mode controller calls `initialize()` on
	 * this runner — so notification frames drained by the manager (either fresh
	 * arrivals or replay from its own startup buffer) can reach us pre-init. Without
	 * this buffer they would evaporate for a second time here.
	 *
	 * Bounded at {@link MAX_PENDING_MCP_NOTIFICATIONS}; oldest entries drop under
	 * pressure. Never throws; per-handler errors are routed through {@link onError}
	 * via {@link emit}'s normal isolation.
	 */
	async emitMcpNotification(event: Omit<McpNotificationEvent, "type">): Promise<void> {
		if (!this.#initialized) {
			if (this.#pendingMcpNotifications.length >= MAX_PENDING_MCP_NOTIFICATIONS) {
				this.#pendingMcpNotifications.shift();
			}
			this.#pendingMcpNotifications.push(event);
			return;
		}
		await this.emit({ type: "mcp_notification", ...event });
	}

	/** Emits a session stop pass that can be cancelled with the active settle signal. */
	async emitSessionStop(event: Omit<SessionStopEvent, "type">): Promise<SessionStopEventResult | undefined> {
		if (event.signal.aborted) return undefined;
		return await this.emit({ type: "session_stop", ...event });
	}

	/**
	 * Asks extensions to override a prompt-cache warming decision. The last
	 * handler returning an action wins; handler failures are reported through
	 * the extension error listeners and leave the warmer's decision standing.
	 */
	async emitCacheWarmingDecision(event: CacheWarmingDecisionEvent): Promise<CacheWarmingAction> {
		let action = event.action;
		for (const ext of this.extensions) {
			const handlers = ext.handlers.get(event.type);
			if (!handlers || handlers.length === 0) continue;
			const ctx = this.createContext();
			for (const handler of handlers) {
				const result = (await this.#runHandlerWithTimeout(
					handler,
					event,
					ctx,
					ext,
					handlerTimeoutForEvent(event.type),
				)) as CacheWarmingDecisionEventResult | undefined;
				if (result?.action !== undefined) action = result.action;
			}
		}
		return action;
	}
	/** Registers the interactive transcript gate that must settle before a tool approval is presented. */
	setToolApprovalPreviewWaiter(waiter: (toolCallId: string) => Promise<void>): () => void {
		this.#toolApprovalPreviewWaiter = waiter;
		return () => {
			if (this.#toolApprovalPreviewWaiter === waiter) this.#toolApprovalPreviewWaiter = undefined;
		};
	}

	/**
	 * Runs each dialog of the UI context the next {@link initialize} receives (tool approvals, extension prompts) as a
	 * wait for the user.
	 */
	setUserWaitTracker(track: UserWaitTracker): void {
		this.#trackUserWait = track;
	}

	/** Waits until the interactive transcript can show the tool call being approved. */
	async waitForToolApprovalPreview(toolCallId: string): Promise<void> {
		await this.#toolApprovalPreviewWaiter?.(toolCallId);
	}

	/** Whether the user approved `key` for the current session; a new or switched session starts with none. */
	hasSessionApproval(key: string): boolean {
		return this.#sessionApprovals.has(`${this.sessionId}\0${key}`);
	}

	grantSessionApproval(key: string): void {
		this.#sessionApprovals.add(`${this.sessionId}\0${key}`);
	}

	getUIContext(): ExtensionUIContext {
		return this.#uiContext;
	}

	#uiForPath(extensionPath: string): ExtensionUIContext {
		if (!this.#uiContext.setOwnedWidget) return this.#uiContext;
		const owner = this.getLoadedExtensions().find(extension => extension.path === extensionPath);
		return owner ? this.#uiForOwner(this.#uiContext, owner.resolvedPath) : this.#uiContext;
	}

	#uiForOwner(ui: ExtensionHostUIContext, owner: string): ExtensionUIContext {
		if (!ui.setOwnedWidget) return ui;
		const cache = ui === this.#uiContext ? this.#ownedUi : undefined;
		const existing = cache?.get(owner);
		if (existing) return existing;
		const setWidget: ExtensionUIContext["setWidget"] = (key, content, options) =>
			ui.setOwnedWidget?.(owner, key, content, options);
		const bound: ExtensionUIContext = Object.create(ui, {
			setWidget: { value: setWidget, writable: true, enumerable: true, configurable: true },
		});
		cache?.set(owner, bound);
		return bound;
	}

	hasUI(): boolean {
		return this.#uiContext !== noOpUIContext;
	}

	/**
	 * Install this extension's file-mutation fallback trampolines.
	 *
	 * Nothing registered by this extension means no trampoline, so a host with
	 * no fallback-registering extension leaves the seam genuinely empty and
	 * `hasFileWriteFallback()`/`hasFileDeleteFallback()` false — the invariant
	 * the whole feature rests on. Each seam is checked separately, so an
	 * extension that only brokers writes never appears in the delete registry.
	 *
	 * One trampoline per extension per seam, not per handler: the list is walked
	 * at mutation time so a handler this extension adds later still takes effect.
	 * All of an extension's handlers in the same invocation share one context.
	 *
	 * The context is built PER INVOCATION rather than captured here, matching
	 * every other dispatch site. `createContext()` materializes `cwd` and
	 * `hasUI` as values, so a trampoline holding one context for the life of the
	 * session would keep handing handlers the workspace this runner initialized
	 * in — wrong the moment `SessionManager.moveTo()` relocates the session
	 * (`/move`), and a handler that scopes or prompts against `ctx.cwd` would
	 * then allow the old workspace and deny the new one. A denied mutation is a
	 * rare path, so the extra object costs nothing that matters.
	 *
	 * Isolation is per HANDLER, not per extension. The registry only sees one
	 * trampoline per extension, so a throw escaping this loop would advance the
	 * registry to the NEXT extension and skip every later handler this one
	 * registered — breaking both the documented "a throwing handler is skipped"
	 * contract and registration order for a backup-handler setup.
	 */
	#installFileFallbacks(ext: Extension): void {
		if (ext.fileWriteFallbackHandlers.length > 0) {
			this.#fileFallbackDisposers.push(
				addFileWriteFallback(async req => {
					if (this.#suspendedExtensions.has(ext)) return false;
					const ctx = this.createContext();
					ctx.ui = this.#uiForOwner(this.#uiContext, ext.resolvedPath);
					for (const handler of ext.fileWriteFallbackHandlers) {
						try {
							if (await handler(req, ctx)) return true;
						} catch (error) {
							logger.warn("Extension file write fallback handler threw; trying next handler", {
								extension: ext.path,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
					return false;
				}),
			);
		}
		if (ext.fileDeleteFallbackHandlers.length > 0) {
			this.#fileFallbackDisposers.push(
				addFileDeleteFallback(async req => {
					if (this.#suspendedExtensions.has(ext)) return false;
					const ctx = this.createContext();
					ctx.ui = this.#uiForOwner(this.#uiContext, ext.resolvedPath);
					for (const handler of ext.fileDeleteFallbackHandlers) {
						try {
							if (await handler(req, ctx)) return true;
						} catch (error) {
							logger.warn("Extension file delete fallback handler threw; trying next handler", {
								extension: ext.path,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
					return false;
				}),
			);
		}
	}

	/**
	 * Append extensions bound after this runner was built (startup-deferred
	 * extensions binding into the live session runtime). They join last, so they
	 * win name collisions as any later-loaded extension does. Tools their
	 * factories registered reach every {@link onToolRegistered} subscriber, file
	 * fallbacks install when the runner is already initialized, and a
	 * `session_start` that already went out is replayed to them alone. Resolves
	 * once those tool activations and handlers settle.
	 */
	async addExtensions(added: readonly Extension[]): Promise<void> {
		if (added.length === 0) return;
		this.extensions.push(...added);
		this.#loadOrder?.push(...added);
		// Presenters their factories registered before they joined.
		if (added.some(extension => extension.transcriptPresenters.length > 0)) {
			notifyTranscriptPresentersChanged();
		}
		if (this.#initialized) {
			for (const extension of added) this.#installFileFallbacks(extension);
		}
		for (const extension of added) {
			const scope: ToolRegistrationScope = {
				pending: new Set(),
				closed: false,
				signal: AbortSignal.timeout(extensionHandlerTimeoutMs),
			};
			this.#toolRegistrationScope.run(scope, () => {
				for (const attach of this.#toolRegistrationSubscribers) {
					const listener = attach(extension);
					for (const toolName of extension.tools.keys()) listener(toolName);
				}
			});
			scope.closed = true;
			try {
				await this.#flushToolRegistrations(scope.pending);
			} catch (error) {
				this.emitError({
					extensionPath: extension.path,
					event: "tool_registration",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		if (this.#sessionStartEvent) await this.#emitTo(added, this.#sessionStartEvent);
	}

	getExtensionPaths(): string[] {
		return this.extensions.map(e => e.path);
	}

	/** Every extension this runner loaded, in load order, including suspended ones. */
	getLoadedExtensions(): readonly Extension[] {
		return this.#loadOrder ?? this.extensions;
	}

	/** Whether the extension loaded from `extensionPath` is present and not suspended. */
	isExtensionActive(extensionPath: string): boolean {
		return this.extensions.some(ext => ext.path === extensionPath);
	}

	/**
	 * Suspend or resume loaded extensions in place (e.g. after a live `disabledExtensions`
	 * edit). A suspended extension keeps its module state but stops contributing event
	 * handlers, commands, tools, message renderers, link schemes, shortcuts, flags, and file
	 * fallbacks until resumed. Returns the extensions whose state changed, after notifying
	 * {@link onSuspensionChange} listeners when there are any.
	 */
	setSuspendedExtensions(shouldSuspend: (extension: Extension) => boolean): {
		suspended: Extension[];
		resumed: Extension[];
	} {
		this.#loadOrder ??= [...this.extensions];
		const suspended: Extension[] = [];
		const resumed: Extension[] = [];
		for (const extension of this.#loadOrder) {
			const suspend = shouldSuspend(extension);
			if (suspend === this.#suspendedExtensions.has(extension)) continue;
			if (suspend) {
				this.#suspendedExtensions.add(extension);
				suspended.push(extension);
			} else {
				this.#suspendedExtensions.delete(extension);
				resumed.push(extension);
			}
		}
		if (suspended.length > 0 || resumed.length > 0) {
			const active = this.#loadOrder.filter(extension => !this.#suspendedExtensions.has(extension));
			this.extensions.splice(0, this.extensions.length, ...active);
			for (const listener of this.#suspensionListeners) listener();
		}
		return { suspended, resumed };
	}

	#extensionReloader?: ExtensionReloader;
	#removeReloadedTools?: (names: string[]) => Promise<void>;
	#extensionReload?: Promise<ExtensionReloadResult>;

	setExtensionReloader(reloader: ExtensionReloader, removeTools?: (names: string[]) => Promise<void>): void {
		this.#extensionReloader = reloader;
		this.#removeReloadedTools = removeTools;
	}

	/**
	 * Restart the extension instances while retaining the session and its runtime. The new code is
	 * imported first, so nothing stops when that fails; an extension that does not load keeps running
	 * its previous version.
	 */
	async reloadExtensions(beforeStart?: () => void): Promise<ExtensionReloadResult | null> {
		const reloader = this.#extensionReloader;
		if (!this.#initialized || !reloader) return null;
		return (this.#extensionReload ??= this.#reloadExtensions(reloader, beforeStart).finally(() => {
			this.#extensionReload = undefined;
		}));
	}

	async #reloadExtensions(reloader: ExtensionReloader, beforeStart?: () => void): Promise<ExtensionReloadResult> {
		const bind = await reloader();
		const previous = this.getLoadedExtensions();
		const hadPresenters = previous.some(extension => extension.transcriptPresenters.length > 0);
		try {
			await this.#emitTo(previous, { type: "session_shutdown", reason: "reload" });
		} finally {
			this.clearManagedTimers();
			this.disposeFileFallbacks();
			for (const extension of previous) {
				extension.disposeEvents?.();
				extension.toolRegistrationListeners?.clear();
			}
			await this.closeExtensionAgents();
		}

		const previousToolNames = new Set(this.getAllRegisteredTools().map(tool => tool.definition.name));
		const result = await bind();
		for (const { path, error } of result.errors) logger.error("Failed to reload extension", { path, error });
		this.#loadOrder = undefined;
		this.#suspendedExtensions.clear();
		this.extensions.length = 0;
		beforeStart?.();
		await this.addExtensions(result.extensions);
		if (!this.#sessionStartEvent) await this.emit({ type: "session_start" });
		if (hadPresenters && !result.extensions.some(extension => extension.transcriptPresenters.length > 0)) {
			notifyTranscriptPresentersChanged();
		}
		for (const listener of this.#suspensionListeners) listener();
		await this.#removeReloadedTools?.([...previousToolNames].filter(name => !this.getRegisteredTool(name)));
		return { loaded: result.extensions.length, errors: result.errors };
	}

	/**
	 * Call `listener` whenever {@link setSuspendedExtensions} suspends or resumes an extension, so
	 * a UI can redraw what their renderers and link schemes drew. Returns the unsubscribe.
	 */
	onSuspensionChange(listener: () => void): () => void {
		this.#suspensionListeners.add(listener);
		return () => this.#suspensionListeners.delete(listener);
	}

	/** Get all registered tools from all extensions. */
	getAllRegisteredTools(): RegisteredTool[] {
		const tools: RegisteredTool[] = [];
		for (const ext of this.extensions) {
			for (const tool of ext.tools.values()) {
				tools.push(tool);
			}
		}
		return tools;
	}

	/** Get the effective registered tool for a name using normal last-extension-wins precedence. */
	getRegisteredTool(name: string): RegisteredTool | undefined {
		for (let index = this.extensions.length - 1; index >= 0; index -= 1) {
			const tool = this.extensions[index]?.tools.get(name);
			if (tool) return tool;
		}
		return undefined;
	}

	/**
	 * Observe tools registered after extension factories have loaded. Listener
	 * promises are drained before the lifecycle handler that registered them
	 * completes, keeping the model tool snapshot and system prompt coherent.
	 */
	onToolRegistered(listener: ToolRegistrationObserver): () => void {
		const subscriptions = new WeakMap<Extension, ToolRegistrationListener>();
		const attach = (extension: Extension): ToolRegistrationListener => {
			const trackRegistration = (pending: Promise<void>): void => {
				const registrationBarrier = pending.then(
					() => undefined,
					() => undefined,
				);
				this.#toolRegistrationBarrier = registrationBarrier;
				void registrationBarrier.then(() => {
					if (this.#toolRegistrationBarrier === registrationBarrier) this.#toolRegistrationBarrier = undefined;
				});
				const scope = this.#toolRegistrationScope.getStore();
				if (scope && !scope.closed) {
					scope.pending.add(pending);
					void pending.then(
						() => scope.pending.delete(pending),
						() => {},
					);
					return;
				}
				void pending.catch(error => {
					this.emitError({
						extensionPath: extension.path,
						event: "tool_registration",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				});
			};
			const wrapped: ToolRegistrationListener = toolName => {
				const tool = extension.tools.get(toolName);
				if (!tool) return;
				try {
					const scope = this.#toolRegistrationScope.getStore();
					const registrationSignal =
						scope && !scope.closed ? scope.signal : AbortSignal.timeout(extensionHandlerTimeoutMs);
					const pending = listener(tool, registrationSignal);
					if (pending) trackRegistration(pending);
				} catch (error) {
					trackRegistration(Promise.reject(error));
				}
			};
			extension.toolRegistrationListeners ??= new Set();
			extension.toolRegistrationListeners.add(wrapped);
			subscriptions.set(extension, wrapped);
			return wrapped;
		};
		for (const extension of this.getLoadedExtensions()) attach(extension);
		this.#toolRegistrationSubscribers.add(attach);
		return () => {
			this.#toolRegistrationSubscribers.delete(attach);
			for (const extension of this.getLoadedExtensions()) {
				const subscription = subscriptions.get(extension);
				if (subscription) extension.toolRegistrationListeners?.delete(subscription);
			}
		};
	}

	async #flushToolRegistrations(pendingRegistrations: Set<Promise<void>>): Promise<void> {
		let firstFailure: PromiseRejectedResult | undefined;
		while (pendingRegistrations.size > 0) {
			const pending = Array.from(pendingRegistrations);
			const settled = await Promise.allSettled(pending);
			for (let index = 0; index < settled.length; index += 1) {
				pendingRegistrations.delete(pending[index]);
				const result = settled[index];
				if (!firstFailure && result?.status === "rejected") firstFailure = result;
			}
		}
		if (firstFailure) throw firstFailure.reason;
	}

	/** Composer shapes registered during extension load, with later extensions winning id collisions. */
	getComposerShapes(): ComposerShape[] {
		const shapes = new Map<string, ComposerShape>();
		for (const extension of this.extensions) {
			for (const [id, shape] of extension.composerShapes) shapes.set(id, shape);
		}
		return [...shapes.values()];
	}

	/**
	 * Aggregate the registered CLI flags across a set of extensions (last write
	 * wins on name collision).
	 */
	static aggregateFlags(extensions: readonly Extension[]): Map<string, ExtensionFlag> {
		return aggregateExtensionFlags(extensions);
	}

	getFlags(): Map<string, ExtensionFlag> {
		return ExtensionRunner.aggregateFlags(this.extensions);
	}

	getFlagValues(): Map<string, boolean | string> {
		return new Map(this.runtime.flagValues);
	}

	setFlagValue(name: string, value: boolean | string): void {
		this.runtime.flagValues.set(name, value);
	}

	/** Chords omp keeps for itself, canonicalized so every modifier spelling matches. */
	static readonly #RESERVED_SHORTCUTS: ReadonlySet<string> = new Set(
		[
			"ctrl+c",
			"ctrl+d",
			"ctrl+z",
			"ctrl+k",
			"ctrl+p",
			"ctrl+l",
			"ctrl+o",
			"ctrl+t",
			"ctrl+g",
			"alt+m",
			// Default chord for `app.message.followUp` (Windows Terminal can't deliver Ctrl+Enter; #1903).
			"ctrl+q",
			"shift+tab",
			"shift+ctrl+p",
			"alt+enter",
			"escape",
			"enter",
		].map(canonicalKeyId),
	);

	/**
	 * Keymap actions the main editor answers to, where extension shortcuts are bound: app actions,
	 * and the editing and input keys a shortcut on the same chord would take over.
	 */
	static readonly #EDITOR_KEYBINDINGS: readonly Keybinding[] = (Object.keys(KEYBINDINGS) as Keybinding[]).filter(
		id => id.startsWith("app.") || id.startsWith("tui.editor.") || id.startsWith("tui.input."),
	);

	/** Default keymap for sessions without a TUI (print, RPC, ACP, SDK). */
	static #defaultKeybindings: KeybindingsManager | undefined;

	/** Backs `ExtensionAPI.getShortcutConflict`; `extensionPath`'s own registrations are not conflicts. */
	getShortcutConflict(shortcut: KeyId, extensionPath?: string): ShortcutConflict | undefined {
		// Compare event ids, as the keymap matches keys: every spelling of a chord shares one id.
		const wanted = canonicalKeyId(shortcut.toLowerCase());
		if (ExtensionRunner.#RESERVED_SHORTCUTS.has(wanted)) return { kind: "reserved" };
		const holds = (bound: Iterable<KeyId>): boolean => {
			for (const key of bound) if (canonicalKeyId(key.toLowerCase()) === wanted) return true;
			return false;
		};
		const keymap = this.#keybindings ?? (ExtensionRunner.#defaultKeybindings ??= KeybindingsManager.inMemory());
		// Approve and follow-up fall back to Ctrl+Enter when unbound; everything else is its bound keys.
		const keybindings = ExtensionRunner.#EDITOR_KEYBINDINGS.filter(action =>
			holds(
				action === "app.approval.approve"
					? appApproveKeys(keymap)
					: action === "app.message.followUp"
						? appFollowUpKeys(keymap)
						: keymap.keysFor(action),
			),
		);
		if (keybindings.length > 0) return { kind: "keybinding", keybindings };
		// `getShortcuts` binds the last registration of a chord in any spelling; report that one.
		const holder = this.extensions.findLast(ext => ext.path !== extensionPath && holds(ext.shortcuts.keys()));
		return holder ? { kind: "extension", extensionPath: holder.path } : undefined;
	}

	getShortcuts(): Map<KeyId, ExtensionShortcut> {
		const allShortcuts = new Map<KeyId, ExtensionShortcut>();
		// Each chord's event id to the registration holding it: a later registration of the same chord,
		// in any spelling, replaces the earlier one, so the editor binds exactly one handler per chord.
		const holders = new Map<string, KeyId>();
		for (const ext of this.extensions) {
			for (const [key, shortcut] of ext.shortcuts) {
				const normalizedKey = key.toLowerCase() as KeyId;
				const id = canonicalKeyId(normalizedKey);

				if (ExtensionRunner.#RESERVED_SHORTCUTS.has(id)) {
					logger.warn("Extension shortcut conflicts with built-in shortcut", {
						key,
						extensionPath: shortcut.extensionPath,
					});
					continue;
				}

				const held = holders.get(id);
				const existing = held === undefined ? undefined : allShortcuts.get(held);
				if (held !== undefined && existing !== undefined) {
					logger.warn("Extension shortcut conflict", {
						key,
						extensionPath: shortcut.extensionPath,
						existingExtensionPath: existing.extensionPath,
					});
					allShortcuts.delete(held);
				}
				holders.set(id, normalizedKey);
				allShortcuts.set(normalizedKey, shortcut);
			}
		}
		return allShortcuts;
	}

	onError(listener: ExtensionErrorListener): () => void {
		this.#errorListeners.add(listener);
		return () => this.#errorListeners.delete(listener);
	}

	emitError(error: ExtensionError): void {
		for (const listener of this.#errorListeners) {
			listener(error);
		}
	}

	hasHandlers(eventType: string): boolean {
		for (const ext of this.extensions) {
			const handlers = ext.handlers.get(eventType);
			if (handlers && handlers.length > 0) {
				return true;
			}
		}
		return false;
	}

	getMessageRenderer(customType: string): MessageRenderer | undefined {
		for (const ext of this.extensions) {
			const renderer = ext.messageRenderers.get(customType);
			if (renderer) {
				return renderer;
			}
		}
		return undefined;
	}

	getAssistantThinkingRenderers(): AssistantThinkingRenderer[] {
		return this.extensions.flatMap(ext => ext.assistantThinkingRenderers);
	}

	/**
	 * Draw with what `parent` (the main session's runner) leaves active: a subagent's runner loads
	 * its own copies of the extensions, and a live `disabledExtensions` edit suspends only the main
	 * copies. While this runner's transcript is on screen, its renderers, link schemes and link
	 * clicks skip every extension `parent` has suspended. `undefined` draws with all of its own.
	 */
	followSuspension(parent: ExtensionRunner | undefined): void {
		this.#suspensionParent = parent === this ? undefined : parent;
	}

	/** Whether the extension loaded from `resolvedPath` is loaded here and suspended. */
	isExtensionSuspended(resolvedPath: string): boolean {
		for (const extension of this.#suspendedExtensions) if (extension.resolvedPath === resolvedPath) return true;
		return false;
	}

	/** Active extensions that draw: those {@link followSuspension}'s parent has not suspended. */
	#drawingExtensions(): Extension[] {
		const parent = this.#suspensionParent;
		return parent ? this.extensions.filter(ext => !parent.isExtensionSuspended(ext.resolvedPath)) : this.extensions;
	}

	/** Registered assistant text renderers; none while `extensionRenderers.assistantText` is off. */
	getAssistantTextRenderers(): AssistantTextRenderer[] {
		if (!this.settings || !cfgExtensionAssistantTextRenderers.get(this.settings)) return [];
		return this.#drawingExtensions().flatMap(ext => ext.assistantTextRenderers);
	}

	/**
	 * Transcript presenters in extension load order, skipping suspended extensions; none while
	 * `extensionRenderers.transcriptPresenters` is off. Each answers plain data read inside its guard
	 * (see `readTranscriptPresentation`), or `"full"` when it throws or answers something else,
	 * reporting its first such failure through {@link emitError}.
	 */
	getTranscriptPresenters(): TranscriptPresenter[] {
		if (!this.settings || !cfgExtensionTranscriptPresenters.get(this.settings)) return [];
		const presenters: TranscriptPresenter[] = [];
		for (const ext of this.#drawingExtensions()) {
			for (const presenter of ext.transcriptPresenters) {
				let guarded = this.#guardedPresenters.get(presenter);
				if (!guarded) {
					let reported = false;
					const report = (failure: { error: string; stack?: string }): void => {
						reported = true;
						this.emitError({ extensionPath: ext.path, event: "transcript_presenter", ...failure });
					};
					guarded = block => {
						try {
							const answer: unknown = presenter(block);
							const presentation = readTranscriptPresentation(answer);
							if (presentation !== null) return presentation;
							// An async presenter: nothing awaits its Promise, so a rejection must not go unhandled.
							if (answer instanceof Promise) answer.catch(() => {});
							if (!reported)
								report({ error: `Unknown transcript presentation ${Bun.inspect(answer, { depth: 1 })}` });
						} catch (error) {
							if (!reported) {
								report(
									error instanceof Error
										? { error: error.message, stack: error.stack }
										: { error: String(error) },
								);
							}
						}
						return "full";
					};
					this.#guardedPresenters.set(presenter, guarded);
				}
				presenters.push(guarded);
			}
		}
		return presenters;
	}

	/** Link schemes claimed with `registerLinkScheme`; none while `extensionRenderers.assistantText` is off. */
	getLinkSchemes(): string[] {
		if (!this.settings || !cfgExtensionAssistantTextRenderers.get(this.settings)) return [];
		const owners = new Map<string, Extension>();
		for (const ext of this.#drawingExtensions()) {
			for (const scheme of ext.linkSchemes) {
				const owner = owners.get(scheme);
				if (!owner) owners.set(scheme, ext);
				else if (owner !== ext && !this.#warnedLinkSchemes.has(scheme)) {
					this.#warnedLinkSchemes.add(scheme);
					logger.warn("Link scheme claimed by several extensions; the first loaded gets its clicks", {
						scheme,
						owner: owner.path,
						ignored: ext.path,
					});
				}
			}
		}
		return [...owners.keys()];
	}

	/** Todo backends by id. When extensions reuse an id, the first one loaded keeps it. */
	getTodoBackends(): Map<string, { extension: Extension; definition: TodoBackendDefinition }> {
		const backends = new Map<string, { extension: Extension; definition: TodoBackendDefinition }>();
		for (const extension of this.extensions) {
			for (const [id, definition] of extension.todoBackends ?? []) {
				if (!backends.has(id)) backends.set(id, { extension, definition });
			}
		}
		return backends;
	}

	/**
	 * Hand a todo list the session just committed to the backend `todo.backend` selects. Calls run
	 * one at a time, and a list set while one runs replaces the one still waiting. Until
	 * `session_start` has gone out the list only waits: handlers and the error listener are not
	 * wired before then.
	 */
	syncTodoBackend(backend: string, phases: TodoPhase[]): void {
		if (this.#todoClosed) return;
		this.#todoPending = { backend, phases, sessionId: this.sessionManager.getSessionId() };
		if (this.#sessionStartEvent) this.#queueTodoBackendCall();
	}

	/**
	 * Resolves once the todo backend calls queued so far have settled, or when the `session_shutdown`
	 * handler budget runs out: a hung backend must not hold exit.
	 */
	async todoBackendSettled(): Promise<void> {
		await awaitDeliveryTurn(this.#todoCalls, performance.now() + handlerTimeoutForEvent("session_shutdown"));
	}

	/**
	 * Take no more lists for the todo backend, then wait as {@link todoBackendSettled} does. A list
	 * still waiting when that wait ends is dropped, so no call starts once `session_shutdown` is out,
	 * and a call still running is given up: the handler timeout it was raced against would keep a
	 * host's process alive long after the session is gone.
	 */
	async closeTodoBackend(): Promise<void> {
		// Calls still deciding, or waiting for a late apply, resync now, before the closed flag drops them: a
		// late write after this can still land, but the shutdown budget allows no longer wait.
		const resyncs = [...this.#todoResyncs];
		this.#todoResyncs.clear();
		for (const resync of resyncs) resync();
		this.#todoClosed = true;
		await this.todoBackendSettled();
		this.#todoPending = undefined;
		this.#todoGivenUp.abort();
	}

	/**
	 * Ask the backend `todo.backend` selects to accept a `todo` call's change. `request.commit`
	 * runs in the same synchronous step as the checks of the answer. `apply` is not queued behind
	 * `replace`. `closing` is read here and again at commit: the dispose wrappers await before
	 * `closeTodoBackend`.
	 */
	applyTodoBackend(request: TodoApplyRequest): TodoApplyOutcome | Promise<TodoApplyOutcome> {
		const owner = this.#sessionStartEvent ? this.getTodoBackends().get(request.backend) : undefined;
		if (!owner?.definition.apply) {
			request.commit();
			return { kind: "committed" };
		}
		// A backend that decides still decides while closing, so the call fails; nothing is resent here.
		if (this.#todoClosed || request.closing())
			return {
				kind: "stale",
				message: `The session is closing; todo backend "${sanitizeDisplayLine(request.backend)}" was not asked${NOTHING_SAVED_SUFFIX}`,
			};
		return this.#askTodoBackend(owner.extension, owner.definition, request);
	}

	async #askTodoBackend(
		extension: Extension,
		definition: TodoBackendDefinition,
		{ backend, change, current, commit, closing, selected, signal }: TodoApplyRequest,
	): Promise<TodoApplyOutcome> {
		const sessionId = this.sessionManager.getSessionId();
		const timeoutMs = Math.min(TODO_APPLY_TIMEOUT_MS, extensionHandlerTimeoutMs);
		const answered = Promise.withResolvers<void>();
		// Whatever `apply` wrote is undone by the next list its holder takes, even one equal to the last: at
		// once if it is still selected, else when it is selected again.
		const resync = () => {
			const holders = this.#todoUnsynced.get(definition) ?? new Set<Extension>();
			this.#todoUnsynced.set(definition, holders.add(extension));
			const now = selected();
			if (now !== undefined) this.syncTodoBackend(now, current());
		};
		let asked = false;
		const verdict = await this.#runHandlerWithTimeout<
			{ type: typeof TODO_APPLY_EVENT; change: TodoBackendChange },
			| { kind: "accepted" }
			| { kind: "refused"; message: string }
			| { kind: "failed"; message: string }
			| { kind: "timeout" }
		>(
			async (event, ctx) => {
				asked = true;
				this.#todoResyncs.add(resync);
				// A throw is an extension error, not a refusal (`onFailure` below makes its message text); a non-text reason is dropped.
				try {
					const answer = await definition.apply?.(event.change, ctx);
					if (!answer?.block) return { kind: "accepted" };
					return { kind: "refused", message: typeof answer.reason === "string" ? answer.reason : "" };
				} finally {
					answered.resolve();
				}
			},
			{ type: TODO_APPLY_EVENT, change: structuredClone(change) },
			this.createContext(),
			extension,
			timeoutMs,
			(kind, failure) => (kind === "timeout" ? { kind: "timeout" } : { kind: "failed", message: String(failure) }),
			signal ? AbortSignal.any([signal, this.#todoGivenUp.signal]) : this.#todoGivenUp.signal,
		);
		// Why the change can no longer commit, checked in the same synchronous step as the commit.
		const owner = this.getTodoBackends().get(backend);
		const staleCause = signal?.aborted
			? "The call was aborted"
			: this.#todoClosed || closing()
				? "The session closed"
				: this.sessionManager.getSessionId() !== sessionId
					? "The session changed"
					: selected() !== backend || owner?.extension !== extension || owner.definition !== definition
						? "The todo backend changed"
						: !Bun.deepEquals(current(), change.previous)
							? "The todo list changed"
							: undefined;
		if (verdict?.kind === "accepted" && staleCause === undefined) {
			this.#todoResyncs.delete(resync);
			commit();
			resync();
			return { kind: "committed" };
		}
		const id = sanitizeDisplayLine(backend);
		let result: { kind: "refused" | "stale"; message: string };
		switch (verdict?.kind) {
			case "refused":
				result = {
					kind: "refused",
					message: `Todo backend "${id}" did not accept this change: ${sanitizeDisplayLine(verdict.message) || "no reason given"}`,
				};
				break;
			case "timeout":
				result = {
					kind: "stale",
					message: `Todo backend "${id}" did not answer within ${timeoutMs} ms${NOTHING_SAVED_SUFFIX}`,
				};
				break;
			case "failed":
				result = {
					kind: "stale",
					message: `Todo backend "${id}" failed: ${sanitizeDisplayLine(verdict.message) || "no reason given"}${NOTHING_SAVED_SUFFIX}`,
				};
				break;
			default:
				// No verdict only after an abort of the call or of the session's wait, both named above.
				result = {
					kind: "stale",
					message: `${staleCause ?? "The call was aborted"} while todo backend "${id}" decided${NOTHING_SAVED_SUFFIX}`,
				};
		}
		// A failed call resyncs once its apply settles, so a late write lands first, and outside the call queue, so
		// a later commit is not held behind it. One that never answers resyncs when the session closes.
		if (asked)
			void answered.promise
				.then(() => {
					if (this.#todoResyncs.delete(resync)) resync();
				})
				.catch((error: unknown) => logger.warn("Todo backend call failed", { error: String(error) }));
		return result;
	}

	#queueTodoBackendCall(): void {
		if (this.#todoQueued) return;
		this.#todoQueued = true;
		this.#todoCalls = this.#todoCalls
			.then(() => this.#sendTodoList())
			.catch((error: unknown) => logger.warn("Todo backend call failed", { error: String(error) }));
	}

	async #sendTodoList(): Promise<void> {
		this.#todoQueued = false;
		const pending = this.#todoPending;
		this.#todoPending = undefined;
		// A list set before the session changed belongs to the session left behind; the change sets its own.
		if (!pending || pending.sessionId !== this.sessionManager.getSessionId()) return;
		const owner = this.getTodoBackends().get(pending.backend);
		if (!owner) {
			if (this.#reportedTodoBackend === pending.backend) return;
			this.#reportedTodoBackend = pending.backend;
			this.emitError({
				extensionPath: "<todo.backend>",
				event: "todo_backend",
				error: `No enabled extension registers the todo backend "${sanitizeDisplayLine(pending.backend)}"; the todo list is not mirrored.`,
			});
			return;
		}
		this.#reportedTodoBackend = undefined;
		const { extension, definition } = owner;
		this.#reportShadowedTodoBackends(pending.backend, extension);
		const sent = this.#todoSent;
		const unsynced = this.#todoUnsynced.get(definition)?.delete(extension) === true;
		if (
			!unsynced &&
			(sent === "none"
				? pending.phases.length === 0
				: sent?.extension === extension && sent.definition === definition && Bun.deepEquals(sent.list, pending))
		)
			return;
		this.#todoSent = undefined;
		const taken = await this.#runHandlerWithTimeout(
			async (event, ctx) => {
				await definition.replace(event.phases, ctx);
				return true;
			},
			{ type: "todo_backend", phases: structuredClone(pending.phases) },
			this.createContext(),
			extension,
			extensionHandlerTimeoutMs,
			undefined,
			this.#todoGivenUp.signal,
		);
		if (taken) this.#todoSent = { list: pending, extension, definition };
	}

	/** Report, once per id, the extensions whose registration of the selected id loses to `owner`. */
	#reportShadowedTodoBackends(id: string, owner: Extension): void {
		if (this.#shadowedTodoBackends.has(id)) return;
		const shadowed = this.extensions.filter(extension => extension !== owner && extension.todoBackends?.has(id));
		if (shadowed.length === 0) return;
		this.#shadowedTodoBackends.add(id);
		for (const extension of shadowed) {
			this.emitError({
				extensionPath: extension.path,
				event: "todo_backend",
				error: `This extension's todo backend "${sanitizeDisplayLine(id)}" is ignored: an extension loaded earlier registers the same id.`,
			});
		}
	}

	/**
	 * Deliver a click on `url` as `link_activate` to the extension that claimed its scheme (the first
	 * one in load order, when several did). Returns whether an extension owns the link.
	 *
	 * `ui` is the UI that drew the link, for a runner that has none of its own: a subagent's runner
	 * runs headless, but its transcript can be on screen while that subagent is focused, and the
	 * handler's `ctx.ui.rerenderMessage` must reach that screen.
	 *
	 * Like a command or shortcut, a click is the user's own action, and its handler may open a
	 * dialog: it runs without the event-handler timeout. A failure is reported, not thrown.
	 */
	async emitLinkActivate(url: string, ui?: ExtensionUIContext): Promise<boolean> {
		if (!this.settings || !cfgExtensionAssistantTextRenderers.get(this.settings)) return false;
		const colon = url.indexOf(":");
		if (colon <= 0) return false;
		const scheme = url.slice(0, colon).toLowerCase();
		const owner = this.#drawingExtensions().find(ext => ext.linkSchemes.includes(scheme));
		if (!owner) return false;
		const handlers = owner.handlers.get("link_activate");
		if (!handlers || handlers.length === 0) return true;
		const event: LinkActivateEvent = { type: "link_activate", url, scheme };
		const base = this.createContext();
		const ctx: ExtensionContext =
			ui && ui !== this.#uiContext ? Object.create(base, { hasUI: { value: true } }) : base;
		ctx.ui = this.#uiForOwner(ui ?? this.#uiContext, owner.resolvedPath);
		for (const handler of handlers) {
			try {
				await this.runScoped(() => handler(event, ctx));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.warn("link_activate handler failed", { extensionPath: owner.path, url, error: message });
				this.emitError({
					extensionPath: owner.path,
					event: event.type,
					error: message,
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		return true;
	}

	getRegisteredCommands(reserved?: ReadonlySet<string>): RegisteredCommand[] {
		this.#commandDiagnostics = [];

		const commands = new Map<string, RegisteredCommand>();
		for (const ext of this.extensions) {
			for (const command of ext.commands.values()) {
				if (reserved?.has(command.name)) {
					const message = `Extension command '${command.name}' from ${ext.path} conflicts with built-in commands. Skipping.`;
					this.#commandDiagnostics.push({ type: "warning", message, path: ext.path });
					if (!this.hasUI()) {
						logger.warn(message);
					}
					continue;
				}

				commands.set(command.name, command);
			}
		}
		return [...commands.values()];
	}

	getCommandDiagnostics(): Array<{ type: string; message: string; path: string }> {
		return this.#commandDiagnostics;
	}

	getCommand(name: string): RegisteredCommand | undefined {
		for (let index = this.extensions.length - 1; index >= 0; index -= 1) {
			const command = this.extensions[index]?.commands.get(name);
			if (command) {
				return command;
			}
		}
		return undefined;
	}

	/**
	 * Run an extension-owned callback within this session's settings scope, so a
	 * synchronous `SettingsManager.create(ctx.cwd)` inside it resolves THIS
	 * session's manager rather than a same-cwd sibling's. Event handlers get this
	 * scope via {@link #runHandlerWithTimeout}; slash commands and shortcuts are
	 * invoked directly by their controllers and route through here instead.
	 */
	runScoped<T>(fn: () => T): T {
		return withActiveSettings(this.settings, fn);
	}

	/**
	 * Creates an extension context, optionally scoped to a provider request model.
	 *
	 * `delegation` wires the same-tool `ctx.invokeTool` for a re-registered built-in: when `toolName`
	 * names an existing native built-in, the context carries an `invokeTool` that runs it (see
	 * {@link invokeNativeTool}). The rest inherits the wrapper's own call so a bare
	 * `ctx.invokeTool(params)` behaves like the outer call — `context` preserves `toolCall`/provider
	 * metadata, `signal`/`onUpdate` default to the wrapper's own channels so aborting the outer tool
	 * call stops the native one and native progress still streams, and `depth` bounds recursion per
	 * call chain. Explicit options passed to `invokeTool` override the inherited `signal`/`onUpdate`.
	 *
	 * `agent` replaces this runner's identity as `ctx.agent` for work done on behalf of another
	 * agent that shares the runner (the advisor's toolset, see `ExtensionToolWrapper`).
	 */
	createContext(
		model?: Model,
		delegation?: {
			toolName: string;
			extensionPath?: string;
			depth?: number;
			/** The tool call id `ctx.invokeTool` delegates for. */
			toolCallId?: string;
			context?: AgentToolContext;
			signal?: AbortSignal;
			onUpdate?: AgentToolUpdateCallback;
		},
		agent: ExtensionAgentIdentity = this.agent,
	): ExtensionContext {
		const getModel = model ? () => model : this.#getModel;
		const runEphemeralTurn = this.#runEphemeralTurnFn;
		const createAnnotations = this.#createAnnotations;
		const sendUserMessage = (text: string, options?: SendUserMessageOptions): void => {
			// The extension picks the annotated text and may write the notes, so the feedback is not the user's words.
			void this.runtime.sendUserMessage(text, { ...options, fromExtension: true });
		};
		const getSessionModes = () => this.#sessionModes;
		const getSkills = () => this.#skillsView();
		const jobManager = this.#asyncJobs?.manager;
		const agentAccess = this.#asyncJobs?.agents;
		// Jobs and agents belong to this runner's session agent, the only owner here with a delivery sink:
		// an advisor-scoped `agent` would strand them where nothing waits, delivers, or cancels.
		const jobHost = jobManager && {
			manager: jobManager,
			ownerId: this.agent.id,
			settings: this.settings,
			sessionManager: this.sessionManager,
		};
		return {
			ui: delegation?.extensionPath ? this.#uiForPath(delegation.extensionPath) : this.#uiContext,
			mode: this.#mode,
			getApprovalMode: () => this.#getApprovalModeFn(),
			getContextUsage: () => this.#getContextUsageFn(),
			getContextBreakdown: () => this.#getContextBreakdownFn(),
			compact: instructionsOrOptions => this.#compactFn(instructionsOrOptions),
			getAsyncJobSnapshot: () => this.#asyncJobs?.getSnapshot() ?? null,
			cancelAsyncJob: id => this.#asyncJobs?.cancel(id) ?? false,
			hasUI: this.hasUI(),
			cwd: this.cwd,
			sessionManager: this.sessionManager,
			modelRegistry: this.modelRegistry,
			isProjectTrusted,
			agent,
			get model() {
				return getModel();
			},
			models: createExtensionModelQuery(this.modelRegistry, this.settings, getModel),
			isIdle: () => this.#isIdleFn(),
			abort: () => this.#abortFn(),
			hasPendingMessages: () => this.#hasPendingMessagesFn(),
			shutdown: () => this.#shutdownHandler(),
			resolvePlanReview: (reviewId, choice, input) => this.#resolvePlanReviewFn(reviewId, choice, input),
			getPendingPlanReview: () => this.#getPendingPlanReviewFn(),
			openPlanReview: () => this.#openPlanReviewFn(),
			resolveToolApproval: (approvalId, answer, input) => this.approvalBroker.resolve(approvalId, answer, input),
			getPendingToolApprovals: () => this.approvalBroker.list(),
			// Live: a context saved before or across a host rebind sees the current controls.
			// Main-session controls: an advisor's handlers share this runner but must not drive them.
			get sessionModes() {
				return agent.kind === "sub" ? undefined : getSessionModes();
			},
			getSystemPrompt: () => this.#getSystemPromptFn(),
			// Live: the session's list after a reload or re-point.
			get skills() {
				return getSkills();
			},
			hideSkill: name => this.#setSkillHiddenFn(name, true),
			unhideSkill: name => this.#setSkillHiddenFn(name, false),
			runEphemeralTurn: runEphemeralTurn
				? async options => {
						if (this.#ephemeralTurnBlocker.getStore()) {
							throw new Error("runEphemeralTurn cannot be called recursively from an ephemeral turn hook");
						}
						// Resolve at call time so a running handler's cancellation is inherited.
						// A saved context must not retain a completed handler's stale signal.
						const registrationScope = this.#toolRegistrationScope.getStore();
						const signals = [
							options.signal,
							delegation?.signal,
							registrationScope && !registrationScope.closed ? registrationScope.signal : undefined,
						].filter((signal): signal is AbortSignal => signal !== undefined);
						// Only hooks reached inside the side-turn pipeline are blocked. The caller's own
						// delivery callback runs outside the guard so work it starts (lazy subscriptions,
						// timers) does not inherit a permanent block on later consultations.
						const onTextDelta = options.onTextDelta;
						const request = {
							...options,
							// Unnamed extension turns still journal their spend.
							purpose: options.purpose ?? "extension",
							onTextDelta: onTextDelta
								? (delta: string) => this.#ephemeralTurnBlocker.exit(() => onTextDelta(delta))
								: undefined,
							signal: signals.length ? AbortSignal.any(signals) : undefined,
						};
						return await this.#ephemeralTurnBlocker.run("ephemeral turn", () => runEphemeralTurn(request));
					}
				: undefined,
			startLive: this.#startLiveFn,
			startAsyncJob: jobHost ? (label, run, options) => startExtensionJob(jobHost, label, run, options) : undefined,
			startAgent:
				jobHost && agentAccess
					? (spec, run) =>
							startExtensionAgent(
								{
									...jobHost,
									...agentAccess,
									cwd: this.cwd,
									onTeardown: close => {
										this.#agentTeardowns.add(close);
										return () => this.#agentTeardowns.delete(close);
									},
								},
								spec,
								run,
							)
					: undefined,
			localProtocolOptions: this.localProtocolOptions,
			memory: this.#getMemoryFn?.(),
			// A getter, not a value: `createHandlerContext` scopes a handler via `Object.create(ctx)`, and
			// `this` here is that receiver, so the overlay mounts through the handler's timeout-aware `ui`.
			get annotations(): ExtensionAnnotationsAPI {
				return createAnnotations ? createAnnotations(() => this, sendUserMessage) : UNAVAILABLE_ANNOTATIONS;
			},
			setInterval: (callback, ms, ...args) => this.#managedTimers.setInterval(callback, ms, ...args),
			setTimeout: (callback, ms, ...args) => this.#managedTimers.setTimeout(callback, ms, ...args),
			clearTimer: timer => this.#managedTimers.clear(timer),
			addAdditionalContext: delegation?.context?.addAdditionalContext,
			toolContext: delegation?.context && {
				ui: delegation.context.ui,
				hasUI: delegation.context.hasUI,
				toolCall: delegation.context.toolCall,
				origin: delegation.context.origin,
				earlierSettled: messageEarlierSettled(delegation.context),
			},
			invokeTool:
				delegation !== undefined && this.hasNativeTool(delegation.toolName)
					? (params, options) =>
							this.invokeNativeTool(delegation.toolName, params, {
								// Inherit the wrapper's own channels so a bare `ctx.invokeTool(params)` aborts
								// and streams with the outer call. Explicit options win.
								signal: options?.signal ?? delegation.signal,
								onUpdate: options?.onUpdate ?? delegation.onUpdate,
								depth: (delegation.depth ?? 0) + 1,
								callerId: delegation.toolCallId,
								callerContext: delegation.context,
							})
					: undefined,
		};
	}

	/**
	 * Request a graceful shutdown. Called by extension tools and event handlers.
	 */
	shutdown(): void {
		this.#shutdownHandler();
	}

	/**
	 * Clear every timer scheduled through `ctx.setInterval` / `ctx.setTimeout`.
	 * Called during session teardown so extension background work does not
	 * outlive the session (a self-scheduling interval would otherwise keep
	 * firing against a disposed session).
	 */
	clearManagedTimers(): void {
		this.#managedTimers.clearAll();
	}

	/** Close `ctx.startAgent` agents idle between turns; running ones end with their job at teardown. */
	async closeExtensionAgents(): Promise<void> {
		const closers = [...this.#agentTeardowns];
		this.#agentTeardowns.clear();
		await Promise.all(closers.map(close => close()));
	}

	/**
	 * Remove every file write and delete fallback this runner installed into the
	 * process-wide registries. Called on session shutdown (and before reinstalling
	 * on a re-{@link initialize}) so a handler bound to a torn-down session's
	 * context can never fire for another session sharing this process.
	 */
	disposeFileFallbacks(): void {
		for (const dispose of this.#fileFallbackDisposers.splice(0)) dispose();
	}

	/** Build the context for a command or shortcut, attributing widgets when it has an extension owner. */
	createCommandContext(extensionPath?: string): ExtensionCommandContext {
		const getSkills = () => this.#skillsView();
		return {
			...this.createContext(),
			// The spread copied a snapshot; keep the list live across `reload()`.
			get skills() {
				return getSkills();
			},
			ui: extensionPath ? this.#uiForPath(extensionPath) : this.#uiContext,
			getContextUsage: () => this.#getContextUsageFn(),
			waitForIdle: () => this.#waitForIdleFn(),
			newSession: options => this.#newSessionHandler(options),
			branch: entryId => this.#branchHandler(entryId),
			navigateTree: (targetId, options) => this.#navigateTreeHandler(targetId, options),
			switchSession: sessionPath => this.#switchSessionHandler(sessionPath),
			reload: () => this.#reloadHandler(),
			compact: instructionsOrOptions => this.#compactFn(instructionsOrOptions),
		};
	}

	#isSessionBeforeEvent(event: RunnerEmitEvent): event is SessionBeforeEvent {
		return SESSION_BEFORE_EVENTS[event.type] === true;
	}
	#isSessionShutdownEvent(event: RunnerEmitEvent): event is Extract<RunnerEmitEvent, { type: "session_shutdown" }> {
		return event.type === "session_shutdown";
	}
	async #runHandlerWithTimeout<TEvent extends { type: string }, R>(
		handler: (event: TEvent, ctx: ExtensionContext) => Promise<R | undefined> | R | undefined,
		event: TEvent,
		ctx: ExtensionContext,
		ext: Extension,
		timeoutMs: number,
		onFailure?: (kind: "timeout" | "error", message: string) => R,
		outerSignal?: AbortSignal,
	): Promise<R | undefined> {
		// Releasing events (RELEASING_SIGNAL_EVENTS) carry their own signal;
		// `tool_call` receives the outer dispatch signal (loop request or wrapper
		// execute). Either way an abort while a handler awaits a human dialog
		// cancels the dialog and settles the dispatch even when the handler
		// ignores the signal.
		const ownSignal =
			RELEASING_SIGNAL_EVENTS[event.type] && "signal" in event && event.signal instanceof AbortSignal
				? event.signal
				: undefined;
		const signals = [...new Set([outerSignal, ownSignal])].filter((s): s is AbortSignal => s !== undefined);
		const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
		if (signal?.aborted) return undefined;
		const registrationScope: ToolRegistrationScope = { pending: new Set(), closed: false };
		let handlerResult: R | typeof EXTENSION_HANDLER_TIMEOUT | typeof EXTENSION_HANDLER_ABORTED | undefined;
		let handlerFailure: { error: unknown } | undefined;
		try {
			handlerResult = await withActiveSettings(this.settings, () =>
				raceHandlerWithTimeout(
					async (handlerSignal, budget) => {
						registrationScope.signal = handlerSignal;
						let result: R | undefined;
						try {
							const handlerContext = createHandlerContext(
								ctx,
								this.#uiForOwner(ctx.ui, ext.resolvedPath),
								handlerSignal,
								event.type === "tool_call" ||
									event.type === "tool_call_final" ||
									event.type === TODO_APPLY_EVENT ||
									SESSION_BEFORE_EVENTS[event.type] === true
									? budget
									: undefined,
							);
							result = await this.#toolRegistrationScope.run(registrationScope, () =>
								handler(event, handlerContext),
							);
						} catch (error) {
							handlerFailure = { error };
						} finally {
							registrationScope.closed = true;
						}
						try {
							await this.#flushToolRegistrations(registrationScope.pending);
						} catch (error) {
							handlerFailure ??= { error };
						}
						return result;
					},
					timeoutMs,
					signal,
				),
			);
		} catch (error) {
			handlerFailure = { error };
		} finally {
			registrationScope.closed = true;
		}
		if (handlerResult === EXTENSION_HANDLER_ABORTED) return undefined;
		if (handlerResult === EXTENSION_HANDLER_TIMEOUT) {
			const error = `handler timed out after ${timeoutMs}ms`;
			logger.warn("Extension handler timed out", {
				extensionPath: ext.path,
				event: event.type,
				timeoutMs,
			});
			this.emitError({
				extensionPath: ext.path,
				event: event.type,
				error,
			});
			return onFailure?.("timeout", error);
		}
		if (handlerFailure) {
			const message =
				handlerFailure.error instanceof Error ? handlerFailure.error.message : String(handlerFailure.error);
			const stack = handlerFailure.error instanceof Error ? handlerFailure.error.stack : undefined;
			this.emitError({
				extensionPath: ext.path,
				event: event.type,
				error: message,
				stack,
			});
			return onFailure?.("error", message);
		}
		return handlerResult as R | undefined;
	}

	async emit<TEvent extends RunnerEmitEvent>(event: TEvent): Promise<RunnerEmitResult<TEvent>> {
		const result = await this.#emitTo(this.extensions, event);
		// Recorded once the broadcast ends: an extension added mid-broadcast is
		// reached by the live iteration, one added later gets the replay.
		if (event.type === "session_start") {
			this.#sessionStartEvent = event;
			if (this.#todoPending && !this.#todoClosed) this.#queueTodoBackendCall();
		}
		return result;
	}

	async #emitTo<TEvent extends RunnerEmitEvent>(
		extensions: readonly Extension[],
		event: TEvent,
	): Promise<RunnerEmitResult<TEvent>> {
		// Defer the per-event context allocation (and the Promise.race/Bun.sleep
		// timeout machinery) to the first matching handler. Streaming sessions emit
		// message_update / tool_execution_* per delta with usually no extension
		// subscribed; building `ctx` for a zero-handler event is pure waste.
		let ctx: ExtensionContext | undefined;
		let result: SessionBeforeEventResult | SessionCompactingResult | SessionStopEventResult | undefined;

		if (this.#isSessionShutdownEvent(event)) {
			const timeoutMs = handlerTimeoutForEvent(event.type);
			const promises: Promise<unknown>[] = [];
			for (const ext of extensions) {
				const handlers = ext.handlers.get(event.type);
				if (!handlers || handlers.length === 0) continue;
				ctx ??= this.createContext();
				for (const handler of handlers) {
					promises.push(this.#runHandlerWithTimeout(handler, event, ctx, ext, timeoutMs));
				}
			}
			if (promises.length > 0) await Promise.all(promises);
			return result as RunnerEmitResult<TEvent>;
		}

		const timeoutMs = handlerTimeoutForEvent(event.type);
		const signal =
			RELEASING_SIGNAL_EVENTS[event.type] && "signal" in event && event.signal instanceof AbortSignal
				? event.signal
				: undefined;
		const turns = this.#reserveDeliveryTurns(extensions, event.type, timeoutMs);
		try {
			for (const ext of extensions) {
				const handlers = ext.handlers.get(event.type);
				if (!handlers || handlers.length === 0) continue;
				const turn = turns?.get(ext);
				if (turn?.ready && !(await awaitDeliveryTurn(turn.ready, turn.deadline, signal)) && !signal?.aborted) {
					logger.warn("Extension still handling an earlier event; delivering out of order", {
						extensionPath: ext.path,
						event: event.type,
						timeoutMs,
					});
				}
				ctx ??= this.createContext();

				for (const handler of handlers) {
					// `signal` was read before any handler ran: one that deletes or replaces `event.signal`
					// cannot stop later handlers from releasing on the original.
					const handlerResult = await this.#runHandlerWithTimeout(
						handler,
						event,
						ctx,
						ext,
						timeoutMs,
						undefined,
						signal,
					);

					if (this.#isSessionBeforeEvent(event) && handlerResult) {
						result = handlerResult as SessionBeforeEventResult;
						if (result.cancel) {
							return result as RunnerEmitResult<TEvent>;
						}
					}

					if (event.type === "session.compacting" && handlerResult) {
						const next = handlerResult as SessionCompactingResult;
						const prior = result as SessionCompactingResult | undefined;
						// context: concatenated in handler order. prompt: last handler that sets it wins.
						// preserveData: shallow-merged by key, later handlers win on a colliding key.
						const context =
							prior?.context || next.context ? [...(prior?.context ?? []), ...(next.context ?? [])] : undefined;
						const prompt = next.prompt ?? prior?.prompt;
						result = {
							...prior,
							...next,
							...(context ? { context } : {}),
							...(prompt !== undefined ? { prompt } : {}),
							...(prior?.preserveData || next.preserveData
								? { preserveData: { ...prior?.preserveData, ...next.preserveData } }
								: {}),
						};
					}

					if (event.type === "session_stop" && handlerResult) {
						const stopResult = handlerResult as SessionStopEventResult;
						if (stopResult.decision === "block") {
							return stopResult as RunnerEmitResult<TEvent>;
						}
						const continuationContext = stopResult.additionalContext || stopResult.reason;
						if (stopResult.continue === true && continuationContext) {
							if (result) {
								const prior = result as SessionStopEventResult;
								result = {
									continue: true,
									additionalContext: `${prior.additionalContext || prior.reason}\n\n${continuationContext}`,
								};
							} else {
								result = stopResult;
							}
						}
					}
				}
				turn?.release();
			}
		} finally {
			if (turns) for (const turn of turns.values()) turn.release();
		}

		// Handlers for these events export session-scoped environment (a session
		// id, per-session tool config). The shell spawn environment is a cached
		// copy that may predate them or belong to the previous session, so capture
		// process.env for it as soon as they have run. Only the main agent's events
		// do this: in-process subagents share process.env, and a subagent's session
		// start must not hand its values to the parent's commands. A process that
		// hosts several top-level sessions (ACP) still has one spawn environment,
		// which follows the latest of their events.
		if (ctx !== undefined && this.agent.kind === "main" && SESSION_IDENTITY_EVENTS[event.type] === true) {
			refreshShellConfigCache();
		}

		return result as RunnerEmitResult<TEvent>;
	}

	/**
	 * Queue an event behind each subscribed extension's earlier events before
	 * the first await, so every extension handles events in emission order even
	 * while an earlier-loaded extension is still handling one: otherwise a slow
	 * `tool_execution_start` handler lets the call's `tool_execution_end` reach
	 * later extensions first (#17680). Load order within one event is kept.
	 *
	 * An event waits for the extension's earlier deliveries at most `timeoutMs`
	 * after it was emitted, then runs out of order. Each handler run is capped
	 * by the same budget, so an extension that stalls on a stream of events
	 * (`tool_execution_update`) cannot build an unbounded serial backlog.
	 *
	 * Emits made inside a running handler (open handler scope) skip the queue:
	 * that handler may be awaiting them (`ctx.newSession()` from `agent_end`),
	 * and queueing them behind it, or behind a later extension still waiting
	 * for it, would deadlock until the handler timeout.
	 */
	#reserveDeliveryTurns(
		extensions: readonly Extension[],
		type: string,
		timeoutMs: number,
	): Map<Extension, DeliveryTurn> | undefined {
		const scope = this.#toolRegistrationScope.getStore();
		if (scope && !scope.closed) return undefined;
		const deadline = performance.now() + timeoutMs;
		let turns: Map<Extension, DeliveryTurn> | undefined;
		for (const ext of extensions) {
			if (!ext.handlers.get(type)?.length) continue;
			const ready = this.#deliveryTails.get(ext);
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#deliveryTails.set(ext, promise);
			const release = () => {
				resolve();
				if (this.#deliveryTails.get(ext) === promise) this.#deliveryTails.delete(ext);
			};
			turns ??= new Map();
			turns.set(ext, { ready, deadline, release });
		}
		return turns;
	}

	/**
	 * Run extension rewrites on a detached finalized assistant message. Text may
	 * change only in its original block position; all other metadata and blocks
	 * remain unchanged. Text replay signatures are tied to their original text.
	 *
	 * Handlers see a structured clone, but the result is rebuilt from the
	 * original blocks: unchanged blocks keep their identity and symbol-keyed
	 * provider markers (e.g. `kCursorExecResolved`, which `structuredClone`
	 * drops and without which agent-loop re-runs Cursor-settled tool calls).
	 */
	async emitAssistantMessage(
		message: AssistantMessage,
		signal?: AbortSignal,
	): Promise<AssistantMessage["content"] | undefined> {
		if (!this.hasHandlers("assistant_message")) return undefined;
		const ctx = this.createContext();
		const original = message.content;
		// Accepted text per block position; every other field comes from `original`.
		const texts = original.map(block => (block.type === "text" ? block.text : undefined));
		const isRewritten = (index: number) => {
			const block = original[index];
			return block?.type === "text" && texts[index] !== block.text;
		};
		const currentContent = (): AssistantMessage["content"] =>
			original.map((block, index) => {
				if (block.type !== "text" || !isRewritten(index)) return block;
				const { textSignature: _stale, ...rest } = block;
				return { ...rest, text: texts[index] as string };
			});
		const textMetadata = (block: TextContent) => {
			const { text: _text, textSignature: _textSignature, ...metadata } = block;
			return metadata;
		};

		extensions: for (const ext of this.extensions) {
			const handlers = ext.handlers.get("assistant_message");
			if (!handlers?.length) continue;
			for (const handler of handlers) {
				if (signal?.aborted) break extensions;
				// Detach the whole message, not just `content`: in-place edits to `usage`
				// or other fields must not leak into the finalized message.
				const presented = structuredClone({ ...message, content: currentContent() });
				const event: AssistantMessageRewriteEvent = { type: "assistant_message", message: presented };
				const result = (await this.#runHandlerWithTimeout(
					handler,
					event,
					ctx,
					ext,
					extensionHandlerTimeoutMs,
					undefined,
					signal,
				)) as AssistantMessageRewriteResult | undefined;
				if (signal?.aborted) break extensions;
				if (result?.content === undefined) continue;
				const replacement = result.content;
				// Compare against a fresh clone: the handler may have mutated `presented`.
				const expected = structuredClone(currentContent());
				if (
					!Array.isArray(replacement) ||
					replacement.length !== expected.length ||
					replacement.some((block, index) => {
						const previous = expected[index];
						if (!block || typeof block !== "object" || block.type !== previous?.type) return true;
						if (block.type !== "text") return !Bun.deepEquals(block, previous);
						return (
							typeof block.text !== "string" ||
							previous?.type !== "text" ||
							!Bun.deepEquals(textMetadata(block), textMetadata(previous))
						);
					})
				) {
					this.emitError({
						extensionPath: ext.path,
						event: "assistant_message",
						error: "content replacement may only change text in existing blocks; block positions, non-text blocks, and other metadata must remain unchanged",
					});
					continue;
				}
				for (const [index, block] of replacement.entries()) {
					if (block.type === "text") texts[index] = block.text;
				}
			}
		}
		return original.some((_block, index) => isRewritten(index)) ? currentContent() : undefined;
	}

	/**
	 * Emit `tool_result` to every subscribed extension. Returns the full
	 * `content`/`details`/`isError` triple only when a handler modified the
	 * result; joined `additionalContext` rides along whenever any handler set it.
	 */
	async emitToolResult(
		event: ToolResultEvent,
		agent?: ExtensionAgentIdentity,
	): Promise<ToolResultEventResult | undefined> {
		const ctx = this.createContext(undefined, undefined, agent);
		const currentEvent: ToolResultEvent = { ...event };
		let modified = false;
		const contexts: string[] = [];

		for (const ext of this.extensions) {
			const handlers = ext.handlers.get("tool_result");
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const handlerResult = (await this.#runHandlerWithTimeout(
					handler,
					currentEvent,
					ctx,
					ext,
					extensionHandlerTimeoutMs,
				)) as ToolResultEventResult | undefined;
				if (!handlerResult) continue;

				if (handlerResult.content !== undefined) {
					currentEvent.content = handlerResult.content;
					modified = true;
				}
				if (handlerResult.details !== undefined) {
					currentEvent.details = handlerResult.details;
					modified = true;
				}
				if (handlerResult.isError !== undefined) {
					currentEvent.isError = handlerResult.isError;
					modified = true;
				}
				if (isNonBlankContext(handlerResult.additionalContext)) {
					contexts.push(handlerResult.additionalContext);
				}
			}
		}

		const additionalContext = joinAdditionalContext(contexts);
		if (!modified) return additionalContext === undefined ? undefined : { additionalContext };

		return {
			content: currentEvent.content,
			details: currentEvent.details,
			isError: currentEvent.isError,
			...(additionalContext !== undefined ? { additionalContext } : {}),
		};
	}

	/**
	 * Run one pre-execution handler (`tool_call`, `tool_call_final`).
	 *
	 * Each handler is bounded by `extensionHandlers.toolCallTimeoutMs` (default
	 * 30s). This matches the timeout policy already applied to `emitToolResult` and every
	 * other handler routed through `#runHandlerWithTimeout`; without it a single
	 * hung extension (unresolved `await`, network call with no timeout) would
	 * park `ExtensionToolWrapper.execute` indefinitely and freeze tool
	 * dispatch — see issue #3948.
	 *
	 * On-timeout policy: **fail-closed** (return `{ block: true }`). This is
	 * symmetric with the existing error path below and safer for a
	 * pre-execution gate — an unresponsive extension MUST NOT be treated as
	 * silent consent to run the tool.
	 */
	#runToolCallHandler(
		handler: (event: ToolCallEvent | FinalToolCallEvent, ctx: ExtensionContext) => Promise<unknown>,
		event: ToolCallEvent | FinalToolCallEvent,
		ctx: ExtensionContext,
		ext: Extension,
		signal: AbortSignal | undefined,
	): Promise<ToolCallEventResult | undefined> {
		const timeoutMs = normalizeHandlerTimeout(
			(this.settings ? cfgExtensionHandlersToolCallTimeoutMs.get(this.settings) : undefined) ??
				extensionHandlerTimeoutMs,
		);
		return this.#runHandlerWithTimeout(
			handler,
			event,
			ctx,
			ext,
			timeoutMs,
			(kind, message) => ({
				block: true,
				reason:
					kind === "timeout"
						? `Extension ${ext.path} timed out after ${timeoutMs}ms`
						: `Extension ${ext.path} failed: ${message}`,
			}),
			signal,
		) as Promise<ToolCallEventResult | undefined>;
	}

	/**
	 * Emit `tool_call_final` after rewrites and approval; returns the first veto. Each handler gets its own
	 * copy of the event, and every other result is ignored.
	 */
	async emitFinalToolCall(
		event: FinalToolCallEvent,
		signal?: AbortSignal,
		agent?: ExtensionAgentIdentity,
	): Promise<ToolCallEventResult | undefined> {
		const ctx = this.createContext(undefined, undefined, agent);
		// Copied: a handler that suspends an extension splices the live list.
		for (const ext of this.extensions.slice()) {
			if (this.#suspendedExtensions.has(ext)) continue;
			for (const handler of ext.handlers.get("tool_call_final") ?? []) {
				const result = await this.#runToolCallHandler(handler, structuredClone(event), ctx, ext, signal);
				if (result?.block) return result;
			}
		}
		return undefined;
	}

	/**
	 * Emit a `tool_call` event to every subscribed extension before the tool executes.
	 *
	 * `agent` overrides `ctx.agent` when the tool runs for another agent sharing this runner.
	 */
	async emitToolCall(
		event: ToolCallEvent,
		signal?: AbortSignal,
		agent?: ExtensionAgentIdentity,
	): Promise<ToolCallEventResult | undefined> {
		const ctx = this.createContext(undefined, undefined, agent);
		let result: ToolCallEventResult | undefined;
		const aggregated = { input: undefined as ToolCallEventResult["input"], additionalContext: [] as string[] };

		// Copied: a handler that suspends an extension splices the live list.
		for (const ext of this.extensions.slice()) {
			if (this.#suspendedExtensions.has(ext)) continue;
			const handlers = ext.handlers.get("tool_call");
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const handlerResult = await this.#runToolCallHandler(handler, event, ctx, ext, signal);
				if (!handlerResult) continue;
				if (handlerResult.block) {
					return handlerResult;
				}
				const { additionalContext: _context, input: _input, ...controlResult } = handlerResult;
				accumulateToolCallResult(aggregated, handlerResult);
				result = controlResult;
			}
		}

		if (signal?.aborted) {
			return { block: true, reason: `Tool execution was cancelled while an extension handler was pending` };
		}
		return buildAggregatedToolCallResult(result, aggregated);
	}

	async emitUserBash(event: UserBashEvent): Promise<UserBashEventResult | undefined> {
		return this.emitUserEvent<UserBashEventResult>(event, "user_bash");
	}

	async emitUserPython(event: UserPythonEvent): Promise<UserPythonEventResult | undefined> {
		return this.emitUserEvent<UserPythonEventResult>(event, "user_python");
	}

	private async emitUserEvent<R>(
		event: UserBashEvent | UserPythonEvent,
		eventName: "user_bash" | "user_python",
	): Promise<R | undefined> {
		const ctx = this.createContext();

		for (const ext of this.extensions) {
			const handlers = ext.handlers.get(eventName);
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const handlerResult = await this.#runHandlerWithTimeout(
					handler,
					event,
					ctx,
					ext,
					extensionHandlerTimeoutMs,
				);
				if (handlerResult) {
					return handlerResult as R;
				}
			}
		}

		return undefined;
	}

	async emitResourcesDiscover(
		cwd: string,
		reason: ResourcesDiscoverEvent["reason"],
	): Promise<{
		skillPaths: Array<{ path: string; extensionPath: string }>;
		promptPaths: Array<{ path: string; extensionPath: string }>;
		themePaths: Array<{ path: string; extensionPath: string }>;
	}> {
		const ctx = this.createContext();
		const skillPaths: Array<{ path: string; extensionPath: string }> = [];
		const promptPaths: Array<{ path: string; extensionPath: string }> = [];
		const themePaths: Array<{ path: string; extensionPath: string }> = [];

		for (const ext of this.extensions) {
			const handlers = ext.handlers.get("resources_discover");
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const event: ResourcesDiscoverEvent = { type: "resources_discover", cwd, reason };
				const handlerResult = await this.#runHandlerWithTimeout(
					handler,
					event,
					ctx,
					ext,
					extensionHandlerTimeoutMs,
				);
				const result = handlerResult as ResourcesDiscoverResult | undefined;

				if (result?.skillPaths?.length) {
					skillPaths.push(...result.skillPaths.map(path => ({ path, extensionPath: ext.path })));
				}
				if (result?.promptPaths?.length) {
					promptPaths.push(...result.promptPaths.map(path => ({ path, extensionPath: ext.path })));
				}
				if (result?.themePaths?.length) {
					themePaths.push(...result.themePaths.map(path => ({ path, extensionPath: ext.path })));
				}
			}
		}

		return { skillPaths, promptPaths, themePaths };
	}

	/** Emit input event. Transforms chain, "handled" short-circuits. */
	async emitInput(
		text: string,
		images: ImageContent[] | undefined,
		source: "interactive" | "rpc" | "extension",
	): Promise<InputEventResult> {
		if (!this.hasHandlers("input")) return {};
		const ctx = this.createContext();
		let currentText = text;
		let currentImages = images;

		for (const ext of this.extensions) {
			for (const handler of ext.handlers.get("input") ?? []) {
				const event: InputEvent = { type: "input", text: currentText, images: currentImages, source };
				const result = (await this.#runHandlerWithTimeout(handler, event, ctx, ext, extensionHandlerTimeoutMs)) as
					| InputEventResult
					| undefined;
				if (result?.handled) return result;
				if (typeof result?.text === "string") currentText = result.text;
				if (Array.isArray(result?.images)) currentImages = result.images;
			}
		}
		const transformed: InputEventResult = {};
		if (currentText !== text) transformed.text = currentText;
		if (currentImages !== images) transformed.images = currentImages;
		return transformed;
	}

	/**
	 * Runs the `context` hooks over the request's messages. `onRewrite` hears, with the paths of the
	 * extensions whose handlers returned messages, when a history message ahead of a stable one now
	 * carries different bytes than it did on the previous pass, is left out, or is back after being
	 * left out: an extension rewrote what an earlier request sent.
	 */
	async emitContext(
		messages: AgentMessage[],
		signal?: AbortSignal,
		onRewrite?: (extensions: string[]) => void,
	): Promise<AgentMessage[]> {
		// Check if any extensions actually have context handlers before building
		// the context object or cloning; this runs on every provider request.
		if (!this.hasHandlers("context")) return messages;
		const ctx = this.createContext();

		let currentMessages: AgentMessage[];
		try {
			currentMessages = structuredClone(messages);
		} catch {
			// Messages may contain non-cloneable objects (e.g. in ToolResultMessage.details
			// or ProviderPayload). Fall back to a shallow array clone — extensions should
			// return new message arrays rather than mutating in place.
			currentMessages = [...messages];
		}
		for (let index = 0; index < currentMessages.length; index++) {
			const message = currentMessages[index];
			if (!message) continue;
			// `structuredClone` drops symbol-keyed provenance (per-call context, side-request
			// boundaries); carry the message-level markers over. Block-level ones stay dropped.
			const source = messages[index]!;
			if (message !== source) {
				for (const key of Object.getOwnPropertySymbols(source)) Reflect.set(message, key, Reflect.get(source, key));
			}
			setContextHistoryIndex(message, index);
		}

		const rewriters: string[] = [];
		for (const ext of this.extensions) {
			const handlers = ext.handlers.get("context");
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const event: ContextEvent = { type: "context", messages: currentMessages };
				const handlerResult = await this.#runHandlerWithTimeout(
					handler,
					event,
					ctx,
					ext,
					extensionHandlerTimeoutMs,
					undefined,
					signal,
				);

				if (handlerResult && (handlerResult as ContextEventResult).messages) {
					const nextMessages = (handlerResult as ContextEventResult).messages!;
					if (!rewriters.includes(ext.path)) rewriters.push(ext.path);
					for (let index = 0; index < nextMessages.length; index++) {
						const message = nextMessages[index];
						if (!message || getContextHistoryIndex(message) !== undefined) continue;
						const previousMessage = currentMessages[index];
						if (!previousMessage) continue;
						const historyIndex = getContextHistoryIndex(previousMessage);
						if (historyIndex === undefined) continue;
						setContextHistoryIndex(message, historyIndex);
						if (!Bun.deepEquals(message, previousMessage)) clearContextHistoryIndex(message);
					}
					// Dropped after pairing, so a dropped entry does not shift later ones off their history slot.
					currentMessages = dropMalformedContextMessages(nextMessages, count =>
						this.emitError({
							extensionPath: ext.path,
							event: "context",
							error: `context handler returned ${count} message(s) without valid content; they were not sent`,
						}),
					);
				}
			}
		}

		// An aborted handler is skipped and its input kept unchanged. Never hand that
		// untransformed (possibly unredacted) context back to a caller as if every hook ran,
		// nor compare the next pass with it: it is never sent.
		if (signal?.aborted) {
			for (const message of messages) clearContextHistoryIndex(message);
			signal.throwIfAborted();
		}

		const carried = new Set<number>();
		for (const message of currentMessages) {
			const historyIndex = getContextHistoryIndex(message);
			if (historyIndex !== undefined) carried.add(historyIndex);
		}
		// History index of the first message the previous pass sent and this one leaves out.
		let firstDropped = Number.POSITIVE_INFINITY;
		for (let index = 0; index < messages.length; index++) {
			if (carried.has(index)) continue;
			const message = messages[index]!;
			if (this.#contextProjections.has(message) && !this.#contextWithheld.has(message)) {
				firstDropped = Math.min(firstDropped, index);
			}
			this.#contextWithheld.add(message);
		}

		// A changed projection rewrites the cached prefix only when a stable message follows it; a
		// changed tail (a hook decorating the newest message each call) is per-call, not a rewrite.
		let changedBefore = false;
		// A message that is back after being left out moves only what the previous pass sent behind it;
		// ahead of messages that were not sent either, it is an append.
		let restoredBefore = false;
		let rewrote = false;
		for (let index = 0; index < currentMessages.length; index++) {
			const message = currentMessages[index]!;
			const historyIndex = getContextHistoryIndex(message);
			const historyMessage = historyIndex === undefined ? undefined : messages[historyIndex];
			if (historyMessage && historyIndex !== undefined) setContextHistoryIndex(historyMessage, historyIndex);
			const unchanged = historyMessage !== undefined && Bun.deepEquals(message, historyMessage);
			clearContextHistoryIndex(message);
			if (historyMessage) clearContextHistoryIndex(historyMessage);
			const restored = historyMessage !== undefined && this.#contextWithheld.delete(historyMessage);
			const sentBefore = historyMessage !== undefined && !restored && this.#contextProjections.has(historyMessage);
			if (historyIndex !== undefined && historyIndex > firstDropped) changedBefore = true;
			const moved = changedBefore || (restoredBefore && sentBefore);
			if (restored) restoredBefore = true;
			if (unchanged) {
				// A hook that stops rewriting a message it rewrote before moves the sent bytes back:
				// a change like any other.
				const reverted = (this.#contextProjections.get(historyMessage) ?? null) !== null;
				this.#contextProjections.set(historyMessage, null);
				// Hand back the original: `structuredClone` drops symbol-keyed provenance (per-call
				// context, side-turn boundaries), and conversion caches key on message identity.
				currentMessages[index] = historyMessage;
				if (moved) rewrote = true;
				if (reverted && !restored) changedBefore = true;
				continue;
			}
			const projection = historyMessage ? this.#projectionChange(historyMessage, message) : "new";
			if (projection !== "same") markPerCallContextMessage(message);
			if (projection === "same" && moved) rewrote = true;
			if (projection === "changed" && !restored) changedBefore = true;
		}
		for (const message of messages) clearContextHistoryIndex(message);
		if (rewrote) onRewrite?.(rewriters);
		return currentMessages;
	}

	/**
	 * Whether a hook-rewritten history message carries the same bytes it carried
	 * on the previous pass. A first sighting counts as repeated: the message is
	 * new to the tail, and treating it as volatile would keep the rolling
	 * Anthropic breakpoint off every message a tool loop appends. A projection
	 * that later differs is marked per-call from then on, call by call.
	 */
	#projectionChange(historyMessage: AgentMessage, message: AgentMessage): "same" | "changed" | "unhashable" {
		let projection: number | bigint;
		try {
			projection = Bun.hash(JSON.stringify(message));
		} catch {
			return "unhashable";
		}
		const previous = this.#contextProjections.get(historyMessage);
		this.#contextProjections.set(historyMessage, projection);
		return previous === undefined || previous === projection ? "same" : "changed";
	}

	/** Runs request payload hooks with the model used for that provider request. */
	async emitBeforeProviderRequest(
		payload: unknown,
		model?: Model,
		signal?: AbortSignal,
	): Promise<BeforeProviderRequestEventResult> {
		if (!this.hasHandlers("before_provider_request")) return payload;
		const ctx = this.createContext(model);
		let currentPayload = payload;

		for (const ext of this.extensions) {
			const handlers = ext.handlers.get("before_provider_request");
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const event: BeforeProviderRequestEvent = {
					type: "before_provider_request",
					payload: currentPayload,
				};
				const handlerResult = await this.#runHandlerWithTimeout(
					handler,
					event,
					ctx,
					ext,
					extensionHandlerTimeoutMs,
					undefined,
					signal,
				);
				if (handlerResult !== undefined) {
					currentPayload = handlerResult;
				}
			}
		}

		return currentPayload;
	}

	/** Runs response hooks with the model that produced that provider response. */
	async emitAfterProviderResponse(
		response: ProviderResponseMetadata,
		model?: Model,
		signal?: AbortSignal,
	): Promise<void> {
		if (!this.hasHandlers("after_provider_response")) return;
		const ctx = this.createContext(model);

		for (const ext of this.extensions) {
			const handlers = ext.handlers.get("after_provider_response");
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const event: AfterProviderResponseEvent = {
					type: "after_provider_response",
					status: response.status,
					headers: response.headers,
					requestId: response.requestId,
					metadata: response.metadata,
					credentialId: response.credentialId,
				};
				await this.#runHandlerWithTimeout(handler, event, ctx, ext, extensionHandlerTimeoutMs, undefined, signal);
			}
		}
	}

	async emitBeforeAgentStart(
		prompt: string,
		images: ImageContent[] | undefined,
		systemPrompt: string[],
		reason: BeforeAgentStartEvent["reason"] = "prompt",
	): Promise<BeforeAgentStartCombinedResult | undefined> {
		if (!this.hasHandlers("before_agent_start")) return undefined;
		const ctx = this.createContext();
		const messages: NonNullable<BeforeAgentStartEventResult["message"]>[] = [];
		let currentSystemPrompt = systemPrompt;
		let systemPromptModified = false;

		for (const ext of this.extensions) {
			const handlers = ext.handlers.get("before_agent_start");
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const event: BeforeAgentStartEvent = {
					type: "before_agent_start",
					reason,
					prompt,
					images,
					systemPrompt: currentSystemPrompt,
				};
				const handlerResult = await this.#runHandlerWithTimeout(
					handler,
					event,
					ctx,
					ext,
					extensionHandlerTimeoutMs,
				);

				if (handlerResult) {
					const result = handlerResult as BeforeAgentStartEventResult;
					if (result.message) {
						messages.push(result.message);
					}
					if (result.systemPrompt !== undefined) {
						currentSystemPrompt =
							typeof result.systemPrompt === "string" ? [result.systemPrompt] : result.systemPrompt;
						systemPromptModified = true;
					}
				}
			}
		}

		if (messages.length > 0 || systemPromptModified) {
			return {
				messages: messages.length > 0 ? messages : undefined,
				systemPrompt: systemPromptModified ? currentSystemPrompt : undefined,
			};
		}

		return undefined;
	}

	/**
	 * Runs `before_subagent_spawn` handlers; a `block` short-circuits, the last defined `model` wins.
	 * `signal` (the spawn's abort signal) cancels an awaiting handler instead of parking until the timeout.
	 */
	async emitBeforeSubagentSpawn(
		event: BeforeSubagentSpawnEvent,
		signal?: AbortSignal,
	): Promise<BeforeSubagentSpawnEventResult | undefined> {
		if (!this.hasHandlers("before_subagent_spawn")) return undefined;
		const ctx = this.createContext();
		let chosen: Pick<BeforeSubagentSpawnEventResult, "model" | "note"> | undefined;

		for (const ext of this.extensions) {
			const handlers = ext.handlers.get("before_subagent_spawn");
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const handlerResult = await this.#runHandlerWithTimeout(
					handler,
					event,
					ctx,
					ext,
					extensionHandlerTimeoutMs,
					undefined,
					signal,
				);
				if (!handlerResult) continue;
				const result = handlerResult as BeforeSubagentSpawnEventResult;
				if (result.block) return result;
				if (result.model !== undefined) chosen = { model: result.model, note: result.note };
			}
		}

		return chosen;
	}
}
