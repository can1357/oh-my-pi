import type { OpenAIEffortControlState } from "./openai-configuration-update";
import type { ResponseCreateParamsStreaming, ResponseTextConfig, Tool } from "./openai-responses-wire";

/** The system prompt an append-only Responses conversation keeps as the leading developer items of its requests. */
export interface OpenAIResponsesSystemPrompt {
	/** The system prompt blocks sent as the leading developer items. */
	systemPrompt: string[];
	/**
	 * The blocks the first request was built with, when a payload hook changed them before it was sent. A later
	 * prompt change is the difference from these; the items sent stay {@link systemPrompt}.
	 */
	builtSystemPrompt?: string[];
}

/**
 * The request fields an append-only Responses model keeps until the conversation compacts: its reasoning binds
 * to the input prefix, so every later request repeats them byte for byte and carries each change as an
 * appended input item instead.
 */
export interface OpenAIResponsesPrefix extends OpenAIResponsesSystemPrompt {
	tools?: Tool[];
	/** Each declared tool's own name, index-aligned with {@link tools}. */
	toolNames: string[];
	reasoning?: ResponseCreateParamsStreaming["reasoning"] & ({ effort?: string } | { enabled: false });
	textFormat?: ResponseTextConfig["format"];
	/** Request-level effort and the `configuration_update` items sent since, at their input positions. */
	effort?: OpenAIEffortControlState;
}

/**
 * A conversation's record of its append-only prefix. The provider sends `previous` when it is set, and reports
 * each accepted request whose prefix differs from it. A request that keeps no prefix (its tools carry MCP
 * credentials, or it forces a tool its host cannot name) still keeps the system prompt: it reports the one it sent
 * while none is kept, and every later request sends it.
 */
export interface OpenAIResponsesPrefixStore {
	previous: OpenAIResponsesPrefix | undefined;
	/** The kept system prompt: `previous`'s, or before it, the one an accepted request that kept no prefix sent. */
	previousSystemPrompt: OpenAIResponsesSystemPrompt | undefined;
	record(prefix: OpenAIResponsesPrefix): void;
	recordSystemPrompt(systemPrompt: OpenAIResponsesSystemPrompt): void;
}
