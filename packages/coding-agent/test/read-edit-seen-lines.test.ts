import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, resolveEditToolDescription } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { generateFileMentionMessages } from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const NEVER_DISPLAYED = "never displayed";
const textOutput = (result: AgentToolResult<unknown>) =>
	result.content.flatMap(c => (c.type === "text" ? [c.text] : [])).join("\n");
const headerOf = (output: string) => output.split("\n")[0]!;
const lineCount = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`);

let cwd: string;
let session: ToolSession;
let editTool: EditTool;

/** Starts a session with an empty edit store over `cwd`. */
function openSession(): void {
	session = {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		settings: Settings.isolated({ "edit.mode": "hashline" }),
	} as unknown as ToolSession;
	editTool = new EditTool(session, "hashline");
}

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-seen-lines-"));
	openSession();
});

afterEach(async () => {
	await removeWithRetries(cwd);
});

/** Writes `name` under cwd with `content`, returning its absolute path. */
async function write(name: string, content: string): Promise<string> {
	const file = path.join(cwd, name);
	await Bun.write(file, content);
	return file;
}
const read = async (selector: string) => textOutput(await new ReadTool(session).execute("read", { path: selector }));
/** Replaces line `line` under `header` with `text`, returning the edit's text output. */
const put = async (header: string, line: number, text: string) =>
	textOutput(await editTool.execute("edit", { input: `${header}\nPUT ${line}.=${line}:\n+${text}\n` }));
const grep = async (pattern: string, selector: string, options?: { contextBefore: number; contextAfter: number }) =>
	textOutput(await new GrepTool(session, options).execute("grep", { pattern, path: selector }));
const numberedRows = (output: string) => output.split("\n").filter(row => /^[ *]\d+:/.test(row));
const rowLine = (row: string | undefined) => Number(/\d+/.exec(row ?? "")?.[0]);

// Regression: the hashline prompt promises that hunks anchored on lines a read never displayed are rejected,
// but the guard shipped opt-in; a hunk inside an elided region was "auto-repaired" into the neighbouring call.
it("read → edit rejects hunks on lines the read elided and applies ones it displayed", async () => {
	// A call whose arguments span several lines, so a structural read elides the inner rows (3-4).
	const source = [
		"def draw(sheet, anchor, alpha, beta):",
		"    add_native_hole_callout(sheet=sheet,",
		"        nested=nested(alpha,",
		"            beta),",
		"        point=model_point_in_view(",
		"            anchor),",
		"        callout_xy=(0.230, 0.258))",
		"",
	].join("\n");
	const file = await write("draw.py", source);
	const output = await read("draw.py:7-7");
	expect(headerOf(output)).toMatch(/^\[draw\.py#[0-9A-F]{4}\]$/);
	expect(output).toContain("…");
	expect(output).not.toContain("beta),");
	expect(output).toContain("callout_xy=(0.230, 0.258))");

	expect(await put(headerOf(output), 4, "            beta, gamma),")).toContain(NEVER_DISPLAYED);
	expect(await Bun.file(file).text()).toBe(source);
	await put(headerOf(output), 7, "        callout_xy=(0.240, 0.258))");
	expect(await Bun.file(file).text()).toBe(source.replace("0.230", "0.240"));
});

it("a quoted change does not grant access to distant unshown rows", async () => {
	const file = await write("names.txt", lineCount(60).join("\n"));
	const result = await editTool.execute("rename", { input: "[names.txt]\nSUB 2,9\n-line\n+row" });
	expect(result.isError).not.toBe(true);
	const reply = textOutput(result);
	expect(reply).not.toContain("line 50");
	expect(await put(headerOf(reply), 50, "unseen")).toContain(NEVER_DISPLAYED);
	expect(await Bun.file(file).text()).toBe(
		lineCount(60)
			.map((s, i) => (i === 1 || i === 8 ? s.replace("line", "row") : s))
			.join("\n"),
	);
});

it("checks the exact count before replacing and credits only displayed lines", async () => {
	const source = ["old old", ...lineCount(60), "old"].join("\n");
	const file = await write("count.txt", source);
	const wrong = await editTool.execute("wrong", { input: "[count.txt]\nSUB *2\n-old\n+new" });
	expect(wrong.details?.errorKind).toBe("no_match");
	expect(await Bun.file(file).text()).toBe(source);
	const result = await editTool.execute("right", { input: "[count.txt]\nSUB *3\n-old\n+new" });
	expect(result.isError).not.toBe(true);
	expect(await put(headerOf(textOutput(result)), 30, "unseen")).toContain(NEVER_DISPLAYED);
	expect(await Bun.file(file).text()).toBe(source.replaceAll("old", "new"));
});

it.each(["function", "freeform"] as const)("applies the compact %s example with a real snapshot", async wire => {
	const description = resolveEditToolDescription("hashline", {
		editPromptVariant: "compact",
		applyPatchToolType: wire,
	});
	const example = /```text\n([\s\S]*?)\n```/.exec(description)![1];
	expect(example.startsWith("*** Begin Patch\n")).toBe(wire === "freeform");
	expect(example.endsWith("\n*** End Patch")).toBe(wire === "freeform");
	const file = await write("f.ts", "function id(x: number) {\n  return 0;\n}\n");
	const header = headerOf(await read("f.ts:2"));
	const result = await editTool.execute("example", { input: example.replace(/\[f\.ts#[A-F0-9]{4}\]/, header) });
	expect(result.isError).not.toBe(true);
	expect(await Bun.file(file).text()).toBe("function id(x: number) {\n  return x;\n}\n");
});

it.each([
	["terminated", "\n", 50],
	["unterminated", "", 51],
] as const)("retries a capped range in a %s file after one raw read", async (_, ending, physicalLines) => {
	const original = lineCount(physicalLines).join("\n") + ending;
	const file = await write("tail.txt", original);
	const op = "PUT 2.=51:\n+done";
	const rejected = await editTool.execute("first", { input: `[tail.txt]\n${op}` });
	expect(rejected.isError).toBe(true);
	const hint = textOutput(rejected);
	const selector = /Read `([^`]+)`/.exec(hint)?.[1];
	expect(selector).toBe(`tail.txt:2-${physicalLines}:raw`);
	const header = /\[tail\.txt#[0-9A-F]{4}\]/.exec(hint)?.[0];
	const args = { input: `${header}\n${op}` };
	const blind = await editTool.execute("blind", args);
	expect(blind.details?.errorKind).toBe("unseen_lines");
	expect(textOutput(blind)).toContain(`Read \`tail.txt:2-${physicalLines}\``);
	expect(await Bun.file(file).text()).toBe(original);
	expect(await read(selector!)).toBe(original.slice("line 1\n".length));
	const retry = await editTool.execute("retry", args);
	expect(retry.isError).not.toBe(true);
	expect(await Bun.file(file).text()).toBe(`line 1\ndone${ending}`);
});

it("recovers a capped notebook mismatch by reading the suggested cell range", async () => {
	const source = Array.from({ length: 42 }, (_, i) => `x = ${i + 1}\n`);
	const notebook = {
		cells: [{ cell_type: "code", metadata: {}, source, outputs: [], execution_count: null }],
		metadata: {},
		nbformat: 4,
		nbformat_minor: 5,
	};
	const original = JSON.stringify(notebook);
	const file = await write("book.ipynb", original);
	const op = "PUT 2.=42:\n+x = 0\n";
	const rejected = await editTool.execute("edit", { input: `[book.ipynb]\n${op}` });
	expect(rejected.isError).toBe(true);
	expect(await Bun.file(file).text()).toBe(original);
	const selector = /Read `([^`]+)`/.exec(textOutput(rejected))?.[1];
	expect(selector).toBe("book.ipynb:2-42");
	const rows = await read(selector!);
	expect(rows).toContain("2:x = 1\n");
	expect(rows).toContain("42:x = 41\n");
	const retry = await editTool.execute("retry", { input: `${headerOf(rows)}\n${op}` });
	expect(retry.isError).not.toBe(true);
	const saved = (await Bun.file(file).json()) as typeof notebook;
	expect(saved.cells[0].source).toEqual(["x = 0\n", "x = 42\n"]);
});

// Regression: grep printed a cross-line match as one row numbered by its first line, so the continuation line
// had no `N:` prefix, the guard rejected edits anchored on it, and a `...` gap split it from its context.
describe("grep → edit seen-line guard", () => {
	const CONF = "import os\n\ndef connect(host,\n            port):\n    return (host, port)\n";
	const CONNECT = "def connect\\(host,\\n\\s+port\\)";

	it("numbers every line of a cross-line match so an edit can anchor on it", async () => {
		const file = await write("conf.py", CONF);
		const output = await grep(CONNECT, "conf.py", { contextBefore: 0, contextAfter: 1 });
		expect(output).toContain("*3:def connect(host,\n 4:            port):\n 5:    return (host, port)");
		await put(headerOf(output), 4, "            port=5432):");
		expect(await Bun.file(file).text()).toBe(CONF.replace("port):", "port=5432):"));
	});

	it("keeps continuation rows outside the selected line range hidden and unseen", async () => {
		const file = await write("conf.py", CONF);
		// The match starts on line 3 but continues onto line 4, which the selector excludes.
		const output = await grep(CONNECT, "conf.py:3-3");
		expect(output).toContain("*3:def connect(host,");
		expect(output).not.toContain("port):");
		expect(await put(headerOf(output), 4, "            port=5432):")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe(CONF);
	});

	it("keeps the cut last row of a cross-line match wider than the column cap unseen", async () => {
		// About 850 bytes across 14 lines: past the 512-byte column cap, so grep shows a window ending mid-line.
		const lines = ["head", ...Array.from({ length: 12 }, (_, i) => `    x${i} = ${"y".repeat(60)}`), "end"];
		const source = `${lines.join("\n")}\n`;
		const file = await write("block.txt", source);
		const output = await grep("head\\n(.*\\n)*end", "block.txt");
		const rows = numberedRows(output);
		expect(rows[0]).toBe("*1:head [col 1]");
		expect(rows.at(-1)).toEndWith("...");
		const cutLine = rowLine(rows.at(-1));
		expect(cutLine).toBeGreaterThan(5);
		expect(cutLine).toBeLessThan(lines.length);

		expect(await put(headerOf(output), cutLine, "    cut = 0")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe(source);
		await put(headerOf(output), 5, "    x3 = 0");
		lines[4] = "    x3 = 0";
		expect(await Bun.file(file).text()).toBe(`${lines.join("\n")}\n`);
	});

	it("keeps rows the output byte cap drops unseen", async () => {
		// 200 two-line matches of ~380 bytes, kept apart by `--` so native grep reports them separately: past the
		// 50 KiB output cap, so grep drops the tail.
		const lines = Array.from({ length: 200 }, (_, i) => [
			`a${i} = ${"x".repeat(180)}`,
			`  b${i} = ${"y".repeat(180)}`,
			"--",
		]).flat();
		const source = `${lines.join("\n")}\n`;
		const file = await write("pairs.txt", source);
		const output = await grep("a\\d+ = x+\\n  b\\d+", "pairs.txt");
		const lastShown = rowLine(numberedRows(output).at(-1));
		expect(lastShown).toBeGreaterThan(2);
		expect(lastShown).toBeLessThanOrEqual(lines.length - 3);
		// The three lines after the last shown row cover a first row, a continuation row, and a `--` context row.
		// A rejection reveals the rows around its anchor, so each line is probed from a fresh session's grep.
		for (const line of [lastShown + 1, lastShown + 2, lastShown + 3]) {
			openSession();
			const fresh = await grep("a\\d+ = x+\\n  b\\d+", "pairs.txt");
			expect(await put(headerOf(fresh), line, "cut")).toContain(NEVER_DISPLAYED);
		}
		expect(await Bun.file(file).text()).toBe(source);
		await put(headerOf(output), 2, "  b0 = 0");
		lines[1] = "  b0 = 0";
		expect(await Bun.file(file).text()).toBe(`${lines.join("\n")}\n`);
	});
});

// Regression: an edit under a stale tag skipped the seen-line check during snapshot recovery, so a header copied
// from an earlier read anchored lines that read never displayed.
it("a stale-tag edit reveals a line the earlier read never displayed, then applies the retry", async () => {
	const file = await write("list.txt", `${lineCount(30).join("\n")}\n`);
	const header = headerOf(await read("list.txt:18-22"));
	expect(header).toMatch(/^\[list\.txt#[0-9A-F]{4}\]$/);
	await put(header, 20, "LINE TWENTY");
	const afterFirst = await Bun.file(file).text();
	expect(afterFirst).toContain("LINE TWENTY");
	// The header now names a stale version, whose read showed lines 18-22.
	const refused = await put(header, 3, "LINE THREE");
	expect(refused).toContain(NEVER_DISPLAYED);
	expect(refused).toContain("3:line 3");
	expect(await Bun.file(file).text()).toBe(afterFirst);
	await put(header, 3, "LINE THREE");
	expect(await Bun.file(file).text()).toBe(afterFirst.replace("line 3\n", "LINE THREE\n"));
});

// Regression (#19092): a change made outside the edit tool dropped every line an earlier read displayed, so an
// unchanged line at its old number was rejected as never displayed.
it("keeps lines that kept their number and content seen across an outside change and partial read", async () => {
	const file = await write("f.txt", `${lineCount(60).join("\n")}\n`);
	expect(await read("f.txt")).toContain("5:line 5");
	const changed = `${lineCount(60).join("\n")}\n`.replace("line 50\n", "line FIFTY\n");
	await Bun.write(file, changed);
	const header = headerOf(await read("f.txt:48-52"));
	expect(await put(header, 5, "line FIVE")).not.toContain(NEVER_DISPLAYED);
	expect(await Bun.file(file).text()).toBe(changed.replace("line 5\n", "line FIVE\n"));
});

// Regression: an `@file` mention recorded its snapshot with no seen-line set, so the guard accepted anchors on rows
// a truncated mention never showed, and a line-1 byte prefix was numbered `1:` under a tag.
describe("@file mention → edit seen-line guard", () => {
	async function mention(name: string): Promise<string> {
		const [message] = await generateFileMentionMessages([name], cwd, {
			useHashLines: true,
			snapshotStore: getEditStore(session),
		});
		if (message?.role !== "fileMention") throw new Error("expected file mention message");
		return message.files[0]?.content ?? "";
	}

	it("rejects a hunk anchored past the rows a head-truncated mention showed", async () => {
		const source = `${lineCount(DEFAULT_MAX_LINES + 10).join("\n")}\n`;
		const file = await write("long.txt", source);
		const content = await mention("long.txt");
		expect(headerOf(content)).toMatch(/^\[long\.txt#[0-9A-F]{4}\]$/);
		// The truncation notice is not a numbered source row.
		expect(content.split("\n").at(-1)).toMatch(/^\[Showing lines 1-\d+ of \d+/);
		expect(await put(headerOf(content), DEFAULT_MAX_LINES + 5, "changed")).toContain(NEVER_DISPLAYED);
		expect(await Bun.file(file).text()).toBe(source);
	});

	it("emits no tag or numbered row for a line 1 cut at the byte cap", async () => {
		await write("wide.json", `${"x".repeat(DEFAULT_MAX_BYTES + 1)}\nlast\n`);
		const content = await mention("wide.json");
		expect(content).toContain("exceeds");
		expect(content).not.toMatch(/^\[wide\.json#/);
		expect(content).not.toMatch(/^1:/m);
	});
});
