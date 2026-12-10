/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A request's usage under its answer: natively one quiet line (`18:02 · Δ 6.2s · in 18K · out 640 · cache 12K ·
 * ttft 0.9s`, throughput as a `rate`); in the terminal a dim metric strip with icons (`⤵ 18K  ⤴ 640  💾 12K`).
 * Natively the same line may close the turn's last tool card instead (role `omp.usage`).
 * A step caption (`display.stepSummaries`) takes its own line above the metrics once it lands.
 */
import type { Usage } from "@oh-my-pi/pi-ai";
import { type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { STEP_CAPTION_MAX_WIDTH } from "../../../utils/caption";
import { sanitizeStatusText } from "../../../modes/view-model/chrome/shared";
import "../../styles/panels/usage-row";

/** Below this a rate means nothing (cached or instant responses). */
const MIN_RATE_DURATION_MS = 100;

export type UsageRowUsage = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">;

export interface UsageRowProps {
	readonly usage: UsageRowUsage;
	/** Whole-request duration (throughput). */
	readonly durationMs?: number;
	/** Time to first token. */
	readonly ttftMs?: number;
	/** When the turn ended (ms). */
	readonly timestamp?: number;
	/** Prompt→yield wall time. */
	readonly turnElapsedMs?: number;
	/** The terminal's clock; 24-hour when unset. */
	readonly hour12?: Reactive<boolean | undefined>;
	/** The step's caption (`display.stepSummaries`), set once the caption model answers. */
	readonly summary?: Reactive<string | undefined>;
}

/** One metric of the terminal strip: an optional icon (symbol key) and its value. */
export interface UsageMetric {
	readonly icon?: string;
	readonly value: string;
}

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

/** `2026-01-01 18:05:09` local; the time follows the 12-hour clock when asked. */
function stamp(ms: number, hour12: boolean | undefined): string {
	const d = new Date(ms);
	const time = hour12
		? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12 })
		: `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`;
}

/** Output tokens per second over the request; undefined when too short to mean anything. */
function throughput(props: UsageRowProps): number | undefined {
	const { durationMs } = props;
	if (!durationMs || durationMs <= MIN_RATE_DURATION_MS || props.usage.output <= 0) return undefined;
	return (props.usage.output / durationMs) * 1000;
}

function stamped(props: UsageRowProps): props is UsageRowProps & { timestamp: number } {
	return props.timestamp !== undefined && Number.isFinite(props.timestamp) && props.timestamp > 0;
}

/** Turn time, tokens and ttft in display order: the native line prefixes `label`, the terminal strip shows `icon`. */
function sharedMetrics(props: UsageRowProps): (UsageMetric & { readonly label?: string })[] {
	const { usage, turnElapsedMs, ttftMs } = props;
	const metrics: (UsageMetric & { readonly label?: string })[] = [];
	if (turnElapsedMs !== undefined && turnElapsedMs > 0)
		metrics.push({ value: `Δ ${formatDuration(Math.round(turnElapsedMs))}` });
	metrics.push({ label: "in", icon: "icon.input", value: formatNumber(usage.input + usage.cacheWrite) });
	metrics.push({ label: "out", icon: "icon.output", value: formatNumber(usage.output) });
	if (usage.cacheRead > 0) metrics.push({ label: "cache", icon: "icon.cache", value: formatNumber(usage.cacheRead) });
	if (ttftMs && ttftMs > 0)
		metrics.push({ label: "ttft", icon: "icon.time", value: `${(ttftMs / 1000).toFixed(1)}s` });
	return metrics;
}

/** The terminal strip's metrics. */
export function usageMetrics(props: UsageRowProps): UsageMetric[] {
	const metrics: UsageMetric[] = stamped(props) ? [{ value: stamp(props.timestamp, false) }] : [];
	for (const { icon, value } of sharedMetrics(props)) metrics.push(icon ? { icon, value } : { value });
	const rate = throughput(props);
	if (rate !== undefined) metrics.push({ icon: "icon.throughput", value: `${rate.toFixed(1)}/s` });
	return metrics;
}

/** Leads a step caption in the accent color so the italic caption reads apart from transcript prose. */
export const STEP_SUMMARY_MARKER = "›";

/**
 * A caption made display-safe: control sequences and line breaks stripped, cut to
 * {@link STEP_CAPTION_MAX_WIDTH} cells. `undefined` when nothing is left to show.
 */
function stepCaption(summary: string | undefined): string | undefined {
	if (!summary) return undefined;
	return truncate(sanitizeStatusText(summary), STEP_CAPTION_MAX_WIDTH) || undefined;
}

/** A step caption as TSP spans: accent marker, then the caption in muted italics. */
function stepSummarySpans(caption: string): TspSpan[] {
	return [
		{ s: "accent", t: `${STEP_SUMMARY_MARKER} ` },
		{ s: "muted em", t: caption },
	];
}

/** The metrics line alone: `omp.usage` inside a tool card's body, else the turn's own row (`omp.usage.turn`). */
function MetricsRow(props: UsageRowProps & { readonly role?: "omp.usage" }): JSXNode {
	const rate = throughput(props);
	const metrics = usageMetrics(props);
	const shared = sharedMetrics(props).map(({ label, value }) => (label ? `${label} ${value}` : value));
	const line = (): string => {
		const hour12 = read(props.hour12);
		const parts = [...shared];
		if (stamped(props)) {
			parts.unshift(
				hour12
					? new Date(props.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12 })
					: stamp(props.timestamp, false).slice(11, 16),
			);
		}
		return parts.join(" · ");
	};
	return (
		<row
			role={props.role ?? "omp.usage.turn"}
			gap="none"
			align="baseline"
			title={() => (stamped(props) ? stamp(props.timestamp, read(props.hour12)) : undefined)}
			term={{ metrics }}
		>
			<text spans={() => [{ s: "dim", t: line() }]} />
			{rate !== undefined && [
				<text spans={[{ s: "dim", t: " · " }]} />,
				<rate value={Math.round(rate * 10) / 10} unit="tok/s" />,
			]}
		</row>
	);
}

/** `role`: `omp.usage` for the line inside a tool card's body, else the turn's own row. */
export function UsageRow(props: UsageRowProps & { readonly role?: "omp.usage" }): JSXNode {
	const metricsRow = <MetricsRow {...props} />;
	return () => {
		const caption = stepCaption(read(props.summary));
		// A caption arriving after the request ends sits above the unchanged metrics.
		if (!caption) return metricsRow;
		return (
			<col role="omp.usage.step" gap="none">
				<text spans={stepSummarySpans(caption)} />
				{metricsRow}
			</col>
		);
	};
}
