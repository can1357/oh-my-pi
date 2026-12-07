import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import {
	__resetProfileSnapshotForTests,
	getActiveProfile,
	getAgentDbPath,
	getAgentDir,
	getConfigRootDir,
	getBlobsDir,
	getPythonGatewayDir,
	getSessionPayloadsDir,
	getSessionsDir,
	getStatsDbPath,
	normalizeProfileName,
	resolveProfileEnv,
	setAgentDir,
	setProfile,
} from "@oh-my-pi/pi-utils/dirs";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { saveEnv } from "./helpers/Uutils2";

const xdgKeys = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;
async function probe(root: string, source: string, overrides: Record<string, string | undefined>) {
	const file = path.join(root, "probe.ts");
	await Bun.write(file, source);
	const child = Bun.spawn([process.execPath, file], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...overrides },
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout) as unknown;
}

describe("profile directories", () => {
	let tempRoot = "";
	let configDir = "";
	let originalAgentDir: string;
	let originalProfile: string | undefined;
	let hadAgentOverride: boolean;
	let restoreRoots: () => void;
	let restoreProfileEnv: () => void;

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		originalProfile = getActiveProfile();
		hadAgentOverride = process.env.PI_CODING_AGENT_DIR !== undefined;
		restoreRoots = saveEnv("PI_CONFIG_DIR", ...xdgKeys);
		restoreProfileEnv = saveEnv("OMP_PROFILE", "PI_PROFILE");
		tempRoot = path.join(os.tmpdir(), "pi-utils-profiles", Snowflake.next());
		configDir = `.omp-profile-test-${Snowflake.next()}`;
		await fs.mkdir(tempRoot, { recursive: true });
		process.env.PI_CONFIG_DIR = configDir;
		for (const key of [...xdgKeys, "PI_CODING_AGENT_DIR"]) delete process.env[key];
		// Other suites can mutate the pre-profile snapshot via setAgentDir.
		__resetProfileSnapshotForTests();
	});

	afterEach(async () => {
		setProfile(undefined);
		restoreRoots();
		if (originalProfile) setProfile(originalProfile);
		else if (hadAgentOverride) setAgentDir(originalAgentDir);
		restoreProfileEnv();
		await fs.rm(tempRoot, { recursive: true, force: true });
		await fs.rm(path.join(os.homedir(), configDir), { recursive: true, force: true });
	});

	function setupXdg() {
		const roots = ["data", "state", "cache"].map(dir => path.join(tempRoot, dir));
		for (const [index, key] of xdgKeys.entries()) process.env[key] = roots[index];
		return roots;
	}

	it("moves agent and root data under the named profile root", () => {
		setProfile("work");

		const root = path.join(os.homedir(), configDir, "profiles", "work");
		const agent = path.join(root, "agent");
		expect(getActiveProfile()).toBe("work");
		expect(getConfigRootDir()).toBe(root);
		expect(getAgentDir()).toBe(agent);
		expect(getAgentDbPath()).toBe(path.join(agent, "agent.db"));
		expect(getSessionsDir()).toBe(path.join(agent, "sessions"));
		expect(getSessionPayloadsDir()).toBe(path.join(agent, "session-payloads"));
		// The scratch directory sits beside the blob store's data dir, as it always has.
		expect(getSessionPayloadsDir()).toBe(path.join(getBlobsDir(), "..", "session-payloads"));
		expect(getStatsDbPath()).toBe(path.join(root, "stats.db"));
	});

	it("treats the default profile as regular mode", () => {
		setProfile("default");

		const root = path.join(os.homedir(), configDir);
		expect(getActiveProfile()).toBeUndefined();
		expect(getConfigRootDir()).toBe(root);
		expect(getAgentDir()).toBe(path.join(root, "agent"));
	});

	it("keeps XDG-backed named profile state under profile-specific roots", async () => {
		if (process.platform === "win32") return;

		const roots = setupXdg().map(dir => path.join(dir, "omp", "profiles", "work"));
		await Promise.all(roots.map(dir => fs.mkdir(dir, { recursive: true })));
		const [data, state] = roots;

		setProfile("work");

		expect(getAgentDbPath()).toBe(path.join(data, "agent.db"));
		expect(getSessionsDir()).toBe(path.join(data, "sessions"));
		expect(getSessionPayloadsDir()).toBe(path.join(data, "session-payloads"));
		expect(getSessionPayloadsDir()).toBe(path.join(getBlobsDir(), "..", "session-payloads"));
		expect(getPythonGatewayDir()).toBe(path.join(state, "python-gateway"));
	});

	it("does not silently switch a named profile to XDG once the base app dir appears", async () => {
		if (process.platform === "win32") return;

		const roots = setupXdg();
		setProfile("work");
		const firstAgentDir = getAgentDir();
		expect(firstAgentDir).toBe(path.join(os.homedir(), configDir, "profiles", "work", "agent"));

		// Migrating default-profile data must not move a named profile.
		await Promise.all(roots.map(dir => fs.mkdir(path.join(dir, "omp"), { recursive: true })));

		setProfile(undefined);
		setProfile("work");
		expect(getAgentDir()).toBe(firstAgentDir);
	});

	it("restores the pre-profile PI_CODING_AGENT_DIR override on reset", () => {
		const customAgentDir = path.join(tempRoot, "custom-agent");
		setAgentDir(customAgentDir);
		expect(getAgentDir()).toBe(customAgentDir);
		expect(process.env.PI_CODING_AGENT_DIR).toBe(customAgentDir);

		setProfile("work");
		expect(getActiveProfile()).toBe("work");
		expect(getAgentDir()).not.toBe(customAgentDir);

		setProfile(undefined);
		expect(getActiveProfile()).toBeUndefined();
		// Critical: reset must restore the user's override, not delete it.
		expect(process.env.PI_CODING_AGENT_DIR).toBe(customAgentDir);
		expect(getAgentDir()).toBe(customAgentDir);
	});

	it("clears PI_CODING_AGENT_DIR on reset when nothing was set originally", () => {
		delete process.env.PI_CODING_AGENT_DIR;
		// Force a baseline snapshot of "no override" via setProfile so a stale
		// module-load snapshot from a previous test cannot leak in.
		setProfile("work");
		setProfile(undefined);
		expect(process.env.PI_CODING_AGENT_DIR).toBeUndefined();
	});

	it("does not restore a profile-derived agent dir as the default baseline", () => {
		// A child inherits both the active profile and its derived agent path.
		setProfile("work");
		const workAgentDir = path.join(os.homedir(), configDir, "profiles", "work", "agent");
		expect(getAgentDir()).toBe(workAgentDir);
		expect(process.env.PI_CODING_AGENT_DIR).toBe(workAgentDir);

		__resetProfileSnapshotForTests();

		setProfile(undefined);
		expect(getActiveProfile()).toBeUndefined();
		expect(process.env.PI_CODING_AGENT_DIR).toBeUndefined();
		expect(getAgentDir()).toBe(path.join(os.homedir(), configDir, "agent"));
	});
});

it.each([
	["work-2.0_a", "other", "work-2.0_a"],
	[undefined, "work", "work"],
	["", "work", undefined],
	["   ", "work", undefined],
	["default", "work", undefined],
	[undefined, undefined, undefined],
] as const)("resolves OMP_PROFILE=%j before PI_PROFILE=%j", (primary, legacy, expected) => {
	expect(resolveProfileEnv(primary, legacy)).toBe(expected);
});

it.each([
	["../work", "Invalid OMP profile"],
	["work/team", "Invalid OMP profile"],
	["WORK", "Invalid OMP profile"],
	["work.", "cannot end with"],
	["con", "Windows reserved device name"],
	["PRN", "Windows reserved device name"],
	["AUX", "Windows reserved device name"],
	["NUL", "Windows reserved device name"],
	["COM0", "Windows reserved device name"],
	["lpt9", "Windows reserved device name"],
	["CON.txt", "Windows reserved device name"],
	["com1.bak", "Windows reserved device name"],
] as const)("rejects invalid profile %j", (name, error) => {
	expect(() => normalizeProfileName(name)).toThrow(error);
});

describe("dirs module import behavior", () => {
	const dirsUrl = JSON.stringify(url.pathToFileURL(path.join(import.meta.dir, "..", "src", "dirs.ts")).href);
	let root: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-utils-import-"));
	});
	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("does not scrub inherited macOS malloc logging env variables on import", async () => {
		const result = await probe(
			root,
			`
			import ${dirsUrl};
			process.stdout.write(JSON.stringify([process.env.MallocStackLogging, process.env.MallocStackLoggingNoCompact]));
		`,
			{ MallocStackLogging: "0", MallocStackLoggingNoCompact: "0" },
		);
		expect(result).toEqual(["0", "0"]);
	});

	it("exposes worker-host without loading agent env", async () => {
		const host = JSON.stringify(import.meta.resolve("@oh-my-pi/pi-utils/worker-host"));
		const agentDir = path.join(root, "agent");
		await Bun.write(path.join(agentDir, ".env"), "OMP_WORKER_HOST_PROBE=from-agent-env\n");
		const result = await probe(
			root,
			`
			import { declareWorkerHostEntry, workerHostEntry } from ${host};
			declareWorkerHostEntry();
			process.stdout.write(JSON.stringify([process.env.OMP_WORKER_HOST_PROBE, workerHostEntry() === Bun.main]));
		`,
			{ PI_CODING_AGENT_DIR: agentDir, OMP_WORKER_HOST_PROBE: undefined },
		);
		expect(result).toEqual([null, true]);
	});

	it.each(["", "default"])("ignores the inherited named profile agent dir for OMP_PROFILE=%j", async ompProfile => {
		const config = ".omp-default-profile";
		const result = await probe(
			root,
			`
			import { getActiveProfile, getAgentDir } from ${dirsUrl};
			process.stdout.write(JSON.stringify([getActiveProfile(), getAgentDir()]));
		`,
			{
				HOME: root,
				USERPROFILE: root,
				PI_CONFIG_DIR: config,
				OMP_PROFILE: ompProfile,
				PI_PROFILE: "work",
				PI_CODING_AGENT_DIR: path.join(root, config, "profiles", "work", "agent"),
			},
		);
		expect(result).toEqual([null, path.join(root, config, "agent")]);
	});

	it("honors XDG dir keys from a profile .env applied after the resolver froze", async () => {
		if (process.platform === "win32") return;
		const config = ".omp-env-xdg";
		const xdgState = path.join(root, "xdg-state");
		const xdgProfile = path.join(xdgState, "omp", "profiles", "work");
		const agent = path.join(root, config, "profiles", "work", "agent");
		await fs.mkdir(xdgProfile, { recursive: true });
		await Bun.write(path.join(agent, ".env"), `XDG_STATE_HOME=${xdgState}\n`);
		const envUrl = JSON.stringify(url.pathToFileURL(path.join(import.meta.dir, "..", "src", "env.ts")).href);
		const result = await probe(
			root,
			`
			import ${envUrl};
			import { getActiveProfile, getAgentDir, getPythonGatewayDir } from ${dirsUrl};
			process.stdout.write(JSON.stringify([getActiveProfile(), getAgentDir(), getPythonGatewayDir()]));
		`,
			{
				HOME: root,
				PI_CONFIG_DIR: config,
				OMP_PROFILE: "work",
				PI_PROFILE: "work",
				PI_CODING_AGENT_DIR: undefined,
				XDG_DATA_HOME: undefined,
				XDG_STATE_HOME: undefined,
				XDG_CACHE_HOME: undefined,
			},
		);
		expect(result).toEqual(["work", agent, path.join(xdgProfile, "python-gateway")]);
	});
});
