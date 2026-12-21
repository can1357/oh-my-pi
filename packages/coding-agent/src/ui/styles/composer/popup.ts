/**
 * The composer's completion popup in the terminal (`overlay` with role
 * `omp.autocomplete` → `col omp.select` → `list` of `item`s), drawn under
 * the field as a select list:
 *
 * - the selected row in the accent, the others indented; when any item has a
 *   type glyph, every label starts after the widest glyph and a space;
 * - wider than 40 cells, a description column (muted) after a primary
 *   column sized to the widest label (`term.columns` bounds it), wrapped to
 *   `term.descriptionRows` rows when set, else cut to one;
 * - at most `max.lines` rows, a window over the items' rows centred on the
 *   selection (whole items from the top, the selected one always painted),
 *   with a scrollbar in the last column while rows are hidden (accent thumb,
 *   muted track).
 */
import type {
	TspPickerGroup,
	TspPickerItem,
	TspPickerLevel,
	TspPickerProps,
	TspPickerScope,
	TspSpan,
	TspText,
} from "@oh-my-pi/pi-wire";
import { mentionScopeStyle } from "../../../autocomplete/mentions/scopes";
import { mentionStyle } from "../../../autocomplete/mentions/style";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, keypathOf, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import {
	type Block,
	defineRolePainter,
	EMPTY_BLOCK,
	type Hit,
	type PaintContext,
	type PaintedRowsScrollbar,
	type PaintedVariableScrollbar,
} from "@oh-my-pi/pi-tui/term/paint";
import {
	beginScrollbarDrag,
	PICKER_SCROLLBAR_HIT,
	type ScrollbarDrag,
	scrollbarDragOffset,
	scrollbarGeometry,
} from "@oh-my-pi/pi-tui/term/painters/picker";
import { defineRoleWidget, nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";

/** Terminal-only layout facts of the popup (its `term` prop). */
export type PopupTerm = {
	/** Bounds of the primary column's width. */
	readonly columns?: readonly [min: number, max: number];
	/** Wrap descriptions to this many rows (one cut row otherwise). */
	readonly descriptionRows?: number;
};

/** Kept apart from the native label, which may already include the fallback glyph. */
export type PopupItemTerm = { readonly glyph?: string; readonly label: string; readonly detail: string };

const PRIMARY_GAP = 2;
const MIN_DESCRIPTION = 10;
const DEFAULT_COLUMN = 32;

const AUTOCOMPLETE_SCROLL = "autocomplete.scroll";
const AUTOCOMPLETE_SCROLL_REV = "autocomplete.scroll.rev";
const MENTION_SCROLL = "mention.scroll";
const MENTION_SCROLL_REV = "mention.scroll.rev";
const SCOPE_HIT_PREFIX = "\u0000scope:";
const LEVEL_HIT_PREFIX = "\u0000level:";

interface AutocompleteScrollPin {
	readonly first: number;
	readonly selected: string | undefined;
	readonly signature: string;
}

interface MentionScrollPin {
	readonly start: number;
	readonly selectedId: string | undefined;
	readonly signature: string;
}

type AutocompleteScrollbarMeta = Omit<PaintedVariableScrollbar, "kind">;
type MentionScrollbarMeta = Omit<PaintedRowsScrollbar, "kind">;

function autocompleteScrollbarOf(hit: Hit | undefined): AutocompleteScrollbarMeta | undefined {
	return hit?.scrollbar?.kind === "variable" ? hit.scrollbar : undefined;
}

function withAutocompleteScrollbar(
	node: UiNode,
	hits: readonly Hit[],
	meta: AutocompleteScrollbarMeta | undefined,
): Hit[] {
	if (!meta) return [...hits];
	const scrollbar = Object.freeze<PaintedVariableScrollbar>({ ...meta, kind: "variable" });
	return hits.map(hit => (hit.node === node ? { ...hit, scrollbar } : hit));
}

function mentionScrollbarOf(hit: Hit | undefined): MentionScrollbarMeta | undefined {
	return hit?.scrollbar?.kind === "rows" ? hit.scrollbar : undefined;
}

function withMentionScrollbar(node: UiNode, hits: readonly Hit[], meta: MentionScrollbarMeta | undefined): Hit[] {
	if (!meta) return [...hits];
	const scrollbar = Object.freeze<PaintedRowsScrollbar>({ ...meta, kind: "rows" });
	return hits.map(hit => (hit.node === node ? { ...hit, scrollbar } : hit));
}

const autocompleteDrags = new WeakMap<UiNode, ScrollbarDrag>();
const expiredAutocompletePins = new WeakSet<AutocompleteScrollPin>();
const mentionDrags = new WeakMap<UiNode, ScrollbarDrag>();
const expiredMentionPins = new WeakSet<MentionScrollPin>();

function currentAutocompleteSignature(node: UiNode): { selected: string | undefined; signature: string } | undefined {
	const list = autocompleteList(node);
	if (!list) return undefined;
	const listProps = list.props() as { selected?: string };
	const children = list.children();
	const signature = `${children.length}\0${children[0]?.key() ?? ""}\0${children.at(-1)?.key() ?? ""}`;
	return { selected: listProps.selected, signature };
}

function currentMentionSignature(node: UiNode): { selectedId: string | undefined; signature: string } {
	const props = node.props() as TspPickerProps;
	const items = props.items ?? [];
	const order = props.order ?? items.map(item => item.id);
	const byId = new Set(items.map(item => item.id));
	let total = 0;
	for (const entry of order) if (isPickerGroup(entry) || byId.has(entry)) total++;
	return {
		selectedId: props.selected ?? undefined,
		signature: `${total}\0${props.scope ?? ""}\0${items[0]?.id ?? ""}\0${items.at(-1)?.id ?? ""}`,
	};
}

function resolveAutocompleteScrollPin(
	node: UiNode,
	pin: AutocompleteScrollPin | null,
	selected: string | undefined,
	signature: string,
	valid = true,
): number | undefined {
	if (pin === null || expiredAutocompletePins.has(pin)) return undefined;
	const rev = nodeState<number>(node, AUTOCOMPLETE_SCROLL_REV, () => 0);
	if (!valid || pin.selected !== selected || pin.signature !== signature) {
		expiredAutocompletePins.add(pin);
		rev.set(rev.peek() + 1);
		return undefined;
	}
	rev();
	return pin.first;
}

function resolveMentionScrollPin(
	node: UiNode,
	pin: MentionScrollPin | null,
	selectedId: string | undefined,
	signature: string,
	valid = true,
): number | undefined {
	if (pin === null || expiredMentionPins.has(pin)) return undefined;
	const rev = nodeState<number>(node, MENTION_SCROLL_REV, () => 0);
	if (!valid || pin.selectedId !== selectedId || pin.signature !== signature) {
		expiredMentionPins.add(pin);
		rev.set(rev.peek() + 1);
		return undefined;
	}
	rev();
	return pin.start;
}

function autocompleteList(node: UiNode): UiNode | undefined {
	return node
		.children()
		.flatMap(child => (child.kind === "list" ? [child] : child.children()))
		.find(child => child.kind === "list");
}

function autocompleteScrollbarGeometry(
	meta: Pick<AutocompleteScrollbarMeta, "offsets" | "first" | "maxFirst" | "visible" | "height">,
) {
	const maxOffset = meta.offsets[meta.maxFirst] ?? 0;
	const current = meta.offsets[meta.first] ?? 0;
	return scrollbarGeometry(maxOffset + meta.visible, current, meta.visible, meta.height);
}

function firstItemForRowOffset(offsets: readonly number[], maxFirst: number, rowOffset: number): number {
	const maxOffset = offsets[maxFirst] ?? 0;
	if (rowOffset >= maxOffset) return maxFirst;
	let best = 0;
	let bestDist = Math.abs(offsets[0]! - rowOffset);
	for (let i = 1; i <= maxFirst; i++) {
		const dist = Math.abs(offsets[i]! - rowOffset);
		if (dist < bestDist) {
			bestDist = dist;
			best = i;
		}
	}
	return best;
}

function plain(text: TspText | undefined): string {
	if (text === undefined) return "";
	return typeof text === "string" ? text : text.map(span => span.t).join("");
}

interface Entry {
	readonly key: string;
	readonly glyph: string;
	readonly glyphWidth: number;
	readonly label: string;
	readonly detail: string;
}

interface CursorColumn {
	readonly marker: string;
	readonly blank: string;
	readonly width: number;
}

/** The rows of one item at `width`. */
function itemRows(
	cx: PaintContext,
	entry: Entry,
	selected: boolean,
	hovered: boolean,
	width: number,
	column: number,
	iconColumn: number,
	cursor: CursorColumn,
	term: PopupTerm,
): string[] {
	const theme = cx.theme;
	const band = (lines: string[]): string[] =>
		hovered && !selected ? lines.map(line => theme.bg("selectedBg", padTo(line, width))) : lines;
	let prefix = selected ? cursor.marker : cursor.blank;
	let prefixWidth = cursor.width;
	if (iconColumn > 0) {
		const cell =
			entry.glyphWidth <= iconColumn
				? entry.glyph + " ".repeat(iconColumn - entry.glyphWidth + 1)
				: `${truncate(entry.glyph, iconColumn, "", true)} `;
		prefix += selected ? cell : theme.fg("muted", cell);
		prefixWidth += iconColumn + 1;
	}
	if (entry.detail && width > 40) {
		const effective = Math.max(1, Math.min(column, width - prefixWidth - 4));
		const label = truncate(entry.label, Math.max(1, effective - PRIMARY_GAP), "");
		const labelWidth = visibleWidth(label);
		const spacing = " ".repeat(Math.max(1, effective - labelWidth));
		const start = prefixWidth + labelWidth + spacing.length;
		const room = width - start - 2;
		if (room > MIN_DESCRIPTION) {
			let lines: string[];
			if (term.descriptionRows !== undefined) {
				lines = wrap(entry.detail, room);
				if (lines.length > term.descriptionRows) {
					lines = lines.slice(0, term.descriptionRows);
					const last = lines.length - 1;
					lines[last] = truncate(`${lines[last]} …`, room);
				}
			} else lines = [truncate(entry.detail, room, "")];
			const indent = " ".repeat(start);
			if (selected) {
				return [
					theme.fg("accent", `${prefix}${label}${spacing}${lines[0] ?? ""}`),
					...lines.slice(1).map(line => theme.fg("accent", `${indent}${line}`)),
				];
			}
			return band([
				`${prefix}${label}${theme.fg("muted", `${spacing}${lines[0] ?? ""}`)}`,
				...lines.slice(1).map(line => theme.fg("muted", `${indent}${line}`)),
			]);
		}
	}
	const label = truncate(entry.label, Math.max(0, width - prefixWidth - 2), "");
	return band([selected ? theme.fg("accent", `${prefix}${label}`) : `${prefix}${label}`]);
}

function paintPopup(node: UiNode, cx: PaintContext): Block {
	const term = ((node.props() as { term?: PopupTerm }).term ?? {}) as PopupTerm;
	const pin = nodeState<AutocompleteScrollPin | null>(node, AUTOCOMPLETE_SCROLL, () => null)();
	const list = autocompleteList(node);
	if (!list) {
		resolveAutocompleteScrollPin(node, pin, undefined, "", false);
		return EMPTY_BLOCK;
	}
	const listProps = list.props() as { selected?: string; max?: { lines?: number } };
	const entries: Entry[] = list.children().map(item => {
		const p = item.props() as { label?: TspText; detail?: TspText; term?: PopupItemTerm };
		const glyph = p.term?.glyph ?? "";
		return {
			key: item.key() ?? "",
			label: p.term?.label ?? plain(p.label),
			detail: p.term?.detail ?? plain(p.detail),
			glyph,
			glyphWidth: glyph ? visibleWidth(glyph) : 0,
		};
	});
	if (entries.length === 0) {
		resolveAutocompleteScrollPin(node, pin, listProps.selected, "", false);
		return EMPTY_BLOCK;
	}
	const hoveredItem = cx.hovered(node)?.item;
	const hoveredKey = hoveredItem && hoveredItem !== PICKER_SCROLLBAR_HIT ? hoveredItem : undefined;
	const selected = Math.max(
		0,
		entries.findIndex(entry => entry.key === listProps.selected),
	);
	const visible = Math.max(1, listProps.max?.lines ?? 10);
	const [min, max] = term.columns ?? [DEFAULT_COLUMN, DEFAULT_COLUMN];
	let widest = 0;
	let widestGlyph = 0;
	for (const entry of entries) {
		widest = Math.max(widest, visibleWidth(entry.label) + PRIMARY_GAP);
		widestGlyph = Math.max(widestGlyph, entry.glyphWidth);
	}
	const marker = `${cx.theme.symbols.symbol("nav.cursor")} `;
	const cursorWidth = visibleWidth(marker);
	const cursor: CursorColumn = { marker, blank: " ".repeat(cursorWidth), width: cursorWidth };
	const column = Math.max(min, Math.min(max, widest));
	const layout = (width: number): string[][] => {
		// Even on a narrow screen leave space for the cursor, gap, a label cell and the end margin.
		const iconColumn = Math.min(widestGlyph, Math.max(0, width - cursorWidth - 4));
		return entries.map((entry, i) =>
			itemRows(cx, entry, i === selected, entry.key === hoveredKey, width, column, iconColumn, cursor, term),
		);
	};

	// Extra items guarantee overflow. Otherwise try full width first: making room for
	// the scrollbar can change wrapping or hide descriptions, changing the row count.
	const itemsOverflow = entries.length > visible;
	let rowWidth = Math.max(0, cx.width - (itemsOverflow ? 1 : 0));
	let blocks = layout(rowWidth);
	let total = blocks.reduce((sum, block) => sum + block.length, 0);
	if (!itemsOverflow && total > visible) {
		rowWidth = Math.max(0, cx.width - 1);
		blocks = layout(rowWidth);
		total = blocks.reduce((sum, block) => sum + block.length, 0);
	}
	if (total <= visible) {
		resolveAutocompleteScrollPin(node, pin, listProps.selected, "", false);
		const rows: string[] = [];
		const hits: Hit[] = [{ row: 0, col: 0, width: cx.width, height: total, node }];
		for (let i = 0; i < blocks.length; i++) {
			const startRow = rows.length;
			rows.push(...blocks[i]!);
			if (blocks[i]!.length > 0) {
				hits.push({
					row: startRow,
					col: 0,
					width: cx.width,
					height: blocks[i]!.length,
					node,
					item: entries[i]!.key,
				});
			}
		}
		return { rows, hits };
	}

	// First row of each item, and the item the window opens at: the one holding the row that
	// centres the selection, moved down while the selected item would still be cut off.
	const offsets: number[] = [];
	for (let i = 0, row = 0; i < blocks.length; row += blocks[i]!.length, i++) offsets.push(row);
	let maxFirst = blocks.length - 1;
	while (maxFirst > 0 && total - offsets[maxFirst - 1]! <= visible) maxFirst--;
	const signature = `${entries.length}\0${entries[0]?.key ?? ""}\0${entries.at(-1)?.key ?? ""}`;
	const pinnedFirst = resolveAutocompleteScrollPin(node, pin, listProps.selected, signature, cx.width >= 1);
	let first = 0;
	if (pinnedFirst !== undefined) {
		first = Math.max(0, Math.min(pinnedFirst, maxFirst));
	} else {
		const selectedEnd = offsets[selected]! + blocks[selected]!.length;
		const centre = Math.max(0, Math.min(offsets[selected]! - Math.floor(visible / 2), total - visible));
		while (first < selected && offsets[first + 1]! <= centre) first++;
		while (first < selected && selectedEnd - offsets[first]! > visible) first++;
	}
	const rows: string[] = [];
	const itemHits: Hit[] = [];
	for (let i = first; i < blocks.length && rows.length < visible; i++) {
		const startRow = rows.length;
		for (const row of blocks[i]!) {
			if (rows.length >= visible) break;
			rows.push(row);
		}
		const height = rows.length - startRow;
		if (height > 0) {
			itemHits.push({ row: startRow, col: 0, width: rowWidth, height, node, item: entries[i]!.key });
		}
	}

	const geom = autocompleteScrollbarGeometry({ offsets, first, maxFirst, visible, height: rows.length });
	const scrollbarMeta: AutocompleteScrollbarMeta | undefined =
		cx.width >= 1
			? {
					total,
					visible,
					height: rows.length,
					first,
					maxFirst,
					offsets,
					selected: listProps.selected,
					signature,
				}
			: undefined;
	const hits = withAutocompleteScrollbar(
		node,
		[
			{ row: 0, col: 0, width: cx.width, height: rows.length, node },
			...itemHits,
			...(cx.width >= 1
				? [{ row: 0, col: rowWidth, width: 1, height: rows.length, node, item: PICKER_SCROLLBAR_HIT }]
				: []),
		],
		scrollbarMeta,
	);
	return {
		rows: rows.map((row, i) => {
			const pad = " ".repeat(Math.max(0, rowWidth - visibleWidth(row)));
			const bar =
				i >= geom.top && i < geom.top + geom.thumb ? cx.theme.fg("accent", "█") : cx.theme.fg("muted", "│");
			return `${row}${pad}${bar}`;
		}),
		hits,
	};
}

defineRolePainter("overlay", "omp.autocomplete", paintPopup);

defineRoleWidget("overlay", "omp.autocomplete", {
	mouse(node, mouse, at, cx, hit) {
		const drag = autocompleteDrags.get(node);
		if (drag && (mouse.action === "drag" || mouse.action === "release")) {
			if (mouse.button !== "left" && mouse.button !== "none") return false;
			const meta = autocompleteScrollbarOf(hit);
			if (meta) {
				const geom = autocompleteScrollbarGeometry(meta);
				const rowOffset = scrollbarDragOffset(geom, drag, at.row);
				if (rowOffset !== undefined) {
					const nextFirst = firstItemForRowOffset(meta.offsets, meta.maxFirst, rowOffset);
					if (nextFirst !== meta.first) {
						nodeState<AutocompleteScrollPin | null>(node, AUTOCOMPLETE_SCROLL, () => null).set({
							first: nextFirst,
							selected: meta.selected,
							signature: meta.signature,
						});
					}
				}
			}
			if (mouse.action === "release") autocompleteDrags.delete(node);
			return true;
		}
		if (mouse.action === "move") return true;
		if (mouse.action === "press" && (mouse.button === "wheel-up" || mouse.button === "wheel-down")) {
			const meta = autocompleteScrollbarOf(hit);
			if (meta) {
				const live = currentAutocompleteSignature(node);
				if (live && live.selected === meta.selected && live.signature === meta.signature) {
					const pin = nodeState<AutocompleteScrollPin | null>(node, AUTOCOMPLETE_SCROLL, () => null);
					const current = pin.peek();
					const base =
						current !== null &&
						!expiredAutocompletePins.has(current) &&
						current.selected === meta.selected &&
						current.signature === meta.signature
							? current.first
							: meta.first;
					const delta = mouse.button === "wheel-up" ? -1 : 1;
					const nextFirst = Math.max(0, Math.min(meta.maxFirst, base + delta));
					pin.set({
						first: nextFirst,
						selected: meta.selected,
						signature: meta.signature,
					});
				}
			}
			return true;
		}
		if (mouse.action === "press" && mouse.button === "left") {
			if (hit.item === PICKER_SCROLLBAR_HIT) {
				const meta = autocompleteScrollbarOf(hit);
				if (!meta) return true;
				const geom = autocompleteScrollbarGeometry(meta);
				const { grab, jump } = beginScrollbarDrag(geom, at.row);
				autocompleteDrags.set(node, { grab, pressRow: at.row, moved: false });
				cx.capturePointer?.(() => {
					autocompleteDrags.delete(node);
				});
				if (jump !== undefined) {
					const nextFirst = firstItemForRowOffset(meta.offsets, meta.maxFirst, jump);
					if (nextFirst !== meta.first) {
						nodeState<AutocompleteScrollPin | null>(node, AUTOCOMPLETE_SCROLL, () => null).set({
							first: nextFirst,
							selected: meta.selected,
							signature: meta.signature,
						});
					}
				}
				return true;
			}
			if (hit.item !== undefined) {
				const pin = nodeState<AutocompleteScrollPin | null>(node, AUTOCOMPLETE_SCROLL, () => null);
				if (pin.peek() !== null) pin.set(null);
				const list = autocompleteList(node);
				if (list) {
					const subPath = pathTo([node], list);
					if (subPath.length > 0) {
						const tail = keypathOf(subPath);
						const key = cx.keypath && tail ? `${cx.keypath}/${tail}` : tail || cx.keypath;
						if (!bubbleEvent(subPath, { type: "select", key, item: hit.item })) {
							bubbleEvent(subPath, { type: "activate", key, item: hit.item });
						}
					}
				}
				return true;
			}
			return true;
		}
		return false;
	},
});

/** Terminal-only display data for the modeless unified mention picker (`omp.mention-picker`). */
export type MentionPopupTerm = {
	readonly maxLines: number;
	/** Leading glyph of each row by picker item id, styled in the row's color. */
	readonly glyphs?: Readonly<Record<string, TspSpan>>;
};

function isPickerGroup(entry: string | TspPickerGroup): entry is TspPickerGroup {
	return typeof entry !== "string";
}

/** Badges (in their tones) and chips after a row's label, minus badges its detail already says. */
function mentionTags(item: TspPickerItem, detail: string): TspSpan[] {
	const tags: TspSpan[] = [];
	const detailLower = detail.toLowerCase();
	for (const badge of item.badges ?? []) {
		if (!detailLower.includes(badge.text.toLowerCase())) tags.push({ t: badge.text, s: badge.tone ?? "muted" });
	}
	for (const chip of item.chips ?? []) tags.push({ t: chip.text, s: chip.on ? "accent" : "muted" });
	return tags;
}

/** The plain text of a row's tags, as {@link mentionTags} lays them out. */
function tagText(tags: readonly TspSpan[]): string {
	return tags.map(tag => tag.t).join(" ");
}

function factText(item: TspPickerItem, colId: string): string {
	const val = item.facts?.[colId];
	if (val === undefined) return "";
	return typeof val === "number" ? String(val) : plain(val);
}

/**
 * The scope strip heading the popup (the picker's `scopes`), set into a muted rule so it reads as a
 * header rather than a list row: two rule cells, one `<glyph> Label` cell per scope, then the rule
 * to the edge. The active cell (its `scope`) takes its category's color on the selection background,
 * the rest are dim. When the strip overflows, the cells drop their labels, then the last cells go;
 * at least one rule cell always closes the strip.
 */
function paintMentionScopes(
	node: UiNode,
	scopes: readonly TspPickerScope[],
	active: string | undefined,
	hovered: string | undefined,
	cx: PaintContext,
): { readonly row: string; readonly hits: Hit[] } {
	const horizontal = cx.theme.symbols.box.horizontal;
	const cell = (scope: TspPickerScope, caption: string): string => {
		const style = mentionScopeStyle(scope.id);
		const glyph = (style && cx.theme.symbols.symbol(style.symbol)) || "·";
		const body = ` ${glyph}${caption ? ` ${caption}` : ""} `;
		if (scope.id === active) {
			return cx.theme.bg("selectedBg", cx.theme.style(`${style?.color ?? "accent"} strong`, body));
		}
		if (hovered === `${SCOPE_HIT_PREFIX}${scope.id}`) {
			return cx.theme.bg("selectedBg", cx.theme.fg("text", body));
		}
		return cx.theme.fg("dim", body);
	};
	const lead = 2;
	const room = cx.width - lead - 1;
	const forms: readonly ((scope: TspPickerScope) => string)[] = [
		scope => cell(scope, plain(scope.label)),
		scope => cell(scope, ""),
	];
	let cells: { readonly id: string; readonly text: string }[] = [];
	for (const form of forms) {
		cells = scopes.map(scope => ({ id: scope.id, text: form(scope) }));
		if (visibleWidth(cells.map(entry => entry.text).join("")) <= room) break;
	}
	while (cells.length > 0 && visibleWidth(cells.map(entry => entry.text).join("")) > room) cells.pop();
	const strip = cells.map(entry => entry.text).join("");
	const head = cx.theme.fg("borderMuted", horizontal.repeat(lead));
	const tail = cx.theme.fg("borderMuted", horizontal.repeat(Math.max(1, cx.width - lead - visibleWidth(strip))));
	const hits: Hit[] = [];
	let col = lead;
	for (const entry of cells) {
		const width = visibleWidth(entry.text);
		if (width > 0 && col < cx.width) {
			hits.push({
				row: 0,
				col,
				width: Math.min(width, cx.width - col),
				height: 1,
				node,
				item: `${SCOPE_HIT_PREFIX}${entry.id}`,
			});
			col += width;
		}
	}
	return { row: truncate(`${head}${strip}${tail}`, cx.width, ""), hits };
}

function renderLevelFooter(
	node: UiNode,
	cx: PaintContext,
	level: TspPickerLevel,
	width: number,
	row: number,
	hovered: string | undefined,
): { readonly text: string; readonly hits: Hit[] } {
	const lead = `  ${cx.theme.fg("muted", `${level.label}:`)} `;
	let col = visibleWidth(lead);
	const hits: Hit[] = [];
	const renderedSteps: string[] = [];
	for (let i = 0; i < level.steps.length; i++) {
		const step = level.steps[i]!;
		if (i > 0) col += 1;
		const hitItem = `${LEVEL_HIT_PREFIX}${step.id}`;
		const styled =
			step.id === level.value
				? cx.theme.fg("accent", `[${step.label}]`)
				: hovered === hitItem
					? cx.theme.bg("selectedBg", cx.theme.fg("text", step.label))
					: cx.theme.fg("muted", step.label);
		const stepWidth = visibleWidth(styled);
		if (col < width) {
			hits.push({ row, col, width: Math.min(stepWidth, width - col), height: 1, node, item: hitItem });
		}
		col += stepWidth;
		renderedSteps.push(styled);
	}
	const line = `${lead}${renderedSteps.join(" ")}  ${cx.theme.fg("dim", "⇧←/→")}`;
	return { text: truncate(line, width, ""), hits };
}

function paintMentionPopup(node: UiNode, cx: PaintContext): Block {
	// Role painter is registered solely on `picker` nodes.
	const props = node.props() as TspPickerProps & { term?: MentionPopupTerm };
	const pin = nodeState<MentionScrollPin | null>(node, MENTION_SCROLL, () => null)();
	const items = props.items ?? [];
	const term = props.term ?? { maxLines: 10 };
	const hoveredItem = cx.hovered(node)?.item;
	const marker = `${cx.theme.symbols.symbol("nav.cursor")} `;
	const blank = " ".repeat(visibleWidth(marker));
	const scopeBar = props.scopes?.length
		? paintMentionScopes(node, props.scopes, props.scope, hoveredItem, cx)
		: undefined;
	const strip = scopeBar ? [scopeBar.row] : [];
	const stripHits = scopeBar ? scopeBar.hits : [];
	if (items.length === 0) {
		resolveMentionScrollPin(node, pin, props.selected ?? undefined, "", false);
		// A scope that lists nothing still shows where Tab is, and says so once its rows are in.
		if (strip.length === 0) return EMPTY_BLOCK;
		const empty = props.state === "loading" ? "" : plain(props.empty);
		const rows = empty ? [...strip, truncate(`${blank}${cx.theme.fg("dim", empty)}`, cx.width, "")] : strip;
		return { rows, hits: [{ row: 0, col: 0, width: cx.width, height: rows.length, node }, ...stripHits] };
	}
	const order = props.order ?? items.map(item => item.id);
	const selectedId = props.selected ?? undefined;
	const level = props.level ?? undefined;

	const byId = new Map<string, TspPickerItem>();
	for (const item of items) byId.set(item.id, item);

	const rows: string[] = [...strip];
	const listTop = rows.length;
	const listBudget = Math.max(3, term.maxLines - strip.length - (level ? 1 : 0));

	const colGap = 2;
	const colIds = (props.columns ?? []).map(col => col.id);
	// One row per category head and per item still listed.
	let total = 0;
	for (const entry of order) if (isPickerGroup(entry) || byId.has(entry)) total++;
	const needsBar = total > listBudget && cx.width >= 2;
	// The full width, as the slash popup takes; an overflowing list keeps the last column for its scrollbar.
	const contentWidth = Math.max(0, cx.width - (needsBar ? 1 : 0));

	// Measure aligned column widths across all visible items so every column lines up vertically.
	let widestGlyph = 1;
	let widestLabel = 0;
	let widestDetail = 0;
	let widestTags = 0;
	const factWidths: number[] = colIds.map(() => 0);

	const glyphOf = (item: TspPickerItem): TspSpan =>
		term.glyphs?.[item.id] ?? { t: item.dot ? "●" : "·", ...(item.dot ? { s: item.dot } : {}) };
	for (const item of items) {
		widestGlyph = Math.max(widestGlyph, visibleWidth(glyphOf(item).t));
		widestLabel = Math.max(widestLabel, visibleWidth(plain(item.label)));
		const detail = plain(item.detail);
		widestDetail = Math.max(widestDetail, visibleWidth(detail));
		widestTags = Math.max(widestTags, visibleWidth(tagText(mentionTags(item, detail))));
		for (let i = 0; i < colIds.length; i++) {
			factWidths[i] = Math.max(factWidths[i]!, visibleWidth(factText(item, colIds[i]!)));
		}
	}

	const prefixWidth = visibleWidth(marker) + widestGlyph + 1;
	const activeFacts = colIds
		.map((id, i) => ({ id, width: Math.min(14, factWidths[i]!) }))
		.filter(col => col.width > 0);
	const factsTotal = activeFacts.reduce((sum, col) => sum + colGap + col.width, 0);
	const tagsCol = widestTags > 0 ? Math.min(18, widestTags) : 0;
	const tagsTotal = tagsCol > 0 ? colGap + tagsCol : 0;

	// One cell of end margin, as the slash popup keeps.
	const availForMain = Math.max(1, contentWidth - 1 - prefixWidth - factsTotal - tagsTotal);
	const tentativeLabelCol = Math.min(30, Math.max(1, Math.min(widestLabel, Math.floor(availForMain * 0.55))));
	const remainingForDetail = availForMain - tentativeLabelCol - colGap;
	// The detail column (else the label cell) takes the slack, so tags and facts end at the right edge.
	const detailCol = widestDetail > 0 && remainingForDetail >= 8 ? remainingForDetail : 0;
	const labelCol = detailCol > 0 ? tentativeLabelCol : Math.min(30, Math.max(1, Math.min(widestLabel, availForMain)));
	const labelSpan = detailCol > 0 ? labelCol : availForMain;

	type PaintedEntry = {
		readonly line: string;
		readonly isSelected: boolean;
		readonly isHeader: boolean;
		readonly itemId?: string;
	};
	const painted: PaintedEntry[] = [];

	for (const entry of order) {
		if (isPickerGroup(entry)) {
			// A category head: `<glyph> Files (5)`, the glyph in the category's color.
			const style = mentionStyle(entry.group);
			const icon = style && cx.theme.symbols.symbol(style.symbol);
			const lead = style && icon ? `${cx.theme.fg(style.color, icon)} ` : "";
			const head = entry.count === undefined ? plain(entry.label) : `${plain(entry.label)} (${entry.count})`;
			const line = `${blank}${lead}${cx.theme.fg("dim", head)}`;
			painted.push({ line: truncate(line, contentWidth, ""), isSelected: false, isHeader: true });
			continue;
		}
		const item = byId.get(entry);
		if (!item) continue;
		const isSelected = item.id === selectedId;
		const isHovered = !isSelected && hoveredItem === item.id;
		const glyph = glyphOf(item);
		const label = plain(item.label);
		const detail = plain(item.detail);
		const tags = mentionTags(item, detail);
		// The selected row keeps its glyph and tag colors; its marker, label, detail and facts take the accent.
		const rest = isSelected ? "accent" : "muted";

		const glyphPad = " ".repeat(Math.max(1, widestGlyph - visibleWidth(glyph.t) + 1));
		const labelStr = truncate(label, labelCol, "…");
		const hasRightCols = detailCol > 0 || tagsCol > 0 || activeFacts.length > 0;
		const labelCell = hasRightCols
			? `${labelStr}${" ".repeat(Math.max(0, labelSpan - visibleWidth(labelStr)))}`
			: labelStr;

		const trailingCols: string[] = [];
		if (detailCol > 0) {
			const d = truncate(detail, detailCol, "…");
			trailingCols.push(`${cx.theme.fg(rest, d)}${" ".repeat(Math.max(0, detailCol - visibleWidth(d)))}`);
		}
		if (tagsCol > 0) {
			const t = truncate(tags.map(tag => cx.theme.style(tag.s, tag.t)).join(" "), tagsCol, "…");
			trailingCols.push(`${t}${" ".repeat(Math.max(0, tagsCol - visibleWidth(t)))}`);
		}
		for (const col of activeFacts) {
			const f = truncate(factText(item, col.id), col.width, "");
			trailingCols.push(`${" ".repeat(Math.max(0, col.width - visibleWidth(f)))}${cx.theme.fg(rest, f)}`);
		}

		const tail =
			trailingCols.length > 0 ? `${" ".repeat(colGap)}${trailingCols.join(" ".repeat(colGap))}`.trimEnd() : "";
		const lead = isSelected ? cx.theme.fg("accent", marker) : blank;
		const name = isSelected ? cx.theme.fg("accent", labelCell) : labelCell;
		const raw = truncate(
			`${lead}${cx.theme.style(glyph.s ?? "muted", glyph.t)}${glyphPad}${name}${tail}`,
			contentWidth,
			"",
		);
		const line = isHovered ? cx.theme.bg("selectedBg", padTo(raw, contentWidth)) : raw;
		painted.push({ line, isSelected, isHeader: false, itemId: item.id });
	}

	// Window around the selected row, keeping its group header visible when right above it.
	let selectedIdx = painted.findIndex(entry => entry.isSelected);
	if (selectedIdx < 0) selectedIdx = 0;
	const signature = `${total}\0${props.scope ?? ""}\0${items[0]?.id ?? ""}\0${items.at(-1)?.id ?? ""}`;
	const pinnedStart = resolveMentionScrollPin(node, pin, selectedId, signature, needsBar);
	let start = 0;
	if (total > listBudget) {
		if (pinnedStart !== undefined) {
			start = Math.max(0, Math.min(pinnedStart, total - listBudget));
		} else {
			start = Math.max(0, Math.min(selectedIdx - Math.floor(listBudget / 2), total - listBudget));
			if (start > 0 && painted[start - 1]?.isHeader && selectedIdx === start) start--;
		}
	}
	const slice = painted.slice(start, start + listBudget);
	const geom = needsBar ? scrollbarGeometry(total, start, listBudget, slice.length) : undefined;
	const itemHits: Hit[] = [];
	const rowHitWidth = Math.max(0, needsBar ? Math.min(contentWidth, cx.width - 1) : cx.width);

	for (let i = 0; i < slice.length; i++) {
		const entry = slice[i]!;
		const line = entry.line;
		if (!entry.isHeader && entry.itemId !== undefined && rowHitWidth > 0) {
			itemHits.push({ row: listTop + i, col: 0, width: rowHitWidth, height: 1, node, item: entry.itemId });
		}
		if (!geom) {
			rows.push(line);
		} else {
			const pad = " ".repeat(Math.max(0, contentWidth - visibleWidth(line)));
			const bar =
				i >= geom.top && i < geom.top + geom.thumb ? cx.theme.fg("accent", "█") : cx.theme.fg("muted", "│");
			rows.push(`${line}${pad}${bar}`);
		}
	}

	const levelHits: Hit[] = [];
	if (level) {
		const footer = renderLevelFooter(node, cx, level, cx.width, rows.length, hoveredItem);
		rows.push(footer.text);
		levelHits.push(...footer.hits);
	}

	const scrollbarMeta: MentionScrollbarMeta | undefined = needsBar
		? {
				total,
				start,
				visible: listBudget,
				height: slice.length,
				selectedId,
				signature,
			}
		: undefined;

	const hits = withMentionScrollbar(
		node,
		[
			{ row: 0, col: 0, width: cx.width, height: rows.length, node },
			...stripHits,
			...itemHits,
			...levelHits,
			...(needsBar
				? [
						{
							row: listTop,
							col: Math.min(contentWidth, cx.width - 1),
							width: 1,
							height: slice.length,
							node,
							item: PICKER_SCROLLBAR_HIT,
						},
					]
				: []),
		],
		scrollbarMeta,
	);
	return { rows, hits };
}

defineRolePainter("picker", "omp.mention-picker", paintMentionPopup);

defineRoleWidget("picker", "omp.mention-picker", {
	mouse(node, mouse, at, cx, hit) {
		const drag = mentionDrags.get(node);
		if (drag && (mouse.action === "drag" || mouse.action === "release")) {
			if (mouse.button !== "left" && mouse.button !== "none") return false;
			const meta = mentionScrollbarOf(hit);
			if (meta) {
				const geom = scrollbarGeometry(meta.total, meta.start, meta.visible, meta.height);
				const next = scrollbarDragOffset(geom, drag, at.row);
				if (next !== undefined && next !== meta.start) {
					nodeState<MentionScrollPin | null>(node, MENTION_SCROLL, () => null).set({
						start: next,
						selectedId: meta.selectedId,
						signature: meta.signature,
					});
				}
			}
			if (mouse.action === "release") mentionDrags.delete(node);
			return true;
		}
		if (mouse.action === "move") return true;
		if (mouse.action === "press" && (mouse.button === "wheel-up" || mouse.button === "wheel-down")) {
			const meta = mentionScrollbarOf(hit);
			if (meta) {
				const live = currentMentionSignature(node);
				if (live.selectedId === meta.selectedId && live.signature === meta.signature) {
					const pin = nodeState<MentionScrollPin | null>(node, MENTION_SCROLL, () => null);
					const current = pin.peek();
					const base =
						current !== null &&
						!expiredMentionPins.has(current) &&
						current.selectedId === meta.selectedId &&
						current.signature === meta.signature
							? current.start
							: meta.start;
					const delta = mouse.button === "wheel-up" ? -1 : 1;
					const next = Math.max(0, Math.min(Math.max(0, meta.total - meta.visible), base + delta));
					pin.set({
						start: next,
						selectedId: meta.selectedId,
						signature: meta.signature,
					});
				}
			}
			return true;
		}
		if (mouse.action === "press" && mouse.button === "left") {
			if (hit.item === PICKER_SCROLLBAR_HIT) {
				const meta = mentionScrollbarOf(hit);
				if (!meta) return true;
				const geom = scrollbarGeometry(meta.total, meta.start, meta.visible, meta.height);
				const { grab, jump } = beginScrollbarDrag(geom, at.row);
				mentionDrags.set(node, { grab, pressRow: at.row, moved: false });
				cx.capturePointer?.(() => {
					mentionDrags.delete(node);
				});
				if (jump !== undefined && jump !== meta.start) {
					nodeState<MentionScrollPin | null>(node, MENTION_SCROLL, () => null).set({
						start: jump,
						selectedId: meta.selectedId,
						signature: meta.signature,
					});
				}
				return true;
			}
			if (hit.item?.startsWith(SCOPE_HIT_PREFIX)) {
				const scopeId = hit.item.slice(SCOPE_HIT_PREFIX.length);
				cx.emit({ type: "action", key: cx.keypath, act: "scope", value: scopeId, mods: [] });
				return true;
			}
			if (hit.item?.startsWith(LEVEL_HIT_PREFIX)) {
				const stepId = hit.item.slice(LEVEL_HIT_PREFIX.length);
				cx.emit({ type: "action", key: cx.keypath, act: "level", value: stepId, mods: [] });
				return true;
			}
			if (hit.item !== undefined) {
				const pin = nodeState<MentionScrollPin | null>(node, MENTION_SCROLL, () => null);
				if (pin.peek() !== null) pin.set(null);
				const props = node.props() as TspPickerProps;
				if (hit.item === props.selected) cx.emit({ type: "activate", key: cx.keypath, item: hit.item });
				else cx.emit({ type: "select", key: cx.keypath, item: hit.item });
				return true;
			}
			return true;
		}
		return false;
	},
});
