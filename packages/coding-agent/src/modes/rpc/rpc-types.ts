/**
 * RPC protocol types for headless operation.
 *
 * Commands are sent as JSON lines on stdin.
 * Responses and events are emitted as JSON lines on stdout.
 */
import type { AgentMessage, AgentToolResult, ThinkingLevel, ToolLoadMode } from "@oh-my-pi/pi-agent-core";
import type { CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Effort,
	ImageContent,
	Model,
	TextContent,
	ThinkingContent,
	ToolExample,
} from "@oh-my-pi/pi-ai";
import type { BashResult } from "../../exec/bash-executor";
import type { ContextUsage } from "../../extensibility/extensions/types";
import type { AdvisorStatusOverviewEntry, AgentSessionEvent, SessionStats } from "../../session/agent-session";
import type { WireSessionEvent } from "../../session/loop-end-wire";
import type { SessionLeaseReport } from "../../session/session-storage";
import type { RestoredQueuedMessage } from "../../session/agent-session-types";
import type { CacheWarmingMode } from "../../session/cache-warmer";
import type { FileEntry, SessionEntry, SessionTreeNode } from "../../session/session-entries";
import type { UsageLimitState } from "../../session/usage-limit";
import type { AvailableSlashCommandSource } from "../../slash-commands/available-commands";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import type { AgentProgress } from "../../task/task-details";
import type { RpcModelPickerResult } from "./rpc-model-picker";
import type { SubagentEventPayload, SubagentLifecyclePayload, SubagentProgressPayload } from "../../task";
import type { TodoPhase } from "../../tools/details/todo";
import type { LogoutAccount } from "../view-model/overlays/logout-account-selector";
import type { LivePhase } from "../view-model/apps/live-visualizer";
import type { RpcMessagesPage } from "./rpc-messages";
import type { GoalModeState } from "../../goals/state";
import type { RpcGoalOp, RpcGoalResult } from "./rpc-goal";
import type { RpcLoopState } from "./rpc-loop";
import type { BtwHistoryRecord } from "../../session/btw-history";
import type { SandboxStatus } from "../../sandbox/runtime";
import type { SandboxCreatedPath } from "../../sandbox/ledger";
import type {
	HostApproval,
	SandboxAccessAnswer,
	SandboxAccessRequest,
	SandboxMode,
	SandboxNetworkMode,
	SandboxReadScope,
	SandboxScope,
} from "../../sandbox/types";
import type { SandboxListId, SandboxSettingId } from "../view-model/overlays/sandbox-config";

// ============================================================================
// RPC Commands (stdin)
// ============================================================================

/**
 * `set_event_filter` projection: `"full"` keeps both accumulated snapshots in `message_update`, `"delta"` replaces them
 * with the block a start event opens or an end event closes (see {@link RpcDeltaAssistantMessageEvent}).
 */
export type RpcMessageUpdates = "full" | "delta";

export type RpcCommand =
	// Protocol
	| { id?: string; type: "negotiate_protocol"; protocolVersion: number }

	// Prompting
	| { id?: string; type: "prompt"; message: string; images?: ImageContent[]; streamingBehavior?: "steer" | "followUp" }
	| { id?: string; type: "steer"; message: string; images?: ImageContent[] }
	| { id?: string; type: "follow_up"; message: string; images?: ImageContent[] }
	| { id?: string; type: "remove_queued_message"; message: string; queue: "steering" | "followUp" }
	| { id?: string; type: "promote_queued_message"; message: string }
	| { id?: string; type: "abort" }
	| { id?: string; type: "abort_and_prompt"; message: string; images?: ImageContent[] }
	| { id?: string; type: "abort_and_restore_queue" }
	| { id?: string; type: "abort_and_deliver_queue" }
	| { id?: string; type: "resume" }
	| { id?: string; type: "new_session"; parentSession?: string; sessionId?: string }
	| { id?: string; type: "clear_context" }
	| {
			id?: string;
			type: "open_session";
			sessionDir?: string;
			sessionId?: string;
			provider?: string;
			modelId?: string;
	  }

	// State
	| { id?: string; type: "get_state" }
	| { id?: string; type: "set_fast_mode"; enabled: boolean }
	| { id?: string; type: "set_slow_mode"; enabled: boolean }
	| {
			id?: string;
			type: "goal";
			op: RpcGoalOp;
			objective?: string;
			token_budget?: number;
	  }
	| { id?: string; type: "set_ask_dialog"; enabled: boolean }
	| { id?: string; type: "get_available_commands" }
	| { id?: string; type: "get_entries"; since?: string }
	| { id?: string; type: "get_tree" }
	| { id?: string; type: "set_todos"; phases: TodoPhase[] }
	| { id?: string; type: "set_host_tools"; tools: RpcHostToolDefinition[] }
	| { id?: string; type: "set_host_uri_schemes"; schemes: RpcHostUriSchemeDefinition[] }
	| { id?: string; type: "set_subagent_subscription"; level: RpcSubagentSubscriptionLevel }
	| { id?: string; type: "set_event_filter"; events: string[] | null; messageUpdates?: RpcMessageUpdates }
	| { id?: string; type: "get_subagents" }
	| { id?: string; type: "get_subagent_messages"; subagentId?: string; sessionFile?: string; fromByte?: number }
	| { id?: string; type: "cancel_subagent"; subagentId: string }
	| { id?: string; type: "steer_subagent"; subagentId: string; message: string }
	// Live voice (GPT live bound to this session)
	| { id?: string; type: "live_start"; voice?: string; instructions?: string }
	| { id?: string; type: "live_connect"; sdpOffer: string; voice?: string; instructions?: string }
	| { id?: string; type: "live_stop" }
	| { id?: string; type: "live_mute"; muted?: boolean }

	// Draft-only speech-to-text
	| { id?: string; type: "dictation_start"; captureId: string }
	| { id?: string; type: "dictation_stop" }

	// Model
	| {
			id?: string;
			type: "set_model";
			provider: string;
			modelId: string;
			thinkingLevel?: ConfiguredThinkingLevel;
			role?: string;
	  }
	| { id?: string; type: "cycle_model" }
	| { id?: string; type: "get_available_models" }
	| { id?: string; type: "get_model_picker"; query?: string; limit?: number }

	// Thinking
	| { id?: string; type: "set_thinking_level"; level: ConfiguredThinkingLevel }
	| { id?: string; type: "cycle_thinking_level" }
	| { id?: string; type: "get_available_thinking_levels" }

	// Queue modes
	| { id?: string; type: "set_steering_mode"; mode: "all" | "one-at-a-time" }
	| { id?: string; type: "set_follow_up_mode"; mode: "all" | "one-at-a-time" }
	| { id?: string; type: "set_interrupt_mode"; mode: "immediate" | "wait" }

	// Compaction
	| { id?: string; type: "compact"; customInstructions?: string }
	| { id?: string; type: "set_auto_compaction"; enabled: boolean }

	// Cache warming
	| { id?: string; type: "set_cache_warming"; mode: CacheWarmingMode }

	// Retry
	| { id?: string; type: "set_auto_retry"; enabled: boolean }
	| { id?: string; type: "abort_retry" }

	// Bash
	| { id?: string; type: "bash"; command: string; excludeFromContext?: boolean }
	| { id?: string; type: "abort_bash" }

	// Session
	| { id?: string; type: "get_session_stats" }
	| { id?: string; type: "get_session_lease"; sessionIds: string[] }
	| { id?: string; type: "export_html"; outputPath?: string }
	| {
			id?: string;
			type: "switch_session";
			sessionPath?: string;
			sessionId?: string;
			provider?: string;
			modelId?: string;
	  }
	| { id?: string; type: "branch"; entryId: string }
	| { id?: string; type: "fork"; entryId?: string }
	| { id?: string; type: "navigate_tree"; entryId: string; summarize?: boolean; customInstructions?: string }
	| { id?: string; type: "abort_branch_summary" }
	| { id?: string; type: "set_label"; entryId: string; label?: string }
	| { id?: string; type: "get_branch_messages" }
	| { id?: string; type: "get_last_assistant_text" }
	| { id?: string; type: "set_session_name"; name: string }
	| { id?: string; type: "handoff"; customInstructions?: string; local?: boolean }

	// Messages
	| { id?: string; type: "get_messages" }
	| { id?: string; type: "get_messages_page"; cursor?: string; limit?: number }

	// Login
	| { id?: string; type: "get_login_providers" }
	| { id?: string; type: "login"; providerId: string }
	| { id?: string; type: "get_logout_accounts"; providerId: string }
	| { id?: string; type: "logout"; providerId: string; credentialId: number }

	// Word prediction (composer ghost text); `cursor` is a UTF-16 offset into `text`
	| { id?: string; type: "predict_word"; text: string; cursor: number }
	| {
			id?: string;
			type: "predict_word_feedback";
			text: string;
			cursor: number;
			suggestion: string;
			accepted: boolean;
	  }

	// Side questions (/btw); answers stream as `btw_delta` / `btw_record` frames
	| { id?: string; type: "btw"; question: string; recordId?: string; inject?: boolean }
	| { id?: string; type: "btw_cancel"; recordId?: string }
	| { id?: string; type: "get_btw_history" }

	// OS sandbox (`sandbox.*` settings of the session's workspace); state changes stream as `sandbox_update`
	| { id?: string; type: "get_sandbox" }
	| { id?: string; type: "set_sandbox_setting"; setting: RpcSandboxSettingId; value: boolean | string | string[] }
	| { id?: string; type: "reset_sandbox_setting"; setting: RpcSandboxSettingId }
	| {
			id?: string;
			type: "edit_sandbox_list";
			list: RpcSandboxListId;
			op: "add" | "remove" | "replace";
			entry: string;
			replacement?: string;
	  }
	| { id?: string; type: "grant_sandbox_host"; host: string; scope: "session" | "always" }
	| { id?: string; type: "revoke_sandbox_host"; host: string }
	| { id?: string; type: "set_sandbox_host_prompts"; enabled: boolean }
	| { id?: string; type: "respond_sandbox_host"; requestId: string; decision: HostApproval }
	| { id?: string; type: "grant_sandbox_path"; kind: "write" | "read"; path: string }
	| { id?: string; type: "revoke_sandbox_path"; kind: "write" | "read"; path: string }
	| { id?: string; type: "revoke_sandbox_exec"; target: string }
	| { id?: string; type: "trust_sandbox_created"; path: string }
	| { id?: string; type: "remove_sandbox_created"; path: string }
	| { id?: string; type: "set_sandbox_access_prompts"; enabled: boolean }
	| {
			id?: string;
			type: "respond_sandbox_access";
			requestId: string;
			decision: SandboxAccessAnswer["decision"];
			instructions?: string;
	  };

// ============================================================================
// RPC State
// ============================================================================

export interface RpcSessionState {
	model?: Model;
	thinkingLevel: ThinkingLevel | undefined;
	/** The user's thinking selector: `auto` while auto mode picks the effort. */
	configuredThinkingLevel?: ConfiguredThinkingLevel;
	/** Selectors the active model accepts: `off`, `auto`, then its efforts. */
	thinkingLevels?: ConfiguredThinkingLevel[];
	isStreaming: boolean;
	isCompacting: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	interruptMode: "immediate" | "wait";
	/** Texts that, submitted alone, are the continue shortcut (`resume`) rather than a prompt. */
	continueShortcuts: string[];
	sessionFile?: string;
	sessionId: string;
	sessionName?: string;
	autoCompactionEnabled: boolean;
	fastModeEnabled: boolean;
	fastModeActive: boolean;
	/** Plan mode is on; `/plan on` and `/plan off` switch it. */
	planModeEnabled: boolean;
	/** Turning Fast on for the active model changes its requests, otherwise `set_fast_mode` refuses to enable it. An Anthropic-compatible host supports it when its resolved compat marks it first-party (`firstPartyProvider`); a model whose compat forces Fast (`fastMode`) reports no support. Turning Fast off does not depend on it: `fastModeEnabled` can stay true on a model without support. */
	fastModeSupported?: boolean;
	/** Larger context windows are on (`/extended-context`). */
	extendedContextEnabled: boolean;
	/** Computer use is loaded in this session (`/computer`). */
	computerActive: boolean;
	/** `dictation_start` can start: speech-to-text is on (`stt.enabled`) and, in offline mode, a `modelRoles.dictation` model matches the session provider. */
	dictationAvailable: boolean;
	/** `/slow` applies to the active model (flex tier on OpenAI/Google, low priority on Claude subscriptions). */
	slowModeSupported: boolean;
	/** `/slow` is on for the active model; always `false` when `slowModeSupported` is `false`. */
	slowModeEnabled: boolean;
	/**
	 * Where the active model's `/slow` lives: `global` (persisted config shared by every
	 * session, e.g. Claude low priority) or `session` (this session's flex tier). Absent when unsupported.
	 */
	slowModeScope?: "session" | "global";
	/** Usage-limit stage of the active model's account; absent outside wrap-up and low priority. */
	usageLimit?: UsageLimitState;
	/** The advisor setting is on for this session, even when no advisor model resolved. */
	advisorEnabled: boolean;
	/** Every configured advisor, including ones without a live runtime; empty while `advisorEnabled` is false. An entry with `model` has a live runtime attached (it can still report `error` or `quota_exhausted`); without `model` it cannot review. */
	advisors: Array<Pick<AdvisorStatusOverviewEntry, "name" | "status" | "model">>;
	tokensPerSecond: number | null;
	messageCount: number;
	queuedMessageCount: number;
	/** Background jobs, their deliveries, child agents or queued peer messages can still wake the session. */
	hasPendingAsyncWork: boolean;
	/** Same predicate as `session_settled`: idle with nothing queued or pending. */
	isSettled: boolean;
	/** Displayable queue-chip text for pending user-authored messages, mirroring
	 *  `AgentSession.getQueuedMessages()`. Render the queue from this snapshot
	 *  (and the `queue_update` event) instead of tracking chips independently.
	 *  Input the agent already took leads its list until the transcript records
	 *  it; `liveSteered` counts the leading `steering` entries among it (live
	 *  steering inside the streaming response, or steering on its way into the
	 *  next request), which `remove_queued_message` cannot reach. */
	queuedMessages: { steering: string[]; followUp: string[]; liveSteered: number };
	todoPhases: TodoPhase[];
	/** For session dump / export (plain-text parity with /dump). */
	systemPrompt?: string[];
	dumpTools?: Array<{ name: string; description: string; parameters: unknown; examples?: readonly ToolExample[] }>;
	/** Current context window usage. */
	contextUsage?: ContextUsage;
	/** Current goal-mode state; `null` when the session has no goal. */
	goal: GoalModeState | null;
	/** Current loop-mode state; `null` when loop mode is off. */
	loop: RpcLoopState | null;
	/** Sandbox status of the session's workspace; `get_sandbox` has the full state. */
	sandbox: RpcSandboxSummary;
}

// ============================================================================
// OS sandbox
// ============================================================================

/** A `sandbox.*` setting the sandbox commands address. */
export type RpcSandboxSettingId = SandboxSettingId | SandboxListId;

/** A path/host list setting. */
export type RpcSandboxListId = SandboxListId;

/** Runtime status of the sandbox for a workspace. */
export type RpcSandboxStatus = SandboxStatus;

/** `get_state.sandbox`: the status without the detail of {@link RpcSandboxState}. */
export interface RpcSandboxSummary {
	state: RpcSandboxStatus["state"];
	/** Containment backend while `active`. */
	backend?: string;
}

/** Full sandbox state of the session's workspace; every sandbox mutation answers it. */
export interface RpcSandboxState {
	/** Directory the policy is resolved for (the session cwd). */
	workspace: string;
	status: RpcSandboxStatus;
	/** Values an edit starts from: scalars as effective here, scope and lists from the operator layers (what a write replaces). */
	settings: {
		enabled: boolean;
		mode: SandboxMode;
		scope: readonly SandboxScope[];
		fallback: "warn" | "block";
		readScope: SandboxReadScope;
		networkMode: SandboxNetworkMode;
		allowWrite: readonly string[];
		allowRead: readonly string[];
		denyRead: readonly string[];
		allowedHosts: readonly string[];
	};
	/** Settings another layer decides (env, session override, --config, project tightening): a write is refused. Value = reason. */
	locked: Partial<Record<RpcSandboxSettingId, string>>;
	/** Network modes this host cannot enforce, with the reason (the missing packages): writing one is refused with `sandbox_unsupported`. `deny` always works. */
	networkUnavailable: { allow?: string; allowlist?: string };
	/** Per-list note when project config narrows the list in this workspace. */
	listNotes: Partial<Record<RpcSandboxListId, string>>;
	/** Project-layer values dropped because they would loosen the sandbox. */
	ignored: readonly { id: string; reason: string }[];
	/** Resolved filesystem policy for the workspace. */
	effective: { readwritePaths: readonly string[]; readonlyPaths: readonly string[]; deniedPaths: readonly string[] };
	/** Hosts refused this session that are still not allowed, most recent first. */
	blockedHosts: readonly string[];
	/** Hosts allowed for this session only. */
	sessionHosts: readonly string[];
	/** Paths allowed for this session only (`grant_sandbox_path`, or a `session` answer to an access request). */
	sessionPaths: { write: readonly string[]; read: readonly string[] };
	/** Actions omp performs on the host outside the sandbox, granted for this session only (`revoke_sandbox_exec`). */
	sessionExec: readonly string[];
	/** Protected paths a sandboxed command of this workspace created or replaced; skipped until trusted. */
	created: readonly SandboxCreatedPath[];
	/** Whether unknown hosts raise `sandbox_host_request` frames (`set_sandbox_host_prompts`). */
	hostPrompts: boolean;
	/** Whether the agent's access requests raise `sandbox_access_request` frames (`set_sandbox_access_prompts`). */
	accessPrompts: boolean;
}

/** Full sandbox state, pushed on every change (settings, blocked hosts, granted/revoked hosts and paths, workspace) and once after startup when enabled. */
export interface RpcSandboxUpdateFrame {
	type: "sandbox_update";
	state: RpcSandboxState;
}

/** A contained command wants a host off the allowlist; answer with `respond_sandbox_host`. Sent only after `set_sandbox_host_prompts`. */
export interface RpcSandboxHostRequestFrame {
	type: "sandbox_host_request";
	id: string;
	host: string;
	port: number;
	/** The request is denied and cancelled when unanswered for this long. */
	timeoutMs: number;
	/** False when a global write to `allowedHosts` would not take effect (another layer decides it): `always` is refused with `sandbox_locked`. */
	canAlways: boolean;
}

/** A `sandbox_host_request` was denied without an answer: it timed out, or prompts were disabled or the session ended. */
export interface RpcSandboxHostRequestCancelledFrame {
	type: "sandbox_host_request_cancelled";
	id: string;
	reason: "timeout" | "aborted";
}

/**
 * A contained command or the agent needs a path, host or exec action it may not use; answer with `respond_sandbox_access`. Sent only after `set_sandbox_access_prompts`.
 * The request's fields (resolved `target`, the agent's `intent`/`command`/`alternative`, `workspace`, `canAlways`) with the `effect` omp computed.
 */
export type RpcSandboxAccessRequestFrame = { type: "sandbox_access_request"; id: string } & SandboxAccessRequest;

/** A `sandbox_access_request` was denied without an answer: its tool call was aborted, or prompts were turned off or the session ended. */
export interface RpcSandboxAccessRequestCancelledFrame {
	type: "sandbox_access_request_cancelled";
	id: string;
	reason: "aborted";
}

export type RpcSandboxFrame =
	| RpcSandboxUpdateFrame
	| RpcSandboxHostRequestFrame
	| RpcSandboxHostRequestCancelledFrame
	| RpcSandboxAccessRequestFrame
	| RpcSandboxAccessRequestCancelledFrame;

export interface RpcAvailableSlashCommand {
	name: string;
	aliases?: string[];
	description?: string;
	input?: { hint?: string };
	subcommands?: Array<{ name: string; description?: string; usage?: string }>;
	source: AvailableSlashCommandSource;
}

export interface RpcAvailableCommandsUpdateFrame {
	type: "available_commands_update";
	commands: RpcAvailableSlashCommand[];
}

/** How a prompt's work ended, as reported by its {@link RpcPromptResultFrame}. */
export type RpcPromptStatus = "completed" | "aborted" | "error";

/**
 * Failure detail for a `prompt_result` with `status: "error"`. `message` is the
 * provider's error text without OMP-local diagnostics (e.g. request dump paths).
 */
export interface RpcPromptError {
	message: string;
	provider?: string;
	model?: string;
	/** HTTP status reported by the provider, when the failure came from a request. */
	httpStatus?: number;
	/** The failure is classified transient: resubmitting later may succeed. OMP's own retries are already exhausted. */
	retryable: boolean;
	/** `cost_cap`: the session reached `session.maxCost` (`--max-cost`) and omp did not send the next request. */
	code?: "cost_cap";
}

/**
 * Terminal frame emitted exactly once per accepted `prompt`/`abort_and_prompt`,
 * after all work the prompt caused has settled. Correlate on `id`.
 */
export interface RpcPromptResultFrame {
	type: "prompt_result";
	id?: string;
	/** False when the prompt completed locally (slash command) or failed before reaching the agent. */
	agentInvoked: boolean;
	status: RpcPromptStatus;
	error?: RpcPromptError;
	/**
	 * The agent yielded and nothing will wake the session again: no run is live and no
	 * queued message or background job (async bash/task/eval) will inject a follow-up.
	 * When false, a {@link RpcSessionSettledFrame} follows once that work is done.
	 */
	sessionSettled: boolean;
}

/**
 * Emitted when the session goes quiet after agent activity: the last run yielded
 * and no background work remains that could inject messages and wake it again.
 * Distinct from a terminal `agent_end`, which only means one run yielded.
 */
export interface RpcSessionSettledFrame {
	type: "session_settled";
}

// ============================================================================
// Live Voice Frames (stdout, unsolicited; not session events, so `set_event_filter` never drops them)
// ============================================================================

/** Live session phase change. */
export interface RpcLivePhaseFrame {
	type: "live_phase";
	phase: LivePhase;
}

/** Microphone/speaker RMS in [0, 1], at most one frame per 100 ms carrying the latest values. */
export interface RpcLiveLevelsFrame {
	type: "live_levels";
	input: number;
	output: number;
}

/** Incremental (`final: false`) or final transcript of one realtime turn; coalesce on `role` + `turn`. */
export interface RpcLiveTranscriptFrame {
	type: "live_transcript";
	role: "user" | "assistant";
	turn: number;
	text: string;
	final: boolean;
}

/** Emitted exactly once per live session when it has ended; `error` carries the failure cause. */
export interface RpcLiveEndFrame {
	type: "live_end";
	error?: string;
}

export type RpcLiveFrame = RpcLivePhaseFrame | RpcLiveLevelsFrame | RpcLiveTranscriptFrame | RpcLiveEndFrame;

/** Draft-only dictation frames bypass the session event filter. */
export interface RpcDictationStateFrame {
	type: "dictation_state";
	captureId: string;
	state: "starting" | "recording" | "transcribing";
}

/** Full accumulated preview, replacing the previous preview for this capture. */
export interface RpcDictationTranscriptFrame {
	type: "dictation_transcript";
	captureId: string;
	text: string;
}

/** Exactly one terminal frame per capture, including any failure. */
export interface RpcDictationEndFrame {
	type: "dictation_end";
	captureId: string;
	text: string;
	error?: string;
}

/** Microphone loudness (RMS, 0–1) while recording, at most every 100 ms; never sent after recording ends. */
export interface RpcDictationLevelsFrame {
	type: "dictation_levels";
	captureId: string;
	level: number;
}

export type RpcDictationFrame =
	| RpcDictationStateFrame
	| RpcDictationTranscriptFrame
	| RpcDictationLevelsFrame
	| RpcDictationEndFrame;

/** `open_session` result: `resumed` is false when a fresh session was started in the directory. */
export interface RpcOpenSessionResult {
	cancelled: boolean;
	resumed: boolean;
	sessionId: string;
	sessionFile?: string;
}

/** `navigate_tree` result. */
export interface RpcNavigateTreeResult {
	cancelled: boolean;
	/** Only ever `true`: `abort_branch_summary` stopped the summary; nothing moved. */
	aborted?: boolean;
	/** The target was a user message: its text, for the editor (the leaf moved to its parent). */
	editorText?: string;
}

/** `remove_queued_message` result. */
export interface RpcRemoveQueuedMessageResult {
	removed: boolean;
	/** The removed message's images, so the client can restore them with its text. */
	images?: ImageContent[];
	/** Set when the images exceeded the transport limit and were omitted; the removal still happened. */
	imagesDropped?: true;
}

/** `abort_and_restore_queue` result: the user-authored queued input withdrawn before the abort, oldest first. */
export interface RpcAbortAndRestoreQueueResult {
	steering: RestoredQueuedMessage[];
	followUp: RestoredQueuedMessage[];
	/** Set when the full result exceeded the transport limit and every entry's `images` was omitted. */
	imagesDropped?: true;
	/** Set when even the text-only result exceeded the limit: only an oldest-first prefix is listed. */
	truncated?: true;
}

export interface RpcReadyFrame {
	type: "ready";
	protocolVersion: 1;
	supportedProtocolVersions: [1, 2];
	maxFrameBytes: number;
	maxReassembledFrameBytes: number;
	/** `bash` accepts `excludeFromContext`; older runtimes omit this capability. Require exactly `true`. */
	supportsBashExcludeFromContext?: boolean;
}

export interface RpcChunkFrame {
	type: "rpc_chunk";
	chunkId: string;
	index: number;
	count: number;
	byteLength: number;
	data: string;
}

export interface RpcHandoffResult {
	savedPath?: string;
}

export type RpcSubagentSubscriptionLevel = "off" | "progress" | "events";

export interface RpcSubagentSnapshot {
	id: string;
	index: number;
	agent: string;
	agentSource: AgentProgress["agentSource"];
	description?: string;
	status: AgentProgress["status"];
	task?: string;
	assignment?: string;
	sessionFile?: string;
	lastUpdate: number;
	progress?: AgentProgress;
	parentToolCallId?: string;
}

export interface RpcSubagentMessagesResult {
	sessionFile: string;
	fromByte: number;
	nextByte: number;
	reset: boolean;
	entries: FileEntry[];
	messages: AgentMessage[];
}

// ============================================================================
// RPC Responses (stdout)
// ============================================================================

// Success responses with data
export type RpcResponse =
	// Protocol
	| {
			id?: string;
			type: "response";
			command: "negotiate_protocol";
			success: true;
			data: { protocolVersion: 2 };
	  }

	// Prompting (async - events follow)
	| { id?: string; type: "response"; command: "prompt"; success: true; data?: { agentInvoked: boolean } }
	| { id?: string; type: "response"; command: "steer"; success: true }
	| { id?: string; type: "response"; command: "follow_up"; success: true }
	| {
			id?: string;
			type: "response";
			command: "remove_queued_message";
			success: true;
			data: RpcRemoveQueuedMessageResult;
	  }
	| { id?: string; type: "response"; command: "promote_queued_message"; success: true; data: { promoted: boolean } }
	| { id?: string; type: "response"; command: "abort"; success: true }
	| { id?: string; type: "response"; command: "abort_and_prompt"; success: true }
	| {
			id?: string;
			type: "response";
			command: "abort_and_restore_queue";
			success: true;
			data: RpcAbortAndRestoreQueueResult;
	  }
	| { id?: string; type: "response"; command: "abort_and_deliver_queue"; success: true; data: { aborted: boolean } }
	| { id?: string; type: "response"; command: "resume"; success: true }
	| { id?: string; type: "response"; command: "new_session"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "clear_context"; success: true; data: { droppedCount: number } }
	| { id?: string; type: "response"; command: "open_session"; success: true; data: RpcOpenSessionResult }

	// State
	| { id?: string; type: "response"; command: "get_state"; success: true; data: RpcSessionState }
	| {
			id?: string;
			type: "response";
			command: "set_fast_mode";
			success: true;
			data: { enabled: boolean; active: boolean };
	  }
	| { id?: string; type: "response"; command: "set_slow_mode"; success: true; data: { enabled: boolean } }
	| { id?: string; type: "response"; command: "goal"; success: true; data: RpcGoalResult }
	| { id?: string; type: "response"; command: "set_ask_dialog"; success: true; data: { enabled: boolean } }
	| {
			id?: string;
			type: "response";
			command: "get_available_commands";
			success: true;
			data: { commands: RpcAvailableSlashCommand[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_entries";
			success: true;
			data: { entries: SessionEntry[]; leafId: string | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_tree";
			success: true;
			data: { tree: SessionTreeNode[]; leafId: string | null };
	  }
	| { id?: string; type: "response"; command: "set_todos"; success: true; data: { todoPhases: TodoPhase[] } }
	| { id?: string; type: "response"; command: "set_host_tools"; success: true; data: { toolNames: string[] } }
	| { id?: string; type: "response"; command: "set_host_uri_schemes"; success: true; data: { schemes: string[] } }
	| {
			id?: string;
			type: "response";
			command: "set_event_filter";
			success: true;
			data: { events: string[] | null; messageUpdates: RpcMessageUpdates };
	  }
	| {
			id?: string;
			type: "response";
			command: "set_subagent_subscription";
			success: true;
			data: { level: RpcSubagentSubscriptionLevel };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_subagents";
			success: true;
			data: { subagents: RpcSubagentSnapshot[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_subagent_messages";
			success: true;
			data: RpcSubagentMessagesResult;
	  }
	| {
			id?: string;
			type: "response";
			command: "cancel_subagent";
			success: true;
			data: { cancelled: boolean };
	  }
	| { id?: string; type: "response"; command: "steer_subagent"; success: true }

	// Model
	| {
			id?: string;
			type: "response";
			command: "set_model";
			success: true;
			data: Model;
	  }
	| {
			id?: string;
			type: "response";
			command: "cycle_model";
			success: true;
			data: { model: Model; thinkingLevel: ThinkingLevel | undefined; isScoped: boolean } | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_models";
			success: true;
			data: { models: Model[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_model_picker";
			success: true;
			data: RpcModelPickerResult;
	  }

	// Thinking
	| { id?: string; type: "response"; command: "set_thinking_level"; success: true }
	| {
			id?: string;
			type: "response";
			command: "cycle_thinking_level";
			success: true;
			data: { level: Effort } | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_thinking_levels";
			success: true;
			data: { levels: ThinkingLevel[] };
	  }

	// Queue modes
	| { id?: string; type: "response"; command: "set_steering_mode"; success: true }
	| { id?: string; type: "response"; command: "set_follow_up_mode"; success: true }
	| { id?: string; type: "response"; command: "set_interrupt_mode"; success: true }

	// Compaction
	| { id?: string; type: "response"; command: "compact"; success: true; data: CompactionResult }
	| { id?: string; type: "response"; command: "set_auto_compaction"; success: true }

	// Cache warming
	| { id?: string; type: "response"; command: "set_cache_warming"; success: true; data: { mode: CacheWarmingMode } }

	// Retry
	| { id?: string; type: "response"; command: "set_auto_retry"; success: true }
	| { id?: string; type: "response"; command: "abort_retry"; success: true }

	// Bash
	| { id?: string; type: "response"; command: "bash"; success: true; data: BashResult }
	| { id?: string; type: "response"; command: "abort_bash"; success: true }

	// Session
	| { id?: string; type: "response"; command: "get_session_stats"; success: true; data: SessionStats }
	| { id?: string; type: "response"; command: "get_session_lease"; success: true; data: SessionLeaseReport }
	| { id?: string; type: "response"; command: "export_html"; success: true; data: { path: string } }
	| { id?: string; type: "response"; command: "switch_session"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "branch"; success: true; data: { text: string; cancelled: boolean } }
	| { id?: string; type: "response"; command: "fork"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "navigate_tree"; success: true; data: RpcNavigateTreeResult }
	| { id?: string; type: "response"; command: "abort_branch_summary"; success: true }
	| { id?: string; type: "response"; command: "set_label"; success: true }
	| {
			id?: string;
			type: "response";
			command: "get_branch_messages";
			success: true;
			data: { messages: Array<{ entryId: string; text: string }> };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_last_assistant_text";
			success: true;
			data: { text: string | null };
	  }
	| { id?: string; type: "response"; command: "set_session_name"; success: true }
	// Live voice
	| { id?: string; type: "response"; command: "live_start"; success: true; data: { voice?: string } }
	| {
			id?: string;
			type: "response";
			command: "live_connect";
			success: true;
			data: { voice?: string; sdpAnswer: string };
	  }
	| { id?: string; type: "response"; command: "live_stop"; success: true }
	| { id?: string; type: "response"; command: "live_mute"; success: true; data: { muted: boolean } }
	// Draft-only speech-to-text
	| { id?: string; type: "response"; command: "dictation_start"; success: true }
	| { id?: string; type: "response"; command: "dictation_stop"; success: true; data: { text: string } }
	| { id?: string; type: "response"; command: "handoff"; success: true; data: RpcHandoffResult | null }

	// Messages
	| { id?: string; type: "response"; command: "get_messages"; success: true; data: { messages: AgentMessage[] } }
	| { id?: string; type: "response"; command: "get_messages_page"; success: true; data: RpcMessagesPage }

	// Login
	| {
			id?: string;
			type: "response";
			command: "get_login_providers";
			success: true;
			data: { providers: Array<{ id: string; name: string; available: boolean; authenticated: boolean }> };
	  }
	| { id?: string; type: "response"; command: "login"; success: true; data: { providerId: string } }
	| {
			id?: string;
			type: "response";
			command: "get_logout_accounts";
			success: true;
			data: { accounts: LogoutAccount[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "logout";
			success: true;
			data: { remainingSource?: string; signOutError?: string };
	  }

	// Word prediction
	| { id?: string; type: "response"; command: "predict_word"; success: true; data: { suffix: string | null } }
	| { id?: string; type: "response"; command: "predict_word_feedback"; success: true }

	// Side questions (/btw)
	| { id?: string; type: "response"; command: "btw"; success: true; data: { record: RpcBtwHistoryRecord } }
	| { id?: string; type: "response"; command: "btw_cancel"; success: true; data: { cancelled: boolean } }
	| {
			id?: string;
			type: "response";
			command: "get_btw_history";
			success: true;
			data: { records: readonly RpcBtwHistoryRecord[] };
	  }

	// OS sandbox
	| { id?: string; type: "response"; command: "get_sandbox"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "set_sandbox_setting"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "reset_sandbox_setting"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "edit_sandbox_list"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "grant_sandbox_host"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "revoke_sandbox_host"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "set_sandbox_host_prompts"; success: true; data: { enabled: boolean } }
	| { id?: string; type: "response"; command: "respond_sandbox_host"; success: true }
	| { id?: string; type: "response"; command: "grant_sandbox_path"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "revoke_sandbox_path"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "revoke_sandbox_exec"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "trust_sandbox_created"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "remove_sandbox_created"; success: true; data: RpcSandboxState }
	| { id?: string; type: "response"; command: "set_sandbox_access_prompts"; success: true; data: { enabled: boolean } }
	| { id?: string; type: "response"; command: "respond_sandbox_access"; success: true }

	// Error response (any command can fail); `code` is an optional machine-readable reason.
	| { id?: string; type: "response"; command: string; success: false; error: string; code?: string };

// ============================================================================
// Side question (/btw) frames (stdout)
// ============================================================================

/**
 * A BTW topic as sent to RPC hosts. The TUI-only `title` heading is never on the wire,
 * which keeps the released record shape: hosts show the topic's opening question.
 */
export type RpcBtwHistoryRecord = Omit<BtwHistoryRecord, "title">;

/** Text appended to the running side question's latest answer. */
export interface RpcBtwDeltaFrame {
	type: "btw_delta";
	recordId: string;
	delta: string;
}

/** Loop mode changed; `null` once it ended. */
export interface RpcLoopUpdatedFrame {
	type: "loop_updated";
	loop: RpcLoopState | null;
}

/** Full record snapshot on every lifecycle change: started, complete, cancelled, error. */
export interface RpcBtwRecordFrame {
	type: "btw_record";
	record: RpcBtwHistoryRecord;
	/** Steering prompt from the `<inject>` block of a completed turn asked with `inject: true`. */
	inject?: string;
}

// ============================================================================
// Subagent Events (stdout)
// ============================================================================

export interface RpcSubagentLifecycleFrame {
	type: "subagent_lifecycle";
	payload: SubagentLifecyclePayload;
}

export interface RpcSubagentProgressFrame {
	type: "subagent_progress";
	payload: SubagentProgressPayload;
}

export interface RpcSubagentEventFrame {
	type: "subagent_event";
	payload: SubagentEventPayload;
}

export type RpcSubagentFrame = RpcSubagentLifecycleFrame | RpcSubagentProgressFrame | RpcSubagentEventFrame;

/** Message lifecycle event kinds that RPC mode stamps with a `messageId`. */
export type RpcMessageEventType = "message_start" | "message_update" | "message_end";

/**
 * Message lifecycle frame as written by RPC mode. `messageId` is shared by the
 * `message_start`, every `message_update`, and the `message_end` of one message;
 * it is unique within the RPC process.
 */
export type RpcMessageEventFrame = Extract<AgentSessionEvent, { type: RpcMessageEventType }> & { messageId: string };

type WithoutPartial<T> = T extends unknown ? Omit<T, "partial"> : never;
type DeltaOf<Type extends AssistantMessageEvent["type"]> = WithoutPartial<
	Extract<AssistantMessageEvent, { type: Type }>
>;

/**
 * `assistantMessageEvent` of a delta `message_update`: `*_delta` carries only the increment; a `*_start` carries the
 * shell of the block it opened (`partial.content[contentIndex]` with its text, thinking, or tool arguments emptied, so
 * the deltas that follow apply cleanly); `text_end`/`thinking_end` carry the rest of the block (everything but the text
 * their `content` already holds); `image_end` and `toolcall_end` carry the whole block as `content` / `toolCall`. A
 * re-`start` carries the whole message it restarts from; that snapshot may already be ahead of the stream, so each
 * block's `*_end` is authoritative. `block` is absent only if the provider's `contentIndex` points at no block.
 */
export type RpcDeltaAssistantMessageEvent =
	| DeltaOf<"text_delta" | "thinking_delta" | "toolcall_delta" | "image_end" | "toolcall_end">
	| (DeltaOf<"text_start" | "thinking_start" | "toolcall_start"> & { block?: AssistantMessage["content"][number] })
	| (DeltaOf<"text_end"> & { block?: Omit<TextContent, "text"> })
	| (DeltaOf<"thinking_end"> & { block?: Omit<ThinkingContent, "thinking"> })
	| (DeltaOf<"start"> & { message: AssistantMessage })
	| Extract<AssistantMessageEvent, { type: "done" | "error" }>;

/** Opt-in projection (`messageUpdates: "delta"`): enough to rebuild the message client-side; terminal subtypes pass through. */
export type RpcDeltaMessageUpdateFrame = Omit<
	Extract<RpcMessageEventFrame, { type: "message_update" }>,
	"message" | "assistantMessageEvent"
> & {
	message: Pick<AgentMessage, "role">;
	assistantMessageEvent: RpcDeltaAssistantMessageEvent;
};

/** Session event as written to stdout by default: message lifecycle events carry a `messageId`. */
export type RpcAgentSessionEventFrame = Exclude<WireSessionEvent, { type: RpcMessageEventType }> | RpcMessageEventFrame;

/** Every session event shape RPC mode can write, including the opt-in `messageUpdates: "delta"` projection. */
export type RpcProjectedSessionEventFrame = RpcAgentSessionEventFrame | RpcDeltaMessageUpdateFrame;

export type RpcSessionEventFrame = RpcAgentSessionEventFrame | RpcSubagentFrame;

// ============================================================================
// Extension UI Events (stdout)
// ============================================================================
/** Positional presentation metadata for an RPC select option. */
export interface RpcExtensionUISelectOptionDetail {
	description?: string;
}

/** One question of an RPC `ask` dialog. Options never include "Other"; hosts always offer free text. */
export interface RpcAskDialogQuestion {
	id: string;
	question: string;
	header?: string;
	options: Array<{ label: string; description?: string; preview?: string }>;
	multi?: boolean;
	/** Index of the recommended option. */
	recommended?: number;
}

/** Emitted when an extension needs user input */
export type RpcExtensionUIRequest =
	| {
			type: "extension_ui_request";
			id: string;
			method: "select";
			title: string;
			options: string[];
			optionDetails?: RpcExtensionUISelectOptionDetail[];
			/** Index into `options` to focus first. */
			initialIndex?: number;
			/** Marker style for the first `markableCount` options. */
			selectionMarker?: "radio" | "checkbox";
			/** For `checkbox`: indices into `options` currently checked. */
			checkedIndices?: number[];
			/** Leading options that get a marker; trailing ones are actions. */
			markableCount?: number;
			/** The select asks for a permission (such as a tool approval), not an answer. Omitted otherwise. */
			approval?: boolean;
			/** On a tool approval: the id of the tool call it gates. */
			toolCallId?: string;
			/** On a tool approval of a call dispatched from an eval cell or `bash` tool command: the id of that enclosing call. */
			parentToolCallId?: string;
			/** Absolute path of the plan a plan approval asks about; hosts can open it for review. Omitted otherwise. */
			planFilePath?: string;
			timeout?: number;
	  }
	| { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; timeout?: number }
	| {
			type: "extension_ui_request";
			id: string;
			method: "input";
			title: string;
			placeholder?: string;
			timeout?: number;
			secret?: boolean;
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "editor";
			title: string;
			prefill?: string;
			promptStyle?: boolean;
	  }
	/** Emitted only after the host opts in with `set_ask_dialog`. */
	| {
			type: "extension_ui_request";
			id: string;
			method: "ask";
			questions: RpcAskDialogQuestion[];
			timeout?: number;
	  }
	/** The whole HTML form of one `ui.formDialog` call (the `ask` tool or an extension); no opt-in is required. */
	| { type: "extension_ui_request"; id: string; method: "form"; html: string; timeout?: number }
	| { type: "extension_ui_request"; id: string; method: "cancel"; targetId: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "notify";
			message: string;
			notifyType?: "info" | "warning" | "error";
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setStatus";
			statusKey: string;
			statusText: string | undefined;
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setWidget";
			widgetKey: string;
			widgetLines: string[] | undefined;
			widgetPlacement?: "aboveEditor" | "belowEditor";
	  }
	| { type: "extension_ui_request"; id: string; method: "setTitle"; title: string }
	| { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "open_url";
			url: string;
			/**
			 * Short loopback URL that 302-redirects to {@link url}. When present,
			 * hosts SHOULD surface it as the copy target so terminal viewport
			 * truncation cannot corrupt OAuth query parameters on the full URL.
			 */
			launchUrl?: string;
			instructions?: string;
	  };

// ============================================================================
// Host Tool Frames (bidirectional)
// ============================================================================

export interface RpcHostToolDefinition {
	name: string;
	label?: string;
	description: string;
	parameters: Record<string, unknown>;
	hidden?: boolean;
	/** How this host tool is presented when enabled; omission normalizes to `"discoverable"` at the adapter boundary. */
	loadMode?: ToolLoadMode;
	/** Whether this host tool can read `skill://` instruction content. */
	readsSkillUris?: boolean;
}

/** Emitted by the RPC server when it needs the host to execute a registered tool. */
export interface RpcHostToolCallRequest {
	type: "host_tool_call";
	id: string;
	toolCallId: string;
	toolName: string;
	arguments: Record<string, unknown>;
}

/** Emitted by the RPC server when a pending host tool call should be aborted. */
export interface RpcHostToolCancelRequest {
	type: "host_tool_cancel";
	id: string;
	targetId: string;
}

/** Sent by the host to stream partial tool updates back to the RPC server. */
export interface RpcHostToolUpdate {
	type: "host_tool_update";
	id: string;
	partialResult: AgentToolResult<unknown>;
}

/** Sent by the host to complete a pending tool call. */
export interface RpcHostToolResult {
	type: "host_tool_result";
	id: string;
	result: AgentToolResult<unknown>;
	isError?: boolean;
}

// ============================================================================
// Host URI Frames (bidirectional)
// ============================================================================

export interface RpcHostUriSchemeDefinition {
	/** URL scheme without trailing `://` (e.g. `db`, `notion`). */
	scheme: string;
	/** Optional human-readable description for logs/diagnostics. */
	description?: string;
	/** When true, the write tool is allowed to dispatch writes to this scheme. */
	writable?: boolean;
	/** When true, downstream callers suppress hashline anchors for resolved content. */
	immutable?: boolean;
}

export type RpcHostUriOperation = "read" | "write";

/** Emitted by the RPC server when it needs the host to satisfy a URI operation. */
export interface RpcHostUriRequest {
	type: "host_uri_request";
	id: string;
	operation: RpcHostUriOperation;
	url: string;
	/** Present for write operations. */
	content?: string;
}

/** Emitted by the RPC server when a pending URI request should be aborted. */
export interface RpcHostUriCancelRequest {
	type: "host_uri_cancel";
	id: string;
	targetId: string;
}

/** Sent by the host to complete a pending URI request. */
export interface RpcHostUriResult {
	type: "host_uri_result";
	id: string;
	/**
	 * Required for successful `read` results. Ignored for `write` success.
	 * Set on errors when a textual explanation accompanies `isError`.
	 */
	content?: string;
	/** Defaults to `text/plain` when omitted. */
	contentType?: "text/markdown" | "application/json" | "text/plain";
	/** Optional resolution notes propagated to the read tool. */
	notes?: string[];
	/** Overrides the scheme-level `immutable` flag for this single resolution. */
	immutable?: boolean;
	/** When true, surface the result content as an error to the caller. */
	isError?: boolean;
	/** Optional error message; preferred over `content` for error surfacing. */
	error?: string;
}

// ============================================================================
// Extension UI Commands (stdin)
// ============================================================================

/** Response to an extension UI request */
export type RpcExtensionUIResponse =
	| { type: "extension_ui_response"; id: string; value: string }
	| { type: "extension_ui_response"; id: string; confirmed: boolean }
	| { type: "extension_ui_response"; id: string; cancelled: true; timedOut?: boolean }
	/** Answers to an `ask` request, one per question in request order. */
	| {
			type: "extension_ui_response";
			id: string;
			answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }>;
	  }
	/** Submitted data of a `form` request, by control `name`; validated against the form. */
	| { type: "extension_ui_response"; id: string; data: Record<string, unknown> };

// ============================================================================
// Helper type for extracting command types
// ============================================================================

export type RpcCommandType = RpcCommand["type"];
