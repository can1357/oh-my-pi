import { afterAll, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchOllama } from "@oh-my-pi/pi-coding-agent/web/search/providers/ollama";
import { parseSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/query";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const catalogAuthStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(catalogAuthStorage, undefined, { cacheDbPath: ":memory:" });
const ollamaModel = modelRegistry.find("web", "ollama")!;

afterAll(() => {
	catalogAuthStorage.close();
});

function authWithKey(apiKey: string | undefined): AuthStorage {
	return {
		keys: {
			get: async () => apiKey,
			resolver: vi.fn(() => async () => apiKey),
			source: () => (apiKey ? { kind: "runtime", concrete: true } : undefined),
		},
	} as unknown as AuthStorage;
}

/** Search answering `respond()`, recording the request. */
async function run(extras: Partial<SearchParams> = {}, respond: () => Response = () => Response.json({ results: [] })) {
	const seen: { url?: string; init?: RequestInit; body?: Record<string, unknown> } = {};
	const fetch: FetchImpl = async (input, init) => {
		seen.url = String(input);
		seen.init = init;
		seen.body = JSON.parse(init?.body as string);
		return respond();
	};
	const response = await searchOllama({
		query: "test",
		authStorage: authWithKey("test-key"),
		systemPrompt: "Ollama test prompt",
		model: ollamaModel,
		modelRegistry,
		fetch,
		...extras,
	});
	return { response, seen };
}

const results = (list: unknown[]) => () => Response.json({ results: list });

describe("Ollama searchOllama request shape", () => {
	it("POSTs query and max_results to the web_search endpoint with Bearer auth", async () => {
		const { seen } = await run({ query: "rust async", numSearchResults: 7 });
		expect(seen.url).toBe("https://ollama.com/api/web_search");
		expect(seen.init?.method).toBe("POST");
		expect(seen.init?.headers).toMatchObject({
			Authorization: "Bearer test-key",
			"Content-Type": "application/json",
		});
		expect(seen.body).toEqual({ query: "rust async", max_results: 7 });
	});

	it.each([
		{ query: '"machine learning" site:arxiv.org -deprecated python', parsed: undefined },
		{ query: "raw text that should be ignored", parsed: '"machine learning" site:arxiv.org -deprecated python' },
	])("keeps phrases, negation and site directives (parsed query: $parsed)", async ({ query, parsed }) => {
		const { seen } = await run({ query, parsedQuery: parsed ? parseSearchQuery(parsed) : undefined });
		for (const part of ['"machine learning"', "site:arxiv.org", "-deprecated", "python"]) {
			expect(seen.body?.query).toContain(part);
		}
	});

	it.each<{ numSearchResults?: number; limit?: number; expected: number }>([
		{ expected: 5 },
		{ numSearchResults: 50, expected: 10 },
		{ numSearchResults: 0, expected: 5 },
		{ numSearchResults: -1, expected: 1 },
		{ numSearchResults: 2.7, expected: 2 },
		{ numSearchResults: 3, limit: 8, expected: 3 },
		{ limit: 8, expected: 8 },
	])(
		"sends max_results $expected for count $numSearchResults / limit $limit",
		async ({ numSearchResults, limit, expected }) => {
			const { seen } = await run({ numSearchResults, limit });
			expect(seen.body?.max_results).toBe(expected);
		},
	);
});

describe("Ollama searchOllama response mapping", () => {
	it("maps valid results to sources, normalizing titles and whitespace", async () => {
		const { response } = await run(
			{},
			results([
				{ title: "Line one\n\tline two", url: "https://example.com/messy", content: "first\nsecond\t\tthird" },
				{ url: "https://example.com/no-title" },
				{ title: "", url: "https://example.com/empty-title", content: "text" },
				{ title: "No URL" },
				{ title: "Bad URL", url: 42 },
				{ title: "Empty URL", url: "" },
				{ title: "Null URL", url: null },
			]),
		);
		expect(response).toMatchObject({ provider: "ollama", authMode: "api_key" });
		expect(response.answer).toBeUndefined();
		expect(response.sources).toEqual([
			{ title: "Line one line two", url: "https://example.com/messy", snippet: "first second third" },
			{ title: "https://example.com/no-title", url: "https://example.com/no-title", snippet: undefined },
			{ title: "https://example.com/empty-title", url: "https://example.com/empty-title", snippet: "text" },
		]);
	});

	it("returns no sources without results and slices to the requested count", async () => {
		expect((await run({}, () => Response.json({}))).response.sources).toEqual([]);
		const many = Array.from({ length: 8 }, (_, i) => ({ title: `Result ${i}`, url: `https://example.com/${i}` }));
		const { response } = await run({ numSearchResults: 3 }, results(many));
		expect(response.sources.map(source => source.title)).toEqual(["Result 0", "Result 1", "Result 2"]);
	});
});

describe("Ollama searchOllama errors and auth", () => {
	const oversized = () => {
		let sent = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent++ < 3) controller.enqueue(new Uint8Array(1024 * 1024));
				else controller.close();
			},
		});
		return new Response(stream);
	};

	it.each([
		{ name: "unauthorized", respond: () => new Response("Unauthorized", { status: 401 }), error: { status: 401 } },
		{
			name: "HTTP 500",
			respond: () => new Response("Internal Server Error", { status: 500 }),
			error: { status: 500, message: expect.stringContaining("500") },
		},
		{
			name: "invalid JSON",
			respond: () => new Response("not json at all"),
			error: { message: expect.stringMatching(/invalid JSON/i) },
		},
		{
			name: "a body over 2 MiB",
			respond: oversized,
			error: { status: 500, message: expect.stringContaining("exceeded 2 MiB") },
		},
	])("throws a provider error on $name", async ({ respond, error }) => {
		await expect(run({}, respond)).rejects.toMatchObject({ provider: "ollama", ...error });
	});

	it("throws when no API key is available", async () => {
		await expect(run({ authStorage: authWithKey(undefined) })).rejects.toThrow(/OLLAMA_CLOUD_API_KEY/i);
	});

	it("resolves credentials for the ollama-cloud provider", async () => {
		const authStorage = authWithKey("test-key");
		await run({ authStorage });
		expect(authStorage.keys.resolver).toHaveBeenCalledWith("ollama-cloud", expect.any(Object));
	});
});
