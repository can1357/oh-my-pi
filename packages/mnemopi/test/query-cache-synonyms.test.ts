import { describe, expect, it } from "bun:test";

import { QueryCache } from "@oh-my-pi/pi-mnemopi/core/query-cache";
import { expandQuery, getSynonyms, normalizeQuery } from "@oh-my-pi/pi-mnemopi/core/synonyms";
import { TempDir } from "@oh-my-pi/pi-utils";
import { closing } from "./helpers/Umnemopi2";

function cache(options: ConstructorParameters<typeof QueryCache>[0] = {}) {
	return closing(new QueryCache<string>(options));
}

describe("synonym expansion", () => {
	it("expands canonical groups for query terms", () => {
		const result = expandQuery("what is the db password");
		expect(result).toContain("(database|db|datastore|data_store)");
		expect(result).toContain("(password|pass|pwd|passwd|credential|secret|token)");
	});

	it("normalizes by removing stop words and mapping synonyms to canonical words", () => {
		const result = normalizeQuery("what is the database password");
		expect(result.split(" ")).toEqual(["database", "password"]);
		expect(normalizeQuery("db password")).toBe(normalizeQuery("database password"));
	});

	it("returns synonym groups or the normalized unknown word", () => {
		expect(getSynonyms("db")).toContain("database");
		expect(getSynonyms("Xyzzy_Unknown_Word")).toEqual(["xyzzy_unknown_word"]);
	});
});

describe("QueryCache", () => {
	it("reuses exact keys across case, word order and stop words, and reports hit rate", () => {
		using qc = cache({ max_size: 100 });
		qc.put("What is the database password", ["cached"]);
		expect(qc.get("password database the is what")).toEqual(["cached"]);
		expect(qc.get("unrelated")).toBeNull();
		expect(qc.stats()).toMatchObject({ hits: 1, misses: 1, hit_rate: 0.5, tier1_hits: 1, size: 1, max_size: 100 });
	});

	it.each([
		{ query: "deploy server status", embedding: [1, 0, 0], tier: 1 },
		{ query: "different words", embedding: [0.99, 0.01, 0], tier: 2 },
		{ query: "deploy status", embedding: [0.8, 0.6, 0], tier: 3 },
		{ query: "deploy status", embedding: null, tier: 4 },
	])("applies scope isolation in tier $tier", ({ query, embedding, tier }) => {
		using qc = cache();
		qc.put("deploy server status", ["cached"], [1, 0, 0], "topK=5");
		expect(qc.get(query, embedding, "topK=10")).toBeNull();
		expect(qc.get(query, embedding, "topK=5")).toEqual(["cached"]);
		expect(qc.stats()).toMatchObject({ [`tier${tier}_hits`]: 1, misses: 1 });
	});

	it.each([
		["apple banana cherry damson", "apple banana", true],
		["apple banana cherry damson elder", "apple banana", false],
		[
			"one two three four five six seven alpha beta gamma",
			"one two three four five six seven delta epsilon zeta",
			true,
		],
		["apple banana cherry", "apple banana zucchini", false],
		["deploy deploy deploy rollout", "deploy canary metrics", false],
		["database password config", "database password", true],
	] as const)("applies tier4 overlap thresholds to %s vs %s (%s)", (stored, query, hit) => {
		using qc = cache();
		qc.put(stored, ["cached"]);
		expect(qc.get(query)).toEqual(hit ? ["cached"] : null);
		expect(qc.tier4Hits).toBe(hit ? 1 : 0);
	});

	it("expires entries and invalidates fresh entries", async () => {
		using qc = cache({ ttlSeconds: 0.001 });
		qc.put("query one", ["expired"], [1, 0]);
		await Bun.sleep(5);
		expect(qc.get("query one", [1, 0])).toBeNull();
		qc.put("query two", ["fresh"], [0, 1]);
		qc.invalidate();
		expect(qc.get("query two", [0, 1])).toBeNull();
		expect(qc.stats().version).toBe(1);
	});

	it("evicts the least recently used entry", () => {
		using qc = cache({ maxSize: 2 });
		qc.put("first item", ["first"]);
		qc.put("second item", ["second"]);
		qc.get("first item");
		qc.put("third item", ["third"]);
		expect(qc.get("second item")).toBeNull();
		expect(qc.get("first item")).toEqual(["first"]);
		expect(qc.stats().size).toBe(2);
	});

	it("persists to sqlite across cache instances", () => {
		using root = TempDir.createSync();
		const dbPath = root.join("query_cache.db");
		{
			using first = cache({ db_path: dbPath });
			first.put("persistent query", ["persisted"], [1, 2, 3]);
		}
		using second = cache({ dbPath });
		expect(second.get("persistent query")).toEqual(["persisted"]);
	});
});
