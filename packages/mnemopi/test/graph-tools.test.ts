import { describe, expect, it } from "bun:test";
import { EpisodicGraph, type GraphEdge } from "@oh-my-pi/pi-mnemopi/core/episodic-graph";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";

function edge(source: string, target: string, edgeType: string, weight: number): GraphEdge {
	return { source, target, edgeType, weight, timestamp: "2026-05-30T00:00:00.000Z" };
}

describe("EpisodicGraph CRUD", () => {
	it("extracts, stores, and reads gists and facts", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		const gist = graph.extractGist(
			"Alice had a meeting with Bob yesterday at the office. She was excited about Project Atlas.",
			"mem_001",
		);
		expect(gist.id).toBe("gist_mem_001");
		expect(gist.participants).toContain("Alice");
		expect(gist.participants).toContain("Bob");
		expect(gist.timeScope).toBe("point_in_time");
		expect(gist.emotion).toBe("positive");

		graph.storeGist(gist, "mem_001");
		expect(graph.findGistsByParticipant("Bob")).toHaveLength(1);

		const facts = graph.extractFacts("Alice is a senior developer. Alice uses Python.", "mem_001");
		expect(facts.length).toBeGreaterThanOrEqual(2);
		for (const fact of facts) graph.storeFact(fact, "mem_001", "test");

		const aliceFacts = graph.findFactsBySubject("Alice");
		expect(aliceFacts.map(fact => fact.predicate)).toContain("is");
		expect(aliceFacts.map(fact => fact.predicate)).toContain("uses");
		expect(graph.getStats()).toEqual({
			gists: 1,
			facts: facts.length,
			edges: 0,
			totalNodes: facts.length + 1,
		});
	});
});

describe("EpisodicGraph heuristic fact extraction", () => {
	it.each([
		["Drafting is active.", [["Drafting", "is", "active"]]],
		["Isolation is historically required.", [["Isolation", "is", "historically required"]]],
		["The runtime has an independent reviewer.", [["The runtime", "has", "independent reviewer"]]],
		["Sam works at Example Corp now.", [["Sam", "works_at", "Example Corp"]]],
		["Alice uses that tool.", [["Alice", "uses", "that tool"]]],
		["Alice has that permission and can approve it.", [["Alice", "has", "that permission"]]],
		[
			"Bob is active and Alice is idle.",
			[
				["Bob", "is", "active"],
				["Alice", "is", "idle"],
			],
		],
		[
			"Alice is active plus Bob Jones is idle.",
			[
				["Alice", "is", "active plus"],
				["Bob Jones", "is", "idle"],
			],
		],
		["Alice uses Python3 daily.", []],
	] as const)("extracts complete triples from %s (#17511)", (text, expected) => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		const triples = graph.extractFacts(text, "mem_fact").map(fact => [fact.subject, fact.predicate, fact.object]);
		expect<readonly (readonly string[])[]>(triples).toEqual(expected);
	});
});

describe("EpisodicGraph gist location extraction", () => {
	it("captures capitalized proper-noun places and ignores lowercase prose", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		expect(graph.extractGist("Met Bob in Paris yesterday.", "mem_loc_1").location).toBe("Paris");
		// Regression for #7917: the /i flag made [A-Z] match lowercase mid-sentence
		// prose, so ordinary text like "...in your loaded context plus" leaked in as a location.
		expect(graph.extractGist("We stored the summary in your loaded context plus.", "mem_loc_2").location).toBe(null);
	});
});

describe("EpisodicGraph non-Latin participants", () => {
	it("extracts proper nouns from Greek and Cyrillic content (issue #7918)", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		const greek = graph.extractGist("Ο Βασίλης συνάντησε τη Μαρία στην Αθήνα.", "mem_el");
		expect(greek.participants).toContain("Βασίλης");
		expect(greek.participants).toContain("Μαρία");

		const cyrillic = graph.extractGist("Иван встретил Анну в Москве.", "mem_ru");
		expect(cyrillic.participants).toContain("Иван");
		expect(cyrillic.participants).toContain("Анну");

		graph.storeGist(greek, "mem_el");
		expect(graph.findGistsByParticipant("Βασίλης")).toHaveLength(1);
	});

	it("does not read the trailing letter of a non-ASCII word as the pronoun I (issue #16723)", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		expect(graph.extractGist("tôi đã sửa rồi, đi tiếp đi", "mem_vi").participants).toEqual([]);
		expect(graph.extractGist("Chúng tôi gặp nhau ở Hà Nội.", "mem_hn").participants).toEqual(["Chúng", "Hà Nội"]);
	});
});

describe("EpisodicGraph links and traversal", () => {
	it("creates idempotent weighted links and traverses neighborhoods", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		graph.addEdge(edge("mem_a", "mem_b", "ctx", 0.8));
		graph.addEdge(edge("mem_b", "mem_c", "ctx", 0.7));
		graph.addEdge(edge("mem_a", "mem_d", "syn", 0.4));
		graph.addEdge(edge("mem_a", "mem_b", "ctx", 0.9));

		for (const [depth, type, threshold, ids] of [
			[2, "", 0, ["mem_b", "mem_c", "mem_d"]],
			[2, "ctx", 0, ["mem_b", "mem_c"]],
			[2, "", 0.75, ["mem_b"]],
			[1, "", 0, ["mem_b", "mem_d"]],
		] as const) {
			const hits = graph.findRelatedMemories("mem_a", depth, type, threshold);
			expect<readonly string[]>(hits.map(hit => hit.memoryId).sort()).toEqual(ids);
			expect(hits.find(hit => hit.memoryId === "mem_b")?.weight).toBe(0.9);
		}
		expect(graph.getStats().edges).toBe(3);
	});

	it("accepts agent-declared edge types", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		graph.addEdge(edge("bug_123", "fix_456", "caused", 0.9));
		const results = graph.findRelatedMemories("bug_123", 1, "caused");
		expect(results).toEqual([{ memoryId: "fix_456", edgeType: "caused", weight: 0.9, depth: 1 }]);
	});

	it("ranks bounded incoming and outgoing legacy adjacencies, not the whole type", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		graph.addEdge(edge("hub", "old-outgoing", "ctx", 1));
		graph.addEdge(edge("old-incoming", "hub", "ctx", 1));
		for (let i = 0; i < 300; i++) {
			graph.addEdge(edge("hub", `out-${i}`, "ctx", 0.4));
			graph.addEdge(edge(`in-${i}`, "hub", "ctx", 0.4));
			graph.addEdge(edge(`unrelated-${i}`, "other", "ctx", 1));
		}
		const strongest = edge("hub", "neighbor", "ctx", 0.95);
		const incoming = edge("other-neighbor", "hub", "ctx", 0.85);
		const tied = edge("neighbor", "reachable", "ctx", 0.85);
		graph.addEdge(strongest);
		graph.addEdge(incoming);
		graph.addEdge(tied);
		graph.addEdge(edge("hub", "newest-wrong-type", "references", 1));
		graph.addEdge(edge("newest-low-weight", "hub", "ctx", 0.1));

		const frontier = ["hub", "neighbor", "hub"];
		expect(graph.findEdgesTouching(frontier, "ctx", 0.8, 3)).toEqual([strongest, incoming, tied]);
		expect(graph.findEdgesTouching(frontier, "ctx", 0.8, 2)).toEqual([strongest, incoming]);
	});
});

describe("EpisodicGraph scoring and proactive links", () => {
	it("ingestMemory stores episode nodes and creates deterministic ctx/rel/proactive links", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		const first = graph.ingestMemory("Alice is a senior developer. Alice uses Python at the office.", "mem_1");
		expect(first.gist.id).toBe("gist_mem_1");
		expect(first.facts.length).toBeGreaterThanOrEqual(2);
		expect(graph.findRelatedMemories("mem_1", 1).map(item => item.memoryId)).toContain("gist_mem_1");

		const second = graph.ingestMemory("Alice uses Python during deployment reviews at the office.", "mem_2", {
			minLinkScore: 0.2,
		});
		expect(
			second.edges.some(item => item.source === "mem_2" && item.target === "mem_1" && item.edgeType === "ctx"),
		).toBe(true);

		const neighbors = graph.findRelatedMemories("mem_2", 2, "", 0.2);
		expect(neighbors.map(item => item.memoryId)).toContain("mem_1");
		expect(neighbors.map(item => item.memoryId)).toContain("gist_mem_2");
		expect(graph.getStats().gists).toBe(2);
		expect(graph.getStats().facts).toBe(first.facts.length + second.facts.length);
	});

	it("keeps the strongest cross-memory neighbors of each type, with stable ties", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		const weakIds = Array.from({ length: 40 }, (_, i) => `weak-${String(i).padStart(2, "0")}`);
		for (const id of weakIds.toReversed()) {
			graph.ingestMemory("Deployment pipeline release notes explain indexing; Alice uses Rust.", id, {
				linkExisting: false,
			});
		}
		const content = "Deployment pipeline release notes explain indexing; Alice uses Python.";
		graph.ingestMemory(content, "strong", { linkExisting: false });
		graph.ingestMemory(
			"Alice uses Python. sketching distant harbors watercolor ocean serene waves lighthouse.",
			"strong-entity-only",
			{ linkExisting: false },
		);

		const result = graph.ingestMemory(content, "source");
		const targets = (edgeType: string) =>
			result.edges
				.filter(item => item.source === "source" && item.target !== result.gist.id && item.edgeType === edgeType)
				.map(item => item.target);
		expect(targets("related_to")).toEqual(["strong", ...weakIds.slice(0, 31)]);
		expect(targets("references")).toEqual(["strong", "strong-entity-only", ...weakIds.slice(0, 30)]);
		expect(targets("ctx")).toEqual(targets("references"));
		expect(result.edges).toContainEqual(
			expect.objectContaining({ source: "source", target: result.gist.id, edgeType: "ctx", weight: 1 }),
		);
		expect(result.edges).toContainEqual(
			expect.objectContaining({ source: result.gist.id, target: result.facts[0]?.id, edgeType: "rel" }),
		);
		const count = graph.getStats().edges;
		graph.ingestMemory(content, "source");
		expect(graph.getStats().edges).toBe(count);
	});

	it("does not link memories that only share a time scope", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		graph.ingestMemory("Yesterday the database migration finished on staging.", "mem_db");
		const unrelated = graph.ingestMemory("Today I bought fresh vegetables at the market.", "mem_food");
		expect(unrelated.gist.timeScope).toBe("point_in_time");
		expect(unrelated.edges.filter(item => item.target === "mem_db")).toEqual([]);

		const related = graph.ingestMemory("Today the database migration finished on production.", "mem_db_prod");
		const linked = related.edges.filter(item => item.target === "mem_db").map(item => item.edgeType);
		expect(linked.sort()).toEqual(["ctx", "related_to"]);
		expect(related.edges.filter(item => item.target === "mem_food")).toEqual([]);

		graph.ingestMemory("Alice uses Python.", "mem_alice");
		const entityOnly = graph.ingestMemory(
			"Alice uses Python during long winter evenings while sketching harbor boats.",
			"mem_alice_evenings",
		);
		const toAlice = entityOnly.edges.filter(item => item.target === "mem_alice");
		const references = toAlice.find(item => item.edgeType === "references");
		expect(references?.weight).toBeGreaterThanOrEqual(0.35);
		expect(toAlice.some(item => item.edgeType === "related_to")).toBe(false);
		expect(toAlice.find(item => item.edgeType === "ctx")?.weight).toBe(references?.weight);
	});
});
