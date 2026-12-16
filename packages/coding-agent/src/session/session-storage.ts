import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { type FsError, hasFsCode, isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { popLoopPhase, pushLoopPhase, withLoopPhase } from "@oh-my-pi/pi-utils/loop-phase";
import { peekFileEnds } from "@oh-my-pi/pi-utils/peek-file";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { publishStagedFileSync, statPathByHandle } from "../utils/atomic-file";
import {
	claimLease,
	enrollLocalLease,
	forfeitPublishLease,
	type LeaseHandle,
	localLeaseHeld,
	localLeaseLost,
	localLeaseOwnerFile,
	localSessionGeneration,
	localSessionLeaseShared,
	probeSessionLeases,
	reclaimLocalLease,
	revalidateLocalLease,
	localSessionOwnerInfo,
	restoreLocalOwnerInfo,
	sameJournalPath,
	updateSessionOwner,
} from "./lease-client";
export {
	isSessionLeaseHeld,
	probeSessionLeases,
	tryAcquireSessionLease,
	type SessionLeaseReport,
} from "./lease-client";
import type { SessionOwnerInfo } from "./move-control";
import { readSessionHeaderIdSync } from "./session-header-id";
import { overlayTitleSlotContent, type SessionTitleUpdate, serializeTitleSlot } from "./session-title-slot";
import { purgeDeletedSessionRows } from "./session-db-purge";

function openExistingJournal(file: string): number {
	try {
		return fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND);
	} catch (error) {
		if (isEnoent(error)) throw new SessionFileMissingError(file);
		throw error;
	}
}

const utf8Decoder = new TextDecoder("utf-8");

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
	append(line: string, expectedGeneration?: number): Promise<void>;
	/**
	 * Synchronous append when the backend can apply the line before return.
	 * File and memory implement this so {@link SessionManager} can latch the
	 * first write failure before the appending call returns (surfaced by a later
	 * flushSync/close/next append — the turn loop does not throw from append).
	 * Indexed backends update the local index immediately and queue remote I/O.
	 */
	appendSync?(line: string, expectedGeneration?: number): void;
	/** Resolve once all queued appends complete. No fsync. */
	flush(): Promise<void>;
	/** Drain synchronously flushable queued work when the backend supports it. No fsync. */
	flushSync?(): void;
	/** False once close() has begun/finished. */
	isOpen(): boolean;
	close(): Promise<void>;
	getError(): Error | undefined;
	readonly lastAppendMtimeNs?: bigint;
	/** Broker binding generation of the writer lease, bumped on every rebind; undefined without a broker lease. */
	bindingGeneration?(): number | undefined;
}

/** Optimistic precondition for replacing a session file. */
export interface SessionStorageWriteOptions {
	/** Current UTF-8 byte length, or `null` when the target must not exist. */
	expectedSize?: number | null;
	/** Rechecked at publish time; a refusal discards the staged body instead of renaming it in. */
	commitGuard?: () => boolean;
	/** Journal identity captured before staging (`null` when absent); a changed inode at publish time discards the staged body. */
	expectedIdentity?: { ino: bigint; dev: bigint } | null;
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
 * The session path names no file while a writer still holds it open, in the
 * same directory the writer opened in: something deleted just the journal. An
 * append would land in the unlinked inode and vanish once the descriptor
 * closes, so the caller republishes the whole journal instead.
 */
export class SessionFileMissingError extends Error {
	readonly path: string;

	constructor(path: string) {
		super(`Session file was deleted while open: ${path}`);
		this.name = "SessionFileMissingError";
		this.path = path;
	}
}

/**
 * The session path stopped naming this writer's inode. The descriptor must not
 * append into the replacement; the caller decides whether the same
 * session legitimately rewrote the journal (republish) or a foreign session
 * replaced it (continue elsewhere).
 */
export class SessionFileReplacedError extends Error {
	readonly path: string;

	constructor(path: string) {
		super(`Session file was replaced: ${path}`);
		this.name = "SessionFileReplacedError";
		this.path = path;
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
	requireDirectory?: boolean;
	/** Optional preflight before and after staging. Publication still requires commitGuard under the lock. */
	stageGuard?: () => boolean;
}

export interface SessionStorage {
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
	 * Resolve once every write this storage queued for `path` has been confirmed
	 * by, or rejected by, the backing store. In-body backends never queue, so
	 * they omit this; {@link defersSyncPublish} marks the backends that provide
	 * it.
	 */
	confirmWrites?(path: string): Promise<void>;
	ensureDirSync(dir: string): void;
	existsSync(path: string): boolean;
	/** Whether `dir` still exists as a directory, or undefined when the backend has no directory concept. */
	hasDirectorySync?(dir: string): boolean | undefined;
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
	writeLinesSync?(path: string, lines: readonly SessionLine[], options?: SessionStorageWriteOptions): void;
	/**
	 * Update the current session title through the storage backend.
	 *
	 * File-like backends rewrite the fixed-width JSONL title slot; indexed
	 * backends can store the semantic title fields and synthesize the slot when
	 * reading.
	 */
	updateSessionTitle(path: string, update: SessionTitleUpdate, options?: SessionTitleWriteOptions): Promise<void>;
	statSync(path: string): SessionStorageStat;
	listFilesSync(dir: string, pattern: string): string[];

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
	 * Feed each line of the file to `visit`, in order, until it returns true or
	 * the file ends. Lets callers find records that fall between the bounded
	 * {@link readTextSlices} windows. Optional: backends without cheap full scans
	 * omit it and callers keep the window evidence.
	 */
	scanLines?(path: string, visit: (line: string) => boolean): Promise<void>;
	writeText(path: string, content: string): Promise<void>;
	writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void>;
	/** Streaming {@link writeTextAtomic}, optional on the same terms as {@link writeLinesSync}. */
	writeLinesAtomic?(path: string, lines: readonly SessionLine[], options?: WriteTextAtomicOptions): Promise<void>;
	rename(path: string, nextPath: string): Promise<void>;
	unlink(path: string): Promise<void>;
	/**
	 * Delete a session transcript and its artifacts, then purge the session's
	 * rows from history.db and stats.db (`purgeDeletedSessionRows`), and from
	 * `recapJournalPath` when the session journals its recaps there.
	 */
	deleteSessionWithArtifacts(
		sessionPath: string,
		options?: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string },
	): Promise<void>;
	/**
	 * Serialize a synchronous mutation with the backend's writers. File storage
	 * coordinates across processes when a daemon is running, otherwise only locally.
	 */
	withSessionFileLockSync?<T>(sessionPath: string, operation: () => T): T;
	/**
	 * Claim this process's ownership of the session `sessionId` it writes to
	 * `sessionPath`, until the returned release callback runs. Returns `null`
	 * while another live process holds the claim, or when `sessionPath` now
	 * holds a different session (another session was moved onto it), so the
	 * caller's appends would land in that session's journal; `SessionManager`
	 * then moves its session to a sibling instead of writing that file.
	 * File storage registers managed writers for move notifications and refuses
	 * on broker errors. Without a daemon the claim protects only this realm;
	 * live drafts and descriptors enroll when a daemon later appears.
	 */
	claimSession?(
		sessionId: string,
		sessionPath: string,
		options?: { draftCwd?: string; draftDirectories?: readonly string[]; managed?: boolean },
	): (() => void) | null;
	/**
	 * Only a caller supplying the journal path may reclaim a lost lease.
	 * False tells SessionManager not to write under this claim. Backends
	 * without this check keep the original claim in effect.
	 */
	hasSessionClaim?(sessionId: string, sessionPath?: string): boolean;
	isSessionClaimShared?(sessionId: string): boolean;
	/** Distinguish a failed local reclaim from a first claim refused by another writer. */
	isSessionClaimLost?(sessionId: string): boolean;
	sessionGeneration?(sessionId: string): number | undefined;
	/** Re-prove broker ownership at publish time; false when another connection holds the session key. */
	sessionClaimRevalidated?(sessionId: string): boolean;
	/** Refresh a held writer's location (including a draft without a journal) in the move broker. */
	updateSessionOwner?(
		sessionId: string,
		sessionPath: string,
		options: { draftCwd: string; draftDirectories: readonly string[] },
	): void;
	/** Reset only local owner metadata after a refused relocation, without contacting the broker. */
	restoreSessionOwnerInfo?(owner: SessionOwnerInfo): void;
	/** This realm's stored owner metadata for a held session lease, if any. */
	localSessionOwnerInfo?(sessionId: string): SessionOwnerInfo | undefined;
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
	openWriter(path: string, options?: SessionWriterOptions): SessionStorageWriter;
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

interface SessionTitleWriteOptions {
	commitGuard?: () => boolean;
	onWritten?: (mtimeNs: bigint) => void;
}

interface SessionWriterOptions {
	flags?: "a" | "w";
	appendExistingOnly?: boolean;
	onError?: (err: Error) => void;
	onAppended?: (bytes: Uint8Array) => void;
	/** SessionManager closes its descriptor before acknowledging a move freeze. */
	managed?: boolean;
}

const writerRegistry = new FinalizationRegistry<{ fd: number; lease?: LeaseHandle }>(({ fd, lease }) => {
	try {
		fs.closeSync(fd);
	} catch {
		// Ignore - fd may already be closed or invalid
	}
	try {
		lease?.release();
	} catch (error) {
		logger.warn("Could not release an abandoned session writer", { error: toError(error).message });
	}
});

class FileSessionStorageWriter implements SessionStorageWriter {
	lastAppendMtimeNs?: bigint;
	#fd: number;
	/** Identity of the file `#fd` is open on: fixed for the descriptor's lifetime, so read once per descriptor. */
	#heldIdentity: { ino: bigint; dev: bigint } | undefined;
	/**
	 * By-name identity the session path reported when a descriptor-verified check
	 * last found it naming `#fd`; reset whenever `#fd` changes.
	 */
	#pathIdentity: { ino: bigint; dev: bigint } | undefined;
	/**
	 * By-name identity of the session's directory when the writer opened, to tell
	 * a deleted journal from a removed tree. Birth time guards against a
	 * recreated directory reusing the inode number.
	 */
	#dirIdentity: { ino: bigint; dev: bigint; birthtimeNs: bigint };
	#fpath: string;
	readonly #lease: LeaseHandle | undefined;
	#leaseGeneration: number;
	readonly #publishPath: string;
	readonly #profile: string;
	#closed = false;
	#error: Error | undefined;
	readonly #onAppended: SessionWriterOptions["onAppended"];
	#onError: ((err: Error) => void) | undefined;

	constructor(
		fpath: string,
		publishPath: string,
		profile: string,
		options?: SessionWriterOptions,
		lease?: LeaseHandle,
	) {
		this.#fpath = fpath;
		this.#publishPath = publishPath;
		this.#profile = profile;
		this.#lease = lease;
		this.#leaseGeneration = lease?.bindingGeneration() ?? 0;
		this.#onError = options?.onError;
		this.#onAppended = options?.onAppended;
		const truncate = options?.flags === "w";
		const appendExisting = !truncate && options?.appendExistingOnly;
		const dir = path.dirname(fpath);
		if (!appendExisting && !fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
		const dirStat = fs.statSync(dir, { bigint: true });
		this.#dirIdentity = { ino: dirStat.ino, dev: dirStat.dev, birthtimeNs: dirStat.birthtimeNs };
		const create = fs.constants.O_WRONLY | fs.constants.O_CREAT;
		this.#fd = appendExisting
			? openExistingJournal(fpath)
			: fs.openSync(fpath, create | (truncate ? fs.constants.O_TRUNC : fs.constants.O_APPEND));
		// Register for cleanup if abandoned without close()
		writerRegistry.register(this, { fd: this.#fd, lease }, this);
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

	/** Fail closed when the path no longer names the inode this descriptor opened, across a lease loss. */
	#assertDescriptorKeptAcrossLeaseLoss(): void {
		const named = this.#pathNamesHeld();
		if (named === undefined && this.#directoryKept()) throw new SessionFileMissingError(this.#fpath);
		if (named !== true) throw new SessionFileReplacedError(this.#fpath);
	}

	/**
	 * A publish that renamed a fresh file over the session path leaves this
	 * writer's descriptor on the orphaned previous inode, where the append would
	 * be silently lost. Under the publish lock no cooperating replacement can
	 * interleave, so re-open the live path when its identity changed.
	 *
	 * A missing path in the same directory lost just the journal: throws
	 * {@link SessionFileMissingError} so the caller republishes it. A directory
	 * that is gone or was recreated by another process was
	 * removed with the session: a session delete takes its artifacts directory,
	 * subagent journals included, and that stays removed.
	 *
	 * Returns the size of the descriptor the next write appends to (the append
	 * rollback point).
	 */
	#reopenIfReplaced(): number {
		const namesHeld = this.#pathNamesHeld();
		if (namesHeld === undefined && this.#directoryKept()) throw new SessionFileMissingError(this.#fpath);
		if (namesHeld !== false) return fs.fstatSync(this.#fd).size;
		if (this.#lease) throw new SessionFileReplacedError(this.#fpath);
		const nextFd = openExistingJournal(this.#fpath);
		writerRegistry.unregister(this);
		try {
			fs.closeSync(this.#fd);
		} catch {
			// Replacing the descriptor abandoned the old one; nothing else to do.
		}
		this.#fd = nextFd;
		this.#heldIdentity = undefined;
		this.#pathIdentity = undefined;
		writerRegistry.register(this, { fd: nextFd, lease: this.#lease }, this);
		const next = fs.fstatSync(nextFd, { bigint: true });
		this.#heldIdentity = { ino: next.ino, dev: next.dev };
		return Number(next.size);
	}

	/** Whether the session's directory is still the one this writer opened in. */
	#directoryKept(): boolean {
		let dir: fs.BigIntStats;
		try {
			dir = fs.statSync(path.dirname(this.#fpath), { bigint: true });
		} catch (err) {
			if (isEnoent(err)) return false;
			throw err;
		}
		const kept = this.#dirIdentity;
		return dir.ino === kept.ino && dir.dev === kept.dev && dir.birthtimeNs === kept.birthtimeNs;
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
		this.#onAppended?.(buf);
	}

	appendSync(line: string, expectedGeneration?: number): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		// Write in-body so software crash after the call still sees the entry.
		// Microtask batching used to leave completed transcript lines only in
		// memory until the next event-loop turn; process crash then lost every
		// post-checkpoint event. flush/flushSync remain no-op drains (no fsync).
		// The publish lock serializes the append against a concurrent rewrite's
		// check-then-rename, which would otherwise erase the appended turn.
		try {
			if (this.#lease) {
				// The managed writer holds the publish lease with its descriptor: no
				// per-line IPC, open or release. A lease lost since this descriptor
				// opened may only rebind over the same inode it opened: a replaced
				// path now names another session's journal, and reopening it would
				// append there. A quarantined lease fails in assertHeld even when
				// the inode still matches.
				const leaseWasLost = localLeaseLost(this.#profile, `publish:${this.#publishPath}`);
				if (leaseWasLost || this.#lease.bindingGeneration() !== this.#leaseGeneration)
					this.#assertDescriptorKeptAcrossLeaseLoss();
				this.#lease.assertHeld();
				const generation = this.#lease.bindingGeneration();
				if (expectedGeneration !== undefined && generation !== expectedGeneration)
					throw new SessionFileReplacedError(this.#fpath);
				if (generation !== this.#leaseGeneration) this.#assertDescriptorKeptAcrossLeaseLoss();
				this.#leaseGeneration = generation;
				this.#writeNow(line, this.#reopenIfReplaced());
				this.lastAppendMtimeNs = fs.fstatSync(this.#fd, { bigint: true }).mtimeNs;
			} else {
				withPublishLease(this.#profile, this.#publishPath, () => this.#writeNow(line, this.#reopenIfReplaced()));
			}
		} catch (err) {
			// Not storage failures: the caller republishes the whole journal or
			// retries through a fresh descriptor, so this writer stays usable
			// and the failure is not latched through onError either.
			if (err instanceof SessionFileMissingError || err instanceof SessionFileReplacedError) throw err;
			throw this.#recordError(err);
		}
	}

	async append(line: string, expectedGeneration?: number): Promise<void> {
		this.appendSync(line, expectedGeneration);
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
		this.#lease?.release();
		if (this.#error) throw this.#error;
	}

	getError(): Error | undefined {
		return this.#error;
	}

	bindingGeneration(): number | undefined {
		return this.#lease?.bindingGeneration();
	}
}

/** All cooperating publishers of a file, including its managed append descriptor, use this key. */
function acquirePublishLease(profile: string, target: string, managed = false): LeaseHandle {
	const lease = claimLease(profile, `publish:${target}`, { share: true, managed });
	if (!lease) throw new SessionLockError(target, "another writer holds the publish lease");
	return lease;
}

function withPublishLease<T>(profile: string, target: string, operation: () => T): T {
	const lease = acquirePublishLease(profile, target);
	try {
		return operation();
	} finally {
		lease.release();
	}
}

/**
 * One piece of a streamed session body: a JSONL line, or a byte run of whole lines copied from
 * another session file as they are.
 */
export type SessionLine = string | Uint8Array;

const lineDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** The concatenation of `lines` as one string, for backends that take whole text. */
export function joinSessionLines(lines: readonly SessionLine[]): string {
	let text = "";
	for (const line of lines) text += typeof line === "string" ? line : lineDecoder.decode(line);
	return text;
}

/** Approximate size (UTF-16 units) buffered per staging-file write when streaming a body. */
const LINE_STREAM_CHUNK = 1 << 20;

/**
 * Whether `line` is written on its own: a byte run, or a string at least a chunk long, which joining
 * with its neighbors would only copy.
 */
function writesAlone(line: SessionLine): boolean {
	return typeof line !== "string" || line.length >= LINE_STREAM_CHUNK;
}

/**
 * Write `lines` to a new file at `target` in bounded chunks, never holding their full concatenation.
 * Runs as the `session.rewrite` loop phase.
 */
function writeLinesToFileSync(target: string, lines: readonly SessionLine[]): void {
	withLoopPhase("session.rewrite", () => {
		const fd = fs.openSync(target, "w");
		try {
			let chunk = "";
			for (const line of lines) {
				if (writesAlone(line)) {
					if (chunk.length > 0) fs.writeFileSync(fd, chunk);
					chunk = "";
					fs.writeFileSync(fd, line);
					continue;
				}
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
 * Short lines are joined into {@link LINE_STREAM_CHUNK}-sized strings first: a
 * sink write per line costs several times the bytes it moves.
 * A file sink flushes synchronously once its buffer fills, so each run of
 * writes between backpressure waits is a `session.rewrite` loop phase.
 */
async function writeLinesToFile(target: string, lines: readonly SessionLine[]): Promise<void> {
	const sink = Bun.file(target).writer({ highWaterMark: LINE_STREAM_CHUNK });
	try {
		let next = 0;
		while (next < lines.length) {
			let written: number | Promise<number> = 0;
			pushLoopPhase("session.rewrite");
			try {
				while (next < lines.length && typeof written === "number") {
					const line = lines[next++];
					if (typeof line !== "string" || line.length >= LINE_STREAM_CHUNK) {
						written = sink.write(line);
						continue;
					}
					let chunk = line;
					while (next < lines.length && chunk.length < LINE_STREAM_CHUNK && !writesAlone(lines[next])) {
						chunk += lines[next++];
					}
					written = sink.write(chunk);
				}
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
	/** Maintenance of an explicit --agent-dir must use that profile's broker namespace. */
	constructor(readonly profile?: string) {}

	#assertExpectedFile(
		fpath: string,
		expectedSize: number | null | undefined,
		expectedIdentity?: SessionStorageWriteOptions["expectedIdentity"],
	): void {
		if (expectedSize === undefined && expectedIdentity === undefined) return;
		const current = fs.statSync(fpath, { bigint: expectedIdentity !== undefined, throwIfNoEntry: false });
		if (expectedSize !== undefined) {
			const actualSize = current ? Number(current.size) : null;
			if (actualSize !== expectedSize) throw new SessionWriteConflictError(fpath, expectedSize, actualSize);
		}
		if (expectedIdentity === undefined) return;
		if (
			expectedIdentity === null
				? current !== undefined
				: current?.ino !== expectedIdentity.ino || current.dev !== expectedIdentity.dev
		) {
			throw new SessionFileReplacedError(fpath);
		}
	}

	#withPublishLock<T>(fpath: string, operation: () => T): T {
		return withPublishLease(this.profile ?? getSessionsDir(), path.resolve(fpath), operation);
	}

	ensureDirSync(dir: string): void {
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
	}

	existsSync(path: string): boolean {
		return fs.existsSync(path);
	}

	hasDirectorySync(dir: string): boolean {
		try {
			return fs.statSync(dir).isDirectory();
		} catch (err) {
			if (isEnoent(err) || hasFsCode(err, "ENOTDIR")) return false;
			throw err;
		}
	}

	writeTextSync(fpath: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#publishSync(fpath, tempPath => fs.writeFileSync(tempPath, content), options);
	}

	/**
	 * Streams `lines` into the staging file in bounded chunks. A subclass or
	 * spy that intercepts {@link writeTextSync} still sees every full rewrite:
	 * the lines are then joined and routed through it.
	 */
	writeLinesSync(fpath: string, lines: readonly SessionLine[], options?: SessionStorageWriteOptions): void {
		if (this.writeTextSync !== FileSessionStorage.prototype.writeTextSync) {
			this.writeTextSync(fpath, joinSessionLines(lines), options);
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
		if (!fs.existsSync(dir)) {
			if (options?.commitGuard && !options.commitGuard()) throw new SessionFileReplacedError(target);
			this.ensureDirSync(dir);
		}
		// Check freshness before staging: when the file already diverged, the
		// locked re-check below can only fail, so a staged temp would be written
		// only to be discarded. Session sizes reach hundreds of MB, so a
		// contested publish must not pay a full-body write on every attempt.
		this.#assertExpectedFile(target, options?.expectedSize);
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
				this.#assertExpectedFile(target, options?.expectedSize, options?.expectedIdentity);
				if (options?.commitGuard && !options.commitGuard()) {
					throw new SessionFileReplacedError(target);
				}
				try {
					this.renameSync(tempPath, target);
				} catch (err) {
					if (!hasFsCode(err, "EPERM")) throw toError(err);
					const published = this.#replaceSessionFileAfterEpermSync(tempPath, target, err, options?.commitGuard);
					if (!published) {
						throw new SessionFileReplacedError(target);
					}
				}
			});
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
	}

	async updateSessionTitle(
		fpath: string,
		update: SessionTitleUpdate,
		options?: SessionTitleWriteOptions,
	): Promise<void> {
		const target = sessionPublishTarget(fpath);
		this.#withPublishLock(target, () => {
			const fd = fs.openSync(target, "r+");
			try {
				const buf = Buffer.from(serializeTitleSlot(update), "utf-8");
				if (options?.commitGuard && !options.commitGuard()) return;
				let offset = 0;
				while (offset < buf.length) {
					const written = fs.writeSync(fd, buf, offset, buf.length - offset, offset);
					if (written === 0) throw new Error("Short write");
					offset += written;
				}
				options?.onWritten?.(fs.fstatSync(fd, { bigint: true }).mtimeNs);
			} finally {
				fs.closeSync(fd);
			}
		});
	}

	statSync(path: string): SessionStorageStat {
		const stats = fs.statSync(path);
		return { size: stats.size, mtimeMs: stats.mtimeMs, mtime: stats.mtime };
	}

	listFilesSync(dir: string, pattern: string): string[] {
		try {
			// Bun.Glob walks no symlink unless asked, and a transcript placed in
			// a session directory as one — a launcher's, a supervisor's — is a
			// transcript like any other (#15878)
			return Array.from(new Bun.Glob(pattern).scanSync({ cwd: dir, followSymlinks: true })).map(name =>
				path.join(dir, name),
			);
		} catch {
			return [];
		}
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

	async readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		return peekFileEnds(path, prefixBytes, suffixBytes, (head, tail) => [
			utf8Decoder.decode(head),
			utf8Decoder.decode(tail),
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

	async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		await this.#publishAtomic(fpath, tempPath => fs.promises.writeFile(tempPath, content), options);
	}

	/**
	 * Streams `lines` into the staging file through a buffered file sink. A
	 * subclass or spy that intercepts {@link writeTextAtomic} still sees every
	 * full rewrite: the lines are then joined and routed through it.
	 */
	async writeLinesAtomic(
		fpath: string,
		lines: readonly SessionLine[],
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		if (this.writeTextAtomic !== FileSessionStorage.prototype.writeTextAtomic) {
			return this.writeTextAtomic(fpath, joinSessionLines(lines), options);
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
		// As {@link #publishSync}: check freshness before staging so a publish
		// that is already doomed does not write a full-body temp only to
		// discard it. A superseded rewrite skips staging for the same reason.
		// The guard runs before the mkdir so a refused publish leaves a
		// deleted directory deleted instead of recreating it empty.
		const stageGuard = options?.stageGuard ?? options?.commitGuard;
		if (stageGuard && !stageGuard()) return;
		if (!options?.requireDirectory) await fs.promises.mkdir(dir, { recursive: true });
		this.#assertExpectedFile(target, options?.expectedSize);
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
		try {
			if (stageGuard && !stageGuard()) {
				this.#discardTemp(tempPath, target);
				return;
			}
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
		try {
			// The publish lock spans the freshness check through the rename (and
			// its EPERM fallback): a cooperating appender or rewrite cannot
			// interleave, and appenders re-open a replaced path before writing.
			// The guard rechecks inside the lock so a lease rebind during lock
			// acquisition cannot publish under a peer's session ownership.
			const published = this.#withPublishLock(target, () => {
				this.#assertExpectedFile(target, options?.expectedSize, options?.expectedIdentity);
				if (options?.commitGuard && !options.commitGuard()) return false;
				try {
					this.renameSync(tempPath, target);
					return true;
				} catch (err) {
					if (!hasFsCode(err, "EPERM")) throw toError(err);
					return this.#replaceSessionFileAfterEpermSync(tempPath, target, err, options?.commitGuard);
				}
			});
			if (!published) this.#discardTemp(tempPath, target);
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

	/**
	 * Restore a moved-aside backup only under a still-valid ownership guard
	 * and only when no peer recreated the target in the meantime. The restore
	 * links instead of renaming so a peer journal created after the move-aside
	 * keeps its path; the backup stays beside it on any refusal.
	 */
	#restoreEpermBackupSync(backupPath: string, targetPath: string, commitGuard?: () => boolean): void {
		if (commitGuard) {
			let allowed = false;
			try {
				allowed = commitGuard();
			} catch {
				allowed = false;
			}
			if (!allowed) {
				logger.warn("Kept EPERM backup after ownership guard refusal on restore", {
					sessionFile: targetPath,
					backupPath,
				});
				return;
			}
		}
		if (!publishStagedFileSync(backupPath, targetPath)) {
			logger.warn("Kept EPERM backup beside a recreated peer journal", {
				sessionFile: targetPath,
				backupPath,
			});
			return;
		}
		try {
			fs.unlinkSync(backupPath);
		} catch {
			// Both paths now hold the journal; a leftover backup is harmless.
		}
	}

	#replaceSessionFileAfterEpermSync(
		tempPath: string,
		targetPath: string,
		renameError: unknown,
		commitGuard?: () => boolean,
	): boolean {
		const dir = path.resolve(targetPath, "..");
		const backupPath = path.join(dir, `${path.basename(targetPath)}.${Snowflake.next()}.bak`);
		const publish = () => {
			if (commitGuard && !commitGuard()) return false;
			if (fs.lstatSync(targetPath, { throwIfNoEntry: false })) throw new SessionFileReplacedError(targetPath);
			this.renameSync(tempPath, targetPath);
			return true;
		};
		try {
			this.renameSync(targetPath, backupPath);
		} catch (moveAsideError) {
			if (!isEnoent(moveAsideError)) throw toError(renameError);
			return publish();
		}
		try {
			if (!publish()) {
				logger.warn("Kept EPERM backup after commitGuard rejection", {
					sessionFile: targetPath,
					backupPath,
				});
				return false;
			}
		} catch (err) {
			try {
				this.#restoreEpermBackupSync(backupPath, targetPath, commitGuard);
			} catch (rollbackError) {
				throw new Error(
					`Failed to replace session file after EPERM (retry: ${toError(err).message}; rollback: ${toError(rollbackError).message})`,
					{ cause: toError(renameError) },
				);
			}
			throw toError(err);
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
		return true;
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

	openWriter(fpath: string, options?: SessionWriterOptions): SessionStorageWriter {
		const target = path.resolve(sessionPublishTarget(fpath));
		const profile = this.profile ?? getSessionsDir();
		const lease = acquirePublishLease(profile, target, options?.managed);
		try {
			const writer = new FileSessionStorageWriter(
				fpath,
				target,
				profile,
				options,
				options?.managed ? lease : undefined,
			);
			if (!options?.managed) lease.release();
			return writer;
		} catch (error) {
			lease.release();
			throw error;
		}
	}

	/** Serialize close-time draft collection against the first durable append. */
	withSessionFileLockSync<T>(sessionPath: string, operation: () => T): T {
		return this.#withPublishLock(sessionPublishTarget(sessionPath), operation);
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

	#canClaimJournal(sessionId: string, sessionPath: string): boolean {
		if (readSessionHeaderIdSync(sessionPath) === sessionId || !this.existsSync(sessionPath)) return true;
		// A confirmed empty file is explicit fresh initialization, not an
		// unidentifiable journal: claiming it lets the caller write its header.
		try {
			const stat = fs.statSync(sessionPath);
			return stat.isFile() && stat.size === 0;
		} catch {
			return false;
		}
	}

	/** Share one daemon ownership claim between managers of this session in this realm. */
	claimSession(
		sessionId: string,
		sessionPath: string,
		options?: { draftCwd?: string; draftDirectories?: readonly string[]; managed?: boolean },
	): (() => void) | null {
		if (this.isSessionClaimLost(sessionId)) {
			if (!this.hasSessionClaim(sessionId, sessionPath)) return null;
		} else if (!this.#canClaimJournal(sessionId, sessionPath)) return null;
		const lease = claimLease(this.profile ?? getSessionsDir(), `session:${sessionId}`, {
			share: true,
			managed: options?.managed,
			session: {
				id: sessionId,
				file: path.resolve(sessionPath),
				cwd: options?.draftCwd,
				directories: options?.draftDirectories,
			},
		});
		return lease?.release ?? null;
	}

	isSessionClaimLost(sessionId: string): boolean {
		return localLeaseLost(this.profile ?? getSessionsDir(), `session:${sessionId}`);
	}

	isSessionClaimShared(sessionId: string): boolean {
		return localSessionLeaseShared(this.profile ?? getSessionsDir(), sessionId);
	}

	sessionGeneration(sessionId: string): number | undefined {
		return localSessionGeneration(this.profile ?? getSessionsDir(), sessionId);
	}

	sessionClaimRevalidated(sessionId: string): boolean {
		return revalidateLocalLease(this.profile ?? getSessionsDir(), `session:${sessionId}`);
	}

	hasSessionClaim(sessionId: string, sessionPath?: string): boolean {
		const profile = this.profile ?? getSessionsDir();
		const key = `session:${sessionId}`;
		if (localLeaseHeld(profile, key)) {
			// Write-intent checks enroll an offline lease now that a daemon may be
			// reachable; contention proves the claim is not ours. Pathless
			// inspection stays non-acquiring.
			if (sessionPath !== undefined && !enrollLocalLease(profile, key)) return false;
			return true;
		}
		if (sessionPath === undefined || !localLeaseLost(profile, key)) return false;

		// Recovery may only revive the journal the stored owner metadata names:
		// a copy of this session at another path stays refused.
		const ownerFile = localLeaseOwnerFile(profile, key);
		if (ownerFile !== undefined && !sameJournalPath(ownerFile, sessionPath)) return false;

		// A lost session key says nothing about who now publishes to its old path.
		const target = path.resolve(sessionPublishTarget(sessionPath));
		const publishKey = `publish:${target}` as const;
		const publish = claimLease(profile, publishKey, { share: true, recoverQuarantined: true });
		if (!publish) return false;
		let reclaimed = false;
		try {
			if (!this.#canClaimJournal(sessionId, sessionPath)) return false;
			reclaimed = reclaimLocalLease(profile, key, publishKey);
			return reclaimed;
		} finally {
			try {
				publish.release();
			} catch {
				// Dropping the scoped reference must not skip the quarantine below.
			}
			if (!reclaimed) forfeitPublishLease(profile, publishKey);
		}
	}

	updateSessionOwner(
		sessionId: string,
		sessionPath: string,
		options: { draftCwd: string; draftDirectories: readonly string[] },
	): void {
		if (this.isSessionClaimLost(sessionId) && !this.hasSessionClaim(sessionId, sessionPath)) {
			throw new Error(`No ownership claim on ${sessionId}`);
		}
		updateSessionOwner(this.profile ?? getSessionsDir(), {
			id: sessionId,
			file: path.resolve(sessionPath),
			cwd: options.draftCwd,
			directories: options.draftDirectories,
		});
	}

	restoreSessionOwnerInfo(owner: SessionOwnerInfo): void {
		restoreLocalOwnerInfo(this.profile ?? getSessionsDir(), owner);
	}

	localSessionOwnerInfo(sessionId: string): SessionOwnerInfo | undefined {
		return localSessionOwnerInfo(this.profile ?? getSessionsDir(), sessionId);
	}

	/** A session claimed by this realm is not owned elsewhere. */
	isSessionOwnedElsewhere(sessionPath: string): boolean {
		const sessionId = readSessionHeaderIdSync(sessionPath);
		if (sessionId === undefined) return false;
		const profile = this.profile ?? getSessionsDir();
		if (localLeaseHeld(profile, `session:${sessionId}`)) return false;
		const { held, unknown } = probeSessionLeases([sessionId], profile);
		return held.length !== 0 || unknown.length !== 0;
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
		options?: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string },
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

		// Listing would restore an orphaned EPERM backup even if the primary was already gone.
		const base = path.basename(sessionPath);
		for (const bak of this.listFilesSync(path.dirname(sessionPath), "*.bak")) {
			const stem = path.basename(bak, ".bak");
			if (stem.slice(0, stem.lastIndexOf(".")) !== base) continue;
			try {
				await fsp.unlink(bak);
			} catch (err) {
				if (isEnoent(err)) continue;
				logger.warn("Failed to remove stale session backup during delete", {
					path: bak,
					error: toError(err).message,
				});
			}
		}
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
	}
}

/** Returns the backend only when it cannot be replaced with plain file storage. */
export function customSessionStorage(storage: SessionStorage | undefined): SessionStorage | undefined {
	return storage && Object.getPrototypeOf(storage) !== FileSessionStorage.prototype ? storage : undefined;
}

function matchesPattern(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern.startsWith("*.")) {
		return name.endsWith(pattern.slice(1));
	}
	return name === pattern;
}

/**
 * Name of `key` when it sits directly inside `resolvedDir` (a `path.resolve`d
 * directory), else `undefined`. Key-indexed storages keep whatever spelling
 * callers wrote, so both sides are resolved: on Windows `/sessions/x` and the
 * `path.join`-built `\sessions\x\…` keys must list as the same directory.
 */
export function directChildKeyName(resolvedDir: string, key: string): string | undefined {
	const name = path.basename(key);
	if (!name || name.includes("/") || name.includes("\\")) return undefined;
	return path.resolve(path.dirname(key)) === resolvedDir ? name : undefined;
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
	return utf8Decoder.decode(bytes.subarray(startByte, endByte));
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

	async updateSessionTitle(
		path: string,
		update: SessionTitleUpdate,
		options?: SessionTitleWriteOptions,
	): Promise<void> {
		if (options?.commitGuard && !options.commitGuard()) return;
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
		return {
			size: entry.size,
			mtimeMs: entry.mtimeMs,
			mtime: new Date(entry.mtimeMs),
		};
	}

	listFilesSync(dir: string, pattern: string): string[] {
		const resolvedDir = path.resolve(dir);
		const files: string[] = [];
		for (const key of this.#files.keys()) {
			const name = directChildKeyName(resolvedDir, key);
			if (name === undefined || !matchesPattern(name, pattern)) continue;
			files.push(key);
		}
		return files;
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

	unlink(path: string): Promise<void> {
		this.#files.delete(path);
		return Promise.resolve();
	}
	deleteSessionWithArtifacts(
		_sessionPath: string,
		_options?: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string },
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
