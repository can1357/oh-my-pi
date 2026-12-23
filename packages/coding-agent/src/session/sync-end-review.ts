/**
 * `advisor.syncEnd`: holds a possibly-final assistant reply at the session's
 * terminal boundary until its participating advisors review it, then either
 * reveals it or requests one standalone rewrite.
 *
 * Extracted from {@link SessionAdvisors} so the hot advisor coordinator keeps
 * thin boundary hooks while this module owns participant resolution, per-advisor
 * deadline/provisional-note tracking, settlement, and rewrite dispatch.
 */
import { logger, prompt } from "@oh-my-pi/pi-utils";
import {
	ADVISOR_SYNC_END_MODES,
	ADVISOR_SYNC_WAIT_CAP_MS,
	type AdvisorConfig,
	type AdvisorSyncEnd,
	isAdvisorSyncTimeoutMs,
} from "../advisor/advisor-config-types";
import type { AdvisorRuntime } from "../advisor/runtime";
import { cfgAdvisorSyncEnd, cfgAdvisorSyncTimeoutMs } from "../advisor/settings";
import type { Settings } from "../config/settings";
import {
	type AdvisorMessageDetails,
	type AdvisorNote,
	type AdvisorSeverity,
	compareAdvisorNotes,
	formatAdvisorBatchContent,
} from "../advisor/advise-tool";
import advisorReplyRevisionPrompt from "../prompts/advisor/reply-revision.md" with { type: "text" };
import type { SyncEndGate, SyncEndHeldReply } from "./sync-end-gate";

/** Minimal view of an active advisor needed by sync-end review coordination. */
export interface SyncEndAdvisor {
	readonly name: string;
	readonly runtime: Pick<AdvisorRuntime, "disposed" | "halted" | "quotaExhausted" | "supersede" | "waitForCatchup">;
	readonly syncEnd: AdvisorSyncEnd | undefined;
	readonly syncTimeoutMs: number | undefined;
}

/** Session-advisor state borrowed by {@link SyncEndReviewCoordinator}. */
export interface SyncEndReviewHost<TAdvisor extends SyncEndAdvisor> {
	readonly settings: Settings;
	readonly gate: Pick<SyncEndGate, "heldReply" | "reveal" | "replace" | "setPhase">;
	advisors(): readonly TAdvisor[];
	canArm(): boolean;
	hasQueuedUserInput(): boolean;
	planModeEnabled(): boolean;
	primaryTurnsCompleted(): number;
	continuesFinishedRun(severity: AdvisorSeverity | undefined, ignoreImmuneTurns: boolean): boolean;
	addBoundaryNotes(notes: readonly AdvisorNote[]): void;
	drainBoundaryNotes(): AdvisorNote[];
	flushBoundaryNotes(notes: AdvisorNote[]): void;
	onRewriteRequested(): void;
	sendCustomMessage(
		message: {
			customType: string;
			content: string;
			display: boolean;
			attribution: "agent";
			details: AdvisorMessageDetails;
		},
		options: { deliverAs: "steer"; triggerTurn: true },
	): Promise<unknown>;
}

/** A held final reply under review at its terminal boundary (`advisor.syncEnd`). */
export interface SyncEndReview<TAdvisor extends SyncEndAdvisor> {
	readonly reply: SyncEndHeldReply;
	/** Advisors whose review the reply waits for. */
	readonly participants: ReadonlySet<TAdvisor>;
	/** Aborted when the user queues input during the review. */
	readonly userInput: AbortController;
	/** Participants whose wait ended before their review did: cancelled, their later notes dropped. */
	readonly expired: Set<TAdvisor>;
	/**
	 * Notes each participant sent while its review runs. They count only once that review
	 * completes within its wait; a review that times out, fails, or is stopped discards them.
	 */
	readonly provisional: Map<TAdvisor, AdvisorNote[]>;
	/** Set once settled, so an early completion and the boundary `finally` never settle twice. */
	settled: boolean;
}

/** Parse a WATCHDOG.yml `syncEnd` override; invalid values inherit `advisor.syncEnd`. */
export function parseAdvisorSyncEnd(value: AdvisorConfig["syncEnd"]): AdvisorSyncEnd | undefined {
	return ADVISOR_SYNC_END_MODES.find(mode => mode === value);
}

/** Parse a WATCHDOG.yml `syncTimeoutMs` override; out-of-range values inherit `advisor.syncTimeoutMs`. */
export function parseAdvisorSyncTimeoutMs(value: AdvisorConfig["syncTimeoutMs"]): number | undefined {
	return isAdvisorSyncTimeoutMs(value) ? value : undefined;
}

/**
 * Wall-clock cap of `advisor`'s capped sync waits (`syncBacklog`'s numeric modes and
 * `syncEnd: on`): its `WATCHDOG.yml` `syncTimeoutMs`, else `advisor.syncTimeoutMs`.
 */
export function resolveAdvisorSyncWaitTimeoutMs(
	advisor: Pick<SyncEndAdvisor, "syncTimeoutMs">,
	settings: Settings,
): number {
	if (advisor.syncTimeoutMs !== undefined) return advisor.syncTimeoutMs;
	const configured = cfgAdvisorSyncTimeoutMs.get(settings);
	return isAdvisorSyncTimeoutMs(configured) ? configured : ADVISOR_SYNC_WAIT_CAP_MS;
}

export class SyncEndReviewCoordinator<TAdvisor extends SyncEndAdvisor> {
	readonly #host: SyncEndReviewHost<TAdvisor>;
	/** The held final reply under review at the open terminal boundary (`advisor.syncEnd`). */
	#review: SyncEndReview<TAdvisor> | undefined;
	/** A held reply was replaced and its rewrite requested; read by the rewrite's terminal boundary. */
	#rewriting = false;
	/**
	 * Set when the last terminal boundary ended a reply rewrite: what advisors hold then is the
	 * rewrite and reviews the gate cancelled, so a headless drain does not send it for review.
	 */
	#rewriteEndedRun = false;
	/**
	 * Participants of the held reply's review settled since the last boundary. What they hold is
	 * that review, cancelled once the reply was decided, so a headless drain does not send the
	 * same reply for review again; the next boundary's review takes it instead.
	 */
	#settledReviewers: ReadonlySet<TAdvisor> | undefined;

	constructor(host: SyncEndReviewHost<TAdvisor>) {
		this.#host = host;
	}

	/** `advisor`'s effective `syncEnd`: its `WATCHDOG.yml` override, else `advisor.syncEnd`. */
	#syncEndOf(advisor: TAdvisor): AdvisorSyncEnd {
		return advisor.syncEnd ?? cfgAdvisorSyncEnd.get(this.#host.settings);
	}

	/** Advisors whose review a final reply waits for (`advisor.syncEnd` not `off`), live and able to review. */
	#participants(): TAdvisor[] {
		return this.#host
			.advisors()
			.filter(
				advisor =>
					!advisor.runtime.disposed &&
					!advisor.runtime.halted &&
					!advisor.runtime.quotaExhausted &&
					this.#syncEndOf(advisor) !== "off",
			);
	}

	/**
	 * If `advisor` participates in `review`, supersede any prior queued/running review so
	 * the held reply is reviewed as one fresh pass, and return true to force scheduling.
	 */
	supersedeParticipant(review: SyncEndReview<TAdvisor> | undefined, advisor: TAdvisor): boolean {
		if (!review?.participants.has(advisor)) return false;
		advisor.runtime.supersede();
		return true;
	}

	/**
	 * Start waiting on `review` participants (each under its own sync cap) and return the
	 * settlement promise, plus the non-participant advisors that still use `syncBacklog`.
	 */
	startReviewWaits(
		review: SyncEndReview<TAdvisor> | undefined,
		scheduled: readonly TAdvisor[],
		signal: AbortSignal | undefined,
	): { decided: Promise<void> | undefined; remaining: readonly TAdvisor[] } {
		if (!review) return { decided: undefined, remaining: scheduled };
		const waits: Promise<boolean>[] = [];
		const remaining: TAdvisor[] = [];
		for (const advisor of scheduled) {
			if (review.participants.has(advisor)) waits.push(this.awaitParticipant(advisor, review, signal));
			else remaining.push(advisor);
		}
		return { decided: this.awaitReview(review, waits, signal), remaining };
	}

	/** Flush cadence-held updates for headless drain, skipping rewrites and already-settled reviewers. */
	flushHeldForHeadlessDrain(advisors: readonly (TAdvisor & { runtime: { flushHeld(): void } })[]): void {
		if (this.#rewriteEndedRun) return;
		for (const advisor of advisors) {
			if (!this.#settledReviewers?.has(advisor)) advisor.runtime.flushHeld();
		}
	}

	/** Whether a final reply starting now could be held for review (`advisor.syncEnd`). */
	armed(): boolean {
		return this.#host.canArm() && this.#participants().length > 0;
	}

	/** A new boundary captures new work: held updates are again worth a headless review. */
	beginBoundary(): void {
		this.#settledReviewers = undefined;
	}

	/**
	 * Open the review of the final reply `advisor.syncEnd` holds at this boundary. A reply is
	 * shown at once when this is not the run's final boundary, when an advisor continuation
	 * wrote it, when the user already queued input, or when no advisor can review it. Input the
	 * user queues during the review shows it at once too, whatever other advisors' `syncBacklog`
	 * waits still hold the primary.
	 */
	openReview(terminalBoundary: boolean, advisorContinuation: boolean): SyncEndReview<TAdvisor> | undefined {
		if (terminalBoundary) {
			this.#rewriteEndedRun = this.#rewriting && advisorContinuation;
			this.#rewriting = false;
		}
		const reply = this.#host.gate.heldReply;
		if (!reply) return undefined;
		const participants =
			terminalBoundary && !advisorContinuation && !this.#host.hasQueuedUserInput() ? this.#participants() : [];
		if (participants.length === 0) {
			this.#host.gate.reveal();
			return undefined;
		}
		this.#host.gate.setPhase("reviewing");
		const review: SyncEndReview<TAdvisor> = {
			reply,
			participants: new Set(participants),
			userInput: new AbortController(),
			expired: new Set(),
			provisional: new Map(),
			settled: false,
		};
		this.#review = review;
		review.userInput.signal.addEventListener(
			"abort",
			() => {
				if (this.#review === review) this.#host.gate.reveal();
			},
			{ once: true },
		);
		return review;
	}

	/**
	 * Wait for `advisor`'s review of the held reply: `strict` until it is done, `on` until its
	 * sync cap counted from the reply's end. An interrupt or queued user input stops the wait.
	 * Each deadline stands alone: a review still running when its own wait ends is cancelled at
	 * once, so a note it would send while other participants still review cannot count. Notes
	 * the review already sent count only when it completed: a timeout, failure, or stop discards
	 * them with the review.
	 */
	async awaitParticipant(
		advisor: TAdvisor,
		review: SyncEndReview<TAdvisor>,
		signal: AbortSignal | undefined,
	): Promise<boolean> {
		const stop = signal ? AbortSignal.any([signal, review.userInput.signal]) : review.userInput.signal;
		const strict = this.#syncEndOf(advisor) === "strict";
		const timeoutMs = resolveAdvisorSyncWaitTimeoutMs(advisor, this.#host.settings);
		const remainingMs = Math.max(0, timeoutMs - (Date.now() - review.reply.endedAt));
		const caughtUp = await advisor.runtime.waitForCatchup(strict ? undefined : remainingMs, 1, stop);
		const notes = review.provisional.get(advisor);
		review.provisional.delete(advisor);
		if (caughtUp) {
			if (notes && this.#review === review) this.#host.addBoundaryNotes(notes);
		} else {
			review.expired.add(advisor);
			advisor.runtime.supersede();
			if (notes) logger.debug("advisor notes of an unfinished sync-end review dropped", { advisor: advisor.name });
		}
		return caughtUp;
	}

	/**
	 * Wait for every participant's review and settle the held reply as soon as they finish,
	 * independent of any opted-out advisor's `syncBacklog` wait.
	 */
	awaitReview(
		review: SyncEndReview<TAdvisor>,
		waits: readonly Promise<boolean>[],
		signal: AbortSignal | undefined,
	): Promise<void> {
		return Promise.all(waits).then(() => {
			this.settle(review, signal);
		});
	}

	/**
	 * Decide the held reply once its review wait ends. Reviews still running judge a reply the
	 * user is about to see: they are cancelled, without owing a review, so their late notes
	 * cannot wake the agent and the rewrite is never reviewed again; their updates go to the
	 * next review. A note meeting `advisor.continueSeverity` asks for one standalone rewrite
	 * (the post-interrupt cooldown does not apply: the user has not seen the reply). Otherwise,
	 * and always when the user moved on or plan mode is on, the reply shows as written and the
	 * notes take the usual boundary delivery.
	 */
	settle(review: SyncEndReview<TAdvisor>, signal: AbortSignal | undefined): void {
		if (review.settled) return;
		review.settled = true;
		if (this.#review === review) this.#review = undefined;
		for (const advisor of review.participants) advisor.runtime.supersede();
		this.#settledReviewers = review.participants;
		const notes = this.#host.drainBoundaryNotes().sort(compareAdvisorNotes);
		const currentTurn = this.#host.primaryTurnsCompleted();
		for (const n of notes) {
			if (n.turn !== undefined && currentTurn > n.turn) n.turnsAgo = currentTurn - n.turn;
		}
		const userMovedOn =
			signal?.aborted === true || review.userInput.signal.aborted || this.#host.hasQueuedUserInput();
		if (
			!userMovedOn &&
			this.#host.gate.heldReply === review.reply &&
			!this.#host.planModeEnabled() &&
			notes.some(note => this.#host.continuesFinishedRun(note.severity, true))
		) {
			this.#host.gate.replace();
			this.#rewriting = true;
			this.#host.onRewriteRequested();
			const content = prompt.render(advisorReplyRevisionPrompt, {
				notes: formatAdvisorBatchContent(notes, { currentTurn: this.#host.primaryTurnsCompleted() }),
			});
			void this.#host
				.sendCustomMessage(
					{
						customType: "advisor",
						content,
						display: true,
						attribution: "agent",
						details: { notes },
					},
					{ deliverAs: "steer", triggerTurn: true },
				)
				.catch(err => logger.debug("advisor reply rewrite request failed", { err: String(err) }));
			return;
		}
		this.#host.gate.reveal();
		this.#host.flushBoundaryNotes(notes);
	}

	/**
	 * Buffer a note raised during the open terminal boundary if `advisor` is reviewing the held reply.
	 * Returns true when handled (stored provisionally or dropped past deadline).
	 */
	captureBoundaryNote(
		advisor: TAdvisor,
		note: string,
		severity: AdvisorSeverity | undefined,
		source: string | undefined,
		turn: number | undefined,
	): boolean {
		const review = this.#review;
		if (!review?.participants.has(advisor)) return false;
		if (review.expired.has(advisor)) {
			logger.debug("advisor note after its sync-end deadline dropped", { advisor: advisor.name });
			return true;
		}
		const entry: AdvisorNote = { note, severity, advisor: source, turn: turn ?? this.#host.primaryTurnsCompleted() };
		const provisional = review.provisional.get(advisor);
		if (provisional) provisional.push(entry);
		else review.provisional.set(advisor, [entry]);
		return true;
	}

	/** The primary's queue changed: queued user input ends the review of a held reply. */
	onPrimaryQueueChange(): void {
		if (this.#review && this.#host.hasQueuedUserInput()) this.#review.userInput.abort();
	}

	/** Release any open review without showing its reply into the conversation that replaces it. */
	reset(): void {
		const review = this.#review;
		this.#review = undefined;
		review?.userInput.abort();
		this.#rewriting = false;
		this.#rewriteEndedRun = false;
		this.#settledReviewers = undefined;
	}
}
