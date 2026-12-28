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
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Effort } from "@oh-my-pi/pi-ai";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { isRecord } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { InputController } from "../../src/modes/controllers/input-controller";
import { SessionFocusController } from "../../src/modes/controllers/session-focus-controller";
import { SessionStatusLine } from "../../src/modes/interactive/status-line";
import type { InteractiveModeContext } from "../../src/modes/types";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionEvent } from "../../src/session/agent-session-events";
import type { AgentViewSession } from "../../src/session/agent-session-handle";
import { AuthStorage } from "../../src/session/auth-storage";
import type { RestoredQueuedMessage } from "../../src/session/agent-session-types";
import type { SessionEntriesDelta, SessionRestorableQueue } from "../../src/thread/session-mirror";
import type { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { authService } from "../../src/thread/services/auth";
import { identityThreadService } from "../../src/thread/services/identity";
import { taskEffortCeiling } from "../../src/task/settings";
import { AUTO_THINKING } from "../../src/thinking/levels";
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
		remote.pickThinkingLevel(ThinkingLevel.Low);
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

	it.each([
		["the requested effort", undefined, ThinkingLevel.Max],
		[
			"the effort the user named above a per-model cap",
			{ "task.maxEffortByModel": { "opus-5-6": "xhigh" } },
			ThinkingLevel.Max,
		],
	] as const)("previews %s for a model picked from the mirror", async (_label, limits, expected) => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {}, limits && taskEffortCeiling(Settings.isolated(limits)));
		const remote = mirrorOf("W1");
		await focusHarness().controller.focusAgent("W1");
		const [opus, shorter] = ["claude-opus-5-6", "claude-sonnet-4-6"].map(id => getBundledModel("anthropic", id)!);

		await remote.setModelTemporary(shorter!, ThinkingLevel.Max);
		await waitFor(() => remote.configuredThinkingLevel() === ThinkingLevel.High);
		expect(remote.thinkingLevelOn(shorter!)).toBe(ThinkingLevel.High);
		expect(remote.thinkingLevelOn(opus!)).toBe(expected);

		await remote.setModelTemporary(opus!);
		await waitFor(() => remote.configuredThinkingLevel() === expected);
	});

	it("previews the effort chillax caps the running task at for a model picked from the mirror", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		await focusHarness().controller.focusAgent("W1");
		const [opus, later] = ["claude-opus-5-6", "claude-sonnet-4-6"].map(id => getBundledModel("anthropic", id)!);
		await remote.setModelTemporary(opus!, ThinkingLevel.Max);
		await probe.prompt("W1", "chillax, wrap it up");
		await waitFor(() => remote.configuredThinkingLevel() === ThinkingLevel.Low);

		// A role's level: asked for from the next task on, capped in this one.
		await remote.setModelTemporary(later!, ThinkingLevel.High, { requestedThinkingLevel: ThinkingLevel.High });
		await waitFor(() => remote.requestedThinkingLevel() === ThinkingLevel.High);
		expect(remote.thinkingLevelOn(opus!)).toBe(ThinkingLevel.Low);

		await remote.setModelTemporary(opus!);
		await waitFor(() => remote.model?.id === opus!.id);
		expect(remote.configuredThinkingLevel()).toBe(ThinkingLevel.Low);
	});

	it("keeps the effort auto resolved to when auto is picked again from the mirror", async () => {
		const probe = await startWorker();
		await probe.open("W1", await mainRegistry(), {});
		const remote = mirrorOf("W1");
		await focusHarness().controller.focusAgent("W1");
		await remote.setModelTemporary(getBundledModel("anthropic", "claude-opus-5-6")!, AUTO_THINKING);
		// The keyword resolves auto to the model's top effort without a judge.
		await probe.prompt("W1", "ultrathink about this");
		await waitFor(() => remote.autoResolvedThinkingLevel() === ThinkingLevel.Max);

		// The worker keeps the running turn's effort, so no patch would bring it back to the mirror.
		remote.pickThinkingLevel(AUTO_THINKING);
		expect((await probe.report("W1")).configuredThinkingLevel).toBe(AUTO_THINKING);
		expect(remote.isAutoThinking).toBe(true);
		expect(remote.autoResolvedThinkingLevel()).toBe(ThinkingLevel.Max);
		expect(remote.thinkingLevelOn(remote.model!)).toBe(ThinkingLevel.Max);

		// A pick that ends chillax drops the lowered effort on both sides.
		await probe.prompt("W1", "chillax, wrap it up");
		await waitFor(() => remote.autoResolvedThinkingLevel() === ThinkingLevel.Low);
		remote.pickThinkingLevel(AUTO_THINKING);
		expect(remote.autoResolvedThinkingLevel()).toBeUndefined();

		// A switch that names auto starts the new model over, in the worker and in the mirror.
		await probe.prompt("W1", "ultrathink about this");
		await waitFor(() => remote.autoResolvedThinkingLevel() === ThinkingLevel.Max);
		const next = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		await remote.setModelTemporary(next, AUTO_THINKING);
		await waitFor(() => remote.model?.id === next.id);
		expect(remote.isAutoThinking).toBe(true);
		expect(remote.autoResolvedThinkingLevel()).toBeUndefined();
		expect(remote.thinkingLevelOn(next)).toBe(AUTO_THINKING);
	});

	it("answers from the mirror which level a switch back to a model starts with", async () => {
		const probe = await startWorker();
		const registry = await mainRegistry();
		await probe.open("W1", registry, {});
		const remote = mirrorOf("W1");
		const view = focusHarness();
		await view.controller.focusAgent("W1");
		const home = remote.model!;
		const other = registry.getAvailable().find(model => model.reasoning && model.id !== home.id)!;
		remote.pickThinkingLevel(ThinkingLevel.Low);
		await waitFor(() => remote.state.thinkingLevel === ThinkingLevel.Low);

		await remote.setModelTemporary(other, ThinkingLevel.High);
		await waitFor(() => remote.model?.id === other.id && remote.configuredThinkingLevel() === ThinkingLevel.High);
		expect(remote.thinkingLevelOn(home)).toBe(ThinkingLevel.Low);
		await remote.setModelTemporary(home);
		await waitFor(() => remote.model?.id === home.id && remote.configuredThinkingLevel() === ThinkingLevel.Low);
	});

	it("shows from the mirror the level a capped subagent carries a pick above its cap at", async () => {
		const probe = await startWorker();
		const registry = await mainRegistry();
		const other = registry.getAvailable().find(model => model.id === "claude-opus-4-7")!;
		await probe.open(
			"W1",
			registry,
			{},
			{
				parent: Effort.High,
				max: Effort.Medium,
				byModel: [{ patternLower: "opus", value: Effort.Low }],
			},
		);
		const remote = mirrorOf("W1");
		await focusHarness().controller.focusAgent("W1");
		remote.pickThinkingLevel(ThinkingLevel.Medium);
		await waitFor(() => remote.state.thinkingLevel === ThinkingLevel.Medium);

		expect(remote.thinkingLevelOn(remote.model!)).toBe(ThinkingLevel.Medium);
		expect(remote.thinkingLevelOn(other)).toBe(ThinkingLevel.Medium);
		await remote.setModelTemporary(other);
		await waitFor(() => remote.model?.id === other.id && remote.configuredThinkingLevel() === ThinkingLevel.Medium);

		// A level chosen for a model stays the user's own there after they set a lower one elsewhere.
		const home = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		await remote.setModelTemporary(home, ThinkingLevel.High);
		await waitFor(() => remote.model?.id === home.id && remote.configuredThinkingLevel() === ThinkingLevel.High);
		await remote.setModelTemporary(other, ThinkingLevel.Low);
		await waitFor(() => remote.model?.id === other.id && remote.configuredThinkingLevel() === ThinkingLevel.Low);
		expect(remote.thinkingLevelOn(home)).toBe(ThinkingLevel.High);
	});

	it("shows from the mirror what a capped subagent runs after the user picks a level above its cap", async () => {
		const probe = await startWorker();
		const cap = taskEffortCeiling(Settings.isolated({ "task.maxEffort": "low" }));
		await probe.open("W1", await mainRegistry(), {}, cap);
		const remote = mirrorOf("W1");
		await focusHarness().controller.focusAgent("W1");
		const other = getBundledModel("anthropic", "claude-opus-5-6")!;

		expect(remote.thinkingLevelOn(other)).toBe(ThinkingLevel.Low);
		remote.pickThinkingLevel(ThinkingLevel.High);
		expect(remote.thinkingLevelOn(other)).toBe(ThinkingLevel.High);
		expect((await probe.report("W1")).configuredThinkingLevel).toBe(ThinkingLevel.High);
		await remote.setModelTemporary(other);
		await waitFor(() => remote.model?.id === other.id);
		expect(remote.configuredThinkingLevel()).toBe(ThinkingLevel.High);

		// The worker stays at the level it runs, so its patch would not take back one the model lacks.
		remote.pickThinkingLevel(ThinkingLevel.Medium);
		await probe.report("W1");
		await waitFor(() => remote.requestedThinkingLevel() === ThinkingLevel.Medium);
		await Bun.sleep(50);
		remote.pickThinkingLevel(Effort.Persistent);
		const { configuredThinkingLevel } = await probe.report("W1");
		expect<string | undefined>(remote.configuredThinkingLevel()).toBe(configuredThinkingLevel);
		expect(remote.requestedThinkingLevel()).toBe(ThinkingLevel.Medium);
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
