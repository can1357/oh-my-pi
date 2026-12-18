import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const probe = path.resolve(import.meta.dir, "fixtures/rpc-host-node-probe.ts");

/**
 * Bundles the probe for Node the way an RPC host does, with `Bun.stripANSI` replaced by
 * `node:util`'s `stripVTControlCharacters`, and returns the bundle's path and text.
 */
async function bundleForNode(outDir: string): Promise<{ file: string; text: string }> {
	const output = await Bun.build({
		entrypoints: [probe],
		outdir: outDir,
		// `.mjs` so Node runs the bundle as ESM without a package.json `type` next to it.
		naming: "[name].mjs",
		target: "node",
		format: "esm",
		define: { "Bun.stripANSI": "stripVTControlCharacters" },
		banner: 'import { stripVTControlCharacters } from "node:util";',
		throw: false,
	});
	expect(output.success, output.logs.map(String).join("\n")).toBe(true);
	const file = output.outputs[0]!.path;
	return { file, text: await Bun.file(file).text() };
}

describe("RPC host Node bundle of tiny/text and html-form/data", () => {
	it("pulls in no Bun builtins or Bun globals", async () => {
		using outDir = TempDir.createSync("omp-rpc-host-node-bundle-");
		const { text } = await bundleForNode(outDir.path());
		expect(text).not.toMatch(/["']bun(:\w+)?["']/);
		expect(text).not.toMatch(/\bBun\.\w/);
	});

	it.skipIf(!Bun.which("node"))("checks a title and answers a form under Node", async () => {
		using outDir = TempDir.createSync("omp-rpc-host-node-bundle-");
		const { file } = await bundleForNode(outDir.path());
		const proc = Bun.spawn([Bun.which("node")!, file], { stdout: "pipe", stderr: "pipe" });
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(exitCode, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual({ greeting: true, task: false, answers: ["Option A"] });
	});
});
