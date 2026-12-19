import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { AuthStorage, type FetchImpl, type Model, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgModelProviderOrder } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { rankXAIProviders, searchXAI, XAIProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/xai";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";

type CapturedRequest = {
	url: string;
	method: string | undefined;
	headers: RequestInit["headers"];
	body: Record<string, unknown> | null;
};

function xaiModel(id = "grok-4.5", provider = "xai", baseUrl = "https://api.x.ai/v1"): Model<"openai-responses"> {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 256_000,
		maxTokens: 32_000,
	});
}

const selectedXaiModel = xaiModel();

function captureFetch(responseBody: Record<string, unknown> | string = { output_text: "Answer" }, status = 200) {
	const capturedRequests: CapturedRequest[] = [];
	const fetchMock: FetchImpl = (input, init) => {
		capturedRequests.push({
			url: typeof input === "string" ? input : input.toString(),
			method: init?.method,
			headers: init?.headers,
			body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
		});
		return Promise.resolve(
			new Response(typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody), {
				status,
				headers: { "Content-Type": "application/json" },
			}),
		);
	};
	return {
		fetchMock,
		capturedRequests,
		get capturedRequest() {
			return capturedRequests.at(-1) ?? null;
		},
	};
}

const sourceUrl = (name: string | number) => `https://example.com/${name}`;
const annotation = (name: string, fields: object = {}) => ({
	type: "url_citation",
	url: sourceUrl(name),
	title: name,
	...fields,
});
const outputText = (text: string, annotations: object[] = []) => ({ type: "output_text", text, annotations });

describe("xAI web search provider", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeEach(() => {
		authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		authStorage.keys.setRuntime("xai", "test-xai-key");
		modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
	});

	function makeParams(
		fetch: FetchImpl,
		model: Model<"openai-responses"> = selectedXaiModel,
		registry: ModelRegistry = modelRegistry,
	) {
		return {
			query: "latest xAI web search",
			systemPrompt: "Use web search for current xAI facts.",
			authStorage: registry.authStorage,
			model,
			modelRegistry: registry,
			fetch,
			sessionId: "session-xai-test",
		};
	}

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
	});

	it("POSTs the Responses API with the selected model and xAI web_search tool payload", async () => {
		const capture = captureFetch();
		const model = xaiModel("grok-selected");

		await searchXAI({
			...makeParams(capture.fetchMock, model),
			maxOutputTokens: 512,
			temperature: 0.2,
		});
		expect(capture.capturedRequest?.url).toBe("https://api.x.ai/v1/responses");
		expect(capture.capturedRequest?.method).toBe("POST");
		expect(capture.capturedRequest?.headers).toMatchObject({
			"Content-Type": "application/json",
			Authorization: "Bearer test-xai-key",
		});
		expect(capture.capturedRequest?.body).toMatchObject({
			model: "grok-selected",
			input: [
				{ role: "system", content: "Use web search for current xAI facts." },
				{ role: "user", content: "latest xAI web search" },
			],
			tools: [{ type: "web_search" }, { type: "x_search" }],
			tool_choice: "required",
			max_turns: 2,
			reasoning: { effort: "low" },
			max_output_tokens: 512,
			temperature: 0.2,
		});
		expect(capture.capturedRequest?.body?.tools).toEqual([{ type: "web_search" }, { type: "x_search" }]);
		expect(capture.capturedRequest?.body).not.toHaveProperty("search_parameters");
	});

	const web = { type: "web_search" };
	const x = { type: "x_search" };
	const allowed = (...hosts: string[]) => ({ ...web, filters: { allowed_domains: hosts } });
	const excluded = (...hosts: string[]) => ({ ...web, filters: { excluded_domains: hosts } });
	it.each([
		["grok site:docs.x.ai after:2025-01-01", [allowed("docs.x.ai")], "grok after:2025-01-01"],
		[
			"grok -site:reddit.com/r/grok -site:news.ycombinator.com",
			[excluded("reddit.com", "news.ycombinator.com"), x],
			"grok",
		],
		["grok site:docs.x.ai -site:reddit.com", [allowed("docs.x.ai")], "grok"],
		[
			"tern site:x.com after:2026-10-01 before:2026-10-08",
			[{ ...x, from_date: "2026-10-01", to_date: "2026-10-08" }],
			undefined,
		],
		["tern site:github.com site:twitter.com", [allowed("github.com"), x], undefined],
		["tern -site:x.com", [excluded("x.com")], undefined],
		["tern from:alice from:@bob", [{ ...x, allowed_x_handles: ["alice", "bob"] }], undefined],
		["tern -from:spam_bot", [web, { ...x, excluded_x_handles: ["spam_bot"] }], undefined],
		["tern site:x.com/alice", [{ ...x, allowed_x_handles: ["alice"] }], undefined],
	] satisfies [string, object[], string | undefined][])("routes %s", async (query, tools, userText) => {
		const capture = captureFetch();
		await searchXAI({ ...makeParams(capture.fetchMock), query });
		const body = capture.capturedRequest?.body;
		expect(body?.tools).toEqual(tools);
		expect(body?.max_turns).toBe(2);
		if (typeof userText === "string")
			expect(body?.input).toEqual([expect.anything(), { role: "user", content: userText }]);
	});

	it("starts the X date range at the recency window unless after:/before: bound it", async () => {
		setSystemTime(new Date("2026-10-08T12:00:00Z"));
		try {
			const capture = captureFetch();

			await searchXAI({ ...makeParams(capture.fetchMock), recency: "week" });
			expect(capture.capturedRequest?.body?.tools).toEqual([
				{ type: "web_search" },
				{ type: "x_search", from_date: "2026-10-01" },
			]);

			await searchXAI({ ...makeParams(capture.fetchMock), query: "tern before:2026-09-01", recency: "week" });
			expect(capture.capturedRequest?.body?.tools).toEqual([
				{ type: "web_search" },
				{ type: "x_search", to_date: "2026-09-01" },
			]);
		} finally {
			setSystemTime();
		}
	});

	it("ranks the xai-oauth login above an xai API key unless modelProviderOrder says otherwise", async () => {
		const settings = await Settings.init({ inMemory: true });
		try {
			const engine = { ...xaiModel("parallel", "web"), webSearch: undefined };
			const chain = [xaiModel("grok-4.5", "xai"), engine, xaiModel("grok-4.5", "xai-oauth")];
			const order = () => rankXAIProviders(chain, model => model, settings).map(model => model.provider);

			// xAI entries swap within their slots; the engine between them stays put.
			expect(order()).toEqual(["xai-oauth", "web", "xai"]);

			cfgModelProviderOrder.set(settings, ["xai"]);
			expect(order()).toEqual(["xai", "web", "xai-oauth"]);
		} finally {
			resetSettingsForTest();
		}
	});

	it("titles X post citations by URL instead of their numeric citation markers", async () => {
		const capture = captureFetch({
			id: "resp_x_citations",
			model: "grok-4.7",
			output: [
				{ type: "custom_tool_call", name: "x_keyword_search", input: '{"query":"tern"}' },
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "Tern is popular. [[1]](https://x.com/user/status/1)",
							annotations: [{ type: "url_citation", url: "https://x.com/user/status/1", title: "1" }],
						},
					],
				},
			],
		});

		const response = await searchXAI(makeParams(capture.fetchMock));

		expect(response.sources.map(source => source.title)).toEqual(["https://x.com/user/status/1"]);
	});

	it("uses credentials for the selected xAI OAuth model provider", async () => {
		const capture = captureFetch();
		const oauthAuthStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		oauthAuthStorage.keys.setRuntime("xai-oauth", "test-xai-oauth-token");
		const oauthRegistry = new ModelRegistry(oauthAuthStorage, undefined, { cacheDbPath: ":memory:" });
		const oauthModel = xaiModel("grok-oauth-selected", "xai-oauth");

		await searchXAI(makeParams(capture.fetchMock, oauthModel, oauthRegistry));
		expect(capture.capturedRequest?.body?.model).toBe("grok-oauth-selected");
		expect(capture.capturedRequest?.headers).toMatchObject({
			Authorization: "Bearer test-xai-oauth-token",
		});
		oauthAuthStorage.close();
	});

	it("uses the selected model endpoint, API key, and headers together", async () => {
		const capture = captureFetch();
		const proxyAuthStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		proxyAuthStorage.keys.setRuntime("xai-oauth", "proxy-key");
		const proxyRegistry = new ModelRegistry(proxyAuthStorage, undefined, { cacheDbPath: ":memory:" });
		const proxyModel = {
			...xaiModel("grok-proxy", "xai-oauth", "https://proxy.example/v1/"),
			headers: { "X-Proxy-Tenant": "tenant-1" },
		};

		await searchXAI(makeParams(capture.fetchMock, proxyModel, proxyRegistry));
		expect(capture.capturedRequest?.url).toBe("https://proxy.example/v1/responses");
		expect(capture.capturedRequest?.headers).toMatchObject({
			"Content-Type": "application/json",
			Authorization: "Bearer proxy-key",
			"X-Proxy-Tenant": "tenant-1",
		});
		proxyAuthStorage.close();
	});

	it("never sends official xAI OAuth credentials to a selected custom endpoint", async () => {
		const capture = captureFetch({ id: "must_not_send", output_text: "unexpected" });
		const oauthAuthStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		oauthAuthStorage.keys.setRuntime("xai-oauth", "official-oauth-token");
		vi.spyOn(oauthAuthStorage.keys, "source").mockReturnValue({ kind: "oauth", concrete: true });
		const oauthRegistry = new ModelRegistry(oauthAuthStorage, undefined, { cacheDbPath: ":memory:" });
		const proxyModel = xaiModel("grok-oauth-proxy", "xai-oauth", "https://proxy.example/v1/");

		try {
			await searchXAI(makeParams(capture.fetchMock, proxyModel, oauthRegistry));
			expect.unreachable("official xAI OAuth credentials should be rejected for a custom endpoint");
		} catch (error) {
			expect(error).toBeInstanceOf(SearchProviderError);
			expect(error).toHaveProperty(
				"message",
				'Refusing to send official xAI OAuth credentials to custom endpoint https://proxy.example/v1/. Configure an API key for provider "xai-oauth".',
			);
		}

		expect(capture.capturedRequests).toHaveLength(0);
		oauthAuthStorage.close();
	});

	it("reports availability for the selected model provider", () => {
		const provider = new XAIProvider();
		const oauthAuthStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		oauthAuthStorage.keys.setRuntime("xai-oauth", "test-xai-oauth-token");

		expect(provider.isAvailable(oauthAuthStorage, xaiModel("grok-oauth", "xai-oauth"))).toBe(true);
		expect(provider.isAvailable(oauthAuthStorage, selectedXaiModel)).toBe(false);
		oauthAuthStorage.close();
	});

	it("rejects deprecated live-search 410 responses without retrying", async () => {
		const message = "Live search is deprecated. Please use the Agent Tools API.";
		const capture = captureFetch(message, 410);
		await expect(searchXAI(makeParams(capture.fetchMock))).rejects.toMatchObject({
			provider: "xai",
			status: 410,
			message: `xAI Responses API error (410): ${message}`,
		});
		expect(capture.capturedRequests).toHaveLength(1);
	});

	it("prefers message content and maps citation metadata at each response level", async () => {
		const capture = captureFetch({
			id: "resp_xai_123",
			model: "grok-4.3",
			output_text: "Fallback",
			annotations: [annotation("top", { text: "top snippet" })],
			output: [
				{
					type: "message",
					annotations: [annotation("item", { cited_text: "item snippet" })],
					content: [outputText("Message answer", [annotation("part", { cited_text: "part snippet" })])],
				},
			],
			citations: [sourceUrl("bare")],
			usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
		});
		const response = await searchXAI(makeParams(capture.fetchMock));
		const expected = ["top", "item", "part"].map(title => ({
			title,
			url: sourceUrl(title),
			citedText: `${title} snippet`,
		}));
		expect(response).toMatchObject({
			provider: "xai",
			answer: "Message answer",
			requestId: "resp_xai_123",
			model: "grok-4.3",
			authMode: "api_key",
			usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
			citations: [...expected, { title: sourceUrl("bare"), url: sourceUrl("bare") }],
			sources: [
				...expected.map(({ citedText, ...cite }) => ({ ...cite, snippet: citedText })),
				{ title: sourceUrl("bare"), url: sourceUrl("bare") },
			],
		});
	});

	const caps: [string, Partial<SearchParams>, number][] = [
		["default", {}, 10],
		["upper bound", { numSearchResults: 99 }, 30],
		["limit", { limit: 4, recency: "week" }, 4],
		["numSearchResults precedence", { limit: 1, numSearchResults: 3 }, 3],
	];
	it.each(caps)("applies %s only to parsed sources and citations", async (_name, options, cap) => {
		const urls = Array.from({ length: 31 }, (_, index) => sourceUrl(index));
		const capture = captureFetch({ output_text: "Answer", annotations: [annotation("0")], citations: urls.slice(1) });
		const response = await searchXAI({ ...makeParams(capture.fetchMock), ...options });
		expect(response.sources.map(source => source.url)).toEqual(urls.slice(0, cap));
		expect(response.citations?.map(citation => citation.url)).toEqual(urls.slice(0, cap));
		expect(Object.keys(capture.capturedRequest?.body ?? {}).sort()).toEqual([
			"input",
			"max_turns",
			"model",
			"reasoning",
			"tool_choice",
			"tools",
		]);
	});

	it("falls back to output content parts when output_text is absent", async () => {
		const capture = captureFetch({
			id: "resp_content_parts",
			model: "grok-4.3",
			output: [
				{
					content: [
						{ type: "output_text", text: "First content part" },
						{ type: "text", output_text: "Second content part" },
					],
				},
			],
		});

		const response = await searchXAI(makeParams(capture.fetchMock));
		expect(response).toMatchObject({
			answer: "First content part\nSecond content part",
		});
	});

	it("extracts offset snippets and raw sources from web_search_call output", async () => {
		const answer = "Context before [cited source](https://example.com/cited) context after.";
		const start = answer.indexOf("[cited source]");
		const capture = captureFetch({
			id: "resp_raw_sources",
			output: [
				{
					type: "message",
					content: [
						outputText(answer, [
							annotation("cited", {
								title: "Cited result",
								start_index: start,
								end_index: start + "[cited source]".length,
							}),
						]),
					],
				},
				{
					type: "web_search_call",
					action: {
						sources: [
							{ url: sourceUrl("raw"), title: "Raw result" },
							{ source_website_url: sourceUrl("fallback"), caption: "Fallback result" },
						],
					},
					results: [{ url: sourceUrl("cited"), title: "Duplicate result" }],
				},
			],
		});

		const response = await searchXAI(makeParams(capture.fetchMock));

		expect(response.answer).toBe(answer);
		expect(response.sources).toEqual([
			{
				title: "Cited result",
				url: "https://example.com/cited",
				snippet: "Context before cited source context after.",
			},
			{ title: "Raw result", url: "https://example.com/raw", snippet: undefined },
			{ title: "Fallback result", url: "https://example.com/fallback", snippet: undefined },
		]);
	});

	it("rejects successful responses with no answer or sources", async () => {
		const capture = captureFetch({ id: "resp_empty", output: [] });

		await expect(searchXAI(makeParams(capture.fetchMock))).rejects.toMatchObject({
			provider: "xai",
			status: 502,
			message: "xAI web_search returned no answer or sources",
		});
	});

	it("rotates selected-provider credentials after refresh authentication fails", async () => {
		const authorizationHeaders: string[] = [];
		const wireModels: unknown[] = [];
		let requestCount = 0;
		vi.spyOn(modelRegistry, "getApiKeyWithCredentialForProvider")
			.mockResolvedValueOnce({ apiKey: "initial-xai-key" })
			.mockResolvedValueOnce({ apiKey: "refreshed-xai-key" })
			.mockResolvedValueOnce({ apiKey: "rotated-xai-key" });
		const rotateSpy = vi.spyOn(authStorage.limits, "rotate").mockResolvedValue({ switched: true });
		const fetchMock: FetchImpl = (_input, init) => {
			requestCount += 1;
			authorizationHeaders.push(new Headers(init?.headers).get("authorization") ?? "");
			const requestBody: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
			wireModels.push(
				typeof requestBody === "object" && requestBody !== null ? Reflect.get(requestBody, "model") : undefined,
			);
			if (requestCount < 3) {
				return Promise.resolve(new Response("unauthorized", { status: 401 }));
			}
			return Promise.resolve(
				new Response(JSON.stringify({ id: "resp_rotated", output_text: "rotated answer" }), { status: 200 }),
			);
		};

		const response = await searchXAI(makeParams(fetchMock));

		expect(authorizationHeaders).toEqual([
			"Bearer initial-xai-key",
			"Bearer refreshed-xai-key",
			"Bearer rotated-xai-key",
		]);
		expect(wireModels).toEqual(["grok-4.5", "grok-4.5", "grok-4.5"]);
		expect(rotateSpy).toHaveBeenCalledTimes(1);
		expect(response.answer).toBe("rotated answer");
	});

	it("propagates caller aborts to the selected model transport", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		let transportSignal: AbortSignal | null | undefined;
		const fetchMock: FetchImpl = (_input, init) => {
			transportSignal = init?.signal;
			started.resolve();
			const pending = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => pending.reject(init.signal?.reason), { once: true });
			return pending.promise;
		};

		const request = searchXAI({ ...makeParams(fetchMock), signal: controller.signal });
		await started.promise;
		controller.abort(new Error("cancelled selected xAI request"));

		await expect(request).rejects.toThrow("cancelled selected xAI request");
		expect(transportSignal?.aborted).toBe(true);
	});

	it.each([
		[401, "xai: 401 unauthorized"],
		[402, "xai: 402 credits exhausted"],
	] as const)("maps HTTP %s failures to SearchProviderError", async (status, message) => {
		const { fetchMock } = captureFetch({ error: "request failed" }, status);
		const request = searchXAI(makeParams(fetchMock));
		await expect(request).rejects.toBeInstanceOf(SearchProviderError);
		await expect(request).rejects.toMatchObject({ provider: "xai", status, message });
	});

	it("throws a clear missing-key error before fetch when selected-provider credentials are unavailable", async () => {
		let fetchCalled = false;
		const fetchMock: FetchImpl = () => {
			fetchCalled = true;
			return Promise.resolve(new Response("{}", { status: 200 }));
		};
		const emptyAuthStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		const emptyRegistry = new ModelRegistry(emptyAuthStorage, undefined, { cacheDbPath: ":memory:" });

		try {
			await searchXAI(makeParams(fetchMock, selectedXaiModel, emptyRegistry));
			expect.unreachable("missing xAI credentials should reject");
		} catch (error) {
			expect(error).toBeInstanceOf(Error);
			expect(error).toHaveProperty("message", 'xAI credentials not found for selected provider "xai".');
		}
		expect(fetchCalled).toBe(false);
		emptyAuthStorage.close();
	});
});
