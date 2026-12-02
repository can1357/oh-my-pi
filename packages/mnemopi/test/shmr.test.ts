import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam";
import * as embeddings from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { clusterBySimilarity, embed, getResonanceLog, harmonize, recallBeliefs } from "@oh-my-pi/pi-mnemopi/core/shmr";
import { closing } from "./helpers/Umnemopi2";

function noProvider(): Disposable {
	const stub = spyOn(embeddings, "embed").mockResolvedValue(null);
	return { [Symbol.dispose]: () => stub.mockRestore() };
}

function shmrDb() {
	const db = new Database(":memory:");
	initBeam(db);
	return closing(db);
}

describe("SHMR embedding integration", () => {
	it("clusters with provider vectors when an embedding provider is configured", async () => {
		// The first two texts have no word overlap; only provider vectors can cluster them.
		const texts = ["alpha beta", "gamma delta", "omega psi"];
		const spy = spyOn(embeddings, "embed").mockResolvedValue(
			[
				[1, 0],
				[1, 0],
				[0, 1],
			].map(v => new Float32Array(v)),
		);
		using _provider = { [Symbol.dispose]: () => spy.mockRestore() };
		const clusters = await clusterBySimilarity(
			texts.map(object => ({ object })),
			0.9,
		);
		expect(clusters.map(cluster => cluster.length).sort()).toEqual([1, 2]);
		expect(spy.mock.calls.map(([batch]) => batch)).toEqual([texts]);
	});

	it("keeps the provider vectors of a batch when the provider refuses one input", async () => {
		// Hashing the whole batch would split the first two, which share no words.
		const texts = ["alpha beta", "gamma delta", '<img src="x.png">'];
		const spy = spyOn(embeddings, "embed").mockResolvedValue([
			new Float32Array([1, 0]),
			new Float32Array([1, 0]),
			null,
		]);
		using _provider = { [Symbol.dispose]: () => spy.mockRestore() };
		const clusters = await clusterBySimilarity(
			texts.map(object => ({ object })),
			0.9,
		);
		expect(clusters.map(cluster => cluster.map(item => item.object).sort())).toContainEqual([
			"alpha beta",
			"gamma delta",
		]);
	});

	it("falls back to deterministic hash vectors when no provider is available", async () => {
		using _provider = noProvider();
		const text = "dark mode preference";
		const [a, b] = await Promise.all([embed(text), embed(text)]);
		expect(a).toEqual(b);
		const clusters = await clusterBySimilarity(
			[{ object: text }, { object: text }, { object: "unrelated database migration" }],
			0.9,
		);
		expect(clusters.map(cluster => cluster.length).sort()).toEqual([1, 2]);
	});

	it("reuses precomputed vectors from memory_embeddings during harmonize", async () => {
		// No provider and zero word overlap between contents: only the precomputed
		// vectors stored in memory_embeddings can make these two items cluster.
		using _provider = noProvider();
		using db = shmrDb();
		for (const [id, content] of [
			["m1", "alpha beta quartz one"],
			["m2", "gamma delta umbra two"],
		]) {
			db.run("INSERT INTO episodic_memory (id, content, importance) VALUES (?, ?, 0.8)", [id, content]);
			db.run("INSERT INTO memory_embeddings (memory_id, embedding_json) VALUES (?, '[1,0,0]')", [id]);
		}
		const stats = await harmonize({ db, session_id: "s" }, 10, 1, 0.9);
		expect(stats).toMatchObject({ status: "harmonized", clusters_found: 1 });
	});
});

describe("SHMR deterministic helpers", () => {
	it("harmonizes corroborated facts without an LLM", async () => {
		using _provider = noProvider();
		using db = shmrDb();
		for (const [id, confidence, day] of [
			["f1", 0.8, "01"],
			["f2", 0.9, "02"],
		]) {
			db.run(
				"INSERT INTO facts (fact_id, session_id, subject, predicate, object, confidence, timestamp) VALUES (?, 's', 'user', 'prefers', 'dark mode', ?, ?)",
				[id, confidence, `2026-01-${day}T00:00:00`],
			);
		}
		const stats = await harmonize({ db, session_id: "s" }, 10, 1, 0.8);
		expect(stats).toMatchObject({ status: "harmonized", clusters_found: 1 });
		expect(stats.beliefs_generated).toBeGreaterThanOrEqual(1);
		const beliefs = await recallBeliefs({ db }, "dark mode", 5);
		expect(beliefs.some(belief => belief.content === "dark mode" && belief.source === "harmonic_belief")).toBe(true);
		expect(getResonanceLog({ db }, 1)[0]?.beliefs_generated).toBeGreaterThanOrEqual(1);
	});

	it("reports insufficient candidates deterministically", async () => {
		using _provider = noProvider();
		using db = shmrDb();
		const stats = await harmonize({ db }, 10, 1, 0.8);
		expect(stats).toMatchObject({ status: "insufficient_candidates", beliefs_generated: 0 });
	});
});
