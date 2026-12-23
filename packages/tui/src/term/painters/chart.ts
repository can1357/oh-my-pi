/**
 * `chart`: series drawn with block and braille glyphs.
 *
 * - `spark`: one row of eighth blocks (`▁`…`█`), one cell per value; a longer
 *   series is squeezed to the width by bucket means.
 * - `bars`: a column per value, `size` rows tall (`sm` 3, `md` 5, `lg` 8),
 *   filled in eighths; `marks` draw a dashed line where a bar leaves room.
 *   Bars of several series (entries with `values`) draw as horizontal rows,
 *   one per `labels` entry and series (grouped) or one per label (`stacked`),
 *   each value's written figure at its end.
 * - `line`/`area`: braille lines through each series over `labels` (at their
 *   `xValues` where given, log₁₀ under `xLog`), `size` rows tall (`sm` 5,
 *   `md` 8, `lg` 12), with the value axis (log₁₀ under `yLog`) on the left
 *   and the first and last labels under the plot.
 * - `scatter`: braille dots over its x and y ranges (`xLog`), one color per
 *   `group`.
 * - `heatmap`: one shaded cell per intensity (`░▒▓█`), row labels on the left
 *   and column labels above.
 *
 * Values run from `min` (default 0) to `max` (default the largest value or
 * mark); a value's `tone` colors its cell, else the chart's `token`. Series
 * of line, scatter and several-series bar charts take their `fg` or `token`,
 * else the theme's accent, success, warning, error, link and heading colors in
 * turn, and a marker each (`●` `■` `▲` `◆` `✚` `✱`) on their points (every
 * few points where they would crowd), before their grouped bars and in the
 * legend, so they stay apart without color; stacked segments and their legend
 * keys take `█▓▒░▚▞` instead. A bar without a value prints its written text
 * (`TIMEOUT`) in its place, a stacked row under its bar those of the parts it
 * lacks ({@link statusWords}). Labels, names, units and value texts print as
 * plain text on one line (controls and escape sequences dropped). Values
 * beyond what a domain can span draw nothing. Rows never exceed the width. A
 * `summary` follows as a muted line.
 */
import type { TspChartBar, TspChartPoint, TspChartProps, TspChartSeries, TspTone } from "@oh-my-pi/pi-wire";
import { formatBytes, formatNumber } from "@oh-my-pi/pi-utils";
import { singleLine, stripControl } from "../../text/sanitize";
import { padTo, truncate, visibleWidth, wrap } from "../../text/width";
import { fgSgr } from "../../theme/color";
import type { Theme } from "../../theme/contract";
import { type Block, definePainter, EMPTY_BLOCK } from "../paint";
import { styledText } from "./layout";

/** Eighth-block glyphs, lowest first. */
export const SPARK_LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

/** How {@link sparkline} draws values. */
export interface SparkOptions {
	/** Low end of the domain (default 0). */
	readonly min?: number;
	/** High end of the domain (default the largest value, at least `min`). */
	readonly max?: number;
	/** What a missing value draws (default a space). */
	readonly gap?: string;
	/** Style one glyph by its value and its share of the domain (0–1). */
	readonly style?: (glyph: string, value: number, fraction: number) => string;
}

/** A value that draws: finite. */
function present(value: number | null | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** The level glyph index of a share of the domain. */
function levelOf(fraction: number): number {
	return Math.min(SPARK_LEVELS.length - 1, Math.max(0, Math.floor(fraction * SPARK_LEVELS.length)));
}

/** The share of `[min, max]` `value` covers, clamped to 0–1 (0 when the domain is empty). */
function fractionOf(value: number, min: number, max: number): number {
	if (!(max > min)) return 0;
	return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

/** One row of eighth blocks, one per value; missing values (`undefined`, `null`, NaN) draw `gap`. */
export function sparkline(values: readonly (number | null | undefined)[], options: SparkOptions = {}): string {
	const min = options.min ?? 0;
	let max = options.max;
	if (max === undefined) {
		max = min;
		for (const value of values) if (present(value) && value > max) max = value;
	}
	const gap = options.gap ?? " ";
	let out = "";
	for (const value of values) {
		if (!present(value)) {
			out += gap;
			continue;
		}
		const fraction = fractionOf(value, min, max);
		const glyph = SPARK_LEVELS[levelOf(fraction)]!;
		out += options.style ? options.style(glyph, value, fraction) : glyph;
	}
	return out;
}

/** A timed sample. */
export interface SparkPoint {
	readonly at: number;
	readonly value: number;
}

/**
 * `points` between `since` and `now` (ms) as `width` buckets of equal time,
 * each the largest value that fell in it; empty buckets are `undefined`.
 */
export function peakBuckets(
	points: readonly SparkPoint[],
	since: number,
	now: number,
	width: number,
): (number | undefined)[] {
	const cells = Math.max(0, Math.floor(width));
	const out: (number | undefined)[] = Array.from({ length: cells }, () => undefined);
	const span = now - since;
	if (cells === 0 || !(span > 0)) return out;
	for (const point of points) {
		if (point.at < since || point.at > now) continue;
		const cell = Math.min(cells - 1, Math.floor(((point.at - since) / span) * cells));
		const held = out[cell];
		if (held === undefined || point.value > held) out[cell] = point.value;
	}
	return out;
}

type Series = readonly TspChartBar[];

/** Whether `series` holds line, area or several-series bar entries ({@link TspChartSeries}), not bar values. */
function isSeriesList(series: readonly TspChartBar[] | readonly TspChartSeries[]): series is readonly TspChartSeries[] {
	return series.length > 0 && "values" in series[0]!;
}

/** A bars/spark chart's one series ({@link TspChartBar}s); empty when its entries are several series. */
function barsOf(props: TspChartProps): Series {
	const series = props.series ?? [];
	return isSeriesList(series) ? [] : series;
}

/** The series of a line, area or several-series bar chart; empty when its entries are single values. */
function seriesOf(props: TspChartProps): readonly TspChartSeries[] {
	const series = props.series ?? [];
	return isSeriesList(series) ? series : [];
}

/** The series squeezed into `width` cells: each cell the largest of its share, with that value's tone. */
function fitSeries(series: Series, width: number): Series {
	if (series.length <= width) return series;
	const out: { value: number; tone?: TspTone }[] = [];
	for (let cell = 0; cell < width; cell++) {
		const start = Math.floor((cell * series.length) / width);
		const end = Math.max(start + 1, Math.floor(((cell + 1) * series.length) / width));
		let best = series[start]!;
		for (let i = start + 1; i < end; i++) if (series[i]!.value > best.value) best = series[i]!;
		out.push(best.tone === undefined ? { value: best.value } : { value: best.value, tone: best.tone });
	}
	return out;
}

/** The domain of a bars/spark chart. */
function domainOf(props: TspChartProps, series: Series): { min: number; max: number } {
	const min = props.min ?? 0;
	let max = props.max;
	if (max === undefined) {
		max = min;
		for (const item of series) if (present(item.value) && item.value > max) max = item.value;
		for (const mark of props.marks ?? []) if (mark.value > max) max = mark.value;
	}
	return { min, max };
}

function colorize(theme: Theme, props: TspChartProps, tone: TspTone | undefined, text: string): string {
	const style = tone ?? props.token;
	return style ? theme.style(style, text) : text;
}

const BAR_ROWS = { sm: 3, md: 5, lg: 8 } as const;

function paintSpark(props: TspChartProps, theme: Theme, width: number): string[] {
	const series = fitSeries(barsOf(props), width);
	const { min, max } = domainOf(props, series);
	let row = "";
	for (const item of series) {
		const glyph = present(item.value) ? SPARK_LEVELS[levelOf(fractionOf(item.value, min, max))]! : " ";
		row += colorize(theme, props, item.tone, glyph);
	}
	return [row];
}

function paintBars(props: TspChartProps, theme: Theme, width: number): string[] {
	const series = fitSeries(barsOf(props), width);
	if (series.length === 0) return [];
	const { min, max } = domainOf(props, series);
	const height = BAR_ROWS[props.size ?? "md"];
	const eighths = series.map(item =>
		present(item.value) ? Math.round(fractionOf(item.value, min, max) * height * 8) : 0,
	);
	const markRows = new Set(
		(props.marks ?? []).map(
			mark => height - 1 - Math.min(height - 1, Math.floor(fractionOf(mark.value, min, max) * height)),
		),
	);
	const rows: string[] = [];
	for (let row = 0; row < height; row++) {
		const floor = (height - 1 - row) * 8;
		let out = "";
		for (let i = 0; i < series.length; i++) {
			const fill = Math.min(8, Math.max(0, eighths[i]! - floor));
			if (fill === 0) out += markRows.has(row) ? theme.fg("muted", "┄") : " ";
			else out += colorize(theme, props, series[i]!.tone, SPARK_LEVELS[fill - 1]!);
		}
		rows.push(out);
	}
	return rows;
}

const SHADES = ["░", "▒", "▓", "█"] as const;

function paintHeatmap(props: TspChartProps, theme: Theme, width: number): string[] {
	const cells = props.cells ?? [];
	const labels = props.rows ?? [];
	const labelWidth = labels.reduce((widest, label) => Math.max(widest, visibleWidth(label)), 0);
	const lead = labelWidth > 0 ? labelWidth + 1 : 0;
	const columns = Math.max(0, width - lead);
	const rows: string[] = [];
	if (props.cols && props.cols.length > 0) {
		let head = "";
		for (const { at, label } of props.cols) {
			if (at < visibleWidth(head) || at >= columns) continue;
			head = padTo(head, at) + label;
		}
		rows.push(theme.fg("muted", " ".repeat(lead) + truncate(head, columns)));
	}
	cells.forEach((line, index) => {
		let out = labelWidth > 0 ? `${theme.fg("muted", padTo(labels[index] ?? "", labelWidth))} ` : "";
		for (const value of line.slice(0, columns)) {
			out += present(value)
				? colorize(
						theme,
						props,
						undefined,
						SHADES[Math.min(SHADES.length - 1, Math.floor(Math.min(1, Math.max(0, value)) * SHADES.length))]!,
					)
				: " ";
		}
		rows.push(out);
	});
	return rows;
}

// ── Several series: lines, scatter, grouped and stacked bars ────────────────

/** Theme colors series take in turn when they name none. */
const SERIES_TOKENS = ["accent", "success", "warning", "error", "mdLink", "mdHeading"] as const;
/** A marker per series: points and legend keys tell series apart without color. */
const MARKERS = ["●", "■", "▲", "◆", "✚", "✱"] as const;
/** Fills of stacked segments, apart without color. */
const FILLS = ["█", "▓", "▒", "░", "▚", "▞"] as const;
/** Partial cells of a horizontal bar, in eighths. */
const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const;
const LINE_ROWS = { sm: 5, md: 8, lg: 12 } as const;
/** Braille dot bits by column (0–1) and row (0–3) inside a cell. */
const BRAILLE_BITS = [
	[0x01, 0x02, 0x04, 0x40],
	[0x08, 0x10, 0x20, 0x80],
] as const;
/** Most labels a several-series bar chart lists before the rest are left out. */
const MAX_BAR_LABELS = 24;

/** How a series paints: by its `fg`, its `token`, or the theme's next series color; plain where the theme has no color. */
type Paint = (at: number, text: string) => string;

function seriesPaint(theme: Theme, series: readonly { fg?: string; token?: string }[]): Paint {
	if (!theme.has("accent")) return (_at, text) => text;
	return (at, text) => {
		const entry = series[at];
		if (entry?.fg) return `${fgSgr(entry.fg, theme.depth)}${text}\x1b[39m`;
		return theme.style(entry?.token ?? SERIES_TOKENS[at % SERIES_TOKENS.length], text);
	};
}

/**
 * `value` compact ({@link formatNumber}: three significant digits below a thousand, `K`, `M`, `B` above), in `unit`
 * (`$` leads, `%` `×` `°` attach, words follow a space). A tick `step` from its neighbours carries the decimals that
 * tell them apart (`88.01%`, `88.02%`). Seconds (`s`) read in the duration unit `magnitude` does (`8 h`, `35 min`):
 * the value's own size by default, an axis' largest tick to keep its labels in one unit.
 */
function valueText(value: number, unit: string | undefined, step?: number, magnitude = Math.abs(value)): string {
	if (unit === "s") {
		const [seconds, name] = durationUnit(magnitude);
		value /= seconds;
		if (step !== undefined) step /= seconds;
		unit = name;
	}
	const size = Math.abs(value);
	// A `B` or `iB` unit is a byte count: sizes read in decimal or binary units (`4.0MB`), as the table wrote them, a
	// tick between them (`10 ** 2.5` on a log axis) in whole bytes, and ticks closer than a tenth of their unit to the
	// decimals that tell them apart (`4.01MB`, `4.02MB`).
	if (unit === "B" || unit === "iB") {
		const bytes = formatBytes(Math.round(size), step, unit === "B" ? 1000 : 1024);
		return value < 0 ? `−${bytes}` : bytes;
	}
	const figure = figureText(size, step);
	const digits = value < 0 && figure !== "0" ? `−${figure}` : figure;
	if (!unit) return digits;
	const shown = plain(unit);
	if (/^[$€£¥]/.test(shown)) return digits.startsWith("−") ? `−${shown}${digits.slice(1)}` : `${shown}${digits}`;
	return /^[%×°]/.test(shown) ? `${digits}${shown}` : `${digits} ${shown}`;
}

/** Units durations read in: each one's length in seconds, its name and the least magnitude that reads in it. */
const DURATION_UNITS: readonly (readonly [seconds: number, name: string, from: number])[] = [
	[86_400, "d", 172_800],
	[3600, "h", 7200],
	[60, "min", 120],
	[1, "s", 1],
	[1e-3, "ms", 1e-3],
	[1e-6, "µs", 1e-6],
	[1e-9, "ns", 0],
];

/** The {@link DURATION_UNITS} entry `magnitude` seconds read in; zero reads in seconds. */
function durationUnit(magnitude: number): readonly [number, string, number] {
	// A sum's rounding error (`0.1 + 0.2 + 0.7`) does not drop it a unit.
	const size = Number(magnitude.toPrecision(12)) || 1;
	return DURATION_UNITS.find(([, , from]) => size >= from)!;
}

/** `size` (zero or above) as {@link valueText} writes it, ticks `step` apart told apart. */
function figureText(size: number, step: number | undefined): string {
	if (size === 0) return "0";
	const magnitude = Math.floor(Math.log10(size));
	// Rounded to `10 ** ⌊log₁₀ step⌋`, no two ticks `step` apart meet; past fifteen significant digits a double holds
	// no more (a constant `1e16` widens by a few units), so those ticks stay compact.
	const places = step !== undefined && step > 0 ? -Math.floor(Math.log10(step)) : undefined;
	const exact = places !== undefined && places + magnitude <= 14 ? places : undefined;
	// The compact form keeps two significant digits (`12K`); ticks closer than that print whole.
	if (size >= 1000)
		return exact !== undefined && exact > 1 - magnitude
			? `${Number(size.toFixed(Math.max(0, exact)))}`
			: formatNumber(size);
	// Three significant digits, more where the step needs them, at most two past it (a tick at `1e-18` reads `0`),
	// and never fewer than none: a stack's sum just under a thousand (`999.9999999999999`) logs as 3.
	const decimals =
		exact === undefined ? Math.max(0, 2 - magnitude) : Math.max(0, exact, Math.min(2 - magnitude, exact + 2));
	// Below a thousandth, decimals can run past what `toFixed` takes (`1e-120`): print it as written.
	return decimals > 100 ? `${Number(size.toPrecision(3))}` : formatNumber(size, decimals);
}

/** Table text (a name, label, unit or written value) as plain text on one row: controls and escapes dropped. */
function plain(text: string): string {
	return singleLine(stripControl(text));
}

/**
 * Legend lines: each series' glyph and name, on as many rows of `width` as they need (a name wider than a row is cut),
 * then `note` (scale notices, axis names) on the last of them, or on its own line when the keys leave no room for it.
 */
function legendRows(
	names: readonly string[],
	paint: Paint,
	width: number,
	note?: string,
	glyphs: readonly string[] = MARKERS,
): string[] {
	const rows: string[] = [];
	let out = "";
	let used = 0;
	const add = (text: string, size: number): void => {
		if (used && used + 2 + size > width) {
			rows.push(out);
			out = "";
			used = 0;
		}
		out += used ? `  ${text}` : text;
		used += (used ? 2 : 0) + size;
	};
	if (names.length >= 2)
		for (const [at, name] of names.entries()) {
			const key = truncate(`${glyphs[at % glyphs.length]} ${plain(name)}`, width);
			add(paint(at, key), visibleWidth(key));
		}
	if (note) {
		const shown = truncate(note, width);
		add(shown, visibleWidth(shown));
	}
	if (used) rows.push(out);
	return rows;
}

/** A grid of braille cells, each dot owned by the series drawn into it last; markers stand over cells. */
class BrailleCanvas {
	readonly #bits: Uint8Array;
	readonly #owner: Int16Array;
	readonly #marks = new Map<number, number>();
	constructor(
		readonly cols: number,
		readonly rows: number,
	) {
		this.#bits = new Uint8Array(cols * rows);
		this.#owner = new Int16Array(cols * rows).fill(-1);
	}
	get width(): number {
		return this.cols * 2;
	}
	get height(): number {
		return this.rows * 4;
	}
	dot(x: number, y: number, series: number): void {
		if (!(x >= 0 && y >= 0 && x < this.width && y < this.height)) return;
		const cell = (y >> 2) * this.cols + (x >> 1);
		this.#bits[cell]! |= BRAILLE_BITS[x & 1]![y & 3]!;
		this.#owner[cell] = series;
	}
	line(x0: number, y0: number, x1: number, y1: number, series: number): void {
		// A non-finite endpoint would never be reached.
		if (!(Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1))) return;
		const dx = Math.abs(x1 - x0);
		const dy = -Math.abs(y1 - y0);
		const sx = x0 < x1 ? 1 : -1;
		const sy = y0 < y1 ? 1 : -1;
		let error = dx + dy;
		for (;;) {
			this.dot(x0, y0, series);
			if (x0 === x1 && y0 === y1) return;
			const twice = 2 * error;
			if (twice >= dy) {
				error += dy;
				x0 += sx;
			}
			if (twice <= dx) {
				error += dx;
				y0 += sy;
			}
		}
	}
	/** Stand `series`' marker in the cell holding dot (`x`, `y`). */
	mark(x: number, y: number, series: number): void {
		if (!(x >= 0 && y >= 0 && x < this.width && y < this.height)) return;
		this.#marks.set((y >> 2) * this.cols + (x >> 1), series);
	}
	row(row: number, paint: Paint): string {
		let out = "";
		for (let col = 0; col < this.cols; col++) {
			const cell = row * this.cols + col;
			const marked = this.#marks.get(cell);
			if (marked !== undefined) out += paint(marked, MARKERS[marked % MARKERS.length]!);
			else if (this.#bits[cell]) out += paint(this.#owner[cell]!, String.fromCharCode(0x2800 + this.#bits[cell]!));
			else out += " ";
		}
		return out;
	}
}

/** A value axis: the plot's rows with labels at the top, middle and bottom, beside the canvas. */
function plotRows(
	canvas: BrailleCanvas,
	paint: Paint,
	theme: Theme,
	ticks: readonly [string, string, string],
	axisWidth: number,
): string[] {
	const rows: string[] = [];
	const middle = (canvas.rows - 1) >> 1;
	for (let row = 0; row < canvas.rows; row++) {
		const tick = row === 0 ? ticks[0] : row === canvas.rows - 1 ? ticks[2] : row === middle ? ticks[1] : "";
		const rail = tick ? "┤" : "│";
		const pad = " ".repeat(Math.max(0, axisWidth - visibleWidth(tick)));
		rows.push(`${theme.fg("muted", `${pad}${tick} ${rail}`)}${canvas.row(row, paint)}`);
	}
	rows.push(theme.fg("muted", `${" ".repeat(axisWidth + 1)}└${"─".repeat(canvas.cols)}`));
	return rows;
}

/** `first` at the left of `width` cells, `last` at the right, and `middle` centered on cell `middle.at` where all three fit. */
function spreadLabels(width: number, first: string, last: string, middle?: { text: string; at: number }): string {
	const left = truncate(plain(first), Math.max(0, Math.floor(width / 2) - 1));
	const right = truncate(plain(last), Math.max(0, width - visibleWidth(left) - 1));
	let out = padTo(left, width - visibleWidth(right)) + right;
	if (middle) {
		const text = plain(middle.text);
		const size = visibleWidth(text);
		const at = middle.at - (size >> 1);
		if (at > visibleWidth(left) + 1 && at + size < width - visibleWidth(right) - 1)
			out = padTo(left, at) + text + padTo("", width - visibleWidth(right) - at - size) + right;
	}
	return out;
}

/**
 * The domain of `values` on a linear or log₁₀ scale: `[low, high]` with room, or undefined when nothing draws.
 * A linear axis spans zero where `zero` (bars and lines measure from it); otherwise it fits the values with a
 * twentieth of their span to spare on each side (a scatter's tradeoffs sit far from zero).
 */
function scaleDomain(
	values: readonly number[],
	log: boolean,
	zero: boolean,
	min?: number,
	max?: number,
): [number, number] | undefined {
	const scaled = values.flatMap(value => (log ? (value > 0 ? [Math.log10(value)] : []) : [value]));
	if (scaled.length === 0) return undefined;
	let low = min !== undefined ? (log ? Math.log10(min) : min) : Math.min(...scaled);
	let high = max !== undefined ? (log ? Math.log10(max) : max) : Math.max(...scaled);
	if (log) {
		low = Math.floor(low);
		high = Math.ceil(high);
	} else if (zero) {
		if (min === undefined) low = Math.min(0, low);
		if (max === undefined) high = Math.max(0, high);
	} else if (high > low) {
		const room = (high - low) / 20;
		if (min === undefined) low -= room;
		if (max === undefined) high += room;
	}
	// A constant domain widens by an amount its magnitude can hold (`1e16 + 1` is `1e16`).
	if (!(high > low)) high = low + Math.max(1, Math.abs(low) * Number.EPSILON * 8);
	// Values spanning past the largest double (`-1e308` to `1e308`) leave no domain to place them in.
	return Number.isFinite(high - low) ? [low, high] : undefined;
}

function paintLine(props: TspChartProps, theme: Theme, width: number): string[] {
	const series = seriesOf(props);
	const labels = props.labels ?? [];
	const count = Math.max(labels.length, ...series.map(entry => entry.values.length));
	const log = props.yLog === true;
	const domain = scaleDomain(
		series.flatMap(entry => entry.values.filter(present)),
		log,
		true,
		props.min,
		props.max,
	);
	if (series.length === 0 || count === 0 || !domain) return [];
	const [low, high] = domain;
	const unscale = (at: number): number => (log ? 10 ** at : at);
	// Linear ticks print to the decimals their spacing needs, in one unit; log ones are whole decades and the one
	// between, each in its own.
	const step = log ? undefined : (high - low) / 2;
	const magnitude = log ? undefined : Math.max(Math.abs(low), Math.abs(high));
	const ticks: [string, string, string] = [
		valueText(unscale(high), props.unit, step, magnitude),
		valueText(unscale((low + high) / 2), props.unit, step, magnitude),
		valueText(unscale(low), props.unit, step, magnitude),
	];
	const axisWidth = Math.max(...ticks.map(tick => visibleWidth(tick)));
	const cols = width - axisWidth - 2;
	if (cols < 4) return [];
	const canvas = new BrailleCanvas(cols, LINE_ROWS[props.size ?? "md"]);
	const xLog = props.xLog === true;
	// Each point's x cell: at its `xValues` position where given (log₁₀ under `xLog`), else evenly by index.
	const positions = Array.from({ length: count }, (_, at) => {
		if (!props.xValues) return at;
		const x = props.xValues[at];
		return present(x) && !(xLog && x <= 0) ? (xLog ? Math.log10(x) : x) : Number.NaN;
	});
	const placed = positions.filter(Number.isFinite);
	// The x span goes through `scaleDomain`'s guard too: one no double can hold (`-1e308 … 1e308`) draws nothing.
	const xDomain = scaleDomain(placed, false, false, Math.min(...placed), Math.max(...placed));
	if (!xDomain) return [];
	const [xLow, xHigh] = xDomain;
	const xAt = positions.map(position =>
		Number.isFinite(position) ? Math.round(((position - xLow) / (xHigh - xLow)) * (canvas.width - 1)) : Number.NaN,
	);
	const yOf = (value: number): number =>
		Math.round(((high - (log ? Math.log10(value) : value)) / (high - low)) * (canvas.height - 1));
	// A point draws where its value is present (above zero on a log axis) and its x is known.
	const drawn = (value: number | null | undefined, at: number): value is number =>
		present(value) && !(log && value <= 0) && Number.isFinite(xAt[at]);
	// A lone series' area fills every dot column under it toward zero (a log axis's floor), from above or below it,
	// on every second dot row.
	const area = props.kind === "area" && series.length === 1;
	const base = log ? canvas.height - 1 : Math.min(canvas.height - 1, Math.max(0, yOf(0)));
	const fill = (x: number, top: number, index: number): void => {
		const toward = base >= top ? 2 : -2;
		for (let y = top + toward; toward > 0 ? y <= base : y >= base; y += toward) canvas.dot(x, y, index);
	};
	for (const [index, entry] of series.entries()) {
		let previous: [number, number] | undefined;
		for (let at = 0; at < count; at++) {
			const value = entry.values[at];
			if (!drawn(value, at)) {
				previous = undefined;
				continue;
			}
			const point: [number, number] = [xAt[at]!, Math.min(canvas.height - 1, Math.max(0, yOf(value)))];
			if (previous) canvas.line(previous[0], previous[1], point[0], point[1], index);
			else canvas.dot(point[0], point[1], index);
			if (area && previous && previous[0] !== point[0]) {
				// Across the segment, each column fills from where the line crosses it.
				const [x0, y0] = previous;
				const dir = point[0] > x0 ? 1 : -1;
				for (let x = x0 + dir; x !== point[0] + dir; x += dir)
					fill(x, Math.round(y0 + ((point[1] - y0) * (x - x0)) / (point[0] - x0)), index);
			} else if (area) fill(point[0], point[1], index);
			previous = point;
		}
	}
	// Markers stand on every point while points sit two cells apart, else on every few points and each series'
	// last, so every trace stays identifiable without color.
	const stride = Math.max(1, Math.ceil((2 * count) / cols));
	for (const [index, entry] of series.entries()) {
		let last = count - 1;
		while (last >= 0 && !drawn(entry.values[last], last)) last--;
		for (let at = 0; at <= last; at++) {
			const value = entry.values[at];
			if ((at % stride === 0 || at === last) && drawn(value, at))
				canvas.mark(xAt[at]!, Math.min(canvas.height - 1, Math.max(0, yOf(value))), index);
		}
	}
	const paint = seriesPaint(theme, series);
	const rows: string[] = [];
	const notes = [log && "log scale", xLog && "log x"].filter(Boolean).join(" · ");
	const note = notes ? theme.fg("muted", notes) : undefined;
	rows.push(
		...legendRows(
			series.map((entry, at) => entry.label ?? `${at + 1}`),
			paint,
			width,
			note,
		),
	);
	rows.push(...plotRows(canvas, paint, theme, ticks, axisWidth));
	if (labels.length > 0) {
		const center = (labels.length - 1) >> 1;
		// The middle label stands under its own point, one cell in from the axis corner.
		const middle = labels.length >= 3 ? { text: labels[center]!, at: (xAt[center]! >> 1) + 1 } : undefined;
		// The end labels are the points plotted leftmost and rightmost, which numeric x may put in any table order.
		let left = xAt.findIndex(Number.isFinite);
		let right = xAt.findLastIndex(Number.isFinite);
		for (const [at, x] of xAt.entries()) {
			if (x < xAt[left]!) left = at;
			if (x > xAt[right]!) right = at;
		}
		const axis = spreadLabels(cols + 1, labels[left] ?? "", labels[right] ?? "", middle);
		rows.push(theme.fg("muted", " ".repeat(axisWidth + 1) + axis));
	}
	return rows;
}

function paintScatter(props: TspChartProps, theme: Theme, width: number): string[] {
	const log = props.xLog === true;
	const points = (props.points ?? []).filter(
		(point: TspChartPoint) => present(point.x) && present(point.y) && (!log || point.x > 0),
	);
	const xDomain = scaleDomain(
		points.map(point => point.x),
		log,
		false,
	);
	const yDomain = scaleDomain(
		points.map(point => point.y),
		false,
		false,
	);
	if (!xDomain || !yDomain) return [];
	const groups: string[] = [];
	const groupOf = (point: TspChartPoint): number => {
		const name = point.group ?? "";
		const at = groups.indexOf(name);
		return at >= 0 ? at : groups.push(name) - 1;
	};
	const [yLow, yHigh] = yDomain;
	const yStep = (yHigh - yLow) / 2;
	const yMagnitude = Math.max(Math.abs(yLow), Math.abs(yHigh));
	const ticks: [string, string, string] = [
		valueText(yHigh, props.yUnit, yStep, yMagnitude),
		valueText((yLow + yHigh) / 2, props.yUnit, yStep, yMagnitude),
		valueText(yLow, props.yUnit, yStep, yMagnitude),
	];
	const axisWidth = Math.max(...ticks.map(tick => visibleWidth(tick)));
	const cols = width - axisWidth - 2;
	if (cols < 4) return [];
	const canvas = new BrailleCanvas(cols, LINE_ROWS[props.size ?? "md"]);
	const [xLow, xHigh] = xDomain;
	for (const point of points) {
		const x = Math.round((((log ? Math.log10(point.x) : point.x) - xLow) / (xHigh - xLow)) * (canvas.width - 1));
		const y = Math.round(((yHigh - point.y) / (yHigh - yLow)) * (canvas.height - 1));
		canvas.mark(x, y, groupOf(point));
	}
	const paint = seriesPaint(theme, []);
	const names = groups.length >= 2 ? groups.map(name => name || "other") : [];
	const axes = [props.xLabel && `x ${plain(props.xLabel)}`, props.yLabel && `y ${plain(props.yLabel)}`, log && "log x"]
		.filter(Boolean)
		.join(" · ");
	const rows: string[] = [];
	rows.push(...legendRows(names, paint, width, axes ? theme.fg("muted", axes) : undefined));
	rows.push(...plotRows(canvas, paint, theme, ticks, axisWidth));
	const unscale = (at: number): number => (log ? 10 ** at : at);
	// A linear x axis prints its ends to the decimals their span needs; a log one's are whole decades.
	const xStep = log ? undefined : xHigh - xLow;
	const xMagnitude = log ? undefined : Math.max(Math.abs(xLow), Math.abs(xHigh));
	const axis = spreadLabels(
		cols + 1,
		valueText(unscale(xLow), props.xUnit, xStep, xMagnitude),
		valueText(unscale(xHigh), props.xUnit, xStep, xMagnitude),
	);
	rows.push(theme.fg("muted", `${" ".repeat(axisWidth + 1)}${axis}`));
	return rows.map(row => truncate(row, width));
}

/**
 * The status words standing in for values of one row, each after the names it stands for (`Failed, Skipped OOM`) unless
 * every part shares it (`OOM`); empty when no part has one.
 */
export function statusWords(parts: readonly { readonly name: string; readonly word: string | undefined }[]): string {
	const words: string[] = [];
	for (const [word, named] of Map.groupBy(parts, part => part.word))
		if (word) words.push(named.length === parts.length ? word : `${named.map(part => part.name).join(", ")} ${word}`);
	return words.join(" · ");
}

/** A horizontal bar `cells` long (fractional cells in eighths). */
function barCells(cells: number): string {
	const eighths = Math.max(0, Math.round(cells * 8));
	return "█".repeat(eighths >> 3) + EIGHTHS[eighths & 7];
}

function paintBarRows(props: TspChartProps, theme: Theme, width: number): string[] {
	const series = seriesOf(props);
	const total = Math.max(props.labels?.length ?? 0, ...series.map(e => e.values.length));
	const count = Math.min(MAX_BAR_LABELS, total);
	if (series.length === 0 || count === 0) return [];
	const stacked = props.stacked === true && series.length > 1;
	const paint = seriesPaint(theme, series);
	const value = (entry: TspChartSeries, at: number): number => {
		const raw = entry.values[at];
		return present(raw) ? Math.max(0, raw) : 0;
	};
	const totals = Array.from({ length: count }, (_, at) =>
		stacked ? series.reduce((sum, entry) => sum + value(entry, at), 0) : Math.max(...series.map(e => value(e, at))),
	);
	const max = props.max ?? Math.max(...totals);
	const text = (entry: TspChartSeries, at: number): string => {
		const raw = entry.values[at];
		const written = entry.texts?.[at];
		if (written != null) return plain(written);
		return present(raw) ? valueText(raw, props.unit) : "";
	};
	const figures = stacked
		? totals.map(total => valueText(total, props.unit))
		: series.flatMap(entry =>
				Array.from({ length: count }, (_, at) => (present(entry.values[at]) ? text(entry, at) : "")),
			);
	const figureWidth = Math.max(0, ...figures.map(figure => visibleWidth(figure)));
	const labels = Array.from({ length: count }, (_, at) => plain(props.labels?.[at] ?? ""));
	const labelWidth = Math.min(Math.floor(width * 0.3), Math.max(0, ...labels.map(label => visibleWidth(label))));
	// Bars of several series each start with their series' marker.
	const marked = !stacked && series.length > 1;
	const room = width - labelWidth - 1 - (marked ? 2 : 0) - (figureWidth > 0 ? figureWidth + 1 : 0);
	if (room < 4) return [];
	const rows: string[] = [];
	rows.push(
		...legendRows(
			series.map((entry, at) => entry.label ?? `${at + 1}`),
			paint,
			width,
			undefined,
			stacked ? FILLS : MARKERS,
		),
	);
	for (let at = 0; at < count; at++) {
		const label = theme.fg("muted", padTo(truncate(labels[at]!, labelWidth), labelWidth));
		if (stacked) {
			// The status words (`TIMEOUT`) of the parts the row lacks: under its total, which leaves them out, or in place
			// of the bar where it holds none.
			const words = statusWords(
				series.map((entry, index) => ({
					name: plain(entry.label ?? `${index + 1}`),
					word: present(entry.values[at]) ? undefined : text(entry, at),
				})),
			);
			const notes = words ? wrap(words, width - labelWidth - 1).map(row => theme.fg("muted", row)) : [];
			const indent = " ".repeat(labelWidth + 1);
			if (!series.some(entry => present(entry.values[at]))) {
				rows.push(...notes.map((row, line) => (line === 0 ? `${label} ${row}` : indent + row)));
				continue;
			}
			let bar = "";
			let drawn = 0;
			let end = 0;
			for (const [index, entry] of series.entries()) {
				// A part's length is its share of `max` (no reciprocal of a tiny `max` overflows), and no bar runs
				// past the room, whatever a fixed `max` or a sum near the largest double makes of the parts.
				end = Math.min(room, end + fractionOf(value(entry, at), 0, max) * room);
				const cells = Math.round(end) - drawn;
				if (cells <= 0) continue;
				bar += paint(index, FILLS[index % FILLS.length]!.repeat(cells));
				drawn += cells;
			}
			rows.push(`${label} ${bar} ${theme.fg("muted", figures[at]!)}`, ...notes.map(row => indent + row));
			continue;
		}
		let lead = label;
		for (const [index, entry] of series.entries()) {
			const figure = text(entry, at);
			if (!present(entry.values[at]) && !figure) continue;
			const marker = marked ? `${paint(index, MARKERS[index % MARKERS.length]!)} ` : "";
			const bar = barCells(fractionOf(value(entry, at), 0, max) * room);
			rows.push(`${lead} ${marker}${bar ? `${paint(index, bar)} ` : ""}${theme.fg("muted", figure)}`);
			lead = " ".repeat(labelWidth);
		}
	}
	if (total > count) rows.push(theme.fg("muted", `… ${total - count} more`));
	return rows.map(row => truncate(row, width));
}

definePainter("chart", (node, cx): Block => {
	const props = node.props() as TspChartProps;
	const width = Math.max(1, cx.width);
	const rows =
		props.kind === "spark"
			? paintSpark(props, cx.theme, width)
			: props.kind === "bars"
				? seriesOf(props).length > 0
					? paintBarRows(props, cx.theme, width)
					: paintBars(props, cx.theme, width)
				: props.kind === "line" || props.kind === "area"
					? paintLine(props, cx.theme, width).map(row => truncate(row, width))
					: props.kind === "scatter"
						? paintScatter(props, cx.theme, width)
						: paintHeatmap(props, cx.theme, width);
	if (props.summary !== undefined)
		rows.push(truncate(cx.theme.fg("muted", styledText(cx.theme, props.summary)), width));
	return rows.length === 0 ? EMPTY_BLOCK : { rows };
});
