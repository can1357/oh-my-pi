import { describe, expect, it } from "bun:test";
import { ptree, TempDir } from "@oh-my-pi/pi-utils";

const compatPath = import.meta.resolve("../../src/extensibility/plugins/legacy-pi-compat.ts");

/** Runs `script` in a bundled-mode child after registering `loaders` as the virtual module registry. */
async function runBundled(dir: TempDir, prelude: string, loaders: string, script: string): Promise<unknown> {
	const result = await ptree.exec(
		[
			process.execPath,
			"-e",
			`${prelude}
Bun.plugin({
	name: "bundled-fixture",
	setup(build) {
		build.module("omp-legacy-pi-modules", () => ({ loader: "object", exports: { BUNDLED_PI_MODULE_LOADERS: {${loaders}} } }));
	},
});
installLegacyPiSpecifierShim();
${script}`,
		],
		{
			env: { ...Bun.env, PI_BUNDLED: "1", PI_TEST_RUNTIME: "1", PI_CODING_AGENT_DIR: dir.join("agent") },
			timeout: 15_000,
			allowNonZero: true,
		},
	);
	expect(result.exitCode, result.stderr).toBe(0);
	return JSON.parse(result.stdout);
}

describe("bundled extension modules", () => {
	it("serves the host's own module objects and native default/named exports", async () => {
		using dir = TempDir.createSync("omp-bundled-extension-");
		const entry = dir.join("extension.ts");
		await Bun.write(
			entry,
			[
				'import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";',
				'import format, { double } from "@oh-my-pi/pi-utils/virtual-fixture";',
				"export { currentTheme };",
				"export function describe(value) { return format(double(value)); }",
			].join("\n"),
		);
		const runtimePath = import.meta.resolve("../../../tui/src/theme/runtime.ts");
		const observed = await runBundled(
			dir,
			`import * as host from ${JSON.stringify(runtimePath)};
import { installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatPath)};`,
			`"@oh-my-pi/pi-tui/theme/runtime": async () => host,
"@oh-my-pi/pi-utils/virtual-fixture": async () => ({ default: value => "value=" + value, double: value => value * 2 }),
"unused": async () => { throw new Error("unrelated host module evaluated"); },`,
			`const extension = await loadLegacyPiModule(${JSON.stringify(entry)});
console.log(JSON.stringify({ sharedTheme: extension.currentTheme === host.currentTheme, formatted: extension.describe(21) }));`,
		);
		expect(observed).toEqual({ sharedTheme: true, formatted: "value=42" });
	});

	// Compiled binaries fire no resolve hook for the `<source>/jsx-runtime` import Bun injects
	// for a `@jsxImportSource` pragma, so the pragma itself must name the bundled module (#20840).
	it("points a host @jsxImportSource pragma at the bundled runtime", async () => {
		using dir = TempDir.createSync("omp-bundled-jsx-extension-");
		const entry = dir.join("extension.tsx");
		const rewrittenEntry = dir.join("rewritten.tsx");
		await Bun.write(
			entry,
			[
				"/** @jsxImportSource @oh-my-pi/pi-tui */",
				'export const pragmaText = "@jsxImportSource @oh-my-pi/pi-tui";',
				'export const node = () => <text spans={[{ t: "A" }]} />;',
			].join("\n"),
		);
		const runtimes = ["jsx-runtime", "jsx-dev-runtime"].map(name => [
			name,
			import.meta.resolve(`../../../tui/src/${name}.ts`),
		]);
		const observed = await runBundled(
			dir,
			`${runtimes.map(([, file], i) => `import * as runtime${i} from ${JSON.stringify(file)};`).join("\n")}
import { __rewriteLegacyExtensionSourceForTests, installLegacyPiSpecifierShim } from ${JSON.stringify(compatPath)};
const servedKeys = [];
const serve = (key, module) => async () => { servedKeys.push(key); return module; };`,
			`"@oh-my-pi/pi-tui": async () => { throw new Error("pi-tui root evaluated"); },
${runtimes.map(([name], i) => `"@oh-my-pi/pi-tui/${name}": serve("@oh-my-pi/pi-tui/${name}", runtime${i}),`).join("\n")}`,
			`const rewritten = await __rewriteLegacyExtensionSourceForTests(await Bun.file(${JSON.stringify(entry)}).text(), ${JSON.stringify(entry)});
await Bun.write(${JSON.stringify(rewrittenEntry)}, rewritten);
const extension = await import(${JSON.stringify(rewrittenEntry)});
console.log(JSON.stringify({ pragma: rewritten.split("\\n")[0], pragmaText: extension.pragmaText, kind: extension.node().kind, servedKeys }));`,
		);
		expect(observed).toMatchObject({
			pragma: "/** @jsxImportSource omp-legacy-pi-bundled:@oh-my-pi/pi-tui */",
			pragmaText: "@jsxImportSource @oh-my-pi/pi-tui",
			kind: "text",
			servedKeys: [expect.stringMatching(/^@oh-my-pi\/pi-tui\/jsx(-dev)?-runtime$/)],
		});
	});

	it("skips bundled override initialization for node:-only and relative-only extensions", async () => {
		using dir = TempDir.createSync("omp-bundled-lazy-overrides-");
		const helper = dir.join("helper.mjs");
		const entry = dir.join("extension.mjs");
		await Bun.write(helper, 'export const label = "ok";\n');
		await Bun.write(
			entry,
			[
				'import path from "node:path";',
				'import { label } from "./helper.mjs";',
				'export const value = `${path.basename("/a/b")}:${label}`;',
			].join("\n"),
		);
		const result = await ptree.exec(
			[
				process.execPath,
				"-e",
				`import { installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatPath)};
let registryLoaded = false;
Bun.plugin({
	name: "bundled-lazy-check",
	setup(build) {
		build.module("omp-legacy-pi-modules", () => {
			registryLoaded = true;
			return { loader: "object", exports: { BUNDLED_PI_MODULE_LOADERS: {} } };
		});
	},
});
installLegacyPiSpecifierShim();
const extension = await loadLegacyPiModule(${JSON.stringify(entry)});
console.log(JSON.stringify({ value: extension.value, registryLoaded }));`,
			],
			{
				env: { ...Bun.env, PI_BUNDLED: "1", PI_TEST_RUNTIME: "1", PI_CODING_AGENT_DIR: dir.join("agent") },
				timeout: 15_000,
				allowNonZero: true,
			},
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({ value: "b:ok", registryLoaded: false });
	});

	it("resolves static and computed legacy subpath imports to bundled virtual modules", async () => {
		using dir = TempDir.createSync("omp-bundled-legacy-subpath-");
		const staticEntry = dir.join("static-ext.mjs");
		const dynamicEntry = dir.join("dynamic-ext.mjs");
		await Bun.write(
			staticEntry,
			[
				'import { token } from "@mariozechner/pi-ai/oauth";',
				"export { token };",
			].join("\n"),
		);
		await Bun.write(
			dynamicEntry,
			[
				"export async function load(sub) { return await import(`@mariozechner/pi-ai/${sub}`); }",
			].join("\n"),
		);
		const staticObserved = await runBundled(
			dir,
			`import { installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatPath)};`,
			`"@oh-my-pi/pi-ai/oauth": async () => ({ token: "bundled-oauth" }),`,
			`const staticExt = await loadLegacyPiModule(${JSON.stringify(staticEntry)});
console.log(JSON.stringify({ staticToken: staticExt.token }));`,
		);
		expect(staticObserved).toEqual({ staticToken: "bundled-oauth" });

		// In a fresh child with no static legacy imports, loading an extension with
		// a computed dynamic import must still complete the bundled override map so
		// the synchronous onResolve hook resolves legacy subpaths to the virtual namespace.
		const dynamicObserved = await runBundled(
			dir,
			`import { __resolveLegacyPiSpecifierForTests, installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatPath)};`,
			`"@oh-my-pi/pi-ai/oauth": async () => ({ token: "bundled-oauth" }),`,
			`await loadLegacyPiModule(${JSON.stringify(dynamicEntry)});
console.log(JSON.stringify(__resolveLegacyPiSpecifierForTests("@mariozechner/pi-ai/oauth", ${JSON.stringify(dynamicEntry)})));`,
		);
		expect(dynamicObserved).toEqual({
			path: "@oh-my-pi/pi-ai/oauth",
			namespace: "omp-legacy-pi-bundled",
		});

		// Quoted-prefix concatenation like `import("@mariozechner/pi-ai/" + sub)`
		// must also trigger eager override completion for the sync onResolve hook.
		const concatEntry = dir.join("concat-ext.mjs");
		await Bun.write(
			concatEntry,
			'export async function load(sub) { return await import("@mariozechner/pi-ai/" + sub); }\n',
		);
		const concatObserved = await runBundled(
			dir,
			`import { __resolveLegacyPiSpecifierForTests, installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatPath)};`,
			`"@oh-my-pi/pi-ai/oauth": async () => ({ token: "bundled-oauth" }),`,
			`await loadLegacyPiModule(${JSON.stringify(concatEntry)});
console.log(JSON.stringify(__resolveLegacyPiSpecifierForTests("@mariozechner/pi-ai/oauth", ${JSON.stringify(concatEntry)})));`,
		);
		expect(concatObserved).toEqual({
			path: "@oh-my-pi/pi-ai/oauth",
			namespace: "omp-legacy-pi-bundled",
		});

		// Uninterpolated template literals like import(`@mariozechner/pi-ai/oauth`)
		// are not rewritten as StringLiterals and must also trigger override init.
		const templateEntry = dir.join("template-ext.mjs");
		await Bun.write(
			templateEntry,
			"export async function load() { return await import(`@mariozechner/pi-ai/oauth`); }\n",
		);
		const templateObserved = await runBundled(
			dir,
			`import { __resolveLegacyPiSpecifierForTests, installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatPath)};`,
			`"@oh-my-pi/pi-ai/oauth": async () => ({ token: "bundled-oauth" }),`,
			`await loadLegacyPiModule(${JSON.stringify(templateEntry)});
console.log(JSON.stringify(__resolveLegacyPiSpecifierForTests("@mariozechner/pi-ai/oauth", ${JSON.stringify(templateEntry)})));`,
		);
		expect(templateObserved).toEqual({
			path: "@oh-my-pi/pi-ai/oauth",
			namespace: "omp-legacy-pi-bundled",
		});

		// Comments between `import` and `(` (including CR-terminated `//` comments) must still trigger override init.
		const commentedEntry = dir.join("commented-ext.mjs");
		await Bun.write(
			commentedEntry,
			'export async function load(sub) { return await import // comment\r ("@mariozechner/pi-ai/" + sub); }\n',
		);
		const commentedObserved = await runBundled(
			dir,
			`import { __resolveLegacyPiSpecifierForTests, installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatPath)};`,
			`"@oh-my-pi/pi-ai/oauth": async () => ({ token: "bundled-oauth" }),`,
			`await loadLegacyPiModule(${JSON.stringify(commentedEntry)});
console.log(JSON.stringify(__resolveLegacyPiSpecifierForTests("@mariozechner/pi-ai/oauth", ${JSON.stringify(commentedEntry)})));`,
		);
		expect(commentedObserved).toEqual({
			path: "@oh-my-pi/pi-ai/oauth",
			namespace: "omp-legacy-pi-bundled",
		});

		// Native CJS targets left outside `modules` (e.g. ESM requiring a `.cjs` helper)
		// must conservatively initialize overrides so sync resolution inside them works.
		const cjsHelper = dir.join("native-helper.cjs");
		const esmRequester = dir.join("esm-requester.mjs");
		await Bun.write(
			cjsHelper,
			'module.exports = { load(sub) { return import("@mariozechner/pi-ai/" + sub); } };\n',
		);
		await Bun.write(
			esmRequester,
			'export const helper = require("./native-helper.cjs");\n',
		);
		const cjsObserved = await runBundled(
			dir,
			`import { __resolveLegacyPiSpecifierForTests, installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatPath)};`,
			`"@oh-my-pi/pi-ai/oauth": async () => ({ token: "bundled-oauth" }),`,
			`await loadLegacyPiModule(${JSON.stringify(esmRequester)});
console.log(JSON.stringify(__resolveLegacyPiSpecifierForTests("@mariozechner/pi-ai/oauth", ${JSON.stringify(cjsHelper)})));`,
		);
		expect(cjsObserved).toEqual({
			path: "@oh-my-pi/pi-ai/oauth",
			namespace: "omp-legacy-pi-bundled",
		});
	}, 30_000);
});
