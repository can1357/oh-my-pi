import type { AgentSessionHandle } from "../session/agent-session-handle";

/** During the executor's last reminder even an accepted incremental section ends the run. */
export const forcedFinalYieldSessions = new WeakSet<AgentSessionHandle>();
