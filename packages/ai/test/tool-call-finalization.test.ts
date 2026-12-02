import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { streamAppleFoundationModels } from "@oh-my-pi/pi-ai/providers/apple-foundation-models";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import * as natives from "@oh-my-pi/pi-natives";
import { BEDROCK_TEST_CONTEXT, bedrockEvent, bedrockTestModel } from "./helpers/bedrock-stream";
import { testModel } from "./helpers/uai2";

const raw = '{"path":"repaired.txt","content":"hello';
const tool = { name: "write", description: "Write a file", parameters: { type: "object" } };

function expectRefusedTruncatedCall(result: AssistantMessage): void {
	expect(result.stopReason).toBe("toolUse");
	const call = result.content.find(block => block.type === "toolCall");
	if (!call) throw new Error("Expected tool call");
	expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: raw });
	expect(() => validateToolArguments(tool, call)).toThrow("Tool call arguments are not valid JSON");
}

describe("final JSON tool-call boundaries", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(["contentBlockStop", "messageStop"])("refuses truncated Bedrock input at %s", async finalizer => {
		const frames = [
			bedrockEvent("messageStart", JSON.stringify({ role: "assistant" })),
			bedrockEvent(
				"contentBlockStart",
				JSON.stringify({ contentBlockIndex: 0, start: { toolUse: { toolUseId: "call_1", name: "write" } } }),
			),
			bedrockEvent(
				"contentBlockDelta",
				JSON.stringify({ contentBlockIndex: 0, delta: { toolUse: { input: raw } } }),
			),
			...(finalizer === "contentBlockStop"
				? [bedrockEvent("contentBlockStop", JSON.stringify({ contentBlockIndex: 0 }))]
				: []),
			bedrockEvent("messageStop", JSON.stringify({ stopReason: "tool_use" })),
		];
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const frame of frames) controller.enqueue(frame);
				controller.close();
			},
		});
		const result = await streamBedrock(bedrockTestModel(), BEDROCK_TEST_CONTEXT, {
			bearerToken: "test-token",
			fetch: async () => new Response(body, { headers: { "content-type": "application/vnd.amazon.eventstream" } }),
		}).result();
		expectRefusedTruncatedCall(result);
	});

	it("refuses truncated Apple Foundation Models arguments when the bridge finishes", async () => {
		vi.spyOn(natives, "appleFmGenerate").mockImplementation((_request, callback) => {
			callback(null, JSON.stringify({ type: "toolCall", callId: "call_1", name: "write", arguments: raw }));
			callback(null, JSON.stringify({ type: "done" }));
			return 1;
		});
		const model = testModel("apple-foundation-models", "apple", "on-device", { reasoning: false });
		expectRefusedTruncatedCall(await streamAppleFoundationModels(model, BEDROCK_TEST_CONTEXT, {}).result());
	});
});
