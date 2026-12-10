import { expect, test } from "bun:test";
import { resolveModelCacheProviderId } from "../src/provider-models/cache-provider-id";
import { PROVIDER_DESCRIPTORS } from "../src/provider-models/descriptors";

test("Jarbird discovers the account's full text roster and uses its advertised metadata", async () => {
	const provider = PROVIDER_DESCRIPTORS.find(descriptor => descriptor.providerId === "jarbird")!;
	const ids = Array.from({ length: 101 }, (_, i) => `vendor/model-${i}`);
	const options = provider.createModelManagerOptions({
		apiKey: "test-key",
		fetch: async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
			expect(url.origin + url.pathname).toBe("https://jarbird.com/api/v1/models");
			expect(headers.get("authorization")).toBe("Bearer test-key");
			expect(url.searchParams.get("output_modalities")).toBe("text");
			const limit = Number(url.searchParams.get("limit") ?? 100);
			return Response.json({
				data: ids.slice(0, limit).map(id => ({
					id,
					name: "Visible deployment",
					context_length: 16384,
					top_provider: { max_completion_tokens: 4096 },
					architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
					supported_parameters: id === ids[100] ? ["reasoning", "tools"] : [],
					pricing: { prompt: "0.000002", completion: "0.000008", input_cache_read: "0.0000005" },
				})),
			});
		},
	});
	const models = await options.fetchDynamicModels?.();
	expect(models).toHaveLength(ids.length);
	expect(models?.find(model => model.id === ids[100])).toMatchObject({
		provider: "jarbird",
		api: "openai-completions",
		name: "Visible deployment",
		baseUrl: "https://jarbird.com/api/v1",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 16384,
		maxTokens: 4096,
		cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
	});
	expect(models?.find(model => model.id === ids[0])?.supportsTools).toBe(false);
	const scope = resolveModelCacheProviderId("jarbird", { apiKey: "test-key" });
	expect(options.cacheProviderId).toBe(scope);
	expect(resolveModelCacheProviderId("jarbird", { apiKey: "another-key" })).not.toBe(scope);
	const customEndpoint = { apiKey: "test-key", baseUrl: "https://gateway.example/v1" };
	const customScope = resolveModelCacheProviderId("jarbird", customEndpoint);
	expect(provider.createModelManagerOptions(customEndpoint).cacheProviderId).toBe(customScope);
	expect(customScope).not.toBe(scope);
});
