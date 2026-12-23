import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import * as daemonClients from "../../src/daemon/client";
import { daemonLockPath } from "../../src/daemon/paths";
import {
	DAEMON_IDLE_EXIT_GRACE_ENV,
	DAEMON_WORKER_ARG,
	type DaemonClient,
	type DaemonOp,
	type DaemonResult,
} from "../../src/daemon/protocol";
import { resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

// A losing candidate exits after one lock attempt, so it must stay stopped until shutdown frees the lock.
it.skipIf(process.platform !== "linux")(
	"dispose leaves no daemon serving its dir, not even a candidate that was still starting",
	async () => {
		await using daemon = await IsolatedDaemon.create();
		const lockPath = daemonLockPath();
		expect(lockPath).toBe(path.join(daemon.dir, "daemon.lock"));
		const { cmd, cwd } = resolveWorkerSpawnCmd(DAEMON_WORKER_ARG);
		const options = {
			cwd: cwd ?? daemon.dir,
			env: { ...process.env, [DAEMON_IDLE_EXIT_GRACE_ENV]: "60000" },
			stdin: "ignore" as const,
			stdout: "ignore" as const,
			stderr: "ignore" as const,
		};
		const original = Bun.spawn(cmd, options);
		daemon.track(original.pid);
		const probeDaemon = daemonClients.probeDaemon;
		const first = await waitFor(() => probeDaemon(), "the original daemon to serve", 5_000);
		try {
			expect(first.welcome.daemon.pid).toBe(original.pid);
			expect(FileLock.isHeld(lockPath)).toBe(true);
		} finally {
			first.close();
		}
		const candidate = Bun.spawn(
			[cmd[0], "--preload", path.join(import.meta.dir, "../fixtures/daemon-candidate-gate.ts"), ...cmd.slice(1)],
			// gVisor hangs up a whole process group that holds a stopped member when another member exits, the test
			// runner included, so the stopped candidate gets a session of its own.
			{ ...options, detached: true },
		);
		let successor: DaemonClient | undefined;
		try {
			await waitFor(
				async () => /^State:\s+T/m.test(await fs.readFile(`/proc/${candidate.pid}/status`, "utf8")),
				"the candidate to stop before startup",
				5_000,
			);
			expect(candidate.exitCode).toBeNull();
			expect(FileLock.isHeld(lockPath)).toBe(true);
			let handoff: Promise<unknown> | undefined;
			using _probe = spyOn(daemonClients, "probeDaemon").mockImplementationOnce(async options => {
				const probe = await probeDaemon(options);
				if (!probe) throw new Error("The original daemon stopped before the shutdown probe");
				expect(probe.welcome.daemon.pid).toBe(original.pid);
				const request = probe.request.bind(probe);
				const requestGate = spyOn(probe, "request");
				requestGate.mockImplementationOnce(
					<O extends DaemonOp>(operation: O, signal?: AbortSignal): Promise<DaemonResult<O["op"]>> => {
						requestGate.mockRestore();
						// dispose() swallows a failed shutdown request; the case rethrows this promise's error below.
						const handled = (async () => {
							expect(operation.op).toBe("shutdown");
							const result = await request(operation, signal);
							await waitFor(() => !FileLock.isHeld(lockPath), "shutdown to release the fixture lock", 5_000);
							expect(candidate.exitCode).toBeNull();
							candidate.kill("SIGCONT");
							// Do not let dispose advance to its process sweep until this real worker owns the same lock.
							successor = await waitFor(() => probeDaemon(), "the candidate to serve the fixture dir", 5_000);
							expect(successor.welcome.daemon.pid).toBe(candidate.pid);
							expect(FileLock.isHeld(lockPath)).toBe(true);
							return result;
						})();
						handoff = handled;
						return handled;
					},
				);
				return probe;
			});
			await daemon.dispose();
			expect(handoff).toBeDefined();
			await handoff;
			// kill(pid, 0) still finds an unreaped child, and dispose() does not wait for the processes it kills: wait
			// for this child's exit, bounded only so a candidate that dispose missed fails the case.
			const exited = await Promise.race([candidate.exited.then(() => true), Bun.sleep(5_000).then(() => false)]);
			expect(exited).toBe(true);
			expect(isAlive(candidate.pid)).toBe(false);
		} finally {
			successor?.close();
			candidate.kill("SIGKILL");
			await candidate.exited;
		}
	},
	30_000,
);
