/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it } from "bun:test";
import { createSurface, type JSXNode } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { BLANK_LINE_ROW, DECORATIVE_ROW, trimmedEndCol, wrapWithSelection } from "@oh-my-pi/pi-tui/term/selection";
import { plainTranscriptText, transcriptLine } from "@oh-my-pi/pi-tui/term/transcript-cells";
import { TranscriptDocument } from "@oh-my-pi/pi-tui/term/transcript-document";
import { TranscriptPointer } from "@oh-my-pi/pi-tui/term/transcript-pointer";
import { createTestTerminal, type TestTerminal, type TestTerminalOptions } from "@oh-my-pi/pi-tui/testing/terminal";
import { SgrState, tokens } from "@oh-my-pi/pi-tui/text/ansi";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/index";
import { trimTrailingAsciiSpaces, wrapWithBreaks } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { PLAIN_THEME } from "../../src/theme/plain";

const STYLED_THEME: Theme = {
	...PLAIN_THEME,
	name: "styled-test",
	style(styleTokens, text) {
		if (!styleTokens) return text;
		const parts = styleTokens.split(" ");
		if (parts.includes("hide")) return "";
		let out = text;
		if (parts.includes("underline")) out = `\x1b[4m${out}\x1b[24m`;
		if (parts.includes("strike")) out = `\x1b[9m${out}\x1b[29m`;
		if (parts.includes("inverse")) out = `\x1b[7m${out}\x1b[27m`;
		return out;
	},
	fg(_color, text) {
		return `\x1b[36m${text}\x1b[39m`;
	},
};

let term: TestTerminal | undefined;
let copied: string[] = [];

function mountMain(main: () => JSXNode, options: TestTerminalOptions = {}): TestTerminal {
	term?.dispose();
	term = undefined;
	copied = [];
	term = createTestTerminal(
		() => ({
			main: main(),
			dock: <rows lines={["draft"]} />,
		}),
		{
			columns: 60,
			rows: 24,
			screen: () => "fullscreen",
			scrollbar: () => false,
			copySelection: text => copied.push(text),
			...options,
		},
	);
	return term;
}

function mouse(
	action: MouseEvent["action"],
	row: number,
	col: number,
	button: MouseEvent["button"] = "left",
	mods: MouseEvent["mods"] = [],
): void {
	term!.mouse({ action, row, col, button, mods });
}

function click(row: number, col: number): void {
	mouse("press", row, col);
	mouse("release", row, col);
}

/** Extract only the text currently rendered in inverse video (`\x1b[7m ... \x1b[27m`) on a painted row. */
function inverseText(row: string): string {
	let inInverse = false;
	let out = "";
	for (const token of tokens(row)) {
		if (token.escape) {
			if (token.text === "\x1b[7m") inInverse = true;
			else if (token.text === "\x1b[27m" || token.text === "\x1b[0m") inInverse = false;
			continue;
		}
		if (inInverse) out += token.text;
	}
	return out;
}

/** Find the terminal cell column where `needle` starts on `row`. */
function colOf(row: string, needle: string): number {
	const line = transcriptLine(row);
	const index = line.text.indexOf(needle);
	if (index < 0) throw new Error(`"${needle}" not found in "${line.text}"`);
	const cell = line.cells.find(c => c.start === index);
	if (!cell) throw new Error(`no cell at offset ${index} in "${line.text}"`);
	return cell.col;
}

/** Find the last terminal cell column belonging to `needle` on `row`. */
function lastColOf(row: string, needle: string): number {
	const line = transcriptLine(row);
	const index = line.text.indexOf(needle);
	if (index < 0) throw new Error(`"${needle}" not found in "${line.text}"`);
	const end = index + needle.length;
	const cell = line.cells.findLast(c => c.start < end);
	if (!cell) throw new Error(`no cell before offset ${end} in "${line.text}"`);
	return cell.col;
}

afterEach(() => {
	term?.dispose();
	term = undefined;
});

const URL = "https://km.sankuai.com/collabpage/2804645120";
const TABLE_MD = [
	"| Name | Link | Note |",
	"| --- | --- | --- |",
	`| Doc | ${URL} | 中文超长说明会自动折行到下一行继续显示 |`,
	"| Ref | English words wrap across lines cleanly | ok |",
].join("\n");

describe("fullscreen logical selection and table cell awareness", () => {
	it("locks single-cell drag on a wrapped URL without touching borders or adjacent columns and copies without newlines", () => {
		mountMain(() => <md text={TABLE_MD} />, { columns: 68, rows: 16 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const urlTop = plain.findIndex(line => line.includes("https://"));
		const urlBot = plain.findIndex((line, i) => i > urlTop && line.includes("2804645120"));
		expect(urlTop).toBeGreaterThanOrEqual(0);
		expect(urlBot).toBeGreaterThan(urlTop);

		const startCol = colOf(rows[urlTop]!, "https://");
		const endCol = lastColOf(rows[urlBot]!, "2804645120");

		mouse("press", urlTop, startCol);
		mouse("drag", urlBot, endCol);

		const highlighted = term!.rows();
		let combinedInv = "";
		for (let r = urlTop; r <= urlBot; r++) {
			const inv = inverseText(highlighted[r]!);
			expect(inv).not.toContain("│");
			expect(inv).not.toContain("Doc");
			expect(inv).not.toContain("中文");
			combinedInv += inv;
		}
		expect(combinedInv).toBe(URL);

		// Even dragging slightly onto the vertical border beside the cell stays locked inside the cell.
		mouse("drag", urlBot, endCol + 2);
		let lockedInv = "";
		for (let r = urlTop; r <= urlBot; r++) lockedInv += inverseText(term!.rows()[r]!);
		expect(lockedInv).toBe(URL);

		mouse("release", urlBot, endCol);
		expect(copied).toEqual([URL]);
	});

	it("restores CJK (`none`) and English (`space`) soft wraps inside single table cells", () => {
		mountMain(() => <md text={TABLE_MD} />, { columns: 56, rows: 16 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);

		// CJK cell on the first body row (wraps without inserting spaces or newlines).
		const cjkTop = plain.findIndex(line => line.includes("中文超长"));
		const cjkBot = plain.findIndex((line, i) => i > cjkTop && line.includes("显示"));
		expect(cjkTop).toBeGreaterThanOrEqual(0);
		expect(cjkBot).toBeGreaterThan(cjkTop);
		mouse("press", cjkTop, colOf(rows[cjkTop]!, "中文"));
		mouse("drag", cjkBot, lastColOf(rows[cjkBot]!, "显示"));
		mouse("release", cjkBot, lastColOf(rows[cjkBot]!, "显示"));
		expect(copied.at(-1)).toBe("中文超长说明会自动折行到下一行继续显示");

		// English cell on the second body row (wraps on spaces and restores single spaces).
		const enTop = plain.findIndex(line => line.includes("English"));
		const enBot = plain.findIndex((line, i) => i >= enTop && line.includes("cleanly"));
		expect(enTop).toBeGreaterThanOrEqual(0);
		expect(enBot).toBeGreaterThan(enTop);
		mouse("press", enTop, colOf(rows[enTop]!, "English"));
		mouse("drag", enBot, lastColOf(rows[enBot]!, "cleanly"));
		mouse("release", enBot, lastColOf(rows[enBot]!, "cleanly"));
		expect(copied.at(-1)).toBe("English words wrap across lines cleanly");
	});

	it("highlights only cell interiors and copies clean TSV with zero box-drawing borders across multi-row table drags", () => {
		mountMain(() => <md text={TABLE_MD} />, { columns: 56, rows: 16 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const headerRow = plain.findIndex(line => line.includes("Name") && line.includes("Link"));
		const lastDataRow = plain.findIndex(line => line.includes("cleanly"));
		expect(headerRow).toBeGreaterThan(0);
		expect(lastDataRow).toBeGreaterThan(headerRow);

		mouse("press", headerRow, colOf(rows[headerRow]!, "Name"));
		mouse("drag", lastDataRow, lastColOf(rows[lastDataRow]!, "cleanly"));
		// Drag into the final column of the last logical row.
		const refRow = plain.findIndex(line => line.includes("Ref") && line.includes("ok"));
		mouse("drag", refRow, lastColOf(rows[refRow]!, "ok"));

		const highlighted = term!.rows();
		for (let r = headerRow; r <= lastDataRow; r++) {
			const inv = inverseText(highlighted[r]!);
			expect(inv).not.toMatch(/[│─┌┐└┘├┤┬┴┼]/);
			if (plain[r]!.startsWith("├")) expect(inv).toBe("");
		}

		mouse("release", refRow, lastColOf(rows[refRow]!, "ok"));
		expect(copied).toEqual([
			[
				"Name\tLink\tNote",
				`Doc\t${URL}\t中文超长说明会自动折行到下一行继续显示`,
				"Ref\tEnglish words wrap across lines cleanly\tok",
			].join("\n"),
		]);
	});

	it("double-clicks a wrapped URL in both table cells and prose to select and copy the complete URL", () => {
		const md = [`Check ${URL} right here.`, "", TABLE_MD].join("\n");
		mountMain(() => <md text={md} />, { columns: 32, rows: 26 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);

		// 1. Prose URL wrapped across two rows (`https://km.sankuai.com/collabpag` + `e/2804645120`):
		const proseTop = plain.findIndex(line => line.includes("https://km.sankuai.com/collabpag"));
		const proseBot = plain.findIndex((line, i) => i > proseTop && line.includes("e/2804645120"));
		expect(proseTop).toBeGreaterThanOrEqual(0);
		expect(proseBot).toBeGreaterThan(proseTop);
		const proseTailCol = colOf(rows[proseBot]!, "e/2804645120");
		click(proseBot, proseTailCol);
		click(proseBot, proseTailCol);
		expect(copied.at(-1)).toBe(URL);

		// 2. Table cell URL wrapped across multiple rows: double-click on first piece and on final piece.
		term!.tick(600);
		const tableTop = plain.findIndex((line, i) => i > proseBot && line.includes("https://"));
		const tableBot = plain.findIndex((line, i) => i > tableTop && line.includes("5120"));
		expect(tableTop).toBeGreaterThan(proseBot);
		expect(tableBot).toBeGreaterThan(tableTop);
		const firstHalfCol = colOf(rows[tableTop]!, "https");
		click(tableTop, firstHalfCol);
		click(tableTop, firstHalfCol);
		expect(copied.at(-1)).toBe(URL);

		term!.tick(600);
		const secondHalfCol = colOf(rows[tableBot]!, "5120");
		click(tableBot, secondHalfCol);
		click(tableBot, secondHalfCol);
		expect(copied.at(-1)).toBe(URL);
	});

	it("triple-clicks a table cell to select only that cell and triple-clicks prose to select the full logical paragraph", () => {
		const para = "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda.";
		const md = [para, "", TABLE_MD].join("\n");
		mountMain(() => <md text={md} />, { columns: 44, rows: 20 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);

		// Triple-click prose paragraph.
		const paraCol = colOf(rows[0]!, "beta");
		click(0, paraCol);
		click(0, paraCol);
		click(0, paraCol);
		expect(copied.at(-1)).toBe(para);

		// Triple-click table cell containing the wrapped URL.
		term!.tick(600);
		const tableTop = plain.findIndex(line => line.includes("https://"));
		const cellCol = colOf(rows[tableTop]!, "https://");
		click(tableTop, cellCol);
		click(tableTop, cellCol);
		click(tableTop, cellCol);
		expect(copied.at(-1)).toBe(URL);
		expect(inverseText(term!.rows()[tableTop]!)).not.toContain("Doc");
		expect(inverseText(term!.rows()[tableTop]!)).not.toContain("│");
	});

	it("restores soft wraps and preserves real newlines, indentation, and paragraph gaps while excluding quote rails and card borders", () => {
		const md = [
			"First paragraph with English words and 中文混排内容 that wraps cleanly.",
			"",
			"Second paragraph after blank line.",
			"",
			"- List item with a long description that wraps onto the next visual line",
			"- Second list item",
			"",
			"> Quoted paragraph that wraps across two visual lines without copying the rail",
			">",
			"> Second quoted paragraph",
			"",
			"```ts",
			"function demo() {",
			'  const link = "https://km.sankuai.com/collabpage/2804645120";',
			"",
			"  return link;",
			"}",
			"```",
		].join("\n");
		mountMain(() => <md text={md} />, { columns: 38, rows: 32 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);

		// Paragraphs + blank line.
		const p2Row = plain.findIndex(line => line.includes("blank line."));
		mouse("press", 0, 0);
		mouse("release", p2Row, lastColOf(rows[p2Row]!, "blank line."));
		expect(copied.at(-1)).toBe(
			"First paragraph with English words and 中文混排内容 that wraps cleanly.\n\nSecond paragraph after blank line.",
		);

		// List items: hanging indent excluded, soft wrap restored, new list item on new line.
		const listStart = plain.findIndex(line => line.includes("- List item"));
		const listEnd = plain.findIndex(line => line.includes("- Second list item"));
		mouse("press", listStart, colOf(rows[listStart]!, "- List"));
		mouse("release", listEnd, lastColOf(rows[listEnd]!, "item"));
		expect(copied.at(-1)).toBe(
			"- List item with a long description that wraps onto the next visual line\n- Second list item",
		);

		// Blockquote: quote rail `▏` excluded, blank line preserved.
		const quoteStart = plain.findIndex(line => line.includes("Quoted paragraph"));
		const quoteEnd = plain.findIndex(line => line.includes("Second quoted paragraph"));
		mouse("press", quoteStart, 0);
		mouse("drag", quoteEnd, lastColOf(rows[quoteEnd]!, "paragraph"));
		for (let r = quoteStart; r <= quoteEnd; r++) expect(inverseText(term!.rows()[r]!)).not.toContain("▏");
		mouse("release", quoteEnd, lastColOf(rows[quoteEnd]!, "paragraph"));
		expect(copied.at(-1)).toBe(
			"Quoted paragraph that wraps across two visual lines without copying the rail\n\nSecond quoted paragraph",
		);

		// Code block: preserves 2-space indentation, blank line, and unwraps long line cleanly.
		const codeStart = plain.findIndex(line => line.includes("function demo()"));
		const codeEnd = plain.findIndex((line, i) => i > codeStart && line.trim() === "}");
		mouse("press", codeStart, colOf(rows[codeStart]!, "function"));
		mouse("release", codeEnd, lastColOf(rows[codeEnd]!, "}"));
		expect(copied.at(-1)).toBe(
			'function demo() {\n  const link = "https://km.sankuai.com/collabpage/2804645120";\n\n  return link;\n}',
		);
	});

	it("excludes borders and line-number gutters in cards, tools, and numbered code blocks", () => {
		mountMain(
			() => (
				<col>
					<card head="Panel">
						<text>{"A wrapped card sentence with https://km.sankuai.com/collabpage/2804645120 inside."}</text>
					</card>
					<tool frame="card" name="bash" status="done" title="bash">
						<code
							numbers
							wrap
							lang="ts"
							text={"const a = 1;\n  const b = 'https://km.sankuai.com/collabpage/2804645120';"}
						/>
					</tool>
				</col>
			),
			{ columns: 42, rows: 20 },
		);
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);

		// Card body drag from border column 0 to right border: excludes `│` and joins soft wraps cleanly.
		const cardStart = plain.findIndex(line => line.includes("A wrapped card"));
		const cardEnd = plain.findIndex(line => line.includes("inside."));
		mouse("press", cardStart, 0);
		mouse("drag", cardEnd, 41);
		for (let r = cardStart; r <= cardEnd; r++) expect(inverseText(term!.rows()[r]!)).not.toContain("│");
		mouse("release", cardEnd, 41);
		expect(copied.at(-1)).toBe("A wrapped card sentence with https://km.sankuai.com/collabpage/2804645120 inside.");

		// Numbered wrapped code inside a card tool: excludes card borders and line-number gutter, keeps code indentation.
		const codeStart = plain.findIndex(line => line.includes("const a = 1;"));
		const codeEnd = plain.findIndex(line => line.includes("';"));
		mouse("press", codeStart, 0);
		mouse("release", codeEnd, 41);
		expect(copied.at(-1)).toBe("const a = 1;\n  const b = 'https://km.sankuai.com/collabpage/2804645120';");
	});

	it("handles wide characters, ZWJ emojis, OSC 8 hyperlinks, and per-size paint cache roundtrips on resize", () => {
		const md = `| 项 | 值 |\n| --- | --- |\n| 👩‍💻测试 | [${URL}](${URL}) |`;
		mountMain(() => <md text={md} />, { columns: 36, rows: 14, capabilities: { hyperlinks: true } });
		expect(term!.rows().some(row => row.includes("\x1b]8;;"))).toBe(true);
		const selectCellUrl = (): string => {
			const rows = term!.rows();
			const plain = rows.map(plainTranscriptText);
			const top = plain.findIndex(line => line.includes("https://"));
			const bot = plain.findLastIndex(line => line.includes("2804645120"));
			mouse("press", top, colOf(rows[top]!, "https://"));
			mouse("release", bot, lastColOf(rows[bot]!, "2804645120"));
			return copied.at(-1)!;
		};
		expect(selectCellUrl()).toBe(URL);

		// Resize wider (URL fits on one line), then back to narrow (cache hit at original width).
		term!.resize(80, 14);
		expect(selectCellUrl()).toBe(URL);
		term!.resize(36, 14);
		expect(selectCellUrl()).toBe(URL);

		// Verify paintNode per-size cache returns the same cached Block with selection metadata.
		const env = staticEnvironment(PLAIN_THEME);
		const surface = createSurface(() => ({ main: <md text={md} /> }));
		const node = surface.main()[0]!;
		const narrow1 = paintNode(env, node, 36);
		const wide = paintNode(env, node, 80);
		const narrow2 = paintNode(env, node, 36);
		surface.dispose();
		expect(narrow1).toBe(narrow2);
		expect(narrow1.selection).toBeDefined();
		expect(wide.selection).toBeDefined();
		expect(narrow1.rows.length).toBeGreaterThan(wide.rows.length);
	});

	it("supports reverse drag in a single table cell and mixed prose + table + prose selection", () => {
		const md = [
			"Intro paragraph that wraps nicely over multiple visual rows here.",
			"",
			"| ColA | ColB |",
			"| --- | --- |",
			`| k1 | ${URL} |`,
			"",
			"Outro paragraph.",
		].join("\n");
		mountMain(() => <md text={md} />, { columns: 42, rows: 20 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);

		// Reverse drag from tail of URL up to start of URL inside the same table cell.
		const urlTop = plain.findIndex(line => line.includes("https://"));
		const urlBot = plain.findIndex((line, i) => i > urlTop && line.includes("5120"));
		expect(urlTop).toBeGreaterThan(0);
		expect(urlBot).toBeGreaterThan(urlTop);
		mouse("press", urlBot, lastColOf(rows[urlBot]!, "5120"));
		mouse("drag", urlTop, colOf(rows[urlTop]!, "https://"));
		mouse("release", urlTop, colOf(rows[urlTop]!, "https://"));
		expect(copied.at(-1)).toBe(URL);

		// Full selection from intro prose through the table to outro prose.
		const outroRow = plain.findIndex(line => line.includes("Outro paragraph."));
		expect(outroRow).toBeGreaterThan(urlBot);
		mouse("press", 0, 0);
		mouse("drag", outroRow, lastColOf(rows[outroRow]!, "Outro paragraph."));
		for (let r = 0; r <= outroRow; r++) {
			expect(inverseText(term!.rows()[r]!)).not.toMatch(/[│─┌┐└┘├┤┬┴┼]/);
		}
		mouse("release", outroRow, lastColOf(rows[outroRow]!, "Outro paragraph."));
		expect(copied.at(-1)).toBe(
			`Intro paragraph that wraps nicely over multiple visual rows here.\n\nColA\tColB\nk1\t${URL}\n\nOutro paragraph.`,
		);
	});

	it("releases single-cell lock when dragging past the cell's immediate borders to distant columns or right margin", () => {
		mountMain(() => <md text={TABLE_MD} />, { columns: 60, rows: 16 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const headerRow = plain.findIndex(line => line.includes("Name") && line.includes("Link"));
		const headerLine = transcriptLine(rows[headerRow]!);
		const pipeCols: number[] = [];
		for (const cell of headerLine.cells) {
			if (headerLine.text.slice(cell.start, cell.end) === "│") pipeCols.push(cell.col);
		}
		// 4 vertical borders for a 3-column table: [left, col0|col1, col1|col2, right].
		expect(pipeCols.length).toBe(4);
		const nameCol = colOf(rows[headerRow]!, "Name");

		// 1. Drag from col 0 across col 1 onto the border between col 1 and col 2: must stay multi-column, never snap back to col 0.
		mouse("press", headerRow, nameCol);
		mouse("drag", headerRow, pipeCols[2]!);
		mouse("release", headerRow, pipeCols[2]!);
		expect(copied.at(-1)).toBe("Name\tLink");

		// 2. Drag from col 0 to the rightmost table border and to empty terminal margin (`col = 59`).
		mouse("press", headerRow, nameCol);
		mouse("drag", headerRow, pipeCols[3]!);
		mouse("release", headerRow, pipeCols[3]!);
		expect(copied.at(-1)).toBe("Name\tLink\tNote");

		mouse("press", headerRow, nameCol);
		mouse("drag", headerRow, 59);
		mouse("release", headerRow, 59);
		expect(copied.at(-1)).toBe("Name\tLink\tNote");

		// 3. Reverse drag from rightmost column to col 0.
		const noteEndCol = lastColOf(rows[headerRow]!, "Note");
		mouse("press", headerRow, noteEndCol);
		mouse("drag", headerRow, 0);
		mouse("release", headerRow, 0);
		expect(copied.at(-1)).toBe("Name\tLink\tNote");

		// 4. Double-click col 0 then drag to right margin selects the full row.
		term!.tick(600);
		click(headerRow, nameCol);
		mouse("press", headerRow, nameCol);
		mouse("drag", headerRow, 59);
		mouse("release", headerRow, 59);
		expect(copied.at(-1)).toBe("Name\tLink\tNote");
	});

	it("omits zero-width boundary cells from TSV while preserving empty interior cells", () => {
		mountMain(() => <md text={TABLE_MD} />, { columns: 56, rows: 16 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const docRow = plain.findIndex(line => line.includes("Doc") && line.includes("https://"));
		const refRow = plain.findIndex(line => line.includes("Ref") && line.includes("English"));
		const docLine = transcriptLine(rows[docRow]!);
		const docPipes = docLine.cells
			.filter(cell => docLine.text.slice(cell.start, cell.end) === "│")
			.map(cell => cell.col);
		expect(docPipes.length).toBe(4);

		// Path 1: press on `│` between col 0 and col 1, drag into col 1 `https:` -> no leading `\t`.
		mouse("press", docRow, docPipes[1]!);
		mouse("release", docRow, lastColOf(rows[docRow]!, "https:"));
		expect(copied.at(-1)).toBe("https:");

		// Path 2: drag from `Doc` row to 1-cell padding before `English` in col 1 -> no trailing `\t`.
		const englishPadCol = colOf(rows[refRow]!, "English") - 1;
		mouse("press", docRow, colOf(rows[docRow]!, "Doc"));
		mouse("release", refRow, englishPadCol);
		expect(copied.at(-1)).toBe(`Doc\t${URL}\t中文超长说明会自动折行到下一行继续显示\nRef`);

		// Path 3: drag from `Doc` row to left border col 0 of `Ref` row -> no trailing `\n`.
		mouse("press", docRow, colOf(rows[docRow]!, "Doc"));
		mouse("release", refRow, 0);
		expect(copied.at(-1)).toBe(`Doc\t${URL}\t中文超长说明会自动折行到下一行继续显示`);

		// Path 4: press on right border `│` of the last visual row of `Doc`, drag to `Ref` -> no leading `\n`.
		const docLastVisRow = refRow - 2; // row right above the `├───┼───┤` separator
		mouse("press", docLastVisRow, docPipes[3]!);
		mouse("release", refRow, lastColOf(rows[refRow]!, "Ref"));
		expect(copied.at(-1)).toBe("Ref");

		// Empty interior cell must keep its empty TSV slot when spanned across.
		const sparseTable = ["| A | B | C |", "| --- | --- | --- |", "| 1 |  | 3 |", "|  | x |  |"].join("\n");
		mountMain(() => <md text={sparseTable} />, { columns: 40, rows: 12 });
		const sRows = term!.rows();
		const sPlain = sRows.map(plainTranscriptText);
		const row1 = sPlain.findIndex(line => line.includes("1") && line.includes("3"));
		const row2 = sPlain.findIndex(line => line.includes("x"));
		mouse("press", row1, colOf(sRows[row1]!, "1"));
		mouse("release", row1, lastColOf(sRows[row1]!, "3"));
		expect(copied.at(-1)).toBe("1\t\t3");

		mouse("press", row1, colOf(sRows[row1]!, "1"));
		mouse("release", row2, lastColOf(sRows[row2]!, "x"));
		expect(copied.at(-1)).toBe("1\t\t3\n\tx");
	});

	it("preserves Unicode spaces, styled soft-wrap spaces, and blank-line alignment across ANSI-tailed rows", () => {
		// 1. ASCII-only trailing trimming preserves U+3000 (fullwidth space) and U+00A0 (NBSP).
		expect(trimTrailingAsciiSpaces("甲\u3000  ")).toBe("甲\u3000");
		expect(trimTrailingAsciiSpaces("a\u00a0 ")).toBe("a\u00a0");
		expect(trimmedEndCol("甲\u3000  ")).toBe(4);
		expect(trimmedEndCol("a\u00a0 ")).toBe(2);

		const fullwidthWrapped = wrapWithSelection("甲\u3000乙", 4);
		expect(fullwidthWrapped.selection[0]?.segments[0]).toEqual({ startCol: 0, endCol: 4, join: "none" });

		// 2. Multi-line ANSI trailing spaces followed by a real blank line must keep row alignment and BLANK_LINE_ROW.
		const ansiBlank = wrapWithSelection("\x1b[31mhello   \x1b[0m\n\nworld", 6);
		expect(ansiBlank.rows.length).toBe(4);
		expect(ansiBlank.selection[0]?.segments[0]).toEqual({ startCol: 0, endCol: 5, join: "newline" });
		expect(ansiBlank.selection[1]).toBe(DECORATIVE_ROW);
		expect(ansiBlank.selection[2]).toBe(BLANK_LINE_ROW);
		expect(ansiBlank.selection[3]?.segments[0]).toEqual({ startCol: 0, endCol: 5, join: "newline" });

		// Unclosed SGR carried across lines also keeps exact row count and blank line.
		const unclosedSgr = wrapWithSelection("\x1b[31mhello   \n\nworld\x1b[0m", 6);
		expect(unclosedSgr.rows.length).toBe(4);
		expect(unclosedSgr.selection[0]?.segments[0]).toEqual({ startCol: 0, endCol: 5, join: "newline" });
		expect(unclosedSgr.selection[1]).toBe(DECORATIVE_ROW);
		expect(unclosedSgr.selection[2]).toBe(BLANK_LINE_ROW);
		expect(unclosedSgr.selection[3]?.segments[0]).toEqual({ startCol: 0, endCol: 5, join: "newline" });

		// 3. Styled Markdown (underlined links, H1, strikethrough, table cell link) preserves spaces before wrapped long URLs.
		const styledLinkBreak = wrapWithBreaks(`\x1b[4mSee ${URL}\x1b[24m`, 30);
		expect(styledLinkBreak.breaks[0]).toBe("space");

		const md = [
			`[See ${URL}](https://example.com)`,
			"",
			`# Title ${URL}`,
			"",
			`~~Drop ${URL}~~`,
			"",
			`甲\u3000乙`,
		].join("\n");
		mountMain(() => <md text={md} />, {
			columns: 30,
			rows: 24,
			theme: STYLED_THEME,
			capabilities: { hyperlinks: true },
		});
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);

		const linkStart = plain.findIndex(line => line.includes("See"));
		const linkEnd = plain.findIndex((line, i) => i > linkStart && line.includes("example.com)"));
		mouse("press", linkStart, colOf(rows[linkStart]!, "See"));
		mouse("release", linkEnd, lastColOf(rows[linkEnd]!, ")"));
		expect(copied.at(-1)).toBe(`See ${URL} (https://example.com)`);

		const h1Start = plain.findIndex(line => line.includes("Title"));
		const h1End = plain.findIndex((line, i) => i > h1Start && line.includes("5120"));
		mouse("press", h1Start, colOf(rows[h1Start]!, "Title"));
		mouse("release", h1End, lastColOf(rows[h1End]!, "5120"));
		expect(copied.at(-1)).toBe(`Title ${URL}`);

		const strikeStart = plain.findIndex(line => line.includes("Drop"));
		const strikeEnd = plain.findIndex((line, i) => i > strikeStart && line.includes("5120"));
		mouse("press", strikeStart, colOf(rows[strikeStart]!, "Drop"));
		mouse("release", strikeEnd, lastColOf(rows[strikeEnd]!, "5120"));
		expect(copied.at(-1)).toBe(`Drop ${URL}`);

		// Fullwidth space preserved in rendered text selection.
		mountMain(() => <text>{"甲\u3000乙"}</text>, { columns: 4, rows: 6 });
		const fwRows = term!.rows();
		mouse("press", 0, 0);
		mouse("release", 1, lastColOf(fwRows[1]!, "乙"));
		expect(copied.at(-1)).toBe("甲\u3000乙");
	});

	it("clamps table bounds and forces newline joins when a collapsed card truncates prose or a table", () => {
		// 1. Collapsed card truncating a soft-wrapped paragraph: no glue with `… N more line`, double/triple click stays inside prose.
		mountMain(
			() => (
				<card head="Wrapped" collapsed preview={{ lines: 1 }}>
					<text>{"First wrapped line with second line hidden below."}</text>
				</card>
			),
			{ columns: 30, rows: 10 },
		);
		const pRows = term!.rows();
		const pPlain = pRows.map(plainTranscriptText);
		const firstLineRow = pPlain.findIndex(line => line.includes("First wrapped"));
		const moreRow = pPlain.findIndex(line => line.includes("more line"));
		expect(firstLineRow).toBeGreaterThan(0);
		expect(moreRow).toBe(firstLineRow + 1);

		mouse("press", firstLineRow, colOf(pRows[firstLineRow]!, "First"));
		mouse("release", moreRow, lastColOf(pRows[moreRow]!, "line"));
		expect(copied.at(-1)).toContain("\n… ");

		// Triple-click on truncated prose row must NOT pull `… N more line` into the selection.
		term!.tick(600);
		const firstCol = colOf(pRows[firstLineRow]!, "First");
		click(firstLineRow, firstCol);
		click(firstLineRow, firstCol);
		click(firstLineRow, firstCol);
		expect(copied.at(-1)).not.toContain("more line");

		// 2. Collapsed card truncating mid-table-row must NOT swallow content below the card.
		mountMain(
			() => (
				<col>
					<card head="TableCard" collapsed preview={{ lines: 5 }}>
						<md text={TABLE_MD} />
					</card>
					<text>{"AfterCardText"}</text>
				</col>
			),
			{ columns: 52, rows: 18 },
		);
		const tRows = term!.rows();
		const tPlain = tRows.map(plainTranscriptText);
		const docRow = tPlain.findIndex(line => line.includes("Doc"));
		const afterRow = tPlain.findIndex(line => line.includes("AfterCardText"));
		expect(docRow).toBeGreaterThan(0);
		expect(afterRow).toBeGreaterThan(docRow);

		mouse("press", docRow, colOf(tRows[docRow]!, "Doc"));
		mouse("release", afterRow, lastColOf(tRows[afterRow]!, "AfterCardText"));
		expect(copied.at(-1)).toContain("Doc\t");
		expect(copied.at(-1)).toContain("more line");
		expect(copied.at(-1)).toContain("AfterCardText");
	});

	it("skips decorative separator borders and stays within table cell bounds during keyboard selection adjustment", () => {
		mountMain(() => <md text={TABLE_MD} />, { columns: 60, rows: 16 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const headerRow = plain.findIndex(line => line.includes("Name") && line.includes("Link"));
		const docRow = plain.findIndex(line => line.includes("Doc") && line.includes("https://"));
		expect(headerRow).toBeGreaterThan(0);
		expect(docRow).toBe(headerRow + 2);
		const urlSecondRowText = plain[docRow + 1]!.split("│")[2]!.trim();
		expect(urlSecondRowText.length).toBeGreaterThan(0);

		// 1. From start of `Doc`, a single Shift+Left skips the `├───┼───┤` separator directly to end of `Note` in header.
		const docCol = colOf(rows[docRow]!, "Doc");
		mouse("press", docRow, docCol + 1);
		mouse("drag", docRow, docCol);
		mouse("release", docRow, docCol);
		expect(copied.at(-1)).toBe("Do");
		expect(term!.backend.extendSelection("left")).toBe(true);
		term!.backend.copySelection();
		// Caret jumped straight over `├───┼───┤` to the header row without traversing any border glyphs.
		expect(copied.at(-1)).toBe("Do");
		expect(term!.backend.extendSelection("left")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("e\nDo");

		// 2. Shift+Down from header row skips the `├───┼───┤` separator straight onto `Doc` row; Shift+Up skips back.
		mouse("press", headerRow, colOf(rows[headerRow]!, "Name"));
		mouse("drag", headerRow, colOf(rows[headerRow]!, "Name") + 1);
		mouse("release", headerRow, colOf(rows[headerRow]!, "Name") + 1);
		expect(term!.backend.extendSelection("down")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toContain("Name\tLink\tNote\nD");
		expect(term!.backend.extendSelection("up")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("Na");

		// 3. Inside a multi-row wrapped table cell, Shift+Right at end of visual row 1 moves to start of visual row 2 in the SAME cell.
		const urlTopLine = transcriptLine(rows[docRow]!);
		const urlStart = colOf(rows[docRow]!, "https://");
		const pipeAfterUrl = urlTopLine.cells.find(
			c => c.col > urlStart && urlTopLine.text.slice(c.start, c.end) === "│",
		)!.col;
		const urlFirstRowText = urlTopLine.text
			.slice(
				urlTopLine.cells.find(c => c.col === urlStart)!.start,
				urlTopLine.cells.findLast(c => c.col < pipeAfterUrl)!.end,
			)
			.trimEnd();
		const urlSecondRowFirstChar = urlSecondRowText.slice(0, 1);

		mouse("press", docRow, urlStart);
		mouse("drag", docRow, urlStart + 1);
		mouse("release", docRow, urlStart + 1);
		term!.backend.extendSelection("line-end");
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe(urlFirstRowText);

		// One Shift+Right enters the start of row 2 of the SAME URL cell; next Shift+Right selects its first character.
		term!.backend.extendSelection("right");
		term!.backend.extendSelection("right");
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe(urlFirstRowText + urlSecondRowFirstChar);

		// Two Shift+Left steps move back to the end of visual row 1 in the SAME cell (not column 0 or column 2).
		term!.backend.extendSelection("left");
		term!.backend.extendSelection("left");
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe(urlFirstRowText);
	});

	it("omits zero-highlight sparse boundary rows in TSV while preserving interior empty rows and matched boundary placeholders", () => {
		const sparseTail = ["| A | B | C |", "| --- | --- | --- |", "| 1 | 2 | 3 |", "|   |   | z |"].join("\n");
		mountMain(() => <md text={sparseTail} />, { columns: 40, rows: 14 });
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const row1 = plain1.findIndex(line => line.includes("1") && line.includes("3"));
		const row2 = plain1.findIndex(line => line.includes("z"));
		expect(row1).toBeGreaterThan(0);
		expect(row2).toBeGreaterThan(row1);
		const row2Line = transcriptLine(rows1[row2]!);
		const row2Pipes = row2Line.cells
			.filter(cell => row2Line.text.slice(cell.start, cell.end) === "│")
			.map(cell => cell.col);
		expect(row2Pipes.length).toBe(4);

		// Path 1: drag from row 1 "1" into empty col 1 on row 2 -> row 2 has zero highlight and no trailing `\n`.
		const emptyCol1 = row2Pipes[1]! + 2;
		mouse("press", row1, colOf(rows1[row1]!, "1"));
		mouse("drag", row2, emptyCol1);
		expect(inverseText(term!.rows()[row2]!)).toBe("");
		mouse("release", row2, emptyCol1);
		expect(copied.at(-1)).toBe("1\t2\t3");

		// Path 2: drag from row 1 "1" to left 1-cell padding before "z" in col 2 -> zero highlight on row 2 and no trailing `\n\t`.
		const zPadCol = colOf(rows1[row2]!, "z") - 1;
		mouse("press", row1, colOf(rows1[row1]!, "1"));
		mouse("drag", row2, zPadCol);
		expect(inverseText(term!.rows()[row2]!)).toBe("");
		mouse("release", row2, zPadCol);
		expect(copied.at(-1)).toBe("1\t2\t3");

		// Preserved: dragging onto "z" itself keeps the empty-cell tab placeholders on the matched boundary row.
		mouse("press", row1, colOf(rows1[row1]!, "1"));
		mouse("release", row2, lastColOf(rows1[row2]!, "z"));
		expect(copied.at(-1)).toBe("1\t2\t3\n\t\tz");

		// Path 3: press on vertical bar `│` between col 1 ("2") and empty col 2 on row 1, drag to "x" on row 2 -> zero highlight on row 1 and no leading `\n`.
		const sparseHead = ["| A | B | C |", "| --- | --- | --- |", "| 1 | 2 |   |", "| x | y | z |"].join("\n");
		mountMain(() => <md text={sparseHead} />, { columns: 40, rows: 14 });
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const headRow1 = plain2.findIndex(line => line.includes("1") && line.includes("2"));
		const headRow2 = plain2.findIndex(line => line.includes("x") && line.includes("z"));
		const headRow1Line = transcriptLine(rows2[headRow1]!);
		const headRow1Pipes = headRow1Line.cells
			.filter(cell => headRow1Line.text.slice(cell.start, cell.end) === "│")
			.map(cell => cell.col);
		expect(headRow1Pipes.length).toBe(4);
		mouse("press", headRow1, headRow1Pipes[2]!);
		mouse("drag", headRow2, lastColOf(rows2[headRow2]!, "x"));
		expect(inverseText(term!.rows()[headRow1]!)).toBe("");
		mouse("release", headRow2, lastColOf(rows2[headRow2]!, "x"));
		expect(copied.at(-1)).toBe("x");

		// Preserved: completely spanned interior empty row still emits its empty TSV row.
		const sparseMid = [
			"| A | B | C |",
			"| --- | --- | --- |",
			"| 1 | 2 | 3 |",
			"|   |   |   |",
			"| x | y | z |",
		].join("\n");
		mountMain(() => <md text={sparseMid} />, { columns: 40, rows: 16 });
		const rows3 = term!.rows();
		const plain3 = rows3.map(plainTranscriptText);
		const midStart = plain3.findIndex(line => line.includes("1") && line.includes("3"));
		const midEnd = plain3.findIndex(line => line.includes("x") && line.includes("z"));
		mouse("press", midStart, colOf(rows3[midStart]!, "1"));
		mouse("release", midEnd, lastColOf(rows3[midEnd]!, "z"));
		expect(copied.at(-1)).toBe("1\t2\t3\n\t\t\nx\ty\tz");
	});

	it("rewrites truncated joins across mid-line decorative rows in sliceSelection and spans them in logicalChain", () => {
		// 1. Collapsed card preview truncating right on a pure-ANSI transition DECORATIVE_ROW: must not glue `hello` with `… N more lines`.
		mountMain(
			() => (
				<card head="C" collapsed preview={{ lines: 2 }}>
					<text>{"\x1b[31mhello            superlongwordwithoutspaces\x1b[0m"}</text>
				</card>
			),
			{ columns: 20, rows: 12 },
		);
		const cardRows = term!.rows();
		const cardPlain = cardRows.map(plainTranscriptText);
		const helloRow = cardPlain.findIndex(line => line.includes("hello"));
		const moreRow = cardPlain.findIndex(line => line.includes("more"));
		expect(helloRow).toBeGreaterThan(0);
		expect(moreRow).toBeGreaterThan(helloRow);

		mouse("press", helloRow, colOf(cardRows[helloRow]!, "hello"));
		mouse("release", moreRow, lastColOf(cardRows[moreRow]!, "more"));
		expect(copied.at(-1)).toMatch(/^hello\n… \d+ more$/);

		term!.tick(600);
		const helloCol = colOf(cardRows[helloRow]!, "hello");
		click(helloRow, helloCol);
		click(helloRow, helloCol);
		click(helloRow, helloCol);
		expect(copied.at(-1)).toBe("hello");

		// 2. Uncollapsed `<text>` with a mid-line pure-ANSI DECORATIVE_ROW: triple-click on row 0 or later rows spans the whole logical line.
		mountMain(() => <text>{"\x1b[31mfoo   superlongword\x1b[0m"}</text>, { columns: 5, rows: 12 });
		const textRows = term!.rows();
		const textPlain = textRows.map(plainTranscriptText);
		const fooRow = textPlain.findIndex(line => line.includes("foo"));
		const superRow = textPlain.findIndex(line => line.includes("super"));
		expect(fooRow).toBe(0);
		expect(superRow).toBeGreaterThan(fooRow + 1);

		term!.tick(600);
		const fooCol = colOf(textRows[fooRow]!, "foo");
		click(fooRow, fooCol);
		click(fooRow, fooCol);
		click(fooRow, fooCol);
		expect(copied.at(-1)).toBe("foo   superlongword");

		term!.tick(600);
		const superCol = colOf(textRows[superRow]!, "super");
		click(superRow, superCol);
		click(superRow, superCol);
		click(superRow, superCol);
		expect(copied.at(-1)).toBe("foo   superlongword");
	});

	it("keeps SgrState and wrapWithBreaks aligned with native wrap across SGR 4:0, SGR 21, open 4:3, SGR 53, and colon RGB", () => {
		expect(new SgrState().feed("\x1b[4:3mfoo\x1b[4:0m").plain).toBe(true);
		expect(new SgrState().feed("\x1b[1mfoo\x1b[21m").plain).toBe(true);
		expect(new SgrState().feed("\x1b[4mfoo\x1b[21m").plain).toBe(false);

		for (const input of [
			"\x1b[4:3mfoo\x1b[4:0m\nhello   \n\nworld bar baz",
			"\x1b[1mfoo\x1b[21m\nhello   \n\nworld bar baz",
			"\x1b[53mfoo\nhello   \n\nworld bar baz",
		]) {
			const wrapped = wrapWithSelection(input, 6);
			expect(wrapped.rows.length).toBe(6);
			expect(wrapped.selection[2]).toBe(BLANK_LINE_ROW);
			expect(wrapped.selection[3]?.segments[0]?.join).toBe("space");
			expect(wrapped.selection[4]?.segments[0]?.join).toBe("space");
			expect(wrapped.selection[5]?.segments[0]?.join).toBe("newline");
		}

		// Open underline style `4:3` and colon RGB `38:2::...` carry across lines in native wrap (7 rows including trailing escape row).
		for (const input of [
			"\x1b[4:3mfoo\nhello   \n\nworld bar baz",
			"\x1b[38:2::255:0:0mfoo\nhello   \n\nworld bar baz",
		]) {
			const wrapped = wrapWithSelection(input, 6);
			expect(wrapped.rows.length).toBe(7);
			expect(wrapped.selection[2]).toBe(DECORATIVE_ROW);
			expect(wrapped.selection[3]).toBe(BLANK_LINE_ROW);
			expect(wrapped.selection[4]?.segments[0]?.join).toBe("space");
			expect(wrapped.selection[5]?.segments[0]?.join).toBe("space");
			expect(wrapped.selection[6]?.segments[0]?.join).toBe("newline");
		}

		mountMain(() => <text>{"\x1b[4:3mfoo\x1b[4:0m\nhello   \n\nworld bar baz"}</text>, { columns: 6, rows: 12 });
		const rows = term!.rows();
		const bazRow = rows.map(plainTranscriptText).findIndex(line => line.includes("baz"));
		expect(bazRow).toBe(5);
		mouse("press", 0, 0);
		mouse("release", bazRow, lastColOf(rows[bazRow]!, "baz"));
		expect(copied.at(-1)).toBe("foo\nhello\n\nworld bar baz");
	});

	it("isolates table hits and tableId ownership in mixed <row> layouts and side-by-side tables", () => {
		// 1. `<row>` mixing left `<text>` with right `<md>` table: dragging inside the table keeps TSV and excludes left text.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={10}>{"L0\nL1\nL2\nL3"}</text>
					<md basis={20} text={"| C | D |\n|---|---|\n| 5 | 6 |"} />
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const mixRows = term!.rows();
		const mixPlain = mixRows.map(plainTranscriptText);
		const cRow = mixPlain.findIndex(line => line.includes("C") && line.includes("D"));
		const sixRow = mixPlain.findIndex(line => line.includes("5") && line.includes("6"));
		expect(cRow).toBeGreaterThan(0);
		expect(sixRow).toBeGreaterThan(cRow);

		mouse("press", cRow, colOf(mixRows[cRow]!, "C"));
		mouse("drag", sixRow, lastColOf(mixRows[sixRow]!, "6"));
		for (let r = cRow; r <= sixRow; r++) {
			const inv = inverseText(term!.rows()[r]!);
			expect(inv).not.toMatch(/L[0-3]/);
			expect(inv).not.toMatch(/[│─┌┐└┘├┤┬┴┼]/);
		}
		mouse("release", sixRow, lastColOf(mixRows[sixRow]!, "6"));
		expect(copied.at(-1)).toBe("C\tD\n5\t6");

		// Dragging solely inside the left text column excludes the adjacent table.
		const l0Row = mixPlain.findIndex(line => line.includes("L0"));
		const l1Row = mixPlain.findIndex(line => line.includes("L1"));
		mouse("press", l0Row, colOf(mixRows[l0Row]!, "L0"));
		mouse("drag", l1Row, lastColOf(mixRows[l1Row]!, "L1"));
		expect(inverseText(term!.rows()[l1Row]!)).toBe("L1");
		mouse("release", l1Row, lastColOf(mixRows[l1Row]!, "L1"));
		expect(copied.at(-1)).toBe("L0\nL1");

		// Triple-clicking `L1` in the mixed row selects only `L1`, not the sibling table.
		term!.tick(600);
		const l1Col = colOf(mixRows[l1Row]!, "L1");
		click(l1Row, l1Col);
		click(l1Row, l1Col);
		click(l1Row, l1Col);
		expect(copied.at(-1)).toBe("L1");

		// 2. `<row>` with two side-by-side `<md>` tables of different heights and wrapping: each table stays isolated by tableId.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={12} text={"| C | D |\n|---|---|\n| 5 | 6 |"} />
					<md basis={15} text={"| A | B |\n|---|---|\n| 1 | 22222222 |\n| 3 | 4 |"} />
				</row>
			),
			{ columns: 40, rows: 14 },
		);
		const sideRows = term!.rows();
		const sidePlain = sideRows.map(plainTranscriptText);
		const leftHead = sidePlain.findIndex(line => line.includes("C") && line.includes("A"));
		const leftBody = sidePlain.findIndex(line => line.includes("5") && line.includes("6"));
		const rightLast = sidePlain.findIndex(line => line.includes("3") && line.includes("4"));
		expect(leftHead).toBeGreaterThan(0);
		expect(leftBody).toBeGreaterThan(leftHead);
		expect(rightLast).toBeGreaterThan(leftBody);

		// Drag strictly inside left table: must NOT include right table columns `A`, `B`, `1`, `22222222`.
		mouse("press", leftHead, colOf(sideRows[leftHead]!, "C"));
		mouse("drag", leftBody, lastColOf(sideRows[leftBody]!, "6"));
		for (let r = leftHead; r <= leftBody; r++) {
			const inv = inverseText(term!.rows()[r]!);
			expect(inv).not.toMatch(/[AB12]/);
		}
		mouse("release", leftBody, lastColOf(sideRows[leftBody]!, "6"));
		expect(copied.at(-1)).toBe("C\tD\n5\t6");

		// Drag strictly inside right table across wrapped `22222222` to `4`: must NOT include left table columns.
		mouse("press", leftHead, colOf(sideRows[leftHead]!, "A"));
		mouse("drag", rightLast, lastColOf(sideRows[rightLast]!, "4"));
		for (let r = leftHead; r <= rightLast; r++) {
			const inv = inverseText(term!.rows()[r]!);
			expect(inv).not.toMatch(/[CD56]/);
		}
		mouse("release", rightLast, lastColOf(sideRows[rightLast]!, "4"));
		expect(copied.at(-1)).toBe("A\tB\n1\t22222222\n3\t4");

		// Drag across BOTH tables: keeps each table's TSV rows distinct without gluing into 4 columns or duplicating wrapped rows.
		mouse("press", leftHead, colOf(sideRows[leftHead]!, "C"));
		mouse("release", rightLast, lastColOf(sideRows[rightLast]!, "4"));
		expect(copied.at(-1)).toBe("C\tD\nA\tB\n5\t6\n1\t22222222\n3\t4");
	});

	it("prioritizes exact interior hits over 1-cell table outer padding in zero-gap <row> layouts", () => {
		// 1. `<table />` immediately followed by `<text>` with zero gap (`ColB` cellEndCol === `Hello` startCol).
		mountMain(
			() => (
				<row>
					<table
						cols={[
							{ id: "a", head: "ColA" },
							{ id: "b", head: "ColB" },
						]}
						rows={[{ id: "r1", cells: { a: "1111", b: "2222" } }]}
					/>
					<text>{"Hello"}</text>
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows1 = term!.rows();
		const hCol = colOf(rows1[0]!, "Hello");
		expect(hCol).toBe(10);

		// Double-click `'H'` selects `"Hello"` without being stolen by left table's outer padding.
		click(0, hCol);
		click(0, hCol);
		expect(copied.at(-1)).toBe("Hello");

		// Triple-click `'H'` selects `"Hello"`, never left table cell `"ColB"`.
		click(0, hCol);
		expect(copied.at(-1)).toBe("Hello");

		// 2. Two zero-gap side-by-side `<table />` nodes (`Left` cellEndCol === `Right` cellStartCol).
		mountMain(
			() => (
				<row>
					<table cols={[{ id: "a", head: "Left" }]} rows={[{ id: "r1", cells: { a: "1111" } }]} />
					<table cols={[{ id: "b", head: "Right" }]} rows={[{ id: "r1", cells: { b: "2222" } }]} />
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows2 = term!.rows();
		const rCol = colOf(rows2[0]!, "Right");
		expect(rCol).toBe(4);

		term!.tick(600);
		click(0, rCol);
		click(0, rCol);
		expect(copied.at(-1)).toBe("Right");
		click(0, rCol);
		expect(copied.at(-1)).toBe("Right");

		// Drag from `'R'` down to `"2222"` stays isolated inside the right table.
		term!.tick(600);
		mouse("press", 0, rCol);
		mouse("drag", 2, lastColOf(rows2[2]!, "2222"));
		expect(inverseText(term!.rows()[2]!)).toBe("2222");
		mouse("release", 2, lastColOf(rows2[2]!, "2222"));
		expect(copied.at(-1)).toBe("Right\n2222");
	});

	it("releases lockCell when dragging onto non-table rows adjacent to <table /> while keeping internal table separators clamped", () => {
		// 1. Short text rows directly above and below `<table />`: dragging into blank area to the right must release lockCell.
		mountMain(
			() => (
				<col>
					<text>{"Hi"}</text>
					<table
						cols={[
							{ id: "a", head: "ColA" },
							{ id: "b", head: "ColB" },
						]}
						rows={[{ id: "r1", cells: { a: "1111", b: "2222" } }]}
					/>
					<text>{"Bye"}</text>
				</col>
			),
			{ columns: 30, rows: 10 },
		);
		const rows1 = term!.rows();
		const colB = colOf(rows1[1]!, "ColB");
		const col2222 = colOf(rows1[3]!, "2222");
		expect(colB).toBe(6);

		// Drag up from `ColB` to blank column 6 on `"Hi"` row: escapes single-cell lock into `"ColA\tC"`.
		mouse("press", 1, colB);
		mouse("release", 0, colB);
		expect(copied.at(-1)).toBe("ColA\tC");

		// Drag down from `2222` to blank column 6 on `"Bye"` row: highlights `"Bye"` and copies `"2222\nBye"`.
		mouse("press", 3, col2222);
		mouse("drag", 4, col2222);
		expect(inverseText(term!.rows()[4]!)).toBe("Bye");
		mouse("release", 4, col2222);
		expect(copied.at(-1)).toBe("2222\nBye");

		// Drag down from `ColB` onto internal table rule row 2 stays locked to `ColB`.
		mouse("press", 1, colB);
		mouse("release", 2, colB);
		expect(copied.at(-1)).toBe("ColB");

		// 2. `<card head="S">` top border row right of `"S"` releases lockCell when dragging up from `ColB`.
		mountMain(
			() => (
				<card head="S">
					<table
						cols={[
							{ id: "a", head: "ColA" },
							{ id: "b", head: "ColB" },
						]}
						rows={[{ id: "r1", cells: { a: "1111", b: "2222" } }]}
					/>
				</card>
			),
			{ columns: 30, rows: 10 },
		);
		const rows2 = term!.rows();
		const cardColB = colOf(rows2[1]!, "ColB");
		mouse("press", 1, cardColB);
		mouse("release", 0, cardColB);
		expect(copied.at(-1)).toBe("ColA\tC");

		// 3. Internal separator inside a mixed `<row>` still clamps single-cell drag to the active cell.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={10}>{"L0\nL1\nL2\nL3"}</text>
					<md basis={20} text={"| C | D |\n|---|---|\n| 5 | 6 |"} />
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows3 = term!.rows();
		const plain3 = rows3.map(plainTranscriptText);
		const cRow = plain3.findIndex(line => line.includes("C") && line.includes("D"));
		const sepRow = cRow + 1;
		const cCol = colOf(rows3[cRow]!, "C");
		mouse("press", cRow, cCol);
		mouse("drag", sepRow, cCol);
		expect(inverseText(term!.rows()[sepRow]!)).toBe("");
		mouse("release", sepRow, cCol);
		expect(copied.at(-1)).toBe("C");
	});

	it("collects mixed-row wrapped tables in visual order without orphan leading tabs while keeping interior empty slots", () => {
		// 1. Left wrapped table + right text: dragging from row 3 `hello` to row 4 `world` yields visual order without leading `\t`.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 1 | 22222222 |"} />
					<text basis={8}>{"R0\nR1\nR2\nhello world"}</text>
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const helloRow = plain1.findIndex(line => line.includes("hello"));
		const worldRow = plain1.findIndex(line => line.includes("world"));
		expect(worldRow).toBe(helloRow + 1);

		mouse("press", helloRow, colOf(rows1[helloRow]!, "hello"));
		mouse("drag", worldRow, lastColOf(rows1[worldRow]!, "world"));
		expect(inverseText(term!.rows()[helloRow]!)).toBe("hello");
		expect(inverseText(term!.rows()[worldRow]!)).toBe("222world");
		mouse("release", worldRow, lastColOf(rows1[worldRow]!, "world"));
		expect(copied.at(-1)).toBe("hello\n222\nworld");

		// 2. Interior empty column between two matched continuation cells retains its tab placeholder while leading/trailing unmatched cols are trimmed.
		mountMain(
			() => (
				<row gap="sm">
					<md
						basis={29}
						text={"| A | B | C | D | E |\n|---|---|---|---|---|\n| 1 | 22222222 |  | 44444444 | 5 |"}
					/>
					<text basis={8}>{"R0\nR1\nR2\nhello world"}</text>
				</row>
			),
			{ columns: 42, rows: 12 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const helloRow2 = plain2.findIndex(line => line.includes("hello"));
		const worldRow2 = plain2.findIndex(line => line.includes("world"));
		expect(worldRow2).toBe(helloRow2 + 1);
		const row4Parts = plain2[worldRow2]!.split("│").map(s => s.trim());
		const bCont = row4Parts[2]!;
		const dCont = row4Parts[4]!;
		expect(bCont.length).toBeGreaterThan(0);
		expect(dCont.length).toBeGreaterThan(0);

		mouse("press", helloRow2, colOf(rows2[helloRow2]!, "hello"));
		mouse("release", worldRow2, lastColOf(rows2[worldRow2]!, "world"));
		expect(copied.at(-1)).toBe(`hello\n${bCont}\t\t${dCont}\nworld`);

		// 3. External `last` clipping a wrapped table row trims unmatched leading/trailing columns.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={4}>{"L0\nL1\nL2\nL3\nL4"}</text>
					<md basis={19} text={"| A | B | C |\n|---|---|---|\n|  | 22222222 |  |"} />
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows3 = term!.rows();
		const plain3 = rows3.map(plainTranscriptText);
		const l3Row = plain3.findIndex(line => line.includes("L3"));
		const l4Row = plain3.findIndex(line => line.includes("L4"));
		expect(l4Row).toBe(l3Row + 1);
		const bTop = plain3[l3Row]!.split("│")[2]!.trim();
		expect(bTop.length).toBeGreaterThan(0);

		mouse("press", l3Row, colOf(rows3[l3Row]!, "L3"));
		mouse("release", l4Row, lastColOf(rows3[l4Row]!, "L4"));
		expect(copied.at(-1)).toBe(`L3\n${bTop}\nL4`);
	});

	it("preserves blank lines and prevents cross-column soft-wrap gluing in <row> layouts", () => {
		// 1. Two wrapped text columns in `<row>` must keep visual row boundaries instead of gluing across columns.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={8}>{"left one two"}</text>
					<text basis={10}>{"right alpha beta"}</text>
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows1 = term!.rows();
		mouse("press", 0, 0);
		mouse("release", 1, lastColOf(rows1[1]!, "beta"));
		expect(copied.at(-1)).toBe("left one right\ntwo alpha beta");

		// 2. Hard-wrapped URL beside shorter left column must not splice `L1` inside the URL.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={4}>{"L0\nL1"}</text>
					<text basis={12}>{"https://example.com/abcdef"}</text>
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows2 = term!.rows();
		mouse("press", 0, 0);
		mouse("release", 1, lastColOf(rows2[1]!, "ple.com/abcd"));
		expect(copied.at(-1)).toBe("L0 https://exam\nL1 ple.com/abcd");

		// Partial drag from right column row 0 into left column row 1 also breaks cleanly on newline.
		mouse("press", 0, colOf(rows2[0]!, "https://exam"));
		mouse("release", 1, lastColOf(rows2[1]!, "L1"));
		expect(copied.at(-1)).toBe("https://exam\nL1");

		// 3. Single-child `<row>` preserves real blank lines (`\n\n`).
		mountMain(
			() => (
				<row gap="sm">
					<text basis={10}>{"a\n\nb"}</text>
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows3 = term!.rows();
		mouse("press", 0, colOf(rows3[0]!, "a"));
		mouse("release", 2, lastColOf(rows3[2]!, "b"));
		expect(copied.at(-1)).toBe("a\n\nb");

		// 4. Multi-child `<row>` preserves shared blank lines and rewrites soft-wrap join when row r+1 enters multi-column content.
		mountMain(
			() => (
				<row gap="sm">
					<col basis={6}>
						<spacer size="sm" />
						<text>{"L1"}</text>
					</col>
					<text basis={10}>{"right one two"}</text>
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows4 = term!.rows();
		mouse("press", 0, colOf(rows4[0]!, "right"));
		mouse("release", 1, lastColOf(rows4[1]!, "two"));
		expect(copied.at(-1)).toBe("right one\nL1 two");
	});

	it("rewrites preceding soft-wrap join when <text lines={N}> truncates onto a mid-line pure-ANSI decorative row", () => {
		mountMain(
			() => (
				<col>
					<text lines={2}>{"\x1b[31mhello            superlongwordwithoutspaces\x1b[0m"}</text>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 16, rows: 10 },
		);
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		expect(plain[0]!.trim()).toBe("hello");
		expect(plain[1]!.trim()).toBe("…");
		expect(plain[2]!.trim()).toBe("After");

		mouse("press", 0, 0);
		mouse("release", 2, lastColOf(rows[2]!, "After"));
		expect(copied.at(-1)).toBe("hello\n…\nAfter");

		term!.tick(600);
		const helloCol = colOf(rows[0]!, "hello");
		click(0, helloCol);
		click(0, helloCol);
		click(0, helloCol);
		expect(copied.at(-1)).toBe("hello");

		// Normal `<text lines={2}>` truncation on a non-decorative continuation row still preserves soft-wrap joining.
		mountMain(() => <text lines={2}>{"hello world foo bar baz qux"}</text>, { columns: 12, rows: 8 });
		const normalRows = term!.rows();
		mouse("press", 0, 0);
		mouse("release", 1, lastColOf(normalRows[1]!, "…"));
		expect(copied.at(-1)).toBe("hello world foo bar baz…");
	});

	it("steps keyboard selection across non-table segment boundaries in <row> layouts without traversing empty gaps or borders", () => {
		// 1. Mixed `<row>` with left text and right `<md>` table: Shift+Right jumps directly across gap & `│` to `C`.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={10}>{"L0\nL1\nL2\nL3"}</text>
					<md basis={20} text={"| C | D |\n|---|---|\n| 5 | 6 |"} />
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const l1Row = plain1.findIndex(line => line.includes("L1"));
		expect(l1Row).toBeGreaterThan(0);

		mouse("press", l1Row, colOf(rows1[l1Row]!, "L1"));
		mouse("release", l1Row, lastColOf(rows1[l1Row]!, "L1"));
		expect(copied.at(-1)).toBe("L1");

		// 1st right enters start of `C`; 2nd right selects `C` (2 steps instead of 12).
		expect(term!.backend.extendSelection("right")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("L1");
		expect(term!.backend.extendSelection("right")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("L1\nC");

		// Symmetric Shift+Left steps cleanly back to `L1`.
		expect(term!.backend.extendSelection("left")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("L1");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.extendSelection("left")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("L");

		// `line-end` on a non-table caret spans the full visual row.
		mouse("press", l1Row, colOf(rows1[l1Row]!, "L1"));
		mouse("release", l1Row, lastColOf(rows1[l1Row]!, "L1"));
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("L1\nC\tD");

		// 2. Two non-table text columns with gap AND touching zero-gap both step cleanly without stalling.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={8}>{"left"}</text>
					<text basis={8}>{"right"}</text>
				</row>
			),
			{ columns: 30, rows: 8 },
		);
		const rows2 = term!.rows();
		mouse("press", 0, colOf(rows2[0]!, "left"));
		mouse("release", 0, lastColOf(rows2[0]!, "left"));
		expect(copied.at(-1)).toBe("left");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.extendSelection("right")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("left r");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.extendSelection("left")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("lef");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("left right");
		expect(term!.backend.extendSelection("line-start")).toBe(true);
		expect(term!.backend.copySelection()).toBe(false);

		mountMain(
			() => (
				<row>
					<text>{"foo"}</text>
					<text>{"bar"}</text>
				</row>
			),
			{ columns: 20, rows: 6 },
		);
		const rows3 = term!.rows();
		mouse("press", 0, colOf(rows3[0]!, "foo"));
		mouse("release", 0, lastColOf(rows3[0]!, "foo"));
		expect(copied.at(-1)).toBe("foo");
		expect(term!.backend.extendSelection("right")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("foo b");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.extendSelection("left")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("fo");

		// 3. Multi-row wrapped table adjacent to text: Shift+Right at end of row 3 enters row 4 continuation without jumping backwards to row 3, and Shift+Left from start of row 3 enters row 3 end without jumping forwards to row 4.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 1 | 22222222 |"} />
					<text basis={8}>{"R0\nR1\nR2\nhello world"}</text>
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows4 = term!.rows();
		const plain4 = rows4.map(plainTranscriptText);
		const helloRow = plain4.findIndex(line => line.includes("hello"));
		mouse("press", helloRow, colOf(rows4[helloRow]!, "hello"));
		mouse("release", helloRow, lastColOf(rows4[helloRow]!, "hello"));
		expect(copied.at(-1)).toBe("hello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.extendSelection("right")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("hello\n2");

		// Reversed selection on `hello` (caret at `'h'`): Shift+Left enters row 3 end of `22222` without flipping forward to row 4.
		mouse("press", helloRow, lastColOf(rows4[helloRow]!, "hello"));
		mouse("release", helloRow, colOf(rows4[helloRow]!, "hello"));
		expect(copied.at(-1)).toBe("hello");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.extendSelection("left")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("2\nhello");

		// On continuation row 4 (`│   │ 222   │ world`), `line-start` from `world` lands on `222` (not empty col 0).
		const worldRow4 = plain4.findIndex(line => line.includes("world"));
		mouse("press", worldRow4, lastColOf(rows4[worldRow4]!, "world"));
		mouse("release", worldRow4, colOf(rows4[worldRow4]!, "world"));
		expect(term!.backend.extendSelection("line-start")).toBe(true);
		term!.backend.copySelection();
		expect(copied.at(-1)).toBe("222\nworld");
	});

	it("collects sibling columns on wrapped table continuation rows even when the table's top row has only decorative siblings", () => {
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 1 | 22222222 |"} />
					<col basis={12}>
						<text>{"R0\nR1\nR2"}</text>
						<card>
							<text>{"Body"}</text>
						</card>
					</col>
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const headerRow = plain.findIndex(line => line.includes("A") && line.includes("B"));
		const topDataRow = plain.findIndex(line => line.includes("22222"));
		const contRow = plain.findIndex(line => line.includes("222") && line.includes("Body"));
		expect(headerRow).toBeGreaterThan(0);
		expect(topDataRow).toBeGreaterThan(headerRow);
		expect(contRow).toBe(topDataRow + 1);

		// 1. Cross-row drag from header `A` to continuation row `Body`: highlights and copies both `222` and `Body`.
		mouse("press", headerRow, colOf(rows[headerRow]!, "A"));
		mouse("drag", contRow, lastColOf(rows[contRow]!, "Body"));
		expect(inverseText(term!.rows()[contRow]!)).toBe("222Body");
		mouse("release", contRow, lastColOf(rows[contRow]!, "Body"));
		expect(copied.at(-1)).toBe("A\tB\nR1\nR2\n1\t22222222\nBody");

		// 2. Horizontal drag on continuation row 4 from `222` to `Body`: highlights and copies both `222` and `Body`.
		mouse("press", contRow, colOf(rows[contRow]!, "222"));
		mouse("drag", contRow, lastColOf(rows[contRow]!, "Body"));
		expect(inverseText(term!.rows()[contRow]!)).toBe("222Body");
		mouse("release", contRow, lastColOf(rows[contRow]!, "Body"));
		expect(copied.at(-1)).toBe("222\nBody");
	});

	it("keeps keyboard left/right stepping monotonic across wrapped tables and sibling columns in mixed <row> layouts", () => {
		// Scenarios 1, 2, 3: left wrapped table + right text (`row 3: │ 11111 │ 2 │ hello`, `row 4: │ 111   │   │ world`).
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<text basis={8}>{"R0\nR1\nR2\nhello world"}</text>
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const row3 = plain1.findIndex(line => line.includes("11111") && line.includes("hello"));
		const row4 = plain1.findIndex(line => line.includes("111") && line.includes("world"));
		expect(row3).toBeGreaterThan(0);
		expect(row4).toBe(row3 + 1);

		// 1. Anchor on continuation row `111`, Shift+Right through `2` and out of the table into row 4 `world` (never flips back to `hello`).
		mouse("press", row4, colOf(rows1[row4]!, "111"));
		mouse("release", row4, lastColOf(rows1[row4]!, "111"));
		expect(copied.at(-1)).toBe("111");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\nw");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\nwo");

		// 2. Anchor on table first row `11111` to `2`, Shift+Right exits at bottomRow (`world`) without dropping row 4 `111`.
		mouse("press", row3, colOf(rows1[row3]!, "11111"));
		mouse("release", row3, lastColOf(rows1[row3]!, "2"));
		expect(copied.at(-1)).toBe("11111111\t2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nw");

		// 3. Anchor on right first-row text `hello` (reversed), Shift+Left across `2` stays on row 3 (`11111`) without flipping forward to row 4 `111`.
		mouse("press", row3, lastColOf(rows1[row3]!, "hello"));
		mouse("release", row3, colOf(rows1[row3]!, "hello"));
		expect(copied.at(-1)).toBe("hello");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nhello");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nhello");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t2\nhello");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11\t2\nhello");
		// Shrinking back via Shift+Right also stays on row 3 without crossing the anchor on `hello`.
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("hello");

		// Scenario 4: left text + right wrapped table (`row 3: hello │ 11111 │ 2 │`, `row 4: world │ 111   │   │`).
		mountMain(
			() => (
				<row gap="sm">
					<text basis={8}>{"L0\nL1\nL2\nhello world"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const worldRow = plain2.findIndex(line => line.includes("world") && line.includes("111"));
		expect(worldRow).toBeGreaterThan(0);

		mouse("press", worldRow, colOf(rows2[worldRow]!, "world"));
		mouse("release", worldRow, lastColOf(rows2[worldRow]!, "world"));
		expect(copied.at(-1)).toBe("world");
		for (let i = 0; i < 4; i++) expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("world\n111");
		// Further Shift+Right must not jump up to row 3 `2` and reverse or invalidate the selection.
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("world\n111");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("world\n111");
		// Shrinking back via Shift+Left stays on row 4 without jumping up to row 3 `11111`.
		for (let i = 0; i < 3; i++) expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("world");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("worl");

		// Scenario 4b: with a block below `<row>`, Shift+Right past `111` advances cleanly onto the following row.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<text basis={8}>{"L0\nL1\nL2\nhello world"}</text>
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows2b = term!.rows();
		const plain2b = rows2b.map(plainTranscriptText);
		const worldRow2b = plain2b.findIndex(line => line.includes("world") && line.includes("111"));
		mouse("press", worldRow2b, colOf(rows2b[worldRow2b]!, "world"));
		mouse("release", worldRow2b, lastColOf(rows2b[worldRow2b]!, "world"));
		for (let i = 0; i < 6; i++) expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("world\n111\nA");

		// Scenario 5: anchor in col 1 (`22222`), Shift+Left across empty col 0 exits at topRow (`hello`) without flipping to row 4 `world`.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={8}>{"L0\nL1\nL2\nhello world"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n|  | 22222222 |"} />
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows3 = term!.rows();
		const plain3 = rows3.map(plainTranscriptText);
		const emptyRow3 = plain3.findIndex(line => line.includes("hello") && line.includes("22222"));
		expect(emptyRow3).toBeGreaterThan(0);
		const twoStart = colOf(rows3[emptyRow3]!, "22222");
		mouse("press", emptyRow3, twoStart + 1);
		mouse("release", emptyRow3, twoStart);
		expect(copied.at(-1)).toBe("22");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("22");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("\t22");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("o\n\t22");
	});

	it("skips mid-row decorative rows and handles sibling blank lines in paintRow column-crossing checks", () => {
		// 1. Mid-row pure-ANSI decorative row between right-only row 0 (`hello`) and multi-column row 2 (`L2` + `superlongword...`).
		mountMain(
			() => (
				<row gap="sm">
					<col basis={6}>
						<spacer size="md" />
						<text>{"L2"}</text>
					</col>
					<text basis={16}>{"\x1b[31mhello            superlongwordwithoutspaces\x1b[0m"}</text>
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		expect(plain1[0]!.trim()).toBe("hello");
		expect(plain1[1]!.trim()).toBe("");
		expect(plain1[2]!).toContain("L2");
		mouse("press", 0, colOf(rows1[0]!, "hello"));
		mouse("release", 2, lastColOf(rows1[2]!, "L2"));
		expect(copied.at(-1)).toBe("hello\nL2");

		// 2. Sibling BLANK_LINE_ROW on row 1 alongside a pure-ANSI transition row must rewrite row 0's join to newline and preserve `\n\n`.
		mountMain(
			() => (
				<row gap="sm">
					<col basis={6}>
						<text>{"\n\nL2"}</text>
					</col>
					<text basis={16}>{"\x1b[31mhello            superlongwordwithoutspaces\x1b[0m"}</text>
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		expect(plain2[0]!.trim()).toBe("hello");
		expect(plain2[1]!.trim()).toBe("");
		expect(plain2[2]!).toContain("L2");
		mouse("press", 0, colOf(rows2[0]!, "hello"));
		mouse("release", 2, lastColOf(rows2[2]!, "L2"));
		expect(copied.at(-1)).toBe("hello\n\nL2");

		// 3. Same sole owner resuming after a mid-row decorative row still preserves soft-wrap joining.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0"}</text>
					<col basis={16}>
						<text>{"R0"}</text>
						<text>{"\x1b[31mhello            superlongwordwithoutspaces\x1b[0m"}</text>
					</col>
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows3 = term!.rows();
		const plain3 = rows3.map(plainTranscriptText);
		const helloRow = plain3.findIndex(line => line.includes("hello"));
		const superRow = plain3.findIndex(line => line.includes("superlongword"));
		expect(helloRow).toBe(1);
		expect(superRow).toBe(3);
		mouse("press", helloRow, colOf(rows3[helloRow]!, "hello"));
		mouse("release", superRow, lastColOf(rows3[superRow]!, "superlongwordwit"));
		expect(copied.at(-1)).toBe("hello            superlongwordwit");
	});

	it("preserves table columns when stepping left/right back across side-by-side wrapped tables", () => {
		// 1. Anchor in left wrapped table T1, step right into T2 continuation row, then step left back into T1 without dropping col B (`2`).
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
				</row>
			),
			{ columns: 32, rows: 12 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const row3 = plain1.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("33333") && line.includes("4"),
		);
		const row4 = plain1.findIndex(line => line.includes("111") && line.includes("333") && !line.includes("11111"));
		expect(row3).toBeGreaterThan(0);
		expect(row4).toBe(row3 + 1);

		mouse("press", row3, colOf(rows1[row3]!, "11111"));
		mouse("release", row3, lastColOf(rows1[row3]!, "2"));
		expect(copied.at(-1)).toBe("11111111\t2");

		// Step right out of T1 into T2(1,0) on row 4 (`333` start), then step back left into T1(1,1) end (`2`).
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333");

		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2");

		// Continuing left shrinks T1(1,1) cleanly, and stepping right past the end of T2 at document end retains T2(1,0).
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111");

		for (let i = 0; i < 5; i++) expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333");
		// Extra right steps at document end reach earlier-row T2(1,1) (`4`) without losing T2(1,0), hold at end, and shrink cleanly on left.
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333\t4");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n3333333");

		// 2. Symmetric scenario: anchor in right wrapped table T2(1,1) with empty T2(1,0); stepping left into T1(1,1) and back right enters T2(1,0) without skipping it.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<md basis={13} text={"| C | D |\n|---|---|\n|  | 44444444 |"} />
				</row>
			),
			{ columns: 32, rows: 12 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const symRow3 = plain2.findIndex(line => line.includes("11111") && line.includes("2") && line.includes("44444"));
		const symRow4 = plain2.findIndex(line => line.includes("111") && line.includes("444") && !line.includes("11111"));
		expect(symRow3).toBeGreaterThan(0);
		expect(symRow4).toBe(symRow3 + 1);

		const fourStart = colOf(rows2[symRow3]!, "44444");
		mouse("press", symRow3, fourStart + 1);
		mouse("release", symRow3, fourStart);
		expect(copied.at(-1)).toBe("44");

		// Step left into empty T2(1,0), exit T2 onto T1(1,1) end, then select `2`.
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("44");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("\t44");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\n\t44");

		// Step right back across T1(1,1) -> T2(1,0) -> T2(1,1) without skipping empty T2(1,0).
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("\t44");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("44");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("44");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("4");

		// Continuation-row reverse selection from T2(1,1) `444` to T1(1,0) `111` shrinks monotonically on row 4 without jumping back to row 3.
		mouse("press", symRow4, lastColOf(rows2[symRow4]!, "444"));
		mouse("release", symRow4, lastColOf(rows2[symRow4]!, "111"));
		expect(copied.at(-1)).toBe("1\t2\n444");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\n444");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("444");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("44");
	});

	it("preserves non-table segment identity at document boundaries next to empty <table /> cells", () => {
		// 1. Document end: left text next to empty `<table />` cell with both `gap="sm"` and zero gap.
		for (const gap of ["sm", undefined] as const) {
			mountMain(
				() => (
					<row gap={gap}>
						<text basis={5}>{"L0\nL1\nhello"}</text>
						<table cols={[{ id: "a", head: "A" }]} rows={[{ id: "r1", cells: { a: "" } }]} />
					</row>
				),
				{ columns: 20, rows: 8 },
			);
			const rows = term!.rows();
			const helloRow = rows.map(plainTranscriptText).findIndex(line => line.includes("hello"));
			expect(helloRow).toBe(2);

			// Single right at document end followed by left must immediately shrink `hello` -> `hell`.
			mouse("press", helloRow, colOf(rows[helloRow]!, "hello"));
			mouse("release", helloRow, lastColOf(rows[helloRow]!, "hello"));
			expect(copied.at(-1)).toBe("hello");
			expect(term!.backend.extendSelection("right")).toBe(true);
			expect(term!.backend.copySelection()).toBe(true);
			expect(copied.at(-1)).toBe("hello");
			expect(term!.backend.extendSelection("left")).toBe(true);
			expect(term!.backend.copySelection()).toBe(true);
			expect(copied.at(-1)).toBe("hell");

			// Repeated right at document end followed by left must also immediately shrink `hello` -> `hell`.
			mouse("press", helloRow, colOf(rows[helloRow]!, "hello"));
			mouse("release", helloRow, lastColOf(rows[helloRow]!, "hello"));
			expect(term!.backend.extendSelection("right")).toBe(true);
			expect(term!.backend.extendSelection("right")).toBe(true);
			expect(term!.backend.copySelection()).toBe(true);
			expect(copied.at(-1)).toBe("hello");
			expect(term!.backend.extendSelection("left")).toBe(true);
			expect(term!.backend.copySelection()).toBe(true);
			expect(copied.at(-1)).toBe("hell");
		}

		// 2. Document start: empty `<table />` header cell on row 0 next to right text with both `gap="sm"` and zero gap.
		for (const gap of ["sm", undefined] as const) {
			mountMain(
				() => (
					<row gap={gap}>
						<table cols={[{ id: "a", head: "" }]} rows={[{ id: "r1", cells: { a: "x" } }]} />
						<text basis={5}>{"hello\nL1\nL2"}</text>
					</row>
				),
				{ columns: 20, rows: 8 },
			);
			const rows = term!.rows();
			const helloRow = rows.map(plainTranscriptText).findIndex(line => line.includes("hello"));
			expect(helloRow).toBe(0);

			mouse("press", helloRow, lastColOf(rows[helloRow]!, "hello"));
			mouse("release", helloRow, colOf(rows[helloRow]!, "hello"));
			expect(copied.at(-1)).toBe("hello");
			expect(term!.backend.extendSelection("left")).toBe(true);
			expect(term!.backend.copySelection()).toBe(true);
			expect(copied.at(-1)).toBe("hello");
			expect(term!.backend.extendSelection("right")).toBe(true);
			expect(term!.backend.copySelection()).toBe(true);
			expect(copied.at(-1)).toBe("ello");

			mouse("press", helloRow, lastColOf(rows[helloRow]!, "hello"));
			mouse("release", helloRow, colOf(rows[helloRow]!, "hello"));
			expect(term!.backend.extendSelection("left")).toBe(true);
			expect(term!.backend.extendSelection("left")).toBe(true);
			expect(term!.backend.copySelection()).toBe(true);
			expect(copied.at(-1)).toBe("hello");
			expect(term!.backend.extendSelection("right")).toBe(true);
			expect(term!.backend.copySelection()).toBe(true);
			expect(copied.at(-1)).toBe("ello");
		}
	});

	it("skips anchor and reverse-column wrapped table segments when stepping across continuation rows", () => {
		// Scenario 1a: side-by-side wrapped tables with a following block (`After`) — forward Shift+Right never collapses to T1(1,0).
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 32, rows: 14 },
		);
		const rows1a = term!.rows();
		const plain1a = rows1a.map(plainTranscriptText);
		const s1aRow3 = plain1a.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("33333") && line.includes("4"),
		);
		expect(s1aRow3).toBeGreaterThan(0);

		mouse("press", s1aRow3, colOf(rows1a[s1aRow3]!, "11111"));
		mouse("release", s1aRow3, lastColOf(rows1a[s1aRow3]!, "4"));
		expect(copied.at(-1)).toBe("11111\t2\n33333333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333\t4\n");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333\t4\nA");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333\t4\nAf");

		// Scenario 1b: side-by-side wrapped tables at document end — forward Shift+Right holds position and immediate Shift+Left shrinks `4`.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
				</row>
			),
			{ columns: 32, rows: 12 },
		);
		const rows1b = term!.rows();
		const plain1b = rows1b.map(plainTranscriptText);
		const s1bRow3 = plain1b.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("33333") && line.includes("4"),
		);
		expect(s1bRow3).toBeGreaterThan(0);

		mouse("press", s1bRow3, colOf(rows1b[s1bRow3]!, "11111"));
		mouse("release", s1bRow3, lastColOf(rows1b[s1bRow3]!, "4"));
		expect(copied.at(-1)).toBe("11111\t2\n33333333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111\t2\n33333333\t4");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111\t2\n33333333");

		// Scenario 2a: side-by-side wrapped tables reverse Shift+Left — skips T2 and T1(1,1) on row 3, enters T1(1,0), then reaches header `T1(0,1)` (`B`) and `Before`.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<md basis={13} text={"| C | D |\n|---|---|\n|  | 44444444 |"} />
					</row>
				</col>
			),
			{ columns: 32, rows: 14 },
		);
		const rows2a = term!.rows();
		const plain2a = rows2a.map(plainTranscriptText);
		const s2aRow4 = plain2a.findIndex(
			line => line.includes("111") && line.includes("444") && !line.includes("11111"),
		);
		expect(s2aRow4).toBeGreaterThan(0);

		mouse("press", s2aRow4, lastColOf(rows2a[s2aRow4]!, "444"));
		mouse("release", s2aRow4, colOf(rows2a[s2aRow4]!, "111"));
		expect(copied.at(-1)).toBe("111\t2\n444");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\n\t44444444");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1111\t2\n\t44444444");
		for (let i = 0; i < 4; i++) expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n\t44444444");
		// Stepping past row 3 into row 1 (`D` -> `C` -> `B` -> `A`) and onto `Before` keeps the selection active and reaches `Before`.
		for (let i = 0; i < 6; i++) expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("B\nC\tD\n11111111\t2\n\t44444444");
		for (let i = 0; i < 4; i++) expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("e\nA\tB\nC\tD\n11111111\t2\n\t44444444");

		// Scenario 2b: side-by-side wrapped Markdown headers at document start — reverse Shift+Left holds at row 1 start without jumping back into T2.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| 11111111 | 2 |\n|---|---|\n| x | y |"} />
					<md basis={13} text={"|  | 44444444 |\n|---|---|\n| p | q |"} />
				</row>
			),
			{ columns: 32, rows: 10 },
		);
		const rows2b = term!.rows();
		const plain2b = rows2b.map(plainTranscriptText);
		const s2bRow2 = plain2b.findIndex(
			line => line.includes("111") && line.includes("444") && !line.includes("11111"),
		);
		expect(s2bRow2).toBe(2);

		mouse("press", s2bRow2, lastColOf(rows2b[s2bRow2]!, "444"));
		mouse("release", s2bRow2, colOf(rows2b[s2bRow2]!, "111"));
		expect(copied.at(-1)).toBe("111\t2\n444");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\n\t44444444");
		for (let i = 0; i < 7; i++) expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n\t44444444");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1111111\t2\n\t44444444");

		// Scenario 3a: left wrapped table + right text (`hello` / `world`) — forward Shift+Right skips T1 on row 4 into `world`.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<text basis={8}>{"R0\nR1\nR2\nhello world"}</text>
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows3a = term!.rows();
		const plain3a = rows3a.map(plainTranscriptText);
		const s3aRow3 = plain3a.findIndex(line => line.includes("11111") && line.includes("hello"));
		expect(s3aRow3).toBeGreaterThan(0);

		mouse("press", s3aRow3, colOf(rows3a[s3aRow3]!, "11111"));
		mouse("release", s3aRow3, lastColOf(rows3a[s3aRow3]!, "hello"));
		expect(copied.at(-1)).toBe("11111\t2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nw");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nwo");

		// Scenario 3b: left wrapped table + 1-line right text + following block (`After`) — skips continuation row 4 completely into `After`.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<text basis={8}>{"R0\nR1\nR2\nhello"}</text>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows3b = term!.rows();
		const plain3b = rows3b.map(plainTranscriptText);
		const s3bRow3 = plain3b.findIndex(line => line.includes("11111") && line.includes("hello"));
		expect(s3bRow3).toBeGreaterThan(0);

		mouse("press", s3bRow3, colOf(rows3b[s3bRow3]!, "11111"));
		mouse("release", s3bRow3, lastColOf(rows3b[s3bRow3]!, "hello"));
		expect(copied.at(-1)).toBe("11111\t2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\n");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nA");

		// Scenario 3c: left wrapped table + 1-line right text at document end — Shift+Right holds `hello` segment and immediate Shift+Left shrinks `hello` -> `hell`.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<text basis={8}>{"R0\nR1\nR2\nhello"}</text>
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows3c = term!.rows();
		const plain3c = rows3c.map(plainTranscriptText);
		const s3cRow3 = plain3c.findIndex(line => line.includes("11111") && line.includes("hello"));
		expect(s3cRow3).toBeGreaterThan(0);

		mouse("press", s3cRow3, colOf(rows3c[s3cRow3]!, "11111"));
		mouse("release", s3cRow3, lastColOf(rows3c[s3cRow3]!, "hello"));
		expect(copied.at(-1)).toBe("11111\t2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111\t2\nhello");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111\t2\nhell");

		// Scenario 4a: left text (`hello` / `world`) + right wrapped table — reverse Shift+Left skips T on row 3 into `hello` without flipping across anchor.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={8}>{"L0\nL1\nL2\nhello world"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows4a = term!.rows();
		const plain4a = rows4a.map(plainTranscriptText);
		const s4aRow4 = plain4a.findIndex(line => line.includes("world") && line.includes("111"));
		expect(s4aRow4).toBeGreaterThan(0);

		mouse("press", s4aRow4, lastColOf(rows4a[s4aRow4]!, "111"));
		mouse("release", s4aRow4, colOf(rows4a[s4aRow4]!, "world"));
		expect(copied.at(-1)).toBe("world\n111");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\nworld");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("o\n11111111\nworld");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("lo\n11111111\nworld");

		// Scenario 4b: left text only on continuation row 2 + right wrapped Markdown header at document start — reverse Shift+Left skips row 1 and holds `world` without flipping.
		mountMain(
			() => (
				<row gap="sm">
					<col basis={8}>
						<spacer size="md" />
						<text>{"world"}</text>
					</col>
					<md basis={13} text={"| 11111111 | 2 |\n|---|---|\n| x | y |"} />
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows4b = term!.rows();
		const plain4b = rows4b.map(plainTranscriptText);
		const s4bRow2 = plain4b.findIndex(line => line.includes("world") && line.includes("111"));
		expect(s4bRow2).toBe(2);

		mouse("press", s4bRow2, lastColOf(rows4b[s4bRow2]!, "111"));
		mouse("release", s4bRow2, colOf(rows4b[s4bRow2]!, "world"));
		expect(copied.at(-1)).toBe("world\n111");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("world\n111");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("orld\n111");

		// Non-table anchor above/below a mixed wrapped table row also preserves already-selected table columns across continuation rows.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<text basis={8}>{"R0\nR1\nR2\nhello world"}</text>
					</row>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows5 = term!.rows();
		const plain5 = rows5.map(plainTranscriptText);
		const s5RowBefore = plain5.findIndex(line => line.includes("Before"));
		const s5RowHello = plain5.findIndex(line => line.includes("11111") && line.includes("hello"));
		expect(s5RowBefore).toBe(0);
		expect(s5RowHello).toBeGreaterThan(0);

		mouse("press", s5RowBefore, colOf(rows5[s5RowBefore]!, "Before"));
		mouse("release", s5RowHello, lastColOf(rows5[s5RowHello]!, "hello"));
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111\t2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111111\t2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111111\t2\nhello\nw");

		mountMain(
			() => (
				<col>
					<row gap="sm">
						<text basis={8}>{"L0\nL1\nL2\nhello world"}</text>
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows6 = term!.rows();
		const plain6 = rows6.map(plainTranscriptText);
		const s6RowWorld = plain6.findIndex(line => line.includes("world") && line.includes("111"));
		const s6RowAfter = plain6.findIndex(line => line.includes("After"));
		expect(s6RowWorld).toBeGreaterThan(0);
		expect(s6RowAfter).toBeGreaterThan(s6RowWorld);

		mouse("press", s6RowAfter, lastColOf(rows6[s6RowAfter]!, "After"));
		mouse("release", s6RowWorld, colOf(rows6[s6RowWorld]!, "world"));
		expect(copied.at(-1)).toBe("world\n111\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nworld\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("o\n11111111\t2\nworld\nAfter");
	});

	it("skips anchor and already-collected continuation table segments on same-row steps and line-start/line-end", () => {
		// 1a & 1b: left text + right wrapped table + After — forward Shift+Right from row 4 `world` skips anchor table row without flipping or collapsing.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<text basis={8}>{"L0\nL1\nL2\nhello world"}</text>
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const r1Row3 = plain1.findIndex(line => line.includes("hello") && line.includes("11111") && line.includes("2"));
		const r1Row4 = plain1.findIndex(
			line => line.includes("world") && line.includes("111") && !line.includes("11111"),
		);
		expect(r1Row3).toBeGreaterThan(0);
		expect(r1Row4).toBe(r1Row3 + 1);

		// 1a: anchor on right table `T(1,1)` (`2`), caret at `world` end -> Shift+Right skips `T(1,0)` onto `After`.
		mouse("press", r1Row3, colOf(rows1[r1Row3]!, "2"));
		mouse("release", r1Row4, lastColOf(rows1[r1Row4]!, "world"));
		expect(copied.at(-1)).toBe("2\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nworld\n");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nworld\nA");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nworld\nAf");

		// 1b: anchor on right table `T(1,0)` (`11111`), caret at `world` end -> Shift+Right preserves `\t2` and `world`.
		mouse("press", r1Row3, colOf(rows1[r1Row3]!, "11111"));
		mouse("release", r1Row4, lastColOf(rows1[r1Row4]!, "world"));
		expect(copied.at(-1)).toBe("11111\t2\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nworld\n");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nworld\nA");

		// 4a: anchor on right table `T(1,1)` (`2`), caret at `wo` -> Shift+End stops before skipped table at `world` end.
		const worldStart1 = colOf(rows1[r1Row4]!, "world");
		mouse("press", r1Row3, colOf(rows1[r1Row3]!, "2"));
		mouse("release", r1Row4, worldStart1 + 1);
		expect(copied.at(-1)).toBe("2\nwo");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nworld");

		// 1c & 2b: side-by-side wrapped tables — forward Shift+Right from T2(1,1)->T1(1,0) and reverse Shift+Left from T1(1,0)->T2(1,0).
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
				</row>
			),
			{ columns: 32, rows: 12 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const r2Row3 = plain2.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("33333") && line.includes("4"),
		);
		const r2Row4 = plain2.findIndex(line => line.includes("111") && line.includes("333") && !line.includes("11111"));
		expect(r2Row3).toBeGreaterThan(0);
		expect(r2Row4).toBe(r2Row3 + 1);

		// 1c: anchor at T2(1,1) (`4`), caret at T1(1,0) (`111`) -> Shift+Right skips T2 on row 4 and holds at doc end.
		mouse("press", r2Row3, colOf(rows2[r2Row3]!, "4"));
		mouse("release", r2Row4, lastColOf(rows2[r2Row4]!, "111"));
		expect(copied.at(-1)).toBe("4\n111");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("4\n111");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("4\n11");

		// 2b: reverse drag from T1(1,0) (`111`) to T2(1,0) (`33333`) -> Shift+Left skips T1 on row 3 into header row without flipping or deactivating.
		mouse("press", r2Row4, lastColOf(rows2[r2Row4]!, "111"));
		mouse("release", r2Row3, colOf(rows2[r2Row3]!, "33333"));
		expect(copied.at(-1)).toBe("33333\t4\n111");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\n33333\t4");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("D\n11111111\n33333\t4");

		// 2a & 4b: Before + left wrapped table + right text — reverse Shift+Left and Shift+Home from row 4 `hello` skip anchor table.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<text basis={8}>{"R0\nR1\nR2\nhello world"}</text>
					</row>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows3 = term!.rows();
		const plain3 = rows3.map(plainTranscriptText);
		const r3Row4 = plain3.findIndex(line => line.includes("11111") && line.includes("2") && line.includes("hello"));
		const r3Row5 = plain3.findIndex(
			line => line.includes("111") && line.includes("world") && !line.includes("11111"),
		);
		expect(r3Row4).toBeGreaterThan(0);
		expect(r3Row5).toBe(r3Row4 + 1);

		// 2a: reverse drag from T(1,0) (`111`) to `hello` start -> Shift+Left stays active and steps onto `R2`.
		mouse("press", r3Row5, lastColOf(rows3[r3Row5]!, "111"));
		mouse("release", r3Row4, colOf(rows3[r3Row4]!, "hello"));
		expect(copied.at(-1)).toBe("hello\n111");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\nhello");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\n11111111\nhello");

		// 4b: anchor on T(1,0) (`111`), caret at `llo` -> Shift+Home stops before skipped table at `hello` start.
		const helloStart3 = colOf(rows3[r3Row4]!, "hello");
		mouse("press", r3Row5, lastColOf(rows3[r3Row5]!, "111"));
		mouse("release", r3Row4, helloStart3 + 2);
		expect(copied.at(-1)).toBe("llo\n111");
		expect(term!.backend.extendSelection("line-start")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("hello\n111");

		// 3a & 4c: Before + left text + right wrapped table + After — non-table anchor preserves `\t2` and `world` on Shift+Right and Shift+End.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<text basis={8}>{"L0\nL1\nL2\nhello world"}</text>
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 16 },
		);
		const rows4 = term!.rows();
		const plain4 = rows4.map(plainTranscriptText);
		const r4Before = plain4.findIndex(line => line.includes("Before"));
		const r4World = plain4.findIndex(
			line => line.includes("world") && line.includes("111") && !line.includes("11111"),
		);
		expect(r4Before).toBe(0);
		expect(r4World).toBeGreaterThan(r4Before);

		mouse("press", r4Before, colOf(rows4[r4Before]!, "Before"));
		mouse("release", r4World, lastColOf(rows4[r4World]!, "world"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nhello\n11111\t2\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nhello\n11111111\t2\nworld\n");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nhello\n11111111\t2\nworld\nA");

		// 4c: anchor at `Before`, caret at `wo` -> Shift+End stops at `world` end without losing `\t2`.
		const worldStart4 = colOf(rows4[r4World]!, "world");
		mouse("press", r4Before, colOf(rows4[r4Before]!, "Before"));
		mouse("release", r4World, worldStart4 + 1);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nhello\n11111\t2\nwo");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nhello\n11111\t2\nworld");

		// 3b: Before + left wrapped table + right text + After — reverse drag from `After` to `hello` preserves `111` and `hello` on Shift+Left.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<text basis={8}>{"R0\nR1\nR2\nhello world"}</text>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 16 },
		);
		const rows5 = term!.rows();
		const plain5 = rows5.map(plainTranscriptText);
		const r5Hello = plain5.findIndex(line => line.includes("11111") && line.includes("hello"));
		const r5After = plain5.findIndex(line => line.includes("After"));
		expect(r5Hello).toBeGreaterThan(0);
		expect(r5After).toBeGreaterThan(r5Hello);

		mouse("press", r5After, lastColOf(rows5[r5After]!, "After"));
		mouse("release", r5Hello, colOf(rows5[r5Hello]!, "hello"));
		expect(copied.at(-1)).toBe("hello\n111\nworld\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nworld\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\n11111111\t2\nhello\nworld\nAfter");

		// 3c: Before + single-column left wrapped table T1 + two-column right wrapped table T2 + After — Shift+Right from T1 continuation skips already-collected T2 continuation.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={9} text={"| A |\n|---|\n| 11111111 |"} />
						<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 16 },
		);
		const rows6 = term!.rows();
		const plain6 = rows6.map(plainTranscriptText);
		const r6Before = plain6.findIndex(line => line.includes("Before"));
		const r6Cont = plain6.findIndex(line => line.includes("111") && line.includes("333") && !line.includes("11111"));
		expect(r6Before).toBe(0);
		expect(r6Cont).toBeGreaterThan(r6Before);

		mouse("press", r6Before, colOf(rows6[r6Before]!, "Before"));
		mouse("release", r6Cont, lastColOf(rows6[r6Cont]!, "111"));
		expect(copied.at(-1)).toBe("Before\nA\nC\tD\n11111111\n33333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\nC\tD\n11111111\n33333333\t4\n");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\nC\tD\n11111111\n33333333\t4\nA");
	});

	it("prevents reverse-row table column jumps and filters skipped continuation rows during up/down selection extension", () => {
		// 1. Forward Shift+Right across side-by-side wrapped tables with `Before` anchor never jumps docRow backwards to clip T1 continuation.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 32, rows: 16 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const r1Before = plain1.findIndex(line => line.includes("Before"));
		const r1DataTop = plain1.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("33333") && line.includes("4"),
		);
		expect(r1Before).toBe(0);
		expect(r1DataTop).toBeGreaterThan(r1Before);

		mouse("press", r1Before, colOf(rows1[r1Before]!, "Before"));
		mouse("release", r1DataTop, lastColOf(rows1[r1DataTop]!, "2"));
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2");
		for (let i = 0; i < 4; i++) expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n33333333");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n33333333\t4\n");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n33333333\t4\nA");

		// 2. Reverse Shift+Left across left wrapped table with `After` anchor keeps docRow on row 4 so right sibling `hello` is never erased.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<text basis={8}>{"R0\nR1\nR2\nhello world"}</text>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 16 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const r2DataTop = plain2.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("hello"),
		);
		const r2After = plain2.findIndex(line => line.includes("After"));
		expect(r2DataTop).toBeGreaterThan(0);
		expect(r2After).toBeGreaterThan(r2DataTop);

		mouse("press", r2After, lastColOf(rows2[r2After]!, "After"));
		mouse("release", r2DataTop, colOf(rows2[r2DataTop]!, "2"));
		expect(copied.at(-1)).toBe("2\nhello\nworld\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\nhello\nworld\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1111\t2\nhello\nworld\nAfter");
		for (let i = 0; i < 4; i++) expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nworld\nAfter");

		// 3a. Shift+Down skips a continuation row whose only segments belong to the anchor table and lands on `After` without dropping `hello`.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<text basis={8}>{"R0\nR1\nR2\nhello"}</text>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows3a = term!.rows();
		const plain3a = rows3a.map(plainTranscriptText);
		const r3aRow3 = plain3a.findIndex(line => line.includes("11111") && line.includes("hello"));
		expect(r3aRow3).toBeGreaterThan(0);

		mouse("press", r3aRow3, colOf(rows3a[r3aRow3]!, "11111"));
		mouse("release", r3aRow3, lastColOf(rows3a[r3aRow3]!, "hello"));
		expect(copied.at(-1)).toBe("11111\t2\nhello");
		expect(term!.backend.extendSelection("down")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nAfter");

		// 3b. Shift+Down at document end when only skipped continuation rows follow holds position without dropping `hello`.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<text basis={8}>{"R0\nR1\nR2\nhello"}</text>
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows3b = term!.rows();
		const plain3b = rows3b.map(plainTranscriptText);
		const r3bRow3 = plain3b.findIndex(line => line.includes("11111") && line.includes("hello"));
		expect(r3bRow3).toBeGreaterThan(0);

		mouse("press", r3bRow3, colOf(rows3b[r3bRow3]!, "11111"));
		mouse("release", r3bRow3, lastColOf(rows3b[r3bRow3]!, "hello"));
		expect(copied.at(-1)).toBe("11111\t2\nhello");
		expect(term!.backend.extendSelection("down")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111\t2\nhello");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111\t2\nhell");

		// 3c. Symmetric Shift+Up skips an anchor-table-only top row onto `Before` and holds at document start when `Before` is absent.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<col basis={8}>
							<spacer size="md" />
							<text>{"world"}</text>
						</col>
						<md basis={13} text={"| 11111111 | 2 |\n|---|---|\n| x | y |"} />
					</row>
				</col>
			),
			{ columns: 30, rows: 12 },
		);
		const rows3c = term!.rows();
		const plain3c = rows3c.map(plainTranscriptText);
		const r3cWorld = plain3c.findIndex(line => line.includes("world") && line.includes("111"));
		expect(r3cWorld).toBeGreaterThan(1);

		mouse("press", r3cWorld, lastColOf(rows3c[r3cWorld]!, "111"));
		mouse("release", r3cWorld, colOf(rows3c[r3cWorld]!, "world"));
		expect(copied.at(-1)).toBe("world\n111");
		expect(term!.backend.extendSelection("up")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\n11111111\nworld");

		mountMain(
			() => (
				<row gap="sm">
					<col basis={8}>
						<spacer size="md" />
						<text>{"world"}</text>
					</col>
					<md basis={13} text={"| 11111111 | 2 |\n|---|---|\n| x | y |"} />
				</row>
			),
			{ columns: 30, rows: 10 },
		);
		const rows3d = term!.rows();
		const plain3d = rows3d.map(plainTranscriptText);
		const r3dWorld = plain3d.findIndex(line => line.includes("world") && line.includes("111"));
		expect(r3dWorld).toBe(2);

		mouse("press", r3dWorld, lastColOf(rows3d[r3dWorld]!, "111"));
		mouse("release", r3dWorld, colOf(rows3d[r3dWorld]!, "world"));
		expect(copied.at(-1)).toBe("world\n111");
		expect(term!.backend.extendSelection("up")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("world\n111");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("orld\n111");

		// 3d. Shift+Down picks the nearest unskipped sibling segment on a continuation row when preferredColumn snaps to a skipped anchor table cell.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<text basis={6}>{"R0\nR1\nR2\nhello"}</text>
					<text basis={6}>{"S0\nS1\nS2\nS3\nworld"}</text>
				</row>
			),
			{ columns: 36, rows: 12 },
		);
		const rows3e = term!.rows();
		const plain3e = rows3e.map(plainTranscriptText);
		const r3eRow3 = plain3e.findIndex(line => line.includes("11111") && line.includes("hello"));
		expect(r3eRow3).toBeGreaterThan(0);

		mouse("press", r3eRow3, colOf(rows3e[r3eRow3]!, "11111"));
		mouse("release", r3eRow3, colOf(rows3e[r3eRow3]!, "hello"));
		expect(copied.at(-1)).toBe("11111\t2\nh");
		expect(term!.backend.extendSelection("down")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello S3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello S3\nw");
	});

	it("continues past skipped middle wrapped tables on line-start/line-end in three-column mixed <row> layouts", () => {
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<text basis={6}>{"L0\nL1\nL2\nL3\nL4"}</text>
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<text basis={6}>{"R0\nR1\nR2\nR3\nR4"}</text>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 36, rows: 16 },
		);
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const rBefore = plain.findIndex(line => line.includes("Before"));
		const rRow4 = plain.findIndex(line => line.includes("L3") && line.includes("11111") && line.includes("R3"));
		const rRow5 = plain.findIndex(
			line => line.includes("L4") && line.includes("111") && !line.includes("11111") && line.includes("R4"),
		);
		const rAfter = plain.findIndex(line => line.includes("After"));
		expect(rBefore).toBe(0);
		expect(rRow4).toBeGreaterThan(rBefore);
		expect(rRow5).toBe(rRow4 + 1);
		expect(rAfter).toBeGreaterThan(rRow5);

		// Forward Shift+End from `L` on row 5 skips the middle continuation table and extends to `R4` end.
		mouse("press", rBefore, colOf(rows[rBefore]!, "Before"));
		mouse("release", rRow5, colOf(rows[rRow5]!, "L4"));
		expect(copied.at(-1)).toBe("Before\nL0 R0\nL1\nA\tB\nR1\nL2 R2\nL3\n11111\t2\nR3\nL");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0 R0\nL1\nA\tB\nR1\nL2 R2\nL3\n11111111\t2\nR3\nL4\nR4");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0 R0\nL1\nA\tB\nR1\nL2 R2\nL3\n11111111\t2\nR3\nL4\nR4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0 R0\nL1\nA\tB\nR1\nL2 R2\nL3\n11111111\t2\nR3\nL4\nR4\nA");

		// Reverse Shift+Home from `3` of `R3` on row 4 skips the middle table and extends to `L3` start.
		mouse("press", rAfter, lastColOf(rows[rAfter]!, "After"));
		mouse("release", rRow4, lastColOf(rows[rRow4]!, "R3"));
		expect(copied.at(-1)).toBe("3\nL4\n111\nR4\nAfter");
		expect(term!.backend.extendSelection("line-start")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\nR3\nL4\nR4\nAfter");
		expect(term!.backend.extendSelection("line-start")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\nR3\nL4\nR4\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nL3\n11111111\t2\nR3\nL4\nR4\nAfter");
	});

	it("handles document-boundary fallbacks for mixed <row> wrapped tables without deadlocking keyboard selection", () => {
		// 1a. Document-end `blockReverseColJump` in side-by-side wrapped tables selects right table column 1 (`4`) and holds cleanly.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
					</row>
				</col>
			),
			{ columns: 32, rows: 14 },
		);
		const rows1a = term!.rows();
		const plain1a = rows1a.map(plainTranscriptText);
		const r1aBefore = plain1a.findIndex(line => line.includes("Before"));
		const r1aDataTop = plain1a.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("33333") && line.includes("4"),
		);
		expect(r1aBefore).toBe(0);
		expect(r1aDataTop).toBeGreaterThan(r1aBefore);

		mouse("press", r1aBefore, colOf(rows1a[r1aBefore]!, "Before"));
		mouse("release", r1aDataTop, lastColOf(rows1a[r1aDataTop]!, "2"));
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2");
		for (let i = 0; i < 4; i++) expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n33333333");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n33333333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n33333333\t4");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111\t2\n33333333\t4");

		// 1b. Document-end `blockReverseColJump` in left text + multi-column right wrapped table steps through every trailing single-line column.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<text basis={8}>{"L0\nL1\nL2\nhello\nworld"}</text>
						<md basis={17} text={"| C | D | E |\n|---|---|---|\n| 33333333 | 4 | 5 |"} />
					</row>
				</col>
			),
			{ columns: 36, rows: 14 },
		);
		const rows1b = term!.rows();
		const plain1b = rows1b.map(plainTranscriptText);
		const r1bBefore = plain1b.findIndex(line => line.includes("Before"));
		const r1bCont = plain1b.findIndex(
			line => line.includes("world") && line.includes("333") && !line.includes("33333"),
		);
		expect(r1bBefore).toBe(0);
		expect(r1bCont).toBeGreaterThan(r1bBefore);

		mouse("press", r1bBefore, colOf(rows1b[r1bBefore]!, "Before"));
		mouse("release", r1bCont, lastColOf(rows1b[r1bCont]!, "333"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\tE\nL2\nhello\n33333333\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\tE\nL2\nhello\n33333333\t4\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\tE\nL2\nhello\n33333333\t4\t5\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\tE\nL2\nhello\n33333333\t4\t5\nworld");

		// 2. Document-start symmetric `blockReverseColJump` selects column 0 (`111`) on Shift+Left and holds cleanly.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<md basis={13} text={"| <br>111 | 2 |\n|---|---|\n| x | y |"} />
						<col basis={8}>
							<spacer size="sm" />
							<text>{"hello\nworld"}</text>
						</col>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const r2Top = plain2.findIndex(line => line.includes("2") && line.includes("hello"));
		const r2Cont = plain2.findIndex(line => line.includes("111") && line.includes("world"));
		const r2After = plain2.findIndex(line => line.includes("After"));
		expect(r2Top).toBe(1);
		expect(r2Cont).toBe(2);
		expect(r2After).toBeGreaterThan(r2Cont);

		mouse("press", r2After, lastColOf(rows2[r2After]!, "After"));
		mouse("release", r2Top, colOf(rows2[r2Top]!, "2"));
		expect(copied.at(-1)).toBe("2\nhello\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\nhello\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\nhello\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\nworld\nx\ty\nAfter");

		// 4b (same layout). Document-start reverse Shift+Left exiting wrapped table from row 2 `111` advances to topRow and includes `hello`.
		mouse("press", r2After, lastColOf(rows2[r2After]!, "After"));
		mouse("release", r2Cont, colOf(rows2[r2Cont]!, "111"));
		expect(copied.at(-1)).toBe("111\t2\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\nhello\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\nhello\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("111\t2\nworld\nx\ty\nAfter");

		// 3a & 4a. Document-end non-table exit (Shift+Right and Shift+End) and table-span exit (Shift+Right from row 4 `2`).
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<text basis={8}>{"L0\nL1\nL2\nhello\nworld"}</text>
						<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
					</row>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows3a = term!.rows();
		const plain3a = rows3a.map(plainTranscriptText);
		const r3aBefore = plain3a.findIndex(line => line.includes("Before"));
		const r3aTop = plain3a.findIndex(line => line.includes("hello") && line.includes("33333") && line.includes("4"));
		const r3aWorld = plain3a.findIndex(
			line => line.includes("world") && line.includes("333") && !line.includes("33333"),
		);
		expect(r3aBefore).toBe(0);
		expect(r3aTop).toBeGreaterThan(r3aBefore);
		expect(r3aWorld).toBe(r3aTop + 1);

		// 3a: from `world` end, Shift+Right falls back to outer non-anchor table column (`T(1,1)`) to capture `333` while keeping `4`.
		mouse("press", r3aBefore, colOf(rows3a[r3aBefore]!, "Before"));
		mouse("release", r3aWorld, lastColOf(rows3a[r3aWorld]!, "world"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333\t4\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333333\t4\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333333\t4\nworld");

		// 3a (line-end consistency at doc end): from `wo` and from `world` end, Shift+End reaches the same document-end boundary.
		const worldStart3a = colOf(rows3a[r3aWorld]!, "world");
		mouse("press", r3aBefore, colOf(rows3a[r3aBefore]!, "Before"));
		mouse("release", r3aWorld, worldStart3a + 1);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333\t4\nwo");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333333\t4\nworld");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333333\t4\nworld");

		// 4a: from row 4 `4` end (`docRow < curCell.bottomRow`), Shift+Right advances to bottomRow and includes `world`.
		mouse("press", r3aBefore, colOf(rows3a[r3aBefore]!, "Before"));
		mouse("release", r3aTop, lastColOf(rows3a[r3aTop]!, "4"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333333\t4\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333333\t4\nworld");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nC\tD\nL2\nhello\n33333333\t4");

		// 3b. Document-start non-table reverse exit (Shift+Left and Shift+Home) captures row 1 `11111\t2` and holds cleanly.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<md basis={13} text={"| 11111111 | 2 |\n|---|---|\n| x | y |"} />
						<col basis={8}>
							<spacer size="sm" />
							<text>{"hello\nworld"}</text>
						</col>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows3b = term!.rows();
		const plain3b = rows3b.map(plainTranscriptText);
		const r3bHello = plain3b.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("hello"),
		);
		const r3bAfter = plain3b.findIndex(line => line.includes("After"));
		expect(r3bHello).toBe(1);
		expect(r3bAfter).toBeGreaterThan(r3bHello);

		mouse("press", r3bAfter, lastColOf(rows3b[r3bAfter]!, "After"));
		mouse("release", r3bHello, colOf(rows3b[r3bHello]!, "hello"));
		expect(copied.at(-1)).toBe("hello\n111\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1111111\t2\nhello\nworld\nx\ty\nAfter");

		// 3b (line-start consistency at doc start): from `llo` and from `hello` start, Shift+Home reaches the same document-start boundary.
		const helloStart3b = colOf(rows3b[r3bHello]!, "hello");
		mouse("press", r3bAfter, lastColOf(rows3b[r3bAfter]!, "After"));
		mouse("release", r3bHello, helloStart3b + 2);
		expect(copied.at(-1)).toBe("llo\n111\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("line-start")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("line-start")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nhello\nworld\nx\ty\nAfter");

		// 3c. Document-end side-by-side single-column wrapped table + two-column wrapped table exits onto right table boundary without deadlocking.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={9} text={"| A |\n|---|\n| 11111111 |"} />
						<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
					</row>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows3c = term!.rows();
		const plain3c = rows3c.map(plainTranscriptText);
		const r3cBefore = plain3c.findIndex(line => line.includes("Before"));
		const r3cCont = plain3c.findIndex(
			line => line.includes("111") && line.includes("333") && !line.includes("11111"),
		);
		expect(r3cBefore).toBe(0);
		expect(r3cCont).toBeGreaterThan(r3cBefore);

		mouse("press", r3cBefore, colOf(rows3c[r3cBefore]!, "Before"));
		mouse("release", r3cCont, lastColOf(rows3c[r3cCont]!, "111"));
		expect(copied.at(-1)).toBe("Before\nA\nC\tD\n11111111\n33333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\nC\tD\n11111111\n33333333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\nC\tD\n11111111\n33333333\t4");

		// 3d. Document-start symmetric side-by-side two-column + single-column wrapped tables exits onto left table boundary cleanly.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<md basis={13} text={"| 11111111 | 2 |\n|---|---|\n| x | y |"} />
						<md basis={9} text={"| 33333333 |\n|---|\n| z |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows3d = term!.rows();
		const plain3d = rows3d.map(plainTranscriptText);
		const r3dTop = plain3d.findIndex(line => line.includes("11111") && line.includes("2") && line.includes("33333"));
		const r3dAfter = plain3d.findIndex(line => line.includes("After"));
		expect(r3dTop).toBe(1);
		expect(r3dAfter).toBeGreaterThan(r3dTop);

		mouse("press", r3dAfter, lastColOf(rows3d[r3dAfter]!, "After"));
		mouse("release", r3dTop, colOf(rows3d[r3dTop]!, "33333"));
		expect(copied.at(-1)).toBe("33333333\n111\nx\ty\nz\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333\nx\ty\nz\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333\nx\ty\nz\nAfter");

		// 3e. Document-end boundary fallback never re-enters `resolvedAnchor.table` (avoids collapsing into single-table isolation).
		mountMain(
			() => (
				<row gap="sm">
					<text basis={8}>{"L0\nL1\nL2\nhello\nworld"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
				</row>
			),
			{ columns: 30, rows: 12 },
		);
		const rows3e = term!.rows();
		const plain3e = rows3e.map(plainTranscriptText);
		const r3eTop = plain3e.findIndex(line => line.includes("hello") && line.includes("11111") && line.includes("2"));
		const r3eWorld = plain3e.findIndex(
			line => line.includes("world") && line.includes("111") && !line.includes("11111"),
		);
		expect(r3eTop).toBeGreaterThan(0);
		expect(r3eWorld).toBe(r3eTop + 1);

		mouse("press", r3eTop, colOf(rows3e[r3eTop]!, "2"));
		mouse("release", r3eWorld, lastColOf(rows3e[r3eWorld]!, "world"));
		expect(copied.at(-1)).toBe("2\nworld");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nworld");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nworld");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2\nworl");
	});

	it("exits 3+ row wrapped tables at span boundaries on blockReverseColJump without truncating selected columns", () => {
		// 1a. Forward expansion with right sibling R0..R5: exiting 3-row wrapped table from row 5 col 1 preserves row 6 (`11`) in col 0.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={21} text={"| A | B | C |\n|---|---|---|\n| 11111<br>11111<br>11 | 2222<br>2222 | 3 |"} />
						<text basis={6}>{"R0\nR1\nR2\nR3\nR4\nR5"}</text>
					</row>
				</col>
			),
			{ columns: 34, rows: 16 },
		);
		const rows1a = term!.rows();
		const plain1a = rows1a.map(plainTranscriptText);
		const r1aBefore = plain1a.findIndex(line => line.includes("Before"));
		const r1aRow5 = plain1a.findIndex(
			line => line.includes("11111") && line.includes("2222") && !line.includes("3") && line.includes("R4"),
		);
		expect(r1aBefore).toBe(0);
		expect(r1aRow5).toBeGreaterThan(r1aBefore);

		mouse("press", r1aBefore, colOf(rows1a[r1aBefore]!, "Before"));
		mouse("release", r1aRow5, lastColOf(rows1a[r1aRow5]!, "2222"));
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\tC\nR1\nR2\n11111 11111 11\t2222 2222\nR3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\tC\nR1\nR2\n11111 11111 11\t2222 2222\t3\nR3\nR4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\tC\nR1\nR2\n11111 11111 11\t2222 2222\t3\nR3\nR4\nR");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\tC\nR1\nR2\n11111 11111 11\t2222 2222\t3\nR3\nR4");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\tC\nR1\nR2\n11111 11111 11\t2222 2222\t3");

		// 1b. Forward expansion with left sibling L0..L5: with `After` exits via enterAdjacentRow(bottomRow, 1); at doc end falls back to col 2 then bottomRow.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<text basis={6}>{"L0\nL1\nL2\nL3\nL4\nL5"}</text>
						<md basis={21} text={"| A | B | C |\n|---|---|---|\n| 11111<br>11111<br>11 | 2222<br>2222 | 3 |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 34, rows: 16 },
		);
		const rows1b = term!.rows();
		const plain1b = rows1b.map(plainTranscriptText);
		const r1bBefore = plain1b.findIndex(line => line.includes("Before"));
		const r1bRow5 = plain1b.findIndex(
			line => line.includes("L4") && line.includes("11111") && line.includes("2222") && !line.includes("3"),
		);
		expect(r1bBefore).toBe(0);
		expect(r1bRow5).toBeGreaterThan(r1bBefore);

		mouse("press", r1bBefore, colOf(rows1b[r1bBefore]!, "Before"));
		mouse("release", r1bRow5, lastColOf(rows1b[r1bRow5]!, "2222"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\tC\nL2\nL3\n11111 11111 11\t2222 2222\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\tC\nL2\nL3\n11111 11111 11\t2222 2222\t3\nL4\nL5\n");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\tC\nL2\nL3\n11111 11111 11\t2222 2222\t3\nL4\nL5\nA");

		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<text basis={6}>{"L0\nL1\nL2\nL3\nL4\nL5"}</text>
						<md basis={21} text={"| A | B | C |\n|---|---|---|\n| 11111<br>11111<br>11 | 2222<br>2222 | 3 |"} />
					</row>
				</col>
			),
			{ columns: 34, rows: 16 },
		);
		const rows1bEnd = term!.rows();
		const plain1bEnd = rows1bEnd.map(plainTranscriptText);
		const r1bEndBefore = plain1bEnd.findIndex(line => line.includes("Before"));
		const r1bEndRow5 = plain1bEnd.findIndex(
			line => line.includes("L4") && line.includes("11111") && line.includes("2222") && !line.includes("3"),
		);
		mouse("press", r1bEndBefore, colOf(rows1bEnd[r1bEndBefore]!, "Before"));
		mouse("release", r1bEndRow5, lastColOf(rows1bEnd[r1bEndRow5]!, "2222"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\tC\nL2\nL3\n11111 11111 11\t2222 2222\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\tC\nL2\nL3\n11111 11111 11\t2222 2222\t3\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\tC\nL2\nL3\n11111 11111 11\t2222 2222\t3\nL4\nL5");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\tC\nL2\nL3\n11111 11111 11\t2222 2222\t3\nL4\nL5");

		// 1c. Same-table subsequent column with text on current row takes priority over exiting the table.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md
							basis={28}
							text={
								"| A | B | C | D |\n|---|---|---|---|\n| 11111<br>11111<br>11 | 2222<br>2222 | 3 | 4444<br>4444 |"
							}
						/>
						<text basis={6}>{"R0\nR1\nR2\nR3\nR4\nR5"}</text>
					</row>
				</col>
			),
			{ columns: 40, rows: 16 },
		);
		const rows1c = term!.rows();
		const plain1c = rows1c.map(plainTranscriptText);
		const r1cBefore = plain1c.findIndex(line => line.includes("Before"));
		const r1cRow5 = plain1c.findIndex(
			line =>
				line.includes("11111") &&
				line.includes("2222") &&
				!line.includes("3") &&
				line.includes("4444") &&
				line.includes("R4"),
		);
		expect(r1cBefore).toBe(0);
		expect(r1cRow5).toBeGreaterThan(r1cBefore);

		mouse("press", r1cBefore, colOf(rows1c[r1cBefore]!, "Before"));
		mouse("release", r1cRow5, lastColOf(rows1c[r1cRow5]!, "2222"));
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\tC\tD\nR1\nR2\n11111 11111 11\t2222 2222\nR3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\tC\tD\nR1\nR2\n11111 11111 11\t2222 2222\t3\t4444\nR3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\tC\tD\nR1\nR2\n11111 11111 11\t2222 2222\t3\t4444 4\nR3");

		// 1d. Reverse symmetric expansion with left sibling L1..L3 and right sibling R1..R3 preserves row 1 (`33333`) in col 2.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<col basis={6}>
							<spacer size="sm" />
							<text>{"L1\nL2\nL3"}</text>
						</col>
						<md basis={24} text={"| <br><br>1 | <br>22222222 | 333333333333 |\n|---|---|---|\n| x | y | z |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 36, rows: 16 },
		);
		const rows1d = term!.rows();
		const plain1d = rows1d.map(plainTranscriptText);
		const r1dRow2 = plain1d.findIndex(line => line.includes("L2") && line.includes("2222") && !line.includes("1"));
		const r1dAfter = plain1d.findIndex(line => line.includes("After"));
		expect(r1dRow2).toBe(2);
		expect(r1dAfter).toBeGreaterThan(r1dRow2);

		mouse("press", r1dAfter, lastColOf(rows1d[r1dAfter]!, "After"));
		mouse("release", r1dRow2, colOf(rows1d[r1dRow2]!, "2222"));
		expect(copied.at(-1)).toBe("22222222\t333333333333\nL3\nx\ty\tz\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\t333333333333\nL2\nL3\nx\ty\tz\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\n1\t22222222\t333333333333\nL2\nL3\nx\ty\tz\nAfter");

		// Reverse symmetric with right sibling R1..R3 at document start (without `Before`) and with `Before`.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<md basis={24} text={"| <br><br>1 | <br>22222222 | 333333333333 |\n|---|---|---|\n| x | y | z |"} />
						<col basis={6}>
							<spacer size="sm" />
							<text>{"R1\nR2\nR3"}</text>
						</col>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 36, rows: 16 },
		);
		const rows1dRight = term!.rows();
		const plain1dRight = rows1dRight.map(plainTranscriptText);
		const r1dRightRow2 = plain1dRight.findIndex(
			line => line.includes("R2") && line.includes("2222") && !line.includes("1"),
		);
		const r1dRightAfter = plain1dRight.findIndex(line => line.includes("After"));
		expect(r1dRightRow2).toBe(2);
		mouse("press", r1dRightAfter, lastColOf(rows1dRight[r1dRightAfter]!, "After"));
		mouse("release", r1dRightRow2, colOf(rows1dRight[r1dRightRow2]!, "2222"));
		expect(copied.at(-1)).toBe("22222222\t333333333333\nR2\nR3\nx\ty\tz\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\t333333333333\nR2\nR3\nx\ty\tz\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\t333333333333\nR1\nR2\nR3\nx\ty\tz\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\t333333333333\nR1\nR2\nR3\nx\ty\tz\nAfter");

		// Reverse symmetric with right sibling R1..R3 and `Before` above exits via enterAdjacentRow(topRow, -1) onto `Before`.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={24} text={"| <br><br>1 | <br>22222222 | 333333333333 |\n|---|---|---|\n| x | y | z |"} />
						<col basis={6}>
							<spacer size="sm" />
							<text>{"R1\nR2\nR3"}</text>
						</col>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 36, rows: 16 },
		);
		const rows1dBefore = term!.rows();
		const plain1dBefore = rows1dBefore.map(plainTranscriptText);
		const r1dBeforeRow2 = plain1dBefore.findIndex(
			line => line.includes("R2") && line.includes("2222") && !line.includes("1"),
		);
		const r1dBeforeAfter = plain1dBefore.findIndex(line => line.includes("After"));
		expect(r1dBeforeRow2).toBe(3);
		mouse("press", r1dBeforeAfter, lastColOf(rows1dBefore[r1dBeforeAfter]!, "After"));
		mouse("release", r1dBeforeRow2, colOf(rows1dBefore[r1dBeforeRow2]!, "2222"));
		expect(copied.at(-1)).toBe("22222222\t333333333333\nR2\nR3\nx\ty\tz\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\t333333333333\nR1\nR2\nR3\nx\ty\tz\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("e\n1\t22222222\t333333333333\nR1\nR2\nR3\nx\ty\tz\nAfter");
	});

	it("advances to skipped non-anchor wrapped table continuation rows at document boundaries across left/right/up/down", () => {
		// 2a. Document-end non-table focus: both Shift+Right and Shift+Down reach row 5 (`111`) instead of deadlocking.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<text basis={8}>{"R0\nR1\nR2\nhello"}</text>
					</row>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows2a = term!.rows();
		const plain2a = rows2a.map(plainTranscriptText);
		const r2aBefore = plain2a.findIndex(line => line.includes("Before"));
		const r2aHello = plain2a.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("hello"),
		);
		expect(r2aBefore).toBe(0);
		expect(r2aHello).toBeGreaterThan(r2aBefore);

		mouse("press", r2aBefore, colOf(rows2a[r2aBefore]!, "Before"));
		mouse("release", r2aHello, lastColOf(rows2a[r2aHello]!, "hello"));
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111\t2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111111\t2\nhello");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111111\t2\nhello");

		mouse("press", r2aBefore, colOf(rows2a[r2aBefore]!, "Before"));
		mouse("release", r2aHello, lastColOf(rows2a[r2aHello]!, "hello"));
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111\t2\nhello");
		expect(term!.backend.extendSelection("down")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111111\t2\nhello");
		expect(term!.backend.extendSelection("down")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111111\t2\nhello");
		expect(term!.backend.extendSelection("up")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111\t2\nhello");

		// 2b. Document-end table focus: side-by-side wrapped table + shorter single-row table advances onto row 5 (`111`) via Shift+Right and Shift+Down.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<md basis={11} text={"| C | D |\n|---|---|\n| 3 | 4 |"} />
					</row>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows2b = term!.rows();
		const plain2b = rows2b.map(plainTranscriptText);
		const r2bBefore = plain2b.findIndex(line => line.includes("Before"));
		const r2bData = plain2b.findIndex(line => line.includes("11111") && line.includes("3") && line.includes("4"));
		expect(r2bBefore).toBe(0);
		expect(r2bData).toBeGreaterThan(r2bBefore);

		mouse("press", r2bBefore, colOf(rows2b[r2bBefore]!, "Before"));
		mouse("release", r2bData, lastColOf(rows2b[r2bData]!, "4"));
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111\t2\n3\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n3\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n3\t4");

		mouse("press", r2bBefore, colOf(rows2b[r2bBefore]!, "Before"));
		mouse("release", r2bData, lastColOf(rows2b[r2bData]!, "4"));
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111\t2\n3\t4");
		expect(term!.backend.extendSelection("down")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n3\t4");
		expect(term!.backend.extendSelection("down")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nA\tB\nC\tD\n11111111\t2\n3\t4");

		// 2c. Document-start reverse symmetric: both Shift+Left and Shift+Up capture row 1 (`11111\t2`) instead of deadlocking.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<col basis={8}>
							<spacer size="md" />
							<text>{"world"}</text>
						</col>
						<md basis={13} text={"| 11111111 | 2 |\n|---|---|\n| x | y |"} />
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 30, rows: 14 },
		);
		const rows2c = term!.rows();
		const plain2c = rows2c.map(plainTranscriptText);
		const r2cWorld = plain2c.findIndex(line => line.includes("world") && line.includes("111"));
		const r2cAfter = plain2c.findIndex(line => line.includes("After"));
		expect(r2cWorld).toBe(2);
		expect(r2cAfter).toBeGreaterThan(r2cWorld);

		mouse("press", r2cAfter, lastColOf(rows2c[r2cAfter]!, "After"));
		mouse("release", r2cWorld, colOf(rows2c[r2cWorld]!, "world"));
		expect(copied.at(-1)).toBe("world\n111\nx\ty\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nworld\nx\ty\nAfter");

		mouse("press", r2cAfter, lastColOf(rows2c[r2cAfter]!, "After"));
		mouse("release", r2cWorld, colOf(rows2c[r2cWorld]!, "world"));
		expect(copied.at(-1)).toBe("world\n111\nx\ty\nAfter");
		expect(term!.backend.extendSelection("up")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nworld\nx\ty\nAfter");
		expect(term!.backend.extendSelection("up")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nworld\nx\ty\nAfter");

		// 2d. Multi-row continuation (3-row wrapped table extending 2 rows past `hello`): lands on furthest row (row 6).
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111<br>11111<br>11 | 2 |"} />
						<text basis={8}>{"R0\nR1\nR2\nhello"}</text>
					</row>
				</col>
			),
			{ columns: 30, rows: 16 },
		);
		const rows2d = term!.rows();
		const plain2d = rows2d.map(plainTranscriptText);
		const r2dBefore = plain2d.findIndex(line => line.includes("Before"));
		const r2dHello = plain2d.findIndex(
			line => line.includes("11111") && line.includes("2") && line.includes("hello"),
		);
		expect(r2dBefore).toBe(0);
		expect(r2dHello).toBeGreaterThan(r2dBefore);

		mouse("press", r2dBefore, colOf(rows2d[r2dBefore]!, "Before"));
		mouse("release", r2dHello, lastColOf(rows2d[r2dHello]!, "hello"));
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111\t2\nhello");
		expect(term!.backend.extendSelection("down")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nR0\nA\tB\nR1\nR2\n11111 11111 11\t2\nhello");
	});

	it("keeps skippedBoundarySeg across unskipped empty table cells on line-start/line-end at document boundaries", () => {
		// 3a. Document-end forward: Shift+End matches Shift+Right when an unskipped empty `<table />` sits on row 5.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<text basis={6}>{"L0\nL1\nL2\nL3\nL4"}</text>
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<col basis={6}>
							<spacer size="md" />
							<spacer size="md" />
							<table cols={[{ id: "k", head: "" }]} rows={[]} />
						</col>
					</row>
				</col>
			),
			{ columns: 34, rows: 14 },
		);
		const rows3a = term!.rows();
		const plain3a = rows3a.map(plainTranscriptText);
		const r3aBefore = plain3a.findIndex(line => line.includes("Before"));
		const r3aRow5 = plain3a.findIndex(line => line.includes("L4") && line.includes("111") && !line.includes("11111"));
		expect(r3aBefore).toBe(0);
		expect(r3aRow5).toBeGreaterThan(r3aBefore);

		mouse("press", r3aBefore, colOf(rows3a[r3aBefore]!, "Before"));
		mouse("release", r3aRow5, lastColOf(rows3a[r3aRow5]!, "L4"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111\t2\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111111\t2\nL4");

		mouse("press", r3aBefore, colOf(rows3a[r3aBefore]!, "Before"));
		mouse("release", r3aRow5, lastColOf(rows3a[r3aRow5]!, "L4"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111\t2\nL4");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111111\t2\nL4");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111111\t2\nL4");

		mouse("press", r3aBefore, colOf(rows3a[r3aBefore]!, "Before"));
		mouse("release", r3aRow5, colOf(rows3a[r3aRow5]!, "L4"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111\t2\nL");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111111\t2\nL4");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111111\t2\nL4");

		// 3b. When `After` exists below row 5, Shift+End stays on `L4` end without prematurely entering the skipped table.
		mountMain(
			() => (
				<col>
					<text>{"Before"}</text>
					<row gap="sm">
						<text basis={6}>{"L0\nL1\nL2\nL3\nL4"}</text>
						<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
						<col basis={6}>
							<spacer size="md" />
							<spacer size="md" />
							<table cols={[{ id: "k", head: "" }]} rows={[]} />
						</col>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 34, rows: 16 },
		);
		const rows3b = term!.rows();
		const plain3b = rows3b.map(plainTranscriptText);
		const r3bBefore = plain3b.findIndex(line => line.includes("Before"));
		const r3bRow5 = plain3b.findIndex(line => line.includes("L4") && line.includes("111") && !line.includes("11111"));
		mouse("press", r3bBefore, colOf(rows3b[r3bBefore]!, "Before"));
		mouse("release", r3bRow5, colOf(rows3b[r3bRow5]!, "L4"));
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111\t2\nL");
		expect(term!.backend.extendSelection("line-end")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("Before\nL0\nL1\nA\tB\nL2\nL3\n11111\t2\nL4");

		// 3c. Document-start reverse symmetric: Shift+Home matches Shift+Left when an empty `<table />` sits on row 1.
		mountMain(
			() => (
				<col>
					<row gap="sm">
						<col basis={6}>
							<spacer size="sm" />
							<table cols={[{ id: "k", head: "" }]} rows={[]} />
						</col>
						<md basis={13} text={"| 11111111 | 2 |\n|---|---|\n| x | y |"} />
						<col basis={6}>
							<spacer size="sm" />
							<text>{"R1\nR2"}</text>
						</col>
					</row>
					<text>{"After"}</text>
				</col>
			),
			{ columns: 34, rows: 14 },
		);
		const rows3c = term!.rows();
		const plain3c = rows3c.map(plainTranscriptText);
		const r3cRow1 = plain3c.findIndex(line => line.includes("11111") && line.includes("2") && line.includes("R1"));
		const r3cAfter = plain3c.findIndex(line => line.includes("After"));
		expect(r3cRow1).toBe(1);
		expect(r3cAfter).toBeGreaterThan(r3cRow1);

		mouse("press", r3cAfter, lastColOf(rows3c[r3cAfter]!, "After"));
		mouse("release", r3cRow1, colOf(rows3c[r3cRow1]!, "R1"));
		expect(copied.at(-1)).toBe("R1\n111\nR2\nx\ty\nAfter");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nR1\nR2\nx\ty\nAfter");

		mouse("press", r3cAfter, lastColOf(rows3c[r3cAfter]!, "After"));
		mouse("release", r3cRow1, colOf(rows3c[r3cRow1]!, "R1"));
		expect(copied.at(-1)).toBe("R1\n111\nR2\nx\ty\nAfter");
		expect(term!.backend.extendSelection("line-start")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nR1\nR2\nx\ty\nAfter");
		mouse("press", r3cAfter, lastColOf(rows3c[r3cAfter]!, "After"));
		mouse("release", r3cRow1, lastColOf(rows3c[r3cRow1]!, "R1"));
		expect(copied.at(-1)).toBe("1\n111\nR2\nx\ty\nAfter");
		expect(term!.backend.extendSelection("line-start")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\nR1\nR2\nx\ty\nAfter");
	});

	it("falls back to skipped sibling table boundaries from anchorOnMixedTableSpan at document boundaries", () => {
		// 4a. Document-end forward: anchor on row 3 `L3`, focus on row 4 `T1(1,0)` `111` end, Shift+Right falls back to `T2` boundary.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3\nL4"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows4a = term!.rows();
		const plain4a = rows4a.map(plainTranscriptText);
		const r4aRow3 = plain4a.findIndex(
			line => line.includes("L3") && line.includes("11111") && line.includes("33333"),
		);
		const r4aRow4 = plain4a.findIndex(
			line => line.includes("L4") && line.includes("111") && !line.includes("11111") && line.includes("333"),
		);
		expect(r4aRow3).toBeGreaterThan(0);
		expect(r4aRow4).toBe(r4aRow3 + 1);

		mouse("press", r4aRow3, colOf(rows4a[r4aRow3]!, "L3"));
		mouse("release", r4aRow4, lastColOf(rows4a[r4aRow4]!, "111"));
		expect(copied.at(-1)).toBe("L3\n11111111\n33333\t4\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n33333333\t4\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n33333333\t4\nL4");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n33333333\nL4");

		// 4b. Document-start reverse symmetric: anchor on row 2 `R2`, focus on row 1 `T2(0,0)` `33333` start, Shift+Left falls back to `T1` boundary.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| 11111111 | 2 |\n|---|---|\n| x | y |"} />
					<md basis={13} text={"| 33333333 | 4 |\n|---|---|\n| p | q |"} />
					<col basis={6}>
						<spacer size="sm" />
						<text>{"R1\nR2"}</text>
					</col>
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows4b = term!.rows();
		const plain4b = rows4b.map(plainTranscriptText);
		const r4bRow1 = plain4b.findIndex(
			line => line.includes("11111") && line.includes("33333") && line.includes("R1"),
		);
		const r4bRow2 = plain4b.findIndex(
			line => line.includes("111") && !line.includes("11111") && line.includes("333") && line.includes("R2"),
		);
		expect(r4bRow1).toBe(1);
		expect(r4bRow2).toBe(2);

		mouse("press", r4bRow2, lastColOf(rows4b[r4bRow2]!, "R2"));
		mouse("release", r4bRow1, colOf(rows4b[r4bRow1]!, "33333"));
		expect(copied.at(-1)).toBe("33333333\t4\nR1\n111\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333\t4\nR1\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("11111111\t2\n33333333\t4\nR1\nR2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1111111\t2\n33333333\t4\nR1\nR2");
	});

	it("preserves caret table span and ordering when skippedBoundary lands within or across the caret table at document boundaries", () => {
		// P2-1 Scenario 1: document-end forward equal-height side-by-side wrapped tables.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<md basis={13} text={"| C | D |\n|---|---|\n| 33333333 | 4 |"} />
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const r1Row3 = plain1.findIndex(
			line => line.includes("L3") && line.includes("11111") && line.includes("33333") && line.includes("4"),
		);
		expect(r1Row3).toBeGreaterThan(0);

		mouse("press", r1Row3, colOf(rows1[r1Row3]!, "L3"));
		mouse("release", r1Row3, lastColOf(rows1[r1Row3]!, "4"));
		expect(copied.at(-1)).toBe("L3\n11111\t2\n33333333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n33333333\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n33333333\t4");

		// P2-1 Scenario 2: document-end forward with taller right wrapped table (3 rows).
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
					<md basis={13} text={"| C | D |\n|---|---|\n| 33333<br>33333<br>33 | 4 |"} />
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const r2Row3 = plain2.findIndex(
			line => line.includes("L3") && line.includes("11111") && line.includes("33333") && line.includes("4"),
		);
		expect(r2Row3).toBeGreaterThan(0);

		mouse("press", r2Row3, colOf(rows2[r2Row3]!, "L3"));
		mouse("release", r2Row3, lastColOf(rows2[r2Row3]!, "4"));
		expect(copied.at(-1)).toBe("L3\n11111\t2\n33333 33333 33\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n33333 33333 33\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n33333 33333 33\t4");

		// P2-1 Scenario 3: document-end forward with taller left wrapped table (4 rows vs 3 rows).
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3\nL4"}</text>
					<md basis={16} text={"| A | B |\n|---|---|\n| 11111<br>11111<br>11111<br>11 | 2222<br>2222 |"} />
					<md basis={13} text={"| C | D |\n|---|---|\n| 33333<br>33333<br>33 | 4 |"} />
				</row>
			),
			{ columns: 44, rows: 14 },
		);
		const rows3 = term!.rows();
		const plain3 = rows3.map(plainTranscriptText);
		const r3Row3 = plain3.findIndex(
			line => line.includes("L3") && line.includes("11111") && line.includes("2222") && line.includes("4"),
		);
		const r3Row4 = plain3.findIndex(
			line => line.includes("L4") && line.includes("11111") && line.includes("2222") && line.includes("33333"),
		);
		expect(r3Row3).toBeGreaterThan(0);
		expect(r3Row4).toBe(r3Row3 + 1);

		mouse("press", r3Row3, colOf(rows3[r3Row3]!, "L3"));
		mouse("release", r3Row4, lastColOf(rows3[r3Row4]!, "2222"));
		expect(copied.at(-1)).toBe("L3\n11111 11111 11111 11\t2222 2222\n33333\t4\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11111 11\t2222 2222\n33333 33333 33\t4\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11111 11\t2222 2222\n33333 33333 33\t4\nL4");

		// P2-1 Scenario 4: document-start reverse symmetric side-by-side wrapped tables without truncation or order inversion.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| <br>1 | 22222222 |\n|---|---|\n| x | y |"} />
					<md basis={13} text={"| 33333333 | 4 |\n|---|---|\n| p | q |"} />
					<col basis={6}>
						<spacer size="md" />
						<text>{"R2"}</text>
					</col>
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows4 = term!.rows();
		const plain4 = rows4.map(plainTranscriptText);
		const r4Row2 = plain4.findIndex(
			line => line.includes("1") && line.includes("222") && line.includes("333") && line.includes("R2"),
		);
		expect(r4Row2).toBe(2);

		mouse("press", r4Row2, lastColOf(rows4[r4Row2]!, "R2"));
		mouse("release", r4Row2, colOf(rows4[r4Row2]!, "1"));
		expect(copied.at(-1)).toBe("1\t22222222\n333\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\n33333333\t4\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\n33333333\t4\nR2");

		// P2-1 direct clipsCaretTable guard in enterAdjacentRow when hasSelectedRowsBeyond is false (empty trailing continuation row).
		const s5Main = () => (
			<row gap="sm">
				<text basis={6}>{"L0\nL1\nL2\nL3"}</text>
				<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
				<md basis={13} text={"| C | D |\n|---|---|\n| 3 | 4<br>` ` |"} />
			</row>
		);
		const s5Env = staticEnvironment(PLAIN_THEME);
		const s5Surface = createSurface(() => ({ main: s5Main() }));
		const s5Painted = paintNode(s5Env, s5Surface.main()[0]!, 40);
		s5Surface.dispose();
		const s5Row4RightSegs = (s5Painted.selection?.[4]?.segments ?? []).filter(seg => seg.table?.tableId === 1);
		expect(s5Row4RightSegs).toHaveLength(2);
		for (const seg of s5Row4RightSegs) {
			expect(seg.table?.topRow).toBe(3);
			expect(seg.table?.bottomRow).toBe(4);
			expect(seg.startCol).toBe(seg.endCol);
		}
		mountMain(s5Main, { columns: 40, rows: 12 });
		const rows5 = term!.rows();
		const plain5 = rows5.map(plainTranscriptText);
		const r5Row3 = plain5.findIndex(
			line => line.includes("L3") && line.includes("11111") && line.includes("3") && line.includes("4"),
		);
		expect(r5Row3).toBe(3);

		mouse("press", r5Row3, colOf(rows5[r5Row3]!, "L3"));
		mouse("release", r5Row3, lastColOf(rows5[r5Row3]!, "4"));
		expect(copied.at(-1)).toBe("L3\n11111\t2\n3\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n3\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n3\t4");
		expect(term!.backend.extendSelection("up")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111\t2\n3");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111\t2\n3");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111\t2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111\t2\n3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111\t2\n3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111\t2\n3\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n3\t4");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\n3\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\n3\t4");

		// P2-1 direct clipsCaretTable guard (reverse): left table has leading empty row across all columns so hasSelectedRowsBeyond is false,
		// enterAdjacentRow hits skippedBoundary in right table on row 1 (startCol >= curCell.cellEndCol) and clamps to curCell table top-left.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| <br>1 | <br>2 |\n|---|---|\n| x | y |"} />
					<md basis={13} text={"| 33333333 | 4 |\n|---|---|\n| p | q |"} />
					<col basis={6}>
						<spacer size="md" />
						<text>{"R2"}</text>
					</col>
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows6 = term!.rows();
		const plain6 = rows6.map(plainTranscriptText);
		const r6Row2 = plain6.findIndex(
			line => line.includes("1") && line.includes("2") && line.includes("333") && line.includes("R2"),
		);
		expect(r6Row2).toBe(2);

		mouse("press", r6Row2, lastColOf(rows6[r6Row2]!, "R2"));
		mouse("release", r6Row2, colOf(rows6[r6Row2]!, "1"));
		expect(copied.at(-1)).toBe("1\t2\n333\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t2\n33333333\t4\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t2\n33333333\t4\nR2");
	});

	it("exits wrapped tables at outer span boundaries from anchorOnMixedTableSpan without truncating selected cells", () => {
		// P2-2 Scenario 1: 3-row wrapped table + right text column with anchor on left text column in the same span.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3"}</text>
					<md basis={21} text={"| A | B | C |\n|---|---|---|\n| 11111<br>11111<br>11 | 2222<br>2222 | 3 |"} />
					<text basis={6}>{"R0\nR1\nR2\nR3\nR4\nR5"}</text>
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const r1Row3 = plain1.findIndex(
			line =>
				line.includes("L3") &&
				line.includes("11111") &&
				line.includes("2222") &&
				line.includes("3") &&
				line.includes("R3"),
		);
		const r1Row4 = plain1.findIndex(
			line => !line.includes("L3") && line.includes("11111") && line.includes("2222") && line.includes("R4"),
		);
		expect(r1Row3).toBeGreaterThan(0);
		expect(r1Row4).toBe(r1Row3 + 1);

		mouse("press", r1Row3, colOf(rows1[r1Row3]!, "L3"));
		mouse("release", r1Row4, lastColOf(rows1[r1Row4]!, "2222"));
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\nR3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3\nR3\nR4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3\nR3\nR4\nR");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3\nR3\nR4\nR5");

		// P2-2 Scenario 2: side-by-side 3-row left table + 2-row right table.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 33333<br>33333<br>33 | 4 |"} />
					<md basis={13} text={"| C | D |\n|---|---|\n| 11111111 | 2 |"} />
				</row>
			),
			{ columns: 40, rows: 12 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const r2Row3 = plain2.findIndex(
			line => line.includes("L3") && line.includes("33333") && line.includes("4") && line.includes("11111"),
		);
		expect(r2Row3).toBeGreaterThan(0);

		mouse("press", r2Row3, colOf(rows2[r2Row3]!, "L3"));
		mouse("release", r2Row3, lastColOf(rows2[r2Row3]!, "4"));
		expect(copied.at(-1)).toBe("L3\n33333 33333 33\t4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n33333 33333 33\t4\n11111111\t2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n33333 33333 33\t4\n11111111\t2");

		// P2-2 Scenario 3: left text column continues onto the wrapped table's continuation row.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3\nL4"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
				</row>
			),
			{ columns: 28, rows: 12 },
		);
		const rows3 = term!.rows();
		const plain3 = rows3.map(plainTranscriptText);
		const r3Row3 = plain3.findIndex(line => line.includes("L3") && line.includes("11111") && line.includes("2"));
		expect(r3Row3).toBeGreaterThan(0);

		mouse("press", r3Row3, colOf(rows3[r3Row3]!, "L3"));
		mouse("release", r3Row3, lastColOf(rows3[r3Row3]!, "2"));
		expect(copied.at(-1)).toBe("L3\n11111111\t2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\nL4");

		// P2-2 Scenario 4: reverse symmetric — wrapped table + right text column continuing onto top row.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| <br>1 | 22222222 |\n|---|---|\n| x | y |"} />
					<col basis={6}>
						<spacer size="sm" />
						<text>{"R1\nR2"}</text>
					</col>
				</row>
			),
			{ columns: 28, rows: 12 },
		);
		const rows4 = term!.rows();
		const plain4 = rows4.map(plainTranscriptText);
		const r4Row2 = plain4.findIndex(line => line.includes("1") && line.includes("222") && line.includes("R2"));
		expect(r4Row2).toBe(2);

		mouse("press", r4Row2, lastColOf(rows4[r4Row2]!, "R2"));
		mouse("release", r4Row2, colOf(rows4[r4Row2]!, "1"));
		expect(copied.at(-1)).toBe("1\t22222222\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\nR1\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\nR1\nR2");

		// P2-2 Scenario 5: 3-column wrapped table where trailing column content sits on a later continuation row (`<br><br>33`) without deadlocking.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3"}</text>
					<md
						basis={21}
						text={"| A | B | C |\n|---|---|---|\n| 11111<br>11111<br>11 | 2222<br>2222 | <br><br>33 |"}
					/>
				</row>
			),
			{ columns: 34, rows: 12 },
		);
		const rows5 = term!.rows();
		const plain5 = rows5.map(plainTranscriptText);
		const r5Row3 = plain5.findIndex(line => line.includes("L3") && line.includes("11111") && line.includes("2222"));
		const r5Row4 = plain5.findIndex(line => !line.includes("L3") && line.includes("11111") && line.includes("2222"));
		expect(r5Row3).toBeGreaterThan(0);
		expect(r5Row4).toBe(r5Row3 + 1);

		mouse("press", r5Row3, colOf(rows5[r5Row3]!, "L3"));
		mouse("release", r5Row4, lastColOf(rows5[r5Row4]!, "2222"));
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t33");
	});

	it("falls back to earlier/later visual-row same-table columns at document boundaries from anchorOnMixedTableSpan", () => {
		// Forward document-end (`insideSpan === false`) with sibling continuation row `L4`: round-trip Shift+Right -> Shift+Left -> Shift+Right.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3\nL4"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
				</row>
			),
			{ columns: 28, rows: 12 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const r1Row3 = plain1.findIndex(line => line.includes("L3") && line.includes("11111") && line.includes("2"));
		const r1Row4 = plain1.findIndex(line => line.includes("L4") && line.includes("111") && !line.includes("11111"));
		expect(r1Row3).toBeGreaterThan(0);
		expect(r1Row4).toBe(r1Row3 + 1);

		mouse("press", r1Row3, colOf(rows1[r1Row3]!, "L3"));
		mouse("release", r1Row3, lastColOf(rows1[r1Row3]!, "2"));
		expect(copied.at(-1)).toBe("L3\n11111111\t2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\nL4");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2\nL4");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\nL4");

		// Forward document-end (`insideSpan === false`) without `L4`: direct drag onto continuation row `111` end then Shift+Right reaches column B.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3"}</text>
					<md basis={13} text={"| A | B |\n|---|---|\n| 11111111 | 2 |"} />
				</row>
			),
			{ columns: 28, rows: 12 },
		);
		const rows1b = term!.rows();
		const plain1b = rows1b.map(plainTranscriptText);
		const r1bRow3 = plain1b.findIndex(line => line.includes("L3") && line.includes("11111") && line.includes("2"));
		const r1bRow4 = plain1b.findIndex(line => line.includes("111") && !line.includes("11111"));
		expect(r1bRow3).toBeGreaterThan(0);
		expect(r1bRow4).toBe(r1bRow3 + 1);

		mouse("press", r1bRow3, colOf(rows1b[r1bRow3]!, "L3"));
		mouse("release", r1bRow4, lastColOf(rows1b[r1bRow4]!, "111"));
		expect(copied.at(-1)).toBe("L3\n11111111");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111\t2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111111");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n1111111");

		// Reverse document-start symmetric (`insideSpan === false`): round-trip Shift+Left -> Shift+Right -> Shift+Left and direct drag.
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| <br>1 | 22222222 |\n|---|---|\n| x | y |"} />
					<col basis={6}>
						<spacer size="sm" />
						<text>{"R1\nR2"}</text>
					</col>
				</row>
			),
			{ columns: 28, rows: 12 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const r2Row1 = plain2.findIndex(line => line.includes("22222") && line.includes("R1"));
		const r2Row2 = plain2.findIndex(line => line.includes("1") && line.includes("222") && line.includes("R2"));
		expect(r2Row1).toBe(1);
		expect(r2Row2).toBe(2);

		mouse("press", r2Row2, lastColOf(rows2[r2Row2]!, "R2"));
		mouse("release", r2Row2, colOf(rows2[r2Row2]!, "1"));
		expect(copied.at(-1)).toBe("1\t22222222\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\nR1\nR2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("22222222\nR1\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\nR1\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\nR1\nR2");

		mouse("press", r2Row2, lastColOf(rows2[r2Row2]!, "R2"));
		mouse("release", r2Row1, colOf(rows2[r2Row1]!, "22222"));
		expect(copied.at(-1)).toBe("22222222\nR1\nR2");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222222\nR1\nR2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("22222222\nR1\nR2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2222222\nR1\nR2");

		// Three-column wrapped table at document end (`insideSpan === true && hasSelectedRowsBeyond === true`): Shift+Right reaches earlier-row column C and round-trips.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3"}</text>
					<md basis={21} text={"| A | B | C |\n|---|---|---|\n| 11111<br>11111<br>11 | 2222<br>2222 | 3 |"} />
				</row>
			),
			{ columns: 34, rows: 12 },
		);
		const rows3 = term!.rows();
		const plain3 = rows3.map(plainTranscriptText);
		const r3Row3 = plain3.findIndex(
			line => line.includes("L3") && line.includes("11111") && line.includes("2222") && line.includes("3"),
		);
		const r3Row4 = plain3.findIndex(line => !line.includes("L3") && line.includes("11111") && line.includes("2222"));
		expect(r3Row3).toBeGreaterThan(0);
		expect(r3Row4).toBe(r3Row3 + 1);

		mouse("press", r3Row3, colOf(rows3[r3Row3]!, "L3"));
		mouse("release", r3Row4, lastColOf(rows3[r3Row4]!, "2222"));
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222");
		expect(term!.backend.extendSelection("down")).toBe(true);
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3");

		// Three-column wrapped table at document end with a sibling continuation line `L5`: Shift+Right first reaches column C (`3`), then advances to `L5`.
		mountMain(
			() => (
				<row gap="sm">
					<text basis={6}>{"L0\nL1\nL2\nL3\nL4\nL5"}</text>
					<md basis={21} text={"| A | B | C |\n|---|---|---|\n| 11111<br>11111<br>11 | 2222<br>2222 | 3 |"} />
				</row>
			),
			{ columns: 34, rows: 12 },
		);
		const rows3b = term!.rows();
		const plain3b = rows3b.map(plainTranscriptText);
		const r3bRow3 = plain3b.findIndex(
			line => line.includes("L3") && line.includes("11111") && line.includes("2222") && line.includes("3"),
		);
		const r3bRow4 = plain3b.findIndex(line => line.includes("L4") && line.includes("11111") && line.includes("2222"));
		expect(r3bRow3).toBeGreaterThan(0);
		expect(r3bRow4).toBe(r3bRow3 + 1);

		mouse("press", r3bRow3, colOf(rows3b[r3bRow3]!, "L3"));
		mouse("release", r3bRow4, lastColOf(rows3b[r3bRow4]!, "2222"));
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3\nL4");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3\nL4\nL5");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("L3\n11111 11111 11\t2222 2222\t3\nL4\nL5");

		// Three-column wrapped table at document start (`insideSpan === true && hasSelectedRowsBeyond === true`, reverse): Shift+Left reaches later-row column 0 and round-trips.
		mountMain(
			() => (
				<row gap="sm">
					<md
						basis={21}
						text={"| <br><br>1 | <br>2222<br>2222 | 33333<br>33333<br>33 |\n|---|---|---|\n| x | y | z |"}
					/>
					<col basis={6}>
						<spacer size="md" />
						<spacer size="sm" />
						<text>{"R3"}</text>
					</col>
				</row>
			),
			{ columns: 34, rows: 12 },
		);
		const rows4 = term!.rows();
		const plain4 = rows4.map(plainTranscriptText);
		const r4Row2 = plain4.findIndex(line => !line.includes("R3") && line.includes("2222") && line.includes("33333"));
		const r4Row3 = plain4.findIndex(line => line.includes("1") && line.includes("2222") && line.includes("R3"));
		expect(r4Row2).toBe(2);
		expect(r4Row3).toBe(3);

		mouse("press", r4Row3, lastColOf(rows4[r4Row3]!, "R3"));
		mouse("release", r4Row2, colOf(rows4[r4Row2]!, "2222"));
		expect(copied.at(-1)).toBe("2222 2222\t33333 33333 33\nR3");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t2222 2222\t33333 33333 33\nR3");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t2222 2222\t33333 33333 33\nR3");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("2222 2222\t33333 33333 33\nR3");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t2222 2222\t33333 33333 33\nR3");
	});

	it("includes subsequent or preceding logical rows of the anchor table across side-by-side table document boundaries", () => {
		// Forward document end: anchor table has another logical row (`u | v`) on row 5 within right table's row 1 span [3..5].
		mountMain(
			() => (
				<row gap="sm">
					<md basis={13} text={"| A | B |\n|---|---|\n| x | y |\n| u | v |"} />
					<md basis={16} text={"| C | D |\n|---|---|\n| 11111<br>11111<br>11 | 2 |"} />
				</row>
			),
			{ columns: 36, rows: 12 },
		);
		const rows1 = term!.rows();
		const plain1 = rows1.map(plainTranscriptText);
		const r1Row3 = plain1.findIndex(
			line => line.includes("x") && line.includes("y") && line.includes("11111") && line.includes("2"),
		);
		expect(r1Row3).toBe(3);

		mouse("press", r1Row3, colOf(rows1[r1Row3]!, "x"));
		mouse("release", r1Row3, lastColOf(rows1[r1Row3]!, "2"));
		expect(copied.at(-1)).toBe("x\ty\n11111 11111 11\t2");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("x\ty\n11111 11111 11\t2\nu\tv");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("x\ty\n11111 11111 11\t2\nu\tv");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("x\ty\n11111 11111 11\nu\tv");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("x\ty\n11111 11111 11\t2\nu\tv");

		// Reverse document start: anchor table has preceding logical header row (`A | B`) on row 1 within left table's header span [1..3].
		mountMain(
			() => (
				<row gap="sm">
					<md basis={16} text={"| <br><br>1 | 22222<br>22222<br>22 |\n|---|---|\n| p | q |"} />
					<md basis={13} text={"| A | B |\n|---|---|\n| x | y |"} />
				</row>
			),
			{ columns: 36, rows: 12 },
		);
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const r2Row3 = plain2.findIndex(
			line => line.includes("1") && line.includes("22") && line.includes("x") && line.includes("y"),
		);
		expect(r2Row3).toBe(3);

		mouse("press", r2Row3, lastColOf(rows2[r2Row3]!, "y"));
		mouse("release", r2Row3, colOf(rows2[r2Row3]!, "1"));
		expect(copied.at(-1)).toBe("1\t22222 22222 22\nx\ty");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222 22222 22\nA\tB\nx\ty");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222 22222 22\nA\tB\nx\ty");
		expect(term!.backend.extendSelection("right")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("22222 22222 22\nA\tB\nx\ty");
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("1\t22222 22222 22\nA\tB\nx\ty");
	});

	it("preserves a selected hard newline when the caret sits at column 0 of the next nonempty line", () => {
		mountMain(() => <text>{"A\nB"}</text>, { columns: 20, rows: 6 });
		const rows = term!.rows();
		mouse("press", 0, colOf(rows[0]!, "A"));
		mouse("release", 1, lastColOf(rows[1]!, "B"));
		expect(copied.at(-1)).toBe("A\nB");

		// Shift+Left once puts the caret at column 0 of row 1 ("B"): the hard break after "A" must remain copied.
		expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("A\n");

		// Single-cell table selection with <br>: dragging alpha..beta then Shift+Left back to beta's start keeps "alpha\n".
		mountMain(() => <md text={"| Col |\n| --- |\n| alpha<br>beta |"} />, { columns: 24, rows: 10 });
		const tRows = term!.rows();
		const tPlain = tRows.map(plainTranscriptText);
		const rAlpha = tPlain.findIndex(line => line.includes("alpha"));
		const rBeta = tPlain.findIndex(line => line.includes("beta"));
		expect(rAlpha).toBeGreaterThan(0);
		expect(rBeta).toBe(rAlpha + 1);
		mouse("press", rAlpha, colOf(tRows[rAlpha]!, "alpha"));
		mouse("release", rBeta, lastColOf(tRows[rBeta]!, "beta"));
		expect(copied.at(-1)).toBe("alpha\nbeta");
		for (let i = 0; i < 4; i++) expect(term!.backend.extendSelection("left")).toBe(true);
		expect(term!.backend.copySelection()).toBe(true);
		expect(copied.at(-1)).toBe("alpha\n");
	});

	it("preserves exact consumed source whitespace across wrapped literal code lines", () => {
		mountMain(() => <code wrap text={"x    + y"} />, { columns: 5, rows: 8 });
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const rX = plain.findIndex(line => line.includes("x"));
		const rY = plain.findIndex(line => line.includes("+ y"));
		expect(rX).toBe(0);
		expect(rY).toBe(1);

		mouse("press", rX, colOf(rows[rX]!, "x"));
		mouse("release", rY, lastColOf(rows[rY]!, "+ y"));
		expect(copied.at(-1)).toBe("x    + y");

		// Also verify fenced code inside Markdown preserves multi-space runs across soft wraps.
		mountMain(() => <md text={"```ts\nx    + y\n```"} />, { columns: 7, rows: 10 });
		const mdRows = term!.rows();
		const mdPlain = mdRows.map(plainTranscriptText);
		const mX = mdPlain.findIndex(line => line.includes("x"));
		const mY = mdPlain.findIndex(line => line.includes("+ y"));
		expect(mX).toBeGreaterThan(0);
		expect(mY).toBeGreaterThan(mX);
		mouse("press", mX, colOf(mdRows[mX]!, "x"));
		mouse("release", mY, lastColOf(mdRows[mY]!, "+ y"));
		expect(copied.at(-1)).toBe("x    + y");
	});

	it("preserves explicit blank lines in single-cell copy while keeping TSV rows single-record", () => {
		mountMain(() => <md text={"| Left | Right |\n| --- | --- |\n| first<br><br>last | solo |"} />, {
			columns: 36,
			rows: 12,
		});
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const rFirst = plain.findIndex(line => line.includes("first"));
		const rLast = plain.findIndex(line => line.includes("last"));
		expect(rFirst).toBeGreaterThan(0);
		expect(rLast).toBe(rFirst + 2);

		// Triple-click the left cell: explicit <br><br> blank line is preserved.
		const colFirst = colOf(rows[rFirst]!, "first");
		click(rFirst, colFirst);
		click(rFirst, colFirst);
		click(rFirst, colFirst);
		expect(copied.at(-1)).toBe("first\n\nlast");

		// Triple-click the shorter right cell: vertical alignment padding rows emit zero extra newlines.
		term!.tick(600);
		const colSolo = colOf(rows[rFirst]!, "solo");
		click(rFirst, colSolo);
		click(rFirst, colSolo);
		click(rFirst, colSolo);
		expect(copied.at(-1)).toBe("solo");

		// Multi-cell drag across a row with in-cell <br>: serialized into a single TSV record (no raw embedded newline).
		mountMain(() => <md text={"| A | B |\n| --- | --- |\n| alpha<br>beta | gamma |"} />, {
			columns: 36,
			rows: 12,
		});
		const rows2 = term!.rows();
		const plain2 = rows2.map(plainTranscriptText);
		const rAlpha = plain2.findIndex(line => line.includes("alpha"));
		expect(rAlpha).toBeGreaterThan(0);

		mouse("press", rAlpha, colOf(rows2[rAlpha]!, "alpha"));
		mouse("release", rAlpha, lastColOf(rows2[rAlpha]!, "gamma"));
		const tsv = copied.at(-1)!;
		expect(tsv).toBe("alpha beta\tgamma");
		expect(tsv.split("\n")).toHaveLength(1);
		expect(tsv.split("\t")).toEqual(["alpha beta", "gamma"]);
	});

	it("clips single-cell and multi-cell highlight scans to the viewport and avoids full-line word scans on first press", () => {
		// 1. Tall wrapped table cell: highlight-only update() must not touch offscreen rows, while copy() still reads full text.
		const env = staticEnvironment(PLAIN_THEME);
		const cellLines = Array.from({ length: 80 }, (_, i) => `row${String(i).padStart(2, "0")}`).join("<br>");
		const tableSurface = createSurface(() => ({
			main: [<md text={`| A | B |\n| --- | --- |\n| ${cellLines} | z |`} />],
		}));
		try {
			const node = tableSurface.main()[0]!;
			const painted = paintNode(env, node, 30);
			const doc = new TranscriptDocument(
				() => painted.rows,
				[{ node, top: 0, lead: 0, index: 0, size: painted.rows.length }],
				painted.rows.length,
				() => painted.selection,
			);
			let top = 0;
			let copiedText = "";
			const pointer = new TranscriptPointer({
				available: () => true,
				document: () => doc,
				scroll: d => {
					top = Math.max(0, Math.min(doc.rows - 8, top + d));
				},
				scrollTo: o => {
					top = o;
				},
				now: () => 0,
				wheelLines: () => 3,
				copyOnSelect: () => false,
				copy: text => {
					copiedText = text;
				},
			});
			const makeView = (viewTop: number) => ({
				doc,
				top: viewTop,
				width: 30,
				rows: 8,
				content: 8,
				scrollbar: false,
			});
			const frame = (viewTop: number): string[] => {
				const out = Array.from({ length: 8 }, (_, i) => doc.line(viewTop + i));
				pointer.update(makeView(viewTop), out, PLAIN_THEME);
				return out;
			};

			// Select from row00 (top of tall cell) down to row79 (bottom of tall cell) by scrolling.
			const topRows = frame(0);
			const r0 = topRows.findIndex(line => plainTranscriptText(line).includes("row00"));
			expect(r0).toBeGreaterThan(0);
			pointer.input({ action: "press", button: "left", row: r0, col: colOf(topRows[r0]!, "row00"), mods: [] }, r0);
			top = doc.rows - 8;
			const botRows = frame(top);
			const rBot = botRows.findIndex(line => plainTranscriptText(line).includes("row79"));
			expect(rBot).toBeGreaterThanOrEqual(0);
			pointer.capture(
				{ action: "release", button: "left", row: rBot, col: lastColOf(botRows[rBot]!, "row79"), mods: [] },
				rBot,
			);

			// Spy on doc.line during highlight repaint at middle viewport: only the 2 endpoint rows
			// (for #bounds resolution) and the 8 visible rows may be read — zero offscreen interior rows.
			const readRows: number[] = [];
			const origLine = doc.line.bind(doc);
			doc.line = (r: number) => {
				readRows.push(r);
				return origLine(r);
			};
			try {
				const midTop = 30;
				const midRows = Array.from({ length: 8 }, (_, i) => origLine(midTop + i));
				pointer.update(makeView(midTop), midRows, PLAIN_THEME);
				const endpointRows = new Set([r0, top + rBot]);
				const interiorOffscreen = readRows.filter(r => !endpointRows.has(r) && (r < midTop || r >= midTop + 8));
				expect(interiorOffscreen).toEqual([]);
			} finally {
				doc.line = origLine;
			}

			// Clipboard copy still collects the full cell across all 80 rows.
			expect(pointer.copy()).toBe(true);
			expect(copiedText.startsWith("row00\nrow01\n")).toBe(true);
			expect(copiedText.endsWith("\nrow78\nrow79")).toBe(true);
		} finally {
			tableSurface.dispose();
		}

		// 2. First press near the tail of a long wrapped line stays on the cell path (no backward logicalChain scan).
		const longWords = Array.from({ length: 120 }, (_, i) => `tok${i}`).join(" ");
		const proseSurface = createSurface(() => ({ main: [<text>{longWords}</text>] }));
		try {
			const node = proseSurface.main()[0]!;
			const painted = paintNode(env, node, 20);
			const doc = new TranscriptDocument(
				() => painted.rows,
				[{ node, top: 0, lead: 0, index: 0, size: painted.rows.length }],
				painted.rows.length,
				() => painted.selection,
			);
			expect(doc.rows).toBeGreaterThan(30);
			const viewTop = doc.rows - 6;
			let now = 1000;
			let copiedText = "";
			const pointer = new TranscriptPointer({
				available: () => true,
				document: () => doc,
				scroll: () => {},
				scrollTo: () => {},
				now: () => now,
				wheelLines: () => 3,
				copyOnSelect: () => true,
				copy: text => {
					copiedText = text;
				},
			});
			const view = { doc, top: viewTop, width: 20, rows: 6, content: 6, scrollbar: false };
			const rows = Array.from({ length: 6 }, (_, i) => doc.line(viewTop + i));
			pointer.update(view, rows, PLAIN_THEME);

			const tailRow = 5;
			const targetCol = colOf(rows[tailRow]!, "tok119");
			const readRows: number[] = [];
			const origLine = doc.line.bind(doc);
			doc.line = (r: number) => {
				readRows.push(r);
				return origLine(r);
			};
			try {
				// First press: must only touch the clicked row, NOT walk earlier wrapped rows.
				pointer.input({ action: "press", button: "left", row: tailRow, col: targetCol, mods: [] }, tailRow);
				pointer.capture({ action: "release", button: "left", row: tailRow, col: targetCol, mods: [] }, tailRow);
				expect(readRows.every(r => r === viewTop + tailRow)).toBe(true);
			} finally {
				doc.line = origLine;
			}

			// Second rapid click within 500ms still resolves the double-click word cleanly.
			now += 100;
			pointer.input({ action: "press", button: "left", row: tailRow, col: targetCol, mods: [] }, tailRow);
			pointer.capture({ action: "release", button: "left", row: tailRow, col: targetCol, mods: [] }, tailRow);
			expect(copiedText).toBe("tok119");
		} finally {
			proseSurface.dispose();
		}
	});

	it("clips <row> selection metadata to retained graphemes when padTo drops a wide character", () => {
		mountMain(
			() => (
				<row>
					<text basis={1}>{"界"}</text>
					<text basis={2}>{"B"}</text>
				</row>
			),
			{ columns: 10, rows: 4 },
		);
		const rows = term!.rows();
		// Col 0 is layout padding where 2-cell "界" could not fit; col 1 is "B".
		expect(plainTranscriptText(rows[0]!)).toBe(" B");
		mouse("press", 0, 0);
		mouse("drag", 0, colOf(rows[0]!, "B"));
		expect(inverseText(term!.rows()[0]!)).toBe("B");
		mouse("release", 0, colOf(rows[0]!, "B"));
		expect(copied.at(-1)).toBe("B");

		// Partial wide-char truncation: "A界" in 2 cells retains only "A" at col 0; col 1 is padding.
		mountMain(
			() => (
				<row>
					<text basis={2}>{"A界"}</text>
					<text basis={2}>{"B"}</text>
				</row>
			),
			{ columns: 10, rows: 4 },
		);
		const rows2 = term!.rows();
		expect(plainTranscriptText(rows2[0]!)).toBe("A B");
		mouse("press", 0, 1);
		mouse("drag", 0, colOf(rows2[0]!, "B"));
		expect(inverseText(term!.rows()[0]!)).toBe("B");
		mouse("release", 0, colOf(rows2[0]!, "B"));
		expect(copied.at(-1)).toBe("B");
	});

	it("handles huge wrapped lines in codeIndent:0 markdown fences and wrapWithBreaks without RangeError", () => {
		// Exceed typical JS function-argument spread limits (> 130k wrapped rows at width 1).
		const huge = "a".repeat(140_000);
		const wrapped = wrapWithBreaks(`header\n${huge}\nfooter`, 1);
		expect(wrapped.rows.length).toBe(140_000 + "header".length + "footer".length);
		expect(wrapped.breaks.length).toBe(wrapped.rows.length);

		const md = renderMarkdownFrame(`\`\`\`\n${huge}\n\`\`\``, 1, { theme: PLAIN_THEME, codeIndent: 0 });
		expect(md.rows.length).toBeGreaterThan(140_000);
		expect(md.selection?.length).toBe(md.rows.length);
	});
});
