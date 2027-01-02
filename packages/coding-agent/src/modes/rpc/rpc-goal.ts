/**
 * Goal mode for RPC hosts (`--mode rpc` and `--mode rpc-ui`).
 *
 * The durable lifecycle (create/resume/pause/drop, accounting, persistence) is
 * `GoalRuntime`, shared with the TUI and the `goal` tool. This controller adds
 * what `InteractiveMode` otherwise owns: the goal tool's place in the active
 * tool set, completion/drop exit, reattach after a session change, and an
 * opt-in continuation driver keyed to agent lifecycle events instead of an
 * editor idle window.
 */
import type { Goal } from "../../tools/details/goal";
import { logger } from "@oh-my-pi/pi-utils";
import { renderGuidedGoalInterview } from "../../goals/guided-interview";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "../../goals/settings";
import { type GoalModeState, goalContinuationActivity, goalFromModeData } from "../../goals/state";
import {
	formatGoalDetails,
	GOAL_ALREADY_ACTIVE,
	GOAL_RESUME_FIRST,
	parseGoalBudget,
	parseGoalSubcommand,
} from "../../slash-commands/helpers/goal";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import type { GoalCommandResult } from "../../slash-commands/types";

/** `goal.continuationModes` value that enables automatic continuation for RPC hosts. */
export const RPC_GOAL_CONTINUATION_MODE = "rpc";

export type RpcGoalOp = "get" | "create" | "resume" | "pause" | "drop";

export interface RpcGoalCommand {
	op: RpcGoalOp;
	objective?: string;
	token_budget?: number;
}

export interface RpcGoalResult {
	goal: Goal | null;
	state: GoalModeState | null;
}

/** Where a goal command started: a session change or host abort since then supersedes it. */
interface GoalCommandScope {
	transcript: string;
	abortGeneration: number;
}

const SESSION_CHANGED = "The session changed while the goal was being updated.";

export type RpcGoalSession = Pick<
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
	| "isStreaming"
	| "isRunActive"
	| "isDisposed"
	| "isSessionTransitioning"
	| "hasAdmittedSubmission"
	| "queuedMessageCount"
>;

export class RpcGoalController {
	readonly #session: RpcGoalSession;
	/** Whether goal mode added `goal` to the live roster; exit strips only that tool. */
	#goalToolAddedByMode = false;
	/** Continuation turns submitted whose run has not reached its `agent_end`. */
	#pendingContinuationTurns = 0;
	/** Tool activity of the pending continuation turn so far, across every model loop of its run. */
	#continuationActivity = "";
	#previousContinuationActivity: string | undefined;
	/** A continuation turn made no new progress; wait for the host before continuing. */
	#suppressContinuation = false;
	/**
	 * Set by a host abort; only host action (a prompt, or `goal create`/`resume`) clears it.
	 * Unlike {@link #suppressContinuation}, no turn's `agent_end` can re-arm it, so the
	 * aborted turn's own end cannot schedule another goal turn whatever its activity.
	 */
	#hostStopped = false;
	/** Counts host aborts, so a goal setup that awaited across one does not re-arm what the abort stopped. */
	#hostAbortGeneration = 0;
	/**
	 * Transcript of each host prompt carrying a goal's first turn that is not yet admitted or failed (one entry per
	 * prompt); continuation of that transcript's goal waits for them.
	 */
	#firstTurnReservations: string[] = [];
	/** A continuation has been decided and is waiting for the session to go idle. */
	#continuationScheduled = false;
	/** Bumped by a host abort or session change; a waiting continuation from before is void. */
	#continuationGeneration = 0;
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
	readonly #continuationBlocked: (() => boolean) | undefined;

	/**
	 * @param onContinuationDropped called when a pending continuation is abandoned
	 *   (a gate closed while it waited), so settle reporting can re-check.
	 * @param continuationBlocked true while another driver (an active loop) owns the next turn
	 */
	constructor(session: RpcGoalSession, onContinuationDropped?: () => void, continuationBlocked?: () => boolean) {
		this.#session = session;
		this.#onContinuationDropped = onContinuationDropped;
		this.#continuationBlocked = continuationBlocked;
	}

	/**
	 * True while a goal continuation has been decided but not yet admitted. Hosts and
	 * quiescence checks must treat the session as busy during this window.
	 */
	get continuationPending(): boolean {
		// A change that is holding a goal turn may resume it when cancelled: not settled meanwhile.
		return this.#continuationScheduled || (this.#sessionChanges > 0 && this.#heldDuringChange);
	}

	/**
	 * The host interrupted the session (`abort`). Stop automatic continuation until
	 * the host acts again. Called before the abort starts, so the aborted run's own
	 * `agent_end` cannot schedule another goal turn. The runtime separately pauses the
	 * interrupted goal, so in practice only `goal resume`/`create` restarts it.
	 */
	stopForHostAbort(): void {
		this.#hostAbortGeneration++;
		this.#hostStopped = true;
		this.#suppressContinuation = true;
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
	}

	get #state(): RpcGoalResult {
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
			this.#previousContinuationActivity = undefined;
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

	async handle(command: RpcGoalCommand): Promise<RpcGoalResult> {
		await this.settled();
		switch (command.op) {
			case "get":
				return this.#state;
			case "create":
				return await this.#create(command);
			case "resume":
				return await this.#resume();
			case "pause":
				await this.#pause();
				return this.#state;
			case "drop":
				await this.#drop();
				return this.#state;
			default: {
				const op: never = command.op;
				throw new Error(`Unknown goal op: ${String(op)}`);
			}
		}
	}

	/**
	 * Run `/goal` text from the host: create, replace, show, pause, resume, drop or re-budget the goal.
	 * Creating or replacing returns the objective as the prompt of the goal's first turn, so the host
	 * submits it once and the continuation driver takes over from that turn's end.
	 * @param args raw text after `/goal`
	 * @param options `queued`: the host prompt can queue behind a running turn (it has a streamingBehavior);
	 *   `onFirstTurnReserved`: receives the release of the hold on continuation that a returned first-turn
	 *   prompt takes, for the host to call once that prompt is admitted, fails or is never sent
	 * @returns a status line and/or the first turn's prompt; refusals throw
	 */
	async runCommand(
		args: string,
		options?: { queued?: boolean; onFirstTurnReserved?: (release: () => void) => void },
	): Promise<GoalCommandResult> {
		const scope = this.#openScope();
		await this.settled();
		// An abort or session change while an earlier goal exit finished supersedes the command before it changes anything.
		this.#assertInScope(scope);
		this.#assertCanEnter();
		const { sub, rest } = parseGoalSubcommand(args);
		const current = this.#session.getGoalModeState();
		const active = current?.enabled === true;
		const paused = !active && current?.goal.status === "paused";
		switch (sub) {
			case undefined:
				if (!rest) {
					if (current) return { message: formatGoalDetails(current) };
					throw new Error(
						"Usage: /goal <objective> | set <objective> | show | pause | resume | drop | budget <N|off>",
					);
				}
				if (active) throw new Error(GOAL_ALREADY_ACTIVE);
				if (paused) throw new Error(GOAL_RESUME_FIRST);
				this.#assertNotExiting(current);
				this.#assertCanSubmit(options);
				return await this.#withFirstTurnReserved(options, () => this.#startFromCommand(rest, scope));
			case "set":
				if (!rest) throw new Error("Usage: /goal set <objective>");
				if (paused) throw new Error(GOAL_RESUME_FIRST);
				this.#assertNotExiting(current);
				this.#assertCanSubmit(options);
				return await this.#withFirstTurnReserved(options, () =>
					active ? this.#replace(rest, scope) : this.#startFromCommand(rest, scope),
				);
			case "show":
				return { message: current ? formatGoalDetails(current) : "No goal set." };
			case "pause":
				if (!active) throw new Error("No active goal to pause.");
				await this.#pause(scope);
				return { message: "Goal paused." };
			case "resume":
				if (!paused) throw new Error("No paused goal to resume.");
				await this.#resume(scope);
				return { message: "Goal mode resumed." };
			case "drop":
				if (!current) throw new Error("No goal to drop.");
				await this.#drop(scope);
				return { message: "Goal dropped." };
			case "budget":
				return await this.#budget(current, rest, scope);
			default: {
				const unknown: never = sub;
				throw new Error(`Unknown goal subcommand: ${String(unknown)}`);
			}
		}
	}

	/**
	 * Prepare the `/guided-goal` interview: expose the goal tool so the agent can end it with
	 * `goal create`. Exit or reconcile removes the tool again when goal mode added it.
	 * @param initial the user's rough objective, possibly empty
	 * @param options `queued`: the host prompt can queue behind a running turn (it has a streamingBehavior)
	 * @returns the interview kickoff prompt for the host to submit
	 */
	async startGuided(initial: string, options?: { queued?: boolean }): Promise<string> {
		const scope = this.#openScope();
		await this.settled();
		this.#assertInScope(scope);
		this.#assertCanEnter();
		const current = this.#session.getGoalModeState();
		if (current?.enabled) throw new Error(GOAL_ALREADY_ACTIVE);
		if (current?.goal.status === "paused") throw new Error(GOAL_RESUME_FIRST);
		this.#assertNotExiting(current);
		this.#assertCanSubmit(options);

		// A mode switch: the kickoff request must declare the tool even while the prompt cache is warm.
		const enabledTools = this.#session.getEnabledToolNames();
		if (!enabledTools.includes("goal")) {
			this.#goalToolAddedByMode = true;
			await this.#session.setActiveToolsByName([...enabledTools, "goal"], { modeSwitch: true });
			// The kickoff prompt of a superseded command is dropped: no interview will use the tool.
			if (this.#transcriptChanged(scope) || this.#aborted(scope)) {
				await this.#takeBackGoalTool(true);
				this.#assertInScope(scope);
			}
		}
		return renderGuidedGoalInterview(initial);
	}

	/**
	 * Record where a goal command starts, before its first await.
	 * @returns the scope to check after each await
	 */
	#openScope(): GoalCommandScope {
		return { transcript: this.#session.sessionManager.getSessionId(), abortGeneration: this.#hostAbortGeneration };
	}

	/**
	 * @param scope where the command started
	 * @returns whether a session change (`branch`, `switch_session`) moved to another transcript since then
	 */
	#transcriptChanged(scope: GoalCommandScope): boolean {
		return this.#session.sessionManager.getSessionId() !== scope.transcript;
	}

	/**
	 * @param scope where the command started
	 * @returns whether the host aborted since then
	 */
	#aborted(scope: GoalCommandScope): boolean {
		return this.#hostAbortGeneration !== scope.abortGeneration;
	}

	/**
	 * Throw when the transcript the command started in is no longer open; runtime writes are bound by it.
	 * @param scope where the command started
	 */
	#assertSameTranscript(scope: GoalCommandScope): void {
		if (this.#transcriptChanged(scope)) throw new Error(SESSION_CHANGED);
	}

	/**
	 * Throw when a session change or host abort superseded the command.
	 * @param scope where the command started
	 */
	#assertInScope(scope: GoalCommandScope): void {
		this.#assertSameTranscript(scope);
		if (this.#aborted(scope)) throw new Error("The goal command was aborted.");
	}

	/**
	 * Refuse to start a goal or interview while the previous goal is still exiting: its completion is
	 * journaled and its mode-owned tool removed at the end of the running turn, which would overwrite
	 * a new goal or take the tool from the interview.
	 * @param current the session's goal state
	 */
	#assertNotExiting(current: GoalModeState | undefined): void {
		if (current?.mode === "exiting") {
			throw new Error("The previous goal is still finishing. Try again when the current turn ends.");
		}
	}

	/**
	 * Refuse, before any goal change, a command whose prompt the session would reject: a busy
	 * session refuses a prompt that has no streamingBehavior to queue it behind the running turn.
	 * @param options `queued`: the host prompt carries a streamingBehavior
	 */
	#assertCanSubmit(options: { queued?: boolean } | undefined): void {
		if (this.#session.isStreaming && !options?.queued) {
			throw new Error("The agent is busy. Send the command with a streamingBehavior, or wait for the turn to end.");
		}
	}

	/**
	 * Run `start` with goal continuation held back, so a turn that ends while the goal is set up
	 * cannot schedule a continuation ahead of the first turn the host is about to submit.
	 * The release only lifts the hold: the admitted first turn's own end schedules the next continuation,
	 * and a first turn that failed must not start the goal on its own.
	 * @param options `onFirstTurnReserved` hands the release to the host; without it the hold ends with `start`
	 * @param start sets up the goal and returns its first turn's prompt
	 * @returns what `start` returns
	 */
	async #withFirstTurnReserved(
		options: { onFirstTurnReserved?: (release: () => void) => void } | undefined,
		start: () => Promise<GoalCommandResult>,
	): Promise<GoalCommandResult> {
		const transcript = this.#session.sessionManager.getSessionId();
		this.#firstTurnReservations.push(transcript);
		let held = true;
		const release = () => {
			if (!held) return;
			held = false;
			this.#firstTurnReservations.splice(this.#firstTurnReservations.indexOf(transcript), 1);
		};
		if (!options?.onFirstTurnReserved) {
			try {
				return await start();
			} finally {
				release();
			}
		}
		options.onFirstTurnReserved(release);
		return await start();
	}

	/** Create a goal whose first turn the host submits; no continuation is scheduled ahead of it. */
	async #startFromCommand(objective: string, scope: GoalCommandScope): Promise<GoalCommandResult> {
		await this.#enter(() => this.#session.goalRuntime.createGoal({ objective }), {
			scope,
			scheduleContinuation: false,
		});
		return { prompt: objective };
	}

	/** Replace the active goal; a running turn learns the new objective by steer. */
	async #replace(objective: string, scope: GoalCommandScope): Promise<GoalCommandResult> {
		// The new goal's first turn is the returned prompt: a continuation still waiting from the old goal's turn is void.
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
		// The runtime installs the new goal state itself.
		await this.#session.goalRuntime.replaceGoal({
			objective,
			assertCurrent: () => this.#assertSameTranscript(scope),
		});
		// The objective belongs to the transcript it replaced the goal in.
		this.#assertSameTranscript(scope);
		// A host abort paused the goal and stopped continuation: leave both as the abort left them.
		if (this.#aborted(scope)) return { prompt: objective };
		this.#resetContinuation();
		if (this.#session.isStreaming) await this.#session.sendGoalModeContext({ deliverAs: "steer" });
		return { prompt: objective };
	}

	/** Change the active goal's token budget; a raised budget may reactivate a budget-limited goal. */
	async #budget(current: GoalModeState | undefined, raw: string, scope: GoalCommandScope): Promise<GoalCommandResult> {
		if (!current?.enabled) {
			throw new Error(
				current?.goal.status === "paused" ? "Resume the goal before adjusting the budget." : "No active goal.",
			);
		}
		if (current.goal.status === "complete") throw new Error("Goal is already complete.");
		if (!raw) throw new Error("Usage: /goal budget <N|off>");
		const budget = parseGoalBudget(raw);
		if (typeof budget === "object") throw new Error(budget.error);
		await this.#session.goalRuntime.onBudgetMutated(budget, {
			assertCurrent: () => this.#assertSameTranscript(scope),
		});
		// A host abort stopped continuation (only host action re-arms it); a session change left the transcript.
		if (!this.#transcriptChanged(scope) && !this.#aborted(scope)) {
			this.#resetContinuation();
			this.#scheduleContinuation();
		}
		return { message: budget === undefined ? "Goal budget cleared." : `Goal budget set to ${budget}.` };
	}

	/**
	 * Pause the goal and give back the goal tool if goal mode added it.
	 * @param scope where the calling command started (defaults to now)
	 * @returns nothing
	 */
	async #pause(scope = this.#openScope()): Promise<void> {
		await this.#session.goalRuntime.pauseGoal({ assertCurrent: () => this.#assertSameTranscript(scope) });
		// Queued like drop and completion, so a session change waits for it; a branch that already landed owns its
		// own goal tool and continuation.
		this.#queueExit(async () => {
			if (!this.#transcriptChanged(scope)) await this.#exit();
		});
		await this.#exitTask;
	}

	/**
	 * Drop the goal; the runtime's `goal_updated(dropped)` queues the exit, awaited here. A session change waits
	 * for that exit before it switches, so the exit never lands in the next transcript.
	 * @param scope where the calling command started (defaults to now)
	 * @returns nothing
	 */
	async #drop(scope = this.#openScope()): Promise<void> {
		await this.#session.goalRuntime.dropGoal({ assertCurrent: () => this.#assertSameTranscript(scope) });
		await this.#exitTask;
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

	async #create(command: RpcGoalCommand): Promise<RpcGoalResult> {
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
		await this.#enter(() => this.#session.goalRuntime.createGoal({ objective, tokenBudget }));
		return this.#state;
	}

	async #resume(scope = this.#openScope()): Promise<RpcGoalResult> {
		this.#assertCanEnter();
		const current = this.#session.getGoalModeState();
		if (current?.enabled) return this.#state;
		if (current?.goal.status !== "paused") throw new Error("No paused goal to resume.");
		await this.#enter(
			() => this.#session.goalRuntime.resumeGoal({ assertCurrent: () => this.#assertSameTranscript(scope) }),
			{ scope },
		);
		return this.#state;
	}

	/**
	 * Start or resume a goal and enable its tool.
	 * @param start the runtime operation that installs the goal state
	 * @param options `scope`: where the calling command started (defaults to now);
	 *   `scheduleContinuation: false` leaves the first turn to the host
	 */
	async #enter(
		start: () => Promise<unknown>,
		options?: { scope?: GoalCommandScope; scheduleContinuation?: boolean },
	): Promise<void> {
		const scope = options?.scope ?? this.#openScope();
		// Only a `goal` the controller added belongs to goal mode. A `goal` the host
		// enabled beforehand stays enabled when the goal ends.
		const enabledTools = this.#session.getEnabledToolNames();
		// The runtime installs the goal state itself; later updates (usage, completion) must not be overwritten.
		await start();
		// A session change during the runtime's await reconciled the new transcript: its goal and tools are not ours.
		this.#assertSameTranscript(scope);
		const addsTool = !enabledTools.includes("goal");
		// A `/guided-goal` interview may already have added the tool: it stays goal mode's to remove.
		this.#goalToolAddedByMode ||= addsTool;
		await this.#session.setActiveToolsByName([...new Set([...enabledTools, "goal"])], { modeSwitch: addsTool });
		if (this.#transcriptChanged(scope)) {
			await this.#takeBackGoalTool(addsTool);
			throw new Error(SESSION_CHANGED);
		}
		// A concurrent drop ended the goal while the tool was pending; its exit could not remove a tool not yet on.
		if (!this.#session.getGoalModeState()?.goal) {
			await this.#takeBackGoalTool(addsTool);
			throw new Error("The goal was dropped while it was being set up.");
		}
		// A host abort during setup paused the goal and stopped continuation: leave both as the abort left them.
		if (this.#aborted(scope)) return;
		this.#resetContinuation();
		if (this.#session.isStreaming) {
			await this.#session.sendGoalModeContext({ deliverAs: "steer" });
			return;
		}
		if (options?.scheduleContinuation !== false) this.#scheduleContinuation();
	}

	/**
	 * After a session change or abort superseded a setup that enabled the tool: remove the tool that setup added,
	 * unless the open transcript's goal uses it (then the tool and its ownership stay as reconcile left them).
	 * @param added whether this setup turned the tool on
	 */
	async #takeBackGoalTool(added: boolean): Promise<void> {
		if (!added || this.#session.getGoalModeState()?.goal) return;
		this.#goalToolAddedByMode = false;
		const liveTools = this.#session.getEnabledToolNames();
		if (liveTools.includes("goal")) {
			await this.#session.setActiveToolsByName(liveTools.filter(name => name !== "goal"));
		}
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

	#resetContinuation(): void {
		this.#pendingContinuationTurns = 0;
		this.#previousContinuationActivity = undefined;
		this.#suppressContinuation = false;
		this.#hostStopped = false;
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
		await this.#session.setActiveToolsByName([...new Set([...enabledTools, "goal"])], {
			modeSwitch: this.#goalToolAddedByMode,
		});
	}

	/**
	 * Feed session events. Must run before the RPC settle watcher observes the same
	 * event so a continuation is admitted before settlement is evaluated.
	 */
	observe(event: AgentSessionEvent): void {
		if (event.type === "message_start" && event.message.role === "user" && !event.message.synthetic) {
			// A host prompt re-arms continuation after a no-progress stop.
			this.#resetContinuation();
			return;
		}
		if (event.type === "goal_updated") {
			if (event.state?.goal.status === "dropped") {
				this.#queueExit(() => this.#exit());
			}
			return;
		}
		if (event.type === "message_end") {
			if (this.#pendingContinuationTurns > 0) {
				this.#continuationActivity += goalContinuationActivity([event.message]);
			}
			return;
		}
		if (event.type !== "agent_end") return;
		if (this.#pendingContinuationTurns > 0) {
			this.#pendingContinuationTurns--;
			const activity = this.#continuationActivity;
			this.#suppressContinuation = activity.length === 0 || activity === this.#previousContinuationActivity;
			this.#previousContinuationActivity = activity;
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
	 * The driver that blocked continuation (an active loop) let go: its last yield found continuation blocked, and
	 * no later yield would ask again.
	 */
	continuationUnblocked(): void {
		this.#scheduleContinuation();
	}

	/**
	 * Whether goal continuation is wanted at all, independent of whether the session
	 * is momentarily busy. Every gate is read from the live session.
	 */
	#continuationWanted(): boolean {
		const session = this.#session;
		if (!cfgGoalContinuationModes.get(session.settings).includes(RPC_GOAL_CONTINUATION_MODE)) return false;
		if (this.#hostStopped || this.#suppressContinuation || session.isDisposed) return false;
		// Another driver (an active loop) owns the next turn, as in the TUI.
		if (this.#continuationBlocked?.()) return false;
		// A goal's first turn is on its way through a host prompt; holds taken in another transcript do not apply.
		if (this.#firstTurnReservations.includes(session.sessionManager.getSessionId())) return false;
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
		if (this.#sessionChanges > 0) {
			// Held until the change ends; a same-session change resumes it.
			if (this.#continuationWanted()) this.#heldDuringChange = true;
			return;
		}
		if (this.#continuationScheduled || !this.#continuationWanted()) return;
		this.#continuationScheduled = true;
		const generation = this.#continuationGeneration;
		void (async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			await this.#session.waitForIdle();
			if (!this.#continuationScheduled || generation !== this.#continuationGeneration) {
				this.#onContinuationDropped?.();
				return;
			}
			this.#continuationScheduled = false;
			const session = this.#session;
			// An open run counts even while it is paused on background jobs or subagents and nothing streams: it still
			// ends with its own agent_end, which counts the turn off and schedules the next continuation.
			const idle =
				!session.isStreaming &&
				!session.isRunActive &&
				!session.hasAdmittedSubmission &&
				session.queuedMessageCount === 0 &&
				!session.isSessionTransitioning;
			const prompt = idle && this.#continuationWanted() ? session.goalRuntime.buildContinuationPrompt() : undefined;
			if (!prompt) {
				this.#onContinuationDropped?.();
				return;
			}
			this.#pendingContinuationTurns++;
			this.#continuationActivity = "";
			const unclaim = () => {
				this.#pendingContinuationTurns = Math.max(0, this.#pendingContinuationTurns - 1);
				// No run follows, so nothing else will end this activity stretch.
				this.#onContinuationDropped?.();
			};
			// promptCustomMessage counts the submission as admitted synchronously, so every
			// settle report sees it from here on. A continuation that is refused or bails
			// before its run starts must neither stay counted nor withhold settlement.
			session.promptCustomMessage({ customType: "goal-continuation", content: prompt, display: false }).then(
				dispatched => {
					if (!dispatched) unclaim();
				},
				error => {
					unclaim();
					reportControllerError(error);
				},
			);
		})().catch(error => {
			this.#continuationScheduled = false;
			this.#onContinuationDropped?.();
			reportControllerError(error);
		});
	}
}

function reportControllerError(error: unknown): void {
	logger.warn("RPC goal controller failed", { error: error instanceof Error ? error.message : String(error) });
}
