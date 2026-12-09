import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgDisabledExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/types";
import { createExtensionDashboardRuntime } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/dashboard-runtime";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ExtensionDashboardModel } from "../src/ui/overlays/panels/extensions-dashboard-model";

const ID = "skill:alpha";

function skill(disabledIds: string[]): Extension {
	const disabled = disabledIds.includes(ID);
	return {
		id: ID,
		kind: "skill",
		name: "alpha",
		displayName: "alpha",
		path: "/skills/alpha/SKILL.md",
		source: { provider: "native", providerName: "OMP", level: "user" },
		state: disabled ? "disabled" : "active",
		...(disabled ? { disabledReason: "item-disabled" as const } : {}),
		raw: {},
	};
}

describe("/extensions toggles and layered disabledExtensions", () => {
	let tmp: TempDir;
	let agentDir = "";
	let cwd = "";

	beforeEach(() => {
		resetSettingsForTest();
		tmp = TempDir.createSync("omp-ext-disabled-");
		agentDir = tmp.join("agent");
		cwd = tmp.join("project");
	});

	afterEach(() => {
		resetSettingsForTest();
		tmp.removeSync();
	});

	async function open(global: string, project?: string) {
		await Bun.write(path.join(agentDir, "config.yml"), global);
		await Bun.write(path.join(cwd, ".omp", "config.yml"), project ?? "theme: {}\n");
		const settings = await Settings.loadIsolated({ cwd, agentDir });
		const runtime = createExtensionDashboardRuntime({ cwd, settings });
		const dashboard = await ExtensionDashboardModel.create({
			runtime: { ...runtime, getProviders: () => [], loadExtensions: async ids => [skill(ids)] },
			terminal: { theme: currentTheme, size: () => ({ columns: 120, rows: 40 }) },
		});
		dashboard.event("select", dashboard.list.pickerView().items[0]?.id);
		const toggle = () => dashboard.event("action", undefined, "toggle");
		return { settings, dashboard, toggle };
	}

	it("toggles only the selected id in the global list", async () => {
		const { settings, dashboard, toggle } = await open("disabledExtensions:\n  - skill:global-off\n");
		expect(dashboard.list.selectedSwitch()).toEqual({ on: true });

		toggle();
		expect(cfgDisabledExtensions.get(settings)).toEqual(["skill:global-off", ID]);
		expect(dashboard.selected?.state).toBe("disabled");

		toggle();
		expect(cfgDisabledExtensions.get(settings)).toEqual(["skill:global-off"]);
		expect(dashboard.selected?.state).toBe("active");
	});

	it("refuses toggles with the reason when the project config owns the list", async () => {
		const { settings, dashboard, toggle } = await open(
			"disabledExtensions:\n  - skill:global-off\n",
			"disabledExtensions:\n  - skill:project-off\n",
		);
		const blocked = dashboard.list.selectedSwitch()?.blocked;
		expect(blocked).toContain("project config");
		expect(dashboard.footerText()).toContain(blocked!);

		toggle();
		expect(cfgDisabledExtensions.get(settings)).toEqual(["skill:project-off"]);
		// Project entries must not leak into the global config.
		expect(settings.getGlobalSettings().disabledExtensions).toEqual(["skill:global-off"]);
	});

	it("treats an empty project list as owning the list", async () => {
		const { dashboard } = await open("disabledExtensions:\n  - skill:global-off\n", "disabledExtensions: []\n");
		expect(dashboard.list.selectedSwitch()?.blocked).toContain("project config");
	});
});
