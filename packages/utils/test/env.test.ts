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
	getDotenvEnvValues,
	parseEnvFile,
	setInteractiveHost,
	stripGitRepoLocationEnv,
	stripNodeIpcChannelEnv,
	withOmpOtelEnv,
} from "@oh-my-pi/pi-utils/env";

const tempDirs: string[] = [];
const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
const onWindows = process.platform === "win32";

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

	it("drops node IPC channel pointers from tool-call env", () => {
		const cwd = tempProject("");
		// The agent's own worker channel (`NODE_CHANNEL_FD=3`) must not reach
		// tool-call children: `bun run` inside a bash tool call reads it as
		// its control channel and dies with EBADF (posix_spawn()).
		expect(
			filterChildShellEnv(
				{
					NODE_CHANNEL_FD: "3",
					NODE_CHANNEL_SERIALIZATION_MODE: "advanced",
					UNCHANGED: "parent-value",
				},
				cwd,
			),
		).toEqual({ UNCHANGED: "parent-value" });
	});

	it("removes dotenv values expanded from IPC markers without losing provenance", () => {
		const cwd = tempProject("FROM_FD=$NODE_CHANNEL_FD\n");
		const env = { NODE_CHANNEL_FD: "3", FROM_FD: "3", UNCHANGED: "parent-value" };

		expect({
			child: filterChildShellEnv(env, cwd),
			hasExpandedValue: getDotenvEnvValues(cwd, env).includes("3"),
		}).toEqual({ child: { UNCHANGED: "parent-value" }, hasExpandedValue: true });
		expect(env.NODE_CHANNEL_FD).toBe("3");

		const parentOverride = { ...env, FROM_FD: "parent-override" };
		expect(filterChildShellEnv(parentOverride, cwd)).toEqual({
			FROM_FD: "parent-override",
			UNCHANGED: "parent-value",
		});

		const windowsEnv = { node_channel_fd: "3", FROM_FD: "3", UNCHANGED: "parent-value" };
		expect({
			child: filterChildShellEnv(windowsEnv, cwd, "win32"),
			hasExpandedValue: getDotenvEnvValues(cwd, windowsEnv, "win32").includes("3"),
		}).toEqual({ child: { UNCHANGED: "parent-value" }, hasExpandedValue: true });
		expect(windowsEnv.node_channel_fd).toBe("3");

		const posixEnv = { node_channel_fd: "3", FROM_FD: "3", UNCHANGED: "parent-value" };
		expect(filterChildShellEnv(posixEnv, cwd, "linux")).toEqual(posixEnv);
		expect(getDotenvEnvValues(cwd, posixEnv, "linux")).not.toContain("3");
	});

	it("removes dotenv values derived from IPC keys hidden by Bun", () => {
		const cwd = tempProject(
			[
				"FROM_FD=$NODE_CHANNEL_FD",
				"INDIRECT=${FROM_FD}/suffix",
				"ESCAPED=\\$NODE_CHANNEL_FD",
				"ORDINARY=$MISSING_PARENT",
			].join("\n"),
		);
		const env = {
			FROM_FD: "3",
			INDIRECT: "3/suffix",
			ESCAPED: "parent-escaped",
			ORDINARY: "parent-override",
			KEEP: "parent-value",
		};

		expect({
			child: filterChildShellEnv(env, cwd, "darwin"),
			values: getDotenvEnvValues(cwd, env, "darwin"),
		}).toEqual({
			child: { ESCAPED: "parent-escaped", ORDINARY: "parent-override", KEEP: "parent-value" },
			values: expect.arrayContaining(["3", "3/suffix"]),
		});
		expect(env.FROM_FD).toBe("3");

		fs.writeFileSync(path.join(cwd, ".env.local"), "FROM_FD=local-value\n");
		expect(filterChildShellEnv({ FROM_FD: "parent-override" }, cwd, "darwin")).toEqual({
			FROM_FD: "parent-override",
		});

		const windowsCwd = tempProject("FROM_FD=$nOdE_cHaNnEl_Fd\nFROM_MODE=${node_channel_serialization_mode}\n");
		expect(
			filterChildShellEnv({ FROM_FD: "4", FROM_MODE: "advanced", KEEP: "parent-value" }, windowsCwd, "win32"),
		).toEqual({
			KEEP: "parent-value",
		});
		expect(getDotenvEnvValues(windowsCwd, { FROM_FD: "4" }, "win32")).toContain("4");
		expect(filterChildShellEnv({ FROM_FD: "4" }, windowsCwd, "darwin")).toEqual({ FROM_FD: "4" });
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

describe("stripNodeIpcChannelEnv", () => {
	it("matches case-insensitively on win32 and exactly on POSIX", () => {
		// Windows resolves `node_channel_fd` as `NODE_CHANNEL_FD`; POSIX names
		// are case-sensitive and must not be over-stripped.
		const win32Env: Record<string, string> = {
			NODE_CHANNEL_FD: "3",
			node_channel_fd: "3",
			Node_Channel_Serialization_Mode: "json",
			KEEP: "d",
		};
		stripNodeIpcChannelEnv(win32Env, "win32");
		expect(win32Env).toEqual({ KEEP: "d" });

		const posixEnv: Record<string, string> = { NODE_CHANNEL_FD: "3", node_channel_fd: "3", KEEP: "d" };
		stripNodeIpcChannelEnv(posixEnv, "linux");
		expect(posixEnv).toEqual({ node_channel_fd: "3", KEEP: "d" });
	});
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
	type Snapshot = Record<string, string | null>;
	interface ProbeResult {
		bunEnv: Snapshot;
		otelEnv: Snapshot;
		insideWindow: Snapshot;
		afterWindow: Snapshot;
		bashChildEnv: Record<string, string>;
	}

	// The dotenv loader runs at module load, so each case needs a fresh process whose agent dir and HOME are temp dirs.
	async function runProbe(shellEnv: Record<string, string>): Promise<ProbeResult> {
		const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-utils-otel-home-"));
		tempDirs.push(home);
		const agentDir = path.join(home, "agent");
		const cwd = path.join(home, "project");
		await Bun.write(
			path.join(agentDir, ".env"),
			"OTEL_PROBE_AGENT=agent\nOTEL_PROBE_SHELL=agent-file\nOTEL_PROBE_BOTH=agent\nPLAIN_PROBE_AGENT=plain",
		);
		await Bun.write(
			path.join(home, ".env"),
			"OTEL_PROBE_HOME=home\nOTEL_PROBE_AGENT=home-loses\nOTEL_PROBE_CONFIG=home-loses",
		);
		await Bun.write(path.join(home, ".omp", ".env"), "OTEL_PROBE_CONFIG=config-root");
		await Bun.write(path.join(cwd, ".env"), "OTEL_PROBE_PROJECT=project\nOTEL_PROBE_BOTH=project");
		const script = [
			importEnv("$otelEnv, withOmpOtelEnv"),
			`const names = ${JSON.stringify(names)};`,
			"const pick = read => Object.fromEntries(names.map(name => [name, read(name) ?? null]));",
			"const insideWindow = withOmpOtelEnv(() => pick(name => process.env[name]));",
			"const bash = Bun.spawn(['bash', '-c', 'env'], { env: process.env, stdout: 'pipe' });",
			"const bashText = await new Response(bash.stdout).text();",
			"const bashChildEnv = Object.fromEntries(bashText.split('\\n').filter(line => /^(OTEL|PLAIN)_PROBE_/.test(line)).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));",
			"process.stdout.write(JSON.stringify({ bunEnv: pick(name => Bun.env[name]), otelEnv: pick(name => $otelEnv(name)), insideWindow, afterWindow: pick(name => process.env[name]), bashChildEnv }));",
		].join("\n");
		return (await runFresh(["--no-install", "--no-env-file", "--eval", script], {
			cwd,
			env: {
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: agentDir,
				// Every variable `dirs.ts` consults for the profile, agent dir or config/state roots: inheriting any of
				// them from the developer's shell would point the probe at a different agent dir than its fixture.
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_CONFIG_DIR: undefined,
				XDG_DATA_HOME: undefined,
				XDG_STATE_HOME: undefined,
				XDG_CACHE_HOME: undefined,
				...Object.fromEntries(names.map(name => [name, undefined])),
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
			])
				expect(snapshot.OTEL_PROBE_SHELL).toBe("from-shell");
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
