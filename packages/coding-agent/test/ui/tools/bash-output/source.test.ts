import { expect, test } from "bun:test";
import { bashOutputFormat } from "../../../../src/ui/tools/bash-output/format";

test.each([
	["head -n 12 -- events.jsonl", false, "json"],
	["git diff | grep '^[+-]'", false, "diff"],
	// Exit 1 keeps only a standalone diff's patch.
	["diff -u old new", true, "diff"],
	["git diff --exit-code", true, undefined],
] as const)("an untraced %s (exit 1: %p) takes the shell model's format", (command, differencesOnly, format) => {
	expect(bashOutputFormat(command, differencesOnly)).toEqual(format);
});
