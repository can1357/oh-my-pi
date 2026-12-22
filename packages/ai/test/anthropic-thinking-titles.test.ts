import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Message } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { messageEnd, messageStart, mockRequest, sayHiContext, thinkingBlock } from "./helpers/tai10-anthropic";
import { assistantMessage, testModel } from "./helpers/uai2";

const TITLES = "Reading the config.\nComparing the loaders.\n";
const opus56 = getBundledModel<"anthropic-messages">("anthropic", "claude-opus-5-6");

describe("Anthropic thinking titles", () => {
	it.each([
		["titles", true],
		["summarized", false],
	] as const)("marks thinking received under display %s: %p", async (thinkingDisplay, marked) => {
		const create = () => mockRequest([messageStart(), ...thinkingBlock(0, TITLES, "sig"), ...messageEnd()]);
		const result = await streamAnthropic(opus56, sayHiContext, {
			client: { messages: { create } } as never,
			thinkingEnabled: true,
			thinkingDisplay,
		}).result();

		expect(result.content).toMatchObject([{ type: "thinking", thinking: TITLES }]);
		expect("titles" in result.content[0]!).toBe(marked);
	});

	// Titles describe reasoning without carrying it, so another model must not read them as its own.
	it.each([
		[true, false],
		[undefined, true],
	])("with titles %p, replays the block's text to another model: %p", (titles, replayed) => {
		const messages: Message[] = [
			{ role: "user", content: "Compare", timestamp: 1 },
			assistantMessage(
				[
					{ type: "thinking", thinking: TITLES, thinkingSignature: "sig", titles },
					{ type: "text", text: "They differ." },
				],
				{
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-opus-5-6",
					stopReason: "stop",
					timestamp: 2,
				},
			),
			{ role: "user", content: "Continue", timestamp: 3 },
		];
		const target = testModel("anthropic-messages", "my-gateway", "glm-5", {
			baseUrl: "https://gateway.example.com/v1",
		});

		const wire = JSON.stringify(convertAnthropicMessages(messages, target, false));
		expect(wire).toContain("They differ.");
		expect(wire.includes("Comparing the loaders.")).toBe(replayed);
	});
});
