import { expect, test } from "bun:test";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { inspectPayload, modelFixture, userContext } from "./helpers/uai9";

test("normalizes a legacy bare-string systemPrompt before encoding Bedrock blocks (#7037)", async () => {
	const model = modelFixture({
		id: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	});
	const context = { ...userContext("hi"), systemPrompt: "You are a test." as unknown as string[] };
	const { payload } = await inspectPayload<{ system?: Array<{ text: string } | { cachePoint: unknown }> }>(observer =>
		streamBedrock(model, context, { ...observer, bearerToken: "test-token" }),
	);
	expect(payload.system?.flatMap(block => ("text" in block ? [block.text] : []))).toEqual(["You are a test."]);
});
