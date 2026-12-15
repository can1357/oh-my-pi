import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { runPluginCommand } from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import type { PluginManifest } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import * as piUtils from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";

beforeAll(() => initTheme());

describe("plugin config", () => {
	let temp: piUtils.TempDir;
	let root: string;
	let userDir: string;
	let lockfile: string;
	let manager: PluginManager;
	const name = "omp-commit";

	beforeEach(() => {
		temp = piUtils.TempDir.createSync("omp-plugin-config-");
		root = temp.path();
		userDir = temp.join("plugins");
		lockfile = path.join(userDir, "omp-plugins.lock.json");
		spyOn(piUtils, "getPluginsDir").mockReturnValue(userDir);
		spyOn(piUtils, "getPluginsLockfile").mockReturnValue(lockfile);
		spyOn(piUtils, "getProjectDir").mockReturnValue(root);
		spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(temp.join("plugin-overrides.json"));
		manager = new PluginManager(root);
	});

	afterEach(() => {
		mock.restore();
		temp.removeSync();
	});

	function entry(version: string, enabled = true) {
		return { version, enabledFeatures: null, enabled };
	}

	async function install(
		scope: "user" | "project",
		manifest: Omit<PluginManifest, "version"> | undefined,
		{ marketplace = false, enabled = true }: { marketplace?: boolean; enabled?: boolean } = {},
	): Promise<void> {
		const dir = scope === "user" ? userDir : temp.join(".omp", "plugins");
		const version = scope === "user" ? "1.0.0" : "2.0.0";
		const pkg = path.join(dir, "node_modules", name);
		const installPath = marketplace || scope === "project" ? temp.join("cache", scope, name) : pkg;
		if (manifest) {
			await Bun.write(
				path.join(installPath, "package.json"),
				JSON.stringify({ name, version, omp: { version, ...manifest } }),
			);
		} else {
			await Bun.write(path.join(installPath, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
			await Bun.write(
				path.join(installPath, ".mcp.json"),
				JSON.stringify({ [name]: { type: "http", url: "https://example.invalid/mcp" } }),
			);
		}
		if (pkg !== installPath) {
			await fs.mkdir(path.dirname(pkg), { recursive: true });
			await fs.symlink(installPath, pkg, "dir");
		}
		await Bun.write(
			path.join(dir, "omp-plugins.lock.json"),
			JSON.stringify({ plugins: { [name]: entry(version, enabled) }, settings: {} }),
		);
		if (marketplace) {
			const now = "2026-08-20T00:00:00.000Z";
			const release = { scope, installPath, version, installedAt: now, lastUpdated: now };
			await Bun.write(
				path.join(dir, "installed_plugins.json"),
				JSON.stringify({ version: 2, plugins: { [`${name}@market`]: [release] } }),
			);
		}
	}

	test("reads and initializes settings missing from legacy runtime configs", async () => {
		const legacy = entry("0.2.2");
		await Bun.write(lockfile, JSON.stringify({ plugins: { [name]: legacy } }));
		await expect(manager.getPluginSettings(name)).resolves.toEqual({});
		await manager.setPluginSetting(name, "autoContext.enabled", true);
		const saved = await Bun.file(lockfile).json();
		expect(saved.settings[name]).toEqual({ "autoContext.enabled": true });
		expect(saved.plugins[name]).toEqual(legacy);
	});

	test("resolves marketplace settings without duplicate runtime list entries", async () => {
		await install("user", { settings: { protected: { type: "boolean", default: true } } }, { marketplace: true });
		expect(await manager.list()).toEqual([]);
		expect((await manager.getPlugin(name))?.manifest.settings?.protected?.default).toBe(true);
		await manager.setPluginSetting(name, "protected", false);
		expect(await manager.getPluginSettings(name)).toEqual({ protected: false });
	});

	test("updates only the user marketplace runtime features despite a project shadow", async () => {
		await install("user", { features: { review: { description: "Review" } } }, { marketplace: true });
		await install("project", { features: { projectOnly: { description: "Project only" } } });
		expect(await manager.list()).toEqual([]);
		expect((await manager.getPlugin(name))?.manifest.features).toHaveProperty("projectOnly");
		spyOn(console, "log").mockImplementation(() => {});
		const enable = (feature: string) =>
			runPluginCommand({ action: "features", args: [name], flags: { enable: feature, json: true } });
		await enable("review");
		expect((await Bun.file(lockfile).json()).plugins[name].enabledFeatures).toEqual(["review"]);
		await expect(enable("projectOnly")).rejects.toThrow(/Unknown feature "projectOnly"/);
		expect((await Bun.file(lockfile).json()).plugins[name].enabledFeatures).toEqual(["review"]);
	});

	test("reports no optional features for an MCP-only marketplace plugin with a live runtime link", async () => {
		await install("user", undefined, { marketplace: true });
		const log = spyOn(console, "log").mockImplementation(() => {});
		const error = spyOn(console, "error").mockImplementation(() => {});
		spyOn(process, "exit").mockImplementation(code => {
			throw new Error(`Plugin CLI exited with ${code}`);
		});
		const features = (flags: { json?: boolean; enable?: string } = {}) =>
			runPluginCommand({ action: "features", args: [name], flags });

		await features({ json: true });
		expect(JSON.parse(String(log.mock.lastCall?.[0]))).toEqual({
			plugin: name,
			enabledFeatures: null,
			availableFeatures: [],
		});
		await features();
		expect(log.mock.lastCall?.[0]).toContain("No optional features available");

		const originalLock = await Bun.file(lockfile).text();
		await expect(features({ enable: "search" })).rejects.toThrow("Plugin CLI exited with 1");
		expect(error.mock.lastCall?.[0]).toContain("has no optional features");
		expect(await Bun.file(lockfile).text()).toBe(originalLock);

		await fs.unlink(path.join(userDir, "node_modules", name));
		await expect(features({ json: true })).rejects.toThrow("Plugin CLI exited with 1");
		expect(error.mock.lastCall?.[0]).toContain("not found");
	});

	test.each([
		[false, true, "auto"],
		[true, true, "auto"],
		[true, false, "manual"],
	] as const)("resolves the active schema (user present=%s, project enabled=%s)", async (user, enabled, expected) => {
		const schema = (value: string): Omit<PluginManifest, "version"> => ({
			settings: { splitMode: { type: "enum", values: ["auto", "manual"], default: value } },
		});
		if (user) await install("user", schema("manual"));
		await install("project", schema("auto"), { enabled });
		if (!user) expect(await manager.list()).toEqual([]);
		expect((await manager.getPlugin(name))?.manifest.settings?.splitMode?.default).toBe(expected);
	});
});
