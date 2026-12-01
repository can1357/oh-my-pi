import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel } from "./helpers/uai2";

const model = testModel("anthropic-messages", "anthropic", "claude-3-5-sonnet-20241022", {
	baseUrl: "https://api.anthropic.com",
});
const user = (content: Message["content"] & string): Message => ({ role: "user", content, timestamp: 0 });
const reply = (content: AssistantMessage["content"] | string, overrides: Partial<AssistantMessage> = {}) =>
	assistantMessage(typeof content === "string" ? [{ type: "text", text: content }] : content, {
		model: model.id,
		stopReason: "stop",
		...overrides,
	});

// Some Anthropic-routed models reject assistant prefill, so a synthetic user turn keeps requests valid.
describe("Anthropic assistant-prefill fallback", () => {
	it("appends a user Continue. message when the last turn is assistant, and not otherwise", () => {
		expect(convertAnthropicMessages([user("Output JSON"), reply("{")], model, false).at(-1)).toMatchObject({
			role: "user",
			content: "Continue.",
		});
		const params = convertAnthropicMessages([user("hi"), reply("hello"), user("what now?")], model, false);
		expect(params.at(-1)).toMatchObject({ role: "user", content: "what now?" });
	});

	it("repairs consecutive assistant turns left by dropped empty user messages", () => {
		// The converter drops an empty nudge, leaving the assistant turns adjacent; Anthropic 400s on that.
		const emptyNudge: Message = { role: "user", content: [{ type: "text", text: "" }], timestamp: 0 };
		const params = convertAnthropicMessages(
			[user("answer me"), reply("partial answer"), emptyNudge, reply("full answer"), user("thanks")],
			model,
			false,
		);
		expect(params.map(p => p.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
		expect(params[2]?.content).toBe("Continue.");
	});
});

it("replays signed and redacted thinking only when the serving credential matches or is unknown", () => {
	const assistant = reply([
		{ type: "thinking", thinking: "internal", thinkingSignature: "sig_1" },
		{ type: "redactedThinking", data: "encrypted_payload" },
		{ type: "text", text: "Final answer" },
	]);
	// A rotated credential cannot verify either the signature or the opaque redacted sibling, even on the latest turn.
	const replayBlocks = (
		credentialId: number | undefined,
		message: AssistantMessage = { ...assistant, credentialId: 1 },
	) => {
		const turn = convertAnthropicMessages([user("continue"), message], model, false, { credentialId }).find(
			param => param.role === "assistant",
		);
		return Array.isArray(turn?.content) ? (turn.content as unknown[]) : [];
	};
	const full = [
		{ type: "thinking", thinking: "internal", signature: "sig_1" },
		{ type: "redacted_thinking", data: "encrypted_payload" },
		{ type: "text", text: "Final answer" },
	];
	expect(replayBlocks(2)).toEqual([{ type: "text", text: "Final answer" }]);
	expect(replayBlocks(1)).toEqual(full);
	expect(replayBlocks(undefined)).toEqual(full);
	expect(replayBlocks(2, assistant)).toEqual(full);
});

it("drops latest Anthropic thinking blocks when the model id changes", () => {
	const switchedModel = testModel("anthropic-messages", "anthropic", "claude-opus-4-6-20251201", {
		baseUrl: "https://api.anthropic.com",
	});
	const thinking: AssistantMessage["content"] = [
		{ type: "thinking", thinking: "internal", thinkingSignature: "sig_2" },
		{ type: "redactedThinking", data: "encrypted_payload_2" },
	];
	const assistant = reply([...thinking, { type: "text", text: "Answer" }], { model: "claude-sonnet-4-6-20251201" });
	const transformed = transformMessages([user("continue"), assistant], switchedModel);
	const content = transformed.find((m): m is AssistantMessage => m.role === "assistant")?.content;
	// Claude receives no other model's thinking, other Claude models included.
	expect(content).toEqual([{ type: "text", text: "Answer" }]);
});

it("preserves a completed thinking signature on an aborted turn interrupted during later output", () => {
	// Only the block streaming at the abort point can carry a partial signature; a thinking block followed by
	// another block already got its signature at content_block_stop. Dropping it 400s "Invalid `signature`".
	const assistant = reply(
		[
			{ type: "thinking", thinking: "completed reasoning", thinkingSignature: "sig_complete" },
			{ type: "text", text: "partial answer" },
		],
		{ stopReason: "aborted" },
	);
	const transformed = transformMessages([user("continue"), assistant], model);
	const content = transformed.find((m): m is AssistantMessage => m.role === "assistant")?.content;
	expect(content?.[0]).toMatchObject({
		type: "thinking",
		thinking: "completed reasoning",
		thinkingSignature: "sig_complete",
	});
});
