import { isLocalAgentSession } from "../../session/agent-session-handle";
import type { TuiSlashCommandRuntime } from "../types";

/** Whether the session `/reload` would act on (a focused local subagent, else main) holds a context change. */
export function reloadTargetHoldsChange(runtime: TuiSlashCommandRuntime): boolean {
	const viewed = runtime.ctx.viewSession;
	return (isLocalAgentSession(viewed) ? viewed : runtime.ctx.session).headChangeHeld;
}
