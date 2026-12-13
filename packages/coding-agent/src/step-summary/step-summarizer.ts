/**
 * Step summaries (`display.stepSummaries`): after each agent step that called
 * tools, one plain-English line saying what came of it leads the step's usage
 * row.
 *
 * A small model (the `tiny` role) writes the line from a bounded digest of the
 * step: its text and its tool calls with their purposes and results, rendered
 * like a transcript and masked as a whole. Any failure, timeout, or missing
 * model yields no caption: the row stays as it was. The model's reply is saved
 * as a `model_usage` entry attached to the step, and a rebuilt transcript reads
 * its captions from those entries.
 */
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { prompt } from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import stepSummaryPrompt from "../prompts/system/step-summary.md" with { type: "text" };
import type { SecretObfuscator } from "../secrets/obfuscator";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import { secretToolIOTransform } from "../secrets/tool-io-transform";
import type { AgentSession } from "../session/agent-session";
import type { CompletionJournal } from "../session/model-usage-journal";
import { formatSessionHistoryMarkdown } from "../session/session-history-format";
import type { SessionEntry } from "../session/session-entries";
import { normalizeCaption, safeHead, STEP_CAPTION_MAX_WIDTH } from "../utils/caption";
import { completeSideRequest } from "../session/side-request";

const SYSTEM_PROMPT = prompt.render(stepSummaryPrompt);

/** `purpose` of the `model_usage` entry that saves a step's caption. */
export const STEP_SUMMARY_PURPOSE = "step-summary";

/** Hard cap; a caption is ~20 tokens, the headroom covers backends that ignore `disableReasoning`. */
const MAX_TOKENS = 512;
/** A caption that lands later than this is not worth the wait. */
const TIMEOUT_MS = 15_000;
/** Longest digest sent, in characters; the cut falls after masking, so it never splits a secret. */
const DIGEST_MAX_CHARS = 6_000;

/**
 * The text a caption is written from: the step as a transcript (its text, and each call with its purpose
 * and the head of its result), without the user's request or the model's thinking. Tool input and output
 * are masked as they are rendered, before the renderer cuts any of it; the whole text is masked again
 * after, then cut to one total cap.
 */
export function buildStepDigest(
	step: AssistantMessage,
	toolResults: readonly ToolResultMessage[],
	obfuscator: SecretObfuscator | undefined,
): string {
	const masking = obfuscator?.obfuscates() ? obfuscator : undefined;
	let digest = formatSessionHistoryMarkdown([step, ...toolResults], {
		includeToolIntent: true,
		expandToolIO: true,
		transformExpandedToolIO: masking && secretToolIOTransform(masking),
	});
	if (masking) digest = masking.obfuscate(digest);
	digest = digest.trimEnd();
	return digest.length <= DIGEST_MAX_CHARS ? digest : `${safeHead(digest, DIGEST_MAX_CHARS - 1)}…`;
}

/**
 * A code span (kept whole, so a glob inside it is never read as emphasis), or paired emphasis (`*x*`, `**x**`,
 * `***x***`) whose marks touch neither a word, a path, nor another star, and whose text neither starts with a
 * space or star (nor, after a single star, a dot) nor ends with a space or star. So `src/**`, `*.ts,*.tsx`, and
 * `2*3` keep their stars while `**.env**` loses them.
 */
const EMPHASIS_RE =
	/(`[^`\n]*`)|(?<![\w*/.\\])(\*{1,3})(?![\s*])(?!(?<=(?:^|[^*])\*)\.)([^\n]*?[^\s*])\2(?![\w*/]|\.\S)/g;
/** Paired code marks: a backtick never belongs to a caption's text. */
const CODE_SPAN_RE = /`([^`\n]*)`/g;

/**
 * First line of a reply with markdown, quotes, and the trailing period stripped and home paths shortened;
 * `undefined` when nothing is left.
 */
export function normalizeStepSummary(reply: string): string | undefined {
	// Emphasis and code marks go first so the label, quote, and period checks see bare text. Only paired
	// marks go: a glob's `*` stays, and `_` stays because captions name snake_case identifiers.
	const plain = reply
		.replace(EMPHASIS_RE, (_match, code: string | undefined, _mark, text: string) => code ?? text)
		.replace(CODE_SPAN_RE, "$1");
	return normalizeCaption(plain, STEP_CAPTION_MAX_WIDTH);
}

/**
 * Ask the `tiny` role's model for the caption of `digest`, under `owner`'s credentials, cost gate, and
 * credential redaction. Resolves the reply as the model wrote it (secret placeholders included), or
 * `undefined` when no model can write one; throws when every attempt failed or the request timed out.
 * `journal` receives each attempt, a failed one included.
 */
export async function requestStepSummary(
	owner: AgentSession,
	digest: string,
	journal: CompletionJournal | undefined,
): Promise<string | undefined> {
	const { settings } = owner;
	const sessionId = owner.sessionId;
	const response = await withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)), () =>
		completeSideRequest(
			{
				settings,
				modelRegistry: owner.modelRegistry,
				// Credentials resolve under the session's own id so captions use its sticky or pinned account.
				sessionId: () => sessionId,
				telemetry: () => owner.agent.telemetry,
				// Captions run outside the session's metered stream, so they pass its cost gate there.
				costGate: () => owner.costGate,
				// Offline mode keeps side requests on the session's provider, like the session's own stream.
				getSessionProvider: () => owner.model?.provider,
				prepareStreamOptions: (options, provider) => owner.prepareSimpleStreamOptions(options, provider),
				// Only the reply is journaled: the digest is never stored.
				onUsage: reply => journal?.(reply),
			},
			{
				role: "tiny",
				systemPrompt: SYSTEM_PROMPT,
				prompt: digest,
				maxTokens: MAX_TOKENS,
				temperature: 0,
				// A dedicated routing id keeps caption traffic out of the foreground conversation's provider state.
				routingSessionId: `${sessionId}-step-summary`,
				oneshotKind: "step_summary",
				// A local primary is an explicit on-device boundary: its failure leaves the step uncaptioned.
				localBoundary: true,
				// A caption never takes a rationed slot the conversation's next request could be waiting for.
				avoidCappedProviders: true,
			},
			AbortSignal.timeout(TIMEOUT_MS),
		),
	);
	return response && extractTextContent(response);
}

/**
 * Captions saved for the steps of the session's selected branch, by the `timestamp` of the step's assistant
 * message. A caption is a `step-summary` `model_usage` entry whose parent is the step or an entry after it.
 * The entry itself may sit off the branch; its caption shows while its step is on the branch, so a rewind
 * hides it and selecting the branch again brings it back. Failed and aborted attempts, and replies that
 * were not saved, make no caption. `deobfuscate` restores secrets the reply kept as placeholders, for display
 * only.
 */
export function stepSummariesFromUsage(
	branch: readonly SessionEntry[],
	entries: readonly SessionEntry[],
	deobfuscate: (text: string) => string,
): Map<number, string> {
	// Each branch entry's step: the latest assistant message at or before it.
	const stepOf = new Map<string, number>();
	let step: number | undefined;
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "assistant") step = entry.message.timestamp;
		if (step !== undefined) stepOf.set(entry.id, step);
	}
	const summaries = new Map<number, string>();
	for (const entry of entries) {
		if (entry.type !== "model_usage" || entry.purpose !== STEP_SUMMARY_PURPOSE) continue;
		if (entry.stopReason === "error" || entry.stopReason === "aborted") continue;
		const reply = entry.completion?.reply;
		const at = entry.parentId === null ? undefined : stepOf.get(entry.parentId);
		if (!reply || at === undefined) continue;
		const summary = normalizeStepSummary(deobfuscate(reply));
		if (summary) summaries.set(at, summary);
	}
	return summaries;
}
