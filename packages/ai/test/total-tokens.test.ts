import { describe, expect, it } from "bun:test";
import { complete } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, Usage } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { e2eApiKey, resolveApiKey } from "./oauth";

// Resolve OAuth tokens at module level (async, runs before tests)
const [anthropicOAuthToken, githubCopilotToken, openaiCodexToken] = await Promise.all([
	resolveApiKey("anthropic"),
	resolveApiKey("github-copilot"),
	resolveApiKey("openai-codex"),
]);

// Generate a long system prompt to trigger caching (>2k bytes for most providers)
const LONG_SYSTEM_PROMPT = `You are a helpful assistant. Be concise in your responses.

Here is some additional context that makes this system prompt long enough to trigger caching:

${Array(50)
	.fill(
		"Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris.",
	)
	.join("\n\n")}

Remember: Always be helpful and concise.`;

async function testTotalTokensWithCache<TApi extends Api>(
	llm: Model<TApi>,
	apiKey?: string,
): Promise<{ first: Usage; second: Usage }> {
	// First request - no cache
	const context1: Context = {
		systemPrompt: [LONG_SYSTEM_PROMPT],
		messages: [
			{
				role: "user",
				content: "What is 2 + 2? Reply with just the number.",
				timestamp: Date.now(),
			},
		],
	};

	const response1 = await complete(llm, context1, { apiKey });
	expect(response1.stopReason).toBe("stop");

	// Second request - should trigger cache read (same system prompt, add conversation)
	const context2: Context = {
		systemPrompt: [LONG_SYSTEM_PROMPT],
		messages: [
			...context1.messages,
			response1, // Include previous assistant response
			{
				role: "user",
				content: "What is 3 + 3? Reply with just the number.",
				timestamp: Date.now(),
			},
		],
	};

	const response2 = await complete(llm, context2, { apiKey });
	expect(response2.stopReason).toBe("stop");

	return { first: response1.usage, second: response2.usage };
}

const cases = [
	["anthropic", "claude-haiku-4-5-20251001", "ANTHROPIC_API_KEY"],
	["openai", "gpt-4o-mini", "OPENAI_API_KEY"],
	["openai", "gpt-4o", "OPENAI_API_KEY"],
	["google", "gemini-2.0-flash", "GEMINI_API_KEY"],
	["xai", "grok-3-fast", "XAI_API_KEY"],
	["groq", "openai/gpt-oss-120b", "GROQ_API_KEY"],
	["cerebras", "gpt-oss-120b", "CEREBRAS_API_KEY"],
	["zai", "glm-4.5-flash", "ZAI_API_KEY"],
	["mistral", "devstral-medium-latest", "MISTRAL_API_KEY"],
	["openrouter", "anthropic/claude-sonnet-4.6", "OPENROUTER_API_KEY"],
	["openrouter", "deepseek/deepseek-chat", "OPENROUTER_API_KEY"],
	["openrouter", "mistralai/mistral-small-3.1-24b-instruct", "OPENROUTER_API_KEY"],
	["openrouter", "google/gemini-2.5-flash", "OPENROUTER_API_KEY"],
	["openrouter", "meta-llama/llama-4-maverick", "OPENROUTER_API_KEY"],
] as const;

function checkTotalTokens(label: string, enabled: boolean, model: () => Model<Api>, apiKey?: string) {
	it.skipIf(!enabled)(
		label,
		async () => {
			const llm = model();
			const { first, second } = await testTotalTokensWithCache(llm, apiKey);
			for (const usage of [first, second]) {
				expect(usage.totalTokens).toBe(usage.input + usage.output + usage.cacheRead + usage.cacheWrite);
			}
			if (llm.provider === "anthropic") {
				expect(second.cacheRead + second.cacheWrite + first.cacheWrite).toBeGreaterThan(0);
			}
		},
		{ retry: 3, timeout: 60000 },
	);
}

describe("totalTokens equals the sum of usage components", () => {
	for (const [provider, id, key] of cases) {
		checkTotalTokens(
			`${provider}/${id}`,
			!!e2eApiKey(key),
			() => {
				const llm = getBundledModel(provider, id);
				return provider === "openai" && id === "gpt-4o-mini" ? { ...llm, api: "openai-completions" } : llm;
			},
			provider === "openai" || provider === "google" ? undefined : Bun.env[key],
		);
	}

	const oauth = [
		["anthropic", "claude-sonnet-4-5-20250929", anthropicOAuthToken],
		["github-copilot", "gpt-4o", githubCopilotToken],
		["github-copilot", "claude-sonnet-4", githubCopilotToken],
		["openai-codex", "gpt-5.2-codex", openaiCodexToken],
	] as const;
	for (const [provider, id, token] of oauth) {
		checkTotalTokens(`${provider}/${id} (OAuth)`, !!token, () => getBundledModel(provider, id), token);
	}
});
