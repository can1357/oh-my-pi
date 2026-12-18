import { afterAll, afterEach, beforeEach, expect, it, vi } from "bun:test";
import { searchTavily, TavilyProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/tavily";
import type { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { captureJson, searchFixture, type SearchRequest } from "../helpers/ucodingagen7";

const authStorage = createInMemoryAuthStorage();
const params = searchFixture("tavily", authStorage);
let apiKey: string | undefined;
const savedEnvKey = process.env.TAVILY_API_KEY;
beforeEach(() => {
	apiKey = "test-tavily-key";
	delete process.env.TAVILY_API_KEY;
	vi.spyOn(authStorage.keys, "resolver").mockImplementation(
		provider => async () => (provider === "tavily" ? apiKey : undefined),
	);
});
afterEach(() => {
	vi.restoreAllMocks();
	if (savedEnvKey === undefined) delete process.env.TAVILY_API_KEY;
	else process.env.TAVILY_API_KEY = savedEnvKey;
});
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
	expect(requests[0].headers.get("Authorization")).toBe("Bearer test-tavily-key");
	expect(requests[0].headers.has("X-Tavily-Access-Mode")).toBe(false);
	expect(requests[0].body).not.toHaveProperty("topic");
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
	const requests: SearchRequest[] = [];
	await expect(
		searchTavily({ ...params("missing creds"), fetch: captureJson(requests, () => Response.json({})) }),
	).rejects.toThrow('Tavily credentials not found. Set TAVILY_API_KEY or configure an API key for provider "tavily".');
	expect(requests).toHaveLength(0);
});

it("runs an explicit selection without a credential in keyless mode", async () => {
	apiKey = undefined;
	const requests: SearchRequest[] = [];
	const response = await searchTavily({
		...params("keyless search"),
		explicit: true,
		fetch: captureJson(requests, () => Response.json({ request_id: "keyless-1", results: [first] })),
	});
	expect(requests).toHaveLength(1);
	expect(requests[0].url).toBe("https://api.tavily.com/search");
	expect(requests[0].headers.get("X-Tavily-Access-Mode")).toBe("keyless");
	expect(requests[0].headers.has("Authorization")).toBe(false);
	expect(requests[0].body).toMatchObject({ query: "keyless search", max_results: 5 });
	expect(response).toMatchObject({ provider: "tavily", requestId: "keyless-1", authMode: "keyless" });
});

it("uses the credential for an explicit selection when one resolves", async () => {
	const requests: SearchRequest[] = [];
	const response = await searchTavily({
		...params("keyed search"),
		explicit: true,
		fetch: captureJson(requests, () => Response.json({ results: [first] })),
	});
	expect(requests[0].headers.get("Authorization")).toBe("Bearer test-tavily-key");
	expect(requests[0].headers.has("X-Tavily-Access-Mode")).toBe(false);
	expect(response.authMode).toBe("api_key");
});

it("does not downgrade a configured credential that fails to resolve to keyless mode", async () => {
	apiKey = undefined;
	process.env.TAVILY_API_KEY = "configured-key";
	const requests: SearchRequest[] = [];
	await expect(
		searchTavily({
			...params("broken helper"),
			explicit: true,
			fetch: captureJson(requests, () => Response.json({})),
		}),
	).rejects.toThrow("Tavily credentials could not be resolved");
	expect(requests).toHaveLength(0);
});

it("is explicitly available without a credential but auto-admitted only with one", () => {
	const provider = new TavilyProvider();
	expect(provider.isAvailable(authStorage)).toBe(false);
	expect(provider.isExplicitlyAvailable(authStorage)).toBe(true);
	expect(provider.isKeyless(authStorage)).toBe(true);
	process.env.TAVILY_API_KEY = "configured-key";
	expect(provider.isAvailable(authStorage)).toBe(true);
	expect(provider.isKeyless(authStorage)).toBe(false);
});
