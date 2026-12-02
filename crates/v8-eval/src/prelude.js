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
}) => {
	delete globalThis.WebAssembly;

	const ReflectConstruct = Reflect.construct;
	const ObjectDefineProperty = Object.defineProperty;
	const NativeRangeError = RangeError;
	const FunctionPrototypeCall = Function.prototype.call;
	const uint8ArrayToBase64 = Uint8Array.prototype.toBase64;
	const guardBufferConstructor = (OrigCtor, label) => {
		const handler = Object.create(null);
		handler.construct = (target, args, newTarget) => {
			if (args.length > 1 && args[1] !== undefined) {
				throw new NativeRangeError(
					`${label} options (resizable/growable buffers) are not supported in V8 sandbox`,
				);
			}
			return ReflectConstruct(target, [args[0]], newTarget === Guarded ? target : newTarget);
		};
		const Guarded = new Proxy(OrigCtor, handler);
		try {
			ObjectDefineProperty(Guarded, Symbol.species, { get: () => Guarded, configurable: false });
		} catch {
			// Ignore if non-configurable.
		}
		if (OrigCtor.prototype) {
			ObjectDefineProperty(OrigCtor.prototype, "constructor", {
				value: Guarded,
				writable: false,
				configurable: false,
			});
		}
		return Guarded;
	};

	for (const [name, method] of [
		["ArrayBuffer", "resize"],
		["SharedArrayBuffer", "grow"],
	]) {
		const Orig = globalThis[name];
		if (typeof Orig !== "function") continue;
		if (Orig.prototype && method in Orig.prototype) delete Orig.prototype[method];
		globalThis[name] = guardBufferConstructor(Orig, name);
	}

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

	class TextDecoder {
		constructor(label = "utf-8", options = {}) {
			const norm = String(label).trim().toLowerCase();
			if (norm !== "utf-8" && norm !== "utf8" && norm !== "unicode-1-1-utf-8") {
				throw new RangeError(`TextDecoder in V8 sandbox only supports utf-8 (got ${label})`);
			}
			this.encoding = "utf-8";
			this.fatal = Boolean(options?.fatal);
			this.ignoreBOM = Boolean(options?.ignoreBOM);
		}

		decode(input) {
			if (input === undefined) return "";
			const bytes = toUint8Array(input);
			if (!bytes) throw new TypeError("TextDecoder.decode() expects an ArrayBuffer or ArrayBufferView");
			return rawUtf8Decode(bytes, this.fatal, this.ignoreBOM);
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
		__omp_set_final_expr__: rawSetFinalExpr,
	});

	// Warm up V8 PRNG and stack-trace symbolization before OS sandbox drops FS access.
	void Math.random();
	void new Error().stack;
	return syncPreludes;
};
