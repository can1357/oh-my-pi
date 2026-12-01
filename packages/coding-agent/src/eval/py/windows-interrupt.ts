/**
 * Cell interrupts for Python kernels on Windows.
 *
 * Bun's `Subprocess.kill("SIGINT")` is libuv's `uv_process_kill` there, which
 * calls `TerminateProcess` for every signal it accepts: it ends the kernel and
 * its retained state instead of interrupting the running cell (#20716). The
 * runner cannot read an `interrupt` frame mid-cell either, since a stdin read
 * during a cell deadlocks native-extension imports (`_serve_windows` in
 * `runner.py`). The host instead sets a named auto-reset event; the runner's
 * `_start_windows_interrupt_watcher` thread waits on it and raises SIGINT
 * in-process, which reaches the cell like a console Ctrl+C.
 */
import { dlopen, FFIType } from "bun:ffi";
import { logger } from "@oh-my-pi/pi-utils";

/** Environment variable naming the event to the runner; `runner.py` reads and removes it at startup. */
export const PYTHON_INTERRUPT_EVENT_ENV = "PI_PYTHON_INTERRUPT_EVENT";

/** Win32 `HANDLE`, passed as a pointer-sized integer; `0n` is a failed `CreateEventW`. */
type Handle = bigint;

interface Kernel32 {
	createEvent(name: string): Handle;
	setEvent(handle: Handle): boolean;
	closeHandle(handle: Handle): void;
}

let kernel32: Kernel32 | null | undefined;

function loadKernel32(): Kernel32 | null {
	if (kernel32 !== undefined) return kernel32;
	let lib: Kernel32 | null = null;
	try {
		const { symbols } = dlopen("kernel32.dll", {
			CreateEventW: { args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.u64 },
			SetEvent: { args: [FFIType.u64], returns: FFIType.i32 },
			CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
		});
		lib = {
			// Auto-reset, initially unsignaled: each set wakes the runner's watcher once.
			createEvent: name => symbols.CreateEventW(null, 0, 0, Buffer.from(`${name}\0`, "utf16le")),
			setEvent: handle => symbols.SetEvent(handle) !== 0,
			closeHandle: handle => {
				symbols.CloseHandle(handle);
			},
		};
	} catch (err) {
		logger.warn("Failed to load kernel32 for Python kernel interrupts", {
			error: err instanceof Error ? err.message : String(err),
		});
	}
	kernel32 = lib;
	return lib;
}

/** Named Win32 event that interrupts the cell running in one Python kernel; owned by `PythonKernel`. */
export class WindowsInterruptEvent {
	readonly name: string;
	readonly #kernel32: Kernel32;
	readonly #handle: Handle;
	#closed = false;

	constructor(name: string, kernel32: Kernel32, handle: Handle) {
		this.name = name;
		this.#kernel32 = kernel32;
		this.#handle = handle;
	}

	/** Creates the event, or returns `null` when kernel32 or `CreateEventW` is unavailable. */
	static create(name: string): WindowsInterruptEvent | null {
		const lib = loadKernel32();
		const handle = lib?.createEvent(name) ?? 0n;
		if (!lib || handle === 0n) {
			logger.warn("Failed to create Python kernel interrupt event; interrupted cells will end the kernel", {
				name,
			});
			return null;
		}
		return new WindowsInterruptEvent(name, lib, handle);
	}

	/** Interrupts the cell the runner is executing; the runner ignores it between cells. */
	set(): void {
		if (this.#closed) return;
		if (!this.#kernel32.setEvent(this.#handle)) {
			logger.warn("Failed to set Python kernel interrupt event", { name: this.name });
		}
	}

	/** Releases the host's handle; called once the kernel process has exited. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#kernel32.closeHandle(this.#handle);
	}
}
