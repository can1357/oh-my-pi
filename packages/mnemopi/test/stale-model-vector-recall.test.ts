// Dense recall must exclude vectors retained during a model rebuild.
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";

import { type BeamMemoryState, initBeam } from "@oh-my-pi/pi-mnemopi/core/beam";
import { recall } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { PolyphonicRecallEngine } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { beamState, closing } from "./helpers/Umnemopi2";

const OLD_MODEL = "BAAI/bge-small-en-v1.5";
const NEW_MODEL = "intfloat/multilingual-e5-large";
const ACTIVE_MODEL = currentEmbeddingModel();

function insertWorking(beam: BeamMemoryState, id: string, content: string): void {
	const timestamp = new Date().toISOString();
	beam.db.run(
		`INSERT INTO working_memory
			(id, content, source, timestamp, session_id, importance, metadata_json, veracity, memory_type, scope, created_at)
			VALUES (?, ?, 'test', ?, ?, 0.7, '{}', 'unknown', 'unknown', 'global', ?)`,
		[id, content, timestamp, beam.sessionId, timestamp],
	);
}

function seedEmbedding(db: Database, memoryId: string, model: string, vector: readonly number[]): void {
	db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)", [
		memoryId,
		JSON.stringify(vector),
		model,
	]);
}

describe("stale-model vectors are excluded from dense recall", () => {
	it("linear and polyphonic recall exclude stale-model vectors", async () => {
		using db = closing(openDatabase(":memory:"));
		initBeam(db);
		const beam = beamState(db, "test-session");
		for (const [id, model] of [
			["fresh", ACTIVE_MODEL],
			["stale", "some-other-model"],
		] as const) {
			insertWorking(beam, id, `alpha checklist ${id}`);
			seedEmbedding(db, id, model, [1, 0]);
		}
		const results = await recall(beam, "alpha checklist", 5, { queryEmbedding: [1, 0], updateRecallCounts: false });
		expect(results.find(result => result.id === "fresh")?.dense_score ?? 0).toBeGreaterThan(0);
		// The stale-model row still matches FTS but contributes no dense score.
		const stale = results.find(result => result.id === "stale");
		expect(stale).toBeDefined();
		expect(stale?.dense_score ?? 0).toBe(0);
		const engine = new PolyphonicRecallEngine({ db, sessionId: beam.sessionId });
		expect(engine.vectorVoice([1, 0]).map(result => result.memoryId)).toEqual(["fresh"]);
	});

	it("recall during a failed model rebuild keeps stale vectors on disk but out of scoring", async () => {
		// Provider answers single-text embeds (query embedding succeeds) but fails
		// multi-text batches, so the corpus rebuild aborts and the old-model vectors
		// stay in memory_embeddings stamped OLD_MODEL.
		const batchFailing = async function* embed(texts: readonly string[]) {
			if (texts.length > 1) throw new Error("batch embed rejected");
			yield texts.map(() => [1, 0, 0, 0]);
		};
		using db = closing(new Database(":memory:"));
		initBeam(db);
		const ts = new Date().toISOString();
		db.prepare(
			"INSERT INTO working_memory (id, content, source, timestamp, session_id) VALUES (?, ?, 'test', ?, 'default')",
		).run("wm-1", "alpha launch checklist", ts);
		db.prepare(
			"INSERT INTO working_memory (id, content, source, timestamp, session_id) VALUES (?, ?, 'test', ?, 'default')",
		).run("wm-2", "beta migration notes", ts);
		seedEmbedding(db, "wm-1", OLD_MODEL, [1, 0, 0, 0]);
		seedEmbedding(db, "wm-2", OLD_MODEL, [0, 1, 0, 0]);

		using memory = closing(new Mnemopi({ db, embeddings: { model: NEW_MODEL, provider: batchFailing } }));
		await memory.flushExtractions();
		// The failed rebuild must not have deleted the stale vector.
		const stored = memory.conn.query("SELECT model FROM memory_embeddings WHERE memory_id = 'wm-1'").get() as {
			model: string;
		};
		expect(stored.model).toBe(OLD_MODEL);

		const results = await memory.recall("alpha launch checklist", 5);
		const hit = results.find(result => result.id === "wm-1");
		expect(hit).toBeDefined();
		expect(hit?.dense_score ?? 0).toBe(0);
	});
});
