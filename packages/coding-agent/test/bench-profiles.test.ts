import { expect, it } from "bun:test";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	Effort,
} from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { runBenchCommand } from "@oh-my-pi/pi-coding-agent/cli/bench-cli";
import type { BenchModelRegistry } from "@oh-my-pi/pi-coding-agent/cli/bench-runtime";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

const acmeModel = (id: string, maxTokens: number, contextWindow: number, reasoning = false) =>
	buildModel({
		provider: "acme",
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://example.test/v1",
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens,
		contextWindow,
	});
// tiny-model: ~4K-token window, like Apple's on-device model.
const models = [
	acmeModel("bench-model", 4096, 128_000),
	acmeModel("tiny-model", 1024, 4096),
	acmeModel("reason-model", 4096, 128_000, true),
];
const registry: BenchModelRegistry = {
	getAll: () => models,
	getAvailable: () => models,
	getApiKey: async () => "sk-test",
	resolver: (() => () => Promise.resolve("sk-test")) as unknown as BenchModelRegistry["resolver"],
};

function message(usage: { duration?: number; input?: number; cacheWrite?: number } = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "hi" }],
		stopReason: "stop",
		usage: { input: usage.input ?? 5, output: 20, cacheWrite: usage.cacheWrite ?? 0 },
		duration: usage.duration ?? 120,
		ttft: 30,
	} as unknown as AssistantMessage;
}

interface BenchRequest {
	model: string;
	reasoning: string | undefined;
	text: string;
	maxTokens: number | undefined;
	messages: number;
}

// Runs the bench on a fake stream. `clocked`: each request takes 100ms on a shared fake clock, so a
// concurrent wave (all streams open before any finishes) completes in 100ms.
async function bench(
	flags: Record<string, unknown>,
	opts: {
		model?: string;
		models?: string[];
		settings?: Settings;
		messages?: AssistantMessage[];
		clocked?: boolean;
		requests?: BenchRequest[];
	} = {},
) {
	const requests = opts.requests ?? [];
	const peaks: number[] = [];
	let clock = 0;
	let inFlight = 0;
	let session = 0;
	const summary = await runBenchCommand(
		{ models: opts.models ?? [`acme/${opts.model ?? "bench-model"}`], flags: { json: true, ...flags } },
		{
			createRuntime: async () => ({ modelRegistry: registry, settings: opts.settings, close: () => {} }),
			randomSessionId: () => `sess-${session++}`,
			writeStdout: () => {},
			writeStderr: () => {},
			setExitCode: () => {},
			streamSimple: (model, context, options) => {
				const msg = opts.messages?.[Math.min(requests.length, opts.messages.length - 1)] ?? message();
				const text = String(context.messages[0].content);
				requests.push({
					model: `${model.provider}/${model.id}`,
					reasoning: options?.reasoning,
					text,
					maxTokens: options?.maxTokens,
					messages: context.messages.length,
				});
				peaks.push(++inFlight);
				const done = clock + 100;
				const iterator = (async function* () {
					yield { type: "text_delta", delta: "hi" } as unknown as AssistantMessageEvent;
					if (opts.clocked) clock = Math.max(clock, done);
					inFlight--;
					yield { type: "done", message: msg } as unknown as AssistantMessageEvent;
				})();
				return Object.assign(iterator, { result: async () => msg }) as unknown as AssistantMessageEventStream;
			},
			now: () => clock,
			random: () => 0,
			stdoutIsTTY: false,
		},
	);
	return { summary, requests, peaks };
}

it("splits prefill/decode windows, counts cache-written prompt tokens, and aggregates percentiles", async () => {
	// ttft 30ms, total 120ms → 90ms decode; 20 output tokens, 5 input tokens.
	const run = (await bench({ profile: "chat", runs: 1, par: 1 })).summary.models[0].results[0];
	if (!run.ok) throw new Error("expected ok run");
	expect(run).toMatchObject({ challenge: "chat", ttftMs: 30, generationMs: 90, inputTokens: 5 });
	expect(run.tokensPerSecond).toBeCloseTo(166.67, 1);
	expect(run.generationTps).toBeCloseTo(222.22, 1);
	expect(run.prefillTps).toBeCloseTo(166.67, 1);
	// Anthropic auto-caching reports most of the prompt as cacheWrite, not input.
	const messages = [message({ input: 3, cacheWrite: 8000 })];
	const cached = (await bench({ profile: "prefill", runs: 1, par: 1 }, { messages })).summary.models[0].results[0];
	if (!cached.ok) throw new Error("expected ok run");
	expect(cached.inputTokens).toBe(8003);
	expect(cached.prefillTps).toBeCloseTo((8003 * 1000) / 30, 0);
	// Stats aggregate nearest-rank percentiles over successful runs.
	const durations = [100, 200, 300, 400, 500].map(duration => message({ duration }));
	const { summary } = await bench({ profile: "chat", runs: 5, par: 1 }, { messages: durations });
	expect(summary.models[0].stats?.durationMs).toMatchObject({ min: 100, p50: 300, p95: 500, max: 500, mean: 300 });
});

it("mix rotates challenge kinds with per-kind output budgets; --max-tokens overrides all", async () => {
	const { summary, requests } = await bench({ profile: "mix", runs: 3, par: 1 });
	expect(summary.models[0].results.map(run => run.challenge)).toEqual(["chat", "prefill", "generation"]);
	expect(requests.map(request => request.maxTokens)).toEqual([512, 64, 2048]);
	expect(Object.keys(summary.models[0].byChallenge).sort()).toEqual(["chat", "generation", "prefill"]);
	const overridden = await bench({ profile: "mix", runs: 3, par: 1, maxTokens: 128 });
	expect(overridden.requests.map(request => request.maxTokens)).toEqual([128, 128, 128]);
});

it.each([
	["bench-model", {}, 32_000, Infinity],
	["bench-model", { prefillBytes: 4096 }, 4000, 8192],
	// 4096-token window → 6 KiB of filler, not the 32 KiB default; explicit bytes win.
	["tiny-model", {}, 6000, 6500],
	["tiny-model", { prefillBytes: 16_384 }, 16_000, Infinity],
])("prefill on %s with %o sends a sized input with a unique cache-busting nonce", async (model, flags, min, max) => {
	const { requests } = await bench({ profile: "prefill", runs: 2, par: 1, ...flags }, { model });
	for (const request of requests) {
		expect(request).toMatchObject({ messages: 1, maxTokens: 64 });
		expect(request.text).toMatch(/^Benchmark run sess-\d+\./);
		expect(request.text.length).toBeGreaterThan(min);
		expect(request.text.length).toBeLessThan(max);
	}
	// Distinct leading bytes per run: provider prefix caches can never reuse an earlier run's prefill.
	expect(requests[0].text.split("\n")[0]).not.toBe(requests[1].text.split("\n")[0]);
});

it.each([
	[{ profile: "generation", cache: true }, "--cache"],
	[{ profile: "chat", prefillBytes: 1024 }, "--prefill-bytes"],
	[{ profile: "mix", prompt: "hello" }, "--prompt"],
	// --detailed rejects combinations that would replace or collapse its phases.
	[{ detailed: true, profile: "chat" }, "--profile"],
	[{ detailed: true, par: 1 }, "--par"],
])("rejects incompatible flags %o", async (flags, message) => {
	await expect(bench(flags)).rejects.toThrow(message);
});

it("--detailed runs single, parallel, then prefill phases at their own concurrency and wall-time rate", async () => {
	const { summary, peaks, requests } = await bench({ detailed: true, runs: 3, par: 2 }, { clocked: true });
	// Parallel rounds up to whole --par waves: 3 → 4.
	const phases = [...Array(3).fill("single"), ...Array(4).fill("parallel"), ...Array(3).fill("prefill")];
	expect(summary.models[0].results.map(run => run.phase)).toEqual(phases);
	expect(requests.map(request => request.text.startsWith("Benchmark run"))).toEqual(
		phases.map(phase => phase === "prefill"),
	);
	expect([peaks.slice(0, 3), peaks.slice(3, 7), peaks.slice(7)].map(wave => Math.max(...wave))).toEqual([1, 2, 1]);
	expect(summary).toMatchObject({ runs: 10, detailed: { runsPerPhase: 3, par: 2 } });
	expect(summary.profile).toBeUndefined();
	// Aggregate throughput is measured over each phase's wall time.
	const { single, parallel, prefill } = (await bench({ detailed: true, runs: 2, par: 2 }, { clocked: true })).summary
		.models[0].phases;
	// Single: 2 × 20 tokens back to back over 200ms.
	expect(single?.wallMs).toBe(200);
	expect(single?.aggregateTps).toBeCloseTo(200, 5);
	// Parallel: both requests overlap in one 100ms wave → twice the rate.
	expect(parallel).toMatchObject({ concurrency: 2, wallMs: 100 });
	expect(parallel?.aggregateTps).toBeCloseTo(400, 5);
	expect(prefill?.stats?.prefillTps.p50).toBeGreaterThan(0);
});

it("--enabled benchmarks the enabledModels scope, carrying each entry's thinking level like a typed selector", async () => {
	const scope = ["acme/reason-model:high", "acme/bench-model"];
	const settings = Settings.isolated({ enabledModels: scope });
	const enabled = await bench({ profile: "chat", runs: 1, par: 1, enabled: true }, { models: [], settings });
	const typed = await bench({ profile: "chat", runs: 1, par: 1 }, { models: scope });
	const targets = (run: typeof enabled) =>
		run.summary.models.map(({ model, thinking }) => ({ model, thinking: thinking ?? null }));
	expect(targets(enabled)).toEqual([
		{ model: "acme/reason-model", thinking: Effort.High },
		{ model: "acme/bench-model", thinking: null },
	]);
	expect(targets(enabled)).toEqual(targets(typed));
	expect(enabled.requests.map(({ model, reasoning }) => ({ model, reasoning }))).toEqual(
		typed.requests.map(({ model, reasoning }) => ({ model, reasoning })),
	);
	expect(enabled.requests[0]?.reasoning).toBe("high");
});

it.each([
	["no enabledModels configured", undefined, [], "none is configured"],
	[
		"an enabledModels scope that matches nothing",
		["acme/missing-model"],
		[],
		"No available model matches enabledModels",
	],
	["model selectors passed too", ["acme/bench-model"], ["acme/bench-model"], "not both"],
])("--enabled fails without sending a request: %s", async (_label, scope, selectors, message) => {
	const requests: BenchRequest[] = [];
	const settings = scope === undefined ? undefined : Settings.isolated({ enabledModels: scope });
	await expect(bench({ runs: 1, par: 1, enabled: true }, { models: selectors, settings, requests })).rejects.toThrow(
		message,
	);
	expect(requests).toEqual([]);
});
