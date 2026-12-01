import { expect, test } from "bun:test";
import { bashArgvOutputFormat } from "../../../../src/ui/tools/bash-output/classify";
import { bashOutputFormat, isBashReaderCommandSource } from "../../../../src/ui/tools/bash-output/source";

test.each([
	["cat -u -- one.py '-two words.py' | tail -10", "python"],
	["head -n 12 -- -data.json", "json"],
	["tail -n+3 src/a\\ b.py", "python"],
	["sed -ne '3,$p' -- -app.ts", "typescript"],
	["sed -n -- 1p -app.ts", "typescript"],
	["cat 'dir 2>/dev/null/file.ts' 2>/dev/null|head -2", "typescript"],
] as const)("%s reads a contiguous range from a known language", (command, language) => {
	expect(bashOutputFormat(command)).toBe(language);
});

test.each([
	["cat app.py | sed -n -e '/src\\/lib/p' -e '12,18p' | head", "python"],
	["grep -F '| head' app.ts | head --lines 4", "typescript"],
	["cat main.rs | cut --characters=1-25", "rust"],
] as const)("%s may omit source delimiters between output rows", (command, language) => {
	expect(bashOutputFormat(command)).toMatchObject({ kind: "lines", language });
});

test("a JSONL reader expects records; jq establishes its own document format even after an unknown stage", () => {
	expect(bashOutputFormat("tail -2 events.jsonl")).toEqual({ kind: "json-lines" });
	expect(bashOutputFormat("cat payload | sort | jq . | head")).toEqual({ kind: "json-output" });
});

test.each([
	["grep -nHh foo main.ts", { paths: "never", language: "typescript" }],
	["grep -rn foo src --include='*.ts' | head", { paths: "auto" }],
	["rg -n token --glob '*.ts' | head", { paths: "always" }],
] as const)("%s distinguishes a known file from files identified by each result", (command, prefix) => {
	expect(bashOutputFormat(command)).toEqual({ kind: "numbered", ...prefix });
});

test("an output switch used as a pattern or glob does not select a different record shape", () => {
	for (const command of ["rg -Le--files a.py", "rg --glob=--files -- --count a.py"]) {
		expect(bashOutputFormat(command)).toEqual({ kind: "lines", language: "python", operand: "a.py" });
	}
});

test("grep -I ignores binary files; rg -I hides the paths needed to identify each file", () => {
	expect(bashOutputFormat("grep -nI x a.py b.ts")).toEqual({ kind: "numbered", paths: "always" });
	expect(bashOutputFormat("rg -nI x a.py b.ts")).toBeUndefined();
});

test("an argv path is literal even when it contains shell syntax", () => {
	expect(bashArgvOutputFormat(["cat", "path with a | pipe.ts"])).toBe("typescript");
	expect(bashArgvOutputFormat(["cat", "main.ts", "2>/dev/null"])).toBeUndefined();
});

test("a traced reader may expand arguments but not execute substitutions or redirect its input", () => {
	const source = `rg -n "$pattern" "\${files[@]}" 2>/dev/null`;
	expect(isBashReaderCommandSource(source)).toBe(true);
	expect(bashOutputFormat(source)).toBeUndefined();
	expect(isBashReaderCommandSource('cat "$(echo "$file")"')).toBe(false);
	expect(isBashReaderCommandSource('cat "$file" 2>/dev/null < input')).toBe(false);
	expect(isBashReaderCommandSource('cat "$file" 2>&1')).toBe(false);
});

test.each([
	// No single source language, or the command prints something other than file contents.
	"cat a.ts b.py",
	"cat a.ts -",
	"cat -n main.ts",
	"head -n nope main.ts",
	"sed -n '/match/p; s/x/y/p' app.ts",
	"cat app.ts | sed -n -e 1p -e 'a notice'",
	// Only literal pipeline stages and an entire unquoted stderr-to-null token are safe.
	"cat *.ts",
	'cat "$DIR/main.ts"',
	"cat 'unterminated.ts",
	"cat main.ts || head",
	"cat main.ts |& head",
	"cat main.ts \\| head",
	"cat main.ts # | head",
	"cat a.ts 2>/dev/null >out | head",
	"cat a.ts '2>/dev/null' | head",
	"cat a.ts 12>/dev/null",
	// A file operand, transformed row or second layer of line numbers breaks provenance.
	"cat main.ts | head other.ts",
	"cat main.ts | grep -e token other.py",
	"cat main.ts | grep -l foo",
	"cat main.ts | head -c 5",
	"cat main.ts | cut -c2-20",
	"rg -n foo src | grep -n bar",
	"rg foo main.ts | grep -n bar",
	"ls -1 | cut -c1-10",
	// Search flags, operands and file names that conceal or imitate the record boundary.
	"grep -C2 foo main.ts",
	"grep -nCinvalid foo main.ts",
	"grep -lc foo main.ts",
	"grep -n foo main.ts --count",
	"rg --files --null src",
	"rg --files --type-list",
	"rg -n --column foo src",
	"rg -n --no-filename --with-filename foo main.rs",
	"rg --no-filename -e foo -- app.ts",
	"rg -nH foo 'old.ts:2:new.py'",
	"grep -n foo main.ts | sort | uniq -c",
	// These list commands don't produce one identified name or measurement per line.
	"ls -C src",
	"ls -l --time-style=+%s",
	"wc -lw",
	"du --null -h src",
	"find . -printf '%f:%s\\n'",
	"find needle input.ts",
])("does not guess for %p", command => {
	expect(bashOutputFormat(command)).toBeUndefined();
});
