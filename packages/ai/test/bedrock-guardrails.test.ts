import { expect, it } from "bun:test";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { bedrockEvent, bedrockTestModel, BEDROCK_TEST_CONTEXT } from "./helpers/bedrock-stream";
import { simplePayload } from "./helpers/uai4";
import { capturePayload } from "./helpers/uai8";

interface Payload {
	guardrailConfig?: { guardrailIdentifier: string; guardrailVersion: string; trace?: string };
}
const model = bedrockTestModel({ id: "openai.gpt-oss-20b-1:0" });
const bearerToken = "test-token";
const options = {
	guardrailIdentifier: "arn:aws:bedrock:eu-west-1:123456789012:guardrail/abcd1234",
	guardrailVersion: "7",
	guardrailTrace: "enabled_full",
} as const;

it.each([
	["streamBedrock", () => capturePayload(streamBedrock, model, BEDROCK_TEST_CONTEXT, { ...options, bearerToken })],
	[
		"streamSimple",
		() => simplePayload<Payload>(model, BEDROCK_TEST_CONTEXT, { ...options, providerOptions: { bearerToken } }),
	],
] as const)("sends configured guardrails on the Converse payload through %s", async (_stream, send) => {
	const payload = (await send()) as Payload;
	expect(payload.guardrailConfig).toEqual({
		guardrailIdentifier: options.guardrailIdentifier,
		guardrailVersion: "7",
		trace: "enabled_full",
	});
});

it("defaults the guardrail version to DRAFT", async () => {
	const payload: Payload = await capturePayload(streamBedrock, model, BEDROCK_TEST_CONTEXT, {
		bearerToken,
		guardrailIdentifier: "abcd1234",
	});
	expect(payload.guardrailConfig).toEqual({
		guardrailIdentifier: "abcd1234",
		guardrailVersion: "DRAFT",
		trace: undefined,
	});
});

it("distinguishes model content filtering from a guardrail intervention", async () => {
	const frame = bedrockEvent("messageStop", JSON.stringify({ stopReason: "content_filtered" }));
	const result = await streamBedrock(model, BEDROCK_TEST_CONTEXT, {
		bearerToken,
		fetch: async () => new Response(frame, { headers: { "content-type": "application/vnd.amazon.eventstream" } }),
	}).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain("content filters");
	expect(result.errorMessage).not.toContain("guardrail");
});
