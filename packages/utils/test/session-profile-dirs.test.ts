import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProfileForSessionPath, setProfile } from "@oh-my-pi/pi-utils/dirs";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { saveEnv } from "./helpers/Uutils2";

describe("resolveProfileForSessionPath", () => {
	let tempRoot = "";
	let configDir = "";
	let restoreRoots: () => void;
	let restoreProfileEnv: () => void;
	let originalProfile: string | undefined;

	beforeEach(async () => {
		originalProfile = undefined;
		restoreRoots = saveEnv(
			"PI_CONFIG_DIR",
			"XDG_DATA_HOME",
			"XDG_STATE_HOME",
			"XDG_CACHE_HOME",
			"PI_CODING_AGENT_DIR",
		);
		restoreProfileEnv = saveEnv("OMP_PROFILE", "PI_PROFILE");
		for (const key of [
			"XDG_DATA_HOME",
			"XDG_STATE_HOME",
			"XDG_CACHE_HOME",
			"PI_CODING_AGENT_DIR",
			"OMP_PROFILE",
			"PI_PROFILE",
		])
			delete process.env[key];
		tempRoot = path.join(os.tmpdir(), "pi-utils-session-profile", Snowflake.next());
		configDir = `.omp-session-profile-test-${Snowflake.next()}`;
		await fs.mkdir(tempRoot, { recursive: true });
		process.env.PI_CONFIG_DIR = configDir;
	});

	afterEach(async () => {
		if (originalProfile) setProfile(originalProfile);
		restoreRoots();
		restoreProfileEnv();
		await fs.rm(tempRoot, { recursive: true, force: true });
		await fs.rm(path.join(os.homedir(), configDir), { recursive: true, force: true });
	});

	async function makeProfileSession(profile: string): Promise<string> {
		const sessions = path.join(os.homedir(), configDir, "profiles", profile, "agent", "sessions");
		await fs.mkdir(sessions, { recursive: true });
		const file = path.join(sessions, "session.jsonl");
		await fs.writeFile(file, "{}\n");
		return file;
	}

	it("maps a session file to the profile owning its sessions directory", async () => {
		const file = await makeProfileSession("work");
		expect(resolveProfileForSessionPath(file)).toBe("work");
	});

	it("maps a profile session file through a symlinked profile directory", async () => {
		const file = await makeProfileSession("linked");
		const link = path.join(os.homedir(), configDir, "profiles", "alias");
		await fs.symlink(path.join(os.homedir(), configDir, "profiles", "linked"), link);
		expect(resolveProfileForSessionPath(file)).toBe("linked");
		// The symlink path itself resolves to the owning profile too.
		expect(resolveProfileForSessionPath(path.join(link, "agent", "sessions", "session.jsonl"))).toBe("linked");
	});

	it("returns undefined for a default-profile session file", async () => {
		const sessions = path.join(os.homedir(), configDir, "agent", "sessions");
		await fs.mkdir(sessions, { recursive: true });
		const file = path.join(sessions, "session.jsonl");
		await fs.writeFile(file, "{}\n");
		expect(resolveProfileForSessionPath(file)).toBeUndefined();
	});

	it("returns undefined for a path outside any profile session store", async () => {
		const file = await makeProfileSession("work");
		const outside = path.join(os.homedir(), configDir, "profiles", "work", "stats.db");
		await fs.copyFile(file, outside);
		expect(resolveProfileForSessionPath(outside)).toBeUndefined();
	});

	it("returns undefined for missing files, session ids, and empty values", () => {
		expect(resolveProfileForSessionPath("/nonexistent/session.jsonl")).toBeUndefined();
		expect(resolveProfileForSessionPath("sess_abc123")).toBeUndefined();
		expect(resolveProfileForSessionPath("")).toBeUndefined();
	});

	it("maps a session file under an XDG-migrated profile data dir", async () => {
		const xdgData = path.join(tempRoot, "data");
		process.env.XDG_DATA_HOME = xdgData;
		const sessions = path.join(xdgData, "omp", "profiles", "xdgwork", "sessions");
		await fs.mkdir(sessions, { recursive: true });
		const file = path.join(sessions, "session.jsonl");
		await fs.writeFile(file, "{}\n");
		expect(resolveProfileForSessionPath(file)).toBe("xdgwork");
	});
});
