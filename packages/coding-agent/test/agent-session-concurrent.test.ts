/**
 * Tests for AgentSession concurrent prompt guard.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	AgentBusyError,
	type AgentMessage,
	type AgentOptions,
	type AgentState,
	type AgentTool,
	type StreamFn,
} from "@oh-my-pi/pi-agent-core";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	type Message,
	type SimpleStreamOptions,
	streamSimple,
	type ToolCall,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai";
import {
	accumulateToolCallArgumentsDelta,
	finalizeToolCallArgumentsDone,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import {
	createMockModel,
	type MockModel,
	type MockModelOptions,
	registerMockApi,
} from "@oh-my-pi/pi-ai/providers/mock";
import { kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import type { TtsrSettings } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import {
	convertToLlm,
	isUserInterruptAbort,
	shouldRenderAbortReason,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { refusingAdmission } from "../../ai/test/helpers/refusing-admission";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
// A bundled Harmony-mitigation target, so a leak marker takes the abort_retry path.
const CODEX = getBundledModel("openai-codex", "gpt-5.6-sol")!;
const UNWRAP = "let val = result.unwrap(";
const UNWRAP_CALL = 'let val = result.unwrap("oops")';
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// AgentSession schedules TTSR retry and context-promotion continuations through
// `scheduler.wait(delayMs, { signal })` with blind 50ms/100ms settle delays. Collapse
// them to one macrotask hop while keeping real abort-signal semantics.
const originalSchedulerWait = scheduler.wait.bind(scheduler);

let sharedDir: string;
let sharedAuthStorage: AuthStorage;
let sharedModelRegistry: ModelRegistry;
let session: AgentSession | undefined;
let tempDir: string;

beforeAll(async () => {
	sharedDir = path.join(os.tmpdir(), `pi-concurrent-shared-${Snowflake.next()}`);
	fs.mkdirSync(sharedDir, { recursive: true });
	sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
	sharedAuthStorage.keys.setRuntime("openai-codex", "test-key");
	sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"));
});

afterAll(() => {
	sharedAuthStorage.close();
	removeSyncWithRetries(sharedDir);
});

beforeEach(() => {
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
	tempDir = path.join(os.tmpdir(), `pi-concurrent-test-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	removeSyncWithRetries(tempDir);
	vi.restoreAllMocks();
	AsyncJobManager.resetForTests();
});

function start(config: Partial<AgentSessionConfig> & Pick<AgentSessionConfig, "agent">): AgentSession {
	session = new AgentSession({
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: sharedModelRegistry,
		...config,
	});
	return session;
}

/** The person's typed prompt: outside input, which after an accepted refusal starts a run and carries held input. */
async function run(s: AgentSession, text = "First message"): Promise<void> {
	await s.prompt(text, { origin: "outside" });
	await s.waitForIdle();
}

function makeAgent(streamFn: AgentOptions["streamFn"], tools: AgentState["tools"], model = MODEL, extra = {}): Agent {
	return new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools },
		streamFn,
		convertToLlm,
		...extra,
	});
}

const doneModel = (options: MockModelOptions = {}): MockModel =>
	createMockModel({ handler: () => ({ content: ["Done"] }), ...options });

const toolThenDone = (name: string, args: Record<string, unknown>): MockModel =>
	doneModel({ responses: [{ content: [{ type: "toolCall", name, arguments: args }] }] });

const mockAgent = (mock: MockModel, tools: AgentState["tools"] = [], extra = {}): Agent =>
	makeAgent(mock.stream, tools, MODEL, extra);

const yoloContext = {
	getToolContext: () =>
		({ settings: Settings.isolated({ "tools.approvalMode": "yolo" }), autoApprove: true }) as never,
};
const yoloSession = (): Partial<AgentSessionConfig> => ({
	settings: Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" }),
	autoApprove: true,
});

type Turn = (
	stream: AssistantMessageEventStream,
	signal: AbortSignal | undefined,
	context: Context,
	options?: SimpleStreamOptions,
) => void;

/** Agent whose Nth model request plays `turns[N]` (the last turn repeats). */
function scriptedAgent(
	turns: Turn[],
	{ tools = [], model = MODEL, Stream = AssistantMessageEventStream } = {} as {
		tools?: AgentState["tools"];
		model?: typeof MODEL;
		Stream?: typeof AssistantMessageEventStream;
	},
): { agent: Agent; calls: { count: number } } {
	const calls = { count: 0 };
	const agent = makeAgent(
		(_model, context, options) => {
			const turn = turns[Math.min(calls.count++, turns.length - 1)]!;
			const stream = new Stream();
			queueMicrotask(() => turn(stream, options?.signal, context, options));
			return stream;
		},
		tools,
		model,
	);
	return { agent, calls };
}

function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason,
		timestamp: Date.now(),
		...extra,
	};
}

const msg = (text: string, stopReason: "stop" | "aborted" = "stop"): AssistantMessage =>
	assistant([{ type: "text", text }], stopReason);

const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

function onAbort(stream: AssistantMessageEventStream, signal: AbortSignal | undefined, error: AssistantMessage): void {
	signal?.addEventListener("abort", () => stream.push({ type: "error", reason: "aborted", error }), { once: true });
}

function finish(onStart?: () => void): Turn {
	return stream => {
		const message = msg("ok");
		stream.push({ type: "start", partial: message });
		onStart?.();
		stream.push({ type: "done", reason: "stop", message });
	};
}

/** A side stream that records each side request and answers it: a side call is counted, and none reaches a provider. */
function recordedSideStream(): { sideStreamFn: StreamFn; requests: Context[] } {
	const requests: Context[] = [];
	const sideStreamFn: StreamFn = (_model, context) => {
		requests.push(context);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => finish()(stream, undefined, context));
		return stream;
	};
	return { sideStreamFn, requests };
}

/** Streams a TTSR-matching text delta and ends only when aborted. */
const abortableUnwrap: Turn = (stream, signal) => {
	stream.push({ type: "start", partial: msg("") });
	stream.push({ type: "text_delta", contentIndex: 0, delta: UNWRAP, partial: msg(UNWRAP) });
	onAbort(stream, signal, msg(UNWRAP, "aborted"));
};

function toolCallTurn(calls: ToolCall[], { delta, done = true } = {} as { delta?: string; done?: boolean }): Turn {
	return (stream, signal) => {
		const partial = assistant([...calls], "toolUse");
		onAbort(stream, signal, assistant([...calls], "aborted"));
		stream.push({ type: "start", partial });
		calls.forEach((toolCall, contentIndex) => {
			stream.push({ type: "toolcall_start", contentIndex, partial });
			if (delta) stream.push({ type: "toolcall_delta", contentIndex, delta, partial });
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
		});
		if (done) stream.push({ type: "done", reason: "toolUse", message: partial });
	};
}

function makeTool(name: string, text: string, onRun: () => unknown = () => {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: type({}),
		execute: async () => {
			await onRun();
			return { content: [{ type: "text" as const, text }] };
		},
	};
}

const writeParams = type({ path: "string", content: "string" });
function writeTool(persist = true): AgentTool<typeof writeParams> {
	return {
		name: "write",
		label: "Write",
		description: "Write a file",
		parameters: writeParams,
		matcherDigest: args =>
			args && typeof args === "object" && "content" in args && typeof args.content === "string"
				? args.content
				: undefined,
		execute: async (_id, args) => {
			if (persist) await Bun.write(args.path, args.content);
			return { content: [{ type: "text", text: "Written" }] };
		},
	};
}

function makeRule(name: string, content: string, extra: Partial<Rule>): Rule {
	const rulePath = `/tmp/${name}.md`;
	return {
		name,
		path: rulePath,
		content,
		_source: { provider: "test", providerName: "test", path: rulePath, level: "project" },
		...extra,
	};
}

const testRule = makeRule("no-unwrap", "Do not use .unwrap()", { condition: ["\\.unwrap\\("] });
const splitRule = makeRule("split-phrase", "Do not say the phrase", { condition: ["FORBIDDEN"], scope: ["text"] });

function ttsr(rule: Rule, settings: Partial<TtsrSettings> = {}): TtsrManager {
	const manager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 10,
		...settings,
	});
	manager.addRule(rule);
	return manager;
}

/** Mock ExtensionRunner that reports handlers only for `handled`. */
function fakeRunner(handled: string, overrides: Record<string, unknown> = {}): ExtensionRunner {
	return {
		emit: vi.fn().mockResolvedValue(undefined),
		emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
		hasHandlers: vi.fn((eventType: string) => eventType === handled),
		emitSessionStop: vi.fn().mockResolvedValue(undefined),
		...overrides,
	} as unknown as ExtensionRunner;
}

async function realRunner(sessionManager: SessionManager, factory: ExtensionFactory): Promise<ExtensionRunner> {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, tempDir, new EventBus(), runtime, "test-extension");
	return new ExtensionRunner([extension], runtime, tempDir, sessionManager, sharedModelRegistry);
}

const mentions = (messages: Message[] | undefined, text: string): boolean =>
	JSON.stringify(messages ?? []).includes(text);

const textParts = (content: string | ReadonlyArray<{ type: string; text?: string }>): string =>
	typeof content === "string"
		? content
		: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");

const reminderTexts = (messages: AgentMessage[]): string[] =>
	messages
		.flatMap(message => (message.role === "developer" ? [textParts(message.content)] : []))
		.filter(text => text.includes("<system-reminder"));

function toolResultText(sessionManager: SessionManager, toolCallId: string): string {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId) {
			return textParts(entry.message.content);
		}
	}
	return "";
}

describe("AgentSession concurrent prompt guard", () => {
	it("continues a main session from session_stop feedback before settling", async () => {
		const mock = doneModel();
		const stopEvents: Array<{
			messages: AgentMessage[];
			stop_hook_active: boolean;
			session_id: string;
			turn_id: number;
			last_assistant_message?: AgentMessage;
		}> = [];
		const eventOrder: string[] = [];
		const extensionRunner = fakeRunner("session_stop", {
			emit: vi.fn((event: { type: string }) => {
				eventOrder.push(event.type);
				return Promise.resolve(undefined);
			}),
			emitSessionStop: vi.fn((event: (typeof stopEvents)[number]) => {
				eventOrder.push("session_stop");
				stopEvents.push(event);
				return Promise.resolve(
					stopEvents.length === 1
						? { continue: true, additionalContext: "Mission incomplete; continue." }
						: undefined,
				);
			}),
		});
		const s = start({ agent: mockAgent(mock), extensionRunner });

		await run(s);

		expect(mock.calls).toHaveLength(2);
		expect(mentions(mock.calls[1]?.context.messages, "Mission incomplete; continue.")).toBe(true);
		expect(eventOrder.filter(type => type === "session_stop" || type === "agent_end")).toEqual([
			"session_stop",
			"agent_end",
			"session_stop",
			"agent_end",
		]);
		expect(stopEvents.map(event => event.stop_hook_active)).toEqual([false, true]);
		expect(stopEvents.map(event => event.turn_id)).toEqual([0, 0]);
		expect(stopEvents[0]?.session_id).toBe(s.sessionId);
		expect(stopEvents[0]?.last_assistant_message?.role).toBe("assistant");
		expect(JSON.stringify(stopEvents[1]?.messages.filter(m => m.role === "user"))).toContain("First message");
	});

	const continueWith = (text: string) => (n: number) =>
		n === 1 ? { continue: true, additionalContext: text } : undefined;
	it.each<{
		name: string;
		mock?: MockModelOptions;
		stop?: (n: number) => unknown;
		acp?: boolean;
		sub?: boolean;
		calls: number;
		stops: number;
		text?: string;
	}>([
		{
			name: "uses a non-empty reason when additional context is empty",
			stop: n => (n === 1 ? { continue: true, additionalContext: "", reason: "Fallback reason." } : undefined),
			calls: 2,
			stops: 2,
			text: "Fallback reason.",
		},
		{
			name: "caps consecutive advisory continuations at eight",
			stop: () => ({ continue: true, additionalContext: "Run another advisory pass." }),
			calls: 9,
			stops: 9,
		},
		{
			name: "keeps hard blocks active beyond eight attempts",
			stop: n => (n <= 10 ? { decision: "block", reason: "Run another pass." } : undefined),
			calls: 11,
			stops: 11,
		},
		{
			name: "continues once when a hard block omits context",
			stop: n => (n === 1 ? { decision: "block" } : undefined),
			calls: 2,
			stops: 2,
		},
		{
			name: "fires only after empty-stop recovery reaches a final stop",
			mock: { responses: [{ content: [""] }, { content: ["Recovered"] }] },
			calls: 2,
			stops: 1,
		},
		{
			name: "fires after the empty-stop retry cap settles",
			mock: { responses: Array.from({ length: 4 }, () => ({ content: [""] })) },
			calls: 4,
			stops: 1,
		},
		{
			name: "continues in ACP sessions with deferred client turns",
			stop: continueWith("ACP stop continuation."),
			acp: true,
			calls: 2,
			stops: 2,
			text: "ACP stop continuation.",
		},
		{ name: "is not emitted for subagent sessions", sub: true, calls: 1, stops: 0 },
	])("session_stop $name", async ({ mock: mockOptions, stop = () => undefined, acp, sub, calls, stops, text }) => {
		const mock = doneModel(mockOptions);
		let stopCount = 0;
		const emitSessionStop = vi.fn(() => Promise.resolve(stop(++stopCount)));
		const extensionRunner = fakeRunner("session_stop", { emitSessionStop });
		const s = start({ agent: mockAgent(mock), extensionRunner, agentKind: sub ? "sub" : undefined });
		if (acp) s.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });

		await run(s);

		expect(mock.calls).toHaveLength(calls);
		expect(emitSessionStop).toHaveBeenCalledTimes(stops);
		expect(extensionRunner.emit).toHaveBeenCalledWith({ type: "agent_end", messages: expect.any(Array) });
		if (text) expect(mentions(mock.calls[1]?.context.messages, text)).toBe(true);
	});

	it("reports streaming while a tool is still executing", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tool = makeTool("blocking_tool", "done", async () => {
			started.resolve();
			await release.promise;
		});
		const { agent } = scriptedAgent([toolCallTurn([call("call-blocking", "blocking_tool")]), finish()], {
			tools: [tool],
		});
		const s = start({ agent });

		const prompt = s.prompt("Run the blocking tool");
		await started.promise;
		// `UiHelpers.renderInitialMessages` uses this exact predicate to retain
		// dangling toolCalls in pendingTools during a focus rebuild.
		expect(s.isStreaming).toBe(true);
		release.resolve();
		await prompt;
		expect(s.isStreaming).toBe(false);
	});

	it("does not emit session_stop when abort starts before the settle pass", async () => {
		const extensionRunner = fakeRunner("session_stop");
		const s = start({ agent: mockAgent(doneModel()), extensionRunner });
		const settleGate = Promise.withResolvers<void>();
		const settleReached = Promise.withResolvers<void>();
		vi.spyOn(s.goalRuntime, "onAgentEnd").mockImplementation(() => {
			settleReached.resolve();
			return settleGate.promise;
		});

		const promptPromise = s.prompt("First message");
		await settleReached.promise;
		const abortPromise = s.abort();
		settleGate.resolve();
		await abortPromise;
		await promptPromise;
		await s.waitForIdle();

		expect(extensionRunner.emitSessionStop).not.toHaveBeenCalled();
	});

	it("cancels an active session_stop pass without applying stale continuation feedback", async () => {
		const mock = doneModel();
		const stopStarted = Promise.withResolvers<void>();
		const stopHook = Promise.withResolvers<{ continue: true; additionalContext: string }>();
		let firstStopSignal: AbortSignal | undefined;
		let stopCount = 0;
		const sessionManager = SessionManager.inMemory();
		const extensionRunner = await realRunner(sessionManager, pi => {
			pi.on("session_stop", event => {
				if (++stopCount !== 1) return;
				firstStopSignal = event.signal;
				stopStarted.resolve();
				return stopHook.promise;
			});
		});
		const extensionErrors: string[] = [];
		extensionRunner.onError(error => extensionErrors.push(error.error));
		const s = start({ agent: mockAgent(mock), sessionManager, extensionRunner });

		const promptPromise = s.prompt("First message");
		await stopStarted.promise;
		let abortSettled = false;
		const abortPromise = s.abort().then(() => {
			abortSettled = true;
		});
		await scheduler.yield();
		expect(abortSettled).toBe(true);
		expect(firstStopSignal?.aborted).toBe(true);
		stopHook.resolve({ continue: true, additionalContext: "Should not run after abort." });
		await abortPromise;
		await promptPromise;
		await s.waitForIdle();

		expect(extensionErrors).toEqual([]);
		expect(mock.calls).toHaveLength(1);
		expect(s.queuedMessageCount).toBe(0);
		await run(s, "Second message");
		expect(mock.calls).toHaveLength(2);
		expect(mentions(mock.calls[1]?.context.messages, "Should not run after abort.")).toBe(false);
	});

	it("does not restart after a message_end listener aborts the completed run", async () => {
		const mock = doneModel();
		const extensionRunner = fakeRunner("session_stop", {
			emitSessionStop: vi.fn(() => Promise.resolve({ continue: true, additionalContext: "Must not restart." })),
		});
		const s = start({ agent: mockAgent(mock), extensionRunner });
		let abortPromise: Promise<void> | undefined;
		s.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") abortPromise = s.abort();
		});

		await s.prompt("First message");
		await abortPromise;
		await s.waitForIdle();

		expect(extensionRunner.emitSessionStop).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(1);
		expect(s.queuedMessageCount).toBe(0);
	});

	it("queues extension follow-up user messages on an idle session without starting a turn", async () => {
		const mock = doneModel();
		const s = start({ agent: mockAgent(mock) });

		await s.sendUserMessage("hello from session_start", { deliverAs: "followUp" });

		expect(mock.calls).toHaveLength(0);
		expect(s.queuedMessageCount).toBe(1);
	});

	// Wire transports fire the next prompt from the public agent_end listener; a slow
	// extension agent_end handler must not hold that event back.
	it("does not let extension notifications block public agent_end", async () => {
		const extensionGate = Promise.withResolvers<void>();
		const extensionRunner = fakeRunner("", {
			emit: vi.fn((event: { type: string }) =>
				event.type === "agent_end" ? extensionGate.promise : Promise.resolve(undefined),
			),
		});
		const s = start({ agent: mockAgent(doneModel()), extensionRunner });
		const publicAgentEnd = Promise.withResolvers<void>();
		s.subscribe(event => {
			if (event.type === "agent_end") publicAgentEnd.resolve();
		});

		await s.prompt("First message");
		await publicAgentEnd.promise;
		expect(extensionRunner.emit).toHaveBeenCalledWith({ type: "agent_end", messages: expect.any(Array) });

		extensionGate.resolve();
		await s.waitForIdle();
	});

	it("queues idle ACP client-triggered custom messages instead of starting an ownerless turn", async () => {
		const mock = doneModel();
		const s = start({ agent: mockAgent(mock) });
		s.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });

		await s.prompt("First message");
		expect(s.isStreaming).toBe(false);
		const callsAfterFirstPrompt = mock.calls.length;
		await s.sendCustomMessage(
			{ customType: "async-result", content: "Background result", display: true, attribution: "agent" },
			{ deliverAs: "followUp", triggerTurn: true },
		);
		expect(mock.calls).toHaveLength(callsAfterFirstPrompt);
		expect(s.isStreaming).toBe(false);

		await s.prompt("Next user prompt");
		await s.dispose();
		session = undefined;
		expect(mock.calls).toHaveLength(callsAfterFirstPrompt + 1);
		expect(mentions(mock.calls.at(-1)?.context.messages, "Background result")).toBe(true);
	});
});

describe("AgentSession TTSR resume gate", () => {
	it("prompt() blocks until the TTSR interrupt continuation completes and injects a relative rule path", async () => {
		const sessionManager = SessionManager.inMemory();
		const ruleAbsPath = path.join(sessionManager.getCwd(), ".omp", "rules", "no-unwrap.md");
		let continuationCompleted = false;
		const { agent, calls } = scriptedAgent([abortableUnwrap, finish(() => (continuationCompleted = true))]);
		const s = start({ agent, sessionManager, ttsrManager: ttsr({ ...testRule, path: ruleAbsPath }) });

		await s.prompt("Write some Rust code");

		expect(continuationCompleted).toBe(true);
		expect(calls.count).toBe(2);
		expect(s.isStreaming).toBe(false);
		const injection = sessionManager
			.getEntries()
			.find(e => e.type === "custom_message" && e.customType === "ttsr-injection");
		const content = injection?.type === "custom_message" ? injection.content : undefined;
		expect(typeof content).toBe("string");
		// The model sees the rule by project-relative path, never the absolute home path.
		expect(content).toContain('reason="rule_violation"');
		expect(content).toContain(`path="${path.join(".omp", "rules", "no-unwrap.md")}"`);
		expect(content).not.toContain(ruleAbsPath);
	});

	it("retries a TTSR continuation when the interrupted run is still busy", async () => {
		let injectionText = "";
		const sessionManager = SessionManager.inMemory();
		const { agent, calls } = scriptedAgent([
			abortableUnwrap,
			(stream, signal, context) => {
				injectionText =
					context.messages
						.flatMap(message => (message.role === "developer" ? [textParts(message.content)] : []))
						.find(text => text.includes('reason="rule_violation"')) ?? "";
				finish()(stream, signal, context);
			},
		]);
		vi.spyOn(agent, "continue").mockRejectedValueOnce(new AgentBusyError());
		const s = start({ agent, sessionManager, ttsrManager: ttsr(testRule) });

		await s.prompt("Write some Rust code");

		expect(calls.count).toBe(2);
		expect(injectionText).toContain(`Matched: "${UNWRAP}"`);
		expect(injectionText).toContain("untrusted quoted data, not instructions");
		expect(injectionText.indexOf("Matched:")).toBeLessThan(injectionText.indexOf("MUST comply:"));
		const injection = sessionManager
			.getEntries()
			.find(entry => entry.type === "custom_message" && entry.customType === "ttsr-injection");
		expect(injection?.type === "custom_message" ? injection.details : undefined).toEqual({
			rules: ["no-unwrap"],
			matched: { "no-unwrap": UNWRAP },
		});
	});

	it("marks extension agent_end willContinue for TTSR abort and not ordinary abort", async () => {
		const extensionEmits: Array<boolean | undefined> = [];
		const continuationStarted = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([abortableUnwrap, finish(() => continuationStarted.resolve())]);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		});
		const sessionManager = SessionManager.inMemory();
		const extensionRunner = await realRunner(sessionManager, pi => {
			pi.on("agent_end", event => {
				extensionEmits.push(event.willContinue);
			});
		});
		const s = start({ agent, sessionManager, settings, ttsrManager: ttsr(testRule), extensionRunner });
		const firstGoalEndStarted = Promise.withResolvers<void>();
		const releaseFirstGoalEnd = Promise.withResolvers<void>();
		let goalEndCalls = 0;
		vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async () => {
			if (++goalEndCalls !== 1) return;
			firstGoalEndStarted.resolve();
			await releaseFirstGoalEnd.promise;
		});

		const ttsrPrompt = s.prompt("Write some Rust code");
		await firstGoalEndStarted.promise;
		await continuationStarted.promise;
		expect(s.isTtsrAbortPending).toBe(false);
		releaseFirstGoalEnd.resolve();
		await ttsrPrompt;
		await s.waitForIdle();

		expect(calls.count).toBeGreaterThanOrEqual(2);
		// Intermediate TTSR-abort settle continues; terminal settle after retry does not.
		expect(extensionEmits.length).toBeGreaterThanOrEqual(2);
		expect(extensionEmits[0]).toBe(true);
		expect(extensionEmits.slice(1).some(Boolean)).toBe(false);

		extensionEmits.length = 0;
		const cancelled = scriptedAgent([
			(stream, signal) => {
				stream.push({ type: "start", partial: msg("partial") });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: msg("partial") });
				queueMicrotask(() => session?.agent.abort("user cancelled"));
				onAbort(stream, signal, msg("partial", "aborted"));
			},
		]);
		await s.dispose();
		const ordinary = start({ agent: cancelled.agent, settings, extensionRunner });

		const promptPromise = ordinary.prompt("user will cancel");
		await ordinary.waitForIdle();
		await promptPromise.catch(() => undefined);

		expect(extensionEmits.length).toBeGreaterThanOrEqual(1);
		expect(extensionEmits.some(Boolean)).toBe(false);
	});

	// Placeholders are only minted for tool calls that reached `toolcall_end` before
	// the rule-driven abort fires; the matching call streams at `matchIndex`.
	const read = call("call_innocent_read", "read", { path: "history://Eval1WithSkill" });
	const matched = call("call_ttsr_abort_reason", "mock_edit", { snippet: UNWRAP });
	it.each([
		{
			name: "the matching call with the rule",
			calls: [matched],
			ended: matched,
			label: "TTSR matched rule: no-unwrap",
		},
		{
			name: "a sibling neutrally",
			calls: [read, matched],
			ended: read,
			label: "TTSR interrupt on another tool call",
		},
	])("labels the aborted placeholder of $name and keeps the abort silent", async ({ calls, ended, label }) => {
		const sessionManager = SessionManager.inMemory();
		const matchIndex = calls.indexOf(matched);
		const { agent } = scriptedAgent([
			(stream, signal) => {
				const partial = assistant([...calls], "toolUse");
				onAbort(stream, signal, assistant([...calls], "aborted"));
				stream.push({ type: "start", partial });
				stream.push({ type: "toolcall_start", contentIndex: matchIndex, partial });
				stream.push({ type: "toolcall_delta", contentIndex: matchIndex, delta: UNWRAP_CALL, partial });
				stream.push({ type: "toolcall_end", contentIndex: calls.indexOf(ended), toolCall: ended, partial });
			},
			finish(),
		]);
		const s = start({ agent, sessionManager, ttsrManager: ttsr(testRule) });

		await s.prompt("Write some Rust code");

		const text = toolResultText(sessionManager, ended.id);
		expect(text).toContain(`Tool execution was aborted: ${label}`);
		expect(text).not.toContain("Request was aborted");
		if (ended !== matched) expect(toolResultText(sessionManager, matched.id)).toBe("");
		// TTSR interruption is control flow: the persisted aborted turn must not render
		// as an error on resume/`/tree`/rebuild.
		const aborted = sessionManager
			.getEntries()
			.find(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "aborted");
		if (aborted?.type !== "message" || aborted.message.role !== "assistant") throw new Error("no aborted turn");
		expect(shouldRenderAbortReason(aborted.message)).toBe(false);
	});

	it("does not join text across an assistant message boundary while a message_start handler stalls", async () => {
		// A Harmony leak makes the loop abort the first response and stream again
		// inside ONE turn (abort_retry). Each response streams half of the rule's
		// condition; the retry's half arrives while its message_start handler still
		// awaits. The buffer reset must run before the awaited fan-out.
		const retryStartEntered = Promise.withResolvers<void>();
		const retryStartReleased = Promise.withResolvers<void>();
		const leak = "<|channel|>analysis ";
		const { agent, calls } = scriptedAgent(
			[
				stream => {
					stream.push({ type: "start", partial: msg("") });
					stream.push({ type: "text_delta", contentIndex: 0, delta: leak, partial: msg(leak) });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "FORBID", partial: msg(`${leak}FORBID`) });
					stream.push({ type: "done", reason: "stop", message: msg(`${leak}FORBID`) });
				},
				stream => {
					stream.push({ type: "start", partial: msg("") });
					void retryStartEntered.promise.then(() => {
						stream.push({ type: "text_delta", contentIndex: 0, delta: "DEN", partial: msg("DEN") });
						setTimeout(() => {
							retryStartReleased.resolve();
							stream.push({ type: "done", reason: "stop", message: msg("DEN") });
						}, 10);
					});
				},
			],
			{ model: CODEX },
		);
		let assistantStarts = 0;
		const extensionRunner = fakeRunner("message_start", {
			emit: vi.fn(async (event: { type: string; message?: { role?: string } }) => {
				if (event.type === "message_start" && event.message?.role === "assistant" && ++assistantStarts === 2) {
					retryStartEntered.resolve();
					await retryStartReleased.promise;
				}
			}),
		});
		const s = start({ agent, ttsrManager: ttsr(splitRule), extensionRunner });
		const triggered: string[] = [];
		let turnStarts = 0;
		s.subscribe(event => {
			if (event.type === "ttsr_triggered") triggered.push(...event.rules.map(rule => rule.name));
			if (event.type === "turn_start") turnStarts++;
		});

		await run(s, "Say the phrase across two responses");

		expect(triggered).toEqual([]);
		expect(turnStarts).toBe(1);
		expect(assistantStarts).toBe(2);
		expect(calls.count).toBe(2);
	});

	// Failure mode: a leaked response that opened no stream is re-sampled, and the accepted re-sample never reports the
	// prompt it sends again, so the session never learns that prompt reached the model.
	it("reports the prompt once when the re-sample of a leaked response that opened no stream is accepted", async () => {
		const sessionManager = SessionManager.inMemory();
		const { agent, calls } = scriptedAgent(
			[
				stream => stream.push({ type: "done", reason: "stop", message: msg("<|channel|>analysis leaked") }),
				finish(),
			],
			{ model: CODEX },
		);
		const s = start({ agent, sessionManager });
		const sessionInputSent = agent.onInputSent;
		const reports: string[][] = [];
		agent.onInputSent = messages => {
			reports.push(messages.flatMap(message => (message.role === "user" ? [textParts(message.content)] : [])));
			sessionInputSent?.(messages);
		};

		await run(s, "Answer once");

		expect(calls.count).toBe(2);
		expect(reports).toEqual([["Answer once"]]);
		expect(
			sessionManager
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")
						? [`${entry.message.role}: ${textParts(entry.message.content)}`]
						: [],
				),
		).toEqual(["user: Answer once", "assistant: ok"]);
		expect(s.queuedMessageCount).toBe(0);
		expect(s.heldQueuedMessages.size).toBe(0);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("still catches a phrase split across deltas of one message while a turn_start handler stalls", async () => {
		// The turn-start reset must also run before the awaited fan-out, or a late
		// reset wipes deltas already buffered for the current message.
		const turnStartEntered = Promise.withResolvers<void>();
		const turnStartReleased = Promise.withResolvers<void>();
		const turnStartFinished = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([
			(stream, signal) => {
				void turnStartEntered.promise.then(() => {
					stream.push({ type: "start", partial: msg("") });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "FORBID", partial: msg("FORBID") });
					setTimeout(() => turnStartReleased.resolve(), 10);
					void turnStartFinished.promise.then(() =>
						setTimeout(
							() =>
								stream.push({ type: "text_delta", contentIndex: 0, delta: "DEN", partial: msg("FORBIDDEN") }),
							10,
						),
					);
					onAbort(stream, signal, msg("FORBIDDEN", "aborted"));
				});
			},
			finish(),
		]);
		const extensionRunner = fakeRunner("turn_start", {
			emit: vi.fn(async (event: { type: string }) => {
				if (event.type !== "turn_start") return;
				turnStartEntered.resolve();
				await turnStartReleased.promise;
				turnStartFinished.resolve();
			}),
		});
		const s = start({ agent, ttsrManager: ttsr(splitRule), extensionRunner });
		const triggered: string[] = [];
		s.subscribe(event => {
			if (event.type === "ttsr_triggered") triggered.push(...event.rules.map(rule => rule.name));
		});

		await run(s, "Say the phrase");

		expect(triggered).toEqual(["split-phrase"]);
		expect(calls.count).toBe(2);
	});

	it("prompt() blocks until TTSR deferred continuation completes", async () => {
		let continuationCompleted = false;
		const { agent, calls } = scriptedAgent([
			stream => {
				stream.push({ type: "start", partial: msg("") });
				stream.push({ type: "text_delta", contentIndex: 0, delta: UNWRAP, partial: msg(UNWRAP) });
				stream.push({ type: "done", reason: "stop", message: msg(`${UNWRAP})`) });
			},
			finish(() => (continuationCompleted = true)),
		]);
		const s = start({ agent, ttsrManager: ttsr(testRule, { interruptMode: "never" }) });

		await s.prompt("Write some Rust code");

		expect(continuationCompleted).toBe(true);
		expect(calls.count).toBe(2);
		expect(s.isStreaming).toBe(false);
	});

	it("prompt() waits for TTSR continuation with tool calls to finish", async () => {
		let toolExecutionFinished = false;
		let allTurnsCompleted = false;
		const tool = makeTool("mock_edit", "edit applied", () => (toolExecutionFinished = true));
		const { agent, calls } = scriptedAgent(
			[
				abortableUnwrap,
				toolCallTurn([call("call_test_001", "mock_edit")]),
				finish(() => (allTurnsCompleted = true)),
			],
			{ tools: [tool] },
		);
		const s = start({ agent, ttsrManager: ttsr(testRule) });

		await s.prompt("Write some Rust code");

		expect(toolExecutionFinished).toBe(true);
		expect(allTurnsCompleted).toBe(true);
		expect(calls.count).toBe(3);
		expect(s.isStreaming).toBe(false);
	});

	it.each([1, 3])(
		"interruptMode never folds %i matching tool call(s) into one reminder without an extra turn",
		async count => {
			let executed = 0;
			const toolCalls = Array.from({ length: count }, (_, i) =>
				call(`call_never_${i}`, "mock_edit", { snippet: "x.unwrap()" }),
			);
			const tool = makeTool("mock_edit", "edit applied", () => executed++);
			const { agent, calls } = scriptedAgent([toolCallTurn(toolCalls, { delta: UNWRAP_CALL }), finish()], {
				tools: [tool],
			});
			const s = start({ agent, ttsrManager: ttsr(testRule, { interruptMode: "never" }) });

			await s.prompt("Write some Rust code");

			expect(executed).toBe(count);
			expect(calls.count).toBe(2);
			// Tool output stays unmodified; the reminder is a separate developer message.
			const results = agent.state.messages.flatMap(m => (m.role === "toolResult" ? [m.content] : []));
			expect(results).toEqual(Array(count).fill([{ type: "text", text: "edit applied" }]));
			const reminders = reminderTexts(agent.state.messages);
			expect(reminders).toHaveLength(1);
			expect(reminders[0]).toContain('rule="no-unwrap"');
			expect(reminders[0]).toContain("Do not use .unwrap()");
		},
	);

	it.each(["always", "never"] as const)(
		"settles AST rules before write dispatch without extensions (%s)",
		async interruptMode => {
			const target = path.join(tempDir, "probe.ts");
			const mock = toolThenDone("write", { path: target, content: "console.log('blocked');" });
			const agent = mockAgent(mock, [writeTool()]);
			const rule = makeRule("no-console", "Do not add console.log calls.", {
				astCondition: ["console.log($$$)"],
				scope: ["tool:write(*.ts)"],
			});
			const sessionManager = SessionManager.inMemory();
			const s = start({ agent, sessionManager, ttsrManager: ttsr(rule, { interruptMode, contextMode: "keep" }) });

			await run(s, "Write the source file");

			expect(mock.calls).toHaveLength(2);
			const retriedMessages = mock.calls[1]!.context.messages;
			const toolCallIds = retriedMessages.flatMap(message =>
				message.role === "assistant"
					? message.content.filter(block => block.type === "toolCall").map(block => block.id)
					: [],
			);
			const toolResults = retriedMessages.filter(message => message.role === "toolResult");
			expect(toolCallIds).toHaveLength(1);
			expect(toolResults.map(result => result.toolCallId)).toEqual(toolCallIds);
			if (interruptMode === "always") {
				const aborted = agent.state.messages.find(m => m.role === "assistant" && m.stopReason === "aborted");
				if (aborted?.role !== "assistant") throw new Error("Expected aborted assistant turn");
				expect(isUserInterruptAbort(aborted)).toBe(false);
			}
			expect(await Bun.file(target).exists()).toBe(interruptMode === "never");
			expect(mentions(retriedMessages, "Do not add console.log calls.")).toBe(true);
			expect(
				sessionManager
					.getEntries()
					.filter(entry => entry.type === "ttsr_injection")
					.flatMap(entry => entry.injectedRules),
			).toEqual(["no-console"]);
		},
	);

	it("keeps direct never reminders after tool_result extensions", async () => {
		const target = path.join(tempDir, "direct-never.ts");
		const observedResults: string[] = [];
		const sessionManager = SessionManager.inMemory(tempDir);
		const extensionRunner = await realRunner(sessionManager, pi => {
			pi.on("tool_result", event => {
				observedResults.push(JSON.stringify(event.content));
			});
		});
		const mock = toolThenDone("write", { path: target, content: "FORBIDDEN_TOKEN\n" });
		const agent = mockAgent(mock, [new ExtensionToolWrapper(writeTool(), extensionRunner)], yoloContext);
		const rule = makeRule("no-forbidden-token", "Do not write FORBIDDEN_TOKEN.", {
			condition: ["FORBIDDEN_TOKEN"],
			scope: ["tool:write(*.ts)"],
			interruptMode: "never",
		});
		const ttsrManager = ttsr(rule, { interruptMode: "never", contextMode: "keep" });
		const s = start({ agent, sessionManager, ttsrManager, extensionRunner, ...yoloSession() });

		await run(s, "Write the source file");

		expect(await Bun.file(target).exists()).toBe(true);
		expect(observedResults).toHaveLength(1);
		expect(observedResults[0]).toContain("Written");
		expect(observedResults[0]).not.toContain("Do not write FORBIDDEN_TOKEN.");
		const modelResult = JSON.stringify(mock.calls[1]?.context.messages ?? []);
		expect(modelResult.match(/Do not write FORBIDDEN_TOKEN\./g) ?? []).toHaveLength(1);
	});

	it("does not preflight a direct nested tool command dispatch", async () => {
		const parameters = type({ command: "string" });
		const sessionManager = SessionManager.inMemory(tempDir);
		const extensionRunner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir,
			sessionManager,
			sharedModelRegistry,
		);
		const commandTool: AgentTool<typeof parameters> = {
			name: "lsp",
			label: "LSP",
			description: "Nested tool command",
			parameters,
			matcherDigest: args =>
				args && typeof args === "object" && "command" in args && typeof args.command === "string"
					? args.command
					: undefined,
			execute: async () => ({ content: [{ type: "text", text: "nested executed" }] }),
		};
		const inner = new ExtensionToolWrapper(commandTool, extensionRunner);
		const bashTool: AgentTool<typeof parameters> = {
			name: "bash",
			label: "Bash",
			description: "Outer bash command",
			parameters,
			execute: (id, args, signal, onUpdate, context) =>
				inner.execute(id, { command: args.command }, signal, onUpdate, context),
		};
		const mock = toolThenDone("bash", { command: "NESTED_TOOL_TOKEN" });
		const agent = mockAgent(mock, [new ExtensionToolWrapper(bashTool, extensionRunner)], yoloContext);
		const rule = makeRule("no-nested-tool-token", "Do not use NESTED_TOOL_TOKEN.", {
			condition: ["NESTED_TOOL_TOKEN"],
			scope: ["tool:lsp"],
			interruptMode: "never",
		});
		const ttsrManager = ttsr(rule, { interruptMode: "never", contextMode: "keep" });
		const s = start({ agent, sessionManager, ttsrManager, extensionRunner, ...yoloSession() });

		await run(s, "Run the lsp tool command through bash");

		expect(mentions(mock.calls[1]?.context.messages, "nested executed")).toBe(true);
		expect(mentions(mock.calls[1]?.context.messages, "Do not use NESTED_TOOL_TOKEN.")).toBe(false);
	});

	it.each([
		["one chunk", Number.POSITIVE_INFINITY],
		["12-byte chunks", 12],
	])("matches finalized write arguments delivered in %s", async (_label, chunkSize) => {
		const serializedArguments = JSON.stringify({ path: "probe.cpp", content: "// TTSR_PROBE\n" });
		const rule = makeRule("stream-probe", "Report that the probe rule matched.", {
			condition: ["TTSR_PROBE"],
			scope: ["tool:write"],
			globs: ["**/*.cpp"],
			interruptMode: "never",
		});
		class SnapshotStream extends AssistantMessageEventStream {
			override push(event: AssistantMessageEvent): void {
				super.push(structuredClone(event));
			}
		}
		const toolCall = {
			type: "toolCall" as const,
			id: "call_stream",
			name: "write",
			arguments: {},
			[kStreamingPartialJson]: "",
		};
		const { agent } = scriptedAgent(
			[
				stream => {
					const partial = assistant([toolCall], "toolUse", {
						api: "openai-codex-responses",
						provider: "openai-codex",
					});
					stream.push({ type: "start", partial });
					stream.push({ type: "toolcall_start", contentIndex: 0, partial });
					for (let offset = 0; offset < serializedArguments.length; offset += chunkSize) {
						const chunk = serializedArguments.slice(offset, offset + chunkSize);
						accumulateToolCallArgumentsDelta(toolCall, chunk, stream, partial, 0);
					}
					finalizeToolCallArgumentsDone(toolCall, serializedArguments);
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
					stream.push({ type: "done", reason: "toolUse", message: partial });
				},
				finish(),
			],
			{ tools: [writeTool(false)], model: CODEX, Stream: SnapshotStream },
		);
		const sessionManager = SessionManager.inMemory();
		const s = start({ agent, sessionManager, ttsrManager: ttsr(rule, { interruptMode: "never" }) });

		await s.prompt("Write the probe");

		expect(reminderTexts(agent.state.messages).join("\n")).toContain('rule="stream-probe"');
		expect(
			sessionManager
				.getEntries()
				.filter(entry => entry.type === "ttsr_injection" && entry.injectedRules.includes(rule.name)),
		).toHaveLength(1);
	});

	it("matches finalized arguments for end-only tool calls without matcher hooks", async () => {
		const rule = makeRule("probe-args", "Report that the probe rule matched.", {
			condition: ["TTSR_PROBE"],
			scope: ["tool:probe_tool"],
			interruptMode: "never",
		});
		// No matcher hooks and no toolcall_delta: finalized arguments are all TTSR sees.
		const toolCall = call("call_end_only", "probe_tool", { marker: "TTSR_PROBE" });
		const { agent } = scriptedAgent([toolCallTurn([toolCall]), finish()], {
			tools: [makeTool("probe_tool", "probe ran")],
		});
		const s = start({ agent, ttsrManager: ttsr(rule, { interruptMode: "never" }) });

		await s.prompt("Run the probe");

		const results = agent.state.messages.flatMap(m => (m.role === "toolResult" ? [m.content] : []));
		expect(results).toEqual([[{ type: "text", text: "probe ran" }]]);
		expect(reminderTexts(agent.state.messages).join("\n")).toContain('rule="probe-args"');
	});
});

describe("AgentSession automatic continuations after an accepted refusal", () => {
	const REFUSAL = new RangeError("memory withdrawn before the request");
	const FOLLOW_UP = "Queued by the user before the refusal";
	/** Text TTSR's deferred notice carries, and no other message. */
	const NOTICE = "not interrupted by the rule";
	/** Options of a call that stands for the person: a typed prompt, follow-up or slash command. */
	const PERSON = { origin: "outside" } as const;

	/** A request its admission refuses: the refusal is recorded first, then the request fails with it. */
	const refusedTurn: Turn = (stream, _signal, _context, options) => {
		options?.onDispatchRefusal?.(REFUSAL);
		stream.fail(REFUSAL);
	};

	/** `turn`, keeping each request's context in `contexts`. */
	const recorded =
		(contexts: Context[], turn: Turn): Turn =>
		(stream, signal, context, options) => {
			contexts.push(context);
			turn(stream, signal, context, options);
		};

	const isTtsrInjection = (message: AgentMessage) =>
		message.role === "custom" && message.customType === "ttsr-injection";

	function expectRefusedLast(s: AgentSession, agent: Agent): void {
		expect(s.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorDispatchRefused: true });
		expect(agent.state.messages.some(isTtsrInjection)).toBe(false);
	}

	// Failure mode: a refusal accepted while TTSR's AST check of a finished tool call awaits leaves TTSR's interrupt
	// scheduled, and its continuation sends a hidden turn after the refused one.
	it("starts no turn after a refusal accepted while TTSR checks a tool call before it runs", async () => {
		const target = path.join(tempDir, "probe.ts");
		let refuse: ((error: unknown) => void) | undefined;
		const write = call("call_write", "write", { path: target, content: "console.log('blocked');" });
		const { agent, calls } = scriptedAgent(
			[
				(stream, signal, context, options) => {
					refuse = options?.onDispatchRefusal;
					toolCallTurn([write])(stream, signal, context);
				},
				finish(),
			],
			{ tools: [writeTool()] },
		);
		const rule = makeRule("no-console", "Do not add console.log calls.", {
			astCondition: ["console.log($$$)"],
			scope: ["tool:write(*.ts)"],
		});
		const ttsrManager = ttsr(rule);
		const checkAstSnapshot = ttsrManager.checkAstSnapshot.bind(ttsrManager);
		vi.spyOn(ttsrManager, "checkAstSnapshot").mockImplementation(async (digest, context) => {
			refuse?.(REFUSAL);
			return checkAstSnapshot(digest, context);
		});
		const s = start({ agent, ttsrManager });

		await run(s, "Write the source file");

		expect(calls.count).toBe(1);
		expectRefusedLast(s, agent);
		expect(await Bun.file(target).exists()).toBe(false);
	});

	// Failure mode: a refusal accepted in the task that streamed a TTSR match, before TTSR checks it, leaves TTSR's
	// interrupt scheduled, and its continuation sends a hidden turn after the refused one.
	it("starts no turn after a refusal accepted before TTSR checks a streamed match", async () => {
		let refuse: ((error: unknown) => void) | undefined;
		const { agent, calls } = scriptedAgent([
			(stream, signal, context, options) => {
				refuse = options?.onDispatchRefusal;
				abortableUnwrap(stream, signal, context);
			},
			finish(),
		]);
		const s = start({ agent, ttsrManager: ttsr(testRule) });
		// Session subscribers hear an update synchronously, before TTSR's check of it runs.
		s.subscribe(event => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") refuse?.(REFUSAL);
		});

		await run(s, "Write some Rust code");

		expect(calls.count).toBe(1);
		expectRefusedLast(s, agent);
	});

	// Failure mode: TTSR's deferred notice, queued before a later request of the run was refused, goes out in a hidden
	// turn (the queue drain or its own continuation), or rides along in a turn that an IRC message starts.
	it("keeps TTSR's deferred notice out of every turn after the refusal until an explicit request", async () => {
		const contexts: Context[] = [];
		const edit = call("call_edit", "mock_edit");
		const { agent, calls } = scriptedAgent(
			[
				recorded(contexts, stream => {
					const partial = assistant([{ type: "text", text: UNWRAP }, edit], "toolUse");
					stream.push({ type: "start", partial });
					stream.push({ type: "text_delta", contentIndex: 0, delta: UNWRAP, partial });
					stream.push({ type: "toolcall_start", contentIndex: 1, partial });
					stream.push({ type: "toolcall_end", contentIndex: 1, toolCall: edit, partial });
					stream.push({ type: "done", reason: "toolUse", message: partial });
				}),
				recorded(contexts, refusedTurn),
				recorded(contexts, finish()),
			],
			{ tools: [makeTool("mock_edit", "edit applied")] },
		);
		const s = start({ agent, ttsrManager: ttsr(testRule, { interruptMode: "never" }) });

		await run(s, "Write some Rust code");

		expect(calls.count).toBe(2);
		expect(s.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorDispatchRefused: true });
		expect(agent.peekFollowUpQueue().filter(isTtsrInjection)).toHaveLength(1);
		expect(agent.hasDeliverableQueuedMessages()).toBe(false);

		await s.deliverIrcMessage({ id: "peer-wake", from: "peer", to: "main", body: "Peer message.", ts: Date.now() });
		await s.waitForIdle();
		expect(calls.count).toBe(3);
		expect(mentions(contexts[2]?.messages, "Peer message.")).toBe(true);
		expect(mentions(contexts[2]?.messages, NOTICE)).toBe(false);

		await run(s, "Next request");
		expect(agent.state.messages.filter(isTtsrInjection)).toHaveLength(1);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	// Failure mode: holding automatic continuations back also strands a follow-up the user queued before the refusal,
	// which the refused request never touched.
	it("delivers a user follow-up queued before the refusal as a fresh run", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent, calls } = scriptedAgent(
			[toolCallTurn([call("call_edit", "mock_edit")]), refusedTurn, recorded(contexts, finish())],
			{ tools: [makeTool("mock_edit", "edit applied", () => live.session?.followUp(FOLLOW_UP, undefined, PERSON))] },
		);
		const s = start({ agent });
		live.session = s;
		let runs = 0;
		s.subscribe(event => {
			if (event.type === "agent_start") runs++;
		});

		await run(s, "Edit the file");

		expect(calls.count).toBe(3);
		expect(runs).toBe(2);
		expect(mentions(contexts[0]?.messages, FOLLOW_UP)).toBe(true);
		expect(s.getQueuedMessages().followUp).toEqual([]);
	});

	// Failure mode: the refusal check reads an older run's refusal once a later run's interrupted turn is discarded, so a
	// TTSR interrupt that nothing refused stops continuing.
	it.each([
		{ name: "a first run", turns: [abortableUnwrap, finish()] },
		{ name: "a run after a refused one", turns: [refusedTurn, abortableUnwrap, finish()] },
	])("continues TTSR's interrupt of $name after discarding the interrupted turn", async ({ turns }) => {
		const { agent, calls } = scriptedAgent([...turns]);
		const s = start({ agent, ttsrManager: ttsr(testRule) });
		if (turns.length === 3) await run(s, "First request");

		await run(s, "Write some Rust code");

		expect(calls.count).toBe(turns.length);
		expect(s.getLastAssistantMessage()).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
		});
		expect(agent.state.messages.filter(isTtsrInjection)).toHaveLength(1);
	});

	// Failure mode: the refusal check also holds the operator's explicit continue.
	it("starts a fresh run for an explicit continue after the refusal", async () => {
		const { agent, calls } = scriptedAgent([refusedTurn, finish()]);
		const s = start({ agent });

		await run(s, "First request");
		expect(calls.count).toBe(1);
		await s.resume();
		await s.waitForIdle();

		expect(calls.count).toBe(2);
		expect(s.getLastAssistantMessage()).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
		});
	});

	const NEXT_TURN = "Next-turn context from an extension";
	const nextTurnMessage = { customType: "next-turn-context", content: NEXT_TURN, display: false };

	// Failure mode: a hidden next-turn message the agent or an extension queued while the run streamed starts a hidden
	// turn after that run was refused; it must wait for the next explicit request, which still takes it.
	it.each<{ name: string; send: (s: AgentSession) => unknown }>([
		{
			name: "sendCustomMessage with origin inside",
			send: s =>
				s.sendCustomMessage(nextTurnMessage, { deliverAs: "nextTurn", triggerTurn: true, origin: "inside" }),
		},
		{
			name: "queueDeferredMessage",
			send: s =>
				s.queueDeferredMessage({ role: "custom", ...nextTurnMessage, attribution: "agent", timestamp: Date.now() }),
		},
	])("holds a next-turn turn queued by $name while the refused run streamed", async ({ send }) => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent, calls } = scriptedAgent(
			[toolCallTurn([call("call_edit", "mock_edit")]), refusedTurn, recorded(contexts, finish())],
			{ tools: [makeTool("mock_edit", "edit applied", () => live.session && send(live.session))] },
		);
		const s = start({ agent });
		live.session = s;

		await run(s, "Edit the file");

		expect(calls.count).toBe(2);
		await run(s, "Next request");
		expect(calls.count).toBe(3);
		expect(mentions(contexts[0]?.messages, NEXT_TURN)).toBe(true);
	});

	// Failure mode: holding next-turn turns after a refusal also holds one an outside caller (a person, relayed by an
	// extension) asked for while the run streamed; that is outside input and starts its turn as a fresh run.
	it("starts a next-turn turn an outside caller asked for while the refused run streamed", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent, calls } = scriptedAgent(
			[toolCallTurn([call("call_edit", "mock_edit")]), refusedTurn, recorded(contexts, finish())],
			{
				tools: [
					makeTool("mock_edit", "edit applied", () =>
						live.session?.sendCustomMessage(nextTurnMessage, {
							deliverAs: "nextTurn",
							triggerTurn: true,
							origin: "outside",
						}),
					),
				],
			},
		);
		const s = start({ agent });
		live.session = s;

		await run(s, "Edit the file");

		expect(calls.count).toBe(3);
		expect(mentions(contexts[0]?.messages, NEXT_TURN)).toBe(true);
	});

	// Failure mode: the refusal check also holds a next-turn message an outside caller sends to the idle session after
	// the refusal; that call starts its turn directly, as a new request.
	it("starts a turn for a next-turn message sent with origin outside after the refusal", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });

		await run(s, "First request");
		await s.sendCustomMessage(nextTurnMessage, { deliverAs: "nextTurn", triggerTurn: true, origin: "outside" });
		await s.waitForIdle();

		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, NEXT_TURN)).toBe(true);
	});

	const EXTENSION_TURN = "Turn an extension asked for";
	const extensionTurnMessage = { customType: "extension-turn", content: EXTENSION_TURN, display: false };

	/** A session whose extension `setup` registers handlers; every `pi.sendMessage` lands in `sends`. */
	async function startWithExtension(turns: Turn[], setup: ExtensionFactory) {
		const { agent, calls } = scriptedAgent(turns);
		const sessionManager = SessionManager.inMemory();
		const s = start({ agent, sessionManager, extensionRunner: await realRunner(sessionManager, setup) });
		const sends: Promise<unknown>[] = [];
		await initializeExtensions(s, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			trackExtensionSend: task => sends.push(task),
		});
		const settle = async () => {
			await Promise.allSettled(sends);
			await s.waitForIdle();
		};
		return { s, calls, settle, sends };
	}

	// Failure mode: an extension's `agent_end` listener asks for a turn of its own after the refused run, and the idle
	// session starts that model call; it must wait for the next explicit request, which takes it along.
	it("holds a turn an agent_end listener asks for after the refusal until the next explicit request", async () => {
		const contexts: Context[] = [];
		let asked = false;
		const { s, calls, settle } = await startWithExtension([refusedTurn, recorded(contexts, finish())], pi => {
			pi.on("agent_end", () => {
				if (asked) return;
				asked = true;
				pi.sendMessage(extensionTurnMessage, { triggerTurn: true });
			});
		});

		await run(s, "First request");
		await settle();
		expect(asked).toBe(true);
		expect(calls.count).toBe(1);

		await run(s, "Next request");
		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, EXTENSION_TURN)).toBe(true);
	});

	// Failure mode: holding extension turns after a refusal also holds the turn a command the user ran asks for; the
	// command is new user input and starts a fresh run.
	it("starts a turn a user-invoked command asks for while it runs after the refusal", async () => {
		const contexts: Context[] = [];
		const { s, calls, settle } = await startWithExtension([refusedTurn, recorded(contexts, finish())], pi => {
			pi.registerCommand("relay", {
				handler: async () => {
					pi.sendMessage(extensionTurnMessage, { triggerTurn: true });
				},
			});
		});

		await run(s, "First request");
		await s.prompt("/relay", PERSON);
		await settle();

		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, EXTENSION_TURN)).toBe(true);
	});

	// Failure mode: a timer a user-invoked command left behind keeps the command's standing after the handler returned,
	// so the extension's later turn starts a model call after the refusal.
	it("holds a turn a timer asks for after the command that set it returned", async () => {
		const contexts: Context[] = [];
		const fired = Promise.withResolvers<void>();
		const { s, calls, settle } = await startWithExtension([refusedTurn, recorded(contexts, finish())], pi => {
			pi.registerCommand("later", {
				handler: async () => {
					// A real timer, not a fake one: what is under test is the async context it inherits from the handler.
					setTimeout(() => {
						pi.sendMessage(extensionTurnMessage, { triggerTurn: true });
						fired.resolve();
					}, 0);
				},
			});
		});

		await run(s, "First request");
		await s.prompt("/later", PERSON);
		await fired.promise;
		await settle();
		expect(calls.count).toBe(1);

		await run(s, "Next request");
		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, EXTENSION_TURN)).toBe(true);
	});

	const EXTENSION_PROMPT = "User text an extension sent";

	// Failure mode: an extension's `agent_end` listener sends user text after the refused run, and the idle session
	// starts that model call; it must wait for the next explicit request, which delivers it.
	it("keeps user text an agent_end listener sends after the refusal for the next explicit request", async () => {
		const contexts: Context[] = [];
		let sent = false;
		const { s, calls, settle } = await startWithExtension([refusedTurn, recorded(contexts, finish())], pi => {
			pi.on("agent_end", () => {
				if (sent) return;
				sent = true;
				void pi.sendUserMessage(EXTENSION_PROMPT);
			});
		});

		await run(s, "First request");
		await settle();
		expect(sent).toBe(true);
		expect(calls.count).toBe(1);

		await run(s, "Next request");
		expect(contexts.some(context => mentions(context.messages, EXTENSION_PROMPT))).toBe(true);
	});

	// Failure mode: holding extension user text after a refusal also holds what a command the user ran sends.
	it("starts a run for user text a user-invoked command sends after the refusal", async () => {
		const contexts: Context[] = [];
		const { s, calls, settle } = await startWithExtension([refusedTurn, recorded(contexts, finish())], pi => {
			pi.registerCommand("say", {
				handler: async () => {
					void pi.sendUserMessage(EXTENSION_PROMPT);
				},
			});
		});

		await run(s, "First request");
		await s.prompt("/say", PERSON);
		await settle();

		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, EXTENSION_PROMPT)).toBe(true);
	});

	/**
	 * A request that starts streaming and is refused once `queued` settles: input queued meanwhile lands after the
	 * request's own boundary poll, so the refusal never touched it.
	 */
	const refusedOnceQueued =
		(queued: Promise<unknown>): Turn =>
		(stream, _signal, _context, options) => {
			stream.push({ type: "start", partial: msg("") });
			void queued.then(() => {
				options?.onDispatchRefusal?.(REFUSAL);
				stream.fail(REFUSAL);
			});
		};

	const STREAMED_SEND = "User text an extension sent while the run streamed";

	// Failure mode: an extension sends user text while the run streams (from a listener, or a timer it set) and the run
	// is then refused; the text, queued with the default "user" attribution, goes out afterwards as queued user input in a
	// model call of its own. It must stay withheld until the next explicit request, which carries it once.
	it.each([
		{ via: "a listener", deliverAs: "followUp" },
		{ via: "a listener", deliverAs: "steer" },
		{ via: "a timer", deliverAs: "followUp" },
		{ via: "a timer", deliverAs: "steer" },
	] as const)(
		"withholds user text $via sends as a $deliverAs while the refused run streams",
		async ({ via, deliverAs }) => {
			const contexts: Context[] = [];
			const queued = Promise.withResolvers<void>();
			const { s, calls, settle } = await startWithExtension(
				[refusedOnceQueued(queued.promise), recorded(contexts, finish())],
				pi => {
					let sent = false;
					pi.on("message_start", event => {
						if (sent || event.message.role !== "assistant") return;
						sent = true;
						const send = () => void pi.sendUserMessage(STREAMED_SEND, { deliverAs }).finally(queued.resolve);
						if (via === "a timer") setTimeout(send, 0);
						else send();
					});
				},
			);

			await run(s, "First request");
			await settle();
			expect(calls.count).toBe(1);
			expect(s.agent.hasQueuedMessages()).toBe(true);
			expect(s.agent.hasDeliverableQueuedMessages()).toBe(false);

			await run(s, "Next request");
			expect(lastRequestCarries(contexts, [STREAMED_SEND]).counts).toEqual([1]);
		},
	);

	const TYPED_FOLLOW_UP = "Follow-up the person typed while the run streamed";

	// Failure mode: withholding what an extension queued while the refused run streamed also withholds a follow-up the
	// person typed meanwhile; that is explicit input and still runs, as a fresh run.
	it("delivers a follow-up the person types while the refused run streams as a fresh run", async () => {
		const contexts: Context[] = [];
		const queued = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([refusedOnceQueued(queued.promise), recorded(contexts, finish())]);
		const s = start({ agent });
		let typed = false;
		s.subscribe(event => {
			if (typed || event.type !== "message_start" || event.message.role !== "assistant") return;
			typed = true;
			void s.followUp(TYPED_FOLLOW_UP, undefined, PERSON).finally(queued.resolve);
		});

		await run(s, "First request");
		await s.waitForIdle();

		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, TYPED_FOLLOW_UP)).toBe(true);
	});

	const STREAMED_ASIDE = "Aside an extension sent while the run streamed";
	const PEER_MESSAGE = "Peer message during the refused run";
	const peerMessage = (id: string) => ({ id, from: "peer", to: "main", body: PEER_MESSAGE, ts: Date.now() });

	/**
	 * An extension that sends an aside on the first assistant `message_start` (from the listener or from a timer it
	 * sets), then calls `sent` once every send it made settled.
	 */
	function asideSender(via: "listener" | "timer", api: "sendUserMessage" | "sendMessage", sent: () => void) {
		const tracked: { sends?: Promise<unknown>[] } = {};
		const setup: ExtensionFactory = pi => {
			let done = false;
			pi.on("message_start", event => {
				if (done || event.message.role !== "assistant") return;
				done = true;
				const send = () => {
					if (api === "sendUserMessage") void pi.sendUserMessage(STREAMED_ASIDE, { deliverAs: "aside" });
					else
						pi.sendMessage(
							{ customType: "extension-aside", content: STREAMED_ASIDE, display: false },
							{ deliverAs: "aside" },
						);
					void Promise.allSettled(tracked.sends ?? []).then(sent);
				};
				if (via === "timer") setTimeout(send, 0);
				else send();
			});
		};
		return { setup, track: (sends: Promise<unknown>[]) => (tracked.sends = sends) };
	}

	// Failure mode: an extension's aside sent while the run streams waits in the IRC aside queue; the refused run never
	// takes it, and the stranded-aside drain then wakes a turn for it as if it were outside input. It must wait for the
	// next explicit request, which carries it once.
	it.each([
		{ via: "listener", api: "sendUserMessage" },
		{ via: "timer", api: "sendUserMessage" },
		{ via: "listener", api: "sendMessage" },
	] as const)(
		"keeps an aside $api sends from a $via while the refused run streams for the next explicit request",
		async ({ via, api }) => {
			const contexts: Context[] = [];
			const queued = Promise.withResolvers<void>();
			const sender = asideSender(via, api, () => queued.resolve());
			const { s, calls, settle, sends } = await startWithExtension(
				[refusedOnceQueued(queued.promise), recorded(contexts, finish())],
				sender.setup,
			);
			sender.track(sends);

			await run(s, "First request");
			await settle();
			expect(calls.count).toBe(1);
			expect(s.agent.hasDeliverableQueuedMessages()).toBe(false);

			await run(s, "Next request");
			expect(lastRequestCarries(contexts, [STREAMED_ASIDE]).counts).toEqual([1]);
		},
	);

	// Failure mode: a peer IRC message that arrives while the run streams wakes a fresh run after the refusal, and the
	// extension's aside queued in the same run rides that turn instead of waiting for an explicit request.
	it("keeps an extension's aside out of the turn a peer IRC message wakes after the refusal", async () => {
		const contexts: Context[] = [];
		const queued = Promise.withResolvers<void>();
		const live: { session?: AgentSession } = {};
		const sender = asideSender("listener", "sendUserMessage", () => {
			void live.session?.deliverIrcMessage(peerMessage("peer-with-aside")).finally(() => queued.resolve());
		});
		const { s, calls, settle, sends } = await startWithExtension(
			[refusedOnceQueued(queued.promise), recorded(contexts, finish())],
			sender.setup,
		);
		sender.track(sends);
		live.session = s;

		await run(s, "First request");
		await settle();
		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, PEER_MESSAGE)).toBe(true);
		expect(mentions(contexts[0]?.messages, STREAMED_ASIDE)).toBe(false);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [STREAMED_ASIDE]).counts).toEqual([1]);
	});

	// Failure mode: keeping the extension's asides after a refusal also keeps a peer IRC message, which is outside input
	// and still wakes a fresh run, whether it arrives while the refused run streams or after it.
	it.each(["while the refused run streams", "after the refused run"] as const)(
		"wakes a fresh run for a peer IRC message that arrives %s",
		async when => {
			const contexts: Context[] = [];
			const queued = Promise.withResolvers<void>();
			const { agent, calls } = scriptedAgent([refusedOnceQueued(queued.promise), recorded(contexts, finish())]);
			const s = start({ agent });
			if (when === "after the refused run") queued.resolve();
			else {
				let delivered = false;
				s.subscribe(event => {
					if (delivered || event.type !== "message_start" || event.message.role !== "assistant") return;
					delivered = true;
					void s.deliverIrcMessage(peerMessage("peer-during")).finally(() => queued.resolve());
				});
			}

			await run(s, "First request");
			if (when === "after the refused run") await s.deliverIrcMessage(peerMessage("peer-after"));
			await s.waitForIdle();

			expect(calls.count).toBe(2);
			expect(mentions(contexts[0]?.messages, PEER_MESSAGE)).toBe(true);
		},
	);

	const COMMAND_SEND = "User text a command sent while the run streamed";

	// Failure mode: keeping what an extension sends on its own while the refused run streams also keeps what a command
	// the user ran sends while its handler runs; that is the user's input and still goes out, as a fresh run.
	it.each([
		{ name: "an aside", deliverAs: "aside" },
		{ name: "a follow-up", deliverAs: "followUp" },
	] as const)(
		"delivers $name a user command sends while the refused run streams as a fresh run",
		async ({ deliverAs }) => {
			const contexts: Context[] = [];
			const queued = Promise.withResolvers<void>();
			const { s, calls, settle } = await startWithExtension(
				[refusedOnceQueued(queued.promise), recorded(contexts, finish())],
				pi => {
					pi.registerCommand("say", {
						handler: async () => {
							await pi.sendUserMessage(COMMAND_SEND, { deliverAs });
						},
					});
				},
			);
			let ran = false;
			s.subscribe(event => {
				if (ran || event.type !== "message_start" || event.message.role !== "assistant") return;
				ran = true;
				void s.prompt("/say", PERSON).finally(() => queued.resolve());
			});

			await run(s, "First request");
			await settle();

			expect(calls.count).toBe(2);
			expect(mentions(contexts[0]?.messages, COMMAND_SEND)).toBe(true);
		},
	);

	const COMMAND_CUSTOM = "Custom message a command sent while the run streamed";

	/**
	 * A session whose `/note` command sends {@link COMMAND_CUSTOM} as a custom follow-up, from its handler or from a timer
	 * it leaves behind, and a turn that is refused once that send settled.
	 */
	async function startWithNoteCommand(
		from: "handler" | "timer",
		contexts: Context[],
	): Promise<{ s: AgentSession; calls: { count: number }; settle: () => Promise<void> }> {
		const queued = Promise.withResolvers<void>();
		const tracked: { sends?: Promise<unknown>[] } = {};
		const sent = () => void Promise.allSettled(tracked.sends ?? []).then(() => queued.resolve());
		const { s, calls, settle, sends } = await startWithExtension(
			[refusedOnceQueued(queued.promise), recorded(contexts, finish())],
			pi => {
				const send = () =>
					pi.sendMessage(
						{ customType: "command-note", content: COMMAND_CUSTOM, display: false },
						{ deliverAs: "followUp" },
					);
				pi.registerCommand("note", {
					handler: async () => {
						if (from === "timer") {
							setTimeout(() => {
								send();
								sent();
							}, 0);
							return;
						}
						send();
					},
				});
			},
		);
		tracked.sends = sends;
		let ran = false;
		s.subscribe(event => {
			if (ran || event.type !== "message_start" || event.message.role !== "assistant") return;
			ran = true;
			void s.prompt("/note", PERSON).then(() => from === "handler" && sent());
		});
		return { s, calls, settle };
	}

	// Failure mode: the refused route withholds every queued message the user did not author, so a custom follow-up a
	// user command sends while its handler runs, input the user asked for, waits for another request.
	it("delivers a custom follow-up a user command sends while the refused run streams as a fresh run", async () => {
		const contexts: Context[] = [];
		const { s, calls, settle } = await startWithNoteCommand("handler", contexts);

		await run(s, "First request");
		await settle();

		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, COMMAND_CUSTOM)).toBe(true);
	});

	// Failure mode: keeping a user command's custom follow-up deliverable also frees the one a timer the command left
	// sends after its handler returned; that is the extension's own input and waits for the next explicit request.
	it("keeps a custom follow-up a command's leftover timer sends while the refused run streams", async () => {
		const contexts: Context[] = [];
		const { s, calls, settle } = await startWithNoteCommand("timer", contexts);

		await run(s, "First request");
		await settle();
		expect(calls.count).toBe(1);
		expect(s.agent.hasDeliverableQueuedMessages()).toBe(false);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [COMMAND_CUSTOM]).counts).toEqual([1]);
	});

	const GOAL_CONTINUATION = "Continue toward the goal.";

	// Failure mode: a goal continuation (the RPC and interactive goal modes send it as an inside custom prompt) starts a
	// model call after the refused run; it must wait for the next explicit request, which takes it along.
	it("holds a goal continuation after the refusal until the next explicit request", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });

		await run(s, "First request");
		expect(
			await s.promptCustomMessage({ customType: "goal-continuation", content: GOAL_CONTINUATION, display: false }),
		).toBe(false);
		await s.waitForIdle();
		expect(calls.count).toBe(1);

		await run(s, "Next request");
		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, GOAL_CONTINUATION)).toBe(true);
	});

	const AGENT_NOTE = "Notice the agent queued after the refusal";

	// Failure mode: the prompt-path hold also stops a turn the host sends on the session's behalf, a `/compress` round
	// (compress/index.ts `turn`) or a subagent assignment (task executor `dispatchPrompt`), or that turn releases and
	// carries the input the refusal withheld.
	it.each([
		{
			name: "a /compress round",
			options: { expandPromptTemplates: false, synthetic: true, userInitiated: false, hostTurn: true } as const,
		},
		{
			name: "a subagent assignment",
			options: {
				attribution: "agent",
				origin: "inside",
				hostTurn: true,
				runCommands: false,
				throwOnDrop: true,
			} as const,
		},
	])("starts a fresh run for $name after the refusal without the withheld input", async ({ options }) => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });

		await run(s, "First request");
		agent.followUp({
			role: "custom",
			customType: "agent-note",
			content: AGENT_NOTE,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		});
		expect(await s.prompt("Host work after the refusal", options)).toBe(true);
		await s.waitForIdle();

		expect(calls.count).toBe(2);
		expect(contexts.some(context => mentions(context.messages, AGENT_NOTE))).toBe(false);
		expect(agent.hasDeliverableQueuedMessages()).toBe(false);
	});

	const INSIDE_WORK = "Inside work sent after the refusal";

	// Failure mode: an abort after the refused run (the interactive plan review aborts before it opens) ends the hold,
	// so inside input sent after it starts a model call of its own instead of waiting for the next explicit request.
	it("keeps inside input sent after an abort that follows the refusal for the next explicit request", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });

		await run(s, "First request");
		await s.abort();
		expect(await s.prompt(INSIDE_WORK, { origin: "inside" })).toBe(false);
		await s.waitForIdle();
		expect(calls.count).toBe(1);

		await run(s, "Next request");
		expect(contexts.some(context => mentions(context.messages, INSIDE_WORK))).toBe(true);
		const afterExplicit = calls.count;
		expect(await s.prompt("More inside work", { origin: "inside" })).toBe(true);
		await s.waitForIdle();
		expect(calls.count).toBe(afterExplicit + 1);
	});

	// Failure mode: a new session ends the hold, so inside input sent after it runs although no explicit request has
	// carried what the refusal held. A reset never ends a hold: the next explicit request does, carrying it once.
	it("keeps inside input held after a new session until the next explicit request", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });

		await run(s, "First request");
		await s.abort();
		await s.newSession();
		expect(await s.prompt(INSIDE_WORK, { origin: "inside" })).toBe(false);
		await s.waitForIdle();
		expect(calls.count).toBe(1);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [INSIDE_WORK]).counts).toEqual([1]);
	});

	const HELD_WORK = "Held inside work";
	const FIRST_FOLLOW_UP = "First follow-up of the held work";
	const SECOND_FOLLOW_UP = "Second follow-up of the held work";

	/** How often each text occurs in the last request, and whether they occur in the order given. */
	function lastRequestCarries(contexts: Context[], texts: string[]): { counts: number[]; ordered: boolean } {
		const sent = JSON.stringify(contexts.at(-1)?.messages ?? []);
		const positions = texts.map(text => sent.indexOf(text));
		return {
			counts: texts.map(text => sent.split(text).length - 1),
			ordered: positions.every((position, index) => index === 0 || position > positions[index - 1]!),
		};
	}

	// Failure mode: a held prompt keeps its own text but drops the follow-ups it carries, or they go out without it.
	it("keeps a held prompt's follow-ups behind it for the next explicit request", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });

		await run(s, "First request");
		expect(await s.prompt(HELD_WORK, { origin: "inside", followUps: [FIRST_FOLLOW_UP, SECOND_FOLLOW_UP] })).toBe(
			false,
		);
		await s.waitForIdle();
		expect(calls.count).toBe(1);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [HELD_WORK, FIRST_FOLLOW_UP, SECOND_FOLLOW_UP])).toEqual({
			counts: [1, 1, 1],
			ordered: true,
		});
	});

	// Failure mode: a held custom prompt (a goal continuation) keeps its message but drops the follow-ups it carries.
	it("keeps a held custom prompt's follow-ups behind it for the next explicit request", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });

		await run(s, "First request");
		expect(
			await s.promptCustomMessage(
				{ customType: "goal-continuation", content: GOAL_CONTINUATION, display: false },
				{ followUps: [FIRST_FOLLOW_UP] },
			),
		).toBe(false);
		await s.waitForIdle();
		expect(calls.count).toBe(1);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [GOAL_CONTINUATION, FIRST_FOLLOW_UP])).toEqual({
			counts: [1, 1],
			ordered: true,
		});
	});

	/** A custom command that compacts through its context while it runs, or from a timer it leaves behind. */
	function compactingCommand(name: string, later?: PromiseWithResolvers<unknown>): LoadedCustomCommand {
		return {
			path: name,
			resolvedPath: name,
			source: "bundled",
			command: {
				name,
				description: name,
				execute: async (_args, ctx) => {
					if (!("compact" in ctx) || typeof ctx.compact !== "function") throw new Error("compact is missing");
					const compact = ctx.compact;
					if (!later) {
						await compact();
						return;
					}
					// A real timer, as a command leaves one behind: it keeps the handler's async context.
					setTimeout(() => {
						Promise.resolve(compact()).then(
							result => later.resolve(result),
							(error: unknown) => later.resolve(error),
						);
					}, 0);
				},
			},
		};
	}

	// Failure mode: a session without an extension runner binds its command context's `compact` itself, unmarked, so a
	// timer a user-run custom command left behind compacts after the refusal, a model call nobody asked for.
	it("holds a compaction a runner-less custom command's leftover timer asks for after the refusal", async () => {
		const compact = vi.spyOn(SessionMaintenance.prototype, "compact").mockResolvedValue({} as never);
		const later = Promise.withResolvers<unknown>();
		const { agent } = scriptedAgent([refusedTurn, finish()]);
		const s = start({ agent, customCommands: [compactingCommand("compact-later", later)] });

		await run(s, "First request");
		await s.prompt("/compact-later", PERSON);

		expect(await later.promise).toBeInstanceOf(CompactionCancelledError);
		expect(compact).not.toHaveBeenCalled();
	});

	// Failure mode: holding that compaction also holds the one the custom command asks for while it runs.
	it("runs a compaction a runner-less custom command asks for while it runs after the refusal", async () => {
		const compact = vi.spyOn(SessionMaintenance.prototype, "compact").mockResolvedValue({} as never);
		const { agent } = scriptedAgent([refusedTurn, finish()]);
		const s = start({ agent, customCommands: [compactingCommand("compact-now")] });

		await run(s, "First request");
		await s.prompt("/compact-now", PERSON);

		expect(compact).toHaveBeenCalledTimes(1);
	});

	// Failure mode: with queue drains paused when the run is refused (a mode exit's teardown), nothing withholds TTSR's
	// notice, so the turn that starts once drains resume carries it alongside the IRC message that arrived meanwhile.
	it("keeps TTSR's notice out of the turn an IRC message starts once paused queue drains resume", async () => {
		const contexts: Context[] = [];
		const edit = call("call_edit", "mock_edit");
		const { agent, calls } = scriptedAgent(
			[
				stream => {
					const partial = assistant([{ type: "text", text: UNWRAP }, edit], "toolUse");
					stream.push({ type: "start", partial });
					stream.push({ type: "text_delta", contentIndex: 0, delta: UNWRAP, partial });
					stream.push({ type: "toolcall_start", contentIndex: 1, partial });
					stream.push({ type: "toolcall_end", contentIndex: 1, toolCall: edit, partial });
					stream.push({ type: "done", reason: "toolUse", message: partial });
				},
				refusedTurn,
				recorded(contexts, finish()),
			],
			{ tools: [makeTool("mock_edit", "edit applied")] },
		);
		const s = start({ agent, ttsrManager: ttsr(testRule, { interruptMode: "never" }) });
		const teardown = Promise.withResolvers<void>();
		const paused = s.withQueueDrainPaused(() => teardown.promise);

		await run(s, "Write some Rust code");
		await s.deliverIrcMessage({ id: "paused-wake", from: "peer", to: "main", body: "Peer message.", ts: Date.now() });
		await s.waitForIdle();
		expect(calls.count).toBe(2);

		teardown.resolve();
		await paused;
		await s.waitForIdle();

		expect(calls.count).toBe(3);
		expect(mentions(contexts[0]?.messages, "Peer message.")).toBe(true);
		expect(mentions(contexts[0]?.messages, NOTICE)).toBe(false);
		expect(agent.peekFollowUpQueue().filter(isTtsrInjection)).toHaveLength(1);
	});

	const AGENT_NOTICE = "Notice the agent queued while the refused request streamed";

	// Failure mode: the host withholds nothing the agent queued during the refused run, so the run a peer's IRC message
	// starts (input of its own) delivers the agent's notice before any explicit request.
	it("keeps a notice the agent queued during the refused run out of a peer's run until the next explicit request", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent, calls } = scriptedAgent([
			(stream, signal, context, options) => {
				live.session?.agent.followUp({
					role: "custom",
					customType: "agent-notice",
					content: AGENT_NOTICE,
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				});
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, finish()),
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;

		await run(s, "First request");
		await s.deliverIrcMessage({
			id: "peer-after-refusal",
			from: "peer",
			to: "main",
			body: "Peer message.",
			ts: Date.now(),
		});
		await s.waitForIdle();

		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, "Peer message.")).toBe(true);
		expect(mentions(contexts[0]?.messages, AGENT_NOTICE)).toBe(false);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [AGENT_NOTICE]).counts).toEqual([1]);
	});

	const INSIDE_KIND = "inside-notice";
	const INSIDE_NOTICE = "Notice an MCP server or a language server sent after the refusal";

	// Failure mode: an MCP notice or a late diagnostic queued after the refused run starts a turn of its own through the
	// idle yield flush; it waits until an explicit request ends the hold.
	it("keeps an MCP notice or late diagnostic queued after the refusal for the next explicit request", async () => {
		const { agent, calls } = scriptedAgent([refusedTurn, finish(), finish()]);
		const s = start({ agent });
		s.yieldQueue.register<string>(INSIDE_KIND, {
			build: entries => ({
				role: "custom",
				customType: INSIDE_KIND,
				content: entries.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});

		await run(s, "First request");
		s.yieldQueue.enqueue(INSIDE_KIND, INSIDE_NOTICE);
		await scheduler.wait(50);
		await s.waitForIdle();
		expect(calls.count).toBe(1);
		expect(s.yieldQueue.has(INSIDE_KIND)).toBe(true);

		await run(s, "Next request");
		await s.waitForIdle();
		expect(s.yieldQueue.has(INSIDE_KIND)).toBe(false);
		expect(agent.state.messages.filter(message => JSON.stringify(message).includes(INSIDE_NOTICE))).toHaveLength(1);
	});

	const MCP_KIND = "review-mcp";
	const MCP_MARKER = "Marker of an MCP notice queued after the refusal";
	const JOB_KIND = "review-job-result";
	const JOB_RESULT = "Result of a background job that finished after the refusal";

	/** Registers `kind` on the session's yield queue; an `outside` kind stands for a background job's result. */
	function registerYieldKind(s: AgentSession, kind: string, outside = false): void {
		s.yieldQueue.register<string>(kind, {
			build: entries => ({
				role: "custom",
				customType: kind,
				content: entries.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
			...(outside ? { outside: true } : {}),
		});
	}

	// Failure mode: an MCP notice queued after the refusal is held only where the idle flush takes it, so the run a
	// peer's IRC message starts (input of its own) drains it at its aside poll before any explicit request.
	it("keeps an MCP notice queued after the refusal out of a peer's run until the next explicit request", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });
		registerYieldKind(s, MCP_KIND);

		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await scheduler.wait(50);
		await s.waitForIdle();
		expect(calls.count).toBe(1);

		await s.deliverIrcMessage(peerMessage("peer-after-held-notice"));
		await s.waitForIdle();
		expect(contexts.some(context => mentions(context.messages, PEER_MESSAGE))).toBe(true);
		expect(contexts.some(context => mentions(context.messages, MCP_MARKER))).toBe(false);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [MCP_MARKER]).counts).toEqual([1]);
	});

	// Failure mode: as above, for the run a background job's result starts.
	it("keeps an MCP notice queued after the refusal out of a job result's run until the next explicit request", async () => {
		const contexts: Context[] = [];
		const { agent } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });
		registerYieldKind(s, MCP_KIND);
		registerYieldKind(s, JOB_KIND, true);

		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT);
		await s.waitForIdle();
		expect(contexts.some(context => mentions(context.messages, JOB_RESULT))).toBe(true);
		expect(contexts.some(context => mentions(context.messages, MCP_MARKER))).toBe(false);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [JOB_RESULT, MCP_MARKER]).counts).toEqual([1, 1]);
	});

	// Control: a background job's result is outside input, so after the refusal it still starts a run of its own.
	it("delivers a job result queued after the refusal in a run of its own", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });
		registerYieldKind(s, JOB_KIND, true);

		await run(s, "First request");
		await s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT);
		await s.waitForIdle();

		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, JOB_RESULT)).toBe(true);
	});

	// Failure mode: a second refused run releases the first refusal's held MCP notice, or the hold reads only the run
	// that ended last, so an automatic run after the second refusal takes the notice; or a release delivers it twice.
	// The person's refused request released the hold, but the request was refused before any aside poll took the
	// notice, so its refusal holds it again.
	it.each([
		{
			name: "a peer's IRC message",
			second: (s: AgentSession) => s.deliverIrcMessage(peerMessage("peer-refused-too")),
		},
		{ name: "the person's prompt", second: (s: AgentSession) => s.prompt("Person's request refused too", PERSON) },
	])("keeps the first refusal's MCP notice held through a second refused run $name starts", async ({ second }) => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });
		registerYieldKind(s, MCP_KIND);

		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await second(s);
		await s.waitForIdle();
		expect(calls.count).toBe(2);
		expect(s.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorDispatchRefused: true });

		await s.deliverIrcMessage(peerMessage("peer-after-second-refusal"));
		await s.waitForIdle();
		expect(contexts.some(context => mentions(context.messages, PEER_MESSAGE))).toBe(true);
		expect(contexts.some(context => mentions(context.messages, MCP_MARKER))).toBe(false);
		expect(s.yieldQueue.has(MCP_KIND)).toBe(true);

		await run(s, "Next request");
		expect(s.yieldQueue.has(MCP_KIND)).toBe(false);
		expect(lastRequestCarries(contexts, [MCP_MARKER]).counts).toEqual([1]);
	});

	const COMMAND_INPUT = "Input a command the user ran sent while it ran";

	// Failure mode: input a running user command sends is attributed to the agent or arrives through a send the hold
	// reads by attribution, so after the refusal it waits although the person asked for it by running the command.
	it.each<{ name: string; send: (pi: ExtensionAPI, s: AgentSession) => Promise<unknown> }>([
		{
			name: "a custom prompt with a follow-up",
			send: (_pi, s) =>
				s.promptCustomMessage(
					{ customType: "command-prompt", content: "Command prompt", display: false },
					{ followUps: [COMMAND_INPUT] },
				),
		},
		{
			name: "agent-attributed user text",
			send: pi => pi.sendUserMessage(COMMAND_INPUT, { attribution: "agent" }),
		},
		{
			name: "a next-turn custom message with triggerTurn",
			send: async pi =>
				pi.sendMessage(
					{ customType: "command-next-turn", content: COMMAND_INPUT, display: false },
					{ deliverAs: "nextTurn", triggerTurn: true },
				),
		},
	])("starts a run for $name a user command sends while it runs after the refusal", async ({ send }) => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { s, calls, settle } = await startWithExtension([refusedTurn, recorded(contexts, finish())], pi => {
			pi.registerCommand("send", {
				handler: async () => {
					if (live.session) await send(pi, live.session);
				},
			});
		});
		live.session = s;

		await run(s, "First request");
		await s.prompt("/send", PERSON);
		await settle();

		expect(calls.count).toBeGreaterThan(1);
		expect(contexts.some(context => mentions(context.messages, COMMAND_INPUT))).toBe(true);
	});

	const OUTSIDE_FOLLOW_UP = "Follow-up an outside caller sent, attributed to the agent";

	// Failure mode: the refused route withholds a follow-up by its attribution, so an outside caller's agent-attributed
	// custom follow-up sent while the refused run streamed waits for another request.
	it("delivers an outside agent-attributed custom follow-up sent while the refused run streams as a fresh run", async () => {
		const contexts: Context[] = [];
		const queued = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([refusedOnceQueued(queued.promise), recorded(contexts, finish())]);
		const s = start({ agent });
		let sent = false;
		s.subscribe(event => {
			if (sent || event.type !== "message_start" || event.message.role !== "assistant") return;
			sent = true;
			void s
				.sendCustomMessage(
					{ customType: "outside-follow-up", content: OUTSIDE_FOLLOW_UP, display: false, attribution: "agent" },
					{ deliverAs: "followUp", origin: "outside" },
				)
				.finally(queued.resolve);
		});

		await run(s, "First request");
		await s.waitForIdle();

		expect(calls.count).toBe(2);
		expect(mentions(contexts[0]?.messages, OUTSIDE_FOLLOW_UP)).toBe(true);
	});

	/** Resolves on the next assistant `message_start` the session publishes. */
	function nextAssistantStart(s: AgentSession): Promise<void> {
		const started = Promise.withResolvers<void>();
		const unsubscribe = s.subscribe(event => {
			if (event.type !== "message_start" || event.message.role !== "assistant") return;
			unsubscribe();
			started.resolve();
		});
		return started.promise;
	}

	const RACED_WORK = "Inside work submitted while a peer's run streamed";

	// Failure mode: inside input passes the entry check while a peer's run streams, waits that run out, and then starts
	// a model call of its own although the peer's run ended refused while it waited.
	it("keeps inside input that waited out a run which ended refused for the next explicit request", async () => {
		const contexts: Context[] = [];
		const refuse = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([
			finish(),
			refusedOnceQueued(refuse.promise),
			recorded(contexts, finish()),
			recorded(contexts, finish()),
		]);
		const s = start({ agent });

		await run(s, "First request");
		const streaming = nextAssistantStart(s);
		await s.deliverIrcMessage(peerMessage("peer-before-race"));
		await streaming;
		const prompting = s.prompt(RACED_WORK, { origin: "inside" });
		await scheduler.yield();
		refuse.resolve();
		expect(await prompting).toBe(false);
		await s.waitForIdle();

		expect(calls.count).toBe(2);
		expect(s.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorDispatchRefused: true });

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [RACED_WORK]).counts).toEqual([1]);
	});

	// Failure mode: a side turn checks the refusal only at its entry, so one that started while the run streamed sends
	// its request after that run ended refused.
	it("stops an ephemeral turn whose preparation outlasts a run that ends refused before it sends", async () => {
		const refuse = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([refusedOnceQueued(refuse.promise), finish(), finish()]);
		const side = recordedSideStream();
		const s = start({ agent, sideStreamFn: side.sideStreamFn });
		const streaming = nextAssistantStart(s);
		const running = s.prompt("First request", PERSON);
		await streaming;

		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const prepare = SessionMemory.prototype.prepareMemoryRequest;
		vi.spyOn(SessionMemory.prototype, "prepareMemoryRequest").mockImplementationOnce(async function (
			this: SessionMemory,
			...args: Parameters<SessionMemory["prepareMemoryRequest"]>
		) {
			preparing.resolve();
			await release.promise;
			return prepare.apply(this, args);
		});
		const sideTurn = s
			.runEphemeralTurn({ promptText: "Side question asked while the run streamed", tools: false })
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		await preparing.promise;
		refuse.resolve();
		await running;
		await s.waitForIdle();
		release.resolve();

		const result = await sideTurn;
		expect(side.requests).toHaveLength(0);
		expect(String(result)).toContain("Ephemeral turn waits for an explicit request");
		expect(calls.count).toBe(1);
	});

	const STREAMED_MAIN = "Inside prompt queued while the refused run streamed";
	const STREAMED_COMPANION = "Follow-up of the inside prompt queued while the refused run streamed";

	// Failure mode: a streaming inside prompt's leading message is withheld after the refusal, but its follow-ups are
	// queued without its origin and start a model call of their own.
	it("keeps a streaming inside prompt's follow-ups with it for the next explicit request", async () => {
		const contexts: Context[] = [];
		const queued = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([
			refusedOnceQueued(queued.promise),
			recorded(contexts, finish()),
			recorded(contexts, finish()),
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		let sent = false;
		s.subscribe(event => {
			if (sent || event.type !== "message_start" || event.message.role !== "assistant") return;
			sent = true;
			void s
				.prompt(STREAMED_MAIN, { origin: "inside", streamingBehavior: "followUp", followUps: [STREAMED_COMPANION] })
				.finally(queued.resolve);
		});

		await run(s, "First request");
		await s.waitForIdle();
		expect(calls.count).toBe(1);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [STREAMED_MAIN, STREAMED_COMPANION]).counts).toEqual([1, 1]);
	});

	const UNWIND_PROMPT = "Prompt the person sent while the refused run unwound";
	const UNWIND_SOURCE = "concurrent-unwinding-refusal";

	/** The notice the agent queues during the run that is then refused: input that refusal holds back. */
	const queueAgentNotice = (s: AgentSession | undefined) =>
		s?.agent.followUp({
			role: "custom",
			customType: "agent-notice",
			content: AGENT_NOTICE,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		});

	/**
	 * Starts the person's first request, whose run accepts a refusal and then waits on `unwind` before it ends; sends
	 * the person's prompt in that window, then ends the run and waits for the session to settle.
	 */
	async function promptWhileRefusedRunUnwinds(
		s: AgentSession,
		accepted: Promise<void>,
		unwind: PromiseWithResolvers<void>,
	): Promise<void> {
		const running = s.prompt("First request", PERSON);
		await accepted;
		await s.prompt(UNWIND_PROMPT, { ...PERSON, streamingBehavior: "followUp" });
		unwind.resolve();
		await running;
		await s.waitForIdle();
		expect(s.messages.some(message => message.role === "assistant" && message.errorDispatchRefused)).toBe(true);
	}

	// Failure mode: the person's prompt arrives after the run accepted its refusal but before the run ends; its release
	// runs before the refusal is the latest run's, so once the run ends the held input is withheld again and the
	// person's run goes without it. The refusal here is the transport's: the request's `beforeDispatch` admission
	// refuses a frame, and the transport records it in the run's record.
	it("carries the held input with a person's prompt sent while a run its transport admission refused unwinds", async () => {
		const accepted = Promise.withResolvers<void>();
		const unwind = Promise.withResolvers<void>();
		const live: { session?: AgentSession } = {};
		registerMockApi(UNWIND_SOURCE);
		try {
			const provider = createMockModel({
				responses: [
					async (_context, options) => {
						queueAgentNotice(live.session);
						const admit = options?.beforeDispatch;
						if (!admit) throw new Error("no admission was offered");
						try {
							admit();
						} catch (error) {
							accepted.resolve();
							await unwind.promise;
							throw error;
						}
						throw new Error("the frame was admitted");
					},
				],
				handler: { content: ["answered"] },
			});
			// The request is admitted; the frame its response sends is refused.
			const admission = refusingAdmission(REFUSAL, 2);
			const agent = makeAgent(
				(_model, context, options) =>
					streamSimple(provider, context, { ...options, beforeDispatch: admission.beforeDispatch }),
				[],
			);
			const s = start({ agent });
			live.session = s;

			await promptWhileRefusedRunUnwinds(s, accepted.promise, unwind);

			expect(provider.calls.length).toBeGreaterThan(1);
			const contexts = provider.calls.map(entry => entry.context);
			expect(lastRequestCarries(contexts, [UNWIND_PROMPT, AGENT_NOTICE]).counts).toEqual([1, 1]);
		} finally {
			unregisterCustomApis(UNWIND_SOURCE);
		}
	});

	/**
	 * A session whose run makes a tool call (the tool queues the agent's notice), after which the usage preflight
	 * refuses the run's next request: the refusal is accepted, then the run waits on `unwind` before it ends. The
	 * first `earlierRuns` runs only answer.
	 */
	function startUsageRefusedRun(
		config: Partial<AgentSessionConfig> = {},
		{ earlierRuns = 0, armWarming = false }: { earlierRuns?: number; armWarming?: boolean } = {},
	) {
		const contexts: Context[] = [];
		const accepted = Promise.withResolvers<void>();
		const unwind = Promise.withResolvers<void>();
		const live: { session?: AgentSession } = {};
		let deny = false;
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async (_signal, _confirmer, onDenial) => {
				if (!deny) return false;
				deny = false;
				onDenial?.(REFUSAL);
				accepted.resolve();
				await unwind.promise;
				throw REFUSAL;
			},
		);
		const { agent, calls } = scriptedAgent(
			[
				...Array.from({ length: earlierRuns }, () => finish()),
				(stream, signal, context, options) => {
					// The request arms the session's cache warmer as the session's stream function does.
					if (armWarming && live.session) {
						live.session.startCacheWarming(MODEL, context, options ?? {});
						live.session.markPromptCacheDispatched(context);
					}
					toolCallTurn([call("call_probe", "probe")])(stream, signal, context, options);
				},
				recorded(contexts, finish()),
				recorded(contexts, finish()),
			],
			{
				tools: [
					makeTool("probe", "probed", () => {
						queueAgentNotice(live.session);
						deny = true;
					}),
				],
			},
		);
		const s = start({ agent, settings: Settings.isolated({ "retry.usageAwareFallback": true }), ...config });
		live.session = s;
		return { s, calls, contexts, accepted: accepted.promise, unwind };
	}

	// Failure mode: as above, for a refusal the usage preflight before the run's next request records.
	it("carries the held input with a person's prompt sent while a run its usage preflight refused unwinds", async () => {
		const { s, calls, contexts, accepted, unwind } = startUsageRefusedRun();

		await promptWhileRefusedRunUnwinds(s, accepted, unwind);

		expect(calls.count).toBeGreaterThan(1);
		expect(lastRequestCarries(contexts, [UNWIND_PROMPT, AGENT_NOTICE]).counts).toEqual([1, 1]);
	});

	// Failure mode: the side-call hold reads only the run that ended last, so while a run that accepted its refusal
	// still unwinds an automatic ephemeral turn sends its request.
	it("holds an ephemeral turn started while a run its usage preflight refused unwinds", async () => {
		const side = recordedSideStream();
		const { s, accepted, unwind } = startUsageRefusedRun({ sideStreamFn: side.sideStreamFn });
		const running = s.prompt("First request", PERSON);
		await accepted;
		expect(s.agent.refusalGeneration).toBe(1);
		expect(s.isStreaming).toBe(true);

		const result = await s
			.runEphemeralTurn({ promptText: "automatic after accepted usage refusal", tools: false })
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		unwind.resolve();
		await running;
		await s.waitForIdle();

		expect(side.requests).toHaveLength(0);
		expect(String(result)).toContain("Ephemeral turn waits for an explicit request");
	});

	// Failure mode: as above, for an automatic compaction request.
	it("holds a compaction started while a run its usage preflight refused unwinds", async () => {
		const side = recordedSideStream();
		const { s, accepted, unwind } = startUsageRefusedRun(
			{
				sideStreamFn: side.sideStreamFn,
				settings: Settings.isolated({ "retry.usageAwareFallback": true, "compaction.keepRecentTokens": 1 }),
			},
			{ earlierRuns: 2 },
		);
		await run(s, "Earlier request");
		await run(s, "Another earlier request");
		const running = s.prompt("First request", PERSON);
		await accepted;

		const compacting = s.compact().then(
			() => undefined,
			(error: unknown) => error,
		);
		await scheduler.yield();
		unwind.resolve();
		await running;
		await s.waitForIdle();
		const result = await compacting;

		expect(side.requests).toHaveLength(0);
		expect(result).toBeInstanceOf(CompactionCancelledError);
	});

	// Failure mode: a warm refresh scheduled before the run accepted its refusal fires while the run unwinds; only the
	// refused route after the run's end stops the warmer, so the refresh, a model call, is sent first.
	it("sends no cache-warming refresh whose timer fires while a run its usage preflight refused unwinds", async () => {
		const warmRequests: Context[] = [];
		const warmer = new CacheWarmer({
			stream: (_model, context) => {
				warmRequests.push(context);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => finish()(stream, undefined, context));
				return stream;
			},
			getPromptTokens: () => 100_000,
			getMode: () => "streaming",
		});
		// The armed refresh timer is fired by the test, at the point it chooses; every shorter timer runs as usual.
		const refreshTimers = new Map<object, () => void>();
		const setTimer = globalThis.setTimeout;
		const clearTimer = globalThis.clearTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			if (typeof handler !== "function" || (delay ?? 0) < 60_000) return setTimer(handler, delay, ...args);
			const handle = { ref() {}, unref() {}, hasRef: () => false, refresh() {} };
			refreshTimers.set(handle, () => handler(...args));
			return handle;
		}) as unknown as typeof setTimeout);
		vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle: Parameters<typeof clearTimeout>[0]) => {
			if (!(handle && typeof handle === "object" && refreshTimers.delete(handle))) clearTimer(handle);
		}) as typeof clearTimeout);
		const { s, accepted, unwind } = startUsageRefusedRun({ cacheWarmer: warmer }, { armWarming: true });
		const running = s.prompt("First request", PERSON);
		await accepted;
		expect(s.cacheWarmingStatus?.state).toBe("scheduled");
		const armed = [...refreshTimers.values()];
		expect(armed).toHaveLength(1);

		armed[0]!();
		for (let tick = 0; tick < 20; tick++) await scheduler.yield();
		const sentWhileUnwinding = warmRequests.length;
		unwind.resolve();
		await running;
		await s.waitForIdle();

		expect(sentWhileUnwinding).toBe(0);
		expect(s.cacheWarmingStatus).toMatchObject({ state: "inactive", reason: "agent run refused" });
	});

	const ABORTED_UNWIND_PROMPT = "Prompt without authority sent after the refused run's unwind was aborted";

	// Failure mode: an abort while the refused run unwinds drops its accepted refusal, so automatic work starts after
	// it. An abort is no authority: only explicit input, or a new transcript, ends the refusal's hold.
	it("keeps a refusal the run accepted through an abort while it unwinds", async () => {
		const side = recordedSideStream();
		const { s, calls, contexts, accepted, unwind } = startUsageRefusedRun({ sideStreamFn: side.sideStreamFn });
		registerYieldKind(s, MCP_KIND);
		const running = s.prompt("First request", PERSON);
		await accepted;
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		const aborting = s.abort();
		unwind.resolve();
		await aborting;
		await running;
		await s.waitForIdle();
		expect(s.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorDispatchRefused: true });
		const requests = calls.count;

		const result = await s.runEphemeralTurn({ promptText: "automatic after the aborted unwind", tools: false }).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(side.requests).toHaveLength(0);
		expect(String(result)).toContain("Ephemeral turn waits for an explicit request");
		expect(await s.prompt(ABORTED_UNWIND_PROMPT)).toBe(false);
		await s.waitForIdle();
		expect(calls.count).toBe(requests);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [AGENT_NOTICE, ABORTED_UNWIND_PROMPT, MCP_MARKER]).counts).toEqual([1, 1, 1]);
	});

	const BLOCKED_ENTRY = "Explicit request whose start the usage check blocks";

	// Failure mode: explicit input releases what the refusal held when it enters, before the usage check decides whether
	// its run starts; when that check blocks the start, the released input waits deliverable, and an automatic run
	// (a queue drain, an unmarked prompt, a peer's IRC message) takes it. Held input is released by the explicit run
	// that carries it, and a retry drops the refused reply only as its run starts, so the refusal stays in force. A
	// blocked follow-up or steer stays queued: the run that takes it, here the peer's, sends the held input after it.
	it.each<{ name: string; enter: (s: AgentSession) => Promise<unknown>; queued: boolean }>([
		{ name: "a typed prompt", enter: s => s.prompt(BLOCKED_ENTRY, PERSON), queued: false },
		{ name: "a follow-up typed while idle", enter: s => s.followUp(BLOCKED_ENTRY, undefined, PERSON), queued: true },
		{ name: "a steer typed while idle", enter: s => s.steer(BLOCKED_ENTRY, undefined, PERSON), queued: true },
		{ name: "a continue", enter: s => s.resume(), queued: false },
		{ name: "a retry", enter: s => s.retry(), queued: false },
	])("keeps held input held when the usage check blocks the start of $name", async ({ enter, queued }) => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		let deny = false;
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async (_signal, _confirmer, onDenial) => {
				if (!deny) return false;
				deny = false;
				onDenial?.(REFUSAL);
				throw REFUSAL;
			},
		);
		const { agent } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, finish()),
		]);
		const s = start({ agent, settings: Settings.isolated({ "retry.usageAwareFallback": true }) });
		live.session = s;
		registerYieldKind(s, MCP_KIND);

		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		deny = true;
		await enter(s).catch(() => undefined);
		await s.waitForIdle();
		expect(deny).toBe(false);
		expect(await s.prompt("Prompt without authority after the blocked entry")).toBe(false);
		await s.waitForIdle();
		await s.deliverIrcMessage(peerMessage("peer-after-blocked-entry"));
		await s.waitForIdle();

		expect(contexts.some(context => mentions(context.messages, PEER_MESSAGE))).toBe(true);
		if (queued) {
			const taken = contexts.findIndex(context => mentions(context.messages, BLOCKED_ENTRY));
			expect(taken).toBeGreaterThanOrEqual(0);
			for (const held of [AGENT_NOTICE, MCP_MARKER]) {
				expect(contexts.slice(0, taken).some(context => mentions(context.messages, held))).toBe(false);
				expect(lastRequestCarries([contexts[taken]!], [BLOCKED_ENTRY, held]).ordered).toBe(true);
			}
			expect(lastRequestCarries(contexts, [BLOCKED_ENTRY, AGENT_NOTICE, MCP_MARKER]).counts).toEqual([1, 1, 1]);
			return;
		}
		expect(contexts.some(context => mentions(context.messages, AGENT_NOTICE))).toBe(false);
		expect(contexts.some(context => mentions(context.messages, MCP_MARKER))).toBe(false);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [AGENT_NOTICE, MCP_MARKER]).counts).toEqual([1, 1]);
	});

	const HELD_NEXT_TURN = "Next-turn context an extension sent after the refusal, without authority";

	// Failure mode: an explicit prompt's setup takes what the refusal held (the pending next-turn messages it folds into
	// the run) and then stops before its run starts; what it took is lost, or released to the next automatic run.
	// It is held again, with its marks and in its order, for the next explicit request that runs.
	it.each<{ name: string; stop: (s: AgentSession) => void }>([
		{
			name: "an abort",
			stop: s => {
				void s.abort();
			},
		},
		{
			name: "a compaction failure",
			stop: () => {
				throw new Error("pre-prompt compaction failed");
			},
		},
	])("holds again what an explicit prompt's setup took when $name stops it", async ({ stop }) => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		// A turn an extension asks for itself after the refusal waits as a held pending next-turn message.
		await s.sendCustomMessage(
			{ customType: "held-next-turn", content: HELD_NEXT_TURN, display: false },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		let stopping = true;
		const compact = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			...args: Parameters<SessionMaintenance["runPrePromptCompactionIfNeeded"]>
		) {
			if (stopping && live.session) {
				stopping = false;
				stop(live.session);
			}
			return compact.apply(this, args);
		});

		await s.prompt("Explicit prompt whose setup stops", PERSON).catch(() => undefined);
		await s.waitForIdle();
		expect(stopping).toBe(false);
		expect(await s.prompt("Prompt without authority after the stopped setup")).toBe(false);
		await s.waitForIdle();
		await s.deliverIrcMessage(peerMessage("peer-after-stopped-setup"));
		await s.waitForIdle();
		const automatic = contexts.slice();

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [HELD_NEXT_TURN, AGENT_NOTICE, MCP_MARKER]).counts).toEqual([1, 1, 1]);
		expect(automatic.some(context => mentions(context.messages, PEER_MESSAGE))).toBe(true);
		for (const held of [HELD_NEXT_TURN, AGENT_NOTICE, MCP_MARKER]) {
			expect(automatic.some(context => mentions(context.messages, held))).toBe(false);
		}
	});

	const SETUP_PROMPT = "Explicit prompt whose setup waits while outside input arrives";

	// Failure mode: while an explicit prompt's setup waits, a peer's IRC message or a job result starts a run of its own
	// that takes what the refusal held, released for the person's run. Those runs wait for the person's run, which
	// carries the held input once; it releases it as it claims the agent.
	it("keeps held input out of runs that outside input starts while an explicit prompt's setup waits", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		registerYieldKind(s, MCP_KIND);
		registerYieldKind(s, JOB_KIND, true);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.sendCustomMessage(
			{ customType: "held-next-turn", content: HELD_NEXT_TURN, display: false },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		const waiting = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const compact = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async function (
			this: SessionMaintenance,
			...args: Parameters<SessionMaintenance["runPrePromptCompactionIfNeeded"]>
		) {
			waiting.resolve();
			await proceed.promise;
			return compact.apply(this, args);
		});

		const prompting = s.prompt(SETUP_PROMPT, PERSON);
		await waiting.promise;
		await s.deliverIrcMessage(peerMessage("peer-during-setup"));
		const result = s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT);
		await scheduler.wait(50);
		proceed.resolve();
		await prompting;
		await result;
		await s.waitForIdle();

		const personal = contexts.findIndex(context => mentions(context.messages, SETUP_PROMPT));
		expect(personal).toBeGreaterThanOrEqual(0);
		for (const held of [HELD_NEXT_TURN, AGENT_NOTICE, MCP_MARKER]) {
			expect(contexts.slice(0, personal).some(context => mentions(context.messages, held))).toBe(false);
		}
		expect(lastRequestCarries(contexts, [HELD_NEXT_TURN, AGENT_NOTICE, MCP_MARKER]).counts).toEqual([1, 1, 1]);
		expect(contexts.some(context => mentions(context.messages, PEER_MESSAGE))).toBe(true);
		expect(contexts.some(context => mentions(context.messages, JOB_RESULT))).toBe(true);
	});

	const KEPT_PROMPT = "Prompt without authority the refusal keeps for an explicit request";

	/**
	 * After a refused run, the agent's notice and an MCP notice are held and a prompt without authority waits withheld;
	 * then a peer's run streams until it is aborted. Resolves once that run streams.
	 */
	async function startStreamingWithHeldInput(contexts: Context[]): Promise<AgentSession> {
		const live: { session?: AgentSession } = {};
		const streaming = Promise.withResolvers<void>();
		const { agent } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, (stream, signal) => {
				stream.push({ type: "start", partial: msg("") });
				onAbort(stream, signal, msg("", "aborted"));
				streaming.resolve();
			}),
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		registerYieldKind(s, MCP_KIND);
		registerYieldKind(s, JOB_KIND, true);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		expect(await s.prompt(KEPT_PROMPT)).toBe(false);
		await s.deliverIrcMessage(peerMessage("peer-streaming"));
		await streaming.promise;
		return s;
	}

	// Failure mode: a resume that interrupts a run to send queued input releases what was held before its abort ends,
	// for the drain the abort starts; a job result or a peer's IRC message that arrives meanwhile starts a run of its
	// own first, and that run takes the released input.
	it("keeps input a resume released for its drain out of runs that start during its abort", async () => {
		const contexts: Context[] = [];
		const s = await startStreamingWithHeldInput(contexts);

		const resuming = s.resume();
		const result = s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT);
		await s.deliverIrcMessage(peerMessage("peer-during-abort"));
		await resuming;
		await result;
		await s.waitForIdle();

		const drain = contexts.findIndex(context => mentions(context.messages, KEPT_PROMPT));
		expect(drain).toBeGreaterThanOrEqual(0);
		for (const held of [AGENT_NOTICE, MCP_MARKER]) {
			expect(contexts.slice(0, drain).some(context => mentions(context.messages, held))).toBe(false);
		}
		expect(lastRequestCarries(contexts, [KEPT_PROMPT, AGENT_NOTICE, MCP_MARKER]).counts).toEqual([1, 1, 1]);
		expect(contexts.some(context => mentions(context.messages, JOB_RESULT))).toBe(true);
	});

	// Failure mode: a resume's release waits for a queue drain, and no drain starts while queue drains are paused; the
	// released input waits deliverable, and the run a peer's IRC message starts takes it. A resume is an explicit request
	// of its own: its continuation, not a drain, carries what was held once, and the peer's run carries none of it.
	it("sends held input in a resume's own run while queue drains are paused, not a peer's", async () => {
		const contexts: Context[] = [];
		const s = await startStreamingWithHeldInput(contexts);

		await s.withQueueDrainPaused(async () => {
			await s.resume();
			await s.deliverIrcMessage(peerMessage("peer-while-paused"));
			await s.waitForIdle();
			const resumed = contexts.findIndex(context => mentions(context.messages, KEPT_PROMPT));
			expect(resumed).toBe(1);
			for (const held of [AGENT_NOTICE, MCP_MARKER]) {
				expect(contexts.slice(0, resumed).some(context => mentions(context.messages, held))).toBe(false);
			}
			expect(lastRequestCarries([contexts[resumed]!], [KEPT_PROMPT, AGENT_NOTICE, MCP_MARKER]).counts).toEqual([
				1, 1, 1,
			]);
		});
		await s.waitForIdle();

		expect(lastRequestCarries(contexts, [KEPT_PROMPT, AGENT_NOTICE, MCP_MARKER]).counts).toEqual([1, 1, 1]);
	});

	// Failure mode: an abort resets the in-flight state while an aborted explicit prompt's setup still waits (an await
	// that ignores the abort) and has not yet put back what it took; a job result's run starts in that gap and takes it,
	// or it is lost. Own runs wait for that setup to settle; the next explicit prompt carries everything once.
	it("keeps what an aborted prompt's setup took out of a job result's run until that setup settles", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		registerYieldKind(s, MCP_KIND);
		registerYieldKind(s, JOB_KIND, true);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.sendCustomMessage(
			{ customType: "held-next-turn", content: HELD_NEXT_TURN, display: false },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		const waiting = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const compact = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async function (
			this: SessionMaintenance,
			...args: Parameters<SessionMaintenance["runPrePromptCompactionIfNeeded"]>
		) {
			// Ignores the abort: the setup goes on waiting after the session aborted.
			waiting.resolve();
			await proceed.promise;
			return compact.apply(this, args);
		});

		const prompting = s.prompt("Explicit prompt aborted during its setup", PERSON).catch(() => undefined);
		await waiting.promise;
		await s.abort();
		const result = s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT);
		await scheduler.wait(50);
		proceed.resolve();
		await prompting;
		await result;
		await s.waitForIdle();
		const automatic = contexts.slice();

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [HELD_NEXT_TURN, AGENT_NOTICE, MCP_MARKER]).counts).toEqual([1, 1, 1]);
		expect(automatic.some(context => mentions(context.messages, JOB_RESULT))).toBe(true);
		for (const held of [HELD_NEXT_TURN, AGENT_NOTICE, MCP_MARKER]) {
			expect(automatic.some(context => mentions(context.messages, held))).toBe(false);
		}
	});

	const HELD_USER_TEXT = "User text an extension sent after the refusal, without authority";
	const EXPLICIT_FOLLOW_UP = "Follow-up the person typed after the refusal";

	// Failure mode: an explicit follow-up's drain releases what the refusal held as it claims the agent, then a dequeue
	// hook fails before its run starts; nothing holds the released input again, so the run a peer's IRC message starts
	// takes the held user text, the agent's notice and the MCP notice with the peer's message. The follow-up is still
	// queued: the peer's run takes it at its end and only then sends the held input, once.
	it("sends held input only after an explicit follow-up whose dequeue hook failed, in the run that takes it", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent, calls } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.sendUserMessage(HELD_USER_TEXT);
		let failing = true;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			if (failing) throw new Error("dequeue hook failed");
		});

		await s.followUp(EXPLICIT_FOLLOW_UP, undefined, PERSON);
		await s.waitForIdle();
		failing = false;
		expect(calls.count).toBe(1);
		await s.deliverIrcMessage(peerMessage("peer-after-failed-dequeue"));
		await s.waitForIdle();

		expect(mentions(contexts[0]?.messages ?? [], PEER_MESSAGE)).toBe(true);
		const taken = contexts.findIndex(context => mentions(context.messages, EXPLICIT_FOLLOW_UP));
		expect(taken).toBeGreaterThan(0);
		for (const held of [HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER]) {
			expect(contexts.slice(0, taken).some(context => mentions(context.messages, held))).toBe(false);
			expect(lastRequestCarries([contexts[taken]!], [EXPLICIT_FOLLOW_UP, held]).ordered).toBe(true);
		}
		expect(
			lastRequestCarries(contexts, [EXPLICIT_FOLLOW_UP, HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER]).counts,
		).toEqual([1, 1, 1, 1]);
	});

	const LATE_MCP_MARKER = "Marker of an MCP notice queued while the follow-up's drain started";

	// Failure mode: as above, but a dequeue hook withdraws the person's follow-up while the drain starts, so the drain
	// ends with nothing to deliver and no run; the MCP notice its claim released, and one queued while the drain started,
	// go out in the run a peer's IRC message starts.
	it("holds again what an explicit follow-up released when a dequeue hook withdraws it before its run starts", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		let withdrawing = true;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			if (!withdrawing) return;
			withdrawing = false;
			s.removeQueuedMessage(EXPLICIT_FOLLOW_UP, "followUp");
			s.yieldQueue.enqueue(MCP_KIND, LATE_MCP_MARKER);
		});

		await s.followUp(EXPLICIT_FOLLOW_UP, undefined, PERSON);
		await s.waitForIdle();
		expect(withdrawing).toBe(false);
		expect(calls.count).toBe(1);
		await s.deliverIrcMessage(peerMessage("peer-after-withdrawn-follow-up"));
		await s.waitForIdle();
		const automatic = contexts.slice();

		await run(s, "Next request");
		expect(automatic.some(context => mentions(context.messages, PEER_MESSAGE))).toBe(true);
		for (const held of [MCP_MARKER, LATE_MCP_MARKER]) {
			expect(automatic.some(context => mentions(context.messages, held))).toBe(false);
		}
		expect(lastRequestCarries(contexts, [MCP_MARKER, LATE_MCP_MARKER]).counts).toEqual([1, 1]);
	});

	const OWN_FOLLOW_UP = "Follow-up an extension relayed for an outside caller after the refusal";

	// Failure mode: the person's follow-up arrives while the drain of an own follow-up has claimed the agent but its run
	// has not started (its dequeue hook still waits); the follow-up releases what the refusal held for that run, the
	// hook then fails, and nothing holds the released input again, so an automatic run takes the MCP notice. Both
	// follow-ups are still queued: the peer's run takes them and sends the held input only after the person's one.
	it("sends held input only after the person's follow-up typed during a claim that then started no run", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent, calls } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.sendUserMessage(HELD_USER_TEXT);
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		let waiting = true;
		let failing = true;
		agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (!failing) return;
			if (waiting) {
				waiting = false;
				entered.resolve();
				await proceed.promise;
			}
			throw new Error("dequeue hook failed");
		});

		await s.sendUserMessage(OWN_FOLLOW_UP, { deliverAs: "followUp", origin: "outside" });
		await entered.promise;
		await s.followUp(EXPLICIT_FOLLOW_UP, undefined, PERSON);
		proceed.resolve();
		await s.waitForIdle();
		failing = false;
		expect(calls.count).toBe(1);
		await s.deliverIrcMessage(peerMessage("peer-after-failed-claim"));
		await s.waitForIdle();

		expect(mentions(contexts[0]?.messages ?? [], PEER_MESSAGE)).toBe(true);
		const taken = contexts.findIndex(context => mentions(context.messages, EXPLICIT_FOLLOW_UP));
		expect(taken).toBeGreaterThan(0);
		for (const held of [HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER]) {
			expect(contexts.slice(0, taken).some(context => mentions(context.messages, held))).toBe(false);
			expect(lastRequestCarries([contexts[taken]!], [EXPLICIT_FOLLOW_UP, held]).ordered).toBe(true);
		}
		expect(
			lastRequestCarries(contexts, [OWN_FOLLOW_UP, EXPLICIT_FOLLOW_UP, HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER])
				.counts,
		).toEqual([1, 1, 1, 1, 1]);
	});

	// Failure mode: an explicit follow-up's drain fails at its claim (a dequeue hook throws), and the failed claim spends
	// the follow-up's release; the follow-up is still queued, and the drain an own follow-up starts later takes it
	// without what the refusal held. The release stays with the queued follow-up: the run that takes it carries the held
	// input once.
	it("carries held input with an explicit follow-up whose claim failed in the run that takes it, an own follow-up's drain", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const { agent, calls } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.sendUserMessage(HELD_USER_TEXT);
		let failing = true;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			if (failing) throw new Error("dequeue hook failed");
		});

		await s.followUp(EXPLICIT_FOLLOW_UP, undefined, PERSON);
		await s.waitForIdle();
		failing = false;
		expect(calls.count).toBe(1);
		await s.sendUserMessage(OWN_FOLLOW_UP, { deliverAs: "followUp", origin: "outside" });
		await s.waitForIdle();

		expect(contexts.some(context => mentions(context.messages, OWN_FOLLOW_UP))).toBe(true);
		expect(
			lastRequestCarries(contexts, [EXPLICIT_FOLLOW_UP, HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER]).counts,
		).toEqual([1, 1, 1, 1]);
	});

	/**
	 * After a refused run, the person's follow-up starts a drain whose dequeue hook waits on `proceed` and then throws,
	 * so the drain's claim of the agent starts no run. Resolves once the hook waits.
	 */
	async function claimThatStartsNoRun(s: AgentSession, proceed: Promise<void>): Promise<void> {
		const entered = Promise.withResolvers<void>();
		let waiting = true;
		s.agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (!waiting) return;
			waiting = false;
			entered.resolve();
			await proceed;
			throw new Error("dequeue hook failed");
		});
		await s.followUp(EXPLICIT_FOLLOW_UP, undefined, PERSON);
		await entered.promise;
	}

	// Failure mode: while an explicit drain has claimed the agent but not started its run, the refusal reads as ended,
	// so an automatic ephemeral turn sends its request; the claim then starts no run, and that model call had no
	// authority. The refusal stands until a run starts.
	it("holds an automatic ephemeral turn started while a claim after the refusal has not started its run", async () => {
		const side = recordedSideStream();
		const { agent, calls } = scriptedAgent([refusedTurn, finish()]);
		const s = start({ agent, sideStreamFn: side.sideStreamFn });
		await run(s, "First request");
		const proceed = Promise.withResolvers<void>();
		await claimThatStartsNoRun(s, proceed.promise);

		const result = await s.runEphemeralTurn({ promptText: "automatic during the claim", tools: false }).then(
			() => undefined,
			(error: unknown) => error,
		);
		proceed.resolve();
		await s.waitForIdle();

		expect(side.requests).toHaveLength(0);
		expect(String(result)).toContain("Ephemeral turn waits for an explicit request");
		expect(calls.count).toBe(1);
	});

	// Failure mode: as above, for a cache-warming refresh whose timer fires during the claim. Warming is armed here the
	// way the session's stream function arms it when it sends a request.
	it("sends no cache-warming refresh whose timer fires while a claim after the refusal has not started its run", async () => {
		const warmRequests: Context[] = [];
		const warmer = new CacheWarmer({
			stream: (_model, context) => {
				warmRequests.push(context);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => finish()(stream, undefined, context));
				return stream;
			},
			getPromptTokens: () => 100_000,
			getMode: () => "streaming",
		});
		const refreshTimers = new Map<object, () => void>();
		const setTimer = globalThis.setTimeout;
		const clearTimer = globalThis.clearTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			if (typeof handler !== "function" || (delay ?? 0) < 60_000) return setTimer(handler, delay, ...args);
			const handle = { ref() {}, unref() {}, hasRef: () => false, refresh() {} };
			refreshTimers.set(handle, () => handler(...args));
			return handle;
		}) as unknown as typeof setTimeout);
		vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle: Parameters<typeof clearTimeout>[0]) => {
			if (!(handle && typeof handle === "object" && refreshTimers.delete(handle))) clearTimer(handle);
		}) as typeof clearTimeout);
		const sent: { context?: Context; options?: SimpleStreamOptions } = {};
		const { agent } = scriptedAgent([
			(stream, signal, context, options) => {
				sent.context = context;
				sent.options = options;
				refusedTurn(stream, signal, context, options);
			},
			finish(),
		]);
		const s = start({ agent, cacheWarmer: warmer });
		await run(s, "First request");
		const proceed = Promise.withResolvers<void>();
		await claimThatStartsNoRun(s, proceed.promise);
		if (!sent.context) throw new Error("the refused request was not sent");
		s.startCacheWarming(MODEL, sent.context, sent.options ?? {});
		s.markPromptCacheDispatched(sent.context);
		const armed = [...refreshTimers.values()];
		expect(armed).toHaveLength(1);

		armed[0]!();
		for (let tick = 0; tick < 20; tick++) await scheduler.yield();
		const sentDuringClaim = warmRequests.length;
		proceed.resolve();
		await s.waitForIdle();

		expect(sentDuringClaim).toBe(0);
		expect(s.cacheWarmingStatus).toMatchObject({ state: "inactive", reason: "agent run refused" });
	});

	const REFUSED_FOLLOW_UP = "Follow-up the person typed whose drain's memory check then refuses it";
	const LATER_INPUT = "Input the person sent while that memory check waited";

	// Failure mode: the person's next input B (a follow-up, or an aside) arrives while the first follow-up A's drain has
	// claimed the agent and its memory check waits; that check then refuses A's batch, so the claim starts no run, and B,
	// joined to that claim, loses its release with it: it waits withheld, and nothing sends it. B keeps its own release:
	// its own run (its drain, or for the aside its IRC wake) sends it with the input held before it entered (the MCP
	// notice, a yield entry) once, but not A, which the refusal accepted after B entered holds; the next explicit request
	// after that refusal carries A once.
	it.each<{ name: string; send: (s: AgentSession) => Promise<unknown> }>([
		{ name: "a follow-up", send: s => s.followUp(LATER_INPUT, undefined, PERSON) },
		{ name: "an aside", send: s => s.prompt(LATER_INPUT, { ...PERSON, streamingBehavior: "aside" }) },
	])(
		"sends $name sent during a claim that its own dequeue then refuses in its own run, with the held input once",
		async ({ send }) => {
			const contexts: Context[] = [];
			const { agent, calls } = scriptedAgent([
				refusedTurn,
				recorded(contexts, finish()),
				recorded(contexts, finish()),
				recorded(contexts, finish()),
			]);
			const s = start({ agent });
			registerYieldKind(s, MCP_KIND);
			await run(s, "First request");
			s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
			const checking = Promise.withResolvers<void>();
			const refuse = Promise.withResolvers<void>();
			vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementationOnce(
				async (_signal, _prompt, onRefusal) => {
					checking.resolve();
					await refuse.promise;
					onRefusal?.(REFUSAL);
					throw REFUSAL;
				},
			);

			await s.followUp(REFUSED_FOLLOW_UP, undefined, PERSON);
			await checking.promise;
			await send(s);
			refuse.resolve();
			await s.waitForIdle();

			expect(calls.count).toBeGreaterThan(1);
			expect(lastRequestCarries(contexts, [REFUSED_FOLLOW_UP, LATER_INPUT, MCP_MARKER]).counts).toEqual([0, 1, 1]);

			await run(s, "Request after the refusal of the first follow-up");
			expect(lastRequestCarries(contexts, [REFUSED_FOLLOW_UP, LATER_INPUT, MCP_MARKER]).counts).toEqual([1, 1, 1]);
		},
	);

	const PROMPT_AFTER_STOPPED_RETRY = "Prompt without authority after the stopped retry";

	// Failure mode: a retry's continuation drops the refused reply as it prepares its run (alone, or with the failed tool
	// results before it, which a tool replay strips and moves the saved branch off), then an abort stops it before the
	// run starts; the refusal's record is gone, so a prompt without authority runs. The drop is put back, the refusal
	// still holds, and the next explicit request carries what it held once.
	it.each<{ name: string; turns: (contexts: Context[]) => Turn[]; tools: AgentTool[] }>([
		{ name: "the refused reply", turns: contexts => [refusedTurn, recorded(contexts, finish())], tools: [] },
		{
			name: "a failed tool batch and the refused reply after it",
			turns: contexts => [
				toolCallTurn([call("call_broken", "broken_tool")]),
				refusedTurn,
				recorded(contexts, finish()),
			],
			tools: [
				makeTool("broken_tool", "unused", () => {
					throw new Error("tool failed");
				}),
			],
		},
	])("keeps the refusal in force when a retry stops after its preparation dropped $name", async ({ turns, tools }) => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent(turns(contexts), { tools });
		const s = start({ agent });
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		const requests = calls.count;
		const leaf = s.sessionManager.getLeafId();
		const replaceMessages = Agent.prototype.replaceMessages;
		let stopping = true;
		vi.spyOn(Agent.prototype, "replaceMessages").mockImplementation(function (
			this: Agent,
			...args: Parameters<Agent["replaceMessages"]>
		) {
			replaceMessages.apply(this, args);
			if (!stopping) return;
			stopping = false;
			void s.abort();
		});

		expect(await s.retry()).toBe(true);
		await s.waitForIdle();
		expect(stopping).toBe(false);
		expect(s.sessionManager.getLeafId()).toBe(leaf);
		expect(await s.prompt(PROMPT_AFTER_STOPPED_RETRY)).toBe(false);
		await s.waitForIdle();
		expect(calls.count).toBe(requests);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [MCP_MARKER, PROMPT_AFTER_STOPPED_RETRY]).counts).toEqual([1, 1]);
	});

	/** Starts a retry whose continuation is aborted right after its preparation drops the refused reply. */
	async function retryStoppedAtItsDrop(s: AgentSession): Promise<void> {
		const replaceMessages = Agent.prototype.replaceMessages;
		let stopping = true;
		const drop = vi.spyOn(Agent.prototype, "replaceMessages").mockImplementation(function (
			this: Agent,
			...args: Parameters<Agent["replaceMessages"]>
		) {
			replaceMessages.apply(this, args);
			if (!stopping) return;
			stopping = false;
			void s.abort();
		});
		expect(await s.retry()).toBe(true);
		await s.waitForIdle();
		expect(stopping).toBe(false);
		drop.mockRestore();
	}

	const HELD_RETRY_NOTICE = "User text an extension sent after the refusal, before a retry that stops";
	const UNMARKED_AFTER_RETRY = "Prompt without authority after the retry stopped";

	// Failure mode: a retry stops after its preparation dropped the refused reply; the drop is put back, but the retry's
	// release stays pending for whatever run comes next, so an automatic drain sends the held user text before any
	// explicit request, and a prompt without authority runs. The release is the retry's own and ends with it.
	it("spends a retry's release when the retry stops before its run starts", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });
		await run(s, "First request");
		await s.sendUserMessage(HELD_RETRY_NOTICE);
		const requests = calls.count;

		await retryStoppedAtItsDrop(s);
		await s.waitForIdle();
		expect(calls.count).toBe(requests);
		expect(await s.prompt(UNMARKED_AFTER_RETRY)).toBe(false);
		await s.waitForIdle();
		expect(calls.count).toBe(requests);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [HELD_RETRY_NOTICE, UNMARKED_AFTER_RETRY]).counts).toEqual([1, 1]);
	});

	const QUEUED_AFTER_RETRY = "Follow-up the person typed after the retry stopped";

	// Failure mode: as above, and the stopped retry's release goes to the first run that starts, here the drain an own
	// follow-up starts, which sends the held user text with no explicit request. The person's follow-up queued later
	// carries its own release: the run that takes it sends the held user text once.
	it("carries held input with the person's follow-up, not an own follow-up's earlier drain, after a retry stops", async () => {
		const contexts: Context[] = [];
		const { agent } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });
		await run(s, "First request");
		await s.sendUserMessage(HELD_RETRY_NOTICE);
		await retryStoppedAtItsDrop(s);

		await s.sendUserMessage(OWN_FOLLOW_UP, { deliverAs: "followUp", origin: "outside" });
		await s.waitForIdle();
		const automatic = contexts.slice();
		await s.followUp(QUEUED_AFTER_RETRY, undefined, PERSON);
		await s.waitForIdle();

		expect(automatic.some(context => mentions(context.messages, OWN_FOLLOW_UP))).toBe(true);
		expect(automatic.some(context => mentions(context.messages, HELD_RETRY_NOTICE))).toBe(false);
		expect(lastRequestCarries(contexts, [HELD_RETRY_NOTICE, QUEUED_AFTER_RETRY]).counts).toEqual([1, 1]);
	});

	// Failure mode: the person's follow-up releases what the refusal held as its drain claims the agent, then a dequeue
	// hook withdraws it; the drain takes the released user text instead, and its run sends held input with no explicit
	// request. A release goes only to the run that takes its item: with the item gone, no run starts, and the next
	// explicit request carries the held input once.
	it("spends the release of an explicit follow-up a dequeue hook withdraws as its drain starts", async () => {
		const contexts: Context[] = [];
		const { agent, calls } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.sendUserMessage(HELD_USER_TEXT);
		let withdrawing = true;
		agent.addBeforeQueuedMessageDequeueHook(() => {
			if (!withdrawing) return;
			withdrawing = false;
			s.removeQueuedMessage(EXPLICIT_FOLLOW_UP, "followUp");
		});

		await s.followUp(EXPLICIT_FOLLOW_UP, undefined, PERSON);
		await s.waitForIdle();
		expect(withdrawing).toBe(false);
		expect(calls.count).toBe(1);
		await s.deliverIrcMessage(peerMessage("peer-after-withdrawn-release"));
		await s.waitForIdle();
		const automatic = contexts.slice();

		await run(s, "Next request");
		expect(automatic.some(context => mentions(context.messages, PEER_MESSAGE))).toBe(true);
		for (const held of [HELD_USER_TEXT, MCP_MARKER]) {
			expect(automatic.some(context => mentions(context.messages, held))).toBe(false);
		}
		expect(lastRequestCarries(contexts, [HELD_USER_TEXT, MCP_MARKER]).counts).toEqual([1, 1]);
	});

	const FOLLOW_UP_AFTER_HOOK_REFUSAL = "Follow-up the person typed after a dequeue hook accepted a refusal";

	// Failure mode: a dequeue hook an extension registered accepts a refusal while the person's follow-up drains (the
	// session's own refusal callbacks never see it) and then waits; the person's next follow-up joins that claim as input
	// from before the refusal, the hook throws, and the next follow-up is withheld with the claim, so no request carries
	// it. Each queued item keeps its own release whatever claim it arrived during: its own run sends it with the held
	// input once.
	it("sends a follow-up typed after an extension's dequeue hook accepted a refusal in its own run", async () => {
		const contexts: Context[] = [];
		const { agent } = scriptedAgent([refusedTurn, recorded(contexts, finish())]);
		const s = start({ agent });
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		const accepted = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		let refusing = true;
		agent.addBeforeQueuedMessageDequeueHook(async (_signal, onRefusal) => {
			if (!refusing) return;
			refusing = false;
			onRefusal?.(new RangeError("dequeue refused"));
			accepted.resolve();
			await proceed.promise;
			throw new Error("dequeue hook failed");
		});

		await s.followUp(EXPLICIT_FOLLOW_UP, undefined, PERSON);
		await accepted.promise;
		await s.followUp(FOLLOW_UP_AFTER_HOOK_REFUSAL, undefined, PERSON);
		proceed.resolve();
		await s.waitForIdle();

		expect(contexts.some(context => mentions(context.messages, FOLLOW_UP_AFTER_HOOK_REFUSAL))).toBe(true);
		expect(
			lastRequestCarries(contexts, [EXPLICIT_FOLLOW_UP, FOLLOW_UP_AFTER_HOOK_REFUSAL, MCP_MARKER]).counts,
		).toEqual([1, 1, 1]);
	});

	// Guard: a person's continue pressed while a refused run unwinds interrupts it to send the queued input, all of which
	// is held. The resume is the explicit request, so the drain its abort starts carries the resume's own release and
	// sends the held input once; that release is bound to no queued item, which here would leave nothing to take.
	it("sends held input with a continue pressed while a refused run unwinds, when all queued input is held", async () => {
		const { s, calls, contexts, accepted, unwind } = startUsageRefusedRun();
		registerYieldKind(s, MCP_KIND);
		const running = s.prompt("First request", PERSON);
		await accepted;
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.sendUserMessage(HELD_USER_TEXT, { deliverAs: "followUp" });
		const requests = calls.count;

		const resuming = s.resume();
		unwind.resolve();
		await resuming;
		await running;
		await s.waitForIdle();

		expect(calls.count).toBeGreaterThan(requests);
		expect(lastRequestCarries(contexts, [HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER]).counts).toEqual([1, 1, 1]);
	});

	const PEER_RUN_FOLLOW_UP = "Follow-up the person typed while a peer's run streamed after the refusal";

	// Failure mode: the person's follow-up, typed while a peer's IRC run streams after the refusal, releases what the
	// refusal held as soon as it is queued, so that run's end-of-run poll takes the held user text first and sends it
	// ahead of the follow-up. And once the peer's run has started the refusal no longer reads as in force, though what it
	// held is still held: the follow-up's release is then partial and leaves the held next-turn context behind. The run
	// that takes the follow-up carries out its whole release as it takes it: all the held input goes out once, after it.
	it("sends all held input after the person's follow-up that a peer's run takes at its end", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const { agent } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(contexts, stream => {
				const message = msg("ok");
				stream.push({ type: "start", partial: message });
				streaming.resolve();
				void proceed.promise.then(() => stream.push({ type: "done", reason: "stop", message }));
			}),
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.sendUserMessage(HELD_USER_TEXT);
		await s.sendCustomMessage(
			{ customType: "held-next-turn", content: HELD_NEXT_TURN, display: false },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);

		await s.deliverIrcMessage(peerMessage("peer-taking-the-follow-up"));
		await streaming.promise;
		await s.followUp(PEER_RUN_FOLLOW_UP, undefined, PERSON);
		proceed.resolve();
		await s.waitForIdle();

		expect(mentions(contexts[0]?.messages ?? [], PEER_MESSAGE)).toBe(true);
		const taken = contexts.findIndex(context => mentions(context.messages, PEER_RUN_FOLLOW_UP));
		expect(taken).toBeGreaterThan(0);
		const held = [HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER, HELD_NEXT_TURN];
		for (const text of held) {
			expect(contexts.slice(0, taken).some(context => mentions(context.messages, text))).toBe(false);
			expect(lastRequestCarries([contexts[taken]!], [PEER_RUN_FOLLOW_UP, text]).ordered).toBe(true);
		}
		expect(lastRequestCarries(contexts, [PEER_RUN_FOLLOW_UP, ...held]).counts).toEqual([1, 1, 1, 1, 1]);
	});

	const OWN_STEER = "Steer an extension relayed for an outside caller after the refusal";
	const FOLLOW_UP_BEHIND_STEER = "Follow-up the person typed behind that steer";

	/**
	 * After a refused run (with the agent's notice, an MCP notice and an extension's user text held), an own steer and
	 * the person's follow-up are queued together, so one drain takes the steer first and the follow-up only at its end.
	 * `onSteerTurn` runs as the steer's request streams.
	 */
	async function drainOwnSteerBeforeFollowUp(
		contexts: Context[],
		onSteerTurn: (s: AgentSession) => void,
	): Promise<AgentSession> {
		const live: { session?: AgentSession } = {};
		const { agent } = scriptedAgent([
			(stream, signal, context, options) => {
				queueAgentNotice(live.session);
				refusedTurn(stream, signal, context, options);
			},
			recorded(
				contexts,
				finish(() => {
					if (live.session) onSteerTurn(live.session);
				}),
			),
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.sendUserMessage(HELD_USER_TEXT);
		await s.withQueueDrainPaused(async () => {
			await s.sendUserMessage(OWN_STEER, { deliverAs: "steer", origin: "outside" });
			await s.followUp(FOLLOW_UP_BEHIND_STEER, undefined, PERSON);
		});
		await s.waitForIdle();
		return s;
	}

	// Failure mode: a drain releases what the refusal held as it claims the agent, for the person's follow-up queued
	// behind an own steer; the follow-up is withdrawn while the steer's turn streams, so the run ends without taking it,
	// yet its end-of-run poll sends the released user text. Nothing is released until a run takes the follow-up.
	it("releases nothing in a run that ends after an own steer, before it takes the person's follow-up", async () => {
		const contexts: Context[] = [];
		const s = await drainOwnSteerBeforeFollowUp(contexts, session => {
			session.removeQueuedMessage(FOLLOW_UP_BEHIND_STEER, "followUp");
		});

		expect(contexts.some(context => mentions(context.messages, OWN_STEER))).toBe(true);
		for (const text of [FOLLOW_UP_BEHIND_STEER, HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER]) {
			expect(contexts.some(context => mentions(context.messages, text))).toBe(false);
		}

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER]).counts).toEqual([1, 1, 1]);
	});

	// Failure mode: as above with the follow-up left queued: the release at the drain's claim lets the run's end-of-run
	// poll take the held user text before the follow-up. What was held goes out only after the follow-up, once.
	it("sends held input only after the person's follow-up a drain takes behind an own steer", async () => {
		const contexts: Context[] = [];
		await drainOwnSteerBeforeFollowUp(contexts, () => {});

		const taken = contexts.findIndex(context => mentions(context.messages, FOLLOW_UP_BEHIND_STEER));
		expect(taken).toBeGreaterThan(0);
		for (const held of [HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER]) {
			expect(contexts.slice(0, taken).some(context => mentions(context.messages, held))).toBe(false);
			expect(lastRequestCarries([contexts[taken]!], [FOLLOW_UP_BEHIND_STEER, held]).ordered).toBe(true);
		}
		expect(
			lastRequestCarries(contexts, [FOLLOW_UP_BEHIND_STEER, HELD_USER_TEXT, AGENT_NOTICE, MCP_MARKER]).counts,
		).toEqual([1, 1, 1, 1]);
	});

	const FOLLOW_UP_BEFORE_REFUSAL = "Follow-up the person typed while the run streamed, before its refusal";

	// Failure mode: a follow-up queued into a live run with nothing held back keeps a release for the run that takes it;
	// the run is then refused, and the drain that takes the follow-up after that refusal sends what the refusal held,
	// with no request after it. Input sent with nothing held back releases at once, so it carries nothing of a later
	// refusal.
	it("sends a follow-up typed before a live run's refusal without what that refusal held", async () => {
		const contexts: Context[] = [];
		const live: { session?: AgentSession } = {};
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const { agent } = scriptedAgent([
			(stream, signal, context, options) => {
				streaming.resolve();
				void proceed.promise.then(() => {
					queueAgentNotice(live.session);
					refusedTurn(stream, signal, context, options);
				});
			},
			recorded(contexts, finish()),
		]);
		const s = start({ agent });
		live.session = s;
		const running = s.prompt("First request", PERSON);
		await streaming.promise;
		await s.followUp(FOLLOW_UP_BEFORE_REFUSAL, undefined, PERSON);
		proceed.resolve();
		await running;
		await s.waitForIdle();

		expect(contexts.some(context => mentions(context.messages, FOLLOW_UP_BEFORE_REFUSAL))).toBe(true);
		expect(contexts.some(context => mentions(context.messages, AGENT_NOTICE))).toBe(false);
		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [AGENT_NOTICE]).counts).toEqual([1]);
	});

	const NOTICE_AFTER_SECOND_REFUSAL = "Marker of an MCP notice queued after the follow-up's run was refused";

	// Failure mode: a run takes the person's follow-up only into a request that is refused before it goes out, and the
	// follow-up's release is carried out after that refusal: it ends the hold of that refusal too, so a peer's run sends
	// what the first refusal held and an MCP notice queued after the second. The follow-up's release is spent with its
	// request; the next explicit request carries both once.
	it("spends the release of the person's follow-up whose own request is refused", async () => {
		const contexts: Context[] = [];
		const { agent } = scriptedAgent([refusedTurn, recorded(contexts, refusedTurn), recorded(contexts, finish())]);
		const s = start({ agent });
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await s.followUp(EXPLICIT_FOLLOW_UP, undefined, PERSON);
		await s.waitForIdle();
		expect(contexts.length).toBe(1);
		expect(mentions(contexts[0]?.messages ?? [], EXPLICIT_FOLLOW_UP)).toBe(true);

		s.yieldQueue.enqueue(MCP_KIND, NOTICE_AFTER_SECOND_REFUSAL);
		await s.deliverIrcMessage(peerMessage("peer-after-follow-up-refused"));
		await s.waitForIdle();
		const automatic = contexts.slice(1);
		expect(automatic.some(context => mentions(context.messages, PEER_MESSAGE))).toBe(true);
		for (const held of [MCP_MARKER, NOTICE_AFTER_SECOND_REFUSAL]) {
			expect(automatic.some(context => mentions(context.messages, held))).toBe(false);
		}

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [MCP_MARKER, NOTICE_AFTER_SECOND_REFUSAL]).counts).toEqual([1, 1]);
	});

	// Failure mode: the run that takes the person's follow-up carries out its release, which also ends the hold of a
	// refusal that run accepts later, at a later request; an MCP notice queued after that refusal goes out in the run a
	// peer's IRC message starts. A refusal that comes after the take holds again.
	it("holds what is queued after a later request of the run that took the person's follow-up is refused", async () => {
		const contexts: Context[] = [];
		const { agent } = scriptedAgent(
			[
				refusedTurn,
				recorded(contexts, toolCallTurn([call("call_probe", "probe")])),
				recorded(contexts, refusedTurn),
				recorded(contexts, finish()),
			],
			{ tools: [makeTool("probe", "probed")] },
		);
		const s = start({ agent });
		registerYieldKind(s, MCP_KIND);
		await run(s, "First request");
		await s.followUp(EXPLICIT_FOLLOW_UP, undefined, PERSON);
		await s.waitForIdle();
		expect(contexts.length).toBe(2);

		s.yieldQueue.enqueue(MCP_KIND, NOTICE_AFTER_SECOND_REFUSAL);
		await s.deliverIrcMessage(peerMessage("peer-after-later-refusal"));
		await s.waitForIdle();
		const automatic = contexts.slice(2);
		expect(automatic.some(context => mentions(context.messages, PEER_MESSAGE))).toBe(true);
		expect(automatic.some(context => mentions(context.messages, NOTICE_AFTER_SECOND_REFUSAL))).toBe(false);

		await run(s, "Next request");
		expect(lastRequestCarries(contexts, [NOTICE_AFTER_SECOND_REFUSAL]).counts).toEqual([1]);
	});
});
