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
		using dir = TempDir.createSync("@omp-bundled-extension-");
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
		using dir = TempDir.createSync("@omp-bundled-jsx-extension-");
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
});
