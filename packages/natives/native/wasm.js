import { instantiateNapiModule, instantiateNapiModuleSync } from "@emnapi/core";
import { asyncWork, tsfn } from "@emnapi/core/plugins";
import { createContext } from "@emnapi/runtime";

/**
 * Universal pure-ESM loader for the `pi_natives.wasm32-wasip1.wasm` N-API
 * module. It has no top-level `node:*` (or `bun`) imports, so browser
 * bundlers can bundle it unchanged; Node/Bun builtins are reached lazily only
 * when a `file:` URL source is read on disk.
 */

const WASM_TARGET = "wasm32-wasip1";
const WASM_FILENAME = "pi_natives.wasm32-wasip1.wasm";
const DEFAULT_WASM_URL = new URL(`./${WASM_FILENAME}`, import.meta.url);

/** WASI Preview 1 errno values used by the in-process shim. */
export const WASI_ERRNO = Object.freeze({
	SUCCESS: 0,
	ACCES: 2,
	AGAIN: 6,
	BADF: 8,
	EXIST: 20,
	FAULT: 21,
	FBIG: 22,
	INVAL: 28,
	IO: 29,
	ISDIR: 31,
	NAMETOOLONG: 37,
	NOENT: 44,
	NOMEM: 48,
	NOSPC: 51,
	NOSYS: 52,
	NOTDIR: 54,
	NOTEMPTY: 55,
	NOTSOCK: 57,
	NOTSUP: 58,
	OVERFLOW: 61,
	PERM: 63,
	PIPE: 64,
	ROFS: 69,
	SPIPE: 70,
	TIMEDOUT: 73,
	XDEV: 75,
	NOTCAPABLE: 76,
});

/** Thrown by the WASI shim's `proc_exit` import to unwind out of WebAssembly. */
export class WasiExitError extends Error {
	/**
	 * @param {number} code
	 */
	constructor(code) {
		super(`WASI process exited with code ${code}`);
		this.name = "WasiExitError";
		this.code = code;
	}
}

// WASI filetype constants (preview1).
const FILETYPE_CHARACTER_DEVICE = 2;
// WASI rights bitmask: all preview1 rights for stdio descriptors.
const RIGHTS_ALL = 0x1fffffff;

const K_INSTANCE = Symbol("kInstance");
const K_SET_MEMORY = Symbol("kSetMemory");

/**
 * @typedef {object} WasiShimOptions
 * @property {readonly string[]} [args]
 * @property {Record<string, string | undefined>} [env]
 * @property {string | Uint8Array} [stdin]
 * @property {(fd: number, text: string) => void} [onWrite]
 */

/**
 * @typedef {object} WasiShim
 * @property {Record<string, (...args: unknown[]) => number>} wasiImport
 * @property {() => { wasi_snapshot_preview1: Record<string, (...args: unknown[]) => number> }} getImportObject
 * @property {(instance: { exports?: Record<string, unknown> }) => { exports?: Record<string, unknown> }} initialize
 * @property {(instance: { exports?: Record<string, unknown> }) => number} start
 * @property {() => number} getExitCode
 * @property {(fd: number) => string} getOutput
 * @property {() => WebAssembly.Memory | null} getMemory
 */

function defaultArgs() {
	const proc = globalThis.process;
	if (proc && Array.isArray(proc.argv)) return proc.argv.slice(1);
	return [WASM_FILENAME];
}

function defaultEnv() {
	const proc = globalThis.process;
	if (proc && proc.env && typeof proc.env === "object") {
		/** @type {Record<string, string>} */
		const env = {};
		for (const [key, value] of Object.entries(proc.env)) {
			if (typeof value === "string") env[key] = value;
		}
		return env;
	}
	return {};
}

function encodeUtf8(text) {
	return new TextEncoder().encode(text);
}

function toBytes(value) {
	if (value == null) return new Uint8Array(0);
	if (typeof value === "string") return encodeUtf8(value);
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	return new Uint8Array(0);
}

function toNumber(value) {
	return typeof value === "bigint" ? Number(value) : Number(value ?? 0);
}

function nowRealtimeNs() {
	return Date.now() * 1_000_000;
}

function nowMonotonicMs() {
	if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
	return Date.now();
}

function nowMonotonicNs() {
	return nowMonotonicMs() * 1_000_000;
}

function waitSyncMs(ms) {
	if (!(ms > 0)) return;
	if (typeof SharedArrayBuffer === "function" && typeof Atomics === "object" && typeof Atomics.wait === "function") {
		try {
			const view = new Int32Array(new SharedArrayBuffer(4));
			let remaining = ms;
			while (remaining > 0) {
				const chunk = Math.min(remaining, 50);
				const started = nowMonotonicMs();
				Atomics.wait(view, 0, 0, chunk);
				const elapsed = nowMonotonicMs() - started;
				remaining -= elapsed > 0 ? elapsed : chunk;
			}
			return;
		} catch {
			// Atomics.wait is disallowed on browser main threads; fall through.
		}
	}
	const deadline = nowMonotonicMs() + ms;
	while (nowMonotonicMs() < deadline) {
		// Busy-wait: synchronous WASI has no event-loop yield point.
	}
}

/**
 * Create a self-contained WASI Preview 1 import shim suitable for browsers,
 * Workers, Node, and Bun. No filesystem preopens are exposed: standard I/O is
 * in-memory, clocks use Web/Node time APIs, and random bytes come from
 * `crypto.getRandomValues`.
 *
 * @param {WasiShimOptions} [options]
 * @returns {WasiShim}
 */
export function createWasiShim(options = {}) {
	const args = Array.from(options.args ?? defaultArgs());
	const envEntries = Object.entries(options.env ?? defaultEnv())
		.filter(([, value]) => typeof value === "string")
		.map(([key, value]) => `${key}=${value}`);
	const stdinBytes = toBytes(options.stdin);
	const state = {
		/** @type {WebAssembly.Memory | null} */
		memory: null,
		/** @type {{ exports?: Record<string, unknown> } | null} */
		instance: null,
		initialized: false,
		started: false,
		exitCode: 0,
		stdinOffset: 0,
		/** @type {Uint8Array[]} */
		stdoutChunks: [],
		/** @type {Uint8Array[]} */
		stderrChunks: [],
		stdoutBytes: 0,
		stderrBytes: 0,
	};

	const MAX_CAPTURED_BYTES = 1024 * 1024;
	const decoder = new TextDecoder("utf-8");

	function getBuffer() {
		const memory = state.memory;
		if (!memory) throw new Error("WASI memory is not initialized");
		return memory.buffer;
	}

	function dataView() {
		return new DataView(getBuffer());
	}

	function uint8() {
		return new Uint8Array(getBuffer());
	}

	function writeU32(ptr, value) {
		dataView().setUint32(ptr >>> 0, value >>> 0, true);
	}

	function writeU64(ptr, value) {
		dataView().setBigUint64(ptr >>> 0, BigInt(Math.trunc(value)), true);
	}

	function readU32(ptr) {
		return dataView().getUint32(ptr >>> 0, true);
	}

	function readU64(ptr) {
		return Number(dataView().getBigUint64(ptr >>> 0, true));
	}

	function capture(fd, bytes) {
		if (bytes.byteLength === 0) return;
		const target = fd === 2 ? state.stderrChunks : state.stdoutChunks;
		const sizeKey = fd === 2 ? "stderrBytes" : "stdoutBytes";
		const room = MAX_CAPTURED_BYTES - state[sizeKey];
		if (room > 0) {
			const copy = bytes.byteLength <= room ? bytes.slice() : bytes.slice(0, room);
			target.push(copy);
			state[sizeKey] += copy.byteLength;
		}
		if (typeof options.onWrite === "function") {
			options.onWrite(fd, decoder.decode(bytes));
		}
	}

	function readPath(ptr, len) {
		return decoder.decode(uint8().subarray(ptr >>> 0, (ptr >>> 0) + (len >>> 0)));
	}

	const wasiImport = {
		args_get(argvPtr, argvBufPtr) {
			let bufPtr = argvBufPtr >>> 0;
			for (let i = 0; i < args.length; i++) {
				writeU32((argvPtr >>> 0) + i * 4, bufPtr);
				const bytes = encodeUtf8(args[i]);
				uint8().set(bytes, bufPtr);
				uint8()[bufPtr + bytes.byteLength] = 0;
				bufPtr += bytes.byteLength + 1;
			}
			return WASI_ERRNO.SUCCESS;
		},
		args_sizes_get(argcPtr, argvBufSizePtr) {
			let size = 0;
			for (const arg of args) size += encodeUtf8(arg).byteLength + 1;
			writeU32(argcPtr, args.length);
			writeU32(argvBufSizePtr, size);
			return WASI_ERRNO.SUCCESS;
		},
		environ_get(environPtr, environBufPtr) {
			let bufPtr = environBufPtr >>> 0;
			for (let i = 0; i < envEntries.length; i++) {
				writeU32((environPtr >>> 0) + i * 4, bufPtr);
				const bytes = encodeUtf8(envEntries[i]);
				uint8().set(bytes, bufPtr);
				uint8()[bufPtr + bytes.byteLength] = 0;
				bufPtr += bytes.byteLength + 1;
			}
			return WASI_ERRNO.SUCCESS;
		},
		environ_sizes_get(countPtr, bufSizePtr) {
			let size = 0;
			for (const entry of envEntries) size += encodeUtf8(entry).byteLength + 1;
			writeU32(countPtr, envEntries.length);
			writeU32(bufSizePtr, size);
			return WASI_ERRNO.SUCCESS;
		},
		clock_res_get(clockId, resPtr) {
			const id = clockId >>> 0;
			if (id > 3) return WASI_ERRNO.INVAL;
			writeU64(resPtr, 1_000_000);
			return WASI_ERRNO.SUCCESS;
		},
		clock_time_get(clockId, _precision, timePtr) {
			const id = clockId >>> 0;
			if (id === 0) {
				writeU64(timePtr, nowRealtimeNs());
				return WASI_ERRNO.SUCCESS;
			}
			if (id === 1 || id === 2 || id === 3) {
				writeU64(timePtr, nowMonotonicNs());
				return WASI_ERRNO.SUCCESS;
			}
			return WASI_ERRNO.INVAL;
		},
		fd_advise(fd, _offset, _len, _advice) {
			return fd >= 0 && fd <= 2 ? WASI_ERRNO.SUCCESS : WASI_ERRNO.BADF;
		},
		fd_allocate(fd, _offset, _len) {
			return fd >= 0 && fd <= 2 ? WASI_ERRNO.NOTSUP : WASI_ERRNO.BADF;
		},
		fd_close(fd) {
			return fd >= 0 && fd <= 2 ? WASI_ERRNO.SUCCESS : WASI_ERRNO.BADF;
		},
		fd_datasync(fd) {
			return fd >= 0 && fd <= 2 ? WASI_ERRNO.SUCCESS : WASI_ERRNO.BADF;
		},
		fd_fdstat_get(fd, bufPtr) {
			if (fd < 0 || fd > 2) return WASI_ERRNO.BADF;
			const dv = dataView();
			const ptr = bufPtr >>> 0;
			dv.setUint8(ptr, FILETYPE_CHARACTER_DEVICE);
			dv.setUint16(ptr + 2, 0, true);
			dv.setBigUint64(ptr + 8, BigInt(RIGHTS_ALL), true);
			dv.setBigUint64(ptr + 16, BigInt(RIGHTS_ALL), true);
			return WASI_ERRNO.SUCCESS;
		},
		fd_fdstat_set_flags(fd, _flags) {
			return fd >= 0 && fd <= 2 ? WASI_ERRNO.SUCCESS : WASI_ERRNO.BADF;
		},
		fd_filestat_get(fd, bufPtr) {
			if (fd < 0 || fd > 2) return WASI_ERRNO.BADF;
			const dv = dataView();
			const ptr = bufPtr >>> 0;
			dv.setBigUint64(ptr, 0n, true);
			dv.setBigUint64(ptr + 8, 0n, true);
			dv.setUint8(ptr + 16, FILETYPE_CHARACTER_DEVICE);
			dv.setBigUint64(ptr + 24, 1n, true);
			dv.setBigUint64(ptr + 32, 0n, true);
			dv.setBigUint64(ptr + 40, 0n, true);
			dv.setBigUint64(ptr + 48, 0n, true);
			dv.setBigUint64(ptr + 56, 0n, true);
			return WASI_ERRNO.SUCCESS;
		},
		fd_filestat_set_size(fd, _size) {
			return fd >= 0 && fd <= 2 ? WASI_ERRNO.NOTSUP : WASI_ERRNO.BADF;
		},
		fd_filestat_set_times(fd, _atim, _mtim, _fstFlags) {
			return fd >= 0 && fd <= 2 ? WASI_ERRNO.SUCCESS : WASI_ERRNO.BADF;
		},
		fd_pread(fd, _iovs, _iovsLen, _offset, nreadPtr) {
			if (fd >= 0 && fd <= 2) {
				writeU32(nreadPtr, 0);
				return WASI_ERRNO.SPIPE;
			}
			return WASI_ERRNO.BADF;
		},
		fd_prestat_get(fd, _bufPtr) {
			void fd;
			return WASI_ERRNO.BADF;
		},
		fd_prestat_dir_name(fd, _pathPtr, _pathLen) {
			void fd;
			return WASI_ERRNO.BADF;
		},
		fd_pwrite(fd, _iovs, _iovsLen, _offset, nwrittenPtr) {
			if (fd >= 0 && fd <= 2) {
				writeU32(nwrittenPtr, 0);
				return WASI_ERRNO.SPIPE;
			}
			return WASI_ERRNO.BADF;
		},
		fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
			if (fd !== 0) return WASI_ERRNO.BADF;
			const dv = dataView();
			const memoryBytes = uint8();
			let total = 0;
			for (let i = 0; i < iovsLen; i++) {
				const entry = (iovsPtr >>> 0) + i * 8;
				const bufPtr = dv.getUint32(entry, true);
				const bufLen = dv.getUint32(entry + 4, true);
				if (state.stdinOffset >= stdinBytes.byteLength) break;
				const available = stdinBytes.byteLength - state.stdinOffset;
				const count = Math.min(bufLen, available);
				if (count > 0) {
					memoryBytes.set(stdinBytes.subarray(state.stdinOffset, state.stdinOffset + count), bufPtr);
					state.stdinOffset += count;
					total += count;
				}
				if (count < bufLen) break;
			}
			writeU32(nreadPtr, total);
			return WASI_ERRNO.SUCCESS;
		},
		fd_readdir(fd, _bufPtr, _bufLen, _cookie, _bufusedPtr) {
			void fd;
			return WASI_ERRNO.BADF;
		},
		fd_seek(fd, _offset, _whence, newoffsetPtr) {
			if (fd >= 0 && fd <= 2) {
				writeU64(newoffsetPtr, 0);
				return WASI_ERRNO.SPIPE;
			}
			return WASI_ERRNO.BADF;
		},
		fd_sync(fd) {
			return fd >= 0 && fd <= 2 ? WASI_ERRNO.SUCCESS : WASI_ERRNO.BADF;
		},
		fd_tell(fd, offsetPtr) {
			if (fd >= 0 && fd <= 2) {
				writeU64(offsetPtr, 0);
				return WASI_ERRNO.SPIPE;
			}
			return WASI_ERRNO.BADF;
		},
		fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
			if (fd !== 1 && fd !== 2) return WASI_ERRNO.BADF;
			const dv = dataView();
			const memoryBytes = uint8();
			let total = 0;
			for (let i = 0; i < iovsLen; i++) {
				const entry = (iovsPtr >>> 0) + i * 8;
				const bufPtr = dv.getUint32(entry, true);
				const bufLen = dv.getUint32(entry + 4, true);
				if (bufLen === 0) continue;
				const chunk = memoryBytes.subarray(bufPtr, bufPtr + bufLen);
				capture(fd, chunk);
				total += bufLen;
			}
			writeU32(nwrittenPtr, total);
			return WASI_ERRNO.SUCCESS;
		},
		path_create_directory(dirfd, pathPtr, pathLen) {
			void readPath(pathPtr, pathLen);
			return dirfd >= 0 && dirfd <= 2 ? WASI_ERRNO.NOTCAPABLE : WASI_ERRNO.BADF;
		},
		path_filestat_get(dirfd, _flags, pathPtr, pathLen, _bufPtr) {
			void readPath(pathPtr, pathLen);
			return dirfd >= 0 && dirfd <= 2 ? WASI_ERRNO.NOTCAPABLE : WASI_ERRNO.BADF;
		},
		path_filestat_set_times(dirfd, _flags, pathPtr, pathLen, _atim, _mtim, _fstFlags) {
			void readPath(pathPtr, pathLen);
			return dirfd >= 0 && dirfd <= 2 ? WASI_ERRNO.NOTCAPABLE : WASI_ERRNO.BADF;
		},
		path_link(oldFd, _oldFlags, oldPathPtr, oldPathLen, newFd, newPathPtr, newPathLen) {
			void readPath(oldPathPtr, oldPathLen);
			void readPath(newPathPtr, newPathLen);
			if (oldFd < 0 || oldFd > 2 || newFd < 0 || newFd > 2) return WASI_ERRNO.BADF;
			return WASI_ERRNO.NOTCAPABLE;
		},
		path_open(dirfd, _dirflags, pathPtr, pathLen, _oflags, _fsRightsBase, _fsRightsInheriting, _fdflags, fdPtr) {
			void readPath(pathPtr, pathLen);
			if (fdPtr) writeU32(fdPtr, 0xffffffff);
			return dirfd >= 0 && dirfd <= 2 ? WASI_ERRNO.NOTCAPABLE : WASI_ERRNO.BADF;
		},
		path_readlink(dirfd, pathPtr, pathLen, bufPtr, bufLen, bufusedPtr) {
			void readPath(pathPtr, pathLen);
			void bufPtr;
			void bufLen;
			if (bufusedPtr) writeU32(bufusedPtr, 0);
			return dirfd >= 0 && dirfd <= 2 ? WASI_ERRNO.NOTCAPABLE : WASI_ERRNO.BADF;
		},
		path_remove_directory(dirfd, pathPtr, pathLen) {
			void readPath(pathPtr, pathLen);
			return dirfd >= 0 && dirfd <= 2 ? WASI_ERRNO.NOTCAPABLE : WASI_ERRNO.BADF;
		},
		path_rename(oldFd, oldPathPtr, oldPathLen, newFd, newPathPtr, newPathLen) {
			void readPath(oldPathPtr, oldPathLen);
			void readPath(newPathPtr, newPathLen);
			if (oldFd < 0 || oldFd > 2 || newFd < 0 || newFd > 2) return WASI_ERRNO.BADF;
			return WASI_ERRNO.NOTCAPABLE;
		},
		path_symlink(oldPathPtr, oldPathLen, dirfd, newPathPtr, newPathLen) {
			void readPath(oldPathPtr, oldPathLen);
			void readPath(newPathPtr, newPathLen);
			return dirfd >= 0 && dirfd <= 2 ? WASI_ERRNO.NOTCAPABLE : WASI_ERRNO.BADF;
		},
		path_unlink_file(dirfd, pathPtr, pathLen) {
			void readPath(pathPtr, pathLen);
			return dirfd >= 0 && dirfd <= 2 ? WASI_ERRNO.NOTCAPABLE : WASI_ERRNO.BADF;
		},
		poll_oneoff(inPtr, outPtr, nsubscriptions, neventsPtr) {
			if (nsubscriptions === 0) return WASI_ERRNO.INVAL;
			const inputDv = dataView();
			const inputBase = inPtr >>> 0;
			const outputBase = outPtr >>> 0;
			/** @type {{ index: number; userdata: bigint; type: number; error: number }[]} */
			const subscriptions = [];
			let minWaitMs = Number.POSITIVE_INFINITY;
			for (let i = 0; i < nsubscriptions; i++) {
				const base = inputBase + i * 48;
				const userdata = inputDv.getBigUint64(base, true);
				const type = inputDv.getUint8(base + 8);
				if (type === 0) {
					const clockId = inputDv.getUint32(base + 16, true);
					const timeoutNs = Number(inputDv.getBigUint64(base + 24, true));
					const flags = inputDv.getUint16(base + 40, true);
					const now = clockId === 0 ? nowRealtimeNs() : nowMonotonicNs();
					const deadlineNs = (flags & 1) !== 0 ? timeoutNs : now + timeoutNs;
					const waitNs = Math.max(0, deadlineNs - now);
					if (waitNs < minWaitMs) minWaitMs = waitNs;
					subscriptions.push({ index: i, userdata, type, error: WASI_ERRNO.SUCCESS });
				} else if (type === 1 || type === 2) {
					const fd = inputDv.getUint32(base + 16, true);
					const error = fd >= 0 && fd <= 2 ? WASI_ERRNO.SUCCESS : WASI_ERRNO.BADF;
					minWaitMs = 0;
					subscriptions.push({ index: i, userdata, type, error });
				} else {
					minWaitMs = 0;
					subscriptions.push({ index: i, userdata, type, error: WASI_ERRNO.INVAL });
				}
			}
			if (Number.isFinite(minWaitMs) && minWaitMs > 0) waitSyncMs(minWaitMs / 1_000_000);
			const outputDv = dataView();
			for (const sub of subscriptions) {
				const base = outputBase + sub.index * 32;
				outputDv.setBigUint64(base, sub.userdata, true);
				outputDv.setUint16(base + 8, sub.error, true);
				outputDv.setUint8(base + 10, sub.type);
				outputDv.setBigUint64(base + 16, 0n, true);
				outputDv.setUint16(base + 24, 0, true);
			}
			writeU32(neventsPtr, subscriptions.length);
			return WASI_ERRNO.SUCCESS;
		},
		proc_exit(code) {
			state.exitCode = code >>> 0;
			throw new WasiExitError(state.exitCode);
		},
		random_get(bufPtr, bufLen) {
			const bytes = uint8().subarray(bufPtr >>> 0, (bufPtr >>> 0) + (bufLen >>> 0));
			const cryptoApi = globalThis.crypto;
			if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
				for (let offset = 0; offset < bytes.byteLength; offset += 65_536) {
					cryptoApi.getRandomValues(bytes.subarray(offset, Math.min(bytes.byteLength, offset + 65_536)));
				}
			} else {
				for (let i = 0; i < bytes.byteLength; i++) bytes[i] = Math.floor(Math.random() * 256);
			}
			return WASI_ERRNO.SUCCESS;
		},
		sched_yield() {
			return WASI_ERRNO.SUCCESS;
		},
		sock_accept(_fd, _flags, newFdPtr) {
			void newFdPtr;
			return WASI_ERRNO.NOTSOCK;
		},
		sock_recv(_fd, _riDataPtr, _riDataLen, _riFlags, _roDataLenPtr, _roFlagsPtr) {
			return WASI_ERRNO.NOTSOCK;
		},
		sock_send(_fd, _siDataPtr, _siDataLen, _siFlags, _soDataLenPtr) {
			return WASI_ERRNO.NOTSOCK;
		},
		sock_shutdown(_fd, _how) {
			return WASI_ERRNO.NOTSOCK;
		},
	};

	function bindMemory(memory) {
		if (memory) state.memory = memory;
		runInitialize();
	}

	function bindInstance(instance) {
		if (instance) {
			state.instance = instance;
			const memory = instance.exports?.memory;
			if (memory) state.memory = memory;
		}
		runInitialize();
	}

	function runInitialize() {
		if (state.initialized || !state.instance) return;
		const init = state.instance.exports?._initialize;
		if (typeof init !== "function") {
			state.initialized = true;
			return;
		}
		state.initialized = true;
		try {
			init();
		} catch (err) {
			if (!(err instanceof WasiExitError)) throw err;
		}
	}

	/** @type {WasiShim & { [K_INSTANCE]?: unknown; [K_SET_MEMORY]: (memory: WebAssembly.Memory) => void }} */
	const shim = {
		wasiImport,
		getImportObject() {
			return { wasi_snapshot_preview1: wasiImport };
		},
		initialize(instance) {
			bindInstance(instance);
			return instance;
		},
		start(instance) {
			bindInstance(instance);
			if (!state.started) {
				state.started = true;
				const startFn = instance?.exports?._start;
				if (typeof startFn === "function") {
					try {
						startFn();
					} catch (err) {
						if (!(err instanceof WasiExitError)) throw err;
					}
				}
			}
			return state.exitCode;
		},
		getExitCode() {
			return state.exitCode;
		},
		getOutput(fd) {
			const chunks = fd === 2 ? state.stderrChunks : state.stdoutChunks;
			return decoder.decode(concatChunks(chunks));
		},
		getMemory() {
			return state.memory;
		},
		[K_INSTANCE]: undefined,
		[K_SET_MEMORY](memory) {
			const instance = shim[K_INSTANCE];
			if (instance && !state.instance) state.instance = /** @type {{ exports?: Record<string, unknown> }} */ (instance);
			bindMemory(memory);
		},
	};

	return shim;
}

/**
 * Concatenate captured output chunks without relying on Node's Buffer.
 * @param {Uint8Array[]} chunks
 * @returns {Uint8Array}
 */
function concatChunks(chunks) {
	let length = 0;
	for (const chunk of chunks) length += chunk.byteLength;
	const joined = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return joined;
}

function stampBindings(bindings) {
	const target = /** @type {Record<string, unknown>} */ (bindings ?? {});
	try {
		Object.defineProperty(target, "__napiBindingTarget", {
			value: WASM_TARGET,
			enumerable: true,
			configurable: true,
			writable: false,
		});
	} catch {
		target.__napiBindingTarget = WASM_TARGET;
	}
	return /** @type {WasmBindings} */ (target);
}

/**
 * @typedef {Record<string, unknown> & { __napiBindingTarget: "wasm32-wasip1" }} WasmBindings
 */

function isModule(value) {
	return typeof WebAssembly !== "undefined" && value instanceof WebAssembly.Module;
}

function isBytes(value) {
	return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function isResponseLike(value) {
	return typeof Response !== "undefined" && value instanceof Response;
}

function sourceToUrl(source) {
	if (source instanceof URL) return source;
	if (typeof source !== "string") return null;
	try {
		return new URL(source, import.meta.url);
	} catch {
		return null;
	}
}

/**
 * Lazily read a `file:` URL in Node/Bun without static `node:*` imports so
 * browser bundlers leave the path untouched and browser-targeted builds do not
 * pull in Node builtins.
 * @param {URL} url
 * @returns {Promise<Uint8Array>}
 */
async function readFileUrl(url) {
	const proc = globalThis.process;
	const getBuiltin = proc && typeof proc.getBuiltinModule === "function" ? proc.getBuiltinModule.bind(proc) : null;
	if (getBuiltin) {
		const fsPromises = getBuiltin("node:fs/promises");
		if (fsPromises && typeof fsPromises.readFile === "function") {
			const bytes = await fsPromises.readFile(url);
			return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
		}
	}
	const { readFile } = await import(/* webpackIgnore: true */ /* @vite-ignore */ "node:fs/promises");
	const bytes = await readFile(url);
	return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function readFileUrlSync(url) {
	const proc = globalThis.process;
	if (!proc || typeof proc.getBuiltinModule !== "function") {
		throw new Error(
			`initWasmSync() cannot read ${url} synchronously in this environment; pass WebAssembly.Module or wasm bytes instead.`,
		);
	}
	const fs = proc.getBuiltinModule("node:fs");
	const bytes = fs.readFileSync(url);
	return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

/**
 * Resolve any accepted wasm source to a precompiled module or raw bytes that
 * `@emnapi/core` can instantiate, normalizing URLs, Responses, and `file:` I/O.
 * @param {unknown} source
 * @returns {Promise<WebAssembly.Module | ArrayBuffer | ArrayBufferView>}
 */
async function resolveSource(source) {
	const input = source ?? DEFAULT_WASM_URL;
	if (isModule(input)) return /** @type {WebAssembly.Module} */ (input);
	if (isBytes(input)) return /** @type {ArrayBuffer | ArrayBufferView} */ (input);
	if (isResponseLike(input)) return await /** @type {Response} */ (input).arrayBuffer();
	const url = sourceToUrl(input);
	if (!url) throw new TypeError(`Unsupported pi_natives WebAssembly source: ${String(input)}`);
	if (url.protocol === "file:") {
		return readFileUrl(url);
	}
	if (typeof fetch === "function") {
		const response = await fetch(url);
		if (!response.ok) {
			throw new Error(`Failed to fetch pi_natives WebAssembly from ${url.href}: HTTP ${response.status}`);
		}
		return await response.arrayBuffer();
	}
	// Some hosts (e.g. VS Code webviews) expose fetch lazily; without it we cannot reach the URL.
	throw new TypeError(`Cannot fetch pi_natives WebAssembly from ${url.href} in this environment`);
}

function resolveSourceSync(source) {
	if (isModule(source)) return /** @type {WebAssembly.Module} */ (source);
	if (isBytes(source)) return /** @type {ArrayBuffer | ArrayBufferView} */ (source);
	const url = sourceToUrl(source);
	if (url && url.protocol === "file:") return readFileUrlSync(url);
	throw new TypeError(
		"initWasmSync() accepts a WebAssembly.Module, ArrayBuffer, or ArrayBufferView; use initWasm() for URLs and Responses.",
	);
}

// `--import-memory` builds (napi-build 2.7) import `env.memory`; allocate the
// module's declared minimum pages when its bytes are available, otherwise a
// generous 128 MiB fallback, always with a 4 GiB growth ceiling.
const DEFAULT_INITIAL_MEMORY_PAGES = 2048;
const MAXIMUM_MEMORY_PAGES = 65536;

function toUint8View(value) {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	return null;
}

function readUleb128(bytes, state) {
	let result = 0;
	let shift = 0;
	for (;;) {
		if (state.pos >= bytes.length) throw new Error("truncated LEB128");
		const byte = bytes[state.pos++];
		result += (byte & 0x7f) * 2 ** shift;
		if ((byte & 0x80) === 0) return result;
		shift += 7;
		if (shift > 49) throw new Error("invalid LEB128");
	}
}

function skipWasmName(bytes, state) {
	state.pos += readUleb128(bytes, state);
	if (state.pos > bytes.length) throw new Error("truncated wasm name");
}

function skipWasmValType(bytes, state) {
	const code = bytes[state.pos++];
	if (code === 0x63 || code === 0x64) readUleb128(bytes, state);
}

function skipWasmLimits(bytes, state) {
	const flags = readUleb128(bytes, state);
	readUleb128(bytes, state);
	if (flags & 0x01) readUleb128(bytes, state);
}

/**
 * Read the declared minimum page count of the first imported memory in a
 * wasm binary's import section. Returns `null` when the bytes are not a wasm
 * module or the import section cannot be decoded; callers fall back to a
 * conservative allocation.
 * @param {unknown} value
 * @returns {number | null}
 */
function parseDeclaredMemoryInitialPages(value) {
	const bytes = toUint8View(value);
	if (!bytes || bytes.length < 8) return null;
	if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) return null;
	const state = { pos: 8 };
	try {
		while (state.pos < bytes.length) {
			const sectionId = bytes[state.pos++];
			const sectionSize = readUleb128(bytes, state);
			const sectionEnd = state.pos + sectionSize;
			if (sectionId === 2) {
				const count = readUleb128(bytes, state);
				for (let index = 0; index < count; index++) {
					skipWasmName(bytes, state);
					skipWasmName(bytes, state);
					const kind = bytes[state.pos++];
					if (kind === 0) {
						readUleb128(bytes, state);
					} else if (kind === 1) {
						skipWasmValType(bytes, state);
						skipWasmLimits(bytes, state);
					} else if (kind === 2) {
						const flags = readUleb128(bytes, state);
						const minimum = readUleb128(bytes, state);
						return flags & 0x04 ? null : minimum;
					} else if (kind === 3) {
						skipWasmValType(bytes, state);
						state.pos++; // mutability
					} else if (kind === 4) {
						state.pos++; // attribute
						readUleb128(bytes, state);
					} else {
						return null;
					}
				}
				return null;
			}
			if (sectionId !== 0 && sectionId !== 1) return null;
			state.pos = sectionEnd;
		}
	} catch {
		return null;
	}
	return null;
}

function requiredInitialMemoryPages(input) {
	if (isModule(input)) return DEFAULT_INITIAL_MEMORY_PAGES;
	const declared = parseDeclaredMemoryInitialPages(input);
	return declared != null && declared > 0 ? declared : DEFAULT_INITIAL_MEMORY_PAGES;
}

function createLinearMemory(initialPages) {
	return new WebAssembly.Memory({ initial: initialPages, maximum: MAXIMUM_MEMORY_PAGES });
}

/**
 * Build the `@emnapi/core` instantiate options. N-API wasm builds import
 * `napi_*`/`emnapi_*` symbols from `env` (the napi-rs emnapi archive layout),
 * so merge those import modules into `env` and attach the linear memory.
 * @param {unknown} context
 * @param {WasiShim} wasi
 * @param {WebAssembly.Memory} memory
 */
function createInstantiateOptions(context, wasi, memory) {
	return {
		context,
		filename: WASM_FILENAME,
		plugins: [asyncWork, tsfn],
		wasi,
		beforeInit({ instance }) {
			// napi-rs wasm builds expose one `__napi_register__*` initializer per
			// symbol; run them before emnapi calls `napi_register_wasm_v1`.
			for (const name of Object.keys(instance.exports)) {
				if (name.startsWith("__napi_register__")) instance.exports[name]();
			}
		},
		overwriteImports(importObject) {
			importObject.env = {
				...importObject.env,
				...importObject.napi,
				...importObject.emnapi,
				memory,
			};
			return importObject;
		},
	};
}

/**
 * @param {unknown} result
 * @param {WasiShim} wasi
 * @param {unknown} context
 */
function buildHandle(result, wasi, context) {
	const addonModule = result?.napiModule ?? result?.addonModule ?? result;
	const bindings = stampBindings(addonModule?.exports);
	const usedInstance = result?.usedInstance ?? result?.instance;
	const memory = usedInstance?.exports?.memory ?? result?.instance?.exports?.memory ?? wasi.getMemory();
	let disposed = false;
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		try {
			addonModule?.PThread?.terminateAllThreads?.();
		} catch {
			// Teardown is best-effort.
		}
		try {
			context?.destroy?.();
		} catch {
			// Teardown is best-effort.
		}
	};
	return { bindings, memory, dispose, addonModule, context };
}

/** @type {{ bindings: WasmBindings; memory: WebAssembly.Memory | null; dispose: () => void; addonModule: unknown; context: unknown } | null} */
let singleton = null;
/** @type {Promise<WasmBindings> | null} */
let initPromise = null;

/**
 * Initialize the singleton `pi_natives.wasm32-wasip1` instance asynchronously.
 * Concurrent calls share one instantiation. Accepts a precompiled
 * `WebAssembly.Module`, bytes, a `Response`, or a URL/string; the default is
 * `./pi_natives.wasm32-wasip1.wasm` next to this module.
 * @param {WebAssembly.Module | ArrayBuffer | ArrayBufferView | Response | URL | string} [source]
 * @returns {Promise<WasmBindings>}
 */
export function initWasm(source) {
	if (singleton) return Promise.resolve(singleton.bindings);
	if (initPromise) return initPromise;
	const promise = (async () => {
		try {
			const wasmInput = await resolveSource(source);
			const wasi = createWasiShim();
			const memory = createLinearMemory(requiredInitialMemoryPages(wasmInput));
			const context = createContext();
			try {
				const result = await instantiateNapiModule(wasmInput, createInstantiateOptions(context, wasi, memory));
				const handle = buildHandle(result, wasi, context);
				singleton = handle;
				return handle.bindings;
			} catch (err) {
				try {
					context.destroy();
				} catch {
					// Ignore context teardown errors while reporting the original failure.
				}
				throw err;
			}
		} finally {
			if (initPromise === promise) initPromise = null;
		}
	})();
	initPromise = promise;
	return promise;
}

/**
 * Initialize the singleton `pi_natives.wasm32-wasip1` instance synchronously.
 * Accepts a precompiled `WebAssembly.Module`, `ArrayBuffer`, or
 * `ArrayBufferView`; on Node/Bun a default `file:` source may also be read
 * synchronously.
 * @param {WebAssembly.Module | ArrayBuffer | ArrayBufferView} [source]
 * @returns {WasmBindings}
 */
export function initWasmSync(source) {
	if (singleton) return singleton.bindings;
	const wasmInput = resolveSourceSync(source ?? DEFAULT_WASM_URL);
	const wasi = createWasiShim();
	const memory = createLinearMemory(requiredInitialMemoryPages(wasmInput));
	const context = createContext();
	try {
		const result = instantiateNapiModuleSync(wasmInput, createInstantiateOptions(context, wasi, memory));
		const handle = buildHandle(result, wasi, context);
		singleton = handle;
		return handle.bindings;
	} catch (err) {
		try {
			context.destroy();
		} catch {
			// Ignore context teardown errors while reporting the original failure.
		}
		throw err;
	}
}

/**
 * Create an independent `pi_natives.wasm32-wasip1` instance with its own
 * WebAssembly memory and emnapi context.
 * @param {WebAssembly.Module | ArrayBuffer | ArrayBufferView | Response | URL | string} [source]
 * @returns {Promise<{ exports: WasmBindings; memory: WebAssembly.Memory; dispose: () => void }>}
 */
export async function createWasmInstance(source) {
	const wasmInput = await resolveSource(source);
	const wasi = createWasiShim();
	const memory = createLinearMemory(requiredInitialMemoryPages(wasmInput));
	const context = createContext();
	try {
		const result = await instantiateNapiModule(wasmInput, createInstantiateOptions(context, wasi, memory));
		const handle = buildHandle(result, wasi, context);
		if (!handle.memory) throw new Error("pi_natives.wasm32-wasip1 did not expose or import WebAssembly memory");
		return {
			exports: handle.bindings,
			memory: handle.memory,
			dispose: handle.dispose,
		};
	} catch (err) {
		try {
			context.destroy();
		} catch {
			// Ignore context teardown errors while reporting the original failure.
		}
		throw err;
	}
}

/** Return the initialized singleton bindings, or `null` before initialization. */
export function getWasmBindings() {
	return singleton ? singleton.bindings : null;
}

/** True once the singleton WebAssembly module has been initialized. */
export function isWasmLoaded() {
	return singleton !== null;
}

/** Dispose the singleton WebAssembly instance and its emnapi context. */
export function disposeWasm() {
	if (!singleton) return;
	const handle = singleton;
	singleton = null;
	initPromise = null;
	handle.dispose();
}
