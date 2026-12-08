/** The run status `EventController` publishes (title separator + OSC 7501): the main session's run, what a settled turn leaves behind. */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, agentEnd, assistantMessage, sessionEvents, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});

const assistant = (stopReason: "stop" | "error" | "aborted", errorMessage?: string) =>
	assistantMessage(undefined, { stopReason, errorMessage });

/** A controller subscribed to a main session whose events `emit` delivers; `runActive` is the session's open run. */
function subscribedController(options: { focused?: boolean } = {}) {
	const events = sessionEvents();
	const state = { runActive: false };
	const ctx = createInteractiveModeContext({
		session: {
			subscribe: events.subscribe,
			subscribeRunState: events.subscribeRunState,
			get isRunActive() {
				return state.runActive;
			},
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
