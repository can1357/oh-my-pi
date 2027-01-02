import * as fs from "node:fs/promises";
import { readBoundedBody } from "@oh-my-pi/pi-utils";
import { MAX_IMAGE_INPUT_BYTES } from "./image-input";

const MAX_BYTES = MAX_IMAGE_INPUT_BYTES;
const MAX_MIB = MAX_BYTES / (1024 * 1024);

function imageTooLarge(): Error {
	return new Error(`Image exceeds the ${MAX_MIB} MiB display limit`);
}

function checkImageFile(stat: { isFile(): boolean; size: number }): void {
	if (!stat.isFile()) throw new Error("Image source is not a regular file");
	if (stat.size > MAX_BYTES) throw imageTooLarge();
}

/** Decode a data URL without allocating a payload over the display limit. */
export function decodeBoundedImageDataUrl(src: string): { bytes: Uint8Array; mime?: string } | undefined {
	const data = /^data:([^,]*),(.*)$/is.exec(src);
	if (!data) return undefined;
	const header = data[1]!;
	const encoded = data[2]!;
	const base64 = /;\s*base64\s*$/i.exec(header);
	const mime = (base64 ? header.slice(0, base64.index) : header).trim() || undefined;
	if (base64) {
		if (Buffer.byteLength(encoded, "base64") > MAX_BYTES) throw imageTooLarge();
		return { bytes: Buffer.from(encoded, "base64"), mime };
	}
	let decodedBytes = 0;
	for (let i = 0; i < encoded.length; i++) {
		if (encoded[i] === "%" && i + 2 < encoded.length) i += 2;
		if (++decodedBytes > MAX_BYTES) throw imageTooLarge();
	}
	const bytes = Buffer.from(decodeURIComponent(encoded));
	if (bytes.byteLength > MAX_BYTES) throw imageTooLarge();
	return { bytes, mime };
}

/** Read a regular local image, rejecting special files and reading at most one byte past the limit. */
export async function readBoundedImageFile(file: string, signal?: AbortSignal): Promise<Uint8Array> {
	// Stat before opening so a FIFO cannot block the open waiting for a writer.
	checkImageFile(await fs.stat(file));
	signal?.throwIfAborted();
	const handle = await fs.open(file, "r");
	try {
		// Check the opened file too, so replacing the path after the first stat cannot bypass either check.
		const stat = await handle.stat();
		checkImageFile(stat);
		let buffer = Buffer.allocUnsafe(Math.min(MAX_BYTES + 1, stat.size + 1));
		let size = 0;
		while (size <= MAX_BYTES) {
			signal?.throwIfAborted();
			if (size === buffer.length) {
				const grown = Buffer.allocUnsafe(Math.min(MAX_BYTES + 1, Math.max(size + 1, buffer.length * 2)));
				grown.set(buffer.subarray(0, size));
				buffer = grown;
			}
			const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
			if (bytesRead === 0) break;
			size += bytesRead;
		}
		signal?.throwIfAborted();
		if (size > MAX_BYTES) throw imageTooLarge();
		return buffer.subarray(0, size);
	} finally {
		await handle.close();
	}
}

/** Read an HTTP image with a declared-size pre-check and a streaming byte cap. */
export async function readBoundedImageResponse(response: Response, signal?: AbortSignal): Promise<Uint8Array> {
	if (signal?.aborted) {
		void response.body?.cancel().catch(() => {});
		signal.throwIfAborted();
	}
	const contentLength = response.headers.get("content-length");
	if (contentLength !== null && Number(contentLength) > MAX_BYTES) {
		void response.body?.cancel().catch(() => {});
		throw imageTooLarge();
	}
	const body = await readBoundedBody(response, MAX_BYTES, { signal });
	if (body?.truncated) throw imageTooLarge();
	return body?.bytes ?? new Uint8Array();
}
