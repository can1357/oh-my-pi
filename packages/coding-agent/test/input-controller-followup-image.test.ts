/**
 * Regression: queuing a follow-up message (Ctrl+Enter / `app.message.followUp`)
 * with a pending clipboard-pasted image must forward the image to
 * `session.prompt`; `handleFollowUp` once ignored `pendingImages`.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, draftParts, gate, pngImage } from "./helpers/tcodingagen16";

const image = pngImage("aW1hZ2U=");

function followUp(isStreaming: boolean, text: string, images: ImageContent[] = [image], links?: string[]) {
	const handleGoalModeCommand = vi.fn(async (_prompt?: string, _input?: unknown) => true);
	const t = createInputContext({
		ctx: { loopModeEnabled: false, goalModeEnabled: false, handleGoalModeCommand },
		session: { isStreaming },
	});
	t.editor.pendingImages.push(...images);
	t.editor.pendingImageLinks.push(...(links ?? images.map(() => undefined)));
	t.editor.setRichText(draftParts(t.editor, text));
	const controller = new InputController(t.ctx);
	return { ...t, handleGoalModeCommand, run: () => controller.handleFollowUp() };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("InputController.handleFollowUp image forwarding", () => {
	it.each([
		[true, "[Image #1] look at this", '<IMG id="1"/> look at this', [image], "followUp"],
		[true, "[Image #1]", '<IMG id="1"/>', [image], "followUp"],
		[false, "[Image #1] describe it", '<IMG id="1"/> describe it', [image], undefined],
		[true, "just text", "just text", [], "followUp"],
	] as const)(
		"forwards pending images (streaming=%p, %p) and clears them",
		async (streaming, text, expected, images, behavior) => {
			const t = followUp(streaming, text, [...images]);
			await t.run();
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			const [sent, options] = t.session.prompt.mock.calls[0]!;
			expect(sent).toBe(expected);
			expect(options?.images).toEqual(images.length ? [...images] : undefined);
			expect(options?.streamingBehavior).toBe(behavior);
			// Consumed so the next message does not resend it.
			expect(t.editor.pendingImages).toEqual([]);
			expect(t.editor.pendingImageLinks).toEqual([]);
		},
	);

	it.each([
		[true, "[Image #1] look at this", '<IMG id="1" path="local://draft.png"/> look at this', ["local://draft.png"]],
		[false, "[Image #1]", '<IMG id="1"/>', [undefined]],
	] as const)(
		"restores text and pending images when dispatch rejects (streaming=%p)",
		async (streaming, text, expected, links) => {
			const t = followUp(
				streaming,
				text,
				[image],
				links.map(link => link as string),
			);
			t.session.prompt.mockRejectedValueOnce(new Error("queue rejected"));
			await t.run();
			expect(t.ctx.showError).toHaveBeenCalledWith("queue rejected");
			expect(t.editor.expandedText()).toBe(expected);
			expect(t.editor.pendingImages).toEqual([image]);
			expect(t.editor.pendingImageLinks).toEqual([...links]);
		},
	);

	it("forwards follow-up mode attachments before the command clears the draft", async () => {
		const t = followUp(false, "/goal set Ship the release [Image #1]", [image], ["local://draft.png"]);
		await t.run();
		expect(t.handleGoalModeCommand).toHaveBeenCalledWith(
			'set Ship the release <IMG id="1" path="local://draft.png"/>',
			{
				images: [image],
				imageLinks: ["local://draft.png"],
				richText: ["set Ship the release ", { type: "image", n: 1, link: "local://draft.png" }],
			},
		);
		expect(t.editor.pendingImages).toEqual([]);
		expect(t.editor.pendingImageLinks).toEqual([]);
	});

	it("restores a failed Ctrl+Enter mode command alongside a newer draft, reporting the error exactly once", async () => {
		const t = followUp(false, "/goal set Ship the release [Image #1]", [image], ["local://draft.png"]);
		const g = gate();
		t.handleGoalModeCommand.mockImplementationOnce(async () => {
			await g.hold();
			throw new Error("goal setup failed");
		});
		const submitting = t.run();
		await g.entered;
		// Typed after the draft detached but before the command settles; the failure merges with it.
		t.editor.setText("later draft");
		g.release();
		await submitting;

		expect(t.handleGoalModeCommand).toHaveBeenCalledTimes(1);
		expect(t.fn.showError.mock.calls).toEqual([["goal setup failed"]]);
		expect(t.editor.expandedText()).toBe(
			'/goal set Ship the release <IMG id="1" path="local://draft.png"/>\n\nlater draft',
		);
		expect(t.editor.pendingImages).toEqual([image]);
		expect(t.editor.pendingImageLinks).toEqual(["local://draft.png"]);
	});

	it("queues nothing for only whitespace and keeps it, but queues a pasted block alone", async () => {
		const blank = followUp(true, " \n ", []);
		await blank.run();
		expect(blank.session.prompt).not.toHaveBeenCalled();
		expect(blank.editor.text()).toBe(" \n ");

		const blankBlock = followUp(true, "", []);
		blankBlock.editor.insertTextAttachment("\n".repeat(12));
		await blankBlock.run();
		expect(blankBlock.session.prompt).not.toHaveBeenCalled();
		expect(blankBlock.editor.chipRanges()).toHaveLength(1);

		const block = followUp(true, "", []);
		block.editor.insertTextAttachment("line one\nline two");
		await block.run();
		expect(block.session.prompt.mock.calls.map(call => call[0])).toEqual(["line one\nline two"]);
	});
});
