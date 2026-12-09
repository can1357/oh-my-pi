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

/** Settings for a project whose config sets `projectDisabled`, over a global config disabling `globalDisabled`. */
async function load(globalDisabled: string[] | undefined, projectDisabled: string[]): Promise<Settings> {
	const agentDir = path.join(dir.path(), "agent");
	const projectDir = path.join(dir.path(), "project");
	if (globalDisabled)
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ disabledExtensions: globalDisabled }));
	await Bun.write(
		path.join(projectDir, ".omp", "config.yml"),
		YAML.stringify({ disabledExtensions: projectDisabled }),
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

describe("disabledExtensions across global and project config", () => {
	it("keeps globally disabled ids disabled when the project disables its own", async () => {
		const settings = await load(["skill:a"], ["skill:x"]);
		expect(cfgDisabledExtensions.get(settings)).toEqual(["skill:a", "skill:x"]);
	});

	it("writes only the toggled id to the global config and refuses to re-enable a project-disabled id", async () => {
		const settings = await load(["skill:a"], ["skill:x"]);
		const runtime = createExtensionDashboardRuntime({ cwd: settings.getCwd(), settings });

		expect(runtime.setExtensionDisabled("skill:y", true)).toBe(true);
		expect(globalList(settings)).toEqual(["skill:a", "skill:y"]);
		expect(cfgDisabledExtensions.get(settings)).toContain("skill:y");

		expect(runtime.setExtensionDisabled("skill:a", false)).toBe(true);
		expect(cfgDisabledExtensions.get(settings)).not.toContain("skill:a");

		const locked = runtime.getLockedDisabledExtensions();
		expect([...locked.ids]).toEqual(["skill:x"]);
		expect(locked.owner).toBe("project config");
		expect(runtime.setExtensionDisabled("skill:x", false)).toBe(false);
		expect(globalList(settings)).toEqual(["skill:y"]);
	});

	it("treats an id disabled both globally and by the project as locked", async () => {
		const settings = await load(["skill:x"], ["skill:x"]);
		const runtime = createExtensionDashboardRuntime({ cwd: settings.getCwd(), settings });
		expect([...runtime.getLockedDisabledExtensions().ids]).toEqual(["skill:x"]);
	});

	it("leaves the global config untouched when an empty project list hides the write", async () => {
		const settings = await load(undefined, []);
		const runtime = createExtensionDashboardRuntime({ cwd: settings.getCwd(), settings });
		expect(runtime.setExtensionDisabled("skill:y", true)).toBe(false);
		expect(globalList(settings)).toBeUndefined();
		expect(cfgDisabledExtensions.get(settings)).toEqual([]);
	});
});

describe("extensions dashboard locked rows", () => {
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

	it("blocks re-enabling a project-disabled item and still toggles global ones", async () => {
		const settings = await load(["skill:a"], ["skill:x"]);
		const model = await dashboard(settings, ["skill:a", "skill:x"]);

		pick(model, "skill:x", false);
		expect(model.list.selectedSwitch()).toEqual({ on: false, blocked: "Disabled by project config" });
		pick(model, "skill:x", true);
		expect(cfgDisabledExtensions.get(settings)).toContain("skill:x");
		expect(globalList(settings)).toEqual(["skill:a"]);

		pick(model, "skill:a", true);
		expect(cfgDisabledExtensions.get(settings)).toEqual(["skill:x"]);
		expect(model.extensions.find(ext => ext.id === "skill:a")?.state).toBe("active");
		model.dispose();
	});

	it("marks a toggle an empty project list overrides instead of pretending it applied", async () => {
		const settings = await load(undefined, []);
		const model = await dashboard(settings, ["skill:y"]);

		pick(model, "skill:y", true);
		expect(model.extensions.find(ext => ext.id === "skill:y")?.state).toBe("active");
		expect(model.list.selectedSwitch()).toEqual({ on: true, blocked: "Overridden by project config" });
		model.dispose();
	});
});
