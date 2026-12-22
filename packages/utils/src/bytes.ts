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

/** Keep a head or tail of at most `maxBytes` UTF-8 bytes without cutting a code point. */
export function truncateUtf8Bytes(
	data: string | Uint8Array,
	maxBytes: number,
	mode: "head" | "tail",
): { text: string; bytes: number } {
	if (maxBytes <= 0) return { text: "", bytes: 0 };

	let buf: Buffer;
	if (typeof data === "string") {
		// A UTF-16 code unit costs at least one UTF-8 byte. Encode only the window that could fit.
		const window = mode === "head" ? data.slice(0, maxBytes) : data.slice(-maxBytes);
		const bytes = Buffer.byteLength(window);
		if (bytes <= maxBytes) return { text: window, bytes };
		buf = Buffer.from(window);
	} else {
		buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	}

	let start = 0;
	let end = buf.length;
	if (end > maxBytes) {
		if (mode === "head") {
			end = maxBytes;
			while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
		} else {
			start = end - maxBytes;
			while (start < end && (buf[start]! & 0xc0) === 0x80) start++;
		}
	}
	return { text: buf.toString("utf8", start, end), bytes: end - start };
}
