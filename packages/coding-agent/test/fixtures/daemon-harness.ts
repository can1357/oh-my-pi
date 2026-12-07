/**
 * Runs a real omp daemon in a private runtime dir for one test.
 *
 * `OMP_DAEMON_DIR` is the only seam the client and server share, so it is set
 * (and `OMP_DAEMON_TCP` cleared) for the duration of one test and restored by
 * `dispose()`, which also shuts the daemon down, kills any process the test
 * tracked and every daemon started for the dir, and removes the dir.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock, listProcessesWithEnvPrefix, Process } from "@oh-my-pi/pi-natives";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import { daemonLockPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, DAEMON_WORKER_ARG, type DaemonClient } from "../../src/daemon/protocol";
import { resolveWorkerSpawnCmd, workerEnvFromParent } from "../../src/subprocess/worker-client";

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

/**
 * SIGKILL every daemon process started for `dir`, tracked or not. A client that cannot dial spawns
 * another daemon every second until one answers, so on a loaded machine a test can start daemons
 * nobody tracked; one that starts after `dir` is removed makes it again and takes its free lock. Each
 * has `dir` in its environment; where no process environment is readable (Windows) this finds none.
 */
function killDaemonsOf(dir: string): void {
	for (const daemon of listProcessesWithEnvPrefix(DAEMON_DIR_ENV, dir)) {
		if (daemon.envValue !== dir || !daemon.command.split(" ").includes(DAEMON_WORKER_ARG)) continue;
		Process.fromPid(daemon.pid)?.signal(os.constants.signals.SIGKILL);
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

	/**
	 * How long {@link dispose} may take, and so the timeout an afterEach that calls it needs (bun gives
	 * a hook 5 s by default). The shutdown request and the lock wait end TEARDOWN_TIMEOUT_MS after
	 * dispose() starts. The probe is not cut short: it gives up by itself after a 250 ms dial and a
	 * 10 s hello, so it can end just after that deadline. The other 5 s cover that, the client close,
	 * the kills and the removal of the dir.
	 */
	static readonly DISPOSE_TIMEOUT_MS = TEARDOWN_TIMEOUT_MS + 5_000;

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

	/** Processes to kill on teardown if they are still alive (daemon, units). */
	track(...pids: number[]): void {
		for (const pid of pids) this.#pids.add(pid);
	}

	/**
	 * The process-shared {@link daemonClient}, connected to a daemon this harness started and waited
	 * for. A client gives a daemon it spawns 10 s to answer, and a loaded machine can take longer to
	 * start one: a test whose subject is not the start connects here instead, so the start is bounded
	 * by the test's own timeout and fails at once if the daemon exits first.
	 */
	async client(): Promise<DaemonClient> {
		const keep = await this.#start();
		try {
			const connected = await daemonClient();
			this.track(connected.welcome.daemon.pid);
			return connected;
		} finally {
			keep.close();
		}
	}

	/**
	 * Start this dir's daemon as a client does, detached in a session of its own, and wait until it
	 * answers. The returned connection keeps the daemon from idling out until it is closed.
	 */
	async #start(): Promise<DaemonClient> {
		const spawn = resolveWorkerSpawnCmd(DAEMON_WORKER_ARG);
		const daemon = Bun.spawn(spawn.cmd, {
			cwd: spawn.cwd ?? this.dir,
			env: workerEnvFromParent(),
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			detached: true,
		});
		this.track(daemon.pid);
		for (;;) {
			const probe = await probeDaemon();
			if (probe) return probe;
			if (daemon.exitCode !== null || daemon.signalCode !== null) {
				throw new Error(`The daemon exited (${daemon.exitCode ?? daemon.signalCode}) before it answered`);
			}
			await Bun.sleep(25);
		}
	}

	async dispose(): Promise<void> {
		// One deadline for the shutdown request and the lock wait: a daemon that does not answer
		// must not hold the teardown for the request's own 30 s timeout first.
		const deadline = Date.now() + TEARDOWN_TIMEOUT_MS;
		try {
			await closeDaemonClient();
			// A dispose that outlived its test must never reach another test's daemon,
			// or the user's: the probe follows the env, so only probe while it is ours.
			const probe = process.env[DAEMON_DIR_ENV] === this.dir ? await probeDaemon() : undefined;
			if (probe) {
				this.#pids.add(probe.welcome.daemon.pid);
				try {
					await probe.request({ op: "shutdown" }, AbortSignal.timeout(Math.max(0, deadline - Date.now())));
				} catch {
					// Killed below.
				} finally {
					probe.close();
				}
			}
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
			killDaemonsOf(this.dir);
			await fs.rm(this.dir, { recursive: true, force: true });
		}
	}
}
