import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type KeyEvent, UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { setTerminalHeadless } from "@oh-my-pi/pi-utils";
import { KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { isSettingsInitialized, Settings } from "../../../src/config/settings";
import type {
	ExtensionAskDialogQuestion,
	ExtensionComposerVimState,
	ExtensionOverlayHandle,
	ExtensionUIContext,
	ExtensionUISearchPage,
	ExtensionUISearchSource,
} from "../../../src/extensibility/extensions";
import type { ExtensionRows } from "../../../src/extensibility/extensions/render-types";
import { ExtensionUiController } from "../../../src/modes/controllers/extension-ui-controller";
import { InputController } from "../../../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../../../src/modes/types";
import type { AttachmentLoad } from "../../../src/ui/composer/attachments";
import type { Composer } from "../../../src/ui/composer/composer";
import { initTheme } from "../../../src/ui/theme/service";
import * as externalEditor from "../../../src/utils/external-editor";
import {
	disposeProgramStatus,
	initProgramStatus,
	setProgramStatusEnabled,
	setRunStatus,
} from "../../../src/utils/run-status";
import * as titleGenerator from "../../../src/utils/title-generator";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";

beforeAll(() => initTheme());
afterEach(() => vi.restoreAllMocks());

function makeHarness(settings?: Settings) {
	let uiContext: ExtensionUIContext | undefined;
	// A real agent-core queue: approvals track and reorder its steering messages.
	const agent = new Agent();
	const steeringChips = () =>
		agent.peekSteeringQueue().map(message => (message.role === "user" ? String(message.content) : ""));
	const ctx: InteractiveModeContext = createInteractiveModeContext({
		...(settings ? { settings } : {}),
		session: {
			agent,
			setUsageFallbackConfirmer: vi.fn(),
			getQueuedMessages: () => ({ steering: steeringChips(), followUp: [], liveSteered: 0 }),
			subscribe: ((listener: (event: { type: string; steering?: string[] }) => void) =>
				agent.onQueueChange(() =>
					listener({ type: "queue_update", steering: steeringChips() }),
				)) as unknown as InteractiveModeContext["session"]["subscribe"],
		},
		setToolUIContext: (context: ExtensionUIContext, hasUI: boolean) => {
			expect(hasUI).toBe(true);
			uiContext = context;
		},
		addAutocompleteProvider: vi.fn(),
	});
	const term = attachTerminal(ctx);
	const controller = new ExtensionUiController(ctx);
	const composer = ctx.composer;
	const steer = (text: string) => agent.steer({ role: "user", content: text, timestamp: Date.now() });
	return {
		ctx,
		term,
		composer,
		controller,
		agent,
		askSlot: () => ctx.shell.dock.slot("ask").occupied(),
		approvalSlot: () => ctx.shell.dock.slot("approval").occupied(),
		steering: () => agent.peekSteeringQueue().map(message => message.role === "user" && message.content),
		press: (...keys: string[]) => {
			for (const key of keys) term.press(key);
		},
		/** The screen as it paints now, plain. */
		screen(): string {
			term.render();
			return term.screen().join("\n");
		},
		composerFocused: () => ctx.shell.focused() === composer.field,
		/** Queue a user steer the way the session does: the agent queue grows and notifies. */
		queueSteer: steer,
		/** Steer with what the composer submits, as the input controller does while a call waits. */
		steerOnSubmit(): void {
			composer.onSubmit = steer;
		},
		async init(): Promise<ExtensionUIContext> {
			await controller.initHooksAndCustomTools();
			return uiContext!;
		},
	};
}

/** Settle the microtasks `showHookCustom`'s factory chain and nested prompts run on. */
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 4; i++) await Promise.resolve();
}

const formHtml = `<form>
	<fieldset><legend>Database</legend>
		<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
		<label><input type="radio" name="db" value="postgres"> Postgres</label>
	</fieldset>
</form>`;
const confirmQuestion: ExtensionAskDialogQuestion[] = [
	{ id: "confirm", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] },
];

describe("ExtensionUiController form dialog", () => {
	it("shows the form above the composer with the keys and resolves the submitted data", async () => {
		const h = makeHarness();
		const pending = h.controller.showFormDialog(formHtml);
		expect(h.askSlot()).toBe(true);
		expect(h.composerFocused()).toBe(false);
		expect(h.screen()).toContain("Postgres");
		h.press("down", "space", "tab", "enter");
		expect(await pending).toEqual({ data: { db: "postgres" } });
		expect(h.askSlot()).toBe(false);
		expect(h.composerFocused()).toBe(true);
	});

	it("offers Decline beside Cancel on a declinable form and resolves the button pressed", async () => {
		const harness = makeHarness();
		const declined = harness.controller.showDeclinableFormDialog(formHtml);
		harness.term.press("tab"); // the Submit row
		expect(harness.screen()).toMatch(/Submit\s+Decline\s+Cancel/);
		harness.term.press("right"); // Decline
		harness.term.press("enter");
		expect(await declined).toBe("decline");
		expect(harness.composerFocused()).toBe(true);

		const cancelled = harness.controller.showDeclinableFormDialog(formHtml);
		harness.term.press("tab");
		harness.term.press("left"); // wraps back to Cancel
		harness.term.press("enter");
		expect(await cancelled).toBe("cancel");
	});

	it("gives the form's text boxes the app's Vim mode: Esc leaves Insert before handing the keys back", async () => {
		const h = makeHarness();
		Object.assign(h.ctx, { dialogVim: () => ({}) });
		const pending = h.controller.showFormDialog(`<form><label>Name <input name="name"></label></form>`);
		h.term.type("hello world");
		h.press("escape");
		expect(h.controller.askHoldsKeys()).toBe(true);
		h.term.type("bD");
		h.press("enter");
		expect(await pending).toEqual({ data: { name: "hello " } });
	});

	it("hands the keys to the composer on Esc; Cancel resolves undefined", async () => {
		const h = makeHarness();
		const pending = h.controller.showFormDialog(formHtml);
		h.press("escape");
		expect(h.composerFocused()).toBe(true);
		expect(h.askSlot()).toBe(true);
		expect(h.controller.askHoldsKeys()).toBe(false);
		expect(h.controller.focusAsk()).toBe(true);
		expect(h.controller.askHoldsKeys()).toBe(true);
		bubbleEvent([h.ctx.shell.focused()!], { type: "action", key: "actions/cancel", act: "cancel", mods: [] });
		expect(await pending).toBeUndefined();
		expect(h.askSlot()).toBe(false);
		expect(h.composerFocused()).toBe(true);
	});

	it("submits current values and an active note draft when the timeout lapses", async () => {
		const h = makeHarness();
		const onTimeout = vi.fn();
		const pending = h.controller.showFormDialog(formHtml, { timeout: 20, onTimeout });
		h.press("n");
		h.term.type("local store");
		const result = await pending;
		expect(result?.timedOut).toBe(true);
		expect(result?.data).toEqual({ db: "sqlite" });
		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(h.askSlot()).toBe(false);
	});

	it("tears the form down when the signal aborts and reports what was answered", async () => {
		const h = makeHarness();
		const abort = new AbortController();
		const onAbandon = vi.fn();
		const pending = h.controller.showFormDialog(formHtml, { signal: abort.signal, onAbandon });
		h.press("down", "space");
		abort.abort();
		expect(await pending).toBeUndefined();
		expect(onAbandon).toHaveBeenCalledWith({ data: { db: "postgres" } });
		expect(h.askSlot()).toBe(false);
		expect(h.composerFocused()).toBe(true);
	});

	it("leaves the keys with a draft the user is typing when the form lands; a draft would skip it", async () => {
		const h = makeHarness();
		h.composer.setText("half typed");
		const pending = h.controller.showFormDialog(formHtml, { signal: AbortSignal.timeout(2_000) });
		expect(h.composerFocused()).toBe(true);
		expect(h.controller.composerAsk()).toBe("skip");
		expect(h.controller.askHoldsKeys()).toBe(false);
		h.composer.setText("/model");
		expect(h.controller.composerAsk()).toBe("pending");
		expect(h.controller.focusAsk()).toBe(true);
		expect(h.controller.askHoldsKeys()).toBe(true);
		h.press("tab", "enter");
		expect(await pending).toEqual({ data: { db: "sqlite" } });
		expect(h.composer.text()).toBe("/model");
		expect(h.controller.composerAsk()).toBeUndefined();
	});
});

describe("ExtensionUiController ask dialog", () => {
	it("shows an ask above a populated prompt, which keeps the keys until they move to the ask", async () => {
		const h = makeHarness();
		h.composer.setText("finish this word");
		const pending = h.controller.showAskDialog(confirmQuestion);
		expect(h.askSlot()).toBe(true);
		expect(h.composerFocused()).toBe(true);
		h.controller.focusAsk();
		h.press("enter");
		const result = await pending;
		expect(result?.kind === "submit" && result.results[0]?.selectedOptions).toEqual(["Yes"]);
		expect(h.askSlot()).toBe(false);
		expect(h.composer.text()).toBe("finish this word");
		expect(h.composerFocused()).toBe(true);
	});

	it("gives the composer its place back and the ask the keys when a nested prompt closes", async () => {
		const h = makeHarness();
		void h.controller.showAskDialog(confirmQuestion);
		const ask = h.ctx.shell.focused();
		expect(ask).not.toBe(h.composer.field);
		// The note prompt takes the composer's place, the ask staying above it.
		h.press("n");
		await flushMicrotasks();
		const show = h.ctx.showEditorAreaDialog as Mock<InteractiveModeContext["showEditorAreaDialog"]>;
		expect(show).toHaveBeenCalledTimes(1);
		const prompt = show.mock.results[0]!.value as { closed: boolean };
		expect(h.ctx.shell.focused()).not.toBe(ask);
		expect(h.askSlot()).toBe(true);
		h.press("escape");
		await flushMicrotasks();
		expect(prompt.closed).toBe(true);
		expect(h.ctx.shell.focused()).toBe(ask);
	});
});

describe("ExtensionUiController image paste into prompts", () => {
	const PNG = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);

	beforeAll(async () => {
		if (!isSettingsInitialized()) await Settings.init({ inMemory: true });
	});

	/** A harness whose image pastes run through a real input controller reading `PNG` from the clipboard. */
	function imageHarness() {
		const h = makeHarness();
		const input = new InputController(h.ctx, {
			readImage: async () => ({ data: new Uint8Array(PNG), mimeType: "image/png" }),
			readText: async () => "",
			readMacFileUrls: async () => [],
			isTerminalLocal: () => true,
		});
		const read = vi.fn(() => input.handleImagePaste());
		Object.assign(h.ctx, {
			handleImagePaste: read,
			handleImagePathPaste: (path: string) => input.handleImagePathPaste(path),
		});
		return {
			...h,
			async pasteImage() {
				h.term.paste("");
				expect(await read.mock.results.at(-1)?.value).toBe(true);
			},
		};
	}

	/** Open an option note, then wait for the real clipboard operation to finish. */
	async function pasteIntoNote(h: { press(key: string): void; pasteImage(): Promise<void> }) {
		h.press("n");
		await flushMicrotasks();
		await h.pasteImage();
	}

	it("attaches a pasted image to an ask note", async () => {
		const h = imageHarness();
		const pending = h.controller.showAskDialog(confirmQuestion, { acceptImages: true });
		await pasteIntoNote(h);
		h.term.type(" see");
		h.press("enter");
		await flushMicrotasks();
		expect(h.ctx.promptPasteTarget).toBeUndefined();
		h.press("enter");
		const result = await pending;
		const answer = result?.kind === "submit" ? result.results[0] : undefined;
		expect(answer?.note).toMatch(/^\[Image #1[^\]]*\] see$/);
		expect(answer?.noteImages).toHaveLength(1);
	});

	it("attaches a pasted image to a form option's note", async () => {
		const h = imageHarness();
		const pending = h.controller.showFormDialog(formHtml, { acceptImages: true });
		await pasteIntoNote(h);
		h.press("enter");
		expect(h.ctx.promptPasteTarget).toBeUndefined();
		h.press("tab", "enter");
		const result = await pending;
		expect(result?.notes?.[0]?.text).toMatch(/^\[Image #1[^\]]*\]$/);
		expect(result?.notes?.[0]?.images).toHaveLength(1);
	});

	it("attaches a pasted image to a form free-text answer", async () => {
		const h = imageHarness();
		const pending = h.controller.showFormDialog(`<form><label>Notes <input name="notes"></label></form>`, {
			acceptImages: true,
		});
		await flushMicrotasks();
		expect(h.ctx.promptPasteTarget).toBeDefined();
		await h.pasteImage();
		h.term.type(" backup");
		h.press("enter");
		const result = await pending;
		expect(result?.data.notes).toMatch(/^\[Image #1[^\]]*\] backup$/);
		expect(result?.images?.get("notes")).toHaveLength(1);
	});
});

describe("ExtensionUiController editor UI", () => {
	it("hands the terminal to the external editor from an editor dialog and takes its text back", async () => {
		const h = makeHarness();
		const ui = await h.init();
		let suspended = false;
		h.ctx.suspend = async run => {
			suspended = true;
			try {
				return await run();
			} finally {
				suspended = false;
			}
		};
		let ranSuspended: boolean | undefined;
		spyOn(externalEditor, "getEditorCommand").mockReturnValue("vim");
		const openInEditor = spyOn(externalEditor, "openInEditor").mockImplementation(async (_command, text) => {
			ranSuspended = suspended;
			return `${text} world`;
		});

		const pending = ui.editor("Focus", "hello");
		await flushMicrotasks();
		h.press("ctrl+g");
		await flushMicrotasks();
		expect(openInEditor).toHaveBeenCalledWith("vim", "hello");
		// omp must not draw over the editor or read its keys while it runs.
		expect(ranSuspended).toBe(true);
		h.press("ctrl+q");
		expect(await pending).toBe("hello world");
	});

	it("pastes and sets the composer's text and bridges autocomplete providers (#4919)", async () => {
		const h = makeHarness();
		const ui = await h.init();
		ui.pasteToEditor("hello");
		ui.pasteToEditor(" world");
		expect(h.composer.text()).toBe("hello world");
		expect(ui.getEditorText()).toBe("hello world");
		ui.setEditorText("replaced");
		expect(h.composer.text()).toBe("replaced");

		const factory = (current: unknown) => current as never;
		ui.addAutocompleteProvider(factory);
		expect(h.ctx.addAutocompleteProvider).toHaveBeenCalledWith(factory);
	});

	it("exposes the composer hooks: key handlers run before the composer's bindings", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const seen: string[] = [];
		const remove = ui.composer!.addKeyHandler(key => {
			seen.push(key.id);
			return key.id === "x";
		});
		h.term.type("xy");
		expect(seen).toEqual(["x", "y"]);
		expect(h.composer.text()).toBe("y");
		remove();
		h.term.type("x");
		expect(seen).toEqual(["x", "y"]);
	});

	it("reports the composer's Vim mode, pending command and Visual selection to extensions (#20861)", async () => {
		const h = makeHarness();
		const ui = await h.init();
		expect(ui.composer!.vimState()).toEqual({ mode: null, pending: "", selectedLines: 0 });
		const seen: ExtensionComposerVimState[] = [];
		const remove = ui.composer!.onVimChange(state => seen.push(state));
		expect(seen).toEqual([]);
		h.composer.setVim(true);
		h.composer.setText("one\ntwo");
		h.term.press("escape");
		expect(ui.composer!.vimState().mode).toBe("normal");
		h.term.type("2");
		expect(ui.composer!.vimState().pending).toBe("2");
		h.term.press("escape");
		h.term.type("gg");
		h.term.type("V");
		h.term.type("j");
		expect(ui.composer!.vimState()).toEqual({ mode: "visual-line", pending: "", selectedLines: 2 });
		expect(seen.at(-1)).toEqual({ mode: "visual-line", pending: "", selectedLines: 2 });
		expect(seen.some(state => state.pending === "2")).toBe(true);
		h.composer.setVim(false);
		expect(seen.at(-1)).toEqual({ mode: null, pending: "", selectedLines: 0 });
		const count = seen.length;
		remove();
		h.composer.setVim(true);
		expect(seen).toHaveLength(count);
	});

	it("keeps keys working when a Vim listener throws, and drops listeners on session teardown (#20861)", async () => {
		const h = makeHarness();
		const ui = await h.init();
		let calls = 0;
		ui.composer!.onVimChange(() => {
			calls += 1;
			throw new Error("listener bug");
		});
		h.composer.setVim(true);
		h.composer.setText("one");
		h.term.press("escape");
		expect(ui.composer!.vimState().mode).toBe("normal");
		expect(calls).toBeGreaterThan(0);
		const seen = calls;
		h.controller.clearExtensionTerminalInputListeners();
		h.composer.setVim(false);
		expect(calls).toBe(seen);
	});

	it("shows line and view widgets above and below the composer", async () => {
		const h = makeHarness();
		const ui = await h.init();
		ui.setWidget("lines", ["first widget line"]);
		ui.setWidget("rows", () => ({ render: () => ["rows widget"] }), { placement: "belowEditor" });
		expect(h.screen()).toContain("first widget line");
		expect(h.screen()).toContain("rows widget");
		expect(h.ctx.hud.widgets.above().map(entry => entry.key)).toEqual(["lines"]);
		expect(h.ctx.hud.widgets.below().map(entry => entry.key)).toEqual(["rows"]);
		ui.setWidget("lines", undefined);
		expect(h.ctx.hud.widgets.above()).toEqual([]);
		expect(h.screen()).not.toContain("first widget line");
	});

	it("reports a widget content that is not a factory instead of crashing the session", async () => {
		const h = makeHarness();
		const ui = await h.init();
		ui.setWidget("bad", { render: () => ["nope"] } as never);
		expect(h.ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining('widget "bad" failed to render'));
		expect(h.ctx.hud.widgets.above().map(entry => entry.key)).not.toContain("bad");
		h.screen();
	});

	it("reports a throwing widget factory once instead of crashing the session", async () => {
		const h = makeHarness();
		const ui = await h.init();
		ui.setWidget("bad", () => {
			throw new Error("boom");
		});
		h.screen();
		h.screen();
		expect(h.ctx.showWarning).toHaveBeenCalledTimes(1);
		expect(h.ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining('widget "bad" failed to render: boom'));
	});

	it("hands raw terminal input to extension listeners, which can consume it", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const seen: string[] = [];
		const stop = ui.onTerminalInput(data => {
			seen.push(data);
			return data === "a" ? { consume: true } : undefined;
		});
		h.term.type("ab");
		h.term.paste("pasted");
		expect(seen).toEqual(["a", "b", "\x1b[200~pasted\x1b[201~"]);
		expect(h.composer.text()).toStartWith("b");
		stop();
		h.term.type("c");
		expect(seen).toHaveLength(3);
	});

	it("feeds a listener's rewritten input to older listeners and the focused composer", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const older: string[] = [];
		ui.onTerminalInput(data => {
			older.push(data);
			return undefined;
		});
		ui.onTerminalInput(data => (data === "x" ? { data: "yz" } : data === "q" ? { data: "" } : undefined));
		h.term.type("axq");
		expect(older).toEqual(["a", "y", "z"]);
		expect(h.composer.text()).toStartWith("ayz");
		expect(h.composer.text()).not.toContain("q");
	});
});

describe("ExtensionUiController custom view", () => {
	it("mounts a rows view in the composer's place with the keys; done resolves and restores the composer", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const typed: string[] = [];
		let finish: ((value: string) => void) | undefined;
		const pending = ui.custom<string>((_ui, _theme, _kb, done) => {
			finish = done;
			return {
				render: width => [`custom view ${width}`],
				handleInput: data => typed.push(data),
			} satisfies ExtensionRows;
		});
		await flushMicrotasks();
		expect(h.ctx.showEditorAreaDialog).toHaveBeenCalledTimes(1);
		expect(h.screen()).toContain("custom view");
		h.term.type("q");
		expect(typed).toEqual(["q"]);
		finish!("answer");
		expect(await pending).toBe("answer");
		expect(h.composerFocused()).toBe(true);
		expect(h.screen()).not.toContain("custom view");
	});

	it("shows an overlay and hands its handle to onHandle", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const onHandle = vi.fn();
		void ui.custom<void>(() => ({ render: () => ["overlay view"] }), { overlay: true, onHandle });
		await flushMicrotasks();
		expect(h.ctx.shell.overlays.open()).toBe(true);
		const handle = onHandle.mock.calls[0]![0] as ExtensionOverlayHandle;
		expect(handle.closed).toBe(false);
		expect(handle.isFocused()).toBe(true);
		h.ctx.shell.focus(h.composer.field);
		expect(handle.isFocused()).toBe(false);
		handle.close();
		expect(handle.closed).toBe(true);
		expect(h.ctx.shell.overlays.open()).toBe(false);
	});

	it("keeps Esc in a fullscreen extension until it closes, then gives the keys to the waiting form", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const view = ui.custom<void>(
			(_ui, _theme, _kb, done) => ({
				render: () => ["Reader"],
				handleInput: data => {
					if (data === "\x1b") done();
				},
			}),
			{ overlay: true, fullscreen: true },
		);
		await flushMicrotasks();
		const form = h.controller.showFormDialog(formHtml);
		h.term.press("escape", { text: "\x1b" });
		expect(h.ctx.shell.overlays.open()).toBe(false);
		await view;
		h.press("down", "space", "tab", "enter");
		expect(await form).toEqual({ data: { db: "postgres" } });
		expect(h.composerFocused()).toBe(true);
	});

	it("captures wheel input for a fullscreen canvas and restores terminal mouse reporting on close", async () => {
		const ctx = createInteractiveModeContext();
		const term = memoryTerminal({ columns: 40, rows: 10 });
		await ctx.shell.start({ theme: currentTheme, native: false, driver: term.options });
		try {
			const seen: MouseEvent[] = [];
			const start = term.output.length;
			const shown = new ExtensionUiController(ctx).showHookCustom<void>(
				(_ui, _theme, _keys, done) =>
					new UiNode("row", {
						children: [
							new UiNode("text", { text: "Nav", basis: 4 }),
							new UiNode("canvas", {
								basis: 20,
								paint: () => ["Reader", "Pinned prompt"],
								onMouse: (event: MouseEvent) => {
									seen.push(event);
									return true;
								},
							}),
						],
						onKey: (key: KeyEvent) => {
							if (key.id !== "q") return false;
							done();
							return true;
						},
					}),
				{ overlay: true, fullscreen: true, mouse: "click" },
			);
			await flushMicrotasks();
			await ctx.shell.nextFrame();
			expect(term.output.slice(start).join("")).toContain("\x1b[?1000h\x1b[?1006h");

			// The centered two-row view starts at screen row 5; the canvas starts at column 5.
			term.feed("\x1b[<69;1;6M");
			term.feed("\x1b[<69;7;6M");
			expect(seen).toEqual([{ action: "press", button: "wheel-down", row: 1, col: 2, mods: ["shift"] }]);

			const closing = term.output.length;
			term.feed("q");
			await shown;
			await ctx.shell.nextFrame();
			expect(term.output.slice(closing).join("")).toContain("\x1b[?1000l\x1b[?1006l");
		} finally {
			ctx.shell.overlays.closeAll();
			await ctx.shell.stop();
			ctx.shell.surface.dispose();
		}
	});

	it("rejects when a custom factory fails, leaving the composer in place", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const failure = new Error("custom factory failed");
		await expect(ui.custom(() => Promise.reject(failure))).rejects.toBe(failure);
		expect(h.ctx.showEditorAreaDialog).not.toHaveBeenCalled();
		expect(h.composerFocused()).toBe(true);
	});

	it("aborts a pending custom factory and disposes its late rows", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const abort = new AbortController();
		const factory = Promise.withResolvers<ExtensionRows>();
		const rows = { render: () => ["late"], dispose: vi.fn() };
		const pending = ui.custom(() => factory.promise, { signal: abort.signal });
		h.composer.setText("draft typed while factory is pending");
		abort.abort();
		await expect(pending).rejects.toBe(abort.signal.reason);
		factory.resolve(rows);
		await flushMicrotasks();
		expect(rows.dispose).toHaveBeenCalledTimes(1);
		expect(h.ctx.showEditorAreaDialog).not.toHaveBeenCalled();
		expect(h.composer.text()).toBe("draft typed while factory is pending");
	});
});

describe("ExtensionUiController tool approval", () => {
	const prompt = {
		full: "Allow tool: bash\nCommand: rm -rf build",
		compact: "Allow tool: bash\nCommand: rm -rf build",
	};
	let now = 1_000;
	beforeEach(() => {
		now = 1_000;
		spyOn(Date, "now").mockImplementation(() => now);
	});

	/** A harness steering on submit with one approval shown and its arming delay elapsed. */
	function approving(extra: object = {}, settings?: Settings) {
		const h = makeHarness(settings);
		h.steerOnSubmit();
		const pending = h.controller.showCollabAwareApproval({ ...prompt, ...extra });
		now = 2_000;
		return { h, pending };
	}

	it("lists the choices over the live composer: the arrows and Enter take the session approval", async () => {
		const { h, pending } = approving({ session: "Approve bash for this session" });
		expect(h.approvalSlot()).toBe(true);
		expect(h.composerFocused()).toBe(false);
		h.press("down", "enter");
		expect(await pending).toBe("session");
		expect(h.approvalSlot()).toBe(false);
		expect(h.composerFocused()).toBe(true);
	});

	it.each([
		["terminal", "default"],
		["drawn", "strict"],
	] as const)("keeps the %s caret on the draft with %s approval keys", async (caret, keys) => {
		const { h, pending } = approving({}, Settings.isolated({ "tools.approvalKeys": keys }));
		try {
			h.composer.setCaret(caret);
			h.term.type("ab");
			const row = h.term.screen().findIndex(line => line.includes("ab"));
			const start = h.term.screen()[row]!.indexOf("ab");
			expect(h.term.cursor()).toEqual(caret === "terminal" ? { row, col: start + 2 } : null);
			expect(h.term.screen()[row]!.includes("ab▏")).toBe(caret === "drawn");
			h.press("left");
			expect(h.term.cursor()).toEqual(caret === "terminal" ? { row, col: start + 1 } : null);
			expect(h.term.rows()[row]!.includes("\x1b[7mb\x1b[27m")).toBe(caret === "drawn");
			h.term.type("x");
			h.press("enter");
			if (keys === "strict") {
				expect(h.steering()).toEqual([]);
				expect(h.composer.text()).toBe("axb");
				expect(h.term.cursor()).toBeNull();
				expect(h.term.rows()[row]).toContain("ax\x1b[7mb\x1b[27m");
				h.press("escape");
				expect(await pending).toBe("deny");
			} else {
				expect(await pending).toBe("deny");
				expect(h.steering()).toEqual(["axb"]);
			}
		} finally {
			h.term.dispose();
		}
	});

	it("hides the approval draft caret when focus leaves, and restores it when an overlay closes", async () => {
		const { h, pending } = approving();
		try {
			h.term.type("draft");
			const cursor = h.term.cursor();
			expect(cursor).not.toBeNull();
			const overlay = h.ctx.shell.overlays.show(() => new UiNode("text", { text: "Nested view" }));
			h.term.render();
			expect(h.term.cursor()).toBeNull();
			overlay.close();
			h.term.render();
			expect(h.term.cursor()).toEqual(cursor);
			h.press("escape");
			expect(await pending).toBe("deny");
			// Closing hands focus back to the composer, whose own caret stays at the draft's end.
			expect(h.composerFocused()).toBe(true);
			h.term.render();
			const row = h.term.screen().findIndex(line => line.includes("draft"));
			expect(h.term.cursor()).toEqual({ row, col: h.term.screen()[row]!.indexOf("draft") + 5 });
		} finally {
			h.term.dispose();
		}
	});

	it("steers with bracketed paste on Enter instead of approving the armed default", async () => {
		const { h, pending } = approving();
		h.term.paste("don't run that");
		expect(h.composer.text()).toBe("don't run that");
		h.term.press("enter", { kind: "release" });
		expect(h.steering()).toEqual([]);
		expect(h.approvalSlot()).toBe(true);
		h.press("enter");
		expect(await pending).toBe("deny");
		expect(h.steering()).toEqual(["don't run that"]);
	});

	it.each(["Escape", "Deny button", "Deny choice"])("%s denies without sending or clearing the draft", async how => {
		const { h, pending } = approving();
		h.term.type("unfinished");
		const dialog = h.ctx.shell.focused()!;
		const child = (key: string) => dialog.children().find(node => node.key() === key)!;
		if (how === "Escape") h.press("escape");
		else if (how === "Deny button") {
			const actions = child("actions");
			const deny = actions.children().find(node => node.key() === "deny")!;
			bubbleEvent([dialog, actions, deny], { type: "action", key: "ask/actions/deny", act: "deny", mods: [] });
		} else bubbleEvent([dialog, child("choices")], { type: "select", key: "ask/choices", item: "deny" });
		expect(await pending).toBe("deny");
		expect(h.steering()).toEqual([]);
		expect(h.composer.text()).toBe("unfinished");
		expect(h.composerFocused()).toBe(true);
	});

	it("edits chips atomically and clears on Ctrl+C before returning Enter to the empty approval", async () => {
		const h = makeHarness();
		h.steerOnSubmit();
		h.composer.setText("keep ");
		h.composer.insertTextAttachment("discard this attachment");
		// Composer-slot shortcuts must not intercept edits while a dialog owns that slot.
		h.composer.addKeyHandler(key => key.id === "backspace");
		const pending = h.controller.showCollabAwareApproval(prompt);
		now = 2_000;
		h.press("left", "backspace"); // Before the space after the chip.
		expect(h.composer.chips()).toHaveLength(0);
		expect(h.composer.text()).toBe("keep  ");
		h.term.press("ctrl+c", { kind: "release" });
		expect(h.composer.text()).toBe("keep  ");
		h.press("ctrl+c");
		expect(h.composer.text()).toBe("");
		expect(h.approvalSlot()).toBe(true);
		h.press("enter");
		expect(await pending).toBe("once");
		expect(h.steering()).toEqual([]);
	});

	it("holds an armed Enter behind a pending clipboard paste while the approval owns the composer", async () => {
		const h = makeHarness();
		Object.assign(h.ctx.session, { prewarmModelConnection: () => {} });
		const clipboard = Promise.withResolvers<string>();
		new InputController(h.ctx, {
			readMacFileUrls: async () => [],
			readImage: async () => null,
			readText: () => clipboard.promise,
			isTerminalLocal: () => true,
		}).setupKeyHandlers();
		h.steerOnSubmit();
		const pending = h.controller.showCollabAwareApproval(prompt);
		now = 2_000;
		h.term.paste("");
		h.press("enter");
		expect(h.approvalSlot()).toBe(true);
		clipboard.resolve("stop this call");
		expect(await pending).toBe("deny");
		expect(h.steering()).toEqual(["stop this call"]);
	});

	it("owns the composer while mounted; a steer typed there denies the call and goes ahead of earlier steers", async () => {
		const h = makeHarness();
		// A steer queued before the prompt appeared does not answer it.
		h.queueSteer("earlier message");
		h.steerOnSubmit();
		const pending = h.controller.showCollabAwareApproval(prompt);
		expect(h.ctx.composerOwner?.node).toBe(h.ctx.shell.focused()!);
		expect(h.ctx.composerOwner?.owns()).toBe(true);
		expect(h.ctx.approvalOwnsComposer).toBe(true);
		// An Enter as the prompt appears is ignored: the dialog stays up.
		h.press("enter");
		expect(h.approvalSlot()).toBe(true);
		h.term.type("keep the build dir");
		h.press("enter");
		expect(await pending).toBe("deny");
		expect(h.approvalSlot()).toBe(false);
		expect(h.composerFocused()).toBe(true);
		expect(h.ctx.composerOwner).toBeUndefined();
		expect(h.ctx.approvalOwnsComposer).toBe(false);
		// One-at-a-time delivery takes the head at the batch boundary: the denying steer goes first.
		expect(h.steering()).toEqual(["keep the build dir", "earlier message"]);
	});

	it("one steer denies every approval of its batch, queued or requested later, until it is delivered", async () => {
		const h = makeHarness();
		h.steerOnSubmit();
		const first = h.controller.showCollabAwareApproval(prompt);
		const second = h.controller.showCollabAwareApproval({ ...prompt, full: "Allow tool: write" });
		h.term.type("stop");
		h.press("enter");
		expect(await first).toBe("deny");
		expect(await second).toBe("deny");
		expect(h.approvalSlot()).toBe(false);
		expect(await h.controller.showCollabAwareApproval(prompt)).toBe("deny");
		h.agent.clearSteeringQueue();
		void h.controller.showCollabAwareApproval(prompt);
		expect(h.approvalSlot()).toBe(true);
	});

	describe("a key bound to approve and to queue", () => {
		const key = "ctrl+q";
		/** A running turn whose composer queues through the real key and follow-up path; `ask` opens the approval. */
		function composing(draft?: (composer: InteractiveModeContext["composer"]) => void, settings?: Settings) {
			const h = makeHarness(settings);
			const queued = vi.fn(
				async (_text: string, _options?: { images?: unknown[]; streamingBehavior?: string }) => true,
			);
			Object.assign(h.ctx.session, { isStreaming: true, prompt: queued, prewarmModelConnection: () => {} });
			const input = new InputController(h.ctx);
			Object.assign(h.ctx, {
				handleFollowUp: (key?: string) => input.handleFollowUp(key),
				withLocalSubmission: (_text: string, submit: () => Promise<unknown>) => submit(),
			});
			input.setupKeyHandlers();
			draft?.(h.composer);
			return { h, queued, ask: () => h.controller.showCollabAwareApproval(prompt) };
		}

		/** The same with the approval shown over it and its arming delay elapsed. */
		function queueing(draft?: (composer: InteractiveModeContext["composer"]) => void, settings?: Settings) {
			const { h, queued, ask } = composing(draft, settings);
			const pending = ask();
			now = 2_000;
			return { h, pending, queued };
		}

		const image = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
		it.each<[string, (composer: InteractiveModeContext["composer"]) => void, string]>([
			["typed text", composer => composer.setText("also run the tests"), "also run the tests"],
			[
				"a pasted block alone",
				composer => composer.insertTextAttachment("line one\nline two"),
				"line one\nline two",
			],
			["an image alone", composer => composer.attachImage(image), "<IMG"],
			[
				// Its text is filled in only when the session sends it.
				"a protected secret alone",
				composer => composer.insertRichText([{ type: "secret", id: "paste-1", ephemeral: true, n: 1 }]),
				"",
			],
		])("queues %s from before the prompt and leaves the call waiting", async (_name, draft, sent) => {
			const { h, pending, queued } = queueing(draft);
			h.press(key);
			await h.ctx.composer.whenAttached();
			await flushMicrotasks();
			expect(queued).toHaveBeenCalledTimes(1);
			const [text, options] = queued.mock.calls[0]!;
			expect(text).toStartWith(sent);
			expect(options?.streamingBehavior).toBe("followUp");
			expect(options?.images ?? []).toHaveLength(sent === "<IMG" ? 1 : 0);
			expect(h.composer.text()).toBe("");
			expect(h.approvalSlot()).toBe(true);
			h.press("escape");
			expect(await pending).toBe("deny");
		});

		it.each(["default", "strict"] as const)("queues text typed into the open prompt with %s keys", async keys => {
			const { h, pending, queued } = queueing(undefined, Settings.isolated({ "tools.approvalKeys": keys }));
			h.term.type("use the staging folder");
			h.press(key);
			await flushMicrotasks();
			expect(queued.mock.calls.map(call => call[0])).toEqual(["use the staging folder"]);
			expect(h.approvalSlot()).toBe(true);
			h.press("escape");
			expect(await pending).toBe("deny");
		});

		it("queues a draft recalled from history", async () => {
			const { h, pending, queued } = queueing(composer => {
				composer.addToHistory("run it again");
				composer.handleDraftKey({ id: "up", kind: "press", raw: "\x1b[A" });
			});
			expect(h.composer.text()).toBe("run it again");
			h.press(key);
			await flushMicrotasks();
			expect(queued.mock.calls.map(call => call[0])).toEqual(["run it again"]);
			expect(h.approvalSlot()).toBe(true);
			h.press("escape");
			expect(await pending).toBe("deny");
		});

		it("queues to the asking session while an agent's view is open", async () => {
			const { h, pending, queued } = queueing(composer => composer.setText("check the logs first"));
			Object.assign(h.ctx, { focusedAgentId: "Worker" });
			h.press(key);
			await flushMicrotasks();
			expect(queued.mock.calls.map(call => call[0])).toEqual(["check the logs first"]);
			expect(h.approvalSlot()).toBe(true);
			h.press("escape");
			expect(await pending).toBe("deny");
		});

		describe("held or pressed again", () => {
			interface Harness {
				readonly term: TestTerminal;
				readonly composer: Composer;
				press(...keys: string[]): void;
				screen(): string;
			}
			beforeEach(() => void vi.useFakeTimers());
			afterEach(() => void vi.useRealTimers());

			// Fake timers own the clock here, arming delay included.
			const pass = (ms: number) => void vi.advanceTimersByTime(ms);
			const click = (h: Harness) => h.term.mouse({ row: 0, col: 0, button: "left", action: "press", mods: [] });
			const other = "ctrl+enter";
			/** The hint for `id` as the terminal shows it. */
			const approves = (h: Harness, id: string) =>
				(
					/[^·│]* approve/.exec(
						h
							.screen()
							.split("\n")
							.find(line => line.includes(" deny ·")) ?? "",
					)?.[0] ?? ""
				).includes(id === "ctrl+q" ? "Q" : "⏎");

			async function afterQueueing() {
				const run = queueing(composer => composer.setText("also run the tests"));
				pass(1_000);
				run.h.press(key);
				await flushMicrotasks();
				expect(run.queued).toHaveBeenCalledTimes(1);
				expect(run.h.composer.text()).toBe("");
				return run;
			}

			it("approves at once when a later draft was typed and cleared", async () => {
				const { h, pending, queued } = await afterQueueing();
				h.term.type("never mind");
				h.press("ctrl+c");
				expect(h.composer.text()).toBe("");
				expect(approves(h, key)).toBe(true);
				h.press(key);
				expect(await pending).toBe("once");
				expect(queued).toHaveBeenCalledTimes(1);
			});

			it("approves after the rest, which clearing a later draft does not restart", async () => {
				const { h, pending } = await afterQueueing();
				pass(2_000);
				h.composer.setText("restored");
				h.composer.clearDraft();
				h.press(key);
				expect(await pending).toBe("once");
			});

			it.each([
				["another key", (h: Harness) => h.press("left")],
				["a blank paste", (h: Harness) => h.term.paste(" ")],
				["a click", click],
			])("approves at once after %s", async (_name, act) => {
				const { h, pending } = await afterQueueing();
				act(h);
				h.press(key);
				expect(await pending).toBe("once");
			});

			it("lets the other approve key approve at once", async () => {
				const { h, pending } = await afterQueueing();
				h.press(other);
				expect(await pending).toBe("once");
			});

			// Without reported event types an auto-repeat arrives as a plain press, first after the OS repeat delay.
			it.each([
				["repeat", 5_000],
				["press", 1_800],
			] as const)("never approves while held, as a %s first after %d ms", async (kind, delay) => {
				const { h, pending, queued } = await afterQueueing();
				pass(delay);
				for (let i = 0; i < 100; i++) {
					h.term.press(key, { kind });
					pass(33);
				}
				await flushMicrotasks();
				expect(h.approvalSlot()).toBe(true);
				expect(queued).toHaveBeenCalledTimes(1);
				pass(2_000);
				h.press(key);
				expect(await pending).toBe("once");
			});

			it.each([
				["at its first repeat once armed", 500, (_h: Harness) => {}],
				[
					"on the next press after a repeat before the prompt armed",
					100,
					(h: Harness) => {
						h.term.press(key, { kind: "release" });
						pass(200);
						h.press(key);
					},
				],
			])("approves with nothing queued, %s", async (_name, delay, then) => {
				const { h, queued, ask } = composing();
				const pending = ask();
				pass(300);
				h.press(key);
				pass(delay);
				h.term.press(key, { kind: "repeat" });
				then(h);
				expect(h.approvalSlot()).toBe(false);
				expect(await pending).toBe("once");
				expect(queued).not.toHaveBeenCalled();
			});

			it("approves at the first repeat of a new press made after the rest", async () => {
				const { h, queued, ask } = composing(composer => composer.setText("also run the tests"));
				h.press(key);
				await flushMicrotasks();
				h.term.press(key, { kind: "release" });
				pass(2_000);
				const pending = ask();
				pass(300);
				h.press(key);
				pass(500);
				h.term.press(key, { kind: "repeat" });
				expect(h.approvalSlot()).toBe(false);
				expect(await pending).toBe("once");
				expect(queued).toHaveBeenCalledTimes(1);
			});

			/** Auto-repeats of the held key, as plain presses. */
			const hold = (h: Harness, ms: number) => {
				for (let held = 0; held < ms; held += 33) {
					h.press(key);
					pass(33);
				}
			};
			it.each([
				["before the first repeat", () => pass(100)],
				[
					"between repeats",
					(h: Harness) => {
						pass(660);
						hold(h, 3_000);
					},
				],
			])("never approves a call that appears while it is held, %s", async (_name, until) => {
				const { h, queued, ask } = composing(composer => composer.setText("also run the tests"));
				h.press(key);
				await flushMicrotasks();
				expect(queued).toHaveBeenCalledTimes(1);
				until(h);
				const pending = ask();
				pass(560);
				hold(h, 3_000);
				expect(h.approvalSlot()).toBe(true);
				expect(approves(h, key)).toBe(false);
				pass(2_000);
				h.press(key);
				expect(await pending).toBe("once");
				expect(queued).toHaveBeenCalledTimes(1);
			});

			it.each([
				["keys", (h: Harness) => h.press("a", "backspace")],
				[
					"dictated text came and went",
					(h: Harness) => {
						h.composer.commitVolatileText("never mind");
						h.composer.clearDraft();
					},
				],
				[
					"an edit Tern reports",
					(h: Harness) => {
						const edit = { type: "edit", key: "input", from: 0, cursor: 0 } as const;
						bubbleEvent([h.composer.field], { ...edit, to: 0, text: "a", cursor: 1, len: 1 });
						bubbleEvent([h.composer.field], { ...edit, to: 1, text: "", len: 0 });
					},
				],
			])("approves a call that appears after %s in the composer", async (_name, act) => {
				const { h, ask } = composing(composer => composer.setText("also run the tests"));
				h.press(key);
				await flushMicrotasks();
				act(h);
				expect(h.composer.text()).toBe("");
				const pending = ask();
				pass(500);
				h.press(key);
				expect(await pending).toBe("once");
			});

			it.each([
				["lands", 1],
				["fails", 0],
			] as const)(
				"does not approve with a second press made before the call appeared, once the image %s",
				async (how, sent) => {
					let load!: AttachmentLoad;
					const { h, queued, ask } = composing(composer => {
						load = composer.beginAttachment("image");
					});
					h.press(key);
					pass(50);
					h.press(key);
					pass(50);
					const pending = ask();
					pass(900);
					if (how === "lands") load.land(image, undefined, undefined);
					else load.fail();
					await flushMicrotasks();
					expect(h.composer.text().trim()).toBe("");
					expect(queued).toHaveBeenCalledTimes(sent);
					expect(h.approvalSlot()).toBe(true);
					pass(2_000);
					h.press(key);
					expect(await pending).toBe("once");
				},
			);

			it("hints approve only for keys that approve now", async () => {
				const { h, pending } = await afterQueueing();
				expect([approves(h, key), approves(h, other)]).toEqual([false, true]);
				pass(1_900);
				h.press(key);
				pass(1_900);
				expect(approves(h, key)).toBe(false);
				pass(100);
				expect([approves(h, key), approves(h, other)]).toEqual([true, true]);
				h.term.press(key, { kind: "repeat" });
				expect(approves(h, key)).toBe(false);
				pass(2_000);
				h.press(key);
				expect(await pending).toBe("once");
			});

			it("rests from when a draft that waited for its attachment leaves", async () => {
				let load!: AttachmentLoad;
				const { h, pending, queued } = queueing(composer => {
					load = composer.beginAttachment("image");
				});
				pass(1_000);
				h.press(key);
				pass(10_000);
				click(h);
				expect(queued).not.toHaveBeenCalled();
				load.land(image, undefined, undefined);
				await flushMicrotasks();
				expect(queued).toHaveBeenCalledTimes(1);
				h.press(key);
				expect(h.approvalSlot()).toBe(true);
				expect(approves(h, key)).toBe(false);
				pass(2_000);
				h.press(key);
				expect(await pending).toBe("once");
			});
		});

		it("treats only whitespace as an empty composer: hints approve, queues nothing and approves", async () => {
			const { h, pending, queued } = queueing(composer => composer.setText("  \n "));
			expect(h.screen()).toContain(" approve");
			expect(h.screen()).not.toContain(" queue");
			h.press(key);
			expect(await pending).toBe("once");
			expect(queued).not.toHaveBeenCalled();
		});

		it("treats a collapsed paste of only line breaks as an empty composer", async () => {
			const { h, pending, queued } = queueing();
			h.term.paste("\n".repeat(12));
			expect(h.composer.chipRanges()).toHaveLength(1);
			expect(h.screen()).toContain(" approve");
			expect(h.screen()).not.toContain(" queue");
			h.press(key);
			await flushMicrotasks();
			expect(queued).not.toHaveBeenCalled();
			expect(h.approvalSlot()).toBe(false);
			expect(await pending).toBe("once");
		});

		it("does not approve on Enter or deny on Ctrl+C with only whitespace in the composer", async () => {
			const { h, pending, queued } = queueing(composer => composer.setText("  "));
			h.press("enter");
			await flushMicrotasks();
			expect(h.approvalSlot()).toBe(true);
			h.composer.setText("  ");
			h.press("ctrl+c");
			await flushMicrotasks();
			expect(h.approvalSlot()).toBe(true);
			expect(h.composer.text()).toBe("");
			expect(queued).not.toHaveBeenCalled();
			h.press("escape");
			expect(await pending).toBe("deny");
		});

		it("approves with an empty composer once armed, also after an attached image was removed", async () => {
			const h = makeHarness();
			const first = h.controller.showCollabAwareApproval(prompt);
			h.press(key);
			expect(h.approvalSlot()).toBe(true);
			now = 2_000;
			h.press(key);
			expect(await first).toBe("once");
			const second = queueing(composer => composer.attachImage(image));
			// The space after the chip, then the chip.
			second.h.press("backspace", "backspace");
			expect(second.h.composer.text()).toBe("");
			now = 4_000;
			second.h.press(key);
			expect(await second.pending).toBe("once");
			expect(second.queued).not.toHaveBeenCalled();
		});

		it("approves by click while a draft exists and keeps the draft", async () => {
			const { h, pending, queued } = queueing(composer => composer.setText("unfinished"));
			const dialog = h.ctx.shell.focused()!;
			const actions = dialog.children().find(node => node.key() === "actions")!;
			const approve = actions.children().find(node => node.key() === "approve")!;
			bubbleEvent([dialog, actions, approve], {
				type: "action",
				key: "ask/actions/approve",
				act: "approve",
				mods: [],
			});
			expect(await pending).toBe("once");
			expect(h.composer.text()).toBe("unfinished");
			expect(queued).not.toHaveBeenCalled();
		});
	});

	it("follows custom keys: one bound to both queues a draft, one bound only to approve still approves", async () => {
		const keybindings = KeybindingsManager.inMemory({
			"app.approval.approve": ["alt+y", "alt+j"],
			"app.message.followUp": ["alt+j"],
		});
		setKeybindings(keybindings);
		try {
			const h = makeHarness();
			const handleFollowUp = vi.fn(async () => h.composer.clearDraft());
			Object.assign(h.ctx, { keybindings, handleFollowUp });
			h.composer.setText("draft");
			const pending = h.controller.showCollabAwareApproval(prompt);
			now = 2_000;
			h.press("alt+j");
			expect(handleFollowUp).toHaveBeenCalledTimes(1);
			expect(h.approvalSlot()).toBe(true);
			h.composer.setText("draft");
			now += 100;
			h.press("alt+y");
			expect(await pending).toBe("once");
			expect(h.composer.text()).toBe("draft");
		} finally {
			setKeybindings(KeybindingsManager.inMemory());
		}
	});

	it.each(["default", "strict"] as const)("hints what the keys do with and without a draft (%s)", keys => {
		const { h } = approving({}, Settings.isolated({ "tools.approvalKeys": keys }));
		try {
			expect(h.screen()).toMatch(/Ctrl\+Q\S* approve|⌃Q\S* approve/i);
			expect(h.screen()).not.toContain(" queue");
			h.term.type("draft");
			expect(h.screen()).toMatch(/Ctrl\+Q\S* queue|⌃Q\S* queue/i);
			expect(h.screen()).not.toContain(" approve");
			h.press("ctrl+c");
			expect(h.screen()).toMatch(/Ctrl\+Q\S* approve|⌃Q\S* approve/i);
		} finally {
			h.term.dispose();
		}
	});

	it("denies when the countdown runs out", async () => {
		const h = makeHarness();
		const onTimeout = vi.fn();
		expect(await h.controller.showCollabAwareApproval(prompt, { timeout: 10, onTimeout })).toBe("deny");
		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(h.approvalSlot()).toBe(false);
	});
});

describe("ExtensionUiController hook dialogs", () => {
	it("mounts the selector in the composer's place and restores the composer when it settles", async () => {
		const h = makeHarness();
		const answer = h.controller.showHookSelector("Pick one", ["Alpha", "Beta"]);
		expect(h.ctx.hookSelector).toBeDefined();
		expect(h.composerFocused()).toBe(false);
		h.press("down", "enter");
		expect(await answer).toBe("Beta");
		expect(h.ctx.hookSelector).toBeUndefined();
		expect(h.composerFocused()).toBe(true);
	});

	it("serializes dialogs: a second one waits for the first", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const first = ui.confirm("First?", "one");
		const second = ui.input("Second?");
		expect(h.ctx.hookInput).toBeUndefined();
		h.press("enter");
		expect(await first).toBe(true);
		expect(h.ctx.hookInput).toBeDefined();
		h.term.type("typed");
		h.press("enter");
		expect(await second).toBe("typed");
		expect(h.composerFocused()).toBe(true);
	});

	it("queues a second selector instead of clobbering the open one, skipping it if it aborts before its turn", async () => {
		for (const abortQueuedFirst of [false, true]) {
			const h = makeHarness();
			const abortA = new AbortController();
			const abortB = new AbortController();
			const promiseA = h.controller.showHookSelector("A", ["a1", "a2"], { signal: abortA.signal });
			const dialogA = h.ctx.hookSelector!;
			const promiseB = h.controller.showHookSelector("B", ["b1", "b2"], { signal: abortB.signal });
			// Orphaning A by taking its place is the hang this prevents.
			expect(h.ctx.hookSelector).toBe(dialogA);
			if (abortQueuedFirst) {
				abortB.abort();
				expect(await promiseB).toBeUndefined();
				expect(h.ctx.hookSelector).toBe(dialogA);
			}
			abortA.abort();
			expect(await promiseA).toBeUndefined();
			expect(dialogA.closed).toBe(true);
			if (abortQueuedFirst) {
				expect(h.ctx.showEditorAreaDialog).toHaveBeenCalledTimes(1);
			} else {
				expect(h.ctx.hookSelector).toBeDefined();
				expect(h.ctx.hookSelector).not.toBe(dialogA);
				abortB.abort();
				expect(await promiseB).toBeUndefined();
			}
			expect(h.ctx.hookSelector).toBeUndefined();
			expect(h.composerFocused()).toBe(true);
		}
	});

	it.each([
		["confirmation", "hookSelector", false],
		["hook editor", "hookEditor", undefined],
	] as const)("dismisses a %s and restores the composer when its signal aborts", async (_label, slot, aborted) => {
		const h = makeHarness();
		const abort = new AbortController();
		const result =
			slot === "hookSelector"
				? h.controller.showHookConfirm("High-risk command", "Allow this command?", { signal: abort.signal })
				: h.controller.showHookEditor("Edit", "prefill", { signal: abort.signal });
		const dialog = h.ctx[slot]!;
		abort.abort();
		expect(await result).toBe(aborted);
		expect(dialog.closed).toBe(true);
		expect(h.ctx[slot]).toBeUndefined();
		expect(h.composerFocused()).toBe(true);
	});

	it("submits a prompt-style hook editor on Enter", async () => {
		const h = makeHarness();
		const result = h.controller.showHookEditor("Ask prompt", undefined, undefined, { promptStyle: true });
		h.term.type("answer");
		h.press("enter");
		expect(await result).toBe("answer");
	});
});

describe("ExtensionUiController OSC 7501 run status", () => {
	const report = (body: string) => `\x1b]7501;${body}\x1b\\`;
	const blocked = (kind: "permission" | "question", msg: string) =>
		report(`state=blocked:kind=${kind}:app=omp:msg=${Buffer.from(msg).toString("base64")}`);
	let writes: string[] = [];
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;

	beforeEach(() => {
		vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		writes = [];
		spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array));
			return true;
		});
		initProgramStatus();
		setProgramStatusEnabled(true);
		setRunStatus({ state: "working" });
		writes.length = 0;
	});

	afterEach(() => {
		disposeProgramStatus();
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		setTerminalHeadless(prevHeadless);
	});

	it("reports a hook confirm as blocked on permission until answered, also across a settled run", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const answer = ui.confirm("Run terraform apply?", "This changes production.");
		expect(writes).toEqual([blocked("permission", "Run terraform apply? This changes production.")]);
		// The run settles while the dialog still waits: the dialog keeps the record.
		setRunStatus({ state: "done" });
		expect(writes).toHaveLength(1);
		h.press("enter");
		expect(await answer).toBe(true);
		expect(writes.slice(1)).toEqual([report("state=done:app=omp")]);
	});

	it("hands the record to the next queued dialog without reporting completion between prompts", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const first = ui.confirm("Approve deployment?", "terraform apply");
		const second = ui.input("Deployment reason?");
		setRunStatus({ state: "done" });
		h.press("enter");
		expect(await first).toBe(true);
		expect(writes).toEqual([
			blocked("permission", "Approve deployment? terraform apply"),
			blocked("question", "Deployment reason?"),
		]);
		h.press("escape");
		expect(await second).toBeUndefined();
		expect(writes.at(-1)).toBe(report("state=done:app=omp"));
	});

	it("reports a tool approval as blocked on permission and releases it when the call aborts", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const abort = new AbortController();
		const command = "Allow tool: bash\nCommand: gh pr merge";
		const answer = ui.approve!({ full: command, compact: command }, { signal: abort.signal });
		expect(writes).toEqual([blocked("permission", "Allow tool: bash Command: gh pr merge")]);
		abort.abort();
		expect(await answer).toBe("deny");
		expect(writes.slice(1)).toEqual([report("state=working:app=omp")]);
	});

	it("reports nothing for a dialog the user opened, and resumes the record after one that blocks", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const confirm = ui.confirm("Approve deployment?", "terraform apply");
		const menu = h.controller.showHookSelector("Pasted 239 lines", ["Paste inline"], undefined, { kind: "user" });
		expect(writes).toEqual([blocked("permission", "Approve deployment? terraform apply")]);
		h.press("enter");
		expect(await confirm).toBe(true);
		// The queued paste menu shows next, and the run is back to working, not waiting on the user.
		expect(writes.slice(1)).toEqual([report("state=working:app=omp")]);
		h.press("escape");
		expect(await menu).toBeUndefined();
		expect(writes).toHaveLength(2);
	});

	it("reports a selector that asks for a permission (a cfg:// change) as blocked on permission", async () => {
		const h = makeHarness();
		await h.init();
		const answer = h.controller.showCollabAwareSelector(
			"Your agent wants to change tui.theme",
			["Approve", "Deny"],
			undefined,
			{ kind: "permission" },
		);
		expect(writes).toEqual([blocked("permission", "Your agent wants to change tui.theme")]);
		h.press("escape");
		expect(await answer).toBeUndefined();
	});
});

describe("ExtensionUiController search selector", () => {
	it("lists the source's results for the typed query as returned, drops a superseded one, and pages on demand", async () => {
		const h = makeHarness();
		const calls: {
			query: string;
			cursor: string | undefined;
			signal: AbortSignal;
			resolve(page: ExtensionUISearchPage<number>): void;
		}[] = [];
		const source: ExtensionUISearchSource<number> = {
			noun: "changes",
			minQueryLength: 2,
			debounceMs: 0,
			search: (query, cursor, signal) => {
				const { promise, resolve } = Promise.withResolvers<ExtensionUISearchPage<number>>();
				calls.push({ query, cursor, signal, resolve });
				return promise;
			},
		};
		const picked = h.controller.showSearchSelector("Open changes", source);
		calls[0]!.resolve({ items: [{ label: "Alpha", value: 1 }] });
		await flushMicrotasks();
		expect(h.screen()).toContain("Alpha");

		// One character is below the minimum and sends nothing; each longer edit supersedes the last.
		h.term.type("abc");
		expect(calls.map(call => call.query)).toEqual(["", "ab", "abc"]);
		expect(calls[1]!.signal.aborted).toBe(true);
		expect(h.screen()).toContain("Searching changes…");
		calls[1]!.resolve({ items: [{ label: "Stale", value: 9 }] });
		// The source decides what matches: its results show even though they do not contain the text.
		calls[2]!.resolve({ items: [{ label: "Zeta", value: 2 }], next: "2" });
		await flushMicrotasks();
		const results = h.screen();
		expect(results).toContain("Zeta");
		expect(results).toContain("Load more…");
		expect(results).not.toContain("Stale");
		expect(results).not.toContain("Alpha");

		h.press("down", "enter");
		expect(calls[3]).toMatchObject({ query: "abc", cursor: "2" });
		calls[3]!.resolve({ items: [{ label: "Omega", value: 3 }] });
		await flushMicrotasks();
		const paged = h.screen();
		expect(paged).toContain("Zeta");
		expect(paged).toContain("Omega");
		expect(paged).not.toContain("Load more…");

		h.press("enter");
		expect(await picked).toBe(3);
		expect(h.composerFocused()).toBe(true);
	});

	it("shows a failed search in the list and retries it on the next edit", async () => {
		const h = makeHarness();
		let fail = true;
		const source: ExtensionUISearchSource<string> = {
			debounceMs: 0,
			search: async query => {
				if (query && fail) throw new Error("gh: rate\nlimited");
				return { items: [{ label: query ? `hit ${query}` : "first", value: query }] };
			},
		};
		const picked = h.controller.showSearchSelector("Search", source);
		await flushMicrotasks();
		h.term.type("x");
		await flushMicrotasks();
		expect(h.screen()).toContain("gh: rate limited");
		fail = false;
		h.press("backspace");
		h.term.type("x");
		await flushMicrotasks();
		expect(h.screen()).toContain("hit x");
		h.press("enter");
		expect(await picked).toBe("x");
	});
});
