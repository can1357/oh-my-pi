import { isRecord } from "@oh-my-pi/pi-utils";

/**
 * Custom session entry a mode host appends when the user approves a plan in its review; extensions cannot write it.
 * The approved plan reaches the agent as a harness message, which proves no approval.
 */
export const PLAN_APPROVAL_ENTRY = "plan-approval";

/** A plan the user approved, as the review showed it to them. */
export interface PlanApproval {
	plan: string;
	timestamp: number;
}

/** Whether a custom entry's `data` has the {@link PlanApproval} shape. */
export function isPlanApproval(value: unknown): value is PlanApproval {
	return isRecord(value) && typeof value.plan === "string" && typeof value.timestamp === "number";
}

/** Lines of the plan an approval dialog shows: clients render it inline, and a long plan blows it out. */
const PREVIEW_LINES = 12;

/** The start of `plan` as an approval dialog shows it. */
export function planPreview(plan: string): string {
	const lines = plan.split("\n");
	return lines.slice(0, PREVIEW_LINES).join("\n") + (lines.length > PREVIEW_LINES ? "\n…" : "");
}
