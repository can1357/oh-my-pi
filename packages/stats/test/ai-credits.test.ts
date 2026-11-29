import { describe, expect, it } from "bun:test";
import { initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { getOverallStats, getStatsByProvider, refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import { message, minutes, USAGE } from "./helpers/ustats2";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-ai-credits-");

const copilot = (entryId: string, at: number, usage: Partial<typeof USAGE>) =>
	message(entryId, { provider: "github-copilot", timestamp: minutes(at), usage: { ...USAGE, ...usage } });

describe("AI credits in stats", () => {
	it("reports no total, not zero, until a request carries a billing frame; live and rolled totals agree", async () => {
		await initDb();
		insertMessageStats([message("a", { provider: "openai-codex" }), message("b", { provider: "github-copilot" })]);
		expect(getOverallStats(null).totalAiuNano).toBeNull();

		insertMessageStats([
			copilot("c", 20, { aiu: { nano: 436_590_000 } }),
			copilot("d", 30, { aiu: { nano: 6_790_000 } }),
		]);
		expect(getOverallStats(null).totalAiuNano).toBe(443_380_000);

		await refreshRollups();
		expect(getOverallStats(null).totalAiuNano).toBe(443_380_000);
		const byProvider = new Map(getStatsByProvider(null).map(p => [p.provider, p.totalAiuNano]));
		expect(byProvider.get("github-copilot")).toBe(443_380_000);
		expect(byProvider.get("openai-codex")).toBeNull();
	});

	it("stores a malformed charge as unknown, apart from the premium count", async () => {
		await initDb();
		const malformed = [Number.NaN, -1, "12" as unknown as number];
		insertMessageStats(malformed.map((nano, i) => copilot(`bad${i}`, 40 + i, { premiumRequests: 1, aiu: { nano } })));
		expect(getOverallStats(null)).toMatchObject({ totalAiuNano: null, totalPremiumRequests: 3 });
	});
});
