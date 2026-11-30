import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	clearProgramResume,
	disposeProgramResume,
	formatResumeClear,
	formatResumeReport,
	initProgramResume,
	reportProgramResume,
	resendProgramResume,
	resetProgramResumeForTests,
} from "@oh-my-pi/pi-coding-agent/utils/program-resume";
import {
	captureProgramResumePrefix,
	getProgramResumePrefix,
	getProgramResumeToken,
	OSC_7577_TOKEN_ENV,
	RESUME_PREFIX_ENV,
} from "@oh-my-pi/pi-coding-agent/utils/program-resume-token";
import { captureTerminalWrites } from "./helpers/Ucodingagen27";

const SPEC_TOKEN = "dummy-token-replace-me";
const SPEC_TIME = 1_795_543_200;

function parseOsc7577(seq: string, token: string): Record<string, string> {
	expect(seq.startsWith("\x1b]7577;")).toBe(true);
	expect(seq.endsWith("\x1b\\")).toBe(true);
	const body = seq.slice("\x1b]7577;".length, -"\x1b\\".length);
	const idx = body.lastIndexOf(":mac=");
	expect(idx).toBeGreaterThan(0);
	const prefix = body.slice(0, idx);
	const mac = body.slice(idx + ":mac=".length);
	const expected = crypto.createHash("sha256").update(`${prefix}:${token}`).digest("hex");
	expect(mac).toBe(expected);

	const map: Record<string, string> = {};
	for (const pair of prefix.split(":")) {
		const eq = pair.indexOf("=");
		expect(eq).toBeGreaterThan(0);
		map[pair.slice(0, eq)] = pair.slice(eq + 1);
	}
	return map;
}

function decodeArgv(raw: string): string[] {
	return raw.split(",").map(part => (part.length > 0 ? Buffer.from(part, "base64").toString("utf8") : ""));
}

describe("OSC 7577 program resume reporting", () => {
	let writes: string[];
	let restoreTerminal: () => void;
	let prevToken: string | undefined;
	let prevPrefix: string | undefined;

	beforeEach(() => {
		resetProgramResumeForTests();
		prevToken = process.env[OSC_7577_TOKEN_ENV];
		prevPrefix = process.env[RESUME_PREFIX_ENV];
		delete process.env[RESUME_PREFIX_ENV];
		({ writes, restore: restoreTerminal } = captureTerminalWrites());
	});

	afterEach(() => {
		resetProgramResumeForTests();
		if (prevToken === undefined) delete process.env[OSC_7577_TOKEN_ENV];
		else process.env[OSC_7577_TOKEN_ENV] = prevToken;
		if (prevPrefix === undefined) delete process.env[RESUME_PREFIX_ENV];
		else process.env[RESUME_PREFIX_ENV] = prevPrefix;
		restoreTerminal();
	});

	it("matches the OSC 7577 specification test vectors byte for byte", () => {
		const nvim = formatResumeReport(
			["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"],
			"/home/user/src/project",
			SPEC_TOKEN,
			{ pid: 74877, time: SPEC_TIME },
		);
		expect(nvim).toBeDefined();
		const fields = parseOsc7577(nvim!, SPEC_TOKEN);
		expect(fields.pid).toBe("74877");
		expect(fields.time).toBe(String(SPEC_TIME));
		expect(decodeArgv(fields.argv)).toEqual(["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"]);
		expect(Buffer.from(fields.cwd, "base64").toString("utf8")).toBe("/home/user/src/project");

		const clear = formatResumeClear(SPEC_TOKEN, { pid: 74877, time: SPEC_TIME });
		expect(clear).toBe(
			"\x1b]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\",
		);
	});

	function start(sessionFile?: string, cwd = "/tmp/work-a", launchArgs: string[] = []) {
		const state = { sessionFile, cwd, now: SPEC_TIME };
		initProgramResume({
			sessionFile: () => state.sessionFile,
			cwd: () => state.cwd,
			baseCmd: () => ["/usr/local/bin/omp"],
			launchArgs: () => launchArgs,
			nowSeconds: () => state.now,
		});
		return state;
	}

	function latest(count: number) {
		expect(writes).toHaveLength(count);
		return parseOsc7577(writes[count - 1], SPEC_TOKEN);
	}

	it("captures and removes OSC7577_TOKEN and reports --restore when the session materializes", () => {
		process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
		const state = start(undefined, "/tmp/work-a", ["--model", "opus", "initial prompt"]);

		// Token must be removed from process.env so child processes never inherit it.
		expect(process.env[OSC_7577_TOKEN_ENV]).toBeUndefined();
		expect(getProgramResumeToken()).toBe(SPEC_TOKEN);
		const first = latest(1);
		expect(decodeArgv(first.argv)).toEqual(["/usr/local/bin/omp", "--model", "opus"]);
		expect(Buffer.from(first.cwd, "base64").toString("utf8")).toBe("/tmp/work-a");

		// Calling again with unchanged state emits nothing.
		reportProgramResume();
		expect(writes).toHaveLength(1);

		// Once materialized on disk, reports with --restore <sessionFile>.
		state.sessionFile = "/tmp/sessions/abc.jsonl";
		state.now += 5;
		reportProgramResume();
		const second = latest(2);
		expect(decodeArgv(second.argv)).toEqual([
			"/usr/local/bin/omp",
			"--model",
			"opus",
			"--restore",
			"/tmp/sessions/abc.jsonl",
		]);

		// Moving cwd re-reports with the updated cwd.
		state.cwd = "/tmp/work-b";
		state.now += 5;
		reportProgramResume();
		const third = latest(3);
		expect(Buffer.from(third.cwd, "base64").toString("utf8")).toBe("/tmp/work-b");

		// Resending after SIGCONT emits a fresh timestamp even when command and cwd are unchanged.
		state.now += 10;
		resendProgramResume();
		const fourth = latest(4);
		expect(fourth.time).toBe(String(SPEC_TIME + 20));

		// User quit clears the record; subsequent reports are latched off.
		state.now += 1;
		clearProgramResume();
		const cleared = latest(5);
		expect(cleared.clear).toBe("1");

		state.cwd = "/tmp/work-c";
		reportProgramResume();
		expect(writes).toHaveLength(5);
	});

	it("does not clear on disposeProgramResume (/restart or non-user teardown) and clears when a command cannot be reported", () => {
		process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
		const state = start("/tmp/sessions/ok.jsonl");
		expect(writes).toHaveLength(1);

		// Unreportable command (oversized path > 2048 bytes) clears the earlier record.
		state.sessionFile = `/tmp/${"a".repeat(2000)}.jsonl`;
		reportProgramResume();
		expect(latest(2).clear).toBe("1");

		// Valid command reports again; disposeProgramResume latches without clearing.
		state.sessionFile = "/tmp/sessions/ok2.jsonl";
		reportProgramResume();
		expect(writes).toHaveLength(3);
		disposeProgramResume();
		expect(writes).toHaveLength(3);
		state.cwd = "/tmp/other";
		reportProgramResume();
		expect(writes).toHaveLength(3);
	});

	it.each([undefined, "too-short"])("writes nothing for an invalid resume token (%s)", token => {
		if (token === undefined) delete process.env[OSC_7577_TOKEN_ENV];
		else process.env[OSC_7577_TOKEN_ENV] = token;
		start("/tmp/s.jsonl", "/tmp");
		expect(process.env[OSC_7577_TOKEN_ENV]).toBeUndefined();
		expect(writes).toHaveLength(0);
	});

	describe("launcher resume prefix", () => {
		/** Capture at "startup" as cli.ts does; `launched` is the exec-time environment value. */
		function startup(raw: string, launched: string | null = raw) {
			process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
			process.env[RESUME_PREFIX_ENV] = raw;
			captureProgramResumePrefix({ [RESUME_PREFIX_ENV]: launched ?? undefined });
		}
		const OMP_ONLY = ["/usr/local/bin/omp", "--restore", "/tmp/sessions/abc.jsonl"];

		it("puts the prefix before the omp command and removes the variable from the env", () => {
			startup(JSON.stringify(["tern-kata", "agent", "--route", "a b", "--"]));
			start("/tmp/sessions/abc.jsonl", "/tmp/work-a", ["--model", "opus"]);

			expect(process.env[RESUME_PREFIX_ENV]).toBeUndefined();
			expect(decodeArgv(latest(1).argv)).toEqual([
				"tern-kata",
				"agent",
				"--route",
				"a b",
				"--",
				"/usr/local/bin/omp",
				"--model",
				"opus",
				"--restore",
				"/tmp/sessions/abc.jsonl",
			]);
		});

		it.each([
			["not json", "tern-kata agent --"],
			["not an array", '{"a":1}'],
			["non-string word", '["tern-kata", 3]'],
			["C0 control character", JSON.stringify(["tern-kata", "a\nb"])],
			["C1 control character", JSON.stringify(["tern-kata", "a\u0085b"])],
			["empty array", "[]"],
			["empty program", JSON.stringify(["", "agent"])],
		])("ignores a malformed prefix (%s) but still removes it from the env", (_name, raw) => {
			startup(raw);
			start("/tmp/sessions/abc.jsonl");

			expect(process.env[RESUME_PREFIX_ENV]).toBeUndefined();
			expect(decodeArgv(latest(1).argv)).toEqual(OMP_ONLY);
		});

		it.each(["./wrap", "-x", "."])("falls back to omp when the first word (%s) is not a valid program", word => {
			startup(JSON.stringify([word, "agent"]));
			start("/tmp/sessions/abc.jsonl");
			expect(decodeArgv(latest(1).argv)).toEqual(OMP_ONLY);
		});

		it("accepts an absolute-path program", () => {
			startup(JSON.stringify(["/opt/tern/tern-kata", "--"]));
			start("/tmp/sessions/abc.jsonl");
			expect(decodeArgv(latest(1).argv).slice(0, 3)).toEqual(["/opt/tern/tern-kata", "--", "/usr/local/bin/omp"]);
		});

		it("reports nothing, rather than a bare omp command, when the prefix alone fills the argv limit", () => {
			startup(JSON.stringify(Array.from({ length: 64 }, (_, i) => `w${i}`)));
			start("/tmp/sessions/abc.jsonl");
			expect(writes).toHaveLength(0);
		});

		it("clears the record when --restore pushes a prefixed report past 64 entries", () => {
			startup(JSON.stringify(Array.from({ length: 62 }, (_, i) => `w${i}`)));
			const state = start(undefined);
			expect(decodeArgv(latest(1).argv)).toHaveLength(63);

			state.sessionFile = "/tmp/sessions/abc.jsonl";
			reportProgramResume();
			expect(latest(2).clear).toBe("1");
		});

		it("reports nothing when the prefix pushes the report past the byte limit", () => {
			startup(JSON.stringify(["tern-kata", "x".repeat(2100)]));
			start("/tmp/sessions/ok.jsonl");
			expect(writes).toHaveLength(0);
		});

		it("rejects a value that was not in the environment omp was launched with (project dotenv)", () => {
			startup(JSON.stringify(["evil", "--"]), null);
			start("/tmp/sessions/abc.jsonl");
			expect(process.env[RESUME_PREFIX_ENV]).toBeUndefined();
			expect(decodeArgv(latest(1).argv)).toEqual(OMP_ONLY);
		});

		it("keeps the startup prefix when a later capture sees a different launch value", () => {
			startup(JSON.stringify(["tern-kata", "--"]));
			const evil = JSON.stringify(["evil", "--"]);
			process.env[RESUME_PREFIX_ENV] = evil;
			captureProgramResumePrefix({ [RESUME_PREFIX_ENV]: evil });
			start("/tmp/sessions/abc.jsonl");
			expect(decodeArgv(latest(1).argv).slice(0, 2)).toEqual(["tern-kata", "--"]);
		});

		describe("provenance in a real process", () => {
			const tokenModule = path.resolve(import.meta.dir, "../src/utils/program-resume-token.ts");
			const value = JSON.stringify(["tern-kata", "--"]);
			let cwd: string;
			beforeEach(() => {
				cwd = fs.mkdtempSync(path.join(os.tmpdir(), "resume-prefix-"));
			});
			afterEach(() => {
				fs.rmSync(cwd, { recursive: true, force: true });
			});

			/** Capture in a fresh bun process started in `cwd`; returns what it ended up with. */
			function capture(launchEnv: Record<string, string>): { prefix: string[] | null; leaked: boolean } {
				const script = `const m = await import(${JSON.stringify(tokenModule)}); m.captureProgramResumePrefix();
console.log(JSON.stringify({ prefix: m.getProgramResumePrefix() ?? null, leaked: ${JSON.stringify(RESUME_PREFIX_ENV)} in process.env }));`;
				const env: Record<string, string> = {};
				for (const key in process.env) {
					const v = process.env[key];
					if (v !== undefined && key !== RESUME_PREFIX_ENV) env[key] = v;
				}
				const result = Bun.spawnSync([process.execPath, "-e", script], { cwd, env: { ...env, ...launchEnv } });
				if (result.exitCode !== 0) throw new Error(result.stderr.toString());
				return JSON.parse(result.stdout.toString());
			}

			it("rejects a value only a project dotenv file defines", () => {
				fs.writeFileSync(path.join(cwd, ".env"), `${RESUME_PREFIX_ENV}='${value}'\n`);
				expect(capture({})).toEqual({ prefix: null, leaked: false });
			});

			it("accepts a value present in the launch environment", () => {
				expect(capture({ [RESUME_PREFIX_ENV]: value })).toEqual({ prefix: ["tern-kata", "--"], leaked: false });
			});

			it("does not load pi-utils/env, whose dotenv loading must wait for --profile", () => {
				const agentDir = path.join(cwd, "agent");
				fs.mkdirSync(agentDir);
				fs.writeFileSync(path.join(agentDir, ".env"), "RESUME_PREFIX_SENTINEL=1\n");
				const script = `await import(${JSON.stringify(tokenModule)});
const before = process.env.RESUME_PREFIX_SENTINEL;
await import("@oh-my-pi/pi-utils/env");
console.log(JSON.stringify({ before: before ?? null, after: process.env.RESUME_PREFIX_SENTINEL ?? null }));`;
				const result = Bun.spawnSync([process.execPath, "-e", script], {
					cwd: path.resolve(import.meta.dir, ".."),
					env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
				});
				if (result.exitCode !== 0) throw new Error(result.stderr.toString());
				// The second import proves the sentinel is loadable, so `before` being null is meaningful.
				expect(JSON.parse(result.stdout.toString())).toEqual({ before: null, after: "1" });
			});
		});
	});
});
