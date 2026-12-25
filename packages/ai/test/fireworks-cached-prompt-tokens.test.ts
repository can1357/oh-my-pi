import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { captureFetch, completionsChunks } from "./helpers/sse-capture";
import { userMessage } from "./helpers/uai7";

const fireworks: Model<"openai-completions"> = buildModel({
	id: "accounts/fireworks/models/kimi-k3",
	name: "Kimi K3",
	api: "openai-completions",
	provider: "fireworks",
	baseUrl: "https://api.fireworks.ai/inference/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 262_144,
	maxTokens: 16_384,
});

describe("Fireworks cached prompt tokens", () => {
	// Fireworks reports cache hits in the `fireworks-cached-prompt-tokens` response header
	// (https://docs.fireworks.ai/guides/prompt-caching); the body wins when it reports them.
	it.each([
		["header only", undefined, 7, 4],
		["body 0 over the header", 0, 0, 11],
		["body 8 over the header", 8, 8, 3],
	] as const)("reads cached prompt tokens with %s", async (_case, cached, cacheRead, input) => {
		const chunks = completionsChunks("OK", fireworks.id);
		if (cached !== undefined) {
			const terminal = JSON.parse(chunks[1]) as { usage: Record<string, unknown> };
			terminal.usage.prompt_tokens_details = { cached_tokens: cached };
			chunks[1] = JSON.stringify(terminal);
		}
		const result = await streamOpenAICompletions(
			fireworks,
			{ messages: [userMessage("hi", 1)] },
			{ apiKey: "fw-test", fetch: captureFetch([], chunks, { "fireworks-cached-prompt-tokens": "7" }) },
		).result();
		expect(result.usage).toMatchObject({ cacheRead, input, output: 3, totalTokens: 14 });
	});
});
