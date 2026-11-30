import { describe, expect, test } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, releasePaintCache, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { sliceCells, sliceColumns, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { buildDiffDocument, DiffPaneModel as DiffPane, GitDiffPane } from "../src/ui/apps/git";
import { wrapDiffLine } from "../src/ui/apps/git/diff-wrap";

const env = staticEnvironment(loadThemeSync("dark"));

function render(pane: DiffPane, width: number, height: number): readonly string[] {
	return createRoot(dispose => {
		try {
			const [node] = resolveChildren(GitDiffPane({ model: pane }))();
			if (!node) throw new Error("GitDiffPane did not render a node");
			try {
				return paintNode(env, node, width, height).rows;
			} finally {
				releasePaintCache(node);
			}
		} finally {
			dispose();
		}
	});
}

const LONG_LINE = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november";
const SHORT_LINE = "one two three";

/** Body columns of one rendered row: the minimap and its separator column are dropped. */
function body(line: string, width: number): string {
	return sliceCells(line, 0, width - 2).text;
}

/** Split rendering as per-row `{ oldGutter, oldBody, newGutter, newBody }` fields. */
function splitSides(pane: DiffPane, width: number, height = 40) {
	const gutter = pane.doc?.gutterWidth ?? 3;
	return render(pane, width, height)
		.map(line => Bun.stripANSI(body(line, width)).split("│"))
		.map(([left = "", right = ""]) => ({
			oldGutter: left.slice(0, gutter).trim(),
			oldBody: left.slice(gutter + 1).trim(),
			newGutter: right.slice(0, gutter).trim(),
			newBody: right.slice(gutter + 1).trim(),
		}));
}

/** The rows `wrapDiffLine` cuts `text` into at `width`. */
function wrapped(text: string, width: number): string[] {
	return wrapDiffLine(text, width).map(span => sliceColumns(text, span.start, span.end));
}

function words(rows: string[]): string[] {
	return rows.flatMap(row => row.split(/\s+/)).filter(word => word.length > 0);
}

describe("wrapDiffLine", () => {
	test.each([
		[
			"moves a token that fits a row whole",
			"const x = 1; return buildDiffDocumentFromSourceText(a)",
			42,
			["const x = 1; return", "buildDiffDocumentFromSourceText(a)"],
		],
		["keeps a word ending at the exact margin", "abcd efghi jklm nopqr", 10, ["abcd efghi", "jklm nopqr"]],
		["moves an indented word whole when it fits an empty row", "    abcdefg", 10, ["    ", "abcdefg"]],
		[
			"keeps leading indentation on the first row only",
			"      first second third",
			14,
			["      first", "second third"],
		],
		[
			"hard-breaks only a token wider than a row",
			`x ${"a".repeat(25)}`,
			10,
			["x", "a".repeat(10), "a".repeat(10), "a".repeat(5)],
		],
	])("%s", (_, text, width, expected) => {
		expect(wrapped(text, width)).toEqual(expected);
	});

	test("never splits a word, contraction, decimal or sigil token", () => {
		const line = `${"word ".repeat(7)}don't 3.14159 $var #123 %d 1,000 10:30 ${"tail ".repeat(5)}`.trimEnd();
		for (let width = 24; width <= 48; width += 3) expect(words(wrapped(line, width))).toEqual(line.split(" "));
	});

	test("breaks after separators so a long path fills the row", () => {
		const line = `${"prefix ".repeat(16)}see \`alpha/bravo/charlie/delta/echo/foxtrot/golf/hotel\` and then some trailing prose.`;
		const rows = wrapped(line, 140);
		for (const row of rows.slice(0, -1)) expect(140 - visibleWidth(row)).toBeLessThanOrEqual(6);
		expect(rows.join("").replace(/\s+/g, "")).toBe(line.replace(/\s+/g, ""));
	});

	test("keeps wide and combining clusters whole and within the width", () => {
		const line = `${"word ".repeat(9)}한글 e\u0301 🚀 tail ${"wide 텍스트 ".repeat(5)}`;
		for (const width of [17, 26, 41, 65]) {
			const rows = wrapped(line, width);
			for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			for (const row of rows.slice(1)) expect(row.startsWith("\u0301")).toBe(false);
			expect(rows.join("").replace(/\s+/g, "")).toBe(line.replace(/\s+/g, ""));
		}
	});
});

describe("git diff pane word wrap", () => {
	test("wraps split sides independently and numbers only each side's first row", () => {
		// Regression: the side that wraps to fewer rows has no window on its
		// partner's extra rows; it must render blank, not repeat its line number.
		const pane = new DiffPane();
		pane.mode = "split";
		pane.setDocument(buildDiffDocument(`${LONG_LINE}\n`, `${SHORT_LINE}\n`, "words.txt"), "ready");
		pane.wrap = true;
		const sides = splitSides(pane, 120);
		const old = sides.filter(row => row.oldBody.length > 0);
		const next = sides.filter(row => row.newBody.length > 0);
		expect(words(old.map(row => row.oldBody))).toEqual(LONG_LINE.split(" "));
		expect(old.map(row => row.oldGutter)).toEqual(["1", ""]);
		expect(old.map(row => row.newGutter)).toEqual(["1", ""]);
		expect(next.map(row => row.newBody)).toEqual([SHORT_LINE]);
	});

	test("leaves the unwrapped view as a single panned row per line", () => {
		const pane = new DiffPane();
		pane.mode = "file";
		pane.setDocument(buildDiffDocument("", `${LONG_LINE}\n`, "words.txt"), "ready");
		pane.wrap = false;
		expect(pane.layout(40)).toHaveLength(1);
	});
});
