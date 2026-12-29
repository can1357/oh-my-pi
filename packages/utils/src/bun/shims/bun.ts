/**
 * Browser-safe ESM shim for the virtual `"bun"` module.
 * Re-exports the centralized Bun layer; host-only getters are never evaluated at import time.
 */
import { bun, getShell } from "../index";
import type { ShellPromise } from "../types";

export {
	Cookie,
	CookieMap,
	CryptoHasher,
	Glob,
	JSON5,
	JSONC,
	JSONL,
	SHA1,
	SHA256,
	TOML,
	WebSocket,
	XML,
	YAML,
	color,
	concatArrayBuffers,
	connect,
	deepEquals,
	deflateSync,
	env,
	escapeHTML,
	file,
	fileURLToPath,
	gc,
	gunzipSync,
	gzipSync,
	hash,
	inflateSync,
	inspect,
	isMainThread,
	listen,
	pathToFileURL,
	randomUUIDv5,
	randomUUIDv7,
	readableStreamToText,
	resolveSync,
	semver,
	serve,
	sha,
	sleep,
	sleepSync,
	spawn,
	spawnSync,
	stringWidth,
	stripANSI,
	which,
	wrapAnsi,
	write,
	zstdCompress,
	zstdCompressSync,
	zstdDecompress,
	zstdDecompressSync,
} from "../index";

/** Lazily resolve Bun's `$` shell template tag when invoked. */
export function $(pieces: TemplateStringsArray, ...expressions: unknown[]): ShellPromise {
	const shell = getShell();
	return shell(pieces, ...expressions);
}

export default bun;
