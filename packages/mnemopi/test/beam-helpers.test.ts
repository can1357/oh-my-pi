import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";

import {
	buildFtsQuery,
	cjkFtsTerms,
	containsSpacelessCjk,
	decodeVector,
	detectLanguage,
	encodeVector,
	ftsQueryTerms,
	generateId,
	generateStableId,
	inMemoryVecSearch,
	normalizeImportance,
	normalizeMetadata,
	normalizeWeights,
	recallTokens,
	recencyDecay,
	temporalBoost,
	workingMemoryVecSearch,
} from "@oh-my-pi/pi-mnemopi/core/beam/helpers";

describe("beam helper ids, weights, and metadata", () => {
	it("generates unique timed ids and deterministic stable ids", () => {
		const now = new Date("2024-01-02T03:04:05.000Z");

		expect(generateId("hello", now)).toHaveLength(16);
		expect(generateId("hello", now)).not.toBe(generateId("hello", now));
		expect(generateStableId("hello", "conversation")).toBe(generateStableId("hello", "conversation"));
		expect(generateStableId("hello", "conversation")).not.toBe(generateStableId("hello", "other"));
	});

	it("normalizes hybrid weights and clamps importance metadata inputs", () => {
		expect(normalizeWeights(2, 1, 1)).toEqual([0.5, 0.25, 0.25]);
		expect(normalizeWeights(-1, 0, 0)).toEqual([0.5, 0.3, 0.2]);
		expect(normalizeImportance(1.5)).toBe(1);
		expect(normalizeImportance(-0.1)).toBe(0);
		expect(normalizeMetadata('{"ok":true,"bad":null,"nan":null,"nested":{"n":2}}')).toEqual({
			ok: true,
			bad: null,
			nan: null,
			nested: { n: 2 },
		});
	});
});

describe("beam lexical and FTS helpers", () => {
	it("builds stopword-filtered FTS terms with query-side synonyms", () => {
		expect(recallTokens("What is my branding preference for the professional URL? 123")).toEqual([
			"branding",
			"preference",
			"professional",
			"url",
		]);
		expect(ftsQueryTerms("branding preference")).toEqual([
			'"branding"',
			'"brand"',
			'"positioning"',
			'"identity"',
			'"wording"',
			'"preference"',
			'"prefer"',
			'"prefers"',
			'"want"',
			'"wants"',
			'"reject"',
			'"rejects"',
			'"avoid"',
			'"grounded"',
		]);
		expect(buildFtsQuery('say "hello"')).toBe('"say" OR "hello"');
	});

	it("detects spaceless CJK text and builds CJK FTS terms", () => {
		expect(containsSpacelessCjk("東京で会う")).toBe(true);
		expect(cjkFtsTerms("東京東京")).toEqual(["東", "京", '"東京"', '"京東"']);
	});
});

describe("beam temporal and language helpers", () => {
	it("computes recency decay and temporal boost from UTC timestamps", () => {
		const now = new Date("2024-01-02T12:00:00.000Z");
		expect(recencyDecay("2024-01-02T06:00:00.000Z", 6, now)).toBeCloseTo(Math.exp(-1), 12);
		expect(recencyDecay(null, 6, now)).toBe(0.5);
		expect(temporalBoost("2024-01-02T06:00:00.000Z", now, 6)).toBeCloseTo(Math.exp(-1), 12);
		expect(temporalBoost("2024-01-03T06:00:00.000Z", now, 6)).toBe(1);
		expect(temporalBoost("not-a-date", now, 6)).toBe(0);
	});

	it("detects supported languages without external dependencies", () => {
		expect(detectLanguage("Привет, это мой проект и это важно")).toBe("ru");
		expect(detectLanguage("ich bin sehr gern dabei und das ist gut")).toBe("de");
		expect(detectLanguage("recuerda que siempre usa este estilo")).toBe("es");
		expect(detectLanguage("plain English text")).toBe("en");
	});
});

describe("beam vector fallback helpers", () => {
	function vectorDb() {
		const db = new Database(":memory:");
		db.run("CREATE TABLE memory_embeddings (memory_id TEXT PRIMARY KEY, embedding_json TEXT)");
		return db;
	}

	function embed(db: Database, id: string, values: number[]): void {
		db.run("INSERT INTO memory_embeddings VALUES (?, ?)", [id, encodeVector(values)]);
	}

	it("encodes and decodes vectors while rejecting invalid components", () => {
		expect(decodeVector(encodeVector([1, 0]))).toEqual([1, 0]);
		expect(decodeVector("[1,null]")).toBeNull();
	});

	it("orders episodic fallback vectors by cosine distance", () => {
		using db = vectorDb();
		db.run("CREATE TABLE episodic_memory (id TEXT UNIQUE, content TEXT)");
		for (const [id, values] of [
			["same", [1, 0]],
			["orthogonal", [0, 1]],
		] satisfies [string, number[]][]) {
			db.run("INSERT INTO episodic_memory (id, content) VALUES (?, ?)", [id, id]);
			embed(db, id, values);
		}
		expect(inMemoryVecSearch(db, [1, 0], 2)).toEqual([
			{ rowid: 1, distance: 0 },
			{ rowid: 2, distance: 1 },
		]);
	});

	it("excludes expired working memory from vector hits", () => {
		using db = vectorDb();
		db.run("CREATE TABLE working_memory (id TEXT PRIMARY KEY, content TEXT, superseded_by TEXT, valid_until TEXT)");
		db.run(
			"INSERT INTO working_memory VALUES ('live', 'live', NULL, NULL), ('expired', 'expired', NULL, '2024-01-01T00:00:00.000Z')",
		);
		for (const id of ["live", "expired"]) embed(db, id, [1, 0]);
		expect(workingMemoryVecSearch(db, [1, 0], 10, new Date("2024-01-02T00:00:00.000Z"))).toEqual([
			{ id: "live", sim: 1 },
		]);
	});
});
