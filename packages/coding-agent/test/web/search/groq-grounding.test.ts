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

	it("classifies a 401 as an authorization failure", async () => {
		const { error } = await run("groq", model, () => new Response("invalid api key", { status: 401 }));
		expect(error).toMatchObject({ provider: "groq", status: 401 });
	});
});
