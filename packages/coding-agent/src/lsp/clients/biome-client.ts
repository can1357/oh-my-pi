/**
 * Biome CLI-based linter client.
 * Uses Biome's CLI with JSON output instead of LSP (which has stale diagnostics issues).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { logger, postmortem, ptree } from "@oh-my-pi/pi-utils";
import type { Diagnostic, DiagnosticSeverity, LinterClient, ServerConfig } from "../../lsp/types";

/**
 * A single diagnostic from Biome's `--reporter=json` output (Biome 2.x).
 * Positions are 1-indexed `{ line, column }` pairs; the path is relative to the CLI's cwd.
 */
interface BiomeDiagnostic {
	category: string; // e.g., "lint/correctness/noUnusedVariables"
	severity: string;
	message: string;
	location?: {
		path?: string;
		start?: { line: number; column: number };
		end?: { line: number; column: number };
	};
}

/** Where one Biome run happens for one file. */
interface BiomeRun {
	/** The run's cwd: the nearest directory holding a root marker, or the session's cwd for a server without markers. */
	root: string;
	/** The path Biome gets: the file's real path, or the path as given for a server without markers. */
	file: string;
}

const SEVERITIES: Record<string, DiagnosticSeverity> = { error: 1, warning: 2, info: 3, hint: 4 };

/**
 * Wall-clock bound of one linter run when its caller grants no longer budget ({@link LinterCliLimits.budgetMs}), so
 * that a caller whose signal never fires (`format`) is still bounded. It is the longest budget a caller gives a
 * post-write lint with default settings: the floor of the deferred writethrough fetch (`writethrough.ts`), above its
 * 22 s per-server pipeline (12 s wait + 10 s grace, `diagnostics.ts`). A legitimate lint of one file in a large
 * monorepo took 11 to 16 s on a loaded machine.
 */
export const LINTER_CLI_TIMEOUT_MS = 25_000;

/**
 * Bound on the resident memory of one linter run's whole process tree (Linux). The largest legitimate run measured,
 * one file in a large monorepo, peaked at 2.5 GiB; Biome runs that ran away grew past 100 GiB.
 */
export const LINTER_CLI_MAX_RSS_BYTES = 4 * 1024 ** 3;

/**
 * How often the memory cap reads the tree's resident memory. At the fastest growth measured for Biome, about 0.4 GiB/s,
 * a tree passes the cap by about 0.1 GiB before a poll sees it; faster growth passes it by more, and a process that
 * peaks and exits between two polls is not seen.
 */
const RSS_POLL_MS = 250;

/** Bounds of one {@link runLinterCli} run. */
export interface LinterCliLimits {
	/** The run's own wall-clock bound in ms; defaults to {@link LINTER_CLI_TIMEOUT_MS}. */
	timeoutMs?: number;
	/** How long the caller waits for the run, in ms: the run's wall-clock bound is never shorter. */
	budgetMs?: number;
	/** Bound in bytes on the resident memory of the run's process tree (Linux); defaults to {@link LINTER_CLI_MAX_RSS_BYTES}. */
	maxRssBytes?: number;
}

export interface LinterCliResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	/** The bound that ended the run. The output of a run ended this way is incomplete and is dropped. */
	exceeded?: "timeout" | "memory";
}

/**
 * The failure of a linter run that a bound ended: the linter reported nothing, so the file is unverified, and a client
 * throws this instead of returning no diagnostics, which every caller reads as a clean file.
 */
export class LinterBoundError extends Error {
	constructor(
		linter: string,
		readonly exceeded: "timeout" | "memory",
	) {
		super(`${linter} ended at its ${exceeded === "memory" ? "memory cap" : "time limit"}; the file is unverified`);
		this.name = "LinterBoundError";
	}
}

export function linterBoundError(linter: string, exceeded: "timeout" | "memory"): LinterBoundError {
	return new LinterBoundError(linter, exceeded);
}

/** The VmRSS of a `/proc` status file in bytes; null when it cannot be read or has no VmRSS line. */
function statusResidentBytes(statusPath: string): number | null {
	try {
		const match = /^VmRSS:\s+(\d+) kB$/m.exec(fs.readFileSync(statusPath, "utf8"));
		return match ? Number(match[1]) * 1024 : null;
	} catch {
		return null;
	}
}

/**
 * Resident memory of `pid` in bytes, from `/proc`; 0 when it has ended or cannot be read. A thread-group leader that
 * exited reports no VmRSS while its other threads run on, so the threads' own status files are read too: they share
 * one address space, and the first that reports it counts.
 */
function residentBytes(pid: number): number {
	const own = statusResidentBytes(`/proc/${pid}/status`);
	if (own !== null) return own;
	for (const tid of taskIds(pid)) {
		const shared = statusResidentBytes(`/proc/${pid}/task/${tid}/status`);
		if (shared !== null) return shared;
	}
	return 0;
}

/** The thread ids of `pid`, from `/proc/<pid>/task`; empty when it has ended or cannot be read. */
function taskIds(pid: number): string[] {
	try {
		return fs.readdirSync(`/proc/${pid}/task`);
	} catch {
		return [];
	}
}

/** The state letter of a `/proc` stat file (field 3); null when it cannot be read. */
function statState(statPath: string): string | null {
	try {
		const stat = fs.readFileSync(statPath, "utf8");
		return stat.charAt(stat.lastIndexOf(")") + 2) || null;
	} catch {
		return null;
	}
}

const isDeadState = (state: string | null) => state === null || state === "Z" || state === "X";

/**
 * Whether a thread of `pid` still runs. A zombie is dead, except a thread-group leader that exited while its other
 * threads run on: it shows as a zombie, and a signal to its pid still reaches those threads.
 */
function runs(pid: number): boolean {
	if (!isDeadState(statState(`/proc/${pid}/stat`))) return true;
	return taskIds(pid).some(tid => !isDeadState(statState(`/proc/${pid}/task/${tid}/stat`)));
}

/** Whether this kernel lists a task's children in `/proc/<pid>/task/<tid>/children` (CONFIG_PROC_CHILDREN). */
const PROC_LISTS_CHILDREN = process.platform === "linux" && fs.existsSync(`/proc/self/task/${process.pid}/children`);

/** The fields of `/proc/<pid>/stat` after the command name, from the state (field 3) on; null when it has ended. */
function statFields(pid: number): string[] | null {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	} catch {
		return null;
	}
}

/** Child pids of `pid`, from `/proc/<pid>/task/<tid>/children`; empty when it has ended or cannot be read. */
function listedChildPids(pid: number): number[] {
	const children: number[] = [];
	for (const tid of taskIds(pid)) {
		let listed: string;
		try {
			listed = fs.readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
		} catch {
			continue;
		}
		for (const field of listed.split(" ")) {
			const child = Number.parseInt(field, 10);
			if (child > 0) children.push(child);
		}
	}
	return children;
}

/** Every process's children, by the parent pid each process's `/proc/<pid>/stat` names. */
function scannedChildPids(): Map<number, number[]> {
	const children = new Map<number, number[]>();
	let entries: string[];
	try {
		entries = fs.readdirSync("/proc");
	} catch {
		return children;
	}
	for (const entry of entries) {
		const pid = Number(entry);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		const parent = Number(statFields(pid)?.[1]);
		if (!(parent > 0)) continue;
		const siblings = children.get(parent);
		if (siblings) siblings.push(pid);
		else children.set(parent, [pid]);
	}
	return children;
}

/**
 * Every process in the tree under `rootPid`, the root first, as `/proc` shows it now (Linux). Under the subreaper a
 * process the CLI orphans becomes the root's child, so the walk still finds it. Where the kernel does not list
 * children, it reads every process's parent instead.
 *
 * @internal Exported so tests can check both walks against the same tree.
 */
export function linterTreePids(rootPid: number, useChildLists = PROC_LISTS_CHILDREN): number[] {
	const scanned = useChildLists ? undefined : scannedChildPids();
	const childrenOf = (pid: number) => (scanned ? (scanned.get(pid) ?? []) : listedChildPids(pid));
	const tree = new Set<number>([rootPid]);
	// A Set visits the entries added while it is iterated, so one pass walks the whole tree.
	for (const pid of tree) for (const child of childrenOf(pid)) tree.add(child);
	return [...tree];
}

/** Most sweeps {@link killTree} makes before it returns. */
const MAX_KILL_SWEEPS = 100;

/** How long {@link killTree} waits for the subreaper to stop before it sweeps anyway. */
const SUBREAPER_STOP_WAIT_MS = 1_000;

/** Block this thread for `ms`; the kill runs in `exit` handlers and abort listeners, which cannot await. */
function blockFor(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * SIGKILL the subreaper `rootPid` and every process under it, now and synchronously, so none of them runs on after
 * this returns.
 *
 * The subreaper is stopped first (SIGSTOP), and the sweeps wait for that: a stopped subreaper starts no CLI, as it
 * could if the run is ended while it starts, and orphans still become its children. One sweep can miss a process: one
 * may finish a fork as the signal lands, and one that exits while the sweep walks the tree hands its children to the
 * subreaper after the sweep read the subreaper's children. So the sweeps repeat until two in a row find nothing that
 * runs (see {@link runs}), up to {@link MAX_KILL_SWEEPS} times. The subreaper is killed last, with nothing left to
 * start or reap.
 */
function killTree(rootPid: number): void {
	try {
		process.kill(rootPid, "SIGSTOP");
	} catch {
		return;
	}
	for (let waited = 0; waited < SUBREAPER_STOP_WAIT_MS; waited++) {
		const state = statState(`/proc/${rootPid}/stat`);
		if (state === "T" || state === "t" || isDeadState(state)) break;
		blockFor(1);
	}
	let quietSweeps = 0;
	for (let sweep = 0; sweep < MAX_KILL_SWEEPS && quietSweeps < 2; sweep++) {
		let quiet = true;
		for (const pid of linterTreePids(rootPid)) {
			if (pid === rootPid || !runs(pid)) continue;
			quiet = false;
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		quietSweeps = quiet ? quietSweeps + 1 : 0;
	}
	try {
		process.kill(rootPid, "SIGKILL");
	} catch {}
}

/**
 * Every {@link RSS_POLL_MS}, sum the resident memory of the process tree under `rootPid` and call `onExceeded` once
 * when the sum passes `maxBytes`. Linux only: it reads `/proc` and needs no process handle, so it also works where
 * pidfd is unavailable. Returns the function that stops the watch.
 */
function watchTreeMemory(rootPid: number, maxBytes: number, onExceeded: () => void): () => void {
	const timer = setInterval(() => {
		let total = 0;
		for (const pid of linterTreePids(rootPid)) total += residentBytes(pid);
		if (total <= maxBytes) return;
		clearInterval(timer);
		onExceeded();
	}, RSS_POLL_MS);
	return () => clearInterval(timer);
}

/**
 * Run a linter CLI; a spawn failure surfaces as `exitCode: -1` with the error in stderr.
 *
 * npm's `biome` is a Node wrapper whose native binary can outlive a kill of the wrapper alone, and a CLI can exit
 * and leave a process it started behind.
 * - On Linux the CLI runs under a child subreaper (ptree's `subreaper`), which leads its own process group. A process
 *   the CLI orphans becomes the subreaper's child, so the memory watch and every kill still reach it, and the run
 *   ends only once every process it started has ended: one left behind runs into the timeout or the memory cap. A
 *   bound, an abort or the exit of this process SIGKILLs every process in the tree at once, one that started a new
 *   session included, before any code that awaits the run goes on: a killed formatter writes nothing after its
 *   caller has moved on.
 * - On every POSIX system the CLI leads its own process group, and the end of every run kills what is left in it
 *   ({@link endRunLeftovers}). On systems other than Linux a process that started a new session leaves the group and
 *   survives.
 * - On Windows, which has no process groups, an abort, a bound or this process's exit requests termination of the
 *   tree under the run's first process. The exit does not wait for that termination, and a process the CLI leaves
 *   behind after it exited may survive.
 *
 * An abort of `signal` ends the run and rejects. The run's own wall-clock bound (the longer of `limits.timeoutMs`
 * and the caller's `limits.budgetMs`) and memory cap end it whatever the caller's signal does, and resolve with
 * `exceeded` set and no output. On POSIX the exit of this process kills the run's process group, which is not this
 * process's, so a hangup of this process's terminal does not reach it; a process that left that group survives.
 */
export async function runLinterCli(
	command: string,
	args: string[],
	cwd: string,
	signal?: AbortSignal,
	limits: LinterCliLimits = {},
): Promise<LinterCliResult> {
	// An abort listener added now would never run, and the spawn would start a process nothing below ends.
	signal?.throwIfAborted();
	const { maxRssBytes = LINTER_CLI_MAX_RSS_BYTES } = limits;
	const timeoutMs = Math.max(limits.timeoutMs ?? LINTER_CLI_TIMEOUT_MS, limits.budgetMs ?? 0);
	const supervised = process.platform === "linux";
	// Registered before ptree attaches its own abort listener and deadline, these run first: they kill the tree while
	// every process in it is still the subreaper's descendant, and before any code awaiting the run goes on.
	const started: { pid?: number } = {};
	let timedOut = false;
	const killNow = () => {
		if (supervised && started.pid !== undefined) killTree(started.pid);
	};
	signal?.addEventListener("abort", killNow, { once: true });
	const deadline = setTimeout(() => {
		timedOut = true;
		killNow();
	}, timeoutMs);
	let child: ptree.ChildProcess;
	try {
		child = ptree.spawn([command, ...args], {
			cwd,
			signal,
			timeout: timeoutMs,
			detached: true,
			subreaper: supervised,
		});
	} catch (err) {
		clearTimeout(deadline);
		signal?.removeEventListener("abort", killNow);
		if (signal?.aborted) throw err;
		return { stdout: "", stderr: String(err), exitCode: -1 };
	}
	using running = child;
	started.pid = running.pid;
	// Synchronous, as a handler of the `exit` event must be.
	const cancelExitKill = postmortem.register(
		`linter-cli:${running.pid}`,
		() => {
			if (process.platform === "win32") return running.kill();
			killNow();
			try {
				process.kill(-running.pid, "SIGKILL");
			} catch {}
		},
		{ exitOnly: true },
	);
	let overMemory = false;
	const stopWatch = supervised
		? watchTreeMemory(running.pid, maxRssBytes, () => {
				overMemory = true;
				killNow();
				running.kill(new ptree.AbortError(new Error(`exceeded ${maxRssBytes} bytes of memory`), ""), -1);
			})
		: undefined;
	try {
		const result = await running.wait({ allowNonZero: true, allowAbort: true });
		signal?.throwIfAborted();
		if (overMemory) return { stdout: "", stderr: result.stderr, exitCode: -1, exceeded: "memory" };
		if (timedOut || result.exitError instanceof ptree.TimeoutError) {
			return { stdout: "", stderr: result.stderr, exitCode: -1, exceeded: "timeout" };
		}
		return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode ?? -1 };
	} finally {
		clearTimeout(deadline);
		signal?.removeEventListener("abort", killNow);
		cancelExitKill();
		stopWatch?.();
		if (process.platform !== "win32") endRunLeftovers(running);
	}
}

/**
 * End what a POSIX run can leave behind in its process group once it ended: without a subreaper, a process the CLI
 * started that outlived it (its output sent elsewhere, a daemon); with one, a process left when the subreaper could
 * not be stopped through its process handle. The group's id is not reused while a
 * member lives, so the signal reaches only that group; once the group is empty, the id reaches another group only if
 * a process took it and made itself a group leader between the leader's reap and this signal.
 */
function endRunLeftovers(run: ptree.ChildProcess): void {
	try {
		process.kill(-run.pid, "SIGKILL");
	} catch {}
}

/** Biome's configuration files: the directory that holds one is a Biome project's root. */
const BIOME_CONFIG_FILES = ["biome.json", "biome.jsonc"];

/**
 * The nearest directory from the absolute `filePath` up to the filesystem root that holds one of
 * {@link BIOME_CONFIG_FILES} as a regular file, through a link or not; a directory of that name does not count.
 */
function nearestBiomeConfigDir(filePath: string): string | null {
	const isFile = (candidate: string) => {
		try {
			return fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() ?? false;
		} catch {
			return false;
		}
	};
	let dir = path.dirname(filePath);
	while (true) {
		if (BIOME_CONFIG_FILES.some(name => isFile(path.join(dir, name)))) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

// Surface broken-binary / CLI failures once instead of silently reporting
// "no diagnostics" forever (and instead of spamming every writethrough).
const reportedBiomeFailures = new Set<string>();

function warnBiomeOnce(key: string, message: string, meta: Record<string, unknown>): void {
	if (reportedBiomeFailures.has(key)) return;
	reportedBiomeFailures.add(key);
	logger.warn(message, meta);
}

/** Biome CLI-based linter client: parses `--reporter=json` output into LSP diagnostics. */
export class BiomeClient implements LinterClient {
	#config: ServerConfig;
	#cwd: string;
	#limits: LinterCliLimits;

	static create(config: ServerConfig, cwd: string): LinterClient {
		return new BiomeClient(config, cwd);
	}

	constructor(config: ServerConfig, cwd: string, limits: LinterCliLimits = {}) {
		this.#config = config;
		this.#cwd = cwd;
		this.#limits = limits;
	}

	/** Whether a Biome configuration file sits in the directory of `filePath`'s real path or above it. */
	claims(filePath: string): boolean {
		try {
			return nearestBiomeConfigDir(fs.realpathSync(path.resolve(this.#cwd, filePath))) !== null;
		} catch {
			return false;
		}
	}

	async format(filePath: string, content: string, signal?: AbortSignal): Promise<string> {
		signal?.throwIfAborted();
		const target = path.resolve(this.#cwd, filePath);
		// Keep the standalone LinterClient contract: callers supply the content to
		// format, regardless of what is currently on disk. Every write here is
		// synchronous: one left pending could land after the caller moved on.
		fs.writeFileSync(target, content);
		const run = await this.#runFor(target);
		if (!run) return content;
		// An abort rejects here, with the formatter's tree already killed: its caller has moved on and owns the file, so
		// nothing is written back after it.
		const result = await runLinterCli(
			this.#config.resolvedCommand ?? "biome",
			["format", "--write", run.file],
			run.root,
			signal,
			this.#limits,
		);
		if (result.exitCode === 0 && !result.exceeded) return await Bun.file(target).text();
		// A formatter that failed or that a bound ended may have rewritten the file part way: put the supplied content
		// back while the caller still awaits this call, so the file holds what it returns. A caller that aborted has moved
		// on and owns the file.
		if (!signal?.aborted) fs.writeFileSync(target, content);
		if (result.exceeded) {
			warnBiomeOnce(
				`format-${result.exceeded}:${run.root}`,
				linterBoundError("Biome format", result.exceeded).message,
				{
					root: run.root,
					file: filePath,
				},
			);
		}
		return content;
	}

	async lint(filePath: string, signal?: AbortSignal, budgetMs?: number): Promise<Diagnostic[] | null> {
		const run = await this.#runFor(path.resolve(this.#cwd, filePath));
		// No Biome project holds the file: Biome did not check it, so report no result rather than a clean one.
		if (!run) return null;
		const result = await runLinterCli(
			this.#config.resolvedCommand ?? "biome",
			["lint", "--reporter=json", run.file],
			run.root,
			signal,
			{ ...this.#limits, budgetMs },
		);
		if (result.exceeded) {
			const error = linterBoundError("Biome lint", result.exceeded);
			warnBiomeOnce(`${result.exceeded}:${run.root}`, error.message, { root: run.root, file: filePath });
			throw error;
		}
		// Biome exits non-zero when diagnostics are found, so only an empty
		// stdout signals an actual run failure (missing binary, CLI error).
		if (result.exitCode !== 0 && result.stdout.trim().length === 0) {
			warnBiomeOnce(`run:${run.root}`, "Biome lint failed; reporting no diagnostics", {
				root: run.root,
				stderr: result.stderr.slice(0, 500),
			});
			return [];
		}
		return this.#parseJsonOutput(result.stdout, filePath, run);
	}

	/**
	 * Where Biome runs for the absolute `filePath`, or null when no Biome project claims the file and no Biome process
	 * may start.
	 *
	 * Biome scans the whole tree under its working directory, whatever file it is given, so the run's cwd is the
	 * nearest directory from the file's real path up to the filesystem root that holds a Biome configuration file
	 * ({@link BIOME_CONFIG_FILES}) as a file, and Biome gets the real path. The server's root markers decide only
	 * whether a session turns Biome on: a marker that is no Biome configuration file starts no Biome. The session's cwd
	 * does not limit the run: a file in a project nested below the session's directory runs from that project's root,
	 * and a file outside the session's directory runs from its own project's root. A path that cannot be resolved
	 * (missing, a dangling link) belongs to no project.
	 */
	async #runFor(filePath: string): Promise<BiomeRun | null> {
		const file = await fs.promises.realpath(filePath).catch(() => null);
		const root = file === null ? null : nearestBiomeConfigDir(file);
		if (file === null || root === null) {
			logger.debug("Biome skipped: no biome.json or biome.jsonc in the file's directory or above", {
				cwd: this.#cwd,
				file: filePath,
			});
			return null;
		}
		return { root, file };
	}

	#parseJsonOutput(jsonOutput: string, targetFile: string, run: BiomeRun): Diagnostic[] {
		let parsed: { diagnostics?: BiomeDiagnostic[] };
		try {
			parsed = JSON.parse(jsonOutput);
		} catch {
			warnBiomeOnce(`parse:${run.root}`, "Failed to parse Biome JSON output; reporting no diagnostics", {
				root: run.root,
				file: targetFile,
			});
			return [];
		}

		const emitted = parsed.diagnostics ?? [];
		// Biome reports a path relative to its cwd, the run's root, for the path it was given, the file's real path.
		const targets = new Set([path.resolve(this.#cwd, targetFile), path.resolve(run.root, run.file)]);
		const diagnostics: Diagnostic[] = [];
		// Biome's JSON reporter is experimental and may reshape its output in
		// patch releases. Track whether any diagnostic carried a usable location
		// so a schema drift surfaces as a warning instead of a silent empty list.
		let sawUsableLocation = false;
		for (const diag of emitted) {
			const location = diag.location;
			if (!location?.path) continue;
			sawUsableLocation = true;
			if (!targets.has(path.resolve(run.root, location.path))) continue;

			// Biome positions are 1-indexed; LSP ranges are 0-indexed.
			const start = location.start;
			const end = location.end ?? start;
			const startLine = start?.line ?? 1;
			const startColumn = start?.column ?? 1;
			diagnostics.push({
				range: {
					start: { line: startLine - 1, character: startColumn - 1 },
					end: { line: (end?.line ?? startLine) - 1, character: (end?.column ?? startColumn) - 1 },
				},
				severity: Object.hasOwn(SEVERITIES, diag.severity) ? SEVERITIES[diag.severity] : 2,
				message: diag.message,
				source: "biome",
				code: diag.category,
			});
		}

		if (emitted.length > 0 && !sawUsableLocation) {
			warnBiomeOnce(
				`schema:${run.root}`,
				"Biome diagnostics had no recognizable location; reporter schema may have changed",
				{ root: run.root, file: targetFile, count: emitted.length },
			);
		}
		return diagnostics;
	}
}
