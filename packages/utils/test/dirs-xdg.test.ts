import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	__resetProfileSnapshotForTests,
	__resetRunRootCacheForTests,
	consumeDirWarnings,
	getActiveProfile,
	getAgentDir,
	getDaemonDir,
	getDaemonRuntimeDir,
	getDaemonStateDir,
	getLogsDir,
	getRunDir,
	getSessionOwnersDir,
	resolveLegacyOrXdgDir,
	getPredictStateDir,
	getSkillDescriptionsDbPath,
	setAgentDir,
	setProfile,
} from "@oh-my-pi/pi-utils/dirs";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { saveEnv } from "./helpers/Uutils2";

const XDG_KEYS = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;
const xdgPlatform = process.platform === "linux" || process.platform === "darwin";

describe("XDG-aware runtime paths", () => {
	let tempRoot = "";
	let configDir = "";
	let defaultAgentDir = "";
	let originalAgentDir = "";
	let originalProfile: string | undefined;
	let restoreEnv: () => void;

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		originalProfile = process.env.OMP_PROFILE ?? process.env.PI_PROFILE;
		restoreEnv = saveEnv(
			"OMP_PROFILE",
			"PI_PROFILE",
			"PI_CONFIG_DIR",
			"PI_CODING_AGENT_DIR",
			"OMP_LOGS_DIR",
			"OMP_RUN_DIR",
			"XDG_RUNTIME_DIR",
			...XDG_KEYS,
		);
		tempRoot = path.join(os.tmpdir(), "pi-utils-dirs-xdg", Snowflake.next());
		configDir = `.omp-dirs-xdg-${Snowflake.next()}`;
		defaultAgentDir = path.join(os.homedir(), configDir, "agent");
		await fs.mkdir(tempRoot, { recursive: true });
		process.env.PI_CONFIG_DIR = configDir;
		for (const key of ["PI_CODING_AGENT_DIR", "OMP_LOGS_DIR", "OMP_RUN_DIR", "XDG_RUNTIME_DIR", ...XDG_KEYS])
			delete process.env[key];
		// Pin the state home into the temp root (never created here) so the
		// previous-location run candidate resolves hermetically instead of
		// against the developer's real ~/.local/state.
		process.env.XDG_STATE_HOME = path.join(tempRoot, "state");
		consumeDirWarnings();
		__resetRunRootCacheForTests();
		__resetProfileSnapshotForTests();
	});

	afterEach(async () => {
		setProfile(undefined);
		restoreEnv();
		if (originalProfile) setProfile(originalProfile);
		setAgentDir(originalAgentDir);
		await fs.rm(tempRoot, { recursive: true, force: true });
		await fs.rm(path.join(os.homedir(), configDir), { recursive: true, force: true });
	});

	async function setupXdg(key: "XDG_DATA_HOME" | "XDG_STATE_HOME", name: string) {
		const home = path.join(tempRoot, name);
		const app = path.join(home, "omp");
		await fs.mkdir(app, { recursive: true });
		process.env[key] = home;
		return app;
	}

	it.skipIf(!xdgPlatform)(
		"routes skill descriptions db and predict state under an initialized $XDG_DATA_HOME/omp",
		async () => {
			const app = await setupXdg("XDG_DATA_HOME", "data");
			setAgentDir(defaultAgentDir);

			expect(getSkillDescriptionsDbPath()).toBe(path.join(app, "skill-descriptions.db"));
			expect(getPredictStateDir(undefined, "ngram")).toBe(path.join(app, "predict", "ngram"));
			// The daemon passes its agent dir explicitly; the default dir still resolves to XDG.
			expect(getPredictStateDir(defaultAgentDir, "ngram")).toBe(path.join(app, "predict", "ngram"));
		},
	);

	it.skipIf(!xdgPlatform)("adopts legacy predict state once when XDG relocates it", async () => {
		const legacy = path.join(defaultAgentDir, "predict", "ngram");
		await fs.mkdir(legacy, { recursive: true });
		await Bun.write(path.join(legacy, "cursor.json"), JSON.stringify({ historyId: 42 }));
		await setupXdg("XDG_DATA_HOME", "data");
		setAgentDir(defaultAgentDir);

		const stateDir = getPredictStateDir(defaultAgentDir, "ngram");
		expect(await Bun.file(path.join(stateDir, "cursor.json")).json()).toEqual({ historyId: 42 });

		// Once adopted, XDG state is authoritative: later legacy writes by older versions are not re-copied.
		await Bun.write(path.join(legacy, "cursor.json"), JSON.stringify({ historyId: 7 }));
		getPredictStateDir(defaultAgentDir, "ngram");
		expect(await Bun.file(path.join(stateDir, "cursor.json")).json()).toEqual({ historyId: 42 });
	});

	it.skipIf(!xdgPlatform)("shares the daemon runtime dir across profiles and custom agent dirs", async () => {
		// Pinned to an explicit runtime dir so the expectation is identical on
		// Linux and macOS (whose default runtime locations differ). No mkdir:
		// XDG targets need not pre-exist.
		const runtime = path.join(tempRoot, "runtime");
		process.env.XDG_RUNTIME_DIR = runtime;
		const shared = path.join(runtime, "omp", "daemon");

		setAgentDir(defaultAgentDir);
		expect(getDaemonDir()).toBe(shared);
		setProfile("profile-a");
		expect(getDaemonDir()).toBe(shared);
		setProfile(undefined);
		setAgentDir(path.join(tempRoot, "custom-agent"));
		expect(getDaemonDir()).toBe(shared);
	});

	it("keeps paths under an explicit custom agent dir, ignoring XDG", async () => {
		const custom = path.join(tempRoot, "custom-agent");
		await fs.mkdir(custom, { recursive: true });
		await setupXdg("XDG_DATA_HOME", "data");
		setAgentDir(custom);

		expect(getSkillDescriptionsDbPath()).toBe(path.join(custom, "skill-descriptions.db"));
		expect(getPredictStateDir(custom, "ngram")).toBe(path.join(custom, "predict", "ngram"));
	});

	it.skipIf(!xdgPlatform)("prefers OMP_RUN_DIR over legacy and XDG, without warnings", async () => {
		const override = path.join(tempRoot, "run-override");
		process.env.OMP_RUN_DIR = override;
		await fs.mkdir(path.join(os.homedir(), configDir, "run"), { recursive: true });
		const runtime = path.join(tempRoot, "runtime");
		await fs.mkdir(path.join(runtime, "omp"), { recursive: true });
		process.env.XDG_RUNTIME_DIR = runtime;

		expect(getRunDir()).toBe(override);
		expect(getDaemonDir()).toBe(path.join(override, "daemon"));
		expect(getSessionOwnersDir()).toBe(path.join(override, "session-owners"));
		expect(consumeDirWarnings()).toEqual([]);
	});

	it.skipIf(!xdgPlatform)("ignores a relative OMP_RUN_DIR", async () => {
		process.env.OMP_RUN_DIR = path.join("rel", "run");
		const runtime = path.join(tempRoot, "runtime");
		process.env.XDG_RUNTIME_DIR = runtime;

		expect(getRunDir()).toBe(path.join(runtime, "omp"));
	});

	it("keeps test log isolation ahead of OMP_LOGS_DIR", async () => {
		const override = path.join(tempRoot, "logs-override");
		process.env.OMP_LOGS_DIR = override;

		// An explicit override never punches through test isolation (see the
		// child probes below for the production override behavior).
		expect(getLogsDir()).toContain("omp-test-logs");
		expect(getLogsDir()).not.toContain("logs-override");
	});

	it.skipIf(!xdgPlatform)(
		"uses the deprecated legacy run dir when it exists, warning when XDG also exists",
		async () => {
			const legacyRun = path.join(os.homedir(), configDir, "run");
			await fs.mkdir(legacyRun, { recursive: true });
			// Proof of prior use: the legacy layout always wrote its store
			// here, which is what marks the dir as deprecated (not mere existence).
			await fs.mkdir(path.join(legacyRun, "daemon"), { recursive: true });
			await Bun.write(path.join(legacyRun, "daemon", "daemon.db"), "db");
			const runtime = path.join(tempRoot, "runtime");
			await fs.mkdir(path.join(runtime, "omp"), { recursive: true });
			process.env.XDG_RUNTIME_DIR = runtime;

			expect(getRunDir()).toBe(legacyRun);
			expect(getDaemonDir()).toBe(path.join(legacyRun, "daemon"));
			const warnings = consumeDirWarnings();
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(legacyRun);
			expect(warnings[0]).toContain(path.join(runtime, "omp"));

			// One-time: resolving again records nothing new.
			expect(getRunDir()).toBe(legacyRun);
			expect(consumeDirWarnings()).toEqual([]);
		},
	);

	it.skipIf(!xdgPlatform)("resolves run state under XDG_RUNTIME_DIR without pre-existing dirs", () => {
		const runtime = path.join(tempRoot, "runtime");
		process.env.XDG_RUNTIME_DIR = runtime;

		expect(getRunDir()).toBe(path.join(runtime, "omp"));
		expect(getDaemonDir()).toBe(path.join(runtime, "omp", "daemon"));
		expect(getSessionOwnersDir()).toBe(path.join(runtime, "omp", "session-owners"));
		expect(getDaemonRuntimeDir("/some/project")).toMatch(/daemons[\\/][0-9a-f]{16}$/);
		expect(getDaemonRuntimeDir("/some/project")).toContain(path.join(runtime, "omp", "daemons"));
		expect(consumeDirWarnings()).toEqual([]);
	});

	it.skipIf(process.platform !== "linux")(
		"falls back to the state-based run root without XDG_RUNTIME_DIR",
		async () => {
			const xdgState = path.join(tempRoot, "state");
			await fs.mkdir(path.join(xdgState, "omp"), { recursive: true });
			process.env.XDG_STATE_HOME = xdgState;

			expect(getRunDir()).toBe(path.join(xdgState, "omp", "run"));
			expect(getDaemonDir()).toBe(path.join(xdgState, "omp", "run", "daemon"));
		},
	);

	it.skipIf(process.platform !== "darwin")("falls back to the TMPDIR-based run root on macOS", () => {
		const base = process.env.TMPDIR?.trim() || os.tmpdir();

		expect(getRunDir()).toBe(path.join(base, "omp"));
		expect(getDaemonDir()).toBe(path.join(base, "omp", "daemon"));
	});

	it.skipIf(process.platform !== "linux")("ignores relative XDG values, independent of cwd", async () => {
		process.env.XDG_RUNTIME_DIR = path.join("rel", "runtime");
		process.env.XDG_STATE_HOME = path.join("rel", "state");

		// The XDG spec requires absolute paths; relative values fall back
		// to the home-anchored state default instead of binding to cwd.
		const expected = path.join(os.homedir(), ".local/state", "omp", "run");
		expect(getRunDir()).toBe(expected);
		const elsewhere = path.join(tempRoot, "elsewhere");
		await fs.mkdir(elsewhere, { recursive: true });
		const cwd = process.cwd();
		process.chdir(elsewhere);
		try {
			expect(getRunDir()).toBe(expected);
		} finally {
			process.chdir(cwd);
		}
		expect(consumeDirWarnings()).toEqual([]);
	});

	it.skipIf(!xdgPlatform)(
		"pins the run root for the process lifetime even if a legacy dir appears later",
		async () => {
			const runtime = path.join(tempRoot, "runtime");
			process.env.XDG_RUNTIME_DIR = runtime;

			expect(getRunDir()).toBe(path.join(runtime, "omp"));

			// A second process (or an older omp) creating the legacy dir
			// mid-process must not split lease contracts: the root stays put.
			await fs.mkdir(path.join(os.homedir(), configDir, "run"), { recursive: true });
			expect(getRunDir()).toBe(path.join(runtime, "omp"));
			expect(consumeDirWarnings()).toEqual([]);
		},
	);

	it.skipIf(!xdgPlatform)("ignores a bare pre-existing state-home run dir without proof of prior use", async () => {
		const xdgState = path.join(tempRoot, "state");
		await fs.mkdir(path.join(xdgState, "omp", "run"), { recursive: true });
		process.env.XDG_STATE_HOME = xdgState;
		const runtime = path.join(tempRoot, "runtime");
		process.env.XDG_RUNTIME_DIR = runtime;

		// No store, no leases: the XDG runtime root wins silently.
		expect(getRunDir()).toBe(path.join(runtime, "omp"));
		expect(consumeDirWarnings()).toEqual([]);
	});

	it.skipIf(!xdgPlatform)(
		"treats a state-home run dir with a previous store as legacy instead of moving to a fresh runtime dir",
		async () => {
			const xdgState = path.join(tempRoot, "state");
			const previous = path.join(xdgState, "omp", "run");
			await fs.mkdir(path.join(previous, "daemon"), { recursive: true });
			await Bun.write(path.join(previous, "daemon", "daemon.db"), "db");
			process.env.XDG_STATE_HOME = xdgState;
			const runtime = path.join(tempRoot, "runtime");
			process.env.XDG_RUNTIME_DIR = runtime;

			// Old processes may still hold session leases here; meet them.
			expect(getRunDir()).toBe(previous);
			expect(getDaemonDir()).toBe(path.join(previous, "daemon"));
			expect(getDaemonStateDir()).toBe(path.join(previous, "daemon"));
		},
	);

	it.skipIf(!xdgPlatform)("ignores a daemon-created empty endpoint dir when resolving state", async () => {
		const xdgState = path.join(tempRoot, "state");
		process.env.XDG_STATE_HOME = xdgState;
		const runtime = path.join(tempRoot, "runtime");
		process.env.XDG_RUNTIME_DIR = runtime;

		expect(getDaemonStateDir()).toBe(path.join(xdgState, "omp", "daemon"));

		// The daemon itself creates the endpoint dir on startup; an empty
		// one (no store inside) must not read back as a deprecated install.
		await fs.mkdir(path.join(runtime, "omp", "daemon"), { recursive: true });
		__resetRunRootCacheForTests();
		expect(getRunDir()).toBe(path.join(runtime, "omp"));
		expect(getDaemonStateDir()).toBe(path.join(xdgState, "omp", "daemon"));
		expect(consumeDirWarnings()).toEqual([]);
	});

	it.skipIf(!xdgPlatform)("treats a run dir with live session leases but no store as legacy", async () => {
		const xdgState = path.join(tempRoot, "state");
		const previous = path.join(xdgState, "omp", "run");
		await fs.mkdir(path.join(previous, "session-owners"), { recursive: true });
		await Bun.write(path.join(previous, "session-owners", "lease"), "lease");
		process.env.XDG_STATE_HOME = xdgState;
		const runtime = path.join(tempRoot, "runtime");
		process.env.XDG_RUNTIME_DIR = runtime;

		// No store anywhere: the endpoint meets old lease-holders in the
		// old layout, with state alongside it.
		expect(getRunDir()).toBe(previous);
		expect(getDaemonStateDir()).toBe(path.join(previous, "daemon"));
	});
	it.skipIf(!xdgPlatform)("keeps durable daemon state off the runtime tmpfs", async () => {
		const xdgState = path.join(tempRoot, "state");
		process.env.XDG_STATE_HOME = xdgState;
		const runtime = path.join(tempRoot, "runtime");
		process.env.XDG_RUNTIME_DIR = runtime;

		// Fresh install: endpoint on the runtime dir, store on the state home.
		expect(getDaemonDir()).toBe(path.join(runtime, "omp", "daemon"));
		expect(getDaemonStateDir()).toBe(path.join(xdgState, "omp", "daemon"));
		expect(consumeDirWarnings()).toEqual([]);
	});

	it.skipIf(!xdgPlatform)("keeps daemon state alongside a legacy run root", async () => {
		const legacyRun = path.join(os.homedir(), configDir, "run");
		await fs.mkdir(legacyRun, { recursive: true });
		// Proof of prior use (see above): an empty dir alone is not legacy.
		await fs.mkdir(path.join(legacyRun, "daemon"), { recursive: true });
		await Bun.write(path.join(legacyRun, "daemon", "daemon.db"), "db");
		const runtime = path.join(tempRoot, "runtime");
		await fs.mkdir(path.join(runtime, "omp"), { recursive: true });
		process.env.XDG_RUNTIME_DIR = runtime;

		// Deprecated layout preserved wholesale: no split of a working install.
		expect(getRunDir()).toBe(legacyRun);
		expect(getDaemonDir()).toBe(path.join(legacyRun, "daemon"));
		expect(getDaemonStateDir()).toBe(path.join(legacyRun, "daemon"));
	});

	it.skipIf(!xdgPlatform)("finds a previous daemon store instead of starting fresh", async () => {
		const xdgState = path.join(tempRoot, "state");
		const previous = path.join(xdgState, "omp", "run", "daemon");
		await fs.mkdir(previous, { recursive: true });
		await Bun.write(path.join(previous, "daemon.db"), "db");
		process.env.XDG_STATE_HOME = xdgState;
		const override = path.join(tempRoot, "run-override");
		process.env.OMP_RUN_DIR = override;

		// Endpoint follows the override; the existing store stays in place.
		expect(getDaemonDir()).toBe(path.join(override, "daemon"));
		expect(getDaemonStateDir()).toBe(previous);
	});

	it.skipIf(!xdgPlatform)("isolates test logs per profile", async () => {
		const base = getLogsDir();
		setProfile("profile-a");
		expect(getActiveProfile()).toBe("profile-a");
		expect(getLogsDir()).toBe(`${base}-profile-a`);
		setProfile(undefined);
		expect(getLogsDir()).toBe(base);
	});

	it.skipIf(!xdgPlatform)("drains recorded dir warnings into the log file", async () => {
		const legacyRun = path.join(os.homedir(), configDir, "run");
		await fs.mkdir(legacyRun, { recursive: true });
		await fs.mkdir(path.join(legacyRun, "daemon"), { recursive: true });
		await Bun.write(path.join(legacyRun, "daemon", "daemon.db"), "db");
		const runtime = path.join(tempRoot, "runtime");
		await fs.mkdir(path.join(runtime, "omp"), { recursive: true });
		process.env.XDG_RUNTIME_DIR = runtime;

		expect(getRunDir()).toBe(legacyRun); // records the deprecation warning
		const marker = `drain-probe-${Snowflake.next()}`;
		logger.warn(marker);
		const file = logger.currentLogFile();
		expect(file).toBeDefined();
		const text = await Bun.file(file!).text();
		expect(text).toContain(legacyRun);
		expect(text).toContain(marker);
		expect(consumeDirWarnings()).toEqual([]);
	});

	describe("production logs resolution (child process, non-test runtime)", () => {
		async function probeLogsDir(env: Record<string, string | undefined>): Promise<string> {
			const proc = Bun.spawn(
				[process.execPath, path.join(import.meta.dir, "fixtures", "logs-resolution-probe.ts")],
				{
					// The env is fully specified by childEnv (scrubbed, no
					// inheritance): never merge process.env back in here.
					env,
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [out, err, code] = await Promise.all([
				new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
				new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
				proc.exited,
			]);
			if (code !== 0) throw new Error(`logs-resolution probe failed (${code}): ${err}`);
			return (JSON.parse(out) as { logsDir: string }).logsDir;
		}

		type ChildEnv = Record<string, string | undefined> & { HOME: string; PI_CONFIG_DIR: string };
		function childEnv(extra: Record<string, string>): ChildEnv {
			const home = path.join(tempRoot, "child-home", Snowflake.next());
			const scrubbed: Record<string, string | undefined> = { ...process.env };
			for (const key of [
				"BUN_ENV",
				"NODE_ENV",
				"PI_TEST_RUNTIME",
				"XDG_DATA_HOME",
				"XDG_STATE_HOME",
				"XDG_CACHE_HOME",
				"XDG_RUNTIME_DIR",
				"OMP_LOGS_DIR",
				"OMP_RUN_DIR",
				"OMP_PROFILE",
				"PI_PROFILE",
				"PI_CODING_AGENT_DIR",
				"USERPROFILE",
			])
				delete scrubbed[key];
			return {
				...scrubbed,
				HOME: home,
				PI_CONFIG_DIR: `.omp-child-${Snowflake.next()}`,
				USERPROFILE: home,
				...extra,
			};
		}

		it.skipIf(!xdgPlatform)("uses legacy logs when present (default profile)", async () => {
			const env = childEnv({});
			const legacy = path.join(env.HOME, env.PI_CONFIG_DIR, "logs");
			await fs.mkdir(legacy, { recursive: true });
			expect(await probeLogsDir(env)).toBe(legacy);
		});

		it.skipIf(!xdgPlatform)("resolves XDG state logs without requiring pre-existing dirs", async () => {
			const stateHome = path.join(tempRoot, "child-state");
			const env = childEnv({ XDG_STATE_HOME: stateHome });
			// No mkdir: the default-profile XDG target applies regardless.
			expect(await probeLogsDir(env)).toBe(path.join(stateHome, "omp", "logs"));
		});

		it.skipIf(!xdgPlatform)("honors an absolute OMP_LOGS_DIR", async () => {
			const override = path.join(tempRoot, "probe-logs-override");
			const env = childEnv({ OMP_LOGS_DIR: override });
			expect(await probeLogsDir(env)).toBe(override);
		});

		it.skipIf(!xdgPlatform)("ignores a relative OMP_LOGS_DIR", async () => {
			const env = childEnv({ OMP_LOGS_DIR: path.join("rel", "logs") });
			expect(await probeLogsDir(env)).toBe(path.join(env.HOME, ".local/state", "omp", "logs"));
		});

		it.skipIf(!xdgPlatform)("falls back to the home state default when XDG is unset", async () => {
			const env = childEnv({});
			expect(await probeLogsDir(env)).toBe(path.join(env.HOME, ".local/state", "omp", "logs"));
		});

		it.skipIf(!xdgPlatform)("scopes named-profile logs to the profile legacy dir", async () => {
			const env = childEnv({ OMP_PROFILE: "profile-a" });
			const legacy = path.join(env.HOME, env.PI_CONFIG_DIR, "profiles", "profile-a", "logs");
			await fs.mkdir(legacy, { recursive: true });
			expect(await probeLogsDir(env)).toBe(legacy);
		});

		it.skipIf(!xdgPlatform)("resolves named-profile logs under a migrated XDG profile path", async () => {
			const stateHome = path.join(tempRoot, "child-profiles");
			await fs.mkdir(path.join(stateHome, "omp", "profiles", "profile-a"), { recursive: true });
			const env = childEnv({ OMP_PROFILE: "profile-a", XDG_STATE_HOME: stateHome });
			expect(await probeLogsDir(env)).toBe(path.join(stateHome, "omp", "profiles", "profile-a", "logs"));
		});

		it.skipIf(!xdgPlatform)("disables logs XDG under a custom PI_CODING_AGENT_DIR", async () => {
			const stateHome = path.join(tempRoot, "child-agent");
			await fs.mkdir(path.join(stateHome, "omp"), { recursive: true });
			const env = childEnv({
				XDG_STATE_HOME: stateHome,
				PI_CODING_AGENT_DIR: path.join(tempRoot, "child-custom-agent"),
			});
			expect(await probeLogsDir(env)).toBe(path.join(env.HOME, env.PI_CONFIG_DIR, "logs"));
		});
	});

	it("resolveLegacyOrXdgDir prefers legacy only when it exists on disk", async () => {
		const legacyOnly = path.join(tempRoot, "legacy-only");
		const xdgMissing = path.join(tempRoot, "xdg-missing");
		await fs.mkdir(legacyOnly, { recursive: true });

		expect(resolveLegacyOrXdgDir(legacyOnly, xdgMissing, "run")).toBe(legacyOnly);
		expect(consumeDirWarnings()).toEqual([]);

		const legacyBoth = path.join(tempRoot, "legacy-both");
		const xdgBoth = path.join(tempRoot, "xdg-both");
		await fs.mkdir(legacyBoth, { recursive: true });
		await fs.mkdir(xdgBoth, { recursive: true });
		expect(resolveLegacyOrXdgDir(legacyBoth, xdgBoth, "logs")).toBe(legacyBoth);
		const warnings = consumeDirWarnings();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(legacyBoth);
		expect(warnings[0]).toContain(xdgBoth);

		expect(resolveLegacyOrXdgDir(path.join(tempRoot, "nope-legacy"), xdgBoth, "run")).toBe(xdgBoth);
		expect(resolveLegacyOrXdgDir(legacyOnly, undefined, "run")).toBe(legacyOnly);
	});
});
