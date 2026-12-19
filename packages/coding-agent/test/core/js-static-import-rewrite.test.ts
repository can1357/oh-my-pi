import { describe, expect, it } from "bun:test";

import { parse } from "@babel/parser";
import { rewriteImports, wrapCode } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { indirectEval } from "@oh-my-pi/pi-coding-agent/eval/js/shared/indirect-eval";
import {
	assertValidSandboxedModuleSyntax,
	ensureBunNoMacroSupported,
	stripTypeScriptSyntax,
	transformModuleSourceSpecifiers,
	wrapSandboxedCellCode,
} from "@oh-my-pi/pi-coding-agent/eval/js/shared/rewrite-imports";

// Test fixtures embed user-supplied `import(...)` syntax that the rewriter must
// transform. The strings are split so static-analysis heuristics don't read them
// as real imports in this file.
const IMPORT = "import";
const dyn = (rest: string) => `${IMPORT}${rest}`;

// Dynamic `import(...)` callees are swapped for a shim that prefers the worker-injected
// `__omp_import__` helper but falls back to native dynamic import. The fallback matters:
// puppeteer serializes functions with `Function.prototype.toString()` and re-evaluates
// them inside the browser page, where the helper global does not exist.
const SHIM = '(typeof __omp_import__ === "function" ? __omp_import__ : (s, o) => import(s, o))';
const H = "await __omp_import__";

const REWRITE_CASES: Array<[string, string[], string[], string[]]> = [
	[
		"every static import form",
		[
			`${IMPORT} foo from "bar";`,
			`${IMPORT} { a1, b1 as c1 } from "named";`,
			`${IMPORT} * as ns from "space";`,
			`${IMPORT} d2, * as ns2 from "both";`,
			`${IMPORT} d3, { e3 as f3 } from "mixed";`,
			`${IMPORT} "polyfill";`,
			`${IMPORT} data from "./d.json" with { type: "json" };`,
		],
		[
			`${H}("bar")`,
			`${H}("named")`,
			"b1: c1",
			`const ns = ${H}("space")`,
			`const ns2 = ${H}("both")`,
			"const d2 = ns2.default",
			`${H}("mixed")`,
			"default: d3",
			"e3: f3",
			`${H}("polyfill")`,
			`${H}("./d.json", { with: { type: "json" } })`,
			"const data =",
		],
		[`${IMPORT} foo from "bar"`],
	],
	[
		"dynamic import() calls to the shim",
		[
			`const m = await ${dyn('("./foo.ts")')};`,
			`const j = await ${dyn('("./d.json", { with: { type: "json" } })')};`,
			`Promise.all([${dyn('("./a.ts")')}, ${dyn('("./b.ts")')}]).then(([a, b]) => a.run(b));`,
			`const s = await ${dyn("(spec)")};`,
		],
		[
			`await ${SHIM}("./foo.ts")`,
			`${SHIM}("./d.json", { with: { type: "json" } })`,
			`${SHIM}("./a.ts")`,
			`${SHIM}("./b.ts")`,
			`${SHIM}(spec)`,
		],
		[dyn('("./foo.ts")'), dyn('("./a.ts")')],
	],
	[
		"real imports but not look-alikes in templates, comments, or line-continued strings",
		[
			`${IMPORT} a from "alpha";`,
			"const code = `",
			`${IMPORT} b from "beta";`,
			"export const bar = b + 1;",
			"`;",
			`/*\n${IMPORT} c from "comment";\n*/`,
			`const str = "${IMPORT} d from \\\n'string'";`,
			`${IMPORT} e from "gamma";`,
		],
		[`${H}("alpha")`, `${H}("gamma")`, `${IMPORT} b from "beta";`, `${IMPORT} c from "comment";`],
		[`${H}("beta")`, `${H}("comment")`, `${H}("string")`, "__omp_import__('"],
	],
];

describe("rewriteImports", () => {
	it.each(REWRITE_CASES)("rewrites %s", async (_label, lines, present, absent) => {
		const out = await rewriteImports(lines.join("\n"));
		for (const text of present) expect(out).toContain(text);
		for (const text of absent) expect(out).not.toContain(text);
	});

	it("returns unparseable input unchanged so the VM surfaces the syntax error", async () => {
		const code = `${IMPORT} { foo from broken syntax 'unterminated`;
		expect(await rewriteImports(code)).toBe(code);
	});

	it("does not let a source filename inject executable lines", () => {
		expect(indirectEval("40 + 2", 'cell.js\nthrow new Error("filename executed")')).toBe(42);
	});

	it("routes dynamic import through the helper when present and native import when serialized into a foreign realm", async () => {
		const out = await rewriteImports(`const load = async () => await ${dyn('("node:path")')}; load;`);
		const globals = globalThis as Record<string, unknown>;
		const original = Object.getOwnPropertyDescriptor(globals, "__omp_import__");
		// Worker realm: helper global exists, call must route through it.
		const seen: string[] = [];
		globals.__omp_import__ = async (source: string) => {
			seen.push(source);
			return { stubbed: true };
		};
		try {
			const load = indirectEval(out) as () => Promise<{ stubbed?: boolean }>;
			expect((await load()).stubbed).toBe(true);
			expect(seen).toEqual(["node:path"]);
			// Page realm: puppeteer ships `load.toString()` to a realm without the helper —
			// the shim must fall back to native dynamic import instead of throwing.
			const serialized = indirectEval(`(${load.toString()})`) as () => Promise<{ join: unknown }>;
			delete globals.__omp_import__;
			expect(typeof (await serialized()).join).toBe("function");
		} finally {
			delete globals.__omp_import__;
			if (original) Object.defineProperty(globals, "__omp_import__", original);
		}
	});

	it.each([
		["trailing empty statements", "await Promise.resolve(1);;", "__omp_set_final_expr__((await Promise.resolve(1)))"],
		[
			"type-only imports and top-level return",
			`${IMPORT} type { Thing } from "./types";\nreturn 42;`,
			"__omp_set_final_expr__(42)",
		],
	])("wrapCode captures the final expression despite %s", async (_label, code, expected) => {
		const wrapped = await wrapCode(code);
		expect(wrapped.finalExpressionReturned).toBe(true);
		expect(wrapped.source).toContain(expected);
		expect(wrapped.source).not.toContain(`${IMPORT} type`);
	});
});

type AstNode = { type: string; [key: string]: unknown };

/** Every node of `type` under `root`, so assertions read the emitted code's structure rather than its text. */
function nodesOfType(root: unknown, type: string): AstNode[] {
	const found: AstNode[] = [];
	const visit = (value: unknown): void => {
		if (typeof value !== "object" || value === null) return;
		if (Array.isArray(value)) {
			for (const item of value) visit(item);
			return;
		}
		// Babel nodes are plain objects keyed by field name; only fields whose presence is checked are read.
		const node = value as AstNode;
		if (node.type === type) found.push(node);
		for (const [key, child] of Object.entries(node)) {
			if (key !== "loc" && key !== "extra") visit(child);
		}
	};
	visit(root);
	return found;
}

/** The string `value` of a literal node, or `undefined` when `node` is not one. */
function literalValue(node: unknown): string | undefined {
	if (typeof node !== "object" || node === null || !("value" in node)) return undefined;
	return typeof node.value === "string" ? node.value : undefined;
}

const SANDBOX_CELL_CASES: Array<[string, string, boolean, string[], string[]]> = [
	[
		"JavaScript",
		"const answer = 40 + 2;\nanswer",
		false,
		["var answer = 40 + 2;", "__omp_set_final_expr__((answer))"],
		[],
	],
	[
		"TypeScript",
		`${IMPORT} { join } from "node:path";\nconst base: string = "a";\njoin(base, "b")`,
		true,
		['await import("node:path")'],
		[": string", "__omp_import__"],
	],
];

describe("wrapSandboxedCellCode", () => {
	it("fails closed on a recovered parse error instead of skipping import validation", async () => {
		// `with` is a recovered (not thrown) Babel error in module mode; it alone must reject the cell.
		await expect(wrapSandboxedCellCode("with (o) {}")).rejects.toBeInstanceOf(SyntaxError);
	});

	it("rejects dynamic import options other than json on otherwise valid syntax", async () => {
		const cell = `${dyn('("x", { with: { type: "css" } })')}.then(() => 1)`;
		await expect(wrapSandboxedCellCode(cell)).rejects.toThrow(/Dynamic import\(\) options/);
	});

	it("reports a TSX syntax error on its own line instead of misdiagnosing earlier valid JSX", async () => {
		const error = await assertValidSandboxedModuleSyntax("const view = <Box />;\nconst broken = ;", {
			jsx: true,
		}).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(SyntaxError);
		expect((error as SyntaxError).message).toContain("(line 2,");
	});

	it.each(SANDBOX_CELL_CASES)(
		"emits a %s cell as script code that imports natively",
		async (_label, cell, asyncWrapped, present, absent) => {
			const wrapped = await wrapSandboxedCellCode(cell);
			expect(wrapped.asyncWrapped).toBe(asyncWrapped);
			expect(wrapped.finalExpressionReturned).toBe(true);
			for (const text of present) expect(wrapped.source).toContain(text);
			for (const text of absent) expect(wrapped.source).not.toContain(text);
		},
	);

	it.each([
		["sandboxed", wrapSandboxedCellCode, 'await import("./a.json", { with: { type: "json" } })'],
		["standard", wrapCode, `${H}("./a.json", { with: { type: "json" } })`],
	])(
		"keeps the JSON attribute of a static import that TypeScript stripping drops (%s cell)",
		async (_mode, wrap, call) => {
			const wrapped = await wrap(
				`${IMPORT} data from "./a.json" with { type: "json" };\nconst n: number = 1;\ndata`,
			);
			expect(wrapped.source).toContain(call);
		},
	);

	it.each([
		["sandboxed", wrapSandboxedCellCode, "await import"],
		["standard", wrapCode, "await __omp_import__"],
	])(
		"restores a stripped JSON attribute only on the import that declared it (%s cell)",
		async (_mode, wrap, callee) => {
			const wrapped = await wrap(
				`${IMPORT} first from "./document.json" with { type: "json" };\n` +
					`${IMPORT} second from "./document.json";\nconst n: number = 1;\n[first, second]`,
			);
			expect(wrapped.source).toContain(
				`this["first"] = ((${callee}("./document.json", { with: { type: "json" } })).default);`,
			);
			expect(wrapped.source).toContain(`this["second"] = ((${callee}("./document.json")).default);`);
		},
	);

	it("accepts a dynamic import carrying the JSON `with` attribute", async () => {
		const wrapped = await wrapSandboxedCellCode(
			`const m = await ${dyn('("./a.json", { with: { type: "json" } })')};\nm`,
		);
		expect(wrapped.source).toContain('await import("./a.json", { with: { type: "json" } })');
	});

	it.each([
		["a macro: static import", `${IMPORT} { cwd } from "macro:node:process";\ncwd()`, /"macro:" imports/],
		["a macro: dynamic import", `${dyn('("macro:node:process")')}.then(() => 1)`, /"macro:" imports/],
		[
			"a macro import attribute",
			`${IMPORT} x from "./m.js" with { type: "macro" };\nx`,
			/Import attribute "type: macro"/,
		],
		[
			"the legacy assert spelling of the JSON import option",
			`${dyn('("./a.json", { assert: { type: "json" } })')}.then(() => 1)`,
			/Dynamic import\(\) options/,
		],
	])("rejects %s", async (_label, cell, message) => {
		await expect(wrapSandboxedCellCode(cell)).rejects.toThrow(message);
	});

	it("rejects an import hidden by Annex B comment syntax that only the script grammar reads", async () => {
		// Module parsing reads `<!--y; \`` as operators plus the start of a template, so the import() on the next line
		// looks like template text. The engine compiles a script, where `<!--` opens a line comment and that import() runs.
		const cell = `let y = 1; let x = 0; x <!--y; \`\n${dyn("('node:fs', { with: { type: 'text' } })")} <!-- \`\nx`;
		await expect(wrapSandboxedCellCode(cell)).rejects.toThrow(/Dynamic import\(\) options/);
	});
});

describe("string-literal import names", () => {
	const quotedNameCell = `${IMPORT} { "foo-bar" as x } from "./a.json" with { type: "json" };`;

	it("destructures a quoted ES2022 export name under its own key", async () => {
		expect(await rewriteImports(quotedNameCell, { callee: "native", rewriteDynamic: false })).toBe(
			'const { "foo-bar": x } = await import("./a.json", { with: { type: "json" } });',
		);
		expect((await wrapSandboxedCellCode(`${quotedNameCell}\nx`)).source).toContain('"foo-bar": x');
	});

	it("keeps a name that looks like code as a property key, so it cannot add an import() call", async () => {
		const name = `a } = await ${dyn("('evil', { with: { type: 'css' } })")}; const { b`;
		const wrapped = await wrapSandboxedCellCode(
			`${IMPORT} { "${name}" as c } from "./m.json" with { type: "json" };\nc`,
		);
		const script = parse(wrapped.source, { sourceType: "script" });
		const imported = nodesOfType(script, "ImportExpression").map(node => literalValue(node.source));
		expect(imported).toEqual(["./m.json"]);
		const keys = nodesOfType(script, "ObjectProperty").map(node => literalValue(node.key));
		expect(keys).toContain(name);
	});
});

describe("assertValidSandboxedModuleSyntax exports", () => {
	it.each([
		["export { a } from", 'if (true) { export { a } from "evil"; }'],
		["export * from", 'if (true) { export * from "evil"; }'],
		["export default", "if (true) { export default 1; }"],
	])("rejects a nested %s even when module exports are allowed", async (_label, code) => {
		await expect(assertValidSandboxedModuleSyntax(code, { allowExports: true })).rejects.toThrow(/Nested export/);
	});

	it("still accepts top-level exports and TypeScript namespace members when module exports are allowed", async () => {
		const ast = await assertValidSandboxedModuleSyntax(
			"export const a = 1;\nnamespace N { export const b = 2; }\nexport default N;",
			{ allowExports: true },
		);
		expect(ast.program.body.map(node => node.type)).toEqual([
			"ExportNamedDeclaration",
			"TSModuleDeclaration",
			"ExportDefaultDeclaration",
		]);
	});
});

describe("transformModuleSourceSpecifiers", () => {
	const resolve = (specifiers: string[]) =>
		new Map(specifiers.map((specifier): [string, string] => [specifier, `/abs/${specifier.slice(2)}.ts`]));
	const tsx = `${IMPORT} { Box } from "./box";\nexport const view = <Box />;`;

	it("rewrites the specifiers of TSX source when JSX parsing is enabled", async () => {
		expect(await transformModuleSourceSpecifiers(tsx, resolve, { jsx: true })).toBe(
			`${IMPORT} { Box } from "/abs/box.ts";\nexport const view = <Box />;`,
		);
	});

	it("throws on source that does not parse instead of returning its specifiers unresolved", async () => {
		await expect(transformModuleSourceSpecifiers(tsx, resolve)).rejects.toBeInstanceOf(SyntaxError);
	});

	it("throws on a recovered parse error instead of resolving the specifiers around it", async () => {
		let resolved = false;
		const spy = (specifiers: string[]) => {
			resolved = true;
			return resolve(specifiers);
		};
		await expect(transformModuleSourceSpecifiers(`${IMPORT} "./a"; break;`, spy)).rejects.toBeInstanceOf(SyntaxError);
		expect(resolved).toBe(false);
	});
});

describe("ensureBunNoMacroSupported", () => {
	it.each(["ts", "tsx"] as const)("lets the %s loader refuse a macro import instead of running it", loader => {
		ensureBunNoMacroSupported();
		const cell = 'import { cwd } from "macro:node:process";\nexport const x: number = cwd();';
		expect(() => stripTypeScriptSyntax(cell, { force: true, loader, noMacros: true })).toThrow(
			/macros are not supported/,
		);
	});
});

// Cross-cell persistence: cells run through indirect eval, so bindings survive only if
// they land on globalThis. Cells with top-level `await` run inside an async IIFE, where
// declarations are function-scoped — wrapCode must publish them back to the global object
// or the next cell sees ReferenceError.
describe("wrapCode cross-cell persistence", () => {
	/** Runs `code` as an async-wrapped cell, then `check`, deleting `globals` afterwards. */
	async function runAsyncCell(code: string, globals: string[], check: () => unknown) {
		const wrapped = await wrapCode(`await Promise.resolve();\n${code}`);
		expect(wrapped.asyncWrapped).toBe(true);
		try {
			await indirectEval(wrapped.source);
			await check();
		} finally {
			for (const name of globals) Reflect.deleteProperty(globalThis, name);
		}
	}

	it("publishes function declarations, consts, and vars with closures bound to the retained globals", () =>
		runAsyncCell(
			`async function ompFn(n) { return (await Promise.resolve(n)) + 1; }
const ompTotal = await ompFn(41);
var ompClosureTotal = 42;
function ompClosureAnswer() { return ompClosureTotal; }`,
			["ompFn", "ompTotal", "ompClosureAnswer", "ompClosureTotal"],
			async () => {
				expect(await indirectEval("ompFn(1)")).toBe(2);
				expect(indirectEval("[ompTotal, ompClosureAnswer()]")).toEqual([42, 42]);
				indirectEval("ompClosureTotal += 1;");
				expect(indirectEval("[ompClosureTotal, ompClosureAnswer()]")).toEqual([43, 43]);
			},
		));

	it("retains nested var bindings without exposing block lexicals, function locals, or catch parameters", () =>
		runAsyncCell(
			`if (true) { var ompBranchVar = 47; let ompBlockLet = 12; }
if (false) { var ompSkippedVar = 1; }
function nested() { var ompLocalVar = 9; return ompLocalVar; }
function readBranch() { return ompBranchVar; }
if (nested() !== 9) throw new Error("function local was lost");
for (var ompLoopIndex = 0; ompLoopIndex < 2; ompLoopIndex++) {}
for (var ompLoopItem of [3, 5]) {}
for (var ompLoopKey in { a: 1 }) {}
try { throw 0; } catch (ompCaught) { var ompCaught = 1; var ompAfterCatch = ompCaught + 1; }`,
			"ompBranchVar ompSkippedVar nested readBranch ompLoopIndex ompLoopItem ompLoopKey ompCaught ompAfterCatch".split(
				" ",
			),
			() => {
				const retained = "[ompBranchVar, ompLoopIndex, ompLoopItem, ompLoopKey, ompAfterCatch]";
				expect(indirectEval(retained)).toEqual([47, 2, 5, "a", 2]);
				const hidden = "[typeof ompSkippedVar, typeof ompBlockLet, typeof ompLocalVar, typeof ompCaught]";
				expect(indirectEval(hidden)).toEqual(Array(4).fill("undefined"));
				// Hoisted-but-unassigned vars still exist on the global object.
				expect([Reflect.has(globalThis, "ompSkippedVar"), Reflect.has(globalThis, "ompCaught")]).toEqual([
					true,
					true,
				]);
				indirectEval("ompBranchVar = 48");
				expect(indirectEval("readBranch()")).toBe(48);
			},
		));
});
