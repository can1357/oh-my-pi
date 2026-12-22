import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import {
	getProjectRegistriesIndexPath,
	type InstalledPluginEntry,
	MarketplaceManager,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import type { PluginRuntimeConfig } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import * as piUtils from "@oh-my-pi/pi-utils";

const PLUGIN = "hello-plugin";
const MARKETPLACE = "test-marketplace";
const PLUGIN_ID = `${PLUGIN}@${MARKETPLACE}`;
const VERSION = "1.0.0";
const NEXT_VERSION = "2.0.0";
const COMMAND = "marketplace-regression-hello";
const SETTINGS = { theme: "dark" };

function put(file: string, content: string | object): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

function exists(file: string): boolean {
	return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function expectRuntimeLink(link: string, installPath: string): void {
	expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
	expect(fs.realpathSync(link)).toBe(fs.realpathSync(installPath));
}

describe("marketplace cache and legacy runtime state", () => {
	let root: string;
	let cwd: string;
	let home: string;
	let sourcePlugin: string;
	let cacheDir: string;
	let registryPath: string;
	let lockPath: string;
	let link: string;
	let options: ConstructorParameters<typeof MarketplaceManager>[0];
	let manager: MarketplaceManager;
	let installed: InstalledPluginEntry;

	const install = (force = false) => manager.installPlugin(PLUGIN, MARKETPLACE, { force, scope: "user" });
	const registered = async () => (await readInstalledPluginsRegistry(registryPath)).plugins[PLUGIN_ID];
	const lock = (): Promise<PluginRuntimeConfig> => Bun.file(lockPath).json();
	const cacheEntries = () =>
		exists(cacheDir)
			? fs
					.readdirSync(cacheDir, { withFileTypes: true })
					.filter(entry => entry.isDirectory())
					.map(entry => entry.name)
					.sort()
			: [];

	function setSourceVersion(version: string): void {
		put(path.join(sourcePlugin, ".claude-plugin", "plugin.json"), { name: PLUGIN, version });
		put(path.join(sourcePlugin, "package.json"), {
			name: PLUGIN,
			version,
			omp: { extensions: ["./extension.ts"] },
		});
	}

	beforeEach(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-marketplace-legacy-cache-"));
		cwd = path.join(root, "project");
		fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });
		home = path.join(root, "home");
		const pluginsDir = path.join(home, ".omp", "plugins");
		const source = path.join(root, "marketplace");
		sourcePlugin = path.join(source, "plugins", PLUGIN);
		cacheDir = path.join(pluginsDir, "cache", "plugins");
		registryPath = path.join(pluginsDir, "installed_plugins.json");
		lockPath = path.join(pluginsDir, "omp-plugins.lock.json");
		link = path.join(pluginsDir, "node_modules", PLUGIN);

		put(path.join(source, ".claude-plugin", "marketplace.json"), {
			name: MARKETPLACE,
			owner: { name: "Test Author" },
			plugins: [{ name: PLUGIN, source: `./plugins/${PLUGIN}`, version: VERSION }],
		});
		setSourceVersion(VERSION);
		put(
			path.join(sourcePlugin, "extension.ts"),
			`export default pi => pi.registerCommand(${JSON.stringify(COMMAND)}, { handler: async () => {} });\n`,
		);
		options = {
			marketplacesRegistryPath: path.join(pluginsDir, "marketplaces.json"),
			installedRegistryPath: registryPath,
			marketplacesCacheDir: path.join(pluginsDir, "cache", "marketplaces"),
			pluginsCacheDir: cacheDir,
		};
		manager = new MarketplaceManager(options);
		await manager.addMarketplace(source);
		installed = await install();
		expect((await registered())?.map(entry => entry.installPath)).toEqual([installed.installPath]);
		expectRuntimeLink(link, installed.installPath);
	});

	afterEach(() => {
		piUtils.removeSyncWithRetries(root);
	});

	async function leaveLegacyLockWithoutLink(): Promise<void> {
		const config = await lock();
		// Older lockfile entries do not persist a marketplace owner field.
		config.plugins[PLUGIN] = { version: VERSION, enabledFeatures: null, enabled: true };
		config.settings[PLUGIN] = SETTINGS;
		put(lockPath, config);
		fs.unlinkSync(link);
		expect(exists(link)).toBe(false);
	}

	it("repairs a missing runtime link on force reinstall with a legacy lock entry", async () => {
		await leaveLegacyLockWithoutLink();

		const reinstall = install(true);
		await expect(reinstall).resolves.toMatchObject({ version: VERSION });
		const replacement = await reinstall;
		expectRuntimeLink(link, replacement.installPath);
		expect((await registered())?.map(entry => entry.installPath)).toEqual([replacement.installPath]);
		expect((await lock()).plugins[PLUGIN]?.enabled).toBe(true);
	});

	it("disables a registered plugin with a legacy lock entry and no runtime link", async () => {
		await leaveLegacyLockWithoutLink();

		await manager.setPluginEnabled(PLUGIN_ID, false, "user");
		expect((await registered())?.[0]?.enabled).toBe(false);
		expect((await lock()).plugins[PLUGIN]?.enabled).toBe(false);
	});

	it("uninstalls a registered plugin with a legacy lock entry and no runtime link", async () => {
		await leaveLegacyLockWithoutLink();

		await manager.uninstallPlugin(PLUGIN_ID, "user");
		const config = await lock();
		expect(await registered()).toBeUndefined();
		expect(exists(link)).toBe(false);
		expect(exists(installed.installPath)).toBe(false);
		expect(config.plugins[PLUGIN]).toBeUndefined();
		expect(config.settings[PLUGIN]).toBeUndefined();
	});

	it("defaults to enabled and loads the extension on force reinstall with no runtime lock entry", async () => {
		const config = await lock();
		expect(config.plugins[PLUGIN]?.enabled).toBe(true);
		delete config.plugins[PLUGIN];
		put(lockPath, config);
		expectRuntimeLink(link, installed.installPath);

		const replacement = await install(true);
		expectRuntimeLink(link, replacement.installPath);
		const enabled = await getEnabledPlugins(cwd, { home });
		const { extensions, errors } = await loadExtensions(enabled.flatMap(resolvePluginExtensionPaths), cwd);
		expect({
			enabled: (await lock()).plugins[PLUGIN]?.enabled,
			commands: extensions.flatMap(extension => [...extension.commands.keys()]),
			errors,
		}).toEqual({ enabled: true, commands: [COMMAND], errors: [] });
	});

	it("removes older cache copies on version upgrade and the latest copy on uninstall", async () => {
		for (let i = 0; i < 4; i++) {
			expect((await install(true)).version).toBe(VERSION);
		}
		const [previous] = (await registered()) ?? [];
		if (!previous) throw new Error("The previous install must be registered before upgrading");
		expect(fs.statSync(previous.installPath).isDirectory()).toBe(true);
		expect(cacheEntries()).toContain(path.basename(previous.installPath));

		setSourceVersion(NEXT_VERSION);
		const upgraded = await manager.upgradePlugin(PLUGIN_ID, "user");
		const afterUpgrade = {
			registeredPaths: (await registered())?.map(entry => entry.installPath),
			previousExists: exists(previous.installPath),
			entries: cacheEntries(),
		};

		await manager.uninstallPlugin(PLUGIN_ID, "user");
		const afterUninstall = { latestExists: exists(upgraded.installPath), entries: cacheEntries() };

		// Record both directory listings before asserting, so a leak cannot skip uninstall.
		expect(upgraded.version).toBe(NEXT_VERSION);
		expect({ afterUpgrade, afterUninstall }).toEqual({
			afterUpgrade: {
				registeredPaths: [upgraded.installPath],
				previousExists: false,
				entries: [path.basename(upgraded.installPath)],
			},
			afterUninstall: { latestExists: false, entries: [] },
		});
	});

	it("does not reclaim a different version used by a project absent from the index", async () => {
		const olderVersion = "0.9.0";
		const projectRegistry = path.join(root, "older-project", "installed_plugins.json");
		const project = new MarketplaceManager({ ...options, projectInstalledRegistryPath: projectRegistry });
		setSourceVersion(olderVersion);
		const projectInstall = await project.installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		expect(projectInstall.version).toBe(olderVersion);
		// Model a project that was registered before the index existed.
		fs.unlinkSync(getProjectRegistriesIndexPath(registryPath));

		setSourceVersion(NEXT_VERSION);
		await manager.upgradePlugin(PLUGIN_ID, "user");
		await manager.uninstallPlugin(PLUGIN_ID, "user");

		const projectLink = path.join(path.dirname(projectRegistry), "node_modules", PLUGIN);
		expectRuntimeLink(projectLink, projectInstall.installPath);
		expect((await Bun.file(path.join(projectLink, "package.json")).json()).version).toBe(olderVersion);
	});

	it("installs into a project without disturbing a local link in the other scope", async () => {
		const unrelated = path.join(root, "local");
		put(path.join(unrelated, "package.json"), { name: PLUGIN, version: VERSION });
		fs.unlinkSync(link);
		fs.symlinkSync(unrelated, link, process.platform === "win32" ? "junction" : "dir");
		const projectRegistry = path.join(root, "project", "installed_plugins.json");
		const project = new MarketplaceManager({ ...options, projectInstalledRegistryPath: projectRegistry });

		const projectInstall = await project.installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });

		expectRuntimeLink(link, unrelated);
		const projectLink = path.join(path.dirname(projectRegistry), "node_modules", PLUGIN);
		expectRuntimeLink(projectLink, projectInstall.installPath);
	});

	it("retries a same-name reinstall interrupted after switching its runtime link", async () => {
		const previousRegistry = fs.readFileSync(registryPath);
		const replacement = await install(true);
		expectRuntimeLink(link, replacement.installPath);
		// Recreate the on-disk boundary between replacing the link and writing the registry.
		fs.writeFileSync(registryPath, previousRegistry);

		const retried = await install(true);
		expectRuntimeLink(link, retried.installPath);
		expect((await registered())?.map(entry => entry.installPath)).toEqual([retried.installPath]);
	});

	it("reclaims both versions when uninstall follows an interrupted version upgrade", async () => {
		setSourceVersion(NEXT_VERSION);
		const rename = fsp.rename;
		const interrupt = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === link) throw new Error("test interruption after replacing the runtime link");
		});
		try {
			await expect(manager.upgradePlugin(PLUGIN_ID, "user")).rejects.toThrow("test interruption");
		} finally {
			interrupt.mockRestore();
		}
		const replacement = fs.realpathSync(link);
		expect(replacement).not.toBe(fs.realpathSync(installed.installPath));
		expect((await registered())?.[0]?.version).toBe(VERSION);
		expect((await Bun.file(path.join(replacement, "package.json")).json()).version).toBe(NEXT_VERSION);

		await manager.uninstallPlugin(PLUGIN_ID, "user");

		expect(exists(installed.installPath)).toBe(false);
		expect(exists(replacement)).toBe(false);
		expect(exists(link)).toBe(false);
	});

	it("carries an old case-equivalent runtime key through an interrupted rename", async () => {
		const renamed = "Hello-Plugin";
		const renamedLink = path.join(path.dirname(link), renamed);
		const oldConfig = await lock();
		oldConfig.settings[PLUGIN] = SETTINGS;
		put(lockPath, oldConfig);
		put(path.join(sourcePlugin, "package.json"), { name: renamed, version: VERSION });
		const replacement = await install(true);
		expectRuntimeLink(renamedLink, replacement.installPath);

		// Model the case-folded lookup after the registry advances but before the old alias moves.
		fs.unlinkSync(renamedLink);
		fs.symlinkSync(installed.installPath, renamedLink, process.platform === "win32" ? "junction" : "dir");
		put(lockPath, oldConfig);
		expect((await registered())?.[0]?.installPath).toBe(replacement.installPath);

		const retried = await install(true);

		expectRuntimeLink(renamedLink, retried.installPath);
		const config = await lock();
		expect(config.plugins[PLUGIN]).toBeUndefined();
		expect(config.plugins[renamed]?.enabled).toBe(true);
		expect(config.settings[renamed]).toEqual(SETTINGS);
	});

	it("does not take over an unrelated link when retrying an existing install", async () => {
		const unrelated = path.join(root, "local");
		put(path.join(unrelated, "package.json"), { name: PLUGIN, version: VERSION });
		fs.unlinkSync(link);
		fs.symlinkSync(unrelated, link, process.platform === "win32" ? "junction" : "dir");

		await expect(install(true)).rejects.toThrow();

		expectRuntimeLink(link, unrelated);
		expect((await registered())?.map(entry => entry.installPath)).toEqual([installed.installPath]);
		expect(fs.statSync(installed.installPath).isDirectory()).toBe(true);
	});

	it("retries a case-only rename interrupted after publishing its runtime lock", async () => {
		const renamed = "Hello-Plugin";
		const renamedLink = path.join(path.dirname(link), renamed);
		put(path.join(sourcePlugin, "package.json"), {
			name: renamed,
			version: VERSION,
			omp: { extensions: ["./extension.ts"] },
		});
		const rename = fs.promises.rename;
		const interrupt = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === lockPath && (await lock()).plugins[renamed]) {
				throw new Error("test interruption after the renamed runtime lock was written");
			}
		});
		try {
			await expect(install(true)).rejects.toThrow("test interruption after the renamed runtime lock was written");
		} finally {
			interrupt.mockRestore();
		}
		expect(fs.statSync(renamedLink).isDirectory()).toBe(true);
		expect((await lock()).plugins[renamed]?.enabled).toBe(true);

		const retried = await install(true);
		expectRuntimeLink(renamedLink, retried.installPath);
		expect((await registered())?.map(entry => entry.installPath)).toEqual([retried.installPath]);
		await manager.uninstallPlugin(PLUGIN_ID, "user");
		expect(exists(renamedLink)).toBe(false);
		expect((await lock()).plugins[renamed]).toBeUndefined();
	});

	it("keeps the old link and settings when a rename destination is occupied", async () => {
		const renamed = "locally-occupied-plugin";
		put(path.join(sourcePlugin, "package.json"), { name: renamed, version: VERSION });
		const unrelated = path.join(path.dirname(link), renamed, "unrelated.txt");
		put(unrelated, "leave this directory alone");
		const config = await lock();
		config.settings[PLUGIN] = SETTINGS;
		put(lockPath, config);
		const previousRegistry = fs.readFileSync(registryPath, "utf8");

		await expect(install(true)).rejects.toThrow();

		expectRuntimeLink(link, installed.installPath);
		expect(await Bun.file(unrelated).text()).toBe("leave this directory alone");
		expect(await lock()).toEqual(config);
		expect(fs.readFileSync(registryPath, "utf8")).toBe(previousRegistry);
	});

	it("does not leave an extension loadable after uninstalling an interrupted runtime rename", async () => {
		const renamed = "replacement-plugin";
		put(path.join(sourcePlugin, "package.json"), {
			name: renamed,
			version: VERSION,
			omp: { extensions: ["./extension.ts"] },
		});
		const rename = fsp.rename;
		const interrupt = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === registryPath) throw new Error("test interruption after publishing the replacement registration");
		});
		try {
			await expect(install(true)).rejects.toThrow("test interruption after publishing the replacement registration");
		} finally {
			interrupt.mockRestore();
		}
		const [replacement] = (await registered()) ?? [];
		if (!replacement) throw new Error("The replacement must already be registered");
		expect((await Bun.file(path.join(replacement.installPath, "package.json")).json()).name).toBe(renamed);

		await manager.uninstallPlugin(PLUGIN_ID, "user");

		const enabled = await getEnabledPlugins(cwd, { home });
		const { extensions } = await loadExtensions(enabled.flatMap(resolvePluginExtensionPaths), cwd);
		expect(extensions.flatMap(extension => [...extension.commands.keys()])).not.toContain(COMMAND);
		expect(await registered()).toBeUndefined();
	});

	it("leaves a registered install intact if a directory occupies its runtime link", async () => {
		fs.unlinkSync(link);
		const unrelated = path.join(link, "unrelated.txt");
		put(unrelated, "leave this directory alone");
		const previousRegistry = fs.readFileSync(registryPath, "utf8");
		const previousLock = fs.readFileSync(lockPath, "utf8");

		await expect(manager.uninstallPlugin(PLUGIN_ID, "user")).rejects.toThrow();

		expect(await Bun.file(unrelated).text()).toBe("leave this directory alone");
		expect(fs.readFileSync(registryPath, "utf8")).toBe(previousRegistry);
		expect(fs.readFileSync(lockPath, "utf8")).toBe(previousLock);
		expect(fs.statSync(installed.installPath).isDirectory()).toBe(true);
	});

	it("does not reclaim the cache copy another scope is in the middle of publishing", async () => {
		const projectRoot = path.join(root, "other-project");
		const project = new MarketplaceManager({
			...options,
			projectInstalledRegistryPath: path.join(projectRoot, "installed_plugins.json"),
		});
		setSourceVersion(NEXT_VERSION);
		const nextPath = path.join(cacheDir, `${MARKETPLACE}___${PLUGIN}___${NEXT_VERSION}`);
		const published = Promise.withResolvers<void>();
		const releasePublish = Promise.withResolvers<void>();
		const cleanupAttempt = Promise.withResolvers<boolean>();
		let trackCleanup = false;
		const rename = fsp.rename;
		const withFileLock = piUtils.withFileLock;
		const publication = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === nextPath) {
				published.resolve();
				await releasePublish.promise;
			}
		});
		const coordination = spyOn(piUtils, "withFileLock").mockImplementation((subject, operation, lockOptions) => {
			if (trackCleanup) cleanupAttempt.resolve(piUtils.isFileLockHeld(subject));
			return withFileLock(subject, operation, lockOptions);
		});
		const installing = project.installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		let uninstalling: Promise<void> | undefined;
		try {
			await Promise.race([
				published.promise,
				installing.then(() => {
					throw new Error("Install finished without the cache publication barrier");
				}),
			]);
			expect(fs.statSync(nextPath).isDirectory()).toBe(true);
			trackCleanup = true;
			uninstalling = manager.uninstallPlugin(PLUGIN_ID, "user");
			const contended = await Promise.race([cleanupAttempt.promise, uninstalling.then(() => false)]);
			// Without coordination, exercise the whole unsafe sweep before releasing the writer.
			if (!contended) await uninstalling;
			releasePublish.resolve();
			const [replacement] = await Promise.all([installing, uninstalling]);

			expect(replacement.version).toBe(NEXT_VERSION);
			expectRuntimeLink(path.join(projectRoot, "node_modules", PLUGIN), replacement.installPath);
			expect(await registered()).toBeUndefined();
		} finally {
			releasePublish.resolve();
			await Promise.allSettled(uninstalling ? [installing, uninstalling] : [installing]);
			coordination.mockRestore();
			publication.mockRestore();
		}
	});
});
