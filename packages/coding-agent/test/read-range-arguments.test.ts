import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ReadTool, translateReadRangeArguments } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fileToolSession } from "./helpers/Ucodingagen24";

describe("read range arguments", () => {
	let temp: TempDir;
	let tool: ReadTool;
	beforeEach(async () => {
		temp = TempDir.createSync("read-range-args-");
		await Bun.write(temp.join("n.txt"), `${Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
		tool = new ReadTool(
			fileToolSession(temp.path(), Settings.isolated({ "edit.mode": "replace", readLineNumbers: false })),
		);
	});
	afterEach(() => {
		temp.removeSync();
	});

	async function readText(args: Record<string, unknown>): Promise<string> {
		const { content } = await tool.execute("read", args as { path: string });
		return content.map(block => (block.type === "text" ? block.text : "")).join("\n");
	}

	it.each([
		[{ offset: 20, limit: 5 }, "line 20\nline 21\nline 22\nline 23\nline 24\n"],
		[{ offset: "20", limit: "5" }, "line 20\nline 21\nline 22\nline 23\nline 24\n"],
		[{ limit: 5 }, "line 1\nline 2\nline 3\nline 4\nline 5\n"],
		[{ offset: 38 }, "line 38\nline 39\nline 40\n"],
		[{ offset: -3 }, "line 38\nline 39\nline 40\n"],
		[{ start_line: 3, end_line: 6 }, "line 3\nline 4\nline 5\nline 6\n"],
		[{ startLine: 3, endLine: 5 }, "line 3\nline 4\nline 5\n"],
		[{ from: 3, to: 5 }, "line 3\nline 4\nline 5\n"],
		[{ start_line: 20, limit: 3 }, "line 20\nline 21\nline 22\n"],
		[{ view_range: [10, 12] }, "line 10\nline 11\nline 12\n"],
		[{ view_range: [38, -1] }, "line 38\nline 39\nline 40\n"],
		[{ view_range: [10] }, "line 10\n"],
		[{ line_range: [10, 12] }, "line 10\nline 11\nline 12\n"],
		[{ range: "20-22" }, "line 20\nline 21\nline 22\n"],
		[{ range: "L20..L22" }, "line 20\nline 21\nline 22\n"],
		[{ range: "20+3" }, "line 20\nline 21\nline 22\n"],
		[{ range: "-2" }, "line 39\nline 40\n"],
		[{ range: { start: 20, end: 22 } }, "line 20\nline 21\nline 22\n"],
		[{ lines: "20-21, 39-40" }, "line 20\nline 21\nline 39\nline 40\n"],
		[{ offset: 20, limit: 3, range: "20-22" }, "line 20\nline 21\nline 22\n"],
	])("translates %j into inline path selector (with :raw)", async (range, expected) => {
		expect(await readText({ path: "n.txt:raw", ...range })).toBe(expected);
	});

	it("translates range arguments on plain (non-raw) reads and raw: true", async () => {
		const text = await readText({ path: "n.txt", offset: 20, limit: 3 });
		expect(text).toContain("line 20");
		expect(text).toContain("line 22");
		expect(text).not.toContain("line 1\n");
		expect(text).not.toContain("line 40");

		expect(await readText({ path: "n.txt", offset: 20, limit: 3, raw: true })).toBe("line 20\nline 21\nline 22\n");
		expect(await readText({ path: "n.txt:20-22", raw: true })).toBe("line 20\nline 21\nline 22\n");
		expect(await readText({ path: "n.txt:20-22", offset: 20, limit: 3, raw: true })).toBe(
			"line 20\nline 21\nline 22\n",
		);
	});

	it("reads normally when range arguments are sent as null or raw: false", async () => {
		const text = await readText({ path: "n.txt", offset: null, limit: null, raw: false });
		expect(text).toContain("line 1\n");
		expect(text).toContain("line 40");
	});

	it("translates range arguments on files whose literal name looks like a selector", async () => {
		await Bun.write(temp.join("notes:1-5"), "a\nb\nc\nd\n");
		expect(await readText({ path: "notes:1-5", offset: 2, limit: 2, raw: true })).toBe("b\nc\n");
	});

	it("keeps an open-ended selector on an extensionless file, refusing range arguments that conflict with it", async () => {
		await Bun.write(temp.join("Makefile"), `${Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
		const rest = `${Array.from({ length: 21 }, (_, i) => `line ${i + 20}`).join("\n")}\n`;
		expect(await readText({ path: "Makefile:20-", offset: 20, raw: true })).toBe(rest);
		await expect(readText({ path: "Makefile:20-", limit: 5 })).rejects.toThrow(
			"Put the line range in path instead: Makefile:1-5",
		);
	});

	it("folds a repeated-colon list on an extensionless file before checking range arguments", async () => {
		await Bun.write(temp.join("Makefile"), `${Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
		expect(await readText({ path: "Makefile:1-3,:-3", raw: true })).toBe(
			"line 1\nline 2\nline 3\nline 38\nline 39\nline 40\n",
		);
		expect(await readText({ path: "Makefile:1-3,:-3", range: "1-3,-3", raw: true })).toBe(
			"line 1\nline 2\nline 3\nline 38\nline 39\nline 40\n",
		);
		await expect(readText({ path: "Makefile:1-3,:-3", limit: 5 })).rejects.toThrow(
			"Put the line range in path instead: Makefile:1-5",
		);
	});

	it("translates range arguments after agent-loop validation", async () => {
		const validated = validateAgentToolArguments(
			tool as never,
			{
				type: "toolCall",
				id: "call-1",
				name: "read",
				arguments: { path: "n.txt", offset: 20, limit: 3, raw: true },
			} as never,
		);
		expect(await readText(validated as Record<string, unknown>)).toBe("line 20\nline 21\nline 22\n");
	});

	it("translates URLs and internal URLs with proper host-port slash and scheme selector checks", () => {
		expect(translateReadRangeArguments({ offset: 10, limit: 5 }, "https://example.com:8080")).toBe(
			"https://example.com:8080/:10-14",
		);
		expect(translateReadRangeArguments({ offset: 10, limit: 5 }, "https://example.com:raw")).toBe(
			"https://example.com/:raw:10-14",
		);
		expect(translateReadRangeArguments({ offset: 10, limit: 5 }, "https://example.com/a:raw")).toBe(
			"https://example.com/a:raw:10-14",
		);
		expect(translateReadRangeArguments({ offset: 10, limit: 5 }, "local://out.log")).toBe("local://out.log:10-14");
		expect(translateReadRangeArguments({ offset: 10, limit: 5 }, "ssh://box/etc/hosts")).toBe(
			"ssh://box/etc/hosts:10-14",
		);
		expect(() => translateReadRangeArguments({ offset: 1, limit: 5 }, "mcp://server/doc")).toThrow(
			"Put the line range in path instead:",
		);
	});

	it.each([
		[{ path: "n.txt", limit: "all" }, "n.txt:A-B"],
		[{ path: "n.txt", offset: 0, limit: 5 }, "n.txt:A-B"],
		[{ path: "n.txt", start_line: 10, end_line: 5 }, "n.txt:A-B"],
		[{ path: "n.txt", offset: -4, limit: 2 }, "n.txt:A-B"],
		[{ path: "n.txt", offset: 1, limit: 5, start_line: 10, end_line: 15 }, "n.txt:10-15"],
		[{ path: "n.txt:5-10", offset: 20, limit: 3 }, "n.txt:20-22"],
		[{ path: "n.txt:conflicts", offset: 1, limit: 5 }, "n.txt:1-5"],
		[{ path: "n.txt;n.txt", offset: 1, limit: 5 }, "n.txt;n.txt:1-5"],
	])("refuses untranslatable or conflicting call %j", async (args, example) => {
		await expect(readText(args)).rejects.toThrow(`Put the line range in path instead: ${example}`);
	});
});
