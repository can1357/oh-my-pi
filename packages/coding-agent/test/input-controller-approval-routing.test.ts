/**
 * A tool approval waiting in the main session keeps the composer mounted. Its
 * submissions steer that session, denying pending approvals by default or
 * leaving them open in opt-in queue mode. When viewing a subagent, the message
 * must still reach the main session instead of the focused child.
 */
import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, submitDraft } from "./helpers/tcodingagen16";

describe("approval composer routing from a focused view", () => {
	it("steers the main session while its approval owns the composer, else the focused agent", async () => {
		for (const approvalOwnsComposer of [true, false]) {
			const focusedPrompt = vi.fn(async () => true);
			const viewSession = { isStreaming: true, queuedMessageCount: 0, prompt: focusedPrompt, abort: vi.fn() };
			const t = createInputContext({
				ctx: { viewSession, focusedAgentId: "Worker", approvalOwnsComposer },
				session: { isStreaming: true },
			});
			const controller = new InputController(t.ctx);
			controller.setupEditorSubmitHandler();
			submitDraft(t.editor, "keep the build dir");
			await controller.waitForSubmissionDispatches();

			expect(t.session.prompt).toHaveBeenCalledTimes(approvalOwnsComposer ? 1 : 0);
			expect(focusedPrompt).toHaveBeenCalledTimes(approvalOwnsComposer ? 0 : 1);
		}
	});
});
