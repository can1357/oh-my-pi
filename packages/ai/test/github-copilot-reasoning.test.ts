import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const testContext: Context = { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] };

/** Starts an already-aborted request and resolves with the payload it would have sent. */
function capturePayload(start: (onPayload: (payload: unknown) => void, signal: AbortSignal) => void) {
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	start(payload => resolve(payload as Record<string, unknown>), AbortSignal.abort());
	return promise;
}

const options = { apiKey: "ghu_test_copilot_token", reasoning: Effort.High };

describe("GitHub Copilot reasoning request construction", () => {
	it("keeps reasoning controls for GPT-5.2 responses requests", async () => {
		const model = getBundledModel("github-copilot", "gpt-5.2") as Model<"openai-responses">;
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
});
