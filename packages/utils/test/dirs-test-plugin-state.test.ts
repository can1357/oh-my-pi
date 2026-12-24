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

const utilsUrl = pathToFileURL(Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir)).href;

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
	// is not version 4), not a file, and not a link (whose target must survive). A directory named
	// for another pid namespace stays too: there its pid may name a live process. A Linux process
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
			const linkTarget = path.join(scratch, "link-target");
			for (const dir of [stoppedDir, liveDir, otherNamespaceDir, otherDir, paddedPidDir, nilUuidDir, linkTarget]) {
				fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
			}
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
				namedFile,
				namedLink,
				path.join(linkTarget, "plugins"),
			];
			expect({ stopped: fs.existsSync(stoppedDir), lost: kept.filter(entry => !fs.existsSync(entry)) }).toEqual({
				stopped: false,
				lost: [],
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
			for (const dir of kept) fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
			const result = await runChildTest<{ lockfile: string }>(
				scratch,
				home,
				`import { mock, test } from "bun:test";
import * as realFs from "node:fs";

test("resolves the plugin paths", async () => {
	const readlinkSync = realFs.readlinkSync;
	mock.module("node:fs", () => ({
		...realFs,
		readlinkSync: (target: string, ...rest: unknown[]) => {
			if (target === "/proc/self/ns/pid") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			return (readlinkSync as (...args: unknown[]) => unknown)(target, ...rest);
		},
	}));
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
