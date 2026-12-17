/**
 * Per-task prewalk-suitability classifier for `prewalk.auto`: one native System One judge question on where a
 * request's expensive reasoning belongs: up front (`prewalk`: the active model plans, the cheap target finishes),
 * throughout (`primary`), or nowhere (`direct`). Not a difficulty classifier (see `auto-thinking/classifier.ts`); it
 * trusts only calibrated native probabilities, so no prompted or on-device model stands in for the native judge.
 * `prewalk.autoThreshold` sets the bar `P(prewalk)` must reach.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type ChoiceAnswer, judgeQuestions } from "@oh-my-pi/pi-ai";
import { titleTextFromSkillPrompt } from "../session/transcript/skill-title-input";
import { textContent } from "../session/transcript/transcript-entry";
import { assistantText } from "../modes/view-model/overlays/copy-targets";
import { hasNativeJudge, judgeNatively, type NativeJudgmentDeps } from "../judgment";
import questionFile from "../prompts/judge/auto-prewalk.json" with { type: "json" };
import { preprocessTinyMessage } from "../tiny/message-preproc";
import { isLowSignalTitleInput } from "../tiny/text";
import { cfgPrewalkAutoThreshold } from "../session/settings";

export type PrewalkRoute = "prewalk" | "primary" | "direct";

/** Default `P(prewalk)` a task needs before auto-prewalk arms (`prewalk.autoThreshold` unset): a wrong hand-off costs more than a missed one. */
export const AUTO_PREWALK_MIN_PROBABILITY = cfgPrewalkAutoThreshold.default;

/** A judgment slower than this gives way to the unmodified turn; an optimization never makes the user wait longer. */
export const AUTO_PREWALK_TIMEOUT_MS = 4000;

const ROUTES: readonly PrewalkRoute[] = ["prewalk", "primary", "direct"];

const QUESTIONS = judgeQuestions(questionFile);

/** The turn to classify. */
export interface AutoPrewalkInput {
	/** The expanded prompt the agent is about to act on. */
	request: string;
	/** Transcript before `request`; only its latest request/reply pair reaches the judge, to resolve follow-ups. */
	history: readonly AgentMessage[];
}

export interface AutoPrewalkDecision {
	/** The judge's winning route. */
	route: PrewalkRoute;
	/** Every route's probability; sums to 1. */
	probabilities: Record<PrewalkRoute, number>;
	/** Concentration of the distribution, 0–1. */
	confidence: number;
	/** Whether to arm prewalk: `prewalk` won with `P(prewalk)` at or above `prewalk.autoThreshold`. */
	arm: boolean;
}

/** Text of a user-authored request: a typed prompt or a user-invoked skill, never an injected or agent-attributed one. */
function userRequestText(message: AgentMessage): string | undefined {
	if (message.role === "user") {
		return message.synthetic || message.attribution === "agent" ? undefined : textContent(message.content);
	}
	return message.role === "custom" ? titleTextFromSkillPrompt(message) : undefined;
}

/**
 * The judge state: `request` leads and is authoritative; the newest substantive earlier request (acknowledgements
 * like "ok" are skipped) and the agent's newest reply after it follow when the transcript has them.
 */
function buildState(input: AutoPrewalkInput): Record<string, string> {
	const state: Record<string, string> = { request: preprocessTinyMessage(input.request) };
	let response: string | undefined;
	for (let index = input.history.length - 1; index >= 0; index--) {
		const message = input.history[index]!;
		response ??= assistantText(message);
		const request = userRequestText(message);
		if (request && !isLowSignalTitleInput(request)) {
			state.previous_request = preprocessTinyMessage(request);
			break;
		}
	}
	if (response) state.previous_response = preprocessTinyMessage(response);
	return state;
}

function toDecision(
	{ choice, probabilities, confidence }: ChoiceAnswer<PrewalkRoute>,
	threshold: number,
): AutoPrewalkDecision {
	// The judge's wire shape is only checked for answer type upstream; a malformed answer must never arm.
	const valid = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;
	if (!ROUTES.includes(choice) || !valid(confidence) || !ROUTES.every(route => valid(probabilities?.[route]))) {
		throw new Error("auto-prewalk: the judge returned a malformed route answer");
	}
	const total = ROUTES.reduce((sum, route) => sum + probabilities[route], 0);
	// Tolerates wire rounding; a distribution that does not sum to 1 is not calibrated.
	if (Math.abs(total - 1) > 1e-3 || ROUTES.some(route => probabilities[route] > probabilities[choice])) {
		throw new Error("auto-prewalk: the judge returned an inconsistent route answer");
	}
	return {
		route: choice,
		probabilities,
		confidence,
		arm: choice === "prewalk" && probabilities.prewalk >= threshold,
	};
}

/**
 * Classify where `input.request`'s reasoning belongs.
 * @returns `undefined` when the request is low-signal or the `judge` role does not resolve first to a native
 * System One backend.
 * @throws when the judge cannot produce a usable answer within `timeoutMs`.
 */
export async function classifyAutoPrewalk(
	input: AutoPrewalkInput,
	deps: NativeJudgmentDeps,
	timeoutMs = AUTO_PREWALK_TIMEOUT_MS,
): Promise<AutoPrewalkDecision | undefined> {
	if (isLowSignalTitleInput(input.request) || !hasNativeJudge(deps.settings, deps.registry, deps.sessionModel))
		return undefined;
	const { answers } = await judgeNatively(
		"auto-prewalk",
		{ state: buildState(input), questions: QUESTIONS },
		deps,
		timeoutMs,
	);
	return toDecision(answers.route, cfgPrewalkAutoThreshold.get(deps.settings));
}
