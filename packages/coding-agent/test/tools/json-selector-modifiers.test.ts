import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { quotePosixArgument } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { Shell } from "@oh-my-pi/pi-natives";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

let dir: string;
let session: ToolSession;
let evalTool: Tool | undefined;

async function readResult(selector: string): Promise<{ text: string; lineNumbers?: (number | null)[] }> {
	const result = await new ReadTool(session).execute("read", { path: selector });
	const text = result.content.map(block => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
	return { text, lineNumbers: result.details?.displayContent?.lineNumbers };
}

const read = async (selector: string) => (await readResult(selector)).text;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-read-selectors-"));
	evalTool = undefined;
	session = {
		cwd: dir,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(dir, "artifacts"),
		getToolByName: name => (name === "eval" ? evalTool : undefined),
		settings: Settings.isolated({ "edit.mode": "hashline" }),
	};
});

afterEach(async () => {
	await removeWithRetries(dir);
});

describe("JSON selectors", () => {
	const BOM_JSON = '\uFEFF{"ok":true,"items":["a","b","c"],"text":"x\uFEFFy"}\n';
	const OBJECT = '{"ok":true,"nested":{"n":2}}';

	beforeEach(async () => {
		const files: Record<string, string> = {
			"array.json": "[1,2,3]",
			"events.jsonl": '{"n":1}\n{"n":2}\n{"n":3}\n',
			"events.ndjson": '"a"\n"b"\n"c"\n',
			"string.json": '"hello"',
			"object.json": OBJECT,
			"long.json": JSON.stringify(Array.from({ length: 102 }, (_, i) => i)),
			"bom.json": BOM_JSON,
			"bom.jsonl": '\uFEFF{"n":1}\n{"n":2}\n{"n":3}\n',
		};
		for (const name in files) await Bun.write(path.join(dir, name), files[name]);
	});

	it("pages a JSON array with an implicit identity query and a followable continuation", async () => {
		const first = await read("array.json?limit=2");
		expect(first).toBe("[\n  1,\n  2\n]\n[1 more items; append ?q=.&limit=2&offset=2 to continue]");
		const suffix = /append (\?.*) to continue\]$/.exec(first)?.[1];
		expect(await read(`array.json${suffix}`)).toBe("[\n  3\n]");
	});

	const more = (query: string) => `[more results; append ?q=${query} to continue]`;
	it.each([
		// modifier-only selectors imply the identity query
		["events.jsonl?limit=2&compact=true", `{"n":1}\n{"n":2}\n${more(".&compact=true&limit=2&offset=2")}`],
		["string.json?raw=true", "hello"],
		["object.json?compact=true", OBJECT],
		["object.json?q=&compact=true", OBJECT],
		["object.json?query=&compact=true", OBJECT],
		["events.ndjson?raw=true&limit=2", `a\nb\n${more(".&raw=true&limit=2&offset=2")}`],
		// a BOM before the first value is decoded
		["bom.json?q=.ok", "true"],
		["bom.json?q=.text&raw=true", "x\uFEFFy"],
		[
			"bom.json?q=.items&compact=true&limit=2",
			'["a","b"]\n[1 more items; append ?q=.items&compact=true&limit=2&offset=2 to continue]',
		],
		["bom.jsonl?q=.n&limit=2", `1\n2\n${more(".n&limit=2&offset=2")}`],
	])("reads %s", async (selector, expected) => {
		expect(await read(selector)).toBe(expected);
	});

	it("retains the default page size and continuation for an offset-only selector", async () => {
		const [values, hint] = (await read("long.json?offset=1&compact=true")).split("\n");
		expect(JSON.parse(values)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
		expect(hint).toBe("[1 more items; append ?q=.&compact=true&limit=100&offset=101 to continue]");
	});

	it("does not reinterpret unknown query parameters as JSON selectors", async () => {
		await expect(read("array.json?download=1")).rejects.toThrow(/Path .*download=1.*not found/);
	});

	it.skipIf(process.platform === "win32")("prefers literal filenames containing modifier-like queries", async () => {
		await Bun.write(path.join(dir, "array.json?limit=2"), "literal limit file\n");
		expect(await read("array.json?limit=2")).toContain("literal limit file");
	});

	it.each([
		["broken", '\uFEFF{"ok":'],
		["double", '\uFEFF\uFEFF{"ok":true}'],
		["midstream", "1\n\uFEFF2\n"],
	])("rejects %s BOM input", async (name, input) => {
		await Bun.write(path.join(dir, `${name}.json`), input);
		await expect(read(`${name}.json?q=.`)).rejects.toThrow(/parse error/i);
	});

	async function runJq(command: string): Promise<{ code: number | undefined; output: string }> {
		let output = "";
		const result = await new Shell().run({ command }, (_error, chunk) => {
			output += chunk;
		});
		return { code: result.exitCode, output };
	}

	it.each([
		["file operands", "jq -c '.n' bom.jsonl", "1\n2\n3\n"],
		["stdin", "cat bom.jsonl | jq -c '.n'", "1\n2\n3\n"],
		["slurpfile", "jq -nc --slurpfile rows bom.jsonl '$rows[].n'", "1\n2\n3\n"],
		["line-counted input", "jq -c '[.n, input_line_number]' bom.jsonl", "[1,1]\n[2,2]\n[3,3]\n"],
		// raw input keeps the BOM bytes and U+FEFF inside strings
		["raw input", "jq -Rrs '.' bom.json", `${BOM_JSON}\n`],
	])("embedded jq decodes a leading BOM in %s", async (_mode, command, output) => {
		const quoted = command.replace(/bom\.jsonl?/, file => quotePosixArgument(path.join(dir, file)));
		expect(await runJq(quoted)).toEqual({ code: 0, output });
	});
});

describe("conflict selectors", () => {
	const CONFLICT = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n";
	const THEIRS = Array.from({ length: 30 }, (_, index) => `theirs-${index + 1}`);
	const HEAD = "header\ncontext\n<<<<<<< HEAD\nours-1\nours-2\n||||||| ancestor\nbase-1\nbase-2\n=======".split("\n");
	const LINES = [...HEAD, ...THEIRS, ">>>>>>> topic", "tail"];
	const THEIRS_START = HEAD.length + 1;
	const historyPath = (id: number) => session.state?.conflictHistory?.get(id)?.absolutePath;

	it("fans out an overlong joined filename and registers each file's conflicts", async () => {
		const names = [`a-${"x".repeat(130)}.ts`, `b-${"y".repeat(130)}.ts`];
		for (const name of names) await Bun.write(path.join(dir, name), CONFLICT);
		const text = await read(names.map(name => `${name}:conflicts`).join(";"));

		expect(text).toContain("interpreted as 2 paths");
		for (const [index, name] of names.entries()) {
			expect(text).toContain(`1 unresolved conflict in ${name}`);
			expect(historyPath(index + 1)).toBe(path.join(dir, name));
		}
	});

	it("keeps a literal semicolon filename ahead of list fan-out", async () => {
		await Bun.write(path.join(dir, "a;b.ts"), CONFLICT);
		for (const decoy of ["a", "b.ts"]) await Bun.write(path.join(dir, decoy), "not the target\n");

		expect(await read("a;b.ts:conflicts")).not.toContain("interpreted as");
		expect(historyPath(1)).toBe(path.join(dir, "a;b.ts"));
	});

	it("reports a missing list member without discarding another member's conflicts", async () => {
		await Bun.write(path.join(dir, "a.ts"), CONFLICT);
		const text = await read("a.ts:conflicts;missing.ts:conflicts");

		expect(text).toContain("1 unresolved conflict in a.ts");
		expect(text).toContain("missing.ts");
		expect(text).toContain("not found");
		expect(session.state?.conflictHistory?.entries()).toHaveLength(1);
	});

	describe("conflict:// URIs", () => {
		let file: string;
		beforeEach(async () => {
			file = path.join(dir, "sides.txt");
			await Bun.write(file, LINES.join("\n"));
			await read("sides.txt:conflicts");
		});

		it.each([
			[":raw", LINES.slice(2, -1).join("\n")],
			["/ours:raw", "ours-1\nours-2"],
			["/base:raw", "base-1\nbase-2"],
			["/theirs:raw:-20", THEIRS.slice(-20).join("\n")],
			["/theirs:2-3,28-29:raw", `${[...THEIRS.slice(1, 3), ...THEIRS.slice(27, 29)].join("\n")}\n`],
		])("reads conflict://1%s from the selected side without display prefixes", async (selector, expected) => {
			expect(await read(`conflict://1${selector}`)).toBe(expected);
		});

		it("pages relative to the side while numbering lines in source-file coordinates, tagging once", async () => {
			const { text, lineNumbers } = await readResult("conflict://1/theirs:1-3");
			// Ordinary non-raw bounded ranges include three trailing context lines.
			const expected = Array.from({ length: 6 }, (_, index) => THEIRS_START + index);
			expect([...text.matchAll(/^(\d+):/gm)].map(match => Number(match[1]))).toEqual(expected);
			expect(lineNumbers).toEqual(expected);
			expect(text).not.toMatch(/^\d+:\d+:/m);
			expect(text.match(/^\[sides\.txt#/gm)).toHaveLength(1);
			const tag = text.match(/^\[sides\.txt#([^\]]+)\]/m)?.[1];
			expect(getEditStore(session).byHashText(file, tag!)).toBe(LINES.join("\n"));

			const disjoint = await readResult("conflict://1/theirs:2-3,28-29");
			expect(disjoint.lineNumbers).toEqual([
				THEIRS_START + 1,
				THEIRS_START + 2,
				null,
				THEIRS_START + 27,
				THEIRS_START + 28,
			]);
		});
	});
});

describe("help:// selectors", () => {
	it("keeps a replacement reader's own topics instead of mixing in native ones", async () => {
		const replacement: Tool = new ReadTool(session);
		replacement.docTopics = () => ({ remote: "first\nsecond\nthird\nfourth" });
		session.getToolByName = name => (name === "read" ? replacement : undefined);

		expect(await read("help://read/remote:2-3:raw")).toBe("second\nthird\n");
		await expect(read("help://read/sources")).rejects.toThrow(/Unknown topic.*remote/);
	});

	it("does not backfill explicitly empty reader topics", async () => {
		const replacement: Tool = new ReadTool(session);
		replacement.docTopics = () => ({});
		session.getToolByName = name => (name === "read" ? replacement : undefined);

		expect(await read("help://read")).not.toContain("help://read/");
		await expect(read("help://read/sources")).rejects.toThrow(/Unknown topic 'sources' for read/);
	});

	it("resolves read through the registry only without a lookup callback", async () => {
		delete session.getToolByName;
		session.toolRegistry = new Map();
		await expect(read("help://read/sources")).rejects.toThrow(/No tool 'read' in this session/);

		const replacement: Tool = new ReadTool(session);
		replacement.docTopics = () => ({ remote: "first\nsecond\nthird\nfourth" });
		session.toolRegistry.set("read", replacement);
		expect(await read("help://read/remote:2-3:raw")).toBe("second\nthird\n");

		// An installed callback is authoritative, even when it returns undefined.
		session.getToolByName = () => undefined;
		await expect(read("help://read/sources")).rejects.toThrow(/No tool 'read' in this session/);
	});

	// A reviewer subagent without eval still reads and lists the eval docs its assignment links.
	it("serves eval doc topics in a session without the eval tool", async () => {
		const helpers = await read("help://eval/helpers");
		expect(helpers).not.toContain("no doc topics");
		expect(helpers.length).toBeGreaterThan(200);
		expect(await read("help://eval")).toContain("help://eval/helpers");
		await expect(read("help://eval/nope")).rejects.toThrow(/helpers/);
	});

	// The selector used to stay in the topic name: `Unknown topic 'browser:2-3:raw' for eval`.
	it("reads a line range of a help:// doc topic", async () => {
		evalTool = { docTopics: () => ({ browser: "alpha\nbravo\ncharlie\ndelta" }) } as unknown as Tool;
		expect(await read("help://eval/browser:2-3:raw")).toBe("bravo\ncharlie\n");
	});
});

describe("SQLite row selectors with shadowed rowid names", () => {
	let db: Database;
	let row: string;

	beforeEach(() => {
		const file = path.join(dir, "records.sqlite");
		row = `${file}:records:2`;
		db = new Database(file);
	});

	afterEach(() => db.close());

	const write = (content: string) => new WriteTool(session).execute("write", { path: row, content });
	const bodies = () => db.query("SELECT body FROM records ORDER BY body").all();

	it.each([
		["a duplicated named rowid column", "rowid", ""],
		["mixed-case and generated aliases (oid fallback)", "RoWiD", "_RoWiD_ INTEGER GENERATED ALWAYS AS (RoWiD),"],
	])("reads and mutates only the hidden rowid despite %s", async (_label, key, generated) => {
		db.run(`CREATE TABLE records (${key} INTEGER, ${generated} body TEXT);
			INSERT INTO records (${key}, body) VALUES (2, 'first'), (2, 'second')`);
		expect(await read(row)).toContain("second");
		await write('{body: "updated"}');
		expect(bodies()).toEqual([{ body: "first" }, { body: "updated" }]);
		await write("");
		expect(bodies()).toEqual([{ body: "first" }]);
	});

	it("refuses row-key reads and writes when all hidden aliases are shadowed", async () => {
		db.run(`CREATE TABLE records (rowid INTEGER, _rowid_ INTEGER, OID INTEGER, body TEXT);
			INSERT INTO records VALUES (2, 2, 2, 'first'), (2, 2, 2, 'second')`);
		for (const attempt of [() => read(row), () => write('{body: "changed"}'), () => write("")]) {
			await expect(attempt()).rejects.toThrow("shadows all ROWID aliases");
		}
		expect(bodies()).toEqual([{ body: "first" }, { body: "second" }]);
	});
});
