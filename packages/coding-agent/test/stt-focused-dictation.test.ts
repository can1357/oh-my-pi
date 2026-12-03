/** Dictation targets that follow the keyboard focus and edit a field's text. */
import { describe, expect, it } from "bun:test";
import type { EditableField } from "@oh-my-pi/pi-tui";
import { type DictationTarget, FieldDictationTarget, FocusedDictationTarget } from "@oh-my-pi/pi-coding-agent/stt";

/** A one-line field whose text, caret and edits are plain state. */
function fakeField(initial = "") {
	const state = { text: initial, cursor: initial.length, edits: 0 };
	const field = {
		text: () => state.text,
		cursor: () => state.cursor,
		replace: (from: number, to: number, text: string) => {
			state.text = state.text.slice(0, from) + text + state.text.slice(to);
			state.cursor = from + text.length;
			state.edits++;
			return true;
		},
	} as unknown as EditableField;
	return { state, field };
}

/** A target over a string, with the mic glyph and submits it was given. */
function fakeTarget(initial = "") {
	const { state, field } = fakeField(initial);
	const log = { glyph: undefined as string | undefined, submits: 0 };
	const target: DictationTarget = new FieldDictationTarget(field, () => log.submits++);
	target.setCaretGlyph = glyph => {
		log.glyph = glyph;
	};
	return { state, log, target };
}

describe("FieldDictationTarget", () => {
	it("shows the volatile words at the caret until the final ones replace them", () => {
		const { state, field } = fakeField("fix ");
		const target = new FieldDictationTarget(field, () => {});
		target.setVolatileText("the bu");
		target.setVolatileText("the build");
		expect(state.text).toBe("fix the build");
		target.commitVolatileText("the build now");
		expect(state.text).toBe("fix the build now");
		// Committed words are final: the next volatile words start after them.
		target.setVolatileText(" ok");
		target.clearVolatileText();
		expect(state.text).toBe("fix the build now");
	});

	it("keeps words that typing moved out of place instead of overwriting the text there", () => {
		const { state, field } = fakeField("");
		const target = new FieldDictationTarget(field, () => {});
		target.setVolatileText("hello");
		state.text = ">> hello";
		state.cursor = state.text.length;
		target.commitVolatileText("hello world");
		expect(state.text).toBe(">> hellohello world");
	});

	it("deletes before the caret", () => {
		const { state, field } = fakeField("send it");
		new FieldDictationTarget(field, () => {}).deleteBeforeCursor(3);
		expect(state.text).toBe("send");
	});
});

describe("FocusedDictationTarget", () => {
	it("writes to the target focused when each words arrive, and to the fallback when none is", () => {
		const first = fakeTarget();
		const second = fakeTarget();
		const fallback = fakeTarget();
		let focused: DictationTarget | null = first.target;
		const target = new FocusedDictationTarget(() => focused, fallback.target);
		target.commitVolatileText("one");
		focused = second.target;
		target.commitVolatileText(" two");
		focused = null;
		target.commitVolatileText(" three");
		expect([first.state.text, second.state.text, fallback.state.text]).toEqual(["one", " two", " three"]);
	});

	it("moves the volatile words and the mic glyph with the focus", () => {
		const first = fakeTarget();
		const second = fakeTarget();
		let focused: DictationTarget = first.target;
		const target = new FocusedDictationTarget(() => focused, fakeTarget().target);
		target.setCaretGlyph("mic");
		target.setVolatileText("hel");
		expect([first.state.text, first.log.glyph]).toEqual(["hel", "mic"]);
		focused = second.target;
		target.setVolatileText("hello");
		expect([first.state.text, first.log.glyph]).toEqual(["", undefined]);
		expect([second.state.text, second.log.glyph]).toEqual(["hello", "mic"]);
		target.commitVolatileText("hello there");
		target.setCaretGlyph(undefined);
		expect([second.state.text, second.log.glyph]).toEqual(["hello there", undefined]);
	});

	it("trims a spoken command where its words went, and submits only while the focus is still there", () => {
		const first = fakeTarget();
		const second = fakeTarget();
		let focused: DictationTarget = first.target;
		const target = new FocusedDictationTarget(() => focused, fakeTarget().target);
		target.commitVolatileText("run it send");
		target.deleteBeforeCursor(5);
		target.submit();
		expect([first.state.text, first.log.submits]).toEqual(["run it", 1]);
		focused = second.target;
		target.deleteBeforeCursor(3);
		target.submit();
		expect([first.state.text, first.log.submits, second.log.submits]).toEqual(["run", 1, 0]);
	});
});
