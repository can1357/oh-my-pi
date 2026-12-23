import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { resolveFirecrawlUrl } from "@oh-my-pi/pi-coding-agent/web/firecrawl";
import {
	FirecrawlDeveloperProvider,
	FirecrawlProvider,
	searchFirecrawl,
	searchFirecrawlDeveloper,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/firecrawl";
import { applyQueryConstraints, parseSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/query";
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

describe("Firecrawl Developer Index provider", () => {
	const devParams = (query: string, authStorage: AuthStorage = providerAuthStorage) =>
		webSearchParams("firecrawl-dev", authStorage, query, SESSION_ID);
	const DEV_URL = "https://api.firecrawl.dev/v2/search/developer";

	it("searches keyless, scopes a GitHub repository site: to the repository types, and joins passages", async () => {
		const { fetch, requests } = recordingFetch(() => ({
			success: true,
			partial: false,
			results: [
				{
					id: "issue:oven-sh/bun#1234",
					url: "https://github.com/oven-sh/bun/issues/1234",
					title: " toMatchSnapshot marks snapshots obsolete ",
					passages: [{ text: "Running with --update-snapshots " }, { text: "" }, { text: "Fixed in 1.3.2" }],
				},
				{ id: "doc:https://bun.com/docs/test", url: "https://bun.com/docs/test", passages: [] },
				{ id: "missing-url", title: "Dropped" },
			],
		}));
		const response = await withEnv(NO_FIRECRAWL_ENV, () =>
			searchFirecrawlDeveloper({
				...devParams("obsolete snapshots site:github.com/oven-sh/bun", keylessAuthStorage),
				fetch,
			}),
		);

		const [request] = requests;
		expect(`${request.url.origin}${request.url.pathname}`).toBe(DEV_URL);
		expect(request.init?.method).toBeUndefined();
		expect(request.headers.get("Authorization")).toBeNull();
		expect(Object.fromEntries(request.url.searchParams)).toEqual({
			query: "obsolete snapshots",
			k: "10",
			passages: "2",
			repos: "oven-sh/bun",
			types: "issue,pull_request,readme",
		});
		expect(response).toEqual({
			provider: "firecrawl-dev",
			sources: [
				{
					title: "toMatchSnapshot marks snapshots obsolete",
					url: "https://github.com/oven-sh/bun/issues/1234",
					snippet: "Running with --update-snapshots\n\nFixed in 1.3.2",
				},
				{ title: "https://bun.com/docs/test", url: "https://bun.com/docs/test" },
			],
			authMode: "keyless",
		});
	});

	it("keeps quoted phrases, strips other operators, leaves non-GitHub sites unscoped, and sends the key", async () => {
		const { fetch, requests } = recordingFetch(() => ({ success: true, results: [] }));
		const response = await searchFirecrawlDeveloper({
			...devParams('"cannot find module" esm -webpack site:stackoverflow.com after:2024-01-01'),
			numSearchResults: 250,
			fetch,
		});
		expect(requests[0].headers.get("Authorization")).toBe(`Bearer ${TEST_KEY}`);
		expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({
			query: '"cannot find module" esm',
			k: "100",
			passages: "2",
		});
		expect(response).toEqual({ provider: "firecrawl-dev", sources: [], authMode: "api_key" });
	});

	it.each<{ name: string; query: string; scope: Record<string, string>; reply: object; kept: string[] }>([
		{
			name: "keeps the canonical URLs of a renamed repository and drops other repositories",
			query: "effect cleanup site:github.com/facebook/react",
			scope: { repos: "facebook/react", types: "issue,pull_request,readme" },
			reply: {
				repos: [{ repo: "facebook/react", canonicalRepo: "React/react", indexed: true }],
				results: [
					{ id: "issue:react/react#24553", url: "https://github.com/react/react/issues/24553" },
					{ id: "pull_request:react/react#14069", url: "https://github.com/react/react/issues/14069" },
					{ id: "readme:react/react", url: "https://github.com/react/react" },
					{ id: "issue:react/react-native#1", url: "https://github.com/react/react-native/issues/1" },
					{ id: "issue:preactjs/preact#2", url: "https://github.com/preactjs/preact/issues/2" },
				],
			},
			kept: [
				"https://github.com/react/react/issues/24553",
				"https://github.com/react/react/pull/14069",
				"https://github.com/react/react",
			],
		},
		{
			name: "applies an exclusion under the old slug to a renamed repository",
			query: "effect cleanup site:github.com/facebook/react -site:github.com/facebook/react/issues",
			scope: { repos: "facebook/react", types: "issue,pull_request,readme" },
			reply: {
				repos: [{ repo: "facebook/react", canonicalRepo: "react/react" }],
				results: [
					{ id: "issue:react/react#24553", url: "https://github.com/react/react/issues/24553" },
					{ id: "pull_request:react/react#14069", url: "https://github.com/react/react/issues/14069" },
				],
			},
			kept: ["https://github.com/react/react/pull/14069"],
		},
		{
			name: "leaves canonical URLs alone when the query names both the old and the new slug",
			query: "effect cleanup site:github.com/facebook/react OR site:github.com/react/react",
			scope: { repos: "facebook/react,react/react", types: "issue,pull_request,readme" },
			reply: {
				repos: [{ repo: "facebook/react", canonicalRepo: "react/react" }, { repo: "react/react" }],
				results: [{ id: "issue:react/react#24553", url: "https://github.com/react/react/issues/24553" }],
			},
			kept: ["https://github.com/react/react/issues/24553"],
		},
		{
			name: "returns pull requests, which the index lists under /issues/, for a /pull scope",
			query: "fix snapshot update site:github.com/oven-sh/bun/pull",
			scope: { repos: "oven-sh/bun", types: "pull_request" },
			reply: {
				repos: [{ repo: "oven-sh/bun", indexed: true }],
				results: [{ id: "pull_request:oven-sh/bun#19564", url: "https://github.com/oven-sh/bun/issues/19564" }],
			},
			kept: ["https://github.com/oven-sh/bun/pull/19564"],
		},
		{
			name: "asks only for issues under an /issues scope",
			query: "fix snapshot update site:github.com/oven-sh/bun/issues",
			scope: { repos: "oven-sh/bun", types: "issue" },
			reply: { results: [{ id: "issue:oven-sh/bun#1234", url: "https://github.com/oven-sh/bun/issues/1234" }] },
			kept: ["https://github.com/oven-sh/bun/issues/1234"],
		},
		{
			name: "searches unscoped when a GitHub site: value is not a plain owner/repo slug",
			query: "update test snapshots (site:github.com/oven-sh/bun?tab=readme-ov-file OR site:bun.com)",
			scope: {},
			reply: {
				results: [
					{ id: "doc:https://bun.com/docs/test/snapshots", url: "https://bun.com/docs/test/snapshots" },
					{ id: "doc:https://jestjs.io/docs/snapshot-testing", url: "https://jestjs.io/docs/snapshot-testing" },
				],
			},
			kept: ["https://bun.com/docs/test/snapshots"],
		},
		{
			name: "searches unscoped for a repository path no repository type can satisfy",
			query: "snapshot matcher site:github.com/oven-sh/bun/blob",
			scope: {},
			reply: { results: [{ id: "code:1", url: "https://github.com/oven-sh/bun/blob/main/src/test.zig" }] },
			kept: ["https://github.com/oven-sh/bun/blob/main/src/test.zig"],
		},
		{
			name: "keeps results for a www.github.com scope",
			query: "fix snapshot update site:www.github.com/oven-sh/bun",
			scope: { repos: "oven-sh/bun", types: "issue,pull_request,readme" },
			reply: { results: [{ id: "issue:oven-sh/bun#1234", url: "https://github.com/oven-sh/bun/issues/1234" }] },
			kept: ["https://github.com/oven-sh/bun/issues/1234"],
		},
	])("$name", async ({ query, scope, reply, kept }) => {
		const { fetch, requests } = recordingFetch(() => reply);
		const response = await searchFirecrawlDeveloper({ ...devParams(query), fetch });
		const { query: _query, k: _k, passages: _passages, ...sent } = Object.fromEntries(requests[0].url.searchParams);
		expect(sent).toEqual(scope);
		// The central `site:` filter runs on whatever the provider returns.
		const { sources } = applyQueryConstraints(response.sources, parseSearchQuery(query));
		expect(sources.map(source => source.url)).toEqual(kept);
	});

	it.each<{
		name: string;
		query: string;
		limit: number;
		scopes: Array<Record<string, string>>;
		index: Array<{ id: string; url: string }>;
		kept: string[];
	}>([
		{
			name: "searches documentation separately when another site is named next to a renamed repository",
			query: "effect cleanup (site:github.com/facebook/react/issues OR site:react.dev)",
			limit: 10,
			scopes: [{ repos: "facebook/react", types: "issue" }, { types: "doc" }],
			index: [
				{ id: "issue:react/react#24553", url: "https://github.com/react/react/issues/24553" },
				{ id: "doc:https://react.dev/reference", url: "https://react.dev/reference" },
				{ id: "doc:https://vuejs.org/guide", url: "https://vuejs.org/guide" },
			],
			kept: ["https://github.com/react/react/issues/24553", "https://react.dev/reference"],
		},
		{
			name: "gives result slots only to documentation from the named site",
			query: "update test snapshots (site:github.com/oven-sh/bun OR site:bun.com)",
			limit: 3,
			scopes: [{ repos: "oven-sh/bun", types: "issue,pull_request,readme" }, { types: "doc" }],
			index: [
				{ id: "issue:oven-sh/bun#1", url: "https://github.com/oven-sh/bun/issues/1" },
				{ id: "issue:oven-sh/bun#2", url: "https://github.com/oven-sh/bun/issues/2" },
				{ id: "issue:oven-sh/bun#3", url: "https://github.com/oven-sh/bun/issues/3" },
				{ id: "doc:https://jestjs.io/docs/snapshot-testing", url: "https://jestjs.io/docs/snapshot-testing" },
				{ id: "doc:https://vitest.dev/guide/snapshot", url: "https://vitest.dev/guide/snapshot" },
				{ id: "doc:https://bun.com/docs/test/snapshots", url: "https://bun.com/docs/test/snapshots" },
			],
			kept: [
				"https://github.com/oven-sh/bun/issues/1",
				"https://github.com/oven-sh/bun/issues/2",
				"https://bun.com/docs/test/snapshots",
			],
		},
	])("$name", async ({ query, limit, scopes, index, kept }) => {
		// Like the live index, a request with `repos` never returns documentation, whatever `types` says.
		const { fetch, requests } = recordingFetch(({ searchParams }) => {
			const repos = searchParams.get("repos");
			const types = searchParams.get("types")?.split(",") ?? [];
			return {
				...(repos === "facebook/react" ? { repos: [{ repo: repos, canonicalRepo: "react/react" }] } : {}),
				results: index
					.filter(({ id }) => types.includes(id.slice(0, id.indexOf(":"))) && !(repos && id.startsWith("doc:")))
					.slice(0, Number(searchParams.get("k"))),
			};
		});
		const response = await searchFirecrawlDeveloper({ ...devParams(query), numSearchResults: limit, fetch });
		const { sources } = applyQueryConstraints(response.sources, parseSearchQuery(query));
		expect(sources.map(source => source.url)).toEqual(kept);
		expect(
			requests.map(({ url }) => {
				const { query: _query, k: _k, passages: _passages, ...sent } = Object.fromEntries(url.searchParams);
				return sent;
			}),
		).toEqual(scopes);
	});

	it("caps the joined passage snippet at 2,000 characters", async () => {
		const { fetch } = recordingFetch(() => ({
			results: [
				{
					url: "https://example.com/doc",
					title: "Doc",
					passages: [{ text: "a".repeat(1500) }, { text: "b".repeat(1500) }],
				},
			],
		}));
		const response = await searchFirecrawlDeveloper({ ...devParams("long passages"), fetch });
		expect(response.sources[0].snippet).toBe(`${"a".repeat(1500)}\n\n${"b".repeat(498)}`);
	});

	it("ignores a self-hosted endpoint: the Developer Index is hosted-only", async () => {
		const { fetch, requests } = recordingFetch(() => ({ results: [] }));
		await withEnv({ FIRECRAWL_BASE_URL: "http://localhost:3002/v1/" }, () =>
			searchFirecrawlDeveloper({ ...devParams("self hosted", keylessAuthStorage), fetch }),
		);
		expect(`${requests[0].url.origin}${requests[0].url.pathname}`).toBe(DEV_URL);
	});

	it.each([
		"http://localhost:3002",
		"http://api.firecrawl.dev",
		"https://api.firecrawl.dev:8443",
		"https://api.firecrawl.dev.example.com",
		"https://eu.api.firecrawl.dev",
		"https://api.firecrawl.dev@example.com",
		"api.firecrawl.dev",
	])("never sends the credential of another server to the hosted index: %s", async baseUrl => {
		const { fetch, requests } = recordingFetch(() => ({ results: [] }));
		await withEnv({ FIRECRAWL_BASE_URL: baseUrl }, async () => {
			const response = await searchFirecrawlDeveloper({ ...devParams("other server"), fetch });
			expect(response.authMode).toBe("keyless");
			expect(new FirecrawlDeveloperProvider().isKeyless(providerAuthStorage)).toBe(true);
		});
		expect(requests.map(request => request.headers.get("Authorization"))).toEqual([null]);
	});

	it.each([
		{ FIRECRAWL_BASE_URL: undefined, FIRECRAWL_API_URL: "https://api.firecrawl.dev" },
		{ FIRECRAWL_BASE_URL: "https://API.firecrawl.dev/v1/", FIRECRAWL_API_URL: undefined },
		{ FIRECRAWL_BASE_URL: "https://api.firecrawl.dev:443", FIRECRAWL_API_URL: undefined },
	])("uses the configured credential when the base URL names the hosted API: %p", async env => {
		const { fetch, requests } = recordingFetch(() => ({ results: [] }));
		await withEnv(env, async () => {
			const response = await searchFirecrawlDeveloper({ ...devParams("explicit hosted base"), fetch });
			expect(response.authMode).toBe("api_key");
			expect(new FirecrawlDeveloperProvider().isKeyless(providerAuthStorage)).toBe(false);
		});
		expect(requests[0].headers.get("Authorization")).toBe(`Bearer ${TEST_KEY}`);
		expect(`${requests[0].url.origin}${requests[0].url.pathname}`).toBe(DEV_URL);
	});

	it("runs keyless instead of erroring when an unresolvable credential belongs to a self-hosted server", async () => {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		vi.spyOn(authStorage.keys, "source").mockReturnValue({ kind: "config", concrete: true });
		const { fetch, requests } = recordingFetch(() => ({ results: [] }));
		const response = await withEnv({ FIRECRAWL_BASE_URL: "http://localhost:3002" }, () =>
			searchFirecrawlDeveloper({ ...devParams("unresolvable self hosted", authStorage), fetch }),
		);
		expect(requests[0].headers.get("Authorization")).toBeNull();
		expect(response.authMode).toBe("keyless");
	});

	it.each([
		{
			name: "maps a rate limit to a SearchProviderError",
			reply: () => new Response("Too many requests", { status: 429 }),
			error: { provider: "firecrawl-dev", status: 429 },
		},
		{
			name: "surfaces a 400 body",
			reply: () =>
				new Response('{"success":false,"error":"repos cannot match any requested type"}', { status: 400 }),
			error: {
				provider: "firecrawl-dev",
				status: 400,
				message:
					'Firecrawl Developer Index error (400): {"success":false,"error":"repos cannot match any requested type"}',
			},
		},
		{
			name: "fails on success: false",
			reply: () => ({ success: false, error: "index unavailable" }),
			error: { provider: "firecrawl-dev", message: "index unavailable" },
		},
	])("$name", async ({ reply, error }) => {
		const { fetch } = recordingFetch(reply);
		const thrown = await searchFirecrawlDeveloper({ ...devParams("failing"), fetch }).catch(
			(cause: unknown) => cause,
		);
		expect(thrown).toBeInstanceOf(SearchProviderError);
		expect(thrown).toMatchObject(error);
	});

	it("retries with a rotated credential after the seeded key is rejected", async () => {
		const keys = ["initial-firecrawl-key", "rotated-firecrawl-key"];
		const { authStorage } = rotatingAuthStorage(keys);
		storages.push(authStorage);
		const { fetch, requests } = recordingFetch(() =>
			requests.length === 1 ? new Response("credential rejected", { status: 401 }) : { results: [] },
		);
		const response = await searchFirecrawlDeveloper({ ...devParams("credential rotation", authStorage), fetch });
		expect(requests.map(request => request.headers.get("Authorization"))).toEqual(keys.map(key => `Bearer ${key}`));
		expect(response.authMode).toBe("api_key");
	});

	it("errors instead of falling back to keyless mode when a configured credential does not resolve", async () => {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		vi.spyOn(authStorage.keys, "source").mockReturnValue({ kind: "config", concrete: true });
		const { fetch, requests } = recordingFetch();
		await expect(searchFirecrawlDeveloper({ ...devParams("private query", authStorage), fetch })).rejects.toThrow(
			"Firecrawl credentials could not be resolved",
		);
		expect(requests).toHaveLength(0);
	});

	it("is keyless when no hosted-usable credential exists, so a self-hosted endpoint alone never disqualifies it", async () => {
		await withEnv(NO_FIRECRAWL_ENV, () => {
			const provider = new FirecrawlDeveloperProvider();
			expect(provider.isAvailable(keylessAuthStorage)).toBe(true);
			expect(provider.isKeyless(keylessAuthStorage)).toBe(true);
			expect(provider.isKeyless(providerAuthStorage)).toBe(false);
			process.env.FIRECRAWL_BASE_URL = "http://localhost:3002";
			expect(provider.isKeyless(keylessAuthStorage)).toBe(true);
			expect(provider.isKeyless(providerAuthStorage)).toBe(true);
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
