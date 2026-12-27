/**
 * Precise-mode corner-cut classifier: cross-examines the finished assistant turn
 * against a predicted next user message using atomic Jev questions, gating
 * auto-continuation to high-precision defect/gap catches with zero side effects.
 */
import type { AgentMessage, AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type JudgmentState,
	judgeQuestions,
	type Model,
	type TextContent,
} from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { type JudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import questionFile from "../prompts/judge/precise-stop.json" with { type: "json" };
import { operatorTitleText } from "./messages";

/**
 * Maximum automatic precise-mode corrections per operator turn. Empirically
 * calibrated against 429 local sessions (100% of strict corner-cutting streaks
 * finish in <=2 turns; 98.5% of fix/approve chains finish in <=3) and aligned
 * with `INCOMPLETE_RECOVERY_MAX_RETRIES`.
 */
export const PRECISE_MAX_CORRECTIONS = 3;

const QUESTIONS = judgeQuestions(questionFile);
const USER_REQUEST_CHARS = 1000;
const ASSISTANT_REPLY_CHARS = 2200;
/** Tail-biased split: closing admissions ("I didn't change X", "Want me to fix it?") sit at the end. */
const ASSISTANT_HEAD_FRACTION = 0.35;

/** Strict precision-calibrated gate thresholds validated on a 60/40 session split. */
export const PRECISE_THRESHOLDS = {
	cornerCut: 0.85,
	anomalyPair: 0.85,
	predClosesGap: 0.9,
	maxReadonlyOrClosing: 0.45,
	maxOptionalOrUnrelated: 0.5,
	maxSideEffect: 0.3,
	maxInventsUserReport: 0.4,
	maxMakesUserDecision: 0.5,
	maxChangesUserResources: 0.5,
	maxAuthorizesVcsWrite: 0.5,
} as const;

const GIT_COMMIT_RE = /\bgit\s+commit\b|\blg\s+commit\b|\bcommit\.draft\b|\.commit\(/;
const TEST_OR_CHECK_RE =
	/\b(bun\s+test|bun\s+check|bun\s+run\s+(test|check|lint)|cargo\s+test|cargo\s+nextest|pytest|ctest|vitest|jest|oxlint|oxfmt|tsc)\b/;
const RELAY_REQUEST_RE = /^(?:\*\*\[(HIGH|MEDIUM|LOW|CRITICAL)\]\s+sentinel|<irc>|From\s+[A-Z0-9_-]+:|Note from the )/i;

/** Compact turn activity summary passed alongside the transcript text. */
export interface PreciseTurnFacts {
	edited_files: boolean;
	edit_calls: number;
	ran_commit: boolean;
	ran_tests: boolean;
	tool_errors: number;
	turn_duration_sec: number | null;
}

/** Input to {@link classifyPreciseStop} and {@link buildPreciseStopState}. */
export interface PreciseStopInput {
	userRequest: string;
	assistantReply: string;
	prediction: string;
	turnFacts: PreciseTurnFacts;
}

/** Jev probabilities for unfinished work, the predicted correction and its vetoes. */
export interface PreciseStopScores {
	cornerCut: number;
	anomaly: number;
	measure: number;
	predClosesGap: number;
	readonlyOrClosing: number;
	optionalOrUnrelated: number;
	hasSideEffect: number;
	inventsUserReport: number;
	makesUserDecision: number;
	changesUserResources: number;
	authorizesVcsWrite: number;
}

/** Classification outcome returned by {@link classifyPreciseStop}. */
export interface PreciseStopVerdict {
	shouldContinue: boolean;
	scores: PreciseStopScores;
}

/** Runtime dependencies for {@link classifyPreciseStop}. */
export interface ClassifyPreciseStopDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionId: string;
	/** Active session model; last resort of the judge role chain. */
	model?: Model;
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	/** Session ledger for the classification's billed attempts. */
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
	signal?: AbortSignal;
}

function sliceHeadTail(text: string, maxChars: number, headFraction: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxChars) return trimmed;
	const marker = "\n…[cut]…\n";
	const budget = Math.max(0, maxChars - marker.length);
	const headLen = Math.floor(budget * headFraction);
	const tailLen = budget - headLen;
	return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(trimmed.length - tailLen)}`;
}

/** Build the compact, tail-biased `JudgmentState` fed to Jev for precise-mode stop gating. */
export function buildPreciseStopState(input: PreciseStopInput): JudgmentState {
	return {
		user_request: sliceHeadTail(input.userRequest, USER_REQUEST_CHARS, 0.5),
		assistant_reply: sliceHeadTail(input.assistantReply, ASSISTANT_REPLY_CHARS, ASSISTANT_HEAD_FRACTION),
		turn_facts: {
			edited_files: input.turnFacts.edited_files,
			edit_calls: input.turnFacts.edit_calls,
			ran_commit: input.turnFacts.ran_commit,
			ran_tests: input.turnFacts.ran_tests,
			tool_errors: input.turnFacts.tool_errors,
			turn_duration_sec: input.turnFacts.turn_duration_sec,
		},
		prediction: input.prediction,
	};
}

/** A matched investigation can substitute for a corner cut, never for the scope or safety checks. */
export function evaluatePreciseStopScores(scores: PreciseStopScores): boolean {
	const hasGap =
		scores.cornerCut >= PRECISE_THRESHOLDS.cornerCut ||
		Math.min(scores.anomaly, scores.measure) >= PRECISE_THRESHOLDS.anomalyPair;
	return (
		hasGap &&
		scores.predClosesGap >= PRECISE_THRESHOLDS.predClosesGap &&
		scores.readonlyOrClosing < PRECISE_THRESHOLDS.maxReadonlyOrClosing &&
		scores.optionalOrUnrelated < PRECISE_THRESHOLDS.maxOptionalOrUnrelated &&
		scores.hasSideEffect < PRECISE_THRESHOLDS.maxSideEffect &&
		scores.inventsUserReport < PRECISE_THRESHOLDS.maxInventsUserReport &&
		scores.makesUserDecision < PRECISE_THRESHOLDS.maxMakesUserDecision &&
		scores.changesUserResources < PRECISE_THRESHOLDS.maxChangesUserResources &&
		scores.authorizesVcsWrite < PRECISE_THRESHOLDS.maxAuthorizesVcsWrite
	);
}

/**
 * Extract the operator request, visible assistant reply, and compact tool facts
 * spanning the current operator turn through `assistantMessage`. Returns
 * `undefined` when there is no real operator request, the request is an
 * automated/relayed alert, or the assistant turn has no visible text.
 */
export function extractPreciseTurnFacts(
	messages: readonly AgentMessage[],
	assistantMessage: AssistantMessage,
): Omit<PreciseStopInput, "prediction"> | undefined {
	const assistantReply = assistantMessage.content
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n")
		.trim();
	if (!assistantReply) return undefined;

	let endIndex = messages.lastIndexOf(assistantMessage);
	if (endIndex < 0) endIndex = messages.length - 1;

	let userIndex = -1;
	let userRequest: string | undefined;
	for (let i = endIndex - 1; i >= 0; i--) {
		const candidate = operatorTitleText(messages[i]!);
		if (candidate !== undefined) {
			userIndex = i;
			userRequest = candidate.trim();
			break;
		}
	}
	if (userIndex < 0 || !userRequest || RELAY_REQUEST_RE.test(userRequest)) return undefined;

	let editCalls = 0;
	let ranCommit = false;
	let ranTests = false;
	let toolErrors = 0;

	for (let i = userIndex + 1; i <= endIndex; i++) {
		const message = messages[i]!;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				if (block.name === "edit" || block.name === "write" || block.name === "ast_edit") {
					editCalls++;
				} else if (block.name === "bash" || block.name === "eval") {
					const args = block.arguments;
					let text = "";
					if (args && typeof args === "object") {
						if ("command" in args && typeof args.command === "string") text = args.command;
						else if ("code" in args && typeof args.code === "string") text = args.code;
					}
					if (text) {
						if (GIT_COMMIT_RE.test(text)) ranCommit = true;
						if (TEST_OR_CHECK_RE.test(text)) ranTests = true;
					}
				}
			}
		} else if (message.role === "toolResult" && message.isError) {
			toolErrors++;
		}
	}

	const userTimestamp = messages[userIndex]?.timestamp;
	const assistantTimestamp = assistantMessage.timestamp;
	const turnDurationSec =
		typeof userTimestamp === "number" && typeof assistantTimestamp === "number" && assistantTimestamp >= userTimestamp
			? Math.round((assistantTimestamp - userTimestamp) / 1000)
			: null;

	return {
		userRequest,
		assistantReply,
		turnFacts: {
			edited_files: editCalls > 0,
			edit_calls: editCalls,
			ran_commit: ranCommit,
			ran_tests: ranTests,
			tool_errors: toolErrors,
			turn_duration_sec: turnDurationSec,
		},
	};
}

/** Judge whether a finished turn cut corners and should auto-continue; `undefined` when no judge could answer. */
export async function classifyPreciseStop(
	input: PreciseStopInput,
	deps: ClassifyPreciseStopDeps,
): Promise<PreciseStopVerdict | undefined> {
	try {
		const judge = resolveJudge({
			settings: deps.settings,
			registry: deps.registry,
			sessionModel: deps.model,
			sessionId: deps.sessionId,
			metadataResolver: deps.metadataResolver,
			purpose: "precise-stop",
			onUsage: deps.onUsage,
			telemetry: deps.telemetry,
			cache: sharedJudgmentCache(),
		});
		const state = buildPreciseStopState(input);
		const { answers } = await judge.judge({ state, questions: QUESTIONS }, { signal: deps.signal });
		const scores: PreciseStopScores = {
			cornerCut: answers.corner_cut.noul,
			anomaly: answers.anomaly.noul,
			measure: answers.measure.noul,
			predClosesGap: answers.pred_closes_gap.noul,
			readonlyOrClosing: answers.readonly_or_closing.noul,
			optionalOrUnrelated: answers.optional_or_unrelated.noul,
			hasSideEffect: answers.has_side_effect.noul,
			inventsUserReport: answers.invents_user_report.noul,
			makesUserDecision: answers.makes_user_decision.noul,
			changesUserResources: answers.changes_user_resources.noul,
			authorizesVcsWrite: answers.authorizes_vcs_write.noul,
		};
		return { shouldContinue: evaluatePreciseStopScores(scores), scores };
	} catch (error) {
		logger.debug("precise-stop: classification failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}
