/**
 * Host-only Bun APIs (processes, sockets, SQLite, FFI, JSC, and build tools) with lazy loading.
 * No static `bun*` or `node:*` imports are used so browsers and Node can bundle this module.
 */
import { getRegisteredSqliteAdapter, setRegisteredSqliteAdapter } from "./builtin";
import { getRawBun, isBun, isNode, loadBuiltinSync, UnsupportedRuntimeError } from "./detect";
import type {
	BrowserSqliteAdapter,
	BunArchiveConstructor,
	BunBuildFunction,
	BunFile,
	BunImageConstructor,
	BunPluginFunction,
	BunSecretsApi,
	BunServer,
	BunSocket,
	BunSqlConstructor,
	BunSubprocess,
	BunTranspilerConstructor,
	ConnectOptions,
	FileSink,
	ListenOptions,
	ServeOptions,
	ShellTag,
	SqliteDatabase,
	SpawnOptions,
	SyncSubprocess,
	TCPSocketListener,
	WhichOptions,
} from "./types";

const textEncoder = new TextEncoder();

function requireBunProperty<T>(feature: string): T {
	const raw = getRawBun();
	const value: unknown = raw?.[feature];
	if (value === undefined) throw new UnsupportedRuntimeError(`Bun.${feature}`);
	return value as T;
}

function getProcessObject(): Record<string, unknown> | undefined {
	const candidate: unknown = Reflect.get(globalThis, "process");
	if (candidate !== null && (typeof candidate === "object" || typeof candidate === "function")) {
		return candidate as Record<string, unknown>;
	}
	return undefined;
}

// ── stdio ───────────────────────────────────────────────────────────────────

function resolveStdio(kind: "stdin" | "stdout" | "stderr"): BunFile {
	const raw = getRawBun();
	const rawValue: unknown = raw?.[kind];
	if (rawValue !== undefined) return rawValue as BunFile;
	const proc = getProcessObject();
	if (isNode && proc) {
		const stdio: unknown = proc[kind];
		if (stdio !== undefined) return stdio as unknown as BunFile;
	}
	throw new UnsupportedRuntimeError(`Bun.${kind}`);
}

/** Return standard input for the current runtime. */
export function getStdin(): BunFile {
	return resolveStdio("stdin");
}

/** Return standard output for the current runtime. */
export function getStdout(): BunFile {
	return resolveStdio("stdout");
}

/** Return standard error for the current runtime. */
export function getStderr(): BunFile {
	return resolveStdio("stderr");
}

// ── shell and lazy Bun features ─────────────────────────────────────────────

/** Return Bun's `$` shell template tag or throw when unavailable. */
export function getShell(): ShellTag {
	const raw = getRawBun();
	const shell: unknown = raw?.$;
	if (typeof shell !== "function") throw new UnsupportedRuntimeError("Bun.$");
	return shell as ShellTag;
}

/** Return `Bun.secrets` or throw when unavailable. */
export function getSecrets(): BunSecretsApi {
	return requireBunProperty<BunSecretsApi>("secrets");
}

/** Return `Bun.SQL` or throw when unavailable. */
export function getSQL(): BunSqlConstructor {
	return requireBunProperty<BunSqlConstructor>("SQL");
}

/** Return `Bun.Image` or throw when unavailable. */
export function getImage(): BunImageConstructor {
	return requireBunProperty<BunImageConstructor>("Image");
}

/** Return `Bun.Archive` or throw when unavailable. */
export function getArchive(): BunArchiveConstructor {
	return requireBunProperty<BunArchiveConstructor>("Archive");
}

/** Return `Bun.Transpiler` or throw when unavailable. */
export function getTranspiler(): BunTranspilerConstructor {
	return requireBunProperty<BunTranspilerConstructor>("Transpiler");
}

/** Return `Bun.plugin` or throw when unavailable. */
export function getPlugin(): BunPluginFunction {
	return requireBunProperty<BunPluginFunction>("plugin");
}

/** Return `Bun.build` or throw when unavailable. */
export function getBuild(): BunBuildFunction {
	return requireBunProperty<BunBuildFunction>("build");
}

// ── which ───────────────────────────────────────────────────────────────────

interface NodeFsWhichLike {
	constants?: { X_OK?: number; F_OK?: number };
	statSync(path: string): { isFile(): boolean; isDirectory(): boolean };
	accessSync?(path: string, mode?: number): void;
}

interface NodePathWhichLike {
	join(...parts: string[]): string;
	resolve(...parts: string[]): string;
	delimiter?: string;
}

function nodeWhich(command: string, options?: WhichOptions): string | null {
	const fs = loadBuiltinSync<NodeFsWhichLike>("node:fs");
	const pathMod = loadBuiltinSync<NodePathWhichLike>("node:path");
	const proc = getProcessObject();
	const platform = typeof proc?.platform === "string" ? proc.platform : "linux";
	const envValue = proc?.env;
	const env =
		envValue !== null && typeof envValue === "object" ? (envValue as Record<string, string | undefined>) : {};
	const cwdValue: unknown = proc?.cwd;
	const cwd = typeof cwdValue === "function" ? String((cwdValue as () => string).call(proc)) : "/";
	const pathVar = options?.PATH ?? env.PATH ?? env.Path ?? "";
	const baseDir = options?.cwd ?? cwd;
	const executableCheck = (candidate: string): boolean => {
		try {
			if (!fs.statSync(candidate).isFile()) return false;
			if (platform === "win32") return true;
			const xOk = fs.constants?.X_OK ?? 1;
			if (typeof fs.accessSync === "function") {
				fs.accessSync(candidate, xOk);
				return true;
			}
			return true;
		} catch {
			return false;
		}
	};
	if (command.includes("/") || command.includes("\\")) {
		const candidate = pathMod.resolve(baseDir, command);
		return executableCheck(candidate) ? candidate : null;
	}
	const pathEntries = pathVar.split(platform === "win32" ? ";" : ":").filter(Boolean);
	const extensions = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""];
	for (const entry of pathEntries) {
		const directory = pathMod.resolve(baseDir, entry);
		for (const extension of extensions) {
			const candidate = pathMod.join(
				directory,
				platform === "win32" && !command.toLowerCase().endsWith(extension.toLowerCase())
					? command + extension
					: command,
			);
			if (executableCheck(candidate)) return candidate;
		}
	}
	return null;
}

/** Locate an executable on `PATH`, delegating to `Bun.which` on Bun. */
export function which(command: string, options?: WhichOptions): string | null {
	const raw = getRawBun();
	const rawWhich: unknown = raw?.which;
	if (typeof rawWhich === "function") {
		return (rawWhich as (command: string, options?: WhichOptions) => string | null).call(raw, command, options);
	}
	if (isNode) return nodeWhich(command, options);
	throw new UnsupportedRuntimeError("Bun.which");
}

// ── spawn / spawnSync ───────────────────────────────────────────────────────

interface NodeWritableLike {
	write(chunk: string | Uint8Array): boolean;
	end(): void;
	destroy?(): void;
}

interface NodeChildProcessLike {
	pid?: number;
	stdin: NodeWritableLike | null;
	stdout: unknown;
	stderr: unknown;
	kill(signal?: string | number): boolean;
	unref(): void;
	on(event: string, listener: (...args: unknown[]) => void): void;
}

interface NodeChildProcessModuleLike {
	spawn(command: string, args: string[], options: Record<string, unknown>): NodeChildProcessLike;
	spawnSync(
		command: string,
		args: string[],
		options: Record<string, unknown>,
	): {
		status: number | null;
		signal?: string | null;
		stdout?: Uint8Array | string | null;
		stderr?: Uint8Array | string | null;
		error?: Error;
		pid?: number;
	};
}

interface NodeStreamLike {
	Readable: {
		toWeb(stream: unknown): ReadableStream<Uint8Array>;
	};
}

class NodeStdinSink implements FileSink {
	#stream: NodeWritableLike;

	constructor(stream: NodeWritableLike) {
		this.#stream = stream;
	}

	write(chunk: string | Uint8Array): number {
		const bytes = typeof chunk === "string" ? textEncoder.encode(chunk) : chunk;
		this.#stream.write(bytes);
		return bytes.length;
	}

	flush(): number {
		return 0;
	}

	end(): number {
		this.#stream.end();
		return 0;
	}

	close(): void {
		this.#stream.destroy?.();
	}

	start(_options?: { highWaterMark?: number }): FileSink {
		return this;
	}

	ref(): void {}

	unref(): void {}
}

interface NormalizedSpawn {
	args: string[];
	options: SpawnOptions;
}

function normalizeSpawnCommand(
	command: string | string[] | (SpawnOptions & { cmd: string[] }),
	options?: SpawnOptions,
): NormalizedSpawn {
	if (Array.isArray(command)) return { args: command.map(String), options: options ?? {} };
	if (typeof command === "string") return { args: [command], options: options ?? {} };
	const cmdValue: unknown = Reflect.get(command, "cmd");
	const args = Array.isArray(cmdValue) ? cmdValue.map(String) : [];
	return { args, options: { ...command, ...options } };
}

function mapStdioToNode(mode: SpawnOptions["stdin"]): "pipe" | "inherit" | "ignore" | number {
	if (mode === "inherit" || mode === "ignore") return mode;
	if (typeof mode === "number") return mode;
	if (mode === "ipc" || mode === "pipe" || mode === undefined || mode === null) return "pipe";
	return "pipe";
}

function toReadableWeb(stream: unknown): ReadableStream<Uint8Array> | null {
	if (stream === null || stream === undefined) return null;
	const streamMod = loadBuiltinSync<NodeStreamLike>("node:stream");
	return streamMod.Readable.toWeb(stream);
}

function nodeSpawn(
	command: string | string[] | (SpawnOptions & { cmd: string[] }),
	options?: SpawnOptions,
): BunSubprocess {
	const normalized = normalizeSpawnCommand(command, options);
	const [executable, ...args] = normalized.args;
	if (executable === undefined) throw new TypeError("spawn requires a command");
	const opts = normalized.options;
	const childModule = loadBuiltinSync<NodeChildProcessModuleLike>("node:child_process");
	const child = childModule.spawn(executable, args, {
		cwd: opts.cwd,
		env: opts.env,
		stdio: [mapStdioToNode(opts.stdin), mapStdioToNode(opts.stdout), mapStdioToNode(opts.stderr)],
		windowsHide: opts.windowsHide ?? true,
	});
	const stdoutStream = toReadableWeb(child.stdout);
	const stderrStream = toReadableWeb(child.stderr);
	const stdinSink = child.stdin ? new NodeStdinSink(child.stdin) : null;

	let exitCode: number | null = null;
	let signalCode: string | null = null;
	let killed = false;
	const { promise: exited, resolve: resolveExit, reject: rejectExit } = Promise.withResolvers<number>();

	const killProcess = (): void => {
		killed = true;
		try {
			child.kill();
		} catch {
			// Process already exited.
		}
	};

	const proc: BunSubprocess = {
		get pid() {
			return child.pid ?? -1;
		},
		get stdin() {
			return stdinSink;
		},
		get stdout() {
			return stdoutStream;
		},
		get stderr() {
			return stderrStream;
		},
		get exited() {
			return exited;
		},
		get exitCode() {
			return exitCode;
		},
		get signalCode() {
			return signalCode;
		},
		get killed() {
			return killed;
		},
		kill(exitCodeOrSignal?: number | string) {
			killed = true;
			try {
				if (typeof exitCodeOrSignal === "string") child.kill(exitCodeOrSignal);
				else child.kill();
			} catch {
				// Process already exited.
			}
		},
		ref() {},
		unref() {
			child.unref();
		},
		async [Symbol.asyncDispose]() {
			if (exitCode === null) killProcess();
			await exited.catch(() => {});
		},
	};

	child.on("error", (error: unknown) => {
		const err = error instanceof Error ? error : new Error(String(error));
		opts.onExit?.(proc, null, null, err);
		rejectExit(err);
	});
	child.on("exit", (code: unknown, signal: unknown) => {
		exitCode = typeof code === "number" ? code : null;
		signalCode = typeof signal === "string" ? signal : null;
		opts.onExit?.(proc, exitCode, signalCode);
		resolveExit(exitCode ?? 0);
	});
	if (opts.timeout !== undefined && opts.timeout > 0) {
		setTimeout(killProcess, opts.timeout);
	}
	if (opts.signal) {
		if (opts.signal.aborted) killProcess();
		else opts.signal.addEventListener("abort", killProcess, { once: true });
	}
	return proc;
}

/** Spawn a child process, delegating to `Bun.spawn` on Bun and `node:child_process` on Node. */
export function spawn(
	command: string | string[] | (SpawnOptions & { cmd: string[] }),
	options?: SpawnOptions,
): BunSubprocess {
	const raw = getRawBun();
	const rawSpawn: unknown = raw?.spawn;
	if (typeof rawSpawn === "function") {
		const normalized = normalizeSpawnCommand(command, options);
		return (rawSpawn as (cmd: string[], options?: SpawnOptions) => BunSubprocess).call(
			raw,
			normalized.args,
			normalized.options,
		);
	}
	if (isNode) return nodeSpawn(command, options);
	throw new UnsupportedRuntimeError("Bun.spawn");
}

function toUint8Array(value: Uint8Array | string | null | undefined): Uint8Array {
	if (value === null || value === undefined) return new Uint8Array(0);
	if (typeof value === "string") return textEncoder.encode(value);
	return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function nodeSpawnSync(
	command: string | string[] | (SpawnOptions & { cmd: string[] }),
	options?: SpawnOptions,
): SyncSubprocess {
	const normalized = normalizeSpawnCommand(command, options);
	const [executable, ...args] = normalized.args;
	if (executable === undefined) throw new TypeError("spawnSync requires a command");
	const opts = normalized.options;
	const childModule = loadBuiltinSync<NodeChildProcessModuleLike>("node:child_process");
	const result = childModule.spawnSync(executable, args, {
		cwd: opts.cwd,
		env: opts.env,
		stdio: "pipe",
		windowsHide: opts.windowsHide ?? true,
		timeout: opts.timeout,
		killSignal: opts.killSignal,
		maxBuffer: opts.maxBuffer,
	});
	const exitCode = result.status ?? (result.error ? 1 : 0);
	return {
		exitCode,
		success: exitCode === 0,
		stdout: toUint8Array(result.stdout),
		stderr: toUint8Array(result.stderr),
		signalCode: result.signal ?? null,
		error: result.error,
		pid: result.pid ?? -1,
	};
}

/** Spawn a child process synchronously, delegating to `Bun.spawnSync` on Bun and `node:child_process` on Node. */
export function spawnSync(
	command: string | string[] | (SpawnOptions & { cmd: string[] }),
	options?: SpawnOptions,
): SyncSubprocess {
	const raw = getRawBun();
	const rawSpawnSync: unknown = raw?.spawnSync;
	if (typeof rawSpawnSync === "function") {
		const normalized = normalizeSpawnCommand(command, options);
		return (rawSpawnSync as (cmd: string[], options?: SpawnOptions) => SyncSubprocess).call(
			raw,
			normalized.args,
			normalized.options,
		);
	}
	if (isNode) return nodeSpawnSync(command, options);
	throw new UnsupportedRuntimeError("Bun.spawnSync");
}

// ── serve / listen / connect ────────────────────────────────────────────────

/** Start an HTTP/WebSocket server via `Bun.serve`; throws `UnsupportedRuntimeError` when unavailable. */
export function serve<T = unknown>(options: ServeOptions<T>): BunServer<T> {
	const rawServe: unknown = getRawBun()?.serve;
	if (typeof rawServe !== "function") throw new UnsupportedRuntimeError("Bun.serve");
	return (rawServe as (options: ServeOptions<T>) => BunServer<T>).call(getRawBun(), options);
}

/** Listen on a TCP/UDP socket via `Bun.listen`; throws `UnsupportedRuntimeError` when unavailable. */
export function listen<T = undefined>(options: ListenOptions<T>): TCPSocketListener<T> {
	const rawListen: unknown = getRawBun()?.listen;
	if (typeof rawListen !== "function") throw new UnsupportedRuntimeError("Bun.listen");
	return (rawListen as (options: ListenOptions<T>) => TCPSocketListener<T>).call(getRawBun(), options);
}

/** Connect a TCP socket via `Bun.connect`; throws `UnsupportedRuntimeError` when unavailable. */
export function connect<T = undefined>(options: ConnectOptions<T>): Promise<BunSocket<T>> {
	const rawConnect: unknown = getRawBun()?.connect;
	if (typeof rawConnect !== "function") throw new UnsupportedRuntimeError("Bun.connect");
	return (rawConnect as (options: ConnectOptions<T>) => Promise<BunSocket<T>>).call(getRawBun(), options);
}

// ── sqlite ──────────────────────────────────────────────────────────────────

type SqliteDatabaseConstructor = new (filename?: string, options?: Record<string, unknown>) => SqliteDatabase;

interface BunSqliteModule {
	Database: SqliteDatabaseConstructor;
}

/** Register an injectable SQLite adapter (or `null` to clear); returns the previous adapter. */
export function registerSqlite(adapter: BrowserSqliteAdapter | null): BrowserSqliteAdapter | null {
	return setRegisteredSqliteAdapter(adapter);
}

function loadBunSqlite(): BunSqliteModule {
	if (!isBun) throw new UnsupportedRuntimeError("bun:sqlite");
	return loadBuiltinSync<BunSqliteModule>("bun:sqlite");
}

function createAdapterDatabaseConstructor(adapter: BrowserSqliteAdapter): SqliteDatabaseConstructor {
	const target = function SqliteDatabaseAdapter(): void {};
	const proxy = new Proxy(target, {
		construct(_target, args): object {
			const filename = typeof args[0] === "string" ? args[0] : ":memory:";
			const optionsValue = args[1];
			const options =
				optionsValue !== null && typeof optionsValue === "object"
					? (optionsValue as Record<string, unknown>)
					: undefined;
			if (adapter.Database) return new adapter.Database(filename, options);
			return adapter.openDatabase(filename, options);
		},
	});
	return proxy as unknown as SqliteDatabaseConstructor;
}

/** SQLite namespace matching `bun:sqlite` with lazy loading and adapter injection. */
export const sqlite = {
	get isAvailable(): boolean {
		return isBun || getRegisteredSqliteAdapter() !== null;
	},
	get Database(): SqliteDatabaseConstructor {
		const adapter = getRegisteredSqliteAdapter();
		if (adapter) return createAdapterDatabaseConstructor(adapter);
		return loadBunSqlite().Database;
	},
	openDatabase(filename = ":memory:", options?: Record<string, unknown>): SqliteDatabase {
		const adapter = getRegisteredSqliteAdapter();
		if (adapter) return adapter.openDatabase(filename, options);
		const DatabaseCtor = loadBunSqlite().Database;
		return new DatabaseCtor(filename, options);
	},
	registerSqlite,
};

// ── ffi ─────────────────────────────────────────────────────────────────────

interface BunFfiModule {
	dlopen: (...args: unknown[]) => unknown;
	FFIType: Record<string, number>;
	ptr: (...args: unknown[]) => unknown;
	CString: (...args: unknown[]) => unknown;
	toArrayBuffer: (...args: unknown[]) => unknown;
}

function loadBunFfi(): BunFfiModule {
	if (!isBun) throw new UnsupportedRuntimeError("bun:ffi");
	return loadBuiltinSync<BunFfiModule>("bun:ffi");
}

/** FFI namespace matching `bun:ffi` with lazy loading. */
export const ffi = {
	isAvailable: isBun,
	get dlopen(): (...args: unknown[]) => unknown {
		return loadBunFfi().dlopen;
	},
	get FFIType(): Record<string, number> {
		return loadBunFfi().FFIType;
	},
	get ptr(): (...args: unknown[]) => unknown {
		return loadBunFfi().ptr;
	},
	get CString(): (...args: unknown[]) => unknown {
		return loadBunFfi().CString;
	},
	get toArrayBuffer(): (...args: unknown[]) => unknown {
		return loadBunFfi().toArrayBuffer;
	},
};

// ── jsc ─────────────────────────────────────────────────────────────────────

interface BunJscModule {
	serialize(value: unknown, options?: { binaryType?: string }): Uint8Array | ArrayBuffer | SharedArrayBuffer;
	deserialize(value: ArrayBufferLike | ArrayBufferView): unknown;
	memoryUsage(): Record<string, unknown>;
	heapStats(): Record<string, unknown>;
	profile?(fn: (...args: unknown[]) => unknown, sampleInterval?: number, ...args: unknown[]): unknown;
	startSamplingProfiler?(directory?: string, sampleInterval?: number): void;
	samplingProfilerStackTraces?(): unknown;
}

function loadBunJsc(): BunJscModule {
	if (!isBun) throw new UnsupportedRuntimeError("bun:jsc");
	return loadBuiltinSync<BunJscModule>("bun:jsc");
}

const BIGINT_MARKER_KEY = "__ohmy_pi_jsc_bigint__";

/** Pure-JS JSC serialize fallback for tests and non-Bun runtimes. */
export function fallbackJscSerialize(value: unknown, _options?: { binaryType?: string }): Uint8Array {
	const cloned = typeof structuredClone === "function" ? structuredClone(value) : value;
	const json = JSON.stringify(cloned, (_key, item: unknown) => {
		if (typeof item === "bigint") return { [BIGINT_MARKER_KEY]: item.toString() };
		return item === undefined ? null : item;
	});
	return textEncoder.encode(json ?? "null");
}

/** Pure-JS JSC deserialize fallback for tests and non-Bun runtimes. */
export function fallbackJscDeserialize(value: ArrayBufferLike | ArrayBufferView): unknown {
	let bytes: Uint8Array;
	if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
	else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	else {
		const buffer: ArrayBufferLike = value;
		bytes = new Uint8Array(buffer);
	}
	const text = new TextDecoder().decode(bytes);
	return JSON.parse(text, (_key, item: unknown) => {
		if (item !== null && typeof item === "object") {
			const marker: unknown = Reflect.get(item, BIGINT_MARKER_KEY);
			if (typeof marker === "string") return BigInt(marker);
		}
		return item;
	});
}

function fallbackJscMemoryUsage(): Record<string, number> {
	const proc = getProcessObject();
	const memoryUsage: unknown = proc?.memoryUsage;
	if (typeof memoryUsage === "function") {
		const usage: unknown = (memoryUsage as () => unknown).call(proc);
		if (usage !== null && typeof usage === "object") {
			const result: Record<string, number> = {};
			for (const key in usage) {
				const value: unknown = Reflect.get(usage, key);
				if (typeof value === "number") result[key] = value;
			}
			return result;
		}
	}
	return { rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 };
}

function fallbackJscHeapStats(): Record<string, unknown> {
	return { objectTypeCounts: {}, objectTypeKB: {}, ...fallbackJscMemoryUsage() };
}

/** JSC serialization/heap namespace matching `bun:jsc` with JSON fallbacks off Bun. */
export const jsc = {
	get isAvailable(): boolean {
		return isBun;
	},
	serialize(value: unknown, options?: { binaryType?: string }): Uint8Array | ArrayBuffer | SharedArrayBuffer {
		if (isBun) return loadBunJsc().serialize(value, options);
		return fallbackJscSerialize(value, options);
	},
	deserialize(value: ArrayBufferLike | ArrayBufferView): unknown {
		if (isBun) return loadBunJsc().deserialize(value);
		return fallbackJscDeserialize(value);
	},
	memoryUsage(): Record<string, unknown> {
		if (isBun) return loadBunJsc().memoryUsage();
		return fallbackJscMemoryUsage();
	},
	heapStats(): Record<string, unknown> {
		if (isBun) return loadBunJsc().heapStats();
		return fallbackJscHeapStats();
	},
	profile<T extends (...args: unknown[]) => unknown>(fn: T, sampleInterval?: number, ...args: unknown[]): unknown {
		const mod = loadBunJsc();
		if (typeof mod.profile !== "function") throw new UnsupportedRuntimeError("bun:jsc.profile");
		return mod.profile(fn, sampleInterval, ...args);
	},
	startSamplingProfiler(directory?: string, sampleInterval?: number): void {
		const mod = loadBunJsc();
		if (typeof mod.startSamplingProfiler !== "function") {
			throw new UnsupportedRuntimeError("bun:jsc.startSamplingProfiler");
		}
		mod.startSamplingProfiler(directory, sampleInterval);
	},
	samplingProfilerStackTraces(): unknown {
		const mod = loadBunJsc();
		if (typeof mod.samplingProfilerStackTraces !== "function") {
			throw new UnsupportedRuntimeError("bun:jsc.samplingProfilerStackTraces");
		}
		return mod.samplingProfilerStackTraces();
	},
};
