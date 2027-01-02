/**
 * Composer behaviour beyond the corpus: submission (atoms expanded, the
 * submit transform), extension hooks, the shape registry, undo and Vim.
 */
import { describe, expect, test, vi } from "bun:test";
import { createRoot, setNativeRenderingForTest, signal } from "@oh-my-pi/pi-tui";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	Composer,
	type ComposerOptions,
	composerShape,
	registerComposerShape,
} from "../../../src/ui/composer";
import { formatAtomChip } from "../../../src/atoms";
import { composerShapePreviewRows } from "../../../src/ui/styles/overlays/composer-shape-preview";
import { typeKeys, withKeybindings } from "../../helpers/tcodingagen30-composer";
import { fixtureProvider, sendPaste, settle } from "./harness";

/** A painted composer (rows-based keys such as history see a layout) whose submissions land in `sent`. */
function make(options: ComposerOptions = {}) {
	const sent: string[] = [];
	return createRoot(() => {
		const composer = new Composer({ onSubmit: text => sent.push(text), ...options });
		paintNode(corpusEnvironment("dark"), composer.node, 80);
		return { composer, sent, type: (...keys: string[]) => typeKeys(composer, ...keys) };
	});
}

const rows = (composer: Composer, width = 80) =>
	plainRows([...paintNode(corpusEnvironment("dark"), composer.node, width).rows]);
const SELECT_ALL = "\x1b[97;9u";
const UP = "\x1b[A";
const PASTE_LABEL = formatAtomChip({ type: "paste", n: 1, content: "" }).label;
const IMAGE_LABEL = formatAtomChip({ type: "image", n: 1 }).label;
const lines = (count: number, prefix = "l") => Array.from({ length: count }, (_, i) => `${prefix}${i}`).join("\n");

test("submission expands pastes and chips, applies the transform (undefined keeps the draft), keeps history", () => {
	const { composer, type, sent } = make();
	type("see ");
	sendPaste(composer.node, composer.field, lines(12));
	// The paste collapses into a text chip, staged with the space after it.
	expect(composer.text()).toBe(`see ${PASTE_LABEL} `);
	composer.setSubmitTransform(() => undefined);
	type("\r");
	expect(composer.text()).toBe(`see ${PASTE_LABEL} `);
	composer.setSubmitTransform(text => text.toUpperCase());
	type("\r");
	expect(sent).toEqual([`SEE ${lines(12, "L")} `]);
	expect(composer.text()).toBe("");
	type(UP);
	expect(composer.text()).toBe(`see ${PASTE_LABEL} `);
});

describe("editing chords", () => {
	test("character jumps skip the current character, cross lines, and consume the target rather than typing it", () => {
		const { composer, type } = make({ text: "a b\nab" });
		type("\x01", "\x1b[93;7u", "a"); // Home on the last line; jump backward to the earlier 'a'.
		expect(composer.cursor()).toBe(0);
		type("\x1d", "a");
		expect(composer.cursor()).toBe(4);
		type("\x1d", "z"); // Not found: consume z, stay put.
		expect(composer.text()).toBe("a b\nab");
		expect(composer.cursor()).toBe(4);
		type("\x1d", "\x1d", "x"); // Repeating the chord disarms it.
		expect(composer.text()).toBe("a b\nxab");
	});

	test("rebound jump takes a space as a target, even with space bound to dictation", () =>
		withKeybindings({ "tui.editor.jumpForward": "f2" }, () => {
			const { composer, type } = make({ text: "one two" });
			composer.setSpaceHold(["space"], { enabled: () => true, onStart() {}, onEnd() {} });
			type("\x01", "\x1bOQ", " ");
			expect(composer.cursor()).toBe(3);
			expect(composer.text()).toBe("one two");
		}));

	test("a dictation in progress keeps the draft through user submits, but its own submit trigger still works", () => {
		const busy = signal(true);
		const { composer, type, sent } = make({ text: "speaking", dictating: busy });
		type("\r");
		composer.field.handlers.onSend?.("other", { type: "send", key: "input", text: "other" });
		expect(composer.text()).toBe("speaking");
		expect(sent).toEqual([]);
		composer.submit();
		busy.set(false);
		type("ready", "\r");
		expect(sent).toEqual(["speaking", "ready"]);
	});

	test("when Enter makes new lines and Shift+Enter sends, backslash + Enter sends without the backslash", () =>
		withKeybindings({ "tui.input.newLine": "enter", "tui.input.submit": "shift+enter" }, () => {
			const { composer, type, sent } = make();
			type("one", "\r", "two\\", "\r");
			expect(sent).toEqual(["one\ntwo"]);
			expect(composer.text()).toBe("");
		}));
});

describe("browsing predicted follow-ups", () => {
	const down = "\x1b[B";
	const choices = ["run the tests", "check the rollback with the new rows still present", "show the diff"];

	test("browsing leaves history and the draft alone until a choice is inserted", () => {
		const { composer, type, sent } = make({ history: ["earlier request"] });
		const accepted: number[] = [];
		composer.setPredictions({ choices: () => choices, shown() {}, accepted: rank => accepted.push(rank) });
		type(UP, down);
		expect(composer.text()).toBe("");
		expect(composer.completing()).toBe(false);
		type(down, down, "\x1b");
		expect(composer.text()).toBe("");
		expect(accepted).toEqual([]);
		expect(rows(composer).join("")).toContain("2 more");
		type(down, UP, "\r");
		expect(composer.text()).toBe(choices[2]!);
		type("\t", down, "\x1b");
		expect(composer.text()).toBe(choices[2]!);
		type("\t", down, "\t");
		expect(composer.text()).toBe(choices[0]!);
		expect(accepted).toEqual([2, 0]);
		expect(sent).toEqual([]);
	});

	test("Vim Normal keeps pending commands and history ahead of browsing", () => {
		const { composer, type, sent } = make({ vim: true, history: ["previous request"] });
		composer.setPredictions({ choices: () => choices, shown() {}, accepted() {} });
		type("\x1b", "d", down);
		expect(composer.completing()).toBe(false);
		type("k");
		expect(composer.text()).toBe("previous request");
		type(down);
		expect(composer.text()).toBe("");
		expect(composer.completing()).toBe(false);
		type(down, down, "\r");
		expect(composer.text()).toBe(choices[1]!);
		expect(sent).toEqual([]);
	});

	test("a narrow composer keeps the ghost instead of a clipped count or an invisible hit", () => {
		const { composer, type } = make();
		composer.setPredictions({ choices: () => choices, shown() {}, accepted() {} });
		for (const width of [16, 24]) {
			const frame = paintNode(corpusEnvironment("dark"), composer.node, width);
			expect(plainRows([...frame.rows]).join("")).toContain("run the");
			expect(frame.hits?.some(hit => hit.act === "composer.predictions")).not.toBe(true);
		}
		type(down, down, "\t");
		expect(composer.text()).toBe(choices[1]!);
	});

	test("a notice hides the count and Down ignores the covered prediction", () => {
		const { composer, type } = make();
		composer.setNotice("recording");
		composer.setPredictions({ choices: () => choices, shown() {}, accepted() {} });
		expect(rows(composer).join("")).not.toContain("2 more");
		type(down);
		expect(composer.completing()).toBe(false);
		composer.setNotice(undefined);
		type(down, down, "\r");
		expect(composer.text()).toBe(choices[1]!);
	});

	test("accepting rechecks an offer retired without a reactive update", () => {
		const { composer, type, sent } = make();
		let current: readonly string[] | undefined = choices;
		const accepted: number[] = [];
		composer.setPredictions({ choices: () => current, shown() {}, accepted: rank => accepted.push(rank) });
		type(down, down);
		expect(composer.completing()).toBe(true);
		current = undefined;
		type("\r");
		expect(composer.completing()).toBe(false);
		expect(composer.text()).toBe("");
		expect(accepted).toEqual([]);
		expect(sent).toEqual([]);
	});

	test("keys pressed at a list that just retired never reach the draft, the app or the new offers", () => {
		const { composer, type, sent } = make({ history: ["earlier request"] });
		const offers = signal<readonly string[]>(choices);
		const leaked: string[] = [];
		const accepted: number[] = [];
		composer.addKeyHandler(key => {
			leaked.push(key.id);
			return false;
		});
		composer.setPredictions({ choices: offers, shown() {}, accepted: rank => accepted.push(rank) });
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
		try {
			for (const key of ["\t", "\r", "\x1b[C", "\x1b", UP, down]) {
				offers.set(choices);
				type("x", "\x7f", down, down);
				expect(composer.completing()).toBe(true);
				leaked.length = 0;
				offers.set(["deploy to production", "other request"]);
				type(key, key);
				expect(composer.completing()).toBe(false);
				expect(composer.text()).toBe("");
				expect(leaked).toEqual([]);
			}
			expect(accepted).toEqual([]);

			// The list over an inserted draft: Enter must not send that draft.
			offers.set(choices);
			type("x", "\x7f", "\t", "\t");
			expect(composer.completing()).toBe(true);
			offers.set(["deploy to production", "other request"]);
			type("\r");
			expect(composer.text()).toBe(choices[0]!);
			expect(sent).toEqual([]);
			// Typing shows the user moved on; so does time.
			type("!", "\r");
			expect(sent).toEqual([`${choices[0]}!`]);
			offers.set(choices);
			type(down);
			offers.set(["deploy to production", "other request"]);
			now.mockReturnValue(1_000_500);
			type("\t");
			expect(composer.text()).toBe("deploy to production");
		} finally {
			now.mockRestore();
		}
	});

	test("a suggestion taller than the screen scrolls to its ending before the next one is highlighted", () => {
		const { composer, sent } = make();
		const prefix =
			"check the latest database migration against the restored backup and then report every row that differs on";
		const offers = [`${prefix} STAGING`, `${prefix} PRODUCTION`];
		composer.setPredictions({ choices: () => offers, shown() {}, accepted() {} });
		const term = createTestTerminal(() => ({ dock: composer.node }), { columns: 30, rows: 7 });
		const screen = () => term.screen().join("\n");
		const scrollTo = (text: string) => {
			for (let i = 0; i < 10 && !screen().includes(text); i++) term.press("down");
			expect(screen()).toContain(text);
		};
		try {
			term.focus(composer.field);
			term.press("down");
			expect(screen()).toContain("1 of 2");
			expect(screen()).not.toContain("STAGING");
			scrollTo("STAGING");
			expect(screen()).toContain("1 of 2");
			term.press("down");
			expect(screen()).toContain("2 of 2");
			expect(screen()).toContain("check the latest");
			scrollTo("PRODUCTION");
			expect(screen()).toContain("2 of 2");
			term.press("up");
			expect(screen()).not.toContain("PRODUCTION");
			expect(screen()).toContain("2 of 2");
			// With room for all of it, nothing is left to scroll.
			term.resize(80, 20);
			term.press("up");
			expect(screen()).toContain("1 of 2");
			term.press("enter");
			expect(composer.text()).toBe(offers[0]!);
			expect(sent).toEqual([]);
		} finally {
			term.dispose();
		}
	});

	test("a narrow picker keeps the selected ending visible when suggestions share a prefix", () => {
		const { composer, type, sent } = make();
		const offers = ["staging", "production", "development", "the backup"].map(
			name => `check the latest migration on ${name}`,
		);
		composer.setPredictions({ choices: () => offers, shown() {}, accepted() {} });
		type(down, UP);
		const frame = plainRows([...paintNode(corpusEnvironment("dark"), composer.node, 30, 7).rows]);
		expect(frame.length).toBeLessThanOrEqual(7);
		expect(frame.join("\n")).toContain("4 of 4");
		expect(frame.join("\n")).toContain("the backup");
		type("\r");
		expect(composer.text()).toBe(offers[3]!);
		expect(sent).toEqual([]);
	});

	test("the count and a wrapped continuation line are clickable in the terminal", () => {
		const { composer, sent } = make();
		composer.setPredictions({ choices: () => choices, shown() {}, accepted() {} });
		const term = createTestTerminal(() => ({ dock: composer.node }), { columns: 36, rows: 12 });
		const click = (text: string) => {
			const screen = term.screen();
			const row = screen.findIndex(line => line.includes(text));
			expect(row).toBeGreaterThanOrEqual(0);
			term.mouse({ row, col: screen[row]!.indexOf(text), button: "left", action: "press", mods: [] });
		};
		try {
			term.focus(composer.field);
			click("2 more");
			click("still present");
			expect(composer.text()).toBe(choices[1]!);
			expect(sent).toEqual([]);
		} finally {
			term.dispose();
		}
	});

	test("a retired suggestion cannot be inserted by a late native tap", () => {
		setNativeRenderingForTest(true);
		try {
			const { composer, sent } = make();
			const offers = signal<readonly string[]>(choices);
			composer.setPredictions({ choices: offers, shown() {}, accepted() {} });
			const line = composer.node.children().find(child => child.key() === "line")!;
			const count = line.children().find(child => child.key() === "predictions")!;
			bubbleEvent(pathTo([composer.node], count), {
				type: "action",
				key: "predictions",
				act: "composer.predictions",
				mods: [],
			});
			const list = () =>
				composer.node
					.children()
					.find(child => child.kind === "overlay")!
					.children()[0]!
					.children()
					.find(child => child.kind === "list")!;
			const path = pathTo([composer.node], list());
			offers.set(["new request", "other request"]);
			expect(composer.completing()).toBe(false);
			bubbleEvent(path, { type: "activate", key: "list", item: choices[1]! });
			expect(composer.text()).toBe("");
			typeKeys(composer, "x", "\x7f", down);
			bubbleEvent(pathTo([composer.node], list()), { type: "activate", key: "list", item: "other request" });
			expect(composer.text()).toBe("other request");
			expect(sent).toEqual([]);
		} finally {
			setNativeRenderingForTest(false);
		}
	});

	test("only the rebound Down opens alternatives, never over a partial draft or a single choice", () =>
		withKeybindings({ "tui.editor.cursorDown": "f2" }, () => {
			const { composer, type } = make();
			composer.setPredictions({ choices: () => choices, shown() {}, accepted() {} });
			type(down);
			expect(composer.completing()).toBe(false);
			type("\x1bOQ", down, "\t");
			expect(composer.text()).toBe(choices[1]!);
			composer.setText("run");
			type("\x1bOQ", "\x1b[C");
			expect(composer.text()).toBe(choices[0]!);
			composer.setText("");
			composer.setPredictions({ choices: () => ["just this"], shown() {}, accepted() {} });
			type("\x1bOQ");
			expect(composer.completing()).toBe(false);
			type("\t");
			expect(composer.text()).toBe("just this");
		}));
});

describe("raw field selection", () => {
	test("Cmd+A replaces the multiline draft even when the composer intercepts a large paste", () => {
		const { composer, type } = make({ text: "one\ntwo" });
		type("\x01"); // Ctrl+A is still line start, not select all.
		expect(composer.cursor()).toBe(4);
		type(SELECT_ALL);
		sendPaste(composer.node, composer.field, lines(14));
		type("!");
		expect(composer.expandedText()).toBe(`${lines(14)} !`);
	});
	test("a push-to-talk candidate types over the selection before a hold is recognized", () => {
		const { composer, type } = make({ text: "draft" });
		composer.setSpaceHold(["space"], { enabled: () => true, onStart() {}, onEnd() {} });
		type(SELECT_ALL, " ", "x");
		expect(composer.text()).toBe(" x");
	});
	test("an outside draft change does not revive a previous selection on undo", () => {
		const { composer, type } = make({ text: "draft" });
		type(SELECT_ALL);
		composer.setText("changed");
		composer.undo();
		type("!");
		expect(composer.text()).toBe("draft!");
	});
	test("Tab leaves a selected command intact even with a completion already open", async () => {
		const autocomplete = fixtureProvider({ commands: [{ value: "settings", label: "settings" }], files: [] });
		const { composer, type } = make({ autocomplete });
		type("/sett");
		await settle();
		expect(composer.completing()).toBe(true);
		type(SELECT_ALL, "\t");
		expect(composer.text()).toBe("/sett");
	});
	test("hides the alternate prediction hint while Tab cannot open the list", () => {
		const { composer, type } = make({ text: "test" });
		composer.setPredictions({ choices: () => ["test", "try again"], shown() {}, accepted() {} });
		expect(rows(composer).join("")).toContain("1 more");
		type(SELECT_ALL, "\t");
		expect(rows(composer).join("")).not.toContain("1 more");
		expect(composer.completing()).toBe(false);
		type("\x1b[C");
		expect(rows(composer).join("")).toContain("1 more");
	});
	test("Tab preserves selected text and Right collapses the selection before a ghost can complete it", () => {
		const { composer, type } = make({ text: "test" });
		composer.setPredictions({ choices: () => ["testing now"], shown() {}, accepted() {} });
		composer.setWordCompletion({ revision: () => 0, getWordCompletion: () => "ing", wordCompletionFeedback() {} });

		type(SELECT_ALL, "\t");
		expect(composer.text()).toBe("test");
		expect(rows(composer).join("")).not.toContain("ing");
		composer.setPredictions(undefined);
		type("\t", "\x1b[C");
		expect(composer.text()).toBe("test");
		expect(rows(composer).join("")).toContain("ing");
		type("\t");
		expect(composer.text()).toBe("testing ");
	});
});

describe("extension hooks", () => {
	test("key handlers run before the composer's bindings", () => {
		const { composer, type } = make();
		const remove = composer.addKeyHandler(k => k.id === "x");
		type("axb");
		expect(composer.text()).toBe("ab");
		remove();
		type("x");
		expect(composer.text()).toBe("abx");
	});
	test("shapes: registered ids draw, unknown ids fall back to box", () => {
		registerComposerShape({
			id: "test-bracket",
			sideBorders: false,
			paddingX: 0,
			sideWidth: () => 1,
			row: cx => [`[${cx.text}${cx.pad}]`],
		});
		expect(composerShape("nope").id).toBe("box");
		const { composer, type } = make({ shape: "test-bracket" });
		type("hi");
		expect(rows(composer, 10)).toEqual(["[hi▏     ]"]);
	});
	test("a custom shape keeps the hardware caret on its text row after leading padding", () => {
		const blank = `│${" ".repeat(22)}│`;
		const top = `╭${"─".repeat(22)}╮`;
		const bottom = `╰${"─".repeat(22)}╯`;
		const remove = registerComposerShape({
			id: "test-padded",
			sideBorders: true,
			paddingX: 1,
			sideWidth: paddingX => paddingX + 1,
			top: () => top,
			row: ({ first, last, text, pad }) => ({
				rows: [...(first ? [blank] : []), `│ ${text}${pad} │`, ...(last ? [blank] : [])],
				textRow: first ? 1 : 0,
			}),
			bottom: () => bottom,
		});
		const { composer } = make({ shape: "test-padded", caret: "terminal" });
		const theme = loadThemeSync("dark");
		const term = createTestTerminal(() => ({ dock: composer.node }), { columns: 24, rows: 8, theme });
		try {
			term.focus(composer.field);
			term.type("hello");
			const screen = term.screen();
			expect(screen.slice(-5)).toEqual([top, blank, `│ hello${" ".repeat(16)}│`, blank, bottom]);
			expect(term.cursor()).toEqual({ row: screen.length - 3, col: 7 });
			const preview = plainRows(composerShapePreviewRows(theme, "test-padded", 24));
			expect(preview).toEqual([top, blank, expect.stringContaining("Ask anything"), blank, bottom]);
		} finally {
			term.dispose();
			remove();
		}
	});
});

test("undo: typing is one step per word and its blanks; ctrl+- undoes it", () => {
	const { composer, type } = make();
	type("one two", "\x1f");
	expect(composer.text()).toBe("one ");
	type("\x1f");
	expect(composer.text()).toBe("");
});

test.each(["\x1e", "\x1b[54:94;6u"])("redo: %j restores an undone edit until a new edit replaces it", redo => {
	const { composer, type } = make({ text: "ac" });
	type("\x1b[D", "b", "\x1f", "\x1b[D", redo);
	expect([composer.text(), composer.cursor()]).toEqual(["abc", 1]);
	type("\x1f", "x", redo);
	expect([composer.text(), composer.cursor()]).toEqual(["axc", 2]);
});

test("redo: keeps the caret within the draft after redoing a deletion", () => {
	const { composer, type } = make({ text: "abc" });
	type("\x7f", "\x1f", "\x1e");
	expect([composer.text(), composer.cursor()]).toEqual(["ab", 2]);
});

test("undo and redo keep live dictation out of history", () => {
	const { composer, type } = make();
	type("one two", "\x1f");
	composer.setVolatileText("preview");
	type("\x1e", "\x1f");
	expect(composer.text()).toBe("one preview");
	composer.clearVolatileText();
	type("\x1e");
	expect(composer.text()).toBe("one two");
});

describe("the space a Tab word accept adds", () => {
	/** Tab-accept `er` after `The weath`, then type `keys`; `setup` runs on the composer first. */
	const accept = (keys: string[], setup?: (composer: Composer) => void): Composer => {
		const { composer, type } = make();
		setup?.(composer);
		composer.setWordCompletion({
			revision: () => 0,
			getWordCompletion: (lines, line, col) => ((lines[line] ?? "").slice(0, col).endsWith("weath") ? "er" : null),
			wordCompletionFeedback: () => {},
		});
		composer.setText("The weath");
		type("\t", ...keys);
		return composer;
	};

	test.each([
		[["?"], "The weather?"],
		[["\n"], "The weather\n"],
		[[" ", " "], "The weather  "],
		[["i"], "The weather i"],
		[['"'], 'The weather "'],
		[["\x1b[D", "\x1b[C", "?"], "The weather ?"],
	])("settles against the next keystroke: %j", (keys, text) => {
		expect(accept(keys).text()).toBe(text);
	});

	test("undo after punctuation took its place restores the word and the space", () => {
		expect(accept(["?", "\x1f"]).text()).toBe("The weather ");
	});

	test("a space typed through push-to-talk's key is dropped too", () => {
		const composer = accept([" ", "i"], composer =>
			composer.setSpaceHold(["space"], { enabled: () => true, onStart() {}, onEnd() {} }),
		);
		expect(composer.text()).toBe("The weather i");
	});
});

describe("vim", () => {
	const vim = (text: string, keys: string): Composer => {
		const { composer, type } = make({ vim: true, text });
		type("\x1b", ...keys);
		return composer;
	};
	test.each([
		// Operators over motions and text objects.
		["one two three", "0dw", "two three"],
		["one two three", "0wciwX\x1b", "one X three"],
		["call(a, b)", "0f(di(", "call()"],
		['say "hi there"', '0fhda"', "say"],
		["a b c d", "0d2w", "c d"],
		// Lines: dd, yy/P, J, counts.
		["a\nb\nc", "ggdd", "b\nc"],
		["a\nb", "ggyyP", "a\na\nb"],
		["a\n  b", "ggJ", "a b"],
		["a\nb\nc\nd", "gg2dd", "c\nd"],
		// Dot repeats the last change, u undoes it.
		["aaaa", "0x..", "a"],
		["abc", "0xu", "abc"],
		// Visual: o swaps ends, d deletes the inclusive selection.
		["abcdef", "0lvlld", "aef"],
		["abcdef", "0llvlohd", "aef"],
	])("%p after %p is %p", (text, keys, expected) => {
		expect(vim(text, keys).text()).toBe(expected);
	});
	test("Cmd+A in visual mode keeps vim's selection; % jumps to the matching bracket", () => {
		const { composer, type } = make({ vim: true, text: "abcd" });
		type("\x1b", "0vl", SELECT_ALL, "d");
		expect(composer.text()).toBe("cd");
		expect(vim("(a [b] c)", "0%").cursor()).toBe(8);
	});
});

describe("history recall with attachments", () => {
	const IMAGE = { type: "image", data: "aGk=", mimeType: "image/png" } as const;
	const withImage = (link?: string) => {
		const made = make();
		made.composer.attachImage(IMAGE, { link });
		return made;
	};

	test("native send submits only its own prompt and keeps the displaced image draft for recall", () => {
		const { composer, type } = withImage("/tmp/shot.png");
		const persisted: string[] = [];
		composer.setHistory([], text => persisted.push(text));
		composer.insertTextAttachment("draft attachment");
		const draft = composer.expandedText();
		composer.onSubmit = text => {
			expect([composer.pendingImages, composer.pendingImageLinks, composer.chips()]).toEqual([[], [], []]);
			composer.addToHistory(text);
		};
		bubbleEvent(pathTo([composer.node], composer.field), { type: "send", key: "composer", text: "independent" });
		expect(persisted).toEqual(["independent"]);
		expect(composer.text()).toBe("");
		type(UP);
		expect(composer.expandedText()).toBe("independent");
		expect(composer.pendingImages).toEqual([]);
		type(UP);
		expect(composer.expandedText()).toBe(draft);
		expect(composer.pendingImages).toEqual([IMAGE]);
		expect(composer.pendingImageLinks).toEqual(["/tmp/shot.png"]);
	});

	test("a submission the app recorded recalls with its chips, pastes and images", () => {
		const { composer, type } = withImage("/tmp/shot.png");
		const sent: string[] = [];
		composer.onSubmit = text => {
			sent.push(text);
			composer.pendingImages.length = 0;
			composer.pendingImageLinks.length = 0;
			composer.addToHistory(text);
		};
		composer.insertTextAttachment("attached text");
		sendPaste(composer.node, composer.field, lines(12));
		type("\r");
		expect(composer.text()).toBe("");
		expect(composer.pendingImages).toHaveLength(0);
		type(UP);
		expect(composer.text()).toStartWith(`${IMAGE_LABEL} `);
		expect(composer.pendingImages).toEqual([IMAGE]);
		expect(composer.pendingImageLinks).toEqual(["/tmp/shot.png"]);
		expect(composer.chips().map(chip => chip.data.type)).toEqual(["image", "paste", "paste"]);
		type("\r");
		expect(sent[1]).toBe(sent[0]);
		expect(sent[1]).toContain("attached text");
		expect(sent[1]).toContain("l11");
	});

	test("a cleared draft recalls with its attachments; Down returns to the empty draft", () => {
		const { composer, type } = withImage();
		type("look");
		composer.clearDraft();
		expect(composer.pendingImages).toHaveLength(0);
		type(UP);
		expect(composer.text()).toBe(`${IMAGE_LABEL} look`);
		expect(composer.pendingImages).toEqual([IMAGE]);
		expect(composer.chips()).toHaveLength(1);
		type("\x1b[B");
		expect(composer.text()).toBe("");
		expect(composer.pendingImages).toHaveLength(0);
	});

	test("a restored draft's images get their chip links back", async () => {
		const { composer } = make();
		const resolved: number[] = [];
		composer.setImageLinkResolver(async images => {
			resolved.push(images.length);
			return images.map((_, i) => `/blobs/${i}.png`);
		});
		composer.setDraft("see [Image #1]", [IMAGE]);
		await settle();
		expect(resolved).toEqual([1]);
		expect(composer.pendingImageLinks).toEqual(["/blobs/0.png"]);
		const [chip] = composer.chips();
		expect(chip && composer.imageLink(chip)).toBe("/blobs/0.png");
	});
});

describe("Enter on a command completion", () => {
	const provider = (items: AutocompleteItem[]): AutocompleteProvider => ({
		getSuggestions: (lines, _line, col) => {
			const before = lines[0]!.slice(0, col);
			return before.startsWith("/") ? { items, prefix: before } : null;
		},
		applyCompletion: (lines, _line, _col, item, prefix) => {
			const inserted = item.value.startsWith("/") ? item.value : `/${item.value} `;
			const text = `${lines[0]!.slice(0, lines[0]!.length - prefix.length)}${inserted}`;
			return { lines: [text], cursorLine: 0, cursorCol: text.length };
		},
	});

	test.each([
		["runs the picked command in one keypress", { value: "settings" }, "/sett", ["/settings "], ""],
		[
			"sends typed text over a description-only hit",
			{ value: "model", descriptionMatch: true },
			"/xyz",
			["/xyz"],
			"",
		],
		["only completes an absolute path", { value: "/usr/" }, "/us", [], "/usr/"],
	])("%s", async (_name, item, typed, expectedSent, expectedText) => {
		const { composer, type, sent } = make({ autocomplete: provider([item]) });
		type(typed);
		await settle();
		expect(composer.completing()).toBe(true);
		type("\r");
		expect(sent).toEqual(expectedSent);
		expect(composer.text()).toBe(expectedText);
	});

	test("paged and remapped keys choose a completion without sending the draft", () =>
		withKeybindings({ "tui.input.tab": "f2", "tui.select.pageDown": "f3" }, async () => {
			const { composer, type, sent } = make({
				autocomplete: provider(["one", "two", "three", "four"].map(value => ({ value }))),
				autocompleteMaxVisible: 2,
			});
			type("/");
			await settle();
			type("\x1bOR", "\x1bOQ"); // F3, F2.
			expect(composer.text()).toBe("/three ");
			expect(sent).toEqual([]);
		}));

	test("Tab never replaces text with a result from before the latest edit", async () => {
		const { promise, resolve } = Promise.withResolvers<null>();
		const source = provider([{ value: "settings" }]);
		const { composer, type } = make({
			autocomplete: {
				...source,
				getSuggestions: (lines, line, col) => (col > 2 ? promise : source.getSuggestions(lines, line, col)),
			},
		});
		type("/s");
		await settle();
		type("x", "\t");
		expect(composer.text()).toBe("/sx");
		resolve(null);
		await settle();
		expect(composer.completing()).toBe(false);
	});
});

test.each([
	["Tab", "\t"],
	["Enter", "\r"],
])("%s on a folder in the @ completion picks it and lists what is in it", async (_name, keyText) => {
	const autocomplete = fixtureProvider({ commands: [], files: [{ value: "crates/" }, { value: "crates/diff/" }] });
	const { composer, type, sent } = make({ autocomplete });
	type("@cra");
	await settle();
	type(keyText);
	await settle();
	expect(composer.text()).toBe("@crates/");
	expect(composer.completing()).toBe(true);
	expect(sent).toEqual([]);
});

test("a paste ending in an @ token closes the popup and Enter sends it; typing after a paste completes again", async () => {
	const autocomplete = fixtureProvider({ commands: [], files: [{ value: "docs/alice-notes.md" }] });
	const { composer, type, sent } = make({ autocomplete });
	type("@ali");
	await settle();
	expect(composer.completing()).toBe(true);
	sendPaste(composer.node, composer.field, "ce");
	await settle();
	expect(composer.completing()).toBe(false);
	type("-");
	await settle();
	expect(composer.completing()).toBe(true);
	composer.clearDraft({ recall: false });
	sendPaste(composer.node, composer.field, "please reply to @alice");
	await settle();
	expect(composer.completing()).toBe(false);
	type("\r");
	expect(sent).toEqual(["please reply to @alice"]);
});

describe("the completion popup's items", () => {
	const items: AutocompleteItem[] = [
		{
			value: "/tmp/work/notes.md",
			label: "notes.md",
			description: "work/notes.md",
			nativeDetail: "/tmp/work",
			iconName: "file",
		},
		{
			value: "/tmp/work/notes.model",
			label: "notes.model",
			description: "Model: demo/demo",
			nativeDetail: "Switch model",
			state: "demo/demo",
		},
	];
	const typed = async (text: string) => {
		const made = make({
			autocomplete: {
				getSuggestions: (lines, _line, col) => ({ items, prefix: lines[0]!.slice(0, col) }),
				applyCompletion: (lines, line, col) => ({ lines, cursorLine: line, cursorCol: col }),
			},
		});
		made.type(text);
		await settle();
		return made;
	};
	const popup = (composer: Composer) => composer.node.children().find(node => node.kind === "overlay");
	const popupItems = (composer: Composer) =>
		popup(composer)
			?.children()[0]
			?.children()[0]
			?.children()
			.map(node => node.props()) ?? [];

	test("mark the typed last path segment and carry the provider's native detail and state", async () => {
		const { composer, type } = await typed("/tmp/work/Notes.m");
		expect(popupItems(composer)).toMatchObject([
			{
				icon: "file",
				label: [{ s: "mark", t: "notes.m" }, { t: "d" }],
				detail: [{ s: "muted", t: "/tmp/work" }],
			},
			{
				label: [{ s: "mark", t: "notes.m" }, { t: "odel" }],
				detail: [{ s: "muted", t: "Switch model" }],
				value: [{ s: "muted", t: "demo/demo" }],
			},
		]);
		type("d");
		await settle();
		// A label typed whole is one marked span, with no empty rest.
		expect(popupItems(composer)[0]).toMatchObject({ label: [{ s: "mark", t: "notes.md" }] });
	});

	test("draws the selected completion with the terminal preset's cursor", async () => {
		const { composer } = await typed("/tmp/work/n");
		for (const preset of ["nerd", "ascii"] as const) {
			const theme = loadThemeSync("dark", { symbolPreset: preset });
			const [selected, unselected] = paintNode(staticEnvironment(theme), popup(composer)!, 80).rows.map(row =>
				Bun.stripANSI(row),
			);
			expect(selected).toStartWith(`${theme.symbols.symbol("nav.cursor")} `);
			expect(selected).toContain("notes.md");
			expect(unselected).toStartWith("  ");
			expect(unselected).toContain("notes.model");
		}
	});
});

describe("btw mode chip", () => {
	const modeLine = (composer: Composer) => {
		const line = composer.node.children().find(node => node.key() === "line");
		const [chip, field] = line?.children() ?? [];
		return { line, chip, field };
	};

	test("a composer talking to a /btw note says so in its role and leads with a chip that goes back to the chat", () => {
		const { composer } = make();
		composer.setState({ btw: true });
		expect(composer.node.props()).toMatchObject({ role: "omp.editor.btw" });
		const { line, chip, field } = modeLine(composer);
		expect(chip?.props()).toMatchObject({
			role: "omp.composer.mode",
			tone: "accent",
			title: "Asking the side question · back to the chat  esc",
			actions: { click: "composer.back" },
		});
		expect(chip?.children()).toHaveLength(1);
		expect(chip?.children()[0]?.kind).toBe("icon");
		expect(chip?.children()[0]?.props()).toMatchObject({ name: "question" });
		expect(field?.kind).toBe("editor");
		composer.setState({});
		expect(composer.node.props()).toMatchObject({ role: "omp.editor" });
		expect(line?.children()).toHaveLength(1);
	});

	test("a `?` draft is a btw question: the chip stands in for the sigil, the text stays prose", () => {
		const { composer } = make({ text: "? what is this" });
		composer.setState({ shell: { kind: "btw", excluded: false } });
		expect(composer.node.props()).toMatchObject({ role: "omp.editor.btw-ask" });
		const { chip, field } = modeLine(composer);
		expect(chip?.props()).toMatchObject({ role: "omp.composer.mode", title: "Asks a /btw side question" });
		expect(chip?.children()).toHaveLength(1);
		expect(chip?.children()[0]?.kind).toBe("icon");
		expect(chip?.children()[0]?.props()).toMatchObject({ name: "question" });
		expect(field?.props()).toMatchObject({ decor: [{ from: 0, to: 2, s: "hide" }] });
		expect(field?.props()).not.toHaveProperty("lang", expect.anything());
	});

	test("natively the line start is after the hidden `?`, and ⌫ there deletes it whole, the chip with it", () => {
		const HOME = "\x01";
		const BACKSPACE = "\x7f";
		setNativeRenderingForTest(true);
		try {
			for (const [text, rest] of [
				["?do we need it", "do we need it"],
				["  ? what is this", "what is this"],
			]) {
				const { composer, type } = make({ text });
				composer.setState({ shell: { kind: "btw", excluded: false } });
				type(HOME);
				expect(composer.cursor()).toBe(text.length - rest.length);
				type(BACKSPACE);
				expect(composer.text()).toBe(rest);
				expect(composer.cursor()).toBe(0);
			}
		} finally {
			setNativeRenderingForTest(false);
		}
		// In the terminal the `?` shows: the caret goes before it and nothing is before the caret.
		const { composer, type } = make({ text: "?do" });
		composer.setState({ shell: { kind: "btw", excluded: false } });
		type(HOME, BACKSPACE);
		expect(composer.text()).toBe("?do");
		expect(composer.cursor()).toBe(0);
	});
});

describe("pending compaction", () => {
	const BACKSPACE = "\x7f";
	const HOME = "\x01";

	test("Backspace at offset 0 cancels the queued compaction, while Backspace inside text edits normally", () => {
		const cancelled: string[] = [];
		const { composer, type } = make({ text: "hi" });
		composer.addActionHandler(act => {
			if (act !== "compaction.cancel") return false;
			cancelled.push(act);
			composer.setState({});
			return true;
		});
		composer.setState({ pendingCompaction: { method: "spotlight", targetTokens: 64_000 } });

		// Caret at end: Backspace deletes draft text, keeping the compaction.
		type(BACKSPACE);
		expect(composer.text()).toBe("h");
		expect(cancelled).toEqual([]);

		// Move to start: Backspace cancels the compaction without deleting `h`.
		type(HOME, BACKSPACE);
		expect(cancelled).toEqual(["compaction.cancel"]);
		expect(composer.text()).toBe("h");

		// On an empty draft, a single Backspace dismisses it too.
		composer.setText("");
		composer.setState({ pendingCompaction: { method: "shake", targetTokens: 80_000 } });
		type(BACKSPACE);
		expect(cancelled).toEqual(["compaction.cancel", "compaction.cancel"]);
	});
});

describe("IME-safe cursor layout", () => {
	const ime = (options: ComposerOptions) => make({ text: "hi", caret: "terminal", imeSafeCursor: true, ...options });
	const BOX_BOTTOM = `╰${"─".repeat(18)}╯`;

	test("moves the box bottom border to its own row with the hardware cursor, wherever the caret is", () => {
		const { composer } = ime({});
		expect(rows(composer, 20).slice(-2)).toEqual(["│  hi", BOX_BOTTOM]);
		composer.setCursor(1);
		expect(rows(composer, 20).slice(-2)).toEqual(["│  hi", BOX_BOTTOM]);
	});

	test.each([
		["field", "▐"],
		["rail", "▎"],
	])("drops the right chrome of the last row in the filled %s shape", (shape, cap) => {
		expect(rows(ime({ shape }).composer, 20).at(-1)).toBe(`${cap} hi`);
	});

	test("keeps the merged bottom border when the caret is drawn", () => {
		const last = rows(ime({ caret: "drawn" }).composer, 20).at(-1);
		expect(last).toStartWith("╰─");
		expect(last).toContain("hi");
		expect(last).not.toBe(BOX_BOTTOM);
	});
});

describe("push-to-talk mic glyph", () => {
	const MIC = "M";
	const last = (composer: Composer) => rows(composer, 20).at(-1) ?? "";

	test("takes the caret's cell at the end of the draft when the hardware cursor marks the caret", () => {
		const { composer } = make({ text: "hi", caret: "terminal" });
		expect(last(composer)).not.toContain(MIC);
		composer.setCaretGlyph(MIC);
		expect(last(composer)).toContain(`hi${MIC}`);
		composer.setCaretGlyph(undefined);
		expect(last(composer)).not.toContain(MIC);
	});

	test("takes the caret's cell in Vim normal mode, where the end-of-line caret is a block", () => {
		const { composer, type } = make({ vim: true });
		type("\x1b");
		expect(last(composer)).not.toContain(MIC);
		composer.setCaretGlyph(MIC);
		expect(last(composer)).toContain(MIC);
	});

	test("hides the hardware cursor while it shows and brings it back after", () => {
		const { composer } = make({ text: "hi", caret: "terminal" });
		const env = corpusEnvironment("dark");
		env.setFocus(composer.field);
		const cursor = () => paintNode(env, composer.node, 20).cursor;
		expect(cursor()).toBeDefined();
		composer.setCaretGlyph(MIC);
		expect(cursor()).toBeUndefined();
		composer.setCaretGlyph(undefined);
		expect(cursor()).toBeDefined();
	});
});

describe("push-to-talk where Tern reports holds", () => {
	function hosted(options: ComposerOptions = {}, keys: readonly string[] = ["space"]) {
		const made = make(options);
		const feature = signal(true);
		const enabled = signal(true);
		const events: string[] = [];
		made.composer.setSpaceHold(keys, {
			enabled: () => enabled(),
			hosted: () => feature(),
			onStart: () => events.push("start"),
			onEnd: () => events.push("end"),
		});
		const hold = (on: boolean, key = "space") =>
			made.composer.field.handlers.onHold?.({ type: "hold", key: "input", held: key, on });
		const listed = () => (made.composer.field.props() as { hold?: readonly string[] }).hold;
		return { ...made, feature, enabled, events, hold, listed };
	}

	test("a held Space takes back the space its press typed and starts; its end stops", () => {
		const { composer, type, events, hold } = hosted({ text: "hi" });
		type(" ");
		expect(composer.text()).toBe("hi ");
		hold(true);
		expect(composer.text()).toBe("hi");
		expect(events).toEqual(["start"]);
		hold(false);
		hold(false);
		expect(events).toEqual(["start", "end"]);
	});

	test("a hold keeps the space when the draft changed after it was typed", () => {
		const { composer, type, events, hold } = hosted({ text: "hi" });
		type(" ", "x");
		hold(true);
		expect(composer.text()).toBe("hi x");
		expect(events).toEqual(["start"]);
	});

	test("Space presses at auto-repeat cadence keep typing and start nothing; without the feature the cadence does", () => {
		const now = vi.spyOn(performance, "now").mockReturnValue(1000);
		const { composer, type, events, feature } = hosted();
		try {
			type(" ", " ", " ", " ");
			expect(composer.text()).toBe("    ");
			expect(events).toEqual([]);
			feature.set(false);
			type(" ", " ", " ", " ");
			expect(composer.text()).toBe("    ");
			expect(events).toEqual(["start"]);
		} finally {
			composer.setSpaceHold([], undefined);
			now.mockRestore();
		}
	});

	test("the field lists the keys, in Tern's names, exactly while push-to-talk applies", () => {
		const { type, feature, enabled, listed } = hosted({ vim: true }, ["space", "ctrl+super+pageUp"]);
		expect(listed()).toEqual(["space", "ctrl+cmd+page_up"]);
		type("\x1b");
		expect(listed()).toBeUndefined();
		type("i");
		expect(listed()).toEqual(["space", "ctrl+cmd+page_up"]);
		enabled.set(false);
		expect(listed()).toBeUndefined();
		enabled.set(true);
		feature.set(false);
		expect(listed()).toBeUndefined();
		const off = hosted({}, []);
		expect(off.listed()).toBeUndefined();
	});
});
