import { expect, it } from "bun:test";
import { type BedrockOptions, streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { bedrockTestModel, BEDROCK_TEST_CONTEXT } from "./helpers/bedrock-stream";
import { capturePayload } from "./helpers/uai8";

type Payload = {
	additionalModelRequestFields?: { thinking?: { type?: string; display?: string; budget_tokens?: number } };
};
const efforts = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const adaptive = { mode: "anthropic-adaptive", efforts: [...efforts, Effort.XHigh] } as const;

async function thinking(
	id: string,
	spec: NonNullable<Model<"bedrock-converse-stream">["thinking"]>,
	thinkingDisplay?: BedrockOptions["thinkingDisplay"],
) {
	const model = bedrockTestModel({ id, reasoning: true, thinking: spec });
	const payload: Payload = await capturePayload(streamBedrock, model, BEDROCK_TEST_CONTEXT, {
		bearerToken: "test-token",
		reasoning: Effort.High,
		thinkingDisplay,
	});
	return payload.additionalModelRequestFields?.thinking;
}

it.each([
	["anthropic.claude-opus-4-7", undefined, "summarized"],
	["global.anthropic.claude-fable-5", undefined, "summarized"],
	["global.anthropic.claude-mythos-5", undefined, "summarized"],
	["eu.anthropic.claude-opus-4-7", "omitted", "omitted"],
	["global.anthropic.claude-opus-4-6-v1", undefined, undefined],
] as const)("chooses adaptive thinking display for %s with override %s", async (id, override, expected) => {
	const result = await thinking(id, adaptive, override);
	expect(result?.type).toBe("adaptive");
	expect(result?.display).toBe(expected);
});

it("summarizes budget-based thinking without dropping the token budget", async () => {
	const result = await thinking("us.anthropic.claude-haiku-4-5-20251001-v1:0", { mode: "budget", efforts });
	expect(result).toMatchObject({ type: "enabled", display: "summarized" });
	expect(typeof result?.budget_tokens).toBe("number");
});
