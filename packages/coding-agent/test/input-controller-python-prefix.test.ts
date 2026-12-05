import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, submitDraft } from "./helpers/tcodingagen16";

async function submit(text: string) {
	const onInput = vi.fn();
	const handlePythonCommand = vi.fn(async (_code: string, _isExcluded: boolean) => {});
	const t = createInputContext({ ctx: { onInputCallback: onInput, handlePythonCommand, handleBashCommand: vi.fn() } });
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	submitDraft(t.editor, text);
	await controller.waitForSubmissionDispatches();
	return { ...t, onInput, handlePythonCommand };
}

const TRANSCRIPT =
	"$ cd ~/project && sudo ./build-and-push.sh o5.7 2>&1 | tail -4\n |\n in: 282  out: 152  cache 344K  t: 3.3s\n is this command stuck in limbo";

describe("InputController Python prompt prefix", () => {
	it.each(["$HOME is home", TRANSCRIPT, "?", "?? why did this change?"])(
		"submits %j (shell-variable prose, a pasted shell transcript, bare `?`) as a normal prompt",
		async text => {
			const t = await submit(text);
			const submission = {
				text,
				richText: [text],
				images: undefined,
				imageLinks: undefined,
				streamingBehavior: "steer",
			};
			expect(t.fn.startPendingSubmission).toHaveBeenCalledWith(submission, { clearEditor: false });
			expect(t.onInput.mock.calls).toEqual([[expect.objectContaining(submission)]]);
			expect(t.handlePythonCommand).not.toHaveBeenCalled();
			expect(t.fn.handleBtwCommand).not.toHaveBeenCalled();
		},
	);

	it.each([
		["$ print(1)", false],
		["$$ print(1)", true],
	])("keeps space-separated Python shortcut %p available", async (text, excluded) => {
		const t = await submit(text);
		expect(t.handlePythonCommand).toHaveBeenCalledWith("print(1)", excluded);
		expect(t.addToHistory).toHaveBeenCalledTimes(1);
		expect(t.addToHistory).toHaveBeenCalledWith(text, undefined);
		expect(t.onInput).not.toHaveBeenCalled();
	});

	it("runs a `?` draft as the /btw side question it stands for", async () => {
		const t = await submit("? what does this do");
		expect(t.fn.handleBtwCommand.mock.calls.map(call => call[0])).toEqual(["what does this do"]);
		expect(t.handlePythonCommand).not.toHaveBeenCalled();
		expect(t.onInput).not.toHaveBeenCalled();
	});
});
