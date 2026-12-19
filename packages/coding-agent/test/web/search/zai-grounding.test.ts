import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Api, AuthStorage, Model } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { asGlobalFetch } from "../../helpers/fetch-mock";

const KEY = "selected-glm-key";

/** `WebSearchResp` example from https://docs.z.ai/guides/tools/web-search, content abridged. */
const ZAI_REPLY = {
	created: 1748261757,
	id: "20250526201557dda85ca6801b467b",
	request_id: "20250526201557dda85ca6801b467b",
	search_result: [
		{
			content: "1. China's outward direct investment from January to April reached $57.54 billion.",
			icon: "https://sfile.chatglm.cn/searchImage/sohu_icon_new.jpg",
			link: "https://www.sohu.com/a/897879632_121123890",
			media: "Sohu",
			publish_date: "2025-05-23",
			refer: "ref_1",
			title: "Financial Morning Briefing for May 23, 2025",
		},
	],
};

const GLM = {
	id: "glm-5.3",
	name: "GLM-5.3",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 131_072,
} satisfies Partial<ModelSpec<Api>>;

const zai = buildModel({
	...GLM,
	provider: "zai",
	api: "anthropic-messages",
	baseUrl: "https://api.z.ai/api/anthropic",
});
const zhipu = buildModel({
	...GLM,
	provider: "zhipu-coding-plan",
	api: "openai-completions",
	baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
});

describe("Z.AI web search grounding", () => {
	const storages: AuthStorage[] = [];

	afterEach(() => {
		for (const storage of storages.splice(0)) storage.close();
	});

	/** Search through the grounding `model` declares, on its own key, with a fetch that answers `reply`. */
	async function search(model: Model<Api>, reply: object | Response, overrides: Partial<SearchParams> = {}) {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		authStorage.keys.setRuntime(model.provider, KEY);
		const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const seen: { url?: string; headers?: Headers; body?: Record<string, unknown> } = {};
		const fetch: FetchImpl = async (input, init) => {
			seen.url = String(input);
			seen.headers = new Headers(init?.headers);
			seen.body = JSON.parse(String(init?.body));
			return reply instanceof Response ? reply : Response.json(reply);
		};
		const grounding = await provider.getGroundedSearchProvider(model.webSearch!);
		// Settle here so a rejection is never left unobserved between ticks.
		const outcome = await grounding
			.search({
				query: "economic events",
				systemPrompt: "Use web search.",
				authStorage,
				modelRegistry,
				model,
				fetch,
				...overrides,
			})
			.then(
				response => ({ response, error: undefined }),
				(error: unknown) => ({ response: undefined, error }),
			);
		return { ...outcome, seen };
	}

	it("posts the documented search-prime request to the model's international host on its key", async () => {
		const { response, seen } = await search({ ...zai, headers: { "X-Proxy-Token": "proxy" } }, ZAI_REPLY, {
			query: "economic events site:www.sohu.com after:2025-05-01",
			recency: "week",
			numSearchResults: 15,
		});

		expect(seen.url).toBe("https://api.z.ai/api/paas/v4/web_search");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.headers?.get("x-proxy-token")).toBe("proxy");
		// search-prime takes no domain or recency fields: `site:` stays inline, dates go to the post-filter.
		expect(seen.body).toEqual({
			search_engine: "search-prime",
			search_query: "economic events site:www.sohu.com",
			count: 15,
		});
		expect(response?.sources).toEqual([
			{
				title: "Financial Morning Briefing for May 23, 2025",
				url: "https://www.sohu.com/a/897879632_121123890",
				snippet: "1. China's outward direct investment from January to April reached $57.54 billion.",
				publishedDate: "2025-05-23",
				ageSeconds: expect.any(Number),
				author: "Sohu",
			},
		]);
		expect(response?.requestId).toBe("20250526201557dda85ca6801b467b");
	});

	it("runs the mainland endpoint's search_pro engine with its required search_intent flag", async () => {
		// `WebSearchResp` example from https://docs.bigmodel.cn/cn/guide/tools/web-search.
		const reply = {
			created: 1748261757,
			id: "20250526201557dda85ca6801b467b",
			request_id: "20250526201557dda85ca6801b467b",
			search_intent: [{ intent: "SEARCH_ALL", keywords: "2025年4月 财经新闻", query: "搜索2025年4月的财经新闻" }],
			search_result: [
				{
					content: "一、1-4月我国对外直接投资575.4亿美元，同比增长7.5%。",
					icon: "https://sfile.chatglm.cn/searchImage/sohu_icon_new.jpg",
					link: "https://www.sohu.com/a/897879632_121123890",
					media: "搜狐",
					publish_date: "2025-05-23",
					refer: "ref_1",
					title: "2025年5月23日财经早资讯",
				},
			],
		};
		const { response, seen } = await search(zhipu, reply, { query: "搜索2025年4月的财经新闻" });

		expect(seen.url).toBe("https://open.bigmodel.cn/api/paas/v4/web_search");
		expect(seen.body).toEqual({
			search_engine: "search_pro",
			search_query: "搜索2025年4月的财经新闻",
			search_intent: false,
			count: 10,
		});
		expect(response?.sources.map(source => [source.title, source.url])).toEqual([
			["2025年5月23日财经早资讯", "https://www.sohu.com/a/897879632_121123890"],
		]);
	});

	it("drops site: directives from the mainland query instead of sending them as literal text", async () => {
		const { seen } = await search(
			zhipu,
			{ search_result: [] },
			{ query: "economic events site:www.sohu.com intitle:Finance" },
		);

		expect(seen.body).toMatchObject({ search_engine: "search_pro", search_intent: false });
		expect(JSON.stringify(seen.body)).not.toContain("site:");
		expect(JSON.stringify(seen.body)).toContain("intitle:");
	});

	it.each([
		[80, 50],
		[2.5, 2],
		[-3, 1],
	])("sends a requested %p results as count %p", async (requested, count) => {
		const { seen } = await search(zai, { search_result: [] }, { numSearchResults: requested });
		expect(seen.body).toMatchObject({ count });
	});

	it("returns no more sources than requested when the engine ignores count", async () => {
		const item = ZAI_REPLY.search_result[0]!;
		const reply = {
			search_result: [1, 2, 3, 4, 5].map(i => ({ ...item, link: `https://example.com/${i}`, title: `Result ${i}` })),
		};
		const { response } = await search(zai, reply, { numSearchResults: 2 });
		expect(response?.sources.map(source => source.url)).toEqual(["https://example.com/1", "https://example.com/2"]);
	});

	it.each([
		[429, { error: { code: "1113", message: "Insufficient balance or no resource package. Please recharge." } }],
		[401, { error: { code: "1000", message: "Authentication Failed" } }],
		[403, { error: { code: 1220, message: "You do not have permission to access web_search" } }],
	])("reports Z.AI's code and reason for a %p refusal and keeps the session's account", async (status, body) => {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		await authStorage.credentials.set("zai", [
			{ type: "api_key", key: "zai-key-a" },
			{ type: "api_key", key: "zai-key-b" },
		]);
		const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const sessionKey = await modelRegistry.getApiKeyForProvider("zai", "glm-session");
		const sent: (string | null)[] = [];
		const grounding = await provider.getGroundedSearchProvider("zai-api");
		const error = await grounding
			.search({
				query: "economic events",
				systemPrompt: "Use web search.",
				authStorage,
				modelRegistry,
				model: zai,
				sessionId: "glm-session",
				fetch: async (_input, init) => {
					sent.push(new Headers(init?.headers).get("authorization"));
					return Response.json(body, { status });
				},
			})
			.then(
				() => undefined,
				(rejection: unknown) => rejection,
			);

		// The status drives the chain (a 429 starts its cooldown); the reason is what the tool reports.
		expect(error).toMatchObject({ provider: "zai-api", status });
		const reported = provider.formatSearchProviderFailure(error, { id: "zai-api", label: "Z.AI API" });
		expect(reported).toContain(`code ${body.error.code}`);
		expect(reported).toContain(body.error.message);
		// Search can bill apart from chat on this key: one request, and the chat account is neither blocked nor swapped.
		expect(sent).toEqual([`Bearer ${sessionKey}`]);
		expect(await modelRegistry.getApiKeyForProvider("zai", "glm-session")).toBe(sessionKey);
	});

	it("keeps the status and body of a failure without Z.AI's error envelope", async () => {
		const { error } = await search(zai, new Response("upstream down", { status: 503 }));
		expect(error).toMatchObject({ provider: "zai-api", status: 503 });
		expect((error as Error).message).toContain("upstream down");
	});

	it("rejects a reply without a search_result array", async () => {
		const { error } = await search(zai, { id: "20250526201557dda85ca6801b467b" });
		expect(error).toMatchObject({ provider: "zai-api", status: 502 });
	});
});

describe("Z.AI grounding selection", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	/** Every request the chain sent over the network, answered with {@link ZAI_REPLY}. */
	let requests: { url: string; authorization: string | null }[];

	/** Every `web/*` engine fails, so only an explicitly configured Z.AI web-role model can answer. */
	const failingEngine: provider.SearchProvider = {
		id: "exa",
		label: "Failing engine",
		isAvailable: () => true,
		isExplicitlyAvailable: () => true,
		isKeyless: () => false,
		search: async () => {
			throw new Error("try next");
		},
	};

	beforeEach(async () => {
		await Settings.init({ inMemory: true });
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		requests = [];
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(failingEngine);
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((input, init) => {
				requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
				return Response.json(ZAI_REPLY);
			}),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		authStorage.close();
	});

	it("never searches a Z.AI session model's grounding through the default chain", async () => {
		// The Web Search API bills per call to the account balance, so the default
		// chain reaching `web/hosted` must not expand to the GLM session model.
		authStorage.keys.setRuntime("zai", KEY);
		const result = await runSearchQuery(
			{ query: "economic events" },
			{ authStorage, modelRegistry, sessionModel: modelRegistry.find("zai", "glm-5.3")! },
		);

		expect(requests).toEqual([]);
		expect(result.details.response.provider).not.toBe("zai-api");
		expect(result.details.failures?.map(failure => failure.provider)).not.toContain("zai-api");
	});

	it("explains the opt-in when web/hosted is explicit on a GLM session", async () => {
		authStorage.keys.setRuntime("zai", KEY);
		const config = await Settings.init({ inMemory: true });
		config.setModelRole("web", "web/hosted");
		cfgRetryFallbackChains.set(config, { web: [] });
		const hostedRegistry = new ModelRegistry(authStorage, undefined, { settings: config });
		const result = await runSearchQuery(
			{ query: "economic events" },
			{
				authStorage,
				modelRegistry: hostedRegistry,
				settings: config,
				sessionModel: hostedRegistry.find("zai", "glm-5.3")!,
			},
		);

		expect(requests).toEqual([]);
		expect(result.details.failures?.map(failure => failure.reason).join(" ")).toContain("opt-in");
	});

	it("searches through an explicitly configured Z.AI web-role model on its own credential", async () => {
		authStorage.keys.setRuntime("zai", KEY);
		const config = await Settings.init({ inMemory: true });
		config.setModelRole("web", "zai/glm-5.3");
		cfgRetryFallbackChains.set(config, { web: [] });
		const webRegistry = new ModelRegistry(authStorage, undefined, { settings: config });
		const result = await runSearchQuery(
			{ query: "economic events" },
			{ authStorage, modelRegistry: webRegistry, settings: config },
		);

		expect(requests).toEqual([{ url: "https://api.z.ai/api/paas/v4/web_search", authorization: `Bearer ${KEY}` }]);
		expect(result.details.response.provider).toBe("zai-api");
		expect(result.details.response.sources.map(source => source.url)).toEqual([
			"https://www.sohu.com/a/897879632_121123890",
		]);
	});

	it("does not attempt an explicitly configured Z.AI web-role model without a credential", async () => {
		const config = await Settings.init({ inMemory: true });
		config.setModelRole("web", "zai/glm-5.3");
		cfgRetryFallbackChains.set(config, { web: [] });
		const webRegistry = new ModelRegistry(authStorage, undefined, { settings: config });
		const result = await runSearchQuery(
			{ query: "economic events" },
			{ authStorage, modelRegistry: webRegistry, settings: config },
		);

		expect(requests).toEqual([]);
		expect(result.details.response.provider).not.toBe("zai-api");
	});
});
