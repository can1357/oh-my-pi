import type { ToolSession } from "../tools";
import type { AgentDefinition } from "./types";

/**
 * Live view of `session`'s agents for a child's `inheritedSessionAgents`. Held weakly: a parked
 * child keeps its spawn options while revivable, and a strong reference would keep the spawning
 * session alive. Once the spawner is gone its pool is empty.
 */
export function liveSessionAgents(
	session: Pick<ToolSession, "getSessionAgents">,
): (() => readonly AgentDefinition[]) | undefined {
	if (!session.getSessionAgents) return undefined;
	const owner = new WeakRef(session);
	return () => owner.deref()?.getSessionAgents?.() ?? [];
}
