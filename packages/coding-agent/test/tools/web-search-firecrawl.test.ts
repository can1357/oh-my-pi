import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { resolveFirecrawlUrl } from "@oh-my-pi/pi-coding-agent/web/firecrawl";
import { FirecrawlProvider, searchFirecrawl } from "@oh-my-pi/pi-coding-agent/web/search/providers/firecrawl";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { recordingFetch, webSearchParams, withEnv } from "../helpers/Ucodingagen4";

const TEST_KEY = "test-firecrawl-key";
const SESSION_ID = "session-firecrawl-test";
const NO_FIRECRAWL_ENV = { FIRECRAWL_API_KEY: undefined, FIRECRAWL_BASE_URL: undefined, FIRECRAWL_API_URL: undefined };

const providerAuthStorage = createInMemoryAuthStorage();
providerAuthStorage.keys.setRuntime("firecrawl", TEST_KEY);
const keylessAuthStorage = createInMemoryAuthStorage();
vi.spyOn(keylessAuthStorage.keys, "resolver").mockImplementation(() => async () => undefined);
vi.spyOn(keylessAuthStorage.keys, "source").mockReturnValue(undefined);

afterAll(() => {
	providerAuthStorage.close();
	keylessAuthStorage.close();
});

const params = (query: string, authStorage: AuthStorage = providerAuthStorage) =>
	webSearchParams("firecrawl", authStorage, query, SESSION_ID);

/** A fresh auth storage whose resolver answers `keys` in turn. */
function rotatingAuthStorage(keys: readonly string[]) {
	const authStorage = createInMemoryAuthStorage();
	let resolutions = 0;
	vi.spyOn(authStorage.keys, "resolver").mockImplementation((provider, options) => {
		expect(provider).toBe("firecrawl");
		expect(options?.sessionId).toBe(SESSION_ID);
		return async () => keys[resolutions++];
	});
	return { authStorage, resolutions: () => resolutions };
}

const storages: AuthStorage[] = [];
afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
});

describe("Firecrawl web search provider", () => {
	it("sends the Firecrawl POST request and maps web results", async () => {
		const { fetch, requests } = recordingFetch(() => ({
			id: "firecrawl-request-123",
			data: {
				web: [
					{ title: "One", url: "https://example.com/one", description: "Description", markdown: "Ignored" },
					{ title: "Two", url: "https://example.com/two", description: null, markdown: "Markdown fallback" },
				],
			},
		}));
		const response = await searchFirecrawl({
			...params("firecrawl query"),
			numSearchResults: 2,
			recency: "month",
			fetch,
		});

		const [request] = requests;
		expect(request.url.href).toBe("https://api.firecrawl.dev/v2/search");
		expect(request.init?.method).toBe("POST");
		expect(request.headers.get("Authorization")).toBe(`Bearer ${TEST_KEY}`);
		expect(request.headers.get("Content-Type")).toBe("application/json");
		expect(request.body).toEqual({ query: "firecrawl query", limit: 2, sources: [{ type: "web" }], tbs: "qdr:m" });
		expect(response).toEqual({
			provider: "firecrawl",
			sources: [
				{ title: "One", url: "https://example.com/one", snippet: "Description" },
				{ title: "Two", url: "https://example.com/two", snippet: "Markdown fallback" },
			],
			requestId: "firecrawl-request-123",
			authMode: "api_key",
		});
	});

	it.each([
		{
			name: "maps before:/after: to a cdr tbs, over the recency window, and strips dates from the query",
			query: "bun runtime site:github.com/oven-sh intitle:install after:2024-01-01 before:2024-06-30",
			recency: "month" as const,
			sent: "bun runtime site:github.com/oven-sh intitle:install",
			tbs: "cdr:1,cd_min:01/01/2024,cd_max:06/30/2024",
		},
		{
			name: "re-emits non-date operators while keeping the recency tbs",
			query: '"exact phrase" -site:reddit.com filetype:pdf',
			recency: "week" as const,
			sent: '"exact phrase" -site:reddit.com filetype:pdf',
			tbs: "qdr:w",
		},
	])("$name", async ({ query, recency, sent, tbs }) => {
		const { fetch, requests } = recordingFetch(() => ({ data: { web: [] } }));
		await searchFirecrawl({ ...params(query), recency, fetch });
		expect(requests[0].body).toEqual({ query: sent, limit: 10, sources: [{ type: "web" }], tbs });
	});

	it("uses the initially resolved credential for the first authenticated request", async () => {
		const keys = ["initial-firecrawl-key"];
		const { authStorage, resolutions } = rotatingAuthStorage(keys);
		storages.push(authStorage);
		const { fetch, requests } = recordingFetch(() => ({ data: { web: [] } }));
		const response = await searchFirecrawl({ ...params("credential reuse", authStorage), fetch });
		expect(requests.map(request => request.headers.get("Authorization"))).toEqual([`Bearer ${keys[0]}`]);
		expect(response.authMode).toBe("api_key");
		expect(resolutions()).toBe(1);
	});

	it("retries with a rotated credential after the seeded key is rejected", async () => {
		const keys = ["initial-firecrawl-key", "rotated-firecrawl-key"];
		const { authStorage, resolutions } = rotatingAuthStorage(keys);
		storages.push(authStorage);
		const { fetch, requests } = recordingFetch(() =>
			requests.length === 1
				? new Response("credential rejected", { status: 401 })
				: { id: "rotated-firecrawl-request", data: { web: [] } },
		);
		const response = await searchFirecrawl({ ...params("credential rotation", authStorage), fetch });
		expect(requests.map(request => request.headers.get("Authorization"))).toEqual(keys.map(key => `Bearer ${key}`));
		expect(resolutions()).toBe(2);
		expect(response).toMatchObject({ requestId: "rotated-firecrawl-request", authMode: "api_key" });
	});

	it.each([
		[401, "firecrawl: 401 unauthorized"],
		[402, "firecrawl: 402 credits exhausted"],
	] as const)("maps HTTP %d to a SearchProviderError", async (status, message) => {
		const { fetch } = recordingFetch(() => new Response("upstream rejected", { status }));
		const error = await searchFirecrawl({ ...params("bad auth"), fetch }).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({ provider: "firecrawl", status, message });
	});

	it("joins the auto chain in hosted keyless mode, keyless only without a credential or self-hosted endpoint", async () => {
		await withEnv(NO_FIRECRAWL_ENV, () => {
			const provider = new FirecrawlProvider();
			expect(provider.isAvailable(keylessAuthStorage)).toBe(true);
			expect(provider.isKeyless(keylessAuthStorage)).toBe(true);
			expect(provider.isKeyless(providerAuthStorage)).toBe(false);
			process.env.FIRECRAWL_BASE_URL = "http://localhost:3002";
			expect(provider.isKeyless(keylessAuthStorage)).toBe(false);
		});
	});

	it("errors instead of falling back to hosted keyless mode when a configured credential does not resolve", async () => {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		// A `models.yml` apiKey whose `!command` failed: configured, but resolves to nothing.
		vi.spyOn(authStorage.keys, "source").mockReturnValue({ kind: "config", concrete: true });
		const { fetch, requests } = recordingFetch();
		await expect(searchFirecrawl({ ...params("private query", authStorage), fetch })).rejects.toThrow(
			"Firecrawl credentials could not be resolved",
		);
		expect(requests).toHaveLength(0);
	});

	it("uses a self-hosted endpoint and accepts Firecrawl v1 array responses", async () => {
		const { fetch, requests } = recordingFetch(() => ({
			success: true,
			data: [{ title: "Legacy result", url: "https://example.com/legacy", snippet: "Legacy snippet" }],
		}));
		const response = await withEnv({ FIRECRAWL_BASE_URL: "http://localhost:3002/v1/" }, () =>
			searchFirecrawl({ ...params("legacy query", keylessAuthStorage), fetch }),
		);
		expect(requests[0].url.href).toBe("http://localhost:3002/v1/search");
		expect(response.sources).toEqual([
			{ title: "Legacy result", url: "https://example.com/legacy", snippet: "Legacy snippet" },
		]);
	});

	it("uses keyless mode when no API key is configured (no Authorization header)", async () => {
		const { fetch, requests } = recordingFetch(() => ({
			id: "keyless-request-456",
			data: { web: [{ title: "Keyless", url: "https://example.com/keyless", description: "From keyless" }] },
		}));
		const response = await searchFirecrawl({ ...params("keyless query", keylessAuthStorage), fetch });
		expect(requests[0].url.href).toBe("https://api.firecrawl.dev/v2/search");
		expect(requests[0].init?.method).toBe("POST");
		expect(requests[0].headers.get("Authorization")).toBeNull();
		expect(response).toEqual({
			provider: "firecrawl",
			sources: [{ title: "Keyless", url: "https://example.com/keyless", snippet: "From keyless" }],
			requestId: "keyless-request-456",
			authMode: "keyless",
		});
	});
});

describe("resolveFirecrawlUrl", () => {
	it.each([
		[undefined, "https://api.firecrawl.dev/v2"],
		["http://localhost:3002", "http://localhost:3002/v2"],
		["http://localhost:3002/", "http://localhost:3002/v2"],
		["http://localhost:3002/v1/", "http://localhost:3002/v1"],
		["http://localhost:3002/firecrawl/", "http://localhost:3002/firecrawl/v2"],
	])("resolves base URL %p under %s", async (baseUrl, expected) => {
		await withEnv({ FIRECRAWL_BASE_URL: baseUrl, FIRECRAWL_API_URL: undefined }, () => {
			expect(resolveFirecrawlUrl("/search")).toBe(`${expected}/search`);
			expect(resolveFirecrawlUrl("/scrape")).toBe(`${expected}/scrape`);
		});
	});

	it.each([
		["ftp://localhost:3002", "expected an HTTP or HTTPS URL"],
		["http://user:pass@localhost:3002", "URL credentials are not allowed"],
	])("rejects base URL %s", async (baseUrl, message) => {
		await withEnv({ FIRECRAWL_BASE_URL: baseUrl, FIRECRAWL_API_URL: undefined }, () => {
			expect(() => resolveFirecrawlUrl("/scrape")).toThrow(message);
		});
	});
});
