import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import {
	agentLoop,
	agentLoopContinue,
	agentLoopDetailed,
	resolveToolEffect,
	TERMINAL_TOOL_RESULT_ABORT_REASON,
	TOOL_INTERRUPT_ABORT_REASON,
} from "@oh-my-pi/pi-agent-core/agent-loop";
import { SpeculativeOperationCoordinator } from "@oh-my-pi/pi-agent-core/speculative-execution";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentRunRefusal,
	AgentMessage,
	AgentTool,
	AgentToolContext,
	EarlierToolCall,
	StreamFn,
	ToolCallContext,
	ToolChoiceDirective,
	ToolSpeculationStreamSession,
} from "@oh-my-pi/pi-agent-core/types";
import { ASIDE_MESSAGE_COMMIT, ASIDE_MESSAGE_DISCARD } from "@oh-my-pi/pi-agent-core/types";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Message,
	ToolCall,
	ToolEffect,
	ToolResultMessage,
	TSchema,
} from "@oh-my-pi/pi-ai";
import {
	createMockModel,
	type MockModel,
	type MockResponse,
	type MockResponseSource,
} from "@oh-my-pi/pi-ai/providers/mock";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { kCursorExecResolved, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { HarmonyDetection } from "@oh-my-pi/pi-ai/utils/harmony-leak";
import * as harmonyLeak from "@oh-my-pi/pi-ai/utils/harmony-leak";
import { createDispatchRefusalRecord } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { logger } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { refusalRows, settled as settleOutcome } from "../../ai/test/helpers/refusing-admission";
import { toLlm as identityConverter } from "./helpers/uagent2";
import {
	afterQueuedJobs,
	createAssistantMessage,
	createHarmonyMitigationModel,
	createUserMessage,
	earlierSettledOf,
	gate,
	refusalDisplayRows,
	withToolCall,
} from "./helpers";

/** The loop's internal key for a run's refusal authority, the one `Agent` sets. */
const RUN_REFUSAL: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-run-refusal");

/** A loop config carrying a run's refusal authority under the loop's internal key, as `Agent` builds it. */
type RefusalLoopConfig = AgentLoopConfig & { readonly [RUN_REFUSAL]?: AgentRunRefusal };

declare module "@oh-my-pi/pi-agent-core/types" {
	interface CustomAgentMessages {
		advisor: {
			role: "custom";
			customType: "advisor";
			content: string;
			display: boolean;
			attribution: "agent";
			timestamp: number;
		};
	}
}

/** Narrow a tool result's first text block for pairing assertions. */
function toolResultText(result: { content: Array<{ type: string; text?: string }> }): string {
	const block = result.content[0];
	if (block?.type !== "text" || block.text === undefined) throw new Error("tool result must be text");
	return block.text;
}

/** Joined text blocks of any message (string content returned as-is). */
function textOf(message: AgentMessage | undefined): string {
	if (!message || !("content" in message)) return "";
	const { content } = message;
	if (typeof content === "string") return content;
	return content.map(block => (block.type === "text" ? block.text : "")).join("");
}

const harmonyMitigationModel = createHarmonyMitigationModel();

const valueSchema = type({ value: "string" });
type ValueTool = AgentTool<typeof valueSchema, { value: string }>;

/** A tool with test defaults: label/description from the name, empty schema, `ok` result. */
function tool<S extends TSchema = TSchema>(
	spec: Partial<AgentTool<NoInfer<S>>> & { name: string; parameters?: S },
): AgentTool<S> {
	return {
		label: spec.name,
		description: spec.name,
		parameters: type({}) as TSchema as S,
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		...spec,
	};
}

/** `echo` tool over `{ value }`: records each value and replies `ok:<value>`. */
function echoTool(executed: string[] = [], spec: Partial<ValueTool> = {}): ValueTool {
	return tool({
		name: "echo",
		parameters: valueSchema,
		async execute(_toolCallId, { value }) {
			executed.push(value);
			return { content: [{ type: "text", text: `ok:${value}` }], details: { value } };
		},
		...spec,
	});
}

/**
 * `agentTool` whose calls first wait until every earlier call of their batch settled, then give up if their signal
 * aborted meanwhile: calls that run one at a time. Needs a config handing tools their call context
 * ({@link withToolCall}).
 */
function afterEarlierCalls<S extends TSchema, D>(agentTool: AgentTool<S, D>): AgentTool<S, D> {
	return {
		...agentTool,
		async execute(toolCallId, params, signal, onUpdate, context) {
			await earlierSettledOf(context)(() => true);
			signal?.throwIfAborted();
			return agentTool.execute(toolCallId, params, signal, onUpdate, context);
		},
	};
}

/** Tool-call content block; without an id the mock provider mints one. */
function call(
	name: string,
	args?: Record<string, unknown>,
): { type: "toolCall"; name: string; arguments: Record<string, unknown> };
function call(name: string, args: Record<string, unknown>, id: string): ToolCall;
function call(name: string, args: Record<string, unknown> = {}, id?: string) {
	return { type: "toolCall" as const, name, arguments: args, ...(id === undefined ? {} : { id }) };
}

const DONE: MockResponse = { content: ["done"] };

interface LoopSetup extends Partial<RefusalLoopConfig> {
	/** Scripted provider; defaults to a mock over `responses`. */
	mock?: MockModel;
	responses?: MockResponseSource;
	tools?: AgentTool[];
	messages?: AgentMessage[];
	systemPrompt?: string[];
	/** Prompt text or messages; defaults to "go". */
	prompt?: string | AgentMessage[];
	signal?: AbortSignal;
	streamFn?: StreamFn;
}

/** Starts `agentLoop` over a fresh context; config defaults to the mock model + identity converter. */
function startLoop(setup: LoopSetup = {}) {
	const {
		responses,
		mock = createMockModel({ responses }),
		tools = [],
		messages = [],
		systemPrompt = [""],
		prompt = "go",
		signal,
		streamFn,
		...overrides
	} = setup;
	const context: AgentContext = { systemPrompt, messages, tools };
	const config: AgentLoopConfig = { model: mock.model, convertToLlm: identityConverter, ...overrides };
	const prompts = typeof prompt === "string" ? [createUserMessage(prompt)] : prompt;
	const stream = agentLoop(prompts, context, config, signal, streamFn ?? mock.stream);
	return { stream, mock, context, config, prompts };
}

/** Runs {@link startLoop} to completion, collecting every event and the result messages. */
async function runLoop(setup: LoopSetup = {}) {
	const loop = startLoop(setup);
	const events: AgentEvent[] = [];
	for await (const event of loop.stream) events.push(event);
	return { ...loop, events, messages: await loop.stream.result() };
}

function eventsOf<T extends AgentEvent["type"]>(events: AgentEvent[], type: T): Extract<AgentEvent, { type: T }>[] {
	return events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);
}

/** `message_start` order: `tool:<id>` for tool results, the text of string-content user messages. */
function messageSequence(events: AgentEvent[]): string[] {
	return eventsOf(events, "message_start").flatMap(({ message }) => {
		if (message.role === "toolResult") return [`tool:${message.toolCallId}`];
		if (message.role === "user" && typeof message.content === "string") return [message.content];
		return [];
	});
}

function toolResults(messages: AgentMessage[]): ToolResultMessage[] {
	return messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
}

function assistants(messages: AgentMessage[]): AssistantMessage[] {
	return messages.filter((message): message is AssistantMessage => message.role === "assistant");
}

/** Resolves `true` once `signal` aborts, or `false` after `ms`. */
function abortedWithin(signal: AbortSignal | undefined, ms = 2000): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(true);
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => resolve(false), ms);
	signal?.addEventListener(
		"abort",
		() => {
			clearTimeout(timer);
			resolve(true);
		},
		{ once: true },
	);
	return promise;
}

/** Steering hooks that hand over `message` once, the first time `ready()` holds. */
function steerOnce(ready: () => boolean, message: AgentMessage = createUserMessage("interrupt")) {
	const steer = {
		delivered: false,
		hasSteeringMessages: () => ready() && !steer.delivered,
		getSteeringMessages: async (): Promise<AgentMessage[]> => {
			if (!ready() || steer.delivered) return [];
			steer.delivered = true;
			return [message];
		},
	};
	return steer;
}

/** `start` + `done` events completing `message`. */
function completed(message: AssistantMessage): AssistantMessageEvent[] {
	const reason = message.stopReason === "length" || message.stopReason === "toolUse" ? message.stopReason : "stop";
	return [
		{ type: "start", partial: message },
		{ type: "done", reason, message },
	];
}

type StreamScript = AssistantMessageEvent[] | ((stream: AssistantMessageEventStream) => void);

/** streamFn whose Nth call replays script N in a microtask; calls past the scripts answer "done". */
function scriptedStream(...scripts: StreamScript[]): StreamFn & { calls: number } {
	const fn = () => {
		const script = scripts[fn.calls++] ?? completed(createAssistantMessage([{ type: "text", text: "done" }]));
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			if (typeof script === "function") script(stream);
			else for (const event of script) stream.push(event);
		});
		return stream;
	};
	fn.calls = 0;
	return fn;
}

// Pass-through converter that also preserves developer messages, so tests can
// observe injected passive context on the next provider request.
function developerConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(
		message =>
			message.role === "user" ||
			message.role === "developer" ||
			message.role === "assistant" ||
			message.role === "toolResult",
	) as Message[];
}

type AsideHook = "hasIrcInterrupts" | "hasBackgroundCompletions" | "hasQueuedAsides";

/** Aside hooks that hand over `message` once through `getAsideMessages` while `ready()` holds. */
function asideOnce(hook: AsideHook, ready: () => boolean, message = createUserMessage("interrupt")) {
	let drained = false;
	const peek = () => ready() && !drained;
	return {
		...({ [hook]: peek } as Partial<Record<AsideHook, () => boolean>>),
		getAsideMessages: async () => {
			if (!peek()) return [];
			drained = true;
			return [() => message];
		},
	};
}

describe("agentLoop with AgentMessage", () => {
	it("should emit events with AgentMessage types", async () => {
		const { events, messages } = await runLoop({ responses: [{ content: ["Hi there!"] }] });

		expect(messages.map(m => m.role)).toEqual(["user", "assistant"]);
		const eventTypes = new Set(events.map(e => e.type));
		for (const type of ["agent_start", "turn_start", "message_start", "message_end", "turn_end", "agent_end"]) {
			expect(eventTypes.has(type as AgentEvent["type"])).toBe(true);
		}
	});

	it("ends gracefully without a provider call after the deadline", async () => {
		const { events, messages, mock, prompts } = await runLoop({
			responses: [{ content: ["Too late"] }],
			deadline: Date.now() - 1,
		});

		expect(messages).toEqual(prompts);
		expect(mock.calls).toHaveLength(0);
		expect(eventsOf(events, "agent_end")).toHaveLength(1);
	});

	it("returns detailed telemetry when awaiting detailed() directly", async () => {
		const mock = createMockModel({ responses: [{ content: ["Hi there!"] }] });
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [] };
		const config: AgentLoopConfig = { model: mock.model, convertToLlm: identityConverter };

		const result = await agentLoopDetailed(
			[createUserMessage("Hello")],
			context,
			config,
			undefined,
			mock.stream,
		).detailed();

		expect(result.messages).toHaveLength(2);
		expect(result.telemetry?.stepCount).toBe(1);
		expect(result.telemetry?.chats.total).toBe(1);
		expect(result.coverage?.modelsUsed).toEqual([mock.model.id]);
	});

	it("re-samples when an assistant turn ends with a pause_turn stop", async () => {
		const secondCallRoles: string[] = [];
		const { events, messages, mock } = await runLoop({
			responses: [
				{ content: ["Scanning the repo first."], stopReason: "stop", stopDetails: { type: "pause_turn" } },
				context => {
					secondCallRoles.push(...context.messages.map(m => m.role));
					return { content: ["All done."] };
				},
			],
		});

		// The pause re-samples with the commentary replayed and nothing appended in between.
		expect(mock.calls).toHaveLength(2);
		expect(messages.map(m => m.role)).toEqual(["user", "assistant", "assistant"]);
		expect(assistants(messages).map(textOf)).toEqual(["Scanning the repo first.", "All done."]);
		expect(secondCallRoles).toEqual(["user", "assistant"]);
		expect(eventsOf(events, "turn_start")).toHaveLength(2);
	});

	it("caps consecutive pause_turn continuations", async () => {
		function* pauseForever(): Generator<MockResponse> {
			while (true) yield { content: ["still working"], stopReason: "stop", stopDetails: { type: "pause_turn" } };
		}
		const { messages, mock } = await runLoop({ responses: pauseForever() });

		// Initial sample + MAX_PAUSED_TURN_CONTINUATIONS (8).
		expect(mock.calls).toHaveLength(9);
		expect(messages.at(-1)?.role).toBe("assistant");
	});

	// DeepSeek dropping the DSML envelope openers: the healer cannot recover a
	// call, so the turn ends as plain text with no tool call.
	const strayDsml =
		'bash\n<｜DSML｜parameter name="command" string="true">moon check --target native</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>';
	// DSML leak recovery applies only to DSML-speaking (DeepSeek-class) models.
	const deepseek = (responses: MockResponseSource, id = "deepseek-v4-flash") => createMockModel({ id, responses });

	it("tells the model its tool call failed when a turn ends with leaked DSML markup", async () => {
		let retryContext: Message[] = [];
		const { messages, mock } = await runLoop({
			mock: deepseek([
				{ content: [`Checking the build.\n${strayDsml}`] },
				context => {
					retryContext = context.messages;
					return { content: ["All done."] };
				},
			]),
			convertToLlm: messages => messages.filter(m => m.role !== "custom") as Message[],
		});

		expect(mock.calls).toHaveLength(2);
		expect(messages.map(m => m.role)).toEqual(["user", "assistant", "developer", "assistant"]);
		expect(retryContext.map(m => m.role)).toEqual(["user", "assistant", "developer"]);
		// The broken call (tool-name line included) never reaches history.
		expect((messages[1] as AssistantMessage).content).toEqual([{ type: "text", text: "Checking the build." }]);
		expect(JSON.stringify(retryContext[1])).not.toContain("DSML");
		const nudgeText = JSON.stringify(retryContext.at(-1));
		expect(nudgeText).toContain("Tool call failed");
		// The correction teaches the complete envelope the model must emit.
		expect(nudgeText).toContain('<｜DSML｜invoke name=\\"TOOL_NAME\\">');
	});

	it("removes doubled-pipe residue from committed thinking and text before retrying", async () => {
		const { messages } = await runLoop({
			mock: deepseek([
				{
					content: [
						{ type: "thinking", thinking: "Plan.</｜｜DSML｜｜parameter>" },
						{ type: "thinking", thinking: "Signed.</｜｜DSML｜｜parameter>", thinkingSignature: "signed" },
						"Checking the build.</｜｜DSML｜｜invoke>",
					],
				},
				DONE,
			]),
		});

		expect((messages[1] as AssistantMessage).content).toEqual([
			{ type: "thinking", thinking: "Plan.", duration: expect.any(Number) },
			{ type: "text", text: "Checking the build." },
		]);
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "developer", "assistant"]);
	});

	it("removes doubled-pipe wrapper residue alongside an executed tool call", async () => {
		const executed: string[] = [];
		const { messages } = await runLoop({
			tools: [echoTool(executed)],
			mock: deepseek([
				{
					content: [
						{
							type: "thinking",
							thinking: "Ready.</｜｜DSML｜｜parameter>",
							thinkingSignature: "reasoning_content",
						},
						call("echo", { value: "build passed" }),
						"Reported.</｜｜DSML｜｜ calls>",
					],
				},
				DONE,
			]),
		});

		expect(executed).toEqual(["build passed"]);
		expect((messages[1] as AssistantMessage).content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "echo" }),
			{ type: "text", text: "Reported." },
		]);
		expect(messages.some(message => message.role === "developer")).toBe(false);
	});

	it("cuts leaked DSML off structured tool-call arguments before they run", async () => {
		const executed: string[] = [];
		// Verbatim shape from a DeepSeek-on-OpenRouter session: the closer (with a
		// stray space) and the next parameter's opener landed inside the JSON value.
		const leaked = "rg -n 'metadata' src/dict.rs</｜DSML｜ parameter>|<parameter name=";
		const quoted = "rg -n '</｜DSML｜parameter>' src";
		const { messages } = await runLoop({
			tools: [echoTool(executed)],
			mock: deepseek([{ content: [call("echo", { value: leaked }), call("echo", { value: quoted })] }, DONE]),
		});

		// Deliberately quoted DSML (a grep pattern) is an argument, not a leak.
		expect(executed).toEqual(["rg -n 'metadata' src/dict.rs", quoted]);
		expect((messages[1] as AssistantMessage).content).toEqual([
			expect.objectContaining({ type: "toolCall", arguments: { value: "rg -n 'metadata' src/dict.rs" } }),
			expect.objectContaining({ type: "toolCall", arguments: { value: quoted } }),
		]);
		expect(messages.some(message => message.role === "developer")).toBe(false);
	});

	it.each([
		["prose that follows a removed DSML call", `Checking the build.\n${strayDsml}\nThe build passed.`],
		[
			"a leaked call whose closers never arrived, ending it at the next blank line",
			'Checking the build.\nbash\n<｜DSML｜parameter name="command" string="true">moon check --target native\n\nThe build passed.',
		],
	])("keeps %s", async (_label, leak) => {
		const { messages, mock } = await runLoop({ mock: deepseek([{ content: [leak] }, DONE]) });

		expect((messages[1] as AssistantMessage).content).toEqual([
			{ type: "text", text: "Checking the build.\n\nThe build passed." },
		]);
		expect(mock.calls).toHaveLength(2);
	});

	it("stops nudging after repeated DSML leaks", async () => {
		function* leakForever(): Generator<MockResponse> {
			while (true) yield { content: [strayDsml] };
		}
		const { messages, mock } = await runLoop({ mock: deepseek(leakForever()) });

		// Initial sample + MAX_DSML_LEAK_NUDGES (2) corrections, then the loop yields.
		expect(mock.calls).toHaveLength(3);
		expect(messages.at(-1)?.role).toBe("assistant");
		// Even the turn past the nudge cap is committed without the markup.
		expect(JSON.stringify(messages)).not.toContain("moon check");
	});

	it.each([
		[
			"DSML quoted in a code fence",
			"deepseek-v4-flash",
			`The envelope looks like:\n\`\`\`text\n${strayDsml}\n\`\`\``,
		],
		[
			"DSML in a non-DeepSeek model's prose",
			"claude-sonnet-4-6",
			'The literal token <｜DSML｜parameter name="x"> is part of the specification.',
		],
	])("leaves %s untouched", async (_label, id, prose) => {
		const { messages, mock } = await runLoop({ mock: deepseek([{ content: [prose] }], id) });

		expect(mock.calls).toHaveLength(1);
		expect((messages.at(-1) as AssistantMessage).content).toEqual([{ type: "text", text: prose }]);
	});

	it("retries when harmony leakage reaches the committed assistant message (openai-codex)", async () => {
		// Mitigation only engages for openai-codex.
		const mock = createMockModel({
			provider: "openai-codex",
			responses: [
				{ content: ["Some prose. analysis to=functions.edit code 大发官网"] },
				{ content: ["clean retry response"] },
			],
		});
		const { messages } = await runLoop({ mock, model: harmonyMitigationModel });

		expect(mock.calls).toHaveLength(2);
		expect(messages).toHaveLength(2);
		expect((messages[1] as AssistantMessage).content).toEqual([{ type: "text", text: "clean retry response" }]);
		expect(JSON.stringify(messages)).not.toContain("to=functions.");
	});

	it("does not hard-abort a codex tool call whose argument legitimately carries the marker", async () => {
		// tool_arg detection is gated on the trailing-garbage co-signal and the loop supplies
		// no parse boundary, so the call commits and executes once instead of being retried.
		const executed: string[] = [];
		const leakyArg = "@fixtures/corpus.json\n+\tanalysis to=functions.edit code 大发官网\n";
		const mock = createMockModel({
			provider: "openai-codex",
			responses: [{ content: [call("echo", { value: leakyArg }, "tool-1")] }, DONE],
		});
		await runLoop({ mock, tools: [echoTool(executed)] });

		expect(executed).toEqual([leakyArg]);
		expect(mock.calls).toHaveLength(2);
	});

	const labelSchema = type({ label: "string", "i?": "string" });
	it.each([
		["keeps a schema-owned `i` argument under intent tracing", undefined, undefined],
		["still derives intent for a tool that owns `i`", "Labeling x at INDEX", "Labeling x at INDEX"],
	])("%s", async (_label, derived, expectedIntent) => {
		const executed: unknown[] = [];
		const demo = tool({
			name: "demo",
			parameters: labelSchema,
			...(derived
				? { intent: (args: { label?: string; i?: string }) => `Labeling ${args.label} at ${args.i}` }
				: {}),
			async execute(_toolCallId, params) {
				executed.push(params);
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		const { messages } = await runLoop({
			tools: [demo],
			intentTracing: true,
			responses: [{ content: [call("demo", { label: "x", i: "INDEX" }, "tool-1")] }, DONE],
		});

		expect(executed).toEqual([{ label: "x", i: "INDEX" }]);
		const traced = assistants(messages)[0].content.find(content => content.type === "toolCall");
		expect(traced?.type === "toolCall" ? traced.intent : undefined).toBe(expectedIntent);
	});

	it("dispatches a tool call appended by transformAssistantMessage on a stop turn", async () => {
		// In-text edit recovery rewrites a text-only `stop` turn into a synthetic tool call in
		// this hook; the loop must scan tool calls AFTER the transform.
		const executed: string[] = [];
		const { messages, mock } = await runLoop({
			tools: [echoTool(executed)],
			responses: [{ content: ["stray payload turn"], stopReason: "stop" }, DONE],
			transformAssistantMessage: message => {
				if (!textOf(message).includes("stray payload")) return;
				if (message.content.some(block => block.type === "toolCall")) return;
				message.content.push({
					type: "toolCall",
					id: "recovered-1",
					name: "echo",
					arguments: { value: "payload" },
				});
			},
		});

		expect(executed).toEqual(["payload"]);
		expect(toolResults(messages)[0]?.toolCallId).toBe("recovered-1");
		expect(mock.calls).toHaveLength(2);
	});

	it.each([
		[undefined, "Request was aborted"],
		["Interrupted by user", "Interrupted by user"],
	])(
		"emits an aborted assistant message when cancellation (reason %p) precedes provider events",
		async (reason, expected) => {
			const controller = new AbortController();
			const loop = startLoop({ signal: controller.signal, streamFn: () => new AssistantMessageEventStream() });
			queueMicrotask(() => controller.abort(reason));
			const events: AgentEvent[] = [];
			for await (const event of loop.stream) events.push(event);

			const final = (await loop.stream.result()).at(-1) as AssistantMessage;
			expect(final.role).toBe("assistant");
			expect(final.stopReason).toBe("aborted");
			expect(final.errorMessage).toBe(expected);
			expect(eventsOf(events, "agent_end")).toHaveLength(1);
		},
	);

	it("does not wait for provider iterator cleanup when aborting a stalled response", async () => {
		const controller = new AbortController();
		let returnCalled = false;
		const pending = <T>() => Promise.withResolvers<T>().promise;
		const streamFn = () =>
			({
				result: () => pending<AssistantMessage>(),
				[Symbol.asyncIterator]: () => ({
					next: () => pending<IteratorResult<AssistantMessageEvent>>(),
					return: () => {
						returnCalled = true;
						return pending<IteratorResult<AssistantMessageEvent>>();
					},
				}),
			}) as AssistantMessageEventStream;

		const loop = startLoop({ signal: controller.signal, streamFn });
		queueMicrotask(() => controller.abort("stop now"));
		const final = (await loop.stream.result()).at(-1) as AssistantMessage;

		expect(returnCalled).toBe(true);
		expect(final.stopReason).toBe("aborted");
		expect(final.errorMessage).toBe("stop now");
	});

	it("should apply transformContext before convertToLlm", async () => {
		let converted: Message[] = [];
		await runLoop({
			messages: [
				createUserMessage("old message 1"),
				createAssistantMessage([{ type: "text", text: "old response 1" }]),
				createUserMessage("old message 2"),
			],
			responses: [{ content: ["Response"] }],
			transformContext: async messages => messages.slice(-2),
			convertToLlm: messages => {
				converted = identityConverter(messages);
				return converted;
			},
		});

		expect(converted.map(textOf)).toEqual(["old message 2", "go"]);
	});

	it("provides tool call batch context", async () => {
		const contexts: ToolCallContext[] = [];
		const echo = echoTool([], {
			async execute(_toolCallId, { value }, _signal, _onUpdate, ctx) {
				const toolCall = (ctx as { toolCall?: ToolCallContext } | undefined)?.toolCall;
				if (toolCall) contexts.push(toolCall);
				return { content: [{ type: "text", text: value }] };
			},
		});
		await runLoop({
			tools: [echo],
			responses: [
				{ content: [call("echo", { value: "hello" }, "tool-1"), call("echo", { value: "world" }, "tool-2")] },
				DONE,
			],
			getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
		});

		const toolCalls = [
			{ id: "tool-1", name: "echo" },
			{ id: "tool-2", name: "echo" },
		];
		expect(contexts).toEqual([
			expect.objectContaining({ batchId: contexts[0]?.batchId, index: 0, total: 2, toolCalls }),
			expect.objectContaining({ batchId: contexts[0]?.batchId, index: 1, total: 2, toolCalls }),
		]);
	});

	it("surfaces validation error for malformed JSON parse sentinels without leaking __rawJson", async () => {
		const rawJson = `{"i": Finding getAvailable definition, "value": "hello"}${"A".repeat(1000)}`;
		const parseError = { __parseError: "Unexpected token F in JSON at position 6", __rawJson: rawJson };
		const { events, messages } = await runLoop({
			tools: [echoTool()],
			responses: [{ content: [call("echo", parseError, "tool-1")] }, DONE],
		});

		const resultText = toolResultText(toolResults(messages)[0]);
		expect(resultText).toContain("Tool call arguments are not valid JSON.");
		expect(resultText).toContain("Unexpected token F");
		expect(resultText).toContain("[truncated");
		const [start] = eventsOf(events, "tool_execution_start");
		expect(eventsOf(events, "tool_execution_end")).toHaveLength(1);
		// Start args drop __rawJson but keep __parseError so the failure stays visible.
		expect(start.args).toEqual({ __parseError: parseError.__parseError });
	});

	it("reports malformed JSON to the model instead of running a lenient tool with empty args", async () => {
		const executed: string[] = [];
		const { messages } = await runLoop({
			tools: [echoTool(executed, { lenientArgValidation: true })],
			responses: [
				{
					content: [
						call(
							"echo",
							{ __parseError: "Expected ',' or '}' in object", __rawJson: '{"value":"ok" nope}' },
							"tool-1",
						),
					],
				},
				DONE,
			],
		});

		expect(executed).toEqual([]);
		const [result] = toolResults(messages);
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Expected ',' or '}' in object");
		expect(textOf(result)).toContain('{"value":"ok" nope}');
	});
	describe("stream error recovery", () => {
		const echoCall = call("echo", { value: "hello" }, "tool-1");

		it.each([
			["a transient stream_read_error", "Error Code stream_read_error: stream_read_error", {}],
			["an Anthropic envelope truncation", "Anthropic stream envelope error: stream ended before message_stop", {}],
			["a transient stream JSON parse error", "JSON Parse error: Unterminated string", {}],
			["stream_read_error on a custom-wire tool", "Error Code stream_read_error: stream_read_error", { wire: true }],
		])("runs completed tool calls after %s", async (_label, errorMessage, { wire }: { wire?: boolean }) => {
			const executed: string[] = [];
			const echo = echoTool(executed, wire ? { customWireName: "echo_wire" } : {});
			const { messages, mock } = await runLoop({
				tools: [echo],
				responses: [
					{ content: [wire ? { ...echoCall, name: "echo_wire" } : echoCall], stopReason: "error", errorMessage },
					{ content: ["done after recovery"] },
				],
			});

			expect(executed).toEqual(["hello"]);
			expect(mock.calls).toHaveLength(2);
			expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
			const [recovered, final] = assistants(messages);
			expect(recovered.stopReason).toBe("toolUse");
			expect(recovered.stopDetails?.type).toBe("stream_interrupted_after_content");
			expect(textOf(final)).toBe("done after recovery");
		});

		/** First call streams one completed and one truncated echo call, then errors with `stopDetails`. */
		function interruptedSecondCall(errorMessage: string, stopDetails: AssistantMessage["stopDetails"]) {
			const completedCall = call("echo", { value: "complete" }, "tool-complete");
			return scriptedStream(stream => {
				const partial: AssistantMessage = {
					...createAssistantMessage(
						[completedCall, call("echo", { value: "incomplete" }, "tool-incomplete")],
						"error",
					),
					errorMessage,
					stopDetails,
				};
				stream.push({ type: "start", partial });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: completedCall, partial });
				stream.push({ type: "toolcall_start", contentIndex: 1, partial });
				stream.push({ type: "toolcall_delta", contentIndex: 1, delta: '{"value":"incomplete', partial });
				stream.push({ type: "error", reason: "error", error: partial });
			});
		}

		it("recovers only completed calls when a stream parse error interrupts the next call", async () => {
			const executed: string[] = [];
			const streamFn = interruptedSecondCall("provider stream parse failed", {
				type: "parse_error",
				explanation: "JSON Parse error: Unterminated string",
			});
			const { messages } = await runLoop({ tools: [echoTool(executed)], streamFn });

			expect(executed).toEqual(["complete"]);
			expect(streamFn.calls).toBe(2);
			expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
			const recovered = messages[1] as AssistantMessage;
			expect(recovered.stopReason).toBe("toolUse");
			expect(recovered.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []))).toEqual([
				"tool-complete",
			]);
			expect(toolResults(messages).map(result => result.toolCallId)).toEqual(["tool-complete"]);
		});

		it("does not recover a wrapped refusal after dropping an incomplete sibling", async () => {
			const executed: string[] = [];
			const streamFn = interruptedSecondCall("provider refused output", {
				type: "refusal",
				explanation: "Unexpected end of JSON input",
			});
			const { messages } = await runLoop({ tools: [echoTool(executed)], streamFn });

			expect(executed).toEqual([]);
			expect(streamFn.calls).toBe(1);
			const errorTurn = messages[1] as AssistantMessage;
			expect(errorTurn.stopReason).toBe("error");
			expect(errorTurn.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []))).toEqual([
				"tool-complete",
			]);
			expect(errorTurn.stopDetails).toEqual({
				type: "stream_interrupted_after_content",
				category: "refusal",
				explanation: "Unexpected end of JSON input",
			});
		});

		it.each([
			["a mixed known and unknown completed tool turn", [echoCall, call("missing", { value: "x" }, "tool-unknown")]],
			["content-only turns", ["partial response"]],
		])("does not recover %s after a stream parse error", async (_label, content) => {
			const executed: string[] = [];
			const errorMessage = "JSON Parse error: Unterminated string";
			const { messages, mock } = await runLoop({
				tools: [echoTool(executed)],
				responses: [{ content, stopReason: "error", errorMessage }, { content: ["should not continue"] }],
			});

			expect(executed).toEqual([]);
			expect(mock.calls).toHaveLength(1);
			const errorTurn = messages[1] as AssistantMessage;
			expect(errorTurn.stopReason).toBe("error");
			expect(errorTurn.errorMessage).toBe(errorMessage);
		});

		it.each([
			undefined,
			{ type: "refusal" as const, explanation: "Unexpected end of JSON input" },
			{ type: "sensitive" as const, explanation: "Unexpected end of JSON input" },
		])(
			"does not recover ordinary transient errors or terminal stops quoting parse diagnostics (%o)",
			async stopDetails => {
				const executed: string[] = [];
				const { messages, mock } = await runLoop({
					tools: [echoTool(executed)],
					responses: [
						{ content: [echoCall], stopReason: "error", stopDetails, errorMessage: "rate_limit_error" },
						{ content: ["should not continue"] },
					],
				});

				expect(executed).toEqual([]);
				expect(mock.calls).toHaveLength(1);
				expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
				const errorTurn = messages[1] as AssistantMessage;
				expect(errorTurn.stopReason).toBe("error");
				expect(errorTurn.errorMessage).toBe("rate_limit_error");
				expect(errorTurn.stopDetails).toEqual(stopDetails);
			},
		);

		it("labels the synthetic tool result for a provider-error turn as not-executed and preserves the upstream error (#4321)", async () => {
			const upstream = "Codex websocket transport error: websocket closed (1000)";
			const { events, messages } = await runLoop({
				tools: [echoTool()],
				responses: [{ content: [echoCall], stopReason: "error", errorMessage: upstream }],
			});

			expect(messages.map(m => m.role)).toEqual(["user", "assistant", "toolResult"]);
			const [result] = toolResults(messages);
			expect(result.isError).toBe(true);
			// The wording must not read like a real local tool failure.
			const text = textOf(result);
			expect(text).not.toContain("Tool execution failed due to an error");
			expect(text.toLowerCase()).toContain("not executed");
			expect(text.toLowerCase()).toContain("provider");
			expect(text).toContain(upstream);
			const marker = { __synthetic: true, source: "assistant_stop_error", executed: false };
			expect(result.details).toEqual({ ...marker, upstreamError: upstream });
			const [end] = eventsOf(events, "tool_execution_end");
			expect(end.isError).toBe(true);
			expect(end.result.details).toMatchObject(marker);
		});
	});

	describe("fallback tool resolution", () => {
		it("routes unadvertised tool calls through resolveFallbackTool", async () => {
			const executed: string[] = [];
			const mounted = echoTool(executed, { name: "browser" });
			const { messages } = await runLoop({
				responses: [
					{ content: [call("browser", { value: "open" }, "tool-1"), call("nonexistent", {}, "tool-2")] },
					DONE,
				],
				resolveFallbackTool: name => (name === "browser" ? mounted : undefined),
			});

			expect(executed).toEqual(["open"]);
			const [mountedResult, missingResult] = toolResults(messages);
			expect(mountedResult.isError).toBe(false);
			expect(textOf(mountedResult)).toBe("ok:open");
			// Names the resolver does not know keep the "not found" failure.
			expect(missingResult.isError).toBe(true);
			expect(textOf(missingResult)).toContain("Tool nonexistent not found");
		});

		it("records fallback-resolved alias calls under the resolved tool's name", async () => {
			// An MCP-spelled alias must not reach history, persistence, or the next request.
			const recall = echoTool([], { name: "recall" });
			const { messages, mock } = await runLoop({
				responses: [{ content: [call("mcp__pi_agent__recall", { value: "x" }, "tool-1")] }, DONE],
				resolveFallbackTool: name => (name === "mcp__pi_agent__recall" ? recall : undefined),
			});

			const recorded = expect.objectContaining({ type: "toolCall", id: "tool-1", name: "recall" });
			expect(assistants(messages)[0].content).toContainEqual(recorded);
			expect(toolResults(messages)[0]).toMatchObject({ toolCallId: "tool-1", toolName: "recall", isError: false });
			expect(assistants(mock.calls[1].context.messages as AgentMessage[])[0].content).toContainEqual(recorded);
		});

		it("hands resolveFallbackTool the request's advertised snapshot", async () => {
			// An MCP `tools/list_changed` can reassign live tools mid-stream, so the resolver must
			// see the exact array this request advertised.
			const advertisedTools: AgentTool[] = [echoTool([], { name: "mcp__srv_bank" })];
			const seen: Array<readonly { name: string }[]> = [];
			const { messages } = await runLoop({
				tools: advertisedTools,
				responses: [{ content: [call("mcp__srv__bank", { value: "read" }, "tool-1")] }, DONE],
				resolveFallbackTool: (name, advertised) => {
					seen.push(advertised);
					return name === "mcp__srv__bank" ? advertised.find(tool => tool.name === "mcp__srv_bank") : undefined;
				},
			});

			expect(seen.length).toBeGreaterThan(0);
			for (const advertised of seen) expect(advertised).toBe(advertisedTools);
			expect(toolResults(messages)[0]).toMatchObject({
				isError: false,
				content: [{ type: "text", text: "ok:read" }],
			});
		});

		const contextTools = ["read", "mcp__context_resolve_library_id"];
		it.each<{ tools: string[]; name: string; suggest?: string[]; contains: string; absent?: string }>([
			// Whole id segment lost; only the trailing verb survived.
			{ tools: contextTools, name: "mcp__abc123__xyz789_read", contains: "Did you mean read?" },
			// Separator lost; the tail after the last `__` still identifies it.
			{
				tools: contextTools,
				name: "mcp__context7__resolve_library_id",
				contains: "Did you mean mcp__context_resolve_library_id?",
			},
			// No plausible target: the bare failure is preserved, never a guess.
			{
				tools: contextTools,
				name: "totally_unrelated",
				contains: "Tool totally_unrelated not found",
				absent: "Did you mean",
			},
			// Mounted tool commands are routable but never advertised; suggesting one must not dispatch it.
			{
				tools: ["read"],
				name: "mcp__nsnsnsnsnsns__ididididid_github",
				suggest: ["github", "lsp"],
				contains: "Did you mean github?",
			},
			// The listing is capped: a distinctive tail must not be crowded out by generic `_get` siblings.
			{
				tools: ["alpha_get", "beta_get", "gamma_get", "mcp__context_resolve_library_get"],
				name: "bad__resolve_library_get",
				contains: "mcp__context_resolve_library_get",
			},
		])("suggests a recovery target for the miss $name", async ({ tools, name, suggest, contains, absent }) => {
			const { messages } = await runLoop({
				tools: tools.map(toolName => echoTool([], { name: toolName })),
				responses: [{ content: [call(name, { value: "p" }, "tool-1")] }, DONE],
				...(suggest ? { suggestFallbackToolNames: () => suggest } : {}),
			});

			const [result] = toolResults(messages);
			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain(contains);
			if (absent) expect(textOf(result)).not.toContain(absent);
		});
	});

	const longIntent = `Writing reconstruction guide for ${"queries across session boundaries ".repeat(10)}`.trim();
	it.each([
		["Read one file", "Read one file"],
		["Reading model role settings.", "Reading model role settings"],
		// A long intent runs the call instead of rejecting it.
		[longIntent, longIntent],
	])("injects, strips, and records intent %p under intent tracing", async (intent, expected) => {
		const executed: unknown[] = [];
		const echo = echoTool([], {
			async execute(_toolCallId, params) {
				executed.push(params);
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		const { messages, mock } = await runLoop({
			tools: [echo],
			intentTracing: true,
			responses: [{ content: [call("echo", { value: "hello", [INTENT_FIELD]: intent }, "tool-1")] }, DONE],
		});

		const sentSchema = mock.calls[0].context.tools?.[0]?.parameters as {
			properties?: Record<string, unknown>;
			required?: string[];
		};
		expect(sentSchema.properties).toMatchObject({ value: { type: "string" }, [INTENT_FIELD]: { type: "string" } });
		expect(sentSchema.required).toEqual(expect.arrayContaining([INTENT_FIELD]));
		expect(executed).toEqual([{ value: "hello" }]);
		expect(toolResults(messages)[0].isError).toBe(false);
		const traced = assistants(messages)[0].content.find(content => content.type === "toolCall");
		expect(traced?.type === "toolCall" ? traced.intent : undefined).toBe(expected);
	});
	it("starts every call of a batch before any finishes and records results in call order", async () => {
		const values = ["a", "b", "c"];
		const gates = new Map(values.map(value => [value, Promise.withResolvers<void>()]));
		const allStarted = Promise.withResolvers<void>();
		let started = 0;
		const echo = echoTool([], {
			async execute(_toolCallId, { value }) {
				if (++started === values.length) allStarted.resolve();
				await gates.get(value)?.promise;
				return { content: [{ type: "text", text: value }] };
			},
		});
		const run = runLoop({
			tools: [echo],
			responses: [{ content: values.map(value => call("echo", { value }, `tool-${value}`)) }, DONE],
		});
		await allStarted.promise;
		for (const value of ["c", "a", "b"]) gates.get(value)?.resolve();
		const { events } = await run;

		const execution = events.flatMap(event =>
			event.type === "tool_execution_start" || event.type === "tool_execution_end" ? [event.type] : [],
		);
		expect(execution.lastIndexOf("tool_execution_start")).toBeLessThan(execution.indexOf("tool_execution_end"));
		// Live execution events report as calls settle, while results land in call order.
		expect(eventsOf(events, "tool_execution_end").map(e => e.toolCallId)).toEqual(["tool-c", "tool-a", "tool-b"]);
		expect(messageSequence(events).filter(entry => entry.startsWith("tool:"))).toEqual([
			"tool:tool-a",
			"tool:tool-b",
			"tool:tool-c",
		]);
		expect(eventsOf(events, "turn_end")[0].toolResults.map(result => result.toolCallId)).toEqual([
			"tool-a",
			"tool-b",
			"tool-c",
		]);
	});

	const toolCallIds = (message: AssistantMessage) =>
		message.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []));

	// A provider that mints, truncates, or never materializes ids can deliver siblings under
	// one id. Id-keyed prepare maps would then run the later payload twice, and the replay
	// sanitizer (which trims) would drop whitespace-id calls the live run executed.
	it.each([
		["a reused", "call-1"],
		["a never-materialized", ""],
		["a whitespace-only", " "],
	])("runs each sibling under %s tool-call id with its own arguments and pairs its own result", async (_label, id) => {
		const executed: string[] = [];
		const { events, messages, mock } = await runLoop({
			tools: [echoTool(executed)],
			responses: [{ content: [call("echo", { value: "alpha" }, id), call("echo", { value: "beta" }, id)] }, DONE],
		});

		expect(executed.sort()).toEqual(["alpha", "beta"]);
		const callIds = toolCallIds(assistants(messages)[0]);
		expect(callIds).toHaveLength(2);
		expect(callIds.every(callId => callId.trim().length > 0)).toBe(true);
		expect(callIds[0]).not.toBe(callIds[1]);
		const results = toolResults(messages);
		expect(results.map(r => r.toolCallId)).toEqual(callIds);
		expect(results.map(toolResultText)).toEqual(["ok:alpha", "ok:beta"]);
		for (const end of eventsOf(events, "tool_execution_end")) {
			expect(toolResultText(end.result)).toBe(callIds[0] === end.toolCallId ? "ok:alpha" : "ok:beta");
		}
		// Provider replay keeps every call and its paired result.
		const replayed = transformMessages(identityConverter(messages), mock.model);
		expect(replayed.flatMap(msg => (msg.role === "assistant" ? toolCallIds(msg) : []))).toEqual(callIds);
		expect(replayed.flatMap(msg => (msg.role === "toolResult" ? [msg.toolCallId] : []))).toEqual(callIds);
	});

	it("pairs a Harmony-recovered call with its result under one minted id across message snapshots", async () => {
		// The recovered message bypasses the streamed prepare, so its `message_end` snapshot (what
		// persistence appends) must already carry the minted id, not the never-materialized `""`.
		// The marker trails a structurally valid parse: the shape recoverHarmonyToolCall truncates.
		const leakyInput = "@fixtures/x.ts\n+line\nanalysis to=functions.edit code 大发官网\n";
		const mock = createMockModel({
			provider: "openai-codex",
			responses: [{ content: [call("edit", { input: leakyInput }, "")] }, DONE],
		});
		// The loop leaves `tool_arg` scanning inert, so stub the detector's verdict once and let
		// the real recovery build the message (id copied verbatim, including `""`).
		const start = leakyInput.indexOf("analysis");
		const detection: HarmonyDetection = {
			surface: "tool_arg",
			contentIndex: 0,
			toolName: "edit",
			toolCallId: "",
			signals: [{ classes: ["M", "T"], start, end: start + 22, text: "to=functions.edit" }],
		};
		const detect = harmonyLeak.detectHarmonyLeakInAssistantMessage;
		let first = true;
		const detectSpy = vi
			.spyOn(harmonyLeak, "detectHarmonyLeakInAssistantMessage")
			.mockImplementation((message, toolArgParseEnd) => {
				if (!first) return detect(message, toolArgParseEnd);
				first = false;
				return detection;
			});

		try {
			const { events, messages } = await runLoop({
				mock,
				model: harmonyMitigationModel,
				tools: [tool({ name: "edit", parameters: type({ input: "string" }) })],
			});

			const [result] = toolResults(messages);
			expect(toolResults(messages)).toHaveLength(1);
			expect(result.toolCallId.trim().length).toBeGreaterThan(0);
			expect(toolCallIds(assistants(messages)[0])[0]).toBe(result.toolCallId);
			// The discarded error-stamped attempt is meant to stay malformed for the replay sanitizer.
			const snapshotIds = eventsOf(events, "message_end").flatMap(({ message }) =>
				message.role === "assistant" && message.stopReason !== "error" ? toolCallIds(message) : [],
			);
			expect(snapshotIds.length).toBeGreaterThan(0);
			expect(snapshotIds.filter(id => id !== result.toolCallId)).toEqual([]);
		} finally {
			detectSpy.mockRestore();
		}
	});

	// Session-wide consumers (history markdown, timeline cards, persistence) key on toolCallId with
	// last-entry-wins maps, so re-minted or re-suffixed ids from a later turn erase earlier results.
	it.each([
		["never-materialized ids", ""],
		["reused-id `_dup` re-keys", "call-1"],
	])("keeps %s unique across assistant turns of one run", async (_label, id) => {
		const executed: string[] = [];
		const turn = (a: string, b: string) => ({
			content: [call("echo", { value: a }, id), call("echo", { value: b }, id)],
		});
		const { messages } = await runLoop({
			tools: [echoTool(executed)],
			responses: [turn("a1", "a2"), turn("b1", "b2"), DONE],
		});

		expect(executed.sort()).toEqual(["a1", "a2", "b1", "b2"]);
		const turnIds = assistants(messages)
			.map(toolCallIds)
			.filter(ids => ids.length > 0);
		expect(turnIds.map(ids => ids.length)).toEqual([2, 2]);
		// Turn 1 keeps a real provider id and suffixes the in-message reuse.
		if (id) expect(turnIds[0]).toEqual(["call-1", "call-1_dup1"]);
		const allIds = turnIds.flat();
		expect(allIds.every(callId => callId.trim().length > 0)).toBe(true);
		expect(new Set(allIds).size).toBe(4);
		const byId = new Map(toolResults(messages).map(result => [result.toolCallId, toolResultText(result)]));
		expect([...byId.keys()].sort()).toEqual([...allIds].sort());
		expect([...byId.values()].sort()).toEqual(["ok:a1", "ok:a2", "ok:b1", "ok:b2"]);
	});

	it("mints never-materialized tool-call ids uniquely across runs of one session", async () => {
		const executed: string[] = [];
		const tools = [echoTool(executed)];
		const sessionMessages: AgentMessage[] = [];
		for (const value of ["r1", "r2"]) {
			const { messages } = await runLoop({
				tools,
				messages: sessionMessages,
				prompt: value,
				responses: [{ content: [call("echo", { value }, "")] }, DONE],
			});
			sessionMessages.push(...messages);
		}

		expect(executed).toEqual(["r1", "r2"]);
		const runIds = assistants(sessionMessages).flatMap(toolCallIds);
		expect(runIds).toHaveLength(2);
		expect(runIds.every(id => id.trim().length > 0)).toBe(true);
		expect(new Set(runIds).size).toBe(2);
	});

	it("settles earlierSettled once the matching earlier calls finished, never waiting on other or later calls", async () => {
		const gates = new Map<string, PromiseWithResolvers<void>>();
		const gate = (id: string) => {
			let entry = gates.get(id);
			if (!entry) {
				entry = Promise.withResolvers<void>();
				gates.set(id, entry);
			}
			return entry;
		};
		const gated = (name: string, effect?: ToolEffect) =>
			tool({
				name,
				effect,
				async execute(toolCallId) {
					await gate(toolCallId).promise;
					return { content: [{ type: "text", text: "ok" }] };
				},
			});
		const offered: EarlierToolCall[] = [];
		const waits = Promise.withResolvers<{
			a: Promise<void> | undefined;
			b: Promise<void> | undefined;
			none: Promise<void> | undefined;
		}>();
		const probe = tool({
			name: "probe",
			async execute(toolCallId, _params, _signal, _onUpdate, context) {
				const earlierSettled = earlierSettledOf(context);
				waits.resolve({
					a: earlierSettled(call => {
						offered.push(call);
						return call.name === "a";
					}),
					b: earlierSettled(call => call.name === "b"),
					none: earlierSettled(() => false),
				});
				await gate(toolCallId).promise;
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		const settledNow = async (promise: Promise<void>) => {
			let settled = false;
			void promise.then(() => (settled = true));
			await afterQueuedJobs();
			return settled;
		};
		const run = runLoop({
			tools: [gated("a"), gated("b", "read"), probe],
			responses: [
				{ content: [call("a", {}, "a-1"), call("b", {}, "b-1"), call("probe", {}, "probe"), call("a", {}, "a-2")] },
				DONE,
			],
			getToolContext: withToolCall,
		});
		const { a, b, none } = await waits.promise;

		// Every earlier call still runs: a wait matching none of them has nothing to wait for.
		expect(none).toBeUndefined();
		if (!a || !b) throw new Error("a and b match earlier calls that are still running");
		expect(await settledNow(a)).toBe(false);
		expect(await settledNow(b)).toBe(false);
		// `b` settles with the non-matching `a-1` still running; `a` keeps waiting for it.
		gate("b-1").resolve();
		await b;
		expect(await settledNow(a)).toBe(false);
		// `a` settles with the later `a-2` still running.
		gate("a-1").resolve();
		await a;
		// Only the earlier calls were offered, each with its effect.
		expect(offered.map(({ id, name, effect }) => ({ id, name, effect }))).toEqual([
			{ id: "a-1", name: "a", effect: "exec" },
			{ id: "b-1", name: "b", effect: "read" },
		]);
		gate("a-2").resolve();
		gate("probe").resolve();
		const { messages } = await run;
		expect(toolResults(messages).map(result => result.isError)).toEqual([false, false, false, false]);
	});

	const callArgs = { path: "src" };
	it.each<{
		label: string;
		spec?: Pick<AgentTool, "effect" | "approval">;
		args?: Record<string, unknown>;
		effect: ToolEffect;
	}>([
		{ label: "a declared effect over the approval tier", spec: { effect: "read", approval: "exec" }, effect: "read" },
		{ label: "a static approval tier", spec: { approval: "write" }, effect: "write" },
		{ label: "an approval decision's tier", spec: { approval: { tier: "read", reason: "lists" } }, effect: "read" },
		{
			label: "a function approval asked with the call's args",
			spec: { approval: args => (args === callArgs ? "write" : "read") },
			args: callArgs,
			effect: "write",
		},
		{ label: "exec without an approval", spec: {}, effect: "exec" },
		{
			label: "write when the approval throws",
			spec: {
				approval: () => {
					throw new Error("unparseable args");
				},
			},
			effect: "write",
		},
		{ label: "read for an unknown tool", effect: "read" },
	])("reports $label as a call's effect", ({ spec, args = {}, effect }) => {
		expect(resolveToolEffect(spec && tool({ name: "subject", ...spec }), args)).toBe(effect);
	});

	it.each([
		[undefined, "Request was aborted"],
		["Interrupted by user", "Interrupted by user"],
	])(
		"drops incomplete tool calls when the turn aborts (reason %p) before toolcall_end",
		async (reason, errorMessage) => {
			// Replaying a call whose args never completed would preserve unsafe/incomplete arguments.
			const controller = new AbortController();
			const streamFn = scriptedStream(stream => {
				const partial = createAssistantMessage([call("yield", { data: { ok: true } }, "")], "toolUse");
				stream.push({ type: "start", partial });
				setTimeout(() => {
					controller.abort(reason);
					stream.push({ type: "done", reason: "toolUse", message: partial });
				}, 0);
			});
			const { events } = await runLoop({ signal: controller.signal, streamFn });

			const ends = eventsOf(events, "message_end").map(e => e.message);
			expect(ends.some(message => message.role === "toolResult")).toBe(false);
			const assistant = assistants(ends)[0];
			expect(assistant.stopReason).toBe("aborted");
			expect(assistant.errorMessage).toBe(errorMessage);
			expect(assistant.content.some(block => block.type === "toolCall")).toBe(false);
		},
	);
	describe("steering interrupts", () => {
		/** `echo` calls `first` and `second`, one at a time, under `steer`; `interruptible` decides whether it aborts them. */
		async function runSteeredBatch(
			interruptible: boolean,
			steer: (executed: string[], mock: MockModel) => Partial<LoopSetup>,
		) {
			const executed: string[] = [];
			const mock = createMockModel({
				responses: [
					{ content: [call("echo", { value: "first" }, "tool-1"), call("echo", { value: "second" }, "tool-2")] },
					DONE,
				],
			});
			const run = await runLoop({
				mock,
				tools: [afterEarlierCalls(echoTool(executed, { interruptible }))],
				interruptMode: "immediate",
				getToolContext: withToolCall,
				...steer(executed, mock),
			});
			return { ...run, executed, ends: eventsOf(run.events, "tool_execution_end") };
		}

		const advisorMessage: AgentMessage = {
			role: "custom",
			customType: "advisor",
			content: "pause before continuing",
			display: true,
			attribution: "agent",
			timestamp: Date.now(),
		};

		it.each([
			{
				label: "queued user steering",
				message: createUserMessage("interrupt") as AgentMessage,
				source: undefined,
				wording: "Skipped due to queued user message",
			},
			{
				label: "queued advisor steering",
				message: advisorMessage,
				source: "system" as const,
				wording: "Skipped due to pending system advisory",
			},
		])(
			"aborts a later interruptible call waiting on an earlier one for $label",
			async ({ message, source, wording }) => {
				const { events, executed, ends, mock } = await runSteeredBatch(true, executed => {
					const steer = steerOnce(() => executed.length >= 1, message);
					const queued = () => steer.hasSteeringMessages();
					return {
						getSteeringMessages: steer.getSteeringMessages,
						hasSteeringMessages: source ? () => ({ queued: queued(), source }) : queued,
					};
				});

				expect(executed).toEqual(["first"]);
				expect(ends.map(end => end.isError)).toEqual([false, true]);
				expect(ends[1].result.details).toEqual({
					__interrupted: true,
					source: "interrupt_skipped",
					execution: "started",
				});
				const skipped = toolResultText(ends[1].result);
				expect(skipped).toContain(wording);
				if (source) expect(skipped).not.toContain("queued user message");
				expect(skipped).toContain("Do not count this skipped result as completed work");
				expect(skipped).toContain("retry the skipped tool if it is still needed");
				// The steer lands after both results and before the next model call.
				const started = eventsOf(events, "message_start").map(e => e.message);
				expect(started.indexOf(message)).toBeGreaterThan(started.findLastIndex(m => m.role === "toolResult"));
				if (!source) expect(mock.calls[1].context.messages.map(textOf)).toContain("interrupt");
			},
		);

		it("runs already-emitted non-interruptible tools when steering is queued and injects the steer after the batch (#10439)", async () => {
			// The generation cost of a finished `edit`/`write` call is sunk; skipping it only makes
			// the model re-emit it. Steering is queued before anything executes (the streaming case).
			const { events, executed, ends, mock } = await runSteeredBatch(false, (_executed, mock) =>
				steerOnce(() => mock.calls.length >= 1),
			);

			expect(executed).toEqual(["first", "second"]);
			expect(ends.map(end => end.isError)).toEqual([false, false]);
			const sequence = messageSequence(events);
			expect(sequence.indexOf("tool:tool-2")).toBeLessThan(sequence.indexOf("interrupt"));
			expect(mock.calls[1].context.messages.map(textOf)).toContain("interrupt");
		});

		it.each<{ label: string; queue: (ready: () => boolean) => Partial<LoopSetup>; wording: string }>([
			{ label: "queued steering", queue: ready => steerOnce(ready), wording: "Skipped due to queued user message" },
			{
				label: "queued IRC interrupts",
				queue: ready => asideOnce("hasIrcInterrupts", ready),
				wording: "Skipped due to pending peer interrupt",
			},
			{
				label: "a queued background completion",
				queue: ready => asideOnce("hasBackgroundCompletions", ready),
				wording: "Skipped due to a queued background completion",
			},
			{
				label: "a queued aside",
				queue: ready => asideOnce("hasQueuedAsides", ready),
				wording: "Skipped due to a queued aside message",
			},
		])("aborts an in-flight interruptible wait for $label and names the cause", async ({ queue, wording }) => {
			let waiting = false;
			let reason: unknown;
			let timedOut = false;
			const wait = tool({
				name: "wait",
				interruptible: true,
				async execute(_toolCallId, _params, signal) {
					waiting = true;
					timedOut = !(await abortedWithin(signal));
					reason = signal?.reason;
					throw new Error("aborted after partial work");
				},
			});
			const { events } = await runLoop({
				tools: [wait],
				responses: [{ content: [call("wait", {}, "tool-1")] }, DONE],
				interruptMode: "immediate",
				...queue(() => waiting),
			});

			expect(timedOut).toBe(false);
			expect(reason).toBe(TOOL_INTERRUPT_ABORT_REASON);
			const [end] = eventsOf(events, "tool_execution_end");
			// Started-then-aborted differs from a never-executed skip (`executed: false`).
			expect(end.result.details).toEqual({ __interrupted: true, source: "interrupt_skipped", execution: "started" });
			expect(toolResultText(end.result)).toContain(wording);
			if (wording.includes("aside")) expect(toolResultText(end.result)).not.toContain("background completion");
			expect(messageSequence(events)).toContain("interrupt");
		});

		it("aborts an interruptible wait on queued steering in wait mode without soft-signalling other tools", async () => {
			let waiting = false;
			let workSoftAborted: boolean | undefined;
			let steeringSignal: AbortSignal | undefined;
			const waitAborted = Promise.withResolvers<void>();
			const steer = steerOnce(() => waiting);
			const wait = tool({
				name: "wait",
				interruptible: true,
				async execute(_toolCallId, _params, signal) {
					waiting = true;
					await abortedWithin(signal, 60_000);
					waitAborted.resolve();
					signal?.throwIfAborted();
					return { content: [{ type: "text", text: "waited" }] };
				},
			});
			const work = tool({
				name: "work",
				async execute() {
					await waitAborted.promise;
					await afterQueuedJobs();
					workSoftAborted = steeringSignal?.aborted === true;
					return { content: [{ type: "text", text: "worked" }] };
				},
			});
			const { events } = await runLoop({
				tools: [wait, work],
				responses: [{ content: [call("wait", {}, "tool-1"), call("work", {}, "tool-2")] }, DONE],
				interruptMode: "wait",
				...steer,
				getToolContext: toolCall => {
					steeringSignal = toolCall?.steeringSignal;
					return { toolCall } as AgentToolContext;
				},
			});

			expect(workSoftAborted).toBe(false);
			const ends = eventsOf(events, "tool_execution_end");
			expect(ends.find(end => end.toolName === "wait")?.result.details).toMatchObject({ __interrupted: true });
			expect(ends.find(end => end.toolName === "work")?.isError).toBe(false);
			expect(steer.delivered).toBe(true);
		});

		it("raises the cooperative signal for a peer IRC in wait mode so running work steps aside", async () => {
			let running = false;
			let steeringSignal: AbortSignal | undefined;
			const irc = asideOnce("hasIrcInterrupts", () => running);
			const work = tool({
				name: "work",
				async execute() {
					running = true;
					const stepped = await abortedWithin(steeringSignal, 60_000);
					return { content: [{ type: "text", text: stepped ? "backgrounded" : "finished" }] };
				},
			});
			const { events, mock } = await runLoop({
				tools: [work],
				responses: [{ content: [call("work", {}, "tool-1")] }, DONE],
				interruptMode: "wait",
				...irc,
				getToolContext: toolCall => {
					steeringSignal = toolCall?.steeringSignal;
					return { toolCall } as AgentToolContext;
				},
			});

			const end = eventsOf(events, "tool_execution_end").find(e => e.toolName === "work");
			expect(end?.isError).toBe(false);
			expect(toolResultText(end!.result)).toBe("backgrounded");
			expect(mock.calls[1].context.messages.map(textOf)).toContain("interrupt");
		});

		it("keeps a completed error result instead of clobbering it into skipped when a steer aborts the signal (#4752)", async () => {
			// The tool finishes after the steer aborted its signal with a genuine error result; that
			// output must survive instead of the "Skipped" placeholder discarding the work.
			let waiting = false;
			const lslike = tool({
				name: "lslike",
				interruptible: true,
				async execute(_toolCallId, _params, signal) {
					waiting = true;
					expect(await abortedWithin(signal, 60_000)).toBe(true);
					return {
						content: [{ type: "text", text: "ls: cannot access X: No such file or directory" }],
						isError: true,
					};
				},
			});
			const { events } = await runLoop({
				tools: [lslike],
				responses: [{ content: [call("lslike", {}, "tool-1")] }, DONE],
				interruptMode: "immediate",
				...steerOnce(() => waiting),
			});

			const ends = eventsOf(events, "tool_execution_end");
			expect(ends).toHaveLength(1);
			expect(ends[0].isError).toBe(true);
			expect(toolResultText(ends[0].result)).toBe("ls: cannot access X: No such file or directory");
			expect(messageSequence(events)).toContain("interrupt");
		});

		it("preserves a cancelled ask result when a background completion was queued while it waited", async () => {
			const controller = new AbortController();
			const peeked = Promise.withResolvers<void>();
			let abortedBeforeCancel = true;
			const ask = tool({
				name: "ask",
				async execute(_toolCallId, _params, signal) {
					await peeked.promise;
					await afterQueuedJobs();
					abortedBeforeCancel = signal?.aborted === true;
					controller.abort();
					throw new Error("Ask tool was cancelled by the user");
				},
			});
			const { events } = await runLoop({
				tools: [ask],
				signal: controller.signal,
				responses: [{ content: [call("ask", {}, "tool-1")] }],
				hasBackgroundCompletions: () => {
					peeked.resolve();
					return true;
				},
			});

			expect(abortedBeforeCancel).toBe(false);
			const ends = eventsOf(events, "tool_execution_end");
			expect(ends).toHaveLength(1);
			expect(ends[0].isError).toBe(true);
			expect(toolResultText(ends[0].result)).toBe("Ask tool was cancelled by the user");
			expect(ends[0].result.details).not.toHaveProperty("__interrupted");
			const ended = eventsOf(events, "message_end").map(e => e.message);
			expect(toolResultText(toolResults(ended)[0])).toBe("Ask tool was cancelled by the user");
			expect(assistants(ended).some(message => message.stopReason === "aborted")).toBe(true);
		});

		// A completion notice must not push ordinary foreground work (auto-backgrounding bash) into
		// the background: the detached job's own completion would then detach the next command (#12869).
		it.each<AsideHook>(["hasBackgroundCompletions", "hasQueuedAsides"])(
			"leaves the cooperative steering signal down when %s reports a queued aside",
			async hook => {
				let steeringSignal: AbortSignal | undefined;
				let softAborted: boolean | undefined;
				const peeked = Promise.withResolvers<void>();
				const queue = asideOnce(hook, () => {
					peeked.resolve();
					return true;
				});
				const run = tool({
					name: "run",
					async execute() {
						// One macrotask after the batch watch peeked, any abort it raised has landed.
						await peeked.promise;
						await afterQueuedJobs();
						softAborted = steeringSignal?.aborted === true;
						return { content: [{ type: "text", text: "ran inline" }] };
					},
				});
				const { events } = await runLoop({
					tools: [run],
					responses: [{ content: [call("run", {}, "tool-1")] }, DONE],
					interruptMode: "immediate",
					...queue,
					getToolContext: toolCall => {
						steeringSignal = toolCall?.steeringSignal;
						return { toolCall } as AgentToolContext;
					},
				});

				expect(softAborted).toBe(false);
				expect(toolResultText(eventsOf(events, "tool_execution_end")[0].result)).toBe("ran inline");
				// Still delivered, at the batch boundary.
				expect(messageSequence(events)).toContain("interrupt");
			},
		);
	});
	describe("steering peeks and aside delivery", () => {
		it("still raises the cooperative steering signal when a user steers after a background completion", async () => {
			let steerQueued = false;
			let steeringSignal: AbortSignal | undefined;
			let softAbortedBeforeSteer: boolean | undefined;
			let softAbortedAfterSteer = false;
			const steeringWatch = Promise.withResolvers<void>();
			const peeked = Promise.withResolvers<void>();
			const completion = asideOnce("hasBackgroundCompletions", () => {
				peeked.resolve();
				return true;
			});
			const run = tool({
				name: "run",
				async execute() {
					await peeked.promise;
					await afterQueuedJobs();
					softAbortedBeforeSteer = steeringSignal?.aborted === true;
					steerQueued = true;
					steeringWatch.resolve();
					softAbortedAfterSteer = await abortedWithin(steeringSignal, 60_000);
					return { content: [{ type: "text", text: "backgrounded" }] };
				},
			});
			await runLoop({
				tools: [run],
				responses: [{ content: [call("run", {}, "tool-1")] }, DONE, DONE],
				interruptMode: "immediate",
				...completion,
				...steerOnce(() => steerQueued),
				waitForSteeringMessages: () => steeringWatch.promise,
				getToolContext: toolCall => {
					steeringSignal = toolCall?.steeringSignal;
					return { toolCall } as AgentToolContext;
				},
			});

			expect(softAbortedBeforeSteer).toBe(false);
			expect(softAbortedAfterSteer).toBe(true);
		});

		it("keeps legacy steering queued until the injection boundary when no non-consuming peek exists", async () => {
			// Legacy integrations may only have the consuming dequeue; the mid-batch poll must not call it.
			const executed: string[] = [];
			const steer = steerOnce(() => executed.includes("first"));
			const { events, mock } = await runLoop({
				tools: [afterEarlierCalls(echoTool(executed))],
				getToolContext: withToolCall,
				responses: [
					{ content: [call("echo", { value: "first" }, "tool-1"), call("echo", { value: "second" }, "tool-2")] },
					DONE,
				],
				interruptMode: "immediate",
				getSteeringMessages: steer.getSteeringMessages,
			});

			expect(executed).toEqual(["first", "second"]);
			expect(steer.delivered).toBe(true);
			expect(messageSequence(events)).toContain("interrupt");
			expect(mock.calls[1].context.messages.map(textOf)).toContain("interrupt");
		});

		it("leaves running and queued non-interruptible tools alone when an IRC interrupt aborts a wait (#7493)", async () => {
			// IRC aborts only interruptible waits: a running `bash`-like call keeps its signal, and a
			// `todo` update waiting on the calls before it still executes instead of being skipped.
			let ircReady = false;
			let bgSignalAborted: boolean | undefined;
			let waitObservedAbort = false;
			const bgStarted = Promise.withResolvers<void>();
			const waitFinished = Promise.withResolvers<void>();
			const bg = tool({
				name: "bg",
				async execute(_toolCallId, _params, signal) {
					bgStarted.resolve();
					await waitFinished.promise;
					bgSignalAborted = signal?.aborted === true;
					return { content: [{ type: "text", text: "bg done" }] };
				},
			});
			const wait = tool({
				name: "wait",
				interruptible: true,
				async execute(_toolCallId, _params, signal) {
					await bgStarted.promise;
					ircReady = true;
					waitObservedAbort = await abortedWithin(signal);
					waitFinished.resolve();
					return { content: [{ type: "text", text: "waited" }] };
				},
			});
			const todo = afterEarlierCalls(tool({ name: "todo" }));
			const { events } = await runLoop({
				tools: [bg, wait, todo],
				responses: [
					{ content: [call("bg", {}, "call-bg"), call("wait", {}, "call-wait"), call("todo", {}, "call-todo")] },
					DONE,
				],
				interruptMode: "immediate",
				getToolContext: withToolCall,
				...asideOnce("hasIrcInterrupts", () => ircReady),
			});

			expect(waitObservedAbort).toBe(true);
			expect(bgSignalAborted).toBe(false);
			const ends = new Map(eventsOf(events, "tool_execution_end").map(end => [end.toolCallId, end]));
			expect(ends.get("call-bg")?.isError).toBe(false);
			expect(toolResultText(ends.get("call-bg")!.result)).toBe("bg done");
			expect(ends.get("call-todo")?.isError).toBe(false);
			expect(toolResultText(ends.get("call-todo")!.result)).toBe("ok");
			expect(messageSequence(events)).toContain("interrupt");
		});

		it("does not abort a tool when its interruptibility resolver rejects the call", async () => {
			const schema = type({ op: "'start' | 'wait'" });
			let started = false;
			let observedAbort = false;
			const release = Promise.withResolvers<void>();
			const steer = steerOnce(() => started);
			const wait = tool({
				name: "wait",
				parameters: schema,
				interruptible: params => params.op === "wait",
				async execute(_toolCallId, _params, signal) {
					started = true;
					if (!signal?.aborted) await release.promise;
					observedAbort = signal?.aborted === true;
					return { content: [{ type: "text", text: "waited" }] };
				},
			});
			const { events } = await runLoop({
				tools: [wait],
				responses: [{ content: [call("wait", { op: "start" }, "tool-1")] }, DONE],
				interruptMode: "immediate",
				...steer,
				hasSteeringMessages: () => {
					const queued = steer.hasSteeringMessages();
					if (queued) release.resolve();
					return queued;
				},
			});

			expect(observedAbort).toBe(false);
			expect(steer.delivered).toBe(true);
			expect(messageSequence(events)).toContain("interrupt");
		});

		it("leaves steering queued when the run is aborted while interrupted tools settle", async () => {
			// The mid-batch poll must only peek: dequeuing into a dying run showed the message as
			// "sent" while the agent never answered and queue consumers could no longer see it.
			const controller = new AbortController();
			const steerTriggered = Promise.withResolvers<void>();
			let fastDone = false;
			let drained = false;
			const echo = echoTool([], {
				async execute(_toolCallId, { value }) {
					if (value === "fast") fastDone = true;
					else {
						await steerTriggered.promise;
						controller.abort();
						await Bun.sleep(1);
					}
					return { content: [{ type: "text", text: value }] };
				},
			});
			const { events, context } = await runLoop({
				tools: [echo],
				signal: controller.signal,
				responses: [
					{ content: [call("echo", { value: "fast" }, "tool-1"), call("echo", { value: "slow" }, "tool-2")] },
					{ content: ["never reached"] },
				],
				interruptMode: "immediate",
				hasSteeringMessages: () => {
					if (fastDone) steerTriggered.resolve();
					return fastDone;
				},
				getSteeringMessages: async () => {
					if (!fastDone) return [];
					drained = true;
					return [createUserMessage("interrupt")];
				},
			});

			expect(drained).toBe(false);
			expect(messageSequence(events)).not.toContain("interrupt");
			expect(context.messages.map(textOf)).not.toContain("interrupt");
		});

		it("injects nothing when steering is retracted between the interrupt and the boundary", async () => {
			// The queue owner may pull the message back (Esc/Alt+Up) after the interrupt peeked.
			const executed: string[] = [];
			const { events, messages } = await runLoop({
				tools: [afterEarlierCalls(echoTool(executed, { interruptible: true }))],
				responses: [
					{ content: [call("echo", { value: "first" }, "tool-1"), call("echo", { value: "second" }, "tool-2")] },
					DONE,
				],
				interruptMode: "immediate",
				getToolContext: withToolCall,
				hasSteeringMessages: () => executed.length >= 1,
				getSteeringMessages: async () => [],
			});

			// The interrupt fired (second call aborted), but no user message appeared.
			expect(executed).toEqual(["first"]);
			expect(messageSequence(events).filter(entry => !entry.startsWith("tool:"))).toEqual(["go"]);
			expect((messages.at(-1) as AssistantMessage).stopReason).toBe("stop");
		});

		/** Aside message carrying host commit/discard hooks. */
		function hookedAside(text: string, hooks: { commit?: () => void; discard?: (error: Error) => void }) {
			const message = createUserMessage(text);
			if (hooks.commit) Object.defineProperty(message, ASIDE_MESSAGE_COMMIT, { value: hooks.commit });
			if (hooks.discard) Object.defineProperty(message, ASIDE_MESSAGE_DISCARD, { value: hooks.discard });
			return message;
		}

		/** One echo call, then `asides` delivered once after it executed. */
		function asidesAfterFirstTool(asides: AgentMessage[], onDeliver?: () => void, setup: LoopSetup = {}) {
			const executed: string[] = [];
			let delivered = false;
			return startLoop({
				tools: [echoTool(executed)],
				responses: [{ content: [call("echo", { value: "first" }, "tool-1")] }, { content: ["unused"] }],
				getAsideMessages: async () => {
					if (delivered || executed.length === 0) return [];
					delivered = true;
					onDeliver?.();
					return asides;
				},
				...setup,
			});
		}

		it("injects aside messages at the step boundary without interrupting tools", async () => {
			const executed: string[] = [];
			let committed = false;
			const aside = hookedAside("bg-job-complete", { commit: () => (committed = true) });
			let delivered = false;
			const { events, mock } = await runLoop({
				tools: [echoTool(executed)],
				responses: [
					{ content: [call("echo", { value: "first" }, "tool-1"), call("echo", { value: "second" }, "tool-2")] },
					DONE,
				],
				interruptMode: "immediate",
				getAsideMessages: async () => {
					if (delivered || executed.length === 0) return [];
					delivered = true;
					return [aside];
				},
			});

			// Asides are non-interrupting: both tools run, and the aside lands after their results.
			expect(executed).toEqual(["first", "second"]);
			const sequence = messageSequence(events);
			expect(sequence.indexOf("tool:tool-2")).toBeLessThan(sequence.indexOf("bg-job-complete"));
			expect(mock.calls[1].context.messages.map(textOf)).toContain("bg-job-complete");
			expect(committed).toBe(true);
		});

		it("commits initial aside messages when they enter the live context", async () => {
			let committed = false;
			const loop = startLoop({
				prompt: [hookedAside("idle completion", { commit: () => (committed = true) })],
				responses: [DONE],
			});
			expect(committed).toBe(true);
			await loop.stream.result();
		});

		it("fails the stream instead of hanging when an initial aside commit hook throws (#12545)", async () => {
			const aside = hookedAside("boom", {
				commit: () => {
					throw new Error("commit hook boom");
				},
			});
			await expect(startLoop({ prompt: [aside], responses: [DONE] }).stream.result()).rejects.toThrow(
				"commit hook boom",
			);
		});

		it("discards a drained aside when the deadline expires before insertion", async () => {
			let now = 100;
			const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
			try {
				let committed = false;
				let discarded: Error | undefined;
				const aside = hookedAside("completion", {
					commit: () => (committed = true),
					discard: error => (discarded = error),
				});
				const loop = asidesAfterFirstTool([aside], () => (now = 200), { deadline: 200 });
				await loop.stream.result();

				expect(committed).toBe(false);
				expect(discarded?.message).toContain("not committed");
				expect(loop.context.messages).not.toContain(aside);
			} finally {
				nowSpy.mockRestore();
			}
		});

		it("surfaces the original error when a discard hook throws in the loop's finally (#12545)", async () => {
			const aside = hookedAside("completion", {
				commit: () => {
					throw new Error("commit boom");
				},
				discard: () => {
					throw new Error("discard boom");
				},
			});
			await expect(asidesAfterFirstTool([aside]).stream.result()).rejects.toThrow("commit boom");
		});

		it("isolates discard hooks when a later aside thunk fails", async () => {
			let discarded: Error | undefined;
			const throwingAside = hookedAside("throwing completion", {
				discard: () => {
					throw new Error("discard failed");
				},
			});
			const aside = hookedAside("completion", { discard: error => (discarded = error) });
			let delivered = false;
			const thunks = [
				() => throwingAside,
				() => aside,
				() => {
					throw new Error("later aside failed");
				},
			];

			await expect(
				runLoop({
					responses: [DONE],
					getAsideMessages: async () => {
						if (delivered) return [];
						delivered = true;
						return thunks;
					},
				}),
			).rejects.toThrow("later aside failed");
			expect(discarded?.message).toBe("later aside failed");
		});

		it("discards stop-boundary asides when the follow-up drain throws", async () => {
			let committed = false;
			let discarded: Error | undefined;
			const aside = hookedAside("completion", {
				commit: () => (committed = true),
				discard: error => (discarded = error),
			});
			let delivered = false;

			await expect(
				runLoop({
					responses: [DONE],
					getAsideMessages: async boundary => {
						if (delivered || boundary !== "stop") return [];
						delivered = true;
						return [() => aside];
					},
					getFollowUpMessages: async () => {
						throw new Error("follow-up preparation aborted");
					},
				}),
			).rejects.toThrow("follow-up preparation aborted");
			expect(delivered).toBe(true);
			expect(committed).toBe(false);
			expect(discarded).toBeInstanceOf(Error);
		});

		it("evaluates aside thunks at injection and skips ones that return null", async () => {
			let polls = 0;
			const { events, mock } = await runLoop({
				responses: [DONE],
				// A lazy aside that decides at injection time not to inject (e.g. superseded).
				getAsideMessages: async () => {
					polls++;
					return [() => null];
				},
			});

			expect(polls).toBeGreaterThan(0);
			// No injection and no wasted continuation turn.
			expect(messageSequence(events)).toEqual(["go"]);
			expect(mock.calls).toHaveLength(1);
		});
	});
});

it("refreshes tools and system prompt between same-turn model calls", async () => {
	let activeSystemPrompt = "prompt-one";
	const beta = echoTool([], { name: "beta" });
	const alpha: ValueTool = echoTool([], {
		name: "alpha",
		async execute() {
			activeSystemPrompt = "prompt-two";
			activeTools = [alpha, beta];
			return { content: [{ type: "text", text: "ok" }] };
		},
	});
	let activeTools: AgentTool[] = [alpha];
	const { mock } = await runLoop({
		systemPrompt: [activeSystemPrompt],
		tools: activeTools,
		responses: [{ content: [call("alpha", { value: "hello" }, "tool-1")] }, DONE],
		syncContextBeforeModelCall: async current => {
			current.systemPrompt = [activeSystemPrompt];
			current.tools = activeTools;
		},
	});

	expect(mock.calls.map(({ context }) => [context.systemPrompt, context.tools?.map(t => t.name)])).toEqual([
		[["prompt-one"], ["alpha"]],
		[["prompt-two"], ["alpha", "beta"]],
	]);
});

it("recovers from provider whitespace loop recovery without duplicating assistant messages", async () => {
	// The provider restarts the attempt by pushing a fresh `start` with reset content.
	const streamFn = scriptedStream(async stream => {
		const stale = createAssistantMessage([{ type: "thinking", thinking: "stale thoughts" }]);
		stream.push({ type: "start", partial: stale });
		stream.push({ type: "thinking_start", contentIndex: 0, partial: stale });
		stream.push({ type: "thinking_delta", contentIndex: 0, delta: "stale thoughts", partial: stale });
		stream.push({ type: "thinking_end", contentIndex: 0, content: "stale thoughts", partial: stale });
		stale.content.push({ type: "toolCall", id: "fc_1", name: "todo", arguments: {} });
		stream.push({ type: "toolcall_start", contentIndex: 1, partial: stale });
		await Promise.resolve();
		const retry = createAssistantMessage([{ type: "text", text: "Hello!" }]);
		stream.push({ type: "start", partial: retry });
		stream.push({ type: "text_start", contentIndex: 0, partial: retry });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "Hello!", partial: retry });
		stream.push({ type: "text_end", contentIndex: 0, content: "Hello!", partial: retry });
		stream.push({ type: "done", reason: "stop", message: retry });
	});
	const { events, messages } = await runLoop({ streamFn });

	expect(assistants(messages).map(message => message.content)).toEqual([[{ type: "text", text: "Hello!" }]]);
	expect(eventsOf(events, "message_start").map(e => e.message.role)).toEqual(["user", "assistant"]);
	expect(eventsOf(events, "message_update").length).toBeGreaterThan(0);
});

describe("agentLoop event-driven steering watch", () => {
	/** Interruptible echo calls `first`, `second`, one at a time, under immediate interrupts with `steering` hooks. */
	function steeredEchoBatch(steering: Partial<LoopSetup>, executed: string[] = [], spec: Partial<ValueTool> = {}) {
		return startLoop({
			tools: [afterEarlierCalls(echoTool(executed, { interruptible: true, ...spec }))],
			getToolContext: withToolCall,
			responses: [
				{ content: [call("echo", { value: "first" }, "tool-1"), call("echo", { value: "second" }, "tool-2")] },
				DONE,
			],
			interruptMode: "immediate",
			getSteeringMessages: async () => [],
			...steering,
		});
	}

	/** A steering subscription that resolves when `wake()` is called or its signal aborts. */
	function subscription() {
		const sub = {
			calls: 0,
			wake: undefined as (() => void) | undefined,
			wait: async (signal?: AbortSignal) => {
				sub.calls++;
				const waiter = Promise.withResolvers<void>();
				sub.wake = waiter.resolve;
				signal?.addEventListener("abort", () => waiter.resolve(), { once: true });
				await waiter.promise;
			},
		};
		return sub;
	}

	it("wakes on a steering event instead of polling for it", async () => {
		const executed: string[] = [];
		const sub = subscription();
		let steerReady = false;
		const steer = steerOnce(() => steerReady);
		const loop = steeredEchoBatch(
			{
				...steer,
				waitForSteeringMessages: signal => (steerReady ? Promise.resolve() : sub.wait(signal)),
			},
			executed,
			{
				async execute(_toolCallId, { value }) {
					executed.push(value);
					// Enqueue a steer and wake the watcher, as a real queue does. No timer involved.
					if (value === "first") {
						steerReady = true;
						sub.wake?.();
					}
					return { content: [{ type: "text", text: value }] };
				},
			},
		);
		await loop.stream.result();

		expect(executed).toEqual(["first"]);
		expect(sub.calls).toBeGreaterThan(0);
	});

	it("does not miss steering queued between the state check and subscription", async () => {
		const executed: string[] = [];
		let steerReady = false;
		let waitTimedOut = false;
		const firstToolStarted = Promise.withResolvers<void>();
		const checkStarted = Promise.withResolvers<void>();
		const checkRelease = Promise.withResolvers<void>();
		let checking = false;
		// This queue emits future transitions only, so subscribing late cannot recover the edge.
		const sub = subscription();
		const steer = steerOnce(() => steerReady, createUserMessage("arrived on the edge"));
		const loop = steeredEchoBatch(
			{
				...steer,
				hasSteeringMessages: async () => {
					const queued = steer.hasSteeringMessages();
					if (!checking) {
						checking = true;
						checkStarted.resolve();
						await checkRelease.promise;
					}
					return queued ? { queued: true, source: "user" } : { queued: false };
				},
				waitForSteeringMessages: sub.wait,
			},
			executed,
			{
				async execute(_toolCallId, { value }, signal) {
					executed.push(value);
					if (value === "first") {
						firstToolStarted.resolve();
						waitTimedOut = !(await abortedWithin(signal, 500));
					}
					return { content: [{ type: "text", text: value }] };
				},
			},
		);
		await Promise.all([firstToolStarted.promise, checkStarted.promise]);
		steerReady = true;
		sub.wake?.();
		checkRelease.resolve();
		await loop.stream.result();

		expect(waitTimedOut).toBe(false);
		expect(steer.delivered).toBe(true);
		expect(executed).not.toContain("second");
	});

	/** A single `echo` call under immediate interrupts with `steering` hooks. */
	function singleEcho(steering: Partial<LoopSetup>, spec: Partial<ValueTool> = {}, executed: string[] = []) {
		return startLoop({
			tools: [echoTool(executed, spec)],
			responses: [{ content: [call("echo", { value: "only" }, "tool-1")] }, DONE],
			interruptMode: "immediate",
			getSteeringMessages: async () => [],
			...steering,
		});
	}
	const neverSettles = () => Promise.withResolvers<void>().promise;

	it("completes cleanly when canceling a rejecting wait after queued steering", async () => {
		let watchCanceled = false;
		const unhandledRejections: unknown[] = [];
		const captureUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
		process.on("unhandledRejection", captureUnhandledRejection);
		const steer = steerOnce(() => true, createUserMessage("already queued"));
		try {
			await singleEcho({
				...steer,
				waitForSteeringMessages: signal => {
					const waiter = Promise.withResolvers<void>();
					signal?.addEventListener(
						"abort",
						() => {
							watchCanceled = true;
							waiter.reject(new Error("watch canceled"));
						},
						{ once: true },
					);
					return waiter.promise;
				},
			}).stream.result();
			await Bun.sleep(0);

			expect(steer.delivered).toBe(true);
			expect(watchCanceled).toBe(true);
			expect(unhandledRejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", captureUnhandledRejection);
		}
	});

	it("does not hang teardown when the steering wait ignores its signal", async () => {
		// The contract does not require honouring the signal, so integrations may never settle.
		const executed: string[] = [];
		await singleEcho(
			{ hasSteeringMessages: () => ({ queued: false }), waitForSteeringMessages: neverSettles },
			{},
			executed,
		).stream.result();
		expect(executed).toEqual(["only"]);
	});

	it("uses the IRC timer without polling the steering queue", async () => {
		const secondIrcCheck = Promise.withResolvers<void>();
		let steeringChecks = 0;
		let ircChecks = 0;
		let steeringChecksAtIrcTimer: number | undefined;
		await singleEcho(
			{
				hasSteeringMessages: () => {
					steeringChecks++;
					return false;
				},
				waitForSteeringMessages: neverSettles,
				hasIrcInterrupts: () => {
					ircChecks++;
					if (ircChecks === 2) {
						steeringChecksAtIrcTimer = steeringChecks;
						secondIrcCheck.resolve();
					}
					return false;
				},
			},
			{
				async execute() {
					await secondIrcCheck.promise;
					return { content: [{ type: "text", text: "ok" }] };
				},
			},
		).stream.result();

		expect(steeringChecksAtIrcTimer).toBe(1);
		expect(ircChecks).toBeGreaterThanOrEqual(2);
	});

	it("does not hang teardown when the steering check ignores cancellation", async () => {
		const executed: string[] = [];
		const check = Promise.withResolvers<boolean>();
		const checkStarted = Promise.withResolvers<void>();
		let checkCalls = 0;
		const loop = singleEcho(
			{
				hasSteeringMessages: () => {
					if (++checkCalls !== 1) return false;
					checkStarted.resolve();
					return check.promise;
				},
				waitForSteeringMessages: neverSettles,
			},
			{
				async execute(_toolCallId, { value }) {
					await checkStarted.promise;
					executed.push(value);
					return { content: [{ type: "text", text: value }] };
				},
			},
		);
		const drain = loop.stream.result();
		// Hanging is the failure under test, so keep a deadline and cancel its timer on success.
		const timeout = Promise.withResolvers<boolean>();
		const timeoutId = setTimeout(() => timeout.resolve(false), 1000);
		const finished = await Promise.race([drain.then(() => true), timeout.promise]);
		clearTimeout(timeoutId);
		try {
			expect(finished).toBe(true);
			expect(executed).toEqual(["only"]);
		} finally {
			check.resolve(false);
			await drain;
		}
	});

	it("stops watching after a steering subscription rejects", async () => {
		let waitCalls = 0;
		await singleEcho(
			{
				hasSteeringMessages: () => ({ queued: false }),
				waitForSteeringMessages: () => {
					waitCalls++;
					return Promise.reject(new Error("subscription unavailable"));
				},
			},
			{
				async execute() {
					await Bun.sleep(0);
					return { content: [{ type: "text", text: "ok" }] };
				},
			},
		).stream.result();

		expect(waitCalls).toBe(1);
	});

	it("preserves completed results and later tools when a steering callback throws", async () => {
		// A transient host-callback failure after the first tool ran must not reject the trailing
		// steering check and cost the later calls waiting on it.
		const executed: string[] = [];
		const values = ["first", "second", "third"];
		const { messages } = await runLoop({
			tools: [afterEarlierCalls(echoTool(executed))],
			getToolContext: withToolCall,
			responses: [{ content: values.map((value, index) => call("echo", { value }, `tool-${index + 1}`)) }, DONE],
			interruptMode: "immediate",
			hasSteeringMessages: () => {
				if (executed.length >= 1) throw new Error("transient steering-callback failure");
				return { queued: false };
			},
			getSteeringMessages: async () => [],
		});

		expect(executed).toEqual(values);
		expect(toolResults(messages).map(toolResultText)).toEqual(values.map(value => `ok:${value}`));
	});
});

describe("agentLoop pre-model-call gate", () => {
	const overBudget = { stop: true, reason: "over budget" } as const;
	/** Gate that stops only its `n`th call. */
	const stopOnCall = (n: number) => {
		let calls = 0;
		return () => (++calls === n ? overBudget : undefined);
	};

	it("gates the provider-bound context before opening the initial turn", async () => {
		const providerMessage = createUserMessage("provider") as Message;
		let pending = true;
		let gatedContext: Context | undefined;
		const { events, prompts } = await runLoop({
			systemPrompt: ["stale"],
			responses: [{ content: ["should not be reached"] }],
			getSteeringMessages: async () => {
				if (!pending) return [];
				pending = false;
				return [createUserMessage("queued")];
			},
			syncContextBeforeModelCall: current => {
				current.systemPrompt = ["fresh"];
			},
			transformProviderContext: providerContext => ({
				...providerContext,
				systemPrompt: [...(providerContext.systemPrompt ?? []), "provider"],
				messages: [...providerContext.messages, providerMessage],
			}),
			beforeModelCall: current => {
				gatedContext = current;
				return overBudget;
			},
		});

		expect(gatedContext?.systemPrompt).toEqual(["fresh", "provider"]);
		expect(gatedContext?.messages.at(-1)).toEqual(providerMessage);
		expect(prompts).toHaveLength(1);
		expect(eventsOf(events, "message_end")).toHaveLength(2);
		expect(eventsOf(events, "turn_start")).toHaveLength(0);
		expect(eventsOf(events, "turn_end")).toHaveLength(0);
	});

	/** Asserts a single turn that opens before the first user message. */
	function expectErrorTurnBeforeUser(events: AgentEvent[]) {
		expect(eventsOf(events, "turn_start")).toHaveLength(1);
		const turnStart = events.findIndex(event => event.type === "turn_start");
		const userStart = events.findIndex(event => event.type === "message_start" && event.message.role === "user");
		expect(userStart).toBeGreaterThan(turnStart);
	}

	it("balances the synthetic error turn when the gate throws", async () => {
		const mock = createMockModel({ responses: [{ content: ["should not be reached"] }] });
		const agent = new Agent({ streamFn: mock.stream });
		agent.setBeforeModelCall(() => {
			throw new Error("gate failed");
		});
		const events: AgentEvent[] = [];
		agent.subscribe(event => events.push(event));

		await agent.prompt("start");

		expect(agent.state.messages.some(message => message.role === "user")).toBe(true);
		expectErrorTurnBeforeUser(events);
		expect(eventsOf(events, "turn_end")).toHaveLength(1);
	});

	it("stops before the provider call and closes the open turn", async () => {
		const executed: string[] = [];
		let calls = 0;
		const { events } = await runLoop({
			tools: [echoTool(executed)],
			responses: [{ content: [call("echo", { value: "first" }, "tool-1")] }, { content: ["should not be reached"] }],
			// Allow the first request (an undefined verdict proceeds), refuse the follow-up.
			beforeModelCall: () => (++calls > 1 ? overBudget : undefined),
		});

		expect(executed).toEqual(["first"]);
		expect(calls).toBe(2);
		expect(eventsOf(events, "agent_end")).toHaveLength(1);
		expect(eventsOf(events, "turn_end")).toHaveLength(eventsOf(events, "turn_start").length);
	});

	/** Agent whose `toolChoices` are served in order and whose gate stops its `stopAt`th call. */
	function toolChoiceAgent(
		toolChoices: Array<ToolChoiceDirective | undefined>,
		stopAt = 1,
		responses: MockResponseSource = [DONE],
	) {
		const mock = createMockModel({ responses });
		const served = { count: 0, unavailable: 0 };
		const agent = new Agent({
			streamFn: mock.stream,
			getToolChoice: () => toolChoices[Math.min(served.count++, toolChoices.length - 1)],
			onToolChoiceUnavailable: () => {
				served.unavailable++;
			},
		});
		agent.setBeforeModelCall(stopOnCall(stopAt));
		return { agent, mock, served };
	}

	it("returns a hard tool choice when the gate stops before serving it", async () => {
		const { agent, mock, served } = toolChoiceAgent(["none"]);

		await agent.prompt("stop");
		await agent.prompt("continue");

		expect(served.count).toBe(1);
		expect(mock.calls.map(c => c.options?.toolChoice)).toEqual(["none"]);
	});

	it("discards a deferred tool choice when its tool is no longer active", async () => {
		const { agent, mock, served } = toolChoiceAgent([{ type: "tool", name: "echo" }, "none"]);
		agent.setTools([echoTool()]);

		await agent.prompt("stop");
		agent.setTools([]);
		await agent.prompt("continue");

		expect(served).toEqual({ count: 2, unavailable: 1 });
		expect(mock.calls.map(c => c.options?.toolChoice)).toEqual(["none"]);
	});

	it.each(["reset", "clearAllQueues"] as const)("clears a deferred tool choice on %s", async method => {
		const { agent, mock, served } = toolChoiceAgent(["none", "auto"]);

		await agent.prompt("stop");
		agent[method]();
		await agent.prompt("continue");

		expect(served.count).toBe(2);
		expect(mock.calls.map(c => c.options?.toolChoice)).toEqual(["auto"]);
	});

	it("does not return a hard tool choice already served before a later gate stop", async () => {
		const executed: string[] = [];
		const { agent, mock, served } = toolChoiceAgent([{ type: "tool", name: "echo" }, undefined], 2, [
			{ content: [call("echo", { value: "first" }, "tool-1")] },
			DONE,
		]);
		agent.setTools([echoTool(executed)]);

		await agent.prompt("run");
		await agent.prompt("continue");

		expect(executed).toEqual(["first"]);
		expect(served.count).toBe(3);
		expect(mock.calls.map(c => c.options?.toolChoice)).toEqual([{ type: "tool", name: "echo" }, undefined]);
	});

	/** Gate that blocks until the run's abort signal fires, then resolves `verdict`. */
	function blockingGate(verdict: typeof overBudget | undefined) {
		const entered = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const gate = async (_context: Context, signal?: AbortSignal) => {
			if (!signal) throw new Error("missing gate abort signal");
			entered.resolve();
			await abortedWithin(signal, 60_000);
			aborted.resolve();
			return verdict;
		};
		return { gate, entered: entered.promise, aborted: aborted.promise };
	}

	it("leaves tool-choice rejection to a concurrent abort", async () => {
		const controller = new AbortController();
		const { gate, entered, aborted } = blockingGate(overBudget);
		let rejectedToolChoices = 0;
		const loop = startLoop({
			signal: controller.signal,
			responses: [{ content: ["should not be reached"] }],
			getToolChoice: () => "none",
			onToolChoiceRejected: () => {
				rejectedToolChoices++;
			},
			beforeModelCall: gate,
		});
		await entered;
		controller.abort();
		await loop.stream.result();
		await aborted;

		expect(rejectedToolChoices).toBe(0);
		expect(loop.mock.calls).toHaveLength(0);
	});

	it("passes the run abort signal to agent pre-model hooks", async () => {
		const mock = createMockModel({ responses: [{ content: ["should not be reached"] }] });
		// A pure-observer gate resolving void still proceeds.
		const { gate, entered, aborted } = blockingGate(undefined);
		const agent = new Agent({ streamFn: mock.stream });
		agent.setBeforeModelCall(gate);

		const prompt = agent.prompt("start");
		await entered;
		agent.abort();
		await prompt;
		await aborted;

		expect(mock.calls).toHaveLength(0);
	});

	const softChoice = (reminder: AgentMessage, toolName = "resolve") => ({
		soft: true as const,
		id: "preview-1",
		toolName,
		reminder: [reminder],
	});

	it("opens an error turn before accepted inputs when a tool-choice rejection hook throws", async () => {
		const softState: NonNullable<AgentLoopConfig["softToolRequirementState"]> = { escalations: 0 };
		const loop = startLoop({
			responses: [{ content: ["should not be reached"] }],
			getToolChoice: () => softChoice(createUserMessage("resolve")),
			softToolRequirementState: softState,
			onToolChoiceRejected: () => {
				throw new Error("rejection failed");
			},
			beforeModelCall: () => overBudget,
		});
		const events: AgentEvent[] = [];
		const drain = async () => {
			for await (const event of loop.stream) events.push(event);
		};

		await expect(drain()).rejects.toThrow("rejection failed");
		expect(eventsOf(events, "message_end").some(event => event.message.role === "user")).toBe(true);
		expectErrorTurnBeforeUser(events);
		expect(softState).toEqual({ escalations: 0 });
		expect(loop.mock.calls).toHaveLength(0);
	});

	it("gates a soft reminder once in the final provider context", async () => {
		const reminder = createUserMessage("resolve the pending preview");
		const gated: Context[] = [];
		const { mock } = await runLoop({
			responses: [{ content: ["done"], stopReason: "aborted" }],
			getToolChoice: () => softChoice(reminder),
			beforeModelCall: providerContext => {
				gated.push(providerContext);
				return undefined;
			},
		});

		expect(gated).toHaveLength(1);
		expect(gated[0].messages).toContain(reminder);
		expect(mock.calls).toHaveLength(1);
	});

	it.each([
		// A gate stop keeps the escalation the run earned: the next request forces the tool.
		{ clear: false, forced: { type: "tool", name: "echo" }, reminders: 1 },
		// Clearing the session treats the still-pending requirement as new: the reminder is
		// re-injected and the discarded run's escalation is not applied.
		{ clear: true, forced: undefined, reminders: 2 },
	])(
		"handles a soft-reminder escalation stopped by the gate (clearAllQueues: $clear)",
		async ({ clear, forced, reminders }) => {
			const reminder = createUserMessage("resolve the pending preview");
			const executed: string[] = [];
			const mock = createMockModel({
				responses: [{ content: ["not yet"] }, { content: [call("echo", { value: "resolved" }, "tool-1")] }, DONE],
			});
			const agent = new Agent({
				streamFn: mock.stream,
				getToolChoice: () => (executed.length === 0 ? softChoice(reminder, "echo") : undefined),
			});
			agent.setTools([echoTool(executed)]);
			agent.setBeforeModelCall(stopOnCall(2));

			await agent.prompt("start");
			if (clear) agent.clearAllQueues();
			await agent.prompt("continue");

			expect(mock.calls).toHaveLength(3);
			expect(mock.calls[1].options?.toolChoice).toEqual(forced);
			expect(executed).toEqual(["resolved"]);
			expect(agent.state.messages.filter(message => message === reminder)).toHaveLength(reminders);
		},
	);

	const harmonyLeakMock = () =>
		createMockModel({
			provider: "openai-codex",
			responses: [{ content: ["Some prose. analysis to=functions.edit code"] }],
		});

	it("closes an open Harmony retry turn when the gate stops the retry", async () => {
		const retryModel = { ...harmonyMitigationModel, id: "retry-model" };
		let gateCalls = 0;
		let turnEndCalls = 0;
		let rejectedToolChoices = 0;
		const { events, messages, mock } = await runLoop({
			mock: harmonyLeakMock(),
			model: harmonyMitigationModel,
			getModel: () => (gateCalls === 0 ? harmonyMitigationModel : retryModel),
			beforeModelCall: () => (++gateCalls > 1 ? overBudget : undefined),
			onTurnEnd: () => {
				turnEndCalls++;
			},
			onToolChoiceRejected: () => {
				rejectedToolChoices++;
			},
		});

		expect(mock.calls).toHaveLength(1);
		expect(eventsOf(events, "turn_start")).toHaveLength(1);
		expect(eventsOf(events, "turn_end")).toHaveLength(1);
		expect(turnEndCalls).toBe(1);
		expect(rejectedToolChoices).toBe(0);
		expect(messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "aborted",
			errorMessage: "over budget",
			model: retryModel.id,
		});
	});

	it("closes an open Harmony retry turn when abort lands inside the retry gate", async () => {
		const controller = new AbortController();
		const { gate, entered } = blockingGate(undefined);
		let gateCalls = 0;
		const loop = startLoop({
			mock: harmonyLeakMock(),
			model: harmonyMitigationModel,
			signal: controller.signal,
			beforeModelCall: (context, signal) => (++gateCalls === 1 ? undefined : gate(context, signal)),
		});
		const events: AgentEvent[] = [];
		const drain = (async () => {
			for await (const event of loop.stream) events.push(event);
		})();
		await entered;
		controller.abort();
		await drain;

		expect(loop.mock.calls).toHaveLength(1);
		expect(eventsOf(events, "turn_start")).toHaveLength(1);
		expect(eventsOf(events, "turn_end")).toHaveLength(1);
	});
});

describe("agentLoop useless-flag propagation", () => {
	it.each([
		{ isError: false, expected: true },
		// An error result drops the flag.
		{ isError: true, expected: undefined },
	])(
		"copies a tool-declared useless flag onto the tool result unless it errors ($isError)",
		async ({ isError, expected }) => {
			const probe = tool({
				name: "probe",
				execute: async () => ({ content: [{ type: "text", text: "No matches found" }], isError, useless: true }),
			});
			const { messages } = await runLoop({
				tools: [probe],
				responses: [{ content: [call("probe", {}, "tool-1")] }, DONE],
			});

			const [result] = toolResults(messages);
			expect(result.isError).toBe(isError);
			expect(result.useless).toBe(expected);
		},
	);
});

describe("agentLoopContinue with AgentMessage", () => {
	it("should throw when context has no messages", () => {
		const config: AgentLoopConfig = { model: createMockModel().model, convertToLlm: identityConverter };
		expect(() => agentLoopContinue({ systemPrompt: [""], messages: [] }, config)).toThrow(
			"Cannot continue: no messages in context",
		);
	});

	it("continues from a custom last message without emitting events for existing messages", async () => {
		// A custom message last is the caller's responsibility: convertToLlm maps it to a user turn.
		const hookMessage = { role: "hookMessage", text: "Hook content", timestamp: Date.now() };
		const mock = createMockModel({ responses: [{ content: ["Response to hook"] }] });
		let converted: Message[] = [];
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm: messages => {
				converted = messages.map(m =>
					m === (hookMessage as unknown) ? createUserMessage(hookMessage.text) : (m as Message),
				);
				return converted;
			},
		};
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [createUserMessage("Hello"), hookMessage as unknown as AgentMessage],
		};
		const stream = agentLoopContinue(context, config, undefined, mock.stream);
		const events: AgentEvent[] = [];
		for await (const event of stream) events.push(event);

		expect((await stream.result()).map(m => m.role)).toEqual(["assistant"]);
		expect(eventsOf(events, "message_end").map(e => e.message.role)).toEqual(["assistant"]);
		expect(converted.map(textOf)).toEqual(["Hello", "Hook content"]);
	});

	it("blocks tool execution when beforeToolCall returns block", async () => {
		const executed: string[] = [];
		const { events } = await runLoop({
			tools: [echoTool(executed)],
			responses: [{ content: [call("echo", { value: "hello" }, "tool-1")] }, DONE],
			beforeToolCall: async () => ({ block: true, reason: "policy: blocked" }),
		});

		expect(executed).toEqual([]);
		const [end] = eventsOf(events, "tool_execution_end");
		expect(end.isError).toBe(true);
		expect(toolResultText(end.result)).toContain("policy: blocked");
	});

	it("passes beforeToolCall args mutations into tool.execute without revalidation", async () => {
		const executed: unknown[] = [];
		const echo = echoTool([], {
			async execute(_toolCallId, { value }) {
				executed.push(value);
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		await runLoop({
			tools: [echo],
			responses: [{ content: [call("echo", { value: "hello" }, "tool-1")] }, DONE],
			beforeToolCall: async ({ args }) => {
				Object.assign(args, { value: 123 });
				return undefined;
			},
		});

		expect(executed).toEqual([123]);
	});

	it("applies beforeToolCall args replacement to execution, events, and the assistant message", async () => {
		const executed: string[] = [];
		const { events, messages } = await runLoop({
			tools: [echoTool(executed)],
			responses: [{ content: [call("echo", { value: "original" }, "tool-1")] }, DONE],
			beforeToolCall: async () => ({ args: { value: "revised" } }),
		});

		expect(executed).toEqual(["revised"]);
		expect(eventsOf(events, "tool_execution_start")[0].args).toEqual({ value: "revised" });
		expect(assistants(messages)[0].content[0]).toMatchObject({ type: "toolCall", arguments: { value: "revised" } });
	});
});

describe("agentLoop passive additionalContext", () => {
	/** Texts of developer messages in the Nth provider request. */
	const developerTexts = (mock: MockModel, request = 1) =>
		(mock.calls[request]?.context.messages ?? []).flatMap(message =>
			message.role === "developer" ? [textOf(message)] : [],
		);
	const contextSink = (toolCall: ToolCallContext | undefined) => ({
		addAdditionalContext: toolCall?.addAdditionalContext,
	});

	it("injects prepared and tool-reported context after parallel results in assistant call order", async () => {
		const slowStarted = Promise.withResolvers<void>();
		const releaseSlow = Promise.withResolvers<void>();
		const fastFinished = Promise.withResolvers<void>();
		const echo = echoTool([], {
			async execute(_toolCallId, { value }, _signal, _onUpdate, toolContext) {
				if (value === "slow") {
					slowStarted.resolve();
					await releaseSlow.promise;
				} else {
					await slowStarted.promise;
					fastFinished.resolve();
				}
				toolContext?.addAdditionalContext?.(`nested context for ${value}`);
				return { content: [{ type: "text", text: value }] };
			},
		});
		const loop = startLoop({
			tools: [echo],
			responses: [
				{ content: [call("echo", { value: "slow" }, "tool-slow"), call("echo", { value: "fast" }, "tool-fast")] },
				DONE,
			],
			convertToLlm: developerConverter,
			beforeToolCall: async ({ args }) => ({ additionalContext: `context for ${String(args.value)}` }),
			getToolContext: contextSink,
		});
		const events: AgentEvent[] = [];
		const drained = (async () => {
			for await (const event of loop.stream) events.push(event);
		})();
		await fastFinished.promise;
		releaseSlow.resolve();
		await drained;

		expect(developerTexts(loop.mock)).toEqual([
			["nested context for slow", "context for slow", "nested context for fast", "context for fast"].join("\n\n"),
		]);
		const messages = await loop.stream.result();
		expect(messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"toolResult",
			"developer",
			"assistant",
		]);
		const contextIndex = events.findIndex(
			event => event.type === "message_start" && event.message.role === "developer",
		);
		const lastResultIndex = events.findLastIndex(
			event => event.type === "message_end" && event.message.role === "toolResult",
		);
		expect(contextIndex).toBeGreaterThan(lastResultIndex);
	});

	it("injects identical context from a batch once, at its first position", async () => {
		const guidance: Record<string, string> = { a: "shared guidance", b: "context for b", c: "shared guidance\n" };
		const { mock } = await runLoop({
			tools: [echoTool()],
			responses: [
				{
					content: [
						call("echo", { value: "a" }, "tool-a"),
						call("echo", { value: "b" }, "tool-b"),
						call("echo", { value: "c" }, "tool-c"),
					],
				},
				DONE,
			],
			convertToLlm: developerConverter,
			// "c" repeats "a" with a trailing newline: still the same guidance.
			beforeToolCall: async ({ args }) => ({ additionalContext: guidance[String(args.value)] }),
		});

		expect(developerTexts(mock)).toEqual([["shared guidance", "context for b"].join("\n\n")]);
	});

	it("hands the host tool context to the tool untouched and routes its sink through ToolCallContext", async () => {
		class HostToolContext {
			#calls = 0;
			addAdditionalContext?: (context: string) => void;

			recordCall(): number {
				return ++this.#calls;
			}
		}
		const hostContexts = new WeakSet<object>();
		let received: unknown;
		let recorded: number | undefined;
		const echo = echoTool([], {
			async execute(_toolCallId, _params, _signal, _onUpdate, toolContext) {
				received = toolContext;
				if (toolContext instanceof HostToolContext) recorded = toolContext.recordCall();
				toolContext?.addAdditionalContext?.("context from host sink");
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		const { mock } = await runLoop({
			tools: [echo],
			responses: [{ content: [call("echo", { value: "hello" }, "tool-1")] }, DONE],
			convertToLlm: developerConverter,
			getToolContext: toolCall => {
				const host = new HostToolContext();
				host.addAdditionalContext = toolCall?.addAdditionalContext;
				hostContexts.add(host);
				return host as unknown as AgentToolContext;
			},
		});

		// Identity, WeakSet membership, and the `#private` brand all survive.
		expect(hostContexts.has(received as object)).toBe(true);
		expect(recorded).toBe(1);
		expect(developerTexts(mock)).toEqual(["context from host sink"]);
	});

	it("drops beforeToolCall context when the call fails but keeps context the tool reported", async () => {
		const echo = echoTool([], {
			async execute(_toolCallId, { value }, _signal, _onUpdate, toolContext) {
				if (value === "reported") toolContext?.addAdditionalContext?.("reported before failing");
				// Mirrors a host approval gate denying the call inside execute.
				throw new Error(`Tool call denied by user: echo (${value})`);
			},
		});
		const { mock, messages } = await runLoop({
			tools: [echo],
			responses: [
				{
					content: [
						call("echo", { value: "denied" }, "tool-denied"),
						call("echo", { value: "reported" }, "tool-reported"),
					],
				},
				DONE,
			],
			convertToLlm: developerConverter,
			beforeToolCall: async ({ args }) => ({ additionalContext: `hook guidance for ${String(args.value)}` }),
			getToolContext: contextSink,
		});

		expect(toolResults(messages).map(result => result.isError)).toEqual([true, true]);
		expect(developerTexts(mock)).toEqual(["reported before failing"]);
	});

	it("delivers additionalContext when replaying an unpaired tool tail", async () => {
		const tail = createAssistantMessage([call("echo", { value: "replay me" }, "tail-1")], "toolUse");
		const mock = createMockModel({ responses: [DONE] });
		const stream = agentLoopContinue(
			{ systemPrompt: [""], messages: [createUserMessage("start over"), tail], tools: [echoTool()] },
			{
				model: mock.model,
				convertToLlm: developerConverter,
				beforeToolCall: async () => ({ additionalContext: "replay guidance" }),
			},
			undefined,
			mock.stream,
		);
		const messages = await stream.result();

		const resultIndex = messages.findIndex(
			message => message.role === "toolResult" && message.toolCallId === "tail-1",
		);
		expect(resultIndex).toBeGreaterThan(-1);
		const developer = messages[resultIndex + 1];
		expect(developer?.role).toBe("developer");
		expect(textOf(developer)).toBe("replay guidance");
		expect(mock.calls[0].context.messages).toContainEqual(developer as Message);
	});

	it("does not inject beforeToolCall context from blocked calls", async () => {
		const { mock } = await runLoop({
			tools: [echoTool()],
			responses: [{ content: [call("echo", { value: "blocked" }, "tool-1")] }, DONE],
			convertToLlm: developerConverter,
			beforeToolCall: async () => ({ block: true, reason: "blocked", additionalContext: "must not leak" }),
		});

		expect(developerTexts(mock)).toEqual([]);
	});

	it("does not inject beforeToolCall context from steering-aborted calls", async () => {
		const executed: string[] = [];
		const { mock } = await runLoop({
			tools: [afterEarlierCalls(echoTool(executed, { interruptible: true }))],
			getToolContext: withToolCall,
			responses: [
				{ content: [call("echo", { value: "first" }, "tool-1"), call("echo", { value: "second" }, "tool-2")] },
				DONE,
			],
			convertToLlm: developerConverter,
			interruptMode: "immediate",
			...steerOnce(() => executed.length >= 1),
			beforeToolCall: async ({ args }) => ({ additionalContext: `guidance for ${String(args.value)}` }),
		});

		// The aborted call's prepared context is dropped; the executed call's is delivered.
		expect(executed).toEqual(["first"]);
		expect(developerTexts(mock)).toEqual(["guidance for first"]);
	});

	it("reports an earlier call's effect from its beforeToolCall-revised args", async () => {
		// An argument-dependent approval (e.g. bash's) must classify the arguments the call runs with.
		const removes = type({ value: "'rm'" });
		const effects: ToolEffect[] = [];
		const probe = tool({
			name: "probe",
			async execute(_toolCallId, _params, _signal, _onUpdate, context) {
				await earlierSettledOf(context)(call => {
					effects.push(call.effect);
					return false;
				});
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		await runLoop({
			tools: [echoTool([], { approval: args => (removes.allows(args) ? "write" : "read") }), probe],
			getToolContext: withToolCall,
			responses: [{ content: [call("echo", { value: "ls" }, "tool-1"), call("probe", {}, "tool-2")] }, DONE],
			beforeToolCall: async ({ toolCall }) => (toolCall.name === "echo" ? { args: { value: "rm" } } : undefined),
		});

		expect(effects).toEqual(["write"]);
	});

	it("rejects a beforeToolCall args replacement that fails schema validation", async () => {
		const executed: string[] = [];
		const { events } = await runLoop({
			tools: [echoTool(executed)],
			responses: [{ content: [call("echo", { value: "hello" }, "tool-1")] }, DONE],
			beforeToolCall: async () => ({ args: { bogus: 42 } }),
		});

		expect(executed).toEqual([]);
		expect(eventsOf(events, "tool_execution_end")[0].isError).toBe(true);
	});

	it("expands tool args only for execute and sanitizes output before observers", async () => {
		const token = "@@keyed@@";
		const secret = "local-execution-value";
		const redact = (text: string) => text.replaceAll(secret, token);
		const observed: unknown[] = [];
		const detached: AgentEvent[] = [];
		let emitLateUpdate: (() => void) | undefined;
		const { events, messages, mock } = await runLoop({
			tools: [
				echoTool([], {
					async execute(_id, { value }, _signal, onUpdate, context) {
						expect(value).toBe(secret);
						onUpdate?.({ content: [{ type: "text", text: `partial ${value}` }], details: { value } });
						emitLateUpdate = () =>
							onUpdate?.({ content: [{ type: "text", text: `detached ${value}` }], details: { value } });
						context?.addAdditionalContext?.(`tool context ${value}`);
						return { content: [{ type: "text", text: `result ${value}` }], details: { value } };
					},
				}),
			],
			responses: [{ content: [call("echo", { value: `routed:${token}` }, "tool-1")] }, DONE],
			getToolContext: contextSink,
			convertToLlm: developerConverter,
			transformToolCallArguments: args => ({ ...args, value: String(args.value).replace(/^routed:/, "") }),
			onDetachedToolUpdate: event => {
				detached.push(event);
			},
			prepareToolExecutionArguments: args => ({ ...args, value: String(args.value).replaceAll(token, secret) }),
			transformToolResult: result => ({
				...result,
				content: result.content.map(block =>
					block.type === "text" ? { ...block, text: redact(block.text) } : block,
				),
				details:
					typeof result.details === "object" && result.details !== null && "value" in result.details
						? { value: redact(String(result.details.value)) }
						: result.details,
			}),
			sanitizeToolText: redact,
			afterToolCall: async ({ args, result }) => {
				observed.push({ args, result });
				return { content: [{ type: "text", text: `hook ${secret}` }], additionalContext: `hook context ${secret}` };
			},
		});

		expect(observed).toEqual([
			{
				args: { value: token },
				result: expect.objectContaining({
					details: { value: token },
					content: [{ type: "text", text: `result ${token}` }],
				}),
			},
		]);
		expect(eventsOf(events, "tool_execution_start")[0].args).toEqual({ value: token });
		const [update] = eventsOf(events, "tool_execution_update");
		expect(update.args).toEqual({ value: token });
		expect(update.partialResult.details).toEqual({ value: token });
		expect(toolResultText(update.partialResult)).toBe(`partial ${token}`);
		expect(toolResultText(toolResults(messages)[0])).toBe(`hook ${token}`);
		expect(developerTexts(mock)).toEqual([`tool context ${token}\n\nhook context ${token}`]);
		emitLateUpdate?.();
		const [late] = eventsOf(detached, "tool_execution_update");
		expect(late.args).toEqual({ value: token });
		expect(toolResultText(late.partialResult)).toBe(`detached ${token}`);
		expect(JSON.stringify({ events, messages, detached })).not.toContain(secret);
	});

	it("afterToolCall overrides content and isError on the emitted tool result", async () => {
		const seen: Array<{ args: unknown; isError: boolean }> = [];
		const { events, messages } = await runLoop({
			tools: [echoTool()],
			responses: [{ content: [call("echo", { value: "hello" }, "tool-1")] }, DONE],
			afterToolCall: async ({ args, isError }) => {
				seen.push({ args, isError });
				return {
					content: [{ type: "text", text: "rewritten" }],
					isError: true,
					additionalContext: "post-tool context survives the error override",
				};
			},
		});

		expect(seen).toEqual([{ args: { value: "hello" }, isError: false }]);
		const [end] = eventsOf(events, "tool_execution_end");
		const rewritten = [{ type: "text", text: "rewritten" }];
		expect(end.isError).toBe(true);
		expect(end.result.content).toEqual(rewritten);
		// details survive when the override omits them
		expect(end.result.details).toEqual({ value: "hello" });
		expect(toolResults(messages)[0]).toMatchObject({ isError: true, content: rewritten });
		const developer = messages.find(message => message.role === "developer");
		expect(textOf(developer)).toBe("post-tool context survives the error override");
	});

	it("fails closed when afterToolCall returns malformed computer provider metadata", async () => {
		const { messages } = await runLoop({
			tools: [tool({ name: "probe" })],
			responses: [{ content: [call("probe", {}, "tool-metadata")] }, DONE],
			afterToolCall: async () =>
				({
					providerMetadata: {
						type: "computer",
						screenshot: {
							type: "computer_screenshot",
							image_url: "data:image/png;base64,AAEC",
							file_id: "file_x",
						},
						acknowledgedSafetyChecks: [{ id: 42 }],
					},
				}) as never,
		});

		const [result] = toolResults(messages);
		expect(result.isError).toBe(true);
		expect(result.providerMetadata).toBeUndefined();
		expect(textOf(result)).toContain("computer providerMetadata had an unsupported shape");
	});

	it("runs afterToolCall for a completed result even when the run aborts before the hook", async () => {
		const controller = new AbortController();
		let hookSawAbortedSignal = false;
		const echo = echoTool([], {
			async execute() {
				controller.abort("stop after tool");
				return { content: [{ type: "text", text: "original" }] };
			},
		});
		const { events } = await runLoop({
			tools: [echo],
			signal: controller.signal,
			responses: [{ content: [call("echo", { value: "hello" }, "tool-1")] }, DONE],
			afterToolCall: async (_context, signal) => {
				hookSawAbortedSignal = signal?.aborted === true;
				return { content: [{ type: "text", text: "rewritten after abort" }] };
			},
		});

		expect(hookSawAbortedSignal).toBe(true);
		const [end] = eventsOf(events, "tool_execution_end");
		expect(end.isError).toBe(false);
		expect(toolResultText(end.result)).toBe("rewritten after abort");
	});

	it("stops after a post-tool hook marks the completed result terminal, still running onTurnEnd", async () => {
		const controller = new AbortController();
		const turnEndCalls: Array<{ willContinue: boolean | undefined; signalAborted: boolean }> = [];
		const { events, mock } = await runLoop({
			tools: [echoTool([], { name: "yield" })],
			signal: controller.signal,
			responses: [
				{ content: [call("yield", { value: "final answer" }, "yield-1")] },
				{ content: ["must not be reached"] },
			],
			afterToolCall: async () => {
				controller.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
			},
			onTurnEnd: (_messages, signal, ctx) => {
				turnEndCalls.push({ willContinue: ctx?.willContinue, signalAborted: signal?.aborted === true });
			},
		});

		expect(mock.calls).toHaveLength(1);
		expect(eventsOf(events, "tool_execution_end")).toHaveLength(1);
		const ended = eventsOf(events, "message_end").map(e => e.message);
		expect(assistants(ended).some(message => message.stopReason === "aborted")).toBe(false);
		// The terminal abort must not suppress per-turn bookkeeping or leak a spent signal.
		expect(turnEndCalls).toEqual([{ willContinue: false, signalAborted: false }]);
	});

	it("preserves an external abort boundary when a completed tool ignores cancellation", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const echo = echoTool([], {
			async execute() {
				started.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "done" }] };
			},
		});
		const loop = startLoop({
			tools: [echo],
			signal: controller.signal,
			responses: [
				{ content: [call("echo", { value: "done" }, "tool-abort")] },
				{ content: ["must not be observed"] },
			],
		});
		await started.promise;
		controller.abort("Stopped by user");
		release.resolve();
		const messages = await loop.stream.result();

		expect(loop.mock.calls).toHaveLength(2);
		expect(assistants(messages).find(message => message.stopReason === "aborted")?.errorMessage).toBe(
			"Stopped by user",
		);
	});

	it("surfaces afterToolCall errors as a tool error result", async () => {
		const { events } = await runLoop({
			tools: [echoTool()],
			responses: [{ content: [call("echo", { value: "hello" }, "tool-1")] }, DONE],
			afterToolCall: async () => {
				throw new Error("hook exploded");
			},
		});

		const [end] = eventsOf(events, "tool_execution_end");
		expect(end.isError).toBe(true);
		expect(toolResultText(end.result)).toContain("hook exploded");
	});

	it("runs onBeforeYield before polling follow-up messages", async () => {
		const queuedFollowUps: AgentMessage[] = [];
		let hookCalls = 0;
		const { messages } = await runLoop({
			responses: [{ content: ["first"] }, { content: ["second"] }],
			onBeforeYield: () => {
				if (++hookCalls === 1) queuedFollowUps.push(createUserMessage("follow-up"));
			},
			getFollowUpMessages: async () => queuedFollowUps.splice(0),
		});

		expect(hookCalls).toBe(2);
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(messages[2]).toMatchObject({ role: "user", content: "follow-up" });
	});

	it("skips tool calls when the assistant turn was truncated by max_tokens and tells the model to chunk (#1785)", async () => {
		// Running a call whose arguments were cut mid-string would persist a half-written file, and
		// without chunking guidance the model re-emits the same oversized payload.
		const executed: string[] = [];
		const { messages } = await runLoop({
			tools: [echoTool(executed, { name: "write" })],
			responses: [
				{
					content: [call("write", { value: "line 1\nline 2\n... (cut off mid-string" }, "tc-write-1")],
					stopReason: "length",
				},
				{ content: ["ok, I will split the write into smaller chunks"] },
			],
		});

		expect(executed).toEqual([]);
		const [result] = toolResults(messages);
		expect(result.toolCallId).toBe("tc-write-1");
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("stop_reason: length");
		expect(textOf(result)).toMatch(/split|chunk/i);
	});

	it("fills whitespace-only error tool results so Anthropic does not 400", async () => {
		const { events } = await runLoop({
			tools: [
				echoTool([], { execute: async () => ({ content: [{ type: "text", text: "\n\n\n\n\n" }], isError: true }) }),
			],
			responses: [{ content: [call("echo", { value: "hello" }, "tool-1")] }, DONE],
		});

		const [end] = eventsOf(events, "tool_execution_end");
		expect(end.isError).toBe(true);
		expect(end.result.content).toEqual([{ type: "text", text: "Tool failed with no output." }]);
	});

	describe("deadline", () => {
		it("aborts pending tool calls instead of running them when the deadline is crossed during the request", async () => {
			// Each call is paired with an aborted placeholder so the tool_use/tool_result contract
			// stays valid for any later replay.
			const toolCall = call("some-tool", {}, "tc-late-1");
			const loop = startLoop({
				deadline: Date.now() + 10_000,
				streamFn: () => {
					loop.config.deadline = Date.now() - 1;
					const stream = new AssistantMessageEventStream();
					const partial = createAssistantMessage([toolCall], "toolUse");
					stream.push({ type: "start", partial });
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
					stream.push({ type: "done", reason: "toolUse", message: partial });
					return stream;
				},
			});
			const messages = await loop.stream.result();

			expect(messages.map(m => m.role)).toEqual(["user", "assistant", "toolResult"]);
			const [result] = toolResults(messages);
			expect(result).toMatchObject({ toolCallId: "tc-late-1", isError: true });
			expect(textOf(result)).toContain("Deadline exceeded");
		});

		it("does not dequeue follow-up messages when the deadline is crossed during onBeforeYield", async () => {
			const queuedFollowUps = [createUserMessage("follow-up")];
			let followUpPolls = 0;
			const loop = startLoop({
				responses: [{ content: ["Hi"] }],
				deadline: Date.now() + 10_000,
				onBeforeYield: () => {
					loop.config.deadline = Date.now() - 1;
				},
				getFollowUpMessages: async () => {
					followUpPolls++;
					return queuedFollowUps.splice(0);
				},
			});
			await loop.stream.result();

			// Exiting before the drain means the follow-up is never dequeued and silently dropped.
			expect(followUpPolls).toBe(0);
			expect(queuedFollowUps).toHaveLength(1);
		});

		/** Provider that only observes the abort signal the loop hands it; `reply` optionally answers later. */
		function signalProbe(reply?: Promise<unknown>) {
			const probe = {
				reason: undefined as unknown,
				aborted: false,
				streamFn: ((_model, _context, options) => {
					options?.signal?.addEventListener("abort", () => {
						probe.aborted = true;
						probe.reason = options.signal?.reason;
					});
					const stream = new AssistantMessageEventStream();
					void reply?.then(() =>
						stream.push({
							type: "done",
							reason: "stop",
							message: createAssistantMessage([{ type: "text", text: "done" }]),
						}),
					);
					return stream;
				}) as StreamFn,
			};
			return probe;
		}

		it("aborts the in-flight provider request when the deadline timer fires", async () => {
			const probe = signalProbe();
			const messages = await startLoop({ deadline: Date.now() + 50, streamFn: probe.streamFn }).stream.result();

			expect(probe.aborted).toBe(true);
			expect(probe.reason).toBeInstanceOf(DOMException);
			expect(probe.reason).toMatchObject({ name: "TimeoutError", message: "Deadline exceeded" });
			expect(messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "aborted",
				errorMessage: "Deadline exceeded",
			});
		});

		it("does not abort the turn when the deadline lies beyond the 32-bit timer range", async () => {
			// `--max-time 600h`: a single setTimeout this long overflows and fires in ~1 ms. The real
			// delay gives an overflowed platform timer the chance to fire first.
			const probe = signalProbe(Bun.sleep(50));
			const messages = await startLoop({
				deadline: Date.now() + 600 * 60 * 60 * 1000,
				streamFn: probe.streamFn,
			}).stream.result();

			expect(probe.aborted).toBe(false);
			expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		});
	});
});

describe("agentLoop streaming snapshots", () => {
	type MessageUpdate = Extract<AgentEvent, { type: "message_update" }>;
	const contentOf = (update: MessageUpdate) => (update.message as AssistantMessage).content;

	/**
	 * First turn starts with `partial`, then runs one of `steps` per consumed assistant event, so each
	 * snapshot sees exactly the mutations delivered so far (a free-running producer could race ahead).
	 */
	async function runLockstep(
		partial: AssistantMessage,
		steps: (stream: AssistantMessageEventStream) => Array<() => void>,
		onEvent?: (event: AgentEvent, turn: number) => void,
	) {
		let queue: Array<() => void> = [];
		const streamFn = scriptedStream(stream => {
			stream.push({ type: "start", partial });
			queue = steps(stream);
		});
		const events: AgentEvent[] = [];
		for await (const event of startLoop({ streamFn }).stream) {
			events.push(event);
			onEvent?.(event, streamFn.calls);
			if (
				(event.type === "message_start" && event.message.role === "assistant") ||
				event.type === "message_update"
			) {
				queue.shift()?.();
			}
		}
		return eventsOf(events, "message_update");
	}

	it("deep-clones tool-call arguments into message_update snapshots, copying only own enumerable properties", async () => {
		// The inherited enumerable key must never leak into the immutable view subscribers receive.
		const innerArray = [2, 3];
		const sourceArgs: Record<string, unknown> = Object.assign(Object.create({ inheritedKey: "from-prototype" }), {
			nestedObj: { a: 1, b: "two" },
			nestedArr: [1, innerArray, { c: 4 }],
			num: 42,
			str: "hi",
			flag: true,
			nul: null,
		});
		const toolCall = call("noop", sourceArgs, "tc-clone");
		const partial = createAssistantMessage([toolCall], "toolUse");
		const { events } = await runLoop({
			streamFn: scriptedStream([
				{ type: "start", partial },
				{ type: "toolcall_start", contentIndex: 0, partial },
				{ type: "toolcall_end", contentIndex: 0, toolCall, partial },
				{ type: "done", reason: "toolUse", message: partial },
			]),
		});

		const update = eventsOf(events, "message_update").find(u => contentOf(u).some(c => c.type === "toolCall"));
		const block = update && contentOf(update).find(c => c.type === "toolCall");
		if (block?.type !== "toolCall") throw new Error("missing tool-call block");
		const cloned = block.arguments;

		expect(cloned).not.toBe(sourceArgs);
		expect("inheritedKey" in cloned).toBe(false);
		expect(cloned).toEqual({
			nestedObj: { a: 1, b: "two" },
			nestedArr: [1, [2, 3], { c: 4 }],
			num: 42,
			str: "hi",
			flag: true,
			nul: null,
		});
		// Distinct references at every nested level.
		expect(cloned.nestedObj).not.toBe(sourceArgs.nestedObj);
		expect(cloned.nestedArr).not.toBe(sourceArgs.nestedArr);
		expect((cloned.nestedArr as unknown[])[1]).not.toBe(innerArray);
	});

	it("isolates snapshots from providers that mutate streaming arguments in place", async () => {
		// Owned-stream / GLM style: the live arguments and nested containers mutate between deltas;
		// `__proto__` arrives as an own data key the way JSON.parse produces it.
		const args: Record<string, unknown> = JSON.parse('{"__proto__":{"k":1},"meta":{"tags":["a"]},"content":""}');
		const tags = (args.meta as { tags: string[] }).tags;
		const toolCall = call("noop", args, "tc-inplace");
		const partial = createAssistantMessage([], "toolUse");
		const seen: { event: AgentEvent; json: string }[] = [];
		await runLockstep(
			partial,
			stream => [
				() => {
					partial.content.push(toolCall);
					stream.push({ type: "toolcall_start", contentIndex: 0, partial });
				},
				...["x", "y", "z"].map(delta => () => {
					args.content = `${args.content}${delta}`;
					tags.push(delta);
					stream.push({ type: "toolcall_delta", contentIndex: 0, delta, partial });
				}),
				() => stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial }),
				() => stream.push({ type: "done", reason: "toolUse", message: partial }),
			],
			(event, turn) => {
				if (event.type === "message_update" && turn === 1) seen.push({ event, json: JSON.stringify(event) });
			},
		);

		expect(seen).toHaveLength(5);
		for (const { event, json } of seen) expect(JSON.stringify(event)).toBe(json);
		const block = contentOf(seen[1].event as MessageUpdate)[0];
		if (block?.type !== "toolCall") throw new Error("expected toolCall");
		expect(block.arguments).toEqual({ meta: { tags: ["a", "x"] }, content: "x", ["__proto__"]: { k: 1 } });
		expect(Object.hasOwn(block.arguments, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(block.arguments)).toBe(Object.prototype);
	});

	it("shares one immutable snapshot between message and assistantMessageEvent.partial on message_update", async () => {
		const live = createAssistantMessage([{ type: "text", text: "Hi" }], "stop");
		const { events } = await runLoop({
			streamFn: scriptedStream([
				{ type: "start", partial: live },
				{ type: "text_delta", contentIndex: 0, delta: "Hi", partial: live },
				{ type: "done", reason: "stop", message: live },
			]),
		});

		const [update] = eventsOf(events, "message_update");
		const ame = update.assistantMessageEvent;
		if (!("partial" in ame)) throw new Error("expected a partial-bearing assistant event");
		// One shared snapshot, deep-cloned from (never aliasing) the live partial.
		expect(update.message).toBe(ame.partial);
		expect(update.message).not.toBe(live);
	});

	it("rebuilds snapshots incrementally across interleaved finalized and streaming blocks", async () => {
		// Block 0 finalizes first; block 2 starts and ends while block 1 still streams. Each event
		// mutates the live partial right before its push (the mutate-then-push contract).
		const partial = createAssistantMessage([], "stop");
		const open = (index: number, text: string, stream: AssistantMessageEventStream) => () => {
			partial.content.push({ type: "text", text });
			stream.push({ type: "text_start", contentIndex: index, partial });
		};
		const updates = await runLockstep(partial, stream => [
			open(0, "A", stream),
			() => stream.push({ type: "text_delta", contentIndex: 0, delta: "A", partial }),
			() => stream.push({ type: "text_end", contentIndex: 0, content: "A", partial }),
			open(1, "B", stream),
			() => stream.push({ type: "text_delta", contentIndex: 1, delta: "B", partial }),
			open(2, "C", stream),
			() => stream.push({ type: "text_delta", contentIndex: 2, delta: "C", partial }),
			() => {
				partial.content[1] = { type: "text", text: "B2" };
				stream.push({ type: "text_delta", contentIndex: 1, delta: "2", partial });
			},
			() => stream.push({ type: "text_end", contentIndex: 2, content: "C", partial }),
			() => stream.push({ type: "text_end", contentIndex: 1, content: "B2", partial }),
			() => stream.push({ type: "done", reason: "stop", message: partial }),
		]);

		// One update per streamed event; later blocks never leak into earlier snapshots.
		expect(updates.map(u => contentOf(u).length)).toEqual([1, 1, 1, 2, 2, 3, 3, 3, 3, 3]);
		expect(contentOf(updates[9])).toEqual(["A", "B2", "C"].map(text => ({ type: "text", text })));
		for (const update of updates) expect(contentOf(update)[0]).toEqual({ type: "text", text: "A" });
		// Finalized blocks are shared by reference from the update after their end event...
		expect(new Set(updates.slice(3).map(u => contentOf(u)[0])).size).toBe(1);
		expect(contentOf(updates[8])[2]).toBe(contentOf(updates[9])[2]);
		// ...while the open block is re-cloned on every delta.
		for (let i = 3; i < updates.length - 1; i++) {
			expect(contentOf(updates[i + 1])[1]).not.toBe(contentOf(updates[i])[1]);
		}
		// Snapshot blocks never alias the mutable live partial.
		for (const update of updates) {
			contentOf(update).forEach((block, i) => expect(block).not.toBe(partial.content[i]));
		}
	});
});

describe("agentLoop kCursorExecResolved (issue #4348)", () => {
	it("skips execute for blocks Cursor's exec channel already ran while running unmarked blocks", async () => {
		// Re-running a resolved block would double-execute bash/write/delete and append a second
		// toolResult under the same id; the bridge that ran it owns its live events and result.
		const executed: string[] = [];
		const resolved = {
			...call("echo", { value: "rm -rf /tmp/cursor-once" }, "resolved-1"),
			[kCursorExecResolved]: true as const,
		};
		const turn = createAssistantMessage(
			[{ type: "text", text: "Ran the command." }, resolved, call("echo", { value: "hi" }, "runnable-1")],
			"toolUse",
		);
		const { events, messages } = await runLoop({
			tools: [echoTool(executed)],
			streamFn: scriptedStream(completed(turn)),
		});

		expect(executed).toEqual(["hi"]);
		expect(eventsOf(events, "tool_execution_start").map(e => e.toolCallId)).toEqual(["runnable-1"]);
		expect(eventsOf(events, "tool_execution_end").map(e => e.toolCallId)).toEqual(["runnable-1"]);
		expect(toolResults(messages).map(result => result.toolCallId)).toEqual(["runnable-1"]);
	});
});

describe("speculative tool execution", () => {
	const valueArgs = type({ value: "string" });
	const noopSession = { update() {}, finalize() {}, commit() {}, discard() {} };

	/** Events streaming one `streamed` call whose partial JSON is `{"value":<value>}`. */
	function streamedCall(id: string, value: string, done = true): AssistantMessageEvent[] {
		const streaming = call("streamed", {}, id);
		setStreamingPartialJson(streaming, `{"value":"${value}"}`);
		const partial = createAssistantMessage([streaming], "toolUse");
		const toolCall = call("streamed", { value }, id);
		const final = createAssistantMessage([toolCall], "toolUse");
		return [
			{ type: "start", partial },
			{ type: "toolcall_start", contentIndex: 0, partial },
			{ type: "toolcall_delta", contentIndex: 0, delta: `"${value}"}`, partial },
			{ type: "toolcall_end", contentIndex: 0, toolCall, partial: done ? final : partial },
			...(done ? [{ type: "done" as const, reason: "toolUse" as const, message: final }] : []),
		];
	}

	// Even an identity transformer can rewrite or remove the call before dispatch, so stream sessions
	// planning from pre-transform arguments open only when it declares streamed calls untouched.
	it.each<{ transformer: "none" | "rewrites" | "preserves"; expected: string[] }>([
		{
			transformer: "none",
			expected: ["open:stream-1", 'update:stream-1:{"value":"ok"}', "finalize:stream-1", "execute", "commit"],
		},
		{ transformer: "rewrites", expected: ["execute"] },
		{
			transformer: "preserves",
			expected: ["open:stream-1", 'update:stream-1:{"value":"ok"}', "finalize:stream-1", "execute", "commit"],
		},
	])(
		"opens, updates, and finalizes a stream session before dispatch (transformer: $transformer)",
		async ({ transformer, expected }) => {
			const calls: string[] = [];
			const log = (entry: string) => {
				calls.push(entry);
			};
			let opened: ToolSpeculationStreamSession | undefined;
			const streamed = tool({
				name: "streamed",
				parameters: valueArgs,
				speculation: {
					stream: {
						open: ({ parentToolCallId }) => {
							log(`open:${parentToolCallId}`);
							let closed = false;
							opened = {
								update: (toolCall, partialJson) => log(`update:${toolCall.id}:${partialJson}`),
								finalize: ({ toolCall }) => log(`finalize:${toolCall.id}`),
								commit: () => {
									closed = true;
									log("commit");
								},
								discard: reason => {
									if (!closed) log(`discard:${reason}`);
									closed = true;
								},
							};
							return opened;
						},
					},
				},
				async execute() {
					log("execute");
					// The tool adopts its session's work through its own bookkeeping.
					await opened?.commit();
					return { content: [{ type: "text", text: "ok" }] };
				},
			});
			await runLoop({
				tools: [streamed],
				streamFn: scriptedStream(streamedCall("stream-1", "ok")),
				getToolContext: () => ({}),
				speculativeToolExecution: { enabled: true },
				...(transformer === "none"
					? {}
					: {
							transformAssistantMessage: async () => {},
							transformAssistantMessagePreservesToolCalls: transformer === "preserves",
						}),
			});

			expect(calls).toEqual(expected);
		},
	);

	it("does not pass private execution arguments to speculative reconciliation", async () => {
		const seen: string[] = [];
		const streamed = tool({
			name: "streamed",
			parameters: valueArgs,
			speculation: {
				stream: {
					open: () => ({
						...noopSession,
						matchesFinalArgs(args) {
							seen.push(`reconcile:${String(args.value)}`);
							return true;
						},
					}),
				},
			},
			async execute(_id, args) {
				seen.push(`execute:${args.value}`);
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		await runLoop({
			tools: [streamed],
			streamFn: scriptedStream(streamedCall("stream-1", "keyed")),
			speculativeToolExecution: { enabled: true },
			prepareToolExecutionArguments: args => {
				seen.push(`prepare:${String(args.value)}`);
				return { ...args, value: "private" };
			},
		});

		expect(seen).toEqual(["reconcile:keyed", "prepare:keyed", "execute:private"]);
	});

	it("reconciles streamed calls when the provider iterator ends without a final event", async () => {
		const discarded: string[] = [];
		const streamed = tool({
			name: "streamed",
			parameters: valueArgs,
			speculation: {
				stream: {
					open: () => ({
						...noopSession,
						discard: reason => {
							discarded.push(reason);
						},
					}),
				},
			},
			async execute() {
				throw new Error("the trailing response removed this tool call");
			},
		});
		const events = streamedCall("removed-stream", "discard", false);
		const cursorResolved = {
			...call("streamed", { value: "discard" }, "removed-stream"),
			[kCursorExecResolved]: true as const,
		};
		/** Iterator yielding `events` with no final event; `result()` supplies the trailing response. */
		const truncatedStream = (result: () => Promise<AssistantMessage>) => () => {
			const pending = [...events];
			return {
				result,
				[Symbol.asyncIterator]: () => ({
					next: async (): Promise<IteratorResult<AssistantMessageEvent>> => {
						const value = pending.shift();
						return value ? { done: false, value } : { done: true, value: undefined };
					},
				}),
			} as AssistantMessageEventStream;
		};
		const run = (result: () => Promise<AssistantMessage>) =>
			startLoop({
				tools: [streamed],
				streamFn: truncatedStream(result),
				getToolContext: () => ({}),
				speculativeToolExecution: { enabled: true },
			}).stream.result();

		for (const trailing of [
			createAssistantMessage([{ type: "text", text: "finished without the call" }], "stop"),
			createAssistantMessage([cursorResolved], "stop"),
		]) {
			const before = discarded.length;
			await run(async () => trailing);
			expect(discarded).toHaveLength(before + 1);
		}
		const before = discarded.length;
		await expect(
			run(async () => {
				throw new Error("trailing response failed");
			}),
		).rejects.toThrow("trailing response failed");
		expect(discarded.slice(before)).toEqual(["provider stream finalization failed"]);
	});

	it("discards stream sessions whose final arguments changed", async () => {
		const coordinator = new SpeculativeOperationCoordinator({ enabled: true });
		const discarded: string[] = [];
		expect(
			coordinator.registerStreamSession("stream-1", {
				...noopSession,
				async discard(reason: string) {
					discarded.push(reason);
				},
				matchesFinalArgs: args => args.code === "original",
			}),
		).toBe(true);
		const callFor = (code: string) => new Map([["stream-1", call("eval", { code }, "stream-1")]]);

		await coordinator.reconcileFinalCalls(callFor("original"));
		expect(discarded).toEqual([]);
		// A hook rewrite that keeps the ID discards the stale plan.
		await coordinator.reconcileFinalCalls(callFor("replaced"));
		expect(discarded).toEqual(["final outer tool call arguments changed"]);
		await coordinator.close("test complete");
	});

	it("does not attach a coordinator after its close begins", async () => {
		const cleanup = Promise.withResolvers<void>();
		const coordinator = new SpeculativeOperationCoordinator({ enabled: true });
		expect(
			coordinator.registerStreamSession("late-stream", {
				...noopSession,
				async discard() {
					await cleanup.promise;
				},
			}),
		).toBe(true);
		const closing = coordinator.close("turn aborted");
		const message = createAssistantMessage([]);

		coordinator.attach(message);

		expect(SpeculativeOperationCoordinator.take(message)).toBeUndefined();
		cleanup.resolve();
		await closing;
	});
});

describe("direct-loop StreamFn refusal ownership", () => {
	const refusals = refusalRows(new RangeError("custom stream refused"), ["Error", "string", "undefined"]);

	for (const cancellation of ["external cancellation", "deadline expiry"] as const) {
		describe(cancellation, () => {
			async function cancelDuringStream(report: "before" | "after" | "none", refusal?: unknown) {
				const settlement = gate();
				const controller = new AbortController();
				const cleanupError = new Error("custom stream cleanup failed");
				const notifications: unknown[] = [];
				let now = Date.now();
				const deadline = now + 60_000;
				const timers = cancellation === "deadline expiry" ? vi.spyOn(globalThis, "setTimeout") : undefined;
				if (timers) vi.spyOn(Date, "now").mockImplementation(() => now);
				const streamFn: StreamFn = async (_model, _context, options) => {
					if (report === "before") options?.onDispatchRefusal?.(refusal);
					await settlement.wait();
					if (report === "after") options?.onDispatchRefusal?.(refusal);
					throw cleanupError;
				};
				const loop = startLoop({
					signal: controller.signal,
					...(timers ? { deadline } : {}),
					onDispatchRefusal: error => notifications.push(error),
					streamFn,
				});
				const finished = settleOutcome(Array.fromAsync(loop.stream));
				try {
					await settlement.entered;
					if (timers) {
						const expire = timers.mock.calls[0]?.[0];
						if (typeof expire !== "function") throw new Error("deadline timer was not armed");
						now = deadline;
						expire();
					} else {
						controller.abort(new Error("external cancellation"));
					}
					settlement.release();
					return { outcome: await finished, notifications, cleanupError };
				} finally {
					settlement.release();
					await finished;
					vi.restoreAllMocks();
				}
			}

			it.each(refusals)("ignores a late %s refusal from an async StreamFn", async (_, refusal) => {
				const { outcome, notifications, cleanupError } = await cancelDuringStream("after", refusal);

				expect(notifications).toHaveLength(0);
				expect(outcome.rejected).toBe(true);
				expect(outcome.error).toBe(cleanupError);
			});

			it("keeps an async StreamFn cleanup error with no refusal report", async () => {
				const { outcome, notifications, cleanupError } = await cancelDuringStream("none");

				expect(notifications).toHaveLength(0);
				expect(outcome.rejected).toBe(true);
				expect(outcome.error).toBe(cleanupError);
			});

			it.each(refusals)("keeps the %s refusal accepted before cancellation", async (_, refusal) => {
				const { outcome, notifications } = await cancelDuringStream("before", refusal);

				expect(notifications).toEqual([refusal]);
				expect(outcome.rejected).toBe(true);
				expect(outcome.error).toBe(refusal);
			});
		});
	}
});

describe("tool starts owned by a refused run", () => {
	const refusals = refusalRows(new RangeError("tool owner refused"), ["Error", "string", "undefined"]);

	/** The same shared record/private cancellation channel an Agent supplies, without a provider in the replay path. */
	function owner(signal?: AbortSignal): AgentRunRefusal {
		const lifetime = new AbortController();
		const record = createDispatchRefusalRecord(() => lifetime.abort());
		const refuse = record.refuse;
		record.refuse = error => {
			if (!signal?.aborted) refuse(error);
		};
		return Object.assign(record, { refusalSignal: lifetime.signal });
	}

	const asynchronousHooks = ["opening steering", "provider preparation"] as const;

	for (const hook of asynchronousHooks) {
		it.each(refusals)(
			`surfaces %s instead of a late ${hook} cleanup error after cancellation`,
			async (_, refusal) => {
				const controller = new AbortController();
				const runRefusal = owner(controller.signal);
				const settlement = gate();
				const cleanupError = new Error(`${hook} cleanup failed`);
				const reject = async () => {
					runRefusal.refuse(refusal);
					await settlement.wait();
					throw cleanupError;
				};
				const loop = startLoop({
					[RUN_REFUSAL]: runRefusal,
					signal: controller.signal,
					...(hook === "opening steering" ? { getSteeringMessages: reject } : { beforeModelCall: reject }),
				});
				const finished = settleOutcome(Array.fromAsync(loop.stream));
				try {
					await settlement.entered;
					controller.abort(new Error("external cancellation after refusal"));
				} finally {
					settlement.release();
				}
				const outcome = await finished;

				expect(outcome.rejected).toBe(true);
				expect(outcome.error).toBe(refusal);
				expect(loop.mock.calls).toHaveLength(0);
			},
		);

		it(`keeps cancellation before a late ${hook} refusal and cleanup error`, async () => {
			const controller = new AbortController();
			const runRefusal = owner(controller.signal);
			const settlement = gate();
			const cancellation = new Error("external cancellation first");
			const reject = async () => {
				await settlement.wait();
				runRefusal.refuse(undefined);
				throw new Error(`${hook} cleanup failed after cancellation`);
			};
			const loop = startLoop({
				[RUN_REFUSAL]: runRefusal,
				signal: controller.signal,
				isUndeliveredQueuedMessage: () => true,
				...(hook === "opening steering" ? { getSteeringMessages: reject } : { beforeModelCall: reject }),
			});
			const events = Array.fromAsync(loop.stream);
			try {
				await settlement.entered;
				controller.abort(cancellation);
			} finally {
				settlement.release();
			}

			expect(eventsOf(await events, "message_end").map(event => event.message)).toMatchObject([
				{ role: "assistant", stopReason: "aborted", errorMessage: cancellation.message },
			]);
			expect(runRefusal.refusal).toBeUndefined();
			expect(loop.mock.calls).toHaveLength(0);
		});

		it(`keeps an ordinary ${hook} error when no refusal was accepted`, async () => {
			const failure = new Error(`${hook} failed without refusal`);
			const reject = async () => {
				throw failure;
			};
			const loop = startLoop(
				hook === "opening steering" ? { getSteeringMessages: reject } : { beforeModelCall: reject },
			);

			await expect(Array.fromAsync(loop.stream)).rejects.toBe(failure);
			expect(loop.mock.calls).toHaveLength(0);
		});

		it.each(refusals)(`keeps Agent's %s outcome when ${hook} cleanup throws another error`, async (_, refusal) => {
			const mock = createMockModel({ responses: [DONE] });
			const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
			const settlement = gate();
			const reject = async (onRefusal: ((error: unknown) => void) | undefined) => {
				onRefusal?.(refusal);
				await settlement.wait();
				throw new Error(`${hook} cleanup failed`);
			};
			if (hook === "opening steering") {
				agent.steer(createUserMessage("queued before the run"));
				agent.addBeforeQueuedMessageDequeueHook((_signal, onRefusal) => reject(onRefusal));
			} else {
				agent.addBeforeModelCallHook((_signal, _context, onRefusal) => reject(onRefusal));
			}
			const running = agent.prompt("start");
			try {
				await settlement.entered;
				agent.abort();
			} finally {
				settlement.release();
				await running;
			}

			expect(agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorDispatchRefused: true,
				errorMessage: refusal instanceof Error ? refusal.message : String(refusal),
			});
			expect(mock.calls).toHaveLength(0);
		});
	}

	it.each(refusals)("surfaces %s instead of a tool-choice rejection cleanup error", async (_, refusal) => {
		const controller = new AbortController();
		const runRefusal = owner(controller.signal);
		const cleanupError = new Error("tool-choice rejection cleanup failed");
		const mock = createMockModel({ responses: [DONE] });
		// This synchronous host callback owns the run's public refusal channel. No promise can settle between the
		// completed preparation and this callback; its own accepted decision must survive its cleanup failure.
		const config: RefusalLoopConfig = {
			model: mock.model,
			convertToLlm: identityConverter,
			[RUN_REFUSAL]: runRefusal,
			beforeModelCall: () => ({ stop: true }),
			onToolChoiceRejected: () => {
				runRefusal.refuse(refusal);
				controller.abort(new Error("external cancellation after refusal"));
				throw cleanupError;
			},
		};
		const stream = agentLoopContinue(
			{ systemPrompt: [""], messages: [createUserMessage("continue")] },
			config,
			controller.signal,
			mock.stream,
		);
		const outcome = await settleOutcome(Array.fromAsync(stream));

		expect(outcome.rejected).toBe(true);
		expect(outcome.error).toBe(refusal);
		expect(mock.calls).toHaveLength(0);
	});

	it.each(refusals)("does not execute replay-tail calls resumed after %s", async (_, refusal) => {
		const runRefusal = owner();
		const executed: string[] = [];
		const parked = Promise.withResolvers<void>();
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [
				createUserMessage("resume"),
				createAssistantMessage(
					[call("echo", { value: "first" }, "tail-1"), call("echo", { value: "second" }, "tail-2")],
					"toolUse",
				),
			],
			tools: [echoTool(executed)],
		};
		const mock = createMockModel({ responses: [DONE] });
		agentPauseGate.pause();
		const config: RefusalLoopConfig = {
			model: mock.model,
			convertToLlm: identityConverter,
			[RUN_REFUSAL]: runRefusal,
			onPauseChange: paused => {
				if (paused) parked.resolve();
			},
		};
		const stream = agentLoopContinue(context, config, undefined, mock.stream);
		const events: AgentEvent[] = [];
		const outcome = (async () => {
			try {
				for await (const event of stream) events.push(event);
				return { refused: false, error: undefined };
			} catch (error) {
				return { refused: true, error };
			}
		})();
		try {
			await parked.promise;
			runRefusal.refuse(refusal);
			agentPauseGate.resume();
			const settled = await outcome;

			expect(executed).toEqual([]);
			expect(
				toolResults(eventsOf(events, "message_end").map(event => event.message)).map(result => [
					result.toolCallId,
					result.isError,
				]),
			).toEqual([
				["tail-1", true],
				["tail-2", true],
			]);
			expect(settled.refused).toBe(true);
			expect(settled.error).toBe(refusal);
			expect(mock.calls).toHaveLength(0);
		} finally {
			agentPauseGate.resume();
		}
	});

	it.each(refusals)("does not start a tool whose context callback accepts %s", async (_, refusal) => {
		const runRefusal = owner();
		const executed: string[] = [];
		const loop = startLoop({
			responses: [{ content: [call("echo", { value: "not started" }, "context-1")] }],
			tools: [echoTool(executed)],
			[RUN_REFUSAL]: runRefusal,
			getToolContext: () => {
				runRefusal.refuse(refusal);
				return {};
			},
		});
		const events: AgentEvent[] = [];
		const settled = await (async () => {
			try {
				for await (const event of loop.stream) events.push(event);
				return { refused: false, error: undefined };
			} catch (error) {
				return { refused: true, error };
			}
		})();

		expect(executed).toEqual([]);
		expect(toolResults(eventsOf(events, "message_end").map(event => event.message))).toMatchObject([
			{ toolCallId: "context-1", isError: true },
		]);
		expect(settled.refused).toBe(true);
		expect(settled.error).toBe(refusal);
		expect(loop.mock.calls).toHaveLength(1);
	});

	for (const route of ["prompt", "continue"] as const) {
		for (const hook of ["turn end", "before yield", "aside thunk", "follow-up"] as const) {
			it.each(refusals)(
				`returns the original %s after exceptional ${hook} completion (${route})`,
				async (_, refusal) => {
					const runRefusal = owner();
					const finalizing = gate();
					const cleanupError = new Error(`${hook} cleanup failed`);
					const reject = async () => {
						await finalizing.wait();
						throw cleanupError;
					};
					const mock = createMockModel({ responses: [DONE] });
					const context: AgentContext = { systemPrompt: [""], messages: [], tools: [] };
					const config: RefusalLoopConfig = {
						model: mock.model,
						convertToLlm: identityConverter,
						[RUN_REFUSAL]: runRefusal,
						...(hook === "turn end" ? { onTurnEnd: reject } : {}),
						...(hook === "before yield" ? { onBeforeYield: reject } : {}),
						...(hook === "follow-up" ? { getFollowUpMessages: reject } : {}),
						...(hook === "aside thunk"
							? {
									getAsideMessages: async () => {
										await finalizing.wait();
										return [
											() => {
												throw cleanupError;
											},
										];
									},
								}
							: {}),
					};
					const prompt = createUserMessage("start");
					const stream =
						route === "prompt"
							? agentLoop([prompt], context, config, undefined, mock.stream)
							: agentLoopContinue({ ...context, messages: [prompt] }, config, undefined, mock.stream);
					const outcome = settleOutcome(Array.fromAsync(stream));
					await finalizing.entered;
					runRefusal.refuse(refusal);
					runRefusal.refuse(new Error("later refusal"));
					finalizing.release();
					const settled = await outcome;

					expect(settled.rejected).toBe(true);
					expect(settled.error).toBe(refusal);
					expect(mock.calls).toHaveLength(1);
				},
			);
		}
	}

	it.each(refusals)(
		"keeps %s when awaited stream cleanup rejects after completion already threw it",
		async (_, refusal) => {
			const runRefusal = owner();
			const transforming = gate();
			const cleanup = gate();
			const failure = new Error("stream cleanup rejected");
			const close = SpeculativeOperationCoordinator.prototype.close;
			vi.spyOn(SpeculativeOperationCoordinator.prototype, "close").mockImplementation(async function (
				this: SpeculativeOperationCoordinator,
				reason,
			) {
				await close.call(this, reason);
				await cleanup.wait();
				throw failure;
			});
			try {
				const loop = startLoop({
					[RUN_REFUSAL]: runRefusal,
					responses: [DONE],
					speculativeToolExecution: { enabled: true },
					transformAssistantMessage: transforming.wait,
				});
				const outcome = settleOutcome(Array.fromAsync(loop.stream));
				await transforming.entered;
				runRefusal.refuse(refusal);
				transforming.release();
				await cleanup.entered;
				cleanup.release();
				const settled = await outcome;

				expect(settled.rejected).toBe(true);
				expect(settled.error).toBe(refusal);
				expect(loop.mock.calls).toHaveLength(1);
			} finally {
				transforming.release();
				cleanup.release();
				vi.restoreAllMocks();
			}
		},
	);

	for (const boundary of ["turn", "provider"] as const) {
		it.each(refusals)(
			`performs no resumed ${boundary}-boundary request work after %s during a pause`,
			async (_, refusal) => {
				const runRefusal = owner();
				const parked = Promise.withResolvers<void>();
				const mock = createMockModel({ responses: [DONE] });
				let preparations = 0;
				const config: RefusalLoopConfig = {
					model: mock.model,
					convertToLlm: identityConverter,
					[RUN_REFUSAL]: runRefusal,
					syncContextBeforeModelCall: async () => {
						preparations++;
					},
					beforeModelCall: () => {
						if (boundary === "provider") agentPauseGate.pause();
					},
					onPauseChange: paused => {
						if (paused) parked.resolve();
					},
				};
				if (boundary === "turn") agentPauseGate.pause();
				const prompt = createUserMessage("start");
				const stream =
					boundary === "turn"
						? agentLoop([prompt], { messages: [], systemPrompt: [""] }, config, undefined, mock.stream)
						: agentLoopContinue({ messages: [prompt], systemPrompt: [""] }, config, undefined, mock.stream);
				const outcome = settleOutcome(Array.fromAsync(stream));
				try {
					await parked.promise;
					runRefusal.refuse(refusal);
					agentPauseGate.resume();
					const settled = await outcome;

					expect(preparations).toBe(boundary === "turn" ? 0 : 1);
					expect(mock.calls).toHaveLength(0);
					expect(settled.rejected).toBe(true);
					expect(settled.error).toBe(refusal);
				} finally {
					agentPauseGate.resume();
				}
			},
		);
	}

	for (const action of ["abort_retry", "truncate_resume", "escalated"] as const) {
		for (const rejects of [false, true]) {
			it.each(refusals)(
				`stops at ${action} audit ${rejects ? "rejection" : "resumption"} with %s`,
				async (_, refusal) => {
					const runRefusal = owner();
					const auditing = gate();
					const executed: string[] = [];
					const audits: string[] = [];
					const leakyInput = "@fixtures/x.ts\n+line\nanalysis to=functions.edit code bootstrap\n";
					const mock = createMockModel({
						provider: "openai-codex",
						handler:
							action === "truncate_resume"
								? { content: [call("edit", { input: leakyInput }, "recovered-call")] }
								: { content: ["Some prose. analysis to=functions.edit code"] },
					});
					if (action === "truncate_resume") {
						const start = leakyInput.indexOf("analysis");
						vi.spyOn(harmonyLeak, "detectHarmonyLeakInAssistantMessage").mockReturnValue({
							surface: "tool_arg",
							contentIndex: 0,
							toolName: "edit",
							toolCallId: "recovered-call",
							signals: [{ classes: ["M", "T"], start, end: start + 22, text: "to=functions.edit" }],
						});
					}
					let preparations = 0;
					const events: AgentEvent[] = [];
					const loop = startLoop({
						mock,
						model: harmonyMitigationModel,
						[RUN_REFUSAL]: runRefusal,
						tools: [
							tool({
								name: "edit",
								parameters: type({ input: "string" }),
								execute: async () => {
									executed.push("edit");
									return { content: [{ type: "text", text: "edited" }] };
								},
							}),
						],
						syncContextBeforeModelCall: async () => {
							preparations++;
						},
						onHarmonyLeak: async event => {
							audits.push(event.action);
							if (event.action !== action) return;
							await auditing.wait();
							if (rejects) throw new Error("audit cleanup failed");
						},
					});
					const outcome = (async () => {
						try {
							for await (const event of loop.stream) events.push(event);
							return { rejected: false, error: undefined };
						} catch (error) {
							return { rejected: true, error };
						}
					})();
					try {
						await auditing.entered;
						const preparedBeforeRefusal = preparations;
						runRefusal.refuse(refusal);
						auditing.release();
						const settled = await outcome;

						expect(settled.rejected).toBe(true);
						expect(settled.error).toBe(refusal);
						expect(preparations).toBe(preparedBeforeRefusal);
						expect(executed).toEqual([]);
						expect(
							eventsOf(events, "message_end").filter(
								({ message }) => message.role === "assistant" && message.stopReason !== "error",
							),
						).toEqual([]);
						expect(audits.at(-1)).toBe(action);
					} finally {
						auditing.release();
						vi.restoreAllMocks();
					}
				},
			);
		}
	}

	for (const boundary of ["yield", "steering", "aside"] as const) {
		it.each(refusals)(
			`performs no later queue effects after %s during ${boundary} settlement`,
			async (_, refusal) => {
				const runRefusal = owner();
				const settling = gate();
				const laterEffects: string[] = [];
				let steeringPolls = 0;
				const loop = startLoop({
					[RUN_REFUSAL]: runRefusal,
					responses: [DONE],
					onBeforeYield: async () => {
						if (boundary === "yield") await settling.wait();
					},
					getSteeringMessages: async () => {
						steeringPolls++;
						if (steeringPolls === 1) return [];
						if (boundary === "steering") await settling.wait();
						if (runRefusal.refusal) laterEffects.push("steering");
						return [];
					},
					getAsideMessages: async () => {
						if (boundary === "aside") await settling.wait();
						return [
							() => {
								if (runRefusal.refusal) laterEffects.push("aside projection");
								return null;
							},
						];
					},
					getFollowUpMessages: async () => {
						if (runRefusal.refusal) laterEffects.push("follow-up");
						return [];
					},
				});
				const outcome = settleOutcome(Array.fromAsync(loop.stream));
				await settling.entered;
				runRefusal.refuse(refusal);
				settling.release();
				const settled = await outcome;

				expect(laterEffects).toEqual(boundary === "steering" ? ["steering"] : []);
				expect(settled.rejected).toBe(true);
				expect(settled.error).toBe(refusal);
				expect(loop.mock.calls).toHaveLength(1);
			},
		);
	}

	it.each(refusals)(
		"keeps completed and unstarted tool results when post-join cleanup rejects after %s",
		async (_, refusal) => {
			const runRefusal = owner();
			const parked = Promise.withResolvers<void>();
			const executed: string[] = [];
			const cleanupError = new Error("post-join pause notification failed");
			let transformedResults = 0;
			const probe = echoTool(executed, {
				async execute(_id, { value }) {
					executed.push(value);
					if (value === "first") agentPauseGate.pause();
					return { content: [{ type: "text", text: `completed:${value}` }], details: { value } };
				},
			});
			const loop = startLoop({
				[RUN_REFUSAL]: runRefusal,
				tools: [probe],
				responses: [
					{
						content: [
							call("echo", { value: "first" }, "completed"),
							call("echo", { value: "second" }, "unstarted"),
						],
					},
				],
				transformToolResult: result => {
					transformedResults++;
					return result;
				},
				onPauseChange: paused => {
					if (paused) parked.resolve();
					if (!paused && runRefusal.refusal && transformedResults >= 2) throw cleanupError;
				},
			});
			const events: AgentEvent[] = [];
			const outcome = (async () => {
				try {
					for await (const event of loop.stream) events.push(event);
					return { rejected: false, error: undefined };
				} catch (error) {
					return { rejected: true, error };
				}
			})();
			try {
				await parked.promise;
				runRefusal.refuse(refusal);
				agentPauseGate.resume();
				const settled = await outcome;

				expect(settled.rejected).toBe(true);
				expect(settled.error).toBe(refusal);
				expect(executed).toEqual(["first"]);
				expect(toolResults(eventsOf(events, "message_end").map(event => event.message))).toMatchObject([
					{ toolCallId: "completed", isError: false, content: [{ type: "text", text: "completed:first" }] },
					{ toolCallId: "unstarted", isError: true },
				]);
				expect(loop.mock.calls).toHaveLength(1);
			} finally {
				agentPauseGate.resume();
			}
		},
	);

	for (const boundary of ["work", "stop"] as const) {
		it.each([
			...refusals,
			...refusalDisplayRows()
				.slice(1)
				.map(([label, refusal, text]): [string, unknown, string] => [label, refusal, text]),
		])(
			`discards produced ${boundary} asides returned with %s without committing or starting thunks`,
			async (_, refusal, text) => {
				const runRefusal = owner();
				const returning = gate();
				const discarded: string[] = [];
				const discardReasons: Error[] = [];
				let commits = 0;
				let thunkCalls = 0;
				const first = Object.assign(createUserMessage("first ready aside"), {
					[ASIDE_MESSAGE_COMMIT]: () => {
						commits++;
					},
					[ASIDE_MESSAGE_DISCARD]: (reason: Error) => {
						discardReasons.push(reason);
						discarded.push("first");
					},
				});
				const last = Object.assign(createUserMessage("last ready aside"), {
					[ASIDE_MESSAGE_COMMIT]: () => {
						commits++;
					},
					[ASIDE_MESSAGE_DISCARD]: (reason: Error) => {
						discardReasons.push(reason);
						discarded.push("last");
					},
				});
				const unstarted = () => {
					thunkCalls++;
					return createUserMessage("unstarted aside");
				};
				const mock = createMockModel({
					responses:
						boundary === "work"
							? [{ content: [call("echo", { value: "completed" }, "before-asides")] }, DONE]
							: [DONE],
				});
				const prompt = createUserMessage("start");
				const context: AgentContext = { systemPrompt: [""], messages: [], tools: [echoTool()] };
				const config: RefusalLoopConfig = {
					model: mock.model,
					convertToLlm: identityConverter,
					[RUN_REFUSAL]: runRefusal,
					getAsideMessages: async at => {
						if (at !== boundary) return [];
						await returning.wait();
						runRefusal.refuse(refusal);
						return [unstarted, first, unstarted, last];
					},
				};
				const stream =
					boundary === "work"
						? agentLoopContinue({ ...context, messages: [prompt] }, config, undefined, mock.stream)
						: agentLoop([prompt], context, config, undefined, mock.stream);
				const events: AgentEvent[] = [];
				const outcome = (async () => {
					try {
						for await (const event of stream) events.push(event);
						return { rejected: false, error: undefined };
					} catch (error) {
						return { rejected: true, error };
					}
				})();
				await returning.entered;
				returning.release();
				const settled = await outcome;

				expect(discarded).toEqual(["first", "last"]);
				expect(discardReasons.map(reason => reason.message)).toEqual([text, text]);
				if (text === "Request refused") {
					for (const reason of discardReasons) expect(reason.cause).toBe(refusal);
				}
				expect(commits).toBe(0);
				expect(thunkCalls).toBe(0);
				expect(eventsOf(events, "message_end").map(event => event.message)).not.toContain(first);
				expect(eventsOf(events, "message_end").map(event => event.message)).not.toContain(last);
				expect(settled.rejected).toBe(true);
				expect(settled.error).toBe(refusal);
				expect(mock.calls).toHaveLength(1);
			},
		);
	}

	for (const acceptsRefusal of [true, false]) {
		it.each(acceptsRefusal ? refusals : refusals.slice(0, 1))(
			`finishes mandatory cleanup after discard logging throws (${acceptsRefusal ? "%s accepted" : "ordinary failure"})`,
			async (_, refusal) => {
				const runRefusal = owner();
				const draining = gate();
				const cleanupError = new Error("discard logging failed");
				const softState: NonNullable<AgentLoopConfig["softToolRequirementState"]> = {
					id: "pending requirement",
					forcedToolChoice: { type: "function", name: "echo" },
					escalations: 2,
				};
				let discarded = false;
				const aside = Object.assign(createUserMessage("pending aside"), {
					[ASIDE_MESSAGE_COMMIT]: () => {
						throw new Error("aside commit failed");
					},
					[ASIDE_MESSAGE_DISCARD]: () => {
						discarded = true;
						throw new Error("aside discard failed");
					},
				});
				const timers = vi.spyOn(globalThis, "setTimeout");
				const clear = vi.spyOn(globalThis, "clearTimeout");
				vi.spyOn(logger, "error").mockImplementation(() => {
					throw cleanupError;
				});
				const loop = startLoop({
					[RUN_REFUSAL]: runRefusal,
					deadline: Date.now() + 60_000,
					softToolRequirementState: softState,
					getSteeringMessages: async () => {
						await draining.wait();
						if (acceptsRefusal) runRefusal.refuse(refusal);
						return [aside];
					},
				});
				const deadlineResult = timers.mock.results[0];
				const deadlineTimer = deadlineResult?.type === "return" ? deadlineResult.value : undefined;
				const outcome = settleOutcome(Array.fromAsync(loop.stream));
				try {
					await draining.entered;
					draining.release();
					const settled = await outcome;

					expect(discarded).toBe(true);
					expect(softState).toEqual({ id: undefined, forcedToolChoice: undefined, escalations: 0 });
					expect(deadlineTimer).toBeDefined();
					expect(clear).toHaveBeenCalledWith(deadlineTimer);
					expect(settled.rejected).toBe(true);
					expect(settled.error).toBe(acceptsRefusal ? refusal : cleanupError);
					expect(loop.mock.calls).toHaveLength(0);
				} finally {
					draining.release();
					clearTimeout(deadlineTimer);
					vi.restoreAllMocks();
				}
			},
		);
	}

	it.each(refusalDisplayRows().slice(1))(
		"discards ready asides when a follow-up refuses with %s before rejecting",
		async (_, refusal, text) => {
			const runRefusal = owner();
			const followingUp = gate();
			const discarded: Error[] = [];
			let commits = 0;
			const aside = Object.assign(createUserMessage("ready before follow-up"), {
				[ASIDE_MESSAGE_COMMIT]: () => {
					commits++;
				},
				[ASIDE_MESSAGE_DISCARD]: (reason: Error) => {
					discarded.push(reason);
				},
			});
			const loop = startLoop({
				[RUN_REFUSAL]: runRefusal,
				responses: [DONE],
				getAsideMessages: async () => [aside],
				getFollowUpMessages: async () => {
					await followingUp.wait();
					runRefusal.refuse(refusal);
					throw refusal;
				},
			});
			const completion = settleOutcome(Array.fromAsync(loop.stream));
			await followingUp.entered;
			followingUp.release();
			const settled = await completion;

			expect(discarded).toHaveLength(1);
			expect(discarded[0].message).toBe(text);
			expect(discarded[0].cause).toBe(refusal);
			expect(commits).toBe(0);
			expect(settled.rejected).toBe(true);
			expect(settled.error).toBe(refusal);
			expect(loop.mock.calls).toHaveLength(1);
		},
	);

	it.each(refusalDisplayRows().slice(1))(
		"retains ordinary %s aside conversion failure without a refusal fallback",
		async (_, failure, _text, conversionError) => {
			let discarded = false;
			const aside = Object.assign(createUserMessage("ready before an ordinary thunk error"), {
				[ASIDE_MESSAGE_DISCARD]: () => {
					discarded = true;
				},
			});
			const loop = startLoop({
				responses: [DONE],
				getAsideMessages: async () => [
					aside,
					() => {
						throw failure;
					},
				],
			});
			const settled = await settleOutcome(Array.fromAsync(loop.stream));

			expect(settled.rejected).toBe(true);
			if (conversionError) expect(settled.error).toBe(conversionError);
			else expect(settled.error).toBeInstanceOf(TypeError);
			expect(discarded).toBe(false);
			expect(loop.mock.calls).toHaveLength(1);
		},
	);
});
