import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, ApiKeyResolver, completeSimple, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import type { FetchImpl } from "@oh-my-pi/pi-coding-agent/blob-broker/uploader-runtime";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	askVideoQuestion,
	resolveVideoQuestionModel,
	splitYouTubeQuestionTarget,
	type VideoQuestionSource,
	withVideoQuestionDeadline,
} from "@oh-my-pi/pi-coding-agent/utils/video-question";
import { VideoError } from "@oh-my-pi/pi-coding-agent/utils/video";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function gemini(provider: string, api: Api, baseUrl: string, spec: Partial<ModelSpec<Api>> = {}): Model<Api> {
	return buildModel({
		id: "gemini-3.8-flash",
		name: "Gemini 3.8 Flash",
		api,
		provider,
		baseUrl,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.75, output: 3.75, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		...spec,
	});
}

const vertex = gemini("google-vertex", "google-vertex", "https://aiplatform.googleapis.com");
const aiStudio = gemini("google", "google-generative-ai", "https://generativelanguage.googleapis.com/v1beta");
const claudeOnVertex = buildModel({
	id: "claude-opus-5-5",
	name: "Claude Opus 5.5",
	api: "google-vertex",
	provider: "google-vertex",
	baseUrl: "https://aiplatform.googleapis.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 5, output: 25, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});
const geminiOnOpenRouter = gemini("openrouter", "openai-completions", "https://openrouter.ai/api/v1");

function session(
	models: Model<Api>[],
	roles: Record<string, string> = {},
	resolver: ApiKeyResolver = async () => "test-key",
): ToolSession {
	const settings = Settings.isolated({});
	for (const [role, selector] of Object.entries(roles)) settings.setModelRole(role, selector);
	const active = claudeOnVertex;
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModel: () => active,
		getActiveModelString: () => `${active.provider}/${active.id}`,
		settings,
		modelRegistry: {
			getAvailable: () => models,
			getAvailableForProviders: (providers: Set<string>) => models.filter(model => providers.has(model.provider)),
			resolver: () => resolver,
		} as unknown as NonNullable<ToolSession["modelRegistry"]>,
	} as ToolSession;
}

/** A session journal that keeps each model-usage entry it is handed. */
function usageLedger(entries: unknown[]): ToolSession["sessionManager"] {
	return {
		appendModelUsage: (entry: unknown) => {
			entries.push(entry);
		},
		getSessionId: () => "session-1",
		getLeafId: () => null,
	} as unknown as ToolSession["sessionManager"];
}

interface RecordedCall {
	payload: unknown;
	options: { reasoning?: unknown };
}

/** A `completeSimple` stand-in that builds `payload`, runs the caller's `onPayload` on it, and answers `text`. */
function completion(payload: () => unknown, text = "A cat walks across at 00:03.", runOnPayload = true) {
	const calls: RecordedCall[] = [];
	const fn = (async (model: Model<Api>, _context: unknown, options: Record<string, unknown>) => {
		const built = payload();
		const onPayload = options.onPayload as ((payload: unknown, model: Model<Api>) => unknown) | undefined;
		if (runOnPayload) await onPayload?.(built, model);
		calls.push({ payload: built, options: options as RecordedCall["options"] });
		return {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
			content: [{ type: "text", text }],
		};
	}) as unknown as typeof completeSimple;
	return { calls, fn };
}

interface GeminiPayload {
	contents: { role: string; parts: unknown[] }[];
}

const geminiPayload = (): GeminiPayload => ({ contents: [{ role: "user", parts: [{ text: "q" }] }] });

describe("splitYouTubeQuestionTarget", () => {
	it("peels q from watch, youtu.be and shorts URLs and keeps the video id canonical", () => {
		for (const target of [
			"https://www.youtube.com/watch?v=jNQXAC9IVRw&q=what%20animal",
			"https://youtu.be/jNQXAC9IVRw?q=what%20animal",
			"https://youtube.com/shorts/jNQXAC9IVRw?q=what%20animal",
			"https://m.youtube.com/watch?q=what%20animal&v=jNQXAC9IVRw&list=PL1",
			// Scheme-less `www.` URLs `read` fetches over https.
			"www.youtube.com/watch?v=jNQXAC9IVRw&q=what%20animal",
		]) {
			expect(splitYouTubeQuestionTarget(target)).toEqual({
				question: "what animal",
				source: { kind: "youtube", url: "https://www.youtube.com/watch?v=jNQXAC9IVRw", videoId: "jNQXAC9IVRw" },
			});
		}
	});

	it("maps t=/start= and end= onto the clip window", () => {
		expect(splitYouTubeQuestionTarget("https://youtu.be/jNQXAC9IVRw?t=1m30s&end=150&q=x")?.source.range).toEqual({
			kind: "range",
			start: 90,
			end: 150,
			raw: "90s-150s",
		});
		expect(splitYouTubeQuestionTarget("https://www.youtube.com/watch?v=jNQXAC9IVRw&t=42&q=x")?.source.range).toEqual({
			kind: "range",
			start: 42,
			end: undefined,
			raw: "42s-",
		});
	});

	it("leaves non-video URLs and question-free video URLs to the fetcher", () => {
		expect(splitYouTubeQuestionTarget("https://www.youtube.com/watch?v=jNQXAC9IVRw")).toBeNull();
		expect(splitYouTubeQuestionTarget("https://www.youtube.com/results?search_query=x&q=y")).toBeNull();
		expect(splitYouTubeQuestionTarget("https://example.com/watch?v=jNQXAC9IVRw&q=y")).toBeNull();
	});
});

describe("resolveVideoQuestionModel", () => {
	it("skips role models a video part cannot reach and prefers the active provider", () => {
		const resolved = resolveVideoQuestionModel(
			session([claudeOnVertex, aiStudio, vertex], { vision: "google-vertex/claude-opus-5-5" }),
		);
		expect(`${resolved.model.provider}/${resolved.model.id}`).toBe("google-vertex/gemini-3.8-flash");
	});

	it("honors an explicit video role", () => {
		const resolved = resolveVideoQuestionModel(session([vertex, aiStudio], { video: "google/gemini-3.8-flash" }));
		expect(resolved.model.provider).toBe("google");
		expect(resolved.selectedPattern).toBe("@video");
	});

	it("falls through an unavailable first entry of an ordered video role to the next one", () => {
		const resolved = resolveVideoQuestionModel(
			session([vertex, aiStudio], { video: "google/gemini-missing,google/gemini-3.8-flash" }),
		);
		expect(`${resolved.model.provider}/${resolved.model.id}`).toBe("google/gemini-3.8-flash");
		expect(resolved.selectedPattern).toBe("@video");
	});

	it("refuses when no Gemini model is reachable on a Google wire", () => {
		expect(() => resolveVideoQuestionModel(session([claudeOnVertex]))).toThrow("No video-capable model is available");
		expect(() => resolveVideoQuestionModel(session([geminiOnOpenRouter]))).toThrow(
			"No video-capable model is available",
		);
	});

	it("never picks an OpenCode Zen Gemini, whose proxy may drop the video, even as the video role", () => {
		const zen = gemini("opencode-zen", "google-generative-ai", "https://opencode.ai/zen/v1");
		expect(() => resolveVideoQuestionModel(session([zen], { video: "opencode-zen/gemini-3.8-flash" }))).toThrow(
			"No video-capable model is available",
		);
		const resolved = resolveVideoQuestionModel(session([zen, aiStudio], { video: "opencode-zen/gemini-3.8-flash" }));
		expect(resolved.model.provider).toBe("google");
	});

	it("never picks a video model on a wire the generateContent video part does not fit", () => {
		const ultra = gemini(
			"google-ai-ultra",
			"google-interactions",
			"https://generativelanguage.googleapis.com/v1beta",
		);
		const completions = gemini("opencode-go", "openai-completions", "https://opencode.ai/zen/go/v1", {
			id: "glm-5.3-flash",
			name: "GLM 5.3 Flash",
			input: ["text", "image", "video"],
		});
		for (const model of [ultra, completions]) {
			expect(model.input).toContain("video");
			expect(() => resolveVideoQuestionModel(session([model]))).toThrow("No video-capable model is available");
		}
	});
});

describe("askVideoQuestion", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "video-question-"));
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	const youtube = (range?: { start: number; end: number | undefined }): VideoQuestionSource => ({
		kind: "youtube",
		url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
		videoId: "jNQXAC9IVRw",
		...(range && { range: { kind: "range", ...range, raw: "" } }),
	});

	it("puts a YouTube clip ahead of the question in the Vertex turn, with a real thinking level", async () => {
		const stub = completion(geminiPayload);
		const result = await askVideoQuestion(
			session([vertex]),
			{ model: vertex, selectedPattern: undefined },
			youtube({ start: 1260, end: 1380 }),
			"What is on the slide?",
			undefined,
			{ completeImpl: stub.fn },
		);
		expect(result).toMatchObject({ text: "A cat walks across at 00:03.", mode: "static" });
		const parts = (stub.calls[0]!.payload as GeminiPayload).contents[0]!.parts;
		expect(parts).toEqual([
			{
				fileData: { fileUri: "https://www.youtube.com/watch?v=jNQXAC9IVRw", mimeType: "video/mp4" },
				videoMetadata: { startOffset: "1260s", endOffset: "1380s" },
			},
			{ text: "q" },
		]);
		// An unset level goes out as MINIMAL, which some Gemini SKUs reject.
		expect(stub.calls[0]!.options.reasoning).toBeDefined();
	});

	it("runs with the thinking level of the ordered video role entry that matched", async () => {
		const roleSession = session([vertex, aiStudio], {
			video: "google/gemini-missing:high,google/gemini-3.8-flash:low",
		});
		const resolved = resolveVideoQuestionModel(roleSession);
		expect(`${resolved.model.provider}/${resolved.model.id}`).toBe("google/gemini-3.8-flash");
		const stub = completion(geminiPayload);
		await askVideoQuestion(roleSession, resolved, youtube({ start: 0, end: 10 }), "What happens?", undefined, {
			completeImpl: stub.fn,
		});
		expect(stub.calls[0]!.options.reasoning).toBe("low");
	});

	it("counts probing an unclipped local video's length against the question timeout", async () => {
		const clip = path.join(testDir, "slow.mp4");
		await Bun.write(clip, new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]));
		let probed = false;
		// An ffprobe that never finishes on its own; only the question's signal stops it.
		const hangingProbe = (_path: string, signal?: AbortSignal) => {
			probed = true;
			const { promise, reject } = Promise.withResolvers<never>();
			signal?.addEventListener("abort", () => reject(new VideoError("Video operation aborted.")));
			return promise;
		};
		const timed = {
			...session([vertex, aiStudio]),
			settings: Settings.isolated({ "read.videoQuestionTimeoutMs": 20 }),
		};
		const error = await withVideoQuestionDeadline(timed, undefined, signal =>
			askVideoQuestion(
				timed,
				{ model: vertex, selectedPattern: undefined },
				{ kind: "file", absolutePath: clip, sizeBytes: 8 },
				"What happens?",
				signal,
				{ completeImpl: completion(geminiPayload).fn, probeVideo: hangingProbe },
			),
		).catch((e: unknown) => String(e));
		expect(probed).toBe(true);
		expect(error).toContain("Video question timed out");
	});

	it("sends a small local clip inline on AI Studio", async () => {
		const clip = path.join(testDir, "clip.mp4");
		await Bun.write(clip, new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]));
		const stub = completion(geminiPayload);
		await askVideoQuestion(
			session([aiStudio]),
			{ model: aiStudio, selectedPattern: undefined },
			{ kind: "file", absolutePath: clip, sizeBytes: 8, durationSec: 12 },
			"What happens?",
			undefined,
			{ completeImpl: stub.fn },
		);
		const parts = (stub.calls[0]!.payload as GeminiPayload).contents[0]!.parts;
		expect(parts[0]).toEqual({ inlineData: { mimeType: "video/mp4", data: "AAAAGGZ0eXA=" } });
	});

	it("uploads a re-encoded clip from disk instead of reading it into memory", async () => {
		const clip = path.join(testDir, "long.mp4");
		await Bun.write(clip, new Uint8Array([1, 2, 3, 4]));
		const reencoded = new Uint8Array([9, 8, 7, 6, 5]);
		let uploaded: unknown;
		let uploadedBytes: Uint8Array | undefined;
		const fetchImpl: FetchImpl = async (input, init = {}) => {
			const url = String(input);
			if (url.endsWith("/upload/v1beta/files")) {
				return new Response(null, { headers: { "X-Goog-Upload-URL": "https://upload.example.test/u" } });
			}
			if (url === "https://upload.example.test/u") {
				uploaded = init.body;
				uploadedBytes = new Uint8Array(await new Response(init.body).arrayBuffer());
				return Response.json({
					file: {
						name: "files/clip-1",
						uri: "https://generativelanguage.googleapis.com/v1beta/files/clip-1",
						mimeType: "video/mp4",
						expirationTime: "2026-12-03T00:00:00Z",
						state: "ACTIVE",
					},
				});
			}
			return new Response(null, { status: 200 });
		};
		await askVideoQuestion(
			session([aiStudio]),
			{ model: aiStudio, selectedPattern: undefined },
			{ kind: "file", absolutePath: clip, sizeBytes: 4, range: { kind: "range", start: 600, end: 900, raw: "" } },
			"What happens?",
			undefined,
			{
				completeImpl: completion(geminiPayload).fn,
				fetchImpl,
				transcodeVideo: async (_input, _range, _maxBytes, out) => {
					await Bun.write(out, reencoded);
				},
			},
		);
		// A file-backed Blob streams from disk; a materialized buffer would hold the whole clip in memory.
		expect(uploaded).toBeInstanceOf(Blob);
		expect(uploadedBytes).toEqual(reencoded);
	});

	it("keeps a Files API question on the credential that uploaded the video", async () => {
		const clip = path.join(testDir, "clip.mp4");
		await Bun.write(clip, new Uint8Array([1, 2, 3, 4]));
		const uploadKeys: string[] = [];
		const fetchImpl: FetchImpl = async (input, init = {}) => {
			const url = String(input);
			if (url.endsWith("/upload/v1beta/files")) {
				uploadKeys.push(new Headers(init.headers).get("x-goog-api-key") ?? "");
				return new Response(null, { headers: { "X-Goog-Upload-URL": "https://upload.example.test/u" } });
			}
			if (url === "https://upload.example.test/u") {
				return Response.json({
					file: {
						name: "files/clip-1",
						uri: "https://generativelanguage.googleapis.com/v1beta/files/clip-1",
						mimeType: "video/mp4",
						expirationTime: "2026-12-03T00:00:00Z",
						state: "ACTIVE",
					},
				});
			}
			return new Response(null, { status: 200 });
		};
		// The first resolve picks project A; any retry after a failure rotates to project B.
		const rotating = session([aiStudio], {}, ({ error }) =>
			error === undefined ? "key-project-a" : "key-project-b",
		);
		const servedKeys: unknown[] = [];
		const stub = completion(geminiPayload);
		const completeImpl = (async (model: Model<Api>, context: unknown, options: Record<string, unknown>) => {
			const apiKey = options.apiKey as ApiKeyResolver;
			servedKeys.push(await apiKey({ lastChance: false, error: undefined }));
			servedKeys.push(await apiKey({ lastChance: true, error: new Error("429 quota exhausted") }));
			return stub.fn(model, context as never, options);
		}) as unknown as typeof completeSimple;
		await askVideoQuestion(
			rotating,
			{ model: aiStudio, selectedPattern: undefined },
			{ kind: "file", absolutePath: clip, sizeBytes: 4, range: { kind: "range", start: 0, end: 30, raw: "" } },
			"What happens?",
			undefined,
			{
				completeImpl,
				fetchImpl,
				transcodeVideo: async (_input, _range, _maxBytes, out) => {
					await Bun.write(out, new Uint8Array([9, 8, 7]));
				},
			},
		);
		expect(uploadKeys).toEqual(["key-project-a"]);
		expect(servedKeys).toEqual(["key-project-a", "key-project-a"]);
	});

	it("fails instead of answering when the video never reaches the request", async () => {
		const ignored = completion(geminiPayload, "A golden retriever in a blue collar.", false);
		await expect(
			askVideoQuestion(session([vertex]), { model: vertex, selectedPattern: undefined }, youtube(), "?", undefined, {
				completeImpl: ignored.fn,
			}),
		).rejects.toThrow("The video was not attached");

		const reshaped = completion(() => ({ contents: "unexpected" }));
		await expect(
			askVideoQuestion(session([vertex]), { model: vertex, selectedPattern: undefined }, youtube(), "?", undefined, {
				completeImpl: reshaped.fn,
			}),
		).rejects.toThrow("the video could not be attached");
	});

	it("runs a long unclipped local video agentically on an AI Studio key, then cleans up", async () => {
		const clip = path.join(testDir, "talk.mp4");
		await Bun.write(clip, new Uint8Array([1, 2, 3, 4]));
		const requests: { url: string; method: string; body?: unknown }[] = [];
		const file = {
			name: "files/talk-1",
			uri: "https://generativelanguage.googleapis.com/v1beta/files/talk-1",
			mimeType: "video/mp4",
			expirationTime: "2026-12-03T00:00:00Z",
		};
		const responses: Response[] = [
			new Response(null, { headers: { "X-Goog-Upload-URL": "https://upload.example.test/u" } }),
			Response.json({ file: { ...file, state: "PROCESSING" } }),
			Response.json({ ...file, state: "ACTIVE" }),
			Response.json({ id: "int-1", status: "in_progress" }),
			Response.json({
				id: "int-1",
				status: "completed",
				usage: {
					total_input_tokens: 121,
					total_tool_use_tokens: 652,
					total_output_tokens: 149,
					total_thought_tokens: 354,
				},
				steps: [
					{ type: "user_input", content: [{ type: "video", uri: file.uri }] },
					{ type: "processing_call", content: null },
					{ type: "model_output", content: [{ type: "text", text: "Comparisons, at 22:00." }] },
				],
			}),
			new Response(null, { status: 200 }),
			new Response(null, { status: 200 }),
		];
		const fetchImpl: FetchImpl = async (input, init = {}) => {
			const url = String(input);
			requests.push({
				url,
				method: init.method ?? "GET",
				...(typeof init.body === "string" && url.endsWith("/interactions") && { body: JSON.parse(init.body) }),
			});
			const response = responses.shift();
			if (!response) throw new Error(`unexpected request ${url}`);
			return response;
		};
		const never = completion(geminiPayload);
		const result = await askVideoQuestion(
			session([vertex, aiStudio]),
			{ model: vertex, selectedPattern: undefined },
			{ kind: "file", absolutePath: clip, sizeBytes: 4, durationSec: 3600 },
			"What is the second kind of label?",
			undefined,
			{ completeImpl: never.fn, fetchImpl, filePollIntervalMs: 1, interactionPollMs: 1 },
		);
		expect(result).toMatchObject({
			text: "Comparisons, at 22:00.",
			mode: "agentic",
			model: "google/gemini-3.8-flash",
		});
		expect(never.calls).toHaveLength(0);
		expect(result.usage.input).toBe(773);
		const create = requests.find(request => request.method === "POST" && request.url.endsWith("/interactions"));
		expect(create?.body).toMatchObject({
			model: "gemini-3.8-flash",
			background: true,
			input: [{ type: "video", uri: file.uri, mime_type: "video/mp4", processing: "agentic" }, { type: "text" }],
		});
		expect(
			requests
				.filter(request => request.method === "DELETE")
				.map(request => request.url)
				.sort(),
		).toEqual([
			"https://generativelanguage.googleapis.com/v1beta/files/talk-1",
			"https://generativelanguage.googleapis.com/v1beta/interactions/int-1",
		]);
	});

	it("keeps short or clipped videos static on Vertex even when an AI Studio key exists", async () => {
		const stub = completion(geminiPayload);
		const fetchImpl: FetchImpl = async () => {
			throw new Error("a clipped question must not upload");
		};
		const result = await askVideoQuestion(
			session([vertex, aiStudio]),
			{ model: vertex, selectedPattern: undefined },
			youtube({ start: 0, end: 60 }),
			"?",
			undefined,
			{ completeImpl: stub.fn, fetchImpl },
		);
		expect(result.mode).toBe("static");
		expect(result.model).toBe("google-vertex/gemini-3.8-flash");
	});

	it("sends an unclipped YouTube video agentic when an AI Studio model resolves, static otherwise", async () => {
		const fetchImpl: FetchImpl = async (input, init = {}) => {
			const url = String(input);
			if (url.endsWith("/interactions") && init.method === "POST") {
				return Response.json({
					id: "int-2",
					status: "completed",
					usage: { total_input_tokens: 12, total_tool_use_tokens: 1253, total_output_tokens: 31 },
					steps: [{ type: "model_output", content: [{ type: "text", text: "Elephants." }] }],
				});
			}
			if (init.method === "DELETE") return new Response(null, { status: 200 });
			throw new Error(`unexpected request ${url}`);
		};
		const ask = (models: Model<Api>[]) =>
			askVideoQuestion(session(models), { model: vertex, selectedPattern: undefined }, youtube(), "?", undefined, {
				completeImpl: completion(geminiPayload).fn,
				fetchImpl,
			});

		expect(await ask([vertex, aiStudio])).toMatchObject({
			mode: "agentic",
			model: "google/gemini-3.8-flash",
			text: "Elephants.",
		});
		expect(await ask([vertex])).toMatchObject({ mode: "static", model: "google-vertex/gemini-3.8-flash" });
	});

	it("sends an off video role's agentic question at the model's lowest thinking level", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchImpl: FetchImpl = async (input, init = {}) => {
			const url = String(input);
			if (url.endsWith("/interactions") && init.method === "POST") {
				bodies.push(JSON.parse(String(init.body)));
				return Response.json({
					id: "int-off",
					status: "completed",
					steps: [{ type: "model_output", content: [{ type: "text", text: "Elephants." }] }],
				});
			}
			if (init.method === "DELETE") return new Response(null, { status: 200 });
			throw new Error(`unexpected request ${url}`);
		};
		const roleSession = session([aiStudio], { video: "google/gemini-3.8-flash:off" });
		const result = await askVideoQuestion(
			roleSession,
			resolveVideoQuestionModel(roleSession),
			youtube(),
			"?",
			undefined,
			{
				completeImpl: completion(geminiPayload).fn,
				fetchImpl,
			},
		);
		expect(result.mode).toBe("agentic");
		// Gemini cannot turn thinking off, and an omitted level runs at the model's default (high).
		expect(bodies[0]?.generation_config).toEqual({ thinking_level: "low" });
	});

	it("runs agentic on the cheapest AI Studio model when the static SKU has no AI Studio twin", async () => {
		const studio = (id: string, input: number, output: number) =>
			gemini("google", "google-generative-ai", "https://generativelanguage.googleapis.com/v1beta", {
				id,
				name: id,
				cost: { input, output, cacheRead: 0, cacheWrite: 0 },
			});
		const created: unknown[] = [];
		const fetchImpl: FetchImpl = async (input, init = {}) => {
			const url = String(input);
			if (url.endsWith("/interactions") && init.method === "POST") {
				created.push(JSON.parse(String(init.body)));
				return Response.json({
					id: "int-3",
					status: "completed",
					steps: [{ type: "model_output", content: [{ type: "text", text: "Elephants." }] }],
				});
			}
			if (init.method === "DELETE") return new Response(null, { status: 200 });
			throw new Error(`unexpected request ${url}`);
		};
		// No roles and a video-blind active model: the candidate scan picks Vertex, so no pattern pins the provider.
		const toolSession = session([
			vertex,
			studio("gemini-4-neon", 3, 15),
			studio("gemini-3.7-flash", 0.75, 3.75),
			studio("gemini-3.5-flash-lite", 0.3, 2.5),
		]);
		const resolved = resolveVideoQuestionModel(toolSession);
		expect(resolved).toMatchObject({ model: vertex, selectedPattern: undefined });
		const result = await askVideoQuestion(toolSession, resolved, youtube(), "?", undefined, {
			completeImpl: completion(geminiPayload).fn,
			fetchImpl,
		});
		expect(result).toMatchObject({ mode: "agentic", model: "google/gemini-3.5-flash-lite" });
		expect(created).toMatchObject([{ model: "gemini-3.5-flash-lite" }]);
	});

	it("keeps a long local video on a pinned Vertex video role instead of moving it to AI Studio", async () => {
		const clip = path.join(testDir, "pinned.mp4");
		await Bun.write(clip, new Uint8Array([1, 2, 3, 4]));
		const toolSession = session([vertex, aiStudio], { video: "google-vertex/gemini-3.8-flash" });
		const resolved = resolveVideoQuestionModel(toolSession);
		const fetchImpl: FetchImpl = async input => {
			throw new Error(`a pinned Vertex role must not upload to ${String(input)}`);
		};
		const stub = completion(geminiPayload);
		const result = await askVideoQuestion(
			toolSession,
			resolved,
			{ kind: "file", absolutePath: clip, sizeBytes: 4, durationSec: 3600 },
			"?",
			undefined,
			{ completeImpl: stub.fn, fetchImpl },
		);
		expect(result).toMatchObject({ mode: "static", model: "google-vertex/gemini-3.8-flash" });
	});

	it("returns an aborted agentic question even when its cancel and delete requests stall", async () => {
		const controller = new AbortController();
		const stalled: string[] = [];
		const fetchImpl: FetchImpl = async (input, init = {}) => {
			const url = String(input);
			if (url.endsWith("/interactions") && init.method === "POST") {
				// Cancelled while the first poll waits.
				controller.abort();
				return Response.json({ id: "int-5", status: "in_progress" });
			}
			// The endpoint never answers cleanup; only the request's own signal ends it.
			stalled.push(`${init.method} ${url}`);
			const { promise, reject } = Promise.withResolvers<Response>();
			init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			return promise;
		};
		const startedAt = performance.now();
		await expect(
			askVideoQuestion(
				session([aiStudio]),
				{ model: aiStudio, selectedPattern: undefined },
				youtube(),
				"?",
				controller.signal,
				{ completeImpl: completion(geminiPayload).fn, fetchImpl, interactionPollMs: 3_000, cleanupTimeoutMs: 20 },
			),
		).rejects.toThrow();
		expect(performance.now() - startedAt).toBeLessThan(1_000);
		expect(stalled).toEqual([
			"POST https://generativelanguage.googleapis.com/v1beta/interactions/int-5/cancel",
			"DELETE https://generativelanguage.googleapis.com/v1beta/interactions/int-5",
		]);
	});

	it("records the billed usage and cancels promptly when a question is aborted mid-poll", async () => {
		const controller = new AbortController();
		const requests: string[] = [];
		const fetchImpl: FetchImpl = async (input, init = {}) => {
			const url = String(input);
			requests.push(`${init.method} ${url}`);
			if (url.endsWith("/interactions") && init.method === "POST") {
				setTimeout(() => controller.abort(), 1);
				return Response.json({
					id: "int-4",
					status: "in_progress",
					usage: { total_input_tokens: 1_000_000, total_output_tokens: 100_000 },
				});
			}
			if (init.method === "POST" || init.method === "DELETE") return new Response(null, { status: 200 });
			throw new Error(`unexpected request ${url}`);
		};
		const recorded: number[] = [];
		const journaled: { stopReason?: string; usage: { input: number } }[] = [];
		const toolSession: ToolSession = {
			...session([aiStudio]),
			costGate: {
				admit: () => {},
				record: (cost: number) => recorded.push(cost),
			} as unknown as ToolSession["costGate"],
			sessionManager: usageLedger(journaled),
		};
		const startedAt = performance.now();
		await expect(
			askVideoQuestion(
				toolSession,
				{ model: aiStudio, selectedPattern: undefined },
				youtube(),
				"?",
				controller.signal,
				{ completeImpl: completion(geminiPayload).fn, fetchImpl, interactionPollMs: 3_000 },
			),
		).rejects.toThrow();
		expect(performance.now() - startedAt).toBeLessThan(1_000);
		// 1M input at $0.75/M plus 100k output at $3.75/M.
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toBeCloseTo(1.125);
		// Session totals and `omp stats` read the journal, so the billed call is recorded there too.
		expect(journaled).toMatchObject([{ stopReason: "aborted", usage: { input: 1_000_000 } }]);
		expect(requests).toContain("POST https://generativelanguage.googleapis.com/v1beta/interactions/int-4/cancel");
	});

	it("journals the billed usage when polling an agentic question fails", async () => {
		const fetchImpl: FetchImpl = async (input, init = {}) => {
			const url = String(input);
			if (url.endsWith("/interactions") && init.method === "POST") {
				return Response.json({ id: "int-5", status: "in_progress", usage: { total_input_tokens: 2_000 } });
			}
			if (init.method === "GET") return new Response("bad request", { status: 400 });
			return new Response(null, { status: 200 });
		};
		const journaled: { stopReason?: string; usage: { input: number } }[] = [];
		const toolSession: ToolSession = { ...session([aiStudio]), sessionManager: usageLedger(journaled) };
		await expect(
			askVideoQuestion(toolSession, { model: aiStudio, selectedPattern: undefined }, youtube(), "?", undefined, {
				completeImpl: completion(geminiPayload).fn,
				fetchImpl,
				interactionPollMs: 1,
			}),
		).rejects.toThrow();
		expect(journaled).toMatchObject([{ stopReason: "error", usage: { input: 2_000 } }]);
	});
});
