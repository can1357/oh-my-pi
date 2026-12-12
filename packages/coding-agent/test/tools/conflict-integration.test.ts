import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	ConflictHistory,
	getConflictHistory,
	scanConflictLines,
} from "@oh-my-pi/pi-coding-agent/tools/conflict-detect";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function getText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text ?? "")
		.join("\n");
}

const lines = (...rows: string[]) => [...rows, ""].join("\n");

const TWO_WAY = lines("line 1", "<<<<<<< HEAD", "oldApi(x)", "=======", "newApi(x)", ">>>>>>> feature/x", "line N");

const THREE_WAY = lines(
	"head",
	"<<<<<<< HEAD",
	"ours body",
	"||||||| common ancestor",
	"base body",
	"=======",
	"theirs body",
	">>>>>>> feat",
	"tail",
);

/** Both sides only added lines over the base: `@union` keeps both. */
const ADDITIVE = lines(
	"<<<<<<< HEAD",
	"import a.Base",
	"import a.Main",
	"||||||| merged common ancestors",
	"import a.Base",
	"=======",
	"import a.Base",
	"import a.Topic",
	">>>>>>> topic",
);
const TWO_BLOCKS = lines(
	"<<<<<<< A",
	"a-ours",
	"=======",
	"a-theirs",
	">>>>>>> A",
	"middle",
	"<<<<<<< B",
	"b-ours",
	"=======",
	"b-theirs",
	">>>>>>> B",
	"tail",
);

let tempDir: string;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "conflict-int-"));
});

afterEach(async () => {
	await removeWithRetries(tempDir);
});

/** Writes `files` under the temp dir and returns read/write tools of a fresh session there. */
async function setup(files: Record<string, string> = {}, overrides: Partial<ToolSession> = {}) {
	for (const name in files) await Bun.write(path.join(tempDir, name), files[name]!);
	const session = {
		cwd: tempDir,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "edit.mode": "hashline" }),
		...overrides,
	} as unknown as ToolSession;
	// Only the tools under test: building every builtin factory is pure overhead here.
	const [readTool, writeTool] = await createTools(session, ["read", "write"]);
	if (readTool?.name !== "read" || writeTool?.name !== "write") throw new Error("Missing read/write tools");
	return {
		session,
		history: () => session.state?.conflictHistory,
		read: async (target: string) => getText(await readTool.execute("read", { path: target })),
		write: async (target: string, content: string) =>
			getText(await writeTool.execute("write", { path: target, content })),
		/** Decoded verbatim, so a byte-order mark shows. */
		file: (name: string) => fs.readFile(path.join(tempDir, name), "utf8"),
	};
}

describe("read surfaces conflicts as a warning footer", () => {
	it("returns file content and appends a conflict warning with id 1", async () => {
		const { read, history } = await setup({ "foo.ts": TWO_WAY });
		const text = await read("foo.ts");
		for (const part of [
			// Content is still returned.
			"<<<<<<< HEAD",
			"oldApi(x)",
			">>>>>>> feature/x",
			// Warning footer.
			"⚠ 1 unresolved conflict detected",
			"- ours = HEAD",
			"- theirs = feature/x",
			"──── #1  L2-6 ────",
			"<<< ours",
			">>> theirs",
			"NOTICE: Inspect a block by reading `conflict://<N>`",
			'`write({ path: "conflict://<N>", content })`',
			'`write({ path: "conflict://*", content })`',
			"@ours",
		]) {
			expect(text).toContain(part);
		}
		expect(history()).toBeInstanceOf(ConflictHistory);
		expect(history()?.get(1)?.absolutePath).toBe(path.join(tempDir, "foo.ts"));
		// Re-reading reuses the id rather than inflating.
		await read("foo.ts");
		expect(history()?.get(2)).toBeUndefined();
	});

	it("registers diff3 conflicts with base section", async () => {
		const { read, history } = await setup({ "three.ts": THREE_WAY });
		const text = await read("three.ts");
		expect(text).toContain("- base = common ancestor");
		expect(text).toContain("=== base");
		expect(history()?.get(1)?.baseLines).toEqual(["base body"]);
	});

	it("registers each block with its own id when several appear in one window", async () => {
		const { read, history } = await setup({ "two.ts": TWO_BLOCKS });
		const text = await read("two.ts");
		expect(text).toContain("──── #1  L1-5 ────");
		expect(text).toContain("──── #2  L7-11 ────");
		expect(history()?.get(1)?.oursLines).toEqual(["a-ours"]);
		expect(history()?.get(2)?.oursLines).toEqual(["b-ours"]);
	});

	it("emits no warning on clean files and does not touch the history", async () => {
		const { read, history } = await setup({ "clean.ts": "const a = 1;\nconst b = 2;\n" });
		const text = await read("clean.ts");
		expect(text).toContain("const a = 1;");
		expect(text).not.toContain("conflict://");
		expect(text).not.toContain("⚠");
		expect(history()?.get(1)).toBeUndefined();
		expect(await read("clean.ts:conflicts")).toContain("No unresolved git merge conflicts");
	});

	it("renders a conflict block, or one side of it, via reads of `conflict://<N>[/side]`", async () => {
		const { read } = await setup({ "two.ts": TWO_WAY, "three.ts": THREE_WAY });
		await read("two.ts");
		await read("three.ts");
		const full = await read("conflict://1");
		for (const part of ["<<<<<<< HEAD", "oldApi(x)", "=======", "newApi(x)", ">>>>>>> feature/x"]) {
			expect(full).toContain(part);
		}
		// No conflict warning footer when expanding a single block by id.
		expect(full).not.toContain("⚠");

		const theirs = await read("conflict://1/theirs");
		expect(theirs).toContain("newApi(x)");
		for (const part of ["<<<<<<<", "=======", ">>>>>>>", "oldApi(x)"]) expect(theirs).not.toContain(part);

		const base = await read("conflict://2/base");
		expect(base).toContain("base body");
		expect(base).not.toContain("ours body");
		expect(base).not.toContain("theirs body");
	});

	it.each([
		{ uri: "conflict://1/base", error: /no base section/ },
		{ uri: "conflict://99", error: /Conflict #99 not found/ },
		{ uri: "conflict://*", error: /wildcards are write-only/ },
	])("rejects a read of $uri", async ({ uri, error }) => {
		const { read } = await setup({ "f.ts": TWO_WAY });
		await read("f.ts");
		await expect(read(uri)).rejects.toThrow(error);
	});

	it("the `<path>:conflicts` read selector lists every conflict in the file with stable ids", async () => {
		const { read, history } = await setup({ "many.ts": TWO_BLOCKS, "diff3.ts": THREE_WAY });
		const text = await read("many.ts:conflicts");
		expect(text).toContain("2 unresolved conflicts in many.ts");
		expect(text).toMatch(/#1\s+L1-5/);
		expect(text).toMatch(/#2\s+L7-11/);
		// No file body in summary mode.
		expect(text).not.toContain("a-ours");
		// Conflicts are registered for follow-up read/write.
		expect(history()?.entries()).toHaveLength(2);
		// 3-way blocks are marked distinctly.
		expect(await read("diff3.ts:conflicts")).toMatch(/#3\s+L2-8.*3-way/);
	});

	it("`:conflicts` past the scan byte cap points to a ranged read that registers the rest", async () => {
		// 10240 lines of exactly 1 KiB fill the 10 MiB scan cap, so the block at L10241 is never scanned.
		const { read } = await setup({ "huge.ts": `${"a".repeat(1023)}\n`.repeat(10_240) + TWO_WAY });
		expect(await read("huge.ts:conflicts")).toContain("`huge.ts:10241-`");
		await read("huge.ts:10241-");
		expect(await read("conflict://1")).toContain("<<<<<<<");
	});

	it("window-mode warning shows visible-of-total when window misses some conflicts", async () => {
		const { read } = await setup({ "wide.ts": TWO_BLOCKS });
		const text = await read("wide.ts:1-5");
		expect(text).toContain("1 of 2 unresolved");
		expect(text).toContain("read `wide.ts:conflicts`");
	});

	it("names the registered ids and the `:conflicts` read when a hidden block's id is guessed", async () => {
		const { read } = await setup({ "six.ts": TWO_BLOCKS.repeat(3) });
		// Lines 1-18 hold the first three of six blocks (L1, L7, L13).
		expect(await read("six.ts:1-18")).toContain("3 of 6 unresolved");
		await expect(read("conflict://4")).rejects.toThrow("Registered: #1, #2, #3 in six.ts.");

		await read("six.ts:conflicts");
		const fourth = await read("conflict://4");
		expect(fourth).toContain("b-ours");
		expect(fourth).toContain("b-theirs");
	});

	it("lists every file's registered ids when a resolved id is used again", async () => {
		const { read, write } = await setup({ "a.ts": TWO_BLOCKS, "b.ts": TWO_WAY });
		await read("a.ts:1-5");
		await read("b.ts");
		await write("conflict://1", "@ours");
		await expect(write("conflict://1", "@ours")).rejects.toThrow("Registered: #2 in b.ts.");
		await expect(read("conflict://1")).rejects.toThrow("`<path>:conflicts`");
	});

	it("names registered files relative to the current cwd, not the cwd they were read from", async () => {
		const { session, read } = await setup({ "a/x.ts": TWO_WAY, "b/x.ts": TWO_WAY });
		session.cwd = path.join(tempDir, "a");
		await read("x.ts");
		session.cwd = path.join(tempDir, "b");
		await read("x.ts");
		await expect(read("conflict://3")).rejects.toThrow(
			`Registered: #1 in ${path.join(tempDir, "a", "x.ts").replaceAll(path.sep, "/")}; #2 in x.ts.`,
		);
	});

	it("caps the registered ids a not-found error lists", async () => {
		const { read } = await setup({ "ten.ts": TWO_BLOCKS.repeat(5) });
		await read("ten.ts:conflicts");
		await expect(read("conflict://99")).rejects.toThrow(
			"Registered: #1, #2, #3, #4, #5, #6, #7, #8 (+2 more) in ten.ts.",
		);
	});
});

// A chosen side is the side's real content, not pasted context: when it
// ends with the same statement and blank line that follow the region, all
// of it must still land, or the resolved code silently loses a statement.
const SIDE_ENDS_LIKE_CONTEXT = lines(
	"globalThis.count=0;",
	"<<<<<<< HEAD",
	"globalThis.count++;",
	"globalThis.count++;",
	"",
	"=======",
	"globalThis.count+=2;",
	">>>>>>> topic",
	"globalThis.count++;",
	"",
	"console.log(globalThis.count);",
);

const MALFORMED = /Malformed `conflict:\/\/\*` per-id block/;
const TOKENS_ONLY = /only accepts the tokens @ours\/@theirs\/@base\/@both/;
const EMPTY_SIDES = lines(
	"<<<<<<< A",
	"a-ours",
	"=======",
	">>>>>>> A",
	"middle",
	"<<<<<<< B",
	"b-ours",
	"=======",
	">>>>>>> B",
	"tail",
);

/** `f.ts` holds `source`, is read whole, then `uri` is written with `content`. */
type WriteCase = [name: string, source: string, uri: string, content: string, expected: string, says?: string[]];

const WRITE_CASES: WriteCase[] = [
	[
		"splices the registered region",
		TWO_WAY,
		"conflict://1",
		"newApi(x);\n",
		"line 1\nnewApi(x);\nline N\n",
		["Resolved conflict #1"],
	],
	// The classic failure: the model pastes the whole resolved function, including the two lines below the block.
	[
		"drops trailing lines that echo the context below the region and notes the repair",
		lines(
			"function f() {",
			"<<<<<<< HEAD",
			"\tours();",
			"=======",
			"\ttheirs();",
			">>>>>>> feature/x",
			"\tdone();",
			"}",
		),
		"conflict://1",
		"\tours();\n\ttheirs();\n\tdone();\n}\n",
		lines("function f() {", "\tours();", "\ttheirs();", "\tdone();", "}"),
		["Resolved conflict #1", "dropped 2 content line(s)"],
	],
	// Malformed paths mixing the `:conflicts` read selector with the `conflict://` scheme.
	[
		"auto-recovers `<file>:conflict://N`",
		TWO_WAY,
		"f.ts:conflict://1",
		"@theirs",
		"line 1\nnewApi(x)\nline N\n",
		["Resolved conflict #1", "stripped erroneous 'f.ts:' prefix"],
	],
	[
		"auto-recovers `<file>:conflict://*`",
		TWO_WAY,
		"f.ts:conflict://*",
		"@ours",
		"line 1\noldApi(x)\nline N\n",
		["Resolved 1 conflict", "stripped erroneous 'f.ts:' prefix"],
	],
	[
		"resolves per-id bulk directives",
		TWO_BLOCKS,
		"conflict://*",
		"1: @ours\n2: @theirs\n",
		"a-ours\nmiddle\nb-theirs\ntail\n",
		["Resolved 2 conflicts"],
	],
	[
		"resolves per-id bulk directives with @union",
		lines(
			"<<<<<<< A",
			"import a.Base",
			"import a.Main",
			"=======",
			"import a.Base",
			"import a.Topic",
			">>>>>>> A",
			"tail",
		),
		"conflict://*",
		"1: @union\n",
		"import a.Base\nimport a.Main\nimport a.Topic\ntail\n",
		["Resolved 1 conflict"],
	],
	[
		"strips copied line numbers that name no conflict",
		TWO_WAY,
		"conflict://*",
		"42:cleanline\n",
		"line 1\ncleanline\nline N\n",
		["Resolved 1 conflict"],
	],
	// #1 and #2 are registered, but row 3 shows these are copied `LINE:` prefixes.
	[
		"strips copied rows that run past the registered ids",
		TWO_BLOCKS,
		"conflict://*",
		"1:a\n2:b\n3:c",
		"a\nb\nc\nmiddle\na\nb\nc\ntail\n",
		["Resolved 2 conflicts"],
	],
	[
		"resolves directives behind copied sparse line numbers",
		TWO_BLOCKS,
		"conflict://*",
		"40:#1 = @ours\n45:#2 = @theirs",
		"a-ours\nmiddle\nb-theirs\ntail\n",
		["Resolved 2 conflicts"],
	],
	// No line is `<id>: @side`, so this is a uniform replacement, not a per-id block.
	[
		"treats pure-literal content as a uniform bulk write",
		TWO_WAY,
		"conflict://*",
		"resolvedApi(x)\n",
		"line 1\nresolvedApi(x)\nline N\n",
		["Resolved 1 conflict"],
	],
	["expands `@both` to ours then theirs", TWO_WAY, "conflict://1", "@both", "line 1\noldApi(x)\nnewApi(x)\nline N\n"],
	// A side with no lines must resolve to no lines: no blank line is left behind.
	[
		"splices no lines for a token on an empty side",
		lines("line 1", "<<<<<<< HEAD", "added(x)", "=======", ">>>>>>> feature/x", "line N"),
		"conflict://1",
		"@theirs",
		"line 1\nline N\n",
	],
	[
		"splices no lines for a bulk token on empty sides",
		EMPTY_SIDES,
		"conflict://*",
		"@theirs",
		"middle\ntail\n",
		["Resolved 2 conflicts"],
	],
	[
		"keeps every line of an `@ours` side that ends like the context below",
		SIDE_ENDS_LIKE_CONTEXT,
		"conflict://1",
		"@ours",
		lines(
			"globalThis.count=0;",
			"globalThis.count++;",
			"globalThis.count++;",
			"",
			"globalThis.count++;",
			"",
			"console.log(globalThis.count);",
		),
	],
	[
		"strips hashline display prefixes from replacement content",
		TWO_WAY,
		"conflict://1",
		"[f.ts#1a2b]\n42:cleanline\n",
		"line 1\ncleanline\nline N\n",
		["auto-stripped hashline display prefixes"],
	],
	[
		"keeps a UTF-8 byte-order mark",
		`\uFEFF${TWO_WAY}`,
		"conflict://1",
		"@theirs",
		"\uFEFFline 1\nnewApi(x)\nline N\n",
	],
];

/** `f.ts` holds `source` and is read whole; writing `content` to `uri` must fail with `error`. */
type RejectCase = [name: string, source: string, uri: string, content: string, error: RegExp, hasEditTool?: boolean];

const REJECT_CASES: RejectCase[] = [
	["directives naming unknown ids", TWO_WAY, "conflict://*", "1: @ours\n7: @theirs", /unknown conflict id\(s\) #7/],
	// Previously fell through to uniform bulk mode and pasted the raw directive text into every block.
	[
		"directives mixed with literal content",
		TWO_BLOCKS,
		"conflict://*",
		"1: @ours\n2: combined line A\ncombined line B\n",
		MALFORMED,
	],
	["a per-id value that is not an @side token", TWO_BLOCKS, "conflict://*", "1: @ours\n2: @mine", TOKENS_ONLY],
	// Hashline stripping used to eat the `1:`/`2:` heads as line numbers and write `foo\nbar` into both blocks.
	["an all-literal per-id block", TWO_BLOCKS, "conflict://*", "1: foo\n2: bar", TOKENS_ONLY],
	[
		"an all-literal per-id block without hashline mode",
		TWO_BLOCKS,
		"conflict://*",
		"1: foo\n2: bar",
		MALFORMED,
		false,
	],
	[
		"a per-id literal value over several lines",
		TWO_BLOCKS,
		"conflict://*",
		"1: const x = 1;\n   const y = 2;\n2: bar",
		MALFORMED,
	],
	[
		"an all-literal per-id block behind sparse line numbers",
		TWO_BLOCKS,
		"conflict://*",
		"40:#1 = literal\n45:#2 = literal",
		MALFORMED,
	],
	["`@base` for a 2-way conflict", TWO_WAY, "conflict://1", "@base", /no base section/],
	["scoped conflict URIs (read-only)", TWO_WAY, "conflict://1/theirs", "x", /read-only/],
];

describe("write resolves conflicts via conflict://N", () => {
	it.each(WRITE_CASES)("%s", async (_name, source, uri, content, expected, says = []) => {
		const { read, write, file, history } = await setup({ "f.ts": source });
		await read("f.ts");
		const text = await write(uri, content);
		for (const part of says) expect(text).toContain(part);
		if (!says.some(part => part.includes("dropped"))) expect(text).not.toContain("dropped");
		expect(await file("f.ts")).toBe(expected);
		// Resolved ids are invalidated.
		expect(history()?.entries()).toHaveLength(0);
	});

	it("directive mode resolves a subset and reports the ids left registered", async () => {
		const { read, write, file, history } = await setup({ "f.ts": TWO_BLOCKS });
		await read("f.ts");
		const text = await write("conflict://*", "2: @ours");
		expect(text).toContain("Resolved 1 conflict");
		expect(text).toContain("still registered (#1)");
		expect(await file("f.ts")).toBe(
			lines("<<<<<<< A", "a-ours", "=======", "a-theirs", ">>>>>>> A", "middle", "b-ours", "tail"),
		);
		expect(
			history()
				?.entries()
				.map(entry => entry.id),
		).toEqual([1]);
	});

	it.each(REJECT_CASES)(
		"rejects %s, leaving the file and ids as they were",
		async (_name, source, uri, content, error, hasEditTool = true) => {
			const { read, write, file, history } = await setup({ "f.ts": source }, hasEditTool ? {} : { hasEditTool });
			await read("f.ts");
			await expect(write(uri, content)).rejects.toThrow(error);
			expect(await file("f.ts")).toBe(source);
			expect(history()?.get(1)).toBeDefined();
		},
	);

	it("can resolve two blocks in the same file by id, in either order", async () => {
		const { read, write, file } = await setup({ "two.ts": TWO_BLOCKS });
		await read("two.ts");
		// #1 still points at unchanged lines after #2 (below it) is spliced; no re-read needed.
		await write("conflict://2", "B-resolved\n");
		await write("conflict://1", "A-resolved\n");
		expect(await file("two.ts")).toBe("A-resolved\nmiddle\nB-resolved\ntail\n");
	});

	it("rejects unknown ids, malformed URIs, and a bulk write with nothing registered", async () => {
		const { write, file } = await setup({ "nope.ts": TWO_WAY });
		await expect(write("conflict://*", "@ours")).rejects.toThrow(/nothing to resolve/);
		await expect(write("conflict://99", "x\n")).rejects.toThrow(/Conflict #99 not found/);
		for (const uri of ["conflict://0", "conflict://-1", "conflict://1.5"]) {
			await expect(write(uri, "x")).rejects.toThrow(/Invalid conflict URI/);
		}
		expect(await file("nope.ts")).toBe(TWO_WAY);
	});

	it("rejects stale resolutions when the file changed out of band", async () => {
		const { read, write, file } = await setup({ "stale.ts": TWO_WAY });
		await read("stale.ts");
		// User resolves the conflict by hand outside the agent.
		await Bun.write(path.join(tempDir, "stale.ts"), "line 1\nresolved by hand\nline N\n");
		await expect(write("conflict://1", "agent-pick\n")).rejects.toThrow(/stale|outside the current file|no longer/i);
		expect(await file("stale.ts")).toBe("line 1\nresolved by hand\nline N\n");
	});

	it("splice relocates when line numbers shift out of band", async () => {
		const { read, write, file } = await setup({ "shift.ts": TWO_WAY });
		await read("shift.ts");
		await Bun.write(path.join(tempDir, "shift.ts"), `// extra line\n// another extra\n${TWO_WAY}`);
		expect(await write("conflict://1", "@theirs")).toContain("Resolved conflict #1");
		expect(await file("shift.ts")).toBe("// extra line\n// another extra\nline 1\nnewApi(x)\nline N\n");
	});

	/** Reads `name`, resolves `uri` with `@ours`, then applies a hashline edit under the pre-resolution tag. */
	async function editAfterResolve(name: string, source: string, uri: string, edit: string) {
		const { session, read, write, file } = await setup({ [name]: source });
		const tag = new RegExp(`\\[${name.replace(".", "\\.")}#([0-9A-F]{4})\\]`).exec(await read(name))![1];
		await write(uri, "@ours");
		const result = getText(
			await new EditTool(session, "hashline").execute("edit", { input: `[${name}#${tag}]\n${edit}` }),
		);
		return { result, after: await file(name) };
	}

	it.each(["conflict://1", "conflict://*"])(
		"an edit on the block's lines under the pre-%s tag is rejected as stale",
		async uri => {
			const { result, after } = await editAfterResolve("tagged.ts", TWO_WAY, uri, "PUT 3.=3:\n+oldApi(y)\n");
			expect(result).toContain("file changed between read and edit");
			expect(after).toBe("line 1\noldApi(x)\nline N\n");
		},
	);

	it("an edit outside the block under the pre-resolution tag lands at its new position", async () => {
		const source = lines(
			"alpha line one",
			"<<<<<<< HEAD",
			"ours body",
			"=======",
			"theirs body",
			">>>>>>> feat",
			"omega line seven",
			"zeta line eight",
		);
		const { result, after } = await editAfterResolve(
			"notes.txt",
			source,
			"conflict://1",
			"PUT 7.=7:\n+omega line changed\n",
		);
		expect(result).toContain("Recovered by remapping stale line anchors");
		expect(after).toBe("alpha line one\nours body\nomega line changed\nzeta line eight\n");
	});

	it("`write conflict://*` bulk-resolves every registered conflict across files, per-entry token expansion", async () => {
		const { read, write, file, history } = await setup({ "bulkA.ts": TWO_BLOCKS, "bulkB.ts": TWO_WAY });
		await read("bulkA.ts:conflicts");
		await read("bulkB.ts:conflicts");
		expect(history()?.entries()).toHaveLength(3);

		const text = await write("conflict://*", "@theirs");
		expect(text).toContain("Resolved 3 conflicts across 2 files");
		expect(text).toContain("bulkA.ts: 2 conflicts");
		expect(text).toContain("bulkB.ts: 1 conflict");
		expect(await file("bulkA.ts")).toBe("a-theirs\nmiddle\nb-theirs\ntail\n");
		expect(await file("bulkB.ts")).toBe("line 1\nnewApi(x)\nline N\n");
		expect(history()?.entries()).toHaveLength(0);
	});

	it("resolves conflicts starting on the BOM-prefixed first line, by id and in bulk, keeping the mark", async () => {
		const { read, write, file, history } = await setup({ "bom.ts": `\uFEFF${TWO_BLOCKS}` });
		await read("bom.ts:conflicts");
		await write("conflict://1", "@theirs");
		expect(await file("bom.ts")).toBe(
			"\uFEFFa-theirs\nmiddle\n<<<<<<< B\nb-ours\n=======\nb-theirs\n>>>>>>> B\ntail\n",
		);
		expect(
			history()
				?.entries()
				.map(entry => entry.id),
		).toEqual([2]);

		await write("conflict://2", "@ours");
		expect(await file("bom.ts")).toBe("\uFEFFa-theirs\nmiddle\nb-ours\ntail\n");
		expect(history()?.entries()).toHaveLength(0);

		// Bulk resolution keeps the mark too.
		await Bun.write(path.join(tempDir, "bulk.ts"), `\uFEFF${TWO_BLOCKS}`);
		await read("bulk.ts:conflicts");
		await write("conflict://*", "@ours");
		expect(await file("bulk.ts")).toBe("\uFEFFa-ours\nmiddle\nb-ours\ntail\n");
	});
});

describe("conflict classes and index kinds", () => {
	it("labels an additive diff3 block, a competing block, and no class without a base", async () => {
		const { read } = await setup({ "additive.ts": ADDITIVE, "competing.ts": THREE_WAY, "baseless.ts": TWO_WAY });
		expect(await read("additive.ts")).toContain("· additive (@union keeps both)");
		expect(await read("competing.ts")).toContain("· competing");
		const baseless = await read("baseless.ts");
		expect(baseless).not.toContain("· additive");
		expect(baseless).not.toContain("· competing");
	});

	it("prints the index conflict kind of a registered add-add file", async () => {
		const { session, read } = await setup({ "both.ts": TWO_WAY });
		const [block] = scanConflictLines(TWO_WAY.split("\n"), 1);
		const history = getConflictHistory(session);
		const registered = history.register({
			absolutePath: path.join(tempDir, "both.ts"),
			displayPath: "both.ts",
			unmerged: "add-add",
			...block,
		});
		expect(registered.unmerged).toBe("add-add");
		expect(await read("both.ts")).toContain("- kind = both sides added the file");
	});
});
