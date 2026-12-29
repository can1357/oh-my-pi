/**
 * Wire model of agent sessions homed on another thread.
 *
 * A worker's `SessionPublisher` pushes a {@link PublishedSessionState} (plus the
 * message list, every provider request's facts and, while watched, the event
 * stream) to the main thread, where
 * a `RemoteAgentSession` serves the {@link AgentSessionHandle} surface from it,
 * deriving on main what reads main-owned data (see {@link PublishedSessionState}).
 * Workers reach sessions homed elsewhere through `PeerAgentSession`, which
 * reads the same fields from main through {@link SessionBridgeProtocol.read}.
 *
 * While main watches a session (the main-thread TUI focused on it, or any
 * other main subscriber), the publisher also pushes a {@link SessionViewState}
 * and the session's entry list, which back the `AgentViewSession` surface of
 * the mirror; unwatched sessions never pay for them.
 *
 * Everything here is data: models, messages, and events pass through
 * {@link toWireData}, which strips functions and flattens foreign class
 * instances so a session's state never drags live objects across a link. The
 * exceptions are main-owned objects a worker session was built over (its
 * model registry, async job manager, settings, extension-root provider), which
 * travel back to main as references to the originals.
 */
import type { AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Effort, ImageContent, Model, ServiceTierByFamily, ToolResultMessage, UsageReport } from "@oh-my-pi/pi-ai";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import type { IrcMessage } from "../irc/irc-types";
import type { TodoPhase } from "../tools/details/todo";
import type { AsyncJobManagerApi } from "../async";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { PendingWake } from "../session/owner-wake";
import type { Rule } from "../capability/rule";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { ModelRegistry } from "../config/model-registry";
import type { OverlayLayers, Settings } from "../config/settings";
import type { ContextUsage } from "../extensibility/extensions/types";
import type { Skill } from "../extensibility/skills";
import type { GoalModeState } from "../goals/state";
import type {
	AgentModelChange,
	AgentModelSelectionState,
	AgentSessionAdvisorOverview,
	AgentSessionHandle,
	AgentViewToolSchema,
	InheritedContext,
	TemporaryModelOptions,
	ToolExecutionUpdateEvent,
} from "../session/agent-session-handle";
import type { AgentSessionEvent, AgentSessionEventListener } from "../session/agent-session-events";
import type {
	AgentSessionDisposeOptions,
	EphemeralTurnOptions,
	EphemeralTurnResult,
	Prewalk,
	PromptOptions,
	HeadReload,
	QueueSnapshot,
	ResolvedRoleModel,
	RestoredQueuedMessage,
	RoleModelCycleResult,
	SessionStats,
	SteerOptions,
} from "../session/agent-session-types";
import type { IdleMaintenanceOptions } from "../session/idle-maintenance";
import type { CustomMessage } from "../session/messages";
import type { RequestTraceState } from "../session/request-trace";
import type { ServingModel } from "../session/retry-fallback-chains";
import type { RawSseDebugDelta } from "../debug/raw-sse-buffer";
import type { ModelUsageRecord, SessionEntry, SessionSpend, UsageStatistics } from "../session/session-entries";
import type { TranscriptViewOptions } from "../session/transcript-view";
import type { AgentDefinition } from "../task/types";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import type { UserAsk } from "../tools/tool-guard";
import type { TokenRateSnapshot } from "../utils/token-rate";
import type { RemoteObject, RpcMethod } from "./rpc";

/**
 * What main's `TokenRateMirror` of a watched session lacks after a forwarded
 * event: the worker meter's full snapshot once it changed beyond appending,
 * else the text it appended to its open bucket — `true` when that is exactly
 * the event's {@link meteredDelta}. Absent when the meter did not change.
 */
export type TokenRateUpdate = TokenRateSnapshot | string | true;

/**
 * How one wire value became the next ({@link diffWireValue}): `v` replaces it, `a` appends to a
 * string, `o` patches a plain record's fields (`d`: fields removed), `l` resizes an array and
 * `i` patches its entries.
 */
export type WirePatch =
	| { readonly v: unknown }
	| { readonly a: string }
	| { readonly o: Readonly<Record<string, WirePatch>>; readonly d?: readonly string[] }
	| { readonly l: number; readonly i: ReadonlyArray<readonly [index: number, patch: WirePatch]> };

/**
 * A streamed `message_update` whose message (which its `assistantMessageEvent.partial` is)
 * crosses as a patch of the message forwarded before it: the full partial grows with every
 * delta, and re-sending it made one streamed message cost quadratic bytes.
 */
export interface WireStreamUpdate {
	readonly type: "message_update";
	readonly assistantMessageEvent: Readonly<Record<string, unknown>>;
	readonly patch: WirePatch;
}

/** Delta from the last execution update of this call, not the last event across all calls. */
export interface WireToolUpdate {
	readonly type: "tool_execution_update";
	readonly toolCallId: string;
	readonly toolPatch: WirePatch;
}

export type WireSessionEvent = AgentSessionEvent | WireStreamUpdate | WireToolUpdate;

/**
 * Tool progress is not an immutable assistant snapshot. A tool can keep filling
 * the same details object or array between callbacks. Detach the wire containers
 * while sharing strings (notably the growing output preview) with the producer.
 */
function snapshotToolData(value: unknown): unknown {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(snapshotToolData);
	if (!isPlainObject(value)) return structuredClone(value);
	const copy = { ...value };
	for (const key in copy) {
		if (typeof copy[key] === "object") copy[key] = snapshotToolData(copy[key]);
	}
	return copy;
}

function isToolUpdate(value: unknown): value is ToolExecutionUpdateEvent {
	return (
		isPlainObject(value) &&
		value.type === "tool_execution_update" &&
		typeof value.toolCallId === "string" &&
		typeof value.toolName === "string"
	);
}

/** Record the queued snapshot as the next base. A failed send invalidates all queued bases. */
export function encodeToolUpdate(
	bases: Map<string, ToolExecutionUpdateEvent>,
	event: ToolExecutionUpdateEvent,
): ToolExecutionUpdateEvent | WireToolUpdate {
	const previous = bases.get(event.toolCallId);
	const next = snapshotToolData(toWireData(event));
	if (!isToolUpdate(next)) throw new Error("Invalid tool execution update");
	bases.set(event.toolCallId, next);
	if (!previous) return next;
	return {
		type: "tool_execution_update",
		toolCallId: event.toolCallId,
		toolPatch: diffWireValue(previous, next) ?? { o: {} },
	};
}

/** Rebuild the full event before updating the active tool map or dispatching to subscribers. */
export function rebuildToolUpdate(
	bases: ReadonlyMap<string, ToolExecutionUpdateEvent>,
	update: WireToolUpdate,
): ToolExecutionUpdateEvent {
	const next = applyWirePatch(bases.get(update.toolCallId), update.toolPatch);
	if (!isToolUpdate(next)) throw new Error(`Missing tool update base for ${update.toolCallId}`);
	return next;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Patch turning `previous` into `next`, its values in {@link toWireData} form; undefined when
 * they are identical. Unchanged subtrees must keep their identity (the agent loop's
 * incremental snapshots share every untouched block), so the walk is proportional to what
 * changed.
 */
export function diffWireValue(previous: unknown, next: unknown): WirePatch | undefined {
	if (previous === next) return undefined;
	if (typeof previous === "string" && typeof next === "string") {
		return next.length > previous.length && next.startsWith(previous)
			? { a: next.slice(previous.length) }
			: { v: next };
	}
	if (Array.isArray(previous) && Array.isArray(next)) {
		const entries: Array<readonly [number, WirePatch]> = [];
		for (let index = 0; index < next.length; index++) {
			const patch = index < previous.length ? diffWireValue(previous[index], next[index]) : { v: wire(next[index]) };
			if (patch) entries.push([index, patch]);
		}
		return entries.length === 0 && previous.length === next.length ? undefined : { l: next.length, i: entries };
	}
	if (isPlainObject(previous) && isPlainObject(next)) {
		const fields: Record<string, WirePatch> = {};
		let changed = false;
		for (const key in next) {
			if (!Object.hasOwn(next, key)) continue;
			// A patch record cannot assign this key without invoking the prototype setter.
			if (key === "__proto__") return { v: wire(next) };
			const value = next[key];
			if (typeof value === "function" || typeof value === "symbol") continue;
			const patch = Object.hasOwn(previous, key) ? diffWireValue(previous[key], value) : { v: wire(value) };
			if (!patch) continue;
			fields[key] = patch;
			changed = true;
		}
		const removed: string[] = [];
		// A field the wire drops (function, symbol) counts as absent on both sides.
		const crosses = (value: unknown): boolean => typeof value !== "function" && typeof value !== "symbol";
		for (const key in previous) {
			if (!Object.hasOwn(previous, key) || !crosses(previous[key])) continue;
			if (!Object.hasOwn(next, key) || !crosses(next[key])) removed.push(key);
		}
		if (!changed && removed.length === 0) return undefined;
		return removed.length > 0 ? { o: fields, d: removed } : { o: fields };
	}
	return { v: wire(next) };
}

/** Apply a {@link diffWireValue} patch to `previous`, copying only the changed path. */
export function applyWirePatch(previous: unknown, patch: WirePatch): unknown {
	if ("v" in patch) return patch.v;
	if ("a" in patch) return `${previous as string}${patch.a}`;
	if ("l" in patch) {
		const copy = (previous as unknown[]).slice(0, patch.l);
		copy.length = patch.l;
		for (const [index, entry] of patch.i) copy[index] = applyWirePatch(copy[index], entry);
		return copy;
	}
	const copy: Record<string, unknown> = { ...(previous as Record<string, unknown>) };
	if (patch.d) for (const key of patch.d) Reflect.deleteProperty(copy, key);
	for (const key in patch.o) copy[key] = applyWirePatch(copy[key], patch.o[key]);
	return copy;
}

/** Streamed text a `message_update` carries for the tok/s meter, if any. */
export function meteredDelta(event: AgentSessionEvent): string | undefined {
	if (event.type !== "message_update") return undefined;
	const delta = event.assistantMessageEvent;
	return delta.type === "text_delta" || delta.type === "thinking_delta" || delta.type === "toolcall_delta"
		? delta.delta
		: undefined;
}

/** Data a session homed on another thread exposes synchronously. */
export interface SessionMirrorState {
	isStreaming: boolean;
	runStartedAt: number | undefined;
	ircWakesPending: boolean;
	hasPendingWake: boolean;
	/** Senders with a message still queued for a turn of its own (backs `hasQueuedIrcFrom`). */
	ircQueuedFrom: string[];
	isPaused: boolean;
	streamMessage: AgentMessage | null;
	pendingToolCalls: string[];
	model: Model | undefined;
	servingModel: ServingModel | undefined;
	thinkingLevel: ThinkingLevel | undefined;
	sessionFile: string | undefined;
	sessionId: string;
	/** Ids the conversation had before a write conflict gave it a new one (backs `continuesSession`). */
	movedOffSessionIds: readonly string[];
	cwd: string;
	artifactsDir: string | null;
	usageStatistics: UsageStatistics;
	forkBaseline: SessionSpend | undefined;
	sessionStats: SessionStats;
	advisorOverview: AgentSessionAdvisorOverview;
	sessionAgents: AgentDefinition[];
	hindsightActive: boolean;
	effectiveExtensionRoots: EffectiveExtensionRoots;
}

/**
 * What a worker's publisher keeps main's mirror of one session current with:
 * {@link SessionMirrorState} minus what main derives from its own data, so a
 * flush never reads main synchronously. The mirror adds the subagent tree's AI
 * credits to `ownSessionStats` from main's registry, and reads main-owned wake
 * sources and extension roots on main.
 */
export interface PublishedSessionState extends Omit<
	SessionMirrorState,
	"sessionStats" | "effectiveExtensionRoots" | "hasPendingWake"
> {
	/** Locally decided, or which of main's wake sources can make the session act again. */
	pendingWake: PendingWake;
	/** `getSessionStats()` without `aiu`, whose subagent-tree part main sums from its registry. */
	ownSessionStats: SessionStats;
	/**
	 * The session's extension roots: the provider itself when it is main's own
	 * (a worker spawn's or revive's inherited policy, sent back as the original),
	 * otherwise the value the worker-local provider returned.
	 */
	extensionRoots: EffectiveExtensionRoots | (() => EffectiveExtensionRoots);
}

/** One field of {@link SessionMirrorState}. */
export type SessionStateField = keyof SessionMirrorState;

/** Fields a worker can read on a session homed elsewhere (the others only back a query main answers). */
export type PeerStateField = Exclude<SessionStateField, "ircQueuedFrom" | "movedOffSessionIds">;

/** Change to a mirrored message list. */
export type SessionMessagesDelta =
	| { readonly kind: "append"; readonly messages: AgentMessage[] }
	| { readonly kind: "replace"; readonly messages: AgentMessage[] };

/** Run-state transition reported by `subscribeRunState`. */
export type SessionRunState = "running" | "idle";

/** Change to a mirrored session entry list. */
export type SessionEntriesDelta =
	| { readonly kind: "append"; readonly entries: SessionEntry[] }
	| { readonly kind: "replace"; readonly entries: SessionEntry[] };

/**
 * Where a worker session's settings come from: the main instance its worker
 * chain mirrors (null when the chain's root is a worker-local instance) and the
 * own layers of every worker-local overlay below it, outermost first. Main
 * rebuilds an equivalent with `restoreOverlay`.
 */
export interface SessionSettingsSource {
	readonly base: Settings | null;
	readonly layers: OverlayLayers[];
}

/** User-authored queued messages in queue order, as `popLastQueuedMessage` restores them. */
export interface SessionRestorableQueue {
	readonly steering: SessionQueuedEntry[];
	readonly followUp: SessionQueuedEntry[];
}

/**
 * One user-authored queued message under the id its home tagged it with. The
 * id stays put while the message sits in a queue; a message that goes back to
 * a queue after it was claimed for delivery comes back under a fresh id.
 */
export interface SessionQueuedEntry {
	readonly id: string;
	readonly message: RestoredQueuedMessage;
	/** Already claimed for delivery (its batch is being prepared); not restorable. */
	readonly claimed: boolean;
}

/** View-only data of a worker-homed session, published while main watches it (see the module doc). */
export interface SessionViewState {
	/** Provider-facing session id (`AgentSession.sessionId`). */
	providerSessionId: string;
	sessionName: string | undefined;
	leafId: string | null;
	/** Effort applied to the agent loop (`agent.state.thinkingLevel`). */
	agentEffort: Effort | undefined;
	tools: AgentViewToolSchema[];
	/** Every registered tool name (active or not), which `getToolByName` can answer for. */
	toolNames: string[];
	/** The registered names that came from a built-in factory. */
	builtInTools: string[];
	pendingToolResults: ToolResultMessage[];
	/** Tool calls emitted by the current run (kept live by a mid-turn transcript rebuild). */
	runToolCallIds: string[];
	systemPrompt: string[];
	activeRepoRoot?: string;
	skills: Skill[];
	/** TTSR rules; null when the session has no TTSR manager. */
	rules: Rule[] | null;
	/** Published only while idle (false mid-run), the one time the retry hint reads it. */
	hasAbortedToolCallTail: boolean;
	isAutoThinking: boolean;
	isCompacting: boolean;
	compactionSpeculation: "idle" | "running" | "armed";
	contextUsageRevision: number;
	contextUsage: ContextUsage | undefined;
	isRetrying: boolean;
	isRetryRequestInFlight: boolean;
	retryAttempt: number;
	isTtsrAbortPending: boolean;
	hasInterruptibleInput: boolean;
	autoResolvedThinkingLevel: Effort | undefined;
	configuredThinkingLevel: ConfiguredThinkingLevel | undefined;
	availableEffortSelectors: ConfiguredThinkingLevel[];
	serviceTierByFamily: ServiceTierByFamily;
	fastModeActive: boolean;
	anthropicSlowModeLabel: string | undefined;
	prewalk: Prewalk | undefined;
	goalMode: GoalModeState | undefined;
	advisorCost: number;
	advisorUsingSubscription: boolean;
	todoPhases: TodoPhase[];
	queuedMessages: QueueSnapshot;
	restorableQueue: SessionRestorableQueue;
	ephemeralMaxTokensPreservesRequest: boolean;
	settings: SessionSettingsSource;
	/**
	 * Latest updates of tools still running. Sent only in the full snapshot that
	 * starts a watch; main keeps it current from the forwarded event stream.
	 */
	activeToolExecutionUpdates: ToolExecutionUpdateEvent[];
}

/** Payload of {@link SessionBridgeProtocol.opened}. */
export interface SessionOpened {
	readonly key: string;
	/** Registry id the session runs as, when it has one. */
	readonly agentId: string | undefined;
	/** The worker's publisher, imported on main as a `SessionHostClient`. */
	readonly host: object;
	readonly state: PublishedSessionState;
	readonly messages: AgentMessage[];
	/** Main registry the session's registry mirrors; null when the worker built its own. */
	readonly modelRegistry: ModelRegistry | null;
	/** Main async job manager the session registers jobs with; null when it has none or a worker-local one. */
	readonly asyncJobManager: AsyncJobManagerApi | null;
	/** Main agent registry, when the worker session has a proxy for it. */
	readonly agentRegistry: AgentRegistryApi | null;
}

/** Abort options of `AgentSessionHandle.abort`. */
export interface SessionAbortOptions {
	goalReason?: "interrupted" | "internal";
	reason?: string;
	preserveCompaction?: boolean;
	deliverQueuedMessages?: boolean;
	detachTools?: boolean;
}

/**
 * Remote-object protocol (kind `"agent-session-host"`) the main thread speaks
 * to a worker's publisher: commands on the worker-homed session plus the
 * event-stream watch toggle.
 */
export type SessionHostProtocol = {
	prompt: RpcMethod<[text: string, options?: PromptOptions], boolean>;
	steer: RpcMethod<[text: string, images?: ImageContent[], options?: SteerOptions], void>;
	abort: RpcMethod<[options?: SessionAbortOptions], void>;
	dispose: RpcMethod<[options?: AgentSessionDisposeOptions], void>;
	deliverIrcMessage: RpcMethod<[msg: IrcMessage], "injected" | "woken">;
	waitForIrcReplies: RpcMethod<[], void>;
	applyAgentModelChange: RpcMethod<[change: AgentModelChange], AgentModelSelectionState>;
	setWorkPoolYieldItems: RpcMethod<[items: readonly WorkPoolYieldItem[]], void>;
	reloadContext: RpcMethod<[keepCache?: boolean], HeadReload>;
	inheritableContext: RpcMethod<[], InheritedContext>;
	userAsk: RpcMethod<[], UserAsk>;
	emitIrcRelayObservation: RpcMethod<[record: CustomMessage], void>;
	/** Start (true) or stop (false) forwarding the full event stream and the view state. */
	watch: RpcMethod<[on: boolean], void>;
	settleInFlightMessagePersistence: RpcMethod<[], void>;
	setThinkingLevel: RpcMethod<[level: ConfiguredThinkingLevel | undefined, persist?: boolean], void>;
	/**
	 * Retire queued message `id` (main restored it): take it out of its queue,
	 * or keep whatever holds it aside from putting it back. Resolves once it can
	 * never be delivered.
	 */
	popQueuedMessage: RpcMethod<[id: string], void>;
	withdrawQueuedInput: RpcMethod<[], RestoredQueuedMessage[]>;
	setTodoPhases: RpcMethod<[phases: TodoPhase[]], void>;
	appendCustomEntry: RpcMethod<[customType: string, data: unknown], void>;
	appendModelUsage: RpcMethod<[usage: ModelUsageRecord, owner: { sessionId: string; parentId: string | null }], void>;
	flushSession: RpcMethod<[], void>;
	ensureOnDisk: RpcMethod<[], void>;
	getArtifactPath: RpcMethod<[id: string], string | null>;
	resume: RpcMethod<[], void>;
	retry: RpcMethod<[], boolean>;
	abortRetry: RpcMethod<[], void>;
	abortCompaction: RpcMethod<[reason?: unknown], void>;
	setModelTemporary: RpcMethod<
		[model: Model, thinkingLevel?: ConfiguredThinkingLevel, options?: TemporaryModelOptions],
		void
	>;
	cycleRoleModels: RpcMethod<
		[roleOrder: readonly string[], direction?: "forward" | "backward"],
		RoleModelCycleResult | undefined
	>;
	applyRoleModel: RpcMethod<[entry: ResolvedRoleModel], void>;
	fetchUsageReports: RpcMethod<[signal?: AbortSignal, background?: boolean], UsageReport[] | null>;
	runEphemeralTurn: RpcMethod<[args: EphemeralTurnOptions], EphemeralTurnResult>;
	exportToHtml: RpcMethod<[outputPath?: string, useUserThemes?: boolean], string>;
	enableIdleMaintenance: RpcMethod<[options: IdleMaintenanceOptions], void>;
	refreshIdleMaintenance: RpcMethod<[], void>;
	/** Fail the session's live request as a stream stall (the mirror's F5 / Abort & retry). */
	restartRequest: RpcMethod<[], void>;
	/** Forward the session's raw SSE capture to `sink` until the returned callable stops it. */
	watchRawSse: RpcMethod<[sink: (delta: RawSseDebugDelta) => void], () => void>;
	/** The session's captured raw SSE stream as text. */
	rawSseText: RpcMethod<[], string>;
	/** Render the session's full branch transcript on its home thread. */
	renderTranscript: RpcMethod<[options: TranscriptViewOptions], string>;
};

/** One event and the meter update to apply before exposing it to main's subscribers. */
export type SessionEventFrame = [event: WireSessionEvent, tokenRate: TokenRateUpdate | undefined];

/**
 * Remote-object protocol (kind `"agent-session-bridge"`) a worker speaks to
 * its main-thread bridge: publisher notifications for sessions homed on the
 * worker, and peer access to sessions homed elsewhere (main answers from its
 * local session or its mirror, and routes commands to the home thread).
 */
export type SessionBridgeProtocol = {
	opened: RpcMethod<[opened: SessionOpened], void>;
	patch: RpcMethod<[key: string, patch: Partial<PublishedSessionState>], void>;
	messages: RpcMethod<[key: string, delta: SessionMessagesDelta], void>;
	/** A forwarded event, with what main's tok/s mirror lacks after it (see {@link TokenRateUpdate}). */
	event: RpcMethod<[key: string, ...event: SessionEventFrame], void>;
	/** A burst of stream updates in emission order, each with its own meter delta. */
	streamEvents: RpcMethod<[key: string, events: SessionEventFrame[]], void>;
	/** A request's facts at home: a begin, a milestone, or the once-a-second refresh while live. */
	request: RpcMethod<[key: string, state: RequestTraceState], void>;
	runState: RpcMethod<[key: string, state: SessionRunState], void>;
	/**
	 * Watch started: the full view state, what main's entry list (kept across
	 * watches) lacks (undefined when it is current), and the session's tok/s
	 * meter, which main then keeps current from forwarded events.
	 */
	view: RpcMethod<
		[key: string, state: SessionViewState, entries: SessionEntriesDelta | undefined, tokenRate: TokenRateSnapshot],
		void
	>;
	viewPatch: RpcMethod<[key: string, patch: Partial<SessionViewState>], void>;
	/**
	 * Synchronous, from the agent's queued-message gate: queued entries `ids` are
	 * about to be delivered. Returns those main already restored (they must be
	 * dropped); the rest count as claimed and are no longer restorable on main.
	 */
	claimQueued: RpcMethod<[key: string, ids: string[]], string[]>;
	entries: RpcMethod<[key: string, delta: SessionEntriesDelta], void>;
	closed: RpcMethod<[key: string], void>;
	read: RpcMethod<[session: AgentSessionHandle, fields: readonly PeerStateField[]], Partial<SessionMirrorState>>;
	readMessages: RpcMethod<[session: AgentSessionHandle], AgentMessage[]>;
	renderTranscript: RpcMethod<[session: AgentSessionHandle, options: TranscriptViewOptions], string | null>;
	hasQueuedIrcFrom: RpcMethod<[session: AgentSessionHandle, from: string], boolean>;
	continuesSession: RpcMethod<[session: AgentSessionHandle, sessionId: string], boolean>;
	subscribe: RpcMethod<[session: AgentSessionHandle, listener: AgentSessionEventListener], () => void>;
	subscribeRunState: RpcMethod<[session: AgentSessionHandle, listener: (state: SessionRunState) => void], () => void>;
	prompt: RpcMethod<[session: AgentSessionHandle, text: string, options?: PromptOptions], boolean>;
	steer: RpcMethod<[session: AgentSessionHandle, text: string, images?: ImageContent[], options?: SteerOptions], void>;
	abort: RpcMethod<[session: AgentSessionHandle, options?: SessionAbortOptions], void>;
	dispose: RpcMethod<[session: AgentSessionHandle, options?: AgentSessionDisposeOptions], void>;
	deliverIrcMessage: RpcMethod<[session: AgentSessionHandle, msg: IrcMessage], "injected" | "woken">;
	waitForIrcReplies: RpcMethod<[session: AgentSessionHandle], void>;
	applyAgentModelChange: RpcMethod<[session: AgentSessionHandle, change: AgentModelChange], AgentModelSelectionState>;
	setWorkPoolYieldItems: RpcMethod<[session: AgentSessionHandle, items: readonly WorkPoolYieldItem[]], void>;
	reloadContext: RpcMethod<[session: AgentSessionHandle, keepCache?: boolean], HeadReload>;
	inheritableContext: RpcMethod<[session: AgentSessionHandle], InheritedContext>;
	userAsk: RpcMethod<[session: AgentSessionHandle], UserAsk>;
	emitIrcRelayObservation: RpcMethod<[session: AgentSessionHandle, record: CustomMessage], void>;
};

/** Worker-side proxy of the main thread's bridge (remote-object kind `"agent-session-bridge"`). */
export class SessionBridgeClient {
	constructor(readonly remote: RemoteObject<SessionBridgeProtocol>) {}
}

/** Readers of every {@link PeerStateField} on any handle, returning wire-safe data. */
export const SESSION_STATE_READERS: {
	readonly [K in PeerStateField]: (session: AgentSessionHandle) => SessionMirrorState[K];
} = {
	isStreaming: session => session.isStreaming,
	runStartedAt: session => session.runStartedAt,
	ircWakesPending: session => session.ircWakesPending,
	hasPendingWake: session => session.hasPendingWake,
	isPaused: session => session.agent.isPaused,
	streamMessage: session => toWireData(session.agent.state.streamMessage),
	pendingToolCalls: session => [...session.agent.state.pendingToolCalls],
	model: session => toWireData(session.model),
	servingModel: session => toWireData(session.servingModel),
	thinkingLevel: session => session.thinkingLevel,
	sessionFile: session => session.sessionFile,
	sessionId: session => session.sessionManager.getSessionId(),
	cwd: session => session.sessionManager.getCwd(),
	artifactsDir: session => session.sessionManager.getArtifactsDir(),
	usageStatistics: session => toWireData(session.sessionManager.getUsageStatistics()),
	forkBaseline: session => toWireData(session.sessionManager.getForkBaseline()),
	sessionStats: session => toWireData(session.getSessionStats()),
	advisorOverview: session => toWireData(session.getAdvisorStatusOverview()),
	sessionAgents: session => toWireData(session.getSessionAgents()),
	hindsightActive: session => session.hindsightActive,
	effectiveExtensionRoots: session => toWireData(session.effectiveExtensionRoots),
};

/** Read `fields` of `session` into a partial state. */
export function readSessionFields(
	session: AgentSessionHandle,
	fields: readonly PeerStateField[],
): Partial<SessionMirrorState> {
	const state: Partial<SessionMirrorState> = {};
	for (const field of fields) assignField(state, field, session);
	return state;
}

function assignField<K extends PeerStateField>(
	state: Partial<SessionMirrorState>,
	field: K,
	session: AgentSessionHandle,
): void {
	state[field] = SESSION_STATE_READERS[field](session);
}

/** Built-in structured-clone types passed through unchanged. */
function isCloneableBuiltin(value: object): boolean {
	return (
		value instanceof Date ||
		value instanceof RegExp ||
		value instanceof Map ||
		value instanceof Set ||
		value instanceof Error ||
		value instanceof ArrayBuffer ||
		ArrayBuffer.isView(value) ||
		value instanceof Blob
	);
}

function wire(value: unknown): unknown {
	if (typeof value === "function" || typeof value === "symbol") return undefined;
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		let copy: unknown[] | undefined;
		for (let i = 0; i < value.length; i++) {
			const item: unknown = value[i];
			const next = wire(item);
			if (next !== item && !copy) copy = value.slice(0, i);
			copy?.push(next);
		}
		return copy ?? value;
	}
	if (isCloneableBuiltin(value)) return value;
	const proto: unknown = Object.getPrototypeOf(value);
	const plain = proto === Object.prototype || proto === null;
	let copy: Record<string, unknown> | undefined = plain ? undefined : {};
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const item: unknown = Reflect.get(value, key);
		const next = wire(item);
		if (next !== item && !copy) {
			copy = {};
			for (const prior in value) {
				if (prior === key) break;
				if (Object.hasOwn(value, prior)) copy[prior] = Reflect.get(value, prior);
			}
		}
		if (copy && next !== undefined) copy[key] = next;
	}
	return copy ?? value;
}

/**
 * Wire-safe copy of session data: functions and symbols are dropped, foreign
 * class instances become plain records of their own enumerable fields, and
 * already-clean values are returned as-is (copy on write).
 */
export function toWireData<T>(value: T): T {
	let result!: T;
	// Trust boundary: the copy has the declared shape minus behavior; method
	// bivariance lets the typed sink accept it.
	const sink: { put(item: unknown): void } = {
		put: (item: T) => {
			result = item;
		},
	};
	sink.put(wire(value));
	return result;
}
