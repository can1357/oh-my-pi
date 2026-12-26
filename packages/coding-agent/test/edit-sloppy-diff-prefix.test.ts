import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { fileToolSession } from "./helpers/Ucodingagen24";

const SOURCE = "class Example:\n    @property\n    def value(self):\n        return 1\n";
const EDITED = "class Example:\n    @property\n    def value(self):\n        return 2\n";

let tempDir: string;

beforeEach(async () => {
	resetSettingsForTest();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-edit-sloppy-diff-"));
});

afterEach(async () => {
	resetSettingsForTest();
	await removeWithRetries(tempDir);
});

async function sloppyEdit(find: string, replacement: string, source = SOURCE, filename = "example.py") {
	const file = path.join(tempDir, filename);
	await Bun.write(file, source);
	const tool = new EditTool(fileToolSession(tempDir, Settings.isolated()), "sloppy");
	const result = await tool.execute("edit", {
		input: `@@:open ${filename}\n@@:find\n${find}\n@@:rep\n${replacement && `${replacement}\n`}`,
	});
	return { result, text: await Bun.file(file).text() };
}

describe("sloppy edit with diff prefixes", () => {
	test.each([
		[
			"an unprefixed replacement",
			"    @property\n-    def value(self):\n-        return 1",
			"    @property\n    def value(self):\n        return 2",
		],
		[
			"an unprefixed replacement of fully marked rows",
			"-    def value(self):\n-        return 1",
			"    def value(self):\n        return 2",
		],
		[
			"only the changed rows marked on both sides",
			"    @property\n    def value(self):\n-        return 1",
			"    @property\n    def value(self):\n+        return 2",
		],
		[
			"a unified diff with prefixed context rows",
			"     @property\n     def value(self):\n-        return 1",
			"     @property\n     def value(self):\n+        return 2",
		],
		[
			"a unified diff eliding rows with …",
			" class Example:\n …\n-        return 1",
			" class Example:\n …\n+        return 2",
		],
	])("keeps the file's indentation for %s", async (_shape, find, replacement) => {
		const { result, text } = await sloppyEdit(find, replacement);
		expect(result.isError).not.toBe(true);
		expect(text).toBe(EDITED);
	});

	test("keeps the file's indentation when a marked row is only removed", async () => {
		const { result, text } = await sloppyEdit(
			"    @property\n    def value(self):\n-        return 1",
			"    @property\n    def value(self):",
		);
		expect(result.isError).not.toBe(true);
		expect(text).toBe("class Example:\n    @property\n    def value(self):\n");
	});

	test("still deletes a hunk whose context indentation is off, since a deletion writes nothing", async () => {
		const { result, text } = await sloppyEdit("  def value(self):\n-        return 1", "");
		expect(result.isError).not.toBe(true);
		expect(text).toBe("class Example:\n    @property\n");
	});

	test.each([
		[
			"the added row lacks its `+`",
			"     def value(self):\n-        return 1",
			"     def value(self):\n        return 2",
		],
		[
			"the context rows are indented like neither reading",
			"  def value(self):\n-        return 1",
			"  def value(self):\n+        return 2",
		],
		[
			"a marked row is missing a leading space beside matching context",
			"    @property\n-   def value(self):\n-        return 1",
			"    @property\n+   def value(self):\n+        return 2",
		],
	])("leaves the file alone when %s", async (_shape, find, replacement) => {
		const { result, text } = await sloppyEdit(find, replacement);
		expect(result.isError).toBe(true);
		expect(text).toBe(SOURCE);
	});

	test.each([
		[
			"an unprefixed replacement follows a short marked find",
			"def f():\n    setup()\n    pass\n",
			"-   pass",
			"    return 2",
		],
		[
			"a marked replacement follows a short marked find",
			"def f():\n    setup()\n    pass\n",
			"-   pass",
			"+    return 2",
		],
		[
			"a marked row after an inline ellipsis is missing a leading space",
			"    def f(x, y):\n        return 1\n",
			"-    def f(…):\n-       return 1",
			"+    def f(…):\n+        return 2",
		],
		[
			"a leading inline ellipsis carries extra leading spaces",
			"def f():\n    setup()\n    pass\n",
			"  …setup()\n-    pass",
			"  …setup()\n+    return 2",
		],
		[
			"an indented replacement follows a leading inline ellipsis at the line's indent",
			"def f():\n    setup()\n    pass\n",
			"-…setup()\n-    pass",
			"+    cleanup()\n+    return 2",
		],
		[
			"an inner row starts with spaces before an inline ellipsis",
			"def f():\n    first()\n    second()\n    pass\n",
			"    first()\n  …second()\n-    pass",
			"    first()\n    …second()\n+    return 2",
		],
		[
			"an inner inline ellipsis splits a line's indentation unequally",
			"def f():\n    first()\n    last = 4\n",
			"     first()\n-…   last = 4",
			"     first()\n+…    return 2",
		],
		[
			"an unprefixed replacement shifts an inner whole-line ellipsis row",
			"def f():\n    if True:\n        keep = 2\n        keep_more = 3\n    last = 4\n",
			"-    if True:\n     …\n-    last = 4",
			"    if cond:\n    …\n    last = 40",
		],
		[
			"a whole-line replacement ellipsis pairs with a leading inline ellipsis",
			"if True:\n    setup()\nend = 1\n",
			" …setup()\n-end = 1",
			" …\n+end = 2",
		],
		[
			"an unindented replacement omits a leading inline ellipsis that skipped indentation",
			"if True:\n    setup()\nend = 1\n",
			"-…setup()\n-end = 1",
			"+cleanup()\n+end = 2",
		],
		[
			"an inline replacement ellipsis pairs with a leading whole-line ellipsis",
			"def f():\n    setup()\n    pass\n",
			" …\n-    setup()\n-    pass",
			" …cleanup()\n+    return 2",
		],
		[
			"an inline capture's replacement indentation differs from its Find",
			"def f():\n    value = foo + bar\n    return 1\n",
			" def f():\n-    …bar\n-    return 1",
			" def f():\n+     …bar\n+    return 2",
		],
	])("leaves the file alone when %s", async (_shape, source, find, replacement) => {
		const { result, text } = await sloppyEdit(find, replacement, source);
		expect(result.isError).toBe(true);
		expect(text).toBe(source);
	});

	test.each([
		[
			"an unchanged YAML delimiter has no words",
			"data.yaml",
			"body: >\n ---\n",
			"-body: >\n ---",
			"+text: >\n ---",
			"text: >\n ---\n",
		],
		[
			"an unchanged line repeats the changed line's words",
			"items.txt",
			"foo\n foo\n",
			"-foo\n foo",
			"+bar\n foo",
			"bar\n foo\n",
		],
		[
			"an unchanged YAML delimiter follows an ellipsis",
			"data.yaml",
			"head: >\n  item\n ---\n",
			"-head: >\n …\n ---",
			"+text: >\n …\n ---",
			"text: >\n  item\n ---\n",
		],
		[
			"an insertion-only hunk recovers from a normalized Find",
			"example.py",
			"def f():\n    pass\n",
			"     pass",
			"     pass\n+    cleanup()",
			"def f():\n    pass\n    cleanup()\n",
		],
		[
			"a unified diff re-emits an aligned inline capture",
			"example.py",
			"def f():\n    value = foo + bar\n    return 1\n",
			" def f():\n     …bar\n-    return 1",
			" def f():\n     …bar\n+    return 2",
			"def f():\n    value = foo + bar\n    return 2\n",
		],
		[
			"a unified diff targets a CRLF file",
			"example.py",
			SOURCE.replaceAll("\n", "\r\n"),
			"     @property\n-    def value(self):\n-        return 1",
			"     @property\n+    def value(self):\n+        return 2",
			EDITED.replaceAll("\n", "\r\n"),
		],
		[
			"a unified diff starts with an unindented inline ellipsis",
			"example.py",
			"def f():\n    setup()\n    pass\n",
			" …setup()\n-    pass",
			" …setup()\n+    return 2",
			"def f():\n    setup()\n    return 2\n",
		],
		[
			"a unified diff with a leading whole-line ellipsis targets a CRLF file",
			"example.py",
			SOURCE.replaceAll("\n", "\r\n"),
			" …\n     def value(self):\n-        return 1",
			" …\n     def value(self):\n+        return 2",
			EDITED.replaceAll("\n", "\r\n"),
		],
	])("keeps each line's own indentation when %s", async (_shape, filename, source, find, replacement, expected) => {
		const { result, text } = await sloppyEdit(find, replacement, source, filename);
		expect(result.isError).not.toBe(true);
		expect(text).toBe(expected);
	});
});
