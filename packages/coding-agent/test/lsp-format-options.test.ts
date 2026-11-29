import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { detectIndentFromContent, resolveFormatOptions } from "@oh-my-pi/pi-coding-agent/lsp/format-options";
import { getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";

/**
 * Regression coverage for issue #2329: format-on-write used to send a hardcoded
 * `{ tabSize: 3, insertSpaces: true }`, re-indenting 2-space YAML to 3-space on every write.
 * `.editorconfig` always wins; otherwise the content being written is sniffed; the fallback is 2, not 3.
 */
const lines = (...rows: string[]) => [...rows, ""].join("\n");
const YAML = lines("metadata:", "  name: test", "  labels:", "    app: test");
const PY = lines("def f():", "    x = 1", "    if x:", "        return x");
const GO = lines("package main", "", "func main() {", '\tprintln("hi")', "}");
const TWO = { tabSize: 2, insertSpaces: true };
const TABS = { insertSpaces: false };

describe("detectIndentFromContent", () => {
	it.each([
		["empty content", "", {}],
		["no indented lines", "foo\nbar\nbaz\n", {}],
		["2-space YAML", YAML, TWO],
		["4-space code", PY, { tabSize: 4, insertSpaces: true }],
		["nested space indents (per-level stride)", lines("a", "  b", "    c", "      d"), TWO],
		[
			"JSDoc continuation lines indented by 1 (issue #18544)",
			lines("/**", " * Probe helper.", " */", "function probe(a) {", "  if (a) {", "    return a;", "  }", "}"),
			TWO,
		],
		[
			"a tab file opening with a JSDoc block",
			lines("/**", " * Doc.", " */", "function f() {", "\treturn 1;", "}"),
			TABS,
		],
		[
			"one-off odd widths from template bodies and aligned continuations",
			lines(
				"function f() {",
				"  const s = `",
				" one-space template body",
				"`;",
				"  const v = call(first,",
				"                 second);",
				"  if (s) {",
				"    return v;",
				"  }",
				"}",
			),
			TWO,
		],
		["tab indents (tabSize unset)", GO, TABS],
		["blank lines before the first indented line", lines("root:", "", "  child: value"), TWO],
	])("%s", (_label, content, expected) => {
		expect(detectIndentFromContent(content)).toEqual(expected);
	});
});

describe("resolveFormatOptions", () => {
	let tmp: TempDir;
	const previousProjectDir = getProjectDir();

	beforeEach(() => {
		tmp = TempDir.createSync("@pi-coding-agent-format-options-");
		setProjectDir(tmp.path());
	});

	afterEach(async () => {
		setProjectDir(previousProjectDir);
		await tmp.remove();
	});

	it("falls back to 2-space indent when no .editorconfig and no content signal exist", () => {
		expect(resolveFormatOptions(tmp.join("blank.yaml"), "")).toEqual({
			...TWO,
			trimTrailingWhitespace: true,
			insertFinalNewline: true,
			trimFinalNewlines: true,
		});
	});

	it.each([
		["2-space YAML (issue #2329 repro)", "deployment.yaml", YAML, TWO],
		["4-space code", "module.py", PY, { tabSize: 4 }],
		["tab indentation", "main.go", GO, TABS],
	])("preserves %s without an .editorconfig", (_label, file, content, expected) => {
		expect(resolveFormatOptions(tmp.join(file), content)).toMatchObject(expected);
	});

	it.each([
		["indent_size over content sniffing", "indent_size = 4\nindent_style = space", "foo:\n  bar: baz\n", 4, true],
		["indent_style = tab over content sniffing", "indent_style = tab\ntab_width = 8", "all:\n  echo hi\n", 8, false],
		// Empty content cannot sniff; `indent_size = 2` pins both tabSize and insertSpaces (as VSCode does).
		["indent_size alone, inferring insertSpaces", "indent_size = 2", "", 2, true],
	])("honours .editorconfig %s", async (_label, config, content, tabSize, insertSpaces) => {
		await Bun.write(tmp.join(".editorconfig"), `root = true\n\n[*]\n${config}\n`);
		expect(resolveFormatOptions(tmp.join("thing.yaml"), content)).toMatchObject({ tabSize, insertSpaces });
	});
});
