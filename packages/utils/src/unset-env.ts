/**
 * Remove variables from this process's environment so no child inherits them.
 *
 * Bun's `delete process.env[name]` only edits the JS object: libc's `environ`
 * (Windows: the process environment block) keeps the variable, and Rust
 * spawners (`std::env::vars_os()`, used by the native shell and PTY) copy it
 * from there. `Bun.spawn` without an explicit `env` uses Bun's launch-time
 * snapshot, which neither edit reaches; pass `env: Bun.env` there.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

/**
 * Delete `names` from `process.env` and from the OS environment.
 *
 * Call before the process starts threads that read the environment: libc's
 * `unsetenv` is not synchronized with concurrent `getenv`.
 *
 * Never throws: when `bun:ffi` or the C library cannot load, only `process.env`
 * changes.
 */
export function unsetEnv(names: readonly string[]): void {
	for (const name of names) delete process.env[name];
	if (process.platform === "win32") unsetWindowsEnv(names);
	else unsetLibcEnv(names);
}

function unsetLibcEnv(names: readonly string[]): void {
	// Darwin: dyld resolves libSystem from the shared cache. Linux: glibc, then musl-style layouts.
	const candidates = process.platform === "darwin" ? ["libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
	for (const candidate of candidates) {
		try {
			const libc = dlopen(candidate, { unsetenv: { args: [FFIType.ptr], returns: FFIType.i32 } });
			try {
				for (const name of names) libc.symbols.unsetenv(ptr(Buffer.from(`${name}\0`)));
			} finally {
				libc.close();
			}
			return;
		} catch {
			// bun:ffi unavailable or this soname missing; try the next candidate.
		}
	}
}

function unsetWindowsEnv(names: readonly string[]): void {
	try {
		const kernel32 = dlopen("kernel32.dll", {
			SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		});
		try {
			// A null value deletes the variable.
			for (const name of names) {
				kernel32.symbols.SetEnvironmentVariableW(ptr(Buffer.from(`${name}\0`, "utf16le")), null);
			}
		} finally {
			kernel32.close();
		}
	} catch {
		// bun:ffi unavailable: only process.env changed.
	}
}
