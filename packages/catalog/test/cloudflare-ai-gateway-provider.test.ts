import { expect, test } from "bun:test";
import { modelsDevCatalogFallback } from "@oh-my-pi/pi-catalog/provider-models";
import { CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL } from "@oh-my-pi/pi-catalog/wire/cloudflare-ai-gateway";

test("mirrors active tool-capable Workers AI chat models into the gateway provider", () => {
	const models = modelsDevCatalogFallback("cloudflare-ai-gateway")!.map(
		{
			"cloudflare-workers-ai": {
				models: {
					"@cf/zai-org/glm-5.3-flash": {
						tool_call: true,
						reasoning: true,
						modalities: { input: ["text", "image"] },
					},
					"@cf/example/deprecated": { tool_call: true, status: "deprecated" },
					"@cf/example/no-tools": { tool_call: false },
				},
			},
		},
		"cloudflare-ai-gateway",
	);
	expect(models).toMatchObject([
		{
			provider: "cloudflare-ai-gateway",
			id: "workers-ai/@cf/zai-org/glm-5.3-flash",
			api: "openai-completions",
			baseUrl: CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL,
			reasoning: true,
			input: ["text", "image"],
		},
	]);
	expect(models).toHaveLength(1);
});
