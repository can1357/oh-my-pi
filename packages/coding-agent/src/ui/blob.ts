import { cacheBlob, markBlobCached, registerBlob, releaseBlob, retainBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { getOwner, onCleanup } from "@oh-my-pi/pi-tui/reactive";

/** How a caller uses a blob: as an evictable cache entry, or held for its reactive owner. */
export type BlobUse = "cache" | "hold";

/**
 * Resolve a blob from its known content id, reading `bytes` only when the registry no longer has it.
 * A held blob is released when the current owner reruns or is disposed; outside an owner, holding
 * falls back to an evictable cache entry.
 */
export function resolveBlob(id: string | undefined, bytes: () => Uint8Array, mime: string, use: BlobUse): string {
	if (use === "hold" && getOwner()) {
		const held = id !== undefined && retainBlob(id) ? id : registerBlob(bytes(), mime);
		onCleanup(() => releaseBlob(held));
		return held;
	}
	if (id !== undefined && markBlobCached(id)) return id;
	return cacheBlob(bytes(), mime);
}
