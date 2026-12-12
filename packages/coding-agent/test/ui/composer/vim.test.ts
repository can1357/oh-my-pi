/**
 * Vim mode in the composer: upstream pi-tui's editor Vim tests (packages/tui/test/editor-vim.test.ts)
 * run against the composer. Expected results come from Vim 9.2 (`vim -Nu NONE`) for the same keys.
 */
import { describe, expect, it } from "bun:test";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { formatAtomChip } from "../../../src/atoms";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import type { VimMode } from "../../../src/ui/composer";
import { fixtureProvider, settle } from "./harness";
import { BACKSPACE, DOWN, ESC, LEFT, UP, VimComposer, vimEditor, walk } from "./vim-harness";

const KITTY_CTRL_BRACKET = "\x1b[91;5u";
const MOK_CTRL_BRACKET = "\x1b[27;5;91~";
const RIGHT = "\x1b[C";
const CTRL_R = "\x12";

/** Feed `keys` written in Vim notation: `<Esc>` is Escape, sent on its own as a terminal sends it. */
function press(editor: VimComposer, keys: string): void {
	const chunks = keys.split("<Esc>");
	for (let i = 0; i < chunks.length; i++) {
		if (i > 0) editor.handleInput(ESC);
		if (chunks[i]) editor.handleInput(chunks[i]);
	}
}

type Caret = readonly [line: number, col: number];
/** Alternating keys and what they leave: the text, or the caret as `[line, col]`. */
type Steps = ReadonlyArray<string | Caret>;

/** Run `steps` on `editor`, then check the mode it ends in, if given. */
function check(editor: VimComposer, steps: Steps, mode?: VimMode): void {
	for (let i = 0; i < steps.length; i += 2) {
		press(editor, steps[i] as string);
		const want = steps[i + 1];
		if (typeof want === "string") expect(editor.getText()).toBe(want);
		else expect(editor.getCursor()).toEqual({ line: want[0], col: want[1] });
	}
	if (mode) expect(editor.vimMode).toBe(mode);
}

/** One test per row: a Normal-mode editor at the top of `text`, then the steps. */
function cases(rows: ReadonlyArray<readonly [name: string, text: string, steps: Steps, mode?: VimMode]>): void {
	for (const [name, text, steps, mode] of rows) it(name, () => check(vimEditor(text), steps, mode));
}

/** Vim on, in Normal mode on `draft`, with `history` recallable (oldest first). */
function withHistory(draft: string, ...history: string[]): VimComposer {
	const editor = new VimComposer();
	for (const entry of history) editor.addToHistory(entry);
	editor.setVimMode(true);
	editor.setText(draft);
	editor.handleInput(ESC);
	return editor;
}

describe("composer Vim mode", () => {
	describe("modes and Escape", () => {
		it("is off by default: command letters type and Escape is never claimed", () => {
			const editor = new VimComposer();
			editor.handleInput("hjkldwvyGx");
			editor.handleInput(ESC);
			expect(editor.getText()).toBe("hjkldwvyGx");
			expect(editor.vimMode).toBe("insert");
			expect(editor.vimConsumesEscape()).toBe(false);
		});

		// Kitty and modifyOtherKeys send Ctrl+[ as a modified key named `ctrl+[`, not the 0x1b byte.
		it.each([
			["Escape", ESC],
			["Kitty Ctrl+[", KITTY_CTRL_BRACKET],
			["modifyOtherKeys Ctrl+[", MOK_CTRL_BRACKET],
		])("starts in Insert mode and %s leaves it", (_name, key) => {
			const editor = new VimComposer();
			editor.setVimMode(true);
			editor.handleInput("abc");
			expect(editor.vimMode).toBe("insert");
			editor.handleInput(key);
			expect(editor.vimMode).toBe("normal");
			editor.handleInput("z");
			expect(editor.getText()).toBe("abc");
		});

		it.each([
			["2", ESC],
			["d", ESC],
			["di", ESC],
			["f", ESC],
			["r", ESC],
			["v", ESC],
			["v", KITTY_CTRL_BRACKET],
			["d", MOK_CTRL_BRACKET],
		])("claims Escape only while %s is pending, and %j cancels it", (keys, escape) => {
			const editor = vimEditor("alfa beta");
			expect(editor.vimConsumesEscape()).toBe(false);
			editor.handleInput(keys);
			expect(editor.vimConsumesEscape()).toBe(true);
			editor.handleInput(escape);
			expect(editor.vimConsumesEscape()).toBe(false);
			check(editor, ["w", "alfa beta", "", [0, 5]], "normal");
		});

		it("reports the half-typed command so hosts can echo it", () => {
			const editor = vimEditor("alfa bravo charlie");
			for (const [keys, pending] of [
				["", ""],
				["2", "2"],
				["d", "2d"],
				[ESC, ""],
				["di", "di"],
			]) {
				editor.handleInput(keys);
				expect(editor.vimPending).toBe(pending);
			}
		});

		it("cancels a pending command when Enter submits", () => {
			const submitted: string[] = [];
			const editor = vimEditor("abc");
			editor.onSubmit = text => {
				submitted.push(text);
			};
			editor.handleInput("r\r");
			expect(submitted).toEqual(["abc"]);
			expect(editor.vimPending).toBe("");
		});

		it("drops back to insert mode on every toggle so typing always works", () => {
			const editor = vimEditor("alfa");
			editor.setVimMode(false);
			check(editor, ["x", "xalfa"], "insert");
			editor.setVimMode(true);
			check(editor, ["y", "xyalfa"], "insert");
		});

		it("starts every prompt in the start mode: on enabling and again after each submit", () => {
			const editor = new VimComposer();
			editor.vimStartMode = "normal";
			editor.setVimMode(true);
			expect(editor.vimMode).toBe("normal");
			editor.handleInput("ihello");
			editor.submit();
			expect(editor.vimMode).toBe("normal");
			// With the Insert default, a prompt sent from Normal mode still opens the next one in Insert.
			const insertFirst = vimEditor("draft");
			insertFirst.submit();
			expect(insertFirst.vimMode).toBe("insert");
		});

		it("spends the first Escape dismissing the autocomplete popup, the second leaving insert mode", async () => {
			const editor = new VimComposer({
				autocomplete: {
					async getSuggestions() {
						return { items: [{ label: "/help", value: "/help" }], prefix: "/" };
					},
					applyCompletion(lines, cursorLine, cursorCol) {
						return { lines, cursorLine, cursorCol };
					},
				},
			});
			editor.setVimMode(true);
			editor.handleInput("/");
			await settle();
			expect(editor.isShowingAutocomplete()).toBe(true);
			editor.handleInput(ESC);
			expect(editor.isShowingAutocomplete()).toBe(false);
			expect(editor.vimMode).toBe("insert");
			editor.handleInput(ESC);
			expect(editor.vimMode).toBe("normal");
		});

		it("moves the reopened completion menu instead of the Normal mode caret", async () => {
			const commands = ["model", "models"].map(value => ({ label: value, value }));
			const editor = new VimComposer({ autocomplete: fixtureProvider({ commands, files: [] }) });
			editor.setVimMode(true);
			editor.handleInput("/mo");
			await settle();
			editor.handleInput(ESC);
			editor.handleInput(ESC);
			editor.handleInput("\t");
			await settle();
			const env = corpusEnvironment("dark");
			const cursor = env.theme().symbols.symbol("nav.cursor");
			const rows = () => paintNode(env, editor.composer.node, 80).rows.map(row => Bun.stripANSI(row));
			expect(rows()).toContain(`${cursor} model`);
			editor.handleInput(DOWN);
			expect(rows()).toContain(`${cursor} models`);
			editor.handleInput(UP);
			expect(rows()).toContain(`${cursor} model`);
			expect(editor.vimMode).toBe("normal");
			expect(editor.getText()).toBe("/mo");
			expect(editor.getCursor()).toEqual({ line: 0, col: 2 });
		});

		it("honors remapped j/k selector bindings in Normal mode without running Vim motions", async () => {
			const previous = getKeybindings();
			setKeybindings(KeybindingsManager.inMemory({ "tui.select.down": "j", "tui.select.up": "k" }));
			try {
				const commands = ["model", "models"].map(value => ({ label: value, value }));
				const editor = new VimComposer({ autocomplete: fixtureProvider({ commands, files: [] }) });
				editor.setVimMode(true);
				editor.handleInput("/mo");
				await settle();
				editor.handleInput(ESC);
				editor.handleInput(ESC);
				editor.handleInput("\t");
				await settle();
				const env = corpusEnvironment("dark");
				const cursor = env.theme().symbols.symbol("nav.cursor");
				const rows = () => paintNode(env, editor.composer.node, 80).rows.map(row => Bun.stripANSI(row));
				expect(rows()).toContain(`${cursor} model`);
				editor.handleInput("j");
				expect(rows()).toContain(`${cursor} models`);
				editor.handleInput("k");
				expect(rows()).toContain(`${cursor} model`);
				expect(editor.vimMode).toBe("normal");
				expect(editor.getText()).toBe("/mo");
				expect(editor.getCursor()).toEqual({ line: 0, col: 2 });
			} finally {
				setKeybindings(previous);
			}
		});
	});

	describe("mode chrome", () => {
		it("draws each field's caret from its own mode, and the reverse-video block without Vim", () => {
			const normal = vimEditor("text");
			const insert = vimEditor("text");
			insert.handleInput("i");
			const plain = new VimComposer();
			plain.setText("text");
			expect(normal.fieldTerm()?.caret).toBe("block");
			expect(insert.fieldTerm()?.caret).toBe("underline");
			expect(plain.fieldTerm()?.caret).toBe("block");
			expect(plain.composer.vimMode()).toBeNull();
		});

		it.each([
			["alfa beta", "vlll", { from: 0, to: 4 }],
			// The first line with its newline, then only the grapheme under the cursor.
			["alfa\nbeta", "vj", { from: 0, to: 6 }],
		])("renders the Visual selection of %j after %s in reverse video", (text, keys, selection) => {
			const editor = vimEditor(text);
			editor.handleInput(keys);
			expect(editor.fieldTerm()?.selection).toEqual(selection);
		});

		it("reports the Visual selection height and notifies on pending and selection changes", () => {
			const editor = vimEditor("one\ntwo\nthree");
			const seen: string[] = [];
			editor.watch(() => `${editor.vimMode}:${editor.vimPending}:${editor.vimSelectedLines}`, seen);
			for (const key of ["2", ESC, "V", "j", ESC]) editor.handleInput(key);
			expect(seen).toEqual(["normal:2:0", "normal::0", "visual-line::1", "visual-line::2", "normal::0"]);
		});
	});

	describe("entering Insert mode", () => {
		cases([
			["i and A insert at the caret and the line end", "ab", ["iX", "Xab", "<Esc>AZ", "XabZ"], "insert"],
			["o and O open lines below and above", "one", ["otwo", "one\ntwo", "<Esc>Omid", "one\nmid\ntwo"]],
			["a run's tail after i is typed", "xyz", ["iabc", "abcxyz"], "insert"],
			["2s substitutes characters", "abcd\nnext", ["2sX", "Xcd\nnext"]],
		]);
	});

	describe("motions", () => {
		cases([
			["h/j/k/l move without editing", "alfa\nbeta", ["lljhk", [0, 1], "", "alfa\nbeta"]],
			["0 and $ jump to the line edges", "alfa beta", ["$a!", "alfa beta!", "<Esc>0i>", ">alfa beta!"]],
			["w lands on the next word start", "alfa beta gamma", ["wi<", "alfa <beta gamma"]],
			["b steps back to the previous word start", "alfa beta gamma", ["wwbi>", "alfa >beta gamma"]],
			["a count prefix repeats a motion", "alfa beta gamma delta", ["3wi|", "alfa beta gamma |delta"]],
			// Regression: 400 nines parsed to Infinity, and `l` stepped that many times.
			["a held digit's count is capped at the line edge", "alfa beta", [`${"9".repeat(400)}l`, [0, 8]]],
			["a multi-key run replays as separate commands", "alfa beta gamma", ["wwx", "alfa beta amma"]],
			[
				"gg and G jump to the buffer edges",
				"one\ntwo\nthree",
				["GA!", "one\ntwo\nthree!", "<Esc>ggI>", ">one\ntwo\nthree!"],
			],
			["backspace moves left in normal mode", "alfa", [`$${BACKSPACE}`, [0, 2], "", "alfa"]],
			[
				"w, b, e and ge cross lines and skip indent",
				"foo bar\n  baz qux",
				["2w", [1, 2], "b", [0, 4], "2e", [1, 4], "ge", [0, 6]],
			],
			["+ and - move onto the first non-blank", "  one\n    two\nthree", ["+", [1, 4], "+", [2, 0], "2-", [0, 2]]],
			[
				"W, E and B treat punctuation as part of a WORD",
				"foo-bar baz.qux",
				["W", [0, 8], "0E", [0, 6], "$B", [0, 8]],
			],
			[
				"counted WORD motions cross blank lines",
				"foo-bar baz.qux\n\nlast:item end",
				["2W", [1, 0], "W", [2, 0], "B", [1, 0], "2B", [0, 0], "3E", [2, 8]],
			],
			["} and { land on blank-line boundaries", "aaa\n\nbbb\n\nccc", ["}", [1, 0], "}", [3, 0], "{", [1, 0]]],
			["} without a blank line ends on the last character", "one\ntwo", ["}", [1, 2]]],
			["% jumps between a nested pair", "(a(b)c)", ["%", [0, 6], "%", [0, 0], "ll%", [0, 4]]],
			["% matches across lines and d% deletes through", "(\n)", ["%", [1, 0], "%d%", ""]],
			["% scans forward and stays put when unmatched", "ab(c", ["%", [0, 0]]],
			["% jumps between double quotes", 'say "hi"', ['f"%', [0, 7], "%", [0, 4]]],
			["% finds single quotes ahead", "say 'hi'", ["%", [0, 7]]],
			["% ignores an escaped quote", 'say \\"hi\\"', ["%", [0, 0]]],
			["a counted % goes to a percentage of the buffer", "(a)\nb\n  c\nd", ["50%", [1, 0], "75%", [2, 2]]],
		]);

		it("gj/gk move by wrapped rows and keep the screen column; j/k stay on lines", () => {
			const editor = vimEditor("aaaa bbbb cccc dddd eeee ffff gggg hhhh\nxyz");
			editor.render(20);
			check(editor, ["llgj", [0, 17], "gjgk", [0, 17], "j", [1, 2]]);
		});
	});

	// Vim remembers the column you left, so passing over a short line does not collapse it.
	describe("desired column across vertical motions", () => {
		const buf = "alfa bravo charlie\nxy\ndelta echo foxtrot";
		const ragged = "abcdefghij\nab\nabcdefghij";
		cases([
			["is restored below a shorter line", buf, ["12l", [0, 12], "j", [1, 1], "j", [2, 12]]],
			["is re-anchored by a horizontal motion", buf, ["12lj0j", [2, 0]]],
			["survives a count before j", buf, ["12lj1j", [2, 12]]],
			["is the line end after $", buf, ["$", [0, 17], "j", [1, 1], "j", [2, 17]]],
			["is dropped by a find", ragged, ["8ljkFaj", [1, 0]]],
			["is dropped by r", ragged, ["8ljrXj", [2, 1]]],
			["is dropped by R", ragged, ["8ljRZ<Esc>j", [2, 1]]],
		]);
	});

	describe("find and till", () => {
		cases([
			[
				"f and F land on the match, t and T beside it",
				"abcde",
				["fc", [0, 2], "Fa", [0, 0], "tc", [0, 1], "$Tc", [0, 3]],
			],
			["a counted f does not cross lines", "abaca\nzzz", ["2fa", [0, 4], "fz", [0, 4]]],
			["df includes the target", "abcde", ["dfc", "de"]],
			["dt stops short of the target", "abcde", ["dtc", "cde"]],
			["; repeats and , reverses", "a-b-c", ["f-", [0, 1], ";", [0, 3], ",", [0, 1]]],
			["; repeats a till past the target it landed beside", "a,b,c,d", ["t,", [0, 0], ";", [0, 2]]],
			["f finds a digit", "a1b", ["f1", [0, 1]]],
			["f finds a space", "a b", ["f ", [0, 1]]],
			["f finds a multi-code-unit grapheme", "a😀b", ["f😀", [0, 1]]],
		]);
	});

	describe("operators", () => {
		const three = "one\ntwo\nthree";
		cases([
			["x deletes under the cursor, counted", "abcd", ["x", "bcd", "2x", "d"]],
			["D deletes and C changes to the line end", "alfa beta", ["wD", "alfa ", "0Cnew", "new"], "insert"],
			["2D deletes across lines", "alfa beta\ngamma delta\nepsilon", ["w2D", "alfa \nepsilon"]],
			["2C changes across lines", "alfa beta\ngamma delta\nepsilon", ["w2Cnew", "alfa new\nepsilon"], "insert"],
			[
				"dw deletes a word and dd a line",
				"alfa beta\nsecond line",
				["dw", "beta\nsecond line", "dd", "second line"],
			],
			// `cw` on a non-blank behaves like `ce`, so the separating space survives.
			["cw changes to the word end", "alfa beta", ["cwnew", "new beta"], "insert"],
			["cc clears the line", "alfa beta\nsecond", ["ccfresh", "fresh\nsecond"], "insert"],
			["cc keeps the line in the register linewise", "alpha\nbeta", ["cc<Esc>jp", "\nbeta\nalpha"]],
			["cj clears both lines from mid-line", "  abc\ndef\nghi", ["lllcjx", "x\nghi"], "insert"],
			["an operator before S is cancelled", "abc\ndef", ["dS", "abc\ndef"], "normal"],
			["yy then p duplicates a line", "alfa\nbeta", ["yyp", "alfa\nalfa\nbeta"]],
			["dw stops at the line end", "a b\nc", ["wdw", "a \nc"]],
			["2D from the indent is linewise", "alpha\n  beta\ngamma", ["2D", "gamma"]],
			["3dw across lines is linewise", "alpha beta\ndelta\nzeta", ["3dw", "zeta"]],
			["d- is linewise", three, ["jld-", "three"]],
			["d+ is linewise", three, ["lld+", "three"]],
			["2d_ is linewise", three, ["l2d_", "three"]],
			["d} leaves the boundary line", "aaa\n\nbbb", ["d}", "\nbbb"]],
			["d} clears a prompt with no blank line", "hello world", ["d}", ""]],
			["d} clears a multi-line prompt with no blank line", "one\ntwo", ["d}", ""]],
			["cW keeps the separator after a punctuated WORD", "foo-bar baz.qux tail", ["cWfresh", "fresh baz.qux tail"]],
			["cW on a one-letter WORD", "x next.word", ["cWnew", "new next.word"], "insert"],
			["d4W counts WORDs", "a-b c.d e:f g/h keep", ["d4W", "keep"]],
			["dB excludes the current WORD across a newline", "foo-bar\nbaz.qux", ["WdB", "baz.qux"]],
			// Vim 9.2 and Neovim: `dW` on a line's last WORD keeps the line break; `yW` yanks charwise.
			["dW keeps the line break after the last WORD", "foo\nbar", ["dW", "\nbar"]],
			["yW yanks charwise up to the line end", "foo\nbar", ["yWjP", "foo\nfoobar"]],
			["dW deletes a leading empty line before a blank one", "\n   \nfoo", ["dW", "   \nfoo"]],
			["dW keeps trailing whitespace with no WORD after it", "\n   ", ["dW", "   "]],
			[
				"X, Y and ~ act like dh, yy and a stepping case toggle",
				"abcd\nnext",
				["$2X", "ad\nnext", "Yp", "ad\nad\nnext", "0~~", "ad\nAD\nnext"],
			],
			[
				"gU, gu and g~ apply over motions, lines and Visual selections",
				"alpha beta\nGamma Delta",
				[
					"gUiw",
					"ALPHA beta\nGamma Delta",
					"jguu",
					"ALPHA beta\ngamma delta",
					"kg~~",
					"alpha BETA\ngamma delta",
					"jveU",
					"alpha BETA\nGAMMA delta",
				],
			],
			["gp leaves the cursor after the put", "one\ntwo", ["yyjgp", "one\ntwo\none", "", [2, 0]]],
			["gv reselects and gi reinserts", "alpha beta", ["vl<Esc>$gvd", "pha beta", "wiX<Esc>0giY", "pha XYbeta"]],
		]);
	});

	describe("text objects", () => {
		const para = "one\ntwo\n\nthree";
		cases([
			["diw deletes the inner word and stays in Normal mode", "alfa beta gamma", ["wdiw", "alfa  gamma"], "normal"],
			["daw takes the trailing whitespace", "alfa beta gamma", ["wdaw", "alfa gamma"]],
			["daw at the line end takes the leading whitespace", "alfa beta", ["wdaw", "alfa"]],
			["a counted aw takes that many words", "alfa beta gamma", ["d2aw", "gamma"]],
			["ciw replaces the word", "alfa beta", ["ciwx", "x beta"], "insert"],
			['di" empties a quoted span', 'say "hello there" now', ['di"', 'say "" now']],
			['da" takes the quotes and a space', 'say "hello there" now', ['da"', "say now"]],
			['ci" parks the cursor between empty quotes', 'say "" now', ['ci"hi', 'say "hi" now'], "insert"],
			["di( takes the innermost pair", "call(one, nest(two), three)", ["15ldi(", "call(one, nest(), three)"]],
			// As in Vim 9.2, brackets ahead of the cursor are the object when none encloses it.
			["di( takes brackets ahead of the cursor", "foo (bar) baz", ["di(", "foo () baz"]],
			["ci( reaches brackets on a later line", "foo\n(bar)", ["ci(X", "foo\n(X)"]],
			["a stray closer ahead cancels the opener after it", "foo) (bar)", ["di(", "foo) (bar)"]],
			["da{ spans the block's lines", "fn {\n  body\n}\ntail", ["jda{", "fn \ntail"]],
			["dip deletes the paragraph linewise", para, ["dip", "\nthree"]],
			["dap takes the trailing blank line", para, ["dap", "three"]],
			["dap at the buffer end takes the leading blank line", para, ["Gdap", "one\ntwo"]],
			["viw selects the word for the next operator", "alfa beta", ["viwd", " beta"]],
		]);
	});

	describe("visual mode", () => {
		cases([
			["v + motion + d deletes the selection", "alfa beta", ["vlllld", "beta"], "normal"],
			// Charwise selection includes the grapheme under the cursor, so this covers "alfa\nb".
			["a charwise selection across lines joins the halves", "alfa\nbeta\ngamma", ["vjd", "eta\ngamma"]],
			["V selects whole lines", "alfa\nbeta\ngamma", ["lV", "alfa\nbeta\ngamma", "jd", "gamma"]],
			["Visual E includes the final grapheme", "foo-bar baz", ["vEd", " baz"], "normal"],
			["Visual S changes whole lines", "alpha beta\ngamma\ndelta", ["wvjSx", "x\ndelta"], "insert"],
			["gJ joins without touching whitespace", "a\n  b", ["gJ", "a  b"]],
			["Visual gJ joins the selection", "a\n  b\nc", ["VjgJ", "a  b\nc"]],
			["v$ selects the line break", "ab\ncd", ["v$d", "cd"]],
			// `p` leaves the replaced word in the register.
			[
				"Visual p replaces the selection and keeps it",
				"alpha beta",
				["yiwwviwp", "alpha alpha", "0P", "betaalpha alpha"],
			],
		]);

		it("enters Visual and Visual-line mode", () => {
			check(vimEditor("ab"), ["v", "ab"], "visual");
			check(vimEditor("ab"), ["V", "ab"], "visual-line");
		});

		it("v + motion + y yanks without editing, and p puts it back", () => {
			const yanked: string[] = [];
			const editor = vimEditor("alfa beta");
			editor.onYank = text => yanked.push(text);
			check(editor, ["vllly", "alfa beta", "$p", "alfa betaalfa"]);
			expect(yanked).toEqual(["alfa"]);
		});
	});

	describe("join and indent", () => {
		cases([
			["J inserts one space for the indent", "foo\n  bar", ["J", "foo bar", "", [0, 3]]],
			["J puts two spaces after a sentence", "end.\nnext", ["J", "end.  next"]],
			["J adds no space before a closing paren", "call(\n  )", ["J", "call()"]],
			["J keeps a trailing space and joins a count", "foo \nbar\nbaz", ["J", "foo bar\nbaz", "gg3J", "foo bar baz"]],
			["J does nothing on the last line", "only", ["J", "only"]],
			["J adds no space for an empty line", "foo\n\nbar", ["J", "foo\nbar"]],
			["J adds no space for a blank line", "foo\n   \nbar", ["J", "foo\nbar"]],
			[
				">> and << shift by two, honor a count, and stop at the margin",
				"a\nb",
				[">>", "  a\nb", "", [0, 2], "2>>", "    a\n  b", "gg<<", "  a\n  b", "<<", "a\n  b", "<<", "a\n  b"],
			],
			[">j shifts the lines a motion covers", "a\nb\nc", [">j", "  a\n  b\nc"]],
			["Visual > shifts the selection", "a\nb", ["Vj>", "  a\n  b"], "normal"],
			[">ip indents a text object instead of deleting it", "one\ntwo\n\nthree", [">ip", "  one\n  two\n\nthree"]],
			[">G leaves empty lines unindented", "one\n\ntwo", [">G", "  one\n\n  two"]],
		]);
	});

	describe("replace", () => {
		cases([
			["r replaces under the cursor and stays in Normal mode", "abcd", ["lrX", "aXcd", "", [0, 1]], "normal"],
			["a counted r refuses to run past the line", "abcd", ["3rz", "zzzd", "", [0, 2], "$2rQ", "zzzd"]],
			["an arrow cancels a pending r", "abc", [`r${LEFT}`, "abc", "x", "bc"]],
			[
				"R overwrites, Backspace restores, and Escape steps back",
				"abcd",
				["RXY", "XYcd", BACKSPACE, "Xbcd", "Z", "XZcd", "<Esc>", [0, 1], "q", "XZcd"],
				"normal",
			],
			["R overwrites the rest of a batched run", "abcd", ["RXY", "XYcd"], "replace"],
			["R appends past the line end", "ab", ["$RYZ", "aYZ"]],
			["R keeps appending after Right at the line end", "abc", [`Rxyz${RIGHT}w`, "xyzw"]],
			[
				"R restores nothing once another edit moves the bytes",
				"abc",
				["RX", "Xbc", `\x1b[H\x1b[3~${RIGHT}${BACKSPACE}`, "bc"],
				"replace",
			],
		]);

		it("does not restore a replaced character into text set after the overwrite", () => {
			const editor = vimEditor("abcd");
			editor.handleInput("Rxy");
			editor.setText("hyllo");
			check(editor, [`${LEFT}${LEFT}${LEFT}${BACKSPACE}`, "hyllo"]);
		});

		it("turns a recalled prompt into a draft once replace mode overwrites it", () => {
			const editor = new VimComposer();
			editor.setVimMode(true);
			editor.addToHistory("previous");
			check(editor, [UP, "previous", `<Esc>0RX<Esc>i${DOWN}`, "Xrevious"]);
		});
	});

	describe("protected regions", () => {
		const atom = { type: "secret", id: "deploy" } as const;
		const label = formatAtomChip(atom).label;
		it.each([
			["a Visual delete reaching an atom removes it whole", "see ", "here", "vlllld", " here"],
			["x never splits an atom", "", `${BACKSPACE}!`, "x", "!"],
			["a counted r refuses to cut an atom", "ab", "tail", "5rx", `ab${label} tail`],
		])("%s", (_name, before, after, keys, want) => {
			const editor = new VimComposer();
			editor.setVimMode(true);
			editor.setText(before);
			editor.composer.insertRichText([atom, " "]);
			editor.handleInput(after);
			check(editor, [`<Esc>gg${keys}`, want]);
		});
	});

	describe("undo, redo, and dot repeat", () => {
		cases([
			["u undoes the previous edit", "alfa beta", ["dw", "beta", "u", "alfa beta"]],
			["dw. repeats and u undoes the repeat in one step", "alfa beta gamma", ["dw.", "gamma", "u", "beta gamma"]],
			[
				"a count on . replaces the original, and later . keeps it",
				"a b c d e f g h i",
				["2dw", "c d e f g h i", "3.", "f g h i", ".", "i"],
			],
			[
				"a change replays its text, live session and repeat each one undo step",
				"alfa beta gamma",
				["cwnew<Esc>w.", "new new gamma", "u", "new beta gamma", "u", "alfa beta gamma"],
			],
			// Terminals batch fast keystrokes: `ccQ` can arrive as one read.
			["text batched with the change that opened it repeats", "aa\nbb", ["ccQ<Esc>j.", "Q\nQ"]],
			["a count on . multiplies an insert's text", "x", ["A!<Esc>", "x!", "3.", "x!!!!", ".", "x!!!!!!!"]],
			[". repeats o once per count", "a", ["ob<Esc>2.", "a\nb\nb\nb", "", [3, 0]]],
			["2S is 2cc, dot repeat included", "a\nb\nc\nd\ne", ["2Sx<Esc>", "x\nc\nd\ne", "j.", "x\nx\ne"]],
			[
				"a counted insert repeats on Escape as one undo step",
				"ab\ncd",
				["3ix<Esc>", "xxxab\ncd", "", [0, 2], "j0.", "xxxab\nxxxcd", "u", "xxxab\ncd"],
			],
			["a counted o opens that many lines", "a", ["2ofoo<Esc>", "a\nfoo\nfoo"]],
			[
				". replays Backspace past the insert point",
				"abcd\nefgh",
				[`A${BACKSPACE}${BACKSPACE}X<Esc>`, "abX\nefgh", "j.", "abX\nefX"],
			],
			[
				"an arrow in Insert mode splits redo and undo",
				"one\ntwo",
				[
					`Ix${LEFT}y<Esc>`,
					"yxone\ntwo",
					"j.",
					"yxone\nytwo",
					"u",
					"yxone\ntwo",
					"u",
					"xone\ntwo",
					"u",
					"one\ntwo",
				],
			],
			[". overwrites when repeating Replace mode", "abcd\nefgh", ["Rxy<Esc>j0.", "xycd\nxygh"]],
			[
				". keeps newlines in a Replace recording",
				"abcd\nefgh",
				["RX\nY<Esc>", "X\nYcd\nefgh", "j0.", "X\nYcd\nX\nYgh", "u", "X\nYcd\nefgh"],
			],
			[". repeats a linewise Visual change at the cursor", "a\nb\nc\nd\ne", ["Vjd", "c\nd\ne", ".", "e"]],
			[". repeats a charwise Visual change at the cursor", "abcdef", ["vld", "cdef", ".", "ef"]],
			[". deletes whole graphemes at a multiline Visual repeat's end", "a\nb\nc\n😀x", ["vjdj.", "\nx"]],
			[". ignores yanks and undo", "abcdef", ["x", "bcdef", "ywu", "abcdef", ".", "bcdef"]],
			[". survives a no-op edit command", "alfa\nbeta", ["x", "lfa\nbeta", "GJ", "lfa\nbeta", "gg.", "fa\nbeta"]],
			[". repeats a find whose target is .", "a.b.c", ["df.", "b.c", ".", "c"]],
			[
				". replays an emoji swap without splitting a surrogate",
				"😀 abc\n😇 def",
				[`li${BACKSPACE}😇<Esc>jl.`, "😇 abc\n😇 def"],
			],
			[
				". replays a backspace masked by retyping it",
				"abX\ncdY",
				[`lli${BACKSPACE}bb<Esc>`, "abbX\ncdY", "j.", "abbX\ncbbY"],
			],
			["u undoes a session that outgrew the undo stack in one step", "seed", [`i${" ".repeat(130)}<Esc>u`, "seed"]],
			[
				"a counted u, then Ctrl-R until the next edit",
				"one two three four",
				["dwdwdw2u", "two three four", CTRL_R, "three four", `x${CTRL_R}`, "hree four"],
			],
			["u puts the cursor where a Visual delete began", "alpha beta\ngamma", ["vjdu", [0, 0]]],
			["u puts the cursor where a put began", "alpha beta\ngamma", ["wyyPu", [0, 6]]],
		]);

		it("splits redo and undo on native caret moves inside Insert mode", () => {
			const editor = vimEditor("abcdef");
			editor.handleInput("iX");
			editor.applyHostEdit({ len: 7, from: 5, to: 5, cursor: 5, text: "" });
			check(editor, ["Y<Esc>", "XabcdYef", "u", "Xabcdef", "u", "abcdef", ".", "Yabcdef"]);
		});

		it("treats the initial Insert session on a fresh editor as a whole-session change", () => {
			const editor = new VimComposer();
			editor.setVimMode(true);
			check(editor, ["hello world<Esc>", "hello world", ".", "hello worlhello worldd", "u", "hello world", "u", ""]);
		});

		it.each([
			["i", "twtwoo"],
			["R", "twtwo"],
		])("starts a fresh tracked %s session after a submitted draft", (enter, repeated) => {
			const editor = vimEditor("");
			editor.handleInput(`${enter}one`);
			editor.submit();
			check(editor, ["two<Esc>", "two", ".", repeated, "u", "two", "u", ""]);
		});

		it("does not coalesce the first session keystroke with pre-Vim typing", () => {
			const editor = new VimComposer();
			editor.handleInput("abc");
			editor.setVimMode(true);
			check(editor, ["def<Esc>", "abcdef", "u", "abc"]);
		});

		it("a counted redo keeps each step undoable on its own", () => {
			const editor = new VimComposer();
			editor.setVimMode(true);
			check(editor, ["abcd<Esc>0xxx", "d", "3u", "abcd", `3${CTRL_R}`, "d"]);
			expect(walk(editor, "u")).toEqual(["cd", "bcd", "abcd", ""]);
			expect(walk(editor, CTRL_R)).toEqual(["abcd", "bcd", "cd", "d"]);
		});
	});

	describe("registers", () => {
		const lines = "alpha\nbeta\ngamma";
		cases([
			[
				"named and black-hole registers stay apart from the unnamed one",
				lines,
				['"ayyjdd"ap', "alpha\ngamma\nalpha", '"_ddp', "alpha\ngamma\nbeta"],
			],
			// Only an unnamed yank fills `"0`; it survives the delete that follows.
			['"0 keeps the last yank past a delete', lines, ['yyjdd"0p', "alpha\ngamma\nalpha"]],
			["an uppercase register appends", "one\ntwo\nthree", ['"ayiwj"AyiwG"ap', "one\ntwo\ntonetwohree"]],
			["deletes shift through 1-9", "one\ntwo\nthree", ['dddd"2p', "three\none"]],
		]);

		it('reports which register a yank named, and "+p puts the clipboard', async () => {
			const yanked: Array<string | undefined> = [];
			const editor = vimEditor("alpha beta");
			editor.onYank = (_text, register) => yanked.push(register);
			editor.handleInput('yw"+yw"adw');
			// A plain yank, then `"+`; the delete into `"a` is no clipboard write.
			expect(yanked).toEqual([undefined, "+"]);
			// Clipboard text ending in a newline puts as a whole line, as Vim does.
			editor.readClipboard = async () => "from clipboard\n";
			editor.handleInput('"+p');
			// The read is still in flight when `p` arrives; the put lands with it.
			expect(editor.getText()).toBe("beta");
			await settle();
			expect(editor.getText()).toBe("beta\nfrom clipboard");
		});

		it('keeps the last "+y when the clipboard reads empty, and . repeats a put that waited on the clipboard', async () => {
			// No clipboard tool (SSH, headless): the read comes back empty and the yanked text stays.
			const editor = vimEditor("alpha beta");
			editor.handleInput('"+yw');
			editor.readClipboard = async () => "";
			editor.handleInput('$"+p');
			await settle();
			expect(editor.getText()).toBe("alpha betaalpha ");

			const repeat = vimEditor("ab");
			repeat.readClipboard = async () => "Z";
			repeat.handleInput('x"+p');
			await settle();
			// `.` is the put, not the `x` before it.
			check(repeat, ["", "bZ", ".", "bZZ"]);
		});
	});

	describe("prompt history and host keys", () => {
		it("k past the first line steps back through prompt history, and j past the last returns to the draft", () => {
			const editor = withHistory("current draft", "older one\nolder two", "newest");
			check(editor, ["k", "newest", "k", "older one\nolder two"]);
			// The older entry opens on its last line, so the next k walks up through it first.
			expect(editor.getCursor().line).toBe(1);
			check(editor, ["k", "older one\nolder two"]);
			expect(editor.getCursor().line).toBe(0);
			// An operator with no line to reach fails as in Vim instead of loading history.
			check(editor, ["jjj", "current draft", "dk", "current draft"]);
		});

		it("arrow keys in normal mode are k and j, history steps included", () => {
			check(withHistory("current draft", "an older prompt"), [UP, "an older prompt", DOWN, "current draft"]);
		});

		it("k off the top of the draft first hands the keys to what waits above, as Up does in Insert mode", () => {
			const editor = withHistory("current draft", "an older prompt");
			let offered = 0;
			editor.onUpFromTop = () => ++offered > 0;
			check(editor, ["k", "current draft"]);
			expect(offered).toBe(1);
			// Nothing above takes them: k steps into history.
			editor.onUpFromTop = () => false;
			check(editor, ["k", "an older prompt"]);
		});

		// Back up to the recalled prompt: the edit made there is still there, as in zsh.
		it("editing a prompt k recalled keeps the draft reachable with j, and keeps the edit for the next k", () => {
			check(withHistory("my long draft", "previous prompt"), [
				"kx",
				"revious prompt",
				"j",
				"my long draft",
				"k",
				"revious prompt",
			]);
		});

		it("k then j through a remembered draft brings the live draft back with its paste payloads", () => {
			const editor = new VimComposer();
			const older = Array.from({ length: 20 }, (_, i) => `older ${i}`).join("\n");
			const live = Array.from({ length: 20 }, (_, i) => `live ${i}`).join("\n");
			editor.handleInput(`\x1b[200~${older}\x1b[201~`);
			editor.rememberDraft();
			editor.handleInput(`\x1b[200~${live}\x1b[201~`);
			// Each draft numbers its own chips: the live one's paste is #1 again.
			expect(editor.getText()).toBe(`${formatAtomChip({ type: "paste", n: 1, content: live }).label} `);
			editor.setVimMode(true);
			press(editor, "<Esc>k");
			expect(editor.getExpandedText()).toBe(`${older} `);
			editor.handleInput("j");
			expect(editor.getExpandedText()).toBe(`${live} `);
		});

		it("a k/j round trip keeps every step of the typed draft's undo and redo history", () => {
			const editor = new VimComposer();
			editor.addToHistory("an older prompt");
			editor.setVimMode(true);
			// Typed, not set: the Insert session is an undo step of its own, as it is for a user.
			check(editor, ["abc<Esc>xx", "a", "k", "an older prompt", "j", "a"]);
			expect(walk(editor, "u")).toEqual(["ab", "abc", ""]);
			expect(walk(editor, CTRL_R)).toEqual(["abc", "ab", "a"]);
		});

		it("/ and ? open the host's history search and leave the draft and Normal mode alone", () => {
			const editor = vimEditor("draft");
			let opened = 0;
			editor.onHistorySearch = () => opened++;
			editor.handleInput("/?");
			expect(opened).toBe(2);
			// No search line is left half-typed: the next key is a command again.
			expect(editor.vimPending).toBe("");
			// After an operator, `/` (a motion in Vim) is not supported: the operator cancels.
			check(editor, ["x", "raft", "d/", "raft"]);
			expect(opened).toBe(2);
		});

		it(": on an empty prompt starts a slash command in Insert mode; with a draft or no command menu it does nothing", () => {
			const editor = vimEditor("");
			editor.vimSlashCommands = true;
			check(editor, [":", "/"], "insert");
			editor.handleInput("settings");
			editor.submit();
			// The command is not a change: `.` on the next prompt types nothing.
			check(editor, ["<Esc>.", ""]);

			const draft = vimEditor("keep me");
			draft.vimSlashCommands = true;
			check(draft, [":", "keep me"], "normal");
			// A dialog box has no command menu: `:` must not leave a stray `/` as the answer.
			check(vimEditor(""), [":", ""], "normal");
		});
	});
});

// Upstream's CustomEditor Vim cases (packages/tui/test/custom-editor-vim.test.ts) that concern the draft.
describe("composer Vim mode with attachments", () => {
	it("keeps the live draft's attachments when k and j step through a recalled draft", () => {
		const editor = new VimComposer();
		editor.setVimMode(true);
		editor.setText("an older draft");
		editor.rememberDraft();
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		editor.composer.setRichText(["look at this ", { type: "image", n: 1 }], { images: [image] });
		check(editor, ["<Esc>k", "an older draft"]);
		// The recalled draft had no image; the live one's must not show on it.
		expect(editor.composer.pendingImages).toEqual([]);
		check(editor, ["j", `look at this ${formatAtomChip({ type: "image", n: 1 }).label}`]);
		expect(editor.composer.pendingImages).toEqual([image]);
	});

	it("keeps the space bar as a motion in Normal mode instead of push-to-talk", () => {
		const editor = new VimComposer();
		editor.setVimMode(true);
		const gestures: string[] = [];
		editor.composer.setSpaceHold(["space"], {
			enabled: () => true,
			onStart: () => gestures.push("start"),
			onEnd: () => {},
		});
		editor.setText("alfa");
		editor.handleInput(ESC);
		editor.handleInput("      ");
		expect(gestures).toEqual([]);
		expect(editor.getText()).toBe("alfa");
	});
});
