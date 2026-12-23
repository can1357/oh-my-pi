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
			"Note: answered by exa after parallel failed (no results inside `site:openai.com/index`)",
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
		[
			"routes an EDGAR-filings query to the EDGAR engine ahead of the role's engine",
			{ query: '"going concern" site:www.sec.gov/Archives site:efts.sec.gov' },
			"sec",
		],
		[
			"keeps the role's engine for sec.gov pages other than filings",
			{ query: '"staff accounting bulletin 121" site:sec.gov' },
			"brave",
		],
		[
			"keeps the role's engine when a non-SEC site shares an EDGAR query",
			{ query: '"going concern" site:sec.gov/Archives site:reuters.com' },
			"brave",
		],
		[
			"keeps a per-request model selector for an EDGAR-filings query",
			{ query: '"going concern" site:sec.gov/Archives', model: "web/brave" },
			"brave",
		],
	])("%s", async (_name, params, expected) => {
		const hn = answering("hackernews", [{ title: "Thread", url: "https://news.ycombinator.com/item?id=1" }]);
		const sec = answering("sec", [
			{ title: "Filing", url: "https://www.sec.gov/Archives/edgar/data/1/000000000126000001/a.htm" },
		]);
		const context = await roleChain(answering("brave"), [hn, sec]);
		expect((await runSearchQuery(params, context)).details.response.provider).toBe(expected);
	});

	it.each<[string, SearchQueryParams]>([
		["routed", { query: '"going concern" site:efts.sec.gov' }],
		["pinned", { query: '"going concern" site:efts.sec.gov', model: "web/sec" }],
	])("keeps the filings EDGAR finds for a %s query scoped only to its search host", async (_name, params) => {
		const filing = { title: "Filing", url: "https://www.sec.gov/Archives/edgar/data/1/000000000126000001/a.htm" };
		const context = await roleChain(answering("brave"), [answering("sec", [filing])]);
		const { response } = (await runSearchQuery(params, context)).details;
		expect(response.provider).toBe("sec");
		expect(response.sources.map(source => source.url)).toEqual([filing.url]);
	});

	it("keeps a filer's filings when the query pads the CIK in the archive path with zeros", async () => {
		const filing = { title: "Filing", url: "https://www.sec.gov/Archives/edgar/data/1/000000000126000001/a.htm" };
		const context = await roleChain(answering("brave"), [answering("sec", [filing])]);
		const { response } = (
			await runSearchQuery({ query: "merger site:sec.gov/Archives/edgar/data/0000000001" }, context)
		).details;
		expect(response.provider).toBe("sec");
		expect(response.sources.map(source => source.url)).toEqual([filing.url]);
	});

	it("drops an excluded filer's filings when the query pads the CIK in the archive path with zeros", async () => {
		const filing = (cik: number) => ({
			title: "Filing",
			url: `https://www.sec.gov/Archives/edgar/data/${cik}/000000000126000001/a.htm`,
		});
		const context = await roleChain(answering("brave"), [answering("sec", [filing(1), filing(2)])]);
		const { response } = (
			await runSearchQuery(
				{ query: "merger site:sec.gov/Archives -site:sec.gov/Archives/edgar/data/0000000001" },
				context,
			)
		).details;
		expect(response.sources.map(source => source.url)).toEqual([filing(2).url]);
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
