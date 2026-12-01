/** The run status `EventController` publishes (title separator + OSC 7501): what a settled turn leaves behind. */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, agentEnd, assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});

const assistant = (stopReason: "stop" | "error" | "aborted", errorMessage?: string) =>
	assistantMessage(undefined, { stopReason, errorMessage });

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
		const controller = new EventController(createInteractiveModeContext());
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(agentEnd(messages));
		expect(report).toHaveBeenLastCalledWith(expected);
	});

	it("reports idle, not error, for a failure an auto-retry is about to start over", async () => {
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const controller = new EventController(createInteractiveModeContext());
		await controller.handleEvent({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 100,
			errorMessage: "overloaded",
		});
		await controller.handleEvent(agentEnd([assistant("error", "overloaded")]));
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
