/**
 * The pre-plan selection plan mode journals on its `mode_change` entries, so a reopened session can return to the
 * model and effort it used before planning. Every mode host writes and reads it through these helpers.
 */
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

export interface PrePlanSelection {
	/** The pre-plan model as `formatModelStringWithRouting` prints it. */
	identity: string;
	thinkingLevel?: ConfiguredThinkingLevel;
}

/** The journal fields for `selection`; none without one. */
export function prePlanJournalData(selection: PrePlanSelection | undefined): Record<string, unknown> {
	if (!selection) return {};
	return {
		prePlanModelIdentity: selection.identity,
		...(selection.thinkingLevel !== undefined ? { prePlanThinkingLevel: selection.thinkingLevel } : {}),
	};
}

/** The pre-plan selection a `mode_change` entry's data carries, if any. */
export function readPrePlanJournalData(data: Record<string, unknown> | undefined): PrePlanSelection | undefined {
	const identity = data?.prePlanModelIdentity;
	if (typeof identity !== "string") return undefined;
	const level = data?.prePlanThinkingLevel;
	const thinkingLevel = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
	return thinkingLevel === undefined ? { identity } : { identity, thinkingLevel };
}
