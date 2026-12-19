import { BeamMemory } from "../src/core/beam";
import { recall } from "../src/core/beam/recall";

const beam = new BeamMemory({ dbPath: ":memory:", sessionId: "coverage" });
const query = "alpha beta gamma delta";
const options = {
	queryEmbedding: null,
	queryTime: "2026-05-30T12:00:00.000Z",
	useSynonyms: false,
	updateRecallCounts: false,
	vecWeight: 0.5,
	ftsWeight: 0.3,
	importanceWeight: 0.2,
};

try {
	const insert = beam.db.query(
		"INSERT INTO working_memory (id, content, timestamp, importance, veracity) VALUES (?, ?, ?, ?, 'true')",
	);
	const topics = ["alpha beta", "beta gamma", "gamma delta", "delta alpha"];
	const detail = "The nightly build completed all checks and recorded the revision. ".repeat(7);
	for (let i = 0; i < 120; i++) {
		const content = `${topics[i % topics.length]} run ${i}. ${detail}`;
		insert.run(String(i), content, options.queryTime, 1 - i / 240);
	}

	for (const topK of [1, 10, 40, 120]) {
		for (let i = 0; i < 5; i++) await recall(beam, query, topK, options);
		const samples: number[] = [];
		let digest = "";
		for (let i = 0; i < 31; i++) {
			const start = Bun.nanoseconds();
			const hits = await recall(beam, query, topK, options);
			samples.push((Bun.nanoseconds() - start) / 1e6);
			if (hits.length !== topK) throw new Error(`Expected ${topK} hits, got ${hits.length}`);
			const hash = Bun.hash(JSON.stringify(hits.map(hit => [hit.id, hit.score]))).toString(16);
			if (i > 0 && digest !== hash) throw new Error("Unstable recall ranking");
			digest = hash;
		}
		samples.sort((a, b) => a - b);
		console.log({ topK, medianMs: samples[Math.floor(samples.length / 2)], digest });
	}
} finally {
	beam.close();
}
