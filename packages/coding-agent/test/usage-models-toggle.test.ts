import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { buildUsageReportText } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";
import * as activityClient from "@oh-my-pi/pi-coding-agent/stats/activity-client";
import * as usageDashboard from "../src/ui/overlays/panels/usage-dashboard";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { nativeShell } from "./helpers/native-shell";
import { createTestSession, disposeTestSessions, sonnet } from "./helpers/t-agent-session-7";

const provider = "test-provider";
const modelIds = ["alpha", "beta", "gamma", "idle"];

function reports(second: string, extraUsed = 0): UsageReport[] {
	return [
		{
			provider,
			fetchedAt: 0,
			limits: [
				{ id: "base", label: "Base quota", scope: { provider }, amount: { usedFraction: 0.2, unit: "percent" } },
				...["alpha", second].map(modelId => ({
					id: modelId,
					label: "Shared quota",
					scope: { provider, modelId, sharedGroup: "daily" },
					amount: { usedFraction: 0.1, unit: "percent" as const },
				})),
				{
					id: "idle",
					label: "Extra quota",
					scope: { provider, modelId: "idle" },
					amount: { usedFraction: extraUsed, unit: "percent" },
				},
			],
		},
	];
}

function usageSession(display: { showUsageModels?: boolean; showZeroUsageMeters?: boolean }) {
	const settings = Settings.isolated({ display, "usage.refreshInterval": "off" });
	const { session, modelRegistry } = createTestSession({ settings });
	spyOn(modelRegistry, "getAvailable").mockReturnValue(modelIds.map(id => ({ ...sonnet(), provider, id })));
	return session;
}

describe("display.showUsageModels", () => {
	beforeAll(() => initTheme());
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeTestSessions();
	});

	it("ACP lists both models for one shared quota and removes only the list on opt-out", async () => {
		const build = (display: { showUsageModels?: boolean }) => {
			const session = usageSession(display);
			spyOn(session, "fetchUsageReports").mockResolvedValue(reports("beta"));
			return buildUsageReportText({ session });
		};
		const enabled = await build({});
		expect(enabled.match(/Shared quota/g)).toHaveLength(1);
		expect(enabled).toContain("Models with usage data");
		for (const id of ["alpha", "beta", "idle"]) expect(enabled).toContain(`${provider}/${id}`);
		expect(enabled).not.toContain(`${provider}/gamma`);
		const disabled = await build({ showUsageModels: false });
		expect(disabled).toBe(
			enabled
				.split("\n")
				.filter(line => !line.includes("Models with usage data") && !line.includes(`${provider}/`))
				.join("\n"),
		);
	});

	for (const [label, display] of [
		["default settings", {}],
		["models hidden", { showUsageModels: false }],
		["zero meters hidden", { showZeroUsageMeters: false }],
		["models and zero meters hidden", { showUsageModels: false, showZeroUsageMeters: false }],
	] as const) {
		it(`refreshes native and terminal Details with ${label}`, async () => {
			const session = usageSession(display);
			spyOn(session, "fetchUsageReports").mockResolvedValue(reports("gamma", 0.5));
			const selectors = spyOn(session, "getUsageReportingModelSelectors");
			const ctx = createInteractiveModeContext({ settings: session.settings, session });
			await using ui = await nativeShell(ctx.shell);
			spyOn(activityClient, "loadDailyActivity").mockResolvedValue(undefined);
			const dashboards = spyOn(usageDashboard, "UsageDashboard");
			new SelectorController(ctx).showUsageDashboard(reports("beta"));
			ui.send({ ev: "select", sf: ui.sf, id: ui.node("tabs", "tabs").id, item: "detail" });
			const { model } = dashboards.mock.calls[0]![0];
			const refresh = spyOn(model, "refresh");
			const showModels = !("showUsageModels" in display);

			function checkDetails(current: string, absent: string, extraVisible: boolean) {
				const native = JSON.stringify(ui.tree(ui.node("col", "detail").id));
				for (const detail of [native, model.detailLines(120).join("\n")]) {
					expect(detail.match(/Shared quota/g)).toHaveLength(1);
					expect(detail.includes("Extra quota")).toBe(extraVisible);
					expect(detail.includes("Models with usage data")).toBe(showModels);
					for (const id of ["alpha", current, "idle"]) {
						expect(detail.includes(`${provider}/${id}`)).toBe(showModels);
					}
					expect(detail).not.toContain(`${provider}/${absent}`);
				}
			}

			checkDetails("beta", "gamma", !("showZeroUsageMeters" in display));
			ui.click("button", "refresh");
			expect(refresh).toHaveBeenCalledTimes(1);
			await refresh.mock.results[0]!.value;
			checkDetails("gamma", "beta", true);
			if (!showModels) expect(selectors).not.toHaveBeenCalled();
		});
	}
});
