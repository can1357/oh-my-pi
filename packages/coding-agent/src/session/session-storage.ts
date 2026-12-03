import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { FileLock as NativeFileLock } from "@oh-my-pi/pi-natives";
import { getSessionOwnersDir, getSessionsDir, getTestTempDir } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import {
	acquireFileLockSync,
	type FileLockHandle,
	isFileLockHeld,
	tryAcquireFileLock,
	withFileLockSync,
} from "@oh-my-pi/pi-utils/file-lock";
import { type FsError, hasFsCode, isEexist, isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { popLoopPhase, pushLoopPhase, withLoopPhase } from "@oh-my-pi/pi-utils/loop-phase";
import { peekFileEnds } from "@oh-my-pi/pi-utils/peek-file";
import { isPidAlive } from "@oh-my-pi/pi-utils/pid";
import { eexist } from "./session-storage-errors";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { readSessionHeaderIdSync } from "./session-header-id";
import { overlayTitleSlotContent, type SessionTitleUpdate, serializeTitleSlot } from "./session-title-slot";
import { purgeDeletedSessionRows } from "./session-db-purge";

/** Shared base flags for the held transcript descriptor; callers add `O_APPEND` or `O_TRUNC`. */
const SESSION_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT;
const utf8Decoder = new TextDecoder("utf-8");
/** A read from an offset: a U+FEFF there is the text's own character, not a byte order mark. */
const utf8DecoderKeepingBom = new TextDecoder("utf-8", { ignoreBOM: true });

/** A listing of a directory that does not exist (or is a file): empty, not a fault. */
function isMissingDirectory(err: unknown): boolean {
	return isEnoent(err) || hasFsCode(err, "ENOTDIR");
}

/**
 * Basename of a rewrite staged by {@link sessionStagingPath}; group 1 is the
 * target's basename. A live publish renames it away within milliseconds;
 * `omp gc` reclaims one a killed writer left behind.
 */
export const SESSION_STAGING_RE = /^\.(.+)\.[0-9a-f]{16}\.tmp$/;

/** Fresh staging path beside `target`, matching {@link SESSION_STAGING_RE}. */
export function sessionStagingPath(target: string): string {
	return path.join(path.dirname(target), `.${path.basename(target)}.${Snowflake.next()}.tmp`);
}

/**
 * The file a rewrite must land in: the referent when `fpath` is a symlink.
 *
 * A rewrite stages a body beside the path and renames it over it, which
 * replaces a symlink rather than the transcript it points at. A transcript
 * staged into `--session-dir` as a symlink would then stop being one: the
 * staged file would keep every turn before the rewrite while a new regular
 * file beside it took the rest, and losing the staging directory would lose
 * them (#15878). Appends need none of this — they write through an open
 * descriptor, which follows the link.
 */
export function sessionPublishTarget(fpath: string): string {
	try {
		if (fs.lstatSync(fpath).isSymbolicLink()) return fs.realpathSync(fpath);
	} catch {
		// Not there, or not readable: the publish's own checks report that.
	}
	return fpath;
}

export interface SessionStorageStat {
	size: number;
	mtimeMs: number;
	mtime: Date;
	/**
	 * Creation time, when the backend records one. File storage reports the
	 * filesystem's; key-indexed backends store no birth time and omit it, so
	 * callers fall back to the transcript's own header timestamp.
	 */
	birthtimeMs?: number;
	/**
	 * A regular file, following symlinks, as `fs.stat().isFile()` reports it.
	 * A key-indexed backend holds nothing but files, so it reports `true`;
	 * file storage reports what the filesystem says, which is `false` for a
	 * directory and `true` for a symlink to a regular file.
	 */
	isFile: boolean;
	/**
	 * Filesystem identity, when the backend has one. A change in either is a
	 * different file at the same path, which no comparison of size, time or
	 * content can see; a key-indexed backend has no identity and omits both.
	 */
	dev?: number;
	ino?: number;
}

export interface SessionStorageWriter {
	/**
	 * Append one newline-terminated line.
	 *
	 * File and memory storage apply the line synchronously before the returned
	 * promise settles, so a software crash after `append` returns (or after a
	 * fire-and-forget call begins) still sees the entry on disk / in body. No
	 * `fsync` — power loss may still drop the last page. Indexed backends update
	 * the local index immediately and queue the remote publish in call order.
	 *
	 * `line` MUST include the trailing newline.
	 */
	append(line: string): Promise<void>;
	/**
	 * Synchronous append when the backend can apply the line before return.
	 * File and memory implement this so {@link SessionManager} can latch the
	 * first write failure before the appending call returns (surfaced by a later
	 * flushSync/close/next append — the turn loop does not throw from append).
	 * Indexed backends update the local index immediately and queue remote I/O.
	 */
	appendSync?(line: string): void;
	/** Resolve once all queued appends complete. No fsync. */
	flush(): Promise<void>;
	/** Drain synchronously flushable queued work when the backend supports it. No fsync. */
	flushSync?(): void;
	/** False once close() has begun/finished. */
	isOpen(): boolean;
	close(): Promise<void>;
	getError(): Error | undefined;
}

/** Optimistic precondition for replacing a session file. */
export interface SessionStorageWriteOptions {
	/** Current UTF-8 byte length, or `null` when the target must not exist. */
	expectedSize?: number | null;
}

/**
 * The session changed after a writer loaded it, so replacing it would discard
 * another writer's durable entries.
 */
export class SessionWriteConflictError extends Error {
	readonly path: string;
	readonly expectedSize: number | null;
	readonly actualSize: number | null;

	constructor(path: string, expectedSize: number | null, actualSize: number | null) {
		const expected = expectedSize === null ? "missing" : `${expectedSize} bytes`;
		const actual = actualSize === null ? "missing" : `${actualSize} bytes`;
		super(`Session file changed before rewrite: ${path} (expected ${expected}, found ${actual}).`);
		this.name = "SessionWriteConflictError";
		this.path = path;
		this.expectedSize = expectedSize;
		this.actualSize = actualSize;
	}
}

/**
 * The file publish lock is held by another live writer, so freshness cannot
 * be established. Fail-closed: the staged rewrite is discarded without
 * publishing.
 */
export class SessionLockError extends Error {
	readonly path: string;

	constructor(path: string, detail: string) {
		super(
			`Session publish lock unavailable for ${path}: ${detail}. ` +
				`The staged rewrite was discarded without publishing.`,
		);
		this.name = "SessionLockError";
		this.path = path;
	}
}

/**
 * Optional guards applied by {@link SessionStorage.writeTextAtomic}. The
 * backend MUST check `expectedSize` and call `commitGuard()` synchronously
 * immediately before it makes the staged content visible at `path`. Failed
 * preconditions leave the target untouched. Backends MUST NOT yield between
 * the checks and publishing the write.
 */
export interface WriteTextAtomicOptions extends SessionStorageWriteOptions {
	commitGuard?: () => boolean;
}

/** One entry directly inside a directory, as {@link SessionStorage.listEntriesSync} reports it. */
export interface SessionStorageEntry {
	name: string;
	isDirectory: boolean;
	/**
	 * A regular file. Not the complement of {@link isDirectory}: a directory
	 * listing is three-valued, and a symlink, a dangling symlink, a FIFO, a
	 * socket or a device node is neither. A transcript walk must skip those —
	 * reading a FIFO blocks until EOF, which never comes.
	 */
	isFile: boolean;
}

export interface SessionStorage {
	/** A worker may use its own file-storage default for these same transcripts; omitted means keep runs inline. */
	readonly crossesWorkerBoundary?: boolean;
	/**
	 * `true` when synchronous writes ({@link writeTextSync} and a writer's
	 * {@link SessionStorageWriter.appendSync}) have reached the backing store by
	 * the time they return. File and memory backends apply them in-body and
	 * leave this unset. Indexed backends only update the local index and queue
	 * the remote publish, so a caller that tracks a durable byte size (such as
	 * `SessionManager`) must wait for {@link drain} to confirm before it
	 * advances that size.
	 */
	readonly defersSyncPublish?: boolean;
	/**
	 * Names the store a key-indexed storage reads, so data derived per store
	 * (the transcript index) never mixes two stores. The JSONL tree under the
	 * agent directory omits it, and so may a storage that cannot name its
	 * store; data derived from such a store is this process's own.
	 */
	readonly storeIdentity?: SessionStoreIdentity;
	/**
	 * Resolve once every write this storage queued for `path` has been confirmed
	 * by, or rejected by, the backing store. In-body backends never queue, so
	 * they omit this; {@link defersSyncPublish} marks the backends that provide
	 * it.
	 */
	confirmWrites?(path: string): Promise<void>;
	ensureDirSync(dir: string): void;
	existsSync(path: string): boolean;
	/**
	 * Whether the backing store has confirmed `path` exists. {@link existsSync}
	 * on a deferring backend also reports queued, unconfirmed writes; a check
	 * that must not outlive an aborted publish (an exit-time resume hint) uses
	 * this instead. In-body backends omit it: their {@link existsSync} already
	 * reports confirmed state. A {@link defersSyncPublish} backend that omits
	 * it is treated as never confirmed.
	 */
	existsConfirmedSync?(path: string): boolean;
	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void;
	/**
	 * Streaming {@link writeTextSync}: publishes the concatenation of `lines`
	 * with the same staging, size check, and conflict semantics without
	 * materializing it as one string. Optional; callers on backends without
	 * it join the lines and call {@link writeTextSync}.
	 */
	writeLinesSync?(path: string, lines: readonly string[], options?: SessionStorageWriteOptions): void;
	/**
	 * Update the current session title through the storage backend.
	 *
	 * File-like backends rewrite the fixed-width JSONL title slot; indexed
	 * backends can store the semantic title fields and synthesize the slot when
	 * reading.
	 */
	updateSessionTitle(path: string, update: SessionTitleUpdate): Promise<void>;
	statSync(path: string): SessionStorageStat;
	/**
	 * Paths of the files directly inside `dir` (or, for a two-segment pattern
	 * such as `"*\/*.jsonl"`, one directory below it) whose names match
	 * `pattern`. A missing `dir` lists as empty; any other fault (EACCES, EIO,
	 * EMFILE) throws, so a failed scan is never mistaken for an empty one.
	 *
	 * File storage answers this with `Bun.Glob`, so it hides dot-named entries
	 * and follows symlinks. **Which enumerators may use it is a rule, stated
	 * here once:** a listing of *sessions* by pattern may, because that is what
	 * the glob scans it replaced did. An enumerator of one *session's subagent
	 * tree* may not — those read a directory and took regular files only, so a
	 * symlink, a FIFO or a device node named `*.jsonl` was never a transcript
	 * and a dot-named one always was. Those use {@link listEntriesSync} with an
	 * `isFile` filter: `sessionFilesFromDisk`, `collectSubSessions`, the
	 * persisted-roster scan and the advisor transcript listing all do.
	 */
	listFilesSync(dir: string, pattern: string): string[];
	/**
	 * Names of the directories holding session files directly inside `dir` —
	 * the directory half of {@link listFilesSync}. A recursive transcript walk
	 * (a session's subagent tree) needs both, and only the backend knows how
	 * its keys nest: file backends read the directory, key-indexed backends
	 * derive the names from the keys below `dir`. A missing `dir` lists as
	 * empty; any other fault throws, as in {@link listFilesSync}.
	 */
	listDirsSync(dir: string): string[];
	/**
	 * Everything directly inside `dir`, files and directories together, in one
	 * ordered pass. {@link listFilesSync} and {@link listDirsSync} answer "which
	 * files" and "which directories"; this answers "in what order", which a walk
	 * that must prefer whichever of `Worker.jsonl` and `Z/Worker.jsonl` comes
	 * first needs and cannot reconstruct from two separate listings. A file
	 * backend reads the directory, so its order and its dotfiles are the
	 * directory's own; key-indexed backends derive the entries from the keys
	 * below `dir` and return them in name order. A missing `dir` lists as empty;
	 * any other fault throws, as in {@link listFilesSync}.
	 */
	listEntriesSync(dir: string): SessionStorageEntry[];
	/**
	 * Bring the synchronous view ({@link existsSync}, {@link statSync}, the
	 * listings) up to date with writes other processes made to a shared
	 * backend since this storage loaded it. Listing and lookup entry points
	 * call it before they read that view. File and memory backends read the
	 * live state already and omit it.
	 */
	refresh?(): Promise<void>;
	/**
	 * Every path the store holds, at any depth and under any root (custom
	 * `--session` paths included). Only key-indexed backends implement it:
	 * their keys are a finite index, while a file backend's "every path" is
	 * the whole filesystem. A caller that must see every transcript before it
	 * deletes something (blob gc) reads these through the storage, because a
	 * key-indexed store never puts them on the local filesystem.
	 */
	listAllSync?(): string[];

	exists(path: string): Promise<boolean>;
	readText(path: string): Promise<string>;
	/**
	 * Synchronous {@link readText}. Optional: `SessionManager` reads the file
	 * back to keep another writer's entries when a synchronous rewrite meets
	 * them, and reports the conflict instead on backends without it.
	 */
	readTextSync?(path: string): string;
	/** Read the requested UTF-8 byte windows from the head and tail of the file. */
	readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]>;
	/**
	 * The UTF-8 text from byte `offset` to the end, and the size in bytes the
	 * read observed; an offset at or past the end reads as `""`. Optional:
	 * {@link readSessionTextFrom} falls back to a whole read on backends that
	 * cannot read from an offset.
	 */
	readTextFrom?(path: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number }>;
	/**
	 * Feed each line of the file to `visit`, in order, until it returns true or
	 * the file ends. Lets callers find records that fall between the bounded
	 * {@link readTextSlices} windows. Optional: backends without cheap full scans
	 * omit it and callers keep the window evidence.
	 */
	scanLines?(path: string, visit: (line: string) => boolean): Promise<void>;
	writeText(path: string, content: string): Promise<void>;
	/**
	 * {@link writeText} that never replaces: when `path` is taken, including
	 * by another client of a shared store between a caller's check and this
	 * write, it rejects with `EEXIST` naming `path` and writes nothing. A tree
	 * copy needs this rather than `exists()` then `writeText`, which loses the
	 * destination a concurrent writer published in between.
	 */
	writeTextNoReplace(path: string, content: string): Promise<void>;
	writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void>;
	/** Streaming {@link writeTextAtomic}, optional on the same terms as {@link writeLinesSync}. */
	writeLinesAtomic?(path: string, lines: readonly string[], options?: WriteTextAtomicOptions): Promise<void>;
	rename(path: string, nextPath: string): Promise<void>;
	/**
	 * {@link rename} that never replaces: when `nextPath` is taken, including
	 * by another client of a shared store while the rename runs, it rejects
	 * with `EEXIST` naming `nextPath` and changes neither path. A tree move
	 * needs this rather than `exists()` then `rename`, which silently
	 * replaces a destination published between the two calls.
	 */
	renameNoReplace(path: string, nextPath: string): Promise<void>;
	unlink(path: string): Promise<void>;
	deleteSessionWithArtifacts(
		sessionPath: string,
		options?: { historyDbPath?: string; statsDbPath?: string },
	): Promise<void>;
	/**
	 * Run a synchronous session mutation under the backend's cross-process
	 * lock. Optional because only backends with a process-shared lock can
	 * participate in close-time draft GC.
	 */
	withSessionFileLockSync?<T>(sessionPath: string, operation: () => T): T;
	/**
	 * Claim this process's ownership of the session `sessionId` it writes to
	 * `sessionPath`, until the returned release callback runs. Returns `null`
	 * while another live process holds the claim, or when `sessionPath` now
	 * holds a different session (another session was moved onto it), so the
	 * caller's appends would land in that session's journal; `SessionManager`
	 * then moves its session to a sibling instead of writing that file.
	 * Optional because only backends with a process-owned lock can tell that
	 * another process writes a session.
	 */
	claimSession?(
		sessionId: string,
		sessionPath: string,
		options?: { draftCwd?: string; draftDirectories?: readonly string[] },
	): (() => void) | null;
	/**
	 * Whether another live process holds the claim (see `claimSession`) on the
	 * session journaled at `sessionPath`, observed without taking it, so the
	 * probe never makes the owner's own claim fail. `SessionManager.continueRecent`
	 * starts a new session instead of resuming one a running process writes.
	 * Optional for the same reason as `claimSession`.
	 */
	isSessionOwnedElsewhere?(sessionPath: string): boolean;
	/**
	 * Atomically delete a session and its artifacts only when `shouldDelete`
	 * accepts the current session content. Optional because backends without a
	 * cross-process conditional-delete primitive must skip opportunistic GC.
	 */
	deleteSessionWithArtifactsIf?(sessionPath: string, shouldDelete: (content: string) => boolean): Promise<boolean>;
	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter;
	/**
	 * Wait for every backing write scheduled by this storage to become durably
	 * visible. Sync backends (file, memory) return immediately because their
	 * writes complete in-body; async backends (Redis/SQL via
	 * {@link IndexedSessionStorage}) await their per-path queues so a caller
	 * driving a graceful shutdown does not exit while a fire-and-forget
	 * `writeTextSync` publish is still on the wire.
	 */
	drain(): Promise<void>;
}

// FinalizationRegistry to clean up leaked file descriptors
const writerRegistry = new FinalizationRegistry<number>(fd => {
	try {
		fs.closeSync(fd);
	} catch {
		// Ignore - fd may already be closed or invalid
	}
});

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
		try {
			fs.closeSync(fd);
		} catch {
			// Read-only descriptor; nothing to roll back.
		}
	}
}

class FileSessionStorageWriter implements SessionStorageWriter {
	#fd: number;
	/** Identity of the file `#fd` is open on: fixed for the descriptor's lifetime, so read once per descriptor. */
	#heldIdentity: { ino: bigint; dev: bigint } | undefined;
	/**
	 * By-name identity the session path reported when a descriptor-verified check
	 * last found it naming `#fd`; reset whenever `#fd` changes.
	 */
	#pathIdentity: { ino: bigint; dev: bigint } | undefined;
	#fpath: string;
	#publishLock: ((append: () => void, landed: () => boolean) => void) | undefined;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;

	constructor(
		fpath: string,
		options?: {
			flags?: "a" | "w";
			onError?: (err: Error) => void;
			publishLock?: (append: () => void, landed: () => boolean) => void;
		},
	) {
		this.#fpath = fpath;
		this.#publishLock = options?.publishLock;
		this.#onError = options?.onError;
		const flags = options?.flags ?? "a";
		// Ensure parent directory exists
		const dir = path.dirname(fpath);
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
		// Open file once, keep fd for lifetime
		this.#fd = fs.openSync(
			fpath,
			SESSION_WRITE_FLAGS | (flags === "w" ? fs.constants.O_TRUNC : fs.constants.O_APPEND),
		);
		// Register for cleanup if abandoned without close()
		writerRegistry.register(this, this.#fd, this);
	}

	#heldFile(): { ino: bigint; dev: bigint } {
		if (!this.#heldIdentity) {
			const held = fs.fstatSync(this.#fd, { bigint: true });
			this.#heldIdentity = { ino: held.ino, dev: held.dev };
		}
		return this.#heldIdentity;
	}

	/**
	 * Whether the session path still names `#fd`: `undefined` when the path is
	 * missing. By-name and handle identity disagree on Windows FSLogix disks, so
	 * the first check per descriptor compares through a descriptor and records
	 * the path's by-name identity; later checks compare by name to that record,
	 * since re-opening a just-written file costs milliseconds on Windows
	 * (on-access scanning). The by-name read precedes the descriptor check, so a
	 * replacement between the two is never recorded as ours.
	 */
	#pathNamesHeld(): boolean | undefined {
		let named: fs.BigIntStats;
		try {
			named = fs.statSync(this.#fpath, { bigint: true });
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw err;
		}
		const recorded = this.#pathIdentity;
		if (recorded) return named.ino === recorded.ino && named.dev === recorded.dev;
		const live = statPathByHandle(this.#fpath);
		if (!live) return undefined;
		const held = this.#heldFile();
		if (live.ino !== held.ino || live.dev !== held.dev) return false;
		this.#pathIdentity = { ino: named.ino, dev: named.dev };
		return true;
	}

	/**
	 * A publish that renamed a fresh file over the session path leaves this
	 * writer's descriptor on the orphaned previous inode, where the append would
	 * be silently lost. Under the publish lock no cooperating replacement can
	 * interleave, so re-open the live path when its identity changed.
	 *
	 * Returns the size of the descriptor the next write appends to (the append
	 * rollback point).
	 */
	#reopenIfReplaced(): number {
		if (this.#pathNamesHeld() !== false) return fs.fstatSync(this.#fd).size;
		const nextFd = fs.openSync(this.#fpath, SESSION_WRITE_FLAGS | fs.constants.O_APPEND);
		writerRegistry.unregister(this);
		try {
			fs.closeSync(this.#fd);
		} catch {
			// Replacing the descriptor abandoned the old one; nothing else to do.
		}
		this.#fd = nextFd;
		this.#heldIdentity = undefined;
		this.#pathIdentity = undefined;
		writerRegistry.register(this, nextFd, this);
		const next = fs.fstatSync(nextFd, { bigint: true });
		this.#heldIdentity = { ino: next.ino, dev: next.dev };
		return Number(next.size);
	}

	/**
	 * Whether the descriptor the last append wrote through is still the file the
	 * session path names. A vanished path counts as landed: nothing replaced it,
	 * and `#reopenIfReplaced` would append to the same descriptor again.
	 */
	#holdsLivePath(): boolean {
		return this.#pathNamesHeld() !== false;
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	/** Append `line` at the end of the held descriptor, rolling back to `originalSize` on failure. */
	#writeNow(line: string, originalSize: number): void {
		const buf = Buffer.from(line, "utf-8");
		let offset = 0;
		try {
			while (offset < buf.length) {
				const written = fs.writeSync(this.#fd, buf, offset, buf.length - offset);
				if (written === 0) {
					throw new Error("Short write");
				}
				offset += written;
			}
		} catch (writeError) {
			try {
				fs.ftruncateSync(this.#fd, originalSize);
			} catch (rollbackError) {
				// Windows refuses ftruncate on an O_APPEND handle. Reopen without
				// O_APPEND and verify its identity before rolling back: the path may
				// now name a different session file after an external replacement.
				try {
					const rollbackFd = fs.openSync(this.#fpath, "r+");
					try {
						const original = fs.fstatSync(this.#fd);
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

	appendSync(line: string): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		// Write in-body so software crash after the call still sees the entry.
		// Microtask batching used to leave completed transcript lines only in
		// memory until the next event-loop turn; process crash then lost every
		// post-checkpoint event. flush/flushSync remain no-op drains (no fsync).
		// The publish lock serializes the append against a concurrent rewrite's
		// check-then-rename, which would otherwise erase the appended turn.
		try {
			if (this.#publishLock) {
				this.#publishLock(
					() => this.#writeNow(line, this.#reopenIfReplaced()),
					() => this.#holdsLivePath(),
				);
			} else {
				this.#writeNow(line, fs.fstatSync(this.#fd).size);
			}
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	async append(line: string): Promise<void> {
		this.appendSync(line);
	}

	async flush(): Promise<void> {
		if (this.#error) throw this.#error;
	}

	flushSync(): void {
		if (this.#error) throw this.#error;
	}

	isOpen(): boolean {
		return !this.#closed;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		// Unregister from finalization - we're closing properly
		writerRegistry.unregister(this);
		try {
			fs.closeSync(this.#fd);
		} catch {
			// Ignore close errors
		}
		if (this.#error) throw this.#error;
	}

	getError(): Error | undefined {
		return this.#error;
	}
}

/**
 * Cross-process publish serialization for the file backend. The guard-then-
 * rename sequence in `writeTextSync`/`writeTextAtomic` is synchronous (no
 * in-process interleave is possible), but a second terminal runs in another
 * process: without a shared lock its append can land between our freshness
 * check and our rename, and the rename then erases it.
 *
 * Exclusion comes in two layers. The outer layer is a process-owned OS gate
 * held from before the lockfile claim until after release: the kernel
 * reclaims it on process exit (including SIGKILL), so no wall-clock age
 * heuristic decides liveness and no unlink races ownership (F2). The inner
 * layer is the lockfile protocol below, kept so writers on a previous
 * binary still interoperate through the same file they always have; among
 * current writers the gate serializes the whole claim, which also closes
 * the two-reclaimer unlink race (rJDh). Against a previous-binary peer the
 * protocol degrades to its released semantics, documented on the steal
 * path. Appends claim the lockfile only when a previous-binary publisher
 * can be in flight (see `#withAppendLock`), so a transcript line does not
 * create and unlink a file beside the session. The window that remains is
 * non-cooperating writers (plain editors), against which the size check
 * still fails closed whenever the skew is detectable.
 *
 * The region is held for microseconds and never yields, so in-process
 * contention is impossible; cross-process contention fails closed after a
 * short bounded wait instead of blocking the turn loop.
 */
const SESSION_PUBLISH_LOCK_WAIT_MS = 500;
const SESSION_PUBLISH_LOCK_POLL_MS = 2;

const publishLockSleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
	if ("sleepSync" in Bun && typeof Bun.sleepSync === "function") {
		Bun.sleepSync(ms);
		return;
	}
	Atomics.wait(publishLockSleepBuffer, 0, 0, ms);
}

function publishLockPid(content: string): number | undefined {
	const match = /^(\d+):(\d+)\s*$/.exec(content);
	if (!match) return undefined;
	const pid = Number.parseInt(match[1], 10);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * This process's ownership leases by session id, shared by every
 * `FileSessionStorage` instance: managers in one process share one lease per
 * session and only ever contend with other processes. The OS reclaims a lease
 * when its process exits, so a crashed owner never blocks a later claim.
 */
const sessionLeases = new Map<string, { lease: FileLockHandle; holders: number; draftMarker?: string }>();

const TEST_SESSION_OWNERS_DIR_ENV = "PI_TEST_SESSION_OWNERS_DIR";

/** Suffix of the draft marker written beside a claimed session's lease. */
const DRAFT_MARKER_SUFFIX = ".draft.json";

/**
 * A test run never touches the real state dir for session ownership leases:
 * bun test processes use one per-user directory in the OS temp dir. It is
 * exported when this module loads, before a test can spawn an omp process,
 * so spawned processes meet the same leases. Session ids are unique, so
 * concurrent test processes can share it, and it is reused across runs (bun
 * test fires no exit hook to remove it).
 */
function testSessionOwnersDir(): string | undefined {
	const exported = process.env[TEST_SESSION_OWNERS_DIR_ENV];
	if (exported || !isBunTestRuntime()) return exported;
	const dir = getTestTempDir("omp-test-session-owners");
	process.env[TEST_SESSION_OWNERS_DIR_ENV] = dir;
	return dir;
}
testSessionOwnersDir();

function sessionOwnersDir(): string {
	return testSessionOwnersDir() ?? getSessionOwnersDir();
}

/**
 * The lock path of a session's ownership lease, shared by every acquirer and
 * prober so they cannot disagree on the name. Keyed by the session id from the
 * journal's header, not by the file's path, so every process that reaches the
 * journal (through a symlink, a hard link, or after a move) meets the same
 * lease. Ids read from a file are untrusted: anything but a plain token is
 * hashed so it cannot name a path outside the directory.
 */
function sessionLeasePath(sessionId: string, createDir: boolean): string {
	const name = /^[A-Za-z0-9_-]{1,128}$/.test(sessionId)
		? sessionId
		: `h-${Bun.hash.wyhash(sessionId).toString(16).padStart(16, "0")}`;
	const dir = sessionOwnersDir();
	// Windows (named mutex) locks never touch the filesystem; elsewhere the lock
	// is a sidecar in that directory. The sidecars are empty and never removed:
	// unlinking a lock file can split one lease between a holder of the old inode
	// and a creator of a new one.
	if (process.platform !== "win32") {
		if (createDir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		// The test-run dir sits in the shared OS temp dir, where another local
		// user could pre-create it or plant a symlink: refuse anything but a
		// directory this user owns that nobody else can enter. A probe of a
		// directory nobody created yet still goes to the lock, which on Linux
		// also sees a lease an older build holds as an abstract socket.
		let st: fs.Stats;
		try {
			st = fs.lstatSync(dir);
		} catch (err) {
			if (!createDir && isEnoent(err)) return path.join(dir, name);
			throw err;
		}
		const uid = process.getuid?.();
		if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
			throw new Error(`Session ownership lease directory ${dir} is not a private directory owned by this user`);
		}
	}
	return path.join(dir, name);
}

/**
 * Take a session's ownership lease without waiting, or `null` while another
 * process holds it. A process writing the session holds it (see
 * `FileSessionStorage.claimSession`) until it exits; `omp gc` takes it to
 * delete a session no running process owns. Throws when the lock cannot be
 * probed.
 */
export function tryAcquireSessionLease(sessionId: string): FileLockHandle | null {
	return tryAcquireFileLock(sessionLeasePath(sessionId, true));
}

/**
 * Whether a process, this one included, holds a session's ownership lease,
 * observed without taking it, so it never makes a concurrent claim fork the
 * session (see `isFileLockHeld`). `null` when
 * the lease cannot be probed. Never throws.
 */
export function isSessionLeaseHeld(sessionId: string): boolean | null {
	try {
		return isFileLockHeld(sessionLeasePath(sessionId, false));
	} catch {
		return null;
	}
}

/** Session ids whose lease is held, and those whose lease could not be probed; the rest are free. */
export interface SessionLeaseReport {
	held: string[];
	unknown: string[];
}

/** `isSessionLeaseHeld` over many ids, for `omp session lease` and RPC `get_session_lease`. */
export function probeSessionLeases(sessionIds: readonly string[]): SessionLeaseReport {
	const report: SessionLeaseReport = { held: [], unknown: [] };
	for (const id of sessionIds) {
		const held = isSessionLeaseHeld(id);
		if (held === null) report.unknown.push(id);
		else if (held) report.held.push(id);
	}
	return report;
}

/** Serialize draft registration against project moves in this profile. */
export function tryAcquireProjectMoveLock(): FileLockHandle | null {
	return tryAcquireFileLock(projectMoveLockPath());
}

/**
 * The project-move lock for registering a draft. Another session start holds it
 * for milliseconds, so concurrent starts take turns; a project move holds it
 * for its whole run, so a start during one fails.
 */
function acquireDraftMoveLock(): FileLockHandle {
	const lockPath = projectMoveLockPath();
	try {
		return acquireFileLockSync(lockPath, { retries: 40, retryDelayMs: 25 });
	} catch {
		throw new Error("Cannot start an OMP session during a project move; retry shortly");
	}
}

function projectMoveLockPath(): string {
	const sessions = getSessionsDir();
	fs.mkdirSync(sessions, { recursive: true });
	return path.join(sessions, ".project-move");
}

/** Check draft ownership while the caller holds the project-move lock. */
export function findActiveSessionDraft(affected: (cwd: string) => boolean): string | undefined {
	const dir = sessionOwnersDir();
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	for (const name of names) {
		if (!name.endsWith(DRAFT_MARKER_SUFFIX)) continue;
		const file = path.join(dir, name);
		try {
			// The marker's basename is the lease path's basename, including hashed IDs.
			// A dead owner can leave a stale or partially written marker; don't open it.
			if (!isFileLockHeld(file.slice(0, -DRAFT_MARKER_SUFFIX.length))) continue;
		} catch {
			// An indeterminate probe must not let a move proceed past a live draft.
		}
		try {
			const draft: { id?: unknown; cwd?: unknown; directories?: unknown } = JSON.parse(
				fs.readFileSync(file, "utf-8"),
			);
			if (
				typeof draft.id === "string" &&
				((typeof draft.cwd === "string" && affected(draft.cwd)) ||
					(Array.isArray(draft.directories) &&
						draft.directories.some(dir => typeof dir === "string" && affected(dir)))) &&
				isSessionLeaseHeld(draft.id) !== false
			)
				return draft.id;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	return undefined;
}

/** Approximate size (UTF-16 units synchronously, bytes through a sink) buffered per staging-file write when streaming a body. */
const LINE_STREAM_CHUNK = 1 << 20;

/**
 * Write `lines` to a new file at `target` in bounded chunks, never holding their full concatenation.
 * Runs as the `session.rewrite` loop phase.
 */
function writeLinesToFileSync(target: string, lines: readonly string[]): void {
	withLoopPhase("session.rewrite", () => {
		const fd = fs.openSync(target, "w");
		try {
			let chunk = "";
			for (const line of lines) {
				chunk += line;
				if (chunk.length < LINE_STREAM_CHUNK) continue;
				fs.writeFileSync(fd, chunk);
				chunk = "";
			}
			if (chunk.length > 0) fs.writeFileSync(fd, chunk);
		} finally {
			fs.closeSync(fd);
		}
	});
}

/**
 * Async {@link writeLinesToFileSync} through a buffered Bun file sink.
 * `target` must be a fresh path: a sink does not truncate an existing file.
 * A file sink flushes synchronously once its buffer fills, so each run of
 * writes between backpressure waits is a `session.rewrite` loop phase.
 */
async function writeLinesToFile(target: string, lines: readonly string[]): Promise<void> {
	const sink = Bun.file(target).writer({ highWaterMark: LINE_STREAM_CHUNK });
	try {
		let next = 0;
		while (next < lines.length) {
			let written: number | Promise<number> = 0;
			pushLoopPhase("session.rewrite");
			try {
				while (next < lines.length && typeof written === "number") written = sink.write(lines[next++]);
			} finally {
				popLoopPhase();
			}
			// Backpressured writes can reject after end() has otherwise completed.
			// Do not publish a partial transcript before every write is confirmed.
			if (typeof written !== "number") await written;
		}
	} catch (err) {
		try {
			// Release the descriptor so the caller can discard the staging file.
			await sink.end();
		} catch {
			// The write failure is the error worth reporting.
		}
		throw err;
	}
	await sink.end();
}

export class FileSessionStorage implements SessionStorage {
	readonly crossesWorkerBoundary = true;

	#assertExpectedSize(fpath: string, expectedSize: number | null | undefined): void {
		if (expectedSize === undefined) return;
		let actualSize: number | null;
		try {
			actualSize = fs.statSync(fpath).size;
		} catch (error) {
			if (!isEnoent(error)) throw error;
			actualSize = null;
		}
		if (actualSize !== expectedSize) {
			throw new SessionWriteConflictError(fpath, expectedSize, actualSize);
		}
	}

	#publishLockPath(fpath: string): string {
		return path.join(path.dirname(fpath), `.${path.basename(fpath)}.lock`);
	}

	/**
	 * Run `task` (the freshness check through the final rename) while holding
	 * the cross-process publish lock for `fpath`. The OS gate is acquired
	 * first and released last, so the lockfile claim below only ever runs
	 * while this process provably owns the name.
	 */
	#withPublishLock(fpath: string, task: () => void): void {
		const lockPath = this.#publishLockPath(fpath);
		// The lock lives beside the session file: the directory may not exist
		// yet when the first publish creates it (writeTextSync creates it for
		// the temp file, but the lock claim runs first). Match that behavior
		// so a first publish to a new directory does not fail with ENOENT.
		this.ensureDirSync(path.dirname(lockPath));
		const osGate = this.#acquireOsPublishLock(fpath, this.#osGatePath(lockPath));
		try {
			this.#acquirePublishLock(fpath, lockPath);
			try {
				task();
			} finally {
				this.#releasePublishLock(fpath, lockPath);
			}
		} finally {
			osGate.release();
		}
	}

	#releasePublishLock(fpath: string, lockPath: string): void {
		try {
			fs.unlinkSync(lockPath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to remove session publish lock", { sessionFile: fpath, lockPath });
			}
		}
	}

	/**
	 * Run `append` under the OS gate, claiming the lockfile only when a
	 * previous-binary publisher may overlap it. Current publishers hold the
	 * gate across their freshness check and rename, so among current writers
	 * the gate alone excludes them and an append touches nothing beside the
	 * session. A previous binary takes only the lockfile, so its claim stays
	 * observable: an append that finds the lockfile waits for it exactly as
	 * before, and one that saw it appear (or saw the path renamed away from
	 * the descriptor it wrote through) waits for that publisher to finish and
	 * re-appends to whatever file it published when the line did not survive.
	 * That reproduces the serial order "their publish, then our append" the
	 * lockfile used to enforce, and fails closed when the holder outlives the
	 * bounded wait.
	 *
	 * `lockPath` and `gatePath` are the writer's precomputed
	 * {@link #publishLockPath} and {@link #osGatePath}. The held descriptor
	 * already lives in the session directory, so the directory is recreated
	 * only when acquiring the gate fails (the `flock` sidecar needs it).
	 */
	#withAppendLock(fpath: string, lockPath: string, gatePath: string, append: () => void, landed: () => boolean): void {
		let osGate: NativeFileLock;
		try {
			osGate = this.#acquireOsPublishLock(fpath, gatePath);
		} catch (err) {
			if (err instanceof SessionLockError) throw err;
			this.ensureDirSync(path.dirname(lockPath));
			osGate = this.#acquireOsPublishLock(fpath, gatePath);
		}
		try {
			let appended = false;
			if (!fs.existsSync(lockPath)) {
				append();
				appended = true;
				// Lockfile before identity: a previous-binary publisher whose
				// freshness check preceded our write holds the lockfile through its
				// rename, so it is either still visible here or has already moved
				// the path off our descriptor.
				if (!fs.existsSync(lockPath) && landed()) return;
			}
			this.#acquirePublishLock(fpath, lockPath);
			try {
				if (!appended || !landed()) append();
			} finally {
				this.#releasePublishLock(fpath, lockPath);
			}
		} finally {
			osGate.release();
		}
	}

	/**
	 * Claim the process-owned gate at `gatePath` ({@link #osGatePath}) for
	 * `fpath`, failing closed after the same bounded wait the lockfile claim
	 * uses. The native handle keeps ownership, never the file content, so
	 * suspension and SIGKILL cannot strand it as stealable.
	 */
	#acquireOsPublishLock(fpath: string, gatePath: string): NativeFileLock {
		const deadline = Date.now() + SESSION_PUBLISH_LOCK_WAIT_MS;
		for (;;) {
			const gate = NativeFileLock.tryAcquire(gatePath);
			if (gate.acquired) return gate;
			gate.release();
			if (Date.now() >= deadline) {
				throw new SessionLockError(fpath, "another writer holds the publish lock");
			}
			sleepSyncMs(SESSION_PUBLISH_LOCK_POLL_MS);
		}
	}

	/**
	 * Sidecar carrying the OS gate. It lives beside the lockfile (same trust
	 * domain). Platforms backed by `flock(2)` require this path to remain
	 * persistent: unlinking it after release can race a successor that already
	 * opened the old inode, allowing a third process to lock a new inode at the
	 * same path concurrently. Only handle ownership matters, so a
	 * crash-orphaned sidecar is inert and the next acquire simply reopens it.
	 */
	#osGatePath(lockPath: string): string {
		return `${lockPath}.os`;
	}

	#acquirePublishLock(fpath: string, lockPath: string): void {
		const deadline = Date.now() + SESSION_PUBLISH_LOCK_WAIT_MS;
		for (;;) {
			if (this.#createPublishLock(lockPath)) return;
			if (Date.now() >= deadline) {
				throw new SessionLockError(fpath, "another writer holds the publish lock");
			}
			sleepSyncMs(SESSION_PUBLISH_LOCK_POLL_MS);
		}
	}

	#createPublishLock(lockPath: string): boolean {
		if (this.#tryCreatePublishLock(lockPath)) return true;
		if (!this.#stealStalePublishLock(lockPath)) return false;
		return this.#tryCreatePublishLock(lockPath);
	}

	/**
	 * Claim the lock name and record its holder. Returns false when another
	 * holder already owns the name. A failure to record the holder removes the
	 * file it just created, so no caller meets a contentless lock it can
	 * neither attribute to a live pid nor safely steal.
	 */
	#tryCreatePublishLock(lockPath: string): boolean {
		let fd: number;
		try {
			fd = fs.openSync(lockPath, "wx", 0o600);
		} catch (err) {
			if (!hasFsCode(err, "EEXIST")) throw toError(err);
			return false;
		}
		const record = `${process.pid}:${Date.now()}\n`;
		try {
			fs.writeFileSync(fd, record);
		} catch (err) {
			try {
				fs.closeSync(fd);
			} catch {
				// Descriptor unusable after the failed write; the unlink matters.
			}
			try {
				fs.unlinkSync(lockPath);
			} catch {
				// A concurrent steal already removed it.
			}
			throw toError(err);
		}
		// Verify the record survived: a concurrent stale-lock steal may have
		// removed our file between create and write (a POSIX fd write succeeds
		// on the unlinked inode), in which case we hold nothing. Retry instead
		// of entering the region unexclusively (hV-oE). The path still naming
		// our inode proves the record is there (holders only ever create and
		// unlink lock files). Both identities are read through descriptors:
		// by-name stat can report a different dev/ino than the handle for the
		// same file (Windows FSLogix profile disks). Our descriptor stays open
		// until after the comparison so the inode cannot be freed and its number
		// reused by a successor's file; bigint keeps 64-bit Windows file IDs exact.
		try {
			const held = fs.fstatSync(fd, { bigint: true });
			const named = statPathByHandle(lockPath);
			if (!named) return false;
			return held.ino === named.ino && held.dev === named.dev;
		} catch {
			// Removed under us: hold nothing, retry.
			return false;
		} finally {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close errors; the lock content is already written.
			}
		}
	}

	/**
	 * Remove the lock only when its holder is verifiably dead. Returns whether
	 * the caller should retry acquisition: true when the lock vanished (ours
	 * to take) or was stolen, false when a live holder owns it.
	 */
	#stealStalePublishLock(lockPath: string): boolean {
		let content: string;
		try {
			content = fs.readFileSync(lockPath, "utf8");
		} catch (err) {
			return !!isEnoent(err);
		}
		const pid = publishLockPid(content);
		if (pid !== undefined) {
			if (isPidAlive(pid)) return false;
		} else if (!this.#isOrphanedPublishLock(lockPath)) {
			// Contentless or malformed with a fresh mtime: a live acquirer may
			// still be between create and record. Only a file older than any
			// live acquisition can be a crash orphan (hV-oE).
			return false;
		}
		// Re-read immediately before removal: a concurrent recovery may have
		// replaced the dead holder's file with a live lock since the first
		// read. Remove only what was verified (rJDh).
		try {
			if (fs.readFileSync(lockPath, "utf8") !== content) return false;
		} catch (err) {
			return !!isEnoent(err);
		}
		try {
			fs.unlinkSync(lockPath);
			return true;
		} catch (err) {
			return !!isEnoent(err);
		}
	}

	/**
	 * Whether a contentless or malformed lock file is old enough that no live
	 * acquirer could own it: holders write their record microseconds after
	 * create and release after a check-and-rename critical section, so
	 * anything older than the full acquisition wait budget is a crash orphan.
	 */
	#isOrphanedPublishLock(lockPath: string): boolean {
		let mtimeMs: number;
		try {
			mtimeMs = fs.statSync(lockPath).mtimeMs;
		} catch {
			// Vanished mid-check; the steal path re-verifies before removal.
			return true;
		}
		return Date.now() - mtimeMs > SESSION_PUBLISH_LOCK_WAIT_MS;
	}

	ensureDirSync(dir: string): void {
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
	}

	existsSync(path: string): boolean {
		return fs.existsSync(path);
	}

	writeTextSync(fpath: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#publishSync(fpath, tempPath => fs.writeFileSync(tempPath, content), options);
	}

	/**
	 * Streams `lines` into the staging file in bounded chunks. A subclass or
	 * spy that intercepts {@link writeTextSync} still sees every full rewrite:
	 * the lines are then joined and routed through it.
	 */
	writeLinesSync(fpath: string, lines: readonly string[], options?: SessionStorageWriteOptions): void {
		if (this.writeTextSync !== FileSessionStorage.prototype.writeTextSync) {
			this.writeTextSync(fpath, lines.join(""), options);
			return;
		}
		this.#publishSync(fpath, tempPath => writeLinesToFileSync(tempPath, lines), options);
	}

	/** Stage a body via `stage` at a fresh temp path beside `fpath`, then check freshness and rename it in. */
	#publishSync(
		fpath: string,
		stage: (tempPath: string) => void,
		options: SessionStorageWriteOptions | undefined,
	): void {
		// A symlinked transcript is rewritten through its referent: the rename
		// below would otherwise replace the link and strand the transcript it
		// points at.
		const target = sessionPublishTarget(fpath);
		const dir = path.dirname(target);
		this.ensureDirSync(dir);
		// Check freshness before staging: when the file already diverged, the
		// locked re-check below can only fail, so a staged temp would be written
		// only to be discarded. Session sizes reach hundreds of MB, so a
		// contested publish must not pay a full-body write on every attempt.
		this.#assertExpectedSize(target, options?.expectedSize);
		const tempPath = sessionStagingPath(target);
		try {
			stage(tempPath);
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
		// The freshness check through the final rename runs under the
		// cross-process publish lock: no cooperating writer can slip an
		// append between the size check and the rename.
		try {
			this.#withPublishLock(target, () => {
				this.#assertExpectedSize(target, options?.expectedSize);
				try {
					this.renameSync(tempPath, target);
				} catch (err) {
					if (!hasFsCode(err, "EPERM")) throw toError(err);
					this.#replaceSessionFileAfterEpermSync(tempPath, target, err);
				}
			});
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
	}

	async updateSessionTitle(fpath: string, update: SessionTitleUpdate): Promise<void> {
		const fd = fs.openSync(fpath, "r+");
		try {
			const buf = Buffer.from(serializeTitleSlot(update), "utf-8");
			let offset = 0;
			while (offset < buf.length) {
				const written = fs.writeSync(fd, buf, offset, buf.length - offset, offset);
				if (written === 0) {
					throw new Error("Short write");
				}
				offset += written;
			}
		} catch (err) {
			throw toError(err);
		} finally {
			fs.closeSync(fd);
		}
	}

	statSync(path: string): SessionStorageStat {
		const stats = fs.statSync(path);
		return {
			size: stats.size,
			mtimeMs: stats.mtimeMs,
			mtime: stats.mtime,
			birthtimeMs: stats.birthtimeMs,
			isFile: stats.isFile(),
			dev: stats.dev,
			ino: stats.ino,
		};
	}

	listFilesSync(dir: string, pattern: string): string[] {
		try {
			// Bun.Glob walks no symlink unless asked, and a transcript placed in
			// a session directory as one — a launcher's, a supervisor's — is a
			// transcript like any other (#15878). Dotfiles stay hidden, as
			// Bun.Glob has them by default: a hidden copy of a transcript beside
			// the real one would otherwise be listed as a session of its own and,
			// being newer, win `--continue`. Subagent discovery is the one place
			// a dot-named transcript counts, and it reads the directory itself
			// (`sub-sessions.ts`), not this glob.
			return Array.from(new Bun.Glob(pattern).scanSync({ cwd: dir, followSymlinks: true })).map(name =>
				path.join(dir, name),
			);
		} catch (err) {
			if (isMissingDirectory(err)) return [];
			throw err;
		}
	}

	listEntriesSync(dir: string): SessionStorageEntry[] {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (err) {
			if (isMissingDirectory(err)) return [];
			throw err;
		}
		// The directory's own order, dotfiles included: a walk that reproduces
		// what a plain readdir walk chose depends on both.
		return entries.map(entry => ({
			name: entry.name,
			isDirectory: entry.isDirectory(),
			isFile: entry.isFile(),
		}));
	}

	listDirsSync(dir: string): string[] {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (err) {
			if (isMissingDirectory(err)) return [];
			throw err;
		}
		// Real directories only: a transcript stem such as "." or ".." would
		// revisit an ancestor, and a symlinked directory can loop back into the
		// tree a walk is descending.
		return entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
	}

	async exists(path: string): Promise<boolean> {
		try {
			await fs.promises.access(path);
			return true;
		} catch (err) {
			if (isEnoent(err)) return false;
			throw err;
		}
	}

	readText(path: string): Promise<string> {
		return Bun.file(path).text();
	}

	readTextSync(path: string): string {
		return fs.readFileSync(path, "utf8");
	}

	async readTextFrom(path: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number }> {
		const { size } = await fsp.stat(path);
		if (offset >= size) return { text: "", size };
		// Never past the size this call reported. A caller advances its cursor by
		// the `size` it is given, so bytes appended between the stat and the read
		// would be returned once here and again from the next read — the fd read
		// this replaced was bounded by the same stat.
		const limit = maxBytes === undefined ? size : Math.min(size, offset + Math.max(0, maxBytes));
		return { text: utf8DecoderKeepingBom.decode(await Bun.file(path).slice(offset, limit).bytes()), size };
	}

	async readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		return peekFileEnds(path, prefixBytes, suffixBytes, (head, tail) => [
			utf8Decoder.decode(head),
			utf8DecoderKeepingBom.decode(tail),
		]);
	}

	async scanLines(path: string, visit: (line: string) => boolean): Promise<void> {
		const fileHandle = await fsp.open(path, "r");
		try {
			for await (const line of fileHandle.readLines()) {
				if (visit(line)) return;
			}
		} finally {
			await fileHandle.close();
		}
	}

	async writeText(path: string, content: string): Promise<void> {
		await Bun.write(path, content, { createPath: true });
	}

	async writeTextNoReplace(fpath: string, content: string): Promise<void> {
		await fs.promises.mkdir(path.resolve(fpath, ".."), { recursive: true });
		// `wx` is the kernel's own check-and-create: no window between asking
		// whether the path is taken and taking it.
		await fs.promises.writeFile(fpath, content, { flag: "wx" });
	}

	/**
	 * `link(2)` refuses an existing target where `rename(2)` silently replaces
	 * it, so a destination another writer published since the caller looked
	 * wins. Where hard links are unavailable an exclusive copy keeps the same
	 * guarantee. The source is unlinked once the destination exists; a source
	 * that cannot be removed has still been placed, so the move succeeded.
	 */
	async renameNoReplace(fpath: string, nextPath: string): Promise<void> {
		await fs.promises.mkdir(path.resolve(nextPath, ".."), { recursive: true });
		try {
			await fs.promises.link(fpath, nextPath);
		} catch (err) {
			if (isEexist(err)) throw err;
			await fs.promises.copyFile(fpath, nextPath, fs.constants.COPYFILE_EXCL);
		}
		try {
			await fs.promises.unlink(fpath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.debug("Transcript placed but its source copy could not be removed", { fpath, nextPath });
			}
		}
	}

	async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		await this.#publishAtomic(fpath, tempPath => fs.promises.writeFile(tempPath, content), options);
	}

	/**
	 * Streams `lines` into the staging file through a buffered file sink. A
	 * subclass or spy that intercepts {@link writeTextAtomic} still sees every
	 * full rewrite: the lines are then joined and routed through it.
	 */
	async writeLinesAtomic(fpath: string, lines: readonly string[], options?: WriteTextAtomicOptions): Promise<void> {
		if (this.writeTextAtomic !== FileSessionStorage.prototype.writeTextAtomic) {
			return this.writeTextAtomic(fpath, lines.join(""), options);
		}
		await this.#publishAtomic(fpath, tempPath => writeLinesToFile(tempPath, lines), options);
	}

	/** Async {@link #publishSync}: stages via `stage`, then guard-checks and publishes without yielding. */
	async #publishAtomic(
		fpath: string,
		stage: (tempPath: string) => Promise<void>,
		options: WriteTextAtomicOptions | undefined,
	): Promise<void> {
		// As {@link #publishSync}: a symlinked transcript is rewritten through
		// its referent, so the rename does not replace the link.
		const target = sessionPublishTarget(fpath);
		const dir = path.resolve(target, "..");
		await fs.promises.mkdir(dir, { recursive: true });
		// As {@link #publishSync}: check freshness before staging so a publish
		// that is already doomed does not write a full-body temp only to
		// discard it. A superseded rewrite skips staging for the same reason.
		if (options?.commitGuard && !options.commitGuard()) return;
		this.#assertExpectedSize(target, options?.expectedSize);
		const tempPath = sessionStagingPath(target);
		try {
			await stage(tempPath);
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
		// Guard-check + rename MUST NOT be separated by an await. A concurrent
		// synchronous rewrite (flushSync -> #rewriteSynchronously) can otherwise
		// publish a fresh body between the check and the rename, and this stale
		// staged body would overwrite it. Sync rename closes that window.
		if (options?.commitGuard && !options.commitGuard()) {
			this.#discardTemp(tempPath, target);
			return;
		}
		try {
			// The publish lock spans the freshness check through the rename (and
			// its EPERM fallback): a cooperating appender or rewrite cannot
			// interleave, and appenders re-open a replaced path before writing.
			this.#withPublishLock(target, () => {
				this.#assertExpectedSize(target, options?.expectedSize);
				try {
					this.renameSync(tempPath, target);
					return;
				} catch (err) {
					if (!hasFsCode(err, "EPERM")) throw toError(err);
					this.#replaceSessionFileAfterEpermSync(tempPath, target, err, options?.commitGuard);
				}
			});
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
	}

	/**
	 * Sync rename hook. Split from `rename` so `writeTextAtomic` can perform its
	 * guard-then-publish step without a yield, and so tests can inject
	 * Windows-style EPERM at the sync layer used by the atomic path.
	 */
	renameSync(source: string, target: string): void {
		fs.renameSync(source, target);
	}

	#discardTemp(tempPath: string, targetPath: string): void {
		try {
			fs.unlinkSync(tempPath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to remove session rewrite temp file", {
					sessionFile: targetPath,
					tempPath,
					error: toError(err).message,
				});
			}
		}
	}

	#replaceSessionFileAfterEpermSync(
		tempPath: string,
		targetPath: string,
		renameError: unknown,
		commitGuard?: () => boolean,
	): void {
		const dir = path.resolve(targetPath, "..");
		const backupPath = path.join(dir, `${path.basename(targetPath)}.${Snowflake.next()}.bak`);
		try {
			this.renameSync(targetPath, backupPath);
		} catch (moveAsideError) {
			if (isEnoent(moveAsideError)) {
				if (commitGuard && !commitGuard()) {
					this.#discardTemp(tempPath, targetPath);
					return;
				}
				this.renameSync(tempPath, targetPath);
				return;
			}
			throw toError(renameError);
		}
		if (commitGuard && !commitGuard()) {
			// A concurrent synchronous rewrite published a fresh body between the
			// move-aside and this point. Restore the moved-aside file so we do
			// not overwrite it with our staged (stale) body, and drop the temp
			// so `writeTextAtomic`'s "discard on abandon" contract holds.
			try {
				this.renameSync(backupPath, targetPath);
			} catch (restoreErr) {
				logger.warn("Failed to restore backup after commitGuard rejection", {
					sessionFile: targetPath,
					backupPath,
					error: toError(restoreErr).message,
				});
			}
			this.#discardTemp(tempPath, targetPath);
			return;
		}
		try {
			this.renameSync(tempPath, targetPath);
		} catch (replaceError) {
			try {
				this.renameSync(backupPath, targetPath);
			} catch (rollbackErr) {
				const rollbackError = toError(rollbackErr);
				throw new Error(
					`Failed to replace session file after EPERM (original: ${toError(renameError).message}; retry: ${
						toError(replaceError).message
					}; rollback: ${rollbackError.message})`,
					{ cause: toError(renameError) },
				);
			}
			throw toError(replaceError);
		}
		try {
			fs.unlinkSync(backupPath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to remove session rewrite backup", {
					sessionFile: targetPath,
					backupPath,
					error: toError(err).message,
				});
			}
		}
	}

	async rename(path: string, nextPath: string): Promise<void> {
		try {
			await fs.promises.rename(path, nextPath);
		} catch (err) {
			throw toError(err);
		}
	}

	unlink(path: string): Promise<void> {
		return fs.promises.unlink(path);
	}

	drain(): Promise<void> {
		// File writes complete synchronously in-body via fs.writeFileSync /
		// fs.renameSync, so there is no queued work to await.
		return Promise.resolve();
	}

	openWriter(fpath: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		const lockPath = this.#publishLockPath(fpath);
		const gatePath = this.#osGatePath(lockPath);
		return new FileSessionStorageWriter(fpath, {
			...options,
			publishLock: (append, landed) => this.#withAppendLock(fpath, lockPath, gatePath, append, landed),
		});
	}

	/** Run a synchronous session mutation under its cross-process lock. */
	withSessionFileLockSync<T>(sessionPath: string, operation: () => T): T {
		return withFileLockSync(sessionPath, operation);
	}

	/**
	 * Rename `replacement` over the session file `fpath` under the
	 * cross-process publish lock that serializes appends and rewrites, when
	 * `unchanged` still accepts the file there. Returns whether it renamed.
	 * Throws {@link SessionLockError} while another writer holds the lock.
	 */
	replaceSessionFileSync(fpath: string, replacement: string, unchanged: () => boolean): boolean {
		let replaced = false;
		this.#withPublishLock(fpath, () => {
			if (!unchanged()) return;
			this.renameSync(replacement, fpath);
			replaced = true;
		});
		return replaced;
	}

	/**
	 * The lease is an OS lock (named mutex on Windows, otherwise an OFD or
	 * `flock` lock on a sidecar under ~/.omp/run/session-owners), so the kernel
	 * drops a dead owner's claim.
	 * Never throws: a lock that cannot be taken for another reason counts as
	 * owned, so it never moves a session off its file.
	 */
	claimSession(
		sessionId: string,
		sessionPath: string,
		options?: { draftCwd?: string; draftDirectories?: readonly string[] },
	): (() => void) | null {
		const onDisk = readSessionHeaderIdSync(sessionPath);
		if (onDisk !== undefined && onDisk !== sessionId) return null;
		let held = sessionLeases.get(sessionId);
		let draftMarker: string | undefined;
		if (!held) {
			let lease: FileLockHandle | null;
			const draftCwd = onDisk === undefined ? options?.draftCwd : undefined;
			const moveLock = draftCwd === undefined ? undefined : acquireDraftMoveLock();
			try {
				lease = tryAcquireSessionLease(sessionId);
				if (lease && draftCwd !== undefined) {
					const marker = `${sessionLeasePath(sessionId, true)}${DRAFT_MARKER_SUFFIX}`;
					fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
					try {
						fs.writeFileSync(
							marker,
							JSON.stringify({ id: sessionId, cwd: draftCwd, directories: options?.draftDirectories }),
							{ mode: 0o600 },
						);
					} catch (error) {
						lease.release();
						throw error;
					}
					draftMarker = marker;
				}
			} catch (err) {
				logger.debug("Session ownership lease unavailable", { sessionId, error: toError(err).message });
				if (draftCwd !== undefined) throw err;
				return () => {};
			} finally {
				moveLock?.release();
			}
			if (!lease) return null;
			held = { lease, holders: 0, draftMarker };
			sessionLeases.set(sessionId, held);
		}
		const claim = held;
		claim.holders++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--claim.holders > 0) return;
			sessionLeases.delete(sessionId);
			try {
				if (claim.draftMarker) fs.rmSync(claim.draftMarker, { force: true });
			} catch (error) {
				logger.debug("Could not remove session draft marker", { sessionId, error: toError(error).message });
			} finally {
				claim.lease.release();
			}
		};
	}

	/** A session this process holds, or whose lease cannot be probed, is not owned elsewhere. */
	isSessionOwnedElsewhere(sessionPath: string): boolean {
		const sessionId = readSessionHeaderIdSync(sessionPath);
		if (sessionId === undefined || sessionLeases.has(sessionId)) return false;
		return isSessionLeaseHeld(sessionId) === true;
	}

	/**
	 * Conditionally delete under the same cross-process lock used by the first
	 * durable append to a draft-only session.
	 */
	deleteSessionWithArtifactsIf(sessionPath: string, shouldDelete: (content: string) => boolean): Promise<boolean> {
		const deleted = this.withSessionFileLockSync(sessionPath, () => {
			const content = fs.readFileSync(sessionPath, "utf-8");
			if (!shouldDelete(content)) return false;

			fs.unlinkSync(sessionPath);
			const artifactsDir = sessionPath.slice(0, -6);
			try {
				fs.rmSync(artifactsDir, { recursive: true, force: true });
			} catch (err) {
				const error = toError(err);
				throw new Error(
					`Session file deleted but failed to remove artifacts directory ${artifactsDir}: ${error.message}`,
					{ cause: error },
				);
			}
			return true;
		});
		return Promise.resolve(deleted);
	}

	/**
	 * Delete a session file and its artifacts directory.
	 * Artifacts are stored in a sibling directory with the same name minus .jsonl extension.
	 */
	async deleteSessionWithArtifacts(
		sessionPath: string,
		options?: { historyDbPath?: string; statsDbPath?: string },
	): Promise<void> {
		// Read the id while the transcript is still here. Rows are purged only
		// once that transcript is gone, so a failed unlink does not drop
		// history/stats for a session that is still on disk. A transcript that
		// is already absent still purges (callers treat ENOENT as success) and
		// then rethrows, so artifact cleanup does not run for a file this call
		// did not remove.
		const sessionId = readSessionHeaderIdSync(sessionPath);
		let alreadyGone: unknown;
		try {
			await this.unlink(sessionPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
			alreadyGone = err;
		}
		// Best-effort: a busy dashboard store never fails the delete itself.
		purgeDeletedSessionRows(sessionPath, { ...options, sessionId });
		if (alreadyGone) throw alreadyGone;

		// Compute artifacts directory: /path/to/session.jsonl -> /path/to/session
		const artifactsDir = sessionPath.slice(0, -6);

		// Delete artifacts directory if it exists. Missing directories are fine, but
		// surface real cleanup failures because the session file is already gone.
		try {
			await fsp.rm(artifactsDir, { recursive: true, force: true });
		} catch (err) {
			const error = toError(err);
			throw new Error(
				`Session file deleted but failed to remove artifacts directory ${artifactsDir}: ${error.message}`,
				{
					cause: error,
				},
			);
		}

		// Remove EPERM-rewrite leftovers (`<name>.jsonl.<snowflake>.bak`): the
		// picker scan would otherwise resurrect the deleted session from the
		// newest stale backup (#11499). Best-effort — a locked file warns
		// instead of failing the delete the user asked for.
		const base = path.basename(sessionPath);
		let backups: string[];
		try {
			backups = this.listFilesSync(path.dirname(sessionPath), "*.bak");
		} catch (err) {
			logger.warn("Failed to list stale session backups during delete", {
				dir: path.dirname(sessionPath),
				error: toError(err).message,
			});
			return;
		}
		for (const bak of backups) {
			if (!path.basename(bak).startsWith(`${base}.`)) continue;
			try {
				await fsp.unlink(bak);
			} catch (err) {
				logger.warn("Failed to remove stale session backup during delete", {
					path: bak,
					error: toError(err).message,
				});
			}
		}
	}
}

let defaultStorage: SessionStorage | undefined;

/**
 * The storage every session factory, listing, resume, and maintenance path
 * falls back to when the caller passes none. Lazily a {@link FileSessionStorage}
 * (stateless, so one shared instance is safe); {@link setDefaultSessionStorage}
 * replaces it with the configured storage before the first session is opened,
 * so `--resume`, the resume picker, `--continue`, and listing all read the same
 * store the session is written to.
 */
export function defaultSessionStorage(): SessionStorage {
	defaultStorage ??= new FileSessionStorage();
	return defaultStorage;
}

/** Install the process-wide default storage. Call before any session is opened. */
export function setDefaultSessionStorage(storage: SessionStorage): void {
	defaultStorage = storage;
}

/**
 * The storage holding a session's transcript tree: where its subagents' and
 * advisors' transcripts are written, read, and revived. A session that
 * persists keeps them in its own manager's storage; one without a session file
 * (in-memory) hands its children a temporary directory, which the default
 * session storage holds.
 */
export function sessionTreeStorage(session: {
	getSessionFile(): string | null;
	sessionManager?: { getStorage?(): SessionStorage };
}): SessionStorage {
	return (session.getSessionFile() ? session.sessionManager?.getStorage?.() : undefined) ?? defaultSessionStorage();
}

/**
 * Whether `file` is a regular file in `storage`; false for a directory, a
 * missing path, or any fault. Follows symlinks, as a filesystem `stat` does: a
 * transcript reached through a symlink is readable.
 */
export function isStoredFile(file: string, storage: SessionStorage): boolean {
	try {
		return storage.statSync(file).isFile;
	} catch {
		return false;
	}
}

/**
 * The name data derived from a key-indexed store (the transcript index) is
 * kept under. `key` names the store and holds no credential. `shared` says
 * every process that opens the store computes the same key, as for a table on
 * a database server or in a database file; otherwise the key holds only in
 * this process (an in-memory database, a client that hides its connection),
 * and so does the data derived under it.
 */
export interface SessionStoreIdentity {
	readonly key: string;
	readonly shared: boolean;
}

const processLocalStoreSerials = new WeakMap<object, number>();
let lastProcessLocalStoreSerial = 0;

/**
 * A store key that `owner` (a client or a storage object) keeps for its life
 * and no other object in this process gets: the key of a store that cannot
 * name itself across processes.
 */
export function processLocalStoreKey(owner: object): string {
	let serial = processLocalStoreSerials.get(owner);
	if (serial === undefined) {
		serial = ++lastProcessLocalStoreSerial;
		processLocalStoreSerials.set(owner, serial);
	}
	return `local#${serial}`;
}

/**
 * Bytes of a key-indexed transcript read at a time by passes over a whole
 * transcript (the transcript index, message counts, the listing's line scan),
 * so memory follows the window, not the transcript; a window widens when one
 * record is longer.
 */
export const SESSION_READ_WINDOW_BYTES = 1024 * 1024;

/**
 * The UTF-8 text of `filePath` in `storage` from byte `offset` to the end, or
 * at most `maxBytes` of it, with the full size the read observed:
 * {@link SessionStorage.readTextFrom} where the backend has it, else a whole
 * read cut at `offset`. A caller tailing a transcript (RPC subagent reads,
 * collab transcript pages) passes back the byte where its last complete line
 * ended, so the start never splits a character; a capped read may end inside
 * one (decoded as U+FFFD), so such a caller keeps text only through the last
 * newline.
 */
export async function readSessionTextFrom(
	storage: SessionStorage,
	filePath: string,
	offset: number,
	maxBytes?: number,
): Promise<{ text: string; size: number }> {
	if (storage.readTextFrom) return storage.readTextFrom(filePath, offset, maxBytes);
	const bytes = Buffer.from(await storage.readText(filePath), "utf8");
	if (offset >= bytes.length) return { text: "", size: bytes.length };
	const end = maxBytes === undefined ? undefined : offset + Math.max(0, maxBytes);
	return { text: bytes.subarray(offset, end).toString("utf8"), size: bytes.length };
}

/** Bytes {@link readSessionLinesFrom} reads at once, unless one line needs more. */
const TRANSCRIPT_WINDOW_BYTES = 8 * 1024 * 1024;

/**
 * {@link readSessionTextFrom} of a window of at most 8 MiB from `offset`, for a
 * caller that tails a transcript: it keeps the complete lines and reads on from
 * where they end, so a long transcript is never held whole. A window that stops
 * short of the end with no newline in its second half is doubled until it has
 * one, so the caller moves forward even when it starts up to half a window
 * before the lines it has not seen (the Agent Hub viewer re-reads the end of
 * what it rendered); only a line longer than half a window makes a window larger.
 */
export async function readSessionLinesFrom(
	storage: SessionStorage,
	filePath: string,
	offset: number,
): Promise<{ text: string; size: number }> {
	for (let window = TRANSCRIPT_WINDOW_BYTES; ; window *= 2) {
		const read = await readSessionTextFrom(storage, filePath, offset, window);
		if (offset + window >= read.size || read.text.lastIndexOf("\n") >= read.text.length / 2) return read;
	}
}

/**
 * The bytes of `filePath` in `storage`, in windows of
 * {@link SESSION_READ_WINDOW_BYTES} read one after another, each kept through
 * its last newline, where its bytes are exactly the stored ones (a window
 * holding no newline widens), and the rest of the transcript last. A storage
 * that cannot read from an offset gives the whole transcript at once. A
 * missing transcript raises ENOENT.
 */
export async function* readSessionLineWindows(storage: SessionStorage, filePath: string): AsyncGenerator<Uint8Array> {
	const encoder = new TextEncoder();
	if (!storage.readTextFrom) {
		yield encoder.encode(await storage.readText(filePath));
		return;
	}
	let offset = 0;
	let span = SESSION_READ_WINDOW_BYTES;
	for (;;) {
		const { text, size } = await storage.readTextFrom(filePath, offset, span);
		const bytes = encoder.encode(text);
		// A window that reaches the end holds whole characters only.
		const last = offset + span >= size;
		const end = last ? bytes.length : bytes.lastIndexOf(0x0a) + 1;
		if (end > 0) yield bytes.subarray(0, end);
		if (last) return;
		if (end === 0) {
			span *= 2;
		} else {
			offset += end;
			span = SESSION_READ_WINDOW_BYTES;
		}
	}
}

function matchesPatternSegment(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern.startsWith("*.")) {
		return name.endsWith(pattern.slice(1));
	}
	return name === pattern;
}

/**
 * Name of `key` relative to `resolvedDir` (a `path.resolve`d directory),
 * slash-joined, when it sits exactly `segments` levels inside it; else
 * `undefined`. Key-indexed storages keep whatever spelling callers wrote, so
 * both sides are resolved: on Windows `/sessions/x` and the `path.join`-built
 * `\sessions\x\…` keys must list as the same directory.
 */
export function childKeyName(resolvedDir: string, key: string, segments: number): string | undefined {
	const names: string[] = [];
	let parent = key;
	for (let i = 0; i < segments; i++) {
		const name = path.basename(parent);
		if (!name || name.includes("/") || name.includes("\\")) return undefined;
		names.unshift(name);
		parent = path.dirname(parent);
	}
	return path.resolve(parent) === resolvedDir ? names.join("/") : undefined;
}

/**
 * The directory names that `keys` imply directly inside `resolvedDir` (a
 * `path.resolve`d directory): the first segment of every key that sits at
 * least two levels inside it. Key-indexed storages hold no directory entries,
 * so a directory exists exactly while a key lives below it — which is what
 * makes a subagent tree walkable on those backends.
 */
/**
 * Every direct child of `resolvedDir` among `keys`, files and directories
 * together, in name order. A key exactly one level inside is a file; a key
 * deeper than that contributes its next segment as a directory. The order is
 * the backend's contract, not an accident: a walk preferring whichever of
 * `Worker.jsonl` and `Z/Worker.jsonl` it meets first must be reproducible.
 */
export function childEntryNames(resolvedDir: string, keys: Iterable<string>): SessionStorageEntry[] {
	const entries = new Map<string, boolean>();
	for (const key of keys) {
		const name = childKeyName(resolvedDir, key, 1);
		if (name !== undefined) {
			entries.set(name, false);
			continue;
		}
		let child = path.dirname(key);
		let parent = path.dirname(child);
		while (parent !== child) {
			if (parent === resolvedDir) {
				if (!entries.has(path.basename(child))) entries.set(path.basename(child), true);
				break;
			}
			child = parent;
			parent = path.dirname(child);
		}
	}
	return [...entries]
		.map(([name, isDirectory]) => ({ name, isDirectory, isFile: !isDirectory }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function childDirNames(resolvedDir: string, keys: Iterable<string>): string[] {
	const names = new Set<string>();
	for (const key of keys) {
		let child = path.dirname(key);
		for (;;) {
			const parent = path.dirname(child);
			if (parent === child) break;
			const name = path.basename(child);
			if (!name || name.includes("/") || name.includes("\\")) break;
			if (path.resolve(parent) === resolvedDir) {
				names.add(name);
				break;
			}
			child = parent;
		}
	}
	return [...names];
}

/**
 * Match a slash-joined path remainder against a pattern of the same shape
 * (a single segment such as `"*.jsonl"`, or a wildcard project directory
 * followed by `"*.jsonl"` for the one-level cross-project case). Segment
 * counts must agree, so a direct child never matches a two-segment pattern
 * and a nested key never matches a one-segment one.
 */
function matchesPattern(name: string, pattern: string): boolean {
	const nameParts = name.split("/");
	const patternParts = pattern.split("/");
	if (nameParts.length !== patternParts.length) return false;
	return nameParts.every((part, i) => matchesPatternSegment(part, patternParts[i]));
}

class MemorySessionStorageWriter implements SessionStorageWriter {
	#storage: MemorySessionStorage;
	#path: string;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;

	constructor(
		storage: MemorySessionStorage,
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	) {
		this.#storage = storage;
		this.#path = path;
		this.#onError = options?.onError;
		if ((options?.flags ?? "a") === "w") {
			this.#storage.writeTextSync(path, "");
		}
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	appendSync(line: string): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		try {
			// O(1) append — push onto the path's indexed in-memory entry.
			this.#storage.appendSync(this.#path, line);
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	async append(line: string): Promise<void> {
		this.appendSync(line);
	}

	async flush(): Promise<void> {
		if (this.#error) throw this.#error;
	}

	flushSync(): void {
		if (this.#error) throw this.#error;
	}

	isOpen(): boolean {
		return !this.#closed;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
	}

	getError(): Error | undefined {
		return this.#error;
	}
}

interface MemoryFileEntry {
	chunks: string[];
	cumulativeBytes: number[];
	size: number;
	mtimeMs: number;
}

function createMemoryFileEntry(content: string, mtimeMs: number): MemoryFileEntry {
	const size = Buffer.byteLength(content, "utf-8");
	return {
		chunks: size === 0 ? [] : [content],
		cumulativeBytes: size === 0 ? [] : [size],
		size,
		mtimeMs,
	};
}

function appendMemoryChunk(entry: MemoryFileEntry, chunk: string): void {
	const chunkSize = Buffer.byteLength(chunk, "utf-8");
	if (chunkSize === 0) return;
	entry.size += chunkSize;
	entry.chunks.push(chunk);
	entry.cumulativeBytes.push(entry.size);
}

function normalizeByteLimit(maxBytes: number, size: number): number {
	if (!(maxBytes > 0) || size === 0) return 0;
	return Math.min(Math.trunc(maxBytes), size);
}

function lowerBound(values: readonly number[], target: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (values[mid] < target) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

function upperBound(values: readonly number[], target: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (values[mid] <= target) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

function joinChunkRange(chunks: readonly string[], start: number, end: number): string {
	const count = end - start;
	if (count <= 0) return "";
	if (count === 1) return chunks[start] ?? "";

	let content = "";
	for (let i = start; i < end; i++) {
		content += chunks[i];
	}
	return content;
}

function decodeChunkByteRange(chunk: string, startByte: number, endByte: number, chunkSize: number): string {
	if (startByte >= endByte) return "";
	if (startByte === 0 && endByte === chunkSize) return chunk;
	if (chunk.length === chunkSize) return chunk.slice(startByte, endByte);
	const bytes = Buffer.from(chunk, "utf-8");
	// The chunk is stored text: a U+FEFF anywhere in it is a character, as readText returns it.
	return utf8DecoderKeepingBom.decode(bytes.subarray(startByte, endByte));
}

function materializeMemoryEntry(entry: MemoryFileEntry): string {
	const { chunks } = entry;
	if (chunks.length === 0) return "";
	if (chunks.length === 1) return chunks[0];

	const content = chunks.join("");
	entry.chunks = [content];
	entry.cumulativeBytes = [entry.size];
	return content;
}

function sliceChunksHead(entry: MemoryFileEntry, maxBytes: number): string {
	const limit = normalizeByteLimit(maxBytes, entry.size);
	if (limit === 0) return "";
	if (limit >= entry.size) return materializeMemoryEntry(entry);

	const boundaryIndex = lowerBound(entry.cumulativeBytes, limit);
	const chunkStart = boundaryIndex === 0 ? 0 : entry.cumulativeBytes[boundaryIndex - 1];
	const chunkEnd = entry.cumulativeBytes[boundaryIndex];
	if (chunkEnd === limit) return joinChunkRange(entry.chunks, 0, boundaryIndex + 1);

	const chunk = entry.chunks[boundaryIndex];
	const chunkPrefix = decodeChunkByteRange(chunk, 0, limit - chunkStart, chunkEnd - chunkStart);
	return joinChunkRange(entry.chunks, 0, boundaryIndex) + chunkPrefix;
}

function sliceChunksTail(entry: MemoryFileEntry, maxBytes: number): string {
	const limit = normalizeByteLimit(maxBytes, entry.size);
	if (limit === 0) return "";
	if (limit >= entry.size) return materializeMemoryEntry(entry);

	const startByte = entry.size - limit;
	const boundaryIndex = upperBound(entry.cumulativeBytes, startByte);
	const chunkStart = boundaryIndex === 0 ? 0 : entry.cumulativeBytes[boundaryIndex - 1];
	const chunkEnd = entry.cumulativeBytes[boundaryIndex];
	const chunkOffset = startByte - chunkStart;
	if (chunkOffset === 0) return joinChunkRange(entry.chunks, boundaryIndex, entry.chunks.length);

	const chunk = entry.chunks[boundaryIndex];
	const chunkSuffix = decodeChunkByteRange(chunk, chunkOffset, chunkEnd - chunkStart, chunkEnd - chunkStart);
	return chunkSuffix + joinChunkRange(entry.chunks, boundaryIndex + 1, entry.chunks.length);
}

/** A missing in-memory file, coded `ENOENT` like the file backend so callers' `isEnoent` checks agree. */
function memoryFileNotFound(path: string): FsError {
	return Object.assign(new Error(`File not found: ${path}`), { code: "ENOENT" });
}

export class MemorySessionStorage implements SessionStorage {
	// Each path keeps appended string chunks plus cumulative UTF-8 byte offsets.
	// Full reads materialize the chunks into one string chunk, so repeated reads
	// do not re-join stale history. Later appends still stay O(1) by pushing
	// after that materialized chunk. Prefix/suffix reads binary-search byte
	// offsets and join only the requested window.
	#files = new Map<string, MemoryFileEntry>();

	#requireEntry(path: string): MemoryFileEntry {
		const entry = this.#files.get(path);
		if (!entry) throw memoryFileNotFound(path);
		return entry;
	}

	ensureDirSync(_dir: string): void {
		// No-op for in-memory storage.
	}

	existsSync(path: string): boolean {
		return this.#files.has(path);
	}

	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		const actualSize = this.#files.get(path)?.size ?? null;
		if (options?.expectedSize !== undefined && actualSize !== options.expectedSize) {
			throw new SessionWriteConflictError(path, options.expectedSize, actualSize);
		}
		this.#files.set(path, createMemoryFileEntry(content, Date.now()));
	}

	async updateSessionTitle(path: string, update: SessionTitleUpdate): Promise<void> {
		const entry = this.#requireEntry(path);
		this.#files.set(
			path,
			createMemoryFileEntry(overlayTitleSlotContent(materializeMemoryEntry(entry), update), Date.now()),
		);
	}

	/**
	 * Internal O(1) append used by {@link MemorySessionStorageWriter}. Lazily
	 * creates the entry. External callers should go through `openWriter()`
	 * rather than touching the mirror directly.
	 */
	appendSync(path: string, chunk: string): void {
		const mtimeMs = Date.now();
		let entry = this.#files.get(path);
		if (!entry) {
			entry = createMemoryFileEntry("", mtimeMs);
			this.#files.set(path, entry);
		}
		appendMemoryChunk(entry, chunk);
		entry.mtimeMs = mtimeMs;
	}

	statSync(path: string): SessionStorageStat {
		const entry = this.#requireEntry(path);
		// A key-indexed backend holds nothing but files.
		return {
			size: entry.size,
			mtimeMs: entry.mtimeMs,
			mtime: new Date(entry.mtimeMs),
			isFile: true,
		};
	}

	listFilesSync(dir: string, pattern: string): string[] {
		const resolvedDir = path.resolve(dir);
		const files: string[] = [];
		const segments = pattern.split("/").length;
		for (const key of this.#files.keys()) {
			const name = childKeyName(resolvedDir, key, segments);
			if (name === undefined || !matchesPattern(name, pattern)) continue;
			files.push(key);
		}
		return files;
	}

	listEntriesSync(dir: string): SessionStorageEntry[] {
		return childEntryNames(path.resolve(dir), this.#files.keys());
	}

	listDirsSync(dir: string): string[] {
		return childDirNames(path.resolve(dir), this.#files.keys());
	}

	listAllSync(): string[] {
		return [...this.#files.keys()];
	}

	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.existsSync(path));
	}

	readText(path: string): Promise<string> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(memoryFileNotFound(path));
		return Promise.resolve(materializeMemoryEntry(entry));
	}

	readTextSync(path: string): string {
		const entry = this.#files.get(path);
		if (!entry) throw memoryFileNotFound(path);
		return materializeMemoryEntry(entry);
	}

	readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(memoryFileNotFound(path));
		return Promise.resolve([sliceChunksHead(entry, prefixBytes), sliceChunksTail(entry, suffixBytes)]);
	}

	async scanLines(path: string, visit: (line: string) => boolean): Promise<void> {
		const entry = this.#files.get(path);
		if (!entry) throw memoryFileNotFound(path);
		for (const line of materializeMemoryEntry(entry).split("\n")) {
			if (visit(line)) return;
		}
	}

	writeText(path: string, content: string): Promise<void> {
		this.writeTextSync(path, content);
		return Promise.resolve();
	}

	writeTextNoReplace(path: string, content: string): Promise<void> {
		if (this.existsSync(path)) return Promise.reject(eexist(path));
		this.writeTextSync(path, content);
		return Promise.resolve();
	}

	writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (options?.commitGuard && !options.commitGuard()) return Promise.resolve();
		this.writeTextSync(path, content, { expectedSize: options?.expectedSize });
		return Promise.resolve();
	}

	rename(path: string, nextPath: string): Promise<void> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(memoryFileNotFound(path));
		this.#files.set(nextPath, entry);
		this.#files.delete(path);
		return Promise.resolve();
	}

	renameNoReplace(path: string, nextPath: string): Promise<void> {
		if (this.#files.has(nextPath)) return Promise.reject(eexist(nextPath));
		return this.rename(path, nextPath);
	}

	unlink(path: string): Promise<void> {
		this.#files.delete(path);
		return Promise.resolve();
	}
	deleteSessionWithArtifacts(
		_sessionPath: string,
		_options?: { historyDbPath?: string; statsDbPath?: string },
	): Promise<void> {
		return Promise.resolve();
	}

	drain(): Promise<void> {
		return Promise.resolve();
	}

	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		return new MemorySessionStorageWriter(this, path, options);
	}
}
