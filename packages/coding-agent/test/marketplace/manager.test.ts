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
	type InstalledPluginEntry,
	MarketplaceManager,
	readInstalledPluginsRegistry,
	readMarketplacesRegistry,
	writeMarketplacesRegistry,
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
	/** Both scopes' registries, runtime locks and links, and the plugin cache: what a refusal must leave alone. */
	function marketplaceState() {
		const readIfPresent = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined);
		const scopeState = (dir: string) => {
			const modules = path.join(dir, "node_modules");
			return {
				registry: readIfPresent(path.join(dir, "installed_plugins.json")),
				lock: readIfPresent(path.join(dir, "omp-plugins.lock.json")),
				links: fs.existsSync(modules)
					? fs.readdirSync(modules).map(name => [name, fs.readlinkSync(path.join(modules, name))])
					: [],
			};
		};
		const cacheDir = path.join(root, "cache", "plugins");
		return {
			user: scopeState(root),
			project: scopeState(path.join(root, "project")),
			cache: fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).sort() : [],
		};
	}
	/** The message `run` rejects with, or "ok". */
	const outcome = (run: () => Promise<unknown>): Promise<string> =>
		run().then(
			() => "ok",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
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
		expect(updated.plugins).toEqual({ widget: { version: "1.0.0", enabledFeatures: ["alpha"], enabled: false } });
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
		});
		// User-scope runtime tree stays untouched.
		expect(fs.existsSync(path.join(userPlugins, "node_modules", "hello-plugin"))).toBe(false);
		expect(fs.existsSync(path.join(userPlugins, "omp-plugins.lock.json"))).toBe(false);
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
			expect.objectContaining({
				name: "marketplace:cache:test-marketplace___hello-plugin___1.0.0",
				status: "error",
				fixed: false,
			}),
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

	it.skipIf(process.platform === "win32")("doctor reports an occupied link created during its repair", async () => {
		await installHelloIn("user");
		const modules = path.join(root, "node_modules");
		const alias = path.join(modules, "hello-plugin");
		const concurrent = path.join(root, "concurrent");
		put(path.join(concurrent, "package.json"), { name: "hello-plugin", version: "9.9.9" });
		fs.unlinkSync(alias);
		const mkdir = fs.promises.mkdir;
		const mkdirWithConcurrentLink: typeof mkdir = async (dir, options) => {
			await mkdir(dir, options);
			if (dir === modules && !fs.existsSync(alias)) await fsp.symlink(concurrent, alias, "dir");
			return undefined;
		};
		const race = spyOn(fs.promises, "mkdir").mockImplementation(mkdirWithConcurrentLink);
		try {
			const checks = await pluginManagerAt(root).doctor({ fix: true });
			expect((await Bun.file(path.join(alias, "package.json")).json()).version).toBe("9.9.9");
			expect(checks).toContainEqual(
				expect.objectContaining({
					name: "marketplace:hello-plugin:link",
					message: expect.stringContaining("EEXIST"),
					fixed: false,
				}),
			);
		} finally {
			race.mockRestore();
		}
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

	it("reinstall requires force, and force replaces the copy and keeps the enabled state", async () => {
		const [first] = await installHelloIn("user");
		const firstGeneration = fs.realpathSync(first.installPath);
		const beforeRefusal = marketplaceState();
		await expect(installHello()).rejects.toThrow();
		expect(marketplaceState()).toEqual(beforeRefusal);
		await manager.setPluginEnabled(HELLO, false);

		const second = await installHello({ force: true });
		expect(second.installPath).toBe(first.installPath);
		expect(fs.realpathSync(second.installPath)).not.toBe(firstGeneration);
		expect(fs.existsSync(firstGeneration)).toBe(true);
		expect((await registered("user"))?.[0]?.installPath).toBe(second.installPath);
		expect(realLink("hello-plugin")).toBe(fs.realpathSync(second.installPath));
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

	/** Install a second plugin that holds the runtime name hello-plugin's source now declares. */
	async function takeRuntimeName(): Promise<void> {
		await manager.addMarketplace(
			namedMarketplace(path.join(root, "other"), "other-market", "other", "taken-runtime"),
		);
		await manager.installPlugin("other", "other-market");
		await editJson(helloFile("package.json"), json => setField(json, "name", "taken-runtime"));
	}
	function linkCheckout(): void {
		const checkout = path.join(root, "checkout");
		put(path.join(checkout, "package.json"), { name: "hello-plugin", version: "9.9.9" });
		const link = path.join(root, "node_modules", "hello-plugin");
		fs.unlinkSync(link);
		fs.symlinkSync(checkout, link, "dir");
	}

	// Each row is the state after hello-plugin 1.0.0 is installed in user scope and its source moves to
	// `version`; the last field is whether the real command succeeds there.
	describe.each<[string, string, (() => Promise<void> | void) | undefined, boolean]>([
		["nothing in the way", "2.0.0", undefined, true],
		["a manifest version unsafe as a cache path", "2.0.0/1", undefined, false],
		["a runtime name another installed plugin holds", "2.0.0", takeRuntimeName, false],
		["an unsafe manifest version and a runtime name another plugin holds", "2.0.0/1", takeRuntimeName, false],
		["a local checkout linked at the runtime path", "2.0.0", linkCheckout, true],
	])("with %s, a dry run reports what the command does", (_state, version, arrange, succeeds) => {
		async function arrangeState(): Promise<void> {
			await installHelloIn("user");
			await setPluginJsonVersion(version);
			await arrange?.();
		}

		it("for a forced reinstall", async () => {
			await arrangeState();
			const preview = await outcome(() =>
				manager.validateInstallPlugin("hello-plugin", "test-marketplace", { force: true }),
			);
			const real = await outcome(() => installHello({ force: true }));
			expect({ preview, succeeds: real === "ok" }).toEqual({ preview: real, succeeds });
		});

		it("for an upgrade", async () => {
			await arrangeState();
			const preview = await outcome(() => manager.previewUpgradePlugin(HELLO, "user"));
			const real = await outcome(() => manager.upgradePlugin(HELLO, "user"));
			expect({ preview, succeeds: real === "ok" }).toEqual({ preview: real, succeeds });
		});

		it("for an upgrade of every plugin", async () => {
			await arrangeState();
			const preview = await manager.previewUpgradeAllPlugins();
			const real = await manager.upgradeAllPlugins();
			const upgraded = real.some(row => row.pluginId === HELLO);
			expect({ preview, upgraded }).toEqual({ preview: real, upgraded: succeeds });
		});
	});

	// ── Scopes ────────────────────────────────────────────────────────────

	it("a plugin in both scopes needs an explicit scope; user-scope uninstall keeps the shared cache", async () => {
		await installHelloIn("user", "project");
		// Each mutating op refuses the ambiguous target before touching any state.
		const beforeRefusals = marketplaceState();
		for (const run of [
			() => manager.uninstallPlugin(HELLO),
			() => manager.uninstallPlugin(HELLO, undefined, { dryRun: true }),
			() => manager.setPluginEnabled(HELLO, false),
			() => manager.upgradePlugin(HELLO),
		]) {
			await expect(run()).rejects.toThrow();
			expect(marketplaceState()).toEqual(beforeRefusals);
		}
		await manager.uninstallPlugin(HELLO, "user", { dryRun: true });

		// Each scope's install lands only in its own registry.
		expect(await registered("user")).toHaveLength(1);
		expect(await registered("project")).toHaveLength(1);
		const installed = await manager.listInstalledPlugins();
		expect(installed.find(plugin => plugin.scope === "user")?.shadowedBy).toBe("project");

		await manager.uninstallPlugin(HELLO, "user");
		expect(await registered("user")).toBeUndefined();
		const project = (await registered("project"))?.[0];
		if (!project) throw new Error("Project install disappeared after user uninstall");
		expect(project.scope).toBe("project");
		expect(fs.existsSync(project.installPath)).toBe(true);
		expect(fs.realpathSync(path.join(root, "project", "node_modules", "hello-plugin"))).toBe(
			fs.realpathSync(project.installPath),
		);
		// Uninstalling the user scope again refuses, as its dry run reports, and changes nothing.
		const beforeRepeat = marketplaceState();
		const dryRun = await outcome(() => manager.uninstallPlugin(HELLO, "user", { dryRun: true }));
		const repeat = await outcome(() => manager.uninstallPlugin(HELLO, "user"));
		expect({ dryRun, refused: repeat !== "ok", state: marketplaceState() }).toEqual({
			dryRun: repeat,
			refused: true,
			state: beforeRepeat,
		});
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
		const unlink = fsp.unlink;
		spyOn(fsp, "unlink").mockImplementation(async target => {
			if (target === first.installPath) {
				registeredAtRemoval.push(((await registered("project")) ?? []).map(entry => entry.version));
			}
			return unlink(target);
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
