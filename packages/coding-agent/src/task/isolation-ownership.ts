/**
 * Ownership marker for task-isolation sandboxes under `~/.omp/wt/`.
 *
 * Each isolation base dir (`ensureIsolation` in {@link ./worktree}) holds a
 * compact `m` mount plus this marker file naming the omp process that created
 * it. `omp worktree clear` consults the marker so it can distinguish a live
 * subagent's sandbox from a crashed run's leftover instead of deleting both.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { getWorktreesDir, withFileLock } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const { IsoBackendKind } = natives;

/** Marker file written into a task-isolation base dir identifying its owner. */
export const ISOLATION_OWNER_FILE = ".omp-isolation-owner.json";

/**
 * Infix of a task-isolation base dir moved out of its deterministic slot and
 * kept on purpose (`<baseDir>.retained-<unique>`): its changes could not be
 * captured, so it is never reclaimed automatically.
 */
export const RETAINED_ISOLATION_INFIX = ".retained-";

/** Recorded owner of a task-isolation sandbox. */
export interface IsolationOwner {
	/** PID of the omp process that created and owns the sandbox. */
	pid: number;
	/** Task id the sandbox was materialised for. */
	id: string;
	/**
	 * Process-instance start-time token for {@link pid}, when the OS can report
	 * it. Distinguishes the owning process from an unrelated process that later
	 * inherits a recycled pid, so a crashed sandbox is never pinned live.
	 */
	startToken?: string;
}

/**
 * Boot-stable start-time token for `pid`, or `null` when the process is gone or
 * the platform cannot report it. Read from the same source on write and
 * validate so an exact string compare rejects a recycled pid.
 *
 * Linux reads `/proc/<pid>/stat` field 22 (start time in clock ticks since
 * boot); other Unixes shell out to `ps -o lstart`. Windows reports neither (a
 * `ps` found there knows other pids), yielding `null`: a pid-only liveness check.
 */
async function processStartToken(pid: number): Promise<string | null> {
	if (process.platform === "win32") return null;
	if (process.platform === "linux") {
		let stat: string;
		try {
			stat = await Bun.file(`/proc/${pid}/stat`).text();
		} catch {
			return null;
		}
		// The comm field (2) may embed spaces and parens, so parse the numeric
		// fields after the final ')'. `starttime` is field 22 overall, i.e. the
		// 20th token once `pid` and `(comm)` are dropped.
		const commEnd = stat.lastIndexOf(")");
		if (commEnd < 0) return null;
		const starttime = stat.slice(commEnd + 2).split(" ")[19];
		return starttime && starttime.length > 0 ? starttime : null;
	}
	const res = await $`ps -o lstart= -p ${pid}`.quiet().nothrow();
	if (res.exitCode !== 0) return null;
	const started = res.text().trim();
	return started.length > 0 ? started : null;
}

/** This process's start token, read once: every isolated run it starts records the same one. */
let ownStartToken: Promise<string | null> | undefined;

/**
 * Record the current process as owner of the sandbox rooted at `baseDir`.
 *
 * Written before the isolation backend materialises `m` so a concurrent
 * `omp worktree clear` never sees an owner-less sandbox mid-creation.
 */
export async function writeIsolationOwner(baseDir: string, id: string): Promise<void> {
	ownStartToken ??= processStartToken(process.pid);
	const startToken = await ownStartToken;
	const owner: IsolationOwner = { pid: process.pid, id, ...(startToken ? { startToken } : {}) };
	await Bun.write(path.join(baseDir, ISOLATION_OWNER_FILE), JSON.stringify(owner));
}

/** Lock target in the worktrees dir serializing slot claims with automatic reclamation. */
const ISOLATION_SLOT_LOCK = ".omp-isolation-slots";

/**
 * Run `fn` holding the lock that makes a deterministic slot's claim (old dir
 * out, new owner marker in) atomic with respect to automatic reclamation's
 * final check-and-move of that slot, so a sandbox claimed after the reclaimer
 * classified the slot abandoned is never removed. Holders keep it briefly.
 */
export async function withIsolationSlotLock<T>(fn: () => Promise<T>): Promise<T> {
	const root = getWorktreesDir();
	await fs.mkdir(root, { recursive: true });
	return withFileLock(path.join(root, ISOLATION_SLOT_LOCK), fn);
}

/**
 * Empty task-isolation slot `baseDir` and claim it for run `id`: the dir is
 * recreated with this process's owner marker. The bulk of a previous run's
 * leftover is removed before taking {@link withIsolationSlotLock}, so the lock
 * covers only the final, cheap swap.
 */
export async function claimIsolationSlot(baseDir: string, id: string): Promise<void> {
	await fs.rm(baseDir, { recursive: true, force: true });
	await withIsolationSlotLock(async () => {
		await fs.rm(baseDir, { recursive: true, force: true });
		await fs.mkdir(baseDir, { recursive: true });
		await writeIsolationOwner(baseDir, id);
	});
}

/**
 * Whether a live omp process still owns the sandbox at `baseDir`.
 *
 * A missing or malformed marker means no verifiable owner — a crashed run or a
 * sandbox from before markers existed, both safe to reclaim. `process.kill(pid,
 * 0)` can fail with `EPERM` even when the process is alive, so only an explicit
 * `ESRCH` ("no such process") counts as dead; any other error is treated as
 * alive to avoid deleting a sandbox that is actually in use. When the marker
 * carries a {@link IsolationOwner.startToken}, a live pid whose current token no
 * longer matches is a recycled pid — a different process — and counts as dead.
 */
export async function hasLiveIsolationOwner(baseDir: string): Promise<boolean> {
	const owner = await readIsolationOwner(baseDir);
	return owner !== undefined && (await isIsolationOwnerAlive(owner));
}

/** The owner recorded in `baseDir`'s marker, or `undefined` when the marker is missing or malformed. */
export async function readIsolationOwner(baseDir: string): Promise<IsolationOwner | undefined> {
	let decoded: unknown;
	try {
		decoded = await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE)).json();
	} catch {
		return undefined;
	}
	if (typeof decoded !== "object" || decoded === null || !("pid" in decoded)) return undefined;
	const pid = decoded.pid;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
	const id = "id" in decoded && typeof decoded.id === "string" ? decoded.id : "";
	const startToken =
		"startToken" in decoded && typeof decoded.startToken === "string" && decoded.startToken.length > 0
			? decoded.startToken
			: undefined;
	return { pid, id, ...(startToken ? { startToken } : {}) };
}

/** Whether `owner` is still running; see {@link hasLiveIsolationOwner} for the liveness rules. */
export async function isIsolationOwnerAlive(owner: IsolationOwner): Promise<boolean> {
	try {
		process.kill(owner.pid, 0);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
	}
	// The pid is live (or unknowable via EPERM). Reject a recycled pid: if the
	// marker pinned the owner's start-time token, the process wearing that pid
	// now must still present the same token.
	if (owner.startToken !== undefined) {
		const current = await processStartToken(owner.pid);
		if (current !== null && current !== owner.startToken) return false;
	}
	return true;
}

/**
 * Marker left in a task-isolation base dir that had to be retained but could not
 * leave its deterministic slot (the `.retained-` move kept failing): automatic
 * reclamation must skip it like a moved retained workspace.
 */
export const RETAINED_IN_PLACE_FILE = ".omp-retained-in-place";

/** Sidecar recording the native-teardown backend of a retained workspace. */
export const RETAINED_BACKEND_FILE = ".omp-retained-backend.json";

/**
 * Backends whose workspaces `omp worktree clear` must not remove with plain
 * recursive `rm`, but route through native `isoStop` teardown instead:
 * mounts (overlayfs, projfs), where `rm` destroys the preserved layer and
 * fails on the mountpoint, and Btrfs subvolumes, whose root is only removable
 * via subvolume delete (its `stop` falls back to plain `rm` for ordinary
 * dirs, so routing it is always safe). Plain-copy and reflink backends need
 * no teardown — and their `stop` routines delete data themselves, so they
 * must never be routed through it.
 *
 * Notably absent: ZFS clones also need dataset-aware teardown, but `isoStop`
 * locates the dataset by its recorded mountpoint property, which no longer
 * matches after the retain rename — that needs omp-iso mount-table support
 * before a sidecar here could help.
 */
export function needsNativeTeardown(backend: unknown): backend is number {
	return backend === IsoBackendKind.Overlayfs || backend === IsoBackendKind.Projfs || backend === IsoBackendKind.Btrfs;
}

/**
 * Record which backend built a retained workspace, so cleanup can route it
 * through native teardown before removal. Best-effort: retention stays valid
 * without it (the workspace merely falls back to plain recursive removal).
 */
export async function writeRetainedBackend(baseDir: string, backend: number): Promise<void> {
	await Bun.write(
		path.join(baseDir, RETAINED_BACKEND_FILE),
		JSON.stringify({ backend, retainedAt: new Date().toISOString() }),
	);
}

/**
 * Backend recorded for a retained workspace when it needs native teardown
 * before remove. `undefined` only when no sidecar exists. Any other read
 * problem (permissions, I/O, malformed JSON) throws instead of reading as
 * absent: the workspace may be a live mount whose guard must not be silently
 * bypassed — the caller then leaves it in place rather than removing through
 * the mount. A well-formed record for a backend needing no teardown keeps
 * today's removal behavior.
 */
export async function readRetainedMountBackend(dir: string): Promise<number | undefined> {
	const sidecar = path.join(dir, RETAINED_BACKEND_FILE);
	if (!(await Bun.file(sidecar).exists())) return undefined;
	const decoded: unknown = await Bun.file(sidecar).json();
	if (typeof decoded !== "object" || decoded === null || !("backend" in decoded)) {
		throw new Error(`retained-mount metadata at ${sidecar} is malformed`);
	}
	const backend = decoded.backend;
	if (typeof backend !== "number" || !Number.isInteger(backend)) {
		throw new Error(`retained-mount metadata at ${sidecar} is malformed`);
	}
	if (!needsNativeTeardown(backend)) return undefined;
	return backend;
}
