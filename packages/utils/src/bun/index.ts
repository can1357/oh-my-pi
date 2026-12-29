/**
 * Centralized optional Bun runtime layer for oh-my-pi.
 * Every Bun API is exposed through this single module with portable fallbacks where possible.
 */
import {
	gzipSync,
	gunzipSync,
	deflateSync,
	inflateSync,
	zstdCompress,
	zstdDecompress,
	zstdCompressSync,
	zstdDecompressSync,
} from "./compression";
import {
	Cookie,
	CookieMap,
	PureCookie,
	PureCookieMap,
	concatArrayBuffers,
	deepEquals,
	escapeHTML,
	fallbackColor,
	fallbackConcatArrayBuffers,
	fallbackCookie,
	fallbackCookieMap,
	fallbackDeepEquals,
	fallbackEscapeHTML,
	fallbackInspect,
	fallbackRandomUUIDv5,
	fallbackRandomUUIDv7,
	fallbackReadableStreamToText,
	fallbackSemver,
	fallbackSleep,
	fallbackSleepSync,
	inspect,
	randomUUIDv5,
	randomUUIDv7,
	readableStreamToText,
	semver,
	sleep,
	sleepSync,
	WebSocket,
	color,
} from "./core";
import {
	CryptoHasher,
	SHA1,
	SHA256,
	fallbackCryptoHasher,
	fallbackHash,
	fallbackSHA1,
	fallbackSHA256,
	fallbackSha,
	hash,
	sha,
} from "./crypto";
import {
	UnsupportedRuntimeError,
	bunArgv,
	bunMain,
	bunVersion,
	detectRuntimeVersion,
	env,
	gc,
	getRawBun,
	isBrowser,
	isBun,
	isMainThread,
	isNode,
	loadBuiltinSync,
	requireBun,
} from "./detect";
import {
	fallbackFileURLToPath,
	fallbackPathToFileURL,
	file,
	fileURLToPath,
	getFileSystemAdapter,
	pathToFileURL,
	registerFileSystem,
	resolveSync,
	write,
} from "./fs";
import {
	connect,
	ffi,
	fallbackJscDeserialize,
	fallbackJscSerialize,
	getArchive,
	getBuild,
	getImage,
	getPlugin,
	getSQL,
	getSecrets,
	getShell,
	getStderr,
	getStdin,
	getStdout,
	getTranspiler,
	jsc,
	listen,
	registerSqlite,
	serve,
	spawn,
	spawnSync,
	sqlite,
	which,
} from "./process";
import { installBunPolyfill } from "./polyfill-install";
import {
	Glob,
	JSON5,
	JSONC,
	JSONL,
	TOML,
	XML,
	YAML,
	fallbackGlob,
	fallbackJSON5,
	fallbackJSONC,
	fallbackJSONL,
	fallbackStripANSI,
	fallbackStringWidth,
	fallbackTOML,
	fallbackWrapAnsi,
	fallbackXML,
	fallbackYAML,
	matchGlob,
	stripANSI,
	stringWidth,
	wrapAnsi,
} from "./text";

export type * from "./types";

export {
	UnsupportedRuntimeError,
	bunArgv,
	bunMain,
	bunVersion,
	detectRuntimeVersion,
	env,
	gc,
	getRawBun,
	isBrowser,
	isBun,
	isMainThread,
	isNode,
	loadBuiltinSync,
	requireBun,
};

export { installBunPolyfill };

export {
	Cookie,
	CookieMap,
	PureCookie,
	PureCookieMap,
	color,
	concatArrayBuffers,
	deepEquals,
	escapeHTML,
	fallbackColor,
	fallbackConcatArrayBuffers,
	fallbackCookie,
	fallbackCookieMap,
	fallbackDeepEquals,
	fallbackEscapeHTML,
	fallbackInspect,
	fallbackRandomUUIDv5,
	fallbackRandomUUIDv7,
	fallbackReadableStreamToText,
	fallbackSemver,
	fallbackSleep,
	fallbackSleepSync,
	inspect,
	randomUUIDv5,
	randomUUIDv7,
	readableStreamToText,
	semver,
	sleep,
	sleepSync,
	WebSocket,
};

export {
	CryptoHasher,
	SHA1,
	SHA256,
	fallbackCryptoHasher,
	fallbackHash,
	fallbackSHA1,
	fallbackSHA256,
	fallbackSha,
	hash,
	sha,
};

export {
	Glob,
	JSON5,
	JSONC,
	JSONL,
	TOML,
	XML,
	YAML,
	fallbackGlob,
	fallbackJSON5,
	fallbackJSONC,
	fallbackJSONL,
	fallbackStripANSI,
	fallbackStringWidth,
	fallbackTOML,
	fallbackWrapAnsi,
	fallbackXML,
	fallbackYAML,
	matchGlob,
	stripANSI,
	stringWidth,
	wrapAnsi,
};

export {
	deflateSync,
	gunzipSync,
	gzipSync,
	inflateSync,
	zstdCompress,
	zstdCompressSync,
	zstdDecompress,
	zstdDecompressSync,
};

export {
	fallbackFileURLToPath,
	fallbackPathToFileURL,
	file,
	fileURLToPath,
	getFileSystemAdapter,
	pathToFileURL,
	registerFileSystem,
	resolveSync,
	write,
};

export {
	connect,
	ffi,
	fallbackJscDeserialize,
	fallbackJscSerialize,
	getArchive,
	getBuild,
	getImage,
	getPlugin,
	getSQL,
	getSecrets,
	getShell,
	getStderr,
	getStdin,
	getStdout,
	getTranspiler,
	jsc,
	listen,
	registerSqlite,
	serve,
	spawn,
	spawnSync,
	sqlite,
	which,
};

const runtimeVersion = bunVersion ?? detectRuntimeVersion();

/**
 * Cohesive Bun-compatible namespace object used across oh-my-pi packages.
 * Host-only properties are lazy getters that throw `UnsupportedRuntimeError` when unavailable.
 */
export const bun = {
	// Runtime metadata
	isAvailable: isBun,
	isBrowser,
	isNode,
	version: runtimeVersion,
	main: bunMain,
	argv: [...bunArgv],
	isMainThread,
	env,
	gc,
	require: requireBun,

	// Core utilities
	sleep,
	sleepSync,
	deepEquals,
	escapeHTML,
	randomUUIDv7,
	randomUUIDv5,
	inspect,
	semver,
	color,
	concatArrayBuffers,
	readableStreamToText,
	WebSocket,
	Cookie,
	CookieMap,

	// Crypto and hashing
	hash,
	CryptoHasher,
	SHA256,
	SHA1,
	sha,

	// Text and structured formats
	stripANSI,
	stringWidth,
	wrapAnsi,
	Glob,
	JSONL,
	JSON5,
	JSONC,
	YAML,
	TOML,
	XML,

	// Compression
	gzipSync,
	gunzipSync,
	deflateSync,
	inflateSync,
	zstdCompress,
	zstdDecompress,
	zstdCompressSync,
	zstdDecompressSync,

	// Filesystem and URLs
	file,
	write,
	fileURLToPath,
	pathToFileURL,
	resolveSync,
	registerFileSystem,

	// Host / optional Bun APIs
	spawn,
	spawnSync,
	which,
	serve,
	listen,
	connect,
	get stdin() {
		return getStdin();
	},
	get stdout() {
		return getStdout();
	},
	get stderr() {
		return getStderr();
	},
	get shell() {
		return getShell();
	},
	get $() {
		return getShell();
	},
	sqlite,
	ffi,
	jsc,
	get secrets() {
		return getSecrets();
	},
	get SQL() {
		return getSQL();
	},
	get Image() {
		return getImage();
	},
	get Archive() {
		return getArchive();
	},
	get Transpiler() {
		return getTranspiler();
	},
	get plugin() {
		return getPlugin();
	},
	get build() {
		return getBuild();
	},
};
