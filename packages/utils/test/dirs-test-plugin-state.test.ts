import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	__resetDirsFromEnvForTests,
	getConfigDirName,
	getMarketplacesRegistryPath,
	getPluginsDir,
	getPluginsLockfile,
	getPluginsNodeModules,
	getPluginsPackageJson,
	pathIsWithin,
	setAgentDir,
} from "@oh-my-pi/pi-utils/dirs";

const ENV_KEYS = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "XDG_DATA_HOME"] as const;
type SavedEnv = Partial<Record<(typeof ENV_KEYS)[number], string>>;

function saveEnv(): SavedEnv {
	const saved: SavedEnv = {};
	for (const key of ENV_KEYS) saved[key] = process.env[key];
	return saved;
}

function restoreEnv(saved: SavedEnv): void {
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) {
		const value = saved[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	__resetDirsFromEnvForTests();
}

/**
 * The plugin paths this process resolves inside the roots a production omp started with its
 * environment keeps plugin state in: the home config root and `$XDG_DATA_HOME/omp`.
 */
function developerPluginPaths(): string[] {
	const roots = [path.join(os.homedir(), getConfigDirName())];
	if (process.env.XDG_DATA_HOME) roots.push(path.join(process.env.XDG_DATA_HOME, "omp"));
	const candidates = [
		getPluginsDir(),
		getPluginsDir(os.homedir()),
		getPluginsNodeModules(),
		getPluginsPackageJson(),
		getPluginsLockfile(),
		getMarketplacesRegistryPath(),
	];
	return candidates.filter(candidate => roots.some(root => pathIsWithin(root, candidate)));
}

// Plugin tests spy on these getters to point PluginManager at a temp directory. A test body
// that outlives its test (a timeout) runs on after afterEach restored the spies and the
// environment, and reaches the real getters: they must not name the developer's files.
describe("plugin state under bun test", () => {
	let savedEnv: SavedEnv = {};
	let scratch = "";

	beforeEach(() => {
		savedEnv = saveEnv();
		scratch = fs.mkdtempSync(path.join(os.tmpdir(), "omp-plugin-state-"));
	});

	afterEach(() => {
		restoreEnv(savedEnv);
		fs.rmSync(scratch, { recursive: true, force: true });
	});

	it("resolves no plugin path inside the developer's config root", () => {
		expect(developerPluginPaths()).toEqual([]);
	});

	it("keeps a temp home's plugin paths, then none of the developer's once the test restores them", () => {
		const tempHome = path.join(scratch, "home");
		fs.mkdirSync(tempHome);
		delete process.env.XDG_DATA_HOME;
		vi.spyOn(os, "homedir").mockReturnValue(tempHome);
		setAgentDir(path.join(tempHome, getConfigDirName(), "agent"));
		const pluginsDir = path.join(tempHome, getConfigDirName(), "plugins");
		expect([getPluginsDir(), getPluginsDir(tempHome), getMarketplacesRegistryPath()]).toEqual([
			pluginsDir,
			pluginsDir,
			path.join(tempHome, getConfigDirName(), "marketplaces.json"),
		]);

		restoreEnv(savedEnv);
		expect(developerPluginPaths()).toEqual([]);
	});

	// `getPluginsDir(home)` builds `<home>/.omp/plugins` from the spelling it is given, so a
	// symlink to the home names the developer's files under another path.
	it("resolves a home reached through a symlink to the same isolated plugin paths as the home", () => {
		const alias = path.join(scratch, "home-alias");
		fs.symlinkSync(os.homedir(), alias, "junction");
		try {
			expect([getPluginsDir(alias), getPluginsLockfile(alias)]).toEqual([getPluginsDir(), getPluginsLockfile()]);
		} finally {
			fs.unlinkSync(alias);
		}
	});

	// A test that spawns a child with a HOME of its own and `PI_TEST_RUNTIME=1` (to keep it a test
	// runtime, off the OS keychain) wants that home's plugin state, as `omp install` tests read it.
	it("keeps a marked child's plugin directory in the HOME its test gives it", async () => {
		const home = path.join(scratch, "child-home");
		fs.mkdirSync(home);
		const dirsUrl = pathToFileURL(Bun.resolveSync("@oh-my-pi/pi-utils/dirs", import.meta.dir)).href;
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { getPluginsDir } from ${JSON.stringify(dirsUrl)}; process.stdout.write(getPluginsDir());`,
			],
			{
				cwd: scratch,
				env: {
					...process.env,
					HOME: home,
					USERPROFILE: home,
					PI_TEST_RUNTIME: "1",
					XDG_DATA_HOME: undefined,
					PI_CONFIG_DIR: undefined,
					PI_CODING_AGENT_DIR: undefined,
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect({ exitCode, stderr, pluginsDir: stdout }).toEqual({
			exitCode: 0,
			stderr: "",
			pluginsDir: path.join(home, ".omp", "plugins"),
		});
	});
});
