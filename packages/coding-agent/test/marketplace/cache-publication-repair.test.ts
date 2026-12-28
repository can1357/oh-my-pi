import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getEnabledPlugins } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";

let fixture: TempDir;
let manager: MarketplaceManager;
let cache: string;
let key: string;
let manifest: string;
let registry: string;
const pluginId = "p@repair-market";

function marketplaceOptions(projectInstalledRegistryPath?: string) {
	return {
		marketplacesRegistryPath: fixture.join("marketplaces.json"),
		installedRegistryPath: registry,
		projectInstalledRegistryPath,
		marketplacesCacheDir: fixture.join("cache", "marketplaces"),
		pluginsCacheDir: cache,
	};
}

async function killAtRename(
	operation: "reinstall" | "project-install" | "upgrade" | "uninstall",
	destination: string,
	options: {
		phase?: "before" | "after";
		project?: string;
	} = {},
) {
	const module = path.resolve(import.meta.dir, "../../src/extensibility/plugins/marketplace/manager.ts");
	const code = `
		import { spyOn } from "bun:test";
		import * as fs from "node:fs/promises";
		import { promises } from "node:fs";
		import { MarketplaceManager } from ${JSON.stringify(module)};
		const manager = new MarketplaceManager(${JSON.stringify(marketplaceOptions(options.project))});
		const stop = () => process.kill(process.pid, "SIGKILL");
		for (const [api, rename] of [[fs, fs.rename], [promises, promises.rename]]) {
			spyOn(api, "rename").mockImplementation(async (from, to) => {
				if (to === ${JSON.stringify(destination)} && ${options.phase === "before"}) stop();
				await rename(from, to);
				if (to === ${JSON.stringify(destination)}) stop();
			});
		}
		switch (${JSON.stringify(operation)}) {
			case "reinstall": await manager.installPlugin("p", "repair-market", { force: true }); break;
			case "project-install": await manager.installPlugin("p", "repair-market", { scope: "project" }); break;
			case "upgrade": await manager.upgradePlugin("p@repair-market"); break;
			case "uninstall": await manager.uninstallPlugin("p@repair-market", "project"); break;
		}
		throw new Error("Writer missed the requested rename");
	`;
	const child = Bun.spawn([process.execPath, "--no-env-file", "-e", code], {
		cwd: import.meta.dir,
		stdout: "ignore",
		stderr: "pipe",
		timeout: 15_000,
	});
	const [, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	expect({ signal: child.signalCode, stderr }).toEqual({ signal: "SIGKILL", stderr: "" });
}

beforeEach(async () => {
	fixture = TempDir.createSync("omp-publication-repair-");
	cache = fixture.join("cache", "plugins");
	key = path.join(cache, "repair-market___p___1.0.0");
	manifest = fixture.join("market", "p", "package.json");
	registry = fixture.join("installed_plugins.json");
	manager = new MarketplaceManager(marketplaceOptions());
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

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"bounds generations while an indexed project registry is unreadable",
	async () => {
		const project = fixture.join("project", "installed_plugins.json");
		await new MarketplaceManager(marketplaceOptions(project)).installPlugin("p", "repair-market", {
			scope: "project",
		});
		await fs.chmod(project, 0o000);
		try {
			await expect(fs.readFile(project)).rejects.toMatchObject({ code: "EACCES" });
			for (const mark of ["third", "fourth", "fifth"]) {
				// A day passes between reinstalls, so only the current and previous copies must stay.
				const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
				for (const name of await fs.readdir(cache)) {
					if (name.startsWith("repair-market___p___1.0.0@")) {
						await fs.utimes(path.join(cache, name), twoDaysAgo, twoDaysAgo);
					}
				}
				await Bun.write(manifest, JSON.stringify({ name: "p", version: "1.0.0", mark }));
				await manager.installPlugin("p", "repair-market", { force: true });
				const copies = (await fs.readdir(cache, { withFileTypes: true })).filter(
					entry => entry.isDirectory() && entry.name.startsWith("repair-market___p___1.0.0@"),
				);
				expect(copies).toHaveLength(2);
				const marks = await Promise.all(
					copies.map(async entry => (await Bun.file(path.join(cache, entry.name, "package.json")).json()).mark),
				);
				expect(marks).toContain(mark);
			}
		} finally {
			await fs.chmod(project, 0o600);
		}
	},
);

test.skipIf(process.platform === "win32").each([
	{ phase: "before" as const, expected: "old", expectedLive: "second" },
	{ phase: "after" as const, expected: "second", expectedLive: "third" },
])(
	"retains the correct previous import when a writer stops $phase the cache swap",
	async ({ phase, expected, expectedLive }) => {
		const source = path.dirname(manifest);
		const entry = `export const late = () => import("./late.ts");`;
		await Bun.write(path.join(source, "entry.ts"), entry);
		await Bun.write(path.join(source, "late.ts"), 'export default "old"');
		await manager.installPlugin("p", "repair-market", { force: true });
		const original = await fs.realpath(key);
		const originalSession = await import(path.join(original, "entry.ts"));
		await Bun.write(manifest, '{"name":"p","version":"1.0.0","mark":"second"}');
		await Bun.write(path.join(source, "late.ts"), 'export default "second"');
		await manager.installPlugin("p", "repair-market", { force: true });
		const previous = await fs.realpath(key);
		const previousSession = await import(path.join(previous, "entry.ts"));
		await Bun.write(manifest, '{"name":"p","version":"1.0.0","mark":"third"}');
		await Bun.write(path.join(source, "late.ts"), 'export default "third"');
		await killAtRename("reinstall", key, { phase });
		expect(await Bun.file(path.join(key, "package.json")).json()).toMatchObject({ mark: expectedLive });
		await manager.checkPluginCache("fix");
		const session = phase === "before" ? originalSession : previousSession;
		expect((await session.late()).default).toBe(expected);
		// Every copy replaced less than a day ago stays: the initial, original, second and third copies.
		expect((await fs.readdir(cache)).filter(name => name.startsWith("repair-market___p___1.0.0@"))).toHaveLength(4);
		expect(await Bun.file(path.join(original, "entry.ts")).exists()).toBe(true);
	},
);

test.skipIf(process.platform === "win32")(
	"reclaims a published upgrade that never took over the runtime link",
	async () => {
		const upgradeKey = path.join(cache, "repair-market___p___2.0.0");
		const runtime = fixture.join("node_modules", "p");
		await Bun.write(manifest, '{"name":"p","version":"2.0.0"}');
		await Bun.write(path.join(path.dirname(manifest), "plugin.json"), '{"name":"p","version":"2.0.0"}');
		await killAtRename("upgrade", runtime, { phase: "before" });
		expect(await Bun.file(path.join(upgradeKey, "package.json")).exists()).toBe(true);
		expect(await Bun.file(path.join(runtime, "package.json")).json()).toMatchObject({ version: "1.0.0" });
		expect((await fs.readdir(cache)).some(name => /^\.stage-repair-market___p___2\.0\.0-.*\.lock$/.test(name))).toBe(
			true,
		);
		await manager.checkPluginCache("fix");
		expect(await Bun.file(path.join(runtime, "package.json")).json()).toMatchObject({ version: "1.0.0" });
		expect((await fs.readdir(cache)).filter(name => name.includes("repair-market___p___2.0.0"))).toEqual([]);
		await manager.uninstallPlugin(pluginId);
		expect((await fs.readdir(cache)).filter(name => name.includes("repair-market___p___"))).toEqual([]);
	},
);

test.skipIf(process.platform === "win32")(
	"keeps a published upgrade that took over the runtime link until uninstall",
	async () => {
		const runtime = fixture.join("node_modules", "p");
		await Bun.write(manifest, '{"name":"p","version":"2.0.0"}');
		await Bun.write(path.join(path.dirname(manifest), "plugin.json"), '{"name":"p","version":"2.0.0"}');
		await killAtRename("upgrade", runtime);
		expect((await Bun.file(registry).json()).plugins["p@repair-market"][0].version).toBe("1.0.0");
		expect(await Bun.file(path.join(runtime, "package.json")).json()).toMatchObject({ version: "2.0.0" });
		await manager.checkPluginCache("fix");
		expect(await Bun.file(path.join(runtime, "package.json")).json()).toMatchObject({ version: "2.0.0" });
		await manager.uninstallPlugin(pluginId);
		expect((await fs.readdir(cache)).filter(name => name.includes("repair-market___p___"))).toEqual([]);
	},
);

test.skipIf(process.platform === "win32")(
	"a project uninstall retry preserves the new owner's link, lock and settings",
	async () => {
		const project = fixture.join("project");
		const plugins = path.join(project, ".omp", "plugins");
		const projectRegistry = path.join(plugins, "installed_plugins.json");
		const projectLock = path.join(plugins, "omp-plugins.lock.json");
		const projectManager = new MarketplaceManager(marketplaceOptions(projectRegistry));
		await projectManager.installPlugin("p", "repair-market", { scope: "project" });
		await killAtRename("uninstall", projectLock, { project: projectRegistry });
		expect(Object.keys((await Bun.file(projectRegistry).json()).plugins)).toEqual(["p@repair-market"]);
		await Bun.write(manifest, '{"name":"p-renamed","version":"1.0.0"}');
		await manager.installPlugin("p", "repair-market", { force: true });
		await Bun.write(
			fixture.join("market", "q", "package.json"),
			'{"name":"p","version":"1.0.0","omp":{"extensions":["extension.ts"]}}',
		);
		await Bun.write(fixture.join("market", "q", "extension.ts"), "export default () => {};");
		await projectManager.installPlugin("q", "repair-market", { scope: "project" });
		const lock = await Bun.file(projectLock).json();
		lock.settings.p = { greeting: "owned by q" };
		await Bun.write(projectLock, JSON.stringify(lock));
		await projectManager.uninstallPlugin("p@repair-market", "project");
		expect((await Bun.file(projectLock).json()).settings).toEqual({ p: { greeting: "owned by q" } });
		expect(Object.keys((await Bun.file(projectLock).json()).plugins)).toEqual(["p"]);
		expect(await fs.readlink(path.join(plugins, "node_modules", "p"))).toBe(
			path.join(cache, "repair-market___q___1.0.0"),
		);
		expect((await getEnabledPlugins(project, { home: fixture.join("home") })).map(plugin => plugin.name)).toEqual([
			"p",
		]);
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["1.0.0.previous-42", "1.0.0.staging-42"])(
	"keeps a legacy directory for registered version %s and reclaims it on uninstall",
	async version => {
		const project = fixture.join("project", "installed_plugins.json");
		const projectManager = new MarketplaceManager(marketplaceOptions(project));
		await Bun.write(path.join(path.dirname(manifest), "plugin.json"), JSON.stringify({ name: "p", version }));
		await Bun.write(manifest, JSON.stringify({ name: "p", version }));
		const entry = await projectManager.installPlugin("p", "repair-market", { scope: "project" });
		const generation = await fs.realpath(entry.installPath);
		await fs.unlink(entry.installPath);
		await fs.rename(generation, entry.installPath);
		const manifestAt = path.join(entry.installPath, "package.json");
		expect(await Bun.file(manifestAt).exists()).toBe(true);
		await manager.setPluginEnabled("p@repair-market", false, "user");
		expect(await Bun.file(manifestAt).exists()).toBe(true);
		await fs.chmod(project, 0o000);
		try {
			await expect(fs.readFile(project)).rejects.toMatchObject({ code: "EACCES" });
			await manager.setPluginEnabled("p@repair-market", true, "user");
			expect(await Bun.file(manifestAt).exists()).toBe(true);
		} finally {
			await fs.chmod(project, 0o600);
		}
		await projectManager.uninstallPlugin("p@repair-market", "project");
		expect(await Bun.file(manifestAt).exists()).toBe(false);
	},
);

test.skipIf(process.platform === "win32")(
	"keeps a version a moved project uses when the user's first install stops before registering",
	async () => {
		const projectManager = new MarketplaceManager(
			marketplaceOptions(fixture.join("project", "installed_plugins.json")),
		);
		await projectManager.installPlugin("p", "repair-market", { scope: "project" });
		await manager.uninstallPlugin(pluginId);
		await fs.rename(fixture.join("project"), fixture.join("moved"));
		expect((await Bun.file(registry).json()).plugins).toEqual({});
		await killAtRename("reinstall", registry, { phase: "before" });
		expect((await Bun.file(registry).json()).plugins).toEqual({});
		await manager.checkPluginCache("fix");
		expect(await Bun.file(path.join(key, "package.json")).json()).toMatchObject({ name: "p", version: "1.0.0" });
	},
);

test.skipIf(process.platform === "win32")(
	"keeps a moved project's version 1.0.0.previous-42 when the user scope changes",
	async () => {
		const projectManager = new MarketplaceManager(
			marketplaceOptions(fixture.join("project", "installed_plugins.json")),
		);
		await Bun.write(path.join(path.dirname(manifest), "plugin.json"), '{"name":"p","version":"1.0.0.previous-42"}');
		await Bun.write(manifest, '{"name":"p","version":"1.0.0.previous-42"}');
		const entry = await projectManager.installPlugin("p", "repair-market", { scope: "project" });
		const generation = await fs.realpath(entry.installPath);
		await fs.unlink(entry.installPath);
		await fs.rename(generation, entry.installPath);
		await fs.rename(fixture.join("project"), fixture.join("moved"));
		await manager.setPluginEnabled(pluginId, false, "user");
		expect(
			await Bun.file(path.join(cache, "repair-market___p___1.0.0.previous-42", "package.json")).json(),
		).toMatchObject({ version: "1.0.0.previous-42" });
	},
);

test.skipIf(process.platform === "win32")(
	"keeps a moved project's version when a retry stops again after a stopped cache conversion",
	async () => {
		const projectManager = new MarketplaceManager(
			marketplaceOptions(fixture.join("project", "installed_plugins.json")),
		);
		const entry = await projectManager.installPlugin("p", "repair-market", { scope: "project" });
		await manager.uninstallPlugin(pluginId);
		const generation = await fs.realpath(entry.installPath);
		await fs.unlink(entry.installPath);
		await fs.rename(generation, entry.installPath);
		await fs.rename(fixture.join("project"), fixture.join("moved"));
		await killAtRename("reinstall", key, { phase: "before" });
		expect(await Bun.file(path.join(key, "package.json")).exists()).toBe(false);
		await killAtRename("reinstall", registry, { phase: "before" });
		expect((await Bun.file(registry).json()).plugins).toEqual({});
		expect(await Bun.file(path.join(key, "package.json")).exists()).toBe(true);
		await manager.checkPluginCache("fix");
		expect(await Bun.file(path.join(key, "package.json")).json()).toMatchObject({ name: "p", version: "1.0.0" });
	},
);

test.skipIf(process.platform === "win32")(
	"keeps a project's version when its first install stops after writing the project registry",
	async () => {
		const projectRegistry = fixture.join("project", "installed_plugins.json");
		await manager.uninstallPlugin(pluginId);
		expect(await Bun.file(path.join(key, "package.json")).exists()).toBe(false);
		await killAtRename("project-install", projectRegistry, { project: projectRegistry });
		expect(Object.keys((await Bun.file(projectRegistry).json()).plugins)).toEqual([pluginId]);
		await manager.installPlugin("q", "repair-market");
		expect(await Bun.file(path.join(key, "package.json")).json()).toMatchObject({ name: "p", version: "1.0.0" });
	},
);

test.skipIf(process.platform === "win32")(
	"keeps a moved project's upgrade when it stops after switching the runtime link",
	async () => {
		const projectManager = new MarketplaceManager(
			marketplaceOptions(fixture.join("project", "installed_plugins.json")),
		);
		const moved = fixture.join("moved");
		const runtime = path.join(moved, "node_modules", "p");
		await projectManager.installPlugin("p", "repair-market", { scope: "project" });
		await manager.uninstallPlugin(pluginId);
		await fs.rename(fixture.join("project"), moved);
		await Bun.write(manifest, '{"name":"p","version":"2.0.0"}');
		await Bun.write(path.join(path.dirname(manifest), "plugin.json"), '{"name":"p","version":"2.0.0"}');
		await killAtRename("upgrade", runtime, { project: path.join(moved, "installed_plugins.json") });
		expect((await Bun.file(path.join(moved, "installed_plugins.json")).json()).plugins[pluginId][0].version).toBe(
			"1.0.0",
		);
		expect(await Bun.file(path.join(runtime, "package.json")).json()).toMatchObject({ version: "2.0.0" });
		await manager.checkPluginCache("fix");
		expect(await Bun.file(path.join(runtime, "package.json")).json()).toMatchObject({ version: "2.0.0" });
	},
);

test.skipIf(process.platform === "win32").each(["completes", "stops after the cache swap"])(
	"keeps the copy a running session imports from when the second reinstall %s and repair runs",
	async outcome => {
		const source = path.dirname(manifest);
		await Bun.write(path.join(source, "entry.ts"), 'export const late = () => import("./late.ts");');
		await Bun.write(path.join(source, "late.ts"), 'export default "first"');
		await manager.installPlugin("p", "repair-market", { force: true });
		const first = await fs.realpath(key);
		const session = await import(path.join(first, "entry.ts"));
		// The copy was installed days ago; its day of grace starts when a reinstall replaces it.
		const threeDaysAgo = new Date(Date.now() - 72 * 60 * 60 * 1000);
		await fs.utimes(first, threeDaysAgo, threeDaysAgo);
		await Bun.write(path.join(source, "late.ts"), 'export default "second"');
		await manager.installPlugin("p", "repair-market", { force: true });
		await Bun.write(path.join(source, "late.ts"), 'export default "third"');
		if (outcome === "completes") await manager.installPlugin("p", "repair-market", { force: true });
		else await killAtRename("reinstall", key);
		await manager.checkPluginCache("fix");
		expect((await session.late()).default).toBe("first");
	},
);

test.skipIf(process.platform === "win32")(
	"removes a replaced copy once a day has passed since it stopped being current",
	async () => {
		const copies = [await fs.realpath(key)];
		for (const mark of ["second", "third", "fourth"]) {
			await Bun.write(manifest, JSON.stringify({ name: "p", version: "1.0.0", mark }));
			await manager.installPlugin("p", "repair-market", { force: true });
			copies.push(await fs.realpath(key));
		}
		const exists = () => Promise.all(copies.map(copy => Bun.file(path.join(copy, "package.json")).exists()));
		expect(await exists()).toEqual([true, true, true, true]);
		const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
		await fs.utimes(copies[0], hoursAgo(25), hoursAgo(25));
		await fs.utimes(copies[1], hoursAgo(23), hoursAgo(23));
		await fs.utimes(copies[2], hoursAgo(25), hoursAgo(25));
		await manager.checkPluginCache("fix");
		// The third copy is the previous one, which stays however long ago it was replaced.
		expect(await exists()).toEqual([false, true, true, true]);
	},
);
