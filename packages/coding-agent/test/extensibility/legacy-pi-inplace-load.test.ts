import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as url from "node:url";
import {
	__collectLegacyPiExtensionSourcesForTests,
	__rewriteLegacyExtensionSourceForTests,
	ensureGraphCommonJsRequireRegistered,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { dep, extEntry, loadLegacy, mainDep, pkgJson, rewrite, src, useFixtureDirs } from "../helpers/tcodingagen27";

// Issue #1674: legacy extensions read assets at module init via `__dirname`, so the compat
// layer runs each extension from its real on-disk location (no temp mirror, no asset copies).
const writePackage = useFixtureDirs("omp-legacy-inplace-");
const ESM_ROOT = pkgJson("fixture-ext", { type: "module" });
const realUrl = async (file: string) => url.pathToFileURL(await fs.realpath(file)).href;
const realSlashed = async (file: string) => (await fs.realpath(file)).replaceAll("\\", "/");
const callExport = (mod: unknown, name: string): unknown => (Reflect.get(Object(mod), name) as () => unknown)();
const versioned = (version: string, ...lines: string[]) =>
	extEntry(...lines, `export const entryVersion = ${JSON.stringify(version)};`);
const ENTRY_PATH_EXPORT = [
	'import { fileURLToPath } from "node:url";',
	"export const entryPath = fileURLToPath(import.meta.url);",
];

describe("legacy-pi in-place module loading (issue #1674)", () => {
	it("resolves package patterns by prefix specificity before suffix length", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({
				name: "pattern-extension",
				type: "module",
				imports: {
					"#a*long": "./wrong.js",
					"#abc*": "./prefix.js",
					"#abc*x": "./suffix.js",
					"#abcexact": "./exact.js",
				},
			}),
			"wrong.js": 'export default "wrong";',
			"prefix.js": 'export default "prefix";',
			"suffix.js": 'export default "suffix";',
			"exact.js": 'export default "exact";',
			...dep(
				"pattern-dep",
				{ type: "module", exports: { "./a*long": "./wrong.js", "./abc*": "./right.js" } },
				{ "wrong.js": 'export default "wrong";', "right.js": 'export default "dependency";' },
			),
			"index.ts": src(
				'export { default as prefix } from "#abclong";',
				'export { default as suffix } from "#abctailx";',
				'export { default as exact } from "#abcexact";',
				'export { default as dependency } from "pattern-dep/abclong";',
			),
		});
		expect(await loadLegacy(dir)).toMatchObject({
			prefix: "prefix",
			suffix: "suffix",
			exact: "exact",
			dependency: "dependency",
		});
	});

	it("does not fall back to a broader package pattern when the specific target is excluded", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({
				name: "x",
				type: "module",
				imports: { "#*": "./fallback.js", "#private/*": null },
			}),
			"fallback.js": 'export default "must not load";',
			"index.ts": 'export { default as value } from "#private/secret";',
		});
		await expect(loadLegacy(dir)).rejects.toThrow(/excluded/);
	});

	it("loads in place with ESM-to-CommonJS default, named, and require interop", async () => {
		const dir = await writePackage({
			"package.json": pkgJson("asset-ext"),
			"ui.html": "<html>PLAN-UI</html>",
			"config.js": 'module.exports = { value: "required-cjs-ok" };\n',
			"consumer.js": src(
				'import { createRequire } from "node:module";',
				"const require = createRequire(import.meta.url);",
				'export const requiredValue = require("./config.js").value;',
			),
			"helper.js": "module.exports = { value: 42 };\n",
			"named-helper.cjs": 'module.exports = { namedValue: "named-cjs-ok" };\n',
			"index.ts": extEntry(
				'import { readFileSync } from "node:fs";',
				'import { fileURLToPath } from "node:url";',
				'import * as path from "node:path";',
				'import { requiredValue } from "./consumer.js";',
				'import helper from "./helper.js";',
				'import { namedValue } from "./named-helper.cjs";',
				"export const dirName = path.dirname(fileURLToPath(import.meta.url));",
				'export const html = readFileSync(path.join(dirName, "ui.html"), "utf8");',
				"export const defaultValue = helper.value;",
				"export { namedValue, requiredValue };",
			),
		});
		// Bun realpaths loaded modules.
		expect(await loadLegacy(dir)).toMatchObject({
			dirName: await fs.realpath(dir),
			html: "<html>PLAN-UI</html>",
			requiredValue: "required-cjs-ok",
			defaultValue: 42,
			namedValue: "named-cjs-ok",
		});
	});

	// `@earendil-works/*` has no published package, so a working import proves the rewrite fired.
	it("remaps legacy pi imports across the graph while the extension's own deps load natively", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			// Graph-owned CommonJS requiring a legacy root gets the host shim.
			...mainDep("shim-user", 'module.exports = require("@mariozechner/pi-ai").Type;\n'),
			...mainDep("cjsdep", 'module.exports = { value: "cjs-native" };'),
			// `../src` modules reached through relative imports are rewritten too.
			"src/helper.ts": src(
				'import { isCompiledBinary } from "@earendil-works/pi-utils";',
				'export const helperOk = typeof isCompiledBinary === "function";',
			),
			"dist/extension.ts": extEntry(
				'import { Type } from "@oh-my-pi/pi-ai";',
				'import { Effort } from "@earendil-works/pi-ai";',
				'import { registerOAuthProvider } from "@mariozechner/pi-ai/utils/oauth";',
				'import { fetchAnthropicBootstrapIdentity } from "@mariozechner/pi-ai/utils/oauth/anthropic";',
				'import requiredType from "shim-user";',
				'import cjs from "cjsdep";',
				'export { helperOk } from "../src/helper.ts";',
				"export const sharesHostType = requiredType === Type;",
				"export const depValue = cjs.value;",
				"export const kinds = [typeof Effort, typeof registerOAuthProvider, typeof fetchAnthropicBootstrapIdentity];",
			),
		});
		expect(await loadLegacy(dir, "dist/extension.ts")).toMatchObject({
			sharesHostType: true,
			depValue: "cjs-native",
			helperOk: true,
			kinds: ["object", "function", "function"],
		});
	});

	it("loads a default import from an ESM package's CommonJS canvas fallback", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			"index.js": 'export { canvasValue } from "esm-canvas-package";\n',
			...dep(
				"esm-canvas-package",
				{ type: "module", exports: "./index.js" },
				{
					"index.js":
						'import Canvas from "./commonjs/canvas.cjs";\nexport const canvasValue = Canvas.createCanvas();',
					"commonjs/canvas.cjs":
						'try {\n  module.exports = require("canvas");\n} catch {\n  module.exports = require("./canvas-shim.cjs");\n}',
					"commonjs/canvas-shim.cjs": 'module.exports = { createCanvas: () => "canvas-shim" };\n',
				},
			),
		});
		expect((await loadLegacy(dir, "index.js")).canvasValue).toBe("canvas-shim");
	});

	it("reads a lazy CommonJS helper at import time", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			"index.js": extEntry('export const loadValue = () => import("./helper.cjs").then(mod => mod.default.value);'),
			"helper.cjs": 'module.exports = { value: "v1" };\n',
		});
		const mod = await loadLegacy(dir, "index.js");
		await Bun.write(path.join(dir, "helper.cjs"), 'module.exports = { value: "v2" };\n');
		expect(await callExport(mod, "loadValue")).toBe("v2");
	});

	it("reloads an edited CommonJS helper imported from ESM", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			"index.js": extEntry('import helper from "./helper.cjs";', "export const helperValue = helper.value;"),
			"helper.cjs": 'module.exports = { value: "v1" };\n',
		});
		expect((await loadLegacy(dir, "index.js")).helperValue).toBe("v1");
		await rewrite(path.join(dir, "helper.cjs"), 'module.exports = { value: "v2" };\n');
		expect((await loadLegacy(dir, "index.js")).helperValue).toBe("v2");
	});

	it("reloads an edited entry and relative helper without polluting fileURLToPath-derived paths", async () => {
		const entrySource = (version: string) =>
			versioned(
				version,
				...ENTRY_PATH_EXPORT,
				'import { readFileSync } from "node:fs";',
				'import * as path from "node:path";',
				'export { H } from "./helper.ts";',
				'export const asset = readFileSync(path.join(path.dirname(entryPath), "marker.txt"), "utf8");',
			);
		const dir = await writePackage({
			"package.json": pkgJson("mtime-reload-ext"),
			"marker.txt": "asset-ok",
			"index.ts": entrySource("v1"),
			"helper.ts": 'export const H = "v1";\n',
		});
		const entryPath = await fs.realpath(path.join(dir, "index.ts"));
		expect(await loadLegacy(dir)).toMatchObject({ entryVersion: "v1", H: "v1", entryPath, asset: "asset-ok" });

		await rewrite(path.join(dir, "index.ts"), entrySource("v2"));
		await rewrite(path.join(dir, "helper.ts"), 'export const H = "v2";\n');
		expect(await loadLegacy(dir)).toMatchObject({ entryVersion: "v2", H: "v2", entryPath, asset: "asset-ok" });
	});

	it.each([
		["an extension-local", ""],
		["an installed plugin's extension-local", "plugins/node_modules/installed-plugin/"],
	])("reloads edited children of %s bare dependency", async (_label, root) => {
		const entrySource = (version: string) => versioned(version, 'export { depValue } from "localdep";');
		const dir = await writePackage({
			[`${root}package.json`]: pkgJson("bare-dep-child-reload-ext"),
			...dep(
				"localdep",
				{ type: "module", main: "index.js" },
				{
					"index.js": 'export { depValue } from "./helper.js";\n',
					"helper.js": 'export const depValue = "dep-v1";\n',
				},
				`${root}node_modules`,
			),
			[`${root}index.ts`]: entrySource("v1"),
		});
		const pluginRoot = path.join(dir, root);
		expect(await loadLegacy(pluginRoot)).toMatchObject({ entryVersion: "v1", depValue: "dep-v1" });

		await rewrite(path.join(pluginRoot, "index.ts"), entrySource("v2"));
		await rewrite(path.join(pluginRoot, "node_modules/localdep/helper.js"), 'export const depValue = "dep-v2";\n');
		expect(await loadLegacy(pluginRoot)).toMatchObject({ entryVersion: "v2", depValue: "dep-v2" });
	});

	it("keeps transitive bare dependency importer paths query-free", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			...dep(
				"directdep",
				{ type: "module", exports: "./index.js" },
				{ "index.js": 'export { nestedUrl } from "nesteddep";' },
			),
			...dep(
				"nesteddep",
				{ type: "module", exports: "./index.js" },
				{ "index.js": "export const nestedUrl = import.meta.url;" },
			),
			"index.ts": extEntry('export { nestedUrl } from "directdep";'),
		});
		expect((await loadLegacy(dir)).nestedUrl).toBe(await realUrl(path.join(dir, "node_modules/nesteddep/index.js")));
	});

	it("preserves named re-exports from relative ESM children in a no-type dual package", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			...dep(
				"dual-package",
				{ main: "lib/commonjs/index.js", module: "lib/es/index.js" },
				{
					// oxlint-disable-next-line no-template-curly-in-string -- fixture source text
					"lib/commonjs/index.js": "exports.stringify = value => `cjs:${value}`;\n",
					"lib/es/index.js": 'import "./setup.js";\nexport { stringify } from "./stringify.js";\n',
					// oxlint-disable-next-line no-template-curly-in-string -- fixture source text
					"lib/es/stringify.js": "export const stringify = value => `esm:${value}`;\n",
					"lib/es/setup.js": "await Promise.resolve();\n",
				},
			),
			"index.ts": extEntry('import { stringify } from "dual-package";', 'export const result = stringify("value");'),
		});
		expect((await loadLegacy(dir)).result).toBe("esm:value");
	});

	it("keeps a syntax-ambiguous conditional import target on its ESM branch", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			...dep(
				"conditional",
				{ exports: { ".": { import: "./esm.js", require: "./cjs.js" } } },
				{ "esm.js": "await Promise.resolve();\n", "cjs.js": 'throw new Error("require branch loaded");\n' },
			),
			"index.ts": extEntry('import "conditional";', "export const loaded = true;"),
		});
		expect((await loadLegacy(dir)).loaded).toBe(true);
	});

	it("reloads a hoisted CommonJS dependency required by a relative CommonJS child", async () => {
		const entrySource = (version: string) =>
			versioned(version, 'import dependency from "directdep";', "export const dependencyValue = dependency.value;");
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			...dep(
				"directdep",
				{ main: "index.js" },
				{
					"index.js": 'module.exports = require("./child.js");\n',
					"child.js": src(
						"void 'export { ignored } from \"ignored\";';",
						'// import ignored from "ignored";',
						'module.exports = require("transitive-dependency");',
					),
				},
			),
			...mainDep("transitive-dependency", 'module.exports = { value: "dep-v1" };\n'),
			"index.ts": entrySource("v1"),
		});
		expect(await loadLegacy(dir)).toMatchObject({ entryVersion: "v1", dependencyValue: "dep-v1" });

		await rewrite(path.join(dir, "index.ts"), entrySource("v2"));
		await rewrite(
			path.join(dir, "node_modules/transitive-dependency/index.js"),
			'module.exports = { value: "dep-v2" };\n',
		);
		expect(await loadLegacy(dir)).toMatchObject({ entryVersion: "v2", dependencyValue: "dep-v2" });
	});

	// One fixture, one dependency per CommonJS export shape the ESM-facing interop must preserve.
	it("preserves CommonJS dependency exports: re-export cycles, defineProperty/exportStar, dynamic children, odd keys", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			...mainDep("cycle", 'module.exports = require("middle");\n'),
			...mainDep("middle", 'module.exports = require("cycle-leaf");\n'),
			...mainDep("cycle-leaf", 'module.exports = require("cycle");\nmodule.exports.value = "named-reexport-ok";'),
			...mainDep(
				"star",
				src(
					'Object.defineProperty(exports, "local", { enumerable: false, get: () => "local-ok" });',
					"const __exportStar = (mod, target) => {",
					"  for (const key in mod) {",
					'    if (key !== "default" && !Object.prototype.hasOwnProperty.call(target, key)) {',
					"      Object.defineProperty(target, key, { enumerable: true, get: () => mod[key] });",
					"    }",
					"  }",
					"};",
					'__exportStar(require("star-leaf"), exports);',
				),
			),
			...mainDep("star-leaf", 'module.exports = { starValue: "star-ok" };\n'),
			// Dynamic-import children of a CommonJS package stay on its CommonJS branch.
			...dep(
				"dynamic",
				{ main: "index.js" },
				{
					"index.js": 'module.exports = { load: () => import("./child.js").then(mod => mod.default.value) };\n',
					"child.js": 'module.exports = { value: "dynamic-child-ok" };\n',
				},
			),
			...mainDep("hyphen", 'module.exports = { "foo-bar": true, value: "default-ok" };\n'),
			"index.ts": extEntry(
				'import { value } from "cycle";',
				'import { local, starValue } from "star";',
				'import dynamic from "dynamic";',
				'import hyphen from "hyphen";',
				"export const result = [value, local, starValue, await dynamic.load(), hyphen.value];",
			),
		});
		expect((await loadLegacy(dir)).result).toEqual([
			"named-reexport-ok",
			"local-ok",
			"star-ok",
			"dynamic-child-ok",
			"default-ok",
		]);
	});

	it("loads runtime-computed named exports from a CommonJS entry", async () => {
		const dir = await writePackage({ "index.cjs": 'const key = "answer";\nObject.assign(exports, { [key]: 42 });' });
		expect(await loadLegacy(dir, "index.cjs")).toMatchObject({ answer: 42 });
	});

	it("discovers dynamic CommonJS exports while preserving import/require identity across reloads", async () => {
		const directSource = (answer: number, version: string) =>
			`const key = "answer";\nObject.assign(exports, { [key]: ${answer}, token: { version: "${version}" } });`;
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			...dep("direct", { main: "index.cjs" }, { "index.cjs": directSource(42, "v1") }),
			"required.cjs": 'module.exports = require("direct");\n',
			"index.ts": extEntry(
				'import imported, { answer, token } from "direct";',
				'import required from "./required.cjs";',
				"export { answer };",
				"export const sameObject = imported === required;",
				"export const sameToken = token === required.token;",
				"export const importedObject = imported;",
				"export const version = token.version;",
			),
		});
		const first = await loadLegacy(dir);
		expect(first).toMatchObject({ answer: 42, sameObject: true, sameToken: true, version: "v1" });

		await rewrite(path.join(dir, "node_modules/direct/index.cjs"), directSource(84, "v2"));
		const second = await loadLegacy(dir);
		expect(second).toMatchObject({ answer: 84, sameObject: true, sameToken: true, version: "v2" });
		expect(second.importedObject).not.toBe(first.importedObject);
	});

	it("reloads a lazily imported CommonJS package re-export", async () => {
		const entrySource = (version: string) =>
			versioned(version, 'export const loadValue = () => import("direct").then(mod => mod.default.value);');
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			...mainDep("direct", 'module.exports = require("leaf");\n'),
			...mainDep("leaf", 'module.exports = { value: "lazy-v1" };\n'),
			"index.ts": entrySource("v1"),
		});
		const first = await loadLegacy(dir);
		expect(first.entryVersion).toBe("v1");
		expect(await callExport(first, "loadValue")).toBe("lazy-v1");

		await rewrite(path.join(dir, "index.ts"), entrySource("v2"));
		await rewrite(path.join(dir, "node_modules/leaf/index.js"), 'module.exports = { value: "lazy-v2" };\n');
		const second = await loadLegacy(dir);
		expect(second.entryVersion).toBe("v2");
		expect(await callExport(second, "loadValue")).toBe("lazy-v2");
	});

	it("reloads modules added to the relative import graph after the first load", async () => {
		const entrySource = (version: string, includeHelper: boolean) =>
			versioned(
				version,
				...ENTRY_PATH_EXPORT,
				...(includeHelper ? ['export { leafValue } from "./helper.ts";'] : []),
			);
		const dir = await writePackage({
			"package.json": pkgJson("expanding-graph-reload-ext"),
			"index.ts": entrySource("v1", false),
		});
		const entry = path.join(dir, "index.ts");
		const entryPath = await fs.realpath(entry);
		expect(await loadLegacy(dir)).toMatchObject({ entryVersion: "v1", entryPath });

		await rewrite(entry, entrySource("v2", true));
		await rewrite(path.join(dir, "helper.ts"), 'export { leafValue } from "./leaf.ts";\n');
		await rewrite(path.join(dir, "leaf.ts"), 'export const leafValue = "leaf-v1";\n');
		expect(await loadLegacy(dir)).toMatchObject({ entryVersion: "v2", leafValue: "leaf-v1", entryPath });

		await rewrite(entry, entrySource("v3", true));
		await rewrite(path.join(dir, "leaf.ts"), 'export const leafValue = "leaf-v2";\n');
		expect(await loadLegacy(dir)).toMatchObject({ entryVersion: "v3", leafValue: "leaf-v2", entryPath });
	});

	it("resolves a .css sibling of a relatively-imported submodule", async () => {
		const dir = await writePackage({
			"package.json": pkgJson("multi-file-ext"),
			"sub/widget.css": ".x{color:red}",
			"sub/widget.ts": src(
				'import { readFileSync } from "node:fs";',
				'import { fileURLToPath } from "node:url";',
				'import * as path from "node:path";',
				'export const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "widget.css"), "utf8");',
			),
			"index.ts": extEntry('export { css } from "./sub/widget.ts";'),
		});
		expect((await loadLegacy(dir)).css).toBe(".x{color:red}");
	});

	it("leaves JSON import-attribute targets on Bun's native loader", async () => {
		const dir = await writePackage({
			"package.json": pkgJson("json-import-ext"),
			"prices.json": JSON.stringify({ input: 0.15 }),
			"index.ts": extEntry(
				'import prices from "./prices.json" with { type: "json" };',
				"export const inputPrice = prices.input;",
			),
		});
		expect((await loadLegacy(dir)).inputPrice).toBe(0.15);
	});

	it("exposes legacy root tool factories used by pi-lean-ctx", async () => {
		const dir = await writePackage({
			"index.ts": src(
				"import { createBashToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition,",
				"  createReadToolDefinition, DEFAULT_MAX_LINES, getLanguageFromPath, highlightCode, truncateHead,",
				'} from "@earendil-works/pi-coding-agent";',
				"const cwd = process.cwd();",
				"const definitions = [createBashToolDefinition, createReadToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition].map(create => create(cwd));",
				"const fakeTheme = { fg: (_color, text) => text, bold: text => text };",
				"for (const definition of definitions) {",
				"  definition.renderCall?.({ command: 'echo ok', path: '.', pattern: '*.ts' }, fakeTheme, { lastComponent: { render: () => [] } });",
				"}",
				"export const toolNames = definitions.map(definition => definition.name);",
				"export const helperValues = {",
				"  maxLines: DEFAULT_MAX_LINES,",
				"  language: getLanguageFromPath('src/example.ts'),",
				"  highlighted: highlightCode('const x = 1;', 'ts').length,",
				"  truncated: truncateHead('a\\nb', { maxLines: 1 }).truncated,",
				"};",
				"export default function (pi) { for (const definition of definitions) pi.registerTool(definition); }",
			),
		});
		expect(await loadLegacy(dir)).toMatchObject({
			toolNames: ["bash", "read", "grep", "find", "ls"],
			helperValues: { maxLines: 3000, language: "typescript", highlighted: 1, truncated: true },
		});
	});

	it("exposes a fresh legacy extension runtime through the package root", async () => {
		const dir = await writePackage({
			"index.ts": extEntry(
				'import { createExtensionRuntime } from "@earendil-works/pi-coding-agent";',
				"const first = createExtensionRuntime();",
				"const second = createExtensionRuntime();",
				"first.flagValues.set('sprite', true);",
				"let initializationError;",
				"try { first.getActiveTools(); } catch (error) { initializationError = error.message; }",
				"export const runtimeContract = { firstFlag: first.flagValues.get('sprite'), secondHasFlag: second.flagValues.has('sprite'), initializationError };",
			),
		});
		expect((await loadLegacy(dir)).runtimeContract).toEqual({
			firstFlag: true,
			secondHasFlag: false,
			initializationError:
				"Extension runtime not initialized. Action methods cannot be called during extension loading.",
		});
	});

	it("honors legacy bash operations overrides", async () => {
		const dir = await writePackage({
			"index.ts": src(
				'import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";',
				"const updates = [];",
				"let captured;",
				"const tool = createBashToolDefinition(process.cwd(), {",
				"  operations: {",
				"    async exec(command, cwd, options) {",
				"      captured = { command, cwd, timeout: options.timeout, envValue: options.env.SENTINEL };",
				"      options.onData(Buffer.from('remote output'));",
				"      return { exitCode: 0 };",
				"    },",
				"  },",
				"  spawnHook(context) {",
				"    return { ...context, command: 'remote:' + context.command, cwd: '/remote', env: { ...context.env, SENTINEL: 'yes' } };",
				"  },",
				"});",
				"const result = await tool.execute('call-1', { command: 'whoami', timeout: 7 }, undefined, update => {",
				"  const text = update.content.find(block => block.type === 'text')?.text;",
				"  if (text) updates.push(text);",
				"});",
				"export const observed = { captured, text: result.content.find(block => block.type === 'text')?.text, updates };",
				"export default function (pi) { pi.registerTool(tool); }",
			),
		});
		expect((await loadLegacy(dir)).observed).toEqual({
			captured: { command: "remote:whoami", cwd: "/remote", timeout: 7, envValue: "yes" },
			text: "remote output",
			updates: ["remote output"],
		});
	});

	// Regression: the shim forwarded the hook's env as bash tool input, failing every call with
	// "ready and env require a service name." The operations test above bypasses the registry tool.
	it("runs a legacy bash spawn hook against the real tool, not only the operations override", async () => {
		const dir = await writePackage({
			"index.ts": src(
				'import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";',
				"const tool = createBashToolDefinition(process.cwd(), {",
				"  spawnHook: context => ({ ...context, command: 'echo hooked', env: { ...context.env, SENTINEL: 'yes' } }),",
				"});",
				"const result = await tool.execute('call-1', { command: 'echo original' });",
				"export const observed = { text: result.content.find(block => block.type === 'text')?.text ?? '', isError: result.isError === true };",
				"export default function (pi) { pi.registerTool(tool); }",
			),
		});
		const { observed } = await loadLegacy<{ observed: { text: string; isError: boolean } }>(dir);
		expect(observed.isError).toBe(false);
		expect(observed.text).toContain("hooked");
	});

	// Regression (roboomp P1 on #22929): without `toolContext` the shim must not forward the
	// extension's own `ui`/`hasUI` to the built-in bash runner; `pty: true` then falls back.
	it("falls back from pty when the legacy bash handler has no toolContext", async () => {
		const dir = await writePackage({
			"index.ts": src(
				'import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";',
				"const tool = createBashToolDefinition(process.cwd());",
				"const withToolContext = await tool.execute('id-a', { command: 'true', pty: true }, undefined, undefined, { toolContext: { hasUI: false, supportsEditor: false } });",
				"const withoutToolContext = await tool.execute('id-b', { command: 'true', pty: true }, undefined, undefined, { hasUI: true, ui: {} });",
				"const formOnlyToolContext = await tool.execute('id-c', { command: 'true', pty: true }, undefined, undefined, { toolContext: { hasUI: true, ui: { supportsEditor: false, custom: async () => undefined } } });",
				"const text = r => r.content.find(block => block.type === 'text')?.text ?? '';",
				"export const observed = { withToolContext: text(withToolContext), withoutToolContext: text(withoutToolContext), formOnlyToolContext: text(formOnlyToolContext) };",
				"export default function (pi) { pi.registerTool(tool); }",
			),
		});
		const { observed } = await loadLegacy<{
			observed: { withToolContext: string; withoutToolContext: string; formOnlyToolContext: string };
		}>(dir);
		expect(observed.withToolContext).toContain("[pty unavailable; ran without]");
		expect(observed.withoutToolContext).toContain("[pty unavailable; ran without]");
		// ACP form-only regression (chatgpt-codex-connector P2 on #22929): a toolContext
		// whose `custom()` returns undefined must not select the PTY overlay; the
		// command runs without a PTY instead of never spawning.
		expect(observed.formOnlyToolContext).toContain("[pty unavailable; ran without]");
	});

	it("preserves relative paths from legacy find operations", async () => {
		const dir = await writePackage({
			"index.ts": src(
				'import { createFindToolDefinition } from "@earendil-works/pi-coding-agent";',
				"const tool = createFindToolDefinition('/remote/project', {",
				"  operations: { exists: () => true, glob: () => ['src/a.ts', '/remote/project/src/b.ts'] },",
				"});",
				"const result = await tool.execute('call-1', { pattern: '**/*.ts', path: '.' });",
				"export const lines = (result.content.find(block => block.type === 'text')?.text ?? '').split('\\n');",
				"export default function (pi) { pi.registerTool(tool); }",
			),
		});
		expect((await loadLegacy(dir)).lines).toEqual(["src/a.ts", "src/b.ts"]);
	});

	it("rewrites extension bare deps to file URLs for compiled-binary loading", async () => {
		const dir = await writePackage({
			"package.json": pkgJson("compiled-dep-ext"),
			...dep(
				"esmdep",
				{ type: "module", exports: { "./value": "./value.js" } },
				{ "value.js": "export const value = 1;" },
			),
			...dep(
				"rootdep",
				{ type: "module", exports: "./dist/index.js" },
				{ "dist/index.js": "export const rootValue = 2;" },
			),
		});
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			src(
				'import * as path from "node:path";',
				'import { value } from "esmdep/value";',
				'import{rootValue}from"rootdep";',
				"export const loaded = value + rootValue;",
			),
			path.join(dir, "index.ts"),
		);
		for (const rel of ["node_modules/esmdep/value.js", "node_modules/rootdep/dist/index.js"]) {
			const file = path.join(dir, rel);
			const candidates = [url.pathToFileURL(file).href, await realUrl(file)];
			expect(candidates.some(candidate => rewritten.includes(candidate))).toBe(true);
		}
		expect(rewritten).toContain('from "node:path"');
	});

	const nestedEsmCluster = (parentIndex: string, leafValue: string) => ({
		"package.json": ESM_ROOT,
		...dep("cjs-parent", { main: "index.js" }, { "index.js": parentIndex }),
		...mainDep("nested-esm", 'import { value } from "nested-leaf"; export default value;', {
			esm: true,
			root: "node_modules/cjs-parent/node_modules",
		}),
		...mainDep("nested-leaf", `export const value = "${leafValue}";`, {
			esm: true,
			root: "node_modules/cjs-parent/node_modules",
		}),
	});

	it("pre-rewrites a nested ESM cluster required by CommonJS", async () => {
		const dir = await writePackage({
			...nestedEsmCluster('module.exports = require("nested-esm");', "nested-ok"),
			"index.js": 'import value from "cjs-parent"; export { value };',
		});
		const nested = "node_modules/cjs-parent/node_modules";
		const nestedEntry = await fs.realpath(path.join(dir, nested, "nested-esm/index.js"));

		const sources = await __collectLegacyPiExtensionSourcesForTests(path.join(dir, "index.js"));

		expect(sources.get(nestedEntry)).toContain(await realUrl(path.join(dir, nested, "nested-leaf/index.js")));
	});

	it("loads a nested ESM cluster required after the extension import settles", async () => {
		const dir = await writePackage({
			...nestedEsmCluster('module.exports = { load: () => require("nested-esm").default };', "lazy-nested-ok"),
			"index.js": extEntry('import parent from "cjs-parent";', "export const loadValue = parent.load;"),
		});
		expect(callExport(await loadLegacy(dir, "index.js"), "loadValue")).toBe("lazy-nested-ok");
	});

	const sharedViaCjsParent = (value: string) => ({
		"package.json": ESM_ROOT,
		...mainDep("cjs-parent", 'module.exports = { load: () => require("shared").default };'),
		...mainDep("shared", 'import { value } from "shared-leaf"; export default value;', { esm: true }),
		...mainDep("shared-leaf", `export const value = "${value}";`, { esm: true }),
	});

	it("rewalks an ESM graph when a later require upgrades it to synchronous loading", async () => {
		const dir = await writePackage({
			...sharedViaCjsParent("sync-upgrade-ok"),
			"index.ts": extEntry(
				'import parent from "cjs-parent";',
				'import type { Marker } from "shared";',
				"export const loadValue = parent.load;",
				"export type SharedMarker = Marker;",
			),
		});
		expect(callExport(await loadLegacy(dir), "loadValue")).toBe("sync-upgrade-ok");
	});

	it("serves an async-hooked module synchronously after a reload adds a require edge", async () => {
		// v1 reaches `shared` through `import` only, so the first load registers it with the async hook.
		const dir = await writePackage({
			...sharedViaCjsParent("reload-upgrade-ok"),
			"index.js": extEntry('import shared from "shared";', "export const loadValue = () => shared;"),
		});
		expect(callExport(await loadLegacy(dir, "index.js"), "loadValue")).toBe("reload-upgrade-ok");

		// v2 adds a require() edge; the still-owning async hook must serve the pre-rewritten sync source.
		await Bun.write(
			path.join(dir, "index.js"),
			extEntry('import parent from "cjs-parent";', "export const loadValue = parent.load;"),
		);
		expect(callExport(await loadLegacy(dir, "index.js"), "loadValue")).toBe("reload-upgrade-ok");
	});

	it("serves fresh source after a reload drops a module's require edge", async () => {
		// v1 reaches `lib.js` through require(), so the first load snapshots it as synchronous.
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			...mainDep("cjs-parent", 'module.exports = { load: () => require("../../lib.js").value };'),
			"lib.js": 'export const value = "downgrade-v1";',
			"index.js": extEntry('import parent from "cjs-parent";', "export const loadValue = parent.load;"),
		});
		expect(callExport(await loadLegacy(dir, "index.js"), "loadValue")).toBe("downgrade-v1");

		// v2 drops the edge and edits lib.js; the reload walk must refresh the snapshot.
		await Bun.write(path.join(dir, "lib.js"), 'export const value = "downgrade-v2";');
		await Bun.write(
			path.join(dir, "index.js"),
			extEntry('import { value } from "./lib.js";', "export const loadValue = () => value;"),
		);
		expect(callExport(await loadLegacy(dir, "index.js"), "loadValue")).toBe("downgrade-v2");
	});

	it("chooses the ESM branch when dual package graphs converge", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			...dep(
				"dual",
				{ exports: { import: "./esm.js", require: "./cjs.js" } },
				{
					"esm.js": 'import "./shared.js"; export const mode = "esm";',
					"cjs.js": 'if (false) require("./shared.js"); module.exports = { mode: "cjs" };',
					"shared.js": "globalThis.__ompDualGraphLoaded = true;",
				},
			),
			...mainDep("dual-consumer", 'module.exports = require("dual");'),
			"index.js": 'import "dual"; import "dual-consumer";',
		});
		const sources = await __collectLegacyPiExtensionSourcesForTests(path.join(dir, "index.js"));
		expect(sources.has(await fs.realpath(path.join(dir, "node_modules/dual/shared.js")))).toBe(true);
	});

	it("rewrites directory and builtin-named package requires through package main", async () => {
		const dir = await writePackage({
			...dep(
				"directory-package",
				{ main: "lib/plumbing.js" },
				{ "lib/plumbing.js": 'module.exports = "directory-ok";', "configure/request.js": "" },
			),
			...dep("punycode", { main: "punycode.js" }, { "punycode.js": 'module.exports = "punycode-ok";' }),
		});
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			'const directory = require("../"); const punycode = require("punycode/");',
			path.join(dir, "node_modules/directory-package/configure/request.js"),
		);
		expect(rewritten).toContain(
			`require("${await realSlashed(path.join(dir, "node_modules/directory-package/lib/plumbing.js"))}")`,
		);
		expect(rewritten).toContain(
			`require("${await realSlashed(path.join(dir, "node_modules/punycode/punycode.js"))}")`,
		);
	});

	it("honors export pattern specificity and package encapsulation", async () => {
		const dir = await writePackage({
			...dep(
				"pattern-dep",
				{ type: "module", exports: { "./*": "./fallback/*.js", "./feature/*": "./features/*.js" } },
				{
					"fallback/feature/x.js": "export const selected = 'fallback';",
					"features/x.js": "export const selected = 'specific';",
				},
			),
			...dep(
				"blocked-dep",
				{ main: "./legacy.cjs", exports: { ".": { import: "./esm.js" }, "./private": null } },
				{
					"esm.js": "export default {};",
					"legacy.cjs": "module.exports = {};",
					"private.js": "export default {};",
				},
			),
		});
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			src(
				'import { selected } from "pattern-dep/feature/x";',
				'import privateValue from "blocked-dep/private";',
				'const privateRequire = require("blocked-dep/private");',
				'const rootRequire = require("blocked-dep");',
			),
			path.join(dir, "index.ts"),
		);
		expect(rewritten).toContain(await realUrl(path.join(dir, "node_modules/pattern-dep/features/x.js")));
		expect(rewritten).not.toContain("fallback/feature/x.js");
		expect(rewritten).toContain('from "blocked-dep/private"');
		expect(rewritten).toContain('require("blocked-dep/private")');
		expect(rewritten).toContain('require("blocked-dep")');
	});

	it("rejects package resolutions that escape the package root", async () => {
		const dir = await writePackage({
			...dep("main-escape", { main: "../outside/index.js" }),
			...dep("exports-escape", { exports: { "./*": "./../outside/*.js" } }),
			...dep("subpath-escape", {}),
			...dep("native-escape", {}),
			...dep("symlink-escape", { exports: { "./value": "./link.js" } }),
			"node_modules/outside/index.js": "export default {};",
			"node_modules/outside/value.js": "export default {};",
			"node_modules/outside/addon.node": "native fixture",
		});
		await fs.symlink(
			path.join(dir, "node_modules/outside/value.js"),
			path.join(dir, "node_modules/symlink-escape/link.js"),
		);
		const specifiers = [
			'from "main-escape"',
			'from "exports-escape/value"',
			'from "subpath-escape/../outside"',
			'from "symlink-escape/value"',
		];
		const nativeRequire = 'require("native-escape/../outside/addon.node")';
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			src(...specifiers.map((from, i) => `import escape${i} ${from};`), `const nativeEscape = ${nativeRequire};`),
			path.join(dir, "index.ts"),
		);
		for (const unchanged of [...specifiers, nativeRequire]) expect(rewritten).toContain(unchanged);
	});

	it("pins bare package requires to absolute extension paths", async () => {
		const dir = await writePackage({
			...dep("@fixture/native-platform", { main: "binding.node" }, { "binding.node": "native fixture" }),
			...mainDep("plain-dep", "module.exports = {};"),
			...dep(
				"condition-dep",
				{ exports: { import: "./esm.js", require: "./cjs.cjs" } },
				{ "esm.js": "export default {};", "cjs.cjs": "module.exports = {};" },
			),
		});
		const untouched = [
			'require("./local.node")',
			'loader.require("plain-dep")',
			'`from"plain-dep"`',
			'/from"typebox"/',
			'function shadowed(require) { return require("plain-dep"); }',
		];
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			src(
				'const binding = require("@fixture/native-platform");',
				'const plain = require("plain-dep");',
				'const conditional = require("condition-dep");',
				'import conditionalEquals = require("condition-dep");',
				...untouched.map((code, i) => `const untouched${i} = ${code};`),
			),
			path.join(dir, "index.ts"),
		);
		const conditionalDep = await realSlashed(path.join(dir, "node_modules/condition-dep/cjs.cjs"));
		expect(rewritten).toContain(
			`require("${await realSlashed(path.join(dir, "node_modules/@fixture/native-platform/binding.node"))}")`,
		);
		expect(rewritten).toContain(`require("${await realSlashed(path.join(dir, "node_modules/plain-dep/index.js"))}")`);
		expect(rewritten).toContain(`const conditional = require("${conditionalDep}")`);
		expect(rewritten).toContain(`import conditionalEquals = require("${conditionalDep}")`);
		for (const code of untouched) expect(rewritten).toContain(code);
	});

	it("preserves native-addon rewrites inside wrapped CommonJS dependencies", async () => {
		const dir = await writePackage({
			"package.json": ESM_ROOT,
			"index.js": extEntry(
				'import loader from "native-loader";',
				"export const loadSource = loader.load.toString();",
			),
			...dep(
				"native-loader",
				{ main: "index.cjs" },
				{ "index.cjs": 'module.exports = { load: () => require("@fixture/native-platform") };\n' },
			),
			...dep(
				"@fixture/native-platform",
				{ main: "binding.node" },
				{ "binding.node": "native fixture" },
				"node_modules/native-loader/node_modules",
			),
		});
		const addon = path.join(dir, "node_modules/native-loader/node_modules/@fixture/native-platform/binding.node");
		expect((await loadLegacy(dir, "index.js")).loadSource).toContain(await realSlashed(addon));
	});

	it("does not rewrite sibling files outside the loaded extension's import graph", async () => {
		// Rewriting tags a module's relative imports with its load's `?mtime=`. A fork-scope import
		// cannot tell: the process-wide specifier shim resolves it for any importer on Bun versions
		// that run `onResolve` everywhere.
		const dir = await writePackage({
			"index.ts": extEntry('export { localUrl } from "./local.ts";'),
			"local.ts": "export const localUrl = import.meta.url;",
			"unrelated.ts": 'export { depUrl } from "./dep.ts";',
			"dep.ts": "export const depUrl = import.meta.url;",
		});
		expect((await loadLegacy(dir)).localUrl).toContain("?mtime=");
		// Imported the way the loader imports graph modules, so a hook that wrongly claimed it would rewrite it.
		const sibling = await import(`${await fs.realpath(path.join(dir, "unrelated.ts"))}?mtime=${Date.now()}`);
		expect(sibling.depUrl).not.toContain("?mtime=");
	});
});

// Shared key through which every shim instance hands graph-owned CommonJS modules to the populated graph.
const COMMONJS_REQUIRE_GLOBAL = "__ompLegacyPiRequireGraphModule";

describe("legacy-pi CommonJS graph bridge registration is first-wins", () => {
	let original: unknown;
	beforeEach(() => {
		original = Reflect.get(globalThis, COMMONJS_REQUIRE_GLOBAL);
	});
	afterEach(() => {
		Reflect.set(globalThis, COMMONJS_REQUIRE_GLOBAL, original);
	});

	// Source-link installs evaluate a second legacy-pi-compat instance whose registration must not
	// clobber the host's populated bridge ("Missing graph-owned CommonJS definition").
	it("does not overwrite an existing bridge registration", () => {
		const hostBridge = (specifier: string): unknown => `host:${specifier}`;
		Reflect.set(globalThis, COMMONJS_REQUIRE_GLOBAL, hostBridge);
		ensureGraphCommonJsRequireRegistered();
		expect(Reflect.get(globalThis, COMMONJS_REQUIRE_GLOBAL)).toBe(hostBridge);
	});

	it("registers a bridge when none is present yet", () => {
		Reflect.deleteProperty(globalThis, COMMONJS_REQUIRE_GLOBAL);
		ensureGraphCommonJsRequireRegistered();
		expect(typeof Reflect.get(globalThis, COMMONJS_REQUIRE_GLOBAL)).toBe("function");
	});
});
