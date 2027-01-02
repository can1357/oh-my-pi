import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { promptCacheRefresh } from "@oh-my-pi/pi-catalog/compat/prompt-cache-refresh";
import { spec } from "./helpers/ucatalog2";

test("prompt-cache refresh method per endpoint", () => {
	const anthropic = buildModel(
		spec("anthropic-messages", "anthropic", "claude-sonnet-5", {
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
		}),
	);
	const bedrock = buildModel(
		spec("bedrock-converse-stream", "amazon-bedrock", "eu.anthropic.claude-opus-5-5", {
			baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com",
			reasoning: true,
		}),
	);
	const openrouter = buildModel(
		spec("openai-completions", "openrouter", "anthropic/claude-sonnet-5", {
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
		}),
	);
	expect(promptCacheRefresh(anthropic)).toBe("prewarm");
	expect(promptCacheRefresh({ ...anthropic, baseUrl: "https://claude-proxy.example" })).toBeUndefined();
	expect(promptCacheRefresh(bedrock)).toBe("replay");
	expect(promptCacheRefresh(openrouter)).toBeUndefined();

	// Only Messages has a request that refreshes without generating.
	const stencil = (api: "anthropic-messages" | "openai-completions") =>
		promptCacheRefresh(
			buildModel(
				spec(api, "stencil", "anthropic/claude-opus-5-6", { baseUrl: "https://cloud.stencil.so", reasoning: true }),
			),
		);
	expect(stencil("anthropic-messages")).toBe("prewarm");
	expect(stencil("openai-completions")).toBeUndefined();
});

test("github-copilot anthropic-messages models prewarm, openai-wire models do not", () => {
	const copilotAnthropic = buildModel(
		spec("anthropic-messages", "github-copilot", "claude-sonnet-5", {
			baseUrl: "https://api.githubcopilot.com",
			reasoning: true,
		}),
	);
	const copilotOpenAi = buildModel(
		spec("openai-responses", "github-copilot", "gpt-6.1-sol", {
			baseUrl: "https://api.githubcopilot.com",
			reasoning: true,
		}),
	);
	expect(promptCacheRefresh(copilotAnthropic)).toBe("prewarm");
	expect(promptCacheRefresh(copilotOpenAi)).toBeUndefined();
});
