import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildHarborEnv,
	buildResumeArgs,
	type Config,
	collectForwardEnv,
	dockerTaskArch,
	parseArgs,
	readTrials,
	resolveResumeConfig,
} from "../src/runner";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-runner-test-"));
	tmpDirs.push(dir);
	return dir;
}

describe("source-mount arch", () => {
	it("follows DOCKER_DEFAULT_PLATFORM over the daemon's native arch", () => {
		expect(dockerTaskArch("linux/amd64")).toBe("x64");
		expect(dockerTaskArch("linux/arm64")).toBe("arm64");
		expect(() => dockerTaskArch("linux/riscv64")).toThrow("only linux/amd64 and linux/arm64");
	});
});

/** parseArgs with the required --model already supplied. */
const parse = (...args: string[]) => parseArgs(["--model", "anthropic/claude-opus-4-8", ...args]);

describe("generic agent-arg / env passthrough", () => {
	it("forwards repeated --agent-arg as a JSON array, omitting the env var when none were passed", () => {
		const cfg = parse("--agent-arg", "--prewalk", "--agent-arg", "--prewalk-into", "--agent-arg", "google/x");
		expect(cfg.agentArgs).toEqual(["--prewalk", "--prewalk-into", "google/x"]);
		const env = buildHarborEnv(cfg, "/tmp/models.yml", null, "test");
		expect(JSON.parse(env.OMP_BENCH_AGENT_ARGS ?? "[]")).toEqual(cfg.agentArgs);
		expect(buildHarborEnv(parse(), "/tmp/models.yml", null, "test").OMP_BENCH_AGENT_ARGS).toBeUndefined();
	});

	it("explicit --providers is authoritative; the default derives from the model", () => {
		const providers = (...args: string[]) =>
			buildHarborEnv(parse(...args), "/tmp/models.yml", null, "test").OMP_BENCH_GATEWAY_PROVIDERS?.split(",");
		expect(providers("--providers", "google")).toEqual(["google"]);
		expect(providers()).toEqual(["anthropic"]);
	});

	it("forwards only explicit --env entries, never host PI_* values", () => {
		const saved = { secret: process.env.PI_CLIPROXY_MANAGEMENT_KEY, prompt: process.env.PI_INTENT_PROMPT };
		process.env.PI_CLIPROXY_MANAGEMENT_KEY = "host-secret";
		process.env.PI_INTENT_PROMPT = "host prompt";
		try {
			const cfg = parse("--env", "SOME_FLAG=1", "--env", "OTHER=two words", "--env", "PI_INTENT_PROMPT");
			expect(collectForwardEnv(cfg)).toEqual({
				SOME_FLAG: "1",
				OTHER: "two words",
				PI_INTENT_PROMPT: "host prompt",
			});
			const env = buildHarborEnv(parse(), "/tmp/models.yml", null, "test");
			expect(env.OMP_BENCH_FORWARD_ENV).toBeUndefined();
		} finally {
			if (saved.secret === undefined) delete process.env.PI_CLIPROXY_MANAGEMENT_KEY;
			else process.env.PI_CLIPROXY_MANAGEMENT_KEY = saved.secret;
			if (saved.prompt === undefined) delete process.env.PI_INTENT_PROMPT;
			else process.env.PI_INTENT_PROMPT = saved.prompt;
		}
	});
});

describe("--spotlight", () => {
	const spotlightOf = (cfg: Config) => {
		const env = buildHarborEnv(cfg, "/tmp/models.yml", null, "test");
		const settings = JSON.parse(env.OMP_BENCH_SETTINGS ?? "{}") as Record<string, unknown>;
		const forward = JSON.parse(env.OMP_BENCH_FORWARD_ENV ?? "{}") as Record<string, string>;
		return {
			enabled: settings["spotlight.experiment.enabled"],
			url: settings["spotlight.url"],
			key: forward.STENCIL_API_KEY,
		};
	};

	it("routes Spotlight through the gateway's /v1/spotlight with the gateway token", () => {
		expect(spotlightOf(parse("--spotlight", "--gateway-url", "http://gw:4000/", "--gateway-token", "tok"))).toEqual({
			enabled: true,
			url: "http://gw:4000/v1/spotlight",
			key: "tok",
		});
		expect(spotlightOf(parse("--spotlight", "--environment", "apple-container")).url).toBe(
			"http://192.168.64.1:4000/v1/spotlight",
		);
		expect(spotlightOf(parse())).toEqual({ enabled: undefined, url: undefined, key: undefined });
	});

	it("is rejected without the gateway", () => {
		expect(() => parse("--spotlight", "--no-gateway")).toThrow("--spotlight needs the auth gateway");
		expect(() => parse("--no-gateway", "--spotlight")).toThrow("--spotlight needs the auth gateway");
	});
});

describe("install modes", () => {
	it("defaults to source mode and publishes the mount contract to the agent", () => {
		const cfg = parse();
		expect(cfg.install).toBe("source");
		const mount = { arch: "arm64", depsDir: "/tmp/deps", nodeModules: ["node_modules"] };
		expect(buildHarborEnv(cfg, "/tmp/models.yml", null, "test", mount)).toMatchObject({
			OMP_BENCH_INSTALL: "source",
			OMP_BENCH_SOURCE_DIR: "/opt/omp/src",
			OMP_BENCH_SOURCE_BUN: "/opt/omp/bin/bun",
			OMP_BENCH_SOURCE_ARCH: "arm64",
		});
	});

	it("omits source mount env when no mount was prepared (binary/local runs)", () => {
		const env = buildHarborEnv(parse("--install", "local"), "/tmp/models.yml", "/tmp/omp.tgz", "test");
		expect(env.OMP_BENCH_INSTALL).toBe("local");
		expect(env.OMP_BENCH_SOURCE_DIR).toBeUndefined();
		expect(env.OMP_BENCH_SOURCE_ARCH).toBeUndefined();
	});

	it("--tarball implies a local (tarball) install", () => {
		expect(parse("--tarball", "/tmp/omp.tgz")).toMatchObject({ install: "local", build: false });
	});
});

describe("environment backends", () => {
	it("apple-container swaps the default gateway host unless --gateway-url is explicit, regardless of flag order", () => {
		expect(parse("--environment", "apple-container")).toMatchObject({
			envType: "apple-container",
			gatewayUrl: "http://192.168.64.1:4000",
		});
		const explicit = parse("--gateway-url", "http://10.0.0.5:9999", "--environment", "apple-container");
		expect(explicit.gatewayUrl).toBe("http://10.0.0.5:9999");
	});

	it.each([
		[["--not-a-real-flag"], /unknown flag/],
		[["--environment", "apple-container", "--host-network"], /docker-only/],
		[["--environment", "podman"], /--environment must be/],
	])("rejects %p", (args, error) => {
		expect(() => parse(...args)).toThrow(error);
	});
});

describe("live-trial cost probe", () => {
	it("accumulates usage incrementally across appended transcript writes", () => {
		const usage = (cost: number, input: number, output: number) =>
			`${JSON.stringify({
				type: "message_end",
				message: { role: "assistant", usage: { input, output, cacheRead: 0, cost: { total: cost } } },
			})}\n`;
		const jobDir = tmpDir();
		const log = path.join(jobDir, "task__abc", "agent", "omp.txt");
		fs.mkdirSync(path.dirname(log), { recursive: true });

		// First flush: one complete event plus a partial line mid-write.
		fs.writeFileSync(log, `${usage(0.5, 100, 10)}{"type":"mess`);
		let [trial] = readTrials(jobDir);
		expect(trial).toMatchObject({ status: "running", tokIn: 100 });
		expect(trial.costUsd).toBeCloseTo(0.5);

		// Only appended bytes are parsed: the first event must count once.
		fs.appendFileSync(log, `age_end"}\n${usage(0.25, 40, 4)}`);
		[trial] = readTrials(jobDir);
		expect(trial).toMatchObject({ tokIn: 140, tokOut: 14 });
		expect(trial.costUsd).toBeCloseTo(0.75);
	});
});

describe("resume", () => {
	const jobName = "job-x";
	function mkJob(opts: { envType?: string; managerConfig?: object; runnerConfig?: object }): string {
		const jobsDir = tmpDir();
		const jobDir = path.join(jobsDir, jobName);
		fs.mkdirSync(jobDir);
		fs.writeFileSync(
			path.join(jobDir, "config.json"),
			JSON.stringify({ environment: { type: opts.envType ?? "docker" } }),
		);
		if (opts.managerConfig) {
			const manager = {
				benchmark: "harbor",
				jobName,
				dataset: "swe-bench/swe-bench-verified",
				config: opts.managerConfig,
			};
			fs.writeFileSync(path.join(jobDir, "manager.json"), JSON.stringify(manager));
		}
		if (opts.runnerConfig) {
			const benchDir = path.join(jobsDir, "_bench", jobName);
			fs.mkdirSync(benchDir, { recursive: true });
			fs.writeFileSync(path.join(benchDir, "runner-config.json"), JSON.stringify(opts.runnerConfig));
		}
		return jobsDir;
	}
	const resume = (jobsDir: string, ...args: string[]) =>
		resolveResumeConfig(parseArgs(["--resume", jobName, "--jobs-dir", jobsDir, ...args]));

	it("recovers the full launch config from manager.json (API-launched runs)", () => {
		const jobsDir = mkJob({
			managerConfig: {
				benchmark: "harbor",
				model: "openai/gpt-5.6-sol",
				include: ["swe-bench/django__django-13837"],
				timeoutMultiplier: 2,
				extraArgs: ["--providers", "openai-codex", "--agent-arg", "--downshift", "--env", "FOO=bar"],
			},
		});
		expect(resume(jobsDir)).toMatchObject({
			jobName,
			jobsDir,
			models: ["openai/gpt-5.6-sol"],
			dataset: "swe-bench/swe-bench-verified",
			timeoutMultiplier: 2,
			providers: ["openai-codex"],
			agentArgs: ["--downshift"],
			env: { FOO: "bar" },
		});
	});

	it("prefers the runner-config.json snapshot and forces the recorded container backend", () => {
		const jobsDir = mkJob({
			envType: "apple-container",
			managerConfig: { model: "wrong/model" },
			runnerConfig: { models: ["anthropic/claude-opus-4-8"], envType: "docker", spotlight: true },
		});
		const cfg = resume(jobsDir, "--filter-error-type", "RewardFileNotFoundError");
		// config.json's recorded backend wins (incl. the gateway host swap); resume knobs come from the CLI.
		expect(cfg).toMatchObject({
			models: ["anthropic/claude-opus-4-8"],
			envType: "apple-container",
			filterErrorTypes: ["RewardFileNotFoundError"],
			spotlight: true,
		});
		expect(cfg.gatewayUrl).toContain("192.168.64.1");
		const settings = JSON.parse(buildHarborEnv(cfg, "/tmp/models.yml", null, "test").OMP_BENCH_SETTINGS ?? "{}");
		expect(settings["spotlight.url"]).toBe("http://192.168.64.1:4000/v1/spotlight");
	});

	it("rejects a job dir without a recorded launch config or without harbor's config.json", () => {
		const jobsDir = mkJob({});
		expect(() => resume(jobsDir)).toThrow(/no recorded launch config/);
		expect(() => resolveResumeConfig(parseArgs(["--resume", "ghost", "--jobs-dir", jobsDir]))).toThrow(
			/no harbor config.json/,
		);
	});

	it("re-adds harbor's CancelledError default when explicit -f filters would replace it", () => {
		const withFilters = parseArgs(["--resume", "j", "--filter-error-type", "RewardFileNotFoundError"]);
		expect(buildResumeArgs(withFilters, "/jobs/j")).toEqual([
			"job",
			"resume",
			"-p",
			"/jobs/j",
			"-f",
			"CancelledError",
			"-f",
			"RewardFileNotFoundError",
		]);
		// No explicit filters → no -f flags: harbor's own default applies.
		expect(buildResumeArgs(parseArgs(["--resume", "j"]), "/jobs/j")).toEqual(["job", "resume", "-p", "/jobs/j"]);
	});
});

describe("harbor telemetry", () => {
	let savedTelemetry: string | undefined;

	beforeEach(() => {
		savedTelemetry = process.env.HARBOR_TELEMETRY;
	});

	afterEach(() => {
		if (savedTelemetry === undefined) delete process.env.HARBOR_TELEMETRY;
		else process.env.HARBOR_TELEMETRY = savedTelemetry;
	});

	it("defaults telemetry off for a managed agent when unset", () => {
		delete process.env.HARBOR_TELEMETRY;
		expect(buildHarborEnv(parse(), "/tmp/models.yml", null, "test").HARBOR_TELEMETRY).toBe("0");
	});

	it("defaults blank telemetry off before the unmanaged-agent early return", () => {
		process.env.HARBOR_TELEMETRY = " \t ";
		const cfg = parse("--agent", "nop");
		expect(buildHarborEnv(cfg, "/tmp/models.yml", null, "test").HARBOR_TELEMETRY).toBe("0");
	});

	it("keeps a non-blank caller telemetry value", () => {
		process.env.HARBOR_TELEMETRY = "1";
		expect(buildHarborEnv(parse(), "/tmp/models.yml", null, "test").HARBOR_TELEMETRY).toBe("1");
	});
});
