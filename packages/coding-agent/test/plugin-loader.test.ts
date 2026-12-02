import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { getEnabledPlugins, getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import * as piUtils from "@oh-my-pi/pi-utils";
import { logger, removeWithRetries } from "@oh-my-pi/pi-utils";

const tempRoots: string[] = [];

afterEach(async () => {
	mock.restore();
	clearClaudePluginRootsCache();
	for (const root of tempRoots.splice(0)) {
		await removeWithRetries(root);
	}
});

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await Bun.write(filePath, `${JSON.stringify(value)}\n`);
}

/** A plugins home with one declared, loadable plugin, plus a project cwd. */
async function plantRoot(
	prefix: string,
): Promise<{ home: string; cwd: string; pluginsDir: string; pluginManifest: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempRoots.push(root);
	const home = path.join(root, "home");
	const cwd = path.join(root, "project");
	const pluginsDir = path.join(home, ".omp", "plugins");
	await fs.mkdir(cwd, { recursive: true });

	const declaredDir = path.join(pluginsDir, "node_modules", "declared-plugin");
	await fs.mkdir(declaredDir, { recursive: true });
	const pluginManifest = path.join(declaredDir, "package.json");
	await writeJson(pluginManifest, {
		name: "declared-plugin",
		version: "1.0.0",
		omp: { extensions: ["ext.ts"] },
	});
	await writeJson(path.join(pluginsDir, "package.json"), { dependencies: { "declared-plugin": "1.0.0" } });
	await writeJson(path.join(pluginsDir, "omp-plugins.lock.json"), {
		plugins: { "declared-plugin": { version: "1.0.0", enabled: true, enabledFeatures: null } },
		settings: {},
	});
	return { home, cwd, pluginsDir, pluginManifest };
}

describe("getEnabledPlugins cache", () => {
	test("caches repeated discovery for the same cwd and home until plugin caches clear", async () => {
		const { home, cwd, pluginManifest } = await plantRoot("omp-plugin-cache-");

		const [firstPlugin] = await getEnabledPlugins(cwd, { home });
		await writeJson(pluginManifest, {
			name: "declared-plugin",
			version: "2.0.0",
			omp: { extensions: ["ext.ts"] },
		});
		const [cachedPlugin] = await getEnabledPlugins(cwd, { home });

		expect(firstPlugin?.version).toBe("1.0.0");
		expect(cachedPlugin?.version).toBe("1.0.0");

		clearClaudePluginRootsCache();
		const [refreshedPlugin] = await getEnabledPlugins(cwd, { home });

		expect(refreshedPlugin?.version).toBe("2.0.0");
	});
});

describe("project plugin overrides", () => {
	test.each([
		["missing", undefined, ["declared-plugin"]],
		["malformed", "{ not valid json", ["declared-plugin"]],
		["disabled", JSON.stringify({ disabled: ["declared-plugin"] }), []],
	] as const)("handles %s overrides during discovery", async (scenario, contents, names) => {
		const { home, cwd } = await plantRoot("omp-plugin-overrides-");
		const overrides = path.join(cwd, ".omp", "plugin-overrides.json");
		if (contents !== undefined) await Bun.write(overrides, contents);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		expect((await getEnabledPlugins(cwd, { home })).map(plugin => plugin.name)).toEqual([...names]);
		if (scenario === "malformed") {
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("plugin overrides"),
				expect.objectContaining({ path: overrides }),
			);
		} else expect(warn).not.toHaveBeenCalled();
	});

	test("diagnoses a malformed override when reading settings directly", async () => {
		const { cwd, pluginsDir } = await plantRoot("omp-plugin-overrides-settings-");
		const overrides = path.join(cwd, ".omp", "plugin-overrides.json");
		await Bun.write(overrides, "{ not valid json");
		spyOn(piUtils, "getPluginsLockfile").mockReturnValue(path.join(pluginsDir, "omp-plugins.lock.json"));
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		expect(await getPluginSettings("declared-plugin", cwd)).toEqual({});
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("plugin overrides"),
			expect.objectContaining({ path: overrides }),
		);
	});
});
