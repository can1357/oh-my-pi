import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const SHIM_PATH = path.join(import.meta.dir, "../../src/extensibility/plugins/legacy-pi-compat.ts");

/** `Bun.plugin()` hooks are process-global, so the shim runs in a child that requires `target` and prints what loaded. */
async function requireThroughShim(target: string): Promise<{ keys: number; pluginLocal: boolean }> {
	const source = [
		`const { installLegacyPiSpecifierShim } = await import(${JSON.stringify(SHIM_PATH)});`,
		"installLegacyPiSpecifierShim();",
		"try {",
		`	const loaded = require(${JSON.stringify(target)});`,
		'	console.log("OK " + JSON.stringify({ keys: Object.keys(loaded).length, pluginLocal: loaded.PLUGIN_LOCAL_COPY === true }));',
		"} catch (err) {",
		'	console.log("ERR " + String(err).slice(0, 200));',
		"}",
	].join("\n");
	const proc = Bun.spawn([process.execPath, "-e", source], {
		cwd: path.join(import.meta.dir, "../.."),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	await proc.exited;
	const output = err.trim() ? `${out.trim()}\n[stderr] ${err.trim().slice(0, 500)}` : out.trim();
	expect(output).not.toContain("NameTooLong");
	expect(output.startsWith("OK ")).toBe(true);
	return JSON.parse(output.slice("OK ".length).split("\n")[0]);
}

describe("legacy-pi specifier shim", () => {
	let tempDir: TempDir | undefined;
	afterEach(async () => {
		await tempDir?.remove();
		tempDir = undefined;
	});

	// Regression: the resolve hook re-entered itself on `@oh-my-pi/pi-*` specifiers until
	// the import died as `NameTooLong reading "file:file:…"` (broke `/login`).
	it("resolves a canonical @oh-my-pi subpath that remaps to itself", async () => {
		const loaded = await requireThroughShim("@oh-my-pi/pi-ai/index.js");
		expect(loaded.pluginLocal).toBe(false);
		expect(loaded.keys).toBeGreaterThan(1);
	}, 30_000);

	it("keeps a plugin's canonical subpath import on the host copy, not a plugin-local install", async () => {
		tempDir = TempDir.createSync("@pi-legacy-canonical-shadow-");
		const localPackage = tempDir.join("node_modules/@oh-my-pi/pi-ai");
		await Bun.write(
			path.join(localPackage, "package.json"),
			JSON.stringify({ name: "@oh-my-pi/pi-ai", version: "0.0.0", main: "index.js" }),
		);
		await Bun.write(path.join(localPackage, "index.js"), "module.exports = { PLUGIN_LOCAL_COPY: true };");
		const pluginEntry = tempDir.join("plugin.cjs");
		await Bun.write(pluginEntry, 'module.exports = require("@oh-my-pi/pi-ai/index.js");');

		const loaded = await requireThroughShim(pluginEntry);
		expect(loaded.pluginLocal).toBe(false);
		expect(loaded.keys).toBeGreaterThan(1);
	}, 30_000);
});
