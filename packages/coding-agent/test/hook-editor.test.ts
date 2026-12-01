import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { KeybindingsManager, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { HookEditorOptions } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/hook-editor";
import * as prediction from "../src/predict/client";
import type { TextAssistFeatures } from "../src/ui/composer/text-assist";
import { HookEditor, type HookEditorHandle } from "../src/ui/overlays/panels/hook-dialogs";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

interface Mounted extends LayerTerminal {
	readonly handle: HookEditorHandle;
}

const open: Mounted[] = [];

afterEach(() => {
	for (const editor of open.splice(0)) editor.dispose();
	vi.restoreAllMocks();
});

function mountEditor(
	title: string,
	prefill: string | undefined,
	onSubmit: (value: string, images?: readonly ImageContent[]) => void,
	onCancel: (draft: string, images?: readonly ImageContent[]) => void,
	options?: HookEditorOptions,
	spellingFeatures?: TextAssistFeatures,
): Mounted {
	let handle: HookEditorHandle | undefined;
	const term = mountLayer(
		() =>
			HookEditor({
				title,
				prefill,
				options,
				spellingFeatures,
				onSubmit,
				onCancel,
				ref: h => {
					handle = h;
				},
			}),
		{ focusKind: "editor" },
	);
	if (!handle) throw new Error("Hook editor did not hand out its handle");
	const mounted = { ...term, handle };
	open.push(mounted);
	return mounted;
}

const largePaste = Array.from({ length: 11 }, (_, index) => `pasted line ${index + 1}`).join("\n");
const CTRL_ENTER = "\x1b[13;5u";
const CTRL_Q = "\x11";
const png = (data: string, mimeType = "image/png"): ImageContent => ({ type: "image", data, mimeType });

type Step = string | { paste: string };

/** Mount an editor, feed `steps`, and return its callbacks. */
function drive(prefill: string | undefined, steps: Step[], options?: HookEditorOptions) {
	const onSubmit = vi.fn();
	const onCancel = vi.fn();
	const editor = mountEditor("Prompt", prefill, onSubmit, onCancel, options);
	for (const step of steps) {
		if (typeof step === "string") editor.handleInput(step);
		else editor.term.paste(step.paste);
	}
	return { editor, onSubmit, onCancel };
}

describe("HookEditor word completion", () => {
	it("updates word completion while open and inserts the new suggestion on Right", async () => {
		vi.spyOn(prediction, "textPredictionBackend").mockReturnValue({
			complete: async (_before: string, prefix: string) => (prefix === "examp" ? "le" : null),
			feedback: () => {},
		});
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", "An examp", onSubmit, vi.fn(), undefined, { autocomplete: "ngram" });

		editor.text(); // Start the asynchronous request against the stub engine.
		await new Promise(resolve => setImmediate(resolve));
		expect(editor.text()).toMatch(/An examp.?le/);
		editor.handle.setSpellingFeatures({ autocomplete: "off" });
		expect(editor.text()).not.toMatch(/An examp.?le/);
		editor.handle.setSpellingFeatures({ autocomplete: "ngram" });
		editor.text();
		await new Promise(resolve => setImmediate(resolve));
		expect(editor.text()).toMatch(/An examp.?le/);
		editor.press("right", "ctrl+q");

		expect(onSubmit.mock.calls[0]?.[0]).toBe("An example");
	});
});

describe("HookEditor key handling", () => {
	const hook = undefined;
	const prompt: HookEditorOptions = { promptStyle: true };
	it.each([
		// Hook mode: Enter is a newline; Ctrl+Enter (any encoding) or Ctrl+Q submits.
		{
			label: "hook: Enter inserts a newline, Ctrl+Enter submits",
			options: hook,
			steps: ["a", "b", "\r", "c", "d", CTRL_ENTER],
			submit: "ab\ncd",
		},
		...["\x1b[13;133u", "\x1b[57414;5u", "\x1b[57414;133u"].map(variant => ({
			label: `hook: Ctrl+Enter with NumLock/keypad metadata ${JSON.stringify(variant)}`,
			options: hook,
			prefill: "draft",
			steps: [variant],
			submit: "draft",
		})),
		// Windows Terminal sends bare `\r` for both Enter and Ctrl+Enter; Ctrl+Q stays the submit chord.
		{
			label: "hook: Ctrl+Q after an Enter newline (Windows Terminal)",
			options: hook,
			steps: ["a", "b", "\r", "c", "d", CTRL_Q],
			submit: "ab\ncd",
		},
		{
			label: "hook: a large paste whole on Ctrl+Enter",
			options: hook,
			steps: [{ paste: largePaste }, CTRL_ENTER],
			submit: largePaste,
		},
		{
			label: "hook: Enter after a paste is a newline",
			options: hook,
			steps: [{ paste: "first\nsecond" }, "\r", "last", CTRL_Q],
			submit: "first\nsecond\nlast",
		},
		{ label: "hook: Escape cancels", options: hook, prefill: "draft", steps: ["\x1b"], cancel: "draft" },
		{
			label: "prompt: paste and Enter together submit the whole paste once",
			options: prompt,
			steps: [{ paste: largePaste }, "\r"],
			submit: largePaste,
		},
		{ label: "prompt: alternate Enter encoding", options: prompt, steps: ["a", "\x1bOM"], submit: "a" },
		{ label: "prompt: plain Enter reported as LF", options: prompt, steps: ["a", "\n"], submit: "a" },
		{
			label: "prompt: Shift+Enter inserts a newline",
			options: prompt,
			steps: ["a", "\x1b[13;2u", "b", "\r"],
			submit: "a\nb",
		},
		{ label: "prompt: Ctrl+Enter chord (#3353)", options: prompt, steps: ["x", "y", CTRL_ENTER], submit: "xy" },
		// Windows Terminal swallows Ctrl+Enter, so app.message.followUp also binds Ctrl+Q (#1903, #3353).
		{ label: "prompt: Ctrl+Q fallback (#3353)", options: prompt, prefill: "draft", steps: [CTRL_Q], submit: "draft" },
		{ label: "prompt: Escape cancels", options: prompt, prefill: "draft", steps: ["\x1b"], cancel: "draft" },
	] as Array<{
		label: string;
		options?: HookEditorOptions;
		prefill?: string;
		steps: Step[];
		submit?: string;
		cancel?: string;
	}>)("$label", ({ options, prefill, steps, submit, cancel }) => {
		const { onSubmit, onCancel } = drive(prefill, steps, options);
		expect(onSubmit.mock.calls.map(call => call[0])).toEqual(submit === undefined ? [] : [submit]);
		expect(onCancel.mock.calls.map(call => call[0])).toEqual(cancel === undefined ? [] : [cancel]);
	});

	it("cancels on app.interrupt in prompt-style mode even when remapped", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.interrupt": "alt+x" }));
		try {
			const { onSubmit, onCancel } = drive("draft", ["\x1bx"], prompt);
			expect(onCancel).toHaveBeenCalledTimes(1);
			expect(onSubmit).not.toHaveBeenCalled();
		} finally {
			setKeybindings(KeybindingsManager.inMemory());
		}
	});

	it("hands the draft and its images to onCancel on Escape (#18211)", () => {
		const image = png("image");
		const { onSubmit, onCancel } = drive("see [Image #1]", [" ", "x", "\x1b"], {
			promptStyle: true,
			acceptImages: true,
			images: [image],
		});
		expect(onCancel).toHaveBeenCalledWith("see [Image #1] x", [image]);
		expect(onSubmit).not.toHaveBeenCalled();
	});
});

describe("HookEditor prompt-style mode", () => {
	it("opens the external editor on Ctrl+G and submits its text", async () => {
		const externalEditor = vi.fn(async (text: string) => `${text} edited`);
		const { editor, onSubmit } = drive("draft", ["\x07"], { promptStyle: true, externalEditor });
		// The edited text lands in the continuation after the editor's promise.
		await externalEditor.mock.results[0]?.value;
		await Promise.resolve();
		expect(externalEditor).toHaveBeenCalledWith("draft");
		editor.handleInput("\r");
		expect(onSubmit.mock.calls[0]?.[0]).toBe("draft edited");
	});

	it("keeps empty and image-path pastes as text in a prompt that did not opt into images", () => {
		const onPasteImage = vi.fn(async () => true);
		const onPasteImagePath = vi.fn();
		const { onSubmit } = drive(undefined, [{ paste: "" }, { paste: "/tmp/shot.png" }, "\r"], {
			promptStyle: true,
			onPasteImage,
			onPasteImagePath,
		});
		expect(onPasteImage).not.toHaveBeenCalled();
		expect(onPasteImagePath).not.toHaveBeenCalled();
		expect(onSubmit.mock.calls[0]?.[0]).toBe("/tmp/shot.png");
	});

	it("refuses image attachments unless the prompt opted in and is still open", () => {
		const plain = mountEditor("Prompt", undefined, vi.fn(), vi.fn(), { promptStyle: true });
		const closed = mountEditor("Prompt", undefined, vi.fn(), vi.fn(), { promptStyle: true, acceptImages: true });
		closed.dispose();
		expect(plain.handle.attachImage(png("image"))).toBeUndefined();
		expect(closed.handle.attachImage(png("image"))).toBeUndefined();
	});

	it.each([
		// Concurrent path loads: the second-pasted file finished first and took #1.
		{
			label: "numbers images in text order when they attached out of order",
			prefill: "[Image #2] then [Image #1]",
			submitted: "[Image #1] then [Image #2]",
			order: [1, 0],
		},
		{
			label: "drops images whose markers were deleted and renumbers the rest",
			prefill: "[Image #2]",
			submitted: "[Image #1]",
			order: [1],
		},
	])("$label on submit", ({ prefill, submitted, order }) => {
		const images = [png("a"), png("b", "image/jpeg")];
		const { onSubmit } = drive(prefill, ["\r"], { promptStyle: true, acceptImages: true, images });
		expect(onSubmit).toHaveBeenCalledWith(
			submitted,
			order.map(index => images[index]),
		);
	});

	it("hands an empty paste to the host's clipboard image read and submits the marker it lands", () => {
		// Windows Terminal owns Ctrl+V and pastes an image-only clipboard as an empty paste; the host
		// attaches through the editor's handle, as InputController does for a prompt paste target.
		const image = png("image");
		const onPasteImage = vi.fn(async () => {
			const marker = editor.handle.attachImage(image);
			if (marker) editor.handle.paste(marker);
			return true;
		});
		const { editor, onSubmit } = drive("see ", [], { promptStyle: true, acceptImages: true, onPasteImage });
		editor.term.paste("");
		expect(onPasteImage).toHaveBeenCalledTimes(1);
		editor.handleInput("\r");
		expect(onSubmit).toHaveBeenCalledWith("see [Image #1]", [image]);
	});

	it("hands each pasted image path to the host when the prompt opted into images", () => {
		const onPasteImagePath = vi.fn();
		const { onSubmit } = drive(undefined, [{ paste: "/tmp/a.png /tmp/b.png" }, "\r"], {
			promptStyle: true,
			acceptImages: true,
			onPasteImagePath,
		});
		expect(onPasteImagePath.mock.calls.map(call => call[0])).toEqual(["/tmp/a.png", "/tmp/b.png"]);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("");
	});

	it("labels attached images with their size and deletes the marker as a unit", () => {
		const { editor, onSubmit } = drive("see ", [], { promptStyle: true, acceptImages: true });
		const marker = editor.handle.attachImage(png("image"), { width: 640, height: 240 });
		expect(marker).toBe("[Image #1, 640x240]");
		editor.handle.paste(marker ?? "");
		// One backspace removes the whole marker, so its image is dropped on submit.
		editor.handleInput("\x7f");
		editor.handleInput("\r");
		expect(onSubmit).toHaveBeenCalledWith("see ", []);
	});
});
