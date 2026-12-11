// SubQ Savant returns reasoning only as an encrypted `rt1.<version>.<base64>`
// trace in the plain reasoning fields. The trace must never render as thinking
// text: it is stored as redacted thinking and replayed on the reasoning field,
// which SubQ decrypts back into its prompt.
import { expect, it } from "bun:test";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage } from "./helpers/tai8";
import { scriptedChat, testModel } from "./helpers/uai7";

const model = testModel({
	id: "subq-savant-1.4",
	api: "openai-completions",
	provider: "subq",
	baseUrl: "https://api.subq.ai/v1",
	reasoning: true,
	compat: { reasoningContentField: "reasoning" },
});

const trace = "rt1.0.QUJDREVGRw==";

it("stores a trace split across reasoning deltas as redacted thinking, ahead of the answer", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: "rt1.0.QUJD" },
		{ reasoning: "REVGRw==" },
		{ content: "done" },
	]);
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([
		{ type: "redactedThinking", data: trace },
		{ type: "text", text: "done" },
	]);
});

it("stores a trace arriving in the same chunk as content as redacted thinking", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [{ reasoning: trace, content: "391" }]);
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([
		{ type: "redactedThinking", data: trace },
		{ type: "text", text: "391" },
	]);
});

it("flushes a held trace at stream end when no content follows", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [{ reasoning: trace }]);
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([{ type: "redactedThinking", data: trace }]);
});

it("releases held plain reasoning as thinking once it stops matching the trace shape", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: "rt" },
		{ reasoning: "1.5 hours equals 90 minutes." },
		{ content: "90" },
	]);
	expect(result.stopReason).toBe("stop");
	expect(result.content).toContainEqual(
		expect.objectContaining({
			type: "thinking",
			thinking: "rt1.5 hours equals 90 minutes.",
			thinkingSignature: "reasoning",
		}),
	);
	expect(result.content.some(block => block.type === "redactedThinking")).toBe(false);
});

function replay(content: AssistantMessage["content"]) {
	const turn = assistantMessage(content, { api: model.api, provider: model.provider, model: model.id });
	const messages = convertMessages(model, { messages: [turn] }, model.compat);
	return messages.find(message => message.role === "assistant");
}

it("replays an encrypted trace on the configured reasoning field, not as thinking_blocks", () => {
	const assistant = replay([
		{ type: "redactedThinking", data: trace },
		{ type: "text", text: "ready" },
	]);
	expect(assistant).toMatchObject({ reasoning: trace, content: "ready" });
	expect(assistant).not.toHaveProperty("thinking_blocks");
});

it("still replays non-trace redacted blocks as LiteLLM thinking_blocks", () => {
	const assistant = replay([
		{ type: "redactedThinking", data: "QUJDREVGRw==" },
		{ type: "text", text: "ready" },
	]);
	expect((assistant as Record<string, unknown> | undefined)?.reasoning).toBeUndefined();
	expect(assistant).toMatchObject({
		thinking_blocks: [{ type: "redacted_thinking", data: "QUJDREVGRw==" }],
	});
});
