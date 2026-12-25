import { afterEach, describe, expect, it, vi } from "bun:test";
import { type ImageContent, type JudgmentRequest, NativeJudge } from "@oh-my-pi/pi-ai";
import { buildGatewayApiKeyResolver } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type Gateway, GW_TOKEN, startGateway, type UpstreamCall } from "./helpers/tai7";

const REQUEST = {
	state: "Help! My payouts have been failing for 3 days.",
	questions: { urgent: { type: "noul", instructions: { question: "Does this convey urgency?", scope: "billing" } } },
};
const UPSTREAM_ANSWER = {
	model: "jev-1.13.0",
	answers: { urgent: { type: "noul", noul: 0.92 } },
	usage: { input_tokens: 300, output_tokens: 20 },
};
const OPENAI_ANSWER = {
	model: "gpt-6-luna",
	answers: [{ type: "predicate", name: "urgent", probability: 0.92 }],
	usage: { input_tokens: 300, output_tokens: 20 },
};
const PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
/** 320x320 grayscale PNG: inside Jev's 280–1568 px per-side bounds, unlike the 1x1 `PNG_DATA`. */
const JEV_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAUAAAAFACAAAAADo+/p2AAAAeklEQVR42u3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMA3kU8AAamZiz8AAAAASUVORK5CYII=";
const PNG_IMAGE = { type: "image", data: PNG_DATA, mimeType: "image/png" };

const JEV = getBundledModel("typesafe", "jev-latest");
const OPENROUTER_JEV = getBundledModel("openrouter", "~typesafe/jev-latest");
if (!JEV || !OPENROUTER_JEV) throw new Error("expected bundled Jev models");

const openaiDecisionModel = (id: string, input: ("text" | "image")[]) =>
	buildModel({
		id,
		name: id,
		api: "openai-decisions",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		requestModelId: "gpt-6-luna",
		reasoning: false,
		input,
		cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 0,
	} as ModelSpec<"openai-decisions">);
// Self-hosted OpenJEV: the catalog caps its `questions` map at 16.
const OPENJEV = buildModel({
	id: "openjev-4b",
	name: "openjev-4b",
	api: "typesafe",
	provider: "typesafe",
	baseUrl: "http://localhost:8000",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_000,
	maxTokens: 0,
});
const MODELS = [
	JEV,
	OPENROUTER_JEV,
	OPENJEV,
	createMockModel({ provider: "openrouter", id: "chat-only" }),
	openaiDecisionModel("openai-vision", ["text", "image"]),
	openaiDecisionModel("openai-text-only", ["text"]),
	// A registered (models.yml) row: its configured headers live only behind `resolveHeaders`.
	{
		...openaiDecisionModel("openai-configured", ["text"]),
		resolveHeaders: async () => ({ "X-Configured-Route": "judges" }),
	},
];

const bodyOf = (call: UpstreamCall | undefined) => JSON.parse(String(call?.init?.body));
const questionIds = (call: UpstreamCall) => Object.keys(bodyOf(call).questions);
const splitAnswer = (call: UpstreamCall) =>
	Response.json({
		model: "openjev-4b",
		answers: Object.fromEntries(questionIds(call).map(id => [id, { type: "noul", noul: 0.5 }])),
		usage: { input_tokens: 10, output_tokens: 1 },
	});
const manyQuestions = (count: number) =>
	Object.fromEntries(
		Array.from({ length: count }, (_, i) => [`q${i}`, { type: "noul", instructions: `Question ${i}?` }]),
	);

describe("auth-gateway POST /v1/systemone", () => {
	let gw: Gateway | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await gw?.close();
		gw = undefined;
	});
	const boot = async (respond: (call: UpstreamCall) => Response = () => Response.json(UPSTREAM_ANSWER)) => {
		gw = await startGateway({
			keys: { typesafe: "ts-secret", openai: "openai-secret", openrouter: "or-secret" },
			models: MODELS,
			upstream: respond,
		});
		return gw;
	};
	const recordUsage = (harness: Gateway) => {
		const recorded: Array<{
			provider: string;
			model: string;
			costUsd?: number;
			usage: object;
			credentialId?: number;
			client?: { app?: string };
		}> = [];
		vi.spyOn(harness.storage.usage, "observe").mockImplementation(entry => {
			recorded.push(entry);
		});
		return recorded;
	};

	it("forwards the judgment with the broker credential and re-encodes TypeSafe's answer", async () => {
		const harness = await boot();
		const recorded = recordUsage(harness);
		const response = await harness.post(
			"/v1/systemone",
			{ model: "typesafe/jev-latest", ...REQUEST },
			{ "x-omp-app": "robomp" },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(UPSTREAM_ANSWER);
		// The real key, the model's base URL, verbatim structured instructions, and the catalog id.
		expect(harness.calls).toMatchObject([{ url: "https://api.typesafe.ai/v1/systemone", auth: "Bearer ts-secret" }]);
		expect(bodyOf(harness.calls[0])).toEqual({ ...REQUEST, model: "jev-latest" });
		// Priced from the catalog (jev bills input only) for the header and the ledger.
		const cost = Number(response.headers.get("x-litellm-response-cost"));
		expect(cost).toBeGreaterThan(0);
		expect(recorded).toMatchObject([
			{ provider: "typesafe", model: "jev-latest", costUsd: cost, client: { app: "robomp" } },
		]);
	});

	it("round-trips referenced image assets through NativeJudge and the gateway", async () => {
		const harness = await boot();
		const recorded = recordUsage(harness);
		const reference = "__proto__";
		const state = {
			ticket: "payouts",
			context: { customer: "My payout has been delayed.", attachment: { asset_ref: reference } },
			history: [{ evidence: { image: reference } }],
		};
		const questions = {
			urgent: {
				type: "noul",
				instructions: { question: "Does this convey urgency?", asset_ref: reference },
				criteria: { true: `The referenced ${reference} image is urgent.`, false: "It is not urgent." },
			},
		};
		const imageAssets: Record<string, ImageContent> = {
			[reference]: { type: "image", data: JEV_PNG, mimeType: "image/png" },
		};
		let gatewayResponse: { headers: { get(name: string): string | null }; json(): Promise<unknown> } | undefined;
		let clientHeaders: Headers | undefined;
		const client = new NativeJudge({
			api: "typesafe",
			provider: "typesafe",
			model: "typesafe/jev-latest",
			baseUrl: harness.url,
			apiKey: GW_TOKEN,
			supportsImages: true,
			fetch: async (input, init) => {
				clientHeaders = new Headers(init?.headers);
				const response = await fetch(input, init);
				gatewayResponse = response.clone();
				return response;
			},
		});
		const result = await client.judge({ state, questions } as unknown as JudgmentRequest, { imageAssets });

		expect(result.answers).toEqual({ urgent: { type: "noul", noul: 0.92 } });
		expect(result.usage).toMatchObject({ input: 300, output: 20 });
		expect(clientHeaders?.get("TypeSafe-Danger-Zone-Images")).toBe("true");
		if (!gatewayResponse) throw new Error("NativeJudge did not reach the auth gateway");
		expect(await gatewayResponse.json()).toEqual(UPSTREAM_ANSWER);
		const cost = Number(gatewayResponse.headers.get("x-litellm-response-cost"));
		expect(cost).toBeGreaterThan(0);
		expect(recorded).toMatchObject([{ provider: "typesafe", model: "jev-latest", costUsd: cost }]);

		expect(harness.calls).toHaveLength(1);
		expect(harness.calls[0]).toMatchObject({ url: "https://api.typesafe.ai/v1/systemone", auth: "Bearer ts-secret" });
		expect(harness.calls[0].headers.get("TypeSafe-Danger-Zone-Images")).toBe("true");
		expect(bodyOf(harness.calls[0])).toEqual({
			model: "jev-latest",
			state,
			questions,
			assets: { [reference]: { type: "image", format: "png", data_base64: JEV_PNG } },
		});
	});

	const asset = (data_base64: string, extra: object = {}) => ({
		assets: { attachment: { format: "png", data_base64, ...extra } },
	});
	it.each([
		{
			name: "malformed inline assets",
			key: "typesafe",
			bodies: [
				{ ...REQUEST, ...asset("AQ=I") },
				{ ...REQUEST, assets: { attachment: { format: "gif", data_base64: PNG_DATA } } },
				{ ...REQUEST, ...asset(PNG_DATA, { part: "multipart-only" }) },
				{ ...REQUEST, assets: [{ format: "png", data_base64: PNG_DATA }] },
			],
		},
		{
			name: "an unreferenced inline asset",
			key: "typesafe",
			bodies: [{ ...REQUEST, ...asset(JEV_PNG) }],
			message: 'image asset "attachment" is not referenced',
		},
		{
			name: "inline assets above Jev's per-image cap",
			key: "typesafe",
			bodies: [
				{
					state: { evidence: "attachment" },
					questions: REQUEST.questions,
					...asset(Buffer.alloc(16 * 1024 * 1024 + 1).toString("base64")),
				},
			],
			message: "images[0] is 16777217 bytes",
		},
		{
			name: "a Jev image below the catalog minimum",
			key: "typesafe",
			bodies: [{ state: "Inspect this tiny image.", questions: REQUEST.questions, images: [PNG_IMAGE] }],
			message: "at least 78400 pixels",
		},
		{
			name: "asset maps for wires that cannot preserve them",
			key: "openrouter",
			model: OPENROUTER_JEV.id,
			bodies: [
				{ state: { evidence: { asset_ref: "attachment" } }, questions: REQUEST.questions, ...asset(PNG_DATA) },
			],
			message: "asset",
		},
		{
			name: "image input for a model without image capability",
			model: "openai-text-only",
			bodies: [{ ...REQUEST, images: [PNG_IMAGE] }],
			message: "does not support image inputs",
		},
	])(
		"rejects $name with 422 before credential lookup",
		async ({ key, model = "typesafe/jev-latest", bodies, message }) => {
			const harness = await boot();
			if (key) harness.storage.keys.removeRuntime(key);
			const credentialLookup = vi.spyOn(harness.storage.keys, "getWithCredential");
			for (const body of bodies) {
				const response = await harness.post("/v1/systemone", { model, ...body });
				expect(response.status).toBe(422);
				if (message) {
					expect(await response.json()).toMatchObject({
						error: { type: "invalid_request_error", message: expect.stringContaining(message) },
					});
				}
			}
			expect(credentialLookup).not.toHaveBeenCalled();
			expect(harness.calls).toHaveLength(0);
		},
	);

	it("serves the OpenRouter Decisions path with the same handler", async () => {
		const harness = await boot();
		expect((await harness.post("/alpha/decisions", { model: "jev-latest", ...REQUEST })).status).toBe(200);
		expect(harness.calls).toHaveLength(1);
	});

	it("routes OpenRouter Jev image judgments through Decisions without TypeSafe image opt-in", async () => {
		const harness = await boot();
		expect(OPENROUTER_JEV.input).toContain("image");
		const state = { ticket: "payouts" };
		const response = await harness.post("/v1/systemone", {
			model: OPENROUTER_JEV.id,
			state,
			questions: REQUEST.questions,
			images: [{ type: "image", data: JEV_PNG, mimeType: "image/png" }],
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(UPSTREAM_ANSWER);
		expect(harness.calls).toMatchObject([{ url: `${OPENROUTER_JEV.baseUrl}/decisions`, auth: "Bearer or-secret" }]);
		expect(harness.calls[0].headers.get("TypeSafe-Danger-Zone-Images")).toBeNull();
		expect(bodyOf(harness.calls[0])).toEqual({
			model: OPENROUTER_JEV.id,
			state: [state, { type: "image_url", image_url: { url: `data:image/png;base64,${JEV_PNG}` } }],
			questions: REQUEST.questions,
		});
	});

	it("translates embedded images with case-insensitive MIME types and questions to OpenAI Decisions input", async () => {
		const harness = await boot(() => Response.json(OPENAI_ANSWER));
		const state = "Check this image for urgency.";
		const response = await harness.post("/v1/systemone", {
			model: "openai-vision",
			state,
			questions: { urgent: { type: "noul", instructions: "Does the image convey urgency?" } },
			images: [{ ...PNG_IMAGE, mimeType: "IMAGE/PNG" }],
		});

		expect(response.status).toBe(200);
		expect(harness.calls).toMatchObject([
			{ url: "https://api.openai.com/v1/decisions", auth: "Bearer openai-secret" },
		]);
		expect(bodyOf(harness.calls[0])).toEqual({
			model: "gpt-6-luna",
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: state },
						{ type: "input_image", image_url: `data:image/png;base64,${PNG_DATA}` },
					],
				},
			],
			questions: [{ type: "predicate", name: "urgent", instructions: "Does the image convey urgency?" }],
		});
	});

	it("sends the routed model's configured header chain upstream", async () => {
		const harness = await boot(() => Response.json(OPENAI_ANSWER));
		const response = await harness.post("/v1/systemone", {
			model: "openai-configured",
			state: "Payouts failing for 3 days.",
			questions: { urgent: { type: "noul", instructions: "Is this urgent?" } },
		});

		expect(response.status).toBe(200);
		expect(harness.calls[0]?.headers.get("x-configured-route")).toBe("judges");
	});

	it("accepts valid padded and unpadded image data and a supported detail value", async () => {
		const harness = await boot(() => Response.json(OPENAI_ANSWER));
		for (const { data, detail } of [
			{ data: "AQI=", detail: "high" },
			{ data: "AQI", detail: undefined },
		]) {
			const image = { type: "image", data, mimeType: "image/png", detail };
			expect(
				(await harness.post("/v1/systemone", { model: "openai-vision", ...REQUEST, images: [image] })).status,
			).toBe(200);
			expect(bodyOf(harness.calls.at(-1)).input[0].content.at(-1)).toEqual({
				type: "input_image",
				image_url: `data:image/png;base64,${data}`,
				...(detail && { detail }),
			});
		}
		expect(harness.calls).toHaveLength(2);
	});

	it("keeps image-like JSON state separate from top-level image content", async () => {
		const harness = await boot();
		const body = { model: "jev-latest", state: PNG_IMAGE, questions: REQUEST.questions };
		expect((await harness.post("/v1/systemone", body)).status).toBe(200);
		expect(harness.calls.map(bodyOf)).toEqual([body]);
	});

	it("rejects malformed bodies with 422 before touching upstream", async () => {
		const harness = await boot();
		const bodies = [
			REQUEST,
			{ model: "jev-latest", state: "x", questions: { q: { type: "essay", instructions: "write" } } },
			...[
				{ ...PNG_IMAGE, type: "text" },
				{ ...PNG_IMAGE, data: "https://example.test/image.png" },
				{ ...PNG_IMAGE, data: "A==" },
				{ ...PNG_IMAGE, data: "AAAA==" },
				{ ...PNG_IMAGE, data: "AQ=I" },
				{ ...PNG_IMAGE, mimeType: "text/plain" },
				...["medium", null, 42, {}].map(detail => ({ ...PNG_IMAGE, detail })),
			].map(image => ({ model: "jev-latest", ...REQUEST, images: [image] })),
		];
		for (const body of bodies) expect((await harness.post("/v1/systemone", body)).status).toBe(422);
		expect(harness.calls).toHaveLength(0);
	});

	it("refuses models that do not answer judgments and chat routes refuse judge models", async () => {
		const harness = await boot();
		expect((await harness.post("/v1/systemone", { model: "chat-only", ...REQUEST })).status).toBe(422);
		expect((await harness.post("/v1/systemone", { model: "nope", ...REQUEST })).status).toBe(404);
		const judgeOnChat = await harness.post("/v1/chat/completions", {
			model: "jev-latest",
			messages: [{ role: "user", content: "hi" }],
		});
		expect(judgeOnChat.status).toBe(400);
		expect(await judgeOnChat.json()).toMatchObject({ error: { message: expect.stringContaining("/v1/systemone") } });
		expect(harness.calls).toHaveLength(0);
	});

	it("splits judgments above the routed model's catalog question cap", async () => {
		const harness = await boot(call =>
			questionIds(call).length > 16 ? new Response("too many questions", { status: 422 }) : splitAnswer(call),
		);
		const questions = manyQuestions(20);
		const response = await harness.post("/v1/systemone", { model: "openjev-4b", state: "s", questions });
		expect(response.status).toBe(200);
		const body = (await response.json()) as { answers: Record<string, unknown> };
		expect(Object.keys(body.answers).sort()).toEqual(Object.keys(questions).sort());
		expect(harness.calls.map(call => questionIds(call).length).sort((a, b) => b - a)).toEqual([16, 4]);
	});

	it("records the usage of chunks that succeeded when a split judgment fails", async () => {
		const harness = await boot(call =>
			questionIds(call).includes("q32") ? new Response("bad chunk", { status: 400 }) : splitAnswer(call),
		);
		const recorded = recordUsage(harness);
		const response = await harness.post("/v1/systemone", {
			model: "openjev-4b",
			state: "s",
			questions: manyQuestions(40),
		});
		expect(response.status).toBe(400);
		// Chunks of 16, 16 and 8: the two without q32 were billed upstream.
		expect(recorded).toMatchObject([{ usage: { input: 20, output: 2 } }]);
	});

	it("credits the usage to the credential that answered after a rotation", async () => {
		const harness = await boot(call =>
			call.auth === "Bearer key-a" ? new Response("forbidden", { status: 403 }) : Response.json(UPSTREAM_ANSWER),
		);
		const recorded = recordUsage(harness);
		vi.spyOn(harness.storage.limits, "rotate").mockResolvedValue({ switched: true });
		vi.spyOn(harness.storage.keys, "getWithCredential")
			.mockResolvedValueOnce({ apiKey: "key-a", credentialId: 1 })
			.mockResolvedValue({ apiKey: "key-b", credentialId: 2 });
		const response = await harness.post("/v1/systemone", { model: "typesafe/jev-latest", ...REQUEST });
		expect(response.status).toBe(200);
		expect(recorded).toMatchObject([{ credentialId: 2 }]);
	});

	it("names no credential for a split judgment that spanned two", async () => {
		const harness = await boot(call => {
			if (!questionIds(call).includes("q32")) return splitAnswer(call);
			return new Response("refused", { status: call.auth === "Bearer key-a" ? 403 : 400 });
		});
		const recorded = recordUsage(harness);
		vi.spyOn(harness.storage.limits, "rotate").mockResolvedValue({ switched: true });
		vi.spyOn(harness.storage.keys, "getWithCredential")
			.mockResolvedValueOnce({ apiKey: "key-a", credentialId: 1 })
			.mockResolvedValue({ apiKey: "key-b", credentialId: 2 });
		const response = await harness.post("/v1/systemone", {
			model: "openjev-4b",
			state: "s",
			questions: manyQuestions(40),
		});
		expect(response.status).toBe(400);
		// key-a answered two chunks; the third moved to key-b and failed there.
		expect(recorded).toMatchObject([{ usage: { input: 20, output: 2 } }]);
		expect(recorded[0]?.credentialId).toBeUndefined();
	});

	it("rotates away from the bearer each chunk sent, not the one a sibling rotated to", async () => {
		const { storage } = await boot();
		const rotatedFrom: (string | undefined)[] = [];
		vi.spyOn(storage.limits, "rotate").mockImplementation(async (_provider, _sessionId, options) => {
			rotatedFrom.push(options?.apiKey);
			return { switched: true };
		});
		vi.spyOn(storage.keys, "getWithCredential").mockImplementation(async () => ({ apiKey: "key-b" }));
		const resolve = buildGatewayApiKeyResolver(
			{ storage },
			JEV,
			"session",
			{ apiKey: "key-a" },
			new AbortController().signal,
			"systemone",
			"peer",
		);
		const forbidden = Object.assign(new Error("403 forbidden"), { status: 403 });
		// Chunk 1 fails with key-a and rotates the shared resolver to key-b.
		expect(await resolve({ lastChance: true, error: forbidden, previousKey: "key-a" })).toMatchObject({
			apiKey: "key-b",
		});
		// Chunk 2's 403 arrives later, but it too was sent with key-a.
		await resolve({ lastChance: true, error: forbidden, previousKey: "key-a" });
		expect(rotatedFrom).toEqual(["key-a", "key-a"]);
	});

	it("maps upstream failures onto TypeSafe's status codes", async () => {
		const harness = await boot(() => new Response(JSON.stringify({ error: "overloaded" }), { status: 529 }));
		expect((await harness.post("/v1/systemone", { model: "jev-latest", ...REQUEST })).status).toBe(529);
		// 529 is transient: the client retried before giving up.
		expect(harness.calls.length).toBeGreaterThan(1);
	});
});
