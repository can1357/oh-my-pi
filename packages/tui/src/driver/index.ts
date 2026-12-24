/**
 * The process terminal driver: the input half (`process/`: raw mode, input
 * decoding, probes, capabilities, resize) composed with the frame writer
 * (`output/`) and the inline image store (`images/`).
 *
 * Every byte goes through one sink in order: the input half's mode toggles
 * and probes, frames, and raw protocol writes. On the process's own POSIX
 * terminal that sink writes a private descriptor of it, and fds 1 and 2 go to
 * the log while the driver runs (see `terminal-output-guard`).
 */
import * as tty from "node:tty";
import { isolateThreadStartsFromConsole } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { guardTerminalOutput, releaseTerminalOutput, terminalOutputFd } from "@oh-my-pi/pi-utils/terminal-output-guard";
import { TSP_APC_ID } from "@oh-my-pi/pi-wire";
import { setJamoWidth } from "../text/width";
import { resolveJamoWidth } from "./caps/identity";
import { isWsl } from "./caps/env";
import type { FramePlan, InputEvent, ReplayListener, TerminalCapabilities, TerminalDriver } from "./contract";
import { blobFiles, blobId } from "../native/blobs";
import { KITTY_PROBE_PNG, kittyFilesProbeable, kittyPlaceholdersSupported, TerminalImages } from "./images";
import type { CursorShape, MouseTracking, ScreenSwitch, TerminalIdentity, TerminalInput, TerminalPort } from "./io";
import { OutputLease } from "./lease";
import { isHerdrDesktopTerminal } from "./mux/detect";
import { FrameWriter, type OutputSink, type ResizeScrollback, StallWatchdog, type StreamSink } from "./output";
import { sendNotification, type TerminalNotification } from "./notify";
import { createProcessInput, type ProcessInputOptions } from "./process";
import { claimTerminal, releaseTerminal } from "./session";
import { type Signal, signal } from "../reactive";

/** How long a hangup raised on a lost terminal may take to reach its handler before the process quits itself. */
const HANGUP_GRACE_MS = 1000;
const TSP_CLOSE_PREFIX = `\x1b_${TSP_APC_ID};x;`;

/** Configuration of {@link createTerminalDriver}. */
export interface TerminalDriverOptions extends ProcessInputOptions {
	/** Where bytes go (a {@link StreamSink} also reports its backlog). Default: the process's terminal (stdout). */
	readonly sink?: OutputSink | StreamSink;
	/** Retained history after a settled resize. Default: `PI_TUI_RESIZE_SCROLLBACK`, else `preserve`. */
	readonly resizeScrollback?: ResizeScrollback;
	/** Repaint in place after resizes. Default: `PI_TUI_RESIZE_IN_PLACE`, else Warp outside multiplexers/ConPTY, Herdr (see #8433: an alt-screen switch toggles Herdr's scrollbar gutter and width, looping the resize), or a Herdr desktop (herdr-core) terminal outside multiplexers and native Windows ConPTY (see #21099: the core keeps the history, and an ED3 replay erases it). */
	readonly inPlaceResize?: boolean;
	/** Quiet window ending a resize burst, in ms. */
	readonly resizeSettleMs?: number;
	/** Images drawn at once (see `TerminalImages`). */
	readonly imageBudget?: number;
	/** A fullscreen row session will not use the shell's cursor until it first writes inline. */
	readonly deferShellLine?: () => boolean;
	/** The input half (tests). Default: {@link createProcessInput}. */
	readonly input?: (port: TerminalPort) => TerminalInput;
}

/** The full terminal driver plus what the app and painters reach beyond the contract. */
export interface ProcessTerminalDriver extends TerminalDriver, Pick<TerminalInput, "tspExpected" | "onHelloSettled"> {
	readonly identity: TerminalIdentity;
	/** Inline images: painters ask it for rows, frames carry its sequences. */
	readonly images: TerminalImages;
	/** Change the retained-history policy for resizes that settle from now on (`tui.resizeScrollback` edits). */
	setResizeScrollback(mode: ResizeScrollback): void;
	setMouse(tracking: MouseTracking, reportFocus?: boolean): void;
	refreshAppearance(): void;
	/** `sequence` wrapped so it reaches the outer terminal through a multiplexer. */
	passthrough(sequence: string): string;
	/** Deliver `event` to the input listeners as if the terminal sent it (debug-socket input injection). */
	inject(event: InputEvent): void;
	/** Raise a desktop notification through the terminal (see `notify.ts`). */
	notify(message: string | TerminalNotification): void;
	/** Show or clear the terminal's busy indicator (OSC 9;4 indeterminate progress). */
	setProgress(active: boolean): void;
	/** Set the hardware cursor's shape (a Vim mode's block or bar); stopping hands the user's own back. */
	setCursorShape(shape: CursorShape): void;
	/**
	 * The terminal went away: stdin ended or failed, stdout failed, or output
	 * stopped draining for good. The driver has already handed the terminal
	 * back; on the process's own terminal it then ends the process (SIGHUP).
	 */
	onDisconnect(listener: (reason: string) => void): () => void;
	/**
	 * Hand the terminal back synchronously, for crash paths that cannot await
	 * {@link TerminalDriver.stop}: leave the alternate screen, show the cursor,
	 * restore input modes and raw mode. The sink is not flushed.
	 */
	restoreNow(): void;
	/**
	 * Whether this driver still holds the terminal: from its start until its hand-back is over and its sink is idle, or
	 * until a driver started since claims the terminal.
	 */
	holdsTerminal(): boolean;
}

const SCROLLBACK_MODES: Readonly<Record<string, ResizeScrollback>> = {
	rebuild: "rebuild",
	append: "append",
	preserve: "preserve",
};

/** Backlog above which frames wait for the terminal to drain (a frame is never queued behind more than this). */
const BACKLOG_DEFER_BYTES = 64 * 1024;
/** How often a running stall episode re-samples the backlog. */
const STALL_POLL_MS = 250;
/** Ghostty drops graphics commands sent right after it starts. */
const GHOSTTY_IMAGE_DELAY_MS = 100;
/** What a replaced driver's writer wraps a screen switch in: nothing. */
const NO_SCREEN_SWITCH: ScreenSwitch = { before: "", after: "" };

/**
 * A tty stream over the terminal's private descriptor. Node's (and Bun's) `_refreshSize` re-reads the
 * window size and emits `resize` on a change; the runtime calls it on SIGWINCH for `process.stdout` only.
 */
type TerminalOutput = tty.WriteStream & { _refreshSize(): void };

function envFlag(value: string | undefined): boolean | undefined {
	if (value === "1" || value === "true") return true;
	if (value === "0" || value === "false") return false;
	return undefined;
}

/** Compose the process terminal driver. `stopRenderer` releases a host that cannot stop itself on a fatal exit. */
export function createTerminalDriver(
	options: TerminalDriverOptions = {},
	stopRenderer?: () => void,
): ProcessTerminalDriver {
	const env = options.env ?? Bun.env;
	// The process's own terminal (not an injected one): foreign output is kept off its viewport while we run,
	// and losing it ends the process. Without a TTY on both ends (tests, pipes) there is no terminal to
	// lose, so a closed stdin must never take the process down.
	const ownsProcessTerminal =
		!options.sink &&
		!options.input &&
		!options.stdout &&
		process.stdin.isTTY === true &&
		process.stdout.isTTY === true;
	// A console whose terminal stops reading blocks every thread start, and JSC waits for the GC/JIT
	// helper threads it starts lazily (as does the pool behind the sink's async writes): without this
	// a stalled terminal froze the whole process.
	if (process.platform === "win32" && process.stdout.isTTY === true && !isolateThreadStartsFromConsole()) {
		logger.debug("thread starts still wait on the console: unexpected KernelBase loader entry");
	}
	// Our own descriptor of that terminal: fd 1 goes to the log while we run, so frames, geometry and
	// resizes come from here. Without one (Windows, a descriptor that cannot be reopened) fd 1 stays ours.
	const outputFd = ownsProcessTerminal ? terminalOutputFd() : null;
	const terminalOutput = outputFd === null ? undefined : (new tty.WriteStream(outputFd) as TerminalOutput);
	const output = terminalOutput ?? process.stdout;
	const refreshSize = (): void => terminalOutput?._refreshSize();
	// The sink is built before the input half (which writes through it), so its closures reach the half lazily.
	const half: { input?: TerminalInput } = {};
	const onStdoutError = (error: unknown): void => disconnected("stdout failed", error);
	const lease = options.sink
		? OutputLease.overSink(options.sink)
		: OutputLease.overStream(output, { logPath: env.PI_TUI_WRITE_LOG || undefined });
	// The waits this driver makes on its sink while it runs; its stop drops them unrun.
	const runningWaits = lease.newWaits();
	// release() has begun: its teardown runs once.
	let releasing = false;
	// release() is over: from here on this driver delivers nothing to its listeners.
	let released = false;
	// A replaced driver, or one whose hand-back released the terminal, delivers nothing to its listeners.
	const silenced = (): boolean => released || lease.revoked;
	// Hosts reset bracketed paste (iTerm2's state toggle, tmux panes): re-assert it with output.
	const sink: OutputSink = {
		write: data => lease.write(half.input?.rearmsPaste ? `\x1b[?2004h${data}` : data),
		// A flush the writer makes while stopped is the hand-back's, and carries its current give-up signal.
		flush: () => (running ? runningWaits.flush() : lease.flush(giveUp?.signal)),
	};
	const port: TerminalPort = { write: data => sink.write(data), holdsTerminal: () => lease.holds() };
	const terminal =
		options.input?.(port) ??
		createProcessInput(port, terminalOutput ? { ...options, stdout: terminalOutput } : options);
	half.input = terminal;
	lease.conpty = terminal.identity.conpty;
	const capabilities: Signal<TerminalCapabilities> = signal(terminal.capabilities);
	const replayListeners = new Set<ReplayListener>();
	const inputListeners = new Set<(event: InputEvent) => void>();
	// DOM dispatch semantics: a listener subscribed while an event is delivered waits for the next
	// one, and one unsubscribed before its turn is skipped. A key that opens a page (Esc Esc's
	// rewind) starts that page's backend mid-dispatch; a live Set would hand it the same key.
	const deliver = (event: InputEvent): void => {
		if (silenced()) return;
		for (const listener of Array.from(inputListeners)) if (inputListeners.has(listener)) listener(event);
	};
	terminal.onInput(deliver);
	const resizeListeners = new Set<(columns: number, rows: number) => void>();

	let resizeScrollback =
		options.resizeScrollback ?? SCROLLBACK_MODES[env.PI_TUI_RESIZE_SCROLLBACK ?? ""] ?? "preserve";
	const forcedInPlace = options.inPlaceResize ?? envFlag(env.PI_TUI_RESIZE_IN_PLACE);
	const multiplexed = (): boolean => terminal.identity.multiplexer !== null;
	// Inside a multiplexer the mux, not conhost, owns the grid and answers the cursor report.
	const hostOwnsGrid = (): boolean => terminal.identity.conpty && !multiplexed();
	const warp = (): boolean => terminal.identity.id === "warp";

	const kittyReady = signal(true);
	let cancelKittyHold: (() => void) | undefined;
	const kittyFiles = signal(false);
	const screenRows = signal(terminal.rows);
	const images = new TerminalImages({
		capabilities,
		placeholders: () => kittyPlaceholdersSupported(terminal.identity.id, env),
		budget: options.imageBudget,
		kittyReady,
		kittyFiles,
		screenRows,
	});
	/**
	 * Whether the terminal loads kitty images from our files: asked, once `hold` is over (Ghostty
	 * drops graphics commands right after it starts), naming a 1×1 PNG the installed blob files hold.
	 */
	const probeKittyFiles = async (hold: Promise<void> | undefined): Promise<boolean> => {
		const files = blobFiles();
		const terminalSide = { images: terminal.capabilities.images, ssh: terminal.identity.ssh };
		if (!files || !terminal.queryKittyFile || !kittyFilesProbeable(env, terminalSide)) return false;
		let path: string | null;
		try {
			path = await files.file(blobId(KITTY_PROBE_PNG), KITTY_PROBE_PNG, "image/png");
		} catch (error) {
			logger.debug("pi-tui: no kitty file probe", { error: String(error) });
			return false;
		}
		if (hold) await hold;
		return path !== null && running && terminal.queryKittyFile(path);
	};
	const tmux = (): boolean => terminal.identity.multiplexer === "tmux";
	const disconnectListeners = new Set<(reason: string) => void>();
	let dead = false;
	const disconnected = (reason: string, error?: unknown): void => {
		if (dead) return;
		// Here only: the restoreNow() below releases this driver, and its listeners must still hear this disconnect.
		if (silenced()) {
			stopStallPoll();
			return;
		}
		dead = true;
		stopStallPoll();
		if (ownsProcessTerminal) postmortem.declareTerminalDead();
		logger.warn("pi-tui: terminal disconnected; stopping", {
			reason,
			error: error === undefined ? undefined : String(error),
		});
		try {
			driver.restoreNow();
		} catch {
			// The terminal is gone; nothing to restore.
		}
		for (const listener of disconnectListeners) listener(reason);
		if (!ownsProcessTerminal) return;
		if (process.platform === "win32") {
			void postmortem.quit(129, { drainStdout: false });
			return;
		}
		try {
			process.kill(process.pid, "SIGHUP");
			// The signal's handler runs on a later turn of the event loop, which the dead terminal may
			// have left with nothing to wait for: hold it open, or the process drains and ends as a
			// plain exit (teardown then records `exit` instead of the hangup).
			setTimeout(() => void postmortem.quit(129), HANGUP_GRACE_MS);
		} catch {
			void postmortem.quit(129);
		}
	};
	// A reader that stopped consuming for good never throws: only the backlog tells.
	const watchdog = new StallWatchdog();
	// Backpressure keeps the queue far below `watchdog.armBytes`: while Tern frames wait on a
	// drain, zero forward progress still declares the terminal stalled.
	const nativeWatchdog = new StallWatchdog(0, 0, watchdog.stallMs);
	let nativeWaiters = 0;
	let stallPoll: ReturnType<typeof setInterval> | undefined;
	const stopStallPoll = (): void => {
		clearInterval(stallPoll);
		stallPoll = undefined;
		watchdog.reset();
		nativeWatchdog.reset();
	};
	const sampleStall = (pending: number): void => {
		if (dead) return;
		const now = performance.now();
		if (watchdog.sample(pending, now) || (nativeWaiters > 0 && nativeWatchdog.sample(pending, now))) {
			disconnected("output stalled");
			return;
		}
		const armed = watchdog.armed || nativeWatchdog.armed;
		if (armed && !stallPoll) {
			stallPoll = setInterval(() => sampleStall(lease.pending()), STALL_POLL_MS);
			stallPoll.unref?.();
		} else if (!armed && stallPoll) {
			stopStallPoll();
		}
	};
	// Frames skipped while the terminal is not draining wait for its drain, then repaint.
	let deferred = false;
	let restoredNow = false;
	// The controller of an input-drain hand-back's current wait: its output wait, then its tail.
	let giveUp: AbortController | undefined;
	let pendingNativeClose = "";
	/** Native (Tern) waiters arm the zero-progress stall watchdog; frame presents do not. */
	const deferOutput = (resume: () => void, native: boolean): boolean => {
		if (!lease.reportsBacklog || !running || !holding()) return false;
		const pending = lease.pending();
		sampleStall(pending);
		// ConPTY can resize while an async write is in flight. Don't queue more frames against
		// the submitted grid; redraw at the current geometry once the outstanding bytes drain.
		if (pending === 0 || (!hostOwnsGrid() && pending <= BACKLOG_DEFER_BYTES)) return false;
		// A stream without fd backpressure can report itself drained synchronously.
		let waiting = false;
		let drained = false;
		if (native) nativeWaiters++;
		runningWaits.onDrain(() => {
			drained = true;
			if (native && --nativeWaiters === 0) {
				nativeWatchdog.reset();
				if (!watchdog.armed && stallPoll) stopStallPoll();
			}
			if (waiting) resume();
		});
		waiting = true;
		if (native && !drained) sampleStall(pending);
		return !drained;
	};
	const repaintAfterDrain = (): void => {
		deferred = false;
		emitResize();
	};

	const emitResize = (): void => {
		for (const listener of resizeListeners) listener(terminal.columns, terminal.rows);
	};
	const writer = new FrameWriter({
		sink,
		columns: terminal.columns,
		rows: terminal.rows,
		synchronizedOutput: () => terminal.capabilities.synchronizedOutput,
		multiplexer: multiplexed,
		hostOwnsGrid,
		warp,
		// Herdr: an alt-screen switch toggles its scrollbar gutter (#8433), changing pane width by one
		// column and looping resize -> ?1049h/l -> SIGWINCH. Repaint in place like Warp outside muxes.
		// Herdr desktop (herdr-core) keeps each terminal's history server-side; ED3 plus a replay
		// would erase it, leaving only the screen (#21099). Excluded: a grid-owning mux inside it
		// (Orca, an outer app, is none, as in TerminalInput's pty-size check) and native Windows
		// ConPTY, whose conhost re-emits the viewport as for Warp. In WSL the core's own Linux pty,
		// not conhost, sits in between.
		inPlaceResize: () =>
			forcedInPlace ??
			((warp() && !multiplexed() && !terminal.identity.conpty) ||
				terminal.identity.multiplexer === "herdr" ||
				(isHerdrDesktopTerminal(env) &&
					(terminal.identity.multiplexer === null || terminal.identity.multiplexer === "orca") &&
					!(terminal.identity.conpty && !isWsl(env, process.platform)))),
		resizeAvoidsAlternate: () =>
			forcedInPlace !== false &&
			resizeScrollback === "rebuild" &&
			terminal.capabilities.synchronizedOutput &&
			tmux(),
		renewsSynchronizedOutput: tmux,
		growsBeforeResize: tmux,
		resizeScrollback,
		settleMs: options.resizeSettleMs,
		queryCursor: () => {
			if (!holding()) return Promise.resolve(null);
			if (lease.pending() > 0) {
				const epoch = sessionEpoch;
				return runningWaits.flush().then(() => (running && epoch === sessionEpoch ? terminal.queryCursor() : null));
			}
			return terminal.queryCursor();
		},
		switchScreen: alternate => (holding() ? terminal.switchScreen(alternate) : NO_SCREEN_SWITCH),
		images,
		canReplay: () => replayListeners.size > 0,
		onInvalidate: (request, cause) => {
			if (!holding()) return;
			if (request === "replay") for (const listener of replayListeners) listener(cause);
			emitResize();
		},
	});

	terminal.onResize((columns, rows) => {
		if (silenced()) return;
		screenRows.set(rows);
		writer.resize(columns, rows);
		for (const listener of resizeListeners) listener(columns, rows);
	});
	terminal.onCapabilities(next => capabilities.set(next));
	terminal.onDisconnect(reason => disconnected(reason));

	let running = false;
	let handingBack = false;
	let sessionEpoch = 0;
	let stopping: Promise<void> | undefined;
	const stopWriter = (emergency = false): void => {
		cancelKittyHold?.();
		stopStallPoll();
		writer.stop(emergency);
	};
	/** Stop without handing the terminal back, for a driver a newer one replaced: its writer writes nothing more. */
	const abandonWriter = (): void => {
		cancelKittyHold?.();
		stopStallPoll();
		writer.abandon();
	};
	/** Drops the waits this driver made on its sink while running, without running them. */
	const dropRunningWaits = (): void => {
		runningWaits.close();
		deferred = false;
		nativeWaiters = 0;
	};
	/**
	 * Whether this driver's lease holds the terminal. A driver that still runs but finds its lease revoked stops its
	 * writer and drops its running waits here, unrun.
	 */
	const holding = (): boolean => {
		if (lease.holds()) return true;
		if (running) {
			abandonWriter();
			dropRunningWaits();
		}
		return false;
	};
	/** Sleeps up to `ms`, until `pending` settles or `signal` aborts; leaves no timer or listener behind. */
	const waitBounded = async (ms: number, pending: Promise<void>, signal: AbortSignal): Promise<void> => {
		// A listener added to an aborted signal never fires.
		if (signal.aborted) return;
		const slice = Promise.withResolvers<void>();
		const wake = (): void => slice.resolve();
		const timer = setTimeout(wake, ms);
		timer.unref?.();
		signal.addEventListener("abort", wake, { once: true });
		try {
			await Promise.race([pending, slice.promise]);
		} finally {
			clearTimeout(timer);
			// A dropped entry's reactions keep this signal while the sink's flush is pending: leave no listener on it.
			signal.removeEventListener("abort", wake);
		}
	};
	const reemitPostStopRestore = (idempotentOnly: boolean, nativeClose: string): void => {
		pendingNativeClose = "";
		if (!idempotentOnly && nativeClose) sink.write(nativeClose);
		writer.reemitRestore(idempotentOnly ? "idempotent" : "full");
		const inputRestore = terminal.restoreSequence?.(idempotentOnly ? { idempotentOnly: true } : undefined) ?? "";
		if (inputRestore) sink.write(inputRestore);
	};
	const release = (): void => {
		if (releasing) return;
		releasing = true;
		// A driver started since owns stdin, raw mode and the descriptors: this one gives up only its own listeners.
		const owner = lease.holds();
		try {
			terminal.stop(owner ? undefined : { terminal: false });
		} finally {
			// What the input sends inside its own stop() still belongs to this release; nothing it sends later does.
			released = true;
			lease.release();
			releaseTerminal(driver);
			if (ownsProcessTerminal) {
				output.off("error", onStdoutError);
				process.off("SIGWINCH", refreshSize);
				// A capability listener the input's stop called may have started a successor, which reuses these descriptors.
				if (lease.holds()) releaseTerminalOutput();
			}
		}
	};
	// Bound the output wait independently of the input fence: a slow but moving queue
	// may take longer to deliver the query than the terminal has to answer it.
	const flushForHandoff = async (outputWait: AbortController): Promise<void> => {
		let flushed = false;
		const pending = lease.flush(outputWait.signal).then(() => {
			flushed = true;
			pendingNativeClose = "";
			writer.clearPendingRestore();
		});
		if (lease.reportsBacklog) {
			let lastPending = lease.pending();
			let lastProgressAt = performance.now();
			// This wait's own signal, not `restoredNow`: a restart resets that flag, and must not resume a wait that
			// restoreNow() gave up.
			while (!flushed && !outputWait.signal.aborted) {
				await waitBounded(200, pending, outputWait.signal);
				if (flushed || outputWait.signal.aborted) break;
				const currentPending = lease.pending();
				if (currentPending < lastPending) {
					lastPending = currentPending;
					lastProgressAt = performance.now();
				} else if (performance.now() - lastProgressAt >= 3000) {
					break;
				}
			}
		} else {
			await waitBounded(1000, pending, outputWait.signal);
		}
		const interrupted = outputWait.signal.aborted;
		// Nothing awaits `pending` or the writer's flushes any longer.
		outputWait.abort();
		if (flushed || interrupted || !lease.reportsBacklog) return;
		// A driver started while this one waited owns the terminal now; its claim already discarded the queue.
		if (!lease.holds()) return;
		const nativeClose = pendingNativeClose;
		const outcome = lease.dropsAsync ? lease.dropQueued() : lease.syncWrites("drop");
		if (outcome === "dropped" || outcome === "in-flight") reemitPostStopRestore(outcome === "in-flight", nativeClose);
		// A kept tail still drains asynchronously; give it the same bounded wait.
		if (outcome !== undefined && lease.dropsAsync) {
			const tail = new AbortController();
			giveUp = tail;
			await waitBounded(250, lease.flush(tail.signal), tail.signal);
			tail.abort();
		}
	};
	const handBack = async (emergency: boolean): Promise<void> => {
		handingBack = true;
		// The screen and input-mode restoration, the input drain and its re-emits hand the terminal back: a driver
		// started since owns it, so this one only stops its own writer.
		if (!lease.holds()) {
			try {
				abandonWriter();
			} finally {
				release();
				handingBack = false;
			}
			return;
		}
		// On the input-drain path the hand-back awaits the sink only inside flushForHandoff's bounded waits: every flush
		// made from here on carries the current give-up signal, so giving up drops it unsettled.
		const outputWait = terminal.drainInput ? new AbortController() : undefined;
		giveUp = outputWait;
		try {
			stopWriter(emergency);
		} finally {
			try {
				if (terminal.drainInput && outputWait) {
					let flushing: Promise<void> | undefined;
					try {
						await terminal.drainInput(() => {
							flushing = flushForHandoff(outputWait);
							return flushing;
						});
						// An interrupted drain can finish before the output wait.
						if (!restoredNow) await flushing;
					} finally {
						release();
					}
				} else {
					try {
						release();
					} finally {
						// This hand-back awaits this flush to its end, so nothing gives it up.
						await lease.flush();
					}
				}
			} finally {
				handingBack = false;
				giveUp = undefined;
				lease.endHandBack();
			}
		}
	};
	const stop = (emergency: boolean): Promise<void> => {
		if (stopping) return stopping;
		if (!running) return Promise.resolve();
		running = false;
		lease.beginHandBack();
		stopping = handBack(emergency);
		// After the hand-back's synchronous part: writer.stop() has copied an undelivered leave into its restore.
		dropRunningWaits();
		return stopping;
	};
	const restoreOwner = async (): Promise<void> => {
		try {
			stopRenderer?.();
		} finally {
			await stop(true);
		}
	};

	const driver: ProcessTerminalDriver = {
		get columns() {
			return terminal.columns;
		},
		get rows() {
			return terminal.rows;
		},
		get capabilities() {
			return terminal.capabilities;
		},
		get identity() {
			return terminal.identity;
		},
		images,
		async start() {
			if (stopping) await stopping;
			stopping = undefined;
			running = true;
			releasing = false;
			released = false;
			// The terminal registry first: a claim that the lease's revocation starts is then the last in both.
			claimTerminal(driver, restoreOwner, ownsProcessTerminal ? terminal.stdinListeners?.() : undefined);
			lease.claim(error => {
				if (running) onStdoutError(error);
			});
			runningWaits.open();
			dead = false;
			restoredNow = false;
			pendingNativeClose = "";
			sessionEpoch++;
			lease.asyncWrites();
			// Keep foreign fd-1/fd-2 writes off the viewport while we own the terminal; a failing output means
			// it is gone. The private stream re-reads its size before the input half (whose SIGWINCH listener
			// registers in `terminal.start()`) reads it, and catches up on a resize made while stopped.
			if (ownsProcessTerminal) {
				guardTerminalOutput({ stdout: terminalOutput !== undefined });
				output.on("error", onStdoutError);
				if (terminalOutput) {
					refreshSize();
					process.on("SIGWINCH", refreshSize);
				}
			}
			await terminal.start();
			// Stopped meanwhile, or a driver started since owns the terminal and set its width.
			if (!running || !lease.holds()) return;
			setJamoWidth(resolveJamoWidth(terminal.identity.id, env));
			let kittyHold: Promise<void> | undefined;
			if (terminal.identity.id === "ghostty" && terminal.capabilities.images === "kitty") {
				const { promise, resolve } = Promise.withResolvers<void>();
				kittyHold = promise;
				const finish = (): void => {
					clearTimeout(timer);
					cancelKittyHold = undefined;
					kittyReady.set(true);
					resolve();
				};
				const timer = setTimeout(finish, GHOSTTY_IMAGE_DELAY_MS);
				cancelKittyHold = finish;
				kittyReady.set(false);
			}
			screenRows.set(terminal.rows);
			writer.resize(terminal.columns, terminal.rows);
			// The file probe overlaps the cursor probe (after the hold), and decides how the first frame sends images.
			const filesProbe = probeKittyFiles(kittyHold);
			const cursor = await terminal.queryCursor();
			// Start the hold alongside the cursor probe, but don't let the first frame commit pending rows.
			if (kittyHold) await kittyHold;
			kittyFiles.set(await filesProbe);
			if (running) {
				const defer = !terminal.tspExpected && !terminal.capabilities.tsp && options.deferShellLine?.();
				writer.start(cursor, defer);
			}
		},
		stop: () => stop(false),
		restoreNow() {
			if (!running && !handingBack) return;
			restoredNow = true;
			// Decided before the renderer's teardown, which can write (a native surface close goes through `writeRaw`).
			if (!lease.holds()) {
				// A driver started since owns the terminal: nothing of this one may land on its screen.
				running = false;
				abandonWriter();
				dropRunningWaits();
				try {
					stopRenderer?.();
				} finally {
					release();
				}
				return;
			}
			// A stop in progress already queued its teardown (screen, cursor, input modes) and cannot write it
			// again: it goes out. A running session drops its stale frames and tears down afresh.
			const interruptsStop = handingBack;
			try {
				stopRenderer?.();
			} finally {
				running = false;
				lease.beginHandBack();
				dropRunningWaits();
				try {
					const nativeClose = pendingNativeClose;
					if (handingBack) {
						if (lease.syncWrites("flush") === "in-flight") reemitPostStopRestore(true, nativeClose);
					} else if (lease.syncWrites("drop") === "dropped") {
						pendingNativeClose = "";
						if (nativeClose) sink.write(nativeClose);
						writer.reemitRestore("leave-alt");
					}
					stopWriter(true);
				} finally {
					// release() can end the input drain, after which the hand-back settles its window: give up first.
					giveUp?.abort();
					release();
					// The interrupted stop finishes its own hand-back.
					if (!interruptsStop) lease.endHandBack();
				}
			}
		},
		holdsTerminal: () => lease.holds(),
		deferOutput: resume => deferOutput(resume, true),
		present: (frame: FramePlan) => {
			if (!running || !holding()) return undefined;
			if (!deferred) deferred = deferOutput(repaintAfterDrain, false);
			if (!deferred) return writer.present(frame);
			// Skipped for the backlog; the last one is still written when the driver stops (a shutdown flush).
			writer.hold(frame);
			return undefined;
		},
		viewportRow: row => (running && holding() ? writer.viewportRow(row) : null),
		replaysOnResize: () => writer.replaysOnWidthChange(),
		writeRaw: (data: string) => {
			if (!running || !holding()) return;
			writer.writeRaw(data);
			// A surface close the queue has not drained yet is replayed if teardown drops the queue; register
			// after the write so an idle queue does not report it drained before it was queued.
			if (lease.reportsBacklog && data.startsWith(TSP_CLOSE_PREFIX)) {
				pendingNativeClose += data;
				const tracked = pendingNativeClose;
				runningWaits.onDrain(() => {
					if (pendingNativeClose === tracked) pendingNativeClose = "";
				});
			}
			// Native (TSP) frames never pass `present`: a terminal that stopped reading them must still read as gone.
			if (lease.reportsBacklog) sampleStall(lease.pending());
		},
		onInput(listener) {
			inputListeners.add(listener);
			return () => inputListeners.delete(listener);
		},
		inject: deliver,
		onResize(listener) {
			resizeListeners.add(listener);
			return () => resizeListeners.delete(listener);
		},
		onCapabilities: listener =>
			terminal.onCapabilities(next => {
				if (!silenced()) listener(next);
			}),
		onReplay(listener) {
			replayListeners.add(listener);
			return () => replayListeners.delete(listener);
		},
		setResizeScrollback(mode) {
			resizeScrollback = mode;
			writer.setResizeScrollback(mode);
		},
		resetDisplay() {
			images.reset();
			writer.resetDisplay();
		},
		setProgress: active => terminal.setProgress(active),
		setCursorShape: shape => terminal.setCursorShape(shape),
		onDisconnect(listener) {
			disconnectListeners.add(listener);
			return () => disconnectListeners.delete(listener);
		},
		setTitle: title => terminal.setTitle(title),
		get tspExpected() {
			return terminal.tspExpected;
		},
		onHelloSettled: listener =>
			terminal.onHelloSettled(() => {
				if (!silenced()) listener();
			}),
		setMouse: (tracking, reportFocus) => terminal.setMouse(tracking, reportFocus),
		refreshAppearance: () => terminal.refreshAppearance(),
		passthrough: sequence => terminal.passthrough(sequence),
		notify(message) {
			const { notify, richNotifications } = terminal.identity;
			sendNotification(message, {
				protocol: notify,
				rich: richNotifications,
				env,
				write: driver.writeRaw,
			});
		},
	};
	return driver;
}

export * from "./contract";
export { FrameWriter, type OutputSink, type ResizeScrollback, streamSink } from "./output";
