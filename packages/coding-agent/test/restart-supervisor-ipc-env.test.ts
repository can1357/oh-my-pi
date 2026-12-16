/**
 * The supervised CLI owns the supervisor's IPC pipe; programs the bash tool starts must not see
 * `NODE_CHANNEL_FD` and attach to it as if forked (#21748).
 */
import { expect, test } from "bun:test";
import * as path from "node:path";

test("bash tool children of a supervised CLI do not inherit the IPC channel", async () => {
	const proc = Bun.spawn({
		cmd: [
			process.execPath,
			path.join(import.meta.dir, "fixtures/supervised-child-env.ts"),
			"__omp_supervised",
			"omp",
		],
		cwd: path.join(import.meta.dir, ".."),
		stdout: "pipe",
		stderr: "pipe",
		ipc() {},
		timeout: 30_000,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
	expect(JSON.parse(stdout.trim())).toEqual({ attached: true, child: { connected: false, fd: null } });
});
