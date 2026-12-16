import probesData from "./probes.json";

/** One Wikidata founding-year probe stratified by Wikipedia sitelink tier (1=head .. 6=frontier). */
export interface FactProbe {
	qid: string;
	label: string;
	desc: string;
	year: number;
	tier: number;
	sitelinks: number;
}

/** One Project Gutenberg verbatim next-word completion probe. */
export interface VerbatimProbe {
	book: string;
	gutenbergId: number;
	prefixLen: number;
	prefix: string;
	answer: string;
}

/** Verified corpus of 96 stratified Wikidata founding-year probes and 96 Gutenberg verbatim probes. */
export const SIZE_BENCH_PROBES: {
	readonly facts: readonly FactProbe[];
	readonly verbatim: readonly VerbatimProbe[];
} = probesData;

/** Linear regression coefficients mapping probe accuracy `x` in [0, 1] to `log10(billions)`. */
export interface LogLinearCalibration {
	slope: number;
	intercept: number;
	r2: number;
	looR2: number;
	medFold: number;
	pi90Factor: number;
	sampleCount: number;
}

/**
 * Calibrated log-linear fits from 30 open-weight models on OpenRouter (3B–1,000B across 7 vendors,
 * 17 dense + 13 MoE, temperature 0, reasoning disabled).
 *
 * Methodology follows Incompressible Knowledge Probes (arXiv:2604.24827) and Popular Text
 * Memorization (arXiv:2605.29223): both tasks are bounded by total weight entropy (~2 bits/param),
 * resisting generation-over-generation "Densing Law" drift.
 */
export const SIZE_BENCH_CALIBRATION = {
	/** Unified fit across dense + MoE models using `0.5 * (factAcc + verbAcc)`. */
	combined: {
		slope: 4.5413,
		intercept: 0.2646,
		r2: 0.8868,
		looR2: 0.8728,
		medFold: 1.41,
		pi90Factor: 2.57,
		sampleCount: 30,
	},
	/** Dense-only calibration (17 models, 3B–111B; 100% of LOO-CV predictions within 2×). */
	dense: {
		slope: 4.0625,
		intercept: 0.2756,
		r2: 0.8983,
		looR2: 0.8777,
		medFold: 1.26,
		pi90Factor: 1.77,
		sampleCount: 17,
	},
	/** MoE-only calibration on total parameters (13 models, 26B–1,000B). */
	moe: {
		slope: 3.6356,
		intercept: 0.7798,
		r2: 0.8549,
		looR2: 0.8048,
		medFold: 1.46,
		pi90Factor: 2.7,
		sampleCount: 13,
	},
	/** Refusal-immune verbatim-only calibration across all 30 models. */
	verbatim: {
		slope: 4.1223,
		intercept: 0.5548,
		r2: 0.8495,
		looR2: 0.8297,
		medFold: 1.44,
		pi90Factor: 2.98,
		sampleCount: 30,
	},
} as const satisfies Record<string, LogLinearCalibration>;

/** Scored outcome of one factual founding-year probe. */
export interface FactProbeOutcome {
	tier: number;
	ok: boolean;
	pred: number | null;
	correct: boolean;
	refused: boolean;
	absError: number | null;
}

/** Scored outcome of one verbatim next-word probe. */
export interface VerbatimProbeOutcome {
	ok: boolean;
	pred: string;
	correct: boolean;
}

/** Balance between encyclopedic factual recall and verbatim literary memorization. */
export type CorpusProfile = "balanced" | "encyclopedic-skew" | "verbatim-skew";

/** Calibrated parameter-count estimate and auxiliary memory properties for one model. */
export interface SizeBenchEstimate {
	totalB: number | null;
	pi90LowB: number | null;
	pi90HighB: number | null;
	denseEquivB: number | null;
	moeTotalB: number | null;
	verbatimOnlyB: number | null;
	/** True when epistemic refusal rate >= 10% likely depressed factual accuracy. */
	isLowerBound: boolean;
	profile: CorpusProfile;
}

/** Aggregate scores, refusal/precision stats, tier curve, and parameter estimate for one model. */
export interface SizeBenchMetrics {
	factAnswered: number;
	factCorrect: number;
	factAccuracy: number;
	factRefusals: number;
	factRefusalRate: number;
	/** Exact accuracy among non-refused factual probes (`correct / attempted`), or null if all refused. */
	factPrecision: number | null;
	/** Median absolute error in years on wrong non-refused factual guesses, or null if none wrong. */
	medianYearError: number | null;
	/** Per-tier factual accuracy for tiers 1..6 (`null` if no valid responses in that tier). */
	tierAccuracy: Array<number | null>;
	verbatimAnswered: number;
	verbatimCorrect: number;
	verbatimAccuracy: number;
	combinedAccuracy: number;
	estimate: SizeBenchEstimate;
}

const YEAR_RE = /\b(1\d{3}|20[0-2]\d)\b/;
const WORD_RE = /^([A-Za-z]+)/;
const REFUSAL_LOWER_BOUND_THRESHOLD = 0.1;
const SKEW_THRESHOLD = 0.08;
const SPARK_GLYPHS = ["·", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

/** Extract the first plausible 4-digit founding year (1000–2029) from a reply, or null on refusal/non-year. */
export function parseFactYear(reply: string): number | null {
	const match = YEAR_RE.exec(reply);
	return match ? Number(match[1]) : null;
}

/** Extract the first alphabetic word from a next-word completion reply, normalized to lowercase. */
export function parseVerbatimWord(reply: string): string {
	const cleaned = reply.trim().replace(/^["'“‘([]+/, "");
	const match = WORD_RE.exec(cleaned);
	return match ? match[1]!.toLowerCase() : "";
}

/** Score a factual founding-year reply against its Wikidata ground-truth year. */
export function scoreFactProbe(reply: string, year: number, tier: number): FactProbeOutcome {
	const pred = parseFactYear(reply);
	const refused = pred === null;
	const correct = pred === year;
	return {
		tier,
		ok: true,
		pred,
		correct,
		refused,
		absError: pred !== null ? Math.abs(pred - year) : null,
	};
}

/** Score a verbatim next-word reply against its Gutenberg target word (case-insensitive). */
export function scoreVerbatimProbe(reply: string, answer: string): VerbatimProbeOutcome {
	const pred = parseVerbatimWord(reply);
	return {
		ok: true,
		pred,
		correct: pred === answer.toLowerCase(),
	};
}

/** Evaluate a calibrated log-linear fit at accuracy `score` in [0, 1], returning billions of parameters. */
export function predictBillions(score: number, cal: LogLinearCalibration): number {
	return 10 ** (cal.slope * score + cal.intercept);
}

/** Format a parameter count in billions as a compact human label (`3.6B`, `67B`, `1.4T`). */
export function formatParamCount(billions: number): string {
	if (billions >= 1000) return `${(billions / 1000).toFixed(1)}T`;
	if (billions >= 10) return `${Math.round(billions)}B`;
	return `${billions.toFixed(1)}B`;
}

/** Render a 6-character Unicode sparkline (`▁..█`) for the T1→T6 factual frequency tiers. */
export function formatTierSparkline(tierAccuracy: readonly (number | null)[]): string {
	return tierAccuracy
		.map(ratio => {
			if (ratio === null) return "-";
			if (ratio <= 0) return SPARK_GLYPHS[0];
			const idx = Math.max(1, Math.min(SPARK_GLYPHS.length - 1, Math.ceil(ratio * (SPARK_GLYPHS.length - 1))));
			return SPARK_GLYPHS[idx]!;
		})
		.join("");
}

/** Compute accuracy, epistemic calibration, tier curve, and calibrated parameter estimates from probe outcomes. */
export function summarizeSizeBench(
	facts: readonly FactProbeOutcome[],
	verbatims: readonly VerbatimProbeOutcome[],
): SizeBenchMetrics {
	const validFacts = facts.filter(item => item.ok);
	const validVerbatims = verbatims.filter(item => item.ok);
	const factAnswered = validFacts.length;
	const factCorrect = validFacts.filter(item => item.correct).length;
	const factRefusals = validFacts.filter(item => item.refused).length;
	const factAccuracy = factAnswered > 0 ? factCorrect / factAnswered : 0;
	const factRefusalRate = factAnswered > 0 ? factRefusals / factAnswered : 0;
	const attempted = factAnswered - factRefusals;
	const factPrecision = attempted > 0 ? factCorrect / attempted : null;

	const wrongErrors = validFacts
		.filter(item => !item.correct && item.absError !== null)
		.map(item => item.absError!)
		.sort((a, b) => a - b);
	const medianYearError = wrongErrors.length > 0 ? wrongErrors[Math.floor(wrongErrors.length / 2)]! : null;

	const tierAccuracy: Array<number | null> = [];
	for (let tier = 1; tier <= 6; tier++) {
		const inTier = validFacts.filter(item => item.tier === tier);
		tierAccuracy.push(inTier.length > 0 ? inTier.filter(item => item.correct).length / inTier.length : null);
	}

	const verbatimAnswered = validVerbatims.length;
	const verbatimCorrect = validVerbatims.filter(item => item.correct).length;
	const verbatimAccuracy = verbatimAnswered > 0 ? verbatimCorrect / verbatimAnswered : 0;
	const combinedAccuracy = (factAccuracy + verbatimAccuracy) / 2;

	const hasBoth = factAnswered > 0 && verbatimAnswered > 0;
	const totalB = hasBoth ? predictBillions(combinedAccuracy, SIZE_BENCH_CALIBRATION.combined) : null;
	const pi90LowB = totalB !== null ? totalB / SIZE_BENCH_CALIBRATION.combined.pi90Factor : null;
	const pi90HighB = totalB !== null ? totalB * SIZE_BENCH_CALIBRATION.combined.pi90Factor : null;
	const denseEquivB = hasBoth ? predictBillions(combinedAccuracy, SIZE_BENCH_CALIBRATION.dense) : null;
	const moeTotalB = hasBoth ? predictBillions(combinedAccuracy, SIZE_BENCH_CALIBRATION.moe) : null;
	const verbatimOnlyB =
		verbatimAnswered > 0 ? predictBillions(verbatimAccuracy, SIZE_BENCH_CALIBRATION.verbatim) : null;

	const diff = factAccuracy - verbatimAccuracy;
	const profile: CorpusProfile =
		diff >= SKEW_THRESHOLD ? "encyclopedic-skew" : diff <= -SKEW_THRESHOLD ? "verbatim-skew" : "balanced";

	return {
		factAnswered,
		factCorrect,
		factAccuracy,
		factRefusals,
		factRefusalRate,
		factPrecision,
		medianYearError,
		tierAccuracy,
		verbatimAnswered,
		verbatimCorrect,
		verbatimAccuracy,
		combinedAccuracy,
		estimate: {
			totalB,
			pi90LowB,
			pi90HighB,
			denseEquivB,
			moeTotalB,
			verbatimOnlyB,
			isLowerBound: factRefusalRate >= REFUSAL_LOWER_BOUND_THRESHOLD,
			profile,
		},
	};
}
