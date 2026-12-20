import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { renderUsageReports } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import * as activityClient from "@oh-my-pi/pi-coding-agent/stats/activity-client";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildUsageReportText } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";
import { filterUsageReportsForDisplay } from "@oh-my-pi/pi-coding-agent/utils/usage-display";
import { UsageDashboardModel } from "../src/ui/overlays/panels/usage-dashboard-model";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { nativeShell } from "./helpers/native-shell";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

function limit(id: string, label: string, usedFraction: number | undefined, scope: UsageLimit["scope"]): UsageLimit {
	return {
		id,
		label,
		scope,
		window: { id, label: "quota window" },
		amount: { usedFraction, unit: "percent" },
		status: "ok",
	};
}

function usageReports(): UsageReport[] {
	const provider = "meter-provider";
	const accountId = "account-1";
	return [
		{
			provider,
			fetchedAt: 1_700_000_000_000,
			limits: [
				limit("base", "Base quota", 0.2, { provider, accountId }),
				limit("zero-model-short", "Unused model short", 0, { provider, accountId, modelId: "unused-model" }),
				limit("zero-model-long", "Unused model long", 0, { provider, accountId, modelId: "unused-model" }),
				limit("zero-tier", "Unused tier", 0, { provider, accountId, tier: "unused-tier" }),
				limit("active-model", "Active model", 0.1, { provider, accountId, modelId: "active-model" }),
				limit("unknown-tier", "Unknown tier", undefined, { provider, accountId, tier: "unknown-tier" }),
			],
			metadata: { email: "user@example.test" },
		},
	];
}

function exhaustedCap(): UsageReport[] {
	const provider = "openai-codex";
	return [
		{
			provider,
			fetchedAt: 1_700_000_000_000,
			limits: [
				limit("primary", "Plan quota", 0, { provider }),
				{
					...limit("spend-cap", "Spend cap", 0, { provider, tier: "credits", shared: true }),
					status: "exhausted",
				},
			],
		},
	];
}

function usageSession(showZeroUsageMeters: boolean, reports: UsageReport[]) {
	const settings = Settings.isolated({ display: { showZeroUsageMeters }, "usage.refreshInterval": "off" });
	const { session } = createTestSession({ settings });
	spyOn(session, "fetchUsageReports").mockResolvedValue(reports);
	return session;
}

function buildAcpText(showZeroUsageMeters: boolean, reports = usageReports()): Promise<string> {
	return buildUsageReportText({ session: usageSession(showZeroUsageMeters, reports) });
}

/** Mirrors `showUsageDashboard`: the detail view renders the filtered reports. */
function buildTuiText(showZeroUsageMeters: boolean, reports = usageReports()): string {
	const displayReports = filterUsageReportsForDisplay(reports, { showZeroUsageMeters });
	return stripVTControlCharacters(renderUsageReports(displayReports, currentTheme(), Date.now(), 120));
}

describe("display.showZeroUsageMeters", () => {
	beforeAll(() => initTheme());
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeTestSessions();
	});

	for (const [label, build] of [
		["ACP text", buildAcpText],
		["TUI aggregate", buildTuiText],
	] as const) {
		it(`${label}: disabled hides only zero supplemental model and tier meters`, async () => {
			const text = await build(false);
			expect(text).toContain("Base quota");
			expect(text).toContain("Active model");
			expect(text).toContain("Unknown tier");
			expect(text).not.toContain("Unused model short");
			expect(text).not.toContain("Unused model long");
			expect(text).not.toContain("Unused tier");
		});

		it(`${label}: enabled preserves zero supplemental meters`, async () => {
			const text = await build(true);
			expect(text).toContain("Unused model short");
			expect(text).toContain("Unused model long");
			expect(text).toContain("Unused tier");
		});

		it(`${label}: keeps an exhausted spend cap when Codex reports zero percent used`, async () => {
			expect(await build(false, exhaustedCap())).toContain("Spend cap");
		});

		it(`${label}: disabled preserves a provider's sole scoped meter`, async () => {
			const provider = "scoped-provider";
			const reports: UsageReport[] = [
				{
					provider,
					fetchedAt: 1_700_000_000_000,
					limits: [limit("only", "Only quota", 0, { provider, tier: "core" })],
				},
			];
			expect(await build(false, reports)).toContain("Only quota");
		});
	}

	it("keeps an exhausted provider out of Untouched and filters unused meters after Refresh", async () => {
		const session = usageSession(false, usageReports());
		const ctx = createInteractiveModeContext({ settings: session.settings, session });
		await using ui = await nativeShell(ctx.shell);
		spyOn(activityClient, "loadDailyActivity").mockResolvedValue(undefined);
		const refresh = spyOn(UsageDashboardModel.prototype, "refresh");
		new SelectorController(ctx).showUsageDashboard(exhaustedCap());
		expect(JSON.stringify(ui.tree(ui.node("col", "overview").id))).toContain("Spend cap");
		ui.send({ ev: "select", sf: ui.sf, id: ui.node("tabs", "tabs").id, item: "detail" });
		expect(JSON.stringify(ui.node("table", "limits").p.rows)).toContain("Spend cap");
		ui.click("button", "refresh");
		await refresh.mock.results[0]?.value;
		const refreshed = JSON.stringify(ui.node("table", "limits").p.rows);
		expect(refreshed).toContain("Base quota");
		expect(refreshed).toContain("Active model");
		expect(refreshed).not.toContain("Unused model short");
		expect(refreshed).not.toContain("Unused tier");
	});
});
