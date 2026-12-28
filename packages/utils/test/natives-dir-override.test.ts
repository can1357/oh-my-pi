import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __resetDirsFromEnvForTests, getAgentDir, getNativesDir } from "@oh-my-pi/pi-utils/dirs";

const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"OMP_PROFILE",
	"PI_PROFILE",
	"PI_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
	"PI_NATIVES_DIR",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
] as const;

describe("native directory override", () => {
	let tempRoot = "";
	let home = "";
	let originalEnv: Record<string, string | undefined> = {};

	beforeEach(async () => {
		originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		for (const key of ENV_KEYS) delete process.env[key];
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-utils-natives-dir-"));
		home = path.join(tempRoot, "home");
		await fs.mkdir(home);
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		__resetDirsFromEnvForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) {
			if (originalEnv[key] === undefined) delete process.env[key];
			else process.env[key] = originalEnv[key];
		}
		__resetDirsFromEnvForTests();
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	it("overrides the cached XDG/profile path without relocating agent state", async () => {
		const cache = path.join(tempRoot, "cache");
		const data = path.join(tempRoot, "data");
		const shared = path.join(tempRoot, "shared");
		await fs.mkdir(path.join(cache, "omp", "profiles", "isolated"), { recursive: true });
		await fs.mkdir(path.join(data, "omp", "profiles", "isolated"), { recursive: true });
		Object.assign(process.env, {
			XDG_CACHE_HOME: cache,
			XDG_DATA_HOME: data,
			PI_CONFIG_DIR: ".alternate",
			OMP_PROFILE: "isolated",
		});
		__resetDirsFromEnvForTests();
		const xdgPlatform = process.platform === "linux" || process.platform === "darwin";
		const root = xdgPlatform ? path.join(cache, "omp") : path.join(home, ".alternate");
		const defaultNatives = path.join(root, "profiles", "isolated", "natives");
		const agent = getAgentDir();
		expect(getNativesDir()).toBe(defaultNatives);

		process.env.PI_NATIVES_DIR = ` ${shared} `;
		expect(getNativesDir()).toBe(shared);
		expect(getAgentDir()).toBe(agent);

		delete process.env.PI_NATIVES_DIR;
		expect(getNativesDir()).toBe(defaultNatives);
	});

	// Tilde expands against home instead of reading as a cwd-relative path; unusable overrides keep the default root.
	it.each([
		["~", () => home],
		[" ~/unused/../shared ", () => path.join(home, "shared")],
		["", () => path.join(home, ".omp", "natives")],
		[" \t ", () => path.join(home, ".omp", "natives")],
		["relative/natives", () => path.join(home, ".omp", "natives")],
	])("resolves the override %j", (override, expected) => {
		process.env.PI_NATIVES_DIR = override;
		expect(getNativesDir()).toBe(expected());
	});
});
