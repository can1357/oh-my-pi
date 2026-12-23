import { environment, owned } from "./helpers/Umnemopi1";
import { describe, expect, it } from "bun:test";
import "./setup";
import type { Database } from "bun:sqlite";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { EpisodicGraph, type GraphEdge, MAX_LINKS_PER_TYPE } from "@oh-my-pi/pi-mnemopi/core/episodic-graph";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";

const LINK_TYPES = ["related_to", "references", "ctx"] as const;

function edge(source: string, target: string, edgeType: string, weight: number): GraphEdge {
	return { source, target, edgeType, weight, timestamp: "2026-12-06T00:00:00.000Z" };
}

/** Largest number of `edgeType` links any one source holds (gist `ctx` edges are structure, not links). */
function maxLinksPerSource(db: Database, edgeType: string): number {
	const row = db
		.query(
			`SELECT MAX(n) AS n FROM (
				SELECT COUNT(*) AS n FROM graph_edges
				WHERE edge_type = ? AND target NOT LIKE 'gist\\_%' ESCAPE '\\'
				GROUP BY source
			)`,
		)
		.get(edgeType) as { n: number | null };
	return row.n ?? 0;
}

function targetsOf(db: Database, source: string, edgeType: string): string[] {
	return (
		db
			.query("SELECT target FROM graph_edges WHERE source = ? AND edge_type = ? ORDER BY target")
			.all(source, edgeType) as { target: string }[]
	).map(row => row.target);
}

describe("episodic graph link cap (#22061)", () => {
	it("links each new memory to at most the cap per type, so edges grow linearly with the bank", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		const count = 4 * MAX_LINKS_PER_TYPE;
		for (let i = 0; i < count; i++) {
			graph.ingestMemory(`Alice uses Python for the deployment pipeline review number ${i}.`, `mem_${i}`);
		}
		for (const type of LINK_TYPES) expect(maxLinksPerSource(db, type)).toBe(MAX_LINKS_PER_TYPE);
		// Every memory shares Alice and most tokens with every other: uncapped, the last one alone held count-1 per type.
		expect(targetsOf(db, `mem_${count - 1}`, "related_to")).toHaveLength(MAX_LINKS_PER_TYPE);
	});

	it("keeps the strongest links when more candidates qualify than the cap", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		graph.ingestMemory("Bob reviewed the quarterly billing ledger export with finance", "twin");
		for (let i = 0; i < 2 * MAX_LINKS_PER_TYPE; i++) {
			graph.ingestMemory(`Bob reviewed the billing ledger draft ${i}`, `noise_${i}`);
		}
		const result = graph.ingestMemory("Bob reviewed the quarterly billing ledger export with finance today", "probe");
		const related = result.edges.filter(item => item.edgeType === "related_to");
		expect(related).toHaveLength(MAX_LINKS_PER_TYPE);
		expect(related[0]?.target).toBe("twin");
		expect(related.map(item => item.weight)).toEqual(related.map(item => item.weight).sort((a, b) => b - a));
	});

	it("caps a Beam store's links and still finds a strong match older than the latest writes", () => {
		using _settings = environment({ MNEMOPI_PROACTIVE_LINKING: "1" });
		using beam = owned(new BeamMemory({ sessionId: "cap", dbPath: ":memory:" }));
		const twin = beam.remember("Carol migrated the payments ledger to the regional replica cluster");
		for (let i = 0; i < 160; i++) beam.remember(`Carol migrated the ledger batch ${i} overnight`);
		const probe = beam.remember("Carol migrated the payments ledger to the regional replica cluster again");
		expect(targetsOf(beam.db, probe, "related_to")).toContain(twin);
		for (const type of LINK_TYPES) expect(maxLinksPerSource(beam.db, type)).toBeLessThanOrEqual(MAX_LINKS_PER_TYPE);
	});

	it("bounds a related-memory walk from a hub node", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		for (let i = 0; i < 200; i++) graph.addEdge(edge("hub", `leaf_${i}`, "ctx", i / 200));
		const hits = graph.findRelatedMemories("hub", 1);
		expect(hits).toHaveLength(64);
		expect(hits[0]).toMatchObject({ memoryId: "leaf_199", weight: 0.995 });
	});
});

describe("legacy over-linked stores (#22061)", () => {
	/** A store linked before the cap: `source_<s>` holds 3×cap links of each type plus a gist edge and other edges. */
	function seedLegacy(db: Database, sources: number): void {
		const graph = new EpisodicGraph({ db });
		for (let s = 0; s < sources; s++) {
			const source = `source_${s}`;
			graph.addEdge(edge(source, `gist_${source}`, "ctx", 1));
			graph.addEdge(edge(`gist_${source}`, `fact_${s}`, "rel", 0.7));
			graph.addEdge(edge(source, `manual_${s}`, "caused", 0.1));
			for (const type of LINK_TYPES) {
				for (let t = 0; t < 3 * MAX_LINKS_PER_TYPE; t++)
					graph.addEdge(edge(source, `mem_${t}`, type, (t + 1) / 100));
			}
		}
	}

	it("compaction keeps each source's strongest links and every non-link edge", () => {
		using db = openDatabase(":memory:");
		seedLegacy(db, 3);
		const graph = new EpisodicGraph({ db });
		expect(graph.compactLinks(60_000)).toBe(true);
		const strongest = Array.from(
			{ length: MAX_LINKS_PER_TYPE },
			(_, i) => `mem_${3 * MAX_LINKS_PER_TYPE - 1 - i}`,
		).sort();
		for (let s = 0; s < 3; s++) {
			const source = `source_${s}`;
			expect(targetsOf(db, source, "related_to")).toEqual(strongest);
			expect(targetsOf(db, source, "references")).toEqual(strongest);
			expect(targetsOf(db, source, "ctx")).toEqual([...strongest, `gist_${source}`].sort());
			expect(targetsOf(db, source, "caused")).toEqual([`manual_${s}`]);
			expect(targetsOf(db, `gist_${source}`, "rel")).toEqual([`fact_${s}`]);
		}
	});

	it("compaction resumes from its cursor across graph instances until every source is visited", () => {
		using db = openDatabase(":memory:");
		seedLegacy(db, 4);
		const sourceCount = db.query("SELECT COUNT(DISTINCT source) AS n FROM graph_edges").get() as { n: number };
		const sources = sourceCount.n;
		let calls = 0;
		// A zero budget trims one source per call; each call opens a fresh graph, as a new session would.
		while (!new EpisodicGraph({ db }).compactLinks(0)) {
			calls++;
			expect(calls).toBeLessThanOrEqual(sources);
		}
		expect(calls).toBe(sources);
		for (const type of LINK_TYPES) expect(maxLinksPerSource(db, type)).toBe(MAX_LINKS_PER_TYPE);
	});

	it("drops the edge-type index a legacy store carries", () => {
		using db = openDatabase(":memory:");
		new EpisodicGraph({ db });
		db.run("CREATE INDEX idx_edges_type ON graph_edges(edge_type)");
		new EpisodicGraph({ db });
		const indexes = db
			.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'graph_edges'")
			.all() as { name: string }[];
		expect(indexes.map(row => row.name)).not.toContain("idx_edges_type");
	});
});
