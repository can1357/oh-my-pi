import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { inspectPayload, modelFixture, userContext } from "./helpers/uai9";

interface CapturedPayload {
	reasoning?: { effort?: string; enabled?: boolean };
	reasoning_effort?: string;
}

type RouteApi = "openai-completions" | "openrouter";

const context = userContext("hello");

function fixture<TApi extends RouteApi>(api: TApi, provider: string, baseUrl: string, id: string): Model<TApi> {
	return modelFixture<TApi>({
		id,
		api,
		provider,
		baseUrl,
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High],
		},
		contextWindow: 400_000,
		maxTokens: 128_000,
	});
}

async function capturePayload(model: Model<RouteApi>, options: SimpleStreamOptions) {
	const { payload } = await inspectPayload<CapturedPayload>(observer =>
		streamSimple(model, context, { ...options, ...observer, apiKey: "test-key" }),
	);
	return payload;
}

const chatCompletions = fixture("openai-completions", "openai", "https://api.openai.com/v1", "gpt-5.1");
const openRouter = fixture("openrouter", "openrouter", "https://openrouter.ai/api/v1", "openai/gpt-5.1");

describe("OpenAI route reasoning disablement", () => {
	it("drops reasoning effort on a forced-off chat-completions request", async () => {
		const active = await capturePayload(chatCompletions, { reasoning: Effort.Medium });
		expect(active.reasoning_effort).toBe(Effort.Medium);

		// `OpenAICompletionsOptions` has no forceReasoningOff field, so the mapping
		// folds it into disableReasoning — otherwise a forced-off side turn still
		// pays for reasoning.
		const forcedOff = await capturePayload(chatCompletions, { reasoning: Effort.Medium, forceReasoningOff: true });
		expect(forcedOff.reasoning_effort).toBeUndefined();
	});

	it("sends effort none for a forced-off OpenRouter responses request", async () => {
		const active = await capturePayload(openRouter, { reasoning: Effort.Medium });
		expect(active.reasoning?.effort).toBe(Effort.Medium);

		const forcedOff = await capturePayload(openRouter, { reasoning: Effort.Medium, forceReasoningOff: true });
		expect(forcedOff.reasoning).toEqual({ effort: "none" });
	});
});
