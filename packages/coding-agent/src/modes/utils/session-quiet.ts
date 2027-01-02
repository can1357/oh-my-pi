import type { AgentSession } from "../../session/agent-session";
import type { InteractiveModeContext } from "../types";

/**
 * Waits for `session`'s current work to end, then tells whether it has settled: no open run, retry, queued
 * input, pending submission or transition can continue it. On false something is mid-flight: look again.
 */
export async function sessionWentQuiet(
	ctx: Pick<InteractiveModeContext, "waitForSubmissionDispatches" | "hasPendingSubmission">,
	session: AgentSession,
): Promise<boolean> {
	await session.waitForIdle();
	// Input sent before the wait reaches the session first, also while it is still dispatching.
	await ctx.waitForSubmissionDispatches();
	await session.waitForAdmittedSubmissions();
	// Let a session switch commit or roll back before judging which conversation is live.
	if (session.isSessionTransitioning) await session.waitForSessionTransition();
	await session.waitForRunEnd();
	return (
		!session.isStreaming &&
		!session.isRetrying &&
		!session.isSessionTransitioning &&
		!session.hasAdmittedSubmission &&
		!session.isRunActive &&
		session.queuedMessageCount === 0 &&
		!ctx.hasPendingSubmission()
	);
}
