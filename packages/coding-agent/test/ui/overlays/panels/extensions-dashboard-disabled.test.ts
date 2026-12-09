import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { Settings } from "../../../../src/config/settings";
import type { Extension } from "../../../../src/extensibility/inventory/types";
import { cfgDisabledExtensionList, cfgDisabledExtensions } from "../../../../src/extensibility/settings";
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

type Layer = Record<string, string[] | null>;

/** Settings over a global config disabling `globalDisabled`, in a project configured as `project`, under an optional `--config` file. */
async function load(globalDisabled: string[], project: Layer = {}, overlay?: Layer): Promise<Settings> {
	const agentDir = path.join(dir.path(), "agent");
	const projectDir = path.join(dir.path(), "project");
	const overlayFile = path.join(dir.path(), "overlay.yml");
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ disabledExtensions: globalDisabled }));
	await Bun.write(path.join(projectDir, ".omp", "config.yml"), YAML.stringify(project));
	if (overlay) await Bun.write(overlayFile, YAML.stringify(overlay));
	const settings = await Settings.loadIsolated({
		cwd: projectDir,
		agentDir,
		...(overlay ? { configFiles: [overlayFile] } : {}),
	});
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

/** An MCP server switched off in mcp.json (the inventory reports it as item-disabled too). */
function mcpOff(name: string): Extension {
	return {
		id: `mcp:${name}`,
		kind: "mcp",
		name,
		displayName: name,
		path: "/home/u/.omp/agent/mcp.json",
		source: { provider: "native", providerName: "OMP", level: "user" },
		state: "disabled",
		disabledReason: "item-disabled",
		raw: {},
	};
}

async function dashboard(settings: Settings, ids: string[]) {
	const runtime = createExtensionDashboardRuntime({ cwd: settings.getCwd(), settings });
	const env = corpusEnvironment("dark");
	return ExtensionDashboardModel.create({
		runtime: {
			...runtime,
			loadExtensions: async disabled =>
				ids.map(id => (id.startsWith("mcp:") ? mcpOff(id.slice(4)) : skill(id, disabled))),
		},
		terminal: { theme: env.theme, size: () => ({ columns: 120, rows: 30 }) },
	});
}

function pick(model: ExtensionDashboardModel, id: string, activate: boolean): void {
	const row = model.list.rows.find(entry => entry.type === "extension" && entry.item.id === id);
	if (!row) throw new Error(`no row for ${id}`);
	model.list.pickNative(rowId(row), activate);
}

describe("disabledExtensions across global and project config", () => {
	it("keeps global disables in a project that disables its own", async () => {
		const settings = await load(["skill:a"], { disabledExtensions: ["skill:x"] });
		expect(cfgDisabledExtensions.get(settings)).toEqual(["skill:a", "skill:x"]);
	});

	it("lets a project re-enable a globally disabled id with enabledExtensions", async () => {
		const settings = await load(["skill:a", "skill:b"], { enabledExtensions: ["skill:a"] });
		expect(cfgDisabledExtensions.get(settings)).toEqual(["skill:b"]);
	});
});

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

	it("blocks only the items the project config pins", async () => {
		const settings = await load(["skill:a", "skill:b"], {
			disabledExtensions: ["skill:x"],
			enabledExtensions: ["skill:b"],
		});
		const model = await dashboard(settings, ["skill:a", "skill:b", "skill:x"]);

		pick(model, "skill:x", true);
		expect(model.list.selectedSwitch()).toEqual({ on: false, blocked: "Disabled by project config" });
		pick(model, "skill:b", true);
		expect(model.list.selectedSwitch()).toEqual({ on: true, blocked: "Enabled by project config" });
		pick(model, "skill:a", true);
		expect(globalList(settings)).toEqual(["skill:b"]);
		expect(cfgDisabledExtensions.get(settings)).toEqual(["skill:x"]);
		model.dispose();
	});

	it("blocks every toggle while an empty project list replaces the global one, but not mcp.json switches", async () => {
		const settings = await load(["skill:a"], { disabledExtensions: [] });
		const model = await dashboard(settings, ["skill:a", "skill:c", "mcp:github"]);

		pick(model, "skill:c", true);
		expect(model.list.selectedSwitch()).toEqual({ on: true, blocked: "Set by project config" });
		expect(globalList(settings)).toEqual(["skill:a"]);
		pick(model, "mcp:github", false);
		expect(model.list.selectedSwitch()).toEqual({ on: false });
		model.dispose();
	});

	it("detects a replacing project list under a --config list, and a project null", async () => {
		const overlaid = await load(["skill:a"], { disabledExtensions: [] }, { disabledExtensions: ["skill:y"] });
		const runtime = createExtensionDashboardRuntime({ cwd: overlaid.getCwd(), settings: overlaid });
		expect(runtime.getToggleBlocks().all).toBe("Set by project config");

		const nulled = await load(["skill:a"], { disabledExtensions: null });
		const nulledRuntime = createExtensionDashboardRuntime({ cwd: nulled.getCwd(), settings: nulled });
		expect(nulledRuntime.getToggleBlocks().all).toBe("Set by project config");
	});

	it("names the layer that pins each id and blocks everything under a session override", async () => {
		const settings = await load(
			["skill:a"],
			{ disabledExtensions: ["skill:x"] },
			{ disabledExtensions: ["skill:y"] },
		);
		const runtime = createExtensionDashboardRuntime({ cwd: settings.getCwd(), settings });
		expect(runtime.getToggleBlocks().ids).toEqual(
			new Map([
				["skill:x", "Disabled by project config"],
				["skill:y", "Disabled by --config overlay"],
			]),
		);

		cfgDisabledExtensionList.override(settings, ["skill:z"]);
		expect(runtime.getToggleBlocks().all).toBe("Set by session override");
	});
});
