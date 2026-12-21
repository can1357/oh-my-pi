import { afterAll, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { searchTinyFish } from "@oh-my-pi/pi-coding-agent/web/search/providers/tinyfish";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { recordingFetch, webSearchParams } from "../helpers/Ucodingagen4";

const TEST_KEY = "test-tinyfish-key";

const providerAuthStorage = createInMemoryAuthStorage();
providerAuthStorage.keys.setRuntime("tinyfish", TEST_KEY);
vi.spyOn(providerAuthStorage.keys, "resolver").mockImplementation((provider, options) => {
	expect(provider).toBe("tinyfish");
	expect(options?.sessionId).toBe("session-tinyfish-test");
	return async () => TEST_KEY;
});
const missingAuthStorage = createInMemoryAuthStorage();
vi.spyOn(missingAuthStorage.keys, "resolver").mockImplementation(() => async () => undefined);

afterAll(() => {
	providerAuthStorage.close();
	missingAuthStorage.close();
});

const params = (query: string, authStorage: AuthStorage = providerAuthStorage) =>
	webSearchParams("tinyfish", authStorage, query, "session-tinyfish-test");

interface TinyFishMockResult {
	title: string;
	url: string | null;
	snippet: string;
	site_name?: string;
}

function results(prefix: string, count: number, start = 0): TinyFishMockResult[] {
	return Array.from({ length: count }, (_, offset) => {
		const index = start + offset;
		return {
			title: `${prefix} result ${index}`,
			url: `https://example.com/${prefix}-${index}`,
			snippet: `${prefix} snippet ${index}`,
			site_name: index === 0 ? "Example Site" : undefined,
		};
	});
}

/** A fetch serving `pages[n]` for `page=n` (empty past the end), reporting `total` results overall. */
function pagedFetch(pages: TinyFishMockResult[][], total = pages.flat().length) {
	return recordingFetch(url => {
		const page = Number(url.searchParams.get("page") ?? 0);
		return { results: pages[page] ?? [], total_results: total, page };
	});
}

const paramsOf = (url: URL) => Object.fromEntries(url.searchParams);
const pagesOf = (requests: Array<{ url: URL }>) => requests.map(request => request.url.searchParams.get("page"));

describe("TinyFish web search provider", () => {
	it.each<{ name: string; query: string; sent: Record<string, string> }>([
		{
			name: "rewrites directive queries with supported operators only",
			query: '"error handling" rust site:github.com -site:gitlab.com filetype:pdf intitle:tokio after:2024-01-01',
			sent: {
				query: '"error handling" rust filetype:pdf',
				include_domains: "github.com",
				exclude_domains: "gitlab.com",
			},
		},
		{
			name: "maps a lang: locale directive onto location and language",
			query: "Best Cheap Android Tablet lang:it-it",
			sent: { query: "Best Cheap Android Tablet", location: "IT", language: "it" },
		},
		{
			name: "sends language only when the lang: directive omits a region",
			query: "cheap tablets lang:it",
			sent: { query: "cheap tablets", language: "it" },
		},
		{
			name: "never maps a script subtag onto location",
			query: "cheap tablets lang:zh-hans",
			sent: { query: "cheap tablets", language: "zh" },
		},
	])("$name", async ({ query, sent }) => {
		const { fetch, requests } = pagedFetch([results("tinyfish", 3)]);
		await searchTinyFish({ ...params(query), fetch });
		expect(requests.map(request => paramsOf(request.url))).toEqual([{ ...sent, page: "0" }]);
	});

	it("authenticates a GET per page and applies numSearchResults across pages", async () => {
		const { fetch, requests } = pagedFetch([results("tinyfish", 10), results("tinyfish", 10, 10)]);
		const response = await searchTinyFish({ ...params("fresh fish"), numSearchResults: 12, recency: "week", fetch });

		expect(requests[0].url.origin + requests[0].url.pathname.replace(/^\/$/, "")).toBe(
			"https://api.search.tinyfish.ai",
		);
		expect(requests[0].init?.method ?? "GET").toBe("GET");
		expect(requests[0].headers.get("X-API-Key")).toBe(TEST_KEY);
		expect(requests.map(request => paramsOf(request.url))).toEqual(
			["0", "1"].map(page => ({ query: "fresh fish", recency_minutes: "10080", page })),
		);
		expect(response.provider).toBe("tinyfish");
		expect(response.authMode).toBe("api_key");
		expect(response.sources).toHaveLength(12);
		expect(response.sources[0]).toEqual({
			title: "tinyfish result 0",
			url: "https://example.com/tinyfish-0",
			snippet: "tinyfish snippet 0",
			author: "Example Site",
		});
		expect(response.sources.at(-1)).toEqual({
			title: "tinyfish result 11",
			url: "https://example.com/tinyfish-11",
			snippet: "tinyfish snippet 11",
			author: undefined,
		});
	});

	it("requests two pages for limit 20 with the day recency", async () => {
		const { fetch, requests } = pagedFetch([results("limit", 10), results("limit", 10, 10)]);
		const response = await searchTinyFish({ ...params("limit fish"), limit: 20, recency: "day", fetch });
		expect(requests.map(request => paramsOf(request.url))).toEqual(
			["0", "1"].map(page => ({ query: "limit fish", recency_minutes: "1440", page })),
		);
		expect(response.sources).toHaveLength(20);
		expect(response.sources.at(-1)?.url).toBe("https://example.com/limit-19");
	});

	it("requests page 1 when page 0 has 10 raw results but fewer usable sources", async () => {
		const firstPage = results("raw-page", 10);
		firstPage[0] = { ...firstPage[0], url: null };
		const { fetch, requests } = pagedFetch([firstPage, results("raw-page", 10, 10)]);
		const response = await searchTinyFish({ ...params("raw page fish"), limit: 11, fetch });
		expect(pagesOf(requests)).toEqual(["0", "1"]);
		// TinyFish documents no result-count parameter; the page size is its own.
		expect(requests.map(request => request.url.searchParams.has("num_results"))).toEqual([false, false]);
		expect(response.sources).toHaveLength(11);
		expect(response.sources[0]?.url).toBe("https://example.com/raw-page-1");
		expect(response.sources.at(-1)?.url).toBe("https://example.com/raw-page-11");
	});

	it("stops after a short page below 10 results even when a small limit is not met", async () => {
		const firstPage = results("short", 7);
		firstPage[3] = { ...firstPage[3], url: null };
		const { fetch, requests } = pagedFetch([firstPage, results("short", 10, 7)]);
		const response = await searchTinyFish({ ...params("short fish"), limit: 7, fetch });
		// A page below TinyFish's 10-result page size is the last one, whatever the local limit.
		expect(pagesOf(requests)).toEqual(["0"]);
		expect(response.sources).toHaveLength(6);
	});

	it("deduplicates and normalizes results across pages", async () => {
		const firstPage = results("dedupe", 10);
		firstPage[0] = {
			title: "  Primary title  ",
			url: "  https://example.com/dedupe-0  ",
			snippet: "  spaced \n snippet  ",
			site_name: "  Example  ",
		};
		firstPage[1] = { title: "Duplicate title", url: "https://example.com/dedupe-0", snippet: "duplicate snippet" };
		const { fetch, requests } = pagedFetch([firstPage, results("dedupe", 1, 10)]);
		const response = await searchTinyFish({ ...params("dedupe fish"), limit: 10, fetch });
		expect(pagesOf(requests)).toEqual(["0", "1"]);
		expect(response.sources).toHaveLength(10);
		expect(response.sources[0]).toMatchObject({
			title: "Primary title",
			url: "https://example.com/dedupe-0",
			snippet: "spaced snippet",
		});
		expect(response.sources.at(-1)?.url).toBe("https://example.com/dedupe-10");
	});

	it.each([
		{ name: "page 0 returns fewer than 10 raw results", limit: 20, served: 9, sources: 9 },
		{ name: "the default 10-result page is full", limit: undefined, served: 10, sources: 10 },
		{ name: "the local limit is 10 or below", limit: 7, served: 10, sources: 7 },
	])("requests a single page when $name", async ({ limit, served, sources }) => {
		const { fetch, requests } = pagedFetch([results("single", served)]);
		const response = await searchTinyFish({ ...params("single fish"), limit, fetch });
		expect(requests.map(request => paramsOf(request.url))).toEqual([{ query: "single fish", page: "0" }]);
		expect(response.sources).toHaveLength(sources);
		expect(response.sources.at(-1)?.url).toBe(`https://example.com/single-${sources - 1}`);
	});

	it.each([
		[401, "tinyfish: 401 unauthorized", 1],
		[402, "tinyfish: 402 credits exhausted", 1],
		// A second-page failure propagates too.
		[402, "tinyfish: 402 credits exhausted", 2],
	] as const)("maps HTTP %d to a SearchProviderError on page request %d", async (status, message, failingRequest) => {
		const { fetch, requests } = recordingFetch(url =>
			requests.length === failingRequest
				? new Response("upstream rejected", { status })
				: { results: results("page-error", 10), total_results: 20, page: Number(url.searchParams.get("page")) },
		);
		const error = await searchTinyFish({ ...params("bad auth"), limit: 20, fetch }).catch((cause: unknown) => cause);
		expect(pagesOf(requests)).toEqual(failingRequest === 1 ? ["0"] : ["0", "1"]);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({ provider: "tinyfish", status, message });
	});

	it("throws a clear error when TinyFish credentials are missing", async () => {
		const { fetch, requests } = recordingFetch();
		await expect(searchTinyFish({ ...params("missing creds", missingAuthStorage), fetch })).rejects.toThrow(
			'TinyFish credentials not found. Set TINYFISH_API_KEY or configure an API key for provider "tinyfish".',
		);
		expect(requests).toHaveLength(0);
	});
});
