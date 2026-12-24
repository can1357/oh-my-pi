import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { AgentViewSession } from "../../session/agent-session-handle";
import { type ConfiguredThinkingLevel } from "../../utils/render-utils";
import { parseCliThinkingLevel } from "../../thinking/levels";

/** Text shown when the active model has no thinking dial. */
export function noThinkingMessage(session: AgentViewSession): string {
	const model = session.model;
	return `${model ? `${model.provider}/${model.id}` : "The current model"} has no adjustable thinking level.`;
}

/**
 * Resolve an `/effort <level>` argument to a selector the active model
 * accepts, or the message explaining why it cannot be applied. Shared by the
 * text/ACP handler and the TUI handler.
 */
export function resolveThinkingArgument(
	session: AgentViewSession,
	args: string,
): { level: ConfiguredThinkingLevel } | { error: string } {
	if (!session.model?.reasoning) return { error: noThinkingMessage(session) };
	const capped: Effort[] = [];
	const choices = session.getAvailableEffortSelectors(capped);
	const selector = args.trim().toLowerCase();
	const parsed = parseCliThinkingLevel(selector);
	if (parsed === undefined || !choices.includes(parsed)) {
		const reason = capped.some(level => level === parsed)
			? `Session effort cap blocks ${parsed}`
			: `Unknown thinking level: ${selector}`;
		return { error: `${reason}. Available: ${choices.join(", ")}` };
	}
	return { level: parsed };
}
