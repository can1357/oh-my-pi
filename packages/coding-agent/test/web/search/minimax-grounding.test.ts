import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { WebSearchGrounding } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const KEY = "selected-provider-key";
const storages: Array<{ close(): void }> = [];

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
	vi.restoreAllMocks();
});

const organic = (...links: string[]) => ({
	organic: links.map(link => ({ title: link, link })),
	base_resp: { status_code: 0, status_msg: "success" },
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
	reply: unknown | ((init?: RequestInit) => Response),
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

describe("MiniMax Token Plan search grounding", () => {
	const model = {
		provider: "minimax-code",
		id: "MiniMax-M4",
		api: "anthropic-messages" as const,
		baseUrl: "https://api.minimax.example/anthropic",
	};

	it("posts { q } to the host-root coding_plan endpoint and maps organic results", async () => {
		// Response fields from the official MiniMax-Coding-Plan-MCP web_search tool.
		const reply = {
			organic: [{ title: "Bun", link: "https://bun.sh/", snippet: "fast runtime", date: "2026-11-01" }],
			related_searches: [{ query: "bun vs node" }],
			base_resp: { status_code: 0, status_msg: "success" },
		};
		const { response, seen, available } = await run("minimax", model, reply);

		expect(available).toBe(true);
		expect(seen.url).toBe("https://api.minimax.example/v1/coding_plan/search");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.body).toEqual({ q: "bun runtime release" });
		expect(response).toMatchObject({
			provider: "minimax",
			sources: [{ title: "Bun", url: "https://bun.sh/", snippet: "fast runtime", publishedDate: "2026-11-01" }],
			relatedQuestions: ["bun vs node"],
		});
	});

	it("turns a base_resp auth code on HTTP 200 into a 401", async () => {
		const { error } = await run("minimax", model, { base_resp: { status_code: 1004, status_msg: "login fail" } });
		expect(error).toMatchObject({ provider: "minimax", status: 401 });
	});

	it.each([
		["minimax-code", "https://api.minimax.io/v1/coding_plan/search", "global-plan-key"],
		["minimax-code-cn", "https://api.minimaxi.com/v1/coding_plan/search", "china-plan-key"],
	])("sends the selected %s plan key to its region's host", async (planProvider, endpoint, planKey) => {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		authStorage.keys.setRuntime("minimax-code", "global-plan-key");
		authStorage.keys.setRuntime("minimax-code-cn", "china-plan-key");
		authStorage.keys.setRuntime("minimax", "payg-key");
		authStorage.keys.setRuntime("minimax-cn", "payg-cn-key");
		const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const selected = modelRegistry.find(planProvider, "MiniMax-M4");
		expect(selected?.webSearch).toBe("minimax");
		const seen: Seen = {};
		const fetch: FetchImpl = async (input, init) => {
			seen.url = String(input);
			seen.headers = new Headers(init?.headers);
			return Response.json(organic("https://bun.sh/"));
		};
		const provider = await getGroundedSearchProvider("minimax");
		await provider.search({
			query: "bun",
			systemPrompt: "Use web search.",
			authStorage,
			modelRegistry,
			model: selected!,
			fetch,
		});
		expect(seen.url).toBe(endpoint);
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${planKey}`);
	});

	it("reports a plan rate limit (1002) as a 503 without the server message", async () => {
		const { error } = await run("minimax", model, {
			base_resp: { status_code: 1002, status_msg: `rate limit for Bearer ${KEY}` },
		});
		expect(error).toMatchObject({ provider: "minimax", status: 503 });
		expect((error as Error).message).not.toContain(KEY);
	});

	it("reports an HTTP error by status without echoing the server body", async () => {
		const leak = `bad request, Authorization: Bearer ${KEY}`;
		const { error } = await run("minimax", model, () => new Response(leak, { status: 400 }));
		expect(error).toMatchObject({ provider: "minimax", status: 400 });
		expect((error as Error).message).toBe("MiniMax search error (HTTP 400)");
	});

	it("ranks in-scope results ahead of the result cap", async () => {
		const { response } = await run("minimax", model, organic("https://example.com/bun", "https://bun.sh/docs"), {
			query: "bun site:bun.sh",
			numSearchResults: 1,
		});
		expect(response?.sources.map(source => source.url)).toEqual(["https://bun.sh/docs"]);
	});

	it("reports an all-off-scope reply as a scope miss, not a missing search backend", async () => {
		const settings = await Settings.init({ inMemory: true });
		try {
			vi.spyOn(globalThis, "fetch").mockImplementation((async (_input: unknown) =>
				Response.json(organic("https://example.com/bun"))) as typeof fetch);
			const authStorage = createInMemoryAuthStorage();
			storages.push(authStorage);
			authStorage.keys.setRuntime("minimax-code", KEY);
			const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
			const result = await runSearchQuery(
				{ query: "bun site:bun.sh" },
				{
					authStorage,
					modelRegistry,
					sessionModel: modelRegistry.find("minimax-code", "MiniMax-M4"),
					settings: Settings.isolated({ "models.offline": true }),
				},
			);
			expect(result.content[0]?.text).toBe("No results from MiniMax matched `site:bun.sh`.");
			expect(result.details.error).toBeUndefined();
			expect(result.details.response.sources).toEqual([]);
		} finally {
			resetSettingsForTest();
		}
	});

	it("reports a hard timeout during the body read as a timeout, not invalid JSON", async () => {
		const stalled = (init?: RequestInit) => {
			const signal = init?.signal;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('{"organic":['));
					signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
				},
			});
			return new Response(body, { headers: { "content-type": "application/json" } });
		};
		const { error } = await run("minimax", model, stalled, { timeoutMs: 50 });
		expect(error).toMatchObject({ name: "TimeoutError" });
	});

	it("reports a zero-hit search as no results, not as missing hosted search support", async () => {
		const settings = await Settings.init({ inMemory: true });
		try {
			vi.spyOn(globalThis, "fetch").mockImplementation((async (_input: unknown) =>
				Response.json({ organic: [], base_resp: { status_code: 0 } })) as typeof fetch);
			const authStorage = createInMemoryAuthStorage();
			storages.push(authStorage);
			authStorage.keys.setRuntime("minimax-code", KEY);
			const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
			const result = await runSearchQuery(
				{ query: "bun runtime" },
				{
					authStorage,
					modelRegistry,
					sessionModel: modelRegistry.find("minimax-code", "MiniMax-M4"),
					settings: Settings.isolated({ "models.offline": true }),
				},
			);
			expect(result.details.error).toBe("MiniMax search returned no results");
		} finally {
			resetSettingsForTest();
		}
	});

	it.each([1.5, -3])("normalizes a requested count of %p to one result", async count => {
		const reply = organic("https://a.example/", "https://b.example/", "https://c.example/");
		const { response } = await run("minimax", model, reply, { numSearchResults: count });
		expect(response?.sources).toHaveLength(1);
	});

	it("keeps searching for a session on another plan key after one key is rate-limited", async () => {
		const settings = await Settings.init({ inMemory: true });
		try {
			const searched: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation((async (_input: unknown, init?: RequestInit) => {
				const auth = new Headers(init?.headers).get("authorization") ?? "";
				searched.push(auth);
				return Response.json(
					auth === "Bearer limited-key"
						? { base_resp: { status_code: 1002, status_msg: "rate limit" } }
						: organic("https://bun.sh/"),
				);
			}) as typeof fetch);
			const session = async (key: string) => {
				const authStorage = createInMemoryAuthStorage();
				storages.push(authStorage);
				authStorage.keys.setRuntime("minimax-code", key);
				const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
				return runSearchQuery(
					{ query: "bun runtime" },
					{
						authStorage,
						modelRegistry,
						sessionModel: modelRegistry.find("minimax-code", "MiniMax-M4"),
						settings: Settings.isolated({ "models.offline": true }),
					},
				);
			};

			await session("limited-key");
			const healthy = await session("healthy-key");

			expect(searched).toEqual(["Bearer limited-key", "Bearer healthy-key"]);
			expect(healthy.details.response.sources.map(source => source.url)).toEqual(["https://bun.sh/"]);
		} finally {
			resetSettingsForTest();
		}
	});
});
