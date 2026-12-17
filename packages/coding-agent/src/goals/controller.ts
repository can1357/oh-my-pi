/**
 * Goal mode controller for headless hosts (`--mode rpc`, `--mode acp`).
 *
 * The durable lifecycle (create/resume/pause/drop, accounting, persistence) is
 * `GoalRuntime`, shared with the TUI and the `goal` tool. This controller adds
 * what `InteractiveMode` otherwise owns: the goal tool's place in the active
 * tool set, completion/drop exit, reattach after a session change, and an
 * opt-in continuation driver keyed to agent lifecycle events instead of an
 * editor idle window.
 */
import type { Goal } from "../tools/details/goal";
import { logger } from "@oh-my-pi/pi-utils";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "./settings";
import { type GoalModeState, goalContinuationActivity, goalFromModeData } from "./state";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import { watchRunEnd } from "../session/session-settle";

/** `goal.continuationModes` value that enables automatic continuation for RPC hosts. */
export const RPC_GOAL_CONTINUATION_MODE = "rpc";
/** `goal.continuationModes` value that enables automatic continuation for ACP hosts. */
export const ACP_GOAL_CONTINUATION_MODE = "acp";

export type GoalOp = "get" | "create" | "resume" | "pause" | "drop";

export interface GoalCommand {
	op: GoalOp;
	objective?: string;
	token_budget?: number;
}

export interface GoalResult {
	goal: Goal | null;
	state: GoalModeState | null;
}

export type GoalSession = Pick<
	AgentSession,
	| "settings"
	| "sessionManager"
	| "goalRuntime"
	| "getGoalModeState"
	| "setGoalModeState"
	| "getPlanModeState"
	| "restrictToolNames"
	| "getEnabledToolNames"
	| "setActiveToolsByName"
	| "sendGoalModeContext"
	| "getTodoPhases"
	| "promptCustomMessage"
	| "waitForIdle"
	| "subscribeRunState"
	| "isStreaming"
	| "isRunActive"
	| "isDisposed"
	| "isSessionTransitioning"
	| "hasAdmittedSubmission"
	| "queuedMessageCount"
>;

export class GoalController {
	readonly #session: GoalSession;
	/** Whether goal mode added `goal` to the live roster; exit strips only that tool. */
	#goalToolAddedByMode = false;
	/** Continuation turns submitted whose run has not reached its `agent_end`. */
	#pendingContinuationTurns = 0;
	#previousContinuationActivity: string | undefined;
	/** A continuation turn made no new progress; wait for the host before continuing. */
	#suppressContinuation = false;
	/**
	 * Set by a host abort; only host action (a prompt, or `goal create`/`resume`) clears it.
	 * Unlike {@link #suppressContinuation}, no turn's `agent_end` can re-arm it, so the
	 * aborted turn's own end cannot schedule another goal turn whatever its activity.
	 */
	#hostStopped = false;
	/** A continuation has been decided and is waiting for the session to go idle. */
	#continuationScheduled = false;
	/** Bumped by a host abort or session change; a waiting continuation from before is void. */
	#continuationGeneration = 0;
	/** Waiters for a scheduled continuation to admit or drop (see {@link waitForContinuationTurn}). */
	readonly #scheduledStartWaiters = new Set<(started: boolean) => void>();
	/** Waiters for a pending continuation turn to reach its `agent_end`. */
	readonly #turnEndWaiters = new Set<() => void>();
	/** Waiters for a pending continuation turn to yield its first model turn. */
	readonly #turnYieldWaiters = new Set<() => void>();
	/** The current pending continuation turn yielded (`agent_pause` with `yielded`). */
	#pendingContinuationYielded = false;
	/** A host steer/prompt arrived during the pending continuation, so its end re-arms. */
	#pendingContinuationRearmed = false;
	/** Rejection from the latest scheduled continuation dispatch, forwarded to waiters. */
	#scheduledDispatchError: unknown;
	/**
	 * ACP hosts drive continuation inside their own open client turn instead of letting
	 * this controller schedule hidden autonomous turns.
	 */
	readonly #hostDrivenContinuation: boolean;
	/** Tool-set restoration triggered by session events; commands and reads wait for it. */
	#exitTask: Promise<void> = Promise.resolve();
	/** Session changes in progress; goal turns are held until they end. */
	#sessionChanges = 0;
	/** Transcript (session manager) id when the outermost in-progress change began. */
	#sessionBeforeChange: string | undefined;
	/** A goal turn was waiting or became due during the change; report busy until it ends. */
	#heldDuringChange = false;
	/** Reconciles run one at a time, each against the transcript current when it starts. */
	#reconcileTask: Promise<void> = Promise.resolve();
	/** Reconciles queued or running. */
	#reconcilesPending = 0;
	/**
	 * The in-progress change began while a reconcile was queued or running, so that
	 * reconcile may have read a transcript this change later replaced or rolled back:
	 * reconcile again (after it) when the change ends, whatever the ids say.
	 */
	#changeOverlappedReconcile = false;
	readonly #onContinuationDropped: (() => void) | undefined;
	readonly #continuationMode: string;

	/**
	 * @param onContinuationDropped called when a pending continuation is abandoned
	 *   (a gate closed while it waited), so settle reporting can re-check.
	 * @param continuationMode `goal.continuationModes` value this host honors.
	 */
	constructor(
		session: GoalSession,
		onContinuationDropped?: () => void,
		continuationMode = RPC_GOAL_CONTINUATION_MODE,
		options?: { hostDrivenContinuation?: boolean },
	) {
		this.#session = session;
		this.#onContinuationDropped = onContinuationDropped;
		this.#continuationMode = continuationMode;
		this.#hostDrivenContinuation = options?.hostDrivenContinuation === true;
	}

	/**
	 * True while a goal continuation has been decided but not yet admitted. Hosts and
	 * quiescence checks must treat the session as busy during this window.
	 */
	get continuationPending(): boolean {
		// A change that is holding a goal turn may resume it when cancelled: not settled meanwhile.
		return this.#continuationScheduled || (this.#sessionChanges > 0 && this.#heldDuringChange);
	}

	/** Whether this host drives continuation turns itself instead of the controller's idle scheduler. */
	get hostDrivenContinuation(): boolean {
		return this.#hostDrivenContinuation;
	}

	/** Whether a continuation turn is currently wanted (all gates open and goal active). */
	get continuationWanted(): boolean {
		return this.#continuationWanted();
	}

	/**
	 * The host interrupted the session (`abort`). Stop automatic continuation until
	 * the host acts again. Called before the abort starts, so the aborted run's own
	 * `agent_end` cannot schedule another goal turn. The runtime separately pauses the
	 * interrupted goal, so in practice only `goal resume`/`create` restarts it.
	 */
	stopForHostAbort(): void {
		this.#hostStopped = true;
		this.#suppressContinuation = true;
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
		this.#resolveScheduledStartWaiters(false);
	}

	#resolveScheduledStartWaiters(started: boolean): void {
		if (this.#scheduledStartWaiters.size === 0) return;
		const waiters = [...this.#scheduledStartWaiters];
		this.#scheduledStartWaiters.clear();
		for (const resolve of waiters) resolve(started);
	}

	#resolveTurnEndWaiters(): void {
		if (this.#turnEndWaiters.size === 0) return;
		const waiters = [...this.#turnEndWaiters];
		this.#turnEndWaiters.clear();
		for (const resolve of waiters) resolve();
	}

	/**
	 * Wait for a scheduled continuation to yield its first model turn (or finish).
	 * Dispatch failures reject; false means no pending continuation yielded.
	 */
	async waitForContinuationYield(): Promise<boolean> {
		while (this.#continuationScheduled) {
			const gate = Promise.withResolvers<boolean>();
			this.#scheduledStartWaiters.add(gate.resolve);
			const started = await gate.promise;
			if (!started) {
				this.#throwScheduledDispatchError();
				return false;
			}
		}
		if (this.#pendingContinuationTurns === 0) {
			this.#throwScheduledDispatchError();
			return false;
		}
		while (this.#pendingContinuationTurns > 0 && !this.#pendingContinuationYielded) {
			const gate = Promise.withResolvers<void>();
			this.#turnYieldWaiters.add(gate.resolve);
			await gate.promise;
		}
		this.#throwScheduledDispatchError();
		return this.#pendingContinuationTurns > 0 && this.#pendingContinuationYielded;
	}

	/**
	 * RPC host helpers: wait for the currently scheduled continuation (if any) to be
	 * admitted and its turn to end, or for a scheduled continuation to be dropped.
	 * Returns true when a continuation turn ran.
	 */
	async waitForContinuationTurn(): Promise<boolean> {
		while (this.#continuationScheduled) {
			const gate = Promise.withResolvers<boolean>();
			this.#scheduledStartWaiters.add(gate.resolve);
			const started = await gate.promise;
			if (!started) {
				this.#throwScheduledDispatchError();
				return false;
			}
		}
		if (this.#pendingContinuationTurns === 0) {
			this.#throwScheduledDispatchError();
			return false;
		}
		while (this.#pendingContinuationTurns > 0) {
			const gate = Promise.withResolvers<void>();
			this.#turnEndWaiters.add(gate.resolve);
			await gate.promise;
		}
		this.#throwScheduledDispatchError();
		return true;
	}

	#throwScheduledDispatchError(): void {
		if (this.#scheduledDispatchError === undefined) return;
		const error = this.#scheduledDispatchError;
		this.#scheduledDispatchError = undefined;
		throw error;
	}

	get #state(): GoalResult {
		const state = this.#session.getGoalModeState();
		return { goal: state?.goal ?? null, state: state ?? null };
	}

	/**
	 * Resolves once queued goal exits and reconciles (including ones queued while
	 * waiting) have run. Host commands and reads wait for it so they never act on
	 * the previous transcript's goal. Not for use inside extension notifications.
	 */
	async settled(): Promise<void> {
		for (let tail = this.#reconcileTask; ; tail = this.#reconcileTask) {
			await this.#exitTask;
			await tail;
			if (tail === this.#reconcileTask) return;
		}
	}

	/** Whether a queued or running reconcile still has to settle. */
	get reconciling(): boolean {
		return this.#reconcilesPending > 0;
	}

	/**
	 * Call before any session change or tree navigation (RPC command or extension
	 * action). Waits for a pending goal exit so it cannot land in the next session,
	 * voids a waiting continuation, and holds new goal turns until
	 * {@link endSessionChange}.
	 */
	async beginSessionChange(): Promise<void> {
		if (this.#sessionChanges++ === 0) {
			// The transcript id, not `session.sessionId`: a host-pinned provider session id
			// (`--provider-session-id`) does not change when the transcript does.
			this.#sessionBeforeChange = this.#session.sessionManager.getSessionId();
			this.#heldDuringChange = this.#continuationScheduled || this.#continuationWanted();
		}
		if (this.#reconcilesPending > 0) this.#changeOverlappedReconcile = true;
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
		this.#resolveScheduledStartWaiters(false);
		await this.#exitTask;
	}

	/**
	 * Call after the change resolves, is cancelled, or throws. Only a change that
	 * actually switched the transcript adopts the target session's goal; an active
	 * goal stays active across it, as in the TUI. A cancelled or no-op change (same
	 * session, for example tree navigation or reopening the open session) leaves the
	 * running goal untouched and resumes continuation.
	 *
	 * `detachedRun`: the change stopped the running agent (new, switch, reload). A
	 * detached continuation turn never reaches its `agent_end`, so it no
	 * longer counts as pending. Never throws; settlement is re-checked afterwards.
	 */
	async endSessionChange(options?: { detachedRun?: boolean }): Promise<void> {
		if (options?.detachedRun) {
			this.#pendingContinuationTurns = 0;
			this.#pendingContinuationYielded = false;
			this.#pendingContinuationRearmed = false;
			this.#previousContinuationActivity = undefined;
			this.#resolveTurnEndWaiters();
			this.#resolveTurnYieldWaiters();
		}
		if (--this.#sessionChanges > 0) return;
		const switched =
			this.#changeOverlappedReconcile || this.#session.sessionManager.getSessionId() !== this.#sessionBeforeChange;
		this.#changeOverlappedReconcile = false;
		this.#sessionBeforeChange = undefined;
		this.#heldDuringChange = false;
		try {
			if (switched && this.#reconcilesPending > 0) {
				// A reconcile is running, possibly the one whose extension notification
				// started this change: queue behind it without waiting, or the two would
				// wait on each other. Settlement is re-checked once it has run.
				void this.reconcile({ preserveActiveGoal: true })
					.then(() => this.#scheduleContinuation())
					.catch(reportControllerError)
					.finally(() => this.#onContinuationDropped?.());
				return;
			}
			if (switched) await this.reconcile({ preserveActiveGoal: true });
			this.#scheduleContinuation();
		} catch (error) {
			reportControllerError(error);
		}
		this.#onContinuationDropped?.();
	}

	#queueExit(exit: () => Promise<void>): void {
		this.#exitTask = this.#exitTask.then(exit).catch(reportControllerError);
	}

	async handle(command: GoalCommand, options?: { scheduleContinuation?: boolean }): Promise<GoalResult> {
		await this.settled();
		switch (command.op) {
			case "get":
				return this.#state;
			case "create":
				return await this.#create(command, options?.scheduleContinuation !== false);
			case "resume":
				return await this.#resume(options?.scheduleContinuation !== false);
			case "pause":
				await this.#session.goalRuntime.pauseGoal();
				await this.#exit();
				return this.#state;
			case "drop":
				// The runtime's `goal_updated(dropped)` queues the exit.
				await this.#session.goalRuntime.dropGoal();
				await this.#exitTask;
				return this.#state;
			default: {
				const op: never = command.op;
				throw new Error(`Unknown goal op: ${String(op)}`);
			}
		}
	}

	#assertCanEnter(): void {
		if (!cfgGoalEnabled.get(this.#session.settings)) {
			throw new Error("Goal mode is disabled (goal.enabled).");
		}
		if (this.#session.getPlanModeState()?.enabled) {
			throw new Error("Exit plan mode before starting a goal.");
		}
		if (this.#session.restrictToolNames) {
			throw new Error("Goal mode is unavailable in a --no-tools session.");
		}
	}

	/**
	 * `/goal budget` for headless hosts, with the same guards as the TUI: only an
	 * active, non-complete, non-paused goal can change its budget, and `undefined`
	 * removes the cap. Waits for queued exits/reconciles first, as {@link handle} does.
	 */
	async setBudget(tokenBudget: number | undefined): Promise<GoalResult> {
		await this.settled();
		const current = this.#session.getGoalModeState();
		if (current?.goal.status === "paused") {
			throw new Error("Resume the goal before adjusting the budget.");
		}
		if (!current?.enabled) throw new Error("No active goal.");
		if (current.goal.status === "complete") throw new Error("Goal is already complete.");
		if (tokenBudget !== undefined && (!Number.isInteger(tokenBudget) || tokenBudget <= 0)) {
			throw new Error("Goal budget must be a positive integer or `off`.");
		}
		const state = await this.#session.goalRuntime.onBudgetMutated(tokenBudget);
		if (!state?.goal) throw new Error("No goal set.");
		this.#session.setGoalModeState(state);
		this.continueIfActive();
		return this.#state;
	}

	/**
	 * `/goal set <objective>` for headless hosts: creates a goal when none is active,
	 * replaces an active goal in place with fresh counters and no budget (as the TUI
	 * does), and refuses while a goal is paused.
	 */
	async setObjective(objective: string, options?: { scheduleContinuation?: boolean }): Promise<GoalResult> {
		await this.settled();
		this.#assertCanEnter();
		const trimmed = objective.trim();
		if (!trimmed) throw new Error("objective is required");
		const current = this.#session.getGoalModeState();
		if (current?.goal.status === "paused") {
			throw new Error("Resume the current goal first, or drop it before setting a new objective.");
		}
		if (!current?.enabled) {
			return await this.#create({ op: "create", objective: trimmed }, options?.scheduleContinuation !== false);
		}
		await this.#enter(
			() => this.#session.goalRuntime.replaceGoal({ objective: trimmed }),
			options?.scheduleContinuation !== false,
			{ preserveGoalToolOwnership: true },
		);
		return this.#state;
	}

	async #create(command: GoalCommand, scheduleContinuation: boolean): Promise<GoalResult> {
		this.#assertCanEnter();
		const objective = command.objective?.trim();
		if (!objective) throw new Error("objective is required when op=create");
		const tokenBudget = command.token_budget;
		if (tokenBudget !== undefined && (!Number.isInteger(tokenBudget) || tokenBudget <= 0)) {
			throw new Error("token_budget must be a positive integer when provided");
		}
		const current = this.#session.getGoalModeState();
		if (current?.enabled) throw new Error("A goal is already active. Drop it before creating another.");
		if (current?.goal.status === "paused") {
			throw new Error("Resume or drop the paused goal before creating another.");
		}
		await this.#enter(() => this.#session.goalRuntime.createGoal({ objective, tokenBudget }), scheduleContinuation);
		return this.#state;
	}

	async #resume(scheduleContinuation: boolean): Promise<GoalResult> {
		this.#assertCanEnter();
		const current = this.#session.getGoalModeState();
		if (current?.enabled) return this.#state;
		if (current?.goal.status !== "paused") throw new Error("No paused goal to resume.");
		await this.#enter(() => this.#session.goalRuntime.resumeGoal(), scheduleContinuation);
		return this.#state;
	}

	async #enter(
		start: () => Promise<GoalModeState>,
		scheduleContinuation: boolean,
		options?: { preserveGoalToolOwnership?: boolean },
	): Promise<void> {
		// Only a `goal` the controller added belongs to goal mode. A `goal` the host
		// enabled beforehand stays enabled when the goal ends. Replacement keeps the
		// existing ownership flag so an active goal does not change who owns the tool.
		const enabledTools = this.#session.getEnabledToolNames();
		const hadGoalTool = enabledTools.includes("goal");
		const state = await start();
		this.#goalToolAddedByMode = options?.preserveGoalToolOwnership
			? this.#goalToolAddedByMode || !hadGoalTool
			: !hadGoalTool;
		await this.#session.setActiveToolsByName([...new Set([...enabledTools, "goal"])]);
		this.#session.setGoalModeState(state);
		this.#resetContinuation();
		if (this.#session.isStreaming) {
			await this.#session.sendGoalModeContext({ deliverAs: "steer" });
			return;
		}
		if (scheduleContinuation) this.#scheduleContinuation();
	}

	/** Re-arm automatic continuation after a host operation made an active goal runnable again. */
	continueIfActive(): void {
		this.#resetContinuation();
		this.#scheduleContinuation();
	}

	/**
	 * Run one goal continuation turn under a host-owned client prompt turn.
	 * The host awaits the turn and decides whether to continue again with
	 * {@link continuationWanted}. Returns false when no turn was dispatched.
	 */
	async runHostContinuation(): Promise<boolean> {
		if (!this.#hostDrivenContinuation) {
			throw new Error("Host-driven continuation is not enabled for this GoalController.");
		}
		await this.settled();
		if (!this.#continuationWanted()) return false;
		let dispatched: boolean;
		try {
			dispatched = await this.#dispatchContinuation({ clientOwned: true });
		} catch (error) {
			// This turn runs under an open client request: surface dispatch failures
			// (for example a preflight failure before any agent_end) to that caller
			// instead of reporting a successful end_turn with no explanation.
			reportControllerError(error);
			throw error;
		}
		if (dispatched) await this.waitForContinuationTurn();
		return dispatched;
	}

	/** Release one claimed continuation turn after a refused or rejected dispatch. */
	#releasePendingContinuation(onUnclaimed?: () => void): void {
		this.#pendingContinuationTurns = Math.max(0, this.#pendingContinuationTurns - 1);
		if (this.#pendingContinuationTurns === 0) {
			this.#pendingContinuationYielded = false;
			this.#pendingContinuationRearmed = false;
			this.#resolveTurnEndWaiters();
			this.#resolveTurnYieldWaiters();
		}
		onUnclaimed?.();
	}

	/**
	 * Shared continuation admission and dispatch core: waits for idle, applies the
	 * caller's scheduling gate, checks idleness/goal gates, claims a pending turn,
	 * and dispatches with the caller's ownership and cleanup hooks.
	 */
	async #dispatchContinuation(options: {
		clientOwned?: boolean;
		beforePrompt?: () => boolean;
		onClaimed?: () => void;
		onUnclaimed?: () => void;
		onDispatchError?: (error: unknown) => void;
	}): Promise<boolean> {
		const session = this.#session;
		await session.waitForIdle();
		if (options.beforePrompt && !options.beforePrompt()) return false;
		// An open run counts even while it is paused on background jobs or subagents and nothing streams: it still
		// ends with its own agent_end, which counts the turn off and schedules the next continuation.
		const idle =
			!session.isStreaming &&
			!session.isRunActive &&
			!session.hasAdmittedSubmission &&
			session.queuedMessageCount === 0 &&
			!session.isSessionTransitioning;
		const prompt = idle && this.#continuationWanted() ? session.goalRuntime.buildContinuationPrompt() : undefined;
		if (!prompt) return false;
		this.#pendingContinuationTurns++;
		this.#pendingContinuationYielded = false;
		this.#pendingContinuationRearmed = false;
		options.onClaimed?.();
		// promptCustomMessage counts the submission as admitted synchronously, so every
		// settle report sees it from here on. A continuation that is refused or bails
		// before its run starts must neither stay counted nor withhold settlement.
		let dispatched = false;
		try {
			dispatched = await session.promptCustomMessage(
				{ customType: "goal-continuation", content: prompt, display: false },
				options.clientOwned ? { clientOwned: true } : undefined,
			);
		} catch (error) {
			options.onDispatchError?.(error);
			this.#releasePendingContinuation(options.onUnclaimed);
			throw error;
		}
		if (!dispatched) this.#releasePendingContinuation(options.onUnclaimed);
		return dispatched;
	}

	/** Undo only goal mode's own tool change, preserving the live roster. Idempotent. */
	async #exit(): Promise<void> {
		const ownedGoalTool = this.#goalToolAddedByMode;
		this.#goalToolAddedByMode = false;
		this.#resetContinuation();
		if (ownedGoalTool) {
			const liveTools = this.#session.getEnabledToolNames();
			if (liveTools.includes("goal")) {
				await this.#session.setActiveToolsByName(liveTools.filter(name => name !== "goal"));
			}
		}
	}

	/** Write the completion records into the current transcript and clear goal state. Synchronous. */
	#journalCompletion(): void {
		const state = this.#session.getGoalModeState();
		this.#session.setGoalModeState(undefined);
		this.#session.sessionManager.appendModeChange("none");
		this.#session.sessionManager.appendCustomEntry("goal-completed", {
			objective: state?.goal.objective,
			tokensUsed: state?.goal.tokensUsed,
			tokenBudget: state?.goal.tokenBudget,
			timeUsedSeconds: state?.goal.timeUsedSeconds,
		});
	}

	#rearmContinuation(): void {
		this.#previousContinuationActivity = undefined;
		this.#suppressContinuation = false;
		this.#hostStopped = false;
		this.#scheduledDispatchError = undefined;
	}

	#resetContinuation(): void {
		const hadPendingTurn = this.#pendingContinuationTurns > 0;
		this.#pendingContinuationTurns = 0;
		this.#pendingContinuationYielded = false;
		this.#pendingContinuationRearmed = false;
		this.#rearmContinuation();
		if (hadPendingTurn) {
			this.#resolveTurnEndWaiters();
			this.#resolveTurnYieldWaiters();
		}
	}

	/**
	 * Run a session change inside the goal quiesce/reattach bracket: wait for
	 * pending goal exits, watch whether the live run ends, and reattach against the
	 * transcript now open. Callers keep their own settlement and publication hooks.
	 */
	async withSessionChange<T>(
		change: () => Promise<T>,
		options: {
			detachesRun: boolean;
			isCancelled?: (result: T) => boolean;
			detachedRun?: (result: T | undefined, runEnded: boolean) => boolean;
			onFinally?: (outcome: { result: T | undefined; overlappedReconcile: boolean }) => Promise<void> | void;
		},
	): Promise<T> {
		await this.beginSessionChange();
		const overlappedReconcile = this.reconciling;
		using runEnd = watchRunEnd(this.#session);
		let result: T | undefined;
		try {
			result = await change();
			return result;
		} finally {
			const cancelled =
				result !== undefined &&
				(options.isCancelled
					? options.isCancelled(result)
					: typeof result === "object" && result !== null && "cancelled" in result && result.cancelled === true);
			const detachedRun = options.detachedRun
				? options.detachedRun(result, runEnd.ended)
				: options.detachesRun && (result !== undefined ? !cancelled : runEnd.ended || !this.#session.isStreaming);
			await this.endSessionChange({ detachedRun });
			await options.onFinally?.({ result, overlappedReconcile });
		}
	}

	#resolveTurnYieldWaiters(): void {
		for (const resolve of this.#turnYieldWaiters) resolve();
		this.#turnYieldWaiters.clear();
	}

	/**
	 * Leave the previous session's goal behind and restore a goal journaled in the
	 * current session (startup, new/switch/branch/open), mirroring the TUI's reattach.
	 * `preserveActiveGoal` keeps an active goal active (in-process session changes);
	 * without it an active goal is paused (startup, a resumed process).
	 * Queued behind any reconcile already running; resolves when this one has run.
	 * Never awaited from {@link beginSessionChange}: `onThreadResumed` notifies
	 * extensions, which may start another change.
	 */
	async reconcile(options?: { preserveActiveGoal?: boolean }): Promise<void> {
		this.#reconcilesPending++;
		const run = this.#reconcileTask.then(() => this.#reconcileOnce(options));
		this.#reconcileTask = run.catch(reportControllerError).finally(() => {
			this.#reconcilesPending--;
		});
		await run;
	}

	async #reconcileOnce(options: { preserveActiveGoal?: boolean } | undefined): Promise<void> {
		// Goal state and the goal tool belong to the session that set them; the
		// session itself keeps both across a switch, so clear them here first.
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
		this.#resolveScheduledStartWaiters(false);
		await this.#exitTask;
		await this.#exit();
		this.#session.setGoalModeState(undefined);
		const context = this.#session.sessionManager.buildSessionContext();
		const runtime = this.#session.goalRuntime;
		if (context.mode !== "goal" && context.mode !== "goal_paused") {
			runtime.clearAccounting();
			return;
		}
		const goal = cfgGoalEnabled.get(this.#session.settings) ? goalFromModeData(context.modeData) : undefined;
		if (!goal) {
			runtime.clearAccounting();
			this.#session.sessionManager.appendModeChange("none");
			return;
		}
		// A --no-tools session cannot run the goal; leave it journaled for a session that can.
		if (this.#session.restrictToolNames) {
			runtime.clearAccounting();
			return;
		}
		this.#session.setGoalModeState({ enabled: context.mode === "goal", mode: "active", goal });
		const restored = await runtime.onThreadResumed({ preserveActiveGoal: options?.preserveActiveGoal });
		if (!restored?.goal) return;
		const enabledTools = this.#session.getEnabledToolNames();
		this.#goalToolAddedByMode = !enabledTools.includes("goal");
		await this.#session.setActiveToolsByName([...new Set([...enabledTools, "goal"])]);
	}

	/**
	 * Feed session events. Must run before the RPC settle watcher observes the same
	 * event so a continuation is admitted before settlement is evaluated.
	 */
	observe(event: AgentSessionEvent): void {
		if (event.type === "message_start" && event.message.role === "user" && !event.message.synthetic) {
			// A host prompt or consumed steer re-arms continuation after a no-progress stop,
			// without clearing a running continuation's pending-run ownership.
			if (this.#pendingContinuationTurns > 0) this.#pendingContinuationRearmed = true;
			this.#rearmContinuation();
			return;
		}
		if (event.type === "goal_updated") {
			if (event.state?.goal.status === "dropped") {
				this.#queueExit(() => this.#exit());
			}
			return;
		}
		if (event.type === "agent_pause" && event.yielded && this.#pendingContinuationTurns > 0) {
			this.#pendingContinuationYielded = true;
			this.#resolveTurnYieldWaiters();
			return;
		}
		if (event.type !== "agent_end") return;
		if (this.#pendingContinuationTurns > 0) {
			const rearmed = this.#pendingContinuationRearmed;
			this.#pendingContinuationTurns--;
			if (this.#pendingContinuationTurns === 0) {
				this.#pendingContinuationYielded = false;
				this.#resolveTurnEndWaiters();
				this.#resolveTurnYieldWaiters();
			}
			if (rearmed) {
				this.#suppressContinuation = false;
				this.#previousContinuationActivity = undefined;
			} else {
				const activity = goalContinuationActivity(event.messages);
				this.#suppressContinuation = activity.length === 0 || activity === this.#previousContinuationActivity;
				this.#previousContinuationActivity = activity;
			}
			this.#pendingContinuationRearmed = false;
		} else {
			// As in the TUI: a turn that was not a goal continuation (a host prompt, a delivery
			// or job wake, an extension-triggered turn) re-arms after a no-progress stop.
			// A host abort stays in force (#hostStopped).
			this.#suppressContinuation = false;
			this.#previousContinuationActivity = undefined;
		}
		if (this.#session.getGoalModeState()?.mode === "exiting") {
			// Journal now, while the transcript is certainly the one that completed the
			// goal; only the tool-set restore is queued (a later reconcile also restores it).
			this.#journalCompletion();
			this.#queueExit(() => this.#exit());
			return;
		}
		this.#scheduleContinuation();
	}

	/**
	 * Whether goal continuation is wanted at all, independent of whether the session
	 * is momentarily busy. Every gate is read from the live session.
	 */
	#continuationWanted(): boolean {
		const session = this.#session;
		if (!cfgGoalContinuationModes.get(session.settings).includes(this.#continuationMode)) return false;
		if (this.#hostStopped || this.#suppressContinuation || session.isDisposed) return false;
		if (session.getPlanModeState()?.enabled) return false;
		const state = session.getGoalModeState();
		if (!state?.enabled || state.goal.status !== "active") return false;
		return true;
	}

	/**
	 * Decide at a yield to continue the goal; admit the continuation once the yielding
	 * run has fully unwound. While waiting, {@link continuationPending} is true, so no
	 * settle report calls the session settled. At admission every gate is re-read:
	 * an abort, disposal, pause, plan mode, or another turn starting meanwhile drops it.
	 */
	#scheduleContinuation(): void {
		if (this.#hostDrivenContinuation) return;
		if (this.#sessionChanges > 0) {
			// Held until the change ends; a same-session change resumes it.
			if (this.#continuationWanted()) this.#heldDuringChange = true;
			return;
		}
		if (this.#continuationScheduled || !this.#continuationWanted()) return;
		this.#continuationScheduled = true;
		this.#scheduledDispatchError = undefined;
		const generation = this.#continuationGeneration;
		let claimed = false;
		void (async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			const dispatched = await this.#dispatchContinuation({
				beforePrompt: () => {
					if (!this.#continuationScheduled || generation !== this.#continuationGeneration) return false;
					this.#continuationScheduled = false;
					return true;
				},
				onClaimed: () => {
					claimed = true;
					this.#resolveScheduledStartWaiters(true);
				},
				// No run follows, so nothing else will end this activity stretch.
				onUnclaimed: () => this.#onContinuationDropped?.(),
				onDispatchError: error => {
					this.#scheduledDispatchError = error;
				},
			});
			if (!dispatched && !claimed) {
				this.#resolveScheduledStartWaiters(false);
				this.#onContinuationDropped?.();
			}
		})().catch(error => {
			if (!claimed) {
				this.#continuationScheduled = false;
				this.#scheduledDispatchError = error;
				this.#resolveScheduledStartWaiters(false);
				this.#onContinuationDropped?.();
			}
			reportControllerError(error);
		});
	}
}

function reportControllerError(error: unknown): void {
	logger.warn("Goal controller failed", { error: error instanceof Error ? error.message : String(error) });
}
