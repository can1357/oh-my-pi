import { expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { denseMinCosine } from "@oh-my-pi/pi-mnemopi/config";
import { PolyphonicRecallEngine } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";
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
	using beam = closing(beamWithVectors());
	const engine = new PolyphonicRecallEngine({ db: beam.db });
	expect(engine.vectorVoice([1, 0]).map((hit) => hit.memoryId)).toEqual([]);
});

it("MNEMOPI_DENSE_MIN_COSINE lets low-cosine embedders keep vector-voice recall", () => {
	using _settings = env({ MNEMOPI_DENSE_MIN_COSINE: "0.55" });
	using beam = closing(beamWithVectors());
	const engine = new PolyphonicRecallEngine({ db: beam.db });
	expect(engine.vectorVoice([1, 0]).map((hit) => hit.memoryId)).toEqual([
		"em-target",
	]);
});

it("non-positive floors fall back to the 0.65 default instead of admitting every row", () => {
	for (const invalid of ["0", "-0.2"]) {
		using _settings = env({ MNEMOPI_DENSE_MIN_COSINE: invalid });
		expect(denseMinCosine()).toBe(0.65);
	}
});
