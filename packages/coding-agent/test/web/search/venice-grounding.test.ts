import { afterEach, describe, expect, it } from "bun:test";
import type { Api } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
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

/** Search through the `venice` grounding on a selected model whose fetch answers `reply`. */
async function run(
	model: { provider: string; id: string; api: Api; baseUrl: string; headers?: Record<string, string> },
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
	const provider = await getGroundedSearchProvider("venice");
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
	return { ...outcome, seen };
}

describe("Venice web search grounding", () => {
	const model = {
		provider: "venice",
		id: "venice-uncensored",
		api: "openai-completions" as const,
		baseUrl: "https://api.venice.example/api/v1",
	};

	it("posts query and clamped limit to /augment/search", async () => {
		// WebSearchRequest/WebSearchResponse from Venice's OpenAPI spec.
		const reply = {
			query: "bun runtime release",
			results: [{ title: "Bun", url: "https://bun.sh/", content: "fast runtime", date: "2026-11-01" }],
		};
		const { response, seen } = await run({ ...model, headers: { "X-Proxy-Token": "proxy" } }, reply, {
			numSearchResults: 50,
		});

		expect(seen.url).toBe("https://api.venice.example/api/v1/augment/search");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.headers?.get("x-proxy-token")).toBe("proxy");
		expect(seen.body).toEqual({ query: "bun runtime release", limit: 20 });
		expect(response?.sources).toEqual([
			{ title: "Bun", url: "https://bun.sh/", snippet: "fast runtime", publishedDate: "2026-11-01" },
		]);
	});

	it("rejects a query over 400 characters before sending it", async () => {
		const query = `${"bun ".repeat(100)}site:bun.sh`;
		const { error, seen } = await run(model, { results: [] }, { query });
		expect(seen.url).toBeUndefined();
		expect(error).toMatchObject({ provider: "venice", status: 400 });
	});

	it("maps a non-OK status to a SearchProviderError with that status", async () => {
		const { error } = await run(model, new Response("upstream down", { status: 503 }));
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({ provider: "venice", status: 503 });
	});

	it("rejects a payload without a results array", async () => {
		const { error } = await run(model, { query: "bun runtime release" });
		expect(error).toMatchObject({ provider: "venice", status: 502 });
	});

	it("strips date bounds from the query text sent to the Brave backend", async () => {
		const reply = { results: [{ title: "Bun", url: "https://bun.sh/" }] };
		const { seen } = await run(model, reply, { query: "bun release notes after:2026-11-01 before:2026-12-01" });
		expect(seen.body).toMatchObject({ query: "bun release notes" });
	});

	it("sends an integer limit for a fractional result count", async () => {
		const { seen } = await run(model, { results: [] }, { numSearchResults: 2.5 });
		expect(seen.body).toMatchObject({ limit: 2 });
	});
});
