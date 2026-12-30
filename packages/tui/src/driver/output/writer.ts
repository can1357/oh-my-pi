/**
 * The frame writer: the output half of the terminal driver.
 *
 * Inline mode keeps two channels on the normal screen. History is an
 * append-only stream: every batch is written exactly once, right where the
 * viewport begins, and its id acknowledged. The viewport is the mutable
 * screen image anchored below history: rows are normalized, width-fitted
 * and written with autowrap off, and only changed rows are rewritten.
 * Fullscreen frames draw on the alternate screen and never touch history.
 *
 * Every frame is one write: synchronized output (DEC 2026) when the
 * terminal supports it, with the cursor parked and its visibility set
 * inside the update. Without it any prefix of a write may be on screen, so
 * frames whose rows move shift them with DL/IL instead of repainting
 * through them (see `shift.ts`).
 *
 * Resizes: by default the writer borrows the alternate screen while the
 * terminal reflows (frames show the viewport there), and after a quiet
 * window returns to the normal screen, recovers the viewport anchor with a
 * cursor position report and applies the replay policy. In-place resize
 * (Warp, or forced) blanks the viewport and paints nothing until the drag
 * settles. See docs/tui-core-renderer.md and docs/tui-runtime-internals.md.
 *
 * Fills: a replay too long for one short write, or any other batch past the
 * largest chunk (a resumed transcript), is acknowledged at once and written
 * as a fill. The first write draws the screen as it will end up
 * (the newest history above the viewport); the older history then goes into
 * scrollback oldest first, one chunk per drain of the sink, each chunk
 * followed by the same screen inside one synchronized update, so the screen
 * never changes while scrollback grows. Frames meanwhile redraw the screen
 * in place and their history joins the queue's end. A resize drops the fill
 * and its settle replays again; a stop writes the rest at once.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { widthEpoch } from "../../text/width";
import type { FramePlan, HistoryBatch } from "../contract";
import { dropCutImages, RESERVED_ROW } from "../images/anchor";
import { kittyReferences } from "../images/kitty";
import { type PlacedBand, placeBand, rasterDamage } from "../images/viewport";
import type { ScreenSwitch } from "../io";
import {
	ALT_ENTER,
	ALT_LEAVE,
	AUTOWRAP_OFF,
	AUTOWRAP_ON,
	CLEAR_ALL,
	CURSOR_HIDE,
	CURSOR_SHOW,
	column,
	coveredCells,
	deleteLines,
	down,
	drawRow,
	ERASE_DOWN,
	ERASE_LINE,
	ERASE_LINE_LEFT,
	hasGraphics,
	insertLines,
	type NormalizedRow,
	normalizeRowMeta,
	normalizeRow,
	position,
	reflowHeight,
	right,
	SCROLL_REGION_RESET,
	scrollRegion,
	SYNC_BEGIN,
	SYNC_END,
	up,
} from "./ansi";
import { planRegionScroll, planShift } from "./shift";

/** Where frames go: the terminal's output stream. */
export interface OutputSink {
	/**
	 * Queue bytes in order (never reordered with other writes). Throws when
	 * the terminal is gone: the writer stops for good (nothing is written or
	 * acknowledged after a failed write) and rethrows.
	 */
	write(data: string): void;
	/** Resolves once everything written so far reached the terminal. */
	flush(): Promise<void>;
}

/** What retained history does after a settled resize. */
export type ResizeScrollback = "rebuild" | "append" | "preserve";

/** What the writer asks of the frame source. */
export type Invalidation =
	/** Present a frame again (geometry settled, the anchor was recovered). */
	| "repaint"
	/** The next frame must carry a `replay` history batch: the complete ledger at the current width, under a fresh id. */
	| "replay";

/** Which screen a write draws on. */
export type Screen = "main" | "alternate";

/** Image sequences for one write, in order: `uploads`, then `commands`. */
export interface ImageSequences {
	/**
	 * Image data that changes nothing on screen: sent ahead of the write's
	 * synchronized update unless the write first switches or erases the
	 * screen the data is meant for.
	 */
	readonly uploads: string;
	/** Deletes and placements, after `uploads`, inside the update that draws the rows. */
	readonly commands: string;
}

/** Image sequences written before a frame's rows (see `driver/images`). */
export interface FrameImages {
	/**
	 * Sequences for a write drawing `rows` on `screen`: only images those rows
	 * draw are sent. kitty and Ghostty keep one image store per screen, so data
	 * sent on one is unknown to the other.
	 */
	takeSequences(screen: Screen, rows: readonly string[]): ImageSequences;
	/** The alternate screen was entered: kitty and Ghostty start it with an empty image store. */
	enteredAlternate?(): void;
	/**
	 * The main screen and its history are being erased (the erase precedes
	 * the next sequences): an erase frees every image left without a
	 * placement, so everything drawn again must be transmitted again.
	 */
	cleared?(): void;
}

/** Configuration of a {@link FrameWriter}. */
export interface FrameWriterOptions {
	readonly sink: OutputSink;
	readonly columns: number;
	readonly rows: number;
	/** Wrap frames in DEC 2026 synchronized updates; read per frame. */
	readonly synchronizedOutput: () => boolean;
	/** A multiplexer owns the grid: CPR replies outrank the clip model and no SIGWINCH-side erase is done. */
	readonly multiplexer: () => boolean;
	/** A host that repaints the grid itself on resize (ConPTY): no anchor probe, settled resizes rebuild. */
	readonly hostOwnsGrid?: () => boolean;
	/** Warp: re-reports its size on alternate-screen toggles; the first ±1 height echo is consumed. */
	readonly warp?: () => boolean;
	/** Repaint in place after a resize settles instead of borrowing the alternate screen. */
	readonly inPlaceResize?: () => boolean;
	/**
	 * Settle a resize without borrowing the alternate screen (frames wait for
	 * the settle; the replay policy still applies). tmux: restoring the
	 * alternate screen schedules a redraw that ends a synchronized update
	 * early, exposing a long rebuild replay mid-write.
	 */
	readonly resizeAvoidsAlternate?: () => boolean;
	/** The host expires a synchronized update after a deadline (tmux): long writes renew it as they stream. */
	readonly renewsSynchronizedOutput?: () => boolean;
	/**
	 * The host may grow its grid before the resize reaches us (tmux): under
	 * `rebuild`, a grow that leaves a once-full viewport short of the bottom
	 * replays history instead of trusting the damaged copy.
	 */
	readonly growsBeforeResize?: () => boolean;
	/** Initial {@link FrameWriter.setResizeScrollback} policy. Default `preserve`. */
	readonly resizeScrollback?: ResizeScrollback;
	/** Quiet window ending a resize burst, in ms. Default 100. */
	readonly settleMs?: number;
	/** Run `callback` after `ms`; returns a cancel. Default: `setTimeout`. */
	readonly schedule?: (callback: () => void, ms: number) => () => void;
	/** Cursor position report, 0-based; null when the terminal does not answer in time. */
	readonly queryCursor?: () => Promise<{ readonly row: number; readonly col: number } | null>;
	/** Bytes keeping per-screen modes (keyboard reporting, alternate scroll) right across alternate-screen switches. */
	readonly switchScreen?: (alternate: boolean) => ScreenSwitch;
	readonly images?: FrameImages;
	/** The frame source can answer `replay` invalidations (otherwise resizes never replay). */
	readonly canReplay?: () => boolean;
	/** Ask the frame source for a new frame. */
	readonly onInvalidate?: (request: Invalidation, cause?: "resize-rebuild") => void;
}

function schedule(callback: () => void, ms: number): () => void {
	const timer = setTimeout(callback, ms);
	return () => clearTimeout(timer);
}

/** A row that never equals a real one: screen content whose text is unknown. */
const UNKNOWN_ROW = "\u0000?";
/** Kitty placement ids: the alternate screen's are by screen row, the main screen's are never reused. */
const FIRST_ALT_PLACEMENT = 0x100_0000;
const FIRST_MAIN_PLACEMENT = 0x200_0000;

/**
 * Cursor movement within one frame, in rows relative to an origin. Rows
 * below `limit` are known to exist on screen and are reached with CUD; rows
 * past it are created with line feeds (which scroll at the bottom).
 */
class Pen {
	out = "";
	row: number;
	limit: number;

	constructor(row: number, limit: number) {
		this.row = row;
		this.limit = Math.max(limit, row + 1);
	}

	goto(row: number): void {
		if (row < this.row) {
			this.out += up(this.row - row);
		} else if (row > this.row) {
			const reachable = Math.min(row, this.limit - 1);
			this.out += down(reachable - this.row);
			if (row > reachable) {
				this.out += "\r\n".repeat(row - reachable);
				this.limit = row + 1;
			}
		}
		this.row = row;
	}
}

interface Transaction {
	readonly columns: number;
	readonly rows: number;
	shrank: boolean;
	grew: boolean;
	readonly inPlace: boolean;
	/** Frames wait for the settle (in place, or no borrow). */
	readonly quiet: boolean;
	/** The viewport reached the bottom row before the resize. */
	readonly full: boolean;
	/**
	 * Screen row of the viewport top before the resize, when known and short of
	 * the bottom: borrowed frames stay there. Undefined: bottom-anchored.
	 */
	readonly top: number | undefined;
	cancel: (() => void) | undefined;
}

/** Bytes after which a renewing host gets `CSI ? 2026 h` again (well inside tmux's one-second budget). */
const SYNC_RENEW_BYTES = 16 * 1024;

/**
 * Terminal time a fill chunk aims for, measured as the time the sink takes
 * to drain it: half a frame, so typing stays smooth while history fills.
 */
const FILL_SLICE_MS = 8;
/** Smallest budget of a fill chunk, so a slow link still makes progress. */
const FILL_MIN_BYTES = 4 * 1024;
/** Largest budget of a fill chunk, and the most history one carries. */
const FILL_MAX_BYTES = 64 * 1024;
/** Drain rate (bytes per ms) assumed before the first measurement: a 16 KiB first chunk. */
const FILL_INITIAL_RATE = 2 * 1024;

/** A history row of a fill. `marked` carries its one-shot marks: written once, where the row enters scrollback. */
interface FillRow {
	readonly plain: string;
	readonly marked: string;
}

/** A long history batch written in chunks (see the module docs). */
interface Fill {
	/** What a resize that interrupts it replays. */
	readonly kind: "rebuild" | "append";
	/** History not in scrollback yet, oldest first, from `head` on. */
	readonly queue: FillRow[];
	head: number;
	/** The newest history, shown on the screen rows above the viewport. */
	readonly above: FillRow[];
	/** The viewport (normalized, at most a screen) and its cursor, as last presented. */
	viewport: string[];
	/** `viewport` as drawn (see `#placeBands`). */
	drawn: readonly string[];
	cursor: FramePlan["cursor"];
	/** The screen as drawn, top to bottom. */
	screen: string[];
	/** A chunk waits for the sink to drain or for its turn. */
	scheduled: boolean;
}

/** See the module docs. */
export class FrameWriter {
	readonly #options: FrameWriterOptions;
	readonly #sink: OutputSink;
	#columns: number;
	#rows: number;
	#started = false;

	/** The last viewport's rows, raw to normalized at {@link #normalizedWidth} ({@link #normalizeViewport}). */
	#normalized = new Map<string, NormalizedRow>();
	#shownGraphics = false;
	#shownOsc66 = false;
	#normalizedWidth = 0;
	#normalizedEpoch = widthEpoch();
	// Inline viewport on the normal screen.
	/** Rows shown, normalized. */
	#shown: string[] = [];
	/** Cursor row/column relative to the viewport top (column -1: unknown). */
	#cursorRow = 0;
	#cursorCol = 0;
	/** The shell's line may be partial (including a missing CPR); only the first inline frame may advance it. */
	#partialShellLine = false;
	/** Rows clipped from the start of the last inline frame. */
	#clipped = 0;
	/** Bounds on the viewport top's screen row; equal when known. */
	#topLo = 0;
	#topHi = 0;
	/** Rows below the viewport top known to exist (when the top is unknown). */
	#extent = 1;
	/** The direct Kitty bands of `#shown`, by row. */
	#bands: (PlacedBand | undefined)[] = [];
	#nextPlacement = FIRST_MAIN_PLACEMENT;

	/** Cursor visibility the terminal holds; undefined after a buffer switch. */
	#visible: boolean | undefined = undefined;

	// Alternate screen.
	#alt = false;
	/** The alternate screen shows a fullscreen frame (otherwise a resize borrow). */
	#fullscreen = false;
	/** Rows on the alternate screen, null to repaint all. */
	#altShown: string[] | null = null;
	/** Visible cursor position on the alternate screen (row -1 when hidden). */
	#altCursorRow = -1;
	#altCursorCol = 0;
	/** Deletes for direct Kitty bands on alt. Resizing invalidates row diffs but need not discard placements. */
	#altPlacements?: Set<string>;
	#altAnchors = false;
	#altShownGraphics = false;
	#altNormalized = new Map<string, NormalizedRow>();
	#altNormalizedWidth = 0;
	#altNormalizedEpoch = widthEpoch();

	/** The next inline frame clears screen and scrollback first (display reset, rebuild). */
	#pendingClear = false;
	/**
	 * Rows of ours are on the normal screen (an inline frame was written since start). A session
	 * drawing only fullscreen frames has none: resizes and display resets have nothing to rebuild there.
	 */
	#inlineWritten = false;
	/** The next replay batch appends below retained history instead of replacing it. */
	#replayAppends = false;
	/** The normal screen reflowed under the writer: recover the anchor before painting it. */
	#stale = false;
	#anchoring = false;
	/** The running anchor recovery, if any. */
	#recovery: Promise<void> = Promise.resolve();
	#resize: Transaction | undefined;
	/** The last settled resize (a Warp echo re-runs its anchor recovery). */
	#lastResize: Transaction | undefined;
	#expectEcho = false;
	/** Bumped by stop/start: async anchor probes from an older epoch are ignored. */
	#epoch = 0;
	/** The last history id written: a batch offered again is acknowledged, not rewritten. */
	#written = 0;
	/**
	 * The last frame offered while the normal screen could not take it (a
	 * resize borrow or settle, an anchor probe): {@link stop} writes it inline,
	 * so a graceful stop mid-resize still leaves its history and viewport.
	 */
	#deferred: FramePlan | undefined;
	/** The history batch being written in chunks, if any. */
	#fill: Fill | undefined;
	/** A resize interrupted a fill: its settle replays the same way, whatever the policy. */
	#refill: Fill["kind"] | undefined;
	/** Measured drain rate, bytes per ms: sizes fill chunks (kept across fills). */
	#fillRate = FILL_INITIAL_RATE;
	/** Viewport rows a height shrink pushed into scrollback, oldest first (see `#pushedBy`). */
	#pushed: string[] = [];
	/** Where the cursor report after that shrink must find the cursor for `#pushed` to hold; undefined once checked. */
	#pushedCursor: number | undefined;
	#resizeScrollback: ResizeScrollback;

	constructor(options: FrameWriterOptions) {
		this.#options = options;
		this.#sink = options.sink;
		this.#columns = Math.max(1, options.columns);
		this.#rows = Math.max(1, options.rows);
		this.#resizeScrollback = options.resizeScrollback ?? "preserve";
	}

	/** Retained-history policy for resizes that settle from now on (`tui.resizeScrollback`, changeable live). */
	setResizeScrollback(mode: ResizeScrollback): void {
		this.#resizeScrollback = mode;
	}

	get columns(): number {
		return this.#columns;
	}

	get rows(): number {
		return this.#rows;
	}

	/** Map a pointer report into the frame actually on screen, never guessing an unknown inline anchor. */
	viewportRow(screenRow: number): number | null {
		if (!this.#started || screenRow < 0 || screenRow >= this.#rows) return null;
		if (this.#alt) return this.#fullscreen && this.#altShown ? screenRow : null;
		if (this.#stale || this.#anchoring || this.#deferred || !this.#topKnown()) return null;
		const row = screenRow - this.#topLo;
		return row >= 0 && row < this.#shown.length ? row + this.#clipped : null;
	}

	/** Resolves once the last anchor recovery (cursor position report after a resize) finished. */
	whenAnchored(): Promise<void> {
		return this.#recovery;
	}

	/** The latest alternate-screen leave until the sink reports it delivered; a dropped queue replays it. */
	#unflushedLeaveAlt = "";
	#leaveAltSeq = 0;
	/** The latest leave still needs a delivery watch once it is written. */
	#watchLeaveAlt = false;
	#stoppedRestore: { readonly leaveAlt: string; readonly idempotent: string } | null = null;

	/**
	 * Start writing below the cursor. `cursor` is its 0-based position when
	 * known (CPR at startup); otherwise the viewport top stays unknown until
	 * content fills the screen.
	 */
	start(cursor?: { readonly row: number; readonly col: number } | null, deferShellLine = false): void {
		this.#epoch++;
		this.#started = true;
		this.#unflushedLeaveAlt = "";
		this.#stoppedRestore = null;
		this.#shown = [];
		this.#cursorRow = 0;
		this.#cursorCol = 0;
		this.#extent = 1;
		this.#visible = undefined;
		this.#alt = false;
		this.#fullscreen = false;
		this.#altShown = null;
		this.#altShownGraphics = false;
		this.#altNormalized.clear();
		this.#altNormalizedWidth = 0;
		this.#altNormalizedEpoch = widthEpoch();
		this.#stale = false;
		this.#anchoring = false;
		this.#pendingClear = false;
		this.#inlineWritten = false;
		this.#replayAppends = false;
		this.#deferred = undefined;
		this.#fill = undefined;
		this.#refill = undefined;
		this.#pushed = [];
		this.#pushedCursor = undefined;
		this.#partialShellLine = deferShellLine && (!cursor || cursor.col > 0);
		if (cursor) {
			let row = Math.min(Math.max(0, cursor.row), this.#rows - 1);
			if (cursor.col > 0 && !this.#partialShellLine) {
				// Leave a partial line the shell left behind.
				this.#send("\r\n");
				row = Math.min(row + 1, this.#rows - 1);
			}
			this.#topLo = this.#topHi = row;
		} else {
			this.#topLo = 0;
			this.#topHi = this.#rows - 1;
		}
	}

	/**
	 * Show `frame`. Returns the id of the history batch it wrote: history is
	 * only written inline on the normal screen, never during a resize borrow
	 * or under a fullscreen frame (the batch stays pending and is offered again).
	 */
	present(frame: FramePlan): number | undefined {
		if (!this.#started) return undefined;
		if (frame.fullscreen) {
			this.#deferred = undefined;
			if (!this.#anchoring) this.#paintAlternate(frame.fullscreen, frame.cursor, "", true);
			return undefined;
		}
		this.#deferred = frame;
		if (this.#anchoring || this.#resize?.quiet) return undefined;
		let prefix = "";
		if (this.#alt) {
			if (this.#resize && !this.#pendingClear) {
				// Resize borrow: the viewport tail on the alternate screen.
				this.#paintBorrowed(frame);
				return undefined;
			}
			prefix = this.#leaveAlt();
			if (this.#stale && !this.#pendingClear) {
				this.#send(prefix);
				this.#recovery = this.#recover();
				return undefined;
			}
		} else if (this.#resize) {
			// First frame of a resize burst: blank the live viewport, then borrow.
			const erase = this.#options.multiplexer() ? "" : this.#preErase();
			this.#paintBorrowed(frame, `${erase}${this.#enterAlt()}`);
			return undefined;
		}
		this.#deferred = undefined;
		return this.#paintInline(frame, prefix);
	}

	/**
	 * Keep `frame` for {@link stop} without writing it now (the driver skips
	 * frames while the terminal does not drain): the last one is written when
	 * the writer stops, so a shutdown flush is not lost.
	 */
	hold(frame: FramePlan): void {
		if (this.#started) this.#deferred = frame.fullscreen ? undefined : frame;
	}

	/** Whether a settled width change replays history (the policy rebuilds or appends it, not in place). */
	replaysOnWidthChange(): boolean {
		if (this.#options.inPlaceResize?.() || !(this.#options.canReplay?.() ?? false)) return false;
		return (this.#options.hostOwnsGrid?.() ?? false) || this.#resizeScrollback !== "preserve";
	}

	/** Write bytes that bypass frame diffing (protocol messages). */
	writeRaw(data: string): void {
		if (data) this.#send(data);
	}

	/**
	 * Clear terminal history and the screen. The clear is fused with the next
	 * inline frame (which should carry the replay) so no blank screen shows.
	 */
	resetDisplay(): void {
		// The replay this asks for supersedes any fill.
		this.#fill = undefined;
		this.#refill = undefined;
		if (this.#alt) this.#altShown = null;
		if (this.#alt && this.#fullscreen && !this.#inlineWritten) {
			// Only fullscreen frames so far: the normal screen holds nothing of ours to clear or replay.
			this.#options.onInvalidate?.("repaint");
			return;
		}
		this.#pendingClear = true;
		this.#replayAppends = false;
		this.#stale = false;
		this.#options.onInvalidate?.("replay");
	}

	/** The terminal's size changed (raw, unsettled; called once per change). */
	resize(columns: number, rows: number): void {
		columns = Math.max(1, columns);
		rows = Math.max(1, rows);
		if (columns === this.#columns && rows === this.#rows) return;
		const before = { columns: this.#columns, rows: this.#rows };
		this.#columns = columns;
		this.#rows = rows;
		if (!this.#started) return;
		if (this.#alt) this.#altShown = null;
		if (this.#expectEcho && !this.#resize && columns === before.columns && Math.abs(rows - before.rows) === 1) {
			// Warp's echo of our own alternate-screen toggle: nothing reflowed.
			this.#expectEcho = false;
			if (this.#anchoring && !this.#alt) {
				// The terminal adopted the echoed size, so a cursor report already in flight may
				// predate it: retire that probe and ask again at the new size (no toggle: terminates).
				this.#epoch++;
				this.#recovery = this.#recover(this.#lastResize, true);
				return;
			}
			this.#options.onInvalidate?.("repaint");
			return;
		}
		this.#expectEcho = false;
		if (this.#fill) {
			// Scrollback holds part of the replay: the settle replays it again (see #settle).
			this.#refill = this.#fill.kind;
			this.#fill = undefined;
		}
		if (!this.#resize) {
			const inPlace = this.#options.inPlaceResize?.() ?? false;
			const known = this.#topKnown();
			const full = known && this.#shown.length > 0 && this.#topLo + this.#shown.length >= before.rows;
			this.#resize = {
				columns: before.columns,
				rows: before.rows,
				shrank: false,
				grew: false,
				inPlace,
				quiet: inPlace || (!this.#alt && (this.#options.resizeAvoidsAlternate?.() ?? false)),
				full,
				top: known && !full ? this.#topLo : undefined,
				cancel: undefined,
			};
		}
		const tx = this.#resize;
		// Rows pushed by an earlier step of this burst are not checked yet: another step makes them a guess.
		if (this.#pushedCursor !== undefined) this.#dropPushed();
		else if (rows < before.rows && columns === before.columns && !this.#alt) this.#pushedBy(before.rows - rows);
		if (rows < before.rows) tx.shrank = true;
		if (rows > before.rows) tx.grew = true;
		if (!this.#pendingClear) this.#stale = true;
		if (tx.inPlace && !this.#alt && !this.#options.multiplexer()) {
			const erase = this.#preErase();
			if (erase) this.#send(erase);
		}
		tx.cancel?.();
		tx.cancel = (this.#options.schedule ?? schedule)(() => this.#settle(), this.#options.settleMs ?? 100);
	}

	/**
	 * A height shrink of `by` rows on the normal screen: the terminal drops blank rows below the
	 * cursor, then pushes the top rows into scrollback. Viewport rows it pushes are remembered
	 * (`#pushed`): when the next history batch starts with them they are already there and are
	 * not written again.
	 */
	#pushedBy(by: number): void {
		if (!this.#topKnown() || this.#shown.length === 0 || this.#pendingClear || this.#options.multiplexer()) return;
		let blank = Math.max(0, this.#rows + by - (this.#topLo + this.#shown.length));
		for (let row = this.#shown.length - 1; row > this.#cursorRow && this.#shown[row] === ""; row--) blank++;
		const pushed = Math.max(0, by - blank);
		const rows = Math.min(Math.max(0, pushed - this.#topLo), this.#cursorRow);
		const cursor = this.#topLo + this.#cursorRow - pushed;
		if (rows > 0) {
			this.#pushed.push(...this.#shown.slice(0, rows));
			this.#shown = this.#shown.slice(rows);
			this.#bands = this.#bands.slice(rows);
			if (this.#shownGraphics) this.#shownGraphics = this.#shown.some(hasGraphics);
			this.#cursorRow -= rows;
			// The anchor's cursor report confirms the model: a terminal that pushed fewer rows (or dropped
			// rows below the cursor instead) leaves the cursor elsewhere, and nothing is skipped then.
			this.#pushedCursor = cursor;
		}
		this.#topLo = this.#topHi = Math.max(0, this.#topLo - pushed);
	}

	#dropPushed(): void {
		this.#pushed = [];
		this.#pushedCursor = undefined;
	}

	/**
	 * Hand the terminal back: leave the alternate screen, write the last frame
	 * a resize or an anchor probe held back (inline, from where the viewport
	 * starts), put the cursor on the line after the visible content, restore
	 * autowrap and the cursor. The caller restores input modes and flushes the
	 * sink.
	 */
	stop(emergency = false): void {
		if (!this.#started) return;
		this.#epoch++;
		this.#started = false;
		this.#anchoring = false;
		this.#resize?.cancel?.();
		this.#resize = undefined;
		// Do not take a cached transcript flush through the renderer when urgently handing back alt.
		const deferred = emergency && this.#alt ? undefined : this.#deferred;
		this.#deferred = undefined;
		const fill = emergency ? undefined : this.#fill;
		this.#fill = undefined;
		this.#refill = undefined;
		const leaveAlt = this.#alt ? this.#leaveAlt() : "";
		const pendingLeaveAlt = leaveAlt || this.#unflushedLeaveAlt;
		this.#stoppedRestore = {
			leaveAlt: pendingLeaveAlt,
			idempotent: `${pendingLeaveAlt ? ALT_LEAVE : ""}${AUTOWRAP_ON}${CURSOR_SHOW}`,
		};
		let lead = leaveAlt;
		if (fill) {
			// The history a fill still owes goes out now, in one write.
			this.#writeChunk(fill, fill.queue.length, lead);
			lead = "";
		}
		if (deferred) {
			// The cursor is where the viewport starts (an alternate-screen exit restores it there); a viewport
			// still on screen is blanked first, so the frame streams down from its top.
			let prefix = lead;
			if (this.#stale) prefix += this.#preErase();
			this.#stale = false;
			this.#paintInline(deferred, prefix);
		}
		let out = deferred ? "" : lead;
		if (this.#partialShellLine) {
			// Nothing took the normal-screen cursor. Even CR would move the next shell output.
			this.#send(`${out}${AUTOWRAP_ON}${CURSOR_SHOW}`);
			return;
		}
		const content = this.#shown.findLastIndex(row => row !== "");
		if (this.#stale) {
			// Mid-resize: the cursor sits where the reflow left it.
			out += this.#shown.length > 0 ? `${down(this.#reflowed().below)}\r\n` : "\r";
		} else if (content >= 0) {
			const pen = new Pen(this.#cursorRow, this.#existing());
			pen.goto(content);
			out += `${pen.out}\r\n`;
		} else {
			const pen = new Pen(this.#cursorRow, this.#existing());
			pen.goto(0);
			out += `${pen.out}\r`;
		}
		this.#visible = true;
		this.#send(`${out}${AUTOWRAP_ON}${CURSOR_SHOW}`);
	}

	/** Clear any pending restore state once the async drain has flushed. */
	clearPendingRestore(): void {
		this.#unflushedLeaveAlt = "";
		this.#stoppedRestore = null;
	}

	/** Re-emit pending restore bytes after a sink drop or in-flight interruption. */
	reemitRestore(mode: "full" | "idempotent" | "leave-alt" = "full"): void {
		if (mode === "leave-alt") {
			if (!this.#unflushedLeaveAlt) return;
			const leaveAlt = this.#unflushedLeaveAlt;
			this.#unflushedLeaveAlt = "";
			this.#sink.write(leaveAlt);
			return;
		}
		const stopped = this.#stoppedRestore;
		if (!stopped) return;
		if (mode === "idempotent") {
			this.#sink.write(stopped.idempotent);
			return;
		}
		this.#stoppedRestore = null;
		this.#unflushedLeaveAlt = "";
		this.#sink.write(`${stopped.leaveAlt}${AUTOWRAP_ON}${CURSOR_SHOW}`);
	}

	/** Write to the sink; a failed write stops the writer for good (fail-stop: no retry, no acknowledgement). */
	#send(data: string): void {
		try {
			this.#sink.write(data);
			if (this.#watchLeaveAlt) {
				// A delivered leave must not be replayed later (it would pop the Kitty keyboard stack twice).
				this.#watchLeaveAlt = false;
				const seq = this.#leaveAltSeq;
				void this.#sink.flush().then(
					() => {
						if (seq === this.#leaveAltSeq) this.#unflushedLeaveAlt = "";
					},
					() => {},
				);
			}
		} catch (error) {
			this.#epoch++;
			this.#started = false;
			this.#anchoring = false;
			this.#deferred = undefined;
			this.#fill = undefined;
			this.#resize?.cancel?.();
			this.#resize = undefined;
			throw error;
		}
	}

	// ── inline ────────────────────────────────────────────────────────────

	#topKnown(): boolean {
		return this.#topLo === this.#topHi;
	}

	/** Rows from the viewport top known to exist on screen. */
	#existing(): number {
		return this.#topKnown() ? this.#rows - this.#topLo : this.#extent;
	}

	/** `rows` normalized at `width`, reusing the previous frame's results: most rows repeat frame to frame. */
	#normalizeViewport(
		rows: readonly string[],
		width: number,
		first: number,
	): { readonly rows: string[]; readonly widths: number[]; readonly graphics: boolean; readonly osc66: boolean } {
		const epoch = widthEpoch();
		const previous =
			width === this.#normalizedWidth && epoch === this.#normalizedEpoch ? this.#normalized : undefined;
		const next = new Map<string, NormalizedRow>();
		const out: string[] = [];
		const widths: number[] = [];
		let graphics = false;
		let osc66 = false;
		for (let i = first; i < rows.length; i++) {
			const row = rows[i]!;
			let entry = next.get(row) ?? previous?.get(row);
			if (!entry) entry = normalizeRowMeta(row, width);
			next.set(row, entry);
			out.push(entry.text);
			widths.push(entry.width);
			graphics ||= entry.graphics;
			osc66 ||= entry.osc66;
		}
		this.#normalized = next;
		this.#normalizedWidth = width;
		this.#normalizedEpoch = epoch;
		this.#shownGraphics = graphics;
		this.#shownOsc66 = osc66;
		return { rows: out, widths, graphics, osc66 };
	}

	/** The frame's viewport normalized and cut to the screen ({@link #clipped}), with its cursor. */
	#frameViewport(frame: FramePlan): {
		readonly rows: string[];
		readonly widths: number[];
		readonly cursor: FramePlan["cursor"];
	} {
		this.#clipped = Math.max(0, frame.viewport.length - this.#rows);
		let raw = frame.viewport;
		let start = this.#clipped;
		if (this.#clipped > 0) {
			// A tall dock can push even the first image rows out of the viewport; drop cut anchors before normalizing.
			const cut = frame.viewport.slice(this.#clipped);
			dropCutImages(cut, 0);
			raw = cut;
			start = 0;
		}
		const { rows, widths } = this.#normalizeViewport(raw, this.#columns, start);
		const cursor =
			this.#clipped > 0
				? frame.cursor && frame.cursor.row >= this.#clipped
					? { row: frame.cursor.row - this.#clipped, col: frame.cursor.col }
					: null
				: frame.cursor;
		return { rows, widths, cursor };
	}

	#paintInline(frame: FramePlan, prefix: string): number | undefined {
		const width = this.#columns;
		const height = this.#rows;
		let body = "";
		const offered = frame.history;
		const history = offered && offered.id > this.#written ? offered : undefined;
		const fill = this.#fill;
		if (fill) {
			if (history?.kind !== "replay" && !this.#pendingClear) return this.#paintFill(fill, frame, prefix, history);
			// A newer replay supersedes it.
			this.#fill = undefined;
		}
		if (history?.kind === "replay") {
			if (this.#replayAppends) this.#replayAppends = false;
			else this.#pendingClear = true;
		}
		const clearing = this.#pendingClear;
		let lead = prefix;
		if (this.#pendingClear) {
			// Switch buffers and erase before uploading pictures to the destination buffer.
			lead += CLEAR_ALL;
			this.#options.images?.cleared?.();
			this.#pendingClear = false;
			this.#shown = [];
			this.#cursorRow = 0;
			this.#topLo = this.#topHi = 0;
			this.#extent = height;
		} else if (this.#partialShellLine) {
			lead += "\r\n";
			this.#topLo = Math.min(this.#topLo + 1, height - 1);
			this.#topHi = Math.min(this.#topHi + 1, height - 1);
		}
		this.#partialShellLine = false;
		const previousGraphics = this.#shown.length > 0 && this.#shownGraphics;
		const framed = this.#frameViewport(frame);
		let viewport = framed.rows;
		let viewportWidths: (number | undefined)[] = framed.widths;
		const cursor = framed.cursor;
		if (history && this.#topKnown() && this.#fills(history, viewport.length)) {
			// A resize that interrupts a first write replays it by the policy: only `rebuild` may clear scrollback.
			const rebuild = clearing || (history.kind !== "replay" && this.#resizeScrollback === "rebuild");
			return this.#beginFill(rebuild ? "rebuild" : "append", history, viewport, cursor, lead);
		}
		const past: string[] = [];
		const pastWidths: (number | undefined)[] = [];
		let pastGraphics = false;
		let pastOsc66 = false;
		if (history) {
			for (const row of history.rows) {
				const meta = normalizeRowMeta(row, width);
				past.push(meta.text);
				pastWidths.push(meta.width);
				pastGraphics ||= meta.graphics;
				pastOsc66 ||= meta.osc66;
			}
		}
		let skipped = 0;
		if (this.#pushed.length > 0 && (this.#pendingClear || history?.kind === "replay")) this.#pushed = [];
		if (this.#pushed.length > 0 && past.length > 0) {
			// Rows a height shrink already pushed into scrollback are not written twice. Compare the
			// original identity of rows whose cut image was replaced, not the replacement's bytes.
			let same = 0;
			while (same < past.length && same < this.#pushed.length) {
				// The pushed copy is the original row, or already the cut one when the viewport had cut it.
				const pushed = this.#pushed[same];
				const original = history?.originalRows?.[same];
				if (past[same] !== pushed && (original === undefined || normalizeRow(original, width) !== pushed)) break;
				same++;
			}
			this.#pushed = same === past.length ? this.#pushed.slice(same) : [];
			skipped = same;
			past.splice(0, skipped);
			pastWidths.splice(0, skipped);
		}
		// Compare plain rows before adding one-shot control sequences: a resize
		// can already have scrolled some of these rows beyond the writer's reach.
		if (history?.marks) {
			for (const { row, before, after } of history.marks) {
				const index = row - skipped;
				const text = past[index];
				if (text !== undefined) {
					past[index] = before + text + after;
					pastWidths[index] = undefined;
					if (hasGraphics(before) || hasGraphics(after)) {
						pastGraphics = true;
						if (before.includes("\x1b]66;") || after.includes("\x1b]66;")) pastOsc66 = true;
					}
				}
			}
		}
		// History under an empty viewport ends with the row the cursor parks on, made by a line feed like
		// every row past the bottom: the next frame (or the shell) writes there, never over history.
		if (past.length > 0 && viewport.length === 0) {
			viewport = [""];
			viewportWidths = [0];
		}
		const stream = past.length > 0 ? [...past, ...viewport] : viewport;
		const streamWidths = past.length > 0 ? [...pastWidths, ...viewportWidths] : viewportWidths;
		const streamOsc66 = pastOsc66 || this.#shownOsc66;
		if (stream.length > 0) this.#inlineWritten = true;
		const sync = this.#options.synchronizedOutput();
		let shift = this.#topKnown() && !previousGraphics && !this.#shownGraphics && !pastGraphics;
		if (shift && sync) {
			if (this.#shown.length === 0) {
				shift = false;
			} else if (past.length === 0) {
				if (viewport.length > this.#shown.length) {
					shift = false;
				} else if (viewport.length === this.#shown.length) {
					let diffs = 0;
					let moved = 0;
					let shownSet: Set<string> | undefined;
					for (let i = 0; i < stream.length; i++) {
						const row = stream[i]!;
						if (row !== this.#shown[i]) {
							diffs++;
							if (row !== "" && (shownSet ??= new Set(this.#shown)).has(row)) moved++;
							if (diffs >= 3 && moved >= 2) break;
						}
					}
					shift = diffs >= 3 && moved >= 2;
				}
			}
		}
		const placed = this.#placeBands(stream);
		const pen = shift
			? this.#shifted(stream, past.length, viewport.length, streamWidths)
			: this.#rewritten(stream, placed.rows, streamWidths, streamOsc66);
		body += placed.retired + pen.out;
		const written = pen.out !== "" || past.length > 0;

		// Anchor below the new history (the cursor's row exists even for an empty viewport).
		const h = past.length;
		const n = viewport.length;
		this.#topLo = Math.min(this.#topLo + h, height - Math.max(1, n));
		this.#topHi = Math.min(this.#topHi + h, height - Math.max(1, n));
		this.#shown = viewport;
		this.#bands = h > 0 ? placed.bands.slice(h) : placed.bands;
		pen.row -= h;
		pen.limit = this.#topKnown() ? this.#existing() : pen.limit - h;

		const show = cursor !== null && n > 0;
		const target = show
			? { row: Math.min(Math.max(0, cursor!.row), n - 1), col: cursor!.col }
			: { row: Math.max(0, n - 1), col: 0 };
		const col = Math.min(Math.max(0, target.col), width - 1);
		const before = pen.out.length;
		pen.goto(target.row);
		let park = pen.out.slice(before);
		if (written || park !== "" || this.#cursorCol !== col) park += column(col);
		this.#cursorRow = target.row;
		this.#cursorCol = col;
		this.#extent = Math.max(1, pen.limit);
		this.#write(body, park, show, lead, stream);
		// Acknowledged only once the sink took the bytes (a failed write threw above).
		if (history) this.#written = history.id;
		return offered?.id;
	}

	/**
	 * Put the direct Kitty bands among `rows` (from the viewport top down) under ids of their own, except
	 * where the shown row stays. `rows` is then what to draw; `retired` removes the shown bands it lacks,
	 * which overwriting their text leaves. Bands already in scrollback keep theirs.
	 */
	#placeBands(rows: readonly string[]): {
		rows: readonly string[];
		bands: (PlacedBand | undefined)[];
		retired: string;
	} {
		const bands: (PlacedBand | undefined)[] = [];
		let drawn: string[] | undefined;
		for (let k = 0; k < rows.length; k++) {
			const row = rows[k]!;
			const kept = row === this.#shown[k] ? this.#bands[k] : undefined;
			const band = kept ?? placeBand(row, this.#nextPlacement);
			if (!band) continue;
			if (!kept) this.#nextPlacement++;
			bands[k] = band;
			(drawn ??= [...rows])[k] = band.row;
		}
		let retired = "";
		for (const band of this.#bands) if (band && !bands.includes(band)) retired += band.deletion;
		return { rows: drawn ?? rows, bands, retired };
	}

	/** Write the changed rows of `stream`, drawn as `drawn`, from the viewport top down (history first). */
	#rewritten(
		stream: readonly string[],
		drawn: readonly string[],
		widths: readonly (number | undefined)[],
		osc66: boolean,
	): Pen {
		const pen = new Pen(this.#cursorRow, this.#existing());
		const shown = this.#shown;
		for (let k = 0; k < stream.length; k++) {
			if (k < shown.length && k < pen.limit && shown[k] === stream[k]) continue;
			pen.goto(k);
			pen.out += drawRow(drawn[k]!, this.#columns, osc66 ? coveredCells(stream, k) : 0, widths[k]);
		}
		if (shown.length > stream.length) {
			pen.goto(stream.length);
			pen.out += this.#eraseBelow(shown.length - stream.length);
		}
		return pen;
	}

	/**
	 * The path with a known top: rows that will scroll into
	 * history show their history line first, line feeds on the bottom row
	 * push them out, then surviving rows shift into place and only rows
	 * that still differ are rewritten. Returns a pen in viewport-top rows.
	 */
	#shifted(stream: readonly string[], h: number, n: number, widths: readonly (number | undefined)[]): Pen {
		const height = this.#rows;
		const top = this.#topLo;
		const existing = height - top;
		const current = Array.from({ length: existing }, (_, row) => this.#shown[row] ?? "");
		const pen = new Pen(this.#cursorRow, existing);
		const scroll = Math.max(0, top + h + n - height);
		const pushed = Math.max(0, scroll - top);
		// Rows past the screen bottom are reached with line feeds there, which scroll.
		for (let row = 0; row < pushed; row++) {
			if (current[row] === stream[row]) continue;
			pen.goto(row);
			pen.out += drawRow(stream[row]!, this.#columns, 0, widths[row]);
		}
		// Line feeds on the bottom row push the rest out (pen rows are content rows: the bottom is existing - 1 + scroll).
		if (scroll > 0) pen.goto(existing - 1 + scroll);
		// The region: from the first screen row holding stream content to the bottom.
		const regionTop = Math.max(0, top - scroll);
		const regionHeight = height - regionTop;
		// Region row r shows content row r + pushed: an old row still on screen, or a blank a line feed brought.
		const before = Array.from({ length: regionHeight }, (_, row) => current[row + pushed] ?? "");
		const after = Array.from({ length: regionHeight }, (_, row) => stream[row + pushed] ?? "");
		// Region row r is content row r + pushed.
		const plan = planShift(before, after, {
			topIsScreenTop: regionTop === 0,
			avoidDuplicates: !this.#options.synchronizedOutput(),
		});
		for (const step of plan) {
			pen.goto(step.row + pushed);
			if (step.kind === "delete") pen.out += deleteLines(step.count);
			else if (step.kind === "insert") pen.out += insertLines(step.count);
			else
				pen.out += drawRow(
					step.kind === "clear" ? "" : after[step.row]!,
					this.#columns,
					0,
					widths[step.row + pushed],
				);
		}
		return pen;
	}

	/** Erase `count` rows from the cursor row down, never starting a screen-wide clear on the first cell. */
	#eraseBelow(count: number): string {
		if (this.#columns > 1) return `\r${right(1)}${ERASE_DOWN}\r${ERASE_LINE_LEFT}`;
		let out = "";
		for (let row = 0; row < count; row++) out += `${row > 0 ? down(1) : ""}${ERASE_LINE}`;
		return `${out}${up(count - 1)}`;
	}

	// ── fill ──────────────────────────────────────────────────────────────

	/** The current fill chunk budget in bytes: {@link FILL_SLICE_MS} at the measured drain rate. */
	#fillBudget(): number {
		return Math.min(FILL_MAX_BYTES, Math.max(FILL_MIN_BYTES, Math.round(this.#fillRate * FILL_SLICE_MS)));
	}

	/**
	 * Whether `history` under a viewport of `n` rows is a fill: history past the screen, more than one
	 * chunk of it. Outside a replay blocks retire in passing, so only a batch past the largest chunk
	 * is one, and never while rows a height shrink pushed may still have to be skipped.
	 */
	#fills(history: HistoryBatch, n: number): boolean {
		if (history.rows.length <= this.#rows - Math.max(1, n)) return false;
		const replay = history.kind === "replay";
		if (!replay && this.#pushed.length > 0) return false;
		const budget = replay ? this.#fillBudget() : FILL_MAX_BYTES;
		let bytes = 0;
		for (const row of history.rows) {
			bytes += row.length;
			if (bytes > budget) return true;
		}
		return false;
	}

	/**
	 * Start a fill: acknowledge the batch, then draw the screen it ends
	 * with from the viewport top (cleared for a rebuild), `height` rows, so
	 * whatever was above scrolls away and every screen row is the fill's.
	 */
	#beginFill(
		kind: Fill["kind"],
		history: HistoryBatch,
		viewport: string[],
		cursor: FramePlan["cursor"],
		lead: string,
	): number {
		const empty = viewport.length === 0;
		const fill: Fill = {
			kind,
			queue: this.#fillRows(history),
			head: 0,
			above: [],
			// History under an empty viewport ends with the row the cursor parks on.
			viewport: empty ? [""] : viewport,
			drawn: [],
			cursor: empty ? null : cursor,
			screen: [],
			scheduled: false,
		};
		const retired = this.#placeFill(fill);
		this.#layoutFill(fill, fill.viewport.length, []);
		const screen = this.#fillScreen(fill, false);
		const pen = new Pen(this.#cursorRow, this.#existing());
		pen.goto(0);
		const osc66 = screen.some(row => row.includes("\x1b]66;"));
		const rows = screen.map((row, k) => drawRow(row, this.#columns, osc66 ? coveredCells(screen, k) : 0));
		fill.screen = screen;
		this.#fill = fill;
		this.#inlineWritten = true;
		this.#writeFill(fill, retired + pen.out + rows.join("\r\n"), lead, screen);
		this.#written = history.id;
		this.#scheduleFill(fill);
		return history.id;
	}

	/** A frame during a fill: its history joins the queue's end, the screen is redrawn in place. */
	#paintFill(fill: Fill, frame: FramePlan, prefix: string, history: HistoryBatch | undefined): number | undefined {
		const { rows, cursor } = this.#frameViewport(frame);
		const empty = rows.length === 0;
		fill.viewport = empty ? [""] : rows;
		fill.cursor = empty ? null : cursor;
		let body = this.#placeFill(fill);
		this.#layoutFill(fill, fill.viewport.length, history ? this.#fillRows(history) : []);
		const screen = this.#fillScreen(fill, false);
		const osc66 = screen.some(row => row.includes("\x1b]66;"));
		for (let row = 0; row < screen.length; row++) {
			if (screen[row] === fill.screen[row]) continue;
			body += `${position(row, 0)}${drawRow(screen[row]!, this.#columns, osc66 ? coveredCells(screen, row) : 0)}`;
		}
		if (screen.length < fill.screen.length) body += `${position(screen.length, 0)}${ERASE_DOWN}`;
		fill.screen = screen;
		this.#writeFill(fill, body, prefix, screen);
		if (history) this.#written = history.id;
		this.#scheduleFill(fill);
		return frame.history?.id;
	}

	/** Place the bands of the fill's new viewport; returns what removes the shown ones it lacks. */
	#placeFill(fill: Fill): string {
		const placed = this.#placeBands(fill.viewport);
		fill.drawn = placed.rows;
		this.#bands = placed.bands;
		return placed.retired;
	}

	/** Keep the newest history that fits above a viewport of `n` rows on screen; older rows wait in the queue. */
	#layoutFill(fill: Fill, n: number, added: readonly FillRow[]): void {
		const room = Math.max(0, this.#rows - n);
		for (const row of added) fill.above.push(row);
		while (fill.above.length > room) fill.queue.push(fill.above.shift()!);
		while (fill.above.length < room && fill.queue.length > fill.head) fill.above.unshift(fill.queue.pop()!);
	}

	/**
	 * The screen rows: history above the viewport, then the viewport. Marks go
	 * only into the write that ends the fill (the rows stay put after it).
	 * Before that, the screen is drawn on its own: an anchored image whose
	 * first rows are not on it cannot be drawn (see `anchor.ts`).
	 */
	#fillScreen(fill: Fill, final: boolean): string[] {
		const screen = fill.above.map(row => (final ? row.marked : row.plain));
		for (const row of fill.drawn) screen.push(row);
		if (!final) dropCutImages(screen, 0);
		return screen;
	}

	/** `history`'s rows normalized at the current width, its marks kept apart for the write that commits each row. */
	#fillRows(history: HistoryBatch): FillRow[] {
		const rows: FillRow[] = history.rows.map(row => {
			const text = normalizeRow(row, this.#columns);
			const band = placeBand(text, this.#nextPlacement);
			if (band) this.#nextPlacement++;
			const plain = band?.row ?? text;
			return { plain, marked: plain };
		});
		for (const { row, before, after } of history.marks ?? []) {
			const entry = rows[row];
			if (entry) rows[row] = { plain: entry.plain, marked: before + entry.plain + after };
		}
		return rows;
	}

	/**
	 * Write the next chunk: the oldest queued rows within what the budget
	 * leaves beside the screen, never ending inside an anchored image's rows,
	 * with at most one kitty image the screen does not show (its decode is
	 * terminal time drain timing misses). A chunk redraws the whole screen, so
	 * it carries at least as much history (up to {@link FILL_MAX_BYTES}): a
	 * screen near or past the budget would otherwise be redrawn for every row.
	 */
	#fillChunk(fill: Fill): void {
		let screenBytes = 0;
		for (const row of fill.screen) screenBytes += row.length;
		const budget = Math.min(FILL_MAX_BYTES, Math.max(this.#fillBudget() - screenBytes, screenBytes));
		let bytes = 0;
		const shown = new Set(kittyReferences(fill.screen).keys());
		const images = new Set<number>();
		let end = fill.head;
		for (; end < fill.queue.length; end++) {
			const row = fill.queue[end]!.marked;
			const fresh = [...kittyReferences([row]).keys()].filter(id => !shown.has(id) && !images.has(id));
			const cut = end > fill.head && fill.queue[end - 1]!.plain.trim() !== RESERVED_ROW;
			if (cut && (bytes >= budget || (fresh.length > 0 && images.size > 0))) break;
			for (const id of fresh) images.add(id);
			bytes += row.length;
		}
		const started = performance.now();
		const written = this.#writeChunk(fill, end, "");
		if (this.#fill === fill) this.#scheduleFill(fill, { bytes: written, started });
	}

	/**
	 * Write queued rows up to `end` into scrollback, then the screen, from
	 * the top row down in one update: the rows scroll away above the screen,
	 * which ends as it began. The chunk that empties the queue ends the fill.
	 * Returns the bytes of rows written.
	 */
	#writeChunk(fill: Fill, end: number, lead: string): number {
		const stream = fill.queue.slice(fill.head, end).map(row => row.marked);
		fill.head = end;
		if (fill.head > 1024 && fill.head * 2 > fill.queue.length) {
			fill.queue.splice(0, fill.head);
			fill.head = 0;
		}
		const final = fill.head === fill.queue.length;
		const screen = this.#fillScreen(fill, final);
		for (const row of screen) stream.push(row);
		// The last chunk is one sequential stream: an image is cut only if it began in scrollback.
		if (final) dropCutImages(stream, 0);
		const osc66 = stream.some(row => row.includes("\x1b]66;"));
		const rows = stream.map((row, k) => drawRow(row, this.#columns, osc66 ? coveredCells(stream, k) : 0));
		const body = `${position(0, 0)}${rows.join("\r\n")}`;
		fill.screen = screen;
		if (final && this.#fill === fill) this.#fill = undefined;
		this.#writeFill(fill, body, lead, stream);
		return body.length;
	}

	/** One write of a fill, parking the cursor in the viewport; the inline model is the viewport below `above`. */
	#writeFill(fill: Fill, body: string, lead: string, rows: readonly string[]): void {
		const n = fill.viewport.length;
		const top = fill.screen.length - n;
		const cursor = fill.cursor;
		const show = cursor !== null;
		const target = cursor
			? { row: Math.min(Math.max(0, cursor.row), n - 1), col: cursor.col }
			: { row: n - 1, col: 0 };
		const col = Math.min(Math.max(0, target.col), this.#columns - 1);
		const moved = top !== this.#topLo || target.row !== this.#cursorRow || col !== this.#cursorCol;
		const park = body || lead || moved ? position(top + target.row, col) : "";
		this.#shown = fill.viewport;
		this.#topLo = this.#topHi = top;
		this.#cursorRow = target.row;
		this.#cursorCol = col;
		this.#extent = Math.max(1, this.#rows - top);
		this.#write(body, park, show, lead, rows);
	}

	/**
	 * Run the next chunk once the sink drained (and a macrotask later, so
	 * input and resizes go first). `written`: the chunk just written, whose
	 * drain time updates the rate. Paused while the normal screen is not the
	 * fill's to write (alternate screen, resize, anchor probe) or a live frame
	 * waits for the drain ({@link hold}): the next inline frame resumes it.
	 */
	#scheduleFill(fill: Fill, written?: { readonly bytes: number; readonly started: number }): void {
		if (fill.scheduled) return;
		fill.scheduled = true;
		void this.#sink.flush().then(
			() => {
				if (this.#fill !== fill) return;
				if (written) {
					const elapsed = Math.max(0.25, performance.now() - written.started);
					this.#fillRate = (this.#fillRate + written.bytes / elapsed) / 2;
				}
				(this.#options.schedule ?? schedule)(() => {
					if (this.#fill !== fill || !this.#started) return;
					fill.scheduled = false;
					if (this.#alt || this.#resize || this.#anchoring || this.#deferred) return;
					this.#fillChunk(fill);
				}, 0);
			},
			() => {},
		);
	}

	// ── alternate screen ──────────────────────────────────────────────────

	#enterAlt(): string {
		this.#options.images?.enteredAlternate?.();
		this.#altPlacements = undefined;
		this.#alt = true;
		this.#altShown = null;
		this.#altShownGraphics = false;
		this.#altNormalized.clear();
		this.#altNormalizedWidth = 0;
		this.#altNormalizedEpoch = widthEpoch();
		this.#visible = undefined;
		this.#expectEcho = this.#echoes();
		const modes = this.#options.switchScreen?.(true);
		return `${modes?.before ?? ""}${ALT_ENTER}${modes?.after ?? ""}`;
	}

	#leaveAlt(): string {
		const modes = this.#options.switchScreen?.(false);
		this.#alt = false;
		this.#fullscreen = false;
		this.#altShown = null;
		this.#altShownGraphics = false;
		this.#altNormalized.clear();
		this.#altNormalizedWidth = 0;
		this.#altNormalizedEpoch = widthEpoch();
		this.#visible = undefined;
		this.#altPlacements = undefined;
		this.#expectEcho = this.#echoes();
		const out = `${modes?.before ?? ""}${ALT_LEAVE}${modes?.after ?? ""}`;
		this.#unflushedLeaveAlt = out;
		this.#leaveAltSeq++;
		this.#watchLeaveAlt = true;
		return out;
	}

	/** Warp re-reports its size on alternate-screen toggles (a multiplexer absorbs them). */
	#echoes(): boolean {
		return (this.#options.warp?.() ?? false) && !this.#options.multiplexer();
	}

	#paintAlternate(rows: readonly string[], cursor: FramePlan["cursor"], prefix: string, fullscreen: boolean): void {
		let lead = this.#alt ? prefix : prefix + this.#enterAlt();
		let body = "";
		this.#fullscreen = fullscreen;
		const height = this.#rows;
		const width = this.#columns;
		const shown = this.#altShown ?? [];
		const epoch = widthEpoch();
		const prevNorm =
			width === this.#altNormalizedWidth && epoch === this.#altNormalizedEpoch ? this.#altNormalized : undefined;
		const nextNorm = new Map<string, NormalizedRow>();
		const next: string[] = [];
		const nextWidths: (number | undefined)[] = [];
		let placements: Set<string> | undefined;
		let anchors = false;
		let altGraphics = false;
		let altOsc66 = false;
		for (let row = 0; row < height; row++) {
			const raw = rows[row] ?? "";
			let entry = nextNorm.get(raw) ?? prevNorm?.get(raw);
			if (!entry) entry = normalizeRowMeta(raw, width);
			nextNorm.set(raw, entry);
			anchors ||= entry.text.includes("\x1b7\x1b[");
			const placement = placeBand(entry.text, FIRST_ALT_PLACEMENT + row);
			next.push(placement?.row ?? entry.text);
			nextWidths.push(placement ? undefined : entry.width);
			altGraphics ||= entry.graphics || Boolean(placement);
			altOsc66 ||= entry.osc66;
			if (placement) (placements ??= new Set()).add(placement.deletion);
		}
		this.#altNormalized = nextNorm;
		this.#altNormalizedWidth = width;
		this.#altNormalizedEpoch = epoch;
		const hadAltPlacements = Boolean(this.#altPlacements);
		if (this.#altPlacements) {
			for (const deletion of this.#altPlacements) if (!placements?.has(deletion)) lead += deletion;
		}
		this.#altPlacements = placements;
		const hadAltAnchors = this.#altAnchors;
		const damaged = this.#altShown && (anchors || hadAltAnchors) ? rasterDamage(shown, next) : undefined;
		this.#altAnchors = anchors;
		let baseline = shown;
		if (
			this.#altShown !== null &&
			!anchors &&
			!hadAltAnchors &&
			!placements &&
			!hadAltPlacements &&
			!altGraphics &&
			!this.#altShownGraphics
		) {
			const scroll = planRegionScroll(shown, next);
			if (scroll) {
				const { top } = scroll;
				const shift = Math.abs(scroll.delta);
				if (top + shift <= scroll.bottom) {
					const op = scroll.delta < 0 ? deleteLines(shift) : insertLines(shift);
					body += `${scrollRegion(top, scroll.bottom)}${position(top, 0)}${op}${SCROLL_REGION_RESET}`;
					const sim = shown.slice();
					if (scroll.delta < 0) {
						for (let r = top; r <= scroll.bottom - shift; r++) sim[r] = shown[r + shift] ?? "";
						for (let r = scroll.bottom - shift + 1; r <= scroll.bottom; r++) sim[r] = "";
					} else {
						for (let r = scroll.bottom; r >= top + shift; r--) sim[r] = shown[r - shift] ?? "";
						for (let r = top; r < top + shift; r++) sim[r] = "";
					}
					baseline = sim;
				}
			}
		}
		this.#altShownGraphics = altGraphics;
		for (let row = 0; row < height; row++) {
			const text = next[row]!;
			if (this.#altShown && baseline[row] === text && !damaged?.[row]) continue;
			body += `${position(row, 0)}${drawRow(text, width, altOsc66 ? coveredCells(next, row) : 0, nextWidths[row])}`;
		}
		this.#altShown = next;
		const show = cursor !== null && cursor.row >= 0 && cursor.row < height;
		let park = "";
		if (show) {
			const col = Math.min(cursor.col, width - 1);
			if (body || lead || cursor.row !== this.#altCursorRow || col !== this.#altCursorCol) {
				park = position(cursor.row, col);
			}
			this.#altCursorRow = cursor.row;
			this.#altCursorCol = col;
		} else {
			if (body) park = position(height - 1, 0);
			this.#altCursorRow = -1;
		}
		this.#write(body, park, show, lead, next);
	}

	/**
	 * The viewport tail on the borrowed alternate screen: at the row it held
	 * before the resize ({@link Transaction.top}) while it fits below it, else
	 * bottom-anchored, so a short session does not jump to the bottom mid-drag.
	 */
	#paintBorrowed(frame: FramePlan, prefix = ""): void {
		const height = this.#rows;
		const tail = frame.viewport.slice(-height);
		// The borrowed screen has neither a clipped prefix nor the normal screen's history.
		dropCutImages(tail, 0);
		const cut = frame.viewport.length - tail.length;
		const top = Math.min(this.#resize?.top ?? height, height - tail.length);
		const rows = [...Array.from({ length: top }, () => ""), ...tail];
		const cursor =
			frame.cursor && frame.cursor.row >= cut ? { row: frame.cursor.row - cut + top, col: frame.cursor.col } : null;
		this.#paintAlternate(rows, cursor, prefix, false);
	}

	// ── resize ────────────────────────────────────────────────────────────

	/** Rows the shown viewport takes after reflowing at the current width, split at the cursor. */
	#reflowed(): { above: number; below: number; total: number } {
		const columns = this.#columns;
		let above = 0;
		let total = 0;
		for (let row = 0; row < this.#shown.length; row++) {
			const rows = reflowHeight(this.#shown[row]!, columns);
			if (row < this.#cursorRow) above += rows;
			total += rows;
		}
		above += Math.floor(Math.max(0, this.#cursorCol) / columns);
		return { above, below: Math.max(0, total - above - 1), total };
	}

	/**
	 * Blank the live viewport where the reflowed screen now holds it, leaving
	 * the cursor on its top row, so a shrink can only push history or blanks.
	 */
	#preErase(): string {
		if (this.#shown.length === 0) return "";
		const { above, total } = this.#reflowed();
		const out = `${AUTOWRAP_OFF}${up(above)}${this.#eraseBelow(total)}${AUTOWRAP_ON}`;
		if (this.#pushedCursor !== undefined) {
			// The cursor moves up to the viewport top; at the screen's top row the move would be clipped.
			this.#pushedCursor -= above;
			if (this.#pushedCursor < 0) this.#dropPushed();
		}
		this.#shown = [];
		this.#cursorRow = 0;
		this.#cursorCol = 0;
		this.#extent = 1;
		this.#topLo = 0;
		this.#topHi = this.#rows - 1;
		return out;
	}

	#settle(): void {
		const tx = this.#resize;
		if (!tx || !this.#started) return;
		this.#resize = undefined;
		this.#lastResize = tx;
		const widthChanged = tx.columns !== this.#columns;
		const ownsGrid = this.#options.hostOwnsGrid?.() ?? false;
		const canReplay = this.#options.canReplay?.() ?? false;
		const mode = this.#resizeScrollback;
		if (this.#alt && this.#fullscreen && !this.#inlineWritten) {
			// Only fullscreen frames so far: nothing of ours on the normal screen to rebuild or re-anchor.
			// The first inline frame (the shutdown flush) starts wherever the cursor is.
			this.#stale = false;
			this.#topLo = 0;
			this.#topHi = this.#rows - 1;
			this.#options.onInvalidate?.("repaint");
			return;
		}
		let replay: "rebuild" | "append" | null = null;
		if (!tx.inPlace && canReplay) {
			if (ownsGrid) replay = "rebuild";
			else if (mode === "rebuild" && (widthChanged || (tx.shrank && this.#options.multiplexer())))
				replay = "rebuild";
			else if (mode === "append" && widthChanged) replay = "append";
		}
		// An interrupted fill left part of its replay in scrollback: replay it whole again.
		if (this.#refill && canReplay) replay ??= this.#refill;
		this.#refill = undefined;
		if (replay === "rebuild" || (ownsGrid && !tx.inPlace)) {
			// Fused with the next inline frame: leave the borrow, clear, replay.
			this.#pendingClear = true;
			this.#replayAppends = false;
			this.#stale = false;
			this.#options.onInvalidate?.(replay ? "replay" : "repaint", tx.full ? "resize-rebuild" : undefined);
			return;
		}
		this.#replayAppends = replay === "append";
		if (this.#alt && this.#fullscreen) {
			// The overlay keeps the alternate screen; the anchor is recovered when it closes.
			this.#options.onInvalidate?.("repaint");
			return;
		}
		if (this.#alt) this.#send(this.#leaveAlt());
		this.#recovery = this.#recover(tx);
	}

	/**
	 * Find the viewport top again after the normal screen reflowed (CPR), then
	 * ask for a frame. `fresh`: a report already in flight predates the
	 * geometry, so it is awaited and discarded before asking again.
	 */
	async #recover(tx?: Transaction, fresh = false): Promise<void> {
		const epoch = this.#epoch;
		this.#anchoring = true;
		const query = async (): Promise<{ readonly row: number; readonly col: number } | null> => {
			if (!this.#options.queryCursor) return null;
			try {
				return await this.#options.queryCursor();
			} catch (error) {
				logger.warn("pi-tui: cursor position probe failed", { error: String(error) });
				return null;
			}
		};
		if (fresh) await query();
		if (epoch !== this.#epoch || !this.#started) return;
		let reply = await query();
		// A multiplexer under load, or a terminal still growing, may miss the window once.
		if (!reply && this.#options.queryCursor && (this.#options.multiplexer() || tx?.grew)) {
			if (epoch !== this.#epoch || !this.#started) return;
			reply = await query();
		}
		if (epoch !== this.#epoch || !this.#started) return;
		this.#anchoring = false;
		const height = this.#rows;
		const { above, total } = this.#reflowed();
		if (this.#pushedCursor !== undefined) {
			if (!reply || reply.row !== this.#pushedCursor) this.#dropPushed();
			this.#pushedCursor = undefined;
		}
		if (reply) {
			const row = Math.min(Math.max(0, reply.row), height - 1);
			const top = this.#options.multiplexer()
				? Math.max(0, row - above)
				: Math.max(0, Math.min(row - above, height - total));
			this.#cursorRow = row - top;
			this.#topLo = this.#topHi = top;
		} else {
			this.#cursorRow = Math.min(above, height - 1);
			this.#topLo = 0;
			this.#topHi = height - 1 - this.#cursorRow;
		}
		this.#cursorCol = -1;
		// What remains of the old viewport is unknown text: the next frame rewrites or erases it.
		const stale = Math.min(total, this.#topKnown() ? height - this.#topLo : total);
		this.#shown = Array.from({ length: stale }, () => UNKNOWN_ROW);
		this.#shownGraphics = false;
		this.#extent = Math.max(stale, this.#cursorRow + 1);
		this.#stale = false;
		if (
			reply &&
			tx?.grew &&
			tx.full &&
			this.#topLo + stale < height &&
			this.#resizeScrollback === "rebuild" &&
			(this.#options.canReplay?.() ?? false) &&
			(this.#options.growsBeforeResize?.() ?? false)
		) {
			// The host grew before we heard of it and a frame may have landed at the old
			// coordinates: replay instead of trusting the pulled-down copy.
			this.#pendingClear = true;
			this.#replayAppends = false;
			this.#options.onInvalidate?.("replay", "resize-rebuild");
			return;
		}
		const replay = this.#replayAppends;
		this.#options.onInvalidate?.(replay ? "replay" : "repaint");
	}

	// ── output ────────────────────────────────────────────────────────────

	/**
	 * One frame write: `lead` (a screen switch and erase), images for `rows`
	 * (the rows the write draws), rows with autowrap off, cursor parked and
	 * shown/hidden inside the update. Image data streams ahead of the update
	 * when nothing in `lead` switches or erases its screen first, so a long
	 * upload never holds a synchronized update open.
	 */
	#write(body: string, park: string, show: boolean, lead: string, rows: readonly string[]): void {
		const images = this.#options.images?.takeSequences(this.#alt ? "alternate" : "main", rows);
		const uploads = images?.uploads ?? "";
		const commands = images?.commands ?? "";
		const visibility = show === this.#visible ? "" : show ? CURSOR_SHOW : CURSOR_HIDE;
		if (!lead && !uploads && !commands && !body && !park && !visibility) return;
		const sync = this.#options.synchronizedOutput();
		let out = lead ? "" : uploads;
		if (sync) out += SYNC_BEGIN;
		const hide = !sync && (body !== "" || lead !== "") && this.#visible !== false;
		if (hide) out += CURSOR_HIDE;
		out += lead;
		if (lead) out += uploads;
		out += commands;
		if (body) {
			out += `${AUTOWRAP_OFF}${sync && this.#options.renewsSynchronizedOutput?.() ? renewSync(body) : body}${AUTOWRAP_ON}`;
		}
		out += park;
		out += hide ? (show ? CURSOR_SHOW : "") : visibility;
		if (sync) out += SYNC_END;
		this.#visible = show;
		this.#send(out);
	}
}

/** `body` with `CSI ? 2026 h` re-sent before the first row start past every {@link SYNC_RENEW_BYTES}. */
function renewSync(body: string): string {
	if (body.length <= SYNC_RENEW_BYTES) return body;
	let out = "";
	let from = 0;
	while (body.length - from > SYNC_RENEW_BYTES) {
		const at = body.indexOf("\r", from + SYNC_RENEW_BYTES);
		if (at < 0) break;
		out += body.slice(from, at) + SYNC_BEGIN;
		from = at;
	}
	return out + body.slice(from);
}
