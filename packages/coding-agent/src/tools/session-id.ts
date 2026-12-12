import type { ToolSession } from ".";

/**
 * The id of the session `session` works for: its journal's id, else its tool-state id. Kept out of the
 * `tools` barrel because low-level modules need it and a value import of the barrel closes import cycles.
 */
export function owningSessionId(session: ToolSession): string | undefined {
	return session.sessionManager?.getSessionId?.() ?? session.getSessionId?.() ?? undefined;
}
