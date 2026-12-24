import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	type ModelPerfBatch,
	ModelPerfStore,
	normalizeModelPerfSample,
} from "@oh-my-pi/pi-coding-agent/session/model-perf-store";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

let dir: TempDir;
const dbPath = () => dir.join("agent.db");
const perfPath = () => dir.join("model-perf.db");
const batch = (seq: number, modelKey: string): ModelPerfBatch => ({
	seq,
	rows: [normalizeModelPerfSample(modelKey, { outputTokens: 100, durationMs: 1000 })!],
});
const perfStore = () => {
	const store = new ModelPerfStore(perfPath(), dbPath());
	return Object.assign(store, { [Symbol.dispose]: () => store.close() });
};

function samplesOf(modelKey: string): unknown {
	using db = new Database(perfPath(), { readonly: true });
	return db.query("SELECT samples FROM model_perf WHERE model_key = ?").get(modelKey);
}

/** An agent.db as an older version left it, with 40 samples of `modelKey`. */
async function writeLegacyPerf(modelKey: string): Promise<void> {
	await AgentStorage.open(dbPath());
	AgentStorage.close();
	using agentDb = new Database(dbPath());
	agentDb.run(
		"INSERT INTO model_perf (model_key, samples, output_tokens, gen_ms, ttft_samples, ttft_ms) VALUES (?, 40, 4000, 40000, 40, 8000)",
		[modelKey],
	);
}

/** A stats.db with `count` requests of openai/gpt-5, each 100 tokens in 1000 ms with a TTFT of 200 ms. */
function writeStats(count: number): string {
	const statsPath = dir.join("stats.db");
	using stats = new Database(statsPath);
	stats.run(
		"CREATE TABLE messages (provider TEXT, model TEXT, output_tokens INTEGER, duration INTEGER, ttft INTEGER, stop_reason TEXT, timestamp INTEGER)",
	);
	for (let i = 0; i < count; i++) {
		stats.run("INSERT INTO messages VALUES ('openai', 'gpt-5', 100, 1000, 200, 'stop', ?)", [Date.now()]);
	}
	return statsPath;
}

/**
 * Prepares another thread that replaces the store's file while holding its write lock. `lock()` blocks
 * until that thread has the lock, so the caller's next write waits for it and lands in the old file.
 */
async function prepareReplacement(): Promise<{ lock(): void; [Symbol.dispose](): void }> {
	const replacement = dir.join("replacement.db");
	new ModelPerfStore(replacement, dbPath()).close();
	const holder = ({ data }: MessageEvent<{ path: string; replacement: string; state: Int32Array }>) => {
		// Runs from its source text in the worker, out of reach of this file's imports.
		const { Database: Peer } = require("bun:sqlite") as { Database: typeof Database };
		const { renameSync } = require("node:fs") as typeof fs;
		const peer = new Peer(data.path);
		postMessage("ready");
		Atomics.wait(data.state, 0, 0);
		peer.run("BEGIN IMMEDIATE");
		Atomics.store(data.state, 0, 2);
		Atomics.notify(data.state, 0);
		// Late enough for the store to be waiting by then.
		Bun.sleepSync(300);
		for (const suffix of ["", "-wal", "-shm"]) renameSync(data.path + suffix, `${data.path}.aside${suffix}`);
		renameSync(data.replacement, data.path);
		peer.run("COMMIT");
		peer.close();
	};
	const state = new Int32Array(new SharedArrayBuffer(4));
	const worker = new Worker(`data:text/javascript,${encodeURIComponent(`onmessage = ${holder}`)}`);
	const ready = Promise.withResolvers<void>();
	worker.addEventListener("message", () => ready.resolve());
	worker.addEventListener("error", (event: ErrorEvent) => ready.reject(new Error(event.message)));
	worker.postMessage({ path: perfPath(), replacement, state });
	await ready.promise;
	return {
		lock() {
			Atomics.store(state, 0, 1);
			Atomics.notify(state, 0);
			if (Atomics.wait(state, 0, 1, 4000) === "timed-out") throw new Error("the other thread got no lock");
		},
		[Symbol.dispose]: () => worker.terminate(),
	};
}

beforeEach(async () => {
	dir = await TempDir.create("omp-model-perf-store-");
});
afterEach(async () => {
	AgentStorage.close();
	await dir.remove();
});

it.skipIf(process.platform === "win32")("stores a batch in the file another process put in place", () => {
	using store = perfStore();
	store.apply("w", [batch(1, "openai/gpt-5")]);
	for (const suffix of ["-wal", "-shm", ""]) fs.rmSync(perfPath() + suffix);
	perfStore()[Symbol.dispose]();
	store.apply("w", [batch(2, "openai/gpt-5")]);
	expect(samplesOf("openai/gpt-5")).toEqual({ samples: 1 });
});

it.skipIf(process.platform === "win32")(
	"stores a batch in the file that replaces the store during a lock wait",
	async () => {
		using store = perfStore();
		store.apply("w", [batch(1, "openai/gpt-5")]);
		using replacement = await prepareReplacement();
		replacement.lock();
		store.apply("w", [batch(2, "openai/late")]);
		expect(fs.existsSync(dir.join("replacement.db"))).toBe(false);
		expect(samplesOf("openai/late")).toEqual({ samples: 1 });
	},
);

it.skipIf(process.platform === "win32")(
	"counts live samples once when the store is replaced during the stats import",
	async () => {
		await writeLegacyPerf("openai/gpt-5");
		const statsPath = writeStats(10);
		using store = perfStore();
		using replacement = await prepareReplacement();
		// Returns with stats.db summed up; the sums are written once this test awaits.
		const imported = store.backfill(statsPath);
		replacement.lock();
		expect(await imported).toBe(10);
		expect(fs.existsSync(dir.join("replacement.db"))).toBe(false);
		using db = new Database(perfPath(), { readonly: true });
		expect(db.query("SELECT * FROM model_perf").all()).toEqual([
			{
				model_key: "openai/gpt-5",
				samples: 50,
				output_tokens: 5000,
				gen_ms: 50_000,
				ttft_samples: 50,
				ttft_ms: 10_000,
			},
		]);
	},
);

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
	worker.postMessage({ type: "open", dbPath: dir.path(), agentDbPath: dbPath() });
	worker.postMessage({ type: "apply", writer: "w", batches: [batch(1, "openai/gpt-5")] });
	worker.postMessage({ type: "close" });
	await closed.promise;
	worker.terminate();
	expect(replies).toEqual(["failed", "closed"]);
});

it("starts an interrupted move over, losing and doubling nothing", async () => {
	await writeLegacyPerf("openai/old");
	using store = perfStore();
	using db = new Database(perfPath());
	db.run("CREATE TRIGGER fail BEFORE INSERT ON writers BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
	expect(() => store.apply("w", [batch(1, "openai/old")])).toThrow("interrupted");
	expect(samplesOf("openai/old")).toBeNull();
	db.run("DROP TRIGGER fail");
	store.apply("w", [batch(1, "openai/old")]);
	expect(samplesOf("openai/old")).toEqual({ samples: 41 });
});

it("imports the stats history once", async () => {
	const statsPath = writeStats(1);
	using store = perfStore();
	expect(await store.backfill(statsPath)).toBe(1);
	expect(await store.backfill(statsPath)).toBe(0);
	expect(samplesOf("openai/gpt-5")).toEqual({ samples: 1 });
});

it("counts a batch sent twice once", () => {
	using store = perfStore();
	store.apply("w", [batch(1, "openai/gpt-5")]);
	store.apply("w", [batch(1, "openai/gpt-5"), batch(2, "openai/gpt-5")]);
	store.apply("other", [batch(1, "openai/gpt-5")]);
	expect(samplesOf("openai/gpt-5")).toEqual({ samples: 3 });
});
