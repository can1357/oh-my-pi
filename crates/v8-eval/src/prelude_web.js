"use strict";

(
	{
		utf8Encode: rawUtf8Encode,
		textDecode: rawTextDecode,
		latin1Decode: rawLatin1Decode,
		performanceNow: rawPerformanceNow,
		randomBytes: rawRandomBytes,
		setTimer: rawSetTimer,
		clearTimer: rawClearTimer,
		parseUrl: rawParseUrl,
		mutateUrl: rawMutateUrl,
		queueMicrotask: rawQueueMicrotask,
		structuredClone: rawStructuredClone,
		hashCreate: rawHashCreate,
		hashUpdate: rawHashUpdate,
		hashDigest: rawHashDigest,
		timingSafeEqual: rawTimingSafeEqual,
		releaseHandle: rawReleaseHandle,
	},
	{ toUint8Array, toBase64, uint8ArrayFromBase64, installGlobals },
) => {
	const toHex = Function.prototype.call.bind(Uint8Array.prototype.toHex);
	const uint8ArrayFromHex = Uint8Array.fromHex;
	const emptyBytes = new Uint8Array(0);

	const decodeBase64 = (input, urlSafe) => {
		const normalized = urlSafe
			? input.replaceAll("+", "-").replaceAll("/", "_")
			: input.replaceAll("-", "+").replaceAll("_", "/");
		try {
			return uint8ArrayFromBase64(normalized, { alphabet: urlSafe ? "base64url" : "base64" });
		} catch (err) {
			throw new TypeError(`Invalid ${urlSafe ? "base64url" : "base64"} string: ${err?.message ?? err}`);
		}
	};

	const decodeHex = input => {
		const match = /^[0-9a-fA-F]*/.exec(input);
		const hex = match ? match[0] : "";
		return uint8ArrayFromHex(hex.length % 2 === 0 ? hex : hex.slice(0, -1));
	};

	// ─── Web Platform Globals (DOMException, EventTarget, Abort, URL, Crypto, Performance, Timers)

	class DOMException extends Error {
		constructor(message = "", name = "Error") {
			super(String(message));
			this.name = String(name);
		}
	}

	class Event {
		constructor(type, options = {}) {
			this.type = String(type);
			this.bubbles = Boolean(options?.bubbles);
			this.cancelable = Boolean(options?.cancelable);
			this.defaultPrevented = false;
			this.target = null;
			this.currentTarget = null;
			this.timeStamp = rawPerformanceNow();
		}
		preventDefault() {
			if (this.cancelable) this.defaultPrevented = true;
		}
		stopPropagation() {}
		stopImmediatePropagation() {
			this._stopped = true;
		}
	}

	class EventTarget {
		constructor() {
			this._listeners = new Map();
		}
		addEventListener(type, listener, options) {
			if (typeof listener !== "function" && !(listener && typeof listener.handleEvent === "function")) return;
			const key = String(type);
			const once = typeof options === "object" && options !== null ? Boolean(options.once) : false;
			const list = this._listeners.getOrInsertComputed(key, () => []);
			if (list.some(entry => entry.listener === listener)) return;
			list.push({ listener, once });
		}
		removeEventListener(type, listener) {
			const list = this._listeners.get(String(type));
			if (!list) return;
			const idx = list.findIndex(entry => entry.listener === listener);
			if (idx !== -1) list.splice(idx, 1);
		}
		dispatchEvent(event) {
			if (!event || typeof event.type !== "string") {
				throw new TypeError("dispatchEvent() expects an Event");
			}
			event.target = this;
			event.currentTarget = this;
			event._stopped = false;
			const list = this._listeners.get(event.type);
			if (!list || list.length === 0) return !event.defaultPrevented;
			for (const entry of [...list]) {
				if (entry.once) this.removeEventListener(event.type, entry.listener);
				if (typeof entry.listener === "function") entry.listener.call(this, event);
				else entry.listener.handleEvent(event);
				if (event._stopped) break;
			}
			return !event.defaultPrevented;
		}
	}

	class AbortSignal extends EventTarget {
		constructor() {
			super();
			this.aborted = false;
			this.reason = undefined;
			this.onabort = null;
		}
		throwIfAborted() {
			if (this.aborted) throw this.reason;
		}
		_trigger(reason) {
			if (this.aborted) return;
			this.aborted = true;
			this.reason = reason !== undefined ? reason : new DOMException("The operation was aborted.", "AbortError");
			const ev = new Event("abort");
			if (typeof this.onabort === "function") this.onabort.call(this, ev);
			this.dispatchEvent(ev);
		}
		static abort(reason) {
			const sig = new AbortSignal();
			sig._trigger(reason);
			return sig;
		}
		static timeout(ms) {
			const sig = new AbortSignal();
			rawSetTimer(
				() => sig._trigger(new DOMException("The operation timed out.", "TimeoutError")),
				Number(ms) || 0,
				false,
				[],
			);
			return sig;
		}
		static any(signals) {
			const combined = new AbortSignal();
			const list = Array.from(signals);
			for (const s of list) {
				if (s?.aborted) {
					combined._trigger(s.reason);
					return combined;
				}
			}
			for (const s of list) {
				s?.addEventListener("abort", () => combined._trigger(s.reason), { once: true });
			}
			return combined;
		}
	}

	class AbortController {
		constructor() {
			this.signal = new AbortSignal();
		}
		abort(reason) {
			this.signal._trigger(reason);
		}
	}

	const decodeFormComponent = raw => {
		const spaced = raw.replaceAll("+", " ");
		if (!spaced.includes("%")) return spaced;
		try {
			return decodeURIComponent(spaced);
		} catch {
			const bytes = [];
			for (const run of spaced.match(/%[0-9a-fA-F]{2}|[^%]+|%/g)) {
				if (run.charCodeAt(0) === 37) {
					bytes.push(run.length === 3 ? Number.parseInt(run.slice(1), 16) : 37);
				} else {
					for (const b of rawUtf8Encode(run)) bytes.push(b);
				}
			}
			return rawTextDecode(new Uint8Array(bytes), "utf-8", false, true, false, 0)[0];
		}
	};

	const encodeFormComponent = str =>
		encodeURIComponent(str)
			.replaceAll("%20", "+")
			.replace(/[!'()~]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

	const parseSearchParams = query => {
		const trimmed = query.startsWith("?") ? query.slice(1) : query;
		if (trimmed.length === 0) return [];
		const out = [];
		for (const part of trimmed.split("&")) {
			if (part.length === 0) continue;
			const eq = part.indexOf("=");
			if (eq === -1) out.push([decodeFormComponent(part), ""]);
			else out.push([decodeFormComponent(part.slice(0, eq)), decodeFormComponent(part.slice(eq + 1))]);
		}
		return out;
	};

	const serializeSearchParams = entries =>
		entries.map(([k, v]) => `${encodeFormComponent(k)}=${encodeFormComponent(v)}`).join("&");

	class EntryList {
		constructor() {
			this._entries = [];
		}
		get(name) {
			const k = String(name);
			const found = this._entries.find(([ek]) => ek === k);
			return found ? found[1] : null;
		}
		getAll(name) {
			const k = String(name);
			return this._entries.filter(([ek]) => ek === k).map(([, ev]) => ev);
		}
		_setEntry(k, v) {
			let replaced = false;
			const next = [];
			for (const entry of this._entries) {
				if (entry[0] === k) {
					if (!replaced) {
						next.push([k, v]);
						replaced = true;
					}
				} else {
					next.push(entry);
				}
			}
			if (!replaced) next.push([k, v]);
			this._entries = next;
		}
		entries() {
			return this._entries.values().map(([k, v]) => [k, v]);
		}
		keys() {
			return this._entries.values().map(([k]) => k);
		}
		values() {
			return this._entries.values().map(([, v]) => v);
		}
		forEach(cb, thisArg) {
			for (const [k, v] of this._entries) cb.call(thisArg, v, k, this);
		}
		[Symbol.iterator]() {
			return this.entries();
		}
	}

	class URLSearchParams extends EntryList {
		constructor(init = "") {
			super();
			this._onChange = null;
			if (init instanceof URLSearchParams) {
				for (const [k, v] of init._entries) this._entries.push([k, v]);
			} else if (Array.isArray(init)) {
				for (const pair of init) {
					if (!Array.isArray(pair) || pair.length !== 2) {
						throw new TypeError("URLSearchParams sequence pairs must have length 2");
					}
					this._entries.push([String(pair[0]), String(pair[1])]);
				}
			} else if (init && typeof init === "object") {
				for (const [k, v] of Object.entries(init)) this._entries.push([String(k), String(v)]);
			} else {
				this._entries = parseSearchParams(String(init ?? ""));
			}
		}
		_notify() {
			if (this._onChange) this._onChange();
		}
		get size() {
			return this._entries.length;
		}
		append(name, value) {
			this._entries.push([String(name), String(value)]);
			this._notify();
		}
		delete(name, value) {
			const k = String(name);
			const hasVal = value !== undefined;
			const v = hasVal ? String(value) : "";
			this._entries = this._entries.filter(([ek, ev]) => !(ek === k && (!hasVal || ev === v)));
			this._notify();
		}
		has(name, value) {
			const k = String(name);
			const hasVal = value !== undefined;
			const v = hasVal ? String(value) : "";
			return this._entries.some(([ek, ev]) => ek === k && (!hasVal || ev === v));
		}
		set(name, value) {
			this._setEntry(String(name), String(value));
			this._notify();
		}
		sort() {
			this._entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
			this._notify();
		}
		toString() {
			return serializeSearchParams(this._entries);
		}
	}

	class URL {
		constructor(input, base) {
			this._u = rawParseUrl(String(input), base === undefined ? undefined : String(base));
			this._params = new URLSearchParams(this._u.search);
			this._params._onChange = () => {
				this._u = rawMutateUrl(this._u.href, "search", this._params.toString());
			};
		}
		_mutate(field, value, syncParams = false) {
			this._u = rawMutateUrl(this._u.href, field, String(value ?? ""));
			if (syncParams) {
				this._params._entries = parseSearchParams(this._u.search);
			}
		}
		get origin() {
			return this._u.origin;
		}
		get searchParams() {
			return this._params;
		}
		toString() {
			return this._u.href;
		}
		toJSON() {
			return this._u.href;
		}
		static canParse(input, base) {
			try {
				rawParseUrl(String(input), base === undefined ? undefined : String(base));
				return true;
			} catch {
				return false;
			}
		}
		static parse(input, base) {
			try {
				return new URL(input, base);
			} catch {
				return null;
			}
		}
	}
	for (const field of [
		"protocol",
		"username",
		"password",
		"host",
		"hostname",
		"port",
		"pathname",
		"hash",
		"search",
		"href",
	]) {
		const syncParams = field === "search" || field === "href";
		Object.defineProperty(URL.prototype, field, {
			enumerable: true,
			configurable: true,
			get() {
				return this._u[field];
			},
			set(v) {
				this._mutate(field, v, syncParams);
			},
		});
	}

	const timeOrigin = Date.now() - rawPerformanceNow();
	const performance = Object.freeze({
		timeOrigin,
		now: rawPerformanceNow,
	});

	const hmacKeys = new WeakMap();
	const validHmacUsages = new Set(["sign", "verify"]);

	const wrapSubtleHashError = (err, label, name) => {
		if (err instanceof RangeError) throw err;
		throw new DOMException(err?.message ?? `Unsupported ${label} algorithm: ${name}`, "NotSupportedError");
	};

	const validateSubtleHash = (name, label) => {
		let id = 0;
		try {
			id = rawHashCreate(name, label === "HMAC" ? emptyBytes : undefined);
		} catch (err) {
			wrapSubtleHashError(err, label, name);
		} finally {
			if (id !== 0) rawReleaseHandle(id);
		}
	};

	const runOneshotHash = (name, key, bytes, label) => {
		let id = 0;
		try {
			id = key === undefined ? rawHashCreate(name) : rawHashCreate(name, key);
			rawHashUpdate(id, bytes);
			const cur = id;
			id = 0;
			return rawHashDigest(cur);
		} catch (err) {
			if (id !== 0) rawReleaseHandle(id);
			wrapSubtleHashError(err, label, name);
		}
	};

	const crypto = Object.freeze({
		getRandomValues(typedArray) {
			if (
				!ArrayBuffer.isView(typedArray) ||
				typedArray instanceof DataView ||
				(typeof Float16Array === "function" && typedArray instanceof Float16Array) ||
				typedArray instanceof Float32Array ||
				typedArray instanceof Float64Array
			) {
				throw new DOMException("The provided value is not an integer TypedArray.", "TypeMismatchError");
			}
			return rawRandomBytes(typedArray);
		},
		randomUUID() {
			const bytes = rawRandomBytes(new Uint8Array(16));
			bytes[6] = (bytes[6] & 0x0f) | 0x40;
			bytes[8] = (bytes[8] & 0x3f) | 0x80;
			const h = toHex(bytes);
			return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
		},
		subtle: Object.freeze({
			async digest(algorithm, data) {
				const name = (typeof algorithm === "string" ? algorithm : algorithm?.name ?? "").toUpperCase();
				const bytes = toUint8Array(data);
				if (!bytes) throw new TypeError("crypto.subtle.digest() expects an ArrayBuffer or ArrayBufferView");
				return runOneshotHash(name, undefined, bytes, "digest");
			},
			async importKey(format, keyData, algorithm, extractable, keyUsages) {
				if (format !== "raw") {
					throw new DOMException(`Unsupported key format in V8 sandbox: ${format}`, "NotSupportedError");
				}
				const algName = (typeof algorithm === "string" ? algorithm : algorithm?.name ?? "").toUpperCase();
				if (algName !== "HMAC") {
					throw new DOMException(`Unsupported key algorithm in V8 sandbox: ${algName}`, "NotSupportedError");
				}
				const hashName = (typeof algorithm?.hash === "string" ? algorithm.hash : algorithm?.hash?.name ?? "SHA-256").toUpperCase();
				validateSubtleHash(hashName, "HMAC");
				const bytes = toUint8Array(keyData);
				if (!bytes) throw new TypeError("importKey() raw keyData expects an ArrayBuffer or ArrayBufferView");
				const usages = Array.from(keyUsages ?? []);
				if (usages.length === 0) {
					throw new DOMException("Usages cannot be empty when importing a secret key.", "SyntaxError");
				}
				const uniqueUsages = [];
				const usageSet = new Set();
				for (const usage of usages) {
					if (typeof usage !== "string" || !validHmacUsages.has(usage)) {
						throw new DOMException(`Unsupported key usage: ${String(usage)}`, "SyntaxError");
					}
					if (!usageSet.has(usage)) {
						usageSet.add(usage);
						uniqueUsages.push(usage);
					}
				}
				const keyObj = Object.freeze({
					type: "secret",
					extractable: Boolean(extractable),
					algorithm: Object.freeze({ name: "HMAC", hash: Object.freeze({ name: hashName }), length: bytes.byteLength * 8 }),
					usages: Object.freeze(uniqueUsages),
				});
				hmacKeys.set(keyObj, { rawKey: new Uint8Array(bytes), hashName, usages: usageSet });
				return keyObj;
			},
			async sign(algorithm, key, data) {
				const algName = (typeof algorithm === "string" ? algorithm : algorithm?.name ?? "").toUpperCase();
				if (algName !== "HMAC") {
					throw new DOMException(`Unsupported sign algorithm in V8 sandbox: ${algName}`, "NotSupportedError");
				}
				const entry = key && typeof key === "object" ? hmacKeys.get(key) : undefined;
				if (!entry) {
					throw new TypeError("crypto.subtle.sign() expects a valid HMAC CryptoKey");
				}
				if (!entry.usages.has("sign")) {
					throw new DOMException("CryptoKey does not support 'sign' operation.", "InvalidAccessError");
				}
				const bytes = toUint8Array(data);
				if (!bytes) throw new TypeError("crypto.subtle.sign() expects an ArrayBuffer or ArrayBufferView");
				return runOneshotHash(entry.hashName, entry.rawKey, bytes, "HMAC");
			},
			async verify(algorithm, key, signature, data) {
				const algName = (typeof algorithm === "string" ? algorithm : algorithm?.name ?? "").toUpperCase();
				if (algName !== "HMAC") {
					throw new DOMException(`Unsupported verify algorithm in V8 sandbox: ${algName}`, "NotSupportedError");
				}
				const entry = key && typeof key === "object" ? hmacKeys.get(key) : undefined;
				if (!entry) {
					throw new TypeError("crypto.subtle.verify() expects a valid HMAC CryptoKey");
				}
				if (!entry.usages.has("verify")) {
					throw new DOMException("CryptoKey does not support 'verify' operation.", "InvalidAccessError");
				}
				const actual = toUint8Array(signature);
				if (!actual) throw new TypeError("crypto.subtle.verify() expects an ArrayBuffer or ArrayBufferView signature");
				const bytes = toUint8Array(data);
				if (!bytes) throw new TypeError("crypto.subtle.verify() expects an ArrayBuffer or ArrayBufferView");
				const expected = new Uint8Array(runOneshotHash(entry.hashName, entry.rawKey, bytes, "HMAC"));
				if (actual.length !== expected.length) return false;
				return rawTimingSafeEqual(expected, actual);
			},
		}),
	});

	// ─── Global Buffer (shared by node:buffer) ─────────────────────────────────
	const fromLatin1 = str => {
		const out = new Uint8Array(str.length);
		for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
		return out;
	};

	class Buffer extends Uint8Array {
		static isBuffer(obj) {
			return obj instanceof Buffer;
		}
		static alloc(size, fill = 0, encoding = "utf8") {
			const buf = new Buffer(size);
			if (fill !== 0 && fill !== undefined && size > 0) {
				if (typeof fill === "number") buf.fill(fill & 0xff);
				else {
					const src = Buffer.from(fill, encoding);
					if (src.length > 0) {
						for (let i = 0; i < buf.length; i++) buf[i] = src[i % src.length];
					}
				}
			}
			return buf;
		}
		static allocUnsafe(size) {
			return new Buffer(size);
		}
		static from(value, encodingOrOffset, length) {
			if (typeof value === "string") {
				const enc = String(encodingOrOffset ?? "utf8").toLowerCase();
				let bytes;
				if (enc === "utf8" || enc === "utf-8") bytes = rawUtf8Encode(value);
				else if (enc === "hex") bytes = decodeHex(value);
				else if (enc === "base64") bytes = decodeBase64(value, false);
				else if (enc === "base64url") bytes = decodeBase64(value, true);
				else if (enc === "latin1" || enc === "binary" || enc === "ascii") bytes = fromLatin1(value);
				else throw new TypeError(`Unknown encoding: ${encodingOrOffset}`);
				return new Buffer(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			}
			if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
				const off = Number(encodingOrOffset ?? 0);
				const len = length === undefined ? value.byteLength - off : Number(length);
				return new Buffer(value, off, len);
			}
			if (ArrayBuffer.isView(value)) {
				return new Buffer(toUint8Array(value));
			}
			if (value && typeof value[Symbol.iterator] === "function") {
				return new Buffer(value);
			}
			throw new TypeError("Buffer.from() expects a string, ArrayBuffer, TypedArray, or iterable");
		}
		static byteLength(value, encoding = "utf8") {
			if (typeof value === "string") {
				const enc = String(encoding ?? "utf8").toLowerCase();
				if (enc === "latin1" || enc === "binary" || enc === "ascii") return value.length;
				if (enc === "utf8" || enc === "utf-8") {
					let bytes = 0;
					for (let i = 0; i < value.length; i++) {
						const code = value.charCodeAt(i);
						if (code <= 0x7f) bytes += 1;
						else if (code <= 0x7ff) bytes += 2;
						else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
							const next = value.charCodeAt(i + 1);
							if (next >= 0xdc00 && next <= 0xdfff) {
								bytes += 4;
								i++;
							} else {
								bytes += 3;
							}
						} else {
							bytes += 3;
						}
					}
					return bytes;
				}
				return Buffer.from(value, encoding).byteLength;
			}
			if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
				return value.byteLength;
			}
			throw new TypeError("Buffer.byteLength() expects a string, ArrayBuffer, or ArrayBufferView");
		}
		static concat(list, totalLength) {
			const bufs = list.map(item => toUint8Array(item) ?? Buffer.from(item));
			const len = totalLength ?? bufs.reduce((sum, b) => sum + b.length, 0);
			const out = new Buffer(len);
			let offset = 0;
			for (const b of bufs) {
				if (offset >= len) break;
				const slice = b.length > len - offset ? b.subarray(0, len - offset) : b;
				out.set(slice, offset);
				offset += slice.length;
			}
			return out;
		}
		static compare(a, b) {
			const n = Math.min(a.length, b.length);
			for (let i = 0; i < n; i++) {
				if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
			}
			return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
		}
		equals(other) {
			return Buffer.compare(this, other) === 0;
		}
		compare(other) {
			return Buffer.compare(this, other);
		}
		toString(encoding = "utf8", start = 0, end = this.length) {
			const slice = this.subarray(start, end);
			const enc = String(encoding).toLowerCase();
			if (enc === "utf8" || enc === "utf-8") return rawTextDecode(slice, "utf-8", false, true, false, 0)[0];
			if (enc === "hex") return toHex(slice);
			if (enc === "base64") return toBase64(slice);
			if (enc === "base64url") {
				return toBase64(slice, { alphabet: "base64url", omitPadding: true });
			}
			if (enc === "latin1" || enc === "binary" || enc === "ascii") return rawLatin1Decode(slice);
			throw new TypeError(`Unknown encoding: ${encoding}`);
		}
		toJSON() {
			return { type: "Buffer", data: Array.from(this) };
		}
	}

	// ─── Data-Only Web Containers (Blob, File, Headers, FormData) ──────────────

	class Blob {
		constructor(parts = [], options = {}) {
			const chunks = [];
			let total = 0;
			let singleOwned = false;
			for (const part of parts) {
				let bytes;
				let owned = false;
				if (part instanceof Blob) {
					bytes = part._bytes;
				} else if (typeof part === "string") {
					bytes = rawUtf8Encode(part);
					owned = true;
				} else {
					bytes = toUint8Array(part);
					if (!bytes) {
						bytes = rawUtf8Encode(String(part));
						owned = true;
					}
				}
				chunks.push(bytes);
				total += bytes.byteLength;
				singleOwned = chunks.length === 1 && owned;
			}
			if (singleOwned) {
				this._bytes = chunks[0];
			} else {
				const combined = new Uint8Array(total);
				let off = 0;
				for (const c of chunks) {
					combined.set(c, off);
					off += c.byteLength;
				}
				this._bytes = combined;
			}
			this.type = String(options?.type ?? "").toLowerCase();
		}
		get size() {
			return this._bytes.byteLength;
		}
		slice(start = 0, end = this.size, contentType = "") {
			return new Blob([this._bytes.subarray(start, end)], { type: contentType });
		}
		async arrayBuffer() {
			return this._bytes.slice().buffer;
		}
		async bytes() {
			return this._bytes.slice();
		}
		async text() {
			return rawTextDecode(this._bytes, "utf-8", false, true, false, 0)[0];
		}
		stream() {
			const bytes = this._bytes;
			return new ReadableStream({
				start(controller) {
					if (bytes.byteLength > 0) controller.enqueue(bytes.slice());
					controller.close();
				},
			});
		}
	}

	class File extends Blob {
		constructor(bits, name, options = {}) {
			super(bits, options);
			this.name = String(name);
			this.lastModified = options?.lastModified !== undefined ? Number(options.lastModified) : Date.now();
		}
	}

	class Headers {
		constructor(init) {
			this._map = new Map();
			if (init instanceof Headers) {
				for (const [k, v] of init._map) this._map.set(k, v);
			} else if (Array.isArray(init)) {
				for (const pair of init) {
					if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError("Invalid Headers init");
					this.append(pair[0], pair[1]);
				}
			} else if (init && typeof init === "object") {
				for (const [k, v] of Object.entries(init)) this.append(k, v);
			}
		}
		append(name, value) {
			const k = String(name).toLowerCase();
			const v = String(value).trim();
			const prev = this._map.get(k);
			this._map.set(k, prev !== undefined ? `${prev}, ${v}` : v);
		}
		delete(name) {
			this._map.delete(String(name).toLowerCase());
		}
		get(name) {
			return this._map.get(String(name).toLowerCase()) ?? null;
		}
		has(name) {
			return this._map.has(String(name).toLowerCase());
		}
		set(name, value) {
			this._map.set(String(name).toLowerCase(), String(value).trim());
		}
		entries() {
			return [...this._map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[Symbol.iterator]();
		}
		keys() {
			return [...this._map.keys()].sort()[Symbol.iterator]();
		}
		values() {
			return this.entries().map(([, v]) => v);
		}
		forEach(cb, thisArg) {
			for (const [k, v] of this.entries()) cb.call(thisArg, v, k, this);
		}
		[Symbol.iterator]() {
			return this.entries();
		}
	}

	const normalizeFormValue = (value, filename) => {
		if (value instanceof Blob && !(value instanceof File)) {
			return new File([value], filename ?? "blob", { type: value.type });
		}
		return value instanceof File ? value : String(value);
	};

	class FormData extends EntryList {
		append(name, value, filename) {
			this._entries.push([String(name), normalizeFormValue(value, filename)]);
		}
		delete(name) {
			const k = String(name);
			this._entries = this._entries.filter(([ek]) => ek !== k);
		}
		has(name) {
			const k = String(name);
			return this._entries.some(([ek]) => ek === k);
		}
		set(name, value, filename) {
			this._setEntry(String(name), normalizeFormValue(value, filename));
		}
	}

	const structuredClone = (value, options) => {
		const transfer = options && options.transfer !== undefined ? Array.from(options.transfer) : undefined;
		return rawStructuredClone(value, transfer);
	};
	const makeTimer = repeat => (fn, delay = 0, ...args) => rawSetTimer(fn, Number(delay) || 0, repeat, args);

	installGlobals({
		Buffer,
		DOMException,
		Event,
		EventTarget,
		AbortSignal,
		AbortController,
		URL,
		URLSearchParams,
		Blob,
		File,
		Headers,
		FormData,
		performance,
		crypto,
		queueMicrotask: rawQueueMicrotask,
		structuredClone,
		setTimeout: makeTimer(false),
		clearTimeout: rawClearTimer,
		setInterval: makeTimer(true),
		clearInterval: rawClearTimer,
	});
};
