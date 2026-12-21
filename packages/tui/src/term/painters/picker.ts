/**
 * `picker`: a data-first sheet (models, sessions, accounts, …).
 *
 * The default look is a rounded sheet: the title in the top border, an
 * optional search row, the list (pointer `❯` on the selected row, a detail
 * column, a scrollbar when it overflows), the selected item's preview (the
 * picker's children), notes, and a key-hint row built from `actions`.
 * Terminal-only look facts come through the `term` prop ({@link PickerTerm}):
 * the frame title, per-item row text, the hint copy, notes under the list.
 *
 * Screen looks register role painters (`defineRolePainter("picker", role, …)`)
 * and compose the pieces exported here: entries/navigation order
 * ({@link pickerEntries}, {@link pickerNavIds}), the scroll window
 * ({@link scrollWindow}, {@link scrollbar}), frame rows ({@link boxTop},
 * {@link boxRow}, {@link boxRule}, {@link boxBottom}), list rows
 * ({@link selectRow}, {@link inlineRow}), the search row ({@link queryRow})
 * and the hint bar ({@link actionHintFor}, {@link keyCapsFor}). The `picker`
 * widget (`../widgets/picker`) navigates through {@link pickerNavIds} and
 * {@link pickerPage}, so it works whichever painter draws the node.
 */
import type {
	TspPickerAction,
	TspPickerGroup,
	TspPickerItem,
	TspPickerProps,
	TspSpan,
	TspText,
} from "@oh-my-pi/pi-wire";
import { flattenLine } from "@oh-my-pi/pi-utils";
import type { UiNode } from "../../node";
import type { Theme } from "../../theme/contract";
import { formatKeyCaps, keyHintPlatform, keyStyleOf } from "../../theme/keys";
import { padTo, spaces, truncate, visibleWidth, wrap } from "../../text/width";
import {
	type Block,
	definePainter,
	EMPTY_BLOCK,
	type Hit,
	type PaintContext,
	type PaintedPickerScrollbar,
	type Painter,
} from "../paint";
import { nodeState } from "../widgets";
import { stack, styledText } from "./layout";

// ─── Term facts ─────────────────────────────────────────────────────────────

/** How a list row lays out its item when `term.rows` does not give its text. */
export type PickerRowLayout = "column" | "inline";

/** Terminal-only look facts of a picker (the `term` prop; a type alias so it fits the prop's record type). */
export type PickerTerm = {
	/**
	 * A screen look registered with {@link definePickerLook} that draws the
	 * picker instead of the default sheet. (A `role` would do the same, but a
	 * picker's role is also sent natively, where hosts use it for themselves.)
	 */
	readonly look?: string;
	/** Frame title (default: the `title` prop). `null`: no title in the border. */
	readonly title?: string | null;
	/** Rows above the list, inside the frame (a subtitle, a search hint). */
	readonly head?: readonly TspText[];
	/** Show the search row (`> query`) when `query` is a string. Default true. */
	readonly search?: boolean;
	/** Per item id: the row text drawn after the pointer (spans keep their styles; unstyled text takes the selection color). */
	readonly rows?: Readonly<Record<string, TspText>>;
	/** Per item id: the label and detail a `"column"` row draws instead of the item's. */
	readonly labels?: Readonly<Record<string, { readonly label: string; readonly detail?: string }>>;
	/** Label/detail layout of rows without `rows` text. Default `"column"`. */
	readonly layout?: PickerRowLayout;
	/** Width of the label column in `"column"` layout. Default 32. */
	readonly labelWidth?: number;
	/** Visible list rows before the list scrolls; also the widget's page size. Default 10. */
	readonly maxRows?: number;
	/** Up from the first row goes to the last (and down from the last to the first). Default true. */
	readonly wrap?: boolean;
	/** Text when the list is empty (default: `empty`, else "No items"; a string is indented under the labels, spans are drawn as given). */
	readonly empty?: TspText;
	/** The key-hint row under the list (a string is muted); `null` hides it. Default: built from `actions`. */
	readonly hint?: TspText | null;
	/** Wrap the hint instead of cutting it. */
	readonly hintWrap?: boolean;
	/** Paragraphs under the hint, wrapped; `""` is a blank row. */
	readonly notes?: readonly TspText[];
	/** Extra key ids that navigate the list when consumed by `onKey` (e.g. `["left", "right"]` for paging). */
	readonly navKeys?: readonly string[];
};

/** The picker's `term` facts (empty when absent). */
export function pickerTerm(node: UiNode): PickerTerm {
	return ((node.props() as { term?: PickerTerm }).term ?? {}) as PickerTerm;
}

// ─── Entries and navigation ─────────────────────────────────────────────────

/** The catalogue after `itemsAdd`/`itemsDel` patches, by id. */
export function pickerItems(props: TspPickerProps): Map<string, TspPickerItem> {
	const items = new Map<string, TspPickerItem>();
	for (const item of props.items ?? []) items.set(item.id, item);
	for (const item of props.itemsAdd ?? []) items.set(item.id, item);
	for (const id of props.itemsDel ?? []) items.delete(id);
	return items;
}

/** One drawn list entry: an item or a group header. */
export type PickerEntry =
	| { readonly kind: "item"; readonly item: TspPickerItem }
	| { readonly kind: "group"; readonly group: TspPickerGroup };

/** What the list shows, in order: `order` (items and group headers) or the catalogue order. */
export function pickerEntries(props: TspPickerProps): PickerEntry[] {
	const items = pickerItems(props);
	if (!props.order) return [...items.values()].map(item => ({ kind: "item", item }));
	const out: PickerEntry[] = [];
	for (const entry of props.order) {
		if (typeof entry === "string") {
			const item = items.get(entry);
			if (item) out.push({ kind: "item", item });
		} else out.push({ kind: "group", group: entry });
	}
	return out;
}

/** Item ids the keyboard moves through, in list order (disabled items included unless `skipDisabled`). */
export function pickerNavIds(props: TspPickerProps, options?: { skipDisabled?: boolean }): string[] {
	const ids: string[] = [];
	for (const entry of pickerEntries(props)) {
		if (entry.kind !== "item") continue;
		if (options?.skipDisabled && entry.item.disabled) continue;
		ids.push(entry.item.id);
	}
	return ids;
}

/** Default visible list rows. */
export const PICKER_MAX_ROWS = 10;

/** The list's page size (visible rows) of a picker node. */
export function pickerPage(node: UiNode): number {
	return Math.max(1, pickerTerm(node).maxRows ?? PICKER_MAX_ROWS);
}

/** The item id under the pointer (set by the widget on pointer motion). */
export const PICKER_HOVER = "hover";

/** Sentinel hit item identifying a picker's scrollbar column. */
export const PICKER_SCROLLBAR_HIT = "\u0000scrollbar";

/** Picker state: a pointer-driven scroll window pin (cleared when selection, list count, query, or context changes). */
export const PICKER_SCROLL = "scroll";

/** Picker state: bumped whenever a manual scroll pin retires so cached size slots invalidate. */
const PICKER_SCROLL_REV = "scroll.rev";

/** Pinned viewport start from scrollbar interaction (or a click-anchor keeping the clicked row in place). */
export interface PickerScrollPin {
	readonly start: number;
	readonly selected: string | null | undefined;
	readonly count: number;
	readonly query?: string | null;
	readonly context?: string;
	/**
	 * When true, this entry anchors the viewport after a row click so the newly selected row stays
	 * under the pointer without recentering, while wheel/key input stays in selection-following mode.
	 */
	readonly following?: boolean;
}

/** Scrollbar geometry of a painted overflowing picker list. */
export type PickerScrollbarMeta = Omit<PaintedPickerScrollbar, "kind">;

/** Read the painted scrollbar geometry carried on `hit`, if any. */
export function pickerScrollbarOf(hit: Hit | undefined): PickerScrollbarMeta | undefined {
	return hit?.scrollbar?.kind === "picker" ? hit.scrollbar : undefined;
}

/** Attach immutable scrollbar metadata to every hit of `node` in `hits` (no-op when `meta` is undefined). */
export function withPickerScrollbar(node: UiNode, hits: readonly Hit[], meta: PickerScrollbarMeta | undefined): Hit[] {
	if (!meta) return [...hits];
	const scrollbar = Object.freeze<PaintedPickerScrollbar>({ ...meta, kind: "picker" });
	return hits.map(hit => (hit.node === node ? { ...hit, scrollbar } : hit));
}

const expiredPickerPins = new WeakSet<PickerScrollPin>();

function pickerPinMatches(
	pin: PickerScrollPin,
	selected: string | null | undefined,
	count: number,
	query: string | null | undefined,
	context: string | undefined,
): boolean {
	return (
		pin.selected === selected &&
		pin.count === count &&
		(pin.query ?? null) === (query ?? null) &&
		pin.context === context
	);
}

/**
 * Pure read-only check for whether `pin` currently matches `selected`, `count`, `query`, and `context`
 * without retiring it or subscribing to retirement revisions (used by variable-height layouts that learn
 * whether they still overflow only after laying out rows).
 */
export function peekPickerScrollPin(
	pin: PickerScrollPin | null,
	selected: string | null | undefined,
	count: number,
	query?: string | null,
	context?: string,
): number | undefined {
	if (pin === null || expiredPickerPins.has(pin)) return undefined;
	return pickerPinMatches(pin, selected, count, query, context) ? pin.start : undefined;
}

/**
 * Resolve a manual scrollbar pin against the current selection, item count, query, and context.
 * Once a pin mismatches or `valid` is false, it is permanently retired and the node's retirement
 * counter increments so cached blocks at other terminal sizes invalidate immediately.
 */
export function resolvePickerScrollPin(
	node: UiNode,
	pin: PickerScrollPin | null,
	selected: string | null | undefined,
	count: number,
	valid = true,
	query?: string | null,
	context?: string,
): number | undefined {
	if (pin === null || expiredPickerPins.has(pin)) return undefined;
	const rev = nodeState<number>(node, PICKER_SCROLL_REV, () => 0);
	if (!valid || !pickerPinMatches(pin, selected, count, query, context)) {
		expiredPickerPins.add(pin);
		rev.set(rev.peek() + 1);
		return undefined;
	}
	rev();
	return pin.start;
}

/** Clear any manual scrollbar pin on `node` so the window follows selection again. */
export function clearPickerScroll(node: UiNode): void {
	const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null);
	if (pin.peek() !== null) pin.set(null);
}

/**
 * Visible slice `[start, end)` of `total` entries, honoring a manual scrollbar pin while `selectedId`,
 * `total`, `query`, `context`, and `valid` match it, and falling back to {@link scrollWindow} otherwise.
 */
export function pickerScrollWindow(
	node: UiNode,
	total: number,
	selectedIndex: number,
	visible: number,
	selectedId: string | null | undefined,
	from?: number,
	valid = true,
	context?: string,
): { start: number; end: number; pinned: boolean } {
	const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null)();
	const query = (node.props() as TspPickerProps).query;
	const pinnedStart = resolvePickerScrollPin(node, pin, selectedId, total, valid && total > visible, query, context);
	if (total <= visible) return { start: 0, end: total, pinned: false };
	if (pinnedStart !== undefined) {
		if (pin?.following === true && selectedIndex >= 0) {
			return { ...scrollWindow(total, selectedIndex, visible, pinnedStart), pinned: false };
		}
		const start = Math.max(0, Math.min(pinnedStart, total - visible));
		return { start, end: start + visible, pinned: pin?.following !== true };
	}
	return { ...scrollWindow(total, selectedIndex, visible, from), pinned: false };
}

// ─── Scrolling ──────────────────────────────────────────────────────────────

/** Computed scrollbar thumb geometry for a track of `height` cells. */
export interface ScrollbarGeometry {
	readonly height: number;
	readonly thumb: number;
	readonly travel: number;
	readonly top: number;
	readonly maxStart: number;
}

/** Compute the thumb size, travel range, and top cell of a scrollbar. */
export function scrollbarGeometry(total: number, start: number, visible: number, height = visible): ScrollbarGeometry {
	const maxStart = Math.max(0, total - visible);
	const thumb = Math.max(1, Math.min(height, Math.floor((height * visible) / Math.max(1, total))));
	const travel = Math.max(0, height - thumb);
	const clamped = Math.max(0, Math.min(start, maxStart));
	const top = travel === 0 || maxStart === 0 ? 0 : Math.min(travel, Math.round((clamped * travel) / maxStart));
	return { height, thumb, travel, top, maxStart };
}

/** Map a track-relative pointer row and thumb grab offset to a clamped scroll start offset. */
export function scrollbarOffsetForRow(geom: ScrollbarGeometry, row: number, grab: number): number {
	if (geom.travel <= 0 || geom.maxStart <= 0) return 0;
	const thumbTop = Math.max(0, Math.min(geom.travel, row - grab));
	return Math.round((thumbTop / geom.travel) * geom.maxStart);
}

/** Active scrollbar drag state tracking the press row so stationary thumb clicks do not jump. */
export interface ScrollbarDrag {
	readonly grab: number;
	readonly pressRow: number;
	moved: boolean;
}

/**
 * Compute the next scroll offset for a scrollbar drag/release at track-relative `row`, or
 * `undefined` when the pointer has not yet moved off the row where the drag started.
 */
export function scrollbarDragOffset(geom: ScrollbarGeometry, drag: ScrollbarDrag, row: number): number | undefined {
	if (!drag.moved && row === drag.pressRow) return undefined;
	drag.moved = true;
	return scrollbarOffsetForRow(geom, row, drag.grab);
}

/**
 * Start a scrollbar pointer gesture at track-relative `row`: pressing the thumb grabs it in place;
 * pressing the track outside the thumb centers the thumb on `row` and jumps immediately.
 */
export function beginScrollbarDrag(
	geom: ScrollbarGeometry,
	row: number,
): { readonly grab: number; readonly jump: number | undefined } {
	if (row >= geom.top && row < geom.top + geom.thumb) {
		return { grab: row - geom.top, jump: undefined };
	}
	const grab = Math.floor(geom.thumb / 2);
	return { grab, jump: scrollbarOffsetForRow(geom, row, grab) };
}

/**
 * The visible slice `[start, end)` of `total` rows showing `index`. Without
 * `from` (a list opening) the window centres `index`; with the first row of
 * the window drawn last it scrolls at the edge: the window stays put while
 * `index` is inside it and moves just far enough to reach it otherwise.
 */
export function scrollWindow(
	total: number,
	index: number,
	visible: number,
	from?: number,
): { start: number; end: number } {
	if (total <= visible) return { start: 0, end: total };
	const at = Math.max(0, Math.min(index, total - 1));
	const last = total - visible;
	let start: number;
	if (from === undefined) start = at - Math.floor(visible / 2);
	else {
		start = from;
		if (at < start) start = at;
		else if (at >= start + visible) start = at - visible + 1;
	}
	start = Math.max(0, Math.min(start, last));
	return { start, end: start + visible };
}

/** Picker state: the list window drawn last (its first row) and the list key it was drawn for. */
export const PICKER_WINDOW = "window";

/**
 * A scrollbar of `height` cells for `visible` of `total` rows starting at
 * `start`: one glyph per row (thumb in `accent`, track in `muted`).
 */
export function scrollbar(theme: Theme, total: number, start: number, visible: number, height = visible): string[] {
	const { thumb, top } = scrollbarGeometry(total, start, visible, height);
	const out: string[] = [];
	for (let i = 0; i < height; i++)
		out.push(i >= top && i < top + thumb ? theme.style("accent", "█") : theme.style("muted", "│"));
	return out;
}

// ─── Frame ──────────────────────────────────────────────────────────────────

/** Top border `╭─ title ──╮` (title bold accent, cut to fit). */
export function boxTop(theme: Theme, width: number, title?: string | null): string {
	const b = theme.symbols.box;
	if (width < 2) return theme.style("border", b.topLeft.repeat(Math.max(0, width)));
	if (!title) return theme.style("border", `${b.topLeft}${b.horizontal.repeat(width - 2)}${b.topRight}`);
	const room = Math.max(0, width - 4);
	const label = truncate(` ${title} `, room, theme.symbols.ellipsis);
	const fill = Math.max(0, width - 3 - visibleWidth(label));
	return `${theme.style("border", `${b.topLeft}${b.horizontal}`)}${theme.style("strong accent", label)}${theme.style("border", `${b.horizontal.repeat(fill)}${b.topRight}`)}`;
}

/** A frame row: `│ content │`, content padded (or cut) to `width - 4`. */
export function boxRow(theme: Theme, width: number, content: string): string {
	const v = theme.style("border", theme.symbols.box.vertical);
	return `${v} ${padTo(content, Math.max(0, width - 4))} ${v}`;
}

/** A divider across the frame: `├──┤`. */
export function boxRule(theme: Theme, width: number): string {
	const b = theme.symbols.box;
	return theme.style("border", `${b.teeRight}${b.horizontal.repeat(Math.max(0, width - 2))}${b.teeLeft}`);
}

/** Bottom border `╰──╯`. */
export function boxBottom(theme: Theme, width: number): string {
	const b = theme.symbols.box;
	return theme.style("border", `${b.bottomLeft}${b.horizontal.repeat(Math.max(0, width - 2))}${b.bottomRight}`);
}

// ─── Rows ───────────────────────────────────────────────────────────────────

/** Plain text of a TSP text value. */
export function plainText(content: TspText | undefined): string {
	if (content === undefined) return "";
	if (typeof content === "string") return content;
	let out = "";
	for (const span of content as readonly TspSpan[]) out += span.t;
	return out;
}

/** Spans of `content` with unstyled spans given `style` (the selection color). */
export function styledSelected(theme: Theme, content: TspText | undefined, style: string | undefined): string {
	if (content === undefined) return "";
	if (typeof content === "string") return style ? theme.style(style, content) : content;
	let out = "";
	for (const span of content as readonly TspSpan[]) {
		const tokens = span.s ?? style;
		out += tokens ? theme.style(tokens, span.t) : span.t;
	}
	return out;
}

/** The pointer cell of a row: `❯ ` on the selected row, two spaces otherwise. */
export function pointer(theme: Theme, selected: boolean): string {
	return selected ? `${theme.symbols.symbol("nav.cursor")} ` : "  ";
}

/**
 * A `column` list row: pointer, the label in a column of `labelWidth`, the
 * detail after it (shown when the row is wider than 40 and leaves the detail
 * more than 10 cells). The selected row is all `accent`; other details `muted`.
 */
export function selectRow(
	theme: Theme,
	options: { label: string; detail?: string; selected: boolean; width: number; labelWidth?: number },
): string {
	const { width, selected } = options;
	const lead = pointer(theme, selected);
	const leadWidth = visibleWidth(lead);
	const detail = options.detail ? flattenLine(options.detail) : "";
	const label = flattenLine(options.label);
	if (detail && width > 40) {
		const column = Math.max(1, Math.min(options.labelWidth ?? 32, width - leadWidth - 4));
		const shown = truncate(label, Math.max(1, column - 2), "");
		const gap = spaces(Math.max(1, column - visibleWidth(shown)));
		const room = width - leadWidth - visibleWidth(shown) - gap.length - 2;
		if (room > 10) {
			const cut = truncate(detail, room, "");
			if (selected) return theme.style("accent", `${lead}${shown}${gap}${cut}`);
			return `${lead}${shown}${theme.style("muted", `${gap}${cut}`)}`;
		}
	}
	const shown = truncate(label, Math.max(1, width - leadWidth - 2), "");
	return selected ? theme.style("accent", `${lead}${shown}`) : `${lead}${shown}`;
}

/**
 * An `inline` list row: pointer then `text` (spans keep their styles; on the
 * selected row unstyled text and the pointer are `accent`), cut with an
 * ellipsis at `width`.
 */
export function inlineRow(theme: Theme, options: { text: TspText; selected: boolean; width: number }): string {
	const lead = options.selected ? theme.style("accent", pointer(theme, true)) : pointer(theme, false);
	const body = styledSelected(theme, options.text, options.selected ? "accent" : undefined);
	return truncate(`${lead}${body}`, options.width, theme.symbols.ellipsis);
}

/** The search row: `> query` (placeholder muted when empty). */
export function queryRow(theme: Theme, query: string, width: number, placeholder?: string): string {
	const text = query.length > 0 ? query : placeholder ? theme.style("muted", placeholder) : "";
	return truncate(`> ${text}`, width, theme.symbols.ellipsis);
}

// ─── Hints ──────────────────────────────────────────────────────────────────

/** Draw keycaps in the theme's glyphs, preserving chords and alternative keys. */
export function keyCapsFor(theme: Theme, keys: readonly string[]): string {
	return formatKeyCaps(keys, keyStyleOf(theme.symbols, keyHintPlatform()));
}

/** Draw enabled picker action hints with keycaps in the theme's glyphs. */
export function actionHintFor(theme: Theme, actions: readonly TspPickerAction[] | undefined): string {
	const parts: string[] = [];
	for (const action of actions ?? []) {
		if (!action.keys || action.keys.length === 0 || action.disabled) continue;
		const keycaps = keyCapsFor(theme, action.keys);
		const label = action.label.toLowerCase();
		parts.push(keycaps === "" ? label : `${keycaps} ${label}`);
	}
	return parts.join(" · ");
}

// ─── The default sheet ──────────────────────────────────────────────────────

/** The list rows of the default sheet, with hits. */
export function paintPickerList(
	node: UiNode,
	theme: Theme,
	width: number,
): { rows: string[]; hits: Hit[]; scrollbar?: PickerScrollbarMeta } {
	const props = node.props() as TspPickerProps;
	const term = pickerTerm(node);
	const entries = pickerEntries(props);
	const rows: string[] = [];
	const hits: Hit[] = [];
	if (entries.length === 0) {
		const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null)();
		resolvePickerScrollPin(node, pin, props.selected, 0, false, props.query);
		const empty = term.empty ?? props.empty ?? (props.state === "loading" ? "Loading…" : "No items");
		// Plain empty copy sits under the labels; spans are drawn as given.
		const text = typeof empty === "string" ? theme.style("muted", `  ${empty}`) : styledText(theme, empty);
		rows.push(truncate(text, width, theme.symbols.ellipsis));
		return { rows, hits };
	}
	const visible = pickerPage(node);
	const selectedIndex = entries.findIndex(entry => entry.kind === "item" && entry.item.id === props.selected);
	const { start, end, pinned } = pickerScrollWindow(
		node,
		entries.length,
		selectedIndex,
		visible,
		props.selected,
		undefined,
		width >= 1,
	);
	const overflow = entries.length > visible && width >= 1;
	const rowWidth = Math.max(0, overflow ? width - 1 : width);
	const bar = overflow ? scrollbar(theme, entries.length, start, visible, end - start) : undefined;
	const hover = nodeState<string | null>(node, PICKER_HOVER, () => null)();
	const current = new Set(props.current ?? []);
	for (let i = start; i < end; i++) {
		const entry = entries[i]!;
		let row: string;
		if (entry.kind === "group") {
			row = truncate(theme.style("muted", plainText(entry.group.label)), rowWidth, theme.symbols.ellipsis);
		} else {
			const item = entry.item;
			const selected = item.id === props.selected;
			const text = term.rows?.[item.id];
			if (text !== undefined) row = inlineRow(theme, { text, selected, width: rowWidth });
			else if (term.layout === "inline") {
				const label = plainText(item.label);
				const parts: TspSpan[] = [{ t: flattenLine(label), ...(item.disabled ? { s: "dim" } : {}) }];
				if (current.has(item.id)) parts.push({ t: " (current)", s: "muted" });
				if (item.detail) parts.push({ t: `  ${flattenLine(plainText(item.detail))}`, s: "dim" });
				row = inlineRow(theme, { text: parts, selected, width: rowWidth });
			} else {
				const own = term.labels?.[item.id];
				row = selectRow(theme, {
					label: own ? own.label : plainText(item.label),
					detail: own ? own.detail : plainText(item.detail),
					selected,
					width: rowWidth,
					labelWidth: term.labelWidth,
				});
			}
			if (hover === item.id && !selected) row = theme.bg("selectedBg", padTo(row, rowWidth));
			if (rowWidth > 0) hits.push({ row: rows.length, col: 0, width: rowWidth, height: 1, node, item: item.id });
		}
		rows.push(bar ? `${padTo(row, rowWidth)}${bar[i - start]}` : row);
	}
	if (overflow) {
		hits.push({ row: 0, col: rowWidth, width: 1, height: end - start, node, item: PICKER_SCROLLBAR_HIT });
		const meta: PickerScrollbarMeta = {
			total: entries.length,
			start,
			visible,
			height: end - start,
			selected: props.selected,
			query: props.query,
			pinned,
		};
		return { rows, hits: withPickerScrollbar(node, hits, meta), scrollbar: meta };
	}
	return { rows, hits };
}

/** The hint and note rows under the list. */
export function paintPickerFooter(node: UiNode, theme: Theme, width: number): string[] {
	const props = node.props() as TspPickerProps;
	const term = pickerTerm(node);
	const rows: string[] = [];
	const hint = term.hint === undefined ? actionHintFor(theme, props.actions) : term.hint;
	if (hint !== null && plainText(hint).length > 0) {
		// A plain hint is muted; spans carry their own styles (a warning in its place).
		const text = typeof hint === "string" ? theme.style("muted", hint) : styledText(theme, hint);
		if (term.hintWrap) rows.push(...wrap(text, width));
		else rows.push(truncate(text, width, theme.symbols.ellipsis));
	}
	for (const note of term.notes ?? []) {
		const text = styledText(theme, note);
		if (text.length === 0) rows.push("");
		else rows.push(...wrap(text, width));
	}
	return rows;
}

/**
 * The whole sheet as a hit without an item, listed before the row hits (the
 * backend tries later hits first): pointer motion off the rows reaches the
 * widget, which clears the hover.
 */
export function sheetHit(node: UiNode, width: number, height: number): Hit {
	return { row: 0, col: 0, width, height, node };
}

/** `body` framed in a box under `title`, with the {@link sheetHit} before `hits`: the sheet block of the default sheet and of looks that draw their own body. */
export function boxedSheet(
	node: UiNode,
	theme: Theme,
	width: number,
	title: string | null | undefined,
	body: readonly string[],
	hits: readonly Hit[],
	scrollbarMeta?: PickerScrollbarMeta,
): Block {
	const rows = [boxTop(theme, width, title), ...body.map(row => boxRow(theme, width, row)), boxBottom(theme, width)];
	return { rows, hits: withPickerScrollbar(node, [sheetHit(node, width, rows.length), ...hits], scrollbarMeta) };
}

/** The default sheet: frame, head rows, search, list, preview, hint and notes. */
export function paintPickerSheet(node: UiNode, cx: PaintContext): Block {
	const width = cx.width;
	const props = node.props() as TspPickerProps;
	if (width < 4) {
		const pin = nodeState<PickerScrollPin | null>(node, PICKER_SCROLL, () => null)();
		resolvePickerScrollPin(node, pin, props.selected, 0, false, props.query);
		return EMPTY_BLOCK;
	}
	const theme = cx.theme;
	const term = pickerTerm(node);
	const inner = width - 4;
	const body: string[] = [];
	const hits: Hit[] = [];
	for (const head of term.head ?? []) body.push(...wrap(styledText(theme, head), inner));
	if (typeof props.query === "string" && term.search !== false) {
		body.push(queryRow(theme, props.query, inner, props.placeholder));
	}
	const list = paintPickerList(node, theme, inner);
	for (const hit of list.hits) hits.push({ ...hit, row: hit.row + body.length + 1, col: hit.col + 2 });
	body.push(...list.rows);
	const children = node.children();
	if (children.length > 0) {
		const preview = stack(
			children.map(child => cx.paint(child, inner)),
			0,
		);
		if (preview.rows.length > 0) body.push("", ...preview.rows);
	}
	body.push(...paintPickerFooter(node, theme, inner));
	const title = term.title === undefined ? props.title : term.title;
	return boxedSheet(node, theme, width, title, body, hits, list.scrollbar);
}

const looks = new Map<string, Painter>();

/** Register a screen look for pickers whose `term.look` is `look`. */
export function definePickerLook(look: string, painter: Painter): void {
	looks.set(look, painter);
}

definePainter("picker", (node, cx) => {
	const look = pickerTerm(node).look;
	const painter = look ? looks.get(look) : undefined;
	return painter ? painter(node, cx) : paintPickerSheet(node, cx);
});
