import { describe, expect, it } from "bun:test";
import { cellGrid, plainRows } from "../../src/testing/cells";
import { type MarkdownOptions, renderMarkdown, renderMarkdownFrame } from "../../src/text/markdown";
import { isDirective, lexMarkdown, type Token, walkMarkdownTokens } from "../../src/text/markdown/lexer";
import { diffSections } from "../../src/text/markdown/diff-fence";
import { loadThemeSync } from "../../src/theme";

// ASCII glyphs: the callout bar is `|`, icons are `(i)`, `(*)`, `/!\`, `(x)`, the fold chevron `v`.
const theme = loadThemeSync("dark", { symbolPreset: "ascii" });
const rows = (source: string, width = 40, options: Partial<MarkdownOptions> = {}): string[] =>
	plainRows(renderMarkdown(source, width, { theme, ...options })).map(row => row.trimEnd());

/** Block structure: a rich block as `{ "name title": body }`, any other block as `type: source`. */
function shape(tokens: readonly Token[]): unknown[] {
	return tokens
		.filter(token => token.type !== "space")
		.map(token =>
			isDirective(token)
				? { [token.title ? `${token.name} ${token.title}` : token.name]: shape(token.tokens) }
				: `${token.type}: ${token.raw.trim()}`,
		);
}

describe("directive grammar", () => {
	it("closes flat and Pandoc-style tab groups alike; `::::` closes the inner tab still open", () => {
		const expected = [
			{ tabs: [{ "tab A": ["paragraph: alpha"] }, { "tab B": ["paragraph: beta"] }] },
			"paragraph: after",
		];
		const flat = ":::tabs\n:::tab A\nalpha\n:::\n:::tab B\nbeta\n:::\n:::\nafter";
		const pandoc = "::::tabs\n:::tab A\nalpha\n:::\n:::tab B\nbeta\n::::\nafter";
		expect(shape(lexMarkdown(flat))).toEqual(expected);
		expect(shape(lexMarkdown(pandoc))).toEqual(expected);
		expect(rows(pandoc)).toEqual([" A", "alpha", "", " B", "beta", "", "after"]);
	});

	it("keeps colon lines inside fenced or indented code in the body as code", () => {
		expect(shape(lexMarkdown(":::note\n```md\n:::\n```\n:::\nafter"))).toEqual([
			{ note: ["code: ```md\n:::\n```"] },
			"paragraph: after",
		]);
		expect(shape(lexMarkdown(":::note\n~~~\n::::\n~~~\n    :::\n:::"))).toEqual([
			{ note: ["code: ~~~\n::::\n~~~", "code: :::"] },
		]);
	});

	it("leaves a name outside the vocabulary as text, its closer included", () => {
		expect(shape(lexMarkdown(":::foo Bar\ntext\n:::"))).toEqual(["paragraph: :::foo Bar\ntext\n:::"]);
		expect(rows(":::foo Bar\ntext\n:::")).toEqual([":::foo Bar", "text", ":::"]);
		// Inside a block, the unknown opener's closer stays its own and does not end the block around it.
		expect(shape(lexMarkdown(":::note\n:::foo\nx\n:::\nstill note\n:::"))).toEqual([
			{ note: ["paragraph: :::foo\nx\n:::\nstill note"] },
		]);
	});

	it("lets an opener interrupt a paragraph", () => {
		const source = "Some text\n:::tip\nDo this.\n:::";
		expect(shape(lexMarkdown(source))).toEqual(["paragraph: Some text", { tip: ["paragraph: Do this."] }]);
		expect(rows(source)).toEqual(["Some text", "", "| (*) Tip", "| Do this."]);
	});
});

describe("streaming", () => {
	const stream: MarkdownOptions = { theme, stream: true };
	const frame = (source: string) => {
		const { rows: drawn, stable } = renderMarkdownFrame(source, 40, stream);
		return { rows: plainRows(drawn).map(row => row.trimEnd()), stable };
	};

	it("draws an unclosed block as far as it has arrived and settles it once closed", () => {
		expect(frame("Intro.\n\n:::warning Careful\nFirst line")).toEqual({
			rows: ["Intro.", "", "| /!\\ Careful", "| First line"],
			stable: 2,
		});
		expect(frame("Intro.\n\n:::warning Careful\nFirst line\n:::\nAfter")).toEqual({
			rows: ["Intro.", "", "| /!\\ Careful", "| First line", "", "After"],
			stable: 5,
		});
	});

	it("keeps a closed tab group open while a sibling tab opener may still be arriving", () => {
		expect(frame("Intro.\n\n:::tab A\na\n:::\n\n:").stable).toBe(2);
		expect(frame("Intro.\n\n:::tab A\na\n:::\n\nNext").stable).toBe(5);
		expect(frame("Intro.\n\n:::tab A\na\n:::\n\n:::tab B\nb").rows).toEqual(["Intro.", "", " A", "a", "", " B", "b"]);
	});
});

describe("inline tags", () => {
	const count = (source: string): { tags: number; links: number } => {
		const found = { tags: 0, links: 0 };
		walkMarkdownTokens(lexMarkdown(source), token => {
			if (token.type === "tag") found.tags++;
			if (token.type === "link") found.links++;
		});
		return found;
	};

	it.each([
		["a [INFERENCE] b", { tags: 1, links: 0 }],
		["a [inference] b", { tags: 1, links: 0 }],
		["[INFERENCE](https://example.com)", { tags: 0, links: 1 }],
		["[INFERENCE][ref]\n\n[ref]: https://example.com", { tags: 0, links: 1 }],
		["See [INFERENCE].\n\n[inference]: https://example.com", { tags: 0, links: 1 }],
		["`[INFERENCE]`", { tags: 0, links: 0 }],
		["```\n[INFERENCE]\n```", { tags: 0, links: 0 }],
		["> [!note]\n> Claim [INFERENCE].", { tags: 1, links: 0 }],
	])("%s", (source, expected) => {
		expect(count(source)).toEqual(expected);
	});

	it("draws the tag as a warning-toned badge with its padding counted in the row width", () => {
		const drawn = renderMarkdown("Claim [INFERENCE] here.", 40, { theme });
		expect(plainRows(drawn).map(row => row.trimEnd())).toEqual(["Claim  inference  here."]);
		const cells = cellGrid(drawn)[0]!;
		const warning = cellGrid([theme.fg("warning", "x")])[0]![0]!.fg;
		expect(cells.slice(6, 17).every(cell => cell.inverse && cell.fg === warning)).toBe(true);
		expect(cells[5]!.inverse || cells[17]!.inverse).toBe(false);
	});
});

describe("callouts and folds", () => {
	it("draws a GitHub alert with a title exactly as the directive form", () => {
		const expected = ["| /!\\ Breaking change", "| Old API is gone."];
		expect(rows("> [!warning] Breaking change\n> Old API is gone.")).toEqual(expected);
		expect(rows(":::warning Breaking change\nOld API is gone.\n:::")).toEqual(expected);
	});

	it("resolves aliases and the bracketed title form", () => {
		expect(rows(":::danger\nStop.\n:::")).toEqual(["| (x) Caution", "| Stop."]);
		expect(rows(":::hint[Use this]\nok\n:::")).toEqual(["| (*) Use this", "| ok"]);
	});

	it("keeps `> [!details]` and `> [!tabs]` ordinary quotes", () => {
		expect(lexMarkdown("> [!details]\n> x")[0]!.type).toBe("blockquote");
		expect(lexMarkdown("> [!tabs] T\n> x")[0]!.type).toBe("blockquote");
	});

	it("reads a spanning HTML <details> as the same open fold as `:::details`", () => {
		const html = "<details><summary>More info</summary>\n\nHidden **text**.\n\n- item\n\n</details>\n\nAfter";
		const expected = ["v More info", "  Hidden text.", "", "  - item", "", "After"];
		expect(shape(lexMarkdown(html))).toEqual([
			{ "details More info": ["paragraph: Hidden **text**.", "list: - item"] },
			"paragraph: After",
		]);
		expect(rows(html)).toEqual(expected);
		expect(rows(":::details More info\nHidden **text**.\n\n- item\n:::\n\nAfter")).toEqual(expected);
	});
});

describe("groups", () => {
	it("groups consecutive sibling tabs without a `tabs` wrapper, labelling untitled ones by position", () => {
		const source = ":::tab macOS\nbrew install x\n:::\n\n:::tab Linux\napt install x\n:::\n\nAfter";
		expect(shape(lexMarkdown(source))).toEqual([
			{ tabs: [{ "tab macOS": ["paragraph: brew install x"] }, { "tab Linux": ["paragraph: apt install x"] }] },
			"paragraph: After",
		]);
		expect(rows(source)).toEqual([" macOS", "brew install x", "", " Linux", "apt install x", "", "After"]);
		expect(rows(":::tab\na\n:::\n:::tab\nb\n:::")).toEqual([" Tab 1", "a", "", " Tab 2", "b"]);
	});

	it("joins blocks before the first tab of a `tabs` body to that tab", () => {
		expect(rows(":::tabs\nIntro\n:::tab A\nx\n:::\n:::")).toEqual([" A", "Intro", "", "x"]);
	});

	it("draws columns side by side from 30 cells each, stacked below that", () => {
		const source = ":::columns\n:::column Left\nalpha\n:::\n:::column Right\nbeta\n:::\n:::";
		const wide = rows(source, 62);
		expect(wide).toHaveLength(2);
		expect([wide[0]!.slice(0, 32).trim(), wide[0]!.slice(32).trim()]).toEqual(["Left", "Right"]);
		expect(wide[1]).toBe(`${"alpha".padEnd(32)}beta`);
		expect(rows(source, 61)).toEqual([" Left", "alpha", "", " Right", "beta"]);
	});
});

describe("headings", () => {
	it("draws H3–H6 without `#` marks, each level distinct from the others and from H2 without colors", () => {
		expect(rows("### Section")).toEqual(["Section"]);
		expect(rows("###### Deep")).toEqual(["Deep"]);
		const look = (source: string): string => {
			const cell = cellGrid(renderMarkdown(source, 40, { theme, colorful: false }))[0]![0]!;
			return [cell.bold, cell.italic, cell.faint, cell.underline].join();
		};
		const looks = ["## h", "### h", "#### h", "##### h", "###### h"].map(look);
		expect(new Set(looks).size).toBe(looks.length);
	});
});

describe("steps", () => {
	it("reads status markers (GFM task boxes and `[!]` included) and numbers steps in order", () => {
		const source =
			":::steps\n7. ✓ Reproduced\n8. [x] Fixed\n9. [!] Suite failed\n10. [ ] Bench\n11. Unmarked\n12. ✗ Lint\n:::";
		expect(rows(source)).toEqual([
			"+ 1. Reproduced",
			"+ 2. Fixed",
			"x 3. Suite failed",
			"o 4. Bench",
			"o 5. Unmarked",
			"x 6. Lint",
		]);
	});

	it("hangs continuation rows under the content, a connector in the gutter only toward a next step", () => {
		expect(rows(":::steps\n- ✓ alpha beta gamma\n- ✗ last one\n:::", 12)).toEqual([
			"+ 1. alpha",
			"|    beta",
			"|    gamma",
			"x 2. last",
			"     one",
		]);
	});
});

describe("stats", () => {
	it("splits at the last ` · ` and draws tiles separated by ` | `, wrapping by whole tiles", () => {
		const source =
			":::stats\n- 40 ms → 2 ms · p50 latency\n- 1.2 GB → 300 MB · peak memory\n- 682 · tests passing\n- a · b · c\n:::";
		expect(rows(source, 50)).toEqual([
			"40 ms -> 2 ms (-95%) p50 latency",
			"1.2 GB -> 300 MB peak memory | 682 tests passing",
			"a · b c",
		]);
	});

	it.each([
		["10 → 11.2 · up", "10 -> 11.2 (+12%) up"],
		["5 s -> 4 s · down", "5 s -> 4 s (-20%) down"],
		// Units differ, before is 0, the change rounds to 0: no delta.
		["1.2 GB → 300 MB · units", "1.2 GB -> 300 MB units"],
		["0 ms → 5 ms · zero", "0 ms -> 5 ms zero"],
		["1000 ms → 1004 ms · flat", "1000 ms -> 1004 ms flat"],
	])("%s", (item, expected) => {
		expect(rows(`:::stats\n- ${item}\n:::`, 60)).toEqual([expected]);
	});
});

describe("tree", () => {
	it("connects middle and last children, and draws directories bold", () => {
		const source = ":::tree\n- src/\n  - main.rs: entry point\n  - parse/\n    - block.rs\n- Cargo.toml\n:::";
		expect(rows(source)).toEqual([
			"|-- src/",
			"|   |-- main.rs: entry point",
			"|   `-- parse/",
			"|       `-- block.rs",
			"`-- Cargo.toml",
		]);
		const grid = cellGrid(renderMarkdown(source, 40, { theme }));
		expect([grid[0]![4]!.bold, grid[2]![8]!.bold, grid[3]![12]!.bold, grid[4]![4]!.bold]).toEqual([
			true,
			true,
			false,
			false,
		]);
	});
});

describe("cards", () => {
	const source = ":::cards\n:::card Option A\nFast lookups.\n:::\n:::card Option B\nCompact.\n:::\n:::";
	const box = (title: string, body: string, width: number): string[] => [
		`+- ${title} ${"-".repeat(width - 5 - title.length)}+`,
		`| ${body.padEnd(width - 4)} |`,
		`+${"-".repeat(width - 2)}+`,
	];

	it("draws two boxes per row when each could get 30 cells, sized to the content", () => {
		const a = box("Option A", "Fast lookups.", 20);
		const b = box("Option B", "Compact.", 20);
		expect(rows(source, 62)).toEqual(a.map((row, index) => `${row}  ${b[index]}`));
	});

	it("stacks the boxes when two could not get 30 cells", () => {
		expect(rows(source, 61)).toEqual([
			...box("Option A", "Fast lookups.", 20),
			"",
			...box("Option B", "Compact.", 20),
		]);
	});

	it("gives every box of a group the widest card's width, up to its share of the row", () => {
		const wide = ":::card A\nshort\n:::\n:::card B\nthe widest card of the group\n:::";
		const a = box("A", "short", 32);
		const b = box("B", "the widest card of the group", 32);
		expect(rows(wide, 80)).toEqual(a.map((row, index) => `${row}  ${b[index]}`));
		expect(rows(wide, 62).every(row => row.length <= 62)).toBe(true);
	});
});

describe("file:line chips", () => {
	it.each([
		["see foo.ts:42 now", "see ts\u00a0foo.ts:42 now"],
		["`./a/b.rs:3:7`", "rs\u00a0./a/b.rs:3:7"],
		["(src/x.ts:4-9)", "(ts\u00a0src/x.ts:4-9)"],
		["`view/file/disk.rs:108,234`", "rs\u00a0view/file/disk.rs:108,234"],
		["see a.rs:3-5,9, then", "see rs\u00a0a.rs:3-5,9, then"],
		["Fixed foo.ts:42.", "Fixed ts\u00a0foo.ts:42."],
		["src/cache.custom:2", "[F]\u00a0src/cache.custom:2"],
	])("chips %s", (source, expected) => {
		expect(rows(source, 80)).toEqual([expected]);
	});

	it("draws the Rust glyph from the active preset", () => {
		const location = "crates/term/src/surface/wire.rs:133";
		const render = (symbolPreset: "nerd" | "unicode") =>
			rows(`\`${location}\``, 80, { theme: loadThemeSync("dark", { symbolPreset }) });
		expect(render("nerd")).toEqual([`\u00a0${location}`]);
		expect(render("unicode")).toEqual([`🦀\u00a0${location}`]);
	});

	it.each([
		"Makefile:3",
		"localhost:8080",
		"0.0.0.0:3000",
		"x=foo.ts:42 and foo.ts:42abc and foo.ts:0",
		"`foo.ts:42 extra`",
		"[open foo.ts:1](https://example.com)",
		"https://example.com/src/foo.ts:42",
		"www.example.com/a.ts:3",
		"```\nfoo.ts:42\n```",
	])("leaves %s without a chip", source => {
		expect(rows(source, 80).join("\n")).not.toContain("\u00a0");
	});

	it.each([
		["Commits: `f474651040` (the change)", "Commits: [C]\u00a0f474651040 (the change)"],
		["`cce6fa1`", "[C]\u00a0cce6fa1"],
		[`\`${"3".repeat(39)}a\``, `[C]\u00a0${"3".repeat(39)}a`],
	])("chips commit hash %s", (source, expected) => {
		expect(rows(source, 80)).toEqual([expected]);
	});

	it.each([
		"bare f474651040 in prose",
		"`deadbeef`",
		"`1234567`",
		"`abc12`",
		"`F474651040`",
		`\`${"3".repeat(40)}a\``,
		"[`f474651040`](https://example.com)",
	])("leaves %s without a commit chip", source => {
		expect(rows(source, 80).join("\n")).not.toContain("[C]");
	});

	it("wraps a chip's glyph with the start of its label", () => {
		// At 26 cells the second glyph fits on the first row and its label does not: it used to be left there alone.
		const drawn = renderMarkdown("Chips: src/a.ts:915, src/b.ts:633,", 26, { theme: loadThemeSync("dark") });
		expect(plainRows(drawn).map(row => row.trimEnd())).toEqual([
			"Chips: 🟦\u00a0src/a.ts:915,",
			"🟦\u00a0src/b.ts:633,",
		]);
	});

	it("links a chip to the target the host resolved, and only then", () => {
		const drawn = renderMarkdown("a.ts:1 b.ts:2", 40, {
			theme,
			hyperlinks: true,
			linkTarget: href => (href === "a.ts:1" ? "file:///repo/a.ts" : undefined),
		});
		const links = cellGrid(drawn)[0]!.map(cell => cell.link);
		expect(links[4]).toBe("file:///repo/a.ts");
		expect(links[15]).toBe("");
	});
});

describe("diff fences", () => {
	const paths = (source: string, info = "diff"): (string | undefined)[] =>
		diffSections(source, info).map(section => section.path);

	it("names the file by the info string, then `+++`, then `diff --git`; `/dev/null` falls back to `---`", () => {
		const headers = "diff --git a/x.ts b/git.ts\n--- a/old.ts\n+++ b/new.ts\n@@ -1 +1 @@\n-a\n+b";
		expect(paths(headers, "diff src/info.ts")).toEqual(["src/info.ts"]);
		expect(paths(headers)).toEqual(["new.ts"]);
		expect(paths("diff --git a/x.ts b/git.ts\nnew file mode 100644")).toEqual(["git.ts"]);
		expect(paths("--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a")).toEqual(["gone.ts"]);
		expect(paths("-a\n+b")).toEqual([undefined]);
	});

	it("starts a file section at each `diff --git` and at a `---`/`+++` pair after a hunk", () => {
		const sections = diffSections(
			"--- a/c.ts\n+++ b/c.ts\n@@ -1 +1 @@\n-x\n+y\n--- a/d.ts\n+++ b/d.ts\n@@ -2 +2 @@\n-p\n+q",
			"diff",
		);
		expect(sections.map(section => section.path)).toEqual(["c.ts", "d.ts"]);
		expect(sections[1]!.lines.map(line => line.kind)).toEqual(["header", "header", "hunk", "del", "add"]);
		expect(sections[1]!.lines[2]).toMatchObject({ oldStart: 2, newStart: 2 });
	});

	it("labels the frame with the path and tones added and removed lines", () => {
		const drawn = renderMarkdown("```diff\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n```", 40, {
			theme,
			codeFrame: true,
		});
		expect(plainRows(drawn)[0]!.trimEnd()).toBe(`-- x.ts ${"-".repeat(32)}`);
		const grid = cellGrid(drawn);
		const fg = (key: string): string => cellGrid([theme.fg(key, "x")])[0]![0]!.fg;
		expect([grid[4]![2]!.fg, grid[5]![2]!.fg]).toEqual([fg("error"), fg("success")]);
	});
});
