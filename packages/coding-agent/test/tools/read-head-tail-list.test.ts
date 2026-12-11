import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { parseSel, resolveTailSelector } from "@oh-my-pi/pi-coding-agent/tools/read-selector";
import { splitInternalUrlSel, splitPathAndSel } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function getTextOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(c => (c.type === "text" && c.text !== undefined ? [c.text] : [])).join("\n");
}

/** Lines `row-1` … `row-N`, each marker unique so presence checks cannot match a neighbour. */
function rows(count: number): string {
	return `${Array.from({ length: count }, (_, index) => `row-${index + 1}.`).join("\n")}\n`;
}

/** `[start, end]` pairs as line ranges. */
interface LineRange {
	startLine: number;
	endLine: number | undefined;
}
const ranges = (...pairs: [number, number | undefined][]): LineRange[] =>
	pairs.map(([startLine, endLine]) => ({ startLine, endLine }));

describe("comma line lists with a tail chunk", () => {
	// Every row names `raw`: bun treats a callback parameter past the row's length as `done`.
	it.each<[string, number, LineRange[], true | undefined]>([
		// The listed ranges stay next to the last N lines; a bare number is that one line.
		["1-12,-15", 100, ranges([1, 12], [86, 100]), undefined],
		["19,-5", 100, ranges([19, 19], [96, 100]), undefined],
		// Ranges merge with the tail.
		["1-12,-15", 20, ranges([1, 20]), undefined],
		["90-,-5", 100, ranges([90, undefined]), undefined],
		// A range inside the tail must not cut off an open-ended range after it.
		["1-2,90-92,95-,-15", 100, ranges([1, 2], [86, undefined]), undefined],
		// A disjoint range past EOF stays, so the reader can report it.
		["1-2,500-510,-3", 100, ranges([1, 2], [98, 100], [500, 510]), undefined],
		["raw:1-2,-2", 10, ranges([1, 2], [9, 10]), true],
	])("resolves %p over %d lines", (selector, total, expected, raw) => {
		expect<unknown>(resolveTailSelector(parseSel(selector), total)).toEqual({ kind: "lines", ranges: expected, raw });
	});
});

describe("splitting a list that repeats its colon", () => {
	it.each<{ input: string; path: string; sel: string; fold?: false }>([
		// The repeated colon folds in either raw order.
		{ input: "a.txt:1-30,:-30", path: "a.txt", sel: "1-30,-30" },
		{ input: "a.txt:1-3,:5-6,:-3:raw", path: "a.txt", sel: "1-3,5-6,-3:raw" },
		{ input: "a.txt:raw:1-3,:-3", path: "a.txt", sel: "raw:1-3,-3" },
		{ input: "a.txt:1-30,:-30", path: "a.txt:1-30,", sel: "-30", fold: false },
		// A colon between two line numbers in a list is the range dash.
		{ input: "a.ts:20:40,85:100,165:185,510:700", path: "a.ts", sel: "20-40,85-100,165-185,510-700" },
		{ input: "a.ts:raw:5,20:40", path: "a.ts", sel: "raw:5,20-40" },
		{ input: "a.ts:20:40,85-90:raw", path: "a.ts", sel: "20-40,85-90:raw" },
		// Without a comma the colon may be a timestamp or line:column, so it stays in the path.
		{ input: "clip.mp4:1:30", path: "clip.mp4:1", sel: "30" },
		{ input: "a.ts:20:40,85:100", path: "a.ts:20:40,85", sel: "100", fold: false },
	])("splits $input", ({ input, path, sel, fold }) => {
		expect(splitPathAndSel(input, fold === false ? { foldListColons: false } : undefined)).toEqual({ path, sel });
	});

	it("folds internal URL lists too, and handles long lists in one pass", () => {
		const linesSpec = () => ({ selectors: "lines" as const });
		expect(splitInternalUrlSel("local://7.log:1-3,:-3:raw", linesSpec)).toEqual({
			path: "local://7.log",
			sel: "1-3,-3:raw",
		});
		expect(splitInternalUrlSel("local://7.log:20:40,85:100:raw", linesSpec)).toEqual({
			path: "local://7.log",
			sel: "20-40,85-100:raw",
		});
		const list = `1${",:1".repeat(6400)}`;
		expect(splitPathAndSel(`a.txt:${list}`).path).toBe("a.txt");
		expect(splitPathAndSel(`a.txt:${list}x`)).toEqual({ path: `a.txt:${list}x` });
	});
});

describe("read tool head+tail selectors", () => {
	let testDir: string;
	let filePath: string;
	let tool: ReadTool;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-head-tail-"));
		filePath = path.join(testDir, "data.txt");
		await Bun.write(filePath, rows(200));
		await Bun.write(path.join(testDir, "session", "local", "7.log"), rows(200));
		tool = new ReadTool({
			cwd: testDir,
			hasUI: false,
			getSessionFile: () => path.join(testDir, "session.jsonl"),
			getSessionSpawns: () => "*",
			getArtifactsDir: () => path.join(testDir, "session"),
			settings: Settings.isolated(),
		} satisfies ToolSession);
	});

	afterEach(async () => {
		await fs.rm(testDir, { recursive: true, force: true });
	});

	it("diagnoses a colon between line numbers only when the underlying path exists", async () => {
		const read = (input: string) => tool.execute("read", { path: input });
		await expect(read(`${filePath}:1:2`)).rejects.toThrow(":1-2");
		// A compiler-style line:column must not be offered as a range that fails as reversed.
		await expect(read(`${filePath}:3:1`)).rejects.toThrow("Use :3 for a single line.");
		await expect(read(`${filePath}.missing:1:2`)).rejects.toThrow("not found");
		// The path may also resolve only by unique suffix.
		await Bun.write(path.join(testDir, "nested", "deep.txt"), rows(5));
		await expect(read("deep.txt:1:2")).rejects.toThrow(":1-2");
		if (process.platform !== "win32") {
			await Bun.write(`${filePath}:1`, "literal first\nliteral second\n");
			expect(getTextOutput(await read(`${filePath}:1:2`))).toContain("literal second");
		}
	});

	it.each([
		// Files: head and tail ranges in every colon and raw spelling.
		["file", "1-3,-3", [1, 2, 3, 198, 199, 200]],
		["file", "1-3,:-3", [1, 2, 3, 198, 199, 200]],
		["file", "1-3,:-3:raw", [1, 2, 3, 198, 199, 200]],
		["file", "raw:1-3,:-3", [1, 2, 3, 198, 199, 200]],
		["spill", "1-12,-15", [1, 12, 186, 200]],
		["spill", "1-12,:-15:raw", [1, 12, 186, 200]],
		// Lists written with colon dashes.
		["file", "2:3,198:199", [2, 3, 198, 199]],
		["spill", "2:3,198:199", [2, 3, 198, 199]],
	] as const)("reads every listed range of a %s for :%s", async (target, selector, lines) => {
		const base = target === "file" ? filePath : "local://7.log";
		const output = getTextOutput(await tool.execute("list", { path: `${base}:${selector}` }));
		expect(output).not.toContain("interpreted as 2 paths");
		for (const line of lines) expect(output).toContain(`row-${line}.`);
		expect(output).not.toContain("row-100.");
	});

	it("reads the tail of an existing file named like the list's head", async () => {
		await Bun.write(`${filePath}:1-3,`, "literal-1.\nliteral-2.\nliteral-3.\n");
		const output = getTextOutput(await tool.execute("literal-base", { path: `${filePath}:1-3,:-1` }));

		expect(output).toContain("literal-3.");
		expect(output).not.toContain("row-1.");
	});
});
