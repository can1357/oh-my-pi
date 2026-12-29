/** Whether a byte view can be passed directly to APIs that exclude shared memory. */
export function isArrayBufferBacked(bytes: Uint8Array | undefined): bytes is Uint8Array<ArrayBuffer> {
	return bytes?.buffer instanceof ArrayBuffer;
}

/** Preserve an ordinary byte view, including its offset; copy only when its backing store is shared. */
export function asUnsharedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return isArrayBufferBacked(bytes) ? bytes : new Uint8Array(bytes);
}

/**
 * Narrow `bytes` to a view over its own whole `ArrayBuffer`, which is what
 * `crypto.subtle.{digest,sign,importKey,encrypt,decrypt}` require under the
 * strict TS DOM typings. Returns `bytes` itself when it already is one,
 * otherwise a copy.
 */
export function asStrictBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	if (isArrayBufferBacked(bytes) && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
		return bytes;
	return new Uint8Array(bytes);
}
