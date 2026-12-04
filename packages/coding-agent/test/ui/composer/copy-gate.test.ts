import { describe, expect, test } from "bun:test";
import { shouldCopyVimWrite } from "../../../src/ui/composer/vim-editor";

const noSettings = { yankToClipboard: false, deleteToClipboard: false };
const yankOnly = { yankToClipboard: true, deleteToClipboard: false };
const deleteOnly = { yankToClipboard: false, deleteToClipboard: true };

describe("shouldCopyVimWrite", () => {
	test("an unnamed delete copies only when the delete setting is on", () => {
		expect(shouldCopyVimWrite("delete", undefined, deleteOnly)).toBe(true);
		expect(shouldCopyVimWrite("delete", undefined, yankOnly)).toBe(false);
		expect(shouldCopyVimWrite("delete", undefined, noSettings)).toBe(false);
	});

	test("a yank copies only when the yank setting is on", () => {
		expect(shouldCopyVimWrite("yank", undefined, yankOnly)).toBe(true);
		expect(shouldCopyVimWrite("yank", undefined, deleteOnly)).toBe(false);
		expect(shouldCopyVimWrite("yank", undefined, noSettings)).toBe(false);
	});

	test("writes to the + and * registers copy whatever the settings", () => {
		expect(shouldCopyVimWrite("delete", "+", noSettings)).toBe(true);
		expect(shouldCopyVimWrite("yank", "*", noSettings)).toBe(true);
	});
});
