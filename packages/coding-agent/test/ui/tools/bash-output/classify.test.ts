import { expect, test } from "bun:test";
import { bashArgvOutputFormat, bashLineFilter } from "../../../../src/ui/tools/bash-output/classify";
import type { SelectedLinesOutput } from "../../../../src/ui/tools/bash-output/file";
import { JSON_OUTPUT } from "../../../../src/ui/tools/bash-output/json";
import { bashOutputFormat, isBashReaderCommandSource } from "../../../../src/ui/tools/bash-output/source";

/** Selected source lines: each row is colored without its neighbors. rg's operand may name a directory. */
const lines = (language: string, operand?: string): SelectedLinesOutput => ({ kind: "lines", language, operand });

test.each([
	["cat src/main.ts", "typescript"],
	['cat "src/two words.py"', "python"],
	["cat -- '-file [old].json'", "json"],
	["cat one.ts sub/two.ts | tail -10", "typescript"],
	["cat -- one.py '-two.py'", "python"],
	["head -n 12 -- -data.json", "json"],
	["head --lines=-3 main.rs", "rust"],
	["tail -n+3 src/a\\ b.py", "python"],
	["sed -n '12,30p' app.ts", "typescript"],
	["sed -ne '3,$p' -- -app.ts", "typescript"],
	["sed -n -- 1p -app.ts", "typescript"],
	["sed -n '/^begin/,/^end/p; $p' app.ts", lines("typescript")],
	["cat app.py | sed -n -e '/src\\/lib/p' -e '12,18p' | head", lines("python")],
	["grep -Eiw 'foo|bar' data.json", lines("json")],
	["grep -- -pattern -main.rs", lines("rust")],
	["grep foo -- -app.ts", lines("typescript")],
	["rg --color=never -m2 -e foo -e bar -- app.ts", lines("typescript", "app.ts")],
	["cat main.ts | head", "typescript"],
	["head -n 40 src/a.py|head -5", "python"],
	["sed -n '4,12p' -- -app.ts | head -n 2", "typescript"],
	["tail -20 app.ts | head --lines=5", "typescript"],
	["grep -F '| head' app.ts | head --lines 4", lines("typescript")],
	["rg -nN foo main.rs | head -n5", lines("rust", "main.rs")],
	["cat main.ts | head | head", "typescript"],
	// Dropped or clipped rows may have held a comment's closing delimiter.
	["cat main.py | grep -v -e '^#' | sed -n '2,$p' | tail -4 | cat", lines("python")],
	["sed -n '1,20p' app.ts | cut -c1-80 | rg --fixed-strings 'a|b' | head -n 2", lines("typescript")],
	["cat main.rs | cut --characters=1-25", lines("rust")],
	// jq validates what it prints, whatever it reads.
	["cat payload | sort | jq . | head", JSON_OUTPUT],
	["rg -n --no-line-number foo main.rs", lines("rust", "main.rs")],
	["cat main.ts 2>/dev/null", "typescript"],
	["2>/dev/null cat -- 'src/my file.rs'", "rust"],
	["grep '2>/dev/null' 2>/dev/null main.py", lines("python")],
	["cat 'dir 2>/dev/null/file.ts' 2>/dev/null|head -2", "typescript"],
] as const)("infers the printed file: %s", (command, format) => {
	expect(bashOutputFormat(command)).toEqual(format);
});

test.each([
	['grep -n "#closeAllProviderSessions\\|async #doDispose" src/session/agent-session.ts', "never", "typescript"],
	["grep --line-number -- -pattern -app.ts", "never", "typescript"],
	["rg -Nn --regexp='| head' -- app.py", "auto", "python"],
	["rg -n PATTERN packages/natives --glob '*.ts' --glob '*.d.ts' | head -5", "auto", undefined],
	["rg -ng'*.rs' -e impl src/ | head -n 12", "auto", undefined],
	["grep -rn PATTERN src --include='*.ts' | head", "auto", undefined],
	["grep -RnE --include '*.js' -e 'foo|bar' .", "auto", undefined],
	["grep -nH foo main.ts", "always", undefined],
	["grep -nHh foo main.ts", "never", "typescript"],
	["grep -nhH foo main.ts", "always", undefined],
	["rg -nH foo main.rs", "always", undefined],
	["rg -n token --glob '*.ts' | head", "always", undefined],
	["rg -n -e one -e two src/a.ts src/b.rs | head -n3", "always", undefined],
	["grep -inm2 'foo' -- a.ts b.py", "always", undefined],
] as const)("identifies numbered whole-line output: %s", (command, paths, language) => {
	expect(bashOutputFormat(command)).toEqual({ kind: "numbered", paths, ...(language && { language }) });
});

test.each([
	["cat main.ts | grep -nm1 foo | cut -c 1-60 | tail -n+2", "never", "typescript"],
	["rg -n foo src | grep -v build | cut --characters 1-120", "auto", undefined],
	["sed -n '/x/p' main.ts | grep -n y", "never", "typescript"],
] as const)(
	"colors clipped or renumbered rows alone, as a gap may lie between them: %s",
	(command, paths, language) => {
		expect(bashOutputFormat(command)).toEqual({
			kind: "numbered",
			paths,
			...(language && { language }),
			standalone: true,
		});
	},
);

test.each([
	["grep -inA3 foo app.ts", "never", "typescript"],
	["grep -B 2 -n foo app.ts 2>/dev/null | head", "never", "typescript"],
	["rg -nC2 --glob '*.rs' foo src/", "auto", undefined],
	["rg --after-context=5 --line-number foo", "always", undefined],
	["grep --context 1 -n foo a.ts b.py", "always", undefined],
	["rg -n --before-context 0 -e foo -- a.rs", "auto", "rust"],
] as const)("recognizes numbered match/context output: %s", (command, paths, language) => {
	expect(bashOutputFormat(command)).toEqual({ kind: "numbered", paths, ...(language && { language }), context: true });
});

test("classifies already-expanded argv without interpreting shell text", () => {
	expect(bashArgvOutputFormat(["cat", "path with a | pipe.ts"] as const)).toBe("typescript");
	expect(bashArgvOutputFormat(["rg", "-n", "-e", "x | head", "src/main.rs"])).toEqual({
		kind: "numbered",
		paths: "auto",
		language: "rust",
	});
	expect(bashArgvOutputFormat(["cat", "main.ts", "2>/dev/null"])).toBeUndefined();
	expect(bashLineFilter(["head", "-n", "2"])).toEqual({ rows: "keep", limit: true });
	expect(bashLineFilter(["head", "-n", "2", "file"])).toBeUndefined();
});

test.each(['rg -n "$pattern" "${files[@]}" 2>/dev/null', "cat src/*.ts", "grep -F '$(literal)' \"$file\""])(
	"accepts an expansion only with execution evidence: %s",
	source => {
		expect(isBashReaderCommandSource(source)).toBe(true);
		expect(bashOutputFormat(source)).toBeUndefined();
	},
);

test.each([
	'cat "$file" > out',
	'cat "$file" 2>/dev/null < input',
	'cat "$file" 2>>/dev/null',
	'cat "$file" 2>"$null"',
	'cat "$file" 2>&1',
	'cat "$file"\\ 2>/dev/null',
	'FOO=bar cat "$file"',
	'cat "$(echo "$file")"',
	"cat <(pwd)",
	'cat "$file" | head',
	'cat "$file" && echo done',
])("rejects an unproven trace stage: %s", source => {
	expect(isBashReaderCommandSource(source)).toBe(false);
});

test.each([
	undefined,
	"cat",
	"cat README.unknown",
	"cat a.ts b.py",
	"cat a.ts unknown",
	"cat a.ts -",
	"cat -n main.ts",
	"cat -- -",
	"cat *.ts",
	'cat "$DIR/main.ts"',
	"cat 'unterminated.ts",
	"cat main.ts || head",
	"cat main.ts |& head",
	"cat main.ts \\| head",
	"cat 'main.ts | head",
	"cat main.ts # | head",
	"cat main.ts >| head",
	"cat main.ts 2>&1 | head",
	"cat main.ts | cat other.py | head",
	"cat main.ts | grep -e token other.py",
	"cat main.ts | grep -H token",
	"cat main.ts | rg -o token",
	"cat main.ts | grep -c token",
	"cat main.ts | rg --replace new token",
	"cat main.ts | grep -A2 token",
	"rg -n foo src | grep -n bar",
	"cat main.ts | sed -n 's/foo/bar/p'",
	"cat main.ts | sed -n 1p other.py",
	"cat main.ts | tail -c 20",
	"cat main.ts | cut -c2-20 | head",
	"cat main.ts | cut -c1-8,10-20",
	"cat main.ts | cut -b1-20",
	"cat main.ts | cut -d: -f1",
	"cat main.ts | cut -c1-20 other.py",
	"cat main.ts | cat |& tail",
	"cat main.ts | head other.ts",
	"cat main.ts | head -c 5",
	"cat main.ts | head -n $N",
	"cat main.ts | head -5 > out",
	"cat main.ts | head -5\n",
	"cat main.ts && cat b.ts | head",
	"cat main.ts > out.py",
	"cat a.ts 2>/dev/null >out | head",
	"cat a.ts '2>/dev/null' | head",
	"cat a.ts 12>/dev/null",
	"cat a.ts\\ 2>/dev/null",
	"cat a.ts 2>/dev/null-similar",
	"cat < main.ts",
	"rm main.ts",
	"tail -f main.ts",
	"head -n nope main.ts",
	"sed -i -n '1p' main.ts",
	"sed -n 's/x/y/p' main.ts",
	"sed -n '/match/p; s/x/y/p' app.ts",
	"cat app.ts | sed -n -e 1p -e 'a notice'",
	"sed -n 1p -e 2p app.ts",
	"sed -nf program.ts main.ts",
	"grep main.ts",
	"grep -e main.ts",
	"rg --max-count main.ts other.py",
	"grep -n pattern",
	"grep -n pattern a.ts -",
	"rg -n foo *.ts | head",
	'rg -n "$(pattern)" src | head',
	"grep -n foo main.ts | sort | uniq -c | sort -rn | head",
	"grep -C2 foo main.ts",
	"rg -nN --context=2 foo main.ts",
	"grep -nCinvalid foo main.ts",
	"rg -nA -1 foo main.ts",
	"rg --line-number foo main.ts --before-context",
	"grep -n -A1 --group-separator=x foo main.ts",
	"grep -lc foo main.ts",
	"grep -lZ foo main.ts",
	"rg --files-with-matches --null foo",
	"cat main.ts | grep -l foo",
	"wc -lw",
	"du --null -h src",
	"cat data.json | jq -r .",
	"grep -n foo main.ts --count",
	"grep -nh foo main.ts other.ts",
	"grep -nrh foo src",
	"rg -n --no-filename foo a.ts b.ts",
	"rg -n --no-filename --with-filename foo main.rs",
	"rg -n --no-filename foo src",
	"rg -n --column foo src",
	"rg -n -r replacement foo main.ts",
	"rg -n -o foo main.ts | head",
	"rg --files --null src",
	"rg --files --type-list",
	"ls -C src",
	"ls -i src",
	"ls -1 | cut -c1-10",
	"find . -printf '%f:%s\\n'",
	"find . -exec echo x.ts ';'",
	"find . -print0",
	"find needle input.ts",
	"rg -n --glob",
	"rg -n --color=always foo main.ts",
	"rg -n foo main.ts --no-line-number --with-filename",
	"rg -nN foo a.ts b.ts",
	"rg -o foo main.ts",
	"rg --json foo main.ts",
	"rg foo one.ts two.ts",
	// rg searches a directory operand too; without paths its rows cannot show that it did.
	"rg --no-filename -e foo -- app.ts",
	"rg -n --no-line-number --no-filename foo main.rs",
	"rg -nHI foo main.rs",
	"rg -n --before-context 0 -I -e foo -- a.rs",
	"rg foo main.ts | grep -n bar",
])("does not guess for %p", command => {
	expect(bashOutputFormat(command)).toBeUndefined();
});
