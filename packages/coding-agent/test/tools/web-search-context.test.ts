import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { searchContext } from "@oh-my-pi/pi-coding-agent/web/search/providers/context";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { captureJson, searchFixture, type SearchRequest } from "../helpers/ucodingagen7";

const TEST_KEY = "ctxt_live_test_key";

const keyedStorage = createInMemoryAuthStorage();
keyedStorage.keys.setRuntime("context", TEST_KEY);
const keylessStorage = createInMemoryAuthStorage();

beforeEach(() => {
	// Hide any ambient CONTEXT_DEV_API_KEY so the keyless storage really has no key.
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(() => {
	keyedStorage.close();
	keylessStorage.close();
});

const keyed = searchFixture("context", keyedStorage);
const keyless = searchFixture("context", keylessStorage);

const RESULTS = {
	results: [
		{
			url: "https://docs.context.dev/search/web",
			title: "Search the web - Context.dev",
			description: "Find web pages\n  and narrow them by domain.",
			published_at: "2026-10-30",
		},
		{ url: "https://bun.com/docs", title: "", description: "", published_at: null },
		{ url: "https://docs.context.dev/search/web", title: "dup", description: "duplicate" },
		{ url: "javascript:alert(1)", title: "bad", description: "dropped" },
	],
	next_cursor: null,
};

describe("Context.dev web search provider", () => {
	it("sends the key as a bearer token with the web index body", async () => {
		const captured: SearchRequest[] = [];
		const response = await searchContext({
			...keyed("bun runtime release notes"),
			fetch: captureJson(captured, () => Response.json(RESULTS)),
		});

		expect(captured).toHaveLength(1);
		expect(captured[0].url).toBe("https://api.context.dev/v1/search");
		expect(captured[0].headers.get("Authorization")).toBe(`Bearer ${TEST_KEY}`);
		expect(captured[0].body).toEqual({
			query: "bun runtime release notes",
			index: { id: "web" },
			limit: 10,
		});
		expect(response.provider).toBe("context");
		expect(response.authMode).toBe("api_key");
	});

	it("fails without a key and never calls the API", async () => {
		const captured: SearchRequest[] = [];
		await expect(
			searchContext({ ...keyless("bun"), fetch: captureJson(captured, () => Response.json(RESULTS)) }),
		).rejects.toThrow("Context.dev credentials not found");
		expect(captured).toHaveLength(0);
	});

	it("maps results, dedupes URLs, and drops non-http URLs", async () => {
		const response = await searchContext({ ...keyed("bun"), fetch: captureJson([], () => Response.json(RESULTS)) });

		expect(response.sources).toHaveLength(2);
		expect(response.sources[0]).toMatchObject({
			title: "Search the web - Context.dev",
			url: "https://docs.context.dev/search/web",
			snippet: "Find web pages and narrow them by domain.",
			publishedDate: "2026-10-30",
		});
		expect(response.sources[0].ageSeconds).toBeGreaterThan(0);
		expect(response.sources[1]).toEqual({
			title: "https://bun.com/docs",
			url: "https://bun.com/docs",
			snippet: undefined,
			publishedDate: undefined,
			ageSeconds: undefined,
		});
	});

	it("maps site:, -site:, date bounds, and recency onto index filters and clamps limit", async () => {
		const captured: SearchRequest[] = [];
		await searchContext({
			...keyed('"exact phrase" rust -unsafe site:github.com -site:reddit.com after:2025-01-01 before:2026-01-01'),
			numSearchResults: 250,
			fetch: captureJson(captured, () => Response.json(RESULTS)),
		});
		expect(captured[0].body).toEqual({
			query: '"exact phrase" rust -unsafe',
			index: {
				id: "web",
				includeDomains: ["github.com"],
				excludeDomains: ["reddit.com"],
				date: { from: "2025-01-01", to: "2025-12-31" },
			},
			limit: 100,
		});

		const recencyCaptured: SearchRequest[] = [];
		await searchContext({
			...keyed("bun"),
			recency: "week",
			fetch: captureJson(recencyCaptured, () => Response.json(RESULTS)),
		});
		expect((recencyCaptured[0].body as { index: { date?: { from?: string } } }).index.date?.from).toMatch(
			/^\d{4}-\d{2}-\d{2}$/,
		);

		await expect(
			searchContext({ ...keyed("after:2025-01-01"), fetch: captureJson(captured, () => Response.json(RESULTS)) }),
		).rejects.toThrow("Context.dev needs search terms");
	});

	it("rejects unexpected response shapes and loads via getSearchProvider", async () => {
		await expect(
			searchContext({ ...keyed("bun"), fetch: captureJson([], () => Response.json({ detail: "nope" })) }),
		).rejects.toThrow("unexpected response shape");
		await expect(searchContext({ ...keyed("bun"), fetch: captureJson([], () => Response.json(null)) })).rejects.toThrow(
			"unexpected response shape",
		);

		const provider = await getSearchProvider("context");
		expect(provider.id).toBe("context");
		expect(provider.label).toBe("Context.dev");
	});
});
