import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { ptree } from "@oh-my-pi/pi-utils";
import { dep, loadLegacy, useFixtureDirs } from "../helpers/tcodingagen27";

const SHIM_PATH = path.join(import.meta.dir, "../../src/extensibility/plugins/legacy-pi-compat.ts");

/** Run host lookups in a fresh process with the hook installed before pi-ai loads. */
async function afterInstallingShim(source: string): Promise<unknown> {
	const result = await ptree.exec(
		[
			process.execPath,
			"-e",
			`const { installLegacyPiSpecifierShim } = await import(${JSON.stringify(SHIM_PATH)});
installLegacyPiSpecifierShim();
${source}`,
		],
		{
			cwd: path.join(import.meta.dir, "../.."),
			env: { ...Bun.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
			timeout: 15_000,
			allowNonZero: true,
		},
	);
	expect(result.exitCode, result.stderr).toBe(0);
	return JSON.parse(result.stdout);
}

describe("legacy-pi specifier shim", () => {
	const writeDir = useFixtureDirs("pi-legacy-canonical-shadow-");

	it("leaves the host's bare pi-ai import on the real package", async () => {
		const observed = await afterInstallingShim(`
const host = await import("@oh-my-pi/pi-ai");
console.log(JSON.stringify({ streamSimple: typeof host.streamSimple, legacyType: "Type" in host }));`);
		expect(observed).toEqual({ streamSimple: "function", legacyType: false });
	});

	// Regression: the resolve hook re-entered itself on `@oh-my-pi/pi-*` specifiers until
	// the import died as `NameTooLong reading "file:file:…"` (broke `/login`).
	it("resolves a canonical @oh-my-pi subpath that remaps to itself", async () => {
		const observed = await afterInstallingShim(
			'console.log(JSON.stringify(typeof require("@oh-my-pi/pi-ai/index.js").streamSimple));',
		);
		expect(observed).toBe("function");
	}, 30_000);

	it("keeps a plugin's canonical subpath import on the host copy, not a plugin-local install", async () => {
		const dir = await writeDir({
			...dep(
				"@oh-my-pi/pi-ai",
				{ main: "index.js" },
				{ "index.js": "module.exports = { streamSimple: () => 'plugin-local' };" },
			),
			"plugin.cjs": 'module.exports = { streamSimple: require("@oh-my-pi/pi-ai/index.js").streamSimple };',
		});
		expect((await loadLegacy(dir, "plugin.cjs")).streamSimple).toBe(streamSimple);
	}, 30_000);
});
