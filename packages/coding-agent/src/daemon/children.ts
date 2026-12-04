/**
 * {@link ManagedChild} over native raw fds: the daemon owns the pipe ends as
 * plain file descriptors, so a child keeps running and stays reachable across
 * an in-place `execReplace` of the daemon.
 */
import { FdStream, Process, reapChild, spawnRaw } from "@oh-my-pi/pi-natives";
import { isPidAlive, logger } from "@oh-my-pi/pi-utils";
import type { ChildExit, ChildSpawn, ManagedChild, ManagedChildState } from "./module";

/** How long a reaped child's pipes get to deliver output written right before its exit. */
const OUTPUT_DRAIN_GRACE_MS = 2_000;

/** Allowed skew between a recorded and an observed process start time. */
const START_TIME_TOLERANCE_MS = 1_000;

/** Start time of a live `pid` (ms since epoch), or undefined when it is gone or unknown. */
export function processStartTime(pid: number): number | undefined {
	return Process.fromPid(pid)?.startTime() ?? undefined;
}

/** Whether the running `target` started at `startedAt`, within the tolerance; an unknown start matches any. */
function startedAround(target: Process, startedAt: number | undefined): boolean {
	if (startedAt === undefined) return true;
	const observed = target.startTime();
	return observed !== null && Math.abs(observed - startedAt) <= START_TIME_TOLERANCE_MS;
}

/** Whether `pid` is alive and is still the process that started at `startedAt`. */
export function isSameProcess(pid: number, startedAt: number | undefined): boolean {
	const target = Process.fromPid(pid);
	return target !== null && target.status() === "running" && startedAround(target, startedAt);
}

/**
 * What pins a recorded pid to one process: its `Process.startMark()`, `null` when the daemon that
 * recorded the pid could not read the mark, and its start time. A record of a daemon from before
 * marks carries only the start time, and no `startMark` at all.
 */
export interface ProcessPin {
	startMark?: string | null;
	startedAt?: number;
}

/** What a recorded pid names now; `process` is the pinned reference to signal it through. */
export type PinnedProcess =
	| { state: "same"; process: Process }
	| { state: "gone" }
	| { state: "unverified"; reason: string };

/**
 * `target.startMark()`, or `null` when the loaded addon's `Process` has no `startMark`: an addon built before marks,
 * which a checkout loads beside this code until `bun run build:native` rebuilds it (a workspace load skips the release
 * check). Its marks cannot be read, as on a host that hides them.
 */
export function startMarkOf(target: Process): string | null {
	return typeof target.startMark === "function" ? target.startMark() : null;
}

/**
 * The process `pin` recorded at `pid`, if it still runs. A pin with a mark is compared exactly: no
 * wall-clock step moves a mark, and a process that reused the pid within the same second has another.
 * Only a record from before marks is compared by its start time. A live pid that cannot be pinned (no
 * descriptor left), whose mark cannot be read, whose mark could not be read when it was recorded, or
 * whose pin holds neither value is `unverified`: neither gone nor safe to signal.
 */
export function verifyProcess(pid: number | undefined, pin: ProcessPin): PinnedProcess {
	if (pid === undefined) return { state: "gone" };
	const target = Process.fromPid(pid);
	if (!target) return isPidAlive(pid) ? { state: "unverified", reason: "it cannot be pinned" } : { state: "gone" };
	if (target.status() !== "running") return { state: "gone" };
	if (pin.startMark === null) {
		// Its start time would match whatever took the pid within the tolerance, so only a mark pins it.
		return { state: "unverified", reason: "its start mark could not be read when it was recorded" };
	}
	if (pin.startMark === undefined) {
		// Nothing was recorded to compare: the process at the pid now may be anyone's.
		if (pin.startedAt === undefined) {
			return { state: "unverified", reason: "its record has neither a start mark nor a start time" };
		}
		return startedAround(target, pin.startedAt) ? { state: "same", process: target } : { state: "gone" };
	}
	const mark = startMarkOf(target);
	if (mark === null) {
		return target.status() === "running"
			? { state: "unverified", reason: "its start mark cannot be read" }
			: { state: "gone" };
	}
	return mark === pin.startMark ? { state: "same", process: target } : { state: "gone" };
}

/** Output delivered to a sink, buffered until the sink is attached. */
class OutputChannel {
	#sink: ((chunk: Uint8Array) => void) | undefined;
	#pending: Uint8Array[] = [];

	push(chunk: Uint8Array): void {
		if (this.#sink) this.#sink(chunk);
		else this.#pending.push(chunk);
	}

	attach(sink: (chunk: Uint8Array) => void): void {
		if (this.#sink) throw new Error("Output sink already attached");
		this.#sink = sink;
		const pending = this.#pending;
		this.#pending = [];
		for (const chunk of pending) sink(chunk);
	}
}

// The pause pair is Unix-only in the natives; Windows never re-execs, so there is nothing to pause.
function pauseStream(stream: FdStream): Promise<void> {
	return typeof stream.pause === "function" ? stream.pause() : Promise.resolve();
}

function resumeStream(stream: FdStream): void {
	if (typeof stream.resume === "function") stream.resume();
}

class RawManagedChild implements ManagedChild {
	readonly pid: number;
	readonly exited: Promise<ChildExit>;
	readonly #startedAt: number;
	readonly #startMark: string | null | undefined;
	readonly #fds: { stdin: number; stdout: number; stderr: number };
	readonly #stdin: FdStream;
	readonly #stdoutStream: FdStream;
	readonly #stderrStream: FdStream;
	readonly #stdout = new OutputChannel();
	readonly #stderr = new OutputChannel();
	#done = false;
	#inputClosed = false;

	constructor(state: ManagedChildState) {
		this.pid = state.pid;
		this.#startedAt = state.startedAt;
		this.#startMark = state.startMark;
		this.#fds = { stdin: state.stdin, stdout: state.stdout, stderr: state.stderr };
		const { pid, startedAt, startMark } = state;
		const stdin = new FdStream(state.stdin);
		this.#stdin = stdin;
		const stdout = new FdStream(state.stdout);
		const stderr = new FdStream(state.stderr);
		this.#stdoutStream = stdout;
		this.#stderrStream = stderr;
		const stdoutClosed = Promise.withResolvers<void>();
		const stderrClosed = Promise.withResolvers<void>();
		stdout.start(
			chunk => this.#stdout.push(chunk),
			() => stdoutClosed.resolve(),
		);
		stderr.start(
			chunk => this.#stderr.push(chunk),
			() => stderrClosed.resolve(),
		);
		this.exited = (async (): Promise<ChildExit> => {
			let exit: ChildExit;
			try {
				const result = await reapChild(pid);
				exit = { exitCode: result.exitCode ?? undefined, signal: result.signal ?? undefined };
			} catch (error) {
				logger.debug("reapChild failed; polling the process instead", {
					pid,
					error: error instanceof Error ? error.message : String(error),
				});
				while (verifyProcess(pid, { startMark, startedAt }).state !== "gone") await Bun.sleep(250);
				exit = {};
			}
			// Output written right before exit is still in the pipes. The grace timer is cleared
			// once they close: left pending it would hold an in-process host's exit for its full length.
			const grace = Promise.withResolvers<void>();
			const graceTimer = setTimeout(grace.resolve, OUTPUT_DRAIN_GRACE_MS);
			try {
				await Promise.race([Promise.all([stdoutClosed.promise, stderrClosed.promise]), grace.promise]);
			} finally {
				clearTimeout(graceTimer);
			}
			this.#done = true;
			this.closeInput();
			stdout.close();
			stderr.close();
			return exit;
		})();
	}

	write(data: string | Uint8Array): boolean {
		if (this.#done || this.#inputClosed) return false;
		return this.#stdin.write(data);
	}

	closeInput(): void {
		if (this.#inputClosed) return;
		this.#inputClosed = true;
		this.#stdin.close();
	}

	drained(): Promise<void> {
		return this.#stdin.drained();
	}

	onStdout(sink: (chunk: Uint8Array) => void): void {
		this.#stdout.attach(sink);
	}

	onStderr(sink: (chunk: Uint8Array) => void): void {
		this.#stderr.attach(sink);
	}

	async pauseOutput(): Promise<void> {
		await Promise.all([pauseStream(this.#stdoutStream), pauseStream(this.#stderrStream)]);
	}

	resumeOutput(): void {
		resumeStream(this.#stdoutStream);
		resumeStream(this.#stderrStream);
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): void {
		if (this.#done) return;
		try {
			if (process.platform === "win32") Process.fromPid(this.pid)?.killTree();
			else process.kill(-this.pid, signal);
		} catch {
			try {
				process.kill(this.pid, signal);
			} catch {
				// Already gone.
			}
		}
	}

	state(): ManagedChildState {
		return { pid: this.pid, startedAt: this.#startedAt, startMark: this.#startMark, ...this.#fds };
	}
}

/** Spawn `spec` in its own process group with three raw pipes. The env is used exactly as given. */
export function spawnManagedChild(spec: ChildSpawn): ManagedChild {
	const raw = spawnRaw({ application: spec.application, args: spec.args, env: spec.env, cwd: spec.cwd });
	const pinned = Process.fromPid(raw.pid);
	return new RawManagedChild({
		pid: raw.pid,
		startedAt: pinned?.startTime() ?? Date.now(),
		startMark: pinned ? startMarkOf(pinned) : null,
		stdin: raw.stdin,
		stdout: raw.stdout,
		stderr: raw.stderr,
	});
}

/**
 * Re-attach to a child that survived a re-exec; undefined when the pid is gone, now names another
 * process, or cannot be verified.
 */
export function adoptChild(state: ManagedChildState): ManagedChild | undefined {
	if (verifyProcess(state.pid, state).state !== "same") return undefined;
	return new RawManagedChild(state);
}
