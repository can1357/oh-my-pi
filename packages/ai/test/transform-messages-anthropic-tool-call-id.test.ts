// Custom same-model endpoints own opaque tool-call IDs; cross-model replay must
// normalize them for the Anthropic target.
import { expect, it } from "bun:test";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

// Invalid under Anthropic's 64-character alphanumeric ID contract.
const GEMINI_ID = `call_abc123/thoughtSignature=CiQBxY9z${"a".repeat(80)}==`;
const model = testModel("anthropic-messages", "custom-gemini", "gemini-3-pro", {
	baseUrl: "https://proxy.example.com/anthropic",
	contextWindow: 1_000_000,
});

function emittedIds(source: Partial<AssistantMessage>) {
	const transformed = transformMessages(
		[
			{ role: "user", content: "weather?", timestamp: 0 },
			assistantMessage([{ type: "toolCall", id: GEMINI_ID, name: "get_weather", arguments: {} }], source),
			toolResultMessage(GEMINI_ID, "15C", { toolName: "get_weather" }),
		],
		model,
	);
	const callId = transformed
		.flatMap(m => (m.role === "assistant" ? m.content : []))
		.find(b => b.type === "toolCall")?.id;
	const resultId = transformed.find(m => m.role === "toolResult")?.toolCallId;
	return { callId, resultId };
}

it("round-trips a same-model opaque tool-call id verbatim", () => {
	expect(emittedIds({ provider: "custom-gemini", model: "gemini-3-pro" })).toEqual({
		callId: GEMINI_ID,
		resultId: GEMINI_ID,
	});
});

it("sanitizes a foreign-origin tool-call id to a valid Anthropic id, keeping call/result paired", () => {
	const { callId, resultId } = emittedIds({ provider: "openai", model: "gpt-4" });
	expect(callId).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
	expect(resultId).toBe(callId);
});
