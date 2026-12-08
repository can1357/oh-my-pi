import { describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { PROPOSE_COMMAND_NAME } from "@oh-my-pi/pi-coding-agent/tools/details/resolve";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { sessionEvents, toolEnd, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

const PLAN_DETAILS = { planFilePath: "local://demo-plan.md", title: "demo", planExists: true };
const content = [{ type: "text", text: "Plan ready for approval." }];

/** A completed `propose <slug>` bash command: its tool-command record carries the approval payload. */
const proposeCommandEnd = (exitCode: number) =>
	toolEnd("propose-1", "bash", {
		content,
		details: {
			toolCommands: [
				{ tool: PROPOSE_COMMAND_NAME, mode: "execute", exitCode, args: { title: "demo" }, inner: PLAN_DETAILS },
			],
		},
	});

function fixture() {
	const events = sessionEvents();
	const executionTurn = Promise.withResolvers<void>();
	const handlePlanApproval = vi.fn((_details: unknown) => executionTurn.promise);
	const ctx = createInteractiveModeContext({
		session: { subscribe: events.subscribe },
		handlePlanApproval,
	});
	const controller = new EventController(ctx);
	controller.subscribeToAgent();
	/** Emit `event` from the session and wait until the controller has handled it. */
	const dispatch = async (event: AgentSessionEvent) => {
		events.emit(event);
		await controller.runSerialized(async () => {});
	};
	return { controller, handlePlanApproval, executionTurn, dispatch };
}

describe("EventController plan-approval dispatch", () => {
	it("keeps dispatching session events while the approved plan's execution turn runs (issue #7684)", async () => {
		// The approval awaits the whole execution run; awaited inside the serialized dispatch
		// chain it froze every later event. A regression deadlocks `dispatch` → test timeout.
		const { controller, handlePlanApproval, executionTurn, dispatch } = fixture();
		const handleEventSpy = vi.spyOn(controller, "handleEvent");

		await dispatch(proposeCommandEnd(0));
		expect(handlePlanApproval).toHaveBeenCalledTimes(1);
		await dispatch({ type: "turn_start" });
		expect(handleEventSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "turn_start" }));
		executionTurn.resolve();
	});

	it("opens the overlay for a direct propose result but not for a failed propose command", async () => {
		const { controller, handlePlanApproval } = fixture();
		await controller.handleEvent(proposeCommandEnd(1));
		expect(handlePlanApproval).not.toHaveBeenCalled();

		await controller.handleEvent(toolEnd("propose-2", PROPOSE_COMMAND_NAME, { content, details: PLAN_DETAILS }));
		expect(handlePlanApproval).toHaveBeenCalledTimes(1);
		expect(handlePlanApproval).toHaveBeenCalledWith(PLAN_DETAILS);
	});
});
