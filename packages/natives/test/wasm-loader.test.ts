import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import packageJson from "../package.json" with { type: "json" };
import * as browser from "../native/browser.js";
import * as clipboard from "../native/clipboard.browser.js";
import * as desktop from "../native/desktop.browser.js";
import * as filePoll from "../native/file-poll.browser.js";
import * as pathShim from "../native/path.browser.js";
import * as sqliteLocks from "../native/sqlite-locks.browser.js";
import * as vcs from "../native/vcs.browser.js";
import {
	WASI_ERRNO,
	WasiExitError,
	createWasiShim,
	createWasmInstance,
	disposeWasm,
	getWasmBindings,
	initWasm,
	initWasmSync,
	isWasmLoaded,
} from "../native/wasm.js";
import type { WasiShimOptions } from "../native/wasm.js";

const REQUIRED_WASI_IMPORTS = [
	"args_get",
	"args_sizes_get",
	"environ_get",
	"environ_sizes_get",
	"clock_res_get",
	"clock_time_get",
	"fd_advise",
	"fd_allocate",
	"fd_close",
	"fd_datasync",
	"fd_fdstat_get",
	"fd_fdstat_set_flags",
	"fd_filestat_get",
	"fd_filestat_set_size",
	"fd_filestat_set_times",
	"fd_pread",
	"fd_prestat_get",
	"fd_prestat_dir_name",
	"fd_pwrite",
	"fd_read",
	"fd_readdir",
	"fd_seek",
	"fd_sync",
	"fd_tell",
	"fd_write",
	"path_create_directory",
	"path_filestat_get",
	"path_filestat_set_times",
	"path_link",
	"path_open",
	"path_readlink",
	"path_remove_directory",
	"path_rename",
	"path_symlink",
	"path_unlink_file",
	"poll_oneoff",
	"proc_exit",
	"random_get",
	"sched_yield",
	"sock_accept",
	"sock_recv",
	"sock_send",
	"sock_shutdown",
];

function createBoundShim(options?: WasiShimOptions) {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const shim = createWasiShim(options);
	shim.initialize({ exports: { memory } });
	return {
		shim,
		memory,
		view: () => new DataView(memory.buffer),
		bytes: () => new Uint8Array(memory.buffer),
	};
}

function readCString(bytes: Uint8Array, ptr: number): string {
	let end = ptr;
	while (bytes[end] !== 0) end++;
	return new TextDecoder().decode(bytes.subarray(ptr, end));
}

function encodeUleb128(value: number): number[] {
	const bytes: number[] = [];
	let remaining = value;
	do {
		let byte = remaining & 0x7f;
		remaining >>>= 7;
		if (remaining !== 0) byte |= 0x80;
		bytes.push(byte);
	} while (remaining !== 0);
	return bytes;
}

function encodeWasmName(text: string): number[] {
	const encoded = new TextEncoder().encode(text);
	return [...encodeUleb128(encoded.length), ...encoded];
}

function encodeWasmSection(id: number, body: number[]): number[] {
	return [id, ...encodeUleb128(body.length), ...body];
}

function buildMinimalNapiWasm(): Uint8Array {
	const types = encodeWasmSection(1, [
		4,
		0x60,
		1,
		0x7f,
		1,
		0x7f, // malloc: (i32) -> i32
		0x60,
		1,
		0x7f,
		0, // free, emnapi_delete_env: (i32) -> void
		0x60,
		0,
		1,
		0x7f, // emnapi_create_env: () -> i32
		0x60,
		2,
		0x7f,
		0x7f,
		1,
		0x7f, // napi_register_wasm_v1: (i32, i32) -> i32
	]);
	const imports = encodeWasmSection(2, [
		1,
		...encodeWasmName("env"),
		...encodeWasmName("memory"),
		0x02,
		0x00,
		...encodeUleb128(1),
	]);
	const functions = encodeWasmSection(3, [5, 0, 1, 2, 1, 3]);
	const tables = encodeWasmSection(4, [1, 0x70, 0x00, 0x00]);
	const exports = encodeWasmSection(7, [
		6,
		...encodeWasmName("__indirect_function_table"),
		0x01,
		0,
		...encodeWasmName("malloc"),
		0x00,
		0,
		...encodeWasmName("free"),
		0x00,
		1,
		...encodeWasmName("emnapi_create_env"),
		0x00,
		2,
		...encodeWasmName("emnapi_delete_env"),
		0x00,
		3,
		...encodeWasmName("napi_register_wasm_v1"),
		0x00,
		4,
	]);
	const code = encodeWasmSection(10, [
		5,
		4,
		0,
		0x41,
		0x10,
		0x0b, // malloc -> 16
		2,
		0,
		0x0b, // free
		4,
		0,
		0x41,
		0x20,
		0x0b, // emnapi_create_env -> 32
		2,
		0,
		0x0b, // emnapi_delete_env
		4,
		0,
		0x41,
		0x00,
		0x0b, // napi_register_wasm_v1 -> 0
	]);
	return new Uint8Array([
		0x00,
		0x61,
		0x73,
		0x6d,
		0x01,
		0x00,
		0x00,
		0x00,
		...types,
		...imports,
		...functions,
		...tables,
		...exports,
		...code,
	]);
}

function createDeferredResponse() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({
		start(nextController) {
			controller = nextController;
		},
	});
	return {
		response: new Response(stream),
		resolve(bytes: Uint8Array) {
			controller.enqueue(bytes);
			controller.close();
		},
		reject(error: Error) {
			controller.error(error);
		},
	};
}

describe("WASI Preview 1 shim", () => {
	it("exposes every required wasi_snapshot_preview1 import and emnapi hook symbols", () => {
		const { shim } = createBoundShim();
		expect(shim.getImportObject().wasi_snapshot_preview1).toBe(shim.wasiImport);
		for (const name of REQUIRED_WASI_IMPORTS) {
			expect(typeof shim.wasiImport[name]).toBe("function");
		}
		const descriptions = Object.getOwnPropertySymbols(shim).map(symbol => symbol.description);
		expect(descriptions).toContain("kInstance");
		expect(descriptions).toContain("kSetMemory");
	});

	it("writes NUL-terminated args and environment variables to memory", () => {
		const { shim, view, bytes } = createBoundShim({
			args: ["omp", "--wasm"],
			env: { OMP_TEST: "1" },
		});
		expect(shim.wasiImport.args_sizes_get(0, 4)).toBe(WASI_ERRNO.SUCCESS);
		expect(view().getUint32(0, true)).toBe(2);
		expect(view().getUint32(4, true)).toBe("omp\0--wasm\0".length);
		expect(shim.wasiImport.args_get(8, 32)).toBe(WASI_ERRNO.SUCCESS);
		expect(readCString(bytes(), view().getUint32(8, true))).toBe("omp");
		expect(readCString(bytes(), view().getUint32(12, true))).toBe("--wasm");

		expect(shim.wasiImport.environ_sizes_get(16, 20)).toBe(WASI_ERRNO.SUCCESS);
		expect(view().getUint32(16, true)).toBe(1);
		expect(view().getUint32(20, true)).toBe("OMP_TEST=1\0".length);
		expect(shim.wasiImport.environ_get(24, 64)).toBe(WASI_ERRNO.SUCCESS);
		expect(readCString(bytes(), view().getUint32(24, true))).toBe("OMP_TEST=1");
	});

	it("reports realtime and monotonic clocks", () => {
		const { shim, view } = createBoundShim();
		expect(shim.wasiImport.clock_res_get(0, 0)).toBe(WASI_ERRNO.SUCCESS);
		expect(view().getBigUint64(0, true)).toBeGreaterThan(0n);
		const before = BigInt(Date.now() - 2_000) * 1_000_000n;
		expect(shim.wasiImport.clock_time_get(0, 0n, 16)).toBe(WASI_ERRNO.SUCCESS);
		expect(view().getBigUint64(16, true)).toBeGreaterThan(before);
		expect(shim.wasiImport.clock_time_get(1, 0n, 24)).toBe(WASI_ERRNO.SUCCESS);
		expect(shim.wasiImport.clock_time_get(99, 0n, 32)).toBe(WASI_ERRNO.INVAL);
	});

	it("fills random bytes from crypto.getRandomValues", () => {
		const { shim, bytes } = createBoundShim();
		const initial = bytes();
		initial.fill(0xaa, 128, 160);
		expect(shim.wasiImport.random_get(128, 32)).toBe(WASI_ERRNO.SUCCESS);
		const changed = Array.from(bytes().subarray(128, 160)).some(value => value !== 0xaa);
		expect(changed).toBe(true);
	});

	it("reads in-memory stdin and captures stdout/stderr", () => {
		const { shim, view, bytes } = createBoundShim({ stdin: "abc" });
		const dv = view();
		const mem = bytes();
		mem.set(new TextEncoder().encode("hello"), 1000);
		dv.setUint32(1100, 1000, true);
		dv.setUint32(1104, 5, true);
		expect(shim.wasiImport.fd_write(1, 1100, 1, 1200)).toBe(WASI_ERRNO.SUCCESS);
		expect(dv.getUint32(1200, true)).toBe(5);
		expect(shim.getOutput(1)).toBe("hello");

		mem.set(new TextEncoder().encode("oops"), 2000);
		dv.setUint32(2100, 2000, true);
		dv.setUint32(2104, 4, true);
		expect(shim.wasiImport.fd_write(2, 2100, 1, 2200)).toBe(WASI_ERRNO.SUCCESS);
		expect(shim.getOutput(2)).toBe("oops");
		expect(shim.wasiImport.fd_write(9, 2100, 1, 2200)).toBe(WASI_ERRNO.BADF);

		dv.setUint32(3100, 3000, true);
		dv.setUint32(3104, 2, true);
		expect(shim.wasiImport.fd_read(0, 3100, 1, 3200)).toBe(WASI_ERRNO.SUCCESS);
		expect(dv.getUint32(3200, true)).toBe(2);
		expect(new TextDecoder().decode(bytes().subarray(3000, 3002))).toBe("ab");
		dv.setUint32(3104, 8, true);
		expect(shim.wasiImport.fd_read(0, 3100, 1, 3200)).toBe(WASI_ERRNO.SUCCESS);
		expect(dv.getUint32(3200, true)).toBe(1);
		expect(shim.wasiImport.fd_read(0, 3100, 1, 3200)).toBe(WASI_ERRNO.SUCCESS);
		expect(dv.getUint32(3200, true)).toBe(0);
	});

	it("returns WASI errors for unsupported descriptors, paths, and sockets", () => {
		const { shim } = createBoundShim();
		expect(shim.wasiImport.fd_prestat_get(3, 0)).toBe(WASI_ERRNO.BADF);
		expect(shim.wasiImport.fd_readdir(3, 0, 0, 0n, 0)).toBe(WASI_ERRNO.BADF);
		expect(shim.wasiImport.path_open(3, 0, 0, 0, 0, 0n, 0n, 0, 0)).toBe(WASI_ERRNO.BADF);
		expect(shim.wasiImport.path_create_directory(3, 0, 0)).toBe(WASI_ERRNO.BADF);
		expect(shim.wasiImport.sock_accept(0, 0, 0)).toBe(WASI_ERRNO.NOTSOCK);
		expect(shim.wasiImport.sock_shutdown(0, 0)).toBe(WASI_ERRNO.NOTSOCK);
		expect(shim.wasiImport.sched_yield()).toBe(WASI_ERRNO.SUCCESS);
		expect(shim.wasiImport.fd_fdstat_get(1, 100)).toBe(WASI_ERRNO.SUCCESS);
		expect(shim.wasiImport.fd_close(1)).toBe(WASI_ERRNO.SUCCESS);
	});

	it("returns poll_oneoff events for clock and fd subscriptions", () => {
		const { shim, view, bytes } = createBoundShim();
		const dv = view();
		const mem = bytes();
		dv.setBigUint64(4096, 42n, true);
		dv.setUint8(4104, 0); // clock
		dv.setUint32(4112, 1, true); // monotonic clock id
		dv.setBigUint64(4120, 0n, true); // relative timeout 0
		dv.setBigUint64(4128, 0n, true); // precision
		dv.setUint16(4136, 0, true); // flags
		expect(shim.wasiImport.poll_oneoff(4096, 4200, 1, 4300)).toBe(WASI_ERRNO.SUCCESS);
		expect(dv.getUint32(4300, true)).toBe(1);
		expect(dv.getBigUint64(4200, true)).toBe(42n);
		expect(dv.getUint16(4208, true)).toBe(WASI_ERRNO.SUCCESS);
		expect(dv.getUint8(4210)).toBe(0);

		// fd_read subscription on stdin
		mem.fill(0, 4096, 4144);
		dv.setBigUint64(4096, 7n, true);
		dv.setUint8(4104, 1);
		dv.setUint32(4112, 0, true);
		expect(shim.wasiImport.poll_oneoff(4096, 4200, 1, 4300)).toBe(WASI_ERRNO.SUCCESS);
		expect(dv.getBigUint64(4200, true)).toBe(7n);
		expect(dv.getUint8(4210)).toBe(1);
		expect(shim.wasiImport.poll_oneoff(4096, 4200, 0, 4300)).toBe(WASI_ERRNO.INVAL);
	});

	it("throws WasiExitError from proc_exit and records the exit code", () => {
		const { shim } = createBoundShim();
		let thrown: unknown;
		try {
			shim.wasiImport.proc_exit(7);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(WasiExitError);
		expect((thrown as WasiExitError).code).toBe(7);
		expect(shim.getExitCode()).toBe(7);
	});
});

describe("browser entrypoint and wasm loader", () => {
	it("throws actionable pre-init errors and exposes status/enums without loading wasm", () => {
		disposeWasm();
		expect(getWasmBindings()).toBeNull();
		expect(isWasmLoaded()).toBe(false);
		expect(browser.initNativeWasm).toBe(initWasm);
		expect(typeof browser.visibleWidth).toBe("function");
		expect(() => browser.visibleWidth("hello", 4)).toThrow(/initNativeWasm/);
		expect(() => Reflect.construct(browser.DirectoryWatcher, [])).toThrow(/initNativeWasm/);
		expect(String(browser.Encoding.O200kBase)).toBe("O200kBase");
		expect(browser.nativeAddonStatus()).toEqual({
			path: "wasm32-wasip1",
			version: packageJson.version,
			packageVersion: packageJson.version,
			stale: false,
			target: "wasm32-wasip1",
		});
	});

	it("rejects invalid wasm sources and keeps the singleton uninitialized", async () => {
		disposeWasm();
		expect(() => initWasmSync(new Uint8Array([0, 1, 2, 3]))).toThrow();
		expect(getWasmBindings()).toBeNull();
		await expect(initWasm(new Response(new Uint8Array([0, 1, 2, 3])))).rejects.toThrow();
		expect(getWasmBindings()).toBeNull();
		const invalid = Reflect.apply(initWasm, undefined, [42]) as Promise<unknown>;
		await expect(invalid).rejects.toThrow(/Unsupported pi_natives WebAssembly source/);
		disposeWasm();
		expect(isWasmLoaded()).toBe(false);
	});

	it("retries async init with valid bytes after a missing file URL fails", async () => {
		disposeWasm();
		try {
			const missingUrl = new URL(`./missing-${crypto.randomUUID()}.wasm`, import.meta.url);
			await expect(initWasm(missingUrl)).rejects.toMatchObject({ code: "ENOENT" });
			expect(getWasmBindings()).toBeNull();

			const bindings = await initWasm(buildMinimalNapiWasm());
			expect(bindings.__napiBindingTarget).toBe("wasm32-wasip1");
			expect(getWasmBindings()).toBe(bindings);
			expect(isWasmLoaded()).toBe(true);
		} finally {
			disposeWasm();
		}
	});

	it("does not let a rejected stale attempt clear a newer in-flight init promise", async () => {
		disposeWasm();
		const first = createDeferredResponse();
		const second = createDeferredResponse();
		const wasmBytes = buildMinimalNapiWasm();
		try {
			const attemptA = initWasm(first.response);
			const syncBindings = initWasmSync(wasmBytes);
			expect(syncBindings.__napiBindingTarget).toBe("wasm32-wasip1");

			disposeWasm();

			const attemptB = initWasm(second.response);
			first.reject(new Error("stale source failed"));
			await expect(attemptA).rejects.toThrow("stale source failed");

			const attemptC = initWasm(wasmBytes);
			expect(attemptC).toBe(attemptB);

			second.resolve(wasmBytes);
			const [bindingsB, bindingsC] = await Promise.all([attemptB, attemptC]);
			expect(bindingsC).toBe(bindingsB);
		} finally {
			disposeWasm();
		}
	});

	it("avoids installing beforeExit listeners when linear memory allocation fails", async () => {
		disposeWasm();
		const wasmBytes = buildMinimalNapiWasm();
		const before = process.listenerCount("beforeExit");
		const original = Object.getOwnPropertyDescriptor(WebAssembly, "Memory");
		try {
			Object.defineProperty(WebAssembly, "Memory", {
				configurable: true,
				value: function FailingMemory() {
					throw new RangeError("allocation failed");
				},
			});
			await expect(initWasm(wasmBytes)).rejects.toThrow("allocation failed");
			await expect(initWasm(wasmBytes)).rejects.toThrow("allocation failed");
			expect(() => initWasmSync(wasmBytes)).toThrow("allocation failed");
			await expect(createWasmInstance(wasmBytes)).rejects.toThrow("allocation failed");
			expect(process.listenerCount("beforeExit")).toBe(before);
		} finally {
			if (original) Object.defineProperty(WebAssembly, "Memory", original);
			disposeWasm();
		}
	});
});

describe("browser subpath shims", () => {
	it("preserves paths and reports no MSYS temp alias", () => {
		expect(pathShim.expandWindowsLongPath("C:\\PROGRA~1\\x")).toBe("C:\\PROGRA~1\\x");
		expect(pathShim.getWindowsShortPath("C:\\Program Files\\x")).toBe("C:\\Program Files\\x");
		expect(pathShim.msysTmpAlias("/tmp/x")).toBeNull();
	});

	it("uses navigator.clipboard for text and rejects unsupported clipboard operations", async () => {
		const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		const writes: string[] = [];
		try {
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: {
					clipboard: {
						writeText: async (text: string) => {
							writes.push(text);
						},
						readText: async () => "from-browser",
					},
				},
			});
			await clipboard.copyToClipboard("hello");
			expect(writes).toEqual(["hello"]);
			expect(await clipboard.readTextFromClipboard()).toBe("from-browser");
			expect(() => clipboard.readImageFromClipboard()).toThrow(/image/i);

			Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
			expect(() => clipboard.copyToClipboard("x")).toThrow(/navigator\.clipboard\.writeText/);
			expect(() => clipboard.readTextFromClipboard()).toThrow(/navigator\.clipboard\.readText/);
		} finally {
			if (original) Object.defineProperty(globalThis, "navigator", original);
			else Reflect.deleteProperty(globalThis, "navigator");
		}
	});

	it("throws clear desktop-unavailable errors in browsers", () => {
		const call = (fn: unknown) => () => Reflect.apply(fn as (...args: unknown[]) => unknown, undefined, []);
		for (const fn of [
			desktop.createDesktopSession,
			desktop.desktopEscapeStops,
			desktop.forgetDesktopEscapeStops,
			desktop.closeDesktopEventTaps,
			desktop.desktopWindowRoster,
		]) {
			expect(call(fn)).toThrow(/Desktop automation is unavailable in browser environments/);
		}
	});

	it("keeps VCS error predicates and rejects native repository operations", async () => {
		const emptyCherryPick = Object.assign(new Error("already applied"), {
			name: "VcsError",
			code: "EmptyCherryPick",
		});
		expect(vcs.isVcsError(emptyCherryPick)).toBe(true);
		expect(vcs.isEmptyCherryPick(emptyCherryPick)).toBe(true);
		expect(vcs.isVcsError(new Error("plain"))).toBe(false);
		expect(() => vcs.repo("/tmp")).toThrow(/browser environments/i);
		expect(() => vcs.git("/tmp")).toThrow(/browser environments/i);
		expect(() => vcs.joinPatches([])).toThrow(/browser environments/i);
		await expect(vcs.copyGitObjects("/a", "/b")).rejects.toThrow(/browser environments/i);
		await expect(vcs.runPostCheckoutHook("/tmp", "abc")).rejects.toThrow(/browser environments/i);
	});

	it("provides no-op file polling and SQLite lock shims", () => {
		const calls: number[] = [];
		const dispose = filePoll.pollFile("/tmp/file", () => calls.push(1), 50);
		expect(typeof dispose).toBe("function");
		expect(() => dispose()).not.toThrow();
		expect(calls).toEqual([]);
		expect(sqliteLocks.installSqliteLockShim()).toBe(false);
		expect(sqliteLocks.heldFileKind("/tmp/db")).toBeNull();
	});

	it("bundles browser.js cleanly for browser targets", async () => {
		const result = await Bun.build({
			entrypoints: [path.resolve(import.meta.dir, "../native/browser.js")],
			target: "browser",
			format: "esm",
		});
		if (!result.success) {
			throw new Error(`browser bundle failed: ${result.logs.map(log => log.message).join("\n")}`);
		}
		expect(result.success).toBe(true);
		expect(result.outputs.length).toBeGreaterThan(0);
	});
});
