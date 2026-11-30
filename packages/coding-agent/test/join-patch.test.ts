import { expect, test } from "bun:test";
import { parseFileDiffs } from "@oh-my-pi/pi-coding-agent/commit/git/diff";
import { joinPatches } from "@oh-my-pi/pi-natives/vcs";

test("adds missing newlines without stripping the space in an empty context line", () => {
	expect(joinPatches(["line1", "line2\n \n"])).toBe("line1\nline2\n \n");
});

test("keeps edits visible for quoted Unicode filenames", () => {
	const name = 'emoji 😀 \\"name\\".txt';
	const diff = `diff --git "a/${name}" "b/${name}"\n--- "a/${name}"\n+++ "b/${name}"\n@@ -1 +1 @@\n-old\n+new\n`;
	expect(parseFileDiffs(diff).map(file => file.filename)).toEqual(['emoji 😀 "name".txt']);
});

const text = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+b changed\n";
const binary =
	"diff --git a/bin.dat b/bin.dat\nindex 1111111..2222222 100644\nGIT binary patch\nliteral 6\nzc$@zAB0000\n\n";

test.each([
	["first", binary + text],
	["last", text + binary],
])("preserves the git apply binary terminator with the binary block %s (#8899)", (_case, diff) => {
	expect(joinPatches(parseFileDiffs(diff).map(file => file.content))).toBe(diff);
});
