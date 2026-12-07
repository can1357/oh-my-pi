import type { OpenAIEffortControlState } from "./openai-configuration-update";
import type { ResponseCreateParamsStreaming, ResponseTextConfig, Tool } from "./openai-responses-wire";

/**
 * The request fields an append-only Responses model keeps until the conversation compacts: its reasoning binds
 * to the input prefix, so every later request repeats them byte for byte and carries each change as an
 * appended input item instead.
 */
export interface OpenAIResponsesPrefix {
	/** The system prompt blocks sent as the leading developer items. */
	systemPrompt: string[];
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
 * each accepted request whose prefix differs from it.
 */
export interface OpenAIResponsesPrefixStore {
	previous: OpenAIResponsesPrefix | undefined;
	record(prefix: OpenAIResponsesPrefix): void;
}
