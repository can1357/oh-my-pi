import type { AiuTotals } from "./aiu-billing";
import type { SessionSpend } from "./session-entries";

/** Spend of a session's subagent tree. */
export interface SubagentTreeSpend {
	cost: number;
	aiu?: AiuTotals;
}

/**
 * A session's spend split as the status line bills it. Completed `task` results carry their children's spend
 * inside `cost`, and the subagent tree's roll-up counts the same children, so the subagents take the larger.
 */
export function sessionSpend(cost: number, taskResultCost: number, treeCost: number, aiu?: AiuTotals): SessionSpend {
	return {
		own: Math.max(0, cost - taskResultCost),
		subagents: Math.max(treeCost, taskResultCost),
		...(aiu ? { aiu } : {}),
	};
}

/** `spend` above a fork's `baseline`: what the session spent since it was forked, never below zero. */
export function spendSinceFork(spend: SessionSpend, baseline: SessionSpend | undefined): SessionSpend {
	if (!baseline) return spend;
	const nano = Math.max(0, (spend.aiu?.nano ?? 0) - (baseline.aiu?.nano ?? 0));
	const unknownCalls = Math.max(0, (spend.aiu?.unknownCalls ?? 0) - (baseline.aiu?.unknownCalls ?? 0));
	return {
		own: Math.max(0, spend.own - baseline.own),
		subagents: Math.max(0, spend.subagents - baseline.subagents),
		...(nano > 0 || unknownCalls > 0 ? { aiu: { nano, unknownCalls } } : {}),
	};
}
