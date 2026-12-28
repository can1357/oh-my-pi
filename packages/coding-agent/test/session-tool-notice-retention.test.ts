import { expect, it } from "bun:test";
import * as path from "node:path";

interface ProbeResult {
	retained: number;
	mounted: number;
	delivered: number;
}

it("releases historical command names after their removal notice is consumed", async () => {
	const probe = path.join(import.meta.dir, "fixtures", "session-tool-notice-retention-probe.ts");
	const proc = Bun.spawn([process.execPath, probe], {
		env: { ...process.env, BUN_JSC_useConcurrentJIT: "0" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	const result = JSON.parse(stdout) as ProbeResult;
	expect(result.delivered).toBe(32);
	expect(result.mounted).toBe(0);
	expect(result.retained).toBeLessThanOrEqual(1);
});
