/** One append to a session file: the same step on the thread that owns the writer and on the append worker. */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { toError } from "@oh-my-pi/pi-utils/type-guards";

/** Readable too: {@link finishAppend} compares through the writer's descriptor, which follows a moved file. */
export const SESSION_WRITE_FLAGS = fs.constants.O_RDWR | fs.constants.O_CREAT;

export interface FileIdentity {
	ino: bigint;
	dev: bigint;
}

/** Where a writer appends. Plain data, so a worker can take a step on a copy and send the copy back. */
export interface AppendTarget {
	readonly path: string;
	fd: number;
	/** Identity of the file `fd` is open on: fixed for the descriptor's lifetime, so read once per descriptor. */
	held: FileIdentity | undefined;
	/**
	 * By-name identity the session path reported when a descriptor-verified check
	 * last found it naming `fd`; reset whenever `fd` changes.
	 */
	named: FileIdentity | undefined;
	/**
	 * By-name identity of the session's directory when the writer opened, to tell
	 * a deleted journal from a removed tree. Birth time guards against a
	 * recreated directory reusing the inode number.
	 */
	readonly directory: FileIdentity & { birthtimeNs: bigint };
}

/** Open `filePath` for a writer, creating its directory. */
export function openAppendTarget(filePath: string, flags: "a" | "w"): AppendTarget {
	const dir = path.dirname(filePath);
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	const { ino, dev, birthtimeNs } = fs.statSync(dir, { bigint: true });
	const fd = fs.openSync(
		filePath,
		SESSION_WRITE_FLAGS | (flags === "w" ? fs.constants.O_TRUNC : fs.constants.O_APPEND),
	);
	return { path: filePath, fd, held: undefined, named: undefined, directory: { ino, dev, birthtimeNs } };
}

/**
 * Append `line` to the file the session path names now, cutting a partial write back on failure.
 * Returns false, writing nothing, when that file was deleted while its directory stayed: the caller
 * republishes the journal. `beforeWrite` gets the size the file has right before the first byte.
 */
export function appendToTarget(target: AppendTarget, line: string, beforeWrite?: (size: number) => void): boolean {
	const size = reopenIfReplaced(target);
	if (size === undefined) return false;
	beforeWrite?.(size);
	writeOrRollBack(target, Buffer.from(line, "utf-8"), 0, size);
	return true;
}

/**
 * Finish the append of `line` that a thread left at an unknown point when it ended; the file had
 * `originalSize` bytes before it. Compares what the file holds from there on with the line and writes only
 * the bytes that are missing. Throws, writing nothing, when the file holds anything else. Returns false, as
 * {@link appendToTarget} does, when the file was deleted.
 */
export function finishAppend(target: AppendTarget, line: string, originalSize: number): boolean {
	const buf = Buffer.from(line, "utf-8");
	const live = statPathByHandle(target.path);
	if (!live && directoryKept(target)) return false;
	// With its directory moved or removed, the path names nothing, but the held file still has what was written.
	const held = fs.fstatSync(target.fd, { bigint: true });
	const written = Number(held.size) - originalSize;
	const same = (!live || isSameFile(live, held)) && written >= 0 && written <= buf.length;
	if (!same || !holdsAt(target.fd, originalSize, buf.subarray(0, written))) {
		throw new Error("Session file changed while an append to it was cut short");
	}
	writeOrRollBack(target, buf, written, originalSize);
	return true;
}

function holdsAt(fd: number, position: number, expected: Buffer): boolean {
	const found = Buffer.alloc(expected.length);
	let offset = 0;
	while (offset < found.length) {
		const read = fs.readSync(fd, found, offset, found.length - offset, position + offset);
		if (read === 0) return false;
		offset += read;
	}
	return found.equals(expected);
}

/**
 * Identity of the file `filePath` currently names, read through a descriptor.
 * Handle and by-name stat can disagree for the same file (Windows FSLogix
 * profile disks report different dev/ino), so identity checks compare
 * descriptor to descriptor. Returns undefined when the path is missing.
 */
function statPathByHandle(filePath: string): fs.BigIntStats | undefined {
	let fd: number;
	try {
		fd = fs.openSync(filePath, "r");
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	try {
		return fs.fstatSync(fd, { bigint: true });
	} finally {
		closeQuietly(fd);
	}
}

/**
 * Identity of the file `target`'s descriptor is open on, by name where an append recorded that. Undefined when
 * the worker is appending to a file that replaced it at the target's path, and closed the descriptor known here.
 */
export function heldFile(target: AppendTarget): FileIdentity | undefined {
	if (target.named) return target.named;
	try {
		return fs.fstatSync(target.fd, { bigint: true });
	} catch {
		return undefined;
	}
}

/** Whether both are known and the same file. */
export function isSameFile(a: FileIdentity | undefined, b: FileIdentity | undefined): boolean {
	return a !== undefined && b !== undefined && a.ino === b.ino && a.dev === b.dev;
}

function closeQuietly(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch {
		// Nothing left to do for a descriptor nobody uses any more.
	}
}

/**
 * Whether the session path still names `fd`: `undefined` when the path is
 * missing. By-name and handle identity disagree on Windows FSLogix disks, so
 * the first check per descriptor compares through a descriptor and records
 * the path's by-name identity; later checks compare by name to that record,
 * since re-opening a just-written file costs milliseconds on Windows
 * (on-access scanning). The by-name read precedes the descriptor check, so a
 * replacement between the two is never recorded as ours.
 */
function pathNamesHeld(target: AppendTarget): boolean | undefined {
	let named: fs.BigIntStats;
	try {
		named = fs.statSync(target.path, { bigint: true });
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	const recorded = target.named;
	if (recorded) return named.ino === recorded.ino && named.dev === recorded.dev;
	const live = statPathByHandle(target.path);
	if (!live) return undefined;
	if (!target.held) {
		const { ino, dev } = fs.fstatSync(target.fd, { bigint: true });
		target.held = { ino, dev };
	}
	if (live.ino !== target.held.ino || live.dev !== target.held.dev) return false;
	target.named = { ino: named.ino, dev: named.dev };
	return true;
}

/**
 * A publish that renamed a fresh file over the session path leaves the
 * descriptor on the orphaned previous inode, where the append would
 * be silently lost. Under the publish lock no cooperating replacement can
 * interleave, so re-open the live path when its identity changed.
 *
 * A missing path in the same directory lost just the journal: returns undefined.
 * A directory that is gone or was recreated by another process was
 * removed with the session: a session delete takes its artifacts directory,
 * subagent journals included, and that stays removed.
 *
 * Returns the size of the descriptor the next write appends to (the append
 * rollback point).
 */
function reopenIfReplaced(target: AppendTarget): number | undefined {
	const namesHeld = pathNamesHeld(target);
	if (namesHeld === undefined && directoryKept(target)) return undefined;
	if (namesHeld !== false) return fs.fstatSync(target.fd).size;
	const nextFd = fs.openSync(target.path, SESSION_WRITE_FLAGS | fs.constants.O_APPEND);
	closeQuietly(target.fd);
	target.fd = nextFd;
	target.held = undefined;
	target.named = undefined;
	const { ino, dev, size } = fs.fstatSync(nextFd, { bigint: true });
	target.held = { ino, dev };
	return Number(size);
}

/** Whether the session's directory is still the one the writer opened in. */
function directoryKept(target: AppendTarget): boolean {
	let dir: fs.BigIntStats;
	try {
		dir = fs.statSync(path.dirname(target.path), { bigint: true });
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
	const kept = target.directory;
	return dir.ino === kept.ino && dir.dev === kept.dev && dir.birthtimeNs === kept.birthtimeNs;
}

/** Append `buf` from `offset` on at the end of the held descriptor, rolling back to `originalSize` on failure. */
function writeOrRollBack(target: AppendTarget, buf: Buffer, offset: number, originalSize: number): void {
	try {
		while (offset < buf.length) {
			const written = fs.writeSync(target.fd, buf, offset, buf.length - offset);
			if (written === 0) throw new Error("Short write");
			offset += written;
		}
	} catch (writeError) {
		try {
			fs.ftruncateSync(target.fd, originalSize);
		} catch (rollbackError) {
			// Windows refuses ftruncate on an O_APPEND handle. Reopen without
			// O_APPEND and verify its identity before rolling back: the path may
			// now name a different session file after an external replacement.
			try {
				const rollbackFd = fs.openSync(target.path, "r+");
				try {
					const original = fs.fstatSync(target.fd);
					const current = fs.fstatSync(rollbackFd);
					if (original.dev !== current.dev || original.ino !== current.ino) {
						throw new Error("Session file was replaced before append rollback");
					}
					fs.ftruncateSync(rollbackFd, originalSize);
				} finally {
					fs.closeSync(rollbackFd);
				}
			} catch (pathRollbackError) {
				// Keep the write failure visible in the message.
				throw new AggregateError(
					[toError(writeError), toError(rollbackError), toError(pathRollbackError)],
					`Session append failed and its partial bytes could not be rolled back: ${toError(writeError).message}`,
				);
			}
		}
		throw writeError;
	}
}
