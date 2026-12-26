/**
 * Large-paste menu: once a paste big enough to collapse reaches the configured
 * `paste.largeMenuThreshold` line count, the menu offers to attach the text as an `<attachment>`
 * block, save it to a `local://` file, or paste it inline. Pastes over 2000 lines skip the menu
 * and save straight to a `local://` file. Below the threshold (or when disabled) the paste is
 * staged as a text-attachment chip.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getKeybindings, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext, SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/index";
import type { InputHarness } from "./helpers/input-harness";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { createInputContext, fakeNode, nextCall } from "./helpers/tcodingagen16";

function createContext(
	options: {
		threshold?: number;
		autoFileThreshold?: number;
		choice?: string;
		artifactsDir?: string;
		wired?: boolean;
	} = {},
) {
	const showHookSelector = vi.fn(async (_title: string, _options: unknown, _dialog?: unknown) => options.choice);
	const t = createInputContext({
		ctx: {
			settings: Settings.isolated({
				"paste.largeMenuThreshold": options.threshold ?? 100,
				"paste.autoFileThreshold": options.autoFileThreshold ?? 2000,
			}),
			showHookSelector,
		},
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
		[0, 1500, false], // menu disabled, under the default auto-file threshold
		[100, 100, true],
		[100, 2000, true], // the default auto-file threshold is strictly over 2000
	])("threshold %p, %p lines: menu=%p, else stages a chip", (threshold, count, menu) => {
		const t = createContext({ threshold });
		t.menu.mockResolvedValue();
		t.controller.handleLargePaste("payload", count);
		if (menu) expect(t.menu).toHaveBeenCalledWith("payload", count);
		else expect(t.menu).not.toHaveBeenCalled();
		expect(t.insertTextAttachment.mock.calls).toEqual(menu ? [] : [["payload"]]);
	});

	it.each([0, 100])(
		"saves a paste over 2000 lines straight to local:// without a menu (threshold %p)",
		async threshold => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paste-test-"));
			try {
				const payload = lines(2001);
				const t = createContext({ threshold, artifactsDir: dir });
				t.menu.mockResolvedValue();
				const inserted = nextCall(t.insertText);
				t.controller.handleLargePaste(payload, 2001);
				await inserted;
				expect(t.menu).not.toHaveBeenCalled();
				expect(t.showHookSelector).not.toHaveBeenCalled();
				expect(t.insertTextAttachment).not.toHaveBeenCalled();
				expect(t.insertText).toHaveBeenCalledWith("local://paste-1.md ");
				expect(await Bun.file(path.join(dir, "local", "paste-1.md")).text()).toBe(payload);
			} finally {
				await removeWithRetries(dir);
			}
		},
	);

	it("uses paste.autoFileThreshold for the direct local:// cutoff", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paste-test-"));
		try {
			const payload = lines(101);
			const t = createContext({ threshold: 100, autoFileThreshold: 100, artifactsDir: dir });
			t.menu.mockResolvedValue();
			const inserted = nextCall(t.insertText);
			t.controller.handleLargePaste(payload, 101);
			await inserted;
			expect(t.menu).not.toHaveBeenCalled();
			expect(await Bun.file(path.join(dir, "local", "paste-1.md")).text()).toBe(payload);
		} finally {
			await removeWithRetries(dir);
		}
	});

	it("does not auto-file pastes when paste.autoFileThreshold is 0", () => {
		const t = createContext({ threshold: 100, autoFileThreshold: 0 });
		t.menu.mockResolvedValue();
		t.controller.handleLargePaste("payload", 5000);
		expect(t.menu).toHaveBeenCalledWith("payload", 5000);
		expect(t.insertText).not.toHaveBeenCalled();
	});

	it("saves an in-band paste over 2000 lines to local:// instead of opening its menu", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paste-test-"));
		try {
			const payload = lines(2001);
			const t = createContext({ threshold: 100, artifactsDir: dir, wired: true });
			t.menu.mockResolvedValue();
			const inserted = nextCall(t.insertText);
			t.paste(payload);
			await inserted;
			expect(t.menu).not.toHaveBeenCalled();
			expect(t.showHookSelector).not.toHaveBeenCalled();
			expect(await Bun.file(path.join(dir, "local", "paste-1.md")).text()).toBe(payload);
			expect(t.editor.text()).toBe("local://paste-1.md ");
		} finally {
			await removeWithRetries(dir);
		}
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
		expect(t.editor.richText()).toEqual([{ type: "paste", n: 1, content: "line one\nline two", wrapped: true }, " "]);
		const submitted = vi.fn();
		t.editor.onSubmit = submitted;
		t.editor.submit();
		expect(submitted.mock.calls[0]?.[0].trim()).toBe('<ATT id="1">\nline one\nline two\n</ATT>');
	});

	// A cancelled menu pastes inline so the content is not lost.
	it.each(["Paste inline", undefined])("pastes inline for choice %p", async choice => {
		const t = createContext({ choice });
		await t.controller.presentLargePasteMenu("payload", 1);
		expect(t.editor.richText()).toEqual([{ type: "paste", n: 1, content: "payload" }, " "]);
	});

	it("inserts the raw text as editable text when selected", async () => {
		const t = createContext({ choice: "Insert as editable text" });
		await t.controller.presentLargePasteMenu("line one\nline two", 2);
		expect(t.editor.richText()).toEqual(["line one\nline two"]);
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

	it("waits for a pending artifact copy before picking paste-N.md so copied references stay intact", async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paste-test-"));
		const saved = (name: string) => Bun.file(path.join(dir!, "local", name)).text();
		const ready = Promise.withResolvers<void>();
		const readyEntered = Promise.withResolvers<void>();
		let readyCalled = false;
		const t = createContext({ choice: "Attach as local file", artifactsDir: dir });
		Object.assign(t.fn.sessionManager, {
			localProtocolOptions: {
				getArtifactsDir: () => dir!,
				getSessionId: () => "forked",
				ready: () => {
					readyCalled = true;
					readyEntered.resolve();
					return ready.promise;
				},
			},
		});

		const saving = t.controller.presentLargePasteMenu("new paste", 1);
		await Promise.race([readyEntered.promise, saving]);
		expect(readyCalled).toBe(true);
		expect(t.insertText).not.toHaveBeenCalled();

		// Simulate the background copy finishing paste-1.md before releasing ready.
		await Bun.write(path.join(dir, "local", "paste-1.md"), "previous");
		ready.resolve();
		await saving;

		expect(t.insertText).toHaveBeenCalledWith("local://paste-2.md ");
		expect(t.insertTextAttachment).not.toHaveBeenCalled();
		expect(await saved("paste-1.md")).toBe("previous");
		expect(await saved("paste-2.md")).toBe("new paste");
	});
});

describe("InputController rich paste over the large-paste threshold", () => {
	let dir: string | undefined;
	let settingsState: SettingsTestState | undefined;

	beforeEach(async () => {
		// The pasted image is prepared against the global settings; its bytes are delivered as pasted.
		settingsState = beginSettingsTest();
		await Settings.init({ inMemory: true, overrides: { "images.noAutoResize": true } });
	});

	afterEach(async () => {
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
		if (dir) await removeWithRetries(dir);
		dir = undefined;
	});

	const picture = encodeRawPng(new Uint8Array([0, 0, 0, 255, 255, 255]), 2, 1, 3).toString("base64");
	// 30 and 25 lines: neither reaches the 50-line threshold alone, together they do.
	const head = lines(30);
	const tail = lines(25);

	/** An enhanced (OSC 5522) paste offering HTML next to plain text, then the read of the text, the picture and the tail. */
	function pasteHtml(
		t: { ctx: InteractiveModeContext; input: InputHarness },
		options: { head?: string; tail?: string } = {},
	): void {
		const textHead = options.head ?? head;
		const textTail = options.tail ?? tail;
		const html =
			`<div style="white-space: pre-wrap">${textHead}\n<img src="data:image/png;base64,${picture}">\n${textTail}</div>`.replaceAll(
				"\n",
				"<br>",
			);
		const base64 = (value: string) => Buffer.from(value).toString("base64");
		const packets: [string, string?][] = [
			["type=read:status=OK"],
			[`type=read:status=DATA:mime=${base64(".")}`, base64("text/plain text/html")],
			["type=read:status=DONE"],
			["type=read:status=OK"],
			[`type=read:status=DATA:mime=${base64("text/html")}`, base64(html)],
			["type=read:status=DONE"],
		];
		for (const [metadata, payload] of packets)
			t.input.dispatch(t.ctx, {
				type: "osc",
				raw: `\x1b]5522;${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`,
			});
	}

	it("asks once for all of its text and holds an Enter until the saved file and the image are in the draft", async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rich-paste-test-"));
		const t = createContext({ threshold: 50, artifactsDir: dir, wired: true });
		const onInputCallback = vi.fn((_input: SubmittedUserInput) => {});
		Object.assign(t.ctx, { onInputCallback });
		t.controller.setupEditorSubmitHandler();
		// Enter typed as the file option is picked, before the reference and the image are in.
		t.showHookSelector.mockImplementation(async () => {
			t.press("enter");
			return "Attach as local file";
		});
		const attached = nextCall(vi.spyOn(t.editor, "attachImage"));
		const submitted = nextCall(onInputCallback);
		pasteHtml(t);
		await attached;
		expect(t.showHookSelector).toHaveBeenCalledTimes(1);
		await submitted;

		expect(await Bun.file(path.join(dir, "local", "paste-1.md")).text()).toBe(`${head}\n[image 1]\n${tail}`);
		const [input] = onInputCallback.mock.calls[0]!;
		expect(input.text).toStartWith("local://paste-1.md ");
		expect(input.images).toEqual([expect.objectContaining({ data: picture, mimeType: "image/png" })]);
	});

	it("saves a rich paste over 2000 lines to local:// without a menu, keeping its images", async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rich-paste-test-"));
		const bigHead = lines(1001);
		const bigTail = lines(1001);
		const t = createContext({ threshold: 50, artifactsDir: dir, wired: true });
		const attached = nextCall(vi.spyOn(t.editor, "attachImage"));
		pasteHtml(t, { head: bigHead, tail: bigTail });
		await attached;

		expect(t.showHookSelector).not.toHaveBeenCalled();
		expect(t.menu).not.toHaveBeenCalled();
		expect(await Bun.file(path.join(dir, "local", "paste-1.md")).text()).toBe(`${bigHead}\n[image 1]\n${bigTail}`);
		expect(t.editor.text()).toContain("local://paste-1.md ");
		expect(t.editor.richText()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "image", n: 1 })]));
	});

	it("keeps its images with its text in the composer when another dialog takes focus as the menu closes", async () => {
		const t = createContext({ threshold: 50, wired: true });
		t.showHookSelector.mockImplementation(async () => {
			t.setFocused(fakeNode());
			return "Paste inline";
		});
		const attachImage = vi.spyOn(t.editor, "attachImage");
		const settled = Promise.race([nextCall(attachImage), nextCall(t.fn.showStatus)]);
		pasteHtml(t);
		await settled;

		expect(t.fn.showStatus).not.toHaveBeenCalled();
		expect(t.editor.richText()).toEqual([
			{ type: "paste", n: 1, content: `${head}\n[image 1]\n${tail}` },
			" ",
			expect.objectContaining({ type: "image", n: 1 }),
			" ",
		]);
	});

	it("numbers its image markers after the images the draft already holds, as their chips are", async () => {
		const t = createContext({ threshold: 50, wired: true });
		t.editor.attachImage({ type: "image", data: picture, mimeType: "image/png" });
		t.showHookSelector.mockImplementation(async () => "Paste inline");
		const attachImage = vi.spyOn(t.editor, "attachImage");
		const attached = nextCall(attachImage);
		pasteHtml(t);
		await attached;

		expect(t.editor.richText()).toEqual([
			expect.objectContaining({ type: "image", n: 1 }),
			" ",
			{ type: "paste", n: 1, content: `${head}\n[image 2]\n${tail}` },
			" ",
			expect.objectContaining({ type: "image", n: 2 }),
			" ",
		]);
	});

	it.each([
		["a deleted chip still holds its undo slot", 1, 0, 1],
		["a deleted chip stood before one the draft keeps", 2, 0, 2],
		["the paste replaces the selected chip", 1, 1, 1],
	])("numbers its image markers as their chips are when %s", async (_case, chips, select, expected) => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rich-paste-test-"));
		const t = createContext({ threshold: 50, choice: "Attach as local file", artifactsDir: dir, wired: true });
		t.editor.attachImage({ type: "image", data: picture, mimeType: "image/png" });
		const firstChip = t.editor.text().length;
		if (chips === 2) t.editor.attachImage({ type: "image", data: picture, mimeType: "image/png" });
		if (select) t.editor.field.fieldSelection!.anchor = 0;
		else t.editor.replaceRange(0, firstChip, "");
		const attached = nextCall(vi.spyOn(t.editor, "attachImage"));
		pasteHtml(t);
		await attached;

		const images = t.editor.richText().filter(part => typeof part !== "string" && part.type === "image");
		expect(images.at(-1)).toMatchObject({ n: expected });
		expect(await Bun.file(path.join(dir, "local", "paste-1.md")).text()).toBe(
			`${head}\n[image ${expected}]\n${tail}`,
		);
	});

	it("places a rich paste under the threshold without scanning the draft for its images", async () => {
		const t = createContext({ threshold: 50, wired: true });
		t.editor.attachImage({ type: "image", data: picture, mimeType: "image/png" });
		const scan = vi.spyOn(t.editor, "keptImageCount");
		const attached = nextCall(vi.spyOn(t.editor, "attachImage"));
		pasteHtml(t, { head: "before", tail: "after" });
		await attached;

		expect(scan).not.toHaveBeenCalled();
		expect(t.editor.text()).toContain("before");
		expect(t.editor.richText()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "image", n: 2 })]));
	});

	it("lets a paste reach the secret-naming dialog its own rich paste opened", async () => {
		const credential = ["sk", "test", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234"].join("_");
		const t = createContext({ threshold: 50, wired: true });
		Object.assign(t.ctx, {
			settings: Settings.isolated({ "paste.largeMenuThreshold": 50, "secrets.enabled": "auto" }),
		});
		Object.assign(t.session, { userSecretStore: Promise.resolve(undefined), obfuscator: undefined });
		const pasted: string[] = [];
		t.fn.shell.paste.mockImplementation(text => {
			pasted.push(text);
			return true;
		});
		const b64 = (value: string) => Buffer.from(value).toString("base64");
		const osc = (...packets: [string, string?][]) => {
			for (const [metadata, payload] of packets)
				t.input.dispatch(t.ctx, {
					type: "osc",
					raw: `\x1b]5522;${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`,
				});
		};
		const read = (mime: string, body: string) => {
			osc(["type=read:status=OK"], [`type=read:status=DATA:mime=${b64(".")}`, b64(mime)], ["type=read:status=DONE"]);
			osc(
				["type=read:status=OK"],
				[`type=read:status=DATA:mime=${b64(mime)}`, b64(body)],
				["type=read:status=DONE"],
			);
		};
		const named = Promise.withResolvers<void>();
		Object.assign(t.ctx, {
			showSecretPastePrompt: async () => {
				const dialog = fakeNode("input");
				Object.assign(t.ctx, { hookInput: { node: dialog, closed: false } });
				t.setFocused(dialog);
				t.fn.shell.paste.mockImplementationOnce(text => {
					pasted.push(`dialog:${text}`);
					named.resolve();
					return true;
				});
				read("text/plain", "deploy-key");
				await named.promise;
				Object.assign(t.ctx, { hookInput: undefined });
				t.setFocused(null);
				return { kind: "plain" };
			},
		});
		const html =
			`<div style="white-space: pre-wrap">${credential}\n${head}\n<img src="data:image/png;base64,${picture}">\n${tail}</div>`.replaceAll(
				"\n",
				"<br>",
			);
		const attached = nextCall(vi.spyOn(t.editor, "attachImage"));
		read("text/html", html);
		await attached;
		expect(pasted).toEqual(["dialog:deploy-key"]);
	});

	/** An enhanced (OSC 5522) paste of `mime`, read as `body`. */
	function enhancedPaste(t: { ctx: InteractiveModeContext; input: InputHarness }, mime: string, body: string): void {
		const base64 = (value: string) => Buffer.from(value).toString("base64");
		const packets: [string, string?][] = [
			["type=read:status=OK"],
			[`type=read:status=DATA:mime=${base64(".")}`, base64(mime === "text/html" ? "text/plain text/html" : mime)],
			["type=read:status=DONE"],
			["type=read:status=OK"],
			[`type=read:status=DATA:mime=${base64(mime)}`, base64(body)],
			["type=read:status=DONE"],
		];
		for (const [metadata, payload] of packets)
			t.input.dispatch(t.ctx, {
				type: "osc",
				raw: `\x1b]5522;${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`,
			});
	}

	it("opens a queued large paste's menu before replaying the key typed after it", async () => {
		const t = createContext({ threshold: 50, wired: true });
		const order: string[] = [];
		const menu = Promise.withResolvers<void>();
		const replayed = Promise.withResolvers<void>();
		t.showHookSelector.mockImplementation(async () => {
			order.push("menu");
			menu.resolve();
			return undefined;
		});
		// Pastes reach the composer field as the shell delivers them; held keys replay through the shell.
		t.fn.shell.paste.mockImplementation(text => t.editor.field.handlers.onPaste?.({ text }) ?? false);
		Object.assign(t.fn.shell, {
			input: (event: InputEvent) => {
				if (event.type === "key") order.push(`key:${event.key.id}`);
				replayed.resolve();
			},
		});
		enhancedPaste(t, "text/html", `<p>first</p><img src="data:image/png;base64,${picture}">`);
		// A second paste over the threshold completes while the first checks its image, then Enter in a later read.
		enhancedPaste(t, "text/plain", lines(60));
		t.press("enter");
		await Promise.all([menu.promise, replayed.promise]);
		expect(order).toEqual(["menu", "key:enter"]);
	});

	it("holds a Send click until an HTML paste checking its images is in the draft", async () => {
		const t = createContext({ wired: true });
		const onInputCallback = vi.fn((_input: SubmittedUserInput) => {});
		Object.assign(t.ctx, { onInputCallback });
		t.controller.setupEditorSubmitHandler();
		t.editor.setText("draft ");
		const submitted = nextCall(onInputCallback);
		enhancedPaste(t, "text/html", `<p>see</p><img src="data:image/png;base64,${picture}">`);
		// The Send action calls `submit()` directly: no input hold sees it.
		t.editor.submit();
		await submitted;
		const [input] = onInputCallback.mock.calls[0]!;
		expect(input.text).toContain("draft");
		expect(input.text).toContain("see");
		expect(input.images).toEqual([expect.objectContaining({ data: picture, mimeType: "image/png" })]);
	});

	it("holds a Send click behind an enhanced paste queued during an HTML paste's image check", async () => {
		const t = createContext({ wired: true });
		const onInputCallback = vi.fn((_input: SubmittedUserInput) => {});
		Object.assign(t.ctx, { onInputCallback });
		t.controller.setupEditorSubmitHandler();
		// Pastes reach the composer field as the shell delivers them.
		t.fn.shell.paste.mockImplementation(text => t.editor.field.handlers.onPaste?.({ text }) ?? false);
		t.editor.setText("draft ");
		const submitted = nextCall(onInputCallback);
		enhancedPaste(t, "text/html", `<p>first</p><img src="data:image/png;base64,${picture}">`);
		enhancedPaste(t, "text/plain", " second");
		t.editor.submit();
		await submitted;
		const [input] = onInputCallback.mock.calls[0]!;
		expect(input.text).toContain("first");
		expect(input.text).toContain("second");
		expect(t.editor.text()).toBe("");
	});

	it("places a native-fallback paste after an HTML paste still checking its images", async () => {
		const t = createInputContext({ ctx: { settings: Settings.isolated({ "paste.largeMenuThreshold": 100 }) } });
		const readImage = vi.fn(async () => ({ data: Buffer.from(picture, "base64"), mimeType: "image/png" }));
		new InputController(t.ctx, { readImage, readText: async () => "" }).setupKeyHandlers();
		// The draft text as each chip goes in: the HTML paste's text lands before either image.
		const draftAtAttach: string[] = [];
		const both = Promise.withResolvers<void>();
		const attach = t.editor.attachImage.bind(t.editor);
		vi.spyOn(t.editor, "attachImage").mockImplementation((...args) => {
			draftAtAttach.push(t.editor.text().trim());
			if (draftAtAttach.length === 2) both.resolve();
			return attach(...args);
		});
		enhancedPaste(t, "text/html", `<p>first</p><img src="data:image/png;base64,${picture}">`);
		// A TIFF-only listing (a macOS screenshot) falls back to the native clipboard reader.
		const b64 = (value: string) => Buffer.from(value).toString("base64");
		for (const packet of [
			"type=read:status=OK:pw=secret",
			`type=read:status=DATA:mime=${b64("image/tiff")}`,
			"type=read:status=DONE",
		])
			t.input.dispatch(t.ctx, { type: "osc", raw: `\x1b]5522;${packet}\x1b\\` });
		await both.promise;
		expect(readImage).toHaveBeenCalledTimes(1);
		expect(draftAtAttach[0]).toBe("first");
	});
	it("replays a key held before a queued enhanced paste so a Send click waiting on that paste goes out", async () => {
		const t = createContext({ wired: true });
		const onInputCallback = vi.fn((_input: SubmittedUserInput) => {});
		Object.assign(t.ctx, { onInputCallback });
		t.controller.setupEditorSubmitHandler();
		t.fn.shell.paste.mockImplementation(text => t.editor.field.handlers.onPaste?.({ text }) ?? false);
		const typed: string[] = [];
		const typedAfterSend = Promise.withResolvers<void>();
		Object.assign(t.fn.shell, {
			input: (event: InputEvent) => {
				if (event.type === "key") {
					typed.push(event.key.id);
					t.editor.insertText(event.key.id);
					if (event.key.id === "y") typedAfterSend.resolve();
				}
			},
		});
		t.editor.setText("draft ");
		const submitted = nextCall(onInputCallback);
		enhancedPaste(t, "text/html", `<p>first</p><img src="data:image/png;base64,${picture}">`);
		// A key held during the image check, then another paste completing behind it, then Send.
		t.press("x");
		enhancedPaste(t, "text/plain", " second");
		t.editor.submit();
		// A key typed after Send waits for the submission and starts the next draft.
		t.press("y");
		await submitted;
		await typedAfterSend.promise;
		const [input] = onInputCallback.mock.calls[0]!;
		expect(input.text).toMatch(/first[^]*x[^]*second/);
		expect(input.text).not.toContain("y");
		expect(typed).toEqual(["x", "y"]);
		expect(t.editor.text()).toBe("y");
	});

	it("reads the native clipboard at the paste event, not when its queued placement runs", async () => {
		const t = createInputContext({ ctx: { settings: Settings.isolated({ "paste.largeMenuThreshold": 100 }) } });
		let clipboard: { image: string | null; text: string } = { image: picture, text: "" };
		const readImage = vi.fn(async () =>
			clipboard.image ? { data: Buffer.from(clipboard.image, "base64"), mimeType: "image/png" } : null,
		);
		const readText = vi.fn(async () => clipboard.text);
		new InputController(t.ctx, { readImage, readText }).setupKeyHandlers();
		const both = Promise.withResolvers<void>();
		let attached = 0;
		const attach = t.editor.attachImage.bind(t.editor);
		vi.spyOn(t.editor, "attachImage").mockImplementation((...args) => {
			if (++attached === 2) both.resolve();
			return attach(...args);
		});
		enhancedPaste(t, "text/html", `<p>first</p><img src="data:image/png;base64,${picture}">`);
		const b64 = (value: string) => Buffer.from(value).toString("base64");
		for (const packet of [
			"type=read:status=OK:pw=secret",
			`type=read:status=DATA:mime=${b64("image/tiff")}`,
			"type=read:status=DONE",
		])
			t.input.dispatch(t.ctx, { type: "osc", raw: `\x1b]5522;${packet}\x1b\\` });
		// The user copies something else while the HTML paste still checks its images.
		clipboard = { image: null, text: "copied later" };
		await both.promise;
		expect(t.editor.text()).not.toContain("copied later");
	});

	it("holds a Send click until a queued native paste's image is in the draft", async () => {
		const t = createInputContext({ ctx: { settings: Settings.isolated({ "paste.largeMenuThreshold": 100 }) } });
		const native = Promise.withResolvers<{ data: Buffer; mimeType: string } | null>();
		const controller = new InputController(t.ctx, { readImage: () => native.promise, readText: async () => "" });
		controller.setupKeyHandlers();
		const onInputCallback = vi.fn((_input: SubmittedUserInput) => {});
		Object.assign(t.ctx, { onInputCallback });
		controller.setupEditorSubmitHandler();
		const htmlImage = nextCall(vi.spyOn(t.editor, "attachImage"));
		const submitted = nextCall(onInputCallback);
		enhancedPaste(t, "text/html", `<p>first</p><img src="data:image/png;base64,${picture}">`);
		const b64 = (value: string) => Buffer.from(value).toString("base64");
		for (const packet of [
			"type=read:status=OK:pw=secret",
			`type=read:status=DATA:mime=${b64("image/tiff")}`,
			"type=read:status=DONE",
		])
			t.input.dispatch(t.ctx, { type: "osc", raw: `\x1b]5522;${packet}\x1b\\` });
		t.editor.submit();
		// The native read is still pending after the HTML paste is in the draft and its work has drained.
		const htmlSettled = (async () => {
			await htmlImage;
			for (let turn = 0; turn < 20; turn++) {
				const tick = Promise.withResolvers<void>();
				setImmediate(tick.resolve);
				await tick.promise;
			}
		})();
		await Promise.race([submitted, htmlSettled]);
		native.resolve({ data: Buffer.from(picture, "base64"), mimeType: "image/png" });
		await submitted;
		const [input] = onInputCallback.mock.calls[0]!;
		expect(input.images).toHaveLength(2);
	});

	it("falls back to the image copied with an unreadable file URL, not one copied later", async () => {
		const t = createInputContext({ ctx: { settings: Settings.isolated({ "paste.largeMenuThreshold": 100 }) } });
		let copied = picture;
		const readImage = vi.fn(async () => ({ data: Buffer.from(copied, "base64"), mimeType: "image/png" }));
		const readMacFileUrls = async () => [`file://${path.join(os.tmpdir(), "omp-missing-screenshot.png")}`];
		new InputController(t.ctx, { readImage, readText: async () => "", readMacFileUrls }).setupKeyHandlers();
		const both = Promise.withResolvers<void>();
		let attached = 0;
		const attach = t.editor.attachImage.bind(t.editor);
		vi.spyOn(t.editor, "attachImage").mockImplementation((...args) => {
			if (++attached === 2) both.resolve();
			return attach(...args);
		});
		enhancedPaste(t, "text/html", `<p>first</p><img src="data:image/png;base64,${picture}">`);
		const b64 = (value: string) => Buffer.from(value).toString("base64");
		for (const packet of [
			"type=read:status=OK:pw=secret",
			`type=read:status=DATA:mime=${b64("image/tiff")}`,
			"type=read:status=DONE",
		])
			t.input.dispatch(t.ctx, { type: "osc", raw: `\x1b]5522;${packet}\x1b\\` });
		// The user copies another screenshot while the HTML paste still checks its images.
		copied = encodeRawPng(new Uint8Array([255, 0, 0, 0, 0, 255]), 2, 1, 3).toString("base64");
		await both.promise;
		// Only the read at the paste event: the missing file falls back to its result.
		expect(readImage).toHaveBeenCalledTimes(1);
	});
});
