/**
 * Shared rules for `advisor.holdFinalAnswer` drafts: which messages a review
 * may hold, which advisor card sends a draft back for a rewrite, and which
 * message ends a rewrite still open.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isTerminalTextAssistantAnswer } from "../queued-messages";
import { sessionMessagePersistenceKey } from "../turn-persistence";
import { type AdvisorMessageDetails, type CustomMessage, isUserTurnInitiator } from "./messages";

/** A progress update can contain text and stop normally without finishing the answer. */
export function isHoldableAnswer(message: AgentMessage | undefined): message is AssistantMessage {
	return isTerminalTextAssistantAnswer(message) && message.stopDetails?.type !== "pause_turn";
}

/** Whether `message` is the advisor card that sent the held answer above it back for a rewrite. */
export function isRewriteRequestCard(message: AgentMessage, draft: AssistantMessage): boolean {
	if (message.role !== "custom" || message.customType !== "advisor") return false;
	const key = (message as CustomMessage<AdvisorMessageDetails>).details?.revisedHeldAnswer;
	return key !== undefined && key === sessionMessagePersistenceKey(draft);
}

/** Whether `message` starts work the user asked for, which ends any rewrite still open. */
export function startsUserTurn(message: AgentMessage): boolean {
	if (message.role === "user") return message.attribution !== "agent";
	if (message.role === "developer") return message.synthetic === true;
	return message.role === "custom" && isUserTurnInitiator(message as CustomMessage);
}
