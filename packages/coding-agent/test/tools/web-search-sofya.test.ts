import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { searchSofya } from "@oh-my-pi/pi-coding-agent/web/search/providers/sofya";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { captureJson, searchFixture, type SearchRequest } from "../helpers/ucodingagen7";

const TEST_KEY = "sofya_live_test_key";

const keyedStorage = createInMemoryAuthStorage();
keyedStorage.keys.setRuntime("sofya", TEST_KEY);
const keylessStorage = createInMemoryAuthStorage();

beforeEach(() => {
	// Hide any ambient SOFYA_API_KEY so the keyless storage really has no key.
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(() => {
	keyedStorage.close();
	keylessStorage.close();
});

const keyed = searchFixture("sofya", keyedStorage);
const keyless = searchFixture("sofya", keylessStorage);

const RESULTS = {
	query: "bun",
	answer: null,
	results: [
		{
			title: "Bun v1.4.3",
			url: "https://bun.com/blog/bun-v1.4.3",
			description: "Fixes 166 issues,\n  addressing 122 👍.",
			content: "Fixes 166 issues, addressing 122 👍. Full release notes follow.",
			published_date: "2026-10-30",
		},
		{ title: "", url: "https://bun.com/docs", content: "", published_date: null },
		{ title: "dup", url: "https://bun.com/blog/bun-v1.4.3", content: "duplicate" },
		{ title: "bad", url: "javascript:alert(1)", content: "dropped" },
	],
	credits_used: 1,
	credits_remaining: 99,
};

async function bodyFor(query: string, extra: { recency?: "week"; numSearchResults?: number } = {}) {
	const captured: SearchRequest[] = [];
	await searchSofya({ ...keyed(query), ...extra, fetch: captureJson(captured, () => Response.json(RESULTS)) });
	return captured[0].body;
}

describe("Sofya web search provider", () => {
	it("sends the key as a bearer token with a snippets-depth body", async () => {
		const captured: SearchRequest[] = [];
		const response = await searchSofya({
			...keyed("bun runtime release notes"),
			fetch: captureJson(captured, () => Response.json(RESULTS)),
		});

		expect(captured).toHaveLength(1);
		expect(captured[0].url).toBe("https://sofya.co/v1/search");
		expect(captured[0].headers.get("Authorization")).toBe(`Bearer ${TEST_KEY}`);
		expect(captured[0].body).toEqual({
			query: "bun runtime release notes",
			search_depth: "snippets",
			max_results: 10,
		});
		expect(response.authMode).toBe("api_key");
	});

	it("fails without a key and never calls the API", async () => {
		const captured: SearchRequest[] = [];
		await expect(
			searchSofya({ ...keyless("bun"), fetch: captureJson(captured, () => Response.json(RESULTS)) }),
		).rejects.toThrow("Sofya credentials not found");
		expect(captured).toHaveLength(0);
	});

	it("maps results, dedupes URLs, and drops non-http URLs", async () => {
		const response = await searchSofya({ ...keyed("bun"), fetch: captureJson([], () => Response.json(RESULTS)) });

		expect(response.sources).toHaveLength(2);
		expect(response.sources[0]).toMatchObject({
			title: "Bun v1.4.3",
			url: "https://bun.com/blog/bun-v1.4.3",
			snippet: "Fixes 166 issues, addressing 122 👍.",
			publishedDate: "2026-10-30",
		});
		expect(response.sources[0].ageSeconds).toBeGreaterThan(0);
		expect(response.sources[1]).toMatchObject({ title: "https://bun.com/docs", url: "https://bun.com/docs" });
		expect(response.sources[1].snippet).toBeUndefined();
		expect(response.sources[1].publishedDate).toBeUndefined();
	});

	it("maps site:, -site:, an exclusive before: bound, phrases, and exclusions onto native fields", async () => {
		expect(
			await bodyFor(
				'"error handling" rust -unsafe site:github.com -site:reddit.com after:2025-01-01 before:2026-01-01',
			),
		).toEqual({
			query: '"error handling" rust -unsafe',
			search_depth: "snippets",
			max_results: 10,
			include_domains: ["github.com"],
			exclude_domains: ["reddit.com"],
			freshness: "2025-01-01:2025-12-31",
		});
	});

	it("sends at most 10 hosts per domain list", async () => {
		const hosts = Array.from({ length: 12 }, (_, i) => `s${i}.example.com`);
		const body = await bodyFor(
			`bun ${hosts.map(h => `site:${h}`).join(" ")} ${hosts.map(h => `-site:x${h}`).join(" ")}`,
		);
		expect(body.include_domains).toEqual(hosts.slice(0, 10));
		expect(body.exclude_domains).toEqual(hosts.slice(0, 10).map(h => `x${h}`));
	});

	it("closes an open date bound and prefers it over recency", async () => {
		const today = new Date().toISOString().slice(0, 10);
		expect((await bodyFor("bun after:2025-01-01", { recency: "week" })).freshness).toBe(`2025-01-01:${today}`);
		expect((await bodyFor("bun before:2025-01-01")).freshness).toBe("1970-01-01:2024-12-31");
	});

	it("reports a query Sofya relaxed or corrected", async () => {
		const search = (payload: unknown) =>
			searchSofya({ ...keyed("bun site:bun.com"), fetch: captureJson([], () => Response.json(payload)) });
		expect((await search({ ...RESULTS, relaxed_query: "bun", altered_query: null })).searchQueries).toEqual(["bun"]);
		expect((await search({ ...RESULTS, altered_query: "bun js" })).searchQueries).toEqual(["bun js"]);
		expect((await search({ ...RESULTS, relaxed_query: null, altered_query: null })).searchQueries).toBeUndefined();
	});

	it("passes recency through as freshness and clamps the result count", async () => {
		expect(await bodyFor("bun release", { recency: "week", numSearchResults: 500 })).toEqual({
			query: "bun release",
			search_depth: "snippets",
			max_results: 20,
			freshness: "week",
		});
	});

	it("never sends search operators as keywords", async () => {
		expect((await bodyFor("site:github.com site:docs.rs")).query).toBe("github.com docs.rs");
	});

	it("rejects a date-only query without calling the API", async () => {
		const captured: SearchRequest[] = [];
		await expect(
			searchSofya({ ...keyed("after:2025-01-01"), fetch: captureJson(captured, () => Response.json(RESULTS)) }),
		).rejects.toThrow("Sofya needs search terms");
		expect(captured).toHaveLength(0);
	});

	it("rejects an unexpected response shape", async () => {
		await expect(
			searchSofya({ ...keyed("bun"), fetch: captureJson([], () => Response.json({ detail: "nope" })) }),
		).rejects.toThrow("unexpected response shape");
		await expect(searchSofya({ ...keyed("bun"), fetch: captureJson([], () => Response.json(null)) })).rejects.toThrow(
			"unexpected response shape",
		);
	});

	it("is auto-admitted only with a key", async () => {
		const provider = await getSearchProvider("sofya");
		expect(await provider.isAvailable(keylessStorage)).toBe(false);
		expect(await provider.isAvailable(keyedStorage)).toBe(true);
	});
});
