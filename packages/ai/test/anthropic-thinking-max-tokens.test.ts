import { testModel } from "./helpers/uai2";
import { describe, expect, it } from "bun:test";
import { ANTHROPIC_THINKING, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { simplePayload } from "./helpers/uai4";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

const context: Context = {
	systemPrompt: ["Summarize the conversation."],
	messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
};

function anthropicModel(id: string, maxTokens: number): Model<"anthropic-messages"> {
	return testModel("anthropic-messages", "anthropic", id, {
		baseUrl: "https://api.anthropic.com",
		contextWindow: 1_000_000,
		maxTokens,
	});
}

interface WirePayload {
	max_tokens?: number;
	thinking?: { type?: string; budget_tokens?: number };
}

/** The request `streamSimple` puts on the wire; the endpoint answers 400 so nothing streams. */
async function wirePayload(
	model: Model<"anthropic-messages">,
	options: { maxTokens?: number; reasoning: Effort },
): Promise<WirePayload> {
	let payload: WirePayload | undefined;
	const fetch: FetchImpl = async (_url, init) => {
		payload = JSON.parse(init?.body as string) as WirePayload;
		return new Response("{}", { status: 400 });
	};
	await streamSimple(model, context, { apiKey: "test-key", fetch, ...options }).result();
	if (!payload) throw new Error("streamSimple sent no request");
	return payload;
}

describe("Anthropic thinking leaves a capped request its output budget", () => {
	// Compaction needs its requested answer room in addition to the thinking budget.
	it.each([
		["adaptive", "claude-opus-5-5", 128_000, 13_107, Effort.Max, 13_107 + ANTHROPIC_THINKING.max],
		["interleaved", "claude-sonnet-4-5", 64_000, 13_107, Effort.High, 13_107 + ANTHROPIC_THINKING.high],
		["minimum thinking won't fit", "claude-sonnet-4-5", 5_000, 3_000, Effort.High, 3_000],
		["capped at the model ceiling", "claude-opus-5-5", 32_000, 13_107, Effort.Max, 32_000],
		["uncapped at the model ceiling", "claude-opus-5-5", 128_000, undefined, Effort.Max, 128_000],
	] as const)("preserves answer tokens on the %s path", async (path, id, ceiling, maxTokens, reasoning, wireMax) => {
		const payload = await wirePayload(anthropicModel(id, ceiling), { maxTokens, reasoning });
		expect(payload.max_tokens).toBe(wireMax);
		if (path === "adaptive") expect(payload.thinking?.type).toBe("adaptive");
		if (path === "interleaved")
			expect(payload.thinking).toMatchObject({ type: "enabled", budget_tokens: ANTHROPIC_THINKING.high });
		if (path === "minimum thinking won't fit") expect(payload.thinking?.type).not.toBe("enabled");
	});

	it("adds the thinking budget to a capped adaptive request on Bedrock", async () => {
		// Bedrock-hosted adaptive Claude shares maxTokens with thinking the same way.
		const model = testModel("bedrock-converse-stream", "amazon-bedrock", "anthropic.claude-opus-4-7", {
			name: "Claude Opus 4.7",
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			maxTokens: 64_000,
			thinking: { mode: "anthropic-adaptive", efforts: [Effort.Low, Effort.Medium, Effort.High] },
		});
		const payload = await simplePayload<{ inferenceConfig?: { maxTokens?: number } }>(model, context, {
			maxTokens: 13_107,
			reasoning: Effort.High,
		});
		expect(payload.inferenceConfig?.maxTokens).toBe(13_107 + 16_384);
	});
});
