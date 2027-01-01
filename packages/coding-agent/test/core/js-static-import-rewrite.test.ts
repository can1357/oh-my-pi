import { describe, expect, it } from "bun:test";

import { rewriteImports, wrapCode } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { indirectEval } from "@oh-my-pi/pi-coding-agent/eval/js/shared/indirect-eval";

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

	it("persists bindings from strict sync cells while preserving strict mode", async () => {
		const globals = [
			"ompStrictConst",
			"ompStrictLet",
			"ompStrictVar",
			"ompStrictFn",
			"ompStrictClass",
			"ompStrictNested",
		];
		const wrapped = await wrapCode(
			`"use strict";
const ompStrictConst = 7;
let ompStrictLet = 10;
var ompStrictVar = 3;
function ompStrictFn() { return this; }
class ompStrictClass { value() { return ompStrictConst; } }
if (true) { var ompStrictNested = 5; }`,
		);
		expect(wrapped.asyncWrapped).toBe(false);
		try {
			indirectEval(wrapped.source);
			expect(indirectEval("ompStrictConst + 1")).toBe(8);
			expect(indirectEval("[ompStrictLet, ompStrictVar, ompStrictNested, new ompStrictClass().value()]")).toEqual([
				10, 3, 5, 7,
			]);
			expect(indirectEval("ompStrictFn()")).toBeUndefined();
		} finally {
			for (const name of globals) Reflect.deleteProperty(globalThis, name);
		}
	});

	it("keeps strict mode active in async-wrapped cells with top-level declarations", async () => {
		const wrapped = await wrapCode(
			`"use strict";
await Promise.resolve();
const ompAsyncStrict = 7;
const ompAsyncStrictThis = (function () { return this; })();`,
		);
		expect(wrapped.asyncWrapped).toBe(true);
		try {
			await indirectEval(wrapped.source);
			expect(indirectEval("ompAsyncStrict + 1")).toBe(8);
			expect(indirectEval("ompAsyncStrictThis")).toBeUndefined();
		} finally {
			Reflect.deleteProperty(globalThis, "ompAsyncStrict");
			Reflect.deleteProperty(globalThis, "ompAsyncStrictThis");
		}
	});

	it("does not return pending promise initializers, keeps function names, rejects invalid strict declarations, and preserves statement boundaries without semicolons", async () => {
		const globals = [
			"ompGate",
			"ompJob",
			"ompAdd",
			"ompArrowAdd",
			"ompUnpacked",
			"ompCount",
			"ompCondCount",
			"ompBumpCount",
		];
		try {
			// Pending promise initializer completes with undefined rather than awaiting the promise.
			const promiseCell = await wrapCode(
				`"use strict"; const ompGate = Promise.withResolvers(); const ompJob = ompGate.promise;`,
			);
			expect(indirectEval(promiseCell.source)).toBeUndefined();
			indirectEval("ompGate.resolve(42);");
			expect(await indirectEval("ompJob")).toBe(42);

			// Function and arrow declarations preserve their inferred names.
			const fnCell = await wrapCode(`"use strict"; function ompAdd() { return 2; } const ompArrowAdd = () => 3;`);
			indirectEval(fnCell.source);
			expect(indirectEval("[ompAdd.name, ompArrowAdd.name, ompAdd(), ompArrowAdd()]")).toEqual([
				"ompAdd",
				"ompArrowAdd",
				2,
				3,
			]);

			// Invalid strict declaration named eval is rejected instead of overwriting globalThis.eval.
			const badEvalCell = await wrapCode(`"use strict"; function eval() { return 42; }`);
			expect(() => indirectEval(badEvalCell.source)).toThrow(SyntaxError);
			expect(indirectEval("1 + 1")).toBe(2);

			// Semicolon-free destructuring and standalone updates stay separate statements after calls,
			// while single-statement if bodies are not split by a leading semicolon.
			const asiCell = await wrapCode(`"use strict"
Boolean(1)
const [ompUnpacked] = [2]
let ompCount = 0
Boolean(1)
ompCount++
function ompBumpCount() {
Boolean(1)
ompCount++
}
ompBumpCount()
let ompCondCount = 0
if (false) ompCondCount++`);
			expect(() => indirectEval(asiCell.source)).not.toThrow();
			expect(indirectEval("[ompUnpacked, ompCount, ompCondCount]")).toEqual([2, 2, 0]);
		} finally {
			for (const name of globals) Reflect.deleteProperty(globalThis, name);
		}
	});

	it("publishes vars in loop bodies with initializers while keeping loop header vars", async () => {
		const globals = ["ompLoopBodyVar", "ompLoopHeadVar", "ompLoopInit"];
		try {
			const wrapped = await wrapCode(
				`"use strict"; for (const n of [7]) var ompLoopBodyVar = n;
for (var ompLoopHeadVar of [4, 9]) {}
for (var ompLoopInit = 0; ompLoopInit < 2; ompLoopInit++) {}`,
			);
			indirectEval(wrapped.source);
			expect(indirectEval("[ompLoopBodyVar, ompLoopHeadVar, ompLoopInit]")).toEqual([7, 9, 2]);
		} finally {
			for (const name of globals) Reflect.deleteProperty(globalThis, name);
		}
	});

	it("keeps statement boundaries inside class static blocks without semicolons", async () => {
		const globals = ["ompStaticCount", "OmpStaticCounter"];
		try {
			const wrapped = await wrapCode(
				`"use strict"; let ompStaticCount = 0; class OmpStaticCounter { static { Boolean(1)\nompStaticCount++\n} };`,
			);
			indirectEval(wrapped.source);
			expect(indirectEval("[ompStaticCount, typeof OmpStaticCounter]")).toEqual([1, "function"]);
		} finally {
			for (const name of globals) Reflect.deleteProperty(globalThis, name);
		}
	});

	it("keeps a local shadow of a read-only global usable in its strict cell", async () => {
		const globals = ["ompAfterShadowedUndefined", "ompAfterShadowedNaN"];
		try {
			const wrapped = await wrapCode(
				`"use strict"; var undefined = 7; const NaN = undefined + 2; const ompAfterShadowedUndefined = undefined + 1, ompAfterShadowedNaN = NaN;`,
			);
			indirectEval(wrapped.source);
			expect(indirectEval("[ompAfterShadowedUndefined, ompAfterShadowedNaN]")).toEqual([8, 9]);
			expect(indirectEval("undefined")).toBeUndefined();
			expect(Number.isNaN(indirectEval("NaN"))).toBe(true);
		} finally {
			for (const name of globals) Reflect.deleteProperty(globalThis, name);
		}
	});

	it("writes setter-only globals once per declaration initializer", async () => {
		const calls: unknown[] = [];
		const original = Object.getOwnPropertyDescriptor(globalThis, "ompSetterOnly");
		Object.defineProperty(globalThis, "ompSetterOnly", {
			set(value) {
				calls.push(value);
			},
			configurable: true,
		});
		try {
			const wrapped = await wrapCode("await 0; const ompSetterOnly = 7;");
			await indirectEval(wrapped.source);
			expect(calls).toStrictEqual([7]);
		} finally {
			if (original) Object.defineProperty(globalThis, "ompSetterOnly", original);
			else Reflect.deleteProperty(globalThis, "ompSetterOnly");
		}
	});

	it("preserves a preceding expression's completion across trailing declarations", async () => {
		const globals = ["ompAfterResolve", "ompAfterReject"];
		try {
			const resolved = await wrapCode(`"use strict"; Promise.resolve(7); const ompAfterResolve = 1;`);
			expect(await indirectEval(resolved.source)).toBe(7);

			const rejected = await wrapCode(
				`"use strict"; Promise.reject(new Error("strict-tail-failure")); const ompAfterReject = 2;`,
			);
			await expect(indirectEval(rejected.source)).rejects.toThrow("strict-tail-failure");
		} finally {
			for (const name of globals) Reflect.deleteProperty(globalThis, name);
		}
	});

	it("keeps a top-level class name available to static initializers and later sync cells", async () => {
		const wrapped = await wrapCode("class OmpSyncExample { static label = OmpSyncExample.name; }");
		expect(wrapped.asyncWrapped).toBe(false);
		try {
			indirectEval(wrapped.source);
			expect(indirectEval("OmpSyncExample.label")).toBe("OmpSyncExample");
		} finally {
			Reflect.deleteProperty(globalThis, "OmpSyncExample");
		}
	});
});
