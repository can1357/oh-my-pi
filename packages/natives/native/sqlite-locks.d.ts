import type { HeldFileKind } from "./index.js";

/**
 * Lazily loading forms of the SQLite lock exports in `index.d.ts`: the addon
 * loads on the first call instead of at import.
 */

/** Moves this process's SQLite record locks onto open-file-description locks; `false` when unavailable. */
export declare function installSqliteLockShim(): boolean;

/** How `path` is held by this process (open elsewhere and locked), or `null`. */
export declare function heldFileKind(path: string): HeldFileKind | null;

export interface NativePrepaintResult {
	text: string;
	cursorOffset: number;
	submittedPrompts?: string[];
	submitted: boolean;
	deferredRawInput?: Buffer;
}

/**
 * Start the native off-main-thread speculative prompt on POSIX TTYs.
 * Returns a non-zero lease id when started, or `0` when unavailable or non-TTY.
 */
export declare function startNativePrepaint(version: string, cwd: string): number;

/**
 * Stop the native speculative prompt (if owned by `leaseId`, or unconditionally
 * when `leaseId` is omitted), optionally clear the prompt rows (default `true`;
 * pass `false` in exit handlers so fatal diagnostics are preserved), optionally
 * keep raw mode active across a TUI handoff, and return any captured draft or
 * deferred raw input.
 */
export declare function stopNativePrepaint(
	leaseId?: number,
	keepRaw?: boolean,
	clearRows?: boolean,
): NativePrepaintResult | null;

/** Restore the original cooked termios saved before `startNativePrepaint` after a `keepRaw` handoff. */
export declare function restoreNativePrepaintTermios(): void;
