// SubQ Savant returns reasoning only as an encrypted `rt1.<version>.<base64>`
// trace in the plain reasoning fields. The trace must never render as thinking
// text: it is stored as redacted thinking and replayed on the reasoning field,
// which SubQ decrypts back into its prompt.
import { expect, it } from "bun:test";
import { convertMessages, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage } from "./helpers/tai8";
import { scriptedChat, testModel, userMessage } from "./helpers/uai7";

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

const otherModel = testModel({
	id: "other-model",
	api: "openai-completions",
	provider: "other",
	baseUrl: "https://other.example/v1",
	reasoning: true,
	compat: { reasoningContentField: "reasoning" },
});

it("leaves trace-shaped reasoning untouched on a provider without the trace policy", async () => {
	const { result } = await scriptedChat(otherModel, { reasoning: "low" }, [
		{ reasoning: "rt1.0.QUJD" },
		{ reasoning: "REVGRw==" },
		{ content: "done" },
	]);
	expect(result.stopReason).toBe("stop");
	expect(result.content.some(block => block.type === "redactedThinking")).toBe(false);
	expect(result.content).toContainEqual(
		expect.objectContaining({ type: "thinking", thinking: trace, thinkingSignature: "reasoning" }),
	);
});

it("replays a trace-shaped redacted block as thinking_blocks without the trace policy", () => {
	const turn = assistantMessage(
		[
			{ type: "redactedThinking", data: trace },
			{ type: "text", text: "ready" },
		],
		{
			api: otherModel.api,
			provider: otherModel.provider,
			model: otherModel.id,
		},
	);
	const messages = convertMessages(otherModel, { messages: [turn] }, otherModel.compat);
	const assistant = messages.find(message => message.role === "assistant");
	expect((assistant as Record<string, unknown> | undefined)?.reasoning).toBeUndefined();
	expect(assistant).toMatchObject({ thinking_blocks: [{ type: "redacted_thinking", data: trace }] });
});

it("reports a truncated trace-only stream as incomplete instead of completing", async () => {
	const chunk = {
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 0,
		model: model.id,
		choices: [{ index: 0, delta: { reasoning: trace } }],
	};
	const result = await streamOpenAICompletions(
		model,
		{ messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() }] },
		{
			apiKey: "test-key",
			reasoning: "low",
			fetch: async () =>
				new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				}),
		},
	).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain("finish_reason");
});

const second = "rt1.1.WFlaWQ==";

const cumulativeModel = testModel({
	id: "subq-savant-cumulative",
	api: "openai-completions",
	provider: "subq",
	baseUrl: "https://api.subq.ai/v1",
	reasoning: true,
	compat: { reasoningContentField: "reasoning", reasoningDeltasMayBeCumulative: true },
});

it("seals a complete trace before the plain reasoning that follows it instead of rendering it", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: trace },
		{ reasoning: "plain" },
		{ reasoning: " followup" },
		{ content: "done" },
	]);
	expect(result.content).toEqual([
		{ type: "redactedThinking", data: trace },
		expect.objectContaining({ type: "thinking", thinking: "plain followup", thinkingSignature: "reasoning" }),
		{ type: "text", text: "done" },
	]);
});

it("seals a trace and the prose behind its padding when both arrive in one delta", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: `${trace} so the answer is` },
		{ content: "done" },
	]);
	expect(result.content).toEqual([
		{ type: "redactedThinking", data: trace },
		expect.objectContaining({ type: "thinking", thinking: " so the answer is" }),
		{ type: "text", text: "done" },
	]);
});

it("seals each of two traces in a turn", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: trace },
		{ reasoning: second },
		{ content: "mid" },
		{ reasoning: second },
		{ content: "done" },
	]);
	expect(result.content).toEqual([
		{ type: "redactedThinking", data: trace },
		{ type: "redactedThinking", data: second },
		{ type: "text", text: "mid" },
		{ type: "redactedThinking", data: second },
		{ type: "text", text: "done" },
	]);
});

it("holds a trace that streams as cumulative snapshots, once", async () => {
	const { result } = await scriptedChat(cumulativeModel, { reasoning: "low" }, [
		{ reasoning: "rt1.0.QUJD" },
		{ reasoning: trace },
		{ content: "done" },
	]);
	expect(result.content).toEqual([
		{ type: "redactedThinking", data: trace },
		{ type: "text", text: "done" },
	]);
});

it("holds a trace that streams as cumulative snapshots on two mirrored fields, once", async () => {
	const { result } = await scriptedChat(cumulativeModel, { reasoning: "low" }, [
		{ reasoning_content: "rt1.0.QUJD", reasoning: "rt1.0.QUJD" },
		{ reasoning_content: trace, reasoning: trace },
		{ content: "done" },
	]);
	expect(result.content).toEqual([
		{ type: "redactedThinking", data: trace },
		{ type: "text", text: "done" },
	]);
});

it("seals a held trace ahead of a tool call", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: trace },
		{
			tool_calls: [
				{
					index: 0,
					id: "call_1",
					type: "function",
					function: { name: "get_weather", arguments: '{"city":"Paris"}' },
				},
			],
		},
	]);
	expect(result.content[0]).toEqual({ type: "redactedThinking", data: trace });
	expect(result.content[1]).toMatchObject({ type: "toolCall", name: "get_weather" });
	expect(result.content.some(block => block.type === "thinking")).toBe(false);
});

it("seals a held trace before a LiteLLM thinking_blocks chunk", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: trace },
		{ thinking_blocks: [{ type: "thinking", thinking: "litellm thought", signature: "sig123" }] },
		{ content: "done" },
	]);
	expect(result.content[0]).toEqual({ type: "redactedThinking", data: trace });
	expect(result.content[1]).toMatchObject({ type: "thinking", thinking: "litellm thought" });
});

it("keeps a held trace in the partial output when the stream errors mid-trace", async () => {
	const chunk = {
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 0,
		model: model.id,
		choices: [{ index: 0, delta: { reasoning: trace } }],
	};
	const body = `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ error: { message: "boom", type: "server_error" } })}\n\n`;
	const result = await streamOpenAICompletions(
		model,
		{ messages: [userMessage("hi")] },
		{
			apiKey: "test-key",
			reasoning: "low",
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		},
	).result();
	expect(result.stopReason).toBe("error");
	expect(result.content).toContainEqual({ type: "redactedThinking", data: trace });
	expect(result.content.some(block => block.type === "thinking")).toBe(false);
});

it("replays only the first trace of a turn", () => {
	const assistant = replay([
		{ type: "redactedThinking", data: trace },
		{ type: "text", text: "mid" },
		{ type: "redactedThinking", data: second },
		{ type: "text", text: "done" },
	]);
	expect(assistant).toMatchObject({ reasoning: trace });
	expect(JSON.stringify(assistant)).not.toContain(second);
});

const replayModel = testModel({
	id: "trace-replay",
	api: "openai-completions",
	provider: "custom",
	baseUrl: "https://example.com/v1",
	reasoning: true,
	compat: { reasoningContentField: "reasoning", encryptedReasoningTrace: true, replayReasoningContent: true },
});

it("replays the trace, not the plain reasoning, on a mixed turn", () => {
	const turn = assistantMessage(
		[
			{ type: "thinking", thinking: "plain thought", thinkingSignature: "reasoning" },
			{ type: "redactedThinking", data: trace },
			{ type: "text", text: "ready" },
		],
		{ api: replayModel.api, provider: replayModel.provider, model: replayModel.id },
	);
	const assistant = convertMessages(replayModel, { messages: [turn] }, replayModel.compat).find(
		message => message.role === "assistant",
	);
	expect(assistant).toMatchObject({ reasoning: trace, content: "ready" });
	expect(JSON.stringify(assistant)).not.toContain("plain thought");
});

// Independent reasoning fields never advance or seal another field's trace.
it("releases an interleaved plain reasoning field instead of extending the held trace", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: "rt1.0.QUJD" },
		{ reasoning_content: "Separate thought" },
		{ reasoning: "REVGRw==" },
		{ content: "done" },
	]);
	const joined = result.content.flatMap(block => (block.type === "thinking" ? [block.thinking] : [])).join("|");
	expect(joined).not.toContain("rt1.0.QUJDSeparate");
	expect(result.content).toContainEqual(
		expect.objectContaining({ type: "thinking", thinking: expect.stringContaining("Separate thought") }),
	);
});

it("stores a trace mirrored on two reasoning fields once", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: "rt1.0.QUJD", reasoning_content: "rt1.0.QUJD" },
		{ reasoning: "REVGRw==", reasoning_content: "REVGRw==" },
		{ content: "done" },
	]);
	expect(result.content).toEqual([
		{ type: "redactedThinking", data: trace },
		{ type: "text", text: "done" },
	]);
});

it("stores a trace once when a mirror field catches up in a later frame", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: "rt1.0.QUJD" },
		{ reasoning: "REVGRw==" },
		{ reasoning_content: trace },
		{ content: "done" },
	]);
	expect(result.content).toEqual([
		{ type: "redactedThinking", data: trace },
		{ type: "text", text: "done" },
	]);
});

it("renders mirrored plain reasoning once after a held prefix turns out not to be a trace", async () => {
	const { result } = await scriptedChat(model, { reasoning: "low" }, [
		{ reasoning: "rt", reasoning_content: "rt" },
		{ reasoning: "1.5 hours", reasoning_content: "1.5 hours" },
		{ content: "90" },
	]);
	const thinking = result.content.filter(block => block.type === "thinking");
	expect(thinking).toHaveLength(1);
	expect(thinking[0]).toMatchObject({ thinking: "rt1.5 hours" });
});
