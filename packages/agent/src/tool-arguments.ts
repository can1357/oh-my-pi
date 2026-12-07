import { type ToolCall, validateToolArguments } from "@oh-my-pi/pi-ai";
import type { AgentTool } from "./types";

/**
 * Where a call's `__parseError`/`__rawJson` keys came from.
 * - `"parsed"`: a provider stream parsed the arguments, so `__parseError` is a
 *   genuine parse-failure sentinel and is never handed to a tool.
 * - `"payload"`: the arguments are a payload the model wrote (eval tool bridge,
 *   a tool command line parsed into arguments), so those keys are forged and
 *   only stripped.
 */
export type ToolArgumentSource = "parsed" | "payload";

/**
 * Validate a call's arguments against `tool`'s schema, honoring
 * {@link AgentTool.adaptArguments}, which first rewrites a shape the tool reads
 * but does not advertise (and may name the schema that shape validates against),
 * and {@link AgentTool.lenientArgValidation}: a lenient tool keeps unknown root
 * keys its closed schema would heal away, and on a schema mismatch receives its
 * raw arguments minus the internal `__parseError`/`__rawJson` sentinels.
 * Malformed JSON from a provider stream is never lenient.
 *
 * @throws the validation error when the tool is strict or the arguments failed to parse.
 */
export function validateAgentToolArguments(
	tool: AgentTool,
	toolCall: ToolCall,
	source: ToolArgumentSource = "parsed",
): ToolCall["arguments"] {
	const sent: unknown = toolCall.arguments;
	const adapted =
		sent !== null && typeof sent === "object" && !Array.isArray(sent) && !("__parseError" in sent)
			? tool.adaptArguments?.(sent as Record<string, unknown>)
			: undefined;
	const call = adapted ? { ...toolCall, arguments: adapted.arguments } : toolCall;
	try {
		const validated = validateToolArguments(tool, call, {
			keepUnknownRootKeys: tool.lenientArgValidation,
			parameters: adapted?.parameters,
		});
		// Kept unknown root keys must not smuggle the internal sentinels past validation.
		return tool.lenientArgValidation ? withoutSentinels(validated) : validated;
	} catch (error) {
		const args: unknown = call.arguments;
		if (!tool.lenientArgValidation) throw error;
		if (args === null || typeof args !== "object" || Array.isArray(args)) return args as ToolCall["arguments"];
		if (source === "parsed" && "__parseError" in args) throw error;
		const fallback = { ...(args as Record<string, unknown>) };
		delete fallback.__parseError;
		delete fallback.__rawJson;
		return fallback;
	}
}

function withoutSentinels(args: ToolCall["arguments"]): ToolCall["arguments"] {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
	if (!Object.hasOwn(args, "__parseError") && !Object.hasOwn(args, "__rawJson")) return args;
	const stripped = { ...(args as Record<string, unknown>) };
	delete stripped.__parseError;
	delete stripped.__rawJson;
	return stripped;
}
