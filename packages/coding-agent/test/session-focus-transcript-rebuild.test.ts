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
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import {
	cfgDisplayCollapseCompacted,
	cfgDisplayCompactionHistoryLimit,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { collected, COLLECT_DEADLINE_MS, liveAfterGc } from "./helpers/gc";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ColdStore } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionInitEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { AgentProgress, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";
import { nativeShell } from "./helpers/native-shell";
import { testModel } from "./helpers/t-model-3";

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

function toolCallMessage(id: string, name: string, args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "toolUse",
		usage,
		timestamp: Date.now(),
	};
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
		agent: {
			get state() {
				return { streamMessage: liveMessage };
			},
			getPendingToolResults: () => bufferedResults,
		},
		subscribe(next: (event: AgentSessionEvent) => Promise<void> | void) {
			listener = next;
			return () => {
				if (listener === next) listener = undefined;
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
		requests: new RequestMonitor(),
		sessionManager: {
			getCwd: () => process.cwd(),
			getEntries: () => messages,
			getEntriesView() {
				return this.getEntries();
			},
			getLeafId: () => null,
			getSessionId: () => "fixture",
			bodyRevision: 0,
			getConversationTip: () => undefined,
		},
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
	// The context layers defaults onto the stub. Fault injection and focus must target that same session.
	main.session = ctx.session;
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
	ctx.parkView = helpers.parkView.bind(helpers);
	ctx.showActiveModelNotice = helpers.showActiveModelNotice.bind(helpers);
	const eventController = new EventController(ctx);
	ctx.eventController = eventController;
	const focus = new SessionFocusController(ctx, registry, () => lifecycle);
	Object.defineProperty(ctx, "viewSession", { configurable: true, get: () => focus.target ?? ctx.session });
	ctx.unsubscribe = main.session.subscribe(event => eventController.handleEvent(event));
	cleanups.push(() => {
		focus.dispose();
		ctx.unsubscribe?.();
		ctx.eventController.dispose();
		for (const component of ctx.pendingTools.values()) component.seal();
	});
	return { ctx, focus, main, worker, helpers };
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
	it("keeps plan notices in their own transcript and only repeats them after a model switch", async () => {
		const { ctx, focus, main, worker } = createFixture(makeSession([], true), makeSession([], true));
		const plan = testModel({ provider: "google-ai-ultra", id: "MAIN_PLAN" });
		Object.assign(main.session, { model: plan });
		Object.assign(worker.session, { model: testModel({ provider: "google-ai-ultra", id: "WORKER_PLAN" }) });
		await ctx.renderInitialMessages();
		await main.emit({ type: "agent_start" });

		await focus.focusAgent("Worker");
		await worker.emit({ type: "agent_start" });
		expect(count(ctx, "WORKER_PLAN")).toBe(1);
		await focus.unfocus();
		await focus.focusAgent("Worker");
		await focus.unfocus();
		await main.emit({ type: "agent_start" });
		expect(rendered(ctx)).not.toContain("WORKER_PLAN");
		expect(count(ctx, "MAIN_PLAN")).toBe(1);

		Object.assign(main.session, { model: testModel({ id: "OTHER" }) });
		await main.emit({ type: "model_changed" });
		Object.assign(main.session, { model: plan });
		await main.emit({ type: "model_changed" });
		expect(count(ctx, "MAIN_PLAN")).toBe(2);
	});

	it("keeps main's mounted history on append but drops it if a parked prompt was replaced", async () => {
		const messages = [user("MAIN_PROMPT", 1)];
		const { ctx, focus } = createFixture(
			makeSession(messages, false),
			makeSession([user("WORKER_PROMPT", 2)], false),
		);
		await ctx.renderInitialMessages();
		const mounted = ctx.shell.transcript.blocks()[0]!;
		await focus.focusAgent("Worker");
		expect(rendered(ctx)).toContain("WORKER_PROMPT");
		expect(rendered(ctx)).not.toContain("MAIN_PROMPT");
		await focus.unfocus();
		expect(ctx.shell.transcript.blocks()[0]).toBe(mounted);
		expect(rendered(ctx)).not.toContain("WORKER_PROMPT");

		await focus.focusAgent("Worker");
		messages.push(user("NEW_WHILE_AWAY", 3));
		await focus.unfocus();
		expect(ctx.shell.transcript.blocks()[0]).toBe(mounted);
		expect(count(ctx, "MAIN_PROMPT")).toBe(1);
		expect(count(ctx, "NEW_WHILE_AWAY")).toBe(1);
		const later = ctx.transcriptBlocks.get(messages[1]!);

		await focus.focusAgent("Worker");
		messages[0] = user("REPLACED_PROMPT", 1);
		await focus.unfocus();
		expect(mounted.node.disposed).toBe(true);
		expect(rendered(ctx)).not.toContain("MAIN_PROMPT");
		expect(count(ctx, "REPLACED_PROMPT")).toBe(1);
		expect(ctx.transcriptBlocks.get(messages[1]!)).toBe(later);
	});

	it("drains a lost completion into the transcript before rebuilding the main session", async () => {
		const { ctx, focus, main } = createFixture();
		await ctx.renderInitialMessages();
		const waitCard = ctx.pendingTools.get("wait-1")!.block;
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
		expect(ctx.shell.transcript.blocks()).toContain(waitCard);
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

describe("bounded inline history", () => {
	function bounded(streaming: boolean, jobs: string[] = []) {
		const journal = SessionManager.inMemory();
		const main = makeSession([], streaming, jobs);
		const { ctx, focus } = createFixture(main);
		const settings = Settings.instance;
		const collapsed = cfgDisplayCollapseCompacted.get(settings);
		const limit = cfgDisplayCompactionHistoryLimit.get(settings);
		cfgDisplayCollapseCompacted.set(settings, false);
		cfgDisplayCompactionHistoryLimit.set(settings, 1);
		cleanups.push(() => {
			cfgDisplayCollapseCompacted.set(settings, collapsed);
			cfgDisplayCompactionHistoryLimit.set(settings, limit);
		});
		main.session.buildTranscriptSessionContext = options =>
			journal.buildSessionContext({ ...options, transcript: true });
		return { journal, main, ctx, focus };
	}

	const hiddenResult = (id: string, isError = false): ToolResultMessage => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "grep",
		content: [text(isError ? "CANCELLED_OUTPUT" : "HIDDEN_OUTPUT")],
		isError,
		timestamp: 1150,
	});

	it.each(["manual", "auto", "cancelled"])("keeps a completed tool behind the %s cut during focus", async kind => {
		const { journal, main, ctx, focus } = bounded(true);
		const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const step = { ...billed(1100, "toolUse"), content: [grep("hidden-call", "HIDDEN_PATTERN")] };
		const finished = hiddenResult("hidden-call", kind === "cancelled");
		const returning = focus.unfocus();
		journal.appendMessage(step);
		journal.appendMessage(finished);
		journal.appendCompaction("summary", undefined, first, 9000);
		const result = { summary: "summary", firstKeptEntryId: first, tokensBefore: 9000 };
		const arrivals = [
			main.emit({ type: "message_end", message: structuredClone(step) }),
			main.emit(toolStart("hidden-call", "HIDDEN_PATTERN")),
			main.emit({
				type: "tool_execution_update",
				toolCallId: "hidden-call",
				toolName: "grep",
				args: {},
				partialResult: { content: [text("HIDDEN_PROGRESS")], details: {} },
			}),
			main.emit(toolEnd("hidden-call", finished.content, finished.isError)),
			...startEnd(main, structuredClone(finished)),
			...startEnd(main, structuredClone(finished)),
		];
		if (kind === "auto") {
			arrivals.push(
				main.emit({ type: "auto_compaction_end", action: "snapcompact", result, aborted: false, willRetry: false }),
			);
		} else {
			arrivals.push(main.emit({ type: "manual_compaction_end", result, aborted: false }));
		}
		await Promise.all([returning, ...arrivals]);
		expect(rendered(ctx)).not.toMatch(/HIDDEN_|CANCELLED_OUTPUT/);
		expect(ctx.pendingTools.has("hidden-call")).toBe(false);
		const answer = billed(1200, "stop");
		await Promise.all(startEnd(main, answer));
		const entry = ctx.transcriptEntry(ctx.transcriptBlocks.get(answer)!);
		if (entry?.kind !== "assistant") throw new Error("Missing answer after the cut");
		expect(entry.view.turnUsage.peek()).toEqual({ input: 200, output: 20, cost: 2, elapsedMs: 300 });
	});

	it("keeps a fresh retry with a reused ID when a stale result is repeated during focus", async () => {
		const { journal, main, ctx, focus } = bounded(true);
		const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const old = hiddenResult("retry");
		journal.appendMessage({ ...billed(1100, "toolUse"), content: [grep("retry", "HIDDEN_PATTERN")] });
		journal.appendMessage(old);
		journal.appendCompaction("summary", undefined, first, 9000);
		const returning = focus.unfocus();
		const events = [
			main.emit(toolStart("retry", "HIDDEN_PATTERN")),
			main.emit(toolEnd("retry", old.content)),
			...startEnd(main, old),
			main.emit(toolStart("retry", "FRESH_PATTERN")),
			...startEnd(main, structuredClone(old)),
		];
		await Promise.all([returning, ...events]);
		expect(ctx.pendingTools.has("retry")).toBe(true);
		expect(rendered(ctx)).not.toContain("HIDDEN_");
		await main.emit(toolEnd("retry", [text("FRESH_OUTPUT")]));
		expect(count(ctx, "FRESH_OUTPUT")).toBe(1);
		expect(count(ctx, "FRESH_PATTERN")).toBe(1);
	});

	it("does not apply an orphaned hidden completion to a later call with the same ID", async () => {
		const { journal, main, ctx, focus } = bounded(true);
		const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const old = hiddenResult("orphan");
		journal.appendMessage({ ...billed(1100, "toolUse"), content: [grep("orphan", "old")] });
		journal.appendMessage(old);
		journal.appendCompaction("summary", undefined, first, 9000);
		const returning = focus.unfocus();
		await Promise.all([returning, main.emit(toolEnd("orphan", old.content)), ...startEnd(main, old)]);
		await main.emit(toolStart("orphan", "new"));
		expect(ctx.pendingTools.has("orphan")).toBe(true);
		expect(rendered(ctx)).not.toContain("HIDDEN_OUTPUT");
		await main.emit(toolEnd("orphan", [text("FRESH_OUTPUT")]));
		expect(count(ctx, "FRESH_OUTPUT")).toBe(1);
	});

	it("keeps the visible sibling when parallel calls settle in reverse order across a cut", async () => {
		const { journal, main, ctx, focus } = bounded(true);
		const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const step = { ...billed(1100, "toolUse"), content: [grep("a", "HIDDEN_PATTERN"), grep("b", "VISIBLE_PATTERN")] };
		const a = hiddenResult("a");
		const b = { ...hiddenResult("b"), content: [text("VISIBLE_OUTPUT")] };
		const returning = focus.unfocus();
		journal.appendMessage(step);
		journal.appendMessage(a);
		journal.appendCompaction("summary", undefined, first, 9000);
		journal.appendMessage(b);
		await Promise.all([
			returning,
			main.emit({ type: "message_end", message: structuredClone(step) }),
			main.emit(toolStart("a", "HIDDEN_PATTERN")),
			main.emit(toolStart("b", "VISIBLE_PATTERN")),
			main.emit(toolEnd("b", b.content)),
			main.emit(toolEnd("a", a.content)),
			...startEnd(main, a),
			...startEnd(main, b),
		]);
		expect(rendered(ctx)).not.toContain("HIDDEN_");
		expect(count(ctx, "VISIBLE_OUTPUT")).toBe(1);
		expect(count(ctx, "VISIBLE_PATTERN")).toBe(1);
	});

	it.each(["immediate", "delayed", "duplicate", "stale-first", "stale-before-delayed"])(
		"keeps an identical result from a later attempt with %s delivery",
		async delivery => {
			const { journal, main, ctx, focus } = bounded(true);
			const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
			await ctx.renderInitialMessages();
			await focus.focusAgent("Worker");
			const old = hiddenResult("retry");
			main.session.sessionManager.getLeafId = () => journal.getLeafId();
			main.session.sessionManager.getBranch = from => journal.getBranch(from);
			// Only the duplicate scenario delivers the original invocation after subscribing.
			const attaching = delivery === "duplicate" ? focus.unfocus() : undefined;
			journal.appendMessage({ ...billed(1100, "toolUse"), content: [grep("retry", "first")] });
			journal.appendMessage(old);
			journal.appendCompaction("summary", undefined, first, 9000);
			const returning = attaching ?? focus.unfocus();
			const fresh = { ...old, timestamp: 5000 };
			const delayed = delivery === "delayed" || delivery === "stale-before-delayed";
			await Promise.all([
				returning,
				...(delivery === "duplicate"
					? [
							main.emit(toolStart("retry", "first")),
							main.emit(toolEnd("retry", old.content)),
							...startEnd(main, old),
						]
					: []),
				main.emit(toolStart("retry", "NEW_ATTEMPT")),
				main.emit(toolEnd("retry", old.content)),
				...(delivery === "duplicate" || delivery.startsWith("stale-") ? startEnd(main, structuredClone(old)) : []),
				...(delayed ? [] : startEnd(main, fresh)),
			]);
			if (delayed) await Promise.all(startEnd(main, fresh));
			expect(count(ctx, "NEW_ATTEMPT")).toBe(1);
		},
	);

	it("consumes a hidden result even if the canonical tool output was transformed before persistence", async () => {
		const { journal, main, ctx, focus } = bounded(true);
		const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const old = hiddenResult("a");
		journal.appendMessage({ ...billed(1100, "toolUse"), content: [grep("a", "HIDDEN_PATTERN")] });
		journal.appendMessage(old);
		journal.appendCompaction("summary", undefined, first, 9000);
		const returning = focus.unfocus();
		await Promise.all([
			returning,
			main.emit(toolStart("a", "HIDDEN_PATTERN")),
			main.emit(toolEnd("a", [text("RAW_OUTPUT")])),
			...startEnd(main, old),
		]);
		expect(rendered(ctx)).not.toMatch(/HIDDEN_|RAW_OUTPUT/);
	});

	it("keeps a reused background call live when a previous job's last frame is in the journal", async () => {
		const { journal, main, ctx, focus } = bounded(false, ["job-bg"]);
		main.session.sessionManager.getEntries = () => journal.getEntries();
		const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
		journal.appendMessage(backgroundTaskCall);
		journal.appendMessage({
			...backgroundTaskRunningResult,
			details: { async: { state: "running", jobId: "old-job" } },
		});
		const previous = backgroundProgressUpdate("PREVIOUS_JOB", "completed").partialResult;
		journal.appendCustomEntry("job_result", {
			toolCallId: "task-bg",
			toolName: "task",
			result: { ...previous, details: { ...previous.details, async: { state: "completed", jobId: "old-job" } } },
		});
		journal.appendCompaction("cut", undefined, first, 9000);
		journal.appendMessage({ role: "user", content: "new", timestamp: 2 });
		journal.appendMessage(backgroundTaskCall);
		journal.appendMessage(backgroundTaskRunningResult);
		await ctx.renderInitialMessages();
		expect(ctx.pendingTools.has("task-bg")).toBe(true);
		await focus.focusAgent("Worker");
		const stale = backgroundProgressUpdate("PREVIOUS_JOB", "completed");
		stale.partialResult.details = { async: { state: "completed", jobId: "old-job" } };
		await main.emitToolUpdate(stale);
		await focus.unfocus();
		expect(ctx.pendingTools.has("task-bg")).toBe(true);
		await main.emitToolUpdate(stale);
		expect(ctx.pendingTools.has("task-bg")).toBe(true);
		await main.emitToolUpdate(backgroundProgressUpdate("NEW_JOB"));
		expect(count(ctx, "NEW_JOB")).toBe(1);
		expect(rendered(ctx)).not.toContain("PREVIOUS_JOB");
	});

	it.each([true, false])(
		"preserves only a still-running detached tool after a queued completion (active %p)",
		async running => {
			const { journal, main, ctx, focus } = bounded(false, running ? ["job-bg"] : []);
			main.session.sessionManager.getEntries = () => journal.getEntries();
			const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1 });
			await ctx.renderInitialMessages();
			await focus.focusAgent("Worker");
			const returning = focus.unfocus();
			journal.appendMessage(backgroundTaskCall);
			journal.appendMessage(backgroundTaskRunningResult);
			journal.appendCompaction("cut", undefined, first, 9000);
			if (!running)
				journal.appendCustomEntry("job_result", {
					toolCallId: "task-bg",
					toolName: "task",
					result: backgroundProgressUpdate("FINISHED", "completed").partialResult,
				});
			await Promise.all([
				returning,
				main.emit({ type: "tool_execution_start", toolCallId: "task-bg", toolName: "task", args: bgTask }),
				main.emit({
					type: "tool_execution_end",
					toolCallId: "task-bg",
					toolName: "task",
					result: backgroundTaskRunningResult,
					isError: false,
				}),
				...startEnd(main, backgroundTaskRunningResult),
			]);
			expect(ctx.pendingTools.has("task-bg")).toBe(running);
			if (running) {
				await main.emitToolUpdate(backgroundProgressUpdate("REAL_PROGRESS"));
				expect(count(ctx, "REAL_PROGRESS")).toBe(1);
				await main.emitToolUpdate(backgroundProgressUpdate("JOB_DONE", "completed"));
				expect(ctx.pendingTools.has("task-bg")).toBe(false);
			} else {
				const rows = rendered(ctx);
				await ctx.renderInitialMessages({ clearTerminalHistory: true });
				expect(rows).toEqual(rendered(ctx));
			}
		},
	);

	it.each([false, true])(
		"releases the focus queue while the main subscription stays live (failed replay %p)",
		async fail => {
			const { journal, main, ctx, focus } = bounded(true);
			const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
			journal.appendMessage({ ...billed(1100, "toolUse"), content: [grep("gc", "old")] });
			const old = hiddenResult("gc");
			journal.appendMessage(old);
			journal.appendCompaction("summary", undefined, first, 9000);
			await ctx.renderInitialMessages();
			await focus.focusAgent("Worker");
			const refs: WeakRef<object>[] = [];
			let snapshot: WeakRef<object> | undefined;
			const read = main.session.buildTranscriptSessionContext;
			main.session.buildTranscriptSessionContext = options => {
				if (fail) throw new Error("test rebuild failure");
				const context = read(options);
				if (context.replaySources) snapshot = new WeakRef(context.replaySources.hidden);
				return context;
			};
			const returning = focus.unfocus();
			if (fail) await expect(returning).rejects.toThrow("test rebuild failure");
			else {
				const preview = () => {
					const update = { streaming: true };
					refs.push(new WeakRef(update));
					return main.emit({ type: "tool_stream_update", toolName: "grep", toolCallId: "gc", update });
				};
				await Promise.all([
					returning,
					preview(),
					main.emit(toolStart("gc", "old")),
					preview(),
					main.emit(toolEnd("gc", old.content)),
					...startEnd(main, old),
				]);
				if (!snapshot) throw new Error("Missing bounded focus snapshot");
				expect(await collected(snapshot, COLLECT_DEADLINE_MS)).toBe(true);
			}
			for (let i = 0; i < 6; i++) {
				const event = { type: "turn_start" } as const;
				refs.push(new WeakRef(event));
				await main.emit(event);
			}
			expect(await liveAfterGc(refs)).toBeLessThanOrEqual(1);
			expect(main.hasListener()).toBe(true);
			await main.emit(toolStart("fresh", "LIVE_AFTER_GC"));
			expect(ctx.pendingTools.has("fresh")).toBe(true);
		},
		20000,
	);

	it("does not rehydrate hidden grep results to find a different running task", async () => {
		const { journal, ctx } = bounded(false, ["unrelated"]);
		journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
		const old = hiddenResult("cold");
		journal.appendMessage(old);
		const first = journal.appendMessage({ role: "user", content: "kept", timestamp: 2 });
		journal.appendCompaction("cut", undefined, first, 9000);
		journal.appendMessage({ role: "user", content: "after cut", timestamp: 3 });
		let reads = 0;
		Object.defineProperty(old, "details", {
			get() {
				reads++;
				return {};
			},
		});
		await ctx.renderInitialMessages();
		expect(rendered(ctx)).toContain("after cut");
		expect(reads).toBe(0);
	});

	it.each(["completed", "snapshot", "unrelated", "frame"])(
		"keeps hidden shell output cold during %s replay",
		async mode => {
			const jobs = mode === "snapshot" ? ["job-bg", "job-shell"] : mode === "unrelated" ? ["other-job"] : [];
			const { journal, main, ctx } = bounded(false, jobs);
			const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
			const shell = { ...hiddenResult("cold"), toolName: "bash", details: { output: "x".repeat(4096) } };
			journal.appendMessage(shell);
			journal.appendMessage(toolCallMessage("shell-bg", "bash", { command: "sleep 30" }));
			const running = {
				...hiddenResult("shell-bg"),
				toolName: "bash",
				details: { async: { state: "running", jobId: "job-shell" }, output: "x".repeat(4096) },
			};
			journal.appendMessage(running);
			journal.appendMessage(backgroundTaskCall);
			journal.appendMessage(backgroundTaskRunningResult);
			journal.appendCompaction("cut", undefined, first, 9000);
			journal.appendMessage({ role: "user", content: "after cut", timestamp: 2 });
			if (!jobs.length) {
				await main.emitToolUpdate(backgroundProgressUpdate("progress", mode === "frame" ? "running" : "completed"));
			}
			const store = ColdStore.open(tmpdir());
			expect(store?.stow(shell, "details")).toBe(true);
			expect(store?.stow(running, "details")).toBe(true);
			const helpers = new UiHelpers(ctx);
			const reads = spyOn(fs, "readSync");
			try {
				const context = helpers.transcriptContext(main.session, false, true);
				const visible = context.messages.flatMap(message =>
					message.role === "toolResult" ? [message.toolCallId] : [],
				);
				expect(visible).toEqual(
					mode === "frame" ? ["task-bg"] : mode === "snapshot" ? ["shell-bg", "task-bg"] : [],
				);
				if (mode !== "snapshot") expect(reads).not.toHaveBeenCalled();
				expect(Object.getOwnPropertyDescriptor(shell, "details")?.get).toBeDefined();
				reads.mockClear();
				expect(shell.details.output).toHaveLength(4096);
				expect(reads).toHaveBeenCalled();
			} finally {
				reads.mockRestore();
			}
		},
	);

	it.each(["selected", "cached sibling", "shared", "wake", "ambiguous"])(
		"uses the job outcome of the selected branch on replay (%s)",
		async scenario => {
			const { journal, main, ctx } = bounded(false);
			main.session.sessionManager.getEntries = () => journal.getEntries();
			main.session.sessionManager.getEntriesView = () => journal.getEntriesView();
			main.session.sessionManager.getBranch = from => journal.getBranch(from);
			main.session.sessionManager.getBranchView = () => journal.getBranchView();
			main.session.sessionManager.getLeafId = () => journal.getLeafId();
			const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
			journal.appendCompaction("cut", undefined, first, 9000);
			journal.appendMessage({ role: "user", content: "current", timestamp: 2 });
			journal.appendMessage(backgroundTaskCall);
			const fork = journal.appendMessage(backgroundTaskRunningResult);
			const finish = (marker: string) => {
				const event = backgroundProgressUpdate(marker, "completed");
				event.partialResult.content = [text(marker)];
				event.partialResult.details = {
					projectAgentsDir: null,
					results: [],
					totalDurationMs: 500,
					async: { type: "task", state: "completed", jobId: "job-bg" },
				};
				journal.appendCustomEntry("job_result", {
					toolCallId: "task-bg",
					toolName: "task",
					result: event.partialResult,
				});
				return event;
			};
			if (scenario !== "shared" && scenario !== "ambiguous") finish("ALPHA_RESULT");
			const leaf = journal.appendMessage({ role: "user", content: "alpha", timestamp: 3 });
			journal.branch(fork);
			const sibling = finish("BETA_RESULT");
			if (scenario === "ambiguous") {
				journal.branch(fork);
				finish("GAMMA_RESULT");
			}
			if (scenario === "cached sibling" || scenario === "ambiguous") await main.emitToolUpdate(sibling);
			journal.branch(leaf);
			if (scenario === "wake") {
				const wake = backgroundProgressUpdate("LIVE_WAKE");
				wake.partialResult.details = {
					...wake.partialResult.details,
					async: { state: "running", jobId: "wake", jobIds: ["job-bg"], wakeRevision: 1, type: "task" },
				};
				await main.emitToolUpdate(wake);
			}
			ctx.toolOutputExpanded = true;
			await ctx.renderInitialMessages();
			expect(count(ctx, "GAMMA_RESULT")).toBe(0);
			expect(count(ctx, "BETA_RESULT")).toBe(scenario === "shared" ? 1 : 0);
			expect(count(ctx, "ALPHA_RESULT")).toBe(scenario === "selected" || scenario === "cached sibling" ? 1 : 0);
			expect(count(ctx, "LIVE_WAKE")).toBe(scenario === "wake" ? 1 : 0);
		},
	);

	it.each([0, 1])("keeps a sibling's cached bash changes out of a focus replay with limit %d", async limit => {
		const { journal, main, ctx, focus } = bounded(false);
		cfgDisplayCompactionHistoryLimit.set(Settings.instance, limit);
		main.session.sessionManager.getEntries = () => journal.getEntries();
		main.session.sessionManager.getEntriesView = () => journal.getEntriesView();
		main.session.sessionManager.getBranchView = () => journal.getBranchView();
		main.session.sessionManager.getLeafId = () => journal.getLeafId();
		const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
		journal.appendCompaction("cut", undefined, first, 9000);
		journal.appendMessage({ role: "user", content: "current", timestamp: 2 });
		const call = toolCallMessage("shell-job", "bash", { command: "work" });
		journal.appendMessage(call);
		const fork = journal.appendMessage({
			...hiddenResult("shell-job"),
			toolName: "bash",
			details: { async: { state: "running", jobId: "job-bg" } },
		});
		const record = (name: string) => {
			const result = {
				content: [text(name)],
				details: {
					async: { state: "completed", jobId: "job-bg" },
					changes: [{ tool: "write", args: { path: name, content: "text" } }],
				},
			};
			journal.appendCustomEntry("job_result", { toolName: "bash", toolCallId: "shell-job", result });
			return result;
		};
		record("alpha.txt");
		const leaf = journal.getLeafId()!;
		journal.branch(fork);
		const sibling = record("beta.txt");
		journal.branch(leaf);
		Object.defineProperty(main.session, "messages", { configurable: true, get: () => [call] });
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		await main.emitToolUpdate({
			type: "tool_execution_update",
			toolName: "bash",
			toolCallId: "shell-job",
			args: {},
			partialResult: sibling,
		});
		await focus.unfocus();
		expect(rendered(ctx)).toContain("alpha.txt");
		expect(rendered(ctx)).not.toContain("beta.txt");
	});

	it("keeps a hidden job's cached final frame from presenting its file changes again", async () => {
		const { journal, main, ctx, focus } = bounded(false);
		const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
		journal.appendMessage(backgroundTaskCall);
		journal.appendMessage(backgroundTaskRunningResult);
		const frame = backgroundProgressUpdate("finished job", "completed");
		journal.appendCustomEntry("job_result", { toolCallId: "task-bg", toolName: "task", result: frame.partialResult });
		journal.appendCompaction("summary", undefined, first, 9000);
		Object.defineProperty(main.session, "messages", {
			configurable: true,
			get: () => [backgroundTaskCall, backgroundTaskRunningResult],
		});
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		await main.emitToolUpdate(frame);
		await focus.unfocus();
		expect(ctx.presentFileChanges).not.toHaveBeenCalledWith("task-bg", "task", frame.partialResult.details);
		expect(ctx.pendingTools.has("task-bg")).toBe(false);
	});

	it("replays only unrelated cached completions when hidden calls reuse IDs across jobs and tools", async () => {
		const { journal, main, ctx, focus } = bounded(false);
		const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
		for (const [toolCallId, toolName, jobIds] of [
			["batch", "task", ["previous", "job-bg"]],
			["batch", "task", ["later"]],
			["retry", "task", ["previous"]],
			["other", "bash", ["job-bg"]],
			["legacy", "task", []],
		] as const) {
			journal.appendMessage({
				...backgroundTaskRunningResult,
				toolCallId,
				toolName,
				details: { async: { state: "running", jobIds } },
			});
		}
		journal.appendCompaction("summary", undefined, first, 9000);
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const replayed: string[] = [];
		const handle = ctx.eventController.handleEvent.bind(ctx.eventController);
		ctx.eventController.handleEvent = event => {
			if (event.type === "tool_execution_update") replayed.push(event.toolCallId);
			return handle(event);
		};
		for (const toolCallId of ["batch", "retry", "other", "legacy", "fresh"]) {
			await main.emitToolUpdate({ ...backgroundProgressUpdate("finished", "completed"), toolCallId });
		}
		await focus.unfocus();
		expect(replayed).toEqual(["retry", "other", "fresh"]);
	});

	it("restores the right files after a hidden job finishes later than the visible job with the same call ID", async () => {
		const { journal, main, ctx } = bounded(false);
		main.session.sessionManager.getEntries = () => journal.getEntries();
		const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
		for (const jobId of ["old", "new"]) {
			journal.appendMessage(toolCallMessage("same", "bash", { command: jobId }));
			journal.appendMessage({
				...hiddenResult("same"),
				toolName: "bash",
				details: { async: { state: "running", jobId } },
			});
			if (jobId === "old") {
				journal.appendCompaction("cut", undefined, first, 9000);
				journal.appendMessage({ role: "user", content: "new", timestamp: 2 });
			}
		}
		for (const jobId of ["new", "old"]) {
			const changes = [{ tool: "write", args: { path: jobId + ".txt", content: "sample" } }];
			journal.appendCustomEntry("job_result", {
				toolCallId: "same",
				toolName: "bash",
				result: { content: [text(jobId)], details: { async: { state: "completed", jobId }, changes } },
			});
		}
		await ctx.renderInitialMessages();
		expect(rendered(ctx)).toContain("new.txt");
		expect(rendered(ctx)).not.toContain("old.txt");
	});

	it("keeps the foreground file list when a hidden background bash reused the same call ID", async () => {
		const { journal, main, ctx, focus } = bounded(false);
		main.session.sessionManager.getEntries = () => journal.getEntries();
		const changes = (path: string) => [{ tool: "write", args: { path, content: "sample" } }];
		const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
		const old = toolCallMessage("same", "bash", { command: "old" });
		journal.appendMessage(old);
		journal.appendMessage({
			...hiddenResult("same"),
			toolName: "bash",
			details: { async: { state: "running", jobId: "retired" } },
		});
		const frame = {
			content: [text("old")],
			details: { async: { state: "completed", jobId: "retired" }, changes: changes("OLD.txt") },
		};
		journal.appendCustomEntry("job_result", { toolCallId: "same", toolName: "bash", result: frame });
		journal.appendCompaction("cut", undefined, first, 9000);
		journal.appendMessage({ role: "user", content: "new", timestamp: 2 });
		const recent = toolCallMessage("same", "bash", { command: "new" });
		journal.appendMessage(recent);
		journal.appendMessage({
			...hiddenResult("same"),
			toolName: "bash",
			timestamp: 1500,
			details: { changes: changes("NEW.txt") },
		});
		Object.defineProperty(main.session, "messages", { configurable: true, get: () => [recent] });
		await ctx.renderInitialMessages();
		expect(rendered(ctx)).toContain("NEW.txt");
		expect(rendered(ctx)).not.toContain("OLD.txt");
		await focus.focusAgent("Worker");
		await main.emitToolUpdate({
			type: "tool_execution_update",
			toolName: "bash",
			toolCallId: "same",
			args: {},
			partialResult: frame,
		});
		await focus.unfocus();
		expect(rendered(ctx)).toContain("NEW.txt");
		expect(rendered(ctx)).not.toContain("OLD.txt");
	});

	it("restores a detached task across a cut and routes progress after focus returns", async () => {
		const jobs = ["job-bg"];
		const { journal, main, ctx, focus } = bounded(false, jobs);
		const first = journal.appendMessage({ role: "user", content: "original", timestamp: 1 });
		journal.appendMessage(backgroundTaskCall);
		journal.appendMessage(backgroundTaskRunningResult);
		journal.appendCompaction("summary", undefined, first, 9000);
		journal.appendMessage({ role: "user", content: "next", timestamp: 2 });
		await ctx.renderInitialMessages();
		expect(ctx.pendingTools.has("task-bg")).toBe(true);
		await focus.focusAgent("Worker");
		journal.appendCompaction("second cut", undefined, first, 9500);
		journal.appendMessage({ role: "user", content: "later", timestamp: 3 });
		jobs.length = 0; // During handoff, the latest progress frame is the only evidence of the job.
		await main.emitToolUpdate(backgroundProgressUpdate("while-away"));
		await focus.unfocus();
		expect(rendered(ctx)).toContain("later");
		expect(count(ctx, "while-away")).toBe(1);
		await main.emitToolUpdate(backgroundProgressUpdate("after-return"));
		expect(count(ctx, "after-return")).toBe(1);
		await main.emitToolUpdate(backgroundProgressUpdate("finished", "completed"));
		expect(ctx.pendingTools.has("task-bg")).toBe(false);
		await ctx.renderInitialMessages();
		expect(rendered(ctx)).not.toContain("finished");
		expect(ctx.pendingTools.has("task-bg")).toBe(false);
	});

	it("does not apply an active frame to an older detached call with the same ID", async () => {
		const { journal, ctx, main } = bounded(false);
		const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
		journal.appendMessage(backgroundTaskCall);
		journal.appendMessage({
			...backgroundTaskRunningResult,
			details: { async: { state: "running", jobId: "retired" } },
		});
		journal.appendCompaction("cut", undefined, first, 9000);
		journal.appendMessage({ role: "user", content: "new", timestamp: 2 });
		journal.appendMessage(backgroundTaskCall);
		journal.appendMessage(backgroundTaskRunningResult);
		await main.emitToolUpdate(backgroundProgressUpdate("current-job"));
		await ctx.renderInitialMessages();
		expect(count(ctx, "current-job")).toBe(1);
	});

	it.each(["before", "after", "repeated", "same-id", "unlimited", "returned", "no-append", "queued", "queued-full"])(
		"keeps a running wake above an older recorded completion (%s)",
		async order => {
			const { journal, main, ctx, focus } = bounded(false, ["wake"]);
			const queued = order.startsWith("queued");
			if (order === "unlimited" || order === "queued-full")
				cfgDisplayCompactionHistoryLimit.set(Settings.instance, 0);
			main.session.sessionManager.getEntries = () => journal.getEntries();
			main.session.sessionManager.getEntriesView = () => journal.getEntries();
			const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
			journal.appendMessage(backgroundTaskCall);
			journal.appendMessage(
				order === "returned" || queued
					? {
							...backgroundTaskRunningResult,
							details: { async: { state: "completed", jobId: "job-bg", type: "task" } },
						}
					: backgroundTaskRunningResult,
			);
			const finish = (jobId: string) => {
				const done = backgroundProgressUpdate("finished", "completed");
				done.partialResult.details = { async: { state: "completed", jobId, jobIds: ["job-bg"], type: "task" } };
				journal.appendCustomEntry("job_result", {
					toolCallId: "task-bg",
					toolName: "task",
					result: done.partialResult,
				});
			};
			if (order !== "before" && order !== "returned" && !queued) finish("job-bg");
			await ctx.renderInitialMessages();
			await focus.focusAgent("Worker");
			if (order === "before") finish("job-bg");
			if (order === "repeated") finish("wake-1");
			if (order !== "no-append") {
				journal.appendCompaction("cut", undefined, first, 9000);
				journal.appendMessage({ role: "user", content: "current", timestamp: 2 });
			}
			const jobId = order === "same-id" ? "job-bg" : "wake";
			const wake = (marker: string) => {
				const event = backgroundProgressUpdate(marker);
				event.partialResult.details = {
					...event.partialResult.details,
					async: {
						state: "running",
						jobId,
						jobIds: ["job-bg"],
						...(queued ? { wakeRevision: 1 } : {}),
						type: "task",
					},
				};
				return event;
			};
			if (queued) {
				const back = focus.unfocus();
				await Promise.all([
					back,
					main.emitToolUpdate(wake("WAKE_ACTIVE")),
					main.emit({
						type: "tool_execution_end",
						toolCallId: "task-bg",
						toolName: "task",
						result: {
							content: [text("Old outcome")],
							details: { async: { state: "completed", jobId: "job-bg", type: "task" } },
						},
						isError: false,
					}),
				]);
			} else {
				await main.emitToolUpdate(wake("WAKE_ACTIVE"));
				await focus.unfocus();
			}
			expect(ctx.pendingTools.has("task-bg")).toBe(true);
			expect(count(ctx, "WAKE_ACTIVE")).toBe(1);
			await main.emitToolUpdate(wake("WAKE_PROGRESS"));
			expect(count(ctx, "WAKE_PROGRESS")).toBe(1);
			const done = backgroundProgressUpdate("done", "completed");
			done.partialResult.content = [text("FINAL_WAKE_OUTPUT")];
			done.partialResult.details = {
				projectAgentsDir: null,
				results: [],
				totalDurationMs: 500,
				async: { type: "task", state: "completed", jobId, jobIds: ["job-bg"] },
			};
			journal.appendCustomEntry("job_result", {
				toolCallId: "task-bg",
				toolName: "task",
				result: done.partialResult,
			});
			await main.emitToolUpdate(done);
			expect(ctx.pendingTools.has("task-bg")).toBe(false);
			// A fresh view has no live updates and must restore the latest outcome from the journal.
			const replay = makeSession([], false);
			replay.session.sessionManager.getEntries = () => journal.getEntries();
			replay.session.buildTranscriptSessionContext = options =>
				journal.buildSessionContext({ ...options, transcript: true });
			cfgDisplayCompactionHistoryLimit.set(Settings.instance, 0);
			const reopened = createFixture(replay).ctx;
			reopened.toolOutputExpanded = true;
			await reopened.renderInitialMessages();
			expect(rendered(reopened)).toContain("FINAL_WAKE_OUTPUT");
			expect(reopened.pendingTools.has("task-bg")).toBe(false);
		},
	);

	const wakeIds = { jobId: "wake", jobIds: ["job-bg"] };
	const batch = { jobId: "wake", jobIds: ["job-bg", "sibling"] };
	const legacy = [undefined, undefined, undefined] as const;
	it.each([
		["matching", wakeIds, wakeIds, [undefined, 1, 2], true],
		["later wake", wakeIds, { ...wakeIds, jobId: "next" }, [1, 4, 6], true],
		["older than the displayed wake", wakeIds, wakeIds, [1, 4, 3], false],
		["legacy", wakeIds, wakeIds, legacy, true],
		["legacy sibling", batch, { ...batch, jobId: "sibling" }, legacy, true],
		["previous legacy wake", wakeIds, { ...wakeIds, jobId: "previous" }, legacy, false],
		["foreign", wakeIds, { jobId: "other" }, [undefined, 1, 2], false],
		["unidentified", wakeIds, {}, [undefined, 1, 2], false],
	] as const)(
		"settles a restored wake only with its own final frame between replay and the live read (%s)",
		async (_kind, shown, owner, [returned, running, final], settles) => {
			const { journal, main, ctx, focus } = bounded(false, ["wake"]);
			main.session.sessionManager.getEntries = () => journal.getEntries();
			main.session.sessionManager.getEntriesView = () => journal.getEntries();
			ctx.toolOutputExpanded = true;
			const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
			journal.appendCompaction("cut", undefined, first, 9000);
			journal.appendMessage({ role: "user", content: "current", timestamp: 2 });
			journal.appendMessage(backgroundTaskCall);
			const jobIds = shown.jobIds.length > 1 ? shown.jobIds : undefined;
			journal.appendMessage({
				...backgroundTaskRunningResult,
				details: { async: { state: "completed", jobId: "job-bg", jobIds, type: "task", wakeRevision: returned } },
			});
			await ctx.renderInitialMessages();
			await focus.focusAgent("Worker");
			const active = backgroundProgressUpdate("WAKE_ACTIVE");
			active.partialResult.details = {
				...active.partialResult.details,
				async: { type: "task", state: "running", ...shown, wakeRevision: running },
			};
			await main.emitToolUpdate(active);
			const result = {
				content: [text("FINAL_WAKE_FAILURE")],
				details: {
					projectAgentsDir: null,
					results: [],
					totalDurationMs: 500,
					async: { type: "task", state: "failed", ...owner, wakeRevision: final },
				},
			};
			let delivered: Promise<void> | undefined;
			afterRebuild(ctx, () => {
				expect(ctx.pendingTools.has("task-bg")).toBe(true);
				journal.appendCustomEntry("job_result", { toolCallId: "task-bg", toolName: "task", result });
				delivered = main.emitToolUpdate({ ...active, partialResult: result });
			});
			await focus.unfocus();
			await delivered;
			expect(ctx.pendingTools.has("task-bg")).toBe(!settles);
			expect(count(ctx, "WAKE_ACTIVE")).toBe(settles ? 0 : 1);
			expect(count(ctx, "FINAL_WAKE_FAILURE")).toBe(settles ? 1 : 0);
		},
	);

	it("does not revive a job whose final frame was persisted while focus was away", async () => {
		const { journal, ctx, focus } = bounded(false, ["job-bg"]);
		const first = journal.appendMessage({ role: "user", content: "old", timestamp: 1 });
		journal.appendMessage(backgroundTaskCall);
		journal.appendMessage(backgroundTaskRunningResult);
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		journal.appendCompaction("cut", undefined, first, 9000);
		journal.appendCustomEntry("job_result", {
			toolCallId: "task-bg",
			toolName: "task",
			result: backgroundProgressUpdate("done", "completed").partialResult,
		});
		journal.appendMessage({ role: "user", content: "current", timestamp: 2 });
		await focus.unfocus();
		expect(rendered(ctx)).toContain("current");
		expect(ctx.pendingTools.has("task-bg")).toBe(false);
	});

	const billed = (timestamp: number, stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		content: [text(stopReason === "stop" ? "final" : "hidden step")],
		stopReason,
		timestamp,
		completedAt: timestamp + 100,
		usage: { ...usage, input: 100, output: 10, totalTokens: 110, cost: { ...usage.cost, total: 1 } },
	});

	const prompt = { content: "OLD_PROMPT", timestamp: 1000 };
	const request = { ...prompt, role: "user" as const };
	const files = [{ path: "OLD_PROMPT.ts", content: "file" }];
	const skill = {
		...prompt,
		role: "custom" as const,
		customType: "skill-prompt",
		display: true,
		attribution: "user" as const,
	};
	it.each([
		["manual", request],
		["auto", request],
		["reset", request],
		["late", request],
		["developer", { ...prompt, role: "developer", synthetic: true, userInitiated: true }],
		["custom", skill],
		["hook", skill],
		["silent", { ...skill, display: false }],
		["file", { role: "fileMention", files, timestamp: 1000 }],
	] as const)("keeps queued prompts out of a bounded replay (%s)", async (kind, old) => {
		const { journal, main, ctx, focus } = bounded(true);
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const returning = focus.unfocus();
		const first =
			old.role === "custom"
				? journal.appendCustomMessageEntry(
						old.customType,
						old.content,
						old.display,
						undefined,
						old.attribution,
						old.timestamp,
					)
				: journal.appendMessage(old);
		const answer = billed(1100, "stop");
		journal.appendMessage(answer);
		const result = { summary: "summary", firstKeptEntryId: first, tokensBefore: 9000 };
		if (kind === "reset") journal.appendResetBoundary();
		else journal.appendCompaction("summary", undefined, first, 9000);
		const next = { role: "user" as const, content: "NEW_PROMPT", timestamp: 2000 };
		journal.appendMessage(next);
		journal.appendMessage(billed(2100, "toolUse"));
		const queued =
			kind === "hook" && old.role === "custom" ? { ...old, role: "hookMessage" as const } : structuredClone(old);
		const arrivals = kind === "late" ? startEnd(main, structuredClone(next)) : startEnd(main, queued);
		arrivals.push(...startEnd(main, structuredClone(answer)));
		if (kind === "auto")
			arrivals.push(
				main.emit({
					type: "auto_compaction_end",
					action: "snapcompact",
					result,
					aborted: false,
					willRetry: false,
				}),
			);
		else if (kind !== "reset") arrivals.push(main.emit({ type: "manual_compaction_end", result, aborted: false }));
		await Promise.all([returning, ...arrivals, ...startEnd(main, kind === "late" ? queued : structuredClone(next))]);
		const live = rendered(ctx);
		expect(live).not.toContain("OLD_PROMPT");
		expect(live).toContain("NEW_PROMPT");
		const final = billed(2200, "stop");
		await Promise.all(startEnd(main, final));
		const entry = ctx.transcriptEntry(ctx.transcriptBlocks.get(final)!);
		if (entry?.kind !== "assistant") throw new Error("Missing final answer");
		expect(entry.view.turnUsage.peek()).toEqual({ input: 200, output: 20, cost: 2, elapsedMs: 300 });
		await ctx.renderInitialMessages({ clearTerminalHistory: true });
		expect(rendered(ctx)).toEqual(live);
	});

	it("keeps live prompts with a colliding timestamp and releases the cut after attachment", async () => {
		const { journal, main, ctx, focus } = bounded(true);
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const returning = focus.unfocus();
		const old = { role: "user" as const, content: "OLD_ROW", timestamp: 1000 };
		journal.appendMessage(old);
		journal.appendResetBoundary();
		journal.appendMessage({ ...old, content: "NEW_ROW", timestamp: 2000 });
		await Promise.all([
			returning,
			...startEnd(main, { ...old, content: "LIVE_ONLY" }),
			...startEnd(main, structuredClone(old)),
		]);
		expect(count(ctx, "LIVE_ONLY")).toBe(1);
		expect(count(ctx, "OLD_ROW")).toBe(0);
		await Promise.all(startEnd(main, structuredClone(old)));
		expect(count(ctx, "OLD_ROW")).toBe(1);
	});

	it("does not give a plain pre-clear result ownership of a newer mixed call's final frame", async () => {
		const { journal, main, ctx, focus } = bounded(true);
		journal.appendMessage(backgroundTaskCall);
		journal.appendMessage({ ...backgroundTaskRunningResult, details: {} });
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		journal.appendResetBoundary();
		journal.appendMessage({ role: "user", content: "retry", timestamp: 2000 });
		journal.appendMessage(backgroundTaskCall);
		const returning = focus.unfocus();
		await Promise.all([
			returning,
			main.emit({ type: "tool_execution_start", toolCallId: "task-bg", toolName: "task", args: bgTask }),
			main.emitToolUpdate(backgroundProgressUpdate("NEW_DONE", "completed")),
		]);
		expect(ctx.pendingTools.has("task-bg")).toBe(true);
		await main.emit({
			type: "tool_execution_end",
			toolCallId: "task-bg",
			toolName: "task",
			result: backgroundTaskRunningResult,
			isError: false,
		});
		expect(ctx.pendingTools.has("task-bg")).toBe(false);
	});

	it("keeps a visible extension notice distinct from a silent entry with the same text", async () => {
		const { journal, main, ctx, focus } = bounded(true);
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const returning = focus.unfocus();
		const notice = {
			role: "custom" as const,
			customType: "notice",
			display: true,
			timestamp: 1000,
			content: "FRESH_NOTICE",
		};
		journal.appendCustomMessageEntry(notice.customType, notice.content, false, undefined, "agent", notice.timestamp);
		journal.appendResetBoundary();
		journal.appendMessage({ role: "user", content: "next", timestamp: 2000 });
		await Promise.all([returning, ...startEnd(main, notice)]);
		expect(count(ctx, "FRESH_NOTICE")).toBe(1);
	});

	it.each(["hidden", "visible", "relay"])("matches only persisted IRC deliveries (%s)", async kind => {
		const { journal, main, ctx, focus } = bounded(true);
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const returning = focus.unfocus();
		const notice = {
			role: "custom" as const,
			customType: kind === "relay" ? "irc:relay" : "irc:incoming",
			display: true,
			timestamp: 1000,
			content: "IRC_NOTICE",
			details:
				kind === "relay"
					? { from: "Peer", to: "Worker", body: "IRC_NOTICE" }
					: { id: "msg1", from: "Peer", message: "IRC_NOTICE" },
		};
		if (kind !== "relay")
			journal.appendCustomMessageEntry(notice.customType, notice.content, true, notice.details, "agent", 1001);
		if (kind === "hidden") journal.appendResetBoundary();
		journal.appendMessage({ role: "user", content: "next", timestamp: 2000 });
		await Promise.all([returning, main.emit({ type: "irc_message", message: notice })]);
		expect(count(ctx, "IRC_NOTICE")).toBe(kind === "hidden" ? 0 : 1);
	});

	it.each(["filtered", "hidden", "unpaired"])(
		"consumes a queued %s assistant end once across a focus cut",
		async kind => {
			const { journal, ctx, main, focus } = bounded(true);
			const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
			await ctx.renderInitialMessages();
			await focus.focusAgent("Worker");
			const step = billed(1100, "toolUse");
			if (kind === "filtered") step.content.push(grep("late", "search pattern"));
			if (kind === "unpaired") {
				step.content = [text("visible part"), grep("off-branch", "omitted tool")];
			} else {
				journal.appendMessage(step);
			}
			journal.appendCompaction("summary", undefined, first, 9000);
			if (kind === "unpaired") journal.appendMessage(step);
			if (kind === "filtered") {
				journal.appendMessage({
					role: "toolResult",
					toolCallId: "late",
					toolName: "grep",
					content: [text("one match")],
					isError: false,
					timestamp: 1150,
				});
			}
			const returning = focus.unfocus();
			const arrival = main.emit({ type: "message_end", message: structuredClone(step) });
			await Promise.all([returning, arrival]);
			expect(rendered(ctx)).not.toContain("hidden step");
			if (kind === "filtered") expect(count(ctx, "search pattern")).toBe(1);
			if (kind === "unpaired") {
				expect(count(ctx, "visible part")).toBe(1);
				expect(rendered(ctx)).not.toContain("omitted tool");
			}
			const answer = billed(1200, "stop");
			await main.emit({ type: "message_start", message: answer });
			await main.emit({ type: "message_end", message: answer });
			const entry = ctx.transcriptEntry(ctx.transcriptBlocks.get(answer)!);
			if (entry?.kind !== "assistant") throw new Error("Missing live answer");
			expect(entry.view.turnUsage.peek()).toEqual({ input: 200, output: 20, cost: 2, elapsedMs: 300 });
		},
	);

	it("keeps a distinct queued reply with the same persistence key as a hidden step", async () => {
		const { journal, main, ctx, focus } = bounded(true);
		const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		const step = billed(1100, "toolUse");
		journal.appendMessage(step);
		journal.appendCompaction("summary", undefined, first, 9000);
		const returning = focus.unfocus();
		const distinct = { ...step, content: [text("separate reply")] };
		await Promise.all([returning, main.emit({ type: "message_end", message: distinct })]);
		expect(count(ctx, "separate reply")).toBe(1);
	});

	it("shows the full turn cost after a cut without drawing hidden steps", async () => {
		const { journal, ctx } = bounded(false);
		const first = journal.appendMessage({ role: "user", content: "request", timestamp: 1000 });
		journal.appendMessage(billed(1100, "toolUse"));
		journal.appendMessage({ ...billed(1200, "toolUse"), content: [grep("late", "search pattern")] });
		journal.appendCompaction("summary", undefined, first, 9000);
		journal.appendMessage({
			role: "toolResult",
			toolCallId: "late",
			toolName: "grep",
			content: [text("one match")],
			isError: false,
			timestamp: 1250,
		});
		const answer = billed(1300, "stop");
		journal.appendMessage(answer);
		await ctx.renderInitialMessages();
		expect(rendered(ctx)).not.toContain("hidden step");
		const entry = ctx.transcriptEntry(ctx.transcriptBlocks.get(answer)!);
		if (entry?.kind !== "assistant") throw new Error("Missing final answer");
		expect(entry.view.turnUsage.peek()).toEqual({ input: 300, output: 30, cost: 3, elapsedMs: 400 });
	});

	it("keeps a detached card when a new prompt retires the exchange above the divider", async () => {
		const { journal, ctx, main } = bounded(false, ["job-bg"]);
		const first = journal.appendMessage({ role: "user", content: "previous request", timestamp: 1 });
		journal.appendMessage(backgroundTaskCall);
		journal.appendMessage(backgroundTaskRunningResult);
		journal.appendMessage(billed(3, "stop"));
		journal.appendCompaction("summary", undefined, first, 9000);
		await ctx.renderInitialMessages();
		expect(rendered(ctx)).toContain("previous request");
		await main.emit({ type: "message_start", message: user("next", 4) });
		expect(rendered(ctx)).not.toContain("previous request");
		await main.emitToolUpdate(backgroundProgressUpdate("still active"));
		expect(count(ctx, "still active")).toBe(1);
	});

	it("keeps the previous cache read and counts writes and orchestration once on a pinned final answer", async () => {
		const { journal, ctx } = bounded(false);
		ctx.settings = Settings.isolated({ "display.cacheMissMarker": true });
		const first = journal.appendMessage({ role: "user", content: "old", timestamp: 100 });
		journal.appendMessage(billed(200, "toolUse"));
		journal.appendMessage({ role: "user", content: "current", timestamp: 1000 });
		const step = billed(1100, "toolUse");
		step.usage = {
			...step.usage,
			cacheRead: 100000,
			cacheWrite: 200,
			orchestration: { input: 80, output: 5, cacheRead: 70000 },
		};
		journal.appendMessage(step);
		const answer = billed(1200, "stop");
		answer.usage = { ...answer.usage, cacheWrite: 100000 };
		journal.appendMessage(answer);
		journal.appendCompaction("summary", undefined, first, 9000);
		await ctx.renderInitialMessages();
		const entry = ctx.transcriptEntry(ctx.transcriptBlocks.get(answer)!);
		if (entry?.kind !== "assistant") throw new Error("Missing pinned answer");
		expect(entry.view.turnUsage.peek()).toEqual({ input: 100480, output: 25, cost: 2, elapsedMs: 300 });
		expect(entry.view.cacheInvalidation.peek()).toEqual({ reprocessedTokens: 100100 });
	});

	it("hands hidden usage to the live controller once across a focus round trip", async () => {
		const { journal, ctx, main, focus } = bounded(true);
		const first = journal.appendMessage({ role: "user", content: "start", timestamp: 1000 });
		journal.appendMessage(billed(1100, "toolUse"));
		journal.appendCompaction("summary", undefined, first, 9000);
		await ctx.renderInitialMessages();
		await focus.focusAgent("Worker");
		await focus.unfocus();
		const answer = billed(1200, "stop");
		await main.emit({ type: "message_start", message: answer });
		await main.emit({ type: "message_end", message: answer });
		const entry = ctx.transcriptEntry(ctx.transcriptBlocks.get(answer)!);
		if (entry?.kind !== "assistant") throw new Error("Missing live answer");
		expect(entry.view.turnUsage.peek()).toEqual({ input: 200, output: 20, cost: 2, elapsedMs: 300 });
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

	it("repairs an early tool completion without remounting earlier answers, tools, or grouped reads on Tern", async () => {
		const finished = (id: string, name: string, value: string): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [text(value)],
			isError: false,
			timestamp: 5,
		});
		const messages = [
			user("MAIN_PREFIX", 1),
			reply("BASE_ANSWER", 2),
			toolCallMessage("past-call", "grep", { pattern: "stable-pattern" }),
			finished("past-call", "grep", "OLD_RESULT"),
			toolCallMessage("past-read", "read", { path: "unchanged.ts" }),
			finished("past-read", "read", "unchanged file"),
		];
		const main = makeSession(messages, true);
		const { ctx, focus } = createFixture(main, makeSession([user("WORKER_PROMPT", 2)], false));
		await using ui = await nativeShell(ctx.shell, { features: ["inline"] });
		await ctx.renderInitialMessages();
		const stable = ctx.shell.transcript.blocks();
		const inline = ui.surface().id;
		await main.emit(toolEnd("too-early", [text("NEW_RESULT")]));
		await focus.focusAgent("Worker");
		expect(ui.surface().mode).toBe("screen");
		messages.push(
			toolCallMessage("too-early", "grep", { pattern: "new-pattern" }),
			finished("too-early", "grep", "NEW_RESULT"),
		);
		await focus.unfocus();

		expect(ui.surface().id).toBe(inline);
		const restored = ctx.shell.transcript.blocks();
		for (const [i, old] of stable.entries()) expect(restored[i]).toBe(old);
		expect(count(ctx, "NEW_RESULT")).toBe(1);
		expect(rendered(ctx)).not.toContain("WORKER_PROMPT");
	});

	it("reconciles an unpersisted optimistic prompt and pending retry without dropping the surrounding history", async () => {
		const messages = [user("KEPT_PROMPT", 1), reply("KEPT_REPLY", 2)];
		const main = makeSession(messages, true);
		const { ctx, focus, helpers } = createFixture(main);
		await ctx.renderInitialMessages();
		const stable = ctx.shell.transcript.blocks();
		const [optimistic] = ctx.addMessageToChat(user("OPTIMISTIC_ONLY", 3));
		ctx.parkView = () => helpers.parkView({ optimistic: true });
		await focus.focusAgent("Worker");
		messages.push(user("CANONICAL_PROMPT", 3));
		await focus.unfocus();
		expect(optimistic!.node.disposed).toBe(true);
		expect(rendered(ctx)).not.toContain("OPTIMISTIC_ONLY");
		expect(count(ctx, "CANONICAL_PROMPT")).toBe(1);
		for (const [i, block] of stable.entries()) expect(ctx.shell.transcript.blocks()[i]).toBe(block);

		ctx.parkView = helpers.parkView.bind(helpers);
		await main.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1, errorMessage: "temporary" });
		await focus.focusAgent("Worker");
		messages.push(reply("RETRIED_ANSWER", 4));
		await focus.unfocus();
		expect(count(ctx, "RETRIED_ANSWER")).toBe(1);
		expect(ctx.shell.transcript.blocks()[0]).toBe(stable[0]);
	});

	it("leaves completed history intact when switching during a half-applied main event", async () => {
		const messages = [user("DURABLE", 1), reply("DURABLE_ANSWER", 2)];
		const main = makeSession(messages, true);
		const { ctx, focus } = createFixture(main);
		await ctx.renderInitialMessages();
		const stable = ctx.shell.transcript.blocks();
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const handling = ctx.eventController.runSerialized(async () => {
			entered.resolve();
			await gate.promise;
		});
		await entered.promise;
		const workerRender = Promise.withResolvers<void>();
		const park = ctx.parkView.bind(ctx);
		ctx.parkView = () => {
			park();
			workerRender.resolve();
		};
		const focusing = focus.focusAgent("Worker");
		await workerRender.promise;
		gate.resolve();
		await Promise.all([handling, focusing]);
		messages.push(reply("AFTER_DISPATCH", 3));
		await focus.unfocus();
		expect(count(ctx, "AFTER_DISPATCH")).toBe(1);
		for (const [i, block] of stable.entries()) expect(ctx.shell.transcript.blocks()[i]).toBe(block);
	});

	it("repairs a read group shared by a committed read and a discarded streaming preview", async () => {
		const messages = [user("ORIGINAL", 1)];
		const main = makeSession(messages, true);
		const { ctx, focus } = createFixture(main, makeSession([], false), { smoothStreaming: false });
		await ctx.renderInitialMessages();
		const mounted = ctx.shell.transcript.blocks()[0];
		const read = (id: string, path: string): ToolCall => ({
			type: "toolCall",
			id,
			name: "read",
			arguments: { path },
		});
		const old = read("durable-read", "durable-path.ts");
		const persisted = reply("", 2, { stopReason: "toolUse", content: [old] });
		const completed: ToolResultMessage = {
			role: "toolResult",
			toolCallId: old.id,
			toolName: "read",
			content: [text("read content")],
			isError: false,
			timestamp: 3,
		};
		await main.emit({ type: "message_start", message: persisted });
		await main.emit(textDelta(persisted, ""));
		const group = ctx.pendingTools.get(old.id)!.block;
		await main.emit({ type: "message_end", message: persisted });
		await main.emit({
			type: "tool_execution_end",
			toolCallId: old.id,
			toolName: "read",
			result: { content: completed.content, details: {} },
			isError: false,
		});
		messages.push(persisted, completed);
		await main.emit({ type: "message_end", message: completed });

		const partial = reply("", 4, { content: [read("partial-read", "obsolete-path.ts")] });
		main.setLiveAssistant(partial, []);
		await main.emit({ type: "message_start", message: partial });
		await main.emit(textDelta(partial, ""));
		expect(ctx.pendingTools.get("partial-read")?.block).toBe(group);
		await focus.focusAgent("Worker");
		const final = reply("CORRECTED_REPLY", 4);
		main.setLiveAssistant(null, []);
		messages.push(final);
		await focus.unfocus();
		expect(ctx.shell.transcript.blocks()[0]).toBe(mounted);
		expect(count(ctx, "durable-path.ts")).toBe(1);
		expect(rendered(ctx)).not.toContain("obsolete-path.ts");
		expect(count(ctx, "CORRECTED_REPLY")).toBe(1);
	});

	it("keeps earlier rows while a rewind replaces a retracted transient call with the rerun", async () => {
		const messages = [user("KEPT_BEFORE_REWIND", 1), reply("KEPT_ANSWER", 2)];
		const main = makeSession(messages, true);
		const { ctx, focus } = createFixture(main, makeSession([], false), { smoothStreaming: false });
		await ctx.renderInitialMessages();
		const stable = ctx.shell.transcript.blocks();
		Object.defineProperty(main.session, "isTtsrAbortPending", { configurable: true, value: true });
		const abandoned = reply("STALE_ATTEMPT", 3, {
			content: [grep("same-id", "discarded-pattern")],
			stopReason: "aborted",
		});
		await main.emit({ type: "message_start", message: reply("", 3) });
		await main.emit(textDelta(abandoned, ""));
		await main.emit({ type: "message_end", message: abandoned });
		await focus.focusAgent("Worker");
		Object.defineProperty(main.session, "isTtsrAbortPending", { configurable: true, value: false });
		messages.push(reply("", 4, { content: [grep("same-id", "rerun-pattern")], stopReason: "toolUse" }), {
			role: "toolResult",
			toolCallId: "same-id",
			toolName: "grep",
			content: [text("RERUN_RESULT")],
			isError: false,
			timestamp: 5,
		});
		await focus.unfocus();
		for (const [i, block] of stable.entries()) expect(ctx.shell.transcript.blocks()[i]).toBe(block);
		expect(rendered(ctx)).not.toContain("discarded-pattern");
		expect(count(ctx, "rerun-pattern")).toBe(1);
		expect(count(ctx, "RERUN_RESULT")).toBe(1);
	});

	it("preserves earlier rows when a background job finishes before its call returns", async () => {
		const messages = [user("BEFORE_JOB", 1), backgroundTaskCall];
		const main = makeSession(messages, true, ["job-bg"]);
		const { ctx, focus } = createFixture(main);
		await ctx.renderInitialMessages();
		const prefix = ctx.shell.transcript.blocks()[0];
		await main.emitToolUpdate(backgroundProgressUpdate("early-terminal-frame", "completed"));
		await focus.focusAgent("Worker");
		messages.push(backgroundTaskRunningResult);
		await focus.unfocus();
		expect(ctx.shell.transcript.blocks()[0]).toBe(prefix);
		expect(count(ctx, "early-terminal-frame")).toBe(1);
		expect(ctx.pendingTools.has("task-bg")).toBe(false);
	});

	it("keeps main's native history when a partial reply finishes off-screen and a newer reply is still live", async () => {
		const messages = [user("ORIGINAL_PROMPT", 1)];
		const main = makeSession(messages, true);
		const { ctx, focus } = createFixture(main, makeSession([user("WORKER_PROMPT", 2)], false), {
			smoothStreaming: false,
		});
		await using ui = await nativeShell(ctx.shell, { features: ["inline"] });
		await ctx.renderInitialMessages();
		const first = ctx.shell.transcript.blocks()[0];
		const inline = ui.surface().id;
		const partial = reply("UNCOMMITTED_TEXT", 3);
		main.setLiveAssistant(partial, []);
		await main.emit({ type: "message_start", message: partial });
		await main.emit(textDelta(partial, "UNCOMMITTED_TEXT"));

		await focus.focusAgent("Worker");
		expect(ui.surface().mode).toBe("screen");
		messages.push(reply("COMMITTED_IN_BACKGROUND", 3));
		main.setLiveAssistant(reply("NEW_LIVE_REPLY", 4), []);
		await focus.unfocus();

		expect(ui.surface().id).toBe(inline);
		expect(ctx.shell.transcript.blocks()[0]).toBe(first);
		const visible = JSON.stringify(ui.surface().main.map(node => ui.tree(node.id)));
		expect(visible).toContain("ORIGINAL_PROMPT");
		expect(visible).toContain("COMMITTED_IN_BACKGROUND");
		expect(visible).toContain("NEW_LIVE_REPLY");
		expect(visible).not.toContain("UNCOMMITTED_TEXT");
		expect(count(ctx, "COMMITTED_IN_BACKGROUND")).toBe(1);
	});

	it("joins a deferred read's off-screen result to its original path and keeps the open turn's usage", async () => {
		const call = reply("", 2, {
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "cross-focus", name: "read", arguments: { path: "parked-source.ts" } }],
		});
		const messages = [user("READ_PROMPT", 1), call];
		const { ctx, focus } = createFixture(makeSession(messages, true));
		await ctx.renderInitialMessages();
		const mounted = ctx.shell.transcript.blocks()[0];
		await focus.focusAgent("Worker");
		const last = reply("READ_FINISHED", 4);
		messages.push(
			{
				role: "toolResult",
				toolCallId: "cross-focus",
				toolName: "read",
				content: [text("file body")],
				isError: false,
				timestamp: 3,
			},
			last,
		);
		await focus.unfocus();
		expect(ctx.shell.transcript.blocks()[0]).toBe(mounted);
		expect(rendered(ctx)).toContain("parked-source.ts");
		const block = ctx.transcriptBlocks.get(last)!;
		const entry = ctx.transcriptEntry(block);
		if (entry?.kind !== "assistant") throw new Error("Missing final assistant view");
		expect(entry.view.turnUsage.peek()).toMatchObject({ input: 2, output: 2 });
	});

	it.each(["buffered", "live"] as const)(
		"shows a parked grouped read whose %s completion has no new assistant call",
		async delivery => {
			const call = toolCallMessage("deferred-read", "read", { path: "deferred-result.ts" });
			const main = makeSession([user("READ_PROMPT", 1), call], true);
			const { ctx, focus } = createFixture(main);
			await ctx.renderInitialMessages();
			await focus.focusAgent("Worker");
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "deferred-read",
				toolName: "read",
				content: [text("read body")],
				isError: false,
				timestamp: 3,
			};
			if (delivery === "buffered") main.setLiveAssistant(null, [result]);
			await focus.unfocus();
			if (delivery === "live") {
				await main.emit({
					type: "tool_execution_end",
					toolCallId: result.toolCallId,
					toolName: "read",
					result: { content: result.content, details: {} },
					isError: false,
				});
			}
			expect(count(ctx, "deferred-result.ts")).toBe(1);
		},
	);

	it("catches up a second append during link resolution without replaying either the mounted prefix or the first append twice", async () => {
		const messages = [user("PARKED_PREFIX", 1)];
		const { ctx, focus } = createFixture(makeSession(messages, false));
		await ctx.renderInitialMessages();
		const mounted = ctx.shell.transcript.blocks()[0];
		await focus.focusAgent("Worker");
		const links = holdLinks(ctx, hrefs => hrefs.includes("one.md"));
		messages.push(reply("FIRST_APPEND [one](one.md)", 2));
		const returning = focus.unfocus();
		await links.started;
		messages.push(user("SECOND_APPEND", 3));
		links.release();
		await returning;
		expect(ctx.shell.transcript.blocks()[0]).toBe(mounted);
		expect(count(ctx, "FIRST_APPEND")).toBe(1);
		expect(count(ctx, "SECOND_APPEND")).toBe(1);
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

describe("a focused subagent's shared context", () => {
	it("opens the subagent's view, above its assignment, and stays out of the main view", async () => {
		const worker = makeSession([user("AUDIT_THE_PARSER", 2)], false);
		const init: SessionInitEntry = {
			type: "session_init",
			id: "init",
			parentId: null,
			timestamp: new Date(1).toISOString(),
			systemPrompt: ["rules"],
			task: "AUDIT_THE_PARSER",
			tools: ["read"],
			context: "HARDEN_THE_TOKENIZER before the release.",
		};
		worker.session.sessionManager.getEntries = () => [init];
		const { ctx, focus } = createFixture(undefined, worker);
		await ctx.renderInitialMessages();
		expect(rendered(ctx)).not.toContain("shared context");

		await focus.focusAgent("Worker");
		const view = rendered(ctx);
		expect(view.indexOf("shared context")).toBeGreaterThan(-1);
		expect(view.indexOf("shared context")).toBeLessThan(view.indexOf("AUDIT_THE_PARSER"));
		// Collapsed like the other summaries until the transcript is expanded.
		expect(view).not.toContain("HARDEN_THE_TOKENIZER");
		ctx.toolOutputExpanded = true;
		expect(rendered(ctx)).toContain("HARDEN_THE_TOKENIZER");

		await focus.unfocus();
		expect(rendered(ctx)).not.toContain("shared context");
	});
});
