import { describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { CORPUS_DIR, hasCorpus } from "@oh-my-pi/pi-tui/testing/corpus";
import { latexToBlock } from "@oh-my-pi/pi-tui/text/latex-block";

describe("latexToBlock (stacked display fractions)", () => {
	it.each([
		["stacks a simple fraction with a centered bar", "\\frac{1}{2}", [" 1 ", "───", " 2 "]],
		["sizes the bar to the wider of numerator and denominator", "\\frac{a+b}{c}", [" a+b ", "─────", "  c  "]],
		["aligns surrounding text to the fraction bar", "x = \\frac{a+b}{c}", ["     a+b ", "x = ─────", "      c  "]],
		[
			"nests fractions (numerator is itself a fraction)",
			"\\frac{\\frac{a}{b}}{c}",
			["  a  ", " ─── ", "  b  ", "─────", "  c  "],
		],
		["keeps a fully convertible expression on a single line", "x^2 + y_1 = 0", ["x² + y₁ = 0"]],
		[
			"stacks fractions inside wrapper environments (equation)",
			"\\begin{equation} x = \\frac{a+b}{c} \\end{equation}",
			["     a+b ", "x = ─────", "      c  "],
		],
	] as const)("%s", (_name, input, expected) => {
		expect<readonly string[]>(latexToBlock(input)).toEqual(expected);
	});

	it("raises a non-convertible exponent as a block (Euler's identity)", () => {
		expect(latexToBlock("e^{i\\pi} + 1 = 0").map(line => line.trimEnd())).toEqual([" iπ", "e   + 1 = 0"]);
	});

	it("skips the column-count preamble of alignat", () => {
		const lines = latexToBlock("\\begin{alignat}{2} a &= \\frac{1}{2} \\end{alignat}");
		// The `{2}` argument must not appear in the rendered rows.
		expect(lines.join("\n")).not.toContain("{2}");
		expect(lines.some(line => line.includes("───"))).toBe(true);
		expect(lines[0].trim()).toBe("1");
	});

	it("stacks each row of an aligned environment", () => {
		const lines = latexToBlock("\\begin{aligned} y &= \\frac{1}{2} \\\\ z &= \\frac{3}{4} \\end{aligned}");
		// Two stacked fractions → six rows; bars on rows 1 and 4.
		expect(lines.length).toBe(6);
		expect(lines[1]).toContain("───");
		expect(lines[4]).toContain("───");
		expect(stripVTControlCharacters(lines[0])).toContain("1");
		expect(stripVTControlCharacters(lines[5])).toContain("4");
	});

	it("renders matrix environments as center-baselined grids in stretched brackets", () => {
		expect(latexToBlock("\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}")).toEqual([
			"⎡ a  b ⎤",
			"⎢      ⎥",
			"⎣ c  d ⎦",
		]);
		expect(latexToBlock("\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}")).toEqual([
			"⎛ a  b ⎞",
			"⎜      ⎟",
			"⎝ c  d ⎠",
		]);
		// Single-row matrices stay flat.
		expect(latexToBlock("\\begin{pmatrix} a & b & c \\end{pmatrix}")).toEqual(["(a  b  c)"]);
	});

	it("centers using visible width, ignoring ANSI color codes in a numerator", () => {
		const lines = latexToBlock("\\frac{\\textcolor{red}{a}}{b}");
		// The bar width follows the visible glyph (1), not the ANSI byte length.
		expect(stripVTControlCharacters(lines[1])).toBe("───");
		expect(lines.map(stripVTControlCharacters)).toEqual([" a ", "───", " b "]);
		expect(lines[0]).toContain("\x1b"); // numerator really is colored
	});

	it("returns no lines for empty input", () => {
		expect(latexToBlock("")).toEqual([]);
		expect(latexToBlock("   ")).toEqual([]);
	});
});
describe("latexToBlock (2-D layout)", () => {
	it.each([
		[
			"baseline-aligns matrix cells containing fractions",
			"\\begin{bmatrix} \\frac{1}{2} & x \\\\ y & z \\end{bmatrix}",
			["⎡  1     ⎤", "⎢ ───  x ⎥", "⎢  2     ⎥", "⎢        ⎥", "⎣  y   z ⎦"],
		],
		[
			"centers surrounding text on the matrix middle",
			"A = \\begin{bmatrix} a \\\\ b \\end{bmatrix}",
			["    ⎡ a ⎤", "A = ⎢   ⎥", "    ⎣ b ⎦"],
		],
		[
			"renders vmatrix with full-height bars",
			"\\begin{vmatrix} a & b \\\\ c & d \\end{vmatrix}",
			["│ a  b │", "│      │", "│ c  d │"],
		],
		["stacks big-operator limits above and below the symbol", "\\sum_{i=0}^{n} i^2", [" n    ", " ∑  i²", "i=0   "]],
		["stretches bare parentheses around a fraction", "( \\frac{a}{b} )", ["⎛   a   ⎞", "⎜  ───  ⎟", "⎝   b   ⎠"]],
		["leaves unbalanced interval brackets on the baseline", "[0, 1)", ["[0, 1)"]],
		["stacks \\binom inside stretched parentheses", "\\binom{n}{k}", ["⎛ n ⎞", "⎜   ⎟", "⎝ k ⎠"]],
		[
			"centers gather-environment rows",
			"\\begin{gather} a = b \\\\ longer = expression \\end{gather}",
			["       a = b       ", "longer = expression"],
		],
		["splits top-level \\\\ into vertical rows", "a \\\\ b", ["a", "b"]],
		["styles fonts across a stacked fraction (\\mathbf)", "\\mathbf{\\frac{a}{b}}", [" 𝐚 ", "───", " 𝐛 "]],
	] as const)("%s", (_name, input, expected) => {
		expect<readonly string[]>(latexToBlock(input)).toEqual(expected);
	});

	it.each([
		[
			"honors the array column specification",
			"\\begin{array}{lcr} 1 & 22 & 333 \\\\ aaa & b & c \\end{array}",
			["1    22  333", "", "aaa  b     c"],
		],
		[
			"stretches \\left…\\right delimiters around tall content and pins corner scripts",
			"\\left( \\frac{a+b}{c} \\right)^2",
			["⎛  a+b  ⎞²", "⎜ ───── ⎟", "⎝   c   ⎠"],
		],
		["raises a block superscript containing a fraction", "e^{\\frac{x}{2}}", ["  x", " ───", "  2", "e"]],
		[
			"pins both scripts of a tall base in one shared column",
			"\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}_0^T",
			["⎡ a  b ⎤ᵀ", "⎢      ⎥", "⎣ c  d ⎦₀"],
		],
		[
			"draws a labeled underbrace with the baseline on the content",
			"x + \\underbrace{a+b}_{\\text{sum}}",
			["x + a+b", "    ╰┬╯", "    sum"],
		],
		["draws a labeled overbrace above the content", "\\overbrace{a+b}^{\\text{sum}} + x", ["sum", "╭┴╮", "a+b + x"]],
		[
			"centers content and label on the wider of the two",
			"\\underbrace{ab}_{\\text{longer label}}",
			["     ab", "    ╰┬╯", "longer label"],
		],
		["draws an unlabeled underbrace", "\\underbrace{a+b+c}", ["a+b+c", "╰─┬─╯"]],
		[
			"aligns align-environment rows on the & column",
			"\\begin{align} f(x) &= x^2 + 1 \\\\ g(x) &= \\frac{x}{2} \\end{align}",
			["f(x) = x² + 1", "        x", "g(x) = ───", "        2"],
		],
	] as const)("%s", (_name, input, expected) => {
		expect<readonly string[]>(latexToBlock(input).map(line => line.trimEnd())).toEqual(expected);
	});

	it("renders cases with a stretched left brace and left-aligned columns", () => {
		const lines = latexToBlock("f(x) = \\begin{cases} x & x > 0 \\\\ 0 & \\text{otherwise} \\end{cases}");
		expect(lines.map(line => line.trimEnd())).toEqual(["       ⎧ x  x > 0", "f(x) = ⎨", "       ⎩ 0  otherwise"]);
	});

	it("places \\lim scripts underneath", () => {
		const lines = latexToBlock("\\lim_{x \\to 0} \\frac{\\sin x}{x}");
		expect(lines[1]).toContain("lim");
		expect(lines[2]).toContain("x → 0");
		expect(lines[1]).toContain("───"); // fraction bar on the lim baseline row
	});

	it("keeps integral bounds beside the symbol unless \\limits is given", () => {
		expect(latexToBlock("\\int_a^b f(x) dx")).toEqual(["∫ₐᵇ f(x) dx"]);
		expect(latexToBlock("\\int\\limits_a^b f(x) dx").map(line => line.trimEnd())).toEqual(["b", "∫ f(x) dx", "a"]);
	});

	it("renders \\middle delimiters at full height inside \\left…\\right", () => {
		const lines = latexToBlock("\\left\\{ x \\middle| \\frac{x}{2} \\in \\mathbb{Z} \\right\\}");
		expect(lines.length).toBe(3);
		expect(lines[1].startsWith("⎨")).toBe(true);
		expect(lines[1]).toContain("│");
		expect(lines[1].endsWith("⎬")).toBe(true);
	});

	it("always draws the radical roof in display math", () => {
		expect(latexToBlock("\\sqrt{\\frac{a+1}{b}}").map(line => line.trimEnd())).toEqual([
			" ┌──────",
			" │  a+1",
			" │ ─────",
			"╲│   b",
		]);
		expect(latexToBlock("\\sqrt{x}").map(line => line.trimEnd())).toEqual([" ┌──", "╲│ x"]);
	});

	it("keeps a display radical degree inside its enclosing style wrapper", () => {
		const lines = latexToBlock(String.raw`\textsl{\sqrt[n]{x}}`);

		expect(lines.map(stripVTControlCharacters).map(line => line.trimEnd())).toEqual(["ⁿ ┌──", " ╲│ x"]);
		expect(lines[0]).toContain("\x1b[3mⁿ\x1b[23m");
	});

	it("raises/lowers one-line scripts that have no Unicode form", () => {
		// `q` has no superscript/subscript code point; a real box replaces `^(q)`.
		expect(latexToBlock("x^q").map(line => line.trimEnd())).toEqual([" q", "x"]);
		expect(latexToBlock("x_q").map(line => line.trimEnd())).toEqual(["x", " q"]);
		expect(latexToBlock("x_q^q").map(line => line.trimEnd())).toEqual([" q", "x", " q"]);
	});

	it("boxes multi-letter script words instead of ragged Unicode glyphs", () => {
		// t/u/r/n/s all have Unicode subscript forms, but the mixed glyph
		// heights read ragged; words get a real lowered box.
		expect(latexToBlock("N_{turns} + 1").map(line => line.trimEnd())).toEqual(["N      + 1", " turns"]);
		expect(latexToBlock("x^{ab}").map(line => line.trimEnd())).toEqual([" ab", "x"]);
		// Single letters and digits keep compact Unicode scripts.
		expect(latexToBlock("x_i + y_1")).toEqual(["xᵢ + y₁"]);
	});

	it("stacks \\overset above and \\underset below the base on its baseline", () => {
		expect(latexToBlock("A \\overset{!}{=} B").map(line => line.trimEnd())).toEqual(["  !", "A = B"]);
		expect(latexToBlock("A \\underset{0}{=} B").map(line => line.trimEnd())).toEqual(["A = B", "  0"]);
	});

	it("keeps a \\frac intact when numerator and denominator are on separate source lines", () => {
		// #7996: source newlines inside arguments are not row breaks.
		expect(latexToBlock("\\frac{a}\n{b}")).toEqual([" a ", "───", " b "]);
		expect(latexToBlock("\\frac{a}\n\\sqrt{b}")).toEqual(latexToBlock("\\frac{a}\\sqrt{b}"));
		expect(latexToBlock("\\frac\na\nb")).toEqual([" a ", "───", " b "]);
		expect(latexToBlock("x^\n\\alpha")).toEqual(["xᵅ"]);
	});

	it("preserves outer arity when an unbraced command is itself an argument", () => {
		// `readArg` accepts a command plus its arguments as one outer argument.
		// Whitespace introduced by preserved source newlines must stay inside the
		// nested command rather than turning its first argument into the outer
		// denominator.
		const sqrtFraction = ["  ┌── ", " ╲│ a ", "──────", "  b   "];
		expect(latexToBlock("\\frac\\sqrt{a}{b}")).toEqual(sqrtFraction);
		expect(latexToBlock("\\frac\\sqrt\n{a}\n{b}")).toEqual(sqrtFraction);
		expect(latexToBlock("\\frac\\frac\n{a}\n{b}\n{c}")).toEqual(["  a  ", " ─── ", "  b  ", "─────", "  c  "]);
		expect(latexToBlock("\\frac\\hat{a}\n{b}")).toEqual([" â ", "───", " b "]);
	});

	it("still treats a top-level newline as a row break when it is not an argument continuation", () => {
		// `lhs =` on its own source line stays a row above its block; two fractions
		// on separate lines each start with `\frac`, so they stack as two rows.
		expect(latexToBlock("y =\n\\frac{1}{2}")).toEqual(["y =", " 1 ", "───", " 2 "]);
		expect(latexToBlock("\\frac{a}{b}\n\\frac{c}{d}")).toEqual([" a ", "───", " b ", " c ", "───", " d "]);
		// A row that merely *opens* with a braced group is a real row break: no
		// preceding command owes it an argument, so it must not fold into the row
		// above (regression for PR #7997 review).
		expect(latexToBlock("a\n{b+c}")).toEqual(["a  ", "b+c"]);
	});

	it("keeps \\color scope across a stacked fraction, painting the bar", () => {
		const lines = latexToBlock("\\color{red} x + \\frac{a}{b}");
		expect(lines.map(stripVTControlCharacters).map(line => line.trimEnd())).toEqual([
			"      a",
			" x + ───",
			"      b",
		]);
		expect(lines[0]).toContain("\x1b[38;"); // numerator run is colored
		expect(lines[1]).toContain("\x1b[38;"); // "x + " run and the bar are colored
	});

	it("paints textcolor-scoped structural glyphs (fraction bar)", () => {
		const lines = latexToBlock("\\textcolor{red}{\\frac{a}{b}}");
		expect(lines.map(stripVTControlCharacters)).toEqual([" a ", "───", " b "]);
		expect(lines[1]).toContain("\x1b[38;"); // the synthesized bar inherits the scope color
	});

	it("styles text-mode fonts across a stacked fraction", () => {
		const lines = latexToBlock(String.raw`\textbf{\frac{a}{b}}`);

		expect(lines.map(stripVTControlCharacters)).toEqual([" a ", "───", " b "]);
		expect(lines[0]).toContain("\x1b[1m");
		expect(lines[2]).toContain("\x1b[1m");
	});

	it("stacks limit operators inside styling wrappers", () => {
		const lines = latexToBlock("\\textcolor{red}{\\sum_{i=1}^n}");
		expect(lines.map(stripVTControlCharacters).map(line => line.trimEnd())).toEqual([" n", " ∑", "i=1"]);
	});
});

/**
 * Corpus: markdown/math renders `$$\int_0^\infty e^{-x^2} \, dx = \frac{\sqrt{\pi}}{2}$$`
 * as a display block (each row behind one cell of markdown padding).
 */
describe.skipIf(!hasCorpus("markdown/math/default.dark.json"))("latexToBlock corpus parity", () => {
	it("draws the markdown/math display integral as captured", async () => {
		const corpus = (await Bun.file(`${CORPUS_DIR}/markdown/math/default.dark.json`).json()) as {
			stages: { rows: Record<string, string[]> }[];
		};
		const rows = corpus.stages[0]!.rows["80"]!.map(row => stripVTControlCharacters(row).trimEnd());
		const block = latexToBlock(String.raw`\int_0^\infty e^{-x^2} \, dx = \frac{\sqrt{\pi}}{2}`);
		const start = rows.findIndex(row => row.includes("┌──"));
		expect(start).toBeGreaterThan(0);
		expect(block.map(line => ` ${line}`.trimEnd())).toEqual(rows.slice(start, start + block.length));
	});
});
