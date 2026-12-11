import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { complete } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { e2eApiKey, resolveApiKey } from "./oauth";

const [anthropicOAuth, copilotOAuth, codexOAuth] = await Promise.all([
	resolveApiKey("anthropic"),
	resolveApiKey("github-copilot"),
	resolveApiKey("openai-codex"),
]);

async function verifyToolResult(model: Model, text: string, apiKey?: string) {
	const timestamp = Date.now();
	const tool = { name: "test_tool", description: "A test tool", parameters: type({}) };
	const context: Context = {
		systemPrompt: ["You are a helpful assistant."],
		tools: [tool],
		messages: [
			{ role: "user", content: "Use the test tool", timestamp },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "test_1", name: tool.name, arguments: {} }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp,
			},
			{
				role: "toolResult",
				toolCallId: "test_1",
				toolName: tool.name,
				content: [{ type: "text", text }],
				isError: false,
				timestamp,
			},
			{ role: "user", content: "Summarize the tool result briefly.", timestamp },
		],
	};
	const result = await complete(model, context, { apiKey });
	expect(result.stopReason).not.toBe("error");
	expect(result.errorMessage).toBeFalsy();
	expect(result.content.some(block => block.type === "text")).toBe(true);
}

const providers = [
	["google", "gemini-2.5-flash", e2eApiKey("GEMINI_API_KEY")],
	["openai", "gpt-4o-mini", e2eApiKey("OPENAI_API_KEY")],
	["openai", "gpt-5-mini", e2eApiKey("OPENAI_API_KEY")],
	["anthropic", "claude-haiku-4-5-20251001", e2eApiKey("ANTHROPIC_API_KEY")],
	["anthropic", "claude-haiku-4-5-20251001", anthropicOAuth, " (OAuth)"],
	["github-copilot", "gpt-4o", copilotOAuth, " (OAuth)"],
	["github-copilot", "claude-sonnet-4", copilotOAuth, " (OAuth)"],
	["xai", "grok-3", e2eApiKey("XAI_API_KEY")],
	["groq", "openai/gpt-oss-20b", e2eApiKey("GROQ_API_KEY")],
	["cerebras", "gpt-oss-120b", e2eApiKey("CEREBRAS_API_KEY")],
	["zai", "glm-4.5-air", e2eApiKey("ZAI_API_KEY")],
	["mistral", "devstral-medium-latest", e2eApiKey("MISTRAL_API_KEY")],
	["openai-codex", "gpt-5.2-codex", codexOAuth, " (OAuth)"],
] as const;

const toolResults = [
	["preserves a valid surrogate pair", '{"comments":[{"text":"Bin grad äußerst eventuninformiert 🙈"}]}'],
	["sanitizes an unpaired high surrogate", `Broken emoji: ${String.fromCharCode(0xd83d)} in a result`],
] as const;

for (const [provider, id, key, suffix = ""] of providers) {
	describe(`${provider}/${id}${suffix} Unicode tool results`, () => {
		for (const [name, text] of toolResults) {
			it.skipIf(!key)(name, () => verifyToolResult(getBundledModel(provider, id), text, key), {
				retry: 3,
				timeout: 30_000,
			});
		}
	});
}
