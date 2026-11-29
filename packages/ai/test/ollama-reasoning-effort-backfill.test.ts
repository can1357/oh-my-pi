import { expect, it } from "bun:test";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel, getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { inspectPayload, modelFixture, userContext } from "./helpers/uai9";

it("resolves Ollama's provider ladder and sends native max on the wire", async () => {
	// Ollama's provider policy owns the low/medium/high/max wire vocabulary,
	// so requests at the top tier serialize `max` verbatim.
	const model = modelFixture({
		id: "gemma4:e4b",
		api: "openai-responses",
		provider: "ollama",
		baseUrl: "http://127.0.0.1:11434/v1",
		reasoning: true,
		contextWindow: 128_000,
	});

	// The stale `minimal` tier is gone; selecting it clamps to the floor.
	expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.Max]);
	expect(clampThinkingLevelForModel(model, Effort.Minimal)).toBe(Effort.Low);

	const { payload } = await inspectPayload<{ reasoning: unknown }>(observer =>
		streamOpenAIResponses(model, userContext("hi"), {
			...observer,
			apiKey: "test-key",
			reasoning: "max",
			reasoningSummary: "auto",
		}),
	);
	expect(payload.reasoning).toEqual({ effort: "max", summary: "auto" });
});
