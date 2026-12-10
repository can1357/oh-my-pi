/**
 * OpenTelemetry instrumentation in the agent loop, captured synchronously with
 * an InMemorySpanExporter.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop, TerminalToolResult } from "@oh-my-pi/pi-agent-core/agent-loop";
import {
	type ChatUsageEvent,
	type CostEstimatorContext,
	classifyGatewayResponseCacheStatus,
	detectGatewayFromHeaders,
	type GatewayResponseCacheStatus,
	GenAIAttr,
	GenAIOperation,
	OpenAIAttr,
	OmpGenAIAttr,
	recordHandoff,
	recordManualChatTelemetry,
	resolveTelemetry,
	type TelemetryHookContext,
} from "@oh-my-pi/pi-agent-core/telemetry";
import type { AgentLoopConfig, AgentMessage, AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessageEvent, Message, Usage } from "@oh-my-pi/pi-ai";
import {
	createMockModel,
	type MockModel,
	type MockModelOptions,
	type MockResponse,
} from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { type Context, context, createContextKey, ROOT_CONTEXT, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { suppressTracing } from "@opentelemetry/core";
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { createUserMessage } from "./helpers";

declare module "@oh-my-pi/pi-agent-core/types" {
	interface CustomAgentMessages {
		otelTestPrompt: { role: "custom"; customType: "otel-test-prompt"; content: string; timestamp: number };
	}
}

const exporter = new InMemorySpanExporter();
let provider: TracerProvider;

beforeAll(() => {
	trace.disable();
	context.disable();
	context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
	provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
	trace.setGlobalTracerProvider(provider);
});

afterEach(() => {
	exporter.reset();
});

afterAll(async () => {
	await provider.shutdown();
	context.disable();
	trace.disable();
});

const convertToLlm = (messages: AgentMessage[]): Message[] =>
	messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];

const findSpan = (name: string): ReadableSpan | undefined => exporter.getFinishedSpans().find(s => s.name === name);
const spansByName = (name: string): ReadableSpan[] => exporter.getFinishedSpans().filter(s => s.name === name);

const toolSchema = type({ value: type("string") });
function tool(
	name: string,
	execute: AgentTool<typeof toolSchema>["execute"] = async () => ({
		content: [{ type: "text", text: "ok" }],
		details: {},
	}),
	description = "",
): AgentTool<typeof toolSchema> {
	return { name, label: name, description, parameters: toolSchema, execute };
}

/** A tool call to `name` followed by a plain "done" answer. */
const toolTurns = (name: string): MockResponse[] => [
	{ content: [{ type: "toolCall", id: "tc-1", name, arguments: { value: "x" } }] },
	{ content: ["done"] },
];

interface RunOptions {
	model?: MockModelOptions;
	systemPrompt?: string[];
	tools?: AgentTool[];
	stream?: (mock: MockModel) => StreamFn;
	signal?: AbortSignal;
	inputs?: AgentMessage[];
	history?: AgentMessage[];
}

/** Runs one telemetry-enabled loop turn over a scripted mock model and returns its chat span. */
async function run(responses: MockResponse[], config: Partial<AgentLoopConfig> = {}, options: RunOptions = {}) {
	const mock = createMockModel({ id: "mock-model", provider: "mock-provider", ...options.model, responses });
	const loop = agentLoop(
		options.inputs ?? [createUserMessage("hi")],
		{ systemPrompt: options.systemPrompt ?? [], messages: options.history ?? [], tools: options.tools ?? [] },
		{ model: mock.model, convertToLlm, telemetry: {}, ...config },
		options.signal,
		options.stream?.(mock) ?? mock.stream,
	);
	for await (const _ of loop);
	return { mock, chat: findSpan(`chat ${mock.id}`) };
}

/** Relays `mock`'s stream, rewriting each event with `rewrite`. */
const relay =
	(rewrite: (event: AssistantMessageEvent) => AssistantMessageEvent) =>
	(mock: MockModel): StreamFn =>
	(model, ctx, options) => {
		const out = new AssistantMessageEventStream();
		void (async () => {
			for await (const event of mock.stream(model, ctx, options)) out.push(rewrite(event));
		})();
		return out;
	};

function collectUsage(): { events: ChatUsageEvent[]; onChatUsage: (event: ChatUsageEvent) => void } {
	const events: ChatUsageEvent[] = [];
	return { events, onChatUsage: event => void events.push(event) };
}

const fullUsage = (fields: Partial<Usage>): Usage => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	...fields,
});

describe("agent-loop OTEL instrumentation", () => {
	it("emits no spans when telemetry is unset (zero-cost path)", async () => {
		await run([{ content: ["ok"] }], { telemetry: undefined });
		expect(exporter.getFinishedSpans()).toHaveLength(0);
	});

	it("adds a launcher parent without discarding active context values", async () => {
		const key = createContextKey("agent-loop-test");
		let invocationContext: Context | undefined;
		const launcher = trace.getTracer("launcher").startSpan("launcher");
		const launcherContext = trace.setSpan(ROOT_CONTEXT, launcher);
		const tracer = provider.getTracer("parent-context-test");
		await context.with(ROOT_CONTEXT.setValue(key, "active"), () =>
			run([{ content: ["ok"] }], {
				telemetry: {
					parentContext: launcherContext,
					tracer: {
						startSpan(name, options, parentContext) {
							if (name === "invoke_agent") invocationContext = parentContext;
							return tracer.startSpan(name, options, parentContext);
						},
						startActiveSpan: tracer.startActiveSpan.bind(tracer),
					},
				},
			}),
		);
		launcher.end();
		expect(invocationContext?.getValue(key)).toBe("active");
		expect(findSpan("invoke_agent")?.parentSpanContext?.spanId).toBe(launcher.spanContext().spanId);
	});

	it.each([true, false])("preserves launcher suppression with a valid parent: %s", async hasParent => {
		const launcher = hasParent ? trace.getTracer("launcher").startSpan("launcher") : undefined;
		const parentContext = suppressTracing(launcher ? trace.setSpan(ROOT_CONTEXT, launcher) : ROOT_CONTEXT);
		await context.with(ROOT_CONTEXT, () => run([{ content: ["done"] }], { telemetry: { parentContext } }));
		launcher?.end();
		expect(exporter.getFinishedSpans().map(span => span.name)).toEqual(hasParent ? ["launcher"] : []);
	});
	it("emits invoke_agent → chat hierarchy with OTEL and omp.gen_ai extension attributes", async () => {
		const usage = { input: 12, output: 34, cacheRead: 5, cacheWrite: 7, totalTokens: 58, reasoningTokens: 11 };
		const { chat } = await run(
			[{ content: ["hello"], usage }],
			{
				sessionId: "conv-42",
				temperature: 0.7,
				topP: 0.95,
				maxTokens: 1024,
				presencePenalty: 0.1,
				telemetry: { agent: { id: "agent-1", name: "researcher", description: "test-agent" } },
			},
			{ systemPrompt: ["you are helpful"] },
		);

		const invoke = findSpan("invoke_agent researcher")!;
		expect(chat?.parentSpanContext?.spanId).toBe(invoke.spanContext().spanId);
		expect(invoke.attributes).toMatchObject({
			[GenAIAttr.OperationName]: GenAIOperation.InvokeAgent,
			[GenAIAttr.AgentId]: "agent-1",
			[GenAIAttr.AgentName]: "researcher",
			[GenAIAttr.AgentDescription]: "test-agent",
			[GenAIAttr.ConversationId]: "conv-42",
			[OmpGenAIAttr.AgentStepCount]: 1,
		});
		expect(chat?.attributes).toMatchObject({
			[GenAIAttr.OperationName]: GenAIOperation.Chat,
			[GenAIAttr.ProviderName]: "mock-provider",
			[GenAIAttr.RequestModel]: "mock-model",
			[GenAIAttr.RequestMaxTokens]: 1024,
			[GenAIAttr.RequestTemperature]: 0.7,
			[GenAIAttr.RequestTopP]: 0.95,
			[GenAIAttr.RequestPresencePenalty]: 0.1,
			[OmpGenAIAttr.AgentStepNumber]: 0,
			[GenAIAttr.RequestStream]: true,
			[GenAIAttr.OutputType]: "text",
			[GenAIAttr.ResponseModel]: "mock-model",
			[GenAIAttr.ResponseFinishReasons]: ["stop"],
			[GenAIAttr.UsageInputTokens]: 24,
			[GenAIAttr.UsageOutputTokens]: 34,
			[OmpGenAIAttr.UsageTotalTokens]: 58,
			[GenAIAttr.UsageCacheReadInputTokens]: 5,
			[GenAIAttr.UsageCacheCreationInputTokens]: 7,
			[GenAIAttr.UsageReasoningOutputTokens]: 11,
		});
		expect(chat?.attributes[GenAIAttr.RequestChoiceCount]).toBeUndefined();
	});

	it("normalizes provider and service-tier attributes to OTEL keys", async () => {
		const google = await run([{ content: ["ok"] }], {}, { model: { id: "gemini-mock", provider: "google" } });
		expect(google.chat?.attributes[GenAIAttr.ProviderName]).toBe("gcp.gemini");
		expect(google.chat?.attributes["gen_ai.system"]).toBeUndefined();

		const openAi = await run(
			[{ content: ["ok"] }],
			{ serviceTier: "priority" },
			{ model: { id: "gpt-mock", provider: "openai" } },
		);
		expect(openAi.chat?.attributes[OpenAIAttr.RequestServiceTier]).toBe("priority");
		expect(openAi.chat?.attributes["gen_ai.request.service_tier"]).toBe("priority");
	});

	it("reports the model a router served as gen_ai.response.model", async () => {
		const model = { id: "group/fast", provider: "magpie" };
		const served = (await run([{ content: ["ok"], upstreamModel: "kimi-k3" }], {}, { model })).chat;
		exporter.reset();
		const unreported = (await run([{ content: ["ok"] }], {}, { model })).chat;

		expect(served?.attributes[GenAIAttr.RequestModel]).toBe("group/fast");
		expect(served?.attributes[GenAIAttr.ResponseModel]).toBe("kimi-k3");
		expect(unreported?.attributes[GenAIAttr.ResponseModel]).toBe("group/fast");
	});

	it("reports a promoted fallback model over a declined primary's upstream model", async () => {
		// A server-side fallback promotes `model` to the fallback that served the turn, while
		// `upstreamModel` still holds the id the declined primary's signed thinking named.
		const { chat } = await run(
			[{ content: ["ok"] }],
			{},
			{
				model: { id: "claude-primary", provider: "anthropic" },
				stream: relay(event =>
					event.type === "done"
						? {
								...event,
								message: { ...event.message, model: "claude-fallback", upstreamModel: "claude-primary-0915" },
							}
						: event,
				),
			},
		);
		expect(chat?.attributes[GenAIAttr.ResponseModel]).toBe("claude-fallback");
	});

	it("emits execute_tool spans parented to invoke_agent and propagates the tool's active context", async () => {
		const alpha = tool(
			"alpha",
			async () => {
				trace.getTracer("user-tool").startSpan("user-work-inside-tool").end();
				return { content: [{ type: "text", text: "alpha-result" }], details: {} };
			},
			"echoes input",
		);
		await run(toolTurns("alpha"), { telemetry: { captureMessageContent: true } }, { tools: [alpha] });

		const invoke = findSpan("invoke_agent")!;
		const toolSpan = findSpan("execute_tool alpha")!;
		expect(spansByName("chat mock-model")).toHaveLength(2);
		expect(toolSpan.parentSpanContext?.spanId).toBe(invoke.spanContext().spanId);
		expect(findSpan("user-work-inside-tool")?.parentSpanContext?.spanId).toBe(toolSpan.spanContext().spanId);
		expect(toolSpan.attributes).toMatchObject({
			[GenAIAttr.OperationName]: GenAIOperation.ExecuteTool,
			[GenAIAttr.ToolName]: "alpha",
			[GenAIAttr.ToolCallId]: "tc-1",
			[GenAIAttr.ToolType]: "function",
			[GenAIAttr.ToolDescription]: "echoes input",
		});
		expect(toolSpan.status.code).toBe(SpanStatusCode.OK);
		expect(toolSpan.attributes["openinference.span.kind"]).toBe("TOOL");
		expect(toolSpan.attributes["input.mime_type"]).toBe("application/json");
		expect(JSON.parse(toolSpan.attributes["input.value"] as string)).toMatchObject({ value: "x" });
		expect(JSON.parse(toolSpan.attributes["output.value"] as string)).toMatchObject({
			content: [{ type: "text", text: "alpha-result" }],
		});
		expect(invoke.status.code).toBe(SpanStatusCode.OK);
		expect(spansByName("chat mock-model").map(span => span.status.code)).toEqual([
			SpanStatusCode.OK,
			SpanStatusCode.OK,
		]);
		// omp.gen_ai.agent.step.count counts chat completions
		expect(invoke.attributes[OmpGenAIAttr.AgentStepCount]).toBe(2);
	});

	it("sanitizes thrown exception names, messages, and stacks before export", async () => {
		const privateValue = "private-exception-value";
		const redact = (text: string) => text.replaceAll(privateValue, "@@keyed@@");
		await run(
			toolTurns("fail"),
			{
				sanitizeToolText: redact,
				transformToolResult: result => ({
					...result,
					content: result.content.map(block =>
						block.type === "text" ? { ...block, text: redact(block.text) } : block,
					),
				}),
			},
			{
				tools: [
					tool("fail", async () => {
						const error = new Error(`message: ${privateValue}`);
						error.name = `class: ${privateValue}`;
						error.stack = `stack: ${privateValue}`;
						throw error;
					}),
				],
			},
		);

		const span = findSpan("execute_tool fail");
		expect(span?.status).toMatchObject({ code: SpanStatusCode.ERROR, message: "message: @@keyed@@" });
		expect(span?.attributes[GenAIAttr.ErrorType]).toBe("class: @@keyed@@");
		expect(span?.events.find(event => event.name === "exception")?.attributes).toMatchObject({
			"exception.type": "class: @@keyed@@",
			"exception.message": "message: @@keyed@@",
			"exception.stacktrace": "stack: @@keyed@@",
		});
	});

	it("records ERROR status + exception when a tool throws", async () => {
		const fail = tool("fail", async () => {
			throw new Error("boom");
		});
		await run(toolTurns("fail"), {}, { tools: [fail] });

		const toolSpan = findSpan("execute_tool fail");
		expect(toolSpan?.status.code).toBe(SpanStatusCode.ERROR);
		expect(toolSpan?.attributes[GenAIAttr.ErrorType]).toBe("Error");
		expect(toolSpan?.events.some(e => e.name === "exception")).toBe(true);
		expect(findSpan("invoke_agent")?.status).toEqual({
			code: SpanStatusCode.ERROR,
			message: expect.stringContaining("tools failed"),
		});
	});

	it("emits ERROR status on chat spans when stopReason is error", async () => {
		const { chat } = await run([{ throw: "provider returned 500" }]);
		expect(chat?.status.code).toBe(SpanStatusCode.ERROR);
		expect(chat?.attributes[GenAIAttr.ErrorType]).toBe("error");
		expect(chat?.attributes[GenAIAttr.ResponseFinishReasons]).toEqual(["error"]);
		expect(findSpan("invoke_agent")?.status.code).toBe(SpanStatusCode.ERROR);
	});

	it("uses the provider status code as the error type when available", async () => {
		const { chat } = await run(
			[{ throw: "provider returned 503" }],
			{},
			{
				stream: relay(event =>
					event.type === "error" ? { ...event, error: { ...event.error, errorStatus: 503 } } : event,
				),
			},
		);
		expect(chat?.attributes[GenAIAttr.ErrorType]).toBe("503");
		expect(findSpan("invoke_agent")?.attributes[GenAIAttr.ErrorType]).toBe("503");
	});

	it("marks blocked tools and their invocation as errors even when the model recovers", async () => {
		await run(
			toolTurns("guarded"),
			{ beforeToolCall: async () => ({ block: true, reason: "blocked by policy" }) },
			{ tools: [tool("guarded")] },
		);
		expect(findSpan("execute_tool guarded")?.attributes[GenAIAttr.ErrorType]).toBe("tool_blocked");
		expect(findSpan("invoke_agent")?.attributes[GenAIAttr.ErrorType]).toBe("tool_failure");
		expect(findSpan("invoke_agent")?.status.code).toBe(SpanStatusCode.ERROR);
	});

	it("reports cancellation and deadlines on the invoking span", async () => {
		await run([{ content: ["must not be sent"] }], {}, { signal: AbortSignal.abort() });
		expect(findSpan("invoke_agent")?.status.code).toBe(SpanStatusCode.ERROR);
		expect(findSpan("invoke_agent")?.attributes[GenAIAttr.ErrorType]).toBe("aborted");

		exporter.reset();
		await run([{ content: ["must not be sent"] }], { deadline: Date.now() - 1 });
		expect(findSpan("invoke_agent")?.status).toEqual({
			code: SpanStatusCode.ERROR,
			message: "Agent deadline exceeded",
		});
		expect(findSpan("invoke_agent")?.attributes[GenAIAttr.ErrorType]).toBe("deadline_exceeded");
	});

	it("reports a pre-model refusal even when no assistant turn opened", async () => {
		await run([], {
			telemetry: { captureMessageContent: false },
			beforeModelCall: () => ({ stop: true, reason: "Refusal may contain private input" }),
		});
		const invoke = findSpan("invoke_agent");
		expect(invoke?.status).toEqual({ code: SpanStatusCode.ERROR, message: "Stopped before model call" });
		expect(invoke?.attributes[GenAIAttr.ErrorType]).toBe("request_refused");
		expect(findSpan("chat mock-model")).toBeUndefined();
	});

	it("reports a deadline that closes a pending pre-model gate", async () => {
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now);
		const deadline = now + 60;
		let enteredGate = false;
		try {
			await run([], {
				deadline,
				beforeModelCall: async (_context, signal) => {
					enteredGate = true;
					clock.mockReturnValue(deadline);
					const { promise, resolve } = Promise.withResolvers<void>();
					signal?.addEventListener("abort", () => resolve(), { once: true });
					await promise;
				},
			});
		} finally {
			clock.mockRestore();
		}
		expect(enteredGate).toBe(true);
		const invoke = findSpan("invoke_agent");
		expect(invoke?.status.code).toBe(SpanStatusCode.ERROR);
		expect(invoke?.attributes[GenAIAttr.ErrorType]).toBe("deadline_exceeded");
	});

	it.each(["onBeforeYield", "getFollowUpMessages"] as const)(
		"keeps a completed reply when the deadline passes in %s",
		async hook => {
			const now = Date.now();
			const clock = spyOn(Date, "now").mockReturnValue(now);
			const crossDeadline = () => {
				clock.mockReturnValue(now + 60_001);
			};
			try {
				await run([{ content: ["done"] }], {
					deadline: now + 60_000,
					...(hook === "onBeforeYield"
						? { onBeforeYield: crossDeadline }
						: {
								getFollowUpMessages: async () => {
									crossDeadline();
									return [];
								},
							}),
					telemetry: { captureMessageContent: true },
				});
			} finally {
				clock.mockRestore();
			}
			const invoke = findSpan("invoke_agent");
			expect(invoke?.status.code).toBe(SpanStatusCode.OK);
			expect(invoke?.attributes["input.value"]).toBe("hi");
			expect(invoke?.attributes["output.value"]).toBe("done");
			expect(invoke?.attributes[OmpGenAIAttr.AgentDeadlineAfterReply]).toBe(
				hook === "onBeforeYield" ? true : undefined,
			);
		},
	);

	it("retains a completed reply and records the deadline without consuming queued follow-ups", async () => {
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now);
		const queued: AgentMessage[] = [];
		const deadline = now + 60_000;
		try {
			await run([{ content: ["done"] }], {
				deadline,
				onBeforeYield: () => {
					queued.push(createUserMessage("follow-up"));
					clock.mockReturnValue(deadline);
				},
				getFollowUpMessages: async () => queued.splice(0),
				telemetry: { captureMessageContent: true },
			});
		} finally {
			clock.mockRestore();
		}
		expect(queued).toHaveLength(1);
		const invoke = findSpan("invoke_agent");
		expect(invoke?.status.code).toBe(SpanStatusCode.OK);
		expect(invoke?.attributes[OmpGenAIAttr.AgentDeadlineAfterReply]).toBe(true);
		expect(invoke?.attributes["output.value"]).toBe("done");
	});

	it("records a deadline between queue polls when a reply was already delivered", async () => {
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now);
		const deadline = now + 60;
		const queued = [createUserMessage("follow-up")];
		let atYield = false;
		try {
			await run([{ content: ["done"] }], {
				deadline,
				onBeforeYield: () => {
					atYield = true;
				},
				getSteeringMessages: async signal => {
					if (atYield && signal) {
						const { promise, resolve } = Promise.withResolvers<void>();
						signal.addEventListener("abort", () => resolve(), { once: true });
						clock.mockReturnValue(deadline);
						await promise;
					}
					return [];
				},
				getFollowUpMessages: async () => queued.splice(0),
				telemetry: { captureMessageContent: true },
			});
		} finally {
			clock.mockRestore();
		}
		expect(queued).toHaveLength(1);
		const invoke = findSpan("invoke_agent");
		expect(invoke?.status.code).toBe(SpanStatusCode.OK);
		expect(invoke?.attributes[OmpGenAIAttr.AgentDeadlineAfterReply]).toBe(true);
		expect(invoke?.attributes["output.value"]).toBe("done");
	});

	it("reports a deadline that prevents recovery from a truncated tool-call turn", async () => {
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now);
		const deadline = now + 60_000;
		try {
			await run(
				[
					{
						content: [
							"working",
							{ type: "toolCall", id: "truncated", name: "lookup", arguments: { value: "x" } },
						],
						stopReason: "length",
					},
				],
				{ deadline, telemetry: { captureMessageContent: true } },
				{
					tools: [tool("lookup")],
					stream: relay(event => {
						if (event.type === "done") clock.mockReturnValue(deadline);
						return event;
					}),
				},
			);
		} finally {
			clock.mockRestore();
		}
		const invoke = findSpan("invoke_agent");
		expect(invoke?.attributes[GenAIAttr.ErrorType]).toBe("deadline_exceeded");
		expect(invoke?.attributes["output.value"]).toBeUndefined();
		expect(findSpan("execute_tool lookup")).toBeUndefined();
	});

	it("reports a deadline when unfinished tool work still needs another model call", async () => {
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now);
		const deadline = now + 60_000;
		try {
			await run(
				toolTurns("lookup"),
				{
					deadline,
					onTurnEnd: async () => {
						clock.mockReturnValue(deadline);
					},
					telemetry: { captureMessageContent: true },
				},
				{ tools: [tool("lookup")] },
			);
		} finally {
			clock.mockRestore();
		}
		const invoke = findSpan("invoke_agent");
		expect(invoke?.attributes[GenAIAttr.ErrorType]).toBe("deadline_exceeded");
		expect(invoke?.attributes["output.value"]).toBeUndefined();
		expect(spansByName("chat mock-model")).toHaveLength(1);
	});

	it("records an uncaught loop exception without losing its status or event", async () => {
		await expect(
			run(
				[{ content: ["working", { type: "toolCall", id: "tc-1", name: "lookup", arguments: { value: "x" } }] }],
				{
					telemetry: { captureMessageContent: true },
					beforeModelCall: async ({ messages }) => {
						if (messages.some(message => message.role === "toolResult")) throw new Error("queue unavailable");
					},
				},
				{ tools: [tool("lookup")] },
			),
		).rejects.toThrow("queue unavailable");
		const invoke = findSpan("invoke_agent");
		expect(invoke?.status).toEqual({ code: SpanStatusCode.ERROR, message: "queue unavailable" });
		expect(invoke?.events.map(event => event.name)).toContain("exception");
		expect(invoke?.attributes["output.value"]).toBeUndefined();
	});

	it("preserves a non-Error rejection and closes its agent span", async () => {
		const rejection = Object.create(null);
		await expect(
			run([], {
				getSteeringMessages: async () => {
					throw rejection;
				},
			}),
		).rejects.toBe(rejection);
		expect(findSpan("invoke_agent")?.status).toEqual({ code: SpanStatusCode.ERROR, message: "Agent run failed" });
	});

	it.each([
		[true, false],
		[false, false],
		[true, true],
	])("exports only delivered terminal output (capture=%s, submitted=%s)", async (capture, submitted) => {
		const controller = new AbortController();
		const output = { answer: [1, 2] };
		await run(
			[{ content: ["working", { type: "toolCall", id: "submit-1", name: "submit", arguments: { value: "x" } }] }],
			{
				telemetry: { captureMessageContent: capture },
				afterToolCall: async ({ result }) => {
					controller.abort(new TerminalToolResult(result.details, false, submitted ? true : undefined));
				},
			},
			{
				tools: [tool("submit", async () => ({ content: [{ type: "text", text: "submitted" }], details: output }))],
				signal: controller.signal,
			},
		);
		const invoke = findSpan("invoke_agent")!;
		expect(invoke.status.code).toBe(SpanStatusCode.OK);
		expect(spansByName("chat mock-model")).toHaveLength(1);
		if (submitted) {
			expect(invoke.attributes[OmpGenAIAttr.AgentOutputDisposition]).toBe("submitted");
			expect(invoke.attributes["output.value"]).toBeUndefined();
		} else if (capture) {
			expect(invoke.attributes["output.mime_type"]).toBe("application/json");
			expect(JSON.parse(invoke.attributes["output.value"] as string)).toEqual(output);
		} else {
			for (const span of exporter.getFinishedSpans()) {
				expect(Object.keys(span.attributes)).not.toContain("input.value");
				expect(Object.keys(span.attributes)).not.toContain("output.value");
				expect(span.attributes[GenAIAttr.ToolCallArguments]).toBeUndefined();
				expect(span.attributes[GenAIAttr.ToolCallResult]).toBeUndefined();
			}
		}
	});

	it("captures request/response content when captureMessageContent is true", async () => {
		const { chat } = await run(
			[{ content: ["First paragraph.", "Second paragraph."] }],
			{ telemetry: { captureMessageContent: true } },
			{ systemPrompt: ["sys-instruction"] },
		);
		const json = (key: string) => JSON.parse(chat?.attributes[key] as string);
		expect(json(GenAIAttr.InputMessages)).toEqual([{ role: "user", parts: [{ type: "text", content: "hi" }] }]);
		expect(json(GenAIAttr.OutputMessages)).toEqual([
			{
				role: "assistant",
				parts: [
					{ type: "text", content: "First paragraph." },
					{ type: "text", content: "Second paragraph." },
				],
				finish_reason: "stop",
			},
		]);
		expect(json(GenAIAttr.SystemInstructions)).toEqual([{ type: "text", content: "sys-instruction" }]);
		expect(findSpan("invoke_agent")?.attributes).toMatchObject({
			"openinference.span.kind": "AGENT",
			"input.value": "hi",
			"input.mime_type": "text/plain",
			"output.value": "First paragraph.\nSecond paragraph.",
			"output.mime_type": "text/plain",
		});
	});

	it("captures a converted custom prompt instead of an earlier user prompt with the same timestamp", async () => {
		await run(
			[{ content: ["ok"] }],
			{
				telemetry: { captureMessageContent: true },
				convertToLlm: messages =>
					messages.flatMap(message =>
						message.role === "custom" && message.customType === "otel-test-prompt"
							? [{ role: "user" as const, content: "expanded skill prompt", timestamp: message.timestamp }]
							: message.role === "user"
								? [message]
								: [],
					),
			},
			{
				history: [{ ...createUserMessage("earlier prompt"), timestamp: 1 }],
				inputs: [{ role: "custom", customType: "otel-test-prompt", content: "/skill:test", timestamp: 1 }],
			},
		);
		expect(findSpan("invoke_agent")?.attributes["input.value"]).toBe("expanded skill prompt");
	});

	it("captures the first submitted prompt even when another shares its timestamp", async () => {
		await run(
			[{ content: ["ok"] }],
			{ telemetry: { captureMessageContent: true } },
			{
				inputs: [
					{ ...createUserMessage("initial prompt"), timestamp: 1 },
					{ ...createUserMessage("another user message"), timestamp: 1 },
				],
			},
		);
		expect(findSpan("invoke_agent")?.attributes["input.value"]).toBe("initial prompt");
	});

	it("captures the prepared prompt without the original text removed by the provider transform", async () => {
		await run(
			[{ content: ["ok"] }],
			{
				telemetry: { captureMessageContent: true },
				transformProviderContext: async providerContext => ({
					...providerContext,
					messages: providerContext.messages.map(message =>
						message.role === "user" ? { ...message, content: "[masked]" } : message,
					),
				}),
			},
			{ inputs: [createUserMessage("private test marker")] },
		);
		expect(findSpan("invoke_agent")?.attributes["input.value"]).toBe("[masked]");
	});

	it("does not duplicate input or output controlled by custom summary serializers", async () => {
		const { chat } = await run([{ content: ["private output"] }], {
			telemetry: {
				captureMessageContent: "summary",
				contentSerializer: { requestMessages: () => undefined, responseText: () => '["filtered"]' },
			},
		});
		const invoke = findSpan("invoke_agent");
		expect(invoke?.attributes["input.value"]).toBeUndefined();
		expect(invoke?.attributes["output.value"]).toBeUndefined();
		expect(chat?.attributes[OmpGenAIAttr.ResponseText]).toBe('["filtered"]');
	});

	it.each([
		["summary", undefined],
		["full", undefined],
		["full", '{"value":"redacted"}'],
	] as const)(
		"honors the terminal tool output serializer in %s capture",
		async (captureMessageContent, serialized) => {
			const controller = new AbortController();
			await run(
				[
					{
						content: [
							"intermediate",
							{ type: "toolCall", id: "submit-1", name: "submit", arguments: { value: "x" } },
						],
					},
				],
				{
					telemetry: { captureMessageContent, contentSerializer: { toolCallResult: () => serialized } },
					afterToolCall: async ({ result }) => {
						controller.abort(new TerminalToolResult(result.details));
					},
				},
				{
					tools: [tool("submit", async () => ({ content: [], details: { private: "sample" } }))],
					signal: controller.signal,
				},
			);
			expect(findSpan("invoke_agent")?.attributes["output.value"]).toBe(serialized);
			expect(findSpan("execute_tool submit")?.attributes["output.value"]).toBe(serialized);
		},
	);

	it("emits a multimodal prompt as structured input", async () => {
		await run(
			[{ content: ["ok"] }],
			{ telemetry: { captureMessageContent: true } },
			{
				inputs: [
					{
						...createUserMessage("see image"),
						content: [
							{ type: "text", text: "see image" },
							{ type: "image", mimeType: "image/png", data: "AA==" },
						],
					},
				],
			},
		);
		const invoke = findSpan("invoke_agent");
		expect(invoke?.attributes["input.mime_type"]).toBe("application/json");
		expect(JSON.parse(invoke?.attributes["input.value"] as string)).toEqual([
			{ type: "text", content: "see image" },
			{ type: "blob", modality: "image", mime_type: "image/png", content: "AA==" },
		]);
	});

	it("captures string systemPrompt without crashing when captureMessageContent is true", async () => {
		// Providers normalize systemPrompt to `string | string[]`; telemetry must accept a bare string.
		const { chat } = await run(
			[{ content: ["hi back"] }],
			{ telemetry: { captureMessageContent: true } },
			{ systemPrompt: "sys-as-string" as unknown as string[] },
		);
		expect(chat?.status.code).not.toBe(SpanStatusCode.ERROR);
		expect(JSON.parse(chat?.attributes[GenAIAttr.SystemInstructions] as string)).toEqual([
			{ type: "text", content: "sys-as-string" },
		]);
		const request = JSON.parse(chat?.attributes[OmpGenAIAttr.RequestMessages] as string) as { role: string }[];
		expect(request.filter(message => message.role === "system")).toHaveLength(1);
	});

	it("captures bounded dashboard summary content when requested", async () => {
		const { chat } = await run(
			[{ content: ["hi back"] }],
			{ telemetry: { captureMessageContent: "summary" } },
			{ systemPrompt: ["sys-instruction"] },
		);
		const request = JSON.parse(chat?.attributes[OmpGenAIAttr.RequestMessages] as string) as { role: string }[];
		expect(request.map(message => message.role)).toEqual(["system", "user"]);
		expect(JSON.parse(chat?.attributes[OmpGenAIAttr.ResponseText] as string)).toEqual(["hi back"]);
		expect(chat?.attributes[GenAIAttr.InputMessages]).toBeUndefined();
		expect(chat?.attributes[GenAIAttr.OutputMessages]).toBeUndefined();
	});

	it("stamps costEstimator output on the chat span and forwards it to onChatUsage", async () => {
		const { events, onChatUsage } = collectUsage();
		const { chat } = await run([{ content: ["ok"], usage: { input: 1000, output: 500, totalTokens: 1500 } }], {
			telemetry: {
				costEstimator: input => ({
					usd: (input.usage.inputTokens / 1_000_000) * 3 + (input.usage.outputTokens / 1_000_000) * 15,
					inputUsd: (input.usage.inputTokens / 1_000_000) * 3,
					outputUsd: (input.usage.outputTokens / 1_000_000) * 15,
				}),
				onChatUsage,
			},
		});

		expect(chat?.attributes[OmpGenAIAttr.CostEstimatedUsd]).toBeCloseTo(0.0105, 6);
		expect(chat?.attributes[OmpGenAIAttr.CostInputUsd]).toBeCloseTo(0.003, 6);
		expect(chat?.attributes[OmpGenAIAttr.CostOutputUsd]).toBeCloseTo(0.0075, 6);
		expect(events).toHaveLength(1);
		expect(events[0]?.cost).toEqual({
			usd: expect.closeTo(0.0105, 6),
			inputUsd: expect.closeTo(0.003, 6),
			outputUsd: expect.closeTo(0.0075, 6),
		});
		// Providers that surface no headers leave the event's headers unset.
		expect(events[0]?.headers).toBeUndefined();
	});

	it("rolls up multiple priced steps and includes cache charges in the prompt cost", async () => {
		await run(
			toolTurns("alpha"),
			{
				telemetry: {
					costEstimator: () => ({ usd: 10, inputUsd: 1, outputUsd: 2, cacheReadUsd: 3, cacheWriteUsd: 4 }),
				},
			},
			{ tools: [tool("alpha")] },
		);
		for (const chat of spansByName("chat mock-model")) {
			expect(chat.attributes).toMatchObject({
				"llm.cost.total": 10,
				"llm.cost.prompt": 8,
				"llm.cost.completion": 2,
				"llm.cost.prompt_details.cache_read": 3,
				"llm.cost.prompt_details.cache_write": 4,
			});
		}
		expect(findSpan("invoke_agent")?.attributes["llm.cost.total"]).toBe(20);
	});

	it("emits an explicit zero only when pricing is known", async () => {
		await run([{ content: ["ok"] }], { telemetry: { costEstimator: () => ({ usd: 0 }) } });
		expect(findSpan("chat mock-model")?.attributes["llm.cost.total"]).toBe(0);
		expect(findSpan("invoke_agent")?.attributes["llm.cost.total"]).toBe(0);
	});

	it("gives costEstimator the request's computed cost and the requested model's registry ids", async () => {
		let seen: CostEstimatorContext | undefined;
		const usage = {
			input: 100,
			output: 50,
			cacheRead: 20,
			cacheWrite: 30,
			totalTokens: 200,
			cost: { input: 0.11, output: 0.22, cacheRead: 0.33, cacheWrite: 0.44, total: 1.1 },
		};
		// Like Anthropic's server-side fallback, report the served model on the streamed message.
		const { chat } = await run(
			[{ content: ["ok"], usage }],
			{
				telemetry: {
					costEstimator: input => {
						seen = input;
						const { total, input: inputUsd, output: outputUsd } = input.usageCost;
						return { usd: total, inputUsd, outputUsd };
					},
				},
			},
			{
				model: { id: "requested-model", provider: "openai-codex" },
				stream: relay(event => {
					if (event.type === "start") event.partial.model = "served-model";
					return event;
				}),
			},
		);

		expect(seen).toMatchObject({
			provider: "openai",
			providerId: "openai-codex",
			model: "served-model",
			modelId: "requested-model",
		});
		// Cache read/write cost is only part of the estimated total.
		expect(chat?.attributes).toMatchObject({
			[OmpGenAIAttr.CostEstimatedUsd]: 1.1,
			[OmpGenAIAttr.CostInputUsd]: 0.11,
			[OmpGenAIAttr.CostOutputUsd]: 0.22,
		});
	});

	it("applies dynamic attributes, normalization hooks, and cost deltas", async () => {
		const deltas: unknown[] = [];
		const { chat } = await run([{ content: ["ok"], usage: { input: 200, output: 100, totalTokens: 305 } }], {
			telemetry: {
				agent: { name: "prefix.worker" },
				normalizeAgentName: name => name?.replace(/^prefix\./, ""),
				normalizeProvider: p => (p === "mock-provider" ? "normalized-provider" : p),
				resolveAttributes: ctx => ({ "tenant.id": "tenant-1", "telemetry.kind": ctx.kind }),
				costEstimator: () => ({ usd: 0.25 }),
				onCostDelta: delta => deltas.push(delta),
			},
		});

		expect(findSpan("invoke_agent worker")?.attributes[GenAIAttr.AgentName]).toBe("worker");
		expect(chat?.attributes[GenAIAttr.ProviderName]).toBe("normalized-provider");
		expect(chat?.attributes["tenant.id"]).toBe("tenant-1");
		expect(deltas).toEqual([
			expect.objectContaining({
				costUsd: 0.25,
				model: "mock-model",
				provider: "normalized-provider",
				stepNumber: 0,
			}),
		]);
	});

	it("reports an estimator's unavailable reason on the span and to onChatUsage", async () => {
		const { events, onChatUsage } = collectUsage();
		const { chat } = await run([{ content: ["ok"] }], {
			telemetry: { costEstimator: () => ({ unavailable: "unsupported_tier" }), onChatUsage },
		});
		expect(chat?.attributes[OmpGenAIAttr.CostUnavailableReason]).toBe("unsupported_tier");
		expect(chat?.attributes[OmpGenAIAttr.CostEstimatedUsd]).toBeUndefined();
		expect(chat?.attributes["llm.cost.total"]).toBeUndefined();
		expect(findSpan("invoke_agent")?.attributes["llm.cost.total"]).toBeUndefined();
		expect(events[0]?.cost).toEqual({ unavailable: "unsupported_tier" });
	});

	it("fires onChatUsage for every chat step regardless of cost estimator, with lowercased headers", async () => {
		const { events, onChatUsage } = collectUsage();
		await run(
			[
				{
					content: ["ok"],
					usage: { input: 50, output: 25, cacheRead: 10, totalTokens: 85 },
					responseHeaders: { "X-Request-Id": "upstream-req-77", "content-type": "application/json" },
				},
			],
			{
				telemetry: {
					agent: { id: "agent-1", name: "worker" },
					resolveAttributes: ctx => ({ "tenant.id": "tenant-7", "telemetry.kind": ctx.kind }),
					normalizeProvider: p => (p === "mock-provider" ? "normalized-provider" : p),
					onChatUsage,
				},
			},
		);

		expect(events).toHaveLength(1);
		const ev = events[0]!;
		expect(ev).toMatchObject({
			model: "mock-model",
			provider: "normalized-provider",
			stepNumber: 0,
			agent: { id: "agent-1", name: "worker" },
			usage: { inputTokens: 60, outputTokens: 25, cachedInputTokens: 10, totalTokens: 85 },
			attributes: { "tenant.id": "tenant-7", "telemetry.kind": "chat" },
			// Header keys are normalized to lowercase to match `ProviderResponseMetadata.headers`.
			headers: { "x-request-id": "upstream-req-77", "content-type": "application/json" },
		});
		expect(ev.cost).toBeUndefined();
		expect(ev.span).toBeDefined();
	});

	it("captures async onChatUsage rejections via onTelemetryWarning", async () => {
		const warnings: string[] = [];
		await run([{ content: ["ok"] }], {
			telemetry: {
				onChatUsage: async () => {
					throw new Error("async boom");
				},
				onTelemetryWarning: warning => warnings.push(warning.code),
			},
		});
		await Bun.sleep(1);
		expect(warnings).toContain("on_chat_usage_failed");
	});

	it("fires onSpanStart/onSpanEnd for every kind and attaches user attributes to every span", async () => {
		const starts: TelemetryHookContext[] = [];
		const ends: TelemetryHookContext[] = [];
		await run(
			toolTurns("echo"),
			{
				telemetry: {
					agent: { id: "a", name: "main" },
					attributes: { "deployment.environment": "prod", "service.name": "test-svc" },
					onSpanStart: ctx => starts.push(ctx),
					onSpanEnd: ctx => ends.push(ctx),
				},
			},
			{ tools: [tool("echo")] },
		);

		expect(starts.map(s => s.kind)).toEqual(["invoke_agent", "chat", "execute_tool", "chat"]);
		expect(ends.map(s => s.kind)).toEqual(["chat", "execute_tool", "chat", "invoke_agent"]);
		expect(starts.find(s => s.kind === "execute_tool")).toMatchObject({ toolName: "echo", toolCallId: "tc-1" });
		for (const span of exporter.getFinishedSpans()) {
			expect(span.attributes).toMatchObject({ "deployment.environment": "prod", "service.name": "test-svc" });
		}
	});

	it("recordHandoff emits a one-shot handoff span with from/to agent identity", () => {
		recordHandoff(resolveTelemetry({}, "conv-1"), {
			fromAgent: { id: "a", name: "main" },
			toAgent: { id: "b", name: "specialist" },
		});
		expect(findSpan("handoff main → specialist")?.attributes).toMatchObject({
			[GenAIAttr.OperationName]: GenAIOperation.Handoff,
			[OmpGenAIAttr.HandoffFromAgentName]: "main",
			[OmpGenAIAttr.HandoffToAgentName]: "specialist",
			[GenAIAttr.ConversationId]: "conv-1",
		});
	});

	it("records manual chat telemetry for non-loop calls, skipping onChatUsage without usage", async () => {
		const { events, onChatUsage } = collectUsage();
		const telemetry = resolveTelemetry(
			{ captureMessageContent: "summary", costEstimator: () => ({ usd: 0.02 }), onChatUsage },
			"manual-conv",
		);
		const model = createMockModel({ id: "mock-model", provider: "mock-provider" });

		await recordManualChatTelemetry(telemetry, { model, responseModel: "manual-model", stepNumber: 0 });
		expect(events).toHaveLength(0);

		exporter.reset();
		await recordManualChatTelemetry(telemetry, {
			model,
			responseModel: "manual-model",
			usage: fullUsage({ input: 10, output: 5, cacheRead: 2, totalTokens: 17 }),
			finishReason: "stop",
			responseText: "manual ok",
			stepNumber: 7,
		});
		expect(events).toEqual([
			expect.objectContaining({
				model: "manual-model",
				stepNumber: 7,
				usage: expect.objectContaining({ inputTokens: 12 }),
			}),
		]);
		const span = findSpan("chat mock-model");
		expect(span?.attributes).toMatchObject({
			[GenAIAttr.ConversationId]: "manual-conv",
			[OmpGenAIAttr.AgentStepNumber]: 7,
			[OmpGenAIAttr.UsageTotalTokens]: 17,
			[OmpGenAIAttr.CostEstimatedUsd]: 0.02,
		});
		expect(JSON.parse(span?.attributes[OmpGenAIAttr.ResponseText] as string)).toEqual(["manual ok"]);
	});

	it("lets explicit captureMessageContent win over the cached env value", () => {
		const before = process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
		try {
			process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = "true";
			expect(resolveTelemetry({ captureMessageContent: false }, undefined)?.captureMessageContent).toBe(false);
			expect(resolveTelemetry({ captureMessageContent: true }, undefined)?.captureMessageContent).toBe(true);
		} finally {
			if (before === undefined) delete process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
			else process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = before;
		}
	});
});

describe("detectGatewayFromHeaders", () => {
	it.each([
		[
			"LiteLLM with routed_to from x-litellm-model-id",
			{
				"x-litellm-call-id": "call-abc-123",
				"x-litellm-model-id": "anthropic/claude-sonnet-4-7",
				"x-litellm-version": "1.59.2",
			},
			{ name: "litellm", callId: "call-abc-123", routedTo: "anthropic/claude-sonnet-4-7" },
		],
		[
			"LiteLLM falling back to x-litellm-model-group",
			{ "x-litellm-call-id": "call-xyz", "x-litellm-model-group": "claude-fast" },
			{ name: "litellm", callId: "call-xyz", routedTo: "claude-fast" },
		],
		[
			"Helicone",
			{ "helicone-id": "req_42", "helicone-target-provider": "openai" },
			{ name: "helicone", callId: "req_42", routedTo: "openai" },
		],
		[
			"Portkey",
			{ "x-portkey-trace-id": "trace_99", "x-portkey-llm-provider": "anthropic" },
			{ name: "portkey", callId: "trace_99", routedTo: "anthropic" },
		],
		[
			"Portkey falling back to x-portkey-request-id",
			{ "x-portkey-request-id": "rq_1" },
			{ name: "portkey", callId: "rq_1", routedTo: undefined },
		],
		[
			"OpenRouter via a gen- prefixed x-generation-id",
			{ "x-generation-id": "gen-1234567890" },
			{ name: "openrouter", callId: "gen-1234567890", routedTo: undefined },
		],
		["LiteLLM over Helicone", { "x-litellm-call-id": "ll-1", "helicone-id": "he-1" }, { name: "litellm" }],
	])("identifies %s", (_name, headers, expected) => {
		expect(detectGatewayFromHeaders(headers)).toMatchObject(expected);
	});

	it.each([
		["x-generation-id without the gen- prefix", { "x-generation-id": "1234567890" }],
		["no headers", {}],
		["unrelated headers", { "content-type": "application/json", "x-request-id": "rid" }],
		["an absent map", undefined],
	])("returns undefined for %s", (_name, headers) => {
		expect(detectGatewayFromHeaders(headers)).toBeUndefined();
	});

	it.each([
		["x-litellm-call-id", "litellm"],
		["helicone-id", "helicone"],
		["x-portkey-trace-id", "portkey"],
		["x-generation-id", "openrouter"],
	])("still identifies %s alongside Cloudflare response-cache headers", (header, name) => {
		expect(detectGatewayFromHeaders({ [header]: "gen-cf", "cf-aig-cache-status": "HIT" })?.name).toBe(name);
	});
});

describe("classifyGatewayResponseCacheStatus", () => {
	it.each<[string, GatewayResponseCacheStatus]>([
		["HIT", "hit"],
		[" miss ", "miss"],
		["ByPaSs", "bypass"],
		["EXPIRED", "unknown"],
		["", "unknown"],
	])("classifies cf-aig-cache-status %p as %p", (value, expected) => {
		expect(classifyGatewayResponseCacheStatus({ "cf-aig-cache-status": value })).toBe(expected);
	});

	it("ignores non-allow-listed Cloudflare headers and absent maps", () => {
		expect(
			classifyGatewayResponseCacheStatus({
				"cf-aig-cache-ttl": "3600",
				"cf-aig-skip-cache": "true",
				"cf-ray": "abc",
			}),
		).toBeUndefined();
		expect(classifyGatewayResponseCacheStatus(undefined)).toBeUndefined();
	});
});

describe("omp.gen_ai.gateway.* span attributes", () => {
	it("auto-stamps gateway attributes only from known headers and still invokes onResponse", async () => {
		const seen: Record<string, string>[] = [];
		const { chat, mock } = await run(
			[
				{
					content: ["ok"],
					responseHeaders: {
						"x-litellm-call-id": "ll-call-abc",
						"x-litellm-model-id": "anthropic/claude-sonnet-4-7",
						"x-litellm-version": "1.59.2",
					},
				},
			],
			{ onResponse: response => void seen.push({ ...response.headers }) },
		);

		expect(seen.map(headers => headers["x-litellm-call-id"])).toEqual(["ll-call-abc"]);
		expect(chat?.attributes).toMatchObject({
			[OmpGenAIAttr.GatewayName]: "litellm",
			[OmpGenAIAttr.GatewayCallId]: "ll-call-abc",
			[OmpGenAIAttr.GatewayRoutedTo]: "anthropic/claude-sonnet-4-7",
			[OmpGenAIAttr.GatewayEndpoint]: mock.baseUrl,
		});

		// Headers with no known gateway pattern stamp nothing.
		exporter.reset();
		const plain = await run([{ content: ["ok"], responseHeaders: { "x-request-id": "rid-1" } }]);
		expect(plain.chat?.attributes[OmpGenAIAttr.GatewayName]).toBeUndefined();
		expect(plain.chat?.attributes[OmpGenAIAttr.GatewayCallId]).toBeUndefined();
		expect(plain.chat?.attributes[OmpGenAIAttr.GatewayEndpoint]).toBeUndefined();
	});

	it("stamps response_cache.status from cf-aig-cache-status without prompt-cache attrs", async () => {
		const { events, onChatUsage } = collectUsage();
		const responseHeaders = {
			"cf-aig-cache-status": "HIT",
			"cf-aig-cache-ttl": "3600",
			"cf-aig-cache-key": "secret-key",
			"cf-ray": "ray-should-not-leak",
			"x-custom-secret": "nope",
		};
		const { chat } = await run([{ content: ["ok"], responseHeaders }], { telemetry: { onChatUsage } });

		expect(chat?.attributes[OmpGenAIAttr.GatewayResponseCacheStatus]).toBe("hit");
		// Response replay must not invent provider prompt-cache token counters.
		expect(chat?.attributes[GenAIAttr.UsageCacheReadInputTokens]).toBe(0);
		expect(chat?.attributes[GenAIAttr.UsageCacheCreationInputTokens]).toBe(0);
		// Only allow-listed classification; raw Cloudflare/custom headers stay off the span.
		for (const header in responseHeaders) expect(chat?.attributes[header]).toBeUndefined();
		// ChatUsageEvent.headers still forwards the full captured map unchanged.
		expect(events[0]?.headers).toEqual(responseHeaders);
	});
});
