/**
 * A paste that opens with a command sigil must not run on a single Enter: markdown copied from a
 * web page opens with an image (`![alt](url)`), whose `!` would hand every pasted line to the shell.
 */
import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext } from "./helpers/tcodingagen16";

const PAGE = "![avatar](https://example.com/a.png)\nrm -rf build\necho done";

function setup() {
	const onInputCallback = vi.fn((_input: { text: string }) => {});
	const handleBashCommand = vi.fn(async (_command: string, _isExcluded?: boolean) => {});
	const handlePythonCommand = vi.fn(async (_code: string, _isExcluded?: boolean) => {});
	const t = createInputContext({ ctx: { onInputCallback, handleBashCommand, handlePythonCommand } });
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	const enter = async () => {
		t.press("enter");
		await controller.waitForSubmissionDispatches();
	};
	return { ...t, onInputCallback, handleBashCommand, handlePythonCommand, enter };
}

describe("a pasted draft opening with a command sigil", () => {
	it("runs multi-line `!` text only on a second Enter, giving the draft back in between", async () => {
		const t = setup();
		t.paste(PAGE);
		await t.enter();
		expect(t.handleBashCommand).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe(PAGE);
		expect(t.fn.showWarning.mock.calls.at(-1)?.[0]).toStartWith(
			"Press Enter again to run these 3 lines in the shell",
		);

		await t.enter();
		expect(t.handleBashCommand.mock.calls).toEqual([[PAGE.slice(1), false]]);
	});

	it("holds multi-line `$` Python the same way", async () => {
		const t = setup();
		t.paste("$ import os\nos.remove('notes.txt')");
		await t.enter();
		expect(t.handlePythonCommand).not.toHaveBeenCalled();
		expect(t.fn.showWarning.mock.calls.at(-1)?.[0]).toStartWith("Press Enter again to run these 2 lines as Python");

		await t.enter();
		expect(t.handlePythonCommand.mock.calls).toEqual([["import os\nos.remove('notes.txt')", false]]);
	});

	it("sends a paste collapsed into a chip as a message, though its content opens with `!`", async () => {
		const t = setup();
		const page = [PAGE, ...Array.from({ length: 10 }, (_, i) => `reply ${i + 1}`)].join("\n");
		t.paste(page);
		expect(t.editor.text()).not.toStartWith("!");
		await t.enter();
		expect(t.handleBashCommand).not.toHaveBeenCalled();
		expect(t.onInputCallback.mock.calls.map(([input]) => input.text)).toEqual([page]);
	});

	it("leaves a one-line `!` command running on the first Enter", async () => {
		const t = setup();
		t.editor.setText("!ls -la");
		await t.enter();
		expect(t.handleBashCommand.mock.calls).toEqual([["ls -la", false]]);
		expect(t.fn.showWarning).not.toHaveBeenCalled();
	});
});
