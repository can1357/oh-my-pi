import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { streamSimple } from "../src/stream";
import { inspectPayload, modelFixture, userContext } from "./helpers/uai9";

// Bedrock hosts the GPT-5.x SKUs behind OpenAI's own request schema. It rejects
// the Anthropic budget block with HTTP 400 `unknown_parameter: 'thinking'` and
// takes `reasoning.effort` instead, so the Converse provider has to switch wire
// shapes on the catalog's thinking mode rather than assuming Anthropic.

const OPENAI_LADDER = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max] as const;

function bedrockModel(id: string, thinking: Model<"bedrock-converse-stream">["thinking"]) {
	return modelFixture({
		id,
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		reasoning: true,
		contextWindow: 1_050_000,
		maxTokens: 128_000,
		thinking,
	});
}

async function payloadFor(model: Model<"bedrock-converse-stream">, reasoning: Effort) {
	const { payload } = await inspectPayload<{
		additionalModelRequestFields?: Record<string, unknown>;
		inferenceConfig?: { maxTokens?: number };
	}>(observer =>
		streamSimple(model, userContext("hi"), {
			...observer,
			providerOptions: { bearerToken: "test-token" },
			reasoning,
			maxTokens: 16,
		}),
	);
	return payload;
}

describe("Bedrock OpenAI-schema reasoning", () => {
	test("sends reasoning.effort and never the Anthropic thinking block", async () => {
		const model = bedrockModel("global.openai.gpt-5.6-luna", { mode: "effort", efforts: OPENAI_LADDER });
		const payload = await payloadFor(model, Effort.Max);

		expect(payload.additionalModelRequestFields).toEqual({ reasoning: { effort: "max" } });
		expect(payload.inferenceConfig?.maxTokens).toBe(16);
	});

	test("keeps the budget block for Anthropic models on the same API", async () => {
		const model = bedrockModel("us.anthropic.claude-sonnet-4-5-20250929", {
			mode: "budget",
			efforts: [Effort.Low, Effort.Medium, Effort.High],
		});
		const payload = await payloadFor(model, Effort.High);

		expect(payload.additionalModelRequestFields).toMatchObject({
			thinking: { type: "enabled", budget_tokens: 16384 },
		});
	});

	test.each(["global.moonshotai.kimi-k3", "us.moonshotai.kimi-k3"])(
		"sends reasoning.effort for the bundled %s inference profile",
		async id => {
			// The `global.`/`us.` profile prefixes kept these rows out of the Kimi class, so
			// they fell back to the Anthropic budget block; an exact KDL rule fixes the ladder.
			const model = getBundledModel<"bedrock-converse-stream">("amazon-bedrock", id);
			expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
			for (const effort of [Effort.High, Effort.Max]) {
				const payload = await payloadFor(model, effort);
				expect(payload.additionalModelRequestFields).toEqual({ reasoning: { effort } });
			}
		},
	);

	test.each(["global.moonshotai.kimi-k3.1", "us.moonshotai.kimi-k3.1"])(
		"exposes the documented K3.1 efforts and sends them for the %s inference profile",
		async id => {
			const model = bedrockModel(id, undefined);
			expect(model.thinking).toMatchObject({
				mode: "effort",
				efforts: OPENAI_LADDER,
				defaultLevel: Effort.Max,
				requiresEffort: true,
			});
			for (const effort of [Effort.XHigh, Effort.Max]) {
				const payload = await payloadFor(model, effort);
				expect(payload.additionalModelRequestFields).toEqual({ reasoning: { effort } });
			}
		},
	);

	// The `*k3.2-flash` taxonomy override classes these ids as Kimi, unlike the K3 and
	// K3.1 profiles, so class and host rules both apply: they once tied on
	// `stream-revision` and the model failed to build (#25383).
	test.each(["global.moonshotai.kimi-k3.2-flash", "us.moonshotai.kimi-k3.2-flash"])(
		"builds %s and sends every documented effort unmapped",
		async id => {
			const model = bedrockModel(id, undefined);
			expect(model.thinking?.efforts).toEqual([...OPENAI_LADDER]);
			for (const effort of OPENAI_LADDER) {
				const payload = await payloadFor(model, effort);
				expect(payload.additionalModelRequestFields).toEqual({ reasoning: { effort } });
			}
		},
	);

	test.each(["global.moonshotai.kimi-k3.1-pro", "us.moonshotai.kimi-k3.1-pro-highspeed"])(
		"builds %s although the Kimi class and Bedrock both set stream-revision",
		id => {
			expect(bedrockModel(id, undefined).compat.streamRevision).toBe("possible");
		},
	);
});
