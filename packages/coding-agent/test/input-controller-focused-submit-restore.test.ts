/**
 * Regression: when a submission with images is delivered to a focused subagent
 * (`#submitToFocusedSession`) and `viewSession.prompt` rejects, the controller
 * must restore both `text` AND `pendingImages` / `pendingImageLinks`; only the
 * text used to come back, so the pasted image vanished on retry.
 */
import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, pngImage, submitDraft } from "./helpers/tcodingagen16";

describe("InputController focused submit restore-on-error", () => {
	it.each([
		["look at this [Image #1]", 'look at this <IMG id="1" path="local://draft.png"/>', "local://draft.png"],
		["[Image #1]", '<IMG id="1"/>', undefined],
	])("restores %p and its pending image when the focused prompt rejects", async (text, expected, link) => {
		const image = pngImage("aW1hZ2U=");
		const prompt = vi.fn(async () => {
			throw new Error("focused dispatch rejected");
		});
		const viewSession = { isStreaming: true, queuedMessageCount: 0, prompt, abort: vi.fn() };
		const t = createInputContext({ ctx: { viewSession, focusedAgentId: "Worker" }, session: { isStreaming: true } });
		t.editor.pendingImages.push(image);
		t.editor.pendingImageLinks.push(link);
		const controller = new InputController(t.ctx);
		controller.setupEditorSubmitHandler();
		// Enter took the text; the images stay for the submit handler.
		submitDraft(t.editor, text);
		await controller.waitForSubmissionDispatches();

		expect(prompt).toHaveBeenCalledTimes(1);
		expect(t.ctx.showError).toHaveBeenCalledWith("focused dispatch rejected");
		expect(t.editor.expandedText()).toBe(expected);
		expect(t.editor.pendingImages).toEqual([image]);
		expect(t.editor.pendingImageLinks).toEqual([link]);
	});
});
