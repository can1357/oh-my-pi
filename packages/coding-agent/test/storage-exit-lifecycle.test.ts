import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

let tempDir = "";
const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const HISTORY_STORAGE_MODULE = path.resolve(import.meta.dir, "../src/session/history-storage.ts");
const AGENT_STORAGE_MODULE = path.resolve(import.meta.dir, "../src/session/agent-storage.ts");

async function freshStorage(prefix = "omp-history-write-through-"): Promise<HistoryStorage> {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	const dbPath = path.join(tempDir, "history.db");
	HistoryStorage.close();
	return HistoryStorage.open(dbPath);
}

beforeEach(() => {
	HistoryStorage.close();
});

afterEach(async () => {
	HistoryStorage.close();
	if (tempDir) {
		await removeWithRetries(tempDir).catch(() => {});
		tempDir = "";
	}
});

describe("HistoryStorage deferred writes", () => {
	it("shows a submitted prompt in process at once and writes it once, in order, when flushed", async () => {
		const storage = await freshStorage();
		await storage.add("before");
		void storage.add("submitted", "/repo", "session-a");
		using peer = new Database(path.join(tempDir, "history.db"));
		const stored = () =>
			peer
				.query<{ prompt: string; use_count: number }, []>("SELECT prompt, use_count FROM history ORDER BY id")
				.all();
		// Another connection does not see the queued prompt yet...
		expect(stored()).toEqual([{ prompt: "before", use_count: 1 }]);
		// ...while recall and search in this process already list it.
		expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["submitted", "before"]);
		expect(storage.search("submit", 10)).toMatchObject([
			{ prompt: "submitted", cwd: "/repo", sessionId: "session-a", useCount: 1 },
		]);
		expect(stored()).toEqual([{ prompt: "before", use_count: 1 }]);

		await storage.flush();
		expect(stored()).toEqual([
			{ prompt: "before", use_count: 1 },
			{ prompt: "submitted", use_count: 1 },
		]);

		await storage.add("after");
		HistoryStorage.close();
		expect(stored()).toEqual([
			{ prompt: "before", use_count: 1 },
			{ prompt: "submitted", use_count: 1 },
			{ prompt: "after", use_count: 1 },
		]);
	});

	it("writes every queued prompt when closed without waiting", async () => {
		const storage = await freshStorage();
		void storage.add("alpha", "/repo", "session-a");
		void storage.add("beta", "/repo", "session-a");
		void storage.add("alpha", "/other", "session-b");
		void storage.add("gamma", "/repo", "session-a");
		HistoryStorage.close();

		using db = new Database(path.join(tempDir, "history.db"));
		expect(db.query("SELECT prompt, use_count, cwd, session_id FROM history ORDER BY id").all()).toEqual([
			{ prompt: "alpha", use_count: 2, cwd: "/other", session_id: "session-b" },
			{ prompt: "beta", use_count: 1, cwd: "/repo", session_id: "session-a" },
			{ prompt: "gamma", use_count: 1, cwd: "/repo", session_id: "session-a" },
		]);
	});

	it("folds a queued resubmission into its stored prompt and deletes a queued prompt from recall", async () => {
		const storage = await freshStorage();
		await storage.add("repeat", "/first", "session-a");
		const storedId = storage.getRecent(1)[0]?.id;
		void storage.add("repeat", "/second", "session-b");
		void storage.add("typo");

		expect(storage.getRecent(10)).toMatchObject([
			{ prompt: "typo", useCount: 1 },
			{ id: storedId, prompt: "repeat", cwd: "/second", sessionId: "session-b", useCount: 2 },
		]);
		const typo = storage.search("typo", 10)[0]!;
		storage.delete(typo.id);
		expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["repeat"]);
		HistoryStorage.close();

		using db = new Database(path.join(tempDir, "history.db"));
		expect(db.query("SELECT id, prompt, use_count, cwd, session_id FROM history").all()).toEqual([
			{ id: storedId, prompt: "repeat", use_count: 2, cwd: "/second", session_id: "session-b" },
		]);
	});
});

describe("storage process-exit cleanup", () => {
	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-storage-exit-"));
	});

	const historyPath = () => path.join(tempDir, "history.db");
	const agentPath = () => path.join(tempDir, "agent.db");
	const openHistory = (name = "history") => `const ${name} = HistoryStorage.open(${JSON.stringify(historyPath())});`;
	const openAgent = () => `const agent = await AgentStorage.open(${JSON.stringify(agentPath())});`;

	async function childScript(...commands: string[]): Promise<string> {
		const script = [
			'import { postmortem } from "@oh-my-pi/pi-utils";',
			`import { HistoryStorage } from ${JSON.stringify(HISTORY_STORAGE_MODULE)};`,
			`import { AgentStorage } from ${JSON.stringify(AGENT_STORAGE_MODULE)};`,
			"postmortem.installProcessHandlers();",
			...commands,
			"process.exit(0);",
		].join("\n");
		const child = Bun.spawn([process.execPath, "--eval", script], {
			cwd: REPO_ROOT,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, output, error] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code, error).toBe(0);
		return output;
	}

	async function checkpoint(source: string): Promise<Database> {
		// A copy without a WAL can only see frames checkpointed by the exiting process.
		const copy = `${source}.checkpoint`;
		await Bun.write(copy, Bun.file(source));
		return new Database(copy);
	}

	it.each([
		{ mode: "hard exit", before: [], after: [] },
		{
			mode: "cleanup running",
			before: [
				"const gate = Promise.withResolvers();",
				'postmortem.register("blocker", () => gate.promise);',
				"const cleanup = postmortem.cleanup();",
			],
			after: ["gate.resolve();", "await cleanup;"],
		},
		{ mode: "cleanup finished", before: ["await postmortem.cleanup();"], after: [] },
	])("flushes and checkpoints deferred model metrics at $mode", async ({ before, after, mode }) => {
		const queuedHistory =
			mode === "hard exit" ? [openHistory(), 'void history.add("before exit", "/tmp", "exit-session");'] : [];
		await childScript(
			...before,
			...queuedHistory,
			openAgent(),
			'void agent.recordModelPerf("openai/repro", { outputTokens: 10, durationMs: 1000 });',
			...after,
		);
		using perf = await checkpoint(path.join(path.dirname(agentPath()), "model-perf.db"));
		expect(
			perf.query("SELECT samples, output_tokens, gen_ms FROM model_perf WHERE model_key = 'openai/repro'").get(),
		).toEqual({ samples: 1, output_tokens: 10, gen_ms: 1000 });
		if (queuedHistory.length) {
			using history = await checkpoint(historyPath());
			expect(history.query("SELECT prompt FROM history").get()).toEqual({ prompt: "before exit" });
		}
	});

	it("keeps stores opened after manual postmortem cleanup usable", async () => {
		const output = await childScript(
			"await postmortem.cleanup();",
			openHistory(),
			'void history.add("opened after cleanup", "/tmp", "late-session");',
			"HistoryStorage.close();",
			openHistory("reopened"),
			"const prompts = reopened.getRecent(10).map(row => row.prompt);",
			"HistoryStorage.close();",
			openAgent(),
			'agent.recordUsage("command", "after-cleanup");',
			'const commands = [...agent.listUsage("command").keys()];',
			"AgentStorage.close();",
			"console.log(JSON.stringify({ prompts, commands }));",
		);
		expect(JSON.parse(output)).toEqual({ prompts: ["opened after cleanup"], commands: ["after-cleanup"] });
	});

	it("keeps a handle held across a manual cleanup usable", async () => {
		const output = await childScript(
			openAgent(),
			'agent.recordUsage("command", "before-cleanup");',
			"await postmortem.cleanup();",
			'agent.recordUsage("command", "after-cleanup");',
			'console.log(JSON.stringify([...agent.listUsage("command").keys()].sort()));',
		);
		expect(JSON.parse(output)).toEqual(["after-cleanup", "before-cleanup"]);
	});
});
