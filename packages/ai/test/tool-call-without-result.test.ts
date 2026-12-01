import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { complete } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { e2eApiKey, resolveApiKey } from "./oauth";

const [anthropicOAuthToken, githubCopilotToken, openaiCodexToken] = await Promise.all([
	resolveApiKey("anthropic"),
	resolveApiKey("github-copilot"),
	resolveApiKey("openai-codex"),
]);

/** A follow-up user message that ignores a pending tool call must not 400 on the orphaned call. */
async function testToolCallWithoutResult(model: Model<Api>, apiKey?: string) {
	const options = apiKey ? { apiKey } : {};
	const context: Context = {
		systemPrompt: ["You are a helpful assistant. Use the calculate tool when asked to perform calculations."],
		messages: [
			{ role: "user", content: "Please calculate 25 * 18 using the calculate tool.", timestamp: Date.now() },
		],
		tools: [
			{
				name: "calculate",
				description: "Evaluate mathematical expressions",
				parameters: type({ expression: "string" }),
			},
		],
	};
	const first = await complete(model, context, options);
	expect(first.content.some(block => block.type === "toolCall")).toBe(true);

	context.messages.push(first, {
		role: "user",
		content: "Never mind, just tell me what is 2+2?",
		timestamp: Date.now(),
	});
	const second = await complete(model, context, options);
	expect(["stop", "toolUse"]).toContain(second.stopReason);
	expect(second.content.length).toBeGreaterThan(0);
}

const openaiCompletionsModel = (): Model<Api> => ({
	...(getBundledModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
	api: "openai-completions",
});

const cases: { name: string; enabled: unknown; model: () => Model<Api>; apiKey?: string }[] = [
	{ name: "Google", enabled: e2eApiKey("GEMINI_API_KEY"), model: () => getBundledModel("google", "gemini-2.5-flash") },
	{ name: "OpenAI Completions", enabled: e2eApiKey("OPENAI_API_KEY"), model: openaiCompletionsModel },
	{
		name: "OpenAI Responses",
		enabled: e2eApiKey("OPENAI_API_KEY"),
		model: () => getBundledModel("openai", "gpt-5-mini"),
	},
	{
		name: "Anthropic",
		enabled: e2eApiKey("ANTHROPIC_API_KEY"),
		model: () => getBundledModel("anthropic", "claude-haiku-4-5-20251001"),
	},
	{ name: "xAI", enabled: e2eApiKey("XAI_API_KEY"), model: () => getBundledModel("xai", "grok-3-fast") },
	{ name: "Groq", enabled: e2eApiKey("GROQ_API_KEY"), model: () => getBundledModel("groq", "openai/gpt-oss-20b") },
	{
		name: "Cerebras",
		enabled: e2eApiKey("CEREBRAS_API_KEY"),
		model: () => getBundledModel("cerebras", "gpt-oss-120b"),
	},
	{ name: "zAI", enabled: e2eApiKey("ZAI_API_KEY"), model: () => getBundledModel("zai", "glm-4.5-flash") },
	{
		name: "Mistral",
		enabled: e2eApiKey("MISTRAL_API_KEY"),
		model: () => getBundledModel("mistral", "devstral-medium-latest"),
	},
	{
		name: "Anthropic OAuth",
		enabled: anthropicOAuthToken,
		apiKey: anthropicOAuthToken,
		model: () => getBundledModel("anthropic", "claude-haiku-4-5-20251001"),
	},
	{
		name: "GitHub Copilot gpt-4o",
		enabled: githubCopilotToken,
		apiKey: githubCopilotToken,
		model: () => getBundledModel("github-copilot", "gpt-4o"),
	},
	{
		name: "GitHub Copilot claude-sonnet-4",
		enabled: githubCopilotToken,
		apiKey: githubCopilotToken,
		model: () => getBundledModel("github-copilot", "claude-sonnet-4"),
	},
	{
		name: "OpenAI Codex gpt-5.2-codex",
		enabled: openaiCodexToken,
		apiKey: openaiCodexToken,
		model: () => getBundledModel("openai-codex", "gpt-5.2-codex"),
	},
];

describe("Tool Call Without Result Tests", () => {
	for (const { name, enabled, model, apiKey } of cases) {
		it.skipIf(!enabled)(
			`${name}: filters out tool calls without corresponding tool results`,
			() => testToolCallWithoutResult(model(), apiKey),
			{ retry: 3, timeout: 30000 },
		);
	}
});
