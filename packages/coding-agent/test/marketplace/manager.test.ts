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

	it("sweeps abandoned versions on upgrade but preserves other projects and in-progress copies", async () => {
		const [active] = await installHelloIn("user");
		const cache = path.dirname(active.installPath);
		const orphan = getCachedPluginPath(cache, "test-marketplace", "hello-plugin", "0.8.0");
		const shared = getCachedPluginPath(cache, "test-marketplace", "hello-plugin", "0.9.0");
		const staging = path.join(cache, `.staging-${crypto.randomUUID()}`);
		const other = getCachedPluginPath(cache, "another", "widget", "1.0.0");
		for (const dir of [orphan, shared, staging, other]) put(path.join(dir, "marker"), "keep");
		const sibling = path.join(root, "sibling", "installed_plugins.json");
		await editJson(path.join(root, "project_registries.json"), index => {
			index.registries = [sibling];
		});
		put(sibling, { version: 2, plugins: { [HELLO]: [{ ...active, scope: "project", installPath: shared }] } });
		await manager.upgradePlugin(HELLO);
		expect(fs.existsSync(orphan)).toBe(false);
		expect(fs.existsSync(other)).toBe(true);
		expect(await manager.cleanPluginCache()).toEqual({ removed: 1 });
		expect(fs.existsSync(other)).toBe(false);
		for (const dir of [shared, staging, active.installPath]) expect(fs.existsSync(dir)).toBe(true);
	});

	it.each(["missing", "legacy"] as const)(
		"preserves untracked project versions with a %s index, but still reclaims newly installed versions",
		async indexState => {
			const [legacy] = await installHelloIn("project");
			const indexPath = path.join(root, "project_registries.json");
			const sibling = path.join(root, "sibling", "installed_plugins.json");
			if (indexState === "missing") {
				fs.unlinkSync(indexPath);
			} else {
				put(sibling, { version: 2, plugins: {} });
				put(indexPath, { version: 1, registries: [sibling] });
			}

			const outside = createManager(root);
			expect(await outside.cleanPluginCache()).toEqual({ removed: 0, retainedLegacy: 1 });
			expect(fs.existsSync(legacy.installPath)).toBe(true);

			await setPluginJsonVersion("2.0.0");
			const newInstall = await outside.installPlugin("hello-plugin", "test-marketplace");
			await setPluginJsonVersion("3.0.0");
			const upgraded = await outside.upgradePlugin(HELLO);
			expect(fs.existsSync(newInstall.installPath)).toBe(false);
			expect(fs.existsSync(upgraded.installPath)).toBe(true);
			await outside.uninstallPlugin(HELLO);
			expect(fs.existsSync(upgraded.installPath)).toBe(false);
			expect(fs.existsSync(legacy.installPath)).toBe(true);

			if (indexState === "legacy") {
				fs.unlinkSync(sibling);
				expect((await outside.cleanPluginCache()).removed).toBe(0);
				expect(fs.existsSync(legacy.installPath)).toBe(true);
			}
		},
	);

	it.each(["new", "previously tracked"] as const)(
		"waits for a %s offline project after a legacy CLI rewrites the list but not its reservations",
		async state => {
			const [active] = await installHelloIn(state === "new" ? "user" : "project");
			const project = path.join(root, "project");
			const file = path.join(project, "installed_plugins.json");
			const list = path.join(root, "project_registries.json");
			const cache = path.dirname(active.installPath);
			const legacy = getCachedPluginPath(cache, "test-marketplace", "hello-plugin", "2.0.0");
			const orphan = getCachedPluginPath(cache, "test-marketplace", "hello-plugin", "0.5.0");
			put(path.join(legacy, "marker"), "installed by older CLI");
			put(path.join(orphan, "marker"), "unused");
			put(file, {
				version: 2,
				plugins: { [HELLO]: [{ ...active, scope: "project", version: "2.0.0", installPath: legacy }] },
			});
			// A legacy install only updates the list when its canonical path isn't present. It
			// still needs to read existing paths when deciding whether it can remove a version.
			const { registries }: { registries: string[] } = await Bun.file(list).json();
			if (state === "previously tracked") {
				expect(await fsp.realpath(registries[0])).toBe(await fsp.realpath(file));
			}
			if (!registries.includes(file)) put(list, { version: 1, registries: [...registries, file] });
			const link = path.join(project, "node_modules", "hello-plugin");
			fs.mkdirSync(path.dirname(link), { recursive: true });
			if (state === "previously tracked") fs.unlinkSync(link);
			await fsp.symlink(legacy, link, "junction");
			const offline = path.join(root, "offline");
			fs.renameSync(project, offline);

			const outside = createManager(root);
			await expect(outside.cleanPluginCache()).rejects.toThrow(/legacy plugin installs/);
			// The failed migration must not publish the tracking marker and allow the next sweep.
			await expect(outside.cleanPluginCache()).rejects.toThrow(/legacy plugin installs/);
			expect(fs.existsSync(orphan)).toBe(true);
			fs.renameSync(offline, project);
			expect(await Bun.file(path.join(link, "marker")).text()).toBe("installed by older CLI");
			await outside.cleanPluginCache();
			expect(fs.existsSync(orphan)).toBe(false);
			expect(fs.realpathSync(link)).toBe(fs.realpathSync(legacy));
			await manager.uninstallPlugin(HELLO, "project");
			expect(fs.existsSync(legacy)).toBe(false);
		},
	);

	it.each(["lost", "restored legacy"] as const)(
		"collects released tracked versions without reclassifying them as legacy when the list is %s",
		async state => {
			const [original] = await installHelloIn("project");
			const list = path.join(root, "project_registries.json");
			if (state === "restored legacy") {
				put(list, { version: 1, registries: [path.join(root, "project", "installed_plugins.json")] });
				fs.unlinkSync(path.join(root, "plugin_cache_owners.json"));
			}
			fs.renameSync(list, `${list}.bak`);
			await setPluginJsonVersion("2.0.0");
			const other = createManager(root, path.join(root, "second", "installed_plugins.json"));
			const fresh = await other.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
			const orphan = getCachedPluginPath(
				path.dirname(fresh.installPath),
				"test-marketplace",
				"hello-plugin",
				"0.9.0",
			);
			put(path.join(orphan, "marker"), "unreferenced");
			if (state === "restored legacy") fs.renameSync(`${list}.bak`, list);
			const outside = createManager(root);
			await outside.cleanPluginCache();
			expect(fs.existsSync(orphan)).toBe(false);
			expect(fs.existsSync(original.installPath)).toBe(true);
			expect(fs.existsSync(fresh.installPath)).toBe(true);
			await other.uninstallPlugin(HELLO, "project");
			await manager.uninstallPlugin(HELLO, "project");
			await outside.cleanPluginCache();
			expect(fs.existsSync(fresh.installPath)).toBe(false);
			expect(fs.existsSync(original.installPath)).toBe(state === "restored legacy");
		},
	);

	it("keeps an offline project's last installed versions while other installs and doctor still collect orphans", async () => {
		const [first] = await installHelloIn("project");
		await setPluginJsonVersion("2.0.0");
		const held = await manager.upgradePlugin(HELLO, "project");
		await manager.setPluginEnabled(HELLO, false, "project");
		const project = path.join(root, "project");
		const offline = path.join(root, "offline");
		const outside = createManager(root);
		const unrelated = getCachedPluginPath(path.dirname(held.installPath), "another", "widget", "0.5.0");
		put(path.join(unrelated, "marker"), "unreferenced");
		fs.renameSync(project, offline);

		await setPluginJsonVersion("3.0.0");
		const user = await outside.installPlugin("hello-plugin", "test-marketplace");
		// The prior project version is no longer reserved, even if a copy reappears.
		put(path.join(first.installPath, "marker"), "unreferenced");
		await outside.uninstallPlugin(HELLO);
		expect(fs.existsSync(user.installPath)).toBe(false);
		expect(fs.existsSync(first.installPath)).toBe(false);
		expect(fs.existsSync(unrelated)).toBe(true);
		expect(await outside.cleanPluginCache()).toEqual({
			removed: 1,
			unavailableProjects: [path.join(project, "installed_plugins.json")],
		});
		expect(fs.existsSync(unrelated)).toBe(false);
		expect(fs.existsSync(held.installPath)).toBe(true);

		fs.renameSync(offline, project);
		await manager.uninstallPlugin(HELLO, "project");
		expect(fs.existsSync(held.installPath)).toBe(false);
	});

	it("only forgets an explicitly named deleted project, keeping other owners of shared versions", async () => {
		const [shared] = await installHelloIn("project");
		const deleted = path.join(root, "project", "installed_plugins.json");
		const sibling = path.join(root, "sibling", "installed_plugins.json");
		const other = createManager(root, sibling);
		await other.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
		await other.addMarketplace(namedMarketplace(path.join(root, "extra"), "extras", "widget"));
		const unique = await manager.installPlugin("widget", "extras", { scope: "project" });
		const outside = createManager(root);
		await expect(outside.cleanPluginCache({ forgetMissing: deleted })).rejects.toThrow(/still exists/);
		await expect(outside.cleanPluginCache({ forgetMissing: path.join(root, "unknown") })).rejects.toThrow(
			/not a tracked/i,
		);
		fs.renameSync(path.dirname(sibling), path.join(root, "offline"));
		removeSyncWithRetries(path.dirname(deleted));
		expect((await outside.cleanPluginCache()).unavailableProjects).toContain(deleted);
		expect(fs.existsSync(unique.installPath)).toBe(true);

		const user = path.join(root, "installed_plugins.json");
		fs.renameSync(user, `${user}.bak`);
		await expect(outside.cleanPluginCache({ forgetMissing: deleted })).rejects.toThrow(/Restore/);
		fs.renameSync(`${user}.bak`, user);
		expect(await outside.cleanPluginCache({ forgetMissing: deleted })).toEqual({
			removed: 1,
			unavailableProjects: [sibling],
		});
		expect(fs.existsSync(unique.installPath)).toBe(false);
		expect(fs.existsSync(shared.installPath)).toBe(true);
		await expect(outside.cleanPluginCache({ forgetMissing: deleted })).rejects.toThrow(/not a tracked/i);
		fs.renameSync(path.join(root, "offline"), path.dirname(sibling));
		await other.uninstallPlugin(HELLO, "project");
		expect(fs.existsSync(shared.installPath)).toBe(false);
	});

	it("does not mistake another project at a moved project's old path for the original owner", async () => {
		const [alpha] = await installHelloIn("project");
		const first = path.join(root, "project");
		const second = path.join(root, "second");
		const away = path.join(root, "away");
		const sibling = createManager(root, path.join(second, "installed_plugins.json"));
		await sibling.addMarketplace(namedMarketplace(path.join(root, "beta-market"), "beta-market", "beta"));
		const beta = await sibling.installPlugin("beta", "beta-market", { scope: "project" });
		fs.renameSync(first, away);
		fs.renameSync(second, first);

		const outside = createManager(root);
		await outside.cleanPluginCache();
		expect(fs.realpathSync(path.join(away, "node_modules", "hello-plugin"))).toBe(fs.realpathSync(alpha.installPath));
		expect(fs.realpathSync(path.join(first, "node_modules", "beta"))).toBe(fs.realpathSync(beta.installPath));
		await createManager(root, path.join(away, "installed_plugins.json")).uninstallPlugin(HELLO, "project");
		expect(fs.existsSync(alpha.installPath)).toBe(false);
		expect(fs.existsSync(beta.installPath)).toBe(true);
		fs.renameSync(first, second);
		await sibling.uninstallPlugin("beta@beta-market", "project");
		expect(fs.existsSync(beta.installPath)).toBe(false);
	});

	it("keeps plugin operations available during index damage and protects new project installs after repair", async () => {
		await installHelloIn("project");
		const file = path.join(root, "project_registries.json");
		const original = fs.readFileSync(file, "utf8");
		put(file, "{");
		await manager.setPluginEnabled(HELLO, false, "project");
		expect((await registered("project"))?.[0].enabled).toBe(false);
		await manager.setPluginEnabled(HELLO, true, "project");
		const outside = createManager(root);
		await setPluginJsonVersion("2.0.0");
		const project = await manager.upgradePlugin(HELLO, "project");
		const sibling = createManager(root, path.join(root, "sibling", "installed_plugins.json"));
		await sibling.addMarketplace(namedMarketplace(path.join(root, "other-market"), "other-market", "widget"));
		const added = await sibling.installPlugin("widget", "other-market", { scope: "project" });
		fs.renameSync(path.join(root, "sibling"), path.join(root, "offline"));
		await setPluginJsonVersion("3.0.0");
		const user = await outside.installPlugin("hello-plugin", "test-marketplace");
		await setPluginJsonVersion("4.0.0");
		const updated = await outside.upgradePlugin(HELLO);
		await outside.uninstallPlugin(HELLO);
		expect(fs.readFileSync(file, "utf8")).toBe("{");
		expect(fs.existsSync(user.installPath)).toBe(true);
		expect(fs.existsSync(updated.installPath)).toBe(true);
		await expect(outside.cleanPluginCache()).rejects.toThrow(/Invalid project registries index/);

		put(file, original);
		await outside.cleanPluginCache();
		expect(fs.existsSync(project.installPath)).toBe(true);
		expect(fs.existsSync(added.installPath)).toBe(true);
		expect(fs.existsSync(user.installPath)).toBe(false);
		expect(fs.existsSync(updated.installPath)).toBe(false);
	});

	it.each([
		"doctor",
		"user install --force",
		"user upgrade",
		"user uninstall",
		"doctor with newer project offline",
		"doctor with original project offline",
	] as const)(
		"%s preserves project ownership after a stale index restore without preventing cache collection",
		async consumer => {
			const [, original] = await installHelloIn("user", "project");
			const outside = createManager(root);
			const indexPath = path.join(root, "project_registries.json");
			const backup = path.join(root, "project-registry-backup.json");
			fs.renameSync(indexPath, backup);

			const secondProject = path.join(root, "second");
			const offlineProject = path.join(root, "offline");
			const second = createManager(root, path.join(secondProject, "installed_plugins.json"));
			await setPluginJsonVersion("2.0.0");
			const fresh = await second.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
			const orphan = getCachedPluginPath(
				path.dirname(fresh.installPath),
				"test-marketplace",
				"hello-plugin",
				"0.5.0",
			);
			put(path.join(orphan, "marker"), "unreferenced");
			const offline =
				consumer === "doctor with newer project offline"
					? secondProject
					: consumer === "doctor with original project offline"
						? path.join(root, "project")
						: undefined;
			if (offline) fs.renameSync(offline, offlineProject);
			fs.renameSync(backup, indexPath);

			switch (consumer) {
				case "doctor":
				case "doctor with newer project offline":
				case "doctor with original project offline":
					await outside.cleanPluginCache();
					break;
				case "user install --force":
					await setPluginJsonVersion("3.0.0");
					expect((await outside.installPlugin("hello-plugin", "test-marketplace", { force: true })).version).toBe(
						"3.0.0",
					);
					break;
				case "user upgrade":
					await setPluginJsonVersion("3.0.0");
					expect((await outside.upgradePlugin(HELLO, "user")).version).toBe("3.0.0");
					break;
				case "user uninstall":
					await outside.uninstallPlugin(HELLO, "user");
					break;
			}

			expect(fs.existsSync(orphan)).toBe(false);
			if (offline) fs.renameSync(offlineProject, offline);
			for (const [dir, entry, version] of [
				[path.join(root, "project"), original, "1.0.0"],
				[secondProject, fresh, "2.0.0"],
			] as const) {
				const link = path.join(dir, "node_modules", "hello-plugin");
				expect(fs.realpathSync(link)).toBe(fs.realpathSync(entry.installPath));
				expect((await Bun.file(path.join(link, ".claude-plugin", "plugin.json")).json()).version).toBe(version);
			}

			await second.uninstallPlugin(HELLO, "project");
			await outside.cleanPluginCache();
			expect(fs.existsSync(fresh.installPath)).toBe(false);
			expect(fs.existsSync(original.installPath)).toBe(true);
			if (consumer === "user uninstall") {
				await manager.uninstallPlugin(HELLO, "project");
				await outside.cleanPluginCache();
				expect(fs.existsSync(original.installPath)).toBe(false);
			}
		},
	);

	it("retains the cache target when the project's own path alias goes offline with it", async () => {
		const [held] = await installHelloIn("project");
		const project = path.join(root, "project");
		const alias = path.join(project, "link");
		await fsp.symlink(held.installPath, alias, "junction");
		put(path.join(project, "installed_plugins.json"), {
			version: 2,
			plugins: { [HELLO]: [{ ...held, installPath: alias }] },
		});
		const outside = createManager(root);
		await outside.cleanPluginCache();
		fs.renameSync(project, path.join(root, "offline"));
		const orphan = getCachedPluginPath(path.dirname(held.installPath), "test-marketplace", "hello-plugin", "0.9.0");
		put(path.join(orphan, "marker"), "unreferenced");
		await outside.cleanPluginCache();
		expect(fs.existsSync(held.installPath)).toBe(true);
		expect(fs.existsSync(orphan)).toBe(false);
	});

	it("defers cleanup until a missing or damaged sibling registry can be read", async () => {
		const [active] = await installHelloIn("user");
		const sibling = path.join(root, "sibling", "installed_plugins.json");
		await editJson(path.join(root, "project_registries.json"), index => {
			index.registries = [sibling];
		});
		await manager.uninstallPlugin(HELLO);
		await expect(manager.cleanPluginCache()).rejects.toThrow(/ENOENT/);
		expect(fs.existsSync(active.installPath)).toBe(true);

		for (const content of ["{", { version: 2, plugins: { [HELLO]: [{ installPath: "relative" }] } }]) {
			put(sibling, content);
			await expect(manager.cleanPluginCache()).rejects.toThrow(/Invalid .* registry|Invalid plugin install paths/);
			expect(fs.existsSync(active.installPath)).toBe(true);
		}

		put(sibling, { version: 2, plugins: {} });
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			fs.chmodSync(sibling, 0);
			try {
				await expect(manager.cleanPluginCache()).rejects.toThrow(/EACCES/);
				expect(fs.existsSync(active.installPath)).toBe(true);
			} finally {
				fs.chmodSync(sibling, 0o600);
			}
		}

		expect(await manager.cleanPluginCache()).toEqual({ removed: 1 });
		expect(fs.existsSync(active.installPath)).toBe(false);
	});

	it("does not sweep on a corrupt or inaccessible index or a missing user registry", async () => {
		const [active] = await installHelloIn("user");
		const indexPath = path.join(root, "project_registries.json");
		const validIndex = fs.readFileSync(indexPath, "utf8");
		const orphan = getCachedPluginPath(path.dirname(active.installPath), "test-marketplace", "hello-plugin", "0.9.0");
		put(path.join(orphan, "marker"), "keep");
		for (const invalid of [
			"{",
			{ version: 2, registries: [] },
			{ version: 2, registries: [0], pinned: [], references: {} },
			{ version: 2, registries: [indexPath], pinned: [], references: { [indexPath]: ["relative"] } },
		]) {
			put(indexPath, invalid);
			await expect(manager.cleanPluginCache()).rejects.toThrow(/Invalid project registries index/);
			expect(fs.existsSync(orphan)).toBe(true);
		}

		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			put(indexPath, validIndex);
			fs.chmodSync(indexPath, 0);
			try {
				await expect(manager.cleanPluginCache()).rejects.toThrow(/EACCES/);
				expect(fs.existsSync(orphan)).toBe(true);
			} finally {
				fs.chmodSync(indexPath, 0o600);
			}
		}

		put(indexPath, validIndex);
		fs.unlinkSync(path.join(root, "installed_plugins.json"));
		await expect(manager.cleanPluginCache()).rejects.toThrow(/installed_plugins\.json.*Restore.*"plugins":\{\}/);
		expect(fs.existsSync(orphan)).toBe(true);
		expect(fs.existsSync(active.installPath)).toBe(true);
	});

	it.each(["legacy", "missing"] as const)(
		"does not recreate a lost user registry while recovering a %s project list",
		async state => {
			const [active] = await installHelloIn("user");
			const list = path.join(root, "project_registries.json");
			if (state === "legacy") put(list, { version: 1, registries: [] });
			else fs.unlinkSync(list);
			const user = path.join(root, "installed_plugins.json");
			fs.renameSync(user, `${user}.bak`);
			const preview = () => manager.validateInstallPlugin("hello-plugin", "test-marketplace", { scope: "project" });
			await expect(preview()).rejects.toThrow(/installed_plugins\.json.*Restore/);
			await expect(manager.cleanPluginCache()).rejects.toThrow(/installed_plugins\.json.*Restore/);
			await expect(installHello({ scope: "project" })).rejects.toThrow(/installed_plugins\.json.*Restore/);
			expect(fs.existsSync(user)).toBe(false);
			expect(realLink("hello-plugin")).toBe(fs.realpathSync(active.installPath));

			fs.renameSync(`${user}.bak`, user);
			expect((await manager.cleanPluginCache()).removed).toBe(0);
			expect(realLink("hello-plugin")).toBe(fs.realpathSync(active.installPath));
			await manager.uninstallPlugin(HELLO, "user");
			expect(fs.existsSync(active.installPath)).toBe(false);
		},
	);

	it("skips cleanup when a restored project list is missing an owner and its reservation cannot be read", async () => {
		await installHelloIn("user");
		const list = path.join(root, "project_registries.json");
		const prior = fs.readFileSync(list, "utf8");
		await setPluginJsonVersion("2.0.0");
		const project = await installHello({ scope: "project" });
		const outside = createManager(root);
		const owners = path.join(root, "plugin_cache_owners.json");
		const saved = fs.readFileSync(owners, "utf8");
		const orphan = getCachedPluginPath(
			path.dirname(project.installPath),
			"test-marketplace",
			"hello-plugin",
			"0.9.0",
		);
		put(path.join(orphan, "marker"), "unreferenced");
		put(list, prior);
		put(owners, {
			version: 1,
			pinned: [],
			references: { [path.join(root, "project", "installed_plugins.json")]: { "1:2:3": ["relative"] } },
		});
		await outside.uninstallPlugin(HELLO);
		await expect(outside.cleanPluginCache()).rejects.toThrow(/Invalid plugin cache ownership/);
		expect(fs.existsSync(orphan)).toBe(true);
		expect(fs.existsSync(project.installPath)).toBe(true);

		put(owners, saved);
		await outside.cleanPluginCache();
		expect(fs.existsSync(orphan)).toBe(false);
		expect(fs.realpathSync(path.join(root, "project", "node_modules", "hello-plugin"))).toBe(
			fs.realpathSync(project.installPath),
		);
	});

	it("retains a project cache referenced by either of two concurrent installs", async () => {
		await addHello();
		const sibling = createManager(root, path.join(root, "sibling", "installed_plugins.json"));
		const outside = createManager(root);
		const [entry] = await Promise.all([
			installHello({ scope: "project" }),
			sibling.installPlugin("hello-plugin", "test-marketplace", { scope: "project" }),
			outside.cleanPluginCache(),
		]);

		await manager.uninstallPlugin(HELLO, "project");
		await outside.cleanPluginCache();
		expect(fs.existsSync(entry.installPath)).toBe(true);
		await sibling.uninstallPlugin(HELLO, "project");
		expect(fs.existsSync(entry.installPath)).toBe(false);
	});

	it("does not lose an enable change or new install when they write the same user registry", async () => {
		await installHelloIn("user");
		await manager.addMarketplace(namedMarketplace(path.join(root, "second"), "second-market", "widget"));
		const outside = createManager(root);
		const [, entry] = await Promise.all([
			manager.setPluginEnabled(HELLO, false),
			outside.installPlugin("widget", "second-market"),
		]);
		const installed = await outside.listInstalledPlugins();
		expect(installed.find(plugin => plugin.id === HELLO)?.entries[0].enabled).toBe(false);
		expect(installed.find(plugin => plugin.id === "widget@second-market")?.entries[0].installPath).toBe(
			entry.installPath,
		);
		expect((await lock()).plugins["hello-plugin"].enabled).toBe(false);
		expect((await lock()).plugins.widget.enabled).toBe(true);
	});

	it("retains a missing registry's disabled install without blocking unrelated cleanup", async () => {
		const [held] = await installHelloIn("project");
		const indexPath = path.join(root, "project_registries.json");
		fs.unlinkSync(indexPath);
		await manager.setPluginEnabled(HELLO, false, "project");
		expect((await registered("project"))?.[0].enabled).toBe(false);

		const registry = path.join(root, "project", "installed_plugins.json");
		fs.renameSync(registry, `${registry}.bak`);
		const outside = createManager(root);
		const orphan = getCachedPluginPath(path.dirname(held.installPath), "test-marketplace", "hello-plugin", "0.8.0");
		put(path.join(orphan, "marker"), "unreferenced");
		await expect(outside.cleanPluginCache({ forgetMissing: registry })).rejects.toThrow(/still exists/);
		expect(await outside.cleanPluginCache()).toEqual({ removed: 1, unavailableProjects: [registry] });
		expect(fs.existsSync(orphan)).toBe(false);
		expect(fs.existsSync(held.installPath)).toBe(true);
		fs.renameSync(`${registry}.bak`, registry);
		expect(await outside.cleanPluginCache()).toEqual({ removed: 0 });
		await manager.uninstallPlugin(HELLO, "project");
		expect(fs.existsSync(held.installPath)).toBe(false);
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

	it("reinstall requires force, and force keeps the install path and enabled state", async () => {
		const [first] = await installHelloIn("user");
		await expect(installHello()).rejects.toThrow(/already installed/);
		await manager.setPluginEnabled(HELLO, false);

		const second = await installHello({ force: true });
		expect(second.installPath).toBe(first.installPath);
		expect(fs.existsSync(second.installPath)).toBe(true);
		expect((await lock()).plugins["hello-plugin"].enabled).toBe(false);
		expect(await installedIds()).toEqual([HELLO]);
	});

	it.each(["damaged other scope", "missing tracked user registry"] as const)(
		"rejects a user install in preview and on disk with a %s",
		async failure => {
			await installHelloIn("project");
			const user = path.join(root, "installed_plugins.json");
			if (failure === "damaged other scope") put(path.join(root, "project", "installed_plugins.json"), "{");
			else fs.unlinkSync(user);
			const error = failure === "damaged other scope" ? /Invalid installed plugins registry/ : /ENOENT/;
			await expect(manager.validateInstallPlugin("hello-plugin", "test-marketplace")).rejects.toThrow(error);
			await expect(installHello()).rejects.toThrow(error);
			expect(fs.existsSync(user)).toBe(failure === "damaged other scope");
			expect(fs.existsSync(path.join(root, "node_modules", "hello-plugin"))).toBe(false);
		},
	);

	it("rejects Git install and upgrade previews while the tracked user registry is missing", async () => {
		await installHelloIn("project");
		await setCatalogEntry("version", "2.0.0");
		// This directory isn't a Git checkout. Previews must work without cloning it.
		await setCatalogEntry("source", {
			source: "git-subdir",
			url: Bun.pathToFileURL(mkt).href,
			path: "plugins/hello-plugin",
		});
		const freshRegistry = path.join(root, "fresh", "installed_plugins.json");
		const fresh = createManager(root, freshRegistry);
		const previewInstall = () =>
			fresh.validateInstallPlugin("hello-plugin", "test-marketplace", { scope: "project" });
		const user = path.join(root, "installed_plugins.json");
		fs.renameSync(user, `${user}.bak`);

		await expect(previewInstall()).rejects.toThrow(/installed_plugins\.json.*Restore.*"plugins":\{\}/);
		await expect(manager.previewUpgradePlugin(HELLO, "project")).rejects.toThrow(/installed_plugins\.json.*Restore/);
		expect(await manager.previewUpgradeAllPlugins()).toEqual([]);
		expect(fs.existsSync(user)).toBe(false);

		fs.renameSync(`${user}.bak`, user);
		await previewInstall();
		expect(fs.existsSync(freshRegistry)).toBe(false);
		expect(await manager.previewUpgradePlugin(HELLO, "project")).toMatchObject([
			{ scope: "project", from: "1.0.0", to: "2.0.0" },
		]);
		expect(await manager.previewUpgradeAllPlugins()).toEqual([
			{ pluginId: HELLO, scope: "project", from: "1.0.0", to: "2.0.0" },
		]);
	});

	it("uses surviving ownership records for project install previews while the project list is missing", async () => {
		const [installed] = await installHelloIn("project");
		const list = path.join(root, "project_registries.json");
		const project = path.join(root, "project", "installed_plugins.json");
		const owners = path.join(root, "plugin_cache_owners.json");
		const saved = fs.readFileSync(owners, "utf8");
		fs.renameSync(list, `${list}.bak`);
		put(owners, "{");
		const options = { scope: "project", force: true } as const;
		await expect(manager.validateInstallPlugin("hello-plugin", "test-marketplace", options)).rejects.toThrow(
			/Invalid plugin cache ownership/,
		);
		expect(fs.existsSync(list)).toBe(false);
		await expect(installHello(options)).rejects.toThrow(/Invalid plugin cache ownership/);

		put(owners, saved);
		fs.renameSync(project, `${project}.bak`);
		await manager.addMarketplace(namedMarketplace(path.join(root, "second"), "second-market", "widget"));
		await expect(manager.validateInstallPlugin("widget", "second-market", { scope: "project" })).rejects.toThrow(
			/ENOENT/,
		);
		expect(fs.existsSync(list)).toBe(false);
		await expect(manager.installPlugin("widget", "second-market", { scope: "project" })).rejects.toThrow(/ENOENT/);
		expect(fs.existsSync(installed.installPath)).toBe(true);
		expect(fs.existsSync(project)).toBe(false);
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
