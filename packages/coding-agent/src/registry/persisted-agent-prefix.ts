import { readSessionTextFrom, type SessionStorage } from "../session/session-storage";

/** Feed one record at a time so the parser cannot run ahead of the visitor. */
export async function* metadataPrefixChunks(
	storage: SessionStorage,
	sessionFile: string,
	maxBytes: number,
): AsyncGenerator<Uint8Array> {
	const [prefix] = await storage.readTextSlices(sessionFile, maxBytes, 0);
	const encoder = new TextEncoder();
	let start = 0;
	for (let end = prefix.indexOf("\n"); end !== -1; end = prefix.indexOf("\n", start)) {
		yield encoder.encode(prefix.slice(start, end + 1));
		start = end + 1;
	}
}

/**
 * A {@link metadataWindowChunks} read met a transcript whose size changed
 * since its first window, so the records it read and the rest would mix two
 * bodies. Reading it again from its start sees one.
 */
export class MetadataWindowConflictError extends Error {
	readonly sessionFile: string;

	constructor(sessionFile: string) {
		super(`Session file ${JSON.stringify(sessionFile)} changed while its roster metadata was read; read it again.`);
		this.name = "MetadataWindowConflictError";
		this.sessionFile = sessionFile;
	}
}

/**
 * The transcript's lines from its start, one record at a time as
 * {@link metadataPrefixChunks} feeds them. Each read starts where the last one
 * ended, so each byte is read once: a read that ends inside a line keeps the
 * line's start, and the next read takes twice as many bytes, so a line longer
 * than `windowBytes` costs reads logarithmic in its length; a read that ends
 * inside a character leaves it to the next read. No read holds more than its
 * window besides the start of the line it continues, where `readText` holds
 * the whole transcript. A size that changes between two reads is a rewrite:
 * the read fails with {@link MetadataWindowConflictError}, and the caller
 * reads again.
 */
export async function* metadataWindowChunks(
	storage: SessionStorage,
	sessionFile: string,
	windowBytes: number,
): AsyncGenerator<Uint8Array> {
	const encoder = new TextEncoder();
	let firstSize: number | undefined;
	let offset = 0;
	let window = windowBytes;
	// The start of a line no read has ended yet.
	let pending = "";
	for (;;) {
		const { text, size } = await readSessionTextFrom(storage, sessionFile, offset, window);
		if (firstSize !== undefined && size !== firstSize) throw new MetadataWindowConflictError(sessionFile);
		firstSize = size;
		// A read short of the end may stop inside a character, which decodes as U+FFFD: read it again next.
		const read = offset + window < size && text.endsWith("\uFFFD") ? text.slice(0, -1) : text;
		offset += Buffer.byteLength(read);
		const end = read.lastIndexOf("\n") + 1;
		if (end === 0) {
			pending += read;
			// A last line with no newline, which only a torn write leaves, is dropped.
			if (offset >= size) return;
			window *= 2;
			continue;
		}
		let start = 0;
		for (let newline = read.indexOf("\n"); start < end; newline = read.indexOf("\n", start)) {
			yield encoder.encode(pending + read.slice(start, newline + 1));
			pending = "";
			start = newline + 1;
		}
		pending = read.slice(end);
		if (offset >= size) return;
		window = windowBytes;
	}
}
