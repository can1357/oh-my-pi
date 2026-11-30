import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { githubCopilotModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

const testContext: Context = { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] };

/** Starts an already-aborted request and resolves with the payload it would have sent. */
function capturePayload(start: (onPayload: (payload: unknown) => void, signal: AbortSignal) => void) {
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	start(payload => resolve(payload as Record<string, unknown>), AbortSignal.abort());
	return promise;
}

const options = { apiKey: "ghu_test_copilot_token", reasoning: Effort.High };

describe("GitHub Copilot reasoning request construction", () => {
	it("keeps reasoning controls for GPT-5.4 responses requests", async () => {
		const model = getBundledModel("github-copilot", "gpt-5.4") as Model<"openai-responses">;
		const payload = await capturePayload((onPayload, signal) =>
			streamOpenAIResponses(model, testContext, { ...options, signal, onPayload }),
		);
		expect(payload.include).toContain("reasoning.encrypted_content");
		expect(payload.reasoning).toEqual({ effort: "high", summary: "auto" });
	});

	it("keeps thinking controls for Claude Opus 4.6 anthropic requests", async () => {
		const model = getBundledModel("github-copilot", "claude-opus-4.6") as Model<"anthropic-messages">;
		const payload = await capturePayload((onPayload, signal) =>
			streamAnthropic(model, testContext, { ...options, isOAuth: false, thinkingEnabled: true, signal, onPayload }),
		);
		expect(payload.thinking).toEqual({ type: "adaptive" });
		expect(payload.output_config).toEqual({ effort: "high" });
		// The Copilot proxy strips betas and demotes thinking to text, so `context_management` must not be sent (#3288).
		expect(payload.context_management).toBeUndefined();
	});

	it("sends Gemini 4 Neon every reasoning_effort Copilot lists, xhigh included (#21084)", async () => {
		// Built the way the runtime does: Copilot `/models` discovery, then `buildModel`.
		const data = ["gemini-4-neon", "gemini-4-argon"].map(id => ({
			id,
			name: id,
			capabilities: {
				type: "chat",
				supports: { vision: true },
				limits: { max_context_window_tokens: 1_048_576, max_output_tokens: 65_536, max_prompt_tokens: 983_040 },
			},
		}));
		const discovery = githubCopilotModelManagerOptions({
			apiKey: options.apiKey,
			fetch: async () => Response.json({ data }),
		});
		const specs = (await discovery.fetchDynamicModels?.()) ?? [];
		const sent = async (id: string, reasoning: Effort) => {
			const spec = specs.find(row => row.id === id);
			if (!spec) throw new Error(`discovery returned no ${id} row`);
			const model = buildModel(spec) as Model<"openai-completions">;
			const payload = await capturePayload((onPayload, signal) =>
				streamOpenAICompletions(model, testContext, { ...options, reasoning, signal, onPayload }),
			);
			return payload.reasoning_effort;
		};
		for (const effort of [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]) {
			expect(await sent("gemini-4-neon", effort)).toBe(effort);
		}
		// Copilot answers 400 to an effort a model does not list; unprobed Gemini rows stay off the wire.
		expect(await sent("gemini-4-argon", Effort.High)).toBeUndefined();
	});
});
