import { expect, test } from "bun:test";
import * as path from "node:path";

interface ProbeResult {
	toolCount: number;
	mcpTools: number;
	adapters: number;
}

const probePath = path.join(import.meta.dir, "fixtures", "mcp-refresh-retention-probe.ts");

// Concurrent JIT and conservative stack scans can temporarily pin cells (#11976).
// A fresh process may collect them; a genuine retained generation cannot (#11784).
const MAX_ATTEMPTS = 4;

async function runProbe(): Promise<ProbeResult> {
	const proc = Bun.spawn([process.execPath, probePath], {
		cwd: path.join(import.meta.dir, "../../.."),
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
	return JSON.parse(stdout) as ProbeResult;
}

test("MCP refresh releases obsolete tool wrapper generations", async () => {
	let last: ProbeResult | undefined;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		const result = await runProbe();
		last = result;
		if (result.mcpTools === result.toolCount && result.adapters === result.toolCount) return;
	}
	expect(last!.mcpTools, `unsettled after ${MAX_ATTEMPTS} attempts`).toBe(last!.toolCount);
	expect(last!.adapters, `unsettled after ${MAX_ATTEMPTS} attempts`).toBe(last!.toolCount);
}, 60_000);
