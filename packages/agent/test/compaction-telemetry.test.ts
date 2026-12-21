/**
 * OpenTelemetry chat spans around oneshot LLM calls: compaction summaries,
 * handoff document, branch summary. `completeSimple` is spied, so no HTTP.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { compact, generateBranchSummary, generateHandoff, generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { GenAIAttr, GenAIOperation, OmpGenAIAttr, resolveTelemetry } from "@oh-my-pi/pi-agent-core/telemetry";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { makePreparation, SPLIT_TURN, spyComplete, textReply, userMessage } from "./helpers/tagent2";

const MODEL: Model = buildModel({
	id: "mock-model",
	name: "mock-model",
	api: "mock",
	provider: "mock",
	baseUrl: "mock://",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_768,
});

let exporter: InMemorySpanExporter;
let provider: TracerProvider;

beforeEach(() => {
	exporter = new InMemorySpanExporter();
	provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
});

afterEach(async () => {
	await provider.shutdown();
	vi.restoreAllMocks();
});

const telemetry = () =>
	resolveTelemetry(
		{ conversationId: "conv-compaction", tracer: provider.getTracer("compaction-telemetry-test") },
		"s",
	);

function replyWithUsage(text: string, input: number, output: number, cacheRead = 0, cacheWrite = 0): AssistantMessage {
	const reply = textReply(text);
	return { ...reply, usage: { ...reply.usage, input, output, cacheRead, cacheWrite } };
}

const chatSpans = (): ReadableSpan[] =>
	exporter.getFinishedSpans().filter(s => s.attributes[GenAIAttr.OperationName] === GenAIOperation.Chat);

const kindsOf = (spans: ReadableSpan[]) => spans.map(s => s.attributes[OmpGenAIAttr.OneshotKind]).sort();

describe("compaction oneshot telemetry", () => {
	it("tags compact() chat spans with compaction_summary + compaction_short_summary", async () => {
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(replyWithUsage("history summary text", 200, 90, 10, 5))
			.mockResolvedValueOnce(textReply("short summary text"));

		await compact(makePreparation(), MODEL, "test-api-key", undefined, undefined, { telemetry: telemetry() });

		const chats = chatSpans();
		expect(kindsOf(chats)).toEqual(["compaction_short_summary", "compaction_summary"]);
		const history = chats.find(s => s.attributes[OmpGenAIAttr.OneshotKind] === "compaction_summary");
		expect(history?.name).toBe("chat mock-model");
		expect(history?.attributes).toMatchObject({
			[GenAIAttr.ConversationId]: "conv-compaction",
			[GenAIAttr.RequestModel]: "mock-model",
			[GenAIAttr.UsageInputTokens]: 215, // input + cacheRead + cacheWrite
			[GenAIAttr.UsageOutputTokens]: 90,
			[OmpGenAIAttr.AgentStepNumber]: -1,
		});
		expect(history?.status.code).not.toBe(SpanStatusCode.ERROR);
	});

	it("emits one span per split-turn summarizer, and none without telemetry", async () => {
		spyComplete(textReply("ok"));
		await compact(makePreparation(SPLIT_TURN), MODEL, "test-api-key");
		expect(exporter.getFinishedSpans()).toHaveLength(0);

		await compact(makePreparation(SPLIT_TURN), MODEL, "test-api-key", undefined, undefined, {
			telemetry: telemetry(),
		});
		expect(kindsOf(chatSpans())).toEqual([
			"compaction_short_summary",
			"compaction_summary",
			"compaction_turn_prefix",
		]);
	});

	it("records ERROR on the chat span when completeSimple throws", async () => {
		vi.spyOn(ai, "completeSimple").mockRejectedValueOnce(new Error("provider rejected request"));

		await expect(
			generateSummary([userMessage("Hi")], MODEL, 4096, "test-api-key", undefined, undefined, undefined, {
				telemetry: telemetry(),
			}),
		).rejects.toThrow("provider rejected request");

		const [span, ...rest] = chatSpans();
		expect(rest).toHaveLength(0);
		expect(span.attributes[OmpGenAIAttr.OneshotKind]).toBe("compaction_summary");
		expect(span.status.code).toBe(SpanStatusCode.ERROR);
		// finishChatSpan-only attributes must NOT be set on the failure path.
		expect(span.attributes[GenAIAttr.ResponseModel]).toBeUndefined();
		expect(span.attributes[GenAIAttr.UsageInputTokens]).toBeUndefined();
	});
});

describe("handoff and branch summary oneshot telemetry", () => {
	it("tags generateHandoff with kind handoff and toolChoice none", async () => {
		spyComplete(textReply("## Goal\nContinue"));
		await generateHandoff([userMessage("start"), textReply("starting")], MODEL, "test-api-key", {
			systemPrompt: ["Live system prompt"],
			tools: [],
			initiatorOverride: "agent",
			telemetry: telemetry(),
		});

		expect(chatSpans().map(s => s.attributes)).toMatchObject([
			{ [OmpGenAIAttr.OneshotKind]: "handoff", [OmpGenAIAttr.RequestToolChoice]: "none" },
		]);
	});

	it("tags generateBranchSummary with kind branch_summary and its usage", async () => {
		spyComplete(replyWithUsage("branch summary text", 50, 30));
		const timestamp = new Date().toISOString();
		const result = await generateBranchSummary(
			[
				{ type: "message", id: "e1", parentId: null, timestamp, message: userMessage("first") },
				{ type: "message", id: "e2", parentId: "e1", timestamp, message: textReply("response") },
			],
			{ model: MODEL, apiKey: "test-api-key", signal: new AbortController().signal, telemetry: telemetry() },
		);

		expect(result.summary).toContain("branch summary text");
		expect(chatSpans().map(s => s.attributes)).toMatchObject([
			{
				[OmpGenAIAttr.OneshotKind]: "branch_summary",
				[GenAIAttr.UsageInputTokens]: 50,
				[GenAIAttr.UsageOutputTokens]: 30,
			},
		]);
	});
});
