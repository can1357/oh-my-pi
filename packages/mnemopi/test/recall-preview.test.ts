import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyBatchQueryPreviews, clipRecallContent } from "@oh-my-pi/pi-mnemopi/core/beam/preview";
import { recall, recallEnhanced } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import type { BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";

type TestBeam = BeamMemoryState & { close(): void };
const beams: TestBeam[] = [];

function makeBeam(): TestBeam {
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

describe("query-aware recall preview and abstention", () => {
	it("extracts a deep window instead of the opening greeting using Turkish stem and diacritic matching", () => {
		const filler = "[role: user]\nSelam Echo, bugün günlük işlere bakalım.\n[user:end]\n\n".repeat(45);
		const decision =
			"[role: assistant]\nMerkezi sunucuda Cloudflare tüneli üzerinden yayın açılacak; trafik şifresiz geçtiği için özel ilaç notlarında dikkatli olunmalı.\n[assistant:end]\n\n";
		const tail = "[role: assistant]\nDiğer genel notlar ve kapanış özeti.\n[assistant:end]\n".repeat(25);
		const transcript = `${filler}${decision}${tail}`;

		const preview = clipRecallContent(transcript, 500, { query: "sunucu cloudflare sifresiz trafik" });
		expect(preview.truncated).toBe(true);
		expect(preview.fullLength).toBe(transcript.length);
		expect(preview.content.length).toBeLessThanOrEqual(500);
		expect(preview.content).toContain("Cloudflare tüneli");
		expect(preview.content).toContain("şifresiz");
		expect(preview.windowCoverage).toBeGreaterThan(0.7);
	});

	it("preserves exact head clipping length when the best match starts at index 0", () => {
		const head = "Decision record: the deploy pipeline uses blue-green cutover. ";
		const rest = "Unrelated background detail sentence. ".repeat(30);
		const full = `${head}${rest}`;

		const preview = clipRecallContent(full, 500, { query: "deploy pipeline blue-green" });
		expect(preview.truncated).toBe(true);
		expect(preview.content.length).toBe(500);
		expect(preview.content.endsWith("…")).toBe(true);
		expect(preview.content).toContain("blue-green cutover");
	});

	it("combines multiple non-overlapping windows chronologically when contentPreviewWindows > 1", () => {
		const pad = "Genel sohbet satırı ve proje dışı küçük açıklamalar burada yer alır. ".repeat(20);
		const first = "İlk karar: Yanyana projesinde davetler tek kullanımlık ve iptal edilebilir olacak. ";
		const second = "İkinci karar: Yanyana davetlerinde yönetici yetkisi yalnızca ortam sahibinde kalacak. ";
		const full = `${pad}${first}${pad}${second}${pad}`;

		const preview = clipRecallContent(full, 300, {
			query: "Yanyana davet iptal yönetici ortam sahibi",
			maxWindows: 3,
		});
		expect(preview.windowCount).toBe(2);
		expect(preview.content).toContain("tek kullanımlık");
		expect(preview.content).toContain("ortam sahibinde");
		expect(preview.content).toContain("\n[…]\n");
		expect(preview.content.indexOf("tek kullanımlık")).toBeLessThan(preview.content.indexOf("ortam sahibinde"));
	});

	it("surfaces deep transcript answers in recall() and recallEnhanced() with contentPreviewWindows", async () => {
		const beam = makeBeam();
		const opening = "[role: user]\nSelam Echo\n[user:end]\n[role: assistant]\nSelam Gabi.\n[assistant:end]\n".repeat(
			35,
		);
		const buried =
			"[role: assistant]\nPectures uygulaması kesinlikle native Rust + egui olacak, WebView kullanılmayacak.\n[assistant:end]\n";
		const closing = "[role: assistant]\nBaşka dosyaları inceledim, sorun yok.\n[assistant:end]\n".repeat(20);
		insertWorking(beam, "wm-pectures", `${opening}${buried}${closing}`);

		const linear = await recall(beam, "Pectures WebView native Rust", 3, { queryEmbedding: null });
		expect(linear).toHaveLength(1);
		expect(linear[0]?.content).toContain("WebView kullanılmayacak");
		expect(linear[0]?.content.length).toBeLessThanOrEqual(500);
		expect(linear[0]?.window_lex_cov).toBeGreaterThan(0.7);

		const enhanced = await recallEnhanced(beam, "Pectures WebView native Rust", 3, {
			queryEmbedding: null,
			contentPreviewWindows: 3,
			minWindowCoverage: 0.25,
		});
		expect(enhanced).toHaveLength(1);
		expect(enhanced[0]?.content).toContain("WebView kullanılmayacak");
	});

	it("abstains on weak trap overlaps when minWindowCoverage is configured and does not bump recall_count", async () => {
		const beam = makeBeam();
		insertWorking(
			beam,
			"wm-unrelated",
			"Bu proje notunda yalnız genel ayar ve sürüm bilgisi vardır; veritabanı veya ödeme altyapısı geçmez.",
		);
		beam.db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, 'fixture')", [
			"wm-unrelated",
			JSON.stringify([0.9, 0.1]),
		]);

		const gated = await recallEnhanced(
			beam,
			"Stripe abonelik webhook imzası ve Redis küme parolası proje ayarları",
			3,
			{
				queryEmbedding: [0.9, 0.1],
				minWindowCoverage: 0.25,
				useCache: false,
			},
		);
		expect(gated).toEqual([]);

		const row = beam.db.query("SELECT recall_count FROM working_memory WHERE id = 'wm-unrelated'").get() as {
			recall_count: number;
		};
		expect(row.recall_count).toBe(0);
	});

	it("gates a single preview on the text it renders at the clipping boundary", () => {
		const fullContent = `alpha beta gamma ${"padding ".repeat(8)}`;
		const [preview] = applyBatchQueryPreviews("alpha beta gam", [{ item: { content: "" }, fullContent }], {
			limit: 15,
			minWindowCoverage: 1,
		});
		expect(preview).toMatchObject({ content: "alpha beta gam…", window_lex_cov: 1 });
	});

	it("uses cross-result IDF in applyBatchQueryPreviews to favor rare entity windows", () => {
		const common = "proje karar notu ".repeat(60);
		const res = applyBatchQueryPreviews(
			"proje karar ovnfs izolasyon",
			[
				{
					item: { id: "a", content: "" },
					fullContent: `${common}Paralel işçiler için ovnfs izolasyon checkout kullanılır.${common}`,
				},
				{
					item: { id: "b", content: "" },
					fullContent: `${common}Sadece genel proje karar özeti.${common}`,
				},
			],
			{ limit: 300, maxWindows: 1, minWindowCoverage: 0.25 },
		);
		expect(res.map(item => item.id)).toEqual(["a"]);
		expect(res[0]?.content).toContain("ovnfs izolasyon");
	});
});
