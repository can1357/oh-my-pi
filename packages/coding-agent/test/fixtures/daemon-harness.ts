/**
 * Runs a real omp daemon in a private runtime dir for one test.
 *
 * `OMP_DAEMON_DIR` is the only seam the client and server share, so it is set
 * (and `OMP_DAEMON_TCP` cleared) for the duration of one test and restored by
 * `dispose()`, which also shuts the daemon down, kills any process the test
 * tracked, and removes the dir.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import { daemonLockPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient } from "../../src/daemon/protocol";
import { tryAcquireSessionLease } from "../../src/session/session-storage";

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

export class IsolatedDaemon {
	readonly dir: string;
	readonly #previousDir: string | undefined;
	readonly #previousTcp: string | undefined;
	readonly #pids = new Set<number>();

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

	/** Connect (starting the daemon if needed), track its pid, and return the client. */
	async peer(): Promise<DaemonClient> {
		const peer = await daemonClient();
		this.track(peer.welcome.daemon.pid);
		return peer;
	}

	/** Kill the daemon, wait for lease loss, and disconnect; the daemon stays down. */
	async stop(): Promise<void> {
		if (process.env[DAEMON_DIR_ENV] === this.dir) await this.#stopOwnedDaemon();
	}

	async #stopOwnedDaemon(): Promise<number | undefined> {
		try {
			const probe = await probeDaemon({ strict: true });
			if (!probe) return;
			const pid = probe.welcome.daemon.pid;
			probe.close();
			if (process.env[DAEMON_DIR_ENV] !== this.dir) return;
			this.track(pid);
			const witness = tryAcquireSessionLease(Bun.randomUUIDv7());
			if (!witness) throw new Error("Could not acquire a restart witness");
			try {
				try {
					process.kill(pid, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
				await waitFor(() => {
					try {
						witness.assertHeld();
						return false;
					} catch (error) {
						if (error instanceof Error && error.message.includes("connection was lost")) return true;
						throw error;
					}
				}, "lease connection loss");
			} finally {
				witness.release();
			}
			return pid;
		} finally {
			if (process.env[DAEMON_DIR_ENV] === this.dir) await closeDaemonClient();
		}
	}

	/** Kill the daemon, wait for lease loss, optionally act while stopped, then reconnect. */
	async restart(whileStopped?: () => Promise<void>): Promise<DaemonClient> {
		if (process.env[DAEMON_DIR_ENV] !== this.dir) throw new Error("Cannot restart daemon in a different harness");
		const stopped = await this.#stopOwnedDaemon();
		if (stopped === undefined) throw new Error("No running test daemon to restart");
		await whileStopped?.();
		if (process.env[DAEMON_DIR_ENV] !== this.dir) throw new Error("Cannot restart daemon in a different harness");
		const client = await this.peer();
		if (client.welcome.daemon.pid === stopped) throw new Error("Restart did not replace the test daemon");
		return client;
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.dispose();
	}

	/** Processes to kill on teardown if they are still alive (daemon, units). */
	track(...pids: number[]): void {
		for (const pid of pids) this.#pids.add(pid);
	}

	async dispose(): Promise<void> {
		try {
			if (process.env[DAEMON_DIR_ENV] === this.dir) await closeDaemonClient();
			// A dispose that outlived its test must never reach another test's daemon,
			// or the user's: the probe follows the env, so only probe while it is ours.
			const probe = process.env[DAEMON_DIR_ENV] === this.dir ? await probeDaemon() : undefined;
			if (probe) {
				this.#pids.add(probe.welcome.daemon.pid);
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
			for (const pid of this.#pids) {
				if (pid !== process.pid && isAlive(pid)) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						// Exited meanwhile.
					}
				}
			}
		} finally {
			if (process.env[DAEMON_DIR_ENV] === this.dir) {
				if (this.#previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
				else process.env[DAEMON_DIR_ENV] = this.#previousDir;
				if (this.#previousTcp !== undefined) process.env[DAEMON_TCP_ENV] = this.#previousTcp;
			}
			await fs.rm(this.dir, { recursive: true, force: true });
		}
	}
}
