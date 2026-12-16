/** `/goal` subcommands shared by the TUI and text hosts (ACP/RPC). */
export const GOAL_SUBCOMMANDS = ["set", "show", "pause", "resume", "drop", "clear", "budget"] as const;

export type GoalSubcommand = (typeof GOAL_SUBCOMMANDS)[number];

const GOAL_SUBCOMMAND_SET: ReadonlySet<string> = new Set(GOAL_SUBCOMMANDS);

/** Split `/goal` arguments into a known subcommand and its remaining argument, or a bare objective. */
export function parseGoalSubcommand(args: string): { sub: GoalSubcommand | undefined; rest: string } {
	const trimmed = args.trim();
	if (!trimmed) return { sub: undefined, rest: "" };
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return { sub: undefined, rest: trimmed };
	const first = match[1].toLowerCase();
	if (GOAL_SUBCOMMAND_SET.has(first)) {
		return { sub: first as GoalSubcommand, rest: match[2]?.trim() ?? "" };
	}
	return { sub: undefined, rest: trimmed };
}

/**
 * Parse `/goal budget`'s argument: `off` clears the cap, any other value must be a
 * positive safe integer. Returns `null` when the argument is invalid.
 */
export function parseGoalBudget(raw: string): { tokenBudget: number | undefined } | null {
	const value = raw.trim().toLowerCase();
	if (value === "off") return { tokenBudget: undefined };
	if (!/^\d+$/.test(value)) return null;
	const tokenBudget = Number(value);
	return Number.isSafeInteger(tokenBudget) && tokenBudget > 0 ? { tokenBudget } : null;
}
