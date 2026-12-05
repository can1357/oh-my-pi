/**
 * While a subagent is focused, the TUI is unsubscribed from the main
 * AgentSession, so a main-session tool completion can be emitted with no
 * display listener while its following tool-result `message_end` is still
 * being persisted.
 *
 * Contract: focus attach subscribes to the target, drains its in-flight event
 * handlers/persistence, then rebuilds. A completion already emitted during the
 * focus blackout is authoritative in the rebuilt transcript; a later event is
 * delivered through the newly installed subscription.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SyncEndUpdate } from "@oh-my-pi/pi-coding-agent/session/sync-end-gate";
import type { AgentProgress, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { RemoteAgentSession, SessionHostClient } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import {
	type PublishedSessionState,
	SessionBridgeClient,
	type SessionBridgeProtocol,
	type SessionEntriesDelta,
	type SessionHostProtocol,
	type SessionMessagesDelta,
	type SessionOpened,
	type SessionRunState,
	type SessionViewState,
} from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { SessionPublisher } from "@oh-my-pi/pi-coding-agent/thread/session-publisher";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";
import { createTestRegistry, harnessDir, sonnet } from "./helpers/t-agent-session-7";

type ToolUpdate = Extract<AgentSessionEvent, { type: "tool_execution_update" }>;

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const text = (value: string) => ({ type: "text" as const, text: value });
const grep = (id: string, pattern: string): ToolCall => ({
	type: "toolCall",
	id,
	name: "grep",
	arguments: { pattern },
});

function toolCallMessage(id: string, name: string, args: Record<string, unknown>): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "toolUse",
		usage,
		timestamp: Date.now(),
	} as AgentMessage;
}

const user = (value: string, timestamp: number) =>
	({ role: "user", content: [text(value)], timestamp }) as unknown as AgentMessage;
const note = (value: string, timestamp: number) =>
	({ role: "custom", customType: "ext-note", content: value, display: true, timestamp }) as unknown as AgentMessage;

const danglingWait = toolCallMessage("wait-1", "wait", {});
const completedWait = {
	role: "toolResult",
	toolCallId: "wait-1",
	toolName: "wait",
	content: [text("Completed (1)")],
	details: {
		op: "wait",
		jobs: [{ id: "Sleeper1", type: "task", status: "completed", label: "Sleeper1", durationMs: 11_300 }],
	},
	isError: false,
	timestamp: Date.now(),
} as ToolResultMessage;

function runningProgress(id: string, description: string, overrides: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: description,
		description,
		currentTool: "read",
		currentToolArgs: "packages/coding-agent/src/modes",
		recentTools: [],
		recentOutput: [],
		toolCount: 4,
		requests: 3,
		tokens: 1200,
		cost: 0.04,
		durationMs: 2500,
		...overrides,
	};
}

const taskDetails = (progress: AgentProgress, extra: Partial<TaskToolDetails> = {}): TaskToolDetails => ({
	projectAgentsDir: null,
	results: [],
	totalDurationMs: 2500,
	progress: [progress],
	...extra,
});

const parentTask = { tasks: [{ name: "Parent", agent: "task", task: "Inspect the focus rebuild" }] };
const bgTask = { tasks: [{ name: "Bg", agent: "task", task: "background work" }] };

const taskProgressUpdate: ToolUpdate = {
	type: "tool_execution_update",
	toolCallId: "task-1",
	toolName: "task",
	args: parentTask,
	partialResult: {
		content: [text("Running 1 agent...")],
		details: taskDetails(
			runningProgress("Parent", "Inspect parent layout", {
				inflightTaskDetails: taskDetails(runningProgress("Parent.Child", "Inspect child layout")),
			}),
		),
	},
};

const backgroundTaskCall = toolCallMessage("task-bg", "task", bgTask);
// The initial `async.state === "running"` snapshot the detached call persists:
// a bare parent row, no current-tool line to distinguish it from a later frame.
const backgroundTaskRunningResult = {
	role: "toolResult",
	toolCallId: "task-bg",
	toolName: "task",
	content: [text("Spawned agent `Bg`...")],
	details: taskDetails(
		runningProgress("Bg", "Background work", { currentTool: undefined, currentToolArgs: undefined }),
		{
			async: { state: "running", jobId: "job-bg", type: "task" },
		},
	),
	isError: false,
	timestamp: Date.now(),
} as ToolResultMessage;

function backgroundProgressUpdate(marker: string, state: "running" | "completed" = "running"): ToolUpdate {
	return {
		type: "tool_execution_update",
		toolCallId: "task-bg",
		toolName: "task",
		args: bgTask,
		partialResult: {
			content: [text("Running background task Bg...")],
			details: taskDetails(
				runningProgress("Bg", "Background work", { currentTool: "grep", currentToolArgs: marker }),
				{
					async: { state, jobId: "job-bg", type: "task" },
				},
			),
		},
	};
}

interface SessionStub {
	session: AgentSession;
	hasListener(): boolean;
	emitToolUpdate(event: ToolUpdate): Promise<void>;
	emit(event: AgentSessionEvent): Promise<void>;
	setLiveAssistant(message: AssistantMessage | null, results: ToolResultMessage[]): void;
	/** `advisor.syncEnd` holds `message`: the agent streams it, listeners have not seen it. */
	setHeldAssistant(message: AssistantMessage | null): void;
	setMessages(next: AgentMessage[]): void;
	/** Send a gate update to the `onSyncEnd` listener. */
	notifySyncEnd(update: SyncEndUpdate): void;
	stagePersistedCompletion(): () => void;
}

function makeSession(
	initialMessages: AgentMessage[],
	initialStreaming: boolean,
	runningJobIds: string[] = [],
): SessionStub {
	let messages = initialMessages;
	let streaming = initialStreaming;
	let listener: ((event: AgentSessionEvent) => Promise<void> | void) | undefined;
	let persistence = Promise.resolve();
	const activeToolUpdates = new Map<string, ToolUpdate>();
	let liveMessage: AssistantMessage | null = null;
	let heldMessage: AssistantMessage | null = null;
	let syncEndListener: ((update: SyncEndUpdate) => void) | undefined;
	let bufferedResults: ToolResultMessage[] = [];

	const stub = {
		get isStreaming() {
			return streaming;
		},
		retryAttempt: 0,
		get messages() {
			return messages;
		},
		modelMentions: [],
		get shownStreamMessage() {
			return liveMessage;
		},
		agent: {
			get state() {
				return { streamMessage: heldMessage ?? liveMessage };
			},
			getPendingToolResults: () => bufferedResults,
		},
		subscribe(next: (event: AgentSessionEvent) => Promise<void> | void) {
			listener = next;
			return () => {
				if (listener === next) listener = undefined;
			};
		},
		onSyncEnd(next: (update: SyncEndUpdate) => void) {
			syncEndListener = next;
			return () => {
				if (syncEndListener === next) syncEndListener = undefined;
			};
		},
		async settleInFlightMessagePersistence() {
			await persistence;
		},
		buildTranscriptSessionContext: () => ({ messages }) as SessionContext,
		getToolByName: () => undefined,
		activeToolExecutionUpdates: () => [...activeToolUpdates.values()],
		getAsyncJobSnapshot: () => ({ running: runningJobIds.map(id => ({ id })) }),
		hasBuiltInTool: () => true,
		sessionManager: { getCwd: () => process.cwd(), getEntries: () => messages, getConversationTip: () => undefined },
	};

	return {
		session: stub as unknown as AgentSession,
		hasListener: () => listener !== undefined,
		emitToolUpdate: async event => {
			activeToolUpdates.set(event.toolCallId, event);
			await listener?.(event);
		},
		emit: async event => {
			if (event.type === "message_end" && event.message.role === "assistant") liveMessage = null;
			await listener?.(event);
		},
		setLiveAssistant: (message, results) => {
			liveMessage = message;
			bufferedResults = results;
		},
		setHeldAssistant: message => {
			heldMessage = message;
		},
		setMessages: next => {
			messages = next;
		},
		notifySyncEnd: update => syncEndListener?.(update),
		stagePersistedCompletion: () => {
			streaming = false;
			const pending = Promise.withResolvers<void>();
			persistence = pending.promise;
			return () => {
				messages = [danglingWait, completedWait];
				pending.resolve();
			};
		},
	};
}

const cleanups: (() => void)[] = [];

function createFixture(
	main = makeSession([danglingWait], true),
	worker = makeSession([], false),
	{ smoothStreaming = true } = {},
) {
	const registry = new AgentRegistry();
	registry.register({
		id: "Worker",
		displayName: "Worker",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: worker.session,
		status: "running",
	});
	const lifecycle = new AgentLifecycleManager(registry);
	const ctx = createInteractiveModeContext({ session: main.session, initialChatRendered: false });
	if (!smoothStreaming) ctx.settings = Settings.isolated({ "display.smoothStreaming": false });
	ctx.clearTransientSessionUi = () => {
		ctx.hud.queue.groups.set([]);
		ctx.pendingTools.clear();
		ctx.streaming = undefined;
		ctx.streamingMessage = undefined;
	};
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.renderSessionContext = helpers.renderSessionContext.bind(helpers);
	ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
	ctx.renderInitialMessages = helpers.renderInitialMessages.bind(helpers);
	const eventController = new EventController(ctx);
	ctx.eventController = eventController;
	const focus = new SessionFocusController(ctx, registry, () => lifecycle);
	Object.defineProperty(ctx, "viewSession", { configurable: true, get: () => focus.target ?? main.session });
	ctx.unsubscribe = main.session.subscribe(event => eventController.handleEvent(event));
	cleanups.push(() => {
		focus.dispose();
		ctx.unsubscribe?.();
		ctx.eventController.dispose();
		for (const component of ctx.pendingTools.values()) component.seal();
	});
	return { ctx, focus, main, worker };
}

const rendered = (ctx: InteractiveModeContext) => renderTranscript(ctx).join("\n");
const count = (ctx: InteractiveModeContext, needle: string) => rendered(ctx).split(needle).length - 1;

/** Every link check waits until `release()`; with `match`, only the checks it accepts wait. */
function holdLinks(ctx: InteractiveModeContext, match: (hrefs: readonly string[]) => boolean = () => true) {
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<ReadonlyMap<string, string>>();
	ctx.resolveAssistantMessageLinkHrefs = async hrefs => {
		if (!match(hrefs)) return new Map();
		started.resolve();
		return gate.promise;
	};
	return { started: started.promise, release: (map = new Map<string, string>()) => gate.resolve(map) };
}

/** Runs `after` once each `renderInitialMessages` (the rebuild commit) finishes. */
function afterRebuild(ctx: InteractiveModeContext, after: () => void) {
	const render = ctx.renderInitialMessages.bind(ctx);
	ctx.renderInitialMessages = async options => {
		await render(options);
		after();
	};
}

async function flushMicrotasks(turns = 20) {
	for (let i = 0; i < turns; i++) await Promise.resolve();
}

const textDelta = (message: AssistantMessage, delta: string, contentIndex = 0): AgentSessionEvent => ({
	type: "message_update",
	message,
	assistantMessageEvent: { type: "text_delta", contentIndex, delta, partial: message },
});
const toolStart = (toolCallId: string, pattern: string): AgentSessionEvent => ({
	type: "tool_execution_start",
	toolCallId,
	toolName: "grep",
	args: { pattern },
	intent: undefined,
});
const toolEnd = (toolCallId: string, content: ToolResultMessage["content"], isError = false): AgentSessionEvent => ({
	type: "tool_execution_end",
	toolCallId,
	toolName: "grep",
	result: { content, details: {} },
	isError,
});
const startEnd = (stub: SessionStub, message: AgentMessage) => [
	stub.emit({ type: "message_start", message }),
	stub.emit({ type: "message_end", message }),
];

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

afterAll(() => {
	resetSettingsForTest();
});

describe("focus blackout and task progress across a focus rebuild", () => {
	it("drains a lost completion into the transcript before rebuilding the main session", async () => {
		const { ctx, focus, main } = createFixture();
		await ctx.renderInitialMessages();
		expect(rendered(ctx)).toContain("Wait");
		expect(rendered(ctx)).not.toContain("Sleeper1");

		await focus.focusAgent("Worker");
		expect(main.hasListener()).toBe(false);

		// The main wait completes while its TUI listener is detached: the terminal display event
		// was emitted but its following tool-result message_end is still persisting.
		const finishPersistence = main.stagePersistedCompletion();
		const returning = focus.unfocus();
		queueMicrotask(finishPersistence);
		await returning;

		expect(rendered(ctx)).toContain("Sleeper1 done");
		expect(ctx.pendingTools.has("wait-1")).toBe(false);
	});

	it("restores the latest in-flight task board after returning to main", async () => {
		const main = makeSession([toolCallMessage("task-1", "task", parentTask)], true);
		const { ctx, focus } = createFixture(main);
		await ctx.renderInitialMessages();
		await main.emitToolUpdate(taskProgressUpdate);
		for (let pass = 0; pass < 2; pass++) {
			expect(rendered(ctx)).toContain("Parent>Child");
			expect(rendered(ctx)).toContain("packages/coding-agent/src/modes");
			await focus.focusAgent("Worker");
			await focus.unfocus();
		}
	});

	it("keeps a returned detached task parked so cached and later progress land after return", async () => {
		// Detached task: its call already returned an async "running" result (persisted), and the
		// main session is idle while the job keeps streaming.
		const main = makeSession([backgroundTaskCall, backgroundTaskRunningResult], false, ["job-bg"]);
		const { ctx, focus } = createFixture(main);
		await ctx.renderInitialMessages();
		await main.emitToolUpdate(backgroundProgressUpdate("cached-progress-marker"));
		expect(rendered(ctx)).toContain("cached-progress-marker");

		await focus.focusAgent("Worker");
		await focus.unfocus();
		// The rebuilt board replays the cached snapshot instead of the persisted "running" result.
		expect(rendered(ctx)).toContain("cached-progress-marker");
		expect(ctx.pendingTools.has("task-bg")).toBe(true);

		await main.emitToolUpdate(backgroundProgressUpdate("post-return-marker"));
		expect(rendered(ctx)).toContain("post-return-marker");
	});

	it("replays a terminal frame that lands while another session is focused", async () => {
		const main = makeSession([backgroundTaskCall, backgroundTaskRunningResult], false, ["job-bg"]);
		const { ctx, focus } = createFixture(main);
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		await main.emitToolUpdate(backgroundProgressUpdate("completed-while-focused", "completed"));
		await focus.unfocus();

		expect(rendered(ctx)).toContain("completed-while-focused");
		expect(ctx.pendingTools.has("task-bg")).toBe(false);
	});

	it("finalizes a persisted running snapshot when its job no longer exists", async () => {
		const { ctx } = createFixture(makeSession([backgroundTaskCall, backgroundTaskRunningResult], false));
		await ctx.renderInitialMessages();
		expect(ctx.pendingTools.has("task-bg")).toBe(false);
	});
});

describe("live Cursor focus recovery without another delta", () => {
	const paused: AssistantMessage = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "PAUSED_REASONING" },
			grep("paused-grep", "sample"),
			text("LAST_VISIBLE_TEXT"),
		],
		api: "cursor-agent",
		provider: "cursor",
		model: "cursor-grok-4.6",
		stopReason: "stop",
		usage,
		timestamp: 1,
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "paused-grep",
		toolName: "grep",
		content: [text("COMPLETED_MATCH")],
		isError: false,
		timestamp: 2,
	};
	const reply = (value: string, timestamp: number, extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
		...paused,
		content: [text(value)],
		timestamp,
		...extra,
	});

	async function roundTrip(main: SessionStub) {
		const fixture = createFixture(main);
		await fixture.focus.focusAgent("Worker");
		await fixture.focus.unfocus();
		return fixture;
	}

	it("keeps post-tool text streaming when a live update races with focus restoration", async () => {
		const settledResult: ToolResultMessage = {
			...result,
			toolCallId: "settled-grep",
			content: [text("SETTLED_DURING_SWITCH")],
		};
		const liveMessage: AssistantMessage = {
			...paused,
			content: [
				{ type: "thinking", thinking: "PAUSED_REASONING" },
				grep("settled-grep", "settled"),
				grep("paused-grep", "sample"),
				text("LAST_VISIBLE_TEXT"),
			],
		};
		const main = makeSession([], true);
		main.setLiveAssistant(liveMessage, []);
		const { ctx, focus } = createFixture(main);
		await focus.focusAgent("Worker");
		// Emitted mid-rebuild; delivery is queued behind it, so it is awaited only afterwards.
		// `settled-grep` both starts and finishes before the switch ends (its buffered result is
		// consumed by `restoreAssistant` ahead of its queued `tool_execution_start`).
		let racing: Promise<unknown> = Promise.resolve();
		afterRebuild(ctx, () => {
			main.setLiveAssistant(liveMessage, [settledResult]);
			racing = Promise.all(
				[
					textDelta(liveMessage, "LAST_VISIBLE_TEXT", 3),
					toolStart("settled-grep", "settled"),
					toolEnd("settled-grep", settledResult.content),
					toolStart("paused-grep", "sample"),
				].map(event => main.emit(event)),
			);
		});
		await focus.unfocus();
		await racing;

		const continued: AssistantMessage = {
			...liveMessage,
			content: [...liveMessage.content.slice(0, 3), text("LAST_VISIBLE_TEXT AFTER_FOCUS")],
		};
		await main.emit(textDelta(continued, " AFTER_FOCUS", 3));
		expect(rendered(ctx)).toContain("AFTER_FOCUS");
		expect(count(ctx, "SETTLED_DURING_SWITCH")).toBe(1);
		expect(ctx.pendingTools.has("settled-grep")).toBe(false);
		expect(ctx.pendingTools.has("paused-grep")).toBe(true);

		await main.emit(toolEnd("paused-grep", result.content));
		await main.emit({ type: "message_end", message: continued });
		const final = rendered(ctx);
		for (const needle of ["AFTER_FOCUS", "SETTLED_DURING_SWITCH", "COMPLETED_MATCH"])
			expect(count(ctx, needle)).toBe(1);
		const order = [
			"PAUSED_REASONING",
			"SETTLED_DURING_SWITCH",
			"COMPLETED_MATCH",
			"LAST_VISIBLE_TEXT AFTER_FOCUS",
		].map(needle => final.indexOf(needle));
		expect(order[0]).toBeGreaterThanOrEqual(0);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		expect(ctx.pendingTools.size).toBe(0);
	});

	it("restores the paused assistant and completed card before any later event", async () => {
		const main = makeSession([], true);
		main.setLiveAssistant(paused, [result]);
		const { ctx } = await roundTrip(main);
		expect(rendered(ctx)).toContain("PAUSED_REASONING");
		expect(rendered(ctx)).toContain("COMPLETED_MATCH");
		expect(ctx.pendingTools.size).toBe(0);
		await main.emit({ type: "message_end", message: paused });
		expect(count(ctx, "LAST_VISIBLE_TEXT")).toBe(1);
		expect(count(ctx, "COMPLETED_MATCH")).toBe(1);
	});

	it("materializes an orphaned terminal message without needing a message_update", async () => {
		const main = makeSession([], true);
		main.setLiveAssistant(null, [result]);
		const { ctx } = await roundTrip(main);
		await main.emit({ type: "message_end", message: paused });
		expect(rendered(ctx)).toContain("LAST_VISIBLE_TEXT");
		expect(rendered(ctx)).toContain("COMPLETED_MATCH");
		expect(ctx.pendingTools.size).toBe(0);
	});

	it("settles replay-created tool cards from buffered results", async () => {
		const main = makeSession([paused], true);
		main.setLiveAssistant(null, [result]);
		const { ctx } = await roundTrip(main);
		expect(rendered(ctx)).toContain("COMPLETED_MATCH");
		expect(ctx.pendingTools.size).toBe(0);
	});

	it("serializes focused assistant-end link resolution ahead of the next turn and drops queued events on detach", async () => {
		const mainLive = reply("MAIN_ACTIVE_STREAM", 10);
		const main = makeSession([], true);
		main.setLiveAssistant(mainLive, []);
		const worker = makeSession([], true);
		const { ctx, focus } = createFixture(main, worker, { smoothStreaming: false });
		const firstAssistant: AssistantMessage = {
			...paused,
			content: [text("FIRST_LINK_TEXT [guide](guide.md)"), grep("paused-grep", "sample")],
			stopReason: "toolUse",
		};
		const secondAssistant = reply("SECOND_LIVE_TEXT [next](next.md)", 3);
		const continuedSecond = reply("SECOND_LIVE_TEXT [next](next.md) CONTINUED", 3);
		const thirdAssistant = reply("STALE_THIRD_WORKER_TEXT", 4);
		let links = holdLinks(ctx);
		await focus.focusAgent("Worker");

		const firstEnd = worker.emit({ type: "message_end", message: firstAssistant });
		await links.started;
		const queued = [
			toolStart("paused-grep", "sample"),
			toolEnd("paused-grep", result.content),
			{ type: "message_start", message: secondAssistant },
			textDelta(secondAssistant, "SECOND_LIVE_TEXT [next](next.md)"),
		].map(event => worker.emit(event as AgentSessionEvent));
		links.release(new Map([["guide.md", "file:///tmp/guide.md"]]));
		await Promise.all([firstEnd, ...queued]);

		for (const needle of ["FIRST_LINK_TEXT", "COMPLETED_MATCH", "SECOND_LIVE_TEXT"]) {
			expect(rendered(ctx)).toContain(needle);
		}
		expect(ctx.streamingMessage).toBe(secondAssistant);

		await worker.emit(textDelta(continuedSecond, " CONTINUED"));
		expect(count(ctx, "SECOND_LIVE_TEXT")).toBe(1);
		expect(rendered(ctx)).toContain("CONTINUED");
		expect(ctx.streamingMessage).toBe(continuedSecond);

		links = holdLinks(ctx);
		const secondEnd = worker.emit({ type: "message_end", message: continuedSecond });
		await links.started;
		const stale = [
			worker.emit({ type: "message_start", message: thirdAssistant }),
			worker.emit(textDelta(thirdAssistant, "STALE_THIRD_WORKER_TEXT")),
		];
		const returning = focus.unfocus();
		links.release();
		await Promise.all([returning, secondEnd, ...stale]);

		expect(rendered(ctx)).toContain("MAIN_ACTIVE_STREAM");
		expect(rendered(ctx)).not.toContain("SECOND_LIVE_TEXT");
		expect(rendered(ctx)).not.toContain("STALE_THIRD_WORKER_TEXT");
		expect(ctx.streamingMessage).toBe(mainLive);
	});

	/** Focus `Worker`, then hold its finished reply's link check so the switch back to `main` queues behind it. */
	async function focusBehindHeldLinkCheck(main: SessionStub) {
		const worker = makeSession([], true);
		const fixture = createFixture(main, worker, { smoothStreaming: false });
		const links = holdLinks(fixture.ctx);
		const workerAssistant = reply("WORKER_LINK [x](x.md)", 1);
		await fixture.focus.focusAgent("Worker");
		await worker.emit({ type: "message_start", message: workerAssistant });
		const stuckEnd = worker.emit({ type: "message_end", message: workerAssistant });
		await links.started;
		return { ...fixture, stuckEnd, release: () => links.release() };
	}

	it("does not duplicate a message that arrives during attachment behind a slow link check", async () => {
		const arrivalMessage = user("ARRIVAL_DURING_ATTACH", 5);
		const main = makeSession([arrivalMessage], false);
		const { ctx, focus, stuckEnd, release } = await focusBehindHeldLinkCheck(main);
		const mainRenderDone = Promise.withResolvers<void>();
		afterRebuild(ctx, () => mainRenderDone.resolve());

		const returning = focus.unfocus();
		const arrival = main.emit({ type: "message_start", message: arrivalMessage });
		// Let attachment run as far as it can while the link check is held: the uncoordinated path
		// completes the rebuild (painting the arrival from the snapshot) while its event is still queued.
		await Promise.race([mainRenderDone.promise, flushMicrotasks(50)]);
		release();
		await Promise.all([returning, arrival, stuckEnd]);
		expect(count(ctx, "ARRIVAL_DURING_ATTACH")).toBe(1);
	});

	it("draws messages that arrive after the switch queued its rebuild once, replayed or not", async () => {
		const arrivedReply = reply("ARRIVED_REPLY [a](a.md)", 4);
		const replayed = user("REPLAYED_ARRIVAL", 5);
		const liveOnly = user("LIVE_ONLY_ARRIVAL", 6);
		const mainMessages: AgentMessage[] = [reply("EARLIER_REPLY [b](b.md)", 2)];
		const main = makeSession(mainMessages, false);
		const { ctx, focus, stuckEnd, release } = await focusBehindHeldLinkCheck(main);
		// The arrived reply's own link check (it alone asks for just `a.md`) finishes only after the
		// rebuild commits, so whatever is queued behind that check is delivered after the commit.
		const committed = Promise.withResolvers<void>();
		afterRebuild(ctx, () => committed.resolve());
		ctx.resolveAssistantMessageLinkHrefs = async hrefs => {
			if (hrefs.length === 1 && hrefs[0] === "a.md") await committed.promise;
			return new Map();
		};

		const returning = focus.unfocus();
		await flushMicrotasks();
		// The reply and one prompt are persisted before the rebuild reads the transcript; one never is.
		mainMessages.push(arrivedReply, replayed);
		const arrivals = [arrivedReply, replayed, liveOnly].flatMap(message => startEnd(main, message));
		release();
		await Promise.all([returning, stuckEnd, ...arrivals]);
		for (const needle of ["ARRIVED_REPLY", "REPLAYED_ARRIVAL", "LIVE_ONLY_ARRIVAL"])
			expect(count(ctx, needle)).toBe(1);
	});

	it("keeps a reply that starts during the switch attached to the rebuilt transcript", async () => {
		const started = reply("REPLY_DURING_SWITCH", 7);
		const continued = reply("REPLY_DURING_SWITCH AND_AFTER", 7);
		const main = makeSession([], true);
		const { ctx, focus, stuckEnd, release } = await focusBehindHeldLinkCheck(main);
		const returning = focus.unfocus();
		main.setLiveAssistant(started, []);
		const events = [
			main.emit({ type: "message_start", message: started }),
			main.emit(textDelta(started, "REPLY_DURING_SWITCH")),
		];
		release();
		await Promise.all([returning, stuckEnd, ...events]);

		main.setLiveAssistant(continued, []);
		await main.emit(textDelta(continued, " AND_AFTER"));
		expect(rendered(ctx)).toContain("AND_AFTER");
		await main.emit({ type: "message_end", message: continued });
		expect(count(ctx, "REPLY_DURING_SWITCH")).toBe(1);
		expect(rendered(ctx)).toContain("AND_AFTER");
	});

	it("draws an extension message persisted during the switch once, though its rebuilt copy is a new object", async () => {
		const extNote = note("EXT_DURING_SWITCH", 8);
		const mainMessages: AgentMessage[] = [];
		const main = makeSession(mainMessages, false);
		const { ctx, focus, stuckEnd, release } = await focusBehindHeldLinkCheck(main);
		const returning = focus.unfocus();
		await flushMicrotasks();
		// The session persists an idle display message before emitting it; the rebuild reads it back
		// from its entry as a new object.
		mainMessages.push({ ...extNote });
		const arrivals = startEnd(main, extNote);
		release();
		await Promise.all([returning, stuckEnd, ...arrivals]);
		expect(count(ctx, "EXT_DURING_SWITCH")).toBe(1);
	});

	it("draws a tool that finishes during the switch once, and still shows a retry after switching back", async () => {
		const call = reply("", 9, { content: [grep("switch-grep", "TOOL_DURING_SWITCH")], stopReason: "toolUse" });
		const finished: ToolResultMessage = {
			...result,
			toolCallId: "switch-grep",
			content: [text("SWITCH_MATCH")],
			isError: true,
			timestamp: 10,
		};
		const mainMessages: AgentMessage[] = [call];
		const main = makeSession(mainMessages, true);
		const { ctx, focus, stuckEnd, release } = await focusBehindHeldLinkCheck(main);
		const returning = focus.unfocus();
		await flushMicrotasks();
		// The tool runs and its result is persisted before the rebuild reads the transcript.
		mainMessages.push(finished);
		const arrivals = [
			main.emit(toolStart("switch-grep", "TOOL_DURING_SWITCH")),
			main.emit(toolEnd("switch-grep", finished.content, true)),
			...startEnd(main, finished),
		];
		release();
		await Promise.all([returning, stuckEnd, ...arrivals]);
		expect(count(ctx, "TOOL_DURING_SWITCH")).toBe(1);

		// F5 retry after switching back re-runs the same toolCallId.
		await main.emit({ type: "agent_start" });
		await main.emit(toolStart("switch-grep", "TOOL_DURING_SWITCH"));
		expect(ctx.pendingTools.has("switch-grep")).toBe(true);
		await main.emit({
			type: "tool_execution_update",
			toolCallId: "switch-grep",
			toolName: "grep",
			args: { pattern: "TOOL_DURING_SWITCH" },
			partialResult: { content: [text("RETRY_PROGRESS")] },
		});
		expect(rendered(ctx)).toContain("RETRY_PROGRESS");
		await main.emit(toolEnd("switch-grep", [text("RETRY_MATCH")]));
		expect(ctx.pendingTools.has("switch-grep")).toBe(false);
		expect(rendered(ctx)).toContain("RETRY_MATCH");
	});

	it("draws an older reply that ends after the transcript is read before restoring the newer live reply", async () => {
		const older = reply("OLDER_REPLY", 11);
		const newer = reply("NEWER_REPLY", 12);
		const continued = reply("NEWER_REPLY AND_AFTER", 12);
		const main = makeSession([], true);
		main.setLiveAssistant(older, []);
		const { ctx, focus, stuckEnd, release } = await focusBehindHeldLinkCheck(main);
		// Right after the rebuild reads the transcript, the older reply ends and the newer one starts.
		const stub = main.session as unknown as { buildTranscriptSessionContext: () => SessionContext };
		const read = stub.buildTranscriptSessionContext.bind(stub);
		let raced: Promise<unknown> | undefined;
		stub.buildTranscriptSessionContext = () => {
			const context = read();
			raced ??= Promise.resolve().then(() => {
				const ended = main.emit({ type: "message_end", message: older });
				main.setLiveAssistant(newer, []);
				return Promise.all([ended, main.emit({ type: "message_start", message: newer })]);
			});
			return context;
		};
		const returning = focus.unfocus();
		release();
		await Promise.all([returning, stuckEnd]);
		await raced;
		// Before the newer reply sends anything else, both are on screen, the older one first.
		const switched = rendered(ctx);
		expect(count(ctx, "OLDER_REPLY")).toBe(1);
		expect(count(ctx, "NEWER_REPLY")).toBe(1);
		expect(switched.indexOf("OLDER_REPLY")).toBeLessThan(switched.indexOf("NEWER_REPLY"));

		main.setLiveAssistant(continued, []);
		await main.emit(textDelta(continued, " AND_AFTER"));
		await main.emit({ type: "message_end", message: continued });
		expect(count(ctx, "OLDER_REPLY")).toBe(1);
		expect(count(ctx, "NEWER_REPLY")).toBe(1);
		expect(rendered(ctx)).toContain("AND_AFTER");
	});

	it.each([
		{
			label: "a tool-calling message update",
			home: "MAIN_AFTER_SWITCH",
			head: "WORKER_HEAD [h](head.md)",
			// The update's first tool call makes `syncAssistantMessage` await link resolution.
			tail: [],
			last: grep("stale-grep", "STALE_TOOL"),
			calls: ["stale-grep"],
			held: () => true,
			stale: ["WORKER_HEAD", "STALE_TOOL"],
		},
		{
			label: "a post-tool segment",
			home: "MAIN_SEGMENT_HOME",
			head: "WORKER_SEG_HEAD [h](head.md)",
			tail: [grep("seg-grep-1", "SEG_ONE"), text("STALE_SEGMENT [s](segment.md)")],
			last: grep("seg-grep-2", "SEG_TWO"),
			calls: ["seg-grep-1", "seg-grep-2"],
			// Only the closed post-tool segment's own check is held; the before-tools check resolves.
			held: (hrefs: readonly string[]) => hrefs.includes("segment.md"),
			stale: ["STALE_SEGMENT"],
		},
	])(
		"drops $label whose link check finishes after a focus switch",
		async ({ home, head, tail, last, calls, held, stale }) => {
			const main = makeSession([user(home, 20)], false);
			const worker = makeSession([], true);
			const { ctx, focus } = createFixture(main, worker, { smoothStreaming: false });
			const started = reply(head, 21);
			const toolUpdate = reply(head, 21, { content: [text(head), ...tail, last] });
			const links = holdLinks(ctx, held);
			await focus.focusAgent("Worker");
			await worker.emit({ type: "message_start", message: started });
			const stuckUpdate = worker.emit({
				type: "message_update",
				message: toolUpdate,
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: tail.length + 1,
					toolCall: last,
					partial: toolUpdate,
				},
			});
			await links.started;

			// The switch resets the streaming state synchronously, then queues its rebuild behind this update.
			const returning = focus.unfocus();
			links.release();
			await Promise.all([returning, stuckUpdate]);

			expect(rendered(ctx)).toContain(home);
			for (const needle of stale) expect(rendered(ctx)).not.toContain(needle);
			for (const id of calls) expect(ctx.pendingTools.has(id)).toBe(false);
			expect(ctx.streamingMessage).toBeUndefined();
		},
	);

	it("draws a later message that only collides with a replayed one on its timestamp key", async () => {
		const { ctx, main } = await roundTrip(makeSession([note("FIRST_NOTE", 30), user("FIRST_PROMPT", 31)], false));
		// Same custom type and timestamp as the replayed note, and same timestamp/attribution as the
		// replayed prompt: the cheap identity keys collide, but these are different messages.
		for (const message of [note("SECOND_NOTE", 30), user("SECOND_PROMPT", 31)]) {
			await main.emit({ type: "message_start", message });
			await main.emit({ type: "message_end", message });
		}
		for (const needle of ["FIRST_NOTE", "SECOND_NOTE", "FIRST_PROMPT", "SECOND_PROMPT"]) {
			expect(count(ctx, needle)).toBe(1);
		}
	});
});

describe("advisor.syncEnd across a focus rebuild", () => {
	const reply = (value: string, timestamp: number, extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
		role: "assistant",
		content: value ? [text(value)] : [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage,
		timestamp,
		...extra,
	});

	it("draws nothing of a held reply still streaming when the view returns from a subagent", async () => {
		const main = makeSession([user("ASK", 1)], true);
		// No reveal animation: anything restored would draw its whole text at once.
		const { ctx, focus } = createFixture(main, undefined, { smoothStreaming: false });
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		// The agent streams the reply; the gate keeps it from every listener until its review decides.
		main.setHeldAssistant(reply("HELD_TEXT", 2));
		await focus.unfocus();

		expect(rendered(ctx)).toContain("ASK");
		expect(rendered(ctx)).not.toContain("HELD_TEXT");
		expect(ctx.streamingMessage).toBeUndefined();
	});

	it("turns a draft a rebuild drew folded back into the reply when its rewrite fails, drawn once", async () => {
		const draft = reply("DRAFT_REPLY", 2);
		const main = makeSession([user("ship it?", 1)], true);
		const { ctx, focus } = createFixture(main);
		await ctx.renderInitialMessages();
		// The gate is the main session's: its updates reach the view while it shows that session.
		Object.defineProperty(ctx, "session", { configurable: true, get: () => main.session });
		ctx.eventController.subscribeToAgent();
		main.notifySyncEnd({ phase: "revising", replacedDraft: draft });
		await ctx.eventController.runSerialized(async () => {});

		// Away and back mid-rewrite: the rebuild draws the draft folded, as the session's transcript has it.
		main.setMessages([user("ship it?", 1), { ...draft, replacedDraft: true } as AgentMessage]);
		await focus.focusAgent("Worker");
		await focus.unfocus();
		expect(rendered(ctx)).toContain("Draft replaced after review");
		expect(rendered(ctx)).not.toContain("DRAFT_REPLY");

		// The rewrite fails; the gate shows the draft as written: its phase ends, then its own events replay.
		await main.emit({ type: "message_start", message: reply("", 3) });
		await main.emit({
			type: "message_end",
			message: reply("HALF_REWRITE", 3, { stopReason: "error", errorMessage: "rewrite failed" }),
		});
		main.notifySyncEnd({ phase: undefined });
		await ctx.eventController.runSerialized(async () => {});
		await main.emit({ type: "message_start", message: reply("", 2) });
		await main.emit({ type: "message_end", message: { ...draft } });

		const shown = rendered(ctx);
		expect(shown).not.toContain("Draft replaced after review");
		expect(count(ctx, "DRAFT_REPLY")).toBe(1);
		// In the rebuilt row, ahead of the failed rewrite.
		expect(shown.indexOf("DRAFT_REPLY")).toBeLessThan(shown.indexOf("HALF_REWRITE"));
		// Its replayed end finished the row: nothing is left streaming for a later reply to displace.
		expect(ctx.streaming).toBeUndefined();
	});

	it("turns a worker-hosted draft its focus rebuild drew folded back into the reply when its rewrite fails", async () => {
		// The worker's own session, reviewed by an advisor that asks for a rewrite.
		const rewriting = Promise.withResolvers<void>();
		const failRewrite = Promise.withResolvers<void>();
		const primary = createMockModel({
			responses: [
				{ content: ["DRAFT_REPLY"] },
				async () => {
					rewriting.resolve();
					await failRewrite.promise;
					return { throw: "rewrite failed" };
				},
			],
		});
		const advisor = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "a1", name: "advise", arguments: { note: "WRONG", severity: "blocker" } },
					],
				},
			],
			handler: { content: [] },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: sonnet(), systemPrompt: ["worker"], tools: [] },
			convertToLlm,
			streamFn: primary.stream,
		});
		const settings = Settings.isolated({
			"advisor.syncBacklog": "off",
			"advisor.syncEnd": "on",
			"retry.enabled": false,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.create(harnessDir().path(), harnessDir().path()),
			settings,
			modelRegistry: createTestRegistry().modelRegistry,
			advisorStreamFn: advisor.stream,
		});
		cleanups.push(() => void session.dispose());
		expect(session.setAdvisorEnabled(true)).toBe(true);

		// Main's mirror of it: watches and persistence settles reach the worker, every notification crosses as on the wire.
		let mirror: RemoteAgentSession | undefined;
		const host = {
			id: 2,
			call: async (method: string) =>
				method === "settleInFlightMessagePersistence" ? session.settleInFlightMessagePersistence() : undefined,
			notify: (method: string, ...args: unknown[]) => {
				if (method === "watch") publisher.watch(args[0] as boolean);
			},
		} as unknown as RemoteObject<SessionHostProtocol>;
		const bridge: RemoteObject<SessionBridgeProtocol> = {
			id: 1,
			call: () => Promise.reject(new Error("unexpected call")),
			callSync: (() => []) as RemoteObject<SessionBridgeProtocol>["callSync"],
			notify: (method, ...args) => {
				if (method === "opened") {
					const opened = args[0] as SessionOpened;
					mirror = new RemoteAgentSession({
						// Keys lead with their home thread: this session lives on a worker's.
						key: opened.key.replace(/^[^:]*:/, "worker-1:"),
						home: "w1",
						agentId: opened.agentId,
						host: new SessionHostClient(host),
						state: opened.state,
						messages: opened.messages,
					});
					return;
				}
				// Every other notification leads with the session key.
				const [, ...wire] = structuredClone(args) as unknown[];
				const apply = mirror!;
				if (method === "view") apply.applyView(...(wire as Parameters<RemoteAgentSession["applyView"]>));
				else if (method === "viewPatch") apply.applyViewPatch(wire[0] as Partial<SessionViewState>);
				else if (method === "entries") apply.applyEntries(wire[0] as SessionEntriesDelta);
				else if (method === "event") apply.applyEvent(...(wire as Parameters<RemoteAgentSession["applyEvent"]>));
				else if (method === "messages") apply.applyMessages(wire[0] as SessionMessagesDelta);
				else if (method === "patch") apply.applyPatch(wire[0] as Partial<PublishedSessionState>);
				else if (method === "runState") apply.applyRunState(wire[0] as SessionRunState);
			},
		};
		const publisher = new SessionPublisher(session, new SessionBridgeClient(bridge));
		const { ctx, focus } = createFixture(makeSession([user("MAIN_ASK", 1)], false), {
			session: mirror as unknown as AgentSession,
		} as SessionStub);
		await ctx.renderInitialMessages();

		// Focused while the worker's rewrite runs: the rebuild draws the draft folded.
		const ran = session.prompt("ship it?").then(() => session.waitForIdle());
		await rewriting.promise;
		await focus.focusAgent("Worker");
		expect(rendered(ctx)).toContain("Draft replaced after review");
		expect(rendered(ctx)).not.toContain("DRAFT_REPLY");

		// The rewrite fails: the worker replays the draft, and no gate update crosses the wire.
		failRewrite.resolve();
		await ran;
		await flushMicrotasks();
		await ctx.eventController.runSerialized(async () => {});

		expect(rendered(ctx)).not.toContain("Draft replaced after review");
		expect(count(ctx, "DRAFT_REPLY")).toBe(1);
		contextDisplay(ctx).toolOutputExpanded.set(true);
		expect(count(ctx, "DRAFT_REPLY")).toBe(1);
	});
});
