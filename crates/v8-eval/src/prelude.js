"use strict";

({
	consoleLog: rawConsoleLog,
	consoleTable: rawConsoleTable,
	status: rawStatus,
	callTool: rawCallTool,
	urlRead: rawUrlRead,
	urlWrite: rawUrlWrite,
	setFinalExpr: rawSetFinalExpr,
	utf8Encode: rawUtf8Encode,
	utf8Decode: rawUtf8Decode,
	yamlParse: rawYamlParse,
	yamlStringify: rawYamlStringify,
	queueMicrotask: rawQueueMicrotask,
	structuredClone: rawStructuredClone,
	performanceNow: rawPerformanceNow,
	randomBytes: rawRandomBytes,
	hash: rawHash,
	hmac: rawHmac,
	zlibCompress: rawZlibCompress,
	zlibDecompress: rawZlibDecompress,
	setTimer: rawSetTimer,
	clearTimer: rawClearTimer,
}) => {
	const FunctionPrototypeCall = Function.prototype.call;
	const uint8ArrayToBase64 = Uint8Array.prototype.toBase64;

	// ─── Value & Read-Option Helpers ───────────────────────────────────────────

	const isNil = value => value === undefined || value === null;
	const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

	const toUint8Array = data => {
		if (data instanceof Uint8Array) return data;
		if (data instanceof ArrayBuffer) return new Uint8Array(data);
		if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		return null;
	};

	const parseReadOptions = (value, rest) => {
		if (isPlainObject(value)) {
			if (rest.some(arg => !isNil(arg))) {
				throw new TypeError(
					"read() takes either a single trailing options object like { offset, limit } or positional optional args; do not mix both forms.",
				);
			}
			return [value.offset, value.limit];
		}
		if (!isNil(value) && typeof value === "object") {
			const kind = Array.isArray(value) ? "an array" : (value.constructor?.name ?? "object");
			throw new TypeError(
				`read() options must be a plain object like { offset, limit }, null/undefined, or positional optional args, not ${kind}.`,
			);
		}
		const args = [value, ...rest];
		for (let i = 2; i < args.length; i++) {
			if (!isNil(args[i])) {
				throw new TypeError(
					`read() accepts at most 2 positional optional args; got ${args.length}. Pass read(..., { offset, limit }) for named options.`,
				);
			}
		}
		return [args[0], args[1]];
	};

	// ─── Base64 & UTF-8 TextEncoder / TextDecoder ──────────────────────────────

	const btoa = data => {
		const str = String(data);
		const bytes = new Uint8Array(str.length);
		for (let i = 0; i < str.length; i++) {
			const code = str.charCodeAt(i);
			if (code > 0xff) {
				throw new RangeError("The string to be encoded contains characters outside of the Latin1 range.");
			}
			bytes[i] = code;
		}
		return bytes.toBase64();
	};

	const atob = encoded => {
		let bytes;
		try {
			bytes = Uint8Array.fromBase64(String(encoded), { lastChunkHandling: "loose" });
		} catch {
			const err = new Error("The string to be decoded is not correctly encoded.");
			err.name = "InvalidCharacterError";
			throw err;
		}
		let out = "";
		for (let i = 0; i < bytes.length; i += 8192) {
			out += String.fromCharCode(...bytes.subarray(i, i + 8192));
		}
		return out;
	};

	class TextEncoder {
		get encoding() {
			return "utf-8";
		}

		encode(input = "") {
			return rawUtf8Encode(String(input));
		}

		encodeInto(source, destination) {
			if (!(destination instanceof Uint8Array)) {
				throw new TypeError("TextEncoder.encodeInto() destination must be a Uint8Array");
			}
			const str = String(source);
			const full = rawUtf8Encode(str);
			if (full.length <= destination.length) {
				destination.set(full);
				return { read: str.length, written: full.length };
			}
			let read = 0;
			let written = 0;
			for (const ch of str) {
				const bytes = rawUtf8Encode(ch);
				if (written + bytes.length > destination.length) break;
				destination.set(bytes, written);
				written += bytes.length;
				read += ch.length;
			}
			return { read, written };
		}
	}

	const trailingIncompleteUtf8 = bytes => {
		const len = bytes.length;
		if (len === 0) return 0;
		// Walk back up to 3 bytes looking for a leading byte whose sequence is incomplete.
		for (let back = 1; back <= Math.min(3, len); back++) {
			const b = bytes[len - back];
			if ((b & 0x80) === 0) return 0;
			if ((b & 0xc0) === 0x80) continue;
			let expected = 0;
			if ((b & 0xe0) === 0xc0) expected = 2;
			else if ((b & 0xf0) === 0xe0) expected = 3;
			else if ((b & 0xf8) === 0xf0) expected = 4;
			else return 0;
			return back < expected ? back : 0;
		}
		return 0;
	};

	const decodeUtf16 = (bytes, littleEndian, ignoreBOM) => {
		let start = 0;
		if (!ignoreBOM && bytes.length >= 2) {
			if (littleEndian && bytes[0] === 0xff && bytes[1] === 0xfe) start = 2;
			else if (!littleEndian && bytes[0] === 0xfe && bytes[1] === 0xff) start = 2;
		}
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const units = [];
		for (let i = start; i + 1 < bytes.length; i += 2) {
			units.push(view.getUint16(i, littleEndian));
		}
		let out = "";
		for (let i = 0; i < units.length; i += 8192) {
			out += String.fromCharCode(...units.slice(i, i + 8192));
		}
		return out;
	};

	const decodeLatin1 = bytes => {
		let out = "";
		for (let i = 0; i < bytes.length; i += 8192) {
			out += String.fromCharCode(...bytes.subarray(i, i + 8192));
		}
		return out;
	};

	class TextDecoder {
		constructor(label = "utf-8", options = {}) {
			const norm = String(label).trim().toLowerCase();
			if (norm === "utf-8" || norm === "utf8" || norm === "unicode-1-1-utf-8") {
				this.encoding = "utf-8";
			} else if (norm === "latin1" || norm === "iso-8859-1" || norm === "windows-1252" || norm === "ascii") {
				this.encoding = "windows-1252";
			} else if (norm === "utf-16le" || norm === "utf-16" || norm === "ucs-2") {
				this.encoding = "utf-16le";
			} else if (norm === "utf-16be") {
				this.encoding = "utf-16be";
			} else {
				throw new RangeError(`TextDecoder unsupported encoding in V8 sandbox: ${label}`);
			}
			this.fatal = Boolean(options?.fatal);
			this.ignoreBOM = Boolean(options?.ignoreBOM);
			this._pending = new Uint8Array(0);
			this._bomSeen = false;
		}

		decode(input, options = {}) {
			const stream = Boolean(options?.stream);
			let bytes = input === undefined ? new Uint8Array(0) : toUint8Array(input);
			if (!bytes) throw new TypeError("TextDecoder.decode() expects an ArrayBuffer or ArrayBufferView");
			if (this._pending.length > 0) {
				const combined = new Uint8Array(this._pending.length + bytes.length);
				combined.set(this._pending, 0);
				combined.set(bytes, this._pending.length);
				bytes = combined;
				this._pending = new Uint8Array(0);
			}
			if (this.encoding === "windows-1252") {
				if (!stream) this._bomSeen = false;
				return decodeLatin1(bytes);
			}
			if (this.encoding === "utf-16le" || this.encoding === "utf-16be") {
				if (stream && bytes.length % 2 === 1) {
					this._pending = bytes.slice(bytes.length - 1);
					bytes = bytes.subarray(0, bytes.length - 1);
				}
				const text = decodeUtf16(bytes, this.encoding === "utf-16le", this.ignoreBOM || this._bomSeen);
				if (bytes.length >= 2) this._bomSeen = true;
				if (!stream) this._bomSeen = false;
				return text;
			}
			if (stream) {
				const hold = trailingIncompleteUtf8(bytes);
				if (hold > 0) {
					this._pending = bytes.slice(bytes.length - hold);
					bytes = bytes.subarray(0, bytes.length - hold);
				}
			}
			const text = rawUtf8Decode(bytes, this.fatal, this.ignoreBOM || this._bomSeen);
			if (bytes.length > 0) this._bomSeen = true;
			if (!stream) this._bomSeen = false;
			return text;
		}
	}

	// ─── Console, Status, Isolate Env, I/O & Session Tool Proxy ────────────────

	const consoleTimers = new Map();
	const consoleCounts = new Map();
	const logLine = (...args) => rawConsoleLog("log", args);
	const logGroup = (...args) => {
		if (args.length > 0) rawConsoleLog("log", args);
	};
	const reportTimer = (label, remove, extra) => {
		const key = String(label ?? "default");
		const start = consoleTimers.get(key);
		if (start === undefined) {
			rawConsoleLog("warn", [`Timer '${key}' does not exist`]);
			return;
		}
		if (remove) consoleTimers.delete(key);
		rawConsoleLog("log", [`${key}: ${Date.now() - start}ms`, ...extra]);
	};

	const consoleBridge = {
		log: logLine,
		info: logLine,
		debug: logLine,
		dirxml: logLine,
		warn: (...args) => rawConsoleLog("warn", args),
		error: (...args) => rawConsoleLog("error", args),
		table: (data, columns) => rawConsoleTable(data, columns),
		dir: value => rawConsoleLog("log", [value]),
		trace: (...args) => {
			const stack = (new Error().stack ?? "").split("\n").slice(2).join("\n");
			rawConsoleLog("log", args.length > 0 ? ["Trace:", ...args, `\n${stack}`] : ["Trace", `\n${stack}`]);
		},
		assert: (condition, ...args) => {
			if (!condition)
				rawConsoleLog("error", args.length > 0 ? ["Assertion failed:", ...args] : ["Assertion failed"]);
		},
		group: logGroup,
		groupCollapsed: logGroup,
		groupEnd: () => {},
		time: label => consoleTimers.set(String(label ?? "default"), Date.now()),
		timeLog: (label, ...args) => reportTimer(label, false, args),
		timeEnd: label => reportTimer(label, true, []),
		count: label => {
			const key = String(label ?? "default");
			const next = (consoleCounts.get(key) ?? 0) + 1;
			consoleCounts.set(key, next);
			rawConsoleLog("log", [`${key}: ${next}`]);
		},
		countReset: label => consoleCounts.delete(String(label ?? "default")),
	};

	const log = message => rawStatus("log", String(message));

	const phase = title => {
		const text = String(title);
		globalThis.__omp_phase__ = text;
		rawStatus("phase", text);
	};

	const envStore = new Map();
	function env(key, value) {
		if (key === undefined) return Object.fromEntries(envStore);
		const name = String(key);
		if (value === undefined && arguments.length < 2) return envStore.get(name);
		if (value === undefined || value === null) {
			envStore.delete(name);
			return undefined;
		}
		const text = String(value);
		envStore.set(name, text);
		return text;
	}

	const read = async (path, opts, ...rest) => {
		const [offset, limit] = parseReadOptions(opts, rest);
		return await rawUrlRead(String(path), offset, limit);
	};

	const write = async (path, data) => {
		if (typeof data === "string") return await rawUrlWrite(String(path), data, "utf8");
		const bytes = toUint8Array(data);
		if (bytes) {
			const encoded = FunctionPrototypeCall.call(uint8ArrayToBase64, bytes);
			return await rawUrlWrite(String(path), encoded, "base64");
		}
		throw new TypeError("write() expects string, ArrayBuffer, or ArrayBufferView data");
	};

	const tool = new Proxy(Object.create(null), {
		get(_target, prop) {
			if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
			return async args => await rawCallTool(prop, args ?? {});
		},
	});

	// ─── Approval-Gated sh() (delegates to tool.bash) ──────────────────────────

	const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
	const templateCommand = (strings, values) => {
		let command = strings.raw[0];
		for (let index = 0; index < values.length; index++) {
			const value = values[index];
			const words = Array.isArray(value) ? value.map(shellQuote).join(" ") : shellQuote(value);
			command += words + strings.raw[index + 1];
		}
		return command;
	};

	const parseShOptions = (value, rest) => {
		if (isNil(value)) {
			if (rest.some(arg => !isNil(arg))) {
				throw new TypeError("sh() accepts at most 1 options object { cwd?, timeout? } or 1 positional timeout/cwd arg.");
			}
			return {};
		}
		if (isPlainObject(value)) {
			if (rest.some(arg => !isNil(arg))) {
				throw new TypeError("sh() takes either a single trailing options object { cwd?, timeout? } or positional args.");
			}
			const out = {};
			if (value.cwd !== undefined) out.cwd = String(value.cwd);
			if (value.timeout !== undefined) out.timeout = value.timeout;
			return out;
		}
		if (typeof value === "string") {
			const out = { cwd: value };
			if (rest.length > 0 && !isNil(rest[0])) out.timeout = rest[0];
			return out;
		}
		if (typeof value === "number") {
			return { timeout: value };
		}
		throw new TypeError("sh() options must be a plain object { cwd?, timeout? }, a cwd string, or a timeout number.");
	};

	const sh = async (command, ...rest) => {
		let args;
		if (Array.isArray(command) && Array.isArray(command.raw)) {
			args = { command: templateCommand(command, rest) };
		} else if (typeof command === "string") {
			args = { ...parseShOptions(rest[0], rest.slice(1)), command };
		} else {
			throw new TypeError('sh() expects a command string or a template literal: sh("ls -la") or sh`ls ${dir}`');
		}
		let result;
		try {
			result = await rawCallTool("bash", args);
		} catch (err) {
			const output = typeof err?.message === "string" ? err.message : String(err);
			const error = new Error(output);
			error.name = "ShellError";
			error.exitCode = typeof err?.exitCode === "number" ? err.exitCode : 1;
			error.output = output;
			throw error;
		}
		const text = typeof result === "string" ? result : typeof result?.text === "string" ? result.text : "";
		if (result && typeof result === "object" && result.hasError) {
			const exitCode = typeof result.details?.exitCode === "number" ? result.details.exitCode : 1;
			const error = new Error(`$ ${args.command}: exited with code ${exitCode}${text ? `\n${text.trimEnd()}` : ""}`);
			error.name = "ShellError";
			error.exitCode = exitCode;
			error.output = text;
			throw error;
		}
		return text;
	};

	// ─── Pure-JS JSONL & YAML Helpers ──────────────────────────────────────────

	const JSONL = Object.freeze({
		parse(text) {
			const lines = String(text).split(/\r?\n/);
			const results = [];
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i].trim();
				if (line.length === 0) continue;
				try {
					results.push(JSON.parse(line));
				} catch (err) {
					throw new SyntaxError(`JSONL.parse failed on line ${i + 1}: ${err?.message ?? err}`);
				}
			}
			return results;
		},
		stringify(items) {
			if (!Array.isArray(items)) throw new TypeError("JSONL.stringify() expects an array");
			return items.map(item => JSON.stringify(item)).join("\n");
		},
	});

	const YAML = Object.freeze({
		parse: text => rawYamlParse(String(text)),
		stringify: value => rawYamlStringify(value),
	});

	// ─── Host-Backed Preludes & Global Registration ────────────────────────────

	const installedPreludes = new Map();
	const syncPreludes = preludes => {
		if (!Array.isArray(preludes)) return;
		const desired = new Map();
		for (const prelude of preludes) {
			if (!prelude || typeof prelude.name !== "string" || typeof prelude.source !== "string") continue;
			desired.set(prelude.name, {
				name: prelude.name,
				exports: Array.isArray(prelude.exports) ? prelude.exports.map(String) : [],
				source: prelude.source,
			});
		}
		for (const [name, installed] of installedPreludes) {
			const next = desired.get(name);
			if (
				next &&
				next.source === installed.source &&
				next.exports.length === installed.exports.length &&
				next.exports.every((v, i) => v === installed.exports[i])
			) {
				continue;
			}
			for (const exported of installed.exports) {
				delete globalThis[exported];
			}
			installedPreludes.delete(name);
		}
		for (const [name, prelude] of desired) {
			if (installedPreludes.has(name)) continue;
			try {
				(0, eval)(`${prelude.source}\n//# sourceURL=[eval-prelude:${name}]`);
				installedPreludes.set(name, prelude);
			} catch (error) {
				for (const exported of prelude.exports) {
					delete globalThis[exported];
				}
				throw error;
			}
		}
	};

	const defineInternal = (name, value) =>
		Object.defineProperty(globalThis, name, { value, configurable: false, enumerable: false, writable: false });
	defineInternal("__omp_prelude__", (name, parameters) => rawCallTool("__prelude__", { name, parameters }));
	defineInternal("__omp_log__", (level, ...args) =>
		rawConsoleLog(level === "warn" || level === "error" ? level : "log", args),
	);
	defineInternal("__omp_call_tool__", (name, args) => rawCallTool(String(name), args ?? {}));
	defineInternal("__omp_hash__", (alg, data) => {
		const bytes = toUint8Array(data);
		if (!bytes) throw new TypeError("hash expects an ArrayBuffer or ArrayBufferView");
		return rawHash(String(alg), bytes);
	});
	defineInternal("__omp_hmac__", (alg, key, data) => {
		const keyBytes = toUint8Array(key);
		const dataBytes = toUint8Array(data);
		if (!keyBytes || !dataBytes) throw new TypeError("hmac expects ArrayBuffer or ArrayBufferView");
		return rawHmac(String(alg), keyBytes, dataBytes);
	});
	defineInternal("__omp_zlib_compress__", (fmt, data) => {
		const bytes = toUint8Array(data);
		if (!bytes) throw new TypeError("zlibCompress expects an ArrayBuffer or ArrayBufferView");
		return rawZlibCompress(String(fmt), bytes);
	});
	defineInternal("__omp_zlib_decompress__", (fmt, data) => {
		const bytes = toUint8Array(data);
		if (!bytes) throw new TypeError("zlibDecompress expects an ArrayBuffer or ArrayBufferView");
		return rawZlibDecompress(String(fmt), bytes);
	});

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
			let list = this._listeners.get(key);
			if (!list) {
				list = [];
				this._listeners.set(key, list);
			}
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

	const encodeFormComponent = s =>
		encodeURIComponent(String(s))
			.replaceAll("%20", "+")
			.replace(/[!'()~]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
	const decodeFormComponent = s => {
		try {
			return decodeURIComponent(String(s).replaceAll("+", " "));
		} catch {
			return String(s).replaceAll("+", " ");
		}
	};

	class URLSearchParams {
		constructor(init = "") {
			this._entries = [];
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
				const raw = String(init ?? "").replace(/^\?/, "");
				if (raw.length > 0) {
					for (const part of raw.split("&")) {
						if (part === "") continue;
						const eq = part.indexOf("=");
						if (eq === -1) this._entries.push([decodeFormComponent(part), ""]);
						else this._entries.push([decodeFormComponent(part.slice(0, eq)), decodeFormComponent(part.slice(eq + 1))]);
					}
				}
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
			const hasVal = arguments.length > 1 && value !== undefined;
			const v = hasVal ? String(value) : "";
			this._entries = this._entries.filter(([ek, ev]) => !(ek === k && (!hasVal || ev === v)));
			this._notify();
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
		has(name, value) {
			const k = String(name);
			const hasVal = arguments.length > 1 && value !== undefined;
			const v = hasVal ? String(value) : "";
			return this._entries.some(([ek, ev]) => ek === k && (!hasVal || ev === v));
		}
		set(name, value) {
			const k = String(name);
			const v = String(value);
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
			this._notify();
		}
		sort() {
			this._entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
			this._notify();
		}
		entries() {
			return this._entries.map(([k, v]) => [k, v])[Symbol.iterator]();
		}
		keys() {
			return this._entries.map(([k]) => k)[Symbol.iterator]();
		}
		values() {
			return this._entries.map(([, v]) => v)[Symbol.iterator]();
		}
		forEach(cb, thisArg) {
			for (const [k, v] of this._entries) cb.call(thisArg, v, k, this);
		}
		[Symbol.iterator]() {
			return this.entries();
		}
		toString() {
			return this._entries.map(([k, v]) => `${encodeFormComponent(k)}=${encodeFormComponent(v)}`).join("&");
		}
	}

	const DEFAULT_PORTS = { http: "80", https: "443", ws: "80", wss: "443", ftp: "21" };
	const URL_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/(?:([^/?#@]*)@)?(\[[^\]]+\]|[^/?#:]*)(?::([0-9]*))?)?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/;
	const normalizeUrlPath = p => {
		const leading = p.startsWith("/");
		const trailing = p.length > 1 && p.endsWith("/");
		const out = [];
		for (const seg of p.split("/")) {
			if (!seg || seg === ".") continue;
			if (seg === "..") out.pop();
			else out.push(seg);
		}
		return `${leading ? "/" : ""}${out.join("/")}${trailing && out.length > 0 ? "/" : ""}` || (leading ? "/" : "");
	};

	class URL {
		constructor(input, base) {
			const raw = String(input);
			let resolved = raw;
			if (base !== undefined) {
				const b = base instanceof URL ? base : new URL(String(base));
				if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
					if (raw.startsWith("//")) resolved = `${b.protocol}${raw}`;
					else if (raw.startsWith("/")) resolved = `${b.origin === "null" ? `${b.protocol}//` : b.origin}${raw}`;
					else if (raw.startsWith("?")) resolved = `${b.origin === "null" ? `${b.protocol}//` : b.origin}${b.pathname}${raw}`;
					else if (raw.startsWith("#")) resolved = `${b.href.split("#")[0]}${raw}`;
					else {
						const dir = b.pathname.slice(0, b.pathname.lastIndexOf("/") + 1);
						resolved = `${b.origin === "null" ? `${b.protocol}//` : b.origin}${dir}${raw}`;
					}
				}
			}
			const m = URL_RE.exec(resolved);
			if (!m) throw new TypeError(`Invalid URL: ${raw}`);
			const scheme = m[1].toLowerCase();
			this.protocol = `${scheme}:`;
			const auth = m[2] ?? "";
			const colonIdx = auth.indexOf(":");
			this.username = colonIdx === -1 ? auth : auth.slice(0, colonIdx);
			this.password = colonIdx === -1 ? "" : auth.slice(colonIdx + 1);
			this.hostname = (m[3] ?? "").toLowerCase();
			const rawPort = m[4] ?? "";
			this.port = DEFAULT_PORTS[scheme] === rawPort ? "" : rawPort;
			const hasAuthority = resolved.slice(this.protocol.length).startsWith("//");
			this.pathname = hasAuthority ? normalizeUrlPath(m[5] || "/") : m[5] || "";
			this._search = m[6] !== undefined && m[6] !== "" ? `?${m[6]}` : "";
			this.hash = m[7] !== undefined && m[7] !== "" ? `#${m[7]}` : "";
			this._params = new URLSearchParams(this._search);
			this._params._onChange = () => {
				const qs = this._params.toString();
				this._search = qs ? `?${qs}` : "";
			};
		}
		get host() {
			return this.port ? `${this.hostname}:${this.port}` : this.hostname;
		}
		set host(v) {
			const s = String(v);
			const idx = s.lastIndexOf(":");
			if (idx !== -1 && !s.endsWith("]")) {
				this.hostname = s.slice(0, idx).toLowerCase();
				this.port = s.slice(idx + 1);
			} else {
				this.hostname = s.toLowerCase();
				this.port = "";
			}
		}
		get origin() {
			return this.hostname ? `${this.protocol}//${this.host}` : "null";
		}
		get search() {
			return this._search;
		}
		set search(v) {
			const s = String(v ?? "");
			const clean = s.startsWith("?") ? s.slice(1) : s;
			this._search = clean ? `?${clean}` : "";
			const next = new URLSearchParams(clean);
			this._params._entries = next._entries;
		}
		get searchParams() {
			return this._params;
		}
		get href() {
			const auth = this.username || this.password ? `${this.username}${this.password ? `:${this.password}` : ""}@` : "";
			const authority = this.hostname || this.protocol === "file:" ? `//${auth}${this.host}` : "";
			return `${this.protocol}${authority}${this.pathname}${this._search}${this.hash}`;
		}
		toString() {
			return this.href;
		}
		toJSON() {
			return this.href;
		}
		static canParse(input, base) {
			try {
				new URL(input, base);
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

	const timeOrigin = Date.now() - rawPerformanceNow();
	const performance = Object.freeze({
		timeOrigin,
		now: () => rawPerformanceNow(),
	});

	const crypto = Object.freeze({
		getRandomValues(typedArray) {
			if (!ArrayBuffer.isView(typedArray) || typedArray instanceof DataView || typedArray instanceof Float32Array || typedArray instanceof Float64Array) {
				throw new DOMException("The provided value is not an integer TypedArray.", "TypeMismatchError");
			}
			return rawRandomBytes(typedArray);
		},
		randomUUID() {
			const bytes = rawRandomBytes(new Uint8Array(16));
			bytes[6] = (bytes[6] & 0x0f) | 0x40;
			bytes[8] = (bytes[8] & 0x3f) | 0x80;
			const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
			return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
		},
		subtle: Object.freeze({
			async digest(algorithm, data) {
				const name = (typeof algorithm === "string" ? algorithm : algorithm?.name ?? "").toUpperCase();
				const bytes = toUint8Array(data);
				if (!bytes) throw new TypeError("crypto.subtle.digest() expects an ArrayBuffer or ArrayBufferView");
				try {
					return rawHash(name, bytes);
				} catch (err) {
					if (err instanceof RangeError) throw err;
					throw new DOMException(err?.message ?? `Unsupported digest algorithm: ${name}`, "NotSupportedError");
				}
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
				const bytes = toUint8Array(keyData);
				if (!bytes) throw new TypeError("importKey() raw keyData expects an ArrayBuffer or ArrayBufferView");
				return Object.freeze({
					type: "secret",
					extractable: Boolean(extractable),
					algorithm: Object.freeze({ name: "HMAC", hash: Object.freeze({ name: hashName }), length: bytes.byteLength * 8 }),
					usages: Object.freeze(Array.from(keyUsages ?? [])),
					_rawKey: new Uint8Array(bytes),
				});
			},
			async sign(algorithm, key, data) {
				const algName = (typeof algorithm === "string" ? algorithm : algorithm?.name ?? "").toUpperCase();
				if (algName !== "HMAC" || !key?._rawKey) {
					throw new DOMException(`Unsupported sign algorithm in V8 sandbox: ${algName}`, "NotSupportedError");
				}
				const bytes = toUint8Array(data);
				if (!bytes) throw new TypeError("crypto.subtle.sign() expects an ArrayBuffer or ArrayBufferView");
				return rawHmac(key.algorithm.hash.name, key._rawKey, bytes);
			},
			async verify(algorithm, key, signature, data) {
				const expected = new Uint8Array(await crypto.subtle.sign(algorithm, key, data));
				const actual = toUint8Array(signature);
				if (!actual || actual.length !== expected.length) return false;
				let diff = 0;
				for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ actual[i];
				return diff === 0;
			},
		}),
	});

	// ─── Global Buffer (shared by node:buffer) ─────────────────────────────────

	const bufEncoder = new TextEncoder();
	const bufDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
	const fromHex = str => {
		const clean = str.length % 2 === 0 ? str : str.slice(0, -1);
		const out = new Uint8Array(clean.length / 2);
		for (let i = 0; i < out.length; i++) {
			const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
			if (Number.isNaN(byte)) return out.subarray(0, i);
			out[i] = byte;
		}
		return out;
	};
	const toHex = bytes => {
		let out = "";
		for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
		return out;
	};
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
				if (enc === "utf8" || enc === "utf-8") bytes = bufEncoder.encode(value);
				else if (enc === "hex") bytes = fromHex(value);
				else if (enc === "base64") bytes = Uint8Array.fromBase64(value, { lastChunkHandling: "loose" });
				else if (enc === "base64url") bytes = Uint8Array.fromBase64(value, { alphabet: "base64url", lastChunkHandling: "loose" });
				else if (enc === "latin1" || enc === "binary" || enc === "ascii") bytes = fromLatin1(value);
				else throw new TypeError(`Unknown encoding: ${encodingOrOffset}`);
				const out = new Buffer(bytes.length);
				out.set(bytes);
				return out;
			}
			if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
				const off = Number(encodingOrOffset ?? 0);
				const len = length === undefined ? value.byteLength - off : Number(length);
				return new Buffer(value, off, len);
			}
			if (ArrayBuffer.isView(value)) {
				const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
				const out = new Buffer(view.length);
				out.set(view);
				return out;
			}
			if (Array.isArray(value) || (value && typeof value[Symbol.iterator] === "function")) {
				const arr = Array.from(value, v => Number(v) & 0xff);
				const out = new Buffer(arr.length);
				out.set(arr);
				return out;
			}
			throw new TypeError("Buffer.from() expects a string, ArrayBuffer, TypedArray, or iterable");
		}
		static byteLength(value, encoding = "utf8") {
			if (typeof value === "string") return Buffer.from(value, encoding).byteLength;
			if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
				return value.byteLength;
			}
			throw new TypeError("Buffer.byteLength() expects a string, ArrayBuffer, or ArrayBufferView");
		}
		static concat(list, totalLength) {
			const bufs = list.map(item => (item instanceof Uint8Array ? item : Buffer.from(item)));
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
			if (enc === "utf8" || enc === "utf-8") return bufDecoder.decode(slice);
			if (enc === "hex") return toHex(slice);
			if (enc === "base64") return slice.toBase64();
			if (enc === "base64url") return slice.toBase64({ alphabet: "base64url", omitPadding: true });
			if (enc === "latin1" || enc === "binary" || enc === "ascii") return decodeLatin1(slice);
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
			for (const part of parts) {
				let bytes;
				if (part instanceof Blob) bytes = part._bytes;
				else if (typeof part === "string") bytes = bufEncoder.encode(part);
				else {
					bytes = toUint8Array(part);
					if (!bytes) bytes = bufEncoder.encode(String(part));
				}
				chunks.push(bytes);
				total += bytes.byteLength;
			}
			const combined = new Uint8Array(total);
			let off = 0;
			for (const c of chunks) {
				combined.set(c, off);
				off += c.byteLength;
			}
			this._bytes = combined;
			this.type = String(options?.type ?? "").toLowerCase();
		}
		get size() {
			return this._bytes.byteLength;
		}
		slice(start = 0, end = this.size, contentType = "") {
			return new Blob([this._bytes.slice(start, end)], { type: contentType });
		}
		async arrayBuffer() {
			return this._bytes.slice().buffer;
		}
		async bytes() {
			return this._bytes.slice();
		}
		async text() {
			return bufDecoder.decode(this._bytes);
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
			return [...this.entries()].map(([, v]) => v)[Symbol.iterator]();
		}
		forEach(cb, thisArg) {
			for (const [k, v] of this.entries()) cb.call(thisArg, v, k, this);
		}
		[Symbol.iterator]() {
			return this.entries();
		}
	}

	class FormData {
		constructor() {
			this._entries = [];
		}
		append(name, value, filename) {
			const k = String(name);
			let v = value;
			if (value instanceof Blob && !(value instanceof File)) {
				v = new File([value], filename ?? "blob", { type: value.type });
			} else if (!(value instanceof File)) {
				v = String(value);
			}
			this._entries.push([k, v]);
		}
		delete(name) {
			const k = String(name);
			this._entries = this._entries.filter(([ek]) => ek !== k);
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
		has(name) {
			const k = String(name);
			return this._entries.some(([ek]) => ek === k);
		}
		set(name, value, filename) {
			const k = String(name);
			let v = value;
			if (value instanceof Blob && !(value instanceof File)) {
				v = new File([value], filename ?? "blob", { type: value.type });
			} else if (!(value instanceof File)) {
				v = String(value);
			}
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
			return this._entries.map(([k, v]) => [k, v])[Symbol.iterator]();
		}
		keys() {
			return this._entries.map(([k]) => k)[Symbol.iterator]();
		}
		values() {
			return this._entries.map(([, v]) => v)[Symbol.iterator]();
		}
		forEach(cb, thisArg) {
			for (const [k, v] of this._entries) cb.call(thisArg, v, k, this);
		}
		[Symbol.iterator]() {
			return this.entries();
		}
	}

	// ─── Minimal Web Streams + CompressionStream / DecompressionStream ─────────

	class ReadableStream {
		constructor(underlyingSource = {}) {
			this._queue = [];
			this._waiters = [];
			this._closed = false;
			this._errored = false;
			this._error = undefined;
			this._locked = false;
			this._source = underlyingSource;
			this._controller = {
				enqueue: chunk => {
					if (this._closed || this._errored) throw new TypeError("Cannot enqueue into closed/errored stream");
					if (this._waiters.length > 0) {
						this._waiters.shift().resolve({ value: chunk, done: false });
					} else {
						this._queue.push(chunk);
					}
				},
				close: () => {
					if (this._closed || this._errored) return;
					this._closed = true;
					while (this._waiters.length > 0) {
						this._waiters.shift().resolve({ value: undefined, done: true });
					}
				},
				error: err => {
					if (this._closed || this._errored) return;
					this._errored = true;
					this._error = err;
					while (this._waiters.length > 0) {
						this._waiters.shift().reject(err);
					}
				},
			};
			if (typeof underlyingSource?.start === "function") {
				try {
					const r = underlyingSource.start(this._controller);
					if (r && typeof r.then === "function") r.catch(err => this._controller.error(err));
				} catch (err) {
					this._controller.error(err);
				}
			}
		}
		get locked() {
			return this._locked;
		}
		async _readChunk() {
			if (this._queue.length > 0) return { value: this._queue.shift(), done: false };
			if (this._errored) throw this._error;
			if (this._closed) return { value: undefined, done: true };
			if (typeof this._source?.pull === "function") {
				await this._source.pull(this._controller);
				if (this._queue.length > 0) return { value: this._queue.shift(), done: false };
				if (this._errored) throw this._error;
				if (this._closed) return { value: undefined, done: true };
			}
			const { promise, resolve, reject } = Promise.withResolvers();
			this._waiters.push({ resolve, reject });
			return await promise;
		}
		getReader() {
			if (this._locked) throw new TypeError("ReadableStream is locked");
			this._locked = true;
			let released = false;
			return {
				read: async () => {
					if (released) throw new TypeError("Reader has been released");
					return await this._readChunk();
				},
				cancel: async reason => {
					if (released) return;
					await this.cancel(reason);
				},
				releaseLock: () => {
					if (!released) {
						released = true;
						this._locked = false;
					}
				},
			};
		}
		async cancel(reason) {
			if (!this._closed && !this._errored) {
				this._queue.length = 0;
				this._controller.close();
				if (typeof this._source?.cancel === "function") await this._source.cancel(reason);
			}
		}
		pipeThrough(transform) {
			const writer = transform.writable.getWriter();
			const reader = this.getReader();
			(async () => {
				try {
					while (true) {
						const { value, done } = await reader.read();
						if (done) break;
						await writer.write(value);
					}
					await writer.close();
				} catch (err) {
					await writer.abort(err);
				} finally {
					reader.releaseLock();
					writer.releaseLock();
				}
			})();
			return transform.readable;
		}
		async pipeTo(dest) {
			const writer = dest.getWriter();
			const reader = this.getReader();
			try {
				while (true) {
					const { value, done } = await reader.read();
					if (done) break;
					await writer.write(value);
				}
				await writer.close();
			} catch (err) {
				await writer.abort(err);
				throw err;
			} finally {
				reader.releaseLock();
				writer.releaseLock();
			}
		}
		async *[Symbol.asyncIterator]() {
			const reader = this.getReader();
			try {
				while (true) {
					const { value, done } = await reader.read();
					if (done) return;
					yield value;
				}
			} finally {
				reader.releaseLock();
			}
		}
	}

	class WritableStream {
		constructor(underlyingSink = {}) {
			this._sink = underlyingSink;
			this._locked = false;
			this._closed = false;
			this._aborted = false;
		}
		get locked() {
			return this._locked;
		}
		getWriter() {
			if (this._locked) throw new TypeError("WritableStream is locked");
			this._locked = true;
			let released = false;
			return {
				write: async chunk => {
					if (released || this._closed || this._aborted) throw new TypeError("WritableStream cannot accept writes");
					if (typeof this._sink?.write === "function") await this._sink.write(chunk);
				},
				close: async () => {
					if (released || this._closed) return;
					this._closed = true;
					if (typeof this._sink?.close === "function") await this._sink.close();
				},
				abort: async reason => {
					if (released || this._aborted) return;
					this._aborted = true;
					if (typeof this._sink?.abort === "function") await this._sink.abort(reason);
				},
				releaseLock: () => {
					if (!released) {
						released = true;
						this._locked = false;
					}
				},
			};
		}
	}

	class TransformStream {
		constructor(transformer = {}) {
			let readableController;
			this.readable = new ReadableStream({
				start(controller) {
					readableController = controller;
				},
			});
			this.writable = new WritableStream({
				write: async chunk => {
					if (typeof transformer?.transform === "function") {
						await transformer.transform(chunk, readableController);
					} else {
						readableController.enqueue(chunk);
					}
				},
				close: async () => {
					if (typeof transformer?.flush === "function") {
						await transformer.flush(readableController);
					}
					readableController.close();
				},
				abort: reason => {
					readableController.error(reason);
				},
			});
		}
	}

	const makeZlibTransformStream = (format, nativeFn) => {
		const fmt = String(format);
		if (fmt !== "gzip" && fmt !== "deflate" && fmt !== "deflate-raw") {
			throw new TypeError(`Unsupported compression format: ${fmt}`);
		}
		const chunks = [];
		return new TransformStream({
			transform(chunk) {
				const bytes = toUint8Array(chunk);
				if (!bytes) throw new TypeError("Compression/DecompressionStream expects ArrayBuffer or ArrayBufferView chunks");
				chunks.push(bytes.slice());
			},
			flush(controller) {
				const combined = Buffer.concat(chunks);
				chunks.length = 0;
				const out = new Uint8Array(nativeFn(fmt, combined));
				if (out.byteLength > 0) controller.enqueue(out);
			},
		});
	};

	class CompressionStream {
		constructor(format) {
			const ts = makeZlibTransformStream(format, rawZlibCompress);
			this.readable = ts.readable;
			this.writable = ts.writable;
		}
	}

	class DecompressionStream {
		constructor(format) {
			const ts = makeZlibTransformStream(format, rawZlibDecompress);
			this.readable = ts.readable;
			this.writable = ts.writable;
		}
	}

	const queueMicrotask = fn => rawQueueMicrotask(fn);
	const structuredClone = (value, options) => {
		const transfer = options && options.transfer !== undefined ? Array.from(options.transfer) : undefined;
		return rawStructuredClone(value, transfer);
	};
	const setTimeout = (fn, delay = 0, ...args) => rawSetTimer(fn, Number(delay) || 0, false, args);
	const clearTimeout = id => rawClearTimer(Number(id) || 0);
	const setInterval = (fn, delay = 0, ...args) => rawSetTimer(fn, Number(delay) || 0, true, args);
	const clearInterval = id => rawClearTimer(Number(id) || 0);

	Object.assign(globalThis, {
		console: consoleBridge,
		print: logLine,
		log,
		phase,
		env,
		read,
		write,
		tool,
		sh,
		JSONL,
		YAML,
		btoa,
		atob,
		TextEncoder,
		TextDecoder,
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
		ReadableStream,
		WritableStream,
		TransformStream,
		CompressionStream,
		DecompressionStream,
		performance,
		crypto,
		queueMicrotask,
		structuredClone,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		__omp_set_final_expr__: rawSetFinalExpr,
	});

	// Warm up V8 PRNG and stack-trace symbolization before OS sandbox drops FS access.
	void Math.random();
	void new Error().stack;
	return syncPreludes;
};
