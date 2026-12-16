import { beforeEach, describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, agentEnd, agentPause, assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});

/** Main session's run state and the viewed session's streaming state are flags the tests drive. */
function createContext(options: { viewSessionIsMain?: boolean } = {}) {
	const state = { mainRunActive: false, viewIsStreaming: false };
	const ctx = createInteractiveModeContext({
		session: {
			get isRunActive() {
				return state.mainRunActive;
			},
			get isStreaming() {
				return state.viewIsStreaming;
			},
		},
		// No override: the helper's `viewSession` getter returns the main session.
		viewSession: options.viewSessionIsMain
			? undefined
			: {
					isCompacting: false,
					getLastAssistantMessage: () => undefined,
					get isStreaming() {
						return state.viewIsStreaming;
					},
				},
	});
	return { ctx, state, controller: new EventController(ctx) };
}

const DONE_END = agentEnd([assistantMessage([{ type: "text", text: "result" }])]);

describe("EventController agent_end teardown", () => {
	it("takes the working row down on the live turn's own final agent_end", async () => {
		const { ctx, controller } = createContext();
		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");
		await controller.handleEvent(agentEnd());
		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBeUndefined();
	});

	it("releases the worker's working row when a focused worker ends while the main session's run goes on", async () => {
		const { ctx, state, controller } = createContext();
		state.viewIsStreaming = true;
		await controller.handleEvent(AGENT_START);

		state.mainRunActive = true;
		state.viewIsStreaming = false;
		await controller.handleEvent(agentEnd());

		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBeUndefined();
		expect(terminalSession.notifyTerminal).not.toHaveBeenCalled();
	});

	it("still tears the ended run down when the next run opened on the viewed main session before its agent_end was handled", async () => {
		const { ctx, state, controller } = createContext({ viewSessionIsMain: true });
		state.mainRunActive = true;
		state.viewIsStreaming = true;
		await controller.handleEvent(AGENT_START);

		// Run 1 closed and run 2 opened before the serialized chain delivers run 1's end.
		await controller.handleEvent(DONE_END);
		expect(ctx.flushPendingModelSwitch).toHaveBeenCalled();
		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBeUndefined();
		expect(terminalSession.notifyTerminal).toHaveBeenCalled();

		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");
	});

	it("flushes queued command panels at a pause", async () => {
		const { ctx, controller } = createContext();
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(agentPause(true));
		expect(ctx.flushPendingModelSwitch).toHaveBeenCalled();
		expect(ctx.flushPendingCommandOutput).toHaveBeenCalled();
	});
});
