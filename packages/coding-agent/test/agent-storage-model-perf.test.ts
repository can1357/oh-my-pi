import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentStorageApi } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	type ModelPerfBatch,
	type ModelPerfSample,
	ModelPerfStore,
	normalizeModelPerfSample,
} from "@oh-my-pi/pi-coding-agent/session/model-perf-store";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createTestSession, disposeTestSessions, harnessDir } from "./helpers/t-agent-session-7";

const MODEL_PERF_FLUSH_DELAY_MS = 60_000;
const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const STORAGE_MODULE = JSON.stringify(path.resolve(import.meta.dir, "../src/session/agent-storage.ts"));
const PERF_STORE_MODULE = JSON.stringify(path.resolve(import.meta.dir, "../src/session/model-perf-store.ts"));
const MARKER_V2 = "SELECT value FROM meta WHERE key = 'model_perf_backfill_v2'";
/** Reopen the default agent DB, read perf, which starts the stats import, and wait for its marker. */
const REOPEN = `
import { Database } from "bun:sqlite";
import * as path from "node:path";
(await AgentStorage.open()).getModelPerf();
const file = path.join(process.env.PI_CODING_AGENT_DIR, "model-perf.db");
for (const end = Date.now() + 20_000; Date.now() < end; await Bun.sleep(10)) {
	try {
		using db = new Database(file, { readonly: true });
		if (db.query(${JSON.stringify(MARKER_V2)}).get()) break;
	} catch {}
}
AgentStorage.close();`;

/** One `omp stats` messages row; an eighth value fills the `service_tier` column. */
type StatsRow = Array<string | number | null>;

/** Runs `script` in a fresh Bun process with `AgentStorage` imported. */
async function runProbe(script: string, env: Record<string, string | undefined>): Promise<void> {
	const cmd = [process.execPath, "--eval", `import { AgentStorage } from ${STORAGE_MODULE};\n${script}`];
	const child = Bun.spawn(cmd, { cwd: REPO_ROOT, env, stdout: "ignore", stderr: "pipe" });
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	expect(exitCode, stderr).toBe(0);
}

/** An env whose default agent DB and stats DB resolve under the harness dir. */
function isolatedProfile() {
	const home = harnessDir().join("home");
	const agentDir = harnessDir().join("agent");
	return {
		agentDb: path.join(agentDir, "agent.db"),
		perfDb: path.join(agentDir, "model-perf.db"),
		statsDb: path.join(home, ".omp", "stats.db"),
		env: {
			...Bun.env,
			HOME: home,
			USERPROFILE: home,
			OMP_PROFILE: "",
			PI_PROFILE: "",
			PI_CODING_AGENT_DIR: agentDir,
			PI_CONFIG_DIR: ".omp",
		},
	};
}

function writeStatsDb(rows: StatsRow[], file = harnessDir().join("stats.db")): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tier = rows[0].length > 7 ? ", service_tier TEXT" : "";
	using db = new Database(file);
	db.run(
		`CREATE TABLE messages (provider TEXT, model TEXT, output_tokens INTEGER, duration INTEGER, ttft INTEGER, stop_reason TEXT, timestamp INTEGER${tier})`,
	);
	using insert = db.prepare(`INSERT INTO messages VALUES (${rows[0].map(() => "?").join(", ")})`);
	db.transaction(() => {
		for (const row of rows) insert.run(...row);
	})();
	return file;
}

function readRow(dbPath: string, sql: string): unknown {
	using db = new Database(dbPath, { readonly: true });
	return db.query(sql).get();
}

describe("AgentStorage model perf aggregates", () => {
	const dbPath = () => harnessDir().join("agent.db");
	const perfPath = () => harnessDir().join("model-perf.db");
	const openStorage = () => AgentStorage.open(dbPath());
	const batch = (seq: number, modelKey: string): ModelPerfBatch => ({
		seq,
		rows: [normalizeModelPerfSample(modelKey, { outputTokens: 100, durationMs: 1000 })!],
	});
	const samplesOf = (modelKey: string) =>
		readRow(perfPath(), `SELECT samples FROM model_perf WHERE model_key = '${modelKey}'`);

	/** An agent.db as an older version left it, holding 40 samples of `openai/old`. */
	async function legacyAgentDb(): Promise<void> {
		await openStorage();
		AgentStorage.close();
		using db = new Database(dbPath());
		db.run(
			"INSERT INTO model_perf (model_key, samples, output_tokens, gen_ms) VALUES ('openai/old', 40, 4000, 40000)",
		);
	}

	const perfStore = () => {
		const store = new ModelPerfStore(perfPath(), dbPath());
		return Object.assign(store, { [Symbol.dispose]: () => store.close() });
	};

	/** Records every sample, then advances past the deferred batch window and awaits the shared flush. */
	async function record(storage: AgentStorageApi, ...samples: Array<[string, ModelPerfSample]>) {
		const writes = samples.map(([key, sample]) => storage.recordModelPerf(key, sample));
		vi.advanceTimersByTime(MODEL_PERF_FLUSH_DELAY_MS);
		await Promise.all(writes);
		return storage.getModelPerf();
	}

	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(async () => {
		vi.useRealTimers();
		AgentStorage.close();
		await disposeTestSessions();
	});

	it("averages TPS over total request duration and TTFT over reporting samples, dropping unmeasurable samples", async () => {
		const perf = await record(
			await openStorage(),
			["openai/gpt-5", { outputTokens: 1000, durationMs: 6000, ttftMs: 1000 }],
			["openai/gpt-5", { outputTokens: 500, durationMs: 3000, ttftMs: 500 }],
			["openai/gpt-5", { outputTokens: 0, durationMs: 4000 }],
			["openai/gpt-5", { outputTokens: 100, durationMs: 0 }],
			["openai/gpt-5", { outputTokens: Number.NaN, durationMs: 4000 }],
			["openai/gpt-4", { outputTokens: 0, durationMs: 4000 }],
		);
		expect(perf.get("openai/gpt-5")?.samples).toBe(2);
		expect(perf.get("openai/gpt-5")?.tps).toBeCloseTo(1500000 / 9000, 5);
		expect(perf.get("openai/gpt-5")?.ttftMs).toBeCloseTo(750, 5);
		expect(perf.has("openai/gpt-4")).toBe(false);
	});

	it.each([
		["no TTFT reported", { outputTokens: 1000, durationMs: 4000 }, 250, null],
		["out-of-range TTFT (>= duration)", { outputTokens: 1000, durationMs: 4000, ttftMs: 5000 }, 250, null],
		// Hidden-reasoning regression: TTFT near the duration must not inflate throughput.
		["late TTFT", { outputTokens: 1020, durationMs: 7000, ttftMs: 5700 }, 1020000 / 7000, 5700],
		["early TTFT", { outputTokens: 1020, durationMs: 7000, ttftMs: 1700 }, 1020000 / 7000, 1700],
	])("uses the full duration for TPS with %s", async (_label, sample: ModelPerfSample, tps, ttftMs) => {
		const perf = await record(await openStorage(), ["zai/glm-5", sample]);
		expect(perf.get("zai/glm-5")).toMatchObject({
			tps: expect.closeTo(tps, 5),
			ttftMs: ttftMs && expect.closeTo(ttftMs, 5),
		});
	});

	it("records a session turn under the tier the provider reported serving, sharing the bare row with `default`", async () => {
		// The turn loop schedules real timers; closing the storage flushes the deferred batch.
		vi.useRealTimers();
		const storage = await openStorage();
		const astra = { id: "gpt-6-astra", provider: "openai-codex" };
		const { session } = createTestSession({
			model: createMockModel(astra).model,
			mock: {
				...astra,
				// The backend downgraded the first ultrafast request: the row follows the echo, not the setting.
				responses: [
					{ content: ["downgraded"], usage: { input: 100, output: 1000 }, serviceTier: "default" },
					{ content: ["served"], usage: { input: 100, output: 3000 }, serviceTier: "ultrafast" },
				],
			},
			settings: Settings.isolated({ "tier.openai": "ultrafast" }, { storage }),
			config: { serviceTierByFamily: { openai: "ultrafast" } },
		});
		await session.prompt("first");
		await session.prompt("second");
		await session.dispose();
		AgentStorage.close();

		const perf = (await openStorage()).getModelPerf();
		expect(perf.get("openai-codex/gpt-6-astra")?.samples).toBe(1);
		expect(perf.get("openai-codex/gpt-6-astra@ultrafast")?.samples).toBe(1);
	});

	it("serves a still-batched sample to in-process reads and persists it when the storage closes", async () => {
		const storage = await openStorage();
		void storage.recordModelPerf("openai/gpt-5", { outputTokens: 600, durationMs: 3000 });
		expect(storage.getModelPerf().get("openai/gpt-5")?.tps).toBeCloseTo(200, 5);

		void storage.recordModelPerf("openai/gpt-4", { outputTokens: 600, durationMs: 3000 });
		AgentStorage.close();
		expect((await openStorage()).getModelPerf().get("openai/gpt-4")?.tps).toBeCloseTo(200, 5);
	});

	it("records task subagent samples in the shared model performance aggregate", async () => {
		const parent = await Settings.loadIsolated({ cwd: harnessDir().path(), agentDir: harnessDir().path() });
		const sample = { outputTokens: 130, durationMs: 2989.23775, ttftMs: 2324.873 };
		await record(createSubagentSettings(parent).getStorage()!, ["opencode-go/deepseek-v4-flash", sample]);
		const stats = parent.getStorage()?.getModelPerf().get("opencode-go/deepseek-v4-flash");
		expect(stats?.samples).toBe(1);
		expect(stats?.tps).toBeCloseTo(130000 / 2989.23775, 5);
		expect(stats?.ttftMs).toBeCloseTo(2324.873, 5);
	});

	it("skips rows with a NULL model key so perf keys stay selectors", async () => {
		const storage = await openStorage();
		// `TEXT PRIMARY KEY` admits NULL; the model browser iterates every key as a string.
		using db = new Database(dbPath());
		db.run(
			"INSERT INTO model_perf (model_key, samples, output_tokens, gen_ms) VALUES (NULL, 3, 300, 3000), ('openai/gpt-5', 3, 300, 3000)",
		);
		expect([...storage.getModelPerf().keys()]).toEqual(["openai/gpt-5"]);
	});

	it("backfills from an omp stats database, excluding errored and stale turns and splitting served tiers", async () => {
		const storage = await openStorage();
		const now = Date.now();
		const statsDb = writeStatsDb([
			// Two valid turns: 1500 tokens over 8.5s, one with ttft missing.
			["openai", "gpt-5", 1000, 6000, 1000, "stop", now - 5000, null],
			["openai", "gpt-5", 500, 2500, null, "stop", now - 4000, null],
			// Errored, empty, and stale (beyond the recency window) turns are skipped.
			["openai", "gpt-5", 9999, 1, null, "error", now - 3000, null],
			["openai", "gpt-5", 0, 4000, null, "stop", now - 2000, null],
			["openai", "gpt-5", 100_000, 1000, null, "stop", now - 120 * 86_400_000, null],
			// Aborted turns with reported usage are valid samples, like live capture.
			["zai", "glm-5", 300, 3000, 1000, "aborted", now - 1000, null],
			// The ultrafast turn lands in its own row and does not drag up the standard aggregate.
			["openai-codex", "gpt-6-astra", 100, 4000, null, "stop", now - 3000, null],
			["openai-codex", "gpt-6-astra", 3000, 10000, null, "stop", now - 2000, "ultrafast"],
		]);

		using store = perfStore();
		expect(await store.backfill(statsDb)).toBe(5);
		expect(await store.backfill(statsDb)).toBe(0);
		const perf = storage.getModelPerf();
		expect(perf.get("openai/gpt-5")?.samples).toBe(2);
		expect(perf.get("openai/gpt-5")?.tps).toBeCloseTo(1500000 / 8500, 5);
		expect(perf.get("openai/gpt-5")?.ttftMs).toBeCloseTo(1000, 5);
		expect(perf.get("zai/glm-5")?.tps).toBeCloseTo(100, 5);
		expect(perf.get("openai-codex/gpt-6-astra")?.tps).toBeCloseTo(25, 5);
		expect(perf.get("openai-codex/gpt-6-astra@ultrafast")?.tps).toBeCloseTo(300, 5);
	});

	it("caps the backfill at the newest samples per model, from a stats database without a tier column", async () => {
		const storage = await openStorage();
		const now = Date.now();
		// The newest 256 run at 100 t/s; the one excluded oldest row is a 10000 t/s outlier.
		const rows: StatsRow[] = [["openai", "gpt-5", 10_000, 1000, null, "stop", now - 257_000]];
		for (let i = 1; i < 257; i++) rows.push(["openai", "gpt-5", 100, 1000, null, "stop", now - (257 - i) * 1000]);
		using store = perfStore();
		expect(await store.backfill(writeStatsDb(rows))).toBe(256);
		expect(storage.getModelPerf().get("openai/gpt-5")).toMatchObject({ samples: 256, tps: expect.closeTo(100, 5) });
	});

	it("keeps live aggregates and skips the re-import when the v1 import already ran", async () => {
		vi.useRealTimers();
		const { env, agentDb, perfDb, statsDb } = isolatedProfile();
		// A stale stats.db that never saw the live Astra turns.
		writeStatsDb([["openai", "synced-model", 20, 2000, null, "stop", Date.now(), null]], statsDb);
		// A v1 install: the marker is set and the aggregates hold live samples.
		await AgentStorage.open(agentDb);
		AgentStorage.close();
		using db = new Database(agentDb);
		db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('model_perf_backfill', 'complete')");
		db.run(
			"INSERT OR REPLACE INTO model_perf (model_key, samples, output_tokens, gen_ms, ttft_samples, ttft_ms) VALUES ('openai-codex/gpt-6-astra', 40, 40000, 400000, 0, 0)",
		);

		await runProbe(REOPEN, env);

		// The live row survives untouched and nothing is re-imported on top of it.
		const perfSql = "SELECT COUNT(*) AS rows, model_key, samples FROM model_perf";
		expect(readRow(perfDb, perfSql)).toEqual({ rows: 1, model_key: "openai-codex/gpt-6-astra", samples: 40 });
		expect(readRow(perfDb, MARKER_V2)).toEqual({ value: "complete" });
	});

	it("does not start the stats backfill while flushing a live batch on exit", async () => {
		const { env, perfDb, statsDb } = isolatedProfile();
		writeStatsDb([["openai", "repro", 20, 2000, null, "stop", Date.now()]], statsDb);
		const live =
			'void (await AgentStorage.open()).recordModelPerf("openai/repro", { outputTokens: 10, durationMs: 1000 });';
		await runProbe(`${live}\nprocess.exit(0);`, env);
		await runProbe(REOPEN, env);

		// The live sample and the one backfilled stats row both land once.
		const perfSql = "SELECT samples, output_tokens, gen_ms FROM model_perf WHERE model_key = 'openai/repro'";
		expect(readRow(perfDb, perfSql)).toEqual({ samples: 2, output_tokens: 30, gen_ms: 3000 });
		expect(readRow(perfDb, MARKER_V2)).toEqual({ value: "complete" });
	});

	it("lets a process exit naturally mid-window and still persists the pending batch", async () => {
		const startedAt = Date.now();
		const open = `await AgentStorage.open(${JSON.stringify(dbPath())})`;
		await runProbe(`void (${open}).recordModelPerf("openai/natural-exit", { outputTokens: 10, durationMs: 1000 });`, {
			...Bun.env,
			HOME: harnessDir().path(),
			USERPROFILE: harnessDir().path(),
		});
		// A referenced batch timer would hold the process open for the whole window.
		expect(Date.now() - startedAt).toBeLessThan(MODEL_PERF_FLUSH_DELAY_MS / 2);
		const perfSql = "SELECT samples FROM model_perf WHERE model_key = 'openai/natural-exit'";
		expect(readRow(perfPath(), perfSql)).toEqual({ samples: 1 });
	}, 30_000);

	it("counts a sample once in reads before and after the worker stores it", async () => {
		perfStore()[Symbol.dispose]();
		const storage = await openStorage();
		using other = new Database(perfPath());
		other.run("BEGIN IMMEDIATE");
		const stored = storage.recordModelPerf("openai/gpt-5", { outputTokens: 600, durationMs: 3000 });
		vi.advanceTimersByTime(MODEL_PERF_FLUSH_DELAY_MS);
		expect(storage.getModelPerf().get("openai/gpt-5")?.samples).toBe(1);
		other.run("COMMIT");
		await stored;
		expect(samplesOf("openai/gpt-5")).toEqual({ samples: 1 });
		expect(storage.getModelPerf().get("openai/gpt-5")?.samples).toBe(1);
	});

	it.skipIf(process.platform !== "linux")(
		"keeps this process's locks on agent.db and stats.db while copying from them",
		async () => {
			await legacyAgentDb();
			const statsDb = writeStatsDb([["openai", "gpt-5", 100, 1000, null, "stop", Date.now()]]);
			// A process of its own: connections opened before the lock shim is installed hold POSIX locks,
			// as all connections do where it is unavailable. A lost lock lets a peer delete the live WAL.
			await runProbe(
				`
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { ModelPerfStore } from ${PERF_STORE_MODULE};
const files = ${JSON.stringify([dbPath(), statsDb])};
const live = files.map(file => {
	const db = new Database(file);
	db.run("PRAGMA journal_mode=WAL");
	db.run("CREATE TABLE live (x)");
	return db;
});
const locked = () => {
	const inodes = fs.readFileSync("/proc/locks", "utf8").split("\\n").map(line => line.trim().split(/\\s+/).at(-3));
	return files.filter(file => inodes.some(inode => inode?.endsWith(":" + fs.statSync(file).ino))).length;
};
if (locked() !== 2) throw new Error("expected both live connections to hold a lock");
const store = new ModelPerfStore(${JSON.stringify(perfPath())}, files[0]);
if ((await store.backfill(files[1])) !== 1) throw new Error("expected one imported row");
if (locked() !== 2) throw new Error("copying released a live connection's lock");
store.close();
for (const db of live) db.close();`,
				{ ...Bun.env },
			);
			expect(samplesOf("openai/old")).toEqual({ samples: 40 });
		},
	);

	// Windows refuses to replace a file that a connection holds open.
	it.skipIf(process.platform === "win32")(
		"reads and writes the new model-perf.db after a damaged one was replaced",
		async () => {
			const storage = await openStorage();
			const sample: [string, ModelPerfSample] = ["openai/gpt-5", { outputTokens: 100, durationMs: 1000 }];
			await record(storage, sample);
			{
				using db = new Database(perfPath());
				db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
			}
			const file = fs.openSync(perfPath(), "r+");
			fs.writeSync(file, Buffer.alloc(4096, 1), 0, 4096, 0);
			fs.closeSync(file);

			// The worker fails on the damaged file; the next one replaces it and stores both samples.
			await record(storage, sample);
			expect((await record(storage, sample)).get("openai/gpt-5")?.samples).toBe(2);
			void storage.recordModelPerf(...sample);
			AgentStorage.close();
			expect(samplesOf("openai/gpt-5")).toEqual({ samples: 3 });
		},
	);

	it.skipIf(process.platform === "win32")("stores a batch in the file another process put in place", () => {
		using store = perfStore();
		store.apply("w", [batch(1, "openai/gpt-5")]);
		for (const suffix of ["-wal", "-shm", ""]) fs.rmSync(perfPath() + suffix);
		perfStore()[Symbol.dispose]();
		store.apply("w", [batch(2, "openai/gpt-5")]);
		expect(samplesOf("openai/gpt-5")).toEqual({ samples: 1 });
	});

	it("keeps samples and speeds while the OS refuses a worker, and stores them once it allows one", async () => {
		await legacyAgentDb();
		const NativeWorker = globalThis.Worker;
		const storage = await openStorage();
		const sample: [string, ModelPerfSample] = ["openai/gpt-5", { outputTokens: 100, durationMs: 1000 }];
		globalThis.Worker = class {
			constructor() {
				throw new TypeError("Failed to spawn worker thread");
			}
		} as unknown as typeof Worker;
		try {
			const perf = await record(storage, sample);
			expect(perf.get("openai/gpt-5")?.samples).toBe(1);
			expect(perf.get("openai/old")?.samples).toBe(40);
		} finally {
			globalThis.Worker = NativeWorker;
		}
		await record(storage, sample);
		expect(samplesOf("openai/gpt-5")).toEqual({ samples: 2 });
	});

	it("ends the worker once everything is stored and starts another for the next batch", async () => {
		const NativeWorker = globalThis.Worker;
		const ended: Promise<void>[] = [];
		globalThis.Worker = class extends NativeWorker {
			constructor(url: string | URL, options?: WorkerOptions) {
				super(url, options);
				const { promise, resolve } = Promise.withResolvers<void>();
				this.addEventListener("close", () => resolve());
				ended.push(promise);
			}
		} as typeof Worker;
		try {
			const storage = await openStorage();
			const sample: [string, ModelPerfSample] = ["openai/gpt-5", { outputTokens: 100, durationMs: 1000 }];
			await record(storage, sample);
			await ended[0];
			await record(storage, sample);
			await ended[1];
			expect(ended).toHaveLength(2);
			expect(samplesOf("openai/gpt-5")).toEqual({ samples: 2 });
		} finally {
			globalThis.Worker = NativeWorker;
		}
	});

	it("does not report a batch stored when the database could not be opened", async () => {
		const worker = new Worker(new URL("../src/session/model-perf-worker.ts", import.meta.url).href, {
			type: "module",
		});
		const replies: string[] = [];
		const closed = Promise.withResolvers<void>();
		worker.addEventListener("message", (event: MessageEvent<{ type: string }>) => {
			replies.push(event.data.type);
			if (event.data.type === "closed") closed.resolve();
		});
		worker.postMessage({ type: "open", dbPath: harnessDir().path(), agentDbPath: dbPath() });
		worker.postMessage({ type: "apply", writer: "w", batches: [batch(1, "openai/gpt-5")] });
		worker.postMessage({ type: "close" });
		await closed.promise;
		worker.terminate();
		expect(replies).toEqual(["failed", "closed"]);
	});

	it("reads the aggregates agent.db holds before and after they move, and leaves them there", async () => {
		await legacyAgentDb();
		const storage = await openStorage();
		expect(storage.getModelPerf().get("openai/old")?.samples).toBe(40);
		await record(storage, ["openai/old", { outputTokens: 100, durationMs: 1000 }]);
		expect(storage.getModelPerf().get("openai/old")?.samples).toBe(41);

		// An older version running beside this one goes on writing agent.db; nothing is moved twice.
		using old = new Database(dbPath());
		old.run("UPDATE model_perf SET samples = samples + 1 WHERE model_key = 'openai/old'");
		AgentStorage.close();
		await record(await openStorage(), ["openai/old", { outputTokens: 100, durationMs: 1000 }]);
		expect(samplesOf("openai/old")).toEqual({ samples: 42 });
		expect(readRow(dbPath(), "SELECT samples FROM model_perf")).toEqual({ samples: 41 });
	});

	it("starts an interrupted move over, losing and doubling nothing", async () => {
		await legacyAgentDb();
		using store = perfStore();
		using db = new Database(perfPath());
		db.run("CREATE TRIGGER fail BEFORE INSERT ON writers BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
		expect(() => store.apply("w", [batch(1, "openai/old")])).toThrow("interrupted");
		expect(samplesOf("openai/old")).toBeNull();
		db.run("DROP TRIGGER fail");
		store.apply("w", [batch(1, "openai/old")]);
		expect(samplesOf("openai/old")).toEqual({ samples: 41 });
	});

	it("counts a batch sent twice once", () => {
		using store = perfStore();
		store.apply("w", [batch(1, "openai/gpt-5")]);
		store.apply("w", [batch(1, "openai/gpt-5"), batch(2, "openai/gpt-5")]);
		store.apply("other", [batch(1, "openai/gpt-5")]);
		expect(samplesOf("openai/gpt-5")).toEqual({ samples: 3 });
	});
});
