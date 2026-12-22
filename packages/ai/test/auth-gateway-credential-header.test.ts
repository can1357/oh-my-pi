import { afterEach, describe, expect, it, vi } from "bun:test";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { encodeGatewayJobId } from "@oh-my-pi/pi-ai/providers/video-server";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type Gateway, type GatewayOptions, startGateway, startMockGateway, type UpstreamCall } from "./helpers/tai7";

const HEADER = "x-omp-credential-id";
const KEYS = ["key-one", "key-two"];
const user = [{ role: "user", content: "hi" }];
const CHAT_ROUTES = [
	["/v1/chat/completions", { model: "m", messages: user }],
	["/v1/messages", { model: "m", max_tokens: 16, messages: user }],
	["/v1/responses", { model: "m", input: "hi" }],
	["/v1/pi/stream", { modelId: "m", context: { messages: [{ ...user[0], timestamp: 0 }] } }],
] as const;
const CHAT_CASES = CHAT_ROUTES.flatMap(([route, body]) =>
	[false, true].map(stream => ({ route, stream, body: { ...body, stream } })),
);
const [CHAT_ROUTE, CHAT_BODY] = CHAT_ROUTES[0];

const exposed = (res: Response) => res.headers.get("access-control-expose-headers")?.split(", ") ?? [];

/** The id of the stored row holding `key`. */
function rowId(gw: Gateway, provider: string, key: string | undefined): string {
	const row = gw.storage.credentials
		.list(provider)
		.find(({ credential }) => credential.type === "api_key" && credential.key === key);
	if (!row) throw new Error(`no stored credential for ${key}`);
	return String(row.id);
}

const storeKeys = (gw: Gateway, provider: string) =>
	gw.storage.credentials.set(
		provider,
		KEYS.map(key => ({ type: "api_key", key })),
	);

async function bootChat(mock: MockModelOptions, options: GatewayOptions = {}) {
	const gw = await startMockGateway(mock, { keys: {}, ...options });
	await storeKeys(gw, gw.mock.provider);
	return gw;
}

describe("auth-gateway x-omp-credential-id on chat routes", () => {
	it.each(CHAT_CASES)("is absent by default: $route stream=$stream", async ({ route, body }) => {
		await using gw = await bootChat({ handler: { content: ["ok"] } });
		const res = await gw.post(route, body);
		expect(res.status).toBe(200);
		expect(res.headers.get(HEADER)).toBeNull();
		expect(exposed(res)).not.toContain(HEADER);
		await res.text();
	});

	it.each(CHAT_CASES)("names the serving credential when enabled: $route stream=$stream", async ({ route, body }) => {
		await using gw = await bootChat({ handler: { content: ["ok"] } }, { exposeCredentialId: true });
		const res = await gw.post(route, body);
		expect(res.status).toBe(200);
		expect(res.headers.get(HEADER)).toBe(rowId(gw, gw.mock.provider, gw.mock.calls[0]?.options?.apiKey as string));
		expect(exposed(res)).toContain(HEADER);
		await res.text();
	});

	it.each(CHAT_CASES)("names the sibling a rotation landed on: $route stream=$stream", async ({ route, body }) => {
		let calls = 0;
		await using gw = await bootChat(
			{
				handler: () => {
					if (++calls === 1) throw new ProviderHttpError("quota exhausted", 429, { code: "insufficient_quota" });
					return { content: ["ok"] };
				},
			},
			{ exposeCredentialId: true },
		);
		const res = await gw.post(route, body);
		expect(res.status).toBe(200);
		const [failed, served] = gw.mock.calls.map(call => call.options?.apiKey as string);
		expect(served).not.toBe(failed);
		expect(res.headers.get(HEADER)).toBe(rowId(gw, gw.mock.provider, served));
		expect(await res.text()).toContain("ok");
	});

	it.each([false, true])("is omitted for a credential without a stored id: stream=%p", async stream => {
		await using gw = await startMockGateway({ handler: { content: ["ok"] } }, { exposeCredentialId: true });
		const res = await gw.post(CHAT_ROUTE, { ...CHAT_BODY, stream });
		expect(res.status).toBe(200);
		expect(res.headers.get(HEADER)).toBeNull();
		expect(exposed(res)).not.toContain(HEADER);
		await res.text();
	});

	it.each([false, true])("is omitted when every credential failed: stream=%p", async stream => {
		await using gw = await bootChat(
			{
				handler: () => {
					throw new ProviderHttpError("quota exhausted", 429, { code: "insufficient_quota" });
				},
			},
			{ exposeCredentialId: true },
		);
		const res = await gw.post(CHAT_ROUTE, { ...CHAT_BODY, stream });
		expect(res.headers.get(HEADER)).toBeNull();
		expect(await res.text()).toContain("quota exhausted");
	});
});

describe("auth-gateway x-omp-credential-id around the first output", () => {
	it.each([
		{ type: "message", id: "m1", role: "assistant", status: "in_progress", content: [] },
		{ type: "reasoning", id: "rs1", summary: [] },
		{ type: "function_call", id: "f1", call_id: "c1", name: "lookup", arguments: "" },
	])("is omitted when the upstream fails after opening an empty $type item", async item => {
		const events = [
			{ type: "response.created", response: { id: "r1", status: "in_progress" } },
			{ type: "response.output_item.added", output_index: 0, item },
			{
				type: "response.failed",
				response: { id: "r1", status: "failed", error: { code: "invalid_prompt", message: "upstream broke" } },
			},
		];
		await using gw = await startGateway({
			exposeCredentialId: true,
			models: [RESPONSES],
			upstream: () =>
				new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
					headers: { "Content-Type": "text/event-stream" },
				}),
		});
		await storeKeys(gw, RESPONSES.provider);
		const res = await gw.post(CHAT_ROUTE, { ...CHAT_BODY, model: RESPONSES.id, stream: true });
		expect(await res.text()).toContain("upstream broke");
		expect(res.headers.get(HEADER)).toBeNull();
	});

	it.each([true, false])("handles a loop continuation served by another account: stream=%p", async stream => {
		const thought = "I am verifying the module once more to be sure that the code is completely safe. ";
		let calls = 0;
		await using gw = await bootChat(
			{
				provider: "openrouter",
				id: "google/gemini-3.5-flash",
				handler: () => {
					calls++;
					if (calls === 1) return { content: [{ type: "thinking", thinking: thought.repeat(40) }] };
					if (calls === 2) {
						throw new ProviderHttpError("quota exhausted", 429, { code: "insufficient_quota" });
					}
					return { content: ["final answer"] };
				},
			},
			{ exposeCredentialId: true },
		);
		const res = await gw.post(CHAT_ROUTE, { ...CHAT_BODY, stream });
		expect(await res.text()).toContain("final answer");
		const [first, , last] = gw.mock.calls.map(call => call.options?.apiKey as string);
		expect(last).not.toBe(first);
		expect(res.headers.get(HEADER)).toBe(stream ? rowId(gw, gw.mock.provider, first) : null);
	});
});

describe("auth-gateway x-omp-credential-id while the upstream is silent", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("opens the stream without the header rather than guess a credential that may still rotate", async () => {
		const upstream = Promise.withResolvers<void>();
		const called = Promise.withResolvers<void>();
		await using gw = await bootChat(
			{
				handler: async () => {
					called.resolve();
					await upstream.promise;
					return { content: ["late answer"] };
				},
			},
			{ exposeCredentialId: true },
		);
		vi.useFakeTimers();
		const pending = gw.post(CHAT_ROUTE, { ...CHAT_BODY, stream: true });
		await called.promise;
		vi.advanceTimersByTime(15_000);
		const res = await pending;
		vi.useRealTimers();
		expect(res.status).toBe(200);
		expect(res.headers.get(HEADER)).toBeNull();
		upstream.resolve();
		expect(await res.text()).toContain("late answer");
	});
});

const model = (spec: Partial<ModelSpec<Api>> & { id: string; api: Api; provider: string }): Model<Api> =>
	buildModel({
		name: spec.id,
		baseUrl: "https://upstream.example/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: null,
		...spec,
	} as ModelSpec<Api>);

const RESPONSES = model({
	id: "responses",
	api: "openai-responses",
	provider: "openai",
	maxTokens: 100,
	baseUrl: "https://api.openai.com/v1",
});
const EMBEDDING = model({ id: "embed", api: "openai-embeddings", provider: "openai", kind: "embedding" });
const IMAGE = model({ id: "gpt-image-1", api: "openai-images", provider: "openai", kind: "image" });
const RERANK = model({ id: "rerank", api: "openrouter-rerank", provider: "openrouter", kind: "rerank" });
const TRANSCRIPTION = model({ id: "whisper-1", api: "openai-transcriptions", provider: "openai", kind: "stt" });
const VIDEO = model({ id: "vendor/video", api: "openrouter-video", provider: "openrouter", kind: "video" });
// The catalog caps this self-hosted judge at 16 questions per request.
const JUDGE = model({ id: "openjev-4b", api: "typesafe", provider: "typesafe", baseUrl: "http://localhost:8000" });
const SPEECH = getBundledModel("deepinfra", "hexgrad/Kokoro-82M") as Model<Api>;

const questionIds = (call: UpstreamCall) => Object.keys(JSON.parse(String(call.init?.body)).questions);
const judgment = (call: UpstreamCall) =>
	Response.json({
		model: JUDGE.id,
		answers: Object.fromEntries(questionIds(call).map(id => [id, { type: "noul", noul: 0.5 }])),
		usage: { input_tokens: 1, output_tokens: 1 },
	});
const questions = (count: number) =>
	Object.fromEntries(Array.from({ length: count }, (_, i) => [`q${i}`, { type: "noul", instructions: `Q${i}?` }]));
const videoJob = () => Response.json({ id: "job-1", polling_url: "https://upstream.example/job-1", status: "pending" });
const jobPath = `/v1/videos/${encodeGatewayJobId({ provider: VIDEO.provider, modelId: VIDEO.id, upstreamId: "job-1" })}`;

const MEDIA_CASES: {
	name: string;
	model: Model<Api>;
	send: (gw: Gateway) => Promise<Response>;
	answer: (call: UpstreamCall) => Response;
}[] = [
	{
		name: "embeddings",
		model: EMBEDDING,
		send: gw => gw.post("/v1/embeddings", { model: EMBEDDING.id, input: "hello" }),
		answer: () =>
			Response.json({
				object: "list",
				model: "embed",
				data: [{ object: "embedding", index: 0, embedding: [0.5] }],
				usage: { prompt_tokens: 1, total_tokens: 1 },
			}),
	},
	{
		name: "rerank",
		model: RERANK,
		send: gw => gw.post("/v1/rerank", { model: RERANK.id, query: "capital", documents: ["Paris"] }),
		answer: () =>
			Response.json({
				model: RERANK.id,
				results: [{ index: 0, relevance_score: 0.9, document: { text: "Paris" } }],
				usage: { search_units: 1, total_tokens: 1, cost: 0 },
			}),
	},
	{
		name: "transcription",
		model: TRANSCRIPTION,
		send: gw =>
			gw.post("/v1/audio/transcriptions", {
				model: TRANSCRIPTION.id,
				input_audio: { data: "AQI=", format: "wav" },
			}),
		answer: () => Response.json({ text: "hello" }),
	},
	{
		name: "images",
		model: IMAGE,
		send: gw => gw.post("/v1/images/generations", { model: IMAGE.id, prompt: "a lighthouse" }),
		answer: () => Response.json({ created: 0, data: [{ b64_json: "iVBORw0KGgo=" }] }),
	},
	{
		name: "speech",
		model: SPEECH,
		send: gw => gw.post("/v1/audio/speech", { model: SPEECH.id, input: "hello", voice: "af_heart" }),
		answer: () => new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "audio/mpeg" } }),
	},
	{
		name: "judgments",
		model: JUDGE,
		send: gw => gw.post("/v1/systemone", { model: JUDGE.id, state: "s", questions: questions(1) }),
		answer: judgment,
	},
	{
		name: "video submit",
		model: VIDEO,
		send: gw => gw.post("/v1/videos", { model: VIDEO.id, prompt: "a lighthouse" }),
		answer: videoJob,
	},
	{ name: "video poll", model: VIDEO, send: gw => gw.get(jobPath), answer: videoJob },
	{
		name: "video content",
		model: VIDEO,
		send: gw => gw.get(`${jobPath}/content`),
		answer: () => new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "video/mp4" } }),
	},
];

const bearer = (call: UpstreamCall | undefined) => call?.auth?.replace("Bearer ", "");
const unauthorized = () => Response.json({ error: { message: "invalid key" } }, { status: 401 });

describe("auth-gateway x-omp-credential-id on other modalities", () => {
	it.each(MEDIA_CASES)("$name names the sibling a rotation landed on, and only when enabled", async test => {
		for (const exposeCredentialId of [true, undefined]) {
			let calls = 0;
			await using gw = await startGateway({
				exposeCredentialId,
				models: [test.model],
				upstream: call => (++calls === 1 ? unauthorized() : test.answer(call)),
			});
			await storeKeys(gw, test.model.provider);
			const res = await test.send(gw);
			if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
			const [failed, served] = gw.calls.map(bearer);
			expect(served).not.toBe(failed);
			expect(res.headers.get(HEADER)).toBe(exposeCredentialId ? rowId(gw, test.model.provider, served) : null);
			await res.arrayBuffer();
		}
	});

	it("omits the header when two credentials served one split judgment", async () => {
		let firstKey: string | undefined;
		await using gw = await startGateway({
			exposeCredentialId: true,
			models: [JUDGE],
			upstream: call => {
				firstKey ??= bearer(call);
				return questionIds(call).includes("q16") && bearer(call) === firstKey ? unauthorized() : judgment(call);
			},
		});
		await storeKeys(gw, JUDGE.provider);
		const res = await gw.post("/v1/systemone", { model: JUDGE.id, state: "s", questions: questions(20) });
		expect(res.status).toBe(200);
		expect(new Set(gw.calls.map(bearer)).size).toBe(2);
		expect(res.headers.get(HEADER)).toBeNull();
	});
});
