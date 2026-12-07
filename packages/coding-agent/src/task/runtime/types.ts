/**
 * Generic task-runtime contract.
 *
 * Native OMP agents keep running through the in-process executor on the
 * built-in `"omp"` runtime. An extension may register an `"external"` runtime
 * that owns its own prompt, tool loop, history, and model selection; core only
 * orchestrates the spawn, forwards progress, and settles the task result.
 *
 * The contract is deliberately narrow:
 * - core never injects OMP's system prompt, context files, skills, rules,
 *   history, MCP servers, or coding tools into an external runtime;
 * - core never routes a remote model selector through the OMP ModelRegistry;
 * - the only OMP-side capabilities an external runtime receives are the
 *   {@link TaskRuntimeHost} callbacks below (events, cancellation, read-only
 *   spawn facts). An adaptor may re-expose those behind its own narrow MCP
 *   gateway, but MUST NOT expose OMP coding tools.
 */

/** Stable id of the built-in runtime every native OMP task agent uses. */
export const OMP_TASK_RUNTIME_ID = "omp";

/** Runtime identity discriminator. Only `"external"` is registrable by extensions. */
export type TaskRuntimeKind = "native" | "external";

/**
 * Static capability declaration of a runtime.
 *
 * External runtimes are validated fail-closed when registered: prompt
 * ownership must be `"remote"`, model selection must not be `"omp-registry"`,
 * and native revival/focus must be off. Core refuses to pretend an external
 * agent is a native OMP agent.
 */
export interface TaskRuntimeCapabilities {
	/** Who owns the prompt and tool loop. External runtimes must declare `"remote"`. */
	promptOwnership: "omp" | "remote";
	/**
	 * How a model is chosen. `"runtime-selector"` accepts one opaque remote
	 * selector string and passes it verbatim to the runtime — it never enters
	 * OMP's ModelRegistry or role aliases. `"none"` rejects every explicit
	 * selector, including a profile default.
	 */
	modelSelection: "omp-registry" | "runtime-selector" | "none";
	/** Emits live text/thinking/stage progress through {@link TaskRuntimeHost.emit}. */
	streamingProgress: boolean;
	/** Emits remote tool start/update/end events. */
	toolActivity: boolean;
	/** Supports cooperative turn cancellation before the process/connection is torn down. */
	cancellation: boolean;
	/**
	 * Honest delivery semantics for `write agent://<id>` while a turn runs.
	 * Core delivers to a live external handle through {@link TaskRuntimeHandle.deliverMessage}
	 * when the runtime implements it; this flag declares how the adaptor treats
	 * a steer/aside/follow-up mode.
	 */
	steering: "mid-turn" | "cancel-and-prompt" | "queue-next-turn" | "none";
	/** `"none"` means core omits usage entirely instead of reporting a fake zero. */
	usageReporting: "full" | "partial" | "none";
	/**
	 * `"none"`: any resolved output schema fails preflight.
	 * `"post-hoc-parse"`: core parses the final text as JSON and validates it.
	 * `"native-tool"` is native-only: external runtimes cannot receive `yield`.
	 */
	structuredOutput: "native-tool" | "post-hoc-parse" | "none";
	/**
	 * Isolated worktrees are not wired for external runtimes in this version;
	 * an isolated spawn fails preflight regardless of the declared value.
	 */
	workspaceIsolation: "cooperative-cwd" | "remote-managed" | "none";
	/**
	 * `"omp-tools"` is native-only (restrict OMP's tool list). `"runtime-mode"`
	 * means the remote runtime itself enforces a read-only mode; plan-mode
	 * spawns still need `task.external.allowInPlanMode`.
	 */
	readOnlyEnforcement: "omp-tools" | "runtime-mode" | "none";
	/** Whether core may cold-revive this handle from an OMP transcript. External must be false here. */
	nativeRevival: boolean;
	/** Whether OMP can focus a live in-process session (native only). */
	focusableSession: boolean;
	/** Whether speculative launch may start the runtime before the call is adopted. */
	speculativeLaunch: boolean;
	/** What core may do with a parked handle. External v1 stays `"none"`. */
	resume: "in-memory" | "persisted-session" | "none";
}

/** Capabilities of the built-in native runtime. */
export const NATIVE_TASK_RUNTIME_CAPABILITIES: TaskRuntimeCapabilities = Object.freeze({
	promptOwnership: "omp",
	modelSelection: "omp-registry",
	streamingProgress: true,
	toolActivity: true,
	cancellation: true,
	steering: "mid-turn",
	usageReporting: "full",
	structuredOutput: "native-tool",
	workspaceIsolation: "cooperative-cwd",
	readOnlyEnforcement: "omp-tools",
	nativeRevival: true,
	focusableSession: true,
	speculativeLaunch: true,
	resume: "persisted-session",
});

/** Fail-closed defaults an external runtime must start from and explicitly widen. */
export const EXTERNAL_TASK_RUNTIME_DEFAULTS: TaskRuntimeCapabilities = Object.freeze({
	promptOwnership: "remote",
	modelSelection: "none",
	streamingProgress: false,
	toolActivity: false,
	cancellation: false,
	steering: "none",
	usageReporting: "none",
	structuredOutput: "none",
	workspaceIsolation: "none",
	readOnlyEnforcement: "none",
	nativeRevival: false,
	focusableSession: false,
	speculativeLaunch: false,
	resume: "none",
});

/** Token/cost report a runtime may attach to a turn or publish as a `usage` event. */
export interface TaskRuntimeUsageReport {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	totalTokens?: number;
	/** Remote-reported USD cost only. Core never prices an opaque remote model itself. */
	costUsd?: number;
}

/** Resolved remote model, tagged with the runtime so it cannot be mistaken for an OMP catalog model. */
export interface TaskRuntimeResolvedModel {
	display?: string;
	identity?: string;
	isFallback?: boolean;
}

/** Ordered, bounded progress events a runtime reports through {@link TaskRuntimeHost.emit}. */
export type TaskRuntimeEvent =
	| { type: "text"; text: string }
	| { type: "thinking"; text: string }
	| {
			type: "tool_start";
			toolCallId: string;
			title?: string;
			kind?: string;
			/** Pre-summarized one-line argument preview; core truncates it further. */
			input?: string;
	  }
	| { type: "tool_update"; toolCallId: string; title?: string; status?: string }
	| {
			type: "tool_end";
			toolCallId: string;
			title?: string;
			status?: "completed" | "failed" | "cancelled";
			output?: string;
			isError?: boolean;
	  }
	| { type: "stage"; label: string }
	| { type: "usage"; usage: TaskRuntimeUsageReport }
	| { type: "model"; display: string; identity?: string }
	| { type: "status"; status: "starting" | "running" | "idle" };

/** Stable operation ids of the agent-control plane. Core authorizes operations, never transport names. */
export type TaskRuntimeControlOperation = "list" | "task" | "send" | "wait" | "cancel" | "status";

/** What core grants this external runtime over the same task tree. */
export interface TaskRuntimeAgentControlGrant {
	readonly version: 1;
	readonly operations: readonly TaskRuntimeControlOperation[];
	readonly scope: {
		/** OMP agent whose task tree this control plane may observe. */
		readonly rootAgentId: string;
		readonly visibility: "task-tree";
		/** Absolute task-depth cap: a spawn from an agent at this depth is refused. */
		readonly maxDepth: number;
		/** Stable top-level session tree this grant is limited to. */
		readonly sessionKey?: string;
	};
}

/** Roster row returned by `list`/`status`. */
export interface TaskRuntimeAgentSummary {
	readonly id: string;
	readonly agent?: string;
	readonly status: "running" | "idle" | "parked" | "aborted";
	/** Corroborated busy state (a live session's open run). */
	readonly running: boolean;
	readonly parentId?: string;
	readonly activity?: string;
}

export interface TaskRuntimeAgentTaskRequest {
	readonly agent: string;
	readonly task: string;
	readonly name?: string;
	/** Batch-style shared background, sent as plain caller text (never an OMP system prompt). */
	readonly context?: string;
}

export interface TaskRuntimeAgentDeliveryResult {
	readonly outcome: "injected" | "queued" | "rejected";
	readonly error?: string;
}

export interface TaskRuntimeAgentSendRequest {
	readonly agentId: string;
	readonly message: string;
	/**
	 * Delivery mode for a live external recipient: `"steer"` interrupts its
	 * turn, `"aside"` queues a non-interrupting note, `"followUp"` starts the
	 * next turn. Absent lets the bus choose from the recipient's live state.
	 */
	readonly mode?: "steer" | "aside" | "followUp";
}

export interface TaskRuntimeAgentWaitRequest {
	/**
	 * Must be the calling external agent when present. A wait reads only the
	 * caller's own mailbox, never a sibling's or parent's; adaptors may omit
	 * this field from their schema because naming another agent is rejected.
	 */
	readonly agentId?: string;
	/** Only accept messages from this agent id. */
	readonly from?: string;
	/** 0 waits until signal/cancel; defaults to 30s. */
	readonly timeoutMs?: number;
}

export interface TaskRuntimeAgentWaitResult {
	readonly message?: { readonly from: string; readonly body: string; readonly ts: number };
	readonly timedOut: boolean;
}

export interface TaskRuntimeAgentCancelRequest {
	readonly agentId: string;
	/** Optional operator/adaptor-supplied diagnostic reason; core maps it to its typed kill label. */
	readonly reason?: string;
}

export interface TaskRuntimeAgentCancelResult {
	readonly status: string;
	readonly message: string;
}

/**
 * Minimal agent-control plane, deliberately separate from the coding plane.
 *
 * `list` / `task` / `send` / `wait` / `cancel` / `status` are the full v1
 * call surface. Core owns this contract, its scopes, and its authorization;
 * a transport adaptor (MCP, HTTP, …) may rename or wrap these operations but
 * MUST NOT widen the grant returned by {@link grant}. Every invocation is
 * authorized against the live task tree; hiding a tool name is never
 * authorization. This plane never exposes OMP coding tools.
 */
export interface TaskRuntimeAgentControl {
	/** The operations and scope core currently grants this runtime. */
	grant(): TaskRuntimeAgentControlGrant;
	list(): Promise<readonly TaskRuntimeAgentSummary[]>;
	task(
		request: TaskRuntimeAgentTaskRequest,
	): Promise<{ readonly id: string; readonly agent: string; readonly status: "spawned" }>;
	send(request: TaskRuntimeAgentSendRequest): Promise<TaskRuntimeAgentDeliveryResult>;
	wait(request?: TaskRuntimeAgentWaitRequest): Promise<TaskRuntimeAgentWaitResult>;
	cancel(request: TaskRuntimeAgentCancelRequest): Promise<TaskRuntimeAgentCancelResult>;
	status(request: { readonly agentId: string }): Promise<TaskRuntimeAgentSummary | undefined>;
}

/**
 * Scoped host surface handed to an external runtime.
 *
 * This is the complete OMP-side API an external runtime may call. It carries
 * no coding tools and no OMP session handle. An adaptor that exposes an MCP
 * gateway MUST expose only functions derived from this object (plus its own
 * remote tools), never OMP's tool registry.
 */
export interface TaskRuntimeHost {
	readonly agentId: string;
	readonly agentName: string;
	readonly cwd: string;
	/** Per-spawn artifacts directory, when the caller retains artifacts. */
	readonly artifactsDir?: string;
	readonly parentAgentId?: string;
	/** Absolute task depth of this external agent (its OMP spawner's depth + 1). */
	readonly taskDepth: number;
	readonly runtimeId: string;
	readonly profileId?: string;
	/** Aborted when the parent cancels this task or `task.maxRuntimeMs` expires. */
	readonly signal: AbortSignal;
	/** Report an ordered progress event. Never throws; core bounds and sanitizes it. */
	emit(event: TaskRuntimeEvent): void;
	/**
	 * Ask core to cancel this task cooperatively. During the initial turn it
	 * aborts the run and lets the cancel grace own settlement; once the run has
	 * settled it also disposes the kept-alive handle, so an idle or busy runtime
	 * cannot strand itself by asking to cancel. Idempotent.
	 */
	requestCancel(reason?: string): void;
	/** Scoped agent-control plane (OMP main/subagent calls), separate from the coding plane. */
	readonly agents: TaskRuntimeAgentControl;
}

/** One turn's prompt: the core-generated task prompt (batch context is plain text, not a system prompt). */
export interface TaskRuntimeTurnInput {
	readonly prompt: string;
	readonly turn: "initial" | "follow-up";
	readonly signal: AbortSignal;
}

/** Turn outcome; `failed` requires `error`, `cancelled` is honored even if `output` is partial. */
export interface TaskRuntimeTurnResult {
	outcome: "completed" | "cancelled" | "failed";
	/** Authoritative final assistant text for the turn. */
	output: string;
	error?: string;
	/** Remote protocol stop reason, surfaced verbatim in diagnostics. */
	stopReason?: string;
	usage?: TaskRuntimeUsageReport;
	requests?: number;
	contextTokens?: number;
	contextWindow?: number;
	resolvedModel?: string;
	resolvedModelIdentity?: string;
	durationMs?: number;
}

/** Opaque revival metadata. Core does not revive external tasks in this version. */
export interface TaskRuntimeBinding {
	readonly runtimeId: string;
	readonly profileId?: string;
	readonly remoteSessionId?: string;
	readonly cwd?: string;
	readonly runtimeModel?: string;
	readonly canResume: boolean;
}

export type TaskRuntimeHandleStatus =
	| "starting"
	| "running"
	| "idle"
	| "completed"
	| "failed"
	| "cancelled"
	| "disposed";

/**
 * Live control plane for one spawned agent.
 *
 * `runTurn` must observe `input.signal` (and its own host signal) and settle
 * exactly once. `dispose` is terminal and idempotent.
 */
export interface TaskRuntimeHandle {
	readonly runtimeId: string;
	readonly profileId?: string;
	readonly capabilities: TaskRuntimeCapabilities;
	readonly status: TaskRuntimeHandleStatus;
	readonly isRunning: boolean;
	runTurn(input: TaskRuntimeTurnInput): Promise<TaskRuntimeTurnResult>;
	/** Cooperative cancel; core calls this before `dispose`. */
	cancel(reason?: string): Promise<void>;
	/**
	 * Deliver an OMP `write agent://<id>` message while the handle is live.
	 * Core maps `IrcBus` sends here; an adaptor queues (`aside`/`followUp`) or
	 * cancels-and-prompts (`steer`) and starts the follow-up turn itself.
	 *
	 * If acceptance starts work, emit `status: running` promptly (synchronously
	 * is fine): core reconciles the actual status after the receipt and also
	 * rechecks `status`/`isRunning` at idle-TTL expiry, but a delayed status can
	 * otherwise let the reaper fire during a slow hand-off.
	 */
	deliverMessage?(
		message: { readonly from: string; readonly body: string; readonly replyTo?: string; readonly progress?: boolean },
		mode: "steer" | "aside" | "followUp",
	): Promise<TaskRuntimeAgentDeliveryResult>;
	getResolvedModel?(): TaskRuntimeResolvedModel | undefined;
	getUsageSnapshot?(): TaskRuntimeUsageReport | undefined;
	/** Revival metadata for an external runtime that supports it. Never an OMP JSONL synthesis source. */
	park?(): Promise<TaskRuntimeBinding | null>;
	dispose(): Promise<void>;
}

/** Resolved `task.runtimes` profile, passed to the runtime and to preflight. */
export interface TaskRuntimeProfile {
	/** Profile name from `task.runtimes`. */
	readonly id: string;
	/** Registered runtime id (`type`). */
	readonly runtimeId: string;
	/** Default opaque remote model selector. */
	readonly defaultModel?: string;
	/** Runtime-specific configuration; core passes it through untouched. */
	readonly options: Readonly<Record<string, unknown>>;
}

export interface TaskRuntimePreflightRequest {
	readonly agentName: string;
	readonly cwd: string;
	readonly profile?: TaskRuntimeProfile;
	readonly runtimeModel?: string;
	readonly planMode: boolean;
	readonly isolated: boolean;
	readonly maxRuntimeMs: number;
}

/** Spawn request. The runtime owns the remote session; core owns orchestration. */
export interface TaskRuntimeSpawnRequest {
	readonly agentId: string;
	readonly agentName: string;
	readonly cwd: string;
	readonly profileId?: string;
	readonly options: Readonly<Record<string, unknown>>;
	readonly runtimeModel?: string;
	/**
	 * Core-generated task prompt (the caller's assignment plus batch context as
	 * plain text), forwarded verbatim. Never an OMP system prompt, skills,
	 * rules, history, context files, or tool schema.
	 */
	readonly prompt: string;
	readonly signal: AbortSignal;
	readonly host: TaskRuntimeHost;
}

/**
 * Runtime factory registered by core (`"omp"`) or by an extension.
 * Only `kind: "external"` is registrable by extensions.
 */
export interface TaskRuntime {
	readonly id: string;
	readonly label: string;
	readonly kind: TaskRuntimeKind;
	readonly capabilities: TaskRuntimeCapabilities;
	/** Validate this runtime's profile configuration; throw to fail loading. */
	validateProfile?(profile: TaskRuntimeProfile): void;
	/** Side-effect-free validation of one spawn before ids/artifacts exist. */
	preflight?(request: TaskRuntimePreflightRequest): void | Promise<void>;
	spawn(request: TaskRuntimeSpawnRequest): Promise<TaskRuntimeHandle>;
	/** Release runtime-wide resources on process/session teardown. */
	dispose?(): Promise<void>;
}

export type TaskRuntimeErrorCode =
	| "unsupported"
	| "preflight"
	| "spawn"
	| "turn"
	| "cancelled"
	| "protocol"
	| "disposed";

export class TaskRuntimeError extends Error {
	readonly code: TaskRuntimeErrorCode;

	constructor(code: TaskRuntimeErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "TaskRuntimeError";
		this.code = code;
	}
}
