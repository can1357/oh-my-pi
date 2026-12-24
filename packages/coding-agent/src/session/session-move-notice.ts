/**
 * Recording a local directory move (`/move`) in the transcript.
 *
 * A move changes the directory every path and tool call resolves against, and a
 * turn already running was issued against the old one. The notice is a
 * `custom_message` of type {@link SESSION_MOVE_MESSAGE_TYPE} so the model reads
 * where the session now lives — the in-machine twin of the between-machines
 * marker in `session-transfer.ts`.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import moveNoticeTemplate from "../prompts/session/move.md" with { type: "text" };
import type { AgentSession } from "./agent-session";

/** `customType` of the transcript entries that record a session's working-directory move. */
export const SESSION_MOVE_MESSAGE_TYPE = "session-move";

/**
 * Where a session moved from and to; both are absolute, resolved directories.
 *
 * A type alias, not an interface: installed copies of this package type `move.md` as a plain string,
 * so the render context must satisfy `prompt.TemplateContext`'s index signature.
 */
export type SessionMoveDetails = {
	/** Directory the session left. */
	readonly fromCwd: string;
	/** Directory the session now runs in. */
	readonly cwd: string;
};

/**
 * Whether a move of `session` goes unannounced: no message yet and no turn running, so its system
 * prompt names the new directory and the session reads as if it had started there.
 */
export function isEmptySession(session: Pick<AgentSession, "messages" | "isStreaming">): boolean {
	return session.messages.length === 0 && !session.isStreaming;
}

/** Render the model-facing notice text for a move. */
export function renderSessionMoveNotice(details: SessionMoveDetails): string {
	return prompt.render(moveNoticeTemplate, { ...details }).trim();
}

/**
 * Append the move notice to `session`. The default delivery keeps it turn-free: idle the
 * message is appended to state and disk (and painted), while a turn that is somehow still
 * running receives it as a steer instead of a new prompt.
 */
export async function announceSessionMove(session: AgentSession, details: SessionMoveDetails): Promise<void> {
	await session.sendCustomMessage({
		customType: SESSION_MOVE_MESSAGE_TYPE,
		content: renderSessionMoveNotice(details),
		display: true,
		details,
	});
}
