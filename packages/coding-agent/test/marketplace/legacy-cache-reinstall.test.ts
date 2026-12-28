import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { discoverExtensionPaths, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import {
	getProjectRegistriesIndexPath,
	type InstalledPluginEntry,
	MarketplaceManager,
	readInstalledPluginsRegistry,
	writeInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import type { PluginRuntimeConfig } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import * as piUtils from "@oh-my-pi/pi-utils";

const PLUGIN = "hello-plugin";
const MARKETPLACE = "test-marketplace";
const PLUGIN_ID = `${PLUGIN}@${MARKETPLACE}`;
const VERSION = "1.0.0";
const NEXT_VERSION = "2.0.0";
const COMMAND = "marketplace-regression-hello";
const RELOADED_COMMAND = "marketplace-regression-reloaded";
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

/** Run `operation` and name each filesystem write after which `file` did not exist. */
async function writesThatRemove(file: string, operation: () => Promise<unknown>): Promise<string[]> {
	const gaps: string[] = [];
	const check = (write: string) => {
		if (!exists(file)) gaps.push(write);
	};
	const spies = [fsp, fs.promises].flatMap(api => {
		const { rename, rm, unlink } = api;
		return [
			spyOn(api, "rename").mockImplementation(async (from, to) => {
				await rename(from, to);
				check("rename");
			}),
			spyOn(api, "rm").mockImplementation(async (target, options) => {
				await rm(target, options);
				check("rm");
			}),
			spyOn(api, "unlink").mockImplementation(async target => {
				await unlink(target);
				check("unlink");
			}),
		];
	});
	try {
		await operation();
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
	return gaps;
}

describe("marketplace cache and runtime state", () => {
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

	/** Load extensions as a new session started in `at` does, with no plugin state cached. */
	async function loadCommands(at = cwd): Promise<{ commands: string[]; errors: unknown[] }> {
		clearClaudePluginRootsCache();
		const enabled = await getEnabledPlugins(at, { home });
		// Session discovery, without the ambient lanes that read the real home: it loads each real file once.
		const paths = await discoverExtensionPaths(enabled.flatMap(resolvePluginExtensionPaths), at, undefined, {
			ambient: false,
		});
		const { extensions, errors } = await loadExtensions(paths, at);
		return { commands: extensions.flatMap(extension => [...extension.commands.keys()]), errors };
	}

	/** A manager run inside `project`, at the registry the runtime loader finds from there. */
	function projectManager(project: string): MarketplaceManager {
		const projectRegistry = path.join(project, ".omp", "plugins", "installed_plugins.json");
		return new MarketplaceManager({ ...options, projectInstalledRegistryPath: projectRegistry });
	}

	function setSourceCommand(command: string): void {
		put(
			path.join(sourcePlugin, "extension.ts"),
			`export default pi => pi.registerCommand(${JSON.stringify(command)}, { handler: async () => {} });\n`,
		);
	}

	async function leaveLockWithoutLink(): Promise<void> {
		const config = await lock();
		// The entry has the shape main writes: no marketplace owner field.
		config.plugins[PLUGIN] = { version: VERSION, enabledFeatures: null, enabled: true };
		config.settings[PLUGIN] = SETTINGS;
		put(lockPath, config);
		fs.unlinkSync(link);
		expect(exists(link)).toBe(false);
	}

	it("repairs a missing runtime link on force reinstall with a lock entry", async () => {
		await leaveLockWithoutLink();

		const reinstall = install(true);
		await expect(reinstall).resolves.toMatchObject({ version: VERSION });
		const replacement = await reinstall;
		expectRuntimeLink(link, replacement.installPath);
		expect((await registered())?.map(entry => entry.installPath)).toEqual([replacement.installPath]);
		expect((await lock()).plugins[PLUGIN]?.enabled).toBe(true);
	});

	it("disables a registered plugin with a lock entry and no runtime link", async () => {
		await leaveLockWithoutLink();

		await manager.setPluginEnabled(PLUGIN_ID, false, "user");
		expect((await registered())?.[0]?.enabled).toBe(false);
		expect((await lock()).plugins[PLUGIN]?.enabled).toBe(false);
	});

	it("uninstalls a registered plugin with a lock entry and no runtime link", async () => {
		await leaveLockWithoutLink();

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

	it("keeps one cache copy across forced same-version reinstalls", async () => {
		const leftovers: string[][] = [];
		for (let attempt = 0; attempt < 3; attempt++) {
			const replacement = await install(true);
			leftovers.push(cacheEntries().filter(entry => entry !== path.basename(replacement.installPath)));
		}
		expect(leftovers).toEqual([[], [], []]);
	});

	it("moves every project on the reinstalled version to the new copy", async () => {
		// A project on the same version that this session does not run in, and one on another version.
		const following = path.join(root, "following");
		await projectManager(following).installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		const older = path.join(root, "older");
		setSourceVersion("0.9.0");
		const olderInstall = await projectManager(older).installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		setSourceVersion(VERSION);
		setSourceCommand(RELOADED_COMMAND);

		const replacement = await install(true);

		const followingPlugins = path.join(following, ".omp", "plugins");
		const followingRegistry = await readInstalledPluginsRegistry(
			path.join(followingPlugins, "installed_plugins.json"),
		);
		expect({
			cache: cacheEntries(),
			followingRegistered: followingRegistry.plugins[PLUGIN_ID]?.map(entry => entry.installPath),
			followingLink: fs.realpathSync(path.join(followingPlugins, "node_modules", PLUGIN)),
			followingLoaded: await loadCommands(following),
			olderLink: fs.realpathSync(path.join(older, ".omp", "plugins", "node_modules", PLUGIN)),
		}).toEqual({
			cache: [path.basename(olderInstall.installPath), path.basename(replacement.installPath)].sort(),
			followingRegistered: [replacement.installPath],
			followingLink: fs.realpathSync(replacement.installPath),
			followingLoaded: { commands: [RELOADED_COMMAND], errors: [] },
			olderLink: fs.realpathSync(olderInstall.installPath),
		});
	});

	it("leaves a project whose link names a local checkout on its own copy", async () => {
		const project = path.join(root, "checkout-project");
		const projectInstall = await projectManager(project).installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		const checkout = path.join(root, "checkout");
		put(path.join(checkout, "package.json"), { name: PLUGIN, version: VERSION });
		const projectPlugins = path.join(project, ".omp", "plugins");
		const projectLink = path.join(projectPlugins, "node_modules", PLUGIN);
		fs.unlinkSync(projectLink);
		fs.symlinkSync(checkout, projectLink, process.platform === "win32" ? "junction" : "dir");

		await install(true);

		const projectRegistry = await readInstalledPluginsRegistry(path.join(projectPlugins, "installed_plugins.json"));
		expect({
			projectLink: fs.realpathSync(projectLink),
			registered: projectRegistry.plugins[PLUGIN_ID]?.map(entry => entry.installPath),
			copyKept: exists(projectInstall.installPath),
		}).toEqual({
			projectLink: fs.realpathSync(checkout),
			registered: [projectInstall.installPath],
			copyKept: true,
		});
	});

	it("keeps projects the install cannot see loading the reinstalled version", async () => {
		// An omp from before the project index linked each project to the version's path without a generation.
		const preIndex = path.join(root, "pre-index-project");
		const preIndexPlugins = path.join(preIndex, ".omp", "plugins");
		fs.mkdirSync(path.join(preIndexPlugins, "node_modules"), { recursive: true });
		fs.copyFileSync(lockPath, path.join(preIndexPlugins, "omp-plugins.lock.json"));
		fs.symlinkSync(
			installed.installPath,
			path.join(preIndexPlugins, "node_modules", PLUGIN),
			process.platform === "win32" ? "junction" : "dir",
		);
		// A project installed with the index and then moved: the index names its old path.
		const indexedAt = path.join(root, "indexed-project");
		await projectManager(indexedAt).installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		const moved = path.join(root, "moved-project");
		fs.renameSync(indexedAt, moved);
		// The reinstall runs in an indexed project. With no user install, nothing else loads in the others.
		const active = projectManager(path.join(root, "active-project"));
		await active.installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		await manager.uninstallPlugin(PLUGIN_ID, "user");
		expect({ preIndex: await loadCommands(preIndex), moved: await loadCommands(moved) }).toEqual({
			preIndex: { commands: [COMMAND], errors: [] },
			moved: { commands: [COMMAND], errors: [] },
		});
		setSourceCommand(RELOADED_COMMAND);

		const replacement = await active.installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "project" });

		expect({
			preIndex: await loadCommands(preIndex),
			moved: await loadCommands(moved),
			cache: cacheEntries(),
		}).toEqual({
			preIndex: { commands: [RELOADED_COMMAND], errors: [] },
			moved: { commands: [RELOADED_COMMAND], errors: [] },
			cache: [path.basename(replacement.installPath)],
		});

		// Uninstalling the version removes it as main does, with the links left at its former paths.
		await active.uninstallPlugin(PLUGIN_ID, "project");
		const named = exists(cacheDir) ? fs.readdirSync(cacheDir).filter(entry => entry.includes(PLUGIN)) : [];
		expect(named).toEqual([]);
	});

	it("puts back a moved project's copy when a reinstall stops before linking its path, and a retry links it", async () => {
		const active = projectManager(path.join(root, "active-project"));
		await active.installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		// Installed last, so its own copy is the one the active project and the user scope move to.
		const indexedAt = path.join(root, "indexed-project");
		await projectManager(indexedAt).installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		const indexedLink = path.join(indexedAt, ".omp", "plugins", "node_modules", PLUGIN);
		const movedCopy = path.resolve(path.dirname(indexedLink), fs.readlinkSync(indexedLink));
		const moved = path.join(root, "moved-project");
		fs.renameSync(indexedAt, moved);
		await manager.uninstallPlugin(PLUGIN_ID, "user");
		expect((await loadCommands(moved)).commands).toEqual([COMMAND]);
		setSourceCommand(RELOADED_COMMAND);
		const reinstall = () => active.installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "project" });

		const rename = fsp.rename;
		const stop = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (from === movedCopy) throw new Error("test stop after moving the copy aside");
		});
		try {
			await expect(reinstall()).rejects.toThrow("test stop after moving the copy aside");
		} finally {
			stop.mockRestore();
		}
		expect(exists(movedCopy)).toBe(false);

		const retried = await reinstall();

		expect({ moved: await loadCommands(moved), cache: cacheEntries() }).toEqual({
			moved: { commands: [RELOADED_COMMAND], errors: [] },
			cache: [path.basename(retried.installPath)],
		});
	});

	// A Windows ACL and a root user both ignore the mode bits this test sets.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"completes a reinstall when another project cannot be written, and that project loads the new content",
		async () => {
			const project = path.join(root, "read-only-project");
			await projectManager(project).installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
			const projectPlugins = path.join(project, ".omp", "plugins");
			const projectLink = path.join(projectPlugins, "node_modules", PLUGIN);
			const projectTarget = fs.readlinkSync(projectLink);
			setSourceCommand(RELOADED_COMMAND);
			const readOnly = [projectPlugins, path.dirname(projectLink)];
			for (const dir of readOnly) fs.chmodSync(dir, 0o555);
			let replacement: InstalledPluginEntry;
			try {
				replacement = await install(true);
			} finally {
				for (const dir of readOnly) fs.chmodSync(dir, 0o755);
			}

			expect({
				user: await loadCommands(),
				project: await loadCommands(project),
				projectTarget: fs.readlinkSync(projectLink),
				cache: cacheEntries(),
			}).toEqual({
				user: { commands: [RELOADED_COMMAND], errors: [] },
				project: { commands: [RELOADED_COMMAND], errors: [] },
				projectTarget,
				cache: [path.basename(replacement.installPath)],
			});
		},
	);

	it("removes the replacement link a stopped reinstall staged beside the runtime name", async () => {
		const modules = path.dirname(link);
		const entries = () => (exists(modules) ? fs.readdirSync(modules) : []);
		expect(entries()).toEqual([PLUGIN]);
		const stopAfterStaging = async (operation: () => Promise<unknown>) => {
			const symlink = fsp.symlink;
			const stop = spyOn(fsp, "symlink").mockImplementation(async (target, file, type) => {
				await symlink(target, file, type);
				if (typeof file === "string" && path.dirname(file) === modules && file !== link) {
					throw new Error("test stop after staging the replacement link");
				}
			});
			try {
				await expect(operation()).rejects.toThrow("test stop after staging the replacement link");
			} finally {
				stop.mockRestore();
			}
			expect(entries()).toHaveLength(2);
		};

		await stopAfterStaging(() => install(true));
		await install(true);
		expect(entries()).toEqual([PLUGIN]);

		await stopAfterStaging(() => install(true));
		await manager.uninstallPlugin(PLUGIN_ID, "user");
		expect(entries()).toEqual([]);
	});

	it("finishes a publication another install stopped after its registry write while this one waited", async () => {
		const project = path.join(root, "waiting-follower");
		await projectManager(project).installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
		const projectPlugins = path.join(project, ".omp", "plugins");
		const previousCopy = fs.realpathSync(link);
		setSourceCommand(RELOADED_COMMAND);
		const withFileLock = piUtils.withFileLock;
		const firstHoldsLock = Promise.withResolvers<void>();
		const secondWaits = Promise.withResolvers<void>();
		let lockRequests = 0;
		const coordination = spyOn(piUtils, "withFileLock").mockImplementation((subject, operation, lockOptions) => {
			lockRequests++;
			if (lockRequests > 1) {
				secondWaits.resolve();
				return withFileLock(subject, operation, lockOptions);
			}
			return withFileLock(
				subject,
				async () => {
					firstHoldsLock.resolve();
					await secondWaits.promise;
					return operation();
				},
				lockOptions,
			);
		});
		const rename = fsp.rename;
		let stopped = false;
		const stop = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (!stopped && to === registryPath) {
				stopped = true;
				throw new Error("test stop after the registry write");
			}
		});
		try {
			const reinstall = () =>
				new MarketplaceManager(options).installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
			const first = reinstall();
			await firstHoldsLock.promise;
			// The second install reads the registry before the first one writes it.
			const second = reinstall();
			await expect(first).rejects.toThrow("test stop after the registry write");
			const entry = await second;

			const projectRegistry = await readInstalledPluginsRegistry(
				path.join(projectPlugins, "installed_plugins.json"),
			);
			expect({
				projectLink: fs.realpathSync(path.join(projectPlugins, "node_modules", PLUGIN)),
				projectRegistered: projectRegistry.plugins[PLUGIN_ID]?.map(projectEntry => projectEntry.installPath),
				previousCopyIsDirectory: fs.lstatSync(previousCopy, { throwIfNoEntry: false })?.isDirectory() ?? false,
				cache: cacheEntries(),
				project: await loadCommands(project),
			}).toEqual({
				projectLink: fs.realpathSync(entry.installPath),
				projectRegistered: [entry.installPath],
				previousCopyIsDirectory: false,
				cache: [path.basename(entry.installPath)],
				project: { commands: [RELOADED_COMMAND], errors: [] },
			});
		} finally {
			stop.mockRestore();
			coordination.mockRestore();
		}
	});

	it("lets an upgrade that waited for the cache lock keep the copy another session published", async () => {
		setSourceVersion(NEXT_VERSION);
		const withFileLock = piUtils.withFileLock;
		const firstHoldsLock = Promise.withResolvers<void>();
		const secondWaits = Promise.withResolvers<void>();
		let lockRequests = 0;
		const coordination = spyOn(piUtils, "withFileLock").mockImplementation((subject, operation, lockOptions) => {
			lockRequests++;
			if (lockRequests > 1) {
				secondWaits.resolve();
				return withFileLock(subject, operation, lockOptions);
			}
			return withFileLock(
				subject,
				async () => {
					firstHoldsLock.resolve();
					await secondWaits.promise;
					return operation();
				},
				lockOptions,
			);
		});
		try {
			const first = new MarketplaceManager(options).upgradePlugin(PLUGIN_ID, "user");
			await firstHoldsLock.promise;
			// The second session read the registry before the first one published.
			const second = new MarketplaceManager(options).upgradePlugin(PLUGIN_ID, "user");
			const [firstEntry, secondEntry] = await Promise.all([first, second]);

			expect({
				second: secondEntry.installPath,
				registered: (await registered())?.map(entry => entry.installPath),
				cache: cacheEntries(),
			}).toEqual({
				second: firstEntry.installPath,
				registered: [firstEntry.installPath],
				cache: [path.basename(firstEntry.installPath)],
			});
			expectRuntimeLink(link, firstEntry.installPath);
		} finally {
			coordination.mockRestore();
		}
	});

	it("removes a stopped install's staging directory and keeps the one another install prepares", async () => {
		// An install stops while it waits for the cache lock, and nothing removes what it prepared.
		const before = fs.readdirSync(cacheDir);
		const rm = fsp.rm;
		const leaveNew = spyOn(fsp, "rm").mockImplementation(async (target, rmOptions) => {
			if (typeof target === "string" && path.dirname(target) === cacheDir && !before.includes(path.basename(target)))
				return;
			await rm(target, rmOptions);
		});
		const stop = spyOn(piUtils, "withFileLock").mockRejectedValue(new Error("test stop before the cache lock"));
		try {
			await expect(install(true)).rejects.toThrow("test stop");
		} finally {
			stop.mockRestore();
			leaveNew.mockRestore();
		}
		const abandoned = cacheEntries().filter(entry => !before.includes(entry));
		expect(abandoned).toHaveLength(1);

		// Another install of this version has prepared its copy and waits for the lock.
		const withFileLock = piUtils.withFileLock;
		const preparing = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let lockRequests = 0;
		const hold = spyOn(piUtils, "withFileLock").mockImplementation(async (subject, operation, lockOptions) => {
			lockRequests++;
			if (lockRequests === 1) {
				preparing.resolve();
				await resume.promise;
			}
			return withFileLock(subject, operation, lockOptions);
		});
		try {
			const preparingInstall = projectManager(path.join(root, "preparing")).installPlugin(PLUGIN, MARKETPLACE, {
				scope: "project",
			});
			await preparing.promise;
			await install(true);
			const abandonedLeft = abandoned.filter(entry => exists(path.join(cacheDir, entry)));
			resume.resolve();
			const prepared = await preparingInstall;

			// One copy stays; the version's other paths stay as links to it.
			expect({ abandonedLeft, cache: cacheEntries() }).toEqual({
				abandonedLeft: [],
				cache: [path.basename(prepared.installPath)],
			});
			expect([installed.installPath, link].map(entry => fs.realpathSync(entry))).toEqual([
				fs.realpathSync(prepared.installPath),
				fs.realpathSync(prepared.installPath),
			]);
			expectRuntimeLink(
				path.join(root, "preparing", ".omp", "plugins", "node_modules", PLUGIN),
				prepared.installPath,
			);
		} finally {
			resume.resolve();
			hold.mockRestore();
		}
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
		// Stop after the registry names the new copy, before the reinstall reclaims the old one.
		const rename = fsp.rename;
		const interrupt = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === registryPath) throw new Error("test interruption after writing the registry");
		});
		try {
			await expect(install(true)).rejects.toThrow("test interruption");
		} finally {
			interrupt.mockRestore();
		}
		const [replacement] = (await registered()) ?? [];
		if (!replacement) throw new Error("The stopped reinstall must register its copy");
		expectRuntimeLink(renamedLink, replacement.installPath);

		// Model the case-folded lookup after the registry advances but before the old alias moves.
		fs.unlinkSync(renamedLink);
		fs.symlinkSync(installed.installPath, renamedLink, process.platform === "win32" ? "junction" : "dir");
		put(lockPath, oldConfig);

		const retried = await install(true);

		expectRuntimeLink(renamedLink, retried.installPath);
		const config = await lock();
		expect(config.plugins[PLUGIN]).toBeUndefined();
		expect(config.plugins[renamed]?.enabled).toBe(true);
		expect(config.settings[renamed]).toEqual(SETTINGS);
	});

	// The atomic replacement this observes is a POSIX rename over the link; Windows relinks a junction.
	it.skipIf(process.platform === "win32")(
		"replaces a link to a local checkout at its runtime path without leaving the name unlinked",
		async () => {
			const unrelated = path.join(root, "local");
			put(path.join(unrelated, "package.json"), { name: PLUGIN, version: VERSION });
			fs.unlinkSync(link);
			fs.symlinkSync(unrelated, link, "dir");

			let replacement: InstalledPluginEntry | undefined;
			const gaps = await writesThatRemove(link, async () => {
				replacement = await install(true);
			});

			if (!replacement) throw new Error("The reinstall returned no entry");
			expect(gaps).toEqual([]);
			expectRuntimeLink(link, replacement.installPath);
			expect((await registered())?.map(entry => entry.installPath)).toEqual([replacement.installPath]);
			expect((await Bun.file(path.join(unrelated, "package.json")).json()).name).toBe(PLUGIN);
		},
	);

	it("replaces a directory at its runtime path on force reinstall", async () => {
		fs.unlinkSync(link);
		put(path.join(link, "unrelated.txt"), "left in place of the link");

		const replacement = await install(true);

		expectRuntimeLink(link, replacement.installPath);
		expect((await registered())?.map(entry => entry.installPath)).toEqual([replacement.installPath]);
		expect((await lock()).plugins[PLUGIN]?.enabled).toBe(true);
	});

	it("reinstalls, previews and upgrades when an npm dependency has the plugin's runtime name", async () => {
		put(path.join(path.dirname(registryPath), "package.json"), { dependencies: { [PLUGIN]: VERSION } });

		const reinstalled = await install(true);
		expectRuntimeLink(link, reinstalled.installPath);
		setSourceVersion(NEXT_VERSION);
		const preview = await manager.previewUpgradePlugin(PLUGIN_ID, "user");
		const previewAll = await manager.previewUpgradeAllPlugins();
		const upgraded = await manager.upgradePlugin(PLUGIN_ID, "user");

		expect({ preview, previewAll, upgraded: upgraded.version }).toEqual({
			preview: [{ scope: "user", from: VERSION, to: NEXT_VERSION, change: "upgrade" }],
			previewAll: [{ pluginId: PLUGIN_ID, scope: "user", from: VERSION, to: NEXT_VERSION }],
			upgraded: NEXT_VERSION,
		});
		expectRuntimeLink(link, upgraded.installPath);
		expect((await registered())?.map(entry => entry.version)).toEqual([NEXT_VERSION]);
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

	it("replaces a directory at the new runtime name when a reinstall renames the package", async () => {
		const renamed = "locally-occupied-plugin";
		const renamedLink = path.join(path.dirname(link), renamed);
		put(path.join(sourcePlugin, "package.json"), { name: renamed, version: VERSION });
		put(path.join(renamedLink, "unrelated.txt"), "left at the new name");
		const config = await lock();
		config.settings[PLUGIN] = SETTINGS;
		put(lockPath, config);

		const replacement = await install(true);

		expectRuntimeLink(renamedLink, replacement.installPath);
		expect(exists(link)).toBe(false);
		const after = await lock();
		expect({ lockKeys: Object.keys(after.plugins), settings: after.settings }).toEqual({
			lockKeys: [renamed],
			settings: { [renamed]: SETTINGS },
		});
		expect((await registered())?.map(entry => entry.installPath)).toEqual([replacement.installPath]);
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

	it("uninstall removes a directory left at its runtime path", async () => {
		fs.unlinkSync(link);
		put(path.join(link, "unrelated.txt"), "left in place of the link");

		await manager.uninstallPlugin(PLUGIN_ID, "user");

		expect(exists(link)).toBe(false);
		expect(await registered()).toBeUndefined();
		expect((await lock()).plugins[PLUGIN]).toBeUndefined();
		expect(exists(installed.installPath)).toBe(false);
	});

	it("uninstall removes a link to a local checkout at its runtime path and keeps the checkout", async () => {
		const unrelated = path.join(root, "local");
		put(path.join(unrelated, "package.json"), { name: PLUGIN, version: VERSION });
		fs.unlinkSync(link);
		fs.symlinkSync(unrelated, link, process.platform === "win32" ? "junction" : "dir");

		await manager.uninstallPlugin(PLUGIN_ID, "user");

		expect(exists(link)).toBe(false);
		expect(await registered()).toBeUndefined();
		expect((await lock()).plugins[PLUGIN]).toBeUndefined();
		expect(exists(installed.installPath)).toBe(false);
		expect((await Bun.file(path.join(unrelated, "package.json")).json()).name).toBe(PLUGIN);
	});

	it("does not reclaim the same-version copy another scope is in the middle of publishing", async () => {
		const projectRoot = path.join(root, "other-project");
		const project = new MarketplaceManager({
			...options,
			projectInstalledRegistryPath: path.join(projectRoot, "installed_plugins.json"),
		});
		// The project installs the user's version: both scopes use one cache key.
		const before = cacheEntries();
		const published = Promise.withResolvers<string>();
		const releasePublish = Promise.withResolvers<void>();
		const cleanupAttempt = Promise.withResolvers<boolean>();
		let trackCleanup = false;
		let observed = false;
		const rename = fsp.rename;
		const withFileLock = piUtils.withFileLock;
		const publication = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			// The project's copy is the first new directory a rename puts in the cache.
			if (
				!observed &&
				typeof to === "string" &&
				path.dirname(to) === cacheDir &&
				!before.includes(path.basename(to))
			) {
				observed = true;
				published.resolve(to);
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
			const projectCopy = await Promise.race([
				published.promise,
				installing.then((): string => {
					throw new Error("Install finished without the cache publication barrier");
				}),
			]);
			trackCleanup = true;
			uninstalling = manager.uninstallPlugin(PLUGIN_ID, "user");
			const contended = await Promise.race([cleanupAttempt.promise, uninstalling.then(() => false)]);
			// Without coordination, exercise the whole unsafe sweep before releasing the writer.
			if (!contended) await uninstalling;
			releasePublish.resolve();
			const [replacement] = await Promise.all([installing, uninstalling]);

			expect({
				installPath: replacement.installPath,
				copyKept: exists(projectCopy),
				userRegistered: (await registered()) !== undefined,
			}).toEqual({ installPath: projectCopy, copyKept: true, userRegistered: false });
			expectRuntimeLink(path.join(projectRoot, "node_modules", PLUGIN), projectCopy);
		} finally {
			releasePublish.resolve();
			await Promise.allSettled(uninstalling ? [installing, uninstalling] : [installing]);
			coordination.mockRestore();
			publication.mockRestore();
		}
	});

	for (const [rename, RENAMED] of [
		["a package rename", "hello-plugin-renamed"],
		["a case-only package rename", "Hello-Plugin"],
	]) {
		describe(`a same-version reinstall with ${rename}`, () => {
			const RENAMED_COMMAND = "marketplace-regression-renamed";
			const FEATURES = ["fixture-feature"];
			const INTERRUPTION = "test interruption during a runtime rename";

			type FsWrite = "rename" | "symlink" | "remove";
			/** One filesystem write, matched by the path it creates or removes. */
			interface Step {
				name: string;
				write: FsWrite;
				at: (file: string) => boolean;
			}

			const renamedLink = () => path.join(path.dirname(link), RENAMED);
			const runtimeLinks = (runtimeRoot: string) => fs.readdirSync(path.join(runtimeRoot, "node_modules")).sort();
			// Every write that publishes the rename in the user scope.
			const userSteps: Step[] = [
				{ name: "linking the new name", write: "symlink", at: file => file === renamedLink() },
				{ name: "writing the runtime lock", write: "rename", at: file => file === lockPath },
				{ name: "removing the old name", write: "remove", at: file => file === link },
				{ name: "writing the registry", write: "rename", at: file => file === registryPath },
			];
			const steps: Step[] = [
				{ name: "publishing the cache copy", write: "rename", at: file => path.dirname(file) === cacheDir },
				...userSteps,
			];

			async function keepRuntimeState(): Promise<void> {
				const config = await lock();
				const state = config.plugins[PLUGIN];
				if (!state) throw new Error("The installed plugin must have a runtime lock entry");
				config.plugins[PLUGIN] = { ...state, enabledFeatures: FEATURES };
				config.settings[PLUGIN] = SETTINGS;
				put(lockPath, config);
			}

			function renameSource(): void {
				put(path.join(sourcePlugin, "package.json"), {
					name: RENAMED,
					version: VERSION,
					omp: { extensions: ["./extension.ts"] },
				});
				put(
					path.join(sourcePlugin, "extension.ts"),
					`export default pi => pi.registerCommand(${JSON.stringify(RENAMED_COMMAND)}, { handler: async () => {} });\n`,
				);
			}

			/** Run `operation`, stopping it with an error right after `step` completes. */
			async function stopAfter(step: Step, operation: () => Promise<unknown>): Promise<void> {
				const check = (write: FsWrite, file: fs.PathLike) => {
					if (write === step.write && typeof file === "string" && step.at(file)) throw new Error(INTERRUPTION);
				};
				// The runtime lock goes through `fs.promises`; the other writes through `node:fs/promises`.
				const spies = [fsp, fs.promises].flatMap(api => {
					const { rename, symlink, unlink, rm } = api;
					return [
						spyOn(api, "rename").mockImplementation(async (from, to) => {
							await rename(from, to);
							check("rename", to);
						}),
						spyOn(api, "symlink").mockImplementation(async (target, file, type) => {
							await symlink(target, file, type);
							check("symlink", file);
						}),
						spyOn(api, "unlink").mockImplementation(async file => {
							await unlink(file);
							check("remove", file);
						}),
						spyOn(api, "rm").mockImplementation(async (file, options) => {
							await rm(file, options);
							check("remove", file);
						}),
					];
				});
				try {
					await expect(operation()).rejects.toThrow(INTERRUPTION);
				} finally {
					for (const spy of spies) spy.mockRestore();
				}
			}

			async function expectOneLoadedCopy(): Promise<void> {
				const loaded = await loadCommands();
				expect(loaded.errors).toEqual([]);
				// Either the old copy or the new copy, never neither and never both.
				expect([[COMMAND], [RENAMED_COMMAND]]).toContainEqual(loaded.commands);
			}

			for (const step of steps) {
				describe(`stopped after ${step.name}`, () => {
					beforeEach(async () => {
						await keepRuntimeState();
						renameSource();
					});

					it("stays loadable, and a retry completes the rename", async () => {
						await stopAfter(step, () => install(true));
						await expectOneLoadedCopy();
						// A dry-run install raises the same errors as the install itself.
						await manager.validateInstallPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });

						const retried = await install(true);

						expectRuntimeLink(renamedLink(), retried.installPath);
						const config = await lock();
						expect({
							links: runtimeLinks(path.dirname(lockPath)),
							lockKeys: Object.keys(config.plugins),
							enabled: config.plugins[RENAMED]?.enabled,
							enabledFeatures: config.plugins[RENAMED]?.enabledFeatures,
							settings: config.settings,
							registered: (await registered())?.map(entry => entry.installPath),
							loaded: await loadCommands(),
						}).toEqual({
							links: [RENAMED],
							lockKeys: [RENAMED],
							enabled: true,
							enabledFeatures: FEATURES,
							settings: { [RENAMED]: SETTINGS },
							registered: [retried.installPath],
							loaded: { commands: [RENAMED_COMMAND], errors: [] },
						});
					});

					it("keeps a disabled plugin disabled through the retry", async () => {
						await manager.setPluginEnabled(PLUGIN_ID, false, "user");
						await stopAfter(step, () => install(true));
						expect((await loadCommands()).commands).toEqual([]);

						await install(true);

						const config = await lock();
						expect({
							links: runtimeLinks(path.dirname(lockPath)),
							lockKeys: Object.keys(config.plugins),
							enabled: config.plugins[RENAMED]?.enabled,
							registeredEnabled: (await registered())?.map(entry => entry.enabled),
							commands: (await loadCommands()).commands,
						}).toEqual({
							links: [RENAMED],
							lockKeys: [RENAMED],
							enabled: false,
							registeredEnabled: [false],
							commands: [],
						});
					});

					it("lets an uninstall leave nothing loadable", async () => {
						await stopAfter(step, () => install(true));

						await manager.uninstallPlugin(PLUGIN_ID, "user");

						const config = await lock();
						expect({
							commands: (await loadCommands()).commands,
							lockKeys: Object.keys(config.plugins),
							settings: config.settings,
						}).toEqual({ commands: [], lockKeys: [], settings: {} });
						expect(await registered()).toBeUndefined();
					});

					it("lets a disable take effect", async () => {
						await stopAfter(step, () => install(true));

						await manager.setPluginEnabled(PLUGIN_ID, false, "user");

						expect((await loadCommands()).commands).toEqual([]);
					});
				});
			}

			for (const step of userSteps) {
				it(`keeps the peer user scope loadable when a project rename stops after ${step.name}`, async () => {
					const projectRoot = path.join(root, "peer-project");
					const project = new MarketplaceManager({
						...options,
						projectInstalledRegistryPath: path.join(projectRoot, "installed_plugins.json"),
					});
					const installProject = (force: boolean) =>
						project.installPlugin(PLUGIN, MARKETPLACE, { force, scope: "project" });
					// The user install follows the project's copy of the same version.
					const shared = await installProject(false);
					expectRuntimeLink(link, shared.installPath);
					await keepRuntimeState();
					renameSource();

					await stopAfter(step, () => installProject(true));
					await expectOneLoadedCopy();

					const retried = await installProject(true);

					const config = await lock();
					expect({
						userLinks: runtimeLinks(path.dirname(lockPath)),
						projectLinks: runtimeLinks(projectRoot),
						userLockKeys: Object.keys(config.plugins),
						projectLockKeys: Object.keys(
							(await Bun.file(path.join(projectRoot, "omp-plugins.lock.json")).json()).plugins,
						),
						enabled: config.plugins[RENAMED]?.enabled,
						enabledFeatures: config.plugins[RENAMED]?.enabledFeatures,
						settings: config.settings,
						registered: (await registered())?.map(entry => entry.installPath),
						loaded: await loadCommands(),
					}).toEqual({
						userLinks: [RENAMED],
						projectLinks: [RENAMED],
						userLockKeys: [RENAMED],
						projectLockKeys: [RENAMED],
						enabled: true,
						enabledFeatures: FEATURES,
						settings: { [RENAMED]: SETTINGS },
						registered: [retried.installPath],
						loaded: { commands: [RENAMED_COMMAND], errors: [] },
					});
					expectRuntimeLink(renamedLink(), retried.installPath);
				});
			}

			it("replaces a link under the new name to a directory outside the plugin cache", async () => {
				renameSource();
				const unrelated = path.join(root, "local");
				put(path.join(unrelated, "package.json"), { name: RENAMED, version: VERSION });
				fs.symlinkSync(unrelated, renamedLink(), process.platform === "win32" ? "junction" : "dir");

				const replacement = await install(true);

				expectRuntimeLink(renamedLink(), replacement.installPath);
				expect({
					links: runtimeLinks(path.dirname(lockPath)),
					lockKeys: Object.keys((await lock()).plugins),
					registered: (await registered())?.map(entry => entry.installPath),
					loaded: await loadCommands(),
					checkout: (await Bun.file(path.join(unrelated, "package.json")).json()).name,
				}).toEqual({
					links: [RENAMED],
					lockKeys: [RENAMED],
					registered: [replacement.installPath],
					loaded: { commands: [RENAMED_COMMAND], errors: [] },
					checkout: RENAMED,
				});
			});

			it("renames the link and lock key of a project on the same version this session does not run in", async () => {
				const project = path.join(root, "renamed-project");
				await projectManager(project).installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
				renameSource();

				const replacement = await install(true);

				const projectPlugins = path.join(project, ".omp", "plugins");
				const projectLock: PluginRuntimeConfig = await Bun.file(
					path.join(projectPlugins, "omp-plugins.lock.json"),
				).json();
				expect({
					links: runtimeLinks(projectPlugins),
					lockKeys: Object.keys(projectLock.plugins),
					loaded: await loadCommands(project),
				}).toEqual({
					links: [RENAMED],
					lockKeys: [RENAMED],
					loaded: { commands: [RENAMED_COMMAND], errors: [] },
				});
				expectRuntimeLink(path.join(projectPlugins, "node_modules", RENAMED), replacement.installPath);
			});

			// A case-only rename takes no name another plugin could hold: the names compare without case.
			it.skipIf(RENAMED.toLowerCase() === PLUGIN)(
				"completes when another plugin in the active project has the new package name",
				async () => {
					const projectRoot = path.join(root, "occupied-project");
					const projectRegistryPath = path.join(projectRoot, ".omp", "plugins", "installed_plugins.json");
					const active = new MarketplaceManager({ ...options, projectInstalledRegistryPath: projectRegistryPath });
					const shared = await active.installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
					const other = path.join(root, "other-plugin");
					put(path.join(other, "package.json"), { name: RENAMED, version: VERSION });
					const projectRegistry = await readInstalledPluginsRegistry(projectRegistryPath);
					projectRegistry.plugins["other-plugin@other-market"] = [{ ...shared, installPath: other }];
					await writeInstalledPluginsRegistry(projectRegistryPath, projectRegistry);
					renameSource();

					const replacement = await active.installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });

					expect({ user: await loadCommands(), project: await loadCommands(projectRoot) }).toEqual({
						user: { commands: [RENAMED_COMMAND], errors: [] },
						project: { commands: [RENAMED_COMMAND], errors: [] },
					});
					expectRuntimeLink(renamedLink(), replacement.installPath);
				},
			);

			it("lets an uninstall after a rename stopped before its lock write remove the new link and its copy", async () => {
				renameSource();
				// The first user step links the new name; the lock does not name it yet.
				await stopAfter(userSteps[0], () => install(true));
				expect(runtimeLinks(path.dirname(lockPath))).toEqual([PLUGIN, RENAMED].sort());

				await manager.uninstallPlugin(PLUGIN_ID, "user");

				const modules = path.dirname(link);
				expect({ links: exists(modules) ? fs.readdirSync(modules) : [], cache: cacheEntries() }).toEqual({
					links: [],
					cache: [],
				});
			});

			/**
			 * The writes that publish the rename in the runtime root `plugins`, in their order. A scope
			 * that follows another scope's install first points its old name at the new copy.
			 */
			function scopeSteps(scope: string, plugins: () => string, role: "target" | "follower"): Step[] {
				const oldName = (file: string) => file === path.join(plugins(), "node_modules", PLUGIN);
				const steps: Step[] = [
					{
						name: `linking the ${scope}'s new name`,
						write: "symlink",
						at: file => file === path.join(plugins(), "node_modules", RENAMED),
					},
					{
						name: `writing the ${scope}'s runtime lock`,
						write: "rename",
						at: file => file === path.join(plugins(), "omp-plugins.lock.json"),
					},
					{ name: `removing the ${scope}'s old name`, write: "remove", at: oldName },
					{
						name: `writing the ${scope}'s registry`,
						write: "rename",
						at: file => file === path.join(plugins(), "installed_plugins.json"),
					},
				];
				if (role === "target") return steps;
				return [
					{ name: `pointing the ${scope}'s old name at the new copy`, write: "rename", at: oldName },
					...steps,
				];
			}

			const sharingProject = () => path.join(root, "sharing-project");
			const sharingPlugins = () => path.join(sharingProject(), ".omp", "plugins");
			const userPlugins = () => path.dirname(lockPath);
			const sharedSteps: Array<["user" | "project", Step]> = [
				...[...scopeSteps("project", sharingPlugins, "follower"), ...scopeSteps("user", userPlugins, "target")].map(
					step => ["user", step] as ["user", Step],
				),
				...[...scopeSteps("user", userPlugins, "follower"), ...scopeSteps("project", sharingPlugins, "target")].map(
					step => ["project", step] as ["project", Step],
				),
			];
			for (const [target, step] of sharedSteps) {
				it(`loads one copy in and outside a project on the same copy when a ${target} rename stops after ${step.name}`, async () => {
					const project = projectManager(sharingProject());
					const reinstall = () =>
						(target === "user" ? manager : project).installPlugin(PLUGIN, MARKETPLACE, {
							force: true,
							scope: target,
						});
					// The user install follows the project's copy of the same version.
					const shared = await project.installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
					expectRuntimeLink(link, shared.installPath);
					expectRuntimeLink(path.join(sharingPlugins(), "node_modules", PLUGIN), shared.installPath);
					renameSource();

					await stopAfter(step, reinstall);
					for (const at of [cwd, sharingProject()]) {
						const loaded = await loadCommands(at);
						expect(loaded.errors).toEqual([]);
						// Either the old copy or the new copy, never neither and never both.
						expect([[COMMAND], [RENAMED_COMMAND]]).toContainEqual(loaded.commands);
					}

					const retried = await reinstall();

					expect({
						userLinks: runtimeLinks(userPlugins()),
						projectLinks: runtimeLinks(sharingPlugins()),
						outside: await loadCommands(),
						inside: await loadCommands(sharingProject()),
					}).toEqual({
						userLinks: [RENAMED],
						projectLinks: [RENAMED],
						outside: { commands: [RENAMED_COMMAND], errors: [] },
						inside: { commands: [RENAMED_COMMAND], errors: [] },
					});
					expectRuntimeLink(renamedLink(), retried.installPath);
					expectRuntimeLink(path.join(sharingPlugins(), "node_modules", RENAMED), retried.installPath);
				});
			}
		});
	}
});
