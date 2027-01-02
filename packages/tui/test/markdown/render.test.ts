import { afterEach, describe, expect, it } from "bun:test";
import { cellGrid, firstCellDiff, plainRows } from "../../src/testing/cells";
import {
	EXTENSION_LINK_ID,
	type MarkdownOptions,
	renderMarkdown,
	renderMarkdownFrame,
	shieldLiteral,
	takeExtensionLinks,
} from "../../src/text/markdown";
import { stripEscapes } from "../../src/text/ansi";
import { setMarkdownLook } from "../../src/text/markdown/look";
import { setJamoWidth, visibleWidth } from "../../src/text/width";
import { loadThemeSync } from "../../src/theme";

const theme = loadThemeSync("dark");
const render = (source: string, width: number, options: Partial<MarkdownOptions> = {}): string[] =>
	renderMarkdown(source, width, { theme, ...options });
const plain = (source: string, width: number, options: Partial<MarkdownOptions> = {}): string[] =>
	plainRows(render(source, width, options));
const cells = (source: string, width = 40, options: Partial<MarkdownOptions> = {}) =>
	cellGrid(render(source, width, options));
/** Hyperlink targets per visible cell of each row (null where unlinked). */
const linkTargets = (rows: readonly string[]): (string | null)[][] =>
	cellGrid(rows).map(row => row.map(cell => cell.link || null));
const table =
	"| Left | Center | Right |\n|:-----|:------:|------:|\n| a | b | c |\n| longer cell text | **bold** | `code` |";

const matrix = "\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}";

const PLAIN: [source: string, width: number, rows: string[], options?: Partial<MarkdownOptions>][] = [
	// Blocks
	["", 40, []],
	["  \n\n \n", 40, []],
	["Title\n===", 20, ["Title"]],
	["Title\n---", 20, ["Title"]],
	["a\n\n─────────────", 12, ["a", "", "─".repeat(12)]],
	["a\n\n======", 12, ["a", "", "=".repeat(12)]],
	["a\n\n———", 12, ["a", "", "—".repeat(12)]],
	["---", 120, ["─".repeat(80)]],
	["one\ntwo", 40, ["one", "two"]],
	["p  \n   b", 40, ["p", "b"]],
	["p  \n`c` b", 40, ["p", "c b"]],
	["p  \n**s** b", 40, ["p", "s b"]],
	[`see ${"x".repeat(25)} end`, 10, ["see", "xxxxxxxxxx", "xxxxxxxxxx", "xxxxx end"]],
	["a\tb", 20, ["a   b"]],
	// Lists
	["- Alpha beta gamma delta epsilon", 16, ["- Alpha beta", "  gamma delta", "  epsilon"]],
	["10. Alpha beta gamma delta", 16, ["10. Alpha beta", "    gamma delta"]],
	[
		"- [x] Ship the fix today\n- [ ] Add a regression test",
		20,
		["- [x] Ship the fix", "      today", "- [ ] Add a", "      regression", "      test"],
	],
	["1. one\n2. two\n   - sub\n     1. deep\n3. three", 40, ["1. one", "2. two", "  - sub", "    1. deep", "3. three"]],
	["7. seven\n8. eight", 40, ["7. seven", "8. eight"]],
	["Plan:\n- **one**\n- `two`\n\nNext", 40, ["Plan:", "- one", "- two", "", "Next"]],
	["Plan:\n\n- one", 40, ["Plan:", "", "- one"]],
	["* one\n\n* two\n\n  more", 40, ["- one", "- two", "  more"]],
	// Quotes and tables
	["> one two three four\n>\n> - item", 14, ["▏ one two", "▏ three four", "▏", "▏ - item"]],
	[
		table,
		80,
		[
			"┌──────────────────┬────────┬───────┐",
			"│ Left             │ Center │ Right │",
			"├──────────────────┼────────┼───────┤",
			"│ a                │   b    │     c │",
			"├──────────────────┼────────┼───────┤",
			"│ longer cell text │  bold  │  code │",
			"└──────────────────┴────────┴───────┘",
		],
	],
	// Code fences: unclosed draws closed; literal rows at column zero; a failed mermaid falls back to the fence
	["```ts\nconst a = 1;\n```", 40, ["```ts", "  const a = 1;", "```"]],
	["```ts\nlet x", 40, ["```ts", "  let x", "```"]],
	["```sh\ncat <<'EOF'\nEOF\n```", 80, ["```sh", "cat <<'EOF'", "EOF", "```"], { paddingX: 1, codeIndent: 0 }],
	["```mermaid\nnot a diagram {{{\n```", 40, ["```mermaid", "  not a diagram {{{", "```"]],
	// Inline
	[
		"[docs](https://e.com/d) and https://e.com/bare and <a@b.co>",
		80,
		["docs (https://e.com/d) and https://e.com/bare and a@b.co"],
	],
	// linkUrls off keeps the suffix where OSC 8 is off, without repeating bare links
	["[docs](https://e.com/d)", 80, ["docs (https://e.com/d)"], { linkUrls: false }],
	["[a@b.co](mailto:a@b.co) and https://e.com/bare", 80, ["a@b.co and https://e.com/bare"], { linkUrls: false }],
	["path ~/meta/www.share/blog and x/https://a.com", 80, ["path ~/meta/www.share/blog and x/https://a.com"]],
	["~~gone~~ ~not~ ~~ spaced~~", 40, ["gone ~not~ ~~ spaced~~"]],
	["`#ff8800` #3366cc #abc #123 #each #a1b2c3d4", 80, ["■ #ff8800 ■ #3366cc ■ #abc #123 #each #a1b2c3d4"]],
	["[x](demo:x)", 40, ["x (demo:x)"]],
	["[x](other:x)", 40, ["x (other:x)"], { linkSchemes: ["demo"] }],
	// HTML
	["Use <kbd>Ctrl</kbd> and <br> next", 40, ["Use <kbd>Ctrl</kbd> and", "next"]],
	["Before\n\n<!-- -->\n\nAfter", 40, ["Before", "", "After"]],
	["<span></span><text>▃</text>", 40, ["▃"]],
	["<span>&lt;▃&gt;</span> &amp; &quot;t&quot; &#128512; &#x1F600;", 40, ['<▃> & "t" 😀 😀']],
	["<ol><li>First</li><li>Second</li></ol>", 40, ["1. First", "2. Second"]],
	["<ul>\n  <li>First</li>\n  <li>Second</li>\n</ul>", 40, ["• First", "• Second"]],
	[
		'<ul><li>Parent<ul><li>Child</li></ul><ol start="3"><li>Ordered</li></ol></li><li>Sibling</li></ul>',
		40,
		["• Parent", "  • Child", "  3. Ordered", "• Sibling"],
	],
	["<p>First.</p><p>Second.</p>", 40, ["First.", "Second."]],
	["before\n\n<hr>\n\nafter", 10, ["before", "", "─".repeat(10), "", "after"]],
	["<blockquote>heads up</blockquote>", 40, ["▏ heads up"]],
	["First<br><br>Second", 40, ["First", "", "Second"]],
	[
		"| Result |\n| --- |\n| <ul><li>Pass<br>OK</li></ul> |",
		80,
		["┌────────┐", "│ Result │", "├────────┤", "│ • Pass │", "│ OK     │", "└────────┘"],
	],
	["text <code>dangling", 40, ["text dangling"]],
	// Display math alone on a source line is typeset in rows inside paragraphs, list items and quotes
	[
		"1. First $CX$:\n   $$CX = \\frac{1}{2}" + matrix + "$$",
		40,
		["1. First CX:", "         1 ⎡ a  b ⎤", "   CX = ───⎢      ⎥", "         2 ⎣ c  d ⎦"],
	],
	["> Let\n> $$" + matrix + "$$\n> be.", 40, ["▏ Let", "▏ ⎡ a  b ⎤", "▏ ⎢      ⎥", "▏ ⎣ c  d ⎦", "▏ be."]],
	["Let  \n  \\[" + matrix + "\\]  \nbe.", 40, ["Let", "⎡ a  b ⎤", "⎢      ⎥", "⎣ c  d ⎦", "be."]],
	["Let\n$$\n" + matrix + "\n$$\nbe.", 40, ["Let", "⎡ a  b ⎤", "⎢      ⎥", "⎣ c  d ⎦", "be."]],
	["Let\n$$" + matrix + "$$ \nbe.", 8, ["Let", "⎡ a  b ⎤", "⎢      ⎥", "⎣ c  d ⎦", "be."]],
	// An unclosed one is typeset as it streams
	[
		"- Let\n  $$\\begin{bmatrix} a & b \\\\ c & d",
		40,
		["- Let", "  ⎡ a  b ⎤", "  ⎢      ⎥", "  ⎣ c  d ⎦"],
		{ stream: true },
	],
	// Text on its line, in the source or around a styled run, keeps it inline; so does a formula wider than the row
	["Let $$" + matrix + "$$ be.", 40, ["Let [a  b; c  d] be."]],
	["Let\n$$" + matrix + "$$ be.", 40, ["Let", "[a  b; c  d] be."]],
	["Let\n$$" + matrix + "$$ $$" + matrix + "$$", 40, ["Let", "[a  b; c  d] [a  b; c  d]"]],
	["See **$$" + matrix + "$$** be.", 40, ["See [a  b; c  d] be."]],
	["See ~~$$" + matrix + "$$~~ be.", 40, ["See [a  b; c  d] be."]],
	["Let\n$$" + matrix + "$$\nbe.", 7, ["Let", "[a  b;", "c  d]", "be."]],
	[
		"| m |\n| --- |\n| $$" + matrix + "$$ |",
		40,
		["┌──────────────┐", "│ m            │", "├──────────────┤", "│ [a  b; c  d] │", "└──────────────┘"],
	],
	["Energy\n$$E = mc^2$$\nholds.", 40, ["Energy", "E = mc²", "holds."]],
	// Dollars that are no math: code, and amounts
	["Run\n`$$" + matrix + "$$`", 60, ["Run", "$$" + matrix + "$$"]],
	["```\n$$" + matrix + "$$\n```", 60, ["```", "  $$" + matrix + "$$", "```"]],
	["It costs\n$$5 and then $$10 more\nper month", 40, ["It costs", "$$5 and then $$10 more", "per month"]],
];

it.each(PLAIN)("renders %j at width %i", (...[source, width, rows, options]) => {
	expect(plain(source, width, options)).toEqual(rows);
});

describe("layout", () => {
	it("separates blocks by exactly one blank row and pads every row to the width", () => {
		const rows = render("# Title\n\n\n\nBody\n\n---\n\n```\ncode\n```", 30, { paddingX: 2, paddingY: 1 });
		expect(plainRows(rows)).toEqual([
			"",
			"  Title",
			"",
			"  Body",
			"",
			`  ${"─".repeat(26)}`,
			"",
			"  ```",
			"    code",
			"  ```",
			"",
		]);
		expect(rows.every(row => visibleWidth(row) === 30)).toBe(true);
	});

	it("keeps numbering across lists split by unindented code blocks", () => {
		const rows = plain("1. First\n\n```ts\n// a\n```\n\n2. Second\n\n```ts\n// b\n```\n\n3. Third", 80);
		expect(rows.filter(row => /^\d+\./.test(row))).toEqual(["1. First", "2. Second", "3. Third"]);
	});

	it("keeps list rows within the width when the marker fills the row", () => {
		const rows = plain("123456789. x", 8);
		expect(rows.every(row => visibleWidth(row) <= 8)).toBe(true);
		expect(rows.join("")).toContain("x");
	});

	it("draws a list-item table under its continuation indent, or as source when too narrow", () => {
		const source = "10. **Keep:**\n\n    | Part | Why |\n    |---|---|\n    | pi | MIT |\n11. Next item";
		const rows = plain(source, 30);
		expect(rows.slice(0, 2)).toEqual(["10. Keep:", "    ┌──────┬─────┐"]);
		expect(rows.some(row => row.includes("pi") && row.includes("MIT"))).toBe(true);
		expect(rows.at(-1)).toBe("11. Next item");
		const narrow = plain(source, 10);
		expect(narrow[0]).toBe("10. Keep:");
		expect(narrow.slice(1).join("\n")).toContain("MIT");
		expect(narrow.every(row => visibleWidth(row) <= 10)).toBe(true);
	});

	it("shrinks table columns toward their longest word, falling back to source when a column gets no cell", () => {
		const rows = plain(table, 30);
		expect(rows.every(row => visibleWidth(row) <= 30)).toBe(true);
		expect(rows).toContain("│ longer    │  bold  │  code │");
		expect(rows).toContain("│ cell text │        │       │");
		expect(plain("| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |", 9)[0]).toBe("| a | b |");
		expect(plain("| A |\n| --- |\n| x<hr>y |", 20)).toContain("│ y │");
	});

	it("keeps literal code rows whole through containers at column zero", () => {
		const long = "x".repeat(24);
		for (const source of [
			`- shell:\n\n  \`\`\`sh\n  ${long}\n  EOF\n  \`\`\``,
			`> \`\`\`sh\n> ${long}\n> EOF\n> \`\`\``,
		]) {
			const literal = plain(source, 12, { paddingX: 1, codeIndent: 0 }).filter(
				row => row.includes("x") || row === "EOF",
			);
			expect(literal.join("")).toBe(`${long}EOF`);
			expect(literal.length).toBeGreaterThan(2);
		}
	});
});

describe("styles", () => {
	it("draws quoted text in the quote style and inline styles inside it", () => {
		const [a, , b, , c] = cells("> a **b** c", 20)[0]!.slice(2);
		expect(a!.italic && c!.italic).toBe(true);
		expect(a!.fg).toBe(c!.fg);
		expect(b!.bold).toBe(true);
		expect(b!.fg).not.toBe(a!.fg);
	});

	it("draws table header cells bold and closes cell styles before the border", () => {
		const grid = cells("| h |\n|---|\n| `x` |", 20, { colorful: false });
		expect(grid[1]![2]!.bold).toBe(true);
		expect(grid[3]![2]!.fg).not.toBe("");
		expect(grid[3]![4]!.fg).toBe("");
	});

	it("highlights known code languages and leaves unknown ones plain", () => {
		expect(cells("```ts\nconst a = 1;\n```")[1]![2]!.fg).not.toBe("");
		expect(cells("```madeup\nconst a = 1;\n```")[1]![2]!.fg).toBe("");
	});

	it("draws a commit chip in link color and other code spans in code color", () => {
		const row = cells("[l](https://x) `f474651040` `abcdefg`", 60)[0]!;
		const link = row[0]!.fg;
		// `l (https://x) ` is 14 cells; the chip's glyph and no-break space come before the hash.
		expect([row[16]!.fg, row[27]!.fg]).toEqual([link, cells("`abcdefg`")[0]![0]!.fg]);
		expect(link).not.toBe(row[27]!.fg);
	});

	it("keeps the punctuation of marks and shielded runs out of the Markdown", () => {
		const label = "#a._b_.c";
		const shielded = shieldLiteral(label);
		for (const [source, marks] of [
			[`*Use* ${label} or \`${label}\``, [{ t: label, s: "accent" }]],
			[`*Use* ${shielded} or \`${shielded}\``, undefined],
		] as const) {
			const row = renderMarkdownFrame(source, 60, { theme, marks }).rows[0]!;
			expect(stripEscapes(row).trimEnd()).toBe("Use #a._b_.c or #a._b_.c");
		}
	});

	it("draws a ranged mark over its own run only, and leaves private-use glyphs as they are", () => {
		const source = "\ue05f sec lasts 5 seconds, sec";
		const row = cells(source, 60, { marks: [{ t: "sec", s: "accent", from: 2, to: 5 }] })[0]!;
		const accent = cellGrid([theme.fg("accent", "x")])[0]![0]!.fg;
		expect(row.flatMap((cell, at) => (cell.fg === accent ? [at] : []))).toEqual([2, 3, 4]);
		expect(plain(source, 60, { marks: [{ t: "#x", s: "accent", from: 2, to: 5 }] })).toEqual([source]);
		expect(plain(`\ue05f ${shieldLiteral("#a_b_")}`, 60)).toEqual(["\ue05f #a_b_"]);
	});

	it("draws no color swatch in marks and shielded runs that start like a hex color", () => {
		for (const label of ["#ec2_key", "#facade_token", "#fee.old", "#ec2"]) {
			const source = `Use ${label} now, not #ec3`;
			const drawn = [`Use ${label} now, not ■ #ec3`];
			expect(plain(source, 60, { marks: [{ t: label, s: "accent" }] })).toEqual(drawn);
			expect(plain(source.replace(label, shieldLiteral(label)), 60)).toEqual(drawn);
			const row = cells(source, 60, { marks: [{ t: label, s: "accent" }] })[0]!;
			const accent = cellGrid([theme.fg("accent", "x")])[0]![0]!.fg;
			expect(new Set(row.slice(4, 4 + label.length).map(cell => cell.fg))).toEqual(new Set([accent]));
		}
	});

	it("keeps a label whole when another label is its prefix, in either order", () => {
		const labels = ["#db_main", "#db_main._old_"];
		const source = `Use ${labels[0]} and ${labels[1]} now`;
		for (const order of [labels, labels.toReversed()]) {
			const marks = order.map(t => ({ t, s: t === labels[0] ? "accent" : "error" }));
			expect(plain(source, 60, { marks })).toEqual([source]);
			const row = cells(source, 60, { marks })[0]!;
			const error = cellGrid([theme.fg("error", "x")])[0]![0]!.fg;
			const from = source.indexOf(labels[1]!);
			expect(new Set(row.slice(from, from + labels[1]!.length).map(cell => cell.fg))).toEqual(new Set([error]));
		}
	});

	it("strikes GFM `~~` spans, paints hex swatches, marks and the prose style", () => {
		expect(cells("~~gone~~")[0]![0]!.strike).toBe(true);
		const swatch = cells("#3366cc", 20)[0]!;
		expect([swatch[0]!.fg, swatch[2]!.bg, swatch[2]!.fg]).toEqual(["#3366cc", "#3366cc", "#ffffff"]);
		const marked = cells("run @file now", 40, { marks: [{ t: "@file", s: "accent" }] })[0]!;
		expect(marked[4]!.fg).not.toBe("");
		expect(marked[0]!.fg).toBe("");
		const prose = cells("a `c` b", 20, { textStyle: "muted em" })[0]!;
		expect(prose[0]!.italic && prose[4]!.italic).toBe(true);
		expect(prose[0]!.fg).toBe(prose[4]!.fg);
		expect(prose[2]!.italic).toBe(false);
	});

	it("renders inline <code> like a code span", () => {
		expect(render("call <code>a(&amp;b)</code> now", 40)).toEqual(render("call `a(&b)` now", 40));
	});

	it("paints headings by depth, emphasis, inline code and table headers from the palette", () => {
		const fg = (source: string, colorful: boolean): string =>
			cells(source, 40, { colorful })[0]!.find(cell => cell.ch !== " " && cell.ch !== "│")!.fg;
		const slot = (index: number): string => cellGrid([theme.palette(index, "x")])[0]![0]!.fg;
		expect([fg("# h", true), fg("## h", true), fg("#### h", true), fg("**b**", true), fg("`c`", true)]).toEqual(
			[5, 3, 4, 5, 2].map(slot),
		);
		expect(fg("# h", false)).toBe(cellGrid([theme.fg("mdHeading", "x")])[0]![0]!.fg);
		expect(fg("**b**", false)).toBe("");
	});

	it("compares cells ignoring the invisible style of spaces but not their background or decorations", () => {
		expect(firstCellDiff(["a\x1b[32m  \x1b[39mb"], ["a  b"])).toBeNull();
		expect(firstCellDiff(["a\x1b[1;3m  \x1b[22;23mb"], ["a  b"])).toBeNull();
		expect(firstCellDiff(["a\x1b[41m  \x1b[49mb"], ["a  b"])).not.toBeNull();
		expect(firstCellDiff(["a\x1b[4m  \x1b[24mb"], ["a  b"])).not.toBeNull();
		expect(firstCellDiff(["\x1b[32mab"], ["ab"])).not.toBeNull();
	});
});

describe("code frame", () => {
	const frame = { codeFrame: true };

	it("draws a dashed hairline carrying the language above the code and a bare one below, in place of the fence rows", () => {
		const rows = plain("```ts\nconst a = 1;\n```", 20, frame);
		expect(rows).toEqual([`╌╌ ts ${"╌".repeat(14)}`, "  const a = 1;", "╌".repeat(20)]);
		// Unlabelled fences get a bare hairline; the draw never changes with the option off.
		expect(plain("```\nx\n```", 20, frame)[0]).toBe("╌".repeat(20));
		expect(plain("```ts\nconst a = 1;\n```", 20)).toEqual(["```ts", "  const a = 1;", "```"]);
	});

	it("keeps literal bodies at column zero, so the frame adds no characters to the code rows", () => {
		const rows = plain("```sh\ncat <<'EOF'\nEOF\n```", 20, { ...frame, paddingX: 1, codeIndent: 0 });
		expect(rows[0]).toBe(`╌╌ sh ${"╌".repeat(14)}`);
		expect(rows.slice(1, 3)).toEqual(["cat <<'EOF'", "EOF"]);
		expect(rows[3]).toBe("╌".repeat(20));
	});

	it("cuts a long label to fit, and draws bare hairlines where no label fits", () => {
		const long = plain(`\`\`\`${"x".repeat(40)}\nbody\n\`\`\``, 20, frame);
		expect(visibleWidth(long[0]!)).toBe(20);
		expect(long[0]!.startsWith("╌╌ xxx")).toBe(true);
		expect(long[0]!.includes("…")).toBe(true);
		expect(plain("```ts\nx\n```", 5, frame)).toEqual(["╌".repeat(5), "  x", "╌".repeat(5)]);
		expect(plain("```\nx\n```", 4, frame)).toEqual(["╌╌╌╌", "  x", "╌╌╌╌"]);
		// A wide terminal caps the hairlines like a thematic break, so a full-width row cannot reflow in history.
		const wide = plain("```ts\nx\n```", 120, { ...frame, codeIndent: 0 });
		expect(wide[0]).toBe(`╌╌ ts ${"╌".repeat(74)}`);
		expect(wide.at(-1)).toBe("╌".repeat(80));
	});

	it("measures the label as plain text, so an escape in the info string cannot overflow the hairline", () => {
		// JS width honours any OSC 66 scale while native truncation accepts only 1-7, so the span measured
		// wider than it was cut to and the fill count went negative.
		const raw = render("```\x1b]66;s=99;ab\x07\ncode\n```", 20, frame);
		// `plain()` strips escapes, so the raw first row is what shows whether one survived.
		expect(raw[0]!.includes("\x1b]66;")).toBe(false);
		const rows = plainRows(raw);
		expect(visibleWidth(rows[0]!)).toBe(20);
		expect(rows.at(-1)).toBe("╌".repeat(20));
	});

	it("frames indented code blocks like fences, since the renderer draws both the same way", () => {
		const source = "Intro.\n\n    const a = 1;\n";
		expect(plain(source, 20).filter(row => row === "```")).toHaveLength(2);
		const rows = plain(source, 20, frame);
		expect(rows.filter(row => row === "╌".repeat(20))).toHaveLength(2);
		expect(rows.some(row => row.includes("```"))).toBe(false);
	});

	it("draws plain dashes under the ascii symbol preset", () => {
		const ascii = loadThemeSync("dark", { symbolPreset: "ascii" });
		expect(plain("```ts\nx\n```", 12, { theme: ascii, ...frame })).toEqual([
			`-- ts ${"-".repeat(6)}`,
			"  x",
			"-".repeat(12),
		]);
	});

	it("fits hairlines inside list and quote containers", () => {
		for (const source of ["- item\n\n  ```ts\n  x\n  ```", "> ```ts\n> x\n> ```"]) {
			const rows = plain(source, 24, frame);
			expect(rows.filter(row => row.includes("╌"))).toHaveLength(2);
			expect(rows.every(row => visibleWidth(row) <= 24)).toBe(true);
			expect(rows.some(row => row.includes("```"))).toBe(false);
		}
	});

	it("does not change a streaming fence's row count or settled prefix", () => {
		for (const source of [
			"Intro.\n\n```ts\nconst a = 1;\nconst b = 2;\nconst c",
			"```ts\nconst a = 1;\nconst b",
			"```ts",
		]) {
			const fence = renderMarkdownFrame(source, 30, { theme, stream: true });
			const framed = renderMarkdownFrame(source, 30, { theme, stream: true, ...frame });
			expect(framed.rows.length).toBe(fence.rows.length);
			expect(framed.stable).toBe(fence.stable);
		}
	});
});

describe("hyperlinks", () => {
	it("keeps an OSC 8 target opaque to Markdown autolinks", () => {
		const target = "file:///home/user@host.example/.omp/agent/skills/typescript/SKILL.md";
		const rows = render(`see \x1b]8;;${target}\x07❯ typescript\x1b]8;;\x07 for example`, 80, { hyperlinks: true });
		expect(plainRows(rows)).toEqual(["see ❯ typescript for example"]);
		const linked = cellGrid(rows)[0]!
			.filter(cell => cell.link === target)
			.map(cell => cell.ch)
			.join("");
		expect(linked).toBe("❯ typescript");
	});

	it("keeps delimiters inside an OSC 8 target from closing surrounding Markdown", () => {
		const target = "file:///home/user/my_skills/a*b/c[1]/SKILL.md";
		const rows = render(`*before \x1b]8;;${target}\x07chip\x1b]8;;\x07 after*`, 80, { hyperlinks: true });
		expect(plainRows(rows)).toEqual(["before chip after"]);
		const linked = cellGrid(rows)[0]!
			.filter(cell => cell.link === target)
			.map(cell => cell.ch)
			.join("");
		expect(linked).toBe("chip");
	});

	it("keeps a strike open across a chip whose OSC 8 target holds `~~`", () => {
		const target = "file:///home/proj~~old/SKILL.md";
		const rows = render(`~~before \x1b]8;;${target}\x07chip\x1b]8;;\x07 after~~`, 80, { hyperlinks: true });
		expect(plainRows(rows)).toEqual(["before chip after"]);
		const linked = cellGrid(rows)[0]!
			.filter(cell => cell.link === target)
			.map(cell => cell.ch)
			.join("");
		expect(linked).toBe("chip");
	});

	it("keeps pre-painted SGR styling across escaped text and trims space after <br> before SGR", () => {
		const styled = render(`one<br>\x1b[38;2;255;0;0m   a\\_b\x1b[39m two`, 80, { textStyle: "userMessageText" });
		expect(plainRows(styled)).toEqual(["one", "a_b two"]);
		const row = cellGrid(styled)[1]!;
		const aCell = row[0]!;
		const underscoreCell = row[1]!;
		const twoCell = row[4]!;
		expect(underscoreCell.fg).toBe(aCell.fg);
		expect(aCell.fg).not.toBe(twoCell.fg);
	});

	it("re-opens a pre-painted foreground after a nested style", () => {
		const rows = render(`\x1b[31mred **bold** red\x1b[39m`, 80, { textStyle: "userMessageText" });
		const cells = cellGrid(rows)[0]!;
		expect(cells.slice(9, 12).map(cell => cell.fg)).toEqual(["p1", "p1", "p1"]);
		expect(cells[4]!.bold).toBe(true);
	});

	it("keeps a pre-painted foreground on inline math inside it", () => {
		const rows = render(`\x1b[31mred $\\alpha$ red\x1b[39m`, 80, { textStyle: "userMessageText" });
		const cells = cellGrid(rows)[0]!;
		const alpha = cells.find(cell => cell.ch === "α")!;
		expect(alpha.fg).toBe(cells[0]!.fg);
	});

	it("draws display math rows inside a paragraph in its prose style", () => {
		const rows = cellGrid(render("Let\n$$" + matrix + "$$", 40, { textStyle: "muted" }));
		const prose = rows[0]![0]!.fg;
		expect(rows.slice(1).map(row => [row[0]!.ch, row[0]!.fg])).toEqual([
			["⎡", prose],
			["⎢", prose],
			["⎣", prose],
		]);
	});

	it("links every wrapped fragment of a URL in code only when hyperlinks are on", () => {
		const url =
			"https://example.com/very/long/path/segment-one/segment-two/segment-three/segment-four?query=value&another=value";
		const source = `\`\`\`\n${url}\n\`\`\``;
		const linked = render(source, 40, { hyperlinks: true });
		const targets = linkTargets(linked);
		const fragments = plainRows(linked).filter((_, i) => targets[i]!.includes(url));
		expect(fragments.length).toBeGreaterThan(2);
		expect(fragments.map(row => row.trim()).join("")).toBe(url);
		const off = render(source, 40);
		expect(off.join("")).not.toContain("\x1b]8;");
		expect(plainRows(off)).toEqual(plainRows(linked));
	});

	it.each([
		["urls = [https://a.com/x]", "https://a.com/x"],
		["{https://a.com/x}", "https://a.com/x"],
		["(https://a.com/x),", "https://a.com/x"],
		["https://a.com/w[1]", "https://a.com/w[1]"],
	])("links %j in code to %s alone", (code, target) => {
		const targets = linkTargets(render(`\`\`\`\n${code}\n\`\`\``, 80, { hyperlinks: true })).flat();
		expect(new Set(targets.filter(t => t !== null))).toEqual(new Set([target]));
	});

	it("links text and URL with OSC 8, mail addresses through mailto", () => {
		const rows = render("[docs](https://e.com/d) <a@b.co>", 80, { hyperlinks: true });
		const row = cellGrid(rows)[0]!;
		const text = plainRows(rows)[0]!;
		const at = (part: string) => row[text.indexOf(part)]!.link;
		expect([at("docs"), at("(https"), at("a@b"), at(" (")]).toEqual([
			"https://e.com/d",
			"https://e.com/d",
			"mailto:a@b.co",
			"",
		]);
	});

	it("hides a named link's suffix when linkUrls is off, keeping the label linked", () => {
		const rows = render("[docs](https://e.com/d)", 80, { linkUrls: false, hyperlinks: true });
		expect(plainRows(rows).map(row => row.trimEnd())).toEqual(["docs"]);
		expect(cellGrid(rows)[0]![0]!.link).toBe("https://e.com/d");
	});

	it("keeps the suffix of a link with nothing visible to click when linkUrls is off", () => {
		for (const source of [
			"[](https://e.com/d) x",
			"[   ](https://e.com/d) x",
			"[![](https://img.test/a.png)](https://e.com/d) x",
		]) {
			expect(plain(source, 80, { linkUrls: false, hyperlinks: true }).join(" ")).toContain("(https://e.com/d)");
		}
	});

	it("links through a resolved target while showing the written href", () => {
		const rows = render("see [x](./a.ts)", 40, {
			hyperlinks: true,
			linkTarget: href => (href === "./a.ts" ? "file:///abs/a.ts" : undefined),
		});
		expect(plainRows(rows)).toEqual(["see x (./a.ts)"]);
		expect(cellGrid(rows)[0]![4]!.link).toBe("file:///abs/a.ts");
	});

	it("balances the OSC 8 target around every wrapped fragment of a long URL", () => {
		const url = "https://example.com/really/long/path/that/will/wrap/on/narrow/width";
		const linked = render(`Visit ${url} for more`, 32, { hyperlinks: true }).filter(row =>
			row.includes(`\x1b]8;;${url}\x07`),
		);
		expect(linked.length).toBeGreaterThan(1);
		for (const row of linked) expect(row.match(/\x1b\]8;;\x07/g)).toHaveLength(1);
	});

	it("autolinks only at a word boundary; reference links resolve except prototype-key labels", () => {
		expect(plain("[a][r] and [b][constructor]\n\n[r]: https://e.com/r", 80)[0]).toBe(
			"a (https://e.com/r) and [b][constructor]",
		);
		expect(render("path ~/meta/www.share/blog", 80, { hyperlinks: true }).join("")).not.toContain("\x1b]8;;http");
	});
});

describe("host look", () => {
	afterEach(() => setMarkdownLook({ colorful: true, mermaid: true, linkUrls: true }));

	it("renders with the host's linkUrls unless the caller sets it", () => {
		setMarkdownLook({ colorful: true, mermaid: true, linkUrls: false });
		expect(plain("[docs](https://e.com/d)", 80, { hyperlinks: true })).toEqual(["docs"]);
		expect(plain("[docs](https://e.com/d)", 80, { hyperlinks: true, linkUrls: true })).toEqual([
			"docs (https://e.com/d)",
		]);
	});

	it("does not reuse cached block rows across a linkUrls toggle", () => {
		const source = "See [the docs](https://e.com/d) online.\n\nTrailing paragraph.";
		const shows = (linkUrls: boolean) =>
			plainRows(renderMarkdownFrame(source, 60, { theme, stream: true, hyperlinks: true, linkUrls }).rows).some(
				row => row.includes("(https://e.com/d)"),
			);
		expect([shows(true), shows(false)]).toEqual([true, false]);
	});
});

describe("extension links", () => {
	const linkFg = cellGrid([theme.fg("mdExtensionLink", "x")])[0]![0]!.fg;

	it("draws a registered scheme's label alone, underlined in mdExtensionLink, inside its marker", () => {
		const rows = render("See [the demo](Demo:x/1) and [web](https://e.com).", 80, { linkSchemes: ["demo"] });
		expect(plainRows(rows)[0]!.trimEnd()).toBe("See the demo and web (https://e.com).");
		const row = cellGrid(rows)[0]!;
		expect(row.slice(4, 12).every(cell => cell.underline > 0 && cell.fg === linkFg)).toBe(true);
		expect([row[3]!.underline, row[12]!.underline]).toEqual([0, 0]);
		const { row: stripped, links } = takeExtensionLinks(rows[0]!);
		expect(links).toEqual([{ href: "Demo:x/1", start: 4, end: 12, endsRow: false }]);
		expect(stripped).not.toContain(EXTENSION_LINK_ID);
		expect(plainRows([stripped])).toEqual(plainRows(rows));
	});

	it("repeats the marker on every row a wrapped label spans", () => {
		const spans = render("Go [alpha beta gamma](demo:g) now", 12, { linkSchemes: ["demo"] }).map(
			row => takeExtensionLinks(row).links,
		);
		expect(spans.flat().every(span => span.href === "demo:g")).toBe(true);
		expect(spans[0]!.at(-1)!.endsRow).toBe(true);
		expect(spans[1]![0]!.start).toBe(0);
	});
});

describe("blockRows cache invalidation", () => {
	it("invalidates cached block rows when widthEpoch changes via setJamoWidth", () => {
		const source = "Paragraph with jamo \u3141\u3141 text.\n\nSecond paragraph.";
		try {
			setJamoWidth(1);
			const w1 = renderMarkdownFrame(source, 40, { theme, paddingX: 0 }).rows;
			expect(visibleWidth(w1[0]!)).toBe(40);
			setJamoWidth(2);
			const w2 = renderMarkdownFrame(source, 40, { theme, paddingX: 0 }).rows;
			expect(visibleWidth(w2[0]!)).toBe(40);
			expect(w1).not.toEqual(w2);
		} finally {
			setJamoWidth("platform");
		}
	});

	it("links bare URLs in highlighted code when SGR splits : and //", () => {
		const rows = renderMarkdown("```dockerfile\nFROM https://example.com/base:latest\n```", 80, {
			theme,
			hyperlinks: true,
			codeFrame: false,
		});
		expect(rows.join("\n")).toContain("\x1b]8;;https://example.com/base:latest\x07");
		expect(cellGrid(rows)[1]!.some(cell => cell.link === "https://example.com/base:latest")).toBe(true);
		const tsUrlRows = renderMarkdown("```ts\nconst url = http://example.com/a/b;\n```", 80, {
			theme,
			hyperlinks: true,
			codeFrame: false,
		});
		expect(tsUrlRows.join("\n")).toContain("\x1b]8;;http://example.com/a/b\x07");
	});
});
