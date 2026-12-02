import { expect, test } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { ollamaCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/ollama";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { modelSpec, ollamaChat, ollamaHost } from "./helpers/tcatalog2";

const cloudModel: Model<"ollama-chat"> = {
	...modelSpec("deepseek-v4-flash", "ollama-chat", "ollama-cloud", {
		baseUrl: "https://ollama.com",
		contextWindow: 128_000,
		maxTokens: 8_192,
	}),
	reasoning: true,
	identity: { class: "deepseek" },
	compat: { stripThinkingHistory: true },
};
const context = { messages: [{ role: "user" as const, content: "Reply ok", timestamp: Date.now() }] };

test.each([
	// No unsafe cross-provider maxTokens inheritance.
	["kimi-k2.5", undefined, 128_000, 8_192],
	// Ollama Cloud rejects output budgets above 65536, so a 1M window must not surface as max output (#7266).
	["deepseek-v4-flash:0731", { "deepseek.context_length": 1_048_576 }, 1_048_576, 65_536],
	// A capped model whose window is below the ceiling caps by the window.
	["deepseek-v4-flash:mini", { "deepseek.context_length": 32_768 }, 32_768, 32_768],
	["deepseek-v4-flash", { "deepseek4.context_length": 1_048_576 }, 1_048_576, 65_536],
])(
	"ollama-cloud discovery of %s resolves its window and output cap",
	async (id, modelInfo, contextWindow, maxTokens) => {
		const host = ollamaHost([id], () => ({ capabilities: ["completion"], model_info: modelInfo }));
		const models = await ollamaCloudModelManagerOptions({
			apiKey: "cloud-test-key",
			fetch: host.fetch,
		}).fetchDynamicModels?.();
		expect(models?.find(model => model.id === id)).toMatchObject({
			provider: "ollama-cloud",
			contextWindow,
			maxTokens,
			// Discovered cloud rows always omit max output tokens.
			omitMaxOutputTokens: true,
		});
	},
);

test.each([
	[
		"omits num_predict when the model opts out of max output tokens",
		{ ...cloudModel, omitMaxOutputTokens: true },
		{ maxTokens: 384_000 },
		undefined,
	],
	// A stale cached row (or a user override) carrying `maxTokens: 1048576` without the opt-out:
	// Ollama Cloud 400s above 65536, so the wire layer clamps (#3392).
	[
		"clamps num_predict at the Ollama Cloud cap (#3392)",
		{ ...cloudModel, contextWindow: 524_288, maxTokens: 1_048_576 },
		{},
		65_536,
	],
	// The clamp is scoped to `ollama-cloud`: a local host keeps its own output-token semantics.
	[
		"does not clamp num_predict for self-hosted ollama (#3392)",
		{
			...cloudModel,
			provider: "ollama",
			baseUrl: "http://127.0.0.1:11434",
			reasoning: false,
			contextWindow: 131_072,
			maxTokens: 131_072,
		},
		{},
		131_072,
	],
] as const)("ollama-chat %s", async (_label, model, options, numPredict) => {
	const chat = ollamaChat();
	await streamSimple(model as Model<"ollama-chat">, context, {
		apiKey: "key",
		fetch: chat.fetch,
		...options,
	}).result();
	const sent = chat.body()?.options as { num_predict?: number } | undefined;
	expect(sent?.num_predict).toBe(numPredict);
	if (numPredict === undefined) expect(chat.body()).not.toHaveProperty("options");
});

test("ollama-chat sends think false when reasoning is disabled", async () => {
	const chat = ollamaChat();
	await streamSimple(cloudModel, context, {
		apiKey: "cloud-test-key",
		fetch: chat.fetch,
		disableReasoning: true,
	}).result();
	expect(chat.body()?.think).toBe(false);
});

test("ollama-chat surfaces HTTP 400 response bodies", async () => {
	const response = await streamSimple(cloudModel, context, {
		apiKey: "cloud-test-key",
		fetch: async () =>
			Response.json(
				{ error: { message: "num_predict exceeds model cap", type: "invalid_request" } },
				{ status: 400 },
			),
	}).result();
	expect(response.stopReason).toBe("error");
	expect(response.errorStatus).toBe(400);
	expect(response.errorMessage).toContain("HTTP 400 from https://ollama.com/api/chat");
	expect(response.errorMessage).toContain("num_predict exceeds model cap");
});
