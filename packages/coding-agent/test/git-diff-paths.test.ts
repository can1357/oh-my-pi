import { describe, expect, test } from "bun:test";
import { decodeGitDiffPath, splitPatchSections } from "@oh-my-pi/pi-coding-agent/utils/git-diff-paths";

describe("decodeGitDiffPath", () => {
	test("preserves whole Unicode characters in C-quoted paths", () => {
		expect(decodeGitDiffPath('"a/emoji 😀 \\"name\\".txt"')).toBe('a/emoji 😀 "name".txt');
		expect(decodeGitDiffPath('"a/\\360\\237\\230\\200.txt"')).toBe("a/😀.txt");
	});
});

test("splitPatchSections starts a section only at a line feed", () => {
	const section = (line: string) => `diff --git a/log b/log\n--- a/log\n+++ b/log\n@@ -0,0 +1 @@\n+${line}\n`;
	const sections = [section("100%\rdiff --git a/x b/x"), section("a\u2028diff --git a/x b/x")];
	expect(splitPatchSections(sections.join(""))).toEqual(sections);
});
