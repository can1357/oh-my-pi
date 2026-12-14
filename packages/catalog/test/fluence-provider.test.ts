import { describe, expect, test } from "bun:test";
import { fluenceModelManagerOptions } from "../src/provider-models/openai-compat";

const ROSTER = {
	object: "list",
	data: [
		{
			id: "deepseek/deepseek-v4.1-flash",
			name: "DeepSeek: DeepSeek V4.1 Flash",
			protocols: ["chat/completions", "responses"],
			protocol_limits: { "chat/completions": { context_length: 1048576, max_output_tokens: 384000 } },
			pricing: { input: "0.065", output: "0.018", cache_read: "0.007", cache_write: "0.065" },
			tools: true,
			reasoning: true,
		},
		{ id: "vendor/decision-only", protocols: ["systemone"] },
	],
};

describe("Fluence discovery", () => {
	test("maps live limits, prices and capabilities, and skips non-chat rows", async () => {
		let requested = "";
		const options = fluenceModelManagerOptions({
			apiKey: "test-key",
			fetch: Object.assign(
				async (input: string | URL | Request) => {
					requested = String(input);
					return Response.json(ROSTER);
				},
				{ preconnect: fetch.preconnect },
			),
		});

		const models = await options.fetchDynamicModels?.();

		expect(requested).toBe("https://api.fluence.cloud/v1/models");
		expect(models).toHaveLength(1);
		expect(models?.[0]).toMatchObject({
			id: "deepseek/deepseek-v4.1-flash",
			provider: "fluence",
			api: "openai-completions",
			baseUrl: "https://api.fluence.cloud/v1",
			contextWindow: 1048576,
			maxTokens: 384000,
			reasoning: true,
			supportsTools: true,
			cost: { input: 0.065, output: 0.018, cacheRead: 0.007, cacheWrite: 0.065 },
		});
	});
});
