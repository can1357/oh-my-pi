import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { searchOlostep } from "@oh-my-pi/pi-coding-agent/web/search/providers/olostep";
import { recencyAfterDate } from "@oh-my-pi/pi-coding-agent/web/search/utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { captureJson, searchFixture, type SearchRequest } from "../helpers/ucodingagen7";

const TEST_KEY = "olostep_test_key";

const keyedStorage = createInMemoryAuthStorage();
keyedStorage.keys.setRuntime("olostep", TEST_KEY);
const keylessStorage = createInMemoryAuthStorage();

beforeEach(() => {
	// Hide any ambient OLOSTEP_API_KEY so the keyless storage really has no key.
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(() => {
	keyedStorage.close();
	keylessStorage.close();
});

const keyed = searchFixture("olostep", keyedStorage);
const keyless = searchFixture("olostep", keylessStorage);

const RESULTS = {
	id: "search_test",
	object: "search",
	query: "bun",
	credits_consumed: 15,
	result: {
		links: [
			{
				url: "https://bun.com/blog/bun-v1.4.3",
				title: "Bun v1.4.3 | Bun Blog",
				description: "Fixes 166 issues,\n  addressing 122 👍.",
				published_at: "2026-10-30T09:00:00Z",
			},
			{ url: "https://bun.com/docs", title: "", description: "", published_at: null },
			{ url: "https://bun.com/blog/bun-v1.4.3", title: "dup", description: "duplicate", published_at: null },
			{ url: "javascript:alert(1)", title: "bad", description: "dropped", published_at: null },
		],
	},
};

async function bodyFor(query: string, extra: { recency?: "week"; numSearchResults?: number } = {}) {
	const captured: SearchRequest[] = [];
	await searchOlostep({ ...keyed(query), ...extra, fetch: captureJson(captured, () => Response.json(RESULTS)) });
	return captured[0].body;
}

describe("Olostep web search provider", () => {
	it("sends the key as a bearer token with only the query and limit", async () => {
		const captured: SearchRequest[] = [];
		const response = await searchOlostep({
			...keyed("bun runtime release notes"),
			fetch: captureJson(captured, () => Response.json(RESULTS)),
		});

		expect(captured).toHaveLength(1);
		expect(captured[0].url).toBe("https://api.olostep.com/v1/searches");
		expect(captured[0].headers.get("Authorization")).toBe(`Bearer ${TEST_KEY}`);
		expect(captured[0].body).toEqual({ query: "bun runtime release notes", limit: 10 });
		expect(response.authMode).toBe("api_key");
	});

	it("fails without a key and never calls the API", async () => {
		const captured: SearchRequest[] = [];
		await expect(
			searchOlostep({ ...keyless("bun"), fetch: captureJson(captured, () => Response.json(RESULTS)) }),
		).rejects.toThrow("Olostep credentials not found");
		expect(captured).toHaveLength(0);
	});

	it("maps links, dedupes URLs, and drops non-http URLs", async () => {
		const response = await searchOlostep({ ...keyed("bun"), fetch: captureJson([], () => Response.json(RESULTS)) });

		expect(response.sources).toHaveLength(2);
		expect(response.sources[0]).toMatchObject({
			title: "Bun v1.4.3 | Bun Blog",
			url: "https://bun.com/blog/bun-v1.4.3",
			snippet: "Fixes 166 issues, addressing 122 👍.",
			publishedDate: "2026-10-30T09:00:00Z",
		});
		expect(response.sources[0].ageSeconds).toBeGreaterThan(0);
		expect(response.sources[1]).toMatchObject({ title: "https://bun.com/docs", url: "https://bun.com/docs" });
		expect(response.sources[1].snippet).toBeUndefined();
		expect(response.sources[1].publishedDate).toBeUndefined();
	});

	it("maps site: and -site: to domain fields and keeps dates, phrases, and exclusions in the query", async () => {
		expect(
			await bodyFor(
				'"error handling" rust -unsafe site:github.com/rust-lang -site:reddit.com after:2025-01-01 before:2026-01-01',
			),
		).toEqual({
			query: '"error handling" rust -unsafe after:2025-01-01 before:2026-01-01',
			limit: 10,
			include_domains: ["github.com"],
			exclude_domains: ["reddit.com"],
		});
	});

	it("turns recency into an after: bound and clamps the result count", async () => {
		expect(await bodyFor("bun release", { recency: "week", numSearchResults: 500 })).toEqual({
			query: `bun release after:${recencyAfterDate("week")}`,
			limit: 25,
		});
	});

	it("prefers explicit date bounds over recency", async () => {
		expect((await bodyFor("bun after:2025-01-01", { recency: "week" })).query).toBe("bun after:2025-01-01");
		expect((await bodyFor("bun before:2025-01-01", { recency: "week" })).query).toBe("bun before:2025-01-01");
	});

	it("drops results dated before the recency window but keeps undated ones", async () => {
		const today = new Date().toISOString().slice(0, 10);
		const links = [
			{ title: "fresh", url: "https://example.com/fresh", published_at: today },
			{ title: "stale", url: "https://example.com/stale", published_at: "2020-01-01" },
			{ title: "undated", url: "https://example.com/undated", published_at: null },
		];
		const search = (recency?: "week") =>
			searchOlostep({
				...keyed("bun"),
				recency,
				fetch: captureJson([], () => Response.json({ result: { links } })),
			});
		expect((await search("week")).sources.map(source => source.title)).toEqual(["fresh", "undated"]);
		expect((await search()).sources).toHaveLength(3);
	});

	it("never sends search operators as keywords", async () => {
		expect(await bodyFor("site:github.com site:docs.rs after:2025-01-01")).toEqual({
			query: "github.com docs.rs after:2025-01-01",
			limit: 10,
			include_domains: ["github.com", "docs.rs"],
		});
	});

	it("rejects a date-only query without calling the API", async () => {
		const captured: SearchRequest[] = [];
		await expect(
			searchOlostep({ ...keyed("after:2025-01-01"), fetch: captureJson(captured, () => Response.json(RESULTS)) }),
		).rejects.toThrow("Olostep needs search terms");
		expect(captured).toHaveLength(0);
	});

	it("reports a rejected key and other API errors with their status", async () => {
		const search = (status: number, body: unknown) =>
			searchOlostep({ ...keyed("bun"), fetch: captureJson([], () => Response.json(body, { status })) });
		await expect(search(401, { code: "invalid_api_key" })).rejects.toMatchObject({
			provider: "olostep",
			status: 401,
			message: "olostep: 401 unauthorized",
		});
		await expect(search(500, { detail: "boom" })).rejects.toMatchObject({ provider: "olostep", status: 500 });
	});

	it("rejects an unexpected response shape", async () => {
		for (const payload of [{ detail: "nope" }, { result: null }, null]) {
			await expect(
				searchOlostep({ ...keyed("bun"), fetch: captureJson([], () => Response.json(payload)) }),
			).rejects.toThrow("unexpected response shape");
		}
	});

	it("is auto-admitted only with a key", async () => {
		const provider = await getSearchProvider("olostep");
		expect(await provider.isAvailable(keylessStorage)).toBe(false);
		expect(await provider.isAvailable(keyedStorage)).toBe(true);
	});
});
