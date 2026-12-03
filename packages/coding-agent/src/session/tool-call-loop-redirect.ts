import type {
	RepeatedToolCallDetection,
	ToolCallCycleDetection,
	ToolCallLoopDetection,
} from "@oh-my-pi/pi-ai/utils/tool-call-loop-guard";
import { prompt } from "@oh-my-pi/pi-utils";
import toolCallLoopRedirectTemplate from "../prompts/system/tool-call-loop-redirect.md" with { type: "text" };
import unresolvedToolCallLoopRedirectTemplate from "../prompts/system/unresolved-tool-call-loop-redirect.md" with { type: "text" };

export const TOOL_CALL_LOOP_REDIRECT_TYPE = "tool-call-loop-redirect";

/** Structured record of the loop a redirect was issued for. */
export type ToolCallLoopRedirectDetails = RepeatedToolCallDetection | Pick<ToolCallCycleDetection, "kind" | "period">;

/**
 * Renders the corrective a repeated tool call earns. Shared by the primary
 * session's `LoopGuards` and the advisor's own loop guard: both bounds speak
 * with one wording, while each wraps it in the message shape its own agent
 * converts to LLM context (the primary maps custom messages, the advisor runs
 * the default converter that keeps only LLM-native roles).
 */
export function renderToolCallLoopRedirect(detection: ToolCallLoopDetection): string {
	if (detection.kind === "tool_call_cycle") return prompt.render(toolCallLoopRedirectTemplate, { is_cycle: true });
	const template =
		detection.kind === "unresolved_tool_call" ? unresolvedToolCallLoopRedirectTemplate : toolCallLoopRedirectTemplate;
	return prompt.render(template, {
		tool_name: detection.toolName,
		count: detection.count,
		arguments_summary: detection.argumentsSummary,
		result_summary: detection.resultSummary || "(no text result)",
	});
}

export function toolCallLoopRedirectDetails(detection: ToolCallLoopDetection): ToolCallLoopRedirectDetails {
	return detection.kind === "tool_call_cycle" ? { kind: detection.kind, period: detection.period } : { ...detection };
}
