import { describe, expect, it } from "bun:test";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, OptionsForApi } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { e2eApiKey, resolveApiKey } from "./oauth";
import { userMessage } from "./helpers/uai7";

// Resolve OAuth tokens at module level (async, runs before tests)
const oauthTokens = await Promise.all([
	resolveApiKey("anthropic"),
	resolveApiKey("github-copilot"),
	resolveApiKey("openai-codex"),
]);
const [anthropicOAuthToken, githubCopilotToken, openaiCodexToken] = oauthTokens;

async function testTokensOnAbort<TApi extends Api>(llm: Model<TApi>, options: OptionsForApi<TApi> = {}) {
	const context: Context = {
		messages: [userMessage("Write a long poem with 20 stanzas about the beauty of nature.", Date.now())],
	};

	const controller = new AbortController();
	const response = stream(llm, context, { ...options, signal: controller.signal });

	let abortFired = false;
	let text = "";
	for await (const event of response) {
		if (!abortFired && (event.type === "text_delta" || event.type === "thinking_delta")) {
			text += event.delta;
			if (text.length >= 1000) {
				abortFired = true;
				controller.abort();
			}
		}
	}

	const msg = await response.result();

	expect(msg.stopReason).toBe("aborted");

	// OpenAI providers, OpenAI Codex, and zai only send usage in the final chunk,
	// so when aborted they have no token stats Anthropic and Google send usage information early in the stream
	if (
		llm.api === "openai-completions" ||
		llm.api === "openai-responses" ||
		llm.api === "openai-codex-responses" ||
		llm.provider === "zai"
	) {
		expect(msg.usage.input).toBe(0);
		expect(msg.usage.output).toBe(0);
	} else {
		expect(msg.usage.input).toBeGreaterThan(0);
		expect(msg.usage.output).toBeGreaterThan(0);
		expect(msg.usage.cost.input).toBeGreaterThan(0);
		expect(msg.usage.cost.total).toBeGreaterThan(0);
	}
}

describe("Token Statistics on Abort", () => {
	const cases = [
		["google", "gemini-2.5-flash", e2eApiKey("GEMINI_API_KEY"), { thinking: { enabled: true } }],
		["openai", "gpt-4o-mini", e2eApiKey("OPENAI_API_KEY"), {}, "openai-completions"],
		["openai", "gpt-5-mini", e2eApiKey("OPENAI_API_KEY")],
		["anthropic", "claude-haiku-4-5-20251001", e2eApiKey("ANTHROPIC_API_KEY")],
		["xai", "grok-3-fast", e2eApiKey("XAI_API_KEY")],
		["groq", "openai/gpt-oss-20b", e2eApiKey("GROQ_API_KEY")],
		["cerebras", "gpt-oss-120b", e2eApiKey("CEREBRAS_API_KEY")],
		["zai", "glm-4.5-flash", e2eApiKey("ZAI_API_KEY")],
		["mistral", "devstral-medium-latest", e2eApiKey("MISTRAL_API_KEY")],
		["anthropic", "claude-haiku-4-5-20251001", anthropicOAuthToken, { apiKey: anthropicOAuthToken }],
		["github-copilot", "gpt-4o", githubCopilotToken, { apiKey: githubCopilotToken }],
		["github-copilot", "claude-sonnet-4", githubCopilotToken, { apiKey: githubCopilotToken }],
		["openai-codex", "gpt-5.2-codex", openaiCodexToken, { apiKey: openaiCodexToken }],
	] as const;
	for (const [provider, id, available, options, api] of cases) {
		it.skipIf(!available)(
			`${provider}/${id}${options && "apiKey" in options ? " (OAuth)" : ""} reports abort usage`,
			() => {
				const model = getBundledModel(provider, id);
				return testTokensOnAbort(api ? { ...model, api } : model, options);
			},
			{ retry: 3, timeout: 30_000 },
		);
	}
});
