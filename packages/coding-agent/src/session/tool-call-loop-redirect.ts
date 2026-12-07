import type { RepeatedToolCallDetection, ToolCallLoopCall } from "@oh-my-pi/pi-ai/utils/tool-call-loop-guard";
import { prompt } from "@oh-my-pi/pi-utils";
import toolCallCycleRedirectTemplate from "../prompts/system/tool-call-cycle-redirect.md" with { type: "text" };
import toolCallLoopRedirectTemplate from "../prompts/system/tool-call-loop-redirect.md" with { type: "text" };
import unresolvedToolCallLoopRedirectTemplate from "../prompts/system/unresolved-tool-call-loop-redirect.md" with { type: "text" };

export const TOOL_CALL_LOOP_REDIRECT_TYPE = "tool-call-loop-redirect";

/** Structured record of the loop a redirect was issued for. */
export interface ToolCallLoopRedirectDetails {
	kind: RepeatedToolCallDetection["kind"];
	toolName: string;
	count: number;
	argumentsSummary: string;
	resultSummary: string;
	/** The repeated calls returned the same results too; the redirect counts toward stopping the run. */
	stalled: boolean;
	/** `tool_call_cycle` only: one rotation of calls, oldest first. */
	cycle?: readonly ToolCallLoopCall[];
}

/**
 * Renders the corrective a repeated tool call earns. Shared by the primary
 * session's `LoopGuards` and the advisor's own loop guard: both bounds speak
 * with one wording, while each wraps it in the message shape its own agent
 * converts to LLM context (the primary maps custom messages, the advisor runs
 * the default converter that keeps only LLM-native roles).
 */
export function renderToolCallLoopRedirect(detection: RepeatedToolCallDetection): string {
	if (detection.kind === "tool_call_cycle") {
		return prompt.render(toolCallCycleRedirectTemplate, {
			count: detection.count,
			period: detection.cycle.length,
			steps: detection.cycle.map(call => ({
				tool_name: call.toolName,
				arguments_summary: call.argumentsSummary,
				result_summary: call.resultSummary || "(no text result)",
			})),
		});
	}
	const template =
		detection.kind === "unresolved_tool_call" ? unresolvedToolCallLoopRedirectTemplate : toolCallLoopRedirectTemplate;
	return prompt.render(template, {
		tool_name: detection.toolName,
		count: detection.count,
		arguments_summary: detection.argumentsSummary,
		result_summary: detection.resultSummary || "(no text result)",
	});
}

export function toolCallLoopRedirectDetails(detection: RepeatedToolCallDetection): ToolCallLoopRedirectDetails {
	return {
		kind: detection.kind,
		toolName: detection.toolName,
		count: detection.count,
		argumentsSummary: detection.argumentsSummary,
		resultSummary: detection.resultSummary,
		stalled: detection.stalled,
		...(detection.kind === "tool_call_cycle" && { cycle: detection.cycle }),
	};
}
