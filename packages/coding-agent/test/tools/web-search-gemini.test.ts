import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type AuthStorage, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { serializeCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersWebSearchProviderChoice } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { runSearchQuery, WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import { GeminiProvider, searchGemini } from "@oh-my-pi/pi-coding-agent/web/search/providers/gemini";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const devBase = "https://generativelanguage.googleapis.com/v1beta";
const endpoint = (id: string, base = devBase) => `${base}/models/${id}:streamGenerateContent?alt=sse`;
const answer = "Developer answer";
const sse = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
const content = (text: string) => ({ role: "model", parts: [{ text }] });
const grounding = (uri: string, title: string, text: string) => ({
	groundingChunks: [{ web: { uri, title } }],
	groundingSupports: [{ segment: { text }, groundingChunkIndices: [0] }],
});
const developerResponse = (modelVersion?: string) =>
	sse({
		candidates: [
			{
				content: content(answer),
				groundingMetadata: {
					...grounding("https://bun.sh", "Bun", answer),
					webSearchQueries: ["latest Bun version"],
				},
			},
		],
		usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
		modelVersion,
	});
const responseStream = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });

function geminiDeveloperModel(id: string, provider = "google", baseUrl = devBase): Model<"google-generative-ai"> {
	return buildModel({
		id,
		name: id,
		api: "google-generative-ai",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

const developerModel = geminiDeveloperModel("gemini-2.5-flash");

/** Project and location variables that change the Vertex URL; cleared so the developer's shell cannot leak in. */
const vertexScopeEnv = [
	"GOOGLE_CLOUD_PROJECT",
	"GCP_PROJECT",
	"GCLOUD_PROJECT",
	"GOOGLE_VERTEX_LOCATION",
	"GOOGLE_CLOUD_LOCATION",
	"VERTEX_LOCATION",
];

/** Unsets the Vertex scope variables and returns the function that restores them. */
function clearVertexScopeEnv(): () => void {
	const saved = vertexScopeEnv.map(name => [name, Bun.env[name]] as const);
	for (const name of vertexScopeEnv) delete Bun.env[name];
	return () => {
		for (const [name, value] of saved) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
	};
}

type CapturedRequest = {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown> | null;
};

describe("searchGemini tools serialization", () => {
	let capturedRequest: CapturedRequest | null = null;

	let apiKeyAuthStorage: AuthStorage;
	let apiKeyRegistry: ModelRegistry;

	beforeEach(() => {
		apiKeyAuthStorage = createInMemoryAuthStorage();
		apiKeyAuthStorage.keys.setRuntime("google", "test-gemini-api-key");
		apiKeyRegistry = new ModelRegistry(apiKeyAuthStorage);
	});

	function mockGeminiFetch(responseText = developerResponse(developerModel.id)): FetchImpl {
		capturedRequest = null;
		return (url, init) => {
			const headers = new Headers(init?.headers);
			capturedRequest = {
				url: String(url),
				headers: Object.fromEntries(headers.entries()),
				body: init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
			};
			return Promise.resolve(responseStream(responseText));
		};
	}

	afterEach(() => {
		capturedRequest = null;
		vi.restoreAllMocks();
		apiKeyAuthStorage.close();
	});

	function makeParams(query: string, model: Model = developerModel, modelRegistry = apiKeyRegistry) {
		return {
			query,
			authStorage: modelRegistry.authStorage,
			model,
			modelRegistry,
			system_prompt: "Gemini test prompt",
		};
	}

	it("treats a standard Google developer API key as available", () => {
		const provider = new GeminiProvider();
		expect(provider.isAvailable(apiKeyAuthStorage, developerModel)).toBe(true);
	});

	it("routes API key auth through the developer API with Google Search grounding", async () => {
		const fetchMock = mockGeminiFetch();
		const response = await searchGemini({
			...makeParams("developer api"),
			fetch: fetchMock,
		});

		expect(capturedRequest?.url).toBe(endpoint("gemini-2.5-flash"));
		expect(capturedRequest?.headers["x-goog-api-key"]).toBe("test-gemini-api-key");
		expect(capturedRequest?.body).toMatchObject({
			tools: [{ googleSearch: {} }],
		});
		expect(response).toMatchObject({
			answer: "Developer answer",
			sources: [{ title: "Bun", url: "https://bun.sh" }],
			searchQueries: ["latest Bun version"],
			usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
		});
	});

	it("rotates credentials for the selected developer model without changing its wire id", async () => {
		const authorizationHeaders: string[] = [];
		const requestUrls: string[] = [];
		let requestCount = 0;
		vi.spyOn(apiKeyRegistry, "getApiKeyWithCredentialForProvider")
			.mockResolvedValueOnce({ apiKey: "initial-gemini-key" })
			.mockResolvedValueOnce({ apiKey: "refreshed-gemini-key" })
			.mockResolvedValueOnce({ apiKey: "rotated-gemini-key" });
		const rotateSpy = vi.spyOn(apiKeyAuthStorage.limits, "rotate").mockResolvedValue({ switched: true });
		const fetchMock: FetchImpl = (url, init) => {
			requestCount += 1;
			requestUrls.push(String(url));
			authorizationHeaders.push(new Headers(init?.headers).get("x-goog-api-key") ?? "");
			if (requestCount < 3) return Promise.resolve(new Response("unauthorized", { status: 401 }));
			return Promise.resolve(responseStream(developerResponse(developerModel.id)));
		};
		const selectedModel = geminiDeveloperModel("gemini-selected");

		const response = await searchGemini({
			...makeParams("credential rotation", selectedModel),
			fetch: fetchMock,
		});

		expect(authorizationHeaders).toEqual(["initial-gemini-key", "refreshed-gemini-key", "rotated-gemini-key"]);
		expect(requestUrls).toEqual(Array(3).fill(endpoint("gemini-selected")));
		expect(rotateSpy).toHaveBeenCalledTimes(1);
		expect(response.answer).toBe("Developer answer");
	});

	it("routes Cloudflare AI Gateway auth through AuthStorage without leaking a Google API key", async () => {
		const gatewayAuthStorage = createInMemoryAuthStorage();
		gatewayAuthStorage.keys.setRuntime(
			"cloudflare-ai-gateway",
			serializeCloudflareCredential({ token: "test-cloudflare-key", accountId: "account", gatewayId: "gateway" }),
		);
		const gatewayRegistry = new ModelRegistry(gatewayAuthStorage);
		const gatewayModel = geminiDeveloperModel(
			"gemini-2.5-flash",
			"cloudflare-ai-gateway",
			"https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta",
		);
		const fetchMock = mockGeminiFetch();

		expect(new GeminiProvider().isAvailable(gatewayAuthStorage, gatewayModel)).toBe(true);
		await searchGemini({
			...makeParams("gateway", gatewayModel, gatewayRegistry),
			fetch: fetchMock,
		});
		gatewayAuthStorage.close();

		expect(capturedRequest?.url).toBe(
			"https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
		);
		expect(capturedRequest?.headers["cf-aig-authorization"]).toBe("Bearer test-cloudflare-key");
		expect(capturedRequest?.headers["x-goog-api-key"]).toBeUndefined();
	});

	it("redacts the active credential from Gemini API errors", async () => {
		let thrown: unknown;
		try {
			await searchGemini({
				...makeParams("redaction", developerModel, apiKeyRegistry),
				fetch: () =>
					Promise.resolve(
						new Response("upstream echoed test-gemini-api-key", {
							status: 418,
						}),
					),
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("[redacted]");
		expect((thrown as Error).message).not.toContain("test-gemini-api-key");
	});

	it.each([
		["k8s domain:kubernetes.io since:2024", "k8s site:kubernetes.io after:2024-01-01"],
		["plain query with no operators", "plain query with no operators"],
	])("serializes upstream query %p", async (query, text) => {
		await searchGemini({ ...makeParams(query), fetch: mockGeminiFetch() });
		expect(capturedRequest?.body).toMatchObject({ contents: [{ role: "user", parts: [{ text }] }] });
	});

	it("uses the selected developer API model and reports it when modelVersion is absent", async () => {
		const fetchMock = mockGeminiFetch(developerResponse());
		const selectedModel = geminiDeveloperModel("gemini-3.5-flash");
		const response = await searchGemini({
			...makeParams("developer api configured", selectedModel),
			fetch: fetchMock,
		});

		expect(capturedRequest?.url).toBe(endpoint("gemini-3.5-flash"));
		expect(response.model).toBe("gemini-3.5-flash");
	});

	it.each([
		{
			label: "custom Google Search",
			options: { google_search: { dynamicRetrievalConfig: { mode: "MODE_DYNAMIC" } } },
			tools: [{ googleSearch: { dynamicRetrievalConfig: { mode: "MODE_DYNAMIC" } } }],
		},
		{
			label: "extended tools",
			options: { code_execution: {}, url_context: { allowedDomains: ["example.com"] } },
			tools: [{ googleSearch: {} }, { codeExecution: {} }, { urlContext: { allowedDomains: ["example.com"] } }],
		},
	])("serializes $label", async ({ options, tools }) => {
		await searchGemini({ ...makeParams("tools"), ...options, fetch: mockGeminiFetch() });
		expect(capturedRequest?.body).toMatchObject({ tools });
	});

	it("resolves Google grounding proxy URLs in both sources and citations", async () => {
		const proxyUrl = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc";
		const responseText = sse({
			candidates: [
				{
					content: content("Grounded answer"),
					groundingMetadata: grounding(proxyUrl, "Example", "Grounded answer"),
				},
			],
		});
		const methods: string[] = [];
		const fetchMock: FetchImpl = (_url, init) => {
			methods.push(init?.method ?? "GET");
			if (init?.method === "HEAD") {
				return Promise.resolve(
					new Response(null, {
						status: 302,
						headers: { location: "https://example.com/article" },
					}),
				);
			}
			return Promise.resolve(new Response(responseText, { status: 200 }));
		};

		const response = await searchGemini({
			...makeParams("grounding redirect"),
			fetch: fetchMock,
		});

		expect(methods).toEqual(["POST", "HEAD"]);
		expect(response.sources).toEqual([{ title: "Example", url: "https://example.com/article" }]);
		expect(response.citations).toEqual([
			{ title: "Example", url: "https://example.com/article", citedText: "Grounded answer" },
		]);
	});

	it("keeps reading after malformed events and joins multiline SSE data", async () => {
		const response = await searchGemini({
			...makeParams("grounded"),
			fetch: mockGeminiFetch(
				`data: {bad}\r\n\r\ndata: {"candidates":\r\ndata: ${JSON.stringify([{ content: content(answer) }])}}\r\n\r\n`,
			),
		});
		expect(response.answer).toBe(answer);
	});

	it("rejects a successful Gemini response with no answer or grounding results", async () => {
		await expect(
			searchGemini({
				...makeParams("empty"),
				fetch: mockGeminiFetch("data: {}\n\n"),
			}),
		).rejects.toThrow("Gemini API returned an empty grounded response");
	});
});

describe("searchGemini with a Google Cloud API key", () => {
	const savedVertexKey = Bun.env.GOOGLE_CLOUD_API_KEY;
	const savedGeminiKey = Bun.env.GEMINI_API_KEY;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let restoreScopeEnv: () => void;

	beforeEach(() => {
		restoreScopeEnv = clearVertexScopeEnv();
		delete Bun.env.GEMINI_API_KEY;
		Bun.env.GOOGLE_CLOUD_API_KEY = "vertex-test-key";
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(() => {
		if (savedVertexKey === undefined) delete Bun.env.GOOGLE_CLOUD_API_KEY;
		else Bun.env.GOOGLE_CLOUD_API_KEY = savedVertexKey;
		if (savedGeminiKey === undefined) delete Bun.env.GEMINI_API_KEY;
		else Bun.env.GEMINI_API_KEY = savedGeminiKey;
		restoreScopeEnv();
		authStorage.close();
	});

	async function captureVertexRequest(model: Model) {
		let url = "";
		let headers = new Headers();
		await searchGemini({
			query: "vertex search",
			system_prompt: "Gemini test prompt",
			authStorage,
			model,
			modelRegistry,
			fetch: (requestUrl, init) => {
				url = String(requestUrl);
				headers = new Headers(init?.headers);
				return Promise.resolve(responseStream(developerResponse(model.id)));
			},
		});
		return { url, headers };
	}

	it("does not send headers configured for a custom google base URL to the Vertex endpoint", async () => {
		const gatewayModel: Model = {
			...geminiDeveloperModel("gemini-2.5-flash", "google", "https://gateway.example.com/v1beta"),
			headers: { Authorization: "Bearer gateway-secret", "X-Gateway-Tenant": "tenant-1" },
		};

		const { headers } = await captureVertexRequest(gatewayModel);

		expect(headers.get("authorization")).toBeNull();
		expect(headers.get("x-gateway-tenant")).toBeNull();
		expect(headers.get("x-goog-api-key")).toBe("vertex-test-key");
	});

	it("uses the project's global location URL when GOOGLE_CLOUD_PROJECT is set", async () => {
		Bun.env.GOOGLE_CLOUD_PROJECT = "my-project";

		const { url } = await captureVertexRequest(developerModel);

		expect(url).toBe(
			"https://aiplatform.googleapis.com/v1beta1/projects/my-project/locations/global/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
		);
	});

	it("treats a Google Cloud API key as an available Gemini web search credential", () => {
		expect(new GeminiProvider().isAvailable(authStorage, developerModel)).toBe(true);
	});

	it("prefers a Developer API key over GOOGLE_CLOUD_API_KEY", async () => {
		authStorage.keys.setRuntime("google", "developer-test-key");
		let requestUrl = "";
		let requestHeaders = new Headers();
		const fetchMock: FetchImpl = (url, init) => {
			requestUrl = String(url);
			requestHeaders = new Headers(init?.headers);
			return Promise.resolve(
				new Response(developerResponse(developerModel.id), {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);
		};
		await searchGemini({
			query: "developer search",
			system_prompt: "Gemini test prompt",
			authStorage,
			model: developerModel,
			modelRegistry,
			fetch: fetchMock,
		});
		expect(requestUrl).toContain("https://generativelanguage.googleapis.com/v1beta/");
		expect(requestUrl).not.toContain("aiplatform");
		expect(requestHeaders.get("x-goog-api-key")).toBe("developer-test-key");
	});

	it("sends a Google Cloud API key to the Vertex endpoint when no Developer API key is set", async () => {
		let requestUrl = "";
		let requestHeaders = new Headers();
		const fetchMock: FetchImpl = (url, init) => {
			requestUrl = String(url);
			requestHeaders = new Headers(init?.headers);
			return Promise.resolve(
				new Response(developerResponse(developerModel.id), {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);
		};
		const response = await searchGemini({
			query: "vertex search",
			system_prompt: "Gemini test prompt",
			authStorage,
			model: developerModel,
			modelRegistry,
			fetch: fetchMock,
		});
		expect(requestUrl).toBe(
			"https://aiplatform.googleapis.com/v1beta1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
		);
		expect(requestHeaders.get("x-goog-api-key")).toBe("vertex-test-key");
		expect(response.answer).toBe("Developer answer");
	});
});

describe("web_search with only GOOGLE_CLOUD_API_KEY", () => {
	const savedVertexKey = Bun.env.GOOGLE_CLOUD_API_KEY;
	const savedGeminiKey = Bun.env.GEMINI_API_KEY;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let restoreScopeEnv: () => void;

	beforeEach(async () => {
		restoreScopeEnv = clearVertexScopeEnv();
		await Settings.init({ inMemory: true });
		delete Bun.env.GEMINI_API_KEY;
		Bun.env.GOOGLE_CLOUD_API_KEY = "vertex-test-key";
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		if (savedVertexKey === undefined) delete Bun.env.GOOGLE_CLOUD_API_KEY;
		else Bun.env.GOOGLE_CLOUD_API_KEY = savedVertexKey;
		if (savedGeminiKey === undefined) delete Bun.env.GEMINI_API_KEY;
		else Bun.env.GEMINI_API_KEY = savedGeminiKey;
		restoreScopeEnv();
		authStorage.close();
	});

	it("advertises gemini as a provider choice when the web role names a google model", async () => {
		const settings = await Settings.init({ inMemory: true });
		settings.setModelRole("web", "google/gemini-2.5-flash");
		cfgProvidersWebSearchProviderChoice.set(settings, true);
		const tool = new WebSearchTool({ authStorage, modelRegistry, settings } as unknown as ToolSession);

		const schema = tool.parameters.toJsonSchema() as { properties: { provider?: { enum?: string[] } } };

		expect(schema.properties.provider?.enum).toContain("gemini");
	});

	it("reaches the Vertex endpoint when web search is asked for a google model", async () => {
		let requestUrl = "";
		let requestHeaders = new Headers();
		vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string | URL | Request, init?: RequestInit) => {
			requestUrl = String(url);
			requestHeaders = new Headers(init?.headers);
			return new Response(developerResponse(), { status: 200, headers: { "Content-Type": "text/event-stream" } });
		}) as typeof fetch);

		const result = await runSearchQuery(
			{ query: "test query", model: "google/gemini-2.5-flash" },
			{ authStorage, modelRegistry },
		);

		expect(requestUrl).toBe(
			"https://aiplatform.googleapis.com/v1beta1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
		);
		expect(requestHeaders.get("x-goog-api-key")).toBe("vertex-test-key");
		expect(result.details.response.provider).toBe("gemini");
	});

	it("does not search a google model that disabledProviders turns off, even with GOOGLE_CLOUD_API_KEY", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { disabledProviders: ["google"] } });
		modelRegistry = new ModelRegistry(authStorage);
		let requestUrl = "";
		vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string | URL | Request) => {
			requestUrl = String(url);
			return new Response(developerResponse(), { status: 200, headers: { "Content-Type": "text/event-stream" } });
		}) as typeof fetch);

		await runSearchQuery({ query: "test query", model: "google/gemini-2.5-flash" }, { authStorage, modelRegistry });

		expect(requestUrl).not.toContain("aiplatform");
		expect(requestUrl).toBe("");
	});
});

describe("searchGemini on the Google AI Ultra plan", () => {
	const planModel: Model<"google-interactions"> = buildModel({
		id: "gemini-3.5-flash-lite",
		name: "Gemini 3.5 Flash-Lite",
		api: "google-interactions",
		provider: "google-ai-ultra",
		baseUrl: devBase,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	});
	const event = (body: object) => `event: x\ndata: ${JSON.stringify(body)}\n\n`;
	const cited = "Größte Städte: Wien";
	const searchCall = event({
		event_type: "step.delta",
		index: 0,
		delta: { type: "google_search_call", arguments: { queries: ["größte Städte Österreich"] } },
	});
	const output = [
		event({ event_type: "step.delta", index: 1, delta: { type: "text", text: "Größte Städte: " } }),
		event({ event_type: "step.delta", index: 1, delta: { type: "text", text: "Wien, Graz." } }),
		event({
			event_type: "step.delta",
			index: 1,
			delta: {
				type: "text_annotation_delta",
				annotations: [
					{
						type: "url_citation",
						url: "https://example.at/wien",
						title: "example.at",
						start_index: 0,
						// Offsets are UTF-8 bytes: three two-byte letters precede the span's end.
						end_index: Buffer.byteLength(cited),
					},
				],
			},
		}),
	].join("");
	const completed = event({
		event_type: "interaction.completed",
		interaction: {
			status: "completed",
			model: "gemini-3.5-flash-lite",
			usage: {
				total_input_tokens: 15,
				total_output_tokens: 111,
				total_tokens: 126,
				grounding_tool_count: [{ type: "google_search", count: 2 }],
			},
		},
	});

	let storage: AuthStorage;
	let registry: ModelRegistry;
	beforeEach(() => {
		storage = createInMemoryAuthStorage();
		storage.keys.setRuntime("google-ai-ultra", "plan-token");
		registry = new ModelRegistry(storage);
	});
	afterEach(() => storage.close());

	function search(body: string, onRequest?: (url: string, init: RequestInit | undefined) => void) {
		const fetch: FetchImpl = (url, init) => {
			onRequest?.(String(url), init);
			return Promise.resolve(responseStream(body));
		};
		return searchGemini({ query: "Städte", authStorage: storage, model: planModel, modelRegistry: registry, fetch });
	}

	it("grounds through the per-user quota method and cites UTF-8 byte spans", async () => {
		expect(new GeminiProvider().isAvailable(storage, planModel)).toBe(true);
		let url = "";
		let headers = new Headers();
		let body: unknown;
		const response = await search(searchCall + output + completed, (requestUrl, init) => {
			url = requestUrl;
			headers = new Headers(init?.headers);
			body = JSON.parse(String(init?.body));
		});

		expect(url).toBe(`${devBase}/interactions:createPerUserQuota`);
		expect(headers.get("authorization")).toBe("Bearer plan-token");
		expect(headers.get("user-agent")).toBe(USER_AGENT);
		expect(body).toMatchObject({ model: "gemini-3.5-flash-lite", tools: [{ type: "google_search" }] });
		expect(response).toMatchObject({
			answer: "Größte Städte: Wien, Graz.",
			sources: [{ title: "example.at", url: "https://example.at/wien" }],
			citations: [{ title: "example.at", url: "https://example.at/wien", citedText: cited }],
			searchQueries: ["größte Städte Österreich"],
			usage: { inputTokens: 15, outputTokens: 111, totalTokens: 126, searchRequests: 2 },
		});
	});

	it("rejects a stream cut off before the interaction completed", async () => {
		await expect(search(searchCall + output)).rejects.toThrow("Gemini stream ended before the interaction completed");
	});
});
