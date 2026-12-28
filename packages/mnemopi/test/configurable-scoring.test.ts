import { expect, it } from "bun:test";
import { normalizedRecallWeights } from "@oh-my-pi/pi-mnemopi/config";
import { BeamMemory, type BeamMemoryOptions } from "@oh-my-pi/pi-mnemopi/core/beam";

import { owned as closing, environment as env } from "./helpers/Umnemopi1";

function weights(vector?: string, fts?: string, importance?: string): Disposable {
	return env({ MNEMOPI_VEC_WEIGHT: vector, MNEMOPI_FTS_WEIGHT: fts, MNEMOPI_IMPORTANCE_WEIGHT: importance });
}

function beam(config?: BeamMemoryOptions["config"]) {
	return closing(new BeamMemory({ dbPath: ":memory:", sessionId: "scoring", config }));
}

it("normalizes scoring weights and clamps invalid input", () => {
	using _settings = weights();
	expect(normalizedRecallWeights()).toEqual([0.5, 0.3, 0.2]);
	expect(normalizedRecallWeights(1, 1, 1)).toEqual([1 / 3, 1 / 3, 1 / 3]);
	expect(normalizedRecallWeights(0, 0, 0)).toEqual([0.5, 0.3, 0.2]);
	expect(normalizedRecallWeights(-0.5, 1, 0.5)).toEqual([0, 2 / 3, 1 / 3]);
});

it("per-call recall weights override Beam config, which overrides environment defaults", async () => {
	using _settings = weights("0.1", "0.1", "0.8");
	const lexical = { vecWeight: 0, ftsWeight: 1, importanceWeight: 0 };
	const importance = { vecWeight: 0, ftsWeight: 0.1, importanceWeight: 0.9 };
	using defaults = beam();
	using configured = beam(lexical);
	for (const instance of [defaults, configured]) {
		instance.remember("exact text match phrase", { importance: 0.1, source: "test" });
		instance.remember("exact text distraction", { importance: 0.9, source: "test" });
	}
	const order = async (instance: BeamMemory, options = {}) =>
		(await instance.recall("exact text match phrase", 2, options)).map(row => row.content);
	expect(await order(defaults)).toEqual(["exact text distraction", "exact text match phrase"]);
	expect(await order(configured)).toEqual(["exact text match phrase", "exact text distraction"]);
	expect(await order(configured, importance)).toEqual(await order(defaults));
});

it("ranks by configured veracity and clamps negatives to the false row's zero score", async () => {
	using _settings = env({ MNEMOPI_TOOL_WEIGHT: undefined, MNEMOPI_UNKNOWN_WEIGHT: undefined });
	using memory = beam();
	for (const veracity of ["tool", "unknown", "false"]) {
		memory.remember(`quorum ledger rotation ${veracity}`, { importance: 0.5, source: "test", veracity });
	}
	const recall = () => memory.recall("quorum ledger rotation", 3);
	expect((await recall()).map(row => row.veracity)).toEqual(["unknown", "tool", "false"]);
	process.env.MNEMOPI_TOOL_WEIGHT = "1.0";
	process.env.MNEMOPI_UNKNOWN_WEIGHT = "0.5";
	expect((await recall()).map(row => row.veracity)).toEqual(["tool", "unknown", "false"]);
	process.env.MNEMOPI_TOOL_WEIGHT = "-1";
	expect((await recall()).filter(row => row.veracity !== "unknown").map(row => row.score)).toEqual([0, 0]);
});

it("ranks episodes by configured degradation tier weight", async () => {
	using _settings = env({ MNEMOPI_TIER1_WEIGHT: undefined, MNEMOPI_TIER2_WEIGHT: undefined });
	using memory = beam();
	for (const tier of [1, 2]) {
		memory.db.run(
			"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance, veracity, tier) VALUES (?, ?, 'test', datetime('now'), ?, 0.5, 'stated', ?)",
			[`ep-tier${tier}`, `harbor crane manifest ${tier}`, memory.sessionId, tier],
		);
	}
	const order = async () => (await memory.recall("harbor crane manifest", 2)).map(row => row.id);
	expect(await order()).toEqual(["ep-tier1", "ep-tier2"]);
	process.env.MNEMOPI_TIER1_WEIGHT = "0.5";
	process.env.MNEMOPI_TIER2_WEIGHT = "1.0";
	expect(await order()).toEqual(["ep-tier2", "ep-tier1"]);
});
