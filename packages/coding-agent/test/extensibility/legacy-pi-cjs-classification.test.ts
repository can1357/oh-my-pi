import { expect, it } from "bun:test";
import { dep, loadLegacy, pkgJson, useFixtureDirs } from "../helpers/tcodingagen27";

const writePackage = useFixtureDirs("omp-cjs-classification-");

// isCommonJsModulePath: syntax-proven CJS must beat the importer's inherited kind; only ambiguous files inherit.
it.each([
	[
		"a CJS file imported from an ESM sibling",
		{
			"helper.cjs": "const value = 42;\nmodule.exports = { value };",
			"index.mjs": "import helper from './helper.cjs';\nexport const result = helper.value;",
		},
		42,
	],
	[
		"a .js file using require() imported from ESM",
		{
			"dep.js": "const greeting = require('./greeting.js');\nmodule.exports = { greeting };",
			"greeting.js": "module.exports = 'hello';",
			"index.mjs": "import dep from './dep.js';\nexport const result = dep.greeting;",
		},
		"hello",
	],
	[
		"an ambiguous side-effect file via inherited kind",
		{
			"shim.js": "// no import/export or require/module.exports",
			"index.mjs": "import './shim.js';\nexport const result = true;",
		},
		true,
	],
	[
		"a dual-entry CJS package (playwright-core pattern)",
		{
			...dep(
				"dual-entry-pkg",
				{ exports: { ".": { import: "./index.mjs", require: "./index.js" } } },
				{
					"index.js": "module.exports = require('./core.js');",
					"core.js": "module.exports = { launch: () => 'launched' };",
					"index.mjs": "import pkg from './index.js';\nexport default pkg;\nexport const launch = pkg.launch;",
				},
			),
			"index.mjs": "import pkg from 'dual-entry-pkg';\nexport const result = pkg.launch();",
		},
		"launched",
	],
])("classifies %s correctly", async (_label, files, expected) => {
	const dir = await writePackage({ "package.json": pkgJson("cjs-classification"), ...files });
	expect((await loadLegacy(dir, "index.mjs")).result).toBe(expected);
});

it("does not treat CJS-looking text or shadowed bindings as CJS syntax", async () => {
	const dir = await writePackage({
		"consumer.mjs": "import value from 'ambiguous-esm-pkg'; export const result = value;",
		...dep(
			"ambiguous-esm-pkg",
			{ exports: { ".": { import: "./index.mjs", require: "./index.cjs" } } },
			{
				"index.mjs": "import './shim.js'; export default globalThis.__ompLegacyPiAmbiguousValue;",
				"index.cjs": "module.exports = 'cjs';",
				"shim.js": [
					"const marker = 'module.exports';",
					"// require('comment-only')",
					"function ignored(require, module, exports) {",
					"\trequire('shadowed'); module.exports = {}; exports.value = true;",
					"}",
					"await Promise.resolve();",
					"globalThis.__ompLegacyPiAmbiguousValue = marker;",
				].join("\n"),
			},
		),
	});
	try {
		expect((await loadLegacy(dir, "consumer.mjs")).result).toBe("module.exports");
	} finally {
		Reflect.deleteProperty(globalThis, "__ompLegacyPiAmbiguousValue");
	}
});
