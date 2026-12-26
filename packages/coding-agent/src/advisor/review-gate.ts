/**
 * Experimental advisor review gate (`advisor.judgeGate`).
 *
 * One `judge`-role question about an in-progress advisor update decides whether
 * the advisor model reviews it now or the runtime holds it for the next
 * review, so a routine tool-call round costs one cheap judgment instead of a
 * full advisor turn.
 *
 * The cutoff lives here, not in a prompt: the update is skipped only when the
 * answer scores below {@link REVIEW_THRESHOLD}. Decision models do not share a
 * scale, so `auto` gates only on Jev, which the cutoff was fit on; `on` accepts any judge-role candidate, including prompted judges whose
 * answers are a one-hot 0 or 1. Callers fail open: a judge error or timeout
 * means "review".
 */
import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import type { JudgmentResult, Model, NoulQuestion } from "@oh-my-pi/pi-ai";
import { logger, parseFrontmatter } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import reviewGatePrompt from "../prompts/advisor/review-gate.md" with { type: "text" };
import { type JudgmentUsage, judgeNatively, primaryNativeJudge, resolveJudge, sharedJudgmentCache } from "../judgment";
import { cfgAdvisorJudgeGate } from "./settings";

/**
 * Lowest probability of a concern that still sends the update to the advisor.
 * Deliberately low: a skipped risky update costs more than a spent review.
 * Fit on {@link GATE_MODEL} against past advisor notes. Jev 1.14 scores higher
 * and so reviews nearly everything. Other decision models score the same
 * updates far lower, and this cutoff would hold most of the ones the advisor
 * objects to.
 */
const REVIEW_THRESHOLD = 0.25;

/** Asked first on `auto`, whichever Jev the judge role names; the role's own chain is the fallback. */
const GATE_MODEL = "typesafe/jev-1.16.0";

/** Decision models {@link REVIEW_THRESHOLD} is safe for. */
const JEV_MODEL = /\bjev\b/i;

/** Prompt body is the question; frontmatter `true`/`false` spell out what yes and no mean. */
function noulQuestion(content: string): NoulQuestion {
	const { frontmatter, body } = parseFrontmatter(content, { level: "fatal" });
	return {
		type: "noul",
		instructions: body,
		criteria: { true: String(frontmatter.true), false: String(frontmatter.false) },
	};
}

const REVIEW_QUESTIONS = { concern: noulQuestion(reviewGatePrompt) };

export interface AdvisorReviewGateDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionId: string;
	/** Active session model: scopes provider-restricted judges, and the `on` mode's last-resort judge. */
	model?: Model;
	/** Chat-judge request metadata; only the `on` mode's prompted judges use it. */
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
	/** Deadline for the whole judgment, after which the caller reviews anyway. */
	timeoutMs: number;
}

/**
 * The advisor-review verdict for `update` under `advisor.judgeGate`: resolves `true` when the advisor
 * should review now. `undefined` when the gate is off, or on `auto` without a Jev judge, so the
 * update is reviewed ungated and no judgment is spent. Rejects when no judge answers; callers fail open.
 */
export function judgeAdvisorReview(update: string, deps: AdvisorReviewGateDeps): Promise<boolean> | undefined {
	const mode = cfgAdvisorJudgeGate.get(deps.settings);
	if (mode === "off") return undefined;
	const request = { state: { update }, questions: REVIEW_QUESTIONS };
	let pending: Promise<JudgmentResult<typeof REVIEW_QUESTIONS>>;
	if (mode === "auto") {
		const lead = primaryNativeJudge(deps.settings, deps.registry, deps.model);
		if (lead === undefined || !JEV_MODEL.test(lead.id)) return undefined;
		pending = judgeNatively(
			"advisor-gate",
			request,
			{
				settings: deps.settings,
				registry: deps.registry,
				sessionModel: deps.model,
				sessionId: deps.sessionId,
				onUsage: deps.onUsage,
				telemetry: deps.telemetry,
				leadModel: GATE_MODEL,
			},
			deps.timeoutMs,
		);
	} else {
		pending = resolveJudge({
			settings: deps.settings,
			registry: deps.registry,
			sessionModel: deps.model,
			sessionId: deps.sessionId,
			metadataResolver: deps.metadataResolver,
			purpose: "advisor-gate",
			onUsage: deps.onUsage,
			telemetry: deps.telemetry,
			cache: sharedJudgmentCache(),
		}).judge(request, { signal: AbortSignal.timeout(deps.timeoutMs) });
	}
	return pending.then(({ answers, model }) => {
		const concern = answers.concern.noul;
		// A failed Jev lead can fall through to a native judge the cutoff does not suit.
		const review = concern >= REVIEW_THRESHOLD || (mode === "auto" && !JEV_MODEL.test(model));
		// Logged so the cutoff can be fit against what the advisor later said.
		logger.debug("advisor review gate", { mode, model, review, concern });
		return review;
	});
}
