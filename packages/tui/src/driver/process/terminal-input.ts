/**
 * The input/lifecycle half of the process terminal driver: raw mode, the
 * stdin decoder, terminal modes, startup probes and their typed reply owners,
 * capabilities, resize, title, mouse and cursor queries.
 *
 * Probe batches end in a DA1 query (`CSI c`). Every terminal answers DA1,
 * and answers in order, so each batch's DA1 reply (`CSI ? … c`) is its
 * sentinel: queries of the batch that got no answer by then are unsupported.
 * Sentinels form a FIFO matched to replies in send order; stray DA1 replies
 * are swallowed all the same.
 */
import * as os from "node:os";
import {
	enableConsoleVtInput,
	MacAppearanceObserver,
	MacOSAppearance,
	restoreConsoleInputMode,
	startConsoleInputReader,
} from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { isDarkBackground, type Rgb } from "../caps/color";
import { detectTerminal } from "../caps/detect";
import { rawBackspaceIsCtrl, synchronizedOutputOverride } from "../caps/env";
import type { InputEvent, TerminalCapabilities } from "../contract";
import { type Clock, systemClock } from "../input/clock";
import { GLYPH_CONFIRMATION_CODEPOINT, GLYPH_SUPPORT_QUERY, glyphRegistrations, parseGlyphReply } from "../glyphs";
import { kittyFilesProbeable, kittyQueryFile } from "../images/kitty";
import { InputDecoder, type InputDecoderOptions } from "../input/decoder";
import type { TerminalReply } from "../input/replies";
import type {
	CursorShape,
	MouseTracking,
	ScreenSwitch,
	TerminalIdentity,
	TerminalInput,
	TerminalPort,
	TerminalStdinListenerMap,
} from "../io";
import { isOrcaPane, isTernPane, TERMINAL_PROFILES } from "../caps/identity";
import { windowsTerminalCellAspect } from "../caps/windows-terminal";
import {
	type Env,
	hasMultiplexerSession,
	insideMultiplexer,
	isHerdrDesktopTerminal,
	isSsh,
	type MultiplexerId,
	multiplexerOwnsColorScheme,
} from "../mux/detect";
import {
	setTmuxPaneApcTitles,
	spawnTmux,
	type TmuxRunner,
	tmuxClientRendersSixel,
	tmuxSessionSpeaksTsp,
	wrapPassthrough,
} from "../mux/tmux";

/** The stdin surface the input half needs (process.stdin satisfies it). */
export interface TtyInput {
	readonly isTTY?: boolean;
	readonly isRaw?: boolean;
	setRawMode?(mode: boolean): unknown;
	on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
	off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
	/** The terminal went away (pane closed, SSH dropped). */
	on(event: "end" | "close" | "error", listener: () => void): unknown;
	off(event: "end" | "close" | "error", listener: () => void): unknown;
	resume(): unknown;
	pause(): unknown;
}

/** The stdout surface the input half reads geometry from (process.stdout satisfies it). */
export interface TtyOutput {
	readonly columns?: number;
	readonly rows?: number;
	on(event: "resize", listener: () => void): unknown;
	off(event: "resize", listener: () => void): unknown;
}

/** Process-level events: SIGWINCH and exit. */
export interface ProcessEvents {
	on(event: "SIGWINCH" | "exit", listener: () => void): unknown;
	off(event: "SIGWINCH" | "exit", listener: () => void): unknown;
}

export interface ProcessInputOptions {
	readonly stdin?: TtyInput;
	readonly stdout?: TtyOutput;
	readonly events?: ProcessEvents;
	readonly env?: Env;
	readonly platform?: NodeJS.Platform;
	readonly clock?: Clock;
	/** A Windows pseudoconsole sits between us and the terminal (default: Windows or WSL). */
	readonly conpty?: boolean;
	/** We own a native Windows console (default: Windows and not served by sshd). */
	readonly nativeWindowsConsole?: boolean;
	/** Bounded wait of `start()` for the startup probes. */
	readonly probeTimeoutMs?: number;
	/** A probe batch without its DA1 answer expires after this long. */
	readonly replyTimeoutMs?: number;
	/** An encoded TSP `q hello` to send with the startup probes; its `r hello` answer sets `capabilities.tsp`. */
	readonly hello?: string;
	/** Event-loop stall probe for raw multi-line bursts. */
	readonly isLoopStalled?: () => boolean;
	/** Runs tmux for the client identity and passthrough lookups. */
	readonly tmux?: TmuxRunner;
	/** The Windows console input mode switch (native console only). Default: `@oh-my-pi/pi-natives`. */
	readonly consoleMode?: ConsoleMode;
	/** Reads Windows Terminal's displayed cell aspect from its settings (genuine local WT only). */
	readonly windowsTerminalCell?: (env: Env, platform: NodeJS.Platform) => Promise<number | null>;
	/** Starts the macOS appearance fallback watcher (terminals without Mode 2031). Default: `@oh-my-pi/pi-natives`. */
	readonly macAppearance?: MacAppearanceWatcherFactory;
	readonly decoder?: Omit<InputDecoderOptions, "clock" | "backspaceIsCtrl">;
}

/** Handle for a running macOS system appearance watcher. */
export interface MacAppearanceWatcher {
	stop(): void;
}

/**
 * Starts reporting the macOS system appearance: once with the current value,
 * then on every change. Injectable so tests can drive appearance events.
 */
export type MacAppearanceWatcherFactory = (report: (appearance: "dark" | "light") => void) => MacAppearanceWatcher;

const watchMacAppearance: MacAppearanceWatcherFactory = report =>
	MacAppearanceObserver.start((error, appearance) => {
		if (error) {
			logger.debug("macOS appearance observer failed", { error: error.message });
			return;
		}
		report(appearance === MacOSAppearance.Dark ? "dark" : "light");
	});

/** Turns on VT input on a native Windows console; returns the previous mode to restore. */
export interface ConsoleMode {
	enable(): number | null;
	restore(mode: number): void;
	/**
	 * Read the console's input in batches on a native thread, in place of `stdin` (libuv takes
	 * ConPTY input about 1 KiB per 10 ms, so a terminal paste of an image crawled). Returns the
	 * stop function; null when the console cannot be read that way, and `stdin` reads it.
	 * `onFail` hears a reader that stopped on its own (a failed console read): no input comes anymore.
	 */
	read?(
		onText: (text: string) => void,
		onResize: (columns: number, rows: number) => void,
		onFail: (reason: string) => void,
	): (() => void) | null;
}

const nativeConsoleMode: ConsoleMode = {
	enable: () => enableConsoleVtInput(),
	restore: mode => {
		restoreConsoleInputMode(mode);
	},
	read: (onText, onResize, onFail) => {
		// Chunks the thread queued before stop still arrive after it: they belong to no session.
		let stopped = false;
		const reader = startConsoleInputReader((error, chunk) => {
			if (stopped) return;
			if (error) {
				logger.warn("console input read failed", { error: String(error) });
				onFail(String(error));
				return;
			}
			if (chunk.columns !== undefined && chunk.rows !== undefined) onResize(chunk.columns, chunk.rows);
			if (chunk.text) onText(chunk.text);
		});
		if (!reader) return null;
		return () => {
			stopped = true;
			reader.stop();
		};
	},
};

const DA1 = "\x1b[c";
/** Image id of the kitty file query (`a=q` keeps nothing under it). */
const KITTY_FILE_QUERY_ID = 1;
/** Bound a shutdown drain even on a silent terminal. After the barrier, wait out one quiet input window. */
const DRAIN_MAX_MS = 1000;
const DRAIN_IDLE_MS = 50;
/**
 * Startup probes go out between these: cursor saved, autowrap off and text
 * concealed, so a reply a terminal echoes instead of answering (or a query it
 * prints) cannot scroll or show, and the cursor comes back where it was.
 */
const PROBE_GUARD_BEGIN = "\x1b7\x1b[?7l\x1b[8m";
const PROBE_GUARD_END = "\x1b[28m\x1b[?7h\x1b8";
/**
 * Normal cursor keys (DECCKM off) and numeric keypad (`rmkx`): a program that
 * left application mode on makes arrows arrive as SS3; reset on entry and on
 * exit so the shell after us does not inherit it either.
 */
const NORMAL_KEYS = "\x1b[?1l\x1b>";

/** Raw-mode restore failures of a revoked pty (terminal closed), which needs no restoring. */
const REVOKED_TTY_ERRNOS = ["EIO", "EBADF", "ENXIO", "ENOTTY"] as const;

/** Whether `error` is a revoked-pty errno, as `.code` or as Bun's codeless "setRawMode failed with errno: <n>". */
function isRevokedTtyError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	if (code) return (REVOKED_TTY_ERRNOS as readonly string[]).includes(code);
	const errno = error instanceof Error ? /setRawMode failed with errno: (\d+)$/.exec(error.message)?.[1] : undefined;
	return errno !== undefined && REVOKED_TTY_ERRNOS.some(name => os.constants.errno[name] === Number(errno));
}
/** OSC 9;4 progress: indeterminate, and cleared. */
const PROGRESS_ACTIVE = "\x1b]9;4;3\x07";
const PROGRESS_CLEAR = "\x1b]9;4;0;\x07";
const PROGRESS_KEEPALIVE_MS = 1000;
/** tmux answers OSC 11 from a cache; an explicit refresh updates it from the outer terminal first. */
const TMUX_BACKGROUND_CACHE_MS = 100;
/** OSC 99 capability query ids: unique per probe within the process. */
let nextNotifyProbe = 1;
/** DECSCUSR parameters (steady shapes; 0 hands the shape back to the terminal's configuration). */
const CURSOR_SHAPES: Readonly<Record<CursorShape, number>> = { default: 0, block: 2, underline: 4, bar: 6 };
const MOUSE_MODES: Readonly<Record<Exclude<MouseTracking, "off">, number>> = { click: 1000, drag: 1002, any: 1003 };
const ALTERNATE_SCROLL_ON = "\x1b[?1007h";
const ALTERNATE_SCROLL_OFF = "\x1b[?1007l";
/** Mode 2031 notifications coalesce into one OSC 11 re-query. */
const SCHEME_DEBOUNCE_MS = 100;
/**
 * Bounded re-queries after an appearance switch whose OSC 11 answer may lag it:
 * the macOS notification reaches the observer and Terminal.app's profile switch
 * at the same moment, and Orca's viewer pushes its new colors to the PTY owner
 * apart from the CSI ?997 it sends, so the first reply can still describe the
 * old background.
 */
const APPEARANCE_REPROBE_DELAYS_MS = [25, 50, 100, 250, 500, 1000] as const;
/** Windows Terminal has no Mode 2031; its background is polled instead. */
const WINDOWS_APPEARANCE_POLL_MS = 30_000;
/**
 * Orca drops a pane's Mode 2031 subscription when the pane reattaches or parks and never
 * notifies a hidden pane, so its background is polled too. Its PTY owner answers OSC 11
 * itself (no round trip to the viewer), which makes a shorter interval than Windows
 * Terminal's cheap.
 */
const ORCA_APPEARANCE_POLL_MS = 12_000;
const CPR_TIMEOUT_MS = 500;
/**
 * WezTerm sizes emoji presentation selectors only from Unicode 14 on: save its
 * version under our label, switch to 14, and pop back to the label on stop.
 */
const WEZTERM_UNICODE_PUSH = "\x1b]1337;UnicodeVersion=push omp\x1b\\\x1b]1337;UnicodeVersion=14\x1b\\";
const WEZTERM_UNICODE_POP = "\x1b]1337;UnicodeVersion=pop omp\x1b\\";
/** A text-default emoji with its presentation selector: two cells by our width table. */
const EMOJI_WIDTH_SAMPLE = "\u2714\uFE0F";
/** Cursor positions the emoji width probe reads (before and after printing the sample). */
const EMOJI_PROBE_REPORTS = 2;
/**
 * How long, in a Herdr desktop terminal, an applied DEC 2048 report that
 * disagrees with the pty size waits for the SIGWINCH that makes them agree.
 */
const HERDR_INBAND_SETTLE_MS = 500;
/**
 * Windows Terminal applies font and cell size settings live, which resizes the
 * grid: its settings are re-read once a burst of resizes settles.
 */
const WT_CELL_REREAD_MS = 250;

interface Sentinel {
	settled: boolean;
	settle(): void;
}

export class ProcessTerminalInput implements TerminalInput {
	readonly #port: TerminalPort;
	readonly #stdin: TtyInput;
	readonly #stdout: TtyOutput;
	readonly #events: ProcessEvents;
	readonly #env: Env;
	readonly #platform: NodeJS.Platform;
	readonly #clock: Clock;
	readonly #wsl: boolean;
	readonly #conpty: boolean;
	readonly #nativeConsole: boolean;
	readonly #probeTimeoutMs: number;
	readonly #replyTimeoutMs: number;
	readonly #hello: string | undefined;
	readonly #decoder: InputDecoder;
	readonly #multiplexer: MultiplexerId | null;
	readonly #tmux: TmuxRunner;
	readonly #consoleMode: ConsoleMode;
	/** OSC 11 answers describe the terminal (Zellij on macOS breaks the passthrough). */
	readonly #backgroundTrusted: boolean;
	/** A multiplexer answers CSI ?996n with its own light/dark mode (Zellij); see `multiplexerOwnsColorScheme`. */
	readonly #schemeOwner: boolean;
	/** In-band reports yield to the pty size once they disagree for long (see `#armHerdrSettle`). */
	readonly #ptyOwnsSize: boolean;
	/** A genuine local Windows Terminal: its settings give the displayed cell aspect. */
	readonly #windowsTerminal: boolean;
	/** An Orca pane: Mode 2031 works but its DECRQM says not, and notifications get lost (see `ORCA_APPEARANCE_POLL_MS`). */
	readonly #orcaPane: boolean;
	readonly #readWindowsTerminalCell: (env: Env, platform: NodeJS.Platform) => Promise<number | null>;
	readonly #macAppearanceWatcher: MacAppearanceWatcherFactory;
	#baseline: TerminalCapabilities;
	readonly #inputListeners = new Set<(event: InputEvent) => void>();
	readonly #resizeListeners = new Set<(columns: number, rows: number) => void>();
	readonly #capabilityListeners = new Set<(capabilities: TerminalCapabilities) => void>();
	readonly #disconnectListeners = new Set<(reason: string) => void>();
	readonly #helloSettledListeners = new Set<() => void>();

	#identity: TerminalIdentity;
	#capabilities: TerminalCapabilities;
	#started = false;
	#drain: { promise: Promise<void>; activity(): void; da1(): void; finish(): void } | undefined;
	#wasRaw = false;
	/** The `hello` went out with this start's mode probes. */
	#helloSent = false;
	/** The batch carrying the `hello` settled without its reply: no TSP terminal reads this pane. */
	#helloUnanswered = false;
	#size: { columns: number; rows: number };
	#sentinels: Sentinel[] = [];
	/** Counts sent queries until the actual reply, even if its probe owner already timed out. */
	#unansweredDa1 = 0;
	#cancels = new Set<() => void>();

	// Keyboard negotiation.
	#kittyFlags: number | null = null;
	#modifyOtherKeys = false;
	#win32Input = false;
	// Modes enabled after DECRQM confirmed them, restored on stop.
	#inBandResize = false;
	#colorSchemeReports = false;
	#restoreModes: number[] = [];
	#mouse: MouseTracking = "off";
	#reportFocus = false;
	#titlePushed = false;
	/** Re-assert bracketed paste before input and output: some hosts reset it (iTerm2's state toggle, tmux panes). */
	#rearmPaste = false;
	/** At most one input-side rearm per read, and only before a paste is open. */
	#rearmPasteOnInput = false;
	/** Glyph Protocol handshake step awaiting a reply. */
	#glyphPhase: "idle" | "support" | "confirm" = "idle";
	/** tmux pane APC titles were turned off for TSP (restored on stop). */
	#tmuxApcTitlesOff = false;
	/** Console input mode to put back (native Windows console). */
	#savedConsoleMode: number | null = null;
	/** Stops the native console reader that replaces `stdin` reads (see {@link ConsoleMode.read}). */
	#stopConsoleReader: (() => void) | null = null;
	/** The size the native console reader last reported; libuv never sees those resizes, so stdout keeps its startup size. */
	#consoleSize: { columns: number; rows: number } | null = null;
	#progress = false;
	#cancelProgress: (() => void) | null = null;
	/** The cursor shape last written; undefined until one is set (and after a stop restored the user's). */
	#cursorShape: CursorShape | undefined;
	// Appearance.
	#backgroundQuery: Sentinel | null = null;
	#backgroundQueued = false;
	#schemeDebounce: (() => void) | null = null;
	/** Last CSI ?997 report from a multiplexer that owns the color scheme; it outranks OSC 11 luminance. */
	#reportedDark: boolean | null = null;
	/** Native appearance watcher for macOS terminals without Mode 2031 notifications (Terminal.app). */
	#macAppearance: MacAppearanceWatcher | undefined;
	#appearanceReprobes: Array<() => void> = [];
	/**
	 * The re-query burst after an Orca CSI ?997: an OSC 11 answer that contradicts the reported mode may
	 * predate the switch, so the latest such answer is held, and published only if the burst ends on it.
	 */
	#schemeBurst: { readonly dark: boolean; held: Rgb | null; final: boolean } | null = null;
	// OSC 99 capability query id while it is pending.
	#notifyProbe: string | null = null;
	// Graphics.
	/** The pending kitty file query's answer. */
	#kittyFileQuery: { ok: boolean } | null = null;
	#sixelAdvertised = false;
	#sixelGeometry = false;
	#forcedImages: boolean;
	/** The attached tmux client draws SIXEL (asked once). */
	#tmuxClientSixel: boolean | undefined;
	/** iTerm2 reported its cell with the backing scale; its `CSI 16 t` answer (points) no longer sets the cell. */
	#scaledCell = false;
	// Cursor position.
	#cpr: PromiseWithResolvers<{ row: number; col: number } | null> | null = null;
	/** Herdr only: drops an applied in-band report the pty size has not come to match. */
	#cancelHerdrSettle: (() => void) | null = null;
	/** Bumped per settings read; a read that lands after a newer one began (or after stop) is dropped. */
	#cellAspectRead = 0;
	#cellAspectDebounce: (() => void) | null = null;
	/** Ends `start()`'s wait on its settings read; `#quiesce()` calls it so a stop never waits on the filesystem. */
	#releaseCellAspectWait: (() => void) | null = null;
	// Emoji presentation.
	/**
	 * DEC 1007 (alternate scroll: wheel → arrow keys on the alternate screen) was reported reset, so we own it.
	 * It is set only while the writer has the alternate screen up and cleared on leaving it: some terminals (Kaku)
	 * apply it to the normal screen too, where it would turn the wheel into history navigation instead of scrollback.
	 * iTerm2 resets it on every `OSC 133;A` prompt mark, so it is re-asserted on each alternate-screen entry and
	 * whenever mouse reporting turns off there.
	 */
	#alternateScroll = false;
	/** The writer has the alternate screen up (see {@link switchScreen}). */
	#alternate = false;
	/** DEC 2027 (grapheme clustering) was reset and we set it (cleared on stop). */
	#graphemeClustering = false;
	/** WezTerm's Unicode version was pushed and set to 14 (popped on stop). */
	#unicodeVersionPushed = false;
	/** The DECRPM status for 2027, once reported. */
	#graphemeStatus: number | null = null;
	/** `start()` has not resolved yet: the emoji width probe may still print. */
	#startup = false;
	/** Cursor reports the emoji width probe collected; null when no probe is pending. */
	#emojiProbe: { row: number; col: number }[] | null = null;
	#lastIdempotentRestore = "";
	#lastPopRestore = "";

	constructor(port: TerminalPort, options: ProcessInputOptions = {}) {
		this.#port = port;
		this.#stdin = options.stdin ?? process.stdin;
		this.#stdout = options.stdout ?? process.stdout;
		this.#events = options.events ?? process;
		this.#env = options.env ?? Bun.env;
		this.#platform = options.platform ?? process.platform;
		this.#clock = options.clock ?? systemClock;
		this.#probeTimeoutMs = options.probeTimeoutMs ?? 250;
		this.#replyTimeoutMs = options.replyTimeoutMs ?? 5000;
		this.#hello = options.hello;
		const env = this.#env;
		const detected = detectTerminal(env, { platform: this.#platform, conpty: options.conpty, tmux: options.tmux });
		this.#wsl = detected.wsl;
		this.#conpty = detected.identity.conpty;
		this.#nativeConsole = options.nativeWindowsConsole ?? (this.#platform === "win32" && !isSsh(env));
		this.#multiplexer = detected.identity.multiplexer;
		this.#tmux = options.tmux ?? spawnTmux;
		this.#consoleMode = options.consoleMode ?? nativeConsoleMode;
		this.#windowsTerminal = detected.identity.id === "windowsTerminal";
		this.#orcaPane = isOrcaPane(env);
		this.#readWindowsTerminalCell = options.windowsTerminalCell ?? windowsTerminalCellAspect;
		this.#macAppearanceWatcher = options.macAppearance ?? watchMacAppearance;
		this.#backgroundTrusted = !(this.#platform === "darwin" && hasMultiplexerSession("zellij", env));
		this.#schemeOwner = multiplexerOwnsColorScheme(env);
		// A grid-owning multiplexer inside the Herdr terminal (one known only by TERM
		// included) owns its own pty, so its reports keep their precedence.
		this.#ptyOwnsSize = isHerdrDesktopTerminal(env) && !insideMultiplexer(env);
		this.#identity = detected.identity;
		this.#baseline = detected.capabilities;
		this.#capabilities = this.#baseline;
		this.#forcedImages = env.PI_FORCE_IMAGE_PROTOCOL !== undefined && env.PI_FORCE_IMAGE_PROTOCOL !== "";
		this.#size = this.#osSize();

		this.#decoder = new InputDecoder(
			{ input: event => this.#onInput(event), reply: reply => this.#onReply(reply) },
			{ ...options.decoder, clock: this.#clock, backspaceIsCtrl: rawBackspaceIsCtrl(env) },
		);
		this.#decoder.isStalled = options.isLoopStalled;
	}

	get columns(): number {
		return this.#size.columns;
	}

	get rows(): number {
		return this.#size.rows;
	}

	get capabilities(): TerminalCapabilities {
		return this.#capabilities;
	}

	get identity(): TerminalIdentity {
		return this.#identity;
	}

	/** Output should re-assert bracketed paste (`CSI ? 2004 h`) ahead of each write. */
	get rearmsPaste(): boolean {
		return this.#started && this.#rearmPaste;
	}

	onInput(listener: (event: InputEvent) => void): () => void {
		this.#inputListeners.add(listener);
		return () => this.#inputListeners.delete(listener);
	}

	onResize(listener: (columns: number, rows: number) => void): () => void {
		this.#resizeListeners.add(listener);
		return () => this.#resizeListeners.delete(listener);
	}

	onCapabilities(listener: (capabilities: TerminalCapabilities) => void): () => void {
		this.#capabilityListeners.add(listener);
		return () => this.#capabilityListeners.delete(listener);
	}

	onDisconnect(listener: (reason: string) => void): () => void {
		this.#disconnectListeners.add(listener);
		return () => this.#disconnectListeners.delete(listener);
	}

	get tspExpected(): boolean {
		return this.#started && this.#helloSent && !this.#helloUnanswered && isTernPane(this.#env);
	}

	onHelloSettled(listener: () => void): () => void {
		this.#helloSettledListeners.add(listener);
		return () => this.#helloSettledListeners.delete(listener);
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#lastIdempotentRestore = "";
		this.#lastPopRestore = "";
		this.#enterRawMode();
		if (this.#nativeConsole) this.#savedConsoleMode = this.#consoleMode.enable();
		// Only a console in VT input mode reports what a terminal sends; any other is read through stdin.
		if (this.#savedConsoleMode !== null) {
			this.#stopConsoleReader =
				this.#consoleMode.read?.(
					this.#onData,
					(columns, rows) => {
						this.#consoleSize = { columns, rows };
						this.#resize(this.#consoleSize);
					},
					() => this.#disconnected("stdin failed"),
				) ?? null;
		}
		if (!this.#stopConsoleReader) this.#stdin.on("data", this.#onData);
		this.#stdin.on("end", this.#onEnd);
		this.#stdin.on("close", this.#onClose);
		this.#stdin.on("error", this.#onError);
		if (!this.#stopConsoleReader) this.#stdin.resume();
		this.#stdout.on("resize", this.#onOsResize);
		if (this.#platform !== "win32") this.#events.on("SIGWINCH", this.#onOsResize);
		this.#events.on("exit", this.#onExit);
		this.#size = this.#osSize();
		// Awaited with the probes: the first frame (a resumed transcript's images included) lays images out with it.
		const cellAspect = this.#windowsTerminal ? this.#awaitCellAspect() : undefined;
		// tmux forwards paste markers only while the pane's own 2004 flag is set, and may not answer DECRQM 2004.
		this.#rearmPaste = this.#multiplexer === "tmux";
		this.#startup = true;
		let unicode = "";
		if (this.#identity.id === "wezterm" && !insideMultiplexer(this.#env)) {
			unicode = WEZTERM_UNICODE_PUSH;
			this.#unicodeVersionPushed = true;
		}

		this.#port.write(`\x1b[?2004h${NORMAL_KEYS}${unicode}${PROBE_GUARD_BEGIN}`);
		// Unicode 14 widths advance U+FE0F two cells.
		if (unicode) this.#setVs16Wide(true);
		const keyboard = this.#probe("\x1b[?u", () => {
			if (this.#kittyFlags === null) this.#enableKeyboardFallback();
		});
		const background = this.#queryBackground();
		// A multiplexer that owns the color scheme answers CSI ?996n itself; that
		// CSI ?997 reply then outranks the forwarded OSC 11 background.
		if (this.#schemeOwner) this.#port.write("\x1b[?996n");
		const modes = this.#probe(this.#modeQueries(), () => this.#modesSettled());
		this.#port.write(PROBE_GUARD_END);

		const { promise: timeout, resolve } = Promise.withResolvers<void>();
		const cancel = this.#schedule(this.#probeTimeoutMs, resolve);
		await Promise.race([Promise.all([keyboard, background, modes, cellAspect]), timeout]);
		cancel();
		this.#startup = false;
	}

	/**
	 * Leave echo off and keep consuming bytes after the last frame and surface close.
	 * Only TSP has asynchronous frame acks: fence it with DA1, behind all older
	 * probe sentinels. A plain terminal needs no new query (or reply) on exit, but
	 * an Orca pane's appearance query still in flight (it is polled) is waited out:
	 * its replies would land in the next program as text.
	 */
	drainInput(flush: () => Promise<void>): Promise<void> {
		if (this.#drain) return this.#drain.promise;
		if (!this.#started || !this.#stdin.isTTY) {
			this.stop();
			return flush();
		}
		const fence = this.#capabilities.tsp || this.tspExpected;
		const appearanceQuery = this.#orcaPane ? this.#backgroundQuery : null;
		let pending = appearanceQuery ? this.#sentinels.indexOf(appearanceQuery) + 1 : 0;
		if (fence) pending = this.#unansweredDa1 + 1;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let flushed = false;
		let finished = false;
		let cancelIdle: (() => void) | undefined;
		const finish = (): void => {
			finished = true;
			cancelIdle?.();
			cancelDeadline?.();
			resolve();
		};
		let cancelDeadline: (() => void) | undefined;
		const activity = (): void => {
			if (!flushed || finished || pending > 0) return;
			cancelIdle?.();
			cancelIdle = this.#clock.schedule(DRAIN_IDLE_MS, finish);
		};
		this.#drain = {
			promise,
			activity,
			da1: () => {
				if (pending > 0 && --pending === 0) activity();
			},
			finish,
		};
		this.#quiesce();
		if (fence) this.#port.write(DA1);
		void flush().then(() => {
			if (finished) return;
			// The driver bounds the flush. Only now can the last DA1 have reached the terminal.
			cancelDeadline = this.#clock.schedule(DRAIN_MAX_MS, finish);
			flushed = true;
			activity();
		}, reject);
		return promise;
	}

	#quiesce(): void {
		this.#started = false;
		this.#stopMacAppearanceFallback();
		for (const cancel of this.#cancels) cancel();
		this.#cancels.clear();
		this.#schemeDebounce = null;
		this.#cellAspectDebounce = null;
		this.#releaseCellAspectWait?.();
		this.#reportedDark = null;
		this.#cancelHerdrSettle = null;
		while (this.#sentinels.length) this.#sentinels[0]!.settle();
		this.#unansweredDa1 = 0;
		this.#backgroundQuery = null;
		this.#backgroundQueued = false;
		this.#startup = false;
		this.#emojiProbe = null;
		if (this.#cpr) {
			this.#cpr.resolve(null);
			this.#cpr = null;
		}
		this.#syncCprPending();

		const idempotentRestore = this.#idempotentRestoreSequence();
		const popRestore = this.#popRestoreSequence();
		this.#lastIdempotentRestore = idempotentRestore;
		this.#lastPopRestore = popRestore;
		this.#port.write(`${idempotentRestore}${popRestore}`);
		this.#cursorShape = undefined;
		this.#progress = false;
		this.#cancelProgress = null;
		this.#rearmPaste = false;
	}

	restoreSequence(options?: { readonly idempotentOnly?: boolean }): string {
		const idempotent = this.#started ? this.#idempotentRestoreSequence() : this.#lastIdempotentRestore;
		if (options?.idempotentOnly) return idempotent;
		const pop = this.#started ? this.#popRestoreSequence() : this.#lastPopRestore;
		return `${idempotent}${pop}`;
	}

	stdinListeners(): TerminalStdinListenerMap {
		return { data: this.#onData, end: this.#onEnd, close: this.#onClose, error: this.#onError };
	}

	stop(): void {
		if (!this.#started && !this.#drain) return;
		try {
			if (this.#started) this.#quiesce();
		} finally {
			this.#drain?.finish();
			this.#drain = undefined;
			this.#decoder.clear();
			this.#stopConsoleReader?.();
			this.#stopConsoleReader = null;
			this.#consoleSize = null;
			this.#stdin.off("data", this.#onData);
			this.#stdin.off("end", this.#onEnd);
			this.#stdin.off("close", this.#onClose);
			this.#stdin.off("error", this.#onError);
			this.#stdin.pause();
			this.#stdout.off("resize", this.#onOsResize);
			if (this.#platform !== "win32") this.#events.off("SIGWINCH", this.#onOsResize);
			this.#events.off("exit", this.#onExit);
			try {
				if (this.#tmuxApcTitlesOff) {
					setTmuxPaneApcTitles(true, this.#env, this.#tmux);
					this.#tmuxApcTitlesOff = false;
				}
				if (this.#savedConsoleMode !== null) {
					this.#consoleMode.restore(this.#savedConsoleMode);
					this.#savedConsoleMode = null;
				}
			} finally {
				this.#leaveRawMode();
			}
		}

		this.#kittyFlags = null;
		this.#modifyOtherKeys = false;
		this.#win32Input = false;
		this.#decoder.kitty = false;
		this.#decoder.win32 = false;
		this.#inBandResize = false;
		this.#colorSchemeReports = false;
		this.#restoreModes = [];
		this.#mouse = "off";
		this.#reportFocus = false;
		this.#titlePushed = false;
		this.#sixelAdvertised = false;
		this.#sixelGeometry = false;
		this.#notifyProbe = null;
		this.#glyphPhase = "idle";
		this.#helloSent = false;
		this.#graphemeClustering = false;
		this.#alternateScroll = false;
		this.#alternate = false;
		this.#unicodeVersionPushed = false;
		this.#graphemeStatus = null;
		this.#identity = { ...this.#identity, richNotifications: false };
		// A later start probes afresh; nothing learned from this session's terminal carries over.
		this.#update(this.#baseline);
	}

	setTitle(title: string): void {
		if (!this.#started) return;
		const clean = title.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
		let out = "";
		if (!this.#titlePushed) {
			// Save the terminal's title on its stack so stop() can put it back.
			out += "\x1b[22;0t";
			this.#titlePushed = true;
		}
		this.#port.write(`${out}\x1b]0;${clean}\x07`);
	}

	setMouse(tracking: MouseTracking, reportFocus = false): void {
		if (!this.#started) return;
		if (this.#reportFocus !== reportFocus) {
			this.#reportFocus = reportFocus;
			this.#port.write(reportFocus ? "\x1b[?1004h" : "\x1b[?1004l");
		}
		if (tracking === this.#mouse) return;
		let out = this.#mouse === "off" ? "" : `\x1b[?${MOUSE_MODES[this.#mouse]}l`;
		if (tracking !== "off") out += `\x1b[?${MOUSE_MODES[tracking]}h\x1b[?1006h`;
		else out += this.#alternateScroll && this.#alternate ? `\x1b[?1006l${ALTERNATE_SCROLL_ON}` : "\x1b[?1006l";
		this.#mouse = tracking;
		this.#port.write(out);
	}

	refreshAppearance(): void {
		if (!this.#started) return;
		if (this.#multiplexer === "tmux" && this.#backgroundTrusted) {
			this.#port.write(wrapPassthrough("\x1b]11;?\x07", "tmux"));
			this.#schedule(TMUX_BACKGROUND_CACHE_MS, () => void this.#queryBackground());
			return;
		}
		void this.#queryBackground();
	}

	/** Set the hardware cursor's shape (DECSCUSR); an unchanged shape writes nothing. */
	setCursorShape(shape: CursorShape): void {
		if (!this.#started || shape === this.#cursorShape) return;
		this.#cursorShape = shape;
		this.#port.write(`\x1b[${CURSOR_SHAPES[shape]} q`);
	}

	/**
	 * Show (or clear) the terminal's indeterminate progress indicator (OSC 9;4).
	 * Terminals that expire it without a heartbeat get it re-sent every second.
	 */
	setProgress(active: boolean): void {
		if (!this.#started || active === this.#progress) return;
		this.#progress = active;
		this.#cancelProgress?.();
		this.#cancelProgress = null;
		if (!active) {
			this.#port.write(PROGRESS_CLEAR);
			return;
		}
		this.#port.write(PROGRESS_ACTIVE);
		if (!TERMINAL_PROFILES[this.#identity.id].progressKeepalive) return;
		const beat = (): void => {
			this.#cancelProgress = this.#schedule(PROGRESS_KEEPALIVE_MS, () => {
				this.#port.write(PROGRESS_ACTIVE);
				beat();
			});
		};
		beat();
	}

	queryCursor(): Promise<{ readonly row: number; readonly col: number } | null> {
		if (this.#cpr) return this.#cpr.promise;
		const request = Promise.withResolvers<{ row: number; col: number } | null>();
		this.#cpr = request;
		this.#syncCprPending();
		const cancel = this.#schedule(CPR_TIMEOUT_MS, () => this.#settleCursor(null));
		void request.promise.then(cancel);
		this.#port.write("\x1b[6n");
		return request.promise;
	}

	/**
	 * Ask whether the terminal loads kitty images from our files (`t=f`), naming `path` (a PNG):
	 * true when it answers OK ahead of the query's DA1 sentinel. Unanswered (a terminal that ignores
	 * the query answers DA1 alone), refused, or not asked (see `kittyFilesProbeable`; nothing is
	 * written then): false. Bounded by the startup probe wait.
	 */
	queryKittyFile(path: string): Promise<boolean> {
		const query = kittyQueryFile(path, KITTY_FILE_QUERY_ID);
		const probeable = kittyFilesProbeable(this.#env, { images: this.#capabilities.images, ssh: this.#identity.ssh });
		if (!this.#started || !probeable || query === null || this.#kittyFileQuery) return Promise.resolve(false);
		const answer = { ok: false };
		this.#kittyFileQuery = answer;
		const { promise: timeout, resolve } = Promise.withResolvers<void>();
		const cancel = this.#schedule(this.#probeTimeoutMs, resolve);
		return Promise.race([this.#probe(query, () => {}), timeout]).then(() => {
			cancel();
			if (this.#kittyFileQuery === answer) this.#kittyFileQuery = null;
			return answer.ok;
		});
	}

	passthrough(sequence: string): string {
		return wrapPassthrough(sequence, this.#multiplexer);
	}

	switchScreen(alternate: boolean): ScreenSwitch {
		this.#alternate = alternate;
		const scroll = this.#alternateScroll ? (alternate ? ALTERNATE_SCROLL_ON : ALTERNATE_SCROLL_OFF) : "";
		if (this.#kittyFlags !== null) {
			// Kitty flags are per screen: push on entry, pop before leaving, and re-assert the main
			// screen's flags after (some Windows Terminal builds drop them on `?1049l`).
			return alternate
				? { before: "", after: `\x1b[>${this.#kittyFlags}u${scroll}` }
				: { before: `\x1b[<u${scroll}`, after: `\x1b[=${this.#kittyFlags};1u` };
		}
		// modifyOtherKeys is one global flag: re-assert on entry, never reset on exit.
		if (alternate) return { before: "", after: `${this.#modifyOtherKeys ? "\x1b[>4;2m" : ""}${scroll}` };
		return { before: scroll, after: "" };
	}

	// ── Lifecycle internals ───────────────────────────────────────────────

	#enterRawMode(): void {
		const stdin = this.#stdin;
		if (!stdin.isTTY || !stdin.setRawMode) return;
		this.#wasRaw = stdin.isRaw ?? false;
		try {
			stdin.setRawMode(true);
		} catch (error) {
			logger.warn("failed to enable raw mode", { error: String(error) });
		}
	}

	#leaveRawMode(): void {
		const stdin = this.#stdin;
		if (!stdin.isTTY || !stdin.setRawMode) return;
		try {
			stdin.setRawMode(this.#wasRaw);
		} catch (error) {
			if (isRevokedTtyError(error)) return;
			throw error;
		}
	}

	#idempotentRestoreSequence(): string {
		let out = this.#progress ? PROGRESS_CLEAR : "";
		if (this.#reportFocus) out += "\x1b[?1004l";
		if (this.#mouse !== "off") out += `\x1b[?${MOUSE_MODES[this.#mouse]}l\x1b[?1006l`;
		if (this.#modifyOtherKeys) out += "\x1b[>4;0m";
		if (this.#win32Input) out += "\x1b[?9001l";
		if (this.#inBandResize) out += "\x1b[?2048l";
		if (this.#colorSchemeReports) out += "\x1b[?2031l";
		for (const mode of this.#restoreModes) out += `\x1b[?${mode}h`;
		// 5522 (enhanced paste) is the app's to turn on; a handoff must never leave it set for the next program.
		out += "\x1b[?2004l\x1b[?5522l";
		// The user's own cursor shape: a Vim Normal-mode block must not outlive the session in their shell.
		if (this.#cursorShape !== undefined && this.#cursorShape !== "default") out += "\x1b[0 q";
		// Mouse reporting off whoever turned it on: a program that shared the terminal may have left it set.
		out += `\x1b[?1006l\x1b[?1003l\x1b[?1000l${NORMAL_KEYS}`;
		if (this.#alternateScroll) out += ALTERNATE_SCROLL_OFF;
		if (this.#graphemeClustering) out += "\x1b[?2027l";
		return out;
	}

	#popRestoreSequence(): string {
		let out = "";
		if (this.#kittyFlags !== null) out += "\x1b[<u";
		if (this.#titlePushed) out += "\x1b[23;0t";
		if (this.#unicodeVersionPushed) out += WEZTERM_UNICODE_POP;
		return out;
	}

	readonly #onExit = (): void => {
		try {
			this.stop();
		} catch (error) {
			logger.warn("failed to restore raw mode on exit", { error: String(error) });
		}
	};

	#disconnected(reason: string): void {
		if (!this.#started) return;
		for (const listener of this.#disconnectListeners) listener(reason);
	}

	readonly #onEnd = (): void => this.#disconnected("stdin ended");
	readonly #onClose = (): void => this.#disconnected("stdin closed");
	readonly #onError = (): void => this.#disconnected("stdin failed");

	readonly #onData = (chunk: Buffer | string): void => {
		this.#rearmPasteOnInput = !this.#drain && this.#rearmPaste && !this.#decoder.inPaste;
		this.#drain?.activity();
		this.#decoder.process(chunk);
	};

	#osSize(): { columns: number; rows: number } {
		const columns = this.#stdout.columns;
		const rows = this.#stdout.rows;
		return { columns: columns && columns > 0 ? columns : 80, rows: rows && rows > 0 ? rows : 24 };
	}

	readonly #onOsResize = (): void => {
		this.#resize(this.#osSize());
	};

	/** The pty size: the native console reader's last report, else stdout's, keeping the current dimension where stdout reports none. */
	#ptySize(): { columns: number; rows: number } {
		if (this.#consoleSize) return this.#consoleSize;
		const columns = this.#stdout.columns;
		const rows = this.#stdout.rows;
		return {
			columns: columns && columns > 0 ? columns : this.#size.columns,
			rows: rows && rows > 0 ? rows : this.#size.rows,
		};
	}

	/**
	 * In a Herdr desktop terminal, drop an applied in-band report once it has
	 * disagreed with the pty size for {@link HERDR_INBAND_SETTLE_MS}. Herdr
	 * reports the smaller size of a peek but sends no report when the terminal
	 * returns to its pane. Read after that return's SIGWINCH (or with the peek's
	 * SIGWINCH coalesced away while the event loop was busy), the peek report
	 * pinned rows and columns to the peek until the next OS resize. Herdr keeps
	 * the pty size in step with the pane, so the pty wins there; elsewhere
	 * in-band stays authoritative, as it can be more accurate than the ioctl
	 * under multiplexers. The report's cell pixel size is kept.
	 */
	#armHerdrSettle(): void {
		this.#cancelHerdrSettle?.();
		this.#cancelHerdrSettle = null;
		if (!this.#ptyOwnsSize) return;
		const pty = this.#ptySize();
		if (pty.columns === this.#size.columns && pty.rows === this.#size.rows) return;
		this.#cancelHerdrSettle = this.#schedule(HERDR_INBAND_SETTLE_MS, () => {
			this.#cancelHerdrSettle = null;
			this.#resize(this.#ptySize());
		});
	}

	#resize(size: { columns: number; rows: number }): void {
		if (size.columns === this.#size.columns && size.rows === this.#size.rows) return;
		this.#size = size;
		if (this.#windowsTerminal && this.#started) {
			this.#cellAspectDebounce?.();
			this.#cellAspectDebounce = this.#schedule(WT_CELL_REREAD_MS, () => {
				this.#cellAspectDebounce = null;
				void this.#readCellAspect();
			});
		}
		for (const listener of this.#resizeListeners) listener(size.columns, size.rows);
	}

	#readCellAspect(): Promise<void> {
		const read = ++this.#cellAspectRead;
		return this.#readWindowsTerminalCell(this.#env, this.#platform).then(
			cellAspect => {
				if (this.#started && read === this.#cellAspectRead) this.#update({ cellAspect });
			},
			(error: unknown) => {
				logger.debug("pi-tui: Windows Terminal cell aspect read failed", { error: String(error) });
			},
		);
	}

	/** The startup read, as a wait that also ends when `#quiesce()` releases it. */
	#awaitCellAspect(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const release = (): void => {
			if (this.#releaseCellAspectWait === release) this.#releaseCellAspectWait = null;
			resolve();
		};
		this.#releaseCellAspectWait = release;
		void this.#readCellAspect().finally(release);
		return promise;
	}

	#schedule(ms: number, fn: () => void): () => void {
		const cancel = this.#clock.schedule(ms, () => {
			this.#cancels.delete(cancel);
			fn();
		});
		this.#cancels.add(cancel);
		return () => {
			this.#cancels.delete(cancel);
			cancel();
		};
	}

	#update(patch: Partial<TerminalCapabilities>): void {
		const next = { ...this.#capabilities, ...patch };
		if (Bun.deepEquals(next, this.#capabilities)) return;
		this.#capabilities = next;
		for (const listener of this.#capabilityListeners) listener(next);
	}

	#onInput(event: InputEvent): void {
		if (!this.#started) return;
		// Recover a reset before the next paste, but never write in response to focus loss or a reply.
		if (
			this.#rearmPasteOnInput &&
			(event.type === "key" || event.type === "mouse" || (event.type === "focus" && event.focused))
		) {
			this.#rearmPasteOnInput = false;
			this.#port.write("\x1b[?2004h");
		}
		// Orca may have shown this pane after a switch it never reported: catch up on focus.
		if (event.type === "focus" && event.focused && this.#orcaPane && this.#reportFocus) {
			void this.#queryBackground();
		}
		if (event.type === "tsp" && event.verb === "r" && !this.#capabilities.tsp) {
			try {
				const reply = JSON.parse(event.body) as { r?: unknown };
				if (reply.r === "hello") this.#update({ tsp: true });
			} catch {
				// Not JSON: not a hello reply.
			}
		}
		for (const listener of this.#inputListeners) listener(event);
	}

	// ── Probes ────────────────────────────────────────────────────────────

	/** Write `queries` followed by a DA1 sentinel; `onSettle` runs once its answer (or the expiry) arrives. */
	#probe(queries: string, onSettle: () => void): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const sentinel: Sentinel = {
			settled: false,
			settle: () => {
				if (sentinel.settled) return;
				sentinel.settled = true;
				cancelExpiry();
				const index = this.#sentinels.indexOf(sentinel);
				if (index >= 0) this.#sentinels.splice(index, 1);
				if (this.#started) onSettle();
				resolve();
			},
		};
		const cancelExpiry = this.#schedule(this.#replyTimeoutMs, () => sentinel.settle());
		this.#sentinels.push(sentinel);
		this.#unansweredDa1++;
		this.#port.write(queries + DA1);
		return promise;
	}

	#modeQueries(): string {
		// DECRQM: synchronized output, in-band resize, color-scheme reports, bracketed paste,
		// xterm scroll-to-bottom on output/keypress, alternate scroll.
		let out = "\x1b[?2026$p\x1b[?2048$p\x1b[?2031$p\x1b[?2004$p\x1b[?1010$p\x1b[?1011$p\x1b[?1007$p";
		// Grapheme clustering (emoji presentation widths); a multiplexer's grid decides those itself.
		if (!insideMultiplexer(this.#env)) out += "\x1b[?2027$p";
		// XTVERSION and the cell size in pixels. iTerm2 answers `CSI 16 t` in points, so it is also asked
		// for the cell and backing scale (no passthrough for OSC 1337 inside a multiplexer).
		out += "\x1b[>0q\x1b[16t";
		if (this.#identity.id === "iterm2" && !insideMultiplexer(this.#env)) out += "\x1b]1337;ReportCellSize\x1b\\";
		// XTSMGRAPHICS (SIXEL geometry), when no protocol is known: the one image upgrade a probe makes.
		if (this.#capabilities.images === null && !this.#forcedImages) out += "\x1b[?2;1;0S";
		// Structured OSC 99 notifications only once the terminal lists `title` among its payload types.
		// Never behind a multiplexer: it forwards the query but cannot route the reply back to the
		// pane, so the reply would leak into the pane as text.
		if (this.#identity.notify === "osc99" && !insideMultiplexer(this.#env)) {
			this.#notifyProbe = `omp-probe-${nextNotifyProbe++}`;
			out += `\x1b]99;i=${this.#notifyProbe}:p=?;\x1b\\`;
		}
		// Glyph Protocol support; never behind a multiplexer (the APC reply cannot route back to the pane).
		if (this.#env.PI_NO_GLYPH_PROTOCOL !== "1" && !insideMultiplexer(this.#env)) {
			this.#glyphPhase = "support";
			out += GLYPH_SUPPORT_QUERY;
		}
		if (this.#hello) {
			const blocker = this.#tspBlocker();
			if (blocker === null) {
				if (this.#multiplexer === "tmux") {
					setTmuxPaneApcTitles(false, this.#env, this.#tmux);
					this.#tmuxApcTitlesOff = true;
				}
				out += this.#hello;
				this.#helloSent = true;
			} else {
				logger.debug("TSP: hello not sent", { reason: blocker });
			}
		}
		return out;
	}

	/** Why a TSP `hello` cannot reach the terminal from here, or null when it can. */
	#tspBlocker(): string | null {
		const env = this.#env;
		const override = env.PI_TUI_NATIVE;
		if (override === "0") return "PI_TUI_NATIVE=0";
		// Tern's own per-run switch, which its SDKs and agent CLI wrappers honor too; `PI_TUI_NATIVE=1` doesn't override it.
		if (env.TERN_TSP === "0") return "TERN_TSP=0";
		// tmux makes APC bodies the pane title unless the hosting terminal asked for TSP through `@tern-tsp`.
		if (env.TMUX) {
			return tmuxSessionSpeaksTsp(env, this.#tmux) ? null : "inside a tmux session without the @tern-tsp option";
		}
		if (override === "1") return null;
		// In a Tern pane only a session marker counts (Tern panes often inherit a multiplexer TERM).
		const tern = isTernPane(env);
		const gridOwner = tern
			? (["herdr", "screen", "zellij", "cmux", "wmux"] as const).find(id => hasMultiplexerSession(id, env))
			: insideMultiplexer(env)
				? this.#multiplexer
				: undefined;
		if (gridOwner) return `inside a ${gridOwner} session, which swallows APC`;
		if (env.DEVENV_RELOAD_FILE) return "inside devenv's reloading shell, which redraws the pane and drops APC";
		return null;
	}

	/** Advance the Glyph Protocol handshake; true when `raw` was one of its replies. */
	#onGlyphReply(raw: string): boolean {
		const reply = parseGlyphReply(raw);
		if (!reply) return false;
		if (reply.verb === "s" && this.#glyphPhase === "support") {
			// Every bundled outline is `fmt=glyf`.
			if (!reply.formats.includes("glyf")) {
				this.#glyphPhase = "idle";
				return true;
			}
			this.#glyphPhase = "confirm";
			void this.#probe(glyphRegistrations(), () => {
				this.#glyphPhase = "idle";
			});
		} else if (reply.verb === "q" && this.#glyphPhase === "confirm" && reply.cp === GLYPH_CONFIRMATION_CODEPOINT) {
			this.#glyphPhase = "idle";
			// A capability, so the app hears it: the confirmation lands after `start()` resolves.
			if (reply.coverage.includes("glossary")) this.#update({ glyphs: true });
			else logger.warn("pi-tui: Glyph Protocol registration not served from the glossary");
		}
		return true;
	}

	#modesSettled(): void {
		// The batch's DA1 arrived first: no OSC 99 report is coming.
		this.#notifyProbe = null;
		if (this.#glyphPhase === "support") this.#glyphPhase = "idle";
		// Tern answers the `hello` ahead of DA1; tmux answers DA1 itself, so its DA1 says nothing.
		if (this.#helloSent && this.#multiplexer !== "tmux") {
			if (!this.#capabilities.tsp) this.#onHelloUnanswered();
			for (const listener of this.#helloSettledListeners) listener();
		}
		this.#decideSixel();
		const pollable = this.#platform === "win32" && Boolean(this.#env.WT_SESSION);
		if (this.#orcaPane) this.#pollAppearance(ORCA_APPEARANCE_POLL_MS);
		else if (pollable && !this.#colorSchemeReports) this.#pollAppearance(WINDOWS_APPEARANCE_POLL_MS);
		if (this.#platform === "darwin" && !this.#notifiesAppearance) this.#startMacAppearanceFallback();
		if (this.#emojiProbeNeeded()) this.#probeEmojiWidth();
	}

	/**
	 * No Tern reads this pane: a `TERM_PROGRAM=tern` here was inherited by an
	 * emulator launched from a Tern shell (an editor's xterm.js terminal), which
	 * must not get Tern's profile (Kitty Unicode placeholders, OSC 99). Identify
	 * it without that name; what the probes reported stands.
	 */
	#onHelloUnanswered(): void {
		this.#helloUnanswered = true;
		if (this.#identity.id !== "tern") return;
		const detected = detectTerminal(this.#env, {
			platform: this.#platform,
			conpty: this.#conpty,
			tmux: this.#tmux,
			inheritedProgram: true,
		});
		this.#identity = { ...detected.identity, version: this.#identity.version };
		this.#baseline = detected.capabilities;
		const { truecolor, colors, hyperlinks, textSizing, images, styledUnderlines } = detected.capabilities;
		this.#update({ truecolor, colors, hyperlinks, textSizing, images, styledUnderlines });
	}

	/** Whether to measure the U+FE0F advance: an unknown profile that 2027 did not settle, still in startup. */
	#emojiProbeNeeded(): boolean {
		if (!this.#startup || insideMultiplexer(this.#env)) return false;
		if (TERMINAL_PROFILES[this.#identity.id].emojiVs16 !== "probe") return false;
		return this.#graphemeStatus === null || this.#graphemeStatus === 0;
	}

	/**
	 * Print the sample between two cursor reports, then put the cursor back and
	 * erase the sample's cells. The reports come back ahead of any later CPR
	 * (the viewport anchor's), and `#onReply` routes them here in that order.
	 * Sent only before `start()` resolves, so it never lands inside a frame.
	 */
	#probeEmojiWidth(): void {
		const reports: { row: number; col: number }[] = [];
		this.#emojiProbe = reports;
		this.#syncCprPending();
		const sample = `${PROBE_GUARD_BEGIN}\x1b[6n${EMOJI_WIDTH_SAMPLE}\x1b[6n${PROBE_GUARD_END}\x1b[2X`;
		void this.#probe(sample, () => {
			if (this.#emojiProbe === reports) this.#emojiProbe = null;
			this.#syncCprPending();
			const [before, after] = reports;
			// Autowrap is off while it prints: too close to the right edge the advance is clamped.
			if (!before || !after || before.row !== after.row || before.col + 2 >= this.#size.columns) return;
			const advance = after.col - before.col;
			if (advance === 1 || advance === 2) this.#setVs16Wide(advance === 2);
		});
	}

	#setVs16Wide(wide: boolean): void {
		this.#update({ emoji: { ...this.#capabilities.emoji, vs16Wide: wide } });
	}

	/** CPR replies are only told apart from F3 with modifiers while one is awaited. */
	#syncCprPending(): void {
		const probing = this.#emojiProbe !== null && this.#emojiProbe.length < EMOJI_PROBE_REPORTS;
		this.#decoder.cprPending = this.#cpr !== null || probing;
	}

	/** Mode 2031 notifications reach us dependably (Orca loses some; see `ORCA_APPEARANCE_POLL_MS`). */
	get #notifiesAppearance(): boolean {
		return this.#colorSchemeReports && !this.#orcaPane;
	}

	/** Re-query the background every `ms` until stop (`#schedule` timers are cancelled there). */
	#pollAppearance(ms: number): void {
		this.#schedule(ms, () => {
			void this.#queryBackground();
			this.#pollAppearance(ms);
		});
	}

	/**
	 * macOS terminals without Mode 2031 notifications (Terminal.app) cannot
	 * tell us the system appearance changed. Watch the native notification and
	 * re-query the background (OSC 11), with a bounded retry burst: the
	 * notification and Terminal.app's profile switch arrive together, so the
	 * first reply can still describe the old background.
	 */
	#startMacAppearanceFallback(): void {
		if (this.#macAppearance || this.#platform !== "darwin" || this.#notifiesAppearance) return;
		let active = true;
		let initial = true;
		try {
			const observer = this.#macAppearanceWatcher(() => {
				if (!active || !this.#started) return;
				if (initial) {
					initial = false;
					return;
				}
				this.#reprobeAppearance();
			});
			this.#macAppearance = {
				stop: () => {
					active = false;
					observer.stop();
				},
			};
		} catch (error) {
			logger.debug("macOS appearance watcher unavailable", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#stopMacAppearanceFallback(): void {
		this.#cancelAppearanceReprobes();
		const observer = this.#macAppearance;
		this.#macAppearance = undefined;
		if (!observer) return;
		try {
			observer.stop();
		} catch (error) {
			logger.debug("macOS appearance watcher stop failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#cancelAppearanceReprobes(): void {
		for (const cancel of this.#appearanceReprobes) cancel();
		this.#appearanceReprobes = [];
		this.#schemeBurst = null;
	}

	#reprobeAppearance(): void {
		this.#cancelAppearanceReprobes();
		if (!this.#started) return;
		this.refreshAppearance();
		for (const delay of APPEARANCE_REPROBE_DELAYS_MS) {
			const cancel = this.#schedule(delay, () => {
				const index = this.#appearanceReprobes.indexOf(cancel);
				if (index >= 0) this.#appearanceReprobes.splice(index, 1);
				// The answer to the last re-query ends a scheme burst.
				if (this.#appearanceReprobes.length === 0 && this.#schemeBurst) this.#schemeBurst.final = true;
				if (this.#started) this.refreshAppearance();
			});
			this.#appearanceReprobes.push(cancel);
		}
	}

	#queryBackground(): Promise<void> {
		if (!this.#started || !this.#backgroundTrusted) return Promise.resolve();
		if (this.#backgroundQuery) {
			this.#backgroundQueued = true;
			return Promise.resolve();
		}
		const done = this.#probe("\x1b]11;?\x07", () => {
			this.#backgroundQuery = null;
			if (this.#backgroundQueued) {
				this.#backgroundQueued = false;
				void this.#queryBackground();
			} else if (this.#schemeBurst?.final) {
				const { held } = this.#schemeBurst;
				this.#schemeBurst = null;
				if (held) this.#update({ background: held, dark: isDarkBackground(held) });
			}
		});
		this.#backgroundQuery = this.#sentinels.at(-1) ?? null;
		return done;
	}

	#enableKitty(reported: number): void {
		if (this.#kittyFlags !== null) return;
		let out = "";
		if (this.#modifyOtherKeys) {
			out += "\x1b[>4;0m";
			this.#modifyOtherKeys = false;
		}
		if (this.#win32Input) {
			out += "\x1b[?9001l";
			this.#win32Input = false;
			this.#decoder.win32 = false;
		}
		// Disambiguate (1) + alternate keys (4); ConPTY gets disambiguation only. Event types (2)
		// stay on only when a parent program already enabled them.
		const flags = (this.#conpty ? 1 : 5) | (reported & 2);
		out += `\x1b[>${flags}u`;
		this.#kittyFlags = flags;
		this.#decoder.kitty = true;
		this.#port.write(out);
		this.#update({ kittyKeyboard: true });
	}

	#enableKeyboardFallback(): void {
		let out = "";
		if (this.#nativeConsole || this.#wsl) {
			out += "\x1b[?9001h";
			this.#win32Input = true;
			this.#decoder.win32 = true;
		}
		// modifyOtherKeys keeps Ctrl+H, Shift+Enter… distinct. An unknown terminal behind SSH may
		// print it; a native console has win32-input-mode instead.
		const unknownRemote = this.#identity.ssh && this.#identity.id === "base";
		if (!this.#nativeConsole && !unknownRemote) {
			out += "\x1b[>4;2m";
			this.#modifyOtherKeys = true;
		}
		if (out) this.#port.write(out);
	}

	#decideSixel(): void {
		if (this.#forcedImages || this.#capabilities.images !== null || !this.#sixelAdvertised) return;
		const env = this.#env;
		// Windows Terminal advertises SIXEL in DA1 and draws it, but answers no XTSMGRAPHICS.
		const windowsTerminal = Boolean(env.WT_SESSION) && !this.#identity.ssh && this.#identity.multiplexer === null;
		if (!this.#sixelGeometry && !windowsTerminal) return;
		// tmux answers DA1 and XTSMGRAPHICS for itself; only its record of the client says SIXEL reaches it.
		if (this.#multiplexer === "tmux") {
			this.#tmuxClientSixel ??= tmuxClientRendersSixel(env, this.#tmux);
			if (!this.#tmuxClientSixel) return;
		}
		this.#update({ images: "sixel" });
	}

	#settleCursor(position: { row: number; col: number } | null): void {
		const request = this.#cpr;
		if (!request) return;
		this.#cpr = null;
		this.#syncCprPending();
		request.resolve(position);
	}

	#onReply(reply: TerminalReply): void {
		if (!this.#started) {
			if (reply.type === "da1") this.#drain?.da1();
			return;
		}
		switch (reply.type) {
			case "da1": {
				if (this.#unansweredDa1 > 0) this.#unansweredDa1--;
				if (reply.attrs.includes(4)) {
					this.#sixelAdvertised = true;
					this.#decideSixel();
				}
				this.#sentinels[0]?.settle();
				return;
			}
			case "kittyKeyboard":
				if (this.#started) this.#enableKitty(reply.flags);
				return;
			case "decrpm":
				if (reply.dec) this.#onModeReport(reply.mode, reply.status);
				return;
			case "color": {
				if (reply.index !== 11 || !reply.rgb || !this.#backgroundTrusted) return;
				// A multiplexer's own CSI ?997 report outranks the host background's luminance.
				const dark = this.#reportedDark ?? isDarkBackground(reply.rgb);
				const burst = this.#schemeBurst;
				if (burst) {
					burst.held = dark === burst.dark ? null : reply.rgb;
					if (burst.held) return;
				}
				this.#update({ background: reply.rgb, dark });
				return;
			}
			case "colorScheme": {
				if (this.#schemeOwner) this.#reportedDark = reply.dark;
				this.#update({ dark: reply.dark });
				if (this.#orcaPane) {
					this.#reprobeAppearance();
					this.#schemeBurst = { dark: reply.dark, held: null, final: false };
					return;
				}
				this.#schemeDebounce?.();
				this.#schemeDebounce = this.#schedule(SCHEME_DEBOUNCE_MS, () => {
					this.#schemeDebounce = null;
					void this.#queryBackground();
				});
				return;
			}
			case "windowSize": {
				if (reply.unit === "cell" && reply.width > 0 && reply.height > 0 && !this.#scaledCell) {
					this.#update({ cell: { w: reply.width, h: reply.height } });
				}
				return;
			}
			case "itermCellSize": {
				const w = Math.round(reply.width * reply.scale);
				const h = Math.round(reply.height * reply.scale);
				if (w > 0 && h > 0) {
					this.#scaledCell = true;
					this.#update({ cell: { w, h } });
				}
				return;
			}
			case "inBandResize": {
				if (reply.cols > 0 && reply.rows > 0 && reply.widthPx > 0 && reply.heightPx > 0) {
					this.#update({
						cell: { w: Math.round(reply.widthPx / reply.cols), h: Math.round(reply.heightPx / reply.rows) },
					});
				}
				if (reply.cols > 0 && reply.rows > 0) {
					this.#resize({ columns: reply.cols, rows: reply.rows });
					this.#armHerdrSettle();
				}
				return;
			}
			case "version":
				this.#identity = { ...this.#identity, version: reply.version };
				return;
			case "graphicsAttribute": {
				if (reply.item !== 2) return;
				const [width = 0, height = 0] = reply.values;
				this.#sixelGeometry = reply.status === 0 && width > 0 && height > 0;
				this.#decideSixel();
				return;
			}
			case "notification": {
				if (this.#notifyProbe === null || reply.meta.get("i") !== this.#notifyProbe) return;
				if (reply.meta.get("p") !== "?") return;
				this.#notifyProbe = null;
				const payloads = reply.payload.get("p")?.split(",") ?? [];
				this.#identity = { ...this.#identity, richNotifications: payloads.includes("title") };
				return;
			}
			case "cpr": {
				const position = { row: reply.row - 1, col: reply.col - 1 };
				const probe = this.#emojiProbe;
				if (probe && probe.length < EMOJI_PROBE_REPORTS) {
					probe.push(position);
					this.#syncCprPending();
					return;
				}
				this.#settleCursor(position);
				return;
			}
			case "kittyGraphics":
				if (this.#kittyFileQuery && reply.id === KITTY_FILE_QUERY_ID) this.#kittyFileQuery.ok = reply.ok;
				return;
			case "da2":
			case "dsr":
				return;
			case "other":
				if (this.#onGlyphReply(reply.raw)) return;
				// An OSC the driver has no use for (enhanced paste packets, app protocols): the app may.
				if (reply.raw.startsWith("\x1b]")) this.#onInput({ type: "osc", raw: reply.raw });
				return;
		}
	}

	#onModeReport(mode: number, status: number): void {
		if (!this.#started) return;
		// DECRPM: 1 set, 2 reset, 3 permanently set; 0 unrecognized, 4 permanently reset.
		const on = status >= 1 && status <= 3;
		switch (mode) {
			case 2026: {
				const override = synchronizedOutputOverride(this.#env);
				// Herdr's pane honors 2026 whatever its DECRQM answer says.
				const honored = hasMultiplexerSession("herdr", this.#env);
				this.#update({ synchronizedOutput: override ?? (on || honored) });
				return;
			}
			case 2048:
				if (on && !this.#inBandResize) {
					this.#inBandResize = true;
					this.#port.write("\x1b[?2048h");
				}
				return;
			case 2031:
				// Orca implements Mode 2031 but answers its DECRQM with 0.
				if ((on || this.#orcaPane) && !this.#colorSchemeReports) {
					this.#colorSchemeReports = true;
					if (this.#notifiesAppearance) this.#stopMacAppearanceFallback();
					this.#port.write("\x1b[?2031h");
				}
				return;
			case 2004:
				this.#update({ bracketedPaste: on });
				if (on) this.#rearmPaste = true;
				return;
			case 2027:
				if (insideMultiplexer(this.#env)) return;
				this.#graphemeStatus = status;
				// Reset but settable: turn it on for the session.
				if (status === 2 && !this.#graphemeClustering) {
					this.#graphemeClustering = true;
					this.#port.write("\x1b[?2027h");
				}
				if (on || this.#graphemeClustering) this.#setVs16Wide(true);
				else if (status === 4) this.#setVs16Wide(false);
				return;
			case 1007:
				// Pages on the alternate screen without mouse reporting scroll by the wheel's arrow keys.
				// Reset but settable (iTerm2's default): ours to set, on the alternate screen only.
				if (status === 2 && !this.#alternateScroll) {
					this.#alternateScroll = true;
					if (this.#alternate) this.#port.write(ALTERNATE_SCROLL_ON);
				}
				return;
			case 1010:
			case 1011:
				// Scroll-to-bottom on output/keypress fights the viewport; off while we run.
				if (status === 1 && !this.#restoreModes.includes(mode)) {
					this.#restoreModes.push(mode);
					this.#port.write(`\x1b[?${mode}l`);
				}
				return;
		}
	}
}

/** The input half for the current process (or the given streams). */
export function createProcessInput(port: TerminalPort, options?: ProcessInputOptions): TerminalInput {
	return new ProcessTerminalInput(port, options);
}
