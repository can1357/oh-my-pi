import { afterEach, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import {
	createCompactionSummaryMessage,
	defaultConvertToLlm,
	generateHandoff,
	generateHandoffFromContext,
	MAX_SUMMARY_TOKENS,
} from "@oh-my-pi/pi-agent-core/compaction";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage } from "./helpers";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
const reply = (text: string, stopReason: AssistantMessage["stopReason"] = "stop") =>
	createAssistantMessage([{ type: "text", text }], stopReason);
const errorReply = (errorMessage: string): AssistantMessage => ({
	...createAssistantMessage([], "error"),
	errorStatus: 400,
	errorMessage,
});

function completedStream(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	stream.end(message);
	return stream;
}

const probeSchema = type({ note: type("string").optional() });
const probeTool: AgentTool<typeof probeSchema> = {
	name: "handoff_probe",
	label: "Handoff Probe",
	description: "Confirms handoff requests keep live tools available.",
	parameters: probeSchema,
	intent: "omit",
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

const handoffContext = () => ({
	systemPrompt: ["Live system prompt"],
	tools: [probeTool],
	messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
});
const routing = { apiKey: "test-key", sessionId: "sess-1:side:42", promptCacheKey: "sess-1" };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("handoff summary injection", () => {
	// Regression: without handoff-specific framing the successor misreads the
	// document's first-person "Next Steps" as fresh user instructions, or tries
	// to write the handoff again.
	const document = "## Goal\nContinue the resize fix.\n\n## Next Steps\n1. Run the focused test";

	function convertedText(method: string): string {
		const message = createCompactionSummaryMessage(document, 1000, new Date().toISOString(), { method });
		const [converted] = defaultConvertToLlm([message]);
		const block = Array.isArray(converted?.content) ? converted.content[0] : undefined;
		if (block?.type !== "text") throw new Error("Expected a leading text block");
		return block.text;
	}

	test("handoff-method summary is framed as the successor's own prior handoff", () => {
		const text = convertedText("handoff");
		expect(text).toContain("<handoff>");
		expect(text).toContain("prior instance");
		expect(text).toContain("NEVER write another handoff document");
		expect(text).toContain(document);
		expect(text).not.toContain("<summary>");
	});

	test("non-handoff methods keep the generic compaction framing", () => {
		const text = convertedText("remote");
		expect(text).toContain("<summary>");
		expect(text).toContain(document);
		expect(text).not.toContain("<handoff>");
	});
});

describe("handoff helpers", () => {
	test("generates handoff with the live cache prefix and tool use disabled", async () => {
		const spy = vi.spyOn(ai, "streamSimple").mockReturnValue(
			completedStream(
				createAssistantMessage([
					{ type: "text", text: "## Goal\nContinue" },
					{ type: "toolCall", id: "call_1", name: "read", arguments: {} },
					{ type: "text", text: "## Next Steps\n1. Run the focused test" },
				]),
			),
		);
		const systemPrompt = ["Live system prompt"];
		const tools: AgentTool[] = [];
		const messages: AgentMessage[] = [{ role: "user", content: "start work", timestamp: 1 }, reply("started")];

		const document = await generateHandoff(messages, model, "test-key", {
			systemPrompt,
			tools,
			customInstructions: "preserve failing test name",
			initiatorOverride: "agent",
			metadata: { session: "handoff-test" },
		});

		expect(document).toBe("## Goal\nContinue\n## Next Steps\n1. Run the focused test");
		expect(spy).toHaveBeenCalledTimes(1);
		const [calledModel, context, options] = spy.mock.calls[0]!;
		expect(calledModel).toBe(model);
		expect(context.systemPrompt).toBe(systemPrompt);
		expect(context.tools).toBe(tools);
		expect(context.messages[0]).toMatchObject({ role: "user", content: "start work" });
		expect(options).toMatchObject({
			apiKey: "test-key",
			reasoning: Effort.High,
			toolChoice: "none",
			initiatorOverride: "agent",
			metadata: { session: "handoff-test" },
		});
		const prompt = context.messages.at(-1)!;
		expect(prompt).toMatchObject({ role: "user", attribution: "agent" });
		expect((prompt.content as { text: string }[])[0]!.text).toContain("preserve failing test name");
	});

	test("generateHandoffFromContext forwards the context and cache routing, overriding reasoning and toolChoice", async () => {
		const spy = vi.spyOn(ai, "streamSimple").mockReturnValue(completedStream(reply("## Goal\nGo")));
		const context = handoffContext();

		const document = await generateHandoffFromContext(context, model, {
			// Caller-provided reasoning/toolChoice must be overridden by the handoff contract.
			streamOptions: { ...routing, reasoning: Effort.Low, toolChoice: "auto" },
			thinkingLevel: ThinkingLevel.Medium,
		});

		expect(document).toBe("## Goal\nGo");
		const [calledModel, calledContext, options] = spy.mock.calls[0]!;
		expect(calledModel).toBe(model);
		expect(calledContext).toBe(context);
		expect(options).toMatchObject({ ...routing, toolChoice: "none", reasoning: Effort.Medium });
	});

	test("generateHandoffFromContext retries auto-only tool_choice rejection with live tools", async () => {
		const spy = vi
			.spyOn(ai, "streamSimple")
			.mockReturnValueOnce(
				completedStream(
					errorReply(
						"400 Bad Request: Only a tool_choice of 'auto' is supported for this model; param=tool_choice",
					),
				),
			)
			.mockReturnValueOnce(completedStream(reply("## Goal\nRecovered on retry")));
		const context = handoffContext();

		const document = await generateHandoffFromContext(context, model, {
			streamOptions: routing,
			thinkingLevel: ThinkingLevel.Medium,
		});

		expect(document).toBe("## Goal\nRecovered on retry");
		expect(spy.mock.calls.map(([, ctx, options]) => [ctx, options?.toolChoice])).toEqual([
			[context, "none"],
			[context, "auto"],
		]);
		expect(spy.mock.calls[1]![2]).toMatchObject({ ...routing, reasoning: Effort.Medium });
	});

	test("generateHandoffFromContext never retries with callable tools on the live session", async () => {
		const spy = vi
			.spyOn(ai, "streamSimple")
			.mockReturnValue(
				completedStream(
					errorReply(
						"400 Bad Request: Only a tool_choice of 'auto' is supported for this model; param=tool_choice",
					),
				),
			);
		await expect(
			generateHandoffFromContext(handoffContext(), model, { streamOptions: routing, liveSession: true }),
		).rejects.toThrow("tool_choice");
		expect(spy.mock.calls.map(([, , options]) => options?.toolChoice)).toEqual(["none"]);
	});

	test("generateHandoffFromContext resends a transient failure on a fork but never on the live session", async () => {
		const overloaded = () => ({ ...errorReply("529 overloaded_error: Overloaded"), errorStatus: 529 });
		const spy = vi
			.spyOn(ai, "streamSimple")
			.mockReturnValueOnce(completedStream(overloaded()))
			.mockReturnValue(completedStream(reply("## Goal\nGo")));
		const run = (liveSession: boolean) =>
			generateHandoffFromContext(handoffContext(), model, {
				streamOptions: routing,
				liveSession,
				autoTriggered: true,
			});
		expect(await run(false)).toBe("## Goal\nGo");
		expect(spy).toHaveBeenCalledTimes(2);

		spy.mockClear();
		spy.mockReturnValueOnce(completedStream(overloaded()));
		await expect(run(true)).rejects.toThrow("Overloaded");
		expect(spy).toHaveBeenCalledTimes(1);
	});

	test("generateHandoffFromContext surfaces unrelated provider 400 without retrying", async () => {
		const spy = vi
			.spyOn(ai, "streamSimple")
			.mockReturnValueOnce(completedStream(errorReply("400 Bad Request: unsupported max_tokens; param=max_tokens")));

		const promise = generateHandoffFromContext(handoffContext(), model, {
			streamOptions: routing,
			thinkingLevel: ThinkingLevel.Medium,
		});

		await expect(promise).rejects.toThrow("unsupported max_tokens");
		expect(spy).toHaveBeenCalledTimes(1);
	});

	test("rejects a completed handoff whose reported output exceeds the budget even when its text fits", async () => {
		const message = reply("## Goal\nContinue");
		message.usage.output = MAX_SUMMARY_TOKENS + 1;
		await expect(
			generateHandoffFromContext(handoffContext(), model, {
				streamOptions: routing,
				streamImpl: () => completedStream(message),
			}),
		).rejects.toThrow("output exceeded");
	});

	test("generateHandoffFromContext keeps a conversation-shaped request's reasoning", async () => {
		const streamImpl = vi.spyOn(ai, "streamSimple").mockReturnValue(completedStream(reply("## Goal\nContinue")));
		await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test-key", reasoning: Effort.Low },
			thinkingLevel: ThinkingLevel.Medium,
			conversationShaped: true,
		});
		expect(streamImpl.mock.calls[0]![2]?.reasoning).toBe(Effort.Low);
	});

	test("generateHandoffFromContext rejects output cut off at the length limit without retrying", async () => {
		const streamImpl = vi.fn(() => completedStream(reply("## Next Steps\nContinue by", "length")));
		const promise = generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test-key" },
			streamImpl,
		});
		await expect(promise).rejects.toThrow(
			"Handoff generation failed: model output ended incomplete (stopReason: length)",
		);
		expect(streamImpl).toHaveBeenCalledTimes(1);
	});
});

describe("Codex handoff over SSE", () => {
	const codex = getBundledModel("openai-codex", "gpt-6.3-astra");
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } };
	const apiKey = `aaa.${Buffer.from(JSON.stringify(claims)).toBase64()}.bbb`;
	const item = { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] };

	function sse(...events: object[]): Uint8Array {
		return new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
	}

	function startText(delta: string): Uint8Array {
		return sse(
			{ type: "response.output_item.added", item },
			{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
			{ type: "response.output_text.delta", delta },
		);
	}

	test("aborts an oversized document while the wire request has no output cap and the stream is still open", async () => {
		const header = "## Goal\nContinue the original work.\n";
		const details = Array.from({ length: 4_000 }, (_, i) => ` step ${i} covers ${i * 961_748_941}\n`).join("");
		const fetch = vi.fn<ai.FetchImpl>(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(startText(header));
							controller.enqueue(sse({ type: "response.output_text.delta", delta: details.slice(0, 40_000) }));
							controller.enqueue(sse({ type: "response.output_text.delta", delta: details.slice(40_000) }));
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		await expect(
			generateHandoffFromContext(handoffContext(), codex, {
				streamOptions: { apiKey, preferWebsockets: false, signal: AbortSignal.timeout(2_000), fetch },
				autoTriggered: true,
			}),
		).rejects.toThrow("output exceeded");
		expect(fetch).toHaveBeenCalledTimes(1);
		const init = fetch.mock.calls[0]?.[1];
		expect(init?.signal?.aborted).toBe(true);
		const body = init?.body;
		if (typeof body !== "string" && !(body instanceof Uint8Array)) throw new Error("Missing Codex body");
		const wire = JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(Bun.zstdDecompressSync(body)));
		expect(wire).not.toHaveProperty("max_output_tokens");
		expect(wire).not.toHaveProperty("max_completion_tokens");
	});

	test("does not resend an automatic handoff after a socket reset interrupts generation", async () => {
		const reset = "ECONNRESET: The socket connection was closed unexpectedly.";
		const fetch = vi.fn<ai.FetchImpl>(async () => {
			let started = false;
			return new Response(
				new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							if (started) controller.error(new Error(reset));
							else {
								started = true;
								controller.enqueue(startText("## Goal\nUnfinished"));
							}
						},
					},
					{ highWaterMark: 0 },
				),
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		const outcome = await generateHandoffFromContext(handoffContext(), codex, {
			streamOptions: { apiKey, preferWebsockets: false, fetch },
			autoTriggered: true,
		}).catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(Error);
		expect(String(outcome)).toContain(reset);
		expect(AIError.retriable(AIError.classify(outcome))).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
