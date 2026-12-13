import * as path from "node:path";
import { toError } from "@oh-my-pi/pi-utils";
import {
	directChildKeyName,
	SessionIndexScopeError,
	sessionScopeContains,
	type SessionStorageScope,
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
	/**
	 * Optional scoped-read capability. Its result is complete for exactly `scope`,
	 * including an empty result. Backends without it keep the eager whole-index contract.
	 */
	loadIndexScope?(scope: Exclude<SessionStorageScope, { type: "all" }>): Promise<Iterable<SessionStorageIndexEntry>>;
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

export interface IndexedSessionStorageOptions {
	/**
	 * Load metadata scope by scope, on demand, instead of the whole index at
	 * creation. Default false. Ignored by a backend without `loadIndexScope`.
	 */
	scopedMetadata?: boolean;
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

function matchesGlob(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1));
	return name === pattern;
}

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
	readonly #scopedMetadata: boolean;
	readonly prepare?: (scope: SessionStorageScope) => Promise<void> | undefined;
	/**
	 * Scoped mode: the newest `writeTextSync` still queued behind its path's
	 * metadata load, with the byte length it will hold, so a later size token is
	 * checked when it is queued, as a loaded path's is.
	 */
	readonly #preparingWrites = new Map<string, { write: Promise<void>; size: number }>();
	readonly #index = new Map<string, IndexEntry>();
	readonly #writers = new Set<IndexedSessionStorageWriter>();
	readonly #pathTails = new Map<string, Promise<void>>();
	readonly #pathPending = new Map<string, Promise<void>>();
	readonly #drainPending = new Set<Promise<void>>();
	/**
	 * Live optimistic index frames per path, oldest first. Every synchronous
	 * index update whose backend op is still queued pushes a frame; settlement
	 * drops it (success) or drops it and every frame queued behind it and
	 * restores the earliest dropped frame's entry (failure). Rolling back to
	 * the last durable entry instead of the immediately previous one keeps a
	 * failed op in a chain from stranding later recovery rewrites on an
	 * unreachable CAS token (rJDg).
	 */
	readonly #pendingFrames = new Map<string, IndexAppend[]>();
	#allLoaded = false;
	readonly #loadedPaths = new Set<string>();
	readonly #loadedDirectories = new Map<string, { path: string; cwd: string }>();
	readonly #loads = new Set<{ scope: SessionStorageScope; promise: Promise<void> }>();
	#indexReadTail: Promise<void> = RESOLVED;
	/**
	 * For each scoped metadata read in flight (#readIndex), the paths whose
	 * change the backend confirmed during the read (#commitFrame).
	 */
	readonly #scopedReads = new Set<Set<string>>();
	#nextMtimeMs = 0;
	#firstDrainError: Error | undefined;
	#assertExpectedSize(path: string, expectedSize: number | null | undefined): void {
		if (expectedSize === undefined) return;
		const actualSize = this.#index.get(path)?.size ?? null;
		if (actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
	}

	constructor(backend: SessionStorageBackend, options: IndexedSessionStorageOptions = {}) {
		this.#backend = backend;
		this.#scopedMetadata = options.scopedMetadata === true && backend.loadIndexScope !== undefined;
		if (this.#scopedMetadata) {
			this.prepare = scope => {
				const requested = this.#normalizeScope(scope);
				return this.#scopeLoaded(requested) ? undefined : this.load(requested);
			};
		}
	}

	async initialize(): Promise<void> {
		await this.#backend.init();
		if (!this.#scopedMetadata) await this.refresh();
	}

	/** Ensure completeness without refreshing an already-known scope. */
	load(scope: SessionStorageScope = { type: "all" }): Promise<void> {
		if (!this.#scopedMetadata) return this.#allLoaded ? RESOLVED : this.refresh();
		const requested = this.#normalizeScope(scope);
		if (this.#scopeLoaded(requested)) return RESOLVED;
		for (const pending of this.#loads) {
			// A directory's membership follows the cwd, so the directory may no longer
			// cover this path once it settles. A path joining it would then queue its
			// read behind a write that already waits for it. Queue the path's own read
			// instead; it reads nothing when the directory load covered the path.
			if (requested.type === "path" && pending.scope.type === "directory") continue;
			if (this.#scopeCovers(pending.scope, requested)) return pending.promise.then(() => this.load(requested));
		}
		const load = { scope: requested, promise: this.#queueIndexRead(requested, true) };
		this.#loads.add(load);
		void load.promise.finally(() => this.#loads.delete(load)).catch(() => {});
		return load.promise;
	}

	/**
	 * Read the backend metadata again. The default eager store replaces its
	 * whole index and ignores `scope`. A scoped store always reads `scope` again,
	 * even if a load is already in flight: that snapshot may precede the other
	 * writer whose change prompted this refresh.
	 */
	async refresh(scope: SessionStorageScope = { type: "all" }): Promise<void> {
		if (this.#scopedMetadata) {
			await this.#queueIndexRead(this.#normalizeScope(scope));
			return;
		}
		await this.drain();
		const rows = await this.#backend.loadIndex();
		this.#index.clear();
		for (const row of rows) this.#index.set(row.path, this.#rowEntry(row));
		this.#allLoaded = true;
	}

	#normalizeScope(scope: SessionStorageScope): SessionStorageScope {
		return scope.type === "directory" ? { type: "directory", path: path.resolve(scope.path) } : { ...scope };
	}

	#scopeCovers(outer: SessionStorageScope, inner: SessionStorageScope, cwd = process.cwd()): boolean {
		if (outer.type === "all") return true;
		if (inner.type === "all") return false;
		if (outer.type === "path") return inner.type === "path" && outer.path === inner.path;
		return (inner.type === "directory" && outer.path === inner.path) || sessionScopeContains(outer, inner.path, cwd);
	}

	#scopeLoaded(scope: SessionStorageScope): boolean {
		if (this.#allLoaded) return true;
		if (scope.type === "all") return false;
		if (scope.type === "path" && (this.#loadedPaths.has(scope.path) || this.#index.has(scope.path))) return true;
		const cwd = process.cwd();
		for (const directory of this.#loadedDirectories.values()) {
			// Relative keys change directory membership after chdir, but their raw
			// exact-key metadata remains valid wherever they were originally observed.
			if (scope.type === "directory" && directory.cwd !== cwd) continue;
			if (this.#scopeCovers({ type: "directory", path: directory.path }, scope, directory.cwd)) return true;
		}
		return false;
	}

	/** Only an opt-in scoped store calls this; the default store always holds the whole index. */
	#assertScope(scope: SessionStorageScope): void {
		if (!this.#scopeLoaded(scope)) throw new SessionIndexScopeError(scope);
	}

	/** `skipIfLoaded` (load, not refresh): read nothing when a read queued ahead of this one loaded `scope`. */
	#queueIndexRead(scope: SessionStorageScope, skipIfLoaded = false): Promise<void> {
		// Capture predecessors before a synchronous write installs the tail that
		// waits for this readiness read; waiting on later tails would deadlock.
		const operations = [...this.#pathTails]
			.filter(([key]) => sessionScopeContains(scope, key))
			.map(([, operation]) => operation);
		const pending = this.#indexReadTail.then(async () => {
			await Promise.all(operations);
			if (skipIfLoaded && this.#scopeLoaded(scope)) return;
			await this.#readIndex(scope);
		});
		this.#indexReadTail = pending.then(
			() => {},
			() => {},
		);
		return pending;
	}

	/**
	 * Read `scope`'s backend rows and merge them into the index. The rows can
	 * predate a change this storage makes while they are read, so a covered path
	 * keeps its local entry, or its absence, when the backend confirmed a change
	 * to it during the read, or when a change to it is still in flight. A change
	 * still in flight then rolls back to the row read here if it fails. Every
	 * other covered path takes its row, a path whose changes all failed included.
	 */
	async #readIndex(scope: SessionStorageScope): Promise<void> {
		for (;;) {
			const cwd = process.cwd();
			const confirmed = new Set<string>();
			this.#scopedReads.add(confirmed);
			let rows: Iterable<SessionStorageIndexEntry>;
			try {
				rows = scope.type === "all" ? await this.#backend.loadIndex() : await this.#backend.loadIndexScope!(scope);
			} finally {
				this.#scopedReads.delete(confirmed);
			}
			// The backend resolved legacy relative keys against this cwd. Do not
			// certify a directory using a snapshot of a different cwd's membership.
			if (scope.type === "directory" && process.cwd() !== cwd) continue;
			const read = new Map<string, IndexEntry>();
			for (const row of rows) {
				if (sessionScopeContains(scope, row.path, cwd)) read.set(row.path, this.#rowEntry(row));
			}
			// A change still in flight rolls back to the row read here (absent when the
			// rows lack the path). A confirmed change keeps its rollback entry: the rows
			// predate that change.
			for (const [key, frames] of this.#pendingFrames) {
				if (!confirmed.has(key) && sessionScopeContains(scope, key, cwd)) frames[0].previous = read.get(key);
			}
			const kept = (key: string): boolean => confirmed.has(key) || this.#pendingFrames.has(key);
			if (scope.type === "path") {
				if (!kept(scope.path)) this.#restoreIndex(scope.path, read.get(scope.path));
				this.#loadedPaths.add(scope.path);
				return;
			}
			// Rebuild the covered keys in backend row order, which directory listings
			// return; a kept path the rows lack (a new file, a move's destination)
			// follows them.
			const ordered = new Map<string, IndexEntry>();
			for (const [key, entry] of read) {
				const current = kept(key) ? this.#index.get(key) : entry;
				if (current) ordered.set(key, current);
			}
			// Deleting the current key while iterating a Map is safe. Uncovered keys stay.
			for (const [key, entry] of this.#index) {
				if (!sessionScopeContains(scope, key, cwd)) continue;
				if (!read.has(key) && kept(key)) ordered.set(key, entry);
				this.#index.delete(key);
			}
			for (const [key, entry] of ordered) this.#index.set(key, entry);
			if (scope.type === "all") {
				this.#allLoaded = true;
				this.#loadedPaths.clear();
				this.#loadedDirectories.clear();
			} else this.#loadedDirectories.set(JSON.stringify([scope.path, cwd]), { path: scope.path, cwd });
			return;
		}
	}

	/** The index entry a backend metadata row describes; installing it keeps later mtimes above the row's. */
	#rowEntry(row: SessionStorageIndexEntry): IndexEntry {
		if (row.mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = row.mtimeMs;
		const title = titleUpdateForIndex(row);
		return {
			size: row.size,
			mtimeMs: row.mtimeMs,
			title: title?.title,
			titleSource: title?.source,
			titleUpdatedAt: title?.updatedAt,
		};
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
		if (this.#scopedMetadata) this.#assertScope({ type: "path", path });
		return this.#index.has(path);
	}

	existsConfirmedSync(path: string): boolean {
		if (this.#scopedMetadata) this.#assertScope({ type: "path", path });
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
		const preparing = this.prepare?.({ type: "path", path });
		const queued = this.#scopedMetadata ? this.#preparingWrites.get(path) : undefined;
		if (preparing || queued) {
			const expectedSize = options?.expectedSize;
			// Retain the caller's body and CAS token on the existing path queue.
			// The task can start after a failed load settles; it still awaits it.
			void preparing?.catch(() => {});
			// Behind a queued write, check the token now against the size that
			// write leaves, as a loaded path's index would; the first write is
			// checked against the loaded metadata when its task runs.
			if (queued && expectedSize !== undefined && expectedSize !== queued.size) {
				throw new SessionWriteConflictError(path, expectedSize, queued.size);
			}
			const write = this.#enqueuePath(
				path,
				async () => {
					if (preparing) await preparing;
					this.#assertExpectedSize(path, expectedSize);
					const { mtimeMs, title } = this.#indexWrite(path, content);
					this.#trackFrame(path, mtimeMs, write);
					await this.#backend.writeFull(path, content, mtimeMs, title, expectedSize);
				},
				{ trackDrain: true },
			);
			this.#preparingWrites.set(path, { write, size: byteLength(content) });
			void write
				.finally(() => {
					if (this.#preparingWrites.get(path)?.write === write) this.#preparingWrites.delete(path);
				})
				.catch(() => {});
			return;
		}
		if (this.#scopedMetadata) this.#assertScope({ type: "path", path });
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
		const preparing = this.prepare?.({ type: "path", path });
		if (preparing) await preparing;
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
		if (this.#scopedMetadata) this.#assertScope({ type: "path", path });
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
		if (this.#scopedMetadata) this.#assertScope({ type: "directory", path: resolvedDir });
		const out: string[] = [];
		for (const key of this.#index.keys()) {
			const name = directChildKeyName(resolvedDir, key);
			if (name === undefined || !matchesGlob(name, pattern)) continue;
			out.push(key);
		}
		return out;
	}

	exists(path: string): Promise<boolean> {
		const preparing = this.prepare?.({ type: "path", path });
		return preparing ? preparing.then(() => this.existsSync(path)) : Promise.resolve(this.existsSync(path));
	}

	async readText(path: string): Promise<string> {
		const preparing = this.prepare?.({ type: "path", path });
		if (preparing) await preparing;
		const entry = this.#index.get(path);
		if (!entry) throw enoent(path);
		await this.#awaitPath(path);
		const content = await this.#backend.readFull(path);
		if (content === null) throw enoent(path);
		const title = titleUpdateForIndex(entry);
		return title ? overlayTitleSlotContent(content, title) : content;
	}

	async readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const preparing = this.prepare?.({ type: "path", path });
		if (preparing) await preparing;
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
		const preparing = this.prepare?.({ type: "path", path });
		if (preparing) await preparing;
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
		const preparing = this.prepare?.({ type: "path", path });
		if (preparing) await preparing;
		await this.#awaitPath(path);
		// A concurrent flushSync (writeTextSync) may have taken over during the
		// awaitPath yield and bumped the epoch. Re-check before touching the
		// index or enqueueing the backend publish.
		if (commitGuard && !commitGuard()) return;
		this.#assertExpectedSize(path, options?.expectedSize);
		const { previous, mtimeMs, title } = this.#indexWrite(path, content);
		try {
			await this.#enqueuePath(
				path,
				async () => {
					// Final guard immediately before the backend actually publishes.
					// If a concurrent writer has advanced the index past our
					// optimistic entry, leave that newer state alone; otherwise
					// restore the pre-write snapshot so readers do not observe a
					// body we never wrote.
					if (commitGuard && !commitGuard()) {
						const current = this.#index.get(path);
						if (current?.mtimeMs === mtimeMs) {
							// While the publish waited, a scoped read may have rebased this frame's
							// rollback entry onto the row it read: restore that, not the stale capture.
							const frame = this.#scopedMetadata
								? this.#pendingFrames.get(path)?.find(candidate => candidate.mtimeMs === mtimeMs)
								: undefined;
							this.#restoreIndex(path, frame ? frame.previous : previous);
						}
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
		const preparations = this.prepare && [
			this.prepare({ type: "path", path: src }),
			this.prepare({ type: "path", path: dst }),
		];
		if (preparations?.some(Boolean)) await Promise.all(preparations);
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
		const preparing = this.prepare?.({ type: "path", path });
		if (preparing) await preparing;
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
		// Collection retains the existing raw-prefix deletion contract, including
		// aliases whose normalized parent lies outside the artifact directory.
		const preparing = this.prepare?.({ type: "all" });
		if (preparing) await preparing;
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
		if (this.#scopedMetadata) this.#assertScope({ type: "path", path });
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
	 * Index `content` at `path` optimistically under a fresh mtime and queue its frame; returns the entry it
	 * replaced, the mtime and the title slot update the backend publish carries.
	 */
	#indexWrite(
		path: string,
		content: string,
	): { previous: IndexEntry | undefined; mtimeMs: number; title: SessionTitleUpdate | undefined } {
		const previous = this.#index.get(path);
		const mtimeMs = this.#allocMtimeMs();
		const title = titleUpdateFromSlot(parseTitleSlotFromContent(content));
		this.#setIndex(path, byteLength(content), mtimeMs, title ?? null);
		this.#pushFrame(path, { mtimeMs, previous });
		return { previous, mtimeMs, title };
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
	 * Settle the frame of a change the backend accepted: its entry is durable.
	 * A scoped metadata read in flight keeps the path's local state, since its
	 * rows may predate this change.
	 */
	#commitFrame(path: string, mtimeMs: number): void {
		if (!this.#dropFrame(path, mtimeMs)) return;
		for (const confirmed of this.#scopedReads) confirmed.add(path);
	}

	/**
	 * Drop the frame of an op that never published. A newer frame was queued
	 * on top of this op's unpublished entry, so it inherits this frame's
	 * previous entry, keeping the oldest live frame's previous durable state.
	 */
	#abandonFrame(path: string, mtimeMs: number): void {
		const dropped = this.#dropFrame(path, mtimeMs);
		if (dropped?.next) dropped.next.previous = dropped.frame.previous;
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
	 * before it failed, so the entry it hands on is marked unconfirmed.
	 */
	#failFrame(path: string, mtimeMs: number): void {
		const dropped = this.#dropFrame(path, mtimeMs);
		if (!dropped) return;
		const { frame: failed, next } = dropped;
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
