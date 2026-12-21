// Dense recall must exclude vectors retained during a model rebuild.
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";

import { type BeamMemoryState, initBeam } from "@oh-my-pi/pi-mnemopi/core/beam";
import { recall } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { currentEmbeddingModel, denseMinCosineForModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { PolyphonicRecallEngine } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { environment } from "./helpers/Umnemopi1";
import { beamState, closing } from "./helpers/Umnemopi2";
import { withMnemopiRuntimeOptions } from "../src/core/runtime-options";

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

// Issue #21805: relevant Harrier/Qwen3 pairs score ~0.56-0.61 cosine, below the old
// fixed 0.65 floor, so vector-only recall returned nothing. The floor is now
// per-model with an embeddings.denseMinCosine override.
const HARRIER = "microsoft/harrier-oss-v1-0.6b";
const RELEVANT = [0.6, 0.8]; // cos 0.60 against query [1, 0]
const DISTRACTOR = [0.45, 0.893029]; // cos 0.45

function seedBand(db: Database, beam: BeamMemoryState, model: string): void {
	insertWorking(beam, "relevant", "zebra quorum"); // no lexical overlap with the query below
	insertWorking(beam, "distractor", "harbor lantern");
	seedEmbedding(db, "relevant", model, RELEVANT);
	seedEmbedding(db, "distractor", model, DISTRACTOR);
}

async function bandRecall(model: string, denseMinCosine?: number) {
	using _isolated = environment({ MNEMOPI_DENSE_MIN_COSINE: undefined, MNEMOPI_VOICE_VECTOR: undefined });
	using db = closing(openDatabase(":memory:"));
	initBeam(db);
	const beam = beamState(db, "test-session");
	seedBand(db, beam, model);
	return await withMnemopiRuntimeOptions({ embeddings: { model, denseMinCosine } }, async () => {
		const results = await recall(beam, "xylophone", 5, { queryEmbedding: [1, 0], updateRecallCounts: false });
		const engine = new PolyphonicRecallEngine({ db, sessionId: beam.sessionId });
		return {
			linear: results.map(result => result.id),
			voice: engine.vectorVoice([1, 0]).map(result => result.memoryId),
		};
	});
}

describe("per-model dense cosine floor (#21805)", () => {
	it("calibrates the floor by model family", () => {
		expect(denseMinCosineForModel(HARRIER)).toBe(0.5);
		expect(denseMinCosineForModel("Qwen/Qwen3-Embedding-0.6B")).toBe(0.5);
		expect(denseMinCosineForModel(OLD_MODEL)).toBe(0.65);
		expect(denseMinCosineForModel(NEW_MODEL)).toBe(0.65);
		expect(denseMinCosineForModel("some-unknown-model")).toBe(0.65);
	});

	it("Harrier model: a 0.60-cosine vector-only hit is returned by both paths", async () => {
		const { linear, voice } = await bandRecall(HARRIER);
		expect(linear).toContain("relevant");
		expect(voice).toContain("relevant");
		expect(linear).not.toContain("distractor"); // cos 0.45 stays below the 0.50 Harrier floor
	});

	it("bge model: the same 0.60 hit stays below the 0.65 floor", async () => {
		const { linear, voice } = await bandRecall(OLD_MODEL);
		expect(linear).not.toContain("relevant");
		expect(voice).not.toContain("relevant");
	});

	it("bge model: a NaN or 0 override is ignored, so the same 0.60 hit stays below the 0.65 floor", async () => {
		for (const override of [Number.NaN, 0]) {
			const { linear, voice } = await bandRecall(OLD_MODEL, override);
			expect(linear).not.toContain("relevant");
			expect(voice).not.toContain("relevant");
		}
	});

	it("constructor plumbing: embeddings.denseMinCosine reaches recall through Mnemopi options", async () => {
		using db = closing(new Database(":memory:"));
		initBeam(db);
		const beam = beamState(db, "test-session");
		seedBand(db, beam, OLD_MODEL);
		const provider = async function* embed(texts: readonly string[]) {
			yield texts.map(() => [1, 0]);
		};
		using memory = closing(new Mnemopi({ db, embeddings: { model: OLD_MODEL, provider, denseMinCosine: 0.4 } }));
		const results = await memory.recall("xylophone", 5);
		expect(results.map(result => result.id)).toContain("relevant");
	});

	it("the embeddings.denseMinCosine override beats the family default", async () => {
		const raised = await bandRecall(HARRIER, 0.7);
		expect(raised.linear).not.toContain("relevant");
		expect(raised.voice).not.toContain("relevant");
		const lowered = await bandRecall(OLD_MODEL, 0.4);
		expect(lowered.linear).toContain("relevant");
		expect(lowered.voice).toContain("relevant");
	});
});
