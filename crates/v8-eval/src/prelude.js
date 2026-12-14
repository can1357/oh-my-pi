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
	utf8EncodeInto: rawUtf8EncodeInto,
	textEncodingName: rawTextEncodingName,
	textDecode: rawTextDecode,
	latin1Decode: rawLatin1Decode,
	yamlParse: rawYamlParse,
	yamlStringify: rawYamlStringify,
	releaseHandle: rawReleaseHandle,
}) => {
	const handleRegistry = new FinalizationRegistry(id => {
		rawReleaseHandle(id);
	});
	const nativeEval = eval;
	const NativeMap = Map;
	const NativeError = Error;
	const arrayIsArray = Array.isArray;
	const arraySlice = Function.prototype.call.bind(Array.prototype.slice);
	const nativeString = String;
	const objectDefineProperty = Object.defineProperty;
	const setHas = Function.prototype.call.bind(Set.prototype.has);
	const mapHas = Function.prototype.call.bind(Map.prototype.has);
	const mapGet = Function.prototype.call.bind(Map.prototype.get);
	const mapSet = Function.prototype.call.bind(Map.prototype.set);
	const mapDelete = Function.prototype.call.bind(Map.prototype.delete);
	const mapEntries = Function.prototype.call.bind(Map.prototype.entries);
	const mapIterNext = Function.prototype.call.bind(Object.getPrototypeOf(new Map().entries()).next);
	const toBase64 = Function.prototype.call.bind(Uint8Array.prototype.toBase64);
	const uint8ArrayFromBase64 = Uint8Array.fromBase64;

	// ─── Value & Read-Option Helpers ───────────────────────────────────────────

	const isNil = value => value === undefined || value === null;
	const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

	const toUint8Array = data => {
		if (data instanceof Uint8Array) return data;
		if (data instanceof ArrayBuffer || data instanceof SharedArrayBuffer) return new Uint8Array(data);
		if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		return null;
	};

	const positionalOptions = (name, args, keys, example) => {
		for (let index = keys.length; index < args.length; index++) {
			if (!isNil(args[index])) {
				throw new TypeError(
					`${name}() accepts at most ${keys.length} positional optional args; got ${args.length}. Pass ${name}(..., ${example}) for named options.`,
				);
			}
		}
		const options = {};
		for (let index = 0; index < keys.length && index < args.length; index++) {
			const value = args[index];
			if (!isNil(value)) options[keys[index]] = value;
		}
		return options;
	};

	const optionsArg = (name, value, rest, keys, example) => {
		if (isNil(value)) return positionalOptions(name, [value, ...rest], keys, example);
		if (isPlainObject(value)) {
			if (rest.some(arg => !isNil(arg))) {
				throw new TypeError(
					`${name}() takes either a single trailing options object like ${example} or positional optional args; do not mix both forms.`,
				);
			}
			return value;
		}
		if (typeof value === "object") {
			const kind = Array.isArray(value) ? "an array" : (value.constructor?.name ?? "object");
			throw new TypeError(
				`${name}() options must be a plain object like ${example}, null/undefined, or positional optional args, not ${kind}.`,
			);
		}
		return positionalOptions(name, [value, ...rest], keys, example);
	};

	// ─── Base64 & UTF-8 TextEncoder / TextDecoder ──────────────────────────────

	const btoa = data => {
		const str = String(data);
		const bytes = new Uint8Array(str.length);
		for (let i = 0; i < str.length; i++) {
			const code = str.charCodeAt(i);
			if (code > 0xff) {
				throw new DOMException(
					"The string to be encoded contains characters outside of the Latin1 range.",
					"InvalidCharacterError",
				);
			}
			bytes[i] = code;
		}
		return toBase64(bytes);
	};

	const atob = encoded => {
		try {
			return rawLatin1Decode(uint8ArrayFromBase64(String(encoded)));
		} catch {
			throw new DOMException("The string to be decoded is not correctly encoded.", "InvalidCharacterError");
		}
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
			return rawUtf8EncodeInto(String(source), destination);
		}
	}

	class TextDecoder {
		constructor(label = "utf-8", options = {}) {
			this.encoding = rawTextEncodingName(String(label));
			this.fatal = Boolean(options?.fatal);
			this.ignoreBOM = Boolean(options?.ignoreBOM);
			this._decoderId = 0;
		}

		decode(input, options = {}) {
			const stream = Boolean(options?.stream);
			const bytes = input === undefined ? new Uint8Array(0) : toUint8Array(input);
			if (!bytes) throw new TypeError("TextDecoder.decode() expects an ArrayBuffer or ArrayBufferView");
			const prevId = this._decoderId;
			const [text, nextId] = rawTextDecode(bytes, this.encoding, this.fatal, this.ignoreBOM, stream, prevId);
			this._decoderId = nextId;
			if (prevId !== nextId) {
				if (prevId !== 0) handleRegistry.unregister(this);
				if (nextId !== 0) handleRegistry.register(this, nextId, this);
			}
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

	const phase = title => rawStatus("phase", String(title));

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
		const { offset, limit } = optionsArg("read", opts, rest, ["offset", "limit"], "{ offset, limit }");
		return await rawUrlRead(String(path), offset, limit);
	};

	const write = async (path, data) => {
		if (typeof data === "string") return await rawUrlWrite(String(path), data, "utf8");
		const bytes = toUint8Array(data);
		if (bytes) {
			const encoded = toBase64(bytes);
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

	const shellQuote = value => {
		const s = nativeString(value);
		let out = "'";
		for (let i = 0; i < s.length; i++) {
			const ch = s[i];
			out += ch === "'" ? "'\\''" : ch;
		}
		return `${out}'`;
	};
	const templateCommand = (strings, values) => {
		let command = strings.raw[0];
		for (let index = 0; index < values.length; index++) {
			const value = values[index];
			let words;
			if (arrayIsArray(value)) {
				words = "";
				for (let j = 0; j < value.length; j++) {
					if (j > 0) words += " ";
					words += shellQuote(value[j]);
				}
			} else {
				words = shellQuote(value);
			}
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
		if (arrayIsArray(command) && arrayIsArray(command.raw)) {
			args = { command: templateCommand(command, rest) };
		} else if (typeof command === "string") {
			args = { ...parseShOptions(rest[0], arraySlice(rest, 1)), command };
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

	const reservedGlobals = new Set();
	const installGlobals = entries => {
		Object.assign(globalThis, entries);
		for (const key of Object.keys(entries)) reservedGlobals.add(key);
	};

	const installedPreludes = new NativeMap();
	const syncPreludes = preludes => {
		if (!arrayIsArray(preludes)) return;
		const desired = new NativeMap();
		const exportOwners = new NativeMap();
		for (let i = 0; i < preludes.length; i++) {
			const prelude = preludes[i];
			if (!prelude || typeof prelude.name !== "string" || typeof prelude.source !== "string") continue;
			if (mapHas(desired, prelude.name)) {
				throw new NativeError(`Duplicate eval prelude name: ${prelude.name}`);
			}
			const rawExports = arrayIsArray(prelude.exports) ? prelude.exports : [];
			const exports = [];
			for (let j = 0; j < rawExports.length; j++) {
				const exported = nativeString(rawExports[j]);
				if (setHas(reservedGlobals, exported)) {
					throw new NativeError(`Eval prelude ${prelude.name} cannot replace reserved global ${exported}`);
				}
				const owner = mapGet(exportOwners, exported);
				if (owner) {
					throw new NativeError(
						owner === prelude.name
							? `Eval prelude ${prelude.name} declares duplicate export ${exported}`
							: `Eval preludes ${owner} and ${prelude.name} both export ${exported}`,
					);
				}
				mapSet(exportOwners, exported, prelude.name);
				objectDefineProperty(exports, j, {
					value: exported,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			}
			mapSet(desired, prelude.name, { name: prelude.name, exports, source: prelude.source });
		}
		const installedIter = mapEntries(installedPreludes);
		for (let step = mapIterNext(installedIter); !step.done; step = mapIterNext(installedIter)) {
			const name = step.value[0];
			const installed = step.value[1];
			const next = mapGet(desired, name);
			let sameExports = next !== undefined && next.exports.length === installed.exports.length;
			if (sameExports) {
				for (let j = 0; j < next.exports.length; j++) {
					if (next.exports[j] !== installed.exports[j]) {
						sameExports = false;
						break;
					}
				}
			}
			if (next && next.source === installed.source && sameExports) {
				continue;
			}
			for (let j = 0; j < installed.exports.length; j++) {
				delete globalThis[installed.exports[j]];
			}
			mapDelete(installedPreludes, name);
		}
		const desiredIter = mapEntries(desired);
		for (let step = mapIterNext(desiredIter); !step.done; step = mapIterNext(desiredIter)) {
			const name = step.value[0];
			const prelude = step.value[1];
			if (mapHas(installedPreludes, name)) continue;
			try {
				nativeEval(`${prelude.source}\n//# sourceURL=[eval-prelude:${name}]`);
				mapSet(installedPreludes, name, prelude);
			} catch (error) {
				for (let j = 0; j < prelude.exports.length; j++) {
					delete globalThis[prelude.exports[j]];
				}
				throw error;
			}
		}
	};

	const defineInternal = (name, value) => {
		Object.defineProperty(globalThis, name, { value, configurable: false, enumerable: false, writable: false });
		reservedGlobals.add(name);
	};
	defineInternal("__omp_prelude__", (name, parameters) => rawCallTool("__prelude__", { name, parameters }));
	defineInternal("__omp_log__", (level, ...args) =>
		rawConsoleLog(level === "warn" || level === "error" ? level : "log", args),
	);
	defineInternal("__omp_call_tool__", (name, args) => rawCallTool(String(name), args ?? {}));
	defineInternal("__omp_options_arg__", optionsArg);

	installGlobals({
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
	for (const key of Object.getOwnPropertyNames(globalThis)) reservedGlobals.add(key);

	// Warm up V8 PRNG and stack-trace symbolization before OS sandbox drops FS access.
	void Math.random();
	void new Error().stack;
	return {
		syncPreludes,
		shared: {
			toUint8Array,
			handleRegistry,
			toBase64,
			uint8ArrayFromBase64,
			installGlobals,
		},
	};
};
