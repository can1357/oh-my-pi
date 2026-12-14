"use strict";

(
	{
		zlibStreamStep: rawZlibStreamStep,
		fileUrlToPath: rawFileUrlToPath,
		pathToFileUrl: rawPathToFileUrl,
		inspectValue: rawInspectValue,
		v8TypeCheck: rawV8TypeCheck,
		hashCreate: rawHashCreate,
		hashUpdate: rawHashUpdate,
		hashDigest: rawHashDigest,
		timingSafeEqual: rawTimingSafeEqual,
	},
	{ toUint8Array, handleRegistry },
) => {
	// ─── Built-in Virtual node:* Modules (Lazily Compiled on First Import) ─────

	const toNodeBytes = (data, encoding = "utf8") => {
		if (typeof data === "string") return Buffer.from(data, encoding);
		const bytes = toUint8Array(data);
		if (bytes) return bytes;
		throw new TypeError("Expected string, Buffer, ArrayBuffer, or ArrayBufferView");
	};

	const isErrorLike = value => Error.isError(value) || value instanceof Error;

	const deepEq = (a, b, strict, seen = new Map()) => {
		if (strict ? Object.is(a, b) : a == b) return true;
		if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
		if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
		if (Array.isArray(a) !== Array.isArray(b)) return false;
		if (seen.get(a) === b) return true;
		seen.set(a, b);
		if (a instanceof Date || b instanceof Date) {
			return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
		}
		if (a instanceof RegExp || b instanceof RegExp) {
			return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
		}
		if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
			if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b) || a.byteLength !== b.byteLength) return false;
			const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
			const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
			for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
			return true;
		}
		if (
			a instanceof ArrayBuffer ||
			b instanceof ArrayBuffer ||
			a instanceof SharedArrayBuffer ||
			b instanceof SharedArrayBuffer
		) {
			if (
				a instanceof ArrayBuffer !== b instanceof ArrayBuffer ||
				a instanceof SharedArrayBuffer !== b instanceof SharedArrayBuffer ||
				a.byteLength !== b.byteLength
			) {
				return false;
			}
			if (a.detached || b.detached) return Boolean(a.detached) === Boolean(b.detached);
			const ua = new Uint8Array(a);
			const ub = new Uint8Array(b);
			for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
		}
		if (a instanceof Map || b instanceof Map) {
			if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false;
			let unmatched = null;
			for (const [ak, av] of a) {
				if (strict && ak !== 0 && (ak === null || typeof ak !== "object")) {
					if (!b.has(ak) || !deepEq(av, b.get(ak), strict, seen)) return false;
					continue;
				}
				if (unmatched === null) {
					unmatched = [];
					for (const entry of b) {
						if (!strict || entry[0] === 0 || (entry[0] !== null && typeof entry[0] === "object")) {
							unmatched.push(entry);
						}
					}
				}
				let matched = false;
				for (let i = 0; i < unmatched.length; i++) {
					const [bk, bv] = unmatched[i];
					const probe = new Map(seen);
					if (deepEq(ak, bk, strict, probe) && deepEq(av, bv, strict, probe)) {
						unmatched.splice(i, 1);
						matched = true;
						break;
					}
				}
				if (!matched) return false;
			}
			return true;
		}
		if (a instanceof Set || b instanceof Set) {
			if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false;
			let unmatched = null;
			for (const av of a) {
				if (strict && av !== 0 && (av === null || typeof av !== "object")) {
					if (!b.has(av)) return false;
					continue;
				}
				if (unmatched === null) {
					unmatched = [];
					for (const val of b) {
						if (!strict || val === 0 || (val !== null && typeof val === "object")) {
							unmatched.push(val);
						}
					}
				}
				let matched = false;
				for (let i = 0; i < unmatched.length; i++) {
					if (deepEq(av, unmatched[i], strict, new Map(seen))) {
						unmatched.splice(i, 1);
						matched = true;
						break;
					}
				}
				if (!matched) return false;
			}
			return true;
		}
		if (isErrorLike(a) || isErrorLike(b)) {
			if (!isErrorLike(a) || !isErrorLike(b)) return false;
			if (a.name !== b.name || a.message !== b.message) return false;
			if (Object.hasOwn(a, "cause") !== Object.hasOwn(b, "cause")) return false;
			if (Object.hasOwn(a, "cause") && !deepEq(a.cause, b.cause, strict, seen)) return false;
		}
		const ka = Object.keys(a);
		const kb = Object.keys(b);
		if (ka.length !== kb.length) return false;
		for (const k of ka) {
			if (!Object.hasOwn(b, k) || !deepEq(a[k], b[k], strict, seen)) return false;
		}
		return true;
	};

	let assertPair;
	const getAssertModules = () => {
		if (assertPair) return assertPair;
		class AssertionError extends Error {
			constructor({ message, actual, expected, operator } = {}) {
				super(message ?? `Assertion failed (${operator ?? "assert"}): ${String(actual)} vs ${String(expected)}`);
				this.name = "AssertionError";
				this.actual = actual;
				this.expected = expected;
				this.operator = operator;
			}
		}
		const fail = message => {
			throw Error.isError(message) ? message : new AssertionError({ message: message ?? "Failed", operator: "fail" });
		};
		const ok = (value, message) => {
			if (!value) throw new AssertionError({ message, actual: value, expected: true, operator: "==" });
		};
		const check = (operator, pred) => (actual, expected, message) => {
			if (!pred(actual, expected)) throw new AssertionError({ message, actual, expected, operator });
		};
		const strictEqual = check("strictEqual", Object.is);
		const notStrictEqual = check("notStrictEqual", (a, b) => !Object.is(a, b));
		const deepStrictEqual = check("deepStrictEqual", (a, b) => deepEq(a, b, true));
		const notDeepStrictEqual = check("notDeepStrictEqual", (a, b) => !deepEq(a, b, true));
		const looseEqual = check("==", (a, b) => a == b);
		const looseNotEqual = check("!=", (a, b) => a != b);
		const looseDeepEqual = check("deepEqual", (a, b) => deepEq(a, b, false));
		const match = check("match", (s, re) => re.test(String(s)));
		const matchCaughtError = (err, error, message, operator, label) => {
			if (error instanceof RegExp && !error.test(String(err?.message ?? err))) {
				throw new AssertionError({ message: message ?? `${label} did not match regexp`, actual: err, expected: error, operator });
			}
			if (typeof error === "function" && (error.prototype ? !(err instanceof error) : !error(err))) {
				throw new AssertionError({ message: message ?? `${label} did not match constructor`, actual: err, expected: error, operator });
			}
		};
		const throws = (fn, error, message) => {
			let threw = false;
			try {
				fn();
			} catch (err) {
				threw = true;
				matchCaughtError(err, error, message, "throws", "Error");
			}
			if (!threw) throw new AssertionError({ message: message ?? "Missing expected exception", operator: "throws" });
		};
		const doesNotThrow = (fn, message) => {
			try {
				fn();
			} catch (err) {
				throw new AssertionError({ message: message ?? `Got unwanted exception: ${err}`, actual: err, operator: "doesNotThrow" });
			}
		};
		const rejects = async (asyncFn, error, message) => {
			let threw = false;
			try {
				await (typeof asyncFn === "function" ? asyncFn() : asyncFn);
			} catch (err) {
				threw = true;
				matchCaughtError(err, error, message, "rejects", "Rejection");
			}
			if (!threw) throw new AssertionError({ message: message ?? "Missing expected rejection", operator: "rejects" });
		};
		const common = { AssertionError, ok, strictEqual, notStrictEqual, deepStrictEqual, notDeepStrictEqual, match, throws, doesNotThrow, rejects, fail };
		const strictExports = { ...common, equal: strictEqual, notEqual: notStrictEqual, deepEqual: deepStrictEqual };
		const strictFn = Object.assign((value, message) => ok(value, message), strictExports);
		strictFn.strict = strictFn;
		strictExports.strict = strictFn;
		const looseExports = { ...common, equal: looseEqual, notEqual: looseNotEqual, deepEqual: looseDeepEqual, strict: strictFn };
		const looseFn = Object.assign((value, message) => ok(value, message), looseExports);
		assertPair = {
			loose: { ...looseExports, default: looseFn },
			strict: { ...strictExports, default: strictFn },
		};
		return assertPair;
	};

	const builtinFactories = {
		"virtual:node:path": () => {
			const sep = "/";
			const delimiter = ":";
			const normalizeStringPosix = (p, allowAboveRoot) => {
				const parts = [];
				for (const seg of p.split("/")) {
					if (!seg || seg === ".") continue;
					if (seg === "..") {
						if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
						else if (allowAboveRoot) parts.push("..");
					} else {
						parts.push(seg);
					}
				}
				return parts.join("/");
			};
			const isAbsolute = p => p.length > 0 && p.charCodeAt(0) === 47;
			const normalize = p => {
				if (p.length === 0) return ".";
				const isAbs = p.charCodeAt(0) === 47;
				const trailingSeparator = p.charCodeAt(p.length - 1) === 47;
				let value = normalizeStringPosix(p, !isAbs);
				if (value.length === 0) {
					if (isAbs) return "/";
					return trailingSeparator ? "./" : ".";
				}
				if (trailingSeparator) value += "/";
				return isAbs ? "/" + value : value;
			};
			const join = (...args) => {
				if (args.length === 0) return ".";
				let joined;
				for (const arg of args) {
					if (arg.length > 0) joined = joined === undefined ? arg : joined + "/" + arg;
				}
				return joined === undefined ? "." : normalize(joined);
			};
			const resolve = (...args) => {
				let resolvedPath = "";
				let resolvedAbsolute = false;
				for (let i = args.length - 1; i >= -1 && !resolvedAbsolute; i--) {
					const p = i >= 0 ? args[i] : "/";
					if (p.length === 0) continue;
					resolvedPath = p + "/" + resolvedPath;
					resolvedAbsolute = p.charCodeAt(0) === 47;
				}
				resolvedPath = normalizeStringPosix(resolvedPath, !resolvedAbsolute);
				if (resolvedAbsolute) return "/" + resolvedPath;
				return resolvedPath.length > 0 ? resolvedPath : ".";
			};
			const dirname = p => {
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
			};
			const basename = (p, suffix) => {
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
				let base = p.slice(start, end);
				if (suffix && base.endsWith(suffix) && base.length > suffix.length) {
					base = base.slice(0, base.length - suffix.length);
				}
				return base;
			};
			const extname = p => {
				const base = basename(p);
				const dot = base.lastIndexOf(".");
				return dot <= 0 ? "" : base.slice(dot);
			};
			const parse = p => {
				const root = isAbsolute(p) ? "/" : "";
				const dir = p.length === 0 ? "" : dirname(p);
				const base = basename(p);
				const ext = extname(base);
				const name = ext ? base.slice(0, base.length - ext.length) : base;
				return { root, dir: dir === "." && !p.startsWith("./") ? "" : dir, base, ext, name };
			};
			const format = obj => {
				const dir = obj.dir || obj.root || "";
				const base = obj.base || (obj.name || "") + (obj.ext || "");
				if (!dir) return base;
				return dir === obj.root ? dir + base : dir + "/" + base;
			};
			const relative = (from, to) => {
				if (from === to) return "";
				const f = resolve(from);
				const t = resolve(to);
				if (f === t) return "";
				const fParts = f.split("/").filter(Boolean);
				const tParts = t.split("/").filter(Boolean);
				let common = 0;
				while (common < fParts.length && common < tParts.length && fParts[common] === tParts[common]) common++;
				return new Array(fParts.length - common).fill("..").concat(tParts.slice(common)).join("/");
			};
			const posix = { sep, delimiter, isAbsolute, normalize, join, resolve, dirname, basename, extname, parse, format, relative };
			return { ...posix, posix, default: posix };
		},
		"virtual:node:buffer": () => {
			const kMaxLength = 32 * 1024 * 1024;
			const exports = { Buffer, Blob, File, kMaxLength };
			return { ...exports, default: exports };
		},
		"virtual:node:url": () => {
			const fileURLToPath = input => rawFileUrlToPath(input instanceof URL ? input.href : String(input));
			const pathToFileURL = filepath => {
				const raw = String(filepath);
				return new URL(rawPathToFileUrl(raw.startsWith("/") ? raw : `/${raw}`));
			};
			const format = urlObject => (urlObject instanceof URL ? urlObject.href : new URL(String(urlObject)).href);
			const exports = { URL, URLSearchParams, fileURLToPath, pathToFileURL, format };
			return { ...exports, default: exports };
		},
		"virtual:node:events": () => {
			class EventEmitter {
				constructor() {
					this._events = new Map();
					this._maxListeners = EventEmitter.defaultMaxListeners;
				}
				setMaxListeners(n) {
					this._maxListeners = n;
					return this;
				}
				getMaxListeners() {
					return this._maxListeners;
				}
				on(event, listener) {
					if (typeof listener !== "function") throw new TypeError("Listener must be a function");
					this._events.getOrInsertComputed(event, () => []).push(listener);
					return this;
				}
				addListener(event, listener) {
					return this.on(event, listener);
				}
				prependListener(event, listener) {
					if (typeof listener !== "function") throw new TypeError("Listener must be a function");
					this._events.getOrInsertComputed(event, () => []).unshift(listener);
					return this;
				}
				once(event, listener) {
					if (typeof listener !== "function") throw new TypeError("Listener must be a function");
					const wrapped = (...args) => {
						this.off(event, wrapped);
						listener.apply(this, args);
					};
					wrapped.listener = listener;
					return this.on(event, wrapped);
				}
				off(event, listener) {
					const list = this._events.get(event);
					if (!list) return this;
					const idx = list.findIndex(fn => fn === listener || fn.listener === listener);
					if (idx !== -1) list.splice(idx, 1);
					if (list.length === 0) this._events.delete(event);
					return this;
				}
				removeListener(event, listener) {
					return this.off(event, listener);
				}
				removeAllListeners(event) {
					if (event === undefined) this._events.clear();
					else this._events.delete(event);
					return this;
				}
				listeners(event) {
					return [...(this._events.get(event) ?? [])];
				}
				listenerCount(event) {
					return this._events.get(event)?.length ?? 0;
				}
				eventNames() {
					return [...this._events.keys()];
				}
				emit(event, ...args) {
					const list = this._events.get(event);
					if (!list || list.length === 0) {
						if (event === "error") throw Error.isError(args[0]) ? args[0] : new Error(String(args[0] ?? "Unhandled error"));
						return false;
					}
					for (const fn of [...list]) fn.apply(this, args);
					return true;
				}
			}
			EventEmitter.defaultMaxListeners = 10;
			EventEmitter.EventEmitter = EventEmitter;
			return { EventEmitter, default: EventEmitter };
		},
		"virtual:node:assert": () => getAssertModules().loose,
		"virtual:node:assert/strict": () => getAssertModules().strict,
		"virtual:node:crypto": () => {
			const makeHasherHandle = id => {
				const handle = {
					update(data, encoding) {
						if (id === 0) throw new Error("Digest already called");
						rawHashUpdate(id, toNodeBytes(data, encoding));
						return this;
					},
					digest(encoding) {
						if (id === 0) throw new Error("Digest already called");
						const cur = id;
						id = 0;
						handleRegistry.unregister(handle);
						const buf = Buffer.from(rawHashDigest(cur));
						return encoding ? buf.toString(encoding) : buf;
					},
				};
				handleRegistry.register(handle, id, handle);
				return handle;
			};
			const createHash = algorithm => makeHasherHandle(rawHashCreate(String(algorithm)));
			const createHmac = (algorithm, key) => makeHasherHandle(rawHashCreate(String(algorithm), toNodeBytes(key)));
			const randomFillSync = (buf, offset = 0, size) => {
				const isView = ArrayBuffer.isView(buf);
				const isAb = buf instanceof ArrayBuffer || buf instanceof SharedArrayBuffer;
				if (!isView && !isAb) {
					throw new TypeError('The "buffer" argument must be an ArrayBuffer or ArrayBufferView');
				}
				const elemSize = buf.BYTES_PER_ELEMENT || 1;
				const byteLength = buf.byteLength;
				const elemCount = byteLength / elemSize;
				const off = Number(offset);
				const byteOffset = off * elemSize;
				if (!Number.isInteger(off) || off < 0 || byteOffset > byteLength) {
					throw new RangeError(`The value of "offset" is out of range. It must be >= 0 and <= ${elemCount}. Received ${offset}`);
				}
				const sz = size === undefined ? elemCount - off : Number(size);
				const byteSize = sz * elemSize;
				if (!Number.isInteger(sz) || sz < 0 || byteOffset + byteSize > byteLength) {
					throw new RangeError(`The value of "size" is out of range. It must be >= 0 and <= ${elemCount - off}. Received ${size}`);
				}
				const base = isView ? buf.buffer : buf;
				const baseOffset = isView ? buf.byteOffset : 0;
				const view = new Uint8Array(base, baseOffset + byteOffset, byteSize);
				for (let pos = 0; pos < view.length; pos += 65536) {
					crypto.getRandomValues(view.subarray(pos, Math.min(view.length, pos + 65536)));
				}
				return buf;
			};
			const randomBytes = (size, callback) => {
				const n = Number(size);
				if (!Number.isInteger(n) || n < 0) throw new RangeError("size must be a non-negative integer");
				const out = randomFillSync(Buffer.allocUnsafe(n));
				if (typeof callback === "function") {
					queueMicrotask(() => callback(null, out));
					return undefined;
				}
				return out;
			};
			const randomUUID = () => crypto.randomUUID();
			const timingSafeEqual = (a, b) => rawTimingSafeEqual(toNodeBytes(a), toNodeBytes(b));
			const webcrypto = crypto;
			const exports = { createHash, createHmac, randomBytes, randomFillSync, randomUUID, timingSafeEqual, webcrypto };
			return { ...exports, default: exports };
		},
		"virtual:node:zlib": () => {
			const oneshot = (fmt, compress, data) =>
				Buffer.from(rawZlibStreamStep(fmt, compress, toNodeBytes(data), true, 0)[0]);
			const syncOps = {
				gzip: data => oneshot("gzip", true, data),
				gunzip: data => oneshot("gzip", false, data),
				deflate: data => oneshot("deflate", true, data),
				inflate: data => oneshot("deflate", false, data),
				deflateRaw: data => oneshot("deflate-raw", true, data),
				inflateRaw: data => oneshot("deflate-raw", false, data),
				unzip: data => {
					const bytes = toNodeBytes(data);
					const fmt = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b ? "gzip" : "deflate";
					return Buffer.from(rawZlibStreamStep(fmt, false, bytes, true, 0)[0]);
				},
			};
			const wrapAsync = syncFn => (buf, optsOrCb, maybeCb) => {
				const cb = typeof optsOrCb === "function" ? optsOrCb : maybeCb;
				queueMicrotask(() => {
					try {
						cb(null, syncFn(buf));
					} catch (err) {
						cb(err);
					}
				});
			};
			const constants = Object.freeze({
				Z_NO_COMPRESSION: 0,
				Z_BEST_SPEED: 1,
				Z_BEST_COMPRESSION: 9,
				Z_DEFAULT_COMPRESSION: -1,
			});
			const exports = { constants };
			for (const [name, syncFn] of Object.entries(syncOps)) {
				exports[`${name}Sync`] = syncFn;
				exports[name] = wrapAsync(syncFn);
			}
			return { ...exports, default: exports };
		},
		"virtual:node:util": () => {
			const inspect = rawInspectValue;
			const format = (fmt, ...args) => {
				if (typeof fmt !== "string") return [fmt, ...args].map(v => (typeof v === "string" ? v : inspect(v))).join(" ");
				let idx = 0;
				let out = fmt.replace(/%[sdifjoO%]/g, token => {
					if (token === "%%") return "%";
					if (idx >= args.length) return token;
					const val = args[idx++];
					switch (token) {
						case "%s":
							return String(val);
						case "%d":
							return String(Number(val));
						case "%i":
							return String(Number.parseInt(String(val), 10));
						case "%f":
							return String(Number.parseFloat(String(val)));
						case "%j":
							try {
								return JSON.stringify(val);
							} catch {
								return "[Circular]";
							}
						default:
							return inspect(val);
					}
				});
				while (idx < args.length) {
					const val = args[idx++];
					out += " " + (typeof val === "string" ? val : inspect(val));
				}
				return out;
			};
			const promisify = fn =>
				function (...args) {
					const { promise, resolve, reject } = Promise.withResolvers();
					fn.call(this, ...args, (err, result) => {
						if (err) reject(err);
						else resolve(result);
					});
					return promise;
				};
			const callbackify = fn =>
				function (...args) {
					const cb = args.pop();
					Promise.try(() => fn.apply(this, args)).then(
						val => cb(null, val),
						err => cb(err),
					);
				};
			const deprecate = fn => fn;
			const isDeepStrictEqual = (a, b) => deepEq(a, b, true);
			const typeChecks = { isNativeError: v => Error.isError(v) };
			for (const [op, name] of [
				"isDate",
				"isRegExp",
				"isMap",
				"isSet",
				"isPromise",
				"isProxy",
				"isUint8Array",
				"isArrayBuffer",
				"isSharedArrayBuffer",
				"isAnyArrayBuffer",
				"isTypedArray",
				"isDataView",
				"isAsyncFunction",
				"isGeneratorFunction",
				"isWeakMap",
				"isWeakSet",
				"isBoxedPrimitive",
			].entries()) {
				typeChecks[name] = v => rawV8TypeCheck(op, v);
			}
			const types = Object.freeze(typeChecks);
			const exports = { format, inspect, promisify, callbackify, deprecate, isDeepStrictEqual, types, TextEncoder, TextDecoder };
			return { ...exports, default: exports };
		},
		"virtual:node:string_decoder": () => {
			const decoderLabels = Object.assign(Object.create(null), {
				utf8: "utf-8",
				utf16le: "utf-16le",
				ucs2: "utf-16le",
				latin1: "latin1",
				ascii: "latin1",
			});
			class StringDecoder {
				constructor(encoding = "utf8") {
					const enc = String(encoding).toLowerCase();
					this.encoding = enc === "utf-8" ? "utf8" : enc;
					const label = decoderLabels[this.encoding];
					this._decoder = label ? new TextDecoder(label, { ignoreBOM: true }) : null;
				}
				write(buf) {
					if (this._decoder) {
						const bytes = toUint8Array(buf) ?? Buffer.from(buf);
						return this._decoder.decode(bytes, { stream: true });
					}
					const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
					return bytes.toString(this.encoding);
				}
				end(buf) {
					let out = "";
					if (buf !== undefined) out += this.write(buf);
					if (this._decoder) out += this._decoder.decode();
					return out;
				}
			}
			return { StringDecoder, default: { StringDecoder } };
		},
		"virtual:node:querystring": () => {
			const escape = s => encodeURIComponent(String(s));
			const unescape = s => {
				const spaced = String(s).replaceAll("+", " ");
				try {
					return decodeURIComponent(spaced);
				} catch {
					return spaced;
				}
			};
			const parse = (str, sep = "&", eq = "=") => {
				const out = Object.create(null);
				if (typeof str !== "string" || str.length === 0) return out;
				for (const part of str.split(sep)) {
					if (!part) continue;
					const idx = part.indexOf(eq);
					const k = unescape(idx === -1 ? part : part.slice(0, idx));
					const v = idx === -1 ? "" : unescape(part.slice(idx + eq.length));
					if (Object.hasOwn(out, k)) {
						if (Array.isArray(out[k])) out[k].push(v);
						else out[k] = [out[k], v];
					} else {
						out[k] = v;
					}
				}
				return out;
			};
			const stringify = (obj, sep = "&", eq = "=") => {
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
			};
			const exports = { parse, stringify, escape, unescape, encode: stringify, decode: parse };
			return { ...exports, default: exports };
		},
	};

	const builtinCache = new Map();
	return key =>
		builtinCache.getOrInsertComputed(key, k => {
			const factory = builtinFactories[k];
			if (!factory) throw new TypeError(`Unknown built-in virtual module: ${k}`);
			return factory();
		});
};
