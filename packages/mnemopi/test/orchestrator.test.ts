import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { type BeamMemoryState, initBeam, type RecallResult } from "@oh-my-pi/pi-mnemopi/core/beam";
import { orchestrateRecall } from "@oh-my-pi/pi-mnemopi/core/orchestrator";
import { PolyphonicRecallEngine } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { beamState, owned as closing, environment as env } from "./helpers/Umnemopi1";

interface FakeBeam extends BeamMemoryState {
	linearCalls: number;
	enhancedCalls: number;
	recall: (query: string, topK?: number) => Promise<RecallResult[]>;
	recallEnhanced: (query: string, topK?: number) => Promise<RecallResult[]>;
}

function fakeBeam(db: Database): FakeBeam {
	initBeam(db);
	return {
		...beamState("orchestrator-test", db),
		linearCalls: 0,
		enhancedCalls: 0,
		async recall(query: string, topK = 20): Promise<RecallResult[]> {
			this.linearCalls += 1;
			return [{ id: "linear", content: `${query}:${topK}`, score: 1 }];
		},
		async recallEnhanced(query: string, topK = 20): Promise<RecallResult[]> {
			this.enhancedCalls += 1;
			return [{ id: "enhanced", content: `${query}:${topK}`, score: 2 }];
		},
	};
}

function insertWorking(beam: BeamMemoryState, id: string, content: string): void {
	const now = new Date().toISOString();
	beam.db.run(
		`INSERT INTO working_memory
			(id, content, source, timestamp, session_id, importance, metadata_json, veracity, memory_type, created_at)
			VALUES (?, ?, 'test', ?, ?, 0.8, '{}', 'unknown', 'unknown', ?)`,
		[id, content, now, beam.sessionId, now],
	);
}

describe("orchestrateRecall", () => {
	it.each([
		{ setting: "0", options: {}, method: "linear" },
		{ setting: undefined, options: { enhanced: true }, method: "enhanced" },
		{ setting: "1", options: { forceLinear: true }, method: "linear" },
	])("honors the gate and overrides: $setting $method", async ({ setting, options, method }) => {
		using _state = env({ MNEMOPI_POLYPHONIC_RECALL: setting });
		using db = closing(openDatabase(":memory:"));
		const beam = fakeBeam(db);
		expect(await orchestrateRecall(beam, "needle", 7, options)).toEqual([
			{ id: method, content: "needle:7", score: method === "linear" ? 1 : 2 },
		]);
		expect([beam.linearCalls, beam.enhancedCalls]).toEqual(method === "linear" ? [1, 0] : [0, 1]);
	});

	it("uses polyphonic recall instead of Beam callbacks when the gate is on", async () => {
		using _state = env({ MNEMOPI_POLYPHONIC_RECALL: "1" });
		using db = closing(openDatabase(":memory:"));
		const beam = fakeBeam(db);
		beam.caches.polyphonicEngine = new PolyphonicRecallEngine({ db });
		insertWorking(beam, "m-poly", "Alice orchestrator polyphonic memory");
		db.run(
			"INSERT INTO gists (id, text, timestamp, participants_json, memory_id) VALUES ('gist_m-poly', 'Alice gist', ?, '[\"Alice\"]', 'm-poly')",
			[new Date().toISOString()],
		);
		const [result] = await orchestrateRecall(beam, "Alice", 5);
		expect([beam.linearCalls, beam.enhancedCalls]).toEqual([0, 0]);
		expect(result).toMatchObject({ id: "m-poly", voice_scores: { graph: 1 / 61 } });
	});
});
