/**
 * `/goal` argument parsing and reporting shared by the interactive command and
 * the RPC goal controller, so both hosts accept the same forms and say the same things.
 */
import type { GoalModeState } from "../../goals/state";
import { formatCoarseDuration } from "../../modes/view-model/chrome/format";

export type GoalSubcommand = "set" | "show" | "pause" | "resume" | "drop" | "budget";

const GOAL_SUBCOMMANDS = new Set<GoalSubcommand>(["set", "show", "pause", "resume", "drop", "budget"]);
export const GOAL_ALREADY_ACTIVE = "Goal mode is already active. Use /goal to manage it, or /goal drop to start over.";
export const GOAL_RESUME_FIRST = "Resume the current goal first, or drop it before setting a new objective.";

/**
 * Split `/goal` arguments into a known subcommand and the text after it.
 * @param args raw text after `/goal`
 * @returns the subcommand (undefined when the first word is not one) and the remaining text
 */
export function parseGoalSubcommand(args: string): {
	sub: GoalSubcommand | undefined;
	rest: string;
} {
	const trimmed = args.trim();
	if (!trimmed) return { sub: undefined, rest: "" };
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return { sub: undefined, rest: trimmed };
	const first = match[1].toLowerCase();
	if (GOAL_SUBCOMMANDS.has(first as GoalSubcommand)) {
		return { sub: first as GoalSubcommand, rest: match[2]?.trim() ?? "" };
	}
	return { sub: undefined, rest: trimmed };
}

/**
 * Parse a `/goal budget` argument.
 * @param raw a positive integer token budget, or `off` to clear it
 * @returns the new budget (undefined clears it), or the refusal to show
 */
export function parseGoalBudget(raw: string): number | undefined | { error: string } {
	const trimmed = raw.trim().toLowerCase();
	if (trimmed === "off") return undefined;
	// The whole argument must be the number: `12k` or `1e6` is refused, not read as 12 or 1.
	const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
	if (!Number.isSafeInteger(parsed) || parsed <= 0)
		return { error: "Goal budget must be a positive integer or `off`." };
	return parsed;
}

/**
 * Describe a goal for `/goal show`: objective, status, token use and time spent.
 * @param state the session's goal mode state
 * @returns one line per field
 */
export function formatGoalDetails(state: GoalModeState): string {
	const { goal } = state;
	const used = goal.tokensUsed.toLocaleString();
	const budgetLine =
		goal.tokenBudget !== undefined
			? `${used} / ${goal.tokenBudget.toLocaleString()} (${Math.max(0, goal.tokenBudget - goal.tokensUsed).toLocaleString()} left)`
			: `${used} (no budget)`;
	return [
		`Objective: ${goal.objective}`,
		`Status: ${goal.status}${state.enabled ? "" : " (paused)"}`,
		`Tokens: ${budgetLine}`,
		`Time spent: ${formatCoarseDuration(goal.timeUsedSeconds * 1000)}`,
	].join("\n");
}
