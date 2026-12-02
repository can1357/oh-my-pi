import { expect, it } from "bun:test";
import { runEvalBudget } from "../../src/eval/budget-bridge";
import type { GoalModeState } from "../../src/goals/state";
import type { UsageStatistics } from "../../src/session/session-entries";
import type { ToolSession } from "../../src/tools";

type TurnBudget = { total: number | null; spent: number; hard: boolean };

function budget(parts: { turn?: TurnBudget; goal?: { tokenBudget?: number; tokensUsed: number }; usage?: number }) {
	const goal = parts.goal && { enabled: true, mode: "active", goal: { id: "g1", status: "active", ...parts.goal } };
	const session = {
		getTurnBudget: parts.turn && (() => parts.turn),
		getGoalModeState: goal && (() => goal as GoalModeState),
		getUsageStatistics: parts.usage === undefined ? undefined : () => ({ output: parts.usage }) as UsageStatistics,
	} as unknown as ToolSession;
	return runEvalBudget({}, { session });
}

it.each([
	[
		"an active turn directive wins over Goal Mode",
		{ turn: { total: 200_000, spent: 5_000, hard: true }, goal: { tokenBudget: 100_000, tokensUsed: 4_200 } },
		{ total: 200_000, spent: 5_000, hard: true },
	],
	[
		"an advisory turn budget is hard:false",
		{ turn: { total: 50_000, spent: 1_000, hard: false } },
		{ total: 50_000, spent: 1_000, hard: false },
	],
	[
		"a ceiling-less turn directive falls through to a hard Goal Mode budget",
		{ turn: { total: null, spent: 7_777, hard: false }, goal: { tokenBudget: 100_000, tokensUsed: 4_200 } },
		{ total: 100_000, spent: 4_200, hard: true },
	],
	["a budgetless goal has no ceiling", { goal: { tokensUsed: 1_234 } }, { total: null, spent: 1_234, hard: false }],
	[
		"a ceiling-less turn still reports spend",
		{ turn: { total: null, spent: 333, hard: false } },
		{ total: null, spent: 333, hard: false },
	],
	["usage statistics supply spend", { usage: 777 }, { total: null, spent: 777, hard: false }],
	["an empty session spends nothing", {}, { total: null, spent: 0, hard: false }],
] as const)("runEvalBudget: %s", async (_label, parts, expected) => {
	expect(await budget(parts)).toEqual(expected);
});
