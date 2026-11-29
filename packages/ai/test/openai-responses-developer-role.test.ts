import { expect, it } from "bun:test";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";

it.each([
	["openai", "https://my-proxy.example.com/v1", false],
	["github-copilot", "https://proxy.example.com/v1", false],
	["azure-openai", "https://my-resource.openai.azure.com/openai", true],
	["azure-openai", "https://models.inference.ai.azure.com/v1/chat/completions", true],
	["custom", "https://api.openai.com/v1/chat/completions", true],
	["custom", "http://localhost:8080/v1", false],
	["custom", "https://API.OPENAI.COM/v1", true],
	["custom", "https://azure.com/openai/deployments/my-model", true],
	["github-copilot", "https://api.enterprise.githubcopilot.com", true],
	["github-copilot", "https://copilot-api.mycompany.com", true],
] as const)("supportsDeveloperRole for %s at %s is %p", (provider, baseUrl, expected) => {
	const { compat } = resolveModelPolicy({
		id: "test-model",
		name: "Test Model",
		api: "openai-responses",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
	expect(compat.supportsDeveloperRole).toBe(expected);
});
