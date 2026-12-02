/**
 * Dictation (the toggle key) and copy-prompt act on the text field that holds the typing: the composer
 * by default, the open answer of an ask form, the composer's draft while an approval prompt holds the
 * keys. The microphone is replaced by the target the capture would write into.
 */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type DictationTarget, STTController } from "@oh-my-pi/pi-coding-agent/stt";
import { cfgSttEnabled } from "@oh-my-pi/pi-coding-agent/stt/settings";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { pressKey } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

const FORM = `<form><label>Name <input name="name"></label></form>`;
const CHOICE_FORM = `<form><label><input type="radio" name="db" value="sqlite" checked> SQLite</label><label><input type="radio" name="db" value="postgres"> Postgres</label></form>`;
const APPROVAL = {
	full: "Allow tool: bash\nCommand: rm -rf build",
	compact: "Allow tool: bash\nCommand: rm -rf build",
};

describe("the text field that holds the typing", () => {
	const h = useModeHarness({ setup: () => cfgSttEnabled.override(settings, true) });

	beforeEach(async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		await h.term.settle();
		await h.mode.initHooksAndCustomTools();
		h.mode.keybindings.setUserBindings({ "app.stt.toggle": ["ctrl+t"] });
	});

	const ui = () => h.mode.getToolUIContext() as Required<Pick<ExtensionUIContext, "approve" | "formDialog">>;
	const composer = () => h.mode.composer;
	const MIC = "◉";
	const screen = () => h.term.screen().join("\n");

	/** Start a dictation the way the toggle key does; what its capture would write into. */
	async function startDictation(): Promise<DictationTarget | undefined> {
		let target: DictationTarget | undefined;
		vi.spyOn(STTController.prototype, "toggle").mockImplementation(async editor => {
			target = editor as DictationTarget;
		});
		await h.mode.handleSTTToggle();
		return target;
	}

	describe("dictation", () => {
		it("goes to an ask form's open answer, leaving the composer alone", async () => {
			const answer = ui().formDialog(FORM);
			expect(h.mode.focusedField()?.node).not.toBe(composer().field);
			const target = (await startDictation())!;
			target.setVolatileText("grace");
			expect(h.mode.focusedField()?.text()).toBe("grace");
			target.commitVolatileText("grace hopper");
			expect(composer().text()).toBe("");
			expect(h.mode.focusedField()?.text()).toBe("grace hopper");
			// A spoken submit command presses Enter where the words went.
			target.submit();
			expect(await answer).toEqual({ data: { name: "grace hopper" } });
		});

		it("goes to the composer's draft while an approval prompt holds the keys", async () => {
			const pending = ui().approve(APPROVAL);
			expect(h.mode.shell.focused()).not.toBe(composer().field);
			const target = (await startDictation())!;
			target.setVolatileText("keep the");
			expect(composer().text()).toBe("keep the");
			target.commitVolatileText("keep the build dir");
			expect(composer().text()).toBe("keep the build dir");
			expect(h.mode.focusedField()?.node).toBe(composer().field);
			pressKey(h.mode.shell, "escape");
			expect(await pending).toBe("deny");
			// Denying leaves the dictated draft where it is.
			expect(composer().text()).toBe("keep the build dir");
		});

		it("follows the focus: the words and the mic land where the keys are when they arrive", async () => {
			const composerGlyph = vi.spyOn(composer(), "setCaretGlyph");
			const answer = ui().formDialog(FORM);
			await h.term.settle();
			const target = (await startDictation())!;
			target.setCaretGlyph(MIC);
			target.commitVolatileText("first");
			target.setVolatileText("second");
			await h.term.settle();
			expect(h.mode.focusedField()?.text()).toBe("firstsecond");
			expect(screen()).toContain(`firstsecond${MIC}`);
			expect(composerGlyph).not.toHaveBeenCalledWith(MIC);
			// The form closes, focus returns to the composer: the live words and the mic move with it.
			pressKey(h.mode.shell, "escape");
			h.mode.shell.overlays.closeAll();
			h.mode.cancelAsk();
			expect(await answer).toBeUndefined();
			target.commitVolatileText(" third");
			await h.term.settle();
			expect(composer().text()).toBe(" third");
			expect(composerGlyph).toHaveBeenCalledWith(MIC);
			expect(screen()).not.toContain(`firstsecond${MIC}`);
			target.setCaretGlyph(undefined);
			await h.term.settle();
			expect(screen()).not.toContain(MIC);
		});

		it("is refused where no text field has the typing", async () => {
			void ui().formDialog(CHOICE_FORM);
			const showStatus = vi.spyOn(h.mode, "showStatus").mockImplementation(() => {});
			expect(h.mode.focusedField()).toBeNull();
			expect(await startDictation()).toBeUndefined();
			expect(showStatus).toHaveBeenCalledWith(expect.stringMatching(/text field/i));
		});

		it("starts from the toggle key in a field that is not the composer", async () => {
			void ui().formDialog(FORM);
			const toggle = vi.spyOn(STTController.prototype, "toggle").mockResolvedValue(undefined);
			pressKey(h.mode.shell, "ctrl+t");
			expect(toggle).toHaveBeenCalledTimes(1);
		});
	});

	describe("the mic glyph", () => {
		it.each([
			["an ask form's open answer", "Ada", () => void ui().formDialog(FORM)],
			["a hook input", "Grace", () => void h.mode.showHookInput("Name?")],
			["the settings search field", "theme", () => h.mode.showSettingsSelector()],
		])("shows at the end of %s and goes when dictation stops", async (_name, words, open) => {
			open();
			await h.term.settle();
			const target = (await startDictation())!;
			target.commitVolatileText(words);
			target.setCaretGlyph(MIC);
			await h.term.settle();
			expect(screen()).toContain(`${words}${MIC}`);
			target.setCaretGlyph(undefined);
			await h.term.settle();
			expect(screen()).not.toContain(MIC);
		});
	});

	describe("copy-prompt", () => {
		const copy = () => vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);

		it("copies the composer's draft", () => {
			const spy = copy();
			composer().setText("draft text");
			pressKey(h.mode.shell, "alt+shift+c");
			expect(spy).toHaveBeenCalledWith("draft text");
		});

		it("copies an ask form's open answer, not the composer's draft", () => {
			const spy = copy();
			void ui().formDialog(FORM);
			composer().setText("draft text");
			expect(h.mode.focusedField()?.node).not.toBe(composer().field);
			pressKey(h.mode.shell, "alt+shift+c");
			expect(spy).not.toHaveBeenCalled();
			for (const key of "Ada") pressKey(h.mode.shell, key);
			pressKey(h.mode.shell, "alt+shift+c");
			expect(spy).toHaveBeenCalledWith("Ada");
		});

		it("copies the composer's draft while an approval prompt holds the keys", async () => {
			const spy = copy();
			composer().setText("typed under the prompt");
			const pending = ui().approve(APPROVAL);
			pressKey(h.mode.shell, "alt+shift+c");
			expect(spy).toHaveBeenCalledWith("typed under the prompt");
			pressKey(h.mode.shell, "escape");
			await pending;
		});

		it("leaves the key alone where no text field has the typing", () => {
			const spy = copy();
			void ui().formDialog(CHOICE_FORM);
			pressKey(h.mode.shell, "alt+shift+c");
			expect(spy).not.toHaveBeenCalled();
		});
	});
});
