import { describe, expect, it } from "bun:test";
import { resolveGoalAdmission } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import type { Goal } from "@oh-my-pi/pi-tui/tools/goal";

function goal(overrides: Partial<Goal> = {}): Goal {
	return {
		id: "g1",
		objective: "o",
		status: "active",
		tokenBudget: undefined,
		tokensUsed: 0,
		timeUsedSeconds: 0,
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

function state(overrides: Partial<GoalModeState> = {}, g: Partial<Goal> = {}): GoalModeState {
	return { enabled: true, mode: "active", goal: goal(g), ...overrides };
}

describe("goal admission", () => {
	it("refuses admission once usage reaches the token budget", () => {
		expect(resolveGoalAdmission(state({}, { tokenBudget: 10, tokensUsed: 10 }))).toEqual({
			admit: false,
			reason: "budget-exhausted",
		});
		expect(resolveGoalAdmission(state({}, { tokenBudget: 10, tokensUsed: 11 })).reason).toBe("budget-exhausted");
	});

	it("admits a goal that is under its budget, or has no budget", () => {
		expect(resolveGoalAdmission(state({}, { tokenBudget: 10, tokensUsed: 9 }))).toEqual({ admit: true });
		expect(resolveGoalAdmission(state({}, { tokenBudget: undefined, tokensUsed: 999 }))).toEqual({ admit: true });
	});

	it("refuses when there is no goal, or the goal is disabled or terminal", () => {
		expect(resolveGoalAdmission(undefined).reason).toBe("no-goal");
		expect(resolveGoalAdmission(state({ enabled: false })).reason).toBe("disabled");
		expect(resolveGoalAdmission(state({}, { status: "complete" })).reason).toBe("complete");
		expect(resolveGoalAdmission(state({}, { status: "dropped" })).reason).toBe("dropped");
		expect(resolveGoalAdmission(state({}, { status: "paused" })).reason).toBe("paused");
	});
});
