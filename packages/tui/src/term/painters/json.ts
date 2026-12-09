/**
 * `json`: a JSON value as a tree, laid out by the rules of Tern's `json`
 * element. The root's entries are listed as `└ • key: value`; containers
 * within `open` levels list their own entries below on `├─`/`└─` branches,
 * deeper ones fold to an inline preview (`{id: "x", stars: 3}`) cut to the
 * row. Scalars are colored like code; array indices right-align.
 *
 * Long arrays take few rows. Past {@link LIST} items, scalars pack ten to a
 * row (five when wider than {@link NARROW} cells), numbers right-aligned
 * (`10  70  77  84`), and booleans {@link STRIP} to a row as `■`/`□` in groups
 * of {@link GROUP}; a folded boolean array reads as its counts and the runs of
 * its rarer value (`(69) 34 true, 35 false · true at 0‥12 14‥27`). A level of
 * more than {@link SPLIT} rows lists at most {@link FAN} index ranges of a
 * power of ten instead, each with a preview (`100‥199  [{id: 100}, …`); with
 * no pointer to open them, ranges stay folded here.
 */
import type { TspJsonProps } from "@oh-my-pi/pi-wire";
import type { Theme } from "../../theme/contract";
import { truncate, visibleWidth } from "../../text/width";
import { type Block, definePainter } from "../paint";

/** Items an array lists one per row before its scalars pack or strip. */
const LIST = 10;
/** Rows a level lists before it groups them into index ranges. */
const SPLIT = 50;
/** Index ranges a level groups into, at most. */
const FAN = 10;
/** Booleans per strip row. */
const STRIP = 50;
/** Booleans per group of a strip row. */
const GROUP = 10;
/** Widest scalar, in cells, that packs ten to a row. */
const NARROW = 6;
/** Widest scalar that packs (five to a row); a wider one lists its array one item per row. */
const WIDE = 14;
/** Characters of a range's or a boolean array's preview before `…`. */
const PREVIEW = 100;
/** Characters of an entry's inline value before `…`; rows are cut to the width well before. */
const INLINE = 1000;

/** Theme colors of JSON text. */
type Style = "dim" | "muted" | "syntaxString" | "syntaxNumber" | "syntaxKeyword";
/** Text in a theme color, or plain. */
type Run = [text: string, style?: Style];

/** A tree entry: its row, and the entries listed below it when it opens. */
interface Entry {
	readonly runs: Run[];
	readonly kids?: Entry[];
}

/** A packed scalar: its text, color and width in cells. */
interface Cell {
	readonly text: string;
	readonly style: Style;
	readonly width: number;
}

/** How an array's items lay out in rows. */
type Layout =
	| { readonly kind: "items" }
	| { readonly kind: "packed"; readonly cells: readonly Cell[]; readonly width: number; readonly per: number }
	| { readonly kind: "strip" };

/** An array being laid out. */
interface ArrayRows {
	readonly items: readonly unknown[];
	readonly layout: Layout;
	/** Digits of the last index: the width indices right-align to. */
	readonly digits: number;
	/** Color of the indices. */
	readonly key: Style;
	/** Level of the items, for `open`. */
	readonly level: number;
	readonly open: number;
}

/** A row being built: runs merged by color, `…` once past `max` characters. */
class Line {
	readonly runs: Run[] = [];
	#len = 0;

	constructor(readonly max = Number.POSITIVE_INFINITY) {}

	push(text: string, style?: Style): void {
		if (text.length === 0) return;
		this.#len += text.length;
		const last = this.runs.at(-1);
		if (last !== undefined && last[1] === style) last[0] += text;
		else this.runs.push([text, style]);
	}

	/** Appends `value` on one line; false, after an `…`, once the line is past its budget. */
	value(value: unknown): boolean {
		if (this.#len > this.max) {
			this.push("…", "muted");
			return false;
		}
		if (!isContainer(value)) {
			this.push(...scalar(value));
			return true;
		}
		if (Array.isArray(value)) return this.list(value, 0, value.length);
		this.push("{", "muted");
		let first = true;
		for (const key in value) {
			this.push(first ? `${key}: ` : `, ${key}: `, "muted");
			first = false;
			if (!this.value(value[key])) return false;
		}
		this.push("}", "muted");
		return true;
	}

	/** Appends `items[lo..hi]` as a list; false, after an `…`, once the line is past its budget. */
	list(items: readonly unknown[], lo: number, hi: number): boolean {
		this.push("[", "muted");
		for (let i = lo; i < hi; i++) {
			if (i > lo) this.push(", ", "muted");
			if (!this.value(items[i])) return false;
		}
		this.push("]", "muted");
		return true;
	}

	/**
	 * Appends the counts of the booleans `items[lo..hi]`, then the runs of the
	 * rarer value (`34 true, 35 false · true at 0‥12 14‥27 29`), `…` once past
	 * the budget.
	 */
	bools(items: readonly unknown[], lo: number, hi: number): void {
		let trues = 0;
		for (let i = lo; i < hi; i++) if (items[i] === true) trues++;
		const falses = hi - lo - trues;
		if (trues > 0) {
			this.push(`${trues} `, "dim");
			this.push("true", "syntaxKeyword");
		}
		if (trues > 0 && falses > 0) this.push(", ", "muted");
		if (falses > 0) {
			this.push(`${falses} `, "dim");
			this.push("false", "syntaxKeyword");
		}
		if (trues === 0 || falses === 0) return;
		const rare = trues <= falses;
		this.push(" · ", "muted");
		this.push(String(rare), "syntaxKeyword");
		this.push(" at", "dim");
		for (let i = lo; i < hi;) {
			if (items[i] !== rare) {
				i++;
				continue;
			}
			let end = i + 1;
			while (end < hi && items[end] === rare) end++;
			if (this.#len > this.max) {
				this.push(" …", "muted");
				return;
			}
			this.push(end - i > 1 ? ` ${i}‥${end - 1}` : ` ${i}`, "dim");
			i = end;
		}
	}

	/** Appends `cells[lo..hi]`, numbers right-aligned and the rest left-aligned to `width`. */
	cells(cells: readonly Cell[], lo: number, hi: number, width: number): void {
		for (let i = lo; i < hi; i++) {
			const cell = cells[i]!;
			const pad = " ".repeat(width - cell.width);
			if (i > lo) this.push(" ");
			if (cell.style === "syntaxNumber") {
				this.push(pad);
				this.push(cell.text, cell.style);
			} else {
				this.push(cell.text, cell.style);
				if (i < hi - 1) this.push(pad);
			}
		}
	}

	/** Appends `■` per `true` and `□` per `false` of `items[lo..hi]`, in groups of {@link GROUP}. */
	strip(items: readonly unknown[], lo: number, hi: number): void {
		for (let i = lo; i < hi; i++) {
			if (i > lo && (i - lo) % GROUP === 0) this.push(" ");
			if (items[i] === true) this.push("■", "syntaxKeyword");
			else this.push("□", "dim");
		}
	}
}

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
	return typeof value === "object" && value !== null;
}

/** A scalar as JSON text and its color. */
function scalar(value: unknown): [string, Style] {
	if (typeof value === "string") return [JSON.stringify(value), "syntaxString"];
	if (typeof value === "number" || typeof value === "bigint") return [String(value), "syntaxNumber"];
	if (typeof value === "boolean" || value === null || value === undefined)
		return [String(value ?? null), "syntaxKeyword"];
	return [String(value), "muted"];
}

/** Whether `items` draw as a strip: more than {@link LIST}, all booleans. */
function strips(items: readonly unknown[]): boolean {
	return items.length > LIST && items.every(item => typeof item === "boolean");
}

/** The layout of `items`: one per row up to {@link LIST}, a strip of booleans, or packed scalars up to {@link WIDE} cells. */
function layoutOf(items: readonly unknown[]): Layout {
	if (items.length <= LIST) return { kind: "items" };
	if (strips(items)) return { kind: "strip" };
	const cells: Cell[] = [];
	let widest = 0;
	for (const item of items) {
		if (isContainer(item) || (typeof item === "string" && item.includes("\n"))) return { kind: "items" };
		const [text, style] = scalar(item);
		const width = visibleWidth(text);
		if (width > WIDE) return { kind: "items" };
		widest = Math.max(widest, width);
		cells.push({ text, style, width });
	}
	return { kind: "packed", cells, width: widest, per: widest <= NARROW ? 10 : 5 };
}

/** The smallest power of ten that splits `n` items into at most {@link FAN} ranges. */
function bucket(n: number): number {
	let size = 1;
	while (Math.ceil(n / size) > FAN) size *= 10;
	return size;
}

/** A container's entries at `level` (0: the root's), containers within `open` levels expanded. */
function entries(value: Record<string, unknown> | unknown[], level: number, open: number): Entry[] {
	const key: Style = level === 0 ? "muted" : "dim";
	if (!Array.isArray(value)) {
		const out: Entry[] = [];
		for (const name in value) out.push(entry([name, key], value[name], level, open));
		return out;
	}
	const digits = String(Math.max(0, value.length - 1)).length;
	return arrayEntries({ items: value, layout: layoutOf(value), digits, key, level, open });
}

/** One entry: `key [n]` above its own entries when it opens, else `key: value` on one line. */
function entry(key: Run, item: unknown, level: number, open: number): Entry {
	if (isContainer(item) && level < open) {
		const kids = entries(item, level + 1, open);
		if (kids.length > 0) {
			const size = Array.isArray(item) ? `[${item.length}]` : `{${kids.length}}`;
			return { runs: [key, [" "], [size, "dim"]], kids };
		}
	}
	if (Array.isArray(item) && strips(item)) {
		const line = new Line(PREVIEW);
		line.push(`(${item.length}) `, "dim");
		line.bools(item, 0, item.length);
		return { runs: [key, [": "], ...line.runs] };
	}
	const line = new Line(INLINE);
	line.value(item);
	return { runs: [key, [": "], ...line.runs] };
}

/** An array's entries as its layout rows them, or index ranges once past {@link SPLIT} rows. */
function arrayEntries(a: ArrayRows): Entry[] {
	const n = a.items.length;
	const unit = a.layout.kind === "packed" ? a.layout.per : a.layout.kind === "strip" ? STRIP : 1;
	if (Math.ceil(n / unit) > SPLIT) return ranges(a);
	const out: Entry[] = [];
	for (let start = 0; start < n; start += unit) {
		const index = String(start).padStart(a.digits);
		if (a.layout.kind === "items") {
			out.push(entry([index, a.key], a.items[start], a.level, a.open));
			continue;
		}
		const end = Math.min(start + unit, n);
		const line = new Line();
		line.push(`${index}  `, a.key);
		if (a.layout.kind === "packed") line.cells(a.layout.cells, start, end, a.layout.width);
		else line.strip(a.items, start, end);
		out.push({ runs: line.runs });
	}
	return out;
}

/** At most {@link FAN} index ranges over an array, a power of ten of items each, previewed. */
function ranges(a: ArrayRows): Entry[] {
	const n = a.items.length;
	const size = bucket(n);
	const from = String(Math.floor((n - 1) / size) * size).length;
	const to = String(n - 1).length;
	const out: Entry[] = [];
	for (let start = 0; start < n; start += size) {
		const end = Math.min(start + size, n);
		const preview = new Line(PREVIEW);
		if (a.layout.kind === "strip") preview.bools(a.items, start, end);
		else preview.list(a.items, start, end);
		const label = `${String(start).padStart(from)}‥${String(end - 1).padEnd(to)}  `;
		out.push({ runs: [[label, a.key], ...preview.runs] });
	}
	return out;
}

/** `kids` under `indent` on `├─`/`└─` branches, each followed by its own. */
function branch(kids: readonly Entry[], indent: readonly Run[], lines: Run[][]): void {
	kids.forEach((kid, i) => {
		const last = i === kids.length - 1;
		lines.push([...indent, [last ? "└─" : "├─", "dim"], [" "], ...kid.runs]);
		if (kid.kids) branch(kid.kids, last ? [...indent, ["   "]] : [...indent, ["│", "dim"], ["  "]], lines);
	});
}

/** The rows of `value`'s tree as styled runs, containers expanded `open` levels below the root's entries. */
export function jsonLines(value: unknown, open = 0): Run[][] {
	if (!isContainer(value)) return [[scalar(value)]];
	const top = entries(value, 0, open);
	if (top.length === 0) return [[[Array.isArray(value) ? "[]" : "{}", "muted"]]];
	const lines: Run[][] = [];
	top.forEach((entry, i) => {
		lines.push([[i === top.length - 1 ? "└" : "├", "dim"], [" "], ["•", "dim"], [" "], ...entry.runs]);
		if (entry.kids) branch(entry.kids, [["    "]], lines);
	});
	return lines;
}

/** `runs` as a themed row. */
function paint(theme: Theme, runs: readonly Run[]): string {
	let out = "";
	for (const [text, style] of runs) out += style === undefined ? text : theme.fg(style, text);
	return out;
}

definePainter("json", (node, cx): Block => {
	const props = node.props() as TspJsonProps;
	if (cx.width <= 0) return { rows: [] };
	const { theme } = cx;
	return {
		rows: jsonLines(props.value ?? null, props.open ?? 0).map(runs =>
			truncate(paint(theme, runs), cx.width, theme.symbols.ellipsis),
		),
	};
});
