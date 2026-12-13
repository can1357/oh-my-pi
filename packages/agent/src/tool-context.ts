import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentEvent, AgentMessage, AgentToolCallingOptions } from "./types";

/** End a provider-owned card under the name that opened it, without dispatching the tool. */
export function providerToolEndEvent(message: ToolResultMessage): Extract<AgentEvent, { type: "tool_execution_end" }> {
	const { toolCallId, toolName, details, isError } = message;
	const content = message.content.map(part =>
		part.type === "text" ? { ...part, text: sanitizeText(part.text) } : part,
	);
	return { type: "tool_execution_end", toolCallId, toolName, result: { content, details }, isError };
}

/**
 * Symbol-keyed carrier for passive context reported by a tool executed outside
 * the agent loop (Cursor exec-channel dispatch). The executor attaches the
 * joined context to the {@link ToolResultMessage} it returns; `Agent` reads it
 * when the provider hands the result back and injects it after the buffered
 * results. Symbol keys never serialize, so the context cannot leak into the
 * persisted tool result.
 */
export const TOOL_RESULT_ADDITIONAL_CONTEXT = Symbol("tool-result-additional-context");

/** A tool result optionally carrying {@link TOOL_RESULT_ADDITIONAL_CONTEXT}. */
export type ToolResultWithAdditionalContext = ToolResultMessage & { [TOOL_RESULT_ADDITIONAL_CONTEXT]?: string };

/** Apply the output boundary to a result created outside normal tool dispatch. */
export function transformToolResultMessage(
	message: ToolResultWithAdditionalContext,
	transformResult: AgentToolCallingOptions["transformToolResult"],
	sanitizeText?: AgentToolCallingOptions["sanitizeToolText"],
): ToolResultWithAdditionalContext {
	const transformed = transformResult?.(message, message.toolName) ?? message;
	const context = message[TOOL_RESULT_ADDITIONAL_CONTEXT];
	const safeContext = context !== undefined && sanitizeText ? sanitizeText(context) : context;
	if (transformed === message && safeContext === context) return message;
	return {
		...message,
		content: transformed.content,
		details: transformed.details,
		providerMetadata: transformed.providerMetadata,
		isError: transformed.isError ?? message.isError,
		useless: transformed.useless,
		noop: transformed.noop,
		...(safeContext !== undefined ? { [TOOL_RESULT_ADDITIONAL_CONTEXT]: safeContext } : {}),
	};
}

/**
 * True for a passive-context value worth delivering: a string with at least
 * one non-whitespace character. Shared by every producer and aggregation site
 * so blank values never produce a developer message.
 */
export function isNonBlankContext(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Join passive context values in order, dropping blanks and repeats of an
 * earlier value (compared without surrounding whitespace; the first original
 * is kept). Returns undefined when nothing remains.
 */
export function joinAdditionalContext(values: Iterable<string | undefined>): string | undefined {
	const seen = new Set<string>();
	const kept: string[] = [];
	for (const value of values) {
		if (!isNonBlankContext(value)) continue;
		const key = value.trim();
		if (seen.has(key)) continue;
		seen.add(key);
		kept.push(value);
	}
	return kept.length > 0 ? kept.join("\n\n") : undefined;
}

/**
 * Build the developer message that carries passive tool context to the next
 * provider request. Emitted after the tool results it belongs to.
 */
export function createAdditionalContextMessage(text: string): AgentMessage {
	return {
		role: "developer",
		content: [{ type: "text", text }],
		attribution: "agent",
		timestamp: Date.now(),
	};
}
