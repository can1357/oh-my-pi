import { blobExtensionForImageMimeType, normalizeBlobExtension } from "../utils/image-format";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import {
	BLOB_HASH_RE,
	BLOB_PREFIX,
	isBlobRef,
	parseBlobRef as parseCanonicalBlobRef,
} from "@oh-my-pi/pi-ai/utils/blob-ref";
import {
	isEexist,
	isEnoent,
	isFileLockHeld,
	logger,
	Snowflake,
	tryAcquireFileLock,
	withFileLockSync,
} from "@oh-my-pi/pi-utils";
import type { BlobFiles } from "@oh-my-pi/pi-tui/native/blobs";
import type { LazyFrameData } from "@oh-my-pi/snapcompact";

export { BLOB_HASH_RE, isBlobRef };

/**
 * A reused blob older than this gets its mtime refreshed (metadata only, never
 * its bytes) so `omp gc`'s write-grace window still covers a blob whose new
 * reference has not reached a session file yet. Younger blobs are left alone.
 */
const BLOB_REUSE_TOUCH_MS = 60_000;

/**
 * Staging file an atomic blob or sidecar write renames into place:
 * `.<hash>[.<ext>].<snowflake>.tmp`. Only a killed or crashed writer leaves one
 * behind, so `omp gc` removes the ones older than its write grace.
 */
export const BLOB_STAGING_RE = /^\.[a-f0-9]{64}(?:\.[A-Za-z0-9][A-Za-z0-9._-]{0,31})?\.[0-9a-f]{16}\.tmp$/;

/** Staging path beside `target` matching {@link BLOB_STAGING_RE}. */
export function blobStagingPath(target: string): string {
	return path.join(path.dirname(target), `.${path.basename(target)}.${Snowflake.next()}.tmp`);
}

export interface BlobPutOptions {
	/** Optional file extension for a sidecar hardlink/copy that OS openers can type-detect. */
	extension?: string;
	/**
	 * SHA-256 hex digest of `data` the caller already computed; skips re-hashing.
	 * Must be exactly that digest — a mismatch would file the bytes under the wrong
	 * address. Ignored (the data is hashed) unless it matches {@link BLOB_HASH_RE}.
	 */
	hash?: string;
}

function blobHash(data: Buffer, precomputed: string | undefined): string {
	if (precomputed !== undefined && BLOB_HASH_RE.test(precomputed)) return precomputed;
	return new Bun.SHA256().update(data).digest("hex");
}

export interface BlobPutResult {
	hash: string;
	/** Canonical content-addressed path, always `<dir>/<sha256-hex>`. */
	path: string;
	/** Path with the requested extension when supplied, otherwise the canonical path. */
	displayPath: string;
	get ref(): string;
}

/**
 * Content-addressed blob store for externalizing large binary data (images) from session JSONL files.
 *
 * Files are stored canonically at `<dir>/<sha256-hex>`. Callers may also request
 * a typed sidecar path (`<dir>/<sha256-hex>.<ext>`) for `file://` links and OS
 * image viewers; blob refs and reads still address the extensionless hash path.
 * The SHA-256 hash is computed over the raw binary data (not base64).
 * Content-addressing makes writes idempotent and provides automatic deduplication
 * across sessions. New blobs and copied sidecars are staged to a temp file and
 * renamed into place, so a hash-named file is never observed partially written.
 */

/** Whether `file` already holds `size` bytes; a shorter file is a torn write. */
async function hasCompleteFile(file: string, size: number): Promise<boolean> {
	try {
		return (await fsp.stat(file)).size === size;
	} catch {
		return false;
	}
}

/**
 * Refresh a long-lived reused blob's mtime for gc's write grace. Returns false
 * when the blob was collected before the touch, so the caller writes it again.
 */
function touchReusedBlobSync(blobPath: string, mtimeMs: number): boolean {
	const now = new Date();
	if (now.getTime() - mtimeMs < BLOB_REUSE_TOUCH_MS) return true;
	try {
		fs.utimesSync(blobPath, now, now);
	} catch (err) {
		if (isEnoent(err)) return false;
		logger.debug("Failed to refresh reused blob mtime", { blobPath, error: String(err) });
	}
	return true;
}

async function touchReusedBlob(blobPath: string, mtimeMs: number): Promise<boolean> {
	const now = new Date();
	if (now.getTime() - mtimeMs < BLOB_REUSE_TOUCH_MS) return true;
	try {
		await fsp.utimes(blobPath, now, now);
	} catch (err) {
		if (isEnoent(err)) return false;
		logger.debug("Failed to refresh reused blob mtime", { blobPath, error: String(err) });
	}
	return true;
}

/**
 * Publish `data` at `target` via temp file + rename. When the rename fails
 * because a racing writer already published the same content (Windows refuses
 * to replace a file a reader holds open), the existing complete file wins.
 */
function writeFileAtomicSync(target: string, data: Buffer): void {
	const tempPath = blobStagingPath(target);
	try {
		fs.writeFileSync(tempPath, data);
		fs.renameSync(tempPath, target);
	} catch (err) {
		try {
			fs.unlinkSync(tempPath);
		} catch {
			// Never staged, or already renamed away.
		}
		if (fs.statSync(target, { throwIfNoEntry: false })?.size === data.length) return;
		throw err;
	}
}

async function writeFileAtomic(target: string, data: Buffer): Promise<void> {
	const tempPath = blobStagingPath(target);
	try {
		await Bun.write(tempPath, data);
		await fsp.rename(tempPath, target);
	} catch (err) {
		try {
			await fsp.unlink(tempPath);
		} catch {
			// Never staged, or already renamed away.
		}
		if (await hasCompleteFile(target, data.length)) return;
		throw err;
	}
}

async function ensureDisplayPath(blobPath: string, displayPath: string, data: Buffer): Promise<void> {
	if (displayPath === blobPath) return;
	if (await hasCompleteFile(displayPath, data.length)) return;
	try {
		await fsp.link(blobPath, displayPath);
		return;
	} catch (err) {
		// EEXIST here is a torn sidecar or a racing writer: replace it.
		if (!isEexist(err)) {
			logger.debug("Blob display hardlink failed; falling back to copy", {
				blobPath,
				displayPath,
				error: String(err),
			});
		}
	}
	await writeFileAtomic(displayPath, data);
}

function ensureDisplayPathSync(blobPath: string, displayPath: string, data: Buffer): void {
	if (displayPath === blobPath) return;
	if (fs.statSync(displayPath, { throwIfNoEntry: false })?.size === data.length) return;
	try {
		fs.linkSync(blobPath, displayPath);
		return;
	} catch (err) {
		if (!isEexist(err)) {
			logger.debug("Blob display hardlink failed; falling back to copy", {
				blobPath,
				displayPath,
				error: String(err),
			});
		}
	}
	writeFileAtomicSync(displayPath, data);
}

/** Directory under the blob store holding append-only packs: `packs/<16-hex>.zpack`. */
export const BLOB_PACKS_DIR = "packs";
export const BLOB_PACK_PREFIX = "blobpack:";
/**
 * `blobpack:<pack>:<offset>:<length>:<sha256>`: the zstd frame at `offset`/`length` of
 * `packs/<pack>.zpack`, whose decompressed bytes hash to `sha256`.
 */
export const BLOB_PACK_REF_RE = /\bblobpack:([0-9a-f]{16}):(\d{1,15}):(\d{1,15}):([a-f0-9]{64})\b/g;
export const BLOB_PACK_FILE_RE = /^([0-9a-f]{16})\.zpack$/;
const BLOB_PACK_EXACT_RE = /^blobpack:([0-9a-f]{16}):(\d{1,15}):(\d{1,15}):([a-f0-9]{64})$/;
const BLOB_PACK_MAGIC = Buffer.from("OMPPACK1");
/** A writer starts a new pack past this size, so no single file grows without bound; no record starts past it. */
const BLOB_PACK_ROTATE_BYTES = 64 * 1024 * 1024;
const BLOB_PACK_ZSTD_LEVEL = 3;
/** Largest frame a pack takes or a ref may name; a persisted shell trace is capped near 1.3 MiB before compression. */
const BLOB_PACK_MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** Largest record a pack takes or a frame may decompress to; a persisted shell trace stays far below this. */
const BLOB_PACK_MAX_RECORD_BYTES = 8 * 1024 * 1024;

export interface BlobPackRef {
	pack: string;
	offset: number;
	length: number;
	hash: string;
}

/** Parse a `blobpack:` reference; null for anything else, so a path never escapes the packs dir. */
export function parseBlobPackRef(value: unknown): BlobPackRef | null {
	if (typeof value !== "string" || !value.startsWith(BLOB_PACK_PREFIX)) return null;
	const match = BLOB_PACK_EXACT_RE.exec(value);
	if (!match) return null;
	const offset = Number(match[2]);
	const length = Number(match[3]);
	// A writer never appends at or past the rotation size, nor a frame over the maximum; anything else is a
	// damaged or hostile ref, not a read or write to attempt.
	if (offset < BLOB_PACK_MAGIC.length || offset >= BLOB_PACK_ROTATE_BYTES) return null;
	if (length === 0 || length > BLOB_PACK_MAX_FRAME_BYTES) return null;
	return { pack: match[1]!, offset, length, hash: match[4]! };
}

/**
 * The record bytes of a stored pack frame; null unless it decompresses, within the largest record size,
 * to the ref's sha256. The bound holds during decompression, so a small frame from an archive cannot
 * expand into an allocation of any size.
 */
export function decodeBlobPackFrame(ref: BlobPackRef, frame: Uint8Array): Buffer | null {
	let data: Buffer;
	try {
		data = zlib.zstdDecompressSync(frame, { maxOutputLength: BLOB_PACK_MAX_RECORD_BYTES });
	} catch {
		return null;
	}
	return blobHash(data, undefined) === ref.hash ? data : null;
}

export function isBlobPackRef(value: unknown): value is string {
	return parseBlobPackRef(value) !== null;
}

/** Pack file path for `name` under the blob store `dir`. */
export function blobPackPath(dir: string, name: string): string {
	return path.join(dir, BLOB_PACKS_DIR, `${name}.zpack`);
}

interface WritablePack {
	name: string;
	path: string;
	size: number;
	/** Records already in this pack, by content hash. */
	refs: Map<string, string>;
}

/**
 * Append `frame` at the end of `pack`. False when the file under the pack's path is not the one
 * this writer has been filling (removed, or recreated empty), so the frame is not at the
 * tracked offset; the caller moves to a new pack. A removed pack is not recreated.
 */
function appendPackFrame(pack: WritablePack, frame: Uint8Array): boolean {
	let fd: number;
	try {
		fd = fs.openSync(pack.path, fs.constants.O_WRONLY | fs.constants.O_APPEND);
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
	try {
		for (let written = 0; written < frame.length;) {
			written += fs.writeSync(fd, frame, written, frame.length - written);
		}
		const stat = fs.fstatSync(fd);
		return stat.nlink > 0 && stat.size === pack.size + frame.length;
	} finally {
		fs.closeSync(fd);
	}
}

/** Bounded wait for a pack's lock: an append or a restore holds it for milliseconds. */
const PACK_LOCK_OPTIONS = { retries: 20, retryDelayMs: 50 };

/**
 * Sidecar of a pack recreated by restores: a `# <generation>` line written with the pack, then one
 * `<offset> <length>` line per restored record, blank lines between them.
 */
function restoredExtentsPath(pack: string): string {
	return `${pack}.restored`;
}

interface RestoredExtents {
	extents: { offset: number; length: number }[];
	/** `<offset> <length>` of each extent, for an exact lookup. */
	keys: Set<string>;
}

/**
 * Parsed sidecars by path, with the generation, size and mtime they were parsed at. A sidecar starts
 * with a `# <generation>` line written when its pack is created, and only grows by appends after
 * that, until gc removes it with its pack.
 */
const restoredExtentsCache = new Map<string, RestoredExtents & { generation: string; size: number; mtimeMs: number }>();

function addRestoredExtents(into: RestoredExtents, text: string): void {
	for (const line of text.split("\n")) {
		const [offset, length] = line.split(" ").map(Number);
		if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) continue;
		into.extents.push({ offset, length });
		into.keys.add(`${offset} ${length}`);
	}
}

/**
 * List a restored record in its pack's sidecar. The row starts with a newline, so one that an append
 * cut short (`8`) stays a line of its own instead of running into this row (`88 28`).
 */
function appendRestoredExtent(pack: string, { offset, length }: BlobPackRef): void {
	fs.appendFileSync(restoredExtentsPath(pack), `\n${offset} ${length}\n`);
}

/** First line of `text`: the sidecar's generation, or the whole text when it has no newline yet. */
function sidecarGeneration(text: string): string {
	const end = text.indexOf("\n");
	return end === -1 ? text : text.slice(0, end);
}

/**
 * The restored records of a pack that restores created; undefined for a pack a writer filled. A
 * sidecar of the same generation that grew since it was parsed has only its appended rows read; a
 * sidecar recreated with its pack (a new generation) or one that shrank is parsed again.
 */
function readRestoredExtents(pack: string): RestoredExtents | undefined {
	const sidecar = restoredExtentsPath(pack);
	let fd: number;
	try {
		fd = fs.openSync(sidecar, "r");
	} catch (err) {
		if (!isEnoent(err)) throw err;
		restoredExtentsCache.delete(sidecar);
		return undefined;
	}
	try {
		const stat = fs.fstatSync(fd);
		const cached = restoredExtentsCache.get(sidecar);
		if (cached && stat.size >= cached.size) {
			const head = Buffer.alloc(cached.generation.length + 1);
			const headText = head.toString("utf8", 0, fs.readSync(fd, head, 0, head.length, 0));
			if (sidecarGeneration(headText) === cached.generation) {
				if (stat.size === cached.size && stat.mtimeMs === cached.mtimeMs) return cached;
				const appended = Buffer.alloc(stat.size - cached.size);
				const read = fs.readSync(fd, appended, 0, appended.length, cached.size);
				addRestoredExtents(cached, appended.toString("utf8", 0, read));
				cached.size = stat.size;
				cached.mtimeMs = stat.mtimeMs;
				return cached;
			}
		}
		// The same descriptor the size came from, so content and size describe one file.
		const text = fs.readFileSync(fd, "utf8");
		const parsed = {
			extents: [],
			keys: new Set<string>(),
			generation: sidecarGeneration(text),
			size: stat.size,
			mtimeMs: stat.mtimeMs,
		};
		addRestoredExtents(parsed, text);
		restoredExtentsCache.set(sidecar, parsed);
		return parsed;
	} finally {
		fs.closeSync(fd);
	}
}

export class BlobStore {
	constructor(readonly dir: string) {}

	/**
	 * Write binary data to the blob store.
	 * @returns SHA-256 hex hash of the data
	 */
	async put(data: Buffer, options?: BlobPutOptions): Promise<BlobPutResult> {
		const hash = blobHash(data, options?.hash);
		const blobPath = path.join(this.dir, hash);
		const extension = normalizeBlobExtension(options?.extension);
		const displayPath = extension ? `${blobPath}.${extension}` : blobPath;
		const result = {
			hash,
			path: blobPath,
			displayPath,
			get ref() {
				return `${BLOB_PREFIX}${hash}`;
			},
		};

		// Content-addressed: a same-length file already holds these bytes. A
		// shorter one is a torn write and is rewritten.
		let stored: fs.Stats | undefined;
		try {
			stored = await fsp.stat(blobPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		if (!stored || stored.size !== data.length || !(await touchReusedBlob(blobPath, stored.mtimeMs))) {
			await writeFileAtomic(blobPath, data);
		}
		await ensureDisplayPath(blobPath, displayPath, data);
		return result;
	}

	/**
	 * Synchronous variant of {@link put}. Use on persistence hot paths where the caller
	 * cannot afford the microtask hops of the async version (e.g. OOM-safe session writes).
	 * Returns once the bytes are in the kernel page cache.
	 */
	putSync(data: Buffer, options?: BlobPutOptions): BlobPutResult {
		const hash = blobHash(data, options?.hash);
		const blobPath = path.join(this.dir, hash);
		const extension = normalizeBlobExtension(options?.extension);
		const displayPath = extension ? `${blobPath}.${extension}` : blobPath;
		const result = {
			hash,
			path: blobPath,
			displayPath,
			get ref() {
				return `${BLOB_PREFIX}${hash}`;
			},
		};
		const stored = fs.statSync(blobPath, { throwIfNoEntry: false });
		if (!stored || stored.size !== data.length || !touchReusedBlobSync(blobPath, stored.mtimeMs)) {
			try {
				writeFileAtomicSync(blobPath, data);
			} catch (err) {
				if (!isEnoent(err)) throw err;
				fs.mkdirSync(this.dir, { recursive: true });
				writeFileAtomicSync(blobPath, data);
			}
		}
		ensureDisplayPathSync(blobPath, displayPath, data);
		return result;
	}

	/** Read blob by hash, returns Buffer or null if not found. */
	async get(hash: string): Promise<Buffer | null> {
		const blobPath = path.join(this.dir, hash);
		try {
			const file = Bun.file(blobPath);
			const ab = await file.arrayBuffer();
			return Buffer.from(ab);
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	/** Synchronous variant of {@link get}. */
	getSync(hash: string): Buffer | null {
		const blobPath = path.join(this.dir, hash);
		try {
			return fs.readFileSync(blobPath);
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	/** Stored byte length without reading the blob; null when it is absent. */
	sizeSync(hash: string): number | null {
		try {
			return fs.statSync(path.join(this.dir, hash)).size;
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	/** Check if a blob exists. */
	async has(hash: string): Promise<boolean> {
		try {
			await fsp.access(path.join(this.dir, hash));
			return true;
		} catch {
			return false;
		}
	}

	#pack?: WritablePack;

	/**
	 * Store `data` as one zstd frame appended to this store's current pack and return its
	 * `blobpack:` reference, or undefined when the record or its frame is larger than a ref may
	 * name (the caller keeps it inline). Packs hold many small records in a few files, where
	 * {@link putSync} would write one file per record. Returns once the frame is in the
	 * kernel page cache, so a session line written afterwards never references bytes
	 * that are not there.
	 */
	putPackedSync(data: Buffer): string | undefined {
		if (data.length > BLOB_PACK_MAX_RECORD_BYTES) return undefined;
		const hash = blobHash(data, undefined);
		let frame: Uint8Array | undefined;
		// A second attempt only follows a pack that `omp gc` removed under this writer.
		for (let attempt = 0; attempt < 2; attempt++) {
			const pack = this.#writablePack();
			const known = pack.refs.get(hash);
			if (!known) {
				frame ??= Bun.zstdCompressSync(data, { level: BLOB_PACK_ZSTD_LEVEL });
				if (frame.length > BLOB_PACK_MAX_FRAME_BYTES) return undefined;
			}
			// Reusing or appending runs under the pack's lock, which restores and `omp gc` take too. A
			// pack whose lock a restore holds, or that a restore recreated after this one was removed (its
			// sidecar shows it), is left for a new one.
			const lock = tryAcquireFileLock(pack.path);
			if (!lock || fs.existsSync(restoredExtentsPath(pack.path))) {
				lock?.release();
				this.#pack = undefined;
				continue;
			}
			let landed: boolean;
			try {
				if (known) {
					// A ref reused for a line written now must keep its pack past `omp gc`'s write grace,
					// as {@link putSync} refreshes a reused blob; a pack gone or cut short starts over.
					const stored = fs.statSync(pack.path, { throwIfNoEntry: false });
					if (stored && stored.size >= pack.size && touchReusedBlobSync(pack.path, stored.mtimeMs)) return known;
					this.#pack = undefined;
					continue;
				}
				landed = appendPackFrame(pack, frame!);
			} catch (err) {
				// A partial append leaves the size unknown: later records go to a new pack.
				this.#pack = undefined;
				throw err;
			} finally {
				lock.release();
			}
			if (!landed) {
				this.#pack = undefined;
				continue;
			}
			const ref = `${BLOB_PACK_PREFIX}${pack.name}:${pack.size}:${frame!.length}:${hash}`;
			pack.size += frame!.length;
			pack.refs.set(hash, ref);
			return ref;
		}
		throw new Error(`Blob pack in ${this.dir} was removed while writing`);
	}

	/**
	 * Bytes of a `blobpack:` record; null when the ref is malformed, its pack is gone or
	 * short, or the frame does not decompress to the recorded hash.
	 */
	getPackedSync(ref: string): Buffer | null {
		const parsed = parseBlobPackRef(ref);
		if (!parsed) return null;
		const frame = this.#readPackFrame(parsed);
		if (!frame) return null;
		const data = decodeBlobPackFrame(parsed, frame);
		if (!data) logger.warn("Blob pack record does not decode to its sha256", { ref });
		return data;
	}

	/**
	 * Whether another holder has the lock of a `blobpack:` ref's pack: an append, a restore, or `omp gc`
	 * moving the pack aside, so a record missing meanwhile may be back once the lock is free.
	 */
	isPackLockedSync(ref: string): boolean {
		const parsed = parseBlobPackRef(ref);
		return parsed !== null && isFileLockHeld(blobPackPath(this.dir, parsed.pack));
	}

	/** The stored (compressed) frame of a `blobpack:` record, for copying it elsewhere unchanged. */
	getPackFrameSync(ref: string): Buffer | null {
		const parsed = parseBlobPackRef(ref);
		return parsed ? this.#readPackFrame(parsed) : null;
	}

	/**
	 * Whether {@link restorePackFrameSync} may put `frame` back at its ref's offset: the local pack is
	 * missing, already holds `frame` there, or lacks the range. Inside a pack a writer filled, every
	 * byte belongs to some record, zero or not, so only an exact match passes. A pack that restores
	 * recreated lists its records in a sidecar, and a range overlapping none of them is a hole.
	 */
	canRestorePackFrameSync(ref: string, frame: Uint8Array): boolean {
		const parsed = parseBlobPackRef(ref);
		if (!parsed || frame.length !== parsed.length) return false;
		const file = blobPackPath(this.dir, parsed.pack);
		let fd: number;
		try {
			fd = fs.openSync(file, "r");
		} catch (err) {
			if (isEnoent(err)) return true;
			throw err;
		}
		let read: number;
		try {
			const header = Buffer.alloc(BLOB_PACK_MAGIC.length);
			const headerBytes = fs.readSync(fd, header, 0, header.length, 0);
			if (!header.subarray(0, headerBytes).equals(BLOB_PACK_MAGIC.subarray(0, headerBytes))) return false;
			const existing = Buffer.alloc(parsed.length);
			read = fs.readSync(fd, existing, 0, parsed.length, parsed.offset);
			if (existing.subarray(0, read).equals(frame.subarray(0, read))) return true;
		} finally {
			fs.closeSync(fd);
		}
		const end = parsed.offset + parsed.length;
		const restored = readRestoredExtents(file);
		return (
			restored?.extents.every(extent => extent.offset + extent.length <= parsed.offset || extent.offset >= end) ??
			false
		);
	}

	/**
	 * Put a frame copied from another machine back at its ref's offset, so the ref resolves here.
	 * The caller verified it with {@link decodeBlobPackFrame}. The check against the local pack
	 * ({@link canRestorePackFrameSync}) and the write run under the pack's file lock, which appending
	 * writers take too, so no other restore or append lands in between. A pack holding the same bytes
	 * there already only gets its mtime refreshed, as {@link putSync} refreshes a reused blob, so
	 * `omp gc` keeps it until the unpacked journal references it. A pack this creates records each
	 * restored range in its sidecar, so a later restore can fill the holes between them.
	 */
	restorePackFrameSync(ref: string, frame: Uint8Array): void {
		const parsed = parseBlobPackRef(ref);
		if (!parsed) throw new Error(`Invalid blob pack ref ${ref}`);
		const file = blobPackPath(this.dir, parsed.pack);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		withFileLockSync(
			file,
			() => {
				if (!this.canRestorePackFrameSync(ref, frame)) {
					throw new Error(`Blob pack frame for ${ref} is invalid or would overwrite other records`);
				}
				if (this.#readPackFrame(parsed)?.equals(frame)) {
					// A restore that stopped between its frame and its sidecar line is completed here.
					const restored = readRestoredExtents(file);
					if (restored && !restored.keys.has(`${parsed.offset} ${parsed.length}`)) {
						appendRestoredExtent(file, parsed);
					}
					const now = new Date();
					fs.utimesSync(file, now, now);
					return;
				}
				let fd: number;
				let created = true;
				try {
					fd = fs.openSync(file, "wx");
				} catch (err) {
					if (!isEexist(err)) throw err;
					fd = fs.openSync(file, "r+");
					created = false;
				}
				try {
					// A pack a stopped restore created but never headed holds no records yet: set it up as new.
					if (created || fs.fstatSync(fd).size < BLOB_PACK_MAGIC.length) {
						created = true;
						fs.writeFileSync(restoredExtentsPath(file), `# ${Snowflake.next()}\n`);
						fs.writeSync(fd, BLOB_PACK_MAGIC, 0, BLOB_PACK_MAGIC.length, 0);
					}
					for (let written = 0; written < frame.length;) {
						written += fs.writeSync(fd, frame, written, frame.length - written, parsed.offset + written);
					}
				} finally {
					fs.closeSync(fd);
				}
				if (created || fs.existsSync(restoredExtentsPath(file))) {
					appendRestoredExtent(file, parsed);
				}
			},
			PACK_LOCK_OPTIONS,
		);
	}

	#readPackFrame(parsed: BlobPackRef): Buffer | null {
		let fd: number;
		try {
			fd = fs.openSync(blobPackPath(this.dir, parsed.pack), "r");
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
		const frame = Buffer.allocUnsafe(parsed.length);
		try {
			return fs.readSync(fd, frame, 0, parsed.length, parsed.offset) === parsed.length ? frame : null;
		} finally {
			fs.closeSync(fd);
		}
	}

	/** The pack appends go to; a new one past the rotation size or after the last was lost. */
	#writablePack(): WritablePack {
		const current = this.#pack;
		if (current && current.size < BLOB_PACK_ROTATE_BYTES) return current;
		const name = Snowflake.next();
		const file = blobPackPath(this.dir, name);
		try {
			fs.writeFileSync(file, BLOB_PACK_MAGIC, { flag: "wx" });
		} catch (err) {
			if (!isEnoent(err)) throw err;
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, BLOB_PACK_MAGIC, { flag: "wx" });
		}
		const pack = { name, path: file, size: BLOB_PACK_MAGIC.length, refs: new Map<string, string>() };
		this.#pack = pack;
		return pack;
	}
}

/** A file whose whole content became an image, with the size and mtime it had when read. */
interface SourceFile {
	readonly path: string;
	readonly size: number;
	readonly mtimeMs: number;
}

/** Noted source files by the sha256 of their bytes (see {@link noteBlobSourceFile}). */
const sourceFiles = new Map<string, SourceFile>();
/** Source files are noted only once a terminal may read them ({@link terminalBlobFiles}). */
let notingSources = false;

/**
 * Remember that `bytes` are the whole of `file` as read, with `stat` taken before the read: a
 * terminal may load the image from it while it keeps that size and mtime.
 */
export function noteBlobSourceFile(
	bytes: Uint8Array,
	file: string,
	stat: { readonly size: number; readonly mtimeMs: number },
): void {
	if (!notingSources || stat.size !== bytes.byteLength) return;
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	sourceFiles.set(hash, { path: file, size: stat.size, mtimeMs: stat.mtimeMs });
}

/** `file`'s stats when it is a regular file; undefined when absent or not one. */
async function regularFile(file: string): Promise<fs.Stats | undefined> {
	try {
		const stat = await fsp.stat(file);
		return stat.isFile() ? stat : undefined;
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

/**
 * Image files for pi-tui terminals that read them from disk (kitty `t=f`), backed by `store`:
 * the stored blob, else a noted source file ({@link noteBlobSourceFile}) whose size and mtime
 * still match, else the bytes written to the store now. Paths are canonical.
 */
export function terminalBlobFiles(store: BlobStore): BlobFiles {
	notingSources = true;
	return {
		async file(id, bytes, mime) {
			if (!BLOB_HASH_RE.test(id)) return null;
			const blobPath = path.join(store.dir, id);
			if ((await regularFile(blobPath))?.size === bytes.byteLength) return fsp.realpath(blobPath);
			const source = sourceFiles.get(id);
			if (source) {
				const current = await regularFile(source.path);
				if (current?.size === source.size && current.mtimeMs === source.mtimeMs) return fsp.realpath(source.path);
				sourceFiles.delete(id);
			}
			const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			const stored = await store.put(data, { hash: id, extension: blobExtensionForImageMimeType(mime) });
			return fsp.realpath(stored.path);
		},
	};
}

/**
 * Extract the SHA-256 hash from a blob reference string.
 *
 * Returns null when the string is not a blob ref, or when the suffix is not a
 * canonical 64-char lowercase hex hash. Rejecting non-hash suffixes here is the
 * single choke point that keeps every resolution path confined to the blob dir:
 * `get`/`getSync` feed this value into `path.join(this.dir, hash)`, so an
 * unvalidated `../` suffix would otherwise escape the store and read arbitrary files.
 * The prefix and hash grammar come from `@oh-my-pi/pi-ai/utils/blob-ref`.
 */
export function parseBlobRef(data: string): string | null {
	if (!isBlobRef(data)) return null;
	const hash = parseCanonicalBlobRef(data);
	if (!hash) {
		logger.warn("Rejected malformed blob reference", { suffix: data.slice(BLOB_PREFIX.length) });
		return null;
	}
	return hash;
}

const AUDIO_EXTENSION_BY_MIME: Record<string, string> = {
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/wav": "wav",
	"audio/wave": "wav",
	"audio/x-wav": "wav",
	"audio/mp4": "m4a",
	"audio/m4a": "m4a",
	"audio/x-m4a": "m4a",
	"audio/ogg": "ogg",
	"audio/webm": "webm",
	"audio/pcm": "pcm",
};

/** Resolve a safe display-file extension from an audio MIME type. */
export function blobExtensionForAudioMimeType(mimeType: string | undefined): string | undefined {
	if (!mimeType) return undefined;
	const lower = mimeType.toLowerCase().split(";")[0]?.trim();
	if (!lower) return undefined;
	return AUDIO_EXTENSION_BY_MIME[lower];
}

/** Identify provider transport image data URLs so persistence can externalize and restore them losslessly. */
export function isImageDataUrl(data: string): boolean {
	return data.startsWith("data:image/") && data.includes(";base64,");
}

/** Identify provider transport audio data URLs so persistence can externalize and restore them losslessly. */
export function isAudioDataUrl(data: string): boolean {
	return data.startsWith("data:audio/") && data.includes(";base64,");
}

/**
 * Externalize a provider image data URL to the blob store, returning a blob reference.
 * The full data URL string is preserved so transport-native history can be reconstructed on resume.
 */
export function externalizeImageDataUrlSync(blobStore: BlobStore, dataUrl: string): string {
	if (isBlobRef(dataUrl)) return dataUrl;
	return blobStore.putSync(Buffer.from(dataUrl, "utf8")).ref;
}

/**
 * Externalize an image's base64 data to the blob store, returning a blob reference.
 * If the data is already a blob reference, returns it unchanged.
 */
export function externalizeImageDataSync(blobStore: BlobStore, base64Data: string, mimeType?: string): string {
	if (isBlobRef(base64Data)) return base64Data;
	return blobStore.putSync(Buffer.from(base64Data, "base64"), {
		extension: blobExtensionForImageMimeType(mimeType) ?? blobExtensionForAudioMimeType(mimeType),
	}).ref;
}

/**
 * Resolve an externalized provider image data URL back to its original string.
 * If the data is not a blob reference, returns it unchanged.
 * If the blob is missing, logs a warning and returns the reference as-is.
 */
export async function resolveImageDataUrl(blobStore: BlobStore, data: string): Promise<string> {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = await blobStore.get(hash);
	if (!buffer) {
		logger.warn("Blob not found for persisted image data URL", { hash });
		return data;
	}
	return buffer.toString("utf8");
}

/** Synchronous variant of {@link resolveImageDataUrl}. */
export function resolveImageDataUrlSync(blobStore: BlobStore, data: string): string {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = blobStore.getSync(hash);
	if (!buffer) {
		logger.warn("Blob not found for persisted image data URL", { hash });
		return data;
	}
	return buffer.toString("utf8");
}

/**
 * Resolve a blob reference back to base64 data.
 * If the data is not a blob reference, returns it unchanged.
 * If the blob is missing, logs a warning and returns a placeholder.
 */
export async function resolveImageData(blobStore: BlobStore, data: string): Promise<string> {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = await blobStore.get(hash);
	if (!buffer) {
		logger.warn("Blob not found for image reference", { hash });
		return data; // Return the ref as-is; downstream will see invalid base64 but won't crash
	}
	return buffer.toString("base64");
}

/** Synchronous variant of {@link resolveImageData}. */
export function resolveImageDataSync(blobStore: BlobStore, data: string): string {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = blobStore.getSync(hash);
	if (!buffer) {
		logger.warn("Blob not found for image reference", { hash });
		return data;
	}
	return buffer.toString("base64");
}

/**
 * Price a persisted frame payload without reading it, then read it only if the
 * snapcompact frame budget keeps it. Missing blobs are dropped instead of sent
 * to a provider as storage references.
 */
export function lazyImageDataSync(blobStore: BlobStore, data: string): LazyFrameData | undefined {
	const hash = parseBlobRef(data);
	if (!hash) return isBlobRef(data) ? undefined : { bytes: data.length, read: () => data };
	const size = blobStore.sizeSync(hash);
	if (size === null) {
		logger.warn("Blob not found for image reference", { hash });
		return undefined;
	}
	return { bytes: Math.ceil(size / 3) * 4, read: () => resolveImageDataSync(blobStore, data) };
}
