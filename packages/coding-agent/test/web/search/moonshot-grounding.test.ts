import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { WebSearchGrounding } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const KEY = "selected-provider-key";
/** A Moonshot key on a sibling provider the selected model must not borrow. */
const OTHER_KEY = "sibling-provider-key";
const storages: Array<{ close(): void }> = [];

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
	vi.restoreAllMocks();
});

interface Seen {
	url?: string;
	headers?: Headers;
	body?: Record<string, unknown>;
}

/** Search through `grounding` on a selected `provider` model (keyed with `key`) whose fetch answers `reply`. */
async function run(
	grounding: WebSearchGrounding,
	model: { provider: string; id: string; api: Api; baseUrl: string },
	reply: unknown | ((init?: RequestInit) => Response),
	overrides: Partial<SearchParams> = {},
	key: string | null = KEY,
) {
	const authStorage = createInMemoryAuthStorage();
	storages.push(authStorage);
	if (key) authStorage.keys.setRuntime(model.provider, key);
	authStorage.keys.setRuntime("kimi-code", OTHER_KEY);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const seen: Seen = {};
	const fetch: FetchImpl = async (input, init) => {
		seen.url = String(input);
		seen.headers = new Headers(init?.headers);
		seen.body = JSON.parse(String(init?.body));
		return typeof reply === "function" ? (reply as (init?: RequestInit) => Response)(init) : Response.json(reply);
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

describe("Moonshot Web Search Pro grounding", () => {
	const model = {
		provider: "moonshot",
		id: "kimi-k3",
		api: "openai-completions" as const,
		baseUrl: "https://api.moonshot.example/v1",
	};

	it("maps site:, after: and before: onto sites and time_window and uses the best chunk", async () => {
		// Request and response shape from https://platform.kimi.ai/docs/guide/best-practices-for-web-search.md
		const reply = {
			search_results: [
				{
					title: "The Nobel Prize in Physics 2025",
					url: "https://www.nobelprize.org/prizes/physics/2025/press-release/",
					site_name: "NobelPrize.org",
					date: "2025-10-07",
					snippet: "short",
					chunks: [{ text: "the passage most relevant", score: 1.24 }],
				},
			],
		};
		const { response, seen, available } = await run("moonshot", model, reply, {
			query: "nobel physics site:nobelprize.org after:2025-10-01 before:2025-12-01",
			numSearchResults: 30,
			timeoutMs: 120_000,
		});

		expect(available).toBe(true);
		expect(seen.url).toBe("https://api.moonshot.example/v1/tools/search_pro");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.body).toEqual({
			text_query: "nobel physics",
			limit: 20,
			timeout_seconds: 60,
			sites: ["nobelprize.org"],
			time_window: { start: "2025-10-01", end: "2025-12-01" },
		});
		expect(response?.sources).toEqual([
			{
				title: "The Nobel Prize in Physics 2025",
				url: "https://www.nobelprize.org/prizes/physics/2025/press-release/",
				snippet: "the passage most relevant",
				publishedDate: "2025-10-07",
			},
		]);
	});

	it("is unavailable and sends nothing without the selected provider's key", async () => {
		// No env mapping for this provider id, so an exported MOONSHOT_API_KEY cannot stand in for the selected key.
		const unkeyed = { ...model, provider: "moonshot-unkeyed" };
		const { error, seen, available } = await run("moonshot", unkeyed, { search_results: [] }, {}, null);
		expect(available).toBe(false);
		expect(error).toBeDefined();
		expect(seen.url).toBeUndefined();
	});

	it("turns recency into an open-ended time_window start", async () => {
		vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-15T12:00:00Z"));
		const { seen } = await run("moonshot", model, { search_results: [] }, { recency: "week" });
		expect(seen.body?.time_window).toEqual({ start: "2026-11-08" });
	});

	it("drops recency when the query sets before:", async () => {
		vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-15T12:00:00Z"));
		const { seen } = await run(
			"moonshot",
			model,
			{ search_results: [] },
			{ query: "bun before:2026-01-01", recency: "week" },
		);
		expect(seen.body?.time_window).toEqual({ end: "2026-01-01" });
	});

	it("leaves the server timeout headroom inside the client budget", async () => {
		const { seen } = await run("moonshot", model, { search_results: [] }, { timeoutMs: 30_000 });
		expect(seen.body?.timeout_seconds).toBe(28);
	});

	it("sends an integer limit for a fractional result count", async () => {
		const { seen } = await run("moonshot", model, { search_results: [] }, { numSearchResults: 2.5 });
		expect(seen.body?.limit).toBe(2);
	});

	it("falls back to the result snippet when no chunk has text", async () => {
		const reply = {
			search_results: [
				{ title: "Bun", url: "https://bun.sh/", snippet: "fast runtime", chunks: [{ text: " " }, {}] },
			],
		};
		const { response } = await run("moonshot", model, reply);
		expect(response?.sources).toEqual([{ title: "Bun", url: "https://bun.sh/", snippet: "fast runtime" }]);
	});

	it("rejects a response without a search_results array as a 502", async () => {
		const { error } = await run("moonshot", model, { results: [] });
		expect(error).toMatchObject({ provider: "moonshot", status: 502 });
	});

	it("reports a hard timeout during the body read as a timeout, not invalid JSON", async () => {
		const stalled = (init?: RequestInit) => {
			const signal = init?.signal;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('{"search_results":['));
					signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
				},
			});
			return new Response(body, { headers: { "content-type": "application/json" } });
		};
		const { error } = await run("moonshot", model, stalled, { timeoutMs: 50 });
		expect(error).toMatchObject({ name: "TimeoutError" });
	});

	it("reports a zero-hit search as no results, not as missing hosted search support", async () => {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		authStorage.keys.setRuntime("moonshot", KEY);
		const settings = Settings.isolated();
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings, ignoreLocalModelConfig: true });
		vi.spyOn(globalThis, "fetch").mockImplementation((async (_input: unknown) =>
			Response.json({ search_results: [] })) as typeof fetch);
		const result = await runSearchQuery(
			{ query: "foo site:example.org", model: "web/hosted" },
			{ authStorage, modelRegistry, settings, sessionModel: modelRegistry.find("moonshot", "kimi-k3") },
		);
		expect(result.details.error).toBe("Moonshot search returned no results");
	});

	it("reports an HTTP error by status without echoing the server body", async () => {
		const leak = `upstream echoed Authorization: Bearer ${KEY}`;
		const { error } = await run("moonshot", model, () => new Response(leak, { status: 500 }));
		expect(error).toMatchObject({ provider: "moonshot", status: 500 });
		expect((error as Error).message).toBe("Moonshot search error (HTTP 500)");
	});
});
