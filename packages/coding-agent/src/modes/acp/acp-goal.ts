/**
 * Goal mode for ACP hosts (`--mode acp`).
 *
 * Uses the shared `GoalRuntime` for durable lifecycle/accounting/persistence and
 * the same `/goal` argument helpers and `GoalCommandResult` contract as RPC. ACP
 * drives continuation turns itself from its open `session/prompt` handler (rather
 * than scheduling autonomous idle turns) so steering and cancellation keep
 * addressing the client's prompt turn.
 */
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { renderGuidedGoalInterview } from "../../goals/guided-interview";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "../../goals/settings";
import { type GoalModeState, goalContinuationActivity, goalFromModeData } from "../../goals/state";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import { watchRunEnd } from "../../session/session-settle";
import {
	formatGoalDetails,
	GOAL_ALREADY_ACTIVE,
	GOAL_RESUME_FIRST,
	parseGoalBudget,
	parseGoalSubcommand,
} from "../../slash-commands/helpers/goal";
import type { GoalCommandResult } from "../../slash-commands/types";
import type { Goal, GoalStatus } from "../../tools/details/goal";

/** `goal.continuationModes` value that enables automatic continuation for ACP hosts. */
export const ACP_GOAL_CONTINUATION_MODE = "acp";

/**
 * Goal snapshot sent to ACP clients under `session_info_update._meta["omp/goal"]`.
 * Wire `null` means no goal is set (never started, dropped or completed, or the
 * session changed to a transcript without one).
 */
export interface AcpGoalSnapshot {
	id: string;
	objective: string;
	/** Lifecycle status; a dropped goal is reported as `null`, never as a snapshot. */
	status: Exclude<GoalStatus, "dropped">;
	/** Total token cap, or `null` when the goal has no budget. */
	tokenBudget: number | null;
	tokensUsed: number;
	timeUsedSeconds: number;
}

export type AcpGoalUpdate = AcpGoalSnapshot | null;

export function goalSnapshot(goal: Goal | null): AcpGoalUpdate {
	if (!goal || goal.status === "dropped") return null;
	return {
		id: goal.id,
		objective: goal.objective,
		status: goal.status,
		tokenBudget: goal.tokenBudget ?? null,
		tokensUsed: goal.tokensUsed,
		timeUsedSeconds: goal.timeUsedSeconds,
	};
}

type AcpGoalSession = Pick<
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

/** Where a goal command started: a session change or host abort since then supersedes it. */
interface GoalCommandScope {
	transcript: string;
	abortGeneration: number;
}

const SESSION_CHANGED = "The session changed while the goal was being updated.";

export class AcpGoalController {
	readonly #session: AcpGoalSession;
	/** Whether goal mode added `goal` to the live roster; exit strips only that tool. */
	#goalToolAddedByMode = false;
	/** Continuation turns dispatched by this host whose `agent_end` has not arrived. */
	#pendingContinuationTurns = 0;
	#previousContinuationActivity: string | undefined;
	/** A continuation turn made no new progress; wait for the host before continuing. */
	#suppressContinuation = false;
	/**
	 * Set by a host abort; only host action (a goal start/resume, or a non-continuation
	 * prompt) re-arms continuation, so an aborted turn's own end cannot restart it.
	 */
	#hostStopped = false;
	/** Counts host aborts, so a goal command awaiting across one does not write past it. */
	#hostAbortGeneration = 0;
	/** A steer or host prompt arrived while a continuation turn was still open. */
	#pendingContinuationRearmed = false;
	readonly #turnEndWaiters = new Set<() => void>();
	/** Tool-set restoration queued on pause/drop/completion; commands wait for it. */
	#exitTask: Promise<void> = Promise.resolve();
	/** Session changes in progress; continuations are held until they end. */
	#sessionChanges = 0;
	#sessionBeforeChange: string | undefined;
	#reconcileTask: Promise<void> = Promise.resolve();
	#reconcilesPending = 0;
	#changeOverlappedReconcile = false;

	constructor(session: AcpGoalSession) {
		this.#session = session;
	}

	/** Whether an active goal should run another continuation turn once the session is idle. */
	get continuationWanted(): boolean {
		const session = this.#session;
		if (!cfgGoalContinuationModes.get(session.settings).includes(ACP_GOAL_CONTINUATION_MODE)) return false;
		if (this.#hostStopped || this.#suppressContinuation || session.isDisposed) return false;
		if (this.#sessionChanges > 0 || session.getPlanModeState()?.enabled) return false;
		const state = session.getGoalModeState();
		return state?.enabled === true && state.mode === "active" && state.goal.status === "active";
	}

	/** Stop continuation before a host interrupt (`session/cancel` or implicit cancel) aborts the run. */
	stopForHostAbort(): void {
		this.#hostAbortGeneration++;
		this.#hostStopped = true;
		this.#suppressContinuation = true;
		this.#pendingContinuationTurns = 0;
		this.#pendingContinuationRearmed = false;
		this.#wakeTurnEndWaiters();
	}

	/**
	 * Run `/goal` text from the ACP prompt. Create/replace return the first turn's
	 * objective as the residual prompt (the host submits it and then drives
	 * continuations); status and control commands return a status line.
	 */
	async runCommand(args: string): Promise<GoalCommandResult> {
		const scope = this.#openScope();
		await this.settled();
		this.#assertInScope(scope);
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
				this.#assertCanEnter();
				await this.#enter(() => this.#session.goalRuntime.createGoal({ objective: rest }), scope);
				return { prompt: rest };
			case "set":
				if (!rest) throw new Error("Usage: /goal set <objective>");
				if (paused) throw new Error(GOAL_RESUME_FIRST);
				this.#assertNotExiting(current);
				this.#assertCanEnter();
				if (!active) {
					await this.#enter(() => this.#session.goalRuntime.createGoal({ objective: rest }), scope);
				} else {
					await this.#enter(
						() =>
							this.#session.goalRuntime.replaceGoal({
								objective: rest,
								assertCurrent: () => this.#assertSameTranscript(scope),
							}),
						scope,
					);
				}
				if (this.#aborted(scope) || this.#transcriptChanged(scope)) return { prompt: rest };
				this.#rearmContinuation();
				if (this.#session.isStreaming) await this.#session.sendGoalModeContext({ deliverAs: "steer" });
				return { prompt: rest };
			case "show":
				return { message: current ? formatGoalDetails(current) : "No goal set." };
			case "pause":
				if (!active) throw new Error("No active goal to pause.");
				await this.#session.goalRuntime.pauseGoal({ assertCurrent: () => this.#assertSameTranscript(scope) });
				this.#queueExit(async () => {
					if (!this.#transcriptChanged(scope)) await this.#exit();
				});
				await this.#exitTask;
				return { message: "Goal paused." };
			case "resume":
				if (!paused) throw new Error("No paused goal to resume.");
				this.#assertCanEnter();
				await this.#enter(
					() => this.#session.goalRuntime.resumeGoal({ assertCurrent: () => this.#assertSameTranscript(scope) }),
					scope,
				);
				return { message: "Goal mode resumed." };
			case "drop":
				if (!current) throw new Error("No goal to drop.");
				await this.#session.goalRuntime.dropGoal({ assertCurrent: () => this.#assertSameTranscript(scope) });
				await this.#exitTask;
				return { message: "Goal dropped." };
			case "budget": {
				if (!current?.enabled) {
					throw new Error(
						current?.goal.status === "paused"
							? "Resume the goal before adjusting the budget."
							: "No active goal.",
					);
				}
				if (current.goal.status === "complete") throw new Error("Goal is already complete.");
				if (!rest) throw new Error("Usage: /goal budget <N|off>");
				const budget = parseGoalBudget(rest);
				if (typeof budget === "object") throw new Error(budget.error);
				await this.#session.goalRuntime.onBudgetMutated(budget, {
					assertCurrent: () => this.#assertSameTranscript(scope),
				});
				if (!this.#transcriptChanged(scope) && !this.#aborted(scope)) this.#rearmContinuation();
				return { message: budget === undefined ? "Goal budget cleared." : `Goal budget set to ${budget}.` };
			}
			default: {
				const unknown: never = sub;
				throw new Error(`Unknown goal subcommand: ${String(unknown)}`);
			}
		}
	}

	/**
	 * Prepare a `/guided-goal` interview: expose the `goal` tool so the agent can
	 * finish the interview with `goal create`, and return the kickoff prompt. No
	 * goal exists during the interview itself, so its turn settles normally.
	 */
	async startGuided(initial: string): Promise<string> {
		const scope = this.#openScope();
		await this.settled();
		this.#assertInScope(scope);
		this.#assertCanEnter();
		const current = this.#session.getGoalModeState();
		if (current?.enabled) throw new Error(GOAL_ALREADY_ACTIVE);
		if (current?.goal.status === "paused") throw new Error(GOAL_RESUME_FIRST);
		this.#assertNotExiting(current);
		const enabledTools = this.#session.getEnabledToolNames();
		if (!enabledTools.includes("goal")) {
			this.#goalToolAddedByMode = true;
			await this.#session.setActiveToolsByName([...enabledTools, "goal"], { modeSwitch: true });
			if (this.#transcriptChanged(scope) || this.#aborted(scope)) {
				await this.#exit();
				this.#assertInScope(scope);
			}
		}
		return renderGuidedGoalInterview(initial);
	}

	/**
	 * Run one goal continuation turn under the caller's open client prompt and
	 * resolve after its `agent_end` (so accounting and no-progress tracking have
	 * run). Returns false when no continuation was dispatched; dispatch errors
	 * reject to the open `session/prompt` request.
	 */
	async runHostContinuation(): Promise<boolean> {
		await this.settled();
		const session = this.#session;
		if (!this.continuationWanted) return false;
		await session.waitForIdle();
		const idle =
			!session.isStreaming &&
			!session.isRunActive &&
			!session.hasAdmittedSubmission &&
			session.queuedMessageCount === 0 &&
			!session.isSessionTransitioning;
		const prompt = idle && this.continuationWanted ? session.goalRuntime.buildContinuationPrompt() : undefined;
		if (!prompt) return false;

		this.#pendingContinuationTurns++;
		const { promise, resolve } = Promise.withResolvers<void>();
		const wake = (): void => resolve();
		this.#turnEndWaiters.add(wake);
		let dispatched: boolean;
		try {
			dispatched = await session.promptCustomMessage(
				{ customType: "goal-continuation", content: prompt, display: false },
				{ clientOwned: true },
			);
		} catch (error) {
			this.#turnEndWaiters.delete(wake);
			if (this.#pendingContinuationTurns > 0) this.#pendingContinuationTurns--;
			if (this.#pendingContinuationTurns === 0) this.#wakeTurnEndWaiters();
			if (error instanceof AgentBusyError) return false;
			throw error;
		}
		if (!dispatched) {
			this.#turnEndWaiters.delete(wake);
			if (this.#pendingContinuationTurns > 0) this.#pendingContinuationTurns--;
			if (this.#pendingContinuationTurns === 0) this.#wakeTurnEndWaiters();
			return false;
		}
		if (this.#pendingContinuationTurns > 0) await promise;
		this.#turnEndWaiters.delete(wake);
		return true;
	}

	/** Feed session events from the ACP record's session subscription. */
	observe(event: AgentSessionEvent): void {
		if (event.type === "message_start" && event.message.role === "user" && !event.message.synthetic) {
			if (this.#pendingContinuationTurns > 0) {
				// A steer consumed inside a running continuation: keep the pending run
				// owned until its own agent_end, and let its end re-arm continuation.
				this.#pendingContinuationRearmed = true;
				this.#suppressContinuation = false;
				this.#previousContinuationActivity = undefined;
			} else {
				this.#rearmContinuation();
			}
			return;
		}
		if (event.type === "goal_updated") {
			if (event.state?.goal.status === "dropped") this.#queueExit(() => this.#exit());
			return;
		}
		if (event.type !== "agent_end") return;
		if (this.#pendingContinuationTurns > 0) {
			const rearmed = this.#pendingContinuationRearmed;
			this.#pendingContinuationTurns--;
			if (this.#pendingContinuationTurns === 0) {
				this.#pendingContinuationRearmed = false;
				this.#wakeTurnEndWaiters();
			}
			if (rearmed) {
				this.#suppressContinuation = false;
				this.#previousContinuationActivity = undefined;
			} else {
				const activity = goalContinuationActivity(event.messages);
				this.#suppressContinuation = activity.length === 0 || activity === this.#previousContinuationActivity;
				this.#previousContinuationActivity = activity;
			}
		} else if (!this.#hostStopped) {
			// A non-continuation turn re-arms after a no-progress stop; a host abort stays in force.
			this.#suppressContinuation = false;
			this.#previousContinuationActivity = undefined;
		}
		if (this.#session.getGoalModeState()?.mode === "exiting") {
			this.#journalCompletion();
			this.#queueExit(() => this.#exit());
		}
	}

	/** Run a session change bracketed so goal exits/reconcile cannot land in the wrong transcript. */
	async withSessionChange<T extends { cancelled: boolean }>(
		change: () => Promise<T>,
		options: { detachesRun: boolean; publish: () => void },
	): Promise<T> {
		await this.#beginSessionChange();
		const overlappedReconcile = this.#reconcilesPending > 0;
		using runEnd = watchRunEnd(this.#session);
		let result: T | undefined;
		try {
			result = await change();
			return result;
		} finally {
			const detachedRun =
				options.detachesRun &&
				(result !== undefined ? !result.cancelled : runEnd.ended || !this.#session.isStreaming);
			await this.#endSessionChange({ detachedRun, deferReconcile: overlappedReconcile });
			if (overlappedReconcile) {
				// A reconcile overlapping this change (started by its extension hook) must
				// finish before publishing, and must not deadlock the hook that started this change.
				void this.settled()
					.then(() => options.publish())
					.catch(reportControllerError);
			} else {
				await this.settled();
				options.publish();
			}
		}
	}

	/** Resolves once queued goal exits and reconciles have run. */
	async settled(): Promise<void> {
		for (let tail = this.#reconcileTask; ; tail = this.#reconcileTask) {
			await this.#exitTask;
			await tail;
			if (tail === this.#reconcileTask) return;
		}
	}

	async #beginSessionChange(): Promise<void> {
		if (this.#sessionChanges++ === 0) {
			this.#sessionBeforeChange = this.#session.sessionManager.getSessionId();
		}
		if (this.#reconcilesPending > 0) this.#changeOverlappedReconcile = true;
		await this.#exitTask;
	}

	async #endSessionChange(options: { detachedRun: boolean; deferReconcile: boolean }): Promise<void> {
		if (options.detachedRun) {
			this.#pendingContinuationTurns = 0;
			this.#pendingContinuationRearmed = false;
			this.#previousContinuationActivity = undefined;
			this.#wakeTurnEndWaiters();
		}
		if (--this.#sessionChanges > 0) return;
		const switched =
			this.#changeOverlappedReconcile || this.#session.sessionManager.getSessionId() !== this.#sessionBeforeChange;
		this.#changeOverlappedReconcile = false;
		this.#sessionBeforeChange = undefined;
		try {
			if (switched && !options.deferReconcile) await this.reconcile({ preserveActiveGoal: true });
			else if (switched) {
				// Overlapping reconcile in progress: queue behind it and let publish run after settle.
				const queued = this.#reconcileTask.then(() => this.#reconcileOnce({ preserveActiveGoal: true }));
				this.#reconcilesPending++;
				this.#reconcileTask = queued.catch(reportControllerError).finally(() => {
					this.#reconcilesPending--;
				});
			}
		} catch (error) {
			reportControllerError(error);
		}
	}

	/**
	 * Restore the open transcript's goal. Without `preserveActiveGoal` an active
	 * goal is paused (fresh attach after process start), matching TUI and RPC.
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
		this.#pendingContinuationTurns = 0;
		this.#pendingContinuationRearmed = false;
		await this.#exitTask;
		await this.#exit();
		if (this.#session.getGoalModeState()) this.#session.setGoalModeState(undefined);
		const context = this.#session.sessionManager.buildSessionContext();
		const runtime = this.#session.goalRuntime;
		if (context.mode !== "goal" && context.mode !== "goal_paused") {
			runtime?.clearAccounting();
			return;
		}
		const goal = cfgGoalEnabled.get(this.#session.settings) ? goalFromModeData(context.modeData) : undefined;
		if (!goal || this.#session.restrictToolNames) {
			runtime?.clearAccounting();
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

	async #enter(start: () => Promise<unknown>, scope: GoalCommandScope): Promise<void> {
		const enabledTools = this.#session.getEnabledToolNames();
		const addsTool = !enabledTools.includes("goal");
		await start();
		this.#assertSameTranscript(scope);
		this.#goalToolAddedByMode ||= addsTool;
		await this.#session.setActiveToolsByName([...new Set([...enabledTools, "goal"])], { modeSwitch: addsTool });
		if (this.#transcriptChanged(scope)) {
			if (addsTool && !this.#session.getGoalModeState()?.goal) {
				this.#goalToolAddedByMode = false;
				const liveTools = this.#session.getEnabledToolNames();
				if (liveTools.includes("goal"))
					await this.#session.setActiveToolsByName(liveTools.filter(n => n !== "goal"));
			}
			throw new Error(SESSION_CHANGED);
		}
		this.#rearmContinuation();
	}

	async #exit(): Promise<void> {
		const ownedGoalTool = this.#goalToolAddedByMode;
		this.#goalToolAddedByMode = false;
		if (ownedGoalTool) {
			const liveTools = this.#session.getEnabledToolNames();
			if (liveTools.includes("goal")) await this.#session.setActiveToolsByName(liveTools.filter(n => n !== "goal"));
		}
	}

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

	#queueExit(exit: () => Promise<void>): void {
		this.#exitTask = this.#exitTask.then(exit).catch(reportControllerError);
	}

	#rearmContinuation(): void {
		this.#previousContinuationActivity = undefined;
		this.#suppressContinuation = false;
		this.#hostStopped = false;
	}

	#wakeTurnEndWaiters(): void {
		if (this.#turnEndWaiters.size === 0) return;
		const waiters = [...this.#turnEndWaiters];
		this.#turnEndWaiters.clear();
		for (const resolve of waiters) resolve();
	}

	#openScope(): GoalCommandScope {
		return { transcript: this.#session.sessionManager.getSessionId(), abortGeneration: this.#hostAbortGeneration };
	}

	#transcriptChanged(scope: GoalCommandScope): boolean {
		return this.#session.sessionManager.getSessionId() !== scope.transcript;
	}

	#aborted(scope: GoalCommandScope): boolean {
		return this.#hostAbortGeneration !== scope.abortGeneration;
	}

	#assertSameTranscript(scope: GoalCommandScope): void {
		if (this.#transcriptChanged(scope)) throw new Error(SESSION_CHANGED);
	}

	#assertInScope(scope: GoalCommandScope): void {
		this.#assertSameTranscript(scope);
		if (this.#aborted(scope)) throw new Error("The goal command was aborted.");
	}

	#assertNotExiting(current: GoalModeState | undefined): void {
		if (current?.mode === "exiting") {
			throw new Error("The previous goal is still finishing. Try again when the current turn ends.");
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
}

function reportControllerError(error: unknown): void {
	logger.warn("ACP goal controller failed", { error: error instanceof Error ? error.message : String(error) });
}
