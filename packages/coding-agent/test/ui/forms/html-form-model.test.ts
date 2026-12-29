import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { HtmlFormResult } from "../../../src/tools/html-form/data";
import { parseHtmlForm } from "../../../src/tools/html-form/parse";
import type { DialogVim } from "../../../src/ui/composer/vim-editor";
import { type HtmlFormCallbacks, HtmlFormModel } from "../../../src/ui/forms/html-form";
import { keyEvent } from "../../helpers/input-harness";

const DB_FORM = `<form>
<fieldset><legend>Database</legend>
<label><input type="radio" name="db" value="sqlite" checked> SQLite</label><br>
<label><input type="radio" name="db" value="pg"> Postgres</label>
</fieldset>
</form>`;

const ONE_FIELD = `<form><label>Answer <input name="answer"></label></form>`;

function dialog(html: string, callbacks: Partial<HtmlFormCallbacks> = {}, vim?: DialogVim) {
	const onSubmit = vi.fn<(result: HtmlFormResult) => void>();
	const onCancel = vi.fn();
	const model = new HtmlFormModel(parseHtmlForm(html), { onSubmit, onCancel, ...callbacks }, vim ? { vim } : {});
	/** Press keys by id (`enter`, `ctrl+v`), or type each character of a `"text"`. */
	const press = (...keys: string[]): void => {
		for (const key of keys) {
			if (key.startsWith('"')) for (const ch of key.slice(1, -1)) model.key(keyEvent(ch));
			else model.key(keyEvent(key));
		}
	};
	return { model, press, onSubmit, onCancel };
}

function clipboardDialog(html = ONE_FIELD, callbacks: Partial<HtmlFormCallbacks> = {}) {
	const reads: PromiseWithResolvers<boolean>[] = [];
	const onPasteClipboard = vi.fn(() => {
		const read = Promise.withResolvers<boolean>();
		reads.push(read);
		return read.promise;
	});
	const form = dialog(html, { onPasteClipboard, ...callbacks });
	const settle = (text?: string) => {
		if (text !== undefined) form.model.paste(text);
		reads[0]!.resolve(text !== undefined);
		return reads[0]!.promise;
	};
	return { ...form, settle, onPasteClipboard };
}

const textarea = `<form><label>Notes <textarea name="notes"></textarea></label></form>`;
const twoFields = `<form><label>A <input name="a"></label><label>B <input name="b"></label></form>`;

describe("html form model", () => {
	describe("actions beside Cancel and Submit", () => {
		/** A form with a required name and a Decline action, its keys on the Submit row. */
		function onSubmitRow() {
			const onAction = vi.fn();
			const onCancel = vi.fn();
			const onSubmit = vi.fn<(result: HtmlFormResult) => void>();
			const model = new HtmlFormModel(
				parseHtmlForm(`<form><label>Name <input name="name" required></label></form>`),
				{ onSubmit, onCancel, onAction },
				{ actions: [{ id: "decline", label: "Decline" }] },
			);
			const press = (...keys: string[]): void => {
				for (const key of keys) model.key(keyEvent(key));
			};
			press("tab");
			return { model, press, onAction, onCancel, onSubmit };
		}

		it("lets the keyboard cancel a plain form without submitting its checked default", () => {
			const { press, onSubmit, onCancel } = dialog(DB_FORM);
			press("tab", "right", "enter");
			expect(onCancel).toHaveBeenCalledTimes(1);
			expect(onSubmit).not.toHaveBeenCalled();
		});

		it("ends once however it ends: a repeated Enter or a later Cancel reports nothing more", () => {
			const declined = onSubmitRow();
			declined.press("right", "enter", "enter", "right", "enter"); // Decline twice, then Cancel
			expect(declined.onAction.mock.calls).toEqual([["decline"]]);
			expect(declined.onCancel).not.toHaveBeenCalled();

			const submitted = onSubmitRow();
			submitted.press("enter");
			submitted.model.action("cancel", "actions/cancel");
			expect(submitted.onSubmit).toHaveBeenCalledTimes(1);
			expect(submitted.onCancel).not.toHaveBeenCalled();
		});

		it("forgets the pick when focus leaves the Submit row, so Enter there submits again", () => {
			const { press, onAction, onSubmit } = onSubmitRow();
			press("right", "shift+tab", ..."ada", "tab", "enter");
			expect(onSubmit).toHaveBeenCalledWith({ data: { name: "ada" } });
			expect(onAction).not.toHaveBeenCalled();
		});
	});

	it("flags rule breaks without blocking Submit, an empty required field once passed over", () => {
		const { model, press, onSubmit } = dialog(`<form>
<label>Name <input name="name" required></label>
<label>Code <input name="code" pattern="[A-Z]{3}"></label>
</form>`);
		expect(model.error(0)).toBeUndefined();
		press("enter", '"abc"');
		expect(model.error(0)).toBe("Required");
		expect(model.error(1)).toBe("Must match [A-Z]{3}");
		press("enter", "enter");
		expect(onSubmit).toHaveBeenCalledWith({ data: { name: "", code: "abc" } });
	});

	it("submits a note on an unchecked option, marked unchosen, with its line breaks", () => {
		const { model, press } = dialog(`<form><fieldset><legend>Next steps</legend>
<label><input type="checkbox" name="steps" value="tests"> Add tests</label>
<label><input type="checkbox" name="steps" value="docs"> Write docs</label>
</fieldset></form>`);
		press("n", '"too broad"', "shift+enter", '"split it"', "enter");
		expect(model.answer(0).checked.has(0)).toBe(false);
		expect(model.notes()).toEqual([
			expect.objectContaining({ name: "steps", option: "Add tests", unchosen: true, text: "too broad\nsplit it" }),
		]);
		expect(model.notes()[0]).not.toHaveProperty("value");
	});

	describe("text paste", () => {
		it("preserves normalized newlines in a textarea", () => {
			const { model } = dialog(textarea);
			model.paste("line1\r\nline2");
			expect(model.data()).toEqual({ notes: "line1\nline2" });
		});

		it("uses pasted Other text instead of the preselected radio answer", () => {
			const { model, press } = dialog(DB_FORM);
			press("down", "down");
			model.paste("duckdb");
			expect(model.data()).toMatchObject({ db: "duckdb" });
		});

		it("pastes to the original field after Tab without submitting, then returns to the focused field", async () => {
			const { model, press, settle, onSubmit } = clipboardDialog(twoFields);
			press("ctrl+v", "tab");
			await settle("clip");
			model.paste("again");
			expect(model.data()).toEqual({ a: "clip", b: "again" });
			expect(onSubmit).not.toHaveBeenCalled();
		});

		it.each(["text note", "image note", "radio row"])("routes the paste key on a %s", place => {
			const onPasteImage = vi.fn();
			const { model, press, onPasteClipboard } = clipboardDialog(
				DB_FORM,
				place === "image note" ? { onPasteImage } : {},
			);
			if (place !== "radio row") model.startNote();
			press("ctrl+v");
			expect(onPasteImage).toHaveBeenCalledTimes(place === "image note" ? 1 : 0);
			expect(onPasteClipboard).toHaveBeenCalledTimes(place === "text note" ? 1 : 0);
			if (place === "text note") {
				model.paste("why sqlite");
				press("enter");
				expect(model.notes()).toMatchObject([{ text: "why sqlite" }]);
			}
		});

		it.each(["clipboard", undefined])("holds submit pending paste result %p", async text => {
			const { press, settle, onSubmit } = clipboardDialog();
			press("ctrl+v", "enter");
			expect(onSubmit).not.toHaveBeenCalled();
			await settle(text);
			if (text === undefined) {
				expect(onSubmit).not.toHaveBeenCalled();
				press("enter");
			}
			expect(onSubmit).toHaveBeenCalledWith({ data: { answer: text ?? "" } });
		});

		it("delivers paste reserved before hiding while refusing new ones", async () => {
			const { model, press, settle, onPasteClipboard } = clipboardDialog();
			press("ctrl+v", "alt+h", "ctrl+v");
			expect(model.hidden.peek()).toBe(true);
			expect(onPasteClipboard).toHaveBeenCalledTimes(1);
			await settle("clipboard");
			expect(model.data()).toEqual({ answer: "clipboard" });
			model.paste("later");
			expect(model.data()).toEqual({ answer: "clipboard" });
		});
	});

	describe("free-text images", () => {
		const image = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });

		it("marks an image at the caret of a text field and submits it with that field's images", () => {
			const { model, press } = dialog(ONE_FIELD, { onPasteImage: () => {} });
			press('"see "');
			expect(model.attachImage(image("a"), { width: 4, height: 2 })).toBe(true);
			expect(model.data()).toEqual({ answer: "see [Image #1, 4x2]" });
			expect(model.images().get("answer")).toEqual([image("a")]);
		});

		it("renumbers markers by appearance and reorders their images to match", () => {
			const { model } = dialog(ONE_FIELD, { onPasteImage: () => {} });
			model.attachImage(image("a"));
			model.key(keyEvent("home"));
			model.attachImage(image("b"));
			expect(model.data()).toEqual({ answer: "[Image #1][Image #2]" });
			expect(model.images().get("answer")).toEqual([image("b"), image("a")]);
		});

		it("moves across and deletes a whole image without consuming identical plain text", () => {
			const { model, press } = dialog(ONE_FIELD, { onPasteImage: () => {} });
			model.attachImage(image("a"));
			const label = model.answer(0).text.text;
			model.paste(label);
			press("home", "right");
			expect(model.answer(0).text.cursor).toBe(label.length);
			press("backspace");
			expect(model.result()).toEqual({ data: { answer: label } });
		});

		it("restores image ownership when a Vim deletion in a textarea is undone", () => {
			const { model, press } = dialog(textarea, { onPasteImage: () => {} }, {});
			model.attachImage(image("a"));
			press("escape", "0", "x");
			expect(model.result()).toEqual({ data: { notes: "" } });
			press("u");
			expect(model.result()).toEqual({ data: { notes: "[Image #1]" }, images: new Map([["notes", [image("a")]]]) });
		});

		it("attaches to a choice's Other answer, and drops the image with the answer", () => {
			const { model, press } = dialog(DB_FORM, { onPasteImage: () => {} });
			press("down", "down");
			expect(model.attachImage(image("a"))).toBe(true);
			expect(model.data()).toEqual({ db: "[Image #1]" });
			press("up", "space");
			expect(model.data()).toEqual({ db: "pg" });
			expect(model.images().size).toBe(0);
		});

		it("refuses an image on an option row and in a form that takes no images", () => {
			const onOptionRow = dialog(DB_FORM, { onPasteImage: () => {} });
			expect(onOptionRow.model.attachImage(image("a"))).toBe(false);
			const noImages = dialog(ONE_FIELD);
			expect(noImages.model.imagesTaken()).toBe(false);
			expect(noImages.model.attachImage(image("a"))).toBe(false);
			expect(dialog(ONE_FIELD, { onPasteImage: () => {} }).model.imagesTaken()).toBe(true);
		});

		it("routes the paste key to the image paste on a box that takes images, else to the clipboard text", () => {
			const images = clipboardDialog(ONE_FIELD, { onPasteImage: vi.fn() });
			images.press("ctrl+v");
			expect(images.onPasteClipboard).not.toHaveBeenCalled();
			const textOnly = clipboardDialog(ONE_FIELD);
			textOnly.press("ctrl+v");
			expect(textOnly.onPasteClipboard).toHaveBeenCalledTimes(1);
		});
	});

	describe("Vim mode", () => {
		const VIM: DialogVim = {};
		const EXTRAS_FORM = `<form>
<fieldset><legend>Database</legend>
<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
<label><input type="radio" name="db" value="pg"> Postgres</label>
</fieldset>
<fieldset><legend>Extras</legend>
<label>Region <select name="region"><option value="us">US</option><option value="eu">EU</option></select></label>
<label>Notes<textarea name="notes"></textarea></label>
</fieldset>
</form>`;

		it("Esc in a textarea leaves Insert first; only a quiet Normal mode hands the keys back", () => {
			const releaseKeys = vi.fn();
			const { model, press } = dialog(textarea, { releaseKeys }, VIM);
			press('"draft"', "escape");
			expect(releaseKeys).not.toHaveBeenCalled();
			press('"x"');
			expect(model.data()).toEqual({ notes: "draf" });
			press("escape");
			expect(releaseKeys).toHaveBeenCalledTimes(1);
		});

		it("Esc in an option note leaves Insert, so Enter still saves it; a reopened note types again", () => {
			const { model, press } = dialog(DB_FORM, {}, VIM);
			press("down", "n", '"why postgres"', "escape");
			expect(model.note.peek()).toMatchObject({ field: 0, option: 1 });
			press("enter");
			expect(model.answer(0).notes.get(1)).toBe("why postgres");
			// Closed from Normal mode, the note still reopens in Insert mode.
			press("n", '"!"', "escape", "enter");
			expect(model.answer(0).notes.get(1)).toBe("why postgres!");
		});

		it("the Other answer takes Vim keys, and Esc leaves Insert before it hands the keys back", () => {
			const releaseKeys = vi.fn();
			const { model, press } = dialog(DB_FORM, { releaseKeys }, VIM);
			press("down", "down", '"my own answer"', "escape");
			expect(releaseKeys).not.toHaveBeenCalled();
			press('"bdw"');
			expect(model.data()).toEqual({ db: "my own" });
			press("escape");
			expect(releaseKeys).toHaveBeenCalledTimes(1);
		});

		it("a one-line text input takes Vim keys; a password stays a plain masked input", () => {
			const releaseKeys = vi.fn();
			const { model, press } = dialog(
				`<form><label>Name <input type="text" name="name"></label><label>Secret <input type="password" name="pw"></label></form>`,
				{ releaseKeys },
				VIM,
			);
			press('"hello world"', "escape");
			expect(releaseKeys).not.toHaveBeenCalled();
			press('"bD"');
			expect(model.data()).toMatchObject({ name: "hello " });
			press("tab", '"abc"');
			// No Vim mode in the password: Esc goes straight back to the composer.
			press("escape");
			expect(releaseKeys).toHaveBeenCalledTimes(1);
			expect(model.data()).toMatchObject({ pw: "abc" });
		});

		it("j/k step between option rows like ↓/↑, while text boxes and dropdowns keep the letters", () => {
			const { model, press } = dialog(EXTRAS_FORM, {}, VIM);
			press("j");
			expect(model.row.peek()).toBe(1);
			press("k");
			expect(model.row.peek()).toBe(0);
			// Without Vim mode `j` is no row key.
			const plain = dialog(EXTRAS_FORM);
			plain.press("j");
			expect(plain.model.row.peek()).toBe(0);
			// In a text box `j` is text again.
			const text = dialog(`<form><label>Name <input type="text" name="name"></label></form>`, {}, VIM);
			text.press("j");
			expect(text.model.data()).toEqual({ name: "j" });
			// A closed dropdown keeps its letter type-ahead: `k` picks Kotlin instead of moving.
			const select = dialog(
				`<form><label>Lang <select name="lang"><option value="json">JSON</option><option value="kotlin">Kotlin</option></select></label></form>`,
				{},
				VIM,
			);
			select.press("k");
			expect(select.model.data()).toEqual({ lang: "kotlin" });
			// On Submit `k` goes back up.
			const submit = dialog(EXTRAS_FORM, {}, VIM);
			submit.model.active.set("submit");
			submit.press("k");
			expect(submit.model.active.peek()).toBe(2);
		});

		it("text boxes starting in Normal mode: j/k on the box's edge line step to the next or previous field", () => {
			const { model, press } = dialog(twoFields, {}, { startMode: () => "normal" });
			// Normal mode: the letters are commands, so nothing is typed, and `j` leaves the one-line box.
			press("j", "i", '"two"', "escape", "k", "a", '"one"');
			expect(model.data()).toEqual({ a: "one", b: "two" });
		});

		it("Ctrl+R redoes in Normal mode and is no redo in Insert mode", () => {
			const { model, press } = dialog(ONE_FIELD, {}, VIM);
			press('"abc"', "escape", "u");
			expect(model.data()).toEqual({ answer: "" });
			press("ctrl+r");
			expect(model.data()).toEqual({ answer: "abc" });
			press("u", "i", "ctrl+r");
			expect(model.data()).toEqual({ answer: "" });
		});

		it("undoes a paste in Normal mode as one step, and a paste in Insert mode with its session", () => {
			const { model, press } = dialog(ONE_FIELD, {}, VIM);
			press('"a"', "escape");
			model.paste("pasted");
			expect(model.data()).toEqual({ answer: "pasteda" });
			press("u");
			expect(model.data()).toEqual({ answer: "a" });
			press("A");
			model.paste("!");
			press('"?"', "escape", "u");
			expect(model.data()).toEqual({ answer: "a" });
		});
	});
});
