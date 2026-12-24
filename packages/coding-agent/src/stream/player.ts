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

/**
 * Play a recording in the controlling terminal. Uninterrupted playback exits
 * automatically after the final frame; once the viewer pauses or seeks, the
 * final frame is held so they can step back or quit.
 */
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
		if (!control.showFooter) {
			out.write(painter.flush());
			return;
		}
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
				while (index < events.length && times[index]! <= control.position) {
					painter.apply(events[index]!.frame, index);
					index++;
				}
			}
			if (index >= events.length) {
				if (!control.interacted) {
					paint();
					break;
				}
				control.pauseAtEnd();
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
	/** Highest event index whose `history` or `reset` has been applied to native scrollback. */
	#committedIndex = -1;
	/**
	 * Committed history rows since the last committed `reset` that have not yet
	 * scrolled off row 1 into native scrollback, oldest first.
	 */
	#unscrolled: StreamRow[] = [];
	/** Bottom-most 1-based row on screen where `#unscrolled` is aligned when `#screenMatchesCommitted` is true. */
	#historyEndRow = 0;
	/** True when visible rows above the live region still match `#unscrolled`. */
	#screenMatchesCommitted = true;
	/** True when visible rows above the live region need repainting from `#screen.history`. */
	#historyDirty = false;
	/** Uncommitted `reset` waiting to be flushed to the terminal. */
	#pendingReset = false;
	/** Uncommitted `history` rows waiting to be flushed to native scrollback. */
	#pendingCommit: StreamRow[] = [];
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

	/** Clear the visible screen and repaint the visible history tail and live region from scratch. */
	invalidate(): void {
		this.#out += "\x1b[0m\x1b[2J";
		this.#painted = [];
		this.#screenMatchesCommitted = false;
		this.#historyDirty = true;
	}

	apply(frame: StreamScreenFrame, eventIndex: number): void {
		if (frame.t === "reset") {
			if (eventIndex > this.#committedIndex) {
				this.#committedIndex = eventIndex;
				this.#pendingReset = true;
				this.#pendingCommit = [];
			} else {
				this.invalidate();
			}
		} else if (frame.t === "history") {
			if (eventIndex > this.#committedIndex) {
				this.#committedIndex = eventIndex;
				if (frame.rows.length > 0) this.#pendingCommit.push(...frame.rows);
			} else if (frame.rows.length > 0) {
				this.#historyDirty = true;
			}
		}
		applyScreenFrame(this.#screen, frame);
	}

	/**
	 * Reconstruct the screen at `position`. Uncommitted `reset`/`history` frames
	 * past `#committedIndex` are queued for native scrollback; already-committed
	 * ones are replayed in memory only so native scrollback never duplicates rows.
	 */
	restore({ header, events }: Recording, times: readonly number[], position: number): number {
		this.#screen = { cols: header.cols, rows: header.rows, history: [], viewport: [] };
		let index = 0;
		let hasNewScrollback = false;
		while (index < events.length && times[index]! <= position) {
			const frame = events[index]!.frame;
			if (index > this.#committedIndex) {
				if (frame.t === "reset") {
					this.#committedIndex = index;
					this.#pendingReset = true;
					this.#pendingCommit = [];
					hasNewScrollback = true;
				} else if (frame.t === "history") {
					this.#committedIndex = index;
					if (frame.rows.length > 0) {
						this.#pendingCommit.push(...frame.rows);
						hasNewScrollback = true;
					}
				}
			}
			applyScreenFrame(this.#screen, frame);
			index++;
		}
		if (!hasNewScrollback) {
			this.invalidate();
		}
		return index;
	}

	/** Paint the live region (and any pending scrollback or history tail) and drain accumulated output. */
	flush(status?: string): string {
		const { width, height } = this.#size();
		const rows = this.#screen.viewport;
		const footer = status !== undefined && height > 1;
		const view = rows.slice(Math.max(0, rows.length - height + Number(footer)));
		if (footer) view.push(status);
		const count = view.length;
		const top = height - count + 1;
		const above = top - 1;

		if (this.#pendingReset) {
			// The recorded session wiped its scrollback (history replay); mirror it.
			this.#out += "\x1b[0m\x1b[H\x1b[2J\x1b[3J";
			this.#unscrolled = [];
			this.#painted = [];
			this.#historyEndRow = height;
			this.#screenMatchesCommitted = true;
			this.#historyDirty = false;
			this.#pendingReset = false;
		}

		const needsRegionShift =
			this.#painted.length === 0 &&
			this.#screenMatchesCommitted &&
			this.#unscrolled.length > 0 &&
			this.#historyEndRow > above;
		let repaintedAbove = false;

		if (this.#pendingCommit.length > 0 || needsRegionShift) {
			const pending = this.#pendingCommit;
			this.#pendingCommit = [];
			const canScrollInPlace =
				pending.length > 0 &&
				this.#screenMatchesCommitted &&
				this.#painted.length > 0 &&
				this.#painted.length === count &&
				this.#historyEndRow === height - this.#painted.length;

			if (canScrollInPlace) {
				this.#commit(pending, width, height);
				const combined = [...this.#unscrolled, ...pending];
				this.#unscrolled = above > 0 ? combined.slice(-above) : [];
				this.#historyEndRow = above;
			} else {
				const all = [...this.#unscrolled, ...pending];
				const toScroll = Math.max(0, all.length - above);
				if (toScroll > 0) this.#pushScrollback(all.slice(0, toScroll), width, height);
				this.#unscrolled = above > 0 ? all.slice(toScroll) : [];
				this.#out += "\x1b[0m\x1b[2J";
				this.#paintHistoryTail(this.#unscrolled, above, width, false);
				this.#painted = [];
				this.#historyEndRow = above;
				this.#screenMatchesCommitted = true;
				this.#historyDirty = false;
				repaintedAbove = true;
			}
		} else if (this.#historyDirty) {
			this.#paintHistoryTail(this.#screen.history, above, width, this.#painted.length > 0);
			this.#historyDirty = false;
			repaintedAbove = true;
		}

		const previous = this.#painted;
		if (previous.length === 0 && this.#unscrolled.length === 0 && this.#screenMatchesCommitted) {
			this.#historyEndRow = above;
		}
		if (!repaintedAbove) {
			// The region shrank: rows above its new top would otherwise read as stale viewport rows.
			for (let row = height - previous.length + 1; row < top; row++) {
				const restored = this.#committedRowAt(row);
				this.#out += restored !== undefined ? this.#line(row, restored, width) : `\x1b[${row};1H\x1b[0m\x1b[2K`;
			}
		}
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
	 * many lines.
	 */
	#commit(rows: readonly StreamRow[], width: number, height: number): void {
		const region = this.#painted.length;
		if (rows.length === 0 || height <= 0 || region <= 0) return;
		const top = height - region + 1;
		for (let start = 0; start < rows.length; start += region) {
			const chunk = rows.slice(start, start + region);
			for (const [index, row] of chunk.entries()) this.#out += this.#line(top + index, row, width);
			this.#out += `\x1b[${height};1H${"\n".repeat(chunk.length)}`;
		}
		this.#painted = this.#painted.map(() => null);
	}

	/**
	 * Push rows straight into native scrollback starting from row 1 so no
	 * intervening blank lines are inserted; callers clear and repaint the screen
	 * immediately afterward.
	 */
	#pushScrollback(rows: readonly StreamRow[], width: number, height: number): void {
		if (rows.length === 0 || height <= 0) return;
		for (let start = 0; start < rows.length; start += height) {
			const chunk = rows.slice(start, start + height);
			for (const [index, row] of chunk.entries()) this.#out += this.#line(1 + index, row, width);
			this.#out += `\x1b[${height};1H${"\n".repeat(chunk.length)}`;
		}
	}

	/** Paint the bottom-most `above` rows of `history` flush above the live region. */
	#paintHistoryTail(history: readonly StreamRow[], above: number, width: number, clearAbove: boolean): void {
		if (above <= 0) return;
		const shown = history.slice(-above);
		const startRow = above - shown.length + 1;
		if (clearAbove) {
			for (let row = 1; row < startRow; row++) this.#out += `\x1b[${row};1H\x1b[0m\x1b[2K`;
		}
		for (let index = 0; index < shown.length; index++) {
			this.#out += this.#line(startRow + index, shown[index]!, width);
		}
	}

	#committedRowAt(row: number): StreamRow | undefined {
		if (!this.#screenMatchesCommitted || this.#unscrolled.length === 0) return undefined;
		const startRow = this.#historyEndRow - this.#unscrolled.length + 1;
		if (row < startRow || row > this.#historyEndRow) return undefined;
		return this.#unscrolled[row - startRow];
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
	interacted = false;
	#hasSeeked = false;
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
		const stdin = process.stdin;
		this.#raw = stdin.isTTY === true;
		if (this.#raw) stdin.setRawMode(true);
		stdin.on("data", this.#onData);
		stdin.resume();
	}

	get showFooter(): boolean {
		return this.paused || this.#hasSeeked;
	}

	pauseAtEnd(): void {
		this.paused = true;
	}

	readonly #onData = (data: Buffer): void => this.#decoder.process(data);

	#advance(): void {
		const now = performance.now();
		if (!this.paused) this.position = Math.min(this.duration, this.position + (now - this.#last) * this.speed);
		if (this.position === this.duration && this.interacted) this.paused = true;
		this.#last = now;
	}

	#onKey(key: string): void {
		this.#advance();
		if (key === "q" || key === "escape" || key === "ctrl+c") this.quit = true;
		else if (key === "space") {
			this.interacted = true;
			this.paused = !this.paused || this.position === this.duration;
		} else {
			if (key === "home") this.position = 0;
			else if (key === "end") this.position = this.duration;
			else {
				const delta = SEEK_MS.get(key);
				if (delta === undefined) return;
				this.position = Math.max(0, Math.min(this.duration, this.position + delta));
			}
			this.interacted = true;
			this.#hasSeeked = true;
			if (this.position === this.duration) this.paused = true;
			this.seeked = true;
		}
		this.#wake.resolve();
	}

	/** Wake for the next frame, clock tick, or key, even in the middle of a long pause. */
	async wait(next: number): Promise<void> {
		this.seeked = false;
		this.#last = performance.now();
		const toNext = Math.max(0, next - this.position);
		const step = this.showFooter ? Math.min(toNext, 1_000 - (this.position % 1_000)) : toNext;
		const delay = step / this.speed;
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
