/**
 * Content-addressed blobs (image bytes) shared by both backends.
 *
 * A program registers bytes once and puts the returned id (the sha256 hex of
 * the bytes, as Tern names blobs) in an `image` node's `blob` prop or an
 * editor decoration. The native backend uploads each blob a terminal does not
 * hold before or alongside the frame that first references it; the terminal
 * backend reads the bytes back by id.
 *
 * Every {@link registerBlob} call holds one reference to its bytes and every
 * {@link releaseBlob} call drops one: held bytes stay until the last holder
 * releases them, so neither another holder nor cache trimming can pull them
 * from under an open view. {@link cacheBlob} stores evictable spare copies
 * that hold no reference: once the registry holds more than
 * {@link MAX_BLOB_BYTES}, it forgets the least recently used unheld copies.
 * A view whose cached blob is gone draws its label, or caches the bytes again.
 *
 * A host that keeps blobs on disk installs {@link BlobFiles} ({@link setBlobFiles}):
 * a terminal that reads images from files (kitty `t=f`) is then sent paths
 * instead of the bytes.
 */

/** A registered blob. */
export interface BlobEntry {
	readonly bytes: Uint8Array;
	readonly mime: string;
}

/** A registered blob, the holders that pin it, and whether an unheld cache entry keeps it. */
interface BlobRecord extends BlobEntry {
	refs: number;
	cached: boolean;
}

/** Most bytes the registry holds before it forgets the least recently used unheld blobs. */
const MAX_BLOB_BYTES = 256 * 1024 * 1024;

/** Files holding blob bytes, for terminals that read images from disk. */
export interface BlobFiles {
	/**
	 * The canonical path (no symlinks) of a regular file holding exactly `bytes`, whose content
	 * address ({@link blobId}) is `id`: an existing one, or one written now. Null when none can be had.
	 */
	file(id: string, bytes: Uint8Array, mime: string): Promise<string | null>;
}

/** Registered blobs in use order: the least recently registered or read first. */
const registry = new Map<string, BlobRecord>();
let registryBytes = 0;
let files: BlobFiles | null = null;

/** The content address of `bytes`: their sha256, hex. */
export function blobId(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/**
 * Register `bytes` and return their content address. Registering the same bytes again holds one more
 * reference to them, which one {@link releaseBlob} call drops. Held blobs are never evicted.
 */
export function registerBlob(bytes: Uint8Array, mime: string): string {
	const id = blobId(bytes);
	const held = registry.get(id);
	if (held) {
		held.refs++;
		// Re-inserted: the most recently used blob goes last.
		registry.delete(id);
		registry.set(id, held);
	} else {
		registry.set(id, { bytes, mime, refs: 1, cached: false });
		registryBytes += bytes.byteLength;
		trim(id);
	}
	return id;
}

/**
 * Hold one more reference to an already registered blob `id`, returning `false` when it is absent.
 * One {@link releaseBlob} call drops it. Held blobs are never evicted.
 */
export function retainBlob(id: string): boolean {
	const entry = registry.get(id);
	if (!entry) return false;
	entry.refs++;
	// Re-inserted: the most recently used blob goes last.
	registry.delete(id);
	registry.set(id, entry);
	return true;
}

/**
 * Mark an already registered blob `id` as an evictable cache entry and move it to the most recently
 * used position, returning `false` when it is absent. Unlike {@link retainBlob}, this holds no
 * reference: it may be evicted once the registry exceeds {@link MAX_BLOB_BYTES}, and callers must
 * not call {@link releaseBlob} for it.
 */
export function markBlobCached(id: string): boolean {
	const entry = registry.get(id);
	if (!entry) return false;
	entry.cached = true;
	// Re-inserted: the most recently used blob goes last.
	registry.delete(id);
	registry.set(id, entry);
	return true;
}

/**
 * Cache `bytes` as an evictable blob and return their content address. Unlike {@link registerBlob},
 * this holds no reference: it may be evicted once the registry exceeds {@link MAX_BLOB_BYTES}, and
 * callers must not call {@link releaseBlob} for it.
 */
export function cacheBlob(bytes: Uint8Array, mime: string): string {
	const id = blobId(bytes);
	const held = registry.get(id);
	if (held) {
		held.cached = true;
		// Re-inserted: the most recently used blob goes last.
		registry.delete(id);
		registry.set(id, held);
	} else {
		registry.set(id, { bytes, mime, refs: 0, cached: true });
		registryBytes += bytes.byteLength;
		trim(id);
	}
	return id;
}

/** Forget the least recently used unheld blobs, `keep` excepted, until the registry fits {@link MAX_BLOB_BYTES}. */
function trim(keep?: string): void {
	if (registryBytes <= MAX_BLOB_BYTES) return;
	for (const [id, entry] of registry) {
		if (registryBytes <= MAX_BLOB_BYTES) break;
		if (id === keep || entry.refs > 0) continue;
		registry.delete(id);
		registryBytes -= entry.bytes.byteLength;
	}
}

/** Install (or with null remove) where blob bytes live as files. */
export function setBlobFiles(next: BlobFiles | null): void {
	files = next;
}

/** The installed {@link BlobFiles}, if any. */
export function blobFiles(): BlobFiles | null {
	return files;
}

/** The bytes registered under `id`, if any. */
export function getBlob(id: string): BlobEntry | undefined {
	const entry = registry.get(id);
	if (!entry) return undefined;
	// Re-inserted: a blob someone reads is the last one `trim` forgets.
	registry.delete(id);
	registry.set(id, entry);
	return entry;
}

/**
 * Drop one reference to `id`; its bytes are forgotten once none is left and no unheld cache entry
 * keeps them (a terminal that loses the blob can no longer get it back). Nothing to drop for a blob
 * that is not registered or holds no reference.
 */
export function releaseBlob(id: string): void {
	const entry = registry.get(id);
	if (!entry || entry.refs <= 0) return;
	entry.refs--;
	if (entry.refs > 0) return;
	if (entry.cached) {
		trim();
		return;
	}
	registry.delete(id);
	registryBytes -= entry.bytes.byteLength;
}
