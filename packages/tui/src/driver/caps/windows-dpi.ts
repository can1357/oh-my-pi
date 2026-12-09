/**
 * DPI Windows Terminal rounds its text cell to device pixels at.
 *
 * Native Windows: under ConPTY `GetConsoleWindow()` is a hidden pseudo-console
 * window that WT parents to its own window (`PtySignal::SetParent`), so the
 * owner's DPI is exact, per monitor. WSL cannot reach that window; the user's
 * system DPI (`AppliedDPI`) is the estimate there, right whenever WT sits on a
 * monitor at the system scale.
 */
import { dlopen, FFIType, type Pointer } from "bun:ffi";
import { logger } from "@oh-my-pi/pi-utils";

const GW_OWNER = 4;

type Handle = Pointer | bigint | null;

interface Win32 {
	GetConsoleWindow(): Handle;
	GetWindow(window: Pointer, command: number): Handle;
	GetDpiForWindow(window: Pointer): number | bigint | Pointer | null;
}

function openWin32(): Win32 | null {
	try {
		const kernel32 = dlopen("kernel32.dll", { GetConsoleWindow: { args: [], returns: FFIType.ptr } });
		const user32 = dlopen("user32.dll", {
			GetWindow: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
			GetDpiForWindow: { args: [FFIType.ptr], returns: FFIType.u32 },
		});
		return { ...kernel32.symbols, ...user32.symbols };
	} catch (error) {
		logger.debug("pi-tui: loading Win32 window APIs failed", { error: String(error) });
		return null;
	}
}

/** Loaded on first use; null once loading failed (not retried). */
let win32: Win32 | null | undefined;

/** Bound on the interop call; a stuck relay must not pile up children. */
const REG_TIMEOUT_MS = 2000;

/** `AppliedDPI` is fixed for the logon session: one `reg.exe` run per process. */
const interopDpi = new Map<string, Promise<number | null>>();

async function queryAppliedDpi(regExe: string): Promise<number | null> {
	try {
		// stdin "ignore": WSL's interop relay would otherwise read the TUI's tty while reg.exe runs.
		const child = Bun.spawn([regExe, "query", "HKCU\\Control Panel\\Desktop\\WindowMetrics", "/v", "AppliedDPI"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: REG_TIMEOUT_MS,
		});
		const [text, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		if (exitCode !== 0) {
			logger.debug("pi-tui: reading AppliedDPI through reg.exe failed", { exitCode });
			return null;
		}
		const match = /AppliedDPI\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(text);
		const dpi = match === null ? 0 : Number.parseInt(match[1]!, 16);
		return dpi > 0 ? dpi : null;
	} catch (error) {
		logger.debug("pi-tui: running reg.exe through WSL interop failed", { error: String(error) });
		return null;
	}
}

/** The user's system DPI read through WSL interop with `reg.exe`, or null when unavailable. */
export function systemDpiViaInterop(regExe: string): Promise<number | null> {
	let dpi = interopDpi.get(regExe);
	if (dpi === undefined) {
		dpi = queryAppliedDpi(regExe);
		interopDpi.set(regExe, dpi);
	}
	return dpi;
}

/** The DPI of the console's owner window, or null off Windows or without one. */
export function consoleOwnerDpi(): number | null {
	if (process.platform !== "win32") return null;
	if (win32 === undefined) win32 = openWin32();
	const pseudoConsole = win32?.GetConsoleWindow();
	if (!win32 || typeof pseudoConsole !== "number" || pseudoConsole === 0) return null;
	const owner = win32.GetWindow(pseudoConsole as Pointer, GW_OWNER);
	if (typeof owner !== "number" || owner === 0) return null;
	const dpi = Number(win32.GetDpiForWindow(owner as Pointer));
	return dpi > 0 ? dpi : null;
}
