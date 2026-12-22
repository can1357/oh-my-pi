import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { listOmpExtensionRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { getEnabledPlugins } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import {
	getCachedPluginPath,
	getProjectRegistriesIndexPath,
	type InstalledPluginEntry,
	MarketplaceManager,
	readInstalledPluginsRegistry,
	readMarketplacesRegistry,
	readProjectRegistriesIndex,
	writeInstalledPluginsRegistry,
	writeMarketplacesRegistry,
	writeProjectRegistriesIndex,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

type Json = Record<string, unknown>;
type Scope = "user" | "project";

const HELLO = "hello-plugin@test-marketplace";
const UPDATE: Array<{ pluginId: string; scope: Scope; from: string; to: string }> = [
	{ pluginId: HELLO, scope: "user", from: "1.0.0", to: "2.0.0" },
];

/** Writes `content` (JSON-encoded unless a string) to `file`, creating parent dirs. */
function put(file: string, content: string | Json): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

async function editJson(file: string, edit: (json: Json) => void): Promise<void> {
	const json = await Bun.file(file).json();
	edit(json);
	put(file, json);
}

/** Sets `json[key]`, deleting it when `value` is undefined. */
function setField(json: Json, key: string, value: unknown): void {
	if (value === undefined) delete json[key];
	else json[key] = value;
}

/** Case-exact directory lookup (existsSync is case-insensitive on macOS). */
function hasExactEntry(dirPath: string, entry: string): boolean {
	return fs.readdirSync(dirPath).includes(entry);
}

function tempVolumeFoldsCase(): boolean {
	const probe = fs.mkdtempSync(path.join(os.tmpdir(), "omp-runtime-case-probe-"));
	try {
		const alternate = path.join(path.dirname(probe), path.basename(probe).toUpperCase());
		const stat = fs.statSync(probe, { bigint: true });
		const other = fs.statSync(alternate, { bigint: true, throwIfNoEntry: false });
		return other !== undefined && stat.ino === other.ino && stat.dev === other.dev;
	} finally {
		fs.rmdirSync(probe);
	}
}

/** Marketplace at `root`; entries default to `./plugins/<name>` at 1.0.0, `files` are relative to `root`. */
function writeMarketplace(
	root: string,
	name: string,
	plugins: Array<{ name: string } & Json>,
	files: Record<string, string | Json> = {},
): string {
	put(path.join(root, ".claude-plugin", "marketplace.json"), {
		name,
		owner: { name: "Test Author" },
		plugins: plugins.map(plugin => ({ source: `./plugins/${plugin.name}`, version: "1.0.0", ...plugin })),
	});
	for (const plugin of plugins) fs.mkdirSync(path.join(root, "plugins", plugin.name), { recursive: true });
	for (const file in files) put(path.join(root, file), files[file]);
	return root;
}

/** Single-plugin marketplace whose package.json declares `runtimeName`. */
function namedMarketplace(root: string, marketplace: string, plugin: string, runtimeName = plugin): string {
	return writeMarketplace(root, marketplace, [{ name: plugin }], {
		[`plugins/${plugin}/package.json`]: { name: runtimeName, version: "1.0.0" },
	});
}

/** User-level paths under `root`; omitting `projectRegistry` mimics running omp outside the project. */
function createManager(root: string, projectRegistry?: string): MarketplaceManager {
	return new MarketplaceManager({
		marketplacesRegistryPath: path.join(root, "marketplaces.json"),
		installedRegistryPath: path.join(root, "installed_plugins.json"),
		projectInstalledRegistryPath: projectRegistry,
		marketplacesCacheDir: path.join(root, "cache", "marketplaces"),
		pluginsCacheDir: path.join(root, "cache", "plugins"),
	});
}

function pluginManagerAt(root: string): PluginManager {
	spyOn(piUtils, "getPluginsDir").mockReturnValue(root);
	spyOn(piUtils, "getPluginsNodeModules").mockReturnValue(path.join(root, "node_modules"));
	spyOn(piUtils, "getPluginsPackageJson").mockReturnValue(path.join(root, "package.json"));
	spyOn(piUtils, "getPluginsLockfile").mockReturnValue(path.join(root, "omp-plugins.lock.json"));
	spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(path.join(root, "plugin-overrides.json"));
	return new PluginManager(root);
}

// Imports `local-dep` the way a plugin's own extension does: from the plugin's cached directory.
function importCachedDependency(cachePath: string): { exitCode: number | null; value: string } {
	const proc = Bun.spawnSync([process.execPath, "-e", "import { value } from 'local-dep'; console.log(value)"], {
		cwd: cachePath,
	});
	return { exitCode: proc.exitCode, value: proc.stdout.toString().trim() };
}

/** A marketplace plugin whose package.json depends on a local `file:` package, so no network is needed. */
function writePluginWithLocalDependency(root: string): { source: string; dependency: string } {
	writeMarketplace(root, "deps-market", [{ name: "widget" }]);
	const source = path.join(root, "plugins", "widget");
	const dependency = path.join(source, "vendor", "local-dep");
	put(path.join(dependency, "package.json"), { name: "local-dep", version: "1.0.0" });
	put(path.join(dependency, "index.js"), "export const value = 42;\n");
	put(path.join(source, "package.json"), {
		name: "widget",
		version: "1.0.0",
		dependencies: { "local-dep": "file:./vendor/local-dep" },
	});
	return { source, dependency };
}

describe("MarketplaceManager", () => {
	let root: string;
	let manager: MarketplaceManager;
	/** Writable hello-plugin marketplace; plugin.json's version takes precedence over the catalog entry's. */
	let mkt: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mgr-test-"));
		// Distinct project runtime root, mirroring production (~/.omp/plugins vs <project>/.omp/plugins).
		manager = createManager(root, path.join(root, "project", "installed_plugins.json"));
		mkt = writeMarketplace(path.join(root, "mkt"), "test-marketplace", [{ name: "hello-plugin" }], {
			"plugins/hello-plugin/.claude-plugin/plugin.json": { name: "hello-plugin", version: "1.0.0" },
			"plugins/hello-plugin/package.json": {
				name: "hello-plugin",
				version: "1.0.0",
				omp: { extensions: ["./extensions"] },
			},
			"plugins/hello-plugin/extensions/index.ts": "export default {};\n",
		});
	});

	afterEach(() => {
		mock.restore();
		removeSyncWithRetries(root);
	});

	const addHello = () => manager.addMarketplace(mkt);
	const installHello = (options?: { force?: boolean; scope?: Scope }) =>
		manager.installPlugin("hello-plugin", "test-marketplace", options);
	async function installHelloIn(...scopes: Scope[]): Promise<InstalledPluginEntry[]> {
		await addHello();
		const entries: InstalledPluginEntry[] = [];
		for (const scope of scopes) entries.push(await installHello({ scope }));
		return entries;
	}
	const lock = (dir = root) => Bun.file(path.join(dir, "omp-plugins.lock.json")).json();
	const lockKeys = async (dir = root) => Object.keys((await lock(dir)).plugins).sort();
	const installedIds = async () => (await manager.listInstalledPlugins()).map(plugin => plugin.id).sort();
	const linked = (name: string, dir = root) => hasExactEntry(path.join(dir, "node_modules"), name);
	const realLink = (name: string) => fs.realpathSync(path.join(root, "node_modules", name));
	const registered = async (scope: Scope) => {
		const file = scope === "user" ? "installed_plugins.json" : path.join("project", "installed_plugins.json");
		return (await readInstalledPluginsRegistry(path.join(root, file))).plugins[HELLO];
	};
	const catalogPath = async () => (await manager.listMarketplaces())[0].catalogPath;
	const setCatalogEntry = async (key: string, value: unknown) =>
		editJson(await catalogPath(), catalog => setField((catalog.plugins as Json[])[0], key, value));
	const helloFile = (...parts: string[]) => path.join(mkt, "plugins", "hello-plugin", ...parts);
	const setVersion = (file: string, version: string | undefined) =>
		editJson(file, json => setField(json, "version", version));
	const setPluginJsonVersion = (version: string | undefined) =>
		setVersion(helloFile(".claude-plugin", "plugin.json"), version);

	/** Links a non-marketplace package `name` into `runtimeDir`, recorded as an npm dependency or a lockfile entry. */
	function linkPackage(runtimeDir: string, name: string, version: string, registration: "dependency" | "lock") {
		const pkg = fs.mkdtempSync(path.join(root, "pkg-"));
		put(path.join(pkg, "package.json"), { name, version });
		const link = path.join(runtimeDir, "node_modules", name);
		fs.mkdirSync(path.dirname(link), { recursive: true });
		fs.symlinkSync(pkg, link, "dir");
		if (registration === "dependency")
			put(path.join(runtimeDir, "package.json"), { dependencies: { [name]: version } });
		else
			put(path.join(runtimeDir, "omp-plugins.lock.json"), {
				plugins: { [name]: { version, enabledFeatures: null, enabled: true } },
				settings: {},
			});
		return { pkg, link };
	}

	// ── Marketplaces ───────────────────────────────────────────────────────

	it("adds, lists, rejects duplicates of, and removes a marketplace", async () => {
		const entry = await addHello();
		expect((await manager.listMarketplaces()).map(m => m.name)).toEqual(["test-marketplace"]);
		await expect(addHello()).rejects.toThrow(/already exists/);
		expect(fs.existsSync(entry.catalogPath)).toBe(true);

		await manager.removeMarketplace("test-marketplace");
		expect(await manager.listMarketplaces()).toEqual([]);
		expect(fs.existsSync(path.dirname(entry.catalogPath))).toBe(false);
	});

	it("rejects a case-equivalent marketplace before replacing its cache", async () => {
		const existing = await addHello();
		const cachedCatalog = await Bun.file(existing.catalogPath).text();
		spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ name: "Test-Marketplace", owner: { name: "Test Author" }, plugins: [] })),
		);

		await expect(manager.addMarketplace("https://example.com/marketplace.json")).rejects.toThrow(
			'conflicts with existing marketplace "test-marketplace"',
		);
		expect(await Bun.file(existing.catalogPath).text()).toBe(cachedCatalog);
		expect(hasExactEntry(path.join(root, "cache", "marketplaces"), "Test-Marketplace")).toBe(false);
		expect(await manager.listMarketplaces()).toHaveLength(1);
	});

	it("updateMarketplace keeps addedAt, bumps updatedAt, and expands a home-relative catalog path", async () => {
		const fakeHome = path.join(root, "home");
		const cwd = path.join(root, "cwd");
		fs.mkdirSync(fakeHome);
		fs.mkdirSync(cwd);
		spyOn(os, "homedir").mockReturnValue(fakeHome);
		const added = await addHello();
		const catalog = "~/.omp/plugins/cache/marketplaces/test-marketplace/marketplace.json";
		const registryPath = path.join(root, "marketplaces.json");
		const registry = await readMarketplacesRegistry(registryPath);
		await writeMarketplacesRegistry(registryPath, {
			...registry,
			marketplaces: [{ ...added, catalogPath: catalog }],
		});

		const originalCwd = process.cwd();
		process.chdir(cwd);
		try {
			const updated = await manager.updateMarketplace("test-marketplace");
			expect(updated.addedAt).toBe(added.addedAt);
			expect(new Date(updated.updatedAt) >= new Date(added.addedAt)).toBe(true);
		} finally {
			process.chdir(originalCwd);
		}
		expect(fs.existsSync(path.join(fakeHome, catalog.slice(2)))).toBe(true);
		expect(fs.existsSync(path.join(cwd, catalog))).toBe(false);
	});

	it("listAvailablePlugins lists all catalogs or filters to one marketplace", async () => {
		await addHello();
		await manager.addMarketplace(namedMarketplace(path.join(root, "other"), "other-market", "other-plugin"));
		const names = async (marketplace?: string) =>
			(await manager.listAvailablePlugins(marketplace)).map(plugin => plugin.name).sort();
		expect(await names()).toEqual(["hello-plugin", "other-plugin"]);
		expect(await names("test-marketplace")).toEqual(["hello-plugin"]);
	});

	it.each<[string, (m: MarketplaceManager) => Promise<unknown>, RegExp]>([
		["updateMarketplace", m => m.updateMarketplace("ghost"), /not found/],
		["listAvailablePlugins", m => m.listAvailablePlugins("no-such"), /not found/],
		[
			"installPlugin (marketplace)",
			m => m.installPlugin("hello-plugin", "no-such-market"),
			/Marketplace "no-such-market" not found/,
		],
		[
			"installPlugin (plugin)",
			m => m.installPlugin("ghost-plugin", "test-marketplace"),
			/Plugin "ghost-plugin" not found in marketplace "test-marketplace"/,
		],
		["uninstallPlugin", m => m.uninstallPlugin("ghost-plugin@nowhere"), /not installed/],
		["setPluginEnabled", m => m.setPluginEnabled("ghost@nowhere", true), /not installed/],
		["uninstallPlugin (bad id)", m => m.uninstallPlugin("no-at-sign"), /Invalid plugin ID format/],
		["upgradePlugin (bad id)", m => m.upgradePlugin("no-at-sign"), /Invalid plugin ID/],
	])("%s rejects unknown targets", async (_name, run, error) => {
		await addHello();
		await expect(run(manager)).rejects.toThrow(error);
	});

	// ── Install ────────────────────────────────────────────────────────────

	it("install, enable toggling, and uninstall keep cache, link, lockfile, and registry in sync", async () => {
		await addHello();
		const entry = await installHello();
		expect(entry.scope).toBe("user");
		expect(realLink("hello-plugin")).toBe(fs.realpathSync(entry.installPath));
		expect((await lock()).plugins["hello-plugin"]).toEqual({
			version: "1.0.0",
			enabledFeatures: null,
			enabled: true,
			marketplaceId: HELLO,
		});
		expect(await installedIds()).toEqual([HELLO]);

		for (const enabled of [false, true]) {
			await manager.setPluginEnabled(HELLO, enabled);
			expect((await manager.listInstalledPlugins())[0].entries[0].enabled).toBe(enabled);
			expect((await lock()).plugins["hello-plugin"].enabled).toBe(enabled);
		}

		await manager.uninstallPlugin(HELLO);
		expect(fs.existsSync(entry.installPath)).toBe(false);
		expect(fs.existsSync(path.join(root, "node_modules", "hello-plugin"))).toBe(false);
		expect((await lock()).plugins["hello-plugin"]).toBeUndefined();
		expect(await installedIds()).toEqual([]);
	});

	it("installs declared dependencies on install and upgrade, and keeps the old copy when one fails", async () => {
		const { source, dependency } = writePluginWithLocalDependency(path.join(root, "marketplace"));
		await manager.addMarketplace(path.join(root, "marketplace"));

		const installed = await manager.installPlugin("widget", "deps-market");
		expect(importCachedDependency(installed.installPath)).toEqual({ exitCode: 0, value: "42" });

		put(path.join(dependency, "index.js"), "export const value = 43;\n");
		const upgraded = await manager.upgradePlugin("widget@deps-market");
		expect(importCachedDependency(upgraded.installPath)).toEqual({ exitCode: 0, value: "43" });

		put(path.join(source, "package.json"), {
			name: "widget",
			version: "1.0.0",
			dependencies: { missing: "file:./vendor/missing" },
		});
		await expect(manager.upgradePlugin("widget@deps-market")).rejects.toThrow(/install dependencies/);
		expect(importCachedDependency(upgraded.installPath)).toEqual({ exitCode: 0, value: "43" });
	});

	it("doctor reports a marketplace plugin whose cached dependencies are missing, and repairs them with fix", async () => {
		writePluginWithLocalDependency(path.join(root, "marketplace"));
		await manager.addMarketplace(path.join(root, "marketplace"));
		const installed = await manager.installPlugin("widget", "deps-market");
		fs.rmSync(path.join(installed.installPath, "node_modules"), { recursive: true, force: true });

		const check = "marketplace:widget@deps-market:dependencies";
		const doctor = pluginManagerAt(root);
		expect(await doctor.doctor()).toContainEqual({
			name: check,
			status: "error",
			message: "Missing dependencies: local-dep",
			fixed: false,
		});
		expect(await doctor.doctor({ fix: true })).toContainEqual({
			name: check,
			status: "ok",
			message: "Installed missing dependencies: local-dep",
			fixed: true,
		});
		expect(importCachedDependency(installed.installPath)).toEqual({ exitCode: 0, value: "42" });
	});

	it("doctor reports a cached plugin whose package.json cannot be read instead of failing", async () => {
		writePluginWithLocalDependency(path.join(root, "marketplace"));
		await manager.addMarketplace(path.join(root, "marketplace"));
		const installed = await manager.installPlugin("widget", "deps-market");
		fs.writeFileSync(path.join(installed.installPath, "package.json"), "{ not json");

		const checks = await pluginManagerAt(root).doctor();
		expect(checks.find(check => check.name === "marketplace:widget@deps-market:dependencies")).toMatchObject({
			status: "error",
			message: expect.stringMatching(/^Cannot read package\.json:/),
		});
	});

	it("doctor checks a project-scope marketplace plugin's declared dependencies too", async () => {
		const marketplace = path.join(root, "marketplace");
		writePluginWithLocalDependency(marketplace);
		const anchor = path.join(root, "anchor");
		const projectPlugins = path.join(anchor, ".omp", "plugins");
		const scoped = createManager(
			path.join(root, "home", ".omp", "plugins"),
			path.join(projectPlugins, "installed_plugins.json"),
		);
		await scoped.addMarketplace(marketplace);
		const installed = await scoped.installPlugin("widget", "deps-market", { scope: "project" });
		fs.rmSync(path.join(installed.installPath, "node_modules"), { recursive: true, force: true });

		const check = "marketplace:widget@deps-market:dependencies";
		const doctor = pluginManagerAt(anchor);
		expect(await doctor.doctor()).toContainEqual({
			name: check,
			status: "error",
			message: "Missing dependencies: local-dep",
			fixed: false,
		});
		expect(await doctor.doctor({ fix: true })).toContainEqual({
			name: check,
			status: "ok",
			message: "Installed missing dependencies: local-dep",
			fixed: true,
		});
		expect(importCachedDependency(installed.installPath)).toEqual({ exitCode: 0, value: "42" });
	});

	it("installs mixed-case plugin names without duplicating them in the npm plugin list", async () => {
		const source = writeMarketplace(
			path.join(root, "mixed"),
			"Mixed-Marketplace",
			[{ name: "No-Manifest" }, { name: "Manifest-Name", version: "2.0.0" }],
			// A Claude-style plugin whose package.json repeats the mixed-case catalog name.
			{ "plugins/Manifest-Name/package.json": { name: "Manifest-Name" } },
		);
		await manager.addMarketplace(source);
		for (const name of ["No-Manifest", "Manifest-Name"]) {
			const entry = await manager.installPlugin(name, "Mixed-Marketplace");
			// Runtime symlink and lock key keep the declared casing, matching the manifest identity.
			expect(realLink(name)).toBe(fs.realpathSync(entry.installPath));
		}

		expect(await lockKeys()).toEqual(["Manifest-Name", "No-Manifest"]);
		expect(await installedIds()).toEqual(["Manifest-Name@Mixed-Marketplace", "No-Manifest@Mixed-Marketplace"]);
		// Both links are marketplace-owned, so PluginManager never lists them as npm plugins (runtime key drift regression).
		expect(await pluginManagerAt(root).list()).toEqual([]);
	});

	it("rejects case-equivalent runtime package names before replacing the installed link", async () => {
		await manager.addMarketplace(namedMarketplace(path.join(root, "upper"), "upper-market", "Foo"));
		await manager.addMarketplace(namedMarketplace(path.join(root, "lower"), "lower-market", "foo"));
		const installed = await manager.installPlugin("Foo", "upper-market");

		await expect(manager.installPlugin("foo", "lower-market")).rejects.toThrow(
			'Runtime package name "foo" conflicts with installed plugin "Foo@upper-market"',
		);
		expect(realLink("Foo")).toBe(fs.realpathSync(installed.installPath));
		expect(await lockKeys()).toEqual(["Foo"]);
		expect(await installedIds()).toEqual(["Foo@upper-market"]);
		expect(fs.existsSync(path.join(root, "cache", "plugins", "lower-market___foo___1.0.0"))).toBe(false);
	});

	it.each(["dependency", "lock"] as const)(
		"rejects a marketplace plugin that case-collides with a package registered via %s",
		async registration => {
			const { pkg, link } = linkPackage(root, "foo", "9.9.9", registration);
			await manager.addMarketplace(namedMarketplace(path.join(root, "upper"), "upper-market", "Foo"));

			await expect(manager.installPlugin("Foo", "upper-market")).rejects.toThrow(
				'Runtime package name "Foo" conflicts with installed package "foo"',
			);
			expect(fs.realpathSync(link)).toBe(fs.realpathSync(pkg));
			expect(linked("Foo")).toBe(false);
			expect(fs.existsSync(path.join(root, "cache", "plugins", "upper-market___Foo___1.0.0"))).toBe(false);
		},
	);

	it("preserves the active cache when a forced reinstall changes to a colliding runtime name", async () => {
		const first = namedMarketplace(path.join(root, "first"), "first-market", "first-plugin", "original-runtime");
		await manager.addMarketplace(first);
		await manager.addMarketplace(
			namedMarketplace(path.join(root, "second"), "second-market", "second-plugin", "taken-runtime"),
		);
		const installed = await manager.installPlugin("first-plugin", "first-market");
		await manager.installPlugin("second-plugin", "second-market");
		const installedReal = fs.realpathSync(installed.installPath);

		// Same cache key, but the source manifest now claims the second plugin's runtime name.
		put(path.join(first, "plugins", "first-plugin", "package.json"), { name: "TAKEN-RUNTIME", version: "1.0.0" });
		await expect(manager.installPlugin("first-plugin", "first-market", { force: true })).rejects.toThrow(
			'Runtime package name "TAKEN-RUNTIME" conflicts with installed plugin "second-plugin@second-market"',
		);

		expect(realLink("original-runtime")).toBe(installedReal);
		expect(await Bun.file(path.join(installed.installPath, "package.json")).json()).toEqual({
			name: "original-runtime",
			version: "1.0.0",
		});
		expect(await installedIds()).toEqual(["first-plugin@first-market", "second-plugin@second-market"]);
		expect(await lockKeys()).toEqual(["original-runtime", "taken-runtime"]);
	});

	it("does not exempt other-scope ownership from the target scope's collision check", async () => {
		await manager.addMarketplace(namedMarketplace(path.join(root, "shared"), "shared-market", "shared"));
		await manager.installPlugin("shared", "shared-market", { scope: "user" });
		// An unrelated linked package named "shared" independently occupies the project scope.
		const { pkg, link } = linkPackage(path.join(root, "project"), "shared", "9.9.9", "lock");

		await expect(manager.installPlugin("shared", "shared-market", { scope: "project" })).rejects.toThrow(
			'Runtime package name "shared" conflicts with installed package "shared"',
		);
		expect(fs.realpathSync(link)).toBe(fs.realpathSync(pkg));
	});

	it("a case-only runtime rename on forced reinstall migrates links, lock keys, features, and settings in both scopes", async () => {
		const source = namedMarketplace(path.join(root, "rename"), "rename-market", "widget", "Widget");
		const project = path.join(root, "project");
		await manager.addMarketplace(source);
		// Same plugin+version in both scopes → both reference the one shared cache.
		await manager.installPlugin("widget", "rename-market", { scope: "user" });
		await manager.installPlugin("widget", "rename-market", { scope: "project" });
		expect([linked("Widget"), linked("Widget", project)]).toEqual([true, true]);
		await editJson(path.join(root, "omp-plugins.lock.json"), current => {
			Object.assign((current.plugins as Record<string, Json>).Widget, {
				enabledFeatures: ["alpha"],
				enabled: false,
			});
			current.settings = { Widget: { theme: "dark" } };
		});

		put(path.join(source, "plugins", "widget", "package.json"), { name: "widget", version: "1.0.0" });
		await manager.installPlugin("widget", "rename-market", { scope: "user", force: true });

		for (const dir of [root, project]) {
			expect([linked("widget", dir), linked("Widget", dir)]).toEqual([true, false]);
			expect(await lockKeys(dir)).toEqual(["widget"]);
		}
		const updated = await lock();
		expect(updated.plugins).toEqual({
			widget: {
				version: "1.0.0",
				enabledFeatures: ["alpha"],
				enabled: false,
				marketplaceId: "widget@rename-market",
			},
		});
		expect(updated.settings).toEqual({ widget: { theme: "dark" } });
		expect(await installedIds()).toEqual(["widget@rename-market", "widget@rename-market"]);
	});

	it("rejects a catalog rename whose cache path case-collides with an installed plugin", async () => {
		// Distinct runtime names, so only the cache-path guard can reject the second install.
		const source = namedMarketplace(path.join(root, "case"), "case-mkt", "Foo", "runtime-a");
		await manager.addMarketplace(source);
		await manager.installPlugin("Foo", "case-mkt");
		const fooCache = getCachedPluginPath(path.join(root, "cache", "plugins"), "case-mkt", "Foo", "1.0.0");

		// The catalog renames the plugin Foo → foo (case-only).
		fs.rmSync(path.join(source, "plugins", "Foo"), { recursive: true });
		namedMarketplace(source, "case-mkt", "foo", "runtime-b");
		await manager.updateMarketplace("case-mkt");

		await expect(manager.installPlugin("foo", "case-mkt")).rejects.toThrow(
			/case-collides with installed plugin "Foo@case-mkt"/,
		);
		expect((await Bun.file(path.join(fooCache, "package.json")).json()).name).toBe("runtime-a");
	});

	it("installPlugin rejects package names that escape node_modules", async () => {
		const source = writeMarketplace(path.join(root, "bad"), "bad-market", [{ name: "bad-package" }], {
			"plugins/bad-package/package.json": { name: "../outside" },
		});
		put(path.join(root, "outside"), "sentinel\n");
		await manager.addMarketplace(source);

		await expect(manager.installPlugin("bad-package", "bad-market")).rejects.toThrow(
			/Invalid marketplace plugin package name/,
		);
		expect(fs.readFileSync(path.join(root, "outside"), "utf8")).toBe("sentinel\n");
		expect(fs.existsSync(path.join(root, "node_modules"))).toBe(false);
		expect(await installedIds()).toEqual([]);
	});

	it("exposes a user-scope install to the runtime loader but not to OMP extension roots", async () => {
		const home = path.join(root, "home");
		const pluginsDir = path.join(home, ".omp", "plugins");
		const homeManager = createManager(pluginsDir);
		await homeManager.addMarketplace(mkt);
		await homeManager.installPlugin("hello-plugin", "test-marketplace");

		const enabled = await getEnabledPlugins(root, { home });
		expect(enabled.map(plugin => [plugin.name, plugin.path])).toEqual([
			["hello-plugin", path.join(pluginsDir, "node_modules", "hello-plugin")],
		]);
		const extensionRoots = await listOmpExtensionRoots({
			cwd: home,
			home,
			repoRoot: null,
			extensionRoots: { explicit: [], configured: [], configuredLevel: "user", mode: "merge" },
		});
		expect(extensionRoots).toEqual([]);
	});

	it("exposes a project-scope install to the runtime loader from the project's own plugins root", async () => {
		const home = path.join(root, "home");
		const userPlugins = path.join(home, ".omp", "plugins");
		const anchor = path.join(root, "anchor");
		const projectPlugins = path.join(anchor, ".omp", "plugins");
		fs.mkdirSync(projectPlugins, { recursive: true });
		const scoped = createManager(userPlugins, path.join(projectPlugins, "installed_plugins.json"));
		await scoped.addMarketplace(mkt);
		await scoped.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

		const link = path.join(projectPlugins, "node_modules", "hello-plugin");
		const enabled = await getEnabledPlugins(anchor, { home });
		expect(enabled.map(plugin => [plugin.name, plugin.path])).toEqual([["hello-plugin", link]]);
		expect(fs.realpathSync(link)).toBe(
			fs.realpathSync(path.join(userPlugins, "cache", "plugins", "test-marketplace___hello-plugin___1.0.0")),
		);
		expect((await lock(projectPlugins)).plugins["hello-plugin"]).toEqual({
			version: "1.0.0",
			enabledFeatures: null,
			enabled: true,
			marketplaceId: HELLO,
		});
		// User-scope runtime tree stays untouched.
		expect(fs.existsSync(path.join(userPlugins, "node_modules", "hello-plugin"))).toBe(false);
		expect(fs.existsSync(path.join(userPlugins, "omp-plugins.lock.json"))).toBe(false);
	});

	describe("project marketplace operations across profiles", () => {
		async function fixture(legacy = false) {
			const project = path.join(root, "shared-project");
			const projectPlugins = path.join(project, ".omp", "plugins");
			const registry = path.join(projectPlugins, "installed_plugins.json");
			const firstHome = path.join(root, "profile-first");
			const secondHome = path.join(root, "profile-second");
			const firstPlugins = piUtils.getPluginsDir(firstHome);
			const secondPlugins = piUtils.getPluginsDir(secondHome);
			const firstCache = path.join(firstPlugins, "cache", "plugins");
			const secondCache = path.join(secondPlugins, "cache", "plugins");
			const first = createManager(firstPlugins, registry);
			const second = createManager(secondPlugins, registry);
			const marker = "profile-copy.txt";
			const sentinel = path.join(secondCache, "independent-cache", marker);
			put(sentinel, "independent cache bytes");
			await fsp.mkdir(path.join(project, ".git"), { recursive: true });
			for (const profile of [first, second]) {
				const catalog = await profile.addMarketplace(mkt);
				expect(catalog).toMatchObject({ name: "test-marketplace", sourceType: "local" });
			}
			put(helloFile(marker), "first profile physical bytes");
			const installed = await first.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
			expect(path.dirname(installed.installPath)).toBe(firstCache);
			expect(path.dirname(installed.installPath)).not.toBe(secondCache);
			const link = path.join(projectPlugins, "node_modules", "hello-plugin");
			expect(await fsp.realpath(link)).toBe(await fsp.realpath(installed.installPath));
			const registration = async () => (await readInstalledPluginsRegistry(registry)).plugins[HELLO];
			expect(await registration()).toEqual([installed]);
			for (const plugins of [firstPlugins, secondPlugins]) {
				expect((await readInstalledPluginsRegistry(path.join(plugins, "installed_plugins.json"))).plugins).toEqual(
					{},
				);
			}

			const features = ["project-feature"];
			const settings = { theme: "shared project" };
			const lockPath = path.join(projectPlugins, "omp-plugins.lock.json");
			await editJson(lockPath, config => {
				const state = (config.plugins as Record<string, Json>)["hello-plugin"];
				state.enabledFeatures = features;
				if (legacy) delete state.marketplaceId;
				(config.settings as Json)["hello-plugin"] = settings;
			});
			const oldState = (await lock(projectPlugins)).plugins["hello-plugin"];
			if (legacy) expect(oldState).not.toHaveProperty("marketplaceId");
			else expect(oldState.marketplaceId).toBe(HELLO);
			const enabled = async () => {
				const cwd = await fsp.mkdtemp(path.join(project, "reader-"));
				return await Promise.all(
					(await getEnabledPlugins(cwd, { home: secondHome })).map(async plugin => ({
						name: plugin.name,
						scope: plugin.scope,
						version: plugin.version,
						path: await fsp.realpath(plugin.path),
						enabledFeatures: plugin.enabledFeatures,
					})),
				);
			};
			const selected = async (target: string, name = "hello-plugin", version = "1.0.0") => [
				{ name, scope: "project" as const, version, path: await fsp.realpath(target), enabledFeatures: features },
			];
			expect(await enabled()).toEqual(await selected(installed.installPath));
			return {
				second,
				secondPlugins,
				projectPlugins,
				registration,
				installed,
				link,
				lockPath,
				secondCache,
				sentinel,
				marker,
				features,
				settings,
				enabled,
				selected,
			};
		}

		it.each([
			["force reinstalls a same-name owned alias", "hello-plugin", "1.0.0", false],
			["upgrades and detaches the old alias on rename", "hello-profile-next", "2.0.0", false],
			["force reinstalls a registered legacy alias", "hello-plugin", "1.0.0", true],
		] as const)("%s from the second profile", async (_scenario, name, version, legacy) => {
			const f = await fixture(legacy);
			put(helloFile(f.marker), "second profile physical bytes");
			await setPluginJsonVersion(version);
			await editJson(helloFile("package.json"), pkg => {
				pkg.name = name;
				pkg.version = version;
			});
			const replacement =
				version === "1.0.0"
					? await f.second.installPlugin("hello-plugin", "test-marketplace", { force: true, scope: "project" })
					: await f.second.upgradePlugin(HELLO, "project");

			expect(replacement).toMatchObject({ scope: "project", version });
			expect(path.dirname(replacement.installPath)).toBe(f.secondCache);
			expect(await f.registration()).toEqual([replacement]);
			expect(await fsp.realpath(path.join(f.projectPlugins, "node_modules", name))).toBe(
				await fsp.realpath(replacement.installPath),
			);
			if (name !== "hello-plugin") expect(await fsp.readdir(path.dirname(f.link))).not.toContain("hello-plugin");
			expect(await lock(f.projectPlugins)).toEqual({
				plugins: { [name]: { version, enabled: true, enabledFeatures: f.features, marketplaceId: HELLO } },
				settings: { [name]: f.settings },
			});
			expect(await f.enabled()).toEqual(await f.selected(replacement.installPath, name, version));
			expect(await Bun.file(path.join(replacement.installPath, f.marker)).text()).toBe(
				"second profile physical bytes",
			);
			expect(await Bun.file(path.join(f.installed.installPath, f.marker)).text()).toBe(
				"first profile physical bytes",
			);
			expect(await Bun.file(f.sentinel).text()).toBe("independent cache bytes");
		});

		it("disables and re-enables the registered project alias from the second profile", async () => {
			const f = await fixture();
			const target = await fsp.readlink(f.link);
			await f.second.setPluginEnabled(HELLO, false, "project");
			expect(await f.registration()).toEqual([{ ...f.installed, enabled: false }]);
			expect(await fsp.readlink(f.link)).toBe(target);
			expect((await lock(f.projectPlugins)).plugins["hello-plugin"]).toMatchObject({
				enabled: false,
				enabledFeatures: f.features,
				marketplaceId: HELLO,
			});
			expect(await f.enabled()).toEqual([]);

			await f.second.setPluginEnabled(HELLO, true, "project");
			expect(await f.registration()).toEqual([{ ...f.installed, enabled: true }]);
			expect(await fsp.readlink(f.link)).toBe(target);
			const after = await lock(f.projectPlugins);
			expect(after.plugins["hello-plugin"]).toMatchObject({
				enabled: true,
				enabledFeatures: f.features,
				marketplaceId: HELLO,
			});
			expect(after.settings["hello-plugin"]).toEqual(f.settings);
			expect(await f.enabled()).toEqual(await f.selected(f.installed.installPath));
			expect(await Bun.file(path.join(f.installed.installPath, f.marker)).text()).toBe(
				"first profile physical bytes",
			);
		});

		it("uninstalls the registered project alias from the second profile without deleting the first profile copy", async () => {
			const f = await fixture();
			await f.second.uninstallPlugin(HELLO, "project");
			expect(await f.registration()).toBeUndefined();
			expect(await fsp.readdir(path.dirname(f.link))).not.toContain("hello-plugin");
			expect(await lock(f.projectPlugins)).toEqual({ plugins: {}, settings: {} });
			expect(await f.enabled()).toEqual([]);
			expect(await Bun.file(path.join(f.installed.installPath, f.marker)).text()).toBe(
				"first profile physical bytes",
			);
			expect(await Bun.file(f.sentinel).text()).toBe("independent cache bytes");
		});

		it.each([
			["explicit local ownership", null, false],
			["a different marketplace owner", "other-plugin@other-marketplace", false],
			["an unregistered lookalike target", HELLO, true],
		] as const)("does not claim a shared project alias with %s", async (_scenario, owner, lookalike) => {
			const f = await fixture();
			let target = f.installed.installPath;
			if (lookalike) {
				target = path.join(root, "external", path.basename(target));
				await fsp.cp(f.installed.installPath, target, { recursive: true });
				await fsp.unlink(f.link);
				await fsp.symlink(target, f.link, process.platform === "win32" ? "junction" : "dir");
			}
			await editJson(f.lockPath, config => {
				(config.plugins as Record<string, Json>)["hello-plugin"].marketplaceId = owner;
			});
			const lockBefore = await fsp.readFile(f.lockPath, "utf8");
			const linkBefore = await fsp.readlink(f.link);
			expect(await fsp.realpath(f.link)).toBe(await fsp.realpath(target));
			expect(await f.registration()).toEqual([f.installed]);
			expect(await f.enabled()).toEqual(await f.selected(target));
			await expect(
				f.second.installPlugin("hello-plugin", "test-marketplace", { force: true, scope: "project" }),
			).rejects.toThrow(/conflicts with installed package/);
			expect(await f.registration()).toEqual([f.installed]);
			expect(await fsp.readFile(f.lockPath, "utf8")).toBe(lockBefore);

			await f.second.setPluginEnabled(HELLO, false, "project");
			expect(await f.registration()).toEqual([{ ...f.installed, enabled: false }]);
			expect(await fsp.readFile(f.lockPath, "utf8")).toBe(lockBefore);
			expect(await f.enabled()).toEqual(await f.selected(target));
			await f.second.uninstallPlugin(HELLO, "project");
			expect(await f.registration()).toBeUndefined();
			expect(await fsp.readFile(f.lockPath, "utf8")).toBe(lockBefore);
			expect(await fsp.readlink(f.link)).toBe(linkBefore);
			expect(await f.enabled()).toEqual(await f.selected(target));
			expect(await Bun.file(path.join(target, f.marker)).text()).toBe("first profile physical bytes");
			expect(await Bun.file(path.join(f.installed.installPath, f.marker)).text()).toBe(
				"first profile physical bytes",
			);
			expect(await Bun.file(f.sentinel).text()).toBe("independent cache bytes");
		});

		describe.skipIf(process.platform !== "win32")("Windows cross-profile junction retry", () => {
			it.each(["before", "after"] as const)(
				"retries a project reinstall interrupted %s replacing the junction and before publishing the registry",
				async arm => {
					const f = await fixture();
					const registry = path.join(f.projectPlugins, "installed_plugins.json");
					const registryBefore = await fsp.readFile(registry, "utf8");
					const lockBefore = await fsp.readFile(f.lockPath, "utf8");
					const oldTarget = await fsp.realpath(f.link);
					const oldJunction = await fsp.readlink(f.link);
					expect((await fsp.lstat(f.link)).isSymbolicLink()).toBe(true);
					expect(path.isAbsolute(oldJunction)).toBe(true);
					expect(oldTarget).toBe(await fsp.realpath(f.installed.installPath));
					put(helloFile(f.marker), "second profile physical bytes");

					const interruption = new Error(`stopped ${arm} replacing the project junction`);
					const rm = fsp.rm;
					const symlink = fsp.symlink;
					let reached = false;
					const stopBefore = spyOn(fsp, "rm").mockImplementation(async (file, options) => {
						if (arm === "before" && file === f.link) {
							reached = true;
							throw interruption;
						}
						await rm(file, options);
					});
					const stopAfter = spyOn(fsp, "symlink").mockImplementation(async (target, file, type) => {
						await symlink(target, file, type);
						if (arm === "after" && file === f.link) {
							expect(type).toBe("junction");
							reached = true;
							throw interruption;
						}
					});
					try {
						await expect(
							f.second.installPlugin("hello-plugin", "test-marketplace", { force: true, scope: "project" }),
						).rejects.toThrow(interruption.message);
					} finally {
						stopAfter.mockRestore();
						stopBefore.mockRestore();
					}

					expect(reached).toBe(true);
					expect(await fsp.readFile(registry, "utf8")).toBe(registryBefore);
					expect(await f.registration()).toEqual([f.installed]);
					expect(await fsp.readFile(f.lockPath, "utf8")).toBe(lockBefore);
					const prepared = getCachedPluginPath(
						f.secondCache,
						"test-marketplace",
						"hello-plugin",
						f.installed.version,
					);
					expect(await Bun.file(path.join(prepared, f.marker)).text()).toBe("second profile physical bytes");
					expect((await fsp.lstat(f.link)).isSymbolicLink()).toBe(true);
					if (arm === "before") expect(await fsp.readlink(f.link)).toBe(oldJunction);
					const interruptedTarget = arm === "before" ? f.installed.installPath : prepared;
					expect(await fsp.realpath(f.link)).toBe(await fsp.realpath(interruptedTarget));
					expect(await f.enabled()).toEqual(await f.selected(interruptedTarget));

					const retry = createManager(f.secondPlugins, registry);
					const replacement = await retry.installPlugin("hello-plugin", "test-marketplace", {
						force: true,
						scope: "project",
					});
					expect(path.dirname(replacement.installPath)).toBe(f.secondCache);
					expect(await f.registration()).toEqual([replacement]);
					expect(await fsp.readdir(path.dirname(f.link))).toEqual(["hello-plugin"]);
					expect((await fsp.lstat(f.link)).isSymbolicLink()).toBe(true);
					expect(await fsp.realpath(f.link)).toBe(await fsp.realpath(replacement.installPath));
					expect(await lock(f.projectPlugins)).toEqual({
						plugins: {
							"hello-plugin": {
								version: f.installed.version,
								enabled: true,
								enabledFeatures: f.features,
								marketplaceId: HELLO,
							},
						},
						settings: { "hello-plugin": f.settings },
					});
					expect(await f.enabled()).toEqual(await f.selected(replacement.installPath));
					expect(await Bun.file(path.join(f.installed.installPath, f.marker)).text()).toBe(
						"first profile physical bytes",
					);
					expect(await Bun.file(path.join(prepared, f.marker)).text()).toBe("second profile physical bytes");
					expect(await Bun.file(path.join(replacement.installPath, f.marker)).text()).toBe(
						"second profile physical bytes",
					);
					expect(await Bun.file(f.sentinel).text()).toBe("independent cache bytes");
				},
			);
		});
	});

	it("hides legacy marketplace entries that pre-date the scope field from PluginManager", async () => {
		await installHelloIn("user");
		await editJson(path.join(root, "installed_plugins.json"), registry => {
			const plugins = registry.plugins as Record<string, Json[]>;
			for (const id in plugins) for (const entry of plugins[id]) delete entry.scope;
		});

		const pluginManager = pluginManagerAt(root);
		expect(await pluginManager.list()).toEqual([]);
		expect((await pluginManager.doctor()).filter(check => check.name.includes("hello-plugin"))).toEqual([]);
	});

	it("doctor restores a pruned marketplace link without dropping runtime settings", async () => {
		const home = path.join(root, "home");
		const dir = path.join(home, ".omp", "plugins");
		const marketplace = createManager(dir);
		await marketplace.addMarketplace(mkt);
		await marketplace.installPlugin("hello-plugin", "test-marketplace");
		put(path.join(dir, "package.json"), { dependencies: {} });
		const link = path.join(dir, "node_modules", "hello-plugin");
		const target = fs.realpathSync(link);
		const before = await lock(dir);
		fs.rmSync(path.dirname(link), { recursive: true });
		expect(await getEnabledPlugins(root, { home })).toEqual([]);
		const doctor = pluginManagerAt(dir);
		expect(await doctor.doctor()).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", status: "error" }),
		);
		expect(fs.existsSync(link)).toBe(false);
		const checks = await doctor.doctor({ fix: true });
		expect(checks.filter(check => check.status === "error" && !check.fixed)).toEqual([]);
		expect(fs.realpathSync(link)).toBe(target);
		expect(await lock(dir)).toEqual(before);
		expect((await getEnabledPlugins(root, { home })).map(plugin => plugin.name)).toEqual(["hello-plugin"]);
		expect((await doctor.doctor({ fix: true })).filter(check => check.name.includes("hello-plugin"))).toEqual([]);
	});

	it("doctor still removes unrelated orphans while a marketplace cache is missing", async () => {
		await installHelloIn("user");
		await editJson(path.join(root, "omp-plugins.lock.json"), config => {
			setField(config.plugins as Json, "ghost", { version: "3.0.0", enabledFeatures: null, enabled: true });
		});
		fs.rmSync(realLink("hello-plugin"), { recursive: true });
		expect(await pluginManagerAt(root).doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "orphan:ghost", status: "warning", fixed: true }),
		);
		expect(await lockKeys()).toEqual(["hello-plugin"]);
	});

	it("doctor handles a marketplace plugin without package.json by its catalog name", async () => {
		fs.rmSync(path.join(mkt, "plugins/hello-plugin/package.json"));
		await installHelloIn("user");
		await editJson(path.join(root, "omp-plugins.lock.json"), config => {
			setField(config.plugins as Json, "ghost", { version: "1.0.0", enabledFeatures: null, enabled: true });
		});
		const link = path.join(root, "node_modules", "hello-plugin");
		const target = realLink("hello-plugin");
		const doctor = pluginManagerAt(root);
		expect(await doctor.doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "orphan:ghost", status: "warning", fixed: true }),
		);
		fs.unlinkSync(link);
		expect(await doctor.doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", fixed: true }),
		);
		expect(fs.realpathSync(link)).toBe(target);
		expect(await lockKeys()).toEqual(["hello-plugin"]);
	});

	it("doctor keeps marketplace settings when the cache target is gone", async () => {
		await installHelloIn("user");
		const before = await lock();
		const link = path.join(root, "node_modules", "hello-plugin");
		fs.rmSync(fs.realpathSync(link), { recursive: true });
		expect(await pluginManagerAt(root).doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", status: "error", fixed: false }),
		);
		expect(await lock()).toEqual(before);
	});

	it("keeps scoped settings when the cache no longer identifies the runtime name", async () => {
		put(path.join(mkt, "plugins/hello-plugin/package.json"), { name: "@vendor/hello", version: "1.0.0" });
		await installHelloIn("user");
		await editJson(path.join(root, "omp-plugins.lock.json"), config => {
			config.settings = { "@vendor/hello": { color: "blue" } };
		});
		const before = await lock();
		const link = path.join(root, "node_modules", "@vendor", "hello");
		const cache = fs.realpathSync(link);
		put(path.join(cache, "package.json"), { version: "1.0.0" });
		const doctor = pluginManagerAt(root);
		fs.unlinkSync(link);
		expect(await doctor.doctor({ fix: true })).toContainEqual(
			expect.objectContaining({
				name: "plugin:@vendor/hello",
				status: "error",
				message: expect.stringContaining(HELLO),
			}),
		);
		expect(await lock()).toEqual(before);
		fs.unlinkSync(path.join(cache, "package.json"));
		await doctor.doctor({ fix: true });
		expect(await lock()).toEqual(before);
		fs.rmSync(cache, { recursive: true });
		await doctor.doctor({ fix: true });
		expect(await lock()).toEqual(before);
	});

	it("does not restore a link from an unreadable marketplace manifest", async () => {
		const [installed] = await installHelloIn("user");
		const link = path.join(root, "node_modules", "hello-plugin");
		const manifest = path.join(installed.installPath, "package.json");
		put(manifest, "{");
		fs.unlinkSync(link);
		expect(await pluginManagerAt(root).doctor({ fix: true })).toContainEqual(
			expect.objectContaining({
				name: "marketplace:hello-plugin:link",
				message: expect.stringContaining(manifest),
				fixed: false,
			}),
		);
		expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
	});

	it("doctor leaves a directory occupying a marketplace link intact", async () => {
		await installHelloIn("user");
		const link = path.join(root, "node_modules", "hello-plugin");
		fs.unlinkSync(link);
		put(path.join(link, "package.json"), { name: "hello-plugin", version: "9.9.9", omp: { tools: "tools" } });
		fs.mkdirSync(path.join(link, "tools"));
		expect(await pluginManagerAt(root).doctor()).toContainEqual(
			expect.objectContaining({ name: "plugin:hello-plugin", status: "ok", message: "v9.9.9" }),
		);
		put(path.join(root, "package.json"), { dependencies: {} });
		expect(await pluginManagerAt(root).doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", status: "error", fixed: false }),
		);
		expect((await Bun.file(path.join(link, "package.json")).json()).version).toBe("9.9.9");
	});

	it("keeps same-name local runtime links visible to PluginManager", async () => {
		await installHelloIn("user");
		const localPlugin = path.join(root, "local-dev-plugin");
		put(path.join(localPlugin, "package.json"), { name: "hello-plugin", version: "9.9.9", omp: { tools: "tools" } });
		fs.mkdirSync(path.join(localPlugin, "tools"));
		const link = path.join(root, "node_modules", "hello-plugin");
		const pluginManager = pluginManagerAt(root);
		await pluginManager.link(localPlugin);
		expect((await pluginManager.list()).map(plugin => `${plugin.name}@${plugin.version}`)).toEqual([
			"hello-plugin@9.9.9",
		]);
		expect(await pluginManager.doctor()).toContainEqual({
			name: "plugin:hello-plugin",
			status: "ok",
			message: "v9.9.9",
		});

		fs.unlinkSync(link);
		const before = await lock();
		expect(await pluginManager.doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", status: "error", fixed: false }),
		);
		expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
		expect(await lock()).toEqual(before);
	});

	it("installPlugin embeds config-only LSP/DAP metadata, keeping YAML files YAML", async () => {
		const lspServers = { "csharp-ls": { command: "csharp-ls", extensionToLanguage: { ".cs": "csharp" } } };
		const dapAdapters = { "ruby-debug": { command: "ruby-debug-adapter", fileTypes: [".rb"] } };
		const source = writeMarketplace(
			path.join(root, "config"),
			"config-market",
			[
				{ name: "csharp-lsp", lspServers },
				{ name: "ruby-dap", dapAdapters },
				{ name: "ruby-dap-yaml", dapAdapters: "dap.yaml" },
			],
			{ "plugins/ruby-dap-yaml/dap.yaml": "adapters:\n  ruby-debug:\n    command: ruby-debug-adapter\n" },
		);
		await manager.addMarketplace(source);
		const install = async (name: string) => (await manager.installPlugin(name, "config-market")).installPath;

		expect(await Bun.file(path.join(await install("csharp-lsp"), ".lsp.json")).json()).toEqual({
			servers: lspServers,
		});
		expect(await Bun.file(path.join(await install("ruby-dap"), ".dap.json")).json()).toEqual({
			adapters: dapAdapters,
		});
		const yamlDir = await install("ruby-dap-yaml");
		expect(fs.existsSync(path.join(yamlDir, ".dap.json"))).toBe(false);
		expect(fs.readFileSync(path.join(yamlDir, ".dap.yaml"), "utf8")).toContain("ruby-debug-adapter");

		const pluginManager = pluginManagerAt(root);
		expect(await pluginManager.list()).toEqual([]);
		expect((await pluginManager.doctor()).filter(check => /csharp|ruby/.test(check.name))).toEqual([]);
	});

	it("reinstall requires force; forcing preserves the old copy and the disabled state", async () => {
		const [first] = await installHelloIn("user");
		await expect(installHello()).rejects.toThrow(/already installed/);
		await manager.setPluginEnabled(HELLO, false);

		const second = await installHello({ force: true });
		expect(second.installPath).not.toBe(first.installPath);
		expect(fs.existsSync(first.installPath)).toBe(true);
		expect(realLink("hello-plugin")).toBe(fs.realpathSync(second.installPath));
		expect(await registered("user")).toEqual([second]);
		expect((await lock()).plugins["hello-plugin"].enabled).toBe(false);
		expect(await installedIds()).toEqual([HELLO]);
	});

	it("validateInstallPlugin checks preconditions without mutating registries", async () => {
		await addHello();
		const validate = (options?: { force?: boolean; scope?: Scope }) =>
			manager.validateInstallPlugin("hello-plugin", "test-marketplace", options);
		await expect(validate({ scope: "project" })).resolves.toBeUndefined();
		expect(await registered("project")).toBeUndefined();

		await installHello();
		await expect(validate()).rejects.toThrow(/already installed/);
		await expect(validate({ force: true })).resolves.toBeUndefined();
		await setCatalogEntry("lspServers", "../outside.json");
		await expect(validate({ force: true })).rejects.toThrow(/lspServers path escapes the plugin directory/);
	});

	// ── Scopes ────────────────────────────────────────────────────────────

	it("a plugin in both scopes needs an explicit scope; user-scope uninstall keeps the shared cache", async () => {
		const [userEntry] = await installHelloIn("user", "project");
		// Each mutating op refuses the ambiguous target before touching any state.
		for (const run of [
			() => manager.uninstallPlugin(HELLO),
			() => manager.uninstallPlugin(HELLO, undefined, { dryRun: true }),
			() => manager.setPluginEnabled(HELLO, false),
			() => manager.upgradePlugin(HELLO),
		]) {
			await expect(run()).rejects.toThrow(/both user and project scope/);
		}
		await manager.uninstallPlugin(HELLO, "user", { dryRun: true });

		// Each scope's install lands only in its own registry.
		expect(await registered("user")).toHaveLength(1);
		expect(await registered("project")).toHaveLength(1);
		const installed = await manager.listInstalledPlugins();
		expect(installed.find(plugin => plugin.scope === "user")?.shadowedBy).toBe("project");

		await manager.uninstallPlugin(HELLO, "user");
		expect(await registered("user")).toBeUndefined();
		expect((await registered("project"))?.[0].scope).toBe("project");
		expect(fs.existsSync(userEntry.installPath)).toBe(true);
		await expect(manager.uninstallPlugin(HELLO, "user", { dryRun: true })).rejects.toThrow(
			/not installed in user scope/,
		);
	});

	it("outside the project, project installs are refused and user-scope uninstall keeps the project's cache", async () => {
		const [, projectEntry] = await installHelloIn("user", "project");
		const outside = createManager(root);
		await expect(outside.installPlugin("hello-plugin", "test-marketplace", { scope: "project" })).rejects.toThrow(
			/project directory/,
		);
		await outside.uninstallPlugin(HELLO, "user");
		expect(fs.existsSync(projectEntry.installPath)).toBe(true);

		// Once the project drops it too, nothing references the cache dir and it is collected.
		await manager.uninstallPlugin(HELLO, "project");
		expect(fs.existsSync(projectEntry.installPath)).toBe(false);
	});

	it("keeps an interrupted shared reinstall's live runtime copy and converges on retry", async () => {
		const [, old] = await installHelloIn("user", "project");
		await editJson(helloFile("package.json"), pkg => {
			pkg.name = "renamed-hello";
		});
		const userRegistry = path.join(root, "installed_plugins.json");
		const rename = fsp.rename;
		const stop = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			if (to === userRegistry) throw new Error("interrupted before user registry publication");
			await rename(from, to);
		});
		try {
			await expect(installHello({ scope: "project", force: true })).rejects.toThrow(
				"interrupted before user registry publication",
			);
		} finally {
			stop.mockRestore();
		}

		const project = (await registered("project"))![0];
		expect(project.installPath).not.toBe(old.installPath);
		expect((await registered("user"))?.[0].installPath).toBe(old.installPath);
		expect(realLink("renamed-hello")).toBe(fs.realpathSync(project.installPath));
		await manager.uninstallPlugin(HELLO, "project");
		expect(await registered("project")).toBeUndefined();
		expect(realLink("renamed-hello")).toBe(fs.realpathSync(project.installPath));

		const final = await installHello({ scope: "user", force: true });
		expect((await registered("user"))?.[0].installPath).toBe(final.installPath);
		expect(realLink("renamed-hello")).toBe(fs.realpathSync(final.installPath));
		expect(await lockKeys()).toEqual(["renamed-hello"]);
		expect(linked("hello-plugin")).toBe(false);
		expect(fs.existsSync(old.installPath)).toBe(true);
	});

	describe.skipIf(process.platform === "win32")("marketplace runtime alias recovery", () => {
		it.each(["user", "project"] as const)("uninstalls a new runtime alias before activation (%s)", async scope => {
			await installHelloIn("user", "project");
			const otherScope = scope === "user" ? "project" : "user";
			const other = await registered(otherScope);
			const dir = scope === "project" ? path.join(root, "project") : root;
			const beta = path.join(dir, "node_modules", "renamed-hello");
			await editJson(helloFile("package.json"), pkg => {
				pkg.name = "renamed-hello";
			});

			const rename = fsp.rename;
			const stop = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
				await rename(from, to);
				if (to === beta) throw new Error("interrupted after new runtime link");
			});
			try {
				await expect(installHello({ scope, force: true })).rejects.toThrow("interrupted after new runtime link");
			} finally {
				stop.mockRestore();
			}
			expect(await Bun.file(path.join(beta, "package.json")).json()).toMatchObject({ name: "renamed-hello" });
			expect(await lockKeys(dir)).toEqual(["hello-plugin", "renamed-hello"]);
			const { plugins } = await lock(dir);
			expect(plugins["hello-plugin"]).toMatchObject({ marketplaceId: HELLO, enabled: true });
			expect(plugins["renamed-hello"]).toMatchObject({ marketplaceId: HELLO, enabled: false });

			await manager.uninstallPlugin(HELLO, scope);
			expect(await registered(scope)).toBeUndefined();
			expect(await registered(otherScope)).toEqual(other);
			expect(await lockKeys(dir)).toEqual([]);
			expect(await fsp.readdir(path.dirname(beta))).not.toContain("renamed-hello");
			await installHello({ scope });
			expect(await lockKeys(dir)).toEqual(["renamed-hello"]);
		});

		it.each(["reinstall", "upgrade", "uninstall"] as const)(
			"keeps a local link to a retired marketplace generation on %s",
			async operation => {
				await installHelloIn("user");
				const retained = await installHello({ force: true });
				await editJson(helloFile("package.json"), pkg => {
					pkg.name = "renamed-hello";
				});
				const active = await installHello({ force: true });
				expect(retained.installPath).not.toBe(active.installPath);

				await pluginManagerAt(root).link(retained.installPath);
				const settings = { keep: "local" };
				await editJson(path.join(root, "omp-plugins.lock.json"), current => {
					(current.settings as Json)["hello-plugin"] = settings;
				});
				const retainedReal = fs.realpathSync(retained.installPath);
				expect(realLink("hello-plugin")).toBe(retainedReal);

				if (operation === "uninstall") {
					await manager.uninstallPlugin(HELLO);
					expect(await registered("user")).toBeUndefined();
				} else {
					if (operation === "upgrade") await setPluginJsonVersion("2.0.0");
					const installed = await installHello({ force: true });
					expect(await registered("user")).toEqual([installed]);
				}

				expect(linked("hello-plugin")).toBe(true);
				expect(realLink("hello-plugin")).toBe(retainedReal);
				expect((await lock()).settings["hello-plugin"]).toEqual(settings);
			},
		);

		it("clears the previous runtime key when reinstall is interrupted after unlinking it", async () => {
			await installHelloIn("user");
			await editJson(helloFile("package.json"), pkg => {
				pkg.name = "renamed-hello";
			});
			const alpha = path.join(root, "node_modules", "hello-plugin");
			const rm = fsp.rm;
			const stop = spyOn(fsp, "rm").mockImplementation(async (file, options) => {
				await rm(file, options);
				if (file === alpha) throw new Error("interrupted after old runtime unlink");
			});
			try {
				await expect(installHello({ force: true })).rejects.toThrow("interrupted after old runtime unlink");
			} finally {
				stop.mockRestore();
			}
			expect(linked("hello-plugin")).toBe(false);
			expect(linked("renamed-hello")).toBe(true);

			const final = await installHello({ force: true });
			expect(await registered("user")).toEqual([final]);
			expect(await lockKeys()).toEqual(["renamed-hello"]);

			const other = namedMarketplace(path.join(root, "other"), "other-market", "other-plugin", "hello-plugin");
			await manager.addMarketplace(other);
			const later = await manager.installPlugin("other-plugin", "other-market");
			expect(realLink("hello-plugin")).toBe(fs.realpathSync(later.installPath));
		});
	});

	describe.skipIf(process.platform === "win32")("marketplace runtime handoff", () => {
		async function installInReaderHome() {
			const home = path.join(root, "reader-home");
			const plugins = path.join(home, ".omp", "plugins");
			const readerManager = createManager(plugins);
			await readerManager.addMarketplace(mkt);
			const installed = await readerManager.installPlugin("hello-plugin", "test-marketplace");
			return { home, plugins, readerManager, installed };
		}

		it("uninstalls the same-name runtime after an interrupted version upgrade", async () => {
			const { home, plugins, readerManager, installed } = await installInReaderHome();
			await setPluginJsonVersion("2.0.0");
			await setVersion(helloFile("package.json"), "2.0.0");
			const registry = path.join(plugins, "installed_plugins.json");
			const rename = fsp.rename;
			const stop = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
				if (to === registry) throw new Error("interrupted before the upgraded registry");
				await rename(from, to);
			});
			try {
				await expect(readerManager.upgradePlugin(HELLO)).rejects.toThrow(
					"interrupted before the upgraded registry",
				);
			} finally {
				stop.mockRestore();
			}
			expect((await readInstalledPluginsRegistry(registry)).plugins[HELLO]).toEqual([installed]);
			const beforeCwd = path.join(root, "before-uninstall");
			await fsp.mkdir(beforeCwd);
			const before = await getEnabledPlugins(beforeCwd, { home });
			expect(before.map(entry => [entry.name, entry.version])).toEqual([["hello-plugin", "2.0.0"]]);

			await readerManager.uninstallPlugin(HELLO);
			expect((await readInstalledPluginsRegistry(registry)).plugins[HELLO]).toBeUndefined();
			const afterCwd = path.join(root, "after-uninstall");
			await fsp.mkdir(afterCwd);
			expect(await getEnabledPlugins(afterCwd, { home })).toEqual([]);
			expect(await fsp.readdir(path.join(plugins, "node_modules"))).not.toContain("hello-plugin");
			expect((await readerManager.installPlugin("hello-plugin", "test-marketplace")).version).toBe("2.0.0");
		});

		it("loads only the selected runtime name before and after activation on rename", async () => {
			const { home, plugins, readerManager, installed } = await installInReaderHome();
			await editJson(helloFile("package.json"), pkg => {
				pkg.name = "renamed-hello";
			});
			const lockPath = path.join(plugins, "omp-plugins.lock.json");
			const settings = { theme: "dark" };
			const beforeCwd = path.join(root, "reservation-reader");
			await fsp.mkdir(beforeCwd);
			const oldLink = path.join(plugins, "node_modules", "hello-plugin");
			const newLink = path.join(plugins, "node_modules", "renamed-hello");
			await editJson(lockPath, current => {
				(current.plugins as Record<string, Json>)["hello-plugin"].enabledFeatures = ["alpha"];
				current.settings = { "hello-plugin": settings };
			});

			// Observe both real atomic lock renames. Stop after activation, before detaching the old link.
			let sawReservation = false;
			const rename = fs.promises.rename;
			const stop = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
				await rename(from, to);
				if (to !== lockPath) return;
				const { plugins: runtime } = await lock(plugins);
				if (runtime["renamed-hello"]?.enabled === true) {
					throw new Error("interrupted after runtime activation");
				}
				expect(sawReservation).toBe(false);
				expect(runtime["hello-plugin"]).toMatchObject({ marketplaceId: HELLO, enabled: true });
				expect(runtime["renamed-hello"]).toMatchObject({ marketplaceId: HELLO, enabled: false });
				expect(fs.realpathSync(oldLink)).toBe(fs.realpathSync(installed.installPath));
				expect(fs.existsSync(newLink)).toBe(false);
				const prior = await getEnabledPlugins(beforeCwd, { home });
				expect(prior.map(entry => entry.name)).toEqual(["hello-plugin"]);
				expect(prior[0]?.enabledFeatures).toEqual(["alpha"]);
				sawReservation = true;
			});
			try {
				const replacement = readerManager.installPlugin("hello-plugin", "test-marketplace", { force: true });
				await expect(replacement).rejects.toThrow("interrupted after runtime activation");
			} finally {
				stop.mockRestore();
			}
			expect(fs.realpathSync(oldLink)).toBe(fs.realpathSync(installed.installPath));
			expect(fs.realpathSync(newLink)).not.toBe(fs.realpathSync(oldLink));
			expect(sawReservation).toBe(true);
			const configured = await lock(plugins);
			expect(configured.plugins["hello-plugin"]).toMatchObject({ marketplaceId: HELLO, enabled: false });
			expect(configured.plugins["renamed-hello"]).toMatchObject({ marketplaceId: HELLO, enabled: true });

			const enabled = await getEnabledPlugins(root, { home });
			expect(enabled.map(entry => entry.name).sort()).toEqual(["renamed-hello"]);
			expect(enabled[0]?.enabledFeatures).toEqual(["alpha"]);
			expect(configured.settings["renamed-hello"]).toEqual(settings);
		});

		it.each(["enable", "disable then enable"] as const)(
			"keeps only the selected marketplace runtime alias when asked to %s after an interrupted rename",
			async operation => {
				const { home, plugins, readerManager, installed } = await installInReaderHome();
				const registry = path.join(plugins, "installed_plugins.json");
				const lockPath = path.join(plugins, "omp-plugins.lock.json");
				const oldLink = path.join(plugins, "node_modules", "hello-plugin");
				const newLink = path.join(plugins, "node_modules", "renamed-hello");
				await editJson(helloFile("package.json"), pkg => {
					pkg.name = "renamed-hello";
				});
				const rename = fs.promises.rename;
				const stop = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
					await rename(from, to);
					if (to === lockPath && (await lock(plugins)).plugins["renamed-hello"]?.enabled === true) {
						throw new Error("interrupted after selecting renamed-hello");
					}
				});
				try {
					await expect(
						readerManager.installPlugin("hello-plugin", "test-marketplace", { force: true }),
					).rejects.toThrow("interrupted after selecting renamed-hello");
				} finally {
					stop.mockRestore();
				}
				expect((await readInstalledPluginsRegistry(registry)).plugins[HELLO]).toEqual([installed]);
				expect(await fsp.realpath(oldLink)).toBe(await fsp.realpath(installed.installPath));
				expect(await fsp.realpath(newLink)).not.toBe(await fsp.realpath(oldLink));
				const interrupted = await lock(plugins);
				expect(interrupted.plugins["hello-plugin"]).toMatchObject({ enabled: false, marketplaceId: HELLO });
				expect(interrupted.plugins["renamed-hello"]).toMatchObject({ enabled: true, marketplaceId: HELLO });
				const activeNames = async () => {
					const cwd = await fsp.mkdtemp(path.join(root, "toggle-reader-"));
					return (await getEnabledPlugins(cwd, { home })).map(plugin => plugin.name);
				};
				expect(await activeNames()).toEqual(["renamed-hello"]);

				if (operation === "disable then enable") {
					await readerManager.setPluginEnabled(HELLO, false);
					const disabled = await lock(plugins);
					expect(disabled.plugins["hello-plugin"]?.enabled ?? false).toBe(false);
					expect(disabled.plugins["renamed-hello"]).toMatchObject({ enabled: false, marketplaceId: HELLO });
					expect((await readInstalledPluginsRegistry(registry)).plugins[HELLO]?.[0]?.enabled).toBe(false);
					expect(await activeNames()).toEqual([]);
				}

				const restarted = createManager(plugins);
				await restarted.setPluginEnabled(HELLO, true);
				expect((await readInstalledPluginsRegistry(registry)).plugins[HELLO]?.[0]?.enabled).toBe(true);
				const after = await lock(plugins);
				expect(after.plugins["hello-plugin"]?.enabled ?? false).toBe(false);
				expect(after.plugins["renamed-hello"]).toMatchObject({ enabled: true, marketplaceId: HELLO });
				expect(await activeNames()).toEqual(["renamed-hello"]);
			},
		);
	});

	it.skipIf(process.platform !== "win32")(
		"keeps the Windows junction retryable when its registry write fails",
		async () => {
			const [installed] = await installHelloIn("user");
			const junction = path.join(root, "node_modules", "hello-plugin");
			const registry = path.join(root, "installed_plugins.json");
			expect(path.isAbsolute(await fsp.readlink(junction))).toBe(true);
			const originalTarget = fs.realpathSync(installed.installPath);
			const rename = fsp.rename;
			const stop = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
				if (to === registry) throw new Error("cannot publish updated registry");
				await rename(from, to);
			});
			try {
				await expect(installHello({ force: true })).rejects.toThrow("cannot publish updated registry");
			} finally {
				stop.mockRestore();
			}
			expect(await registered("user")).toEqual([installed]);
			expect(fs.realpathSync(junction)).toBe(originalTarget);

			const replacement = await installHello({ force: true });
			expect(replacement.installPath).not.toBe(installed.installPath);
			expect(await registered("user")).toEqual([replacement]);
			expect(fs.realpathSync(junction)).toBe(fs.realpathSync(replacement.installPath));
		},
	);

	it.skipIf(process.platform !== "win32")(
		"preserves a deliberate Windows local relink to a retained marketplace copy",
		async () => {
			const [prior] = await installHelloIn("user");
			const current = await installHello({ force: true });
			const installed = fs.realpathSync(current.installPath);
			const retained = fs.realpathSync(prior.installPath);
			expect(installed).not.toBe(retained);

			const localManager = pluginManagerAt(root);
			await localManager.link(prior.installPath);
			const runtimePath = path.join(root, "node_modules", "hello-plugin");
			expect((await fsp.lstat(runtimePath)).isSymbolicLink()).toBe(true);
			expect(path.isAbsolute(await fsp.readlink(runtimePath))).toBe(true);
			expect(fs.realpathSync(runtimePath)).toBe(retained);
			expect((await registered("user"))?.[0].installPath).toBe(current.installPath);
			const settings = { theme: "local" };
			await editJson(path.join(root, "omp-plugins.lock.json"), config => {
				(config.settings as Json)["hello-plugin"] = settings;
			});

			await manager.uninstallPlugin(HELLO);
			expect(await registered("user")).toBeUndefined();
			expect(await fsp.readdir(path.dirname(runtimePath))).toContain("hello-plugin");
			expect(fs.realpathSync(runtimePath)).toBe(retained);
			expect((await lock()).settings["hello-plugin"]).toEqual(settings);
			expect(await localManager.list()).toContainEqual(
				expect.objectContaining({ name: "hello-plugin", enabled: true }),
			);
		},
	);

	it.skipIf(!tempVolumeFoldsCase())("preserves a case-only local relink to a retained marketplace copy", async () => {
		const [prior] = await installHelloIn("user");
		const retained = await fsp.realpath(prior.installPath);
		await editJson(helloFile("package.json"), pkg => {
			pkg.name = "Hello-Plugin";
		});
		const current = await installHello({ force: true });
		const installed = await fsp.realpath(current.installPath);
		expect(installed).not.toBe(retained);
		const lower = path.join(root, "node_modules", "hello-plugin");
		const upper = path.join(root, "node_modules", "Hello-Plugin");
		expect(await fsp.realpath(upper)).toBe(installed);
		expect((await lock()).plugins["Hello-Plugin"]).toMatchObject({ enabled: true, marketplaceId: HELLO });

		const localManager = pluginManagerAt(root);
		await localManager.link(prior.installPath);
		const [a, b] = await Promise.all([fsp.lstat(lower, { bigint: true }), fsp.lstat(upper, { bigint: true })]);
		expect(a.isSymbolicLink()).toBe(true);
		expect(b.isSymbolicLink()).toBe(true);
		expect([a.dev, a.ino]).toEqual([b.dev, b.ino]);
		expect(await fsp.realpath(lower)).toBe(retained);
		expect(await fsp.realpath(upper)).toBe(retained);
		expect((await lock()).plugins["hello-plugin"]).toMatchObject({ enabled: true, marketplaceId: null });
		expect(await registered("user")).toEqual([current]);
		const settings = { theme: "local" };
		await editJson(path.join(root, "omp-plugins.lock.json"), config => {
			(config.settings as Json)["hello-plugin"] = settings;
		});

		await manager.uninstallPlugin(HELLO);
		expect(await registered("user")).toBeUndefined();
		expect(await fsp.realpath(lower)).toBe(retained);
		expect((await lock()).plugins["hello-plugin"]).toMatchObject({ enabled: true, marketplaceId: null });
		expect((await lock()).settings["hello-plugin"]).toEqual(settings);
		expect(await localManager.list()).toContainEqual(
			expect.objectContaining({ name: "hello-plugin", enabled: true }),
		);
	});

	it.skipIf(process.platform !== "win32")(
		"retries a Windows case-only rename after registry publication stops before the junction switch",
		async () => {
			await editJson(helloFile("package.json"), pkg => {
				pkg.name = "Hello-Plugin";
			});
			const [prior] = await installHelloIn("user");
			const registry = path.join(root, "installed_plugins.json");
			const oldJunction = path.join(root, "node_modules", "Hello-Plugin");
			const oldTarget = fs.realpathSync(prior.installPath);
			expect((await fsp.lstat(oldJunction)).isSymbolicLink()).toBe(true);
			expect(path.isAbsolute(await fsp.readlink(oldJunction))).toBe(true);
			await editJson(helloFile("package.json"), pkg => {
				pkg.name = "hello-plugin";
			});

			const rename = fsp.rename;
			const stop = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
				await rename(from, to);
				if (to === registry) throw new Error("stopped after registry publication");
			});
			try {
				await expect(installHello({ force: true })).rejects.toThrow("stopped after registry publication");
			} finally {
				stop.mockRestore();
			}

			const published = (await registered("user"))?.[0];
			if (!published) throw new Error("Expected the registry to name a complete replacement");
			expect(published.installPath).not.toBe(prior.installPath);
			expect(await Bun.file(path.join(published.installPath, "package.json")).json()).toMatchObject({
				name: "hello-plugin",
			});
			expect(fs.realpathSync(oldJunction)).toBe(oldTarget);
			expect(await lockKeys()).toEqual(["Hello-Plugin", "hello-plugin"]);
			const reserved = await lock();
			expect(reserved.plugins["Hello-Plugin"]).toMatchObject({ enabled: true, marketplaceId: HELLO });
			expect(reserved.plugins["hello-plugin"]).toMatchObject({ enabled: false, marketplaceId: HELLO });

			const retry = await installHello({ force: true });
			expect(await registered("user")).toEqual([retry]);
			expect(await lockKeys()).toEqual(["hello-plugin"]);
			expect(fs.realpathSync(path.join(root, "node_modules", "hello-plugin"))).toBe(
				fs.realpathSync(retry.installPath),
			);
			expect(linked("Hello-Plugin")).toBe(false);
		},
	);

	it.skipIf(process.platform !== "linux")(
		"loads a legacy runtime lock without ownership and leaves its unrelated local link intact",
		async () => {
			const home = path.join(root, "legacy-home");
			const plugins = path.join(home, ".omp", "plugins");
			const legacyManager = createManager(plugins);
			await legacyManager.addMarketplace(mkt);
			const retained = await legacyManager.installPlugin("hello-plugin", "test-marketplace");
			await editJson(helloFile("package.json"), pkg => {
				pkg.name = "renamed-hello";
			});
			const active = await legacyManager.installPlugin("hello-plugin", "test-marketplace", { force: true });

			// A pre-field local link has no marketplace registration and uses an ordinary absolute target.
			const legacyLink = path.join(plugins, "node_modules", "hello-plugin");
			await fsp.symlink(retained.installPath, legacyLink, "dir");
			const features = ["legacy"];
			const settings = { theme: "local" };
			put(path.join(plugins, "omp-plugins.lock.json"), {
				plugins: {
					"hello-plugin": { version: retained.version, enabled: true, enabledFeatures: features },
					"renamed-hello": { version: active.version, enabled: true, enabledFeatures: null },
				},
				settings: { "hello-plugin": settings },
			});

			const before = await getEnabledPlugins(root, { home });
			expect(before.map(plugin => plugin.name).sort()).toEqual(["hello-plugin", "renamed-hello"]);
			expect(before.find(plugin => plugin.name === "hello-plugin")?.enabledFeatures).toEqual(features);
			expect(await fsp.readlink(legacyLink)).toBe(retained.installPath);

			await legacyManager.uninstallPlugin(HELLO);
			const freshCwd = path.join(root, "after-legacy-uninstall");
			await fsp.mkdir(freshCwd);
			const after = await getEnabledPlugins(freshCwd, { home });
			expect(after.map(plugin => plugin.name)).toEqual(["hello-plugin"]);
			expect(after[0]?.enabledFeatures).toEqual(features);
			expect(await fsp.realpath(legacyLink)).toBe(await fsp.realpath(retained.installPath));
			expect((await lock(plugins)).settings["hello-plugin"]).toEqual(settings);
		},
	);

	// ── Updates ───────────────────────────────────────────────────────────

	it.each<[string, (() => Promise<void>) | undefined, (() => Promise<void>) | undefined, typeof UPDATE]>([
		[
			"reports a plugin.json bump when the catalog entry has no version",
			() => setCatalogEntry("version", undefined),
			() => setPluginJsonVersion("2.0.0"),
			UPDATE,
		],
		[
			"falls back to the catalog entry version when plugin.json has none",
			() => setPluginJsonVersion(undefined),
			() => setCatalogEntry("version", "2.0.0"),
			UPDATE,
		],
		[
			"lets plugin.json override a newer catalog entry version",
			() => setCatalogEntry("version", "9.9.9"),
			undefined,
			[],
		],
		[
			"skips plugins whose catalog side declares no version",
			undefined,
			async () => {
				await setCatalogEntry("version", undefined);
				await setPluginJsonVersion(undefined);
				await setVersion(helloFile("package.json"), undefined);
			},
			[],
		],
		["skips a missing catalog", undefined, async () => fs.unlinkSync(await catalogPath()), []],
	])("checkForUpdates %s", async (_name, beforeInstall, afterInstall, expected) => {
		await addHello();
		await beforeInstall?.();
		expect((await installHello()).version).toBe("1.0.0");
		await afterInstall?.();
		expect(await manager.checkForUpdates()).toEqual(expected);
	});

	it("upgradePlugin keeps the scope and names the new version in the registry before removing old files", async () => {
		const [first] = await installHelloIn("project");
		await setPluginJsonVersion("2.0.0");
		// A running session that reads the registry while the old directory goes must still find the plugin.
		const registeredAtRemoval: string[][] = [];
		const rm = fsp.rm;
		spyOn(fsp, "rm").mockImplementation(async (target, options) => {
			if (target === first.installPath) {
				registeredAtRemoval.push(((await registered("project")) ?? []).map(entry => entry.version));
			}
			return rm(target, options);
		});

		const entry = await manager.upgradePlugin(HELLO);
		expect([entry.scope, entry.version]).toEqual(["project", "2.0.0"]);
		expect(registeredAtRemoval).toEqual([["2.0.0"]]);
		expect(fs.existsSync(first.installPath)).toBe(false);
		expect((await manager.listInstalledPlugins()).map(plugin => plugin.entries[0].version)).toEqual(["2.0.0"]);
	});

	it("user-scope upgrade outside the project keeps the old cache dir a project install links to", async () => {
		const [, projectEntry] = await installHelloIn("user", "project");
		await setPluginJsonVersion("2.0.0");

		const upgraded = await createManager(root).upgradePlugin(HELLO, "user");
		expect(upgraded.installPath).not.toBe(projectEntry.installPath);
		expect(fs.existsSync(projectEntry.installPath)).toBe(true);
	});

	it("upgradeAllPlugins upgrades only outdated plugins", async () => {
		await installHelloIn("user");
		// A registered plugin with no catalog entry is skipped by the update check.
		const now = new Date().toISOString();
		await editJson(path.join(root, "installed_plugins.json"), registry => {
			(registry.plugins as Json)["phantom-plugin@test-marketplace"] = [
				{ scope: "user", installPath: "/nonexistent", version: "1.0.0", installedAt: now, lastUpdated: now },
			];
		});
		await setPluginJsonVersion("2.0.0");

		expect(await manager.upgradeAllPlugins()).toEqual(UPDATE);
	});

	it("upgradePluginAcrossScopes upgrades every scope", async () => {
		await installHelloIn("user", "project");
		await setPluginJsonVersion("2.0.0");

		const entries = await manager.upgradePluginAcrossScopes(HELLO);
		expect(entries.map(entry => [entry.scope, entry.version]).sort()).toEqual([
			["project", "2.0.0"],
			["user", "2.0.0"],
		]);
		for (const entry of entries) {
			expect(await registered(entry.scope)).toEqual([entry]);
		}
	});

	it.each<[string, string, string]>([
		["shared same-version copy", "1.0.0", "1.0.0"],
		["distinct older versions", "2.0.0", "3.0.0"],
	])("publishes one cache copy across both scopes from %s", async (_setup, projectVersion, upgradeVersion) => {
		const marker = "scope-marker.txt";
		put(helloFile(marker), "original user bytes");
		await installHelloIn("user");
		const distinctOlder = projectVersion !== "1.0.0";
		if (distinctOlder) {
			await setPluginJsonVersion(projectVersion);
			await setVersion(helloFile("package.json"), projectVersion);
			put(helloFile(marker), "original project bytes");
		}
		await installHello({ scope: "project" });
		await manager.setPluginEnabled(HELLO, false, "user");

		const user = (await registered("user"))?.[0];
		const project = (await registered("project"))?.[0];
		if (!user || !project) throw new Error("Expected separate scope registrations before upgrading");
		expect([user.version, project.version]).toEqual(["1.0.0", projectVersion]);
		expect(user.installPath === project.installPath).toBe(!distinctOlder);
		const priorCopies = [
			{ entry: user, text: "original user bytes" },
			{ entry: project, text: distinctOlder ? "original project bytes" : "original user bytes" },
		];
		for (const { entry, text } of priorCopies) {
			expect(await Bun.file(path.join(entry.installPath, marker)).text()).toBe(text);
		}

		if (distinctOlder) {
			// Other projects still select each older version. A cross-version upgrade
			// may normally retire the old copies if there is no such reference.
			const indexPath = getProjectRegistriesIndexPath(path.join(root, "installed_plugins.json"));
			const indexed = await readProjectRegistriesIndex(indexPath);
			for (const { entry } of priorCopies) {
				const registryPath = path.join(root, `observer-${entry.scope}`, "installed_plugins.json");
				await writeInstalledPluginsRegistry(registryPath, {
					version: 2,
					plugins: { [HELLO]: [{ ...entry, scope: "project", enabled: true }] },
				});
				indexed.push(registryPath);
			}
			await writeProjectRegistriesIndex(indexPath, indexed);
		}

		const settings = [
			{ scope: "user", dir: root, enabled: false, features: ["user-feature"], values: { source: "user" } },
			{
				scope: "project",
				dir: path.join(root, "project"),
				enabled: true,
				features: ["project-feature"],
				values: { source: "project" },
			},
		] as const;
		for (const { dir, features, values } of settings) {
			await editJson(path.join(dir, "omp-plugins.lock.json"), config => {
				(config.plugins as Record<string, Json>)["hello-plugin"].enabledFeatures = features;
				(config.settings as Json)["hello-plugin"] = values;
			});
		}

		const cache = path.join(root, "cache", "plugins");
		const before = new Set(await fsp.readdir(cache));
		await setPluginJsonVersion(upgradeVersion);
		await setVersion(helloFile("package.json"), upgradeVersion);
		put(helloFile(marker), "shared replacement bytes");
		const upgraded = await manager.upgradePluginAcrossScopes(HELLO);
		expect(upgraded.map(entry => [entry.scope, entry.version]).sort()).toEqual([
			["project", upgradeVersion],
			["user", upgradeVersion],
		]);
		const [selected] = upgraded;
		expect(upgraded.map(entry => entry.installPath)).toEqual([selected.installPath, selected.installPath]);
		for (const { scope, dir, enabled, features, values } of settings) {
			const entry = upgraded.find(entry => entry.scope === scope);
			if (!entry) throw new Error(`Missing upgrade result for ${scope}`);
			expect(await registered(scope)).toEqual([entry]);
			expect(entry.enabled !== false).toBe(enabled);
			expect(await fsp.realpath(path.join(dir, "node_modules", "hello-plugin"))).toBe(
				await fsp.realpath(selected.installPath),
			);
			const runtime = await lock(dir);
			expect(runtime.plugins["hello-plugin"]).toEqual({
				version: upgradeVersion,
				enabled,
				enabledFeatures: features,
				marketplaceId: HELLO,
			});
			expect(runtime.settings["hello-plugin"]).toEqual(values);
		}
		for (const { entry, text } of priorCopies) {
			expect(await Bun.file(path.join(entry.installPath, marker)).text()).toBe(text);
		}
		expect(await Bun.file(path.join(selected.installPath, marker)).text()).toBe("shared replacement bytes");
		expect(await Bun.file(path.join(selected.installPath, "package.json")).json()).toMatchObject({
			name: "hello-plugin",
			version: upgradeVersion,
		});
		const published = await fsp.readdir(cache, { withFileTypes: true });
		expect(
			published.filter(entry => entry.isDirectory() && !before.has(entry.name)).map(entry => entry.name),
		).toEqual([path.basename(selected.installPath)]);
	});

	it("installing a new scope at a shared version preserves the existing scope configuration", async () => {
		const [original] = await installHelloIn("user");
		await manager.setPluginEnabled(HELLO, false, "user");
		const userSettings = { theme: "existing user" };
		await editJson(path.join(root, "omp-plugins.lock.json"), config => {
			(config.plugins as Record<string, Json>)["hello-plugin"].enabledFeatures = ["user-feature"];
			(config.settings as Json)["hello-plugin"] = userSettings;
		});
		expect(await registered("user")).toEqual([{ ...original, enabled: false }]);
		expect(await registered("project")).toBeUndefined();

		const project = await installHello({ scope: "project" });
		expect(await registered("user")).toEqual([{ ...original, enabled: false, installPath: project.installPath }]);
		expect(await registered("project")).toEqual([project]);
		expect(await fsp.realpath(path.join(root, "node_modules", "hello-plugin"))).toBe(
			await fsp.realpath(project.installPath),
		);
		expect((await lock()).plugins["hello-plugin"]).toMatchObject({
			enabled: false,
			enabledFeatures: ["user-feature"],
		});
		expect((await lock()).settings["hello-plugin"]).toEqual(userSettings);
		expect((await lock(path.join(root, "project"))).plugins["hello-plugin"]).toMatchObject({
			enabled: true,
			enabledFeatures: null,
		});
		expect(await Bun.file(path.join(original.installPath, "package.json")).exists()).toBe(true);
	});

	it("refreshStaleMarketplaces reaps abandoned clones and re-fetches only marketplaces older than 24 hours", async () => {
		await addHello();
		// Drift the cached catalog away from its source (1.0.0).
		await setCatalogEntry("version", "2.0.0");
		const cachedVersion = async () => (await Bun.file(await catalogPath()).json()).plugins[0].version;
		const cacheDir = path.join(root, "cache", "marketplaces");
		const abandoned = path.join(cacheDir, `.tmp-clone-${Date.now() - 31 * 60 * 1000}`);
		const active = path.join(cacheDir, `.tmp-clone-${Date.now()}-inflight`);
		for (const dir of [abandoned, active]) put(path.join(dir, "catalog"), "in flight");

		await manager.refreshStaleMarketplaces();
		expect(fs.existsSync(abandoned)).toBe(false);
		expect(fs.readFileSync(path.join(active, "catalog"), "utf8")).toBe("in flight");
		expect(await cachedVersion()).toBe("2.0.0");

		const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
		await editJson(path.join(root, "marketplaces.json"), registry => {
			(registry.marketplaces as Json[])[0].updatedAt = stale;
		});
		await manager.refreshStaleMarketplaces();
		expect(await cachedVersion()).toBe("1.0.0");
	});
});
