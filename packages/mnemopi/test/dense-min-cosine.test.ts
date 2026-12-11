import { expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { denseMinCosine } from "@oh-my-pi/pi-mnemopi/config";
import { PolyphonicRecallEngine } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";
import { recall, recallEnhanced } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { closing, env } from "./helpers/Umnemopi2";

function beamWithVectors() {
	const beam = new BeamMemory({ sessionId: "dense-floor", dbPath: ":memory:" });
	for (const [id, x, y] of [
		["em-target", 0.6, 0.8],
		["em-distractor", -0.8, 0.6],
	] as const) {
		beam.db.run(
			"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance) VALUES (?, ?, 'test', datetime('now'), ?, 0.5)",
			[id, `memory ${id}`, beam.sessionId],
		);
		beam.db.run(
			"INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)",
			[id, JSON.stringify([x, y]), currentEmbeddingModel()],
		);
	}
	return beam;
}

it("vector-voice drops a 0.6-cosine hit at the default dense floor", () => {
	using _settings = env({ MNEMOPI_DENSE_MIN_COSINE: undefined, MNEMOPI_VOICE_VECTOR: undefined });
	using beam = closing(beamWithVectors());
	const engine = new PolyphonicRecallEngine({ db: beam.db });
	expect(engine.vectorVoice([1, 0]).map((hit) => hit.memoryId)).toEqual([]);
});

it("MNEMOPI_DENSE_MIN_COSINE lets low-cosine embedders keep vector-voice recall", () => {
	using _settings = env({ MNEMOPI_DENSE_MIN_COSINE: "0.55", MNEMOPI_VOICE_VECTOR: undefined });
	using beam = closing(beamWithVectors());
	const engine = new PolyphonicRecallEngine({ db: beam.db });
	expect(engine.vectorVoice([1, 0]).map((hit) => hit.memoryId)).toEqual([
		"em-target",
	]);
});

it("standard recall drops a 0.6-cosine hit at the default floor and keeps it at 0.55", async () => {
	using _defaults = env({ MNEMOPI_DENSE_MIN_COSINE: undefined, MNEMOPI_VOICE_VECTOR: undefined });
	{
		using beam = closing(beamWithVectors());
		const results = await recall(beam, "zzq unmatched", 5, { queryEmbedding: [1, 0], updateRecallCounts: false });
		expect(results.map((result) => result.id)).toEqual([]);
	}
	{
		using _low = env({ MNEMOPI_DENSE_MIN_COSINE: "0.55" });
		using beam = closing(beamWithVectors());
		const results = await recall(beam, "zzq unmatched", 5, { queryEmbedding: [1, 0], updateRecallCounts: false });
		expect(results.map((result) => result.id)).toEqual(["em-target"]);
	}
});

it("non-positive floors fall back to the 0.65 default instead of admitting every row", () => {
	for (const invalid of ["0", "-0.2"]) {
		using _settings = env({ MNEMOPI_DENSE_MIN_COSINE: invalid });
		expect(denseMinCosine()).toBe(0.65);
	}
});

it("enhanced recall cache keys by the effective dense floor", async () => {
	using _low = env({
		MNEMOPI_DENSE_MIN_COSINE: "0.55",
		MNEMOPI_VOICE_VECTOR: undefined,
		MNEMOPI_ENHANCED_RECALL: "1",
	});
	using beam = closing(beamWithVectors());
	const options = { queryEmbedding: [1, 0], updateRecallCounts: false } as const;
	const kept = await recallEnhanced(beam, "zzq unmatched", 5, options);
	expect(kept.map((result) => result.id)).toEqual(["em-target"]);
	// The cached ranking under the 0.55 floor must not serve the 0.65 default.
	using _default = env({ MNEMOPI_DENSE_MIN_COSINE: undefined });
	const dropped = await recallEnhanced(beam, "zzq unmatched", 5, options);
	expect(dropped.map((result) => result.id)).toEqual([]);
});
