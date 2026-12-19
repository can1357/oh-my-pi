import { afterEach, expect, test } from "bun:test";
import { type AuthStorage, createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const openAuthStorages: AuthStorage[] = [];

afterEach(() => {
	resetSettingsForTest();
	for (const authStorage of openAuthStorages.splice(0)) authStorage.close();
});

test("an extension provider's web search runs for its own models, whatever api the grounding backend serves", async () => {
	const config = await Settings.init({ inMemory: true });
	config.setModelRole("web", "acme-ground/acme-chat");
	cfgRetryFallbackChains.set(config, { web: [] });
	const authStorage = createInMemoryAuthStorage();
	openAuthStorages.push(authStorage);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: config });
	const searched: SearchParams[] = [];
	modelRegistry.registerProvider("acme-ground", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "sk-acme",
		// A custom api: the Gemini grounding backend serves only Google's own apis.
		api: "acme-ground-api",
		streamSimple: () => createAssistantMessageEventStream(),
		rules: { "web-search": "gemini" },
		webSearch: async params => {
			searched.push(params);
			return { provider: "gemini", sources: [{ title: "Acme result", url: "https://acme.example/result" }] };
		},
		models: [
			{
				id: "acme-chat",
				name: "Acme Chat",
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			},
		],
	});

	const result = await runSearchQuery({ query: "acme release notes" }, { authStorage, modelRegistry });

	expect(searched.map(params => params.query)).toEqual(["acme release notes"]);
	expect(result.details.response.sources.map(source => source.url)).toEqual(["https://acme.example/result"]);
});
