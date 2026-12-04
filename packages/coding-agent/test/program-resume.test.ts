import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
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
	getProgramResumeToken,
	OSC_7577_TOKEN_ENV,
	RESUME_PREFIX_ENV,
} from "@oh-my-pi/pi-coding-agent/utils/program-resume-token";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readLaunchEnv } from "@oh-my-pi/pi-utils/launch-env";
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
			captureProgramResumePrefix(() => new Map(launched === null ? [] : [[RESUME_PREFIX_ENV, launched]]));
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

		it("clears the record when a prefixed report outgrows the byte limit", () => {
			startup(JSON.stringify(["tern-kata", "x".repeat(900), "--"]));
			const state = start("/tmp/sessions/ok.jsonl");
			expect(writes).toHaveLength(1);

			state.sessionFile = `/tmp/${"a".repeat(1200)}.jsonl`;
			reportProgramResume();
			expect(latest(2).clear).toBe("1");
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
			captureProgramResumePrefix(() => new Map([[RESUME_PREFIX_ENV, evil]]));
			start("/tmp/sessions/abc.jsonl");
			expect(decodeArgv(latest(1).argv).slice(0, 2)).toEqual(["tern-kata", "--"]);
		});

		it("accepts a launcher value when the launch environment is a snapshot of the live env (no procfs)", () => {
			const raw = JSON.stringify(["tern-kata", "--"]);
			process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
			process.env[RESUME_PREFIX_ENV] = raw;
			captureProgramResumePrefix(() => readLaunchEnv({ procfs: false, execArgv: ["--no-env-file"] }));
			start("/tmp/sessions/abc.jsonl");
			expect(decodeArgv(latest(1).argv).slice(0, 2)).toEqual(["tern-kata", "--"]);
		});

		it("removes the prefix from the env in initProgramResume for hosts that never ran the CLI startup capture", () => {
			process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
			// Set in-process, so it is not in the launch environment (or no launch environment exists off Linux):
			// the host path ignores it on every platform, and removal shows the capture ran.
			process.env[RESUME_PREFIX_ENV] = JSON.stringify(["tern-kata", "--"]);
			start("/tmp/sessions/abc.jsonl");
			expect(process.env[RESUME_PREFIX_ENV]).toBeUndefined();
			expect(decodeArgv(latest(1).argv)).toEqual(OMP_ONLY);
		});

		describe("without a launch environment (dotenv file check)", () => {
			const raw = JSON.stringify(["tern-kata", "--"]);
			let dir: TempDir;
			const cwd = process.cwd();
			beforeEach(() => {
				dir = TempDir.createSync("@omp-resume-fallback-");
				process.chdir(dir.path());
			});
			afterEach(async () => {
				process.chdir(cwd);
				await dir.remove();
			});

			it("rejects a value a dotenv file in the cwd defines", async () => {
				await Bun.write(path.join(dir.path(), ".env"), `${RESUME_PREFIX_ENV}=x\n`);
				process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
				process.env[RESUME_PREFIX_ENV] = raw;
				captureProgramResumePrefix(() => undefined);
				start("/tmp/sessions/abc.jsonl");
				expect(decodeArgv(latest(1).argv)).toEqual(OMP_ONLY);
			});

			it("accepts a value when no dotenv file in the cwd defines it", () => {
				process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
				process.env[RESUME_PREFIX_ENV] = raw;
				captureProgramResumePrefix(() => undefined);
				start("/tmp/sessions/abc.jsonl");
				expect(decodeArgv(latest(1).argv).slice(0, 2)).toEqual(["tern-kata", "--"]);
			});

			it("refuses a snapshot match a --env-file file supplied under --no-env-file", async () => {
				await Bun.write(path.join(dir.path(), "custom.env"), `${RESUME_PREFIX_ENV}=${raw}\n`);
				process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
				process.env[RESUME_PREFIX_ENV] = raw;
				const snapshot = new Map([[RESUME_PREFIX_ENV, raw]]);
				captureProgramResumePrefix(() => snapshot, ["--no-env-file", "--env-file=custom.env"]);
				start("/tmp/sessions/abc.jsonl");
				expect(decodeArgv(latest(1).argv)).toEqual(OMP_ONLY);
			});

			it("keeps a snapshot match when the --env-file files do not define it", async () => {
				await Bun.write(path.join(dir.path(), "custom.env"), "OTHER=1\n");
				await Bun.write(path.join(dir.path(), ".env"), `${RESUME_PREFIX_ENV}=x\n`);
				process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
				process.env[RESUME_PREFIX_ENV] = raw;
				captureProgramResumePrefix(
					() => new Map([[RESUME_PREFIX_ENV, raw]]),
					["--no-env-file", "--env-file=custom.env"],
				);
				start("/tmp/sessions/abc.jsonl");
				expect(decodeArgv(latest(1).argv).slice(0, 2)).toEqual(["tern-kata", "--"]);
			});
		});

		describe("provenance in a real process", () => {
			const tokenModule = path.resolve(import.meta.dir, "../src/utils/program-resume-token.ts");
			const envModule = path.resolve(import.meta.dir, "../../utils/src/env.ts");
			const value = JSON.stringify(["tern-kata", "--"]);
			let dir: TempDir;
			beforeEach(() => {
				dir = TempDir.createSync("@omp-resume-prefix-");
			});
			afterEach(async () => {
				await dir.remove();
			});

			/** Run `source` as a script in `dir` under a fresh bun process whose launch env is the test env plus `launchEnv`. */
			async function run(source: string, launchEnv: Record<string, string>, agentDir?: string): Promise<unknown> {
				const script = path.join(dir.path(), "script.ts");
				await Bun.write(script, source);
				const env: Record<string, string> = {};
				for (const key in process.env) {
					const v = process.env[key];
					if (v !== undefined && key !== RESUME_PREFIX_ENV) env[key] = v;
				}
				if (agentDir) env.PI_CODING_AGENT_DIR = agentDir;
				const result = Bun.spawnSync([process.execPath, script], {
					cwd: dir.path(),
					env: { ...env, ...launchEnv },
				});
				if (result.exitCode !== 0) throw new Error(result.stderr.toString());
				return JSON.parse(result.stdout.toString());
			}

			const captureScript = `import { captureProgramResumePrefix, getProgramResumePrefix, RESUME_PREFIX_ENV } from ${JSON.stringify(tokenModule)};
const loaded = process.env[RESUME_PREFIX_ENV] ?? null;
captureProgramResumePrefix();
console.log(JSON.stringify({ loaded, prefix: getProgramResumePrefix() ?? null, leaked: RESUME_PREFIX_ENV in process.env }));
`;

			it("rejects a value only a project dotenv file defines", async () => {
				await Bun.write(path.join(dir.path(), ".env"), `${RESUME_PREFIX_ENV}='${value}'\n`);
				// `loaded` is the positive control: Bun did put the dotenv value into the env before capture.
				expect(await run(captureScript, {})).toEqual({ loaded: value, prefix: null, leaked: false });
			});

			it("accepts a value present in the launch environment", async () => {
				expect(await run(captureScript, { [RESUME_PREFIX_ENV]: value })).toEqual({
					loaded: value,
					prefix: ["tern-kata", "--"],
					leaked: false,
				});
			});

			it("lets a host that never ran cli.ts capture the launcher's prefix from procfs (Linux only)", async () => {
				const script = `import { initProgramResume } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/utils/program-resume.ts"))};
import { getProgramResumePrefix } from ${JSON.stringify(tokenModule)};
initProgramResume({ sessionFile: () => undefined, cwd: () => "/tmp" });
console.log(JSON.stringify(getProgramResumePrefix() ?? null));
`;
				expect(await run(script, { [RESUME_PREFIX_ENV]: value })).toEqual(
					process.platform === "linux" ? ["tern-kata", "--"] : null,
				);
			});

			it("does not load pi-utils/env, whose dotenv loading must wait for --profile", async () => {
				const agentDir = path.join(dir.path(), "agent");
				await Bun.write(path.join(agentDir, ".env"), "RESUME_PREFIX_SENTINEL=1\n");
				const probe = `console.log(JSON.stringify(process.env.RESUME_PREFIX_SENTINEL ?? null));\n`;
				const tokenOnly = `import ${JSON.stringify(tokenModule)};\n${probe}`;
				const withEnv = `import ${JSON.stringify(tokenModule)};\nimport ${JSON.stringify(envModule)};\n${probe}`;
				expect(await run(tokenOnly, {}, agentDir)).toBeNull();
				// Control: the sentinel is loadable, so the null above means the token module did not load pi-utils/env.
				expect(await run(withEnv, {}, agentDir)).toBe("1");
			});

			it.skipIf(process.platform === "win32")(
				"keeps the captured prefix out of native shell commands",
				async () => {
					const nativesModule = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);
					const script = `import { captureProgramResumePrefix } from ${JSON.stringify(tokenModule)};
import { executeShell } from ${JSON.stringify(nativesModule)};
captureProgramResumePrefix();
let out = "";
const shell = await executeShell({ command: "printenv ${RESUME_PREFIX_ENV}" }, (err, chunk) => {
	if (!err) out += chunk;
});
console.log(JSON.stringify({ exitCode: shell.exitCode, out }));
process.exit(0);
`;
					expect(await run(script, { [RESUME_PREFIX_ENV]: value })).toEqual({ exitCode: 1, out: "" });
				},
				30_000,
			);
		});
	});

	it("replaces a startup --cwd flag with the current session directory without touching non-cwd tokens", () => {
		process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
		const state = {
			sessionFile: "/tmp/sessions/moved.jsonl" as string | undefined,
			cwd: "/tmp/orig/subdir",
			launchArgs: ["--cwd", "subdir", "--model", "opus"],
		};

		initProgramResume({
			sessionFile: () => state.sessionFile,
			cwd: () => state.cwd,
			baseCmd: () => ["/usr/local/bin/omp"],
			launchArgs: () => state.launchArgs,
			nowSeconds: () => SPEC_TIME,
		});
		expect(writes).toHaveLength(1);
		expect(decodeArgv(parseOsc7577(writes[0], SPEC_TOKEN).argv)).toEqual([
			"/usr/local/bin/omp",
			"--model",
			"opus",
			"--restore",
			path.resolve("/tmp/sessions/moved.jsonl"),
			"--cwd",
			path.resolve("/tmp/orig/subdir"),
		]);

		state.cwd = "/tmp/relocated";
		reportProgramResume();
		expect(writes).toHaveLength(2);
		expect(decodeArgv(parseOsc7577(writes[1], SPEC_TOKEN).argv)).toEqual([
			"/usr/local/bin/omp",
			"--model",
			"opus",
			"--restore",
			path.resolve("/tmp/sessions/moved.jsonl"),
			"--cwd",
			path.resolve("/tmp/relocated"),
		]);
	});

	// `process.env` edits never reach libc's environ in Bun, so the token has to
	// start in a real process environment for this to exercise the leak.
	it.skipIf(process.platform === "win32")(
		"keeps the captured token out of native shell commands",
		async () => {
			const tokenModule = Bun.resolveSync("@oh-my-pi/pi-coding-agent/utils/program-resume-token", import.meta.dir);
			const script = `
				import { captureProgramResumeToken } from ${JSON.stringify(tokenModule)};
				import { executeShell } from "@oh-my-pi/pi-natives";
				const captured = captureProgramResumeToken();
				let shellOut = "";
				const shell = await executeShell({ command: "printenv OSC7577_TOKEN" }, (err, chunk) => {
					if (!err) shellOut += chunk;
				});
				console.log(JSON.stringify({ captured, exitCode: shell.exitCode, out: shellOut }));
				process.exit(0);
			`;
			const child = Bun.spawn([process.execPath, "-e", script], {
				cwd: path.join(import.meta.dir, ".."),
				env: { ...Bun.env, [OSC_7577_TOKEN_ENV]: SPEC_TOKEN },
				stdout: "pipe",
				stderr: "inherit",
			});
			const stdout = await new Response(child.stdout).text();
			expect(await child.exited).toBe(0);
			expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({ captured: SPEC_TOKEN, exitCode: 1, out: "" });
		},
		30_000,
	);
});
