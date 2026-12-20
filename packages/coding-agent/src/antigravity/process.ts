import type { Subprocess } from "bun";

/** Spawn options that make a child the leader of its own process group off Windows. */
export function childProcessOptions() {
	return process.platform === "win32" ? {} : { detached: true };
}

export function killChildProcess(child: Pick<Subprocess, "pid" | "kill">) {
	if (process.platform !== "win32") {
		try {
			process.kill(-child.pid, "SIGKILL");
			return;
		} catch {
			// A runtime without detached process groups can still terminate the child.
		}
	}
	child.kill("SIGKILL");
}
