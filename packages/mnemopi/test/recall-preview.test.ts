import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { clipRecallContent, recall, recallEnhanced } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import type { BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";

type TestBeam = BeamMemoryState & { close(): void };
const beams: TestBeam[] = [];

function makeBeam(polyphonicRecall = false): TestBeam {
	const db = new Database(":memory:");
	initBeam(db);
	const beam: TestBeam = {
		db,
		sessionId: "preview-s1",
		authorId: null,
		authorType: null,
		channelId: "preview-s1",
		useCloud: false,
		pluginManager: null,
		annotations: null,
		triples: null,
		episodicGraph: null,
		veracityConsolidator: null,
		caches: { timestampParse: new Map(), extractionBuffer: [] },
		config: {
			workingMemoryLimit: 1000,
			workingMemoryTtlHours: 24,
			recencyHalflifeHours: 72,
			vecWeight: 0.5,
			ftsWeight: 0.3,
			importanceWeight: 0.2,
			useCloud: false,
			localLlmEnabled: false,
			maxEpisodeChars: 100_000,
			polyphonicRecall,
		},
		close() {
			db.close();
		},
	};
	beams.push(beam);
	return beam;
}

function insertWorking(beam: TestBeam, id: string, content: string, importance = 0.7): void {
	beam.db.run(
		"INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, scope, veracity, memory_type) VALUES (?, ?, 'coding-agent-transcript', '2026-10-10T12:00:00.000Z', ?, ?, 'global', 'unknown', 'episode')",
		[id, content, beam.sessionId, importance],
	);
}

afterEach(() => {
	while (beams.length > 0) beams.pop()?.close();
});

describe("recall preview windows", () => {
	it("joins centered passages in source order with a separate character budget per window", () => {
		const padding = "Unrelated background notes. ".repeat(32);
		const first = "Orchard pruning needs clean shears.";
		const second = "Orchard irrigation uses drip.";
		const content = `${padding}${first}${padding}${second}${padding}`;
		const query = "orchard pruning shears irrigation drip";
		const preview = clipRecallContent(content, 180, { query, maxWindows: 3 });
		const [opening, closing, extra] = preview.content.split("\n[…]\n");
		expect(opening).toContain(first);
		expect(closing).toContain(second);
		expect(extra).toBeUndefined();
		expect(opening.length).toBeGreaterThan(150);
		expect(closing.length).toBeGreaterThan(150);
		expect(opening.length + closing.length).toBeLessThanOrEqual(2 * 180);
	});

	it("merges overlapping windows instead of repeating their shared text", () => {
		const dots = (length: number) => "·".repeat(length);
		const nearby = `amber${dots(35)}birch${dots(13)}cedar`;
		const content = `${dots(80)}${nearby}${dots(305)}maple${dots(80)}`;
		const preview = clipRecallContent(content, 60, { query: "amber birch cedar maple", maxWindows: 3 });
		const [opening, closing, extra] = preview.content.split("\n[…]\n");
		expect(opening).toContain(nearby);
		expect(closing).toContain("maple");
		expect(extra).toBeUndefined();
	});

	it("honors the same synonym option when selecting and scoring a preview", async () => {
		const beam = makeBeam();
		const padding = "Unrelated background notes. ".repeat(32);
		insertWorking(
			beam,
			"orchard",
			`${padding}Orchard pruning is scheduled.${padding}Positioning is settled.${padding}`,
		);
		const query = "orchard branding";
		const options = { queryEmbedding: null, contentPreviewWindows: 2, updateRecallCounts: false };
		const [expanded] = await recall(beam, query, 1, options);
		const [literal] = await recall(beam, query, 1, { ...options, useSynonyms: false });
		expect(expanded?.content).toMatch(/Orchard pruning[\s\S]*\n\[…\]\n[\s\S]*Positioning/);
		expect(expanded?.window_lex_cov).toBe(1);
		expect(literal?.content).not.toContain("Positioning");
		expect(literal?.window_lex_cov).toBe(0.5);
	});
});

describe("recall preview coverage gate", () => {
	it.each([false, true])("drops weak rendered previews without counting them (fusion: %s)", async polyphonic => {
		const beam = makeBeam(polyphonic);
		insertWorking(beam, "weak", `Alpha ${"background notes. ".repeat(40)}Omega`);
		const options = { queryEmbedding: null, contentPreviewChars: 50, useCache: false };
		const query = "alpha omega";
		const unfiltered = await recallEnhanced(beam, query, 3, { ...options, updateRecallCounts: false });
		expect(unfiltered.map(row => row.id)).toContain("weak");
		expect(await recallEnhanced(beam, query, 3, { ...options, minWindowCoverage: 1 })).toEqual([]);
		expect(beam.db.query("SELECT recall_count FROM working_memory WHERE id = 'weak'").get()).toEqual({
			recall_count: 0,
		});
	});

	it("disables non-finite coverage gates and caps finite thresholds at full coverage", async () => {
		const beam = makeBeam();
		insertWorking(beam, "full", "Alpha and omega.");
		insertWorking(beam, "partial", "Alpha only.");
		const options = { queryEmbedding: null, contentPreviewWindows: 2, updateRecallCounts: false, useSynonyms: false };
		for (const minWindowCoverage of [NaN, Infinity]) {
			const results = await recall(beam, "alpha omega", 3, { ...options, minWindowCoverage });
			expect(results.map(row => row.id).sort()).toEqual(["full", "partial"]);
		}
		const results = await recall(beam, "alpha omega", 3, { ...options, minWindowCoverage: 2 });
		expect(results.map(row => row.id)).toEqual(["full"]);
	});

	it("uses folded word prefixes for both window selection and the opt-in gate", async () => {
		const beam = makeBeam();
		const padding = "General notes. ".repeat(30);
		const passage = "Lodging re\u0301servationnelle records.";
		const content = `Lodging overview. ${padding}${passage}${padding}`;
		insertWorking(beam, "match", content);
		insertWorking(beam, "too-short", "Lodging reserchasing records.");
		const query = "lodging reservations";
		expect(clipRecallContent(content, 100, query).content).toContain("Lodging overview.");
		const results = await recall(beam, query, 3, {
			queryEmbedding: null,
			contentPreviewChars: 100,
			minWindowCoverage: 1,
			useSynonyms: false,
		});
		expect(results.map(row => row.id)).toEqual(["match"]);
		expect(results[0]?.content).toContain(passage);
		expect(results[0]?.window_lex_cov).toBe(1);
	});

	it.each(["", "?!"])("does not gate a query without words (%j)", async query => {
		const beam = makeBeam();
		insertWorking(beam, "previous", "Previous project notes.");
		beam.db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES ('previous', '[1,0]', ?)", [
			currentEmbeddingModel(),
		]);
		const results = await recall(beam, query, 1, { queryEmbedding: [1, 0], minWindowCoverage: 1 });
		expect(results.map(row => row.id)).toEqual(["previous"]);
	});

	it("counts unsegmented CJK substring matches in the rendered preview", async () => {
		const beam = makeBeam();
		const padding = "臨時の議事録でした。".repeat(55);
		insertWorking(beam, "cjk", `${padding}本番環境の配備先は東京です。${padding}`);
		const [result] = await recallEnhanced(beam, "配備先", 1, {
			queryEmbedding: null,
			minWindowCoverage: 1,
		});
		expect(result?.content).toContain("本番環境の配備先は東京です。");
		expect(result?.window_lex_cov).toBe(1);
	});
});
