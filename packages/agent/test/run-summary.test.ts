/**
 * Run-level telemetry rollup, asserted through the returned `AgentRunSummary`,
 * the `agent_end` payload, or an in-memory `RecordingTracer`; no OpenTelemetry
 * exporter is registered.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop, agentLoopDetailed } from "@oh-my-pi/pi-agent-core/agent-loop";
import {
	type AgentRunSummary,
	aggregateAgentRunCoverage,
	aggregateAgentRunSummaries,
	emptyAgentRunCoverage,
	emptyAgentRunSummary,
} from "@oh-my-pi/pi-agent-core/run-collector";
import { EXECUTE_TOOL_STATUS_ATTR, GenAIAttr, OmpGenAIAggregateAttr } from "@oh-my-pi/pi-agent-core/telemetry";
import type { AgentEvent, AgentLoopConfig, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AttributeValue, Span, SpanOptions, SpanStatus, Tracer } from "@opentelemetry/api";
import { createUserMessage, earlierSettledOf, withToolCall } from "./helpers";

interface RecordedSpan {
	name: string;
	attributes: Record<string, AttributeValue | undefined>;
	status?: SpanStatus;
	ended: boolean;
}

class RecordingTracer implements Tracer {
	readonly spans: RecordedSpan[] = [];

	startSpan(name: string, options?: SpanOptions): Span {
		const record: RecordedSpan = { name, attributes: { ...options?.attributes }, ended: false };
		this.spans.push(record);
		const span: Span = {
			spanContext: () => ({ traceId: "t", spanId: "s", traceFlags: 0 }),
			setAttribute(key, value) {
				record.attributes[key] = value;
				return span;
			},
			setAttributes(attrs) {
				Object.assign(record.attributes, attrs);
				return span;
			},
			addEvent: () => span,
			addLink: () => span,
			addLinks: () => span,
			setStatus(status) {
				record.status = status;
				return span;
			},
			updateName(newName) {
				record.name = newName;
				return span;
			},
			end() {
				record.ended = true;
			},
			isRecording: () => !record.ended,
			recordException() {},
		};
		return span;
	}

	startActiveSpan(): never {
		throw new Error("startActiveSpan is unused by the run collector tests");
	}

	findSpan(name: string): RecordedSpan | undefined {
		return this.spans.find(s => s.name === name);
	}
}

const convertToLlm = (messages: AgentMessage[]): Message[] =>
	messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];

const usage = (input: number, output: number) => ({ input, output, totalTokens: input + output });
const toolCall = (id: string, name: string) => ({ type: "toolCall" as const, id, name, arguments: { value: "x" } });

function tool(
	name: string,
	execute: AgentTool["execute"] = async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	extra: Partial<AgentTool> = {},
): AgentTool {
	return {
		name,
		label: name,
		description: `test tool ${name}`,
		parameters: type({ value: type("string").optional() }),
		intent: "omit",
		execute,
		...extra,
	};
}

/** Runs a telemetry-enabled detailed loop to completion and returns its rollup. */
async function runDetailed(responses: MockResponse[], tools: AgentTool[] = [], config: Partial<AgentLoopConfig> = {}) {
	const tracer = new RecordingTracer();
	const mock = createMockModel({ responses });
	const detailed = agentLoopDetailed(
		[createUserMessage("hi")],
		{ systemPrompt: ["sys"], messages: [], tools },
		{ model: mock.model, convertToLlm, ...config, telemetry: { tracer, ...config.telemetry } },
		undefined,
		mock.stream,
	);
	for await (const _ of detailed.stream);
	return { tracer, ...(await detailed.detailed()) };
}

/** A steering source that fires once `ready()` holds, then drains exactly once. */
function steerOnce(ready: () => boolean): Partial<AgentLoopConfig> {
	let drained = false;
	return {
		interruptMode: "immediate",
		// The post-tool poll peeks; the boundary dequeues the message once.
		hasSteeringMessages: () => ready() && !drained,
		getSteeringMessages: async () => {
			if (!ready() || drained) return [];
			drained = true;
			return [createUserMessage("steering")];
		},
	};
}

describe("AgentRunSummary delivery", () => {
	it.each([true, false])("agent_end carries telemetry/coverage only when telemetry is set (%p)", async enabled => {
		const tracer = new RecordingTracer();
		const mock = createMockModel({ responses: [{ content: ["ok"], usage: usage(7, 3) }] });
		const events: AgentEvent[] = [];
		const stream = agentLoop(
			[createUserMessage("hi")],
			{ systemPrompt: ["sys"], messages: [], tools: [] },
			{ model: mock.model, convertToLlm, telemetry: enabled ? { tracer } : undefined },
			undefined,
			mock.stream,
		);
		for await (const event of stream) events.push(event);
		const end = events.find((e): e is Extract<AgentEvent, { type: "agent_end" }> => e.type === "agent_end");
		if (enabled) {
			expect(end?.coverage).toBeDefined();
			expect(end?.telemetry).toMatchObject({ stepCount: 1, chats: { total: 1 }, usage: { totalTokens: 10 } });
		} else {
			expect(tracer.spans).toHaveLength(0);
			expect(end?.telemetry).toBeUndefined();
			expect(end?.coverage).toBeUndefined();
		}
	});
});

describe("AgentRunSummary aggregation", () => {
	it("sums tokens and cost across chats, counts stop reasons, and stamps aggregates on invoke_agent", async () => {
		const { telemetry, coverage, tracer } = await runDetailed(
			[
				{ content: [toolCall("a-1", "alpha")], usage: usage(5, 2) },
				{ content: ["wrap"], usage: usage(8, 1) },
			],
			[tool("alpha")],
			{ telemetry: { costEstimator: () => ({ usd: 0.001 }) } },
		);
		expect(coverage).toBeDefined();
		expect(telemetry).toMatchObject({
			chats: { total: 2, byStopReason: { toolUse: 1, stop: 1 } },
			usage: { inputTokens: 13, outputTokens: 3, totalTokens: 16 },
		});
		expect(telemetry?.cost.estimatedUsd).toBeCloseTo(0.002, 6);
		expect(tracer.findSpan("invoke_agent")?.attributes).toMatchObject({
			[OmpGenAIAggregateAttr.ChatsCount]: 2,
			[OmpGenAIAggregateAttr.ToolsCount]: 1,
			[OmpGenAIAggregateAttr.ToolsOkCount]: 1,
			[OmpGenAIAggregateAttr.UsageInputTokensTotal]: 13,
			[OmpGenAIAggregateAttr.UsageTotalTokensTotal]: 16,
			[OmpGenAIAggregateAttr.ToolsInvoked]: ["alpha"],
		});
	});

	it("includes cache_read + cache_write input tokens in the run summary's inputTokens", async () => {
		const { telemetry } = await runDetailed([
			{ content: ["ok"], usage: { input: 7, output: 3, totalTokens: 17, cacheRead: 5, cacheWrite: 2 } },
		]);
		expect(telemetry?.usage).toMatchObject({
			inputTokens: 14,
			cachedInputTokens: 5,
			cacheWriteTokens: 2,
			outputTokens: 3,
		});
	});

	it("aggregates tool outcomes (ok / error / blocked) keyed by name", async () => {
		const { telemetry, tracer } = await runDetailed(
			[
				{ content: [toolCall("t-1", "ok-tool"), toolCall("t-2", "err-tool"), toolCall("t-3", "blocked-tool")] },
				{ content: ["done"] },
			],
			[
				tool("ok-tool"),
				tool("err-tool", async () => {
					throw new Error("err-tool boom");
				}),
				tool("blocked-tool"),
			],
			{
				beforeToolCall: async ctx =>
					ctx.toolCall.name === "blocked-tool" ? { block: true, reason: "policy" } : undefined,
			},
		);
		expect(telemetry?.tools).toMatchObject({
			total: 3,
			ok: 1,
			error: 1,
			blocked: 1,
			byName: { "ok-tool": { ok: 1 }, "err-tool": { error: 1 }, "blocked-tool": { blocked: 1 } },
		});
		// The blocked span carries the explicit blocked status, not generic tool_error.
		expect(tracer.findSpan("execute_tool blocked-tool")?.attributes).toMatchObject({
			[EXECUTE_TOOL_STATUS_ATTR]: "blocked",
			[GenAIAttr.ErrorType]: "tool_blocked",
		});
	});

	it("returns sorted+deduped toolsAvailable / toolsUnused over a multi-step run", async () => {
		const { coverage } = await runDetailed(
			[{ content: [toolCall("t-1", "alpha"), toolCall("t-2", "mu")] }, { content: ["done"] }],
			[tool("zeta"), tool("alpha"), tool("mu")],
		);
		expect(coverage).toMatchObject({
			toolsAvailable: ["alpha", "mu", "zeta"],
			toolsInvoked: ["alpha", "mu"],
			toolsUnused: ["zeta"],
		});
	});
});

describe("aggregateAgentRunSummaries / aggregateAgentRunCoverage", () => {
	const toolCounts = (total: number, ok: number, error: number, totalLatencyMs: number) => ({
		total,
		ok,
		error,
		skipped: 0,
		blocked: 0,
		timeout: 0,
		aborted: 0,
		totalLatencyMs,
	});
	const tokens = (inputTokens: number, outputTokens: number, cachedInputTokens: number, cacheWriteTokens: number) => ({
		inputTokens,
		outputTokens,
		cachedInputTokens,
		cacheWriteTokens,
		reasoningOutputTokens: 0,
		totalTokens: inputTokens + outputTokens + cachedInputTokens + cacheWriteTokens,
	});

	it("is deterministic and sums element-wise across N runs", () => {
		const a: AgentRunSummary = {
			chats: { total: 1, byStopReason: { stop: 1 }, totalLatencyMs: 100 },
			tools: { ...toolCounts(1, 1, 0, 5), byName: { foo: toolCounts(1, 1, 0, 5) } },
			usage: tokens(10, 5, 0, 0),
			cost: { estimatedUsd: 0.005, unavailableReasons: [] },
			errors: { total: 0, byType: {} },
			stepCount: 1,
		};
		const b: AgentRunSummary = {
			chats: { total: 2, byStopReason: { stop: 1, toolUse: 1 }, totalLatencyMs: 250 },
			tools: { ...toolCounts(2, 1, 1, 12), byName: { bar: toolCounts(1, 1, 0, 6), foo: toolCounts(1, 0, 1, 6) } },
			usage: tokens(20, 10, 2, 1),
			cost: { estimatedUsd: 0.01, unavailableReasons: ["mock"] },
			errors: { total: 1, byType: { Error: 1 } },
			stepCount: 2,
		};
		const merged = aggregateAgentRunSummaries([a, b]);
		expect(aggregateAgentRunSummaries([a, b])).toEqual(merged);
		expect(merged).toMatchObject({
			chats: { total: 3, byStopReason: { stop: 2, toolUse: 1 } },
			tools: { total: 3, byName: { foo: { total: 2, error: 1 }, bar: { ok: 1 } } },
			usage: { totalTokens: 48 },
			cost: { unavailableReasons: ["mock"] },
			errors: { total: 1 },
			stepCount: 3,
		});
		expect(merged.cost.estimatedUsd).toBeCloseTo(0.015, 6);
	});

	it("coverage aggregation dedupes, sorts, and recomputes unused", () => {
		const merged = aggregateAgentRunCoverage([
			{
				toolsAvailable: ["alpha", "beta"],
				toolsInvoked: ["alpha"],
				toolsUnused: ["beta"],
				modelsUsed: ["m1"],
				providersUsed: ["p1"],
			},
			{
				toolsAvailable: ["beta", "gamma"],
				toolsInvoked: ["gamma"],
				toolsUnused: ["beta"],
				modelsUsed: ["m2"],
				providersUsed: ["p1"],
			},
		]);
		expect(merged).toEqual({
			toolsAvailable: ["alpha", "beta", "gamma"],
			toolsInvoked: ["alpha", "gamma"],
			toolsUnused: ["beta"],
			modelsUsed: ["m1", "m2"],
			providersUsed: ["p1"],
		});
	});

	it("returns empty constants when given no summaries", () => {
		expect(aggregateAgentRunSummaries([])).toBe(emptyAgentRunSummary());
		expect(aggregateAgentRunCoverage([])).toBe(emptyAgentRunCoverage());
	});
});

describe("run summary edge cases", () => {
	it("onRunEnd errors are reported via onTelemetryWarning and agentLoop().result() still resolves", async () => {
		const warnings: { code: string; message: string }[] = [];
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const stream = agentLoop(
			[createUserMessage("hi")],
			{ systemPrompt: ["sys"], messages: [], tools: [] },
			{
				model: mock.model,
				convertToLlm,
				telemetry: {
					tracer: new RecordingTracer(),
					onRunEnd: () => {
						throw new Error("user code is buggy");
					},
					onTelemetryWarning: ({ code, message }) => void warnings.push({ code, message }),
				},
			},
			undefined,
			mock.stream,
		);
		expect(await stream.result()).toHaveLength(2);
		// `fireOnRunEnd` can run in `runLoop`'s finally, after `result()` resolves: flush the
		// trailing microtasks of the fire-and-forget agent loop before asserting.
		await Bun.sleep(5);
		expect(warnings.some(w => w.code === "on_run_end_failed" && w.message.includes("onRunEnd"))).toBe(true);
	});

	it("counts pre-run-interrupted tools toward tools.skipped or aborted", async () => {
		let fastDone = false;
		const fast = tool("fast", async () => {
			fastDone = true;
			return { content: [{ type: "text", text: "fast-ok" }], details: {} };
		});
		// Exec calls run in parallel; queued steering hard-aborts only interruptible waits.
		const slow = tool(
			"slow",
			async (_id, _args, signal) => {
				const { promise, resolve, reject } = Promise.withResolvers<void>();
				if (!signal) resolve();
				else if (signal.aborted) reject(new Error("aborted"));
				else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				await promise;
				return { content: [{ type: "text", text: "slow-ok" }], details: {} };
			},
			{ interruptible: true },
		);
		const { telemetry } = await runDetailed(
			[{ content: [toolCall("tool-fast", "fast"), toolCall("tool-slow", "slow")] }, { content: ["wrap"] }],
			[fast, slow],
			steerOnce(() => fastDone),
		);
		// The slow tool is interrupted mid-flight (aborted) or before it starts (skipped).
		expect(telemetry?.tools.total).toBe(2);
		expect(telemetry?.tools.ok).toBe(1);
		expect((telemetry?.tools.skipped ?? 0) + (telemetry?.tools.aborted ?? 0)).toBe(1);
	});

	it("counts each interrupted tool call exactly once", async () => {
		// Each call waits for the calls before it, so the steer the first one raises aborts the
		// second and third while they wait; each counts once, as aborted.
		let firstDone = false;
		const fast = tool(
			"fast",
			async (_id, _args, signal, _onUpdate, context) => {
				await earlierSettledOf(context)(() => true);
				signal?.throwIfAborted();
				firstDone = true;
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
			{ interruptible: true },
		);
		const { telemetry } = await runDetailed(
			[
				{ content: [toolCall("c-1", "fast"), toolCall("c-2", "fast"), toolCall("c-3", "fast")] },
				{ content: ["wrap"] },
				{ content: ["after-steering"] },
			],
			[fast],
			{ ...steerOnce(() => firstDone), getToolContext: withToolCall },
		);
		expect(telemetry?.tools).toMatchObject({ total: 3, ok: 1, skipped: 0, aborted: 2 });
	});

	it("records aborted assistant tool calls in coverage.toolsInvoked + tools.aborted", async () => {
		// The wire was cut after the model started emitting tool calls; the loop synthesizes
		// placeholder results, and the summary must reflect that the LLM asked for the tool.
		const { telemetry, coverage } = await runDetailed(
			[{ content: [toolCall("a-1", "alpha"), toolCall("a-2", "alpha")], stopReason: "aborted" }],
			[tool("alpha")],
		);
		expect(telemetry?.tools).toMatchObject({ total: 2, aborted: 2 });
		expect(coverage?.toolsInvoked).toEqual(["alpha"]);
	});

	it("captures a bounded summary when a tool result's details embed a cyclic array", async () => {
		// Previously blew the stack inside `summarizeTelemetryValue` (no array depth guard).
		const cyclic: unknown[] = [1, 2, 3];
		cyclic.push(cyclic);
		const cyclicTool = tool("cyclic", async () => ({
			content: [{ type: "text", text: "ok" }],
			details: { ring: cyclic },
		}));
		const { telemetry, tracer } = await runDetailed(
			[{ content: [toolCall("c-1", "cyclic")] }, { content: ["done"] }],
			[cyclicTool],
			{ telemetry: { captureMessageContent: "summary" } },
		);
		expect(telemetry?.tools).toMatchObject({ total: 1, ok: 1 });
		const captured = tracer.findSpan("execute_tool cyclic")?.attributes[GenAIAttr.ToolCallResult];
		expect(typeof captured).toBe("string");
		// Either `[Circular]` or the depth cap's `{kind:"array",length:N}`: both are bounded.
		expect(String(captured)).toMatch(/Circular|"kind":"array"/);
	});
});
