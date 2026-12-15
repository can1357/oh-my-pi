/**
 * Search engine for `omp wm-bench`.
 *
 * Each target runs independent fresh requests: first doubling list size until
 * the first non-pass (or `max`), then bisecting up to `refine` steps between
 * the largest passing size and first task failure to tighten the span estimate.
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
import { makeWmBenchCase, scoreWmBenchReply, type WmBenchCase, type WmBenchScore } from "./case";
import systemPrompt from "./prompts/system.md" with { type: "text" };

/** Whether a model achieved its span through direct attention or CoT scratchpad tokens. */
export type RetrievalMode = "direct" | "cot";

/** Measured open-weight reference anchor from OpenRouter calibration (seed 1, `[N] Name`, 2-step bisection). */
export interface WmBenchReference {
	label: string;
	span: number;
}

/**
 * Calibrated open-weight anchors grouped by retrieval mode.
 *
 * OpenRouter measurements across 28 open models showed parameter count does not
 * generalize across architectures or CoT modes (R² = 0.02–0.18), so the output
 * anchors the measured working-memory span directly against known open models
 * running in the same mode.
 */
export const OPEN_MODEL_REFERENCES: Readonly<Record<RetrievalMode, readonly WmBenchReference[]>> = {
	direct: [
		{ label: "gemma-3-12b", span: 5 },
		{ label: "gemma-3-27b", span: 11 },
		{ label: "qwen-2.5-72b", span: 15 },
		{ label: "mistral-large-3", span: 18 },
		{ label: "deepseek-v3", span: 26 },
		{ label: "gemma-4-31b", span: 182 },
	],
	cot: [
		{ label: "glm-4.7-flash", span: 9 },
		{ label: "qwen3-14b", span: 52 },
		{ label: "gpt-oss-20b", span: 60 },
		{ label: "glm-5", span: 143 },
		{ label: "qwen3.5-35b-a3b", span: 222 },
		{ label: "gpt-oss-120b", span: 286 },
		{ label: "qwen3.5-122b-a10b", span: 351 },
	],
};

/** Estimated working-memory span and its open-model reference bracket. */
export interface WmBenchEstimate {
	/** Geometric midpoint of `[lowerBound, upperBound]` when bounded by a task failure; null when censored. */
	span: number | null;
	lowerBound: number | null;
	upperBound: number | null;
	mode: RetrievalMode;
	reference: string | null;
}

/** Outcome of one scored list size (task score, output truncation, or provider failure). */
export type WmBenchResult = WmBenchScore | { status: "output-limit" } | { status: "provider"; error: string };

/** Phase of the exponential-plus-bisection search. */
export type WmBenchPhase = "double" | "bisect";

/** Full record of one list-size probe. */
export interface WmBenchAttempt {
	size: number;
	phase: WmBenchPhase;
	result: WmBenchResult;
	durationMs: number;
	usedThinking: boolean;
	response?: string;
	outputTokens: number;
	reasoningTokens?: number;
	cost: number;
}

/** Per-model benchmark result with span estimate, token/cost totals, and every attempted probe. */
export interface WmBenchModelReport {
	selector: string;
	model: string;
	label: string;
	thinking: ResolvedThinkingLevel | null;
	largestPass: number | null;
	stopSize: number | null;
	estimate: WmBenchEstimate;
	durationMs: number;
	outputTokens: number;
	cost: number;
	attempts: WmBenchAttempt[];
}

/** Aggregate result returned by {@link runWmBench} and serialized under `--json`. */
export interface WmBenchSummary {
	seed: number;
	start: number;
	max: number;
	refine: number;
	maxTokens: number;
	cases: WmBenchCase[];
	models: WmBenchModelReport[];
}

/** Optional live-progress callbacks consumed by the interactive board. */
export interface WmBenchObserver {
	modelStarted?(label: string): void;
	probeStarted?(label: string, size: number, phase: WmBenchPhase, lo: number | null, hi: number | null): void;
	probeFinished?(label: string, attempt: WmBenchAttempt, lo: number | null, hi: number | null): void;
	modelFinished?(report: WmBenchModelReport): void;
}

/** Execution parameters for {@link runWmBench}. */
export interface WmBenchRunOptions {
	targets: readonly BenchTarget[];
	runtime: BenchRuntime;
	seed: number;
	start: number;
	max: number;
	refine: number;
	maxTokens: number;
	par: number;
	stream: StreamSimpleFn;
	now: () => number;
	randomSessionId: () => string;
	observer?: WmBenchObserver;
}

// Ignore tiny reasoning-wrapper overhead (e.g. 8 tokens on direct Responses calls).
const COT_REASONING_TOKEN_THRESHOLD = 32;

/** True when a non-pass result came from the model's answer rather than truncation or provider errors. */
export function isWmTaskFailure(result: WmBenchResult): boolean {
	return result.status === "selection" || result.status === "order" || result.status === "format";
}

/** Human-readable explanation of a probe outcome, sanitized for terminal output. */
export function describeWmBenchResult(result: WmBenchResult): string {
	switch (result.status) {
		case "pass":
			return "pass";
		case "format":
			return `invalid format (${(result.fidelity * 100).toFixed(1)}% match)`;
		case "order":
			return `wrong order (${result.misordered} inversion${result.misordered === 1 ? "" : "s"})`;
		case "selection":
			return `wrong selection (${result.missing} miss, ${result.extra} extra, ${(result.fidelity * 100).toFixed(1)}%)`;
		case "output-limit":
			return "output token limit";
		case "provider":
			return `provider: ${Bun.stripANSI(result.error).replace(/\s+/g, " ").trim()}`;
	}
}

/** Place a measured span against calibrated open-weight anchors in the same retrieval mode. */
export function formatReferenceComparison(span: number, mode: RetrievalMode): string {
	const anchors = OPEN_MODEL_REFERENCES[mode];
	const first = anchors[0]!;
	const last = anchors.at(-1)!;
	if (span < first.span * 0.85) return `below ${first.label} (${first.span})`;
	if (span > last.span * 1.15) return `above ${last.label} (${last.span})`;

	let nearest = first;
	let nearestRatio = Infinity;
	for (const anchor of anchors) {
		const ratio = Math.max(span / anchor.span, anchor.span / span);
		if (ratio < nearestRatio) {
			nearestRatio = ratio;
			nearest = anchor;
		}
	}
	if (nearestRatio <= 1.15) return `≈ ${nearest.label} (${nearest.span})`;

	for (let i = 1; i < anchors.length; i++) {
		const lo = anchors[i - 1]!;
		const hi = anchors[i]!;
		if (span > lo.span && span < hi.span) {
			return `between ${lo.label} (${lo.span}) and ${hi.label} (${hi.span})`;
		}
	}
	return `≈ ${nearest.label} (${nearest.span})`;
}

/** Compute the ordered doubling rungs from `start` up to `max` (used for ladder scaling). */
export function doublingRungs(start: number, max: number): number[] {
	const rungs: number[] = [];
	for (let size = start; ; size = Math.min(size * 2, max)) {
		rungs.push(size);
		if (size === max) break;
	}
	return rungs;
}

/** Run every target concurrently (up to `par`) on shared deterministic fixtures. */
export async function runWmBench(options: WmBenchRunOptions): Promise<WmBenchSummary> {
	const caseMap = new Map<number, WmBenchCase>();
	const getCase = (size: number): WmBenchCase => {
		let fixture = caseMap.get(size);
		if (!fixture) {
			fixture = makeWmBenchCase(options.seed, size);
			caseMap.set(size, fixture);
		}
		return fixture;
	};

	const models = await runWithConcurrency(options.targets.length, options.par, index =>
		runTarget(options.targets[index]!, getCase, options),
	);
	const cases = [...caseMap.values()].sort((a, b) => a.size - b.size);
	return {
		seed: options.seed,
		start: options.start,
		max: options.max,
		refine: options.refine,
		maxTokens: options.maxTokens,
		cases,
		models,
	};
}

async function runTarget(
	target: BenchTarget,
	getCase: (size: number) => WmBenchCase,
	options: WmBenchRunOptions,
): Promise<WmBenchModelReport> {
	const { selector, model, thinking } = target;
	const modelName = formatModelString(model);
	const label = formatModelSelectorValue(modelName, thinking);
	options.observer?.modelStarted?.(label);

	const sessionId = options.randomSessionId();
	const preflight = await options.runtime.modelRegistry.getApiKey(model, sessionId);
	if (!preflight) {
		const error = `No credentials for provider "${model.provider}". Run \`omp\` and use /login, or set the provider API key.`;
		const failedAttempt: WmBenchAttempt = {
			size: options.start,
			phase: "double",
			result: { status: "provider", error },
			durationMs: 0,
			usedThinking: false,
			outputTokens: 0,
			cost: 0,
		};
		const report: WmBenchModelReport = {
			selector,
			model: modelName,
			label,
			thinking: thinking ?? null,
			largestPass: null,
			stopSize: options.start,
			estimate: { span: null, lowerBound: null, upperBound: null, mode: "direct", reference: null },
			durationMs: 0,
			outputTokens: 0,
			cost: 0,
			attempts: [failedAttempt],
		};
		options.observer?.modelFinished?.(report);
		return report;
	}

	const apiKey = options.runtime.modelRegistry.resolver(model, sessionId);
	const reasoning = toReasoningEffort(thinking);
	const disableReasoning = shouldDisableReasoning(thinking) || undefined;
	const outputBudget = benchMaxTokens(model, options.maxTokens);
	const attempts: WmBenchAttempt[] = [];
	let largestPass: number | null = null;
	let stopAttempt: WmBenchAttempt | null = null;

	const probe = async (size: number, phase: WmBenchPhase): Promise<WmBenchAttempt> => {
		options.observer?.probeStarted?.(label, size, phase, largestPass, stopAttempt?.size ?? null);
		const { input, expected } = getCase(size);
		const startedAt = options.now();
		let attempt: WmBenchAttempt;
		try {
			const response = options.stream(
				model,
				{
					systemPrompt: [systemPrompt],
					messages: [{ role: "user", content: input, timestamp: Date.now() }],
				},
				{
					apiKey,
					sessionId,
					maxTokens: outputBudget,
					temperature: 0,
					reasoning,
					disableReasoning,
					cacheRetention: "none",
					statefulResponses: false,
					headers: model.provider === "openrouter" ? { "X-OpenRouter-Cache": "false" } : undefined,
				},
			);
			const drained = await drainBenchStream(response, options.now);
			if (!drained.ok) throw new Error(drained.error);
			const { message } = drained;
			if (message.stopReason === "aborted") throw new Error("request aborted");
			let text = "";
			let hasThinkingBlock = false;
			for (const block of message.content) {
				if (block.type === "text") text += block.text;
				else if (
					(block.type === "thinking" && block.thinking.trim().length > 0) ||
					block.type === "redactedThinking"
				) {
					hasThinkingBlock = true;
				}
			}
			const reasoningTokens = message.usage.reasoningTokens;
			const usedThinking = hasThinkingBlock || (reasoningTokens ?? 0) >= COT_REASONING_TOKEN_THRESHOLD;
			const duration = message.duration ?? options.now() - startedAt;
			attempt = {
				size,
				phase,
				result: message.stopReason === "length" ? { status: "output-limit" } : scoreWmBenchReply(text, expected),
				durationMs: Number.isFinite(duration) && duration > 0 ? duration : 0,
				usedThinking,
				response: text,
				outputTokens: Number.isFinite(message.usage.output) && message.usage.output > 0 ? message.usage.output : 0,
				reasoningTokens,
				cost: Number.isFinite(message.usage.cost?.total) ? (message.usage.cost?.total ?? 0) : 0,
			};
		} catch (error) {
			const duration = options.now() - startedAt;
			attempt = {
				size,
				phase,
				result: { status: "provider", error: errorMessage(error) },
				durationMs: Number.isFinite(duration) && duration > 0 ? duration : 0,
				usedThinking: false,
				outputTokens: 0,
				cost: 0,
			};
		}
		attempts.push(attempt);
		return attempt;
	};

	// Phase 1: double list size until first non-pass or max.
	for (let size = options.start; ; size = Math.min(size * 2, options.max)) {
		const attempt = await probe(size, "double");
		if (attempt.result.status === "pass") {
			largestPass = size;
			options.observer?.probeFinished?.(label, attempt, largestPass, null);
			if (size === options.max) break;
		} else {
			stopAttempt = attempt;
			options.observer?.probeFinished?.(label, attempt, largestPass, stopAttempt.size);
			break;
		}
	}

	// Phase 2: bisect between largest pass and first task failure to cut 2x bucket error.
	if (largestPass !== null && stopAttempt !== null && isWmTaskFailure(stopAttempt.result)) {
		let lo = largestPass;
		let hi = stopAttempt.size;
		for (let step = 0; step < options.refine && hi - lo >= 2; step++) {
			const mid = Math.floor((lo + hi) / 2);
			if (mid <= lo || mid >= hi) break;
			const attempt = await probe(mid, "bisect");
			if (attempt.result.status === "pass") {
				lo = mid;
				largestPass = mid;
				options.observer?.probeFinished?.(label, attempt, lo, hi);
			} else if (isWmTaskFailure(attempt.result)) {
				hi = mid;
				stopAttempt = attempt;
				options.observer?.probeFinished?.(label, attempt, lo, hi);
			} else {
				options.observer?.probeFinished?.(label, attempt, lo, hi);
				break;
			}
		}
	}

	const mode: RetrievalMode = attempts.some(attempt => attempt.usedThinking) ? "cot" : "direct";
	const taskFailure = stopAttempt !== null && isWmTaskFailure(stopAttempt.result) ? stopAttempt : null;
	const span =
		largestPass !== null && taskFailure !== null ? Math.round(Math.sqrt(largestPass * taskFailure.size)) : null;
	const lowerBound = largestPass ?? (taskFailure !== null ? 0 : null);
	const upperBound = taskFailure?.size ?? null;
	const estimate: WmBenchEstimate = {
		span,
		lowerBound,
		upperBound,
		mode,
		reference: span !== null ? formatReferenceComparison(span, mode) : null,
	};

	const report: WmBenchModelReport = {
		selector,
		model: modelName,
		label,
		thinking: thinking ?? null,
		largestPass,
		stopSize: stopAttempt?.size ?? null,
		estimate,
		durationMs: attempts.reduce((sum, item) => sum + item.durationMs, 0),
		outputTokens: attempts.reduce((sum, item) => sum + item.outputTokens, 0),
		cost: attempts.reduce((sum, item) => sum + item.cost, 0),
		attempts,
	};
	options.observer?.modelFinished?.(report);
	return report;
}
