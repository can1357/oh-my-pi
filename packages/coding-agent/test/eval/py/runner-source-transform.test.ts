import { describe, expect, it } from "bun:test";
import { type RunnerFrame, spawnRunner, stdoutOf } from "../../helpers/codingagen-18";

async function executeCell(lines: string[]): Promise<RunnerFrame[]> {
	await using runner = spawnRunner();
	return await runner.cell("probe", lines.join("\n"));
}

/** Runs `lines` then prints `marker`; the cell must succeed. */
async function expectSuccess(lines: string[], marker: string): Promise<void> {
	const frames = await executeCell([...lines, `print("${marker}")`]);
	expect(frames.filter(frame => frame.type === "error")).toEqual([]);
	expect(frames.at(-1)?.status).toBe("ok");
	expect(stdoutOf(frames)).toContain(marker);
}

describe("Python runner quoted-source transformation", () => {
	it("preserves raw triple-quoted generated source and magic-looking literal lines", async () => {
		const payload =
			"bool malformedRejected=!SlopArena.IsValid();\nIsGrounded = !air,\n!literal-not-a-command\n%pwd\n%%bash\nvalue = %pwd";
		await expectSuccess(
			[`source = r"""${payload}"""`, `assert source == ${JSON.stringify(payload)}`],
			"literal-source-preserved",
		);
	});

	it("preserves generated source when a closing string delimiter is followed by a call token", async () => {
		await expectSuccess(
			[
				"import io",
				"output = io.StringIO()",
				'output.write("""',
				"bool ok;",
				'ok = !done;""")',
				'assert output.getvalue() == "\\nbool ok;\\nok = !done;"',
			],
			"closing-delimiter-source-preserved",
		);
	});

	it("handles triple-single quotes, comments, and escaped physical-line continuations", async () => {
		const payload = '\n# quote-looking comment: """\nIsGrounded = !air,\n%pwd\n';
		await expectSuccess(
			[
				'# A comment containing a delimiter must not open a string: """',
				`source = '''${payload}'''`,
				`assert source == ${JSON.stringify(payload)}`,
				'single = "first\\',
				'!second"',
				'assert single == "first!second"',
			],
			"escaped-source-preserved",
		);
	});

	it("preserves multiline f-string contents while evaluating interpolations", async () => {
		await expectSuccess(
			[
				"value = 7",
				'source = f"""first {value}',
				"IsGrounded = !air,",
				"%pwd",
				'"""',
				'assert source == "first 7\\nIsGrounded = !air,\\n%pwd\\n"',
			],
			"fstring-source-preserved",
		);
	});

	it("preserves modulo and inequality operators on continuation lines while keeping statement magics active", async () => {
		const frames = await executeCell([
			"import os",
			"print(",
			"    5",
			"    % 2",
			")",
			"items = [",
			"    10",
			"    % 3,",
			"]",
			"mapping = {",
			'    "rem": 11',
			"    % 4,",
			"}",
			"explicit = 9 \\",
			"    % 4",
			"a, b = 1, 2",
			"not_equal = (",
			"    a",
			"    != b",
			")",
			'assert items == [1] and mapping == {"rem": 3} and explicit == 1 and not_equal is True',
			"if True:",
			"    nested = (",
			"        7",
			"        % 3",
			"    )",
			"    assert nested == 1",
			"    cwd = %pwd",
			"    assert cwd == os.getcwd()",
			'    print("indented-magic-ok")',
		]);
		expect(frames.filter(frame => frame.type === "error")).toEqual([]);
		expect(frames.at(-1)?.status).toBe("ok");
		const stdout = stdoutOf(frames);
		expect(stdout).toContain("1\n");
		expect(stdout).toContain("indented-magic-ok");
	});

	it("keeps real shell, assignment, continuation, and cell magics active after quoted payloads", async () => {
		const frames = await executeCell([
			"import os",
			'source = """%pwd',
			"!literal",
			'"""',
			'assert source == "%pwd\\n!literal\\n"',
			"cwd = %pwd",
			"assert cwd == os.getcwd()",
			'!echo "quoted shell"',
			"out = !echo assignment-shell",
			'assert out == ["assignment-shell"]',
			"!echo continued-\\",
			"shell",
			"if True:",
			"    if True:",
			"        %pwd",
			"        !echo indented-shell",
			'    source = """%pwd',
			"!still-literal",
			'"""',
			'    assert source == "%pwd\\n!still-literal\\n"',
			"    %pwd",
			'print("real-magics-active")',
			"%%bash",
			"printf cell-magic-active",
		]);
		expect(frames.filter(frame => frame.type === "error")).toEqual([]);
		expect(frames.at(-1)?.status).toBe("ok");
		const stdout = stdoutOf(frames);
		for (const part of [
			"real-magics-active",
			"quoted shell",
			"continued-shell",
			"indented-shell",
			"cell-magic-active",
		])
			expect(stdout).toContain(part);
	});

	it("does not let quote-like shell payloads hide later Python strings or magics", async () => {
		await expectSuccess(
			[
				"!echo \"'''\"",
				'source = """IsGrounded = !air,',
				"%pwd",
				'"""',
				'assert source == "IsGrounded = !air,\\n%pwd\\n"',
				"out = !echo later-shell",
				'assert out == ["later-shell"]',
			],
			"shell-quotes-isolated",
		);
	});

	it("ignores a leading // and /* */ comment preamble while keeping line numbers", async () => {
		await expectSuccess(
			[
				"",
				"// Use Python for quick static graph analysis",
				"/* multi-line",
				"   block */",
				"# python comment",
				"/* inline */ import sys",
				"assert sys._getframe().f_lineno == 7",
				'value = "// not a comment"',
				'assert value.startswith("//")',
			],
			"comment-preamble-ignored",
		);
	});

	it("reports unterminated quoted source without executing its apparent shell commands", async () => {
		const frames = await executeCell(['source = """', "!echo must-not-run", ""]);
		expect(frames.at(-1)?.status).toBe("error");
		// Python < 3.10 reports "EOF while scanning triple-quoted string literal".
		expect(
			frames.some(frame => frame.type === "error" && /unterminated|EOF while scanning/.test(frame.evalue ?? "")),
		).toBe(true);
		expect(stdoutOf(frames)).toBe("");
	});
});
