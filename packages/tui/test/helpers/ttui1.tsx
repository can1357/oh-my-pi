import { onTestFinished } from "bun:test";
import { createSurface, type HostOptions, type SurfaceTemplate, startHost } from "@oh-my-pi/pi-tui";
import type {
	FramePlan,
	InputEvent,
	ReplayListener,
	TerminalCapabilities,
	TerminalDriver,
} from "@oh-my-pi/pi-tui/driver/contract";
import { type MemoryTerminalInit, memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { once } from "@oh-my-pi/pi-utils";

const theme = loadThemeSync("dark");

/**
 * A host started on a 20×6 memory terminal. Call it inside a test: `await using`, or the end of that test,
 * stops the host and disposes its surface.
 */
export async function memoryHost(
	template: () => SurfaceTemplate,
	options: { terminal?: Partial<MemoryTerminalInit>; host?: Partial<HostOptions> } = {},
) {
	const term = memoryTerminal({ columns: 20, rows: 6, ...options.terminal });
	const surface = createSurface(template);
	const host = await startHost({ surface, theme: () => theme, native: false, driver: term.options, ...options.host });
	const stop = once(async () => {
		try {
			await host.stop();
		} finally {
			surface.dispose();
		}
	});
	// A test that times out is abandoned inside its `await using` scope, which then never disposes.
	onTestFinished(stop);
	return { term, surface, host, [Symbol.asyncDispose]: stop };
}

export const CAPABILITIES: TerminalCapabilities = {
	truecolor: true,
	colors: 16_777_216,
	synchronizedOutput: true,
	hyperlinks: false,
	images: null,
	kittyKeyboard: false,
	bracketedPaste: true,
	background: null,
	dark: true,
	cell: null,
	cellAspect: null,
	multiplexer: null,
	textSizing: false,
	tsp: false,
	emoji: { vs16Wide: false, bareFits: false },
	styledUnderlines: false,
	italics: true,
	glyphs: false,
};

type ResizeListener = (columns: number, rows: number) => void;

/**
 * A 20×6 driver that records frames. History is the concatenation of acknowledged batches;
 * while `ack` is false batches are offered but not written (what a resize borrow, an anchor
 * probe or a fullscreen frame do in the frame writer).
 */
export class FakeDriver implements TerminalDriver {
	columns = 20;
	rows = 6;
	capabilities = CAPABILITIES;
	ack = true;
	/** False models `preserve` / in-place resize: a width change keeps history at its old width. */
	replays = true;
	/** Whether `resetDisplay` loses history (replays) instead of doing nothing. */
	resetReplays = false;
	readonly frames: FramePlan[] = [];
	history: string[] = [];
	/** The backend's input listener, for tests that send input. */
	input: ((event: InputEvent) => void) | undefined;
	#replay = new Set<ReplayListener>();
	#resize = new Set<ResizeListener>();

	async start(): Promise<void> {}
	async stop(): Promise<void> {}
	present(frame: FramePlan): number | undefined {
		this.frames.push(frame);
		if (!frame.history || !this.ack) return undefined;
		if (frame.history.kind === "replay") this.history = [];
		this.history.push(...frame.history.rows.map(row => stripEscapes(row).trimEnd()));
		return frame.history.id;
	}
	writeRaw(): void {}
	onInput(listener: (event: InputEvent) => void): () => void {
		this.input = listener;
		return () => {};
	}
	onResize(listener: ResizeListener): () => void {
		this.#resize.add(listener);
		return () => this.#resize.delete(listener);
	}
	onCapabilities(): () => void {
		return () => {};
	}
	onReplay(listener: ReplayListener): () => void {
		this.#replay.add(listener);
		return () => this.#replay.delete(listener);
	}
	/** The display lost its history (display reset, settled resize under a replaying policy). */
	replay(cause?: "resize-rebuild"): void {
		for (const listener of this.#replay) listener(cause);
	}
	/** A settled resize under a policy that does not replay (`preserve`, in-place). */
	resize(columns: number, rows: number): void {
		this.columns = columns;
		this.rows = rows;
		for (const listener of this.#resize) listener(columns, rows);
	}
	resetDisplay(): void {
		if (this.resetReplays) this.replay();
	}
	replaysOnResize(): boolean {
		return this.replays;
	}
	setTitle(): void {}
	get viewport(): string[] {
		return this.frames.at(-1)!.viewport.map(row => stripEscapes(row).trimEnd());
	}
	/** Every row the user can reach: scrollback, then the screen. */
	get transcript(): string[] {
		return [...this.history, ...this.viewport];
	}
}

export const lines = (prefix: string, count: number): string[] =>
	Array.from({ length: count }, (_, i) => `${prefix}${i}`);
