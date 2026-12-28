import { toolResult as replayedToolResult } from "./helpers/tai8";
import { assistant as replayedAssistant } from "./helpers/tai7";
import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Message, Model, ModelSpec, UserMessage } from "@oh-my-pi/pi-ai/types";
import { testModel } from "./helpers/uai2";

// Strict DeepSeek gateways require nonblank thinking on assistant turns after the last user message.
const padding = { type: "thinking", thinking: "(no reasoning was returned for this turn)", signature: "" };
const strictCompat = {
	requiresThinkingPresence: true,
	replayUnsignedThinking: true,
} satisfies ModelSpec<"anthropic-messages">["compat"];

function makeModel(compat: ModelSpec<"anthropic-messages">["compat"] = strictCompat) {
	return testModel("anthropic-messages", "litellm", "deepseek-v4.1-flash", {
		baseUrl: "https://llm.example.com",
		compat,
	});
}

function makeUser(text = "go"): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function makeAssistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
	return replayedAssistant(content, {
		provider: "litellm",
		model: "deepseek-v4.1-flash",
		stopReason,
	});
}

function readTurn(id: string, extra: AssistantMessage["content"] = []): Message[] {
	return [
		makeAssistant([...extra, { type: "toolCall", id, name: "read", arguments: { path: "a" } }]),
		replayedToolResult(id, "data", { toolName: "read" }),
	];
}

interface WireBlock {
	type: string;
	[key: string]: unknown;
}

function isWireBlock(value: unknown): value is WireBlock {
	return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

/** Serialized assistant turns, in order, as wire blocks. */
function assistantBlocks(
	messages: Message[],
	model: Model<"anthropic-messages"> = makeModel(),
	thinkingEnabled = true,
): WireBlock[][] {
	const params = convertAnthropicMessages(messages, model, false, { thinkingEnabled });
	const turns: WireBlock[][] = [];
	for (const param of params) {
		if (param.role !== "assistant") continue;
		if (typeof param.content === "string") throw new Error("assistant content serialized as a string");
		turns.push(param.content.filter(isWireBlock));
	}
	return turns;
}

describe("Anthropic thinking-presence replay (DeepSeek strict validator)", () => {
	it("keeps a padded turn's bytes once a newer user prompt arrives", () => {
		const history: Message[] = [makeUser("first"), makeAssistant([{ type: "text", text: "answer" }], "stop")];
		const [sent] = assistantBlocks(history);
		const [resent, later] = assistantBlocks([
			...history,
			makeUser("second"),
			makeAssistant([{ type: "text", text: "later" }], "stop"),
		]);
		expect(sent).toEqual([padding, { type: "text", text: "answer" }]);
		expect(JSON.stringify(resent)).toBe(JSON.stringify(sent));
		expect(later).toEqual([padding, { type: "text", text: "later" }]);
	});

	it("pads every in-window turn of a multi-step tool loop", () => {
		const turns = assistantBlocks([makeUser("inspect"), ...readTurn("call_a"), ...readTurn("call_b")]);
		expect(turns).toMatchObject(["call_a", "call_b"].map(id => [padding, { type: "tool_use", id }]));
	});

	it("does not duplicate a thinking block that is already present", () => {
		const [blocks] = assistantBlocks([
			makeUser(),
			...readTurn("call_a", [{ type: "thinking", thinking: "kept", thinkingSignature: "" }]),
		]);
		expect(blocks.filter(block => block.type === "thinking")).toEqual([
			{ type: "thinking", thinking: "kept", signature: "" },
		]);
	});

	it("pads a turn that only carries redacted thinking", () => {
		const [blocks] = assistantBlocks([
			makeUser(),
			...readTurn("call_a", [{ type: "redactedThinking", data: "b3BhcXVl" }]),
		]);
		expect(blocks[0]).toEqual(padding);
		expect(blocks.some(block => block.type === "redacted_thinking")).toBe(true);
	});

	it.each([
		["thinking is disabled", strictCompat, false],
		["endpoint permits missing thinking", { replayUnsignedThinking: true }, true],
	] as const)("leaves the current turn unpadded when %s", (_label, compat, enabled) => {
		const [blocks] = assistantBlocks([makeUser(), ...readTurn("call_a")], makeModel(compat), enabled);
		expect(blocks.some(block => block.type === "thinking")).toBe(false);
	});
});
