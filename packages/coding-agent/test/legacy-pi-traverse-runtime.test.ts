import { describe, expect, test } from "bun:test";
import * as path from "node:path";

async function runProbe(fixture: string): Promise<{ modules: number; bytes: number; paths: string[] }> {
	const proc = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "fixtures", fixture)], {
		cwd: path.resolve(import.meta.dir, "../.."),
		stderr: "pipe",
		stdout: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout);
}

describe("legacy Pi Babel startup closure", () => {
	test("detector observes a substantial traverse/types positive-control closure", async () => {
		const result = await runProbe("legacy-pi-babel-cache-positive-control.ts");
		// Babel 8 ships each package as one bundled `lib/index.js`.
		expect(result.paths, JSON.stringify(result)).toEqual([
			expect.stringMatching(/[\\/]node_modules[\\/]@babel[\\/]traverse[\\/]/),
			expect.stringMatching(/[\\/]node_modules[\\/]@babel[\\/]types[\\/]/),
		]);
		expect(result.bytes, JSON.stringify(result)).toBeGreaterThanOrEqual(400_000);
	}, 30_000);

	test("static legacy compatibility import evaluates no traverse/types modules", async () => {
		const { modules, bytes } = await runProbe("legacy-pi-babel-cache-probe.ts");
		expect({ modules, bytes }).toEqual({ modules: 0, bytes: 0 });
	}, 30_000);
});
