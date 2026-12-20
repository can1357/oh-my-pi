import type { Subprocess } from "bun";

/** Spawn options that make a child the leader of its own process group off Windows. */
export function childProcessOptions() {
	return process.platform === "win32" ? {} : { detached: true };
}

/** Send a signal to a child process group, falling back to the child pid. */
export function signalChildProcess(pid: number, signal: "SIGSTOP" | "SIGCONT" | "SIGKILL") {
	try {
		if (process.platform !== "win32") process.kill(-pid, signal);
		else process.kill(pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {}
	}
}

export function killChildProcess(child: Pick<Subprocess, "pid">) {
	signalChildProcess(child.pid, "SIGKILL");
}
