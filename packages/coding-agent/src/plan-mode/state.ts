import type { ServiceTierByFamily } from "@oh-my-pi/pi-ai";

export interface PlanModeState {
	enabled: boolean;
	planFilePath: string;
	workflow?: "parallel" | "iterative";
	reentry?: boolean;
}

/** How entering plan mode treats the service tiers PLAN's fast preference replaces. */
export interface PlanModeStateOptions {
	/** The pre-plan tiers a resumed plan session journaled, returned when plan mode ends in place of PLAN's. */
	prePlanServiceTiers?: ServiceTierByFamily;
	/** `false` keeps PLAN's tier out of the transcript, for a caller that journals no plan mode a resume could leave. */
	persistServiceTier?: boolean;
	/** The host keeps the session's model when plan mode ends, so a role picked while planning sets the tiers returned to. */
	keepsModel?: boolean;
}
