/**
 * Bounded runtime-availability probe shared by the Python eval backend.
 *
 * Each per-language `checkXKernelAvailability` helper runs a tiny "does this
 * interpreter start" command (`python -c "import sys;sys.exit(0)"` and friends)
 * during `resolveBackend()` — before the eval cell's `IdleTimeout` is armed.
 * Two footguns let that probe wedge an entire agent turn (issue #9466):
 *
 *   1. Bun's `$` shell inherits the host stdin handle. On native Windows an
 *      inherited RPC/console stdin handle keeps the probe subprocess alive
 *      indefinitely even though the script never reads stdin.
 *   2. The probe had no timeout and honored no AbortSignal, so nothing bounded
 *      a hung interpreter and the documented eval timeout — armed only later —
 *      could never cancel it.
 *
 * {@link runBoundedProbe} spawns with stdin/stdout/stderr detached, enforces a
 * wall-clock timeout, and honors an optional AbortSignal so a turn abort tears
 * the probe down instead of leaking the subprocess.
 */

/** Wall-clock ceiling for a runtime-availability probe when no smaller bound is supplied. */
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

/**
 * Cancellation controls threaded from the eval tool through
 * `resolveBackend` → `ExecutorBackend.checkAvailability` → `checkXKernelAvailability`
 * so backend discovery is bounded by the same timeout and turn abort as the
 * eval cell that triggered it.
 */
export interface BackendProbeOptions {
	/** Aborts the probe when the parent turn is cancelled. */
	signal?: AbortSignal;
	/** Wall-clock ceiling in ms; clamped to {@link DEFAULT_PROBE_TIMEOUT_MS}. */
	timeoutMs?: number;
}

/** Outcome of a single bounded probe spawn. */
export interface BoundedProbeResult {
	/** Process exit code, or `null` when killed by timeout/abort. */
	exitCode: number | null;
	/** The probe exceeded its wall-clock bound and was killed. */
	timedOut: boolean;
	/** The probe was killed via the supplied AbortSignal. */
	aborted: boolean;
}

export interface BoundedProbeSpawnOptions extends BackendProbeOptions {
	cwd: string;
	env: Record<string, string | undefined>;
	/**
	 * Raises the clamp ceiling above {@link DEFAULT_PROBE_TIMEOUT_MS}. The
	 * default ceiling is the issue #9466 anti-wedge bound, so production
	 * probes must not pass this; it exists for test infrastructure that
	 * deliberately pays a longer one-off cost (e.g. a cold-interpreter
	 * prewarm) while reusing this helper's stdio detachment and
	 * process-tree kill.
	 */
	timeoutCeilingMs?: number;
}

/**
 * Spawn `command` detached from the host's stdio, bounded by a timeout and an
 * optional AbortSignal. Never inherits stdin (the Windows wedge in #9466) and
 * always resolves — a hung interpreter yields `{ timedOut: true, exitCode: null }`
 * rather than an unsettled promise.
 *
 * Throws only when the spawn itself fails (e.g. ENOENT); callers already treat
 * that as an unavailable candidate.
 */
export async function runBoundedProbe(
	command: string[],
	{ cwd, env, signal, timeoutMs, timeoutCeilingMs }: BoundedProbeSpawnOptions,
): Promise<BoundedProbeResult> {
	if (signal?.aborted) {
		return { exitCode: null, timedOut: false, aborted: true };
	}
	const ceiling = Math.max(timeoutCeilingMs ?? 0, DEFAULT_PROBE_TIMEOUT_MS);
	const bound = Math.min(timeoutMs && timeoutMs > 0 ? timeoutMs : ceiling, ceiling);
	const detached = process.platform !== "win32";
	const proc = Bun.spawn(command, {
		cwd,
		env,
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		windowsHide: true,
		detached,
	});
	let timedOut = false;
	let aborted = false;
	const killDirectChild = (): void => {
		try {
			proc.kill("SIGKILL");
		} catch {
			// Already exited; nothing to reap.
		}
	};
	const forceKill = (): void => {
		// Availability probes own no persistent state. Kill their whole process
		// tree so a shim cannot strand the real interpreter after the bound.
		if (detached) {
			try {
				process.kill(-proc.pid, "SIGKILL");
				return;
			} catch (error) {
				if (typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH") return;
				// Fall back to the direct child if the group signal is denied.
			}
		} else {
			try {
				const killer = Bun.spawn(["taskkill.exe", "/PID", String(proc.pid), "/T", "/F"], {
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					windowsHide: true,
				});
				const fallback = setTimeout(killDirectChild, 1_000);
				fallback.unref();
				void killer.exited.then(
					exitCode => {
						clearTimeout(fallback);
						if (exitCode !== 0) killDirectChild();
					},
					() => {
						clearTimeout(fallback);
						killDirectChild();
					},
				);
				return;
			} catch {
				// taskkill unavailable; at least bound the direct child.
			}
		}
		killDirectChild();
	};
	const timer = setTimeout(() => {
		timedOut = true;
		forceKill();
	}, bound);
	const onAbort = (): void => {
		aborted = true;
		forceKill();
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const exitCode = await proc.exited;
		return { exitCode: timedOut || aborted ? null : exitCode, timedOut, aborted };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/** A single interpreter candidate to probe, plus the label used in failure messages. */
export interface ProbeCandidate {
	/** Full argv to spawn, e.g. `[pythonPath, "-c", "import sys;sys.exit(0)"]`. */
	command: string[];
	/** Filtered environment for this candidate. */
	env: Record<string, string | undefined>;
	/** Human-readable identifier (typically the interpreter path). */
	label: string;
	/** Explains a non-zero exit code in failure messages (e.g. a rejected interpreter version). */
	describeExit?: (exitCode: number) => string | undefined;
}

function describeProbeExit(candidate: ProbeCandidate, exitCode: number | null): string {
	return (exitCode !== null && candidate.describeExit?.(exitCode)) || `exit code ${exitCode}`;
}

/** Outcome of probing an ordered candidate list under one shared deadline. */
export type CandidateProbeResult =
	| { ok: true; index: number }
	| { ok: false; aborted: boolean; timedOut?: boolean; failures: string[] };

interface SettledProbe {
	index: number;
	label: string;
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
	error?: string;
}

/**
 * Probe every candidate at once under ONE discovery deadline and return the
 * earliest priority that exits 0. A hung candidate used to spend the whole
 * budget, so every later interpreter was recorded `(probe budget exhausted)`
 * without being spawned. Concurrent probes keep that #9466 ceiling (N hung
 * candidates still finish inside one bound, not N times it) while a fast later
 * candidate can still win.
 *
 * Once a higher-priority candidate exits 0, lower-priority probes are aborted
 * and not reported. A non-zero exit is that candidate's own failure. A timeout
 * is reported on the candidate that hung, and the result is marked `timedOut`
 * so the caller can treat it as retryable rather than a missing backend.
 */
export async function probeCandidates(
	candidates: ProbeCandidate[],
	{ cwd, signal, timeoutMs }: BackendProbeOptions & { cwd: string },
): Promise<CandidateProbeResult> {
	if (signal?.aborted) return { ok: false, aborted: true, failures: [] };
	if (candidates.length === 0) return { ok: false, aborted: false, failures: [] };

	const bound = Math.min(timeoutMs && timeoutMs > 0 ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS, DEFAULT_PROBE_TIMEOUT_MS);
	const controller = new AbortController();
	const onAbort = (): void => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });

	const settled = candidates.map(
		(candidate, index): Promise<SettledProbe> =>
			runBoundedProbe(candidate.command, {
				cwd,
				env: candidate.env,
				signal: controller.signal,
				timeoutMs: bound,
			}).then(
				probe => ({ index, label: candidate.label, ...probe }),
				err => ({
					index,
					label: candidate.label,
					exitCode: null,
					timedOut: false,
					aborted: controller.signal.aborted,
					error: err instanceof Error ? err.message : String(err),
				}),
			),
	);

	const outcomes: SettledProbe[] = [];
	try {
		await new Promise<void>((resolve, reject) => {
			let pending = settled.length;
			const finish = (): void => {
				pending -= 1;
				const seen = new Set(outcomes.map(item => item.index));
				const winner = outcomes
					.filter(item => item.exitCode === 0)
					.map(item => item.index)
					.sort((a, b) => a - b)[0];
				// A later success cannot outrank an earlier candidate that is still running.
				const higherPrioritySettled =
					winner !== undefined && [...Array(winner).keys()].every(index => seen.has(index));
				if (higherPrioritySettled) {
					controller.abort();
					resolve();
					return;
				}
				if (pending === 0) resolve();
			};
			for (const probe of settled) {
				probe.then(outcome => {
					outcomes.push(outcome);
					finish();
				}, reject);
			}
		});
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
	// A winner aborts the probes still running. Wait for those kills so a hung
	// interpreter does not outlive the call that already chose another candidate.
	if (outcomes.length < settled.length) {
		controller.abort();
		await Promise.allSettled(settled);
	}

	const winner = outcomes
		.filter(item => item.exitCode === 0)
		.map(item => item.index)
		.sort((a, b) => a - b)[0];
	if (winner !== undefined) return { ok: true, index: winner };

	const byIndex = outcomes.slice().sort((a, b) => a.index - b.index);
	if (signal?.aborted || byIndex.some(item => item.aborted && item.error === undefined && !item.timedOut)) {
		return { ok: false, aborted: true, failures: failureLines(candidates, byIndex) };
	}
	const timedOut = byIndex.some(item => item.timedOut);
	return {
		ok: false,
		aborted: false,
		...(timedOut ? { timedOut: true } : {}),
		failures: failureLines(candidates, byIndex),
	};
}

function failureLines(candidates: ProbeCandidate[], outcomes: SettledProbe[]): string[] {
	return outcomes.map(outcome => {
		const candidate = candidates[outcome.index];
		if (outcome.error !== undefined) return `${outcome.label} (${outcome.error})`;
		if (outcome.timedOut) return `${outcome.label} (probe timed out)`;
		if (outcome.aborted) return `${outcome.label} (probe cancelled)`;
		return `${outcome.label} (${describeProbeExit(candidate, outcome.exitCode)})`;
	});
}
