import { expect, test } from "bun:test";
import { bashOutputFormat } from "../../../../src/ui/tools/bash-output/source";

test.each([
	["cat -u -- one.py | tail -10", "python"],
	["sed -n 1,40p 'src/a b.ts'", "typescript"],
	["head -n 12 -- events.jsonl", { kind: "json-lines" }],
	["grep token main.rs", { kind: "lines", language: "rust" }],
	["rg -n token src", { kind: "numbered" }],
	["grep -rl token src | sort", { kind: "paths" }],
	["git log --oneline -5", { kind: "git", view: "summary" }],
	["cd /repo && cd ./src && sed -n 1,9p a.ts", "typescript"],
	["git diff | grep '^[+-]'", { kind: "git", view: "patch-rows" }],
] as const)("an untraced %s takes the shell model's format", (command, format) => {
	expect(bashOutputFormat(command)).toEqual(format);
});

test.each([
	'cat "$file"', // only a run knows what it expands to
	"cat a.ts > out.txt",
	"cat a.ts 2>&1",
	"cat a.ts; cat b.py",
	"cd - && cat a.ts", // cd prints the directory
	"cd /repo; cat a.ts", // runs even when cd fails
	"for f in a.ts; do cat $f; done",
	"cat -n main.ts",
	"cat main.ts | wc -l",
])("an untraced %p has no format", command => {
	expect(bashOutputFormat(command)).toBeUndefined();
});

test("exit 1 keeps only a standalone diff's patch", () => {
	expect(bashOutputFormat("diff -u old new", true)).toEqual({ kind: "git", view: "patch" });
	expect(bashOutputFormat("git diff --exit-code", true)).toBeUndefined();
	expect(bashOutputFormat("cat a.ts", true)).toBeUndefined();
});
