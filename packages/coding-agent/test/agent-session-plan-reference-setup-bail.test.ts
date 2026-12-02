/**
 * Regression test for issue #4094: the approved-plan reference is marked sent only once a prompt reaches
 * `agent.prompt`. A prompt that bails or throws during setup leaves it unsent, so the retry re-injects the
 * plan; a delivered prompt sends it exactly once.
 */
import { describe, expect, it, vi } from "bun:test";
import { convertToLlm, USER_INTERRUPT_LABEL } from "../src/session/messages";
import * as fileMentions from "../src/utils/file-mentions";
import { messageTexts, useSessionHarness, writeLocalUrl } from "./helpers/agent-session-8";

describe("AgentSession plan-reference delivery tracking (issue #4094)", () => {
	const harness = useSessionHarness();
	const planUrl = "local://approved-plan.md";

	function setup() {
		const { session, sessionManager, mock } = harness.create({
			settings: { "todo.enabled": false, "todo.reminders": false },
			agent: { convertToLlm },
			mock: { handler: () => ({ content: ["done"] }) },
		});
		writeLocalUrl(sessionManager, planUrl, "# Approved Plan\n\nPLAN-MARKER\n");
		session.setPlanReferencePath(planUrl);
		/** Plan references in each model request so far. */
		const planCounts = () =>
			mock.calls.map(
				call =>
					messageTexts(call.context.messages).filter(
						text => text.includes("## Existing Plan") && text.includes(planUrl),
					).length,
			);
		return { session, planCounts };
	}

	it("re-injects the approved plan on retry when a @-mention read throws mid-setup", async () => {
		const { session, planCounts } = setup();
		const readSpy = vi
			.spyOn(fileMentions, "generateFileMentionMessages")
			.mockRejectedValue(new Error("EACCES: permission denied"));
		await expect(session.prompt("review @notes.md and continue")).rejects.toThrow();
		expect(planCounts()).toEqual([]);
		readSpy.mockRestore();

		await session.prompt("continue the approved plan");
		expect(planCounts()).toEqual([1]);
	});

	it("re-injects the approved plan on retry when the prompt is aborted mid-setup", async () => {
		const { session, planCounts } = setup();
		// Esc during the @-mention read bumps the prompt generation, so setup bails before `agent.prompt`.
		let abortDone: Promise<void> = Promise.resolve();
		const readSpy = vi.spyOn(fileMentions, "generateFileMentionMessages").mockImplementation(async () => {
			abortDone = session.abort({ reason: USER_INTERRUPT_LABEL });
			return [];
		});
		await session.prompt("review @notes.md and continue");
		await abortDone;
		expect(planCounts()).toEqual([]);
		readSpy.mockRestore();

		await session.prompt("continue the approved plan");
		expect(planCounts()).toEqual([1]);
	});

	it("delivers the approved plan exactly once when setup succeeds", async () => {
		const { session, planCounts } = setup();
		await session.prompt("start executing the approved plan");
		// The turn-1 copy stays in history; the second request must not add another.
		await session.prompt("keep going");
		expect(planCounts()).toEqual([1, 1]);
	});
});
