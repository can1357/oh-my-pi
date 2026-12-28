import { describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { vocalizer } from "@oh-my-pi/pi-coding-agent/tts/vocalizer";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, toolStart, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

function createContext() {
	const setWorkingMessage = vi.fn();
	const sessionState = { isAborting: false };
	const ctx = createInteractiveModeContext({
		setWorkingMessage,
		session: {
			get isAborting() {
				return sessionState.isAborting;
			},
		},
	});
	return { controller: new EventController(ctx), setWorkingMessage, sessionState };
}

describe("EventController aborted-turn working messages", () => {
	it("preserves playback across internal continuations and clears it for a user message", async () => {
		const { controller } = createContext();
		const clear = vi.spyOn(vocalizer, "clear").mockImplementation(() => {});

		await controller.handleEvent(AGENT_START);
		await controller.handleEvent({ type: "turn_start" });
		expect(clear).not.toHaveBeenCalled();

		await controller.handleEvent({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "new prompt" }], attribution: "user", timestamp: 0 },
		});
		expect(clear).toHaveBeenCalledTimes(1);
	});

	it("suppresses intent-driven working-message updates while aborting and resumes once it clears", async () => {
		const { controller, setWorkingMessage, sessionState } = createContext();
		await controller.handleEvent(AGENT_START);
		setWorkingMessage.mockClear();
		sessionState.isAborting = true;
		await controller.handleEvent(toolStart("late-call", "grep", {}, "Reticulating splines"));
		expect(setWorkingMessage).not.toHaveBeenCalled();

		sessionState.isAborting = false;
		await controller.handleEvent(toolStart("call-2", "grep", {}, "Editing module"));
		expect(setWorkingMessage).toHaveBeenCalledTimes(1);
		expect(setWorkingMessage.mock.calls[0]?.[0]).toContain("Editing module");
	});
});
