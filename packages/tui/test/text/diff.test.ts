import { describe, expect, it } from "bun:test";
import { type Cell, cellGrid, describeStyle, isBlankCell } from "@oh-my-pi/pi-tui/testing/cells";
import { hasCorpus, loadCase, stageNative } from "@oh-my-pi/pi-tui/testing/corpus";
import {
	compactDiffText,
	parseCompactDiff,
	parseUnifiedDiff,
	renderDiff,
	renderDiffHunks,
	wrapDiffRow,
} from "@oh-my-pi/pi-tui/text/diff";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

const theme = loadThemeSync("dark");
const strip = (rows: readonly string[]): string[] => rows.map(row => Bun.stripANSI(row));

describe("renderDiff", () => {
	it("draws gutters, blanking a number repeated from the row above", () => {
		const rows = strip(renderDiff("@@ -10,3 +10,3 @@\n 10|a\n-11|b\n+11|c\n 12|d", { theme }));
		expect(rows).toEqual(["@@ -10,3 +10,3 @@", "  10│a", " -11│b", "   +│c", "  12│d"]);
	});

	it("widens the number column past three digits and keeps unnumbered rows bare", () => {
		expect(strip(renderDiff("+1234|x\n 1235|y", { theme }))).toEqual(["+1234│x", " 1235│y"]);
		expect(strip(renderDiff("+x", { theme }))).toEqual(["+x"]);
	});

	it("draws gap rows as a dim ellipsis", () => {
		const rows = renderDiff("-1|a\n\n...\n-9|b", { theme });
		expect(strip(rows)).toEqual(["  -1│a", "…", "…", "  -9│b"]);
		expect(rows[1]).toBe(theme.fg("toolDiffContext", "…"));
	});

	it("colors rows by kind", () => {
		const [removed, added, context] = renderDiff("-1|a\n-2|b\n+1|c\n 3|d", { theme }).filter((_, i) => i !== 1);
		expect(removed).toBe(theme.fg("toolDiffRemoved", "  -1│a"));
		expect(added).toBe(theme.fg("toolDiffAdded", "  +1│c"));
		expect(context).toBe(theme.fg("toolDiffContext", "   3│d"));
	});

	it("marks changed words of a one-for-one replacement in inverse, leaving indentation plain", () => {
		const [removed, added] = renderDiff("-1|  return a > 3;\n+1|  return a >= MAX;", { theme });
		const inverse = (text: string): string => theme.style("inverse", text);
		const dots = "\x1b[2m·\x1b[22m".repeat(2);
		expect(removed).toBe(theme.fg("toolDiffRemoved", `  -1│${dots}return a > ${inverse("3")};`));
		expect(added).toContain(inverse("= MAX"));
		expect(Bun.stripANSI(added!)).toBe("   +│··return a >= MAX;");
	});

	it("keeps the exact spacing of each side when marking a replacement", () => {
		const rows = renderDiff("-1|\tif (ready)\n+1|\tif (ready && staged)", { theme });
		expect(strip(rows)).toEqual(["  -1│ → if (ready)", "   +│ → if (ready && staged)"]);
		expect(rows[1]).toContain(theme.style("inverse", "&& staged"));
		expect(strip(renderDiff("-1|a +  b\n+1|a  + b", { theme }))).toEqual(["  -1│a +  b", "   +│a  + b"]);
	});

	it.each([
		["\tfoo(a)", "    foo(b)", " → foo(a)", "····foo(b)", "a", "b"],
		["let x = 1;", "let  x = 2;", "let x = 1;", "let  x = 2;", "1", "2"],
	])("marks both sides when unchanged tokens shift in %j → %j", (before, after, minus, plus, oldWord, newWord) => {
		const rows = renderDiff(`-1|${before}\n+1|${after}`, { theme });
		expect(strip(rows)).toEqual([`  -1│${minus}`, `   +│${plus}`]);
		expect(rows[0]).toContain(theme.style("inverse", oldWord));
		expect(rows[1]).toContain(theme.style("inverse", newWord));
	});

	it("marks localized edits on long rows and leaves divergent word sequences plain", () => {
		const prefix = "same ".repeat(512);
		const suffix = " tail".repeat(512);
		const local = renderDiff(`-1|${prefix}old${suffix}\n+1|${prefix}new${suffix}`, { theme });
		expect(local[0]).toContain(theme.style("inverse", "old"));
		expect(local[1]).toContain(theme.style("inverse", "new"));

		// Native diffWords treats each CJK ideograph as a token, not the whole row as one word.
		const before = "山".repeat(256);
		const after = "川".repeat(256);
		expect(renderDiff(`-1|${before}\n+1|${after}`, { theme })).toEqual([
			theme.fg("toolDiffRemoved", `  -1│${before}`),
			theme.fg("toolDiffAdded", `   +│${after}`),
		]);
	});

	it("shows changed-row indentation as dim dots and tab arrows", () => {
		const [row] = renderDiff("+1|\t x\ty", { theme });
		expect(row).toBe(theme.fg("toolDiffAdded", "  +1│\x1b[2m → \x1b[22m\x1b[2m·\x1b[22mx   y"));
	});

	it("highlights context runs in the file's language", () => {
		const [row] = renderDiff(" 1|const x = 1;", { theme, path: "a.ts" });
		expect(row).toContain(theme.fg("syntaxKeyword", "const"));
		const [plain] = renderDiff(" 1|const x = 1;", { theme, path: "a.unknownext" });
		expect(plain).toBe(theme.fg("toolDiffContext", "   1│const x = 1;"));
	});

	it("lexes each context run on its own, keeping rows aligned across runs", () => {
		const rows = renderDiff(" 1|/* open\n 2|const a = 1;\n-3|x\n+3|y\n 4|const b = 2;\n…\n 9|let c;", {
			theme,
			path: "a.ts",
		});
		expect(strip(rows)).toEqual([
			"   1│/* open",
			"   2│const a = 1;",
			"  -3│x",
			"   +│y",
			"   4│const b = 2;",
			"…",
			"   9│let c;",
		]);
		// Run 1 is all comment; the comment does not reach run 2 or 3.
		expect(rows[1]).toContain(theme.fg("syntaxComment", "const a = 1;"));
		expect(rows[4]).toContain(theme.fg("syntaxKeyword", "const"));
		expect(rows[6]).toContain(theme.fg("syntaxKeyword", "let"));
	});
});

describe("wrapDiffRow", () => {
	it("hangs continuation rows under the gutter rule", () => {
		const [row] = renderDiff("+12|alpha beta gamma delta", { theme });
		const rows = wrapDiffRow(row!, 16);
		expect(strip(rows)).toEqual([" +12│alpha beta", "    │gamma delta"]);
		for (const wrapped of rows) expect(wrapped.endsWith("\x1b[39m")).toBe(true);
	});

	it("wraps rows without a gutter plainly", () => {
		expect(wrapDiffRow("plain words here", 6)).toEqual(["plain", "words", "here"]);
	});
});

describe("hunks", () => {
	it("parses compact diff text into hunks, splitting at gaps and number jumps", () => {
		expect(parseCompactDiff(" 1|a\n-2|b\n+2|c\n 3|d\n\n 9|anchor only\n…\n-20|x\n+20|y\n-40|z")).toEqual([
			{ oldStart: 1, newStart: 1, lines: [" a", "-b", "+c", " d"] },
			{ oldStart: 20, newStart: 20, lines: ["-x", "+y"] },
			{ oldStart: 40, newStart: 40, lines: ["-z"] },
		]);
	});

	it("parses unified diffs", () => {
		const text = [
			"diff --git a/x b/x",
			"--- a/x",
			"+++ b/x",
			"@@ -1,2 +1,3 @@ fn",
			" keep",
			"-old",
			"+new",
			"+more",
			"\\ No newline at end of file",
			"@@ -10 +11 @@",
			"-z",
		].join("\n");
		expect(parseUnifiedDiff(text)).toEqual([
			{ oldStart: 1, newStart: 1, lines: [" keep", "-old", "+new", "+more"] },
			{ oldStart: 10, newStart: 11, lines: ["-z"] },
		]);
	});

	it("numbers hunks back into compact text and renders them", () => {
		const hunks = [
			{ oldStart: 10, newStart: 12, lines: [" a", "-b", "+c"] },
			{ oldStart: 30, newStart: 32, lines: ["+d"] },
		];
		expect(compactDiffText(hunks)).toBe(" 10|a\n-11|b\n+13|c\n…\n+32|d");
		expect(strip(renderDiffHunks(hunks, 40, { theme }))).toEqual(["  10│a", " -11│b", " +13│c", "…", " +32│d"]);
	});

	it("invalidates renderDiffHunks cache across theme, width, language, and numberWidth changes", () => {
		const hunks = [{ oldStart: 998, newStart: 998, lines: [" const a = 1;", "-const b = 2;", "+const b = 3;"] }];
		const narrow = renderDiffHunks(hunks, 16, { theme, path: "a.ts" });
		const wide = renderDiffHunks(hunks, 80, { theme, path: "a.ts" });
		expect(narrow.length).toBeGreaterThan(wide.length);

		const py = renderDiffHunks(hunks, 80, { theme, path: "a.py" });
		expect(py).toEqual(renderDiff(compactDiffText(hunks), { theme, path: "a.py" }).flatMap(r => wrapDiffRow(r, 80)));
		expect(py).not.toEqual(wide);

		const lightTheme = loadThemeSync("light");
		const light = renderDiffHunks(hunks, 80, { theme: lightTheme, path: "a.ts" });
		expect(light).not.toEqual(wide);
		expect(light).toEqual(
			renderDiff(compactDiffText(hunks), { theme: lightTheme, path: "a.ts" }).flatMap(r => wrapDiffRow(r, 80)),
		);

		// Crossing 3 -> 4 digit gutter widens the shared numberWidth across all hunks.
		const widened = [
			hunks[0]!,
			{ oldStart: 1005, newStart: 1005, lines: [" const c = 4;", "-const d = 5;", "+const d = 6;"] },
		];
		const outWidened = renderDiffHunks(widened, 80, { theme, path: "a.ts" });
		expect(outWidened).toEqual(
			renderDiff(compactDiffText(widened), { theme, path: "a.ts" }).flatMap(r => wrapDiffRow(r, 80)),
		);
		expect(strip(outWidened)[0]).toBe("  998│const a = 1;");
	});

	it("isolates wrapDiffRow cache from caller mutations, supports frozen themes, and matches empty trailing hunks", () => {
		const [row] = renderDiff("+12|alpha beta gamma delta", { theme });
		const first = wrapDiffRow(row!, 16);
		first.pop();
		expect(strip(wrapDiffRow(row!, 16))).toEqual([" +12│alpha beta", "    │gamma delta"]);

		const frozenTheme = Object.freeze({
			name: theme.name,
			dark: theme.dark,
			depth: theme.depth,
			symbols: theme.symbols,
			style: theme.style.bind(theme),
			fg: theme.fg.bind(theme),
			fgResolved: theme.fgResolved.bind(theme),
			bg: theme.bg.bind(theme),
			palette: theme.palette.bind(theme),
			has: theme.has.bind(theme),
			fgSgr: theme.fgSgr.bind(theme),
			hex: theme.hex.bind(theme),
		});
		const withEmptyTail = [
			{ oldStart: 1, newStart: 1, lines: ["-old", "+new"] },
			{ oldStart: 10, newStart: 10, lines: [] },
		];
		expect(renderDiffHunks(withEmptyTail, 40, { theme: frozenTheme, path: "a.ts" })).toEqual(
			renderDiff(compactDiffText(withEmptyTail), { theme: frozenTheme, path: "a.ts" }).flatMap(r =>
				wrapDiffRow(r, 40),
			),
		);
		const embedded = renderDiffHunks([{ oldStart: 1, newStart: 1, lines: ["+a\n+b"] }], 40, { theme });
		const separate = renderDiffHunks([{ oldStart: 1, newStart: 1, lines: ["+a", "+b"] }], 40, { theme });
		expect(embedded).not.toEqual(separate);
	});
});

/** A cell as the comparison sees it: everything but the background (the card paints that). */
function look(cell: Cell | undefined): string {
	if (cell === undefined || isBlankCell({ ...cell, bg: "" })) return "blank";
	return `${JSON.stringify(cell.ch)} ${describeStyle({ ...cell, bg: "" })}`;
}

/** The first cell where two grids differ, as a readable message, or "" when they match. */
function firstLookDiff(expected: readonly Cell[][], actual: readonly Cell[][]): string {
	for (let row = 0; row < expected.length; row++) {
		const want = expected[row]!;
		const got = actual[row] ?? [];
		for (let col = 0; col < Math.max(want.length, got.length); col++) {
			if (look(want[col]) === look(got[col])) continue;
			const text = (cells: readonly Cell[]): string => cells.map(cell => cell.ch).join("");
			return `row ${row} col ${col}: expected ${look(want[col])}, got ${look(got[col])}\n  expected: ${text(want)}\n  actual:   ${text(got)}`;
		}
	}
	return "";
}

async function editCase(name: string) {
	const capture = await loadCase(`tools/edit/${name}.dark`);
	const { args, result } = capture.inputs as {
		args: { path?: string; file_path?: string; previewDiff?: string };
		result?: { details?: { diff?: string } };
	};
	return { capture, path: args.path ?? args.file_path, text: args.previewDiff ?? result?.details?.diff ?? "" };
}

describe.skipIf(!hasCorpus("tools/edit"))("corpus: edit tool diffs", () => {
	for (const name of [
		"call-replace-leading-blank-preview",
		"call-replace-preview-diff",
		"result-create-file",
		"result-hashline-input-header",
		"result-long-diff",
		"result-unicode-tabs-diff",
		"result-update-clean",
		"result-update-clean-partial",
		"result-update-with-diagnostics",
	]) {
		it(name, async () => {
			const { capture, path, text } = await editCase(name);
			const lines = renderDiff(text, { theme, path });
			for (const width of capture.widths) {
				const mine = cellGrid(lines.flatMap(line => wrapDiffRow(line, width - 2)));
				const plain = (cells: readonly Cell[]): string =>
					cells
						.map(cell => cell.ch)
						.join("")
						.trimEnd();
				let shown = 0;
				for (const stage of capture.stages) {
					const rows = stage.rows[String(width)];
					if (!Array.isArray(rows)) continue;
					const inner = cellGrid(rows).map(row => row.slice(1, width - 1));
					const at = inner.findIndex(row => plain(row) === plain(mine[0]!));
					if (at < 0) continue;
					shown++;
					const diff = firstLookDiff(inner.slice(at, at + mine.length), mine);
					expect(diff === "" ? "" : `${stage.label} w${width}: ${diff}`).toBe("");
				}
				expect(shown).toBeGreaterThan(0);
			}
		});
	}

	it("parses the cards' diff text into the hunks their native diff nodes carry", async () => {
		for (const name of [
			"call-replace-leading-blank-preview",
			"call-replace-long-preview-diff",
			"call-replace-preview-diff",
			"result-long-diff",
			"result-unicode-tabs-diff",
			"result-update-clean",
		]) {
			const { capture, text } = await editCase(name);
			const diffNodes: unknown[] = [];
			const visit = (node: unknown): void => {
				if (node === null || typeof node !== "object") return;
				const { k, p, c } = node as { k?: string; p?: { hunks?: unknown }; c?: unknown[] };
				if (k === "diff") diffNodes.push(p?.hunks);
				for (const child of c ?? []) visit(child);
			};
			for (let i = 0; i < capture.stages.length; i++) visit(stageNative(capture, i));
			expect(diffNodes.length).toBeGreaterThan(0);
			expect(parseCompactDiff(text)).toEqual(diffNodes.at(-1) as never);
		}
	});
});
