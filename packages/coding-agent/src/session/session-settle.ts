/**
 * Session quiescence shared by every consumer that has to know when a session is truly done:
 * the run is over (its `agent_end` was published) and nothing is live, admitted, queued or
 * scheduled that would start another.
 */
import type { AgentSession } from "./agent-session";

/** Session surface the settle predicate reads. */
export type SessionSettleState = Pick<
	AgentSession,
	"isRunActive" | "isStreaming" | "hasAdmittedSubmission" | "queuedMessageCount"
>;

/**
 * True when no run is open, live or admitted, no steer/follow-up is queued, and the owner has no
 * turn scheduled. `scheduledTurn` reports a turn the session's owner has decided to start but not
 * yet admitted (for example a scheduled goal continuation).
 */
export function isSessionSettled(session: SessionSettleState, scheduledTurn?: () => boolean): boolean {
	return (
		!session.isRunActive &&
		!session.isStreaming &&
		!session.hasAdmittedSubmission &&
		session.queuedMessageCount === 0 &&
		scheduledTurn?.() !== true
	);
}

/**
 * Watches a session change for the end of the run that was open when it began. A switch that fails after it cancelled
 * the session's jobs has closed that run without an `agent_end` (the run goes idle), even if a `session_switch` hook
 * started another turn that still streams when the change throws.
 */
export function watchRunEnd(session: { subscribeRunState?: AgentSession["subscribeRunState"] }): {
	readonly ended: boolean;
} & Disposable {
	let ended = false;
	const unsubscribe =
		session.subscribeRunState?.(state => {
			if (state === "idle") ended = true;
		}) ?? (() => {});
	return {
		get ended() {
			return ended;
		},
		[Symbol.dispose]: unsubscribe,
	};
}
