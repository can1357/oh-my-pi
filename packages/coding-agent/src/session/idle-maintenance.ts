/**
 * Idle maintenance owned by one session: the idle recap and idle compaction that run once the
 * session has been quiet for a while and its owner does not hold them back.
 *
 * A stretch of activity ends at the run's `agent_end` (published once per run, after every wake
 * source is gone). Recap and idle compaction are armed once that run has unwound and nothing is
 * admitted, queued or scheduled. New activity, compaction, a session transition or disposal
 * invalidates everything captured before it: timers, the settling check and an in-flight recap, so
 * a late reply can never be announced.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isPromptCachePersistent } from "@oh-my-pi/pi-catalog/compat/prompt-cache-persistent";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { combine } from "../config/registry";
import { cfgRecap } from "../modes/settings";
import idleRecapPrompt from "../prompts/system/recap-user.md" with { type: "text" };
import { nextActionableTask } from "../tools/todo";
import { previewLine, TRUNCATE_LENGTHS } from "../utils/render-utils";
import type { AgentSession } from "./agent-session";
import type { AgentSessionEvent } from "./agent-session-events";
import { getCacheWarmingDelayMs } from "./cache-warmer";
import {
	cfgCompactionIdleEnabled,
	cfgCompactionIdleThresholdTokens,
	cfgCompactionIdleTimeoutSeconds,
} from "./context-settings";
import type { SessionManager } from "./session-manager";
import { isSessionSettled, type SessionSettleState } from "./session-settle";

/** Probes the owner of the session supplies. Both are re-read whenever work could start. */
export interface IdleMaintenanceOptions {
	/** True while the owner does not want autonomous work (a draft being composed, the view left, startup unfinished). */
	isBlocked?: () => boolean;
	/** True while the owner has decided to start a turn it has not yet admitted (for example a scheduled goal continuation). */
	scheduledTurn?: () => boolean;
	/** Receives each nonblank recap reply, after it has been journaled to the history database. */
	onRecap?: (recap: string) => void;
}

/** The session surface idle maintenance reads and drives. */
export type IdleMaintenanceSession = SessionSettleState &
	Pick<
		AgentSession,
		| "settings"
		| "sessionManager"
		| "isCompacting"
		| "isSessionTransitioning"
		| "model"
		| "messages"
		| "subscribe"
		| "waitForRunEnd"
		| "waitForAdmittedSubmissions"
		| "getContextUsage"
		| "getGoalModeState"
		| "getTodoPhases"
		| "runIdleCompaction"
		| "promptCacheEntry"
		| "runEphemeralTurn"
	>;

const RECAP_MIN_SECONDS = 1;
const RECAP_MAX_SECONDS = 3600;
const COMPACTION_MIN_SECONDS = 60;
const COMPACTION_MAX_SECONDS = 3600;
/**
 * Idle compaction fires this long before the warmer's own refresh point, so the
 * compaction request (not a one-token warm replay) reads the still-warm prefix.
 */
const COMPACTION_CACHE_LEAD_MS = 5_000;

/** Only the idle-compaction inputs: unrelated `compaction.*` changes must not restart a deadline. */
const cfgIdleCompaction = combine({
	enabled: cfgCompactionIdleEnabled,
	thresholdTokens: cfgCompactionIdleThresholdTokens,
	timeoutSeconds: cfgCompactionIdleTimeoutSeconds,
});

/** Work the current stretch of activity still owes; each flag drops once its work has been done. */
interface PendingStretch {
	recap: boolean;
	compaction: boolean;
}

export class IdleMaintenance {
	readonly #session: IdleMaintenanceSession;
	readonly #options: IdleMaintenanceOptions;
	readonly #stops: Array<() => void>;
	#pending: PendingStretch | undefined;
	/** Bumped to supersede the settling check that will arm this stretch. */
	#check = 0;
	/** The recap request in flight; aborted when it is no longer wanted. */
	#recapRun: AbortController | undefined;
	#recapTimer: NodeJS.Timeout | undefined;
	#compactionTimer: NodeJS.Timeout | undefined;
	#disposed = false;

	constructor(session: IdleMaintenanceSession, options: IdleMaintenanceOptions) {
		this.#session = session;
		this.#options = options;
		this.#stops = [
			session.subscribe(event => this.#observe(event)),
			cfgRecap.listen(session.settings, () => this.refresh()),
			cfgIdleCompaction.listen(session.settings, () => this.refresh()),
		];
	}

	/**
	 * The owner's inputs may have changed (a setting, the blocker, a scheduled turn that went away): drop
	 * work that is no longer wanted and re-arm whatever the current stretch still owes, with a fresh delay.
	 */
	refresh(): void {
		if (this.#disposed || !this.#pending) return;
		if (this.#recapRun && !this.#recapWanted()) this.#cancelRecap();
		this.#schedule();
	}

	/**
	 * Supersede the current stretch: nothing captured before this call may arm, record or announce
	 * afterwards. Called on new activity, maintenance, at the start of every session transition and on disposal.
	 */
	invalidate(): void {
		this.#pending = undefined;
		this.#clearTimers();
		this.#check++;
		this.#cancelRecap();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.invalidate();
		for (const stop of this.#stops.splice(0)) stop();
	}

	#observe(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
			case "auto_compaction_start":
				this.invalidate();
				this.#clearPublishedRecap();
				break;
			case "auto_compaction_end":
				this.invalidate();
				break;
			case "agent_end":
				this.invalidate();
				// Nothing was generated to recap: the stretch owes no recap, however its blockers change later.
				this.#pending = { recap: priorMessageWasGenerated(event.messages), compaction: true };
				this.#schedule();
				break;
		}
	}

	/**
	 * Newest message entry of `manager`. Its id detects work that lands while a recap
	 * generates; a `completion-recap` entry is written only when it is an assistant reply.
	 */
	#recapAnchor(manager: SessionManager): { sessionId: string; turnId: string; assistant: boolean } | undefined {
		const turn = manager.getBranchView().findLast(entry => entry.type === "message");
		return turn?.type === "message"
			? { sessionId: manager.getSessionId(), turnId: turn.id, assistant: turn.message.role === "assistant" }
			: undefined;
	}

	/** Mark this session's published recap as cleared when new work or compaction starts. */
	#clearPublishedRecap(): void {
		const manager = this.#session.sessionManager;
		const entry = manager
			.getBranchView()
			.findLast(entry => entry.type === "custom" && entry.customType === "completion-recap");
		if (entry?.type !== "custom") return;
		const data = entry.data as { sessionId?: unknown; turnId?: unknown; state?: unknown } | undefined;
		if (!data || data.state !== "available") return;
		if (typeof data.sessionId !== "string" || typeof data.turnId !== "string") return;
		manager.appendCustomEntry("completion-recap", {
			version: 1,
			sessionId: data.sessionId,
			turnId: data.turnId,
			state: "cleared",
		});
	}

	#clearTimers(): void {
		clearTimeout(this.#recapTimer);
		clearTimeout(this.#compactionTimer);
		this.#recapTimer = undefined;
		this.#compactionTimer = undefined;
	}

	#cancelRecap(): void {
		this.#recapRun?.abort();
		this.#recapRun = undefined;
	}

	/** Compaction or a session transition is under way, or the owner does not want autonomous work. */
	#isBlocked(): boolean {
		const session = this.#session;
		return this.#options.isBlocked?.() === true || session.isCompacting || session.isSessionTransitioning;
	}

	/** No run is open, live, admitted, queued or scheduled. */
	#isSettled(): boolean {
		return isSessionSettled(this.#session, this.#options.scheduledTurn);
	}

	#recapWanted(): boolean {
		return cfgRecap.get(this.#session.settings).enabled && !this.#isBlocked() && this.#isSettled();
	}

	#contextTokens(): number {
		return this.#session.getContextUsage()?.tokens ?? 0;
	}

	/**
	 * Restart the settling check for the current stretch, replacing any earlier one and the armed timers.
	 * The check is launched off the caller's stack: the run's `agent_end` is published while its own
	 * prompt is still admitted, so it must wait for the authoritative barriers before judging the session.
	 */
	#schedule(): void {
		this.#clearTimers();
		const check = ++this.#check;
		if (this.#disposed || !this.#pending) return;
		void this.#armWhenQuiet(() => this.#check === check).catch(error =>
			logger.warn("Idle maintenance check failed", { error: String(error) }),
		);
	}

	async #armWhenQuiet(isCurrent: () => boolean): Promise<void> {
		const session = this.#session;
		for (;;) {
			await session.waitForRunEnd();
			if (!isCurrent()) return;
			if (!session.hasAdmittedSubmission) break;
			await session.waitForAdmittedSubmissions();
			if (!isCurrent()) return;
		}
		if (this.#isBlocked() || !this.#isSettled()) return;
		this.#armRecap();
		this.#armCompaction();
	}

	/** Start the recap delay, if this quiet stretch still owes a recap. */
	#armRecap(): void {
		if (!this.#pending?.recap || this.#recapRun) return;
		const recap = cfgRecap.get(this.#session.settings);
		if (!recap.enabled) return;
		const seconds = Math.max(RECAP_MIN_SECONDS, Math.min(RECAP_MAX_SECONDS, recap.idleSeconds));
		this.#recapTimer = setTimeout(() => this.#onRecapDue(), seconds * 1000);
		this.#recapTimer.unref?.();
	}

	/** Start the idle compaction delay, if this settled stretch still owes it and the context is over the threshold. */
	#armCompaction(): void {
		if (!this.#pending?.compaction) return;
		const idle = cfgIdleCompaction.get(this.#session.settings);
		if (
			idle.enabled &&
			idle.thresholdTokens > 0 &&
			!this.#promptCachePersistent() &&
			this.#contextTokens() >= idle.thresholdTokens
		) {
			this.#compactionTimer = setTimeout(
				() => this.#onCompactionDue(),
				this.#compactionDelayMs(idle.timeoutSeconds),
			);
			this.#compactionTimer.unref?.();
		}
	}

	/**
	 * Compact just before a 1h (long-tier) prompt cache entry expires, while the summary request can still read the
	 * cached prefix; a stretch that settles past that point but before expiry compacts right away. A 5-minute entry
	 * lapses too soon after a turn for compaction to be worth starting on its schedule, so it, an unknown lifetime, and
	 * an expired entry all fall back to the configured delay.
	 * Deliberate cost: the delay counts from the quiet stretch while the entry's TTL counts from the request send
	 * (`touchedAt`), so with the default 300s delay a short-tier idle summary always runs after the 5-minute entry
	 * expired and pays a cold full-prefix read. That is the price of never compacting after a short break; do not
	 * re-time short entries to dodge it.
	 */
	#compactionDelayMs(timeoutSeconds: number): number {
		const entry = this.#session.promptCacheEntry;
		const now = Date.now();
		if (entry?.tier === "long" && entry.touchedAt + entry.ttlMs > now) {
			const refreshDelayMs = getCacheWarmingDelayMs(entry.ttlMs);
			if (refreshDelayMs !== undefined) {
				return Math.max(0, entry.touchedAt + refreshDelayMs - COMPACTION_CACHE_LEAD_MS - now);
			}
		}
		return Math.max(COMPACTION_MIN_SECONDS, Math.min(COMPACTION_MAX_SECONDS, timeoutSeconds)) * 1000;
	}

	#onCompactionDue(): void {
		this.#compactionTimer = undefined;
		const pending = this.#pending;
		if (!pending?.compaction) return;
		// Blocked work stays owed: the owner's refresh re-arms it. Busy means the stretch is not over after all.
		if (this.#isBlocked()) return;
		if (!this.#isSettled()) {
			this.#schedule();
			return;
		}
		// Pruning may have run since arming and dropped usage back below the threshold.
		const idle = cfgIdleCompaction.get(this.#session.settings);
		if (
			!idle.enabled ||
			idle.thresholdTokens <= 0 ||
			this.#promptCachePersistent() ||
			this.#contextTokens() < idle.thresholdTokens
		) {
			return;
		}
		this.#complete(pending, "compaction");
		this.#session.runIdleCompaction().catch(error => logger.warn("Idle compaction failed", { error: String(error) }));
	}

	/**
	 * A never-expiring prompt cache (logged-in Codex) stays warm across any idle
	 * gap, so idle compaction would only discard it and force a cold prefix on
	 * the next turn. Threshold compaction still runs.
	 */
	#promptCachePersistent(): boolean {
		const model = this.#session.model;
		return model !== undefined && isPromptCachePersistent(model);
	}

	#onRecapDue(): void {
		this.#recapTimer = undefined;
		if (!this.#pending?.recap || this.#recapRun) return;
		if (this.#isBlocked()) return;
		if (!this.#isSettled()) {
			this.#schedule();
			return;
		}
		void this.#runRecap();
	}

	/**
	 * Generate the recap with an ephemeral side-channel turn over the current conversation, journal it to
	 * history.db (`session_recaps`), record it in this session as a turn-bound `completion-recap` custom entry
	 * (never model context) that the next run clears, then hand it to the owner's `onRecap`. Live goal/title
	 * and the active todo task anchor the request because the snapshot only carries conversation history. Quiet,
	 * unblocked state, and the session's newest-message anchor are re-read when the reply lands, so a reply for
	 * a stretch or turn that has since moved is never announced or persisted.
	 */
	async #runRecap(): Promise<void> {
		const pending = this.#pending;
		const session = this.#session;
		if (!pending) return;
		const run = new AbortController();
		this.#recapRun = run;
		try {
			if (!session.model || !priorMessageWasGenerated(session.messages)) {
				this.#complete(pending, "recap");
				return;
			}
			const manager = session.sessionManager;
			const anchor = this.#recapAnchor(manager);
			const promptText = prompt.render(idleRecapPrompt, {
				goal: this.#goalText() ?? "",
				task: nextActionableTask(session.getTodoPhases())?.content ?? "",
			});
			const { replyText } = await session.runEphemeralTurn({ promptText, purpose: "recap", signal: run.signal });
			if (this.#recapRun !== run || run.signal.aborted) return;
			if (this.#isBlocked()) return;
			if (!this.#isSettled()) {
				this.#recapRun = undefined;
				this.#schedule();
				return;
			}
			const currentAnchor = this.#recapAnchor(manager);
			if (anchor?.sessionId !== currentAnchor?.sessionId || anchor?.turnId !== currentAnchor?.turnId) {
				this.#complete(pending, "recap");
				return;
			}
			this.#complete(pending, "recap");
			const recap = previewLine(replyText, TRUNCATE_LENGTHS.RECAP);
			if (!recap) return;
			manager.recordRecap(replyText);
			if (anchor?.assistant) {
				manager.appendCustomEntry("completion-recap", {
					version: 1,
					sessionId: anchor.sessionId,
					turnId: anchor.turnId,
					state: "available",
					text: recap,
				});
			}
			this.#options.onRecap?.(replyText);
		} catch (error) {
			if (run.signal.aborted) return;
			this.#complete(pending, "recap");
			logger.debug("Idle recap turn failed", { error: String(error) });
		} finally {
			if (this.#recapRun === run) this.#recapRun = undefined;
		}
	}

	/** One kind of work is done. A stretch that owes nothing more is dropped, so later refreshes cost nothing. */
	#complete(pending: PendingStretch, work: keyof PendingStretch): void {
		pending[work] = false;
		if (pending.recap || pending.compaction || this.#pending !== pending) return;
		this.#pending = undefined;
		this.#check++;
	}

	#goalText(): string | undefined {
		const goal = this.#session.getGoalModeState()?.goal.objective.trim();
		if (goal) return goal;
		return this.#session.sessionManager.getSessionName()?.trim() || undefined;
	}
}

/**
 * Prior message is the last message of `messages`.
 * Generated means that message is an assistant message whose content has
 * non-empty text, non-empty thinking, or a tool call. stopReason is not a
 * veto: an aborted or errored turn that already produced that output still
 * recaps. An empty `messages` array is not generated, and this does not
 * fall back to an older session tail.
 */
function priorMessageWasGenerated(messages: readonly AgentMessage[]): boolean {
	const last = messages.at(-1);
	if (last?.role !== "assistant") return false;
	return last.content.some(block => {
		if (block.type === "text") return block.text.length > 0;
		if (block.type === "thinking") return block.thinking.length > 0;
		return block.type === "toolCall";
	});
}
