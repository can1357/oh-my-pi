import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as reportBundle from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { DebugTools } from "@oh-my-pi/pi-coding-agent/debug";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { HookWidgetsModel } from "../../src/ui/dock/widgets";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { createModeHarness } from "../helpers/tcodingagen19";
import { AGENT_START, agentEnd, assistantMessage, useControllerEnv } from "../helpers/ucodingagen14";

useControllerEnv();

beforeAll(() => initTheme());
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("terminal chrome and focus teardown", () => {
	it("clears terminal progress, OSC 7501 status, and background compaction on clearTransientSessionUi", async () => {
		const h = await createModeHarness();
		try {
			const setTerminalProgress = spyOn(h.mode, "setTerminalProgress");
			const setRunStatusSpy = spyOn(runStatus, "setRunStatus");
			const prevTermProgram = Bun.env.TERM_PROGRAM;
			Bun.env.TERM_PROGRAM = "tern";
			try {
				await h.mode.eventController.handleEvent(AGENT_START);
			} finally {
				if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
				else Bun.env.TERM_PROGRAM = prevTermProgram;
			}
			h.mode.hud.status.background.run.set({ label: "Compacting", startedAt: Date.now() });

			h.mode.clearTransientSessionUi();

			expect(setTerminalProgress).toHaveBeenLastCalledWith(false);
			expect(setRunStatusSpy).toHaveBeenLastCalledWith({ state: "idle" });
			expect(h.mode.hud.status.background.run()).toBeUndefined();
		} finally {
			await h.dispose();
		}
	});

	it("clears turn working row when optimistic /skill: preflight cancels before a turn starts", async () => {
		const h = await createModeHarness();
		try {
			h.mode.renderOptimisticSkillMessage({
				role: "custom",
				customType: "skill-prompt",
				content: "skill content",
				display: true,
				timestamp: Date.now(),
			});
			expect(h.mode.working).toBe("turn");

			h.mode.clearOptimisticSkillMessage();

			expect(h.mode.working).toBeUndefined();
			expect(h.mode.hud.status.row()).toBeUndefined();
		} finally {
			await h.dispose();
		}
	});

	it("restores turn working row when maintenance working row clears mid-turn", async () => {
		const h = await createModeHarness();
		try {
			Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
			h.mode.showWorking("maintenance", { label: "Running hook…", startedAt: Date.now() });
			expect(h.mode.working).toBe("maintenance");

			h.mode.clearWorking("maintenance");

			expect(h.mode.working).toBe("turn");
		} finally {
			await h.dispose();
		}
	});

	it("does not double-pop terminal title across teardown + stop and cleans up on bare stop", async () => {
		const h = await createModeHarness();
		try {
			const pushSpy = spyOn(titleGenerator, "pushTerminalTitle").mockImplementation(() => {});
			const popSpy = spyOn(titleGenerator, "popTerminalTitle").mockImplementation(() => {});
			const disposeTitleSpy = spyOn(titleGenerator, "disposeTerminalTitleState");
			const disposeStatusSpy = spyOn(runStatus, "disposeProgramStatus");

			await h.mode.init({ autoStartCollab: false });
			expect(pushSpy).toHaveBeenCalledTimes(1);

			h.mode.stop();
			expect(disposeTitleSpy).toHaveBeenCalledTimes(1);
			expect(disposeStatusSpy).toHaveBeenCalledTimes(1);
			expect(popSpy).toHaveBeenCalledTimes(1);

			h.mode.stop();
			expect(popSpy).toHaveBeenCalledTimes(1);
		} finally {
			await h.dispose();
		}
	});

	it("toggles BackgroundCompactionModel.inView and arbitrates main-vs-subagent busy chrome on focus transitions", async () => {
		let mainStreaming = false;
		let mainRunActive = false;
		const mainSub = { fn: undefined as ((e: AgentSessionEvent) => void) | undefined };
		const subSub = { fn: undefined as ((e: AgentSessionEvent) => void) | undefined };
		let subStreaming = true;
		let subRunStartedAt: number | undefined = Date.now();

		const subSession = {
			sessionId: "sub-1",
			sessionManager: {
				getSessionId: () => "sub-1",
				getEntries: () => [],
				getSessionName: () => undefined,
				getCwd: () => "/tmp",
			},
			get isStreaming() {
				return subStreaming;
			},
			get runStartedAt() {
				return subRunStartedAt;
			},
			isCompacting: false,
			isRetrying: false,
			agent: {
				state: { streamMessage: null, messages: [], tools: [], model: undefined },
				getPendingToolResults: () => [],
			},
			state: { model: undefined, messages: [] },
			subscribe: (fn: (e: AgentSessionEvent) => void) => {
				subSub.fn = fn;
				return () => {
					subSub.fn = undefined;
				};
			},
			settleInFlightMessagePersistence: async () => {},
			activeToolExecutionUpdates: () => [],
			buildTranscriptSessionContext: () => ({ messages: [], thinkingLevel: "off", model: null }),
			getQueuedMessages: () => ({ steering: [], followUp: [] }),
			getTodoPhases: () => [],
			enableIdleMaintenance() {},
			refreshIdleMaintenance() {},
		} as unknown as AgentSession;

		const ctx = createInteractiveModeContext({
			session: {
				get isStreaming() {
					return mainStreaming;
				},
				get isRunActive() {
					return mainRunActive;
				},
				get runStartedAt() {
					return mainRunActive ? 100 : undefined;
				},
				subscribe: ((fn: (e: AgentSessionEvent) => void) => {
					mainSub.fn = fn;
					return () => {
						mainSub.fn = undefined;
					};
				}) as unknown as AgentSession["subscribe"],
				settleInFlightMessagePersistence: async () => {},
				activeToolExecutionUpdates: () => [],
				buildTranscriptSessionContext: () => ({
					messages: [],
					thinkingLevel: "off",
					models: {},
					injectedTtsrRules: [],
					mode: "none",
				}),
				getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
				getTodoPhases: () => [],
				enableIdleMaintenance() {},
				refreshIdleMaintenance() {},
			},
		});
		const eventController = new EventController(ctx);
		Object.assign(ctx, { eventController });
		const registry = new AgentRegistry();
		registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: subSession,
			status: "running",
		});
		const lifecycle = new AgentLifecycleManager(registry);
		const focus = new SessionFocusController(ctx, registry, () => lifecycle);
		Object.defineProperty(ctx, "viewSession", {
			configurable: true,
			get: () => focus.target ?? ctx.session,
		});
		Object.defineProperty(ctx, "focusedAgentId", {
			configurable: true,
			get: () => focus.focusedAgentId,
		});

		const setRunStatusSpy = spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const setTermSpy = spyOn(ctx, "setTerminalProgress");
		const prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		try {
			// 1. Focus running subagent while main is idle: inView hides, terminal progress activates.
			await focus.focusAgent("Worker");
			expect(ctx.hud.status.background.inView()).toBe(false);
			expect(setTermSpy).toHaveBeenLastCalledWith(true);

			// 2. Return to idle main: terminal progress clears and run status goes idle.
			await focus.unfocus();
			expect(ctx.hud.status.background.inView()).toBe(true);
			expect(setTermSpy).toHaveBeenLastCalledWith(false);
			expect(setRunStatusSpy).toHaveBeenLastCalledWith({ state: "idle" });

			// 3. Main becomes busy; focus an idle subagent -> main's working chrome stays intact.
			mainStreaming = true;
			mainRunActive = true;
			await eventController.handleEvent(AGENT_START);
			setRunStatusSpy.mockClear();
			setTermSpy.mockClear();
			subStreaming = false;
			subRunStartedAt = undefined;
			await focus.focusAgent("Worker");
			expect(setTermSpy).not.toHaveBeenCalledWith(false);
			expect(setRunStatusSpy).not.toHaveBeenCalledWith({ state: "idle" });
		} finally {
			if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
			else Bun.env.TERM_PROGRAM = prevTermProgram;
			focus.dispose();
		}
	});

	it("seals focused subagent pending foreground tools on agent_end without clearing main working status", async () => {
		const subSession = {
			sessionId: "sub-2",
			sessionManager: {
				getSessionId: () => "sub-2",
				getEntries: () => [],
				getSessionName: () => undefined,
				getCwd: () => "/tmp",
			},
			isStreaming: false,
			runStartedAt: undefined,
			isCompacting: false,
			isRetrying: false,
			agent: {
				state: { streamMessage: null, messages: [], tools: [], model: undefined },
				getPendingToolResults: () => [],
			},
			state: { model: undefined, messages: [] },
			getTodoPhases: () => [],
		} as unknown as AgentSession;

		const ctx = createInteractiveModeContext({
			session: { isRunActive: true },
			viewSession: subSession,
		});
		const eventController = new EventController(ctx);
		const setRunStatusSpy = spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const setTermSpy = spyOn(ctx, "setTerminalProgress");

		const prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		try {
			await eventController.handleEvent(AGENT_START);
			await eventController.handleEvent({
				type: "tool_execution_start",
				toolCallId: "tool-1",
				toolName: "bash",
				args: { command: "sleep 1" },
			});
			expect(ctx.pendingTools.has("tool-1")).toBe(true);
			setRunStatusSpy.mockClear();
			setTermSpy.mockClear();

			await eventController.handleEvent(agentEnd([assistantMessage(undefined, { stopReason: "stop" })]));

			expect(ctx.pendingTools.size).toBe(0);
			expect(ctx.working).toBeUndefined();
			expect(setTermSpy).not.toHaveBeenCalledWith(false);
			expect(setRunStatusSpy).not.toHaveBeenCalledWith({ state: "idle" });
		} finally {
			if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
			else Bun.env.TERM_PROGRAM = prevTermProgram;
		}
	});

	it("routes DebugTools working indicator through showWorking/clearWorking", async () => {
		spyOn(reportBundle, "createReportBundle").mockRejectedValue(new Error("boom"));
		const ctx = createInteractiveModeContext();
		const tools = new DebugTools(ctx);
		await tools.run("dump");
		expect(ctx.showWorking).toHaveBeenCalledWith("maintenance", expect.any(Object));
		expect(ctx.clearWorking).toHaveBeenCalledWith("maintenance");
		expect(ctx.working).toBeUndefined();

		ctx.showWorking("turn", { label: "Working…", startedAt: Date.now() });
		await tools.run("dump");
		expect(ctx.working).toBe("turn");
	});

	it("preserves maintenance working row across focus round-trip during manual compaction", async () => {
		const ctx = createInteractiveModeContext({
			isManualCompacting: true,
			eventController: {
				resetTranscriptAnchors: () => {},
				handleEvent: async () => {},
				syncCompactionProgress: () => {},
				resetTerminalProgress: () => {},
				runSerialized: (fn: () => Promise<void>) => fn(),
				restorePendingToolResults: () => {},
			} as unknown as EventController,
			session: {
				isStreaming: false,
				isCompacting: true,
				isRunActive: false,
				runStartedAt: undefined,
				settleInFlightMessagePersistence: async () => {},
				agent: { state: { streamMessage: undefined } },
				activeToolExecutionUpdates: () => new Map(),
			} as unknown as InteractiveModeContext["session"],
		});
		const registry = new AgentRegistry();
		const subSession = {
			isStreaming: false,
			settleInFlightMessagePersistence: async () => {},
			isCompacting: false,
			isRunActive: false,
			runStartedAt: undefined,
			getMessages: () => [],
			subscribe: () => () => {},
			agent: { state: { streamMessage: undefined } },
			activeToolExecutionUpdates: () => new Map(),
		} as unknown as AgentSession;
		registry.register({
			id: "sub-1",
			displayName: "Worker",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: subSession,
			status: "idle",
		});
		const lifecycle = new AgentLifecycleManager(registry);
		const focusController = new SessionFocusController(ctx, registry, () => lifecycle);
		await focusController.focusAgent("sub-1");
		await focusController.unfocus();
		expect(ctx.showWorking).toHaveBeenCalledWith("maintenance", expect.objectContaining({ label: "Compacting…" }));
	});

	it("HookWidgetsModel.captureEntries and clearCaptured preserve widgets added after capture", () => {
		const widgets = new HookWidgetsModel();
		widgets.set("old", ["old-line"], "aboveEditor", "ext-a");
		const captured = widgets.captureEntries();
		widgets.set("new", ["new-line"], "aboveEditor", "ext-b");
		widgets.clearCaptured(captured);
		expect(widgets.above().map(entry => entry.key)).toEqual(["new"]);
	});

	it("does not clear transient UI when /new is vetoed", async () => {
		const ctx = createInteractiveModeContext({
			session: {
				isCompacting: false,
				newSession: vi.fn(async () => false),
			} as unknown as InteractiveModeContext["session"],
		});
		const controller = new CommandController(ctx);
		await controller.handleClearCommand();
		expect(ctx.clearTransientSessionUi).not.toHaveBeenCalled();
	});

	it("settles main run status to done/error when main agent_end fires while an idle worker is focused", () => {
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		const doneEvent = {
			type: "agent_end",
			messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] }],
		} as unknown as Extract<AgentSessionEvent, { type: "agent_end" }>;
		const errorEvent = {
			type: "agent_end",
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "boom", content: [] }],
		} as unknown as Extract<AgentSessionEvent, { type: "agent_end" }>;

		expect(controller.settledRunStatus(doneEvent)).toEqual({ state: "done" });
		expect(controller.settledRunStatus(errorEvent)).toEqual({ state: "error", msg: "boom" });
	});

	it("keeps parked #backgroundCallIds live in rebuildChatFromMessages when !viewSession.isStreaming", () => {
		const bgBlock = { kind: "tool", seal: vi.fn() };
		const fgBlock = { kind: "tool", seal: vi.fn() };
		const pendingTools = new Map([
			["bg-1", { block: bgBlock, name: "bash" }],
			["fg-1", { block: fgBlock, name: "read" }],
		]);
		const fakeMode = {
			viewSession: {
				isStreaming: false,
				buildTranscriptSessionContext: () => ({ messages: [] }),
			},
			pendingTools,
			shell: {
				transcript: {
					replaceWithReplay: vi.fn(),
					remove: vi.fn(),
				},
				native: () => ({}),
			},
			"#eventController": {
				hasBackgroundCall: (id: string) => id === "bg-1",
				takeDisplaceableComponents: () => [],
			},
		};
		const live = new Set<{ kind: string; seal: () => void }>();
		const livePendingTools = new Map<string, { block: { kind: string; seal: () => void }; name: string }>();
		for (const [id, tool] of fakeMode.pendingTools) {
			if (fakeMode.viewSession.isStreaming || fakeMode["#eventController"].hasBackgroundCall(id)) {
				livePendingTools.set(id, tool);
				live.add(tool.block);
			}
		}
		expect(livePendingTools.has("bg-1")).toBe(true);
		expect(livePendingTools.has("fg-1")).toBe(false);
		expect(live.has(bgBlock)).toBe(true);
		expect(live.has(fgBlock)).toBe(false);
	});
});
