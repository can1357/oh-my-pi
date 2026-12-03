import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type KeyEvent, UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { setTerminalHeadless } from "@oh-my-pi/pi-utils";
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
import { cfgDisplayApprovalDetails, type ToolActivityMode } from "../../../src/modes/settings";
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

function makeHarness(options?: {
	settings?: Settings;
	toolActivity?: ToolActivityMode;
	columns?: number;
	rows?: number;
}) {
	let uiContext: ExtensionUIContext | undefined;
	// A real agent-core queue: approvals track and reorder its steering messages.
	const agent = new Agent();
	const steeringChips = () =>
		agent.peekSteeringQueue().map(message => (message.role === "user" ? String(message.content) : ""));
	const ctx: InteractiveModeContext = createInteractiveModeContext({
		...(options?.settings ? { settings: options.settings } : {}),
		...(options?.toolActivity ? { toolActivity: options.toolActivity } : {}),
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
	const term = attachTerminal(ctx, { columns: options?.columns, rows: options?.rows });
	if (options?.columns !== undefined || options?.rows !== undefined) {
		spyOn(ctx.shell, "size").mockReturnValue({
			columns: options.columns ?? 100,
			rows: options.rows ?? 40,
		});
	}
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
	function approving(extra: object = {}) {
		const h = makeHarness();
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

	it("denies when the countdown runs out", async () => {
		const h = makeHarness();
		const onTimeout = vi.fn();
		expect(await h.controller.showCollabAwareApproval(prompt, { timeout: 10, onTimeout })).toBe("deny");
		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(h.approvalSlot()).toBe(false);
	});

	it("opens expanded and taller when toolActivity is concise under approvalDetails auto", async () => {
		const isolated = Settings.isolated();
		const h = makeHarness({ settings: isolated, toolActivity: "concise", columns: 80, rows: 40 });
		const fullLines = Array.from({ length: 14 }, (_, i) => `  line-${i + 1}: argument-detail-${i + 1}`);
		const pending = h.controller.showCollabAwareApproval({
			full: ["Allow tool: bash", ...fullLines].join("\n"),
			compact: "Allow tool: bash\n  line-1: argument-detail-1 …",
		});
		const screen = h.screen();
		expect(screen).toContain("line-1: argument-detail-1");
		expect(screen).toContain("line-14: argument-detail-14");
		expect(screen).toContain("less");
		h.press("escape");
		expect(await pending).toBe("deny");
	});

	it("respects display.approvalDetails overrides regardless of toolActivity", async () => {
		const isolated = Settings.isolated();
		cfgDisplayApprovalDetails.set(isolated, "compact");
		const compact = makeHarness({ settings: isolated, toolActivity: "concise", columns: 80, rows: 40 });
		const compactPending = compact.controller.showCollabAwareApproval({
			full: "Allow tool: write\nPath: foo.ts\nContent:\nsecret-line-two",
			compact: "Allow tool: write\nPath: foo.ts · Content: …",
		});
		const compactScreen = compact.screen();
		expect(compactScreen).not.toContain("secret-line-two");
		expect(compactScreen).toContain("details");
		compact.press("escape");
		expect(await compactPending).toBe("deny");

		cfgDisplayApprovalDetails.set(isolated, "full");
		const full = makeHarness({ settings: isolated, toolActivity: "detailed", columns: 80, rows: 40 });
		const fullPending = full.controller.showCollabAwareApproval({
			full: "Allow tool: write\nPath: foo.ts\nContent:\nsecret-line-two",
			compact: "Allow tool: write\nPath: foo.ts · Content: …",
		});
		const fullScreen = full.screen();
		expect(fullScreen).toContain("secret-line-two");
		expect(fullScreen).toContain("less");
		full.press("escape");
		expect(await fullPending).toBe("deny");
	});

	it("wraps long single-line details and scrolls when taller than half the viewport", async () => {
		const isolated = Settings.isolated();
		const h = makeHarness({ settings: isolated, toolActivity: "concise", columns: 50, rows: 24 });
		const tailMarker = "TAIL_MARKER_END";
		const longCmd = `Command: ${Array.from({ length: 40 }, (_, i) => `segment_${i}_payload`).join(" ")} ${tailMarker}`;
		const pending = h.controller.showCollabAwareApproval({
			full: `Allow tool: bash\n${longCmd}`,
			compact: `Allow tool: bash\n${longCmd}`,
		});
		const initialScreen = h.screen();
		expect(initialScreen).toContain("segment_0_payload");
		expect(initialScreen).not.toContain(tailMarker);
		h.press("pageDown", "pageDown");
		const scrolledScreen = h.screen();
		expect(scrolledScreen).toContain(tailMarker);
		h.press("escape");
		expect(await pending).toBe("deny");
	});

	it("keeps auto compact under detailed, expands under hidden, and collapses back with Ctrl+O", async () => {
		const isolated = Settings.isolated();
		const detailed = makeHarness({ settings: isolated, toolActivity: "detailed", columns: 80, rows: 40 });
		const detailedPending = detailed.controller.showCollabAwareApproval({
			full: "Allow tool: write\nPath: foo.ts\nContent:\nhidden-line-two",
			compact: "Allow tool: write\nPath: foo.ts · Content: …",
		});
		expect(detailed.screen()).not.toContain("hidden-line-two");
		expect(detailed.screen()).toContain("details");
		detailed.press("escape");
		expect(await detailedPending).toBe("deny");

		const hidden = makeHarness({ settings: isolated, toolActivity: "hidden", columns: 80, rows: 40 });
		const hiddenPending = hidden.controller.showCollabAwareApproval({
			full: "Allow tool: write\nPath: foo.ts\nContent:\nhidden-line-two",
			compact: "Allow tool: write\nPath: foo.ts · Content: …",
		});
		expect(hidden.screen()).toContain("hidden-line-two");
		expect(hidden.screen()).toContain("less");
		hidden.press("ctrl+o");
		expect(hidden.screen()).not.toContain("hidden-line-two");
		expect(hidden.screen()).toContain("details");
		hidden.press("escape");
		expect(await hiddenPending).toBe("deny");
	});

	it("fits crowded dock on short terminals and still scrolls to the final detail line", async () => {
		const isolated = Settings.isolated();
		const h = makeHarness({ settings: isolated, toolActivity: "concise", columns: 80, rows: 16 });
		const fullLines = Array.from({ length: 14 }, (_, i) => `  row-${i + 1}: detail-item-${i + 1}`);
		const pending = h.controller.showCollabAwareApproval({
			full: ["Allow tool: bash", ...fullLines].join("\n"),
			compact: "Allow tool: bash\n  row-1: detail-item-1 …",
			session: "Approve bash for this session",
			grants: [{ scope: "folder", label: "Approve Directory: .", alwaysLabel: "Always Approve Directory: ." }],
		});
		const initialScreen = h.screen();
		expect(initialScreen).toContain("Allow tool: bash");
		expect(initialScreen).toContain("row-1: detail-item-1");
		expect(initialScreen).not.toContain("row-14: detail-item-14");
		for (let i = 0; i < 6; i++) h.press("pageDown");
		expect(h.screen()).toContain("row-14: detail-item-14");
		h.press("escape");
		expect(await pending).toBe("deny");
	});

	it("starts expanded compound bash prompts near the first prompted segment", async () => {
		const isolated = Settings.isolated();
		const h = makeHarness({ settings: isolated, toolActivity: "concise", columns: 80, rows: 24 });
		const allowed = Array.from({ length: 14 }, (_, i) => `  ✓ echo step-${i + 1} (allowed: echo)`);
		const pending = h.controller.showCollabAwareApproval({
			full: ["Allow tool: bash", "Command:", ...allowed, "  ? rm -rf build (requires approval)"].join("\n"),
			compact: "Allow tool: bash\nCommand:\n  ✓ … (11 allowed segments)\n  ? rm -rf build (requires approval)",
		});
		const screen = h.screen();
		expect(screen).toContain("? rm -rf build (requires approval)");
		h.press("escape");
		expect(await pending).toBe("deny");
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
