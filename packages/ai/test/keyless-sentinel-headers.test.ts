import { describe, expect, it } from "bun:test";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai/auth-retry";
import { createNativeJudge } from "@oh-my-pi/pi-ai";
import type { JudgmentRequest } from "@oh-my-pi/pi-ai/judgment";
import { generateGoogleImage, generateHostedImage, generateOpenAIImage } from "@oh-my-pi/pi-ai/images";
import type { ImageGenerationRequest } from "@oh-my-pi/pi-ai/images";
import { streamGoogleInteractions } from "@oh-my-pi/pi-ai/providers/google-interactions";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import { streamPiNative } from "@oh-my-pi/pi-ai/providers/pi-native-client";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { synthesizeOpenAiSpeech } from "@oh-my-pi/pi-ai/speech";
import type { SpeechRequest } from "@oh-my-pi/pi-ai/speech";
import { transcribeAudio, transcribeXai } from "@oh-my-pi/pi-ai/transcription";
import type { TranscriptionRequest } from "@oh-my-pi/pi-ai/transcription";
import { rerank } from "@oh-my-pi/pi-ai/rerank";
import type { RerankRequest } from "@oh-my-pi/pi-ai/rerank";
import type { EmbeddingRequest } from "@oh-my-pi/pi-ai/embeddings";
import type { VideoGenerationRequest } from "@oh-my-pi/pi-ai/video";
import { submitOpenRouterVideo } from "@oh-my-pi/pi-ai/video";
import type { AssistantMessage, AssistantMessageEvent, Context, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { modelFixture, ndjson, userContext } from "./helpers/uai9";

// A provider configured keyless resolves to the NO_AUTH_SENTINEL credential. No
// transport may serialize that sentinel onto the wire as a credential header:
// keyless endpoints must see no `Authorization`, `x-goog-api-key`, or `api-key`.
// Each case sends the sentinel, then a real key, and asserts the exact
// credential header set for both calls.

const KEYLESS = NO_AUTH_SENTINEL;
const REAL_KEY = "real-secret";

/** Header names that carry a credential on the guarded wires, in wire order. */
const CREDENTIAL_HEADERS = ["authorization", "x-goog-api-key", "api-key"] as const;
type CredentialHeader = (typeof CREDENTIAL_HEADERS)[number];
type CredentialSet = Record<CredentialHeader, string | null>;

function credentials(headers: Headers): CredentialSet {
	return {
		authorization: headers.get("authorization"),
		"x-goog-api-key": headers.get("x-goog-api-key"),
		"api-key": headers.get("api-key"),
	};
}

function capture(respond: (headers: Headers) => Response): { fetch: FetchImpl; sent: Headers[] } {
	const sent: Headers[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		const headers = new Headers(init?.headers);
		sent.push(headers);
		return respond(headers);
	};
	return { fetch, sent };
}

interface KeylessCase {
	name: string;
	/** Sends one request with `apiKey`, rejecting on a non-2xx answer. */
	run(apiKey: string, fetch: FetchImpl): Promise<unknown>;
	/** Exact credential headers for the sentinel call and the real-key call. */
	keyless: CredentialSet;
	real: CredentialSet;
}

const NO_CREDENTIAL: CredentialSet = { authorization: null, "x-goog-api-key": null, "api-key": null };
const BEARER_REAL: CredentialSet = { authorization: `Bearer ${REAL_KEY}`, "x-goog-api-key": null, "api-key": null };
const GOOGLE_KEY_REAL: CredentialSet = { authorization: null, "x-goog-api-key": REAL_KEY, "api-key": null };

const AUDIO = new Uint8Array([1, 2, 3]);

const embeddingModel = modelFixture({
	id: "embed-mini",
	api: "openai-embeddings",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	kind: "embedding",
});
const embeddingRequest: EmbeddingRequest = { input: "hello", encodingFormat: "float" };

const whisperModel = modelFixture({
	id: "whisper-small",
	api: "openai-transcriptions",
	provider: "lan-whisper",
	baseUrl: "http://127.0.0.1:9/v1",
	kind: "stt",
});
const transcriptionRequest: TranscriptionRequest = {
	audio: AUDIO,
	mimeType: "audio/wav",
	responseFormat: "json",
};

const xaiSttModel = modelFixture({
	id: "grok-voice-transcribe",
	api: "xai-stt",
	provider: "xai",
	baseUrl: "https://api.x.ai/v1",
	kind: "stt",
});

const speechModel = modelFixture({
	id: "tts-mini",
	api: "openai-speech",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	kind: "tts",
});
const speechRequest: SpeechRequest = { text: "hello", format: "mp3", voice: "alloy" };

const imageModel = modelFixture({
	id: "image-mini",
	api: "openai-images",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	kind: "image",
});
const imageRequest: ImageGenerationRequest = { prompt: "a cat" };
const imageEditRequest: ImageGenerationRequest = {
	prompt: "a cat",
	inputImages: [{ data: "AQI=", mimeType: "image/png" }],
};

const hostedImageModel = modelFixture({
	id: "gpt-image-hosted",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	kind: "image",
});

const googleImageModel = modelFixture({
	id: "gemini-3-pro-image",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	kind: "image",
});

const videoModel = modelFixture({
	id: "veo-mini",
	api: "openrouter-video",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	kind: "video",
});
const videoRequest: VideoGenerationRequest = { prompt: "a wave" };

const rerankModel = modelFixture({
	id: "rerank-mini",
	api: "openrouter-rerank",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	kind: "rerank",
});
const rerankRequest: RerankRequest = { query: "cats", documents: ["a cat", "a car"] };

const bearerJudgeModel = modelFixture({
	id: "gpt-6-luna-decisions",
	api: "openai-decisions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	kind: "judge",
});
const tokenHeaderJudgeModel = modelFixture({
	id: "gemini-decision-2",
	api: "google-decisions",
	provider: "google",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	kind: "judge",
});
const judgmentRequest: JudgmentRequest = {
	state: "help",
	questions: { urgent: { type: "noul", instructions: "Urgent?" } },
};

const TRANSPORTS: KeylessCase[] = [
	{
		name: "embeddings",
		run: (apiKey, fetch) => embed(embeddingModel, embeddingRequest, { apiKey, fetch }),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "openai transcription",
		run: (apiKey, fetch) => transcribeAudio(whisperModel, transcriptionRequest, { apiKey, fetch }),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "xAI speech-to-text",
		run: (apiKey, fetch) =>
			transcribeXai(xaiSttModel, { ...transcriptionRequest, mimeType: "audio/mpeg" }, { apiKey, fetch }),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "speech synthesis",
		run: (apiKey, fetch) => synthesizeOpenAiSpeech(speechModel, speechRequest, { apiKey, fetch }),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "image generation (JSON route)",
		run: (apiKey, fetch) => generateOpenAIImage(imageModel, imageRequest, { apiKey, fetch }),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "image edits (multipart route)",
		run: (apiKey, fetch) => generateOpenAIImage(imageModel, imageEditRequest, { apiKey, fetch }),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "hosted image generation (responses carrier)",
		run: (apiKey, fetch) =>
			generateHostedImage(hostedImageModel, imageRequest, { apiKey, fetch, carrier: hostedImageModel }),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "Google image generation",
		run: (apiKey, fetch) => generateGoogleImage(googleImageModel, imageRequest, { apiKey, fetch }),
		keyless: NO_CREDENTIAL,
		real: GOOGLE_KEY_REAL,
	},
	{
		name: "OpenRouter video",
		run: (apiKey, fetch) => submitOpenRouterVideo(videoModel, videoRequest, { apiKey, fetch }),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "OpenRouter rerank",
		run: (apiKey, fetch) => rerank(rerankModel, rerankRequest, { apiKey, fetch }),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "native judgments (bearer wire)",
		run: (apiKey, fetch) => createNativeJudge(bearerJudgeModel, { apiKey, fetch }).judge(judgmentRequest),
		keyless: NO_CREDENTIAL,
		real: BEARER_REAL,
	},
	{
		name: "Gemini Decisions (token-header wire)",
		run: (apiKey, fetch) => createNativeJudge(tokenHeaderJudgeModel, { apiKey, fetch }).judge(judgmentRequest),
		keyless: NO_CREDENTIAL,
		real: GOOGLE_KEY_REAL,
	},
];

/** Answers fit each transport's success envelope; transports reject non-2xx. */
function responder(name: string): (headers: Headers) => Response {
	return headers => {
		if (headers.get("authorization") === "Bearer N/A" || headers.get("x-goog-api-key") === "N/A") {
			// A keyless endpoint never sees a credential; a serialized sentinel is a 401 there.
			return new Response("unauthorized", { status: 401 });
		}
		switch (name) {
			case "embeddings":
				return Response.json({
					object: "list",
					data: [{ object: "embedding", index: 0, embedding: [0.125, -0.25] }],
					model: "embed-mini",
				});
			case "openai transcription":
				return Response.json({ text: "ok" });
			case "xAI speech-to-text":
				return Response.json({ text: "hello" });
			case "speech synthesis":
				return new Response(new Uint8Array([7, 8]), { headers: { "content-type": "application/octet-stream" } });
			case "image generation (JSON route)":
			case "image edits (multipart route)":
				return Response.json({ data: [{ b64_json: "AQI=", media_type: "image/png" }] });
			case "hosted image generation (responses carrier)":
				return Response.json({ output: [], usage: {} });
			case "Google image generation":
				return Response.json({
					candidates: [{ content: { parts: [{ inlineData: { data: "AQI", mimeType: "image/png" } }] } }],
				});
			case "OpenRouter video":
				return Response.json({ id: "vid_1", status: "queued" });
			case "OpenRouter rerank":
				return Response.json({ results: [{ index: 0, relevance_score: 0.9 }] });
			case "native judgments (bearer wire)":
				return Response.json({
					model: "gpt-6-luna",
					answers: [{ name: "urgent", type: "predicate", probability: 0.9 }],
					usage: { input_tokens: 1 },
				});
			case "Gemini Decisions (token-header wire)":
				return Response.json({ answers: { q0: { type: "noul", noul: 0.9 } } });
			default:
				throw new Error(`no responder for ${name}`);
		}
	};
}

describe("keyless sentinel on key-resolver transports", () => {
	it.each(TRANSPORTS)("$name sends no credential for the sentinel and a real one otherwise", async t => {
		const { fetch, sent } = capture(responder(t.name));
		await t.run(KEYLESS, fetch);
		await t.run(REAL_KEY, fetch);
		expect(sent.map(credentials)).toEqual([t.keyless, t.real]);
	});
});

// #6188: a keyless OpenAI-compatible endpoint that authenticates with its own
// configured header. The bearer must vanish AND `model.headers` must ride on
// both the sentinel and the real-key attempt.
describe("keyless transcription with a configured credential header (#6188)", () => {
	const configuredModel = modelFixture({
		id: "whisper-small",
		api: "openai-transcriptions",
		provider: "lan-whisper",
		baseUrl: "http://127.0.0.1:9/v1",
		kind: "stt",
		headers: { "x-api-key": "configured-key" },
	});
	// Mirrors the real endpoint: the configured header is required, and a bearer
	// is only accepted when it is a real key — never the serialized sentinel.
	const endpoint = (headers: Headers): Response =>
		headers.get("x-api-key") === "configured-key" && headers.get("authorization") !== "Bearer N/A"
			? Response.json({ text: "ok" })
			: new Response("unauthorized", { status: 401 });

	it("sends the configured header without any bearer for the sentinel", async () => {
		const { fetch, sent } = capture(endpoint);
		await transcribeAudio(configuredModel, transcriptionRequest, { apiKey: KEYLESS, fetch });
		expect(sent.map(credentials)).toEqual([NO_CREDENTIAL]);
		expect(sent[0]?.get("x-api-key")).toBe("configured-key");
	});

	it("sends the configured header alongside the bearer for a real key", async () => {
		const { fetch, sent } = capture(endpoint);
		await transcribeAudio(configuredModel, transcriptionRequest, { apiKey: REAL_KEY, fetch });
		expect(sent.map(credentials)).toEqual([BEARER_REAL]);
		expect(sent[0]?.get("x-api-key")).toBe("configured-key");
	});
});

function frame(type: string, data: Record<string, unknown>): string {
	return `event: ${type}\ndata: ${JSON.stringify({ ...data, event_type: type })}\n\n`;
}

function interactionsSse(): Response {
	const turn = [
		frame("interaction.created", {
			interaction: { id: "", status: "in_progress", object: "interaction", model: "gemini-mini" },
		}),
		frame("step.start", { index: 0, step: { type: "model_output" } }),
		frame("step.delta", { index: 0, delta: { text: "17", type: "text" } }),
		frame("step.stop", { index: 0 }),
		frame("interaction.completed", {
			interaction: { id: "", status: "completed", usage: { total_tokens: 6 }, object: "interaction" },
		}),
		"event: done\ndata:n\n",
	].join("");
	return new Response(turn, { headers: { "content-type": "text/event-stream" } });
}

function piNativeSse(): Response {
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
	const event = { type: "done", reason: "stop", message: assistant } satisfies AssistantMessageEvent;
	return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

interface ChatCase {
	name: string;
	run(apiKey: string, fetch: FetchImpl): Promise<unknown>;
}

const ollamaModel = modelFixture({
	id: "deepseek-v4",
	api: "ollama-chat",
	provider: "ollama",
	baseUrl: "http://127.0.0.1:11434",
});
const interactionsModel = modelFixture({
	id: "gemini-mini",
	api: "google-interactions",
	provider: "google-ai-ultra",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
});
const piNativeModel = modelFixture({
	id: "claude-sonnet-4-5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "http://llm-gateway.internal:4000",
	transport: "pi-native",
});

const interactionsContext: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
const piNativeContext: Context = {
	systemPrompt: ["you are helpful"],
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
};

const CHAT_TRANSPORTS: ChatCase[] = [
	{
		name: "Ollama",
		run: (apiKey, fetch) => streamOllama(ollamaModel, userContext("What is 17*23?"), { apiKey, fetch }).result(),
	},
	{
		name: "Gemini Interactions",
		run: (apiKey, fetch) =>
			streamGoogleInteractions(interactionsModel, interactionsContext, { apiKey, fetch }).result(),
	},
	{
		name: "pi-native gateway",
		run: (apiKey, fetch) => streamPiNative(piNativeModel, piNativeContext, { apiKey, fetch }).result(),
	},
];

function chatResponder(name: string): (headers: Headers) => Response {
	return headers => {
		if (headers.get("authorization") === "Bearer N/A") return new Response("unauthorized", { status: 401 });
		switch (name) {
			case "Ollama":
				return ndjson({ message: { content: "391" }, done: true, done_reason: "stop" });
			case "Gemini Interactions":
				return interactionsSse();
			case "pi-native gateway":
				return piNativeSse();
			default:
				throw new Error(`no responder for ${name}`);
		}
	};
}

describe("keyless sentinel on chat transports", () => {
	it.each(CHAT_TRANSPORTS)("$name sends no bearer for the sentinel and a real one otherwise", async t => {
		const { fetch, sent } = capture(chatResponder(t.name));
		await t.run(KEYLESS, fetch);
		await t.run(REAL_KEY, fetch);
		expect(sent.map(credentials)).toEqual([NO_CREDENTIAL, BEARER_REAL]);
	});
});

// Chat-completions setup is shared by many providers; it strips the sentinel
// while preserving explicit caller headers, so its rules are asserted directly.
describe("openai-completions request setup keyless auth", () => {
	const CASES: Array<{
		name: string;
		apiKey: string;
		headers: Record<string, string> | undefined;
		authorization: string | undefined;
	}> = [
		{
			name: "omits Authorization for the keyless sentinel, keeping custom headers",
			apiKey: KEYLESS,
			headers: { "x-api-key": "real-key" } as Record<string, string> | undefined,
			authorization: undefined,
		},
		{
			name: "still injects Bearer for a real key",
			apiKey: "sk-real",
			headers: undefined,
			authorization: "Bearer sk-real",
		},
		{
			name: "preserves a caller Authorization in model.headers when keyless",
			apiKey: KEYLESS,
			headers: { Authorization: "Bearer custom-token" },
			authorization: "Bearer custom-token",
		},
	];
	it.each(CASES)("$name", ({ apiKey, headers, authorization }) => {
		const setup = resolveOpenAIRequestSetup(
			{
				provider: "qwen",
				id: "m",
				api: "openai-completions",
				reasoning: false,
				baseUrl: "http://localhost:8788",
				headers,
			},
			{ apiKey, messages: [] },
		);
		if (authorization === undefined) expect(setup.headers.Authorization).toBeUndefined();
		else expect(setup.headers.Authorization).toBe(authorization);
		if (headers?.["x-api-key"]) expect(setup.headers["x-api-key"]).toBe("real-key");
	});
});
