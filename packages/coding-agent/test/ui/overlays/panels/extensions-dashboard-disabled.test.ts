import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { Settings } from "../../../../src/config/settings";
import type { Extension } from "../../../../src/extensibility/inventory/types";
import { cfgDisabledExtensions } from "../../../../src/extensibility/settings";
import { createExtensionDashboardRuntime } from "../../../../src/modes/components/extensions/dashboard-runtime";
import { AgentStorage } from "../../../../src/session/agent-storage";
import { rowId } from "../../../../src/ui/overlays/panels/extension-list-model";
import { ExtensionDashboardModel } from "../../../../src/ui/overlays/panels/extensions-dashboard-model";

const live: Settings[] = [];
let dir: TempDir;

beforeEach(() => {
	dir = TempDir.createSync("omp-disabled-ext-");
});

// Pending saves and the agent database live in the temp dir: release them before it goes.
afterEach(async () => {
	for (const settings of live.splice(0)) settings.cancelPendingSaves();
	AgentStorage.close();
	await dir.remove();
});

/** Settings over a global config disabling `globalDisabled`, in a project that sets `projectDisabled` if given. */
async function load(globalDisabled: string[], projectDisabled?: string[]): Promise<Settings> {
	const agentDir = path.join(dir.path(), "agent");
	const projectDir = path.join(dir.path(), "project");
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ disabledExtensions: globalDisabled }));
	await Bun.write(
		path.join(projectDir, ".omp", "config.yml"),
		YAML.stringify(projectDisabled ? { disabledExtensions: projectDisabled } : {}),
	);
	const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
	live.push(settings);
	return settings;
}

const globalList = (settings: Settings) => settings.getGlobalSettings().disabledExtensions;

function skill(id: string, disabled: readonly string[]): Extension {
	return {
		id,
		kind: "skill",
		name: id,
		displayName: id,
		path: `/skills/${id}/SKILL.md`,
		source: { provider: "native", providerName: "OMP", level: "user" },
		...(disabled.includes(id) ? { state: "disabled", disabledReason: "item-disabled" } : { state: "active" }),
		raw: {},
	};
}

async function dashboard(settings: Settings, ids: string[]) {
	const runtime = createExtensionDashboardRuntime({ cwd: settings.getCwd(), settings });
	const env = corpusEnvironment("dark");
	return ExtensionDashboardModel.create({
		runtime: { ...runtime, loadExtensions: async disabled => ids.map(id => skill(id, disabled)) },
		terminal: { theme: env.theme, size: () => ({ columns: 120, rows: 30 }) },
	});
}

function pick(model: ExtensionDashboardModel, id: string, activate: boolean): void {
	const row = model.list.rows.find(entry => entry.type === "extension" && entry.item.id === id);
	if (!row) throw new Error(`no row for ${id}`);
	model.list.pickNative(rowId(row), activate);
}

describe("extensions dashboard disabledExtensions writes", () => {
	it("toggles one id in the global list and leaves its other entries", async () => {
		const settings = await load(["skill:a", "skill:b"]);
		const model = await dashboard(settings, ["skill:a", "skill:b", "skill:c"]);

		pick(model, "skill:c", true);
		pick(model, "skill:a", true);
		expect(globalList(settings)).toEqual(["skill:b", "skill:c"]);
		expect(model.extensions.find(ext => ext.id === "skill:a")?.state).toBe("active");
		expect(model.list.selectedSwitch()).toEqual({ on: true });
		model.dispose();
	});

	it("blocks every toggle while the project config's list replaces the global one", async () => {
		const settings = await load(["skill:a"], ["skill:x"]);
		const model = await dashboard(settings, ["skill:a", "skill:x"]);

		pick(model, "skill:x", false);
		expect(model.list.selectedSwitch()).toEqual({ on: false, blocked: "Set by project config" });
		pick(model, "skill:a", true);
		expect(model.list.selectedSwitch()).toEqual({ on: true, blocked: "Set by project config" });
		expect(globalList(settings)).toEqual(["skill:a"]);
		expect(cfgDisabledExtensions.get(settings)).toEqual(["skill:x"]);
		model.dispose();
	});
});
