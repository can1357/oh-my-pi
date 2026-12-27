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

function googleDecision2() {
	return getBundledModel("google", "gemini-decision-2");
}

function clefOmni() {
	return getBundledModel("cloudflare-workers-ai", "@cf/cloudflare/clef-omni");
}

function openrouterDecision2() {
	return buildModel({
		id: "google/gemini-decision-2",
		name: "Gemini Decision 2",
		api: "openrouter-decisions",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/alpha",
		reasoning: false,
		input: ["text", "image", "audio", "video", "document"],
		cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: null,
		supportsTools: false,
		kind: "judge",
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
		const normalized = normalizeJudgmentMedia(request);
		expect(normalized.map(item => item.type)).toEqual(["image", "document", "audio", "video"]);

		expect(() =>
			normalizeJudgmentMedia({
				questions: { q: { type: "noul", instructions: "ok?" } },
				images: [{ data: PNG_1X1, mimeType: "image/png" }],
				media: [{ type: "audio", data: SAMPLE_WAV_B64, mimeType: "audio/wav" }],
			}),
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
		const stencilG2 = getBundledModel("stencil", "gemini-decision-2");
		const jev113 = buildModel({
			id: "jev-1.13.0",
			name: "Jev 1.13",
			api: "typesafe",
			provider: "typesafe",
			baseUrl: "https://api.typesafe.ai",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_000,
			maxTokens: null,
			supportsTools: false,
			kind: "judge",
		});
		const jev114 = getBundledModel("typesafe", "jev-1.14.0");
		expect(nativeJudgmentSupportsBoxes(googleDecision2())).toBe(false);
		expect(nativeJudgmentSupportsBoxes(stencilG2)).toBe(false);
		expect(nativeJudgmentSupportsBoxes(openrouterDecision2())).toBe(false);
		expect(nativeJudgmentSupportsBoxes(jev113)).toBe(false);
		expect(nativeJudgmentSupportsBoxes(jev114)).toBe(true);
	});
});

describe("Gemini Decisions 2 multimodal encoding and Files API lifecycle", () => {
	test("encodes media-only PDF, audio, video, and image inputs with resolution and document processing", async () => {
		const sentBodies: Record<string, unknown>[] = [];
		const fetchStub: FetchImpl = async (_input, init) => {
			sentBodies.push(JSON.parse(String(init?.body)));
			return new Response(
				JSON.stringify({
					answers: {
						q0: { type: "noul", noul: 0.92, confidence: 0.84 },
					},
					usage: { total_input_tokens: 1500, total_output_tokens: 0 },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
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
		expect(sentBodies).toHaveLength(1);
		// Media-only request omits any text block and follows canonical split order: images, documents, audio, videos.
		expect(sentBodies[0].model).toBe("gemini-decision-2");
		expect(sentBodies[0].input).toEqual([
			{ type: "image", mime_type: "image/png", data: PNG_1X1, resolution: "ultra_high" },
			{
				type: "document",
				mime_type: "application/pdf",
				data: SAMPLE_PDF_B64,
				resolution: "high",
				processing: { pages: { start: 1, end: 2 } },
			},
			{ type: "audio", mime_type: "audio/wav", data: SAMPLE_WAV_B64 },
			{
				type: "video",
				mime_type: "video/mp4",
				uri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
				resolution: "low",
			},
		]);
	});

	test("uploads oversized file once across question chunks, polls PROCESSING->ACTIVE, and deletes on completion", async () => {
		const calls: Array<{ method: string; url: string; apiKey: string | null }> = [];
		let pollCount = 0;

		const fetchStub: FetchImpl = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			calls.push({ method, url, apiKey: headers.get("x-goog-api-key") });

			if (url.includes("/upload/v1beta/files")) {
				return new Response(null, {
					status: 200,
					headers: { "X-Goog-Upload-URL": "https://generativelanguage.googleapis.com/upload/session-1" },
				});
			}
			if (url === "https://generativelanguage.googleapis.com/upload/session-1") {
				return new Response(
					JSON.stringify({
						file: {
							name: "files/vid123",
							uri: "https://generativelanguage.googleapis.com/v1beta/files/vid123",
							mimeType: "video/mp4",
							state: "PROCESSING",
							expirationTime: "2027-01-01T00:00:00Z",
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (method === "GET" && url === "https://generativelanguage.googleapis.com/v1beta/files/vid123") {
				pollCount++;
				return new Response(
					JSON.stringify({
						file: {
							name: "files/vid123",
							uri: "https://generativelanguage.googleapis.com/v1beta/files/vid123",
							mimeType: "video/mp4",
							state: pollCount >= 2 ? "ACTIVE" : "PROCESSING",
							expirationTime: "2027-01-01T00:00:00Z",
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (method === "DELETE" && url === "https://generativelanguage.googleapis.com/v1beta/files/vid123") {
				return new Response(null, { status: 200 });
			}
			if (url.endsWith("/decisions")) {
				const body = JSON.parse(String(init?.body)) as {
					input: Array<{ uri?: string }>;
					questions: Record<string, unknown>;
				};
				expect(body.input[0].uri).toBe("https://generativelanguage.googleapis.com/v1beta/files/vid123");
				const answers: Record<string, unknown> = {};
				for (const key of Object.keys(body.questions)) answers[key] = { type: "noul", noul: 0.75 };
				return new Response(
					JSON.stringify({ answers, usage: { total_input_tokens: 500, total_output_tokens: 0 } }),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			throw new Error(`unexpected fetch: ${method} ${url}`);
		};

		const baseCaps = resolveNativeJudgmentCapabilities(googleDecision2())!;
		// Inject a small inline limit so a 1 KiB Blob triggers Files API upload without allocating 100 MB in tests.
		const smallLimitCaps = {
			...baseCaps,
			limits: { maxInlineBytes: 700 },
		};
		const judge = new NativeJudge({
			api: "google-decisions",
			provider: "google",
			model: "gemini-decision-2",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			apiKey: "gem-key",
			fetch: fetchStub,
			maxQuestions: 2,
			capabilities: smallLimitCaps,
			pollIntervalMs: 1,
		});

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
		expect(calls.filter(c => c.url.includes("/upload/v1beta/files"))).toHaveLength(1);
		expect(calls.filter(c => c.url.endsWith("/decisions"))).toHaveLength(2);
		expect(calls.filter(c => c.method === "DELETE")).toHaveLength(1);
	});

	test("deletes uploaded file even when PROCESSING fails and never deletes caller-supplied file URIs", async () => {
		const deleted: string[] = [];
		const fetchStub: FetchImpl = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			if (url.includes("/upload/v1beta/files")) {
				return new Response(null, {
					status: 200,
					headers: { "X-Goog-Upload-URL": "https://generativelanguage.googleapis.com/upload/fail-1" },
				});
			}
			if (url === "https://generativelanguage.googleapis.com/upload/fail-1") {
				return new Response(
					JSON.stringify({
						file: {
							name: "files/failed-file",
							uri: "https://generativelanguage.googleapis.com/v1beta/files/failed-file",
							mimeType: "application/pdf",
							state: "PROCESSING",
							expirationTime: "2027-01-01T00:00:00Z",
						},
					}),
					{ status: 200 },
				);
			}
			if (method === "GET" && url.endsWith("/files/failed-file")) {
				return new Response(
					JSON.stringify({
						file: {
							name: "files/failed-file",
							uri: "https://generativelanguage.googleapis.com/v1beta/files/failed-file",
							mimeType: "application/pdf",
							state: "FAILED",
							expirationTime: "2027-01-01T00:00:00Z",
						},
					}),
					{ status: 200 },
				);
			}
			if (method === "DELETE") {
				deleted.push(url);
				return new Response(null, { status: 200 });
			}
			if (url.endsWith("/decisions")) {
				return new Response(
					JSON.stringify({
						answers: { q0: { type: "noul", noul: 0.5 } },
						usage: { total_input_tokens: 10, total_output_tokens: 0 },
					}),
					{ status: 200 },
				);
			}
			throw new Error(`unexpected ${method} ${url}`);
		};

		const baseCaps = resolveNativeJudgmentCapabilities(googleDecision2())!;
		const judge = new NativeJudge({
			api: "google-decisions",
			provider: "google",
			model: "gemini-decision-2",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			apiKey: "gem-key",
			fetch: fetchStub,
			capabilities: { ...baseCaps, limits: { maxInlineBytes: 700 } },
			pollIntervalMs: 1,
		});

		await expect(
			judge.judge({
				documents: [{ blob: new Blob([new Uint8Array(1024)]), mimeType: "application/pdf" }],
				questions: { q: { type: "noul", instructions: "ok?" } },
			}),
		).rejects.toThrow(GeminiFilesError);
		expect(deleted).toEqual(["https://generativelanguage.googleapis.com/v1beta/files/failed-file"]);

		// Caller-owned Gemini Files URI must never be deleted.
		deleted.length = 0;
		await judge.judge({
			documents: [
				{ uri: "https://generativelanguage.googleapis.com/v1beta/files/caller-owned", mimeType: "application/pdf" },
			],
			questions: { q: { type: "noul", instructions: "ok?" } },
		});
		expect(deleted).toEqual([]);
	});

	test("isolates uploaded file URIs per credential during withAuth rotation and shares uploads via explicit session", async () => {
		const uploadsByKey = new Map<string, number>();
		const deletedKeys: string[] = [];
		let decisionAttempt = 0;

		const fetchStub: FetchImpl = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			const key = headers.get("x-goog-api-key") ?? "";

			if (url.includes("/upload/v1beta/files")) {
				uploadsByKey.set(key, (uploadsByKey.get(key) ?? 0) + 1);
				return new Response(null, {
					status: 200,
					headers: { "X-Goog-Upload-URL": `https://generativelanguage.googleapis.com/upload/${key}` },
				});
			}
			if (url.startsWith("https://generativelanguage.googleapis.com/upload/")) {
				const keyTag = url.slice(url.lastIndexOf("/") + 1);
				return new Response(
					JSON.stringify({
						file: {
							name: `files/${keyTag}-1`,
							uri: `https://generativelanguage.googleapis.com/v1beta/files/${keyTag}-1`,
							mimeType: "application/pdf",
							state: "ACTIVE",
							expirationTime: "2027-01-01T00:00:00Z",
						},
					}),
					{ status: 200 },
				);
			}
			if (method === "DELETE") {
				deletedKeys.push(`${key}:${url.slice(url.lastIndexOf("/") + 1)}`);
				return new Response(null, { status: 200 });
			}
			if (url.endsWith("/decisions")) {
				decisionAttempt++;
				const body = JSON.parse(String(init?.body)) as { input: Array<{ uri: string }> };
				expect(body.input[0].uri).toBe(`https://generativelanguage.googleapis.com/v1beta/files/${key}-1`);
				if (decisionAttempt === 1) {
					return new Response(JSON.stringify({ error: { message: "expired" } }), { status: 401 });
				}
				return new Response(
					JSON.stringify({
						answers: { q0: { type: "noul", noul: 0.8 } },
						usage: { total_input_tokens: 100, total_output_tokens: 0 },
					}),
					{ status: 200 },
				);
			}
			throw new Error(`unexpected ${method} ${url}`);
		};

		let currentKey = "keyA";
		const apiKey = async (ctx: { error: unknown }) => {
			if (ctx.error !== undefined && currentKey === "keyA") {
				currentKey = "keyB";
			}
			return currentKey;
		};
		const baseCaps = resolveNativeJudgmentCapabilities(googleDecision2())!;
		const judge = new NativeJudge({
			api: "google-decisions",
			provider: "google",
			model: "gemini-decision-2",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			apiKey,
			fetch: fetchStub,
			capabilities: { ...baseCaps, limits: { maxInlineBytes: 700 } },
		});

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
			// Second call with same keyB reuses keyB's uploaded file without a third upload.
			await judge.judge(
				{
					documents: [{ blob, mimeType: "application/pdf" }],
					questions: { q: { type: "noul", instructions: "2?" } },
				},
				{ mediaSession: sharedSession },
			);
			expect(uploadsByKey.get("keyA")).toBe(1);
			expect(uploadsByKey.get("keyB")).toBe(1);
			expect(deletedKeys).toEqual([]);
		} finally {
			await sharedSession.dispose();
		}
		expect(deletedKeys.sort()).toEqual(["keyA:keyA-1", "keyB:keyB-1"]);
	});
});

describe("OpenRouter Decisions, Cloudflare Clef Omni, OpenAI Decisions, and TextJudge", () => {
	test("encodes OpenRouter Decisions image_url, input_audio, video_url, and file parts", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchStub: FetchImpl = async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			return new Response(
				JSON.stringify({
					answers: { ok: { type: "noul", noul: 0.9 } },
					usage: { input_tokens: 10, output_tokens: 0 },
				}),
				{ status: 200 },
			);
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
			return new Response(
				JSON.stringify({
					result: { answers: { ok: { type: "noul", noul: 0.6 } }, usage: { input_tokens: 20, output_tokens: 0 } },
				}),
				{ status: 200 },
			);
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
		expect(bodies[0].images).toEqual([`data:image/png;base64,${PNG_1X1}`]);
		expect(bodies[0].audio).toEqual([`data:audio/wav;base64,${SAMPLE_WAV_B64}`]);
		expect(bodies[0].videos).toEqual([`data:video/mp4;base64,${SAMPLE_MP4_B64}`]);

		// Exceeding combined 16 MiB audio+video cap rejects before fetch.
		const bigAudio = new Blob([new Uint8Array(8 * 1024 * 1024)], { type: "audio/wav" });
		const bigVideo = new Blob([new Uint8Array(9 * 1024 * 1024)], { type: "video/mp4" });
		await expect(
			judge.judge({
				state: "inspect",
				questions: { ok: { type: "noul", instructions: "ok?" } },
				audio: [{ blob: bigAudio, mimeType: "audio/wav" }],
				videos: [{ blob: bigVideo, mimeType: "video/mp4" }],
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
		// Empty media array combined with populated split fields must throw rather than drop audio.
		expect(() =>
			normalizeJudgmentMedia({
				state: "Inspect",
				questions: { q: { type: "noul", instructions: "ok?" } },
				media: [],
				audio: [{ data: SAMPLE_WAV_B64, mimeType: "audio/wav" }],
			} as unknown as JudgmentRequest),
		).toThrow(/not both/);

		// openai-completions chat fallback must reject FLAC audio instead of silently omitting it.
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

		// Workers AI groups by modality and rejects interleaved ordered cross-modality media.
		const omniJudge = createNativeJudge(clefOmni(), {
			apiKey: JSON.stringify({ token: "cf-tok", accountId: "acct-1" }),
			fetch: async () => new Response("should not be called", { status: 500 }),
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

		// Blob images enforce pixel/side bounds just like base64 images.
		const jev = getBundledModel("typesafe", "jev-1.14.0");
		const jevJudge = createNativeJudge(jev, {
			apiKey: "ts-key",
			fetch: async () => new Response("should not be called", { status: 500 }),
		});
		const tinyPngBlob = new Blob([Buffer.from(PNG_1X1, "base64")], { type: "image/png" });
		await expect(
			jevJudge.judge({
				state: "Inspect",
				questions: { ok: { type: "noul", instructions: "ok?" } },
				images: [{ blob: tinyPngBlob, mimeType: "image/png" }],
			}),
		).rejects.toThrow(/at least 78400 pixels/);

		// Explicit capabilities.maxQuestions drives chunking even when constructor maxQuestions is omitted.
		const chunkSizes: number[] = [];
		const baseCaps = resolveNativeJudgmentCapabilities(googleDecision2())!;
		const capJudge = new NativeJudge({
			api: "google-decisions",
			provider: "google",
			model: "gemini-decision-2",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			apiKey: "g-key",
			capabilities: { ...baseCaps, maxQuestions: 1 },
			fetch: async (_input, init) => {
				const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
				chunkSizes.push(Object.keys(body.questions).length);
				return new Response(
					JSON.stringify({ answers: { q0: { type: "noul", noul: 0.5 } }, usage: { total_input_tokens: 5 } }),
					{ status: 200 },
				);
			},
		});
		await capJudge.judge({
			state: "Check",
			questions: {
				a: { type: "noul", instructions: "a?" },
				b: { type: "noul", instructions: "b?" },
			},
		});
		expect(chunkSizes).toEqual([1, 1]);

		// pi-native gateway judgment models route to /v1/systemone with provider-qualified model id.
		const gatewayCalls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
		const piNativeG2 = {
			...googleDecision2(),
			transport: "pi-native" as const,
			baseUrl: "https://gateway.example.test",
		};
		const gwJudge = createNativeJudge(piNativeG2, {
			apiKey: "gw-token",
			fetch: async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const headers = new Headers(init?.headers);
				gatewayCalls.push({
					url,
					auth: headers.get("authorization"),
					body: JSON.parse(String(init?.body)),
				});
				return new Response(
					JSON.stringify({
						model: "google/gemini-decision-2",
						answers: { ok: { type: "noul", noul: 0.9 } },
						usage: { input_tokens: 15, output_tokens: 0 },
					}),
					{ status: 200 },
				);
			},
		});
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
		const deleted: string[] = [];
		const uploadGate = Promise.withResolvers<void>();
		let uploadsStarted = 0;

		const fetchStub: FetchImpl = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			if (method === "POST" && url.includes("upload_id=")) {
				await uploadGate.promise;
				const id = url.slice(url.indexOf("upload_id=") + "upload_id=".length);
				return new Response(
					JSON.stringify({
						file: {
							name: `files/${id}`,
							uri: `https://generativelanguage.googleapis.com/v1beta/files/${id}`,
							mimeType: "application/pdf",
							state: "ACTIVE",
							expirationTime: "2027-01-01T00:00:00Z",
						},
					}),
					{ status: 200 },
				);
			}
			if (method === "POST" && url.includes("/upload/v1beta/files")) {
				uploadsStarted++;
				return new Response(null, {
					status: 200,
					headers: {
						"X-Goog-Upload-URL": `https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=u${uploadsStarted}`,
					},
				});
			}
			if (method === "DELETE") {
				deleted.push(url.slice(url.lastIndexOf("/") + 1));
				return new Response(null, { status: 200 });
			}
			throw new Error(`unexpected ${method} ${url}`);
		};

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
		const c1 = new AbortController();
		const c2 = new AbortController();
		const p1 = session.prepare(plan, {
			uploadMode: "google-files",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			apiKey: "k",
			fetch: fetchStub,
			signal: c1.signal,
		});
		const p2 = session.prepare(plan, {
			uploadMode: "google-files",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			apiKey: "k",
			fetch: fetchStub,
			signal: c2.signal,
		});

		// Aborting first consumer rejects p1 without aborting shared upload for p2.
		c1.abort(new Error("consumer 1 cancelled"));
		await expect(p1).rejects.toThrow(/consumer 1 cancelled/);

		uploadGate.resolve();
		const res2 = await p2;
		expect(res2[0]).toMatchObject({ kind: "uri", uri: "https://generativelanguage.googleapis.com/v1beta/files/u1" });
		expect(uploadsStarted).toBe(1);

		await session.dispose();
		expect(deleted).toEqual(["u1"]);
	});
});
