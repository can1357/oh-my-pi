import type { Api, Effort, JudgmentState, Provider } from "@oh-my-pi/pi-ai";

/** Online effort labels selectable by the `auto` thinking classifier. */
export type AutoThinkingLevel = "low" | "medium" | "high" | "xhigh" | "max";

/** Local on-device bucket labels selectable by the `auto` thinking classifier. */
export type AutoThinkingBucket = "trivial" | "moderate" | "hard";

/** Which input text the `auto` thinking classifier is evaluating for the turn. */
export type AutoThinkingInputKind = "request" | "solutionSpace";

/** Raw classification input for a single turn. */
export interface AutoThinkingInput {
	/** The prompt text the agent is about to act on. */
	readonly request: string;
	/**
	 * Delegator's description of how open-ended the subtask is (task `solutionSpace` field).
	 * When non-blank it replaces `request` as the sole classification input.
	 */
	readonly solutionSpace?: string;
}

/** Read-only view of a choice question passed to an {@link AutoThinkingResolver}. */
export interface ReadonlyAutoThinkingChoiceQuestion {
	readonly type: "choice";
	readonly instructions: string;
	readonly criteria: Readonly<Record<string, string | null>>;
}

/** Read-only per-million-token base pricing view (`$/1M tokens`). */
export interface AutoThinkingModelCost {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

/**
 * Read-only, getter-backed view of the target model's identification and base
 * pricing fields passed to an {@link AutoThinkingResolver}.
 *
 * The underlying `Model` instance is kept internal and never exposed; every
 * property is a read-only getter over primitive values (and the frozen
 * getter-only `cost` view), so resolvers cannot mutate shared session or
 * catalog model state.
 */
export interface AutoThinkingModelView {
	/** Provider-relative model identifier. */
	readonly id: string;
	/** Provider hosting the model. */
	readonly provider: Provider;
	/** Transport API adapter used for the model. */
	readonly api: Api;
	/** Structured vendor lineage class (e.g. `"claude"`, `"gpt"`, `"unknown"`). */
	readonly class: string;
	/** Product family within `class`, when classified. */
	readonly family?: string;
	/** Canonical `major.minor.patch` revision, when extracted. */
	readonly revision?: string;
	/** Per-million-token base pricing (`$/1M tokens`). */
	readonly cost: AutoThinkingModelCost;
}

/**
 * Partial override for either the online (`level`) or local (`bucket`) choice question.
 *
 * - Omitting `instructions` keeps the current question's instructions.
 * - Supplying `criteria` **replaces** (does not merge with) the current criteria map.
 *   For online questions, keys are filtered against the target model's supported efforts
 *   and the active `providers.autoThinkingMaxEffort` ceiling; for local questions, only
 *   `trivial`, `moderate`, and `hard` keys are retained. Producing zero valid choices
 *   aborts classification so the session falls back to its previous or provisional level.
 */
export interface AutoThinkingQuestionOverride<L extends string> {
	readonly instructions?: string;
	readonly criteria?: Readonly<Partial<Record<L, string | null>>>;
}

/**
 * Read-only snapshot passed to each {@link AutoThinkingResolver} for one `auto` turn.
 *
 * `model` is a flat, frozen getter-only view that does not expose the
 * underlying `Model` instance, and all other nested structures (`input`,
 * `state`, `levelQuestion`, `bucketQuestion`, `supportedLevels`,
 * `supportedBuckets`) are detached, frozen defensive views so returning
 * `undefined` can never mutate the native classification request or shared
 * session model.
 */
export interface AutoThinkingResolveContext {
	readonly input: AutoThinkingInput;
	readonly inputKind: AutoThinkingInputKind;
	readonly model: AutoThinkingModelView;
	readonly sessionId?: string;
	readonly signal?: AbortSignal;
	/** Active online ceiling (`xhigh` by default, or `max` when opted in and supported). */
	readonly ceiling: Effort;
	/** Online levels currently eligible for `model` under `ceiling`. */
	readonly supportedLevels: readonly AutoThinkingLevel[];
	/** Local bucket labels currently eligible for on-device classification. */
	readonly supportedBuckets: readonly AutoThinkingBucket[];
	/** Preprocessed judge state currently scheduled to be sent. */
	readonly state: JudgmentState;
	/** Current online choice question (instructions + filtered criteria). */
	readonly levelQuestion: ReadonlyAutoThinkingChoiceQuestion;
	/** Current local 3-bucket choice question (instructions + criteria). */
	readonly bucketQuestion: ReadonlyAutoThinkingChoiceQuestion;
}

/**
 * Decision returned by an {@link AutoThinkingResolver}.
 *
 * - `{ kind: "effort", effort }` short-circuits the remaining resolvers and the judge
 *   call, clamping `effort` to the target model's supported range (never below `low`)
 *   and active ceiling.
 * - `{ kind: "judge", state?, level?, bucket? }` updates the state and/or questions
 *   passed to subsequent resolvers and then to the judge.
 */
export type AutoThinkingOverride =
	| {
			readonly kind: "effort";
			readonly effort: Effort;
	  }
	| {
			readonly kind: "judge";
			readonly state?: JudgmentState;
			readonly level?: AutoThinkingQuestionOverride<AutoThinkingLevel>;
			readonly bucket?: AutoThinkingQuestionOverride<AutoThinkingBucket>;
	  };

/**
 * Session-scoped callback that customizes or short-circuits `auto` thinking classification.
 *
 * Resolvers are skipped for non-reasoning models, models without a controllable effort
 * surface, `ultrathink` / `chillax` keyword bypasses, and models with at most one eligible
 * tier under the active ceiling.
 *
 * Within a session, SDK resolvers (`CreateAgentSessionOptions.autoThinkingResolvers`) run
 * first in array order, followed by active extension resolvers
 * (`pi.registerAutoThinkingResolver`) in extension load order.
 *
 * - Returning `undefined` leaves the current state and questions unchanged.
 * - Throwing, producing an empty supported criteria set, or exceeding the turn's abort
 *   deadline aborts classification; the session logs the failure and falls back to its
 *   previous or provisional concrete effort without failing the turn.
 */
export type AutoThinkingResolver = (
	context: AutoThinkingResolveContext,
) => AutoThinkingOverride | undefined | Promise<AutoThinkingOverride | undefined>;
