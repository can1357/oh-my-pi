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
		const { response, seen } = await run("moonshot", model, reply, {
			query: "nobel physics site:nobelprize.org after:2025-10-01 before:2025-12-01",
			numSearchResults: 30,
			timeoutMs: 120_000,
		});

		expect(seen.url).toBe("https://api.moonshot.example/v1/tools/search_pro");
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
});
