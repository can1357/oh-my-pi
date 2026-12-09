/** Mouse gestures owned by the fullscreen transcript, never by the inline or native renderers. */
import type { MouseEvent } from "../driver/contract";
import { holdsImage } from "../driver/images/anchor";
import { withImageGutter } from "../driver/images/viewport";
import { coveredCells } from "../driver/output/ansi";
import type { UiNode } from "../node";
import { sliceCells, visibleWidth } from "../text/width";
import type { Theme } from "../theme/contract";
import type { SelectionMotion } from "./backend";
import { isTranscriptImage, plainTranscriptText, styleTranscriptCells, transcriptLine } from "./transcript-cells";
import type { TranscriptDocument } from "./transcript-document";
import { extractTranscriptLink, type TranscriptLinkHit } from "./transcript-links";
import { TranscriptWheel } from "./transcript-wheel";

export type TranscriptBlockActionId = "copy" | "view";

export interface TranscriptBlockAction {
	readonly id: TranscriptBlockActionId;
	readonly label: string;
}

export interface TranscriptBlockActionTarget {
	readonly kind: "block" | "code";
	/** Clean code body without opening/closing fence markers when `kind === "code"`. */
	readonly code?: string;
	/** Normalized language tag from the fence info string when `kind === "code"`. */
	readonly language?: string;
}

const WHOLE_BLOCK_TARGET: TranscriptBlockActionTarget = { kind: "block" };

interface PointerWindow {
	readonly doc: TranscriptDocument;
	readonly top: number;
	readonly width: number;
	readonly rows: number;
	/** Actual visible document rows, excluding padding, indicator and dock. */
	readonly content: number;
	readonly scrollbar: boolean;
	/** New rows appended while paused above the tail. */
	readonly unread?: number;
	/** Show the floating bottom-right jump-to-bottom pill on the last visible row. */
	readonly jumpButton?: boolean;
}

interface PointerHost {
	available(): boolean;
	document(): TranscriptDocument;
	scroll(delta: number): void;
	scrollTo(offset: number): void;
	now(): number;
	wheelLines(): number;
	copyOnSelect(): boolean;
	copy?: (text: string) => void;
	openLink?: (link: TranscriptLinkHit) => boolean | void;
	blockActions?: (node: UiNode, target?: TranscriptBlockActionTarget) => readonly TranscriptBlockAction[] | undefined;
	onBlockAction?: (node: UiNode, action: TranscriptBlockActionId, target?: TranscriptBlockActionTarget) => void;
}

/** A span on a painted block row, independent of the window and of any nodes inserted above it. */
interface Span {
	node: UiNode;
	row: number;
	text: string;
	start: number;
	end: number;
}

type Unit = "cell" | "word" | "row";
interface Pointer {
	row: number;
	col: number;
}
let words: Intl.Segmenter | undefined;
// pi follows iTerm's path-like word joiners. Keep Intl word boundaries between adjacent scripts.
const JOINERS = "/-+\\~_.";

function wordAt(text: string, offset: number): [number, number] {
	let start = 0;
	let end = 0;
	let previousWord = false;
	let previousJoiner = false;
	words ??= new Intl.Segmenter(undefined, { granularity: "word" });
	for (const part of words.segment(text)) {
		const joiner = part.segment.length === 1 && JOINERS.includes(part.segment);
		const word = !!part.isWordLike || joiner;
		if (!(previousWord && word && (previousJoiner || joiner))) {
			if (end > offset) break;
			start = part.index;
		}
		end = part.index + part.segment.length;
		previousWord = word;
		previousJoiner = joiner;
	}
	return [start, end];
}

function spanAt(view: PointerWindow, pointer: Pointer, unit: Unit): Span | undefined {
	if (view.content === 0) return undefined;
	const row = view.top + Math.max(0, Math.min(view.content - 1, pointer.row));
	const entry = view.doc.at(row);
	if (!entry) return undefined;
	const { text, cells } = transcriptLine(view.doc.line(row));
	const last = cells.at(-1);
	const width = last ? last.col + last.width : 0;
	const col = Math.max(0, Math.min(view.width - 1, pointer.col));
	const hit = cells.find(cell => cell.col + cell.width > col);
	let start = hit?.col ?? width;
	let end = hit ? start + hit.width : width;
	if (unit === "row") {
		start = 0;
		end = width;
	} else if (unit === "word" && hit) {
		const [first, after] = wordAt(text, hit.start);
		const left = cells.find(cell => cell.end > first);
		const right = cells.findLast(cell => cell.start < after);
		if (left && right) {
			start = left.col;
			end = right.col + right.width;
		}
	}
	return { node: entry.node, row: row - entry.top - entry.lead, text, start, end };
}

function sameSpan(a: Span, b: Span): boolean {
	return a.node === b.node && a.row === b.row && a.start === b.start && a.end === b.end && a.text === b.text;
}

/** Document row of an endpoint. Never copy unrelated text after a block is removed or reflowed. */
function resolve(doc: TranscriptDocument, span: Span): number | undefined {
	const entry = doc.entry(span.node);
	if (!entry || span.row < -entry.lead) return undefined;
	const row = entry.top + entry.lead + span.row;
	if (doc.at(row) !== entry || !plainTranscriptText(doc.line(row)).startsWith(span.text)) return undefined;
	return row;
}

interface Bounds {
	first: number;
	start: number;
	last: number;
	end: number;
}

function thumb(view: PointerWindow): { start: number; size: number; travel: number; max: number } {
	const max = view.doc.rows - view.rows;
	// Leave at least one travel cell when a track of two or more rows overflows.
	const size = Math.max(1, Math.min(view.rows - 1, Math.round((view.rows * view.rows) / view.doc.rows)));
	const travel = view.rows - size;
	return { start: Math.round((view.top / max) * travel), size, travel, max };
}

const inverse = (text: string): string => `\x1b[7m${text}\x1b[27m`;

interface PillRect {
	readonly row: number;
	readonly start: number;
	readonly end: number;
}

interface ActionRect extends PillRect {
	readonly node: UiNode;
	readonly id: TranscriptBlockActionId;
	readonly target: TranscriptBlockActionTarget;
}

interface ActiveTarget {
	readonly node: UiNode;
	/** 0-based index into `doc.codeBlocks(node)` when targeting a fenced code block; undefined for the whole block. */
	readonly codeIndex?: number;
}

function sameTarget(a: ActiveTarget | undefined, b: ActiveTarget | undefined): boolean {
	return a?.node === b?.node && a?.codeIndex === b?.codeIndex;
}

function jumpLabel(width: number, unread: number): string | undefined {
	const candidates =
		unread > 0
			? [
					{ minWidth: 38, text: ` ↓ Jump to bottom · +${unread} new ` },
					{ minWidth: 24, text: ` ↓ Bottom · +${unread} ` },
					{ minWidth: 10, text: ` ↓ +${unread} ` },
					{ minWidth: 5, text: " ↓ " },
				]
			: [
					{ minWidth: 28, text: " ↓ Jump to bottom " },
					{ minWidth: 16, text: " ↓ Bottom " },
					{ minWidth: 5, text: " ↓ " },
				];
	for (const candidate of candidates) {
		if (width >= candidate.minWidth && visibleWidth(candidate.text) <= width) return candidate.text;
	}
	return width >= 3 ? " ↓ " : undefined;
}

/** Composite a styled right-aligned pill onto `base` inside `width`, closing any cut ANSI/OSC 8 state. */
function overlayRight(base: string, width: number, pill: string, pillWidth: number): string {
	const left = width - pillWidth;
	if (left < 0) return base;
	const prefix = left === 0 ? { text: "", width: 0 } : sliceCells(base, 0, left, true);
	const closeLink = prefix.text.includes("\x1b]8;") ? "\x1b]8;;\x1b\\" : "";
	return `${prefix.text}${closeLink}\x1b[0m${" ".repeat(Math.max(0, left - prefix.width))}${pill}\x1b[0m`;
}

export class TranscriptPointer {
	readonly #wheel = new TranscriptWheel();
	#view?: PointerWindow;
	#origin?: Span;
	#focus?: Span;
	#unit: Unit = "cell";
	#active = false;
	#press?: Pointer;
	#lastClick?: { word: Span; time: number; count: number };
	#grab?: number;
	#thumbRow = 0;
	#preferredColumn: number | undefined;
	#edge?: Pointer;
	#timer?: Timer;
	#jumpRect?: PillRect;
	#hoverJump = false;
	#selectedTarget?: ActiveTarget;
	#hoveredTarget?: ActiveTarget;
	#hoverAction?: TranscriptBlockActionId;
	#actionRects: ActionRect[] = [];
	#actionBarRect?: PillRect;
	#actionTarget?: ActiveTarget;

	constructor(readonly host: PointerHost) {}

	update(view: PointerWindow, rows: string[], theme: Theme): void {
		const previous = this.#view;
		if (previous && previous.width !== view.width) this.reset();
		this.#view = view;
		if (!view.scrollbar) this.#grab = undefined;
		if (this.#edge && previous?.top !== view.top) this.#extend(this.#edge);
		const bounds = this.#bounds();
		if (bounds) {
			for (
				let row = Math.max(bounds.first, view.top);
				row <= Math.min(bounds.last, view.top + view.content - 1);
				row++
			) {
				const y = row - view.top;
				rows[y] = styleTranscriptCells(
					rows[y]!,
					row === bounds.first ? bounds.start : 0,
					row === bounds.last ? bounds.end : view.width,
					inverse,
				);
			}
		}
		this.#jumpRect = undefined;
		const dragging = this.#press !== undefined && this.#active;
		if (view.jumpButton && view.rows > 1 && !dragging) {
			const y = view.rows - 1;
			const label = jumpLabel(view.width, view.unread ?? 0);
			if (label && coveredCells(rows, y) === 0 && !isTranscriptImage(rows[y]!) && !holdsImage(rows[y]!)) {
				const pillWidth = visibleWidth(label);
				const docRow = view.top + y;
				const selectionCoversPill =
					bounds !== undefined &&
					docRow >= bounds.first &&
					docRow <= bounds.last &&
					(docRow < bounds.last ? view.width : bounds.end) > view.width - pillWidth;
				if (pillWidth <= view.width && !selectionCoversPill) {
					const styled = this.#hoverJump
						? theme.bg("selectedBg", inverse(theme.fg("accent", label)))
						: theme.bg("selectedBg", theme.fg("accent", label));
					rows[y] = overlayRight(rows[y]!, view.width, styled, pillWidth);
					this.#jumpRect = { row: y, start: view.width - pillWidth, end: view.width };
				}
			}
		}
		this.#paintBlockActions(view, rows, theme);
		if (!view.scrollbar) return;
		const { start, size } = thumb(view);
		const track = theme.fg("dim", "│");
		const handle = theme.fg(this.#grab === undefined ? "muted" : "accent", this.#grab === undefined ? "┃" : "█");
		for (let y = 0; y < view.rows; y++) {
			// Padding a continuation row would overwrite cells occupied by the scaled heading above.
			if (coveredCells(rows, y) > 0) continue;
			rows[y] = withImageGutter(rows[y]!, view.width, y >= start && y < start + size ? handle : track);
		}
	}

	#resolveActiveTarget(
		doc: TranscriptDocument,
		active: ActiveTarget | undefined,
	):
		| {
				readonly startDocRow: number;
				readonly endDocRow: number;
				readonly actionTarget: TranscriptBlockActionTarget;
		  }
		| undefined {
		if (!active) return undefined;
		const entry = doc.entry(active.node);
		if (!entry) return undefined;
		if (active.codeIndex !== undefined) {
			const cb = doc.codeBlocks?.(active.node)?.[active.codeIndex];
			if (!cb) return undefined;
			const base = entry.top + entry.lead;
			return {
				startDocRow: base + cb.startRow,
				endDocRow: base + cb.endRow,
				actionTarget: {
					kind: "code",
					code: cb.code,
					...(cb.language !== undefined ? { language: cb.language } : {}),
				},
			};
		}
		return {
			startDocRow: entry.top + entry.lead,
			endDocRow: entry.top + entry.size - 1,
			actionTarget: WHOLE_BLOCK_TARGET,
		};
	}

	#targetAt(view: PointerWindow, row: number): ActiveTarget | undefined {
		if (!this.host.blockActions || row < 0 || row >= view.content) return undefined;
		const docRow = view.top + row;
		const entry = view.doc.at(docRow);
		if (!entry) return undefined;
		const codeHit = view.doc.codeBlockAt(docRow);
		if (codeHit) {
			const codeTarget: TranscriptBlockActionTarget = {
				kind: "code",
				code: codeHit.block.code,
				...(codeHit.block.language !== undefined ? { language: codeHit.block.language } : {}),
			};
			if (this.host.blockActions(entry.node, codeTarget)?.length) {
				return { node: entry.node, codeIndex: codeHit.index };
			}
		}
		if (this.host.blockActions(entry.node, WHOLE_BLOCK_TARGET)?.length) {
			return { node: entry.node };
		}
		return undefined;
	}

	#clearActionRects(): void {
		this.#actionRects = [];
		this.#actionBarRect = undefined;
		this.#actionTarget = undefined;
	}

	#clearActions(selected?: ActiveTarget): void {
		this.#selectedTarget = selected;
		this.#hoveredTarget = undefined;
		this.#hoverAction = undefined;
		this.#clearActionRects();
	}

	#paintBlockActions(view: PointerWindow, rows: string[], theme: Theme): void {
		this.#clearActionRects();
		if (!this.host.blockActions || this.#active) return;
		if (this.#selectedTarget && !this.#resolveActiveTarget(view.doc, this.#selectedTarget)) {
			this.#selectedTarget = undefined;
		}
		if (this.#hoveredTarget && !this.#resolveActiveTarget(view.doc, this.#hoveredTarget)) {
			this.#hoveredTarget = undefined;
		}
		const active = this.#hoveredTarget ?? this.#selectedTarget;
		if (!active) return;
		const resolved = this.#resolveActiveTarget(view.doc, active);
		if (!resolved) return;
		const firstDocRow = Math.max(view.top, resolved.startDocRow);
		const lastDocRow = Math.min(view.top + view.content - 1, resolved.endDocRow);
		if (firstDocRow > lastDocRow) return;
		const y = firstDocRow - view.top;
		if (this.#jumpRect?.row === y || coveredCells(rows, y) > 0 || isTranscriptImage(rows[y]!) || holdsImage(rows[y]!))
			return;
		const actions = this.host.blockActions(active.node, resolved.actionTarget);
		if (!actions?.length) return;
		const segments = actions.map(action => {
			const raw = `[${action.label}]`;
			return { action, raw, width: visibleWidth(raw) };
		});
		const totalWidth = segments.reduce((sum, item) => sum + item.width, 0) + Math.max(0, segments.length - 1) + 2;
		if (totalWidth > view.width - 2) return;
		const left = view.width - totalWidth;
		let col = left + 1;
		const rendered: string[] = [];
		for (const item of segments) {
			const hovered = this.#hoverAction === item.action.id;
			rendered.push(hovered ? theme.fg("accent", item.raw) : theme.fg("muted", item.raw));
			this.#actionRects.push({
				row: y,
				start: col,
				end: col + item.width,
				node: active.node,
				id: item.action.id,
				target: resolved.actionTarget,
			});
			col += item.width + 1;
		}
		this.#actionBarRect = { row: y, start: left, end: view.width };
		this.#actionTarget = active;
		const bar = theme.bg("selectedBg", ` ${rendered.join(" ")} `);
		rows[y] = overlayRight(rows[y]!, view.width, bar, totalWidth);
	}

	reset(): void {
		this.#stopEdge();
		this.#wheel.reset();
		this.#origin = this.#focus = this.#press = this.#grab = this.#lastClick = undefined;
		this.#active = false;
		this.#preferredColumn = undefined;
		this.#clearActions();
		this.#hoverJump = false;
		this.#jumpRect = undefined;
	}

	/** Losing focus or mouse reporting cannot leave a drag waiting for a release that will never come. */
	blur(): boolean {
		const changed =
			(!!this.#press && this.#active) ||
			this.#grab !== undefined ||
			this.#hoverJump ||
			this.#hoverAction !== undefined ||
			this.#hoveredTarget !== undefined;
		if (this.#press || this.#grab !== undefined) this.reset();
		else {
			this.#hoverJump = false;
			this.#hoverAction = undefined;
			this.#hoveredTarget = undefined;
			if (!this.#selectedTarget || !sameTarget(this.#actionTarget, this.#selectedTarget)) {
				this.#clearActionRects();
			}
		}
		this.#lastClick = undefined;
		this.#wheel.reset();
		return changed;
	}

	#bounds(doc = this.#view?.doc): Bounds | undefined {
		if (!doc || !this.#origin || !this.#focus) return undefined;
		const a = resolve(doc, this.#origin);
		const b = resolve(doc, this.#focus);
		if (a === undefined || b === undefined) {
			this.reset();
			return undefined;
		}
		if (!this.#active) return undefined;
		const bounds =
			a < b || (a === b && this.#origin.start <= this.#focus.start)
				? { first: a, start: this.#origin.start, last: b, end: this.#focus.end }
				: { first: b, start: this.#focus.start, last: a, end: this.#origin.end };
		return bounds.first !== bounds.last || bounds.start < bounds.end ? bounds : undefined;
	}

	copy(): boolean {
		if (!this.#active || !this.host.copy || !this.host.available()) return false;
		const doc = this.host.document();
		const bounds = this.#bounds(doc);
		if (!bounds) return false;
		const lines: string[] = [];
		for (let row = bounds.first; row <= bounds.last; row++) {
			const raw = doc.line(row);
			if (row !== bounds.first && row !== bounds.last) {
				lines.push(plainTranscriptText(raw).trimEnd());
				continue;
			}
			const { text, cells } = transcriptLine(raw);
			const left =
				row === bounds.first ? (cells.find(cell => cell.col + cell.width > bounds.start)?.start ?? text.length) : 0;
			const right = row === bounds.last ? (cells.findLast(cell => cell.col < bounds.end)?.end ?? 0) : text.length;
			lines.push(text.slice(left, right).trimEnd());
		}
		const text = lines.join("\n");
		if (!text) return false;
		this.host.copy(text);
		return true;
	}

	/** Keyboard selection moves the active end, never the fixed anchor (even after crossing it). */
	adjust(motion: SelectionMotion): boolean {
		if (!this.host.available()) return false;
		const doc = this.host.document();
		if (motion === "clear") {
			const hadSelection = this.#active && Boolean(this.#bounds(doc));
			const hadPinned = this.clearPinnedBlock();
			if (!hadSelection && !hadPinned) return false;
			if (hadSelection) this.reset();
			return true;
		}
		if (!this.#active || !this.#bounds(doc)) return false;
		this.#stopEdge();
		this.#press = this.#lastClick = undefined;
		const view = this.#view!;
		const origin = this.#origin!;
		const focus = this.#focus!;
		const a = resolve(doc, origin)!;
		let row = resolve(doc, focus)!;
		const reversed = row < a || (row === a && focus.start < origin.start);
		const anchor = reversed ? origin.end : origin.start;
		let caret = reversed ? focus.start : focus.end;
		let line = transcriptLine(doc.line(row));
		const tail = line.cells.at(-1);
		const end = tail ? tail.col + tail.width : 0;
		if (motion === "up" || motion === "down") {
			this.#preferredColumn ??= caret;
			const next = Math.min(doc.rows - 1, Math.max(0, row + (motion === "up" ? -1 : 1)));
			if (next === row) return true;
			row = next;
			line = transcriptLine(doc.line(row));
			const last = line.cells.at(-1);
			const target = line.cells.find(cell => cell.col + cell.width > this.#preferredColumn!);
			caret = target?.col ?? (last ? last.col + last.width : 0);
		} else {
			this.#preferredColumn = undefined;
			if (motion === "line-start") caret = 0;
			else if (motion === "line-end") caret = end;
			else if (motion === "left") {
				if (caret > 0) caret = line.cells.findLast(cell => cell.col < caret)?.col ?? 0;
				else if (row > 0) {
					line = transcriptLine(doc.line(--row));
					const last = line.cells.at(-1);
					caret = last ? last.col + last.width : 0;
				}
			} else if (caret < end) {
				const next = line.cells.find(cell => cell.col + cell.width > caret)!;
				caret = next.col + next.width;
			} else if (row + 1 < doc.rows) {
				line = transcriptLine(doc.line(++row));
				caret = 0;
			}
		}
		this.#origin = { ...origin, start: anchor, end: anchor };
		const entry = doc.at(row)!;
		this.#focus = { node: entry.node, row: row - entry.top - entry.lead, text: line.text, start: caret, end: caret };
		this.#active = row !== a || anchor !== caret;
		if (row < view.top) this.host.scrollTo(row);
		else if (row >= view.top + view.content)
			this.host.scrollTo(Math.min(doc.rows - view.rows, Math.max(0, row - view.rows + 2)));
		return true;
	}

	#extend(pointer: Pointer): void {
		if (!this.#view || !this.#press) return;
		const target = spanAt(this.#view, pointer, this.#unit);
		if (!target) return;
		this.#focus = target;
		this.#active = this.#unit !== "cell" || !sameSpan(this.#origin!, target) || pointer.col !== this.#press.col;
	}

	#stopEdge(): void {
		clearInterval(this.#timer);
		this.#timer = this.#edge = undefined;
	}

	#autoScroll(pointer: Pointer): void {
		const view = this.#view!;
		if (!view.content || (pointer.row > 0 && pointer.row < view.content - 1)) {
			this.#stopEdge();
			return;
		}
		this.#edge = pointer;
		if (this.#timer) return;
		this.#timer = setInterval(() => {
			const current = this.#view;
			if (!this.host.available() || !current || !this.#edge) {
				this.blur();
				return;
			}
			const next = current.top + (this.#edge.row <= 0 ? -1 : 1);
			if (next < 0 || next > current.doc.rows - current.rows) this.#stopEdge();
			else this.host.scrollTo(next);
		}, 50);
		this.#timer.unref();
	}

	#scrollThumb(row: number): void {
		const { travel, max } = thumb(this.#view!);
		if (travel > 0) this.host.scrollTo(Math.round((Math.min(travel, Math.max(0, row - this.#grab!)) * max) / travel));
	}

	/** Continue the existing press before hit-testing the current pointer location. */
	capture(mouse: MouseEvent, row: number): boolean {
		if (!this.#view || (!this.#press && this.#grab === undefined)) return false;
		if (mouse.action === "press" && !mouse.button.startsWith("wheel-")) {
			this.reset(); // A new press without a release supersedes the previous gesture.
			return false;
		}
		if ((mouse.button !== "left" && mouse.button !== "none") || mouse.action === "press") return false;
		if (mouse.action === "move" && mouse.button === "none") {
			this.blur(); // All-motion report after a lost release.
			return false;
		}
		if (this.#grab !== undefined) {
			if (row !== this.#thumbRow) {
				this.#thumbRow = row;
				this.#scrollThumb(row);
			}
			if (mouse.action === "release") this.#grab = undefined;
			return true;
		}
		const pointer = { row, col: mouse.col };
		this.#extend(pointer);
		if (mouse.action === "release") {
			this.#stopEdge();
			const press = this.#press;
			this.#press = undefined;
			const wasActive = this.#active;
			if (wasActive) this.#clearActions();
			if (this.host.copyOnSelect()) this.copy();
			if (!wasActive && press && press.row === row && press.col === mouse.col && this.#lastClick?.count === 1) {
				this.#handleStationaryClick(row, mouse.col);
			}
		} else {
			if (this.#active) this.#clearActions();
			this.#lastClick = undefined;
			this.#autoScroll(pointer);
		}
		return true;
	}

	#handleStationaryClick(row: number, col: number): void {
		const view = this.#view;
		if (!view || row < 0 || row >= view.content || col < 0 || col >= view.width) return;
		const docRow = view.top + row;
		const entry = view.doc.at(docRow);
		if (!entry) return;
		if (this.host.blockActions) {
			const clicked = this.#targetAt(view, row);
			const next = clicked ? (sameTarget(this.#selectedTarget, clicked) ? undefined : clicked) : undefined;
			if (!sameTarget(next, this.#selectedTarget) || !sameTarget(next, this.#hoveredTarget)) {
				this.#clearActions(next);
			}
		}
	}

	/** Whether `(row, col)` sits over a floating transcript control (scrollbar, jump pill, indicator, or action bar). */
	overChrome(row: number, col: number): boolean {
		const view = this.#view;
		if (!view) return false;
		if (view.scrollbar && col === view.width && row >= 0 && row < view.rows) return true;
		if (this.#jumpRect && row === this.#jumpRect.row && col >= this.#jumpRect.start && col < this.#jumpRect.end)
			return true;
		if (
			!view.scrollbar &&
			view.rows > 1 &&
			view.top + view.rows < view.doc.rows &&
			row === view.rows - 1 &&
			col >= 0 &&
			col < view.width
		)
			return true;
		if (
			this.#actionBarRect &&
			row === this.#actionBarRect.row &&
			col >= this.#actionBarRect.start &&
			col < this.#actionBarRect.end
		)
			return true;
		return this.#actionRects.some(r => r.row === row && col >= r.start && col < r.end);
	}

	#handleChromePress(mouse: MouseEvent, row: number): boolean {
		const view = this.#view;
		if (!view || !this.overChrome(row, mouse.col)) return false;
		if (mouse.button !== "left" || mouse.mods.length > 0) return true;
		if (view.scrollbar && mouse.col === view.width && row >= 0 && row < view.rows) {
			this.reset();
			const { start, size } = thumb(view);
			const grabbed = row >= start && row < start + size;
			this.#grab = grabbed ? row - start : Math.floor(size / 2);
			this.#thumbRow = row;
			if (!grabbed) this.#scrollThumb(row);
			return true;
		}
		if (
			this.#jumpRect &&
			row === this.#jumpRect.row &&
			mouse.col >= this.#jumpRect.start &&
			mouse.col < this.#jumpRect.end
		) {
			this.reset();
			this.host.scrollTo(view.doc.rows - view.rows);
			return true;
		}
		// The indicator is an explicit jump to the live tail, not selectable transcript text.
		if (!view.scrollbar && view.rows > 1 && view.top + view.rows < view.doc.rows && row === view.rows - 1) {
			this.reset();
			this.host.scrollTo(view.doc.rows - view.rows);
			return true;
		}
		const actionHit = this.#actionRects.find(r => r.row === row && mouse.col >= r.start && mouse.col < r.end);
		if (actionHit) {
			this.reset();
			this.host.onBlockAction?.(actionHit.node, actionHit.id, actionHit.target);
		}
		return true;
	}

	/** Handle pointer events landing on floating transcript controls before underlying `main` hits. */
	interceptChrome(mouse: MouseEvent, row: number): boolean {
		if (!this.overChrome(row, mouse.col)) return false;
		if (mouse.action === "move" && mouse.button === "none") {
			this.hover(row, mouse.col);
			return true;
		}
		if (mouse.action !== "press") return true;
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			const direction = mouse.button === "wheel-up" ? -1 : 1;
			const lines = this.#wheel.lines(direction, this.host.now(), this.host.wheelLines());
			this.host.scroll(direction * lines * (mouse.mods.includes("alt") ? 5 : 1));
			return true;
		}
		return this.#handleChromePress(mouse, row);
	}

	/** Update hover highlights for floating jump-to-bottom and block action pills when motion reports arrive. */
	hover(row: number, col: number): boolean {
		const view = this.#view;
		if (!view) return false;
		const nextJump =
			this.#jumpRect !== undefined &&
			row === this.#jumpRect.row &&
			col >= this.#jumpRect.start &&
			col < this.#jumpRect.end;
		const overActionBar =
			this.#actionBarRect !== undefined &&
			row === this.#actionBarRect.row &&
			col >= this.#actionBarRect.start &&
			col < this.#actionBarRect.end;
		const actionHit = this.#actionRects.find(r => r.row === row && col >= r.start && col < r.end);
		const nextAction = actionHit?.id;
		let nextTarget: ActiveTarget | undefined;
		if (overActionBar) {
			nextTarget = this.#hoveredTarget ?? this.#actionTarget;
		} else if (
			this.host.blockActions &&
			!this.#active &&
			row >= 0 &&
			row < view.content &&
			col >= 0 &&
			col < view.width
		) {
			nextTarget = this.#targetAt(view, row);
		}
		if (
			nextJump === this.#hoverJump &&
			nextAction === this.#hoverAction &&
			sameTarget(nextTarget, this.#hoveredTarget)
		)
			return false;
		this.#hoverJump = nextJump;
		this.#hoverAction = nextAction;
		this.#hoveredTarget = nextTarget;
		return true;
	}

	/** Clear an explicitly pinned block selection (used by Escape so pure hover never consumes the key). */
	clearPinnedBlock(): boolean {
		if (!this.#selectedTarget) return false;
		this.#clearActions();
		this.#lastClick = undefined;
		return true;
	}

	/** Clear any pinned block selection or hover state (for example when clicking outside the transcript). */
	clearBlockSelection(): boolean {
		const hadRects = this.#actionRects.length > 0 || this.#actionBarRect !== undefined;
		if (!this.#selectedTarget && !this.#hoveredTarget && !this.#hoverJump && !this.#hoverAction && !hadRects)
			return false;
		this.#clearActions();
		this.#hoverJump = false;
		this.#lastClick = undefined;
		return true;
	}

	/** A report not consumed by a widget or layer. Handles wheel, floating actions, links, and selection drags. */
	input(mouse: MouseEvent, row: number): void {
		const view = this.#view;
		if (!view) return;
		if (mouse.action === "move" && mouse.button === "none") {
			this.hover(row, mouse.col);
			return;
		}
		if (mouse.action !== "press") return;
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			const direction = mouse.button === "wheel-up" ? -1 : 1;
			const lines = this.#wheel.lines(direction, this.host.now(), this.host.wheelLines());
			this.host.scroll(direction * lines * (mouse.mods.includes("alt") ? 5 : 1));
			return;
		}
		if (this.#handleChromePress(mouse, row)) return;
		if (
			mouse.button === "left" &&
			(mouse.mods.includes("ctrl") || mouse.mods.includes("alt")) &&
			!mouse.mods.includes("shift")
		) {
			if (this.host.openLink && row >= 0 && row < view.content && mouse.col >= 0 && mouse.col < view.width) {
				const docRow = view.top + row;
				const entry = view.doc.at(docRow);
				if (entry) {
					const link = extractTranscriptLink(view.doc.line(docRow), mouse.col);
					if (link) {
						this.host.openLink({ ...link, node: entry.node, row: docRow });
					}
				}
			}
			return;
		}
		if (mouse.button !== "left" || mouse.mods.length) return;
		if (row < 0 || row >= view.content || mouse.col < 0 || mouse.col >= view.width) {
			this.reset();
			return;
		}
		this.#preferredColumn = undefined;
		const pointer = { row, col: mouse.col };
		const word = spanAt(view, pointer, "word");
		if (!word) return;
		const previous = this.#lastClick;
		const time = this.host.now();
		const count =
			previous && time - previous.time <= 500 && sameSpan(previous.word, word) ? (previous.count % 3) + 1 : 1;
		this.#lastClick = { word, time, count };
		this.#unit = count === 2 ? "word" : count === 3 ? "row" : "cell";
		this.#origin = this.#focus = this.#unit === "word" ? word : spanAt(view, pointer, this.#unit);
		this.#press = pointer;
		this.#active = count > 1;
		if (count > 1) this.#clearActions();
	}
}
