/**
 * Runs a real omp daemon in a private runtime dir for one test.
 *
 * `OMP_DAEMON_DIR` is the only seam the client and server share, so it is set
 * (and `OMP_DAEMON_TCP` cleared) for the duration of one test and restored by
 * `dispose()`, which also shuts the daemon down, kills any process the test
 * tracked and any daemon process of the dir, and removes the dir.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock, Process } from "@oh-my-pi/pi-natives";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import { daemonLockPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, DAEMON_WORKER_ARG } from "../../src/daemon/protocol";

const TEARDOWN_TIMEOUT_MS = 10_000;

/** Poll `probe` until it returns a truthy value; throws naming `what` after `timeoutMs`. */
export async function waitFor<T>(
	probe: () => T | undefined | null | false | Promise<T | undefined | null | false>,
	what: string,
	timeoutMs = 20_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
		await Bun.sleep(25);
	}
}

/** Whether `pid` names a live (or not yet reaped) process. */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Whether a daemon currently holds this runtime dir's single-instance lock. */
export function daemonLockHeld(): boolean {
	return FileLock.isHeld(daemonLockPath());
}

/** Daemon processes, whichever client started them, whose environment names `dir`. Reads `/proc`: Linux only. */
async function daemonProcessesOf(dir: string): Promise<Process[]> {
	if (process.platform !== "linux") return [];
	const marker = `${DAEMON_DIR_ENV}=${dir}`;
	const owners: Process[] = [];
	for (const entry of await fs.readdir("/proc")) {
		const pid = Number(entry);
		if (!Number.isInteger(pid) || pid === process.pid) continue;
		try {
			const owner = Process.fromPid(pid);
			if (!owner || owner.status() !== "running" || !owner.args().includes(DAEMON_WORKER_ARG)) continue;
			const environ = await fs.readFile(`/proc/${pid}/environ`, "utf8");
			if (environ.split("\0").includes(marker) && owner.status() === "running") owners.push(owner);
		} catch {
			// Exited meanwhile, or not ours to read.
		}
	}
	return owners;
}

export class IsolatedDaemon {
	readonly dir: string;
	readonly #previousDir: string | undefined;
	readonly #previousTcp: string | undefined;
	readonly #tracked = new Map<number, Process>();

	private constructor(dir: string, previousDir: string | undefined, previousTcp: string | undefined) {
		this.dir = dir;
		this.#previousDir = previousDir;
		this.#previousTcp = previousTcp;
	}

	static async create(): Promise<IsolatedDaemon> {
		// Short base: the endpoint is a Unix socket under this dir.
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-dmn-"));
		const previousDir = process.env[DAEMON_DIR_ENV];
		const previousTcp = process.env[DAEMON_TCP_ENV];
		await closeDaemonClient();
		process.env[DAEMON_DIR_ENV] = dir;
		delete process.env[DAEMON_TCP_ENV];
		return new IsolatedDaemon(dir, previousDir, previousTcp);
	}

	/** An isolated running daemon for clients that can probe but must not auto-start it. */
	static async running(): Promise<IsolatedDaemon> {
		const harness = await IsolatedDaemon.create();
		try {
			harness.track((await daemonClient()).welcome.daemon.pid);
			return harness;
		} catch (error) {
			await harness.dispose();
			throw error;
		}
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.dispose();
	}

	/** Processes to kill on teardown if they are still alive (daemon, units). */
	track(...pids: number[]): void {
		for (const pid of pids) {
			if (pid === process.pid || this.#tracked.has(pid)) continue;
			const target = Process.fromPid(pid);
			if (target && target.status() === "running") this.#tracked.set(pid, target);
		}
	}

	async dispose(): Promise<void> {
		try {
			await closeDaemonClient();
			// A dispose that outlived its test must never reach another test's daemon,
			// or the user's: the probe follows the env, so only probe while it is ours.
			const probe = process.env[DAEMON_DIR_ENV] === this.dir ? await probeDaemon() : undefined;
			if (probe) {
				this.track(probe.welcome.daemon.pid);
				try {
					await probe.request({ op: "shutdown" });
				} catch {
					// Killed below.
				} finally {
					probe.close();
				}
			}
			const deadline = Date.now() + TEARDOWN_TIMEOUT_MS;
			while (process.env[DAEMON_DIR_ENV] === this.dir && daemonLockHeld() && Date.now() < deadline) {
				await Bun.sleep(25);
			}
			// A client that hears nothing from a fresh daemon within RESPAWN_MS spawns another candidate
			// (src/daemon/client.ts). One still starting takes the lock freed above and serves this dir on.
			const targets = [...this.#tracked.values()];
			this.#tracked.clear();
			const discovered = await daemonProcessesOf(this.dir);
			for (const target of [...targets, ...discovered]) {
				if (target.pid !== process.pid && target.status() === "running") {
					target.signal(os.constants.signals.SIGKILL);
				}
			}
		} finally {
			this.#tracked.clear();
			if (process.env[DAEMON_DIR_ENV] === this.dir) {
				if (this.#previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
				else process.env[DAEMON_DIR_ENV] = this.#previousDir;
				if (this.#previousTcp !== undefined) process.env[DAEMON_TCP_ENV] = this.#previousTcp;
			}
			await fs.rm(this.dir, { recursive: true, force: true });
		}
	}
}
