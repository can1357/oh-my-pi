import { describe, expect, test } from "bun:test";
import { withEndpointDescription } from "@oh-my-pi/pi-catalog/provider-models/advertised-reasoning";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { toInputCapabilities } from "@oh-my-pi/pi-catalog/utils";

describe("listed input types", () => {
	test("a vendor mapper reads text and image, never audio", () => {
		expect(toInputCapabilities(["text", "image", "audio"])).toEqual(["text", "image"]);
		expect(toInputCapabilities(["audio"])).toEqual(["text"]);
	});

	test("an endpoint's own description keeps the audio input it lists", () => {
		const row = {
			id: "gpt-audio",
			name: "gpt-audio",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://gateway.example/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		} as ModelSpec<"openai-completions">;
		const described = withEndpointDescription({ input_modalities: ["text", "audio"] }, row);
		expect(described.endpointDescription?.input).toEqual(["text", "audio"]);
	});
});
