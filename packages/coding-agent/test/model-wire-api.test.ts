import { expect, test } from "bun:test";
import { AuthStorage, createAssistantMessageEventStream, Effort, type ModelSpec } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import { isReplayable, resolvePromptCacheTier } from "../src/session/cache-warmer";

/** An extension transport (custom api) that sends Anthropic Messages requests for its model. */
async function relayedClaude(compat?: ModelSpec["compat"]) {
	const storage = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(storage);
	registry.registerProvider("acme-relay", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "sk-acme",
		api: "acme-relay-api",
		streamSimple: () => createAssistantMessageEventStream(),
		models: [
			{
				id: "claude-relayed",
				name: "Claude (relayed)",
				wireApi: "anthropic-messages",
				compat,
				reasoning: true,
				thinking: { mode: "budget", efforts: [Effort.Low, Effort.Medium, Effort.High] },
				input: ["text"],
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				contextWindow: 200_000,
				maxTokens: 8192,
			},
		],
	});
	const model = registry.getAll().find(candidate => candidate.provider === "acme-relay")!;
	return { storage, model };
}

test("prompt-cache warming treats a custom-api model as the wire its requests take", async () => {
	const { storage, model } = await relayedClaude();
	try {
		expect(model.wireApi).toBe("anthropic-messages");
		// Anthropic Messages writes a 1h entry only where the model's compat says so; a relay host is not
		// Anthropic's own endpoint, so it does not by default.
		expect(resolvePromptCacheTier(model, { cacheRetention: "long" })).toBe("short");
		// Budget reasoning derives its wire budget from max_tokens, so a capped replay would change the cache key.
		expect(isReplayable(model, { reasoning: Effort.High })).toBe(false);
	} finally {
		storage.close();
	}
});

test("a custom-api model's compat resolves on the wire its requests take", async () => {
	const { storage, model } = await relayedClaude({ supportsLongCacheRetention: true });
	try {
		// The relay declares Anthropic's one-hour cache: long retention and the OAuth default both use it.
		expect(resolvePromptCacheTier(model, { cacheRetention: "long" })).toBe("long");
		expect(resolvePromptCacheTier(model, undefined, true)).toBe("long");
	} finally {
		storage.close();
	}
});

test("a relay row replacing a bundled model of the same id keeps its wire api", async () => {
	const storage = await AuthStorage.create(":memory:");
	try {
		const registry = new ModelRegistry(storage);
		registry.registerProvider("anthropic", {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "sk-acme",
			api: "acme-relay-api",
			streamSimple: () => createAssistantMessageEventStream(),
			models: [
				{
					id: "claude-sonnet-4-5",
					name: "Claude Sonnet 4.5 (relayed)",
					wireApi: "anthropic-messages",
					compat: { supportsLongCacheRetention: true },
					reasoning: false,
					input: ["text"],
					cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
					contextWindow: 200_000,
					maxTokens: 8192,
				},
			],
		});
		const model = registry.find("anthropic", "claude-sonnet-4-5")!;
		expect(model.api).toBe("acme-relay-api");
		expect(model.wireApi).toBe("anthropic-messages");
		expect(resolvePromptCacheTier(model, undefined, true)).toBe("long");
	} finally {
		storage.close();
	}
});
