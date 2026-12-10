/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The native `/perf` report (`perf/report.ts`): headline figures, a busy meter per thread, the
 * attributed-vs-inclusive CPU scatter, file rollup, compressed hot paths and worst stalls.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { formatDuration, formatPercent } from "@oh-my-pi/pi-utils";
import type { TspChartPoint, TspSpan, TspTableColumn, TspTone } from "@oh-my-pi/pi-wire";
import {
	busyShare,
	FREEZE_MS,
	type PerfEater,
	type PerfReport,
	stallTime,
	threadBusyShare,
	windowCount,
} from "../../../perf/report";

/** Busy share at which a thread's meter warns, and turns bad. */
const BUSY_THRESHOLDS = { warn: 0.5, bad: 0.8 };
/** The scatter needs this many functions to say anything. */
const MIN_SCATTER_POINTS = 3;
const EATER_COLUMNS: readonly TspTableColumn[] = [
	{ id: "fn", head: "Callsite", grow: 1, truncate: "middle" },
	{ id: "via", head: "Via", priority: 1 },
	{ id: "thread", head: "Thread", priority: 1 },
	{ id: "own", head: "Attributed", align: "end" },
	{ id: "total", head: "Total", align: "end", priority: 2 },
	{ id: "share", head: "Share", align: "end" },
];

const STALL_COLUMNS: readonly TspTableColumn[] = [
	{ id: "when", head: "When", priority: 1 },
	{ id: "thread", head: "Thread", priority: 2 },
	{ id: "ms", head: "Duration", align: "end" },
	{ id: "cause", head: "Cause", grow: 1, truncate: "middle" },
];

/** A stall's tone by length: a stutter, a long stall, a freeze. */
function stallTone(ms: number): TspTone {
	return ms >= FREEZE_MS ? "error" : ms >= 250 ? "warning" : "info";
}

/** The function name of a frame label `name (path:line)`. */
function frameName(frame: string): string {
	const open = frame.lastIndexOf(" (");
	return open > 0 ? frame.slice(0, open) : frame;
}

function Figure(props: {
	readonly id: string;
	readonly label: string;
	readonly value: string;
	readonly sub: string;
	readonly tone?: TspTone;
	readonly title?: string;
}): JSXNode {
	const value: TspSpan = { s: props.tone ? `strong ${props.tone}` : "strong", t: props.value };
	return (
		<col key={props.id} gap="xs" grow={1} min={{ w: "14ch" }} title={props.title}>
			<text spans={[{ s: "muted", t: props.label }]} truncate="end" />
			<text spans={[value]} truncate="end" />
			<text spans={[{ s: "dim", t: props.sub }]} truncate="end" />
		</col>
	);
}

function Figures(props: { readonly report: PerfReport }): JSXNode {
	const { report } = props;
	const { stalls } = report;
	const main = report.threads.find(row => row.thread === "main");
	const mainBusy = main ? busyShare(main) : 0;
	const worst = stalls.worst[0];
	return (
		<row key="figures" gap="lg" wrap>
			<Figure
				id="sampled"
				label="Sampled"
				value={formatDuration(report.sampledMs)}
				sub={`${windowCount(main?.windows ?? 0)} · ${report.days}d`}
			/>
			<Figure
				id="busy"
				label="Main thread busy"
				value={formatPercent(mainBusy)}
				sub={main ? `${formatDuration(main.busyMs)} on CPU` : "not sampled"}
				tone={mainBusy >= BUSY_THRESHOLDS.bad ? "error" : mainBusy >= BUSY_THRESHOLDS.warn ? "warning" : undefined}
			/>
			<Figure
				id="stalls"
				label="Stalls"
				value={String(stalls.count)}
				sub={
					stalls.count > 0 ? `p50 ${formatDuration(stalls.p50Ms)} · p95 ${formatDuration(stalls.p95Ms)}` : "none"
				}
				tone={stalls.count > 0 ? "warning" : "success"}
			/>
			<Figure
				id="freezes"
				label="Freezes"
				value={String(stalls.freezes)}
				sub={`≥ ${formatDuration(FREEZE_MS)}`}
				tone={stalls.freezes > 0 ? "error" : "success"}
			/>
			{worst && (
				<Figure
					id="worst"
					label="Worst stall"
					value={formatDuration(worst.ms)}
					sub={frameName(worst.cause)}
					tone={stallTone(worst.ms)}
					title={worst.stack.replaceAll(";", "\n")}
				/>
			)}
		</row>
	);
}

function Threads(props: { readonly report: PerfReport }): JSXNode {
	return (
		<section key="threads" head="Threads">
			{props.report.threads.map(thread => {
				const share = busyShare(thread);
				return (
					<row key={`t:${thread.thread}`} gap="md" align="center">
						<text spans={[{ t: thread.thread }]} min={{ w: "12ch" }} truncate="end" />
						<meter
							value={share}
							style="bar"
							size="md"
							thresholds={BUSY_THRESHOLDS}
							label={formatPercent(share)}
						/>
						<text
							spans={[
								{ s: "dim", t: `${formatDuration(thread.sampledMs)} sampled · ${windowCount(thread.windows)}` },
							]}
							truncate="end"
						/>
					</row>
				);
			})}
		</section>
	);
}

function eaterPoint(eater: PerfEater): TspChartPoint {
	return {
		x: eater.ownMs,
		y: eater.totalMs,
		label: frameName(eater.frame),
		group: eater.thread,
		title: `${eater.frame} · ${eater.thread} · attributed ${formatDuration(eater.ownMs)} · inclusive ${formatDuration(eater.totalMs)}`,
	};
}

function Eaters(props: { readonly report: PerfReport }): JSXNode {
	const { report } = props;
	const points = report.byTotal.map(eaterPoint);
	return (
		<section key="eaters" head="CPU eaters">
			{points.length >= MIN_SCATTER_POINTS && (
				<chart
					key="scatter"
					kind="scatter"
					size="lg"
					frontier="up-right"
					xUnit="ms"
					yUnit="ms"
					xLabel="attributed"
					yLabel="inclusive"
					points={points}
				/>
			)}
			{report.eaters.length === 0 ? (
				<text spans={[{ s: "muted", t: "No CPU time recorded." }]} />
			) : (
				<table
					key="table"
					cols={EATER_COLUMNS}
					rows={report.eaters.map((eater, index) => ({
						id: `e${index}`,
						cells: {
							fn: [{ s: "mono", t: eater.frame }],
							thread: [{ s: "muted", t: eater.thread }],
							via: eater.via ?? "—",
							own: [{ s: "strong", t: formatDuration(eater.ownMs) }],
							total: formatDuration(eater.totalMs),
							share: [{ s: "accent", t: formatPercent(threadBusyShare(report, eater.thread, eater.ownMs)) }],
						},
					}))}
				/>
			)}
		</section>
	);
}

function FileRollup(props: { readonly report: PerfReport }): JSXNode {
	const { files } = props.report;
	const maxMs = files[0]!.ownMs; // The rollup is nonempty and ranked by attributed time.
	return (
		<section key="files" head="CPU by file · attributed time">
			{files.map(file => {
				const share = formatPercent(threadBusyShare(props.report, file.thread, file.ownMs));
				return (
					<row
						key={`${file.thread}:${file.file}`}
						gap="sm"
						align="center"
						title={`${share} of ${file.thread} CPU · heaviest callsite: ${file.topFrame}`}
					>
						<text spans={[{ t: file.file, s: "mono" }]} grow={2} basis={0} min={{ w: 0 }} truncate="middle" />
						<text spans={[{ t: file.thread, s: "muted" }]} min={{ w: "9ch" }} max={{ w: "9ch" }} truncate="end" />
						<col grow={1} basis={0} min={{ w: 0 }}>
							<meter value={file.ownMs / maxMs} style="bar" size="md" />
						</col>
						<text spans={[{ t: formatDuration(file.ownMs) }]} min={{ w: "7ch" }} max={{ w: "7ch" }} />
						<text spans={[{ t: share, s: "muted" }]} min={{ w: "7ch" }} max={{ w: "7ch" }} />
					</row>
				);
			})}
		</section>
	);
}

function HotPaths(props: { readonly report: PerfReport }): JSXNode {
	return (
		<section key="paths" head="Hot paths">
			{props.report.hotPaths.map(row => (
				<col key={`${row.thread}:${row.path}`} gap="xs">
					<text
						spans={[
							{ s: "strong", t: formatDuration(row.ms) },
							{
								s: "muted",
								t: ` · ${row.thread} · ${formatPercent(threadBusyShare(props.report, row.thread, row.ms))}`,
							},
						]}
					/>
					<text spans={[{ s: "mono", t: row.path }]} wrap="word" />
				</col>
			))}
		</section>
	);
}

function Stalls(props: { readonly report: PerfReport }): JSXNode {
	const { stalls } = props.report;
	if (stalls.count === 0) {
		return (
			<section key="stalls" head="Stalls">
				<text spans={[{ s: "success", t: "No event-loop stall of 50 ms or more was sampled." }]} />
			</section>
		);
	}
	return (
		<section key="stalls" head="Stalls">
			<chart
				key="histogram"
				kind="bars"
				size="md"
				series={stalls.buckets.map(bucket => ({
					label: bucket.label,
					value: bucket.count,
					tone: stallTone(bucket.minMs),
					title: `${bucket.count} stalls from ${bucket.label}`,
				}))}
				summary={`${stalls.count} stalls, ${formatDuration(stalls.totalMs)} stalled in total`}
			/>
			<table
				key="worst"
				cols={STALL_COLUMNS}
				rows={stalls.worst.map((stall, index) => ({
					id: `s${index}`,
					cells: {
						when: [{ s: "muted", t: stallTime(stall.at) }],
						thread: [{ s: "muted", t: stall.thread }],
						ms: [{ s: `strong ${stallTone(stall.ms)}`, t: formatDuration(stall.ms) }],
						cause: [{ s: "mono", t: stall.cause }],
					},
				}))}
			/>
		</section>
	);
}

/** The native report body. */
export function PerfReportView(props: { readonly report: PerfReport }): JSXNode {
	return (
		<col key="perf" gap="lg">
			<Figures report={props.report} />
			<Threads report={props.report} />
			<Eaters report={props.report} />
			{props.report.files.length > 0 && <FileRollup report={props.report} />}
			{props.report.hotPaths.length > 0 && <HotPaths report={props.report} />}
			<Stalls report={props.report} />
		</col>
	);
}
