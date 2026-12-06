import * as fs from "node:fs";
import { fetchWithRetry, isRetryableStatus, ptree } from "@oh-my-pi/pi-utils";

const TOOL_DOWNLOAD_TIMEOUT_MS = 120_000;

type BodyReadResult = Bun.ReadableStreamDefaultReadResult<Uint8Array>;
type BodyReader = {
	read(): Promise<BodyReadResult>;
	cancel(reason?: unknown): Promise<void>;
};

function isAbortLikeError(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function abortReason(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

async function readBodyChunk(reader: BodyReader, signal: AbortSignal | undefined): Promise<BodyReadResult> {
	if (!signal) return await reader.read();
	if (signal.aborted) throw abortReason(signal);

	const abort = Promise.withResolvers<BodyReadResult>();
	const onAbort = () => abort.reject(abortReason(signal));
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([reader.read(), abort.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

async function writeResponseBody(
	dest: string,
	body: NonNullable<Response["body"]>,
	signal: AbortSignal | undefined,
	onChunk: ((bytes: number) => void) | undefined,
): Promise<void> {
	const reader = body.getReader();
	const sink = Bun.file(dest).writer();
	let completed = false;

	try {
		while (true) {
			const { done, value } = await readBodyChunk(reader, signal);
			if (done) break;
			if (value) {
				await sink.write(value);
				onChunk?.(value.byteLength);
			}
		}
		await sink.end();
		completed = true;
	} finally {
		if (!completed) {
			await reader.cancel().catch(() => {});
			await Promise.resolve(sink.end()).catch(() => {});
			await fs.promises.rm(dest, { force: true }).catch(() => {});
		}
	}
}

/** Thrown by {@link downloadFile} when the payload exceeds `maxBytes`; the partial file is already removed. */
export class DownloadTooLargeError extends Error {}

/**
 * Thrown by a {@link DownloadFileOptions.fetch} implementation that refuses a request before sending it (a URL or
 * redirect outside what the caller allows). {@link downloadFile} never retries it: the same request is refused again.
 */
export class DownloadRefusedError extends Error {}

/** Options for {@link downloadFile}. */
export interface DownloadFileOptions {
	signal?: AbortSignal;
	/** Bound on the whole transfer (default 2 minutes; raise it for large model weights). */
	timeoutMs?: number;
	/** Bytes written so far and the `Content-Length` total (undefined when the server omits it). */
	onProgress?: (loaded: number, total: number | undefined) => void;
	/** Refuse payloads larger than this, before the body when `Content-Length` announces it, else mid-stream. */
	maxBytes?: number;
	/** Request implementation; defaults to the global `fetch`. */
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

/** The most of a retryable error body a capped download keeps for the retry hint (`Retry-After`, error text). */
const RETRY_BODY_MAX_BYTES = 64 * 1024;

/** At most `limit` bytes from the start of `body`; the rest is cancelled unread. */
export async function readPrefix(body: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (size < limit) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value.subarray(0, limit - size));
			size += Math.min(value.byteLength, limit - size);
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	return Buffer.concat(chunks);
}

/**
 * Download a tool asset without handing the streaming Response to Bun.write.
 * Transient failures (5xx, 408, 429, network errors) are retried within `timeoutMs`; a {@link DownloadRefusedError}
 * from the `fetch` implementation fails at once.
 */
export async function downloadFile(url: string, dest: string, options: DownloadFileOptions = {}): Promise<void> {
	const { signal, timeoutMs = TOOL_DOWNLOAD_TIMEOUT_MS, onProgress, maxBytes, fetch = globalThis.fetch } = options;
	const downloadSignal = ptree.combineSignals(signal, timeoutMs);
	// `fetchWithRetry` reads a retryable response's whole body for its retry hint; under a size cap that body is cut
	// to `RETRY_BODY_MAX_BYTES` first, so a huge 5xx or 429 page cannot outgrow the cap in memory.
	const fetchBounded: typeof fetch =
		maxBytes === undefined
			? fetch
			: async (input, init) => {
					const response = await fetch(input, init);
					if (!isRetryableStatus(response.status) || !response.body) return response;
					return new Response(await readPrefix(response.body, RETRY_BODY_MAX_BYTES), {
						status: response.status,
						statusText: response.statusText,
						headers: response.headers,
					});
				};
	let response: Response;
	try {
		response = await fetchWithRetry(url, {
			signal: downloadSignal,
			maxAttempts: 4,
			maxDelayMs: 8_000,
			fetch: fetchBounded,
			shouldRetryError: error => !(error instanceof DownloadRefusedError),
		});
		if (!response.ok) {
			throw new Error(`Failed to download: ${response.status}`);
		} else if (!response.body) {
			throw new Error("No response body");
		}
		const length = Number(response.headers.get("content-length"));
		const total = Number.isFinite(length) && length > 0 ? length : undefined;
		const tooLarge = () => new DownloadTooLargeError(`Download exceeds ${maxBytes} bytes: ${url}`);
		if (maxBytes !== undefined && total !== undefined && total > maxBytes) {
			await response.body.cancel().catch(() => {});
			throw tooLarge();
		}
		let loaded = 0;
		await writeResponseBody(
			dest,
			response.body,
			downloadSignal,
			onProgress || maxBytes !== undefined
				? bytes => {
						loaded += bytes;
						if (maxBytes !== undefined && loaded > maxBytes) throw tooLarge();
						onProgress?.(loaded, total);
					}
				: undefined,
		);
	} catch (err) {
		if (isAbortLikeError(err) || downloadSignal?.aborted) {
			throw new Error(`Download timed out: ${url}`);
		}
		throw err;
	}
}
