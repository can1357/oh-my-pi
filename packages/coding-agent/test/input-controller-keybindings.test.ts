import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { KeybindingsConfig } from "@oh-my-pi/pi-coding-agent/config/keybindings/config-file";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { ComposerOwner, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import { imageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import type { KeyEvent, UiNode } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/index";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { HtmlFormData, HtmlFormResult } from "../src/tools/html-form/data";
import { parseHtmlForm } from "../src/tools/html-form/parse";
import type { Composer } from "../src/ui/composer/composer";
import { HtmlFormModel } from "../src/ui/forms/html-form";
import type { OverlayHandle } from "../src/ui/shell";
import type { InputHarness } from "./helpers/input-harness";
import { trackUnhandled } from "./helpers/rejection";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import {
	createInputContext,
	fakeNode,
	gate,
	type InputContextOptions,
	nextCall,
	submitDraft,
} from "./helpers/tcodingagen16";
import { key, sendKey } from "./ui/composer/harness";

const KEYS: KeybindingsConfig = {
	"app.display.reset": "alt+l",
	"app.stt.pushToTalk": "space",
	"app.thinking.toggle": "ctrl+t",
	"app.history.search": "ctrl+r",
	"app.editor.external": "ctrl+g",
	"app.local.open": "alt+g",
	"app.model.selectTemporary": "ctrl+y",
	"app.model.select": "alt+m",
	"app.retry": "alt+r",
	"app.clipboard.pasteImage": "ctrl+v",
	"app.tools.toggleVisibility": "ctrl+shift+o",
	"app.tools.expand": "ctrl+o",
};

function createContext(options: InputContextOptions = {}) {
	return createInputContext({ keys: KEYS, ...options });
}

/** A context with the controller's key handlers installed. */
function wired(options: InputContextOptions = {}, clipboard?: ConstructorParameters<typeof InputController>[1]) {
	const t = createContext(options);
	const controller = new InputController(t.ctx, clipboard);
	controller.setupKeyHandlers();
	return { ...t, controller };
}

type Target = { ctx: InteractiveModeContext; input: InputHarness };

// 1x1 PNG.
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
const PNG_BYTES = Buffer.from(TINY_PNG, "base64");
const PNG_CLIPBOARD = {
	readImage: async () => ({ data: PNG_BYTES, mimeType: "image/png" }),
	readText: async () => "",
	readMacFileUrls: async (): Promise<string[]> => [],
};

const base64 = (value: string) => Buffer.from(value).toString("base64");
/** Replay kitty OSC 5522 clipboard packets: `[metadata, payload?]` each. */
function osc(t: Target, ...packets: [string, string?][]): void {
	for (const [metadata, payload] of packets)
		t.input.dispatch(t.ctx, {
			type: "osc",
			raw: `\x1b]5522;${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`,
		});
}
const DATA = (mime: string, payload?: string): [string, string?] => [
	`type=read:status=DATA:mime=${base64(mime)}`,
	payload,
];

/** An enhanced paste that offers `mimes` and then delivers `body` as the last of them. */
function enhancedPaste(t: Target, mimes: string[], body: string): void {
	const last = mimes[mimes.length - 1]!;
	osc(t, ["type=read:status=OK:pw=secret"], ...mimes.map(mime => DATA(mime)), ["type=read:status=DONE"]);
	osc(t, ["type=read:status=OK"], DATA(last, body), ["type=read:status=DONE"]);
}
const enhancedImagePaste = (t: Target) => enhancedPaste(t, ["text/plain", "image/png"], TINY_PNG);
const enhancedTextPaste = (t: Target, text: string) => enhancedPaste(t, ["text/plain"], base64(text));

/** Make shell pastes reach the focused composer as the shell does: past the interceptors, to its field. */
function deliverPastesToComposer(t: { fn: { shell: { paste: Mock<(text: string) => boolean> } }; editor: Composer }) {
	t.fn.shell.paste.mockImplementation(text => t.editor.field.handlers.onPaste?.({ text }) ?? false);
}

/** An extension runner whose `input` hook awaits `hook` for each text. */
function inputHookRunner(hook: (text: string) => Promise<void> | void) {
	return {
		hasHandlers: (event: string) => event === "input",
		emitInput: async (text: string) => {
			await hook(text);
			return undefined;
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("InputController keybinding setup", () => {
	it("an exit key that also deletes edits even whitespace, before a lower-priority submit binding", () => {
		const { ctx, editor } = createContext();
		ctx.keybindings.setUserBindings({ "app.exit": "enter", "tui.editor.deleteCharForward": "enter" });
		new InputController(ctx).setupKeyHandlers();
		for (const [draft, after] of [
			[" draft", "draft"],
			[" ", ""],
		]) {
			editor.setText(draft);
			sendKey(editor.node, editor.field, key("\x01"));
			sendKey(editor.node, editor.field, key("\r"));
			expect(editor.text()).toBe(after);
		}
	});

	it("routes model selector and display reset keys to separate actions", () => {
		const { fn, press } = wired();
		expect(press("alt+l")).toBe("composer");
		expect(press("ctrl+y")).toBe("composer");
		expect(press("alt+m")).toBe("composer");
		expect(fn.showModelSelector).toHaveBeenNthCalledWith(1, { temporaryOnly: true });
		expect(fn.showModelSelector).toHaveBeenNthCalledWith(2);
		expect(fn.resetDisplayAfterAppearanceRefresh).toHaveBeenCalledTimes(1);
	});

	it("enters Python mode once whitespace follows a typed sigil, but not for pasted shell prompts", () => {
		const { ctx, editor } = wired();
		for (const draft of ["$", "$H", "$$", "$$a", "$ cd ~/project && sudo ./build.sh 2>&1 | tail -4"]) {
			editor.setText(draft);
			expect(ctx.isPythonMode).toBe(false);
		}
		expect(ctx.updateEditorBorderColor).not.toHaveBeenCalled();
		for (const draft of ["$$ ", "$$ a", "$ print(1)"]) {
			editor.setText(draft);
			expect(ctx.isPythonMode).toBe(true);
		}
		expect(ctx.updateEditorBorderColor).toHaveBeenCalledTimes(1);
	});

	it("resyncs the composer when a shell draft flips between sent and kept from the model", () => {
		const { ctx, editor } = wired();
		editor.setText("!ls");
		editor.setText("!!ls");
		editor.setText("!!ls -a");
		editor.setText("!ls -a");
		// One border update entering bash mode; `!` ↔ `!!` keeps the mode, so the composer's state syncs instead.
		expect(ctx.updateEditorBorderColor).toHaveBeenCalledTimes(1);
		expect(ctx.syncComposerState).toHaveBeenCalledTimes(2);
	});

	it.each([
		["retries the failed turn", {}, true, undefined],
		["retries the focused view session instead of the main one", { focusedAgentId: "worker" }, true, undefined],
		[
			"keeps retry host-only for collab guests",
			{ collabGuest: { readOnly: true } },
			false,
			"/retry is host-only during a collab session",
		],
		["reports nothing to retry", {}, false, "Nothing to retry"],
	] as const)(
		"%s on the retry key, keeping the draft and its attachments",
		async (_name, overrides, retried, status) => {
			const target = { retry: vi.fn(async () => status !== "Nothing to retry"), requests: new RequestMonitor() };
			const focused = "focusedAgentId" in overrides;
			const { ctx, editor, press, session } = wired({
				ctx: focused ? { ...overrides, viewSession: target } : overrides,
			});
			if (!focused) Object.assign(session, target);
			const image: ImageContent = { type: "image", mimeType: "image/png", data: "abc" };
			editor.pendingImages.push(image);
			editor.pendingImageLinks.push("local://draft.png");
			editor.setText("draft with image");
			expect(press("alt+r")).toBe("composer");
			await Promise.resolve();

			expect(target.retry).toHaveBeenCalledTimes(retried || status === "Nothing to retry" ? 1 : 0);
			if (focused) expect(session.retry).not.toHaveBeenCalled();
			if (status) expect(ctx.showStatus).toHaveBeenCalledWith(status);
			expect(session.prompt).not.toHaveBeenCalled();
			expect(editor.pendingImages).toEqual([image]);
			expect(editor.pendingImageLinks).toEqual(["local://draft.png"]);
			expect(editor.text()).toBe("draft with image");
		},
	);

	it.each([
		["alt+j", "handlesBtwBranchKey", "", false, "composer"],
		["alt+j", "handlesBtwBranchKey", "build", false, "unhandled"],
		["alt+j", "hasActiveBtw", "", false, "unhandled"],
		["alt+j", "handlesBtwBranchKey", "", true, "unhandled"],
		["alt+c", "canCopyBtw", "", false, "composer"],
		["alt+c", "canCopyBtw", "continue", false, "unhandled"],
		["alt+c", undefined, "", false, "unhandled"],
		["alt+c", "canCopyBtw", "", true, "unhandled"],
		["x", "hasActiveBtw", "", false, "unhandled"],
	] as const)("/btw key %s with %s, draft %p, input focused %p → %s", (id, enable, draft, focusInput, stage) => {
		const t = createContext();
		if (enable) t.fn[enable].mockReturnValue(true);
		t.editor.setText(draft);
		if (focusInput) t.setFocused(fakeNode("input"));
		new InputController(t.ctx).setupKeyHandlers();
		expect(t.press(id)).toBe(stage);
		const handled = t.fn.handleBtwBranchKey.mock.calls.length + t.fn.handleBtwCopyKey.mock.calls.length;
		expect(handled).toBe(stage === "composer" ? 1 : 0);
	});

	it("gives Tab to an open aside only on an empty draft, and to file completion otherwise", async () => {
		const { editor, fn, press } = wired();
		const getSuggestions = vi.fn(async () => null);
		editor.setAutocomplete({
			getSuggestions,
			applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
		});
		const tabCompletes = async (): Promise<boolean> => {
			getSuggestions.mockClear();
			press("tab");
			// The composer asks its provider one microtask after the key.
			await Promise.resolve();
			await Promise.resolve();
			return getSuggestions.mock.calls.length > 0;
		};
		expect(await tabCompletes()).toBe(true);
		fn.handleBtwTabKey.mockReturnValue(true);
		expect(await tabCompletes()).toBe(false);
		editor.setText("src/");
		expect(await tabCompletes()).toBe(true);
	});

	it("opens inline follow-up only with an empty focused editor and a ready BTW answer", () => {
		const { editor, fn, press, setFocused } = wired();
		expect(press("alt+q")).toBe("unhandled");
		fn.canFollowUpBtw.mockReturnValue(true);
		editor.setText("finish this draft");
		expect(press("alt+q")).toBe("unhandled");
		editor.setText("");
		setFocused(fakeNode("input"));
		expect(press("alt+q")).toBe("unhandled");
		expect(fn.handleBtwFollowUpKey).not.toHaveBeenCalled();

		setFocused(editor.field);
		expect(press("alt+q")).toBe("composer");
		expect(fn.handleBtwFollowUpKey).toHaveBeenCalledTimes(1);
	});

	describe.each([false, true])("raw keys over a shown /btw answer, kitty protocol %p", kitty => {
		function shown() {
			const t = wired();
			t.fn.handlesBtwBranchKey.mockReturnValue(true);
			t.fn.canFollowUpBtw.mockReturnValue(true);
			t.fn.canCopyBtw.mockReturnValue(true);
			return {
				...t,
				send(raw: string) {
					const decoded = decodeKey(raw, { kitty, backspaceIsCtrl: false });
					if (!decoded) throw new Error(`undecodable key ${JSON.stringify(raw)}`);
					sendKey(t.editor.node, t.editor.field, decoded);
				},
				acted: () => ({
					branch: t.fn.handleBtwBranchKey.mock.calls.length,
					followUp: t.fn.handleBtwFollowUpKey.mock.calls.length,
					copy: t.fn.handleBtwCopyKey.mock.calls.length,
				}),
			};
		}

		// ESC b/f (macOS Terminal.app), ESC B/F (older terminals), then the CSI form.
		it.each(["\x1bb", "\x1bf", "\x1bB", "\x1bF", "\x1b[1;3D", "\x1b[1;3C"])(
			"Option+arrow %j does nothing to it",
			raw => {
				const t = shown();
				t.send(raw);
				expect(t.acted()).toEqual({ branch: 0, followUp: 0, copy: 0 });
			},
		);

		// ESC-prefixed, kitty CSI u, and xterm modifyOtherKeys.
		it.each([
			["\x1bj", "\x1b[106;3u", "\x1b[27;3;106~", { branch: 3, followUp: 0, copy: 0 }],
			["\x1bq", "\x1b[113;3u", "\x1b[27;3;113~", { branch: 0, followUp: 3, copy: 0 }],
			["\x1bc", "\x1b[99;3u", "\x1b[27;3;99~", { branch: 0, followUp: 0, copy: 3 }],
		])("its chord acts in every encoding: %j, %j, %j", (escape, csiU, otherKeys, acted) => {
			const t = shown();
			for (const raw of [escape, csiU, otherKeys]) t.send(raw);
			expect(t.acted()).toEqual(acted);
		});

		it.each(["b", "c", "f", "j", "q"])("a bare %s starts a message", letter => {
			const t = shown();
			t.send(letter);
			expect(t.editor.text()).toBe(letter);
			expect(t.acted()).toEqual({ branch: 0, followUp: 0, copy: 0 });
		});
	});

	it("leaves ← to an overlay open over a focused subagent's view", () => {
		const { press, setFocused } = wired({ ctx: { focusedAgentId: "Worker", lastLeftTapTime: 0 } });
		// The empty composer owns the ←← back-to-main gesture.
		expect(press("left")).toBe("composer");
		// The model picker's thinking slider steps on ←; the gesture must not swallow it.
		const slider = vi.fn((key: KeyEvent) => key.id === "left");
		setFocused(fakeNode("list", slider));
		expect(press("left")).toBe("focused");
		expect(slider).toHaveBeenCalledTimes(1);
	});

	it("enables enhanced paste and delivers an enhanced text paste to a focused dialog as a bracketed paste", async () => {
		const t = wired();
		expect(t.fn.shell.host.driver.writeRaw).toHaveBeenCalledWith("\x1b[?5522h");
		const pasted = nextCall(t.fn.shell.paste);
		t.setFocused(fakeNode("list"));
		enhancedTextPaste(t, "sk-test-key");
		await pasted;
		expect(t.fn.shell.paste).toHaveBeenCalledWith("sk-test-key");
		expect(t.editor.text()).toBe("");
	});

	it("attaches an image path an enhanced text paste delivers to the composer", async () => {
		const t = createContext();
		deliverPastesToComposer(t);
		const pasted = nextCall(t.fn.shell.paste);
		const controller = new InputController(t.ctx);
		const attach = vi.spyOn(controller, "handleImagePathPaste").mockResolvedValue();
		controller.setupKeyHandlers();

		enhancedTextPaste(t, "/tmp/Screenshot\\ 2026-10-19\\ at\\ 14.25.32.png");
		await pasted;
		expect(attach).toHaveBeenCalledWith("/tmp/Screenshot 2026-10-19 at 14.25.32.png");
		expect(t.editor.text()).toBe("");
	});

	it("collapses a large enhanced text paste into the chip a bracketed paste makes", async () => {
		const text = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
		const bracketed = wired();
		bracketed.paste(text);

		const enhanced = createContext();
		deliverPastesToComposer(enhanced);
		const pasted = nextCall(enhanced.fn.shell.paste);
		new InputController(enhanced.ctx).setupKeyHandlers();
		enhancedTextPaste(enhanced, text);
		await pasted;

		expect(enhanced.editor.richText()).toEqual(bracketed.editor.richText());
		expect(enhanced.editor.richText()[0]).toMatchObject({ type: "paste" });
		expect(enhanced.editor.expandedText()).toBe(`${text} `);
	});

	it("routes smart-paste text to a focused login input, refusing an image instead of mutating the hidden editor", async () => {
		for (const image of [null, { data: new Uint8Array([0x89, 0x50]), mimeType: "image/png" }]) {
			const t = createContext();
			t.setFocused(fakeNode("input"));
			const settled = nextCall(image ? t.fn.showStatus : t.fn.shell.paste);
			new InputController(t.ctx, {
				readImage: async () => image,
				readText: async () => "sk-test-key",
			}).setupKeyHandlers();

			expect(t.press("ctrl+v")).toBe("global");
			await settled;
			if (image) {
				expect(t.fn.showStatus).toHaveBeenCalledWith("Image paste is not supported in this prompt");
				expect(t.fn.shell.paste).not.toHaveBeenCalled();
			} else expect(t.fn.shell.paste).toHaveBeenCalledWith("sk-test-key");
			expect(t.editor.pendingImages).toHaveLength(0);
			expect(t.editor.text()).toBe("");
		}
	});
	describe("remapped /btw answer actions", () => {
		const ACTIONS = [
			["app.btw.branch", "alt+j", "handlesBtwBranchKey", "handleBtwBranchKey"],
			["app.btw.followUp", "alt+q", "canFollowUpBtw", "handleBtwFollowUpKey"],
			["app.btw.copy", "alt+c", "canCopyBtw", "handleBtwCopyKey"],
		] as const;
		const shortcutRunner = (chord: string, handler: () => void) => ({
			getShortcuts: () => new Map([[chord, { extensionPath: "ext", handler }]]),
			isExtensionActive: () => true,
			createCommandContext: () => ({}),
			runScoped: (run: () => void) => run(),
			emitError: vi.fn(),
		});

		it.each(ACTIONS)("%s runs on its new key only, and on none when unbound", (action, old, ready, run) => {
			const t = wired();
			t.fn[ready].mockReturnValue(true);
			t.setKeys({ [action]: "f7" });
			expect(t.press(old)).toBe("unhandled");
			expect(t.fn[run]).not.toHaveBeenCalled();
			expect(t.press("f7")).toBe("composer");
			expect(t.fn[run]).toHaveBeenCalledTimes(1);
			t.setKeys({ [action]: [] });
			expect([t.press(old), t.press("f7")]).toEqual(["unhandled", "unhandled"]);
			expect(t.fn[run]).toHaveBeenCalledTimes(1);
		});

		it.each([...ACTIONS, ["app.btw.inject", "alt+i", undefined, "handleBtwInjectKey"] as const])(
			"%s yields its default key to a user's binding of an action listed before it, not to an extension's",
			(_action, chord, ready, run) => {
				const extension = vi.fn();
				const t = wired({ session: { extensionRunner: shortcutRunner(chord, extension) } });
				if (ready) t.fn[ready].mockReturnValue(true);
				expect(t.press(chord)).toBe("composer");
				expect(t.fn[run]).toHaveBeenCalledTimes(1);
				expect(extension).not.toHaveBeenCalled();

				t.setKeys({ "app.plan.toggle": chord });
				expect(t.press(chord)).toBe("composer");
				expect(t.fn.handlePlanModeCommand).toHaveBeenCalledTimes(1);
				expect(t.fn[run]).toHaveBeenCalledTimes(1);
			},
		);

		it.each(ACTIONS)("%s leaves its key to an extension while no answer shows", (_action, chord, _ready, run) => {
			const extension = vi.fn();
			const t = wired({ session: { extensionRunner: shortcutRunner(chord, extension) } });
			expect(t.press(chord)).toBe("composer");
			expect(extension).toHaveBeenCalledTimes(1);
			expect(t.fn[run]).not.toHaveBeenCalled();
		});
	});

	it("routes extension shortcuts by their canonical key id", () => {
		const handler = vi.fn();
		const extensionRunner = {
			getShortcuts: () => new Map([["shift+ctrl+k", { extensionPath: "ext", handler }]]),
			isExtensionActive: () => true,
			createCommandContext: () => ({}),
			runScoped: (run: () => void) => run(),
			emitError: vi.fn(),
		};
		const { press } = wired({ session: { extensionRunner } });
		expect(press("ctrl+shift+k")).toBe("composer");
		expect(handler).toHaveBeenCalledTimes(1);
	});
	it.each([
		[
			"async rejection",
			async () => {
				throw new Error("boom");
			},
		],
		[
			"sync throw",
			() => {
				throw new Error("boom");
			},
		],
	] as const)(
		"reports an extension shortcut %s through emitError instead of an unhandled rejection",
		async (_name, handler) => {
			const emitError = vi.fn();
			const extensionRunner = {
				getShortcuts: () => new Map([["ctrl+shift+k", { extensionPath: "/ext/fail.ts", handler }]]),
				isExtensionActive: () => true,
				createCommandContext: () => ({}),
				runScoped: <T>(run: () => T) => run(),
				emitError,
			};
			const { press } = wired({ session: { extensionRunner } });
			const tracker = trackUnhandled();
			try {
				expect(press("ctrl+shift+k")).toBe("composer");
				// Let the event loop report any unhandled rejection before checking.
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
				expect(tracker.capture()).toEqual([]);
			} finally {
				tracker.release();
			}
			expect(emitError).toHaveBeenCalledTimes(1);
			expect(emitError).toHaveBeenCalledWith(
				expect.objectContaining({ extensionPath: "/ext/fail.ts", event: "shortcut", error: "boom" }),
			);
		},
	);

	function withCompactionQueue(options: InputContextOptions = {}) {
		const t = createContext(options);
		const handleCompactCommand = vi.fn(async (_instructions?: string, _mode?: string) => "ok" as const);
		const queueCompactionMessage = vi.fn((text: string, mode: string, _images?: unknown, _options?: unknown) => {
			t.ctx.compactionQueuedMessages.push({ text, mode: mode as "steer" | "followUp" });
		});
		Object.assign(t.ctx, {
			yieldCompaction: undefined,
			handleCompactCommand,
			queueCompactionMessage,
			runYieldCompaction: vi.fn(),
			sessionManager: {
				getSessionId: () => "session-1",
				getLeafId: () => "entry-7",
				getBranch: () => [{ id: "entry-7" }],
			},
		});
		return { ...t, handleCompactCommand, queueCompactionMessage };
	}

	it("queues a follow-up /compact for the next yield instead of interrupting the run", async () => {
		// Session queues popped like `AgentSession.popLastQueuedMessage`: steering first, then follow-ups.
		const steering: string[] = [];
		const followUp = ["sent before the compaction"];
		const { ctx, editor, session, handleCompactCommand, queueCompactionMessage } = withCompactionQueue({
			session: {
				isStreaming: true,
				getQueuedMessages: () => ({ steering: [...steering], followUp: [...followUp], liveSteered: 0 }),
				popLastQueuedMessage: () => {
					const text = steering.pop() ?? followUp.pop();
					return text === undefined ? undefined : { text };
				},
			},
		});
		const controller = new InputController(ctx);

		editor.setText("/compact keep the API notes");
		await controller.handleFollowUp();
		expect(handleCompactCommand).not.toHaveBeenCalled();
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.yieldCompaction).toMatchObject({
			richText: ["/compact keep the API notes"],
			text: "/compact keep the API notes",
			sessionId: "session-1",
			leafId: "entry-7",
			instructions: "keep the API notes",
			mode: undefined,
		});

		// A follow-up sent after the queued compaction waits for it.
		editor.setText("now continue");
		await controller.handleFollowUp();
		expect(session.prompt).not.toHaveBeenCalled();
		expect(queueCompactionMessage).toHaveBeenCalledWith("now continue", "followUp", undefined, {
			preserveDraft: true,
			richText: ["now continue"],
		});

		// A steer sent after the compaction lands before the yield.
		steering.push("steer mid-run");

		// Dequeue: the steer, then the held follow-up (as queue shorthand), then the request (as typed),
		// then what was queued before it.
		const restored: string[] = [];
		for (let i = 0; i < 4; i++) {
			editor.setText("");
			controller.handleDequeue();
			restored.push(editor.text());
		}
		expect(restored).toEqual([
			"steer mid-run",
			"=> now continue",
			"/compact keep the API notes",
			"sent before the compaction",
		]);
		expect(ctx.yieldCompaction).toBeUndefined();
	});

	it("still compacts at once for a follow-up /compact while idle", async () => {
		const { ctx, editor, handleCompactCommand } = withCompactionQueue();
		editor.setText("/compact");
		await new InputController(ctx).handleFollowUp();
		expect(handleCompactCommand).toHaveBeenCalledWith(undefined, undefined);
		expect(ctx.yieldCompaction).toBeUndefined();
	});

	it("keeps submission order when an input hook delays a follow-up /compact (Ctrl+Enter and Enter)", async () => {
		for (const viaEnter of [false, true]) {
			const hook = gate();
			const { ctx, editor, session, queueCompactionMessage } = withCompactionQueue({
				session: {
					isStreaming: true,
					extensionRunner: inputHookRunner(text => (text.startsWith("/compact") ? hook.hold() : undefined)),
				},
			});
			const controller = new InputController(ctx);
			controller.setupEditorSubmitHandler();

			editor.setText("/compact");
			const compact = controller.handleFollowUp();
			let message: unknown;
			if (viaEnter) message = submitDraft(editor, "=> after the compaction");
			else {
				editor.setText("after the compaction");
				message = controller.handleFollowUp();
			}
			hook.release();
			await Promise.all([compact, message]);

			expect(ctx.yieldCompaction?.text).toBe("/compact");
			expect(session.prompt).not.toHaveBeenCalled();
			expect(session.followUp).not.toHaveBeenCalled();
			if (viaEnter) expect(ctx.compactionQueuedMessages.map(entry => entry.text)).toEqual(["after the compaction"]);
			else
				expect(queueCompactionMessage).toHaveBeenCalledWith("after the compaction", "followUp", undefined, {
					preserveDraft: true,
					richText: ["after the compaction"],
				});
		}
	});

	it("returns a follow-up /compact to the editor when the conversation changed during its input hook", async () => {
		const sessionManager = {
			sessionId: "session-1",
			getSessionId: () => sessionManager.sessionId,
			getLeafId: () => null,
		};
		const { ctx, editor, handleCompactCommand } = withCompactionQueue({
			// The user resumes another session while the hook runs.
			session: {
				isStreaming: true,
				extensionRunner: inputHookRunner(() => void (sessionManager.sessionId = "session-2")),
			},
		});
		Object.assign(ctx, { sessionManager });

		editor.setText("/compact");
		await new InputController(ctx).handleFollowUp();

		expect(handleCompactCommand).not.toHaveBeenCalled();
		expect(ctx.yieldCompaction).toBeUndefined();
		expect(editor.text()).toBe("/compact");
		expect(ctx.showWarning).toHaveBeenCalledTimes(1);
	});

	it("hands input queued during a compaction back to the editor on a session reset", () => {
		const { ctx, editor } = withCompactionQueue();
		ctx.compactionQueuedMessages.push({ text: "typed while compacting", mode: "followUp" });
		new InputController(ctx).restoreCompactionQueueToEditor();
		expect(editor.text()).toBe("typed while compacting");
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	it("counts a follow-up as dispatched once the session admits it", async () => {
		const { ctx, editor, session } = createContext({ session: { isStreaming: true } });
		// Queued follow-ups resolve with the run; admission is what a queued `/compact` waits for.
		session.prompt.mockImplementation(() => new Promise(() => {}));
		const controller = new InputController(ctx);
		editor.setText("sent before the compaction");
		void controller.handleFollowUp();
		await controller.waitForSubmissionDispatches();
		expect(session.prompt).toHaveBeenCalledTimes(1);
	});

	it("tracks an Enter submission until it reaches the session", async () => {
		const hook = gate();
		const { ctx, editor } = withCompactionQueue({
			session: { isStreaming: true, extensionRunner: inputHookRunner(hook.hold) },
		});
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		const submitted = submitDraft(editor, "=> sent with Enter");
		let dispatched = false;
		const waiting = controller.waitForSubmissionDispatches().then(() => {
			dispatched = true;
		});
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(dispatched).toBe(false);

		hook.release();
		await Promise.all([submitted, waiting]);
		expect(dispatched).toBe(true);
	});

	it("returns a request stranded by a switch to the editor before routing new input", async () => {
		const { ctx, editor, session } = withCompactionQueue({
			session: { isStreaming: true, isSessionTransitioning: false },
		});
		// Queued in another conversation; an extension switch replayed nothing to release it.
		ctx.yieldCompaction = { text: "/compact", sessionId: "previous-session", leafId: null };

		editor.setText("for the new conversation");
		await new InputController(ctx).handleFollowUp();

		expect(ctx.yieldCompaction).toBeUndefined();
		expect(session.prompt).toHaveBeenCalledWith("for the new conversation", {
			richText: ["for the new conversation"],
			streamingBehavior: "followUp",
			images: undefined,
		});
		expect(editor.text()).toBe("/compact");
	});

	it("sends a bare 'c' as a normal reply during a guided-goal interview", async () => {
		const { ctx, editor, fn, session } = createContext({ session: { isStreaming: true } });
		fn.isGuidedGoalInterviewActive.mockReturnValue(true);
		const onInput = vi.fn();
		ctx.onInputCallback = onInput;
		new InputController(ctx).setupEditorSubmitHandler();
		await submitDraft(editor, "c");
		expect(onInput).not.toHaveBeenCalled();
		expect(session.prompt).toHaveBeenCalledWith("c", {
			streamingBehavior: "steer",
			images: undefined,
			richText: ["c"],
		});
	});
});

describe("InputController image paste into an image-accepting prompt", () => {
	let settingsState: SettingsTestState | undefined;
	let tempDir: TempDir;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		await Settings.init({ inMemory: true });
		tempDir = await TempDir.create("omp-prompt-image-");
	});

	afterEach(async () => {
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
		await tempDir.remove();
	});

	/** Context whose session commits pasted images under the temp dir, focused on a prompt that may accept images. */
	function createPrompt(options: { acceptImages?: boolean } = {}) {
		const t = createContext();
		Object.assign(t.fn.sessionManager, { getCwd: () => tempDir.path(), getArtifactsDir: () => tempDir.path() });
		const node = fakeNode("editor");
		const attachImage = vi.fn<(image: ImageContent) => void>();
		const insertText = vi.fn<(text: string) => void>();
		if (options.acceptImages)
			Object.assign(t.ctx, { promptPasteTarget: { node, attachImage, setText: vi.fn(), insertText } });
		t.setFocused(node);
		/** The source path of the single image the prompt received. */
		const attachedSource = () => {
			expect(attachImage).toHaveBeenCalledTimes(1);
			return imageAttachmentSource(attachImage.mock.calls[0]![0])?.path;
		};
		return { ...t, attachImage, insertText, attachedSource };
	}

	async function writePng(name: string): Promise<string> {
		const file = tempDir.join(name);
		await Bun.write(file, PNG_BYTES);
		return file;
	}

	it("attaches clipboard images, pasted paths and enhanced pastes to the prompt", async () => {
		const clip = createPrompt({ acceptImages: true });
		expect(await new InputController(clip.ctx, PNG_CLIPBOARD).handleImagePaste()).toBe(true);
		expect(clip.attachedSource()).toMatch(/^local:\/\/pasted-image-[0-9a-f]+\.png$/);

		const imagePath = await writePng("shot.png");
		const byPath = createPrompt({ acceptImages: true });
		await new InputController(byPath.ctx).handleImagePathPaste(imagePath);
		expect(byPath.attachedSource()).toBe(imagePath);

		const enhanced = createPrompt({ acceptImages: true });
		const attached = nextCall(enhanced.attachImage);
		new InputController(enhanced.ctx).setupKeyHandlers();
		enhancedImagePaste(enhanced);
		await attached;

		for (const t of [clip, byPath, enhanced]) {
			expect(t.editor.pendingImages).toHaveLength(0);
			expect(t.editor.text()).toBe("");
		}
	});

	it("pastes a TIFF-only enhanced (OSC 5522) listing through the native clipboard reader (#17696)", async () => {
		const t = createPrompt({ acceptImages: true });
		const attached = nextCall(t.attachImage);
		const readImage = vi.fn(PNG_CLIPBOARD.readImage);
		new InputController(t.ctx, { ...PNG_CLIPBOARD, readImage }).setupKeyHandlers();

		// macOS `⌃⌘⇧4` screenshots reach the pasteboard as TIFF only.
		osc(t, ["type=read:status=OK:pw=secret"], DATA("image/tiff"), ["type=read:status=DONE"]);
		await attached;

		expect(readImage).toHaveBeenCalledTimes(1);
		expect(t.ctx.showStatus).not.toHaveBeenCalledWith("Clipboard paste has no supported text or image data");
	});

	it("prefers a Finder file URL over the co-advertised icon bitmap (#8769), and a path in clipboard text (#3506)", async () => {
		const finderPath = await writePng("finder.png");
		const finder = createPrompt({ acceptImages: true });
		const readImage = vi.fn(PNG_CLIPBOARD.readImage);
		const finderPaste = new InputController(finder.ctx, {
			readImage,
			readText: async () => "",
			readMacFileUrls: async () => [finderPath],
		});
		expect(await finderPaste.handleImagePaste()).toBe(true);
		expect(finder.attachedSource()).toBe(finderPath);
		expect(readImage).not.toHaveBeenCalled();

		const textPath = await writePng("clipboard-image.png");
		const text = createPrompt({ acceptImages: true });
		const textPaste = new InputController(text.ctx, {
			readImage: async () => null,
			readText: async () => textPath,
			readMacFileUrls: async () => [],
		});
		expect(await textPaste.handleImagePaste()).toBe(true);
		expect(text.attachedSource()).toBe(textPath);
		expect(text.editor.text()).toBe("");
	});

	it("recovers the clipboard bitmap for a vanished path and reports a missing one like the main editor (#2375)", async () => {
		const t = createPrompt({ acceptImages: true });
		let clipboardImage: { data: Uint8Array; mimeType: string } | null = { data: PNG_BYTES, mimeType: "image/png" };
		const controller = new InputController(t.ctx, {
			readImage: async () => clipboardImage,
			readText: async () => "",
		});

		// Windows 11 Win+Shift+S: the pasted TempState path is already gone; the bitmap is on the clipboard.
		await controller.handleImagePathPaste(tempDir.join("TempState", "gone.png"));
		clipboardImage = null;
		await controller.handleImagePathPaste(tempDir.join("missing.png"));

		expect(t.attachedSource()).toMatch(/^local:\/\/pasted-image-[0-9a-f]+\.png$/);
		// The missing path is never pasted as text.
		expect(t.ctx.showStatus).toHaveBeenCalledWith(expect.stringMatching(/^Image not found at /));
		expect(t.fn.shell.paste).not.toHaveBeenCalled();
		expect(t.editor.pendingImages).toHaveLength(0);
	});

	it("keeps a pasted video path as text and says why in an image-accepting prompt", async () => {
		const t = createPrompt({ acceptImages: true });
		const videoPath = tempDir.join("clip.mp4");
		await new InputController(t.ctx).handleImagePathPaste(videoPath);
		expect(t.ctx.showStatus).toHaveBeenCalledWith("Video paste is not supported in this prompt");
		// Typed into the prompt, never pasted again: the prompt would read the path as a path paste, forever.
		expect(t.insertText).toHaveBeenCalledWith(videoPath);
		expect(t.fn.shell.paste).not.toHaveBeenCalled();
		expect(t.attachImage).not.toHaveBeenCalled();
	});

	it("refuses path and enhanced image pastes in a prompt that did not opt in", async () => {
		const imagePath = await writePng("shot.png");
		const byPath = createPrompt();
		await new InputController(byPath.ctx).handleImagePathPaste(imagePath);
		const enhanced = createPrompt();
		const refused = nextCall(enhanced.fn.showStatus);
		new InputController(enhanced.ctx).setupKeyHandlers();
		enhancedImagePaste(enhanced);
		await refused;

		for (const t of [byPath, enhanced]) {
			expect(t.ctx.showStatus).toHaveBeenCalledWith("Image paste is not supported in this prompt");
			expect(t.editor.pendingImages).toHaveLength(0);
			expect(t.editor.text()).toBe("");
		}
	});

	/** A focused dialog with `owner` registered as the composer owner. */
	function ownedDialog(owner?: (dialog: UiNode) => ComposerOwner) {
		const t = createPrompt();
		const attachImage = vi.spyOn(t.editor, "attachImage");
		const dialog = fakeNode();
		Object.assign(t.ctx, { composerOwner: owner?.(dialog) });
		t.setFocused(dialog);
		return { ...t, attachImage };
	}

	it("sends an enhanced image paste to the main editor only for the dialog the composer owner owns", async () => {
		const rows: { name: string; owner?: (dialog: UiNode) => ComposerOwner; toEditor: boolean }[] = [
			{ name: "owned", owner: node => ({ node, owns: () => true }), toEditor: true },
			{ name: "no owner registered", toEditor: false },
			{ name: "owner declines", owner: node => ({ node, owns: () => false }), toEditor: false },
			{ name: "owner of another node", owner: () => ({ node: fakeNode(), owns: () => true }), toEditor: false },
		];
		for (const row of rows) {
			const t = ownedDialog(row.owner);
			new InputController(t.ctx).setupKeyHandlers();
			const settled = Promise.race([nextCall(t.attachImage), nextCall(t.fn.showStatus)]);
			enhancedImagePaste(t);
			await settled;
			expect(
				t.editor.richText().some(part => typeof part !== "string" && part.type === "image"),
				row.name,
			).toBe(row.toEditor);
			expect(t.fn.showStatus.mock.calls.length > 0, row.name).toBe(!row.toEditor);
		}
	});

	it("reads an HTML clipboard paste only for a dialog the composer owner owns", async () => {
		// Two colours: an HTML paste leaves a one-colour image out as a page's placeholder.
		const picture = encodeRawPng(new Uint8Array([0, 0, 0, 255, 255, 255]), 2, 1, 3).toString("base64");
		const html = `<p>see</p><img src="data:image/png;base64,${picture}">`;
		for (const owns of [true, false]) {
			const t = ownedDialog(node => ({ node, owns: () => owns }));
			new InputController(t.ctx).setupKeyHandlers();
			const mime = owns ? "text/html" : "text/plain";

			osc(t, ["type=read:status=OK"], DATA(".", base64("text/plain text/html")), ["type=read:status=DONE"]);
			expect(
				t.fn.shell.host.driver.writeRaw.mock.calls.some(([data]) => data.includes(`type=read;${base64(mime)}`)),
				`requests ${mime}`,
			).toBe(true);

			const attached = owns ? nextCall(t.attachImage) : undefined;
			osc(t, ["type=read:status=OK"], DATA(mime, base64(owns ? html : "see")), ["type=read:status=DONE"]);
			await attached;
			if (owns) expect(t.editor.richText()).toContainEqual(expect.objectContaining({ type: "image", n: 1 }));
			else expect(t.fn.shell.paste).toHaveBeenCalledWith("see");
		}
	});

	it("leaves a page's one-colour placeholder image out of an HTML paste, pasting its text alone", async () => {
		const placeholder = encodeRawPng(new Uint8Array(12).fill(128), 2, 2, 3).toString("base64");
		const t = ownedDialog(node => ({ node, owns: () => true }));
		new InputController(t.ctx).setupKeyHandlers();
		const settled = Promise.race([nextCall(t.attachImage), nextCall(t.fn.shell.paste)]);
		osc(t, ["type=read:status=OK"], DATA(".", base64("text/plain text/html")), ["type=read:status=DONE"]);
		const html = `<p>see</p><img src="data:image/png;base64,${placeholder}">`;
		osc(t, ["type=read:status=OK"], DATA("text/html", base64(html)), ["type=read:status=DONE"]);
		await settled;
		expect(t.attachImage).not.toHaveBeenCalled();
		expect(t.fn.shell.paste).toHaveBeenCalledWith("see");
		expect(t.fn.showStatus).toHaveBeenCalledWith("Left out 1 blank placeholder image");
	});

	it("drops an HTML paste cancelled with Escape while its images are checked", async () => {
		const picture = encodeRawPng(new Uint8Array([0, 0, 0, 255, 255, 255]), 2, 1, 3).toString("base64");
		const t = ownedDialog(node => ({ node, owns: () => true }));
		new InputController(t.ctx).setupKeyHandlers();
		const settled = Promise.race([nextCall(t.attachImage), nextCall(t.fn.shell.paste), nextCall(t.fn.showStatus)]);
		osc(t, ["type=read:status=OK"], DATA(".", base64("text/plain text/html")), ["type=read:status=DONE"]);
		const html = `<p>see</p><img src="data:image/png;base64,${picture}">`;
		osc(t, ["type=read:status=OK"], DATA("text/html", base64(html)), ["type=read:status=DONE"]);
		t.press("escape");
		await settled;
		expect(t.fn.showStatus).toHaveBeenCalledWith("Paste cancelled");
		expect(t.attachImage).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("");
	});

	it("places an HTML paste where it started when a dialog takes focus while its images are checked", async () => {
		const picture = encodeRawPng(new Uint8Array([0, 0, 0, 255, 255, 255]), 2, 1, 3).toString("base64");
		const t = ownedDialog(node => ({ node, owns: () => true }));
		new InputController(t.ctx).setupKeyHandlers();
		const settled = Promise.race([nextCall(t.attachImage), nextCall(t.fn.showStatus)]);
		osc(t, ["type=read:status=OK"], DATA(".", base64("text/plain text/html")), ["type=read:status=DONE"]);
		const html = `<p>see</p><img src="data:image/png;base64,${picture}">`;
		osc(t, ["type=read:status=OK"], DATA("text/html", base64(html)), ["type=read:status=DONE"]);
		// A selector without an image prompt opens before the image check settles.
		t.setFocused(fakeNode());
		await settled;
		expect(t.fn.showStatus).not.toHaveBeenCalled();
		expect(t.editor.text()).toContain("see");
		expect(t.attachImage).toHaveBeenCalledTimes(1);
	});

	it("holds typing behind an enhanced paste queued after an HTML paste with an image", async () => {
		const picture = encodeRawPng(new Uint8Array([0, 0, 0, 255, 255, 255]), 2, 1, 3).toString("base64");
		const t = createContext();
		const order: string[] = [];
		t.fn.shell.paste.mockImplementation(text => {
			order.push(`paste:${text}`);
			return true;
		});
		// Held input replays through the shell, as the real one does; record when it comes back.
		const replayed = Promise.withResolvers<void>();
		Object.assign(t.fn.shell, {
			input: (event: InputEvent) => {
				if (event.type === "key") order.push(`key:${event.key.id}`);
				replayed.resolve();
			},
		});
		const attached = nextCall(vi.spyOn(t.editor, "attachImage"));
		const second = nextCall(t.fn.shell.paste);
		new InputController(t.ctx).setupKeyHandlers();
		osc(t, ["type=read:status=OK"], DATA(".", base64("text/plain text/html")), ["type=read:status=DONE"]);
		osc(
			t,
			["type=read:status=OK"],
			DATA("text/html", base64(`<p>first</p><img src="data:image/png;base64,${picture}">`)),
			["type=read:status=DONE"],
		);
		enhancedTextPaste(t, "second");
		t.press("x");
		await Promise.all([attached, second, replayed.promise]);
		expect(order).toEqual(["paste:second", "key:x"]);
	});

	it("replays a key typed before a queued enhanced paste ahead of it", async () => {
		const picture = encodeRawPng(new Uint8Array([0, 0, 0, 255, 255, 255]), 2, 1, 3).toString("base64");
		const t = createContext();
		const order: string[] = [];
		t.fn.shell.paste.mockImplementation(text => {
			order.push(`paste:${text}`);
			return true;
		});
		Object.assign(t.fn.shell, {
			input: (event: InputEvent) => {
				if (event.type === "key") order.push(`key:${event.key.id}`);
			},
		});
		const second = nextCall(t.fn.shell.paste);
		new InputController(t.ctx).setupKeyHandlers();
		osc(t, ["type=read:status=OK"], DATA(".", base64("text/plain text/html")), ["type=read:status=DONE"]);
		osc(
			t,
			["type=read:status=OK"],
			DATA("text/html", base64(`<p>first</p><img src="data:image/png;base64,${picture}">`)),
			["type=read:status=DONE"],
		);
		// Typed while the HTML paste checks its images, before the second paste completes.
		t.press("x");
		enhancedTextPaste(t, "second");
		await second;
		expect(order).toEqual(["key:x", "paste:second"]);
	});

	it("replays an enhanced paste queued behind an HTML paste that Escape cancels, as a bracketed paste", async () => {
		const picture = encodeRawPng(new Uint8Array([0, 0, 0, 255, 255, 255]), 2, 1, 3).toString("base64");
		const t = createContext();
		const order: string[] = [];
		t.fn.shell.paste.mockImplementation(text => {
			order.push(`paste:${text}`);
			return true;
		});
		const replayed = Promise.withResolvers<void>();
		Object.assign(t.fn.shell, {
			input: (event: InputEvent) => {
				if (event.type === "key") order.push(`key:${event.key.id}`);
				replayed.resolve();
			},
		});
		const cancelled = nextCall(t.fn.showStatus);
		const second = nextCall(t.fn.shell.paste);
		new InputController(t.ctx).setupKeyHandlers();
		osc(t, ["type=read:status=OK"], DATA(".", base64("text/plain text/html")), ["type=read:status=DONE"]);
		osc(
			t,
			["type=read:status=OK"],
			DATA("text/html", base64(`<p>first</p><img src="data:image/png;base64,${picture}">`)),
			["type=read:status=DONE"],
		);
		enhancedTextPaste(t, "second");
		t.press("x");
		t.press("escape");
		await Promise.all([cancelled, second, replayed.promise]);
		expect(t.fn.showStatus).toHaveBeenCalledWith("Paste cancelled");
		expect(order).toEqual(["paste:second", "key:x"]);
	});

	it("drops an HTML paste's text when the prompt it started in loses focus while its images are checked", async () => {
		const placeholder = encodeRawPng(new Uint8Array(12).fill(128), 2, 2, 3).toString("base64");
		const t = createPrompt({ acceptImages: true });
		new InputController(t.ctx).setupKeyHandlers();
		const checked = nextCall(t.fn.showStatus);
		osc(t, ["type=read:status=OK"], DATA(".", base64("text/plain text/html")), ["type=read:status=DONE"]);
		const html = `<p>see</p><img src="data:image/png;base64,${placeholder}">`;
		osc(t, ["type=read:status=OK"], DATA("text/html", base64(html)), ["type=read:status=DONE"]);
		// The prompt closes; an unrelated field takes focus before the image check settles.
		Object.assign(t.ctx, { promptPasteTarget: undefined });
		t.setFocused(fakeNode("input"));
		await checked;
		expect(t.fn.showStatus).toHaveBeenCalledWith("Left out 1 blank placeholder image");
		expect(t.fn.shell.paste).not.toHaveBeenCalled();
		expect(t.insertText).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("");
	});

	it("attaches a clipboard image to the main editor only when the composer owns the focused dialog", async () => {
		const owned = ownedDialog(node => ({ node, owns: () => true }));
		expect(await new InputController(owned.ctx, PNG_CLIPBOARD).handleImagePaste()).toBe(true);
		expect(owned.editor.pendingImages).toHaveLength(1);
		expect(owned.fn.shell.paste).not.toHaveBeenCalled();

		// Not owned: a Finder file URL must not attach either.
		const imagePath = await writePng("finder.png");
		const foreign = ownedDialog();
		const controller = new InputController(foreign.ctx, {
			...PNG_CLIPBOARD,
			readMacFileUrls: async () => [`file://${imagePath}`],
		});
		expect(await controller.handleImagePaste()).toBe(false);
		expect(foreign.ctx.showStatus).toHaveBeenCalledWith("Image paste is not supported in this prompt");
		expect(foreign.fn.shell.paste).not.toHaveBeenCalled();
		expect(foreign.editor.pendingImages).toHaveLength(0);
	});
});

describe("InputController paste into an ask form", () => {
	let settingsState: SettingsTestState | undefined;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
	});

	/** A focused one-field form wired like the extension UI controller's, its pastes routed through the shell. */
	function mountForm(
		clipboard: { image?: { data: Uint8Array; mimeType: string }; text?: string },
		onSubmit: (result: HtmlFormResult) => void = () => {},
	) {
		const t = createContext();
		const controller = new InputController(t.ctx, {
			readImage: async () => clipboard.image ?? null,
			readText: async () => clipboard.text ?? "",
			readMacFileUrls: async () => [],
		});
		const model = new HtmlFormModel(parseHtmlForm(`<form><label>Answer <input name="answer"></label></form>`), {
			onSubmit,
			onCancel: () => {},
			onPasteClipboard: () => controller.handleImagePaste(),
		});
		const onPaste = (paste: { text: string }) => {
			model.paste(paste.text);
			return true;
		};
		const node = {
			kind: "col",
			handlers: { onKey: (key: KeyEvent) => model.key(key), onPaste },
			children: () => [],
		} as unknown as UiNode;
		t.setFocused(node);
		t.fn.shell.paste.mockImplementation(text => onPaste({ text }));
		// Held input replays through the shell, as the real one does.
		Object.assign(t.fn.shell, { input: (event: InputEvent) => t.input.dispatch(t.ctx, event) });
		controller.setupKeyHandlers();
		return { ...t, model };
	}

	it("pastes clipboard text with Ctrl+V into the focused field", async () => {
		const t = mountForm({ text: "from clipboard" });
		const pasted = nextCall(t.fn.shell.paste);
		expect(t.press("ctrl+v")).toBe("focused");
		await pasted;
		expect(t.model.data()).toEqual({ answer: "from clipboard" });
		expect(t.editor.text()).toBe("");
	});

	it("holds Ctrl+V followed by Enter until the clipboard text arrives", async () => {
		const submitted = Promise.withResolvers<HtmlFormData>();
		const t = mountForm({ text: "from clipboard" }, result => submitted.resolve(result.data));
		t.press("ctrl+v");
		t.press("enter");
		expect(await submitted.promise).toEqual({ answer: "from clipboard" });
		expect(t.editor.text()).toBe("");
	});

	it("refuses a Ctrl+V image where the form takes no image pastes", async () => {
		const t = mountForm({ image: { data: PNG_BYTES, mimeType: "image/png" } });
		const refused = nextCall(t.fn.showStatus);
		t.press("ctrl+v");
		await refused;
		expect(t.fn.showStatus).toHaveBeenCalledWith("Image paste is not supported in this prompt");
		expect(t.editor.pendingImages).toHaveLength(0);
		expect(t.model.data()).toEqual({ answer: "" });
	});

	it("types a video path dropped into a field that takes images, never pasting it again", async () => {
		const t = createContext();
		const controller = new InputController(t.ctx);
		let dropped: Promise<void> | undefined;
		const model = new HtmlFormModel(parseHtmlForm(`<form><label>Answer <input name="answer"></label></form>`), {
			onSubmit: () => {},
			onCancel: () => {},
			onPasteImage: () => void controller.handleImagePaste(),
			onPasteImagePath: path => {
				dropped = controller.handleImagePathPaste(path);
			},
		});
		const node = fakeNode();
		const target = {
			node,
			attachImage: vi.fn(),
			setText: vi.fn(),
			insertText: (text: string) => model.insertText(text),
		};
		Object.assign(t.ctx, { promptPasteTarget: target });
		t.setFocused(node);
		// A re-paste would reach the form as a fresh path paste and loop without yielding (the shell mock does not forward it).
		const path = "/Users/me/Videos/Screen Recording 2026-12-09 at 12.01.37.mov";
		model.paste(path);
		await dropped;
		expect(t.fn.showStatus).toHaveBeenCalledWith("Video paste is not supported in this prompt");
		expect(t.fn.shell.paste).not.toHaveBeenCalled();
		expect(model.data()).toEqual({ answer: path });
	});
});

describe("InputController global editor actions", () => {
	it("routes shortcuts while a dialog that does not bind them holds focus, and transcript actions from the composer", () => {
		const t = createContext();
		const controller = new InputController(t.ctx);
		const openExternalEditor = vi.spyOn(controller, "openExternalEditor").mockResolvedValue();
		const toggleThinking = vi.spyOn(controller, "toggleThinkingBlockVisibility").mockImplementation(() => {});
		controller.setupKeyHandlers();

		expect(t.press("ctrl+t")).toBe("global");
		t.setFocused(fakeNode("list", () => false));
		expect(t.press("ctrl+t")).toBe("global");
		expect(toggleThinking).toHaveBeenCalledTimes(2);
		expect(t.press("ctrl+r")).toBe("global");
		expect(t.ctx.showHistorySearch).toHaveBeenCalledTimes(1);
		expect(t.press("ctrl+g")).toBe("global");
		expect(openExternalEditor).toHaveBeenCalledTimes(1);
		expect(t.press("ctrl+shift+o")).toBe("global");
		expect(t.ctx.toolActivity).toBe("concise");
		expect(t.press("alt+l")).toBe("global");
		expect(t.ctx.resetDisplayAfterAppearanceRefresh).toHaveBeenCalledTimes(1);
		expect(t.press("ctrl+shift+d")).toBe("global");
		expect(t.ctx.showDebugSelector).toHaveBeenCalledTimes(1);
	});

	it("defers while an overlay owns the active surface", () => {
		const t = createContext();
		const controller = new InputController(t.ctx);
		const toggle = vi.spyOn(controller, "toggleThinkingBlockVisibility").mockImplementation(() => {});
		controller.setupKeyHandlers();
		t.setOverlayVisible(true);
		t.setFocused(fakeNode());

		for (const id of ["ctrl+t", "alt+l", "ctrl+o"]) expect(t.press(id)).toBe("unhandled");
		expect(toggle).not.toHaveBeenCalled();
		expect(t.ctx.resetDisplayAfterAppearanceRefresh).not.toHaveBeenCalled();
		expect(t.ctx.toolOutputExpanded).toBe(false);
	});

	it("leaves keys a focused view binds itself (the tree selector's Alt+L, Ctrl+Shift+O) to it", () => {
		const t = wired();
		t.setFocused(fakeNode("list", key => key.id === "alt+l" || key.id === "ctrl+shift+o"));

		expect(t.press("alt+l")).toBe("focused");
		expect(t.press("ctrl+shift+o")).toBe("focused");
		expect(t.ctx.resetDisplayAfterAppearanceRefresh).not.toHaveBeenCalled();
		expect(t.ctx.toolActivity).toBe("detailed");

		// A remapped display reset reaches the app again.
		t.setKeys({ "app.display.reset": ["ctrl+l"] });
		expect(t.press("ctrl+l")).toBe("global");
		expect(t.ctx.resetDisplayAfterAppearanceRefresh).toHaveBeenCalledTimes(1);
	});

	it("defers external editing and the local picker while an extension dialog holds focus", () => {
		const t = createContext();
		const controller = new InputController(t.ctx);
		const openExternalEditor = vi.spyOn(controller, "openExternalEditor").mockResolvedValue();
		const openLocalFilePicker = vi.spyOn(controller, "openLocalFilePicker").mockResolvedValue();
		controller.setupKeyHandlers();

		expect(t.press("alt+g")).toBe("global");
		expect(openLocalFilePicker).toHaveBeenCalledTimes(1);

		// A second Alt+G while the picker is up must not stack another picker.
		const field = fakeNode("input");
		const dialog = { kind: "col", handlers: {}, children: () => [field] } as unknown as UiNode;
		const handle: OverlayHandle = { node: dialog, closed: false, close: vi.fn() };
		Object.assign(t.ctx, { hookSelector: handle });
		t.setFocused(field);
		expect(t.press("alt+g")).toBe("unhandled");
		expect(t.press("ctrl+g")).toBe("unhandled");
		expect(openLocalFilePicker).toHaveBeenCalledTimes(1);
		expect(openExternalEditor).not.toHaveBeenCalled();
	});

	it("refuses Alt+G when collabGuest is active", async () => {
		const t = wired({ ctx: { collabGuest: {} } });
		expect(t.press("alt+g")).toBe("global");
		await Promise.resolve();
		expect(t.ctx.showStatus).toHaveBeenCalledWith("/local is host-only during a collab session");
	});
});

describe("InputController global tool-output expand (ctrl+o)", () => {
	it("toggles tool-output expansion from the editor and when a non-editor prompt holds focus (#7837)", () => {
		const t = wired();
		expect(t.press("ctrl+o")).toBe("global");
		expect(t.ctx.toolOutputExpanded).toBe(true);
		// An approval / select prompt owns keyboard focus, not the editor.
		t.setFocused(fakeNode());
		expect(t.press("ctrl+o")).toBe("global");
		expect(t.ctx.toolOutputExpanded).toBe(false);
	});

	it("lets a focused prompt that reveals details take ctrl+o, but honors a remapped expand key", () => {
		const t = wired({ keys: { ...KEYS, "app.tools.expand": ["ctrl+x"] } });
		t.setFocused(fakeNode("col", key => key.id === "ctrl+o"));
		expect(t.press("ctrl+o")).toBe("focused");
		expect(t.ctx.toolOutputExpanded).toBe(false);
		expect(t.press("ctrl+x")).toBe("global");
		expect(t.ctx.toolOutputExpanded).toBe(true);
	});
});
