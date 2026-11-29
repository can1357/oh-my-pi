import { expect, it } from "bun:test";
import * as path from "node:path";
import { useFixtureDirs } from "../helpers/tcodingagen27";

const writeDir = useFixtureDirs("omp-require-cache-clear-");

// #15799: `stealthy-require` deletes and restores every `require.cache` key; under Bun that also
// unloaded host ES modules, so the next host import evaluated a second, uninitialized settings singleton.
it("keeps host modules loaded when extension CommonJS clears and restores require.cache", async () => {
	const dir = await writeDir({
		"package.json": JSON.stringify({ name: "cache-clearing-extension", version: "1.0.0" }),
		"dep.cjs": [
			"const saved = Object.assign({}, require.cache);",
			"for (const key in require.cache) delete require.cache[key];",
			"Object.assign(require.cache, saved);",
			"module.exports = { cleared: Object.keys(require.cache).length === Object.keys(saved).length };",
		].join("\n"),
		"index.mjs": "import dep from './dep.cjs';\nexport const cleared = dep.cleared;\n",
	});
	// Subprocess: without the guard the probe's whole module graph is unloaded.
	const proc = Bun.spawn(
		[
			process.execPath,
			path.resolve(import.meta.dir, "../fixtures/legacy-pi-require-cache-clear-probe.ts"),
			path.join(dir, "index.mjs"),
		],
		{
			cwd: path.resolve(import.meta.dir, "../.."),
			env: { ...process.env, PI_CODING_AGENT_DIR: path.join(dir, "agent") },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ cleared: true, settingsInitialized: true });
});
