/**
 * Shell process: the bash tool's shell run as a process of its own.
 *
 * `omp __omp_worker_shell_process [options] -- <command>` runs one command in
 * the embedded engine with the tool profile (omp's utilities and tools resolve
 * ahead of `PATH`) over this process's own stdin, stdout and stderr, then
 * exits with its status. Externals stay in this process's session and group,
 * so a process started on a pseudo-terminal is that terminal's shell: its
 * programs own the terminal, receive its signals and see `/dev/tty`. Named
 * services and `pty` commands run this way.
 *
 * There is no session here. The script the process sources first
 * (`--source`) mounts the URL paths its command may name (`urlmap`) and
 * defines the functions and aliases of the session it was started from.
 */
import * as fs from "node:fs";
import { Shell } from "@oh-my-pi/pi-natives";
import { parseShellProcessArgs } from "./shell-process-protocol";

/**
 * How long the externals alive at a terminal interrupt have to exit for the
 * interrupt to end the command, as a shell stops a script whose foreground
 * program the interrupt killed. One that outlives it handled the signal itself
 * (a REPL, an editor) and the command goes on.
 */
const INTERRUPT_SETTLE_MS = 250;

/**
 * How long a signal that ended the command waits for the programs it ended to
 * be reaped before this process exits anyway. The engine sends them `TERM` at
 * once and `KILL` after its grace (2 s), then reaps them in the background.
 */
const REAP_WAIT_MS = 5_000;
const REAP_POLL_MS = 10;

/** Whether `pid` names no process at all; an unreaped zombie still does. */
function isGone(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/**
 * Wait, at most {@link REAP_WAIT_MS}, until every one of `pids` is reaped: this
 * process is their parent, so exiting earlier would leave them dying or
 * zombies behind it.
 */
async function awaitReaped(pids: ReadonlySet<number>): Promise<void> {
	const deadline = Date.now() + REAP_WAIT_MS;
	for (const pid of pids) {
		while (!isGone(pid) && Date.now() < deadline) await Bun.sleep(REAP_POLL_MS);
	}
}

/** Run the shell process `args` (the argv after the worker selector) describe, then exit with the command's status. */
export async function runShellProcess(args: readonly string[]): Promise<never> {
	const spec = parseShellProcessArgs(args);
	if (!spec) {
		process.stderr.write("omp: malformed shell process arguments\n");
		process.exit(2);
	}
	const shell = new Shell({
		process: true,
		// A relaunch may outlive the script its first start was given.
		snapshotPath: spec.source !== undefined && fs.existsSync(spec.source) ? spec.source : undefined,
	});

	const abort = new AbortController();
	/** The status this process exits with once a signal ended the command. */
	let signalStatus: number | undefined;
	/** The programs a signal ended, which must be gone before this process exits. */
	const ended = new Set<number>();
	const stop = (status: number): void => {
		signalStatus ??= status;
		for (const pid of shell.pids()) ended.add(pid);
		abort.abort();
	};
	// The terminal sends its interrupt to the whole foreground group, the externals included.
	const interrupt = (status: number): void => {
		const running = shell.pids();
		if (running.length === 0) {
			stop(status);
			return;
		}
		setTimeout(() => {
			const alive = new Set(shell.pids());
			if (!running.some(pid => alive.has(pid))) stop(status);
		}, INTERRUPT_SETTLE_MS);
	};
	// The CLI's own handlers exit at once, racing the cancel that ends the
	// command's programs: one that loses leaves them running behind this process.
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeAllListeners(signal);
	process.on("SIGINT", () => interrupt(130));
	process.on("SIGTERM", () => stop(143));
	process.on("SIGHUP", () => stop(129));
	if (process.platform !== "win32") process.on("SIGQUIT", () => interrupt(131));

	let status: number;
	try {
		const result = await shell.run({ command: spec.command, cwd: spec.cwd, signal: abort.signal });
		status = signalStatus ?? result.exitCode ?? 1;
	} catch (error) {
		process.stderr.write(`omp: ${error instanceof Error ? error.message : String(error)}\n`);
		status = 1;
	}
	// The cancel abandons the running programs; they are reaped after `run` settles.
	if (ended.size > 0) await awaitReaped(ended);
	process.exit(status);
}
