import { afterEach, describe, expect, it } from "bun:test";
import type { Api } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { WebSearchGrounding } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { applyQueryConstraints, parseSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/query";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const KEY = "selected-provider-key";
const storages: Array<{ close(): void }> = [];

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
});

interface Seen {
	url?: string;
	headers?: Headers;
	body?: Record<string, unknown>;
}

/** Search through `grounding` on a selected `provider` model whose fetch answers `reply`. */
async function run(
	grounding: WebSearchGrounding,
	model: { provider: string; id: string; api: Api; baseUrl: string },
	reply: object | Response,
	overrides: Partial<SearchParams> = {},
) {
	const authStorage = createInMemoryAuthStorage();
	storages.push(authStorage);
	authStorage.keys.setRuntime(model.provider, KEY);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const seen: Seen = {};
	const fetch: FetchImpl = async (input, init) => {
		seen.url = String(input);
		seen.headers = new Headers(init?.headers);
		seen.body = JSON.parse(String(init?.body));
		return reply instanceof Response ? reply : Response.json(reply);
	};
	const provider = await getGroundedSearchProvider(grounding);
	const selected = buildModel({
		...model,
		name: model.id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
	const result = provider.search({
		query: "bun runtime release",
		systemPrompt: "Use web search.",
		authStorage,
		modelRegistry,
		model: selected,
		fetch,
		...overrides,
	});
	// Settle here so a rejection is never left unobserved between ticks.
	const outcome = await result.then(
		response => ({ response, error: undefined }),
		(error: unknown) => ({ response: undefined, error }),
	);
	return { ...outcome, seen, available: provider.isAvailable(authStorage, selected) };
}

describe("Groq browser_search grounding", () => {
	const model = {
		provider: "groq",
		id: "openai/gpt-oss-120b",
		api: "openai-completions" as const,
		baseUrl: "https://api.groq.example/openai/v1",
	};

	it("forces browser_search with low effort and maps executed_tools results", async () => {
		// Field names from groq-sdk ChatCompletionMessage.ExecutedTool.
		const reply = {
			id: "chatcmpl-1",
			model: "openai/gpt-oss-120b",
			choices: [
				{
					message: {
						role: "assistant",
						content: "Bun 2 shipped.",
						executed_tools: [
							{
								index: 0,
								type: "browser.search",
								arguments: '{"query":"bun"}',
								search_results: {
									results: [
										{ title: "Bun blog", url: "https://bun.sh/blog", content: "Bun 2 notes", score: 0.9 },
										{ title: "Not http", url: "ftp://bun.sh/x" },
									],
								},
							},
							{
								index: 1,
								type: "browser.open",
								arguments: "{}",
								browser_results: [{ title: "Release", url: "https://github.com/oven-sh/bun/releases" }],
							},
						],
					},
				},
			],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		};
		const { response, seen } = await run("groq", model, reply);

		expect(seen.url).toBe("https://api.groq.example/openai/v1/chat/completions");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.body).toMatchObject({
			model: "openai/gpt-oss-120b",
			tools: [{ type: "browser_search" }],
			tool_choice: "required",
			reasoning_effort: "low",
			stream: false,
		});
		expect(response?.sources).toEqual([
			{ title: "Bun blog", url: "https://bun.sh/blog", snippet: "Bun 2 notes" },
			{ title: "Release", url: "https://github.com/oven-sh/bun/releases" },
		]);
		expect(response).toMatchObject({ provider: "groq", answer: "Bun 2 shipped.", usage: { searchRequests: 1 } });
	});

	/** A completion whose `executed_tools` are `tools`. */
	const completion = (tools: object[]) => ({
		id: "chatcmpl-2",
		choices: [{ message: { role: "assistant", content: "answer", executed_tools: tools } }],
	});

	it("caps sources after scope so an in-scope hit past the cap survives", async () => {
		const reply = completion([
			{
				type: "browser.search",
				search_results: {
					results: [
						{ title: "Off", url: "https://other.test/a" },
						{ title: "On", url: "https://example.com/b" },
					],
				},
			},
		]);
		const { response } = await run("groq", model, reply, { query: "site:example.com bun", numSearchResults: 1 });
		expect(response?.sources.map(source => source.url)).toEqual(["https://other.test/a", "https://example.com/b"]);
	});

	it("counts only constraint matches toward the cap so a matching intitle:/filetype: hit past it survives", async () => {
		const cases = [
			{
				query: "intitle:release bun",
				results: [
					{ title: "Bun blog", url: "https://bun.sh/a" },
					{ title: "Bun release notes", url: "https://bun.sh/b" },
				],
				expected: "https://bun.sh/b",
			},
			{
				query: "site:bun.sh filetype:pdf bun",
				results: [
					{ title: "Page", url: "https://bun.sh/a.html" },
					{ title: "Paper", url: "https://bun.sh/b.pdf" },
				],
				expected: "https://bun.sh/b.pdf",
			},
		];
		for (const { query, results, expected } of cases) {
			const reply = completion([{ type: "browser.search", search_results: { results } }]);
			const { response } = await run("groq", model, reply, { query, numSearchResults: 1 });
			// The orchestrator's constraint pass over what the provider returned.
			const filtered = applyQueryConstraints(response?.sources ?? [], parseSearchQuery(query));
			expect({ urls: filtered.sources.map(source => source.url), dropped: filtered.dropped }).toEqual({
				urls: [expected],
				dropped: [],
			});
		}
	});

	it("counts executed search actions by name, not by tool category", async () => {
		// Shape from LiteLLM's EXECUTED_TOOLS_THREE_SEARCHES_TWO_OPENS Groq fixture.
		const reply = completion([
			{ name: "browser.search", type: "browser_search" },
			{ name: "browser.open", type: "function" },
			{ name: "browser.search", type: "browser_search" },
			{ type: "browser_search" },
			{ name: "browser.open", type: "browser_search" },
			{ name: "browser.find", type: "browser.find" },
			{ type: "browser.search", search_results: { results: [{ title: "Bun", url: "https://bun.sh/" }] } },
		]);
		const { response } = await run("groq", model, reply);
		expect(response?.usage?.searchRequests).toBe(4);
	});

	it("is unavailable on a regional Groq endpoint and refuses an explicit search there before sending", async () => {
		const reply = completion([]);
		const regional = await run("groq", { ...model, baseUrl: "https://eu.groq.com/openai/v1" }, reply);
		const global = await run("groq", { ...model, baseUrl: "https://api.groq.com/openai/v1" }, reply);
		expect(regional.available).toBe(false);
		expect(regional.seen.url).toBeUndefined();
		expect(regional.error).toMatchObject({ provider: "groq", status: 400 });
		expect(global.available).toBe(true);
	});

	it("keeps the default cap for a zero or fractional result count", async () => {
		const urls = Array.from({ length: 3 }, (_, i) => ({ title: `R${i}`, url: `https://bun.sh/${i}` }));
		const reply = completion([{ type: "browser.search", search_results: { results: urls } }]);
		const zero = await run("groq", model, reply, { numSearchResults: 0 });
		const fractional = await run("groq", model, reply, { numSearchResults: 1.5 });
		expect(zero.response?.sources).toHaveLength(3);
		expect(fractional.response?.sources).toHaveLength(1);
	});

	it("classifies a 401 as an authorization failure", async () => {
		const { error } = await run("groq", model, new Response("invalid api key", { status: 401 }));
		expect(error).toMatchObject({ provider: "groq", status: 401 });
	});
});
