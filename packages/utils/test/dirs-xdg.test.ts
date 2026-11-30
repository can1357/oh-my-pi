import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	__resetProfileSnapshotForTests,
	consumeDirWarnings,
	getAgentDir,
	getDaemonDir,
	getDaemonRuntimeDir,
	getLogsDir,
	getRunDir,
	getSessionOwnersDir,
	resolveLegacyOrXdgDir,
	getPredictStateDir,
	getSkillDescriptionsDbPath,
	setAgentDir,
	setProfile,
} from "@oh-my-pi/pi-utils/dirs";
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
		consumeDirWarnings();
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

	it("prefers OMP_LOGS_DIR outright, ignoring relative values", async () => {
		const override = path.join(tempRoot, "logs-override");
		process.env.OMP_LOGS_DIR = override;
		expect(getLogsDir()).toBe(override);

		process.env.OMP_LOGS_DIR = path.join("rel", "logs");
		expect(getLogsDir()).not.toContain(path.join("rel", "logs"));
	});

	it.skipIf(!xdgPlatform)(
		"uses the deprecated legacy run dir when it exists, warning when XDG also exists",
		async () => {
			const legacyRun = path.join(os.homedir(), configDir, "run");
			await fs.mkdir(legacyRun, { recursive: true });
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
