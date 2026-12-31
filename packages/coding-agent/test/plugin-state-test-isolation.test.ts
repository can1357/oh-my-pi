import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { pathIsWithin, relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const managerUrl = pathToFileURL(path.join(import.meta.dir, "../src/extensibility/plugins/manager.ts")).href;
const utilsUrl = pathToFileURL(Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir)).href;
const helpersUrl = pathToFileURL(path.join(import.meta.dir, "../src/discovery/helpers.ts")).href;
const marketplaceUrl = pathToFileURL(
	path.join(import.meta.dir, "../src/extensibility/plugins/marketplace/manager.ts"),
).href;
const registryUrl = pathToFileURL(
	path.join(import.meta.dir, "../src/extensibility/plugins/marketplace/registry.ts"),
).href;
const runtimeConfigUrl = pathToFileURL(
	path.join(import.meta.dir, "../src/extensibility/plugins/runtime-config.ts"),
).href;

let root = "";

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-plugin-state-isolation-"));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Runs `source` as `file`, the test file of a `bun test` child in `root` whose HOME, the developer's
 * home for that child, is `<root>/home`, with its temp dir in `root`, and returns the JSON it printed
 * after `RESULT `.
 */
async function runChildTest<T>(file: string, source: string): Promise<T> {
	const home = path.join(root, "home");
	const tmp = path.join(root, "tmp");
	fs.mkdirSync(tmp, { recursive: true });
	fs.writeFileSync(path.join(root, file), source);
	const result = await $`${process.execPath} test ${`./${file}`}`
		.cwd(root)
		.env({
			...process.env,
			HOME: home,
			USERPROFILE: home,
			TMPDIR: tmp,
			TMP: tmp,
			TEMP: tmp,
			XDG_DATA_HOME: undefined,
			PI_CONFIG_DIR: undefined,
			PI_CODING_AGENT_DIR: undefined,
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
			PI_TEST_RUNTIME: undefined,
		})
		.quiet()
		.nothrow();
	const output = result.stdout.toString() + result.stderr.toString();
	const line = output.split("\n").find(entry => entry.startsWith("RESULT "));
	if (result.exitCode !== 0 || !line) throw new Error(output);
	return JSON.parse(line.slice("RESULT ".length));
}

/**
 * Makes the developer's `<root>/home/.omp/plugins` a link to `<root>/dotfiles/plugins`, as on a machine
 * whose plugins live in a dotfiles checkout, and returns the checkout's plugins directory.
 */
function linkDeveloperPluginsToDotfiles(): string {
	const dotfilesPlugins = path.join(root, "dotfiles", "plugins");
	fs.mkdirSync(path.join(root, "home", ".omp"), { recursive: true });
	fs.mkdirSync(dotfilesPlugins, { recursive: true });
	fs.symlinkSync(dotfilesPlugins, path.join(root, "home", ".omp", "plugins"), "junction");
	return dotfilesPlugins;
}

// A plugin test isolates PluginManager with spies on the pi-utils path functions. A body that
// outlives its test (a timeout) runs on after afterEach restored them. The child here is such
// a body: a `bun test` process writing through PluginManager with nothing mocked, under a HOME
// of its own that stands in for the developer's, which must stay untouched. As on a machine
// whose plugins live in a dotfiles checkout, its `~/.omp/plugins` is a symlink to a directory
// outside the home. Its temp dir is inside `root`, so whatever it writes there is removed with it.
// `bun test` runs a file named on its command line whatever the name, and keeps a `NODE_ENV` the
// caller set; neither may decide it.
test.each([
	["a test file", "unmocked-write.test.ts", {}],
	[
		"a test file under NODE_ENV=production",
		"unmocked-write.test.ts",
		{ NODE_ENV: "production", PI_TEST_RUNTIME: "1" },
	],
	["a file without a test suffix", "unmocked-write.ts", {}],
] as const)(
	"writes no plugin state under its HOME from %s with nothing mocked",
	async (_label, file, runnerEnv) => {
		const home = path.join(root, "home");
		const tmp = path.join(root, "tmp");
		const dotfilesPlugins = path.join(root, "dotfiles", "plugins");
		const project = path.join(root, "project");
		const sentinel = JSON.stringify({ plugins: {}, settings: { sentinel: { kept: true } } });
		fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
		fs.mkdirSync(dotfilesPlugins, { recursive: true });
		fs.writeFileSync(path.join(dotfilesPlugins, "omp-plugins.lock.json"), sentinel);
		fs.symlinkSync(dotfilesPlugins, path.join(home, ".omp", "plugins"), "junction");
		fs.mkdirSync(project);
		fs.mkdirSync(tmp);
		fs.writeFileSync(
			path.join(root, file),
			`import { test } from "bun:test";
import * as fs from "node:fs";
import { PluginManager } from ${JSON.stringify(managerUrl)};
import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("writes a plugin setting", async () => {
	await new PluginManager(${JSON.stringify(project)}).setPluginSetting("fixture-plugin", "fixture.key", "fixture-value");
	const lockfile = getPluginsLockfile();
	console.log("WRITTEN " + JSON.stringify({ lockfile, text: fs.readFileSync(lockfile, "utf8") }));
});
`,
		);

		const result = await $`${process.execPath} test ${`./${file}`}`
			.cwd(root)
			.env({
				...process.env,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: tmp,
				TMP: tmp,
				TEMP: tmp,
				XDG_DATA_HOME: undefined,
				PI_CONFIG_DIR: undefined,
				PI_CODING_AGENT_DIR: undefined,
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_TEST_RUNTIME: undefined,
				...runnerEnv,
			})
			.quiet()
			.nothrow();
		const output = result.stdout.toString() + result.stderr.toString();
		const line = output.split("\n").find(entry => entry.startsWith("WRITTEN "));
		if (result.exitCode !== 0 || !line) throw new Error(output);
		const written: { lockfile: string; text: string } = JSON.parse(line.slice("WRITTEN ".length));

		expect(JSON.parse(written.text).settings).toEqual({ "fixture-plugin": { "fixture.key": "fixture-value" } });
		expect(relativePathWithinNormalizedRoot(home, written.lockfile)).toBeNull();
		expect(fs.readdirSync(dotfilesPlugins)).toEqual(["omp-plugins.lock.json"]);
		expect(fs.readFileSync(path.join(dotfilesPlugins, "omp-plugins.lock.json"), "utf8")).toBe(sentinel);
	},
	30_000,
);

// A bun test process puts a directory of its own in place of the developer's plugins directory.
// The check that keeps the user's own data root from counting as a project root must still see
// that root: a project whose `.omp` links to it would otherwise take the user's plugin registry
// as its project registry, and a project-scoped change would write the developer's file.
test("does not take the developer's data root for a project root in a bun test process", async () => {
	const home = path.join(root, "home");
	const xdgDataHome = path.join(home, "xdg-data");
	const dataRoot = path.join(xdgDataHome, "omp");
	const project = path.join(root, "project");
	const tmp = path.join(root, "tmp");
	fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
	fs.mkdirSync(path.join(dataRoot, "plugins"), { recursive: true });
	fs.mkdirSync(project);
	fs.mkdirSync(tmp);
	fs.symlinkSync(dataRoot, path.join(project, ".omp"), "junction");
	fs.writeFileSync(
		path.join(root, "user-root.test.ts"),
		`import { test } from "bun:test";
import { isUserConfigRoot, resolveOrDefaultProjectRegistryPath } from ${JSON.stringify(helpersUrl)};

test("checks the project root", async () => {
	const registry = await resolveOrDefaultProjectRegistryPath(${JSON.stringify(project)});
	console.log("ROOT " + JSON.stringify({ userRoot: isUserConfigRoot(${JSON.stringify(project)}), registry: registry ?? null }));
});
`,
	);

	const result = await $`${process.execPath} test ./user-root.test.ts`
		.cwd(root)
		.env({
			...process.env,
			HOME: home,
			USERPROFILE: home,
			TMPDIR: tmp,
			TMP: tmp,
			TEMP: tmp,
			XDG_DATA_HOME: xdgDataHome,
			PI_CONFIG_DIR: undefined,
			PI_CODING_AGENT_DIR: undefined,
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
			PI_TEST_RUNTIME: undefined,
		})
		.quiet()
		.nothrow();
	const output = result.stdout.toString() + result.stderr.toString();
	const line = output.split("\n").find(entry => entry.startsWith("ROOT "));
	if (result.exitCode !== 0 || !line) throw new Error(output);
	const checked: { userRoot: boolean; registry: string | null } = JSON.parse(line.slice("ROOT ".length));

	expect(checked.userRoot).toBe(true);
	// The registry path is spelled through the project's link, so only a resolved comparison can see
	// that it is the data root's. The file does not exist yet.
	expect(checked.registry !== null && pathIsWithin(dataRoot, checked.registry, { throughMissing: true })).toBe(false);
}, 30_000);

// A project may have a `.omp` of its own and still name the developer's plugin state as its project
// plugin state: its `plugins` directory, or its registry file, links to the developer's, or the
// `.omp` itself links into the developer's config root. A project-scoped toggle in a bun test
// process then wrote the developer's `installed_plugins.json`. The developer's plugins directory
// is a link into a dotfiles checkout, as in the first test.
test.each([
	["its plugins directory links to the developer's", "plugins"],
	["its registry file links to the developer's", "registry"],
	["its .omp links to a profile in the developer's config root", "omp"],
] as const)(
	"keeps a project-scoped toggle out of the developer's registry when %s",
	async (_label, link) => {
		const home = path.join(root, "home");
		const tmp = path.join(root, "tmp");
		const dotfilesPlugins = path.join(root, "dotfiles", "plugins");
		const profileRoot = path.join(home, ".omp", "profiles", "work");
		const developerPlugins = link === "omp" ? path.join(profileRoot, "plugins") : dotfilesPlugins;
		const project = path.join(root, "project");
		const pluginId = "fixture-plugin@fixture-market";
		const time = "2026-01-01T00:00:00Z";
		const installPath = path.join(root, "cache", "fixture-plugin");
		const registry = `${JSON.stringify(
			{
				version: 2,
				plugins: {
					[pluginId]: [
						{
							scope: "project",
							installPath,
							version: "1.0.0",
							installedAt: time,
							lastUpdated: time,
							enabled: true,
						},
					],
				},
			},
			null,
			2,
		)}\n`;
		fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
		fs.mkdirSync(dotfilesPlugins, { recursive: true });
		fs.symlinkSync(dotfilesPlugins, path.join(home, ".omp", "plugins"), "junction");
		fs.mkdirSync(developerPlugins, { recursive: true });
		fs.writeFileSync(path.join(developerPlugins, "installed_plugins.json"), registry);
		fs.mkdirSync(installPath, { recursive: true });
		fs.mkdirSync(tmp);
		fs.mkdirSync(project);
		if (link === "omp") {
			fs.symlinkSync(profileRoot, path.join(project, ".omp"), "junction");
		} else if (link === "plugins") {
			fs.mkdirSync(path.join(project, ".omp"));
			fs.symlinkSync(developerPlugins, path.join(project, ".omp", "plugins"), "junction");
		} else {
			fs.mkdirSync(path.join(project, ".omp", "plugins"), { recursive: true });
			fs.symlinkSync(
				path.join(developerPlugins, "installed_plugins.json"),
				path.join(project, ".omp", "plugins", "installed_plugins.json"),
				"file",
			);
		}
		const developerFiles = () =>
			Object.fromEntries(
				fs
					.readdirSync(developerPlugins)
					.map(name => [name, fs.readFileSync(path.join(developerPlugins, name), "utf8")]),
			);
		const before = developerFiles();
		fs.writeFileSync(
			path.join(root, "project-toggle.test.ts"),
			`import { test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveActiveProjectRegistryPath, resolveOrDefaultProjectRegistryPath } from ${JSON.stringify(helpersUrl)};
import { MarketplaceManager } from ${JSON.stringify(marketplaceUrl)};
import { getInstalledPluginsRegistryPath, getMarketplacesCacheDir, getPluginsCacheDir } from ${JSON.stringify(registryUrl)};
import { getMarketplacesRegistryPath, resolveEquivalentPath } from ${JSON.stringify(utilsUrl)};

test("toggles the plugin in project scope", async () => {
	const project = ${JSON.stringify(project)};
	const registries = [await resolveActiveProjectRegistryPath(project), await resolveOrDefaultProjectRegistryPath(project)];
	// Where each registry leads before the toggle: a write may replace a linked registry file.
	const resolved = registries.flatMap(registry => {
		if (!registry) return [];
		const linked = fs.lstatSync(registry, { throwIfNoEntry: false })?.isSymbolicLink() === true;
		return [
			resolveEquivalentPath(registry, { throughMissing: true }),
			...(linked ? [path.resolve(path.dirname(registry), fs.readlinkSync(registry))] : []),
		];
	});
	const manager = new MarketplaceManager({
		marketplacesRegistryPath: getMarketplacesRegistryPath(),
		installedRegistryPath: getInstalledPluginsRegistryPath(),
		projectInstalledRegistryPath: registries[1],
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
	});
	try {
		await manager.setPluginEnabled(${JSON.stringify(pluginId)}, false, "project");
	} catch {
		// A project registry of the test process's own does not hold the plugin.
	}
	console.log("TOGGLED " + JSON.stringify({ resolved }));
});
`,
		);

		const result = await $`${process.execPath} test ./project-toggle.test.ts`
			.cwd(root)
			.env({
				...process.env,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: tmp,
				TMP: tmp,
				TEMP: tmp,
				XDG_DATA_HOME: undefined,
				PI_CONFIG_DIR: undefined,
				PI_CODING_AGENT_DIR: undefined,
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_TEST_RUNTIME: undefined,
			})
			.quiet()
			.nothrow();
		const output = result.stdout.toString() + result.stderr.toString();
		const line = output.split("\n").find(entry => entry.startsWith("TOGGLED "));
		if (result.exitCode !== 0 || !line) throw new Error(output);
		const toggled: { resolved: string[] } = JSON.parse(line.slice("TOGGLED ".length));
		// Each registry path is spelled through the project: only where it resolves, through the project's
		// links and the registry file's own, shows whether it is the developer's.
		const developerRegistries = toggled.resolved.filter(registry =>
			[path.join(home, ".omp"), dotfilesPlugins].some(state =>
				pathIsWithin(state, registry, { throughMissing: true }),
			),
		);
		expect({ developerRegistries, files: developerFiles() }).toEqual({ developerRegistries: [], files: before });
	},
	30_000,
);

// Outside the test runner, `getPluginsDir()` and the plugins directory before the test redirect are
// the same path, and the base config root is that path's parent too unless XDG moves the data root.
// The user-root check runs for every directory project discovery walks, and each comparison
// realpaths: it must resolve each distinct root once. The child is a plain `bun` process.
test.each([
	["the default layout", false],
	["an XDG data root", true],
] as const)(
	"resolves the user's plugins parent once per user-root check, with %s",
	async (_label, xdg) => {
		const home = path.join(root, "home");
		const xdgDataHome = path.join(home, "xdg-data");
		const pluginsParent = xdg ? path.join(xdgDataHome, "omp") : path.join(home, ".omp");
		const project = path.join(root, "project");
		fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
		fs.mkdirSync(pluginsParent, { recursive: true });
		fs.mkdirSync(path.join(project, ".omp"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "user-root.ts"),
			`import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { getPluginsDir } from ${JSON.stringify(utilsUrl)};
import { isUserConfigRoot } from ${JSON.stringify(helpersUrl)};

const realpathSync = fs.realpathSync as (...args: unknown[]) => string;
const resolved: string[] = [];
spyOn(fs, "realpathSync").mockImplementation(((target: unknown, ...rest: unknown[]) => {
	resolved.push(String(target));
	return realpathSync(target, ...rest);
}) as typeof fs.realpathSync);
const userRoot = isUserConfigRoot(${JSON.stringify(project)});
const parent = ${JSON.stringify(pluginsParent)};
console.log("COUNTED " + JSON.stringify({ pluginsDir: getPluginsDir(), userRoot, calls: resolved.filter(entry => entry === parent).length }));
`,
		);
		const result = await $`${process.execPath} ./user-root.ts`
			.cwd(root)
			.env({
				...process.env,
				HOME: home,
				USERPROFILE: home,
				NODE_ENV: undefined,
				BUN_ENV: undefined,
				XDG_DATA_HOME: xdg ? xdgDataHome : undefined,
				PI_CONFIG_DIR: undefined,
				PI_CODING_AGENT_DIR: undefined,
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_TEST_RUNTIME: undefined,
			})
			.quiet()
			.nothrow();
		const output = result.stdout.toString() + result.stderr.toString();
		const line = output.split("\n").find(entry => entry.startsWith("COUNTED "));
		if (result.exitCode !== 0 || !line) throw new Error(output);
		// The plugins directory is the user's own, so the child runs outside the test runner.
		expect(JSON.parse(line.slice("COUNTED ".length))).toEqual({
			pluginsDir: path.join(pluginsParent, "plugins"),
			userRoot: false,
			calls: 1,
		});
	},
	30_000,
);

// Subagents and services run in worker threads. A worker of a bun test process loads pi-utils afresh,
// and Bun's test hooks refuse it as they refuse a child, so its PluginManager wrote the developer's
// lockfile. Isolated, it must still share the main thread's directory: a setting one thread writes is
// the one the other reads.
test("writes no plugin state under its HOME from a worker thread of a test file with nothing mocked", async () => {
	const home = path.join(root, "home");
	const dotfilesPlugins = linkDeveloperPluginsToDotfiles();
	const project = path.join(root, "project");
	const workerFile = path.join(root, "setting-worker.ts");
	const sentinel = JSON.stringify({ plugins: {}, settings: { sentinel: { kept: true } } });
	fs.writeFileSync(path.join(dotfilesPlugins, "omp-plugins.lock.json"), sentinel);
	fs.mkdirSync(project);
	fs.writeFileSync(
		workerFile,
		`import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};
import { PluginManager } from ${JSON.stringify(managerUrl)};

await new PluginManager(${JSON.stringify(project)}).setPluginSetting("fixture-plugin", "fixture.key", "worker-value");
postMessage(getPluginsLockfile());
`,
	);
	const written = await runChildTest<{ lockfile: string; workerLockfile: string; text: string | null }>(
		"worker-write.test.ts",
		`import { test } from "bun:test";
import * as fs from "node:fs";
import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("writes a plugin setting from a worker thread", async () => {
	const worker = new Worker(${JSON.stringify(pathToFileURL(workerFile).href)});
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	worker.onmessage = event => resolve(event.data);
	worker.onerror = event => reject(new Error(event.message));
	const workerLockfile = await promise;
	worker.terminate();
	const lockfile = getPluginsLockfile();
	const text = fs.existsSync(lockfile) ? fs.readFileSync(lockfile, "utf8") : null;
	console.log("RESULT " + JSON.stringify({ lockfile, workerLockfile, text }));
});
`,
	);
	expect({
		shared: written.workerLockfile === written.lockfile,
		inHome: pathIsWithin(home, written.lockfile),
		settings: written.text === null ? null : JSON.parse(written.text).settings,
		dotfiles: fs.readdirSync(dotfilesPlugins),
		sentinel: fs.readFileSync(path.join(dotfilesPlugins, "omp-plugins.lock.json"), "utf8"),
	}).toEqual({
		shared: true,
		inHome: false,
		settings: { "fixture-plugin": { "fixture.key": "worker-value" } },
		dotfiles: ["omp-plugins.lock.json"],
		sentinel,
	});
}, 30_000);

// A project install links into the shared plugin cache, so a project registry can name a cache
// directory that backs a user install too. In a bun test process the user registry the reference
// check reads is the process's own, which does not list the developer's install, so a project
// uninstall deleted the developer's cache and left their install with a dangling link. The stored
// path may be spelled through the home or through the checkout the plugins directory links to. A
// cache of the test's own still goes.
test.each([
	["the developer's cache, spelled through their home", "home"],
	["the developer's cache, spelled through their dotfiles checkout", "dotfiles"],
	["a cache of the test's own", "own"],
] as const)(
	"leaves the developer's plugin state alone when a project uninstall removes %s",
	async (_label, spelling) => {
		const home = path.join(root, "home");
		const dotfilesPlugins = linkDeveloperPluginsToDotfiles();
		const projectPlugins = path.join(root, "project", ".omp", "plugins");
		const pluginId = "probe@fixture";
		const packageName = "@fixture/probe";
		const cacheName = "fixture___probe___1.0.0";
		const time = "2026-01-01T00:00:00Z";
		const homeSpelledCache = path.join(home, ".omp", "plugins", "cache", "plugins", cacheName);
		const developerCache = path.join(dotfilesPlugins, "cache", "plugins", cacheName);
		const ownCache = path.join(root, "own-cache", cacheName);
		const projectCache = spelling === "own" ? ownCache : developerCache;
		const storedPath = { home: homeSpelledCache, dotfiles: developerCache, own: ownCache }[spelling];
		const registry = (scope: string, installPath: string) =>
			`${JSON.stringify(
				{
					version: 2,
					plugins: {
						[pluginId]: [
							{ scope, installPath, version: "1.0.0", installedAt: time, lastUpdated: time, enabled: true },
						],
					},
				},
				null,
				2,
			)}\n`;
		for (const cache of new Set([developerCache, projectCache])) {
			fs.mkdirSync(cache, { recursive: true });
			fs.writeFileSync(path.join(cache, "package.json"), JSON.stringify({ name: packageName, version: "1.0.0" }));
		}
		fs.writeFileSync(path.join(dotfilesPlugins, "installed_plugins.json"), registry("user", homeSpelledCache));
		fs.mkdirSync(path.join(dotfilesPlugins, "node_modules", "@fixture"), { recursive: true });
		fs.symlinkSync(developerCache, path.join(dotfilesPlugins, "node_modules", packageName), "junction");
		fs.mkdirSync(path.join(projectPlugins, "node_modules", "@fixture"), { recursive: true });
		fs.writeFileSync(path.join(projectPlugins, "installed_plugins.json"), registry("project", storedPath));
		fs.symlinkSync(projectCache, path.join(projectPlugins, "node_modules", packageName), "junction");
		const developerState = () => ({
			registry: fs.readFileSync(path.join(dotfilesPlugins, "installed_plugins.json"), "utf8"),
			cache: fs.existsSync(path.join(developerCache, "package.json")),
			runtime: fs.existsSync(path.join(dotfilesPlugins, "node_modules", packageName, "package.json")),
		});
		const before = developerState();
		const result = await runChildTest<{ projectRegistry: string | null; listed: boolean }>(
			"project-uninstall.test.ts",
			`import { test } from "bun:test";
import { resolveOrDefaultProjectRegistryPath } from ${JSON.stringify(helpersUrl)};
import { MarketplaceManager } from ${JSON.stringify(marketplaceUrl)};
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getPluginsCacheDir,
	readInstalledPluginsRegistry,
} from ${JSON.stringify(registryUrl)};
import { getMarketplacesRegistryPath } from ${JSON.stringify(utilsUrl)};

test("uninstalls the plugin from the project", async () => {
	const projectRegistry = await resolveOrDefaultProjectRegistryPath(${JSON.stringify(path.dirname(path.dirname(projectPlugins)))});
	const manager = new MarketplaceManager({
		marketplacesRegistryPath: getMarketplacesRegistryPath(),
		installedRegistryPath: getInstalledPluginsRegistryPath(),
		projectInstalledRegistryPath: projectRegistry ?? undefined,
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
	});
	await manager.uninstallPlugin(${JSON.stringify(pluginId)}, "project");
	const listed = projectRegistry !== null && ${JSON.stringify(pluginId)} in (await readInstalledPluginsRegistry(projectRegistry)).plugins;
	console.log("RESULT " + JSON.stringify({ projectRegistry, listed }));
});
`,
		);
		expect({
			...result,
			developer: developerState(),
			ownCache: spelling === "own" ? fs.existsSync(ownCache) : null,
		}).toEqual({
			projectRegistry: path.join(projectPlugins, "installed_plugins.json"),
			listed: false,
			developer: before,
			ownCache: spelling === "own" ? false : null,
		});
	},
	30_000,
);

// A marketplace entry stores the path of its catalog, and a legacy entry spells it from the home
// (`~/.omp/plugins/cache/...`). An update rewrites that file, so in a bun test process an entry of
// the test's own registry that names the developer's catalog overwrote it.
test("leaves the developer's catalog alone when a marketplace update rewrites a stored home-relative catalog path", async () => {
	const dotfilesPlugins = linkDeveloperPluginsToDotfiles();
	const catalog = path.join(dotfilesPlugins, "cache", "marketplaces", "test-marketplace", "marketplace.json");
	const marketRegistry = path.join(root, "market", "marketplaces.json");
	const time = "2026-01-01T00:00:00.000Z";
	const sentinel = "developer catalog\n";
	fs.mkdirSync(path.dirname(catalog), { recursive: true });
	fs.writeFileSync(catalog, sentinel);
	fs.mkdirSync(path.dirname(marketRegistry));
	fs.writeFileSync(
		marketRegistry,
		JSON.stringify({
			version: 1,
			marketplaces: [
				{
					name: "test-marketplace",
					sourceType: "local",
					sourceUri: path.join(import.meta.dir, "marketplace", "fixtures", "valid-marketplace"),
					catalogPath: "~/.omp/plugins/cache/marketplaces/test-marketplace/marketplace.json",
					addedAt: time,
					updatedAt: time,
				},
			],
		}),
	);
	await runChildTest<{ updatedAt: string }>(
		"marketplace-update.test.ts",
		`import { test } from "bun:test";
import { MarketplaceManager } from ${JSON.stringify(marketplaceUrl)};
import { getInstalledPluginsRegistryPath, getMarketplacesCacheDir, getPluginsCacheDir } from ${JSON.stringify(registryUrl)};

test("updates the marketplace", async () => {
	const manager = new MarketplaceManager({
		marketplacesRegistryPath: ${JSON.stringify(marketRegistry)},
		installedRegistryPath: getInstalledPluginsRegistryPath(),
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
	});
	const entry = await manager.updateMarketplace("test-marketplace");
	console.log("RESULT " + JSON.stringify({ updatedAt: entry.updatedAt }));
});
`,
	);
	const recorded = JSON.parse(fs.readFileSync(marketRegistry, "utf8")).marketplaces[0];
	expect({ updated: recorded.updatedAt !== time, catalog: fs.readFileSync(catalog, "utf8") }).toEqual({
		updated: true,
		catalog: sentinel,
	});
}, 30_000);

// A registry is written to `<registry>.tmp` and renamed over the registry. A link there to the
// developer's registry took the write: the developer's file was overwritten and the test's registry
// became the link. A hard link shares the developer's file the same way. Here the marketplaces
// registry is in an XDG data root the test selects after startup, as in a test of XDG layouts.
test.each([
	["the marketplaces registry", "symlink", "marketplaces"],
	["the marketplaces registry", "hard link", "marketplaces"],
	["an installed plugins registry", "symlink", "installed"],
] as const)(
	"writes %s of the test's own through a %s at its staging path, not the link's target",
	async (_label, link, kind) => {
		const home = path.join(root, "home");
		const testXdg = path.join(root, "test-data");
		const developerRegistry =
			kind === "marketplaces"
				? path.join(home, ".omp", "marketplaces.json")
				: path.join(home, ".omp", "plugins", "installed_plugins.json");
		const testRegistry =
			kind === "marketplaces"
				? path.join(testXdg, "omp", "marketplaces.json")
				: path.join(root, "project", ".omp", "plugins", "installed_plugins.json");
		const sentinel = `${JSON.stringify({ sentinel: "developer" })}\n`;
		fs.mkdirSync(path.dirname(developerRegistry), { recursive: true });
		fs.writeFileSync(developerRegistry, sentinel);
		fs.mkdirSync(path.dirname(testRegistry), { recursive: true });
		if (link === "symlink") fs.symlinkSync(developerRegistry, `${testRegistry}.tmp`, "file");
		else fs.linkSync(developerRegistry, `${testRegistry}.tmp`);
		const result = await runChildTest<{ registry: string }>(
			"registry-staging.test.ts",
			`import { test } from "bun:test";
import { refreshDirsFromEnv } from ${JSON.stringify(utilsUrl)};
import {
	getMarketplacesRegistryPath,
	writeInstalledPluginsRegistry,
	writeMarketplacesRegistry,
} from ${JSON.stringify(registryUrl)};

test("writes the registry", async () => {
	let registry = ${JSON.stringify(testRegistry)};
	if (${JSON.stringify(kind)} === "marketplaces") {
		process.env.XDG_DATA_HOME = ${JSON.stringify(testXdg)};
		refreshDirsFromEnv();
		registry = getMarketplacesRegistryPath();
		await writeMarketplacesRegistry(registry, { version: 1, marketplaces: [] });
	} else {
		await writeInstalledPluginsRegistry(registry, { version: 2, plugins: {} });
	}
	console.log("RESULT " + JSON.stringify({ registry }));
});
`,
		);
		expect({
			registry: result.registry,
			linked: fs.lstatSync(testRegistry).isSymbolicLink(),
			staged: fs.existsSync(`${testRegistry}.tmp`),
			written: JSON.parse(fs.readFileSync(testRegistry, "utf8")),
			developer: fs.readFileSync(developerRegistry, "utf8"),
		}).toEqual({
			registry: testRegistry,
			linked: false,
			staged: false,
			written: kind === "marketplaces" ? { version: 1, marketplaces: [] } : { version: 2, plugins: {} },
			developer: sentinel,
		});
	},
	30_000,
);

// A registry or lockfile whose directory links into the developer's plugins directory resolves
// there, with its staging file, so the write replaced the developer's file. A bun test process skips
// that write; the same write in a directory of the test's own goes ahead.
test.each([
	["a plugin lockfile", "omp-plugins.lock.json"],
	["an installed plugins registry", "installed_plugins.json"],
] as const)(
	"skips writing %s whose directory links into the developer's plugins directory",
	async (_label, name) => {
		const dotfilesPlugins = linkDeveloperPluginsToDotfiles();
		const linkedFile = path.join(root, "linked-plugins", name);
		const ownFile = path.join(root, "own-plugins", name);
		const sentinel = "developer file\n";
		fs.writeFileSync(path.join(dotfilesPlugins, name), sentinel);
		fs.symlinkSync(path.join(root, "home", ".omp", "plugins"), path.dirname(linkedFile), "junction");
		fs.mkdirSync(path.dirname(ownFile));
		await runChildTest<object>(
			"directory-link.test.ts",
			`import { test } from "bun:test";
import { writeInstalledPluginsRegistry } from ${JSON.stringify(registryUrl)};
import { writePluginRuntimeConfig } from ${JSON.stringify(runtimeConfigUrl)};

test("writes the file in both directories", async () => {
	for (const file of [${JSON.stringify(linkedFile)}, ${JSON.stringify(ownFile)}]) {
		if (${JSON.stringify(name)} === "omp-plugins.lock.json") {
			await writePluginRuntimeConfig(file, { plugins: {}, settings: { test: { wrote: true } } });
		} else {
			await writeInstalledPluginsRegistry(file, { version: 2, plugins: {} });
		}
	}
	console.log("RESULT {}");
});
`,
		);
		expect({
			developer: fs.readFileSync(path.join(dotfilesPlugins, name), "utf8"),
			dotfiles: fs.readdirSync(dotfilesPlugins),
			own: JSON.parse(fs.readFileSync(ownFile, "utf8")),
		}).toEqual({
			developer: sentinel,
			dotfiles: [name],
			own:
				name === "omp-plugins.lock.json"
					? { plugins: {}, settings: { test: { wrote: true } } }
					: { version: 2, plugins: {} },
		});
	},
	30_000,
);
