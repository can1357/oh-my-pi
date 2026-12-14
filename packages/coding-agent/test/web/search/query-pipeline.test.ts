/**
 * Central directive pipeline: executeSearch parses the query once, hands the
 * StructuredQuery to the role-selected provider, then filters the returned
 * sources — enforcing constraints the provider ignored, holding scope
 * directives even when nothing is left, and relaxing any other dimension
 * that would eliminate every result.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { runSearchQuery, type SearchQueryParams } from "@oh-my-pi/pi-coding-agent/web/search";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { BraveProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/brave";
import {
	type SearchProviderId,
	SearchProviderError,
	type SearchResponse,
	type SearchSource,
} from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const SOURCES: SearchSource[] = [
	{ title: "Docs page", url: "https://docs.example.com/guide" },
	{ title: "Blog post", url: "https://blog.other.com/post" },
];

const openAuthStorages: AuthStorage[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const authStorage of openAuthStorages.splice(0)) authStorage.close();
});

function fake(
	id: SearchProviderId,
	search: (params: SearchParams) => Promise<SearchResponse>,
	available = true,
): provider.SearchProvider {
	return {
		id,
		label: id,
		isAvailable: () => available,
		isExplicitlyAvailable: () => true,
		isKeyless: () => false,
		search,
	};
}

const answering = (id: SearchProviderId, sources = SOURCES) => fake(id, async () => ({ provider: id, sources }));

/** The web role on `role` with no fallbacks; `getSearchProvider` resolves the given providers (role included). */
async function roleChain(role: provider.SearchProvider, others: provider.SearchProvider[] = []) {
	const config = await Settings.init({ inMemory: true });
	config.setModelRole("web", `web/${role.id}`);
	cfgRetryFallbackChains.set(config, { web: [] });
	const authStorage = createInMemoryAuthStorage();
	openAuthStorages.push(authStorage);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: config });
	const known = [role, ...others];
	vi.spyOn(provider, "getSearchProvider").mockImplementation(async requested => {
		const match = known.find(candidate => candidate.id === requested);
		if (!match) throw new Error(`Unexpected provider: ${requested}`);
		return match;
	});
	return { authStorage, modelRegistry };
}

describe("web search directive pipeline", () => {
	it("passes the parsed query to the role-selected provider and post-filters ignored constraints", async () => {
		let seen: SearchParams | undefined;
		const context = await roleChain(
			fake("brave", async params => {
				seen = params;
				return { provider: "brave", sources: SOURCES };
			}),
		);
		const result = await runSearchQuery({ query: "guide site:docs.example.com" }, context);
		expect(seen?.model).toMatchObject({ provider: "web", id: "brave" });
		expect(seen?.parsedQuery).toMatchObject({ sites: ["docs.example.com"], text: "guide" });
		expect(result.details.response.sources.map(source => source.url)).toEqual(["https://docs.example.com/guide"]);
		expect(result.content[0]?.text).not.toContain("Note:");
	});

	it("keeps a Brave result inside a site path past the limit without excluding the whole host", async () => {
		const brave = new BraveProvider();
		const context = await roleChain(brave);
		context.authStorage.keys.setRuntime("brave", "test-brave-key");
		const url = "https://huggingface.co/zai-org/GLM-5";
		const webResults = [{ url: "https://huggingface.co/other/GLM-5" }, { url: `${url}/discussions` }, { url }];
		const search = brave.search.bind(brave);
		vi.spyOn(brave, "search").mockImplementation(params =>
			search({
				...params,
				fetch: async input => {
					const { searchParams } = new URL(String(input));
					const results = searchParams.get("q") === "GLM-5 site:huggingface.co" ? webResults : [];
					return Response.json({ web: { results: results.slice(0, Number(searchParams.get("count"))) } });
				},
			}),
		);
		const result = await runSearchQuery(
			{ query: "GLM-5 site:huggingface.co/zai-org/GLM-5 -site:huggingface.co/zai-org/GLM-5/discussions", limit: 1 },
			context,
		);
		expect(result.details.response.sources.map(source => source.url)).toEqual([url]);
	});

	it("reports an empty search without treating it as a provider error", async () => {
		const result = await runSearchQuery({ query: "guide" }, await roleChain(answering("brave", [])));
		expect(result.details.error).toBeUndefined();
		expect(result.details.response.sources).toEqual([]);
		expect(result.content[0]?.text).toBe("No results from brave.");
	});

	it("returns an empty result, not off-site sources, when nothing matches a site: directive", async () => {
		const result = await runSearchQuery({ query: "guide site:nowhere.example" }, await roleChain(answering("brave")));
		expect(result.details.error).toBeUndefined();
		expect(result.details.response.sources).toEqual([]);
		expect(result.content[0]?.text).toBe("No results from brave matched `site:nowhere.example`.");
	});

	it("names an engine whose results all fell outside the scope when a later engine answers", async () => {
		const offPath = answering("parallel", [{ title: "News", url: "https://openai.com/news/a" }]);
		const inPath = answering("exa", [{ title: "Codex", url: "https://openai.com/index/codex" }]);
		const context = await roleChain(offPath, [inPath]);
		cfgRetryFallbackChains.set(settings, { web: ["web/exa"] });

		const result = await runSearchQuery({ query: "codex site:openai.com/index" }, context);
		expect(result.details.response.provider).toBe("exa");
		expect(result.details.failures).toEqual([
			{ provider: "parallel", label: "parallel", reason: "no results inside `site:openai.com/index`", status: 204 },
		]);
		expect(result.content[0]?.text).toStartWith(
			"Note: answered by exa after parallel returned no results inside `site:openai.com/index`",
		);
	});

	it("relaxes a non-scope constraint that matches nothing and leads the LLM text with a note", async () => {
		const result = await runSearchQuery({ query: "guide intitle:nowhere" }, await roleChain(answering("brave")));
		expect(result.details.response.sources).toHaveLength(SOURCES.length);
		expect(result.content[0]?.text).toStartWith(
			"Note: no results matched `intitle:nowhere`; the constraint was relaxed",
		);
	});

	it.each<[string, string, SearchProviderId]>([
		["routes an X-only query to xAI ahead of the role's engine", "tern site:x.com", "xai"],
		["keeps the role's engine for queries that are not X-only", "tern site:x.com site:github.com", "brave"],
	])("%s", async (_name, query, expected) => {
		const context = await roleChain(answering("brave"));
		context.authStorage.keys.setRuntime("xai", "test-xai-key");
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(
			answering("xai", [{ title: "Post", url: "https://x.com/jack/status/20" }]),
		);
		expect((await runSearchQuery({ query }, context)).details.response.provider).toBe(expected);
	});

	it.each<[string, SearchQueryParams, SearchProviderId]>([
		[
			"routes a Hacker News-only query to the HN engine ahead of the role's engine",
			{ query: "tern site:news.ycombinator.com/item" },
			"hackernews",
		],
		[
			"keeps the role's engine when another site shares the query",
			{ query: "tern site:news.ycombinator.com site:github.com" },
			"brave",
		],
		[
			"keeps a per-request model selector for a Hacker News-only query",
			{ query: "tern site:news.ycombinator.com", model: "web/brave" },
			"brave",
		],
	])("%s", async (_name, params, expected) => {
		const hn = answering("hackernews", [{ title: "Thread", url: "https://news.ycombinator.com/item?id=1" }]);
		const context = await roleChain(answering("brave"), [hn]);
		expect((await runSearchQuery(params, context)).details.response.provider).toBe(expected);
	});

	it("skips an engine that answered 429 on later calls instead of paying the rate limit again", async () => {
		let parallelCalls = 0;
		const parallel = fake("parallel", async () => {
			parallelCalls++;
			throw new SearchProviderError("parallel", "parallel: MCP rate limit reached (429)", 429);
		});
		const context = await roleChain(parallel, [answering("exa")]);
		cfgRetryFallbackChains.set(settings, { web: ["web/exa"] });

		await runSearchQuery({ query: "first" }, context);
		const second = await runSearchQuery({ query: "second" }, context);
		expect(parallelCalls).toBe(1);
		expect(second.details.response.provider).toBe("exa");
		expect(second.content[0]?.text).toContain("rate-limited (429)");
	});

	it("uses a request model override instead of modelRoles.web", async () => {
		const byModel = (id: SearchProviderId, available = true) =>
			fake(
				id,
				async params => ({ provider: id, sources: [{ title: params.model.id, url: `https://${id}.example` }] }),
				available,
			);
		const context = await roleChain(byModel("jina"), [byModel("exa", false)]);
		const result = await runSearchQuery({ query: "override", model: "web/exa" }, context);
		expect(result.details.response.provider).toBe("exa");
		expect(result.details.response.sources[0]?.title).toBe("exa");
	});
});
