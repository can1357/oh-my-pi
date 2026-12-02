import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { AuthStorage, type FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import type { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { searchWithParallel } from "@oh-my-pi/pi-coding-agent/web/parallel";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { ParallelProvider, searchParallel } from "@oh-my-pi/pi-coding-agent/web/search/providers/parallel";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const anonymous = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(anonymous);
const model = modelRegistry.find("web", "parallel");
if (!model) throw new Error("Expected bundled web/parallel model");
afterAll(() => anonymous.close());

const endpoint = "https://api.parallel.ai/v1/search";
const article = {
	title: "Parallel result",
	url: "https://example.com/article",
	publish_date: "2025-01-01",
	excerpts: ["First excerpt", "Second excerpt"],
};
const payload = { search_id: "search-1", results: [article] };
const source = {
	title: article.title,
	url: article.url,
	snippet: "First excerpt\n\nSecond excerpt",
	publishedDate: "2025-01-01",
};
const defaults = { mode: "fast", max_chars_total: 100_000 };
const oauth = {
	listAuthCredentials: async () => [
		{ id: 1, credential: { type: "oauth", access: "token", expires: Date.now() + 60_000, accountId: "account" } },
	],
} as unknown as AgentStorage;

function rpc(result: object, sse = false) {
	return (request: { id?: string }) => {
		const body = { jsonrpc: "2.0", id: request.id, ...result };
		return sse
			? new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				})
			: Response.json(body);
	};
}

function fixture(reply = (_request: { id?: string }) => Response.json(payload)) {
	const fetch = vi.fn<FetchImpl>(async (_url, init) => reply(JSON.parse(String(init?.body))));
	return {
		fetch,
		request() {
			const [url, init] = fetch.mock.calls[0]!;
			return { url: String(url), headers: init?.headers, body: JSON.parse(String(init?.body)) };
		},
	};
}

function restKey(key = "parallel-key"): AuthStorage {
	return {
		keys: {
			get: async () => key,
			source: () => ({ kind: "api_key", concrete: true }),
			resolver: () => async () => key,
		},
		limits: { rotate: async () => ({ switched: false }) },
	} as unknown as AuthStorage;
}

let savedKey: string | undefined;
beforeEach(() => {
	savedKey = process.env.PARALLEL_API_KEY;
	delete process.env.PARALLEL_API_KEY;
	setSystemTime(new Date("2026-08-10T12:00:00Z"));
});
afterEach(() => {
	if (savedKey !== undefined) process.env.PARALLEL_API_KEY = savedKey;
	setSystemTime();
});

describe("Parallel REST", () => {
	it("serializes an OAuth search and maps excerpts, warnings, and usage", async () => {
		const usage = [{ name: "sku_search", count: 1 }];
		const f = fixture(() => Response.json({ ...payload, warnings: null, usage }));
		const result = await searchWithParallel("query", ["query"], { fetch: f.fetch }, oauth);
		expect(f.request().body).toEqual({ objective: "query", search_queries: ["query"], ...defaults });
		expect(result).toEqual({
			requestId: "search-1",
			sources: [{ ...source, excerpts: article.excerpts }],
			warnings: [],
			usage,
		});
	});

	it.each([
		["fast", "fast"],
		["research", "basic"],
	] as const)("sends option mode %s as v1 mode %s", async (mode, expected) => {
		const f = fixture();
		await searchWithParallel("query", ["query"], { mode, fetch: f.fetch }, oauth);
		expect(f.request()).toMatchObject({ url: endpoint, body: { mode: expected } });
	});

	it("searches the objective when no non-empty query is given", async () => {
		const f = fixture();
		await searchWithParallel("Find the Parallel changelog", ["", " "], { fetch: f.fetch }, oauth);
		expect(f.request().body.search_queries).toEqual(["Find the Parallel changelog"]);
	});

	it("uses a stored API key instead of anonymous MCP and maps public sources", async () => {
		const f = fixture();
		expect(await searchParallel({ query: "query", fetch: f.fetch }, restKey())).toMatchObject({
			provider: "parallel",
			requestId: "search-1",
			sources: [{ ...source, ageSeconds: expect.any(Number) }],
		});
		expect(f.request()).toEqual({
			url: endpoint,
			headers: { Accept: "application/json", "Content-Type": "application/json", "x-api-key": "parallel-key" },
			body: { objective: "query", search_queries: ["query"], ...defaults },
		});
	});

	const policies = [
		{
			query: '"web api" -legacy site:parallel.ai',
			objective: '"web api" -legacy',
			policy: { include_domains: ["parallel.ai"] },
		},
		{
			query: '"web api" -legacy -site:reddit.com/r/node after:2025-06-01',
			recency: "day",
			objective: '"web api" -legacy',
			policy: { exclude_domains: ["reddit.com"], after_date: "2025-06-01" },
		},
		{
			query: "recent api changes",
			recency: "week",
			objective: "recent api changes",
			policy: { after_date: "2026-08-03" },
		},
	] satisfies { query: string; recency?: SearchParams["recency"]; objective: string; policy: object }[];
	it.each(policies)(
		"maps filters from $query into the source policy",
		async ({ query, recency, objective, policy }) => {
			const f = fixture();
			await searchParallel({ query, recency, fetch: f.fetch }, restKey());
			expect(f.request().body).toEqual({
				...defaults,
				objective,
				search_queries: [objective],
				advanced_settings: { source_policy: policy },
			});
		},
	);

	it("keeps in-scope results ahead of the result limit when the domain policy cannot carry a path", async () => {
		const results = ["news/a", "news/b", "index/codex"].map(path => ({
			title: path,
			url: `https://openai.com/${path}`,
			excerpts: ["excerpt"],
		}));
		const f = fixture(() => Response.json({ search_id: "search-1", results }));
		const response = await searchParallel(
			{ query: "codex site:openai.com/index", num_results: 2, fetch: f.fetch },
			restKey(),
		);
		expect(response.sources.map(s => s.url)).toEqual(["https://openai.com/index/codex", "https://openai.com/news/a"]);
	});

	it.each([
		[503, "upstream unavailable", { status: 503, message: "Parallel API error (503): upstream unavailable" }],
		[200, "{not-json", { message: expect.stringContaining("Parallel search returned invalid JSON:") }],
	] as const)("classifies REST response %i as a provider error", async (status, body, error) => {
		const f = fixture(() => new Response(body, { status }));
		await expect(searchParallel({ query: "query", fetch: f.fetch }, restKey())).rejects.toMatchObject({
			provider: "parallel",
			...error,
		});
	});
});

describe("anonymous Parallel MCP", () => {
	it("can join the auto chain and posts only search inputs, not session metadata", async () => {
		const provider = new ParallelProvider();
		const f = fixture(rpc({ result: { structuredContent: payload } }));
		expect(provider.isAvailable(anonymous)).toBe(true);
		await provider.search({
			query: "session-aware search",
			systemPrompt: "",
			authStorage: anonymous,
			model,
			modelRegistry,
			explicit: true,
			sessionId: "stable-session-123",
			fetch: f.fetch,
		});
		expect(f.request()).toEqual({
			url: "https://search.parallel.ai/mcp",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"User-Agent": USER_AGENT,
			},
			body: {
				jsonrpc: "2.0",
				id: expect.any(String),
				method: "tools/call",
				params: {
					name: "web_search",
					arguments: { objective: "session-aware search", search_queries: ["session-aware search"] },
				},
			},
		});
	});

	it.each([
		[
			'"web api" -legacy site:parallel.ai -site:reddit.com after:2025-06-01 before:2026-01-01',
			'"web api" -legacy',
			"day",
			"",
		],
		["recent api changes site:parallel.ai", "recent api changes", "week", " after:2026-08-03"],
	] as const)("preserves or adds operators for %s", async (query, objective, recency, suffix) => {
		const results = [...payload.results, { title: "Extra", url: "https://example.com/extra" }];
		const f = fixture(rpc({ result: { structuredContent: { ...payload, results } } }));
		const result = await searchParallel({ query, recency, num_results: 1, fetch: f.fetch }, anonymous);
		expect(result).toEqual({
			provider: "parallel",
			requestId: "search-1",
			sources: [{ ...source, ageSeconds: expect.any(Number) }],
		});
		expect(f.request().body.params.arguments).toEqual({ objective, search_queries: [query + suffix] });
	});

	it.each([true, false])("parses SSE text (JSON payload present: %s)", async hasJson => {
		const content = [{ type: "text", text: "Search completed" }];
		if (hasJson) content.push({ type: "text", text: JSON.stringify(payload) });
		const f = fixture(rpc({ result: { content } }, true));
		const result = await searchParallel({ query: "query", fetch: f.fetch }, anonymous);
		expect(result).toEqual({
			provider: "parallel",
			requestId: hasJson ? "search-1" : "",
			sources: hasJson ? [{ ...source, ageSeconds: expect.any(Number) }] : [],
		});
	});

	it.each([
		[
			"JSON-RPC",
			rpc({ error: { code: -32602, message: "Search rejected" } }),
			{ message: expect.stringContaining("Search rejected") },
		],
		[
			"tool",
			rpc({ result: { isError: true, content: [{ type: "text", text: "Search unavailable" }] } }),
			{ message: "Search unavailable" },
		],
		[
			"rate limit",
			() => new Response("rate limited", { status: 429 }),
			{ status: 429, message: expect.stringContaining("configure a Parallel API key") },
		],
	] as const)("surfaces %s errors", async (_kind, reply, error) => {
		const f = fixture(reply);
		await expect(searchParallel({ query: "query", fetch: f.fetch }, anonymous)).rejects.toMatchObject({
			provider: "parallel",
			...error,
		});
	});

	it("does not leak a query to MCP if the configured credential helper fails", async () => {
		const auth = await AuthStorage.create(":memory:", { configValueResolver: resolveConfigValue });
		try {
			await auth.credentials.set("parallel", { type: "api_key", key: "!false" });
			const f = fixture();
			await expect(searchParallel({ query: "private search", fetch: f.fetch }, auth)).rejects.toMatchObject({
				provider: "parallel",
				message: expect.stringMatching(/credentials.*resolved/i),
			});
			expect(f.fetch).not.toHaveBeenCalled();
		} finally {
			auth.close();
		}
	});
});
