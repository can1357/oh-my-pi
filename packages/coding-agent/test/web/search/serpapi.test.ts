import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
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

const keyedAuth = {
	keys: {
		get: async () => "test-key",
		resolver: () => async () => "test-key",
		source: () => ({ kind: "env", concrete: true }),
	},
} as unknown as AuthStorage;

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
});

function baseParams(query: string) {
	return { query, systemPrompt: "SerpApi test prompt", model: serpApiModel, modelRegistry };
}

/** Run a search against a fetch answering every request with `respond`; returns the requested URLs. */
async function search(
	query: string,
	respond: () => Response,
	extra: { recency?: "day" | "week" | "month" | "year"; limit?: number; authStorage?: AuthStorage } = {},
) {
	const urls: URL[] = [];
	const fetch: FetchImpl = async input => {
		urls.push(new URL(String(input)));
		return respond();
	};
	const response = await searchSerpApi({ ...baseParams(query), authStorage: keyedAuth, fetch, ...extra });
	return { response, urls };
}

describe("SerpApi engine routing", () => {
	it("uses google_light for a plain query and sends neither num nor tbs", () => {
		const request = buildSerpApiSearchRequest({ ...baseParams("bun runtime"), authStorage: keyedAuth });
		expect(request.engine).toBe("google_light");
		expect(request.query).toEqual({ q: "bun runtime" });
		expect(request.numResults).toBe(10);
	});

	it("switches to google with tbs when recency is set", () => {
		const request = buildSerpApiSearchRequest({
			...baseParams("bun runtime"),
			authStorage: keyedAuth,
			recency: "week",
		});
		expect(request.engine).toBe("google");
		expect(request.query).toMatchObject({ q: "bun runtime", tbs: "qdr:w", num: 10 });
	});

	it("switches to google with num when more than ten results are requested", () => {
		const request = buildSerpApiSearchRequest({ ...baseParams("bun runtime"), authStorage: keyedAuth, limit: 15 });
		expect(request.engine).toBe("google");
		expect(request.query).toMatchObject({ num: 15 });
		expect(request.query.tbs).toBeUndefined();
	});

	it("keeps Google operators in q", () => {
		const request = buildSerpApiSearchRequest({
			...baseParams('"release notes" site:bun.com after:2026-01-01'),
			authStorage: keyedAuth,
		});
		expect(String(request.query.q)).toContain("site:bun.com");
		expect(String(request.query.q)).toContain('"release notes"');
		expect(String(request.query.q)).toContain("after:2026-01-01");
	});
});

describe("SerpApi searchSerpApi", () => {
	const organic = [
		{ title: "Bun 1.3", link: "https://bun.com/blog/bun-v1.3", snippet: "release", date: "Oct 10, 2025" },
		{ title: "Bun docs", link: "https://bun.com/docs", snippet: "docs" },
	];

	it("sends engine, json_restrictor and api_key, and normalizes organic results", async () => {
		const { response, urls } = await search("bun", () =>
			Response.json({
				organic_results: organic,
				answer_box: { answer: "1.3.4" },
				related_questions: [{ question: "Is Bun stable?" }],
			}),
		);
		expect(urls).toHaveLength(1);
		const url = urls[0];
		expect(`${url.origin}${url.pathname}`).toBe("https://serpapi.com/search.json");
		expect(url.searchParams.get("engine")).toBe("google_light");
		expect(url.searchParams.get("q")).toBe("bun");
		expect(url.searchParams.get("api_key")).toBe("test-key");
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
		expect(response.sources[0].publishedDate).toBe("Oct 10, 2025");
	});

	it("treats SerpApi's no-results reply as an empty result", async () => {
		const { response } = await search("zzqx", () =>
			Response.json({ error: "Google hasn't returned any results for this query." }),
		);
		expect(response.sources).toEqual([]);
	});

	it("names an exhausted monthly plan and never echoes the key", async () => {
		const error = await search("bun", () =>
			Response.json({ error: "Your account has run out of searches." }, { status: 429 }),
		).catch(caught => caught);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error.status).toBe(429);
		expect(error.message).toContain("quota exhausted");
		expect(error.message).not.toContain("test-key");
	});

	it("fails a 200 reply that carries any other error", async () => {
		const error = await search("bun", () => Response.json({ error: "Unsupported `foo` location." })).catch(
			caught => caught,
		);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error.message).toContain("Unsupported `foo` location.");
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
	it("dedupes news against organic links, caps at numResults, and falls back to the knowledge graph", () => {
		const response = normalizeSerpApiSearch(
			{
				organic_results: [
					{ title: "A", link: "https://a.example/" },
					{ title: "B", link: "https://b.example/" },
				],
				news_results: [{ title: "A again", link: "https://a.example/" }],
				top_stories: [{ title: "C", link: "https://c.example/" }],
				knowledge_graph: { title: "Bun", description: "JavaScript runtime" },
			},
			2,
		);
		expect(response.sources.map(source => source.title)).toEqual(["A", "B"]);
		expect(response.answer).toBe("Bun: JavaScript runtime");
	});
});
