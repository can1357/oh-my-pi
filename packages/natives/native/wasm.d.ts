/** Accepted inputs for initializing the universal WebAssembly N-API loader. */
export type WasmSource = WebAssembly.Module | ArrayBuffer | ArrayBufferView | Response | URL | string;

/** Initialized N-API bindings exposed by the `wasm32-wasip1` build. */
export type WasmBindings = Record<string, unknown> & { __napiBindingTarget: "wasm32-wasip1" };

/** Independent WebAssembly instance handle returned by `createWasmInstance`. */
export interface WasmInstanceHandle {
	exports: WasmBindings;
	memory: WebAssembly.Memory;
	dispose(): void;
}

/** Options for configuring the pure-JS WASI Preview 1 shim. */
export interface WasiShimOptions {
	/** Process arguments exposed through `args_get`/`args_sizes_get`. */
	args?: readonly string[];
	/** Environment variables exposed through `environ_get`/`environ_sizes_get`. */
	env?: Record<string, string | undefined>;
	/** Standard-input bytes consumed by `fd_read` on fd 0. */
	stdin?: string | Uint8Array;
	/** Optional callback invoked for each `fd_write` chunk on stdout/stderr. */
	onWrite?: (fd: number, text: string) => void;
}

/** Self-contained WASI Preview 1 shim usable in browsers, Workers, Node, and Bun. */
export interface WasiShim {
	/** Import entries for the `wasi_snapshot_preview1` module. */
	readonly wasiImport: Record<string, (...args: unknown[]) => number>;
	/** Return `{ wasi_snapshot_preview1 }` for `WebAssembly.Imports`. */
	getImportObject(): { wasi_snapshot_preview1: Record<string, (...args: unknown[]) => number> };
	/** Bind the instance and run `_initialize` once when the module is reactor-style. */
	initialize(instance: { exports?: Record<string, unknown> }): { exports?: Record<string, unknown> };
	/** Bind the instance and run `_start` once, returning the WASI exit code. */
	start(instance: { exports?: Record<string, unknown> }): number;
	/** Exit code recorded by `proc_exit`, or 0. */
	getExitCode(): number;
	/** Decode captured output for fd 1 (stdout) or fd 2 (stderr). */
	getOutput(fd: number): string;
	/** The bound WebAssembly memory, or `null` before binding. */
	getMemory(): WebAssembly.Memory | null;
}

/** WASI Preview 1 errno values returned by the shim. */
export declare const WASI_ERRNO: Readonly<Record<string, number>>;

/** Thrown by the WASI shim's `proc_exit` import to unwind out of WebAssembly. */
export class WasiExitError extends Error {
	code: number;
	constructor(code: number);
}

/** Create a self-contained WASI Preview 1 import shim with in-memory stdio and no filesystem preopens. */
export function createWasiShim(options?: WasiShimOptions): WasiShim;

/** Initialize the singleton WebAssembly module asynchronously, deduplicating concurrent calls. */
export function initWasm(source?: WasmSource): Promise<WasmBindings>;

/** Initialize the singleton WebAssembly module synchronously from a module or bytes. */
export function initWasmSync(source?: WebAssembly.Module | ArrayBuffer | ArrayBufferView): WasmBindings;

/** Create an independent WebAssembly instance with its own memory and emnapi context. */
export function createWasmInstance(source?: WasmSource): Promise<WasmInstanceHandle>;

/** Return the initialized singleton bindings, or `null` before initialization. */
export function getWasmBindings(): WasmBindings | null;

/** True once the singleton WebAssembly module has been initialized. */
export function isWasmLoaded(): boolean;

/** Dispose the singleton WebAssembly instance and its emnapi context. */
export function disposeWasm(): void;
