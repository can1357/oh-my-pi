import { environment, owned } from "./helpers/Umnemopi1";
import { afterEach, describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import "./setup";
import { configureRecallFeatures } from "@oh-my-pi/pi-mnemopi/config";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import type { EpisodicGraph, RelatedMemory } from "@oh-my-pi/pi-mnemopi/core/episodic-graph";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { transaction } from "../src/db";

const previousProactive = process.env.MNEMOPI_PROACTIVE_LINKING;

afterEach(() => {
	if (previousProactive === undefined) delete process.env.MNEMOPI_PROACTIVE_LINKING;
	else process.env.MNEMOPI_PROACTIVE_LINKING = previousProactive;
	configureRecallFeatures({ proactiveLinking: false });
});

function linkedIds(edges: readonly RelatedMemory[]): Set<string> {
	return new Set(edges.map(edge => edge.memoryId));
}

function graphOf(beam: BeamMemory): EpisodicGraph {
	return beam.episodicGraph as EpisodicGraph;
}

function beamForLinks(proactiveLinking?: boolean) {
	return owned(new BeamMemory({ sessionId: "proactive", dbPath: ":memory:", proactiveLinking }));
}

const SIMILAR_CONTENT = "Alice configured the deployment pipeline for continuous integration";

function similarPair(memory: BeamMemory | Mnemopi): [string, string] {
	return [
		memory.remember("Alice set up the CI/CD pipeline for backend deployment", { importance: 0.8 }),
		memory.remember(SIMILAR_CONTENT, { importance: 0.8 }),
	];
}

function expectSimilarLinks(memory: BeamMemory | Mnemopi, expected: boolean): void {
	const [first, second] = similarPair(memory);
	const beam = memory instanceof Mnemopi ? memory.beam : memory;
	const edges = graphOf(beam).findRelatedMemories(second, 1);
	if (expected) expect(edges).toContainEqual(expect.objectContaining({ memoryId: first, edgeType: "related_to" }));
	else expect(linkedIds(edges).has(first)).toBe(false);
	expect(linkedIds(edges).has(second)).toBe(false);
}

describe("proactive memory linking", () => {
	it.each([
		["environment enables by itself", "1", false, undefined, true],
		["host default applies when environment is unset", undefined, true, undefined, true],
		["environment disables an enabled instance", "0", false, true, false],
		["environment enables a disabled instance", "1", false, false, true],
	] as const)("%s", (_label, env, host, instance, expected) => {
		using _settings = environment({ MNEMOPI_PROACTIVE_LINKING: env });
		configureRecallFeatures({ proactiveLinking: host });
		using beam = beamForLinks(instance);
		expectSimilarLinks(beam, expected);
	});

	it.each(["BeamMemory", "Mnemopi"] as const)("scopes host overrides to each %s instance", kind => {
		using _settings = environment({ MNEMOPI_PROACTIVE_LINKING: undefined });
		const make = (proactiveLinking: boolean) =>
			kind === "BeamMemory"
				? beamForLinks(proactiveLinking)
				: owned(
						new Mnemopi({
							sessionId: "proactive",
							dbPath: ":memory:",
							proactiveLinking,
							embeddings: false,
							llm: false,
						}),
					);
		using enabled = make(true);
		configureRecallFeatures({ proactiveLinking: false });
		using disabled = make(false);
		expectSimilarLinks(enabled, true);
		expectSimilarLinks(disabled, false);
	});

	it("does not snapshot a construction-time environment override into instance defaults", () => {
		using _settings = environment({ MNEMOPI_PROACTIVE_LINKING: "1" });
		using beam = beamForLinks(false);
		delete process.env.MNEMOPI_PROACTIVE_LINKING;
		expectSimilarLinks(beam, false);
	});

	it("links to live rows only, including when an id is shared across tiers", () => {
		using _settings = environment({ MNEMOPI_PROACTIVE_LINKING: "1" });
		using beam = beamForLinks();
		const expired = "2000-01-01T00:00:00.000Z";
		const unrelated = "Grocery list includes bananas apples oranges and milk";
		const similar = (verb: string) => `Alice ${verb} the CI/CD pipeline for backend deployment`;
		const liveWorking = beam.remember(similar("maintained"));
		const retiredWorking = beam.remember(similar("validated"));
		const retiredEpisodic = beam.consolidateToEpisodic(similar("built"), [], "test");
		expect(beam.invalidate(retiredWorking)).toBe(true);
		expect(beam.invalidate(retiredEpisodic)).toBe(true);
		beam.importFromDict({
			working_memory: [
				{ id: "live-working", content: similar("set up") },
				{ id: "live-episode", content: unrelated, valid_until: expired },
				{ id: "expired-working", content: similar("tested"), valid_until: expired },
				{ id: "superseded-episode", content: unrelated },
				{ id: "retired-both", content: similar("checked"), valid_until: expired },
				{ id: "superseded-working", content: similar("revised"), superseded_by: "replacement" },
			],
			episodic_memory: [
				{ id: "live-working", content: unrelated, valid_until: expired },
				{ id: "live-episode", content: similar("reviewed") },
				{ id: "expired-working", content: unrelated },
				{
					id: "superseded-episode",
					content: similar("verified"),
					superseded_by: "replacement",
					valid_until: "2999-01-01T00:00:00.000Z",
				},
				{ id: "retired-both", content: similar("checked"), superseded_by: "replacement" },
			],
		});
		const next = beam.remember(similar("configured"), { importance: 0.8 });
		const targets = new Set(
			graphOf(beam)
				.findRelatedMemories(next, 1)
				.filter(edge => edge.edgeType === "related_to")
				.map(edge => edge.memoryId),
		);
		expect(targets).toEqual(new Set([liveWorking, "live-working", "live-episode"]));
	});

	it("does not create recall-similarity edges for unrelated content", () => {
		process.env.MNEMOPI_PROACTIVE_LINKING = "1";
		using beam = beamForLinks();

		beam.remember("Quantum entanglement in particle physics experiments", { importance: 0.8 });
		const second = beam.remember("The cat sat on the mat and purred contentedly", {
			importance: 0.8,
		});

		const relatedTo = graphOf(beam)
			.findRelatedMemories(second, 1)
			.filter(edge => edge.edgeType === "related_to");
		expect(relatedTo).toHaveLength(0);
	});

	it("creates references edges for shared extracted entities", () => {
		process.env.MNEMOPI_PROACTIVE_LINKING = "1";
		using beam = beamForLinks();

		const first = beam.remember("Jane is a talented architect. Jane uses AutoCAD daily.", {
			importance: 0.8,
			extractEntities: true,
		});
		const second = beam.remember("Jane is designing the office building. Jane reviews blueprints.", {
			importance: 0.8,
			extractEntities: true,
		});

		const count = (
			beam.db
				.query(
					"SELECT COUNT(*) AS count FROM graph_edges WHERE source = ? AND target = ? AND edge_type = 'references'",
				)
				.get(second, first) as { count: number }
		).count;
		expect(count).toBeGreaterThanOrEqual(1);
	});

	it("is disabled by default and can be toggled per remember call", () => {
		delete process.env.MNEMOPI_PROACTIVE_LINKING;
		using beam = beamForLinks();

		const first = beam.remember("Database indexing improves query performance significantly", {
			importance: 0.8,
		});
		process.env.MNEMOPI_PROACTIVE_LINKING = "1";
		const second = beam.remember("Database indexing optimizes query performance and efficiency", {
			importance: 0.8,
		});
		delete process.env.MNEMOPI_PROACTIVE_LINKING;
		const third = beam.remember("The weather today was sunny and warm", { importance: 0.8 });

		expect(linkedIds(graphOf(beam).findRelatedMemories(second, 1)).has(first)).toBe(true);
		expect(linkedIds(graphOf(beam).findRelatedMemories(third, 1)).has(first)).toBe(false);
	});

	it("does not duplicate related edges when remembering the same content again", () => {
		using _settings = environment({ MNEMOPI_PROACTIVE_LINKING: "1" });
		using beam = beamForLinks();
		const [first, second] = similarPair(beam);
		using related = beam.db.prepare(
			"SELECT 1 FROM graph_edges WHERE source = ? AND target = ? AND edge_type = 'related_to'",
		);
		expect(related.all(second, first)).toHaveLength(1);
		expect(beam.remember(SIMILAR_CONTENT)).toBe(second);
		expect(related.all(second, first)).toHaveLength(1);
	});

	it("bounds graph growth when overlapping episodes consolidate with proactive linking off", () => {
		process.env.MNEMOPI_PROACTIVE_LINKING = "0";
		using beam = beamForLinks(false);
		const cap = 32;
		const episodeCount = 64;
		const ids: string[] = [];
		for (let i = 0; i < episodeCount; i++) {
			ids.push(beam.consolidateToEpisodic(`Alice uses Python. Deployment pipeline review ${i}`, [], "test"));
		}

		const counts = beam.db
			.query<{ source: string; edge_type: string; count: number }, []>(
				`SELECT edge.source, edge.edge_type, COUNT(*) AS count
				 FROM graph_edges AS edge JOIN episodic_memory AS target ON target.id = edge.target
				 GROUP BY edge.source, edge.edge_type`,
			)
			.all();
		const fanOut = new Map(counts.map(row => [`${row.source}:${row.edge_type}`, row.count]));
		for (const [i, id] of ids.entries()) {
			for (const type of ["ctx", "references", "related_to"]) {
				expect(fanOut.get(`${id}:${type}`) ?? 0).toBe(Math.min(i, cap));
			}
		}
		expect(graphOf(beam).getStats().gists).toBe(episodeCount);
	});

	it("caps proactive links and rolls back an incomplete graph without losing the memory", () => {
		process.env.MNEMOPI_PROACTIVE_LINKING = "1";
		const dir = TempDir.createSync("@mnemopi-proactive-commit-");
		const beam = new BeamMemory({ sessionId: "proactive-commit", dbPath: dir.join("bank.db") });
		try {
			const seeded = 60;
			const insert = beam.db.prepare(
				"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance) VALUES (?, ?, 'seed', ?, 'seed', 0.5)",
			);
			for (let i = 0; i < seeded; i++) {
				insert.run(`seed-${i}`, `Deployment pipeline database indexing review ${i}`, new Date().toISOString());
			}
			insert.finalize();

			const id = beam.remember("Deployment pipeline database indexing review notes", { importance: 0.8 });

			const linked = beam.db
				.query("SELECT COUNT(*) AS count FROM graph_edges WHERE source = ? AND edge_type = 'related_to'")
				.get(id) as { count: number };
			expect(linked.count).toBe(32);
			beam.db.exec(`
				CREATE TEMP TRIGGER reject_related_edge BEFORE INSERT ON graph_edges WHEN NEW.edge_type = 'related_to'
				BEGIN SELECT RAISE(ABORT, 'link write failed'); END
			`);
			const content = "Deployment pipeline database indexing review decisions";
			const failedLink = beam.remember(content);
			expect(beam.get(failedLink)).toMatchObject({ content });
			expect(graphOf(beam).findRelatedMemories(failedLink, 1)).toEqual([]);
		} finally {
			beam.close();
			dir.removeSync();
		}
	});

	it("preserves proactive links in a caller transaction and later write rollback", () => {
		process.env.MNEMOPI_PROACTIVE_LINKING = "1";
		using beam = beamForLinks();

		const first = beam.remember("Alice set up the deployment pipeline");
		const second = beam.db.transaction(() => beam.remember("Alice set up the deployment pipeline for testing"))();

		const links = beam.db
			.query<{ count: number }, [string, string]>(
				"SELECT COUNT(*) AS count FROM graph_edges WHERE source = ? AND target = ?",
			)
			.get(second, first);
		expect(links?.count).toBeGreaterThan(0);

		expect(() =>
			transaction(beam.db, () => {
				beam.db.run("INSERT INTO gists (id, text) VALUES ('rolled-back', 'temporary')");
				throw new Error("rollback");
			}),
		).toThrow("rollback");
		expect(beam.db.query("SELECT id FROM gists WHERE id = 'rolled-back'").get()).toBeNull();
	});

	it("leaves graph writes inside a manually begun transaction for the caller to roll back", () => {
		process.env.MNEMOPI_PROACTIVE_LINKING = "1";
		using beam = beamForLinks();

		const first = beam.remember("Alice set up the deployment pipeline");
		beam.db.exec("BEGIN IMMEDIATE");
		let second: string;
		try {
			second = beam.remember("Alice set up the deployment pipeline for testing");
			const linked = beam.db
				.query<{ count: number }, [string, string]>(
					"SELECT COUNT(*) AS count FROM graph_edges WHERE source = ? AND target = ?",
				)
				.get(second, first);
			expect(linked?.count).toBeGreaterThan(0);
		} finally {
			beam.db.exec("ROLLBACK");
		}
		expect(beam.db.query("SELECT id FROM working_memory WHERE id = ?").get(second)).toBeNull();
		expect(beam.db.query("SELECT source FROM graph_edges WHERE source = ?").get(second)).toBeNull();
	});
});
