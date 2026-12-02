/** Project-scope registry anchoring rules and project-over-user shadowing in listClaudePluginRoots. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	clearClaudePluginRootsCache,
	listClaudePluginRoots,
	resolveActiveProjectRegistryPath,
	resolveOrDefaultProjectRegistryPath,
} from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { getEnabledPlugins } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import type { InstalledPluginEntry } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { writeInstalledPluginsRegistry } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/manager";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";

function makeEntry(installPath: string, scope: InstalledPluginEntry["scope"] = "user"): InstalledPluginEntry {
	const at = "2025-01-01T00:00:00.000Z";
	return { scope, installPath, version: "1.0.0", installedAt: at, lastUpdated: at };
}

/** `<anchor>/.omp/plugins/installed_plugins.json`. */
function registryAt(anchor: string): string {
	return path.join(anchor, ".omp", "plugins", "installed_plugins.json");
}

function writeUserRegistry(registryPath: string, installPath: string): Promise<void> {
	return writeInstalledPluginsRegistry(registryPath, {
		version: 2,
		plugins: { "sample@local": [makeEntry(installPath)] },
	});
}

describe("project registry resolution", () => {
	let tmpDir: string;
	let originalConfigDir: string | undefined;
	const at = (...parts: string[]) => path.join(tmpDir, ...parts);
	const mkdirs = (...dirs: string[]) => {
		for (const dir of dirs) fs.mkdirSync(at(dir), { recursive: true });
	};
	const mockHome = (home = at("isolated-home")) => vi.spyOn(os, "homedir").mockReturnValue(home);

	beforeEach(() => {
		originalConfigDir = process.env.PI_CONFIG_DIR;
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-proj-scope-"));
	});

	afterEach(() => {
		clearClaudePluginRootsCache();
		vi.restoreAllMocks();
		restoreEnvValue("PI_CONFIG_DIR", originalConfigDir);
		removeSyncWithRetries(tmpDir);
	});

	// [name, dirs, cwd, expected anchor, mocked os.tmpdir()]; every row is full-length so Bun never passes `done`.
	it.each<[string, string[], string, string | null, string | null]>([
		["walk-up stops at the nearest .omp/", [".omp", "sub/.omp"], "sub/nested", "sub", null],
		["falls back to the .git root without .omp/", [".git"], "sub", "", null],
		["prefers a plain ancestor .omp above the git root", [".omp", "project/.git"], "project", "", null],
		["ignores a temp root's .omp/plugins", ["tmp/.omp/plugins"], "tmp/scratch/work", null, "tmp"],
		["ignores a temp root's .git", ["tmp/.git"], "tmp/scratch/work", null, "tmp"],
		["finds a project's .omp below the temp root", ["tmp/project/.omp"], "tmp/project/sub", "tmp/project", "tmp"],
	])("%s", async (_name, dirs, cwd, anchor, tmp) => {
		mkdirs(...dirs, cwd);
		if (tmp) vi.spyOn(os, "tmpdir").mockReturnValue(at(tmp));
		mockHome();

		const expected = anchor === null ? null : registryAt(at(anchor));
		expect(await resolveActiveProjectRegistryPath(at(cwd))).toBe(expected);
		// Canonical: the anchor itself resolves to the same registry as any directory below it.
		if (anchor !== null) expect(await resolveActiveProjectRegistryPath(at(anchor))).toBe(expected);
	});

	it("returns null without an anchor up to the filesystem root, and never treats ~/.git as one", async () => {
		expect(await resolveActiveProjectRegistryPath(path.sep)).toBeNull();
		mkdirs("home/.git", "home/work");
		mockHome(at("home"));
		expect(await resolveActiveProjectRegistryPath(at("home", "work"))).toBeNull();
	});

	it("does not create a default project registry at an aliased temporary root", async () => {
		mkdirs("tmp/.omp");
		fs.symlinkSync(at("tmp"), at("tmp-link"), "dir");
		vi.spyOn(os, "tmpdir").mockReturnValue(`${at("tmp-link")}${path.sep}`);
		mockHome();

		expect(await resolveActiveProjectRegistryPath(at("tmp", "scratch"))).toBeNull();
		expect(await resolveOrDefaultProjectRegistryPath(at("tmp"))).toBeUndefined();
	});

	it.each(["TMPDIR", "TMP", "TEMP"])("uses %s and its aliases as project discovery ceilings", async key => {
		const original = process.env[key];
		const tempRoot = path.join(tmpDir, "shared-temp");
		const alias = path.join(tmpDir, "shared-temp-link");
		fs.mkdirSync(path.join(tempRoot, ".omp", "plugins"), { recursive: true });
		fs.mkdirSync(path.join(tempRoot, ".git"));
		fs.mkdirSync(path.join(tempRoot, "scratch"));
		fs.symlinkSync(tempRoot, alias, "junction");
		vi.spyOn(os, "tmpdir").mockReturnValue(tmpDir);
		vi.spyOn(os, "homedir").mockReturnValue(path.join(tmpDir, "home"));
		process.env[key] = alias;
		try {
			for (const root of [tempRoot, alias]) {
				expect(await resolveActiveProjectRegistryPath(path.join(root, "scratch"))).toBeNull();
				expect(await resolveOrDefaultProjectRegistryPath(root)).toBeUndefined();
			}

			const project = path.join(alias, "project");
			fs.mkdirSync(path.join(project, ".omp"), { recursive: true });
			expect(await resolveActiveProjectRegistryPath(project)).toBe(
				path.join(project, ".omp", "plugins", "installed_plugins.json"),
			);
		} finally {
			restoreEnvValue(key, original);
		}
	});

	it.skipIf(process.platform === "win32").each(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"])(
		"does not create a project registry at the shared %s root even with another tmpdir",
		async root => {
			vi.spyOn(os, "tmpdir").mockReturnValue(tmpDir);
			mockHome();
			expect(await resolveOrDefaultProjectRegistryPath(root)).toBeUndefined();
		},
	);

	it.each([true, false])("skips another account's inactive .omp/agent root (cwd git anchor: %p)", async hasGit => {
		const cwd = at("other-user", "work", "project");
		mkdirs(
			"other-user/.omp/agent",
			"other-user/.omp/plugins",
			hasGit ? "other-user/work/project/.git" : "other-user/work/project",
		);
		vi.spyOn(os, "tmpdir").mockReturnValue(tmpDir);
		mockHome();
		vi.spyOn(piUtils, "getAgentDir").mockReturnValue(at("isolated-agent"));

		expect(await resolveActiveProjectRegistryPath(cwd)).toBe(hasGit ? registryAt(cwd) : null);
		expect(await resolveOrDefaultProjectRegistryPath(at("other-user"))).toBeUndefined();
	});

	it("keeps an active repo-local .omp/agent directory in project scope", async () => {
		mkdirs("project/.omp/agent");
		mockHome();
		vi.spyOn(piUtils, "getAgentDir").mockReturnValue(`${at("project", ".omp", "agent")}${path.sep}`);

		expect(await resolveActiveProjectRegistryPath(at("project"))).toBe(registryAt(at("project")));
		expect(await resolveOrDefaultProjectRegistryPath(at("project"))).toBe(registryAt(at("project")));
	});

	it.each([".", "nested"])("keeps .omp/agent at or below a git root (%s) in project scope", async subdir => {
		const anchor = at("project", subdir);
		const cwd = path.join(anchor, "work");
		const home = at("isolated-home");
		const pluginsDir = path.join(anchor, ".omp", "plugins");
		const pluginDir = path.join(pluginsDir, "node_modules", "omp-project-agent");
		mkdirs("project/.git", path.join("project", subdir, ".omp", "agent"), path.relative(tmpDir, cwd));
		await Bun.write(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({ dependencies: { "omp-project-agent": "*" } }),
		);
		await Bun.write(
			path.join(pluginDir, "package.json"),
			JSON.stringify({ name: "omp-project-agent", version: "1.0.0", omp: { tools: "tools" } }),
		);
		mockHome(home);
		vi.spyOn(piUtils, "getAgentDir").mockReturnValue(path.join(home, ".omp", "agent"));

		expect(await resolveActiveProjectRegistryPath(cwd)).toBe(registryAt(anchor));
		expect(await resolveOrDefaultProjectRegistryPath(anchor)).toBe(registryAt(anchor));
		const plugins = await getEnabledPlugins(cwd, { home });
		expect(plugins.map(plugin => [plugin.name, plugin.scope, plugin.path])).toEqual([
			["omp-project-agent", "project", pluginDir],
		]);
	});

	it("keeps a user plugin in user scope with trailing-slash or symlinked home", async () => {
		const home = at("home");
		const cwd = path.join(home, "work");
		const registryPath = registryAt(home);
		mkdirs("home/work");
		fs.symlinkSync(home, at("home-link"), "dir");
		await writeUserRegistry(registryPath, at("sample"));

		for (const alias of [`${home}${path.sep}`, at("home-link")]) {
			mockHome(alias);
			expect(await resolveActiveProjectRegistryPath(cwd)).toBeNull();
			const manager = new MarketplaceManager({
				marketplacesRegistryPath: path.join(home, ".omp", "plugins", "marketplaces.json"),
				installedRegistryPath: registryPath,
				projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(cwd),
				marketplacesCacheDir: at("marketplaces"),
				pluginsCacheDir: at("plugins"),
			});
			expect((await manager.listInstalledPlugins()).map(({ scope }) => scope)).toEqual(["user"]);
			await manager.uninstallPlugin("sample@local", undefined, { dryRun: true });
			expect(await resolveOrDefaultProjectRegistryPath(home)).toBeUndefined();
		}
	});

	it("does not use an aliased relocated user config as a project registry even at a git root", async () => {
		const userConfigDir = path.join(".config", "omp");
		restoreEnvValue("PI_CONFIG_DIR", userConfigDir);
		mkdirs(path.join("home", userConfigDir), "home/work/.git");
		fs.symlinkSync(at("home", userConfigDir), at("home", "work", ".omp"), "dir");
		mockHome(at("home"));

		expect(await resolveActiveProjectRegistryPath(at("home", "work"))).toBeNull();
		expect(await resolveOrDefaultProjectRegistryPath(at("home", "work"))).toBeUndefined();
	});

	it("defaults a fresh directory's project registry to .omp with a relocated user root", async () => {
		mkdirs("fresh");
		restoreEnvValue("PI_CONFIG_DIR", path.join(".config", "omp"));
		vi.spyOn(os, "tmpdir").mockReturnValue(tmpDir);
		mockHome();

		expect(await resolveActiveProjectRegistryPath(at("fresh"))).toBeNull();
		expect(await resolveOrDefaultProjectRegistryPath(at("fresh"))).toBe(registryAt(at("fresh")));
	});

	it("keeps reading a registry an older build wrote under the relocated config dir until .omp has one", async () => {
		const project = at("legacy-project");
		const userConfigDir = path.join(".config", "omp");
		mkdirs("legacy-project/.git");
		restoreEnvValue("PI_CONFIG_DIR", userConfigDir);
		mockHome();
		const legacy = path.join(project, userConfigDir, "plugins", "installed_plugins.json");
		await writeInstalledPluginsRegistry(legacy, { version: 2, plugins: {} });

		expect(await resolveActiveProjectRegistryPath(project)).toBe(legacy);
		expect(await resolveOrDefaultProjectRegistryPath(project)).toBe(legacy);

		await writeInstalledPluginsRegistry(registryAt(project), { version: 2, plugins: {} });
		expect(await resolveActiveProjectRegistryPath(project)).toBe(registryAt(project));
	});

	it("keeps a custom-home plugin in user scope during discovery", async () => {
		const home = at("sdk-home");
		const userConfigDir = path.join(".config", "omp");
		restoreEnvValue("PI_CONFIG_DIR", userConfigDir);
		mkdirs("sdk-home/work");
		await writeUserRegistry(path.join(home, userConfigDir, "plugins", "installed_plugins.json"), at("sample"));

		const { roots } = await listClaudePluginRoots(home, path.join(home, "work"));
		expect(roots.filter(root => root.id === "sample@local").map(root => root.scope)).toEqual(["user"]);
	});

	it("listClaudePluginRoots lets a project entry shadow the user entry with the same plugin ID", async () => {
		const home = at("shadow-home");
		const project = at("shadow-project");
		mkdirs("shadow-project/.omp/plugins");
		const pluginId = "shared-plugin@test-mkt";
		await writeInstalledPluginsRegistry(registryAt(home), {
			version: 2,
			plugins: { [pluginId]: [makeEntry("/user/install/shared-plugin")] },
		});
		await writeInstalledPluginsRegistry(registryAt(project), {
			version: 2,
			plugins: { [pluginId]: [makeEntry("/project/install/shared-plugin", "project")] },
		});

		const { roots } = await listClaudePluginRoots(home, project);
		expect(roots.filter(root => root.id === pluginId).map(root => [root.path, root.scope])).toEqual([
			["/project/install/shared-plugin", "project"],
		]);
	});
});
