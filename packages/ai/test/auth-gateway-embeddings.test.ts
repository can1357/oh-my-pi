import { afterEach, describe, expect, it, vi } from "bun:test";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { logger } from "@oh-my-pi/pi-utils";
import { type Gateway, startGateway } from "./helpers/tai7";

const embeddingModel = (provider: string, id: string, api: Api = "openai-embeddings"): Model<Api> =>
	buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: null,
		kind: "embedding",
		supportsTools: false,
	} satisfies ModelSpec<Api>);

const FLOAT_ANSWER = {
	object: "list",
	data: [{ object: "embedding", index: 0, embedding: [0.125, -0.25, 0.5] }],
	usage: { prompt_tokens: 5, total_tokens: 5 },
};
const BASE64_ANSWER = {
	object: "list",
	data: [{ object: "embedding", index: 0, embedding: "AACAPwAAAEA=" }],
	usage: { prompt_tokens: 4, total_tokens: 4, cost: 0.00000004 },
};
const HELLO = { model: "openai/text-embedding-3-small", input: "hello" };

describe("auth-gateway POST /v1/embeddings", () => {
	let gw: Gateway | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await gw?.close();
		gw = undefined;
	});
	const boot = async (trustProxyHeaders = false) => {
		gw = await startGateway({
			trustProxyHeaders,
			keys: { openai: "openai-secret", openrouter: "openrouter-secret" },
			models: [
				embeddingModel("openai", "text-embedding-3-small"),
				embeddingModel("openrouter", "qwen/qwen3-embedding-8b"),
				embeddingModel("openai", "gpt-5.5", "openai-responses"),
			],
			upstream: call =>
				(call.json as { encoding_format?: string }).encoding_format === "base64"
					? Response.json({ ...BASE64_ANSWER, model: "qwen/qwen3-embedding-8b" })
					: Response.json({ ...FLOAT_ANSWER, model: "text-embedding-3-small" }),
		});
		return gw;
	};
	/** Collects log events with one of `messages` until the returned dispose runs. */
	const captureLogs = (...messages: string[]) => {
		const events: logger.LogEvent[] = [];
		const dispose = logger.registerLogSink(event => {
			if (messages.includes(event.message)) events.push(event);
		});
		return { events, dispose };
	};

	it.each([
		{
			name: "forwards OpenAI float requests and records calculated usage",
			body: {
				model: "openai/text-embedding-3-small",
				input: "hello embeddings",
				encoding_format: "float",
				dimensions: 3,
				user: "test-user",
			},
			answer: FLOAT_ANSWER,
			upstream: { url: "https://api.openai.com/v1/embeddings", auth: "Bearer openai-secret" },
			observed: { provider: "openai", model: "text-embedding-3-small", costUsd: 0.0000001 },
		},
		{
			name: "passes OpenRouter base64 embeddings and provider-reported cost through",
			body: { model: "openrouter/qwen/qwen3-embedding-8b", input: [[101, 202, 303]], encoding_format: "base64" },
			answer: BASE64_ANSWER,
			upstream: { url: "https://openrouter.ai/api/v1/embeddings", auth: "Bearer openrouter-secret" },
			observed: { provider: "openrouter", model: "qwen/qwen3-embedding-8b", costUsd: 0.00000004 },
		},
	])("$name", async ({ body, answer, upstream, observed }) => {
		const harness = await boot();
		const recorded: object[] = [];
		vi.spyOn(harness.storage.usage, "observe").mockImplementation(entry => recorded.push(entry));
		const response = await harness.post("/v1/embeddings", body, { "x-omp-app": "vector-client" });

		expect(response.status).toBe(200);
		// The client sees the model id it asked for; upstream gets the bare id.
		expect(await response.json()).toEqual({ ...answer, model: body.model });
		const [provider] = body.model.split("/");
		expect(harness.calls).toMatchObject([
			{ ...upstream, json: { ...body, model: body.model.slice(provider.length + 1) } },
		]);
		expect(recorded).toMatchObject([{ ...observed, client: { app: "vector-client" } }]);
	});

	it("rejects unknown and non-embedding models before upstream dispatch", async () => {
		const harness = await boot();
		for (const [model, code] of [
			["missing-model", 404],
			["openai/gpt-5.5", 400],
		] as const) {
			const response = await harness.post("/v1/embeddings", { model, input: "hello" });
			expect(response.status).toBe(code);
			expect(await response.json()).toMatchObject({ error: { code, type: "invalid_request_error" } });
		}
		expect(harness.calls).toHaveLength(0);
	});

	it("confines the gateway bearer after authorization and before provider dispatch", async () => {
		const harness = await boot();
		const credentialLookup = vi.spyOn(harness.storage.keys, "getWithCredential");
		const leaks: Array<[route: string, headers?: Record<string, string>]> = [
			["/v1/embeddings", { "openai-organization": "org-gw-token" }],
			["/v1/embeddings", { "x-stainless-custom": "gw-token" }],
			["/v1/embeddings", { "x-omp-install-id": "gw-token" }],
			["/v1/embeddings", { forwarded: "for=gw-token" }],
			["/v1/embeddings?client=gw-token"],
			["/v1/embeddings?client=gw%2Dtoken"],
			["/v1/embeddings?client=gw%2Dtoken&junk=%zz"],
			["/v1/gw-token"],
			["/v1/videos/gw%2Dtoken%zz"],
		];
		for (const [route, headers] of leaks) {
			const response = await harness.post(route, HELLO, headers);
			expect(response.status).toBe(400);
			expect(await response.text()).not.toContain("gw-token");
		}
		expect(credentialLookup).not.toHaveBeenCalled();
		expect(harness.calls).toHaveLength(0);

		expect((await harness.post("/v1/embeddings", HELLO, { "user-agent": "gw-token" })).status).toBe(200);
		expect(harness.calls).toHaveLength(1);
	});

	it("logs unauthorized requests without leaked credentials or untrusted paths", async () => {
		const harness = await boot();
		const { events, dispose } = captureLogs("auth-gateway request unauthorized");
		try {
			for (const route of ["/v1/gw-token?client=gw-token", "/v1/models?client=gw-token"]) {
				const response = await fetch(`${harness.url}${route}`, {
					headers: { Authorization: "Bearer wrong", "x-forwarded-for": "gw-token", "x-real-ip": "gw-token" },
				});
				expect(response.status).toBe(401);
			}
			expect(events.map(event => event.context?.path)).toEqual(["<unrouted>", "/v1/models"]);
			for (const event of events) {
				expect(event.context?.peer).toBe("127.0.0.1");
				expect(JSON.stringify(event)).not.toContain("gw-token");
			}
			expect(harness.calls).toHaveLength(0);
		} finally {
			dispose();
		}
	});

	it("uses proxy peer headers for authenticated requests only with explicit trust", async () => {
		const harness = await boot(true);
		const { events, dispose } = captureLogs("auth-gateway request", "auth-gateway request unauthorized");
		const forwarded = { "x-forwarded-for": "203.0.113.42, 10.0.0.1" };
		try {
			const unauthorized = await fetch(`${harness.url}/v1/models`, {
				headers: { Authorization: "Bearer wrong", ...forwarded },
			});
			expect(unauthorized.status).toBe(401);
			expect(events.at(-1)?.context?.peer).toBe("127.0.0.1");
			expect((await harness.post("/v1/embeddings", HELLO, forwarded)).status).toBe(200);
			expect(events.at(-1)?.context?.peer).toBe("203.0.113.42");
		} finally {
			dispose();
		}
	});
});

describe("embedding request headers", () => {
	it("sends one Authorization and one Content-Type when the model configures them in lowercase", async () => {
		let sent = new Headers();
		const fetchImpl: FetchImpl = async (_input, init) => {
			sent = new Headers(init?.headers);
			return Response.json({ ...FLOAT_ANSWER, model: "text-embedding-3-small" });
		};
		const model: Model<Api> = {
			...embeddingModel("openai", "text-embedding-3-small"),
			headers: { authorization: "Bearer configured", "content-type": "application/json" },
		};
		await embed(model, { input: "hello", encodingFormat: "float" }, { apiKey: "k", fetch: fetchImpl });

		expect(sent.get("authorization")).toBe("Bearer configured");
		expect(sent.get("content-type")).toBe("application/json");
	});
});
