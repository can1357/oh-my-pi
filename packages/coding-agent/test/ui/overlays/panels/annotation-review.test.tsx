/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import { cellGrid, plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import type {
	ReviewDiffFile,
	TextReviewSource,
} from "../../../../src/extensibility/custom-commands/bundled/annotate/annotation-types";
import { AnnotationReview } from "../../../../src/ui/overlays/panels/annotation-review";
import {
	type AnnotationReviewInput,
	AnnotationReviewModel,
} from "../../../../src/ui/overlays/panels/annotation-review-model";

function diffFile(
	path: string,
	hunk: string,
	rows: ReviewDiffFile["rows"],
	extra: Partial<ReviewDiffFile> = {},
): ReviewDiffFile {
	return {
		path,
		oldPath: path,
		newPath: path,
		occurrence: 1,
		rawDiff: [`diff --git a/${path} b/${path}`, hunk, ...rows.map(r => r.raw)].join("\n"),
		rows: [{ kind: "hunk", raw: `${hunk} function body()`, hunkHeader: hunk }, ...rows],
		linesAdded: rows.filter(r => r.kind === "added").length,
		linesRemoved: rows.filter(r => r.kind === "removed").length,
		isBinary: false,
		...extra,
	};
}
const TEXT: TextReviewSource = {
	id: "t",
	kind: "message",
	label: "Reply\tto user",
	text: `one\ntwo\t tabs\n${"long ".repeat(40)}\n\nlast 中文`,
};

function mountReview(input: AnnotationReviewInput, initialColumns: number) {
	const { theme } = corpusEnvironment("dark");
	const rows = 24;
	let columns = initialColumns;
	const model = new AnnotationReviewModel(input, { onComplete() {} }, { theme, size: () => ({ columns, rows }) });
	const terminal = createTestTerminal(() => ({ layer: <AnnotationReview model={model} /> }), {
		columns,
		rows,
		theme: theme(),
	});
	terminal.focus(terminal.surface.layer()[0]!);
	return {
		model,
		terminal,
		theme: theme(),
		resize(width: number) {
			columns = width;
			terminal.resize(width, rows);
		},
		addNote(text: string) {
			terminal.press("a");
			terminal.paste(text);
			terminal.press("enter");
		},
	};
}

it("restores notes to their own file when the draft numbered the files differently", () => {
	const row = { kind: "added", raw: "+x", content: "x", newLine: 1, hunkHeader: "@@ -0,0 +1 @@" } as const;
	const files = ["log", "value.ts"].map(path => diffFile(path, row.hunkHeader, [row]));
	const { model } = mountReview({ kind: "diff", mode: "Uncommitted changes", files }, 120);
	const note = (path: string, fileIndex: number) => ({
		fileIndex,
		sourceIndex: -1,
		annotation: { scope: "file", path, occurrence: 1, note: path } as const,
	});
	// The saved patch was split into one more file, `x`, between the two.
	model.restoreDraft({
		kind: "diff",
		annotations: [note("log", 0), note("x", 1), note("value.ts", 2)],
		editor: { fileIndex: 2, sourceIndex: -1, scope: "file", editingAnnotationIndex: 2, text: "edited" },
	});

	expect(model.notes).toEqual([note("log", 0), note("value.ts", 1)]);
	expect([model.fileIndex, model.editingIndex, model.draft.text]).toEqual([1, 1, "edited"]);
});

const foreground = (rows: readonly string[], text: string) => cellFor(rows, text)?.cell.fg;

function cellFor(rows: readonly string[], text: string) {
	const grid = cellGrid(rows);
	for (const [rowIndex, row] of grid.entries()) {
		const index = row.findIndex(
			(_, i) =>
				row
					.slice(i, i + text.length)
					.map(cell => cell.ch)
					.join("") === text,
		);
		if (index !== -1) return { row, rowIndex, cell: row[index]! };
	}
	return undefined;
}

it("colors a wrapped code line and keeps its exact source quote after resize", () => {
	const quote = `\tconst wrappedValue = "${"wide ".repeat(20)}";`;
	const source = { id: "wrapped", label: "wrapped", text: `first\n${quote}\nlast` };
	const code = mountReview({ kind: "text", source: { ...source, kind: "code", language: "typescript" } }, 36);
	const prose = mountReview({ kind: "text", source: { ...source, kind: "message" } }, 36);
	try {
		expect(plainRows(code.terminal.rows()).filter(row => row.includes("wide wide")).length).toBeGreaterThan(1);
		const keyword = foreground([code.theme.fg("syntaxKeyword", "const")], "const");
		expect(foreground(code.terminal.rows(), "const")).toBe(keyword);
		const proseColor = foreground(prose.terminal.rows(), "const");
		expect(proseColor).toBeDefined();
		expect(proseColor).not.toBe(keyword);
		code.terminal.press("down");
		code.resize(100);
		code.addNote("text note");
		expect(code.model.getTextAnnotations()).toEqual([{ scope: "line", line: 2, quote, note: "text note" }]);
	} finally {
		prose.terminal.dispose();
		code.terminal.dispose();
	}
});

it("keeps syntax colors and diff tint on wrapped, selected patch lines and preserves anchors", () => {
	const path = "src/value.ts";
	const hunkHeader = "@@ -40,2 +40,2 @@";
	const removed = `/* old comment starts ${"removed wrap ".repeat(8)}removedWrapEnd */`;
	const added = `const newValue = makeValue("${"added wrap ".repeat(6)}addedWrapEnd");`;
	const file = diffFile(path, hunkHeader, [
		{ kind: "removed", raw: `-${removed}`, content: removed, oldLine: 40, hunkHeader },
		{ kind: "added", raw: `+${added}`, content: added, newLine: 40, hunkHeader },
		{
			kind: "context",
			raw: " const contextValue = 0;",
			content: "const contextValue = 0;",
			oldLine: 41,
			newLine: 41,
			hunkHeader,
		},
	]);
	const review = mountReview({ kind: "diff", files: [file], mode: "Reviewing changes" }, 76);
	try {
		const initialRows = review.terminal.rows();
		const oldStart = cellFor(initialRows, "old comment")!;
		const oldEnd = cellFor(initialRows, "removedWrapEnd")!;
		const addedStart = cellFor(initialRows, "const newValue")!;
		const addedEnd = cellFor(initialRows, "addedWrapEnd")!;
		const context = cellFor(initialRows, "contextValue")!;
		const selectedBg = cellGrid([review.theme.bg("selectedBg", "x")])[0]![0]!.bg;

		const keyword = foreground([review.theme.fg("syntaxKeyword", "const")], "const")!;
		const comment = foreground([review.theme.fg("syntaxComment", "x")], "x")!;
		const string = foreground([review.theme.fg("syntaxString", "x")], "x")!;
		expect(oldStart.cell.fg).toBe(comment);
		expect(addedStart.cell.fg).toBe(keyword);
		for (const [start, end, fg] of [
			[oldStart, oldEnd, comment],
			[addedStart, addedEnd, string],
		] as const) {
			expect(end.rowIndex).toBeGreaterThan(start.rowIndex);
			expect(start.cell.bg).not.toBe("");
			expect(end.cell).toMatchObject({ bg: start.cell.bg, fg });
		}
		expect(oldStart.cell.bg).not.toBe(addedStart.cell.bg);
		expect(context.cell.bg).toBe("");

		review.terminal.press("enter");
		review.terminal.press("down");
		const selectedRows = review.terminal.rows();
		const selectedAdded = cellFor(selectedRows, "const newValue")!;
		const selectedAddedEnd = cellFor(selectedRows, "addedWrapEnd")!;
		expect(selectedAdded.row.some(cell => cell.ch === review.theme.symbols.symbol("nav.cursor"))).toBe(true);
		expect(selectedAdded.cell.bg).not.toBe("");
		expect(selectedAdded.cell.bg).not.toBe(selectedBg);
		expect(selectedAdded.cell.bg).not.toBe(oldStart.cell.bg);
		expect(selectedAdded.cell.fg).toBe(keyword);
		expect(selectedAddedEnd.cell).toMatchObject({ bg: selectedAdded.cell.bg, fg: string });

		review.terminal.press("up");
		review.addNote("old-side note");
		review.resize(100);
		review.terminal.press("down");
		review.addNote("new-side note");
		const anchor = { scope: "line" as const, path, oldPath: path, newPath: path, hunkHeader, occurrence: 1 };
		expect(review.model.getAnnotations()).toEqual([
			{ ...anchor, rawLine: `-${removed}`, oldLine: 40, note: "old-side note" },
			{ ...anchor, rawLine: `+${added}`, newLine: 40, note: "new-side note" },
		]);
	} finally {
		review.terminal.dispose();
	}
});

it("requires a second Enter press, not a key release, to discard notes", () => {
	const { model, terminal, addNote } = mountReview({ kind: "text", source: TEXT }, 100);
	try {
		addNote("keep this note");
		terminal.press("tab");
		terminal.press("down");
		terminal.press("enter");
		expect(model.discardArmed).toBe(true);
		terminal.press("enter", { kind: "release" });
		expect(model.getTextAnnotations().map(note => note.note)).toEqual(["keep this note"]);
		expect(model.finished).toBe(false);
		terminal.press("enter");
		expect(model.finished).toBe(true);
		expect(model.getTextAnnotations()).toEqual([]);
	} finally {
		terminal.dispose();
	}
});
