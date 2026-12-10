import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	buildSerpApiSearchRequest,
	normalizeSerpApiSearch,
	searchSerpApi,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/serpapi";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const catalogAuthStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(catalogAuthStorage);
const serpApiModel = modelRegistry.find("web", "serpapi")!;

const KEY = "serp-test-key-123";
const keyedAuth = createInMemoryAuthStorage();
keyedAuth.keys.setRuntime("serpapi", KEY);

let savedEnvKey: string | undefined;
beforeEach(() => {
	savedEnvKey = process.env.SERPAPI_API_KEY;
	delete process.env.SERPAPI_API_KEY;
});
afterEach(() => {
	if (savedEnvKey === undefined) delete process.env.SERPAPI_API_KEY;
	else process.env.SERPAPI_API_KEY = savedEnvKey;
});
afterAll(() => {
	catalogAuthStorage.close();
	keyedAuth.close();
});

function baseParams(query: string) {
	return { query, systemPrompt: "SerpApi test prompt", model: serpApiModel, modelRegistry, authStorage: keyedAuth };
}

/** Run a search against `fetch`; returns the response and every requested URL. */
async function search(query: string, respond: (url: URL) => Response | Promise<Response>, extra = {}) {
	const urls: URL[] = [];
	const fetch: FetchImpl = async input => {
		const url = new URL(String(input));
		urls.push(url);
		return respond(url);
	};
	const response = await searchSerpApi({ ...baseParams(query), fetch, ...extra });
	return { response, urls };
}

describe("SerpApi engine routing", () => {
	it("uses google_light for a plain query", () => {
		const request = buildSerpApiSearchRequest(baseParams("bun runtime"));
		expect(request.engine).toBe("google_light");
		expect(request.query).toEqual({ q: "bun runtime" });
	});

	it("switches to google with tbs, and no num, when recency is set", () => {
		const request = buildSerpApiSearchRequest({ ...baseParams("bun runtime"), recency: "week" });
		expect(request.engine).toBe("google");
		expect(request.query).toEqual({ q: "bun runtime", tbs: "qdr:w" });
	});

	it("caps a larger request at the single page Google returns", async () => {
		const organic = Array.from({ length: 12 }, (_, i) => ({ title: `R${i}`, link: `https://r${i}.example/` }));
		const { response, urls } = await search("bun runtime", () => Response.json({ organic_results: organic }), {
			limit: 15,
		});
		expect(urls).toHaveLength(1);
		expect(urls[0].searchParams.get("engine")).toBe("google_light");
		expect(urls[0].searchParams.has("num")).toBe(false);
		expect(response.sources).toHaveLength(10);
	});

	it("keeps Google operators in q", () => {
		const q = String(buildSerpApiSearchRequest(baseParams('"release notes" site:bun.com after:2026-01-01')).query.q);
		expect(q).toContain("site:bun.com");
		expect(q).toContain('"release notes"');
		expect(q).toContain("after:2026-01-01");
	});
});

describe("SerpApi searchSerpApi", () => {
	it("sends the stored serpapi key, engine and json_restrictor, and normalizes the SERP", async () => {
		const { response, urls } = await search("bun", () =>
			Response.json({
				organic_results: [
					{ title: "Bun 1.3", link: "https://bun.com/blog/bun-v1.3", snippet: "release", date: "Oct 10, 2025" },
					{ title: "Bun docs", link: "https://bun.com/docs", snippet: "docs" },
				],
				answer_box: { answer: "1.3.4" },
				related_questions: [{ question: "Is Bun stable?" }],
			}),
		);
		const url = urls[0];
		expect(`${url.origin}${url.pathname}`).toBe("https://serpapi.com/search.json");
		expect(url.searchParams.get("api_key")).toBe(KEY);
		expect(url.searchParams.get("q")).toBe("bun");
		expect(url.searchParams.get("json_restrictor")).toContain("organic_results");
		expect(response).toMatchObject({
			provider: "serpapi",
			answer: "1.3.4",
			relatedQuestions: ["Is Bun stable?"],
			authMode: "api_key",
		});
		expect(response.sources.map(source => source.url)).toEqual([
			"https://bun.com/blog/bun-v1.3",
			"https://bun.com/docs",
		]);
	});

	it("normalizes SerpApi's no-results reply to no sources", async () => {
		const { response } = await search("zzqx", () =>
			Response.json({ error: "Google hasn't returned any results for this query." }),
		);
		expect(response.sources).toEqual([]);
	});

	it("names an exhausted monthly plan", async () => {
		const error = await search("bun", () =>
			Response.json({ error: "Your account has run out of searches." }, { status: 429 }),
		).catch(caught => caught);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error.status).toBe(429);
		expect(error.message).toContain("quota exhausted");
	});

	it.each([
		["an HTTP error body", (url: URL) => new Response(`upstream rejected ${url}`, { status: 502 })],
		["a 200 error field", (url: URL) => Response.json({ error: `Invalid request ${url}` })],
		[
			"a rejected fetch",
			(url: URL) => {
				throw new TypeError(`fetch failed for ${url}`);
			},
		],
	])("removes the key when %s echoes the request URL", async (_case, respond) => {
		const error = await search("bun", respond).catch(caught => caught);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error.message).toContain("api_key=<redacted>");
		expect(error.message).not.toContain(KEY);
	});

	it("reports missing credentials before any request", async () => {
		const authStorage = createInMemoryAuthStorage();
		try {
			let called = false;
			const fetch: FetchImpl = async () => {
				called = true;
				return Response.json({});
			};
			const error = await searchSerpApi({ ...baseParams("bun"), authStorage, fetch }).catch(caught => caught);
			expect(String(error)).toContain("SERPAPI_API_KEY");
			expect(called).toBe(false);
		} finally {
			authStorage.close();
		}
	});
});

describe("SerpApi normalizeSerpApiSearch", () => {
	it("dedupes news against organic links before applying the cap", () => {
		const response = normalizeSerpApiSearch(
			{
				organic_results: [
					{ title: "A", link: "https://a.example/" },
					{ title: "B", link: "https://b.example/" },
				],
				news_results: [
					{ title: "A again", link: "https://a.example/" },
					{ title: "C", link: "https://c.example/" },
					{ title: "D", link: "https://d.example/" },
				],
				knowledge_graph: { title: "Bun", description: "JavaScript runtime" },
			},
			3,
		);
		expect(response.sources.map(source => source.title)).toEqual(["A", "B", "C"]);
		expect(response.answer).toBe("Bun: JavaScript runtime");
	});

	it("reads Top Stories both as a list and grouped by section", () => {
		const grouped = normalizeSerpApiSearch(
			{
				top_stories: {
					"Top stories": [{ title: "S1", link: "https://s1.example/" }],
					"Also in the news": [{ title: "S2", link: "https://s2.example/" }],
				},
			},
			10,
		);
		expect(grouped.sources.map(source => source.title)).toEqual(["S1", "S2"]);
		const flat = normalizeSerpApiSearch({ top_stories: [{ title: "S3", link: "https://s3.example/" }] }, 10);
		expect(flat.sources.map(source => source.title)).toEqual(["S3"]);
	});
});
