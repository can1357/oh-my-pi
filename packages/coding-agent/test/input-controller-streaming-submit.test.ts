import { describe, expect, it } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, pngImage, submitDraft } from "./helpers/tcodingagen16";

const image = pngImage("aW1hZ2U=");

/** A streaming session with an image-only draft; the composer stages the chip, which expands to `[Image #1]`. */
async function submit(text: string, hasInterruptibleInput: boolean, reject = false) {
	const t = createInputContext({ session: { isStreaming: true, hasInterruptibleInput } });
	t.editor.pendingImages.push(image);
	t.editor.pendingImageLinks.push("local://draft.png");
	if (reject) t.session.prompt.mockRejectedValueOnce(new Error("queue rejected"));
	new InputController(t.ctx).setupEditorSubmitHandler();
	await submitDraft(t.editor, text);
	return t;
}

describe("InputController submit while streaming", () => {
	it.each([false, true])("queues an image-only steer instead of aborting (queued input: %p)", async interruptible => {
		const t = await submit("[Image #1]", interruptible);
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledWith("[Image #1]", {
			streamingBehavior: "steer",
			images: [image],
			richText: [{ type: "image", n: 1, link: "local://draft.png" }],
			onPromptAdmitted: expect.any(Function),
		});
		expect(t.editor.pendingImages).toEqual([]);
		expect(t.editor.pendingImageLinks).toEqual([]);
		expect(t.ctx.updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
	});

	it("restores an image-only steer when streaming dispatch rejects", async () => {
		const t = await submit("[Image #1]", false, true);
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.ctx.showError).toHaveBeenCalledWith("queue rejected");
		expect(t.editor.expandedText()).toBe(`<IMG id="1" path="local://draft.png"/>`);
		expect(t.editor.pendingImages).toEqual([image]);
		expect(t.editor.pendingImageLinks).toEqual(["local://draft.png"]);
	});

	it("drops a pending image whose marker was deleted and aborts as an empty submit", async () => {
		const t = await submit("", true);
		expect(t.session.prompt).not.toHaveBeenCalled();
		// An empty Enter interrupts the streaming turn to deliver the queued input.
		expect(t.session.abort).toHaveBeenCalledWith(expect.objectContaining({ deliverQueuedMessages: true }));
		expect(t.editor.pendingImages).toEqual([]);
	});
});
