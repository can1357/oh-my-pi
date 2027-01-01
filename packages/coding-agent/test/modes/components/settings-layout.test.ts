import { afterAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { all } from "@oh-my-pi/pi-coding-agent/config/registry";

import { getSettingsForTab, SETTING_TABS, TAB_GROUPS } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { settingsScreen, setupSettingsWindow } from "../../helpers/settings-window";
import { cfgRetryUsageAwareFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

describe("settings layout", () => {
	const mountSettingsWindow = setupSettingsWindow();

	it("every UI setting declares a group registered in TAB_GROUPS for its tab", () => {
		const violations: string[] = [];
		for (const setting of all()) {
			const ui = setting.ui;
			if (!ui) continue;
			if (!ui.group) {
				violations.push(`${setting.id}: missing ui.group`);
			} else if (!TAB_GROUPS[ui.tab].includes(ui.group)) {
				violations.push(`${setting.id}: group "${ui.group}" not in TAB_GROUPS["${ui.tab}"]`);
			}
		}
		expect(violations).toEqual([]);
	});

	it("getSettingsForTab returns contiguous groups in TAB_GROUPS order", () => {
		for (const tab of SETTING_TABS) {
			const defs = getSettingsForTab(createSettingsHost().entries, tab);
			expect(defs.length).toBeGreaterThan(0);

			// Collapse the def sequence into the order groups first appear.
			const sequence: string[] = [];
			for (const def of defs) {
				const group = def.group ?? "";
				if (sequence[sequence.length - 1] !== group) sequence.push(group);
			}

			// Contiguous: no group appears twice in the collapsed sequence.
			expect(new Set(sequence).size).toBe(sequence.length);

			// Ordered: grouped sections follow the TAB_GROUPS declaration order.
			const grouped = sequence.filter(group => group !== "");
			const expected = TAB_GROUPS[tab].filter(group => grouped.includes(group));
			expect(grouped).toEqual(expected);
		}
	});

	it.each([
		["advisor dependents behind advisor.enabled", ["advisor.syncBacklog", "advisor.immuneTurns"], cfgAdvisorEnabled],
		// Usage-aware fallback is an opt-in advanced policy: its tuning shows once it is on.
		[
			"usage reserve tuning behind retry.usageAwareFallback",
			["retry.usageReservePct", "retry.usageReservePolicy"],
			cfgRetryUsageAwareFallback,
		],
	] as const)("gates %s", (_, paths, gate) => {
		const defs = getSettingsForTab(createSettingsHost().entries, "model").filter(def =>
			paths.includes(def.path as never),
		);
		expect(defs.map(def => def.path)).toEqual([...paths]);
		for (const def of defs) expect(def.condition?.()).toBe(false);
		gate.set(Settings.instance, true);
		for (const def of defs) expect(def.condition?.()).toBe(true);
	});

	it.each([false, true])("shows only applicable Tasks settings with isolation=%s", enabled => {
		const host = createSettingsHost();
		host.set("task.isolation.enabled", enabled);
		const term = mountSettingsWindow({ context: { settings: host } }, { columns: 180, rows: 100 });
		for (let i = 0; i < SETTING_TABS.indexOf("tasks"); i++) term.press("right");
		const screen = settingsScreen(term);
		for (const label of ["Apply Isolated Changes", "Isolation Merge Strategy", "Isolation Commit Style"]) {
			expect(screen.includes(label)).toBe(enabled);
		}
		for (const label of [
			"Allow Isolated Subagents",
			"Isolation Backend",
			"Clone Checkout into Worktrees",
			"Clean Source Checkout on /wt",
			"Worktree on Start",
			"Worktree on Exit",
			"ovnfs Binary",
			"Worktree Base Directory",
		]) {
			expect(screen).toContain(label);
		}
	});

	it("offers every composer shape in the composer.shape menu", () => {
		const term = mountSettingsWindow();
		term.type("composer shape");
		// Open the composer.shape menu
		term.press("enter");
		const rendered = settingsScreen(term);
		expect(rendered).toContain("Composer Shape");
		expect(rendered).toContain("Rounded Box");
		expect(rendered).toContain("Claude Code");
	});
});
