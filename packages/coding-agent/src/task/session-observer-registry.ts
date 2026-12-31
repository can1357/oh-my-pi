import type { CompactionBoundaries } from "../session/context-usage";
import type { AgentProgress, AgentSource } from "./task-details";

/** EventBus channel for aggregated subagent progress */
export const TASK_SUBAGENT_PROGRESS_CHANNEL = "task:subagent:progress";

/** EventBus channel for subagent lifecycle (start/end) */
export const TASK_SUBAGENT_LIFECYCLE_CHANNEL = "task:subagent:lifecycle";

/** Payload emitted on TASK_SUBAGENT_PROGRESS_CHANNEL */
export interface SubagentProgressPayload {
	/** See {@link SubagentLifecyclePayload.createdAt}. */
	createdAt?: number;
	index: number;
	agent: string;
	agentSource: AgentSource;
	task: string;
	parentToolCallId?: string;
	assignment?: string;
	progress: AgentProgress;
	/**
	 * Where the subagent's own session compacts: `null` when it will not, absent until its session reports.
	 * Kept off {@link progress}, which the `task` tool also returns in its result details.
	 */
	compactionBoundaries?: CompactionBoundaries | null;
	sessionFile?: string;
	/** See {@link SubagentLifecyclePayload.detached}. */
	detached?: boolean;
}

/** How a subagent run ended, as its settled lifecycle frame reports it. */
export type SubagentRunEnd = "completed" | "failed" | "aborted";

/** Payload emitted on TASK_SUBAGENT_LIFECYCLE_CHANNEL */
export interface SubagentLifecyclePayload {
	id: string;
	/** Original agent creation time in Unix milliseconds, shared by all turns. */
	createdAt?: number;
	agent: string;
	agentSource: AgentSource;
	description?: string;
	status: "started" | SubagentRunEnd;
	sessionFile?: string;
	parentToolCallId?: string;
	index: number;
	/**
	 * Spawn runs as a detached background job: the parent turn keeps working
	 * while this agent runs. Sync task spawns (parent blocked on the call) and
	 * eval `agent()` bridge spawns (rendered inside their eval cell) leave this
	 * unset — surfaces like the subagent HUD only list detached spawns.
	 */
	detached?: boolean;
}

/** Minimal event subscription surface supplied by the host. */
export interface EventBusLike {
	on(channel: string, listener: (data: unknown) => void): () => void;
}

export interface ObservableSession {
	id: string;
	kind: "main" | "subagent";
	label: string;
	agent?: string;
	description?: string;
	status: "active" | "completed" | "failed" | "aborted";
	sessionFile?: string;
	parentToolCallId?: string;
	/**
	 * Spawn runs as a detached background job (parent turn not blocked on it).
	 * Sync task spawns and eval `agent()` spawns additionally render live in
	 * their own inline tool block / eval cell; the pinned HUD jump-lists every
	 * active subagent either way.
	 */
	detached?: boolean;
	index?: number;
	lastUpdate: number;
	/** Latest progress snapshot from the subagent executor */
	progress?: AgentProgress;
	/** `Date.now()` when {@link progress} arrived; its `durationMs` was current then. */
	progressAt?: number;
}

/** Coarse source of an observer change; callers use it to separate lifecycle work from high-frequency progress. */
export type SessionObserverChangeKind = "main" | "reset" | "lifecycle" | "progress";

const STATUS_MAP: Record<string, ObservableSession["status"]> = {
	started: "active",
	completed: "completed",
	failed: "failed",
	aborted: "aborted",
};

/**
 * The progress a row keeps once its run has ended or been dropped by a session reset: a copy without the executor's `extractedToolData` (every `yield`
 * payload and nested `task` result of the run), `currentToolArgs`, and `inflightTaskDetails`, the live snapshot of a
 * nested `task` call (its subagents' progress and results), which stays set when the call's end never reaches the
 * run monitor, as when a run's abort cleanup outruns its grace. No reader of an ended row shows any of them. It keeps
 * one copy of the prompt: a run with an `assignment` drops `task`, that assignment rendered into the subagent prompt
 * template, so readers take `assignment ?? task`; a wake or follow-up turn's `task` is its only copy and stays.
 */
function endedProgress(progress: AgentProgress): AgentProgress {
	const {
		extractedToolData: _extractedToolData,
		currentToolArgs: _currentToolArgs,
		inflightTaskDetails: _inflightTaskDetails,
		...kept
	} = progress;
	// `task` is required on the wire type, so the dropped copy is emptied, not deleted.
	if (kept.assignment !== undefined) kept.task = "";
	return kept;
}

export class SessionObserverRegistry {
	#sessions = new Map<string, ObservableSession>();
	#listeners = new Set<(kind: SessionObserverChangeKind) => void>();
	#eventBusUnsubscribers: Array<() => void> = [];
	#sortOrderById = new Map<string, number>();
	#parentSortOrderById = new Map<string, number>();
	#nextSortOrder = 0;

	/** Add a change listener. Returns unsubscribe function. */
	onChange(cb: (kind: SessionObserverChangeKind) => void): () => void {
		this.#listeners.add(cb);
		return () => this.#listeners.delete(cb);
	}

	#notifyListeners(kind: SessionObserverChangeKind): void {
		for (const cb of this.#listeners) cb(kind);
	}

	#ensureSortOrder(id: string): number {
		const existing = this.#sortOrderById.get(id);
		if (existing !== undefined) return existing;
		const order = this.#nextSortOrder++;
		this.#sortOrderById.set(id, order);
		return order;
	}

	#ensureParentSortOrder(parentToolCallId: string | undefined, order: number): void {
		if (!parentToolCallId) return;
		if (this.#parentSortOrderById.has(parentToolCallId)) return;
		this.#parentSortOrderById.set(parentToolCallId, order);
	}

	#getStableOrder(session: ObservableSession): number {
		return this.#sortOrderById.get(session.id) ?? Number.MAX_SAFE_INTEGER;
	}

	#getGroupOrder(session: ObservableSession): number {
		const parentOrder = session.parentToolCallId
			? this.#parentSortOrderById.get(session.parentToolCallId)
			: undefined;
		return parentOrder ?? this.#getStableOrder(session);
	}

	setMainSession(sessionFile?: string): void {
		const existing = this.#sessions.get("main");
		this.#ensureSortOrder("main");
		this.#sessions.set("main", {
			id: "main",
			kind: "main",
			label: "Main Session",
			status: "active",
			sessionFile: sessionFile ?? existing?.sessionFile,
			lastUpdate: Date.now(),
		});
		this.#notifyListeners("main");
	}

	/** Return one tracked session without copying or sorting the registry. */
	getSession(id: string): ObservableSession | undefined {
		return this.#sessions.get(id);
	}

	getSessions(): ObservableSession[] {
		const sessions = [...this.#sessions.values()];
		sessions.sort((a, b) => {
			if (a.kind === "main" && b.kind !== "main") return -1;
			if (b.kind === "main" && a.kind !== "main") return 1;
			if (a.kind === "main" || b.kind === "main") return 0;

			const groupDiff = this.#getGroupOrder(a) - this.#getGroupOrder(b);
			if (groupDiff !== 0) return groupDiff;

			const aIndex = a.index ?? Number.MAX_SAFE_INTEGER;
			const bIndex = b.index ?? Number.MAX_SAFE_INTEGER;
			if (aIndex !== bIndex) return aIndex - bIndex;

			return this.#getStableOrder(a) - this.#getStableOrder(b);
		});
		return sessions;
	}

	getActiveSubagentCount(): number {
		let count = 0;
		for (const s of this.#sessions.values()) {
			if (s.kind === "subagent" && s.status === "active") count++;
		}
		return count;
	}

	/** Clear all tracked sessions (e.g. on session switch). Keeps EventBus subscriptions and listeners. */
	resetSessions(): void {
		// A dropped row lets go of its run data, as an ended run's does: whatever still holds the row (a
		// renderer's last input) must not keep the run's yield payloads and nested results alive.
		for (const session of this.#sessions.values()) {
			if (session.progress) session.progress = endedProgress(session.progress);
		}
		this.#sessions.clear();
		this.#sortOrderById.clear();
		this.#parentSortOrderById.clear();
		this.#nextSortOrder = 0;
		this.#notifyListeners("reset");
	}

	dispose(): void {
		for (const unsub of this.#eventBusUnsubscribers) unsub();
		this.#eventBusUnsubscribers = [];
		this.#sessions.clear();
		this.#sortOrderById.clear();
		this.#parentSortOrderById.clear();
		this.#nextSortOrder = 0;
		this.#listeners.clear();
	}

	subscribeToEventBus(eventBus: EventBusLike, subagentEventBus: EventBusLike): void {
		// Dispose previous EventBus subscriptions if called again
		for (const unsub of this.#eventBusUnsubscribers) unsub();
		this.#eventBusUnsubscribers = [];

		// The task executor dual-publishes every frame on the spawning session's
		// bus and on the session tree's observability bus. Subscribe to both so
		// producers that only emit on the injected session bus still land —
		// dual-published payloads share one object reference, so each is handled
		// exactly once.
		const seen = new WeakSet<object>();
		const dedupe =
			(handle: (data: unknown) => void) =>
			(data: unknown): void => {
				if (data !== null && typeof data === "object") {
					if (seen.has(data as object)) return;
					seen.add(data as object);
				}
				handle(data);
			};

		for (const bus of [eventBus, subagentEventBus]) {
			this.#eventBusUnsubscribers.push(
				bus.on(
					TASK_SUBAGENT_LIFECYCLE_CHANNEL,
					dedupe(data => {
						const payload = data as SubagentLifecyclePayload;
						const status = STATUS_MAP[payload.status];
						if (!status) return;

						const sortOrder = this.#ensureSortOrder(payload.id);
						this.#ensureParentSortOrder(payload.parentToolCallId, sortOrder);
						const existing = this.#sessions.get(payload.id);
						if (existing) {
							existing.status = status;
							existing.lastUpdate = Date.now();
							existing.index = payload.index;
							existing.parentToolCallId = payload.parentToolCallId ?? existing.parentToolCallId;
							existing.detached = payload.detached ?? existing.detached;
							if (payload.description) existing.description = payload.description;
							if (payload.sessionFile) existing.sessionFile = payload.sessionFile;
							// A kept-alive or parked agent's next turn restarts its clock; the prior turn's
							// snapshot must not be aged across the idle gap before the new turn's first frame.
							if (payload.status === "started") existing.progressAt = undefined;
							// An ended run lets go of its run data.
							else if (existing.progress) existing.progress = endedProgress(existing.progress);
						} else {
							this.#sessions.set(payload.id, {
								id: payload.id,
								kind: "subagent",
								label: payload.description ?? `Subagent #${payload.index}`,
								agent: payload.agent,
								description: payload.description,
								status,
								sessionFile: payload.sessionFile,
								parentToolCallId: payload.parentToolCallId,
								detached: payload.detached,
								index: payload.index,
								lastUpdate: Date.now(),
							});
						}
						this.#notifyListeners("lifecycle");
					}),
				),
			);

			this.#eventBusUnsubscribers.push(
				bus.on(
					TASK_SUBAGENT_PROGRESS_CHANNEL,
					dedupe(data => {
						const payload = data as SubagentProgressPayload;
						const progress = payload.progress;
						const id = progress.id;
						const existing = this.#sessions.get(id);
						// Progress never revives a settled agent: a straggler frame (a coalesced flush or
						// heartbeat racing the terminal lifecycle frame) would otherwise leave a ghost row.
						// Only a `started` lifecycle frame reopens a finished agent for its next turn; the
						// settled snapshot itself still lands, since it carries the run's final totals.
						const status = progress.status;
						const progressActive = status === "pending" || status === "running";
						if (existing && existing.status !== "active" && progressActive) return;

						const sortOrder = this.#ensureSortOrder(id);
						this.#ensureParentSortOrder(payload.parentToolCallId, sortOrder);
						const now = Date.now();
						if (existing) {
							existing.lastUpdate = now;
							existing.index = payload.index;
							existing.parentToolCallId = payload.parentToolCallId ?? existing.parentToolCallId;
							existing.detached = payload.detached ?? existing.detached;
							existing.progress = existing.status === "active" ? progress : endedProgress(progress);
							existing.progressAt = now;
							if (progress.description) existing.description = progress.description;
							if (payload.sessionFile) existing.sessionFile = payload.sessionFile;
						} else {
							// An agent first seen through progress (its `started` frame not yet emitted,
							// or emitted before this observer joined: a collab guest, a session reset)
							// takes its status from the snapshot, so a settled snapshot never reads as active.
							this.#sessions.set(id, {
								id,
								kind: "subagent",
								label: progress.description ?? `Subagent #${payload.index}`,
								agent: payload.agent,
								description: progress.description,
								status: progressActive ? "active" : status,
								sessionFile: payload.sessionFile,
								parentToolCallId: payload.parentToolCallId,
								detached: payload.detached,
								index: payload.index,
								lastUpdate: now,
								progress: progressActive ? progress : endedProgress(progress),
								progressAt: now,
							});
						}
						this.#notifyListeners("progress");
					}),
				),
			);
		}
	}
}
