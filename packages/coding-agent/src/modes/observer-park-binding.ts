import type { AgentRef, AgentRegistryApi } from "../registry/agent-registry";
import type { SessionObserverRegistry } from "../task/session-observer-registry";

/**
 * Drop an agent's observer row once the agent has ended; its record keeps what the row showed (`recordRunSummary`).
 * An agent has ended when it parks, or when it is set `aborted` with no session file (a worker's exit ends such an
 * agent `aborted` where a normal park sets `parked`; a killed agent with a session file can still resume, so it keeps
 * its row). Its row leaves then, and when it leaves `agentRegistry`.
 *
 * A frame can reach the observer after that (a late end frame, or the last frames of a `keepAlive: false` run, which
 * `agentRegistry` already let go). After each frame, the agent's row leaves when `agentRegistry` does not hold the
 * agent or the agent has ended.
 *
 * `beforeRemove` runs first, while the row is still there, for work its run's end scheduled on the row. Returns the
 * unsubscribe function.
 */
export function bindObserverRowsToParks(
	agentRegistry: Pick<AgentRegistryApi, "onChange" | "get">,
	observers: Pick<SessionObserverRegistry, "getSession" | "removeSession" | "onFrame">,
	beforeRemove: () => void,
): () => void {
	// A session file as `isResumable` reads it: an agent killed with one can still resume.
	const ended = (ref: AgentRef): boolean =>
		ref.status === "parked" || (ref.status === "aborted" && ref.sessionFile === null);
	const remove = (id: string): void => {
		if (observers.getSession(id) === undefined) return;
		beforeRemove();
		observers.removeSession(id);
	};
	const unsubscribeRegistry = agentRegistry.onChange(event => {
		if (event.type === "removed" || (event.type === "status_changed" && ended(event.ref))) remove(event.ref.id);
	});
	const unsubscribeFrames = observers.onFrame(frame => {
		const ref = agentRegistry.get(frame.id);
		if (!ref || ended(ref)) remove(frame.id);
	});
	return () => {
		unsubscribeRegistry();
		unsubscribeFrames();
	};
}
