/**
 * Compression helpers delegating to Bun on Bun, lazy node:zlib on Node, and throwing clean errors in browsers.
 * No static `bun*` or `node:*` imports are used so browsers and Node can bundle this module.
 */
import { getRawBun, isBrowser, loadBuiltinSync, UnsupportedRuntimeError } from "./detect";

/** Binary or text input accepted by compression helpers. */
export type CompressionInput = string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer;

/** Options forwarded to the underlying zlib/Bun compressor. */
export interface CompressionOptions {
	/** Compression level where supported. */
	level?: number;
	/** Additional runtime-specific options. */
	[key: string]: unknown;
}

interface ZlibLike {
	gzipSync(data: Uint8Array, options?: CompressionOptions): Uint8Array;
	gunzipSync(data: Uint8Array, options?: CompressionOptions): Uint8Array;
	deflateSync(data: Uint8Array, options?: CompressionOptions): Uint8Array;
	inflateSync(data: Uint8Array, options?: CompressionOptions): Uint8Array;
	zstdCompressSync?(data: Uint8Array, options?: CompressionOptions): Uint8Array;
	zstdDecompressSync?(data: Uint8Array, options?: CompressionOptions): Uint8Array;
	zstdCompress?(
		data: Uint8Array,
		options: CompressionOptions,
		callback: (error: Error | null, result?: Uint8Array) => void,
	): void;
	zstdDecompress?(
		data: Uint8Array,
		options: CompressionOptions,
		callback: (error: Error | null, result?: Uint8Array) => void,
	): void;
}

const textEncoder = new TextEncoder();

function toCompressionBytes(data: CompressionInput): Uint8Array {
	if (typeof data === "string") return textEncoder.encode(data);
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return new Uint8Array(data);
}

function toResultBytes(result: unknown): Uint8Array {
	if (result instanceof Uint8Array) return result;
	if (result instanceof ArrayBuffer) return new Uint8Array(result);
	throw new TypeError("Compression helper returned an unexpected value");
}

function withZlib<Result>(feature: string, fn: (zlib: ZlibLike) => Result): Result {
	if (isBrowser) throw new UnsupportedRuntimeError(`Compression.${feature}`);
	const zlib = loadBuiltinSync<ZlibLike>("node:zlib");
	return fn(zlib);
}

function runBunSync(feature: string, data: CompressionInput, options?: CompressionOptions): unknown {
	const raw = getRawBun();
	const fn: unknown = raw?.[feature];
	if (typeof fn === "function") {
		return (fn as (data: CompressionInput, options?: CompressionOptions) => unknown).call(raw, data, options);
	}
	return undefined;
}

function runBunAsync(
	feature: string,
	data: CompressionInput,
	options?: CompressionOptions,
): Promise<unknown> | undefined {
	const raw = getRawBun();
	const fn: unknown = raw?.[feature];
	if (typeof fn === "function") {
		return Promise.resolve(
			(fn as (data: CompressionInput, options?: CompressionOptions) => unknown).call(raw, data, options),
		);
	}
	return undefined;
}

/** Compress data with gzip synchronously. */
export function gzipSync(data: CompressionInput, options?: CompressionOptions): Uint8Array {
	const result = runBunSync("gzipSync", data, options);
	if (result !== undefined) return toResultBytes(result);
	return withZlib("gzipSync", zlib => toResultBytes(zlib.gzipSync(toCompressionBytes(data), options)));
}

/** Decompress gzip data synchronously. */
export function gunzipSync(data: CompressionInput, options?: CompressionOptions): Uint8Array {
	const result = runBunSync("gunzipSync", data, options);
	if (result !== undefined) return toResultBytes(result);
	return withZlib("gunzipSync", zlib => toResultBytes(zlib.gunzipSync(toCompressionBytes(data), options)));
}

/** Compress data with deflate synchronously. */
export function deflateSync(data: CompressionInput, options?: CompressionOptions): Uint8Array {
	const result = runBunSync("deflateSync", data, options);
	if (result !== undefined) return toResultBytes(result);
	return withZlib("deflateSync", zlib => toResultBytes(zlib.deflateSync(toCompressionBytes(data), options)));
}

/** Decompress deflate data synchronously. */
export function inflateSync(data: CompressionInput, options?: CompressionOptions): Uint8Array {
	const result = runBunSync("inflateSync", data, options);
	if (result !== undefined) return toResultBytes(result);
	return withZlib("inflateSync", zlib => toResultBytes(zlib.inflateSync(toCompressionBytes(data), options)));
}

/** Compress data with Zstandard asynchronously. */
export async function zstdCompress(data: CompressionInput, options?: CompressionOptions): Promise<Uint8Array> {
	const pending = runBunAsync("zstdCompress", data, options);
	if (pending) return toResultBytes(await pending);
	return withZlib("zstdCompress", zlib => {
		const bytes = toCompressionBytes(data);
		if (typeof zlib.zstdCompress === "function") {
			const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
			zlib.zstdCompress(bytes, options ?? {}, (error, result) => {
				if (error) reject(error);
				else resolve(toResultBytes(result));
			});
			return promise;
		}
		if (typeof zlib.zstdCompressSync === "function")
			return Promise.resolve(toResultBytes(zlib.zstdCompressSync(bytes, options)));
		throw new UnsupportedRuntimeError("Compression.zstdCompress");
	});
}

/** Decompress Zstandard data asynchronously. */
export async function zstdDecompress(data: CompressionInput, options?: CompressionOptions): Promise<Uint8Array> {
	const pending = runBunAsync("zstdDecompress", data, options);
	if (pending) return toResultBytes(await pending);
	return withZlib("zstdDecompress", zlib => {
		const bytes = toCompressionBytes(data);
		if (typeof zlib.zstdDecompress === "function") {
			const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
			zlib.zstdDecompress(bytes, options ?? {}, (error, result) => {
				if (error) reject(error);
				else resolve(toResultBytes(result));
			});
			return promise;
		}
		if (typeof zlib.zstdDecompressSync === "function")
			return Promise.resolve(toResultBytes(zlib.zstdDecompressSync(bytes, options)));
		throw new UnsupportedRuntimeError("Compression.zstdDecompress");
	});
}

/** Compress data with Zstandard synchronously. */
export function zstdCompressSync(data: CompressionInput, options?: CompressionOptions): Uint8Array {
	const result = runBunSync("zstdCompressSync", data, options);
	if (result !== undefined) return toResultBytes(result);
	return withZlib("zstdCompressSync", zlib => {
		if (typeof zlib.zstdCompressSync === "function")
			return toResultBytes(zlib.zstdCompressSync(toCompressionBytes(data), options));
		throw new UnsupportedRuntimeError("Compression.zstdCompressSync");
	});
}

/** Decompress Zstandard data synchronously. */
export function zstdDecompressSync(data: CompressionInput, options?: CompressionOptions): Uint8Array {
	const result = runBunSync("zstdDecompressSync", data, options);
	if (result !== undefined) return toResultBytes(result);
	return withZlib("zstdDecompressSync", zlib => {
		if (typeof zlib.zstdDecompressSync === "function")
			return toResultBytes(zlib.zstdDecompressSync(toCompressionBytes(data), options));
		throw new UnsupportedRuntimeError("Compression.zstdDecompressSync");
	});
}
