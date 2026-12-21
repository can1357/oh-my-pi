/** The run status `EventController` publishes (title separator + OSC 7501): the main session's run, what a settled turn leaves behind. */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgTerminalShowProgress } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import {
	AGENT_START,
	agentEnd,
	assistantMessage,
	messageUpdate,
	sessionEvents,
	toolEnd,
	toolStart,
	useControllerEnv,
} from "../../helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});

const assistant = (stopReason: "stop" | "error" | "aborted", errorMessage?: string) =>
	assistantMessage(undefined, { stopReason, errorMessage });

/** A controller subscribed to a main session whose events `emit` delivers; `runActive` is the session's open run. */
function subscribedController(
	options: { focused?: boolean; voiceCall?: symbol; getToolByName?: (name: string) => AgentTool | undefined } = {},
) {
	const events = sessionEvents();
	const state = { runActive: false };
	const ctx = createInteractiveModeContext({
		session: {
			subscribe: events.subscribe,
			subscribeRunState: events.subscribeRunState,
			get isRunActive() {
				return state.runActive;
			},
			activeVoiceCall: options.voiceCall,
			getToolByName: options.getToolByName ?? (() => undefined),
		},
		viewSession: options.focused ? { isCompacting: false, getLastAssistantMessage: () => undefined } : undefined,
	});
	const controller = new EventController(ctx);
	controller.subscribeToAgent();
	return {
		ctx,
		state,
		controller,
		emit: events.emit,
		emitRunState: events.emitRunState,
		settled: () => controller.runSerialized(async () => {}),
	};
}

describe("EventController at the end of a turn a voice call delegated", () => {
	const warp = process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
	beforeEach(() => {
		delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
	});
	afterEach(() => {
		if (warp === undefined) delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
		else process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = warp;
	});

	it.each([
		["settles idle without a completion toast during the call", Symbol("call"), { state: "idle" }, 0],
		["leaves done and a completion toast outside a call", undefined, { state: "done" }, 1],
	])("%s", async (_name, voiceCall, expected, toasts) => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const notify = vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
		const { emit, settled } = subscribedController({ voiceCall });
		emit(AGENT_START);
		emit(agentEnd([assistant("stop")]));
		await settled();
		expect(report).toHaveBeenLastCalledWith(expected);
		expect(
			notify.mock.calls.filter(([toast]) => typeof toast !== "string" && toast.type === "completion"),
		).toHaveLength(toasts);
	});

	it("still reports a failed turn as error during the call", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { emit, settled } = subscribedController({ voiceCall: Symbol("call") });
		emit(AGENT_START);
		emit(agentEnd([assistant("error", "boom")]));
		await settled();
		expect(report).toHaveBeenLastCalledWith({ state: "error", msg: "boom" });
	});
});

describe("EventController run status at turn end", () => {
	it.each([
		["a finished turn leaves its result as done", [assistant("stop")], { state: "done" }],
		[
			"a failed turn reports error",
			[assistant("error", "429 overloaded")],
			{ state: "error", msg: "429 overloaded" },
		],
		["an interrupted turn goes back to idle", [assistant("aborted", "Interrupted by user")], { state: "idle" }],
		["a turn without a reply goes back to idle", [], { state: "idle" }],
	])("%s", async (_name, messages, expected) => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { emit, settled } = subscribedController();
		emit(AGENT_START);
		emit(agentEnd(messages));
		await settled();
		expect(report).toHaveBeenLastCalledWith(expected);
	});

	it("reports idle, not error, for a failure an auto-retry is about to start over", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { emit, settled } = subscribedController();
		emit({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 100,
			errorMessage: "overloaded",
		});
		emit(agentEnd([assistant("error", "overloaded")]));
		await settled();
		expect(report).toHaveBeenLastCalledWith({ state: "idle" });
	});

	// Failure mode: a newer retry starts before an older retry's end arrives (a failure that settled while the older
	// end was still recorded). The older end closes the retry window, so a run end handled before the newer retry ends
	// reports the run as finished or failed, and a finished one requests a composer prediction, while that retry is
	// still outstanding.
	it.each([
		["a reply that finished", assistant("stop")],
		["a failure", assistant("error", "overloaded")],
	])("reports idle for %s while a newer retry is outstanding after an older retry's end", async (_name, reply) => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { controller, emit, settled } = subscribedController();
		const prediction = vi.spyOn(controller.composerPrediction, "request").mockImplementation(() => {});
		emit({ type: "auto_retry_start", saga: 1, attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "overloaded" });
		emit({ type: "auto_retry_start", saga: 2, attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "overloaded" });
		emit({ type: "auto_retry_end", saga: 1, success: true, attempt: 1 });
		emit(agentEnd([reply]));
		await settled();
		expect({ status: report.mock.lastCall?.[0], predictions: prediction.mock.calls.length }).toEqual({
			status: { state: "idle" },
			predictions: 0,
		});
	});

	// Failure mode: an empty-stop cap that capped no retry saga ends while another run's retry is outstanding. Its end,
	// whose number no start named, closes the retry window, so a run end handled before that retry ends reports the run
	// as finished or failed, and a finished one requests a composer prediction.
	it.each([
		["a reply that finished", assistant("stop")],
		["a failure", assistant("error", "overloaded")],
	])("reports idle for %s while a retry is outstanding after an empty-stop cap's end", async (_name, reply) => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { controller, emit, settled } = subscribedController();
		const prediction = vi.spyOn(controller.composerPrediction, "request").mockImplementation(() => {});
		emit({ type: "auto_retry_start", saga: 1, attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "overloaded" });
		emit({ type: "auto_retry_end", saga: 2, success: false, attempt: 3, finalError: "empty stop after retry cap" });
		emit(agentEnd([reply]));
		await settled();
		expect({ status: report.mock.lastCall?.[0], predictions: prediction.mock.calls.length }).toEqual({
			status: { state: "idle" },
			predictions: 0,
		});
	});

	it("does not report an ended run as done when the next run opened before its end was handled (#17307)", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { emit, state, settled } = subscribedController();
		state.runActive = true;
		emit(AGENT_START);
		// The run closes and emits its end; queued input starts the next run right after.
		state.runActive = false;
		emit(agentEnd([assistant("stop")]));
		state.runActive = true;
		emit(AGENT_START);
		await settled();
		expect(report).not.toHaveBeenCalledWith({ state: "done" });
		expect(report).toHaveBeenLastCalledWith({ state: "working" });
	});

	it("goes idle when a transition abandons the run without an agent_end", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { emit, emitRunState, settled } = subscribedController();
		emit(AGENT_START);
		emitRunState("idle");
		await settled();
		expect(report).toHaveBeenLastCalledWith({ state: "idle" });
	});

	it("follows the main session while a focused subagent's runs start and end in the view", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { ctx, controller, emit, state, settled } = subscribedController({ focused: true });
		// Focus swaps the view's subscription off main; the run-status one stays.
		ctx.unsubscribe?.();

		state.runActive = true;
		emit(AGENT_START);
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(agentEnd([assistant("stop")]));
		expect(report).toHaveBeenLastCalledWith({ state: "working" });

		state.runActive = false;
		emit(agentEnd([assistant("error", "429 overloaded")]));
		await settled();
		expect(report).toHaveBeenLastCalledWith({ state: "error", msg: "429 overloaded" });
	});

	it("holds main's settled status while a focused subagent's run is shown, and publishes it when focus leaves", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { ctx, controller, emit, settled } = subscribedController({ focused: true });
		ctx.unsubscribe?.();

		emit(AGENT_START);
		await controller.handleEvent(AGENT_START);
		emit(agentEnd([assistant("error", "boom")]));
		await settled();
		expect(report).toHaveBeenLastCalledWith({ state: "working" });

		controller.retargetView(ctx.session, false);
		expect(report).toHaveBeenLastCalledWith({ state: "error", msg: "boom" });
	});

	it("reports a focused subagent's own run while main is idle, and leaving it mid-run goes idle", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { ctx, controller } = subscribedController({ focused: true });
		ctx.unsubscribe?.();

		await controller.handleEvent(AGENT_START);
		expect(report).toHaveBeenLastCalledWith({ state: "working" });
		await controller.handleEvent(agentEnd([assistant("stop")]));
		expect(report).toHaveBeenLastCalledWith({ state: "done" });

		await controller.handleEvent(AGENT_START);
		controller.retargetView(ctx.session, false);
		expect(report).toHaveBeenLastCalledWith({ state: "idle" });
	});
});

describe("EventController run activity (the working record's msg)", () => {
	const RESULT = { content: [] };
	const lspParameters = type({ action: "string" });
	const lspTool: AgentTool<typeof lspParameters> = {
		name: "lsp",
		label: "LSP",
		description: "Language server queries",
		parameters: lspParameters,
		intent: args => `Querying ${args.action}`,
		execute: async () => RESULT,
	};
	/** What the record would say after each activity change, a live label read as the terminal gets it. */
	const shown = (activity: Mock<typeof runStatus.setRunActivity>) =>
		activity.mock.calls.map(([value]) => (typeof value === "function" ? value() : value));

	it("names the newest running call, keeps it past the call's end, and drops it when a reply ends the work", () => {
		vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const activity = vi.spyOn(runStatus, "setRunActivity").mockImplementation(() => {});
		const { emit } = subscribedController({ getToolByName: name => (name === "lsp" ? lspTool : undefined) });

		emit(AGENT_START);
		emit(toolStart("read-1", "read", {}, "Reading the config."));
		emit(toolStart("bash-1", "bash", {}, "Running the tests: bun test"));
		emit(toolEnd("bash-1", "bash", RESULT));
		emit(toolEnd("read-1", "read", RESULT));
		// A tool without a stated intent is named by its own intent function.
		emit(toolStart("lsp-1", "lsp", { action: "references" }));
		emit(toolEnd("lsp-1", "lsp", RESULT));
		emit({ type: "message_end", message: assistant("stop") });

		expect(shown(activity)).toEqual([
			undefined,
			"Reading the config",
			"Running the tests",
			"Reading the config",
			"Querying references",
			undefined,
		]);
	});

	it("names main's newest thinking title until a call replaces it, and keeps it when an older call ends", () => {
		vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const activity = vi.spyOn(runStatus, "setRunActivity").mockImplementation(() => {});
		const { ctx, emit } = subscribedController({ focused: true });
		ctx.unsubscribe?.();
		const thinking = (text: string, titles?: boolean) =>
			messageUpdate(assistantMessage([{ type: "thinking", thinking: text, titles }]));

		emit(AGENT_START);
		emit(thinking("Private reasoning"));
		emit(thinking("Reading the config.\n", true));
		emit(toolStart("bash-1", "bash", {}, "Running the tests"));
		emit(toolStart("read-1", "read", {}, "Reading the log"));
		emit(thinking("Checking the log.\nComparing the two loaders.\n", true));
		emit(toolEnd("read-1", "read", RESULT));
		emit(toolEnd("bash-1", "bash", RESULT));
		emit({ type: "message_end", message: assistant("stop") });

		expect(shown(activity)).toEqual([
			undefined,
			"Reading the config",
			"Running the tests",
			"Reading the log",
			"Comparing the two loaders",
			undefined,
		]);
	});

	it("names the advisor review over the last intent while the run waits on it, then the intent again", () => {
		vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const activity = vi.spyOn(runStatus, "setRunActivity").mockImplementation(() => {});
		const { emit } = subscribedController();

		emit(AGENT_START);
		emit(toolStart("edit-1", "edit", {}, "Fixing the parser"));
		emit({ type: "advisor_catchup_start", advisors: ["Reviewer"] });
		emit({ type: "advisor_catchup_end" });
		emit(agentEnd([assistant("stop")]));

		expect(shown(activity)).toEqual([
			undefined,
			"Fixing the parser",
			"Waiting for review by advisor Reviewer",
			"Fixing the parser",
			undefined,
		]);
	});

	it("follows the main session's calls, not a focused subagent's", async () => {
		vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const activity = vi.spyOn(runStatus, "setRunActivity").mockImplementation(() => {});
		const { ctx, controller, emit } = subscribedController({ focused: true });
		ctx.unsubscribe?.();

		emit(AGENT_START);
		emit(toolStart("main-1", "bash", {}, "Building the binary"));
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(toolStart("sub-1", "read", {}, "Reading the subagent's notes"));

		expect(shown(activity).at(-1)).toBe("Building the binary");
	});
});

describe("EventController settle with a queued compaction", () => {
	it.each([
		["runs it when the run yields", assistant("stop"), true],
		["hands it back when the user stopped the run", assistant("aborted", USER_INTERRUPT_LABEL), false],
	])("%s", async (_name, last, runs) => {
		const ctx = createInteractiveModeContext();
		const runYieldCompaction = vi.fn();
		const restoreCompactionQueueToEditor = vi.fn();
		Object.assign(ctx, {
			yieldCompaction: { text: "/compact", sessionId: "session", leafId: null },
			runYieldCompaction,
			restoreCompactionQueueToEditor,
		});
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(agentEnd([last]));
		expect(runYieldCompaction).toHaveBeenCalledTimes(runs ? 1 : 0);
		expect(restoreCompactionQueueToEditor).toHaveBeenCalledTimes(runs ? 0 : 1);
	});
});

describe("EventController reconcileMainRun and resetMainRun", () => {
	const compactionStart = {
		type: "auto_compaction_start",
		reason: "threshold",
		action: "context-full",
	} as AgentSessionEvent;

	it("preserves terminal progress during active auto-compaction when settling or already idle, and clears it on isCompacting: false", () => {
		const { ctx, controller, emit } = subscribedController();
		cfgTerminalShowProgress.set(ctx.settings, true);
		const progress = vi.spyOn(ctx, "setTerminalProgress");

		emit(AGENT_START);
		emit(compactionStart);
		expect(progress).toHaveBeenLastCalledWith(true);

		// Settling an open run with isCompacting: true keeps terminal progress active.
		controller.reconcileMainRun(false, { isCompacting: true });
		expect(progress).not.toHaveBeenLastCalledWith(false);

		// Reconciling again while already idle with isCompacting: true still preserves progress.
		controller.reconcileMainRun(false, { isCompacting: true });
		expect(progress).not.toHaveBeenLastCalledWith(false);

		// Explicitly reporting isCompacting: false turns terminal progress off.
		controller.reconcileMainRun(false, { isCompacting: false });
		expect(progress).toHaveBeenLastCalledWith(false);
	});

	it("leaves #mainCompacting untouched when reconcileMainRun(false) omits isCompacting while main is idle", () => {
		const { ctx, controller, emit } = subscribedController();
		cfgTerminalShowProgress.set(ctx.settings, true);
		const progress = vi.spyOn(ctx, "setTerminalProgress");

		emit(compactionStart);
		expect(progress).toHaveBeenLastCalledWith(true);

		// Simulates a failed /join rollback before replica activation or an older host omitting flags.
		controller.reconcileMainRun(false);
		expect(progress).toHaveBeenCalledTimes(1);
		expect(progress).toHaveBeenLastCalledWith(true);
	});

	it("resetMainRun clears compaction progress, resets status to idle, and fences out queued agent_end", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { ctx, controller, emit, settled } = subscribedController();
		cfgTerminalShowProgress.set(ctx.settings, true);
		const progress = vi.spyOn(ctx, "setTerminalProgress");

		emit(AGENT_START);
		emit(compactionStart);
		emit(agentEnd([assistant("error", "boom")]));
		// Leave room before the queued agent_end settlement runs on the dispatch chain.
		controller.resetMainRun();
		expect(report).toHaveBeenLastCalledWith({ state: "idle" });
		expect(progress).toHaveBeenLastCalledWith(false);

		await settled();
		expect(report).toHaveBeenLastCalledWith({ state: "idle" });
	});

	it("resetMainRun preserves a focused running subagent's working status and clears held main status", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { ctx, controller, emit, settled } = subscribedController({ focused: true });
		ctx.unsubscribe?.();
		await controller.handleEvent(AGENT_START);

		// Main finishes with an error while a focused subagent is running: heldMainStatus captures error.
		emit(AGENT_START);
		emit(agentEnd([assistant("error", "boom")]));
		await settled();
		expect(report).toHaveBeenLastCalledWith({ state: "working" });

		report.mockClear();
		controller.resetMainRun();
		expect(report).not.toHaveBeenCalled();

		// Leaving the focused subagent must publish idle, not the cleared stale heldMainStatus.
		controller.retargetView(ctx.session, false);
		expect(report).toHaveBeenLastCalledWith({ state: "idle" });
	});

	it("turns progress on for a snapshot reporting compaction the guest never saw start", () => {
		const { ctx, controller } = subscribedController();
		cfgTerminalShowProgress.set(ctx.settings, true);
		const progress = vi.spyOn(ctx, "setTerminalProgress");

		// Joined during the host's idle auto-compaction: no auto_compaction_start was mirrored.
		controller.reconcileMainRun(false, { isCompacting: true });
		expect(progress).toHaveBeenLastCalledWith(true);

		controller.reconcileMainRun(false, { isCompacting: false });
		expect(progress).toHaveBeenLastCalledWith(false);
	});

	it("keeps a settled snapshot's row cleanup behind an older retry start still queued", async () => {
		const { ctx, controller, emit, settled } = subscribedController();
		const blocker = Promise.withResolvers<void>();
		const blocked = controller.runSerialized(() => blocker.promise);

		emit(AGENT_START);
		emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "rate limit" });
		// The host's settled snapshot arrives while the mirrored start still waits its turn.
		const reconciled = controller.reconcileHostViewActivity(true, { isRetrying: false, isCompacting: false });
		blocker.resolve();
		await blocked;
		await reconciled;
		await settled();

		expect(ctx.working).not.toBe("retry");
	});

	it("reconcileMainRun(false, { isRetrying: false }) clears #mainRetryPending after a missed auto_retry_end", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const { controller, emit, settled } = subscribedController();

		emit(AGENT_START);
		emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "rate limit" });
		controller.reconcileMainRun(false, { isRetrying: false });
		await settled();

		emit(AGENT_START);
		emit(agentEnd([assistant("error", "boom")]));
		await settled();
		expect(report).toHaveBeenLastCalledWith({ state: "error", msg: "boom" });
	});
});
