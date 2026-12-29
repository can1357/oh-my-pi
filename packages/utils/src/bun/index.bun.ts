/**
 * Bun-target thin passthrough for `@oh-my-pi/pi-utils/bun`.
 * Selected via the `"bun"` export condition so actual Bun clients package zero pure-JS fallback code.
 */
import { ffi, setRegisteredSqliteAdapter, sqlite } from "./builtin";
import type { BrowserFileSystemAdapter, BrowserSqliteAdapter, BunPolyfillOptions } from "./types";

export type * from "./types";

/** Always `true` in the Bun-target build. */
export const isBun = true;
/** Always `false` in the Bun-target build. */
export const isBrowser = false;
/** Always `false` in the Bun-target build. */
export const isNode = false;

/** Error raised when a host-only feature is requested on an unsupported runtime. */
export class UnsupportedRuntimeError extends Error {
	readonly feature: string;

	constructor(feature: string, reason?: string) {
		super(reason ?? `"${feature}" is unavailable in this runtime.`);
		this.name = "UnsupportedRuntimeError";
		this.feature = feature;
	}
}

/** No-op on Bun: `globalThis.Bun` is already natively provided. */
export function installBunPolyfill(options?: BunPolyfillOptions): boolean {
	if (options?.sqlite !== undefined) setRegisteredSqliteAdapter(options.sqlite);
	return false;
}

/** Register an injectable SQLite adapter (or `null` to clear); returns the previous adapter. */
export function registerSqlite(adapter: BrowserSqliteAdapter | null): BrowserSqliteAdapter | null {
	return setRegisteredSqliteAdapter(adapter);
}

/** No-op on Bun: native `Bun.file`/`Bun.write` are used directly. */
export function registerFileSystem(_adapter: BrowserFileSystemAdapter | null): BrowserFileSystemAdapter | null {
	return null;
}

function loadBuiltin<T>(specifier: string): T {
	const proc: unknown = Reflect.get(globalThis, "process");
	const getBuiltin: unknown =
		proc !== null && typeof proc === "object" ? Reflect.get(proc, "getBuiltinModule") : undefined;
	if (typeof getBuiltin === "function") {
		const mod = (getBuiltin as (id: string) => unknown).call(proc, specifier);
		if (mod !== undefined) return mod as T;
	}
	throw new UnsupportedRuntimeError(specifier);
}

/** Synchronously load a Bun/Node builtin module. */
export function loadBuiltinSync<T>(specifier: string): T {
	return loadBuiltin<T>(specifier);
}

/** Return the raw Bun runtime global. */
export function getRawBun(): typeof Bun {
	return Bun;
}

/** Return the raw Bun runtime global. */
export function requireBun(_feature: string): typeof Bun {
	return Bun;
}

const jsc = {
	isAvailable: true,
	serialize(value: unknown, options?: { binaryType?: string }): Uint8Array | ArrayBuffer | SharedArrayBuffer {
		const mod = loadBuiltin<Record<string, unknown>>("bun:jsc");
		return (mod.serialize as (v: unknown, o?: { binaryType?: string }) => Uint8Array)(value, options);
	},
	deserialize(value: ArrayBufferLike | ArrayBufferView): unknown {
		const mod = loadBuiltin<Record<string, unknown>>("bun:jsc");
		return (mod.deserialize as (v: ArrayBufferLike | ArrayBufferView) => unknown)(value);
	},
	memoryUsage(): Record<string, unknown> {
		const mod = loadBuiltin<Record<string, unknown>>("bun:jsc");
		return (mod.memoryUsage as () => Record<string, unknown>)();
	},
	heapStats(): Record<string, unknown> {
		const mod = loadBuiltin<Record<string, unknown>>("bun:jsc");
		return (mod.heapStats as () => Record<string, unknown>)();
	},
	profile<T extends (...args: unknown[]) => unknown>(fn: T, sampleInterval?: number, ...args: unknown[]): unknown {
		const mod = loadBuiltin<Record<string, unknown>>("bun:jsc");
		return (mod.profile as (f: T, i?: number, ...a: unknown[]) => unknown)(fn, sampleInterval, ...args);
	},
	startSamplingProfiler(directory?: string, sampleInterval?: number): void {
		const mod = loadBuiltin<Record<string, unknown>>("bun:jsc");
		(mod.startSamplingProfiler as (d?: string, i?: number) => void)(directory, sampleInterval);
	},
	samplingProfilerStackTraces(): unknown {
		const mod = loadBuiltin<Record<string, unknown>>("bun:jsc");
		return (mod.samplingProfilerStackTraces as () => unknown)();
	},
};

const sqliteNamespace = {
	...sqlite,
	registerSqlite,
};

export const bunVersion = Bun.version;
export const bunMain = Bun.main;
export const bunArgv = Bun.argv;
export const isMainThread = Bun.isMainThread;
export const env = Bun.env;
export const gc = Bun.gc.bind(Bun);

export const sleep = Bun.sleep.bind(Bun);
export const sleepSync = Bun.sleepSync.bind(Bun);
export const deepEquals = Bun.deepEquals.bind(Bun);
export const escapeHTML = Bun.escapeHTML.bind(Bun);
export const randomUUIDv7 = Bun.randomUUIDv7.bind(Bun);
export const randomUUIDv5 = Bun.randomUUIDv5.bind(Bun);
export const inspect = Bun.inspect;
export const semver = Bun.semver;
export const color = Bun.color.bind(Bun);
export const concatArrayBuffers = Bun.concatArrayBuffers.bind(Bun);
export const readableStreamToText = Bun.readableStreamToText.bind(Bun);
export const WebSocket = globalThis.WebSocket;
export const Cookie = Bun.Cookie;
export const CookieMap = Bun.CookieMap;

export const hash = Bun.hash;
export const CryptoHasher = Bun.CryptoHasher;
export const SHA256 = Bun.SHA256;
export const SHA1 = Bun.SHA1;
export const sha = Bun.sha.bind(Bun);

export const stripANSI = Bun.stripANSI.bind(Bun);
export const stringWidth = Bun.stringWidth.bind(Bun);
export const wrapAnsi = Bun.wrapAnsi.bind(Bun);
export const Glob = Bun.Glob;
export const JSONL = Bun.JSONL;
export const JSON5 = Bun.JSON5;
export const JSONC = Bun.JSONC;
export const YAML = Bun.YAML;
export const TOML = Bun.TOML;
export const XML = Bun.XML;

export const gzipSync = Bun.gzipSync.bind(Bun);
export const gunzipSync = Bun.gunzipSync.bind(Bun);
export const deflateSync = Bun.deflateSync.bind(Bun);
export const inflateSync = Bun.inflateSync.bind(Bun);
export const zstdCompress = Bun.zstdCompress.bind(Bun);
export const zstdDecompress = Bun.zstdDecompress.bind(Bun);
export const zstdCompressSync = Bun.zstdCompressSync.bind(Bun);
export const zstdDecompressSync = Bun.zstdDecompressSync.bind(Bun);

export const file = Bun.file.bind(Bun);
export const write = Bun.write.bind(Bun);
export const fileURLToPath = Bun.fileURLToPath.bind(Bun);
export const pathToFileURL = Bun.pathToFileURL.bind(Bun);
export const resolveSync = Bun.resolveSync.bind(Bun);

export const spawn = Bun.spawn.bind(Bun);
export const spawnSync = Bun.spawnSync.bind(Bun);
export const which = Bun.which.bind(Bun);
export const serve = Bun.serve.bind(Bun);
export const listen = Bun.listen.bind(Bun);
export const connect = Bun.connect.bind(Bun);

/** Direct passthrough to the native `Bun` global on actual Bun clients. */
export const bun = new Proxy(
	{
		isAvailable: true,
		isBrowser: false,
		isNode: false,
		require: requireBun,
		registerFileSystem,
		sqlite: sqliteNamespace,
		ffi,
		jsc,
		get shell() {
			return Bun.$;
		},
	},
	{
		get(target, prop, receiver) {
			if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
			return Reflect.get(Bun, prop, Bun);
		},
	},
);

export { ffi, jsc, sqliteNamespace as sqlite };
