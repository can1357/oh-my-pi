/**
 * Session quiescence for RPC mode: separates "the agent yielded" (a yielded
 * `agent_pause` or `agent_end`, reported by `prompt_result`) from "the session is
 * done" (the run ended and nothing is live, queued or scheduled).
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import { isSessionSettled, type SessionSettleState } from "../../session/session-settle";
import type { RpcSessionSettledFrame } from "./rpc-types";

/**
 * Reports a turn the host side has decided to start but not yet admitted (for
 * example a scheduled goal continuation). Such a session is not settled.
 */
export type RpcScheduledTurnProbe = () => boolean;

/** A session wait that ends when one settle input clears, which can happen with no `agent_end`. */
type SettleInputWait =
	| "waitForAdmittedSubmissions"
	| "waitForStreamEnd"
	| "waitForRunEnd"
	| "waitForQueueDrain"
	| "waitForSessionTransition";

/**
 * Session surface watched for RPC quiescence: the settle predicate's inputs, the disposal and
 * transition flags, and the waits that re-check them.
 */
export type RpcSessionSettleState = SessionSettleState &
	Pick<AgentSession, "isDisposed" | "isSessionTransitioning" | SettleInputWait>;

/**
 * A scheduled-turn probe whose every "not settled" answer marks `watcher` active,
 * so a stretch reported busy only because of a pending host-scheduled turn still
 * ends with `session_settled` even if that turn is later abandoned.
 */
export function watchedScheduledTurnProbe(
	pending: () => boolean,
	watcher: () => Pick<RpcSessionSettleWatcher, "markActive"> | undefined,
): RpcScheduledTurnProbe {
	return () => {
		const isPending = pending();
		if (isPending) watcher()?.markActive();
		return isPending;
	};
}

async function nextMacrotask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

/**
 * Emits `session_settled` once per stretch of agent activity, after the run's
 * `agent_end` and its `prompt_result` frames. A stretch opens at `agent_start` or
 * at any "not settled" answer of {@link isSettled}, so every busy report is closed,
 * even when no run starts. Re-checks on every `agent_end`, after session
 * transitions, and when an admitted submission, live stream, active run, queued
 * message or session transition that a busy answer saw clears. Never settles
 * while a session transition is applying or rolling back: it can still restore
 * what a wait saw cleared. Never settles while a {@link hold} is open either: an
 * RPC command or extension action that changes the session holds settlement for
 * its whole run, so every `prompt_result` it causes is written first, and the
 * release that ends the last hold checks once. For the same reasons, a session
 * change in progress (a transition, or an open hold) reads as not settled, and
 * the `session_settled` that closes that answer follows the change's frames.
 */
export class RpcSessionSettleWatcher {
	/** Agent activity since the last `session_settled`. */
	#active = false;
	#checking = false;
	#recheck = false;
	/** Open holds; see {@link hold}. */
	#holds = 0;
	/** Settle waits with a re-check armed: at most one per input. */
	readonly #armedWaits = new Set<SettleInputWait>();
	readonly #session: RpcSessionSettleState;
	readonly #output: (frame: RpcSessionSettledFrame) => void;
	readonly #scheduledTurn: RpcScheduledTurnProbe | undefined;

	constructor(
		session: RpcSessionSettleState,
		output: (frame: RpcSessionSettledFrame) => void,
		scheduledTurn?: RpcScheduledTurnProbe,
	) {
		this.#session = session;
		this.#output = output;
		this.#scheduledTurn = scheduledTurn;
	}

	/**
	 * Track agent activity: `agent_start` opens a stretch and `agent_end` re-checks it.
	 */
	observe(event: AgentSessionEvent): void {
		if (event.type === "agent_start") this.#active = true;
		else if (event.type === "agent_end") void this.check();
	}

	/**
	 * Record activity that no `agent_start` announces (for example a reported pending
	 * goal turn), so the stretch it opens still ends with `session_settled`.
	 */
	markActive(): void {
		this.#active = true;
	}

	/**
	 * Write no `session_settled` until the returned release is called. Holds count,
	 * and each release acts once. The release that ends the last hold checks again:
	 * a check already in flight then runs two fresh hops, so every frame queued
	 * before the release is written before `session_settled`.
	 */
	hold(): () => void {
		this.#holds++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--this.#holds === 0) void this.check();
		};
	}

	/**
	 * Report whether the session is currently settled. It is not while a session
	 * change runs: a session transition is applying or rolling back, or a {@link hold}
	 * is open. A `false` answer marks the watcher active, so the stretch it exposes
	 * still ends with `session_settled` even if no `agent_start` follows, and arms the
	 * re-checks of what keeps it busy; an open hold needs none, since the release that
	 * ends the last hold checks.
	 */
	isSettled(): boolean {
		const sessionChanging = this.#holds > 0 || this.#session.isSessionTransitioning;
		if (!sessionChanging && isSessionSettled(this.#session, this.#scheduledTurn)) return true;
		this.#active = true;
		this.#armBusyWaits();
		return false;
	}

	/**
	 * Arm one coalesced re-check for each busy input of a live session that can clear
	 * with no `agent_end`: an admitted submission, a live stream, an active run, queued
	 * messages, and a session transition.
	 */
	#armBusyWaits(): void {
		const session = this.#session;
		if (session.isDisposed) return;
		if (session.hasAdmittedSubmission) this.#recheckAfter("waitForAdmittedSubmissions");
		if (session.isStreaming) this.#recheckAfter("waitForStreamEnd");
		if (session.isRunActive) this.#recheckAfter("waitForRunEnd");
		if (session.queuedMessageCount > 0) this.#recheckAfter("waitForQueueDrain");
		if (session.isSessionTransitioning) this.#recheckAfter("waitForSessionTransition");
	}

	/**
	 * Re-check settlement once `wait` ends. Armed only while its input holds, so the
	 * wait is still pending and a re-check never spins; a wait already armed coalesces.
	 */
	#recheckAfter(wait: SettleInputWait): void {
		if (this.#armedWaits.has(wait)) return;
		this.#armedWaits.add(wait);
		void this.#session[wait]()
			.catch(error => logger.warn("RPC session settle wait failed", { wait, error: String(error) }))
			.finally(() => {
				this.#armedWaits.delete(wait);
				void this.check();
			});
	}

	/**
	 * Settle the current stretch of activity if the session is quiet. Each check
	 * reads the predicate again, so a session still busy writes no frame and
	 * re-arms the re-checks for what keeps it busy. During a session transition it
	 * writes no frame either: a wait may have ended on state the transition can still
	 * restore, so the re-checks are armed again and the transition's end checks anew.
	 * While a {@link hold} is open, at entry or after the hops, it writes no frame:
	 * the release that ends the last hold checks anew.
	 */
	async check(): Promise<void> {
		if (this.#holds > 0) return;
		if (this.#checking) {
			this.#recheck = true;
			return;
		}
		this.#checking = true;
		try {
			do {
				this.#recheck = false;
				// Two hops: prompt_result frames for this yield are written one macrotask
				// after it, and session_settled must follow them.
				await nextMacrotask();
				await nextMacrotask();
			} while (this.#recheck);
			// No await from here to the frame, so no hold can open in between.
			if (this.#holds > 0 || !this.#active) return;
			if (this.#session.isSessionTransitioning || !isSessionSettled(this.#session, this.#scheduledTurn)) {
				this.#armBusyWaits();
				return;
			}
			this.#active = false;
			this.#output({ type: "session_settled" });
		} catch (error) {
			logger.warn("RPC session settle check failed", { error: String(error) });
		} finally {
			this.#checking = false;
		}
	}
}
