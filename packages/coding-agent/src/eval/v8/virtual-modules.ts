/**
 * Pure-JS virtual built-in modules exposed inside the V8 sandbox.
 *
 * These modules perform zero host I/O and never leak host environment state
 * (such as `process.cwd()`). They allow both direct cell imports
 * (`import * as path from "node:path"`) and pure-logic local modules that
 * depend on `node:path` to execute inside the V8 isolate.
 */

const VIRTUAL_NODE_PATH_SOURCE = `
export const sep = "/";
export const delimiter = ":";

function normalizeStringPosix(path, allowAboveRoot) {
	let res = "";
	let lastSegmentLength = 0;
	let lastSlash = -1;
	let dots = 0;
	let code = 0;
	for (let i = 0; i <= path.length; ++i) {
		if (i < path.length) code = path.charCodeAt(i);
		else if (code === 47) break;
		else code = 47;
		if (code === 47) {
			if (lastSlash === i - 1 || dots === 1) {
				// NOOP
			} else if (dots === 2) {
				if (
					res.length < 2 ||
					lastSegmentLength !== 2 ||
					res.charCodeAt(res.length - 1) !== 46 ||
					res.charCodeAt(res.length - 2) !== 46
				) {
					if (res.length > 2) {
						const lastSlashIndex = res.lastIndexOf("/");
						if (lastSlashIndex === -1) {
							res = "";
							lastSegmentLength = 0;
						} else {
							res = res.slice(0, lastSlashIndex);
							lastSegmentLength = res.length - 1 - res.lastIndexOf("/");
						}
						lastSlash = i;
						dots = 0;
						continue;
					} else if (res.length !== 0) {
						res = "";
						lastSegmentLength = 0;
						lastSlash = i;
						dots = 0;
						continue;
					}
				}
				if (allowAboveRoot) {
					res += res.length > 0 ? "/.." : "..";
					lastSegmentLength = 2;
				}
			} else {
				if (res.length > 0) res += "/" + path.slice(lastSlash + 1, i);
				else res = path.slice(lastSlash + 1, i);
				lastSegmentLength = i - lastSlash - 1;
			}
			lastSlash = i;
			dots = 0;
		} else if (code === 46 && dots !== -1) {
			++dots;
		} else {
			dots = -1;
		}
	}
	return res;
}

export function isAbsolute(p) {
	return typeof p === "string" && p.length > 0 && p.charCodeAt(0) === 47;
}

export function normalize(p) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	if (p.length === 0) return ".";
	const abs = p.charCodeAt(0) === 47;
	const trailingSeparator = p.charCodeAt(p.length - 1) === 47;
	let out = normalizeStringPosix(p, !abs);
	if (out.length === 0) {
		if (abs) return "/";
		return trailingSeparator ? "./" : ".";
	}
	if (trailingSeparator) out += "/";
	return abs ? "/" + out : out;
}

export function join(...args) {
	if (args.length === 0) return ".";
	let joined;
	for (let i = 0; i < args.length; ++i) {
		const arg = args[i];
		if (typeof arg !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
		if (arg.length > 0) joined = joined === undefined ? arg : joined + "/" + arg;
	}
	return joined === undefined ? "." : normalize(joined);
}

export function resolve(...args) {
	let resolvedPath = "";
	let resolvedAbsolute = false;
	for (let i = args.length - 1; i >= 0 && !resolvedAbsolute; i--) {
		const p = args[i];
		if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
		if (p.length === 0) continue;
		resolvedPath = p + "/" + resolvedPath;
		resolvedAbsolute = p.charCodeAt(0) === 47;
	}
	resolvedPath = normalizeStringPosix(resolvedPath, !resolvedAbsolute);
	if (resolvedAbsolute) return "/" + resolvedPath;
	return resolvedPath.length > 0 ? "/" + resolvedPath : "/";
}

export function dirname(p) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	if (p.length === 0) return ".";
	const hasRoot = p.charCodeAt(0) === 47;
	let end = -1;
	let matchedSlash = true;
	for (let i = p.length - 1; i >= 1; --i) {
		if (p.charCodeAt(i) === 47) {
			if (!matchedSlash) {
				end = i;
				break;
			}
		} else {
			matchedSlash = false;
		}
	}
	if (end === -1) return hasRoot ? "/" : ".";
	if (hasRoot && end === 1) return "//";
	return p.slice(0, end);
}

export function basename(p, suffix) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	let start = 0;
	let end = -1;
	let matchedSlash = true;
	for (let i = p.length - 1; i >= 0; --i) {
		if (p.charCodeAt(i) === 47) {
			if (!matchedSlash) {
				start = i + 1;
				break;
			}
		} else if (end === -1) {
			matchedSlash = false;
			end = i + 1;
		}
	}
	if (end === -1) return "";
	const base = p.slice(start, end);
	if (typeof suffix === "string" && suffix.length > 0 && base.endsWith(suffix) && base !== suffix) {
		return base.slice(0, base.length - suffix.length);
	}
	return base;
}

export function extname(p) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	const base = basename(p);
	const dot = base.lastIndexOf(".");
	return dot <= 0 ? "" : base.slice(dot);
}

export function relative(from, to) {
	if (typeof from !== "string" || typeof to !== "string") {
		throw new TypeError("The \\"path\\" argument must be of type string");
	}
	const f = resolve(from);
	const t = resolve(to);
	if (f === t) return "";
	const fromParts = f.split("/").filter(Boolean);
	const toParts = t.split("/").filter(Boolean);
	let common = 0;
	while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
		common++;
	}
	const ups = new Array(fromParts.length - common).fill("..");
	return [...ups, ...toParts.slice(common)].join("/");
}

export function parse(p) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	const root = isAbsolute(p) ? "/" : "";
	const base = basename(p);
	const ext = extname(base);
	const name = ext ? base.slice(0, -ext.length) : base;
	const dir = p.length === 0 ? "" : dirname(p) === "." && !p.startsWith(".") ? "" : dirname(p);
	return { root, dir, base, ext, name };
}

export function format(obj) {
	if (obj === null || typeof obj !== "object") {
		throw new TypeError("The \\"pathObject\\" argument must be of type object");
	}
	const dir = obj.dir || obj.root || "";
	const base = obj.base || (obj.name || "") + (obj.ext || "");
	if (!dir) return base;
	return dir === obj.root ? dir + base : dir + "/" + base;
}

export const posix = {
	sep,
	delimiter,
	isAbsolute,
	normalize,
	join,
	resolve,
	dirname,
	basename,
	extname,
	relative,
	parse,
	format,
};
posix.posix = posix;

export default posix;
`;

const VIRTUAL_NODE_BUFFER_SOURCE = `
export const Buffer = globalThis.Buffer;
export default { Buffer };
`;

const VIRTUAL_NODE_URL_SOURCE = `
export const URL = globalThis.URL;
export const URLSearchParams = globalThis.URLSearchParams;

export function fileURLToPath(url) {
	const u = url instanceof URL ? url : new URL(String(url));
	if (u.protocol !== "file:") throw new TypeError("The URL must be of scheme file");
	return decodeURIComponent(u.pathname);
}

export function pathToFileURL(filepath) {
	const raw = String(filepath);
	const encoded = raw
		.split("/")
		.map(seg => encodeURIComponent(seg))
		.join("/");
	return new URL("file://" + (encoded.startsWith("/") ? encoded : "/" + encoded));
}

export default { URL, URLSearchParams, fileURLToPath, pathToFileURL };
`;

const VIRTUAL_NODE_EVENTS_SOURCE = `
export class EventEmitter {
	constructor() {
		this._events = new Map();
		this._maxListeners = 10;
	}
	setMaxListeners(n) {
		this._maxListeners = n;
		return this;
	}
	getMaxListeners() {
		return this._maxListeners;
	}
	on(eventName, listener) {
		if (typeof listener !== "function") throw new TypeError("listener must be a function");
		let list = this._events.get(eventName);
		if (!list) {
			list = [];
			this._events.set(eventName, list);
		}
		list.push(listener);
		return this;
	}
	addListener(eventName, listener) {
		return this.on(eventName, listener);
	}
	once(eventName, listener) {
		if (typeof listener !== "function") throw new TypeError("listener must be a function");
		const wrapper = (...args) => {
			this.off(eventName, wrapper);
			listener.apply(this, args);
		};
		wrapper.listener = listener;
		return this.on(eventName, wrapper);
	}
	off(eventName, listener) {
		const list = this._events.get(eventName);
		if (!list) return this;
		const idx = list.findIndex(fn => fn === listener || fn.listener === listener);
		if (idx !== -1) list.splice(idx, 1);
		if (list.length === 0) this._events.delete(eventName);
		return this;
	}
	removeListener(eventName, listener) {
		return this.off(eventName, listener);
	}
	removeAllListeners(eventName) {
		if (eventName === undefined) this._events.clear();
		else this._events.delete(eventName);
		return this;
	}
	emit(eventName, ...args) {
		const list = this._events.get(eventName);
		if (!list || list.length === 0) {
			if (eventName === "error") {
				const err = args[0];
				throw err instanceof Error ? err : new Error(String(err));
			}
			return false;
		}
		for (const fn of [...list]) fn.apply(this, args);
		return true;
	}
	listeners(eventName) {
		return [...(this._events.get(eventName) ?? [])];
	}
	listenerCount(eventName) {
		return (this._events.get(eventName) ?? []).length;
	}
	eventNames() {
		return [...this._events.keys()];
	}
}

export default EventEmitter;
`;

const SHARED_DEEP_EQ_SOURCE = `
function deepEq(a, b, strict, seen = new Map()) {
	if (strict ? Object.is(a, b) : a == b) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
	if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
	if (seen.get(a) === b) return true;
	seen.set(a, b);
	if (a instanceof Date && b instanceof Date) return Object.is(a.getTime(), b.getTime());
	if (a instanceof RegExp && b instanceof RegExp) return a.source === b.source && a.flags === b.flags;
	if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
		if (a.byteLength !== b.byteLength) return false;
		const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
		const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
		for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
		return true;
	}
	if (a instanceof Map && b instanceof Map) {
		if (a.size !== b.size) return false;
		for (const [k, v] of a) if (!b.has(k) || !deepEq(v, b.get(k), strict, seen)) return false;
		return true;
	}
	if (a instanceof Set && b instanceof Set) {
		if (a.size !== b.size) return false;
		for (const v of a) if (!b.has(v)) return false;
		return true;
	}
	const ka = Object.keys(a);
	const kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	for (const k of ka) {
		if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEq(a[k], b[k], strict, seen)) return false;
	}
	return true;
}
`;

const makeVirtualAssertSource = (strictDefault: boolean) => `
export class AssertionError extends Error {
	constructor({ message, actual, expected, operator } = {}) {
		super(message ?? \`Assertion failed (\${operator ?? "assert"}): \${String(actual)} vs \${String(expected)}\`);
		this.name = "AssertionError";
		this.actual = actual;
		this.expected = expected;
		this.operator = operator;
	}
}
${SHARED_DEEP_EQ_SOURCE}
export function fail(message) {
	throw message instanceof Error ? message : new AssertionError({ message: message ?? "Failed", operator: "fail" });
}
export function ok(value, message) {
	if (!value) throw new AssertionError({ message, actual: value, expected: true, operator: "==" });
}
export function strictEqual(actual, expected, message) {
	if (!Object.is(actual, expected)) throw new AssertionError({ message, actual, expected, operator: "strictEqual" });
}
export function notStrictEqual(actual, expected, message) {
	if (Object.is(actual, expected)) throw new AssertionError({ message, actual, expected, operator: "notStrictEqual" });
}
export function deepStrictEqual(actual, expected, message) {
	if (!deepEq(actual, expected, true)) throw new AssertionError({ message, actual, expected, operator: "deepStrictEqual" });
}
export function notDeepStrictEqual(actual, expected, message) {
	if (deepEq(actual, expected, true)) throw new AssertionError({ message, actual, expected, operator: "notDeepStrictEqual" });
}
export function equal(actual, expected, message) {
	${strictDefault ? "strictEqual(actual, expected, message);" : 'if (actual != expected) throw new AssertionError({ message, actual, expected, operator: "==" });'}
}
export function notEqual(actual, expected, message) {
	${strictDefault ? "notStrictEqual(actual, expected, message);" : 'if (actual == expected) throw new AssertionError({ message, actual, expected, operator: "!=" });'}
}
export function deepEqual(actual, expected, message) {
	${strictDefault ? "deepStrictEqual(actual, expected, message);" : 'if (!deepEq(actual, expected, false)) throw new AssertionError({ message, actual, expected, operator: "deepEqual" });'}
}
export function match(string, regexp, message) {
	if (!regexp.test(String(string))) throw new AssertionError({ message, actual: string, expected: regexp, operator: "match" });
}
export function throws(fn, error, message) {
	let threw = false;
	try {
		fn();
	} catch (err) {
		threw = true;
		if (error instanceof RegExp && !error.test(String(err?.message ?? err))) {
			throw new AssertionError({ message: message ?? "Error did not match regexp", actual: err, expected: error, operator: "throws" });
		}
		if (typeof error === "function" && !(err instanceof error)) {
			throw new AssertionError({ message: message ?? "Error did not match constructor", actual: err, expected: error, operator: "throws" });
		}
	}
	if (!threw) throw new AssertionError({ message: message ?? "Missing expected exception", operator: "throws" });
}
export function doesNotThrow(fn, message) {
	try {
		fn();
	} catch (err) {
		throw new AssertionError({ message: message ?? \`Got unwanted exception: \${err}\`, actual: err, operator: "doesNotThrow" });
	}
}
export async function rejects(asyncFn, error, message) {
	let threw = false;
	try {
		await (typeof asyncFn === "function" ? asyncFn() : asyncFn);
	} catch (err) {
		threw = true;
		if (error instanceof RegExp && !error.test(String(err?.message ?? err))) {
			throw new AssertionError({ message: message ?? "Rejection did not match regexp", actual: err, expected: error, operator: "rejects" });
		}
		if (typeof error === "function" && !(err instanceof error)) {
			throw new AssertionError({ message: message ?? "Rejection did not match constructor", actual: err, expected: error, operator: "rejects" });
		}
	}
	if (!threw) throw new AssertionError({ message: message ?? "Missing expected rejection", operator: "rejects" });
}

const strictFn = Object.assign((value, message) => ok(value, message), {
	AssertionError,
	ok,
	equal: strictEqual,
	notEqual: notStrictEqual,
	strictEqual,
	notStrictEqual,
	deepEqual: deepStrictEqual,
	deepStrictEqual,
	notDeepStrictEqual,
	match,
	throws,
	doesNotThrow,
	rejects,
	fail,
});
strictFn.strict = strictFn;
const assertFn = ${
	strictDefault
		? "strictFn"
		: `Object.assign((value, message) => ok(value, message), {
	AssertionError,
	ok,
	equal,
	notEqual,
	strictEqual,
	notStrictEqual,
	deepEqual,
	deepStrictEqual,
	notDeepStrictEqual,
	match,
	throws,
	doesNotThrow,
	rejects,
	fail,
	strict: strictFn,
})`
};
export const strict = strictFn;
export default assertFn;
`;

const VIRTUAL_NODE_ASSERT_SOURCE = makeVirtualAssertSource(false);
const VIRTUAL_NODE_ASSERT_STRICT_SOURCE = makeVirtualAssertSource(true);

const VIRTUAL_NODE_CRYPTO_SOURCE = `
function toBytes(data, encoding = "utf8") {
	if (typeof data === "string") return Buffer.from(data, encoding);
	if (data instanceof Uint8Array) return data;
	if (data instanceof ArrayBuffer || data instanceof SharedArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	throw new TypeError("Expected string, Buffer, ArrayBuffer, or ArrayBufferView");
}

function formatDigest(ab, encoding) {
	const buf = Buffer.from(ab);
	return encoding ? buf.toString(encoding) : buf;
}

export function createHash(algorithm) {
	const chunks = [];
	let finalized = false;
	return {
		update(data, encoding) {
			if (finalized) throw new Error("Digest already called");
			chunks.push(toBytes(data, encoding));
			return this;
		},
		digest(encoding) {
			if (finalized) throw new Error("Digest already called");
			finalized = true;
			const combined = Buffer.concat(chunks);
			chunks.length = 0;
			return formatDigest(globalThis.__omp_hash__(algorithm, combined), encoding);
		},
	};
}

export function createHmac(algorithm, key) {
	const keyBytes = toBytes(key);
	const chunks = [];
	let finalized = false;
	return {
		update(data, encoding) {
			if (finalized) throw new Error("Digest already called");
			chunks.push(toBytes(data, encoding));
			return this;
		},
		digest(encoding) {
			if (finalized) throw new Error("Digest already called");
			finalized = true;
			const combined = Buffer.concat(chunks);
			chunks.length = 0;
			return formatDigest(globalThis.__omp_hmac__(algorithm, keyBytes, combined), encoding);
		},
	};
}

export function randomBytes(size, callback) {
	const n = Number(size);
	if (!Number.isInteger(n) || n < 0) throw new RangeError("size must be a non-negative integer");
	const out = Buffer.alloc(n);
	for (let off = 0; off < n; off += 65536) {
		globalThis.crypto.getRandomValues(out.subarray(off, Math.min(n, off + 65536)));
	}
	if (typeof callback === "function") {
		queueMicrotask(() => callback(null, out));
		return undefined;
	}
	return out;
}

export function randomFillSync(buf, offset = 0, size = buf.byteLength - offset) {
	const view = new Uint8Array(buf.buffer, buf.byteOffset + offset, size);
	for (let off = 0; off < view.length; off += 65536) {
		globalThis.crypto.getRandomValues(view.subarray(off, Math.min(view.length, off + 65536)));
	}
	return buf;
}

export function randomUUID() {
	return globalThis.crypto.randomUUID();
}

export function timingSafeEqual(a, b) {
	const ba = toBytes(a);
	const bb = toBytes(b);
	if (ba.byteLength !== bb.byteLength) {
		throw new RangeError("Input buffers must have the same byte length");
	}
	let diff = 0;
	for (let i = 0; i < ba.byteLength; i++) diff |= ba[i] ^ bb[i];
	return diff === 0;
}

export const webcrypto = globalThis.crypto;
export default { createHash, createHmac, randomBytes, randomFillSync, randomUUID, timingSafeEqual, webcrypto };
`;

const VIRTUAL_NODE_ZLIB_SOURCE = `
function toBytes(data) {
	if (typeof data === "string") return Buffer.from(data, "utf8");
	if (data instanceof Uint8Array) return data;
	if (data instanceof ArrayBuffer || data instanceof SharedArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	throw new TypeError("zlib expects string, Buffer, ArrayBuffer, or ArrayBufferView");
}

export function gzipSync(data) {
	return Buffer.from(globalThis.__omp_zlib_compress__("gzip", toBytes(data)));
}
export function gunzipSync(data) {
	return Buffer.from(globalThis.__omp_zlib_decompress__("gzip", toBytes(data)));
}
export function deflateSync(data) {
	return Buffer.from(globalThis.__omp_zlib_compress__("deflate", toBytes(data)));
}
export function inflateSync(data) {
	return Buffer.from(globalThis.__omp_zlib_decompress__("deflate", toBytes(data)));
}
export function deflateRawSync(data) {
	return Buffer.from(globalThis.__omp_zlib_compress__("deflate-raw", toBytes(data)));
}
export function inflateRawSync(data) {
	return Buffer.from(globalThis.__omp_zlib_decompress__("deflate-raw", toBytes(data)));
}

function wrapAsync(syncFn) {
	return (buf, optsOrCb, maybeCb) => {
		const cb = typeof optsOrCb === "function" ? optsOrCb : maybeCb;
		queueMicrotask(() => {
			try {
				cb(null, syncFn(buf));
			} catch (err) {
				cb(err);
			}
		});
	};
}

export const gzip = wrapAsync(gzipSync);
export const gunzip = wrapAsync(gunzipSync);
export const deflate = wrapAsync(deflateSync);
export const inflate = wrapAsync(inflateSync);
export const deflateRaw = wrapAsync(deflateRawSync);
export const inflateRaw = wrapAsync(inflateRawSync);
export const constants = Object.freeze({ Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1 });
export default { gzipSync, gunzipSync, deflateSync, inflateSync, deflateRawSync, inflateRawSync, gzip, gunzip, deflate, inflate, deflateRaw, inflateRaw, constants };
`;

const VIRTUAL_NODE_UTIL_SOURCE = `
${SHARED_DEEP_EQ_SOURCE}
export const TextEncoder = globalThis.TextEncoder;
export const TextDecoder = globalThis.TextDecoder;

export function format(fmt, ...args) {
	if (typeof fmt !== "string") return [fmt, ...args].map(v => (typeof v === "string" ? v : inspect(v))).join(" ");
	let idx = 0;
	let out = fmt.replace(/%[sdifjoO%]/g, token => {
		if (token === "%%") return "%";
		if (idx >= args.length) return token;
		const val = args[idx++];
		if (token === "%s") return String(val);
		if (token === "%d" || token === "%f") return String(Number(val));
		if (token === "%i") return String(Number.parseInt(val, 10));
		if (token === "%j") {
			try { return JSON.stringify(val); } catch { return "[Circular]"; }
		}
		return inspect(val);
	});
	while (idx < args.length) {
		const val = args[idx++];
		out += " " + (typeof val === "string" ? val : inspect(val));
	}
	return out;
}

export function inspect(value) {
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value !== "object") return String(value);
	try {
		return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() + "n" : v), 2);
	} catch {
		return Object.prototype.toString.call(value);
	}
}

export function promisify(fn) {
	if (typeof fn !== "function") throw new TypeError("The original argument must be of type Function");
	return function (...args) {
		const { promise, resolve, reject } = Promise.withResolvers();
		fn.call(this, ...args, (err, ...results) => {
			if (err) reject(err);
			else resolve(results.length <= 1 ? results[0] : results);
		});
		return promise;
	};
}

export function callbackify(fn) {
	if (typeof fn !== "function") throw new TypeError("The original argument must be of type Function");
	return function (...args) {
		const cb = args.pop();
		Promise.resolve(fn.apply(this, args)).then(
			val => queueMicrotask(() => cb(null, val)),
			err => queueMicrotask(() => cb(err)),
		);
	};
}

export function deprecate(fn) {
	return fn;
}

export function isDeepStrictEqual(a, b) {
	return deepEq(a, b, true);
}

export const types = Object.freeze({
	isDate: v => v instanceof Date,
	isRegExp: v => v instanceof RegExp,
	isMap: v => v instanceof Map,
	isSet: v => v instanceof Set,
	isPromise: v => v instanceof Promise,
	isArrayBuffer: v => v instanceof ArrayBuffer,
	isSharedArrayBuffer: v => v instanceof SharedArrayBuffer,
	isTypedArray: v => ArrayBuffer.isView(v) && !(v instanceof DataView),
	isUint8Array: v => v instanceof Uint8Array,
	isDataView: v => v instanceof DataView,
	isNativeError: v => v instanceof Error,
});

export default { format, inspect, promisify, callbackify, deprecate, isDeepStrictEqual, types, TextEncoder, TextDecoder };
`;

const VIRTUAL_NODE_STRING_DECODER_SOURCE = `
export class StringDecoder {
	constructor(encoding = "utf8") {
		const enc = String(encoding).toLowerCase();
		this.encoding = enc === "utf-8" ? "utf8" : enc;
		this._decoder =
			this.encoding === "utf8" || this.encoding === "utf16le" || this.encoding === "ucs2" || this.encoding === "latin1" || this.encoding === "ascii"
				? new TextDecoder(this.encoding === "utf8" ? "utf-8" : this.encoding === "utf16le" || this.encoding === "ucs2" ? "utf-16le" : "latin1", { ignoreBOM: true })
				: null;
	}
	write(buf) {
		const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
		if (this._decoder) return this._decoder.decode(bytes, { stream: true });
		return bytes.toString(this.encoding);
	}
	end(buf) {
		let out = "";
		if (buf !== undefined) out += this.write(buf);
		if (this._decoder) out += this._decoder.decode();
		return out;
	}
}

export default { StringDecoder };
`;

const VIRTUAL_NODE_QUERYSTRING_SOURCE = `
export function escape(str) {
	return encodeURIComponent(String(str));
}

export function unescape(str) {
	try {
		return decodeURIComponent(String(str).replaceAll("+", " "));
	} catch {
		return String(str).replaceAll("+", " ");
	}
}

export function parse(str, sep = "&", eq = "=") {
	const out = Object.create(null);
	if (typeof str !== "string" || str.length === 0) return out;
	for (const part of str.split(sep)) {
		if (!part) continue;
		const idx = part.indexOf(eq);
		const k = idx === -1 ? unescape(part) : unescape(part.slice(0, idx));
		const v = idx === -1 ? "" : unescape(part.slice(idx + eq.length));
		if (out[k] === undefined) out[k] = v;
		else if (Array.isArray(out[k])) out[k].push(v);
		else out[k] = [out[k], v];
	}
	return out;
}

export function stringify(obj, sep = "&", eq = "=") {
	if (!obj || typeof obj !== "object") return "";
	const parts = [];
	for (const [k, v] of Object.entries(obj)) {
		const ek = escape(k);
		if (Array.isArray(v)) {
			for (const item of v) parts.push(ek + eq + escape(item ?? ""));
		} else {
			parts.push(ek + eq + escape(v ?? ""));
		}
	}
	return parts.join(sep);
}

export const encode = stringify;
export const decode = parse;
export default { parse, stringify, escape, unescape, encode, decode };
`;

export function resolveVirtualV8Module(specifier: string): { key: string; source: string } | null {
	const trimmed = specifier.trim();
	if (trimmed === "node:path" || trimmed === "path" || trimmed === "node:path/posix" || trimmed === "path/posix") {
		return { key: "virtual:node:path", source: VIRTUAL_NODE_PATH_SOURCE };
	}
	if (trimmed === "node:buffer" || trimmed === "buffer") {
		return { key: "virtual:node:buffer", source: VIRTUAL_NODE_BUFFER_SOURCE };
	}
	if (trimmed === "node:url" || trimmed === "url") {
		return { key: "virtual:node:url", source: VIRTUAL_NODE_URL_SOURCE };
	}
	if (trimmed === "node:events" || trimmed === "events") {
		return { key: "virtual:node:events", source: VIRTUAL_NODE_EVENTS_SOURCE };
	}
	if (trimmed === "node:assert" || trimmed === "assert") {
		return { key: "virtual:node:assert", source: VIRTUAL_NODE_ASSERT_SOURCE };
	}
	if (trimmed === "node:assert/strict" || trimmed === "assert/strict") {
		return { key: "virtual:node:assert/strict", source: VIRTUAL_NODE_ASSERT_STRICT_SOURCE };
	}
	if (trimmed === "node:crypto" || trimmed === "crypto") {
		return { key: "virtual:node:crypto", source: VIRTUAL_NODE_CRYPTO_SOURCE };
	}
	if (trimmed === "node:zlib" || trimmed === "zlib") {
		return { key: "virtual:node:zlib", source: VIRTUAL_NODE_ZLIB_SOURCE };
	}
	if (trimmed === "node:util" || trimmed === "util") {
		return { key: "virtual:node:util", source: VIRTUAL_NODE_UTIL_SOURCE };
	}
	if (trimmed === "node:string_decoder" || trimmed === "string_decoder") {
		return { key: "virtual:node:string_decoder", source: VIRTUAL_NODE_STRING_DECODER_SOURCE };
	}
	if (trimmed === "node:querystring" || trimmed === "querystring") {
		return { key: "virtual:node:querystring", source: VIRTUAL_NODE_QUERYSTRING_SOURCE };
	}
	return null;
}
