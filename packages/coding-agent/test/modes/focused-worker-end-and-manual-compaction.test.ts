import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import { cfgTerminalShowProgress } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext, WorkingKind } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import { isSettled } from "@oh-my-pi/pi-tui";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import type { WorkingSpec } from "../../src/ui/dock";
import {
	createInteractiveModeContext,
	createSessionStub,
	type SessionOverrides,
} from "../helpers/interactive-mode-context";
import { AGENT_START, agentEnd, assistantMessage, sessionEvents, useControllerEnv } from "../helpers/ucodingagen14";

useControllerEnv();

beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

interface SessionState {
	isRunActive: boolean;
	isStreaming: boolean;
	isCompacting: boolean;
	isBackgroundCompacting: boolean;
	runStartedAt: number | undefined;
}

function createHarness(options: { compact?: AgentSession["compact"] } = {}) {
	const settings = Settings.isolated();
	cfgTerminalShowProgress.set(settings, true);

	const mainEvents = sessionEvents();
	const mainState: SessionState = {
		isRunActive: false,
		isStreaming: false,
		isCompacting: false,
		isBackgroundCompacting: false,
		runStartedAt: undefined,
	};
	const mainOverrides: SessionOverrides = {
		subscribe: mainEvents.subscribe,
		settleInFlightMessagePersistence: async () => {},
		activeToolExecutionUpdates: () => [],
		subscribeRunState: mainEvents.subscribeRunState,
		get isRunActive() {
			return mainState.isRunActive;
		},
		get isStreaming() {
			return mainState.isStreaming;
		},
		get isCompacting() {
			return mainState.isCompacting;
		},
		get isBackgroundCompacting() {
			return mainState.isBackgroundCompacting;
		},
		get runStartedAt() {
			return mainState.runStartedAt;
		},
		...(options.compact ? { compact: options.compact } : {}),
	};

	const workingCalls: Array<{ kind: WorkingKind; spec: WorkingSpec }> = [];
	const clearedWorking: Array<WorkingKind | undefined> = [];
	const terminalProgress: boolean[] = [];
	const runStatusCalls: runStatus.RunFlowStatus[] = [];
	vi.spyOn(runStatus, "setRunStatus").mockImplementation(status => {
		runStatusCalls.push(status);
	});
	const flushPendingModelSwitch = vi.fn(async () => {});
	const flushPendingCommandOutput = vi.fn();

	let working: WorkingKind | undefined;

	const ctx = createInteractiveModeContext({
		settings,
		session: mainOverrides,
		setTerminalProgress: active => {
			terminalProgress.push(active);
		},
		showWorking: (kind, spec) => {
			working = kind;
			workingCalls.push({ kind, spec });
		},
		clearWorking: kind => {
			if (working === undefined || (kind !== undefined && working !== kind)) return false;
			working = undefined;
			clearedWorking.push(kind);
			return true;
		},
		get working() {
			return working;
		},
		ensureWorkingRow: () => {
			working ??= "turn";
		},
		clearTransientSessionUi: () => {
			working = undefined;
		},
		flushPendingModelSwitch,
		flushPendingCommandOutput,
	});

	Object.defineProperty(ctx, "viewSession", {
		configurable: true,
		enumerable: true,
		get: () => focusController?.target ?? ctx.session,
	});
	Object.defineProperty(ctx, "eventController", {
		configurable: true,
		enumerable: true,
		get: () => eventController,
	});

	const registry = new AgentRegistry();
	const lifecycle = new AgentLifecycleManager(registry);
	const focusController = new SessionFocusController(ctx, registry, () => lifecycle);
	const eventController = new EventController(ctx);
	eventController.subscribeToAgent();
	const commandController = new CommandController(ctx);

	const registerWorker = (id: string, initial: Partial<SessionState> = {}) => {
		const workerEvents = sessionEvents();
		const workerState: SessionState = {
			isRunActive: false,
			isStreaming: false,
			isCompacting: false,
			isBackgroundCompacting: false,
			runStartedAt: undefined,
			...initial,
		};
		const workerSession = createSessionStub(SessionManager.inMemory(), settings, {
			subscribe: workerEvents.subscribe,
			subscribeRunState: workerEvents.subscribeRunState,
			settleInFlightMessagePersistence: async () => {},
			activeToolExecutionUpdates: () => [],
			get isRunActive() {
				return workerState.isRunActive;
			},
			get isStreaming() {
				return workerState.isStreaming;
			},
			get isCompacting() {
				return workerState.isCompacting;
			},
			get isBackgroundCompacting() {
				return workerState.isBackgroundCompacting;
			},
			get runStartedAt() {
				return workerState.runStartedAt;
			},
		});
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: workerSession,
			status: "running",
		});
		return {
			session: workerSession,
			state: workerState,
			emit: workerEvents.emit,
			emitRunState: workerEvents.emitRunState,
		};
	};

	const cleanup = () => {
		eventController.dispose();
		focusController.dispose();
	};

	return {
		ctx: ctx as InteractiveModeContext,
		mainState,
		emitMain: mainEvents.emit,
		emitMainRunState: mainEvents.emitRunState,
		eventController,
		focusController,
		commandController,
		registerWorker,
		workingCalls,
		clearedWorking,
		flushPendingModelSwitch,
		flushPendingCommandOutput,
		terminalProgress,
		runStatusCalls,
		settled: () => eventController.runSerialized(async () => {}),
		cleanup,
	};
}

describe("focused worker end, manual compaction, and focus round-trip", () => {
	it("focused worker agent_end while main is running seals worker tools and cards without flushing main or clearing main progress", async () => {
		const h = createHarness();
		try {
			const worker = h.registerWorker("Worker", { isRunActive: true, isStreaming: true, runStartedAt: Date.now() });

			h.mainState.isRunActive = true;
			h.mainState.isStreaming = true;
			h.mainState.runStartedAt = Date.now();
			h.emitMain(AGENT_START);
			await h.settled();
			expect(h.terminalProgress.at(-1)).toBe(true);
			expect(h.runStatusCalls.at(-1)).toEqual({ state: "working" });

			await h.focusController.focusAgent("Worker");
			worker.emit({
				type: "tool_execution_start",
				toolCallId: "bash-1",
				toolName: "bash",
				args: { command: "echo hi" },
			});
			worker.emit({
				type: "tool_execution_start",
				toolCallId: "todo-1",
				toolName: "todo",
				args: { op: "update" },
			});
			worker.emit({
				type: "tool_execution_end",
				toolCallId: "todo-1",
				toolName: "todo",
				result: {
					content: [{ type: "text", text: "ok" }],
					details: { phases: [{ name: "Work", tasks: [{ content: "task", status: "in_progress" }] }] },
				},
				isError: false,
			});
			worker.emit({
				type: "tool_execution_start",
				toolCallId: "wait-1",
				toolName: "wait",
				args: { jobs: ["job-1"] },
			});
			worker.emit({
				type: "tool_execution_end",
				toolCallId: "wait-1",
				toolName: "wait",
				result: {
					content: [{ type: "text", text: "waiting" }],
					details: {
						op: "wait",
						jobs: [{ id: "job-1", type: "bash", status: "running", label: "sleep 10", durationMs: 100 }],
					},
				},
				isError: false,
			});
			await h.settled();
			expect(h.ctx.pendingTools.has("bash-1")).toBe(true);
			const todoEntry = h.ctx.shell.transcript
				.blocks()
				.map(block => ({ block, entry: h.ctx.transcriptEntry(block) }))
				.find(({ entry }) => entry?.kind === "tool" && entry.tool.call?.id === "todo-1");
			const waitEntry = h.ctx.shell.transcript
				.blocks()
				.map(block => ({ block, entry: h.ctx.transcriptEntry(block) }))
				.find(({ entry }) => entry?.kind === "tool" && entry.tool.call?.id === "wait-1");
			expect(todoEntry?.entry?.kind).toBe("tool");
			expect(waitEntry?.entry?.kind).toBe("tool");
			const todoTool = todoEntry!.entry!.kind === "tool" ? todoEntry!.entry!.tool : undefined;
			const waitTool = waitEntry!.entry!.kind === "tool" ? waitEntry!.entry!.tool : undefined;
			expect(todoTool?.call?.facts.sealed()).toBe(false);
			expect(waitTool?.call?.facts.sealed()).toBe(false);
			expect(isSettled(waitEntry!.block.node)).toBe(false);
			const progressCountBefore = h.terminalProgress.length;
			const statusCountBefore = h.runStatusCalls.length;
			h.flushPendingModelSwitch.mockClear();
			h.flushPendingCommandOutput.mockClear();

			worker.state.isRunActive = false;
			worker.state.isStreaming = false;
			worker.state.runStartedAt = undefined;
			worker.emit(agentEnd([assistantMessage(undefined, { stopReason: "stop" })]));
			await h.settled();

			expect(h.ctx.pendingTools.size).toBe(0);
			expect(h.clearedWorking).toContain("turn");
			expect(h.flushPendingModelSwitch).not.toHaveBeenCalled();
			expect(h.flushPendingCommandOutput).not.toHaveBeenCalled();
			expect(h.terminalProgress.slice(progressCountBefore)).not.toContain(false);
			expect(h.runStatusCalls.slice(statusCountBefore)).toEqual([]);
			expect(todoTool?.call?.facts.sealed()).toBe(true);
			expect(waitTool?.call?.facts.sealed()).toBe(true);
			expect(isSettled(waitEntry!.block.node)).toBe(true);
			for (const block of h.ctx.shell.transcript.blocks()) {
				expect(isSettled(block.node)).toBe(true);
			}
		} finally {
			h.cleanup();
		}
	});

	it("preserves manual /compact across focus round-trip, rejects overlapping foreground /compact, and clears on finish", async () => {
		const compactGate = Promise.withResolvers<{ summary: string; firstKeptEntryId: string; tokensBefore: number }>();
		const h = createHarness({
			compact: vi.fn(async () => compactGate.promise),
		});
		try {
			h.registerWorker("Worker", { isRunActive: true, isStreaming: true, runStartedAt: Date.now() });

			const firstCompact = h.commandController.executeCompaction();
			expect(h.workingCalls).toHaveLength(1);
			const firstCall = h.workingCalls[0]!;
			expect(firstCall.kind).toBe("maintenance");
			expect(firstCall.spec.label).toBe("Compacting context…");

			const overlappingCompact = await h.commandController.executeCompaction();
			expect(overlappingCompact).toBe("failed");
			expect(h.ctx.showWarning).toHaveBeenCalledWith("Context compaction is already in progress");
			expect(h.ctx.working).toBe("maintenance");

			await h.focusController.focusAgent("Worker");
			expect(h.ctx.hud.status.background.inView()).toBe(false);

			h.mainState.isCompacting = true;
			await h.focusController.unfocus();
			expect(h.ctx.hud.status.background.inView()).toBe(true);
			const restoredCall = h.workingCalls.at(-1)!;
			expect(restoredCall.kind).toBe("maintenance");
			expect(restoredCall.spec.label).toBe(firstCall.spec.label);
			expect(restoredCall.spec.startedAt).toBe(firstCall.spec.startedAt);
			expect(h.ctx.working).toBe("maintenance");

			h.mainState.isCompacting = false;
			compactGate.resolve({ summary: "done", firstKeptEntryId: "e1", tokensBefore: 100 });
			expect(await firstCompact).toBe("ok");
			expect(h.ctx.working).toBeUndefined();
		} finally {
			h.cleanup();
		}
	});

	it("restores in-turn auto-compaction, replaces stale off-screen auto-compaction, and does not synthesize untracked main compaction", async () => {
		const h = createHarness();
		try {
			h.registerWorker("Worker", { isRunActive: true, isStreaming: true, runStartedAt: Date.now() });

			// 1. In-turn auto-compaction (runOpen && isCompacting) preserves original label + startedAt across focus round-trip.
			h.mainState.isRunActive = true;
			h.mainState.isStreaming = true;
			h.mainState.runStartedAt = Date.now();
			h.mainState.isCompacting = true;
			h.emitMain(AGENT_START);
			const shakeStart: AgentSessionEvent = {
				type: "auto_compaction_start",
				reason: "overflow",
				action: "shake",
			};
			h.emitMain(shakeStart);
			await h.settled();

			const shakeCall = h.workingCalls.at(-1)!;
			expect(shakeCall.kind).toBe("compaction");
			expect(shakeCall.spec.label).toBe("Context overflow detected, Auto-shake…");
			const originalStartedAt = shakeCall.spec.startedAt;

			await h.focusController.focusAgent("Worker");
			await h.focusController.unfocus();

			const restoredShake = h.workingCalls.at(-1)!;
			expect(restoredShake.kind).toBe("compaction");
			expect(restoredShake.spec.label).toBe("Context overflow detected, Auto-shake…");
			expect(restoredShake.spec.startedAt).toBe(originalStartedAt);

			// 2. Auto-compaction ends while unfocused, then a new remote compaction starts while unfocused.
			await h.focusController.focusAgent("Worker");
			h.emitMain({
				type: "auto_compaction_end",
				action: "shake",
				result: undefined,
				aborted: false,
				willRetry: false,
			});
			h.emitMain({
				type: "auto_compaction_start",
				reason: "threshold",
				action: "remote",
			});
			await h.focusController.unfocus();

			const restoredRemote = h.workingCalls.at(-1)!;
			expect(restoredRemote.kind).toBe("compaction");
			expect(restoredRemote.spec.label).toBe("Auto server compaction…");

			// 3. Untracked main compaction (e.g. extension calling session.compact() directly) does not synthesize a stuck row.
			h.emitMain({
				type: "auto_compaction_end",
				action: "remote",
				result: undefined,
				aborted: false,
				willRetry: false,
			});
			h.mainState.isRunActive = false;
			h.mainState.isStreaming = false;
			h.mainState.runStartedAt = undefined;
			h.emitMain(agentEnd([assistantMessage(undefined, { stopReason: "stop" })]));
			await h.settled();

			await h.focusController.focusAgent("Worker");
			h.workingCalls.length = 0;
			h.mainState.isCompacting = true;
			await h.focusController.unfocus();

			expect(h.workingCalls).toHaveLength(0);
			expect(h.ctx.working).toBeUndefined();
		} finally {
			h.cleanup();
		}
	});

	it("publishes held main error status when returning from a running worker to an idle main session", async () => {
		const h = createHarness();
		try {
			h.registerWorker("Worker", { isRunActive: true, isStreaming: true, runStartedAt: Date.now() });

			h.mainState.isRunActive = true;
			h.mainState.isStreaming = true;
			h.mainState.runStartedAt = Date.now();
			h.emitMain(AGENT_START);
			await h.settled();

			await h.focusController.focusAgent("Worker");
			const statusBeforeMainEnd = h.runStatusCalls.length;

			h.mainState.isRunActive = false;
			h.mainState.isStreaming = false;
			h.mainState.runStartedAt = undefined;
			h.emitMain(agentEnd([assistantMessage(undefined, { stopReason: "error", errorMessage: "boom" })]));
			await h.settled();

			// Held while worker is running: not published yet.
			expect(h.runStatusCalls.slice(statusBeforeMainEnd)).toEqual([]);

			await h.focusController.unfocus();
			expect(h.runStatusCalls.at(-1)).toEqual({ state: "error", msg: "boom" });
		} finally {
			h.cleanup();
		}
	});

	it("prevents queued auto_compaction_start and auto_compaction_end from clobbering active manual /compact", async () => {
		const compactGate = Promise.withResolvers<{ summary: string; firstKeptEntryId: string; tokensBefore: number }>();
		const h = createHarness({
			compact: vi.fn(async () => compactGate.promise),
		});
		try {
			h.registerWorker("Worker", { isRunActive: true, isStreaming: true, runStartedAt: Date.now() });

			const gate = Promise.withResolvers<void>();
			const blocker = h.eventController.runSerialized(() => gate.promise);
			h.emitMain({
				type: "auto_compaction_start",
				reason: "threshold",
				action: "shake",
			});

			const compactPromise = h.commandController.executeCompaction();
			expect(h.ctx.working).toBe("maintenance");
			const manualCallCount = h.workingCalls.length;
			expect(h.workingCalls.at(-1)?.kind).toBe("maintenance");
			expect(h.workingCalls.at(-1)?.spec.label).toBe("Compacting context…");

			gate.resolve();
			await blocker;
			h.emitMain({
				type: "auto_compaction_end",
				action: "shake",
				result: undefined,
				aborted: false,
				willRetry: false,
			});
			await h.settled();

			expect(h.ctx.working).toBe("maintenance");
			expect(h.workingCalls).toHaveLength(manualCallCount);

			await h.focusController.focusAgent("Worker");
			h.mainState.isCompacting = true;
			await h.focusController.unfocus();

			expect(h.ctx.working).toBe("maintenance");
			expect(h.workingCalls.at(-1)?.kind).toBe("maintenance");
			expect(h.workingCalls.at(-1)?.spec.label).toBe("Compacting context…");

			h.mainState.isCompacting = false;
			compactGate.resolve({ summary: "done", firstKeptEntryId: "e1", tokensBefore: 100 });
			expect(await compactPromise).toBe("ok");
			expect(h.ctx.working).toBeUndefined();
		} finally {
			h.cleanup();
		}
	});

	it("does not synthesize untracked worker compaction, restores a still-compacting worker's row, and drops it once compaction ended off-screen", async () => {
		const h = createHarness();
		try {
			h.registerWorker("WorkerA", {
				isRunActive: true,
				isStreaming: true,
				isCompacting: true,
				runStartedAt: Date.now(),
			});
			const workerB = h.registerWorker("WorkerB", {
				isRunActive: true,
				isStreaming: true,
				runStartedAt: Date.now(),
			});

			// Untracked worker compaction (e.g. extension ctx.compact()) must not mount a stuck compaction row.
			h.workingCalls.length = 0;
			await h.focusController.focusAgent("WorkerA");
			expect(h.workingCalls.some(call => call.kind === "compaction")).toBe(false);
			expect(h.ctx.working).not.toBe("compaction");

			await h.focusController.focusAgent("WorkerB");
			workerB.state.isCompacting = true;
			workerB.emit({
				type: "auto_compaction_start",
				reason: "overflow",
				action: "shake",
			});
			await h.settled();
			expect(h.workingCalls.at(-1)?.kind).toBe("compaction");
			const original = h.workingCalls.at(-1)!.spec;
			expect(original.label).toBe("Context overflow detected, Auto-shake…");

			// Still compacting on return: the row comes back with its label and elapsed time.
			await h.focusController.unfocus();
			h.workingCalls.length = 0;
			await h.focusController.focusAgent("WorkerB");
			const restored = h.workingCalls.findLast(call => call.kind === "compaction");
			expect(restored?.spec.label).toBe(original.label);
			expect(restored?.spec.startedAt).toBe(original.startedAt);
			expect(h.ctx.working).toBe("compaction");

			// One compaction ended and the next began while another view was shown: the running one returns.
			await h.focusController.unfocus();
			workerB.emit({
				type: "auto_compaction_end",
				action: "shake",
				result: undefined,
				aborted: false,
				willRetry: false,
			});
			workerB.emit({ type: "auto_compaction_start", reason: "threshold", action: "snapcompact" });
			h.workingCalls.length = 0;
			await h.focusController.focusAgent("WorkerB");
			const next = h.workingCalls.findLast(call => call.kind === "compaction");
			expect(next?.spec.label).not.toBe(original.label);
			expect(next?.spec.label).toContain("Auto-snapcompact");

			// Compaction ended while another view was shown: no stale row on return.
			await h.focusController.unfocus();
			workerB.state.isCompacting = false;
			h.workingCalls.length = 0;
			await h.focusController.focusAgent("WorkerB");
			expect(h.workingCalls.some(call => call.kind === "compaction")).toBe(false);
			expect(h.ctx.working).not.toBe("compaction");
		} finally {
			h.cleanup();
		}
	});

	it("drops queued main auto_compaction_start UI dispatch when focus switches to an idle worker first", async () => {
		const h = createHarness();
		try {
			h.registerWorker("IdleWorker", { isRunActive: false, isStreaming: false, isCompacting: false });

			const blocker = Promise.withResolvers<void>();
			const queuedBlocker = h.eventController.runSerialized(async () => {
				await blocker.promise;
			});

			// Main emits auto_compaction_start while the serialized queue is blocked, then focus switches to an idle worker.
			h.mainState.isCompacting = true;
			h.emitMain({
				type: "auto_compaction_start",
				reason: "overflow",
				action: "shake",
			});

			const focusPromise = h.focusController.focusAgent("IdleWorker");
			blocker.resolve();
			await queuedBlocker;
			await focusPromise;
			await h.settled();

			// The idle worker must not inherit main's compaction spinner.
			expect(h.ctx.working).toBeUndefined();

			// Returning to main restores main's compaction row from the off-screen tracker.
			await h.focusController.unfocus();
			expect(h.ctx.working).toBe("compaction");
			expect(h.workingCalls.at(-1)?.spec.label).toBe("Context overflow detected, Auto-shake…");
		} finally {
			h.cleanup();
		}
	});
});
