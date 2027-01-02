import type { AgentEvent, AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { Effort } from "@oh-my-pi/pi-ai";
import type { Rule } from "../capability/rule";
import type { RetryErrorUpdate } from "../extensibility/shared-events";
import type { Goal } from "../tools/details/goal";
import type { GoalModeState } from "../goals/state";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import type { TodoItem, TodoPhase } from "../tools/details/todo";
import type { CustomMessage } from "./messages";
import type { CacheWarmingRefreshEnd, CacheWarmingRefreshStart } from "./cache-warmer";

/**
 * Session-specific events that extend the core AgentEvent.
 *
 * Run lifecycle: a *run* opens at the first `agent_start` and closes at exactly one
 * `agent_end`, emitted once nothing can resume it — no model loop is live, nothing
 * the session scheduled is pending, and no background job, child agent or peer
 * message can wake it ({@link AgentSession.wakeSources}). Every model loop that stops
 * while the run goes on emits `agent_pause` instead, followed by the next loop's
 * `agent_start` or by the run's `agent_end`. A session transition (`/new`, a switch,
 * dispose) abandons an open run without either. The RPC, JSON print and collab wires and
 * the extension `agent_end` keep their per-loop `agent_end` shape (see `loop-end-wire.ts`).
 */
export type AgentSessionEvent =
	| AgentEvent
	| {
			type: "agent_pause";
			/** Messages of the model loop that stopped, as its `agent_end` would carry them. */
			messages: AgentMessage[];
			/**
			 * True when the model finished its turn and something outside it resumes the run:
			 * queued input, a peer message, a background-job result or a child agent. False
			 * while the session continues the model's own work (retry, compaction continuation,
			 * stop-time reminders, hook continuations).
			 */
			yielded: boolean;
			/**
			 * True when nothing the session scheduled resumes the run: it waits only on outside
			 * work (a background job, child agent or peer message; see {@link WakeSources}).
			 */
			awaiting: boolean;
	  }
	| {
			type: "auto_compaction_start";
			reason: "threshold" | "overflow" | "idle" | "incomplete";
			action: "context-full" | "remote" | "handoff" | "shake" | "spotlight" | "smolscan" | "snapcompact";
	  }
	| {
			type: "auto_compaction_end";
			action: "context-full" | "remote" | "handoff" | "shake" | "spotlight" | "smolscan" | "snapcompact";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
			/** True when compaction was skipped for a benign reason. */
			skipped?: boolean;
	  }
	// One pair per manual compaction (RPC `compact`, `/compact`, extension
	// `ctx.compact()`), emitted once the live turn is aborted; fallback passes to
	// the next configured method stay inside the same pair.
	| {
			type: "manual_compaction_start";
			/** The `/compact <mode>` subcommand, when one was given. */
			mode?: string;
	  }
	| {
			type: "manual_compaction_end";
			/** Present when the compaction committed. */
			result?: CompactionResult;
			/** True when the compaction was cancelled (abort, or a `session_before_compact` hook). */
			aborted: boolean;
			/** True when there was nothing to compact; `errorMessage` says why. */
			skipped?: boolean;
			errorMessage?: string;
	  }
	| {
			type: "auto_retry_start";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
			errorId?: number;
	  }
	| {
			type: "auto_retry_end";
			success: boolean;
			attempt: number;
			finalError?: string;
			retryErrors?: RetryErrorUpdate[];
	  }
	| ({ type: "cache_warming_start" } & CacheWarmingRefreshStart)
	| ({ type: "cache_warming_end" } & CacheWarmingRefreshEnd)
	| {
			type: "retry_fallback_applied";
			from: string;
			/** `from` as notices print it, its model and effort apart. In-process only: the wires leave it out. */
			fromLabel?: string;
			/** The entry the switch follows, as written. The effort it asks for may not be the one that runs. */
			to: string;
			/** The model and effort the switch put in place, as notices print them. In-process only, like `fromLabel`. */
			toLabel?: string;
			role: string;
			reason?: string;
	  }
	| { type: "retry_fallback_succeeded"; model: string; role: string }
	| { type: "model_changed" }
	| { type: "config_warnings_changed" }
	| { type: "advisor_cost_changed" }
	| { type: "advisor_yielded" }
	// The named advisor started or stopped reviewing. `false` means only that no
	// review is active, not that one completed: the work can still be waiting for
	// a later review, or have been dropped.
	| { type: "advisor_reviewing_changed"; name: string; reviewing: boolean }
	// The primary loop is parked at a turn boundary until the listed advisors
	// catch up on their review (`advisor.syncBacklog`); the matching end follows
	// on catch-up, timeout, abort, failure or disposal. Unnamed (default)
	// advisors are not listed.
	| { type: "advisor_catchup_start"; advisors: string[] }
	| { type: "advisor_catchup_end" }
	| { type: "ttsr_triggered"; rules: Rule[] }
	| { type: "todo_reminder"; todos: TodoItem[]; attempt: number; maxAttempts: number }
	| { type: "todo_auto_clear" }
	// The list was committed outside the native `todo` tool result path (eval cell, Cursor todo sync, `/todo`, RPC `set_todos`); live only, never persisted.
	| { type: "todo_updated"; phases: TodoPhase[] }
	| { type: "irc_message"; message: CustomMessage }
	| { type: "notice"; level: "info" | "warning" | "error"; message: string; source?: string }
	| {
			type: "thinking_level_changed";
			thinkingLevel: ThinkingLevel | undefined;
			/** The user-configured selector when it differs from the effective level. */
			configured?: ConfiguredThinkingLevel;
			/** The level `auto` resolved to this turn, once classified. */
			resolved?: Effort;
	  }
	| { type: "goal_updated"; goal: Goal | null; state?: GoalModeState }
	// Coalesced snapshot of the displayable steering/follow-up queue: emitted
	// whenever it differs from the last `queue_update` (enqueue, remove,
	// clear/restore, the transcript recording delivered input, live-steering
	// adoption/withdrawal, or session switch), never on a no-op mutation.
	// Mirrors `AgentSession.getQueuedMessages()`: input the agent already took
	// leads its list until the transcript records it; `liveSteered` counts the
	// leading `steering` entries among it, which `remove_queued_message` cannot
	// reach.
	| { type: "queue_update"; steering: string[]; followUp: string[]; liveSteered: number };

/**
 * What can still resume a session's run without user input once its model loop
 * stops; see {@link AgentSession.wakeSources}.
 */
export interface WakeSources {
	/** Owned background jobs whose result will be delivered into the run; never a `/tan`, which starts no turn. */
	readonly jobs: readonly string[];
	/** Child agents whose run is still open, a `/tan`'s clone aside; a message from one wakes the run. */
	readonly agents: readonly string[];
	/** Job results, launch completions or peer messages already queued for a wake turn. */
	readonly queued: boolean;
}

/** Listener function for agent session events. */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;
