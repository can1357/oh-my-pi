import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { CostEstimatorContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initTelemetryExport, isTelemetryExportEnabled } from "@oh-my-pi/pi-coding-agent/telemetry-export";
import { estimateProviderCost } from "@oh-my-pi/pi-coding-agent/telemetry-export-otlp";
import { cfgTelemetryOtlpExportEnabled } from "@oh-my-pi/pi-coding-agent/telemetry-settings";

const OTEL_KEYS = [
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
	"OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
	"OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
	"OTEL_EXPORTER_OTLP_PROTOCOL",
	"OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
	"OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
	"OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
	"OTEL_SDK_DISABLED",
	"OTEL_TRACES_EXPORTER",
	"OTEL_LOGS_EXPORTER",
	"OTEL_METRICS_EXPORTER",
] as const;

let saved: Record<string, string | undefined>;
const tempDirs: string[] = [];

/**
 * Environment for a probe subprocess that must not read the developer's real
 * omp dotenv files (omp keeps `OTEL_*` from them in a private map that the SDK
 * window exposes): an empty HOME and agent dir, with every variable `dirs.ts`
 * uses to locate them cleared.
 */
async function cleanProbeEnv(): Promise<Record<string, string | undefined>> {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-otel-gating-"));
	tempDirs.push(home);
	return {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		OMP_PROFILE: undefined,
		PI_PROFILE: undefined,
		PI_CODING_AGENT_DIR: undefined,
		PI_CONFIG_DIR: undefined,
		XDG_DATA_HOME: undefined,
		XDG_STATE_HOME: undefined,
		XDG_CACHE_HOME: undefined,
	};
}

beforeEach(() => {
	saved = Object.fromEntries(OTEL_KEYS.map(k => [k, process.env[k]]));
	for (const k of OTEL_KEYS) delete process.env[k];
});

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { force: true, recursive: true })));
	for (const k of OTEL_KEYS) {
		const v = saved[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

const traces = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://localhost:4318/v1/traces" };
const all = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" };
const disabled = { OTEL_TRACES_EXPORTER: "none", OTEL_LOGS_EXPORTER: "none", OTEL_METRICS_EXPORTER: "none" };

// Negative probes never register a global provider; positive probes require subprocesses.
it.each([
	["user opts out", traces, false],
	["SDK disabled", { ...all, OTEL_SDK_DISABLED: "TRUE" }, true],
	["traces disabled", { ...traces, OTEL_TRACES_EXPORTER: "none" }, true],
	["unsupported gRPC", { ...all, OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" }, true],
	["unsupported traces encoding", { ...traces, OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/json" }, true],
	["all signals disabled", { ...all, ...disabled }, true],
	["case-insensitive exporter opt-out", { ...all, ...disabled, OTEL_TRACES_EXPORTER: "otlp,None" }, true],
] as const)("keeps telemetry off when %s", async (_name, env, enabled) => {
	Object.assign(process.env, env);
	const settings = Settings.isolated({ "telemetry.otlpExportEnabled": enabled });
	await initTelemetryExport(cfgTelemetryOtlpExportEnabled.get(settings));
	expect(isTelemetryExportEnabled()).toBe(false);
});

async function runProbe(relativePath: string, env: Record<string, string | undefined>, capture = false) {
	const probe = fileURLToPath(new URL(relativePath, import.meta.url));
	const proc = Bun.spawn([process.execPath, probe], {
		env,
		stdin: "ignore",
		stdout: capture ? "pipe" : "ignore",
		stderr: "inherit",
	});
	const output = proc.stdout ? new Response(proc.stdout).text() : undefined;
	return { code: await proc.exited, output: (await output)?.trim() };
}

it("does not send OTLP for explicit console exporters", async () => {
	expect(await runProbe("./otel-non-otlp-probe.ts", await cleanProbeEnv(), true)).toEqual({
		code: 0,
		output: "PROBE: NO_EXPORT",
	});
}, 10_000);

it("exports traces, logs, metrics and merged resource attributes", async () => {
	const probes = ["./otel-export-probe.ts", "./otel-signals-probe.ts", "./otel-resource-probe.ts"];
	const results = await Promise.all(probes.map(async probe => (await runProbe(probe, await cleanProbeEnv())).code));
	expect(results).toEqual([0, 0, 0]);
}, 20_000);

it("exits promptly when the collector accepts logs but never responds", async () => {
	expect((await runProbe("./fixtures/otel-shutdown-probe.ts", { ...process.env })).code).toBe(0);
}, 15_000);

describe("OTLP metric identity", () => {
	async function runMetricIdentityProbe(mode: "default" | "pinned") {
		const probe = fileURLToPath(new URL("./otel-instance-id-probe.ts", import.meta.url));
		const proc = Bun.spawn([process.execPath, probe, mode], {
			env: await cleanProbeEnv(),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const output = new Response(proc.stdout).text();
		const exitCode = await proc.exited;
		return { exitCode, output: (await output).trim() };
	}

	it("exports a generated service.instance.id and keeps the spawn agent id off metric series", async () => {
		expect(await runMetricIdentityProbe("default")).toEqual({ exitCode: 0, output: "PROBE: RECEIVED" });
	}, 20_000);

	it("lets OTEL_RESOURCE_ATTRIBUTES pin service.instance.id over the generated one", async () => {
		expect(await runMetricIdentityProbe("pinned")).toEqual({ exitCode: 0, output: "PROBE: RECEIVED" });
	}, 20_000);
});

describe("estimateProviderCost", () => {
	// A Codex subscription request: OTel labels the provider `openai`, and the
	// response may name a served model rather than the requested one.
	const context: CostEstimatorContext = {
		provider: "openai",
		providerId: "openai-codex",
		model: "served-model",
		modelId: "requested-model",
		serviceTier: undefined,
		usage: {
			inputTokens: 1_500,
			outputTokens: 500,
			totalTokens: 2_000,
			cachedInputTokens: 400,
			cacheWriteTokens: 100,
			reasoningOutputTokens: 0,
		},
		usageCost: { input: 0.2, output: 0.8, cacheRead: 0.04, cacheWrite: 0.06, total: 1.1 },
	};

	it("reports the request's computed cost when the requested model has known pricing", () => {
		const result = estimateProviderCost(
			context,
			(providerId, modelId) => providerId === "openai-codex" && modelId === "requested-model",
		);

		expect(result).toEqual({ usd: 1.1, inputUsd: 0.2, outputUsd: 0.8 });
	});
	it("preserves a provider-reported charge while distinguishing unpriced zero from a free priced request", () => {
		const providerReported: CostEstimatorContext = {
			...context,
			usageCost: { input: 0.42, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.42 },
		};
		expect(estimateProviderCost(providerReported, () => false)).toEqual({
			usd: 0.42,
			inputUsd: 0.42,
			outputUsd: 0,
		});

		const unpricedZero: CostEstimatorContext = {
			...context,
			usageCost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		expect(estimateProviderCost(unpricedZero, () => false)).toEqual({ unavailable: "model_price_unavailable" });
		expect(estimateProviderCost(unpricedZero, () => true)).toEqual({
			usd: 0,
			inputUsd: 0,
			outputUsd: 0,
		});
	});
});
