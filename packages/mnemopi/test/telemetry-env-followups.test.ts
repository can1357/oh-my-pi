import { expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { owned as closing } from "./helpers/Umnemopi1";

it("serializes numeric linear recall contributions on working and fallback episodic hits", async () => {
	using beam = closing(new BeamMemory({ sessionId: "s1", dbPath: ":memory:" }));
	const working = beam.remember("The user wants zorblax for the editor", { source: "conversation" });
	beam.db.run(
		"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance) VALUES ('episode', 'zorblax fallback', 'consolidation', datetime('now'), ?, 0.5)",
		[beam.sessionId],
	);
	const hits = await beam.recall("zorblax", 10);
	const numeric = expect.any(Number);
	const voiceScores = { vec: numeric, fts: numeric, keyword: numeric, importance: numeric, recency_decay: numeric };
	expect(hits.find(hit => hit.id === working)).toMatchObject({ dense_score: numeric, voice_scores: voiceScores });
	expect(hits.find(hit => hit.id === "episode")).toMatchObject({
		tier: "episodic",
		dense_score: 0,
		voice_scores: { ...voiceScores, vec: 0 },
	});
});
