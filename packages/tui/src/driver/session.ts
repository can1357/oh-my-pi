/**
 * The process's terminal, for code that has no driver in hand: out-of-band
 * escape sequences (title, OSC 52 clipboard, shell integration), desktop
 * notifications, identity/capability lookups, and the crash-path restore.
 *
 * A started {@link ProcessTerminalDriver} claims the terminal until it stops.
 * While one does, sequences take its ordered output path, so they can never
 * land inside a frame's escape sequence; without one they go straight to
 * stdout and identity comes from the environment.
 */
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { releaseTerminalOutput } from "@oh-my-pi/pi-utils/terminal-output-guard";
import { type DetectedTerminal, detectTerminal } from "./caps/detect";
import type { TerminalCapabilities } from "./contract";
import type { ProcessTerminalDriver } from "./index";
import type { TerminalIdentity, TerminalStdinListenerMap } from "./io";
import { sendNotification, type TerminalNotification } from "./notify";

let active: ProcessTerminalDriver | null = null;
let restore: (() => Promise<void>) | undefined;
let restoreRegistered = false;
let detected: DetectedTerminal | undefined;
let stdoutErrorsHandled = false;
let activeStdinListeners: TerminalStdinListenerMap | null = null;

/** Record `driver` as the terminal's owner (its `start`). */
export function claimTerminal(
	driver: ProcessTerminalDriver,
	restoreOwner: () => Promise<void>,
	stdinListeners?: TerminalStdinListenerMap,
): void {
	active = driver;
	restore = restoreOwner;
	activeStdinListeners = stdinListeners ?? null;
	if (restoreRegistered) return;
	restoreRegistered = true;
	// Only the actual exit event cannot await replies. Signals and fatal errors
	// still have an event loop: hand the terminal back before printing the report.
	postmortem.register("terminal-restore", reason =>
		reason === postmortem.Reason.EXIT ? emergencyTerminalRestore() : restore?.(),
	);
}

/** Release ownership if `driver` holds it (its `stop`). */
export function releaseTerminal(driver: ProcessTerminalDriver): void {
	if (active === driver) {
		active = null;
		restore = undefined;
		activeStdinListeners = null;
	}
}

/** The started driver that owns the terminal in this thread, if any. */
export function activeTerminalDriver(): ProcessTerminalDriver | null {
	return active;
}

/** Stdin listeners owned by the active terminal driver, if any. */
export function activeTerminalStdinListeners(): TerminalStdinListenerMap | null {
	return activeStdinListeners;
}

function environmentTerminal(): DetectedTerminal {
	detected ??= detectTerminal(Bun.env, { platform: process.platform });
	return detected;
}

/** The terminal's identity: the running driver's (probes included), else what the environment says. */
export function terminalIdentity(): TerminalIdentity {
	return active?.identity ?? environmentTerminal().identity;
}

/** The terminal's capabilities: the running driver's, else the environment's pre-probe defaults. */
export function terminalCapabilities(): TerminalCapabilities {
	return active?.capabilities ?? environmentTerminal().capabilities;
}

/**
 * Write an out-of-band escape sequence: through the running driver, else
 * straight to stdout (best-effort; a closed stdout never throws into the
 * caller). A worker thread cannot reach the main thread's driver and would
 * write around its frames, so off the main thread nothing is written.
 */
export function writeTerminalSequence(data: string): void {
	if (!Bun.isMainThread) return;
	if (active) {
		active.writeRaw(data);
		return;
	}
	// An `error` listener keeps EPIPE/EIO on a closed stdout from crashing the process.
	if (!stdoutErrorsHandled) {
		stdoutErrorsHandled = true;
		process.stdout.on("error", () => {});
	}
	try {
		process.stdout.write(data);
	} catch {
		// Best-effort.
	}
}

/**
 * Defer `resume` until the active driver's queued output has drained, when it has bytes queued
 * or in flight; return true when deferred, false when the caller may write now (the driver had no
 * backlog or ran the callback inline).
 *
 * Native calls that write to the same console behind the driver's back (the Windows console
 * title) use this: under ConPTY they can land between two chunks of an in-flight frame and
 * terminate an escape sequence early, printing e.g. a SIXEL payload as text.
 */
export function deferTerminalOutput(resume: () => void): boolean {
	const driver = active;
	if (!driver || driver.outputPending() === 0) return false;
	let deferred = true;
	driver.onOutputDrain(() => {
		deferred = false;
		resume();
	});
	// A driver may complete synchronously (a stream with no outstanding write); report that as
	// not deferred so the caller does not treat its run of `resume` as still pending.
	return deferred;
}

/** Raise a desktop notification through the terminal (see `notify.ts`). */
export function notifyTerminal(message: string | TerminalNotification): void {
	if (active) {
		active.notify(message);
		return;
	}
	const { notify, richNotifications } = environmentTerminal().identity;
	sendNotification(message, { protocol: notify, rich: richNotifications, env: Bun.env, write: writeTerminalSequence });
}

/**
 * Hand the terminal back from a crash or hard-exit path without awaiting
 * anything: stdout and stderr go back to the terminal (fatal reports must show), and
 * the running driver restores screen, cursor, input modes and raw mode.
 * Registered with postmortem once a driver has started.
 */
export function emergencyTerminalRestore(): void {
	try {
		active?.restoreNow();
	} catch {
		// The terminal may already be gone.
	} finally {
		releaseTerminalOutput();
	}
}
