import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	AgentBusyError,
	type AgentEvent,
	type AgentOptions,
	type AgentPromptOptions,
	type AgentTool,
	ThinkingLevel,
	TOOL_RESULT_ADDITIONAL_CONTEXT,
	type ToolResultWithAdditionalContext,
} from "@oh-my-pi/pi-agent-core";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentMessage, AgentState, StreamFn } from "@oh-my-pi/pi-agent-core/types";
import {
	type AssistantMessage,
	type Context,
	type FetchImpl,
	type Message,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
	type ToolCall,
	type ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import { refusalRows, settled as settleOutcome } from "../../ai/test/helpers/refusing-admission";
import {
	afterQueuedJobs,
	createAssistantMessage,
	createUserMessage,
	earlierSettledOf,
	onceStringifiedRefusal,
	refusalDisplayRows,
	gate,
	refusedTurns,
	withToolCall,
} from "./helpers";

const baseModel = createMockModel({ responses: [] }).model;
const gatewayModel: Model = { ...baseModel, transport: "pi-native", baseUrl: "http://gateway.internal" };
const codexModel: Model = { ...baseModel, api: "openai-codex-responses", provider: "openai-codex", id: "gpt-5.4" };
const TRANSIENT = AIError.create(AIError.Flag.Transient);
const interrupted = AIError.create(AIError.Flag.UserInterrupt);
const codexRejection = () => new Error(`code=${AIError.CODEX_NATIVE_LANE_STEER_REJECTED_CODE}`);
const valueSchema = type({ value: type("string") });
const emptySchema = type({});
type ValueTool = AgentTool<typeof valueSchema, { value: string }>;

afterEach(() => vi.restoreAllMocks());

/** Tool answering `name:value`; `onExecute` observes each call first. */
function valueTool(name: string, onExecute?: (value: string) => void, extra: Partial<ValueTool> = {}): ValueTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: valueSchema,
		async execute(_toolCallId, params) {
			onExecute?.(params.value);
			return { content: [{ type: "text", text: `${name}:${params.value}` }], details: { value: params.value } };
		},
		...extra,
	};
}

function emptyTool<TDetails>(
	name: string,
	execute: AgentTool<typeof emptySchema, TDetails>["execute"],
): AgentTool<typeof emptySchema, TDetails> {
	return { name, label: name, description: `${name} tool`, parameters: emptySchema, execute };
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
	return { type: "toolCall" as const, id, name, arguments: args };
}

/** Mock response calling `name` once per value, with ids `tool-1`, `tool-2`, … */
function callsTo(name: string, ...values: string[]): MockHandler {
	return { content: values.map((value, index) => toolCall(`tool-${index + 1}`, name, { value })) };
}

function mockAgent(responses: MockHandler[], state: Partial<AgentState> = {}, options: AgentOptions = {}) {
	const mock = createMockModel({ responses });
	const agent = new Agent({
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [], ...state },
		streamFn: mock.stream,
		...options,
	});
	return { agent, mock };
}

/** Agent whose transcript ends in an assistant turn, so continue() needs queued work. */
function readyAgent(options: AgentOptions = {}): Agent {
	const agent = new Agent(options);
	agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
	return agent;
}

function record(agent: Agent): AgentEvent[] {
	const events: AgentEvent[] = [];
	agent.subscribe(event => events.push(event));
	return events;
}

type Script = (
	stream: AssistantMessageEventStream,
	options: SimpleStreamOptions | undefined,
	context: Context,
) => unknown;

/** Agent whose every provider call runs `script` against a fresh stream on the next microtask. */
function scriptedAgent(script: Script, options: AgentOptions = {}, model: Model = baseModel): Agent {
	const streamFn: StreamFn = (_model, context, streamOptions) => {
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => void script(stream, streamOptions, context));
		return stream;
	};
	return new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] }, streamFn, ...options });
}

function finish(stream: AssistantMessageEventStream, message: AssistantMessage): void {
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: "stop", message });
}

/** Prompts `agent` once, recording its events. */
async function promptRecorded(agent: Agent) {
	const events = record(agent);
	await agent.prompt("trigger");
	return { agent, events };
}

/** Starts a prompt whose provider rejects with a 502 once aborted, then aborts it with `reason`. */
async function abortRejectedProvider(reason: unknown) {
	const providerStarted = Promise.withResolvers<void>();
	const agent = new Agent({
		streamFn: async (_model, _context, options) => {
			const aborted = Promise.withResolvers<never>();
			const reject = () => aborted.reject(new AIError.AuthGatewayError("Bad gateway response", 502));
			options?.signal?.addEventListener("abort", reject, { once: true });
			providerStarted.resolve();
			return aborted.promise;
		},
	});
	const events = record(agent);
	const run = agent.prompt("cancel");
	await providerStarted.promise;
	agent.abort(reason);
	await run;
	return { agent, events };
}

function lastAssistant(agent: Agent): AssistantMessage {
	const message = agent.state.messages.at(-1);
	if (message?.role !== "assistant") throw new Error("Expected a trailing assistant message");
	return message;
}

const toolResults = (agent: Agent) => agent.state.messages.filter(message => message.role === "toolResult");

async function parkUntilAbort(signal: AbortSignal | undefined): Promise<void> {
	if (!signal) throw new Error("Expected an abort signal");
	if (signal.aborted) return;
	const { promise, resolve } = Promise.withResolvers<void>();
	signal.addEventListener("abort", () => resolve(), { once: true });
	await promise;
}

/** Mock response that blocks until released, reporting when the provider call starts. */
function gatedResponse(text: string) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const respond = async () => {
		started.resolve();
		await release.promise;
		return { content: [text] };
	};
	return { started: started.promise, release: () => release.resolve(), respond };
}

/** Agent whose first provider call runs `firstTurn`; later calls reply "ok". */
function cursorFollowUpAgent(firstTurn: Script, cursorOnToolResult: AgentOptions["cursorOnToolResult"]) {
	const contexts: Message[][] = [];
	const agent = scriptedAgent(
		(stream, options, context) => {
			contexts.push([...context.messages]);
			if (contexts.length === 1) return firstTurn(stream, options, context);
			finish(stream, createAssistantMessage([{ type: "text", text: "ok" }]));
		},
		{ cursorOnToolResult },
	);
	/** The follow-up request's messages after the Cursor turn's assistant. */
	const sentAfterAssistant = () => {
		expect(contexts).toHaveLength(2);
		const second = contexts[1];
		return second.slice(second.findIndex(message => message.role === "assistant") + 1);
	};
	return { agent, sentAfterAssistant };
}

function cursorCall(id: string, name = "shell", args: Record<string, unknown> = { command: "pwd" }): ToolCall {
	return Object.assign(toolCall(id, name, args), { [kCursorExecResolved]: true });
}

function resultFor(call: { id: string; name: string }, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError,
		timestamp: Date.now(),
	};
}

interface ToolTurnRun {
	mutate: (agent: Agent) => void;
	state?: Partial<AgentState>;
	options?: AgentOptions;
	promptOptions?: AgentPromptOptions;
	setup?: (agent: Agent) => void;
}

/** Runs a tool turn then a final turn, applying `mutate` once the tool result lands. */
async function runAcrossToolTurn(run: ToolTurnRun) {
	const { agent, mock } = mockAgent(
		[callsTo("alpha", "hello"), { content: ["done"] }],
		{ tools: [valueTool("alpha")], ...run.state },
		run.options,
	);
	run.setup?.(agent);
	agent.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "toolResult") run.mutate(agent);
	});
	await agent.prompt("run", run.promptOptions);
	return mock.calls;
}

/** Steering message; a `customType` makes it a displayed custom message (an advisory when agent-attributed). */
function steering(attribution: "agent" | "user", customType?: string): AgentMessage {
	const timestamp = Date.now();
	if (!customType) return { role: "user", content: "parent steering", attribution, timestamp };
	return { role: "custom", customType, content: `${customType} steering`, display: true, attribution, timestamp };
}

describe("Agent", () => {
	it.each(refusalDisplayRows())(
		"notifies later Agent subscribers after a %s subscriber failure",
		async (_label, failure) => {
			const { agent } = mockAgent([{ content: ["subscriber survived"] }]);
			agent.subscribe(() => {
				throw failure;
			});
			const events = record(agent);
			await agent.prompt("Notify subscribers.");
			expect(events.at(-1)?.type).toBe("agent_end");
			expect(lastAssistant(agent)).toMatchObject({
				content: [{ type: "text", text: "subscriber survived" }],
				stopReason: "stop",
			});
		},
	);

	it.each([
		{
			label: "agent-authored steering as a parent steering message",
			steers: () => [steering("agent")],
			expected: ["pending parent steering message", "After the steering message is handled on the next step"],
			unexpected: ["pending system advisory", "queued user message"],
		},
		{
			label: "user-attributed custom steering as a queued user message",
			steers: () => [steering("user", "visible-user-steer"), createUserMessage("normal user steering")],
			expected: ["queued user message"],
			unexpected: ["pending system advisory"],
		},
		{
			label: "one-at-a-time steering from the next queued source (advisory first)",
			steers: () => [steering("agent", "advisor"), steering("agent")],
			expected: ["pending system advisory"],
			unexpected: ["pending parent steering message"],
		},
		{
			label: "one-at-a-time steering from the next queued source (parent first)",
			steers: () => [steering("agent"), steering("agent", "advisor")],
			expected: ["pending parent steering message"],
			unexpected: ["pending system advisory"],
		},
	])("classifies $label", async ({ steers, expected, unexpected }) => {
		const executed: string[] = [];
		const onExecute = (value: string) => {
			executed.push(value);
			if (value === "first") for (const message of steers()) agent.steer(message);
		};
		const echo = valueTool("echo", onExecute, {
			interruptible: true,
			// Each call follows the calls before it, so the steer the first queues aborts the second.
			async execute(_toolCallId, params, signal, _onUpdate, context) {
				await earlierSettledOf(context)(() => true);
				signal?.throwIfAborted();
				onExecute(params.value);
				return { content: [{ type: "text", text: `echo:${params.value}` }], details: { value: params.value } };
			},
		});
		const { agent } = mockAgent(
			[callsTo("echo", "first", "second"), { content: ["done"] }, { content: ["done"] }],
			{ tools: [echo] },
			{ interruptMode: "immediate", getToolContext: withToolCall },
		);
		const events = record(agent);

		await agent.prompt("start");

		expect(executed).toEqual(["first"]);
		const skipped = events.find(event => event.type === "tool_execution_end" && event.toolCallId === "tool-2");
		const text = skipped?.type === "tool_execution_end" ? skipped.result.content[0]?.text : undefined;
		expect(text).toContain(`Skipped due to ${expected[0]}`);
		for (const fragment of expected.slice(1)) expect(text).toContain(fragment);
		for (const fragment of unexpected) expect(text).not.toContain(fragment);
	});

	it("continue() re-executes a trailing assistant's unpaired tool calls before the next model call", async () => {
		const executed: string[] = [];
		// One response only: the tool must run WITHOUT a model call re-issuing it,
		// and the single call is the post-tool continuation on the fresh result.
		const { agent, mock } = mockAgent([{ content: ["done after replay"] }], {
			tools: [valueTool("probe", value => executed.push(value))],
			// A harness stripped the failed tool result (AgentSession.retry's tool
			// replay), leaving the tool-calling assistant as the transcript tail.
			messages: [
				createUserMessage("run the probe"),
				createAssistantMessage([toolCall("call_1", "probe", { value: "again" })], "toolUse"),
			],
		});

		await agent.continue();

		expect(executed).toEqual(["again"]);
		expect(mock.calls.length).toBe(1);
		expect(agent.state.messages).toMatchObject([
			{ role: "user" },
			{ role: "assistant" },
			{ role: "toolResult", toolCallId: "call_1", isError: false, content: [{ type: "text", text: "probe:again" }] },
			{ role: "assistant" },
		]);
	});

	it("removes duplicate queued-message hooks independently", async () => {
		const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["second"] }] });
		const agent = readyAgent({ streamFn: mock.stream });
		const signals: Array<AbortSignal | undefined> = [];
		const hook = (signal?: AbortSignal) => {
			signals.push(signal);
		};
		const removeFirst = agent.addBeforeQueuedMessageDequeueHook(hook);
		const removeSecond = agent.addBeforeQueuedMessageDequeueHook(hook);

		const controller = new AbortController();
		removeFirst();
		agent.followUp(createUserMessage("first turn"));
		await agent.continue(controller.signal);
		expect(signals).toEqual([controller.signal]);

		removeSecond();
		agent.followUp(createUserMessage("second turn"));
		await agent.continue();
		expect(signals).toHaveLength(1);
	});

	it.each<{ label: string; agent: () => Agent; act: (agent: Agent) => unknown; hooked: boolean }>([
		{
			label: "continue() whose signal is already aborted",
			agent: () => readyAgent(),
			act: agent => expect(agent.continue(AbortSignal.abort())).rejects.toThrow("Cannot continue from message role"),
			hooked: false,
		},
		// Generous deadlines: hook entry (after a mock roundtrip) must precede expiry on starved CI runners.
		{
			label: "continue() whose deadline expires inside a dequeue hook",
			agent: () => readyAgent({ deadline: Date.now() + 1_000 }),
			act: agent => expect(agent.continue()).rejects.toThrow("Cannot continue from message role"),
			hooked: true,
		},
		{
			label: "a prompt whose deadline expires inside a dequeue hook",
			agent: () => mockAgent([{ content: ["done"] }], {}, { deadline: Date.now() + 1_000 }).agent,
			act: agent => agent.prompt("start"),
			hooked: true,
		},
	])("$label keeps queued work owned", async ({ agent: createAgent, act, hooked }) => {
		const agent = createAgent();
		const hookSignals: Array<AbortSignal | undefined> = [];
		agent.addBeforeQueuedMessageDequeueHook(signal => {
			hookSignals.push(signal);
			return parkUntilAbort(signal);
		});
		agent.followUp(createUserMessage("stay queued"));

		await act(agent);

		expect(hookSignals.length > 0).toBe(hooked);
		expect(hookSignals.every(signal => signal?.aborted)).toBe(true);
		expect(agent.peekFollowUpQueue()).toHaveLength(1);
	});

	it("claims an abortable busy state while continue() awaits dequeue hooks", async () => {
		const agent = readyAgent();
		agent.followUp(createUserMessage("stay queued"));
		const hookStarted = Promise.withResolvers<void>();
		agent.addBeforeQueuedMessageDequeueHook(async signal => {
			hookStarted.resolve();
			await parkUntilAbort(signal);
		});

		const continuing = agent.continue();
		await hookStarted.promise;
		let idleResolved = false;
		const idle = agent.waitForIdle().then(() => {
			idleResolved = true;
		});
		await Promise.resolve();

		expect(agent.state.isStreaming).toBe(true);
		expect(idleResolved).toBe(false);
		await expect(agent.prompt("must not overlap")).rejects.toBeInstanceOf(AgentBusyError);

		agent.abort("cancel dequeue");
		await expect(continuing).rejects.toThrow("Cannot continue from message role: assistant");
		await idle;
		expect(idleResolved).toBe(true);
		expect(agent.state.isStreaming).toBe(false);
		expect(agent.peekFollowUpQueue()).toHaveLength(1);
	});

	it("does not clear a successor prompt after continue() releases idle waiters", async () => {
		const first = gatedResponse("continued");
		const second = gatedResponse("successor");
		const mock = createMockModel({ responses: [first.respond, second.respond] });
		const agent = readyAgent({ streamFn: mock.stream });
		const followUp = createUserMessage("continue");
		agent.followUp(followUp);

		const continuing = agent.continue();
		await first.started;
		const successor = agent.waitForIdle().then(() => agent.prompt("next prompt"));
		first.release();
		await second.started;
		await continuing;

		expect(agent.state.messages).toContain(followUp);
		expect(agent.state.isStreaming).toBe(true);
		second.release();
		await successor;
		expect(agent.state.isStreaming).toBe(false);
	});

	it("resolves a predecessor idle waiter when agent_end starts a successor", async () => {
		const second = gatedResponse("second");
		const mock = createMockModel({ responses: [{ content: ["first"] }, second.respond] });
		const agent = new Agent({ streamFn: mock.stream });
		let successor: Promise<void> | undefined;
		agent.subscribe(event => {
			if (event.type === "agent_end" && !successor) successor = agent.prompt("successor");
		});

		const predecessor = agent.prompt("predecessor");
		let predecessorIdleResolved = false;
		void agent.waitForIdle().then(() => {
			predecessorIdleResolved = true;
		});
		await second.started;
		await predecessor;
		expect(agent.state.isStreaming).toBe(true);

		second.release();
		await successor;
		await Promise.resolve();
		expect(predecessorIdleResolved).toBe(true);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("emits an aborted assistant boundary when context transformation rejects after tool cancellation", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const ask = valueTool("ask", undefined, {
			async execute(_toolCallId, _params, signal) {
				toolStarted.resolve();
				await parkUntilAbort(signal);
				throw new Error("Ask input was cancelled");
			},
		});
		const { agent, mock } = mockAgent(
			[],
			{
				tools: [ask],
				messages: [
					createUserMessage("ask a question"),
					createAssistantMessage([toolCall("ask_1", "ask", { value: "Deploy?" })], "toolUse"),
				],
			},
			{
				transformContext: async (messages, signal) => {
					signal?.throwIfAborted();
					return messages;
				},
			},
		);
		const events = record(agent);

		const running = agent.continue();
		await toolStarted.promise;
		agent.abort("Interrupted by user");
		await running;

		expect(lastAssistant(agent)).toMatchObject({ stopReason: "aborted", errorMessage: "Interrupted by user" });
		expect(events.slice(-3)).toMatchObject([
			{ type: "message_end", message: agent.state.messages.at(-1) },
			{ type: "turn_end" },
			{ type: "agent_end" },
		]);
		const assistants = agent.state.messages.filter(message => message.role === "assistant");
		expect(assistants.map(message => message.stopReason)).toEqual(["toolUse", "aborted"]);
		expect(mock.calls).toHaveLength(0);
	});

	it("continue() should keep one-at-a-time steering semantics from assistant tail", async () => {
		const mock = createMockModel({ responses: [{ content: ["Processed 1"] }, { content: ["Processed 2"] }] });
		const agent = readyAgent({ streamFn: mock.stream });
		const dequeueSignals: Array<AbortSignal | undefined> = [];
		agent.addBeforeQueuedMessageDequeueHook(signal => {
			dequeueSignals.push(signal);
		});
		agent.steer(createUserMessage("Steering 1"));
		agent.steer(createUserMessage("Steering 2"));

		const controller = new AbortController();
		await expect(agent.continue(controller.signal)).resolves.toBeUndefined();

		expect(agent.state.messages.slice(-4).map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(mock.calls.length).toBe(2);
		expect(dequeueSignals).toHaveLength(2);
		controller.abort();
		expect(dequeueSignals.every(signal => signal?.aborted === true)).toBe(true);
	});

	it("delivers a steer that lands at the yield boundary instead of stranding it", async () => {
		// Regression: a steer queued after the stop-boundary dequeue (e.g. in onBeforeYield)
		// was stranded until the next manual prompt; the outer yield drain must re-poll.
		const mock = createMockModel({ responses: [{ content: ["First answer"] }, { content: ["Steer answer"] }] });
		const agent = new Agent({ streamFn: mock.stream });
		const lateSteer: AgentMessage = { ...createUserMessage("Late steer"), steering: true };
		let injected = false;
		agent.setOnBeforeYield(() => {
			if (injected) return;
			injected = true;
			agent.steer(lateSteer);
		});

		await agent.prompt("Initial");

		expect(mock.calls.length).toBe(2);
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(agent.state.messages).toContain(lateSteer);
		expect(agent.state.messages.at(-1)?.role).toBe("assistant");
	});

	it("keeps Anthropic refusal errors out of the next provider context", async () => {
		const { agent, mock } = mockAgent([
			{
				content: ["I can't assist with that request."],
				stopReason: "error",
				stopDetails: { type: "refusal", category: "bio", explanation: "policy refusal" },
				errorMessage: "Refusal (bio): policy refusal",
			},
			{ content: ["recovered"] },
		]);

		await agent.prompt("trigger refusal");
		await agent.prompt("next request");

		expect(mock.calls).toHaveLength(2);
		const replayedMessages = mock.calls[1].context.messages;
		expect(replayedMessages.map(message => message.role)).toEqual(["user", "user"]);
		expect(JSON.stringify(replayedMessages)).not.toMatch(/Refusal \(bio\)|I can't assist/);
	});

	it.each<{
		label: string;
		run: () => Promise<{ agent: Agent; events: AgentEvent[] }>;
		expected: Partial<AssistantMessage>;
	}>([
		{
			label: "an unclassified stream failure before assistant start (no status, no errorId)",
			run: () =>
				promptRecorded(
					scriptedAgent(stream => stream.fail(new Error("Output blocked by content filtering policy"))),
				),
			expected: {
				stopReason: "error",
				errorMessage: "Output blocked by content filtering policy",
				errorStatus: undefined,
				errorId: undefined,
			},
		},
		{
			label: "a gateway 502 rejection before assistant start",
			run: () => {
				const fetch: FetchImpl = async () =>
					Response.json({ error: { type: "api_error", message: "Bad gateway response" } }, { status: 502 });
				return promptRecorded(
					new Agent({
						initialState: { model: gatewayModel, systemPrompt: ["Test"], tools: [], messages: [] },
						streamFn: (model, context, options) => streamSimple(model, context, { ...options, fetch }),
					}),
				);
			},
			expected: { stopReason: "error", errorMessage: "Bad gateway response", errorStatus: 502, errorId: TRANSIENT },
		},
		{
			label: "a Codex native-lane steer rejection",
			run: () =>
				promptRecorded(
					scriptedAgent(
						stream => stream.fail(codexRejection()),
						{},
						{ ...gatewayModel, api: "openai-codex-responses" },
					),
				),
			expected: { stopReason: "error", errorId: TRANSIENT },
		},
		{
			label: "a mid-response stall wrapping a 502, keeping the partial content",
			run: () => {
				const started = createAssistantMessage([{ type: "text", text: "partial" }]);
				const cause = new AIError.AuthGatewayError("Bad gateway response", 502);
				const stall = new AIError.StreamTimeoutError("pi-native stream stalled", { cause });
				return promptRecorded(
					scriptedAgent(stream => {
						stream.push({ type: "start", partial: started });
						stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: started });
						stream.fail(stall);
					}),
				);
			},
			expected: {
				content: [{ type: "text", text: "partial" }],
				stopReason: "error",
				errorMessage: "pi-native stream stalled",
				errorStatus: 502,
				errorId: AIError.create(AIError.Flag.Transient, AIError.Flag.Timeout),
			},
		},
		{
			label: "a bare abort catching a rejected stream",
			run: () => abortRejectedProvider(undefined),
			expected: {
				stopReason: "aborted",
				errorMessage: "Request was aborted",
				errorId: AIError.create(AIError.Flag.Abort),
			},
		},
		{
			label: "a user-interrupt abort catching a rejected stream",
			run: () => abortRejectedProvider(AIError.attach(new Error("Interrupted by user"), interrupted)),
			expected: { stopReason: "aborted", errorMessage: "Interrupted by user", errorId: interrupted },
		},
		{
			label: "an in-flight continuation cancelled through the caller signal",
			run: async () => {
				const providerStarted = Promise.withResolvers<void>();
				const agent = readyAgent({
					streamFn: (_model, _context, options) => {
						const stream = new AssistantMessageEventStream();
						const fail = () => stream.fail(new Error("provider aborted"));
						options?.signal?.addEventListener("abort", fail, { once: true });
						providerStarted.resolve();
						return stream;
					},
				});
				const events = record(agent);
				agent.followUp(createUserMessage("cancel this continuation"));
				const controller = new AbortController();
				const running = agent.continue(controller.signal);
				await providerStarted.promise;
				controller.abort("caller cancelled");
				await running;
				return { agent, events };
			},
			expected: { stopReason: "aborted", errorMessage: "caller cancelled" },
		},
		{
			label: "a plain-reason abort catching a rejected stream",
			run: () => abortRejectedProvider("caller cancelled"),
			expected: { stopReason: "aborted", errorMessage: "caller cancelled", errorId: undefined },
		},
	])("finalizes one terminal assistant for $label", async ({ run, expected }) => {
		const { agent, events } = await run();

		const final = lastAssistant(agent);
		expect(final).toMatchObject(expected);
		const lifecycle = events.flatMap(event => {
			if (event.type === "turn_end" || event.type === "agent_end") return [event.type];
			const isAssistantMessage =
				(event.type === "message_start" || event.type === "message_end") && event.message.role === "assistant";
			return isAssistantMessage ? [event.type] : [];
		});
		expect(lifecycle).toEqual(["message_start", "message_end", "turn_end", "agent_end"]);
		expect(events.at(-1)).toMatchObject({ type: "agent_end", messages: expect.arrayContaining([final]) });
		// Aborts never carry the provider's HTTP status.
		if (final.stopReason === "aborted") expect(final.errorStatus).toBeUndefined();
		if (final.errorId === TRANSIENT) {
			expect(AIError.retriable(AIError.classifyMessage({ ...final }))).toBe(true);
		}
	});

	it("uses the model selected for the failed request after a mid-run switch to Codex", async () => {
		for (const switchBackInFlight of [false, true]) {
			const mock = createMockModel({
				responses: [
					{ content: Array.from({ length: 8 }, (_, i) => toolCall(`call-switch-${i}`, "switch_model", {})) },
					() => {
						throw codexRejection();
					},
				],
			});
			const switchTool = emptyTool<Record<string, never>>("switch_model", async () => {
				agent.setModel(codexModel);
				return { content: [{ type: "text", text: "switched" }], details: {} };
			});
			const agent: Agent = new Agent({
				initialState: { model: mock.model, systemPrompt: ["Test"], tools: [switchTool], messages: [] },
				streamFn: (requestedModel, context, options) => {
					if (mock.calls.length === 1) {
						expect(requestedModel).toEqual(codexModel);
						if (switchBackInFlight) agent.setModel(mock.model);
					}
					return mock.stream(requestedModel, context, options);
				},
			});

			await agent.prompt("switch and fail");

			expect(lastAssistant(agent)).toMatchObject({
				stopReason: "error",
				api: codexModel.api,
				provider: codexModel.provider,
				model: codexModel.id,
				errorId: TRANSIENT,
			});
		}

		const { agent: postTurnAgent, mock } = mockAgent([{ content: ["finished"] }], { model: codexModel });
		postTurnAgent.transformAssistantMessage = () => {
			postTurnAgent.setModel(mock.model);
			postTurnAgent.abort("switched after reply");
		};
		postTurnAgent.setOnBeforeYield(() => {
			throw new Error("yield failure");
		});
		await postTurnAgent.prompt("finish then switch");
		expect(lastAssistant(postTurnAgent)).toMatchObject({
			stopReason: "aborted",
			api: mock.model.api,
			provider: mock.model.provider,
			model: mock.model.id,
		});
	});

	it("marks a throw nothing classifies as internal and logs it with its stack; a provider failure stays one", async () => {
		const logged: unknown[] = [];
		const unregister = logger.registerLogSink(event => {
			if (event.message === "Agent run threw") logged.push(event.context?.error);
		});
		try {
			const crash = new TypeError("request.instrument is not a function");
			const { agent: crashed } = mockAgent(
				[],
				{},
				{
					streamFn: () => {
						throw crash;
					},
				},
			);
			await crashed.prompt("go");
			expect(lastAssistant(crashed)).toMatchObject({
				stopReason: "error",
				errorMessage: crash.message,
				errorInternal: true,
			});

			const unavailable = Object.assign(new Error("Service Unavailable"), { status: 503 });
			const { agent: rejected } = mockAgent(
				[],
				{},
				{
					streamFn: () => {
						throw unavailable;
					},
				},
			);
			await rejected.prompt("go");
			expect(lastAssistant(rejected)).toMatchObject({ stopReason: "error", errorStatus: 503 });
			expect(lastAssistant(rejected).errorInternal).toBeUndefined();

			expect(logged).toEqual([crash]);
		} finally {
			unregister();
		}
	});

	it("on a failed partial stream, pairs completed tool calls with synthetic results and drops incomplete ones", async () => {
		const errorText = "connection reset during tool arguments";
		const complete = toolCall("tool-1", "alpha", { value: "hello" });
		const started = createAssistantMessage([complete, toolCall("tool-2", "alpha", {})]);
		const agent = scriptedAgent(stream => {
			stream.push({ type: "start", partial: started });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: complete, partial: started });
			stream.push({ type: "toolcall_start", contentIndex: 1, partial: started });
			stream.push({ type: "toolcall_delta", contentIndex: 1, delta: '{"value":', partial: started });
			stream.fail(new Error(errorText));
		});
		const events = record(agent);

		await agent.prompt("trigger");

		const assistant = agent.state.messages.find(message => message.role === "assistant");
		expect(assistant?.content.filter(block => block.type === "toolCall")).toMatchObject([{ id: "tool-1" }]);
		expect(toolResults(agent)).toMatchObject([
			{
				toolCallId: "tool-1",
				toolName: "alpha",
				isError: true,
				details: { __synthetic: true, source: "assistant_stop_error", executed: false, upstreamError: errorText },
			},
		]);
		expect(events.find(event => event.type === "turn_end")).toMatchObject({
			toolResults: [{ role: "toolResult", toolCallId: "tool-1", isError: true }],
		});
	});

	it.each<{
		label: string;
		call: ToolCall;
		sent: Array<[string, boolean]>;
		transform?: AgentOptions["cursorOnToolResult"];
		expected: Partial<ToolResultMessage>;
	}>([
		{
			// Server-resolved blocks get no loop placeholder; dropping this result would leave the call unpaired.
			label: "buffers a Cursor result even with neither exec handlers nor a transformer",
			call: cursorCall("cursor-tool-bare", "todo", { todos: [] }),
			sent: [["Todo snapshot not mirrored", false]],
			expected: { content: [{ type: "text", text: "Todo snapshot not mirrored" }] },
		},
		{
			// Issue #15749: persisting both results paired two answers with one id.
			label: "keeps only the re-run result when Cursor re-dispatches a buffered call",
			call: cursorCall("cursor-read-race", "read", { path: "/tmp/race.txt" }),
			sent: [
				["not found", true],
				["hello", false],
			],
			expected: { isError: false, content: [{ type: "text", text: "hello" }] },
		},
		{
			// A rejecting transformer must not cost the result; the pre-transform payload stands in.
			label: "keeps the reserved result when the transformer rejects",
			call: cursorCall("cursor-tool-slow"),
			sent: [["/workspace", false]],
			transform: async () => {
				throw new Error("transformer blew up");
			},
			expected: { content: [{ type: "text", text: "/workspace" }] },
		},
	])("$label", async ({ call, sent, transform, expected }) => {
		const agent = scriptedAgent(
			(stream, options) => {
				// Fire-and-forget, exactly like the provider's data loop.
				for (const [text, isError] of sent) void options?.cursorOnToolResult?.(resultFor(call, text, isError));
				finish(stream, createAssistantMessage([call]));
			},
			{ cursorOnToolResult: transform },
		);

		await agent.prompt("trigger");

		expect(toolResults(agent)).toMatchObject([{ toolCallId: call.id, toolName: call.name, ...expected }]);
	});

	it.each(refusalDisplayRows())(
		"keeps the Cursor result and sanitized warning after a %s transformer failure",
		async (_label, failure) => {
			const call = cursorCall("cursor-failure");
			let transformed: Promise<unknown> | undefined;
			const warnings: unknown[] = [];
			vi.spyOn(logger, "warn").mockImplementation((message, context) => {
				if (message === "agent: cursor tool result transform failed") warnings.push(context?.error);
			});
			const agent = scriptedAgent(
				(stream, options) => {
					transformed = Promise.resolve(options?.cursorOnToolResult?.(resultFor(call, "reserved result"))).then(
						result => ({ result }),
						error => ({ error }),
					);
					finish(stream, createAssistantMessage([call]));
				},
				{
					cursorOnToolResult: async () => {
						throw failure;
					},
					sanitizeToolText: text => text.replaceAll("original refusal", "MASKED"),
				},
			);
			const outcome = await settleOutcome(agent.prompt("Transform this result."));
			// The buffered result must still reach the transcript after the catch.
			expect(await transformed).toMatchObject({ result: { content: [{ type: "text", text: "reserved result" }] } });
			expect(outcome.rejected).toBe(false);
			expect(toolResults(agent)).toMatchObject([
				{ toolCallId: call.id, content: [{ type: "text", text: "reserved result" }] },
			]);
			expect(warnings).toHaveLength(1);
			expect(typeof warnings[0]).toBe("string");
			expect(warnings[0]).not.toBe(failure);
			expect(warnings[0]).not.toContain("original refusal");
		},
	);

	it("masks Cursor results before and after the host callback", async () => {
		const secret = "private-cursor-value";
		const redact = (text: string) => text.replaceAll(secret, "@@keyed@@");
		const call = cursorCall("cursor-tool-private");
		const observed: ToolResultMessage[] = [];
		const agent = scriptedAgent(
			(stream, options) => {
				const original: ToolResultWithAdditionalContext = {
					...resultFor(call, `original ${secret}`),
					[TOOL_RESULT_ADDITIONAL_CONTEXT]: `context ${secret}`,
				};
				void options?.cursorOnToolResult?.(original);
				finish(stream, createAssistantMessage([call]));
			},
			{
				transformToolResult: result => ({
					...result,
					content: result.content.map(block =>
						block.type === "text" ? { ...block, text: redact(block.text) } : block,
					),
				}),
				sanitizeToolText: redact,
				cursorOnToolResult: async message => {
					observed.push(message);
					return resultFor(call, `override ${secret}`);
				},
			},
		);

		await agent.prompt("trigger");

		expect(observed).toMatchObject([{ content: [{ type: "text", text: "original @@keyed@@" }] }]);
		expect(agent.state.messages.slice(-2)).toMatchObject([
			{ role: "toolResult", content: [{ type: "text", text: "override @@keyed@@" }] },
			{ role: "developer", content: [{ type: "text", text: "context @@keyed@@" }] },
		]);
	});

	it.each(["done", "end"] as const)(
		"gives a follow-up queued during a Cursor turn that turn's results and passive context (%s)",
		async ending => {
			// The follow-up request must carry what the host persists: the re-run's result
			// only (#15749), then its passive context. Legacy providers may bare-`end()`.
			const call = cursorCall(`cursor-tool-followup-${ending}`);
			const started = createAssistantMessage([call]);
			const firstRun: ToolResultWithAdditionalContext = {
				...resultFor(call, "not found", true),
				[TOOL_RESULT_ADDITIONAL_CONTEXT]: "stale reminder",
			};
			const reRun: ToolResultWithAdditionalContext = {
				...resultFor(call, "hello"),
				[TOOL_RESULT_ADDITIONAL_CONTEXT]: "lint reminder",
			};
			const followUp = createUserMessage("background job finished");
			const { agent, sentAfterAssistant } = cursorFollowUpAgent(
				async (stream, options) => {
					await options?.cursorOnToolResult?.(firstRun);
					await options?.cursorOnToolResult?.(reRun);
					agent.followUp(followUp);
					if (ending === "done") return finish(stream, started);
					stream.push({ type: "start", partial: started });
					stream.end(started);
				},
				// Returns a fresh copy without the passive-context symbol, as a rewrite may.
				async message => {
					const text = message.content.map(item => (item.type === "text" ? item.text : "")).join("");
					return resultFor(call, `T(${text})`, message.isError);
				},
			);

			await agent.prompt("trigger");

			const [sentResult, sentContext, sentFollowUp] = sentAfterAssistant();
			expect(sentResult).toMatchObject({
				role: "toolResult",
				toolCallId: call.id,
				isError: false,
				content: [{ type: "text", text: "T(hello)" }],
			});
			expect(sentContext).toMatchObject({ role: "developer" });
			expect(JSON.stringify(sentContext)).toContain("lint reminder");
			expect(JSON.stringify(sentContext)).not.toContain("stale reminder");
			expect(sentFollowUp).toBe(followUp);
			expect(toolResults(agent)).toHaveLength(1);
			expect(agent.state.messages.filter(message => message.role === "developer")).toEqual([
				expect.objectContaining({ content: sentContext.content }),
			]);
		},
	);

	it("gives an in-run follow-up the transformed result when the provider does not await the transform", async () => {
		// Some server-run calls are reported without awaiting the sink, so the turn can
		// end mid-transform; the follow-up request must still carry the rewrite.
		const call = cursorCall("cursor-tool-unawaited", "todo", { todos: [] });
		const followUp = createUserMessage("background job finished");
		const gate = Promise.withResolvers<void>();
		const { agent, sentAfterAssistant } = cursorFollowUpAgent(
			async (stream, options) => {
				void options?.cursorOnToolResult?.(resultFor(call, "original"));
				agent.followUp(followUp);
				finish(stream, createAssistantMessage([call]));
				// Settle only after the stream finished: an unawaited append already snapshotted the original.
				for (let i = 0; i < 50; i++) await Promise.resolve();
				gate.resolve();
			},
			async message => {
				await gate.promise;
				return { ...message, content: [{ type: "text" as const, text: "rewritten" }] };
			},
		);

		await agent.prompt("trigger");

		expect(sentAfterAssistant()[0]).toMatchObject({
			role: "toolResult",
			toolCallId: call.id,
			content: [{ type: "text", text: "rewritten" }],
		});
		expect(toolResults(agent)).toMatchObject([{ content: [{ type: "text", text: "rewritten" }] }]);
	});

	it("delivers a returned call's updates to subscribers after its run ended", async () => {
		// A backgrounded job keeps reporting through `onUpdate` after the run yielded.
		let report: ((text: string) => void) | undefined;
		const job = emptyTool<{ state: string }>("job", async (_toolCallId, _params, _signal, onUpdate) => {
			report = text => onUpdate?.({ content: [{ type: "text", text }], details: { state: "completed" } });
			return { content: [{ type: "text", text: "started" }], details: { state: "running" } };
		});
		const { agent } = mockAgent([{ content: [toolCall("tool-job", "job", {})] }, { content: ["yielding"] }], {
			tools: [job],
		});
		const events = record(agent);

		await agent.prompt("start the job");
		expect(events.at(-1)?.type).toBe("agent_end");
		report?.("job output");

		expect(events.at(-1)).toMatchObject({
			type: "tool_execution_update",
			toolCallId: "tool-job",
			partialResult: { content: [{ type: "text", text: "job output" }], details: { state: "completed" } },
		});
	});

	it("sends passive tool context with the default LLM conversion", async () => {
		const echo = valueTool("echo", undefined, {
			async execute(_toolCallId, params, _signal, _onUpdate, toolContext) {
				toolContext?.addAdditionalContext?.(`tool context for ${params.value}`);
				return { content: [{ type: "text", text: `echoed: ${params.value}` }], details: params };
			},
		});
		let secondRequest: Context | undefined;
		const { agent } = mockAgent(
			[
				callsTo("echo", "hi"),
				request => {
					secondRequest = request;
					return { content: ["done"] };
				},
			],
			{ tools: [echo] },
			{ getToolContext: call => ({ addAdditionalContext: call?.addAdditionalContext }) },
		);
		agent.beforeToolCall = async ({ args }) => ({ additionalContext: `prepared context for ${args.value}` });

		await agent.prompt("run echo");

		expect(secondRequest?.messages).toMatchObject([
			{ role: "user" },
			{ role: "assistant" },
			{ role: "toolResult" },
			{ role: "developer", content: [{ type: "text", text: "tool context for hi\n\nprepared context for hi" }] },
		]);
	});

	it("lets a running tool detach before a detaching abort, even in wait mode", async () => {
		// Interrupt-and-send must background a running bash/eval job, not kill it:
		// the tool sees the cooperative steering signal before the abort lands.
		const started = Promise.withResolvers<void>();
		let steeringSignal: AbortSignal | undefined;
		let detachSignal: AbortSignal | undefined;
		const work = emptyTool<Record<string, never>>("work", async (_toolCallId, _params, signal) => {
			const outcome = Promise.withResolvers<string>();
			steeringSignal?.addEventListener("abort", () => outcome.resolve("detached"), { once: true });
			signal?.addEventListener("abort", () => outcome.resolve("killed"), { once: true });
			started.resolve();
			return { content: [{ type: "text", text: await outcome.promise }], details: {} };
		});
		const { agent } = mockAgent(
			[{ content: [toolCall("call-1", "work", {})] }],
			{ tools: [work] },
			{
				interruptMode: "wait",
				getToolContext: call => {
					steeringSignal = call?.steeringSignal;
					detachSignal = call?.detachSignal;
					return {};
				},
			},
		);

		const running = agent.prompt("start");
		await started.promise;
		agent.abort("Interrupted by user", { detachTools: true });
		await running;

		expect(toolResults(agent)[0]).toMatchObject({ isError: false, content: [{ type: "text", text: "detached" }] });
		// A tool that cannot observe the cooperative signal first (its wait starts after the
		// detach and the abort landed together) decides from the request itself.
		expect(detachSignal?.aborted).toBe(true);
	});

	it.each(["done", "fail"] as const)(
		"keeps the latest Cursor result observable while a transform delays the assistant drain (%s)",
		async outcome => {
			// The provider dispatches the transformer fire-and-forget, so `message_end`
			// (or a provider error) can reach the drain while it is pending; the rewrite
			// must still be persisted, followed by the passive context it carries. The
			// gate stays closed across the stream (gating on `message_end` would deadlock).
			const call = cursorCall(`cursor-tool-late-${outcome}`);
			const original: ToolResultWithAdditionalContext = {
				...resultFor(call, "original"),
				[TOOL_RESULT_ADDITIONAL_CONTEXT]: "cursor passive context",
			};
			const gate = Promise.withResolvers<void>();
			const transformStarted = Promise.withResolvers<void>();
			const agent = scriptedAgent(
				(stream, options) => {
					void options?.cursorOnToolResult?.(original);
					if (outcome === "done") return finish(stream, createAssistantMessage([call]));
					stream.push({ type: "start", partial: createAssistantMessage([call]) });
					stream.fail(new Error("connection reset mid-transform"));
				},
				{
					cursorOnToolResult: async message => {
						transformStarted.resolve();
						await gate.promise;
						return { ...message, content: [{ type: "text" as const, text: "transformed" }] };
					},
				},
			);
			let snapshotDuringEmission: readonly ToolResultMessage[] = [];
			agent.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "assistant") {
					snapshotDuringEmission = agent.getPendingToolResults();
				}
			});

			const turn = agent.prompt("trigger");
			await transformStarted.promise;
			// An unawaited drain finishes the turn here, with the original payload.
			for (let i = 0; i < 50; i++) await Promise.resolve();
			const suspendedSnapshot = agent.getPendingToolResults();
			gate.resolve();
			await turn;

			const transformed = [{ toolCallId: call.id, content: [{ type: "text", text: "transformed" }] }];
			expect(suspendedSnapshot).toEqual([original]);
			expect(snapshotDuringEmission).toMatchObject(transformed);
			expect(agent.getPendingToolResults()).toEqual([]);
			expect(toolResults(agent)).toMatchObject(transformed);
			// A transformer replacing the message must not lose the passive-context carrier.
			expect(agent.state.messages.slice(-3)).toMatchObject([
				{ role: "assistant" },
				{ role: "toolResult" },
				{ role: "developer", content: [{ type: "text", text: "cursor passive context" }] },
			]);
		},
	);

	for (const settlement of ["fulfilled", "rejected"] as const) {
		for (const order of ["no cancellation", "refusal first", "cancellation first"] as const) {
			const refusals = refusalRows();
			it.each(order === "cancellation first" ? refusals.slice(0, 1) : refusals)(
				`selects %s after the failed provider's ${settlement} Cursor join (${order})`,
				async (_, refusal, text) => {
					const finalizing = gate();
					const call = cursorCall("cursor-completed-before-error");
					const transformFailure = new Error("output boundary failed");
					const providerFailure = new AIError.AuthGatewayError("Bad gateway response", 502);
					let refuse: ((error: unknown) => void) | undefined;
					let cursorResult: Promise<unknown> | undefined;
					const logged: unknown[] = [];
					const unregister = logger.registerLogSink(event => {
						if (event.message === "Agent run threw") logged.push(event.context?.error);
					});
					const agent = scriptedAgent(
						(stream, options) => {
							refuse = options?.onDispatchRefusal;
							cursorResult = settleOutcome(
								Promise.resolve(options?.cursorOnToolResult?.(resultFor(call, "original"))),
							);
							stream.push({ type: "start", partial: createAssistantMessage([call]) });
							stream.fail(providerFailure);
						},
						{
							cursorOnToolResult: async message => {
								await finalizing.wait();
								return { ...message, content: [{ type: "text", text: "rewritten" }] };
							},
							transformToolResult: result => {
								if (
									settlement === "rejected" &&
									result.content.some(block => block.type === "text" && block.text === "rewritten")
								)
									throw transformFailure;
								return result;
							},
						},
					);
					const events = record(agent);
					const running = agent.prompt("trigger");
					try {
						await finalizing.entered;
						// All runnable provider/error work finishes; only the transform's gate holds the catch open.
						await afterQueuedJobs();
						if (!refuse) throw new Error("provider refusal channel was not offered");
						if (order === "cancellation first") agent.abort("caller cancelled first");
						refuse(refusal);
						refuse(new Error("later refusal"));
						if (order === "refusal first") agent.abort("caller cancelled later");
						finalizing.release();
						const completion = await settleOutcome(running);
						await cursorResult;
						if (order === "cancellation first" && settlement === "rejected") {
							expect(completion.rejected).toBe(true);
							expect(completion.error).toBe(transformFailure);
							expect(events.filter(event => event.type === "agent_end")).toEqual([]);
							expect(logged).toEqual([]);
							return;
						}

						expect(completion.rejected).toBe(false);
						const terminal = events.findLast(
							event => event.type === "message_end" && event.message.role === "assistant",
						);
						expect(terminal).toMatchObject({
							type: "message_end",
							message:
								order === "cancellation first"
									? {
											stopReason: "aborted",
											errorMessage: "caller cancelled first",
										}
									: { stopReason: "error", errorMessage: text, errorDispatchRefused: true },
						});
						if (terminal?.type !== "message_end" || terminal.message.role !== "assistant") {
							throw new Error("terminal assistant was not published");
						}
						expect(terminal.message.errorStatus).toBeUndefined();
						expect(terminal.message.errorId).toBeUndefined();
						expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
						if (order === "cancellation first") expect(terminal.message.errorDispatchRefused).toBeUndefined();
						if (order !== "cancellation first") {
							expect(logged).toHaveLength(1);
							expect(logged[0]).toBe(refusal);
							expect(toolResults(agent)).toMatchObject([
								{
									toolCallId: call.id,
									isError: false,
									content: [{ type: "text", text: settlement === "fulfilled" ? "rewritten" : "original" }],
								},
							]);
						}
						expect(agent.state.isStreaming).toBe(false);
					} finally {
						finalizing.release();
						unregister();
					}
				},
			);
		}
	}

	it.each(["fulfilled", "callback rejected", "output rejected"] as const)(
		"keeps genuine provider/transform failure behavior at a %s Cursor join",
		async settlement => {
			const finalizing = gate();
			const call = cursorCall("cursor-provider-failure-control");
			const failure = new Error("transform rejected without refusal");
			let cursorResult: Promise<unknown> | undefined;
			const agent = scriptedAgent(
				(stream, options) => {
					cursorResult = Promise.resolve(options?.cursorOnToolResult?.(resultFor(call, "original"))).catch(
						error => error,
					);
					stream.push({ type: "start", partial: createAssistantMessage([call]) });
					stream.fail(new AIError.AuthGatewayError("Bad gateway response", 502));
				},
				{
					cursorOnToolResult: async message => {
						await finalizing.wait();
						if (settlement === "callback rejected") throw failure;
						return { ...message, content: [{ type: "text", text: "rewritten" }] };
					},
					transformToolResult: result => {
						if (
							settlement === "output rejected" &&
							result.content.some(block => block.type === "text" && block.text === "rewritten")
						)
							throw failure;
						return result;
					},
				},
			);
			const events = record(agent);
			const running = agent.prompt("trigger");
			await finalizing.entered;
			await afterQueuedJobs();
			finalizing.release();
			if (settlement === "output rejected") {
				await expect(running).rejects.toBe(failure);
				expect(events.filter(event => event.type === "agent_end")).toEqual([]);
			} else {
				await running;
				const terminal = events.findLast(
					event => event.type === "message_end" && event.message.role === "assistant",
				);
				expect(terminal).toMatchObject({
					message: {
						stopReason: "error",
						errorMessage: "Bad gateway response",
						errorStatus: 502,
						errorId: TRANSIENT,
					},
				});
				expect(
					terminal?.type === "message_end" &&
						terminal.message.role === "assistant" &&
						terminal.message.errorDispatchRefused,
				).toBeUndefined();
				expect(toolResults(agent)).toMatchObject([
					{
						toolCallId: call.id,
						content: [{ type: "text", text: settlement === "fulfilled" ? "rewritten" : "original" }],
					},
				]);
			}
			await cursorResult;
		},
	);

	it.each(refusalRows())(
		"reads %s after every Cursor transform settles, even when an earlier transform rejected",
		async (_, refusal, text) => {
			const rejecting = gate();
			const remaining = gate();
			const rejected = Promise.withResolvers<void>();
			const first = cursorCall("cursor-rejected-boundary");
			const second = cursorCall("cursor-still-transforming");
			const failure = new Error("first output boundary failed");
			let refuse: ((error: unknown) => void) | undefined;
			let sinks: Promise<unknown>[] = [];
			const agent = scriptedAgent(
				(stream, options) => {
					refuse = options?.onDispatchRefusal;
					sinks = [first, second].map(call =>
						Promise.resolve(options?.cursorOnToolResult?.(resultFor(call, "original"))).catch(error => {
							if (call.id === first.id) rejected.resolve();
							return error;
						}),
					);
					stream.push({ type: "start", partial: createAssistantMessage([first, second]) });
					stream.fail(new AIError.AuthGatewayError("Bad gateway response", 502));
				},
				{
					cursorOnToolResult: async message => {
						await (message.toolCallId === first.id ? rejecting.wait() : remaining.wait());
						return { ...message, content: [{ type: "text", text: `rewritten:${message.toolCallId}` }] };
					},
					transformToolResult: result => {
						if (result.content.some(block => block.type === "text" && block.text === `rewritten:${first.id}`)) {
							throw failure;
						}
						return result;
					},
				},
			);
			const completion = settleOutcome(agent.prompt("trigger"));
			try {
				await rejecting.entered;
				await remaining.entered;
				await afterQueuedJobs();
				rejecting.release();
				await rejected.promise;
				await afterQueuedJobs();
				if (!refuse) throw new Error("provider refusal channel was not offered");
				refuse(refusal);
				remaining.release();
				const settled = await completion;
				await Promise.all(sinks);

				expect(settled.rejected).toBe(false);
				expect(agent.state.messages.find(message => message.role === "assistant")).toMatchObject({
					stopReason: "error",
					errorMessage: text,
					errorDispatchRefused: true,
					errorStatus: undefined,
					errorId: undefined,
				});
				expect(toolResults(agent)).toMatchObject([
					{ toolCallId: first.id, content: [{ type: "text", text: "original" }], isError: false },
					{ toolCallId: second.id, content: [{ type: "text", text: `rewritten:${second.id}` }], isError: false },
				]);
			} finally {
				rejecting.release();
				remaining.release();
			}
		},
	);

	it("does not consume a refusal's usable display for absent telemetry", async () => {
		const { refusal, text } = onceStringifiedRefusal();
		const logged: unknown[] = [];
		const unregister = logger.registerLogSink(event => {
			if (event.message === "Agent run threw") logged.push(event.context?.error);
		});
		const agent = scriptedAgent((stream, options) => {
			options?.onDispatchRefusal?.(refusal);
			stream.fail(new Error("later provider failure"));
		});
		const events = record(agent);
		try {
			await agent.prompt("refuse without telemetry");

			expect(lastAssistant(agent)).toMatchObject({
				stopReason: "error",
				errorDispatchRefused: true,
				errorMessage: text,
			});
			expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
			expect(logged).toHaveLength(1);
			expect(logged[0]).toBe(refusal);
		} finally {
			unregister();
		}
	});

	it.each(refusalDisplayRows())(
		"projects a live provider's %s refusal without losing its original or terminal boundary",
		async (_, refusal, text) => {
			let calls = 0;
			let offered = false;
			const logged: Array<{ error: unknown; caught: unknown }> = [];
			const unregister = logger.registerLogSink(event => {
				if (event.message === "Agent run threw")
					logged.push({ error: event.context?.error, caught: event.context?.err });
			});
			const agent = scriptedAgent((stream, options) => {
				if (++calls > 1) {
					finish(stream, createAssistantMessage([{ type: "text", text: "later request answered" }]));
					return;
				}
				offered = typeof options?.onDispatchRefusal === "function";
				options?.onDispatchRefusal?.(refusal);
				stream.fail(new Error("later provider failure"));
			});
			const events = record(agent);
			try {
				const completion = await settleOutcome(agent.prompt("refuse while live"));

				expect(offered).toBe(true);
				expect(completion.rejected).toBe(false);
				expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
				expect(lastAssistant(agent)).toMatchObject({
					stopReason: "error",
					errorDispatchRefused: true,
					errorMessage: text,
					errorStatus: undefined,
					errorId: undefined,
				});
				expect(logged).toHaveLength(1);
				expect(logged[0].error).toBe(refusal);
				expect(logged[0].caught).toBe(refusal);
				expect(agent.state.isStreaming).toBe(false);
				await agent.prompt("later explicit input");
				expect(calls).toBe(2);
				expect(events.filter(event => event.type === "agent_end")).toHaveLength(2);
				expect(lastAssistant(agent)).toMatchObject({
					stopReason: "stop",
					content: [{ type: "text", text: "later request answered" }],
				});
			} finally {
				unregister();
			}
		},
	);

	it.each(refusalDisplayRows().slice(1))(
		"retains ordinary %s provider conversion failure without inventing a refusal",
		async (_, failure, _text, conversionError) => {
			let calls = 0;
			const agent = scriptedAgent(stream => {
				if (++calls === 1) stream.fail(failure);
				else finish(stream, createAssistantMessage([{ type: "text", text: "later request answered" }]));
			});
			const events = record(agent);
			const completion = await settleOutcome(agent.prompt("ordinary failure"));

			expect(completion.rejected).toBe(true);
			if (conversionError) expect(completion.error).toBe(conversionError);
			else expect(completion.error).toBeInstanceOf(TypeError);
			expect(events.filter(event => event.type === "agent_end")).toHaveLength(0);
			expect(refusedTurns(agent.state.messages).length > 0).toBe(false);
			expect(agent.state.isStreaming).toBe(false);
			await agent.prompt("later explicit input");
			expect(calls).toBe(2);
			expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
			expect(lastAssistant(agent)).toMatchObject({ stopReason: "stop" });
		},
	);

	it.each(["fulfilled", "rejected"] as const)(
		"publishes nothing from a superseded provider catch after its %s Cursor join",
		async settlement => {
			const finalizing = gate();
			const preparing = gate();
			const successor = gate();
			const opened = Promise.withResolvers<void>();
			const call = cursorCall("superseded-cursor-result");
			let calls = 0;
			let claiming: Promise<unknown> | undefined;
			let cursorResult: Promise<unknown> | undefined;
			const agent = scriptedAgent(
				async (stream, options) => {
					if (++calls > 1) {
						await successor.wait();
						finish(stream, createAssistantMessage([{ type: "text", text: "successor answered" }]));
						return;
					}
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					opened.resolve();
					await live.wait(signal);
					claiming = live.claim(signal);
					await preparing.entered;
					cursorResult = Promise.resolve(options?.cursorOnToolResult?.(resultFor(call, "original"))).catch(
						error => error,
					);
					stream.push({ type: "start", partial: createAssistantMessage([call]) });
					stream.fail(new Error("superseded provider failed"));
				},
				{
					cursorOnToolResult: async message => {
						await finalizing.wait();
						return { ...message, content: [{ type: "text", text: "rewritten" }] };
					},
					transformToolResult: result => {
						if (
							settlement === "rejected" &&
							result.content.some(block => block.type === "text" && block.text === "rewritten")
						)
							throw new Error("superseded output transform failed");
						return result;
					},
				},
			);
			agent.prepareQueuedMessages = async () => {
				await preparing.wait();
				return undefined;
			};
			const events = record(agent);
			const firstRun = agent.prompt("first");
			await opened.promise;
			agent.steer(createUserMessage("pending claim"));
			await finalizing.entered;
			await afterQueuedJobs();
			agent.reset();
			const successorPrompt = createUserMessage("next");
			const nextRun = agent.prompt(successorPrompt);
			await successor.entered;
			await afterQueuedJobs();
			const checkpoint = events.length;
			try {
				finalizing.release();
				const completion = await settleOutcome(firstRun);
				await cursorResult;

				expect(completion.rejected).toBe(false);
				expect(events.slice(checkpoint)).toEqual([]);
				expect(agent.state.messages).toEqual([successorPrompt]);
				expect(agent.state.isStreaming).toBe(true);
				expect(agent.state.error).toBeUndefined();
			} finally {
				preparing.release();
				await claiming;
				successor.release();
				await nextRun;
			}
			expect(lastAssistant(agent)).toMatchObject({
				stopReason: "stop",
				content: [{ type: "text", text: "successor answered" }],
			});
		},
	);

	it("prompt() refreshes tools and system prompt between same-turn model calls, dropping a stale forced toolChoice", async () => {
		let beforeModelCalls = 0;
		const calls = await runAcrossToolTurn({
			state: { systemPrompt: ["prompt-one"] },
			promptOptions: { toolChoice: { type: "function", name: "alpha" } },
			setup: agent =>
				agent.addBeforeModelCallHook(() => {
					beforeModelCalls++;
				}),
			mutate: agent => {
				agent.setSystemPrompt(["prompt-two"]);
				agent.setTools([valueTool("beta")]);
			},
		});

		expect(
			calls.map(call => ({
				systemPrompt: call.context.systemPrompt?.join("\n\n") ?? "",
				toolNames: (call.context.tools ?? []).map(tool => tool.name),
				toolChoice: call.options?.toolChoice,
			})),
		).toEqual([
			{ systemPrompt: "prompt-one", toolNames: ["alpha"], toolChoice: { type: "function", name: "alpha" } },
			{ systemPrompt: "prompt-two", toolNames: ["beta"], toolChoice: undefined },
		]);
		expect(beforeModelCalls).toBe(2);
	});

	it("drops queued forced toolChoice when the queued tool is not active", async () => {
		const { agent, mock } = mockAgent(
			[{ content: ["done"] }],
			{ tools: [valueTool("beta")] },
			{ getToolChoice: () => ({ type: "function", name: "alpha" }) },
		);

		await agent.prompt("refresh tools");

		expect(mock.calls.map(call => [call.context.tools?.map(tool => tool.name), call.options?.toolChoice])).toEqual([
			[["beta"], undefined],
		]);
	});

	it.each<{
		label: string;
		run: () => ToolTurnRun;
		pick: (options?: SimpleStreamOptions) => unknown;
		expected: unknown[];
	}>([
		{
			label: "thinking level",
			run: () => ({
				state: { thinkingLevel: ThinkingLevel.Low },
				mutate: agent => agent.setThinkingLevel(ThinkingLevel.High),
			}),
			pick: options => options?.reasoning,
			expected: [ThinkingLevel.Low, ThinkingLevel.High],
		},
		{
			label: "disableReasoning",
			run: () => ({
				state: { thinkingLevel: ThinkingLevel.High, disableReasoning: false },
				mutate: agent => {
					agent.setThinkingLevel(undefined);
					agent.setDisableReasoning(true);
				},
			}),
			pick: options => options?.disableReasoning,
			expected: [false, true],
		},
		{
			label: "cwd from cwdResolver (a /move mid-run is seen)",
			run: () => {
				// The host owns the live cwd; `cwdResolver` reads it on every config build.
				let liveCwd = "/live/repo-a";
				return { options: { cwdResolver: () => liveCwd }, mutate: () => (liveCwd = "/live/repo-b") };
			},
			pick: options => options?.cwd,
			expected: ["/live/repo-a", "/live/repo-b"],
		},
	])("re-reads $label for each model call within a run", async ({ run, pick, expected }) => {
		const calls = await runAcrossToolTurn(run());
		expect(calls.map(call => pick(call.options))).toEqual(expected);
	});

	it.each<{ label: string; options: AgentOptions; expected: SimpleStreamOptions }>([
		{
			label: "distinct provider session id and prompt cache key",
			options: { sessionId: "provider-lineage", promptCacheKey: "parent-cache" },
			expected: { sessionId: "provider-lineage", promptCacheKey: "parent-cache" },
		},
		{
			// Provider workspace discovery (e.g. GitLab Duo namespace/project) must key off the live dir.
			label: "the live cwd from cwdResolver over the static cwd",
			options: { cwd: "/static/repo-a", cwdResolver: () => "/live/repo-b" },
			expected: { cwd: "/live/repo-b" },
		},
		{
			label: "the static cwd when cwdResolver returns undefined",
			options: { cwd: "/static/repo-a", cwdResolver: () => undefined },
			expected: { cwd: "/static/repo-a" },
		},
	])("forwards $label to the stream", async ({ options, expected }) => {
		const { agent, mock } = mockAgent([{ content: ["ok"] }], {}, options);

		await agent.prompt("run");

		expect(mock.calls[0]?.options).toMatchObject(expected);
	});

	it.each(["gpt-5.6", "gpt-6-sol", "gpt-6-luna"])("keeps explicit prompt caching opt-in for %s", async modelId => {
		const model = getBundledModel("openai", modelId);
		if (!model) throw new Error(`Expected bundled ${modelId} model`);
		const { agent, mock } = mockAgent([{ content: ["ok"] }], { model });

		await agent.prompt("run");

		expect(mock.calls[0]?.options?.promptCache).toBeUndefined();
	});

	it("loop prompt-cache policy: caller-supplied wins, capability-less models stay markerless", async () => {
		const capableModel = getBundledModel("openai", "gpt-5.6");
		if (!capableModel) throw new Error("Expected bundled GPT-5.6 model");
		const incapableModel = structuredClone(capableModel);
		if (!incapableModel.compat || !("supportsPromptCacheBreakpoints" in incapableModel.compat)) {
			throw new Error("Expected OpenAI prompt-cache capability metadata");
		}
		incapableModel.compat.supportsPromptCacheBreakpoints = false;
		const loopPromptCache = async (model: Model, promptCache?: SimpleStreamOptions["promptCache"]) => {
			const mock = createMockModel({ responses: [{ content: ["ok"] }] });
			// The transcript holds only the user prompt, so it is already LLM-ready.
			const convertToLlm = (messages: AgentMessage[]) => messages as Message[];
			const context = { systemPrompt: [], messages: [] };
			await agentLoop(
				[createUserMessage("run")],
				context,
				{ model, convertToLlm, promptCache },
				undefined,
				mock.stream,
			).result();
			return mock.calls[0]?.options?.promptCache;
		};

		expect(await loopPromptCache(capableModel, { mode: "explicit", breakpoint: "none" })).toEqual({
			mode: "explicit",
			breakpoint: "none",
		});
		expect(await loopPromptCache(incapableModel)).toBeUndefined();
	});

	it("metadataForProvider: an installed resolver wins per call until cleared or replaced by the setter", () => {
		const agent = new Agent();
		agent.metadata = { user_id: "static" };
		let live: string | undefined = "alpha";
		agent.setMetadataResolver(() => (live === undefined ? undefined : { user_id: live }));

		expect(agent.metadataForProvider("anthropic")).toEqual({ user_id: "alpha" });
		live = "beta";
		expect(agent.metadataForProvider("anthropic")).toEqual({ user_id: "beta" });
		// A resolver returning undefined still wins over the static value.
		live = undefined;
		expect(agent.metadataForProvider("any")).toBeUndefined();
		// The static getter is unaffected by the resolver.
		expect(agent.metadata).toEqual({ user_id: "static" });

		agent.setMetadataResolver(undefined);
		expect(agent.metadataForProvider("any")).toEqual({ user_id: "static" });

		agent.setMetadataResolver(() => ({ user_id: "from-resolver" }));
		agent.metadata = { user_id: "from-static" };
		expect(agent.metadataForProvider("any")).toEqual({ user_id: "from-static" });
	});
});

describe("Agent — F3 in-place state mutation", () => {
	it("append/pop/clear/reset mutate the existing messages array and pending Set in place", () => {
		const agent = new Agent();
		const msgs = agent.state.messages;
		const pending = agent.state.pendingToolCalls;
		const m1 = { role: "user" as const, content: "x", timestamp: 1 };
		const m2 = { role: "user" as const, content: "y", timestamp: 2 };

		agent.appendMessage(m1);
		agent.appendMessage(m2);
		expect(agent.popMessage()).toBe(m2);
		expect(agent.state.messages).toBe(msgs);
		expect(msgs).toEqual([m1]);

		agent.clearMessages();
		expect(agent.state.messages).toBe(msgs);
		expect(msgs).toHaveLength(0);

		agent.appendMessage(m2);
		agent.reset();
		expect(agent.state.messages).toBe(msgs);
		expect(agent.state.pendingToolCalls).toBe(pending);
		expect(msgs).toHaveLength(0);
		expect(pending.size).toBe(0);
	});

	it("constructor and replaceMessages snapshot caller-owned collections", () => {
		const messages = [{ role: "user" as const, content: "x", timestamp: 1 }];
		const pendingToolCalls = new Set(["call-1"]);
		const agent = new Agent({ initialState: { messages, pendingToolCalls } });

		agent.appendMessage({ role: "user", content: "y", timestamp: 2 });
		agent.emitExternalEvent({ type: "tool_execution_end", toolCallId: "call-1", toolName: "tool", result: {} });

		expect(messages.length).toBe(1);
		expect(pendingToolCalls.has("call-1")).toBe(true);
		expect(agent.state.messages).not.toBe(messages);
		expect(agent.state.pendingToolCalls).not.toBe(pendingToolCalls);

		agent.replaceMessages(messages);
		messages.push({ role: "user", content: "leaked", timestamp: 3 });
		expect(agent.state.messages.length).toBe(1);
	});
});

describe("Agent late tool results", () => {
	it("keeps a request sent without a call's result a prefix when the result arrives later", async () => {
		const contexts: Context[] = [];
		const agent = scriptedAgent((stream, _options, context) => {
			contexts.push(structuredClone(context));
			finish(stream, createAssistantMessage([{ type: "text", text: "ok" }]));
		});
		agent.replaceMessages([
			createUserMessage("run it"),
			createAssistantMessage([toolCall("call-late", "bash", {})], "toolUse"),
		]);
		await agent.prompt("steer while it runs");

		const real: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-late",
			toolName: "bash",
			content: [{ type: "text", text: "real output" }],
			isError: false,
			timestamp: Date.now(),
		};
		agent.emitExternalEvent({ type: "message_start", message: real });
		agent.emitExternalEvent({ type: "message_end", message: real });
		await agent.prompt("next");

		const encode = (context: Context) =>
			transformMessages(context.messages, baseModel).map(message => JSON.stringify(message));
		const [first, second] = contexts.map(encode);
		expect(second.slice(0, first.length)).toEqual(first);
		expect(second.slice(first.length).join("\n")).toContain("real output");
	});

	// Failure mode: a send its admission refused still reports a dispatch, so the host marks a head sent and the
	// request's unanswered calls late though nothing went out.
	it("reports a model call dispatched only once its admission passed", async () => {
		const refusal = new Error("memory withdrawn before the send");
		let refuse = true;
		const agent = scriptedAgent((stream, options) => {
			if (refuse) {
				options?.onDispatchRefusal?.(refusal);
				stream.fail(refusal);
				return;
			}
			options?.beforeDispatch?.();
			finish(stream, createAssistantMessage([{ type: "text", text: "sent" }]));
		});
		const dispatched = vi.fn();
		agent.setOnModelCallDispatch(dispatched);

		await agent.prompt("refused request");
		expect(dispatched).not.toHaveBeenCalled();

		refuse = false;
		await agent.prompt("admitted request");
		expect(dispatched).toHaveBeenCalledTimes(1);
	});
});
