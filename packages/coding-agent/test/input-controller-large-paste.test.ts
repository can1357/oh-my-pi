/**
 * Large-paste menu: once a paste big enough to collapse reaches the configured
 * `paste.largeMenuThreshold` line count, the menu offers to attach the text as an `<attachment>`
 * block, save it to a `local://` file, or paste it inline. Below the threshold (or when disabled)
 * the paste is staged as a text-attachment chip.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getKeybindings, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { createInputContext } from "./helpers/tcodingagen16";

function createContext(options: { threshold?: number; choice?: string; artifactsDir?: string; wired?: boolean } = {}) {
	const showHookSelector = vi.fn(async (_title: string, _options: unknown, _dialog?: unknown) => options.choice);
	const t = createInputContext({
		ctx: { settings: Settings.isolated({ "paste.largeMenuThreshold": options.threshold ?? 100 }), showHookSelector },
	});
	Object.assign(t.fn.sessionManager, { getArtifactsDir: () => options.artifactsDir ?? null });
	const controller = new InputController(t.ctx);
	const insertTextAttachment = vi.spyOn(t.editor, "insertTextAttachment");
	const insertText = vi.spyOn(t.editor, "insertText");
	const menu = vi.spyOn(controller, "presentLargePasteMenu");
	if (options.wired) controller.setupKeyHandlers();
	return { ...t, controller, insertTextAttachment, insertText, showHookSelector, menu };
}

const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i}`).join("\n");

afterEach(() => {
	vi.restoreAllMocks();
});

describe("InputController.handleLargePaste gate", () => {
	it.each([
		[100, 50, false],
		[0, 5000, false], // disabled, even for a huge paste
		[100, 100, true],
	])("threshold %p, %p lines: menu=%p, else stages a chip", (threshold, count, menu) => {
		const t = createContext({ threshold });
		t.menu.mockResolvedValue();
		t.controller.handleLargePaste("payload", count);
		if (menu) expect(t.menu).toHaveBeenCalledWith("payload", count);
		else expect(t.menu).not.toHaveBeenCalled();
		expect(t.insertTextAttachment.mock.calls).toEqual(menu ? [] : [["payload"]]);
	});

	it("routes a threshold-sized paste through the menu once its read is in, leaving a short one to the composer", async () => {
		const t = createContext({ wired: true });
		t.menu.mockResolvedValue();
		expect(t.paste("short")).toBe("composer");
		expect(t.editor.text()).toBe("short");
		t.editor.setText("");

		const payload = lines(100);
		t.paste(payload);
		expect(t.menu).not.toHaveBeenCalled();
		await Promise.resolve();
		expect(t.menu.mock.calls).toEqual([[payload, 100]]);
		expect(t.insertTextAttachment).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("");
	});

	it("a remapped submit delivered with a large paste sends the pasted text instead of opening its menu", async () => {
		const previous = getKeybindings();
		const t = createContext({ threshold: 12, wired: true });
		t.ctx.keybindings.setUserBindings({ "tui.input.submit": "f4" });
		setKeybindings(t.ctx.keybindings);
		try {
			const sent: string[] = [];
			t.editor.onSubmit = text => sent.push(text);
			t.paste(lines(15));
			t.press("f4", { afterPaste: true });
			await Promise.resolve();
			expect(sent.map(draft => draft.trimEnd())).toEqual([lines(15)]);
			expect(t.showHookSelector).not.toHaveBeenCalled();
		} finally {
			setKeybindings(previous);
		}
	});
});

describe("InputController.presentLargePasteMenu actions", () => {
	it("wraps the paste in attachment XML collapsed to a chip, and submits the wrapped expansion", async () => {
		const t = createContext({ choice: "Attach as a wrapped block" });
		await t.controller.presentLargePasteMenu("line one\nline two", 2);
		expect(t.insertTextAttachment).toHaveBeenCalledWith(
			"line one\nline two",
			"<attachment>\nline one\nline two\n</attachment>",
		);
		const submitted = vi.fn();
		t.editor.onSubmit = submitted;
		t.editor.submit();
		expect(submitted.mock.calls[0]?.[0].trim()).toBe("<attachment>\nline one\nline two\n</attachment>");
	});

	// A cancelled menu pastes inline so the content is not lost.
	it.each(["Paste inline", undefined])("pastes inline for choice %p", async choice => {
		const t = createContext({ choice });
		await t.controller.presentLargePasteMenu("payload", 1);
		expect(t.insertTextAttachment).toHaveBeenCalledWith("payload");
	});

	it("inserts the raw text as editable text when selected", async () => {
		const t = createContext({ choice: "Insert as editable text" });
		await t.controller.presentLargePasteMenu("line one\nline two", 2);
		expect(t.insertText).toHaveBeenCalledWith("line one\nline two");
		expect(t.insertTextAttachment).not.toHaveBeenCalled();
	});
});

describe("InputController.presentLargePasteMenu file attachment", () => {
	let dir: string | undefined;

	afterEach(async () => {
		if (dir) await removeWithRetries(dir);
		dir = undefined;
	});

	it("saves the paste to local:// without overwriting an existing file, inserting a clean reference", async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paste-test-"));
		// resolveLocalRoot maps an artifacts dir to "<dir>/local"; the reference resolves there.
		const saved = (name: string) => Bun.file(path.join(dir!, "local", name)).text();
		await Bun.write(path.join(dir, "local", "paste-1.md"), "previous");
		const t = createContext({ choice: "Attach as local file", artifactsDir: dir });

		await t.controller.presentLargePasteMenu("line one\nline two", 2);

		expect(t.insertText).toHaveBeenCalledWith("local://paste-2.md ");
		expect(t.insertTextAttachment).not.toHaveBeenCalled();
		expect(await saved("paste-1.md")).toBe("previous");
		expect(await saved("paste-2.md")).toBe("line one\nline two");
	});
});
