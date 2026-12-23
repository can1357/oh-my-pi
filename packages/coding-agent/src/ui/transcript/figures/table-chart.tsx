/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A Markdown table's chart: the table's numbers planned into a chart (the
 * local planner's guess), drawn as SVG and rastered like any figure. Tables
 * without a chart draw nothing; neither does a chart without room for
 * {@link CHART_MIN_ROWS} rows. Terminals that show no images get the chart in
 * text cells instead ({@link TextChart}).
 *
 * Terminal look: `src/ui/styles/figures/figure.ts` (`omp.figure.chart`).
 */
import { computed, effect, type JSXNode, type Reactive, read, untrack } from "@oh-my-pi/pi-tui";
import { lexMarkdown, type Tokens } from "@oh-my-pi/pi-tui/text/markdown/lexer";
import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspChartProps } from "@oh-my-pi/pi-wire";
import { buildChart, type ChartSeries, type ChartSpec, planChart, spreadOf } from "../../../auto-graph/chart-plan";
import { renderChartSvg } from "../../../auto-graph/chart-svg";
import { analyzeTable } from "../../../auto-graph/table-data";
import { holdSettle } from "../../shell/transcript";
import { figurePalette } from "./svg";
import { type FigureOptions, RasterImage, SvgRaster } from "./svg-figure";

/** Most series a text chart tells apart (one color and marker each). */
const TEXT_SERIES = 6;
/** Spread (largest over smallest positive value) from which a text line chart reads on a log axis. */
const TEXT_LOG_SPREAD = 1000;

/**
 * A size whose own figure is in binary units: `8 MiB`, a lower bound (`8+ GiB`), or a bare `du -h` magnitude (`8M`),
 * which counts powers of 1024. The unit is the first number's, not that of an error after it (`8 GB ± 3 MiB`).
 */
const BINARY_SIZE = /^\D*\d[\d\s.,'’_]*(?:e[+-]?\d+)?\+?\s*[KMGTP](?:iB)?\b/i;

/**
 * The unit a text chart prints values of `series`, written as `texts`, in: its currency or rate unit, `%`, `B` or `iB`
 * (sizes the table wrote in decimal or binary units), `×`, or seconds.
 */
function textUnit(
	series: Pick<ChartSeries, "dim" | "unit"> | undefined,
	texts: readonly (string | undefined)[],
): string | undefined {
	if (!series) return undefined;
	if (series.dim === "currency" || series.dim === "rate") return series.unit || undefined;
	if (series.dim === "percent") return "%";
	if (series.dim === "bytes") return texts.some(text => text && BINARY_SIZE.test(text)) ? "iB" : "B";
	if (series.dim === "ratio") return "×";
	return series.dim === "duration" ? "s" : undefined;
}

/**
 * Kinds whose encoding survives text cells: lengths from zero (bars, grouped and stacked bars, histograms, parts of a
 * whole, a heatmap's cells on one scale), lines through ordered steps and tradeoff dots. The rest (positions off
 * zero, intervals, targets, signed moves, panels or columns on scales of their own, single figures, days, flows)
 * keep the table alone.
 */
const TEXT_FORM: Partial<Record<ChartSpec["kind"], true>> = {
	bar: true,
	grouped: true,
	stacked: true,
	histogram: true,
	share: true,
	treemap: true,
	heatmap: true,
	line: true,
	scatter: true,
};

/**
 * `spec` as the props of a `chart` node drawn in text cells: a line chart as
 * braille lines (at its numeric x where it has one; on a log axis where every
 * value is positive and they span {@link TEXT_LOG_SPREAD}×), a scatter as
 * dots, a stacked chart as stacked bars and the other kinds as grouped
 * horizontal bars, each series in its figure color (`theme`'s
 * {@link figurePalette}); undefined where text would change what the table
 * measures: kinds outside {@link TEXT_FORM}, stacks and histograms shown as
 * shares of a total, stacks with a stated whole, heatmap columns or rows
 * shaded on scales of their own, `a–b` intervals on either axis, series of
 * unlike units (one bar scale would flatten the small ones), negative bars,
 * more than {@link TEXT_SERIES} series.
 */
export function textChartProps(spec: ChartSpec, theme: Theme): TspChartProps | undefined {
	const { kind, series, categories, x } = spec;
	if (!TEXT_FORM[kind] || series.length > TEXT_SERIES) return undefined;
	// A stack's shares of its own total, a stated whole its parts do not fill, and columns or rows shaded on scales of
	// their own would turn into raw lengths on one scale; a histogram's shares would replace the table's counts with
	// percentages no line explains.
	if (
		spec.normalized ||
		(kind === "stacked" && spec.whole) ||
		(kind === "heatmap" && spec.shading !== undefined && spec.shading !== "shared")
	)
		return undefined;
	if (x?.intervals || series.some(entry => entry.points.some(point => point?.upper !== undefined))) return undefined;
	if (new Set(series.map(entry => `${entry.dim}:${entry.unit}`)).size > 1) return undefined;
	const palette = figurePalette(theme);
	const unit = textUnit(
		series[0],
		series.flatMap(entry => entry.points.map(point => point?.text)),
	);
	if (kind === "scatter" && x) {
		const points = categories.flatMap((label, at) => {
			const y = series[0]?.points[at]?.value;
			return y === undefined ? [] : [{ x: x.values[at]!, y, label }];
		});
		return {
			kind: "scatter",
			points,
			xLabel: x.name,
			yLabel: series[0]?.name,
			xUnit: textUnit(x, x.texts),
			yUnit: unit,
		};
	}
	const entries = series.map((entry, at) => ({
		label: entry.name,
		fg: palette[`c${(at % TEXT_SERIES) + 1}`],
		values: entry.points.map(point => point?.value ?? null),
		// A bar without a value prints the status word (`TIMEOUT`) its cell holds instead.
		texts: entry.points.map((point, at) => (point ? point.text : entry.notes[at]) || null),
	}));
	if (kind === "line") {
		const measured = entries.flatMap(entry => entry.values.filter(value => value !== null));
		return {
			kind: "line",
			labels: categories,
			series: entries,
			unit,
			yLog: spreadOf(measured) >= TEXT_LOG_SPREAD,
			xValues: x?.values,
			xLog: x !== undefined && spreadOf(x.values) >= TEXT_LOG_SPREAD,
		};
	}
	if (series.some(entry => entry.points.some(point => point && point.value < 0))) return undefined;
	return { kind: "bars", labels: categories, series: entries, unit, stacked: kind === "stacked" };
}

/**
 * The status words of a line's or scatter's rows that place no point (`beta: OOM`), after the names of the measures they
 * stand in where the row's other measures, a scatter's x among them, do not share them (`beta: Latency OOM`); bars print
 * theirs in their own rows ({@link textChartProps}).
 */
function unplottedNotes({ kind, series, categories, x }: ChartSpec): string {
	if (kind !== "line" && kind !== "scatter") return "";
	const measures = x?.notes ? [{ name: x.name, notes: x.notes }, ...series] : series;
	return categories
		.flatMap((name, at) => {
			const notes: string[] = [];
			for (const [note, entries] of Map.groupBy(measures, entry => entry.notes[at])) {
				if (!note) continue;
				notes.push(
					entries.length === measures.length ? note : `${entries.map(entry => entry.name).join(", ")} ${note}`,
				);
			}
			return notes.length ? [`${name}: ${notes.join(" · ")}`] : [];
		})
		.join("   ");
}

/** A line of text beside a text chart, in `style`: table and planner text, so controls and line breaks are dropped. */
function chartLine(text: string | undefined, style: string): JSXNode {
	return text ? <text spans={[{ s: style, t: singleLine(stripControl(text)) }]} /> : undefined;
}

/**
 * A planned chart in text cells, for terminals that show no images, under its title and over its unplotted rows' notes
 * and its caption; its role's painter drops those lines where the chart itself draws nothing. A chart text cannot draw
 * leaves an empty placeholder, so the prose split around its table stays a paragraph apart, as around a raster chart. A
 * smart pick still on its way holds the block's settling, as a raster chart does, so the chart is not left out of
 * scrollback.
 */
export function TextChart(props: {
	readonly spec: Reactive<ChartSpec | Promise<void> | undefined>;
	readonly nodeKey?: string;
}): JSXNode {
	const pending = computed(() => read(props.spec) instanceof Promise);
	holdSettle(pending);
	const chart = computed(() => {
		const spec = read(props.spec);
		return spec && !(spec instanceof Promise) ? textChartProps(spec, currentTheme()) : undefined;
	});
	return () => {
		if (pending()) return <text key={props.nodeKey} role="omp.figure.chart.pending" />;
		const spec = read(props.spec);
		if (!spec || spec instanceof Promise) return undefined;
		const shown = chart();
		return (
			<col key={props.nodeKey} role="omp.figure.chart.text">
				{shown && [
					chartLine(spec.title, "strong"),
					<chart {...shown} />,
					chartLine(unplottedNotes(spec), "muted"),
					chartLine(spec.caption, "muted"),
				]}
			</col>
		);
	};
}

/** Fewest rows a chart is drawn in. */
export const CHART_MIN_ROWS = 3;

/** Terminal facts of a chart raster. */
export type ChartTerm = {
	/** Inside a reply's Markdown: no blank row of its own, and nothing where images cannot be drawn. */
	readonly inline: boolean;
};

/** The chart SVG of the first table in `markdown`, or undefined when it has none worth drawing. */
export function tableChartSvg(markdown: string): string | undefined {
	const table = lexMarkdown(markdown).find((token): token is Tokens.Table => token.type === "table");
	if (!table) return undefined;
	const analysis = analyzeTable(
		table.header.map(cell => cell.text),
		table.rows.map(row => row.map(cell => cell.text)),
	);
	const plan = planChart(analysis);
	const spec = plan ? buildChart(analysis, plan) : undefined;
	return spec ? renderChartSvg(spec) : undefined;
}

/** See the module docs. */
export function TableChart(
	props: { readonly markdown: Reactive<string>; readonly inline?: boolean } & FigureOptions,
): JSXNode {
	const source = computed(() => tableChartSvg(read(props.markdown)));
	return (
		<ChartFigure
			source={source}
			inline={props.inline}
			cell={props.cell}
			maxRows={props.maxRows}
			theme={props.theme}
		/>
	);
}

/** Rasterize a planned chart; an inline chart keeps later prose live until it can draw. */
export function ChartFigure(
	props: {
		readonly source: Reactive<string | Promise<void> | undefined>;
		readonly inline?: boolean;
		readonly nodeKey?: string;
	} & FigureOptions,
): JSXNode {
	const raster = new SvgRaster(props);
	const source = computed(() => {
		const rows = read(props.maxRows);
		return rows === undefined || rows >= CHART_MIN_ROWS ? read(props.source) : undefined;
	});
	const pending = computed(() => {
		const svg = source();
		return svg instanceof Promise || (svg !== undefined && raster.state().status === "pending");
	});
	holdSettle(pending);
	effect(() => {
		const svg = source();
		if (typeof svg === "string") untrack(() => raster.update(svg, true));
	});
	const term: ChartTerm = { inline: props.inline === true };
	return () => {
		const svg = source();
		if (pending()) return props.inline ? <text key={props.nodeKey} role="omp.figure.chart.pending" /> : undefined;
		const state = raster.state();
		if (typeof svg === "string" && state.status === "ready") {
			return untrack(() => (
				<RasterImage raster={state.raster} role="omp.figure.chart" nodeKey={props.nodeKey} term={term} />
			));
		}
		// The surrounding prose is still split even if this chart cannot draw.
		return props.inline && read(props.source) !== undefined ? (
			<col key={props.nodeKey} role="omp.figure.chart" />
		) : undefined;
	};
}
