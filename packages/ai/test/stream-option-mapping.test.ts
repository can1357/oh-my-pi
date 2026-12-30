import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import {
	clearGitLabDuoDirectAccessCache,
	getGitLabDuoModels,
	streamGitLabDuo,
} from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	type GetChatMessageRequest,
	GetChatMessageRequestSchema,
	GetChatMessageResponseSchema,
	GetUserJwtResponseSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { responsesSse } from "./helpers/tai12";
import { captureFetch, userContext } from "./helpers/uai9";

const context: Context = userContext("hello");

interface GoogleWire {
	serviceTier?: string;
	generationConfig?: {
		thinkingConfig?: { thinkingBudget?: number; thinkingLevel?: string };
	};
}

function bundled(provider: "google" | "google-vertex", id: string): Model<Api> {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`missing bundled model ${provider}/${id}`);
	return model;
}

async function googleWire(model: Model<Api>, reasoning: Effort): Promise<{ body: GoogleWire; header: string | null }> {
	const { fetch, requests } = captureFetch(() =>
		Response.json({ error: { message: "bad request" } }, { status: 400 }),
	);
	await streamSimple(model, context, {
		apiKey: "test-token",
		reasoning,
		serviceTier: "priority",
		maxTokens: 512,
		fetch,
	}).result();
	const request = requests[0];
	if (!request) throw new Error("Google did not send a request");
	return { body: request.body as GoogleWire, header: request.headers.get("X-Vertex-AI-LLM-Shared-Request-Type") };
}

describe("Google service tier through option mapping", () => {
	it("keeps priority on a budget-thinking Gemini request", async () => {
		const { body } = await googleWire(bundled("google", "gemini-2.5-flash"), Effort.High);

		// Thinking must still be on: the off path already forwarded the tier, and
		// that is not the request users lose it on.
		expect(body.generationConfig?.thinkingConfig?.thinkingBudget).toBeGreaterThan(0);
		expect(body.serviceTier).toBe("priority");
	});

	it("keeps priority on a level-thinking Gemini request", async () => {
		const { body } = await googleWire(bundled("google", "gemini-3.1-pro-preview"), Effort.High);

		expect(body.generationConfig?.thinkingConfig?.thinkingLevel).toBe("HIGH");
		expect(body.serviceTier).toBe("priority");
	});

	it("keeps the Vertex priority header on a budget-thinking request", async () => {
		const model = {
			...bundled("google", "gemini-2.5-flash"),
			api: "google-vertex",
			provider: "google-vertex",
		} satisfies Model<Api>;
		const { body, header } = await googleWire(model, Effort.High);

		expect(body.generationConfig?.thinkingConfig?.thinkingBudget).toBeGreaterThan(0);
		expect(body.serviceTier).toBeUndefined();
		expect(header).toBe("priority");
	});
});

function ollamaModel(): Model<"ollama-chat"> {
	const built = buildModel({
		id: "reasoning-probe",
		name: "Reasoning probe",
		api: "ollama-chat",
		provider: "ollama",
		baseUrl: "http://127.0.0.1:11434",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8_192,
		maxTokens: 8_192,
	});
	return {
		...built,
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
	};
}

describe("Ollama reasoning-off", () => {
	it.each(["disableReasoning", "forceReasoningOff"] as const)("sends think false for %s", async flag => {
		const { fetch, requests } = captureFetch(
			() => new Response('{"message":{"content":"ok"},"done":true,"prompt_eval_count":1,"eval_count":1}\n'),
		);
		await streamSimple(ollamaModel(), context, {
			apiKey: "test-token",
			reasoning: Effort.High,
			[flag]: true,
			fetch,
		}).result();

		expect((requests[0]?.body as { think?: unknown } | undefined)?.think).toBe(false);
	});
});

const AUTH_PAYLOAD = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "user-jwt" }));
const CHAT_FRAME = frameConnectMessage(
	toBinary(
		GetChatMessageResponseSchema,
		create(GetChatMessageResponseSchema, { messageId: "msg-1", stopReason: StopReason.STOP_PATTERN }),
	),
);

function frameConnectMessage(payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(5 + payload.length);
	const view = new DataView(out.buffer);
	view.setUint8(0, 0);
	view.setUint32(1, payload.length, false);
	out.set(payload, 5);
	return out;
}

function decodeChat(body: unknown): GetChatMessageRequest {
	const framed = body instanceof Uint8Array ? body : new Uint8Array(body as ArrayBuffer);
	const length = new DataView(framed.buffer, framed.byteOffset, framed.byteLength).getUint32(1, false);
	const message = framed.subarray(5, 5 + length);
	return fromBinary(GetChatMessageRequestSchema, framed[0] & 0x01 ? gunzipSync(message) : message);
}

function devinModel(): Model<"devin-agent"> {
	const built = buildModel({
		id: "devin-effort-probe",
		name: "Devin effort probe",
		api: "devin-agent",
		provider: "devin",
		baseUrl: "https://server.codeium.com",
		requestModelId: "sku-off",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8_192,
		maxTokens: 8_192,
	});
	return {
		...built,
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: [Effort.Low, Effort.High],
			effortRouting: { off: "sku-off", high: "sku-thinking" },
		},
	};
}

async function devinChatUid(flag?: "disableReasoning" | "forceReasoningOff"): Promise<string | undefined> {
	const { fetch, requests } = captureFetch(request => {
		if (request.url.includes("GetUserJwt")) return new Response(AUTH_PAYLOAD);
		if (request.url.includes("GetChatMessage")) return new Response(CHAT_FRAME);
		throw new Error(`unexpected Devin request ${request.url}`);
	});
	await streamSimple(devinModel(), context, {
		apiKey: "test-token",
		reasoning: Effort.High,
		...(flag ? { [flag]: true } : {}),
		fetch,
	}).result();
	const chat = requests.find(request => request.url.includes("GetChatMessage"));
	if (!chat) throw new Error("Devin did not send a chat request");
	return decodeChat(chat.body).chatModelUid;
}

describe("Devin reasoning-off wire model", () => {
	it("uses the thinking sku when reasoning stays on", async () => {
		expect(await devinChatUid()).toBe("sku-thinking");
	});

	it.each(["disableReasoning", "forceReasoningOff"] as const)("uses the off sku for %s", async flag => {
		expect(await devinChatUid(flag)).toBe("sku-off");
	});
});

function duoModel(id: string): Model<Api> {
	const model = getGitLabDuoModels().find(candidate => candidate.id === id);
	if (!model) throw new Error(`missing GitLab Duo model ${id}`);
	return { ...model, preferWebsockets: false };
}

afterEach(() => {
	clearGitLabDuoDirectAccessCache();
});

describe("custom Responses Persistent reasoning", () => {
	const spec = {
		id: "gpt-6.3-astra",
		name: "Custom GPT",
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		provider: "custom",
		api: "openai-responses" as const,
		baseUrl: "https://api.example.invalid/v1",
		reasoning: true,
	};

	it("sends disabled only for an explicit Persistent selection", async () => {
		const model = buildModel({ ...spec, supportsPersistentThinking: true });
		const turn: Context = {
			messages: [
				...context.messages,
				{ role: "developer", synthetic: true, userInitiated: true, content: "Continue", timestamp: 1 },
				{
					role: "developer",
					synthetic: true,
					persistentControl: true,
					content: "Task deadline: 12:00",
					timestamp: 2,
				},
				{ role: "developer", synthetic: true, content: "Time reminder", timestamp: 3 },
			],
		};
		const { fetch, requests } = captureFetch(() => responsesSse("sent"));
		for (const reasoning of [Effort.High, Effort.Persistent, Effort.Max]) {
			const result = await streamSimple(model, turn, { apiKey: "test", reasoning, fetch }).result();
			expect(result.stopReason).toBe("stop");
			expect(requests.at(-1)?.body).toMatchObject({
				reasoning: { effort: reasoning === Effort.Persistent ? "disabled" : reasoning },
				input: [{ role: "user" }, { role: "user" }, { role: "developer" }, { role: "user" }],
			});
		}
	});

	it("rejects Persistent before sending to a default Responses endpoint", () => {
		const { fetch, requests } = captureFetch(() => responsesSse("sent"));
		expect(() =>
			streamSimple(buildModel(spec), context, { apiKey: "test", reasoning: Effort.Persistent, fetch }),
		).toThrow(/persistent/i);
		expect(requests).toHaveLength(0);
	});
});

describe("GitLab Duo unused persistent reasoning", () => {
	it("sends the chat when thinking is off instead of rejecting after the token fetch", async () => {
		clearGitLabDuoDirectAccessCache();
		const { fetch, requests } = captureFetch(request => {
			if (request.url.includes("/direct_access")) {
				return Response.json({ token: "direct-access-token", headers: {} });
			}
			return responsesSse("sent");
		});
		const result = await streamSimple(duoModel("duo-chat-gpt-5-codex"), context, {
			apiKey: "test-token",
			reasoning: Effort.Persistent,
			forceReasoningOff: true,
			fetch,
		}).result();

		const direct = requests.findIndex(request => request.url.includes("/direct_access"));
		const chat = requests.find(request => request.url.includes("/ai/v1/proxy/"));
		expect(direct).toBeGreaterThanOrEqual(0);
		expect(chat?.url).toContain("/ai/v1/proxy/");
		expect(requests.indexOf(chat!)).toBeGreaterThan(direct);
		expect(chat?.body).toMatchObject({ reasoning: { effort: "none" } });
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "sent" }));
	});

	it("sends the chat from the GitLab Duo transport when the persistent setting is still present", async () => {
		// stream() and streamGitLabDuo bypass the pre-dispatch clear. Without the
		// guard in the transport, the token is fetched and then the unused setting
		// is rejected before the proxy chat.
		clearGitLabDuoDirectAccessCache();
		const { fetch, requests } = captureFetch(request => {
			if (request.url.includes("/direct_access")) {
				return Response.json({ token: "direct-access-token", headers: {} });
			}
			return responsesSse("sent");
		});
		const result = await streamGitLabDuo(duoModel("duo-chat-gpt-5-codex"), context, {
			apiKey: "test-token",
			reasoning: Effort.Persistent,
			forceReasoningOff: true,
			fetch,
		}).result();

		const direct = requests.findIndex(request => request.url.includes("/direct_access"));
		const chat = requests.find(request => request.url.includes("/ai/v1/proxy/"));
		expect(direct).toBeGreaterThanOrEqual(0);
		expect(chat?.body).toMatchObject({ reasoning: { effort: "none" } });
		expect(requests.indexOf(chat!)).toBeGreaterThan(direct);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "sent" }));
	});

	it("still rejects persistent reasoning when thinking stays on, before any token fetch", () => {
		clearGitLabDuoDirectAccessCache();
		let fetched = false;
		const fetch = async () => {
			fetched = true;
			return new Response("no", { status: 500 });
		};
		expect(() =>
			streamSimple(duoModel("duo-chat-gpt-5-codex"), context, {
				apiKey: "test-token",
				reasoning: Effort.Persistent,
				fetch,
			}),
		).toThrow(/persistent/i);
		expect(fetched).toBe(false);
	});
});
