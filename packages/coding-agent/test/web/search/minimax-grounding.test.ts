import { afterEach, describe, expect, it } from "bun:test";
import type { Api } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { WebSearchGrounding } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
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
		const { response, seen } = await run("minimax", model, reply);

		expect(seen.url).toBe("https://api.minimax.example/v1/coding_plan/search");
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
});
