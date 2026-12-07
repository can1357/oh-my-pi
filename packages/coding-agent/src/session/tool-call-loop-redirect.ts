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
	/** The repeated calls returned the same results too; the redirect counts toward `model.toolCallLoopGuard.stopAfter`. */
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
	const { cycle } = detection;
	if (cycle) {
		return prompt.render(toolCallCycleRedirectTemplate, {
			count: detection.count,
			period: cycle.length,
			steps: cycle.map(call => ({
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

/**
 * Names the loop a detection reports, for the errors and notices that end a
 * looping run: "`bash` calls", "calls to tools that do not exist (latest
 * `wri`)" or "a 2-turn cycle of `sed`, `grep` calls".
 */
export function describeToolCallLoop(detection: RepeatedToolCallDetection): string {
	const { cycle } = detection;
	if (cycle) {
		const tools = [...new Set(cycle.map(call => `\`${call.toolName}\``))].join(", ");
		return `a ${cycle.length}-turn cycle of ${tools} calls`;
	}
	return detection.kind === "unresolved_tool_call"
		? `calls to tools that do not exist (latest \`${detection.toolName}\`)`
		: `\`${detection.toolName}\` calls`;
}

export function toolCallLoopRedirectDetails(detection: RepeatedToolCallDetection): ToolCallLoopRedirectDetails {
	return {
		kind: detection.kind,
		toolName: detection.toolName,
		count: detection.count,
		argumentsSummary: detection.argumentsSummary,
		resultSummary: detection.resultSummary,
		stalled: detection.stalled ?? false,
		...(detection.cycle && { cycle: detection.cycle }),
	};
}
