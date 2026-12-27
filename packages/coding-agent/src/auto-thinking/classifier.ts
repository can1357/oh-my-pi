/**
 * Per-prompt difficulty classifier for the `auto` thinking level.
 *
 * Asks a {@link ChoiceQuestion} when multiple supported online tiers exist,
 * short-circuiting without a judge request when zero or one tier is available.
 * For task-spawned turns, it considers the delegator's `solutionSpace` alone.
 * It maps the selected level to a concrete {@link Effort} and clamps it into
 * the active model's supported range (never below {@link Effort.Low}).
 * The judge comes from the live `judge` role chain. A local on-device candidate
 * gets the coarser
 * `trivial|moderate|hard` question (3-class is more reliable
 * than 4-way ordinal on sub-2B models), mapped to `low|high|xhigh`.
 *
 * Throws on any failure (no judge, no key, unparseable output, abort/timeout);
 * the caller falls back to a concrete level and continues the turn.
 */
import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import {
	type ChoiceQuestion,
	Effort,
	type JsonValue,
	type JudgmentState,
	judgeQuestions,
	type Model,
	renderQuestion,
} from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { AbortError, untilAborted } from "@oh-my-pi/pi-utils/abortable";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { type JudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import questionFile from "../prompts/judge/auto-thinking.json" with { type: "json" };
import { cfgProvidersAutoThinkingMaxEffort } from "../session/settings";
import { clampAutoThinkingEffort } from "../thinking/levels";
import { preprocessTinyMessage } from "../tiny/message-preproc";
import type {
	AutoThinkingBucket,
	AutoThinkingInput,
	AutoThinkingInputKind,
	AutoThinkingLevel,
	AutoThinkingResolver,
	ReadonlyAutoThinkingChoiceQuestion,
	ReadonlyAutoThinkingModel,
} from "./resolver";

type Level = AutoThinkingLevel;
type Bucket = AutoThinkingBucket;

const LEVEL_EFFORT: Record<Level, Effort> = {
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

const BUCKET_EFFORT: Record<Bucket, Effort> = {
	trivial: Effort.Low,
	moderate: Effort.High,
	hard: Effort.XHigh,
};

/**
 * The on-device bucket question, the effort ladder (levels by how open-ended
 * the problem is, `max` last), and the solution-space instructions, which
 * reuse the ladder's levels.
 */
const QUESTIONS = judgeQuestions(questionFile);

/** Questions for one classification input kind: on-device bucket, full ladder, full ladder with `max`. */
interface QuestionSet {
	bucket: ChoiceQuestion<Bucket>;
	level: ChoiceQuestion<Exclude<Level, "max">>;
	/** Offers `max`; used only when the target model exposes that tier. */
	levelWithMax: ChoiceQuestion<Level>;
}

/**
 * Build the question set for one input kind. Only the instructions differ
 * between kinds; every kind shares the ladder's levels and the bucket criteria.
 */
function buildQuestionSet(instructions: string, bucketInstructions: string): QuestionSet {
	const ladder: ChoiceQuestion<Level> = { ...QUESTIONS.level, instructions };
	const { max: _max, ...levels } = ladder.criteria;
	return {
		bucket: { ...QUESTIONS.bucket, instructions: bucketInstructions },
		level: { ...renderQuestion(ladder, {}), criteria: levels },
		levelWithMax: renderQuestion(ladder, { withMax: true }),
	};
}

function isLevel(label: string): label is Level {
	return Object.hasOwn(LEVEL_EFFORT, label);
}

function isBucket(label: string): label is Bucket {
	return Object.hasOwn(BUCKET_EFFORT, label);
}

/** The ladder question narrowed to the levels the target model supports. */
interface SupportedLevelQuestion {
	question: ChoiceQuestion;
	levels: Level[];
}

interface SupportedBucketQuestion {
	question: ChoiceQuestion;
	buckets: Bucket[];
}

/** Keep the judge's choices aligned with the effort surface the target can use. */
function filterSupportedLevels(
	instructions: string,
	rawCriteria: Readonly<Record<string, string | null | undefined>>,
	model: Model,
	ceiling: Effort,
): SupportedLevelQuestion {
	const supported = getSupportedEfforts(model);
	const criteria: Record<string, string | null> = {};
	const levels: Level[] = [];
	for (const [label, rubric] of Object.entries(rawCriteria)) {
		if (!isLevel(label) || rubric === undefined) continue;
		if (label === "max" && ceiling !== Effort.Max) continue;
		if (!supported.includes(LEVEL_EFFORT[label])) continue;
		criteria[label] = rubric;
		levels.push(label);
	}
	return { question: { type: "choice", instructions, criteria }, levels };
}

function filterSupportedBuckets(
	instructions: string,
	rawCriteria: Readonly<Record<string, string | null | undefined>>,
): SupportedBucketQuestion {
	const criteria: Record<string, string | null> = {};
	const buckets: Bucket[] = [];
	for (const [label, rubric] of Object.entries(rawCriteria)) {
		if (!isBucket(label) || rubric === undefined) continue;
		criteria[label] = rubric;
		buckets.push(label);
	}
	return { question: { type: "choice", instructions, criteria }, buckets };
}

function cloneAndFreezeJson(value: JsonValue): JsonValue {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return Object.freeze(value.map(cloneAndFreezeJson));
	const copy: Record<string, JsonValue> = {};
	for (const [key, entry] of Object.entries(value)) {
		copy[key] = cloneAndFreezeJson(entry);
	}
	return Object.freeze(copy);
}

function cloneAndFreezeState(state: JudgmentState): JudgmentState {
	if (typeof state === "string") return state;
	if (Array.isArray(state)) return Object.freeze(state.map(cloneAndFreezeJson));
	const copy: Record<string, JsonValue> = {};
	for (const [key, entry] of Object.entries(state)) {
		copy[key] = cloneAndFreezeJson(entry);
	}
	return Object.freeze(copy);
}

function freezeQuestion(question: ChoiceQuestion): ReadonlyAutoThinkingChoiceQuestion {
	return Object.freeze({
		type: "choice",
		instructions: question.instructions,
		criteria: Object.freeze({ ...question.criteria }),
	});
}

function cloneAndFreezeValue(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
	if (value === null || typeof value !== "object") return value;
	const existing = seen.get(value);
	if (existing !== undefined) return existing;
	if (Array.isArray(value)) {
		const copy: unknown[] = [];
		seen.set(value, copy);
		for (const item of value) {
			copy.push(cloneAndFreezeValue(item, seen));
		}
		return Object.freeze(copy);
	}
	const proto = Object.getPrototypeOf(value);
	const copy: Record<PropertyKey, unknown> = proto === null ? Object.create(null) : {};
	seen.set(value, copy);
	for (const key of Object.keys(value)) {
		const entry = (value as Record<string, unknown>)[key];
		if (typeof entry === "function") continue;
		const cloned = cloneAndFreezeValue(entry, seen);
		if (key === "__proto__") {
			Object.defineProperty(copy, key, { value: cloned, enumerable: true, writable: false, configurable: false });
		} else {
			copy[key] = cloned;
		}
	}
	return Object.freeze(copy);
}

function cloneAndFreezeModel(model: Model): ReadonlyAutoThinkingModel {
	const { resolveHeaders: _resolveHeaders, ...plainModel } = model;
	return cloneAndFreezeValue(plainModel) as ReadonlyAutoThinkingModel;
}

const REQUEST_QUESTIONS = buildQuestionSet(QUESTIONS.level.instructions, QUESTIONS.bucket.instructions);
const SOLUTION_SPACE_QUESTIONS = buildQuestionSet(
	QUESTIONS.solutionSpace.instructions,
	renderQuestion(QUESTIONS.solutionSpace, {}).instructions,
);

/** The turn to classify. */
export type DifficultyInput = AutoThinkingInput;

export interface ClassifyDifficultyDeps {
	settings: Settings;
	registry: ModelRegistry;
	model: Model;
	sessionId?: string;
	signal?: AbortSignal;
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
	/** Session-scoped resolvers applied in order before invoking the judge. */
	resolvers?: readonly AutoThinkingResolver[];
}

/**
 * Highest effort this turn's classification may resolve to: the configured
 * ceiling, further limited by what the target model actually exposes. The
 * default keeps `auto` one tier below the top, so only an explicit
 * `ultrathink` reaches {@link Effort.Max}.
 */
function autoEffortCeiling(deps: ClassifyDifficultyDeps): Effort {
	if (cfgProvidersAutoThinkingMaxEffort.get(deps.settings) !== Effort.Max) return Effort.XHigh;
	return getSupportedEfforts(deps.model).includes(Effort.Max) ? Effort.Max : Effort.XHigh;
}

/**
 * Classify `input` and return a concrete effort clamped to `deps.model`,
 * or `undefined` when the model has no controllable effort surface or no
 * supported effort under the active ceiling (auto has nothing to pick — the
 * caller falls back to its provisional auto level).
 * @throws when the backend cannot produce a usable classification.
 */
export async function classifyDifficulty(
	input: DifficultyInput,
	deps: ClassifyDifficultyDeps,
): Promise<Effort | undefined> {
	const solutionSpace = input.solutionSpace?.trim();
	const inputKind: AutoThinkingInputKind = solutionSpace ? "solutionSpace" : "request";
	let state: JudgmentState = cloneAndFreezeState(
		solutionSpace
			? { solution_space: preprocessTinyMessage(solutionSpace) }
			: { request: preprocessTinyMessage(input.request) },
	);
	const questions = solutionSpace ? SOLUTION_SPACE_QUESTIONS : REQUEST_QUESTIONS;
	const options = { signal: deps.signal };
	const ceiling = autoEffortCeiling(deps);
	const baseLevelQuestion = ceiling === Effort.Max ? questions.levelWithMax : questions.level;
	let level = filterSupportedLevels(baseLevelQuestion.instructions, baseLevelQuestion.criteria, deps.model, ceiling);
	let bucket = filterSupportedBuckets(questions.bucket.instructions, questions.bucket.criteria);
	if (level.levels.length === 0) return clampAutoThinkingEffort(deps.model, Effort.Low, Effort.XHigh);
	if (level.levels.length === 1 && level.levels[0] !== "max") return LEVEL_EFFORT[level.levels[0]];

	const resolvers = deps.resolvers ? deps.resolvers.slice() : [];
	if (resolvers.length > 0) {
		const frozenInput: AutoThinkingInput = Object.freeze({
			request: input.request,
			...(input.solutionSpace !== undefined ? { solutionSpace: input.solutionSpace } : {}),
		});
		for (const resolver of resolvers) {
			const context = Object.freeze({
				input: frozenInput,
				inputKind,
				model: cloneAndFreezeModel(deps.model),
				sessionId: deps.sessionId,
				signal: deps.signal,
				ceiling,
				supportedLevels: Object.freeze(level.levels.slice()),
				supportedBuckets: Object.freeze(bucket.buckets.slice()),
				state: cloneAndFreezeState(state),
				levelQuestion: freezeQuestion(level.question),
				bucketQuestion: freezeQuestion(bucket.question),
			});
			const override = await untilAborted(deps.signal, () => Promise.resolve(resolver(context)));
			if (deps.signal?.aborted) {
				throw new AbortError(deps.signal);
			}
			if (override === undefined) continue;
			switch (override.kind) {
				case "effort":
					return clampAutoThinkingEffort(deps.model, override.effort, ceiling);
				case "judge": {
					if (override.state !== undefined) state = cloneAndFreezeState(override.state);
					if (override.level !== undefined) {
						level = filterSupportedLevels(
							override.level.instructions ?? level.question.instructions,
							override.level.criteria ?? level.question.criteria,
							deps.model,
							ceiling,
						);
						if (level.levels.length === 0) {
							throw new Error("auto-thinking: resolver produced no supported levels");
						}
					}
					if (override.bucket !== undefined) {
						bucket = filterSupportedBuckets(
							override.bucket.instructions ?? bucket.question.instructions,
							override.bucket.criteria ?? bucket.question.criteria,
						);
						if (bucket.buckets.length === 0) {
							throw new Error("auto-thinking: resolver produced no supported buckets");
						}
					}
					break;
				}
			}
		}
	}

	const onlineSingleEffort =
		level.levels.length === 1 && level.levels[0] !== "max" ? LEVEL_EFFORT[level.levels[0]] : undefined;
	const localSingleEffort =
		bucket.buckets.length === 1
			? clampAutoThinkingEffort(deps.model, BUCKET_EFFORT[bucket.buckets[0]], Effort.XHigh)
			: undefined;
	if (onlineSingleEffort !== undefined && localSingleEffort === onlineSingleEffort) {
		return onlineSingleEffort;
	}

	const judge = resolveJudge({
		settings: deps.settings,
		registry: deps.registry,
		sessionModel: deps.model,
		sessionId: deps.sessionId,
		metadataResolver: deps.metadataResolver,
		purpose: "auto-thinking",
		onUsage: deps.onUsage,
		telemetry: deps.telemetry,
		cache: sharedJudgmentCache(),
	});
	const classified = await judge.withCandidate(async (candidate, kind) => {
		if (kind === "local") {
			if (bucket.buckets.length === 1) {
				return { effort: BUCKET_EFFORT[bucket.buckets[0]], ceiling: Effort.XHigh };
			}
			const { answers } = await candidate.judge({ state, questions: { bucket: bucket.question } }, options);
			const chosen = bucket.buckets.find(label => label === answers.bucket.choice);
			if (chosen === undefined) {
				throw new Error(`auto-thinking: judge chose unsupported bucket "${answers.bucket.choice}"`);
			}
			return { effort: BUCKET_EFFORT[chosen], ceiling: Effort.XHigh };
		}
		if (level.levels.length === 1) return { effort: LEVEL_EFFORT[level.levels[0]], ceiling };
		const { answers } = await candidate.judge({ state, questions: { level: level.question } }, options);
		const chosen = level.levels.find(label => label === answers.level.choice);
		if (chosen === undefined) {
			throw new Error(`auto-thinking: judge chose unsupported level "${answers.level.choice}"`);
		}
		return { effort: LEVEL_EFFORT[chosen], ceiling };
	}, options);
	return clampAutoThinkingEffort(deps.model, classified.effort, classified.ceiling);
}
