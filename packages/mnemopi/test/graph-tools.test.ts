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
		expect(graph.extractGist("Chúng tôi gặp nhau ở Hà Nội.", "mem_hn").participants).toEqual(["Hà Nội", "Chúng"]);
	});
});

describe("EpisodicGraph gist participants", () => {
	it("keeps a name used mid-sentence when sentence openers would fill the cap (issue #16725)", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		const gist = graph.extractGist(
			"The build is green. It passed on CI. To verify, run tests. We shipped it. Got it. Alice reviewed the patch with Bob.",
			"mem_openers",
		);
		expect(gist.participants).toContain("Bob");
		graph.storeGist(gist, "mem_openers");
		expect(graph.findGistsByParticipant("Bob")).toHaveLength(1);
	});

	it("openers after line-start markers do not crowd out a later name", () => {
		using db = openDatabase(":memory:");
		const graph = new EpisodicGraph({ db });
		const gist = graph.extractGist(
			"[role: user] The build\n- It passed\n## To verify\n> We shipped\nGot it, Dana ok",
			"mem_markers",
		);
		expect(gist.participants).toContain("Dana");
	});

	it.each([
		"Wait… The one I met was Bob.",
		'He said "Stop." The one I met was Bob.',
		"(Done.) The one I met was Bob.",
	])("ranks a mid-sentence name before an opener in %s", text => {
		using db = openDatabase(":memory:");
		const { participants } = new EpisodicGraph({ db }).extractGist(text, "mem_closers");
		expect(participants).toContain("Bob");
		expect(participants).toContain("The");
		expect(participants.indexOf("Bob")).toBeLessThan(participants.indexOf("The"));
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
