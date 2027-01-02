import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { generateFileMentionMessages } from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { rejectionOf } from "./helpers/rejection";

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
/** Runs `tool` through the wrapper every session tool has, which spills a long result to an artifact. */
const wrapped = async (tool: Tool, params: Record<string, unknown>, signal?: AbortSignal) => {
	const context = { settings: session.settings, sessionManager: { saveArtifact: async () => "1" } };
	return textOutput(
		await wrapToolWithMetaNotice(tool).execute(
			"call",
			params,
			signal,
			undefined,
			context as unknown as AgentToolContext,
		),
	);
};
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

// Regression: `read` and `ast_grep` counted every row they built as seen, and the tool wrapper then kept only the
// first and last 20 KiB of a longer result, so edits landed on rows that only the saved artifact held.
it.each([
	["read of several files", "read", { path: "a.ts:1-300;b.ts:1-300;c.ts:1-300" }],
	["raw read of several files", "read", { path: "a.ts:raw;b.ts:raw;c.ts:raw" }],
	["ast_grep", "ast_grep", { pat: "function $_() { $$$ }", path: "." }],
])("a %s too long to show whole leaves its hidden rows unseen", async (_label, name, params) => {
	const row = (file: string, line: number) => `\tuse("${file}${line}${"x".repeat(80)}");`;
	const source = (file: string) => {
		const body = Array.from({ length: 298 }, (_, i) => row(file, i + 2));
		return `function ${file}() {\n${body.join("\n")}\n}\n`;
	};
	for (const file of ["a", "b", "c"]) await write(`${file}.ts`, source(file));
	const output = await wrapped(name === "read" ? new ReadTool(session) : new AstGrepTool(session), params);
	expect(output).not.toContain(row("b", 150));
	expect(output).toContain(row("c", 290));

	// The cut can drop a file's header, and raw rows print none: a one-line read supplies the tag.
	const hidden = headerOf(await read("b.ts:1-1"));
	expect(await put(hidden, 150, "\tuse(0);")).toContain(NEVER_DISPLAYED);
	expect(await Bun.file(path.join(cwd, "b.ts")).text()).toBe(source("b"));
	await put(headerOf(await read("c.ts:1-1")), 290, "\tuse(0);");
	expect(await Bun.file(path.join(cwd, "c.ts")).text()).toBe(source("c").replace(row("c", 290), "\tuse(0);"));
});

it("ast_grep captures that span lines leave later files' rows in place", async () => {
	const row = (file: string, line: number) => `\t${file}${line}: "${"x".repeat(30)}",`;
	const source = (file: string) => {
		const body = Array.from({ length: 334 }, (_, i) => row(file, i + 2));
		return `const ${file} = {\n${body.join("\n")}\n};\n`;
	};
	for (const file of ["a", "b", "c"]) await write(`${file}.ts`, source(file));
	const output = await wrapped(new AstGrepTool(session), { pat: "const $NAME = $VALUE", path: "." });
	// Each match prints its rows and then the captured value again, so look for the numbered row.
	expect(output).not.toContain(` 97:${row("b", 97)}`);
	expect(output).toContain(` 330:${row("c", 330)}`);

	expect(await put(headerOf(await read("b.ts:1-1")), 97, "\tz: 0,")).toContain(NEVER_DISPLAYED);
	expect(await Bun.file(path.join(cwd, "b.ts")).text()).toBe(source("b"));
	await put(headerOf(await read("c.ts:1-1")), 330, "\tz: 0,");
	expect(await Bun.file(path.join(cwd, "c.ts")).text()).toBe(source("c").replace(row("c", 330), "\tz: 0,"));
});

it("an ast_grep capture whose text looks like a numbered row leaves that line unseen", async () => {
	const rows = Array.from({ length: 800 }, (_, i) => `\tkey${i + 5}: "${"x".repeat(80)}",`);
	const source = `const codes = {\n404: "Not found",\n};\nconst rows = {\n${rows.join("\n")}\n};\n`;
	const file = await write("a.ts", source);
	const output = await wrapped(new AstGrepTool(session), { pat: "const $NAME = $VALUE", path: "a.ts" });
	expect(output).toContain('404: "Not found",');
	expect(output).not.toContain("key404:");
	expect(await put(headerOf(await read("a.ts:1-1")), 404, "\tz: 0,")).toContain(NEVER_DISPLAYED);
	expect(await Bun.file(file).text()).toBe(source);
});

it("a working-copy line hidden beside the same text from HEAD stays unseen", async () => {
	const committed = Array.from({ length: 320 }, (_, i) => `use("${i + 1}${"x".repeat(80)}");`);
	const file = await write("a.ts", `${committed.join("\n")}\n`);
	await $`git init -q && git add a.ts && git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -qm a`
		.cwd(cwd)
		.quiet();
	const source = `// one\n// two\n// three\n${committed.join("\n")}\n`;
	await Bun.write(file, source);
	const output = await wrapped(new ReadTool(session), { path: "git://show/HEAD:a.ts:raw;a.ts:raw" });
	// HEAD's line 17 is the working copy's line 20, which the cut hid.
	expect(output).toContain(committed[16]!);
	expect(output).not.toContain("// two");
	expect(await put(headerOf(await read("a.ts:1-1")), 20, "use(0);")).toContain(NEVER_DISPLAYED);
	expect(await Bun.file(file).text()).toBe(source);
});

// A snapshot with no seen lines at all is unrestricted, and a changed file inherits what its last snapshot allowed.
it("a list read aborted midway leaves the files it had read restricted", async () => {
	const lines = lineCount(300);
	const file = await write("a.ts", `${lines.join("\n")}\n`);
	const requested = Promise.withResolvers<void>();
	using server = Bun.serve({
		port: 0,
		fetch: () => {
			requested.resolve();
			return Promise.withResolvers<Response>().promise;
		},
	});
	const abort = new AbortController();
	const path = `a.ts:1-5;http://127.0.0.1:${server.port}/slow.txt`;
	const aborted = rejectionOf(wrapped(new ReadTool(session), { path }, abort.signal));
	await requested.promise;
	abort.abort();
	await aborted;

	lines[0] = "changed";
	const source = `${lines.join("\n")}\n`;
	await Bun.write(file, source);
	expect(await put(headerOf(await read("a.ts:1-1")), 200, "line 0")).toContain(NEVER_DISPLAYED);
	expect(await Bun.file(file).text()).toBe(source);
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

// Regression (#23569): the refusal asked for a `:raw` read that is itself byte-capped below the line, so
// following it was refused again forever.
describe("oversized line → edit seen-line guard", () => {
	/** Writes `long.txt` as one line of `bytes` bytes and returns its path and the refusal of an edit to it. */
	async function refuseLongLine(bytes: number) {
		const source = `${"x".repeat(bytes)}\n`;
		const file = await write("long.txt", source);
		const header = headerOf(await read("long.txt:1-1"));
		return { file, source, header, refusal: await put(header, 1, "short") };
	}

	it("refuses an oversized line without asking for another read", async () => {
		const { file, source, refusal } = await refuseLongLine(DEFAULT_MAX_BYTES + 1);
		expect(refusal).toContain(`${DEFAULT_MAX_BYTES + 1} bytes`);
		expect(refusal).toContain(`longer than the ${DEFAULT_MAX_BYTES} bytes`);
		expect(refusal).toContain("another read will not help");
		expect(refusal).not.toMatch(/\bsed\b/);
		expect(refusal).not.toContain("long.txt:1:raw");
		expect(await Bun.file(file).text()).toBe(source);
	});

	// A one-line `:raw` read counts every byte between LFs, so a BOM and a `\r` count against the limit.
	const boundaries = [
		{ name: "LF", bom: "", eol: "\n" },
		{ name: "CRLF", bom: "", eol: "\r\n" },
		{ name: "BOM", bom: "\uFEFF", eol: "\n" },
	].flatMap(kind => [-1, 0, 1].map(offset => ({ ...kind, offset, size: DEFAULT_MAX_BYTES + offset })));

	it.each(boundaries)("$name line 1 at limit $offset", async ({ bom, eol, offset, size }) => {
		const content = "x".repeat(size - Buffer.byteLength(bom) - (eol.length - 1));
		const source = `${bom}${content}${eol}`;
		const file = await write("long.txt", source);
		const header = headerOf(await read("long.txt:1-1"));
		const refusal = await put(header, 1, "short");
		if (offset > 0) {
			expect(refusal).toContain(`${size} bytes`);
			expect(refusal).not.toContain("long.txt:1:raw");
			expect(await fs.readFile(file, "utf8")).toBe(source);
			return;
		}
		expect(refusal).toContain("Read `long.txt:1:raw`");
		await read("long.txt:1:raw");
		await put(header, 1, "short");
		expect(await fs.readFile(file, "utf8")).toBe(`${bom}short${eol}`);
	});

	it("refuses a line oversized for a lowered spill threshold, naming that limit", async () => {
		session.settings = Settings.isolated({ "edit.mode": "hashline", "tools.artifactSpillThreshold": 10 });
		const { file, source, refusal } = await refuseLongLine(10 * 1024 + 1);
		expect(refusal).toContain("10241 bytes, longer than the 10240 bytes");
		expect(await Bun.file(file).text()).toBe(source);
	});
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
