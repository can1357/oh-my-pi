/**
 * The pre-plan selection plan mode journals on its `mode_change` entries, so a reopened session can return to the
 * model, effort and service tiers it used before planning. Every mode host writes and reads it through these helpers.
 */
import { coerceServiceTierByFamily, type ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

export interface PrePlanSelection {
	/** The pre-plan model as `formatModelStringWithRouting` prints it. */
	identity: string;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** The role that model was assigned for; none for a temporary selection. */
	role?: string;
}

/** The journal fields for `selection`; none without one. */
export function prePlanJournalData(selection: PrePlanSelection | undefined): Record<string, unknown> {
	if (!selection) return {};
	return {
		prePlanModelIdentity: selection.identity,
		...(selection.thinkingLevel !== undefined ? { prePlanThinkingLevel: selection.thinkingLevel } : {}),
		...(selection.role !== undefined ? { prePlanModelRole: selection.role } : {}),
	};
}

/** The pre-plan selection a `mode_change` entry's data carries, if any. */
export function readPrePlanJournalData(data: Record<string, unknown> | undefined): PrePlanSelection | undefined {
	const identity = data?.prePlanModelIdentity;
	if (typeof identity !== "string") return undefined;
	const level = data?.prePlanThinkingLevel;
	const thinkingLevel = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
	const role = data?.prePlanModelRole;
	return {
		identity,
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(typeof role === "string" ? { role } : {}),
	};
}

/** The journal field for the service tiers plan mode's PLAN fast preference replaced; none without a snapshot. */
export function prePlanServiceTierJournalData(tiers: ServiceTierByFamily | undefined): Record<string, unknown> {
	return tiers ? { prePlanServiceTier: tiers } : {};
}

/** The pre-plan service tiers a `mode_change` entry's data carries (`{}` is the standard tier), if any. */
export function readPrePlanServiceTierJournalData(
	data: Record<string, unknown> | undefined,
): ServiceTierByFamily | undefined {
	const tiers = data?.prePlanServiceTier;
	return isRecord(tiers) ? (coerceServiceTierByFamily(tiers) ?? {}) : undefined;
}
