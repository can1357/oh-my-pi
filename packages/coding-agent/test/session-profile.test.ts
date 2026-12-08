import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { findSessionProfileMatch } from "../src/cli/session-profile";

describe("findSessionProfileMatch", () => {
	let tempRoot = "";
	let configDir = "";
	let restoreEnv: () => void;
	let sessionFile = "";

	beforeEach(async () => {
		restoreEnv = saved("PI_CONFIG_DIR");
		delete process.env.PI_CONFIG_DIR;
		tempRoot = path.join(os.tmpdir(), "omp-session-profile-match", Snowflake.next());
		configDir = `.omp-match-test-${Snowflake.next()}`;
		await fs.mkdir(tempRoot, { recursive: true });
		process.env.PI_CONFIG_DIR = configDir;
		const sessions = path.join(os.homedir(), configDir, "profiles", "work", "agent", "sessions");
		await fs.mkdir(sessions, { recursive: true });
		sessionFile = path.join(sessions, "session.jsonl");
		await fs.writeFile(sessionFile, "{}\n");
	});

	function saved(...keys: string[]) {
		const snapshot = keys.map(key => [key, process.env[key]] as const);
		return () => {
			for (const [key, value] of snapshot) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		};
	}

	afterEach(async () => {
		restoreEnv();
		await fs.rm(tempRoot, { recursive: true, force: true });
		await fs.rm(path.join(os.homedir(), configDir), { recursive: true, force: true });
	});

	it("finds a --resume path owned by a profile", () => {
		expect(findSessionProfileMatch(["--resume", sessionFile, "-p", "continue"])).toEqual({
			profile: "work",
			flag: "--resume",
			value: sessionFile,
		});
	});

	it("finds an inline --resume=path value", () => {
		expect(findSessionProfileMatch([`--resume=${sessionFile}`])).toEqual({
			profile: "work",
			flag: "--resume",
			value: sessionFile,
		});
	});

	it("finds --restore, --session and -r spellings", () => {
		expect(findSessionProfileMatch(["--restore", sessionFile])?.flag).toBe("--restore");
		expect(findSessionProfileMatch(["--session", sessionFile])?.flag).toBe("--session");
		expect(findSessionProfileMatch([`--session=${sessionFile}`])?.flag).toBe("--session");
		expect(findSessionProfileMatch(["-r", sessionFile])?.flag).toBe("-r");
	});

	it("ignores session ids that resolve to no profile", () => {
		expect(findSessionProfileMatch(["--resume", "sess_abc123"])).toBeUndefined();
	});

	it("ignores flag-looking successors and the end-of-options marker", () => {
		expect(findSessionProfileMatch(["--resume", "--profile", "work"])).toBeUndefined();
		expect(findSessionProfileMatch(["--", "--resume", sessionFile])).toBeUndefined();
	});

	it("skips unknown extension flags without eating their value", () => {
		expect(findSessionProfileMatch(["--ext", "config", "--resume", sessionFile])?.profile).toBe("work");
	});
});
