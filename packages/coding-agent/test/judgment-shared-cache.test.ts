import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { JudgmentCache } from "@oh-my-pi/pi-coding-agent/judgment";
import { TempDir } from "@oh-my-pi/pi-utils";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const MODE_TERMINAL_MODULE = path.join(import.meta.dir, "helpers/mode-terminal.ts");
/** Under a loaded test machine a child needs seconds to load the omp modules. */
const TEST_TIMEOUT_MS = 40_000;

/**
 * `sharedJudgmentCache()` is off under the test runner, so each test uses it in an omp process of its own.
 * The process counts as an interactive host: its writes wait up to 5 s for a lock, longer than any test holds one.
 */
const PRELUDE = `
import * as fs from "node:fs";
import { postmortem, setInteractiveHost } from "@oh-my-pi/pi-utils";
import { sharedJudgmentCache } from "@oh-my-pi/pi-coding-agent/judgment";
setInteractiveHost(true);
const print = line => fs.writeSync(1, line + "\\n");
const MODEL = "test/judge";
const request = { state: "state", questions: { done: { type: "noul", instructions: "Is it done?" } } };
const billed = {
	provider: "test",
	model: "judge",
	usage: {
		input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	answers: { done: { type: "noul", noul: 0.9 } },
};
`;

/** A session with no model calls, for the modes that own a process exit. */
const SESSION = `
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
const cwd = process.env.HOME;
await Settings.init({ inMemory: true, cwd });
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
const session = new AgentSession({
	agent: new Agent({
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5"), systemPrompt: ["test"], tools: [], messages: [] },
	}),
	sessionManager: SessionManager.inMemory(cwd),
	settings: Settings.isolated(),
	modelRegistry: new ModelRegistry(authStorage),
});
`;

/** Bill one judgment. "recording" is printed first: a write on this thread would hold the line back. */
const RECORD = `
const cache = sharedJudgmentCache();
const cached = await cache.lookup(MODEL, request);
print("recording");
cache.record(MODEL, cached, request.questions, billed);
`;

function spawnOmp(temp: TempDir, dbPath: string, script: string) {
	const child = Bun.spawn([process.execPath, "--eval", PRELUDE + script], {
		cwd: REPO_ROOT,
		env: {
			...process.env,
			PI_TEST_RUNTIME: undefined,
			BUN_ENV: undefined,
			NODE_ENV: undefined,
			HOME: temp.path(),
			USERPROFILE: temp.path(),
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
			PI_CONFIG_DIR: undefined,
			PI_CODING_AGENT_DIR: undefined,
			XDG_DATA_HOME: undefined,
			XDG_STATE_HOME: undefined,
			XDG_CACHE_HOME: undefined,
			OMP_JUDGMENT_CACHE_DB: dbPath,
			// Below a file, so the cache's maintenance ping cannot start a daemon that outlives the test.
			OMP_DAEMON_DIR: path.join(import.meta.path, "daemon"),
			OMP_DAEMON_TCP: undefined,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(TEST_TIMEOUT_MS - 5_000),
	});
	const stderr = new Response(child.stderr).text();
	let output = "";
	let changed = Promise.withResolvers<void>();
	let ended = false;
	const drained = (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of child.stdout) {
			output += decoder.decode(chunk, { stream: true });
			changed.resolve();
			changed = Promise.withResolvers<void>();
		}
		ended = true;
		changed.resolve();
	})();
	return {
		exited: child.exited,
		/** Resolves once the process printed `line`. */
		async printed(line: string): Promise<void> {
			while (!output.split("\n").includes(line)) {
				if (ended) throw new Error(`the process ended without printing "${line}": ${output}${await stderr}`);
				await changed.promise;
			}
		},
		/** The printed lines, once the process exited cleanly. */
		async lines(): Promise<string[]> {
			const [code, error] = await Promise.all([child.exited, stderr, drained]);
			expect(code, error).toBe(0);
			return output.trim().split("\n");
		},
	};
}

/** Another omp process's write transaction on the database at `dbPath`. */
function lockDatabase(dbPath: string): Database {
	const other = new Database(dbPath);
	other.run("PRAGMA journal_mode=WAL");
	other.run("BEGIN IMMEDIATE");
	return other;
}

function storedRows(db: Database): { answers: number; usage: number } | null {
	return db
		.query<{ answers: number; usage: number }, []>(
			"SELECT (SELECT count(*) FROM judgment_answer) AS answers, (SELECT count(*) FROM judgment_usage) AS usage",
		)
		.get();
}

describe("shared judgment cache", () => {
	it(
		"keeps the event loop running while a write waits for another process's lock",
		async () => {
			using temp = TempDir.createSync("omp-judgment-shared-");
			const dbPath = temp.join("cache.db");
			JudgmentCache.open(dbPath).close();
			using other = lockDatabase(dbPath);
			const omp = spawnOmp(
				temp,
				dbPath,
				`${RECORD}
				setTimeout(async () => {
					print("timer");
					await postmortem.quit(0);
				}, 0);`,
			);
			await omp.printed("recording");
			const first = await Promise.race([
				omp.printed("timer").then(() => "timer fired"),
				Bun.sleep(3_000).then(() => "event loop blocked until the lock was released"),
			]);
			other.run("COMMIT");
			expect(first).toBe("timer fired");
			await omp.lines();
			expect(storedRows(other)).toEqual({ answers: 1, usage: 1 });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"caches answers after another process held the lock while the database was created",
		async () => {
			using temp = TempDir.createSync("omp-judgment-shared-");
			const dbPath = temp.join("cache.db");
			using other = lockDatabase(dbPath);
			const omp = spawnOmp(
				temp,
				dbPath,
				`print("opening");
				const cache = sharedJudgmentCache();
				const cached = await cache.lookup(MODEL, request);
				cache.record(MODEL, cached, request.questions, billed);
				const deadline = Date.now() + 8_000;
				let answers = {};
				while (Object.keys(answers).length === 0 && Date.now() < deadline) {
					await Bun.sleep(50);
					({ answers } = await cache.lookup(MODEL, request));
				}
				print(JSON.stringify(answers));
				await postmortem.quit(0);`,
			);
			await omp.printed("opening");
			// Longer than the 1 s a headless host waits, shorter than an interactive host's 5 s.
			await Bun.sleep(2_500);
			other.run("COMMIT");
			expect((await omp.lines()).at(-1)).toBe(JSON.stringify({ done: { type: "noul", noul: 0.9 } }));
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"keeps using the database a relative path named first after the process changes directory",
		async () => {
			using temp = TempDir.createSync("omp-judgment-shared-");
			const [before, after] = [temp.join("before"), temp.join("after")];
			fs.mkdirSync(before);
			fs.mkdirSync(after);
			const omp = spawnOmp(
				temp,
				"cache.db",
				`import { Database } from "bun:sqlite";
				import { JudgmentCache } from "@oh-my-pi/pi-coding-agent/judgment";
				process.chdir(${JSON.stringify(before)});
				const store = JudgmentCache.open("cache.db");
				store.record(MODEL, store.lookup(MODEL, request), request.questions, billed);
				store.close();
				const cache = sharedJudgmentCache();
				const waiting = await cache.lookup(MODEL, { ...request, state: "waiting" });
				const other = new Database("cache.db");
				other.run("BEGIN IMMEDIATE");
				cache.record(MODEL, waiting, request.questions, billed);
				process.chdir(${JSON.stringify(after)});
				let answers = {};
				// On a loaded machine the thread that answers may need longer to start than one lookup waits.
				for (let i = 0; i < 3 && !answers.done; i++) ({ answers } = await cache.lookup(MODEL, request));
				print(JSON.stringify(answers));
				other.run("COMMIT");
				await postmortem.quit(0);`,
			);
			expect(await omp.lines()).toEqual([JSON.stringify({ done: { type: "noul", noul: 0.9 } })]);
			expect(fs.readdirSync(after)).toEqual([]);
		},
		TEST_TIMEOUT_MS,
	);

	const exits: { exit: string; script: string; skip: boolean }[] = [
		{
			exit: "an RPC host exits",
			skip: false,
			script: `import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
			${SESSION}${RECORD}
			await runRpcMode(session);`,
		},
		{
			// Windows restarts through a child process and an awaited exit cleanup instead.
			exit: "/restart replaces the process",
			skip: process.platform === "win32",
			script: `import { vi } from "bun:test";
			import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
			import * as workerClient from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
			import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
			import { createModeTerminal } from ${JSON.stringify(MODE_TERMINAL_MODULE)};
			${SESSION}
			initTheme();
			const frame = createModeTerminal().frame;
			const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, frame);
			vi.spyOn(workerClient, "resolveCliEntryCmd").mockReturnValue([Bun.which("true")]);
			${RECORD}
			await mode.restart();`,
		},
	];
	for (const { exit, script, skip } of exits) {
		it.skipIf(skip)(
			`stores a billed answer that waits for a lock when ${exit}`,
			async () => {
				using temp = TempDir.createSync("omp-judgment-shared-");
				const dbPath = temp.join("cache.db");
				JudgmentCache.open(dbPath).close();
				using other = lockDatabase(dbPath);
				const omp = spawnOmp(temp, dbPath, script);
				await omp.printed("recording");
				// A process that does not wait for its queued write is gone before the lock is.
				await Promise.race([omp.exited, Bun.sleep(1_500)]);
				other.run("COMMIT");
				await omp.lines();
				expect(storedRows(other)).toEqual({ answers: 1, usage: 1 });
			},
			TEST_TIMEOUT_MS,
		);
	}
});
