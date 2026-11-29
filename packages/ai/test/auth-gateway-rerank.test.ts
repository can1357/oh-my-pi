import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseRequest, RerankWireError } from "@oh-my-pi/pi-ai/providers/rerank-server";
import { rerankOpenRouter } from "@oh-my-pi/pi-ai/rerank";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type Gateway, startGateway } from "./helpers/tai7";

const rerankModel = (
	provider: string,
	id: string,
	api: Api = "openrouter-rerank",
	headers?: Record<string, string>,
): Model<Api> =>
	buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: null,
		kind: "rerank",
		...(headers && { headers }),
	} satisfies ModelSpec<Api>);

const RESULTS = [
	{ index: 1, relevance_score: 0.98, document: { text: "Berlin is in Germany." } },
	{ index: 0, relevance_score: 0.41, document: { text: "Paris is in France." } },
];
const rerankAnswer = () =>
	Response.json({
		model: "cohere/rerank-v3.5",
		results: RESULTS,
		usage: { search_units: 1, total_tokens: 17, cost: 0.004 },
	});
const CAPITALS = { query: "European capitals", documents: ["Paris is in France.", "Berlin is in Germany."] };

describe("auth-gateway POST /v1/rerank", () => {
	let gw: Gateway | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await gw?.close();
		gw = undefined;
	});
	const boot = async (modelHeaders?: Record<string, string>) => {
		gw = await startGateway({
			keys: { openrouter: "openrouter-secret" },
			models: [
				rerankModel("openrouter", "cohere/rerank-v3.5", "openrouter-rerank", modelHeaders),
				rerankModel("openrouter", "not-rerank-wire", "openrouter"),
			],
			upstream: rerankAnswer,
		});
		return gw;
	};

	it("normalizes documents, passes top_n, echoes requested documents, and records usage", async () => {
		const harness = await boot();
		const observed: object[] = [];
		vi.spyOn(harness.storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		const response = await harness.post(
			"/v1/rerank",
			{
				model: "openrouter/cohere/rerank-v3.5",
				query: CAPITALS.query,
				documents: ["Paris is in France.", { text: "Berlin is in Germany." }],
				top_n: 2,
				return_documents: true,
			},
			{ "x-omp-app": "search-client" },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			model: "openrouter/cohere/rerank-v3.5",
			results: RESULTS,
			usage: { total_tokens: 17, cost: 0.004 },
		});
		expect(harness.calls).toMatchObject([
			{
				url: "https://openrouter.ai/api/v1/rerank",
				auth: "Bearer openrouter-secret",
				json: { model: "cohere/rerank-v3.5", ...CAPITALS, top_n: 2, return_documents: true },
			},
		]);
		expect(observed).toMatchObject([
			{ provider: "openrouter", model: "cohere/rerank-v3.5", costUsd: 0.004, client: { app: "search-client" } },
		]);
	});

	it("sends the model's configured headers upstream, and a configured Authorization replaces the bearer", async () => {
		const harness = await boot({ "X-Tenant": "t1", authorization: "Token custom-secret" });
		expect(
			(await harness.post("/v1/rerank", { model: "cohere/rerank-v3.5", query: "q", documents: ["d"] })).status,
		).toBe(200);
		expect(harness.calls[0]?.headers.get("x-tenant")).toBe("t1");
		expect(harness.calls[0]?.auth).toBe("Token custom-secret");
	});

	it("omits returned documents when return_documents is false", async () => {
		const harness = await boot();
		const response = await harness.post("/v1/rerank", {
			model: "cohere/rerank-v3.5",
			...CAPITALS,
			return_documents: false,
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			model: "cohere/rerank-v3.5",
			results: RESULTS.map(({ document: _, ...result }) => result),
			usage: { total_tokens: 17, cost: 0.004 },
		});
		expect(harness.calls[0]?.json).toMatchObject({ return_documents: false });
	});

	it.each([
		{ name: "unknown models", model: "missing-model", code: 404 },
		{ name: "models on the wrong API", model: "not-rerank-wire", code: 400 },
		{
			name: "request bodies larger than 8 MiB",
			model: "cohere/rerank-v3.5",
			code: 413,
			document: "x".repeat(8 * 1024 * 1024),
		},
	])("rejects $name before dispatch", async ({ model, code, document = "d" }) => {
		const harness = await boot();
		const response = await harness.post("/v1/rerank", { model, query: "q", documents: [document] });
		expect(response.status).toBe(code);
		expect(await response.json()).toMatchObject({ error: { code, type: "invalid_request_error" } });
		expect(harness.calls).toHaveLength(0);
	});

	it("stops reading a streamed body with no Content-Length once its chunks pass the limit", async () => {
		const chunk = new Uint8Array(3 * 1024 * 1024).fill(0x20);
		let pulled = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			},
		});
		const req = new Request("http://gateway.test/v1/rerank", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body,
		});
		expect(req.headers.get("content-length")).toBeNull();

		const failure = await parseRequest(req).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(RerankWireError);
		expect(failure).toMatchObject({ status: 413 });
		// Each 3 MiB chunk fits; the third crosses 8 MiB and must end the read.
		expect(cancelled).toBe(true);
		expect(pulled).toBeLessThan(6);
	});
});

describe("rerankOpenRouter", () => {
	it("never sends a keyless provider's sentinel as a bearer", async () => {
		const sent: Array<string | null> = [];
		const fetchImpl: FetchImpl = async (_input, init) => {
			sent.push(new Headers(init?.headers).get("authorization"));
			return rerankAnswer();
		};
		const request = { query: "q", documents: ["d"] };
		await rerankOpenRouter(rerankModel("local-rerank", "cohere/rerank-v3.5"), request, {
			apiKey: "N/A",
			fetch: fetchImpl,
		});
		const customAuth = rerankModel("local-rerank", "cohere/rerank-v3.5", "openrouter-rerank", {
			authorization: "Token custom-secret",
		});
		await rerankOpenRouter(customAuth, request, { apiKey: "N/A", fetch: fetchImpl });
		expect(sent).toEqual([null, "Token custom-secret"]);
	});

	it("reports the requested model when the answer carries no model field", async () => {
		const fetchImpl: FetchImpl = async () =>
			Response.json({
				id: "rerank-1",
				results: [{ index: 1, relevance_score: 0.9 }],
				meta: { billed_units: { search_units: 1 } },
			});
		const result = await rerankOpenRouter(
			rerankModel("cohere", "rerank-v3.5"),
			{ query: "q", documents: ["a", "b"] },
			{ apiKey: "key", fetch: fetchImpl },
		);
		expect(result.model).toBe("rerank-v3.5");
		expect(result.results).toEqual([{ index: 1, relevanceScore: 0.9 }]);
	});
});
