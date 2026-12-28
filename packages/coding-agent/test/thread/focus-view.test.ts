/**
 * The TUI's focused-agent view over a session homed on a subagent worker: the
 * real focus controller, composer submit path, and status line drive the main
 * thread's `RemoteAgentSession` mirror of a real worker-homed `AgentSession`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { isRecord } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { backgroundJobIds, jobResultOf } from "../../src/session/transcript/tool-execution";
import { InputController } from "../../src/modes/controllers/input-controller";
import { EventController } from "../../src/modes/controllers/event-controller";
import { UiHelpers } from "../../src/modes/utils/ui-helpers";
import { cfgDisplayCollapseCompacted, cfgDisplayCompactionHistoryLimit } from "../../src/modes/settings";
import { createInteractiveModeContext, renderTranscript } from "../helpers/interactive-mode-context";
import { SessionFocusController } from "../../src/modes/controllers/session-focus-controller";
import { SessionStatusLine } from "../../src/modes/interactive/status-line";
import type { InteractiveModeContext } from "../../src/modes/types";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionEvent } from "../../src/session/agent-session-events";
import type { AgentViewSession } from "../../src/session/agent-session-handle";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import type { RestoredQueuedMessage } from "../../src/session/agent-session-types";
import type { SessionEntriesDelta, SessionRestorableQueue } from "../../src/thread/session-mirror";
import type { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { authService } from "../../src/thread/services/auth";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import { cfgTasksTodoClearDelay } from "../../src/tools/settings";
import { TODO_HUD_STATE_CUSTOM_TYPE } from "../../src/tools/todo";
import { Composer } from "../../src/ui/composer/composer";
import { statusSegs } from "../../src/ui/status/status-line";
import type { FocusProbe, FocusProbeGlobals } from "../fixtures/focus-view-worker";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { mirrorOf as mirrorOfSession, useAgentGlobals, waitFor } from "../helpers/t-coding-agen-34";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const cleanups = useAgentGlobals();
let settingsState: SettingsTestState | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
});

/** Main registry the worker sessions are built over (their worker registry mirrors it). */
async function mainRegistry(): Promise<ModelRegistry> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-focus-view-"));
	const modelsPath = path.join(dir, "models.json");
	await Bun.write(modelsPath, JSON.stringify({ providers: {} }));
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	cleanups.push(async () => {
		authStorage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});
	return new ModelRegistry(authStorage, modelsPath, { cacheDbPath: path.join(dir, "models.db") });
}

async function startWorker(): Promise<FocusProbe> {
	const probe = Promise.withResolvers<FocusProbe>();
	const probeService: ThreadService = {
		name: "focus-probe",
		globals: (): FocusProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/focus-view-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, authService, probeService],
		initTimeoutMs: 60_000,
	});
	cleanups.push(() => worker.terminate("test end"));
	await worker.ready;
	return probe.promise;
}

function mirrorOf(id: string): RemoteAgentSession {
	return mirrorOfSession(AgentRegistry.global().get(id)?.session);
}

function textOf(message: AgentMessage | null | undefined): string {
	if (!message || !("content" in message)) return "";
	const content: unknown = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") text += block.text;
	}
	return text;
}

interface FocusHarness {
	controller: SessionFocusController;
	events: AgentSessionEvent[];
	/** Mirror `isStreaming` as each `agent_start` reached the view (the state patch must precede the event). */
	streamingAtAgentStart: boolean[];
	transcripts: Array<Array<{ role: string; text: string }>>;
	statusSessions: AgentViewSession[];
	todoSources: AgentViewSession[];
}

/** The focus controller over a minimal interactive context that records what the view received. */
function focusHarness(): FocusHarness {
	const events: AgentSessionEvent[] = [];
	const streamingAtAgentStart: boolean[] = [];
	const transcripts: Array<Array<{ role: string; text: string }>> = [];
	const statusSessions: AgentViewSession[] = [];
	const todoSources: AgentViewSession[] = [];
	const main = {
		isStreaming: false,
		agent: { state: { streamMessage: null } },
		subscribe: () => () => {},
		settleInFlightMessagePersistence: async () => {},
		activeToolExecutionUpdates: () => [],
	};
	const focus: { controller?: SessionFocusController } = {};
	const ctx = {
		session: main,
		get viewSession() {
			return focus.controller?.target ?? main;
		},
		unsubscribe: undefined,
		eventController: {
			handleEvent: async (event: AgentSessionEvent) => {
				if (event.type === "agent_start")
					streamingAtAgentStart.push(focus.controller?.target?.isStreaming === true);
				events.push(event);
			},
			resetTranscriptAnchors() {},
			watchRequests() {},
			restorePendingReply() {},
			restorePendingToolResults() {},
			runSerialized: (run: () => Promise<void>) => run(),
			markViewIdle() {},
			retargetView() {},
			compactionWorkingSpec: () => undefined,
			clearStaleAutoCompactionSpec() {},
			watchCompactionRows() {},
		},
		statusLine: {
			setSession: (session: AgentViewSession) => {
				statusSessions.push(session);
			},
			refresh() {},
		},
		hud: {
			status: { background: { inView: { set() {} } } },
			jobs: { inView: { set() {} } },
			tangents: { viewed: { set() {} } },
		},
		clearWorking: () => false,
		parkView() {},
		clearTransientSessionUi() {},
		renderInitialMessages: async () => {
			const view = focus.controller?.target;
			if (!view) return;
			transcripts.push(
				view.buildTranscriptSessionContext().messages.map(message => ({
					role: message.role,
					text: textOf(message),
				})),
			);
		},
		reloadTodos: async (source: AgentViewSession) => {
			todoSources.push(source);
		},
		updatePendingMessagesDisplay() {},
		updateEditorBorderColor() {},
		syncIdleMaintenanceView() {},
		showStatus() {},
		collabGuest: undefined,
	} as unknown as InteractiveModeContext;
	const controller = new SessionFocusController(ctx, AgentRegistry.global(), () => AgentLifecycleManager.global());
	focus.controller = controller;
	cleanups.push(() => controller.dispose());
	return { controller, events, streamingAtAgentStart, transcripts, statusSessions, todoSources };
}

/** The composer's submit path with `view` focused, as `InputController` dispatches it. */
function composerFor(view: AgentViewSession, focusedAgentId: string) {
	const showError = vi.fn();
	const editor = new Composer();
	const ctx = {
		composer: editor,
		settings: Settings.isolated(),
		isGuidedGoalInterviewActive: () => false,
		session: { isStreaming: false, isCompacting: false, extensionRunner: undefined, queuedMessageCount: 0 },
		viewSession: view,
		focusedAgentId,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		showError,
		updatePendingMessagesDisplay() {},
		withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
	} as unknown as InteractiveModeContext;
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	return {
		showError,
		async submit(text: string): Promise<void> {
			editor.setText(text);
			editor.submit();
			await controller.waitForSubmissionDispatches();
		},
	};
}

describe("focused view of a worker-homed agent session", () => {
	it("keeps a reused task's live updates in order when an older job finishes", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		const updates: unknown[] = [];
		cleanups.push(
			remote.subscribe(event => {
				if (event.type === "tool_execution_update") updates.push(event.partialResult.details);
			}),
		);
		await remote.settleInFlightMessagePersistence();
		await probe.reusedTask("W1", "start");
		await probe.reusedTask("W1", "progress");
		await probe.reusedTask("W1", "late-progress");
		await probe.reusedTask("W1", "late");
		const jobs = () =>
			remote.sessionManager.getEntries().flatMap(entry => backgroundJobIds(jobResultOf(entry)?.result.details));
		await waitFor(() => jobs().includes("older"));
		await probe.reusedTask("W1", "complete");
		await waitFor(() => jobs().includes("newer"));
		expect(updates).toEqual([
			{ async: { jobId: "newer", state: "running", type: "task" } },
			{ async: { jobId: "newer", state: "completed", type: "task" } },
		]);
		expect(jobs()).toEqual(["older", "newer"]);
	}, 60000);

	it("keeps the newest task in the live mirror and its next snapshot when an older job finishes", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		let off = remote.subscribe(() => {});
		cleanups.push(() => off());
		await remote.settleInFlightMessagePersistence();
		const progress = () => remote.activeToolExecutionUpdates().map(frame => frame.partialResult.content[0]);
		await probe.reusedTask("W1", "start");
		await probe.reusedTask("W1", "progress");
		await probe.reusedTask("W1", "late-progress");
		await probe.reusedTask("W1", "late");
		await remote.settleInFlightMessagePersistence();
		expect(progress()).toEqual([{ type: "text", text: "newer running" }]);
		off();
		await remote.settleInFlightMessagePersistence();
		await probe.reusedTask("W1", "complete");
		await remote.settleInFlightMessagePersistence();
		expect(progress()).toEqual([{ type: "text", text: "newer running" }]);
		off = remote.subscribe(() => {});
		await remote.settleInFlightMessagePersistence();
		expect(progress()).toEqual([{ type: "text", text: "newer completed" }]);
		expect(
			remote.sessionManager.getEntries().flatMap(entry => backgroundJobIds(jobResultOf(entry)?.result.details)),
		).toEqual(["older", "newer"]);
	}, 60000);

	it.each(["before", "after"])(
		"streams foreground bash output when the older job ends %s it",
		async order => {
			const probe = await startWorker();
			await probe.open("W1", await mainRegistry(), {});
			const remote = mirrorOf("W1");
			const updates: unknown[] = [];
			let off = remote.subscribe(event => {
				if (event.type === "tool_execution_update") updates.push(event.partialResult);
			});
			cleanups.push(() => off());
			await remote.settleInFlightMessagePersistence();
			await probe.reusedBash("W1", "start");
			if (order === "before") await probe.reusedBash("W1", "late");
			await remote.settleInFlightMessagePersistence();
			expect(updates).toEqual([
				{ content: [{ type: "text", text: "foreground output" }], details: { terminalId: "terminal-2" } },
			]);
			off();
			await remote.settleInFlightMessagePersistence();
			off = remote.subscribe(() => {});
			await remote.settleInFlightMessagePersistence();
			expect(remote.activeToolExecutionUpdates().map(event => event.partialResult)).toEqual(updates);
			await probe.reusedBash("W1", "end");
			await probe.reusedBash("W1", "late");
			await probe.reusedBash("W1", "late");
			await remote.settleInFlightMessagePersistence();
			expect(remote.activeToolExecutionUpdates()).toHaveLength(0);
			expect(
				remote.sessionManager.getEntries().flatMap(entry => backgroundJobIds(jobResultOf(entry)?.result.details)),
			).toEqual(["older"]);
		},
		60000,
	);

	it("keeps the same live wake before and after resubscribing to a worker", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		let off = remote.subscribe(() => {});
		cleanups.push(() => off());
		await remote.settleInFlightMessagePersistence();
		await probe.delayedWake("W1", false);
		await remote.settleInFlightMessagePersistence();
		const frames = () => remote.activeToolExecutionUpdates().map(event => event.partialResult.content[0]);
		expect(frames()).toEqual([{ type: "text", text: "running" }]);
		off();
		await remote.settleInFlightMessagePersistence();
		off = remote.subscribe(() => {});
		await remote.settleInFlightMessagePersistence();
		expect(frames()).toEqual([{ type: "text", text: "running" }]);
		await probe.delayedWake("W1", true);
		await remote.settleInFlightMessagePersistence();
		expect(frames()).toEqual([{ type: "text", text: "failed" }]);
		expect(remote.sessionManager.getEntries().filter(entry => jobResultOf(entry))).toHaveLength(1);
	}, 60000);

	it("keeps a quick completion without a progress frame after a late end on the same ID", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		cleanups.push(remote.subscribe(() => {}));
		await remote.settleInFlightMessagePersistence();
		await probe.reusedTask("W1", "start");
		await probe.reusedTask("W1", "late");
		await remote.settleInFlightMessagePersistence();
		expect(remote.activeToolExecutionUpdates()).toEqual([]);
		await probe.reusedTask("W1", "complete");
		await remote.settleInFlightMessagePersistence();
		expect(remote.activeToolExecutionUpdates().map(frame => frame.partialResult.content[0])).toEqual([
			{ type: "text", text: "newer completed" },
		]);
	}, 60000);

	it("keeps an earlier prompt and completed worker tool hidden across a bounded focus replay", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		cfgDisplayCollapseCompacted.set(Settings.instance, false);
		cfgDisplayCompactionHistoryLimit.set(Settings.instance, 1);
		const ctx = createInteractiveModeContext({ initialChatRendered: false, settings: Settings.instance });
		const ui = new UiHelpers(ctx);
		ctx.eventController = new EventController(ctx);
		const focus = new SessionFocusController(ctx, AgentRegistry.global(), () => AgentLifecycleManager.global());
		Object.defineProperty(ctx, "viewSession", { configurable: true, get: () => focus.target ?? ctx.session });
		ctx.addMessageToChat = ui.addMessageToChat.bind(ui);
		ctx.renderSessionContext = ui.renderSessionContext.bind(ui);
		ctx.renderSessionContextIncrementally = ui.renderSessionContextIncrementally.bind(ui);
		cleanups.push(() => {
			focus.dispose();
			ctx.unsubscribe?.();
			ctx.eventController.dispose();
			for (const component of ctx.pendingTools.values()) component.seal();
		});
		const received: string[] = [];
		ctx.renderInitialMessages = async options => {
			if (options?.focus && !received.length) {
				const off = remote.subscribe(event => {
					if (event.type === "message_start" && event.message.role === "user") received.push(event.type);
					if (event.type === "tool_execution_start" || event.type === "tool_execution_end")
						received.push(event.type);
				});
				try {
					await probe.compactTool("W1");
					await remote.settleInFlightMessagePersistence();
				} finally {
					off();
				}
			}
			await ui.renderInitialMessages(options);
		};
		await focus.focusAgent("W1");
		await ctx.eventController.runSerialized(async () => {});
		expect(focus.target).toBe(remote);
		expect(received).toEqual(["message_start", "tool_execution_start", "tool_execution_end"]);
		const full = remote.buildTranscriptSessionContext({ collapseCompactedHistory: false });
		expect(full.messages.some(m => m.role === "user" && m.content === "HIDDEN_PROMPT")).toBe(true);
		expect(full.messages.some(m => m.role === "toolResult" && m.toolCallId === "hidden-call")).toBe(true);
		const live = renderTranscript(ctx).join("\n");
		expect(live).toContain("RETAINED_PROMPT");
		expect(live).not.toMatch(/HIDDEN_PROMPT|HIDDEN_PATTERN|HIDDEN_OUTPUT/);
		expect(ctx.pendingTools.has("hidden-call")).toBe(false);
	}, 60_000);

	it("follows the mirrored leaf across branches and distinguishes a cleared leaf from a missing one", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		const source = SessionManager.inMemory();
		const prompt = (content: string) => source.appendMessage({ role: "user", content, timestamp: 1 });
		const root = prompt("shared");
		source.appendCompaction("summary", undefined, root, 9000);
		const left = prompt("left");
		source.branch(root);
		const right = prompt("right");
		// The last journal entry belongs to the other branch. A missing leaf must replay the saved selection.
		source.appendMessageToBranch({ role: "user", content: "late", timestamp: 2 }, left);
		remote.applyEntries({ kind: "replace", entries: source.getEntries() });
		const shown = (leafId: string | null) => {
			remote.applyViewPatch({ leafId });
			return remote
				.buildTranscriptSessionContext({ compactionHistoryLimit: 1 })
				.messages.map(message => (message.role === "compactionSummary" ? message.summary : textOf(message)));
		};
		expect(shown(left)).toEqual(["summary", "left"]);
		expect(shown(right)).toEqual(["shared", "right"]);
		expect(shown(null)).toEqual([]);
		expect(shown("missing")).toEqual(["shared", "right"]);
	}, 60_000);

	it("attaches, rebuilds the transcript, streams deltas in order, and steers from the composer", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		await probe.prompt("W1", "first question");
		const remote = mirrorOf("W1");
		const view = focusHarness();

		await view.controller.focusAgent("W1");
		expect(view.controller.target).toBe(remote);
		expect(view.statusSessions).toEqual([remote]);
		expect(view.todoSources).toEqual([remote]);
		expect(view.transcripts).toEqual([
			[
				{ role: "user", text: "first question" },
				{ role: "assistant", text: "ok" },
			],
		]);

		const running = probe.prompt("W1", "[hold] stream please");
		await waitFor(() =>
			view.events.some(event => event.type === "message_update" && textOf(event.message) === "Hel"),
		);
		expect(view.streamingAtAgentStart).toEqual([true]);
		expect(remote.isStreaming).toBe(true);
		expect(textOf(remote.agent.state.streamMessage)).toBe("Hel");

		const composer = composerFor(remote, "W1");
		await composer.submit("steer from the composer");
		expect(composer.showError).not.toHaveBeenCalled();
		expect((await probe.report("W1")).steering).toEqual(["steer from the composer"]);
		await waitFor(() => remote.getQueuedMessages().steering.includes("steer from the composer"));

		await probe.release();
		await running;
		await waitFor(() => !remote.isStreaming);
		const updates = view.events.flatMap(event => (event.type === "message_update" ? [textOf(event.message)] : []));
		expect(updates.filter((text, index) => text !== updates[index - 1] && text.startsWith("Hel"))).toEqual([
			"Hel",
			"Hell",
			"Hello",
		]);
		const types = view.events.map(event => event.type);
		expect(types.indexOf("message_start")).toBeLessThan(types.indexOf("message_update"));
		expect(types.lastIndexOf("message_end")).toBeLessThan(types.lastIndexOf("agent_end"));
		expect((await probe.report("W1")).userTexts).toContain("steer from the composer");
		await waitFor(() => remote.getQueuedMessages().steering.length === 0);
		const transcript = remote.buildTranscriptSessionContext().messages.map(message => textOf(message));
		expect(transcript).toContain("Hello");
		expect(transcript).toContain("steer from the composer");
	});

	it("refocuses with the entries the worker appended while unwatched, without re-sending the earlier ones", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		await probe.prompt("W1", "first question");
		const remote = mirrorOf("W1");
		const applyView = remote.applyView.bind(remote);
		const snapshots: Array<SessionEntriesDelta | undefined> = [];
		const onView = vi.spyOn(remote, "applyView").mockImplementation((state, entries, tokenRate) => {
			snapshots.push(entries);
			applyView(state, entries, tokenRate);
		});
		cleanups.push(() => onView.mockRestore());
		const view = focusHarness();

		await view.controller.focusAgent("W1");
		await view.controller.unfocus();
		await probe.prompt("W1", "second question");
		await view.controller.focusAgent("W1");

		expect(view.transcripts.at(-1)).toEqual([
			{ role: "user", text: "first question" },
			{ role: "assistant", text: "ok" },
			{ role: "user", text: "second question" },
			{ role: "assistant", text: "ok" },
		]);
		const refocus = snapshots.at(-1);
		expect(refocus?.kind).toBe("append");
		const shipped = refocus?.entries.flatMap(entry => (entry.type === "message" ? [textOf(entry.message)] : []));
		expect(shipped).toEqual(["second question", "ok"]);
	});

	it("cycles the thinking level on both sides and redraws the status line from the mirror", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		const view = focusHarness();
		await view.controller.focusAgent("W1");
		expect(remote.getAvailableEffortSelectors()).toContain(ThinkingLevel.Low);
		remote.setThinkingLevel(ThinkingLevel.Low);
		await waitFor(() => remote.state.thinkingLevel === ThinkingLevel.Low);

		const statusLine = new SessionStatusLine(remote);
		cleanups.push(() => statusLine.dispose());
		statusLine.previewSettings({
			preset: "custom",
			leftSegments: ["model"],
			rightSegments: [],
			separator: "none",
			transparent: true,
		});
		const render = (): string =>
			statusSegs(statusLine.settings(), statusLine.facts())
				.flatMap(seg => seg.spans.map(span => span.t))
				.join("");
		const before = render();
		expect(before).toContain("Sonnet");
		const selectors = remote.getAvailableEffortSelectors();
		const expected = selectors[selectors.indexOf(ThinkingLevel.Low) + 1];
		const next = remote.cycleThinkingLevel();
		expect(next).toBe(expected);
		expect(remote.configuredThinkingLevel()).toBe(next);
		await waitFor(async () => (await probe.report("W1")).configuredThinkingLevel === next);
		await waitFor(() => remote.state.thinkingLevel === next);
		expect(view.events.some(event => event.type === "thinking_level_changed")).toBe(true);
		expect(render()).not.toBe(before);
	});

	it("mirrors the worker's live request trace without a focused view, and routes its restart home", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");

		await probe.beginRequest("W1");
		await waitFor(() => remote.requests.live?.frames === 1);
		expect(remote.requests.live?.provider).toBe("anthropic");
		expect(remote.requests.last?.id).toBe(remote.requests.live?.id);

		// F5 on the mirror asks the worker to fail the attempt, instead of failing a local one twice.
		expect(remote.requests.live?.restart()).toBe(true);
		await waitFor(() => remote.requests.live?.restarting === true);
		expect(await probe.restarting("W1")).toBe(true);

		await probe.endRequest("W1");
		await waitFor(() => remote.requests.live === undefined);
		expect(remote.requests.last?.endedAt).toBeDefined();
	});

	it("mirrors the worker's raw SSE capture into the viewer's source only while subscribed", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		const view = focusHarness();
		await view.controller.focusAgent("W1");

		// Nothing crosses while nothing reads the capture.
		await probe.recordRawSse("W1", '{"n":1}');
		expect(remote.rawSseDebugBuffer.snapshot().records).toEqual([]);

		// Subscribing starts the watch and replays what the home already holds.
		const unsubscribe = remote.rawSseDebugBuffer.subscribe(() => {});
		await waitFor(() => remote.rawSseDebugBuffer.snapshot().records.length === 1);
		await probe.recordRawSse("W1", '{"n":2}');
		await waitFor(() => remote.rawSseDebugBuffer.snapshot().records.length === 2);
		expect(remote.rawSseDebugBuffer.toRawText()).toContain('data: {"n":2}');
		unsubscribe();
	});

	it("persists todo HUD writes into the worker session and serves the child's settings on main", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), { "tasks.todoClearDelay": 7 });
		const remote = mirrorOf("W1");
		const view = focusHarness();
		await view.controller.focusAgent("W1");
		expect(cfgTasksTodoClearDelay.get(remote.settings)).toBe(7);

		const phases: TodoPhase[] = [{ name: "Plan", tasks: [{ content: "write test", status: "completed" }] }];
		remote.setTodoPhases(phases);
		expect(remote.getTodoPhases()).toEqual(phases);
		const data = { phases, visibility: "dismissed" };
		remote.sessionManager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, data);
		const optimistic = remote.sessionManager.getBranch().at(-1);
		expect(optimistic?.type === "custom" ? optimistic.customType : undefined).toBe(TODO_HUD_STATE_CUSTOM_TYPE);
		await remote.sessionManager.flush();

		const report = await probe.report("W1");
		expect(report.customEntries).toEqual([{ customType: TODO_HUD_STATE_CUSTOM_TYPE, data }]);
		expect(report.todoPhases).toEqual(phases);
		const mirrored = remote.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === TODO_HUD_STATE_CUSTOM_TYPE);
		expect(mirrored).toHaveLength(1);
		expect(mirrored[0]?.id.startsWith("pending:")).toBe(false);
		expect(remote.sessionManager.getLeafId()).toBe(mirrored[0]?.id ?? null);
	});
});

describe("queued messages of a focused worker-homed session", () => {
	/** W1 running a held turn with `text` queued behind it as a follow-up, as the watched mirror shows it. */
	async function followUpBehindHeldTurn(text: string) {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		cleanups.push(remote.subscribe(() => {}));
		// Every view patch passes through `onViewPatch`; tests may intercept it and call `applyViewPatch`.
		const applyViewPatch = remote.applyViewPatch.bind(remote);
		let published: SessionRestorableQueue | undefined;
		const onViewPatch = vi.spyOn(remote, "applyViewPatch").mockImplementation(patch => {
			if (patch.restorableQueue) published = patch.restorableQueue;
			applyViewPatch(patch);
		});
		cleanups.push(() => onViewPatch.mockRestore());
		const running = probe.prompt("W1", "[hold] working");
		await waitFor(() => textOf(remote.agent.state.streamMessage) === "Hel");
		await remote.prompt(text, { streamingBehavior: "followUp" });
		await waitFor(() => remote.getQueuedMessages().followUp.includes(text));
		if (!published) throw new Error("the follow-up never reached the mirror");
		return { probe, remote, running, applyViewPatch, onViewPatch, published };
	}

	it("restores a follow-up popped as the held turn ends, and the worker never delivers it", async () => {
		const { probe, remote, running } = await followUpBehindHeldTurn("take this back");

		// The release reaches the worker first: its turn ends and its loop reaches for the
		// follow-up while main, in the same tick, restores it from a mirror still listing it.
		const released = probe.release();
		expect(remote.popLastQueuedMessage()?.text).toBe("take this back");
		await released;
		await running;

		const report = await probe.report("W1");
		expect(report.userTexts).toEqual(["[hold] working"]);
		expect(report.followUp).toEqual([]);
		await waitFor(() => !remote.isStreaming && remote.getQueuedMessages().followUp.length === 0);
		expect(remote.popLastQueuedMessage()).toBeUndefined();
	});

	it("hands queued input back for a Stop, and the worker never delivers it", async () => {
		const { probe, remote, running } = await followUpBehindHeldTurn("take this back");

		const withdrawn = remote.withdrawQueuedInput();
		const stopped = remote.abort();
		// Alt+Up before the worker answers must not restore the same message a second time.
		expect(remote.popLastQueuedMessage()).toBeUndefined();
		expect((await withdrawn).map(message => message.text)).toEqual(["take this back"]);
		await Promise.all([stopped, running]);
		expect((await probe.report("W1")).userTexts).toEqual(["[hold] working"]);
	});

	it("does not restore a follow-up the worker claimed before the mirror caught up", async () => {
		const { probe, remote, running, applyViewPatch, onViewPatch } = await followUpBehindHeldTurn("deliver this");
		const popped: Array<RestoredQueuedMessage | undefined> = [];
		onViewPatch.mockImplementation(patch => {
			// The first queue change after the release: the worker has taken the follow-up for
			// delivery, and the mirror, until this patch lands, still lists it.
			if (popped.length === 0 && patch.restorableQueue) popped.push(remote.popLastQueuedMessage());
			applyViewPatch(patch);
		});

		await probe.release();
		await running;

		expect(popped).toEqual([undefined]);
		const report = await probe.report("W1");
		expect(report.userTexts).toEqual(["[hold] working", "deliver this"]);
		expect(report.followUp).toEqual([]);
	});

	it("keeps a restored follow-up unrestorable when a stale queue brings it back as the worker drops it", async () => {
		const { probe, remote, running, applyViewPatch, published } = await followUpBehindHeldTurn("restore me once");
		const restored: Array<string | undefined> = [];
		const claimQueued = remote.claimQueued.bind(remote);
		const onClaim = vi.spyOn(remote, "claimQueued").mockImplementation(ids => {
			if (restored.length === 0) {
				// Alt+Up lands just before the worker's claim; then a queue the worker published
				// before it learned of the restore brings the entry back into the mirror.
				restored.push(remote.popLastQueuedMessage()?.text);
				applyViewPatch({ restorableQueue: published });
			}
			const vetoed = claimQueued(ids);
			// Alt+Up again, before the worker's queue without the dropped entry arrives.
			if (restored.length === 1) restored.push(remote.popLastQueuedMessage()?.text);
			return vetoed;
		});
		cleanups.push(() => onClaim.mockRestore());

		await probe.release();
		await running;

		expect(restored).toEqual(["restore me once", undefined]);
		const report = await probe.report("W1");
		expect(report.userTexts).toEqual(["[hold] working"]);
		expect(report.followUp).toEqual([]);
	});

	it("forgets a restored follow-up the worker had already dropped for good", async () => {
		const { probe, remote, running, published } = await followUpBehindHeldTurn("dropped meanwhile");
		const id = published.followUp.at(-1)?.id;
		if (id === undefined) throw new Error("the follow-up was published without an id");

		// The worker drops the follow-up for good while main restores it from a mirror still listing it.
		const dropped = probe.dropFollowUps("W1");
		expect(remote.popLastQueuedMessage()?.text).toBe("dropped meanwhile");
		await dropped;
		// The worker answered the restore before this report.
		await probe.report("W1");

		// Nothing stays armed against the retired entry: were its id ever claimed, it would pass.
		expect(remote.claimQueued([id])).toEqual([]);
		await probe.release();
		await running;
		expect((await probe.report("W1")).userTexts).toEqual(["[hold] working"]);
	});
});
