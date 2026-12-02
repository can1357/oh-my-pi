import type { RepeatedToolCallCycle, RepeatedToolCallDetection } from "@oh-my-pi/pi-ai/utils/tool-call-loop-guard";
import { prompt } from "@oh-my-pi/pi-utils";
import cyclicToolCallLoopRedirectTemplate from "../prompts/system/cyclic-tool-call-loop-redirect.md" with { type: "text" };
import toolCallLoopRedirectTemplate from "../prompts/system/tool-call-loop-redirect.md" with { type: "text" };
import unresolvedToolCallLoopRedirectTemplate from "../prompts/system/unresolved-tool-call-loop-redirect.md" with { type: "text" };

export const TOOL_CALL_LOOP_REDIRECT_TYPE = "tool-call-loop-redirect";

/** Structured record of the loop a redirect was issued for. */
export interface ToolCallLoopRedirectDetails {
	kind: RepeatedToolCallDetection["kind"];
	toolName: string;
	count: number;
	cycle?: RepeatedToolCallCycle;
	argumentsSummary: string;
	resultSummary: string;
}

/**
 * Renders the corrective a repeated tool call earns. Shared by the primary
 * session's `LoopGuards` and the advisor's own loop guard: both bounds speak
 * with one wording, while each wraps it in the message shape its own agent
 * converts to LLM context (the primary maps custom messages, the advisor runs
 * the default converter that keeps only LLM-native roles).
 */
export function renderToolCallLoopRedirect(detection: RepeatedToolCallDetection): string {
	const base = {
		tool_name: detection.toolName,
		count: detection.count,
		result_summary: detection.resultSummary || "(no text result)",
	};
	if (detection.kind === "unresolved_tool_call") {
		return prompt.render(unresolvedToolCallLoopRedirectTemplate, {
			...base,
			arguments_summary: detection.argumentsSummary,
		});
	}
	if (detection.cycle) {
		return prompt.render(cyclicToolCallLoopRedirectTemplate, {
			...base,
			cycle_length: detection.cycle.length,
			cycle_summary: detection.cycle.summary,
		});
	}
	return prompt.render(toolCallLoopRedirectTemplate, {
		...base,
		arguments_summary: detection.argumentsSummary,
	});
}

export function toolCallLoopRedirectDetails(detection: RepeatedToolCallDetection): ToolCallLoopRedirectDetails {
	return {
		kind: detection.kind,
		toolName: detection.toolName,
		count: detection.count,
		...(detection.cycle ? { cycle: detection.cycle } : {}),
		argumentsSummary: detection.argumentsSummary,
		resultSummary: detection.resultSummary,
	};
}
