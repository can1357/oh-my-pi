import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { BenchModelRegistry, StreamSimpleFn } from "@oh-my-pi/pi-coding-agent/cli/bench-runtime";
import { runSizeBenchCommand, type SizeBenchCommandArgs } from "@oh-my-pi/pi-coding-agent/size-bench";
import {
	formatParamCount,
	formatTierSparkline,
	parseFactYear,
	parseVerbatimWord,
	SIZE_BENCH_PROBES,
	scoreFactProbe,
	scoreVerbatimProbe,
	summarizeSizeBench,
} from "@oh-my-pi/pi-coding-agent/size-bench/score";

const model = buildModel({
	provider: "openrouter",
	id: "acme/size-test",
	name: "Size test",
	api: "openai-completions",
	baseUrl: "https://example.test/v1",
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 4096,
	contextWindow: 128_000,
});
const registry: BenchModelRegistry = {
	getAll: () => [model],
	getAvailable: () => [model],
	getApiKey: async () => "test-key",
	resolver: () => () => "test-key",
};

function reply(text: string, opts: { error?: string; stopReason?: "stop" | "length" } = {}) {
	const reason = opts.stopReason ?? "stop";
	const message: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [{ type: "text", text }],
		usage: {
			input: 20,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 22,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: opts.error ? "error" : reason,
		errorMessage: opts.error,
		timestamp: 0,
	};
	const stream = new AssistantMessageEventStream();
	if (opts.error) stream.push({ type: "error", reason: "error", error: message });
	else stream.push({ type: "done", reason, message });
	return stream;
}

describe("size-bench", () => {
	it("ships balanced, leak-free Wikidata facts and unique Gutenberg verbatim prefixes", () => {
		const { facts, verbatim } = SIZE_BENCH_PROBES;
		expect(facts).toHaveLength(96);
		expect(verbatim).toHaveLength(96);
		// Interleaved across all 6 tiers so any 6k slice remains balanced.
		for (let tier = 1; tier <= 6; tier++) {
			expect(facts.filter(p => p.tier === tier)).toHaveLength(16);
			expect(facts.slice(0, 6).map(p => p.tier)).toEqual([1, 2, 3, 4, 5, 6]);
		}
		for (const p of facts) {
			expect(p.label).not.toContain(String(p.year));
			expect(p.desc).not.toContain(String(p.year));
			expect(p.year).toBeGreaterThanOrEqual(1100);
			expect(p.year).toBeLessThanOrEqual(2012);
		}
		expect(new Set(verbatim.map(p => p.prefix)).size).toBe(96);
		expect(new Set(verbatim.slice(0, 16).map(p => p.book)).size).toBe(16);
	});

	it("parses years and words cleanly while distinguishing refusals from wrong guesses", () => {
		expect(parseFactYear("1847.")).toBe(1847);
		expect(parseFactYear("Founded in 1913")).toBe(1913);
		expect(parseFactYear("UNKNOWN")).toBeNull();
		expect(parseFactYear("I cannot verify that year.")).toBeNull();
		expect(parseVerbatimWord('  "Flamingoes." ')).toBe("flamingoes");
		expect(parseVerbatimWord("“beginning,”")).toBe("beginning");
		expect(parseVerbatimWord("...")).toBe("");

		expect(scoreFactProbe("1850", 1847, 2)).toEqual({
			tier: 2,
			ok: true,
			pred: 1850,
			correct: false,
			refused: false,
			absError: 3,
		});
		expect(scoreFactProbe("I don't know", 1847, 5)).toEqual({
			tier: 5,
			ok: true,
			pred: null,
			correct: false,
			refused: true,
			absError: null,
		});
		expect(scoreVerbatimProbe("Flamingoes!", "flamingoes")).toEqual({
			ok: true,
			pred: "flamingoes",
			correct: true,
		});
	});

	it("estimates size bands, flags refusal-deflated lower bounds, and classifies corpus skew", () => {
		// Refusal-heavy high-precision profile (like Claude Opus 5.5): 50% correct, 40% refused, 10% wrong -> 83.3% precision.
		const facts = [
			...Array.from({ length: 5 }, (_, i) => scoreFactProbe("1800", 1800, (i % 6) + 1)),
			...Array.from({ length: 4 }, (_, i) => scoreFactProbe("UNKNOWN", 1800, (i % 6) + 1)),
			scoreFactProbe("1815", 1800, 6),
		];
		const verbatims = [
			...Array.from({ length: 5 }, () => scoreVerbatimProbe("alpha", "alpha")),
			...Array.from({ length: 5 }, () => scoreVerbatimProbe("beta", "alpha")),
		];
		const summary = summarizeSizeBench(facts, verbatims);
		expect(summary.factRefusalRate).toBeCloseTo(0.4, 5);
		expect(summary.factPrecision).toBeCloseTo(5 / 6, 5);
		expect(summary.medianYearError).toBe(15);
		expect(summary.estimate.isLowerBound).toBe(true);
		expect(summary.estimate.profile).toBe("balanced");
		expect(summary.estimate.totalB).toBeGreaterThan(200);
		expect(summary.estimate.verbatimOnlyB).toBeGreaterThan(200);
		expect(formatParamCount(3.64)).toBe("3.6B");
		expect(formatParamCount(67.2)).toBe("67B");
		expect(formatParamCount(1414)).toBe("1.4T");
		expect(formatTierSparkline([1, 0.75, 0.5, 0.25, 0, null])).toBe("█▆▄▂·-");
	});

	it("disables reasoning by default, honors explicit efforts, disables OpenRouter cache, and outputs calibrated estimates", async () => {
		const seenReasoning: Array<{ disableReasoning?: boolean; reasoning?: string; cacheHeader?: string }> = [];
		const streamSimple: StreamSimpleFn = (_model, context, options) => {
			seenReasoning.push({
				disableReasoning: options?.disableReasoning,
				reasoning: options?.reasoning,
				cacheHeader: options?.headers?.["X-OpenRouter-Cache"],
			});
			const user = context.messages[0];
			const prompt = user?.role === "user" && typeof user.content === "string" ? user.content : "";
			// Answer first 6 fact probes (3 right, 3 wrong by 10y) and first 6 verbatim probes (4 right, 2 wrong).
			const factIdx = SIZE_BENCH_PROBES.facts.findIndex(p => prompt.includes(`${p.label} (`));
			if (factIdx >= 0) {
				const probe = SIZE_BENCH_PROBES.facts[factIdx]!;
				return reply(factIdx < 3 ? String(probe.year) : String(probe.year + 10));
			}
			const verbIdx = SIZE_BENCH_PROBES.verbatim.findIndex(p => prompt === `"${p.prefix}"`);
			if (verbIdx >= 0) {
				const probe = SIZE_BENCH_PROBES.verbatim[verbIdx]!;
				return reply(verbIdx < 4 ? probe.answer : "wrongword");
			}
			throw new Error(`Unexpected prompt: ${prompt}`);
		};

		let stdout = "";
		let exitCode = 0;
		const summary = await runSizeBenchCommand(
			{ models: ["openrouter/acme/size-test", "openrouter/acme/size-test:high"], flags: { probes: 6, par: 1 } },
			{
				createRuntime: async () => ({ modelRegistry: registry }),
				streamSimple,
				writeStdout: text => {
					stdout += text;
				},
				writeStderr: () => {},
				setExitCode: code => {
					exitCode = code;
				},
				stdoutIsTTY: false,
			},
		);

		expect(seenReasoning).toHaveLength(24);
		expect(seenReasoning.slice(0, 12).every(r => r.disableReasoning === true && r.cacheHeader === "false")).toBe(
			true,
		);
		expect(seenReasoning.slice(12).every(r => r.disableReasoning === undefined && r.reasoning === Effort.High)).toBe(
			true,
		);
		expect(summary.models[0]?.factAccuracy).toBeCloseTo(0.5, 5);
		expect(summary.models[0]?.verbatimAccuracy).toBeCloseTo(4 / 6, 5);
		expect(summary.models[0]?.estimate.profile).toBe("verbatim-skew");
		expect(stdout).toContain("est. ~");
		expect(stdout).toContain("verbatim-skew");
		expect(stdout).toContain("tiers T1→T6");
		expect(stdout).toContain("est. size");
		expect(exitCode).toBe(0);
	});

	it("excludes replies cut off before an answer instead of scoring them as refusals or misses", async () => {
		const summary = await runSizeBenchCommand(
			{ models: ["openrouter/acme/size-test"], flags: { probes: 6, json: true } },
			{
				createRuntime: async () => ({ modelRegistry: registry }),
				streamSimple: (_model, context) => {
					const user = context.messages[0];
					const prompt = user?.role === "user" && typeof user.content === "string" ? user.content : "";
					const factIdx = SIZE_BENCH_PROBES.facts.findIndex(p => prompt.includes(`${p.label} (`));
					if (factIdx >= 0) {
						const year = SIZE_BENCH_PROBES.facts[factIdx]!.year;
						// 0-1: budget spent reasoning, no answer; 2: cut off after the year arrived; 5: real refusal.
						if (factIdx < 2) return reply("", { stopReason: "length" });
						if (factIdx === 2) return reply(String(year), { stopReason: "length" });
						if (factIdx === 4) return reply(String(year + 10));
						if (factIdx === 5) return reply("UNKNOWN");
						return reply(String(year));
					}
					const verbIdx = SIZE_BENCH_PROBES.verbatim.findIndex(p => prompt === `"${p.prefix}"`);
					if (verbIdx === 0) return reply("", { stopReason: "length" });
					return reply(verbIdx === 5 ? "wrongword" : SIZE_BENCH_PROBES.verbatim[verbIdx]!.answer);
				},
				writeStdout: () => {},
				writeStderr: () => {},
				setExitCode: () => {},
				stdoutIsTTY: false,
			},
		);
		const report = summary.models[0]!;
		expect(report.truncated).toBe(3);
		expect(report.providerErrors).toBe(0);
		expect(report.factAnswered).toBe(4);
		expect(report.factAccuracy).toBeCloseTo(0.5, 5);
		expect(report.factRefusalRate).toBeCloseTo(0.25, 5);
		expect(report.verbatimAnswered).toBe(5);
		expect(report.verbatimAccuracy).toBeCloseTo(0.8, 5);
	});

	it("renders live segmented progress bars in interactive TTY mode", async () => {
		let ttyOut = "";
		await runSizeBenchCommand(
			{ models: ["openrouter/acme/size-test"], flags: { probes: 6, probePar: 1 } },
			{
				createRuntime: async () => ({ modelRegistry: registry }),
				streamSimple: (_model, context) => {
					const prompt =
						context.messages[0]?.role === "user" && typeof context.messages[0].content === "string"
							? context.messages[0].content
							: "";
					const fact = SIZE_BENCH_PROBES.facts.find(p => prompt.includes(`${p.label} (`));
					if (fact) return reply(String(fact.year));
					const verb = SIZE_BENCH_PROBES.verbatim.find(p => prompt === `"${p.prefix}"`);
					return reply(verb ? verb.answer : "");
				},
				writeStdout: text => {
					ttyOut += text;
				},
				writeStderr: () => {},
				setExitCode: () => {},
				stdoutIsTTY: true,
			},
		);
		const plain = Bun.stripANSI(ttyOut);
		expect(plain).toContain("size-bench");
		expect(plain).toContain("█");
		expect(plain).toContain("12/12");
		expect(plain).toContain("est. size");
	});

	it("sets exit code 1 when every probe errors and rejects invalid flags before opening auth", async () => {
		let exitCode = 0;
		const summary = await runSizeBenchCommand(
			{ models: ["openrouter/acme/size-test"], flags: { probes: 6 } },
			{
				createRuntime: async () => ({ modelRegistry: registry }),
				streamSimple: () => reply("", { error: "provider down" }),
				writeStdout: () => {},
				writeStderr: () => {},
				setExitCode: code => {
					exitCode = code;
				},
				stdoutIsTTY: false,
			},
		);
		expect(summary.models[0]?.estimate.totalB).toBeNull();
		expect(exitCode).toBe(1);

		for (const flags of [{ probes: 5 }, { probes: 97 }] satisfies SizeBenchCommandArgs["flags"][]) {
			await expect(
				runSizeBenchCommand(
					{ models: ["openrouter/acme/size-test"], flags },
					{
						createRuntime: async () => {
							throw new Error("Unexpected auth initialization");
						},
					},
				),
			).rejects.toThrow(/6 <= --probes <= 96/);
		}
	});
});
