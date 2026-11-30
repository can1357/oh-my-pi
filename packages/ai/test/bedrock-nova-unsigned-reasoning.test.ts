import { expect, test } from "bun:test";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { bedrockTestModel } from "./helpers/bedrock-stream";
import { userMessage } from "./helpers/uai7";
import { assistantTurn, capturePayload } from "./helpers/uai8";

type Payload = { messages: { role: string; content: unknown[] }[] };

// Nova emits unsigned reasoning but rejects replay of that same reasoningContent with HTTP 400.
test.each([
	"us.amazon.nova-pro-v1:0",
	"arn:aws:bedrock:us-east-1:1234567890:application-inference-profile/company-nova-pro",
])("demotes unsigned thinking to plain text when replaying on %s", async id => {
	const model = bedrockTestModel({ id, reasoning: true });
	const payload: Payload = await capturePayload(
		streamBedrock,
		model,
		{
			messages: [
				userMessage("Plan the change"),
				assistantTurn({
					api: model.api,
					provider: model.provider,
					model: id,
					content: [
						{ type: "thinking", thinking: "Inspect first", thinkingSignature: "" },
						{ type: "text", text: "Found it" },
					],
				}),
				userMessage("Continue"),
			],
		},
		{ bearerToken: "test-token", cacheRetention: "none", maxTokens: 16 },
	);
	expect(payload.messages).toEqual([
		{ role: "user", content: [{ text: "Plan the change" }] },
		{ role: "assistant", content: [{ text: "<thinking>\nInspect first\n</thinking>" }, { text: "Found it" }] },
		{ role: "user", content: [{ text: "Continue" }] },
	]);
});
