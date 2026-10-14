import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { renderUsageReports } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as activityClient from "@oh-my-pi/pi-coding-agent/stats/activity-client";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildUsageReportText } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";
import { filterUsageReportsForDisplay } from "@oh-my-pi/pi-coding-agent/utils/usage-display";
import { UsageDashboardModel } from "../src/ui/overlays/panels/usage-dashboard-model";
import { initTheme } from "../src/ui/theme/service";
import { nativeShell } from "./helpers/native-shell";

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

function settingsDouble(showZeroUsageMeters: boolean): Settings {
	return Settings.isolated({ display: { showZeroUsageMeters } });
}

async function buildAcpText(showZeroUsageMeters: boolean, reports = usageReports()): Promise<string> {
	return await buildUsageReportText({
		session: {
			settings: settingsDouble(showZeroUsageMeters),
			model: undefined,
			getSessionStats: () => ({}),
			fetchUsageReports: async () => reports,
			getUsageReportingModelSelectors: () => [],
		},
	} as never);
}

/** Mirrors `showUsageDashboard`: the detail view renders the filtered reports. */
function buildTuiText(showZeroUsageMeters: boolean, reports = usageReports()): string {
	const displayReports = filterUsageReportsForDisplay(reports, { showZeroUsageMeters });
	return stripVTControlCharacters(renderUsageReports(displayReports, currentTheme(), Date.now(), 120));
}

describe("display.showZeroUsageMeters", () => {
	beforeAll(() => initTheme());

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
	it("native dashboard detail filters zero meters on open and after refresh", async () => {
		await using ui = await nativeShell();
		const fresh = usageReports();
		const provider = fresh[0]!.provider;
		fresh[0]!.limits = [
			limit("fresh-base", "Fresh base", 0.3, { provider }),
			limit("fresh-zero", "Fresh unused", 0, { provider, modelId: "fresh-unused" }),
			limit("fresh-active", "Fresh active", 0.4, { provider, modelId: "fresh-active" }),
		];
		const ctx = {
			settings: settingsDouble(false),
			session: {
				settings: Settings.isolated(),
				model: undefined,
				modelRegistry: {
					authStorage: { credentials: { snapshot: () => ({ credentials: [] }) } },
				},
				getUsageReportingModelSelectors: () => [],
				fetchUsageReports: async () => fresh,
			},
			shell: ui.shell,
		} as unknown as InteractiveModeContext;
		const history = spyOn(activityClient, "loadDailyActivity").mockResolvedValue(undefined);
		const refresh = spyOn(UsageDashboardModel.prototype, "refresh");
		try {
			new SelectorController(ctx).showUsageDashboard(usageReports());
			ui.send({ ev: "select", sf: ui.sf, id: ui.node("tabs", "tabs").id, item: "detail" });
			const initialLimits = JSON.stringify(ui.node("table", "limits").p.rows);
			expect(initialLimits).toContain("Base quota");
			expect(initialLimits).not.toContain("Unused model short");
			expect(initialLimits).not.toContain("Unused tier");
			ui.click("button", "refresh");
			expect(refresh).toHaveBeenCalledTimes(1);
			await refresh.mock.results[0]?.value;
			const refreshedLimits = JSON.stringify(ui.node("table", "limits").p.rows);
			expect(refreshedLimits).toContain("Fresh active");
			expect(refreshedLimits).not.toContain("Fresh unused");
		} finally {
			refresh.mockRestore();
			history.mockRestore();
		}
	});
});
