/** The lifecycle of an already-started prepaint frame, without loading the interactive UI. */
import {
	type NativePrepaintResult,
	restoreNativePrepaintTermios,
	stopNativePrepaint,
} from "@oh-my-pi/pi-natives/sqlite-locks";
import type { AppFrame } from "./interactive/frame";
import type { StartupCache, StartupPreferences } from "./interactive/startup-cache";
import type { ComposerThemePreferences } from "./view-model/prompt/composer-cache";

/** Final settings pushed into the live frame after Settings and the theme resolve. */
export interface PrepaintComposerPreferences extends StartupPreferences {
	readonly theme: ComposerThemePreferences;
}

interface PendingFrame {
	readonly frame: AppFrame;
	/** Settles once the frame drew its first frame. */
	readonly started: Promise<void>;
	readonly cwd: string;
	/** Speculation store to refresh; `undefined` when caching is off or unavailable. */
	readonly cache: StartupCache | undefined;
	/** Drops the prepaint key handler (emergency Ctrl+C / Ctrl+D). */
	readonly releaseKeys: (replay?: boolean) => void;
}

let pending: PendingFrame | undefined;

/** Start and hold the one prepaint frame until the interactive mode takes it. */
export function ownStartupFrame(start: () => PendingFrame): void {
	if (pending) throw new Error("A prepaint composer is already active");
	pending = start();
}

/** Ownership token that transfers one started frame to InteractiveMode. */
export class ComposerLease {
	readonly frame: AppFrame;
	/** Settles once the frame drew its first frame (the interactive mode adopts a started frame). */
	readonly ready: Promise<void>;
	readonly #releaseKeys: (replay?: boolean) => void;
	#adopted = false;

	constructor(frame: AppFrame, ready: Promise<void>, releaseKeys: (replay?: boolean) => void) {
		this.frame = frame;
		this.ready = ready;
		this.#releaseKeys = releaseKeys;
	}

	/**
	 * The interactive mode owns the frame from now on. The emergency keys stay live until its own key
	 * handlers are installed ({@link AppFrame.releaseStartupInput}): a stalled startup still exits.
	 */
	adopt(): void {
		if (this.#adopted) return;
		this.frame.holdStartupKeys(this.#releaseKeys);
		this.#adopted = true;
	}

	/** Stop an unadopted frame when startup exits before InteractiveMode. */
	dispose(): void {
		if (this.#adopted) return;
		this.#releaseKeys();
		void this.frame.shell.stop();
	}
}

/** Take the prepaint frame away from the module-level startup owner. */
export function takeStartupComposerLease(): ComposerLease | undefined {
	const current = pending;
	pending = undefined;
	return current ? new ComposerLease(current.frame, current.started, current.releaseKeys) : undefined;
}

/** Stop and forget a prepaint frame that never reached InteractiveMode. */
export function stopPendingStartupComposer(): void {
	const current = pending;
	if (!current) return;
	pending = undefined;
	current.releaseKeys();
	void current.frame.shell.stop();
}

/** Apply the resolved settings to the pending frame and cache them for the next first frame. */
export function applyStartupComposerPreferences(update: PrepaintComposerPreferences): void {
	const current = pending;
	if (!current) return;
	const { theme, ...preferences } = update;
	const { frame } = current;
	frame.setShape(preferences.composerShape);
	frame.setQuiet(preferences.quiet);
	frame.composer.setVim(preferences.vim);
	frame.composer.setAutocompleteMaxVisible(preferences.autocompleteMaxVisible);
	frame.setImeSafeCursor(preferences.imeSafeCursor);
	// A stale cached mode switches live: the commit frontier keeps every block written once.
	frame.screen.set(preferences.screen);
	current.cache?.write(current.cwd, preferences, theme);
}

interface PendingNativePrepaint {
	readonly leaseId: number;
	readonly unregisterExit: () => void;
}

let pendingNative: PendingNativePrepaint | undefined;

/** Record the active native prepaint lease acquired by this launch. */
export function ownNativePrepaintLease(leaseId: number, unregisterExit: () => void): void {
	if (pendingNative) {
		stopNativePrepaint(leaseId);
		unregisterExit();
		return;
	}
	pendingNative = { leaseId, unregisterExit };
}

/** True while this launch still owns an active native prepaint prompt on the TTY. */
export function hasActiveNativePrepaintLease(): boolean {
	return pendingNative !== undefined;
}

/**
 * Take and stop the owned native prepaint lease, returning any captured draft
 * or deferred raw bytes. When `keepRaw` is `true`, stdin stays in raw mode
 * across the handoff until the live TUI takes over; call
 * {@link restoreNativePrepaintTermiosAfterTui} once the TUI stops.
 */
export function takeNativePrepaintDraft(keepRaw = false): NativePrepaintResult | null {
	const current = pendingNative;
	if (!current) return null;
	pendingNative = undefined;
	current.unregisterExit();
	return stopNativePrepaint(current.leaseId, keepRaw);
}

/** Restore the original cooked termios saved before native prepaint after a `keepRaw` TUI handoff. */
export function restoreNativePrepaintTermiosAfterTui(): void {
	restoreNativePrepaintTermios();
}

/** Stop and discard the owned native prepaint lease when a launch exits before InteractiveMode. */
export function stopPendingNativePrepaint(): void {
	const current = pendingNative;
	if (!current) return;
	pendingNative = undefined;
	current.unregisterExit();
	stopNativePrepaint(current.leaseId);
}
