import { expect, test } from "bun:test";
import type { SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { bedrockTestModel, BEDROCK_TEST_CONTEXT } from "./helpers/bedrock-stream";
import { simplePayload } from "./helpers/uai4";

type Payload = {
	inferenceConfig?: { maxTokens?: number };
	additionalModelRequestFields?: { thinking?: { type?: string }; reasoning?: unknown };
};
const efforts = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const budget = bedrockTestModel({
	id: "anthropic.claude-sonnet-4-5-v1",
	reasoning: true,
	maxTokens: 64_000,
	thinking: { mode: "budget", efforts },
});
const adaptive = bedrockTestModel({
	id: "anthropic.claude-opus-4-7",
	reasoning: true,
	maxTokens: 64_000,
	thinking: { mode: "anthropic-adaptive", efforts: [...efforts, Effort.XHigh] },
});
const options = { maxTokens: 32, reasoning: Effort.Medium };

const cases: [string, typeof budget, SimpleStreamOptions][] = [
	["disableReasoning", budget, { disableReasoning: true }],
	["forceReasoningOff", budget, { forceReasoningOff: true }],
	["adaptive thinking off", adaptive, { reasoning: Effort.High, disableReasoning: true }],
];
test.each(cases)("keeps the caller output cap and omits reasoning for %s", async (_case, model, flags) => {
	const payload = await simplePayload<Payload>(model, BEDROCK_TEST_CONTEXT, { ...options, ...flags });
	expect(payload.inferenceConfig?.maxTokens).toBe(32);
	expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
	expect(payload.additionalModelRequestFields?.reasoning).toBeUndefined();
});

test("requested budget reasoning can inflate the cap when not disabled", async () => {
	const payload = await simplePayload<Payload>(budget, BEDROCK_TEST_CONTEXT, options);
	expect(payload.additionalModelRequestFields?.thinking).toMatchObject({ type: "enabled" });
	expect(payload.inferenceConfig?.maxTokens).toBeGreaterThan(32);
});
