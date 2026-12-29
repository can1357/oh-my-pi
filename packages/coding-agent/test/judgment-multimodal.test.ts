import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { runEvalJudgmentBatch } from "../src/eval/judgment-batch-bridge";
import { runEvalJudgment } from "../src/eval/judgment-bridge";
import { JudgmentCache, loadJudgmentMediaList, resolveJudge } from "../src/judgment";
import type { ToolSession } from "../src/tools";

const SAMPLE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
const SAMPLE_WAV = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00");

function stubRegistry(models: Model[]): ModelRegistry {
	return {
		getAvailable: () => models,
		getAll: () => models,
		find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
		getApiKey: async (model: Model) => `${model.provider}-test-key`,
		resolver: (model: Model) => async () => `${model.provider}-test-key`,
		resolveModelHeaders: async () => ({}),
		availableCatalogRevision: {},
	} as unknown as ModelRegistry;
}

describe("multimodal ChainJudge routing, caching, and eval bridges", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop()!;
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	async function makeTempDir(): Promise<string> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-multimodal-judge-"));
		tempDirs.push(dir);
		return dir;
	}

	test("routes audio and PDF requests past image-only TypeSafe Jev to Gemini Decision 2 without cooling down on Files API errors", async () => {
		const jev = getBundledModel("typesafe", "jev-1.14.0");
		const g2 = getBundledModel("google", "gemini-decision-2");
		const settings = Settings.isolated({
			modelRoles: { judge: "typesafe/jev-1.14.0" },
			retry: { fallbackChains: { judge: ["google/gemini-decision-2"] } },
		});
		const registry = stubRegistry([jev, g2]);

		const fetchedUrls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			fetchedUrls.push(url);
			const body = JSON.parse(String(init?.body)) as { input: Array<{ type: string; mime_type: string }> };
			expect(body.input[0]).toMatchObject({ type: "document", mime_type: "application/pdf" });
			return new Response(
				JSON.stringify({
					answers: { q0: { type: "noul", noul: 0.88 } },
					usage: { total_input_tokens: 400, total_output_tokens: 0 },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch);

		const chain = resolveJudge({ settings, registry, purpose: "test-pdf" });
		const result = await chain.judge({
			documents: [{ data: SAMPLE_PDF.toString("base64"), mimeType: "application/pdf" }],
			questions: { signed: { type: "noul", instructions: "Is it signed?" } },
		});
		expect(result.provider).toBe("google");
		expect(result.model).toBe("gemini-decision-2");
		expect(result.answers.signed).toEqual({ type: "noul", noul: 0.88 });
		expect(fetchedUrls).toEqual(["https://generativelanguage.googleapis.com/v1beta/decisions"]);
	});

	test("caches identical Blob PDF bytes across paths, splits on resolution, and skips caching for external URIs", async () => {
		const dir = await makeTempDir();
		const pdfA = path.join(dir, "a.pdf");
		const pdfB = path.join(dir, "b.pdf");
		await Bun.write(pdfA, SAMPLE_PDF);
		await Bun.write(pdfB, SAMPLE_PDF);

		const g2 = getBundledModel("google", "gemini-decision-2");
		const settings = Settings.isolated({ modelRoles: { judge: "google/gemini-decision-2" } });
		const registry = stubRegistry([g2]);
		const cache = JudgmentCache.open(path.join(dir, "cache.db"));

		let hits = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
			hits++;
			return new Response(
				JSON.stringify({
					answers: { q0: { type: "noul", noul: 0.7 } },
					usage: { total_input_tokens: 200, total_output_tokens: 0 },
				}),
				{ status: 200 },
			);
		}) as unknown as typeof fetch);

		try {
			const chain = resolveJudge({ settings, registry, purpose: "cache-test", cache });
			const questions = { signed: { type: "noul" as const, instructions: "Signed?" } };

			await chain.judge({ documents: [{ blob: Bun.file(pdfA), mimeType: "application/pdf" }], questions });
			// Identical bytes at a different path hit cache without contacting provider.
			await chain.judge({ documents: [{ blob: Bun.file(pdfB), mimeType: "application/pdf" }], questions });
			expect(hits).toBe(1);

			// Changing resolution produces a distinct cache identity.
			await chain.judge({
				documents: [{ blob: Bun.file(pdfB), mimeType: "application/pdf", resolution: "high" }],
				questions,
			});
			expect(hits).toBe(2);

			// External HTTPS URI never persists in the answer cache.
			const uriRequest = {
				documents: [{ uri: "https://example.org/signed.pdf", mimeType: "application/pdf" }],
				questions,
			};
			await chain.judge(uriRequest);
			await chain.judge(uriRequest);
			expect(hits).toBe(4);
		} finally {
			cache.close();
		}
	});

	test("eval judge() and judge_batch() accept media-only PDF and audio paths", async () => {
		const dir = await makeTempDir();
		const pdfPath = path.join(dir, "invoice.pdf");
		const wavPath = path.join(dir, "call.wav");
		await Bun.write(pdfPath, SAMPLE_PDF);
		await Bun.write(wavPath, SAMPLE_WAV);

		const g2 = getBundledModel("google", "gemini-decision-2");
		const settings = Settings.isolated({ modelRoles: { judge: "google/gemini-decision-2" } });
		const registry = stubRegistry([g2]);

		vi.spyOn(globalThis, "fetch").mockImplementation((async (_input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { input: Array<{ type: string }> };
			const hasPdf = body.input.some(block => block.type === "document");
			const hasAudio = body.input.some(block => block.type === "audio");
			return new Response(
				JSON.stringify({
					answers: { q0: { type: "noul", noul: hasPdf && hasAudio ? 0.95 : 0.65 } },
					usage: { total_input_tokens: 120, total_output_tokens: 0 },
				}),
				{ status: 200 },
			);
		}) as unknown as typeof fetch);

		const session = {
			cwd: dir,
			settings,
			modelRegistry: registry,
		} as unknown as ToolSession;

		const single = await runEvalJudgment(
			{
				state: null,
				questions: { ok: { type: "bool", instructions: "Matches?" } },
				documents: [pdfPath],
				audio: [wavPath],
			},
			{ session },
		);
		expect(single.model).toBe("google/gemini-decision-2");
		expect(single.answers.ok).toEqual({ type: "bool", bool: 0.95 });

		// Mixing split fields with `media` is rejected before contacting any judge.
		await expect(
			runEvalJudgment(
				{
					state: null,
					questions: { ok: { type: "bool", instructions: "Matches?" } },
					documents: [pdfPath],
					media: [wavPath],
				},
				{ session },
			),
		).rejects.toThrow(/not both/);

		// Batch with media-only items resolves cleanly.
		const created = await runEvalJudgmentBatch(
			{
				op: "create",
				items: [
					{ key: "doc", state: null, documents: [pdfPath] },
					{ key: "both", state: null, documents: [pdfPath], audio: [wavPath] },
				],
				questions: { ok: { type: "bool", instructions: "Matches?" } },
			},
			{ session },
		);
		const id = "id" in created ? created.id : "";
		expect(id).toMatch(/^jdgb-/);

		const collected: Record<string, unknown> = {};
		while (Object.keys(collected).length < 2) {
			const drained = await runEvalJudgmentBatch({ op: "drain", id, timeoutMs: 2_000 }, { session });
			if ("items" in drained) {
				for (const item of drained.items) collected[String(item.key)] = item.answers?.ok;
			}
		}
		expect(collected).toEqual({
			doc: { type: "bool", bool: 0.65 },
			both: { type: "bool", bool: 0.95 },
		});
		await runEvalJudgmentBatch({ op: "close", id }, { session });
	});

	test("infers modality-aware normalized MIME types for webm/avi videos and m4a audio, and snapshots local files safely", async () => {
		const dir = await makeTempDir();
		const webmPath = path.join(dir, "clip.webm");
		const aviPath = path.join(dir, "clip.avi");
		const m4aPath = path.join(dir, "voice.m4a");
		await Bun.write(webmPath, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]));
		await Bun.write(aviPath, Buffer.from("RIFF\x24\x00\x00\x00AVI list"));
		await Bun.write(m4aPath, Buffer.from("\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00"));

		const videos = await loadJudgmentMediaList([webmPath, aviPath], "video", "videos", { cwd: dir });
		expect(videos?.map(item => item.mimeType)).toEqual(["video/webm", "video/avi"]);

		const audio = await loadJudgmentMediaList([m4aPath], "audio", "audio", { cwd: dir });
		expect(audio?.[0]?.mimeType).toBe("audio/mp4");

		// Mutating the file on disk after loading must not change the loaded immutable Blob bytes.
		await Bun.write(m4aPath, Buffer.from("mutated-after-load-bytes"));
		const bytes = new Uint8Array(await audio![0].blob!.arrayBuffer());
		expect(Buffer.from(bytes).toString("latin1")).toContain("ftypM4A");
	});
});
