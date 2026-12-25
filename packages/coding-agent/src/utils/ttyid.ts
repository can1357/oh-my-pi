import { CString, dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import { classifyMultiplexer } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { sessionLeader, type SessionLeader } from "@oh-my-pi/pi-natives";
import { START_TIME_TOLERANCE_MS } from "../daemon/children";

/** Resolve the TTY device path for stdin (fd 0) via POSIX `ttyname(3)`. */
export function getTtyPath(): string | null {
	if (os.platform() === "linux") {
		// Linux: /proc/self/fd/0 is a symlink to /dev/pts/N
		try {
			const ttyPath = fs.readlinkSync("/proc/self/fd/0");
			if (ttyPath.startsWith("/dev/")) {
				return ttyPath;
			}
		} catch {
			return null;
		}
	} else if (os.platform() !== "win32") {
		try {
			const libName = os.platform() === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
			const lib = dlopen(libName, {
				ttyname: { args: [FFIType.i32], returns: FFIType.ptr },
			});
			try {
				const result = lib.symbols.ttyname(0);
				return result ? new CString(result).toString() : null;
			} finally {
				lib.close();
			}
		} catch {
			return null;
		}
	}
	return null;
}

/** The stdin TTY device as a filename (`/dev/pts/3` → `pts-3`), or null when stdin is not a terminal. */
function getTtyId(): string | null {
	if (!process.stdin.isTTY) return null;
	const ttyPath = getTtyPath();
	return ttyPath?.startsWith("/dev/") ? ttyPath.slice(5).replace(/\//g, "-") : null;
}

/**
 * The leader of the session on the stdin TTY. The OS gives a closed terminal's
 * device name to a later one, so the name alone does not identify a terminal.
 * Null without a TTY, after the leader exited, or where the OS does not say.
 */
export function getTtySessionLeader(): SessionLeader | null {
	return getTtyId() ? sessionLeader() : null;
}

/** Whether `recorded` is the process `current` names. */
export function isSameSessionLeader(recorded: SessionLeader, current: SessionLeader): boolean {
	return recorded.pid === current.pid && Math.abs(recorded.startedAt - current.startedAt) <= START_TIME_TOLERANCE_MS;
}

/**
 * Id of the terminal pane when its host keeps one across restarts, which the
 * TTY device does not survive (Rex: `REX_BLOCK`). Null without a TTY, so a
 * piped `omp` started in the pane does not pass for it, and inside a
 * multiplexer, whose panes all inherit the outer pane's id.
 */
export function getPersistentPaneId(): string | null {
	const rexBlock = process.env.REX_BLOCK;
	if (!rexBlock || !getTtyId() || classifyMultiplexer(process.env)) return null;
	return `rex-${rexBlock.replace(/[^\w-]/g, "-")}`;
}

/**
 * Get an identifier for the current terminal.
 * Uses the TTY device path (e.g., /dev/pts/3), falling back to environment
 * variables for terminal multiplexers or terminal emulators.
 * Unique among open terminals only: see {@link getTtySessionLeader}.
 * Returns null if no terminal can be identified (e.g., piped input).
 */
export function getTerminalId(): string | null {
	const ttyId = getTtyId();
	if (ttyId) return ttyId;

	// Fallback to terminal-specific env vars
	// Prefer inner multiplexers over host terminal emulators when stdin has no TTY path.
	const zellijPane = process.env.ZELLIJ_PANE_ID;
	if (zellijPane) {
		// Session names are user-chosen (`zellij -s …`) and the id is used as a
		// breadcrumb filename — normalize path separators like the TTY branch does.
		const zellijSession = process.env.ZELLIJ_SESSION_NAME?.replace(/[\\/]/g, "-");
		return zellijSession ? `zellij-${zellijSession}-${zellijPane}` : `zellij-${zellijPane}`;
	}

	const tmuxPane = process.env.TMUX_PANE;
	if (tmuxPane) return `tmux-${tmuxPane}`;

	const cmuxSurface = process.env.CMUX_SURFACE_ID;
	if (cmuxSurface) return `cmux-${cmuxSurface}`;

	// Kitty before WezTerm/others, matching terminal-capabilities.ts detection
	// order. Inherited env makes either order wrong for some nesting; staying
	// consistent with the capability detector keeps the two answers aligned.
	const kittyId = process.env.KITTY_WINDOW_ID;
	if (kittyId) return `kitty-${kittyId}`;

	const weztermPane = process.env.WEZTERM_PANE;
	if (weztermPane) return `wezterm-${weztermPane}`;

	const terminalSessionId = process.env.TERM_SESSION_ID; // macOS Terminal.app
	if (terminalSessionId) return `apple-${terminalSessionId}`;

	const wtSession = process.env.WT_SESSION; // Windows Terminal
	if (wtSession) return `wt-${wtSession}`;

	return null;
}
