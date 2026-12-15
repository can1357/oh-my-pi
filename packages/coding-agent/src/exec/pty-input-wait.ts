/** Poll cadence for PTY input-wait detection (matches the interactive console). */
export const PTY_INPUT_POLL_MS = 250;
/** Consecutive waiting polls before a wait counts: a TUI briefly turns echo off to query the terminal. */
export const PTY_INPUT_WAIT_POLLS = 2;
/** Quiet time before the cursor-after-text fallback applies where the OS cannot tell. */
export const PTY_PROMPT_QUIET_MS = 2_000;

/** The native session state the detector reads. */
export interface PtyInputWaitSource {
	/**
	 * Whether the program waits on keys: terminal echo off on every Unix, and a
	 * foreground process blocked in `read` on Linux. `null`/`undefined` where it cannot tell.
	 */
	awaitsInput(): boolean | null | undefined;
}

/** The rendered screen the detector falls back to where the OS cannot tell. */
export interface PtyInputWaitScreen {
	/** Whether the cursor sits after text on its row, where a line prompt leaves it. */
	cursorAfterText(): boolean;
}

export interface PtyInputWaitDetectorOptions {
	/** Consecutive waiting polls before a wait counts. */
	polls?: number;
	/** Quiet output time before the cursor fallback applies. */
	quietMs?: number;
	/** Clock in ms. */
	now?: () => number;
}

export interface PtyInputWaitDetector {
	/** Record output so the quiet window restarts. */
	output(): void;
	/**
	 * Poll once. Returns `true` when a wait starts, `false` when it ends, and
	 * `undefined` when the state is unchanged.
	 */
	poll(): boolean | undefined;
	/** The last reported state. */
	readonly waiting: boolean;
}

/**
 * Detects when a PTY program starts or stops waiting for keys. Where the
 * native session can tell (echo off, or Linux's blocked read), that answer
 * wins; elsewhere a quiet screen with the cursor after text counts as a line
 * prompt, mirroring the interactive console's heuristic.
 */
export function createPtyInputWaitDetector(
	source: PtyInputWaitSource,
	screen: PtyInputWaitScreen,
	options: PtyInputWaitDetectorOptions = {},
): PtyInputWaitDetector {
	const polls = options.polls ?? PTY_INPUT_WAIT_POLLS;
	const quietMs = options.quietMs ?? PTY_PROMPT_QUIET_MS;
	const now = options.now ?? Date.now;
	let lastOutput = now();
	let streak = 0;
	let waiting = false;

	const waits = (): boolean => {
		let native: boolean | null | undefined;
		try {
			native = source.awaitsInput();
		} catch {
			return false;
		}
		if (native !== undefined && native !== null) return native;
		try {
			return now() - lastOutput >= quietMs && screen.cursorAfterText();
		} catch {
			return false;
		}
	};

	return {
		output(): void {
			lastOutput = now();
		},
		poll(): boolean | undefined {
			if (!waits()) {
				streak = 0;
				if (!waiting) return;
				waiting = false;
				return false;
			}
			streak += 1;
			if (waiting || streak < polls) return;
			waiting = true;
			return true;
		},
		get waiting(): boolean {
			return waiting;
		},
	};
}
