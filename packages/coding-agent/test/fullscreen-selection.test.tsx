/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { createRoot, createSurface, type JSXNode } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { plainTranscriptText, transcriptLine } from "@oh-my-pi/pi-tui/term/transcript-cells";
import { TranscriptDocument } from "@oh-my-pi/pi-tui/term/transcript-document";
import { TranscriptPointer } from "@oh-my-pi/pi-tui/term/transcript-pointer";
import { createTestTerminal, type TestTerminal, type TestTerminalOptions } from "@oh-my-pi/pi-tui/testing/terminal";
import { tokens } from "@oh-my-pi/pi-tui/text/ansi";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Transcript } from "../src/ui/shell/transcript";
import "../src/ui/styles";
import { initTheme } from "../src/ui/theme/service";

let term: TestTerminal | undefined;
let copied: string[] = [];

function mountMain(main: () => JSXNode, options: TestTerminalOptions = {}): TestTerminal {
	copied = [];
	term = createTestTerminal(
		() => ({
			main: main(),
			dock: <rows lines={["composer"]} />,
		}),
		{
			columns: 64,
			rows: 26,
			theme: currentTheme(),
			screen: () => "fullscreen",
			scrollbar: () => false,
			copySelection: text => copied.push(text),
			...options,
		},
	);
	return term;
}

function mouse(action: MouseEvent["action"], row: number, col: number): void {
	term!.mouse({ action, row, col, button: "left", mods: [] });
}

function click(row: number, col: number): void {
	mouse("press", row, col);
	mouse("release", row, col);
}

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

function colOf(row: string, needle: string): number {
	const line = transcriptLine(row);
	const index = line.text.indexOf(needle);
	if (index < 0) throw new Error(`"${needle}" not found in "${line.text}"`);
	return line.cells.find(c => c.start === index)!.col;
}

function lastColOf(row: string, needle: string): number {
	const line = transcriptLine(row);
	const index = line.text.indexOf(needle);
	if (index < 0) throw new Error(`"${needle}" not found in "${line.text}"`);
	return line.cells.findLast(c => c.start < index + needle.length)!.col;
}

const URL = "https://km.sankuai.com/collabpage/2804645120";
const restoreTheme = currentTheme();

beforeAll(() => {
	initTheme();
});

afterAll(() => {
	setCurrentTheme(restoreTheme);
});

afterEach(() => {
	term?.dispose();
	term = undefined;
});

describe("coding-agent fullscreen transcript selection styles", () => {
	it("copies wrapped URLs and TSV cleanly from omp.assistant markdown tables and prose without padding or borders", () => {
		const md = [
			"这是一个助手回复，包含中英文混排和长链接 https://km.sankuai.com/collabpage/2804645120 用于验证软换行还原。",
			"",
			"| 列一 | 链接 | 说明 |",
			"| --- | --- | --- |",
			`| 文档 | ${URL} | 表格单元格内折行中文内容 |`,
			"| 示例 | alpha beta gamma delta | 完成 |",
		].join("\n");
		mountMain(
			() => (
				<col role="omp.assistant">
					<md text={md} />
				</col>
			),
			{ columns: 58, rows: 22 },
		);
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);

		// 1. Wrapped paragraph in assistant message (excludes horizontal terminalPaddingX margin and joins soft wraps).
		const paraEnd = plain.findIndex(line => line.includes("还原。"));
		expect(paraEnd).toBeGreaterThan(0);
		mouse("press", 0, 0);
		mouse("release", paraEnd, lastColOf(rows[paraEnd]!, "还原。"));
		expect(copied.at(-1)).toBe(
			"这是一个助手回复，包含中英文混排和长链接 https://km.sankuai.com/collabpage/2804645120 用于验证软换行还原。",
		);

		// 2. Single-cell wrapped URL inside assistant table: zero borders, zero adjacent columns, zero newlines.
		const tableUrlTop = plain.findIndex((line, i) => i > paraEnd && line.includes("https://"));
		const tableUrlBot = plain.findIndex((line, i) => i > tableUrlTop && line.includes("5120"));
		expect(tableUrlTop).toBeGreaterThan(paraEnd);
		expect(tableUrlBot).toBeGreaterThan(tableUrlTop);
		mouse("press", tableUrlTop, colOf(rows[tableUrlTop]!, "https://"));
		mouse("drag", tableUrlBot, lastColOf(rows[tableUrlBot]!, "5120"));
		for (let r = tableUrlTop; r <= tableUrlBot; r++) {
			const inv = inverseText(term!.rows()[r]!);
			expect(inv).not.toContain("│");
			expect(inv).not.toContain("文档");
			expect(inv).not.toContain("表格");
		}
		mouse("release", tableUrlBot, lastColOf(rows[tableUrlBot]!, "5120"));
		expect(copied.at(-1)).toBe(URL);

		// 3. Double-click tail of wrapped URL inside table cell.
		term!.tick(600);
		const tailCol = colOf(rows[tableUrlBot]!, "5120");
		click(tableUrlBot, tailCol);
		click(tableUrlBot, tailCol);
		expect(copied.at(-1)).toBe(URL);

		// 4. Multi-row table drag copies clean TSV with zero box-drawing characters.
		const headerRow = plain.findIndex(line => line.includes("列一") && line.includes("链接"));
		const lastCellRow = plain.findIndex(line => line.includes("完成"));
		mouse("press", headerRow, colOf(rows[headerRow]!, "列一"));
		mouse("release", lastCellRow, lastColOf(rows[lastCellRow]!, "完成"));
		expect(copied.at(-1)).toBe(
			`列一\t链接\t说明\n文档\t${URL}\t表格单元格内折行中文内容\n示例\talpha beta gamma delta\t完成`,
		);
	});

	it("excludes user bubble fill padding and restores soft-wrapped prompt text", () => {
		const prompt = "Please inspect https://km.sankuai.com/collabpage/2804645120 and explain every detail carefully.";
		mountMain(
			() => (
				<card role="omp.user">
					<md text={prompt} />
				</card>
			),
			{ columns: 44, rows: 12 },
		);
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const lastRow = plain.findIndex(line => line.includes("carefully."));
		expect(lastRow).toBeGreaterThan(1);

		// Drag from the top decorative fill row (row 0) through the bottom decorative fill row.
		mouse("press", 0, 0);
		mouse("drag", lastRow + 1, 43);
		expect(inverseText(term!.rows()[0]!)).toBe("");
		expect(inverseText(term!.rows()[lastRow + 1]!)).toBe("");
		mouse("release", lastRow + 1, 43);
		expect(copied.at(-1)).toBe(prompt);
	});

	it("excludes borders and padding from omp.custom cards and framed/default tool cards while unwrapping soft wraps", () => {
		mountMain(
			() => (
				<col>
					<card role="omp.custom" head="Notice" term={{ tag: "Custom", border: "borderMuted" }}>
						<md text="Custom framed body with a long wrapped URL https://km.sankuai.com/collabpage/2804645120 inside." />
					</card>
					<tool
						role="omp.tool.bash"
						name="bash"
						status="done"
						title="Bash"
						term={{
							look: "bash",
							header: true,
							outcome: "success",
							result: true,
							expanded: true,
						}}
					>
						<col>
							<code key="input" text="echo https://km.sankuai.com/collabpage/2804645120" />
							<ansi
								key="output"
								text="output line with a very long value https://km.sankuai.com/collabpage/2804645120 done"
							/>
						</col>
					</tool>
				</col>
			),
			{ columns: 48, rows: 26 },
		);
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);

		// Custom card body: excludes `│ ` / ` │` borders and top/bottom padding.
		const customStart = plain.findIndex(line => line.includes("Custom framed body"));
		const customEnd = plain.findIndex(line => line.includes("inside."));
		expect(customStart).toBeGreaterThan(0);
		expect(customEnd).toBeGreaterThan(customStart);
		mouse("press", customStart, 0);
		mouse("drag", customEnd, 47);
		for (let r = customStart; r <= customEnd; r++) expect(inverseText(term!.rows()[r]!)).not.toContain("│");
		mouse("release", customEnd, 47);
		expect(copied.at(-1)).toBe(
			"Custom framed body with a long wrapped URL https://km.sankuai.com/collabpage/2804645120 inside.",
		);

		// Bash framed tool card: command + output excludes `│` borders and `├─── Output ───┤` divider, unwraps soft wraps.
		const bashCmdStart = plain.findIndex(line => line.includes("$ echo"));
		const bashOutEnd = plain.findIndex(line => line.includes("done"));
		expect(bashCmdStart).toBeGreaterThan(customEnd);
		expect(bashOutEnd).toBeGreaterThan(bashCmdStart);
		mouse("press", bashCmdStart, 0);
		mouse("drag", bashOutEnd, 47);
		for (let r = bashCmdStart; r <= bashOutEnd; r++) {
			expect(inverseText(term!.rows()[r]!)).not.toMatch(/[│─╭╮╰╯├┤]/);
		}
		mouse("release", bashOutEnd, 47);
		expect(copied.at(-1)).toBe(`$ echo ${URL}\noutput line with a very long value ${URL} done`);
	});

	it("excludes padding from default tinted tool cards and inset/boxed tool blocks", () => {
		mountMain(
			() => (
				<col>
					<tool
						role="omp.tool.custom_demo"
						name="custom_demo"
						status="done"
						title="DemoTool"
						term={{ expanded: true }}
					>
						<ansi text={`wrapped default tool output with ${URL} end`} />
					</tool>
				</col>
			),
			{ columns: 44, rows: 14 },
		);
		const rows = term!.rows();
		const plain = rows.map(plainTranscriptText);
		const outStart = plain.findIndex(line => line.includes("wrapped default tool"));
		const outEnd = plain.findIndex(line => line.includes("end"));
		expect(outStart).toBeGreaterThan(0);
		expect(outEnd).toBeGreaterThan(outStart);
		mouse("press", outStart, 0);
		mouse("drag", outEnd, 43);
		expect(inverseText(term!.rows()[0]!)).toBe("");
		mouse("release", outEnd, 43);
		expect(copied.at(-1)).toBe(`wrapped default tool output with ${URL} end`);
	});

	it("preserves and offsets Block.selection through omp.block and real Transcript mounting for bare markdown, margin tools, notices, and assistant blocks", () => {
		const bareMd = [
			`Bare paragraph with ${URL} wrapped in block.`,
			"",
			"| Key | Val |",
			"| --- | --- |",
			`| k1 | ${URL} |`,
		].join("\n");

		// Verify paintBlock directly emits non-undefined selection for bare <md>, margin:true tool, leading-blank notice, and spaceAfter assistant.
		const env = staticEnvironment(currentTheme());
		const probeSurface = createSurface(() => ({
			main: [
				<col role="omp.block">
					<md text={bareMd} />
				</col>,
				<col role="omp.block">
					<tool
						role="omp.tool.bash"
						name="bash"
						status="done"
						title="Bash"
						term={{ look: "bash", header: true, outcome: "success", result: true, expanded: true }}
					>
						<col>
							<code key="input" text={`echo ${URL}`} />
							<ansi key="output" text={`bash wrapped output ${URL} end`} />
						</col>
					</tool>
				</col>,
				<col role="omp.block">
					<card
						role="omp.notice.box"
						term={{
							severity: "warning",
							box: { header: `Notice ${URL}`, body: [`See ${URL} carefully.`] },
						}}
					/>
				</col>,
				<col role="omp.block">
					<col role="omp.assistant">
						<section role="omp.thinking" term={{ spaceAfter: true }}>
							<md text={`Thinking about ${URL} now.`} />
						</section>
					</col>
				</col>,
			],
		}));
		try {
			for (const node of probeSurface.main()) {
				const painted = paintNode(env, node, 48);
				expect(painted.selection).toBeDefined();
				expect(painted.selection!.length).toBe(painted.rows.length);
			}
		} finally {
			probeSurface.dispose();
		}

		// Mount all four blocks through a real Transcript instance (which wraps every block in <col role="omp.block">).
		createRoot(dispose => {
			try {
				const transcript = new Transcript();
				transcript.append(() => <md text={bareMd} />);
				transcript.append(() => (
					<tool
						role="omp.tool.bash"
						name="bash"
						status="done"
						title="Bash"
						term={{ look: "bash", header: true, outcome: "success", result: true, expanded: true }}
					>
						<col>
							<code key="input" text={`echo ${URL}`} />
							<ansi key="output" text={`bash wrapped output ${URL} end`} />
						</col>
					</tool>
				));
				transcript.append(() => (
					<card
						role="omp.notice.box"
						term={{
							severity: "warning",
							box: { header: `Warn ${URL}`, body: [`See ${URL} carefully.`] },
						}}
					/>
				));

				copied = [];
				term = createTestTerminal(
					() => ({
						main: transcript.nodes(),
						dock: <rows lines={["composer"]} />,
					}),
					{
						columns: 52,
						rows: 34,
						theme: currentTheme(),
						separator: transcript.separator,
						screen: () => "fullscreen",
						scrollbar: () => false,
						copySelection: text => copied.push(text),
					},
				);

				const rows = term.rows();
				const plain = rows.map(plainTranscriptText);

				// 1. Bare <md> table inside Transcript / omp.block: single-cell URL drag excludes leading space, borders, and adjacent cell.
				const tableTop = plain.findIndex(line => line.includes("k1") && line.includes("https://"));
				const tableBot = plain.findIndex((line, i) => i > tableTop && line.includes("5120"));
				expect(tableTop).toBeGreaterThan(0);
				expect(tableBot).toBeGreaterThan(tableTop);
				mouse("press", tableTop, colOf(rows[tableTop]!, "https://"));
				mouse("drag", tableBot, lastColOf(rows[tableBot]!, "5120"));
				for (let r = tableTop; r <= tableBot; r++) {
					const inv = inverseText(term.rows()[r]!);
					expect(inv).not.toContain("│");
					expect(inv).not.toContain("k1");
				}
				mouse("release", tableBot, lastColOf(rows[tableBot]!, "5120"));
				expect(copied.at(-1)).toBe(URL);

				// 2. Bash tool card (margin: true) inside Transcript / omp.block: borders excluded and soft wraps restored.
				const bashCmdRow = plain.findIndex(line => line.includes("$ echo"));
				const bashOutEnd = plain.findIndex((line, i) => i > bashCmdRow && line.includes("end"));
				expect(bashCmdRow).toBeGreaterThan(tableBot);
				expect(bashOutEnd).toBeGreaterThan(bashCmdRow);
				mouse("press", bashCmdRow, 0);
				mouse("drag", bashOutEnd, 51);
				for (let r = bashCmdRow; r <= bashOutEnd; r++) {
					expect(inverseText(term.rows()[r]!)).not.toMatch(/[│─╭╮╰╯├┤]/);
				}
				mouse("release", bashOutEnd, 51);
				expect(copied.at(-1)).toBe(`$ echo ${URL}\nbash wrapped output ${URL} end`);

				// 3. Inverse notice box inside Transcript / omp.block: keeps space before wrapped URL and excludes fill padding.
				const noticeStart = plain.findIndex(line => line.includes("See"));
				const noticeEnd = plain.findIndex((line, i) => i >= noticeStart && line.includes("carefully."));
				expect(noticeStart).toBeGreaterThan(bashOutEnd);
				expect(noticeEnd).toBeGreaterThan(noticeStart);
				mouse("press", noticeStart, 0);
				mouse("release", noticeEnd, 51);
				expect(copied.at(-1)).toBe(`See ${URL} carefully.`);
			} finally {
				term?.dispose();
				term = undefined;
				dispose();
			}
		});
	});

	it("clamps table bounds and rewrites truncated joins in headAndTail tool allocations and 1-row user bubbles", () => {
		const env = staticEnvironment(currentTheme());
		const readMd = [
			`First paragraph ${URL} wrapped cleanly.`,
			"",
			"| ColA | ColB |",
			"| --- | --- |",
			`| k1 | ${URL} |`,
			"| k2 | alpha beta gamma delta |",
		].join("\n");
		const surface = createSurface(() => ({
			main: [
				<tool
					role="omp.tool.bash"
					name="bash"
					status="done"
					title="Bash"
					term={{ look: "bash", header: true, outcome: "success", result: true, expanded: true }}
				>
					<col>
						<code key="input" text={`echo first-long-command-argument ${URL} tail`} />
						<ansi key="output" text={`line1\nline2\nline3 ${URL} end`} />
					</col>
				</tool>,
				<tool
					role="omp.tool.custom_demo"
					name="custom_demo"
					status="done"
					title="DemoTool with a long wrapped heading title"
					term={{ expanded: true }}
				>
					<ansi text={`first line\n\nline2\n\nline3 ${URL} end`} />
				</tool>,
				<tool
					role="omp.tool.read"
					name="read"
					status="done"
					title="Read"
					term={{ phase: "markdown", display: "doc.md", content: readMd, expanded: true }}
				>
					<md text={readMd} />
				</tool>,
				<card role="omp.user">
					<md text={`| A | B |\n| --- | --- |\n| x | ${URL} |`} />
				</card>,
				<card role="omp.user">
					<md text={`Wrapped user prompt with ${URL} spanning multiple rows.`} />
				</card>,
			],
		}));
		try {
			const [bashNode, customNode, readNode, userTableNode, userProseNode] = surface.main();

			// Allocated height triggers headAndTail in tools/block.ts.
			const allocatedBash = paintNode(env, bashNode!, 36, 7);
			expect(allocatedBash.rows.length).toBe(7);
			expect(allocatedBash.selection).toBeDefined();
			expect(allocatedBash.selection!.length).toBe(7);
			for (const seg of allocatedBash.selection![0]!.segments) expect(seg.join).toBe("newline");
			for (const seg of allocatedBash.selection!.at(-1)!.segments) expect(seg.join).toBe("newline");
			const line2Idx = allocatedBash.rows.findIndex(r => plainTranscriptText(r).includes("line2"));
			expect(line2Idx).toBeGreaterThan(0);
			for (const seg of allocatedBash.selection![line2Idx]!.segments) expect(seg.join).toBe("newline");

			// Boxed default tool with wrapped 2-row heading (`head = 3`) and blank lines skipped by headAndTail.
			const allocatedCustom = paintNode(env, customNode!, 36, 7);
			expect(allocatedCustom.rows.length).toBe(7);
			expect(allocatedCustom.selection).toBeDefined();
			expect(allocatedCustom.selection![1]!.segments[0]?.join).toBe("space");
			expect(allocatedCustom.selection![2]!.segments[0]?.join).toBe("newline");
			const customLine2Idx = allocatedCustom.rows.findIndex(r => plainTranscriptText(r).includes("line2"));
			expect(customLine2Idx).toBeGreaterThan(2);
			for (const seg of allocatedCustom.selection![customLine2Idx]!.segments) expect(seg.join).toBe("newline");
			for (const seg of allocatedCustom.selection!.at(-1)!.segments) expect(seg.join).toBe("newline");

			// Allocated height on a markdown Read tool with a table: tail preserves remapped table refs and valid joins.
			const allocatedRead = paintNode(env, readNode!, 40, 6);
			expect(allocatedRead.rows.length).toBe(6);
			expect(allocatedRead.selection).toBeDefined();
			let foundTailTable = false;
			for (const row of allocatedRead.selection!) {
				for (const seg of row.segments) {
					if (seg.table) {
						foundTailTable = true;
						expect(seg.table.topRow).toBeGreaterThanOrEqual(0);
						expect(seg.table.bottomRow).toBeLessThan(allocatedRead.rows.length);
					}
				}
			}
			expect(foundTailTable).toBe(true);
			for (const seg of allocatedRead.selection!.at(-1)!.segments) expect(seg.join).toBe("newline");

			// 1-row user bubble with table: topRow and bottomRow clamped to 0 and join forced to "newline".
			const oneRowTable = paintNode(env, userTableNode!, 32, 1);
			expect(oneRowTable.rows.length).toBe(1);
			expect(oneRowTable.selection).toBeDefined();
			expect(oneRowTable.selection!.length).toBe(1);
			for (const seg of oneRowTable.selection![0]!.segments) {
				expect(seg.join).toBe("newline");
				if (seg.table) {
					expect(seg.table.topRow).toBe(0);
					expect(seg.table.bottomRow).toBe(0);
				}
			}

			// 1-row user bubble with wrapped prose: join forced to "newline".
			const oneRowProse = paintNode(env, userProseNode!, 28, 1);
			expect(oneRowProse.rows.length).toBe(1);
			expect(oneRowProse.selection?.[0]?.segments[0]?.join).toBe("newline");
		} finally {
			surface.dispose();
		}
	});

	it("preserves shifted selection metadata in omp.figures, paddedMarkdown, Read markdown/code cells, and collapsed bash output", () => {
		const tableMd = [
			`Intro line with ${URL} wrapping cleanly.`,
			"",
			"| Col | Link |",
			"| --- | --- |",
			`| Row1 | ${URL} |`,
			"| Row2 | second cell value |",
		].join("\n");

		// 1. omp.figures with bare <md> (prose + table) and fallback omp.figure.svg (paddedMarkdown).
		mountMain(
			() => (
				<col role="omp.block">
					<col role="omp.figures">
						<md text={tableMd} />
						<image role="omp.figure.svg" alt="svg" term={{ code: `\`\`\`ts\nconst url = "${URL}";\n\`\`\`` }} />
					</col>
				</col>
			),
			{ columns: 52, rows: 24 },
		);
		const figRows = term!.rows();
		const figPlain = figRows.map(plainTranscriptText);
		const figUrlTop = figPlain.findIndex(line => line.includes("Row1") && line.includes("https://"));
		const figUrlBot = figPlain.findIndex((line, i) => i > figUrlTop && line.includes("5120"));
		expect(figUrlTop).toBeGreaterThan(0);
		expect(figUrlBot).toBeGreaterThan(figUrlTop);
		mouse("press", figUrlTop, colOf(figRows[figUrlTop]!, "https://"));
		mouse("drag", figUrlBot, lastColOf(figRows[figUrlBot]!, "5120"));
		for (let r = figUrlTop; r <= figUrlBot; r++) {
			const inv = inverseText(term!.rows()[r]!);
			expect(inv).not.toContain("│");
			expect(inv).not.toContain("Row1");
		}
		mouse("release", figUrlBot, lastColOf(figRows[figUrlBot]!, "5120"));
		expect(copied.at(-1)).toBe(URL);

		const svgCodeStart = figPlain.findIndex(line => line.includes("const url"));
		const svgCodeEnd = figPlain.findIndex((line, i) => i >= svgCodeStart && line.includes('";'));
		expect(svgCodeStart).toBeGreaterThan(figUrlBot);
		mouse("press", svgCodeStart, 0);
		mouse("release", svgCodeEnd, 51);
		expect(copied.at(-1)).toBe(`const url = "${URL}";`);

		// 2. Read tool (phase: "markdown", expanded) inside omp.block: outer frame and inner Markdown table borders excluded, TSV and soft wraps restored.
		mountMain(
			() => (
				<col role="omp.block">
					<tool
						role="omp.tool.read"
						name="read"
						status="done"
						title="Read"
						term={{ phase: "markdown", display: "doc.md", content: tableMd, expanded: true }}
					>
						<md text={tableMd} />
					</tool>
				</col>
			),
			{ columns: 56, rows: 24 },
		);
		const rdRows = term!.rows();
		const rdPlain = rdRows.map(plainTranscriptText);
		const rdIntroTop = rdPlain.findIndex(line => line.includes("Intro line"));
		const rdIntroBot = rdPlain.findIndex((line, i) => i > rdIntroTop && line.includes("cleanly."));
		expect(rdIntroTop).toBeGreaterThan(0);
		expect(rdIntroBot).toBeGreaterThan(rdIntroTop);
		mouse("press", rdIntroTop, 0);
		mouse("drag", rdIntroBot, 55);
		for (let r = rdIntroTop; r <= rdIntroBot; r++) expect(inverseText(term!.rows()[r]!)).not.toContain("│");
		mouse("release", rdIntroBot, 55);
		expect(copied.at(-1)).toBe(`Intro line with ${URL} wrapping cleanly.`);

		const rdHeader = rdPlain.findIndex(line => line.includes("Col") && line.includes("Link"));
		const rdRow2 = rdPlain.findIndex(line => line.includes("Row2") && line.includes("value"));
		expect(rdHeader).toBeGreaterThan(rdIntroBot);
		expect(rdRow2).toBeGreaterThan(rdHeader);
		mouse("press", rdHeader, colOf(rdRows[rdHeader]!, "Col"));
		mouse("drag", rdRow2, lastColOf(rdRows[rdRow2]!, "value"));
		for (let r = rdHeader; r <= rdRow2; r++) {
			expect(inverseText(term!.rows()[r]!)).not.toMatch(/[│─┌┐└┘├┤┬┴┼]/);
		}
		mouse("release", rdRow2, lastColOf(rdRows[rdRow2]!, "value"));
		expect(copied.at(-1)).toBe(`Col\tLink\nRow1\t${URL}\nRow2\tsecond cell value`);

		// 2b. Collapsed Read markdown tool truncating inside a multi-row table must clamp table.bottomRow and keep following blocks selectable.
		const tallTableMd = [
			"Header paragraph above the table.",
			"",
			"Second paragraph.",
			"",
			"| Col | Link |",
			"| --- | --- |",
			`| Row1 | ${URL} |`,
			`| Row2 | ${URL} |`,
			`| Row3 | ${URL} |`,
		].join("\n");
		mountMain(
			() => (
				<col>
					<col role="omp.block">
						<tool
							role="omp.tool.read"
							name="read"
							status="done"
							title="Read"
							term={{ phase: "markdown", display: "tall.md", content: tallTableMd, expanded: false }}
						>
							<md text={tallTableMd} />
						</tool>
					</col>
					<col role="omp.block">
						<text>{"AfterReadText"}</text>
					</col>
				</col>
			),
			{ columns: 48, rows: 22 },
		);
		const crRows = term!.rows();
		const crPlain = crRows.map(plainTranscriptText);
		const crRow1 = crPlain.findIndex(line => line.includes("Row1"));
		const crAfter = crPlain.findIndex(line => line.includes("AfterReadText"));
		expect(crRow1).toBeGreaterThan(0);
		expect(crAfter).toBeGreaterThan(crRow1);
		mouse("press", crRow1, colOf(crRows[crRow1]!, "Row1"));
		mouse("release", crAfter, lastColOf(crRows[crAfter]!, "AfterReadText"));
		expect(copied.at(-1)).toContain("Row1\t");
		expect(copied.at(-1)).toContain("more line");
		expect(copied.at(-1)).toContain("AfterReadText");

		// 3. Read tool (code preview with line numbers) inside omp.block: excludes frame borders and line-number gutter, restores soft wraps and indentation.
		const codeText = `function f() {\n  const u = "${URL}";\n\n  return u;\n}`;
		mountMain(
			() => (
				<col role="omp.block">
					<tool
						role="omp.tool.read"
						name="read"
						status="done"
						title="Read"
						term={{
							phase: "code",
							display: "a.ts",
							content: codeText,
							language: "ts",
							startLine: 10,
							expanded: true,
						}}
					/>
				</col>
			),
			{ columns: 44, rows: 16 },
		);
		const codeRows = term!.rows();
		const codePlain = codeRows.map(plainTranscriptText);
		const fnRow = codePlain.findIndex(line => line.includes("function f()"));
		const closeRow = codePlain.findIndex((line, i) => i > fnRow && line.includes("}"));
		expect(fnRow).toBeGreaterThan(0);
		expect(closeRow).toBeGreaterThan(fnRow);
		mouse("press", fnRow, 0);
		mouse("drag", closeRow, 43);
		for (let r = fnRow; r <= closeRow; r++) {
			const inv = inverseText(term!.rows()[r]!);
			expect(inv).not.toContain("│");
			expect(inv).not.toMatch(/\b1[0-4]\b/);
		}
		mouse("release", closeRow, 43);
		expect(copied.at(-1)).toBe(codeText);

		// 4. Collapsed bash output (via tailBlock): keeps soft-wrap join semantics on long output lines and excludes borders.
		const longBashOut = [
			"earlier-1",
			"earlier-2",
			"earlier-3",
			`final collapsed output line with ${URL} and trailing words.`,
		].join("\n");
		mountMain(
			() => (
				<col role="omp.block">
					<tool
						role="omp.tool.bash"
						name="bash"
						status="done"
						title="Bash"
						term={{
							look: "bash",
							header: true,
							outcome: "success",
							result: true,
							expanded: false,
							previewLines: 3,
						}}
					>
						<col>
							<code key="input" text="echo collapsed" />
							<ansi key="output" text={longBashOut} />
						</col>
					</tool>
				</col>
			),
			{ columns: 48, rows: 16 },
		);
		const bashRows = term!.rows();
		const bashPlain = bashRows.map(plainTranscriptText);
		const collapsedTop = bashPlain.findIndex(line => line.includes("final collapsed"));
		const collapsedBot = bashPlain.findIndex((line, i) => i > collapsedTop && line.includes("words."));
		expect(collapsedTop).toBeGreaterThan(0);
		expect(collapsedBot).toBeGreaterThan(collapsedTop);
		mouse("press", collapsedTop, 0);
		mouse("drag", collapsedBot, 47);
		for (let r = collapsedTop; r <= collapsedBot; r++) expect(inverseText(term!.rows()[r]!)).not.toContain("│");
		mouse("release", collapsedBot, 47);
		expect(copied.at(-1)).toBe(`final collapsed output line with ${URL} and trailing words.`);
	});

	it("preserves single-cell lock and TSV copy on fixed-height headAndTail Read markdown tables", () => {
		const mdTable = [
			"| Name | Link | Note |",
			"| --- | --- | --- |",
			`| Doc | ${URL} | 中文超长说明会自动折行到下一行继续显示 |`,
		].join("\n");
		const env = staticEnvironment(currentTheme());
		const surface = createSurface(() => ({
			main: (
				<tool
					role="omp.tool.read"
					name="read"
					status="done"
					title="Read"
					term={{ phase: "markdown", display: "doc.md", content: mdTable, expanded: true }}
				>
					<md text={mdTable} />
				</tool>
			),
		}));
		try {
			const readNode = surface.main()[0]!;
			const allocated = paintNode(env, readNode, 52, 8);
			expect(allocated.rows.length).toBe(8);
			expect(allocated.selection).toBeDefined();

			const doc = new TranscriptDocument(
				() => allocated.rows,
				[{ node: readNode, top: 0, lead: 0, index: 0, size: allocated.rows.length }],
				allocated.rows.length,
				() => allocated.selection,
			);
			const localCopied: string[] = [];
			const pointer = new TranscriptPointer({
				available: () => true,
				document: () => doc,
				scroll: () => {},
				scrollTo: () => {},
				now: () => 1000,
				wheelLines: () => 3,
				copyOnSelect: () => true,
				copy: text => localCopied.push(text),
			});
			const renderView = (): string[] => {
				const rows = [...allocated.rows];
				pointer.update(
					{
						doc,
						top: 0,
						width: 52,
						rows: allocated.rows.length,
						content: allocated.rows.length,
						scrollbar: false,
					},
					rows,
					currentTheme(),
				);
				return rows;
			};
			renderView();

			const plain = allocated.rows.map(plainTranscriptText);
			const docTop = plain.findIndex(line => line.includes("Doc") && line.includes("https://"));
			const urlBot = plain.findIndex((line, i) => i > docTop && line.includes("04645120"));
			const noteBot = plain.findIndex((line, i) => i >= docTop && line.includes("续显示"));
			expect(docTop).toBeGreaterThan(0);
			expect(urlBot).toBeGreaterThan(docTop);
			expect(noteBot).toBeGreaterThanOrEqual(urlBot);

			// 1. Multi-column drag from `Doc` to `续显示`: copies clean TSV with zero column interleaving.
			pointer.input(
				{ action: "press", row: docTop, col: colOf(allocated.rows[docTop]!, "Doc"), button: "left", mods: [] },
				docTop,
			);
			pointer.capture(
				{
					action: "drag",
					row: noteBot,
					col: lastColOf(allocated.rows[noteBot]!, "续显示"),
					button: "left",
					mods: [],
				},
				noteBot,
			);
			pointer.capture(
				{
					action: "release",
					row: noteBot,
					col: lastColOf(allocated.rows[noteBot]!, "续显示"),
					button: "left",
					mods: [],
				},
				noteBot,
			);
			expect(localCopied.at(-1)).toBe(`Doc\t${URL}\t中文超长说明会自动折行到下一行继续显示`);

			// 2. Single-cell drag on the wrapped URL column: locks inside the URL cell without bleeding into `Doc` or `中文`.
			pointer.input(
				{ action: "press", row: docTop, col: colOf(allocated.rows[docTop]!, "https://"), button: "left", mods: [] },
				docTop,
			);
			pointer.capture(
				{
					action: "drag",
					row: urlBot,
					col: lastColOf(allocated.rows[urlBot]!, "04645120"),
					button: "left",
					mods: [],
				},
				urlBot,
			);
			const highlighted = renderView();
			let combinedInv = "";
			for (let r = docTop; r <= urlBot; r++) {
				const inv = inverseText(highlighted[r]!);
				expect(inv).not.toContain("│");
				expect(inv).not.toContain("Doc");
				expect(inv).not.toContain("中文");
				expect(inv).not.toContain("动折行");
				combinedInv += inv;
			}
			expect(combinedInv).toBe(URL);
			pointer.capture(
				{
					action: "release",
					row: urlBot,
					col: lastColOf(allocated.rows[urlBot]!, "04645120"),
					button: "left",
					mods: [],
				},
				urlBot,
			);
			expect(localCopied.at(-1)).toBe(URL);
		} finally {
			surface.dispose();
		}
	});

	it("separates truncated assistant error and advisor notes cleanly when truncation hits a mid-line decorative row", () => {
		// 1. Assistant error block truncated on a pure-ANSI transition DECORATIVE_ROW: does not glue with `… +N more lines`.
		mountMain(
			() => (
				<col role="omp.assistant">
					<col role="omp.error" term={{ preview: "hello            superlongwordwithoutspaces" }}>
						<text role="omp.error.message" lines={2} />
					</col>
				</col>
			),
			{ columns: 26, rows: 12 },
		);
		const errRows = term!.rows();
		const errPlain = errRows.map(plainTranscriptText);
		const errHello = errPlain.findIndex(line => line.includes("Error: hello"));
		const errMore = errPlain.findIndex(line => line.includes("more line"));
		expect(errHello).toBeGreaterThanOrEqual(0);
		expect(errMore).toBe(errHello + 2);
		expect(errPlain[errHello + 1]!.trim()).toBe("");
		mouse("press", errHello, colOf(errRows[errHello]!, "Error:"));
		mouse("release", errMore, lastColOf(errRows[errMore]!, "expand)"));
		expect(copied.at(-1)).toContain("Error: hello\n… +");

		// 2. Advisor card truncated on a mid-line decorative row (second paragraph via wrapWithBreaks) followed by another block.
		mountMain(
			() => (
				<col>
					<card
						role="omp.advisor"
						term={{
							expanded: false,
							collapsedLines: 3,
							notes: [
								{
									severity: "concern",
									note: "Intro\n\x1b[31mhello            superlongwordwithoutspaces\x1b[0m",
								},
							],
						}}
					/>
					<text>{"AfterAdvisor"}</text>
				</col>
			),
			{ columns: 22, rows: 12 },
		);
		const advRows = term!.rows();
		const advPlain = advRows.map(plainTranscriptText);
		const advHello = advPlain.findIndex(line => line.includes("hello"));
		const advAfter = advPlain.findIndex(line => line.includes("AfterAdvisor"));
		expect(advHello).toBeGreaterThan(0);
		expect(advAfter).toBe(advHello + 2);
		mouse("press", advHello, colOf(advRows[advHello]!, "hello"));
		mouse("release", advAfter, lastColOf(advRows[advAfter]!, "AfterAdvisor"));
		expect(copied.at(-1)).toBe("hello\nAfterAdvisor");

		// 3. Advisor note whose first paragraph ends in trailing spaces + ANSI escape (DECORATIVE_ROW tail in wrapVarying) must not glue with the next paragraph.
		mountMain(
			() => (
				<card
					role="omp.advisor"
					term={{
						expanded: true,
						notes: [
							{
								severity: "concern",
								note: "\x1b[31mhello            \x1b[0m\nSecond",
							},
						],
					}}
				/>
			),
			{ columns: 28, rows: 10 },
		);
		const adv2Rows = term!.rows();
		const adv2Plain = adv2Rows.map(plainTranscriptText);
		const adv2Hello = adv2Plain.findIndex(line => line.includes("hello"));
		const adv2Second = adv2Plain.findIndex(line => line.includes("Second"));
		expect(adv2Hello).toBeGreaterThan(0);
		expect(adv2Second).toBe(adv2Hello + 2);

		mouse("press", adv2Hello, colOf(adv2Rows[adv2Hello]!, "hello"));
		mouse("release", adv2Second, lastColOf(adv2Rows[adv2Second]!, "Second"));
		expect(copied.at(-1)).toBe("hello\nSecond");

		term!.tick(600);
		const adv2HelloCol = colOf(adv2Rows[adv2Hello]!, "hello");
		click(adv2Hello, adv2HelloCol);
		click(adv2Hello, adv2HelloCol);
		click(adv2Hello, adv2HelloCol);
		expect(copied.at(-1)).toBe("⟦concern⟧ hello");
	});
});
