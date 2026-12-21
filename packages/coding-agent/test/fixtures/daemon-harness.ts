/**
 * Runs a real omp daemon in a private runtime dir for one test.
 *
 * `OMP_DAEMON_DIR` is the only seam the client and server share, so it is set
 * (and `OMP_DAEMON_TCP` cleared) for the duration of one test and restored by
 * `dispose()`, which also shuts the daemon down, kills any process the test
 * tracked and every daemon started for the dir, waits until those exited, and
 * removes the dir.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock, listProcessesWithEnvPrefix, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { filterChildShellEnv, isEnoent } from "@oh-my-pi/pi-utils";
import { getDotenvProjectDir } from "@oh-my-pi/pi-utils/dotenv-pin";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import { daemonLockPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, DAEMON_WORKER_ARG, type DaemonClient } from "../../src/daemon/protocol";
import { resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import { writeFileAtomically } from "../../src/utils/atomic-file";

const TEARDOWN_TIMEOUT_MS = 10_000;
/** How long dispose() waits for the processes it killed to exit before it removes the dir. */
const KILLED_EXIT_TIMEOUT_MS = 3_000;
/** Allowed skew between a recorded and an observed start time: `isSameProcess` (src/daemon/children.ts) allows it. */
const START_TIME_TOLERANCE_MS = 1_000;
/** Under a test's daemon dir: the launch records of {@link recordLaunchedDaemons}, one per write. */
const LAUNCH_RECORDS_DIR = "test-launches";

/** A daemon in a launch record: its pid, and its start time, which tells a reused pid apart. */
interface LaunchedDaemon {
	pid: number;
	startedAt: number;
}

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
 * The daemon processes this process started, directly or through a process it started that still
 * runs. On Windows a daemon a client spawns is a child of the client's process: Windows records the
 * process that called CreateProcess as the parent of one that broke away from its jobs
 * (`spawnBreakaway`). On Linux and macOS `spawnBreakaway` double-forks, so a client's daemons leave
 * the tree and the walk finds only those {@link IsolatedDaemon.client} started.
 */
function descendantDaemons(): Process[] {
	const daemons: Process[] = [];
	const visit = (parent: Process): void => {
		for (const child of parent.children()) {
			if (child.args().includes(DAEMON_WORKER_ARG)) daemons.push(child);
			visit(child);
		}
	};
	const self = Process.fromPid(process.pid);
	if (self) visit(self);
	return daemons;
}

/**
 * Record the daemons this process launched in the test's daemon dir, for
 * {@link IsolatedDaemon.dispose}. A process a test starts that can launch daemons (it runs a client
 * that spawns them) calls it right before it reports to the test: on Windows, where no process
 * environment is readable, its daemons are found only as its descendants, which they stop being once
 * it exits or the test kills it. Each call writes a file of its own and publishes it whole.
 */
export async function recordLaunchedDaemons(): Promise<void> {
	const dir = process.env[DAEMON_DIR_ENV];
	if (!dir) throw new Error(`${DAEMON_DIR_ENV} names no test daemon dir to record launched daemons in`);
	const launched: LaunchedDaemon[] = [];
	for (const daemon of descendantDaemons()) {
		const startedAt = daemon.startTime();
		// No start time: it exited after the walk found it.
		if (startedAt !== null) launched.push({ pid: daemon.pid, startedAt });
	}
	if (launched.length === 0) return;
	const records = path.join(dir, LAUNCH_RECORDS_DIR);
	await fs.mkdir(records, { recursive: true });
	await writeFileAtomically(
		path.join(records, `${process.pid}-${crypto.randomUUID()}.json`),
		JSON.stringify(launched),
	);
}

/** The daemons recorded in `dir` by {@link recordLaunchedDaemons} that still run. */
async function recordedDaemons(dir: string): Promise<Process[]> {
	const records = path.join(dir, LAUNCH_RECORDS_DIR);
	let names: string[];
	try {
		names = await fs.readdir(records);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const daemons: Process[] = [];
	for (const name of names) {
		// Not published yet: its launcher still runs, so the walk reaches its daemons, or it was killed
		// while it wrote the record, before it reported.
		if (!name.endsWith(".json")) continue;
		const launched = (await Bun.file(path.join(records, name)).json()) as LaunchedDaemon[];
		for (const { pid, startedAt } of launched) {
			// Null: the pid names another process now, or no daemon.
			const daemon = openDaemon(pid, startedAt);
			if (daemon) daemons.push(daemon);
		}
	}
	return daemons;
}

/**
 * The daemon `pid` names, if it is the process that started at `startedAt`, as a launch record or the
 * process list saw it: the one reference opened is the one checked and the one returned. A pid passes
 * to another process only after its own process exited, so a start time that still matches once the
 * reference is open shows that it pins the process seen, and a signal through it reaches no other.
 * The args are the process's own, read through that reference.
 */
function openDaemon(pid: number, startedAt: number): Process | null {
	const daemon = Process.fromPid(pid);
	if (!daemon) return null;
	const observed = daemon.startTime();
	if (observed === null || Math.abs(observed - startedAt) > START_TIME_TOLERANCE_MS) return null;
	return daemon.args().includes(DAEMON_WORKER_ARG) ? daemon : null;
}

/**
 * SIGKILL each of `known` and every daemon process started for `dir`, tracked or not, and wait until
 * each exited, for at most KILLED_EXIT_TIMEOUT_MS: a kill only starts the exit (on Windows
 * `TerminateProcess` returns before the process is gone), and a daemon that still runs holds its
 * database files and its cwd in `dir` open. A client that cannot dial spawns another daemon every
 * second until one answers, so on a loaded machine a test can start daemons nobody tracked; one that
 * starts after `dir` is removed makes it again and takes its free lock. Three sources find them. On
 * Linux and macOS each has `dir` in its environment, which the process list reads whoever parents
 * the daemon; where no process environment is readable (Windows) that list is empty. `known` holds,
 * beside the processes the test tracked, the daemons this process started while `dir` was set that
 * are still in its tree ({@link descendantDaemons}), on Windows among them each the client spawned,
 * as the client runs in this process, and those a launcher process the test started recorded in
 * `dir` ({@link recordedDaemons}), which the walk no longer reaches once that launcher exited. Each
 * is signalled and waited on through the one reference its source checked. One still running after
 * the wait fails the teardown, naming its pid, before `dir` is removed: removing it under a live
 * daemon would only trade this failure for one in a later test.
 */
async function killDaemonsOf(dir: string, known: readonly Process[]): Promise<void> {
	const processes = [...known];
	for (const listed of listProcessesWithEnvPrefix(DAEMON_DIR_ENV, dir)) {
		if (listed.envValue !== dir) continue;
		const daemon = openDaemon(listed.pid, listed.startedAt);
		if (daemon) processes.push(daemon);
	}
	for (const target of processes) target.signal(os.constants.signals.SIGKILL);
	const exited = await Promise.all(processes.map(target => target.waitForExit({ timeoutMs: KILLED_EXIT_TIMEOUT_MS })));
	const alive = processes.filter((_, i) => !exited[i]).map(target => target.pid);
	if (alive.length > 0) {
		throw new Error(
			`Daemon processes of ${dir} still ran ${KILLED_EXIT_TIMEOUT_MS}ms after SIGKILL: ${alive.join(", ")}`,
		);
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
	/** The processes {@link track} opened, each signalled through that reference on teardown. */
	readonly #tracked: Process[] = [];
	/** The daemons this process had started, by pid, when create() set the dir: none is the dir's. */
	readonly #earlierDaemons: ReadonlyMap<number, Process>;

	/**
	 * How long {@link dispose} may take, and so the timeout an afterEach that calls it needs (bun gives
	 * a hook 5 s by default). The shutdown request and the lock wait end TEARDOWN_TIMEOUT_MS after
	 * dispose() starts. The probe is not cut short: it gives up by itself after a 250 ms dial and a
	 * 10 s hello, so it can end just after that deadline. The other 5 s cover that, the client close,
	 * the kills, the wait of at most KILLED_EXIT_TIMEOUT_MS for the killed processes to exit and the
	 * removal of the dir.
	 */
	static readonly DISPOSE_TIMEOUT_MS = TEARDOWN_TIMEOUT_MS + 5_000;

	/**
	 * Timeout of a hook that starts the daemon. The hook's own timeout is the only limit on that start
	 * ({@link client}), and the 5 s bun gives a hook by default can be too short on a loaded machine.
	 */
	static readonly SETUP_TIMEOUT_MS = 30_000;

	/** Timeout of a test whose body disposes an IsolatedDaemon: bun's default 5 s, and what dispose() may take. */
	static readonly DISPOSING_TEST_TIMEOUT_MS = 5_000 + IsolatedDaemon.DISPOSE_TIMEOUT_MS;

	private constructor(
		dir: string,
		previousDir: string | undefined,
		previousTcp: string | undefined,
		earlierDaemons: ReadonlyMap<number, Process>,
	) {
		this.dir = dir;
		this.#previousDir = previousDir;
		this.#previousTcp = previousTcp;
		this.#earlierDaemons = earlierDaemons;
	}

	static async create(): Promise<IsolatedDaemon> {
		// Short base: the endpoint is a Unix socket under this dir.
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-dmn-"));
		const previousDir = process.env[DAEMON_DIR_ENV];
		const previousTcp = process.env[DAEMON_TCP_ENV];
		await closeDaemonClient();
		// Read in the tick that sets the env, so a daemon started later is not among them.
		const earlierDaemons = new Map(descendantDaemons().map(daemon => [daemon.pid, daemon]));
		process.env[DAEMON_DIR_ENV] = dir;
		delete process.env[DAEMON_TCP_ENV];
		return new IsolatedDaemon(dir, previousDir, previousTcp, earlierDaemons);
	}

	/** An isolated running daemon for clients that can probe but must not auto-start it. */
	static async running(): Promise<IsolatedDaemon> {
		const harness = await IsolatedDaemon.create();
		try {
			await harness.client();
			return harness;
		} catch (error) {
			await harness.dispose();
			throw error;
		}
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.dispose();
	}

	/**
	 * The daemons this process started since create() set the dir: its descendant daemons but those
	 * it had started before. A pid of one of those that exited since may name a new daemon.
	 */
	#startedDaemons(): Process[] {
		return descendantDaemons().filter(
			daemon => this.#earlierDaemons.get(daemon.pid)?.status() !== ProcessStatus.Running,
		);
	}

	/**
	 * Processes to kill on teardown if they are still alive (daemon, units). Each is opened here, as
	 * the caller just saw it, and teardown signals and waits on that reference: by then the pid may
	 * name another process.
	 */
	track(...pids: number[]): void {
		for (const pid of pids) {
			if (pid === process.pid) continue;
			const tracked = Process.fromPid(pid);
			if (tracked) this.#tracked.push(tracked);
		}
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
	 * Start this dir's daemon with the client's command, cwd and environment, detached in a session of
	 * its own, and wait until it answers. Unlike the client's double fork it stays this process's
	 * child, so the start fails at once if it exits first. The returned connection keeps the daemon
	 * from idling out until it is closed.
	 */
	async #start(): Promise<DaemonClient> {
		const spawn = resolveWorkerSpawnCmd(DAEMON_WORKER_ARG);
		const daemon = Bun.spawn(spawn.cmd, {
			cwd: spawn.cwd ?? this.dir,
			env: filterChildShellEnv(Bun.env, getDotenvProjectDir()),
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			detached: true,
		});
		// Opened at once: the pid can name another process only once this process reaped its child.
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
				this.track(probe.welcome.daemon.pid);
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
		} finally {
			// Once another test set its own dir, a daemon started since may be that test's: the
			// descendants are this dir's only while the env still names it.
			const started = process.env[DAEMON_DIR_ENV] === this.dir ? this.#startedDaemons() : [];
			if (process.env[DAEMON_DIR_ENV] === this.dir) {
				if (this.#previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
				else process.env[DAEMON_DIR_ENV] = this.#previousDir;
				if (this.#previousTcp !== undefined) process.env[DAEMON_TCP_ENV] = this.#previousTcp;
			}
			await killDaemonsOf(this.dir, [...this.#tracked, ...started, ...(await recordedDaemons(this.dir))]);
			await fs.rm(this.dir, { recursive: true, force: true });
		}
	}
}
