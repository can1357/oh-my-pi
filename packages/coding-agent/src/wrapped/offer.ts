/**
 * omp Wrapped season and one-time offer rules. Pure apart from the notice claim, which goes
 * through `AgentStorageApi` so concurrent omp windows offer a year's recap exactly once.
 */
import type { WrappedTime, WrappedVoice } from "@oh-my-pi/omp-stats/shared-types";
import type { AgentStorageApi } from "../session/agent-storage";

/** Prompts a year needs before its Wrapped is worth showing. */
export const WRAPPED_MIN_PROMPTS = 50;
/** Active days a year needs before its Wrapped is worth showing. */
export const WRAPPED_MIN_ACTIVE_DAYS = 3;
/** Last January day (inclusive) the previous year's Wrapped is still in season. */
const SEASON_JANUARY_END = 15;

/** The year whose Wrapped is in season at `now` (local time): December → that year, Jan 1–15 → the previous one. */
export function wrappedSeasonYear(now: Date): number | undefined {
	const month = now.getMonth();
	if (month === 11) return now.getFullYear();
	if (month === 0 && now.getDate() <= SEASON_JANUARY_END) return now.getFullYear() - 1;
	return undefined;
}

/** The year `/wrapped` and `omp wrapped` take as an argument: four digits, else undefined. */
export function parseWrappedYear(text: string): number | undefined {
	return /^\d{4}$/.test(text) ? Number(text) : undefined;
}

/** The year `/wrapped` opens without an argument: the season's year, else the current year to date. */
export function defaultWrappedYear(now: Date): number {
	return wrappedSeasonYear(now) ?? now.getFullYear();
}

/** Whether `report` holds enough activity to present. */
export function isWrappedEligible(report: {
	voice: Pick<WrappedVoice, "prompts">;
	time: Pick<WrappedTime, "activeDays">;
}): boolean {
	return report.voice.prompts >= WRAPPED_MIN_PROMPTS && report.time.activeDays >= WRAPPED_MIN_ACTIVE_DAYS;
}

/** The notice-claim key of `year`'s startup offer. */
export function wrappedOfferKey(year: number): string {
	return `wrapped-offer:${year}`;
}

/** Whether `year`'s offer was already shown by any omp process; read-only, so it never consumes the offer. */
export function wrappedOfferClaimed(storage: Pick<AgentStorageApi, "noticeClaimed">, year: number): boolean {
	return storage.noticeClaimed(wrappedOfferKey(year));
}

/**
 * Claim `year`'s offer at the moment it shows: true for exactly one claim across processes.
 * The claim outlives the season (ending Jan 15 of `year + 1`) until local Jan 1 of `year + 2`.
 */
export function claimWrappedOffer(storage: Pick<AgentStorageApi, "claimNotice">, year: number): boolean {
	return storage.claimNotice(wrappedOfferKey(year), new Date(year + 2, 0, 1).getTime());
}

/**
 * Watching `year` by hand (`/wrapped`, `omp wrapped`) while it is in season spends its startup offer,
 * so startup never asks about a recap the user already saw.
 */
export function spendWrappedOffer(storage: Pick<AgentStorageApi, "claimNotice">, year: number, now: Date): void {
	if (year === wrappedSeasonYear(now)) claimWrappedOffer(storage, year);
}

/** What `/wrapped` and `omp wrapped` report when `year` has too little activity to present. */
export function notEnoughActivityMessage(year: number): string {
	return `Not enough omp activity in ${year} yet`;
}
