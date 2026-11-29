import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { readerIncludesThinking } from "@oh-my-pi/snapcompact";

export const THINK_TOOL_NAME = "think";

/**
 * Whether the scratchpad may be offered: the model must read its own reasoning back (not a
 * `classifier-cot-extraction` reader), and its transport must suppress native reasoning meanwhile.
 */
export function supportsExternalThinking(model: Model | null | undefined): boolean {
	if (!model || !readerIncludesThinking(model)) return false;
	const compat = model.compat;
	const requiresThinking =
		model.api === "anthropic-messages" &&
		compat !== undefined &&
		"requiresThinkingEnabled" in compat &&
		compat.requiresThinkingEnabled === true;
	if (model.reasoning && (requiresThinking || (model.thinking?.requiresEffort && !model.thinking.suppressWhenOff))) {
		return false;
	}
	// Transports that reject `reasoning.effort` (xAI Grok 4 and the other
	// reasoning-only Responses models) cannot honour `forceReasoningOff`, so the
	// scratchpad would run alongside native reasoning instead of replacing it.
	if (
		model.reasoning &&
		compat !== undefined &&
		(("omitReasoningEffort" in compat && compat.omitReasoningEffort === true) ||
			("supportsReasoningEffort" in compat && compat.supportsReasoningEffort === false))
	) {
		return false;
	}
	if (model.api === "google-generative-ai" || model.api === "google-vertex") {
		return !model.reasoning || model.thinking?.mode === "budget" || model.thinking?.suppressWhenOff === true;
	}
	return (
		model.api === "openai-responses" ||
		model.api === "azure-openai-responses" ||
		model.api === "openai-codex-responses" ||
		model.api === "anthropic-messages"
	);
}

const thinkSchema = type({
	thoughts: type("string").describe("private scratchpad; not shown to user"),
	"+": "reject",
}).describe("private scratchpad; not shown to user");

type ThinkParams = typeof thinkSchema.infer;

interface ThinkToolDetails {
	recorded: true;
}

/** Records private scratchpad thoughts while native model reasoning is disabled. */
export class ThinkTool implements AgentTool<typeof thinkSchema, ThinkToolDetails> {
	readonly name = THINK_TOOL_NAME;
	readonly approval = "read" as const;
	readonly label = "Think";
	readonly summary = "Record private scratchpad thoughts";
	readonly description = "private scratchpad; not shown to user";
	readonly parameters = thinkSchema;
	readonly strict = true;
	readonly intent = "omit" as const;

	async execute(_toolCallId: string, _params: ThinkParams): Promise<AgentToolResult<ThinkToolDetails>> {
		return {
			content: [
				{
					type: "text",
					text: "------",
				},
			],
			details: { recorded: true },
		};
	}
}
