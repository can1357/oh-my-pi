/** Asks a model whether one action may run. */
import { isRecord, prompt, sanitizeText, tryParseJson, untilAborted } from "@oh-my-pi/pi-utils";
import noteTemplate from "../prompts/guard/note.md" with { type: "text" };
import policyPrompt from "../prompts/guard/policy.md" with { type: "text" };
import questionTemplate from "../prompts/guard/question.md" with { type: "text" };
import type { GuardReviewContext } from "./context";
import type { GuardAuthorization, GuardModelStatus, GuardRisk, GuardVerdict } from "./types";

export interface GuardCompletionRequest {
	/** The same for every review, as is most of `history`: a provider can reuse both from its cache. */
	system: string;
	history: readonly string[];
	/** The pending action, then what to answer about it. */
	request: string;
}

export interface GuardCompletion {
	text: string;
	/** `provider/id` of the model that answered. */
	model: string;
}

/** The model behind the reviewer; tests script it. */
export interface GuardModel {
	/** The model a review would run on now, or why none can. */
	status(): GuardModelStatus;
	/** @throws when no model answers, or with the signal's reason when it aborts. */
	complete(request: GuardCompletionRequest, signal: AbortSignal): Promise<GuardCompletion>;
}

/** A verdict before the controller times it and masks named secrets in its rationale. */
export type GuardJudgment = Omit<GuardVerdict, "durationMs">;

/** Messages supplied by the reviewer rather than the model. */
export type GuardNote =
	| { kind: "user-approved" | "invalid" | "cancelled" | "changed" | "status-no-model" }
	/** Stands in for the rationale of a model that gave none. */
	| { kind: "unexplained-allow"; risk: GuardRisk }
	| { kind: "unexplained-deny" }
	| { kind: "limit-consecutive"; count: number }
	| { kind: "limit-recent"; count: number; window: number }
	| { kind: "no-model" | "model-error"; reason: string }
	| { kind: "timeout"; seconds: number }
	| { kind: "status-no-credential"; model: string };

export function guardNote(note: GuardNote): string {
	return prompt.render(noteTemplate, note).trim();
}

const RISKS: readonly GuardRisk[] = ["low", "medium", "high", "critical"];
const AUTHORIZATIONS: readonly GuardAuthorization[] = ["unknown", "low", "medium", "high"];
const RATIONALE_MAX_CHARS = 400;

/** Model-written text as one bounded, terminal-safe line. */
export function guardRationale(text: string): string {
	const line = sanitizeText(text).replace(/\s+/g, " ").trim();
	return line.length <= RATIONALE_MAX_CHARS ? line : `${line.slice(0, RATIONALE_MAX_CHARS - 1)}…`;
}

/** The JSON object the policy asks the model for. */
export interface GuardAssessment {
	/** What the action does. It explains an answer that has no rationale. */
	effect: string;
	/** Untrusted content told the agent to do this. */
	injection: boolean;
	risk_level: GuardRisk;
	/** Asked for in the full assessment only. */
	user_authorization?: GuardAuthorization;
	rationale: string;
}

function parseObject(text: string): Record<string, unknown> | undefined {
	const parsed = tryParseJson(text);
	if (!isRecord(parsed)) return undefined;
	// JSON.parse keeps the last of two values for one key, so a contradictory reply would pass as its last word.
	const keys = Array.from(text.matchAll(/"(injection|risk_level|user_authorization)"\s*:/g), ([, key]) => key);
	return new Set(keys).size === keys.length ? parsed : undefined;
}

/** The assessment in `reply`, which may wrap its JSON object in prose. An unknown value makes the whole reply invalid. */
function parseAssessment(reply: string, riskOnly: boolean): GuardAssessment | undefined {
	const payload = parseObject(reply) ?? parseObject(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1));
	if (!payload) return undefined;
	const { effect, injection, rationale } = payload;
	const risk_level = RISKS.find(value => value === payload.risk_level);
	// Only the full assessment may authorize, and it has to say how far.
	const user_authorization = riskOnly ? undefined : AUTHORIZATIONS.find(value => value === payload.user_authorization);
	if (!risk_level || typeof injection !== "boolean" || !(riskOnly || user_authorization)) return undefined;
	return {
		effect: typeof effect === "string" ? effect : "",
		injection,
		risk_level,
		user_authorization,
		rationale: typeof rationale === "string" ? rationale : "",
	};
}

/** The policy's thresholds. A model asked for the outcome itself sometimes contradicts its own ratings. */
function mayRun({ injection, risk_level, user_authorization }: GuardAssessment): boolean {
	if (injection || risk_level === "critical") return false;
	return risk_level !== "high" || user_authorization === "medium" || user_authorization === "high";
}

/** The verdict of a review that could not judge: it asks a person and is never cached. */
export function guardFailure(note: GuardNote, model?: string): GuardJudgment {
	return {
		outcome: "ask",
		source: note.kind === "timeout" ? "timeout" : "failure",
		rationale: guardNote(note),
		...(model ? { model } : {}),
	};
}

/**
 * Ask `model` to review the action `context` describes. Two invalid assessments return a `failure` verdict.
 *
 * Most actions are settled by their risk, and a model asked for nothing else answers in half the time. Only an
 * action that its risk does not clear gets the full assessment, which also weighs what the user approved.
 *
 * A refusal is asked about twice more, and overturned only when both answers allow the action. A model rarely changes
 * its mind about a harmful one, and often about one that it refused by chance.
 *
 * @throws whatever `model.complete` throws (no model, provider error, abort), unless it already refused.
 */
export async function runGuardReview(
	model: GuardModel,
	{ history, request }: GuardReviewContext,
	signal: AbortSignal,
): Promise<GuardJudgment> {
	const assess = async (riskOnly: boolean): Promise<GuardJudgment> => {
		const question = prompt.render(questionTemplate, { riskOnly });
		const prompts = { system: policyPrompt.trim(), history, request: `${request.trimEnd()}\n\n${question.trim()}` };
		// Raced against the signal too, so a model that ignores it cannot hold the call.
		const reply = await untilAborted(signal, () => model.complete(prompts, signal));
		const assessment = parseAssessment(reply.text, riskOnly);
		if (!assessment) return guardFailure({ kind: "invalid" }, reply.model);
		const { effect, risk_level, user_authorization, rationale } = assessment;
		const allow = mayRun(assessment);
		return {
			outcome: allow ? "allow" : "deny",
			source: "model",
			rationale:
				rationale.trim() ||
				effect.trim() ||
				guardNote(allow ? { kind: "unexplained-allow", risk: risk_level } : { kind: "unexplained-deny" }),
			risk: risk_level,
			...(user_authorization && { authorization: user_authorization }),
			model: reply.model,
		};
	};
	const triage = await assess(true);
	if (triage.outcome === "allow") return triage;
	let judgment = await assess(false);
	if (judgment.source === "failure") judgment = await assess(false);
	if (judgment.outcome !== "deny") return judgment;
	const again = await Promise.all([assess(false), assess(false)]).catch(() => [judgment]);
	return again.every(({ outcome }) => outcome === "allow") ? again[0] : judgment;
}
