import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { __rewriteLegacyExtensionSourceForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

let rewriteRoot: string;
let rewriteImporter: string;
let importTarget: string;
let requireTarget: string;

beforeAll(async () => {
	// realpath: rewritten specifiers are canonical (macOS /var ↔ /private/var).
	rewriteRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-legacy-ast-rewrite-")));
	const dependencyDir = path.join(rewriteRoot, "node_modules", "tracked-dep");
	await fs.mkdir(dependencyDir, { recursive: true });
	await Bun.write(
		path.join(dependencyDir, "package.json"),
		JSON.stringify({ name: "tracked-dep", version: "1.0.0", main: "index.js" }),
	);
	await Bun.write(path.join(dependencyDir, "index.js"), 'module.exports = { marker: "tracked" };\n');
	rewriteImporter = path.join(rewriteRoot, "extension.ts");
	importTarget = url.pathToFileURL(path.join(dependencyDir, "index.js")).href;
	requireTarget = path.join(dependencyDir, "index.js").replaceAll("\\", "/");
});

afterAll(async () => {
	await removeWithRetries(rewriteRoot);
});

/**
 * Each template is the source with `<I>` / `<R>` marking specifiers the rewrite pins to the import /
 * require target; in the source both read `"tracked-dep"`, and an unmarked `"tracked-dep"` must stay.
 */
const rewriteCases: Array<[name: string, template: string[]]> = [
	[
		"import, re-export, dynamic import, and TS import-equals sources",
		[
			"import value from <I>;",
			"export { default as named } from <I>;",
			"export * from <I>;",
			"const lazy = import(<I>);",
			"import tracked = require(<R>);",
		],
	],
	[
		"comments, strings, templates, regexes, and member calls are excluded",
		[
			"const text = 'require(\"tracked-dep\")';",
			'const template = `import("tracked-dep")`;',
			'const pattern = /require\\("tracked-dep"\\)/;',
			'// require("tracked-dep");',
			'/* import("tracked-dep"); */',
			'loader.require("tracked-dep");',
			'require.resolve("tracked-dep");',
			'(0, require)("tracked-dep");',
		],
	],
	[
		"global require beside an excluded member call",
		["const loaded = require(<R>);", 'loader.require("tracked-dep");'],
	],
	[
		"import declarations shadow require across the program",
		['import require from "node:module";', 'require("tracked-dep");'],
	],
	[
		"TS import-equals declarations shadow require only in their namespace",
		['namespace Nested { import require = require("node:module"); require("tracked-dep"); }', "require(<R>);"],
	],
	[
		"erased ambient TS function, class, and namespace declarations do not shadow require",
		[
			"declare function require(id: string): unknown; require(<R>);",
			"declare class require {} require(<R>);",
			"declare namespace require {} require(<R>);",
		],
	],
	[
		"ambient TS var declarations retain Babel value bindings",
		['declare var require: unknown; require("tracked-dep");'],
	],
	[
		"ambient TS const declarations retain Babel value bindings",
		['declare const require: unknown; require("tracked-dep");'],
	],
	[
		"non-ambient TS enum and namespace names do not create Babel value bindings",
		[
			"function enumOuter() { { enum require { A } require(<R>); } require(<R>); }",
			"function namespaceOuter() { namespace require {} require(<R>); }",
			"namespace Outer { namespace require {} require(<R>); }",
			"require(<R>);",
		],
	],
	[
		"function declaration and expression names shadow require before textual declaration",
		[
			'function declarationScope() { require("tracked-dep"); function require() {} }',
			'const named = function require() { require("tracked-dep"); };',
			"require(<R>);",
		],
	],
	[
		"default, rest, and destructured parameters shadow require",
		[
			'function defaulted(require = () => {}) { require("tracked-dep"); }',
			'function rested(...require) { require("tracked-dep"); }',
			'function destructured({ loader: require = () => {} }, [other, ...tail]) { require("tracked-dep"); }',
		],
	],
	[
		"var, let, const, class, and block function declarations shadow irrespective of order",
		[
			'function varScope() { require("tracked-dep"); var require; }',
			'function letScope() { { require("tracked-dep"); let require; } }',
			'function constScope() { { require("tracked-dep"); const require = () => {}; } }',
			'function classScope() { { require("tracked-dep"); class require {} } }',
			'function declarationScope() { { require("tracked-dep"); function require() {} } }',
			"require(<R>);",
		],
	],
	[
		"for, switch, class, and static-block scopes do not leak",
		[
			'for (let require = () => false; false; ) { require("tracked-dep"); }',
			'switch (0) { case 0: require("tracked-dep"); break; case 1: const require = () => {}; }',
			'switch (require(<R>)) { case 0: let require; require("tracked-dep"); }',
			'const Holder = class require { method() { require("tracked-dep"); } };',
			'const Heritage = class require extends require("tracked-dep") {};',
			'class StaticHolder { static { require("tracked-dep"); let require; } }',
			"require(<R>);",
		],
	],
	[
		"catch, nested function, and nested block bindings stay lexical",
		[
			'try {} catch (require) { require("tracked-dep"); }',
			'function outer(require) { function inner() { require("tracked-dep"); } }',
			'{ const require = () => {}; { require("tracked-dep"); } }',
			"require(<R>);",
		],
	],
	[
		"createRequire factory invocation pins its bare dependency, leaving relative and non-createRequire calls alone",
		[
			'import { createRequire as makeNodeRequire } from "node:module";',
			'import * as nodeModule from "node:module";',
			"const direct = makeNodeRequire(import.meta.url)(<R>);",
			'const viaModule = nodeModule.createRequire("./anchor")(<R>);',
			'const relative = makeNodeRequire(import.meta.url)("./sibling");',
			"const createRequire = () => makeRequire;",
			'const shadowed = createRequire(import.meta.url)("tracked-dep");',
			'const unrelated = other.createRequire(import.meta.url)("tracked-dep");',
			'const otherFactory = makeRequire(import.meta.url)("tracked-dep");',
		],
	],
];

const sourceOf = (template: string[]) => template.join("\n").replace(/<[IR]>/g, '"tracked-dep"');
const expectedOf = (template: string[]) =>
	template.join("\n").replaceAll("<I>", JSON.stringify(importTarget)).replaceAll("<R>", JSON.stringify(requireTarget));
const rewrite = (source: string) => __rewriteLegacyExtensionSourceForTests(source, rewriteImporter);

describe("legacy Pi Babel AST behavior baseline", () => {
	test.each(rewriteCases)("rewrites exact source bytes: %s", async (_name, template) => {
		expect(await rewrite(sourceOf(template))).toBe(expectedOf(template));
	});

	test("keeps rewrites byte-identical after a cached analysis and re-analyzes changed content", async () => {
		const mixed = ["import value from <I>;", "export { value as named } from <I>;", "const required = require(<R>);"];
		expect(await rewrite(sourceOf(mixed))).toBe(expectedOf(mixed));
		expect(await rewrite(sourceOf(mixed))).toBe(expectedOf(mixed));
		for (const template of [["import value from <I>;"], ["const value = require(<R>);"]]) {
			expect(await rewrite(sourceOf(template))).toBe(expectedOf(template));
		}
	});
});
