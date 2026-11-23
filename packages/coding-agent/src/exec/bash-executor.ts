/**
 * Bash command execution with streaming support and cancellation.
 *
 * Uses the embedded bash engine through native bindings for shell
 * execution.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	hasSeccompTracking,
	type HeldProcess,
	type MinimizerOptions,
	type PipeStreams,
	PtySession,
	RunTrace,
	Shell,
	type ShellCommands,
	type ShellDeadline,
	type ShellFilesystem,
	type ShellOptions,
	type ShellRunOptions,
	type ShellRunResult,
	type ShellSpeech,
} from "@oh-my-pi/pi-natives";
import { isShellTrace, type ShellTrace } from "@oh-my-pi/pi-wire";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { formatOutputIncompleteNotice, formatTimeoutNotice } from "../tools/details/bash";
import { formatRawOutputNotice } from "../tools/output-meta-format";
import { $env } from "@oh-my-pi/pi-utils/env";
import { isCmdShell, isExecutable, type ShellConfig } from "@oh-my-pi/pi-utils/procmgr";
import { TerminalQueryResponder } from "@oh-my-pi/pi-utils/vterm";
import { Settings } from "../config/settings";
import type { MinimizedMeta } from "../tools/output-meta-format";
import { type ArtifactAllocator, OutputSink, type OutputSummary } from "../tools/streaming-output";
import {
	resolveOutputMaxColumns,
	resolveOutputSinkArtifactMaxBytes,
	resolveOutputSinkWindows,
} from "../tools/output-meta";
import { containedProcessEnv, sandboxProcessEnv } from "../sandbox/env";
import type { HostRunEgress } from "../sandbox/host-protocol";
import { sandboxEnabled } from "../sandbox/policy";
import { EVAL_EGRESS_SCOPE, SandboxRuntime } from "../sandbox/runtime";
import { releaseSandboxHosts, sandboxShellFactory } from "../sandbox/shell-client";
import type { SandboxResultMeta, SandboxScope } from "../sandbox/types";
import { quotePosixArgv } from "../utils/shell-quote";
import { getOrCreateSnapshot } from "../utils/shell-snapshot";
import { StreamNewlineNormalizer } from "../utils/stream-newlines";
import { TerminalGraphicsDecoder } from "../utils/terminal-graphics";
import { appendImageLinks } from "../utils/image-temp";
import { loadDirenvEnv } from "./direnv";
import { LIVE_IDLE_RATIO, LIVE_MAX_MS } from "./live-frames";
import {
	hasShellJobTransport,
	shellJobController,
	type ShellJobLaunch,
	type PublishedShellJob,
	type ShellJobAdmission,
} from "./shell-job-controller";
import { attachShellTrace } from "../tools/shell-viz";
import { buildNonInteractiveEnv } from "./non-interactive-env";
import { openDaemonTouch, type DaemonTouchRoute } from "../daemon/touch-client";
import { TOUCH_HOOK_ENV, TOUCH_ID_ENV, TOUCH_SOCK_ENV, TOUCH_SYNC_ENV, touchHookEnv } from "../eval/touch-hook/env";
import { touchHookDir } from "../eval/touch-hook/stage";
import {
	cfgBashDirenv,
	cfgBashDirenvLoadTimeoutMs,
	cfgShellMinimizer,
	cfgShellPath,
	type ShellMinimizerSettings,
} from "./settings";

/**
 * Environment naming the agent session a command runs for: `PI_SESSION_ID` and
 * `PI_SESSION_FILE` (its transcript's absolute path). Every command omp runs
 * for a session carries it (bash tool calls and their services, eval `sh()`,
 * `!` commands, loop conditions, autoresearch runs, Git hooks run by the eval
 * `commit` helper), so programs such as
 * `ovnfs new` can tie what they create to the session. Both keys are always
 * set: an empty value replaces a stale one inherited from a parent omp
 * process, since an env overlay cannot unset.
 */
export function sessionShellEnv(session: { id?: string | null; file?: string | null }): {
	PI_SESSION_ID: string;
	PI_SESSION_FILE: string;
} {
	return { PI_SESSION_ID: session.id ?? "", PI_SESSION_FILE: session.file ?? "" };
}

export interface BashExecutorOptions {
	cwd?: string;
	/** Milliseconds before aborting the command; 0 disables the executor deadline. */
	timeout?: number;
	/**
	 * The run's deadline, built from `timeout` by the caller so it can pause it while the run waits
	 * on the user ({@link ShellDeadline.pause}); the embedded shell then counts only the rest. Only
	 * with a positive `timeout`.
	 */
	deadline?: ShellDeadline;
	/** Publish units left by an embedded-shell command before returning its root status. */
	backgroundJobs?: ShellJobLaunch;
	onChunk?: (chunk: string) => void;
	/**
	 * Receives every output chunk as the command wrote it, unthrottled and with its escape
	 * sequences ({@link onChunk} gets sanitized text). Only inline images are removed.
	 */
	onRawChunk?: (chunk: string) => void;
	/**
	 * Receives the sink's current inline view ({@link OutputSink.preview}: the
	 * body the final result will carry so far) at the `onChunk` cadence. Use it
	 * for live previews instead of re-buffering `onChunk` chunks.
	 */
	onPreview?: (text: string) => void;
	chunkThrottleMs?: number;
	signal?: AbortSignal;
	/** Session key suffix to isolate shell sessions per agent */
	sessionKey?: string;
	/**
	 * Session key whose persistent shell a new shell for `sessionKey` starts as a copy of
	 * (variables, functions, aliases, options); what the run sets stays in the copy.
	 */
	seedSessionKey?: string;
	/** Additional environment variables to inject */
	env?: Record<string, string>;
	/** Run through the configured user shell instead of the embedded shell parsing directly. */
	useUserShell?: boolean;
	/** Run supported user shells (zsh/fish) on a headless PTY; requires `useUserShell`. */
	pty?: BashPtyOptions;
	/**
	 * Refuse git commands that discard or move shared work (`bash.gitGuard`),
	 * enforced by the embedded shell's `git` builtin.
	 */
	gitGuard?: boolean;
	/** ovnfs command for the git guard's separate-checkout guidance. */
	ovnfs?: string;
	/**
	 * Filesystem for `scheme://` paths in this run of the embedded shell (a URL
	 * `cwd` included). External shells and processes never see it.
	 */
	filesystem?: ShellFilesystem;
	/** Speech synthesizer the embedded shell's `say` speaks through when the session has one set up. */
	speech?: ShellSpeech;
	/** Session tool commands the embedded shell resolves during this run. Other shells never see them. */
	commands?: ShellCommands;
	/**
	 * The agent session's workspace (project directory, or an isolated subagent's worktree). When
	 * the sandbox applies to `bash` there, embedded-shell runs execute inside it; the user-shell
	 * paths (`useUserShell`) never do.
	 */
	sandboxWorkspace?: string;
	/** Host directories a sandboxed run may also write (the session's `local://` root). */
	sandboxExtraWrite?: readonly string[];
	/** Which sandbox scope this run belongs to (`eval` for an eval cell's `sh()`); default `bash`. */
	sandboxScope?: SandboxScope;
	/**
	 * Receives a copy of every byte crossing the command's pipes in the
	 * embedded shell (`proc://<id>/streams`). The user-shell paths ignore it.
	 */
	streams?: PipeStreams;
	/**
	 * Receives the embedded shell's live trace of the command (omp-shell's
	 * `RunTrace` snapshot) while it changed, at the cadence of {@link pollRunTrace},
	 * and once more after the run settles. The PTY path never calls it.
	 */
	onTrace?: (trace: ShellTrace) => void;
	/**
	 * Invoked once the embedded shell starts the command, with a probe of the
	 * live pids it spawned (empty once the run ends). Not called on the
	 * user-shell paths.
	 */
	onStart?: (pids: () => readonly number[]) => void;
	/**
	 * Asked once the run settles: `false` means the agent session that owns
	 * `sessionKey` was left (new, fork, switch, branch) while the command ran,
	 * so the persistent shell it used is dropped instead of kept for a next call.
	 */
	isSessionCurrent?: () => boolean;
	/**
	 * `false` skips the shell output minimizer (`shellMinimizer.*`) for this run: the session's Spotlight
	 * experiment shapes the output instead. Default: the setting decides.
	 */
	minimize?: boolean;
	/** Claims the spill file for output that overflows the inline view. */
	allocateArtifact?: ArtifactAllocator;
	/** Mask captured output before previews or spill files expose it. */
	sanitizeOutput?: (text: string) => string;
	/**
	 * Invoked when the native minimizer rewrote the command's output, giving
	 * the caller a chance to persist the lossless original capture (typically
	 * via the session's `ArtifactManager`). The returned spill id is spliced
	 * into the sink output as its spill URL so the agent can retrieve the raw
	 * bytes. Return `undefined` to skip the footer.
	 */
	onMinimizedSave?: (
		originalText: string,
		info: { filter: string; inputBytes: number; outputBytes: number },
	) => Promise<string | undefined>;
}

/** Viewport + raw-output callback enabling the user-shell PTY path (`!` hotkey). */
export interface BashPtyOptions {
	cols: number;
	rows: number;
	/** Receives raw PTY bytes (ANSI intact) for virtual-terminal rendering. */
	onChunk: (chunk: string) => void;
	/**
	 * Receives a writer for the PTY's stdin once the command starts, so the user
	 * can answer prompts (`read`, shell-startup questions). Writes after exit are dropped.
	 */
	onStdin?: (write: (data: string) => void) => void;
}

/** A command's captured output (the sink's summary, column-cap and middle-elision fields included) and how it ended. */
export interface BashResult extends OutputSummary {
	backgroundJobs?: readonly PublishedShellJob[];
	exitCode: number | undefined;
	cancelled: boolean;
	/** True when the command was killed by its timeout deadline (not a user abort). */
	timedOut?: boolean;
	/** The command ended through `exit` or `set -e`: the termination path, not a claim about what was left; a trailing `exit` sets it too. */
	exited?: boolean;
	/** The final trace snapshot of an embedded-shell run started with `onTrace`. */
	trace?: ShellTrace;
	/** The native minimizer's rewrite, set when its output replaced the raw stream. */
	minimized?: MinimizedMeta;
	workingDir?: string;
	/** The command ended in another directory than it started in (a `cd` in it); the next command starts in its own `cwd`. */
	movedCwd?: boolean;
	/** The command ended with `set -e` on; the next command starts with it off. */
	errexit?: boolean;
	/**
	 * The shell stopped delivering output before the command's output ended (the output
	 * consumer stalled or failed), so `output` lacks its tail; `exitCode` is still the command's own.
	 */
	outputIncomplete?: boolean;
	/** Terminal graphics extracted from raw stdout before sanitization or truncation. */
	images?: ImageContent[];
	/**
	 * Set when the command overlapped another one on the session's persistent
	 * shell and so ran in a fork of it, which saw the shell's state as of before
	 * that command.
	 */
	fork?: ShellForkOutcome;
	/** Set when the command ran inside the OS sandbox. */
	sandbox?: SandboxResultMeta;
}

/** How a command that ran in a fork of the busy persistent shell ({@link BashResult.fork}) left the session. */
export interface ShellForkOutcome {
	/**
	 * What it set (variables, functions, aliases, options, traps) carried back into
	 * the session's shell, a name both set keeping the value of the command that
	 * ended last; `false`: it stayed in the fork.
	 */
	carried: boolean;
	/** It left background jobs running in the fork, where later commands' `jobs`, `wait` and `%N` miss them. */
	jobs: boolean;
}

/** POSIX-safe variable name — gates which direnv unsets we inject into the
 *  command line, so a hostile `.envrc` can't smuggle shell syntax through
 *  `unset`. `.envrc` never produces non-identifier names in practice. */
const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A `scheme://` working directory: it exists only in the embedded shell's injected filesystem. */
const URL_CWD_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** First `onTrace` poll of an embedded run, and the floor of its cadence. */
const TRACE_POLL_MS = 80;
/** Distinguishes embedded shell runs that share an enclosing tool call ID. */
let touchStepSeq = 0;

interface TraceFrame {
	snapshot: ShellTrace;
	/** Absolute journal index of history[0]; a single revision can produce multiple entries. */
	historyStart: number;
}

function traceIndex(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Validate just the changed records, then assemble a complete frame without mutating earlier frames. */
function readTraceFrame(trace: RunTrace, previous: TraceFrame | undefined): TraceFrame | undefined {
	const update: unknown = JSON.parse(trace.snapshotSince(previous?.snapshot.seq ?? 0));
	if (!isRecord(update)) return;
	const { snapshot, historyStart, historyKeep, unitIndices } = update;
	if (!isRecord(snapshot) || !traceIndex(historyStart) || !traceIndex(historyKeep)) return;
	if (unitIndices !== null) {
		if (!previous || !Array.isArray(unitIndices)) return;
		snapshot.script = previous.snapshot.script;
	}
	if (!isShellTrace(snapshot) || !snapshot.history) return;

	if (unitIndices !== null && previous) {
		if (unitIndices.length !== snapshot.units.length) return;
		const units = snapshot.units.length ? previous.snapshot.units.slice() : previous.snapshot.units;
		for (let i = 0; i < snapshot.units.length; i++) {
			const index: unknown = unitIndices[i];
			if (!traceIndex(index) || index > units.length) return;
			units[index] = snapshot.units[i]!;
		}
		snapshot.units = units;
	}

	if (historyKeep) {
		const history = previous?.snapshot.history;
		if (!previous || !history) return;
		const start = historyStart - previous.historyStart;
		if (start < 0 || start + historyKeep > history.length) return;
		// The native journal can evict from the front and coalesce more output
		// into the last entry. Only the interval between those edits survives.
		if (historyKeep === history.length) {
			snapshot.history = snapshot.history.length ? history.concat(snapshot.history) : history;
		} else {
			const retained = history.slice(start, start + historyKeep);
			retained.push(...snapshot.history);
			snapshot.history = retained;
		}
	}
	return { snapshot, historyStart };
}

/** What `pollRunTrace` reads: the native `RunTrace`, or the mirror of one in a sandbox host. */
interface TraceSource {
	version(): number;
	snapshot(): string;
}

/** The `Shell` surface `executeBash` drives: the native shell, or its proxy in a sandbox host. */
interface ExecutionShell {
	run(
		/** `egress`: the run's proxy credentials, and `touch`, its program tracking: only a sandboxed shell takes them. */
		options: Omit<ShellRunOptions, "trace"> & {
			trace?: TraceSource;
			egress?: HostRunEgress;
			touch?: { hook: string; ovnfs?: string };
		},
		onChunk: (error: Error | null, chunk: string) => void,
	): Promise<ShellRunResult>;
	abort(): Promise<void>;
	pids(): number[];
	fork(): ExecutionShell;
	/** Carries what `fork` (a settled `fork()` of this shell) set into this shell's session. */
	adopt(fork: ExecutionShell): boolean | Promise<boolean>;
	liveBackgroundJobCount(): Promise<number>;
	/** Externals the session holds; the sandboxed proxy asks its host. */
	heldProcesses(): HeldProcess[] | Promise<HeldProcess[]>;
	/** Set by sandboxed shells whose host is gone; such a cached session is dropped. */
	readonly closed?: boolean;
}

/** Where one `executeBash` call gets its shells and traces; each trace pairs with its own kind of shell. */
interface ShellFactory {
	create(options: Omit<ShellOptions, "filesystem">): ExecutionShell;
	trace(command: string): TraceSource;
}

const NATIVE_SHELLS: ShellFactory = {
	create: options => new Shell(options),
	trace: command => new RunTrace(command),
};

/**
 * Polls `trace` while the run is in flight and forwards each changed snapshot,
 * bound to the run so a card presents the run itself; `stop()` takes the final one.
 *
 * Only changed units and journal records cross napi, but consumers can still
 * redact and publish the whole frame. Wait {@link LIVE_IDLE_RATIO} times
 * as long as forwarding took, between {@link TRACE_POLL_MS} and {@link LIVE_MAX_MS}
 * (a live card still presents the native run between snapshots).
 * When the trace is unchanged, double the interval up to the same ceiling.
 *
 * An invalid snapshot is logged once and skipped: the poll runs from a timer,
 * where a throw would escape as an uncaught exception and end the session,
 * and the trace is only a visualization of the run.
 */
function pollRunTrace(
	trace: TraceSource,
	onTrace: (trace: ShellTrace) => void,
): { stop: () => ShellTrace | undefined } {
	let last = -1;
	let latest: TraceFrame | undefined;
	let warned = false;
	const forward = (version: number, final = false): void => {
		last = version;
		let frame: TraceFrame | undefined;
		// Only the native trace serves deltas; a sandboxed run's mirror holds the host's latest full snapshot.
		if (final || !(trace instanceof RunTrace)) {
			const snapshot: unknown = JSON.parse(trace.snapshot());
			if (isShellTrace(snapshot)) frame = { snapshot, historyStart: 0 };
		} else {
			frame = readTraceFrame(trace, latest);
		}
		if (!frame) {
			if (!warned) logger.warn("Native shell returned an invalid execution trace", { version });
			warned = true;
			return;
		}
		// Native events can land between the revision probe and serialization.
		last = frame.snapshot.seq;
		latest = frame;
		// A sandboxed run's trace is a mirror; the renderer restores its visualization from the snapshot.
		if (trace instanceof RunTrace) attachShellTrace(frame.snapshot, trace);
		onTrace(frame.snapshot);
	};
	let delay = TRACE_POLL_MS;
	let timer: NodeJS.Timeout;
	const poll = (): void => {
		let started: number | undefined;
		try {
			const version = trace.version();
			if (version !== last) {
				started = performance.now();
				forward(version);
			}
		} finally {
			const nextDelay = started === undefined ? delay * 2 : (performance.now() - started) * LIVE_IDLE_RATIO;
			delay = Math.min(LIVE_MAX_MS, Math.max(TRACE_POLL_MS, nextDelay));
			timer = setTimeout(poll, delay);
		}
	};
	timer = setTimeout(poll, delay);
	return {
		stop: () => {
			clearTimeout(timer);
			const version = trace.version();
			// A rejected live update must not suppress the authoritative final snapshot.
			if (version !== latest?.snapshot.seq) forward(version, true);
			return latest?.snapshot;
		},
	};
}

export interface DirenvPreflightOptions {
	/** Caller-supplied env overlay; these values win over direnv-provided ones. */
	callerEnv?: Record<string, string>;
	signal?: AbortSignal;
	/** Full direnv-load budget (`bash.direnvLoadTimeoutMs`). A positive
	 *  `callerTimeoutMs` clamps the effective load below this; `0`/undefined
	 *  leaves the full budget. */
	timeoutMs?: number;
	/** The caller's command deadline (ms). A positive value clamps the direnv
	 *  load so a cold `.envrc` can't outlast a short-timeout command; `0` or
	 *  undefined means "no caller clamp" — the load keeps its full `timeoutMs`
	 *  budget (a disabled command deadline is NOT a 0 ms load). Centralizing the
	 *  clamp here keeps every backend (executeBash, ACP terminal, PTY) on one
	 *  contract instead of each re-deriving it. */
	callerTimeoutMs?: number;
	/** `bash.direnv` setting — `"off"` skips the load entirely. */
	direnvSetting: "auto" | "off";
	/** Shell wrapper prefix (profiler/strace) to place *after* the unset prefix,
	 *  matching `executeBash`'s ordering. */
	commandPrefix?: string | undefined;
}

/**
 * Load the repo's direnv/devenv env and fold it into a `(command, env)` pair so
 * every bash backend (one-shot `executeBash`, PTY) exposes
 * the same devenv tools. Encapsulates: load the diff, merge `set` under the
 * caller's overlay (caller wins), and prepend a regex-gated `unset -v` for
 * variables the `.envrc` removes (skipping any the caller re-supplied).
 *
 * Returns the possibly-prefixed command plus the merged env, or the inputs
 * unchanged (`env` = `callerEnv`) when direnv is off or no trusted environment loaded.
 * Pure transform: does NOT layer non-interactive env defaults — that stays the
 * caller's job (so interactive PTY/ACP paths keep their own env shape).
 */
export async function applyDirenvPreflight(
	command: string,
	cwd: string,
	opts: DirenvPreflightOptions,
): Promise<{ command: string; env: Record<string, string> | undefined }> {
	const withPrefix = (line: string): string => (opts.commandPrefix ? `${opts.commandPrefix} ${line}` : line);
	// A positive caller deadline clamps the direnv load below its full budget so
	// a cold `.envrc` can't outlast a short-timeout command; `0`/undefined means
	// "no caller clamp" (a disabled command deadline is not a 0 ms load). Every
	// backend routes through here, so the clamp lives in one place.
	const loadTimeoutMs =
		opts.callerTimeoutMs !== undefined && opts.callerTimeoutMs > 0
			? Math.min(opts.timeoutMs ?? cfgBashDirenvLoadTimeoutMs.default, opts.callerTimeoutMs)
			: opts.timeoutMs;
	const direnvDiff =
		opts.direnvSetting === "off" ? null : await loadDirenvEnv(cwd, { timeoutMs: loadTimeoutMs, signal: opts.signal });
	if (!direnvDiff) {
		return { command: withPrefix(command), env: opts.callerEnv };
	}
	// The caller's explicit env still wins over direnv-provided values.
	const mergedEnv = { ...direnvDiff.set, ...opts.callerEnv };
	// direnv can also *remove* inherited variables (a `.envrc` doing
	// `unset AWS_PROFILE`). An env overlay can only add/override, so prepend a
	// real `unset` for those — unless the caller re-supplied the same var
	// explicitly, in which case the caller wins.
	const direnvUnsets = direnvDiff.unset.filter(
		name => !(opts.callerEnv && Object.hasOwn(opts.callerEnv, name)) && SAFE_ENV_NAME.test(name),
	);
	const unsetPrefix = direnvUnsets.length > 0 ? `unset -v ${direnvUnsets.join(" ")}; ` : "";
	return { command: `${unsetPrefix}${withPrefix(command)}`, env: mergedEnv };
}

const shellSessions = new Map<string, ExecutionShell>();
/** Session keys with a command currently in flight on the persistent Shell. */
const shellSessionsInUse = new Set<string>();

/**
 * Shells retained past their turn because a background (`nohup`/`&`) job is
 * still running. A per-call `:async:` Shell or a released one is normally
 * dropped at teardown, which SIGKILLs its children via kill-on-drop. Keeping
 * the reference alive lets the process survive across turns; the Shell is
 * dropped once its last
 * background job exits (reaped by the poll loop below). Children stay
 * kill-on-drop, so they still die when the harness tears the Shell down on exit.
 * Each maps to the session key it ran under, for {@link heldShellProcesses}.
 */
const retainedShells = new Map<ExecutionShell, string>();
const RETAIN_REAP_INTERVAL_MS = 5_000;
// Native cancellation may spend two seconds unwinding the shell before its
// N-API chunk bridge drains. The JS watchdog must not race that teardown.
const NATIVE_TIMEOUT_FALLBACK_GRACE_MS = 5_000;
// How often the watchdog of a run it alone enforces re-checks a paused deadline: its lateness after a resume.
const PAUSED_DEADLINE_POLL_MS = 250;
// Upper bound on how long a cancelled run that returned before its native run
// settled keeps the persistent session busy. Native cancellation normally
// settles `runPromise` in ~2s, but a wedged native run (e.g. a grandchild
// holding the stdout pipe) could otherwise leave it pending for the life of the
// process, holding the session key in use (#10308); past this bound the session
// is dropped. The backing timer is unref'd so it never keeps the process alive.
const CANCELLED_RUN_SETTLE_TIMEOUT_MS = 30_000;
// Native cancellation drops externals with TERM, then sends KILL from a
// background thread after the one-second grace. Keep a shutdown barrier even
// after the bash result has returned, so process exit cannot cut off that KILL.
const abortedShells = new Map<string, Set<Promise<void>>>();
const ABORT_KILL_GRACE_MS = 1_250;
const ABORT_CLEANUP_LIMIT_MS = 5_000;

function trackAbortedShell(
	agentSessionKey: string | undefined,
	runPromise: Promise<ShellRunResult>,
	abortPromise: Promise<void>,
): void {
	if (!agentSessionKey) return;
	const pending = abortedShells.get(agentSessionKey) ?? new Set<Promise<void>>();
	abortedShells.set(agentSessionKey, pending);
	const deadline = Promise.withResolvers<void>();
	const timer = setTimeout(deadline.resolve, ABORT_CLEANUP_LIMIT_MS);
	timer.unref?.();
	const cleanup = Promise.race([
		Promise.allSettled([runPromise, abortPromise]).then(() => Bun.sleep(ABORT_KILL_GRACE_MS)),
		deadline.promise,
	]).finally(() => clearTimeout(timer));
	pending.add(cleanup);
	void cleanup.then(() => {
		pending.delete(cleanup);
		if (pending.size === 0 && abortedShells.get(agentSessionKey) === pending) abortedShells.delete(agentSessionKey);
	});
}

/** Wait for an agent session's cancelled commands to finish native TERM→KILL escalation before exit. */
export async function drainAbortedShells(agentSessionKey: string | undefined): Promise<void> {
	if (!agentSessionKey) return;
	const asyncPrefix = `${agentSessionKey}:async:`;
	const pending: Promise<void>[] = [];
	for (const [key, cleanups] of abortedShells) {
		if (isShellSessionOwnedBy(key, agentSessionKey) || key.startsWith(asyncPrefix)) pending.push(...cleanups);
	}
	await Promise.all(pending);
}

/** Keeps `shell` alive while it has live background jobs; whether it had any. */
async function retainShellWithLiveBackgroundJobs(shell: ExecutionShell, sessionKey: string): Promise<boolean> {
	// Observed jobs have their own pins. A shell shared with unobserved runs (e.g. `!cmd`)
	// still needs the old retention path if one of those left an external behind.
	// Only a native shell observes jobs; a sandboxed shell's jobs always take this path.
	const onlyObserved = () =>
		shell instanceof Shell &&
		hasShellJobTransport(shell) &&
		!shell.heldProcesses().some(proc => proc.job === undefined);
	if (onlyObserved()) return false;
	let live: number;
	try {
		live = await shell.liveBackgroundJobCount();
	} catch {
		return false;
	}
	if (live <= 0) return false;
	retainedShells.set(shell, sessionKey);
	const interval = setInterval(() => {
		void shell
			.liveBackgroundJobCount()
			.then(remaining => {
				if (remaining > 0 && !onlyObserved()) return;
				clearInterval(interval);
				retainedShells.delete(shell);
			})
			.catch(() => {
				clearInterval(interval);
				retainedShells.delete(shell);
			});
	}, RETAIN_REAP_INTERVAL_MS);
	interval.unref?.();
	return true;
}

/**
 * A timer promise that resolves after {@link CANCELLED_RUN_SETTLE_TIMEOUT_MS};
 * the timer is unref'd so it never keeps the process alive on its own.
 */
function cancelledRunSettleDeadline(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const timer = setTimeout(resolve, CANCELLED_RUN_SETTLE_TIMEOUT_MS);
	timer.unref?.();
	return promise;
}

/** A persistent Shell whose command ended, and the command's options. */
interface ShellRelease {
	sessionKey: string;
	shell: ExecutionShell;
	options: BashExecutorOptions | undefined;
}

/**
 * Ends a command's turn on the persistent `shell` cached under `sessionKey`.
 * The session stays cached, background jobs included, unless `reset` (its state
 * is unknown: the run failed or never settled), it was released or left while
 * in use, or it belongs to a single `:async:` job.
 */
async function releasePersistentShell(
	{ sessionKey, shell, options }: ShellRelease,
	{ reset }: { reset: boolean },
): Promise<void> {
	shellSessionsInUse.delete(sessionKey);
	const releasedWhileInUse = shellSessions.get(sessionKey) !== shell;
	if (
		!reset &&
		!releasedWhileInUse &&
		!options?.sessionKey?.includes(":async:") &&
		options?.isSessionCurrent?.() !== false
	) {
		return;
	}
	// `:async:` keys are per-job (jobId is unique), and a left session is never
	// asked for again, so the Shell would otherwise stay in the process-global
	// map forever after completion. A session removed by `releaseShellSessions()`
	// while in use deferred background-job retention until its in-flight command
	// settled here.
	if (!releasedWhileInUse) {
		shellSessions.delete(sessionKey);
	}
	// Dropping the only reference to a per-call `:async:` or released Shell
	// SIGKILLs any `nohup`/`&` children (kill-on-drop). If the command left a live
	// background job, retain the Shell so the process survives across turns; it is
	// reaped once its last job exits and still dies with the harness. A reset
	// session tears down.
	if (!reset) {
		await retainShellWithLiveBackgroundJobs(shell, sessionKey);
	}
}

/**
 * {@link releasePersistentShell} for a cancelled command that returned before its
 * native run settled (an abort, or the JS watchdog): the session stays in use, so
 * overlapping commands run on forks of it, until the run settles and the session
 * carries on as after Ctrl+C. A run still pending at the deadline is wedged; its
 * session is dropped.
 */
function releaseOnceSettled(
	release: ShellRelease,
	runPromise: Promise<ShellRunResult>,
	abortCleanupPromise: Promise<void>,
): void {
	const settled = Promise.allSettled([runPromise, abortCleanupPromise]).then(() => true);
	const deadline = cancelledRunSettleDeadline().then(() => false);
	void Promise.race([settled, deadline]).then(usable => releasePersistentShell(release, { reset: !usable }));
}

/** A surface label as it appears in a namespaced shell key (`loop-condition`). */
const SHELL_SESSION_LABEL = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * Whether a shell cache key belongs to `agentSessionKey`, matching the session
 * key the shell was cached under: the id itself (the bash tool's own shells) or
 * one namespace of it, `<label>:<id>` (a `/loop` condition uses
 * `loop-condition:<id>`, eval `sh()` uses `eval:<id>`). A per-job
 * `<id>:async:<jobId>` key names no session, and a label must read like one, so
 * a key whose prefix is a path (`/work/repo:main`) is another session's, not a
 * namespace. The id itself is matched before any colon is read, so a session
 * whose own id contains one (a cwd-derived `/work/repo:main`) still releases
 * its shells.
 */
function isShellSessionOwnedBy(key: string, agentSessionKey: string): boolean {
	const sessionField = key.split("\n", 1)[0];
	if (sessionField === agentSessionKey) return true;
	const separator = sessionField.indexOf(":");
	if (separator === -1) return false;
	if (!SHELL_SESSION_LABEL.test(sessionField.slice(0, separator))) return false;
	return sessionField.slice(separator + 1) === agentSessionKey;
}

/**
 * Drops every persistent Shell owned by an agent session (see
 * {@link isShellSessionOwnedBy}: the id itself or one namespace of it). The map
 * is process-global, so without this each disposed session keeps its native
 * shell for the life of the process. A Shell with live background jobs is
 * retained until they exit, matching the `:async:` teardown; an in-flight run
 * keeps its own reference and retains live background jobs when it settles.
 * The sandbox hosts of the session and of each owned namespace are retired:
 * each exits once its in-flight runs settle, taking its shells' background
 * jobs with it.
 */
export function releaseShellSessions(agentSessionKey: string | undefined): void {
	if (!agentSessionKey) return;
	// `files:` is the host that performs the session's contained file-tool mutations.
	const owners = new Set([agentSessionKey, `eval:${agentSessionKey}`, `files:${agentSessionKey}`]);
	for (const [key, shell] of shellSessions) {
		if (!isShellSessionOwnedBy(key, agentSessionKey)) continue;
		owners.add(key.split("\n", 1)[0]);
		shellSessions.delete(key);
		if (!shellSessionsInUse.has(key)) void retainShellWithLiveBackgroundJobs(shell, key);
	}
	for (const owner of owners) {
		releaseSandboxHosts(owner);
	}
}

/**
 * Every live external the shells of an agent session hold, in or between runs (`&`/`nohup &`
 * jobs left running included), with whether the shell's `nohup` started it: its persistent
 * shells, its per-job `:async:` shells, and the shells retained for their background jobs.
 * Covers what the `OMP_BASH_SESSION` environment scan cannot see (macOS hides platform
 * binaries' env), and tells the shell's `nohup` (which does not mask SIGHUP) apart.
 */
export async function heldShellProcesses(agentSessionKey: string | undefined): Promise<HeldProcess[]> {
	if (!agentSessionKey) return [];
	const asyncPrefix = `${agentSessionKey}:async:`;
	const owned = (key: string) => isShellSessionOwnedBy(key, agentSessionKey) || key.startsWith(asyncPrefix);
	const shells: ExecutionShell[] = [];
	for (const [key, shell] of shellSessions) if (owned(key)) shells.push(shell);
	for (const [shell, key] of retainedShells) if (owned(key)) shells.push(shell);
	return (await Promise.all(shells.map(shell => shell.heldProcesses()))).flat();
}

/** Translate `ShellMinimizerSettings` into native `MinimizerOptions`, or `undefined` when disabled. */
export function buildMinimizerOptions(group: ShellMinimizerSettings): MinimizerOptions | undefined {
	if (!group.enabled) return undefined;
	return {
		enabled: true,
		settingsPath: group.settingsPath || undefined,
		only: group.only.length > 0 ? group.only : undefined,
		except: group.except.length > 0 ? group.except : undefined,
		maxCaptureBytes: group.maxCaptureBytes,
		sourceOutlineLevel: group.sourceOutlineLevel === "default" ? undefined : group.sourceOutlineLevel,
		legacyFilters: group.legacyFilters,
	};
}

function shellBasename(shell: string): string {
	return shell.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
}

function isBashShell(shell: string): boolean {
	const basename = shellBasename(shell);
	return basename.includes("bash");
}

const UNSUPPORTED_UNQUOTED_CD_CHARS = "\\$`;&|<>(){}*?[]!#\"'";

function hasUnsupportedUnquotedCdSyntax(value: string): boolean {
	for (const char of value) {
		if (/\s/.test(char) || UNSUPPORTED_UNQUOTED_CD_CHARS.includes(char)) return true;
	}
	return false;
}

export function isPersistentShellCdCommand(command: string): boolean {
	if (/[\r\n]/.test(command)) return false;

	const trimmed = command.trim();
	if (trimmed === "cd") return true;
	if (!trimmed.startsWith("cd") || !/[ \t]/.test(trimmed[2] ?? "")) return false;

	let rest = trimmed.slice(2).trim();
	if (rest === "" || rest === "--") return true;

	let hasOptionTerminator = false;
	if (/^--[ \t]/.test(rest)) {
		hasOptionTerminator = true;
		rest = rest.slice(2).trimStart();
	}
	if (rest === "") return true;

	const quote = rest[0];
	let target: string;
	let quoted = false;
	if (quote === `"` || quote === "'") {
		if (rest.length < 2 || rest[rest.length - 1] !== quote) return false;
		target = rest.slice(1, -1);
		if (target.includes(quote)) return false;
		if (quote === `"` && /[\\$`\r\n]/.test(target)) return false;
		quoted = true;
	} else {
		if (hasUnsupportedUnquotedCdSyntax(rest)) return false;
		target = rest;
	}

	if (target === "") return false;
	if (/^[+-]\d+$/.test(target)) return false;
	if (!hasOptionTerminator && target.startsWith("-") && target !== "-") return false;
	if (!quoted && target.startsWith("~") && target !== "~" && !target.startsWith("~/")) return false;
	return true;
}

function needsInteractiveShellArg(shell: string): boolean {
	const basename = shellBasename(shell);
	return basename.includes("zsh") || basename.includes("fish");
}

function supportsAutoUserShell(shell: string): boolean {
	const basename = shellBasename(shell);
	return basename.includes("bash") || basename.includes("zsh") || basename.includes("fish");
}

function hasInteractiveShellArg(args: string[]): boolean {
	return args.some(arg => arg === "--interactive" || /^-[^-]*i/.test(arg));
}

function ensureInteractiveShellArgs(shell: string, args: string[]): string[] {
	if (!needsInteractiveShellArg(shell)) return args;

	// fish sources the same config files (config.fish + conf.d) for interactive
	// shells as for login shells, so the inherited `-l` adds nothing — it only
	// marks the shell as login, firing `status is-login` blocks in user config
	// (agent/keychain setup, path mutation) on every `!` command. zsh keeps `-l`
	// because .zprofile is login-only. Args originate from procmgr's
	// getShellArgs(), so login only ever appears as a standalone `-l`/`--login`.
	const effectiveArgs = shellBasename(shell).includes("fish")
		? args.filter(arg => arg !== "-l" && arg !== "--login")
		: args;

	if (hasInteractiveShellArg(effectiveArgs)) return effectiveArgs;

	const commandIndex = effectiveArgs.findIndex(arg => arg === "-c" || arg === "--command");
	if (commandIndex !== -1) {
		return [...effectiveArgs.slice(0, commandIndex), "-i", ...effectiveArgs.slice(commandIndex)];
	}

	const compactCommandIndex = effectiveArgs.findIndex(arg => /^-[^-]*c[^-]*$/.test(arg));
	if (compactCommandIndex !== -1) {
		return effectiveArgs.map((arg, index) => (index === compactCommandIndex ? arg.replace("c", "ic") : arg));
	}

	return [...effectiveArgs, "-i"];
}

function buildUserShellCommand(shell: string, args: string[], command: string): string {
	return quotePosixArgv([shell, ...ensureInteractiveShellArgs(shell, args), command]);
}

function resolveUserShellConfig(settings: Settings, baseConfig: ShellConfig): ShellConfig {
	const customShellPath = cfgShellPath.get(settings);
	const envShell = Bun.env.SHELL;
	if (customShellPath || process.platform === "win32" || !envShell || envShell === baseConfig.shell) {
		return baseConfig;
	}
	if (!supportsAutoUserShell(envShell) || !isExecutable(envShell)) {
		return baseConfig;
	}

	return {
		...baseConfig,
		shell: envShell,
		env: {
			...baseConfig.env,
			SHELL: envShell,
		},
	};
}

/**
 * Env for the user-shell PTY path: keep the non-interactive guards (pagers,
 * editors, credential prompts) but restore color — the PTY makes stdout a
 * TTY, so TERM/NO_COLOR/CI are all that keep tools monochrome.
 */
function buildUserShellPtyEnv(
	shellEnv: Record<string, string>,
	commandEnv: Record<string, string>,
): Record<string, string> {
	const env: Record<string, string> = { ...shellEnv, ...commandEnv, TERM: "xterm-256color" };
	delete env.NO_COLOR;
	delete env.CI;
	return env;
}

/**
 * Run a user-shell command on a headless PTY. Interactive zsh/fish startup
 * (zle, job control, gitstatus) requires a real TTY — piping through the
 * embedded shell produces `can't change option: zle` noise and colorless
 * output. Raw bytes stream to `pty.onChunk` for virtual-terminal rendering;
 * the sink keeps the sanitized capture for the transcript and the model.
 */
async function executeUserShellPty(run: {
	shell: string;
	args: string[];
	command: string;
	cwd: string | undefined;
	env: Record<string, string>;
	pty: BashPtyOptions;
	timeoutMs: number | undefined;
	signal: AbortSignal | undefined;
	sink: OutputSink;
	graphics: TerminalGraphicsDecoder;
	dump: (notice?: string) => Promise<OutputSummary & { images?: ImageContent[] }>;
}): Promise<BashResult> {
	const session = new PtySession();
	const newlines = new StreamNewlineNormalizer();
	// Nothing plays terminal behind this PTY, so a probing program (gh, termenv)
	// waits out its reply timeout (#10214). Answer its queries from the output.
	// ConPTY answers its own session-start cursor handshake (crates/natives/src/pty.rs),
	// so that one query stays unanswered on Windows.
	const responder = new TerminalQueryResponder({ hostCursorHandshake: process.platform === "win32" });
	const result = await session.startArgv(
		{
			application: run.shell,
			args: [...ensureInteractiveShellArgs(run.shell, run.args), run.command],
			cwd: run.cwd,
			env: run.env,
			timeoutMs: run.timeoutMs,
			signal: run.signal,
			cols: run.pty.cols,
			rows: run.pty.rows,
		},
		(err, chunk) => {
			if (err || !chunk) return;
			const reply = responder.feed(chunk);
			if (reply) {
				try {
					session.write(reply);
				} catch {
					// The command exited between its output and the reply.
				}
			}
			run.pty.onChunk(chunk);
			// Preserve raw bytes for the terminal display, but extract graphics
			// before the transcript sink sanitizes or truncates the clean text.
			const clean = run.graphics.push(chunk);
			if (clean) run.sink.push(newlines.push(clean));
		},
		err => {
			if (err) return;
			run.pty.onStdin?.(data => {
				try {
					session.write(data);
				} catch {
					// The command exited between the keystroke and the write.
				}
			});
		},
	);
	if (result.timedOut) {
		return {
			exitCode: undefined,
			cancelled: true,
			timedOut: true,
			...(await run.dump(formatTimeoutNotice(run.timeoutMs))),
		};
	}
	if (result.cancelled) {
		return {
			exitCode: undefined,
			cancelled: true,
			...(await run.dump("cancelled")),
		};
	}
	return {
		exitCode: result.exitCode,
		cancelled: false,
		...(await run.dump()),
	};
}

/**
 * Settings the shell configuration of an `executeBash` call comes from. While the sandbox is enabled,
 * a call that runs on the host (the user's `!` commands, an unsandboxed scope, …) takes it from the
 * operator layers only: a contained command can write the project's `.omp/config.yml`, and a
 * project-layer `shellPath` would otherwise run in this trusted process. Contained calls keep the
 * effective configuration (the shell runs in the container; see the snapshot rule below).
 */
function hostShellSettings(settings: Settings, contained: boolean): Settings {
	if (contained || !sandboxEnabled(settings)) return settings;
	return settings.grantAuthority();
}

export async function executeBash(command: string, options?: BashExecutorOptions): Promise<BashResult> {
	const settings = await Settings.init();
	// The user's own `!` commands are not agent actions and stay unsandboxed.
	const workspace = options?.useUserShell === true ? undefined : options?.sandboxWorkspace;
	// Throws `SandboxUnavailableError` when the sandbox is required but no backend can provide it.
	const sandbox =
		workspace === undefined ? undefined : await SandboxRuntime.forScope(workspace, options?.sandboxScope ?? "bash");
	// Sandbox switched off (or unavailable): the caller's contained hosts in this workspace (its
	// session's, or the anonymous pool's without one) are no longer used. The pool keys hosts by the
	// runtime's pinned workspace, which `pinnedWorkspace` resolves without creating a runtime.
	if (!sandbox && workspace !== undefined) {
		releaseSandboxHosts(options?.sessionKey?.split(":async:")[0], SandboxRuntime.pinnedWorkspace(workspace));
	}
	const shellSettings = hostShellSettings(settings, sandbox !== undefined);
	const baseShellConfig = shellSettings.getShellConfig();
	const shellConfig =
		options?.useUserShell === true ? resolveUserShellConfig(shellSettings, baseShellConfig) : baseShellConfig;
	const { shell, args, env: shellEnv, prefix } = shellConfig;
	const bashShell = isBashShell(shell);
	// `!` hotkey commands on zsh/fish run in a real PTY: interactive shell
	// startup (zle, job control, gitstatus) needs a TTY, and tools only emit
	// color when stdout is one. bash keeps the snapshot + embedded-shell path;
	// `cd` keeps the persistent shell so the session cwd can follow it.
	const ptyRequest = options?.pty;
	const usePty =
		ptyRequest !== undefined &&
		options?.useUserShell === true &&
		!bashShell &&
		supportsAutoUserShell(shell) &&
		$env.PI_NO_PTY !== "1" &&
		!isPersistentShellCdCommand(command);
	const minimizer = options?.minimize === false ? undefined : buildMinimizerOptions(cfgShellMinimizer.get(settings));

	// Preserve the caller's logical cwd string. The embedded shell uses this value to update `PWD` and its
	// internal working directory, so realpathing here collapses symlinks before the shell sees them.
	const commandCwd = options?.cwd;
	const virtualCwd = commandCwd !== undefined && URL_CWD_RE.test(commandCwd);
	if (virtualCwd && (usePty || !options?.filesystem)) {
		throw new Error(`Working directory ${commandCwd} needs the embedded shell with an injected filesystem`);
	}
	// Fold the repo's direnv/devenv env into the command + env so devenv tools
	// land on PATH; the caller's explicit `env` still wins. Thread the caller's
	// signal + timeout so an aborted / short-timeout call can't hang on a cold
	// `.envrc` load before the abort listener is installed. The helper applies
	// the configured shell `prefix` after any `unset -v` it prepends. A URL cwd
	// has no `.envrc` on the host. The rc snapshot is independent, so both load
	// concurrently.
	// Building the snapshot runs the configured shell here, in the trusted process. A contained call
	// must never run a shell the project layer chose (a contained command can write `.omp/config.yml`,
	// and a cloned repo can ship one): such a call gets no host-side snapshot.
	const hostSnapshot =
		bashShell && (!sandbox || cfgShellPath.get(settings) === cfgShellPath.get(settings.grantAuthority()));
	const [snapshotPath, preflight] = await Promise.all([
		hostSnapshot ? getOrCreateSnapshot(shell, shellEnv) : null,
		applyDirenvPreflight(command, commandCwd ?? process.cwd(), {
			callerEnv: options?.env,
			signal: options?.signal,
			timeoutMs: cfgBashDirenvLoadTimeoutMs.get(settings),
			callerTimeoutMs: options?.timeout,
			// A contained command never gets the host-side direnv load: `.envrc` and what it sources are
			// files the contained agent can write, and the load runs in this trusted process.
			direnvSetting: virtualCwd || sandbox ? "off" : cfgBashDirenv.get(settings),
			commandPrefix: prefix,
		}),
	]);
	const commandEnv = buildNonInteractiveEnv(preflight.env, { inheritLocale: options?.useUserShell === true });
	const runCdInPersistentShell = options?.useUserShell === true && !prefix && isPersistentShellCdCommand(command);
	// Never wrap in cmd.exe: it is only the Windows no-bash fallback for spawn
	// paths, and the embedded shell runs the POSIX line better directly.
	const finalCommand =
		options?.useUserShell === true && !bashShell && !isCmdShell(shell) && !runCdInPersistentShell
			? buildUserShellCommand(shell, args, preflight.command)
			: preflight.command;

	// Create output sink for truncation and artifact handling
	const graphics = new TerminalGraphicsDecoder();
	const onChunk = usePty ? undefined : options?.onChunk;
	const onPreview = usePty ? undefined : options?.onPreview;
	const sink: OutputSink = new OutputSink({
		onChunk:
			onChunk || onPreview
				? chunk => {
						onChunk?.(chunk);
						onPreview?.(sink.preview());
					}
				: undefined,
		allocateArtifact: options?.allocateArtifact,
		sanitizeOutput: options?.sanitizeOutput,
		...resolveOutputSinkWindows(settings),
		artifactMaxBytes: resolveOutputSinkArtifactMaxBytes(settings),
		maxColumns: resolveOutputMaxColumns(settings),
		chunkThrottleMs: onChunk || onPreview ? (options?.chunkThrottleMs ?? 50) : 0,
	});

	// sink.push() is synchronous — buffer management, counters, and onChunk
	// all run inline. File writes (artifact path) are handled asynchronously
	// inside the sink. No promise chain needed.
	let acceptingChunks = true;
	let graphicsFinished = false;
	let decodedImages: ImageContent[] = [];
	const enqueueChunk = (chunk: string) => {
		if (!acceptingChunks) return;
		const clean = graphics.push(chunk);
		if (!clean) return;
		options?.onRawChunk?.(clean);
		sink.push(clean);
	};
	const dump = async (notice?: string): Promise<OutputSummary & { images?: ImageContent[] }> => {
		if (!graphicsFinished) {
			graphicsFinished = true;
			const tail = graphics.finish();
			if (tail) {
				options?.onRawChunk?.(tail);
				sink.push(tail);
			}
			decodedImages = await graphics.images();
		}
		const summary = await sink.dump(notice);
		const output = await appendImageLinks(summary.output, decodedImages);
		return {
			...summary,
			output,
			...(decodedImages.length > 0 ? { images: decodedImages } : {}),
		};
	};

	if (options?.signal?.aborted) {
		return {
			exitCode: undefined,
			cancelled: true,
			...(await dump("cancelled")),
		};
	}

	if (usePty && ptyRequest) {
		const requestedMs = options?.timeout;
		try {
			return await executeUserShellPty({
				shell,
				args,
				command: preflight.command,
				cwd: commandCwd,
				env: buildUserShellPtyEnv(shellEnv, commandEnv),
				pty: ptyRequest,
				timeoutMs: requestedMs === 0 ? undefined : Math.max(1_000, requestedMs ?? 300_000),
				signal: options?.signal,
				sink,
				graphics,
				dump,
			});
		} finally {
			await sink.dispose();
		}
	}

	// The embedded shell reads its builtin switches from the session env; a
	// different env also keys a separate persistent session.
	const baseSessionEnv = sandbox ? containedProcessEnv(sandbox, shellEnv) : shellEnv;
	const sessionEnv = {
		...baseSessionEnv,
		...touchHookEnv(undefined, baseSessionEnv),
		...(options?.gitGuard ? { PI_GIT_GUARD: "1", PI_GIT_GUARD_OVNFS: options.ovnfs ?? "" } : {}),
	};
	// Daemon-backed commands like ovnfs report over the touch channel even on Linux: the writes
	// happen outside the invoking process tree. Only interpreter preloads are redundant with seccomp.
	// A contained run's host tracks its programs through a route of its own (`touch` below).
	const touchTracked = Boolean(options?.filesystem?.onFileChange);
	const daemonTouch = touchTracked && !sandbox;
	const seccompTracking = daemonTouch && hasSeccompTracking();
	const preloadHooks = daemonTouch && !seccompTracking;
	const shellOptions = {
		sessionEnv,
		snapshotPath: snapshotPath ?? undefined,
		minimizer,
	};
	// Under the sandbox, shells live in the session's contained host; the policy fingerprint keys a
	// separate persistent session, so a policy change starts fresh shells in a host under it.
	const shells: ShellFactory = sandbox
		? sandboxShellFactory(sandbox, {
				agentSessionKey: options?.sessionKey?.split(":async:")[0],
				cwd: workspace!,
				extraRead: snapshotPath ? [snapshotPath] : undefined,
				extraWrite: options?.sandboxExtraWrite,
				// An eval cell's `sh()` host gets its own proxy port: the eval call watching it owns its refusals.
				egressScope: options?.sandboxScope === "eval" ? EVAL_EGRESS_SCOPE : undefined,
			})
		: NATIVE_SHELLS;
	const sessionKey = buildSessionKey(
		shell,
		prefix,
		snapshotPath,
		sessionEnv,
		options?.sessionKey,
		minimizer,
		sandbox?.fingerprint(),
	);
	// A sandboxed session whose host was retired or died cannot run again.
	if (shellSessions.get(sessionKey)?.closed) {
		shellSessions.delete(sessionKey);
	}

	// A persistent Shell runs one command at a time (the native session is a
	// mutex-guarded queue and `abort()` kills every in-flight run on it). When
	// parallel bash calls overlap on the same key, the first one owns the
	// persistent session; the rest run in one-shot forks of it, which start
	// from the session's state before the owner's command and carry what they
	// set back into it once they end. A cancelled command keeps owning the
	// session until its native run settles.
	const sessionBusy = shellSessionsInUse.has(sessionKey);
	let shellSession = sessionBusy ? undefined : shellSessions.get(sessionKey);
	if (!shellSession && !sessionBusy) {
		const seed =
			options?.seedSessionKey === undefined
				? undefined
				: shellSessions.get(
						buildSessionKey(
							shell,
							prefix,
							snapshotPath,
							sessionEnv,
							options.seedSessionKey,
							minimizer,
							sandbox?.fingerprint(),
						),
					);
		shellSession = seed?.fork() ?? shells.create(shellOptions);
		shellSessions.set(sessionKey, shellSession);
	}
	const busyShell = sessionBusy ? shellSessions.get(sessionKey) : undefined;
	const executionShell = shellSession ?? busyShell?.fork() ?? shells.create(shellOptions);
	if (shellSession) {
		shellSessionsInUse.add(sessionKey);
	}
	// A fork's run settled: carry what it set into the session's shell, and keep
	// the fork alive while background jobs it started run (dropping it kills them).
	// Only a native shell publishes observed jobs; a sandboxed shell's jobs keep the retention path.
	const jobShell = executionShell instanceof Shell ? executionShell : undefined;
	const launch = options?.useUserShell || !jobShell ? undefined : options?.backgroundJobs;
	const controller = launch && shellJobController(launch.manager);
	let admission: ShellJobAdmission | undefined;
	let published: PublishedShellJob[] | undefined;
	const settleFork = async (): Promise<{ fork?: ShellForkOutcome }> => {
		if (!sessionBusy) return {};
		const carried = (await busyShell?.adopt(executionShell)) ?? false;
		const jobs = launch ? !!published?.length : await retainShellWithLiveBackgroundJobs(executionShell, sessionKey);
		return { fork: { carried, jobs } };
	};
	const userSignal = options?.signal;
	const runAbortController = new AbortController();
	let abortCleanupPromise: Promise<void> | undefined;
	const abortShell = (): Promise<void> => {
		abortCleanupPromise ??= executionShell.abort().catch(() => undefined);
		return abortCleanupPromise;
	};
	const abortCurrentExecution = () => {
		if (!runAbortController.signal.aborted) {
			runAbortController.abort();
		}
		void abortShell();
	};
	const abortDeferred = Promise.withResolvers<"abort">();
	const abortHandler = () => {
		abortCurrentExecution();
		abortDeferred.resolve("abort");
	};
	if (userSignal) {
		userSignal.addEventListener("abort", abortHandler, { once: true });
	}

	let timeoutTimer: NodeJS.Timeout | undefined;
	const timeoutDeferred = Promise.withResolvers<"timeout">();
	const requestedTimeoutMs = options?.timeout;
	const deadlineTimeoutMs = requestedTimeoutMs === 0 ? undefined : Math.max(1_000, requestedTimeoutMs ?? 300_000);
	// A contained run's host shell cannot see its deadline's pauses (a verdict wait): the watchdog below owns it.
	const nativeTimeoutMs =
		requestedTimeoutMs !== undefined && requestedTimeoutMs > 0 && !(sandbox && options?.deadline)
			? requestedTimeoutMs
			: undefined;
	const nativeOwnsTimeout = nativeTimeoutMs !== undefined;
	if (deadlineTimeoutMs !== undefined) {
		const fallbackTimeoutMs = nativeOwnsTimeout
			? deadlineTimeoutMs + NATIVE_TIMEOUT_FALLBACK_GRACE_MS
			: deadlineTimeoutMs;
		let fallbackAt = performance.now() + fallbackTimeoutMs;
		const onDeadline = (): void => {
			// A timer can fire early by the clock the deadline and wall time use: after the
			// host slept, timers count the sleep while the native deadline does not. Wait out
			// the rest, or a running command is reported timed out (and the backend hung)
			// with wall time well under its deadline.
			const remainingMs = fallbackAt - performance.now();
			if (remainingMs > 0) {
				timeoutTimer = setTimeout(onDeadline, remainingMs);
				return;
			}
			// A paused deadline is still running: re-check while it is paused, and once it runs again,
			// at its own end (plus the grace when the native shell enforces it).
			const deadlineLeftMs = options?.deadline ? options.deadline.remainingMs() : 0;
			if (deadlineLeftMs !== 0) {
				const graceMs = nativeOwnsTimeout ? NATIVE_TIMEOUT_FALLBACK_GRACE_MS : 0;
				const nextMs = deadlineLeftMs === null ? graceMs || PAUSED_DEADLINE_POLL_MS : deadlineLeftMs + graceMs;
				fallbackAt = performance.now() + nextMs;
				timeoutTimer = setTimeout(onDeadline, nextMs);
				return;
			}
			// Explicit timeouts are enforced inside omp-natives via `timeoutMs`.
			// Give native cancellation time to flush pipeline output and drain the
			// N-API bridge before this result-only watchdog gives up on the run.
			if (!nativeOwnsTimeout) {
				abortCurrentExecution();
			}
			timeoutDeferred.resolve("timeout");
		};
		timeoutTimer = setTimeout(onDeadline, fallbackTimeoutMs);
	}

	let touchRoute: DaemonTouchRoute | undefined;
	let resetSession = false;
	// Set when the command returns before its native run settled.
	let unsettled: { run: Promise<ShellRunResult>; cleanup: Promise<void> } | undefined;
	const runTrace = options?.onTrace ? shells.trace(finalCommand) : undefined;
	// The result lists the egress refusals from here on, and those of this run's own requests.
	const blockedSince = Date.now();
	const egressCall = sandbox?.beginEgressCall();
	const tracePoll = runTrace && options?.onTrace ? pollRunTrace(runTrace, options.onTrace) : undefined;
	// The last snapshot once the run settled (any outcome); `stop()` is idempotent past the first call.
	let finalTrace: ShellTrace | undefined;
	const settleTrace = (): { trace: ShellTrace } | Record<string, never> => {
		if (tracePoll) {
			finalTrace ??= tracePoll.stop();
		}
		return finalTrace ? { trace: finalTrace } : {};
	};

	try {
		const hook = preloadHooks ? await touchHookDir() : undefined;
		const hostTouch = sandbox && touchTracked ? { hook: await touchHookDir(), ovnfs: options?.ovnfs } : undefined;
		if (daemonTouch) {
			const step = commandEnv.PI_TOOL_CALL_ID || "bash";
			touchRoute = await openDaemonTouch(`${step}:${++touchStepSeq}`);
		}
		if (userSignal?.aborted || runAbortController.signal.aborted) {
			return {
				exitCode: undefined,
				cancelled: true,
				...settleTrace(),
				...(await dump("cancelled")),
			};
		}
		const runEnv = touchRoute
			? {
					...commandEnv,
					// The shell adds the hook to each launch; its variables hold only the user's values.
					...(hook ? { ...touchHookEnv(undefined, commandEnv), [TOUCH_HOOK_ENV]: hook } : {}),
					[TOUCH_SOCK_ENV]: touchRoute.sock,
					[TOUCH_ID_ENV]: touchRoute.id,
					[TOUCH_SYNC_ENV]: "0",
					...(seccompTracking && options?.ovnfs ? { PI_TOUCH_OVNFS: options.ovnfs } : {}),
				}
			: commandEnv;
		if (controller && launch && jobShell) {
			admission = controller.admit(jobShell, launch);
		}
		const runPromise = executionShell.run(
			{
				command: finalCommand,
				cwd: commandCwd,
				// A contained run's overlay gets the same container env rules as its session (temp dir, proxy).
				env: sandbox ? sandboxProcessEnv(sandbox, runEnv) : runEnv,
				observeJobs: admission !== undefined,
				jobLimit: admission?.jobLimit,
				timeoutMs: nativeTimeoutMs,
				deadline: nativeTimeoutMs === undefined ? undefined : options?.deadline,
				signal: runAbortController.signal,
				filesystem: options?.filesystem,
				speech: options?.speech,
				commands: options?.commands,
				streams: options?.streams,
				trace: runTrace,
				// The proxy credentials that mark the run's requests as its own (a sandboxed shell only).
				...(egressCall ? { egress: { user: egressCall.user, password: egressCall.token } } : {}),
				...(hostTouch ? { touch: hostTouch } : {}),
			},
			(err, chunk) => {
				if (!err) {
					enqueueChunk(chunk);
				}
			},
		);
		options?.onStart?.(() => executionShell.pids());

		const winner = await Promise.race<
			{ kind: "result"; result: ShellRunResult } | { kind: "timeout" } | { kind: "abort" }
		>([
			runPromise.then(result => ({ kind: "result" as const, result })),
			timeoutDeferred.promise.then(kind => ({ kind })),
			abortDeferred.promise.then(kind => ({ kind })),
		]);

		if (winner.kind === "timeout" || winner.kind === "abort") {
			acceptingChunks = false;
			const cleanupPromise = abortShell();
			if (controller && admission && jobShell) {
				const held = admission;
				admission = undefined;
				void runPromise
					.then(
						result => controller.discard(jobShell, result.jobs),
						() => {},
					)
					.finally(() => held.release());
			}
			if (shellSession) {
				unsettled = { run: runPromise, cleanup: cleanupPromise };
			} else {
				void Promise.allSettled([runPromise, cleanupPromise]).then(settleFork);
			}
			if (winner.kind === "abort") {
				trackAbortedShell(options?.sessionKey, runPromise, cleanupPromise);
			}
			let notice = "cancelled";
			if (winner.kind === "timeout" && deadlineTimeoutMs !== undefined) {
				// With an explicit timeout the native shell owns enforcement and
				// this JS timer is only a backstop. If it still wins, the native
				// run never returned — any output is stuck in the undrained pipe,
				// so this is not a confirmed empty run (#10308).
				notice = formatTimeoutNotice(deadlineTimeoutMs);
				if (nativeOwnsTimeout) notice += "; shell unresponsive, output may be incomplete";
			}
			return {
				exitCode: undefined,
				cancelled: true,
				...(winner.kind === "timeout" ? { timedOut: true } : {}),
				...settleTrace(),
				sandbox: sandbox?.resultMeta({ blockedSince, call: egressCall }),
				...(await dump(notice)),
			};
		}
		if (timeoutTimer) {
			clearTimeout(timeoutTimer);
			timeoutTimer = undefined;
		}

		if (controller && launch && admission && jobShell && winner.result.jobs.length > 0) {
			if (winner.result.cancelled || winner.result.timedOut) controller.discard(jobShell, winner.result.jobs);
			else published = controller.publish(jobShell, winner.result.jobs, launch, admission);
		}
		// Handle timeout
		if (winner.result.timedOut) {
			const annotation = formatTimeoutNotice(options?.timeout || undefined);
			return {
				exitCode: undefined,
				cancelled: true,
				timedOut: true,
				...settleTrace(),
				...(await settleFork()),
				sandbox: sandbox?.resultMeta({ blockedSince, call: egressCall }),
				...(await dump(annotation)),
			};
		}

		// Handle cancellation
		if (winner.result.cancelled) {
			return {
				exitCode: undefined,
				cancelled: true,
				...settleTrace(),
				...(await settleFork()),
				sandbox: sandbox?.resultMeta({ blockedSince, call: egressCall }),
				...(await dump("cancelled")),
			};
		}

		// When the native minimizer rewrote the output, persist the original and
		// swap the sink's accumulated raw stream for the minimized text with an
		// `[raw output: <spill url>]` footer so the agent can retrieve the raw bytes
		// losslessly. The minimized text is a lossy summary, so substitute it
		// only once the original is addressable — a caller that returns no id
		// (or an unavailable allocator) must keep the raw stream rather than
		// silently dropping the diagnostics the summary elided.
		const minimized = winner.result.minimized;
		let minimizedMeta: MinimizedMeta | undefined;
		if (minimized && minimized.text !== minimized.originalText) {
			const info = {
				filter: minimized.filter,
				inputBytes: minimized.inputBytes,
				outputBytes: minimized.outputBytes,
			};
			const artifactId = options?.onMinimizedSave
				? await options.onMinimizedSave(minimized.originalText, info)
				: undefined;
			if (artifactId) {
				minimizedMeta = { ...info, artifactId };
				// The decoder above already owns image extraction from the streamed
				// lossless output. Scrub any graphics frames repeated by the native
				// minimizer without feeding them back into that decoder.
				const minimizedGraphics = new TerminalGraphicsDecoder();
				const minimizedText = minimizedGraphics.push(minimized.text) + minimizedGraphics.finish();
				sink.replace(minimizedText);
				const sep = minimizedText.endsWith("\n") ? "" : "\n";
				// The label keeps its own line so the `[raw output: …]` line stays parseable.
				sink.push(
					`${sep}[output summarized by the ${minimized.filter} filter; pipe through \`| cat\` for verbatim output]\n${formatRawOutputNotice(artifactId)}\n`,
				);
			}
		}

		// Normal completion. A tail the native bridge discarded is surfaced, never passed off as the whole output.
		// The minimizer's rewrite comes from the native capture, so it is whole even when the stream was not.
		const outputIncomplete = winner.result.outputIncomplete && !minimizedMeta;
		const exitCode = winner.result.exitCode;
		const trace = settleTrace();
		const summary = await dump(outputIncomplete ? formatOutputIncompleteNotice(exitCode) : undefined);
		return {
			exitCode,
			cancelled: false,
			...(published && { backgroundJobs: published }),
			workingDir: winner.result.workingDir,
			...(winner.result.movedCwd ? { movedCwd: true } : {}),
			...(winner.result.errexit ? { errexit: true } : {}),
			...(winner.result.exited ? { exited: true } : {}),
			...(minimizedMeta ? { minimized: minimizedMeta } : {}),
			...(outputIncomplete ? { outputIncomplete: true } : {}),
			...trace,
			...(await settleFork()),
			// `output` only for a non-zero exit (denial heuristic).
			sandbox: sandbox?.resultMeta({
				blockedSince,
				call: egressCall,
				output: exitCode !== 0 ? summary.output : undefined,
				exitCode,
			}),
			...summary,
		};
	} catch (err) {
		resetSession = true;
		throw err;
	} finally {
		admission?.release();
		settleTrace();
		egressCall?.end();
		await sink.dispose();
		touchRoute?.close();
		if (timeoutTimer) {
			clearTimeout(timeoutTimer);
		}
		if (userSignal) {
			userSignal.removeEventListener("abort", abortHandler);
		}
		if (shellSession) {
			const release = { sessionKey, shell: shellSession, options };
			if (unsettled) {
				releaseOnceSettled(release, unsettled.run, unsettled.cleanup);
			} else {
				await releasePersistentShell(release, { reset: resetSession });
			}
		}
	}
}

function buildSessionKey(
	shell: string,
	prefix: string | undefined,
	snapshotPath: string | null,
	env: Record<string, string>,
	agentSessionKey?: string,
	minimizer?: MinimizerOptions,
	sandboxFingerprint?: string,
): string {
	const entries = Object.entries(env);
	entries.sort(([a], [b]) => a.localeCompare(b));
	const envSerialized = entries.map(([key, value]) => `${key}=${value}`).join("\n");
	const minimizerSerialized = minimizer ? JSON.stringify(minimizer) : "";
	const parts = [agentSessionKey ?? "", shell, prefix ?? "", snapshotPath ?? "", envSerialized, minimizerSerialized];
	if (sandboxFingerprint !== undefined) parts.push(`sandbox:${sandboxFingerprint}`);
	return parts.join("\n");
}
