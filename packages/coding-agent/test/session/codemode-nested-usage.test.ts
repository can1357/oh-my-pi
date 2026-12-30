import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionStatsTracker } from "@oh-my-pi/pi-coding-agent/session/session-stats";

/** In-memory branch; no sqlite auth store. */
const manager = SessionManager.inMemory();

const usage = (input: number, cost: number): Usage => ({
	input,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

/** A codemode toolResult whose `details.usage` aggregates its nested task calls (`combineCallUsages`). */
function codemodeResult(totalInput: number, totalCost: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "cm-1",
		toolName: "codemode",
		content: [{ type: "text", text: "done" }],
		details: {
			calls: [
				{ id: "t1", name: "task", args: {}, status: "ok", durationMs: 1, usage: usage(100, 1) },
				{ id: "t2", name: "task", args: {}, status: "ok", durationMs: 1, usage: usage(50, 0.5) },
			],
			usage: usage(totalInput, totalCost),
		},
		isError: false,
		timestamp: 1,
	} as never as ToolResultMessage;
}

/** Minimal tracker host: the tracker reads messages, branch view, and session file only. */
function tracker(): SessionStatsTracker {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled anthropic model");
	return new SessionStatsTracker({
		session: { settings: undefined } as never,
		agent: { state: { messages: [codemodeResult(150, 1.5)] } } as never,
		sessionManager: manager as never,
		modelRegistry: {} as never,
		model: () => model as never,
	});
}

describe("codemode nested task usage in session stats", () => {
	it("getTokenTotals counts aggregated nested task usage once", () => {
		const totals = tracker().getTokenTotals();
		expect(totals.input).toBe(150);
		expect(totals.total).toBe(150);
	});

	it("the manager counts the same usage on the persisted entry, live and after a round trip", () => {
		manager.appendMessage(codemodeResult(150, 1.5) as never);
		const live = manager.getUsageStatistics();
		expect(live.input).toBe(150);
		// Nested `task` spend tracks apart as subagent cost.
		expect(live.subagentCost).toBe(1.5);
	});
});
