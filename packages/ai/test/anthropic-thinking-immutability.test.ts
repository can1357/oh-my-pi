import { assistant as replayedAssistant } from "./helpers/tai7";
import { testModel } from "./helpers/uai2";
import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Model, UserMessage } from "@oh-my-pi/pi-ai/types";
import { removeDsmlToolMarkupLeak } from "@oh-my-pi/pi-ai/utils/dsml-leak";

const model: Model<"anthropic-messages"> = testModel("anthropic-messages", "anthropic", "claude-sonnet-4-6", {
	name: "Claude Sonnet 4.6",
	baseUrl: "https://api.anthropic.com",
});

describe("Anthropic thinking replay immutability", () => {
	it("preserves signed-thinking blocks while normalizing non-thinking content", () => {
		const malformed = String.fromCharCode(0xd800);
		const user: UserMessage = {
			role: "user",
			content: "continue",
			timestamp: Date.now(),
		};
		const assistant: AssistantMessage = replayedAssistant(
			[
				{ type: "thinking", thinking: `analysis ${malformed}`, thinkingSignature: "sig_thinking" },
				{ type: "redactedThinking", data: "" },
				{ type: "text", text: `text ${malformed}` },
				{
					type: "toolCall",
					id: "toolu_123",
					name: "read",
					arguments: { path: "README.md" },
				},
			],
			{
				model: model.id,
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
		);

		const params = convertAnthropicMessages([user, assistant], model, false);
		const assistantParam = params.find(message => message.role === "assistant");
		expect(assistantParam?.content).toEqual([
			{ type: "thinking", thinking: `analysis ${malformed}`, signature: "sig_thinking" },
			{ type: "text", text: `text ${malformed.toWellFormed()}` },
			{ type: "tool_use", id: "toolu_123", name: "read", input: { path: "README.md" } },
		]);
	});
	it.each(["sig_original", "reasoning_content"])("does not replay changed thinking with signature %s", signature => {
		const assistant = replayedAssistant(
			[
				{ type: "thinking", thinking: "Read first.</｜｜DSML｜｜parameter>", thinkingSignature: signature },
				{ type: "toolCall", id: "toolu_123", name: "read", arguments: { path: "README.md" } },
				{ type: "text", text: "Reading.</｜｜DSML｜｜ calls>" },
			],
			{ model: model.id, stopReason: "toolUse" },
		);
		expect(removeDsmlToolMarkupLeak(assistant)).toBe(true);
		const replay = convertAnthropicMessages([assistant], model, false);
		expect(replay.find(message => message.role === "assistant")?.content).toEqual([
			{ type: "text", text: "Reading." },
			{ type: "tool_use", id: "toolu_123", name: "read", input: { path: "README.md" } },
		]);
	});
});
