import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	__resetProfileSnapshotForTests,
	getAgentDir,
	getDaemonDir,
	getForeignConfigReviewedPath,
	getPredictStateDir,
	getSkillDescriptionsDbPath,
	getTaskAgentsCachePath,
	getTouchHookCacheDir,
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
		restoreEnv = saveEnv("OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", ...XDG_KEYS);
		tempRoot = path.join(os.tmpdir(), "pi-utils-dirs-xdg", Snowflake.next());
		configDir = `.omp-dirs-xdg-${Snowflake.next()}`;
		defaultAgentDir = path.join(os.homedir(), configDir, "agent");
		await fs.mkdir(tempRoot, { recursive: true });
		process.env.PI_CONFIG_DIR = configDir;
		for (const key of ["PI_CODING_AGENT_DIR", ...XDG_KEYS]) delete process.env[key];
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

	async function setupXdg(key: (typeof XDG_KEYS)[number], name: string) {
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

	it.skipIf(!xdgPlatform)("routes the foreign config review marker to XDG state", async () => {
		setAgentDir(defaultAgentDir);
		expect(getForeignConfigReviewedPath()).toBe(path.join(defaultAgentDir, "foreign-config-reviewed"));

		const app = await setupXdg("XDG_STATE_HOME", "state");
		setAgentDir(defaultAgentDir);
		expect(getForeignConfigReviewedPath(defaultAgentDir)).toBe(path.join(app, "foreign-config-reviewed"));
	});

	it.skipIf(!xdgPlatform)("adopts the legacy foreign config review marker when XDG relocates it", async () => {
		const legacy = path.join(defaultAgentDir, "foreign-config-reviewed");
		await Bun.write(legacy, "already reviewed\n");
		const app = await setupXdg("XDG_STATE_HOME", "state");
		setAgentDir(defaultAgentDir);

		getForeignConfigReviewedPath();
		expect(await Bun.file(path.join(app, "foreign-config-reviewed")).text()).toBe("already reviewed\n");
	});

	it.skipIf(!xdgPlatform)("routes the task-agent and touch hook caches to XDG cache", async () => {
		setAgentDir(defaultAgentDir);
		expect(getTaskAgentsCachePath()).toBe(path.join(defaultAgentDir, "cache", "task-agents.bin"));
		expect(getTouchHookCacheDir()).toBe(path.join(defaultAgentDir, "cache", "touch-hook"));

		const app = await setupXdg("XDG_CACHE_HOME", "cache");
		setAgentDir(defaultAgentDir);
		expect(getTaskAgentsCachePath(defaultAgentDir)).toBe(path.join(app, "cache", "task-agents.bin"));
		expect(getTouchHookCacheDir()).toBe(path.join(app, "cache", "touch-hook"));
	});

	it.skipIf(!xdgPlatform)("shares the daemon runtime dir across profiles and custom agent dirs", async () => {
		const app = await setupXdg("XDG_STATE_HOME", "state");
		const shared = path.join(app, "run", "daemon");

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
});
