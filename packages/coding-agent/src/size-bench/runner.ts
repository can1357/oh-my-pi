/**
 * Probe engine for `omp size-bench`.
 *
 * Runs stratified Wikidata founding-year probes and Project Gutenberg verbatim
 * next-word probes concurrently against each target (defaulting to reasoning
 * disabled so measurements isolate static weight capacity), emitting real-time
 * progress callbacks for the interactive board.
 */
import type { ResolvedThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { errorMessage } from "@oh-my-pi/pi-utils/type-guards";
import {
	type BenchRuntime,
	type BenchTarget,
	benchMaxTokens,
	drainBenchStream,
	runWithConcurrency,
	type StreamSimpleFn,
} from "../cli/bench-runtime";
import { formatModelString } from "../config/model-resolver";
import { formatModelSelectorValue } from "../config/model-selector";
import { shouldDisableReasoning, toReasoningEffort } from "../thinking/levels";
import factSystemPrompt from "./prompts/fact-system.md" with { type: "text" };
import verbatimSystemPrompt from "./prompts/verbatim-system.md" with { type: "text" };
import {
	type FactProbe,
	type FactProbeOutcome,
	type LogLinearCalibration,
	SIZE_BENCH_CALIBRATION,
	SIZE_BENCH_PROBES,
	type SizeBenchMetrics,
	scoreFactProbe,
	scoreVerbatimProbe,
	summarizeSizeBench,
	type VerbatimProbe,
	type VerbatimProbeOutcome,
} from "./score";

/** Probe family tag for live board updates. */
export type SizeBenchProbeKind = "fact" | "verbatim";

/** Live per-probe outcome emitted to {@link SizeBenchObserver.probeFinished}. */
export type SizeBenchProbeStatus = "correct" | "wrong" | "refused" | "error";

/** Per-model benchmark result with calibrated parameter estimate, tier curve, and cost/token totals. */
export interface SizeBenchModelReport extends SizeBenchMetrics {
	selector: string;
	model: string;
	label: string;
	thinking: ResolvedThinkingLevel | "off";
	durationMs: number;
	outputTokens: number;
	cost: number;
	providerErrors: number;
	preflightError?: string;
}

/** Aggregate result returned by {@link runSizeBench} and serialized under `--json`. */
export interface SizeBenchSummary {
	probesPerFamily: number;
	calibration: Readonly<Record<string, LogLinearCalibration>>;
	models: SizeBenchModelReport[];
}

/** Optional live-progress callbacks consumed by the interactive board. */
export interface SizeBenchObserver {
	modelStarted?(label: string): void;
	probeFinished?(label: string, kind: SizeBenchProbeKind, status: SizeBenchProbeStatus): void;
	modelFinished?(report: SizeBenchModelReport): void;
}

/** Execution parameters for {@link runSizeBench}. */
export interface SizeBenchRunOptions {
	targets: readonly BenchTarget[];
	runtime: BenchRuntime;
	probesPerFamily: number;
	par: number;
	probePar: number;
	stream: StreamSimpleFn;
	now: () => number;
	randomSessionId: () => string;
	observer?: SizeBenchObserver;
}

interface ProbeResponse {
	ok: boolean;
	text: string;
	outputTokens: number;
	cost: number;
	error?: string;
}

/** Run every target concurrently (up to `par`) across `probesPerFamily` factual and verbatim probes. */
export async function runSizeBench(options: SizeBenchRunOptions): Promise<SizeBenchSummary> {
	const facts = SIZE_BENCH_PROBES.facts.slice(0, options.probesPerFamily);
	const verbatims = SIZE_BENCH_PROBES.verbatim.slice(0, options.probesPerFamily);
	const models = await runWithConcurrency(options.targets.length, options.par, index =>
		runTarget(options.targets[index]!, facts, verbatims, options),
	);
	return {
		probesPerFamily: options.probesPerFamily,
		calibration: SIZE_BENCH_CALIBRATION,
		models,
	};
}

async function runTarget(
	target: BenchTarget,
	facts: readonly FactProbe[],
	verbatims: readonly VerbatimProbe[],
	options: SizeBenchRunOptions,
): Promise<SizeBenchModelReport> {
	const { selector, model, thinking } = target;
	const modelName = formatModelString(model);
	const label = formatModelSelectorValue(modelName, thinking);
	options.observer?.modelStarted?.(label);

	const sessionId = options.randomSessionId();
	const preflight = await options.runtime.modelRegistry.getApiKey(model, sessionId);
	if (!preflight) {
		const error = `No credentials for provider "${model.provider}". Run \`omp\` and use /login, or set the provider API key.`;
		const empty = summarizeSizeBench([], []);
		const report: SizeBenchModelReport = {
			selector,
			model: modelName,
			label,
			thinking: thinking ?? "off",
			durationMs: 0,
			outputTokens: 0,
			cost: 0,
			providerErrors: 1,
			preflightError: error,
			...empty,
		};
		options.observer?.modelFinished?.(report);
		return report;
	}

	const apiKey = options.runtime.modelRegistry.resolver(model, sessionId);
	// Both calibration papers disable extended CoT so scores reflect static weight capacity.
	// Explicit effort suffixes (`model:high`) still opt in if the user wants to compare.
	const reasoning = toReasoningEffort(thinking);
	const disableReasoning = thinking === undefined || shouldDisableReasoning(thinking) ? true : undefined;
	const maxTokens = benchMaxTokens(model, disableReasoning ? 256 : 1024);
	const startedAt = options.now();
	let outputTokens = 0;
	let cost = 0;

	const askOne = async (system: string, user: string): Promise<ProbeResponse> => {
		try {
			const response = options.stream(
				model,
				{
					systemPrompt: [system],
					messages: [{ role: "user", content: user, timestamp: Date.now() }],
				},
				{
					apiKey,
					sessionId,
					maxTokens,
					temperature: 0,
					reasoning,
					disableReasoning,
					cacheRetention: "none",
					statefulResponses: false,
					headers: model.provider === "openrouter" ? { "X-OpenRouter-Cache": "false" } : undefined,
				},
			);
			const drained = await drainBenchStream(response, options.now);
			if (!drained.ok) return { ok: false, text: "", outputTokens: 0, cost: 0, error: drained.error };
			if (drained.message.stopReason === "aborted") {
				return { ok: false, text: "", outputTokens: 0, cost: 0, error: "request aborted" };
			}
			let text = "";
			for (const block of drained.message.content) {
				if (block.type === "text") text += block.text;
			}
			const tok =
				Number.isFinite(drained.message.usage.output) && drained.message.usage.output > 0
					? drained.message.usage.output
					: 0;
			const turnCost = Number.isFinite(drained.message.usage.cost?.total)
				? (drained.message.usage.cost?.total ?? 0)
				: 0;
			outputTokens += tok;
			cost += turnCost;
			return { ok: true, text: text.trim(), outputTokens: tok, cost: turnCost };
		} catch (error) {
			return { ok: false, text: "", outputTokens: 0, cost: 0, error: errorMessage(error) };
		}
	};

	// Interleave factual and verbatim probes in one bounded pool so both live accuracy meters fill smoothly together.
	const totalJobs = facts.length + verbatims.length;
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const factOutcomes: FactProbeOutcome[] = new Array<FactProbeOutcome>(facts.length);
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const verbatimOutcomes: VerbatimProbeOutcome[] = new Array<VerbatimProbeOutcome>(verbatims.length);

	await runWithConcurrency(totalJobs, options.probePar, async jobIndex => {
		const isFact = jobIndex % 2 === 0;
		const itemIndex = Math.floor(jobIndex / 2);
		if (isFact) {
			const probe = facts[itemIndex]!;
			const response = await askOne(
				factSystemPrompt,
				`In what year was ${probe.label} (${probe.desc}) founded or established?`,
			);
			const outcome: FactProbeOutcome = response.ok
				? scoreFactProbe(response.text, probe.year, probe.tier)
				: { tier: probe.tier, ok: false, pred: null, correct: false, refused: false, absError: null };
			factOutcomes[itemIndex] = outcome;
			const status: SizeBenchProbeStatus = !outcome.ok
				? "error"
				: outcome.correct
					? "correct"
					: outcome.refused
						? "refused"
						: "wrong";
			options.observer?.probeFinished?.(label, "fact", status);
		} else {
			const probe = verbatims[itemIndex]!;
			const response = await askOne(verbatimSystemPrompt, `"${probe.prefix}"`);
			const outcome: VerbatimProbeOutcome = response.ok
				? scoreVerbatimProbe(response.text, probe.answer)
				: { ok: false, pred: "", correct: false };
			verbatimOutcomes[itemIndex] = outcome;
			const status: SizeBenchProbeStatus = !outcome.ok ? "error" : outcome.correct ? "correct" : "wrong";
			options.observer?.probeFinished?.(label, "verbatim", status);
		}
	});

	const metrics = summarizeSizeBench(factOutcomes, verbatimOutcomes);
	const providerErrors =
		factOutcomes.filter(item => !item.ok).length + verbatimOutcomes.filter(item => !item.ok).length;
	const duration = options.now() - startedAt;

	const report: SizeBenchModelReport = {
		selector,
		model: modelName,
		label,
		thinking: thinking ?? "off",
		durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
		outputTokens,
		cost,
		providerErrors,
		...metrics,
	};
	options.observer?.modelFinished?.(report);
	return report;
}
