import { afterAll, afterEach, beforeEach, expect, it, vi } from "bun:test";
import { searchTavily } from "@oh-my-pi/pi-coding-agent/web/search/providers/tavily";
import type { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { captureJson, searchFixture, type SearchRequest } from "../helpers/ucodingagen7";

const authStorage = createInMemoryAuthStorage();
const params = searchFixture("tavily", authStorage);
let apiKey: string | undefined;
beforeEach(() => {
	apiKey = "test-tavily-key";
	vi.spyOn(authStorage.keys, "resolver").mockImplementation(
		provider => async () => (provider === "tavily" ? apiKey : undefined),
	);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => authStorage.close());

const publishedDate = "2026-03-01T00:00:00Z";
const first = { title: "One", url: "https://example.com/one", content: "First snippet", published_date: publishedDate };
const second = { url: "https://example.com/two", content: "Second snippet" };

it("sends recency without a topic and maps Tavily's answer, request ID, and results", async () => {
	const requests: SearchRequest[] = [];
	const response = await searchTavily({
		...params("latest ai news"),
		numSearchResults: 2,
		recency: "week",
		fetch: captureJson(requests, () =>
			Response.json({ answer: "Summary", request_id: "req-1", results: [first, second] }),
		),
	});
	expect(requests[0].body).toMatchObject({
		query: "latest ai news",
		max_results: 2,
		time_range: "week",
		include_answer: "advanced",
		include_raw_content: false,
	});
	expect(requests[0].body).not.toHaveProperty("topic");
	// A filtered search that returned results is not retried without its filter.
	expect(requests).toHaveLength(1);
	expect(response).toMatchObject({
		provider: "tavily",
		answer: "Summary",
		requestId: "req-1",
		authMode: "api_key",
		sources: [
			{ title: first.title, url: first.url, snippet: first.content, publishedDate, ageSeconds: expect.any(Number) },
			{ title: second.url, url: second.url, snippet: second.content },
		],
	});
});

it("asks for fast depth without a Tavily answer in fast mode and keeps a filtered hit to one request", async () => {
	const requests: SearchRequest[] = [];
	const response = await searchTavily(
		{
			...params("latest ai news"),
			numSearchResults: 2,
			recency: "week",
			fetch: captureJson(requests, () => Response.json({ request_id: "req-2", results: [first] })),
		},
		"fast",
	);
	expect(requests).toHaveLength(1);
	expect(requests[0].body).toMatchObject({ search_depth: "fast", time_range: "week", max_results: 2 });
	expect(requests[0].body).not.toHaveProperty("include_answer");
	expect(response.answer).toBeUndefined();
	expect(response.sources).toEqual([expect.objectContaining({ url: first.url })]);
});

it("retries an empty filtered response without time_range and returns the fallback results", async () => {
	const requests: SearchRequest[] = [];
	const response = await searchTavily({
		...params("release notes"),
		numSearchResults: 5,
		recency: "month",
		fetch: captureJson(requests, () =>
			Response.json(
				requests.length === 1
					? { answer: "", request_id: "initial", results: [] }
					: { answer: "Fallback", request_id: "retry", results: [first] },
			),
		),
	});
	expect(requests).toHaveLength(2);
	expect(requests[0].body).toMatchObject({ query: "release notes", max_results: 5, time_range: "month" });
	expect(requests[1].body).toMatchObject({ query: "release notes", max_results: 5 });
	expect(requests[1].body).not.toHaveProperty("time_range");
	expect(response).toMatchObject({
		answer: "Fallback",
		requestId: "retry",
		sources: [{ title: first.title, url: first.url, snippet: first.content }],
	});
});

it("reports structured authentication errors", async () => {
	await expect(
		searchTavily({
			...params("bad auth"),
			fetch: async () => Response.json({ detail: { error: "invalid api key" } }, { status: 401 }),
		}),
	).rejects.toMatchObject({
		provider: "tavily",
		status: 401,
		message: "tavily: 401 unauthorized",
	} satisfies Partial<SearchProviderError>);
});

it("reports missing Tavily credentials before sending a request", async () => {
	apiKey = undefined;
	await expect(searchTavily(params("missing creds"))).rejects.toThrow(
		'Tavily credentials not found. Set TAVILY_API_KEY or configure an API key for provider "tavily".',
	);
});
