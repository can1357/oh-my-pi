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

describe("Mistral Conversations web_search grounding", () => {
	const model = {
		provider: "mistral",
		id: "mistral-medium-latest",
		api: "openai-completions" as const,
		baseUrl: "https://api.mistral.example/v1",
	};

	it("sends the web_search tool to /conversations and maps tool_reference chunks", async () => {
		// Output shape from https://docs.mistral.ai/studio/agents/agent-tools/websearch
		const reply = {
			conversation_id: "conv_1",
			outputs: [
				{ type: "tool.execution", name: "web_search", object: "entry", id: "tool_exec_1" },
				{
					type: "message.output",
					model: "mistral-medium-latest",
					role: "assistant",
					content: [
						{ type: "text", text: "Bun 2 shipped" },
						{
							type: "tool_reference",
							tool: "web_search",
							title: "Bun blog",
							url: "https://bun.sh/blog",
							source: "brave",
						},
						{
							type: "tool_reference",
							tool: "web_search",
							title: "Dup",
							url: "https://bun.sh/blog",
							source: "brave",
						},
						{ type: "text", text: "." },
					],
				},
			],
			usage: { prompt_tokens: 188, completion_tokens: 55, total_tokens: 7355, connectors: { web_search: 1 } },
		};
		const { response, seen, available } = await run("mistral", model, reply, {
			query: "bun release site:bun.sh",
			maxOutputTokens: 500,
		});

		expect(available).toBe(true);
		expect(seen.url).toBe("https://api.mistral.example/v1/conversations");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.body).toEqual({
			model: "mistral-medium-latest",
			inputs: "bun release site:bun.sh",
			instructions: "Use web search.",
			tools: [{ type: "web_search" }],
			store: false,
			completion_args: { max_tokens: 500 },
		});
		expect(response).toMatchObject({
			provider: "mistral",
			answer: "Bun 2 shipped.",
			sources: [{ title: "Bun blog", url: "https://bun.sh/blog" }],
			citations: [{ title: "Bun blog", url: "https://bun.sh/blog" }],
			usage: { inputTokens: 188, outputTokens: 55, totalTokens: 7355, searchRequests: 1 },
			requestId: "conv_1",
		});
	});

	it("rejects a body without outputs", async () => {
		const { error } = await run("mistral", model, { object: "conversation.response" });
		expect(error).toMatchObject({ provider: "mistral", status: 502 });
	});
});
