import { afterEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	type OpenRouterWebEngine,
	searchOpenRouterGrounded,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/openrouter";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const KEY = "selected-openrouter-key";
const storages: Array<{ close(): void }> = [];

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
});

function search(fetch: FetchImpl, engine?: OpenRouterWebEngine) {
	const authStorage = createInMemoryAuthStorage();
	storages.push(authStorage);
	authStorage.keys.setRuntime("openrouter", KEY);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const model = buildModel({
		id: "vendor/selected-grounding-model",
		name: "Selected OpenRouter Grounding",
		api: "openrouter",
		provider: "openrouter",
		baseUrl: "https://openrouter-grounding.example.test/api/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
	return searchOpenRouterGrounded(
		{
			query: "ground this answer",
			systemPrompt: "Use web search.",
			numSearchResults: 7,
			authStorage,
			modelRegistry,
			model,
			fetch,
		},
		engine,
	);
}

describe("OpenRouter grounded search", () => {
	it("sends the selected catalog model through the web plugin and maps url citations", async () => {
		const seen: { url?: string; headers?: Headers; body?: unknown } = {};
		const source = { url: "https://example.com/source", title: "Grounded source" };
		const evidence = "Evidence returned by the OpenRouter web plugin.";
		const result = await search(async (input, init) => {
			seen.url = String(input);
			seen.headers = new Headers(init?.headers);
			seen.body = JSON.parse(String(init?.body));
			const annotations = [{ type: "url_citation", url_citation: { ...source, content: evidence } }];
			return Response.json({
				id: "or-grounded-response",
				model: "vendor/selected-grounding-model",
				choices: [{ message: { content: "The selected model returned a grounded answer.", annotations } }],
			});
		});

		expect(seen.url).toBe("https://openrouter-grounding.example.test/api/v1/chat/completions");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.body).toEqual({
			model: "vendor/selected-grounding-model",
			plugins: [{ id: "web", max_results: 7 }],
			messages: [{ role: "user", content: "ground this answer" }],
		});
		expect(result.sources).toEqual([{ ...source, snippet: evidence }]);
		expect(result.citations).toEqual([{ ...source, citedText: evidence }]);
	});

	it("names the configured web engine and sends none on auto", async () => {
		const plugins: unknown[] = [];
		const reply = async (_input: unknown, init?: RequestInit) => {
			plugins.push(JSON.parse(String(init?.body)).plugins);
			return Response.json({
				choices: [
					{
						message: {
							content: "ok",
							annotations: [{ type: "url_citation", url_citation: { url: "https://example.com/a" } }],
						},
					},
				],
			});
		};
		await search(reply as FetchImpl, "parallel");
		await search(reply as FetchImpl, "auto");
		expect(plugins).toEqual([[{ id: "web", engine: "parallel", max_results: 7 }], [{ id: "web", max_results: 7 }]]);
	});

	it("surfaces HTTP failures from the plugin transport", async () => {
		await expect(search(async () => new Response("upstream unavailable", { status: 503 }))).rejects.toMatchObject({
			provider: "openrouter",
			status: 503,
		});
	});
});
