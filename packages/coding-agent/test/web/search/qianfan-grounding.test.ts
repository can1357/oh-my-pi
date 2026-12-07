import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type { Api } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { WebSearchGrounding } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { applyQueryConstraints, parseSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/query";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const KEY = "selected-provider-key";
const storages: Array<{ close(): void }> = [];

afterEach(() => {
	setSystemTime();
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
	reply: unknown | (() => Response),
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
		return typeof reply === "function" ? (reply as () => Response)() : Response.json(reply);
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

describe("Qianfan Baidu search grounding", () => {
	const model = {
		provider: "qianfan",
		id: "deepseek-v3.2",
		api: "openai-completions" as const,
		baseUrl: "https://qianfan.example/v2",
	};
	// 20:00 UTC is already the next day on Baidu's UTC+8 clock.
	const NOW = new Date("2026-03-10T20:00:00Z");
	const web = (id: number, url: string, date: string) => ({ id, type: "web", title: url, url, date });

	it("maps sites and recency into search_filter and keeps only web references", async () => {
		// Request and `references` shape from Baidu's search API reference.
		const reply = {
			request_id: "req-1",
			references: [
				{
					id: 1,
					type: "web",
					title: "天气",
					url: "https://www.weather.com.cn/a.shtml",
					content: "预报",
					date: "2025-04-27 18:02:00",
				},
				{ id: 2, type: "image", title: "img", url: "https://img.example/x.png" },
			],
		};
		setSystemTime(NOW);
		const { response, seen } = await run("qianfan", model, reply, {
			query: "天气 site:www.weather.com.cn after:2025-01-01",
			numSearchResults: 5,
		});

		expect(seen.url).toBe("https://qianfan.example/v2/ai_search/web_search");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.body).toEqual({
			messages: [{ role: "user", content: "天气" }],
			search_source: "baidu_search_v2",
			resource_type_filter: [{ type: "web", top_k: 5 }],
			search_filter: {
				match: { site: ["www.weather.com.cn"] },
				range: { page_time: { gte: "2025-01-01", lte: "2026-03-11" } },
			},
		});
		expect(response).toMatchObject({
			provider: "qianfan",
			requestId: "req-1",
			sources: [
				{
					title: "天气",
					url: "https://www.weather.com.cn/a.shtml",
					snippet: "预报",
					publishedDate: "2025-04-27",
				},
			],
		});
	});

	it.each([
		{ requested: 5.5, topK: 5 },
		{ requested: 80, topK: 50 },
	])("sends an integer top_k within Baidu's cap for $requested", async ({ requested, topK }) => {
		const { seen } = await run("qianfan", model, { references: [] }, { numSearchResults: requested });
		expect(seen.body?.resource_type_filter).toEqual([{ type: "web", top_k: topK }]);
	});

	// Baidu searches only the first 72 characters, a Chinese character counting
	// as two, so a longer query must fail instead of returning truncated results.
	it.each([
		{ query: "a".repeat(72), rejected: false },
		{ query: "a".repeat(73), rejected: true },
		{ query: "天".repeat(36), rejected: false },
		{ query: `${"天".repeat(36)}a`, rejected: true },
	])("rejects a query over Baidu's 72-character limit: $query", async ({ query, rejected }) => {
		const { error, seen } = await run("qianfan", model, { references: [] }, { query });
		if (rejected) {
			expect(error).toMatchObject({ provider: "qianfan", status: 400 });
			expect(seen.body).toBeUndefined();
		} else {
			expect(error).toBeUndefined();
			expect(seen.body?.messages).toEqual([{ role: "user", content: query }]);
		}
	});

	// Baidu's offset-less dates are China Standard Time. Reduced to that calendar
	// day, they parse as UTC midnight in every client timezone, so the shared
	// post-filter keeps the same day Baidu's window used.
	it.each([
		{ query: "bun before:2026-03-11", date: "2026-03-10 23:30:00", day: "2026-03-10" },
		{ query: "bun after:2026-03-11", date: "2026-03-11 05:00:00", day: "2026-03-11" },
	])("keeps a near-midnight Baidu date on its China calendar day for $query", async ({ query, date, day }) => {
		const inside = query.includes("before:") ? "2026-03-01 12:00:00" : "2026-03-20 12:00:00";
		const reply = { references: [web(1, "https://a.example/", inside), web(2, "https://b.example/", date)] };
		const { response } = await run("qianfan", model, reply, { query });
		expect(response?.sources[1]?.publishedDate).toBe(day);
		const filtered = applyQueryConstraints(response?.sources ?? [], parseSearchQuery(query));
		expect(filtered.sources.map(source => source.url)).toEqual(["https://a.example/", "https://b.example/"]);
	});

	// Baidu ignores a `page_time` range unless both bounds are present.
	it.each([
		{ name: "recency", overrides: { recency: "day" as const }, range: { gte: "2026-03-10", lte: "2026-03-11" } },
		{
			name: "before:",
			overrides: { query: "bun before:2024-01-01" },
			range: { gte: "1970-01-01", lt: "2024-01-01" },
		},
	])("closes a one-sided $name window on both bounds", async ({ overrides, range }) => {
		setSystemTime(NOW);
		const { seen } = await run("qianfan", model, { references: [] }, overrides);
		expect(seen.body?.search_filter).toEqual({ range: { page_time: range } });
	});

	it("keeps both recency bounds on Baidu's calendar before China midnight", async () => {
		// 15:59 UTC is still March 10 on Baidu's clock.
		setSystemTime(new Date("2026-03-10T15:59:00Z"));
		const { seen } = await run("qianfan", model, { references: [] }, { recency: "day" });
		expect(seen.body?.search_filter).toEqual({ range: { page_time: { gte: "2026-03-09", lte: "2026-03-10" } } });
	});

	it("surfaces an error object returned with HTTP 200", async () => {
		const { error } = await run("qianfan", model, { code: 216003, message: "authentication error" });
		expect(error).toMatchObject({ provider: "qianfan", status: 502 });
		expect((error as Error).message).toContain("216003");
		expect((error as Error).message).toContain("authentication error");
	});

	it("bounds an HTTP error body before surfacing it", async () => {
		const body = "x".repeat(64 * 1024);
		const { error } = await run("qianfan", model, () => new Response(body, { status: 500 }));
		expect(error).toMatchObject({ provider: "qianfan", status: 500 });
		expect((error as Error).message.length).toBeLessThan(10 * 1024);
	});
});
