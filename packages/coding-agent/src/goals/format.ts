import type { GoalModeState } from "./state";

export interface GoalDetailsFormatOptions {
	/** Formats elapsed seconds; defaults to `${seconds}s`. */
	formatTimeUsed?: (seconds: number) => string;
}

/** Shared multi-line goal detail rendering for interactive and text hosts. */
export function formatGoalDetails(state: GoalModeState, options?: GoalDetailsFormatOptions): string {
	const { goal } = state;
	const used = goal.tokensUsed.toLocaleString();
	const budget =
		goal.tokenBudget !== undefined
			? `${used} / ${goal.tokenBudget.toLocaleString()} (${Math.max(0, goal.tokenBudget - goal.tokensUsed).toLocaleString()} left)`
			: `${used} (no budget)`;
	const timeUsed = options?.formatTimeUsed?.(goal.timeUsedSeconds) ?? `${goal.timeUsedSeconds}s`;
	return [
		`Objective: ${goal.objective}`,
		`Status: ${goal.status}${state.enabled ? "" : " (paused)"}`,
		`Tokens: ${budget}`,
		`Time spent: ${timeUsed}`,
	].join("\n");
}
