import { describe, expect, it } from "bun:test";
import { collectHooks, sharedJsRuntime } from "../helpers/codingagen-11";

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
		[
			"a template literal followed by the in operator",
			"const a = `x`in {};\nconst b = ;",
			"Unexpected token (line 2, column 11)\n1 | const a = `x`in {};\n2 | const b = ;\n  | " + " ".repeat(10) + "^",
		],
		[
			"a backtick inside a regular expression",
			"const pattern = /`a`b/;\nconst b = ;",
			"Unexpected token (line 2, column 11)\n1 | const pattern = /`a`b/;\n2 | const b = ;\n  | " +
				" ".repeat(10) +
				"^",
		],
		[
			"a backtick inside a regular expression after return",
			"function f() { return /`/; }\nconst b = ;",
			"Unexpected token (line 2, column 11)\n1 | function f() { return /`/; }\n2 | const b = ;\n  | " +
				" ".repeat(10) +
				"^",
		],
		[
			"a template literal followed by the as operator",
			"const a = `x`as const;\nconst b = ;",
			"Unexpected token (line 2, column 11)\n1 | const a = `x`as const;\n2 | const b = ;\n  | " +
				" ".repeat(10) +
				"^",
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

	it("leaves valid cells and user-thrown errors unchanged", async () => {
		expect(await run("const ok = `a$" + "{1 + 1}b`;\nok")).toBe("a2b");
		expect((await runError('throw new SyntaxError("from user code");')).message).toBe("from user code");
	});
});
