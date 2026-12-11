import { afterAll, describe, expect, it, vi } from "bun:test";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { BUILTIN_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { createRoot } from "@oh-my-pi/pi-tui";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Composer } from "../../src/ui/composer";
import { tuiSlash } from "../helpers/codingagen-29";
import { key, sendKey } from "../ui/composer/harness";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function forkComposer() {
	return createRoot(() => {
		const submitted: string[] = [];
		const composer = new Composer({
			autocomplete: new CombinedAutocompleteProvider([...BUILTIN_SLASH_COMMANDS], process.cwd()),
			onSubmit: text => submitted.push(text.trim()),
		});
		/** Type `text` one key at a time, or press a key by raw sequence (`\r`, `\t`). */
		const press = (text: string) => {
			for (const ch of text === "\r" || text === "\t" ? [text] : text)
				sendKey(composer.node, composer.field, key(ch));
		};
		return { composer, submitted, press };
	});
}

/** Let the provider's pending suggestion requests answer. */
async function settleCompletions(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

const harness = () => tuiSlash({ handleForkCommand: vi.fn(async (_placement?: "pane" | "window") => undefined) });

describe("/fork slash command", () => {
	it("submits bare /fork on Enter after a typed trailing space", async () => {
		const editor = forkComposer();
		editor.press("/fork ");
		await settleCompletions();
		editor.press("\r");
		expect(editor.submitted).toEqual(["/fork"]);
	});

	it("submits bare /fork on Enter after Tab accepts the command name", async () => {
		const editor = forkComposer();
		editor.press("/fork");
		await settleCompletions();
		expect(editor.composer.completing()).toBe(true);
		editor.press("\t");
		expect(editor.composer.text()).toBe("/fork ");
		// Accepting a command name chains an argument-completion request; let it settle.
		await settleCompletions();
		editor.press("\r");
		expect(editor.submitted).toEqual(["/fork"]);
	});

	it("completes a partial placement prefix to the window placement with Tab", async () => {
		const editor = forkComposer();
		editor.press("/fork w");
		// Tab asks for the argument's completions; the popup lists the matching placement.
		editor.press("\t");
		await settleCompletions();
		expect(editor.composer.completing()).toBe(true);
		expect(editor.composer.text()).toBe("/fork w");
		editor.press("\t");
		expect(editor.composer.text()).toBe("/fork window ");
	});

	it.each([
		["", undefined],
		[" pane", "pane"],
		[" window", "window"],
		[" tab", "window"],
	] as const)("routes /fork%s to placement %p", async (argument, placement) => {
		const h = harness();
		expect(await h.run(`/fork${argument}`)).toBe(true);
		// Bare /fork stays on the in-process fork path.
		expect(h.handleForkCommand.mock.calls).toEqual([placement ? [placement] : []]);
	});

	it("consumes invalid placement without submitting it as a prompt", async () => {
		const h = harness();
		expect(await h.run("/fork pane extra")).toBe(true);
		expect(h.handleForkCommand).not.toHaveBeenCalled();
		expect(h.showError).toHaveBeenCalledTimes(1);
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});
});
