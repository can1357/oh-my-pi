/**
 * Set the OS-visible process name (`/proc/self/comm`) so `omp` shows up as
 * `omp` — not `bun` — in `ps`, `pgrep`, `killall`, `top`, `htop`, and systemd.
 *
 * Bun's `process.title` setter only stores the value on the JS side; unlike
 * Node/libuv it never calls `prctl(PR_SET_NAME)`, so the kernel's `comm` stays
 * `bun` and process-name-based tooling can't target omp (and `pkill bun` becomes
 * a footgun that kills every Bun process on the machine). We keep the
 * `process.title` assignment (correct getter, future-proof if Bun ever fixes the
 * setter) and additionally drive `prctl` via `bun:ffi` on Linux, mirroring the
 * libc-FFI pattern in `ttyid.ts` / `terminal-output-guard.ts`.
 *
 * macOS has no clean userspace equivalent for the shebang-run path, so there
 * we only set `process.title`. Windows derives the name from the exec'd file,
 * and there Bun's `process.title` setter is libuv's `SetConsoleTitleW`: every
 * omp child attached to a pane's console (workers, `browser-relay`, servers)
 * would overwrite that pane's tab title, so Windows skips it entirely.
 */
import * as os from "node:os";
import { isMainThread } from "node:worker_threads";
import { ffi } from "./bun/builtin";

/** `prctl(2)` option that sets the calling thread's `comm` name. */
const PR_SET_NAME = 15;

// Each worker has its own module state, just as Linux gives each thread its own `comm` name.
let hasExplicitName = false;

/**
 * Set the JS `process.title` on the main thread (except on Windows) and the
 * calling thread's kernel `comm` name on Linux.
 *
 * Never throws: `bun:ffi` unavailability or a failed syscall degrades silently
 * to the `process.title`-only behavior, so it is safe to call at startup.
 */
export function setProcessName(name: string): void {
	hasExplicitName = true;
	applyProcessName(name);
}

/** Apply a default until the calling thread has explicitly named itself with {@link setProcessName}. */
export function setDefaultProcessName(name: string): void {
	if (hasExplicitName) return;
	applyProcessName(name);
}

function applyProcessName(name: string): void {
	const platform = os.platform();
	if (platform === "win32") return;
	// A worker can change its own `comm`, but `process.title` is shared by the whole process.
	if (isMainThread) {
		try {
			process.title = name;
		} catch {}
	}

	if (platform !== "linux" || !ffi.isAvailable) return;

	// glibc first, then the generic soname for musl-style layouts (see terminal-output-guard.ts).
	for (const soname of ["libc.so.6", "libc.so"]) {
		try {
			const libc = ffi.dlopen(soname, {
				prctl: {
					args: [ffi.FFIType.i32, ffi.FFIType.ptr, ffi.FFIType.u64, ffi.FFIType.u64, ffi.FFIType.u64],
					returns: ffi.FFIType.i32,
				},
			}) as { symbols: { prctl(...args: unknown[]): number }; close(): void };
			try {
				// TASK_COMM_LEN is 16 (name + NUL); the kernel truncates the rest.
				const buf = Buffer.from(`${name}\0`, "utf8");
				libc.symbols.prctl(PR_SET_NAME, ffi.ptr(buf), 0n, 0n, 0n);
			} finally {
				libc.close();
			}
			return;
		} catch {
			// bun:ffi unavailable or this soname missing; try the next candidate.
		}
	}
}
