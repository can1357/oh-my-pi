import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	collectBundledPiEntries,
	createLegacyPiVirtualModulePlugin,
	type LegacyPiLayout,
} from "../../scripts/legacy-pi-virtual-module";

/** Bundled packages as published: scope directory name and package name. */
const NPM_PACKAGES = [
	"pi-agent-core",
	"pi-ai",
	"pi-catalog",
	"pi-coding-agent",
	"pi-natives",
	"pi-tui",
	"pi-utils",
	"omptype",
];

/** Writes every bundled package under `scopeDir` with its marker; plus the installed coding-agent when `withCodingAgent`. */
async function writeInstall(temp: TempDir, nested: boolean, withCodingAgent: boolean): Promise<LegacyPiLayout> {
	const packageDir = temp.join("node_modules/@oh-my-pi/pi-coding-agent");
	const scopeDir = nested ? path.join(packageDir, "node_modules/@oh-my-pi") : temp.join("node_modules/@oh-my-pi");
	for (const npmDir of NPM_PACKAGES) {
		const dir = path.join(scopeDir, npmDir);
		await Bun.write(
			path.join(dir, "package.json"),
			JSON.stringify({
				name: `@oh-my-pi/${npmDir}`,
				exports: {
					".": "./src/index.ts",
					"./oauth": "./src/oauth.ts",
					"./sub/*": "./src/sub/*.ts",
					// Never written, like the natives `.wasm` in a checkout that did not build it.
					"./addon.wasm": "./native/addon.wasm",
				},
			}),
		);
		// A top-level assignment survives tree shaking.
		const marker = `${nested ? "nested" : "hoisted"}:${npmDir}`;
		await Bun.write(
			path.join(dir, "src/index.ts"),
			`globalThis.__ompLegacyPiMarker = ${JSON.stringify(marker)};\nexport const value = 1;\n`,
		);
		await Bun.write(path.join(dir, "src/oauth.ts"), "export const oauth = 1;\n");
		await Bun.write(path.join(dir, "src/sub/helper.ts"), "export const helper = 1;\n");
	}
	if (withCodingAgent) {
		// Exporting the root also lets Node resolve the package by its own name from inside itself.
		await Bun.write(
			path.join(packageDir, "package.json"),
			JSON.stringify({ name: "@oh-my-pi/pi-coding-agent", version: "0.0.0", exports: { ".": "./src/index.ts" } }),
		);
		await Bun.write(path.join(packageDir, "src/index.ts"), "export const codingAgent = 1;\n");
		for (const shim of ["legacy-pi-ai-shim.ts", "legacy-pi-coding-agent-shim.ts", "legacy-typebox.ts"]) {
			await Bun.write(path.join(packageDir, "src/extensibility", shim), "export const shim = 1;\n");
		}
	}
	return { packageDir, repoRoot: temp.join("node_modules") };
}

// Issue #15208: the collector assumed the monorepo's `<repoRoot>/packages/<dir>` layout, so
// `createLegacyPiVirtualModulePlugin()` threw ENOENT for downstream hosts compiling from an npm install.
describe("legacy pi virtual module package layout (issue #15208)", () => {
	it.each([false, true])("collects the bundled packages from an npm install (nested=%p)", async nested => {
		using temp = TempDir.createSync("omp-legacy-pi-layout-");
		const layout = await writeInstall(temp, nested, false);

		const entries = await collectBundledPiEntries(layout);
		const keys = entries.map(entry => entry.key);

		// `pi-agent-core` is not the monorepo's `packages/agent`; the wildcard key proves the install root was read.
		expect(keys).toEqual(
			expect.arrayContaining([
				"@oh-my-pi/pi-agent-core",
				"@oh-my-pi/pi-agent-core/oauth",
				"@oh-my-pi/pi-agent-core/sub/helper",
			]),
		);
		// Shims stay inside the installed coding-agent package.
		expect(entries.find(entry => entry.key === "@oh-my-pi/pi-ai")?.importSpecifier).toBe(
			path.join(layout.packageDir, "src/extensibility/legacy-pi-ai-shim.ts"),
		);
	});

	// Generated loaders import packages by bare name, so the virtual module must live inside the
	// installed package: a nested install leaves the host no copy (`Could not resolve` before the fix).
	it.each([false, true])("bundles the packages of an npm install (nested=%p)", async nested => {
		using temp = TempDir.createSync("omp-legacy-pi-layout-build-");
		const layout = await writeInstall(temp, nested, true);
		const entry = temp.join("entry.ts");
		await Bun.write(
			entry,
			[
				'import { BUNDLED_PI_MODULE_LOADERS } from "omp-legacy-pi-modules";',
				'export const loadAgent = BUNDLED_PI_MODULE_LOADERS["@oh-my-pi/pi-agent-core"];',
				'export const loadOauth = BUNDLED_PI_MODULE_LOADERS["@oh-my-pi/pi-agent-core/oauth"];',
			].join("\n"),
		);
		const result = await Bun.build({
			entrypoints: [entry],
			target: "bun",
			plugins: [await createLegacyPiVirtualModulePlugin(layout)],
			throw: false,
		});

		expect(result.logs.map(log => log.message)).toEqual([]);
		expect(await result.outputs[0]?.text()).toContain(`${nested ? "nested" : "hoisted"}:pi-agent-core`);
	});
});
