/**
 * A {@link Scorer} that ranks shaped tool output with the session's `judge` role instead of Spotlight.
 *
 * Spotlight scores a whole output in one listwise request. A judge takes at most {@link JUDGE_BATCH_ITEMS} questions a
 * request, so one ranking is split into batches, each one `noul` question per line over a state that carries the
 * batch's lines, the call's context, and the relevance rubric. `noul` probabilities are absolute, so batches compare
 * with each other and the merged ranking needs no rescaling, as `find`'s filename batches do.
 */
import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import { type Judge, type Model, type NoulQuestion, judgeQuestions, renderQuestion } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { Settings } from "../config/settings";
import { mapWithConcurrencyLimit } from "../task/parallel";
import { chunks } from "../tools/jfind/cascade";
import type { Request } from "../tools/jfind/questions";
import type { ModelRegistry } from "../config/model-registry";
import { journalJudgmentUsage, NoJudgeError, resolveJudge } from "../judgment";
import { sharedJudgmentCache } from "../judgment/cache";
import type { CostGateApi } from "../session/cost-gate";
import type { ModelUsageLedger } from "../session/model-usage-journal";
import type { SpotlightRequestParams } from "../tools/details/spotlight";
import questionFile from "../prompts/judge/shape.json" with { type: "json" };
import { logger } from "@oh-my-pi/pi-utils";
import type { CallContext, Scorer, ScorerUsage } from "./types";

/** The one template this scorer sends; the rubric rides once in the state's `criteria`, as `find`'s does. */
const QUESTIONS = judgeQuestions(questionFile);

/**
 * What a line has to be, to reach the agent. It rides the state rather than each question: a request carries up to
 * 32 questions, and repeating the rubric on every one costs more than the lines themselves.
 */
const LINE_CRITERIA = {
	no: "Routine or incidental for this call: imports, braces and boilerplate, unrelated code, header prose, lines a passing run repeats.",
	yes: "The agent needs this line for its current call: it names, defines, reports or decides something the intent, the agent's text or the task is about, such as an error, the asked-for symbol, a failing assertion, a changed value, the line that explains the ones around it.",
} as const;

/**
 * Items one judge request ranks: hosted jev takes at most 32 questions a request and splits a larger batch into more
 * requests that each resend the whole state.
 */
export const JUDGE_BATCH_ITEMS = 32;
/** Judge requests one ranking keeps in flight. */
const JUDGE_IN_FLIGHT = 8;

/** Question key of the `i`th item of a batch. */
export function lineKey(i: number): string {
	return `l${String(i).padStart(2, "0")}`;
}

/** State and questions of one batch: the lines keyed by {@link lineKey}, judged against the call's context. */
export function lineBatch(ctx: CallContext, lines: readonly string[]): Request {
	const byKey: Record<string, string> = {};
	const questions: Record<string, NoulQuestion> = {};
	lines.forEach((line, i) => {
		const key = lineKey(i);
		byKey[key] = line;
		questions[key] = renderQuestion(QUESTIONS.line, { key });
	});
	return {
		state: {
			commands: [...ctx.commands],
			criteria: LINE_CRITERIA,
			intent: ctx.intent,
			lines: byKey,
			said: ctx.said,
			source: ctx.source,
			task: ctx.task,
		},
		questions,
	};
}

/** The session fields ranking reads: the judge resolves its role, bills the session and reports telemetry from these. */
export interface SpotlightScorerSession {
	settings: Settings;
	/** Without one there is no judge to resolve, and shaping keeps its unranked rules. */
	modelRegistry?: ModelRegistry;
	getSessionId?: () => string | null;
	getActiveModel?: () => Model | undefined;
	getTelemetry?: () => AgentTelemetryConfig | undefined;
	costGate?: CostGateApi;
	sessionManager?: Partial<ModelUsageLedger>;
}

/**
 * A {@link Scorer} over one judge for one tool result: ranks every item's relevance in batches of
 * {@link JUDGE_BATCH_ITEMS}, and records what it spent and what failed. One scorer serves one result, so its budget
 * holds across the stages shaping ranks in.
 */
export class JudgeScorer implements Scorer {
	readonly usage: ScorerUsage = { calls: 0, failures: 0, ms: 0, tokens: 0, costUsd: 0 };
	/** Left unset: no Spotlight request happened, so the trace names none. */
	readonly params: SpotlightRequestParams | undefined = undefined;
	readonly #judge: Pick<Judge, "judge"> | undefined;
	readonly #budgetMs: number;
	/** The result's single budget: a later stage of the same result does not reset it. */
	#deadline: AbortSignal | undefined;

	constructor(judge: Pick<Judge, "judge"> | undefined, budgetMs: number) {
		this.#judge = judge;
		this.#budgetMs = budgetMs;
	}

	async score(items: readonly string[], ctx: CallContext, signal?: AbortSignal): Promise<number[] | null> {
		if (items.length === 0) return [];
		const judge = this.#judge;
		if (!judge) {
			this.#fail("no_judge", undefined);
			return null;
		}
		const started = performance.now();
		const budget = this.#budget(signal);
		try {
			// The first failed batch stops the rest: a ranking with a hole in it is no ranking.
			const { results, aborted } = await mapWithConcurrencyLimit(
				chunks(items, JUDGE_BATCH_ITEMS),
				JUDGE_IN_FLIGHT,
				(lines, _index, batchSignal) => this.#rank(judge, ctx, lines, batchSignal),
				budget,
			);
			if (aborted) throw budget.reason;
			// Not aborted, so every batch ran and none is undefined.
			return results.filter((batch): batch is number[] => batch !== undefined).flat();
		} catch (error) {
			this.#fail(causeOf(error, budget, signal), error);
			// The caller's own cancellation is not a ranking failure: let it end the tool call.
			if (signal?.aborted) throw error;
			return null;
		} finally {
			this.usage.ms += Math.round(performance.now() - started);
		}
	}

	/** One judge request: the batch's scores in item order, or a throw for a failed or malformed reply. */
	async #rank(
		judge: Pick<Judge, "judge">,
		ctx: CallContext,
		lines: readonly string[],
		signal: AbortSignal,
	): Promise<number[]> {
		this.usage.calls++;
		const { state, questions } = lineBatch(ctx, lines);
		const result = await judge.judge({ state, questions }, { signal });
		const scores = lines.map((_, i) => {
			const value = result.answers[lineKey(i)]?.noul;
			if (value === undefined || !Number.isFinite(value) || value < 0 || value > 1) {
				throw new BadAnswerError(lineKey(i));
			}
			return value;
		});
		this.usage.tokens += result.usage.input;
		this.usage.costUsd += result.usage.cost.total;
		if (result.cached) this.usage.cached = (this.usage.cached ?? 0) + 1;
		return scores;
	}

	/** The result's budget, started on first use and reused by every later stage and block it ranks. */
	#budget(signal?: AbortSignal): AbortSignal {
		this.#deadline ??= AbortSignal.timeout(this.#budgetMs);
		const deadline = this.#deadline;
		return signal ? AbortSignal.any([signal, deadline]) : deadline;
	}

	/** Records one failed ranking and the cause the journal reports. */
	#fail(cause: string, error: unknown): void {
		this.usage.failures++;
		this.usage.failureCauses ??= {};
		this.usage.failureCauses[cause] = (this.usage.failureCauses[cause] ?? 0) + 1;
		logger.debug("spotlight: judge ranking failed", {
			cause,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** A judge reply that did not answer a line as a `noul` in [0, 1]. */
class BadAnswerError extends Error {
	constructor(key: string) {
		super(`judge did not answer ${key} as a noul in [0, 1]`);
		this.name = "BadAnswerError";
	}
}

/** Why a ranking failed, as `spotlight:shape` journals it. */
function causeOf(error: unknown, deadline: AbortSignal, signal?: AbortSignal): string {
	if (error instanceof BadAnswerError) return "bad_reply";
	if (deadline.aborted && !signal?.aborted) return "timeout";
	if (error instanceof AIError.ConfigurationError) return "refused";
	if (signal?.aborted) return "cancelled";
	// A session can hold a registry and still have a `judge` role that resolves no candidate; the chain says so.
	if (error instanceof NoJudgeError) return "no_judge";
	return "provider";
}

/**
 * The judge this session ranks shaped output with. A session without a model registry, or whose `judge` role resolves
 * no candidate, still gets one: its rankings fail as `no_judge`, and shaping falls back to its unranked rules.
 */
export function judgeScorerFor(session: SpotlightScorerSession, budgetMs: number): JudgeScorer {
	const registry = session.modelRegistry;
	if (!registry) return new JudgeScorer(undefined, budgetMs);
	// No up-front candidate check: a `judge` role may name a prompted chat model as well as a native judgment API, and
	// a role emptied by policy is not distinguishable here from one that answers. The chain throws without candidates,
	// and that failure is classified `no_judge`.
	const sessionModel = session.getActiveModel?.();
	return new JudgeScorer(
		resolveJudge({
			settings: session.settings,
			registry,
			sessionModel,
			sessionId: session.getSessionId?.() ?? undefined,
			purpose: "spotlight",
			onUsage: journalJudgmentUsage(session.sessionManager),
			telemetry: session.getTelemetry?.(),
			costGate: session.costGate,
			cache: sharedJudgmentCache(),
		}),
		budgetMs,
	);
}
