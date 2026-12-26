import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileLock, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import * as daemonClients from "../../src/daemon/client";
import { daemonLockPath } from "../../src/daemon/paths";
import {
	DAEMON_DIR_ENV,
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
for (const retrack of ["repeated tracking", "shutdown probe"] as const) {
	it.skipIf(process.platform !== "linux")(
		`dispose never kills a replacement through ${retrack} or revisits retired identities`,
		async () => {
			const daemon = await IsolatedDaemon.create();
			let old: Bun.Subprocess | undefined;
			let replacement: Bun.Subprocess | undefined;
			try {
				old = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], {
					stdio: ["ignore", "ignore", "ignore"],
				});
				replacement = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], {
					stdio: ["ignore", "ignore", "ignore"],
				});
				if (retrack === "shutdown probe") {
					daemon.track((await daemonClients.daemonClient()).welcome.daemon.pid);
				}
				const oldPid = old.pid;
				const replacementPid = replacement.pid;
				const fromPid = Process.fromPid.bind(Process);
				let tracked: Process | null = null;
				let recycled = false;
				using _pin = spyOn(Process, "fromPid").mockImplementation(pid => {
					if (pid !== oldPid) return fromPid(pid);
					if (recycled) return fromPid(replacementPid);
					tracked = fromPid(pid);
					return tracked;
				});
				daemon.track(oldPid, process.pid);
				old.kill("SIGKILL");
				await old.exited;
				recycled = true;
				if (retrack === "repeated tracking") daemon.track(oldPid);
				const probeDaemon = daemonClients.probeDaemon;
				let probed = false;
				using _probe = spyOn(daemonClients, "probeDaemon").mockImplementationOnce(async options => {
					const probe = await probeDaemon(options);
					if (retrack === "shutdown probe") {
						if (!probe) throw new Error("The shutdown probe did not reach the real daemon");
						probed = true;
						probe.welcome.daemon.pid = oldPid;
					}
					return probe;
				});
				const kill = process.kill.bind(process);
				let numericSignals = 0;
				using _kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
					if (pid === oldPid) {
						numericSignals++;
						return kill(replacementPid, signal);
					}
					return kill(pid, signal);
				});
				const status = Process.prototype.status;
				let trackedChecks = 0;
				using _status = spyOn(Process.prototype, "status").mockImplementation(function (this: Process) {
					if (this === tracked) trackedChecks++;
					return status.call(this);
				});
				const signal = Process.prototype.signal;
				let signaledReplacement = false;
				using _signal = spyOn(Process.prototype, "signal").mockImplementation(function (this: Process, value) {
					const delivered = signal.call(this, value);
					if (this.pid === replacementPid && delivered) signaledReplacement = true;
					return delivered;
				});
				await daemon.dispose();
				if (signaledReplacement) await replacement.exited;
				const firstChecks = trackedChecks;
				expect(fromPid(replacementPid)?.status()).toBe(ProcessStatus.Running);
				expect(firstChecks).toBeGreaterThan(0);
				expect(probed).toBe(retrack === "shutdown probe");
				await daemon.dispose();
				expect(fromPid(replacementPid)?.status()).toBe(ProcessStatus.Running);
				expect(numericSignals).toBe(0);
				expect(trackedChecks).toBe(firstChecks);
			} finally {
				old?.kill("SIGKILL");
				replacement?.kill("SIGKILL");
				await old?.exited;
				await replacement?.exited;
				await daemon.dispose();
			}
		},
		30_000,
	);
}

for (const phase of ["environment read", "signal"] as const) {
	it.skipIf(process.platform !== "linux")(
		`dispose preserves a discovered process identity through ${phase}, without a numeric fallback`,
		async () => {
			const daemon = await IsolatedDaemon.create();
			let old: Bun.Subprocess | undefined;
			let replacement: Bun.Subprocess | undefined;
			try {
				old = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)", DAEMON_WORKER_ARG], {
					env: { ...process.env },
					stdio: ["ignore", "ignore", "ignore"],
				});
				replacement = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], {
					stdio: ["ignore", "ignore", "ignore"],
				});
				const oldChild = old;
				const oldPid = old.pid;
				const replacementPid = replacement.pid;
				const fromPid = Process.fromPid.bind(Process);
				let owner: Process | null = null;
				let recycled = false;
				let lookups = 0;
				using _pin = spyOn(Process, "fromPid").mockImplementation(pid => {
					if (pid !== oldPid) return fromPid(pid);
					lookups++;
					if (recycled) return fromPid(replacementPid);
					owner = fromPid(pid);
					return owner;
				});
				const readFile = fs.readFile;
				using _read = spyOn(fs, "readFile").mockImplementation((async (file: string, options: "utf8") => {
					const contents = await readFile(file, options);
					if (file === `/proc/${oldPid}/environ`) {
						oldChild.kill("SIGKILL");
						await oldChild.exited;
						recycled = true;
					}
					return contents;
				}) as typeof fs.readFile);
				const status = Process.prototype.status;
				using _status = spyOn(Process.prototype, "status").mockImplementation(function (this: Process) {
					if (this === owner && recycled && phase === "signal") return ProcessStatus.Running;
					return status.call(this);
				});
				const signal = Process.prototype.signal;
				let pinnedSignals = 0;
				using _signal = spyOn(Process.prototype, "signal").mockImplementation(function (this: Process, value) {
					if (this === owner) pinnedSignals++;
					return signal.call(this, value);
				});
				const kill = process.kill.bind(process);
				let numericSignals = 0;
				using _kill = spyOn(process, "kill").mockImplementation((pid, value) => {
					if (pid === oldPid) {
						numericSignals++;
						return kill(replacementPid, value);
					}
					return kill(pid, value);
				});
				await daemon.dispose();
				await daemon.dispose();
				expect(recycled).toBe(true);
				expect(fromPid(replacementPid)?.status()).toBe(ProcessStatus.Running);
				expect(numericSignals).toBe(0);
				expect(lookups).toBe(1);
				expect(pinnedSignals).toBe(phase === "signal" ? 1 : 0);
			} finally {
				old?.kill("SIGKILL");
				replacement?.kill("SIGKILL");
				await old?.exited;
				await replacement?.exited;
				await daemon.dispose();
			}
		},
		30_000,
	);
}

it.skipIf(process.platform !== "linux")(
	"dispose kills a candidate still stopped when its runtime dir is removed",
	async () => {
		const daemon = await IsolatedDaemon.create();
		let candidate: Bun.Subprocess | undefined;
		let successor: DaemonClient | undefined;
		try {
			const { cmd, cwd } = resolveWorkerSpawnCmd(DAEMON_WORKER_ARG);
			candidate = Bun.spawn(
				[cmd[0], "--preload", path.join(import.meta.dir, "../fixtures/daemon-candidate-gate.ts"), ...cmd.slice(1)],
				{
					cwd: cwd ?? daemon.dir,
					env: { ...process.env, [DAEMON_IDLE_EXIT_GRACE_ENV]: "3000" },
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					detached: true,
				},
			);
			const child = candidate;
			await waitFor(
				async () => /^State:\s+T/m.test(await fs.readFile(`/proc/${child.pid}/status`, "utf8")),
				"the candidate to stop before startup",
				5_000,
			);
			expect(candidate.exitCode).toBeNull();
			await daemon.dispose();
			let exited = false;
			const exit = candidate.exited.then(() => {
				exited = true;
				return true;
			});
			candidate.kill("SIGCONT");
			const previousDir = process.env[DAEMON_DIR_ENV];
			process.env[DAEMON_DIR_ENV] = daemon.dir;
			try {
				await waitFor(
					async () => {
						if (exited) return true;
						successor = await daemonClients.probeDaemon();
						if (!successor) return false;
						expect(successor.welcome.daemon.pid).toBe(child.pid);
						return true;
					},
					"the swept candidate to exit or the missed candidate to serve",
					5_000,
				);
				// The worker's scope watcher and idle grace use the platform clock in another process.
				const dead = await Promise.race([exit, Bun.sleep(6_000).then(() => false)]);
				expect(dead).toBe(true);
				expect(isAlive(candidate.pid)).toBe(false);
			} finally {
				if (previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
				else process.env[DAEMON_DIR_ENV] = previousDir;
			}
		} finally {
			successor?.close();
			if (candidate) {
				candidate.kill("SIGKILL");
				await candidate.exited;
			}
			await daemon.dispose();
		}
	},
	30_000,
);
