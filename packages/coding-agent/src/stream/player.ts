/**
 * Terminal playback for `.ompcast` session recordings (`omp play`).
 *
 * Plays on the normal screen, like the recorded session itself: the recorded
 * viewport occupies the bottom rows of the terminal and recorded `history`
 * rows scroll into the terminal's native scrollback above it, so the output
 * stays inspectable after playback ends.
 */
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { InputDecoder } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { formatDuration } from "@oh-my-pi/pi-tui/term/painters/elapsed";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import type { StreamRow } from "@oh-my-pi/pi-wire";
import { applyScreenFrame, type StreamScreen, type StreamScreenFrame } from "./protocol";
import type { Recording } from "./recording";

const SEEK_MS = new Map([
	["left", -5_000],
	["right", 5_000],
	["shift+left", -15_000],
	["shift+right", 15_000],
]);
const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const OSC8_CLOSE = "\x1b]8;;\x1b\\";
const IGNORABLE_TTY_ERRORS = new Set(["EPIPE", "EIO", "EBADF", "ENXIO", "ENOTTY"]);

function isIgnorableTtyError(error: unknown): boolean {
	if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return false;
	return IGNORABLE_TTY_ERRORS.has(error.code);
}

export interface PlayOptions {
	/** Playback rate multiplier; 2 plays twice as fast. */
	speed: number;
	/** Cap on any pause between frames, in recording milliseconds. */
	idleLimitMs?: number;
}

/** Play a recording in the terminal, holding the final frame until the viewer quits or seeks back. */
export async function playRecording(recording: Recording, options: PlayOptions): Promise<void> {
	const out = process.stdout;
	const painter = new ScreenPainter(recording.header, () => ({ width: out.columns || 80, height: out.rows || 24 }));
	const { events } = recording;
	const idleLimit = options.idleLimitMs ?? Number.POSITIVE_INFINITY;
	let duration = 0;
	const times = events.map(({ at }, index) => {
		duration += Math.min(Math.max(0, at - (events[index - 1]?.at ?? 0)), idleLimit);
		return duration;
	});
	const control = new PlaybackControl(duration, options.speed);
	const paint = (): void => {
		const clock = `${formatDuration(control.position, "clock")} / ${formatDuration(duration, "clock")}`;
		out.write(
			painter.flush(`${clock}  ${control.paused ? "Paused" : "Playing"}  ←/→ seek  Space pause/resume  q quit`),
		);
	};
	const onResize = (): void => {
		painter.invalidate();
		paint();
	};
	out.write(painter.begin());
	out.on("resize", onResize);
	let cleaned = false;
	let unregisterCleanup: (() => void) | undefined;
	const cleanup = (fromPostmortem = false, reason?: postmortem.Reason): void | Promise<void> => {
		if (cleaned) return;
		cleaned = true;
		unregisterCleanup?.();
		unregisterCleanup = undefined;
		out.off("resize", onResize);
		control.dispose();
		const bytes = fromPostmortem ? `${SYNC_END}${painter.end()}` : painter.end();
		if (!fromPostmortem || reason === postmortem.Reason.EXIT) {
			const onIgnorableError = (error: Error): void => {
				if (!isIgnorableTtyError(error)) throw error;
			};
			if (reason !== postmortem.Reason.EXIT) out.once("error", onIgnorableError);
			try {
				out.write(bytes);
			} catch (error) {
				if (!isIgnorableTtyError(error)) throw error;
			} finally {
				if (reason !== postmortem.Reason.EXIT) {
					setTimeout(() => out.off("error", onIgnorableError), 0).unref?.();
				}
			}
			return;
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let settled = false;
		const finish = (err?: Error | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			// Writable invokes the write callback before emitting 'error' on nextTick.
			setTimeout(() => out.off("error", onError), 0).unref?.();
			if (err && !isIgnorableTtyError(err)) reject(err);
			else resolve();
		};
		const onError = (err: Error): void => finish(err);
		const timer = setTimeout(() => finish(), 500);
		out.once("error", onError);
		try {
			out.write(bytes, finish);
		} catch (error) {
			finish(error instanceof Error ? error : new Error(String(error)));
		}
		return promise;
	};
	const unregister = postmortem.register("playback-control", reason => cleanup(true, reason));
	if (cleaned) unregister();
	else unregisterCleanup = unregister;
	try {
		let index = 0;
		while (!cleaned && !control.quit && events.length > 0) {
			if (control.seeked) {
				index = painter.restore(recording, times, control.position);
			} else {
				while (index < events.length && times[index]! <= control.position) painter.apply(events[index++]!.frame);
			}
			paint();
			await control.wait(times[index] ?? duration);
		}
	} finally {
		cleanup(false);
	}
}

/**
 * Mirrors a recorded screen onto the terminal. The live region is the bottom
 * `min(terminal rows, viewport rows)` rows; output is accumulated per frame
 * batch and emitted as one synchronized update.
 */
class ScreenPainter {
	#screen: StreamScreen;
	readonly #size: () => { width: number; height: number };
	/** Rows currently shown in the live region, top to bottom; `null` marks a row needing repaint. */
	#painted: (StreamRow | null)[] = [];
	#out = "";

	constructor(header: { cols: number; rows: number }, size: () => { width: number; height: number }) {
		this.#screen = { cols: header.cols, rows: header.rows, history: [], viewport: [] };
		this.#size = size;
	}

	/** Claim the screen below the cursor, hide the cursor, and disable autowrap. */
	begin(): string {
		return `\x1b[?25l\x1b[?7l${"\n".repeat(Math.max(0, this.#size().height - 1))}`;
	}

	/** Leave the final frame on screen with the cursor on a fresh line below it. */
	end(): string {
		return `${this.flush()}\x1b[0m\x1b[${this.#size().height};1H\n\x1b[?7h\x1b[?25h`;
	}

	/** Terminal geometry changed: clear the screen and repaint the region from scratch. */
	invalidate(): void {
		this.#out += "\x1b[0m\x1b[2J";
		this.#painted = [];
	}

	apply(frame: StreamScreenFrame): void {
		if (frame.t === "reset") {
			// The recorded session wiped its scrollback (history replay); mirror it.
			this.#out += "\x1b[0m\x1b[H\x1b[2J\x1b[3J";
			this.#painted = [];
		} else if (frame.t === "history") {
			this.#commit(frame.rows);
		}
		applyScreenFrame(this.#screen, frame);
	}

	/** Replay deltas in memory, without sending skipped history or resets to the terminal. */
	restore({ header, events }: Recording, times: readonly number[], position: number): number {
		this.invalidate();
		this.#screen = { cols: header.cols, rows: header.rows, history: [], viewport: [] };
		let index = 0;
		while (index < events.length && times[index]! <= position) applyScreenFrame(this.#screen, events[index++]!.frame);
		return index;
	}

	/** Paint the live region and drain accumulated output. */
	flush(status?: string): string {
		const { width, height } = this.#size();
		const rows = this.#screen.viewport;
		const footer = status !== undefined && height > 1;
		const view = rows.slice(Math.max(0, rows.length - height + Number(footer)));
		if (footer) view.push(status);
		const count = view.length;
		const top = height - count + 1;
		const previous = this.#painted;
		// The region shrank: rows above its new top would otherwise read as scrollback.
		for (let row = height - previous.length + 1; row < top; row++) this.#out += `\x1b[${row};1H\x1b[0m\x1b[2K`;
		const full = previous.length !== count;
		for (let index = 0; index < count; index++) {
			if (!full && previous[index] === view[index]) continue;
			this.#out += this.#line(top + index, view[index]!, width);
		}
		this.#painted = view;
		const out = this.#out;
		this.#out = "";
		return out ? SYNC_BEGIN + out + SYNC_END : "";
	}

	/**
	 * Push rows into native scrollback directly above the live region: write
	 * them into the region's top rows, then scroll the whole screen up by as
	 * many lines. With no region, scroll first and write into the bottom rows.
	 */
	#commit(rows: readonly StreamRow[]): void {
		const { width, height } = this.#size();
		const region = this.#painted.length;
		const capacity = region > 0 ? region : height;
		const top = height - region + 1;
		for (let start = 0; start < rows.length; start += capacity) {
			const chunk = rows.slice(start, start + capacity);
			const scroll = `\x1b[${height};1H${"\n".repeat(chunk.length)}`;
			if (region > 0) {
				for (const [index, row] of chunk.entries()) this.#out += this.#line(top + index, row, width);
				this.#out += scroll;
			} else {
				this.#out += scroll;
				const first = height - chunk.length + 1;
				for (const [index, row] of chunk.entries()) this.#out += this.#line(first + index, row, width);
			}
		}
		this.#painted = this.#painted.map(() => null);
	}

	#line(row: number, content: StreamRow, width: number): string {
		const fitted = truncateToWidth(replaceTabs(content), width, "");
		const close = fitted.includes("\x1b]8;") ? OSC8_CLOSE : "";
		return `\x1b[${row};1H\x1b[0m\x1b[2K${fitted}\x1b[0m${close}`;
	}
}

/** Raw-mode keyboard control and a pausable, interruptible clock. */
class PlaybackControl {
	position = 0;
	paused = false;
	quit = false;
	seeked = false;
	#last = 0;
	#wake = Promise.withResolvers<void>();
	readonly #raw: boolean;
	#disposed = false;
	readonly #decoder = new InputDecoder({
		input: event => {
			if (event.type === "key" && event.key.kind !== "release") this.#onKey(event.key.id);
		},
		reply: () => {},
	});

	constructor(
		readonly duration: number,
		readonly speed: number,
	) {
		this.paused = duration === 0;
		const stdin = process.stdin;
		this.#raw = stdin.isTTY === true;
		if (this.#raw) stdin.setRawMode(true);
		stdin.on("data", this.#onData);
		stdin.resume();
	}

	readonly #onData = (data: Buffer): void => this.#decoder.process(data);

	#advance(): void {
		const now = performance.now();
		if (!this.paused) this.position = Math.min(this.duration, this.position + (now - this.#last) * this.speed);
		if (this.position === this.duration) this.paused = true;
		this.#last = now;
	}

	#onKey(key: string): void {
		this.#advance();
		if (key === "q" || key === "escape" || key === "ctrl+c") this.quit = true;
		else if (key === "space") this.paused = !this.paused || this.position === this.duration;
		else {
			if (key === "home") this.position = 0;
			else if (key === "end") this.position = this.duration;
			else {
				const delta = SEEK_MS.get(key);
				if (delta === undefined) return;
				this.position = Math.max(0, Math.min(this.duration, this.position + delta));
			}
			if (this.position === this.duration) this.paused = true;
			this.seeked = true;
		}
		this.#wake.resolve();
	}

	/** Wake for the next frame, clock tick, or key, even in the middle of a long pause. */
	async wait(next: number): Promise<void> {
		this.seeked = false;
		this.#last = performance.now();
		const delay = Math.min(next - this.position, 1_000 - (this.position % 1_000)) / this.speed;
		const timer = this.paused ? undefined : setTimeout(this.#wake.resolve, delay);
		await this.#wake.promise;
		clearTimeout(timer);
		this.#wake = Promise.withResolvers<void>();
		this.#advance();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.quit = true;
		this.#decoder.clear();
		this.#wake.resolve();
		const stdin = process.stdin;
		stdin.off("data", this.#onData);
		try {
			if (this.#raw) stdin.setRawMode(false);
		} catch (error) {
			if (!isIgnorableTtyError(error)) throw error;
		} finally {
			stdin.pause();
		}
	}
}
