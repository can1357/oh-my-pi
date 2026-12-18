/**
 * Content-addressed blobs (image bytes) shared by both backends.
 *
 * A program registers bytes once and puts the returned id (the sha256 hex of
 * the bytes, as Tern names blobs) in an `image` node's `blob` prop or an
 * editor decoration. The native backend uploads each blob a terminal does not
 * hold before or alongside the frame that first references it; the terminal
 * backend reads the bytes back by id. Bytes stay until {@link releaseBlob}.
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

/** Files holding blob bytes, for terminals that read images from disk. */
export interface BlobFiles {
	/**
	 * The canonical path (no symlinks) of a regular file holding exactly `bytes`, whose content
	 * address ({@link blobId}) is `id`: an existing one, or one written now. Null when none can be had.
	 */
	file(id: string, bytes: Uint8Array, mime: string): Promise<string | null>;
}

const registry = new Map<string, BlobEntry>();
let files: BlobFiles | null = null;

/** The content address of `bytes`: their sha256, hex. */
export function blobId(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Register `bytes` and return their content address. Registering the same bytes again is a no-op. */
export function registerBlob(bytes: Uint8Array, mime: string): string {
	const id = blobId(bytes);
	if (!registry.has(id)) registry.set(id, { bytes, mime });
	return id;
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
	return registry.get(id);
}

/** Forget the bytes of `id` (a terminal that loses the blob can no longer get it back). */
export function releaseBlob(id: string): void {
	registry.delete(id);
}
