import { describe, expect, it } from "bun:test";
import { diagnoseCellSyntaxError } from "../../src/eval/js/shared/rewrite-imports";
import { collectHooks, sharedJsRuntime } from "../helpers/codingagen-11";

type Row = {
	label: string;
	cell: string;
	/** Present when the cell has an early template close: the backtick's index and the repaired cell. */
	early?: { at: number; repaired: string };
};

const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;
const BREAKS = ["\n", "\r\n", "\u2028"] as const;

function hintFor(cell: string, at: number): string {
	const before = cell.slice(0, at).split(LINE_BREAK);
	const line = before.length;
	const column = before[before.length - 1].length + 1;
	return `The backtick at line ${line}, column ${column} closes the template literal before it`;
}

/** A template opened at `pre`, closed early by its second backtick, then `follower` (a name). */
function earlyRow(label: string, pre: string, follower: string, post: string): Row {
	return {
		label,
		cell: `${pre}\`a\`${follower}\`${post}`,
		early: { at: pre.length + 2, repaired: `${pre}\`a\\\`${follower}\`${post}` },
	};
}

// A `/` after a keyword or punctuator starts a regular expression: the body holds a backtick that must not open a template.
const REGEX_PREFIXES: Array<[string, string, string]> = [
	["cell start", "", ";\nconst z = ;"],
	["hashbang", "#!/usr/bin/env node\n", ";\nconst z = ;"],
	["directive", '"use strict";\n', ";\nconst z = ;"],
	["after =", "x = ", ";\nconst z = ;"],
	["after +=", "x += ", ";\nconst z = ;"],
	["after (", "f(", ");\nconst z = ;"],
	["after ,", "f(x, ", ");\nconst z = ;"],
	["after [", "[", "];\nconst z = ;"],
	["after {", "({ k: ", " });\nconst z = ;"],
	["after :", "x ? y : ", ";\nconst z = ;"],
	["after ?", "x ? ", " : 1;\nconst z = ;"],
	["after !", "!", ";\nconst z = ;"],
	["after &", "x & ", ";\nconst z = ;"],
	["after |", "x | ", ";\nconst z = ;"],
	["after &&", "x && ", ";\nconst z = ;"],
	["after ||", "x || ", ";\nconst z = ;"],
	["after ??", "x ?? ", ";\nconst z = ;"],
	["after +", "x + ", ";\nconst z = ;"],
	["after -", "x - ", ";\nconst z = ;"],
	["after *", "x * ", ";\nconst z = ;"],
	["after %", "x % ", ";\nconst z = ;"],
	["after <", "x < ", ";\nconst z = ;"],
	["after >", "x > ", ";\nconst z = ;"],
	["after ==", "x == ", ";\nconst z = ;"],
	["after ~", "~", ";\nconst z = ;"],
	["after ^", "x ^ ", ";\nconst z = ;"],
	["after return", "function f() { return ", "; }\nconst z = ;"],
	["after throw", "throw ", ";\nconst z = ;"],
	["after typeof", "typeof ", ";\nconst z = ;"],
	["after void", "void ", ";\nconst z = ;"],
	["after delete", "delete ", ";\nconst z = ;"],
	["after case", "switch (x) { case ", ": }\nconst z = ;"],
	["after yield", "function* g() { yield ", "; }\nconst z = ;"],
	["after await", "async function f() { await ", "; }\nconst z = ;"],
	["after new", "new ", ";\nconst z = ;"],
	["after in", "x in ", ";\nconst z = ;"],
	["after instanceof", "x instanceof ", ";\nconst z = ;"],
	["after of", "for (const x of ", ") {}\nconst z = ;"],
	["after if header", "if (c) ", ";\nconst z = ;"],
	["after while header", "while (c) ", ";\nconst z = ;"],
	["after for header", "for (;;) ", ";\nconst z = ;"],
	["after for-in header", "for (x in ", ") {}\nconst z = ;"],
	["after for await header", "async function f() { for await (const x of ", ") {} }\nconst z = ;"],
	["after block close", "{}\n", ";\nconst z = ;"],
	["after break newline", "for (;;) { break\n", "; }\nconst z = ;"],
	["after continue newline", "for (;;) { continue\n", "; }\nconst z = ;"],
	["after return newline", "function f() { return\n", "; }\nconst z = ;"],
	["after block comment", "/* c */ ", ";\nconst z = ;"],
	["after line comment", "// c\n", ";\nconst z = ;"],
	["after semicolon", "x;\n", ";\nconst z = ;"],
	["after template interpolation", "`${", "}`;\nconst z = ;"],
];
const REGEX_BODIES = ["/`a`b/", "/[`]a`b/"] as const;

// A `/` after an operand divides. Operands that are keywords or contextual names look like a regex prefix.
const DIVISION_OPERANDS = [
	"x",
	"of",
	"async",
	"get",
	"set",
	"as",
	"from",
	"type",
	"satisfies",
	"this.of",
	"o.return",
	"o?.typeof",
	"o.in",
	"0.",
	".5",
	"1e3",
	'"s"',
	"'s'",
	"`t`",
	"tag`t`",
	"/r/g",
	"null",
	"true",
	"false",
	"this",
	"f()",
	"(x)",
	"[x]",
	"{ a: 1 }",
	"function () {}",
	"class {}",
	"x++",
	"x--",
	"x!",
	"f<number>()",
];

// Statement and expression positions where a template is followed directly by a name.
const EARLY_POSITIONS: Array<[string, string, string]> = [
	["cell start", "", ";"],
	["const initializer", "const a = ", ";"],
	["let initializer", "let a = ", ";"],
	["var initializer", "var a = ", ";"],
	["assignment", "x = ", ";"],
	["call argument", "f(", ");"],
	["array element", "[", "];"],
	["object value", "{ k: ", " };"],
	["return value", "function f() { return ", "; }"],
	["conditional test", "x ? ", " : 1;"],
	["conditional branch", "x ? y : ", ";"],
	["arrow body", "() => ", ";"],
	["call after comma", "x(a, ", ");"],
	["export default", "export default ", ";"],
	["throw value", "throw ", ";"],
	["await operand", "async function f() { await ", "; }"],
	["typeof operand", "typeof ", ";"],
	["void operand", "void ", ";"],
	["nullish left", "x ?? ", ";"],
	["interpolation", "`${", "}`;"],
	["logical right", "x && ", ";"],
	["comma operand", "x, ", ";"],
	["spread operand", "f(...", ");"],
	["parenthesized", "(", ");"],
	["template consequent position", "x = y ? ", " : 2;"],
];
const STATEMENT_FOLLOWERS = [
	"b",
	"of",
	"async",
	"get",
	"set",
	"from",
	"type",
	"let",
	"new",
	"class",
	"function",
	"if",
	"return",
	"é",
	"ü",
	"$x",
	"_x",
	"in_",
	"inx",
	"\\u0062",
	"\\u{62}",
	"b\\u0020",
	"\\u0062\\u0020",
	"\\u0030foo",
	"\\u0020",
	"\\u0069n",
];

// A template followed by a continuation the grammar accepts, by a name after a space, or by a name on the next line. No early close.
const NO_EARLY_CLOSE_TAILS = [
	" in {}",
	" instanceof Object",
	" as const",
	" satisfies any",
	"in {}",
	"instanceof Object",
	"as const",
	"satisfies any",
	".length",
	"[0]",
	"(1)",
	"?.x",
	"!",
	" + 1",
	"`y`",
	"\nb",
	" b",
	"\n",
];

function regexRows(): Row[] {
	const rows: Row[] = [];
	for (const [name, pre, post] of REGEX_PREFIXES) {
		for (const body of REGEX_BODIES) rows.push({ label: `regex ${name} ${body}`, cell: `${pre}${body}${post}` });
	}
	return rows;
}

const DIVISION_CONTEXTS: Array<[string, string, string]> = [
	["initializer", "const q = ", ";"],
	["call argument", "f(", ");"],
	["return value", "function g() { return ", "; }"],
	["assignment", "x = ", ";"],
];

function divisionRows(): Row[] {
	const rows: Row[] = [];
	for (const operand of DIVISION_OPERANDS) {
		for (const [context, pre, post] of DIVISION_CONTEXTS) {
			rows.push(earlyRow(`division ${operand} in ${context}`, `${pre}${operand} / `, "b", post));
		}
	}
	rows.push(
		earlyRow("division in class private name", "class C { #p; m() { return this.#p / ", "b", "; } }"),
		earlyRow("division escaped private name", "class C { #p; m() { return this.#\\u{70} / ", "b", "; } }"),
	);
	return rows;
}

function earlyRows(): Row[] {
	const rows: Row[] = [];
	for (const [name, pre, post] of EARLY_POSITIONS) rows.push(earlyRow(`position ${name}`, pre, "b", post));
	for (const follower of STATEMENT_FOLLOWERS) rows.push(earlyRow(`statement follower ${follower}`, "", follower, ";"));
	return rows;
}

function noEarlyRows(): Row[] {
	const rows: Row[] = NO_EARLY_CLOSE_TAILS.map(tail => ({
		label: `template then ${JSON.stringify(tail)}`,
		cell: `const a = \`x\`${tail};\nconst z = ;`,
	}));
	rows.push(
		{ label: "template then in at end of cell", cell: "const a = `x`in" },
		// `in` is a follower Babel accepts; its error sits on the `;` after it, not in the glued name.
		{ label: "template then in before a semicolon", cell: "const a = `x`in;\nconst c = `y`;" },
		{ label: "template then instanceof before a semicolon", cell: "const a = `x`instanceof;\nconst c = `y`;" },
		{ label: "template type extends", cell: "type T = `x` extends string ? 1 : 2;\nconst z = ;" },
		{ label: "unterminated template", cell: "const a = `x" },
		{ label: "bad template escape", cell: "const a = `x\\u{zz}`;\nconst z = ;" },
		{ label: "unterminated comment", cell: "/* x" },
		{ label: "bad regex flags", cell: "const r = /a/gg;\nconst z = ;" },
		{ label: "template before unrelated error", cell: "const a = `x`;\nconst b = ;" },
	);
	return rows;
}

// Each accepted follower, then each space before its operand, then a lone backtick line: the early close is the backtick after `x`, at index 12.
function followerSpaceRows(): Row[] {
	const rows: Row[] = [];
	for (const follower of ["in", "instanceof", "as", "satisfies"]) {
		for (const space of ["", " ", "  ", "\n"]) {
			rows.push({
				label: `accepted follower ${follower} then ${JSON.stringify(space)} before its operand`,
				cell: `const a = \`x\`${follower}${space};\n\`;`,
				early: { at: 12, repaired: `const a = \`x\\\`${follower}${space};\n\`;` },
			});
		}
	}
	return rows;
}

function unescapeRows(): Row[] {
	const rows: Row[] = [];
	const wrappers: Array<[string, string]> = [
		["const t = ", ";"],
		["f(", ");"],
		["export default ", ";"],
		["x = [", "];"],
		["", ";"],
	];
	for (const [wrapper, closer] of wrappers) {
		for (const lineBreak of BREAKS) {
			for (const parts of [
				[`a${lineBreak}`, "b", "c"],
				[`a${lineBreak}`, "b", "c", "d"],
			]) {
				const escapes = parts.length - 1;
				for (let k = 1; k <= escapes; k++) {
					let cell = `${wrapper}\``;
					let at = -1;
					parts.forEach((part, i) => {
						cell += part;
						if (i < escapes) {
							if (i + 1 === k) {
								at = cell.length;
								cell += "`";
							} else {
								cell += "\\`";
							}
						}
					});
					cell += `\`${closer}`;
					const repaired = `${wrapper}\`${parts.join("\\`")}\`${closer}`;
					rows.push({
						label: `unescape ${JSON.stringify(lineBreak)} ${parts.length} parts backtick ${k}`,
						cell,
						early: { at, repaired },
					});
				}
			}
		}
	}
	return rows;
}

/** Returns why the row fails the oracle, or undefined when it passes. */
async function failure(row: Row): Promise<string | undefined> {
	const error = await diagnoseCellSyntaxError(row.cell);
	if (row.early === undefined) {
		if (error === undefined) return "no SyntaxError";
		return error.message.includes("The backtick at") ? "hint without an early close" : undefined;
	}
	if (!error?.message.includes(hintFor(row.cell, row.early.at))) return "hint missing or at another backtick";
	if ((await diagnoseCellSyntaxError(row.early.repaired)) !== undefined)
		return "malformed: repaired form has an error";
	return undefined;
}

async function failingLabels(rows: Row[]): Promise<string[]> {
	const failing: string[] = [];
	for (const row of rows) {
		const why = await failure(row);
		if (why !== undefined) failing.push(`${row.label}: ${why}`);
	}
	return failing;
}

describe("early template close matrix", () => {
	it("regex contexts keep the backtick inside the regular expression", async () => {
		expect(await failingLabels(regexRows())).toEqual([]);
	});

	it("division contexts start a template at the backtick after the slash", async () => {
		expect(await failingLabels(divisionRows())).toEqual([]);
	});

	it("early-close positions name the backtick that closed the template", async () => {
		expect(await failingLabels(earlyRows())).toEqual([]);
	});

	it("cells without an early close get no hint", async () => {
		expect(await failingLabels(noEarlyRows())).toEqual([]);
	});

	it("accepted followers keep the hint whatever space precedes their operand", async () => {
		expect(await failingLabels(followerSpaceRows())).toEqual([]);
	});

	it("unescaping one backtick of a valid cell moves the hint to that backtick", async () => {
		expect(await failingLabels(unescapeRows())).toEqual([]);
	});
});

describe("cell syntax error position", () => {
	const rt = sharedJsRuntime("syntax-error-position-test");
	const run = (code: string) => rt().run(code, undefined, collectHooks().hooks);
	async function runError(code: string): Promise<Error> {
		const error = await run(code).then(
			() => new Error("expected the cell to throw"),
			(err: unknown) => err,
		);
		if (!(error instanceof Error)) throw new Error(`non-Error thrown: ${String(error)}`);
		return error;
	}
	async function syntaxError(code: string): Promise<string> {
		const error = await runError(code);
		expect(error).toBeInstanceOf(SyntaxError);
		return error.message;
	}

	it.each([
		[
			"a raw backtick inside a template literal",
			'const script = `#!/usr/bin/env bash\nnow=`date +%s`\necho "stamp: $now"\n`;\nawait write("/tmp/t1.sh", script);\n"written"',
			"Unexpected token (line 2, column 12)\n1 | const script = `#!/usr/bin/env bash\n2 | now=`date +%s`\n  |            ^\nThe backtick at line 2, column 5 closes the template literal before it; escape a backtick inside the template as \\`.",
		],
		[
			"a template literal that closes before an unrelated error",
			"const a = `x`;\nconst b = ;",
			"Unexpected token (line 2, column 11)\n1 | const a = `x`;\n2 | const b = ;\n  | " + " ".repeat(10) + "^",
		],
		["an error Babel recovers from", "break;", "Unsyntactic break. (line 1, column 1)\n1 | break;\n  | ^"],
		// `汉` takes two terminal columns, so the caret pad is "const " (6) + 2 + " = " (3) = 11 spaces.
		[
			"a line with wide characters",
			"const 汉 = ;",
			`Unexpected token (line 1, column 11)\n1 | const 汉 = ;\n  | ${" ".repeat(11)}^`,
		],
	])("reports the cell line, column and a code frame for %s", async (_label, cell, message) => {
		expect(await syntaxError(cell)).toBe(message);
	});

	it("keeps the position on the original cell when call-site instrumentation applies", async () => {
		const message = await syntaxError('await tool.read({ path: "a.txt" });\nconst x = ;');
		expect(message).toContain("(line 2, column 11)");
		expect(message).toContain("2 | const x = ;");
	});

	it.each([
		// Sloppy-legal code Babel rejects as a module must keep the runtime error, not a parse frame.
		'const package = "{"; JSON.parse(package)',
		'JSON.parse("{")',
		'new RegExp("(")',
	])("keeps the runtime SyntaxError of %s", async cell => {
		const message = await syntaxError(cell);
		expect(message).not.toContain("line 1, column");
		expect(message).not.toContain("reserved word");
	});

	it("marks a truncated code frame line with an ellipsis on each cut side", async () => {
		const pad = "a".repeat(200);
		const frameLine = async (code: string) => (await runError(code)).message.split("\n")[1];
		const middle = await frameLine(`const ${pad} = 1; const x = ; const ${pad} = 2;`);
		expect(middle.startsWith("1 | …")).toBe(true);
		expect(middle.endsWith("…")).toBe(true);
		const tail = await frameLine(`const x = ; ${pad}`);
		expect(tail.startsWith("1 | const x = ;")).toBe(true);
		expect(tail.endsWith("…")).toBe(true);
	});

	it("gives no early-close hint to a for header missing its separator after a closed template", async () => {
		const message = (await diagnoseCellSyntaxError("for (; ``i++) {}"))?.message;
		expect(message).toContain("(line 1, column 10)");
		expect(message).not.toContain("closes the template literal before it");
	});

	it("keeps the early-close hint when escaping the backtick makes an accepted follower's cell parse", async () => {
		const message = (await diagnoseCellSyntaxError("const a = `x`in;\n`;"))?.message;
		expect(message).toContain("The backtick at line 1, column 13 closes the template literal before it");
	});

	it("keeps the early-close hint when a space precedes an accepted follower's terminator", async () => {
		const message = (await diagnoseCellSyntaxError("const a = `x`in ;\n`;"))?.message;
		expect(message).toContain("The backtick at line 1, column 13 closes the template literal before it");
	});

	it("hints a tagged template whose early close is followed by an escape only a tag accepts", async () => {
		const message = (await diagnoseCellSyntaxError("const s = String.raw`x`b\\u{110000}`;"))?.message;
		expect(message).toContain("The backtick at line 1, column 23 closes the template literal before it");
	});

	it("gives no early-close hint to a valid follower whose error is on a later line", async () => {
		const message = (await diagnoseCellSyntaxError("const a = `x`in {};\nconst z = ;\nconst q = `w`;"))?.message;
		expect(message).toContain("(line 2, column");
		expect(message).not.toContain("closes the template literal before it");
	});

	it("leaves valid cells and user-thrown errors unchanged", async () => {
		expect(await run("const ok = `a$" + "{1 + 1}b`;\nok")).toBe("a2b");
		expect((await runError('throw new SyntaxError("from user code");')).message).toBe("from user code");
	});
});
