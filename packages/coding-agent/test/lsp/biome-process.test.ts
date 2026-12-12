import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import { writeFakeExecutable } from "../helpers/fake-executable";

test.each(["abort", "dispose"] as const)(
	"Biome %s observes descendant exit before returning and admitting the next scan",
	async cancellation => {
		using temp = TempDir.createSync("omp-biome-descendant-");
		const root = await fs.realpath(temp.path());
		const pidFile = path.join(root, "native.pid");
		const command = writeFakeExecutable(
			root,
			"biome-descendant",
			`
const fs = require("node:fs");
if (process.argv.at(-1).endsWith("next.ts")) { console.log('{"diagnostics":[]}'); process.exit(0); }
const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60000)"],
	{stdin:"ignore",stdout:"ignore",stderr:"ignore"});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
await child.exited;
`,
		);
		const config = { command, fileTypes: [".ts"], rootMarkers: [] };
		const target = path.join(root, "active.ts");
		const nextTarget = path.join(root, "next.ts");
		await Bun.write(target, "active\n");
		await Bun.write(nextTarget, "next\n");
		const client = new BiomeClient(config, root);
		const nextClient = new BiomeClient(config, root);
		const controller = new AbortController();
		const pending = client.lint(target, controller.signal).catch(error => String(error));
		let native: Process | null = null;
		try {
			// Kernel child startup/exit cannot be advanced with the JavaScript fake clock.
			const deadline = Date.now() + 3_000;
			while (!(await Bun.file(pidFile).exists()) && Date.now() < deadline) await Bun.sleep(10);
			native = Process.fromPid(Number(await Bun.file(pidFile).text()));
			if (!native) throw new Error("Fixture descendant exited before cancellation");
			const started = performance.now();
			if (cancellation === "dispose") await client.dispose();
			else controller.abort(new Error("tool aborted"));
			expect(await pending).toMatch(/abort|cancel/i);
			expect(native.status()).not.toBe(ProcessStatus.Running);
			expect(performance.now() - started).toBeLessThan(5_000);
			expect(await nextClient.lint(nextTarget)).toEqual([]);
		} finally {
			controller.abort(new Error("test cleanup"));
			native?.killTree(9);
			await native?.waitForExit({ timeoutMs: 1_000 });
			await Promise.all([pending, client.dispose(), nextClient.dispose()]);
		}
	},
	10_000,
);
