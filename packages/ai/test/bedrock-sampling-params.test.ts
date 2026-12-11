import { expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { BEDROCK_TEST_CONTEXT, bedrockTestModel } from "./helpers/bedrock-stream";
import { bedrockRequest } from "./helpers/uai4";

type Payload = { inferenceConfig?: { temperature?: number; topP?: number; maxTokens?: number } };

// The Converse API rejects temperature and topP on these models (#13730).
const rejectsSampling = [
	bedrockTestModel({ id: "us.xai.grok-4.6", name: "Grok 4.6" }),
	bedrockTestModel({ id: "global.moonshotai.kimi-k3.1", name: "Kimi K3.1" }),
];

// The shipped Grok rows come from the compiled catalog, not from buildModel (#13730).
test("streamBedrock drops temperature and topP for the bundled Grok 4.6 row", async () => {
	const model = getBundledModel<"bedrock-converse-stream">("amazon-bedrock", "us.xai.grok-4.6");
	const body = await bedrockRequest<Payload>(model, BEDROCK_TEST_CONTEXT, {
		temperature: 0.5,
		topP: 0.9,
		maxTokens: 32,
	});
	expect(body.inferenceConfig).toBeDefined();
	expect("temperature" in body.inferenceConfig!).toBe(false);
	expect("topP" in body.inferenceConfig!).toBe(false);
});

for (const model of rejectsSampling) {
	test(`streamBedrock drops temperature and topP for a model that rejects sampling params: ${model.id}`, async () => {
		const body = await bedrockRequest<Payload>(model, BEDROCK_TEST_CONTEXT, {
			temperature: 0.5,
			topP: 0.9,
			maxTokens: 32,
		});
		expect(body.inferenceConfig).toBeDefined();
		expect("temperature" in body.inferenceConfig!).toBe(false);
		expect("topP" in body.inferenceConfig!).toBe(false);
		expect(body.inferenceConfig!.maxTokens).toBe(32);
	});
}
