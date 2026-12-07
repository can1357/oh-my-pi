import { describe, expect, it } from "bun:test";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import { GoalTool, type GoalToolInput } from "@oh-my-pi/pi-coding-agent/goals/tools/goal-tool";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type { Goal } from "@oh-my-pi/pi-coding-agent/tools/details/goal";

function goalState(goal: Partial<Goal> = {}, enabled = goal.status !== "paused"): GoalModeState {
	return {
		enabled,
		mode: "active",
		goal: {
			id: "goal-1",
			objective: "Ship it",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 0,
			updatedAt: 0,
			...goal,
		},
	};
}

/** GoalTool wired to a real GoalRuntime over in-memory state. */
function createToolHarness(initialState?: GoalModeState) {
	let state = structuredClone(initialState);
	const getState = () => structuredClone(state);
	const runtime = new GoalRuntime({
		getState,
		setState: next => {
			state = structuredClone(next);
		},
		getCurrentUsage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
		emit: async () => {},
		persist: () => {},
		sendHiddenMessage: async () => {},
		now: () => 0,
	});
	const tool = new GoalTool({ getGoalRuntime: () => runtime, getGoalModeState: getState } as ToolSession);
	return { tool, runtime, getState };
}

describe("GoalTool", () => {
	it("propagates an abort even when the confirmation resolves false", async () => {
		const { tool, runtime, getState } = createToolHarness();
		const controller = new AbortController();
		const confirmation = Promise.withResolvers<boolean>();
		runtime.setCreateConfirmation(() => confirmation.promise);
		const creating = tool.execute("call", { op: "create", objective: "Ship it" }, controller.signal);
		controller.abort();
		confirmation.resolve(false);
		await expect(creating).rejects.toMatchObject({ name: "AbortError" });
		expect(getState()).toBeUndefined();
	});

	it("creates a goal from the trimmed objective and requested budget", async () => {
		const h = createToolHarness();
		const created = await h.tool.execute("call", { op: "create", objective: "  Create route  ", token_budget: 10 });

		expect(created.details).toMatchObject({
			op: "create",
			goal: { objective: "Create route", tokenBudget: 10, status: "active" },
			remainingTokens: 10,
			completionBudgetReport: null,
		});
		expect(h.getState()).toMatchObject({ enabled: true, goal: { objective: "Create route" } });
	});

	it("completes with the budget report and flips state to exiting with enabled cleared (fix #1)", async () => {
		const h = createToolHarness(
			goalState({ objective: "Complete route", tokensUsed: 7, timeUsedSeconds: 3, tokenBudget: 10 }),
		);
		const report =
			"Goal achieved. Report final budget usage to the user: tokens used: 7 of 10; time used: 3 seconds.";

		const completed = await h.tool.execute("call", { op: "complete" });

		expect(completed.details).toMatchObject({ op: "complete", remainingTokens: 3, completionBudgetReport: report });
		expect(completed.content[0]).toEqual({
			type: "text",
			text: `Goal: Complete route\nStatus: complete\nTokens: 7 used / 10 budget\nRemaining tokens: 3\n\n${report}`,
		});
		expect(h.getState()).toMatchObject({
			enabled: false,
			mode: "exiting",
			reason: "completed",
			goal: { status: "complete" },
		});
	});

	it.each<[string, GoalModeState | undefined, GoalToolInput, string]>([
		[
			"create when a goal already exists",
			goalState({ objective: "Existing" }),
			{ op: "create", objective: "New goal", token_budget: 10 },
			"cannot create a new goal because this session already has a goal",
		],
		["complete with no goal", undefined, { op: "complete" }, "cannot complete goal because no goal is active"],
		[
			"create with a whitespace objective",
			undefined,
			{ op: "create", objective: "   \t\n" },
			"objective is required when op=create",
		],
		...[0, -5].map((budget): [string, undefined, GoalToolInput, string] => [
			`create with token_budget ${budget}`,
			undefined,
			{ op: "create", objective: "Ship it", token_budget: budget },
			"token_budget must be a positive integer when provided",
		]),
	])("rejects %s without changing state", async (_name, initial, params, error) => {
		const h = createToolHarness(initial);
		await expect(h.tool.execute("call", params)).rejects.toThrow(error);
		expect(h.getState()).toEqual(initial);
	});

	it.each<[string, GoalModeState, GoalToolInput, Goal["status"], Partial<GoalModeState> | undefined, boolean | null]>([
		[
			"complete finishes a paused goal",
			goalState({ status: "paused" }),
			{ op: "complete" },
			"complete",
			{ enabled: false },
			null,
		],
		[
			"create is allowed after the previous goal completed",
			{ ...goalState({ status: "complete" }, false), mode: "exiting", reason: "completed" },
			{ op: "create", objective: "Next goal" },
			"active",
			{ enabled: true, goal: expect.objectContaining({ objective: "Next goal" }) },
			null,
		],
		[
			"get returns a paused goal even when disabled",
			goalState({ status: "paused" }),
			{ op: "get" },
			"paused",
			{ enabled: false },
			null,
		],
		["pause stops continuation", goalState(), { op: "pause" }, "paused", { enabled: false }, false],
		[
			"resume re-activates a paused goal",
			goalState({ status: "paused" }),
			{ op: "resume" },
			"active",
			{ enabled: true },
			true,
		],
		["drop clears goal state", goalState(), { op: "drop" }, "dropped", undefined, null],
	])("op %s", async (_name, initial, params, status, after, continues) => {
		const h = createToolHarness(initial);
		const result = await h.tool.execute("call", params);

		expect(result.details).toMatchObject({ op: params.op, goal: { status } });
		if (after) expect(h.getState()).toMatchObject({ ...after, goal: { status, ...after.goal } });
		else expect(h.getState()).toBeUndefined();
		if (continues !== null) expect(h.runtime.buildContinuationPrompt() !== undefined).toBe(continues);
	});

	it("auto-approves every op in write mode; always-ask prompts only for goal changes (#14368)", () => {
		const tool = new GoalTool({} as ToolSession);
		for (const op of ["get", "create", "complete", "pause", "resume", "drop"]) {
			expect(resolveApproval(tool, { op }, "write").policy).toBe("allow");
			expect(resolveApproval(tool, { op }, "always-ask").policy).toBe(op === "get" ? "allow" : "prompt");
		}
	});
});
