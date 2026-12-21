import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	buildExaRequestBody,
	ExaProvider,
	resetExaSearchThrottleForTest,
	searchExa,
	synthesizeAnswer,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/exa";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

async function withAuth<T>(run: (auth: AuthStorage) => Promise<T>): Promise<T> {
	const auth = createInMemoryAuthStorage();
	try {
		return await run(auth);
	} finally {
		auth.close();
	}
}

function fixture(reply = (_request: { id?: string }) => Response.json({ requestId: "req-123", results: [] })) {
	const fetch = vi.fn<FetchImpl>(async (_url, init) => reply(JSON.parse(String(init?.body))));
	return {
		fetch,
		request() {
			const [url, init] = fetch.mock.calls[0]!;
			return {
				url: new URL(String(url)),
				headers: new Headers(init?.headers),
				body: JSON.parse(String(init?.body)),
			};
		},
	};
}

const url = "https://example.com";
const hit = { title: "Result", url, text: "raw text", summary: "summary" };
const payload = { requestId: "req-123", results: [hit] };

function mcpReply(result: unknown, sse = false) {
	return ({ id }: { id?: string }) => {
		const response = { jsonrpc: "2.0", id, result };
		return sse
			? new Response(
					`data:{"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\ndata:${JSON.stringify(response)}\n\n`,
					{ headers: { "Content-Type": "text/event-stream" } },
				)
			: Response.json(response);
	};
}

describe("Exa request and summary helpers", () => {
	it("omits empty filters and defaults to lite search with highlights", () => {
		expect(buildExaRequestBody({ query: "q", include_domains: [], exclude_domains: [] })).toEqual({
			query: "q",
			numResults: 10,
			type: "lite",
			contents: { highlights: { maxCharacters: 500 } },
		});
	});

	it("asks for auto search with summaries in full mode and translates populated filters", () => {
		expect(
			buildExaRequestBody({
				query: "q",
				mode: "full",
				include_domains: ["example.com"],
				exclude_domains: ["bad.com"],
				start_published_date: "2024-01-01",
				end_published_date: "2024-12-31",
			}),
		).toMatchObject({
			type: "auto",
			contents: { summary: { query: "q" } },
			includeDomains: ["example.com"],
			excludeDomains: ["bad.com"],
			startPublishedDate: "2024-01-01",
			endPublishedDate: "2024-12-31",
		});
	});

	it("formats nonblank summaries with title, URL, and untitled fallback", () => {
		expect(
			synthesizeAnswer([
				{ title: "A", summary: "  first  " },
				{ title: "Blank", summary: "   " },
				{ title: "Null", summary: null },
				{ url, summary: "second" },
				{ summary: "third" },
			]),
		).toBe(`**A**: first\n\n**${url}**: second\n\n**Untitled**: third`);
		expect(synthesizeAnswer([{ summary: "   " }, {}])).toBeUndefined();
	});
});

let savedKey: string | undefined;
beforeEach(() => {
	savedKey = process.env.EXA_API_KEY;
	process.env.EXA_API_KEY = "test-key";
});
afterEach(() => {
	vi.restoreAllMocks();
	resetExaSearchThrottleForTest();
	resetSettingsForTest();
	if (savedKey === undefined) delete process.env.EXA_API_KEY;
	else process.env.EXA_API_KEY = savedKey;
});

async function delay(ms: number): Promise<void> {
	resetSettingsForTest();
	resetExaSearchThrottleForTest();
	await Settings.init({ inMemory: true, overrides: { "exa.searchDelayMs": ms } });
}

describe("Exa REST", () => {
	beforeEach(() => delay(0));

	it("posts explicit options and maps results, excluding URL-less entries even from the answer", async () => {
		const f = fixture(() => Response.json({ ...payload, results: [{ summary: "orphan" }, hit] }));
		const result = await searchExa({ query: "q", num_results: 5, mode: "full", fetch: f.fetch });
		expect(f.request().body).toEqual({
			query: "q",
			numResults: 5,
			type: "auto",
			contents: { summary: { query: "q" } },
		});
		expect(result).toMatchObject({
			provider: "exa",
			requestId: "req-123",
			answer: "**Result**: summary",
			sources: [{ title: "Result", url, snippet: "summary" }],
		});
	});

	it.each([
		[{ ...hit, summary: null }, "raw text"],
		[{ ...hit, summary: "" }, "raw text"],
		[{ url, summary: null, text: null, highlights: ["one", "two"] }, "one two"],
	])("falls back to available result text (%j)", async (result, snippet) => {
		const f = fixture(() => Response.json({ results: [result] }));
		const search = await searchExa({ query: "q", fetch: f.fetch });
		expect(search.answer).toBeUndefined();
		expect(search.sources[0]?.snippet).toBe(snippet);
	});

	it("caps long snippets at 500 characters", async () => {
		const summary = "x".repeat(800);
		const f = fixture(() => Response.json({ results: [{ ...hit, summary }] }));
		const result = await searchExa({ query: "q", fetch: f.fetch });
		expect(result.sources[0]?.snippet).toBe(summary.slice(0, 500));
	});

	it("handles a result object without a results array", async () => {
		const f = fixture(() => Response.json({ requestId: "req-123" }));
		const result = await searchExa({ query: "q", fetch: f.fetch });
		expect(result.sources).toEqual([]);
		expect(result.answer).toBeUndefined();
	});

	it.each([
		[
			"vector db site:qdrant.tech before:2025-01-01",
			"vector db",
			{ includeDomains: ["qdrant.tech"], endPublishedDate: "2025-01-01" },
		],
		["natural language question", "natural language question", {}],
	] as const)("maps query directives in %s", async (query, cleanQuery, filters) => {
		const f = fixture();
		await withAuth(authStorage => {
			const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
			const model = modelRegistry.find("web", "exa");
			if (!model) throw new Error("Expected bundled web/exa model");
			return new ExaProvider().search({
				query,
				systemPrompt: "",
				authStorage,
				model,
				modelRegistry,
				fetch: f.fetch,
			});
		});
		expect(f.request().body).toEqual({
			query: cleanQuery,
			numResults: 10,
			type: "lite",
			contents: { highlights: { maxCharacters: 500 } },
			...filters,
		});
	});

	it("paces consecutive requests", async () => {
		await delay(25);
		const times: number[] = [];
		const f = fixture(() => {
			times.push(Date.now());
			return Response.json(payload);
		});
		for (const query of ["first", "second"]) await searchExa({ query, fetch: f.fetch });
		expect(times).toHaveLength(2);
		expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(20);
	});

	it.each([false, true])("aborts a throttled request (queued: %s)", async queued => {
		await delay(1000);
		const f = fixture();
		const run = (signal?: AbortSignal) => searchExa({ query: "q", fetch: f.fetch, signal });
		await run();
		const predecessor = new AbortController();
		const ahead = queued ? run(predecessor.signal) : undefined;
		const controller = new AbortController();
		const started = Date.now();
		const pending = run(controller.signal);
		try {
			await Bun.sleep(0);
			controller.abort(new Error("cancelled throttle wait"));
			await expect(pending).rejects.toThrow("cancelled throttle wait");
			expect(Date.now() - started).toBeLessThan(250);
			expect(f.fetch).toHaveBeenCalledTimes(1);
		} finally {
			predecessor.abort(new Error("cleanup throttle wait"));
			if (ahead) await expect(ahead).rejects.toThrow("cleanup throttle wait");
		}
	});

	it("maps a forbidden HTTP response", async () => {
		const f = fixture(() => Response.json("Forbidden", { status: 403 }));
		await expect(searchExa({ query: "q", fetch: f.fetch })).rejects.toThrow("exa: 403 forbidden");
	});
});

describe("Exa without an environment key", () => {
	beforeEach(async () => {
		delete process.env.EXA_API_KEY;
		await delay(0);
	});

	it("joins the auto chain and posts a keyless SSE call, routing past a progress notification", async () => {
		const f = fixture(mcpReply(payload, true));
		await withAuth(async authStorage => {
			expect(new ExaProvider().isAvailable(authStorage)).toBe(true);
			const result = await searchExa({ query: "q", fetch: f.fetch, authStorage });
			expect(result).toMatchObject({ provider: "exa", requestId: "req-123", sources: [{ url }] });
		});
		const request = f.request();
		expect(request.url.origin + request.url.pathname).toBe("https://mcp.exa.ai/mcp");
		expect(request.url.searchParams.get("tools")).toBe("web_search_exa");
		expect(request.url.searchParams.has("exaApiKey")).toBe(false);
		expect(request.body).toMatchObject({
			method: "tools/call",
			params: { name: "web_search_exa", arguments: { query: "q" } },
		});
	});

	it("posts filters as query operators and identifies the client", async () => {
		const f = fixture(mcpReply(payload));
		await searchExa({
			query: "vector databases",
			num_results: 4,
			include_domains: [" qdrant.tech "],
			exclude_domains: ["spam.example"],
			start_published_date: "2024-01-01",
			end_published_date: "2025-01-01",
			fetch: f.fetch,
		});
		const request = f.request();
		expect(request.headers.get("x-exa-source")).toBe("oh-my-pi");
		expect(request.body.params).toEqual({
			name: "web_search_exa",
			arguments: {
				query: "vector databases site:qdrant.tech -site:spam.example after:2024-01-01 before:2025-01-01",
				numResults: 4,
			},
		});
	});

	it.each([
		[
			"rate limit",
			() => new Response("too many requests", { status: 429 }),
			"exa: MCP rate limit reached (429); configure an Exa API key for higher limits",
		],
		[
			"tool error",
			mcpReply({ isError: true, content: [{ type: "text", text: "tool quota exceeded" }] }),
			"tool quota exceeded",
		],
	] as const)("surfaces the MCP %s", async (_kind, reply, message) => {
		await expect(searchExa({ query: "q", fetch: fixture(reply).fetch })).rejects.toThrow(message);
	});

	it("parses plain-text MCP content", async () => {
		const content = [
			{
				type: "text",
				text: `Title: Plain Result\nURL: ${url}\nAuthor: Reporter\nPublished Date: 2024-06-01\nText: Plain text body\n\nTitle: Release notes\nHighlights: Faster builds`,
			},
		];
		const result = await searchExa({ query: "q", fetch: fixture(mcpReply({ content })).fetch });
		expect(result.sources).toEqual([
			{
				title: "Plain Result",
				url,
				snippet: "Plain text body\n\nTitle: Release notes\nHighlights: Faster builds",
				publishedDate: "2024-06-01",
				ageSeconds: expect.any(Number),
				author: "Reporter",
			},
		]);
	});

	it("keeps snippets and dates from the current Highlights format without reading page text as metadata", async () => {
		// Shape returned by https://mcp.exa.ai/mcp web_search_exa as of 2026-12.
		const content = [
			{
				type: "text",
				text: [
					`Title: Dated Result\nURL: ${url}/a\nPublished: 2026-11-27T00:00:00.000Z\nAuthor: The Release Team\nHighlights:\n## Heading\n\n...\n\nBody line`,
					`Title: Undated Result\nURL: ${url}/b\nPublished: N/A\nAuthor: N/A\nHighlights:\nChangelog\nPublished Date: 2019-01-01\nAuthor: Quoted Person`,
					`Title: N/A\nURL: ${url}/c\nPublished: N/A\nAuthor: N/A\nHighlights:\nPage literally titled N/A`,
				].join("\n\n"),
			},
		];
		const result = await searchExa({ query: "q", fetch: fixture(mcpReply({ content })).fetch });
		expect(result.sources).toEqual([
			{
				title: "Dated Result",
				url: `${url}/a`,
				snippet: "## Heading\n\n...\n\nBody line",
				publishedDate: "2026-11-27T00:00:00.000Z",
				ageSeconds: expect.any(Number),
				author: "The Release Team",
			},
			{
				title: "Undated Result",
				url: `${url}/b`,
				snippet: "Changelog\nPublished Date: 2019-01-01\nAuthor: Quoted Person",
			},
			{ title: "N/A", url: `${url}/c`, snippet: "Page literally titled N/A" },
		]);
	});

	it("prefers an auth-storage key to public MCP", async () => {
		const f = fixture(() => Response.json(payload));
		await withAuth(async authStorage => {
			authStorage.keys.setRuntime("exa", "stored-key");
			const result = await searchExa({ query: "q", authStorage, fetch: f.fetch });
			expect(result.sources).toMatchObject([{ url }]);
		});
		expect(f.request().headers.get("x-api-key")).toBe("stored-key");
	});

	it("does not leak a query to MCP when a configured credential fails to resolve", async () => {
		const f = fixture();
		await withAuth(async authStorage => {
			vi.spyOn(authStorage.keys, "source").mockReturnValue({ kind: "config", concrete: true });
			await expect(searchExa({ query: "private query", authStorage, fetch: f.fetch })).rejects.toThrow(
				"Exa credentials could not be resolved",
			);
		});
		expect(f.fetch).not.toHaveBeenCalled();
	});
});
