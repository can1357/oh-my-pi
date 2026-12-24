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
		const replacement = dir.join("replacement.db");
		new ModelPerfStore(replacement, dbPath()).close();
		const holder = ({ data }: MessageEvent<{ path: string; replacement: string }>) => {
			// Runs from its source text in the worker, out of reach of this file's imports.
			const { Database: Peer } = require("bun:sqlite") as { Database: typeof Database };
			const { renameSync } = require("node:fs") as typeof fs;
			const peer = new Peer(data.path);
			peer.run("BEGIN IMMEDIATE");
			postMessage("locked");
			// Late enough for the store to be waiting by then.
			Bun.sleepSync(300);
			for (const suffix of ["", "-wal", "-shm"]) renameSync(data.path + suffix, `${data.path}.aside${suffix}`);
			renameSync(data.replacement, data.path);
			peer.run("COMMIT");
			peer.close();
		};
		const worker = new Worker(`data:text/javascript,${encodeURIComponent(`onmessage = ${holder}`)}`);
		const locked = Promise.withResolvers<void>();
		worker.addEventListener("message", () => locked.resolve());
		worker.addEventListener("error", (event: ErrorEvent) => locked.reject(new Error(event.message)));
		worker.postMessage({ path: perfPath(), replacement });
		await locked.promise;
		store.apply("w", [batch(2, "openai/late")]);
		worker.terminate();
		expect(fs.existsSync(replacement)).toBe(false);
		expect(samplesOf("openai/late")).toEqual({ samples: 1 });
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
	// An agent.db as an older version left it.
	await AgentStorage.open(dbPath());
	AgentStorage.close();
	using agentDb = new Database(dbPath());
	agentDb.run(
		"INSERT INTO model_perf (model_key, samples, output_tokens, gen_ms) VALUES ('openai/old', 40, 4000, 40000)",
	);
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
	const statsPath = dir.join("stats.db");
	using stats = new Database(statsPath);
	stats.run(
		"CREATE TABLE messages (provider TEXT, model TEXT, output_tokens INTEGER, duration INTEGER, ttft INTEGER, stop_reason TEXT, timestamp INTEGER)",
	);
	stats.run("INSERT INTO messages VALUES ('openai', 'gpt-5', 100, 1000, NULL, 'stop', ?)", [Date.now()]);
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
