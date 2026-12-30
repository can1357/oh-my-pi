/**
 * Icon glyph normalization for native frames.
 *
 * Components style icons as Private Use Area codepoints (Nerd Font glyphs)
 * baked into text with a padding space, e.g. `{t:"<glyph> Model", s:"statusLineModel"}`.
 * The terminal draws icons and spaces them itself, so every PUA run becomes
 * its own span carrying the `icon` token next to the original tokens (colour
 * survives), and the single space that padded it from the neighbouring text
 * is dropped. Applied once, centrally, to every `TspText` field of a node's
 * props before they go on the wire.
 */
import type { TspKind, TspSpan, TspText } from "@oh-my-pi/pi-wire";

// Reject ordinary text with a code-unit search. Only BMP private use or a high
// surrogate for planes 15/16 warrants running the Unicode matcher.
const POSSIBLE_ICON = /[\uE000-\uF8FF\uDB80-\uDBFF]/;
const PUA_RUNS = /[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]+/gu;
const ICON_STYLE = /(?:^| )icon(?: |$)/;

function withIcon(style: string | undefined): string {
	if (!style) return "icon";
	return ICON_STYLE.test(style) ? style : `${style} icon`;
}

/** Spans with every PUA run split into an `icon` span; the same array when there is none. */
export function normalizeIconSpans(spans: readonly TspSpan[]): readonly TspSpan[] {
	let out: TspSpan[] | undefined;
	let afterIcon = false;
	for (let i = 0; i < spans.length; i++) {
		const span = spans[i]!;
		const text = span.t;
		if (!text) continue;
		let at = 0;
		if (POSSIBLE_ICON.test(text)) {
			for (const match of text.matchAll(PUA_RUNS)) {
				if (!out) {
					out = [];
					for (let j = 0; j < i; j++) if (spans[j]!.t) out.push(spans[j]!);
				}
				// Drop one padding space on either side, including across span boundaries.
				if (match.index > at) {
					const start = afterIcon && text[at] === " " ? at + 1 : at;
					const end = text[match.index - 1] === " " ? match.index - 1 : match.index;
					if (end > start) out.push({ ...span, t: text.slice(start, end) });
				} else {
					const prev = out.at(-1);
					if (prev?.t.endsWith(" ")) {
						if (prev.t.length === 1) out.pop();
						else out[out.length - 1] = { ...prev, t: prev.t.slice(0, -1) };
					}
				}
				out.push({ ...span, t: match[0], s: withIcon(span.s) });
				afterIcon = true;
				at = match.index + match[0].length;
			}
		}
		if (out && at < text.length) {
			if (afterIcon && text[at] === " ") at++;
			if (at < text.length) out.push(at === 0 ? span : { ...span, t: text.slice(at) });
			afterIcon = false;
		}
	}
	return out ?? spans;
}

/** A `TspText` with icons normalized; plain strings with icons become spans. */
export function normalizeIconText(text: TspText): TspText {
	if (typeof text !== "string") return normalizeIconSpans(text);
	if (!POSSIBLE_ICON.test(text)) return text;
	const spans = [{ t: text }];
	const normalized = normalizeIconSpans(spans);
	return normalized === spans ? text : normalized;
}

function isText(value: unknown): value is TspText {
	return typeof value === "string" || Array.isArray(value);
}

/** Map `fn` over `items`, returning the same array when nothing changed. */
function mapSame<T>(items: readonly T[], fn: (item: T) => T): readonly T[] {
	let out: T[] | undefined;
	for (let i = 0; i < items.length; i++) {
		const next = fn(items[i]!);
		if (next !== items[i] && !out) out = items.slice(0, i);
		out?.push(next);
	}
	return out ?? items;
}

interface TreeNodeLike {
	label?: unknown;
	children?: readonly TreeNodeLike[];
}

function normalizeTree(node: TreeNodeLike): TreeNodeLike {
	const label = isText(node.label) ? normalizeIconText(node.label) : node.label;
	const children = node.children ? mapSame(node.children, normalizeTree) : node.children;
	return label === node.label && children === node.children ? node : { ...node, label, children };
}

/** Direct text fields, apart from the structured collections below. */
const TEXT_FIELDS: Partial<Record<TspKind, readonly string[]>> = {
	text: ["spans"],
	shimmer: ["spans"],
	seg: ["spans"],
	card: ["head", "meta"],
	section: ["head"],
	overlay: ["head"],
	rule: ["label"],
	spinner: ["label"],
	progress: ["label"],
	list: ["empty"],
	item: ["label", "detail", "value"],
	editor: ["prompt"],
	input: ["prompt"],
};

function normalizeFields(
	props: Readonly<Record<string, unknown>>,
	fields: readonly string[],
): Readonly<Record<string, unknown>> {
	let out: Record<string, unknown> | undefined;
	for (const key of fields) {
		const value = props[key];
		if (!isText(value)) continue;
		const next = normalizeIconText(value);
		if (next !== value) (out ??= { ...props })[key] = next;
	}
	return out ?? props;
}

function normalizeTableRow(row: { cells?: Record<string, unknown> }): { cells?: Record<string, unknown> } {
	const cells = row.cells;
	if (!cells) return row;
	let nextCells: Record<string, unknown> | undefined;
	for (const col in cells) {
		const value = cells[col];
		if (!isText(value)) continue;
		const normalized = normalizeIconText(value);
		if (normalized !== value) (nextCells ??= { ...cells })[col] = normalized;
	}
	return nextCells ? { ...row, cells: nextCells } : row;
}

/** Props with every `TspText` field's icons normalized; the same object when nothing changed. */
export function normalizeIconProps(
	kind: TspKind,
	props: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
	if ((kind === "text" || kind === "shimmer") && typeof props.text === "string") {
		const spans = normalizeIconText(props.text);
		if (typeof spans !== "string") {
			const { text: _text, ...rest } = props;
			return { ...rest, spans };
		}
	}
	const fields = TEXT_FIELDS[kind];
	if (fields) return normalizeFields(props, fields);
	switch (kind) {
		case "tabs":
		case "kv": {
			const items = props.items;
			if (!Array.isArray(items)) return props;
			const keys = kind === "tabs" ? ["label"] : ["k", "v"];
			const next = mapSame(items, item => normalizeFields(item, keys));
			return next === items ? props : { ...props, items: next };
		}
		case "table": {
			let out: Record<string, unknown> | undefined;
			const cols = props.cols;
			if (Array.isArray(cols)) {
				const next = mapSame(cols, col => normalizeFields(col, ["head"]));
				if (next !== cols) (out ??= { ...props }).cols = next;
			}
			const rows = props.rows;
			if (Array.isArray(rows)) {
				const next = mapSame(rows as readonly { cells?: Record<string, unknown> }[], normalizeTableRow);
				if (next !== rows) (out ??= { ...props }).rows = next;
			}
			return out ?? props;
		}
		case "tree": {
			const nodes = props.nodes;
			if (!Array.isArray(nodes)) return props;
			const next = mapSame(nodes as readonly TreeNodeLike[], normalizeTree);
			return next === nodes ? props : { ...props, nodes: next };
		}
		default:
			return props;
	}
}
