import { describe, expect, test } from "bun:test";
import {
	createNativeJudge,
	JudgmentMediaSession,
	type JudgmentRequest,
	NativeJudge,
	nativeJudgmentSupportsBoxes,
	normalizeJudgmentMedia,
	planJudgmentRequest,
	resolveChatJudgmentCapabilities,
	resolveNativeJudgmentCapabilities,
	type TextBackend,
	TextJudge,
	type TextPrompt,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { GeminiFilesError } from "@oh-my-pi/pi-ai/providers/google-files";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SAMPLE_PDF_B64 = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n").toString("base64");
const SAMPLE_WAV_B64 = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ").toString("base64");
const SAMPLE_MP4_B64 = Buffer.from("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom").toString("base64");

const googleDecision2 = () => getBundledModel("google", "gemini-decision-2");
const openrouterDecision2 = () => getBundledModel("openrouter", "google/gemini-decision-2");
const clefOmni = () => getBundledModel("cloudflare-workers-ai", "@cf/cloudflare/clef-omni");

function urlOf(input: string | URL | Request): string {
	return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

interface GeminiFilesMockOptions {
	mimeType?: string;
	initialState?: "ACTIVE" | "PROCESSING";
	pollsUntilActive?: number;
	failProcessing?: boolean;
	finalizeGate?: Promise<void>;
	onDecision?: (body: Record<string, unknown>, apiKey: string) => Response | undefined;
}

function createGeminiFilesMock(options: GeminiFilesMockOptions = {}) {
	const uploadsByKey = new Map<string, number>();
	const deleted: Array<{ key: string; id: string; url: string }> = [];
	const decisionCalls: Array<{ key: string; body: Record<string, unknown> }> = [];
	const pollCounts = new Map<string, number>();
	let uploadSeq = 0;

	const filePayload = (id: string, state: string) =>
		Response.json({
			file: {
				name: `files/${id}`,
				uri: `https://generativelanguage.googleapis.com/v1beta/files/${id}`,
				mimeType: options.mimeType ?? "application/pdf",
				state,
				expirationTime: "2027-01-01T00:00:00Z",
			},
		});

	const fetch: FetchImpl = async (input, init) => {
		const url = urlOf(input);
		const method = init?.method ?? "GET";
		const key = new Headers(init?.headers).get("x-goog-api-key") ?? "";

		if (method === "POST" && url.includes("upload_id=")) {
			if (options.finalizeGate) await options.finalizeGate;
			const id = url.slice(url.indexOf("upload_id=") + "upload_id=".length);
			return filePayload(id, options.initialState ?? "ACTIVE");
		}
		if (method === "POST" && url.includes("/upload/v1beta/files")) {
			const seq = ++uploadSeq;
			uploadsByKey.set(key, (uploadsByKey.get(key) ?? 0) + 1);
			const id = key ? `${key}-${uploadsByKey.get(key)}` : `u${seq}`;
			return new Response(null, {
				status: 200,
				headers: {
					"X-Goog-Upload-URL": `https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=${id}`,
				},
			});
		}
		if (method === "GET" && url.includes("/v1beta/files/")) {
			const id = url.slice(url.lastIndexOf("/") + 1);
			if (options.failProcessing) return filePayload(id, "FAILED");
			const next = (pollCounts.get(id) ?? 0) + 1;
			pollCounts.set(id, next);
			return filePayload(id, next >= (options.pollsUntilActive ?? 1) ? "ACTIVE" : "PROCESSING");
		}
		if (method === "DELETE" && url.includes("/v1beta/files/")) {
			const id = url.slice(url.lastIndexOf("/") + 1);
			deleted.push({ key, id, url });
			return new Response(null, { status: 200 });
		}
		if (url.endsWith("/decisions")) {
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			decisionCalls.push({ key, body });
			const custom = options.onDecision?.(body, key);
			if (custom) return custom;
			const questions = (body.questions ?? {}) as Record<string, unknown>;
			const answers: Record<string, unknown> = {};
			for (const qKey of Object.keys(questions)) answers[qKey] = { type: "noul", noul: 0.75 };
			return Response.json({ answers, usage: { total_input_tokens: 500, total_output_tokens: 0 } });
		}
		throw new Error(`unexpected fetch: ${method} ${url}`);
	};

	return { fetch, uploadsByKey, deleted, decisionCalls };
}

function smallLimitGeminiJudge(
	fetch: FetchImpl,
	overrides: Partial<ConstructorParameters<typeof NativeJudge>[0]> = {},
): NativeJudge {
	const baseCaps = resolveNativeJudgmentCapabilities(googleDecision2())!;
	return new NativeJudge({
		api: "google-decisions",
		provider: "google",
		model: "gemini-decision-2",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		apiKey: "gem-key",
		fetch,
		pollIntervalMs: 1,
		capabilities: { ...baseCaps, limits: { maxInlineBytes: 700 } },
		...overrides,
	});
}

describe("multimodal media normalization and capability checks", () => {
	test("flattens split fields in canonical order and rejects mixing split fields with ordered media", () => {
		const request: JudgmentRequest = {
			questions: { q: { type: "noul", instructions: "ok?" } },
			images: [{ data: PNG_1X1, mimeType: "image/png" }],
			documents: [{ data: SAMPLE_PDF_B64, mimeType: "application/pdf" }],
			audio: [{ data: SAMPLE_WAV_B64, mimeType: "audio/wav" }],
			videos: [{ data: SAMPLE_MP4_B64, mimeType: "video/mp4" }],
		};
		expect(normalizeJudgmentMedia(request).map(item => item.type)).toEqual(["image", "document", "audio", "video"]);

		expect(() =>
			normalizeJudgmentMedia({
				questions: { q: { type: "noul", instructions: "ok?" } },
				images: [{ data: PNG_1X1, mimeType: "image/png" }],
				media: [{ type: "audio", data: SAMPLE_WAV_B64, mimeType: "audio/wav" }],
			} as unknown as JudgmentRequest),
		).toThrow(AIError.ValidationError);
	});

	test("rejects gs:// and file:// URIs before any network call", () => {
		expect(() =>
			normalizeJudgmentMedia({
				questions: { q: { type: "noul", instructions: "ok?" } },
				documents: [{ uri: "gs://bucket/doc.pdf", mimeType: "application/pdf" }],
			}),
		).toThrow(AIError.ValidationError);
		expect(() =>
			normalizeJudgmentMedia({
				questions: { q: { type: "noul", instructions: "ok?" } },
				audio: [{ uri: "file:///tmp/clip.wav", mimeType: "audio/wav" }],
			}),
		).toThrow(AIError.ValidationError);
	});

	test("disables box questions on Gemini Decision 2 (direct, Stencil, OpenRouter) and Jev 1.13", () => {
		const jev113 = buildModel({ ...getBundledModel("typesafe", "jev-1.14.0"), id: "jev-1.13.0", name: "Jev 1.13" });
		expect(nativeJudgmentSupportsBoxes(googleDecision2())).toBe(false);
		expect(nativeJudgmentSupportsBoxes(getBundledModel("stencil", "gemini-decision-2"))).toBe(false);
		expect(nativeJudgmentSupportsBoxes(openrouterDecision2())).toBe(false);
		expect(nativeJudgmentSupportsBoxes(jev113)).toBe(false);
		expect(nativeJudgmentSupportsBoxes(getBundledModel("typesafe", "jev-1.14.0"))).toBe(true);
	});
});

describe("Gemini Decisions 2 multimodal encoding and Files API lifecycle", () => {
	test("encodes media-only PDF, audio, video, and image inputs with resolution and document processing", async () => {
		const sentBodies: Record<string, unknown>[] = [];
		const fetchStub: FetchImpl = async (_input, init) => {
			sentBodies.push(JSON.parse(String(init?.body)));
			return Response.json({
				answers: { q0: { type: "noul", noul: 0.92, confidence: 0.84 } },
				usage: { total_input_tokens: 1500, total_output_tokens: 0 },
			});
		};

		const judge = createNativeJudge(googleDecision2(), { apiKey: "gem-key", fetch: fetchStub });
		const result = await judge.judge({
			questions: { has_po: { type: "noul", instructions: "Does the invoice have a PO number?" } },
			documents: [
				{
					data: SAMPLE_PDF_B64,
					mimeType: "application/pdf",
					resolution: "high",
					processing: { pages: { start: 1, end: 2 } },
				},
			],
			audio: [{ data: SAMPLE_WAV_B64, mimeType: "audio/wav" }],
			videos: [{ uri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", mimeType: "video/mp4", resolution: "low" }],
			images: [{ data: PNG_1X1, mimeType: "image/png", resolution: "ultra_high" }],
		});

		expect(result.answers.has_po).toEqual({ type: "noul", noul: 0.92 });
		expect(result.usage.output).toBe(0);
		expect(sentBodies[0]).toMatchObject({
			model: "gemini-decision-2",
			input: [
				{ type: "image", mime_type: "image/png", data: PNG_1X1, resolution: "ultra_high" },
				{
					type: "document",
					mime_type: "application/pdf",
					data: SAMPLE_PDF_B64,
					resolution: "high",
					processing: { type: "static", page_options: { start_page: 1, end_page: 2 } },
				},
				{ type: "audio", mime_type: "audio/wav", data: SAMPLE_WAV_B64 },
				{
					type: "video",
					mime_type: "video/mp4",
					uri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
					resolution: "low",
				},
			],
		});
	});

	test("uploads oversized file once across question chunks, polls PROCESSING->ACTIVE, and deletes on completion", async () => {
		const mock = createGeminiFilesMock({ mimeType: "video/mp4", initialState: "PROCESSING", pollsUntilActive: 2 });
		const judge = smallLimitGeminiJudge(mock.fetch, { maxQuestions: 2 });
		const blob = new Blob([new Uint8Array(1024).fill(7)], { type: "video/mp4" });

		const result = await judge.judge({
			videos: [{ blob, mimeType: "video/mp4", filename: "clip.mp4" }],
			questions: {
				a: { type: "noul", instructions: "Q1?" },
				b: { type: "noul", instructions: "Q2?" },
				c: { type: "noul", instructions: "Q3?" },
			},
		});

		expect(result.answers).toEqual({
			a: { type: "noul", noul: 0.75 },
			b: { type: "noul", noul: 0.75 },
			c: { type: "noul", noul: 0.75 },
		});
		expect(mock.uploadsByKey.get("gem-key")).toBe(1);
		expect(mock.decisionCalls).toHaveLength(2);
		expect(mock.deleted).toHaveLength(1);
		expect((mock.decisionCalls[0].body.input as Array<{ uri: string }>)[0].uri).toBe(
			"https://generativelanguage.googleapis.com/v1beta/files/gem-key-1",
		);
	});

	test("deletes uploaded file even when PROCESSING fails and never deletes caller-supplied file URIs", async () => {
		const mock = createGeminiFilesMock({ initialState: "PROCESSING", failProcessing: true });
		const judge = smallLimitGeminiJudge(mock.fetch);

		await expect(
			judge.judge({
				documents: [{ blob: new Blob([new Uint8Array(1024)]), mimeType: "application/pdf" }],
				questions: { q: { type: "noul", instructions: "ok?" } },
			}),
		).rejects.toThrow(GeminiFilesError);
		expect(mock.deleted.map(entry => entry.id)).toEqual(["gem-key-1"]);

		// Caller-owned Gemini Files URI must never be deleted.
		mock.deleted.length = 0;
		await judge.judge({
			documents: [
				{ uri: "https://generativelanguage.googleapis.com/v1beta/files/caller-owned", mimeType: "application/pdf" },
			],
			questions: { q: { type: "noul", instructions: "ok?" } },
		});
		expect(mock.deleted).toEqual([]);
	});

	test("isolates uploaded file URIs per credential during withAuth rotation and shares uploads via explicit session", async () => {
		let attempt = 0;
		const mock = createGeminiFilesMock({
			onDecision(body, key) {
				attempt++;
				expect((body.input as Array<{ uri: string }>)[0].uri).toBe(
					`https://generativelanguage.googleapis.com/v1beta/files/${key}-1`,
				);
				if (attempt === 1) return Response.json({ error: { message: "expired" } }, { status: 401 });
				return undefined;
			},
		});

		let currentKey = "keyA";
		const apiKey = async (ctx: { error: unknown }) => {
			if (ctx.error !== undefined && currentKey === "keyA") currentKey = "keyB";
			return currentKey;
		};
		const judge = smallLimitGeminiJudge(mock.fetch, { apiKey });
		const sharedSession = new JudgmentMediaSession();
		const blob = new Blob([new Uint8Array(1024).fill(9)], { type: "application/pdf" });
		try {
			await judge.judge(
				{
					documents: [{ blob, mimeType: "application/pdf" }],
					questions: { q: { type: "noul", instructions: "1?" } },
				},
				{ mediaSession: sharedSession },
			);
			await judge.judge(
				{
					documents: [{ blob, mimeType: "application/pdf" }],
					questions: { q: { type: "noul", instructions: "2?" } },
				},
				{ mediaSession: sharedSession },
			);
			expect(mock.uploadsByKey.get("keyA")).toBe(1);
			expect(mock.uploadsByKey.get("keyB")).toBe(1);
			expect(mock.deleted).toEqual([]);
		} finally {
			await sharedSession.dispose();
		}
		expect(mock.deleted.map(entry => `${entry.key}:${entry.id}`).sort()).toEqual(["keyA:keyA-1", "keyB:keyB-1"]);
	});
});

describe("OpenRouter Decisions, Cloudflare Clef Omni, OpenAI Decisions, and TextJudge", () => {
	test("encodes OpenRouter Decisions image_url, input_audio, video_url, and file parts", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchStub: FetchImpl = async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			return Response.json({
				answers: { ok: { type: "noul", noul: 0.9 } },
				usage: { input_tokens: 10, output_tokens: 0 },
			});
		};
		const judge = createNativeJudge(openrouterDecision2(), { apiKey: "or-key", fetch: fetchStub });
		await judge.judge({
			questions: { ok: { type: "noul", instructions: "ok?" } },
			images: [{ uri: "https://example.org/a.png", mimeType: "image/png", detail: "high" }],
			audio: [{ data: SAMPLE_WAV_B64, mimeType: "audio/wav" }],
			videos: [{ uri: "https://example.org/v.mp4", mimeType: "video/mp4" }],
			documents: [{ data: SAMPLE_PDF_B64, mimeType: "application/pdf", filename: "doc.pdf" }],
		});

		expect(bodies[0].state).toEqual([
			{ type: "image_url", image_url: { url: "https://example.org/a.png", detail: "high" } },
			{ type: "file", file: { file_data: `data:application/pdf;base64,${SAMPLE_PDF_B64}`, filename: "doc.pdf" } },
			{ type: "input_audio", input_audio: { data: SAMPLE_WAV_B64, format: "wav" } },
			{ type: "video_url", video_url: { url: "https://example.org/v.mp4" } },
		]);
	});

	test("encodes Cloudflare Clef Omni top-level images/audio/videos arrays and enforces combined audio+video cap", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchStub: FetchImpl = async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			return Response.json({
				result: { answers: { ok: { type: "noul", noul: 0.6 } }, usage: { input_tokens: 20, output_tokens: 0 } },
			});
		};
		const judge = createNativeJudge(clefOmni(), {
			apiKey: JSON.stringify({ token: "cf-tok", accountId: "acct-1" }),
			fetch: fetchStub,
		});
		await judge.judge({
			state: "inspect",
			questions: { ok: { type: "noul", instructions: "ok?" } },
			images: [{ data: PNG_1X1, mimeType: "image/png" }],
			audio: [{ data: SAMPLE_WAV_B64, mimeType: "audio/wav" }],
			videos: [{ data: SAMPLE_MP4_B64, mimeType: "video/mp4" }],
		});
		expect(bodies[0]).toMatchObject({
			images: [`data:image/png;base64,${PNG_1X1}`],
			audio: [`data:audio/wav;base64,${SAMPLE_WAV_B64}`],
			videos: [`data:video/mp4;base64,${SAMPLE_MP4_B64}`],
		});

		await expect(
			judge.judge({
				state: "inspect",
				questions: { ok: { type: "noul", instructions: "ok?" } },
				audio: [
					{ blob: new Blob([new Uint8Array(8 * 1024 * 1024)], { type: "audio/wav" }), mimeType: "audio/wav" },
				],
				videos: [
					{ blob: new Blob([new Uint8Array(9 * 1024 * 1024)], { type: "video/mp4" }), mimeType: "video/mp4" },
				],
			}),
		).rejects.toThrow(/combined audio and video bytes/);
		expect(bodies).toHaveLength(1);
	});

	test("TextJudge forwards inline audio when backend supportsAudio and rejects unsupported PDFs", async () => {
		const seen: TextPrompt[] = [];
		const backend: TextBackend = {
			api: "google-generative-ai",
			provider: "google",
			model: "gemini-audio-chat",
			supportsImages: true,
			supportsAudio: true,
			async complete(prompt) {
				seen.push(prompt);
				return { text: "yes" };
			},
		};
		const judge = new TextJudge(backend);
		const result = await judge.judge({
			questions: { speech: { type: "noul", instructions: "Is speech audible?" } },
			audio: [{ data: SAMPLE_WAV_B64, mimeType: "audio/wav" }],
		});
		expect(result.answers.speech).toEqual({ type: "noul", noul: 1 });
		expect(seen[0].media).toEqual([{ type: "audio", kind: "inline", mimeType: "audio/wav", data: SAMPLE_WAV_B64 }]);

		await expect(
			judge.judge({
				questions: { signed: { type: "noul", instructions: "Signed?" } },
				documents: [{ data: SAMPLE_PDF_B64, mimeType: "application/pdf" }],
			}),
		).rejects.toThrow(/does not support document inputs/);
	});

	test("enforces strict mutual exclusion for empty media arrays, chat audio MIME allowlists, grouped ordering, and capability constraints", async () => {
		expect(() =>
			normalizeJudgmentMedia({
				state: "Inspect",
				questions: { q: { type: "noul", instructions: "ok?" } },
				media: [],
				audio: [{ data: SAMPLE_WAV_B64, mimeType: "audio/wav" }],
			} as unknown as JudgmentRequest),
		).toThrow(/not both/);

		const chatAudioModel = buildModel({
			id: "gpt-audio-chat",
			name: "GPT Audio Chat",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: false,
			input: ["text", "image", "audio"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		});
		const chatCaps = resolveChatJudgmentCapabilities(chatAudioModel);
		expect(chatCaps.modalities.audio?.mimeTypes).toContain("audio/wav");
		expect(chatCaps.modalities.audio?.mimeTypes).not.toContain("audio/flac");
		expect(() =>
			planJudgmentRequest(
				"openai/gpt-audio-chat",
				{ state: "Listen", questions: { q: { type: "noul", instructions: "Speech?" } } },
				[{ type: "audio", data: SAMPLE_WAV_B64, mimeType: "audio/flac" }],
				chatCaps,
			),
		).toThrow(/does not accept audio\/flac/);

		const neverFetch: FetchImpl = async () => new Response("unexpected", { status: 500 });
		const omniJudge = createNativeJudge(clefOmni(), {
			apiKey: JSON.stringify({ token: "cf-tok", accountId: "acct-1" }),
			fetch: neverFetch,
		});
		await expect(
			omniJudge.judge({
				state: "Inspect",
				questions: { ok: { type: "noul", instructions: "ok?" } },
				media: [
					{ type: "image", data: PNG_1X1, mimeType: "image/png" },
					{ type: "audio", data: SAMPLE_WAV_B64, mimeType: "audio/wav" },
				],
			}),
		).rejects.toThrow(/cross-modality ordering/);

		const jevJudge = createNativeJudge(getBundledModel("typesafe", "jev-1.14.0"), {
			apiKey: "ts-key",
			fetch: neverFetch,
		});
		await expect(
			jevJudge.judge({
				state: "Inspect",
				questions: { ok: { type: "noul", instructions: "ok?" } },
				images: [
					{ blob: new Blob([Buffer.from(PNG_1X1, "base64")], { type: "image/png" }), mimeType: "image/png" },
				],
			}),
		).rejects.toThrow(/at least 78400 pixels/);

		const mock = createGeminiFilesMock();
		const capJudge = smallLimitGeminiJudge(mock.fetch, {
			capabilities: { ...resolveNativeJudgmentCapabilities(googleDecision2())!, maxQuestions: 1 },
		});
		await capJudge.judge({
			state: "Check",
			questions: { a: { type: "noul", instructions: "a?" }, b: { type: "noul", instructions: "b?" } },
		});
		expect(mock.decisionCalls.map(c => Object.keys(c.body.questions as Record<string, unknown>).length)).toEqual([
			1, 1,
		]);

		const gatewayCalls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
		const gwJudge = createNativeJudge(
			{ ...googleDecision2(), transport: "pi-native" as const, baseUrl: "https://gateway.example.test" },
			{
				apiKey: "gw-token",
				fetch: async (input, init) => {
					gatewayCalls.push({
						url: urlOf(input),
						auth: new Headers(init?.headers).get("authorization"),
						body: JSON.parse(String(init?.body)),
					});
					return Response.json({
						model: "google/gemini-decision-2",
						answers: { ok: { type: "noul", noul: 0.9 } },
						usage: { input_tokens: 15, output_tokens: 0 },
					});
				},
			},
		);
		const gwResult = await gwJudge.judge({
			documents: [{ data: SAMPLE_PDF_B64, mimeType: "application/pdf" }],
			questions: { ok: { type: "noul", instructions: "ok?" } },
		});
		expect(gwResult.answers.ok).toEqual({ type: "noul", noul: 0.9 });
		expect(gatewayCalls[0]).toMatchObject({
			url: "https://gateway.example.test/v1/systemone",
			auth: "Bearer gw-token",
			body: { model: "google/gemini-decision-2" },
		});
	});

	test("JudgmentMediaSession isolates per-consumer abort and drains in-flight uploads before dispose deletes files", async () => {
		const uploadGate = Promise.withResolvers<void>();
		const mock = createGeminiFilesMock({ finalizeGate: uploadGate.promise });
		const session = new JudgmentMediaSession();
		const blob = new Blob([new Uint8Array(1024).fill(3)], { type: "application/pdf" });
		const plan = {
			items: [
				{
					item: { type: "document" as const, blob, mimeType: "application/pdf" },
					decodedBytes: 1024,
					requiresUpload: true,
				},
			],
			requiresUpload: true,
		};
		const ctxBase = {
			uploadMode: "google-files" as const,
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			apiKey: "k",
			fetch: mock.fetch,
		};
		const c1 = new AbortController();
		const p1 = session.prepare(plan, { ...ctxBase, signal: c1.signal });
		const p2 = session.prepare(plan, { ...ctxBase, signal: new AbortController().signal });

		c1.abort(new Error("consumer 1 cancelled"));
		await expect(p1).rejects.toThrow(/consumer 1 cancelled/);

		uploadGate.resolve();
		const res2 = await p2;
		expect(res2[0]).toMatchObject({ kind: "uri", uri: "https://generativelanguage.googleapis.com/v1beta/files/k-1" });
		expect(mock.uploadsByKey.get("k")).toBe(1);

		await session.dispose();
		expect(mock.deleted.map(entry => entry.id)).toEqual(["k-1"]);
	});
});
