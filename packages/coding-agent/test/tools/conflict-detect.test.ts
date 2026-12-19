import { describe, expect, it } from "bun:test";
import {
	type ConflictEntry,
	type ConflictScope,
	renderConflictRegion,
} from "@oh-my-pi/pi-coding-agent/tools/conflict-region";
import {
	ConflictHistory,
	type ConflictReplacement,
	classifyConflict,
	expandContentTokens,
	formatConflictSummary,
	formatConflictWarning,
	parseConflictUri,
	recoverConflictUriPrefix,
	scanConflictLines,
	spliceConflict,
} from "@oh-my-pi/pi-coding-agent/tools/conflict-detect";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";

/** Replacement lines the caller typed in full, with no token expansion. */
function typed(lines: string[]): ConflictReplacement {
	return { lines, typedLeading: lines.length, typedTrailing: lines.length };
}

const twoWay = ["<<<<<<< HEAD", "ours", "=======", "theirs", ">>>>>>> feature"];
const threeWay = [...twoWay.slice(0, 2), "||||||| ancestor", "base", ...twoWay.slice(2)];

function entry(lines = twoWay, start = 1): ConflictEntry {
	const [block] = scanConflictLines(lines, start);
	return { id: 1, absolutePath: "/abs/a.ts", displayPath: "a.ts", ...block };
}

describe("scanConflictLines", () => {
	it("reads labeled two-way and diff3 blocks in order with a line offset", () => {
		expect(scanConflictLines([...twoWay, "context", ...threeWay], 10)).toEqual([
			{
				startLine: 10,
				separatorLine: 12,
				endLine: 14,
				oursLabel: "HEAD",
				theirsLabel: "feature",
				oursLines: ["ours"],
				theirsLines: ["theirs"],
			},
			{
				startLine: 16,
				baseLine: 18,
				separatorLine: 20,
				endLine: 22,
				oursLabel: "HEAD",
				baseLabel: "ancestor",
				theirsLabel: "feature",
				oursLines: ["ours"],
				baseLines: ["base"],
				theirsLines: ["theirs"],
			},
		]);
	});

	it.each([
		["unclosed", twoWay.slice(0, -1)],
		["lookalike", [" <<<<<<< HEAD", " =======", " >>>>>>> branch", "<<<<<<<x", "========", ">>>>>>>x"]],
	])("ignores %s markers", (_name, lines) => expect(scanConflictLines(lines, 1)).toEqual([]));

	it("starts afresh on another opener, accepts missing labels and normalizes CRLF", () => {
		expect(
			scanConflictLines(["<<<<<<< stale", "discard", "<<<<<<<\r", "o\r", "=======\r", "t\r", ">>>>>>>\r"], 1),
		).toEqual([{ startLine: 3, separatorLine: 5, endLine: 7, oursLines: ["o"], theirsLines: ["t"] }]);
	});
});

describe("ConflictHistory", () => {
	it("assigns monotonic IDs, refreshes the the same block, and invalidates only the selected path", () => {
		const history = new ConflictHistory();
		const first = entry();
		const a = history.register(first);
		const b = history.register({ ...first, absolutePath: "/abs/b.ts", displayPath: "b.ts" });
		const refreshed = history.register({ ...first, displayPath: "./a.ts" });
		expect([a.id, b.id, refreshed.id]).toEqual([1, 2, 1]);
		expect(history.get(1)).toMatchObject({ displayPath: "./a.ts", oursLines: ["ours"] });
		history.invalidatePath(first.absolutePath);
		expect(history.get(1)).toBeUndefined();
		expect(history.get(2)?.absolutePath).toBe("/abs/b.ts");
	});
});

describe("parseConflictUri", () => {
	it.each([
		["conflict://42", { id: 42 }],
		["conflict://3/base", { id: 3, scope: "base" as const }],
		["conflict://*", { id: "*" as const }],
		["conflict://", null],
		["src/foo.ts:conflict://3", null],
	])("parses %s", (uri, expected) => expect(parseConflictUri(uri)).toEqual(expected));

	it.each([
		["conflict://1/both", /scope must be one of/],
		["conflict://*/ours", /wildcard/],
		["conflict://0", ToolError],
		["conflict://1.5", ToolError],
	])("rejects %s", (uri, error) => expect(() => parseConflictUri(uri)).toThrow(error));

	it("recovers file-prefixed conflict URIs without stripping ordinary file selectors", () => {
		expect(recoverConflictUriPrefix("a.ts:conflict://2/theirs")).toMatchObject({
			path: "conflict://2/theirs",
			note: expect.stringContaining("conflict URIs are global"),
		});
		expect(recoverConflictUriPrefix("a.ts:12")).toEqual({ path: "a.ts:12" });
	});
});

describe("spliceConflict", () => {
	const block = entry(twoWay, 2);
	const lines = ["before", ...twoWay];
	const file = [...lines, "after", ""].join("\n");
	const cases: [string, string, string[], string][] = [
		["multiple lines", file, ["a", "b"], "before\na\nb\nafter\n"],
		["blank line", file, [""], "before\n\nafter\n"],
		["zero lines", file, [], "before\nafter\n"],
		["shifted block", `new\n${file}`, ["x"], "new\nbefore\nx\nafter\n"],
		["CRLF", file.replaceAll("\n", "\r\n"), ["a", "b"], "before\r\na\r\nb\r\nafter\r\n"],
		["CRLF without trailing newline", lines.join("\r\n"), ["x"], "before\r\nx"],
		["deletion at CRLF EOF", lines.join("\r\n"), [], "before"],
	];
	it.each(cases)("splices %s", (_name, input, replacement, expected) => {
		expect(spliceConflict(input, block, typed(replacement)).text).toBe(expected);
	});

	it("rejects when the marker block no longer exists", () => {
		expect(() => spliceConflict("before\n// resolved by hand\nafter\n", block, typed(["x"]))).toThrow(
			/no longer present/,
		);
	});
});

describe("spliceConflict boundary echoes", () => {
	const balancedTail = ["function f() {", ...twoWay, "}", ""];
	const echoes: [string, string[], number, string[], number, number, string][] = [
		["multi-line trailing", [...twoWay, "y();", "}", ""], 1, ["x();", "y();", "}"], 0, 2, "x();\ny();\n}\n"],
		[
			"multi-line leading",
			["// header", "const a = 1;", ...twoWay, ""],
			3,
			["// header", "const a = 1;", "x"],
			2,
			0,
			"// header\nconst a = 1;\nx\n",
		],
		["single balancing delimiter", balancedTail, 2, ["x();", "}"], 0, 1, "function f() {\nx();\n}\n"],
		["balanced single-line echo", [...twoWay, "done();", ""], 1, ["x", "done();"], 0, 0, "x\ndone();\ndone();\n"],
	];
	it.each(echoes)("checks %s", (_name, lines, start, replacement, trimmedLeading, trimmedTrailing, text) => {
		expect(spliceConflict(lines.join("\n"), entry(twoWay, start), typed(replacement))).toMatchObject({
			trimmedLeading,
			trimmedTrailing,
			text,
		});
	});

	it("repairs an echoed brace without changing CRLF", () => {
		expect(spliceConflict(balancedTail.join("\r\n"), entry(twoWay, 2), typed(["x();", "}"]))).toMatchObject({
			trimmedTrailing: 1,
			text: "function f() {\r\nx();\r\n}\r\n",
		});
	});

	it.each([
		["@ours", 0],
		["a();\nb();\n@ours\nc();\nd();", 2],
	])("trims typed echoes, not expanded content: %s", (text, trim) => {
		const markers = ["<<<<<<< HEAD", "a();", "b();", "x", "c();", "d();", "=======", "y", ">>>>>>> t"];
		const block = entry(markers, 3);
		const file = ["a();", "b();", ...markers, "c();", "d();", ""].join("\n");
		expect(spliceConflict(file, block, expandContentTokens(text, block))).toMatchObject({
			trimmedLeading: trim,
			trimmedTrailing: trim,
			text: "a();\nb();\na();\nb();\nx\nc();\nd();\nc();\nd();\n",
		});
	});
});

describe("renderConflictRegion", () => {
	it.each([
		[undefined, 20, threeWay],
		["ours", 21, ["ours"]],
		["base", 23, ["base"]],
		["theirs", 25, ["theirs"]],
	] satisfies [ConflictScope | undefined, number, string[]][])(
		"renders %s with the correct starting line",
		(scope, startLine, lines) => {
			expect(renderConflictRegion(entry(threeWay, 20), scope)).toEqual({ startLine, lines });
		},
	);

	it("renders the two-way region without a base section or missing labels", () => {
		const lines = ["<<<<<<<", "o", "=======", "t", ">>>>>>>"];
		const block = entry(lines);
		expect(renderConflictRegion(block, undefined)).toEqual({ startLine: 1, lines });
		expect(() => renderConflictRegion(block, "base")).toThrow(/no base section/);
	});
});

describe("formatConflictWarning", () => {
	it("only warns when present, with labels, inspect/resolve URIs and capped previews", () => {
		expect(formatConflictWarning([])).toBe("");
		const oursLines = Array.from({ length: 20 }, (_, i) => `o${i}`);
		const warning = formatConflictWarning([
			{ ...entry(), oursLines },
			{ ...entry(twoWay, 20), id: 2 },
		]);
		expect(warning).toContain("2 unresolved conflicts");
		expect(warning).toContain("ours = HEAD");
		expect(warning).toContain("theirs = feature");
		expect(warning).toContain("#1  L1-5");
		expect(warning).toContain("#2  L20-24");
		expect(warning).toContain("conflict://<N>");
		expect(warning).toContain("conflict://*");
		expect(warning).toContain("\no5\n");
		expect(warning).not.toContain("\no6\n");
		expect(warning).toContain("… (14 more lines)");
	});

	it.each([
		["ours", " ≡ ours\n"],
		["theirs", " ≡ theirs\n"],
		["base", "\nbase\n"],
	])("shows only the distinct base body: %s", (base, preview) => {
		const warning = formatConflictWarning([{ ...entry(threeWay), baseLines: [base] }]);
		expect(warning).toContain(`=== base${preview}>>> theirs`);
	});
});

describe("formatConflictSummary", () => {
	it("names both sides, the base label and the block kind, then indexes one row per block", () => {
		const summary = formatConflictSummary(
			[
				{ ...entry(threeWay), unmerged: "add-add" },
				{ ...entry(twoWay, 20), id: 2 },
			],
			{ displayPath: "a.ts" },
		);
		expect(summary).toContain("2 unresolved conflicts in a.ts");
		expect(summary).toContain("- ours = HEAD");
		expect(summary).toContain("- theirs = feature");
		expect(summary).toContain("- base = ancestor");
		expect(summary).toContain("- kind = both sides added the file");
		expect(summary).toMatch(/#1\s+L1-7\s+\(3-way\)/);
		expect(summary).toMatch(/#2\s+L20-24$/m);
		// An index, not the blocks: no section bodies.
		expect(summary).not.toContain("=== base");
	});

	it("lists no base for a two-way listing", () => {
		expect(formatConflictSummary([entry()], { displayPath: "a.ts" })).not.toContain("- base =");
	});

	it("opens with the bulk write and shares its token guidance with the per-block warning", () => {
		const entries = [entry()];
		const summary = formatConflictSummary(entries, { displayPath: "a.ts" });
		const warning = formatConflictWarning(entries);
		expect(summary).toContain('NOTICE: Bulk-resolve with `write({ path: "conflict://*", content })`');
		expect(warning).toContain("NOTICE: Inspect a block by reading `conflict://<N>`");
		const tokens = "`content` shorthand: a line that is exactly `@ours` / `@theirs` / `@base` / `@both`";
		expect(summary).toContain(tokens);
		expect(warning).toContain(tokens);
	});
});

describe("classifyConflict", () => {
	it("classes a block additive, competing, or unknown", () => {
		expect(
			classifyConflict({
				baseLines: ["keep"],
				oursLines: ["keep", "ours-add"],
				theirsLines: ["keep", "theirs-add"],
			}),
		).toBe("additive");
		expect(classifyConflict({ baseLines: ["keep"], oursLines: ["ours-edit"], theirsLines: ["theirs-edit"] })).toBe(
			"competing",
		);
		expect(classifyConflict({ oursLines: ["ours"], theirsLines: ["theirs"] })).toBe("unknown");
	});
});

describe("expandContentTokens: @union removed, @both keeps both sides in full", () => {
	const block = entry([
		"<<<<<<< HEAD",
		"function a() {",
		"  return 1;",
		"}",
		"=======",
		"function b() {",
		"  return 2;",
		"}",
		">>>>>>> feature",
	]);

	it("throws on @union instead of line-merging the sides", () => {
		expect(() => expandContentTokens("@union", block)).toThrow(ToolError);
		expect(() => expandContentTokens("@union", block)).toThrow(/was removed/);
	});

	it("@both keeps every line of both sides, including both closing braces", () => {
		expect(expandContentTokens("@both", block).lines).toEqual([
			"function a() {",
			"  return 1;",
			"}",
			"function b() {",
			"  return 2;",
			"}",
		]);
	});
});

describe("register kind preservation", () => {
	it("keeps `unmerged` when a later registration omits it", () => {
		const history = new ConflictHistory();
		const first = history.register({ ...entry(), unmerged: "add-add" });
		const again = history.register(entry());
		expect(again.id).toBe(first.id);
		expect(again.unmerged).toBe("add-add");
	});
});

describe("expandContentTokens", () => {
	const block = entry(threeWay);
	it.each([
		["literal\r\n@ours\r\n@theirs\r\n", ["literal", "ours", "theirs"]],
		["@both", ["ours", "theirs"]],
		["@base", ["base"]],
		["const x = '@ours';", ["const x = '@ours';"]],
	])("expands %s", (input, expected) => expect(expandContentTokens(input, block).lines).toEqual(expected));

	it("rejects a missing base and distinguishes empty sides from typed blank lines", () => {
		expect(() => expandContentTokens("@base", entry())).toThrow(ToolError);
		const empty = { ...block, theirsLines: [] };
		expect(expandContentTokens("@theirs\n", empty).lines).toEqual([]);
		expect(expandContentTokens("@theirs\n\n", empty).lines).toEqual([""]);
	});
});
