/**
 * The pre-plan selection plan mode journals on its `mode_change` entries, so a reopened session can return to the
 * model, effort and service tiers it used before planning. Every mode host writes and reads it through these helpers.
 */
import { coerceServiceTierByFamily, type ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

/** The service tiers that go with the pre-plan model; plan mode returns both or neither. */
export interface PrePlanServiceTiers {
	tiers: ServiceTierByFamily;
	/** A role had a fast preference on entry: the tiers return even when every preference is cleared while planning. */
	roleFast: boolean;
}

export interface PrePlanSelection {
	/** The pre-plan model as `formatModelStringWithRouting` prints it. */
	identity: string;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** The role that model was assigned for; none for a temporary selection. */
	role?: string;
	serviceTiers?: PrePlanServiceTiers;
}

/** The journal fields for `selection`; none without one. */
export function prePlanJournalData(selection: PrePlanSelection | undefined): Record<string, unknown> {
	if (!selection) return {};
	return {
		prePlanModelIdentity: selection.identity,
		...(selection.thinkingLevel !== undefined ? { prePlanThinkingLevel: selection.thinkingLevel } : {}),
		...(selection.role !== undefined ? { prePlanModelRole: selection.role } : {}),
		...(selection.serviceTiers ? { prePlanServiceTiers: selection.serviceTiers } : {}),
	};
}

/** The pre-plan selection a `mode_change` entry's data carries, if any. */
export function readPrePlanJournalData(data: Record<string, unknown> | undefined): PrePlanSelection | undefined {
	const identity = data?.prePlanModelIdentity;
	if (typeof identity !== "string") return undefined;
	const level = data?.prePlanThinkingLevel;
	const thinkingLevel = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
	const role = data?.prePlanModelRole;
	const serviceTiers = data?.prePlanServiceTiers;
	return {
		identity,
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(typeof role === "string" ? { role } : {}),
		...(isRecord(serviceTiers) && isRecord(serviceTiers.tiers)
			? {
					serviceTiers: {
						tiers: coerceServiceTierByFamily(serviceTiers.tiers) ?? {},
						roleFast: serviceTiers.roleFast === true,
					},
				}
			: {}),
	};
}
