import { describe, expect, test } from "bun:test";
import { parsePromptDiff } from "@oh-my-pi/pi-coding-agent/commit/conventional/diff";
import { parseReviewDiffSnapshot } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/diff";
import { parsePrUnifiedDiff } from "@oh-my-pi/pi-coding-agent/tools/gh-pr-diff";
import {
	decodeGitDiffPath,
	patchSectionPaths,
	splitPatchSections,
} from "@oh-my-pi/pi-coding-agent/utils/git-diff-paths";

describe("decodeGitDiffPath", () => {
	test("preserves whole Unicode characters in C-quoted paths", () => {
		expect(decodeGitDiffPath('"a/emoji 😀 \\"name\\".txt"')).toBe('a/emoji 😀 "name".txt');
		expect(decodeGitDiffPath('"a/\\360\\237\\230\\200.txt"')).toBe("a/😀.txt");
	});
});

test("a diff header inside a changed line does not start another file", () => {
	const section = (line: string) => `diff --git a/log b/log\n--- a/log\n+++ b/log\n@@ -0,0 +1 @@\n+${line}\n`;
	const sections = [section("100%\rdiff --git a/x b/x"), section("a\u2028diff --git a/x b/x")];
	const patch = sections.join("");
	expect(splitPatchSections(patch)).toEqual(sections);
	expect(parsePrUnifiedDiff(patch).files).toHaveLength(2);
	expect(parseReviewDiffSnapshot(patch).files).toHaveLength(2);
	expect(parsePromptDiff(patch)).toHaveLength(2);
});

describe("patchSectionPaths", () => {
	test("lists the source of a rename but not of a copy", () => {
		const section = (kind: string) =>
			`diff --git "a/old \\303\\244.txt" b/new.txt\nsimilarity index 100%\n${kind} from "old \\303\\244.txt"\n${kind} to new.txt\n`;
		expect(patchSectionPaths(section("rename"))).toEqual(["old ä.txt", "new.txt"]);
		expect(patchSectionPaths(section("copy"))).toEqual(["new.txt"]);
	});
});
