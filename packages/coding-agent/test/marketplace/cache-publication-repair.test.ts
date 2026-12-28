import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";

let fixture: TempDir;
let manager: MarketplaceManager;
let cache: string;
let key: string;
let manifest: string;
let registry: string;
const pluginId = "p@repair-market";

beforeEach(async () => {
	fixture = TempDir.createSync("omp-publication-repair-");
	cache = fixture.join("cache", "plugins");
	key = path.join(cache, "repair-market___p___1.0.0");
	manifest = fixture.join("market", "p", "package.json");
	registry = fixture.join("installed_plugins.json");
	manager = new MarketplaceManager({
		marketplacesRegistryPath: fixture.join("marketplaces.json"),
		installedRegistryPath: registry,
		marketplacesCacheDir: fixture.join("cache", "marketplaces"),
		pluginsCacheDir: cache,
	});
	await Bun.write(manifest, '{"name":"p","version":"1.0.0","mark":"old"}');
	await Bun.write(
		fixture.join("market", ".omp-plugin", "marketplace.json"),
		JSON.stringify({
			name: "repair-market",
			owner: { name: "test" },
			plugins: [
				{ name: "p", version: "1.0.0", source: "./p" },
				{ name: "q", version: "1.0.0", source: "./q" },
			],
		}),
	);
	await Bun.write(fixture.join("market", "q", "package.json"), '{"name":"q","version":"1.0.0"}');
	await manager.addMarketplace(fixture.join("market"));
	await manager.installPlugin("p", "repair-market");
	await Bun.write(manifest, '{"name":"p","version":"1.0.0","mark":"new"}');
});

afterEach(async () => fixture.remove());

test("an uninstall retry reclaims the exact retired version after the last registry write", async () => {
	const other = path.join(cache, "repair-market___p___1.0.0-rc.1");
	await Bun.write(path.join(other, "package.json"), '{"name":"p","version":"1.0.0-rc.1"}');
	const rename = fs.rename;
	const stop = spyOn(fs, "rename").mockImplementation(async (from, to) => {
		await rename(from, to);
		if (to === registry) throw new Error("stopped after writing the registry");
	});
	try {
		await expect(manager.uninstallPlugin(pluginId)).rejects.toThrow("stopped after writing the registry");
	} finally {
		stop.mockRestore();
	}
	expect((await Bun.file(registry).json()).plugins).toEqual({});
	expect(await Bun.file(path.join(key, "package.json")).exists()).toBe(true);
	await manager.uninstallPlugin(pluginId).catch(error => {
		if (!(error instanceof Error) || !error.message.includes("is not installed")) throw error;
	});
	expect((await fs.readdir(cache)).filter(name => name.includes("repair-market___p___"))).toEqual([
		"repair-market___p___1.0.0-rc.1",
	]);
	expect(await Bun.file(path.join(other, "package.json")).json()).toMatchObject({ version: "1.0.0-rc.1" });
});

test.skipIf(process.platform === "win32").each(["p", "p@repair-market"])(
	"CLI retry for %s reclaims a retired cache after its registration is gone",
	async name => {
		const home = fixture.join("home");
		const plugins = path.join(home, ".omp", "plugins");
		const retiredCache = path.join(plugins, "cache", "plugins");
		await fs.cp(cache, retiredCache, { recursive: true, verbatimSymlinks: true });
		await fs.writeFile(path.join(retiredCache, ".retire-repair-market___p___1.0.0"), "");
		await Bun.write(path.join(plugins, "installed_plugins.json"), '{"version":2,"plugins":{}}');
		const child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				path.resolve(import.meta.dir, "../../src/cli.ts"),
				"plugin",
				"uninstall",
				name,
			],
			{
				env: { HOME: home, PATH: process.env.PATH, TMPDIR: home },
				cwd: home,
				stdout: "pipe",
				stderr: "pipe",
				timeout: 45_000,
			},
		);
		const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect(status).toBe(1);
		expect(stderr).toContain(`${name} is not installed`);
		expect((await fs.readdir(retiredCache)).filter(file => file.includes("repair-market___p___"))).toEqual([]);
	},
	60_000,
);

test.each(["doctor", "unrelated install"] as const)(
	"%s finishes reclaim after an upgrade stops at the registry write",
	async operation => {
		await Bun.write(manifest, '{"name":"p","version":"2.0.0"}');
		await Bun.write(path.join(path.dirname(manifest), "plugin.json"), '{"name":"p","version":"2.0.0"}');
		const rename = fs.rename;
		const stop = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === registry) throw new Error("stopped after writing the registry");
		});
		try {
			await expect(manager.upgradePlugin(pluginId)).rejects.toThrow("stopped after writing the registry");
		} finally {
			stop.mockRestore();
		}
		expect(await Bun.file(fixture.join("node_modules", "p", "package.json")).json()).toMatchObject({
			version: "2.0.0",
		});
		expect(await Bun.file(path.join(key, "package.json")).exists()).toBe(true);
		if (operation === "doctor") await manager.checkPluginCache("fix");
		else await manager.installPlugin("q", "repair-market");
		expect((await fs.readdir(cache)).filter(name => /repair-market___p___1\.0\.0/.test(name))).toEqual([]);
		expect(await Bun.file(fixture.join("node_modules", "p", "package.json")).json()).toMatchObject({
			version: "2.0.0",
		});
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"keeps the retired version and record while an indexed registry is unreadable",
	async () => {
		const project = fixture.join("project", "installed_plugins.json");
		const projectManager = new MarketplaceManager({
			marketplacesRegistryPath: fixture.join("marketplaces.json"),
			installedRegistryPath: registry,
			projectInstalledRegistryPath: project,
			marketplacesCacheDir: fixture.join("cache", "marketplaces"),
			pluginsCacheDir: cache,
		});
		await projectManager.installPlugin("p", "repair-market", { scope: "project" });
		const retirement = path.join(cache, ".retire-repair-market___p___1.0.0");
		await fs.chmod(project, 0o000);
		try {
			await manager.uninstallPlugin(pluginId);
			expect(await Bun.file(retirement).exists()).toBe(true);
			expect(await Bun.file(path.join(key, "package.json")).exists()).toBe(true);
		} finally {
			await fs.chmod(project, 0o600);
		}

		await manager.checkPluginCache("fix");
		expect(await Bun.file(retirement).exists()).toBe(false);
		expect(await Bun.file(fixture.join("project", "node_modules", "p", "package.json")).json()).toMatchObject({
			version: "1.0.0",
		});
	},
);

test.skipIf(process.platform === "win32")("repairs a stopped cache conversion from the pending link", async () => {
	const initial = await fs.realpath(key);
	await fs.unlink(key);
	await fs.rename(initial, key);
	const rename = fs.rename;
	const stop = spyOn(fs, "rename").mockImplementation(async (from, to) => {
		await rename(from, to);
		if (from === key) throw new Error("stopped after moving the legacy directory");
	});
	try {
		await expect(manager.installPlugin("p", "repair-market", { force: true })).rejects.toThrow(
			"stopped after moving the legacy directory",
		);
	} finally {
		stop.mockRestore();
	}
	expect(await Bun.file(path.join(key, "package.json")).exists()).toBe(false);
	await manager.setPluginEnabled(pluginId, true);
	expect(await Bun.file(fixture.join("node_modules", "p", "package.json")).json()).toMatchObject({ mark: "new" });
});

test.skipIf(process.platform === "win32")(
	"reclaims a complete pending cache without restoring the last uninstalled plugin",
	async () => {
		const live = await fs.realpath(key);
		const pending = path.join(cache, ".link-repair-market___p___1.0.0@a0b1c2");
		await fs.rename(live, `${key}@a0b1c2`);
		await fs.symlink("repair-market___p___1.0.0@a0b1c2", pending, "dir");
		await Bun.write(registry, '{"version":2,"plugins":{}}');
		await fs.unlink(key);
		await fs.writeFile(path.join(cache, ".retire-repair-market___p___1.0.0"), "");
		const generated: string[] = [];
		const rename = fs.rename;
		const observe = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === key) generated.push(key);
		});
		try {
			await manager.checkPluginCache("fix");
		} finally {
			observe.mockRestore();
		}
		expect(generated).toEqual([]);
		expect((await fs.readdir(cache)).filter(name => name.includes("repair-market___p___"))).toEqual([]);
	},
);

test.skipIf(process.platform === "win32")("never removes the version path before replacing its symlink", async () => {
	const unlink = fs.unlink;
	const remove = fs.rm;
	const gaps: string[] = [];
	const observe = async () => {
		try {
			await fs.lstat(key);
		} catch (error) {
			if (!isEnoent(error)) throw error;
			gaps.push(key);
		}
	};
	const mutations = [
		spyOn(fs, "unlink").mockImplementation(async file => {
			await unlink(file);
			if (file === key) await observe();
		}),
		spyOn(fs, "rm").mockImplementation(async (file, options) => {
			await remove(file, options);
			if (file === key) await observe();
		}),
	];
	try {
		await manager.installPlugin("p", "repair-market", { force: true });
	} finally {
		for (const mutation of mutations) mutation.mockRestore();
	}
	expect(gaps).toEqual([]);
	expect(await Bun.file(path.join(key, "package.json")).json()).toMatchObject({ mark: "new" });
});
