/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Live board and scoreboard for `omp size-bench`.
 *
 * Interactive TTY runs display a segmented real-time progress bar per model
 * (green correct, amber/dim wrong, muted refused, red unscored, remaining budget)
 * alongside live factual/verbatim accuracies and a running parameter-count
 * estimate. Completed models scroll above the live board with T1→T6 tier
 * sparklines, followed by a ranked comparison table.
 */
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { formatBenchCost } from "../cli/bench-runtime";
import { createLiveBoard, type LiveBoardOutput } from "../modes/view-model/chrome/live-board";
import { printRows } from "../ui/print-rows";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import type {
	SizeBenchModelReport,
	SizeBenchObserver,
	SizeBenchProbeKind,
	SizeBenchProbeStatus,
	SizeBenchSummary,
} from "./runner";
import { formatParamCount, formatTierSparkline, predictBillions, SIZE_BENCH_CALIBRATION } from "./score";

const BAR_WIDTH = 20;
const LABEL_WIDTH = 34;
const DETAIL_WIDTH = 120;
const PLAIN_WIDTH = 160;

/** Rendering surface for one `omp size-bench` run. */
export interface SizeBenchBoard extends SizeBenchObserver {
	readonly interactive: boolean;
	log(text: string): void;
	close(): void;
}

/** Static run parameters shown in the live board header. */
export interface SizeBenchBoardMeta {
	probesPerFamily: number;
	totalModels: number;
}

interface RowState {
	startedAt: number;
	factDone: number;
	factCorrect: number;
	factRefused: number;
	verbDone: number;
	verbCorrect: number;
	errors: number;
	truncated: number;
}

function outputWidth(output: LiveBoardOutput): number {
	const columns = output.columns ?? 0;
	return output.isTTY && Number.isFinite(columns) && columns > 0 ? Math.trunc(columns) : PLAIN_WIDTH;
}

/** Create the live board bound to `output`. */
export function createSizeBenchBoard(
	meta: SizeBenchBoardMeta,
	output: LiveBoardOutput = process.stdout,
): SizeBenchBoard {
	const rows = new Map<string, RowState>();
	const startedAt = Date.now();
	let completedProbes = 0;
	const board = createLiveBoard(
		(_spinner, width) =>
			rows.size === 0
				? []
				: printRows(
						() => (
							<SizeBenchLive
								meta={meta}
								rows={[...rows]}
								completedProbes={completedProbes}
								startedAt={startedAt}
								width={width}
							/>
						),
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
				factDone: 0,
				factCorrect: 0,
				factRefused: 0,
				verbDone: 0,
				verbCorrect: 0,
				errors: 0,
				truncated: 0,
			});
			board.repaint();
		},
		probeFinished(label, kind: SizeBenchProbeKind, status: SizeBenchProbeStatus) {
			completedProbes += 1;
			const row = rows.get(label);
			if (!row) return;
			if (status === "error") {
				row.errors += 1;
			} else if (status === "truncated") {
				row.truncated += 1;
			} else if (kind === "fact") {
				row.factDone += 1;
				if (status === "correct") row.factCorrect += 1;
				else if (status === "refused") row.factRefused += 1;
			} else {
				row.verbDone += 1;
				if (status === "correct") row.verbCorrect += 1;
			}
			board.repaint();
		},
		modelFinished(report) {
			rows.delete(report.label);
			for (const line of verdictLines(report)) print(line);
		},
		close: board.close,
	};
}

function SizeBenchLive(props: {
	readonly meta: SizeBenchBoardMeta;
	readonly rows: ReadonlyArray<readonly [string, RowState]>;
	readonly completedProbes: number;
	readonly startedAt: number;
	readonly width: number;
}) {
	const { meta, rows } = props;
	const now = Date.now();
	const perModel = meta.probesPerFamily * 2;
	const totalProbes = perModel * meta.totalModels;
	const dot: TspSpan = { s: "dim", t: " · " };
	const maxLabel = Math.min(LABEL_WIDTH, Math.max(16, Math.floor(props.width * 0.28)));
	const labelWidth = Math.min(maxLabel, Math.max(...rows.map(([label]) => label.length)));
	return (
		<col gap="none">
			<spinner
				key="head"
				tone="accent"
				label={[
					{ s: "strong", t: "size-bench" },
					dot,
					{ t: `${rows.length} live` },
					dot,
					{ t: `${props.completedProbes}/${totalProbes} probes` },
					dot,
					{ s: "dim", t: `${meta.probesPerFamily} fact + ${meta.probesPerFamily} verb` },
					dot,
					{ t: formatDuration(now - props.startedAt) },
				]}
			/>
			{rows.map(([label, row]) => {
				const done = row.factDone + row.verbDone + row.errors + row.truncated;
				const factAcc = row.factDone > 0 ? row.factCorrect / row.factDone : null;
				const verbAcc = row.verbDone > 0 ? row.verbCorrect / row.verbDone : null;
				const liveEst =
					factAcc !== null && verbAcc !== null
						? `~${formatParamCount(predictBillions((factAcc + verbAcc) / 2, SIZE_BENCH_CALIBRATION.combined))}`
						: "-";
				const parts: TspSpan[] = [
					{ t: `${String(done).padStart(String(perModel).length)}/${perModel}` },
					dot,
					{ t: `fact ${factAcc !== null ? `${Math.round(factAcc * 100)}%` : "-"}` },
					dot,
					{ t: `verb ${verbAcc !== null ? `${Math.round(verbAcc * 100)}%` : "-"}` },
					dot,
					{ s: "accent", t: liveEst },
					dot,
					{ t: formatDuration(now - row.startedAt) },
				];
				if (row.factRefused > 0 && row.factDone > 0) {
					parts.push(dot, { s: "warning", t: `ref ${Math.round((row.factRefused / row.factDone) * 100)}%` });
				}
				if (row.truncated > 0) parts.push(dot, { s: "warning", t: `cut ${row.truncated}` });
				return (
					<row key={`size-${label}`} gap="sm">
						<text text=" " />
						<spinner tone="warning" />
						<text lines={1} truncate="end" text={truncateToWidth(label, labelWidth).padEnd(labelWidth)} />
						<text lines={1} spans={probeProgressBar(row, perModel)} />
						<text lines={1} truncate="end" spans={parts} />
					</row>
				);
			})}
		</col>
	);
}

/**
 * Segmented probe meter: green for exact hits, dim-warning for wrong guesses,
 * muted for refusals, red for unscored probes (provider errors or replies cut off at the output
 * budget), dim empty cells for remaining probes.
 */
function probeProgressBar(row: RowState, total: number): TspSpan[] {
	const correct = row.factCorrect + row.verbCorrect;
	const refused = row.factRefused;
	const errors = row.errors + row.truncated;
	const wrong = Math.max(0, row.factDone + row.verbDone - correct - refused);
	const done = Math.min(total, correct + wrong + refused + errors);
	const doneCols = total > 0 ? Math.round((done / total) * BAR_WIDTH) : 0;
	const correctCols = done > 0 ? Math.round((correct / done) * doneCols) : 0;
	const refusedCols = done > 0 ? Math.min(doneCols - correctCols, Math.round((refused / done) * doneCols)) : 0;
	const errorCols =
		done > 0 ? Math.min(doneCols - correctCols - refusedCols, Math.round((errors / done) * doneCols)) : 0;
	const wrongCols = Math.max(0, doneCols - correctCols - refusedCols - errorCols);
	const restCols = Math.max(0, BAR_WIDTH - doneCols);
	const spans: TspSpan[] = [
		{ s: "success", t: "█".repeat(correctCols) },
		{ s: "warning", t: "▓".repeat(wrongCols) },
		{ s: "muted", t: "▫".repeat(refusedCols) },
		{ s: "error", t: "▚".repeat(errorCols) },
		{ s: "dim", t: "░".repeat(restCols) },
	];
	return spans.filter(span => span.t !== "");
}

function verdictLines(report: SizeBenchModelReport): TspSpan[][] {
	const { estimate } = report;
	if (estimate.totalB === null || estimate.pi90LowB === null || estimate.pi90HighB === null) {
		const errText = report.preflightError
			? truncateToWidth(replaceTabs(report.preflightError).replace(/\s+/g, " ").trim(), DETAIL_WIDTH)
			: [
					report.providerErrors > 0
						? `${report.providerErrors} provider error${report.providerErrors === 1 ? "" : "s"}`
						: "",
					report.truncated > 0 ? cutOffText(report.truncated) : "",
				]
					.filter(Boolean)
					.join(", ");
		return [
			[
				{ s: "error", t: "✗ " },
				{ s: "strong", t: report.label },
				{ s: "dim", t: " · " },
				{ s: "error", t: errText },
			],
		];
	}

	const stats: string[] = [];
	if (estimate.isLowerBound) {
		stats.push(`est. ≥${formatParamCount(estimate.totalB)} (refusal-deflated)`);
		if (estimate.verbatimOnlyB !== null) stats.push(`verb-only ~${formatParamCount(estimate.verbatimOnlyB)}`);
	} else {
		stats.push(
			`est. ~${formatParamCount(estimate.totalB)} [${formatParamCount(estimate.pi90LowB)}–${formatParamCount(estimate.pi90HighB)}]`,
		);
		stats.push(`dense ~${formatParamCount(estimate.denseEquivB!)} / MoE ~${formatParamCount(estimate.moeTotalB!)}`);
	}
	stats.push(`fact ${(report.factAccuracy * 100).toFixed(1)}%`);
	stats.push(`verb ${(report.verbatimAccuracy * 100).toFixed(1)}%`);
	if (report.medianYearError !== null) stats.push(`med miss ${report.medianYearError}y`);
	stats.push(formatDuration(report.durationMs));
	if (report.outputTokens > 0) stats.push(`${formatNumber(report.outputTokens)} tok`);
	if (report.cost > 0) stats.push(formatBenchCost(report.cost));

	const head: TspSpan[] = [
		{ s: "success", t: "✓ " },
		{ s: "strong", t: report.label },
		{ t: ` ${stats.join(" · ")}` },
	];
	if (estimate.isLowerBound) {
		head.push(
			{ s: "dim", t: " · " },
			{
				s: "warning",
				t: `${(report.factRefusalRate * 100).toFixed(1)}% refused${report.factPrecision !== null ? `, ${(report.factPrecision * 100).toFixed(1)}% prec` : ""}`,
			},
		);
	} else if (estimate.profile !== "balanced") {
		head.push({ s: "dim", t: ` · ${estimate.profile}` });
	}
	if (report.truncated > 0) head.push({ s: "dim", t: " · " }, { s: "warning", t: cutOffText(report.truncated) });

	const spark = formatTierSparkline(report.tierAccuracy);
	const tierPcts = report.tierAccuracy.map(v => (v === null ? "-" : `${Math.round(v * 100)}%`)).join(" ");
	const tiersLine: TspSpan[] = [
		{ t: "    " },
		{ s: "dim", t: "tiers T1→T6  " },
		{ s: "accent", t: spark },
		{ s: "dim", t: `  ${tierPcts}` },
	];
	return [head, tiersLine];
}

function cutOffText(count: number): string {
	return `${count} cut off at output budget (unscored)`;
}

function shortProfile(report: SizeBenchModelReport): string {
	if (report.estimate.isLowerBound) {
		return `ref ${(report.factRefusalRate * 100).toFixed(0)}%${report.factPrecision !== null ? ` (${(report.factPrecision * 100).toFixed(0)}%p)` : ""}`;
	}
	switch (report.estimate.profile) {
		case "encyclopedic-skew":
			return "fact-skew";
		case "verbatim-skew":
			return "verb-skew";
		default:
			return "balanced";
	}
}

/** Ranked comparison table sorted by estimated parameter count (largest first). */
export function formatSizeBenchScoreboard(summary: SizeBenchSummary, width = PLAIN_WIDTH): string {
	const ranked = [...summary.models].sort(
		(a, b) => (b.estimate.totalB ?? -1) - (a.estimate.totalB ?? -1) || b.combinedAccuracy - a.combinedAccuracy,
	);
	const cols = [
		{ id: "model", head: "model" },
		{ id: "est", head: "est. size", align: "end" as const },
		{ id: "pi", head: "90% PI / verb", align: "end" as const },
		{ id: "arch", head: "dense / MoE", align: "end" as const },
		{ id: "fact", head: "fact", align: "end" as const },
		{ id: "verb", head: "verb", align: "end" as const },
		{ id: "tiers", head: "T1→T6" },
		{ id: "profile", head: "profile" },
		{ id: "cost", head: "cost", align: "end" as const },
	];
	const rows = ranked.map((report, index) => {
		const { estimate } = report;
		const leader = index === 0 && estimate.totalB !== null;
		const cell = (t: string): TspSpan[] => [leader ? { s: "success", t } : { t }];
		const estText =
			estimate.totalB === null
				? "error"
				: estimate.isLowerBound
					? `≥${formatParamCount(estimate.totalB)}*`
					: `~${formatParamCount(estimate.totalB)}`;
		const piText =
			estimate.totalB === null
				? "-"
				: estimate.isLowerBound && estimate.verbatimOnlyB !== null
					? `verb ~${formatParamCount(estimate.verbatimOnlyB)}`
					: `${formatParamCount(estimate.pi90LowB!)}–${formatParamCount(estimate.pi90HighB!)}`;
		const archText =
			estimate.denseEquivB !== null && estimate.moeTotalB !== null
				? `${formatParamCount(estimate.denseEquivB)} / ${formatParamCount(estimate.moeTotalB)}`
				: "-";
		return {
			id: `${index}`,
			cells: {
				model: cell(report.label),
				est: cell(estText),
				pi: cell(piText),
				arch: cell(archText),
				fact: cell(report.factAnswered > 0 ? `${(report.factAccuracy * 100).toFixed(1)}%` : "-"),
				verb: cell(report.verbatimAnswered > 0 ? `${(report.verbatimAccuracy * 100).toFixed(1)}%` : "-"),
				tiers: [{ s: "accent", t: formatTierSparkline(report.tierAccuracy) }],
				profile: cell(estimate.totalB !== null ? shortProfile(report) : "-"),
				cost: cell(report.cost > 0 ? formatBenchCost(report.cost) : "-"),
			},
		};
	});
	return `${printRows(() => <table cols={cols} rows={rows} />, width).join("\n")}\n`;
}
