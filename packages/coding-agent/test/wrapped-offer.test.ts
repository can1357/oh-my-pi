import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	claimWrappedOffer,
	defaultWrappedYear,
	isWrappedEligible,
	WRAPPED_MIN_ACTIVE_DAYS,
	WRAPPED_MIN_PROMPTS,
	wrappedOfferClaimed,
	wrappedSeasonYear,
} from "@oh-my-pi/pi-coding-agent/wrapped/offer";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("wrappedSeasonYear", () => {
	it.each([
		["Nov 30 is before the season", new Date(2026, 10, 30, 23, 59), undefined],
		["Dec 1 opens that year's season", new Date(2026, 11, 1, 0, 0), 2026],
		["Dec 31 is still that year's season", new Date(2026, 11, 31, 23, 59), 2026],
		["Jan 15 is the previous year's last season day", new Date(2027, 0, 15, 23, 59), 2026],
		["Jan 16 is after the season", new Date(2027, 0, 16, 0, 0), undefined],
	])("%s", (_label, now, expected) => {
		expect(wrappedSeasonYear(now)).toBe(expected);
	});

	it("defaults /wrapped to the season's year, else the current year", () => {
		expect(defaultWrappedYear(new Date(2027, 0, 10))).toBe(2026);
		expect(defaultWrappedYear(new Date(2027, 5, 10))).toBe(2027);
	});
});

describe("isWrappedEligible", () => {
	const report = (prompts: number, activeDays: number) => ({ voice: { prompts }, time: { activeDays } });

	it("needs both the prompt and active-day minimums", () => {
		expect(isWrappedEligible(report(WRAPPED_MIN_PROMPTS, WRAPPED_MIN_ACTIVE_DAYS))).toBe(true);
		expect(isWrappedEligible(report(WRAPPED_MIN_PROMPTS - 1, WRAPPED_MIN_ACTIVE_DAYS))).toBe(false);
		expect(isWrappedEligible(report(WRAPPED_MIN_PROMPTS, WRAPPED_MIN_ACTIVE_DAYS - 1))).toBe(false);
	});
});

describe("Wrapped offer claim", () => {
	let dir: TempDir | undefined;

	afterEach(async () => {
		AgentStorage.close();
		await dir?.remove();
		dir = undefined;
	});

	function openStorage(): Promise<AgentStorage> {
		dir ??= TempDir.createSync("omp-wrapped-offer-");
		return AgentStorage.open(path.join(dir.path(), "agent.db"));
	}

	it("peeks without claiming, then claims each year exactly once", async () => {
		const storage = await openStorage();
		expect(wrappedOfferClaimed(storage, 2026)).toBe(false);
		// The peek must not consume the offer.
		expect(wrappedOfferClaimed(storage, 2026)).toBe(false);
		expect(claimWrappedOffer(storage, 2026)).toBe(true);
		expect(wrappedOfferClaimed(storage, 2026)).toBe(true);
		expect(claimWrappedOffer(storage, 2026)).toBe(false);
		expect(wrappedOfferClaimed(storage, 2027)).toBe(false);
		expect(claimWrappedOffer(storage, 2027)).toBe(true);
	});

	it("keeps the claim for a later omp process", async () => {
		expect(claimWrappedOffer(await openStorage(), 2026)).toBe(true);
		AgentStorage.close();
		const reopened = await openStorage();
		expect(wrappedOfferClaimed(reopened, 2026)).toBe(true);
		expect(claimWrappedOffer(reopened, 2026)).toBe(false);
	});
});
