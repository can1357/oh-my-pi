import type { ToolSession } from "../tools";

/**
 * The main session whose subagent tree a spawn from `session` joins (`ExecutorOptions.rootSessionId`): the root the
 * session holds (a subagent's, a revived agent's, an advisor's or a `/tan` clone's), else a main session's own id. A
 * subagent session that holds none passes none on.
 */
export function spawnRootSessionId(
	session: Pick<ToolSession, "taskDepth" | "getSessionId" | "getRootSessionId">,
): string | undefined {
	const root = session.getRootSessionId?.();
	if (root !== undefined || (session.taskDepth ?? 0) > 0) return root;
	return session.getSessionId?.() ?? undefined;
}
