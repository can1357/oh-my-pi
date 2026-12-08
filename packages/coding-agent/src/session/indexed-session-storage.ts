import * as path from "node:path";
import { Serial, toError } from "@oh-my-pi/pi-utils";
import { invalidateSessionScanCache } from "./_internal/scan-cache-invalidation";
import {
	bucketChildKeys,
	directChildKeyName,
	matchesPattern,
	SessionWriteConflictError,
	type SessionStorage,
	type SessionStorageStat,
	type SessionStorageWriter,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "./session-storage";
import { enoent } from "./session-storage-errors";
import {
	overlayTitleSlotContent,
	overlayTitleSlotPrefix,
	parseTitleSlotFromContent,
	type SessionTitleUpdate,
	titleUpdateFromSlot,
} from "./session-title-slot";
import { purgeDeletedSessionRows } from "./session-db-purge";

export interface SessionStorageIndexEntry {
	path: string;
	size: number;
	mtimeMs: number;
	title?: string;
	titleSource?: SessionTitleUpdate["source"];
	titleUpdatedAt?: string;
}

export interface SessionStorageBackend {
	init(): Promise<void>;
	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>>;
	readFull(path: string): Promise<string | null>;
	readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]>;
	/**
	 * Replace content, atomically rejecting when the shared backend's current
	 * UTF-8 byte length differs from `expectedSize`.
	 */
	writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void>;
	append(path: string, line: string, mtimeMs: number): Promise<void>;
	updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void>;
	truncate(path: string, mtimeMs: number): Promise<void>;
	remove(paths: string[]): Promise<void>;
	move(src: string, dst: string, mtimeMs: number): Promise<void>;
}

interface IndexEntry {
	size: number;
	mtimeMs: number;
	title?: string;
	titleSource?: SessionTitleUpdate["source"];
	titleUpdatedAt?: string;
	/**
	 * Set on an entry restored after a failed removal: the backend may have
	 * deleted part of the path (Redis deletes the file key before the
	 * metadata), so only a later full write confirms it again.
	 */
	unconfirmed?: true;
}

interface EnqueueOptions {
	trackDrain: boolean;
	/**
	 * Chain on the uncaught per-path pending op so an op queued behind a
	 * failed one fail-fasts instead of running. Only positional publishes
	 * with no backend CAS token (backend.append) opt in: absolute publishes
	 * carry their own backend validation and run to converge (e.g. a
	 * superseding title update over a failed one).
	 */
	abortOnPredecessorFailure?: boolean;
}

/** Optimistic index entry a queued append installed, kept for failure rollback. */
interface IndexAppend {
	mtimeMs: number;
	previous: IndexEntry | undefined;
	/** Set when the queued op removes the path (unlink, delete, rename source). */
	removal?: true;
}

const RESOLVED = Promise.resolve();

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

function normalizeByteLimit(maxBytes: number): number {
	if (!(maxBytes > 0)) return 0;
	return Math.trunc(maxBytes);
}

function uniquePaths(paths: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const path of paths) {
		if (seen.has(path)) continue;
		seen.add(path);
		out.push(path);
	}
	return out;
}
function titleUpdateForIndex(entry: IndexEntry): SessionTitleUpdate | undefined {
	if (!entry.titleUpdatedAt) return undefined;
	return { title: entry.title, source: entry.titleSource, updatedAt: entry.titleUpdatedAt };
}

export class IndexedSessionStorage implements SessionStorage {
	/**
	 * Sync writes only update {@link #index} and queue the remote publish, so a
	 * caller tracking a durable byte size must wait for {@link drain}.
	 */
	readonly defersSyncPublish = true;
	readonly #backend: SessionStorageBackend;
	#index = new Map<string, IndexEntry>();
	readonly #writers = new Set<IndexedSessionStorageWriter>();
	readonly #pathTails = new Map<string, Promise<void>>();
	readonly #pathPending = new Map<string, Promise<void>>();
	readonly #drainPending = new Set<Promise<void>>();
	/**
	 * Live optimistic index frames per path, oldest first. Settlement drops a
	 * committed frame or rebases the next frame onto a failed/abandoned one's
	 * previous entry. Reconciliation updates the oldest frame's previous entry
	 * with the backend snapshot without replacing the optimistic local state.
	 * A later failure therefore restores the discovered durable row, not a
	 * stale pre-read entry or absence.
	 */
	readonly #pendingFrames = new Map<string, IndexAppend[]>();
	readonly #reloads = new Serial();
	/**
	 * Paths whose mutation committed while the running {@link reconcile}'s backend read was in flight, a failed
	 * removal included (#failFrame); undefined while no reconcile reads.
	 */
	#reloadCommits: Set<string> | undefined;
	#nextMtimeMs = 0;
	#firstDrainError: Error | undefined;
	#assertExpectedSize(path: string, expectedSize: number | null | undefined): void {
		if (expectedSize === undefined) return;
		const actualSize = this.#index.get(path)?.size ?? null;
		if (actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
	}

	constructor(backend: SessionStorageBackend) {
		this.#backend = backend;
	}

	async initialize(): Promise<void> {
		await this.#backend.init();
		await this.refresh();
	}

	/**
	 * Wait for every queued publish ({@link drain}, rejecting with its error), then replace the whole index with the
	 * backend's rows. The read and apply run in order with {@link reconcile}'s, so neither applies rows older than the
	 * other's.
	 */
	async refresh(): Promise<void> {
		await this.drain();
		await this.#reloads.run(async () => {
			const rows = await this.#backend.loadIndex();
			const previous = this.#index;
			this.#index = new Map();
			for (const row of rows) this.#index.set(row.path, this.#reloadEntry(row, previous.get(row.path)));
		});
	}

	#reloadEntry(row: SessionStorageIndexEntry, previous: IndexEntry | undefined): IndexEntry {
		const title = titleUpdateForIndex(row);
		if (
			previous &&
			previous.size === row.size &&
			previous.mtimeMs === row.mtimeMs &&
			(previous.title !== title?.title ||
				previous.titleSource !== title?.source ||
				previous.titleUpdatedAt !== title?.updatedAt)
		) {
			invalidateSessionScanCache(this, row.path);
		}
		if (row.mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = row.mtimeMs;
		return {
			size: row.size,
			mtimeMs: row.mtimeMs,
			title: title?.title,
			titleSource: title?.source,
			titleUpdatedAt: title?.updatedAt,
			// A metadata row cannot confirm content a failed removal may have deleted.
			...(previous?.unconfirmed ? { unconfirmed: true } : {}),
		};
	}

	/**
	 * Bring the index to the backend's current rows without draining or settling queued publishes. Reloads,
	 * {@link refresh} included, read and apply in order, so one reload cannot apply rows older than another's. A path
	 * keeps its local state while a mutation of it is still queued or optimistic as the rows apply, and when a mutation
	 * of it committed during the read, which the rows may predate. A failed removal counts as committed: it may have
	 * deleted part of the path, so its unconfirmed entry stays. For a still-pending mutation, retain the read's row
	 * as its rollback entry. Other failed or abandoned mutations take the backend's state like every other path.
	 */
	reconcile(): Promise<void> {
		return this.#reloads.run(async () => {
			const committed = new Set<string>();
			this.#reloadCommits = committed;
			try {
				const rows = await this.#backend.loadIndex();
				const stored = new Set<string>();
				for (const row of rows) {
					stored.add(row.path);
					if (committed.has(row.path)) continue;
					const frame = this.#pendingFrames.get(row.path)?.[0];
					const previous = frame ? frame.previous : this.#index.get(row.path);
					const entry = this.#reloadEntry(row, previous);
					if (frame) frame.previous = entry;
					else this.#index.set(row.path, entry);
				}
				// A pending removal has no optimistic index row, so visit frames as well as the visible index.
				for (const [path, frames] of this.#pendingFrames) {
					if (!stored.has(path) && !committed.has(path)) frames[0]!.previous = undefined;
				}
				for (const path of this.#index.keys()) {
					if (!stored.has(path) && !committed.has(path) && !this.#pendingFrames.has(path)) {
						this.#index.delete(path);
					}
				}
			} finally {
				this.#reloadCommits = undefined;
			}
		});
	}

	async drain(): Promise<void> {
		// Quiesce EVERY pending backend operation, not just the drain-tracked
		// fire-and-forget publishes: an atomic write whose commit guard passed
		// just before a terminal seal is still on the wire with
		// `trackDrain: false`, and a graceful shutdown (SessionManager.close)
		// must not return while it can still publish under a reopened path.
		while (this.#drainPending.size > 0 || this.#pathPending.size > 0) {
			await Promise.allSettled([...this.#drainPending, ...this.#pathPending.values()]);
		}
		const error = this.#firstDrainError;
		this.#firstDrainError = undefined;
		if (error) throw error;
	}

	ensureDirSync(_dir: string): void {
		// Indexed backends are flat: directories are derived from key prefixes.
	}

	existsSync(path: string): boolean {
		return this.#index.has(path);
	}

	existsConfirmedSync(path: string): boolean {
		const frames = this.#pendingFrames.get(path);
		if (!frames) {
			const entry = this.#index.get(path);
			return entry !== undefined && !entry.unconfirmed;
		}
		// A removal in flight can delete the content before its op settles (Redis deletes the
		// file key before the metadata), so the path is unconfirmed until the removal settles.
		if (frames.some(frame => frame.removal)) return false;
		// The oldest live frame's previous entry is the last state the backend confirmed.
		const confirmed = frames[0]?.previous;
		return confirmed !== undefined && !confirmed.unconfirmed;
	}

	/**
	 * Resolve once the publishes queued for `path` have settled, rejecting when
	 * one failed. The path tail is installed synchronously by `#enqueuePaths`,
	 * so a caller confirming immediately after `writeTextSync` observes its own
	 * write rather than a later one.
	 */
	confirmWrites(path: string): Promise<void> {
		return this.#awaitPath(path);
	}

	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#assertExpectedSize(path, options?.expectedSize);
		const { mtimeMs, title } = this.#indexWrite(path, content);
		const write = this.#enqueuePath(
			path,
			() => this.#backend.writeFull(path, content, mtimeMs, title, options?.expectedSize),
			{ trackDrain: true },
		);
		this.#trackFrame(path, mtimeMs, write);
	}

	async updateSessionTitle(path: string, title: SessionTitleUpdate): Promise<void> {
		await this.#awaitPath(path);
		const previous = this.#index.get(path);
		if (!previous) throw enoent(path);
		const mtimeMs = this.#allocMtimeMs();
		const next = {
			...previous,
			title: title.title,
			titleSource: title.source,
			titleUpdatedAt: title.updatedAt,
			mtimeMs,
		};
		this.#index.set(path, next);
		this.#pushFrame(path, { mtimeMs, previous });
		const pending = this.#enqueuePath(path, () => this.#backend.updateSessionTitle(path, title, mtimeMs), {
			trackDrain: false,
		});
		this.#trackFrame(path, mtimeMs, pending);
		try {
			await pending;
		} catch (err) {
			throw toError(err);
		}
	}

	statSync(path: string): SessionStorageStat {
		const entry = this.#index.get(path);
		if (!entry) throw enoent(path);
		return {
			size: entry.size,
			mtimeMs: entry.mtimeMs,
			mtime: new Date(entry.mtimeMs),
		};
	}

	listFilesSync(dir: string, pattern: string): string[] {
		const resolvedDir = path.resolve(dir);
		const out: string[] = [];
		for (const key of this.#index.keys()) {
			const name = directChildKeyName(resolvedDir, key);
			if (name === undefined || !matchesPattern(name, pattern)) continue;
			out.push(key);
		}
		return out;
	}

	/**
	 * Lists the backend's current files ({@link reconcile}), so the sessions another process created, renamed or
	 * deleted since {@link initialize} or the last {@link refresh} list as they are now. This storage's own writes
	 * list as {@link listFilesSync} lists them, queued ones included. Each call reads every row's metadata.
	 */
	async listBucketFiles(root: string, pattern: string): Promise<string[]> {
		await this.reconcile();
		return this.listBucketFilesSync(root, pattern);
	}

	listBucketFilesSync(root: string, pattern: string): string[] {
		return bucketChildKeys(this.#index.keys(), root, pattern);
	}

	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.existsSync(path));
	}

	async readText(path: string): Promise<string> {
		const entry = this.#index.get(path);
		if (!entry) throw enoent(path);
		await this.#awaitPath(path);
		const content = await this.#backend.readFull(path);
		if (content === null) throw enoent(path);
		const title = titleUpdateForIndex(entry);
		return title ? overlayTitleSlotContent(content, title) : content;
	}

	async readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const entry = this.#index.get(path);
		if (!entry) throw enoent(path);
		const prefixLimit = normalizeByteLimit(prefixBytes);
		const suffixLimit = normalizeByteLimit(suffixBytes);
		if (prefixLimit === 0 && suffixLimit === 0) return ["", ""];
		await this.#awaitPath(path);
		const [prefix, suffix] = await this.#backend.readSlices(path, prefixLimit, suffixLimit);
		const title = titleUpdateForIndex(entry);
		return [title ? overlayTitleSlotPrefix(prefix, prefixLimit, title) : prefix, suffix];
	}

	async scanLines(path: string, visit: (line: string) => boolean): Promise<void> {
		for (const line of (await this.readText(path)).split("\n")) {
			if (visit(line)) return;
		}
	}

	async writeText(path: string, content: string): Promise<void> {
		await this.#awaitPath(path);
		const { mtimeMs, title } = this.#indexWrite(path, content);
		const pending = this.#enqueuePath(path, () => this.#backend.writeFull(path, content, mtimeMs, title), {
			trackDrain: false,
		});
		this.#trackFrame(path, mtimeMs, pending);
		await pending;
	}

	async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		const commitGuard = options?.commitGuard;
		if (commitGuard && !commitGuard()) return;
		await this.#awaitPath(path);
		// A concurrent flushSync (writeTextSync) may have taken over during the
		// awaitPath yield and bumped the epoch. Re-check before touching the
		// index or enqueueing the backend publish.
		if (commitGuard && !commitGuard()) return;
		this.#assertExpectedSize(path, options?.expectedSize);
		const { mtimeMs, title } = this.#indexWrite(path, content);
		try {
			await this.#enqueuePath(
				path,
				async () => {
					// Final guard immediately before publication. Abandonment restores the frame's latest
					// rollback entry, including a peer row discovered while this publish was queued.
					if (commitGuard && !commitGuard()) {
						this.#abandonFrame(path, mtimeMs);
						return;
					}
					await this.#backend.writeFull(path, content, mtimeMs, title, options?.expectedSize);
				},
				{ trackDrain: false },
			);
			this.#commitFrame(path, mtimeMs);
		} catch (err) {
			const error = toError(err);
			try {
				if ((await this.#backend.readFull(path)) === content) {
					this.#commitFrame(path, mtimeMs);
					return;
				}
			} catch {
				// Preserve the original write failure; verification was unavailable.
			}
			this.#failFrame(path, mtimeMs);
			throw error;
		}
	}

	async rename(src: string, dst: string): Promise<void> {
		await this.#awaitPath(src);
		await this.#awaitPath(dst);
		const entry = this.#index.get(src);
		if (!entry) throw enoent(src);
		if (src === dst) {
			await this.#enqueuePath(src, () => this.#backend.move(src, dst, entry.mtimeMs), { trackDrain: false });
			return;
		}
		const dstPrevious = this.#index.get(dst);
		this.#index.delete(src);
		this.#index.set(dst, { ...entry });
		this.#pushFrame(src, { mtimeMs: entry.mtimeMs, previous: entry, removal: true });
		this.#pushFrame(dst, { mtimeMs: entry.mtimeMs, previous: dstPrevious });
		try {
			await this.#enqueuePaths([src, dst], () => this.#backend.move(src, dst, entry.mtimeMs), { trackDrain: false });
			this.#commitFrame(src, entry.mtimeMs);
			this.#commitFrame(dst, entry.mtimeMs);
		} catch (err) {
			this.#failFrame(src, entry.mtimeMs);
			this.#failFrame(dst, entry.mtimeMs);
			throw toError(err);
		}
	}

	async unlink(path: string): Promise<void> {
		await this.#awaitPath(path);
		const previous = this.#index.get(path);
		if (!previous) throw enoent(path);
		this.#index.delete(path);
		this.#pushFrame(path, { mtimeMs: previous.mtimeMs, previous, removal: true });
		try {
			await this.#enqueuePath(path, () => this.#backend.remove([path]), { trackDrain: false });
			this.#commitFrame(path, previous.mtimeMs);
		} catch (err) {
			this.#failFrame(path, previous.mtimeMs);
			throw toError(err);
		}
	}

	async deleteSessionWithArtifacts(
		sessionPath: string,
		options?: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string },
	): Promise<void> {
		await this.#awaitPath(sessionPath);
		const sessionEntry = this.#index.get(sessionPath);
		if (!sessionEntry) throw enoent(sessionPath);
		// Capture the transcript before removal. History/stats are purged once
		// the transcript is gone (on a successful remove, or after a partial
		// remove that already dropped the transcript), so a remove that failed
		// before touching it does not drop rows for a live session. An
		// unreadable transcript still deletes; its id cannot be resolved.
		let content: string | undefined;
		try {
			content = await this.readText(sessionPath);
		} catch {}

		const artifactsDir = sessionPath.slice(0, -6);
		const prefix = artifactsDir.endsWith("/") ? artifactsDir : `${artifactsDir}/`;
		const paths = [sessionPath];
		for (const key of this.#index.keys()) {
			if (key.startsWith(prefix)) paths.push(key);
		}

		for (const path of paths) await this.#awaitPath(path);

		const previous = new Map<string, IndexEntry>();
		for (const path of paths) {
			const entry = this.#index.get(path);
			if (entry) previous.set(path, entry);
			this.#index.delete(path);
		}
		for (const [path, entry] of previous) {
			this.#pushFrame(path, { mtimeMs: sessionEntry.mtimeMs, previous: entry, removal: true });
		}

		let removeError: Error | undefined;
		try {
			await this.#enqueuePaths(paths, () => this.#backend.remove(paths), { trackDrain: false });
			for (const [path] of previous) this.#commitFrame(path, sessionEntry.mtimeMs);
		} catch (err) {
			for (const [path] of previous) this.#failFrame(path, sessionEntry.mtimeMs);
			removeError = toError(err);
			// A backend that removes the transcript before artifacts or metadata
			// (SQL deletes one path at a time; Redis deletes file keys before
			// metadata) can fail with the transcript already gone. A later retry
			// cannot read its id back, so purge with the captured content once the
			// backend confirms the transcript is gone.
			let transcriptGone = false;
			try {
				transcriptGone = (await this.#backend.readFull(sessionPath)) === null;
			} catch {}
			if (!transcriptGone) throw removeError;
		}

		// Best-effort: a busy dashboard store never fails the delete itself.
		try {
			purgeDeletedSessionRows(sessionPath, {
				content,
				historyDbPath: options?.historyDbPath,
				statsDbPath: options?.statsDbPath,
				recapJournalPath: options?.recapJournalPath,
			});
		} catch {}
		if (removeError) throw removeError;
	}

	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		const writer = new IndexedSessionStorageWriter(this, path, options);
		this.#writers.add(writer);
		return writer;
	}

	_writerClosed(writer: IndexedSessionStorageWriter): void {
		this.#writers.delete(writer);
	}

	_truncateForWriter(path: string): number {
		const mtimeMs = this.#allocMtimeMs();
		this.#pushFrame(path, { mtimeMs, previous: this.#index.get(path) });
		this.#setIndex(path, 0, mtimeMs, null);
		return mtimeMs;
	}

	_queueTruncate(path: string, mtimeMs: number, getError?: () => Error | undefined): Promise<void> {
		const tracked = this.#enqueuePath(
			path,
			async () => {
				const error = getError?.();
				if (error) throw error;
				await this.#backend.truncate(path, mtimeMs);
			},
			{ trackDrain: true },
		);
		this.#trackFrame(path, mtimeMs, tracked);
		return tracked;
	}

	_appendForWriter(path: string, line: string): IndexAppend {
		const mtimeMs = this.#allocMtimeMs();
		const previous = this.#index.get(path);
		const size = (previous?.size ?? 0) + byteLength(line);
		this.#setIndex(path, size, mtimeMs);
		return { mtimeMs, previous };
	}

	_queueAppend(path: string, line: string, append: IndexAppend, getError?: () => Error | undefined): Promise<void> {
		const { mtimeMs } = append;
		this.#pushFrame(path, append);
		const tracked = this.#enqueuePath(
			path,
			async () => {
				const error = getError?.();
				if (error) throw error;
				await this.#backend.append(path, line, mtimeMs);
			},
			{ trackDrain: true, abortOnPredecessorFailure: true },
		);
		this.#trackFrame(path, mtimeMs, tracked);
		return tracked;
	}

	#restoreIndex(path: string, entry: IndexEntry | undefined): void {
		if (entry) {
			this.#index.set(path, entry);
		} else {
			this.#index.delete(path);
		}
	}

	#setIndex(
		path: string,
		size: number,
		mtimeMs: number,
		title: SessionTitleUpdate | null | undefined = undefined,
	): void {
		const current = title === undefined ? this.#index.get(path) : undefined;
		this.#index.set(path, {
			size,
			mtimeMs,
			title: title === undefined ? current?.title : (title?.title ?? undefined),
			titleSource: title === undefined ? current?.titleSource : (title?.source ?? undefined),
			titleUpdatedAt: title === undefined ? current?.titleUpdatedAt : (title?.updatedAt ?? undefined),
			// An append extends the current content, so it does not restore what a failed removal deleted.
			...(current?.unconfirmed ? { unconfirmed: true } : {}),
		});
		if (mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = mtimeMs;
	}

	#allocMtimeMs(): number {
		const now = Date.now();
		const next = now > this.#nextMtimeMs ? now : this.#nextMtimeMs + 1;
		this.#nextMtimeMs = next;
		return next;
	}

	#enqueuePath(path: string, task: () => Promise<void>, options: EnqueueOptions): Promise<void> {
		return this.#enqueuePaths([path], task, options);
	}

	/**
	 * Index `content` at `path` optimistically under a fresh mtime and queue its frame; returns the mtime and
	 * the title slot update the backend publish carries.
	 */
	#indexWrite(path: string, content: string): { mtimeMs: number; title: SessionTitleUpdate | undefined } {
		const previous = this.#index.get(path);
		const mtimeMs = this.#allocMtimeMs();
		const title = titleUpdateFromSlot(parseTitleSlotFromContent(content));
		this.#setIndex(path, byteLength(content), mtimeMs, title ?? null);
		this.#pushFrame(path, { mtimeMs, previous });
		return { mtimeMs, title };
	}

	#pushFrame(path: string, frame: IndexAppend): void {
		const frames = this.#pendingFrames.get(path);
		if (frames) frames.push(frame);
		else this.#pendingFrames.set(path, [frame]);
	}

	/** Remove the frame queued at `mtimeMs`; returns it with the frame queued after it, or undefined when none is. */
	#dropFrame(path: string, mtimeMs: number): { frame: IndexAppend; next: IndexAppend | undefined } | undefined {
		const frames = this.#pendingFrames.get(path);
		if (!frames) return undefined;
		const index = frames.findIndex(frame => frame.mtimeMs === mtimeMs);
		if (index < 0) return undefined;
		const [frame] = frames.splice(index, 1);
		const next = frames[index];
		if (frames.length === 0) this.#pendingFrames.delete(path);
		return frame ? { frame, next } : undefined;
	}

	/**
	 * Settle the frame of a mutation the backend accepted: its entry is durable. A reconcile whose read is in flight
	 * keeps the path's local state, since its rows may predate this commit.
	 */
	#commitFrame(path: string, mtimeMs: number): void {
		if (this.#dropFrame(path, mtimeMs)) this.#reloadCommits?.add(path);
	}

	/**
	 * Drop an unpublished frame. Rebase its successor or restore its latest
	 * rollback entry, but never replace an entry a newer writer installed.
	 */
	#abandonFrame(path: string, mtimeMs: number): void {
		const dropped = this.#dropFrame(path, mtimeMs);
		if (!dropped) return;
		if (dropped.next) dropped.next.previous = dropped.frame.previous;
		else if (this.#index.get(path)?.mtimeMs === mtimeMs) this.#restoreIndex(path, dropped.frame.previous);
	}

	/**
	 * Settle a failed optimistic frame. The frame drops; when newer frames
	 * are still live their publishes will converge the backend past this
	 * failure, so the next frame rebases onto this frame's previous instead
	 * of restoring it. When no newer frame lives, restore this frame's
	 * previous unless a newer mutation committed meanwhile: a failure that
	 * settles outside the queue (the atomic write's gated readback) can
	 * land after a newer write committed and dropped its frame, and
	 * restoring then would clobber newer durable state (F1). Index mtimes
	 * are unique per mutation, so a live entry carrying a different mtime
	 * proves a newer commit won; an absent entry (unlink/rename-src
	 * bookkeeping) or our own optimistic entry still restores. Rebased
	 * chains stay exact: the oldest live frame's previous is always
	 * durable state. A failed removal may have deleted part of the path
	 * before it failed, so the entry it hands on is marked unconfirmed, and
	 * a reconcile whose read is in flight keeps it as if the removal had
	 * committed (#reloadCommits).
	 */
	#failFrame(path: string, mtimeMs: number): void {
		const dropped = this.#dropFrame(path, mtimeMs);
		if (!dropped) return;
		const { frame: failed, next } = dropped;
		if (failed.removal) this.#reloadCommits?.add(path);
		const previous =
			failed.removal && failed.previous ? { ...failed.previous, unconfirmed: true as const } : failed.previous;
		if (next === undefined) {
			const current = this.#index.get(path);
			if (current === undefined || current.mtimeMs === mtimeMs) this.#restoreIndex(path, previous);
		} else next.previous = previous;
	}

	/**
	 * Settle an optimistic frame when its queued backend op settles: success
	 * commits the frame (#commitFrame), failure folds it via #failFrame.
	 */
	#trackFrame(path: string, mtimeMs: number, tracked: Promise<void>): void {
		void tracked.then(
			() => this.#commitFrame(path, mtimeMs),
			() => this.#failFrame(path, mtimeMs),
		);
	}

	#enqueuePaths(paths: readonly string[], task: () => Promise<void>, options: EnqueueOptions): Promise<void> {
		const unique = uniquePaths(paths);
		// Predecessor choice (rJDg): a positional publish with no backend CAS
		// token (backend.append) chains on the uncaught pending op so it
		// fail-fasts behind a failed op instead of landing on a body the
		// backend never accepted. Absolute publishes carry their own backend
		// validation and chain on the caught tail, so a superseding publish
		// still runs to converge (e.g. a newer title update over a failed one).
		const previous = unique.map(
			path =>
				(options.abortOnPredecessorFailure ? this.#pathPending.get(path) : this.#pathTails.get(path)) ?? RESOLVED,
		);
		const operation = Promise.all(previous).then(task);
		const tracked = operation.catch(err => {
			const error = toError(err);
			if (options.trackDrain && !this.#firstDrainError) this.#firstDrainError = error;
			throw error;
		});
		const tail = tracked.catch(() => {});
		for (const path of unique) {
			this.#pathTails.set(path, tail);
			this.#pathPending.set(path, tracked);
		}
		tail.finally(() => {
			for (const path of unique) {
				if (this.#pathTails.get(path) === tail) this.#pathTails.delete(path);
			}
		});
		tracked
			.finally(() => {
				for (const path of unique) {
					if (this.#pathPending.get(path) === tracked) this.#pathPending.delete(path);
				}
			})
			.catch(() => {});
		tracked.catch(() => {});
		if (options.trackDrain) {
			this.#drainPending.add(tracked);
			tracked
				.finally(() => {
					this.#drainPending.delete(tracked);
				})
				.catch(() => {});
		}
		return tracked;
	}

	#awaitPath(path: string): Promise<void> {
		return this.#pathPending.get(path) ?? RESOLVED;
	}
}

class IndexedSessionStorageWriter implements SessionStorageWriter {
	#storage: IndexedSessionStorage;
	#path: string;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;
	#pendingChain: Promise<void> = Promise.resolve();

	constructor(
		storage: IndexedSessionStorage,
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	) {
		this.#storage = storage;
		this.#path = path;
		this.#onError = options?.onError;
		if ((options?.flags ?? "a") === "w") {
			const mtimeMs = storage._truncateForWriter(path);
			this.#trackPromise(storage._queueTruncate(path, mtimeMs, () => this.#error));
		}
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	#trackPromise(promise: Promise<void>): Promise<void> {
		const next = this.#pendingChain.then(async () => {
			if (this.#error) throw this.#error;
			try {
				await promise;
			} catch (err) {
				throw this.#recordError(err);
			}
		});
		this.#pendingChain = next.catch(() => {});
		return next;
	}

	appendSync(line: string): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		// Local index is updated immediately; remote publish stays ordered on the
		// path queue. Callers that need remote durability still await append()/flush().
		const append = this.#storage._appendForWriter(this.#path, line);
		void this.#trackPromise(this.#storage._queueAppend(this.#path, line, append, () => this.#error));
	}

	async append(line: string): Promise<void> {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		const append = this.#storage._appendForWriter(this.#path, line);
		await this.#trackPromise(this.#storage._queueAppend(this.#path, line, append, () => this.#error));
	}

	async flush(): Promise<void> {
		if (this.#error) throw this.#error;
		await this.#pendingChain;
		if (this.#error) throw this.#error;
	}

	isOpen(): boolean {
		return !this.#closed;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		try {
			await this.flush();
		} finally {
			this.#storage._writerClosed(this);
		}
	}

	getError(): Error | undefined {
		return this.#error;
	}
}
