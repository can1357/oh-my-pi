/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Live board and scoreboard for `omp wm-bench`.
 *
 * Interactive TTY runs show one spinning logarithmic ladder bar per in-flight
 * model (doubling rungs plus live bisection narrowing) while completed model
 * verdicts scroll above it; non-TTY runs emit a plain per-probe trace plus the
 * ranked scoreboard table.
 */
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { formatBenchCost } from "../cli/bench-runtime";
import { createLiveBoard, type LiveBoardOutput } from "../modes/view-model/chrome/live-board";
import { printRows } from "../ui/print-rows";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import {
	describeWmBenchResult,
	doublingRungs,
	isWmTaskFailure,
	type WmBenchAttempt,
	type WmBenchModelReport,
	type WmBenchObserver,
	type WmBenchPhase,
	type WmBenchSummary,
} from "./runner";

const BAR_WIDTH = 16;
const LABEL_WIDTH = 34;
const DETAIL_WIDTH = 120;
const PLAIN_WIDTH = 160;

/** Rendering surface for one `omp wm-bench` run. */
export interface WmBenchBoard extends WmBenchObserver {
	readonly interactive: boolean;
	log(text: string): void;
	close(): void;
}

/** Static run parameters shown in the live board header. */
export interface WmBenchBoardMeta {
	seed: number;
	start: number;
	max: number;
	refine: number;
}

interface RowState {
	startedAt: number;
	probingSize: number;
	phase: WmBenchPhase;
	lo: number | null;
	hi: number | null;
	probesDone: number;
}

function outputWidth(output: LiveBoardOutput): number {
	const columns = output.columns ?? 0;
	return output.isTTY && Number.isFinite(columns) && columns > 0 ? Math.trunc(columns) : PLAIN_WIDTH;
}

/** Create the live board bound to `output`, routing non-TTY probe failures to `errors`. */
export function createWmBenchBoard(
	meta: WmBenchBoardMeta,
	output: LiveBoardOutput = process.stdout,
	errors: LiveBoardOutput = process.stderr,
): WmBenchBoard {
	const rows = new Map<string, RowState>();
	const rungs = doublingRungs(meta.start, meta.max);
	const startedAt = Date.now();
	const board = createLiveBoard(
		(_spinner, width) =>
			rows.size === 0
				? []
				: printRows(
						() => <WmBenchLive meta={meta} rungs={rungs} rows={[...rows]} startedAt={startedAt} width={width} />,
						width,
						{ motion: true },
					),
		output,
	);
	const print = (spans: TspSpan[]): void => {
		for (const row of printRows(() => <text wrap="word" spans={spans} />, outputWidth(output))) board.log(row);
	};

	return {
		interactive: board.interactive,
		log: board.log,
		modelStarted(label) {
			rows.set(label, {
				startedAt: Date.now(),
				probingSize: meta.start,
				phase: "double",
				lo: null,
				hi: null,
				probesDone: 0,
			});
			board.repaint();
		},
		probeStarted(label, size, phase, lo, hi) {
			const row = rows.get(label);
			if (!row) return;
			row.probingSize = size;
			row.phase = phase;
			row.lo = lo;
			row.hi = hi;
			board.repaint();
		},
		probeFinished(label, attempt, lo, hi) {
			const row = rows.get(label);
			if (row) {
				row.lo = lo;
				row.hi = hi;
				row.probesDone += 1;
				board.repaint();
			}
			if (!board.interactive) {
				const sink = attempt.result.status === "pass" ? output : errors;
				sink.write(`${formatProbeTrace(label, attempt)}\n`);
			}
		},
		modelFinished(report) {
			rows.delete(report.label);
			print(verdictSpans(report, meta));
			for (const line of failureDetail(report)) print(line);
		},
		close: board.close,
	};
}

function WmBenchLive(props: {
	readonly meta: WmBenchBoardMeta;
	readonly rungs: readonly number[];
	readonly rows: ReadonlyArray<readonly [string, RowState]>;
	readonly startedAt: number;
	readonly width: number;
}) {
	const { meta, rungs, rows } = props;
	const now = Date.now();
	const deepest = Math.max(0, ...rows.map(([, row]) => row.lo ?? 0));
	const dot: TspSpan = { s: "dim", t: " · " };
	const maxLabel = Math.min(LABEL_WIDTH, Math.max(16, Math.floor(props.width * 0.28)));
	const labelWidth = Math.min(maxLabel, Math.max(...rows.map(([label]) => label.length)));
	return (
		<col gap="none">
			<spinner
				key="head"
				tone="accent"
				label={[
					{ s: "strong", t: "wm-bench" },
					dot,
					{ t: `${rows.length} live` },
					dot,
					{ t: deepest > 0 ? `deepest pass ${deepest}` : "warming up" },
					dot,
					{ s: "dim", t: `seed ${meta.seed} · ${meta.start}..${meta.max} (${meta.refine} bisect)` },
					dot,
					{ t: formatDuration(now - props.startedAt) },
				]}
			/>
			{rows.map(([label, row]) => {
				const statusText =
					row.phase === "bisect" && row.lo !== null && row.hi !== null
						? `bisect ${row.probingSize} [${row.lo}..${row.hi}]`
						: `probe ${row.probingSize}`;
				const parts: TspSpan[] = [
					{ t: row.lo !== null ? `pass ${row.lo}` : "pass -" },
					dot,
					{ s: row.phase === "bisect" ? "warning" : undefined, t: statusText },
					dot,
					{ t: formatDuration(now - row.startedAt) },
				];
				return (
					<row key={`wm-${label}`} gap="sm">
						<text text=" " />
						<spinner tone="warning" />
						<text lines={1} truncate="end" text={truncateToWidth(label, labelWidth).padEnd(labelWidth)} />
						<text lines={1} spans={spanBar(row, rungs, meta)} />
						<text lines={1} truncate="end" spans={parts} />
					</row>
				);
			})}
		</col>
	);
}

/** Logarithmic span meter over `[start, max]`: green passed, amber active/bisecting, red failure cap, dim rest. */
function spanBar(row: RowState, rungs: readonly number[], meta: WmBenchBoardMeta): TspSpan[] {
	const width = Math.min(Math.max(rungs.length * 2, 10), BAR_WIDTH);
	const logMin = Math.log2(meta.start);
	const logSpan = Math.max(1, Math.log2(meta.max) - logMin);
	const pos = (size: number): number =>
		Math.max(0, Math.min(width, Math.round(((Math.log2(Math.max(size, meta.start)) - logMin) / logSpan) * width)));

	const passedCols = row.lo !== null ? Math.max(1, pos(row.lo)) : 0;
	const activeCols = passedCols < width ? 1 : 0;
	const failCol = row.hi !== null && passedCols + activeCols < width ? 1 : 0;
	const restCols = Math.max(0, width - passedCols - activeCols - failCol);
	const spans: TspSpan[] = [
		{ s: "success", t: "█".repeat(passedCols) },
		{ s: "warning", t: "▒".repeat(activeCols) },
		{ s: "error", t: "▚".repeat(failCol) },
		{ s: "dim", t: "░".repeat(restCols) },
	];
	return spans.filter(span => span.t !== "");
}

function formatProbeTrace(label: string, attempt: WmBenchAttempt): string {
	const tag = attempt.phase === "bisect" ? `bisect ${attempt.size}` : `size ${attempt.size}`;
	if (attempt.result.status === "pass") {
		return `[${tag}] ${label} PASS ${formatDuration(Math.round(attempt.durationMs))}`;
	}
	return `[${tag}] ${label} FAIL ${describeWmBenchResult(attempt.result)}`;
}

function spanLabel(report: WmBenchModelReport, start: number): string {
	const { estimate } = report;
	if (estimate.span !== null) return `~${estimate.span}`;
	if (estimate.lowerBound !== null && estimate.lowerBound > 0) return `≥${estimate.lowerBound}`;
	if (estimate.upperBound !== null) return `<${start}`;
	return "-";
}

function bracketLabel(report: WmBenchModelReport): string {
	const { estimate } = report;
	if (estimate.lowerBound !== null && estimate.upperBound !== null) {
		return `${estimate.lowerBound}–${estimate.upperBound}`;
	}
	if (estimate.lowerBound !== null) return `${estimate.lowerBound}+`;
	return "-";
}

function verdictSpans(report: WmBenchModelReport, meta: WmBenchBoardMeta): TspSpan[] {
	const { estimate } = report;
	const modeTag = estimate.mode === "cot" ? "CoT" : "direct";
	const stopAttempt =
		report.stopSize !== null ? (report.attempts.findLast(item => item.size === report.stopSize) ?? null) : null;
	const stats = [`est. span ${spanLabel(report, meta.start)} (${bracketLabel(report)}, ${modeTag})`];
	if (estimate.reference) stats.push(estimate.reference);
	stats.push(formatDuration(Math.round(report.durationMs)));
	if (report.outputTokens > 0) stats.push(`${formatNumber(report.outputTokens)} tok`);
	if (report.cost > 0) stats.push(formatBenchCost(report.cost));

	const passedAny = report.largestPass !== null;
	const spans: TspSpan[] = [
		passedAny ? { s: "success", t: "✓ " } : { s: "error", t: "✗ " },
		{ s: "strong", t: report.label },
		{ t: ` ${stats.join(" · ")}` },
	];
	if (stopAttempt) {
		spans.push(
			{ s: "dim", t: " · " },
			{ s: "error", t: `stopped at ${stopAttempt.size}: ${describeWmBenchResult(stopAttempt.result)}` },
		);
	} else {
		spans.push({ s: "dim", t: " · " }, { s: "success", t: "no failure found (cap reached)" });
	}
	return spans;
}

function failureDetail(report: WmBenchModelReport): TspSpan[][] {
	if (report.stopSize === null) return [];
	const stopped = report.attempts.findLast(item => item.size === report.stopSize);
	if (!stopped || stopped.result.status !== "provider") return [];
	const clean = truncateToWidth(replaceTabs(stopped.result.error).replace(/\s+/g, " ").trim(), DETAIL_WIDTH);
	return [[{ t: "    " }, { s: "dim", t: "provider " }, { s: "error", t: clean }]];
}

function rankKey(report: WmBenchModelReport): number {
	return report.estimate.span ?? report.estimate.lowerBound ?? -1;
}

/** Ranked comparison table sorted by estimated working-memory span, then lower bound and latency. */
export function formatWmBenchScoreboard(summary: WmBenchSummary, width = PLAIN_WIDTH): string {
	const ranked = [...summary.models].sort(
		(a, b) => rankKey(b) - rankKey(a) || (b.largestPass ?? -1) - (a.largestPass ?? -1) || a.durationMs - b.durationMs,
	);
	const cols = [
		{ id: "model", head: "model" },
		{ id: "span", head: "est. span", align: "end" as const },
		{ id: "bracket", head: "bracket", align: "end" as const },
		{ id: "mode", head: "mode" },
		{ id: "ref", head: "open ref" },
		{ id: "stopped", head: "stopped on" },
		{ id: "time", head: "time", align: "end" as const },
		{ id: "tokens", head: "tokens", align: "end" as const },
		{ id: "cost", head: "cost", align: "end" as const },
	];
	const rows = ranked.map((report, index) => {
		const leader = index === 0 && report.largestPass !== null;
		const cell = (t: string): TspSpan[] => [leader ? { s: "success", t } : { t }];
		const stopAttempt =
			report.stopSize !== null ? (report.attempts.findLast(item => item.size === report.stopSize) ?? null) : null;
		const stopText = stopAttempt
			? `${stopAttempt.size} · ${isWmTaskFailure(stopAttempt.result) ? describeWmBenchResult(stopAttempt.result) : stopAttempt.result.status}`
			: "cap reached";
		return {
			id: `${index}`,
			cells: {
				model: cell(report.label),
				span: cell(spanLabel(report, summary.start)),
				bracket: cell(bracketLabel(report)),
				mode: cell(report.estimate.mode === "cot" ? "CoT" : "direct"),
				ref: cell(report.estimate.reference ?? "-"),
				stopped: cell(stopText),
				time: cell(formatDuration(Math.round(report.durationMs))),
				tokens: cell(report.outputTokens > 0 ? formatNumber(report.outputTokens) : "-"),
				cost: cell(report.cost > 0 ? formatBenchCost(report.cost) : "-"),
			},
		};
	});
	return `${printRows(() => <table cols={cols} rows={rows} />, width).join("\n")}\n`;
}
