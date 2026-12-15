import { describe, expect, test } from "bun:test";
import {
	CLEANSE_PARSER_KINDS,
	type CleanseParserKind,
	CleanseStreamParser,
	parseCleanseDiagnostics,
} from "@oh-my-pi/pi-coding-agent/cleanse/parsers";
import { diagnosticKey } from "@oh-my-pi/pi-coding-agent/cleanse/checkers";
import type { CleanseDiagnostic } from "@oh-my-pi/pi-coding-agent/cleanse/types";

interface ParserFixture {
	kind: CleanseParserKind;
	stdout: string;
	stderr: string;
	expected: CleanseDiagnostic[];
}

/** An expected diagnostic located by `file[:line[:column[-endLine:endColumn]]]` (`""` for none). */
function d(
	location: string,
	severity: CleanseDiagnostic["severity"],
	message: string,
	extra: Partial<CleanseDiagnostic> = {},
): CleanseDiagnostic {
	const [, file, line, column, endLine, endColumn] = /^([^:]*)(?::(\d+))?(?::(\d+))?(?:-(\d+):(\d+))?$/.exec(
		location,
	)!;
	const diagnostic: CleanseDiagnostic = { checker: "checker", severity, message, ...extra };
	if (file) diagnostic.file = file;
	if (line) diagnostic.line = Number(line);
	if (column) diagnostic.column = Number(column);
	if (endLine) diagnostic.endLine = Number(endLine);
	if (endColumn) diagnostic.endColumn = Number(endColumn);
	return diagnostic;
}

function fixture(
	kind: CleanseParserKind,
	stdout: string,
	stderr: string,
	...expected: CleanseDiagnostic[]
): ParserFixture {
	return { kind, stdout, stderr, expected };
}

// Golden outputs pinned from the per-tool parsers; every parser kind has at least one case.
const FIXTURES: ParserFixture[] = [
	fixture(
		"rust",
		'{"reason":"compiler-artifact","target":{"name":"x"}}\n{"reason":"compiler-message","message":{"message":"mismatched types","level":"error","code":{"code":"E0308"},"spans":[{"file_name":"src/other.rs","is_primary":false,"line_start":1,"column_start":1,"line_end":1,"column_end":2},{"file_name":"src/main.rs","is_primary":true,"line_start":4,"column_start":9,"line_end":4,"column_end":14,"suggested_replacement":"1u32"}]}}\n{"reason":"compiler-message","message":{"message":"unused import","level":"warning","code":null,"spans":[]}}\n{"reason":"compiler-message","message":{"message":"aborting","level":"note","spans":[]}}\n{"reason":"build-finished","success":false}\n',
		"   Compiling demo v0.1.0\n",
		d("src/main.rs:4:9-4:14", "error", "mismatched types", { code: "E0308", suggestion: "1u32" }),
		d("", "warning", "unused import"),
	),
	fixture(
		"rust-test",
		'{"reason":"compiler-message","message":{"message":"unused variable: `x`","level":"warning","code":{"code":"unused_variables"},"spans":[{"file_name":"src/lib.rs","is_primary":true,"line_start":2,"column_start":9,"line_end":2,"column_end":10}]}}\n',
		"running 2 tests\nthread 'tests::adds' panicked at src/lib.rs:10:5:\nassertion `left == right` failed\nthread 'tests::subs' panicked at /outside/lib.rs:3:1:\n",
		d("src/lib.rs:2:9-2:10", "warning", "unused variable: `x`", { code: "unused_variables" }),
		d("src/lib.rs:10:5", "error", "test tests::adds panicked", { code: "test-failure" }),
	),
	fixture(
		"go",
		"",
		'# example.com/pkg\n{\n  "example.com/pkg": {\n    "printf": [\n      {\n        "posn": "/repo/main.go:7:2",\n        "message": "fmt.Printf format %d has arg x of wrong type"\n      }\n    ],\n    "unusedresult": [\n      {\n        "posn": "main.go(9,3)",\n        "message": "result of fmt.Sprintf call not used",\n        "category": "unusedresult"\n      }\n    ]\n  }\n}\n',
		d("main.go:7:2", "warning", "fmt.Printf format %d has arg x of wrong type", { code: "printf" }),
		d("main.go:9:3", "warning", "result of fmt.Sprintf call not used", { code: "unusedresult" }),
	),
	fixture(
		"go",
		"",
		"# example.com/pkg\n./main.go:3:2: error: undefined: foo\n",
		d("main.go:3:2", "error", "undefined: foo"),
	),
	fixture(
		"go-test",
		'{"Action":"run","Test":"TestAdd"}\n{"Action":"output","Test":"TestAdd","Output":"    add_test.go:12: expected 1, got 2\\n"}\n{"Action":"output","Test":"TestAdd","Output":"    ./pkg/add_test.go:20:3: boom\\n"}\n{"Action":"fail","Test":"TestAdd"}\n{"Action":"pass","Test":"TestSub"}\n',
		"",
		d("add_test.go:12", "error", "expected 1, got 2", { code: "test-failure" }),
		d("pkg/add_test.go:20:3", "error", "boom", { code: "test-failure" }),
		d("", "error", "test TestAdd failed", { code: "test-failure" }),
	),
	fixture("go-test", "", "main.go:4:1: error: syntax error\n", d("main.go:4:1", "error", "syntax error")),
	fixture(
		"staticcheck",
		'{"code":"S1002","severity":"error","location":{"file":"/repo/main.go","line":5,"column":7},"end":{"line":5,"column":20},"message":"should omit comparison to bool constant"}\n{"code":"U1000","location":{"file":"util.go","line":2,"column":6},"end":{"line":0,"column":0},"message":"func unused is unused"}\n',
		"",
		d("main.go:5:7-5:20", "error", "should omit comparison to bool constant", { code: "S1002" }),
		d("util.go:2:6", "warning", "func unused is unused", { code: "U1000" }),
	),
	fixture(
		"golangci",
		'main.go:10:2: ineffectual assignment to err (ineffassign)\n  util.go:3:1: exported function Foo should have comment or be unexported (revive)  \nlevel=warning msg="deprecated"\n',
		"",
		d("main.go:10:2", "warning", "ineffectual assignment to err", { code: "ineffassign" }),
		d("util.go:3:1", "warning", "exported function Foo should have comment or be unexported", { code: "revive" }),
	),
	fixture(
		"ruff",
		'[\n  {\n    "code": "F401",\n    "filename": "/repo/src/app.py",\n    "message": "`os` imported but unused",\n    "location": {\n      "row": 1,\n      "column": 8\n    },\n    "end_location": {\n      "row": 1,\n      "column": 10\n    },\n    "fix": {\n      "message": "Remove unused import: `os`",\n      "applicability": "safe"\n    }\n  },\n  {\n    "code": "E501",\n    "filename": "src/app.py",\n    "message": "Line too long (120 > 88)",\n    "location": {\n      "row": 3,\n      "column": 89\n    },\n    "end_location": {\n      "row": 3,\n      "column": 120\n    },\n    "fix": null\n  }\n]\n',
		"",
		d("src/app.py:1:8-1:10", "warning", "`os` imported but unused", {
			code: "F401",
			suggestion: "Remove unused import: `os`",
		}),
		d("src/app.py:3:89-3:120", "warning", "Line too long (120 > 88)", { code: "E501" }),
	),
	fixture(
		"pyright",
		'{\n  "version": "1.1.400",\n  "generalDiagnostics": [\n    {\n      "file": "/repo/src/app.py",\n      "severity": "error",\n      "message": "Import \\"foo\\" could not be resolved",\n      "range": {\n        "start": {\n          "line": 0,\n          "character": 7\n        },\n        "end": {\n          "line": 0,\n          "character": 10\n        }\n      },\n      "rule": "reportMissingImports"\n    },\n    {\n      "file": "/repo/src/app.py",\n      "severity": "information",\n      "message": "Code is unreachable",\n      "range": {\n        "start": {\n          "line": 4,\n          "character": 0\n        },\n        "end": {\n          "line": 4,\n          "character": 8\n        }\n      }\n    }\n  ],\n  "summary": {\n    "errorCount": 1\n  }\n}\n',
		"",
		d("src/app.py:1:8-1:11", "error", 'Import "foo" could not be resolved', { code: "reportMissingImports" }),
		d("src/app.py:5:1-5:9", "info", "Code is unreachable"),
	),
	fixture(
		"mypy",
		"src/app.py:3: error: Incompatible types in assignment  [assignment]\nsrc/app.py:4:5: note: See https://mypy.rtfd.io\nFound 1 error in 1 file (checked 2 source files)\n",
		"",
		d("src/app.py:3", "error", "Incompatible types in assignment [assignment]"),
		d("src/app.py:4:5", "info", "See https://mypy.rtfd.io"),
	),
	fixture(
		"pylint",
		'[\n  {\n    "type": "convention",\n    "module": "app",\n    "obj": "",\n    "line": 1,\n    "column": 0,\n    "endLine": 1,\n    "endColumn": 9,\n    "path": "src/app.py",\n    "symbol": "missing-module-docstring",\n    "message": "Missing module docstring",\n    "message-id": "C0114"\n  },\n  {\n    "type": "error",\n    "module": "app",\n    "obj": "",\n    "line": 3,\n    "column": 4,\n    "endLine": null,\n    "endColumn": null,\n    "path": "src/app.py",\n    "symbol": "",\n    "message": "Undefined variable \'x\'",\n    "message-id": "E0602"\n  }\n]\n',
		"",
		d("src/app.py:1:1-1:10", "warning", "Missing module docstring", { code: "missing-module-docstring" }),
		d("src/app.py:3:5", "error", "Undefined variable 'x'", { code: "E0602" }),
	),
	fixture(
		"flake8",
		"src/app.py:1:1: F401 'os' imported but unused\nsrc/app.py:2:80: W291 trailing whitespace\nsrc/app.py:5:1: E999 SyntaxError: invalid syntax\n",
		"",
		d("src/app.py:1:1", "error", "'os' imported but unused", { code: "F401" }),
		d("src/app.py:2:80", "warning", "trailing whitespace", { code: "W291" }),
		d("src/app.py:5:1", "error", "SyntaxError: invalid syntax", { code: "E999" }),
	),
	fixture(
		"ty",
		"src/main.py:1:8: error[unresolved-import] Cannot resolve imported module `foo`\nsrc/main.py:3:1: warning[possibly-unbound] Name `y` may be unbound\nFound 2 diagnostics\n",
		"",
		d("src/main.py:1:8", "error", "Cannot resolve imported module `foo`", { code: "unresolved-import" }),
		d("src/main.py:3:1", "warning", "Name `y` may be unbound", { code: "possibly-unbound" }),
	),
	fixture(
		"eslint",
		'[{"filePath":"/repo/src/index.ts","messages":[{"ruleId":"no-unused-vars","severity":2,"message":"\'x\' is defined but never used.","line":1,"column":7,"endLine":1,"endColumn":8},{"ruleId":"semi","severity":1,"message":"Missing semicolon.","line":2,"column":10,"fix":{"range":[1,2],"text":";"}},{"ruleId":null,"severity":2,"message":"Parsing error: Unexpected token","line":9,"column":1,"fatal":true}]},{"filePath":"/repo/src/clean.ts","messages":[]}]',
		"",
		d("src/index.ts:1:7-1:8", "error", "'x' is defined but never used.", { code: "no-unused-vars" }),
		d("src/index.ts:2:10", "warning", "Missing semicolon.", { code: "semi", suggestion: "automatic fix available" }),
		d("src/index.ts:9:1", "error", "Parsing error: Unexpected token"),
	),
	fixture(
		"eslint",
		'\u001b[33mwarning\u001b[0m: config [legacy] deprecated\n[{"filePath":"src/x.ts","messages":[{"ruleId":"eqeqeq","severity":2,"message":"Expected \'===\' and instead saw \'==\'.","line":1,"column":3}]}]\n{broken json}\n',
		"",
		d("src/x.ts:1:3", "error", "Expected '===' and instead saw '=='.", { code: "eqeqeq" }),
	),
	fixture(
		"biome",
		'{"summary":{"errors":1},"diagnostics":[{"category":"lint/suspicious/noDoubleEquals","severity":"error","description":"Use === instead of ==","message":"ignored","location":{"path":{"file":"src/a.ts"},"span":[1,2]}},{"category":"format","severity":"warning","message":"File content differs from formatting output","location":{"path":"src/b.ts"}},{"category":"internalError/io","severity":"information","title":"No files were processed","location":{}}]}',
		"",
		d("src/a.ts", "error", "Use === instead of ==", { code: "lint/suspicious/noDoubleEquals" }),
		d("src/b.ts", "warning", "File content differs from formatting output", { code: "format" }),
		d("", "info", "No files were processed", { code: "internalError/io" }),
	),
	fixture(
		"oxlint",
		"src/index.ts:4:10: Variable 'x' is declared but never used. [Warning/no-unused-vars]\nsrc/index.ts:7:1: Unexpected debugger statement [error/eslint(no-debugger)]\nFound 1 warning and 1 error.\n",
		"",
		d("src/index.ts:4:10", "warning", "Variable 'x' is declared but never used.", { code: "no-unused-vars" }),
		d("src/index.ts:7:1", "error", "Unexpected debugger statement", { code: "eslint(no-debugger)" }),
	),
	fixture(
		"deno-lint",
		'{"diagnostics":[{"filename":"file:///repo/src/mod.ts","range":{"start":{"line":3,"col":6},"end":{"line":3,"col":9}},"message":"`foo` is never used","code":"no-unused-vars","hint":"If this is intentional, prefix it with an underscore"}],"errors":[{"file_path":"/repo/src/broken.ts","message":"Expected \';\', got \'x\'"}]}',
		"",
		d("src/mod.ts:3:7-3:10", "warning", "`foo` is never used", {
			code: "no-unused-vars",
			suggestion: "If this is intentional, prefix it with an underscore",
		}),
		d("src/broken.ts", "error", "Expected ';', got 'x'"),
	),
	fixture(
		"stylelint",
		'[{"source":"/repo/styles/site.css","warnings":[{"line":3,"column":5,"endLine":3,"endColumn":12,"rule":"color-no-invalid-hex","severity":"error","text":"Unexpected invalid hex color \\"#ab\\" (color-no-invalid-hex)"},{"line":9,"column":1,"rule":"block-no-empty","severity":"warning","text":"Unexpected empty block"}]},{"warnings":[{"line":1,"column":1,"rule":"x","severity":"error","text":"orphan without source"}]}]',
		"",
		d("styles/site.css:3:5-3:12", "error", 'Unexpected invalid hex color "#ab" (color-no-invalid-hex)', {
			code: "color-no-invalid-hex",
		}),
		d("styles/site.css:9:1", "warning", "Unexpected empty block", { code: "block-no-empty" }),
	),
	fixture(
		"rubocop",
		'{"metadata":{},"files":[{"path":"app/models/user.rb","offenses":[{"severity":"convention","message":"Style/StringLiterals: Prefer single-quoted strings.","cop_name":"Style/StringLiterals","corrected":true,"location":{"start_line":2,"start_column":7,"last_line":2,"last_column":15}},{"severity":"fatal","message":"unexpected token","cop_name":"Lint/Syntax","corrected":false,"location":{"start_line":5,"start_column":1,"last_line":5,"last_column":1}}]}]}',
		"",
		d("app/models/user.rb:2:7-2:15", "warning", "Style/StringLiterals: Prefer single-quoted strings.", {
			code: "Style/StringLiterals",
			suggestion: "automatic correction available",
		}),
		d("app/models/user.rb:5:1-5:1", "error", "unexpected token", { code: "Lint/Syntax" }),
	),
	fixture(
		"phpstan",
		'{"totals":{"errors":1,"file_errors":2},"files":{"/repo/src/Foo.php":{"errors":2,"messages":[{"message":"Call to an undefined method Foo::bar().","line":12,"ignorable":true,"identifier":"method.notFound"},{"message":"Property Foo::$x has no type.","line":4,"ignorable":true}]}},"errors":["Ignored error pattern was not matched",{"not":"a string"}]}',
		"",
		d("src/Foo.php:12", "error", "Call to an undefined method Foo::bar().", { code: "method.notFound" }),
		d("src/Foo.php:4", "error", "Property Foo::$x has no type."),
		d("", "error", "Ignored error pattern was not matched"),
	),
	fixture(
		"psalm",
		'[{"severity":"error","line_from":3,"line_to":3,"type":"UndefinedVariable","message":"Cannot find referenced variable $x","file_name":"src/a.php","column_from":5,"column_to":7,"shortcode":24},{"severity":"info","line_from":8,"line_to":9,"message":"Docblock-defined type mismatch","file_path":"/repo/src/b.php","column_from":1,"column_to":2,"shortcode":120}]',
		"",
		d("src/a.php:3:5-3:7", "error", "Cannot find referenced variable $x", { code: "UndefinedVariable" }),
		d("src/b.php:8:1-9:2", "info", "Docblock-defined type mismatch", { code: "120" }),
	),
	fixture(
		"swiftlint",
		'[{"file":"/repo/Sources/App.swift","line":10,"character":5,"rule_id":"force_cast","severity":"Error","reason":"Force casts should be avoided","type":"Force Cast"},{"file":"/repo/Sources/App.swift","line":12,"character":null,"rule_id":"line_length","severity":"Warning","reason":"Line should be 120 characters or less"}]',
		"",
		d("Sources/App.swift:10:5", "error", "Force casts should be avoided", { code: "force_cast" }),
		d("Sources/App.swift:12", "warning", "Line should be 120 characters or less", { code: "line_length" }),
	),
	fixture(
		"dart",
		"",
		"ERROR|COMPILE_TIME_ERROR|UNDEFINED_IDENTIFIER|/repo/lib/main.dart|3|5|3|Undefined name 'x'.\nINFO|LINT|prefer_const|lib/util.dart|7|1|5|Use 'const' | not 'final'.\nAnalyzing lib...\n",
		d("lib/main.dart:3:5", "error", "Undefined name 'x'.", { code: "UNDEFINED_IDENTIFIER" }),
		d("lib/util.dart:7:1", "info", "Use 'const' | not 'final'.", { code: "prefer_const" }),
	),
	fixture(
		"credo",
		'{"issues":[{"category":"readability","check":"Credo.Check.Readability.ModuleDoc","filename":"lib/app.ex","line_no":1,"column":11,"message":"Modules should have a @moduledoc tag.","priority":1},{"category":"warning","check":"Credo.Check.Warning.IoInspect","filename":"lib/app.ex","line":9,"message":"There should be no calls to IO.inspect/1.","priority":"high"}]}',
		"",
		d("lib/app.ex:1:11", "info", "Modules should have a @moduledoc tag.", {
			code: "Credo.Check.Readability.ModuleDoc",
		}),
		d("lib/app.ex:9", "info", "There should be no calls to IO.inspect/1.", { code: "Credo.Check.Warning.IoInspect" }),
	),
	fixture(
		"shellcheck",
		'[{"file":"scripts/run.sh","line":3,"endLine":3,"column":6,"endColumn":10,"level":"warning","code":2086,"message":"Double quote to prevent globbing and word splitting.","fix":{"replacements":[]}}]',
		"",
		d("scripts/run.sh:3:6-3:10", "warning", "Double quote to prevent globbing and word splitting.", {
			code: "SC2086",
			suggestion: "automatic fix available",
		}),
	),
	fixture(
		"shellcheck",
		'{"comments":[{"file":"scripts/run.sh","line":1,"endLine":1,"column":1,"endColumn":2,"level":"error","code":2148,"message":"Tips depend on target shell.","fix":null}]}',
		"",
		d("scripts/run.sh:1:1-1:2", "error", "Tips depend on target shell.", { code: "SC2148" }),
	),
	fixture(
		"hlint",
		'[{"module":["Main"],"decl":["main"],"severity":"Warning","hint":"Use concatMap","file":"src/Main.hs","startLine":5,"startColumn":8,"endLine":5,"endColumn":30,"from":"concat (map f xs)","to":"concatMap f xs","note":[]},{"severity":"Suggestion","file":"src/Main.hs","startLine":9,"startColumn":1,"endLine":9,"endColumn":4,"from":"x = y","to":null}]',
		"",
		d("src/Main.hs:5:8-5:30", "warning", "Use concatMap", { code: "Use concatMap", suggestion: "concatMap f xs" }),
		d("src/Main.hs:9:1-9:4", "info", "x = y"),
	),
	fixture(
		"terraform",
		'{"format_version":"1.0","valid":false,"error_count":1,"diagnostics":[{"severity":"error","summary":"Unsupported argument","detail":"An argument named \\"foo\\" is not expected here.","range":{"filename":"main.tf","start":{"line":3,"column":3,"byte":20},"end":{"line":3,"column":6,"byte":23}}},{"severity":"warning","summary":"Deprecated attribute"}]}',
		"",
		d("main.tf:3:3-3:6", "error", 'Unsupported argument: An argument named "foo" is not expected here.'),
		d("", "warning", "Deprecated attribute"),
	),
	fixture(
		"tflint",
		'{"issues":[{"rule":{"name":"terraform_unused_declarations","severity":"warning","link":""},"message":"variable \\"x\\" is declared but not used","range":{"filename":"variables.tf","start":{"line":1,"column":1},"end":{"line":1,"column":15}},"callers":[]}],"errors":[{"message":"Failed to load configurations"},{"summary":"no message"}]}',
		"",
		d("variables.tf:1:1-1:15", "warning", 'variable "x" is declared but not used', {
			code: "terraform_unused_declarations",
		}),
		d("", "error", "Failed to load configurations"),
	),
	fixture(
		"actionlint",
		'[{"message":"shellcheck reported issue in this script: SC2086","filepath":".github/workflows/ci.yml","line":10,"column":9,"kind":"shellcheck","snippet":"x","end_column":12}]',
		"",
		d(".github/workflows/ci.yml:10:9", "error", "shellcheck reported issue in this script: SC2086", {
			code: "shellcheck",
		}),
	),
	fixture(
		"generic",
		"src/main.cpp(12,5): error C2065: 'x': undeclared identifier [/repo/build/app.vcxproj]\nsrc/lib.c:4:2: warning: unused variable 'y' [-Wunused-variable]\nsrc/lib.c:9: error: expected ';'\n../outside.c:1:1: error: out of tree\n\n   \nmake: *** [all] Error 1\n",
		"src/lib.c:4:2: warning: unused variable 'y' [-Wunused-variable]\n",
		d("src/main.cpp:12:5", "error", "'x': undeclared identifier", { code: "C2065" }),
		d("src/lib.c:4:2", "warning", "unused variable 'y' [-Wunused-variable]"),
		d("src/lib.c:9", "error", "expected ';'"),
	),
];

const context = { checker: "checker", projectCwd: "/repo", checkerCwd: "/repo" };

describe("cleanse parser fixtures", () => {
	test("cover every parser kind", () => {
		const covered = new Set(FIXTURES.map(fixture => fixture.kind));
		expect(CLEANSE_PARSER_KINDS.filter(kind => !covered.has(kind))).toEqual([]);
	});

	for (const [index, fixture] of FIXTURES.entries()) {
		test(`${fixture.kind} #${index}`, () => {
			const diagnostics = parseCleanseDiagnostics(fixture.kind, {
				...context,
				stdout: fixture.stdout,
				stderr: fixture.stderr,
			});
			expect(diagnostics).toEqual(fixture.expected);
		});
	}
});

/** Cut at the last newline, as partial output was cut before incremental parsing. */
function completeLines(text: string): string {
	const cut = text.lastIndexOf("\n");
	return cut < 0 ? "" : text.slice(0, cut + 1);
}

function chunk(text: string, size: number): string[] {
	const chunks: string[] = [];
	for (let index = 0; index < text.length; index += size) chunks.push(text.slice(index, index + size));
	return chunks;
}

describe("cleanse incremental parsing", () => {
	// Each push must yield exactly what re-parsing the whole completed prefix would have
	// newly yielded, so streamed emission is unchanged by parsing only new output.
	for (const [index, fixture] of FIXTURES.entries()) {
		test(`${fixture.kind} #${index} matches prefix re-parsing`, () => {
			for (const size of [1, 7, 64, Number.MAX_SAFE_INTEGER]) {
				const stdoutChunks = chunk(fixture.stdout, size);
				const stderrChunks = chunk(fixture.stderr, size);
				const parser = new CleanseStreamParser(fixture.kind, context);
				const incremental = new Map<string, CleanseDiagnostic>();
				const reference = new Map<string, CleanseDiagnostic>();
				let stdout = "";
				let stderr = "";
				for (let step = 0; step < Math.max(stdoutChunks.length, stderrChunks.length); step += 1) {
					stdout += stdoutChunks[step] ?? "";
					stderr += stderrChunks[step] ?? "";
					for (const diagnostic of parser.push(stdoutChunks[step] ?? "", stderrChunks[step] ?? "")) {
						incremental.set(diagnosticKey(diagnostic), diagnostic);
					}
					const prefix = parseCleanseDiagnostics(fixture.kind, {
						...context,
						stdout: completeLines(stdout),
						stderr: completeLines(stderr),
					});
					for (const diagnostic of prefix) reference.set(diagnosticKey(diagnostic), diagnostic);
				}
				expect([...incremental.keys()].sort()).toEqual([...reference.keys()].sort());
				expect(new Map([...incremental].sort())).toEqual(new Map([...reference].sort()));
			}
		});
	}

	test("holds a pretty-printed JSON document until it closes", () => {
		const parser = new CleanseStreamParser("ruff", context);
		const record = { code: "F401", filename: "a.py", message: "unused", location: { row: 1, column: 1 } };
		const document = `${JSON.stringify([record], null, 2)}\n`;
		const split = document.indexOf("\n", document.indexOf("location"));
		expect(parser.push(document.slice(0, split + 1), "")).toEqual([]);
		expect(parser.push(document.slice(split + 1), "")).toMatchObject([{ file: "a.py", code: "F401" }]);
	});

	test("streams a plain-text diagnostic that contains a brace without waiting for a closing one", () => {
		const parser = new CleanseStreamParser("go", context);
		const line = "main.go:4:1: error: expected '{'\n";
		const full = parseCleanseDiagnostics("go", { ...context, stdout: "", stderr: line });
		expect(full.length).toBeGreaterThan(0);
		expect(parser.push("", line)).toEqual(full);
	});
});
