// SubQ returns reasoning only as an encrypted `rt1.<version>.<base64>` trace
// in the plain reasoning fields. The trace must never render as thinking
// text: it is stored as redacted thinking and replayed on the reasoning field,
// which the endpoint decrypts back into its prompt. Core adapted from
// can1357/oh-my-pi#22535 (@abilliontokens), with cumulative-dedup and
// mirrored-field capture fixed.
import { describe, expect, it } from "bun:test";
import { convertMessages, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage } from "./helpers/tai8";
import { scriptedChat, testModel, userMessage } from "./helpers/uai7";

const trace = "rt1.0.QUJDREVGRw==";

const model = testModel({
	id: "subq-savant-1.4",
	api: "openai-completions",
	provider: "subq",
	baseUrl: "https://api.subq.ai/v1",
	reasoning: true,
	compat: { encryptedReasoningTrace: true, reasoningContentField: "reasoning" },
});

const cumulativeModel = testModel({
	id: "subq-savant-cumulative",
	api: "openai-completions",
	provider: "subq",
	baseUrl: "https://api.subq.ai/v1",
	reasoning: true,
	compat: {
		encryptedReasoningTrace: true,
		reasoningContentField: "reasoning",
		reasoningDeltasMayBeCumulative: true,
	},
});

const otherModel = testModel({
	id: "other-model",
	api: "openai-completions",
	provider: "other",
	baseUrl: "https://other.example/v1",
	reasoning: true,
	compat: { reasoningContentField: "reasoning" },
});

function replay(content: AssistantMessage["content"], target = model) {
	const turn = assistantMessage(content, { api: target.api, provider: target.provider, model: target.id });
	const messages = convertMessages(target, { messages: [turn] }, target.compat);
	return messages.find(message => message.role === "assistant") as Record<string, unknown> | undefined;
}

describe("openai-completions encrypted reasoning traces", () => {
	it("stores a single-delta trace as redacted thinking with zero thinking deltas", async () => {
		const common = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: model.id };
		const events = [
			{ ...common, choices: [{ index: 0, delta: { reasoning: trace } }] },
			{ ...common, choices: [{ index: 0, delta: { content: "done" } }] },
			{ ...common, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		];
		const stream = streamOpenAICompletions(
			model,
			{ messages: [userMessage("hi")] },
			{
				apiKey: "test-key",
				reasoning: "low",
				fetch: async () =>
					new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
						headers: { "content-type": "text/event-stream" },
					}),
			},
		);
		const seen: string[] = [];
		for await (const event of stream) seen.push(event.type);
		const result = await stream.result();
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
		expect(seen).not.toContain("thinking_delta");
		expect(seen).not.toContain("thinking_start");
	});

	it("stores a trace split mid-base64 across reasoning deltas as redacted thinking, ahead of the answer", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: "rt1.0.QUJD" },
			{ reasoning: "REVGRw==" },
			{ content: "done" },
		]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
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

	it("flushes a prefix-only hold as thinking at stream end", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [{ reasoning: "rt1.0." }]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([
			expect.objectContaining({ type: "thinking", thinking: "rt1.0.", thinkingSignature: "reasoning" }),
		]);
	});

	it("stores a trace arriving in the same chunk as content as redacted thinking", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [{ reasoning: trace, content: "391" }]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "391" },
		]);
	});

	it("flushes a held trace at stream end when no content follows", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [{ reasoning: trace }]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "redactedThinking", data: trace, sourceField: "reasoning" }]);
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
		expect(result.stopReason).toBe("toolUse");
		expect(result.content[0]).toEqual({ type: "redactedThinking", data: trace, sourceField: "reasoning" });
		expect(result.content[1]).toMatchObject({ type: "toolCall", name: "get_weather" });
		expect(result.content.some(block => block.type === "thinking")).toBe(false);
	});

	it("captures a cumulative-snapshot trace once, from deduped deltas", async () => {
		const { result } = await scriptedChat(cumulativeModel, { reasoning: "low" }, [
			{ reasoning: "rt1.0.QUJD" },
			{ reasoning: "rt1.0.QUJDREVGRw==" },
			{ content: "done" },
		]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("captures mirrored reasoning fields in the same chunk only once", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: "rt1.0.QUJD", reasoning_content: "rt1.0.QUJD" },
			{ reasoning: "REVGRw==", reasoning_content: "REVGRw==" },
			{ content: "done" },
		]);
		expect(result.stopReason).toBe("stop");
		// The mirrored field equal to the configured `reasoningContentField`
		// is adopted as the held (source) field.
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("replays an encrypted trace on the configured reasoning field, exactly once, not as thinking_blocks", () => {
		const assistant = replay([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "ready" },
		]);
		expect(assistant).toMatchObject({ reasoning: trace, content: "ready" });
		expect(assistant).not.toHaveProperty("thinking_blocks");
	});

	it("pins mixed-turn semantics: plain thinking replay wins the field and the trace is dropped", () => {
		const mixed = testModel({
			id: "subq-savant-mixed",
			api: "openai-completions",
			provider: "subq",
			baseUrl: "https://api.subq.ai/v1",
			reasoning: true,
			compat: {
				encryptedReasoningTrace: true,
				reasoningContentField: "reasoning",
				replayReasoningContent: true,
			},
		});
		const assistant = replay(
			[
				{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
				{ type: "thinking", thinking: "plain thoughts", thinkingSignature: "reasoning" },
				{ type: "text", text: "ready" },
			],
			mixed,
		);
		expect(assistant?.reasoning).toBe("plain thoughts");
		expect(String(assistant?.reasoning)).not.toContain(trace);
	});

	it("still replays non-trace redacted blocks as LiteLLM thinking_blocks", () => {
		const assistant = replay([
			{ type: "redactedThinking", data: "QUJDREVGRw==" },
			{ type: "text", text: "ready" },
		]);
		expect(assistant?.reasoning).toBeUndefined();
		expect(assistant).toMatchObject({
			thinking_blocks: [{ type: "redacted_thinking", data: "QUJDREVGRw==" }],
		});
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
		const assistant = replay(
			[
				{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
				{ type: "text", text: "ready" },
			],
			otherModel,
		);
		expect(assistant?.reasoning).toBeUndefined();
		expect(assistant).toMatchObject({ thinking_blocks: [{ type: "redacted_thinking", data: trace }] });
	});

	it("seals a held trace before a LiteLLM thinking_blocks chunk", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: trace },
			{ thinking_blocks: [{ type: "thinking", thinking: "litellm thought", signature: "sig123" }] },
			{ content: "done" },
		]);
		expect(result.content[0]).toEqual({ type: "redactedThinking", data: trace, sourceField: "reasoning" });
		expect(result.content[1]).toMatchObject({
			type: "thinking",
			thinking: "litellm thought",
			thinkingSignature: "sig123",
		});
		expect(result.content.some(block => block.type === "thinking" && block.thinking.includes("rt1"))).toBe(false);
	});

	it("captures a cumulative trace that switches reasoning fields mid-trace once", async () => {
		const { result } = await scriptedChat(cumulativeModel, { reasoning: "low" }, [
			{ reasoning_content: "rt1.0.QUJD" },
			{ reasoning: "rt1.0.QUJDREVGRw==" },
			{ content: "done" },
		]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("captures a cumulative mirrored trace once", async () => {
		const { result } = await scriptedChat(cumulativeModel, { reasoning: "low" }, [
			{ reasoning_content: "rt1.0.QUJD", reasoning: "rt1.0.QUJD" },
			{ reasoning_content: "rt1.0.QUJDREVGRw==", reasoning: "rt1.0.QUJDREVGRw==" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("seals a held trace before same-chunk reasoning_details text", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{
				reasoning: trace,
				reasoning_details: [{ type: "reasoning.text", text: "detail thought", index: 0, format: "openai" }],
			},
			{ content: "done" },
		]);
		expect(result.content[0]).toEqual({ type: "redactedThinking", data: trace, sourceField: "reasoning" });
		expect(result.content.some(block => block.type === "thinking" && block.thinking === "detail thought")).toBe(true);
		expect(result.content.some(block => block.type === "thinking" && block.thinking.includes("rt1"))).toBe(false);
	});

	it("seals a second trace in the same turn after intervening text", async () => {
		const second = "rt1.1.WFlaWQ==";
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: trace },
			{ content: "mid" },
			{ reasoning: second },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "mid" },
			{ type: "redactedThinking", data: second, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("flushes a held trace into the partial output when the stream errors mid-trace", async () => {
		// In-band error chunk: processed strictly after the trace chunk, so the
		// hold is pending when the catch's finishOpenBlocksOnError flush runs
		// (the same flush an abort takes).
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
		expect(result.content).toContainEqual({ type: "redactedThinking", data: trace, sourceField: "reasoning" });
		expect(result.content.some(block => block.type === "thinking")).toBe(false);
	});

	it("drops the trace when plain replay lands on a non-configured reasoning field", () => {
		const mixed = testModel({
			id: "subq-savant-mixed-sig",
			api: "openai-completions",
			provider: "subq",
			baseUrl: "https://api.subq.ai/v1",
			reasoning: true,
			compat: {
				encryptedReasoningTrace: true,
				reasoningContentField: "reasoning",
				replayReasoningContent: true,
			},
		});
		const assistant = replay(
			[
				{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
				{ type: "thinking", thinking: "plain thoughts", thinkingSignature: "reasoning_content" },
				{ type: "text", text: "ready" },
			],
			mixed,
		);
		expect(assistant?.reasoning_content).toBe("plain thoughts");
		expect(assistant?.reasoning).toBeUndefined();
		expect(JSON.stringify(assistant)).not.toContain(trace);
	});

	it("ignores a whole-trace mirror arriving under another field in a later frame", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: trace },
			{ reasoning_content: trace },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("ignores a differently-chunked mirror arriving under another field in later frames", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: trace },
			{ reasoning_content: "rt1.0.QUJD" },
			{ reasoning_content: "REVGRw==" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("keeps a complete trace intact when the configured field mirrors it in fragments after arrival on another field", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning_content: trace },
			{ reasoning: "rt1.0.QUJD" },
			{ reasoning: "REVGRw==" },
			{ content: "done" },
		]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
		expect(result.content.some(block => block.type === "thinking")).toBe(false);
		expect(JSON.stringify(result.content)).not.toContain("REVGRw==REVGRw==");
		const assistant = replay(result.content);
		expect(assistant?.reasoning).toBe(trace);
		expect(String(JSON.stringify(assistant))).not.toContain("REVGRw==REVGRw==");
	});

	it("keeps a non-cumulative field switch as a continuation, not a mirror", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning_content: "rt1.0.QUJD" },
			{ reasoning: "REVGRw==" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("replays only the first trace when a turn carries two traces", () => {
		const second = "rt1.1.WFlaWQ==";
		const assistant = replay([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "mid" },
			{ type: "redactedThinking", data: second, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
		expect(assistant?.reasoning).toBe(trace);
		expect(JSON.stringify(assistant)).not.toContain(second);
	});

	it("ignores a repeat whole-trace snapshot from a caught-up mirror field", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: trace },
			{ reasoning_content: trace },
			{ reasoning_content: trace },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("seals a complete held trace before a following plain reasoning delta instead of rendering it", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: trace },
			{ reasoning: "plain followup" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			expect.objectContaining({
				type: "thinking",
				thinking: "plain followup",
				thinkingSignature: "reasoning",
			}),
			{ type: "text", text: "done" },
		]);
	});

	it("seals a complete held trace before a second trace in the next reasoning delta", async () => {
		const second = "rt1.1.WFlaWQ==";
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: trace },
			{ reasoning: second },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "redactedThinking", data: second, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("seals a padded trace before an alphabet-only plaintext delta", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: trace },
			{ reasoning: "plain" },
			{ reasoning: " followup" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			expect.objectContaining({
				type: "thinking",
				thinking: "plain followup",
				thinkingSignature: "reasoning",
			}),
			{ type: "text", text: "done" },
		]);
	});

	it("keeps per-field offsets when an extending mirror takes over as producer", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning_content: "rt1.0.QUJD" },
			{ reasoning: "rt1.0.QUJDREVG" },
			{ reasoning_content: "REVG" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: "rt1.0.QUJDREVG", sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("retains mirror history when a held prefix becomes plain reasoning", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning_content: "r", reasoning: "r" },
			{ reasoning_content: "eady", reasoning: "eady" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			expect.objectContaining({ type: "thinking", thinking: "ready" }),
			{ type: "text", text: "done" },
		]);
	});

	it("replays a trace on its arrival field when only the compat flag is set", () => {
		const flagOnly = testModel({
			id: "subq-flag-only",
			api: "openai-completions",
			provider: "subq",
			baseUrl: "https://api.subq.ai/v1",
			reasoning: true,
			compat: { encryptedReasoningTrace: true },
		});
		const assistant = replay(
			[
				{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
				{ type: "text", text: "ready" },
			],
			flagOnly,
		);
		expect(assistant?.reasoning).toBe(trace);
		expect(assistant?.reasoning_content).toBeUndefined();
	});

	it("seals a padded trace before a following delta that continues with padding then text", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: "rt1.0.QUJDREVGRw" },
			{ reasoning: "==plain followup" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			expect.objectContaining({ type: "thinking", thinking: "plain followup" }),
			{ type: "text", text: "done" },
		]);
	});

	it("keeps mirror offsets when a cumulative snapshot switches producer mid-trace", async () => {
		const { result } = await scriptedChat(cumulativeModel, { reasoning: "low" }, [
			{ reasoning: "rt1.0.QUJD" },
			{ reasoning_content: "rt1.0.QUJDREVG" },
			{ reasoning: "rt1.0.QUJDREVGRw==" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("keeps the displaced producer's offset when an exactly caught-up mirror extends the trace", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning_content: "rt1.0.QUJD" },
			{ reasoning: "rt1.0.QUJD" },
			{ reasoning: "REVG" },
			{ reasoning_content: "REVGRw==" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			{ type: "text", text: "done" },
		]);
	});

	it("renders mirrored plain reasoning once when a displaced producer's hold turns out not to be a trace", async () => {
		const thinking = (content: AssistantMessage["content"]) =>
			content.flatMap(block => (block.type === "thinking" ? [block.thinking] : [])).join("");
		// A mirror that caught up exactly then extends, and one that extends past the hold.
		for (const frames of [
			[{ reasoning_content: "r" }, { reasoning: "r" }, { reasoning: "eady" }],
			[{ reasoning_content: "r" }, { reasoning: "re" }, { reasoning_content: "eady" }],
		]) {
			const { result } = await scriptedChat(model, { reasoning: "low" }, [...frames, { content: "done" }]);
			expect(thinking(result.content), JSON.stringify(frames)).toBe("ready");
		}
	});

	it("keeps both `=` of a split `==` padding in the trace when prose follows in the same delta", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: "rt1.0.QUJDREVGRw=" },
			{ reasoning: "=plain followup" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			expect.objectContaining({ type: "thinking", thinking: "plain followup" }),
			{ type: "text", text: "done" },
		]);
	});

	it("ends a single-`=` trace at its padding when the prose that follows starts with `=`", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: "rt1.0.QUJDREU" },
			{ reasoning: "== 5 is the answer" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: "rt1.0.QUJDREU=", sourceField: "reasoning" },
			expect.objectContaining({ type: "thinking", thinking: "= 5 is the answer" }),
			{ type: "text", text: "done" },
		]);
	});

	it("seals a trace that arrives with prose in the same delta instead of rendering the ciphertext", async () => {
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning: `${trace} then more reasoning` },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			{ type: "redactedThinking", data: trace, sourceField: "reasoning" },
			expect.objectContaining({ type: "thinking", thinking: " then more reasoning" }),
			{ type: "text", text: "done" },
		]);
	});

	it("replays mirrored plain reasoning unchanged when a lagging mirror kept the hold alive", async () => {
		// `reasoning` trails `reasoning_content` by two characters while both look like the start of a trace.
		const { result } = await scriptedChat(model, { reasoning: "low" }, [
			{ reasoning_content: "rt1.5" },
			{ reasoning: "rt1" },
			{ reasoning_content: " hours" },
			{ reasoning: ".5 hours" },
			{ content: "done" },
		]);
		expect(result.content).toEqual([
			expect.objectContaining({ type: "thinking", thinking: "rt1.5 hours" }),
			{ type: "text", text: "done" },
		]);
	});

	it.each([
		["an answer", { content: "x" }, { type: "text", text: "x" }],
		[
			"a tool call",
			{ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }] },
			expect.objectContaining({ type: "toolCall", name: "f" }),
		],
	])(
		"keeps plain reasoning in its open thinking block when a held fragment flushes at %s",
		async (_name, next, tail) => {
			const { result } = await scriptedChat(model, { reasoning: "low" }, [
				{ reasoning: "abc" },
				{ reasoning: "r" },
				next,
			]);
			expect(result.content).toEqual([expect.objectContaining({ type: "thinking", thinking: "abcr" }), tail]);
		},
	);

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
			{ messages: [userMessage("hi")] },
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
});
