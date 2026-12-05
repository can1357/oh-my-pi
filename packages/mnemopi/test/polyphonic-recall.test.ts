import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import type { BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam";
import { recall, recallEnhanced } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { PolyphonicRecallEngine, polyphonicRecall } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";
import { currentLoopPhase } from "@oh-my-pi/pi-utils";
import { beamState, environment } from "./helpers/Umnemopi1";

const VOICE_GATES = {
	MNEMOPI_VOICE_VECTOR: undefined,
	MNEMOPI_VOICE_GRAPH: undefined,
	MNEMOPI_VOICE_FACT: undefined,
	MNEMOPI_VOICE_TEMPORAL: undefined,
};
const QUERY = "Alice recent";

function working(
	beam: BeamMemoryState,
	id: string,
	content: string,
	{ timestamp = new Date().toISOString(), importance = 0.7, session = beam.sessionId, scope = "global" } = {},
): void {
	beam.db.run(
		"INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, scope, created_at) VALUES (?, ?, 'test', ?, ?, ?, ?, ?)",
		[id, content, timestamp, session, importance, scope, timestamp],
	);
}

function fact(beam: BeamMemoryState, subject: string, predicate: string, object: string, sources: string[]): void {
	const timestamp = new Date().toISOString();
	beam.db.run(
		`INSERT INTO consolidated_facts
		(id, subject, predicate, object, confidence, mention_count, first_seen, last_seen, sources_json, veracity)
		VALUES (?, ?, ?, ?, 0.9, 2, ?, ?, ?, 'likely_true')`,
		[`fact-${subject}`, subject, predicate, object, timestamp, timestamp, JSON.stringify(sources)],
	);
}

function vector(beam: BeamMemoryState, id: string, values: number[]): void {
	beam.db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)", [
		id,
		JSON.stringify(values),
		currentEmbeddingModel(),
	]);
}

function engine(beam: BeamMemoryState): PolyphonicRecallEngine {
	return new PolyphonicRecallEngine({ db: beam.db, sessionId: beam.sessionId, channelId: beam.channelId });
}

function seedFusion(beam: BeamMemoryState): PolyphonicRecallEngine {
	const recall = engine(beam);
	const timestamp = new Date(Date.now() - 10 * 86400_000).toISOString();
	working(beam, "m1", "Alice owns the durable launch checklist", { timestamp, importance: 0.8 });
	working(beam, "m2", "Alice linked the graph traversal plan", { timestamp });
	working(beam, "m3", "Recent operational note for this week", { importance: 0.6 });
	vector(beam, "m1", [0.8, 0.2]);
	vector(beam, "m2", [1, 0]);
	recall.graph.storeGist(recall.graph.extractGist("Alice planned the launch", "m2"), "m2");
	fact(beam, "Alice", "owns", "durable launch checklist", ["m1"]);
	return recall;
}

describe("PolyphonicRecallEngine", () => {
	it("fuses vector, graph, fact and temporal ranks, with gated voices omitted", () => {
		using _settings = environment(VOICE_GATES);
		using db = new Database(":memory:");
		const recall = seedFusion(beamState("test-session", db));
		const results = recall.recall(QUERY, [1, 0], 10);
		expect(results.map(row => [row.id, row.voice_scores])).toEqual([
			["m2", { vector: 1 / 61, graph: 1 / 61 }],
			["m1", { vector: 1 / 62, fact: 1 / 61 }],
			["m3", { temporal: 1 / 61 }],
		]);
		expect(results[0]?.score).toBeGreaterThan(results[1]?.score ?? 0);
		using _onlyFacts = environment({
			MNEMOPI_VOICE_VECTOR: "0",
			MNEMOPI_VOICE_GRAPH: "0",
			MNEMOPI_VOICE_TEMPORAL: "0",
		});
		expect(recall.recall(QUERY, [1, 0], 10).map(row => [row.id, row.voice_scores])).toEqual([
			["m1", { fact: 1 / 61 }],
		]);
	});

	it("labels synchronous fan-out and fusion with the recall loop phase", () => {
		using _settings = environment(VOICE_GATES);
		using db = new Database(":memory:");
		const beam = beamState("test-session", db);
		seedFusion(beam);
		const original = PolyphonicRecallEngine.prototype.recall;
		const phases: (string | undefined)[] = [];
		const spy = spyOn(PolyphonicRecallEngine.prototype, "recall").mockImplementation(function (
			this: PolyphonicRecallEngine,
			...args
		) {
			phases.push(currentLoopPhase());
			return original.apply(this, args);
		});
		try {
			polyphonicRecall(beam, QUERY, 10, { queryEmbedding: [1, 0] });
			expect(new Set(phases)).toEqual(new Set(["mnemopi.recall"]));
			expect(currentLoopPhase()).toBeUndefined();
		} finally {
			spy.mockRestore();
		}
	});

	it("admits a vector-only match above the configured cosine floor in both recall modes", async () => {
		using _settings = environment({
			MNEMOPI_DENSE_MIN_COSINE: undefined,
			MNEMOPI_ENHANCED_RECALL: "1",
			MNEMOPI_POLYPHONIC_RECALL: "1",
			MNEMOPI_VOICE_VECTOR: "1",
			MNEMOPI_VOICE_HYBRID: "0",
			MNEMOPI_VOICE_GRAPH: "0",
			MNEMOPI_VOICE_FACT: "0",
			MNEMOPI_VOICE_TEMPORAL: "0",
		});
		using db = new Database(":memory:");
		const beam = beamState("test-session", db);
		working(beam, "target", "Rotate the database credentials after the outage.");
		working(beam, "distractor", "The cafe opens on Sundays.");
		vector(beam, "target", [0.6, 0.8]);
		vector(beam, "distractor", [0.5, Math.sqrt(0.75)]);

		const query = "장애 후 비밀번호를 변경했나요";
		const options = { queryEmbedding: [1, 0], updateRecallCounts: false };
		const recallIds = async (run: typeof recall) => (await run(beam, query, 5, options)).map(hit => hit.id);

		for (const run of [recall, recallEnhanced]) expect(await recallIds(run)).toEqual([]);
		{
			using _invalid = environment({ MNEMOPI_DENSE_MIN_COSINE: "0" });
			for (const run of [recall, recallEnhanced]) expect(await recallIds(run)).toEqual([]);
		}
		using _calibrated = environment({ MNEMOPI_DENSE_MIN_COSINE: "0.55" });
		for (const run of [recall, recallEnhanced]) expect(await recallIds(run)).toEqual(["target"]);
	});

	it("does not match a stopword fact subject merely because the query includes it", () => {
		using db = new Database(":memory:");
		const beam = beamState("test-session", db);
		const recall = seedFusion(beam);
		working(beam, "junk", "That is approximately one CSS pixel at the default zoom level");
		fact(beam, "That", "related_to", "approximately one CSS pixel", ["junk"]);
		expect(recall.factVoice("the checklist that Alice owns").map(hit => hit.memoryId)).toEqual(["m1"]);
	});

	it.each(["vector", "temporal", "fact"] as const)(
		"filters %s voice hydration to same-session and global memories",
		voice => {
			using _settings = environment({
				MNEMOPI_VOICE_GRAPH: "0",
				MNEMOPI_VOICE_VECTOR: voice === "vector" ? undefined : "0",
				MNEMOPI_VOICE_FACT: voice === "fact" ? undefined : "0",
				MNEMOPI_VOICE_TEMPORAL: voice === "temporal" ? undefined : "0",
			});
			using db = new Database(":memory:");
			const beam = beamState("test-session", db);
			engine(beam);
			for (const scope of ["session", "global"]) {
				working(beam, scope, `Alice ${scope} vector marker`, { session: "other", scope });
				vector(beam, scope, [1, 0]);
			}
			fact(beam, "Alice", "owns", "visibility fixture", ["session", "global"]);
			const hits = polyphonicRecall(beam, QUERY, 5, { queryEmbedding: [1, 0] });
			expect(hits.map(row => row.id)).toEqual(["global"]);
		},
	);
});
