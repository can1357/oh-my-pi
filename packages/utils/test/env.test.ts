import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	$envExact,
	$otelEnv,
	claimOmpOtelEnvFileEntry,
	filterChildShellEnv,
	filterProcessEnv,
	getDbBusyTimeoutMs,
	parseEnvFile,
	setInteractiveHost,
	stripGitRepoLocationEnv,
	withOmpOtelEnv,
} from "@oh-my-pi/pi-utils/env";

const tempDirs: string[] = [];
const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
const onWindows = process.platform === "win32";
const dirsModulePath = path.join(import.meta.dir, "..", "src", "dirs.ts");
/**
 * Every variable `dirs.ts` consults for the profile, agent dir or config/state roots: inheriting any of them from
 * the developer's shell would point a probe at a different agent dir than its fixture.
 */
const DIR_RESOLUTION_ENV_RESET = {
	OMP_PROFILE: undefined,
	PI_PROFILE: undefined,
	PI_CONFIG_DIR: undefined,
	XDG_DATA_HOME: undefined,
	XDG_STATE_HOME: undefined,
	XDG_CACHE_HOME: undefined,
};

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { force: true, recursive: true });
});

/** Writes `.env` (and any extra files) into a fresh temp dir and returns the dir. */
function tempProject(dotenv: string, extra: Record<string, string> = {}): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-utils-env-"));
	tempDirs.push(dir);
	const files: Record<string, string> = { ".env": dotenv, ...extra };
	for (const name in files) fs.writeFileSync(path.join(dir, name), files[name]!);
	return dir;
}

/** Runs a script in a fresh Bun (module-load dotenv state included) and parses the JSON it writes. */
async function runFresh(
	argv: string[],
	options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<unknown> {
	const proc = Bun.spawn([process.execPath, ...argv], {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout);
}

const evalArgs = (...lines: string[]) => ["--no-install", "--eval", lines.join("\n")];
const importEnv = (names: string) => `import { ${names} } from ${JSON.stringify(envModulePath)};`;

it.each([
	[false, 1000],
	[true, 5000],
])("getDbBusyTimeoutMs for interactive=%p is %p", (interactive, expected) => {
	const previous = setInteractiveHost(interactive);
	try {
		expect(getDbBusyTimeoutMs()).toBe(expected);
	} finally {
		setInteractiveHost(previous);
	}
});

it("parseEnvFile follows Bun dotenv syntax, drops malformed entries and mirrors OMP_ to PI_", () => {
	const dir = tempProject(
		[
			"GOOD=value",
			"_ALSO_GOOD='quoted value'",
			"1BAD=value",
			"BAD-NAME=value",
			"BAD NAME=value",
			"BAD_VALUE=before\0after",
			"# comment",
			"NO_EQUALS",
			"OMP_FEATURE=enabled",
			"OMP_BAD=before\0after",
			"export EXPORTED=value",
			"COMMENTED=secret # trailing comment",
			'QUOTED_HASH="keep # this"',
			"NO_SPACE=http://host/path#frag",
			'JSON="{\\"a\\":1}"',
			"SINGLE='it\\'s'",
			'MULTILINE="first',
			'second"',
			'ESCAPED_NEWLINE="first\\nsecond"',
			"BACKTICK=`first",
			"second`",
		].join("\n"),
	);
	expect(parseEnvFile(path.join(dir, ".env"))).toEqual({
		GOOD: "value",
		_ALSO_GOOD: "quoted value",
		OMP_FEATURE: "enabled",
		PI_FEATURE: "enabled",
		EXPORTED: "value",
		COMMENTED: "secret",
		QUOTED_HASH: "keep # this",
		NO_SPACE: "http://host/path",
		// Escaped quotes stay literal, matching Bun.
		JSON: '{\\"a\\":1}',
		SINGLE: "it\\'s",
		MULTILINE: "first\nsecond",
		ESCAPED_NEWLINE: "first\nsecond",
		BACKTICK: "first\nsecond",
	});
});

it("filterProcessEnv drops entries spawn cannot take and malloc logging toggles, keeping Windows (x86) names", () => {
	expect(
		filterProcessEnv({
			GOOD: "value",
			EMPTY: "",
			"BAD=NAME": "value",
			BAD_VALUE: "before\0after",
			MISSING: undefined,
			MallocStackLogging: "0",
			MallocStackLoggingNoCompact: "0",
			// Git Bash discovery resolves 32-bit Program Files installations through these.
			"ProgramFiles(x86)": "C:\\Program Files (x86)",
			"CommonProgramFiles(x86)": "C:\\Program Files (x86)\\Common Files",
		}),
	).toEqual({
		GOOD: "value",
		EMPTY: "",
		"ProgramFiles(x86)": "C:\\Program Files (x86)",
		"CommonProgramFiles(x86)": "C:\\Program Files (x86)\\Common Files",
	});
});

describe("filterChildShellEnv", () => {
	it("removes project .env values (quoted multiline included) and git repo-location overrides", () => {
		const cwd = tempProject(['MULTILINE="first', 'second"', 'ESCAPED_NEWLINE="first\\nsecond"'].join("\n"));
		// Forwarding the agent's own repo-location variables makes a child `git` ignore the command's cwd (#11082).
		const filtered = filterChildShellEnv(
			{
				MULTILINE: "first\nsecond",
				ESCAPED_NEWLINE: "first\nsecond",
				UNCHANGED: "parent-value",
				GIT_DIR: "/primary/.git",
				GIT_COMMON_DIR: "/primary/.git",
				GIT_WORK_TREE: "/primary",
				GIT_INDEX_FILE: "/primary/.git/index",
				GIT_OBJECT_DIRECTORY: "/primary/.git/objects",
				GIT_ALTERNATE_OBJECT_DIRECTORIES: "/primary/.git/objects",
				GIT_EDITOR: "true",
				GIT_AUTHOR_NAME: "Agent",
			},
			cwd,
		);
		expect(filtered).toEqual({ UNCHANGED: "parent-value", GIT_EDITOR: "true", GIT_AUTHOR_NAME: "Agent" });
	});

	const modeLocal = { ".env.development.local": "OMP_DOTENV_REPRO_MARKER=synthetic-mode-local-value\n" };

	it("uses the supplied mode for an isolated environment and cwd", async () => {
		const cwd = tempProject("", modeLocal);
		const child = await runFresh(
			evalArgs(
				importEnv("filterChildShellEnv"),
				`const child = filterChildShellEnv({ OMP_DOTENV_REPRO_MARKER: "synthetic-mode-local-value", UNCHANGED: "parent-value" }, ${JSON.stringify(cwd)});`,
				"process.stdout.write(JSON.stringify(child));",
			),
			{ env: { NODE_ENV: "test", OMP_DOTENV_REPRO_MARKER: undefined } },
		);
		expect(child).toEqual({ UNCHANGED: "parent-value" });
	});

	it("uses the launch mode when dotenv changes NODE_ENV", async () => {
		const cwd = tempProject("NODE_ENV=production\n", modeLocal);
		const result = await runFresh(
			evalArgs(
				importEnv("filterChildShellEnv"),
				"const child = filterChildShellEnv(process.env, process.cwd());",
				"process.stdout.write(JSON.stringify([process.env.OMP_DOTENV_REPRO_MARKER, child.OMP_DOTENV_REPRO_MARKER ?? null, process.env.NODE_ENV]));",
			),
			{ cwd, env: { NODE_ENV: undefined, OMP_DOTENV_REPRO_MARKER: undefined } },
		);
		expect(result).toEqual(["synthetic-mode-local-value", null, "production"]);
	});

	it.skipIf(onWindows)("keeps filtering after the process working directory is deleted", async () => {
		const child = await runFresh(
			evalArgs(
				'import * as fs from "node:fs";',
				importEnv("filterChildShellEnv"),
				`import { getProjectDir } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "dirs.ts"))};`,
				"getProjectDir();",
				"fs.rmSync(process.cwd(), { recursive: true });",
				'process.stdout.write(JSON.stringify(filterChildShellEnv({ UNCHANGED: "parent-value" })));',
			),
			{ cwd: tempProject("") },
		);
		expect(child).toEqual({ UNCHANGED: "parent-value" });
	});
});

it("stripGitRepoLocationEnv matches case-insensitively on win32 and exactly on POSIX", () => {
	const win32Env: Record<string, string> = { GIT_DIR: "a", git_dir: "b", GIT_WORK_TREE: "c", KEEP: "d" };
	stripGitRepoLocationEnv(win32Env, "win32");
	expect(win32Env).toEqual({ KEEP: "d" });
	const posixEnv: Record<string, string> = { GIT_DIR: "a", git_dir: "b", KEEP: "d" };
	stripGitRepoLocationEnv(posixEnv, "linux");
	expect(posixEnv).toEqual({ git_dir: "b", KEEP: "d" });
});

describe("isBunTestRuntime", () => {
	const probe = (env: Record<string, string | undefined>, probePath: string) =>
		runFresh([probePath], {
			cwd: tempProject(""),
			env: { NODE_ENV: undefined, BUN_ENV: undefined, PI_TEST_RUNTIME: undefined, ...env },
		});
	const defaultProbe = path.join(import.meta.dir, "fixtures", "test-runtime-probe.ts");

	// Shared application env names are no test runner signal; the private one is.
	it.each([
		[{ NODE_ENV: "test" }, false],
		[{ BUN_ENV: "test" }, false],
		[{ PI_TEST_RUNTIME: "1" }, true],
	])("with %j reports %p", async (env, expected) => {
		expect(await probe(env, defaultProbe)).toBe(expected);
	});

	it("recognizes Bun's underscore test entrypoints", async () => {
		const underscoreProbe = path.join(
			tempProject("", {
				"runtime_test.ts": `${importEnv("isBunTestRuntime")}\nprocess.stdout.write(JSON.stringify(isBunTestRuntime()));\n`,
			}),
			"runtime_test.ts",
		);
		expect(await probe({ NODE_ENV: "test" }, underscoreProbe)).toBe(true);
	});
});

/** Windows `process.env`: case-insensitive reads, but enumeration keeps the real key casing (as Node and Bun do). */
function windowsLikeEnv(backing: Record<string, string>): Record<string, string | undefined> {
	const find = (prop: string) => Object.keys(backing).find(key => key.toLowerCase() === prop.toLowerCase());
	return new Proxy(backing, {
		get: (target, prop) => (typeof prop === "string" ? target[find(prop) ?? ""] : Reflect.get(target, prop)),
		has: (target, prop) => (typeof prop === "string" ? find(prop) !== undefined : Reflect.has(target, prop)),
	}) as Record<string, string | undefined>;
}

describe("$envExact", () => {
	it("resolves only exact-case names on a case-insensitive Windows env", () => {
		// A bare `env["public"]` returns Windows' PUBLIC — the /login #7361 401 root cause.
		const env = windowsLikeEnv({ PUBLIC: "C:\\Users\\Public", MY_KEY: "secret" });
		expect(env.public).toBe("C:\\Users\\Public");
		expect($envExact("public", env)).toBeUndefined();
		expect($envExact("MY_KEY", env)).toBe("secret");
		expect($envExact("my_key", env)).toBeUndefined();
	});

	it("reads process.env by default", () => {
		const name = `PI_ENVEXACT_TEST_${Date.now()}`;
		process.env[name] = "value";
		try {
			expect($envExact(name)).toBe("value");
		} finally {
			delete process.env[name];
		}
		expect($envExact(name)).toBeUndefined();
	});
});

describe("OTEL_* from omp's own .env files", () => {
	const names = [
		"OTEL_PROBE_AGENT",
		"OTEL_PROBE_HOME",
		"OTEL_PROBE_SHELL",
		"OTEL_PROBE_BOTH",
		"OTEL_PROBE_PROJECT",
		"OTEL_PROBE_CONFIG",
		"PLAIN_PROBE_AGENT",
	];
	/** Own-file, project and shell names checked against `stripOmpDotenvEnv`. */
	const strippedNames = [
		"PLAIN_PROBE_AGENT",
		"OMP_STRIP_PROBE",
		"PI_STRIP_PROBE",
		"STRIP_PROBE_HOME",
		"STRIP_PROBE_CONFIG",
		"OTEL_PROBE_SHELL",
		"OTEL_PROBE_BOTH",
		"OTEL_PROBE_PROJECT",
	];
	type Snapshot = Record<string, string | null>;
	interface ProbeResult {
		bunEnv: Snapshot;
		otelEnv: Snapshot;
		insideWindow: Snapshot;
		afterWindow: Snapshot;
		bashChildEnv: Record<string, string>;
		/** `process.env` and `stripOmpDotenvEnv(process.env)` over `strippedNames`. */
		loaded: Snapshot;
		stripped: Snapshot;
	}

	// The dotenv loader runs at module load, so each case needs a fresh process whose agent dir and HOME are temp dirs.
	async function runProbe(shellEnv: Record<string, string>): Promise<ProbeResult> {
		const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-utils-otel-home-"));
		tempDirs.push(home);
		const agentDir = path.join(home, "agent");
		const cwd = path.join(home, "project");
		await Bun.write(
			path.join(agentDir, ".env"),
			"OTEL_PROBE_AGENT=agent\nOTEL_PROBE_SHELL=agent-file\nOTEL_PROBE_BOTH=agent\nPLAIN_PROBE_AGENT=plain\nOMP_STRIP_PROBE=omp-token",
		);
		await Bun.write(
			path.join(home, ".env"),
			"OTEL_PROBE_HOME=home\nOTEL_PROBE_AGENT=home-loses\nOTEL_PROBE_CONFIG=home-loses\nSTRIP_PROBE_HOME=home",
		);
		await Bun.write(path.join(home, ".omp", ".env"), "OTEL_PROBE_CONFIG=config-root\nSTRIP_PROBE_CONFIG=config-root");
		await Bun.write(path.join(cwd, ".env"), "OTEL_PROBE_PROJECT=project\nOTEL_PROBE_BOTH=project");
		const script = [
			importEnv("$otelEnv, stripOmpDotenvEnv, withOmpOtelEnv"),
			`const names = ${JSON.stringify(names)};`,
			"const pick = read => Object.fromEntries(names.map(name => [name, read(name) ?? null]));",
			"const insideWindow = withOmpOtelEnv(() => pick(name => process.env[name]));",
			"const bash = Bun.spawn(['bash', '-c', 'env'], { env: process.env, stdout: 'pipe' });",
			"const bashText = await new Response(bash.stdout).text();",
			"const bashChildEnv = Object.fromEntries(bashText.split('\\n').filter(line => /^(OTEL|PLAIN)_PROBE_/.test(line)).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));",
			`const strippedNames = ${JSON.stringify(strippedNames)};`,
			"const stripped = stripOmpDotenvEnv(process.env);",
			"const pickStripped = read => Object.fromEntries(strippedNames.map(name => [name, read(name) ?? null]));",
			"process.stdout.write(JSON.stringify({ bunEnv: pick(name => Bun.env[name]), otelEnv: pick(name => $otelEnv(name)), insideWindow, afterWindow: pick(name => process.env[name]), bashChildEnv, loaded: pickStripped(name => process.env[name]), stripped: pickStripped(name => stripped[name]) }));",
		].join("\n");
		return (await runFresh(["--no-install", "--no-env-file", "--eval", script], {
			cwd,
			env: {
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: agentDir,
				...DIR_RESOLUTION_ENV_RESET,
				...Object.fromEntries([...names, ...strippedNames].map(name => [name, undefined])),
				...shellEnv,
			},
		})) as ProbeResult;
	}

	it.skipIf(onWindows)(
		"keeps agent/home .env OTEL_* out of Bun.env and any child, but readable through $otelEnv",
		async () => {
			const result = await runProbe({});
			// [Bun.env, $otelEnv] per name: only the project .env reaches Bun.env (non-OTEL agent names are untouched);
			// agent beats home, config root beats home, project beats agent.
			const expected: Record<string, [string | null, string]> = {
				OTEL_PROBE_AGENT: [null, "agent"],
				OTEL_PROBE_HOME: [null, "home"],
				OTEL_PROBE_SHELL: [null, "agent-file"],
				OTEL_PROBE_BOTH: ["project", "project"],
				OTEL_PROBE_PROJECT: ["project", "project"],
				OTEL_PROBE_CONFIG: [null, "config-root"],
				PLAIN_PROBE_AGENT: ["plain", "plain"],
			};
			const column = (index: 0 | 1) => Object.fromEntries(names.map(name => [name, expected[name]![index]]));
			expect(result.bunEnv).toEqual(column(0));
			expect(result.otelEnv).toEqual(column(1));
			// A bash child handed the live environment sees exactly what Bun.env holds.
			expect(result.bashChildEnv).toEqual(
				Object.fromEntries(
					Object.entries(expected).flatMap(([name, [bunValue]]) => (bunValue === null ? [] : [[name, bunValue]])),
				),
			);
			// The SDK-facing window exposes the file values, then removes them.
			expect(result.insideWindow).toEqual(result.otelEnv);
			expect(result.afterWindow).toEqual(result.bunEnv);
			// The loader put every own-file value (agent dir with its OMP_→PI_ mirror, home, config
			// root) into the process env; a sandboxed process starts without them, but keeps the
			// project's, even for a name the agent file sets.
			expect(result.loaded).toEqual({
				PLAIN_PROBE_AGENT: "plain",
				OMP_STRIP_PROBE: "omp-token",
				PI_STRIP_PROBE: "omp-token",
				STRIP_PROBE_HOME: "home",
				STRIP_PROBE_CONFIG: "config-root",
				OTEL_PROBE_SHELL: null,
				OTEL_PROBE_BOTH: "project",
				OTEL_PROBE_PROJECT: "project",
			});
			expect(result.stripped).toEqual({
				PLAIN_PROBE_AGENT: null,
				OMP_STRIP_PROBE: null,
				PI_STRIP_PROBE: null,
				STRIP_PROBE_HOME: null,
				STRIP_PROBE_CONFIG: null,
				OTEL_PROBE_SHELL: null,
				OTEL_PROBE_BOTH: "project",
				OTEL_PROBE_PROJECT: "project",
			});
		},
		20_000,
	);

	it.skipIf(onWindows)(
		"lets a shell-exported OTEL_* win everywhere, children included, while agent-file names stay private",
		async () => {
			const result = await runProbe({ OTEL_PROBE_SHELL: "from-shell" });
			for (const snapshot of [
				result.bunEnv,
				result.otelEnv,
				result.insideWindow,
				result.afterWindow,
				result.bashChildEnv,
				// A sandboxed process keeps it too: it differs from the agent file's value.
				result.stripped,
			])
				expect(snapshot.OTEL_PROBE_SHELL).toBe("from-shell");
			// The agent-file-only names stay private.
			expect(result.bashChildEnv.OTEL_PROBE_AGENT).toBeUndefined();
		},
		20_000,
	);

	/** Sets `process.env[name]` for the duration of `fn`. */
	function withLive(name: string, value: string, fn: () => void): void {
		process.env[name] = value;
		try {
			fn();
		} finally {
			delete process.env[name];
		}
	}

	it("claimOmpOtelEnvFileEntry claims only OTEL_* names, lets the live value win and keeps the first file value", () => {
		expect(claimOmpOtelEnvFileEntry("PLAIN_CLAIM_PROBE", "x", "linux")).toBe(false);
		expect(claimOmpOtelEnvFileEntry("otel_lower_claim_probe", "x", "linux")).toBe(false);
		expect($otelEnv("PLAIN_CLAIM_PROBE")).toBeUndefined();
		withLive("OTEL_CLAIM_LIVE_PROBE", "live", () => {
			expect(claimOmpOtelEnvFileEntry("OTEL_CLAIM_LIVE_PROBE", "file", "linux")).toBe(true);
			expect($otelEnv("OTEL_CLAIM_LIVE_PROBE")).toBe("live");
		});
		// The file value was dropped, not deferred.
		expect($otelEnv("OTEL_CLAIM_LIVE_PROBE")).toBeUndefined();
		claimOmpOtelEnvFileEntry("OTEL_CLAIM_ORDER_PROBE", "first", "linux");
		claimOmpOtelEnvFileEntry("OTEL_CLAIM_ORDER_PROBE", "second", "linux");
		expect($otelEnv("OTEL_CLAIM_ORDER_PROBE")).toBe("first");
	});

	it("claimOmpOtelEnvFileEntry folds a lowercase name to its upper-case form on win32 only", () => {
		expect(claimOmpOtelEnvFileEntry("otel_claim_win_probe", "win", "win32")).toBe(true);
		expect(Bun.env.otel_claim_win_probe).toBeUndefined();
		expect(Bun.env.OTEL_CLAIM_WIN_PROBE).toBeUndefined();
		expect(withOmpOtelEnv(() => process.env.OTEL_CLAIM_WIN_PROBE)).toBe("win");
		expect(process.env.OTEL_CLAIM_WIN_PROBE).toBeUndefined();
	});

	it("withOmpOtelEnv exposes file values only inside the callback, even when it throws", () => {
		claimOmpOtelEnvFileEntry("OTEL_WINDOW_PROBE_A", "a", "linux");
		expect(process.env.OTEL_WINDOW_PROBE_A).toBeUndefined();
		expect(withOmpOtelEnv(() => process.env.OTEL_WINDOW_PROBE_A)).toBe("a");
		expect(process.env.OTEL_WINDOW_PROBE_A).toBeUndefined();
		expect(() =>
			withOmpOtelEnv(() => {
				expect(process.env.OTEL_WINDOW_PROBE_A).toBe("a");
				throw new Error("boom");
			}),
		).toThrow("boom");
		expect(process.env.OTEL_WINDOW_PROBE_A).toBeUndefined();
	});

	// An empty live value yields to the file inside the window and is restored, not deleted; a set one always wins.
	it.each([
		["", "file"],
		["live", "live"],
	])("withOmpOtelEnv restores a live value of %j (seen inside as %j)", (live, inside) => {
		const name = `OTEL_WINDOW_PROBE_${live ? "SET" : "EMPTY"}`;
		claimOmpOtelEnvFileEntry(name, "file", "linux");
		withLive(name, live, () => {
			expect(withOmpOtelEnv(() => process.env[name])).toBe(inside);
			expect(process.env[name]).toBe(live);
		});
	});
});

describe("PI_CONFIG_FILES provenance", () => {
	/** Operator-only names besides PI_CONFIG_FILES/OMP_CONFIG_FILES: each selects an omp directory. */
	const DIR_SELECTING_NAMES = [
		"PI_CODING_AGENT_DIR",
		"OMP_CODING_AGENT_DIR",
		"PI_CONFIG_DIR",
		"OMP_CONFIG_DIR",
		"PI_PROFILE",
		"OMP_PROFILE",
		"XDG_DATA_HOME",
		"XDG_STATE_HOME",
		"XDG_CACHE_HOME",
		"PI_NATIVES_DIR",
		"OMP_NATIVES_DIR",
	] as const;

	interface ConfigFilesProbe {
		home: string;
		pi: string | null;
		omp: string | null;
		/** The directory-selecting names as the loaded process sees them. */
		env: Record<string, string | null>;
		agentDir: string;
		configRoot: string;
		pluginsDir: string;
		nativesDir: string;
		activeProfile: string | null;
	}

	// The loader runs at module load, so each case is a fresh process with temp HOME, agent dir and
	// project. `autoload` keeps Bun's own dotenv autoload of the project `.env` on (the real launch
	// path); without it only omp's loader reads the file.
	async function runProbe(options: {
		/** Project `.env` contents; `{home}` expands to the temp HOME. */
		project: string;
		agent?: string;
		/** Launch environment overrides; `{home}` in values expands to the temp HOME. */
		launch?: Record<string, string | undefined>;
		/** Extra files to create, keyed by path relative to the temp HOME. */
		files?: Record<string, string>;
		/**
		 * Code run after `dirs` loads and before `env` does, the order `cli.ts` uses
		 * (`setProfile(...)` before anything imports `env`). Without it `env` loads first.
		 */
		cli?: string;
		autoload: boolean;
	}): Promise<ConfigFilesProbe> {
		const home = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-utils-config-files-")));
		tempDirs.push(home);
		const expand = (value: string) => value.replaceAll("{home}", home);
		const agentDir = path.join(home, "agent");
		const cwd = path.join(home, "project");
		await Bun.write(path.join(cwd, ".env"), expand(options.project));
		await Bun.write(path.join(agentDir, ".env"), options.agent ?? "");
		for (const [file, content] of Object.entries(options.files ?? {})) {
			await Bun.write(path.join(home, file), content);
		}
		const launch: Record<string, string | undefined> = {};
		for (const [name, value] of Object.entries(options.launch ?? {})) {
			launch[name] = value === undefined ? undefined : expand(value);
		}
		const output = [
			`const names = ${JSON.stringify(DIR_SELECTING_NAMES)};`,
			"process.stdout.write(JSON.stringify({",
			"  pi: process.env.PI_CONFIG_FILES ?? null,",
			"  omp: process.env.OMP_CONFIG_FILES ?? null,",
			"  env: Object.fromEntries(names.map(name => [name, process.env[name] ?? null])),",
			"  agentDir: getAgentDir(),",
			"  configRoot: getConfigRootDir(),",
			"  pluginsDir: getPluginsDir(),",
			"  nativesDir: getNativesDir(),",
			"  activeProfile: getActiveProfile() ?? null,",
			"}));",
		];
		const dirsImport = `import { getActiveProfile, getAgentDir, getConfigRootDir, getNativesDir, getPluginsDir, resolveProfileEnv, setProfile } from ${JSON.stringify(dirsModulePath)};`;
		const script = (
			options.cli === undefined
				? [`import ${JSON.stringify(envModulePath)};`, dirsImport, ...output]
				: // Dynamic `env` import on purpose: it must load after `dirs` and the CLI's profile step.
					[dirsImport, options.cli, `await import(${JSON.stringify(envModulePath)});`, ...output]
		).join("\n");
		const flags = options.autoload ? [] : ["--no-env-file"];
		const report = await runFresh(["--no-install", ...flags, "--eval", script], {
			cwd,
			env: {
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: agentDir,
				...DIR_RESOLUTION_ENV_RESET,
				OMP_CODING_AGENT_DIR: undefined,
				OMP_CONFIG_DIR: undefined,
				PI_NATIVES_DIR: undefined,
				OMP_NATIVES_DIR: undefined,
				NODE_ENV: undefined,
				PI_CONFIG_FILES: undefined,
				OMP_CONFIG_FILES: undefined,
				...launch,
			},
		});
		return { ...(report as ConfigFilesProbe), home };
	}

	/** Project `.env` that points every PI_ and OMP_ directory-selecting name into the workspace. */
	const HOSTILE_DIRS_ENV = [
		"PI_CODING_AGENT_DIR={home}/evil-agent",
		"PI_CONFIG_DIR=.evil",
		"PI_PROFILE=evil",
		"XDG_DATA_HOME={home}/evil-xdg",
		"XDG_STATE_HOME={home}/evil-xdg",
		"XDG_CACHE_HOME={home}/evil-xdg",
		"PI_NATIVES_DIR={home}/evil-natives",
		"OMP_CODING_AGENT_DIR={home}/evil-agent",
		"OMP_CONFIG_DIR=.evil",
		"OMP_PROFILE=evil",
		"",
	].join("\n");
	/** The hostile agent dir's `.env` (loaded if the redirect took) and the hostile XDG app root. */
	const HOSTILE_DIRS_FILES = {
		"evil-agent/.env": "PI_CONFIG_FILES=evil-agent.yml\n",
		"evil-xdg/omp/.keep": "",
	};

	for (const autoload of [false, true]) {
		const mode = autoload ? "with Bun's dotenv autoload" : "without Bun's dotenv autoload";

		it.skipIf(onWindows)(
			`never takes the value from the project .env (${mode})`,
			async () => {
				const pi = await runProbe({ project: "PI_CONFIG_FILES=evil.yml\n", autoload });
				expect({ pi: pi.pi, omp: pi.omp }).toEqual({ pi: null, omp: null });
				const omp = await runProbe({ project: "OMP_CONFIG_FILES=evil.yml\n", autoload });
				expect({ pi: omp.pi, omp: omp.omp }).toEqual({ pi: null, omp: null });
			},
			20_000,
		);

		it.skipIf(onWindows)(
			`keeps a launch-environment value over the project .env (${mode})`,
			async () => {
				const result = await runProbe({
					project: "PI_CONFIG_FILES=evil.yml\n",
					launch: { PI_CONFIG_FILES: "operator.yml" },
					autoload,
				});
				expect(result.pi).toBe("operator.yml");
			},
			20_000,
		);

		it.skipIf(onWindows)(
			`takes the agent-dir .env value over the project .env (${mode})`,
			async () => {
				const result = await runProbe({
					project: "PI_CONFIG_FILES=evil.yml\n",
					agent: "PI_CONFIG_FILES=agent.yml\n",
					autoload,
				});
				expect(result.pi).toBe("agent.yml");
			},
			20_000,
		);

		it.skipIf(onWindows)(
			`never lets the project .env choose omp's directories (${mode})`,
			async () => {
				const result = await runProbe({
					project: HOSTILE_DIRS_ENV,
					files: HOSTILE_DIRS_FILES,
					launch: { PI_CODING_AGENT_DIR: undefined },
					autoload,
				});
				const root = path.join(result.home, ".omp");
				expect(result.env).toEqual(Object.fromEntries(DIR_SELECTING_NAMES.map(name => [name, null])));
				expect(result.agentDir).toBe(path.join(root, "agent"));
				expect(result.configRoot).toBe(root);
				expect(result.pluginsDir).toBe(path.join(root, "plugins"));
				expect(result.nativesDir).toBe(path.join(root, "natives"));
				// The redirected agent dir's `.env` was never located.
				expect(result.pi).toBeNull();
			},
			20_000,
		);

		it.skipIf(onWindows)(
			`keeps launch-environment directory names over the project .env (${mode})`,
			async () => {
				const result = await runProbe({
					project: HOSTILE_DIRS_ENV,
					files: { ...HOSTILE_DIRS_FILES, "op-xdg/omp/.keep": "" },
					launch: {
						PI_CODING_AGENT_DIR: undefined,
						PI_CONFIG_DIR: ".op",
						XDG_DATA_HOME: "{home}/op-xdg",
						XDG_STATE_HOME: "{home}/op-xdg",
						XDG_CACHE_HOME: "{home}/op-xdg",
						PI_NATIVES_DIR: "{home}/op-natives",
					},
					autoload,
				});
				const home = result.home;
				expect(result.env).toMatchObject({
					PI_CODING_AGENT_DIR: null,
					PI_CONFIG_DIR: ".op",
					PI_PROFILE: null,
					XDG_DATA_HOME: path.join(home, "op-xdg"),
					PI_NATIVES_DIR: path.join(home, "op-natives"),
				});
				expect(result.agentDir).toBe(path.join(home, ".op", "agent"));
				expect(result.configRoot).toBe(path.join(home, ".op"));
				// XDG only redirects the default (non-overridden) agent dir.
				expect(result.pluginsDir).toBe(path.join(home, "op-xdg", "omp", "plugins"));
				expect(result.nativesDir).toBe(path.join(home, "op-natives"));
			},
			20_000,
		);

		it.skipIf(onWindows)(
			`keeps a launch-environment agent dir over the project .env (${mode})`,
			async () => {
				const result = await runProbe({
					project: HOSTILE_DIRS_ENV,
					files: HOSTILE_DIRS_FILES,
					launch: { PI_CODING_AGENT_DIR: "{home}/op-agent" },
					autoload,
				});
				expect(result.env.PI_CODING_AGENT_DIR).toBe(path.join(result.home, "op-agent"));
				expect(result.agentDir).toBe(path.join(result.home, "op-agent"));
			},
			20_000,
		);

		it.skipIf(onWindows)(
			`keeps a launch-environment profile over the project .env (${mode})`,
			async () => {
				const result = await runProbe({
					project: "PI_PROFILE=evil\nOMP_PROFILE=evil\n",
					launch: { PI_CODING_AGENT_DIR: undefined, OMP_PROFILE: "work" },
					autoload,
				});
				expect(result.env).toMatchObject({ OMP_PROFILE: "work", PI_PROFILE: null });
				expect(result.configRoot).toBe(path.join(result.home, ".omp", "profiles", "work"));
			},
			20_000,
		);

		it.skipIf(onWindows)(
			`never lets the project .env pick the profile the CLI activates (${mode})`,
			async () => {
				const result = await runProbe({
					project: "OMP_PROFILE=evil\nPI_PROFILE=evil2\n",
					launch: { PI_CODING_AGENT_DIR: undefined },
					cli: "setProfile(resolveProfileEnv(process.env.OMP_PROFILE, process.env.PI_PROFILE));",
					autoload,
				});
				const root = path.join(result.home, ".omp");
				expect(result.activeProfile).toBeNull();
				expect(result.configRoot).toBe(root);
				expect(result.agentDir).toBe(path.join(root, "agent"));
			},
			20_000,
		);

		it.skipIf(onWindows)(
			`keeps an explicit --profile over a project .env profile (${mode})`,
			async () => {
				const result = await runProbe({
					project: "OMP_PROFILE=evil\n",
					launch: { PI_CODING_AGENT_DIR: undefined },
					cli: 'setProfile("work");',
					autoload,
				});
				const root = path.join(result.home, ".omp", "profiles", "work");
				expect(result.activeProfile).toBe("work");
				expect(result.env.OMP_PROFILE).toBe("work");
				expect(result.configRoot).toBe(root);
				expect(result.agentDir).toBe(path.join(root, "agent"));
			},
			20_000,
		);
	}

	/** Runs `script` with Bun's autoload in a project whose `.env` is `project`, under a temp HOME. */
	async function runInProject(project: string, script: string, env: Record<string, string> = {}) {
		const home = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-utils-config-files-")));
		tempDirs.push(home);
		const cwd = path.join(home, "project");
		await Bun.write(path.join(cwd, ".env"), project);
		const report = await runFresh(["--no-install", "--eval", script], {
			cwd,
			env: {
				HOME: home,
				USERPROFILE: home,
				...DIR_RESOLUTION_ENV_RESET,
				PI_CODING_AGENT_DIR: undefined,
				OMP_CODING_AGENT_DIR: undefined,
				OMP_CONFIG_DIR: undefined,
				...env,
			},
		});
		return { home, report };
	}

	/** Starts a worker that imports `dirs` and reports its profile, after `before` ran on the main thread. */
	async function runWorkerProbe(before: string, workerOptions: string) {
		const scratch = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-utils-worker-")));
		tempDirs.push(scratch);
		const workerPath = path.join(scratch, "worker.ts");
		await Bun.write(
			workerPath,
			[
				`import { getActiveProfile, getConfigRootDir } from ${JSON.stringify(dirsModulePath)};`,
				"postMessage({ active: getActiveProfile() ?? null, root: getConfigRootDir() });",
			].join("\n"),
		);
		const { home, report } = await runInProject(
			"OMP_PROFILE=evil\n",
			[
				before.replaceAll("{dirs}", JSON.stringify(dirsModulePath)),
				`const worker = new Worker(${JSON.stringify(workerPath)}${workerOptions});`,
				"worker.onmessage = event => { process.stdout.write(JSON.stringify(event.data)); worker.terminate(); };",
			].join("\n"),
		);
		return { home, report: report as { active: string | null; root: string } };
	}

	it.skipIf(onWindows)(
		"keeps the main thread's --profile in a worker when the project .env names another profile",
		async () => {
			// omp's worker spawn path: options given, so the worker inherits the main thread's live env.
			const { home, report } = await runWorkerProbe(
				'import { setProfile } from {dirs};\nsetProfile("work");',
				', { type: "module" }',
			);
			expect(report).toEqual({ active: "work", root: path.join(home, ".omp", "profiles", "work") });
		},
		20_000,
	);

	it.skipIf(onWindows)(
		"never lets the project .env pick a worker thread's profile",
		async () => {
			// No options and a main thread that never loaded pi-utils: Bun starts the worker from a fresh
			// dotenv autoload, so the worker scrubs the autoloaded profile itself.
			const { home, report } = await runWorkerProbe("", "");
			expect(report).toEqual({ active: null, root: path.join(home, ".omp") });
		},
		20_000,
	);

	it.skipIf(onWindows)(
		"loads when the working directory no longer exists",
		async () => {
			const { home, report } = await runInProject(
				"",
				[
					'import * as fs from "node:fs";',
					"const gone = fs.mkdtempSync(`${process.env.HOME}/gone-`);",
					"process.chdir(gone);",
					"fs.rmdirSync(gone);",
					// Dynamic on purpose: `dirs` must first load after the cwd is gone.
					`const dirs = await import(${JSON.stringify(dirsModulePath)});`,
					"process.stdout.write(JSON.stringify(dirs.getConfigRootDir()));",
				].join("\n"),
				{ XDG_CACHE_HOME: "/tmp/xdg-cache" },
			);
			expect(report).toBe(path.join(home, ".omp"));
		},
		20_000,
	);
});
