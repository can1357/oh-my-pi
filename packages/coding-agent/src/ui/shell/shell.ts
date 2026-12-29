/**
 * The interactive app's UI shell: one pi-tui surface holding the transcript
 * (main), the dock (composer and live chrome) and the overlay stack (layer),
 * running natively in Tern or in the terminal renderer elsewhere.
 *
 * Controllers never build regions themselves: they append transcript blocks,
 * fill dock slots and open overlays; the shell orders them for the renderer
 * in use.
 *
 * @example
 * ```ignore
 * const shell = new Shell();
 * shell.dock.slot("composer").set(() => <Composer model={composer} />);
 * await shell.start({ theme: currentTheme, title: "omp" });
 * const block = shell.transcript.append(() => <UserMessage message={message} />);
 * shell.transcript.settle(block);
 * ```
 */
import {
	type Accessor,
	createRoot,
	createSurface,
	effect,
	type Host,
	type HostOptions,
	type KeyEvent,
	type Reactive,
	type Signal,
	type Surface,
	signal,
	startHost,
	type UiNode,
	untrack,
} from "@oh-my-pi/pi-tui";
import type { InputEvent, TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { insideMultiplexer } from "@oh-my-pi/pi-tui/driver/mux/detect";
import type { TranscriptScroll } from "@oh-my-pi/pi-tui/term/backend";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";

let terminalStylesLoaded = false;
/**
 * Register every terminal look on first terminal-renderer start. Native Tern
 * surfaces render in the terminal itself and never consult terminal painters,
 * keeping the ~330 style modules off native startup.
 */
function ensureTerminalStylesLoaded(): void {
	if (terminalStylesLoaded) return;
	terminalStylesLoaded = true;
	require("../styles");
}
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { copyToClipboard, isClipboardTerminalLocal } from "../../utils/clipboard";
import { Dock, type DockSlot, NATIVE_DOCK, NATIVE_TAIL, TERMINAL_DOCK } from "./dock";
import { Overlays } from "./overlays";
import { Transcript } from "./transcript";

/** Configuration of {@link Shell.start}. */
export interface ShellStartOptions extends Pick<
	HostOptions,
	| "screen"
	| "copyOnSelect"
	| "wheelLines"
	| "scrollbar"
	| "exitTranscript"
	| "spinnerInterval"
	| "reduceMotion"
	| "clear"
	| "holdFirstFrame"
> {
	readonly theme: Accessor<Theme>;
	readonly title?: string;
	/** The native surface's role (Tern treats `omp.session` as omp's chat session). */
	readonly role?: string;
	readonly version?: string;
	/** Keys nothing on the focus path consumed: the app's global bindings. Return true when handled. */
	readonly onKey?: (key: KeyEvent) => boolean;
	/** Render natively when the terminal speaks TSP. Default true. */
	readonly native?: boolean;
	readonly driver?: TerminalDriverOptions;
	/** Shortest gap between terminal frames, ms (may change at runtime: `tui.maxFps`). */
	readonly frameInterval?: Reactive<number>;
	/** Force OSC 8 hyperlinks on or off in the terminal renderer (`tui.hyperlinks`); undefined follows the terminal. */
	readonly hyperlinks?: Accessor<boolean | undefined>;
	/** Draw headings at their size where the terminal supports text sizing (`tui.textSizing`, OSC 66). */
	readonly textSizing?: Accessor<boolean>;
	/** The terminal clock painters read (scripted replays); default the wall clock. */
	readonly clock?: Accessor<number>;
	readonly fullscreenMouse?: Accessor<boolean>;
}

/**
 * An input interceptor: true consumes the event; an array replaces it (the replacements continue
 * through the older interceptors, then reach the focus path); false passes it on.
 */
export type InputInterceptor = (event: InputEvent) => boolean | readonly InputEvent[];

/** The terminal's size in cells. */
export interface TerminalSize {
	readonly columns: number;
	readonly rows: number;
}

/** See the module docs. */
export class Shell {
	readonly transcript = new Transcript();
	readonly dock = new Dock();
	readonly overlays: Overlays;
	readonly surface: Surface;
	readonly #native: Signal<boolean> = signal(false);
	readonly #hour12: Signal<boolean | undefined> = signal<boolean | undefined>(undefined);
	readonly #size: Signal<TerminalSize> = signal<TerminalSize>({
		columns: process.stdout.columns || 80,
		rows: process.stdout.rows || 24,
	});
	#unwatchResize: (() => void) | undefined;
	#unwatchHost: (() => void) | undefined;
	#unwatchMouse: (() => void) | undefined;
	readonly #inlineMouse = signal<MouseTracking>("off");
	readonly #interceptors: InputInterceptor[] = [];
	readonly #globalKeys: ((key: KeyEvent) => boolean)[] = [];
	#home: UiNode | null = null;
	#host: Host | undefined;
	/** Bumped by every start and stop; a start whose generation moved on was cancelled by a later stop. */
	#generation = 0;
	/** The latest start until it settles; a stop that cancels it waits for it to hand back its late host. */
	#starting: Promise<void> | undefined;
	#stopping: Promise<void> | undefined;
	#theme: Accessor<Theme> | undefined;

	constructor() {
		this.overlays = new Overlays({
			focused: () => this.surface.focused(),
			focus: node => this.surface.focus(node),
			fallback: () => this.#home,
		});
		const terminalDock = this.dock.terminalViews();
		const nativeDock = this.dock.views(NATIVE_DOCK);
		const nativeTail = this.dock.views(NATIVE_TAIL);
		this.surface = createSurface(() => ({
			main: () => (this.#native() ? [this.transcript.nativeNodes, nativeTail] : this.transcript.nodes),
			dock: () => (this.#native() ? nativeDock : terminalDock),
			layer: this.overlays.nodes,
			coverInline: this.transcript.parked,
			holdDock: () => this.dock.held(),
		}));
	}

	/** Whether Tern renders the UI natively (reactive; false until started). */
	readonly native: Accessor<boolean> = () => this.#native();

	/** The terminal's clock (`hour12` from Tern's hello; undefined in a plain terminal or before start). */
	readonly hour12: Accessor<boolean | undefined> = () => this.#hour12();

	/** The terminal's size in cells (reactive; follows resizes once started). */
	readonly size: Accessor<TerminalSize> = () => this.#size();

	/** The running host (driver access, scrollback queries); undefined until started. */
	get host(): Host | undefined {
		return this.#host;
	}

	/**
	 * Empty a panel slot the user is done with. A plain terminal holds a dock at the bottom in place
	 * when it shrinks, so the panel's rows would stay blank: history replays instead when they would.
	 * Not in a multiplexer: its history survives the clear, so a replay would duplicate it.
	 */
	dismissDock(name: DockSlot): void {
		this.dock.slot(name).clear();
		if (!insideMultiplexer(Bun.env)) this.#host?.replayHistory({ ifHeld: true });
	}

	/**
	 * Resolves once the terminal renderer presents its next frame, which it schedules; at once when
	 * nothing draws to a terminal.
	 */
	nextFrame(): Promise<void> {
		const host = this.#host;
		if (!host || host.native) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		const stop = host.onFrame(() => {
			stop();
			resolve();
		});
		// A change only schedules a frame when the last one read it: ask, whatever is on screen.
		host.requestFrame();
		return promise;
	}

	/**
	 * Scroll the fullscreen transcript (a page, a line, its start or end); its end follows the tail
	 * again. False when none is on screen (inline mode, a page up, Tern, not started).
	 */
	scrollTranscript(by: TranscriptScroll): boolean {
		return this.#host?.scroll(by) ?? false;
	}

	/** Set inline mouse reporting; a modal screen's override lasts until it closes. */
	setInlineMouse(tracking: MouseTracking): void {
		this.#inlineMouse.set(tracking);
	}

	/** Start rendering on the process terminal. */
	start(options: ShellStartOptions): Promise<void> {
		const starting = this.#start(options, ++this.#generation).finally(() => {
			if (this.#starting === starting) this.#starting = undefined;
		});
		this.#starting = starting;
		return starting;
	}

	async #start(options: ShellStartOptions, generation: number): Promise<void> {
		// Wait out a hand-back in progress; a failed one already rejected its own stop() callers and must not
		// block the next host. Without one, start the driver in this tick: a reply to its probe can arrive next.
		if (this.#stopping) {
			await this.#stopping.catch(() => {});
			if (generation !== this.#generation) return;
		}
		const host = await startHost({
			surface: this.surface,
			theme: options.theme,
			separator: this.transcript.separator,
			...(options.title ? { title: options.title } : {}),
			// Tern names every omp surface "omp"; the terminal title is the session's own business.
			surfaceTitle: "omp",
			...(options.role ? { role: options.role } : {}),
			...(options.version ? { version: options.version } : {}),
			// `/live` can hand its microphone and speaker to a remote Tern viewer (`src/live/remote-audio.ts`).
			features: ["live-audio"],
			onKey: key => (options.onKey?.(key) ?? false) || this.#globalKeys.toReversed().some(handler => handler(key)),
			intercept: event => this.#intercept(event, this.#interceptors.length - 1),
			...(options.native === undefined ? {} : { native: options.native }),
			...(options.driver ? { driver: options.driver } : {}),
			...(options.frameInterval !== undefined ? { frameInterval: options.frameInterval } : {}),
			...(options.hyperlinks ? { hyperlinks: options.hyperlinks } : {}),
			...(options.textSizing ? { textSizing: options.textSizing } : {}),
			...(options.clock ? { clock: options.clock } : {}),
			...(options.spinnerInterval !== undefined ? { spinnerInterval: options.spinnerInterval } : {}),
			...(options.reduceMotion ? { reduceMotion: options.reduceMotion } : {}),
			...(options.screen ? { screen: options.screen } : {}),
			copySelection: text =>
				void copyToClipboard(text, { terminalOnly: !isClipboardTerminalLocal(), passthrough: true }),
			isPrompt: node => this.transcript.blockOf(node)?.prompt === true,
			...(options.copyOnSelect ? { copyOnSelect: options.copyOnSelect } : {}),
			...(options.wheelLines ? { wheelLines: options.wheelLines } : {}),
			...(options.scrollbar ? { scrollbar: options.scrollbar } : {}),
			...(options.exitTranscript ? { exitTranscript: options.exitTranscript } : {}),
			...(options.clear ? { clear: true } : {}),
			...(options.holdFirstFrame ? { holdFirstFrame: true } : {}),
			beforeTerminalRenderer: ensureTerminalStylesLoaded,
		});
		// A stop() issued while the host started must not find it installed afterwards: hand it straight back.
		if (generation !== this.#generation) return this.#handBack(host);
		this.#host = host;
		this.#unwatchMouse = createRoot(dispose => {
			effect(() => {
				const inline = this.#inlineMouse();
				// Fullscreen owns button drags; native surfaces keep their existing mouse mode.
				const fullscreen = !host.native && options.screen?.() === "fullscreen";
				const tracking = !fullscreen
					? inline
					: options.fullscreenMouse?.() === false
						? "off"
						: inline === "any"
							? "any"
							: "drag";
				host.setMouse(this.overlays.mouse() ?? tracking);
			});
			return dispose;
		});
		this.#theme = options.theme;
		this.#native.set(host.native);
		this.#hour12.set(host.hour12);
		// An unconfirmed optimistic Tern start falls back to rows; its reply may carry the clock.
		this.#unwatchHost = host.onChange(() => {
			this.#native.set(host.native);
			this.#hour12.set(host.hour12);
		});
		this.#size.set({ columns: host.driver.columns, rows: host.driver.rows });
		this.#unwatchResize = host.driver.onResize((columns, rows) => this.#size.set({ columns, rows }));
		this.transcript.attach(host);
	}

	/**
	 * Rows the terminal dock draws below `slot` at the current width (the composer and the chrome
	 * under it); undefined natively or before start.
	 */
	rowsBelow(slot: DockSlot): number | undefined {
		const theme = this.#theme;
		if (!theme || this.#native.peek()) return undefined;
		ensureTerminalStylesLoaded();
		const env = staticEnvironment(untrack(theme));
		const { columns } = this.#size.peek();
		let rows = 0;
		const measure = (view: unknown): void => {
			if (typeof view === "function") measure(untrack(view as () => unknown));
			else if (Array.isArray(view)) for (const item of view) measure(item);
			else if (typeof view === "object" && view !== null && "kind" in view)
				rows += renderBlock(view as UiNode, columns, { env }).rows.length;
		};
		for (const name of TERMINAL_DOCK.slice(TERMINAL_DOCK.indexOf(slot) + 1)) measure(this.dock.slot(name).view);
		return rows;
	}

	/** Whether the transcript being staged is at least `screens` terminal heights tall; true natively or before start. */
	stagedFills(screens: number): boolean {
		const theme = this.#theme;
		if (!theme || this.#native.peek()) return true;
		ensureTerminalStylesLoaded();
		const env = staticEnvironment(untrack(theme));
		const { columns, rows } = this.#size.peek();
		let missing = rows * screens;
		let above: UiNode | undefined;
		for (const { node } of this.transcript.targetBlocks) {
			const drawn = renderBlock(node, columns, { env }).rows.length;
			if (drawn === 0) continue;
			missing -= drawn + (above ? untrack(() => this.transcript.separator(above!, node)) : 0);
			if (missing <= 0) return true;
			above = node;
		}
		return false;
	}

	/** Stop rendering and restore the terminal; the surface stays mounted. */
	async stop(): Promise<void> {
		// Cancels a start still awaiting its host; detaching stays synchronous for callers that do not await.
		this.#generation++;
		const host = this.#host;
		// Scrollback keeps what is drawn now: it gets the whole transcript.
		if (host) this.transcript.finishOlder();
		this.#host = undefined;
		this.#unwatchResize?.();
		this.#unwatchResize = undefined;
		this.#unwatchHost?.();
		this.#unwatchHost = undefined;
		this.#unwatchMouse?.();
		this.#unwatchMouse = undefined;
		this.transcript.attach(undefined);
		const handingBack = host ? this.#handBack(host) : this.#stopping;
		// A start cancelled above may still be starting its host and hands that host back itself; its own failure
		// belongs to its caller.
		await Promise.all([handingBack, this.#starting?.catch(() => {})]);
	}

	/** Stop `host`, recording the hand-back so the next start waits for the terminal. */
	#handBack(host: Host): Promise<void> {
		const stopping = host.stop().finally(() => {
			if (this.#stopping === stopping) this.#stopping = undefined;
		});
		this.#stopping = stopping;
		return stopping;
	}

	/** See every input event before the focused node (see {@link InputInterceptor}). Newest first; returns its removal. */
	interceptInput(handler: InputInterceptor): () => void {
		return register(this.#interceptors, handler);
	}

	/**
	 * Route `event` as if the terminal sent it: every interceptor, then the focus path (no-op
	 * before start). `after` starts at the interceptors older than that one (all of them once it
	 * is gone): an interceptor replaying events it held does not see them again.
	 */
	input(event: InputEvent, options?: { readonly after?: InputInterceptor }): void {
		const at = options?.after ? this.#interceptors.indexOf(options.after) : -1;
		const from = at === -1 ? this.#interceptors.length - 1 : at - 1;
		if (!this.#intercept(event, from)) this.#host?.dispatch(event);
	}

	/**
	 * Offer `event` to the interceptors from index `from` down (newest first); true when one
	 * consumed it. A replacement continues through the older interceptors, then the focus path.
	 */
	#intercept(event: InputEvent, from: number): boolean {
		const list = [...this.#interceptors];
		for (let i = Math.min(from, list.length - 1); i >= 0; i--) {
			const result = list[i]!(event);
			if (result === true) return true;
			if (result === false) continue;
			for (const next of result) if (!this.#intercept(next, i - 1)) this.#host?.dispatch(next);
			return true;
		}
		return false;
	}

	/** Handle keys nothing on the focus path consumed; newest first. Returns its removal. */
	addGlobalKeyHandler(handler: (key: KeyEvent) => boolean): () => void {
		return register(this.#globalKeys, handler);
	}

	/** Deliver `text` to the focused node as a bracketed paste; false while not started. */
	paste(text: string): boolean {
		const host = this.#host;
		if (!host) return false;
		host.dispatch({ type: "paste", paste: { text } });
		return true;
	}

	/** The node holding keyboard focus (reactive). */
	readonly focused: Accessor<UiNode | null> = () => this.surface.focused();

	/** Move keyboard focus, held while an overlay hides the target ({@link Overlays.focus}); `null` targets the home node. */
	focus(node: UiNode | null): void {
		this.overlays.focus(node ?? this.#home);
	}

	/** Where focus rests when nothing else holds it (the composer's editor). */
	setHome(node: UiNode | null): void {
		const wasHome = this.surface.focused() === this.#home;
		this.#home = node;
		if (wasHome || this.surface.focused() === null) this.focus(node);
	}
}

function register<T>(list: T[], item: T): () => void {
	list.push(item);
	return () => {
		const at = list.indexOf(item);
		if (at !== -1) list.splice(at, 1);
	};
}
