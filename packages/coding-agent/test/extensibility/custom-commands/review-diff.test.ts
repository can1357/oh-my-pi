import { describe, expect, it } from "bun:test";
import { parseReviewDiffSnapshot } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/diff";

const parse = (...lines: string[]) => parseReviewDiffSnapshot(lines.join("\n")).files;

describe("parseReviewDiffSnapshot", () => {
	it("keeps header-looking hunk rows on the quoted file with their line anchors", () => {
		const files = parse(
			'diff --git "a/src/quoted name.ts" "b/src/quoted name.ts"',
			"index 1111111..2222222 100644",
			'--- "a/src/quoted name.ts"',
			'+++ "b/src/quoted name.ts"',
			"@@ -7,3 +7,3 @@ parse()",
			" context",
			"--- source-looking header",
			"+++ source-looking header",
			"\\ No newline at end of file",
			" context after",
		);
		expect(files).toHaveLength(1);
		const file = files[0]!;
		expect(file).toMatchObject({
			path: "src/quoted name.ts",
			oldPath: "src/quoted name.ts",
			newPath: "src/quoted name.ts",
			linesAdded: 1,
			linesRemoved: 1,
		});
		expect(file.rows.slice(2)).toMatchObject([
			{ kind: "removed", raw: "--- source-looking header", content: "-- source-looking header", oldLine: 8 },
			{ kind: "added", raw: "+++ source-looking header", content: "++ source-looking header", newLine: 8 },
			{ kind: "no-newline", raw: "\\ No newline at end of file", hunkHeader: "@@ -7,3 +7,3 @@ parse()" },
			{ kind: "context", oldLine: 9, newLine: 9, content: "context after" },
		]);
		const [removed, added] = file.rows.slice(2) as Array<{ oldLine?: number; newLine?: number }>;
		expect(removed!.newLine).toBeUndefined();
		expect(added!.oldLine).toBeUndefined();
	});

	it("preserves quoted rename/deletion identity and duplicate occurrences", () => {
		const duplicate = [
			'diff --git "a/src/repeated name.ts" "b/src/repeated name.ts"',
			'--- "a/src/repeated name.ts"',
			'+++ "b/src/repeated name.ts"',
			"@@ -10 +12,2 @@",
			"-old",
			"+new",
			"+extra",
		];
		const files = parse(
			'diff --git "a/src/old name.ts" "b/src/new name.ts"',
			"similarity index 100%",
			"rename from src/old name.ts",
			"rename to src/new name.ts",
			'diff --git "a/src/deleted name.ts" "b/src/deleted name.ts"',
			"deleted file mode 100644",
			"index 1234567..0000000",
			'--- "a/src/deleted name.ts"',
			"+++ /dev/null",
			"@@ -4,2 +0,0 @@",
			"-first",
			"-second",
			...duplicate,
			...duplicate,
		);
		expect(files[0]).toMatchObject({
			path: "src/new name.ts",
			oldPath: "src/old name.ts",
			newPath: "src/new name.ts",
		});
		expect(files[1]).toMatchObject({ path: "src/deleted name.ts", oldPath: "src/deleted name.ts" });
		expect(files[1]!.newPath).toBeUndefined();
		expect(files[1]!.rows.flatMap(row => (row.kind === "removed" ? [row.oldLine] : []))).toEqual([4, 5]);
		expect(files.slice(2).map(file => [file.path, file.occurrence])).toEqual([
			["src/repeated name.ts", 1],
			["src/repeated name.ts", 2],
		]);
	});

	it("parses CRLF diffs without trailing carriage returns, including rename-only sections", () => {
		const [file, renamed] = parse(
			"diff --git a/test.ts b/test.ts\r",
			"index a0b1c2d..e3f4g5h 100644\r",
			"--- a/test.ts\r",
			"+++ b/test.ts\r",
			"@@ -1 +1 @@\r",
			"-hello\r",
			"+world\r",
			"diff --git a/old.ts b/new.ts\r",
			"rename from old.ts\r",
			"rename to new.ts\r",
			"",
		);
		expect(file).toMatchObject({ path: "test.ts", linesAdded: 1, linesRemoved: 1 });
		expect(file!.rows.find(row => row.kind === "added")).toMatchObject({ raw: "+world", content: "world" });
		expect(renamed).toMatchObject({ path: "new.ts", oldPath: "old.ts", newPath: "new.ts" });
	});

	it("preserves unquoted spaced mode-only paths, decodes octal renames, and strips custom prefixes", () => {
		const files = parse(
			"diff --git a/src/my script.sh b/src/my script.sh",
			"old mode 100644",
			"new mode 100755",
			'diff --git "a/src/caf\\303\\251 old.ts" "b/src/caf\\303\\251 new.ts"',
			"similarity index 100%",
			'rename from "src/caf\\303\\251 old.ts"',
			'rename to "src/caf\\303\\251 new.ts"',
			"diff --git old/src/a.ts new/src/a.ts",
			"index 1234567..89abcdef 100644",
			"--- old/src/a.ts",
			"+++ new/src/a.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		);
		expect(files).toMatchObject([
			{ path: "src/my script.sh", oldPath: "src/my script.sh", newPath: "src/my script.sh" },
			{ path: "src/café new.ts", oldPath: "src/café old.ts", newPath: "src/café new.ts" },
			{ path: "src/a.ts", oldPath: "src/a.ts", newPath: "src/a.ts", linesAdded: 1, linesRemoved: 1 },
		]);
	});
});
