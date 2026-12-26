/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A request's usage under its answer: natively one quiet line (`5m ago · Δ 6.2s · in 18K · out 640 · cache 12K ·
 * ttft 0.9s · 42.1 tok/s`); in the terminal a dim metric strip with icons (`⤵ 18K  ⤴ 640  💾 12K`).
 * A step caption (`display.stepSummaries`) takes its own line above the metrics once it lands.
 */
import { type JSXNode, pinnedNativeFeature, type Reactive, read } from "@oh-my-pi/pi-tui";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { STEP_CAPTION_MAX_WIDTH, STEP_SUMMARY_MARKER } from "../../../utils/caption";
import { hostZone } from "../../../utils/host-time";
import { sanitizeStatusText } from "../../../modes/view-model/chrome/shared";
import {
	billedCacheRead,
	billedInput,
	billedOutput,
	type RequestUsage,
} from "../../../modes/view-model/overlays/usage-row";
import { outputRate } from "../../../utils/token-rate";
import { formatCost } from "../../../modes/view-model/overlays/agent-hub-renderer";
import "../../styles/panels/usage-row";

export interface UsageRowProps extends RequestUsage {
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

/** `2026-01-01 18:05:09 PST` on the host's clock; the time follows the 12-hour clock when asked. */
function stamp(ms: number, hour12: boolean | undefined): string {
	const d = new Date(ms);
	const time = hour12
		? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12 })
		: `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time} ${hostZone(ms)}`;
}

/** Output tokens per second over the request; undefined when unselected or too short to mean anything. */
function throughput(props: RequestUsage): number | undefined {
	if (!props.items.has("request.rate")) return undefined;
	return outputRate(props.usage.output, props.durationMs) ?? undefined;
}

/** Whether the request's end time is selected and known. */
export function stamped<T extends RequestUsage>(props: T): props is T & { timestamp: number } {
	return (
		props.items.has("request.stamp") &&
		props.timestamp !== undefined &&
		Number.isFinite(props.timestamp) &&
		props.timestamp > 0
	);
}

/** Turn time, tokens and ttft in display order: the native line prefixes `label`, the terminal strip shows `icon`. */
function sharedMetrics(props: RequestUsage): (UsageMetric & { readonly label?: string })[] {
	const { usage, turnElapsedMs, ttftMs, items } = props;
	const metrics: (UsageMetric & { readonly label?: string })[] = [];
	if (items.has("request.delta") && turnElapsedMs !== undefined && turnElapsedMs > 0)
		metrics.push({ value: `Δ ${formatDuration(Math.round(turnElapsedMs))}` });
	if (items.has("request.duration") && props.durationMs !== undefined && props.durationMs > 0)
		metrics.push({ value: `took ${formatDuration(Math.round(props.durationMs))}` });
	if (items.has("request.input"))
		metrics.push({ label: "in", icon: "icon.input", value: formatNumber(billedInput(usage)) });
	if (items.has("request.output"))
		metrics.push({ label: "out", icon: "icon.output", value: formatNumber(billedOutput(usage)) });
	const cacheRead = billedCacheRead(usage);
	if (items.has("request.cache") && cacheRead > 0)
		metrics.push({ label: "cache", icon: "icon.cache", value: formatNumber(cacheRead) });
	if (items.has("request.ttft") && ttftMs && ttftMs > 0)
		metrics.push({ label: "ttft", icon: "icon.time", value: `${(ttftMs / 1000).toFixed(1)}s` });
	const cost = usage.cost?.total;
	if (items.has("request.cost") && cost !== undefined && cost > 0) metrics.push({ value: formatCost(cost) });
	return metrics;
}

/** The terminal strip's metrics: the request's selected facts in display order. */
export function usageMetrics(props: RequestUsage): UsageMetric[] {
	const metrics: UsageMetric[] = stamped(props) ? [{ value: stamp(props.timestamp, false) }] : [];
	for (const { icon, value } of sharedMetrics(props)) metrics.push(icon ? { icon, value } : { value });
	const rate = throughput(props);
	if (rate !== undefined) metrics.push({ icon: "icon.throughput", value: `${rate.toFixed(1)}/s` });
	return metrics;
}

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

/** The metrics line (`omp.usage.turn`) alone. */
function MetricsRow(props: UsageRowProps): JSXNode {
	const rate = throughput(props);
	const metrics = usageMetrics(props);
	const shared = sharedMetrics(props).map(({ label, value }) => (label ? `${label} ${value}` : value));
	// The terminal draws the time itself, in the viewer's zone.
	const drawn = pinnedNativeFeature("ago");
	const ago = (): boolean => stamped(props) && drawn();
	const line = (): string => {
		const parts = [...shared];
		if (stamped(props) && !ago()) {
			const hour12 = read(props.hour12);
			const time = hour12
				? new Date(props.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12 })
				: stamp(props.timestamp, false).slice(11, 16);
			parts.unshift(`${time} ${hostZone(props.timestamp)}`);
		}
		// Keep throughput in the same wrapping text run as TTFT, not a competing baseline widget.
		if (rate !== undefined) parts.push(`${rate.toFixed(1)} tok/s`);
		const text = parts.join(" · ");
		return text && ago() ? ` · ${text}` : text;
	};
	return (
		<row
			role="omp.usage.turn"
			gap="none"
			align="baseline"
			title={() => (stamped(props) && !ago() ? stamp(props.timestamp, read(props.hour12)) : undefined)}
			term={{ metrics }}
		>
			{() => ago() && <elapsed key="ago" at={props.timestamp} format="ago" />}
			<text key="line" spans={() => [{ s: "dim", t: line() }]} />
		</row>
	);
}

export function UsageRow(props: UsageRowProps): JSXNode {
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
