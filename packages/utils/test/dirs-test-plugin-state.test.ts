import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker as NodeWorker } from "node:worker_threads";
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

const utilsUrl = pathToFileURL(Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir)).href;
const dirsUrl = pathToFileURL(Bun.resolveSync("@oh-my-pi/pi-utils/dirs", import.meta.dir)).href;
const envUrl = pathToFileURL(Bun.resolveSync("@oh-my-pi/pi-utils/env", import.meta.dir)).href;

/**
 * Starts a worker thread of this process, a Bun `Worker` or a `node:worker_threads` one, from a file in
 * `dir` that loads pi-utils, and returns the plugin paths the worker resolves.
 */
async function workerPluginPaths(dir: string, kind: "bun" | "node"): Promise<string[]> {
	const file = path.join(dir, "plugin-paths-worker.ts");
	fs.writeFileSync(
		file,
		`import { getMarketplacesRegistryPath, getPluginsDir, getPluginsLockfile } from ${JSON.stringify(dirsUrl)};
postMessage([getPluginsDir(), getPluginsLockfile(), getMarketplacesRegistryPath()]);
`,
	);
	const { promise, resolve, reject } = Promise.withResolvers<string[]>();
	if (kind === "node") {
		const worker = new NodeWorker(file);
		worker.once("message", resolve);
		worker.once("error", reject);
		try {
			return await promise;
		} finally {
			await worker.terminate();
		}
	}
	const worker = new Worker(pathToFileURL(file).href);
	worker.onmessage = event => resolve(event.data);
	worker.onerror = event => reject(new Error(event.message));
	try {
		return await promise;
	} finally {
		worker.terminate();
	}
}

/**
 * This process's pid namespace as the plugin state cleanup names it: the inode `/proc/self/ns/pid`
 * names, `0` on a platform without pid namespaces, or undefined on Linux when that link cannot be
 * read. The `bun test` children these tests start run in this namespace.
 */
const OWN_PID_NAMESPACE = (() => {
	try {
		const ns = /^pid:\[([1-9]\d*)\]$/.exec(fs.readlinkSync("/proc/self/ns/pid"))?.[1];
		if (ns) return ns;
	} catch {}
	return process.platform === "linux" ? undefined : "0";
})();

/**
 * Runs `source` as the test file of a `bun test` child whose HOME, the developer's home for that
 * child, is `home`, and returns the JSON the child printed after `RESULT `. `env` adds to the
 * child's environment.
 */
async function runChildTest<T>(
	dir: string,
	home: string,
	source: string,
	env: Record<string, string> = {},
): Promise<T> {
	fs.writeFileSync(path.join(dir, "child.test.ts"), source);
	const child = Bun.spawn([process.execPath, "test", "./child.test.ts"], {
		cwd: dir,
		env: {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			XDG_DATA_HOME: undefined,
			PI_CONFIG_DIR: undefined,
			PI_CODING_AGENT_DIR: undefined,
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
			PI_TEST_RUNTIME: undefined,
			...env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	const line = `${stdout}\n${stderr}`.split("\n").find(entry => entry.startsWith("RESULT "));
	if (exitCode !== 0 || !line) throw new Error(`${stdout}\n${stderr}`);
	return JSON.parse(line.slice("RESULT ".length));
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
					OMP_PROFILE: undefined,
					PI_PROFILE: undefined,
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

	// Subagents and services run in worker threads, which load pi-utils afresh, and Bun's test hooks
	// refuse a worker as they refuse a child. Without a test, the runner and its workers share plugin
	// state through their one HOME, so a setting one thread writes is the one the other reads:
	// isolated, a worker must resolve the main thread's paths, whichever Worker class starts it.
	it.each([
		["a Bun Worker", "bun"],
		["a node:worker_threads Worker", "node"],
	] as const)("gives %s of the runner the main thread's isolated plugin paths", async (_label, kind) => {
		const mainPaths = [getPluginsDir(), getPluginsLockfile(), getMarketplacesRegistryPath()];
		expect({ worker: await workerPluginPaths(scratch, kind), developer: developerPluginPaths() }).toEqual({
			worker: mainPaths,
			developer: [],
		});
	});

	// A test file may start a worker without loading pi-utils in its own thread, so the worker cannot
	// take the main thread's answer. Bun refuses its test hooks to a worker of the runner with an error
	// of its own ("in a Worker"), and that refusal says the runner runs the process.
	it("resolves no plugin path inside the developer's home from a worker whose test file never loaded pi-utils", async () => {
		const home = path.join(scratch, "developer-home");
		const workerFile = path.join(scratch, "lockfile-worker.ts");
		fs.mkdirSync(path.join(home, ".omp", "plugins"), { recursive: true });
		fs.writeFileSync(
			workerFile,
			`import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};\npostMessage(getPluginsLockfile());\n`,
		);
		const result = await runChildTest<{ lockfile: string }>(
			scratch,
			home,
			`import { test } from "bun:test";

test("starts a worker", async () => {
	const worker = new Worker(${JSON.stringify(pathToFileURL(workerFile).href)});
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	worker.onmessage = event => resolve(event.data);
	worker.onerror = event => reject(new Error(event.message));
	const lockfile = await promise;
	worker.terminate();
	console.log("RESULT " + JSON.stringify({ lockfile }));
});
`,
		);
		expect({ name: path.basename(result.lockfile), inHome: pathIsWithin(home, result.lockfile) }).toEqual({
			name: "omp-plugins.lock.json",
			inHome: false,
		});
	}, 30_000);

	// A worker that starts before its test file loads pi-utils has no id from the main thread to
	// take. Its plugin state directory is still the main thread's: on Linux the directory name comes
	// from the process start time, which every thread reads alike, so a setting one thread writes is
	// the one the other reads.
	it.skipIf(process.platform !== "linux")(
		"gives a worker started before its test file loads pi-utils the main thread's plugin paths",
		async () => {
			const home = path.join(scratch, "developer-home");
			const workerFile = path.join(scratch, "early-worker.ts");
			fs.mkdirSync(path.join(home, ".omp", "plugins"), { recursive: true });
			fs.writeFileSync(
				workerFile,
				`import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};\npostMessage(getPluginsLockfile());\n`,
			);
			const result = await runChildTest<{ worker: string; main: string }>(
				scratch,
				home,
				`import { test } from "bun:test";

test("starts a worker, then loads pi-utils", async () => {
	const worker = new Worker(${JSON.stringify(pathToFileURL(workerFile).href)});
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	worker.onmessage = event => resolve(event.data);
	worker.onerror = event => reject(new Error(event.message));
	const lockfile = await promise;
	worker.terminate();
	const { getPluginsLockfile } = await import(${JSON.stringify(utilsUrl)});
	console.log("RESULT " + JSON.stringify({ worker: lockfile, main: getPluginsLockfile() }));
});
`,
			);
			expect({ worker: result.worker, inHome: pathIsWithin(home, result.main) }).toEqual({
				worker: result.main,
				inHome: false,
			});
		},
		30_000,
	);

	// The same with a temp dir of the worker's own: the directory's parent is the temp dir the
	// process started with, not the one a thread names when it first loads pi-utils.
	it.skipIf(process.platform !== "linux")(
		"gives a worker that sets its own temp dir before it loads pi-utils the main thread's plugin paths",
		async () => {
			const home = path.join(scratch, "developer-home");
			const workerTmp = path.join(scratch, "worker-tmp");
			const workerFile = path.join(scratch, "tmp-worker.ts");
			fs.mkdirSync(path.join(home, ".omp", "plugins"), { recursive: true });
			fs.mkdirSync(workerTmp);
			fs.writeFileSync(
				workerFile,
				`process.env.TMPDIR = ${JSON.stringify(workerTmp)};
const { getPluginsLockfile } = await import(${JSON.stringify(utilsUrl)});
postMessage(getPluginsLockfile());
`,
			);
			const result = await runChildTest<{ worker: string; main: string }>(
				scratch,
				home,
				`import { test } from "bun:test";

test("starts a worker with a temp dir of its own, then loads pi-utils", async () => {
	const worker = new Worker(${JSON.stringify(pathToFileURL(workerFile).href)});
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	worker.onmessage = event => resolve(event.data);
	worker.onerror = event => reject(new Error(event.message));
	const lockfile = await promise;
	worker.terminate();
	const { getPluginsLockfile } = await import(${JSON.stringify(utilsUrl)});
	console.log("RESULT " + JSON.stringify({ worker: lockfile, main: getPluginsLockfile() }));
});
`,
			);
			expect({
				worker: result.worker,
				inHome: pathIsWithin(home, result.main),
				inWorkerTmp: pathIsWithin(workerTmp, result.main),
			}).toEqual({ worker: result.main, inHome: false, inWorkerTmp: false });
		},
		30_000,
	);

	// A child inherits the runner's environment but runs no test file, so its workers are not the
	// runner's either: they keep the HOME the test gives the child.
	it("keeps a worker of a marked child in the HOME the test gives the child", async () => {
		const home = path.join(scratch, "child-home");
		const workerFile = path.join(scratch, "plugins-dir-worker.ts");
		fs.mkdirSync(home);
		fs.writeFileSync(
			workerFile,
			`import { getPluginsDir } from ${JSON.stringify(dirsUrl)};\npostMessage(getPluginsDir());\n`,
		);
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const worker = new Worker(${JSON.stringify(pathToFileURL(workerFile).href)});
worker.onmessage = event => { process.stdout.write(event.data); worker.terminate(); };`,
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
					OMP_PROFILE: undefined,
					PI_PROFILE: undefined,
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

	// `env.ts` applies OMP's own `.env` files (`~/.omp/.env`) after `dirs.ts` loaded, and an
	// `XDG_DATA_HOME` set there moves the developer's plugin state under that XDG root.
	it("resolves no plugin path inside an XDG data root that only OMP's .env sets", async () => {
		const home = path.join(scratch, "developer-home");
		const xdgDataHome = path.join(home, "xdg-data");
		fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
		fs.mkdirSync(path.join(xdgDataHome, "omp"), { recursive: true });
		fs.writeFileSync(path.join(home, ".omp", ".env"), `XDG_DATA_HOME=${xdgDataHome}\n`);
		const result = await runChildTest<{ xdgDataHome: string; paths: string[] }>(
			scratch,
			home,
			`import { test } from "bun:test";
import { getMarketplacesRegistryPath, getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("resolves the plugin paths", () => {
	const paths = [getPluginsLockfile(), getMarketplacesRegistryPath()];
	console.log("RESULT " + JSON.stringify({ xdgDataHome: process.env.XDG_DATA_HOME, paths }));
});
`,
		);
		expect(result.xdgDataHome).toBe(xdgDataHome);
		expect(result.paths.filter(candidate => pathIsWithin(home, candidate))).toEqual([]);
	}, 30_000);

	// A `PI_CONFIG_DIR` set in OMP's `.env` moves the developer's plugin state as well. Here it is
	// the `.env` of an agent dir the child names, and it moves the config dir within the home.
	it("resolves no plugin path inside a config dir that only OMP's .env sets", async () => {
		const home = path.join(scratch, "developer-home");
		const agentDir = path.join(scratch, "agent-root", "agent");
		fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(path.join(agentDir, ".env"), "PI_CONFIG_DIR=.omp-moved\n");
		const result = await runChildTest<{ configDir: string; paths: string[] }>(
			scratch,
			home,
			`import { test } from "bun:test";
import { getMarketplacesRegistryPath, getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("resolves the plugin paths", () => {
	const paths = [getPluginsLockfile(), getMarketplacesRegistryPath()];
	console.log("RESULT " + JSON.stringify({ configDir: process.env.PI_CONFIG_DIR, paths }));
});
`,
			{ PI_CODING_AGENT_DIR: agentDir },
		);
		expect(result.configDir).toBe(".omp-moved");
		expect(result.paths.filter(candidate => pathIsWithin(home, candidate))).toEqual([]);
	}, 30_000);

	// The developer's roots come from the environment this process started with and from OMP's
	// `.env` files, not from a value a test sets later. A test that sets an XDG data root of its own
	// before `env.ts` first loads keeps that root's plugin paths: they are not the developer's.
	it("keeps the plugin paths of an XDG data root a test sets before env.ts loads", async () => {
		const home = path.join(scratch, "developer-home");
		const testXdg = path.join(scratch, "test-xdg");
		fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
		fs.mkdirSync(path.join(testXdg, "omp"), { recursive: true });
		const result = await runChildTest<{ before: string; after: string }>(
			scratch,
			home,
			`import { test } from "bun:test";
import { getPluginsLockfile, refreshDirsFromEnv } from ${JSON.stringify(dirsUrl)};

test("sets its own XDG data root, then loads env.ts", async () => {
	process.env.XDG_DATA_HOME = ${JSON.stringify(testXdg)};
	refreshDirsFromEnv();
	const before = getPluginsLockfile();
	await import(${JSON.stringify(envUrl)});
	console.log("RESULT " + JSON.stringify({ before, after: getPluginsLockfile() }));
});
`,
		);
		const lockfile = path.join(testXdg, "omp", "plugins", "omp-plugins.lock.json");
		expect(result).toEqual({ before: lockfile, after: lockfile });
	}, 30_000);

	// The same order with an XDG data root in OMP's `.env`: `env.ts` keeps the test's value in the
	// environment, but the `.env` root is still the developer's.
	it("resolves no plugin path inside an XDG data root OMP's .env sets after a test set its own before env.ts loads", async () => {
		const home = path.join(scratch, "developer-home");
		const developerXdg = path.join(home, "xdg-data");
		const testXdg = path.join(scratch, "test-xdg");
		fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
		fs.mkdirSync(path.join(developerXdg, "omp"), { recursive: true });
		fs.mkdirSync(path.join(testXdg, "omp"), { recursive: true });
		fs.writeFileSync(path.join(home, ".omp", ".env"), `XDG_DATA_HOME=${developerXdg}\n`);
		const result = await runChildTest<{ loaded: string; lockfile: string }>(
			scratch,
			home,
			`import { test } from "bun:test";
import { getPluginsLockfile, refreshDirsFromEnv } from ${JSON.stringify(dirsUrl)};

test("sets its own XDG data root, loads env.ts, then names the developer's", async () => {
	process.env.XDG_DATA_HOME = ${JSON.stringify(testXdg)};
	refreshDirsFromEnv();
	await import(${JSON.stringify(envUrl)});
	const loaded = process.env.XDG_DATA_HOME;
	process.env.XDG_DATA_HOME = ${JSON.stringify(developerXdg)};
	refreshDirsFromEnv();
	console.log("RESULT " + JSON.stringify({ loaded, lockfile: getPluginsLockfile() }));
});
`,
		);
		expect({ loaded: result.loaded, inHome: pathIsWithin(home, result.lockfile) }).toEqual({
			loaded: testXdg,
			inHome: false,
		});
	}, 30_000);

	// A test may change the environment before it first loads pi-utils. The developer's roots are
	// still those of the environment the process started with, which on Linux is the one the kernel
	// gave it at exec: the home and XDG data root it started with stay the developer's, and the XDG
	// data root the test set keeps its plugin paths.
	it.skipIf(process.platform !== "linux")(
		"takes the developer's roots from the environment the process started with when a test changes it before loading pi-utils",
		async () => {
			const home = path.join(scratch, "developer-home");
			const startupXdg = path.join(scratch, "startup-xdg");
			const testXdg = path.join(scratch, "test-xdg");
			const testHome = path.join(scratch, "test-home");
			for (const dir of [
				path.join(home, ".omp"),
				path.join(startupXdg, "omp"),
				path.join(testXdg, "omp"),
				testHome,
			]) {
				fs.mkdirSync(dir, { recursive: true });
			}
			const result = await runChildTest<{ testRoot: string; startupRoot: string; startupHome: string }>(
				scratch,
				home,
				`import { test } from "bun:test";

test("changes the environment, then loads pi-utils", async () => {
	process.env.XDG_DATA_HOME = ${JSON.stringify(testXdg)};
	process.env.HOME = ${JSON.stringify(testHome)};
	const { getPluginsDir, getPluginsLockfile, refreshDirsFromEnv } = await import(${JSON.stringify(dirsUrl)});
	const testRoot = getPluginsLockfile();
	process.env.XDG_DATA_HOME = ${JSON.stringify(startupXdg)};
	refreshDirsFromEnv();
	const startupRoot = getPluginsLockfile();
	const startupHome = getPluginsDir(${JSON.stringify(home)});
	console.log("RESULT " + JSON.stringify({ testRoot, startupRoot, startupHome }));
});
`,
				{ XDG_DATA_HOME: startupXdg },
			);
			expect({
				testRoot: result.testRoot,
				startupRoot: pathIsWithin(startupXdg, result.startupRoot),
				startupHome: pathIsWithin(home, result.startupHome),
			}).toEqual({
				testRoot: path.join(testXdg, "omp", "plugins", "omp-plugins.lock.json"),
				startupRoot: false,
				startupHome: false,
			});
		},
		30_000,
	);

	// The profile the process started with keeps its `.env` roots when a test selects another
	// profile before it first loads pi-utils, so that env.ts reads the other profile's files.
	it.skipIf(process.platform !== "linux")(
		"takes the developer's roots from the .env of the profile the process started with when a test selects another before loading pi-utils",
		async () => {
			const home = path.join(scratch, "developer-home");
			const startupXdg = path.join(scratch, "startup-xdg");
			const testXdg = path.join(scratch, "test-xdg");
			fs.mkdirSync(path.join(home, ".omp", "profiles", "work", "agent"), { recursive: true });
			fs.writeFileSync(
				path.join(home, ".omp", "profiles", "work", "agent", ".env"),
				`XDG_DATA_HOME=${startupXdg}\n`,
			);
			const startupRegistry = path.join(startupXdg, "omp", "profiles", "work", "plugins", "installed_plugins.json");
			const testRegistry = path.join(testXdg, "omp", "plugins", "installed_plugins.json");
			const result = await runChildTest<{ dotenvApplied: boolean; startup: boolean; test: boolean }>(
				scratch,
				home,
				`import { test } from "bun:test";

test("selects another profile, then loads pi-utils", async () => {
	process.env.OMP_PROFILE = "other";
	await import(${JSON.stringify(utilsUrl)});
	const { isDeveloperPluginStateInTestRunner } = await import(${JSON.stringify(dirsUrl)});
	console.log("RESULT " + JSON.stringify({
		dotenvApplied: process.env.XDG_DATA_HOME === ${JSON.stringify(startupXdg)},
		startup: isDeveloperPluginStateInTestRunner(${JSON.stringify(startupRegistry)}),
		test: isDeveloperPluginStateInTestRunner(${JSON.stringify(testRegistry)}),
	}));
});
`,
				{ OMP_PROFILE: "work" },
			);
			expect(result).toEqual({ dotenvApplied: false, startup: true, test: false });
		},
		30_000,
	);

	// Bun refuses a hook registration inside a `test.concurrent` body, so a process whose first
	// import of pi-utils runs there must still know the runner runs it. The child imports inside
	// the concurrent test on purpose: a static import would load the module while collecting.
	it("resolves no plugin path inside the developer's home when pi-utils first loads in a concurrent test", async () => {
		const home = path.join(scratch, "developer-home");
		fs.mkdirSync(path.join(home, ".omp", "plugins"), { recursive: true });
		const result = await runChildTest<{ lockfile: string }>(
			scratch,
			home,
			`import { test } from "bun:test";

const imported = Promise.withResolvers<void>();

test.concurrent("imports pi-utils", async () => {
	const { getPluginsLockfile } = await import(${JSON.stringify(utilsUrl)});
	console.log("RESULT " + JSON.stringify({ lockfile: getPluginsLockfile() }));
	imported.resolve();
});

test.concurrent("runs beside it until the import is done", async () => {
	await imported.promise;
});
`,
		);
		expect(pathIsWithin(home, result.lockfile)).toBe(false);
	}, 30_000);

	// `getPluginsDir(home)` keeps a temp home's own plugins directory, but one that is a link into
	// the developer's would send writes through it to the developer's files, also where the
	// developer's is itself a link into a dotfiles checkout.
	it.each([
		["a directory of its own", false],
		["a link into a dotfiles checkout", true],
	] as const)(
		"resolves a temp home whose plugins directory links to the developer's, %s, to the isolated paths",
		async (_label, inDotfiles) => {
			const home = path.join(scratch, "developer-home");
			const developerPlugins = path.join(home, ".omp", "plugins");
			const tempHome = path.join(scratch, "temp-home");
			fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
			if (inDotfiles) {
				const dotfilesPlugins = path.join(scratch, "dotfiles", "plugins");
				fs.mkdirSync(dotfilesPlugins, { recursive: true });
				fs.symlinkSync(dotfilesPlugins, developerPlugins, "junction");
			} else {
				fs.mkdirSync(developerPlugins);
			}
			fs.mkdirSync(path.join(tempHome, ".omp"), { recursive: true });
			fs.symlinkSync(developerPlugins, path.join(tempHome, ".omp", "plugins"), "junction");
			const result = await runChildTest<{ linked: string; isolated: string }>(
				scratch,
				home,
				`import { test } from "bun:test";
import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("resolves the plugin paths", () => {
	const linked = getPluginsLockfile(${JSON.stringify(tempHome)});
	console.log("RESULT " + JSON.stringify({ linked, isolated: getPluginsLockfile() }));
});
`,
			);
			expect(result.linked).toBe(result.isolated);
		},
		30_000,
	);

	// A temp home's plugins directory may also link to another directory in the developer's config
	// root, not their plugins directory: writes through it would land in the developer's root.
	it("resolves a temp home whose plugins directory links to another directory in the developer's config root to the isolated paths", async () => {
		const home = path.join(scratch, "developer-home");
		const developerAgentDir = path.join(home, ".omp", "agent");
		const tempHome = path.join(scratch, "temp-home");
		fs.mkdirSync(developerAgentDir, { recursive: true });
		fs.mkdirSync(path.join(tempHome, ".omp"), { recursive: true });
		fs.symlinkSync(developerAgentDir, path.join(tempHome, ".omp", "plugins"), "junction");
		const result = await runChildTest<{ linked: string; isolated: string }>(
			scratch,
			home,
			`import { test } from "bun:test";
import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("resolves the plugin paths", () => {
	const linked = getPluginsLockfile(${JSON.stringify(tempHome)});
	console.log("RESULT " + JSON.stringify({ linked, isolated: getPluginsLockfile() }));
});
`,
		);
		expect(result.linked).toBe(result.isolated);
	}, 30_000);

	// A temp home's plugins directory may be its own while an entry in it, or in its node_modules,
	// links to the developer's: a test that reuses the developer's installed packages. An install or
	// `link` there would replace the developer's packages, so the whole plugins directory is
	// isolated, also where the link's target does not exist yet: a write through it would create the
	// developer's file. A link to a directory outside the developer's state keeps the temp home's.
	it.each([
		["its node_modules", "node_modules", "node_modules", true],
		["a scope in its node_modules", "node_modules/@scope", "node_modules/@scope", true],
		["its package.json", "package.json", "package.json", true],
		["its package.json, to a developer file that does not exist yet", "package.json", "missing.json", true],
		["a directory outside the developer's state", "node_modules", null, false],
	] as const)(
		"resolves a temp home's plugins directory with a link from %s accordingly",
		async (_label, entry, developerEntry, isolated) => {
			const home = path.join(scratch, "developer-home");
			const developerPlugins = path.join(home, ".omp", "plugins");
			const elsewhere = path.join(scratch, "elsewhere");
			const tempPlugins = path.join(scratch, "temp-home", ".omp", "plugins");
			fs.mkdirSync(path.join(developerPlugins, "node_modules", "@scope"), { recursive: true });
			fs.writeFileSync(path.join(developerPlugins, "package.json"), "{}");
			fs.mkdirSync(elsewhere);
			fs.mkdirSync(path.dirname(path.join(tempPlugins, entry)), { recursive: true });
			const target = developerEntry === null ? elsewhere : path.join(developerPlugins, developerEntry);
			const type = fs.existsSync(target) && fs.statSync(target).isDirectory() ? "junction" : "file";
			fs.symlinkSync(target, path.join(tempPlugins, entry), type);
			const tempHome = path.join(scratch, "temp-home");
			const result = await runChildTest<{ linked: string; own: string }>(
				scratch,
				home,
				`import { test } from "bun:test";
import { getPluginsNodeModules } from ${JSON.stringify(utilsUrl)};

test("resolves the plugin paths", () => {
	const linked = getPluginsNodeModules(${JSON.stringify(tempHome)});
	console.log("RESULT " + JSON.stringify({ linked, own: getPluginsNodeModules() }));
});
`,
			);
			expect(result.linked).toBe(isolated ? result.own : path.join(tempPlugins, "node_modules"));
		},
		30_000,
	);

	// A profile's plugins directory is the developer's too, whether the profile is active when
	// pi-utils loads or is chosen later (or never), and also where it links into a dotfiles
	// checkout, so a temp home whose plugins directory links to one names the developer's files.
	it.each([
		["the active profile's", { OMP_PROFILE: "work" }, false],
		["a profile that is not active", {}, false],
		["the active profile's, a link into a dotfiles checkout", { OMP_PROFILE: "work" }, true],
		["a profile that is not active, a link into a dotfiles checkout", {}, true],
	] as const)(
		"resolves a temp home whose plugins directory links to %s to the isolated paths",
		async (_label, profileEnv, inDotfiles) => {
			const home = path.join(scratch, "developer-home");
			const profilePlugins = path.join(home, ".omp", "profiles", "work", "plugins");
			const tempHome = path.join(scratch, "temp-home");
			if (inDotfiles) {
				const dotfilesPlugins = path.join(scratch, "dotfiles", "plugins");
				fs.mkdirSync(dotfilesPlugins, { recursive: true });
				fs.mkdirSync(path.dirname(profilePlugins), { recursive: true });
				fs.symlinkSync(dotfilesPlugins, profilePlugins, "junction");
			} else {
				fs.mkdirSync(profilePlugins, { recursive: true });
			}
			fs.mkdirSync(path.join(tempHome, ".omp"), { recursive: true });
			fs.symlinkSync(profilePlugins, path.join(tempHome, ".omp", "plugins"), "junction");
			const result = await runChildTest<{ linked: string; isolated: string }>(
				scratch,
				home,
				`import { test } from "bun:test";
import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("resolves the plugin paths", () => {
	const linked = getPluginsLockfile(${JSON.stringify(tempHome)});
	console.log("RESULT " + JSON.stringify({ linked, isolated: getPluginsLockfile() }));
});
`,
				profileEnv,
			);
			expect(result.linked).toBe(result.isolated);
		},
		30_000,
	);

	// A profiles directory the developer can pass through but not list hides which profiles it
	// holds, so the check cannot rule out that a resolved path is one of their plugins directories.
	// Permissions do not stop root from listing, and Windows has no such mode.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"resolves a temp home linked through a profile in a profiles directory the developer cannot list to the isolated paths",
		async () => {
			const home = path.join(scratch, "developer-home");
			const profiles = path.join(home, ".omp", "profiles");
			const profilePlugins = path.join(profiles, "work", "plugins");
			const dotfilesPlugins = path.join(scratch, "dotfiles", "plugins");
			const tempHome = path.join(scratch, "temp-home");
			fs.mkdirSync(dotfilesPlugins, { recursive: true });
			fs.mkdirSync(path.dirname(profilePlugins), { recursive: true });
			fs.symlinkSync(dotfilesPlugins, profilePlugins, "junction");
			fs.mkdirSync(path.join(tempHome, ".omp"), { recursive: true });
			fs.symlinkSync(profilePlugins, path.join(tempHome, ".omp", "plugins"), "junction");
			fs.chmodSync(profiles, 0o100);
			try {
				const result = await runChildTest<{ linked: string; isolated: string }>(
					scratch,
					home,
					`import { test } from "bun:test";
import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("resolves the plugin paths", () => {
	const linked = getPluginsLockfile(${JSON.stringify(tempHome)});
	console.log("RESULT " + JSON.stringify({ linked, isolated: getPluginsLockfile() }));
});
`,
				);
				expect(result.linked).toBe(result.isolated);
			} finally {
				fs.chmodSync(profiles, 0o700);
			}
		},
		30_000,
	);

	// A `bun test` process emits no `exit`, also after a timeout, so the plugin state directory it
	// made outlives it; the next test process that makes one removes those of stopped processes.
	// The OS temp dir is shared, so only a directory in the generated name form goes: not another
	// entry with that prefix, not a name the generator cannot make (a zero-padded pid, a UUID that
	// is not version 4), not a file, not a link (whose target must survive), and not a directory
	// without the marker file a test process puts in its own. A directory named for another pid
	// namespace stays too: there its pid may name a live process. A Linux process
	// that cannot read its own namespace removes nothing; the next test covers that.
	it.skipIf(OWN_PID_NAMESPACE === undefined)(
		"removes the plugin state directories of stopped test processes and nothing else",
		async () => {
			const home = path.join(scratch, "developer-home");
			const tmp = path.join(scratch, "tmp");
			fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
			const stopped = Bun.spawn([process.execPath, "-e", ""]);
			await stopped.exited;
			const namespace = OWN_PID_NAMESPACE ?? "0";
			const otherNamespace = namespace === "0" ? "1" : String(Number(namespace) + 1);
			const named = (pid: number, ns = namespace) =>
				path.join(tmp, `omp-test-plugins-${pid}-${ns}-${crypto.randomUUID()}`);
			const stoppedDir = named(stopped.pid);
			const liveDir = named(process.pid);
			const otherNamespaceDir = named(stopped.pid, otherNamespace);
			const otherDir = path.join(tmp, `omp-test-plugins-${stopped.pid}-backup`);
			const paddedPidDir = path.join(tmp, `omp-test-plugins-0${stopped.pid}-${namespace}-${crypto.randomUUID()}`);
			const nilUuidDir = path.join(
				tmp,
				`omp-test-plugins-${stopped.pid}-${namespace}-00000000-0000-0000-0000-000000000000`,
			);
			const namedFile = named(stopped.pid);
			const namedLink = named(stopped.pid);
			const unmarkedDir = named(stopped.pid);
			const linkTarget = path.join(scratch, "link-target");
			const startTimeDir = path.join(tmp, `omp-test-plugins-${stopped.pid}-${namespace}-4242`);
			for (const dir of [
				stoppedDir,
				startTimeDir,
				liveDir,
				otherNamespaceDir,
				otherDir,
				paddedPidDir,
				nilUuidDir,
				linkTarget,
			]) {
				fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
				fs.writeFileSync(path.join(dir, ".omp-test-plugin-state"), "");
			}
			fs.mkdirSync(path.join(unmarkedDir, "plugins"), { recursive: true });
			fs.writeFileSync(namedFile, "");
			fs.symlinkSync(linkTarget, namedLink, "junction");
			await runChildTest(
				scratch,
				home,
				`import { test } from "bun:test";
import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("resolves the plugin paths", () => {
	console.log("RESULT " + JSON.stringify({ lockfile: getPluginsLockfile() }));
});
`,
				{ TMPDIR: tmp, TMP: tmp, TEMP: tmp },
			);
			const kept = [
				liveDir,
				otherNamespaceDir,
				otherDir,
				paddedPidDir,
				nilUuidDir,
				unmarkedDir,
				namedFile,
				namedLink,
				path.join(linkTarget, "plugins"),
			];
			expect({
				stopped: fs.existsSync(stoppedDir),
				startTime: fs.existsSync(startTimeDir),
				lost: kept.filter(entry => !fs.existsSync(entry)),
			}).toEqual({
				stopped: false,
				startTime: false,
				lost: [],
			});
		},
		30_000,
	);

	// The cleanup removes only a directory with the marker, so the directory a test process makes
	// must carry it: the next test process then removes it once the first has stopped.
	it.skipIf(OWN_PID_NAMESPACE === undefined)(
		"removes the plugin state directory a stopped test process made",
		async () => {
			const home = path.join(scratch, "developer-home");
			const tmp = path.join(scratch, "tmp");
			fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
			fs.mkdirSync(tmp);
			const source = `import { test } from "bun:test";
import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("resolves the plugin paths", () => {
	console.log("RESULT " + JSON.stringify({ lockfile: getPluginsLockfile() }));
});
`;
			const env = { TMPDIR: tmp, TMP: tmp, TEMP: tmp };
			const first = await runChildTest<{ lockfile: string }>(scratch, home, source, env);
			const firstRoot = path.dirname(path.dirname(first.lockfile));
			const marked = fs.existsSync(path.join(firstRoot, ".omp-test-plugin-state"));
			const second = await runChildTest<{ lockfile: string }>(scratch, home, source, env);
			expect({
				marked,
				firstRemoved: !fs.existsSync(firstRoot),
				secondKept: fs.existsSync(path.dirname(path.dirname(second.lockfile))),
			}).toEqual({ marked: true, firstRemoved: true, secondKept: true });
		},
		30_000,
	);

	// The OS temp dir can be shared between users. A stopped process's directory that another user
	// owns stays: it is not this user's to remove. The child reports another owner for one
	// directory, because a test cannot make a directory another user owns without privileges.
	it.skipIf(OWN_PID_NAMESPACE === undefined || process.getuid === undefined)(
		"keeps a stopped test process's plugin state directory that another user owns",
		async () => {
			const home = path.join(scratch, "developer-home");
			const tmp = path.join(scratch, "tmp");
			fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
			const stopped = Bun.spawn([process.execPath, "-e", ""]);
			await stopped.exited;
			const named = () =>
				path.join(tmp, `omp-test-plugins-${stopped.pid}-${OWN_PID_NAMESPACE ?? "0"}-${crypto.randomUUID()}`);
			const ownDir = named();
			const otherUserDir = named();
			for (const dir of [ownDir, otherUserDir]) {
				fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
				fs.writeFileSync(path.join(dir, ".omp-test-plugin-state"), "");
			}
			await runChildTest(
				scratch,
				home,
				`import { spyOn, test } from "bun:test";
import * as realFs from "node:fs";

test("resolves the plugin paths", async () => {
	const lstatSync = realFs.lstatSync as (...args: unknown[]) => realFs.Stats;
	spyOn(realFs, "lstatSync").mockImplementation(((target: string, ...rest: unknown[]) => {
		const stat = lstatSync(target, ...rest);
		if (target !== ${JSON.stringify(otherUserDir)}) return stat;
		return new Proxy(stat, {
			get: (real, key) => {
				const value = Reflect.get(real, key, real);
				if (key === "uid") return value + 1;
				return typeof value === "function" ? value.bind(real) : value;
			},
		});
	}) as typeof realFs.lstatSync);
	const { getPluginsLockfile } = await import(${JSON.stringify(utilsUrl)});
	console.log("RESULT " + JSON.stringify({ lockfile: getPluginsLockfile() }));
});
`,
				{ TMPDIR: tmp, TMP: tmp, TEMP: tmp },
			);
			expect({ own: fs.existsSync(ownDir), otherUser: fs.existsSync(otherUserDir) }).toEqual({
				own: false,
				otherUser: true,
			});
		},
		30_000,
	);
	// On Linux a pid namespace is known only from `/proc/self/ns/pid`. When that cannot be read, a
	// stopped-looking pid may belong to a live process in another namespace, so nothing is removed.
	it.skipIf(process.platform !== "linux")(
		"removes nothing when it cannot read its own pid namespace",
		async () => {
			const home = path.join(scratch, "developer-home");
			const tmp = path.join(scratch, "tmp");
			fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
			const stopped = Bun.spawn([process.execPath, "-e", ""]);
			await stopped.exited;
			const namespace = OWN_PID_NAMESPACE ?? "0";
			const kept = [namespace, "0"].map(ns =>
				path.join(tmp, `omp-test-plugins-${stopped.pid}-${ns}-${crypto.randomUUID()}`),
			);
			for (const dir of kept) {
				fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
				fs.writeFileSync(path.join(dir, ".omp-test-plugin-state"), "");
			}
			const result = await runChildTest<{ lockfile: string }>(
				scratch,
				home,
				`import { spyOn, test } from "bun:test";
import * as realFs from "node:fs";

test("resolves the plugin paths", async () => {
	const readlinkSync = realFs.readlinkSync as (...args: unknown[]) => unknown;
	spyOn(realFs, "readlinkSync").mockImplementation(((target: string, ...rest: unknown[]) => {
		if (target === "/proc/self/ns/pid") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		return readlinkSync(target, ...rest);
	}) as typeof realFs.readlinkSync);
	const { getPluginsLockfile } = await import(${JSON.stringify(utilsUrl)});
	console.log("RESULT " + JSON.stringify({ lockfile: getPluginsLockfile() }));
});
`,
				{ TMPDIR: tmp, TMP: tmp, TEMP: tmp },
			);
			expect({
				isolated: path.basename(path.dirname(path.dirname(result.lockfile))).startsWith("omp-test-plugins-"),
				lost: kept.filter(entry => !fs.existsSync(entry)),
			}).toEqual({ isolated: true, lost: [] });
		},
		30_000,
	);
});

/** Whether strace runs here and can trace a child: Linux, on PATH, and ptrace allowed. */
const STRACE =
	process.platform === "linux" && Bun.which("strace") !== null
		? Bun.spawnSync([
				"strace",
				"-qq",
				"-e",
				"trace=readlink,readlinkat",
				"-o",
				"/dev/null",
				process.execPath,
				"-e",
				"",
			]).exitCode === 0
		: false;

// A production omp loads these modules at every start, and the isolation above is only for the test
// runner: outside it, loading pi-utils and resolving the plugin paths reads no pid namespace.
describe("plugin state outside bun test", () => {
	let scratch = "";
	let home = "";

	beforeEach(() => {
		scratch = fs.mkdtempSync(path.join(os.tmpdir(), "omp-plugin-state-"));
		home = path.join(scratch, "home");
		fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(scratch, { recursive: true, force: true });
	});

	/**
	 * Runs `source` with `bun`, not `bun test`, behind `prefix`, with `home` as its HOME, and returns the
	 * JSON it printed after `RESULT `.
	 */
	async function runOutsideRunner<T>(source: string, prefix: string[] = []): Promise<T> {
		fs.writeFileSync(path.join(scratch, "child.ts"), source);
		const child = Bun.spawn([...prefix, process.execPath, "./child.ts"], {
			cwd: scratch,
			env: {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				NODE_ENV: undefined,
				BUN_ENV: undefined,
				XDG_DATA_HOME: undefined,
				PI_CONFIG_DIR: undefined,
				PI_CODING_AGENT_DIR: undefined,
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_TEST_RUNTIME: undefined,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		const line = `${stdout}\n${stderr}`.split("\n").find(entry => entry.startsWith("RESULT "));
		if (exitCode !== 0 || !line) throw new Error(`${stdout}\n${stderr}`);
		return JSON.parse(line.slice("RESULT ".length));
	}

	// The child loads pi-utils only here, so a spy it sets first is in place when pi-utils loads. The
	// paths are a production omp's for HOME `home`: they show the child runs outside the test runner.
	const resolvePaths = `const { getMarketplacesRegistryPath, getPluginsLockfile } = await import(${JSON.stringify(utilsUrl)});
const paths = [getPluginsLockfile(), getMarketplacesRegistryPath()];`;
	const productionPaths = () => [
		path.join(home, ".omp", "plugins", "omp-plugins.lock.json"),
		path.join(home, ".omp", "marketplaces.json"),
	];

	it("loads pi-utils and resolves the plugin paths without reading the pid namespace", async () => {
		const result = await runOutsideRunner<{ read: string[]; paths: string[] }>(
			`import { spyOn } from "bun:test";
import * as fs from "node:fs";

const readlinkSync = fs.readlinkSync as (...args: unknown[]) => unknown;
const read: string[] = [];
spyOn(fs, "readlinkSync").mockImplementation(((target: unknown, ...rest: unknown[]) => {
	read.push(String(target));
	return readlinkSync(target, ...rest);
}) as typeof fs.readlinkSync);
${resolvePaths}
console.log("RESULT " + JSON.stringify({ read, paths }));
`,
		);
		expect(result).toEqual({ read: [], paths: productionPaths() });
	}, 30_000);

	// The start environment and the process start time (`/proc/self/environ`, `/proc/self/stat`) are
	// read for the test runner's check alone: outside it, loading pi-utils reads neither for plugin
	// state. On Linux, env.ts reads `/proc/self/environ` once for its own launch environment.
	it("loads pi-utils and resolves the plugin paths without reading the start environment or start time", async () => {
		const result = await runOutsideRunner<{ read: string[]; paths: string[] }>(
			`import { spyOn } from "bun:test";
import * as fs from "node:fs";

const readFileSync = fs.readFileSync as (...args: unknown[]) => unknown;
const read: string[] = [];
spyOn(fs, "readFileSync").mockImplementation(((target: unknown, ...rest: unknown[]) => {
	if (String(target).startsWith("/proc/")) read.push(String(target));
	return readFileSync(target, ...rest);
}) as typeof fs.readFileSync);
${resolvePaths}
console.log("RESULT " + JSON.stringify({ read, paths }));
`,
		);
		expect(result).toEqual({
			read: process.platform === "linux" ? ["/proc/self/environ"] : [],
			paths: productionPaths(),
		});
	}, 30_000);

	// The same, as the kernel sees it: no readlink of `/proc/self/ns/pid` from any thread. The trace
	// must hold other readlinks (Bun's own module resolution), or it saw nothing at all.
	it.skipIf(!STRACE)(
		"loads pi-utils and resolves the plugin paths with no pid namespace readlink in the trace",
		async () => {
			const trace = path.join(scratch, "trace.txt");
			const result = await runOutsideRunner<{ paths: string[] }>(
				`${resolvePaths}
console.log("RESULT " + JSON.stringify({ paths }));
`,
				["strace", "-f", "-qq", "-e", "trace=readlink,readlinkat", "-o", trace],
			);
			const calls = fs
				.readFileSync(trace, "utf8")
				.split("\n")
				.filter(entry => /\breadlink(at)?\(/.test(entry));
			expect({
				paths: result.paths,
				traced: calls.length > 0,
				pidNamespace: calls.filter(entry => entry.includes('"/proc/self/ns/pid"')),
			}).toEqual({ paths: productionPaths(), traced: true, pidNamespace: [] });
		},
		30_000,
	);
});
