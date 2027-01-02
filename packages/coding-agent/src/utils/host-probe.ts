/**
 * Hard cap for best-effort probes of the Windows host from WSL.
 *
 * WSL→Windows interop can wedge indefinitely (issue #8402): a synchronous
 * spawn with no timeout blocks the whole startup thread before the TUI paints
 * or any log file is created. Callers have a fallback for the probe's answer,
 * so a few hundred milliseconds is a generous ceiling — past it we treat the
 * host as unavailable.
 */
const HOST_PROBE_TIMEOUT_MS = 500;

/**
 * Run a best-effort probe and return its trimmed stdout, or `undefined` when
 * the command fails, produces no output, or exceeds the timeout. On timeout the
 * child is killed with SIGKILL so a wedged interop pipe cannot hang the caller;
 * the killed/non-zero exit is then reported as "unavailable".
 */
export function runHostProbe(cmd: string[], timeoutMs = HOST_PROBE_TIMEOUT_MS): string | undefined {
	try {
		const result = Bun.spawnSync(cmd, {
			stdout: "pipe",
			stderr: "ignore",
			timeout: timeoutMs,
			killSignal: "SIGKILL",
		});
		if (result.exitCode !== 0) return undefined;
		const resolved = result.stdout.toString().trim();
		return resolved.length > 0 ? resolved : undefined;
	} catch {
		return undefined;
	}
}
