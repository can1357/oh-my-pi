import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * OTEL_* values from OMP's own `.env` files stay out of `process.env`; the OpenTelemetry SDK only sees
 * them inside `withOmpOtelEnv` while constructing exporters. The exporter case guards that SDK assumption:
 * moving env reads to export time would silently export to the default endpoint without auth.
 */
const probePath = path.join(import.meta.dir, "otel-env-window-probe.ts");
const tempDirs: TempDir[] = [];

// Every variable `dirs.ts` consults to pick the profile, agent dir or config/state roots. A probe child
// must not inherit any of them from the developer's shell (e.g. OMP_PROFILE beats PI_PROFILE, and a
// named profile ignores PI_CODING_AGENT_DIR), or it would read a different agent dir than its fixture.
const DIR_RESOLUTION_ENV_RESET = {
	OMP_PROFILE: undefined,
	PI_PROFILE: undefined,
	PI_CONFIG_DIR: undefined,
	XDG_DATA_HOME: undefined,
	XDG_STATE_HOME: undefined,
	XDG_CACHE_HOME: undefined,
};

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
}, 30_000);

interface ReceivedRequest {
	path: string;
	headers: Record<string, string>;
	body: string;
}

type ProbeMode = "gate" | "exporter" | "init" | "init-log-none" | "init-disabled";

async function runProbe(mode: ProbeMode, extraAgentEnv: string[] = []) {
	const requests: ReceivedRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			requests.push({
				path: new URL(req.url).pathname,
				headers: Object.fromEntries(req.headers),
				body: Buffer.from(await req.arrayBuffer()).toString("latin1"),
			});
			return new Response('{"partialSuccess":{}}', { headers: { "content-type": "application/json" } });
		},
	});
	try {
		const tmp = TempDir.createSync("omp-otel-window-");
		tempDirs.push(tmp);
		const home = tmp.path();
		const agentDir = tmp.join("agent");
		const cwd = tmp.join("project");
		fs.mkdirSync(cwd);
		await Bun.write(
			path.join(agentDir, ".env"),
			mode === "gate"
				? "PLAIN_PROBE=1"
				: [
						`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:${server.port}/agent-file/v1/traces`,
						"OTEL_EXPORTER_OTLP_TRACES_HEADERS=x-omp-probe=from-agent-file-traces",
						"OTEL_TRACES_EXPORTER=otlp",
						`OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:${server.port}/agent-file/v1/logs`,
						"OTEL_EXPORTER_OTLP_LOGS_HEADERS=x-omp-probe=from-agent-file-logs",
						"OTEL_LOGS_EXPORTER=otlp",
						`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:${server.port}/agent-file/v1/metrics`,
						"OTEL_EXPORTER_OTLP_METRICS_HEADERS=x-omp-probe=from-agent-file-metrics",
						"OTEL_METRICS_EXPORTER=otlp",
						...extraAgentEnv,
					].join("\n"),
		);
		const proc = Bun.spawn([process.execPath, probePath, mode], {
			cwd,
			env: {
				// Drop every inherited OTEL_* name, not a fixed list: a developer's shell may export
				// others (OTEL_LOG_LEVEL, OTEL_PROPAGATORS, ...) that would change what the probe sees.
				...Object.fromEntries(
					Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("OTEL_")),
				),
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: agentDir,
				...DIR_RESOLUTION_ENV_RESET,
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		const line = stdout.split("\n").find(entry => entry.startsWith("PROBE: "));
		if (!line) throw new Error(`probe printed no result: ${stdout}${stderr}`);
		return { result: JSON.parse(line.slice("PROBE: ".length)) as Record<string, string[] | boolean>, requests };
	} finally {
		await server.stop(true);
	}
}

function requestsTo(requests: ReceivedRequest[], signalPath: string): ReceivedRequest[] {
	return requests.filter(request => request.path === `/agent-file/v1/${signalPath}`);
}

describe("OMP-owned OTEL_* and the OpenTelemetry SDK", () => {
	it("stays disabled when no OTLP endpoint is configured anywhere", async () => {
		// Runs in a clean HOME/agent dir: the in-process private map is seeded from the developer's real .env files.
		const { result } = await runProbe("gate");
		expect(result.enabled).toBe(false);
	}, 20_000);

	it("an exporter built inside withOmpOtelEnv exports with the agent .env endpoint and headers", async () => {
		const { result, requests } = await runProbe("exporter");
		expect(result.afterWindow).toEqual([]);
		expect(requests).toHaveLength(1);
		expect(requests[0].path).toBe("/agent-file/v1/traces");
		expect(requests[0].headers["x-omp-probe"]).toBe("from-agent-file-traces");
	}, 20_000);

	it("initTelemetryExport exports traces, logs and metrics from the agent .env without leaving OTEL_* in process.env", async () => {
		const { result, requests } = await runProbe("init", [
			"OTEL_RESOURCE_ATTRIBUTES=user.email=probe%40example.test",
			"OTEL_SERVICE_NAME=otel-env-window-probe",
		]);
		expect(result.afterInit).toEqual([]);
		// Nothing may reach a default endpoint; every request carries its own signal's agent-file path.
		expect(requests.every(request => request.path.startsWith("/agent-file/v1/"))).toBe(true);
		for (const signal of ["traces", "logs", "metrics"]) {
			const signalRequests = requestsTo(requests, signal);
			expect(signalRequests.length, signal).toBeGreaterThan(0);
			for (const request of signalRequests) {
				expect(request.headers["x-omp-probe"], signal).toBe(`from-agent-file-${signal}`);
				expect(request.body, signal).toContain("user.email");
				expect(request.body, signal).toContain("probe@example.test");
				expect(request.body, signal).toContain("otel-env-window-probe");
			}
		}
		expect(requestsTo(requests, "logs").some(request => request.body.includes("probe-log-record-7731"))).toBe(true);
		expect(requestsTo(requests, "metrics").some(request => request.body.includes("probe.counter"))).toBe(true);
	}, 30_000);

	it.each<[string, ProbeMode, string[], Record<"traces" | "logs" | "metrics", boolean | undefined>]>([
		[
			"OTEL_LOG_LEVEL=none",
			"init-log-none",
			["OTEL_LOG_LEVEL=none"],
			{ traces: true, logs: false, metrics: undefined },
		],
		[
			"OTEL_LOGS_EXPORTER=none and OTEL_METRICS_EXPORTER=none",
			"init",
			["OTEL_LOGS_EXPORTER=none", "OTEL_METRICS_EXPORTER=none"],
			{ traces: true, logs: false, metrics: false },
		],
		[
			"OTEL_TRACES_EXPORTER=none",
			"init",
			["OTEL_TRACES_EXPORTER=none"],
			{ traces: false, logs: true, metrics: undefined },
		],
	])(
		"honors %s from the agent .env",
		async (_label, mode, env, exported) => {
			const { requests } = await runProbe(mode, env);
			for (const [signal, expected] of Object.entries(exported)) {
				if (expected !== undefined) expect(requestsTo(requests, signal).length > 0, signal).toBe(expected);
			}
		},
		30_000,
	);

	it("honors OTEL_SDK_DISABLED=true from the agent .env", async () => {
		const { requests } = await runProbe("init-disabled", ["OTEL_SDK_DISABLED=true"]);
		expect(requests).toEqual([]);
	}, 30_000);

	it.each<[string, string[], number]>([
		["leaves span attribute values whole without a limit", [], 40],
		["truncates them at OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT", ["OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT=16"], 4],
		["falls back to OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT", ["OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT=16"], 4],
		[
			"falls back past an invalid OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT",
			["OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT=lots", "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT=16"],
			4,
		],
	])(
		"%s",
		async (_label, env, keptZs) => {
			const { requests } = await runProbe("init", env);
			const body = requestsTo(requests, "traces")
				.map(request => request.body)
				.join("");
			expect(body.match(/trunc-probe-(Z*)/)?.[1]).toHaveLength(keptZs);
		},
		30_000,
	);
});
