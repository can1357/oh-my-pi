/**
 * `TestDaemon.dispose` against daemons that misbehave during teardown. Daemon
 * tests dispose their daemon in `afterEach` or `finally`, so a teardown that
 * hangs or rejects fails or masks the test that used it.
 */
import { isEnoent, withTimeout } from "@oh-my-pi/pi-utils";
import { afterEach, describe, expect, it } from "bun:test";
import { stat } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { DAEMON_IDLE_EXIT_GRACE_ENV } from "../../src/daemon/protocol";
import { pidAlive, rejection, shProc, TestDaemon } from "../fixtures/daemon-proc-harness";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
/** Bun's exit code for a process killed by SIGKILL. */
const KILLED = 137;
const REAP_TIMEOUT_MS = 5_000;

let daemon: TestDaemon | undefined;

async function rootExists(root: string): Promise<boolean> {
	try {
		await stat(root);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

afterEach(async () => {
	const d = daemon;
	daemon = undefined;
	if (d && (await rootExists(d.root))) await d.dispose();
}, 60_000);

async function startDaemon(fault?: string, tracerPid?: number): Promise<TestDaemon> {
	// No idle exit: only the shutdown request ends a healthy daemon.
	const env: Record<string, string> = { [DAEMON_IDLE_EXIT_GRACE_ENV]: "-1", BUN_OPTIONS: "" };
	if (fault) {
		env.BUN_OPTIONS = `--preload=${path.join(FIXTURES, "daemon-fault-preload.ts")}`;
		env.PI_TEST_DAEMON_FAULT = fault;
	}
	if (tracerPid !== undefined) env.PI_TEST_DAEMON_TRACER_PID = String(tracerPid);
	daemon = (await TestDaemon.start({ env })).daemon;
	return daemon;
}

describe.skipIf(process.platform === "win32")("TestDaemon.dispose", () => {
	it("stops units that ignore SIGTERM and lets the daemon exit after its shutdown reply", async () => {
		const d = await startDaemon();
		const conn = await d.connect();
		const stubborn = shProc("trap '' TERM; echo armed; while :; do sleep 1; done", d.root, {
			ready: { log: "^armed$", timeoutMs: 5_000 },
		});
		// Each stop takes about a second, so six of them outlast one request's deadline.
		const pids: number[] = [];
		for (let i = 0; i < 6; i++) pids.push(...(await conn.openProc(`stubborn-${i}`, stubborn)).unit.pids);

		await d.dispose();

		expect({ exitCode: await d.exited, alive: pids.filter(pidAlive) }).toEqual({ exitCode: 0, alive: [] });
	}, 90_000);

	it("kills and reaps a daemon that stops after answering shutdown", async () => {
		const d = await startDaemon("stop-at-exit");

		await d.dispose();

		expect({ exitCode: await d.exited, rootExists: await rootExists(d.root) }).toEqual({
			exitCode: KILLED,
			rootExists: false,
		});
	}, 60_000);

	it("kills and reaps a daemon that stops before answering a cleanup request", async () => {
		const d = await startDaemon("stop-on-list");

		await d.dispose();

		expect(await d.exited).toBe(KILLED);
	}, 60_000);

	// node:test can mark this case skipped after the real attach attempt.
	test(
		"rejects when the daemon cannot be reaped",
		{ skip: process.platform !== "linux", timeout: 60_000 },
		async t => {
			// The tracer's own deadline releases the daemon even if dispose hangs.
			const tracer = Bun.spawn([process.execPath, path.join(FIXTURES, "ptrace-hold.ts")], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
				timeout: 45_000,
				killSignal: "SIGKILL",
			});
			let d: TestDaemon | undefined;
			let disposalAttempted = false;
			let exitCode: number | undefined;
			let skipReason: string | undefined;
			try {
				const stdout = tracer.stdout.getReader();
				const decoder = new TextDecoder();
				const ready = await withTimeout(stdout.read(), 5_000, "The tracer did not start");
				const readiness = decoder.decode(ready.value);
				if (readiness === "no libc\n") {
					skipReason = "libc.so.6 is unavailable";
					return;
				}
				expect(readiness).toBe("ready\n");

				d = await startDaemon("traceable", tracer.pid);
				tracer.stdin.write(String(d.pid));
				tracer.stdin.end();
				const reply = await withTimeout(stdout.read(), 5_000, "The tracer did not report its attach result");
				const attached = decoder.decode(reply.value);
				if (attached === "denied\n" || attached === "unavailable\n") {
					skipReason = attached === "denied\n" ? "ptrace denied the sibling attach" : "ptrace is unavailable";
					return;
				}
				expect(attached).toBe("attached\n");

				disposalAttempted = true;
				const error = await rejection(d.dispose());
				const exists = await rootExists(d.root);
				const status = await Bun.file(`/proc/${d.pid}/status`).text();
				expect({
					error,
					running: d.running,
					rootExists: exists,
					tracerPid: Number(/^TracerPid:\s+(\d+)$/m.exec(status)?.[1]),
				}).toEqual({
					error: expect.stringContaining("was not reaped"),
					running: true,
					rootExists: false,
					tracerPid: tracer.pid,
				});
			} finally {
				try {
					tracer.kill("SIGKILL");
					await withTimeout(tracer.exited, REAP_TIMEOUT_MS, "The tracer did not exit after SIGKILL");
				} finally {
					if (d) {
						try {
							if (!disposalAttempted) await d.dispose();
						} finally {
							exitCode = await withTimeout(
								d.exited,
								REAP_TIMEOUT_MS,
								"The daemon was not reaped after the tracer exited",
							);
						}
					}
				}
				if (skipReason) t.skip(skipReason);
			}
			expect(exitCode).toBe(0);
		},
	);
});
