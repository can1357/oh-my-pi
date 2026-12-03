/**
 * OTLP provider registration and signal recording for telemetry export.
 *
 * Loaded on demand by `./telemetry-export` only when an `OTEL_*` endpoint is
 * configured — the OTel SDK + OTLP exporter graph costs ~100ms of module
 * evaluation, so it must stay out of default CLI startup.
 *
 * Only the `http/protobuf` transport is supported — an
 * `OTEL_EXPORTER_OTLP*_PROTOCOL` of `grpc` or `http/json` declines rather than
 * misrouting protobuf payloads. The exporter line is pinned to the 0.301/3.1
 * family validated under Bun by the real-export tests; the 1.x OTLP line
 * deadlocks when its `req.on("close")` handler fires after a successful export.
 */
import type {
	AgentRunCoverage,
	AgentRunSummary,
	AgentTelemetryConfig,
	AgentTelemetryWarning,
	ChatUsageEvent,
	CostEstimate,
	CostEstimatorContext,
	ToolStatus,
} from "@oh-my-pi/pi-agent-core";
import { $env, $otelEnv, logger, postmortem, untilAborted, withOmpOtelEnv } from "@oh-my-pi/pi-utils";
import {
	type Attributes,
	type Counter,
	type Context,
	context,
	defaultTextMapGetter,
	type Histogram,
	logs,
	type Logger as OtelLogger,
	type Meter,
	metrics,
	ROOT_CONTEXT,
	SeverityNumber,
	trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { detectResources, envDetector, resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { TelemetryModelPricingResolver, TelemetrySignalConfig } from "./telemetry-export";

/**
 * Periodic flush interval. A long-lived `omp` process (the ACP server is
 * spawned once and reused across many turns) would otherwise hold finished
 * telemetry until a batch window elapses or the process exits.
 */
const FLUSH_INTERVAL_MS = 30_000;
/** OTLP delivery is best-effort at process exit; a stalled collector must not hold the terminal open. */
const SHUTDOWN_EXPORT_BUDGET_MS = 750;

const SERVICE_NAME = "oh-my-pi";

type OtelLogLevel = "none" | logger.LogLevel;

const LOG_SEVERITY: Record<logger.LogLevel, SeverityNumber> = {
	error: SeverityNumber.ERROR,
	warn: SeverityNumber.WARN,
	info: SeverityNumber.INFO,
	debug: SeverityNumber.DEBUG,
};

const LOG_LEVEL_WEIGHT: Record<logger.LogLevel, number> = {
	error: 0,
	warn: 1,
	info: 2,
	debug: 3,
};

const TOOL_STATUSES = ["ok", "error", "skipped", "blocked", "timeout", "aborted"] satisfies readonly ToolStatus[];

let traceProvider: TracerProvider | undefined;
let logProvider: LoggerProvider | undefined;
let meterProvider: MeterProvider | undefined;
let metricRecorder: AgentMetricRecorder | undefined;
let otelLogger: OtelLogger | undefined;
let unregisterLogSink: (() => void) | undefined;
let startupParent: Context | undefined;
let startupAttributes: Attributes | undefined;
let startupAgentName: string | undefined;

function parseTraceJson(value: string | undefined): unknown {
	if (!value) return undefined;
	try {
		return JSON.parse(value);
	} catch {
		return undefined;
	}
}

function readTraceStartupContext(): void {
	const extracted = new W3CTraceContextPropagator().extract(
		ROOT_CONTEXT,
		{ traceparent: $env.TRACEPARENT, tracestate: $env.TRACESTATE },
		defaultTextMapGetter,
	);
	if (trace.getSpanContext(extracted)) startupParent = extracted;

	const attributes: Attributes = {};
	const metadata = parseTraceJson($env.OMP_TRACE_METADATA);
	if (metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)) {
		attributes.metadata = $env.OMP_TRACE_METADATA;
	}
	const tags = parseTraceJson($env.OMP_TRACE_TAGS);
	if (Array.isArray(tags) && tags.every(tag => typeof tag === "string")) attributes["tag.tags"] = tags;
	const userId = $env.OMP_TRACE_USER_ID?.trim();
	if (userId) attributes["user.id"] = userId;
	if (Object.keys(attributes).length > 0) startupAttributes = attributes;
	startupAgentName = $env.OMP_TRACE_AGENT_NAME?.trim() || "omp";
}

/** Whether {@link registerProviders} registered any real OTLP signal provider. */
export function isTelemetryExportEnabled(): boolean {
	if (traceProvider) return true;
	if (logProvider) return true;
	if (meterProvider) return true;
	return false;
}

/**
 * Report the request's provider-computed `Usage.cost` as the telemetry cost.
 *
 * The resolver only decides whether the model's price is known, by registry
 * provider id and requested model id. The USD values are the ones the
 * provider already computed and persisted, never a recomputation.
 */
export function estimateProviderCost(
	context: CostEstimatorContext,
	modelPricingResolver: TelemetryModelPricingResolver,
): CostEstimate {
	const providerId = context.providerId ?? context.provider;
	const modelId = context.modelId ?? context.model;
	if (!modelPricingResolver(providerId, modelId)) {
		// Without pricing, a reported charge can be kept in Usage.cost.input for
		// additive bookkeeping. It is not an actual input charge.
		return context.usageCost.total === 0
			? { unavailable: "model_price_unavailable" }
			: { usd: context.usageCost.total };
	}
	return {
		usd: context.usageCost.total,
		inputUsd: context.usageCost.input,
		outputUsd: context.usageCost.output,
		cacheReadUsd: context.usageCost.cacheRead,
		cacheWriteUsd: context.usageCost.cacheWrite,
	};
}

/**
 * Merge startup trace context and OTLP hooks into an existing config.
 * Caller-supplied attributes, identity, parent, and cost estimator take precedence.
 */
export function createTelemetryExportConfig(
	config: AgentTelemetryConfig | undefined,
	modelPricingResolver?: TelemetryModelPricingResolver,
): AgentTelemetryConfig | undefined {
	if (!isTelemetryExportEnabled()) return config;
	const costEstimator =
		config?.costEstimator ??
		(modelPricingResolver
			? (context: CostEstimatorContext) => estimateProviderCost(context, modelPricingResolver)
			: undefined);
	return {
		...config,
		...(startupParent && !config?.parentContext ? { parentContext: startupParent } : {}),
		...(startupAttributes ? { attributes: { ...startupAttributes, ...config?.attributes } } : {}),
		...(startupAgentName && !config?.agent?.name ? { agent: { ...config?.agent, name: startupAgentName } } : {}),
		...(costEstimator ? { costEstimator } : {}),
		onChatUsage: async event => {
			await config?.onChatUsage?.(event);
			metricRecorder?.recordChatUsage(event);
		},
		onRunEnd: (summary, coverage) => {
			config?.onRunEnd?.(summary, coverage);
			metricRecorder?.recordRun(summary, coverage);
			emitRunSummaryLog(summary, coverage);
		},
		onTelemetryWarning: warning => {
			config?.onTelemetryWarning?.(warning);
			emitTelemetryWarningLog(warning);
		},
	};
}

/**
 * Register global trace/log/meter providers for the enabled signals.
 *
 * The OpenTelemetry SDK reads its `OTEL_*` configuration (exporter endpoint,
 * headers, timeouts, compression, resource attributes) from
 * `process.env` at construction. OMP keeps the values from its own `.env` files
 * out of the process environment, so everything that constructs SDK objects runs
 * in one synchronous {@link withOmpOtelEnv} window. Nothing here awaits, and the
 * SDK reads no `OTEL_*` setting at export time; `test/otel-env-window.test.ts`
 * guards the latter.
 */
export async function registerProviders(signalConfig: TelemetrySignalConfig): Promise<void> {
	withOmpOtelEnv(() => {
		// `envDetector` parses OTEL_RESOURCE_ATTRIBUTES (percent-decoded, per spec) and
		// OTEL_SERVICE_NAME; merged last so both take precedence over the fallback
		// service.name — with OTEL_SERVICE_NAME still winning service.name inside the
		// detector itself.
		const resource = resourceFromAttributes({ "service.name": SERVICE_NAME }).merge(
			detectResources({ detectors: [envDetector] }),
		);

		if (signalConfig.trace) {
			readTraceStartupContext();
			const exporter = new OTLPTraceExporter();
			// sdk-trace's standalone processor doesn't load batch settings from the environment.
			const batchSize = Number($otelEnv("OTEL_BSP_MAX_EXPORT_BATCH_SIZE"));
			const maxExportBatchSize = Number.isSafeInteger(batchSize) && batchSize > 0 ? batchSize : undefined;
			traceProvider = new TracerProvider({
				resource,
				spanProcessors: [new BatchSpanProcessor({ exporter, maxExportBatchSize })],
			});
			trace.setGlobalTracerProvider(traceProvider);
			context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
		}

		if (signalConfig.metric) {
			const exporter = new OTLPMetricExporter();
			meterProvider = new MeterProvider({
				resource,
				readers: [new PeriodicExportingMetricReader({ exporter })],
			});
			metrics.setGlobalMeterProvider(meterProvider);
			metricRecorder = new AgentMetricRecorder(metrics.getMeter("@oh-my-pi/pi-coding-agent"));
		}

		if (signalConfig.log) {
			const exporter = new OTLPLogExporter();
			logProvider = new LoggerProvider({
				resource,
				processors: [new BatchLogRecordProcessor({ exporter })],
			});
			logs.setGlobalLoggerProvider(logProvider);
			otelLogger = logProvider.getLogger("@oh-my-pi/pi-coding-agent");
			unregisterLogSink = logger.registerLogSink(event => {
				emitOtelLog(
					event.level,
					event.message,
					logAttributesFromContext(event.context),
					"omp.log",
					event.timestamp,
				);
			});
		}
	});

	const flushTimer = setInterval(() => {
		flushTelemetryExport().catch(() => {});
	}, FLUSH_INTERVAL_MS);
	flushTimer.unref();

	postmortem.register("otel-export", async () => {
		clearInterval(flushTimer);
		unregisterLogSink?.();
		unregisterLogSink = undefined;
		const shutdowns: Promise<void>[] = [];
		if (traceProvider) shutdowns.push(traceProvider.shutdown());
		if (logProvider) shutdowns.push(logProvider.shutdown());
		if (meterProvider) shutdowns.push(meterProvider.shutdown());
		const timeout = AbortSignal.timeout(SHUTDOWN_EXPORT_BUDGET_MS);
		try {
			await untilAborted(timeout, Promise.all(shutdowns));
		} catch (error) {
			if (!timeout.aborted) throw error;
			logger.warn("OTLP export did not finish before process exit", { timeoutMs: SHUTDOWN_EXPORT_BUDGET_MS });
		}
	});
}

class AgentMetricRecorder {
	readonly #tokenUsage: Histogram<Attributes>;
	readonly #chatCostUsd: Counter<Attributes>;
	readonly #runs: Counter<Attributes>;
	readonly #steps: Counter<Attributes>;
	readonly #chatCalls: Counter<Attributes>;
	readonly #chatDurationMs: Histogram<Attributes>;
	readonly #toolCalls: Counter<Attributes>;
	readonly #toolDurationMs: Histogram<Attributes>;
	readonly #errors: Counter<Attributes>;

	constructor(meter: Meter) {
		this.#tokenUsage = meter.createHistogram("gen_ai.client.token.usage", {
			description: "Token usage reported by GenAI chat calls.",
			unit: "{token}",
		});
		this.#chatCostUsd = meter.createCounter("omp.agent.chat.cost.estimated_usd", {
			description: "Estimated USD cost for completed chat calls.",
			unit: "USD",
		});
		this.#runs = meter.createCounter("omp.agent.runs", {
			description: "Completed agent runs.",
			unit: "{run}",
		});
		this.#steps = meter.createCounter("omp.agent.steps", {
			description: "Agent loop steps completed inside a run.",
			unit: "{step}",
		});
		this.#chatCalls = meter.createCounter("omp.agent.chat.calls", {
			description: "Chat calls completed inside agent runs.",
			unit: "{call}",
		});
		this.#chatDurationMs = meter.createHistogram("omp.agent.chat.duration", {
			description: "Total chat latency observed in an agent run.",
			unit: "ms",
		});
		this.#toolCalls = meter.createCounter("omp.agent.tool.calls", {
			description: "Tool calls completed inside agent runs.",
			unit: "{call}",
		});
		this.#toolDurationMs = meter.createHistogram("omp.agent.tool.duration", {
			description: "Total tool latency observed in an agent run.",
			unit: "ms",
		});
		this.#errors = meter.createCounter("omp.agent.errors", {
			description: "Errors observed in chat and tool execution.",
			unit: "{error}",
		});
	}

	recordChatUsage(event: ChatUsageEvent): void {
		const baseAttrs = metricAttributes({
			"gen_ai.operation.name": event.operation,
			"gen_ai.provider.name": event.provider,
			"gen_ai.request.model": event.model,
			"gen_ai.response.service_tier": event.serviceTier,
			"omp.gen_ai.agent.id": event.agent?.id,
			"omp.gen_ai.agent.name": event.agent?.name,
		});

		this.#recordToken(event.usage.inputTokens, baseAttrs, "input");
		this.#recordToken(event.usage.outputTokens, baseAttrs, "output");
		this.#recordToken(event.usage.totalTokens, baseAttrs, "total");
		this.#recordToken(event.usage.cachedInputTokens, baseAttrs, "cache_read_input");
		this.#recordToken(event.usage.cacheWriteTokens, baseAttrs, "cache_write_input");
		this.#recordToken(event.usage.reasoningOutputTokens, baseAttrs, "reasoning_output");

		if (event.cost && "usd" in event.cost && event.cost.usd > 0) {
			this.#chatCostUsd.add(event.cost.usd, baseAttrs);
		}
	}

	recordRun(summary: AgentRunSummary, coverage: AgentRunCoverage): void {
		const runAttrs = metricAttributes({
			"omp.agent.models_used.count": coverage.modelsUsed.length,
			"omp.agent.providers_used.count": coverage.providersUsed.length,
			"omp.agent.tools_available.count": coverage.toolsAvailable.length,
			"omp.agent.tools_invoked.count": coverage.toolsInvoked.length,
			"omp.agent.tools_unused.count": coverage.toolsUnused.length,
		});

		this.#runs.add(1, runAttrs);
		if (summary.stepCount > 0) this.#steps.add(summary.stepCount, runAttrs);
		if (summary.chats.totalLatencyMs > 0) this.#chatDurationMs.record(summary.chats.totalLatencyMs, runAttrs);

		for (const reason in summary.chats.byStopReason) {
			const count = summary.chats.byStopReason[reason];
			if (count > 0)
				this.#chatCalls.add(count, metricAttributes({ ...runAttrs, "gen_ai.response.finish_reason": reason }));
		}
		for (const toolName in summary.tools.byName) {
			const counters = summary.tools.byName[toolName];
			const toolAttrs = metricAttributes({ ...runAttrs, "gen_ai.tool.name": toolName });
			if (counters.totalLatencyMs > 0) this.#toolDurationMs.record(counters.totalLatencyMs, toolAttrs);
			for (const status of TOOL_STATUSES) {
				const count = counters[status];
				if (count > 0) this.#toolCalls.add(count, metricAttributes({ ...toolAttrs, "omp.tool.status": status }));
			}
		}
		for (const errorType in summary.errors.byType) {
			const count = summary.errors.byType[errorType];
			if (count > 0) this.#errors.add(count, metricAttributes({ ...runAttrs, "error.type": errorType }));
		}
	}

	#recordToken(value: number | undefined, baseAttrs: Attributes, tokenType: string): void {
		if (!value || value <= 0) return;
		this.#tokenUsage.record(value, metricAttributes({ ...baseAttrs, "gen_ai.token.type": tokenType }));
	}
}

function metricAttributes(fields: Readonly<Record<string, unknown>>): Attributes {
	const out: Attributes = {};
	for (const key in fields) {
		const value = fields[key];
		if (value === undefined || value === null) continue;
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
			out[key] = value;
			continue;
		}
		const text = String(value);
		if (text.length > 0) out[key] = text;
	}
	return out;
}

function emitRunSummaryLog(summary: AgentRunSummary, coverage: AgentRunCoverage): void {
	emitOtelLog(
		"info",
		"agent run completed",
		{
			"omp.agent.step_count": summary.stepCount,
			"omp.agent.chats.total": summary.chats.total,
			"omp.agent.chats.total_latency_ms": summary.chats.totalLatencyMs,
			"omp.agent.tools.total": summary.tools.total,
			"omp.agent.tools.ok": summary.tools.ok,
			"omp.agent.tools.error": summary.tools.error,
			"omp.agent.tools.skipped": summary.tools.skipped,
			"omp.agent.tools.blocked": summary.tools.blocked,
			"omp.agent.tools.timeout": summary.tools.timeout,
			"omp.agent.tools.aborted": summary.tools.aborted,
			"omp.agent.tools.total_latency_ms": summary.tools.totalLatencyMs,
			"omp.agent.usage.input_tokens": summary.usage.inputTokens,
			"omp.agent.usage.output_tokens": summary.usage.outputTokens,
			"omp.agent.usage.cached_input_tokens": summary.usage.cachedInputTokens,
			"omp.agent.usage.cache_write_tokens": summary.usage.cacheWriteTokens,
			"omp.agent.usage.reasoning_output_tokens": summary.usage.reasoningOutputTokens,
			"omp.agent.usage.total_tokens": summary.usage.totalTokens,
			"omp.agent.cost.estimated_usd": summary.cost.estimatedUsd,
			"omp.agent.cost.unavailable_reasons": summary.cost.unavailableReasons.join(","),
			"omp.agent.errors.total": summary.errors.total,
			"omp.agent.coverage.tools_available": coverage.toolsAvailable.join(","),
			"omp.agent.coverage.tools_invoked": coverage.toolsInvoked.join(","),
			"omp.agent.coverage.tools_unused": coverage.toolsUnused.join(","),
			"omp.agent.coverage.models_used": coverage.modelsUsed.join(","),
			"omp.agent.coverage.providers_used": coverage.providersUsed.join(","),
		},
		"omp.agent.run.completed",
	);
}

function emitTelemetryWarningLog(warning: AgentTelemetryWarning): void {
	const attrs = logAttributesFromContext({
		code: warning.code,
		error: warning.error,
	});
	emitOtelLog("warn", warning.message, attrs, "omp.telemetry.warning");
}

function emitOtelLog(
	level: logger.LogLevel,
	body: string,
	attributes: Attributes,
	eventName: string,
	timestamp = new Date(),
): void {
	if (!otelLogger) return;
	const minLevel = parseOtelLogLevel($otelEnv("OTEL_LOG_LEVEL"));
	if (minLevel === "none") return;
	if (LOG_LEVEL_WEIGHT[level] > LOG_LEVEL_WEIGHT[minLevel]) return;
	otelLogger.emit({
		eventName,
		timestamp,
		observedTimestamp: new Date(),
		severityNumber: LOG_SEVERITY[level],
		severityText: level.toUpperCase(),
		body,
		attributes,
		context: context.active(),
	});
}

function parseOtelLogLevel(raw: string | undefined): OtelLogLevel {
	if (!raw) return "info";
	switch (raw.trim().toLowerCase()) {
		case "none":
			return "none";
		case "error":
			return "error";
		case "warn":
		case "warning":
			return "warn";
		case "debug":
			return "debug";
		default:
			return "info";
	}
}

function logAttributesFromContext(input: Record<string, unknown> | undefined): Attributes {
	const out: Attributes = { "process.pid": process.pid };
	if (!input) return out;
	for (const key in input) {
		const attr = logAttributeValue(input[key]);
		if (attr !== undefined) out[key] = attr;
	}
	return out;
}

function logAttributeValue(value: unknown): string | number | boolean | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
	if (value instanceof Error) {
		return `${value.name}: ${value.message}`;
	}
	try {
		const text = JSON.stringify(value);
		if (text && text.length > 0) return text;
	} catch {
		return String(value);
	}
	return String(value);
}

/** Flush buffered spans, log records, and metrics across all registered providers. */
export async function flushTelemetryExport(): Promise<void> {
	const flushes: Promise<void>[] = [];
	if (traceProvider) flushes.push(traceProvider.forceFlush());
	if (logProvider) flushes.push(logProvider.forceFlush());
	if (meterProvider) flushes.push(meterProvider.forceFlush());
	await Promise.all(flushes);
}
