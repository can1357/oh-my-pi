import { expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { PolyphonicRecallEngine } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";
import { owned as closing } from "./helpers/Umnemopi1";

it("ranks both embedding tiers, excludes retired rows, and attributes vector scores to recall", () => {
	using beam = closing(new BeamMemory({ sessionId: "e5a", dbPath: ":memory:" }));
	const { db } = beam;
	for (const [tier, id, x, y] of [
		["working", "wm-live", 1, 0],
		["episodic", "em-near", 1, 0],
		["episodic", "em-far", 0, 1],
		["working", "wm-retired", 1, 0],
		["episodic", "em-expired", 1, 0],
	] as const) {
		db.run(
			`INSERT INTO ${tier}_memory (id, content, source, timestamp, session_id, importance) VALUES (?, ?, 'test', datetime('now'), ?, 0.5)`,
			[id, `target ${id}`, beam.sessionId],
		);
		db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)", [
			id,
			JSON.stringify([x, y]),
			currentEmbeddingModel(),
		]);
	}
	db.run("UPDATE working_memory SET superseded_by = 'wm-live' WHERE id = 'wm-retired'");
	db.run("UPDATE episodic_memory SET valid_until = datetime('now', '-1 day') WHERE id = 'em-expired'");
	const engine = new PolyphonicRecallEngine({ db });
	expect(engine.vectorVoice(null)).toEqual([]);
	const hits = engine.vectorVoice([1, 0]);
	expect(hits.map(hit => hit.memoryId)).toEqual(expect.arrayContaining(["wm-live", "em-near"]));
	expect(hits.some(hit => hit.memoryId === "wm-retired" || hit.memoryId === "em-expired")).toBe(false);
	expect(hits.find(hit => hit.memoryId === "em-far")?.score ?? 0).toBeLessThan(
		hits.find(hit => hit.memoryId === "em-near")?.score ?? 0,
	);
	expect(new Set(hits.map(hit => hit.metadata.embedding_tier))).toEqual(new Set(["working", "episodic"]));
	expect(hits.every(hit => hit.voice === "vector")).toBe(true);
	expect(engine.recall("target", [1, 0], 10).some(hit => hit.voice_scores.vector !== undefined)).toBe(true);
	expect(engine.getStats().vector_stats).toEqual({ embedded_rows: 5 });
});
