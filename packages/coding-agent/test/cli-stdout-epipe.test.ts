import { expect, it } from "bun:test";
import * as path from "node:path";

it.skipIf(process.platform === "win32")("exits normally when the stdout consumer disconnects (#10930)", async () => {
	const cli = path.resolve(import.meta.dir, "../src/cli.ts");
	// PIPESTATUS[0] observes omp, not the consumer that closed its pipe.
	const script = `"$1" "$2" --help | true; echo "\${PIPESTATUS[0]}"`;
	const child = Bun.spawn(["bash", "-c", script, "probe", process.execPath, cli], {
		cwd: path.resolve(import.meta.dir, "../../.."),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [, status, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(status.trim()).toBe("0");
	expect(stderr).not.toMatch(/EPIPE|Uncaught Exception|Unhandled Rejection/);
});
