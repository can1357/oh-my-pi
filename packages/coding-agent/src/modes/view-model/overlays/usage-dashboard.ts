import type { UsageUnavailableDetail } from "@oh-my-pi/pi-ai";

/** A connected account whose usage lookup produced no attributable report. */
export interface UnavailableUsageAccount {
	provider: string;
	label: string;
	reason?: string;
	detail?: UsageUnavailableDetail;
}
