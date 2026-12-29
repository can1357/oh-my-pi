import { beforeAll, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { neuralwattUsageProvider } from "@oh-my-pi/pi-ai/usage/neuralwatt";
import { formatUsageBreakdown } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import { renderUsageReports } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme } from "../src/ui/theme/service";

beforeAll(() => initTheme());

function render(provider: string, label: string, amount: UsageLimit["amount"]) {
	const limit: UsageLimit = { id: label, label, scope: { provider }, amount, status: "ok" };
	const report: UsageReport = { provider, fetchedAt: Date.now(), limits: [limit] };
	return {
		cli: stripVTControlCharacters(formatUsageBreakdown([report], [], Date.now())),
		tui: stripVTControlCharacters(renderUsageReports([report], currentTheme(), Date.now(), 100)),
	};
}

it("shows what is left of Neuralwatt energy and credits in omp usage and /usage", () => {
	const energy = render("neuralwatt", "Daily free", {
		used: 0.0421,
		limit: 0.15,
		remaining: 0.1079,
		usedFraction: 0.28,
		unit: "kwh",
	});
	const credits = render("neuralwatt", "API credits", {
		used: 2.8,
		limit: 12,
		remaining: 9.2,
		usedFraction: 0.23,
		unit: "usd",
	});
	const plan = render("neuralwatt", "Subscription", {
		used: 1.2,
		limit: 4,
		remaining: 2.8,
		usedFraction: 0.3,
		unit: "kwh",
	});
	for (const view of ["cli", "tui"] as const) {
		expect(energy[view]).toContain("0.0421 / 0.15 kWh · 0.1079 kWh left");
		expect(credits[view]).toContain("$2.80 / $12.00 · $9.20 left");
		expect(plan[view]).toContain("1.2 / 4 kWh · 2.8 kWh left");
	}
});

const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

async function neuralwattReport(quota: object): Promise<UsageReport> {
	const report = await neuralwattUsageProvider.fetchUsage(
		{ provider: "neuralwatt", credential: { type: "api_key", apiKey: "nw-key" } },
		{ fetch: Object.assign(async () => Response.json(quota), { preconnect: fetch.preconnect }) },
	);
	return report!;
}

function renderPanel(reports: UsageReport[]): string {
	return stripVTControlCharacters(renderUsageReports(reports, currentTheme(), Date.now(), 100));
}

it("does not show free energy or a key's spending cap as blocked by spent energy", async () => {
	const panel = async (freeUsed: number) =>
		renderPanel([
			await neuralwattReport({
				daily_free_energy: { kwh_included: 0.2, kwh_used: freeUsed, reset_at: inHours(9) },
				subscription: { kwh_included: 4, kwh_used: 4, kwh_reset_date: inHours(200) },
				key: { allowance: { limit_usd: 3, period: "daily", spent_usd: 1, remaining_usd: 2, reset_at: inHours(9) } },
			}),
		]);
	expect(await panel(0.05)).toContain("0.05 / 0.2 kWh · 0.15 kWh left");
	expect(await panel(0.2)).toContain("$1.00 / $3.00 · $2.00 left");
});

it("shows daily free energy as unusable while the key's spending cap blocks it", async () => {
	for (const [period, resetHours] of [
		["daily", 9],
		["weekly", 57],
	] as const) {
		const panel = renderPanel([
			await neuralwattReport({
				daily_free_energy: { kwh_included: 0.2, kwh_used: 0.05, reset_at: inHours(9) },
				key: {
					allowance: {
						limit_usd: 20,
						period,
						spent_usd: 20,
						remaining_usd: 0,
						blocked: true,
						reset_at: inHours(resetHours),
					},
				},
			}),
		]);
		expect(panel).toContain("· 0 kWh left");
		expect(panel).toContain(`Blocked until Key allowance (${period}) resets`);
	}
});

it("says a key is blocked without color and counts none of its cap as usable", async () => {
	const usage = async (blocked: boolean) =>
		stripVTControlCharacters(
			formatUsageBreakdown(
				[
					await neuralwattReport({
						key: { allowance: { limit_usd: 20, period: "weekly", spent_usd: 19, remaining_usd: 1, blocked } },
					}),
				],
				[],
				Date.now(),
			),
		);
	const open = await usage(false);
	expect(open).not.toContain("Blocked");
	expect(open).toContain("0.05× quota left");
	const blocked = await usage(true);
	expect(blocked).toContain("Blocked");
	expect(blocked).toContain("$19.00 / $20.00");
	expect(blocked).toContain("0.00× quota left");
});

it("numbers unnamed keys the same way in every /usage row", async () => {
	const daily = (used: number) => ({ kwh_included: 1, kwh_used: used, reset_at: inHours(9) });
	const uncapped = await neuralwattReport({ daily_free_energy: daily(0.99), key: { allowance: null } });
	const capped = await neuralwattReport({
		daily_free_energy: daily(0.25),
		key: { allowance: { limit_usd: 20, period: "weekly", spent_usd: 5, remaining_usd: 15, reset_at: inHours(57) } },
	});
	for (const reports of [
		[uncapped, capped],
		[capped, uncapped],
	]) {
		const lines = renderPanel(reports).split("\n");
		const names = (title: string) => lines[lines.findIndex(line => line.includes(title)) + 1]!.match(/account \d/g);
		// The fuller, uncapped key leads the shared row; only the other one has a cap row.
		expect(names("Daily free")).toEqual(["account 1", "account 2"]);
		expect(names("Key allowance")).toEqual(["account 2"]);
	}
});

it("shows an overdrawn dollar balance as debt for any provider", () => {
	for (const provider of ["neuralwatt", "venice"]) {
		const { cli, tui } = render(provider, "Balance", { remaining: -1.5, unit: "usd" });
		expect(cli).toContain("$1.50 debt");
		expect(tui).toContain("$1.50 debt");
	}
});

it("keeps other providers' dollar limits on used and percentage", () => {
	const { cli } = render("cursor", "Plan", { used: 3, limit: 12, remaining: 9, usedFraction: 0.25, unit: "usd" });
	expect(cli).toContain("$3.00 / $12.00 · 25.0% used");
});
