/**
 * A collapsed paste whose content opens with a command sigil (Markdown's `![alt](url)`) is pasted
 * text, not a typed command: the composer showed no shell mode, so Enter must not run its lines.
 */
import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext } from "./helpers/tcodingagen16";

const PAGE = [
	"![avatar](https://example.com/a.png)",
	"rm -rf build",
	...Array.from({ length: 10 }, (_, i) => `reply ${i + 1}`),
].join("\n");

function setup() {
	const onInputCallback = vi.fn((_input: { text: string }) => {});
	const handleBashCommand = vi.fn(async (_command: string, _isExcluded?: boolean) => {});
	const t = createInputContext({ ctx: { onInputCallback, handleBashCommand } });
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	const enter = async () => {
		t.press("enter");
		await controller.waitForSubmissionDispatches();
	};
	return { ...t, onInputCallback, handleBashCommand, enter };
}

describe("a collapsed paste opening with `!`", () => {
	it("is sent as a message", async () => {
		const t = setup();
		t.paste(PAGE);
		await t.enter();
		expect(t.handleBashCommand).not.toHaveBeenCalled();
		expect(t.onInputCallback.mock.calls.map(([input]) => input.text)).toEqual([PAGE]);
	});

	it("still runs as a command behind a typed `!`", async () => {
		const t = setup();
		t.editor.setText("!");
		t.paste(PAGE);
		await t.enter();
		expect(t.handleBashCommand).toHaveBeenCalledTimes(1);
		expect(t.onInputCallback).not.toHaveBeenCalled();
	});
});
