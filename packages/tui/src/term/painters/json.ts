/**
 * JSON values as terminal tree rows: the `json` painter, and the JSON bodies
 * omp's tool looks draw (a tool's args, a JSON result), laid out by the rules
 * of Tern's `json` element.
 *
 * The root's entries are bullets (`└ • key: value`, then `  • key: value`); a
 * scalar root is one hooked row. A container whose one-line form fits
 * {@link INLINE} characters stays on its entry's row (`{a: 1, b: [2, 3]}`). A
 * larger one within `open` levels opens a subtree of `├─`/`└─` rows under its
 * `key [n]`/`key {n}` row; deeper, it folds to a preview on its row
 * (`(30) [{…}, {…}, …]`, `{name: "batch", args: {…}}`). A multi-line string
 * continues under its opening quote. Keys are muted, array indices dim and
 * right-aligned, strings `syntaxString`, numbers `syntaxNumber`, booleans and
 * null `syntaxKeyword`.
 *
 * Long arrays take few rows. Past {@link LIST} items, scalars pack ten to a
 * row (five when wider than {@link NARROW} cells), numbers right-aligned
 * (`10  70  77  84`), and booleans {@link STRIP} to a row as `■`/`□` in groups
 * of {@link GROUP}; a folded boolean array previews its counts and the runs of
 * its rarer value (`(69) 34 true, 35 false · true at 0‥12 14‥27`). A level of
 * more than {@link SPLIT} rows lists at most {@link FAN} index ranges of a
 * power of ten instead, each with a preview (`100‥199  [{…}, {…}, …]`); with
 * no pointer to open them, ranges stay folded here.
 */
import type { TspJsonProps } from "@oh-my-pi/pi-wire";
import type { Theme } from "../../theme/contract";
import { replaceTabs, truncate, visibleWidth } from "../../text/width";
import { type Block, definePainter } from "../paint";

/** Characters a container's one-line form may take to stay on its entry's row. */
const INLINE = 60;
/** Characters of a folded container's or a range's preview before `…`. */
const PREVIEW = 100;
/** Characters a container nested in a preview may take before it reads `{…}`. */
const NESTED = 20;
/** Characters of a string kept in a preview. */
const PREVIEW_STRING = 40;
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

/** How much of a JSON value {@link jsonLines} lays out. */
export interface JsonLimits {
	/**
	 * Levels of containers too wide for one row that open below the root's
	 * entries (default 0); deeper ones fold to a preview.
	 */
	readonly open?: number;
	/** Rows at most; the rest is cut. */
	readonly rows?: number;
	/** Cells of a scalar, and of each line of a multi-line string, before `…`. */
	readonly scalar?: number;
	/** Root keys left out. */
	readonly hidden?: readonly string[];
}

/** Theme colors of JSON text. */
type Style = "dim" | "muted" | "syntaxString" | "syntaxNumber" | "syntaxKeyword";
/** Text in a theme color, or plain. */
type Run = [text: string, style?: Style];
/** A part of a row's tree gutter the theme's symbols draw. */
type Glyph = "hook" | "hookPad" | "bullet" | "bulletPad" | "branch" | "last" | "rail" | "gap";
/** A row's gutter: glyphs, and runs of that many spaces. */
type Lead = readonly (Glyph | number)[];

/** One laid-out row: its gutter and its text. */
export interface JsonLine {
	readonly lead: Lead;
	readonly runs: Run[];
}

/** {@link jsonLines}' rows, and whether {@link JsonLimits.rows} cut any. */
export interface JsonLayout {
	readonly lines: JsonLine[];
	readonly cut: boolean;
}

/** A tree entry: its row, and what follows it. */
interface Entry {
	readonly runs: Run[];
	/** A multi-line string's raw lines (the first already on the row), continued `indent` cells past the gutter. */
	readonly text?: { readonly lines: readonly string[]; readonly indent: number };
	/** The entries listed below an open container. */
	readonly kids?: Entry[];
}

/** The {@link JsonLimits} entries are built under. */
interface Bounds {
	readonly open: number;
	readonly scalar: number;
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
	/** Level of the items, for `open`. */
	readonly level: number;
	readonly bounds: Bounds;
}

/** A one-line form being built: runs merged by color within a `max`-character budget. */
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

	/** Appends `value` whole; false once the line passes its budget (the line is then spoilt). */
	whole(value: unknown): boolean {
		if (!isContainer(value)) this.push(...scalar(value));
		else if (Array.isArray(value)) {
			this.push("[", "muted");
			for (let i = 0; i < value.length; i++) {
				if (i > 0) this.push(", ", "muted");
				if (!this.whole(value[i])) return false;
			}
			this.push("]", "muted");
		} else {
			this.push("{", "muted");
			let first = true;
			for (const key in value) {
				this.push(`${first ? "" : ", "}${inlineKey(key)}: `, "muted");
				first = false;
				if (!this.whole(value[key])) return false;
			}
			this.push("}", "muted");
		}
		return this.#len <= this.max;
	}

	/** Before a preview's entry `i`: its separator, or `…` and false once past the budget. */
	more(i: number): boolean {
		if (i > 0) this.push(", ", "muted");
		if (this.#len <= this.max) return true;
		this.push("…", "muted");
		return false;
	}

	/** Appends a value nested in a preview: whole when short, `{…}`/`[…]` for a longer container, a long string cut. */
	nested(value: unknown): void {
		if (isContainer(value)) {
			const inner = new Line(NESTED);
			if (inner.whole(value)) for (const [text, style] of inner.runs) this.push(text, style);
			else this.push(Array.isArray(value) ? "[…]" : "{…}", "muted");
		} else if (typeof value === "string") this.push(JSON.stringify(truncate(value, PREVIEW_STRING)), "syntaxString");
		else this.push(...scalar(value));
	}

	/** Appends a folded container's preview; arrays lead with their length, a strip's continuing with its counts. */
	preview(value: Record<string, unknown> | unknown[]): void {
		if (Array.isArray(value)) {
			this.push(`(${value.length}) `, "dim");
			if (strips(value)) this.bools(value, 0, value.length);
			else this.list(value, 0, value.length);
			return;
		}
		this.push("{", "muted");
		let i = 0;
		for (const key in value) {
			if (!this.more(i++)) break;
			this.push(`${inlineKey(key)}: `, "muted");
			this.nested(value[key]);
		}
		this.push("}", "muted");
	}

	/** Appends `items[lo..hi]` as a preview's list: `[a, b, …]`. */
	list(items: readonly unknown[], lo: number, hi: number): void {
		this.push("[", "muted");
		for (let i = lo; i < hi; i++) {
			if (!this.more(i - lo)) break;
			this.nested(items[i]);
		}
		this.push("]", "muted");
	}

	/**
	 * Appends the counts of the booleans `items[lo..hi]`, then the runs of the
	 * rarer value (`34 true, 35 false · true at 0‥12 14‥27 29`), `…` once the
	 * summary passes {@link PREVIEW} characters.
	 */
	bools(items: readonly unknown[], lo: number, hi: number): void {
		const start = this.#len;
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
			if (this.#len - start > PREVIEW) {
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

/** An object key in a one-line form: bare when ASCII word characters, `$` or `-`, else quoted. */
function inlineKey(key: string): string {
	return /^[\w$-]+$/.test(key) ? key : JSON.stringify(key);
}

/** One line of a multi-line string as a row shows it: tabs expanded, `\r` dropped, cut to `max` cells. */
function textLine(line: string, max: number): string {
	return truncate(replaceTabs(line.endsWith("\r") ? line.slice(0, -1) : line), max);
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

/** A container's entries at `level` (0: the root's), leaving out `hidden` keys. */
function entries(
	value: Record<string, unknown> | unknown[],
	level: number,
	bounds: Bounds,
	hidden?: readonly string[],
): Entry[] {
	if (Array.isArray(value)) {
		const digits = String(Math.max(0, value.length - 1)).length;
		return arrayEntries({ items: value, layout: layoutOf(value), digits, level, bounds });
	}
	const out: Entry[] = [];
	for (const key in value) if (!hidden?.includes(key)) out.push(entry([key, "muted"], value[key], level, bounds));
	return out;
}

/**
 * One entry: `key: value` with a container whole or (past `open` levels)
 * previewed, `key [n]` above the entries of a container that opens, or a
 * multi-line string's first line.
 */
function entry(key: Run, item: unknown, level: number, bounds: Bounds): Entry {
	if (isContainer(item)) {
		const whole = new Line(INLINE);
		if (whole.whole(item)) return { runs: [key, [": "], ...whole.runs] };
		if (level < bounds.open) {
			const kids = entries(item, level + 1, bounds);
			const size = Array.isArray(item) ? `[${item.length}]` : `{${kids.length}}`;
			return { runs: [key, [" "], [size, "dim"]], kids };
		}
		const preview = new Line(PREVIEW);
		preview.preview(item);
		return { runs: [key, [": "], ...preview.runs] };
	}
	if (typeof item === "string" && item.includes("\n")) {
		const lines = item.split("\n");
		const first = `"${textLine(lines[0]!, bounds.scalar)}`;
		return { runs: [key, [": "], [first, "syntaxString"]], text: { lines, indent: visibleWidth(key[0]) + 3 } };
	}
	const [text, style] = scalar(item);
	return { runs: [key, [": "], [truncate(text, bounds.scalar), style]] };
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
			out.push(entry([index, "dim"], a.items[start], a.level, a.bounds));
			continue;
		}
		const end = Math.min(start + unit, n);
		const line = new Line();
		line.push(`${index}  `, "dim");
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
		out.push({ runs: [[label, "dim"], ...preview.runs] });
	}
	return out;
}

/** The rows of `value`'s tree, theme-free: what {@link jsonRows} draws and the native measure counts. */
export function jsonLines(value: unknown, limits: JsonLimits = {}): JsonLayout {
	const bounds: Bounds = { open: limits.open ?? 0, scalar: limits.scalar ?? Number.POSITIVE_INFINITY };
	if (!isContainer(value)) {
		const [text, style] = scalar(value);
		return { lines: [{ lead: ["hook"], runs: [[truncate(text, bounds.scalar), style]] }], cut: false };
	}
	const max = limits.rows ?? Number.POSITIVE_INFINITY;
	const lines: JsonLine[] = [];
	let cut = false;
	/** `entry`'s rows after `lead`, what continues it after `below`. */
	const draw = (entry: Entry, lead: Lead, below: Lead): void => {
		if (lines.length >= max) {
			cut = true;
			return;
		}
		lines.push({ lead, runs: entry.runs });
		if (entry.text) {
			const rest = entry.text.lines.length - 1;
			const shown = Math.min(rest, Math.max(0, max - lines.length - 1));
			const pad: Lead = [...below, entry.text.indent];
			for (let i = 1; i <= shown; i++)
				lines.push({ lead: pad, runs: [[textLine(entry.text.lines[i]!, bounds.scalar), "syntaxString"]] });
			if (shown < rest) {
				cut = true;
				lines.push({ lead: pad, runs: [[`…(${rest - shown} more lines)"`, "dim"]] });
			} else lines.at(-1)!.runs.push(['"', "syntaxString"]);
		}
		if (!entry.kids) return;
		entry.kids.forEach((kid, i) => {
			const last = i === entry.kids!.length - 1;
			draw(kid, [...below, last ? "last" : "branch"], [...below, last ? "gap" : "rail"]);
		});
	};
	const top = entries(value, 0, bounds, limits.hidden);
	if (top.length === 0 && !limits.hidden)
		lines.push({ lead: ["hook"], runs: [[Array.isArray(value) ? "[]" : "{}", "muted"]] });
	top.forEach((entry, i) => draw(entry, [i === 0 ? "hook" : "hookPad", "bullet"], ["hookPad", "bulletPad"]));
	return { lines, cut };
}

/** `value`'s tree as themed rows, uncut to any width, and whether {@link JsonLimits.rows} cut it. */
export function jsonRows(theme: Theme, value: unknown, limits?: JsonLimits): { rows: string[]; cut: boolean } {
	const { lines, cut } = jsonLines(value, limits);
	const symbols = theme.symbols;
	const hook = symbols.symbol("tree.hook");
	const bullet = symbols.symbol("format.bullet");
	const glyphs: Record<Glyph, string> = {
		hook: `${theme.fg("dim", hook)} `,
		hookPad: " ".repeat(visibleWidth(hook) + 1),
		bullet: `${theme.fg("dim", bullet)} `,
		bulletPad: " ".repeat(visibleWidth(bullet) + 1),
		branch: `${theme.fg("dim", symbols.symbol("tree.branch"))} `,
		last: `${theme.fg("dim", symbols.symbol("tree.last"))} `,
		// The rails of open ancestors stay unstyled.
		rail: `${symbols.symbol("tree.vertical")}  `,
		gap: "   ",
	};
	const rows = lines.map(({ lead, runs }) => {
		let row = "";
		for (const part of lead) row += typeof part === "number" ? " ".repeat(part) : glyphs[part];
		for (const [text, style] of runs) row += style === undefined ? text : theme.fg(style, text);
		return row;
	});
	return { rows, cut };
}

definePainter("json", (node, cx): Block => {
	const props = node.props() as TspJsonProps;
	if (cx.width <= 0) return { rows: [] };
	const { rows } = jsonRows(cx.theme, props.value ?? null, { open: props.open ?? 0 });
	return { rows: rows.map(row => truncate(row, cx.width, cx.theme.symbols.ellipsis)) };
});
