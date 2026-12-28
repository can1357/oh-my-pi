/** Context maintenance for an active coding-agent session. */

import { scheduler } from "node:timers/promises";
import {
	type Agent,
	type AgentMessage,
	type AgentTurnEndContext,
	lastContextIndex,
	type MessageCountOptions,
	resolveTelemetry,
	type StreamFn,
	type ThinkingLevel,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	AUTO_HANDOFF_THRESHOLD_FOCUS,
	CompactionCancelledError,
	type CompactionDetails,
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSummaryMessage,
	calculateContextTokens,
	calculatePromptTokens,
	canReplayRemoteCompaction,
	canReplayRemoteCompactionFrom,
	collectAllShakeRegions,
	COMPACTION_RECOVERY_BAND,
	compact,
	compactionContextTokens,
	countResponsesHistoryTokens,
	createCompactionSummaryMessage,
	DEFAULT_SHAKE_CONFIG,
	type CompactionSettings as EngineCompactionSettings,
	effectiveReserveTokens,
	estimateShakeEntryTokens,
	isTranscriptUsageAnchor,
	ManualCompactionNoOpError,
	NativeCompactionError,
	planProgressiveShake,
	prepareCompaction,
	promptBudgetTokens,
	RESCUE_SHAKE_CONFIG,
	remoteCompactionPolicyModel,
	remotePreserveReusable,
	resolveBudgetReserveTokens,
	resolveThresholdTokens,
	type ShakeConfig,
	type ShakeRegion,
	type SummaryOptions,
	shouldCompact,
	shouldUseAnthropicNativeCompaction,
	shouldUseProviderNativeCompaction,
	stripThinking,
} from "@oh-my-pi/pi-agent-core/compaction";
import {
	DEFAULT_PRUNE_CONFIG,
	planSupersededToolResults,
	readToolSupersedeKey,
} from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { ProtectedToolMatcher } from "@oh-my-pi/pi-agent-core/compaction/tool-protection";
import type {
	AssistantMessage,
	CodexCompactionContext,
	Context,
	Message,
	Model,
	ProviderSessionState,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { providerManagesServerContext } from "@oh-my-pi/pi-ai/provider-session-state";
import { antigravityCliReplayedDigests } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import { transcriptDigest } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { replaysNativeResponsesHistory } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { openAIResponsesReplaysNativeHistory } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { resolveCacheAffinitySessionId } from "@oh-my-pi/pi-ai/utils";
import { cascadeRulesRevision } from "@oh-my-pi/pi-catalog/compat/cascade";
import { resolvePromptCacheLookback } from "@oh-my-pi/pi-catalog/compat/prompt-cache-lookback";
import {
	canCacheMidTurnSideTurn,
	canCacheTurnEndHandoff,
	canCacheTurnEndSideTurn,
} from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { modelsAreEqual, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type { CatalogPolicyInputs } from "@oh-my-pi/pi-catalog/types";
import { isRecord, logger, prompt, toError, withLoopPhase } from "@oh-my-pi/pi-utils";
import { createSpotlightClient, forgetSpotlightDenial } from "../spotlight/access";
import type { SpotlightClient } from "../spotlight/client";
import { cfgSpotlightThinking } from "../spotlight/settings";
import { StencilCredential } from "../stencil/credential";
import * as snapcompact from "@oh-my-pi/snapcompact";
import * as fs from "node:fs/promises";
import { writeArtifact } from "./artifacts";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { PromptCacheStatus } from "../modes/view-model/status-line/host";
import type { ModelRegistry } from "../config/model-registry";
import { CHAT_MODEL_ROLE_IDS } from "../config/model-roles";
import type { Settings } from "../config/settings";
import type { ExtensionRunner, SessionBeforeCompactResult } from "../extensibility/extensions";
import type { CompactOptions, ContextUsage } from "../extensibility/extensions/types";
import type { GoalModeState } from "../goals/state";
import { resolveMemoryBackend } from "../memory-backend/resolve";
import type { MemoryBackendOperationContext } from "../memory-backend/types";
import { customMessageEntryMessage } from "./transcript/transcript-entry";
import { computeNonMessageTokens, type NonMessageTokenSource } from "./context-usage";
import { createPlanReadMatcher } from "../plan-mode/plan-protection";
import { isCompleteReadResult } from "../tools/read-supersede";
import { concreteThinkingLevel, toReasoningEffort } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import type { AgentSessionEvent } from "./agent-session-events";
import type { ContextUsageBreakdown } from "./agent-session-types";
import { ASYNC_RESULT_MESSAGE_TYPE, deliveredReports } from "./async-job-delivery";
import type { CacheBridgeEstimate, CacheBridgeOutcome } from "./cache-warmer";
import { UsageResetWait } from "./usage-reset-wait";
import {
	canUseRemoteCompaction,
	type CompactionAvailabilityContext,
	type CompactionMethod,
	countShakenItems,
	DEFAULT_COMPACTION_METHOD_ORDER,
	DEFAULT_SPOTLIGHT_COMPACT_TARGET_TOKENS,
	evaluateIdleCompactionGate,
	findCompactMode,
	formatShakeSummary,
	type HandoffGenerationOptions,
	HandoffTimeoutError,
	type IdleCompactionGateDecision,
	isCompactionMethodUsable,
	MethodUnavailableError,
	type PendingColdCompaction,
	rankShakeRegionsWithSpotlight,
	resolveCompactionMethodOrder,
	resolveMethodSettings,
	resolveSpeculationMethod,
	runSmolscanCompaction,
	type ShakeMode,
	type ShakeResult,
	type SpotlightCompactionRankResult,
	type SpotlightRanker,
} from "./compaction";
import type { IdleCompactionMarkerInfo, IdleCompactionTrigger } from "./compaction/labels";
import { setCompactionPresentation } from "./compaction/presentation";
import { createCompactionMarker } from "./transcript/idle-compaction-marker";
import {
	assistantTurnDelivered,
	convertToLlm,
	invalidateConvertToLlmArrayCache,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	isCustomMessageContent,
	isReadingReply,
	isUserAuthoredMessage,
	replaceLiveMessages,
	type CustomMessage,
} from "./messages";
import { type CompletionJournal, journalCompletion } from "./model-usage-journal";
import { isTerminalTextAssistantAnswer, queuedSubmissionQuery } from "./queued-messages";
import {
	resolveCompactionConfiguredTarget,
	resolveContextPromotionConfiguredTarget,
	resolveRoleModelFull,
} from "./role-models";
import type { BuildSessionContextOptions, SessionContext } from "./session-context";
import {
	buildSessionContext,
	getLatestCompactionEntry,
	getOpenAiRemoteCompactionPayload,
	getReadableCompactionEntry,
	isTranscriptEntry,
	pendingRetainedPromptsBlock,
	RETAINED_PROMPT_BUDGET_KEY,
} from "./session-context";
import type { CompactionEntry, SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { applyShakeImages, SHAKE_DELTA_TYPE, type ShakeDelta, shakePlanDelta } from "./shake-delta";
import { isPersistenceTruncatedString } from "./session-persistence";
import type { SessionProviderBoundary } from "./session-provider-boundary";
import {
	type AuthoritativeServerOccupancy,
	countServerOccupancyTail,
	isAuthoritativeServerAnchor,
} from "./session-stats";
import { resolveSpeculationLeadTokens, SPECULATION_LEAD_MIN_TOKENS } from "./speculation-lead";
import { ASYNC_NOTIFY_MESSAGE_TYPE } from "./transcript/messages";
import experimentalContextNotesReminderPrompt from "../prompts/system/experimental-context-notes-reminder.md" with { type: "text" };
import experimentalContextRolloverPrompt from "../prompts/system/experimental-context-rollover.md" with { type: "text" };
import lengthStopRetryTemplate from "../prompts/system/length-stop-retry.md" with { type: "text" };

import {
	type CompactionSettings,
	cfgCompactionAutoContinue,
	cfgCompactionEnabled,
	cfgCompactionMethodOrder,
	cfgCompactionV2RetainedMessageBudget,
	cfgContextPromotionEnabled,
	cfgSnapcompactShape,
} from "./context-settings";
import { resolveModelCompactionSettings } from "./model-compaction-threshold";
import { cfgProvidersOpenaiCodexDaybreak, cfgRetry, cfgTextVerbosity, configuredCacheRetention } from "./settings";

export type CompactionCheckResult = Readonly<{
	continuationScheduled: boolean;
	automaticContinuationBlocked?: boolean;
	historyRewritten?: boolean;
	/** A `session_before_compact` hook returned `cancel`; nothing was committed. */
	vetoedByHook?: boolean;
}>;

/** Shared no-op result for dispatcher paths that perform no maintenance. */
export const COMPACTION_CHECK_NONE: CompactionCheckResult = {
	continuationScheduled: false,
};
const COMPACTION_CHECK_VETOED: CompactionCheckResult = {
	continuationScheduled: false,
	vetoedByHook: true,
};
const COMPACTION_CHECK_CONTINUATION: CompactionCheckResult = {
	continuationScheduled: true,
};
const COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION: CompactionCheckResult = {
	continuationScheduled: false,
	automaticContinuationBlocked: true,
};

/** Methods that only shorten history in place or quote it; none can summarize what a later cut point frees. */
const TRIM_ONLY_METHODS: ReadonlySet<CompactionMethod> = new Set(["spotlight", "shake", "smolscan"]);

const TRIM_ONLY_DEAD_END_WARNING =
	"Compaction freed too little context to make progress — pausing automatic maintenance until more can be trimmed. " +
	"The configured methods only trim history; add a summarizing method such as `soft` to compaction.methodOrder, " +
	"run /compact, or switch to a larger-context model.";

const FAILED_METHODS_WARNING =
	"Compaction failed repeatedly — pausing automatic maintenance until there is much more to compact or the next " +
	"request would not fit. Check the summarizing model, change compaction.methodOrder, run /compact, or switch to a " +
	"larger-context model.";

const FIXED_CONTEXT_DEAD_END_WARNING =
	"Compaction cannot create headroom — pausing automatic maintenance. " +
	"The system prompt and always-sent tool schemas alone exceed the recovery band; " +
	"reduce fixed context or adjust compaction.modelThresholds.";

/**
 * Consecutive `response.incomplete` (length-stop) recoveries that deliver no
 * text or tool call before recovery gives up. A model that keeps returning an
 * empty or reasoning-only `length` turn (seen with `zai/glm-4.5-flash`, #10594)
 * would otherwise retry forever, persisting a dead assistant turn on every
 * attempt. Mirrors the empty-stop / unexpected-stop retry caps in
 * {@link TurnRecovery}; any delivered turn ({@link assistantTurnDelivered})
 * resets the counter, so legitimate multi-step recoveries are never cut short.
 */
export const INCOMPLETE_RECOVERY_MAX_RETRIES = 3;

const PROVIDER_COMPACT_RECOVERY_MAX_RETRIES = 2;

/** Both callers pass a fresh concatenation. Project each report as standalone output
 * so it gets its own head/tail allowance without changing live developer notices. */
function convertForSnapcompact(messages: AgentMessage[]): Message[] {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "custom") continue;
		if (m.customType !== ASYNC_RESULT_MESSAGE_TYPE && m.customType !== ASYNC_NOTIFY_MESSAGE_TYPE) continue;
		if (m.excludeFromContext || !isCustomMessageContent(m.content)) continue;
		const reports = deliveredReports(m).map((text): Message => ({
			role: "toolResult",
			// Never pair a report with (or overwrite) a real call in the same archive.
			toolCallId: crypto.randomUUID(),
			toolName: m.customType,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: m.timestamp,
		}));
		messages.splice(i, 1, ...reports);
	}
	return convertToLlm(messages);
}

/** Whether a configured preference list contains at least one automatic method. */
function hasConfiguredCompactionMethod(settings: CompactionSettings): boolean {
	return resolveCompactionMethodOrder(settings.methodOrder).length > 0;
}

/** Kept Claude thinking (Anthropic Messages or Bedrock Converse) requires compaction by the same live model. */
function canUseLiveProviderNativeCompaction(
	candidate: Model,
	liveModel: Model,
	settings: EngineCompactionSettings,
): boolean {
	const requiresSameModel = candidate.api === "anthropic-messages" || candidate.api === "bedrock-converse-stream";
	return (
		candidate.provider === liveModel.provider &&
		(!requiresSameModel || (candidate.api === liveModel.api && candidate.id === liveModel.id)) &&
		shouldUseProviderNativeCompaction(candidate, settings)
	);
}

/**
 * Rethrows a recorded provider-native compaction failure once the fallback reaches a candidate that would not retry
 * native compaction on the same provider: summarizing elsewhere must not mask the native error.
 */
function throwIfNativeCompactionFailureBlocks(
	failure: { error: NativeCompactionError; provider: string } | undefined,
	candidate: Model,
	settings: EngineCompactionSettings,
): void {
	if (
		failure &&
		(candidate.provider !== failure.provider || !shouldUseProviderNativeCompaction(candidate, settings))
	) {
		throw failure.error;
	}
}

/**
 * Whether `candidate` is actually selectable for `reason` on `model` — mirrors the
 * per-candidate availability check in {@link SessionMaintenance.runAutoCompaction}'s
 * method-order loop so every caller agrees with what would really be selected.
 *
 * `excludeMedia` skips `snapcompact` regardless of model support: it archives
 * history onto base64-encoded image frames (up to ~3 MB), which is the opposite
 * of what a byte/payload-limit 413 recovery needs — a request already rejected
 * for being too large in bytes should not be retried with an even larger,
 * media-heavy one (#11482).
 */
/**
 * Whether the configured method order contains at least one method that
 * `runAutoCompaction` would actually select for `reason` on `model` — a non-empty
 * `methodOrder` alone (see {@link hasConfiguredCompactionMethod}) is not enough: an
 * unusable-for-this-reason configuration (e.g. `methodOrder: ["handoff"]` for an
 * `"overflow"` reason, or `snapcompact`-only on a text-only model) would otherwise be
 * reported as available and then silently no-op in `runAutoCompaction` (#11482).
 */
function hasUsableCompactionMethod(
	reason: "overflow" | "threshold" | "idle" | "incomplete",
	model: Model | undefined,
	settings: CompactionSettings,
	excludeMedia = false,
	availability?: CompactionAvailabilityContext,
): boolean {
	return resolveCompactionMethodOrder(settings.methodOrder).some(candidate =>
		isCompactionMethodUsable(candidate, reason, model, settings, excludeMedia, availability),
	);
}

/**
 * Concrete media-limit wording in a payload-rejection error (e.g.
 * `request_too_large: too many images`, `image count exceeds the limit of
 * 20`). `ambiguousPayloadRejection` (dual `ContextOverflow` + `PayloadRejected`)
 * only catches text that *also* matches a generic numeric-limit pattern — a
 * digit-free media rejection like the first example sails through as
 * non-ambiguous. That text is still definitive media-budget evidence: token
 * compaction can't raise a provider's image-count limit, and some methods
 * (snapcompact) *add* image frames, making it worse. Such rejections must
 * stay on the terminal payload-dead-end path regardless of compaction
 * availability (#11482).
 *
 * Deliberately narrower than matching bare "images"/"media"/"vision"/"frames"/
 * "pixels" anywhere in the text: a custom provider's error that merely names a
 * vision model (`llava-vision`) or an unrelated `Content-Type` (`media type
 * application/json`) is not evidence the *request* was rejected for a media
 * budget — treating it as such would permanently dead-end an unknown-window
 * session that ordinary compaction could actually recover (#11482). Require
 * the noun to co-occur with a count/limit signal instead — covering the
 * common phrasings: "too many images", "image count"/"image limit", "limit
 * of N images", "maximum (of N) images", "number/count of images",
 * "images exceeds ... maximum", and per-image size/dimension rejections
 * like "image is too large" or "image dimensions exceed 8000 pixels"
 * (#11482).
 */
const PAYLOAD_MEDIA_LIMIT_EVIDENCE_PATTERN =
	/\btoo many (?:images?|frames?|pixels?)\b|\b(?:images?|frames?|pixels?)\s*(?:count|limit)\b|\blimit of \d+\s*(?:images?|frames?|pixels?)\b|\bmaximum(?: of \d+)? (?:images?|frames?|pixels?)\b|\b(?:number|count) of (?:images?|frames?|pixels?)\b|\b(?:images?|frames?|pixels?)\b.{0,20}\bexceeds?\b.{0,20}\bmaximum\b|\b(?:images?|frames?) (?:is |are )?too large\b|\b(?:images?|frames?) dimensions?\b.{0,30}\bexceeds?\b.{0,30}\b(?:pixels?|\d+)\b/i;
function hasExplicitMediaRejectionEvidence(errorMessage: string | undefined): boolean {
	return errorMessage !== undefined && PAYLOAD_MEDIA_LIMIT_EVIDENCE_PATTERN.test(errorMessage);
}

/**
 * Newest usage-anchor entry strictly after `compactionIndex`, or -1 when the
 * branch carries none. Shared by the image, thinking and tool-result shake
 * passes so all three subtract pre-anchor savings on the same basis.
 */
function findUsageAnchorIndex(branchEntries: readonly SessionEntry[], compactionIndex: number): number {
	for (let index = branchEntries.length - 1; index > compactionIndex; index--) {
		const entry = branchEntries[index];
		if (entry?.type !== "message" || !isTranscriptUsageAnchor(entry.message)) continue;
		return index;
	}
	return -1;
}

/** Provider replay state a thinking drop is measured against; read once per shake pass. */
interface ThinkingWire {
	model: Model | undefined;
	/** Whether the active Responses session replays native history items. */
	nativeHistoryReplay: boolean;
	/** Digests of the messages the active Antigravity CLI conversation already holds. */
	agyDigests: ReadonlySet<string> | undefined;
}

/**
 * Usage anchor for a shake pass: the newest anchor index after the latest compaction, and whether a branch index lies
 * in what the anchor's provider-reported prompt carried (before the anchor and, when a remote compaction's
 * replacement history hides the earlier wire, after its cutoff). Only savings there may be subtracted from it.
 */
function branchUsageAnchor(
	branchEntries: readonly SessionEntry[],
	latestCompaction = getLatestCompactionEntry(branchEntries),
): { anchorIndex: number; isAnchored: (index: number) => boolean } {
	const compactionIndex = latestCompaction ? branchEntries.lastIndexOf(latestCompaction) : -1;
	const hasRemoteReplacementHistory = getOpenAiRemoteCompactionPayload(latestCompaction) !== undefined;
	const anchorIndex = findUsageAnchorIndex(branchEntries, compactionIndex);
	return {
		anchorIndex,
		isAnchored: index => index < anchorIndex && (!hasRemoteReplacementHistory || index > compactionIndex),
	};
}

/** A terminal payload rejection may be byte-sized history or irreducible media, not necessarily token overflow. */
function payloadRejectionNotice(storedTokens: number, contextWindow: number): string {
	const remedies =
		"Reduce or remove oversized media from the live request, shrink older history, or raise the provider/proxy body limit.";
	if (contextWindow <= 0) {
		return `The provider rejected the request size or media budget (HTTP 413), and this model has no known context window to compare against — this is NOT necessarily a token-context problem. ${remedies}`;
	}
	const headroom = Math.max(0, Math.floor(contextWindow - storedTokens));
	return `The provider rejected the request size or media budget (HTTP 413), but ~${headroom.toLocaleString("en-US")} tokens of headroom remain locally — this is NOT necessarily a token-context problem. ${remedies}`;
}

/** Dead-end notice when provider-reported usage proves context overflow but no recovery exists (#9235). */
function usageOverflowDeadEndNotice(reportedInputTokens: number, contextWindow: number): string {
	const windowLabel = contextWindow > 0 ? contextWindow.toLocaleString("en-US") : "unknown";
	return (
		`The provider reports ~${reportedInputTokens.toLocaleString("en-US")} input tokens against a ${windowLabel}-token context window — this IS a token-context problem, but automatic compaction is unavailable to shrink it. ` +
		"Enable a compaction method (compaction.enabled with a configured methodOrder), reduce the conversation's token usage, or switch to a larger-context model."
	);
}

/** Creates one provider-scoped compaction lifecycle descriptor. */
export function createCodexCompactionContext(options: {
	trigger: CodexCompactionContext["trigger"];
	reason: CodexCompactionContext["reason"];
	phase: CodexCompactionContext["phase"];
}): CodexCompactionContext {
	return {
		operationId: crypto.randomUUID(),
		trigger: options.trigger,
		reason: options.reason,
		phase: options.phase,
		strategy: "memento",
	};
}

/**
 * Idle gap after which the supersede pass may flush the whole sent region (the
 * provider cache is cold, so re-writing it is free). MUST exceed the maximum
 * Anthropic prompt-cache TTL — "long" retention (the OAuth default) is 1h — or a
 * still-warm prefix is busted by the flush. 90 min leaves margin over the 1h TTL.
 */
const PRUNE_IDLE_FLUSH_MS = 90 * 60_000;

/** How long a cold-resume submission waits for an in-flight Spotlight access probe before deciding without it. */
const SPOTLIGHT_PROBE_WAIT_MS = 2_000;

/** How long after a Spotlight access probe the next may be sent; a settled verdict needs none. */
const SPOTLIGHT_PROBE_RETRY_MS = 60_000;

/** Share of the room under the compaction trigger a snapcompact archive may fill; the rest is left for new turns. */
const SNAPCOMPACT_ARCHIVE_SHARE = 0.5;

/**
 * Sizing target for a snapcompact-compacted context, as a share of the
 * compaction trigger: the archive budget never plans past it, and a render
 * that lands above it is re-rendered with fewer frames.
 */
const SNAPCOMPACT_POST_COMPACTION_TARGET = 0.6;

/** Payload-shaped 413s share text patterns with overflow; trust the payload classification when local
 *  occupancy stays under this ceiling (≥10% headroom) and reported usage stays within the window (#9235). */
const PAYLOAD_REJECTION_OCCUPANCY_CEILING = 0.9;

/** A speculation-produced compaction result, ready to commit at threshold. */
interface ArmedSpeculation {
	result: CompactionResult;
	action: "context-full" | "handoff" | "remote";
	method: CompactionMethod;
	codexCompaction?: CodexCompactionContext;
	/** Last branch entry covered by the speculated summary's source snapshot. */
	snapshotLeafId: string;
	/** Context size when speculation started; drives refresh-on-growth. */
	contextTokensAtStart: number;
}

type CompactionProjectionArgs = {
	summary: string;
	shortSummary?: string;
	tokensBefore: number;
	firstKeptEntryId: string;
	preserveData?: Record<string, unknown>;
	details?: unknown;
	method?: CompactionMethod;
	providerReplayThroughEntryId?: string;
	/** The message the commit appends right after the compaction entry (the eval runtime snapshot), counted as part of the rebuilt context. */
	followingMessage?: CustomMessage;
};

/** One background speculative-compaction run and (once resolved) its armed result. */
interface SpeculationRun {
	method: ArmedSpeculation["method"];
	controller: AbortController;
	promise: Promise<void>;
	contextTokensAtStart: number;
	/** Provider/model identity (`${provider}/${id}`) captured when this run started. */
	modelKey?: string;
	/** Last branch entry covered by this run's preparation snapshot (populated synchronously before first await). */
	snapshotLeafId?: string;
	/** First entry kept verbatim by this run's preparation (populated synchronously before first await). */
	firstKeptEntryId?: string;
	/** Whether this run targets provider-native OpenAI remote compaction (replays post-snapshot entries only). */
	nativeOpenAiRemote?: boolean;
	/** Whether this run targets provider-native Anthropic compaction. */
	nativeAnthropic?: boolean;
	armed?: ArmedSpeculation;
	/**
	 * Bridges a long tool call for the cache warmer: the armed result commits at the next mid-run boundary
	 * whatever the threshold says.
	 */
	bridge: boolean;
	/** A provider billed one of the run's requests, which therefore read the cached prefix. */
	accepted: boolean;
}

const NO_METHODS: ReadonlySet<CompactionMethod> = new Set();

/** Summary output a bridge compaction is priced at (measured remote summaries run ~3–5k tokens). */
const BRIDGE_SUMMARY_TOKENS = 5_000;

/**
 * Index of the newest assistant message whose tool calls have not all been answered by a later tool result,
 * or -1. A bridge compaction runs while that call is pending: summarizing the message would record the call
 * as failed (the provider transform pairs it with a synthetic "No result provided"), and the request would no
 * longer match the prefix the cache holds.
 */
function findPendingToolCall<T>(items: readonly T[], messageOf: (item: T) => AgentMessage | undefined): number {
	const answered = new Set<string>();
	for (let index = items.length - 1; index >= 0; index--) {
		const message = messageOf(items[index]);
		if (message?.role === "toolResult") answered.add(message.toolCallId);
		else if (message?.role === "assistant") {
			return message.content.some(block => block.type === "toolCall" && !answered.has(block.id)) ? index : -1;
		}
	}
	return -1;
}

interface ReadyCompaction {
	/** Apply once, from an idle session or a paused turn boundary. */
	apply(activeMessages?: AgentMessage[]): Promise<boolean>;
	fail(error: unknown): void;
}

/** Locate a snapshot that can still be extended by the live branch's tail. */
function findCompactionSnapshot(branch: readonly SessionEntry[], leafId: string): number {
	const index = branch.findIndex(entry => entry.id === leafId);
	if (index < 0) return -1;
	for (let i = index + 1; i < branch.length; i++) {
		const entry = branch[i];
		if (
			entry.type === "compaction" ||
			entry.type === "reset_boundary" ||
			(entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE)
		)
			return -1;
	}
	return index;
}

/**
 * `preserveData` without the snapcompact archive and the retained-prompt budget
 * sized for it, or `undefined` when nothing else remains.
 */
function stripSnapcompactState(preserveData: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	return withoutRetainedPromptBudget(snapcompact.stripPreservedArchive(preserveData));
}

/** `preserveData` without a saved retained-prompt budget, or `undefined` when nothing else remains. */
function withoutRetainedPromptBudget(
	preserveData: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!preserveData || !(RETAINED_PROMPT_BUDGET_KEY in preserveData)) return preserveData;
	const { [RETAINED_PROMPT_BUDGET_KEY]: _budget, ...rest } = preserveData;
	for (const _key in rest) return rest;
	return undefined;
}

function mergeLlmCompactionPreserveData(
	hookPreserveData: Record<string, unknown> | undefined,
	resultPreserveData: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	const preserveData = { ...hookPreserveData, ...resultPreserveData };
	return stripSnapcompactState(Object.keys(preserveData).length > 0 ? preserveData : undefined);
}

/** Wrap a handoff document as a compaction summary: append the cumulative file-operations tag and derive entry details. */
function handoffSummaryFromDocument(
	document: string,
	preparation: CompactionPreparation,
): { summary: string; details: CompactionDetails } {
	const { readFiles, modifiedFiles } = snapcompact.computeFileLists(preparation.fileOps);
	return {
		summary: snapcompact.upsertFileOperations(document, readFiles, modifiedFiles, preparation.fileOps.read),
		details: { readFiles, modifiedFiles },
	};
}

/** The last pass of a trim-only method order that had to be rescued, or the failed pass of any order that started a pause. */
interface MaintenancePause {
	/** What it was measured for; a change makes a new pass worthwhile. */
	key: string;
	/** What the methods could still remove afterwards ({@link SessionMaintenance.#trimmableTokens}). */
	trimmable: number;
	/** A rescue gets one more chance if its local savings did not show up on the next bill. */
	paused: boolean;
	/** When it ended; a later reply bills what it left. */
	at: number;
	/** The provider billed a request at or below the trigger after this rescue. */
	helped: boolean;
}

/** Threshold pass of a trim-only method order. */
interface TrimOnlyPass {
	last: MaintenancePause | undefined;
	/** An earlier method's request failed: images stay, and only the second such pass in a row starts a pause. */
	methodFailed: boolean;
	/** {@link SessionMaintenance.#overtakenCheck} from the start of the pass. */
	overtaken: () => boolean;
	/** The prompt not stored yet. */
	pendingTokens: number;
	/** What the next request may bill if this method frees nothing. */
	nextRequestTokens: number;
}

/** What a finished pass passes on to schedule the run's next turn. */
export interface CompactionContinuationOptions {
	generation: number;
	autoContinue: boolean;
	terminalTextAnswer: boolean;
	suppressContinuation: boolean;
}

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionMaintenanceHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	extensionRunner: ExtensionRunner | undefined;
	sideStreamFn: StreamFn;
	providerSessionState: Map<string, ProviderSessionState>;
	/** Codex-only request preference from the live session setting. */
	preferWebsockets(model: Model): boolean | undefined;
	model(): Model | undefined;
	thinkingLevel(): ThinkingLevel | undefined;
	isDisposed(): boolean;
	/** Model fallback is disabled (a per-call `model` subagent): no context promotion. */
	modelFallbackDisabled?(): boolean;
	/** The primary model an active retry fallback stands in for; compaction must stay readable by it. */
	retryFallbackPrimary?(): Model | undefined;
	isStreaming(): boolean;
	isSessionTransitioning(): boolean;
	waitForIdle(): Promise<void>;
	promptGeneration(): number;
	sessionId(): string;
	messages(): AgentMessage[];
	baseSystemPrompt(): string[];
	goalModeState(): GoalModeState | undefined;
	planReferencePath(): string;
	nonMessageTokenSource(): NonMessageTokenSource;
	hasExperimentalContextRolloverTools(): boolean;
	takeExperimentalContextRolloverRequest(context: AgentTurnEndContext | undefined): boolean;
	queueExperimentalContextNotesReminder(prompt: string): void;
	memoryBackendSession(): MemoryBackendOperationContext["session"];
	emitSessionEvent(event: AgentSessionEvent, options?: { detachExtensions?: boolean }): Promise<void>;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	scheduleAgentContinue(options: {
		source: string;
		delayMs?: number;
		generation?: number;
		shouldContinue?: () => boolean;
		onSkip?: (
			reason:
				| "aborted"
				| "stale-generation"
				| "session-unavailable"
				| "should-continue-false"
				| "post-restore-unavailable",
		) => void;
		onError?: () => void;
	}): void;
	onSpeculationChange?: () => void;
	scheduleCompactionContinuation(options: CompactionContinuationOptions): boolean;
	persistTurnMessagesForMidRunCompaction(context: AgentTurnEndContext | undefined): Promise<boolean>;
	findLastAssistantMessage(): AssistantMessage | undefined;
	disconnectFromAgent(): void;
	reconnectToAgent(): void;
	drainStrandedQueuedMessages(): void;
	/** The stored context as `model` reads it (the active model when omitted). */
	buildDisplaySessionContext(model?: Model): SessionContext;
	/** Adopt a {@link buildDisplaySessionContext} result as the live history, persisting any snapshot it appended. */
	replaceMessagesFromSessionContext(messages: AgentMessage[]): void;
	/** The eval runtime snapshot to append at a history rewrite boundary for replay; `undefined` when there is none. */
	evalStateContextMessage(): CustomMessage | undefined;
	/** With `withImageDescriptions`, images are replaced by the descriptions {@link prepareImageDescriptions} made. */
	convertToLlmForSideRequest: SessionProviderBoundary["convertToLlmForSideRequest"];
	/** The model to describe images for when `reader` gets history as text; undefined when none is needed. */
	imageDescriptionModel(reader: Model): Model | undefined;
	/** Describe the images of `messages` for `model`, a model that cannot see them. */
	prepareImageDescriptions(messages: AgentMessage[], model: Model, signal?: AbortSignal): Promise<void>;
	/** The provider context a live turn sends for `summarized` + `retained`, cut to the `summarized` range, as `model` reads it. */
	buildLiveProviderContext(
		summarized: AgentMessage[],
		retained: AgentMessage[],
		signal: AbortSignal | undefined,
		model: Model,
	): Promise<Context>;
	obfuscateTextForProvider(text: string | undefined): string | undefined;
	obfuscatePreparationForProvider(preparation: CompactionPreparation): CompactionPreparation;
	/** Gated cache identity: the agent's explicit key, else the Task family key when `model` opts in. */
	getPromptCacheKeyForModel(model: CatalogPolicyInputs | undefined): string | undefined;
	/** Codex cache route an inherited-key fork's live turns use on `model`. */
	forkCacheAffinitySessionId(model: Model): string | undefined;
	conversationTextVerbosity?(model: Model): "low" | "medium" | "high" | undefined;
	/** Reasoning switches the live turns send on `model`; native compaction re-issues the turn with them. */
	conversationReasoningPolicy(model: Model): { forceReasoningOff: boolean; omitDemotedReasoning: boolean };
	closeCodexProviderSessionsForHistoryRewrite(): void;
	resetCodexProviderAfterCompaction(compaction: CodexCompactionContext): void;
	resetPlanReference(): void;
	syncTodoPhasesFromBranch(): void;
	/** `compacted` marks a rewrite that replaced history with a summary. */
	resetAdvisorRuntimes(reason?: string, options?: { compacted?: boolean }): void;
	/** Re-aligns advisors after an in-place prune their own contexts already cover (no re-prime). */
	rebaseAdvisorPrefix(reason: string): void;
	rebaseAfterCompaction(): void;
	shakeAnchorSnapshot(
		assistant: AssistantMessage,
		tokensRemoved: number,
	): NonNullable<AssistantMessage["contextSnapshot"]>;
	getContextBreakdown(options?: {
		contextWindow?: number;
		pendingMessages?: AgentMessage[];
	}): ContextUsageBreakdown | undefined;
	getServerManagedOccupancy(
		model: Pick<Model, "provider" | "id">,
		pendingMessages?: readonly AgentMessage[],
	): AuthoritativeServerOccupancy | undefined;
	getContextUsage(options?: { contextWindow?: number }): ContextUsage | undefined;
	/** Prompt-cache status for the active model (used by the shared cold-resumption idle gate). */
	getPromptCacheStatus(nowMs?: number): PromptCacheStatus | undefined;
	/** Whether Spotlight compaction has policy permission, Stencil auth, and no active denial. */
	isSpotlightCompactionAvailable(): boolean;
	/** Whether Spotlight is known to serve the session's Stencil account; probes it in the background while unknown. */
	offersSpotlightCompaction(): boolean;
	shake(mode: ShakeMode, options?: SessionShakeOptions): Promise<ShakeResult>;
	dropImages(signal?: AbortSignal): Promise<{ removed: number; tokensFreed: number }>;
	generateHandoffDocument(
		customInstructions: string | undefined,
		options: HandoffGenerationOptions,
	): Promise<string | undefined>;
	removeAssistantMessageFromActiveContext(message: AssistantMessage): void;
	dropPersistedAssistantTurn(message: AssistantMessage): Promise<string | undefined>;
	/**
	 * Keep a terminal failure whose turn was dropped from history visible to
	 * post-settle readers (`AgentSession.getLastAssistantMessage`) until the next run.
	 */
	retainTerminalFailure(message: AssistantMessage): void;
	runRecoveryCompactionWithRollback(
		reason: "overflow" | "incomplete",
		message: AssistantMessage,
		options: {
			autoContinue: boolean;
			triggerContextTokens?: number;
			excludeMediaMethods?: boolean;
			suppressContinuation?: boolean;
		},
	): Promise<CompactionCheckResult>;
	parseRetryAfterMsFromError(errorMessage: string): number | undefined;
	setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: { ephemeral?: boolean },
	): Promise<void>;
	abort(options?: {
		goalReason?: "interrupted" | "internal";
		reason?: string;
		preserveCompaction?: boolean;
	}): Promise<void>;
}

/** Options accepted by {@link SessionMaintenance.shake} and {@link AgentSession.shake}. */
export interface SessionShakeOptions {
	config?: ShakeConfig;
	/** Trigger and fallback metadata for an automatic idle shake's transcript marker. */
	idleMarker?: Omit<IdleCompactionMarkerInfo, "tokensFreed" | "tokensAfter">;
	signal?: AbortSignal;
	requireArtifact?: boolean;
	isCurrent?: () => boolean;
	toolResultsOnly?: boolean;
	/** Followup query or focus text used when ranking regions with Spotlight. */
	query?: string;
	/** Rank eligible regions with Spotlight before progressive trimming. */
	useSpotlight?: boolean;
	/**
	 * When true alongside `useSpotlight`, abort without mutating history if
	 * Spotlight cannot rank (missing Stencil auth, 403 waitlisted/forbidden,
	 * policy block, or error) so callers can skip to the next compaction method.
	 */
	requireSpotlight?: boolean;
	/** Optional Spotlight ranker override (used by tests and callers reusing an existing client). */
	spotlightClient?: SpotlightRanker;
}

/** How a model reads a snapcompact archive: whether it may read reasoning and whether it takes images. */
interface ArchiveReader {
	/** Its classifier refuses quoted reasoning ({@link snapcompact.readerIncludesThinking}). */
	excludeThinking: boolean;
	/**
	 * It reads the archive's kept text in place of the frames (except as {@link keepsFrames} says): it takes no image
	 * input, so frames would reach it as placeholders, or its catalog rule says it reads that text better
	 * ({@link snapcompact.readerTakesArchiveText}).
	 */
	withoutFrames: boolean;
	/** It takes image input, so frames reach it as images. */
	readsImages: boolean;
	/** All three flags as one value, for caches and scan bookkeeping. */
	key: `${boolean}:${boolean}:${boolean}`;
}

/** A reader copy's cache key: the reader's flags, plus the frame byte budget for a reader of frames. */
type ReaderSummaryKey = ArchiveReader["key"] | `${ArchiveReader["key"]}|${number}`;

function archiveReader(model: Model): ArchiveReader {
	const excludeThinking = !snapcompact.readerIncludesThinking(model);
	const readsImages = sendsImageInputOnWire(model);
	const withoutFrames = !readsImages || snapcompact.readerTakesArchiveText(model);
	return {
		excludeThinking,
		withoutFrames,
		readsImages,
		key: `${excludeThinking}:${withoutFrames}:${readsImages}`,
	};
}

/**
 * Whether `reader`, a reader of text in place of frames, keeps `archive`'s frames instead. An archive with frames but
 * without kept source text (written before `Archive.text`, or by an extension) reads as its text edges alone, its
 * imaged middle dropped, so a reader that takes images keeps its frames.
 */
function keepsFrames(reader: ArchiveReader, archive: snapcompact.Archive): boolean {
	return reader.withoutFrames && reader.readsImages && archive.text === undefined && archive.frames.length > 0;
}

/**
 * Tokens `chars` of archive text cost: ~4 chars per token, with 15% for denser content
 * (dense JSON, tool-result blobs).
 */
function archiveTextTokens(chars: number): number {
	return Math.ceil((chars * 1.15) / 4);
}

/**
 * Tokens one archive frame of `shape` costs `model`: its image price, or for a reader of text in
 * place of frames, the text a full frame holds, which is what that reader gets instead.
 */
function snapcompactFrameCost(model: Model | undefined, shape: snapcompact.Shape): number {
	return model && archiveReader(model).withoutFrames
		? archiveTextTokens(snapcompact.geometry(shape).capacity)
		: snapcompact.plannedFrameTokens(shape);
}

/**
 * Whether `message` may stand for a snapcompact archive: a snapcompact summary, or one whose
 * compaction recorded no method (legacy and extension-provided entries), which may still carry one.
 */
function mayHoldArchive(message: CompactionSummaryMessage): boolean {
	return message.method === undefined || message.method === "snapcompact";
}

/**
 * Tokens an imaged snapcompact archive in `shape` bills outside its frames: its
 * two text edges (one frame's capacity each, ~4 chars per token with 15% for
 * denser content) and about 2k for the summary template.
 */
function snapcompactTextReserveTokens(shape: snapcompact.Shape): number {
	return archiveTextTokens(2 * snapcompact.geometry(shape).capacity) + 2000;
}

/**
 * An archive's re-render in a reader's frame shape ({@link SessionMaintenance}'s `#renderInShape`): the view,
 * `undrawable` when compaction would draw no frames of its source (no installed font covers it, or the planned
 * frames fail their font fit), or `failed` when the render threw.
 */
type ShapedRender = snapcompact.ArchiveView | "undrawable" | "failed";

/** Owns compaction, pruning, shake, promotion, and automatic context maintenance. */
export class SessionMaintenance {
	#compactionAbortController: AbortController | undefined;
	/** Resolves after an active manual compaction has reconnected the agent subscription. */
	#manualCompactionCleanup: Promise<void> | undefined;
	#readyCompaction: ReadyCompaction | undefined;
	#watchingForIdleCompaction = false;
	/** Resolves after an idle pass finishes rewriting history; holds new prompt setup outside that pass. */
	#idleCompactionCleanup: Promise<void> | undefined;
	/** Dispatches holding an unreleased claim from {@link waitForMaintenanceCleanup}/{@link claimPendingResume}; any one may supersede the interrupted-turn resume. */
	#promptsAwaitingCleanup = 0;
	/** Interrupted-turn resume withheld from a compaction `finally` because a claim was open; consumed by `release(false)`, {@link noteTurnStarted}, or the next manual pass. */
	#deferredResumeGeneration: number | undefined;
	#autoCompactionAbortController: AbortController | undefined;
	/**
	 * Live tool-loop contexts parked after mid-turn maintenance hit a no-progress
	 * dead end. Membership suppresses the repeated rescue + warning while no cut
	 * point exists; {@link maintainContextMidRun} re-arms the entry once a later
	 * tool result makes `prepareCompaction` viable again.
	 */
	readonly #midTurnCompactionDeadEnds = new WeakMap<AgentMessage[], string | null>();
	/**
	 * Carries a mid-turn dead end across the loop's final answer to the next
	 * pre-prompt check. That check must not warn again for the same oversized
	 * persisted turn, but a new agent loop still gets its own live-array guard.
	 */
	#midTurnDeadEndPendingPrePrompt: string | null | undefined = undefined;
	/** Set by {@link #noteMaintenancePause}; {@link #maintenancePauseHolds} decides what it holds back. */
	#maintenancePause: MaintenancePause | undefined;
	/** Failed passes and background runs in a row, with {@link #maintenanceKey} after the last one. */
	#failedPasses: { key: string; count: number } | undefined;
	/** The array of the loop that last ended a turn or sent a request, for {@link fitPausedRequest}. */
	#loop:
		| { messages: AgentMessage[]; endedTurn?: { length: number; context: AgentTurnEndContext | undefined } }
		| undefined;
	/** The messages the last pre-prompt check counted, until their request goes out. */
	#checkedPrompt: ReadonlySet<AgentMessage> | undefined;
	/** Suppress repeated fixed-context notices only within the transcript that received one. */
	#fixedContextDeadEndNotifiedSessionId: string | undefined;
	/** In-flight or armed background speculative compaction, if any. */
	#speculation: SpeculationRun | undefined;
	/**
	 * Methods whose speculative request failed for a reason a retry would hit
	 * again (a native request's exhausted output budget, tool call or refusal, a
	 * `compaction.remoteEndpoint` rejection such as a 404 for a model it does
	 * not serve, an unusable or timed-out handoff document), with the
	 * {@link #speculationKey} of the session and model they failed on. Until a
	 * compaction commits, speculation does not re-send the request and the
	 * threshold pass falls back to the next method instead.
	 */
	#failedSpeculations:
		| {
				key: string;
				methods: Set<CompactionMethod>;
				/** Those that had no key to send a request with. */
				unavailable: Set<CompactionMethod>;
		  }
		| undefined;
	#skipPostTurnMaintenanceAssistantTimestamp: number | undefined;
	/**
	 * Consecutive no-progress `response.incomplete` (length-stop) recoveries in
	 * the current continuation loop. Bounded by {@link INCOMPLETE_RECOVERY_MAX_RETRIES};
	 * reset by any turn that produces actionable output and on every new user
	 * prompt ({@link resetForNewPrompt}).
	 */
	#incompleteRecoveryAttempts = 0;
	/** Consecutive attempts to shrink history after an explicit provider rejection. */
	#providerCompactRecoveryAttempts = 0;
	/** Latest rollover boundary that already received its pre-threshold notebook reminder. */
	#experimentalNotesReminderBoundaryId: string | undefined;
	/** The {@link probeSpotlightAccess} request in flight. */
	#spotlightProbe: Promise<void> | undefined;
	/** When {@link probeSpotlightAccess} may ask again after a probe that left the account's access unknown. */
	#spotlightProbeRetryAt = 0;
	/** Each archive's no-reasoning view, rendered (or failed closed) once per compaction entry. */
	readonly #withoutThinkingViews = new WeakMap<CompactionEntry, Promise<snapcompact.ArchiveView>>();
	/** Each archive's text view for readers of text in place of frames, keyed by reader, model and text budget
	 *  (`null`: the original already reads as text). */
	readonly #withoutFramesViews = new WeakMap<CompactionEntry, Map<string, snapcompact.ArchiveView | null>>();
	/** Each archive's re-renders in image readers' frame shapes, keyed by shape, frame cap and reasoning policy. */
	readonly #shapedRenders = new WeakMap<CompactionEntry, Map<string, Promise<ShapedRender>>>();
	/** The view each image reader ({@link #shapedViewKey}) reads of each archive ({@link #viewInShape}); `null`: the
	 *  frames it already gets. */
	readonly #shapedViews = new WeakMap<CompactionEntry, Map<string, Promise<snapcompact.ArchiveView | null>>>();
	/** Settled re-shaped views by reader ({@link #shapedViewKey}), then by the compaction entry each re-shapes, with
	 *  the summary message local counts read for it ({@link #messagesAsRead}). */
	readonly #settledShapedViews = new Map<
		string,
		WeakMap<CompactionEntry, { view: snapcompact.ArchiveView; message?: CompactionSummaryMessage }>
	>();
	/** The compaction entry behind each archive summary message, once found. */
	readonly #summaryEntries = new WeakMap<CompactionSummaryMessage, CompactionEntry>();
	/** The entry list on which no archive backed each summary message, so lookups on it are not repeated. */
	readonly #archivelessSummaries = new WeakMap<CompactionSummaryMessage, readonly SessionEntry[]>();
	/** Whether each legendless archive summary message may replay reasoning ({@link #mayReplayThinking}). */
	readonly #replaysThinking = new WeakMap<CompactionSummaryMessage, boolean>();
	/** Reader copies whose frames are not the original's: a text view, or frames re-shaped for one reader. */
	readonly #redrawnCopies = new WeakSet<AgentMessage>();
	/** Reader copies of archive summary messages keyed by the original message, then by {@link ArchiveReader.key}
	 *  and, for a reader of frames, its frame byte budget, so repeated swaps keep one identity. */
	readonly #readerSummaries = new WeakMap<
		AgentMessage,
		Map<ReaderSummaryKey, { view: snapcompact.ArchiveView; message: CompactionSummaryMessage }>
	>();
	/** The original summary message behind each reader copy, restored for readers that read the original. */
	readonly #originalSummaries = new WeakMap<AgentMessage, CompactionSummaryMessage>();
	/** How far each live message list was scanned for summaries to swap, and for which kind of reader. */
	readonly #summaryScans = new WeakMap<
		readonly AgentMessage[],
		{ key: string; length: number; first: AgentMessage | undefined }
	>();
	readonly #host: SessionMaintenanceHost;

	get #model(): Model | undefined {
		return this.#host.model();
	}

	/**
	 * Compaction policy in force for the active model (its `compaction.modelThresholds` entry applied).
	 * While a retry fallback stands in for a primary that cannot replay the fallback's provider-native
	 * compaction, the remote method is left out (soft summarization when it was the only one): the
	 * session returns to that primary, which would otherwise stand on an older compaction and re-read
	 * everything after it.
	 */
	get #compactionSettings(): CompactionSettings {
		const settings = resolveModelCompactionSettings(this.#host.settings, this.#model);
		const order = resolveCompactionMethodOrder(settings.methodOrder);
		const model = this.#model;
		if (!model || !order.includes("remote")) return settings;
		const primary = this.#host.retryFallbackPrimary?.();
		if (!primary || canReplayRemoteCompactionFrom(model, primary)) return settings;
		const methodOrder = order.filter(method => method !== "remote");
		return { ...settings, methodOrder: methodOrder.length > 0 ? methodOrder : ["soft"] };
	}

	get #tokenizer() {
		return this.#host.agent.tokenizer;
	}

	/**
	 * First entry the active model reads past the compaction it reads (see `buildSessionContext`), or
	 * undefined when it reads the whole branch. Pruning, shake and smolscan skip entries before it: they
	 * are summarized away, so rewriting them only churns persisted history. A model that cannot replay a
	 * newer native compaction reads the raw history behind it, so that history stays in reach.
	 */
	#readBoundaryId(entries: readonly SessionEntry[]): string | undefined {
		return getReadableCompactionEntry(entries, this.#model)?.firstKeptEntryId;
	}

	/** Frame budget, blob resolution and reading model that rebuild a branch's context as the live session sends it. */
	get #contextBuildOptions(): BuildSessionContextOptions {
		return {
			maxFrameDataBytes: snapcompact.frameDataBytesBudget(this.#model),
			resolveFrameData: data => this.#host.sessionManager.resolveFrameData(data),
			model: this.#model,
			retainedMessageTokenBudget: cfgCompactionV2RetainedMessageBudget.get(this.#host.settings),
		};
	}

	get #goalModeState(): GoalModeState | undefined {
		return this.#host.goalModeState();
	}

	constructor(host: SessionMaintenanceHost) {
		this.#host = host;
	}

	/** Experimental rollover is safe only when the current effective tool surface can recover its state. */
	#usesExperimentalContextManagement(): boolean {
		return (
			this.#compactionSettings.experimentalContextManagement === true &&
			this.#host.hasExperimentalContextRolloverTools()
		);
	}

	/**
	 * The notebook prompt is deliberately single-shot per rollover window. It is
	 * injected by the owner at the next normal aside boundary, never by rewriting
	 * a completed provider turn.
	 */
	#maybeQueueExperimentalNotesReminder(contextTokens: number, contextWindow: number): void {
		if (!this.#usesExperimentalContextManagement()) return;
		const settings = this.#compactionSettings;
		if (!settings.enabled || this.isCompacting) return;
		const thresholdTokens = resolveThresholdTokens(contextWindow, settings);
		if (contextTokens >= thresholdTokens) return;
		if (thresholdTokens - contextTokens > resolveSpeculationLeadTokens(thresholdTokens)) return;
		const branch = this.#host.sessionManager.getBranch();
		const boundaryId =
			branch.findLast(entry => entry.type === "compaction" || entry.type === "reset_boundary")?.id ??
			branch[0]?.id ??
			"empty";
		if (this.#experimentalNotesReminderBoundaryId === boundaryId) return;
		this.#experimentalNotesReminderBoundaryId = boundaryId;
		this.#host.queueExperimentalContextNotesReminder(experimentalContextNotesReminderPrompt);
	}

	/**
	 * Ends both recovery streaks as soon as any turn delivers, including the
	 * mid-run tool-call turns {@link checkCompaction} never sees. Signed
	 * reasoning alone does not count, or a model burning every budget on thinking
	 * retries forever. Neither do failed turns (auto-retry drops them) or
	 * truncated tool calls (the agent loop never runs them).
	 */
	noteAssistantTurn(message: AssistantMessage): void {
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		if (message.stopReason === "length" && message.content.some(block => block.type === "toolCall")) return;
		if (!assistantTurnDelivered(message)) return;
		this.#incompleteRecoveryAttempts = 0;
		this.#providerCompactRecoveryAttempts = 0;
	}

	/** Clears per-prompt recovery counters when a new user prompt starts. */
	resetForNewPrompt(): void {
		this.#incompleteRecoveryAttempts = 0;
		this.#providerCompactRecoveryAttempts = 0;
	}

	/** Whether blocking compaction owns prompt admission. */
	get isCompacting(): boolean {
		return this.#autoCompactionAbortController !== undefined || this.#manualCompactionCleanup !== undefined;
	}

	/** Whether a manual compaction is preparing or waiting to apply without blocking turns. */
	get isBackgroundCompacting(): boolean {
		return this.#compactionAbortController !== undefined && this.#manualCompactionCleanup === undefined;
	}

	/** Background speculative-compaction state, for UI indicators. */
	get speculationState(): "idle" | "running" | "armed" {
		const run = this.#speculation;
		if (!run) return "idle";
		return run.armed ? "armed" : "running";
	}

	/** Completion of the speculative pass; a method filter selects only work still generating. */
	speculationCompletion(method?: ArmedSpeculation["method"]): Promise<void> | undefined {
		const run = this.#speculation;
		return run && (!method || (run.method === method && !run.armed)) ? run.promise : undefined;
	}

	/** Abort and discard any in-flight or armed speculative compaction. */
	cancelSpeculation(): void {
		const run = this.#speculation;
		if (!run) return;
		this.#speculation = undefined;
		run.controller.abort();
		this.#host.onSpeculationChange?.();
	}

	/** Assistant timestamp whose post-turn maintenance must be skipped once. */
	get skipPostTurnMaintenanceAssistantTimestamp(): number | undefined {
		return this.#skipPostTurnMaintenanceAssistantTimestamp;
	}

	set skipPostTurnMaintenanceAssistantTimestamp(timestamp: number | undefined) {
		this.#skipPostTurnMaintenanceAssistantTimestamp = timestamp;
	}

	/**
	 * Emit a compaction lifecycle event. Mid-turn callers detach only extension
	 * fan-out for post-commit events; ordered subscriber delivery still completes
	 * before maintenance returns.
	 */
	#emitLifecycleEvent(event: AgentSessionEvent, detach: boolean): Promise<void> {
		return this.#host.emitSessionEvent(event, detach ? { detachExtensions: true } : undefined);
	}
	/** Bind local presentation to this attempt, including its late cancellation after another pass starts. */
	#autoCompactionEmitter(method: CompactionMethod | undefined, trigger?: IdleCompactionTrigger) {
		const facts = { method, trigger };
		return (
			event: Extract<AgentSessionEvent, { type: "auto_compaction_start" | "auto_compaction_end" }>,
			detach: boolean,
		) => {
			setCompactionPresentation(event, facts);
			return this.#emitLifecycleEvent(event, detach);
		};
	}
	/**
	 * Append plan-read protection to a prune/shake config so the active plan
	 * file survives compaction alongside skill reads (the config defaults
	 * already carry skill protection). The matcher reads the current plan
	 * reference path at match time, so retitled plans are covered.
	 */
	#withPlanProtection<T extends { protectedTools: readonly ProtectedToolMatcher[] }>(config: T): T {
		const planMatcher = createPlanReadMatcher(() => this.#host.planReferencePath());
		return { ...config, protectedTools: [...config.protectedTools, planMatcher] };
	}

	/**
	 * Per-turn stale-result pass: prune older `read` results that a newer read
	 * of the same file has made stale, plus results their tool flagged
	 * contextually useless. Cache-aware (only fires when the suffix after a
	 * candidate is small or the session has been idle long enough that the
	 * provider prompt cache is cold), so it is cheap to run every turn. Gated
	 * on the `compaction.supersedeReads` and `compaction.dropUseless` settings.
	 *
	 * Appends a branch-local `shake-delta-v1` entry instead of mutating shared
	 * ancestor entries in place, so the display transcript and sibling/rewound
	 * branches keep the original tool outputs while this branch's model context,
	 * forks, and resume all replay the same pruned prefix.
	 */
	async #pruneStaleToolResults(): Promise<{ prunedCount: number; tokensSaved: number } | undefined> {
		const { supersedeReads, dropUseless } = this.#compactionSettings;
		if (!supersedeReads && !dropUseless) return undefined;
		const branchEntries = this.#host.sessionManager.getModelBranchView();
		const keepBoundaryId = this.#readBoundaryId(branchEntries);
		const model = this.#host.model();
		const plan = planSupersededToolResults(
			branchEntries,
			this.#tokenizer,
			this.#withPlanProtection({
				supersedeKey: supersedeReads ? readToolSupersedeKey : undefined,
				supersedeComplete: isCompleteReadResult,
				pruneUseless: dropUseless,
				protectedTools: [...DEFAULT_PRUNE_CONFIG.protectedTools],
				// Never re-write summarized-away entries; only flush the whole sent
				// region once the cache is genuinely cold (idle exceeds the 1h TTL).
				keepBoundaryId,
				idleFlushMs: PRUNE_IDLE_FLUSH_MS,
				// Prefix-bound thinking cannot survive rewrites inside a warm provider prefix.
				suffixTokenLimit: model?.thinking?.prefixBinding === true ? 0 : undefined,
				cacheLookbackPositions: model ? resolvePromptCacheLookback(model) : undefined,
				convertToLlm: messages => convertToLlm(messages, model),
			}),
		);
		if (plan.items.length === 0) {
			return undefined;
		}

		const delta: ShakeDelta = {
			at: Date.now(),
			ops: plan.items.map(item => ({
				kind: "prune",
				entryId: item.entryId,
				toolCallId: item.toolCallId,
				notice: item.notice,
			})),
		};
		await this.#host.sessionManager.appendShakeDelta(delta);
		const sessionContext = this.#host.buildDisplaySessionContext();
		this.#host.replaceMessagesFromSessionContext(sessionContext.messages);
		this.#host.rebaseAdvisorPrefix("prune-stale-tool-results");
		this.#host.syncTodoPhasesFromBranch();
		this.#host.closeCodexProviderSessionsForHistoryRewrite();
		return { prunedCount: plan.items.length, tokensSaved: plan.tokensSaved };
	}

	/** Drop images from the active model's history without deleting them from the transcript. */
	async dropImages(signal?: AbortSignal): Promise<{ removed: number; tokensFreed: number }> {
		const result = await this.shake("images", { signal });
		return { removed: result.imagesDropped ?? 0, tokensFreed: result.tokensFreed };
	}

	/** Publish the model-only edits before rebasing the live provider and advisor runtimes. */
	async #commitShake(
		delta: ShakeDelta,
		savings: readonly (readonly [entryIndex: number, tokens: number])[],
		result: ShakeResult,
		opts: SessionShakeOptions,
		assertCurrent: () => void,
	): Promise<ShakeResult> {
		const idle = opts.idleMarker;
		delta.marker = {
			...(idle ?? {
				method: result.usedSpotlight ? "spotlight" : "shake",
				trigger: "shake",
				tokensBefore: Math.round(this.#host.getContextUsage()?.tokens ?? 0),
			}),
			tokensFreed: result.tokensFreed,
			...(idle && idle.tokensBefore > 0 ? { tokensAfter: Math.max(0, idle.tokensBefore - result.tokensFreed) } : {}),
		};
		const manager = this.#host.sessionManager;
		const sessionId = this.#host.sessionId();
		const navigation = manager.branchNavigationRevision;
		const id = await manager.appendShakeDelta(delta, () => {
			assertCurrent();
			// A running turn may have appended its provider usage while the artifact was being saved.
			// Credit the prefix of the anchor that's current at publication, not the one at plan time.
			const branch = manager.getModelBranchView();
			const { anchorIndex, isAnchored } = branchUsageAnchor(branch);
			const anchor = branch[anchorIndex];
			if (anchor?.type !== "message" || anchor.message.role !== "assistant") return;
			let removed = 0;
			for (const [index, tokens] of savings) if (isAnchored(index)) removed += tokens;
			if (removed > 0)
				delta.anchor = {
					entryId: anchor.id,
					tokensRemoved: Math.floor(removed),
					contextSnapshot: this.#host.shakeAnchorSnapshot(anchor.message, removed),
				};
		});
		// Once durable, the edit belongs to its branch even if its caller was cancelled.
		// Never deliver it to a session or fork selected during publication.
		if (
			this.#host.sessionId() !== sessionId ||
			manager.branchNavigationRevision !== navigation ||
			(manager.getLeafId() !== id && !manager.getBranchView().some(entry => entry.id === id))
		) {
			return result;
		}
		if (idle || !this.#autoCompactionAbortController) this.resetMaintenancePause();
		// History was just reduced explicitly or automatically; clear any queued switch/suppression state.
		this.#modelBeforeSwitch = undefined;
		this.#coldCompactionSuppressed = undefined;
		const sessionContext = this.#host.buildDisplaySessionContext();
		this.#host.replaceMessagesFromSessionContext(sessionContext.messages);
		this.#host.resetAdvisorRuntimes(result.mode === "images" ? "drop-images" : "shake");
		this.#host.closeCodexProviderSessionsForHistoryRewrite();
		const message = createCompactionMarker(delta.marker, manager.getEntry(id)!.timestamp);
		await this.#host.emitSessionEvent({ type: "message_start", message }, { detachExtensions: true });
		return result;
	}

	/**
	 * Surgically reduce context by dropping heavy content ("shake").
	 *
	 * - `images` removes image blocks from the projected history.
	 * - `thinking` removes assistant reasoning blocks and their interrupted-thinking
	 *   continuity quotes without replacement text. Content the next request still
	 *   replays natively is left untouched: removing it would save nothing at
	 *   the provider. Kept blocks are reported through {@link ShakeResult.thinkingBlocksKept}.
	 * - `elide` replaces whole tool-call results and large fenced/XML blocks
	 *   with short placeholders that embed a `local://N.log` recovery link, and
	 *   drops older turns' thinking (saved to the same artifact) under the same
	 *   replay rule as `thinking`.
	 *
	 * Appends branch-local edits, rebases the model view, and tears down provider
	 * sessions that cache message identity. Original transcript entries are unchanged.
	 *
	 * No-op (zero counts) when nothing is eligible, and a `thinking` run whose
	 * every turn is replayed and which has no quotes to clear rewrites nothing.
	 */
	async shake(mode: ShakeMode, opts: SessionShakeOptions = {}): Promise<ShakeResult> {
		const manager = this.#host.sessionManager;
		const leaf = manager.getLeafId();
		const revision = manager.bodyRevision;
		const navigation = manager.branchNavigationRevision;
		const model = this.#model;
		const sessionId = this.#host.sessionId();
		const assertCurrent = () => {
			if (
				opts.signal?.aborted ||
				opts.isCurrent?.() === false ||
				this.#model !== model ||
				this.#host.sessionId() !== sessionId ||
				(manager.getLeafId() !== leaf && (!leaf || findCompactionSnapshot(manager.getBranchView(), leaf) < 0)) ||
				manager.bodyRevision !== revision ||
				manager.branchNavigationRevision !== navigation
			) {
				throw new CompactionCancelledError();
			}
		};
		assertCurrent();
		const branchEntries = manager.getModelBranch();
		const savings: [entryIndex: number, tokens: number][] = [];
		if (mode === "images") {
			const delta: ShakeDelta = { ops: [], at: Date.now() };
			const countOptions = { excludeEncryptedReasoning: true } as const;
			let removed = 0;
			let tokensFreed = 0;
			for (const [index, original] of branchEntries.entries()) {
				const { entry, removed: dropped } = applyShakeImages(original);
				if (!dropped) continue;
				if (!isTranscriptEntry(original) || !isTranscriptEntry(entry)) continue;
				const message = original.type === "message" ? original.message : customMessageEntryMessage(original);
				const reduced = entry.type === "message" ? entry.message : customMessageEntryMessage(entry);
				if (!message || !reduced) continue;
				const before = this.#tokenizer.countMessage(message, countOptions);
				const saved = Math.max(0, before - this.#tokenizer.countMessage(reduced, countOptions));
				delta.ops.push({ kind: "images", entryId: original.id });
				removed += dropped;
				tokensFreed += saved;
				savings.push([index, saved]);
			}
			const result = { mode, toolResultsDropped: 0, blocksDropped: 0, imagesDropped: removed, tokensFreed };
			if (removed === 0) return result;
			return this.#commitShake(delta, savings, result, opts, assertCurrent);
		}

		if (mode === "thinking") {
			const delta: ShakeDelta = { ops: [], at: Date.now() };
			let removed = 0;
			let replayedBlocks = 0;
			let notesDropped = 0;
			let tokensFreed = 0;
			const countOptions = { excludeEncryptedReasoning: true } as const;
			const wire = this.#thinkingWire();
			for (const [index, entry] of branchEntries.entries()) {
				let saved: number;
				if (entry.type === "message" && entry.message.role === "assistant") {
					const message = entry.message;
					let dropped = 0;
					for (const block of message.content) {
						if (block.type === "thinking" || block.type === "redactedThinking") dropped++;
					}
					if (dropped === 0) continue;
					const savings = this.#thinkingSavings(message, wire);
					if (savings === undefined) {
						replayedBlocks += dropped;
						continue;
					}
					delta.ops.push({ kind: "thinking", entryId: entry.id });
					saved = savings;
					removed += dropped;
				} else {
					const note =
						entry.type === "custom_message"
							? entry
							: entry.type === "message" && entry.message.role === "custom"
								? entry.message
								: undefined;
					if (note?.customType !== INTERRUPTED_THINKING_MESSAGE_TYPE) continue;
					if (note.content === "" && note.excludeFromContext) continue;
					const projected = "role" in note ? note : customMessageEntryMessage(note);
					const messages = projected ? convertToLlm([projected], wire.model) : [];
					const { agyDigests } = wire;
					if (agyDigests && messages.some(message => agyDigests.has(transcriptDigest([message])))) continue;
					saved = this.#tokenizer.countMessages(messages, countOptions);
					// Keep the ID for forks and compaction cutoffs, and the marker
					// for its aborted assistant; never emit the emptied note itself.
					delta.ops.push({ kind: "suppressNote", entryId: entry.id });
					notesDropped++;
				}
				tokensFreed += saved;
				savings.push([index, saved]);
			}
			const result: ShakeResult = {
				mode,
				toolResultsDropped: 0,
				blocksDropped: 0,
				thinkingBlocksDropped: removed,
				thinkingBlocksKept: replayedBlocks,
				interruptedThinkingNotesDropped: notesDropped,
				tokensFreed,
			};
			if (removed === 0 && notesDropped === 0) return result;
			return this.#commitShake(delta, savings, result, opts, assertCurrent);
		}

		const config = this.#elideConfig(branchEntries, opts.config ?? AGGRESSIVE_SHAKE_CONFIG);

		// Pre-check candidate eligibility before paying for Spotlight ranking or artifact allocation.
		const probePlan = planProgressiveShake(branchEntries, this.#tokenizer, config, {
			toolResultsOnly: opts.toolResultsOnly,
		});
		if (probePlan.items.length === 0) {
			return { mode, toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 };
		}

		let ranking: SpotlightCompactionRankResult | undefined;
		if (opts.useSpotlight) {
			const boundaryIndex =
				config.keepBoundaryId === undefined
					? 0
					: Math.max(
							0,
							branchEntries.findIndex(entry => entry.id === config.keepBoundaryId),
						);
			let candidates = collectAllShakeRegions(branchEntries, this.#tokenizer, config);
			if (opts.toolResultsOnly) candidates = candidates.filter(region => region.kind === "toolResult");
			let ownedClient: SpotlightClient | undefined;
			const client = opts.spotlightClient ?? (ownedClient = this.#spotlightClient());
			try {
				ranking = await rankShakeRegionsWithSpotlight(branchEntries, candidates, {
					client,
					query: opts.query,
					boundaryIndex,
					thinking: cfgSpotlightThinking.get(this.#host.settings),
					signal: opts.signal,
				});
			} finally {
				await ownedClient?.close();
			}
			assertCurrent();
			if (opts.requireSpotlight && !ranking.usedSpotlight) {
				return {
					mode,
					toolResultsDropped: 0,
					blocksDropped: 0,
					tokensFreed: 0,
					usedSpotlight: false,
					spotlightFallbackCause: ranking.fallbackCause,
				};
			}
		}

		let reservedArtifact: { id?: string; path?: string } = {};
		try {
			reservedArtifact = await this.#host.sessionManager.allocateArtifactPath();
		} catch {
			if (opts.requireArtifact) throw new Error("shake could not save a recovery artifact");
		}
		let artifactId = reservedArtifact.id;
		const buildPlan = (id: string | undefined) =>
			planProgressiveShake(branchEntries, this.#tokenizer, config, {
				scores: ranking?.scores,
				artifactId: id,
				toolResultsOnly: opts.toolResultsOnly,
			});

		let plan = buildPlan(artifactId);
		// The reservation is an empty `<id>.log` until written; any exit that leaves it empty removes it.
		let reservationFilled = false;
		try {
			assertCurrent();
			if (plan.items.length === 0) {
				return { mode, toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 };
			}
			if (reservedArtifact.path && reservedArtifact.id) {
				try {
					await writeArtifact(reservedArtifact.path, this.#shakeArtifactText(plan.artifactRegions));
					reservationFilled = true;
				} catch {
					if (opts.requireArtifact) throw new Error("shake could not save a recovery artifact");
					artifactId = undefined;
					plan = buildPlan(artifactId);
				}
			} else {
				artifactId = await this.#saveShakeArtifact(plan.artifactRegions);
				assertCurrent();
				if (opts.requireArtifact && !artifactId) {
					throw new Error("shake could not save a recovery artifact");
				}
				plan = buildPlan(artifactId);
				if (plan.items.length === 0) {
					return { mode, toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 };
				}
			}
		} finally {
			const reservedPath = reservedArtifact.path;
			if (!reservationFilled && reservedPath) {
				await fs.rm(reservedPath, { force: true }).catch((error: unknown) => {
					logger.warn("Failed to remove unused shake artifact reservation", {
						path: reservedPath,
						error: toError(error).message,
					});
				});
			}
		}

		assertCurrent();
		for (const { region, replacementTokens } of plan.items) {
			savings.push([region.entryIndex, Math.max(0, region.tokens - replacementTokens)]);
		}

		const result: ShakeResult = {
			mode,
			toolResultsDropped: plan.toolResultsDropped,
			toolResultsCompacted: plan.toolResultsCompacted,
			blocksDropped: plan.blocksDropped,
			blocksCompacted: plan.blocksCompacted,
			proseDropped: plan.proseDropped,
			proseCompacted: plan.proseCompacted,
			thinkingBlocksDropped: plan.thinkingBlocksDropped,
			tokensFreed: plan.tokensFreed,
			artifactId,
			...(ranking
				? {
						usedSpotlight: ranking.usedSpotlight,
						spotlightMs: ranking.ms,
						spotlightCostUsd: ranking.costUsd,
						spotlightFallbackCause: ranking.fallbackCause,
					}
				: {}),
		};
		return this.#commitShake(shakePlanDelta(plan.items), savings, result, opts, assertCurrent);
	}

	/**
	 * A Spotlight client on the session's Stencil credential and model provider; the caller closes it. Ranks contextual
	 * compaction and backs {@link probeSpotlightAccess}.
	 */
	#spotlightClient(): SpotlightClient {
		return createSpotlightClient(this.#host.settings, {
			sessionProvider: () => this.#model?.provider,
			sessionId: () => this.#host.sessionManager.getSessionId(),
			credential: new StencilCredential(this.#host.modelRegistry.authStorage),
			timeoutMs: 30_000,
		});
	}

	/**
	 * Settles, in the background and at most once at a time, whether Spotlight serves the session's Stencil account
	 * ({@link SpotlightClient.probeAccess}). Called by `/compact` completion and the cold-resume preview while that is
	 * unknown; a probe that could not settle it (unreachable endpoint) is not repeated for
	 * {@link SPOTLIGHT_PROBE_RETRY_MS}.
	 */
	probeSpotlightAccess(): void {
		if (this.#spotlightProbe || Date.now() < this.#spotlightProbeRetryAt) return;
		const client = this.#spotlightClient();
		this.#spotlightProbe = client.probeAccess().finally(() => {
			client.close();
			this.#spotlightProbe = undefined;
			this.#spotlightProbeRetryAt = Date.now() + SPOTLIGHT_PROBE_RETRY_MS;
		});
	}

	/** The {@link probeSpotlightAccess} request in flight, if any; settles once the account's access is known. */
	get spotlightAccessProbe(): Promise<void> | undefined {
		return this.#spotlightProbe;
	}

	#elideConfig(branchEntries: readonly SessionEntry[], config: ShakeConfig): ShakeConfig {
		const wire = this.#thinkingWire();
		return this.#withPlanProtection<ShakeConfig>({
			...config,
			keepBoundaryId: this.#readBoundaryId(branchEntries),
			thinkingSavings: message => this.#thinkingSavings(message, wire),
		});
	}

	/** Provider replay state for {@link #thinkingSavings}, read once per shake pass. */
	#thinkingWire(): ThinkingWire {
		const model = this.#host.model();
		const sessions = this.#host.providerSessionState;
		return {
			model,
			nativeHistoryReplay: openAIResponsesReplaysNativeHistory(model, sessions),
			agyDigests: antigravityCliReplayedDigests(model, sessions, this.#host.sessionId()),
		};
	}

	/**
	 * Context tokens the next request stops carrying once `message` drops its
	 * thinking blocks, or `undefined` when the provider replays the turn natively
	 * (Antigravity CLI history, a native Responses payload), so dropping them would
	 * change nothing it receives. Shared by `/shake thinking` and elide.
	 */
	#thinkingSavings(message: AssistantMessage, wire: ThinkingWire): number | undefined {
		const payload = message.providerPayload;
		if (
			wire.agyDigests?.has(payload?.type === "antigravityCli" ? payload.digest : transcriptDigest([message])) ||
			replaysNativeResponsesHistory(message, wire.model, { nativeHistoryReplay: wire.nativeHistoryReplay })
		) {
			return undefined;
		}
		const countOptions = { excludeEncryptedReasoning: true } as const;
		// Conversion already strips the unsigned run from an interrupted
		// assistant. Only the continuity note can reclaim those tokens.
		const before =
			message.stopReason === "aborted"
				? this.#tokenizer.countMessages(convertToLlm([message], wire.model), countOptions)
				: this.#tokenizer.countMessage(message, countOptions);
		const after = this.#tokenizer.countMessage({ ...message, content: stripThinking(message.content) }, countOptions);
		return Math.max(0, before - after);
	}

	/** Whether Spotlight compaction has policy permission, Stencil auth, and no active denial. */
	#isSpotlightAvailable(): boolean {
		return this.#host.isSpotlightCompactionAvailable();
	}

	#availability(): CompactionAvailabilityContext {
		return { spotlightAvailable: this.#isSpotlightAvailable() };
	}

	/**
	 * Contextually compact the active session branch against `query` using
	 * Spotlight-ranked progressive trimming until estimated context fits under
	 * `targetTokens` (defaulting to `compaction.spotlightTargetTokens`).
	 */
	async compactSpotlight(
		query?: string,
		opts: {
			targetTokens?: number;
			signal?: AbortSignal;
			spotlightClient?: SpotlightRanker;
			requireSpotlight?: boolean;
		} = {},
	): Promise<ShakeResult> {
		const targetTokens =
			opts.targetTokens ?? this.#compactionSettings.spotlightTargetTokens ?? DEFAULT_SPOTLIGHT_COMPACT_TARGET_TOKENS;
		return await this.shake("elide", {
			config: { ...AGGRESSIVE_SHAKE_CONFIG, targetTokens },
			query,
			useSpotlight: true,
			requireSpotlight: opts.requireSpotlight,
			signal: opts.signal,
			spotlightClient: opts.spotlightClient,
		});
	}

	/** One-shot, artifact-backed mechanical reduction for a pre-output Responses body-read timeout. */
	async shakeForRequestBodyReadTimeout(generation: number): Promise<boolean> {
		const settings = this.#compactionSettings;
		if (!settings.enabled || !resolveCompactionMethodOrder(settings.methodOrder).includes("shake")) return false;
		const isCurrent = () => !this.#host.isDisposed() && this.#host.promptGeneration() === generation;
		if (!isCurrent()) return false;
		try {
			const result = await this.shake("elide", {
				config: DEFAULT_SHAKE_CONFIG,
				requireArtifact: true,
				isCurrent,
				toolResultsOnly: true,
			});
			return (
				isCurrent() && result.toolResultsDropped + (result.toolResultsCompacted ?? 0) + result.blocksDropped > 0
			);
		} catch (error) {
			if (!(error instanceof CompactionCancelledError)) {
				this.#host.emitNotice("warning", "Could not safely reduce this request before retrying it.", "compaction");
			}
			return false;
		}
	}

	/** Concatenate original regions into the persisted shake artifact body. */
	#shakeArtifactText(regions: ShakeRegion[]): string {
		const parts: string[] = [];
		for (let i = 0; i < regions.length; i++) {
			const region = regions[i];
			parts.push(`### region ${i + 1} (${region.label}, ~${region.tokens} tok)`, "", region.originalText, "");
		}
		return parts.join("\n");
	}

	/** Persist the shake artifact, using the session manager's in-memory fallback when needed. */
	async #saveShakeArtifact(regions: ShakeRegion[]): Promise<string | undefined> {
		try {
			return await this.#host.sessionManager.saveArtifact(this.#shakeArtifactText(regions));
		} catch {
			return undefined;
		}
	}

	/**
	 * Manually compact context. Foreground modes interrupt the current turn;
	 * background modes prepare against a snapshot and apply at a safe boundary.
	 * @param customInstructions Optional instructions for the compaction summary
	 * @param options Optional callbacks for completion/error handling
	 * @param onCommitted Internal: nested fallback frames report their commit to
	 * the owning frame the moment the entry lands, so a late rejection (a
	 * `session_compact` hook or `onComplete` throwing after the append) still
	 * resumes the interrupted turn exactly as the direct path does.
	 */
	async compact(
		customInstructions?: string,
		options?: CompactOptions,
		methodOffset = 0,
		retryController?: AbortController,
		onCommitted?: () => void,
	): Promise<CompactionResult> {
		const ownsCompactionController = retryController === undefined;
		const compactMode = options?.mode ? findCompactMode(options.mode) : undefined;
		const background = compactMode?.background === true;
		if (
			(this.#compactionAbortController && this.#compactionAbortController !== retryController) ||
			(background && (this.isCompacting || this.#idleCompactionCleanup))
		) {
			throw new Error("Compaction already in progress");
		}
		if (background && (this.#host.isSessionTransitioning() || this.#host.isDisposed())) {
			throw new ManualCompactionNoOpError("Conversation is changing; cannot compact");
		}
		// Modes that produce no LLM summary (snapcompact) have nothing to focus.
		// Reject focus text loudly so programmatic callers don't silently lose

		// instructions (the slash path pre-validates via parseCompactArgs).
		// `internalGuidance` counts the same way — plan-mode approval never
		// combines with a rejects-focus mode, but reject early if a caller ever
		// wires it up so we don't silently drop the directive on the snapcompact
		// fallback (issue #4359).
		if (compactMode?.rejectsFocus && (customInstructions || options?.internalGuidance)) {
			throw new Error(`/compact ${compactMode.name} does not take focus instructions.`);
		}
		const manager = this.#host.sessionManager;
		const snapshot = background
			? {
					entries: manager.getModelBranch(),
					sessionId: manager.getSessionId(),
					generation: this.#host.promptGeneration(),
					messages: this.#host.messages().slice(),
				}
			: undefined;
		let methods: CompactionMethod[] = [];
		let selectedMethodIndex = -1;
		// Next method in `methods` this pass can run if the selected one fails; -1 when none remains.
		let fallbackMethodIndex = -1;
		let compactionCommitted = false;
		const markCommitted = (): void => {
			compactionCommitted = true;
			onCommitted?.();
		};
		let methodAttempted = false;
		// No-op rejections (too small / already compacted) make no history change
		// in this pass, so an interrupted or inherited turn resumes on them like on
		// a commit; a hook cancel or summarizer failure does not resume.
		let rejectedAsNoOp = false;
		// Set when this manual pass aborted a live turn — or inherited a resume an
		// earlier pass withheld for a still-parked prompt (see
		// `waitForManualCompactionCleanup`): the turn is resumed once the summary
		// lands (see the `finally`). Generation is captured after the abort bump so
		// a reset/new-session in between skips the resume as stale. This pass's
		// options gate both (a `suppressContinuation` caller owns whatever turn
		// follows, e.g. plan-mode approve-and-compact); its outcome gates only the
		// turn it interrupted itself — see the `finally`.
		let resumeInterruptedTurn = false;
		let interruptedTurnGeneration = 0;
		let inheritedResume = false;
		// The owning pass reports progress as one `manual_compaction_start`/`_end`
		// pair; nested fallback passes return their result through it.
		let manualCompactionStarted = false;
		let manualCompactionResult: CompactionResult | undefined;
		let manualCompactionError: unknown;
		const finish = (result: CompactionResult): CompactionResult => {
			manualCompactionResult = result;
			return result;
		};
		const compactionAbortController = retryController ?? new AbortController();
		const compactionSignal = options?.signal
			? AbortSignal.any([compactionAbortController.signal, options.signal])
			: compactionAbortController.signal;
		if (compactionSignal.aborted) throw new CompactionCancelledError(undefined, { cause: compactionSignal.reason });
		const manualCompactionCleanup =
			ownsCompactionController && !background ? Promise.withResolvers<void>() : undefined;
		if (ownsCompactionController) {
			this.#compactionAbortController = compactionAbortController;
		}
		if (manualCompactionCleanup) {
			this.#manualCompactionCleanup = manualCompactionCleanup.promise;
			// A resume still withheld from an earlier pass belongs to this pass now:
			// the earlier pass's abort already bumped the generation it captured, so
			// re-decide with this pass's generation instead of stranding the turn.
			inheritedResume = this.#deferredResumeGeneration !== undefined;
			this.#deferredResumeGeneration = undefined;
		}
		// A manual pass supersedes any background speculation; running both would
		// double-bill the summarizer and race the commit.
		this.cancelSpeculation();

		try {
			if (manualCompactionCleanup) {
				// Foreground compaction aborts the live turn, tool loop included. Without a
				// resume the agent sits idle on a half-finished loop (an autoresearch run,
				// a pending tool result) until the user types "continue" by hand.
				// Only a turn the agent actually owns counts: the session-level busy flag
				// is also true while a prompt is still in async setup (before its message
				// reaches the agent). The abort bump drops that prompt, so resuming on
				// its behalf would nudge the model on the previous transcript instead.
				const interruptedActiveTurn = this.#host.agent.state.isStreaming;
				this.#host.disconnectFromAgent();
				await this.#host.abort({ goalReason: "internal", preserveCompaction: true });
				resumeInterruptedTurn =
					(interruptedActiveTurn || inheritedResume) &&
					options?.suppressContinuation !== true &&
					cfgCompactionAutoContinue.get(this.#host.settings) !== false;
				interruptedTurnGeneration = this.#host.promptGeneration();
			}
			if (ownsCompactionController) {
				manualCompactionStarted = true;
				await this.#emitLifecycleEvent(
					{ type: "manual_compaction_start", ...(compactMode ? { mode: compactMode.name } : {}) },
					false,
				);
			}
			const activeModel = this.#model;
			if (!activeModel) {
				throw new Error("No model selected");
			}
			if (
				this.#usesExperimentalContextManagement() &&
				!options?.mode &&
				!customInstructions &&
				!options?.internalGuidance
			) {
				const result = await this.#compactExperimentalContext(activeModel, compactionSignal, markCommitted);
				setCompactionPresentation(result, { method: undefined });
				options?.onComplete?.(result);
				return finish(result);
			}

			const compactionSettings = this.#compactionSettings;
			// A reader that cannot replay the active model's native payload rules out the remote method; its
			// native lanes run before a configured endpoint, so an endpoint does not make it portable.
			const readerModel = options?.readerModel;
			const modeOrder = compactMode?.overrides.methodOrder;
			const order = resolveCompactionMethodOrder(modeOrder ?? compactionSettings.methodOrder).filter(
				method => method !== "remote" || !readerModel || canReplayRemoteCompactionFrom(activeModel, readerModel),
			);
			// A manual pass always compacts: soft summarization runs on any model, so it ends a configured
			// order that omits it. `/compact <mode>` keeps its pinned chain.
			methods = modeOrder || order.includes("soft") ? order : [...order, "soft"];
			// One handoff request instead of a summary of history the reader cannot hold, even outside `methodOrder`.
			const handoffForReader = !compactMode && !!readerModel && this.overrunsNativeCompaction(readerModel);
			if (handoffForReader) methods = ["handoff", ...methods.filter(method => method !== "handoff")];
			const explicitSnapcompact = compactMode?.name === "snapcompact";
			const explicitSpotlight = compactMode?.name === "spotlight";
			if (explicitSpotlight) forgetSpotlightDenial(this.#host.settings, this.#host.modelRegistry.authStorage);
			const spotlightAvailable = this.#isSpotlightAvailable();
			const runsManually = (method: CompactionMethod): boolean => {
				switch (method) {
					case "remote":
						return canUseRemoteCompaction(activeModel, resolveMethodSettings(compactionSettings, method));
					case "snapcompact":
						return (
							explicitSnapcompact ||
							(!customInstructions && !options?.internalGuidance && sendsImageInputOnWire(activeModel))
						);
					case "soft":
						return true;
					case "handoff":
						return compactMode?.name === "handoff" || handoffForReader;
					case "shake":
						return compactMode?.name === "shake";
					case "spotlight":
						return explicitSpotlight || spotlightAvailable;
					case "smolscan":
						// The `smol` role has no default: without one, `/compact` falls through to a soft
						// summary, while `/compact smolscan` still reports the missing role.
						return (
							compactMode?.name === "smolscan" ||
							resolveRoleModelFull(
								this.#host.settings,
								"smol",
								this.#host.modelRegistry.getAvailable(),
								activeModel,
							).model !== undefined
						);
				}
			};
			// Every chain starts runnable (soft, or a mode's pinned method) and nested passes start at a
			// runnable fallback, so selection always finds a method.
			selectedMethodIndex = methods.findIndex((method, index) => index >= methodOffset && runsManually(method));
			fallbackMethodIndex = methods.findIndex(
				(method, index) => index > selectedMethodIndex && runsManually(method),
			);
			const selectedMethod = methods[selectedMethodIndex];
			// `/compact snapcompact` pins the order to snapcompact alone, so its
			// blockers name the `/compact` mode of the next manual method (remote or
			// soft): plain `/compact` can run an experimental rollover instead.
			const snapcompactFailure = (reason: string): Error => {
				if (!explicitSnapcompact) return new Error(reason);
				const fallback =
					resolveCompactionMethodOrder(compactionSettings.methodOrder).find(
						method => method !== "snapcompact" && runsManually(method),
					) ?? "soft";
				return new Error(`${reason}. Run /compact ${fallback} instead.`);
			};

			if (selectedMethod === "spotlight" || selectedMethod === "shake") {
				const pathEntries = snapshot?.entries ?? manager.getModelBranch();
				const beforeTokens = this.#projectCurrentBranchContextTokens();
				const targetTokens = compactionSettings.spotlightTargetTokens ?? DEFAULT_SPOTLIGHT_COMPACT_TARGET_TOKENS;
				const result =
					selectedMethod === "spotlight"
						? await this.compactSpotlight(customInstructions, {
								targetTokens,
								signal: compactionSignal,
								requireSpotlight: true,
							})
						: await this.shake("elide", {
								config: { ...AGGRESSIVE_SHAKE_CONFIG, targetTokens },
								signal: compactionSignal,
							});
				if (selectedMethod === "spotlight" && result.usedSpotlight === false) {
					if (!explicitSpotlight && fallbackMethodIndex !== -1) {
						return finish(
							await this.compact(
								customInstructions,
								options,
								fallbackMethodIndex,
								compactionAbortController,
								markCommitted,
							),
						);
					}
					const cause = result.spotlightFallbackCause ?? "unavailable";
					throw new Error(
						`spotlight compaction requires spotlight.experiment.enabled, Stencil auth, and Spotlight access (${cause}). Run /compact shake instead.`,
					);
				}
				if (countShakenItems(result) === 0 || result.tokensFreed === 0) {
					throw new ManualCompactionNoOpError(
						selectedMethod === "spotlight" ? "Nothing to compact with Spotlight" : "Nothing to shake",
					);
				}
				const compactionResult: CompactionResult = {
					summary: formatShakeSummary(result),
					firstKeptEntryId: this.#readBoundaryId(pathEntries) ?? pathEntries[0]?.id ?? "",
					tokensBefore: beforeTokens,
					details: {
						method: selectedMethod,
						usedSpotlight: result.usedSpotlight,
						tokensFreed: result.tokensFreed,
						artifactId: result.artifactId,
						toolResultsDropped: result.toolResultsDropped,
						toolResultsCompacted: result.toolResultsCompacted ?? 0,
						blocksDropped: result.blocksDropped,
						blocksCompacted: result.blocksCompacted ?? 0,
						proseDropped: result.proseDropped ?? 0,
						proseCompacted: result.proseCompacted ?? 0,
						thinkingBlocksDropped: result.thinkingBlocksDropped ?? 0,
					},
				};
				markCommitted();
				options?.onComplete?.(compactionResult);
				return finish(compactionResult);
			}

			if (selectedMethod === "smolscan") {
				methodAttempted = true;
				const pathEntries = snapshot?.entries ?? manager.getModelBranch();
				const smolResult = await this.#executeSmolscan(
					pathEntries,
					activeModel,
					customInstructions,
					compactionSignal,
				);
				if (compactionSignal.aborted) {
					throw new CompactionCancelledError(undefined, { cause: compactionSignal.reason });
				}
				if (!smolResult) {
					throw new ManualCompactionNoOpError("Nothing to compact with smolscan (fewer than 2 turns)");
				}
				markCommitted();
				await this.#commitCompactionEntry({
					summary: smolResult.summary,
					shortSummary: smolResult.shortSummary,
					firstKeptEntryId: smolResult.firstKeptEntryId,
					tokensBefore: smolResult.tokensBefore,
					details: smolResult.details,
					fromExtension: false,
					preserveData: undefined,
					method: "smolscan",
					codexCompaction: undefined,
					advisorResetReason: "manual_compaction",
				});
				setCompactionPresentation(smolResult, { method: "smolscan" });
				options?.onComplete?.(smolResult);
				return finish(smolResult);
			}

			const effectiveSettings = resolveMethodSettings(compactionSettings, selectedMethod);
			const requireProviderRemote = selectedMethod === "remote" && !effectiveSettings.remoteEndpoint;
			const remoteReader = selectedMethod === "remote" ? options?.readerModel : undefined;
			const compactionCandidates =
				selectedMethod === "handoff"
					? []
					: this.#getCompactionModelCandidates(
							this.#host.modelRegistry.getAvailable(),
							requireProviderRemote || remoteReader
								? candidate =>
										(!requireProviderRemote ||
											canUseLiveProviderNativeCompaction(candidate, activeModel, effectiveSettings)) &&
										(!remoteReader || canReplayRemoteCompactionFrom(candidate, remoteReader))
								: undefined,
						);
			if ((requireProviderRemote || remoteReader) && compactionCandidates.length === 0) {
				// Reached only after an earlier soft pass failed; its warning already named the cause.
				if (fallbackMethodIndex === -1) {
					throw new Error(`remote compaction is unavailable for ${activeModel.id}`);
				}
				this.#host.emitNotice(
					"warning",
					`remote compaction is unavailable for ${activeModel.id}; trying the next preferred method`,
					"compaction",
				);
				// The nested call runs on this controller, so it never owns the resume;
				// it reports its commit back here instead.
				return finish(
					await this.compact(
						customInstructions,
						options,
						fallbackMethodIndex,
						compactionAbortController,
						markCommitted,
					),
				);
			}
			const pathEntries = snapshot?.entries ?? manager.getModelBranch();
			const preparation = prepareCompaction(pathEntries, effectiveSettings, activeModel, this.#tokenizer);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new ManualCompactionNoOpError("Already compacted");
				}
				throw new ManualCompactionNoOpError("Nothing to compact (session too small)");
			}

			let hookCompaction: CompactionResult | undefined;
			let fromExtension = false;
			let preserveData: Record<string, unknown> | undefined;
			let providerReplayThroughEntryId: string | undefined;

			if (this.#host.extensionRunner?.hasHandlers("session_before_compact")) {
				const result = (await this.#host.extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					signal: compactionSignal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					throw new CompactionCancelledError();
				}

				if (result?.compaction) {
					hookCompaction = result.compaction;
					fromExtension = true;
				}
			}

			const compactionPrep = await this.#prepareCompactionFromHooks(preparation, hookCompaction, compactionSignal);
			if (compactionPrep.kind !== "fromHook") methodAttempted = true;

			// Focus instructions require an LLM summary, so the preference resolver
			// only selects snapcompact for an undirected manual compaction.
			const wantsSnapcompact = compactionPrep.kind !== "fromHook" && selectedMethod === "snapcompact";
			const snapcompactReady = wantsSnapcompact;
			const snapcompactShapeSetting = cfgSnapcompactShape.get(this.#host.settings);
			let snapcompactShape: snapcompact.Shape | undefined;
			const snapcompactIncludeThinking = snapcompact.readerIncludesThinking(this.#model);
			if (wantsSnapcompact && !sendsImageInputOnWire(this.#model)) {
				const reason = this.#model.input.includes("image")
					? `${this.#model.id}'s provider strips image input`
					: `${this.#model.id} is text-only`;
				throw snapcompactFailure(`snapcompact needs a vision-capable model (${reason})`);
			} else if (snapcompactReady) {
				// The scanned shape belongs to the model it was resolved for; the preflight's font scan
				// and the yield below both let a model switch land.
				const scannedModel = this.#model;
				const renderScan = await this.#snapcompactPreflight(
					preparation,
					snapcompactIncludeThinking,
					snapcompactShapeSetting,
				);
				snapcompactShape = renderScan.shape;
				if (!renderScan.isSafe) {
					throw snapcompactFailure(
						"snapcompact cannot render this conversation: no installed font covers the whole transcript",
					);
				}
				// The preflight and the render each block the loop for a long history; let it breathe between them.
				await Bun.sleep(0);
				if (this.#model !== scannedModel) {
					throw snapcompactFailure("snapcompact stopped: the active model changed while it was preparing");
				}
			}

			let summary: string;
			let shortSummary: string | undefined;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let details: unknown;
			let codexCompaction: CodexCompactionContext | undefined;

			// Snapcompact runs locally first. The frame cap is sized from the room
			// under the compaction trigger via #computeSnapcompactMaxFrames (and
			// never past the window fit, issue #3247). A local blocker rejects
			// this method, allowing the configured preference order to continue.
			let snapcompactResult: snapcompact.CompactionResult | undefined;
			if (snapcompactReady) {
				const maxFrames = this.#computeSnapcompactMaxFrames(preparation, effectiveSettings, 0);
				if (maxFrames < 1) {
					logger.warn("Snapcompact skipped: kept history alone exceeds the context budget", {
						model: this.#model?.id,
					});
					throw snapcompactFailure("snapcompact cannot run: kept history alone exceeds the context budget");
				} else {
					const shape = snapcompactShape;
					if (!shape) {
						throw new Error("snapcompact shape was not resolved before rendering.");
					}
					snapcompactResult = await this.#renderSnapcompactArchive(
						preparation,
						{
							convertToLlm: convertForSnapcompact,
							model: this.#model,
							shape,
							maxFrames,
							includeThinking: snapcompactIncludeThinking,
						},
						effectiveSettings,
						0,
					);
					if (!snapcompactResult) {
						throw snapcompactFailure("snapcompact produced too much standing image payload for one request");
					}
					const budget = this.#contextTokenBudget(effectiveSettings);
					const projected = this.#projectSnapcompactContextTokens(preparation, snapcompactResult);
					// No-reduction decision runs in the encrypted-reasoning-excluded domain
					// on both sides: opaque replay signatures (thinkingSignature /
					// redactedThinking) have no trustworthy local token price, so counting
					// them in the archived region's baseline while the imaged projection
					// drops them lets an inflating result pass the guard (#10716). The
					// window-fit check below keeps the full `projected`, which charges the
					// replayed reasoning the reader bills.
					const projectedForReduction = this.#projectSnapcompactContextTokens(preparation, snapcompactResult, {
						excludeEncryptedReasoning: true,
					});
					const reductionBaseline = this.#projectPreSnapcompactContextTokens(preparation);
					if (projectedForReduction >= reductionBaseline) {
						logger.warn("Snapcompact projection would not reduce context", {
							model: this.#model?.id,
							projected: projectedForReduction,
							reductionBaseline,
						});
						throw snapcompactFailure("snapcompact would not reduce context");
					}
					if (projected > budget) {
						logger.warn("Snapcompact still overflows the window after frame-budget sizing", {
							model: this.#model?.id,
						});
						throw snapcompactFailure("snapcompact could not bring the context under the limit");
					}
				}
			}

			if (compactionPrep.kind === "fromHook") {
				({
					summary,
					shortSummary,
					firstKeptEntryId,
					tokensBefore,
					details,
					preserveData,
					providerReplayThroughEntryId,
				} = compactionPrep);
			} else if (snapcompactResult) {
				({ summary, shortSummary, firstKeptEntryId, tokensBefore, details } = snapcompactResult);
				preserveData = { ...compactionPrep.preserveData, ...snapcompactResult.preserveData };
			} else if (selectedMethod === "handoff") {
				if (
					snapshot &&
					(snapshot.generation !== this.#host.promptGeneration() || this.#host.isSessionTransitioning())
				) {
					throw new CompactionCancelledError(undefined, { cause: compactionSignal.reason });
				}
				const document = await this.#host.generateHandoffDocument(options?.internalGuidance ?? customInstructions, {
					model: activeModel,
					messages: snapshot?.messages,
					signal: compactionSignal,
				});
				if (document === undefined) throw new Error("Handoff generation returned no document");
				({ summary, details } = handoffSummaryFromDocument(document, preparation));
				shortSummary = undefined;
				firstKeptEntryId = preparation.firstKeptEntryId;
				tokensBefore = preparation.tokensBefore;
			} else {
				codexCompaction = createCodexCompactionContext({
					trigger: "manual",
					reason: "user_requested",
					phase: "standalone_turn",
				});
				// Generate compaction result. Only convert known abort-shaped
				// rejections (AbortError raised while the abort signal is set,
				// or an already-typed sentinel) into `CompactionCancelledError`
				// so downstream callers can discriminate cancel from generic
				// failure via `instanceof` without inspecting message strings.
				// Real compaction bugs (network, server, parsing, etc.) keep
				// their original shape — they must not be silently relabeled
				// as cancellations even if the signal happens to be aborted
				// for an unrelated reason. Assignments live inside the try
				// block because every catch path throws — the post-try reads
				// of the result-derived locals are reachable only on success.
				try {
					const result = await this.#compactWithFallbackModel(
						selectedMethod,
						preparation,
						options?.internalGuidance ?? customInstructions,
						compactionSignal,
						{
							promptOverride: this.#host.obfuscateTextForProvider(compactionPrep.hookPrompt),
							extraContext: compactionPrep.hookContext,
							loadExtraContext: compactionPrep.loadMemoryContext,
							// The prompt the live turn actually sent — a per-turn
							// `before_agent_start` override included — so a provider-native
							// compaction shares the live request's cached prefix.
							remoteSystemPrompt: this.#host.agent.state.systemPrompt,
							codexCompaction,
						},
						compactionCandidates,
					);
					summary = result.summary;
					shortSummary = result.shortSummary;
					firstKeptEntryId = result.firstKeptEntryId;
					tokensBefore = result.tokensBefore;
					details = result.details;
					preserveData = mergeLlmCompactionPreserveData(compactionPrep.preserveData, result.preserveData);
					providerReplayThroughEntryId = result.providerReplayThroughEntryId;
				} catch (err) {
					if (err instanceof CompactionCancelledError) {
						if (!compactionSignal.aborted || err.cause !== undefined) throw err;
						throw new CompactionCancelledError(err.message, { cause: compactionSignal.reason });
					}
					if (compactionSignal.aborted && err instanceof Error && err.name === "AbortError") {
						throw new CompactionCancelledError(undefined, { cause: compactionSignal.reason });
					}
					throw err;
				}
			}

			const commit = async (activeMessages?: AgentMessage[]): Promise<void> => {
				if (compactionSignal.aborted) {
					throw new CompactionCancelledError(undefined, { cause: compactionSignal.reason });
				}
				if (snapshot) {
					const branch = manager.getBranchView();
					const leaf = snapshot.entries.at(-1);
					const last = leaf ? findCompactionSnapshot(branch, leaf.id) : -1;
					const firstKept = branch.findIndex(entry => entry.id === firstKeptEntryId);
					if (
						this.#host.isDisposed() ||
						this.#host.isSessionTransitioning() ||
						this.isCompacting ||
						snapshot.sessionId !== manager.getSessionId() ||
						snapshot.generation !== this.#host.promptGeneration() ||
						firstKept < 0 ||
						firstKept > last
					) {
						throw new Error("Conversation changed while compacting; discarded the summary");
					}
				}
				markCommitted();
				await this.#commitCompactionEntry({
					summary,
					shortSummary,
					firstKeptEntryId,
					tokensBefore,
					details,
					fromExtension,
					preserveData,
					method: fromExtension ? undefined : selectedMethod,
					codexCompaction,
					providerReplayThroughEntryId,
					advisorResetReason: "compact",
					detachExtensionEmit: activeMessages !== undefined,
				});
				if (activeMessages) this.#replaceActiveMessages(activeMessages);
			};
			if (background) await this.#waitForCompactionBoundary(commit, compactionSignal);
			else await commit();

			const compactionResult: CompactionResult = {
				summary,
				shortSummary,
				firstKeptEntryId,
				tokensBefore,
				details,
				preserveData: stripSnapcompactState(preserveData),
				...(providerReplayThroughEntryId ? { providerReplayThroughEntryId } : {}),
			};
			setCompactionPresentation(compactionResult, { method: fromExtension ? undefined : selectedMethod });
			options?.onComplete?.(compactionResult);
			return finish(compactionResult);
		} catch (error) {
			manualCompactionError = error;
			const err = toError(error);
			if (error instanceof ManualCompactionNoOpError) rejectedAsNoOp = true;
			if (
				methodAttempted &&
				!compactionCommitted &&
				!compactionSignal.aborted &&
				!(error instanceof CompactionCancelledError) &&
				!(error instanceof ManualCompactionNoOpError) &&
				fallbackMethodIndex !== -1
			) {
				this.#host.emitNotice(
					"warning",
					`${methods[selectedMethodIndex]} compaction failed (${err.message}); trying the next preferred method`,
					"compaction",
				);
				try {
					return finish(
						await this.compact(
							customInstructions,
							options,
							fallbackMethodIndex,
							compactionAbortController,
							markCommitted,
						),
					);
				} catch (fallbackError) {
					// The end event reports the last method's failure, not the first.
					manualCompactionError = fallbackError;
					rejectedAsNoOp = fallbackError instanceof ManualCompactionNoOpError;
					throw fallbackError;
				}
			}
			options?.onError?.(err);
			throw error;
		} finally {
			if (ownsCompactionController) {
				if (manualCompactionStarted) {
					await this.#emitManualCompactionEnd(
						manualCompactionResult,
						manualCompactionError,
						compactionSignal.aborted,
					);
				}
				if (this.#compactionAbortController === compactionAbortController) {
					this.#compactionAbortController = undefined;
				}
			}
			if (manualCompactionCleanup) {
				this.#host.reconnectToAgent();
				// `isCompacting` reads this barrier; drop it before the drain below or the
				// scheduled continue sees a compaction still in progress and skips.
				this.#manualCompactionCleanup = undefined;
				// Compaction disconnected before `await abort()`, so abort's finally drain
				// (and any steer/follow-up that arrived mid-compaction — async IRC, a
				// tool-command mount notice, an SDK/RPC steer) was suppressed while disconnected
				// (issue #5800). Unlike `/new`/switchSession, compaction preserves the agent
				// queues, so nothing else resumes them: re-drain now that the listener is back
				// and `isCompacting` is false, or the queued turn hangs until the next prompt.
				this.#host.drainStrandedQueuedMessages();
				manualCompactionCleanup.resolve();
				// An inherited resume was earned by the pass that committed it; this
				// pass's own outcome (hook cancel, summarizer failure) only decides the
				// turn it interrupted itself, so the inherited one stays owed.
				if ((compactionCommitted || rejectedAsNoOp || inheritedResume) && resumeInterruptedTurn) {
					if (this.#promptsAwaitingCleanup > 0) {
						// A prompt parked on the barrier just resolved is the user's next
						// intent and takes the session instead (its continuation is a
						// microtask away). It reports back via `release`: a turn drops the
						// resume, a locally handled command hands it back.
						this.#deferredResumeGeneration = interruptedTurnGeneration;
					} else {
						this.#scheduleInterruptedTurnResume(interruptedTurnGeneration);
					}
				}
			}
		}
	}

	/** Close the `manual_compaction_start` a manual pass emitted, with its outcome. */
	#emitManualCompactionEnd(
		result: CompactionResult | undefined,
		error: unknown,
		signalAborted: boolean,
	): Promise<void> {
		if (result) return this.#emitLifecycleEvent({ type: "manual_compaction_end", result, aborted: false }, false);
		const errorMessage =
			error instanceof Error ? error.message : error === undefined ? "Compaction failed" : String(error);
		if (error instanceof ManualCompactionNoOpError) {
			return this.#emitLifecycleEvent(
				{ type: "manual_compaction_end", aborted: false, skipped: true, errorMessage },
				false,
			);
		}
		const aborted = signalAborted || error instanceof CompactionCancelledError;
		return this.#emitLifecycleEvent({ type: "manual_compaction_end", aborted, errorMessage }, false);
	}

	/**
	 * Whether the branch changed since `sourceLeafId` in a way that invalidates
	 * the prepared compaction: the source leaf left the branch entirely, or an
	 * entry carrying model-facing content (transcript message, branch summary,
	 * another compaction, a reset boundary) was appended after it.
	 *
	 * Pure journal appends — goal usage bookkeeping (`mode_change`), notes,
	 * tier/thinking changes — legitimately race the compaction window:
	 * agent-core dispatches event handlers fire-and-forget, so a
	 * `tool_execution_end` handler may still be appending while the rollover
	 * awaits its hooks (#20063). Aborting the rollover on them silently
	 * dropped explicit `new_context` requests with no trace; they are not
	 * history rewrites, so the prepared boundary stays valid against the
	 * new leaf.
	 */
	#branchRewrittenSince(sourceLeafId: string | undefined): boolean {
		const branch = this.#host.sessionManager.getBranch();
		const start = sourceLeafId ? branch.findIndex(entry => entry.id === sourceLeafId) + 1 : branch.length;
		if (sourceLeafId && start === 0) return true;
		return branch
			.slice(start)
			.some(
				entry =>
					isTranscriptEntry(entry) ||
					(entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE) ||
					entry.type === "branch_summary" ||
					entry.type === "compaction" ||
					entry.type === "reset_boundary",
			);
	}

	/**
	 * Commit a notebook-backed boundary without generating, imaging, or otherwise
	 * rewriting the canonical transcript. Explicit compact modes and focused
	 * manual compactions deliberately bypass this path.
	 */
	async #compactExperimentalContext(
		model: Model,
		signal: AbortSignal,
		onCommitted: () => void,
	): Promise<CompactionResult> {
		const entries = this.#host.sessionManager.getModelBranch();
		const settings = this.#compactionSettings;
		const preparation = prepareCompaction(entries, settings, model, this.#tokenizer);
		if (!preparation)
			throw new ManualCompactionNoOpError("Nothing to compact (session too small or already rolled over)");

		const sourceLeafId = entries.at(-1)?.id;
		const sourceSessionId = this.#host.sessionId();
		const sourceModel = `${model.provider}/${model.id}`;
		// The hook and preparation awaits may outlive the request: abort, leaving experimental
		// context management, a session switch, a branch rewrite or a model change cancel it.
		const throwIfSuperseded = (): void => {
			if (
				signal.aborted ||
				!this.#usesExperimentalContextManagement() ||
				this.#host.sessionId() !== sourceSessionId ||
				this.#branchRewrittenSince(sourceLeafId) ||
				(this.#model && `${this.#model.provider}/${this.#model.id}` !== sourceModel)
			) {
				throw new CompactionCancelledError(undefined, { cause: signal.reason });
			}
		};
		let hookCompaction: CompactionResult | undefined;
		let fromExtension = false;
		if (this.#host.extensionRunner?.hasHandlers("session_before_compact")) {
			const hookResult = (await this.#host.extensionRunner.emit({
				type: "session_before_compact",
				preparation,
				branchEntries: entries,
				customInstructions: undefined,
				signal: signal,
			})) as SessionBeforeCompactResult | undefined;
			if (hookResult?.cancel) throw new CompactionCancelledError();
			if (hookResult?.compaction) {
				hookCompaction = hookResult.compaction;
				fromExtension = true;
			}
		}
		throwIfSuperseded();
		const prepared = await this.#prepareCompactionFromHooks(preparation, hookCompaction, signal);
		throwIfSuperseded();
		const result =
			prepared.kind === "fromHook"
				? {
						summary: prepared.summary,
						shortSummary: prepared.shortSummary,
						firstKeptEntryId: prepared.firstKeptEntryId,
						tokensBefore: prepared.tokensBefore,
						details: {
							kind: "experimental-context-rollover",
							version: 1,
							hookDetails: prepared.details,
						},
						preserveData: prepared.preserveData,
						providerReplayThroughEntryId: prepared.providerReplayThroughEntryId,
					}
				: {
						summary: experimentalContextRolloverPrompt,
						shortSummary: undefined,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: { kind: "experimental-context-rollover", version: 1 },
						preserveData: prepared.preserveData,
					};
		// Report before `#commitCompactionEntry`, as the direct path does: it appends
		// the entry and then awaits post-append bookkeeping and the `session_compact`
		// hook, and a rejection there must still count as committed for the
		// interrupted-turn resume.
		onCommitted();
		await this.#commitCompactionEntry({
			...result,
			fromExtension,
			method: undefined,
			codexCompaction: undefined,
			advisorResetReason: "experimental-context-rollover",
		});
		this.#experimentalNotesReminderBoundaryId = undefined;
		return {
			...result,
			preserveData: stripSnapcompactState(result.preserveData),
		};
	}
	/**
	 * Automatic notebook rollover. This deliberately avoids the ordinary
	 * method-order pipeline: snapcompact, shake, provider-native replacement,
	 * and LLM summaries all rewrite the active representation of raw history.
	 */
	async #runExperimentalContextRollover(
		reason: "overflow" | "threshold" | "idle" | "incomplete",
		willRetry: boolean,
		options: {
			autoContinue?: boolean;
			suppressContinuation?: boolean;
			terminalTextAnswer?: boolean;
			triggerContextTokens?: number;
			explicitNewContextRequest?: boolean;
			detachPostCommit?: boolean;
			idleTrigger?: IdleCompactionTrigger;
		},
	): Promise<CompactionCheckResult> {
		const model = this.#model;
		if (!model || this.isCompacting) return COMPACTION_CHECK_NONE;
		const settings = this.#compactionSettings;
		const branch = this.#host.sessionManager.getModelBranch();
		const preparation = prepareCompaction(branch, settings, model, this.#tokenizer);
		if (!preparation) return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
		const sourceLeafId = branch.at(-1)?.id;
		const sourceSessionId = this.#host.sessionId();
		const sourceModel = `${model.provider}/${model.id}`;

		this.cancelSpeculation();
		this.#autoCompactionAbortController?.abort();
		const controller = new AbortController();
		this.#autoCompactionAbortController = controller;
		const generation = this.#host.promptGeneration();
		const suppressContinuation = options.suppressContinuation === true;
		const shouldAutoContinue =
			!suppressContinuation && options.autoContinue !== false && settings.autoContinue !== false;
		const terminalTextAnswer =
			options.terminalTextAnswer ?? isTerminalTextAssistantAnswer(this.#host.findLastAssistantMessage());
		const detachPostCommit = options.detachPostCommit === true;
		const emitAuto = this.#autoCompactionEmitter(undefined, options.idleTrigger);
		try {
			await emitAuto({ type: "auto_compaction_start", reason, action: "context-full" }, false);
			if (controller.signal.aborted) {
				await emitAuto(
					{
						type: "auto_compaction_end",
						action: "context-full",
						result: undefined,
						aborted: true,
						willRetry: false,
					},
					detachPostCommit,
				);
				return COMPACTION_CHECK_NONE;
			}

			let hookCompaction: CompactionResult | undefined;
			let fromExtension = false;
			if (this.#host.extensionRunner?.hasHandlers("session_before_compact")) {
				const hookResult = (await this.#host.extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: this.#host.sessionManager.getModelBranch(),
					customInstructions: undefined,
					signal: controller.signal,
				})) as SessionBeforeCompactResult | undefined;
				if (hookResult?.cancel) {
					await emitAuto(
						{
							type: "auto_compaction_end",
							action: "context-full",
							result: undefined,
							aborted: true,
							willRetry: false,
						},
						detachPostCommit,
					);
					return COMPACTION_CHECK_NONE;
				}
				if (hookResult?.compaction) {
					hookCompaction = hookResult.compaction;
					fromExtension = true;
				}
			}
			if (controller.signal.aborted || !this.#usesExperimentalContextManagement()) {
				await emitAuto(
					{
						type: "auto_compaction_end",
						action: "context-full",
						result: undefined,
						aborted: controller.signal.aborted,
						willRetry: false,
						skipped: !controller.signal.aborted,
					},
					detachPostCommit,
				);
				return COMPACTION_CHECK_NONE;
			}

			const prepared = await this.#prepareCompactionFromHooks(preparation, hookCompaction, controller.signal);
			const branchRewritten = this.#branchRewrittenSince(sourceLeafId);
			if (
				controller.signal.aborted ||
				!this.#usesExperimentalContextManagement() ||
				this.#host.sessionId() !== sourceSessionId ||
				branchRewritten ||
				(this.#model && `${this.#model.provider}/${this.#model.id}` !== sourceModel)
			) {
				await emitAuto(
					{
						type: "auto_compaction_end",
						action: "context-full",
						result: undefined,
						aborted: controller.signal.aborted,
						willRetry: false,
						skipped: !controller.signal.aborted,
					},
					detachPostCommit,
				);
				// An explicit `new_context` request dropped by a history rewrite
				// must not look like it succeeded: the tool already answered
				// "New context window requested." (#20063).
				if (
					!controller.signal.aborted &&
					this.#usesExperimentalContextManagement() &&
					this.#host.sessionId() === sourceSessionId &&
					branchRewritten &&
					options.explicitNewContextRequest === true
				) {
					this.#host.emitNotice(
						"warning",
						"The requested context rollover was skipped because the session branch changed while it was prepared; run /compact or ask again for a fresh window.",
						"compaction",
					);
				}
				return COMPACTION_CHECK_NONE;
			}
			const result =
				prepared.kind === "fromHook"
					? {
							summary: prepared.summary,
							shortSummary: prepared.shortSummary,
							firstKeptEntryId: prepared.firstKeptEntryId,
							tokensBefore: options.triggerContextTokens ?? prepared.tokensBefore,
							details: {
								kind: "experimental-context-rollover",
								version: 1,
								hookDetails: prepared.details,
							},
							preserveData: prepared.preserveData,
							providerReplayThroughEntryId: prepared.providerReplayThroughEntryId,
						}
					: {
							summary: experimentalContextRolloverPrompt,
							shortSummary: undefined,
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: options.triggerContextTokens ?? preparation.tokensBefore,
							details: { kind: "experimental-context-rollover", version: 1 },
							preserveData: prepared.preserveData,
						};
			await this.#commitCompactionEntry({
				...result,
				fromExtension,
				method: undefined,
				codexCompaction: undefined,
				advisorResetReason: "experimental-context-rollover",
				detachExtensionEmit: detachPostCommit,
			});
			this.#experimentalNotesReminderBoundaryId = undefined;

			const compactionResult: CompactionResult = {
				...result,
				preserveData: stripSnapcompactState(result.preserveData),
			};
			const safeToContinue = willRetry
				? this.#compactionCreatedRetryFit()
				: reason === "idle" || this.#compactionCreatedHeadroom();
			await emitAuto(
				{
					type: "auto_compaction_end",
					action: "context-full",
					result: compactionResult,
					aborted: false,
					willRetry,
				},
				detachPostCommit,
			);
			if (!safeToContinue) {
				const warning = this.#compactionDeadEndWarning("clear large tool output");
				const entry = this.#host.sessionManager.getLatestCompaction();
				if (entry) {
					entry.warning = warning;
					await this.#host.sessionManager.rewriteEntries();
				}
				this.#host.emitNotice("warning", warning, "compaction");
				return { ...COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION, historyRewritten: true };
			}
			if (willRetry) {
				this.#host.scheduleAgentContinue({
					source: "experimental-context-rollover-retry",
					delayMs: 100,
					generation,
				});
				return { continuationScheduled: true, historyRewritten: true };
			}
			return {
				continuationScheduled: this.#host.scheduleCompactionContinuation({
					generation,
					autoContinue: shouldAutoContinue,
					terminalTextAnswer,
					suppressContinuation,
				}),
				historyRewritten: true,
			};
		} catch (error) {
			await emitAuto(
				{
					type: "auto_compaction_end",
					action: "context-full",
					result: undefined,
					aborted: controller.signal.aborted,
					willRetry: false,
					errorMessage: error instanceof Error ? error.message : String(error),
				},
				detachPostCommit,
			);
			throw error;
		} finally {
			if (this.#autoCompactionAbortController === controller) {
				this.#autoCompactionAbortController = undefined;
			}
		}
	}

	/**
	 * Ask the active memory backend for context when a compaction summary
	 * consumes it. Native OpenAI compaction uses the live prompt instead.
	 *
	 * Failures are swallowed: a memory backend going sideways MUST NOT block
	 * compaction (which is itself the recovery path for context overflow).
	 */
	async #collectMemoryBackendContext(
		preparation: {
			messagesToSummarize: AgentMessage[];
			turnPrefixMessages: AgentMessage[];
		},
		signal: AbortSignal,
	): Promise<string | undefined> {
		const backend = await resolveMemoryBackend(this.#host.settings);
		if (!backend.preCompactionContext) return undefined;
		const messages = preparation.messagesToSummarize.concat(preparation.turnPrefixMessages);
		try {
			return await backend.preCompactionContext(
				messages,
				this.#host.settings,
				this.#host.memoryBackendSession(),
				signal,
			);
		} catch (err) {
			logger.debug("Memory backend preCompactionContext failed", {
				backend: backend.id,
				error: String(err),
			});
			return undefined;
		}
	}

	/**
	 * Cancel in-progress context maintenance and return the active manual pass's
	 * cleanup barrier. The barrier resolves only after its agent subscription reconnects.
	 */
	abortCompaction(reason?: unknown): Promise<void> | undefined {
		this.#compactionAbortController?.abort(reason);
		this.#autoCompactionAbortController?.abort(reason);
		this.cancelSpeculation();
		return this.#manualCompactionCleanup;
	}

	/**
	 * Same continuation the context-full path uses: a queued steer/follow-up
	 * (drained in compact()'s `finally`) drives the resume, otherwise the
	 * auto-continue nudge does. `terminalTextAnswer` is false by construction —
	 * the turn was cut mid-run, so there is no finished answer to preserve.
	 */
	#scheduleInterruptedTurnResume(generation: number): void {
		this.#host.scheduleCompactionContinuation({
			generation,
			autoContinue: true,
			terminalTextAnswer: false,
			suppressContinuation: false,
		});
	}

	/**
	 * Park prompt setup until blocking compaction finishes rewriting history.
	 * A prompt parked by a manual pass supersedes its
	 * interrupted-turn resume; local commands and failed dispatches release that
	 * claim so the interrupted turn is not stranded.
	 *
	 * Returns `undefined` when neither maintenance pass nor a resume decision is
	 * open. Otherwise the caller MUST invoke the returned `release` after dispatch.
	 */
	async waitForMaintenanceCleanup(): Promise<((startedTurn: boolean) => void) | undefined> {
		while (this.#idleCompactionCleanup) await this.#idleCompactionCleanup;
		const cleanup = this.#manualCompactionCleanup;
		// No compaction to wait for, but an earlier parked prompt is still settling:
		// this prompt competes for the same session, so it takes part in the
		// resume decision (a turn it starts must not be followed by the stale nudge).
		if (!cleanup) return this.claimPendingResume();
		const release = this.#claimResume();
		await cleanup;
		return release;
	}

	/**
	 * The active idle or manual compaction's history-replacement barrier, if any.
	 * Idle turn starters wait for it before reading the agent's messages; the
	 * common path adds no await. Manual compaction resolves it after reconnecting
	 * the persistence subscription.
	 */
	waitForContextReplacement(): Promise<void> | undefined {
		return this.#manualCompactionCleanup ?? this.#idleCompactionCleanup;
	}

	/**
	 * Register a dispatch that may start a turn while an interrupted-turn resume
	 * decision is open (a prompt parked by {@link waitForMaintenanceCleanup}
	 * has not released yet). `undefined` when no decision is open.
	 *
	 * The caller MUST invoke the returned `release` once the dispatch settles.
	 * `startedTurn: true` (dispatched or queued) drops the deferred resume for
	 * good; `false` (an extension/custom command handled locally, a pre-dispatch
	 * throw) hands it back so the interrupted work is not stranded, once no other
	 * participant can still claim the session.
	 */
	claimPendingResume(): ((startedTurn: boolean) => void) | undefined {
		return this.#promptsAwaitingCleanup > 0 ? this.#claimResume() : undefined;
	}

	#claimResume(): (startedTurn: boolean) => void {
		this.#promptsAwaitingCleanup++;
		let released = false;
		return (startedTurn: boolean): void => {
			if (released) return;
			released = true;
			this.#promptsAwaitingCleanup--;
			if (startedTurn) {
				this.#deferredResumeGeneration = undefined;
				return;
			}
			if (this.#promptsAwaitingCleanup > 0 || this.#deferredResumeGeneration === undefined) return;
			const generation = this.#deferredResumeGeneration;
			this.#deferredResumeGeneration = undefined;
			this.#scheduleInterruptedTurnResume(generation);
		};
	}

	/**
	 * A turn started, by whatever path (a released prompt, an extension's
	 * `sendMessage({ triggerTurn })`, the queued-message drain). It owns the
	 * session now, so a resume still withheld for a parked prompt is moot.
	 */
	noteTurnStarted(): void {
		this.#deferredResumeGeneration = undefined;
	}

	/** Cancel only automatic maintenance while preserving a manual compaction. */
	abortAutomaticCompaction(): void {
		this.#autoCompactionAbortController?.abort();
	}

	/** Trigger idle compaction through the auto-compaction flow (with UI events). */
	async runIdleCompaction(options?: {
		methods?: CompactionMethod[];
		followupQuery?: string;
		trigger?: IdleCompactionTrigger;
	}): Promise<void> {
		if (this.#host.isStreaming() || this.isCompacting || this.isBackgroundCompacting || this.#idleCompactionCleanup) {
			return;
		}
		const cleanup = Promise.withResolvers<void>();
		this.#idleCompactionCleanup = cleanup.promise;
		try {
			await this.runAutoCompaction("idle", false, {
				autoContinue: false,
				methodsOverride: options?.methods,
				followupQuery: options?.followupQuery,
				idleTrigger: options?.trigger ?? "idle-timer",
			});
		} finally {
			this.#idleCompactionCleanup = undefined;
			cleanup.resolve();
		}
	}

	/** Keep a prepared result ready for the next turn boundary, or apply it once idle. */
	#waitForCompactionBoundary(
		commit: (activeMessages?: AgentMessage[]) => Promise<void>,
		signal: AbortSignal,
	): Promise<void> {
		const finished = Promise.withResolvers<void>();
		const ready: ReadyCompaction = {
			apply: async activeMessages => {
				if (this.#readyCompaction !== ready) return false;
				this.#readyCompaction = undefined;
				try {
					await commit(activeMessages);
					finished.resolve();
					return true;
				} catch (error) {
					finished.reject(error);
					return false;
				}
			},
			fail: error => {
				if (this.#readyCompaction !== ready) return;
				this.#readyCompaction = undefined;
				finished.reject(error);
			},
		};
		const cancel = () => ready.fail(new CompactionCancelledError(undefined, { cause: signal.reason }));
		this.#readyCompaction = ready;
		if (signal.aborted) cancel();
		else {
			signal.addEventListener("abort", cancel, { once: true });
			void this.#applyCompactionWhenIdle();
		}
		return finished.promise.finally(() => signal.removeEventListener("abort", cancel));
	}

	async #applyCompactionWhenIdle(): Promise<void> {
		// Reuse the same idle wait if a continuing tool loop applies one result
		// and the user starts another pass before the run ends.
		if (this.#watchingForIdleCompaction) return;
		this.#watchingForIdleCompaction = true;
		try {
			while (this.#readyCompaction) {
				await this.#host.waitForIdle();
				if (!this.#host.agent.state.isStreaming) await this.#readyCompaction?.apply();
			}
		} catch (error) {
			this.#readyCompaction?.fail(error);
		} finally {
			this.#watchingForIdleCompaction = false;
		}
	}

	/**
	 * Start a background speculative compaction when context has entered the
	 * pre-threshold band `[threshold − lead, threshold)`. The produced summary
	 * is held (armed) and committed instantly by the next real maintenance
	 * pass, hiding summarization latency. Only LLM-backed methods
	 * (remote/handoff/soft) are speculated — shake and snapcompact are local
	 * and effectively instant. Never rewrites history itself; stale results are
	 * discarded by apply-time branch validation in {@link #claimArmedSpeculation}.
	 * A turn that jumps past the threshold before a run armed is handled by
	 * {@link deferThresholdCompactionToSpeculation}'s grace band instead.
	 */
	maybeStartSpeculativeCompaction(contextTokens: number, contextWindow: number): void {
		if (contextWindow <= 0 || this.#host.isDisposed()) return;
		// Every check that finds context below the trigger ends up here. An image drop that got it there did its work; a
		// pause or a failed pass is forgotten in the recovery band, or context that hovers around the trigger would
		// start over each time.
		if (this.#maintenancePause || this.#failedPasses) {
			const threshold = resolveThresholdTokens(contextWindow, this.#compactionSettings);
			if (contextTokens <= COMPACTION_RECOVERY_BAND * threshold) this.resetMaintenancePause();
			else if (!this.#maintenancePause?.paused) this.#maintenancePause = undefined;
		}
		const settings = this.#compactionSettings;
		if (this.#usesExperimentalContextManagement()) {
			this.#maybeQueueExperimentalNotesReminder(contextTokens, contextWindow);
			return;
		}
		if (!settings.enabled || settings.asyncEnabled === false || !hasConfiguredCompactionMethod(settings)) return;
		if (this.isCompacting || this.isBackgroundCompacting) return;
		// Extensions that intercept compaction (cancel/replace) keep exact
		// blocking semantics; a speculated result would bypass their veto.
		if (this.#host.extensionRunner?.hasHandlers("session_before_compact")) return;
		const thresholdTokens = resolveThresholdTokens(contextWindow, settings);
		if (contextTokens >= thresholdTokens) return; // real maintenance owns it now
		const lead = resolveSpeculationLeadTokens(thresholdTokens);
		if (thresholdTokens - contextTokens > lead) return;
		const current = this.#speculation;
		if (current) {
			// One run at a time; a bridge result waits for the boundary that commits it.
			if (!current.armed || current.bridge) return;
			// Ordinary growth across the lead band shouldn't pay for a second
			// summary. Branch and headroom checks can still invalidate the cut.
			const growth = contextTokens - current.armed.contextTokensAtStart;
			const refreshBudget = Math.max(settings.keepRecentTokens, lead);
			if (
				(growth <= refreshBudget || isRecord(current.armed.result.preserveData?.anthropicCompaction)) &&
				this.#armedSpeculationValid(current.armed, contextTokens)
			)
				return;
			this.cancelSpeculation();
		}
		const model = this.#model;
		if (!model) return;
		const method = this.#speculationMethod(model, settings);
		if (!method) return;
		this.#startSpeculationRun(contextTokens, method);
	}

	/** Install and launch one background speculation run for `method`. */
	#startSpeculationRun(contextTokens: number, method: "remote" | "handoff" | "soft", bridge = false): SpeculationRun {
		const controller = new AbortController();
		const model = this.#model;
		const run: SpeculationRun = {
			method,
			controller,
			promise: Promise.resolve(),
			contextTokensAtStart: contextTokens,
			modelKey: model ? `${model.provider}/${model.id}` : undefined,
			bridge,
			accepted: false,
		};
		// Keyed now: the session can switch before the run settles.
		const key = model && this.#speculationKey(model);
		const overtaken = this.#overtakenCheck();
		this.#speculation = run;
		this.#host.onSpeculationChange?.();
		run.promise = this.#runSpeculation(run, method, contextTokens).catch(error => {
			logger.debug("Speculative compaction failed", {
				method,
				error: error instanceof Error ? error.message : String(error),
			});
			if (this.#speculation === run) {
				this.#speculation = undefined;
				this.#host.onSpeculationChange?.();
			}
			// Speculative compaction failures are non-fatal: every consumer checks the live model, and a false hit
			// only moves this cycle to the next configured method. Errors with no
			// HTTP status classify by message text, so an unrecognised transient
			// failure costs the same single early fallback. A native failure the
			// provider transport already retried spent its retry budget, as in the
			// blocking pass (#21885), so a transient cause does not keep it either.
			// Native failures arrive wrapped in NativeCompactionError. Endpoint and
			// handoff failures arrive unwrapped.
			if (
				method !== "soft" &&
				model &&
				key &&
				!controller.signal.aborted &&
				(error instanceof HandoffTimeoutError ||
					(error instanceof NativeCompactionError && error.transportRetried) ||
					!AIError.retriable(
						AIError.classify(error instanceof NativeCompactionError ? error.cause : error, model.api),
					))
			) {
				if (this.#failedSpeculations?.key !== key) {
					this.#failedSpeculations = { key, methods: new Set(), unavailable: new Set() };
				}
				this.#failedSpeculations.methods.add(method);
				if (error instanceof MethodUnavailableError) this.#failedSpeculations.unavailable.add(method);
			}
			// A pass that waited for this run counts the failure with its own result.
			if (controller.signal.aborted || this.isCompacting || error instanceof MethodUnavailableError) return;
			const liveModel = this.#model;
			if (!liveModel || overtaken()) return;
			const settings = this.#compactionSettings;
			if (settings.midTurnEnabled === false) return;
			if (this.#failedSpeculationMethods(liveModel).has(method)) {
				// Passes skip the method while a later one can run, and each that does counts the failure.
				const order = resolveCompactionMethodOrder(settings.methodOrder);
				const later = order.slice(order.indexOf(method) + 1);
				const availability = this.#availability();
				if (
					later.some(next => isCompactionMethodUsable(next, "threshold", liveModel, settings, false, availability))
				)
					return;
			}
			if (this.#failedPasses?.key !== this.#maintenanceKey()) this.#failedPasses = undefined;
			this.#countFailedPass(true);
		});
		return run;
	}

	/**
	 * The method a bridge compaction would run: the first available configured method that speculation
	 * can run in the background, minus `soft` (its summary request reads nothing from the prompt cache).
	 * Undefined when that is a local method, when automatic, async, or mid-turn compaction is off, while
	 * another compaction owns the session, and when `session_before_compact` handlers must keep exact
	 * blocking semantics.
	 */
	#bridgeMethod(): "remote" | "handoff" | undefined {
		if (this.#host.isDisposed() || this.#usesExperimentalContextManagement()) return undefined;
		const settings = this.#compactionSettings;
		if (!settings.enabled || settings.asyncEnabled === false || settings.midTurnEnabled === false) return undefined;
		if (this.isCompacting || this.isBackgroundCompacting) return undefined;
		if (this.#host.extensionRunner?.hasHandlers("session_before_compact")) return undefined;
		const model = this.#model;
		if (!model) return undefined;
		const methodOrder = resolveCompactionMethodOrder(settings.methodOrder).filter(method => method !== "soft");
		const method = this.#speculationMethod(model, { ...settings, methodOrder });
		return method === "soft" ? undefined : method;
	}

	/**
	 * Cost inputs for bridging a `promptTokens` prompt with compaction, or undefined when no bridge-capable
	 * method can run now. The compacted context is sized from this session's latest compaction
	 * (`tokensAfter`), else as the keep-recent budget plus the summary, never above the prompt.
	 */
	bridgeCompactionEstimate(promptTokens: number): CacheBridgeEstimate | undefined {
		if (!this.#bridgeMethod()) return undefined;
		const latest = this.#host.sessionManager.getLatestCompaction();
		const keptTokens = latest?.tokensAfter ?? this.#compactionSettings.keepRecentTokens + BRIDGE_SUMMARY_TOKENS;
		return { summaryTokens: BRIDGE_SUMMARY_TOKENS, keptTokens: Math.min(keptTokens, promptTokens) };
	}

	/**
	 * Compact the history behind the pending tool call in the background so a long wait need not keep its
	 * prompt-cache entry alive. Reuses the speculation slot: a run already summarizing with a bridge-capable
	 * method is taken over, any other is replaced. The armed result commits at the next mid-run boundary
	 * whatever the threshold; invalid results are discarded as for any speculation.
	 */
	startBridgeCompaction(): Promise<CacheBridgeOutcome> {
		const method = this.#bridgeMethod();
		if (!method) return Promise.resolve("failed-unaccepted");
		let run = this.#speculation;
		if (run && run.method !== "soft") {
			run.bridge = true;
		} else {
			this.cancelSpeculation();
			const lastAssistant = this.#host.findLastAssistantMessage();
			const contextTokens = compactionContextTokens(
				lastAssistant ? calculateContextTokens(lastAssistant.usage) : 0,
				this.#estimateStoredContextTokens(),
			);
			run = this.#startSpeculationRun(contextTokens, method, true);
		}
		const bridged = run;
		return bridged.promise.then(() =>
			bridged.armed ? "armed" : bridged.accepted ? "failed-accepted" : "failed-unaccepted",
		);
	}

	/** Identity of `model`'s speculations in the current session. */
	#speculationKey(model: Model): string {
		return `${this.#host.sessionManager.getSessionId()}/${model.provider}/${model.id}`;
	}

	/** Methods whose speculation on `model` already failed for good this cycle. */
	#failedSpeculationMethods(model: Model): ReadonlySet<CompactionMethod> {
		const failed = this.#failedSpeculations;
		return failed?.key === this.#speculationKey(model) ? failed.methods : NO_METHODS;
	}

	/** The method to run in the background now: none after two failures in a row, so that only a pass tries again. */
	#speculationMethod(model: Model, settings: CompactionSettings): "remote" | "handoff" | "soft" | undefined {
		const failure = this.#failedPasses;
		if (failure && failure.count > 1 && failure.key === this.#maintenanceKey()) return undefined;
		return resolveSpeculationMethod(model, settings, {
			failed: this.#failedSpeculationMethods(model),
			spotlightAvailable: this.#isSpotlightAvailable(),
		});
	}

	/**
	 * Grace band above the compaction threshold: when a single turn jumps past
	 * the threshold before the background speculation armed (or even started),
	 * the threshold pass keeps serving the user instead of blocking on a
	 * synchronous summarization — the speculation finishes in the background
	 * and the next maintenance boundary splices it in for free. Returns true
	 * while deferral is in effect (a run was live, or one was started here);
	 * the caller MUST skip its blocking compaction then.
	 *
	 * Deferral ends — and the blocking pass resumes — once context grows past
	 * `threshold + lead`, clamped to keep {@link SPECULATION_LEAD_MIN_TOKENS}
	 * of headroom below the window. A provider overflow inside the band is
	 * recovered by the existing overflow path (compact + retry). Never defers
	 * for local-first method orders (shake/snapcompact are instant), when
	 * async compaction is disabled, or when a `session_before_compact`
	 * extension must keep exact blocking semantics.
	 */
	deferThresholdCompactionToSpeculation(contextTokens: number, contextWindow: number): boolean {
		if (contextWindow <= 0 || this.#host.isDisposed()) return false;
		const settings = this.#compactionSettings;
		if (this.#usesExperimentalContextManagement()) return false;
		if (!settings.enabled || settings.asyncEnabled === false || !hasConfiguredCompactionMethod(settings))
			return false;
		if (this.isCompacting || this.isBackgroundCompacting) return false;
		if (this.#host.extensionRunner?.hasHandlers("session_before_compact")) return false;
		const model = this.#model;
		if (!model) return false;
		const method = this.#speculationMethod(model, settings);
		if (!method) return false;
		const thresholdTokens = resolveThresholdTokens(contextWindow, settings);
		const graceCapTokens = Math.min(
			thresholdTokens + resolveSpeculationLeadTokens(thresholdTokens),
			contextWindow - SPECULATION_LEAD_MIN_TOKENS,
		);
		if (contextTokens >= graceCapTokens) return false;
		const run = this.#speculation;
		if (run) {
			if (run.armed) {
				if (!this.#armedSpeculationValid(run.armed, contextTokens)) {
					this.cancelSpeculation();
					return false;
				}
				return false; // ready — the real pass splices it in now
			}
			return true; // still summarizing in the background
		}
		this.#startSpeculationRun(contextTokens, method);
		return true;
	}

	/** Produce and arm one speculative compaction result off a branch snapshot. */
	async #runSpeculation(
		run: SpeculationRun,
		method: "remote" | "handoff" | "soft",
		contextTokens: number,
	): Promise<void> {
		const clear = () => {
			if (this.#speculation === run) {
				this.#speculation = undefined;
				this.#host.onSpeculationChange?.();
			}
		};
		const model = this.#model;
		if (!model) return clear();
		const settings = this.#compactionSettings;
		const effectiveSettings = resolveMethodSettings(settings, method);
		const fullBranch = this.#host.sessionManager.getModelBranch();
		// A bridge runs while a tool call is pending: summarize what preceded the call, which is exactly the
		// prefix its warm cache entry holds; the call and its coming result stay in the kept tail.
		const pendingEntry = run.bridge
			? findPendingToolCall(fullBranch, entry => (entry.type === "message" ? entry.message : undefined))
			: -1;
		const branch = pendingEntry < 0 ? fullBranch : fullBranch.slice(0, pendingEntry);
		const snapshotLeafId = branch[branch.length - 1]?.id;
		if (!snapshotLeafId) return clear();
		const preparation = prepareCompaction(branch, effectiveSettings, model, this.#tokenizer);
		if (!preparation) return clear();
		run.snapshotLeafId = snapshotLeafId;
		run.firstKeptEntryId = preparation.firstKeptEntryId;
		if (method === "remote" && !effectiveSettings.remoteEndpoint) {
			run.nativeAnthropic = shouldUseAnthropicNativeCompaction(model);
			run.nativeOpenAiRemote = !run.nativeAnthropic && shouldUseProviderNativeCompaction(model, effectiveSettings);
		}
		const signal = run.controller.signal;
		const onAttempt = (message: AssistantMessage) => {
			if (message.usage.totalTokens > 0) run.accepted = true;
		};
		let armed: ArmedSpeculation;
		if (method === "handoff") {
			const liveMessages = this.#host.agent.state.messages;
			const pendingMessage = run.bridge ? findPendingToolCall(liveMessages, message => message) : -1;
			const document = await this.#host.generateHandoffDocument(AUTO_HANDOFF_THRESHOLD_FOCUS, {
				model,
				autoTriggered: true,
				signal,
				...(pendingMessage < 0 ? {} : { messages: liveMessages.slice(0, pendingMessage) }),
				onAttempt,
			});
			if (!document) throw new Error("Speculative handoff returned no usable document");
			const { summary, details } = handoffSummaryFromDocument(document, preparation);
			armed = {
				result: {
					summary,
					shortSummary: undefined,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details,
				},
				action: "handoff",
				method,
				snapshotLeafId,
				contextTokensAtStart: contextTokens,
			};
		} else {
			const compactionPrep = await this.#prepareCompactionFromHooks(preparation, undefined, signal);
			// No hookCompaction is passed above, so "fromHook" is unreachable;
			// the guard just narrows the union.
			if (compactionPrep.kind === "fromHook") return clear();
			const candidates = this.#getCompactionModelCandidates(
				this.#host.modelRegistry.getAvailable(),
				method === "remote" && !effectiveSettings.remoteEndpoint
					? candidate => canUseLiveProviderNativeCompaction(candidate, model, effectiveSettings)
					: undefined,
			);
			if (candidates.length === 0) return clear();
			const codexCompaction = createCodexCompactionContext({
				trigger: "auto",
				reason: "context_limit",
				phase: "standalone_turn",
			});
			const result = await this.#compactWithFallbackModel(
				method,
				preparation,
				undefined,
				signal,
				{
					promptOverride: this.#host.obfuscateTextForProvider(compactionPrep.hookPrompt),
					extraContext: compactionPrep.hookContext,
					loadExtraContext: compactionPrep.loadMemoryContext,
					remoteSystemPrompt: this.#host.agent.state.systemPrompt,
					codexCompaction,
					isolateCompactionTransport: true,
				},
				candidates,
				onAttempt,
			);
			armed = {
				result: {
					...result,
					preserveData: mergeLlmCompactionPreserveData(compactionPrep.preserveData, result.preserveData),
				},
				action: method === "remote" ? "remote" : "context-full",
				method,
				codexCompaction,
				snapshotLeafId,
				contextTokensAtStart: contextTokens,
			};
		}
		if (signal.aborted || this.#speculation !== run) return;
		run.armed = armed;
		this.resetMaintenancePause();
		this.#host.onSpeculationChange?.();
		logger.debug("Speculative compaction armed", {
			method,
			snapshotLeafId,
			tokensBefore: armed.result.tokensBefore,
		});
	}

	/**
	 * An armed result is committable only when the branch prefix it summarized
	 * is still intact: its snapshot leaf is on the active path with no later
	 * compaction or reset boundary, and any provider-native replay payload is
	 * still readable by the active model.
	 *
	 * When the branch has grown past the snapshot leaf, the speculation is only
	 * valid if applying it would still create sufficient headroom under the
	 * recovery band without net context expansion.
	 */
	#armedSpeculationValid(
		armed: ArmedSpeculation,
		triggerContextTokens?: number,
		pendingContextTokens?: number,
	): boolean {
		const model = this.#model;
		if (!model) return false;
		const settings = this.#compactionSettings;
		if (
			armed.result.preserveData &&
			!remotePreserveReusable(armed.result.preserveData, model, resolveMethodSettings(settings, armed.method))
		) {
			return false;
		}
		const branch = this.#host.sessionManager.getBranch();
		const leafIdx = findCompactionSnapshot(branch, armed.snapshotLeafId);
		if (leafIdx < 0) return false;
		const nativeAnthropic = isRecord(armed.result.preserveData?.anthropicCompaction);
		if (leafIdx < branch.length - 1) {
			const keptIdx = branch.findIndex(entry => entry.id === armed.result.firstKeptEntryId);
			if (keptIdx < 0 && !(nativeAnthropic && armed.result.firstKeptEntryId === "")) return false;
		}
		const projected = this.#projectCompactedContextTokens({
			...armed.result,
			method: armed.method,
			providerReplayThroughEntryId:
				armed.result.providerReplayThroughEntryId ??
				(isRecord(armed.result.preserveData?.openaiRemoteCompaction) ||
				(nativeAnthropic && leafIdx < branch.length - 1)
					? armed.snapshotLeafId
					: undefined),
		});
		const branchCurrentTokens = this.#projectCurrentBranchContextTokens(branch);
		const nonMessageTokens = computeNonMessageTokens(
			this.#host.nonMessageTokenSource(),
			this.#tokenizer,
			this.#host.settings.revision,
		);
		const emptyWrapperTokens = this.#countProjectedMessages([
			createCompactionSummaryMessage("", 0, new Date(0).toISOString(), { method: armed.method }),
		]);
		const maxArmedBaseline = Math.max(
			branchCurrentTokens,
			armed.contextTokensAtStart,
			armed.result.tokensBefore,
			triggerContextTokens ?? 0,
		);
		if (maxArmedBaseline > emptyWrapperTokens && projected >= maxArmedBaseline) {
			return false;
		}
		if (branchCurrentTokens - nonMessageTokens > emptyWrapperTokens && projected >= branchCurrentTokens) {
			return false;
		}
		if (leafIdx < branch.length - 1 && !nativeAnthropic) {
			const pendingTokens = Math.max(0, pendingContextTokens ?? 0);
			const projectedWithPending = projected + pendingTokens;
			const contextWindow = model.contextWindow ?? 0;
			if (contextWindow > 0) {
				const thresholdTokens = resolveThresholdTokens(contextWindow, settings);
				const recoveryBand = Math.floor(thresholdTokens * COMPACTION_RECOVERY_BAND);
				if (projectedWithPending > recoveryBand) {
					return false;
				}
			}
			// Anchor net-expansion check on local stored token count (same basis
			// as `projected`) to avoid basis mismatch against provider-billed tokens.
			// Also ensure projected tokens do not exceed the trigger context if provided.
			const storedCurrentTokens = this.#estimateStoredContextTokens();
			const storedCurrentTokensWithPending = storedCurrentTokens + pendingTokens;
			if (storedCurrentTokens > 0 && projectedWithPending >= storedCurrentTokensWithPending) {
				return false;
			}
			if (
				triggerContextTokens !== undefined &&
				triggerContextTokens > 0 &&
				projectedWithPending >= triggerContextTokens
			) {
				return false;
			}
		}
		return true;
	}

	/**
	 * Whether a blocking auto-compaction pass for `method` should await an
	 * already-running background speculation instead of cancelling and restarting
	 * it. Rejects runs that cannot pass {@link #armedSpeculationValid} once
	 * finished: mismatched method or model, invalidated branch ancestry, or
	 * post-snapshot growth whose empty-summary lower bound already exceeds the
	 * recovery band / current context / window.
	 */
	#canAwaitInFlightSpeculation(
		run: SpeculationRun,
		method: CompactionMethod,
		triggerContextTokens?: number,
		pendingContextTokens?: number,
	): boolean {
		if (run.armed || run.controller.signal.aborted) return false;
		const settings = this.#compactionSettings;
		if (settings.asyncEnabled === false) return false;
		if (this.#host.extensionRunner?.hasHandlers("session_before_compact")) return false;
		if (run.method !== method) return false;
		const model = this.#model;
		if (!model || !run.snapshotLeafId) return false;
		if (run.modelKey !== `${model.provider}/${model.id}`) return false;
		const branch = this.#host.sessionManager.getBranch();
		const leafIdx = findCompactionSnapshot(branch, run.snapshotLeafId);
		if (leafIdx < 0) return false;
		if (leafIdx < branch.length - 1) {
			const keptIdx = run.firstKeptEntryId ? branch.findIndex(entry => entry.id === run.firstKeptEntryId) : -1;
			if (keptIdx < 0 && !run.nativeAnthropic) return false;
			const minProjected = this.#projectCompactedContextTokens({
				summary: "",
				tokensBefore: run.contextTokensAtStart,
				firstKeptEntryId: run.nativeAnthropic ? "" : (run.firstKeptEntryId ?? ""),
				method: run.method,
				...(run.nativeOpenAiRemote
					? {
							preserveData: {
								openaiRemoteCompaction: { provider: model.provider, replacementHistory: [] },
							},
							providerReplayThroughEntryId: run.snapshotLeafId,
						}
					: run.nativeAnthropic
						? {
								preserveData: {
									anthropicCompaction: { provider: model.provider, content: "x" },
								},
								providerReplayThroughEntryId: run.snapshotLeafId,
							}
						: {}),
			});
			const pendingTokens = Math.max(0, pendingContextTokens ?? 0);
			const minProjectedWithPending = minProjected + pendingTokens;
			const contextWindow = model.contextWindow ?? 0;
			if (run.nativeAnthropic) {
				if (contextWindow > 0 && minProjectedWithPending >= contextWindow) return false;
				return true;
			}
			const branchCurrentTokens = this.#projectCurrentBranchContextTokens(branch);
			const nonMessageTokens = computeNonMessageTokens(
				this.#host.nonMessageTokenSource(),
				this.#tokenizer,
				this.#host.settings.revision,
			);
			const emptyWrapperTokens = this.#countProjectedMessages([
				createCompactionSummaryMessage("", 0, new Date(0).toISOString(), { method: run.method }),
			]);
			if (branchCurrentTokens - nonMessageTokens > emptyWrapperTokens && minProjected >= branchCurrentTokens) {
				return false;
			}
			if (contextWindow > 0) {
				const thresholdTokens = resolveThresholdTokens(contextWindow, settings);
				const recoveryBand = Math.floor(thresholdTokens * COMPACTION_RECOVERY_BAND);
				if (minProjectedWithPending > recoveryBand) return false;
			}
			const storedCurrentTokens = this.#estimateStoredContextTokens();
			const storedCurrentTokensWithPending = storedCurrentTokens + pendingTokens;
			if (storedCurrentTokens > 0 && minProjectedWithPending >= storedCurrentTokensWithPending) {
				return false;
			}
			if (
				triggerContextTokens !== undefined &&
				triggerContextTokens > 0 &&
				minProjectedWithPending >= triggerContextTokens
			) {
				return false;
			}
		}
		return true;
	}

	/** Wait for an in-flight speculation to settle, or return immediately if `signal` aborts. */
	async #awaitSpeculationOrAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
		if (signal.aborted) return;
		const aborted = Promise.withResolvers<void>();
		const onAbort = () => aborted.resolve();
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await Promise.race([promise, aborted.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * Consume the speculation slot for a real maintenance pass. An in-flight run
	 * is aborted (the real pass supersedes it); an armed result is returned only
	 * when still valid for the current branch, model, and settings.
	 */
	#claimArmedSpeculation(triggerContextTokens?: number, pendingContextTokens?: number): ArmedSpeculation | undefined {
		const run = this.#speculation;
		if (!run) return undefined;
		this.#speculation = undefined;
		this.#host.onSpeculationChange?.();
		if (!run.armed) {
			run.controller.abort();
			return undefined;
		}
		const settings = this.#compactionSettings;
		if (settings.asyncEnabled === false) return undefined;
		if (this.#host.extensionRunner?.hasHandlers("session_before_compact")) return undefined;
		if (!this.#armedSpeculationValid(run.armed, triggerContextTokens, pendingContextTokens)) {
			logger.debug("Armed speculative compaction invalidated by branch growth or headroom check", {
				method: run.armed.method,
				snapshotLeafId: run.armed.snapshotLeafId,
			});
			return undefined;
		}
		return run.armed;
	}

	/**
	 * Append a compaction entry and run the shared post-commit sequence:
	 * rebuild the display context, swap live agent messages, re-anchor stats,
	 * reset plan/advisor/todo runtime state derived from the replaced history,
	 * reset provider sessions, and emit the `session_compact` extension hook.
	 */
	async #commitCompactionEntry(args: {
		summary: string;
		shortSummary: string | undefined;
		firstKeptEntryId: string;
		tokensBefore: number;
		details: unknown;
		fromExtension: boolean;
		preserveData: Record<string, unknown> | undefined;
		method: CompactionMethod | undefined;
		idle?: CompactionEntry["idle"];
		codexCompaction: CodexCompactionContext | undefined;
		providerReplayThroughEntryId?: string;
		advisorResetReason: string;
		detachExtensionEmit?: boolean;
	}): Promise<CompactionEntry | undefined> {
		// Built before the append so `tokensAfter` counts the snapshot appended after the entry: a later
		// correction of the entry would rewrite the whole session file.
		const evalStateContext = this.#host.evalStateContextMessage();
		const projectionArgs = { ...args, followingMessage: evalStateContext };
		const entryId = this.#host.sessionManager.appendCompaction(
			args.summary,
			args.shortSummary,
			args.firstKeptEntryId,
			args.tokensBefore,
			{
				details: args.details,
				fromExtension: args.fromExtension,
				preserveData: args.preserveData,
				method: args.method,
				idle: args.idle,
				providerReplayThroughEntryId: args.providerReplayThroughEntryId,
				tokensAfter:
					isRecord(args.details) && args.details.kind === "experimental-context-rollover"
						? this.#projectExperimentalContextRolloverTokens(projectionArgs)
						: this.#projectCompactedContextTokens(projectionArgs),
			},
		);
		if (evalStateContext) this.#host.sessionManager.appendMessage(evalStateContext);
		// A committed compaction starts a new cycle; failed methods get a fresh try.
		this.#failedSpeculations = undefined;
		this.#modelBeforeSwitch = undefined;
		this.#coldCompactionSuppressed = undefined;
		const newEntries = this.#host.sessionManager.getEntries();
		const sessionContext = this.#host.buildDisplaySessionContext();
		this.#host.replaceMessagesFromSessionContext(sessionContext.messages);
		this.#host.rebaseAfterCompaction();
		// Compaction discarded the conversation history that carried the approved
		// plan reference. Clear the sent-flag so #buildPlanReferenceMessage re-reads
		// the plan from disk and re-injects it on the next turn (issue #1246).
		this.#host.resetPlanReference();
		this.#host.resetAdvisorRuntimes(args.advisorResetReason, { compacted: true });
		this.#host.syncTodoPhasesFromBranch();
		if (args.codexCompaction) {
			this.#host.resetCodexProviderAfterCompaction(args.codexCompaction);
		} else {
			this.#host.closeCodexProviderSessionsForHistoryRewrite();
		}
		const savedCompactionEntry = newEntries.find(e => e.type === "compaction" && e.id === entryId) as
			| CompactionEntry
			| undefined;
		if (this.#host.extensionRunner && savedCompactionEntry) {
			const compactEmit = this.#host.extensionRunner.emit({
				type: "session_compact",
				compactionEntry: savedCompactionEntry,
				fromExtension: args.fromExtension,
			});
			if (args.detachExtensionEmit) {
				void compactEmit.catch(error => {
					logger.warn("Detached session_compact emit failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				});
			} else {
				await compactEmit;
			}
		}
		return savedCompactionEntry;
	}

	/**
	 * Local token estimate of the stored conversation (plus any pending messages),
	 * independent of provider-reported usage. A `before_provider_request` hook
	 * (e.g. a compression extension such as Headroom) or other on-wire payload
	 * transform can shrink the request below the real stored conversation; the
	 * provider then reports deflated prompt tokens, so anchoring the compaction
	 * decision purely on that usage lets the real history grow unbounded until it
	 * overflows and native compaction can no longer run. This estimate is the
	 * floor the compaction decision respects so on-wire compression can never
	 * suppress it.
	 */
	#estimateStoredContextTokens(
		pendingMessages: AgentMessage[] = [],
		tokenizer = this.#tokenizer,
		messages: AgentMessage[] = this.#host.messages(),
	): number {
		// Local counting is the whole point of this arm: provider usage is
		// exactly what it must not trust. Exclude encrypted reasoning
		// (thinkingSignature / redactedThinking) too — its local byte size
		// diverges from what the provider bills, so counting it would let a
		// thinking-heavy turn falsely trip the floor. The provider usage (the
		// other arm of compactionContextTokens) already accounts for it.
		// Native Responses reasoning that replays still counts, at its reported
		// reasoning tokens (see MessageCountOptions.excludeEncryptedReasoning).
		const opts = { excludeEncryptedReasoning: true } as const;
		return (
			computeNonMessageTokens(this.#host.nonMessageTokenSource(), tokenizer, this.#host.settings.revision) +
			tokenizer.countMessages(messages, opts) +
			tokenizer.countMessages(pendingMessages, opts)
		);
	}

	#managesServerContext(model: Model): boolean {
		return providerManagesServerContext(this.#host.providerSessionState, model, this.#host.sessionId());
	}

	#estimatePrePromptContextTokens(messages: AgentMessage[], contextWindow: number): number {
		const model = this.#model;
		if (model && this.#managesServerContext(model)) {
			const occupancy = this.#host.getServerManagedOccupancy(model, messages);
			if (occupancy) return occupancy.tokens;
		}
		const breakdown = this.#host.getContextBreakdown({ contextWindow, pendingMessages: messages });
		const unswappedArchiveTokens = this.#unswappedArchiveTokens();
		const localEstimate = this.#estimateStoredContextTokens(messages) + (unswappedArchiveTokens ?? 0);
		// Floor by the local estimate: a payload-shrinking before_provider_request
		// hook deflates the provider-anchored breakdown, which must not suppress
		// pre-prompt compaction (see #estimateStoredContextTokens). A breakdown no
		// provider usage anchors counts the live archive's frames, which this
		// reader is not sent.
		const breakdownTokens =
			unswappedArchiveTokens !== undefined && !breakdown?.anchored ? 0 : (breakdown?.usedTokens ?? 0);
		return compactionContextTokens(breakdownTokens, localEstimate);
	}

	/**
	 * Tokens the live messages gain counted as the active model reads them: a
	 * reader of text in place of frames gets each snapcompact archive as text,
	 * which {@link renderArchiveForModel} swaps in only at the next model call
	 * (a resumed session's live summary still carries frames). Checks only
	 * messages past the prefix that call already swapped; `undefined` when none
	 * differs.
	 */
	#unswappedArchiveTokens(): number | undefined {
		const model = this.#model;
		if (!model) return undefined;
		const reader = archiveReader(model);
		if (!reader.withoutFrames) return undefined;
		const live = this.#host.messages();
		const unscanned = live.slice(this.#summaryScanStart(live, this.#summaryScanKey(model, reader)));
		const read = this.#messagesAsRead(unscanned, this.#host.sessionManager.getBranchView(), model);
		if (read === unscanned) return undefined;
		const opts = { excludeEncryptedReasoning: true } as const;
		let tokens = 0;
		read.forEach((message, index) => {
			const stored = unscanned[index]!;
			if (message !== stored) {
				tokens += this.#tokenizer.countMessage(message, opts) - this.#tokenizer.countMessage(stored, opts);
			}
		});
		return tokens;
	}

	/**
	 * Local pre-compaction context for a snapcompact preparation, measured on the
	 * exact same non-message overhead and tokenizer as
	 * {@link #projectSnapcompactContextTokens}: fixed overhead + the live
	 * context's standing summary with its archive frames + the region that
	 * would be archived (`messagesToSummarize` + `turnPrefixMessages`) + the
	 * kept tail (`recentMessages`). Comparing the projection against this
	 * self-consistent baseline isolates the single thing snapcompact changes —
	 * the standing summary and the archived region become one imaged summary — so
	 * a result whose frames cost more tokens than what they replace is rejected,
	 * while genuine reductions are not. Recomputed from the live messages rather
	 * than `preparation.tokensBefore`, which carries only provider usage (zero for
	 * imported sessions with no usage metadata, or a deflated figure behind a
	 * payload-shrinking hook) and would falsely reject reducing archives (#10023).
	 *
	 * Opaque provider-replay payloads (`thinkingSignature` / `redactedThinking`)
	 * are excluded from every region: their local byte size is not a trustworthy
	 * token price (#2628), and counting them in the archived region — which the
	 * imaged projection drops — inflated this baseline enough to accept an
	 * inflating result (#10716). The caller's reduction-side projection excludes
	 * them symmetrically so the comparison stays in one local token domain.
	 * Native Responses reasoning that replays is a provider-reported token
	 * price, not a byte guess, so it stays in every region.
	 */
	#projectPreSnapcompactContextTokens(preparation: CompactionPreparation): number {
		const opts = { excludeEncryptedReasoning: true } as const;
		let tokens = computeNonMessageTokens(
			this.#host.nonMessageTokenSource(),
			this.#tokenizer,
			this.#host.settings.revision,
		);
		// The live summary, not one rebuilt from the entry: a resumed session's
		// archive frames are blob references only the session manager resolves.
		// Context notes can precede it.
		const standingSummary = this.#replacesStandingSummary(preparation)
			? this.#host.messages().find(message => message.role === "compactionSummary")
			: undefined;
		if (standingSummary) {
			// A reader of text in place of frames is charged the text it reads, as the result is, even
			// before a model call has swapped that text in (a resumed session's first pass).
			const model = this.#model;
			tokens += this.#tokenizer.countMessages(
				model && archiveReader(model).withoutFrames
					? this.#messagesAsRead([standingSummary], this.#host.sessionManager.getBranchView(), model)
					: [standingSummary],
			);
		}
		tokens += this.#tokenizer.countMessages(preparation.messagesToSummarize, opts);
		tokens += this.#tokenizer.countMessages(preparation.turnPrefixMessages, opts);
		tokens += this.#tokenizer.countMessages(preparation.recentMessages, opts);
		return tokens;
	}

	/**
	 * Whether a new snapcompact archive replaces the standing summary. An archive
	 * with frames but no source text (written before `Archive.text`) cannot be
	 * re-rendered into the new one: its text edges carry over, its imaged middle
	 * does not. Its summary is not counted as replaced: crediting it would let a
	 * smaller candidate drop the only copy of that history.
	 */
	#replacesStandingSummary(preparation: CompactionPreparation): boolean {
		const previousArchive = snapcompact.getPreservedArchive(preparation.previousPreserveData);
		return !previousArchive || previousArchive.frames.length === 0 || previousArchive.text !== undefined;
	}

	/** Original model of an outstanding switch. A → B → A before submission owes no pass. */
	#modelBeforeSwitch?: { sessionId: string; model: Model };
	/** User explicitly cancelled the pending cold-resume/model-switch compaction for this branch state. */
	#coldCompactionSuppressed?: { sessionId: string; leafId: string | null };

	noteModelSwitch(previous: Model): void {
		const sessionId = this.#host.sessionManager.getSessionId();
		if (this.#modelBeforeSwitch?.sessionId !== sessionId) {
			this.#modelBeforeSwitch = { sessionId, model: previous };
		}
		this.#coldCompactionSuppressed = undefined;
	}

	/** Reset transient model-switch and cancellation state after a session or branch switch. */
	resetColdCompactionState(): void {
		this.#modelBeforeSwitch = undefined;
		this.#coldCompactionSuppressed = undefined;
	}

	/** Cancel any pending cold-resume or model-switch compaction for the next user turn. */
	cancelPendingColdCompaction(): boolean {
		const pending = this.getPendingColdCompaction();
		const hadSwitch = this.#modelBeforeSwitch !== undefined;
		this.#modelBeforeSwitch = undefined;
		if (!pending) return hadSwitch;
		this.#coldCompactionSuppressed = {
			sessionId: this.#host.sessionManager.getSessionId(),
			leafId: this.#host.sessionManager.getLeafId(),
		};
		return true;
	}

	/** Whether an unsubmitted model switch currently owes a prefix-free compaction pass. */
	#hasOutstandingModelSwitch(model: Model | undefined): boolean {
		const pending = this.#modelBeforeSwitch;
		return (
			pending !== undefined &&
			pending.sessionId === this.#host.sessionManager.getSessionId() &&
			!routedModelsAreEqual(pending.model, model)
		);
	}

	#isColdCompactionSuppressed(): boolean {
		const suppressed = this.#coldCompactionSuppressed;
		if (!suppressed) return false;
		if (
			suppressed.sessionId !== this.#host.sessionManager.getSessionId() ||
			suppressed.leafId !== this.#host.sessionManager.getLeafId()
		) {
			this.#coldCompactionSuppressed = undefined;
			return false;
		}
		return true;
	}

	/**
	 * The cold-resume idle gate for a user submission on `model`, shared by the composer preview
	 * ({@link getPendingColdCompaction}) and the pre-prompt run so both decide alike. Passes the
	 * model's own compaction trigger when its threshold pass would compact this context, so a
	 * switched submission runs the prefix-free methods first even below the idle threshold.
	 */
	#evaluateColdResume(
		model: Model,
		contextWindow: number,
		settings: CompactionSettings,
		modelSwitched: boolean,
	): IdleCompactionGateDecision {
		// A cold prompt cache does not invalidate server-managed history. A new model still needs the local replay.
		const occupancy =
			!modelSwitched && this.#managesServerContext(model) ? this.#host.getServerManagedOccupancy(model) : undefined;
		const contextTokens =
			occupancy?.tokens ??
			Math.max(this.#estimateStoredContextTokens(), this.#host.getContextUsage({ contextWindow })?.tokens ?? 0);
		return evaluateIdleCompactionGate({
			mode: "cold-resume",
			model,
			settings,
			contextTokens,
			// Only an account Spotlight is known to serve: a login alone would show (and start) an Auto-spotlight
			// that a refused account then abandons for the next method. No probe when the order has no Spotlight.
			spotlightAvailable:
				resolveCompactionMethodOrder(settings.idleMethodOrder).includes("spotlight") &&
				this.#host.offersSpotlightCompaction(),
			isUserTurn: true,
			modelSwitched,
			...(shouldCompact(contextTokens, contextWindow, settings)
				? { compactionTriggerTokens: resolveThresholdTokens(contextWindow, settings) }
				: {}),
			promptCacheStatus: this.#host.getPromptCacheStatus(),
			lastAssistantTimestamp: this.#host.findLastAssistantMessage()?.timestamp,
		});
	}

	/** Preview the deferred cold-resume or model-switch compaction queued for the next user turn, if any. */
	getPendingColdCompaction(): PendingColdCompaction | undefined {
		const model = this.#model;
		if (!model) return undefined;
		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;
		const compactionSettings = this.#compactionSettings;
		if (!compactionSettings.idleEnabled) return undefined;
		if (this.#isColdCompactionSuppressed()) return undefined;
		const decision = this.#evaluateColdResume(
			model,
			contextWindow,
			compactionSettings,
			this.#hasOutstandingModelSwitch(model),
		);
		if (!decision.shouldRun || decision.mode !== "cold-resume") {
			return undefined;
		}
		const method = decision.methods[0];
		if (!method) return undefined;
		const targetTokens =
			method === "spotlight" || method === "shake" || method === "smolscan"
				? (compactionSettings.spotlightTargetTokens ?? DEFAULT_SPOTLIGHT_COMPACT_TARGET_TOKENS)
				: undefined;
		return {
			method,
			methods: decision.methods,
			reason: decision.coldReason,
			...(targetTokens !== undefined ? { targetTokens } : {}),
			contextTokens: decision.contextTokens,
			thresholdTokens: decision.thresholdTokens,
		};
	}

	/**
	 * Context maintenance before a new turn goes out: the cold-resume or model-switch pass a user turn owes, then
	 * the threshold pass sized with the turn's pending `messages`. The caller sends the turn itself, so no pass
	 * here schedules a continuation.
	 */
	async runPrePromptCompactionIfNeeded(
		messages: AgentMessage[],
		options?: { followupQuery?: string; isUserTurn?: boolean },
	): Promise<void> {
		const model = this.#model;
		const cold = options?.isUserTurn ? this.#takeColdCompactionState(model) : undefined;
		if (!model) return;
		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return;
		const compactionSettings = this.#compactionSettings;

		if (cold && !cold.suppressed) {
			await this.#runColdResumePass(model, contextWindow, cold.modelSwitched, options?.followupQuery);
		}

		this.#checkedPrompt = new Set(messages);
		// A pause gives way only to a request that would not fit, so it needs the full figure even below the trigger.
		const contextTokens = this.#maintenancePause?.paused
			? this.#billedRequestTokens(model, [...this.#host.messages(), ...messages], messages)
			: this.#estimatePrePromptContextTokens(messages, contextWindow);
		const pendingMidTurnDeadEnd = this.#midTurnDeadEndPendingPrePrompt;
		this.#midTurnDeadEndPendingPrePrompt = undefined;
		if (!shouldCompact(contextTokens, contextWindow, compactionSettings)) {
			this.maybeStartSpeculativeCompaction(contextTokens, contextWindow);
			return;
		}
		if (pendingMidTurnDeadEnd !== undefined) {
			const prep = prepareCompaction(
				this.#host.sessionManager.getModelBranch(),
				compactionSettings,
				model,
				this.#tokenizer,
			);
			if (
				prep === undefined ||
				(pendingMidTurnDeadEnd !== null && prep.firstKeptEntryId === pendingMidTurnDeadEnd)
			) {
				// The prior tool loop already attempted compaction/rescue at this
				// exact cut point and could not make progress. Only a later
				// persisted cut point makes a pre-prompt retry useful.
				return;
			}
		}
		// Grace band: a live (or just-started) background speculation absorbs the
		// blocking summarization; the user's prompt goes out immediately and the
		// armed result is spliced in at the next boundary.
		if (this.deferThresholdCompactionToSpeculation(contextTokens, contextWindow)) {
			logger.debug("Pre-prompt threshold deferred to speculative compaction", {
				contextTokens,
				contextWindow,
			});
			return;
		}

		// Auto-promote first: switching to a larger-context model avoids compacting
		// the history at all. The post-turn threshold path already promotes before
		// compacting; without this, the pre-prompt path would pre-empt promotion and
		// compact (snapcompact/summary) a session that should have just been promoted.
		if (await this.#promoteContextModel()) {
			logger.debug("Pre-prompt context promotion avoided compaction", {
				contextTokens,
				contextWindow,
				model: `${model.provider}/${model.id}`,
			});
			return;
		}

		logger.debug("Pre-prompt context maintenance triggered by pending prompt size", {
			contextTokens,
			contextWindow,
			model: `${model.provider}/${model.id}`,
		});
		await this.runAutoCompaction("threshold", false, {
			autoContinue: false,
			suppressContinuation: true,
			triggerContextTokens: contextTokens,
			nextRequestTokens: this.#billedRequestTokens(model, [...this.#host.messages(), ...messages], messages),
			pendingContextTokens: this.#tokenizer.countMessages(messages, { excludeEncryptedReasoning: true }),
			preparedContextTokens: this.#estimateStoredContextTokens(),
			phase: "pre_turn",
		});
	}

	/** Settle the model switch and chip cancellation a user submission consumes, whether or not a pass runs. */
	#takeColdCompactionState(model: Model | undefined): { modelSwitched: boolean; suppressed: boolean } {
		const modelSwitched = this.#hasOutstandingModelSwitch(model);
		const suppressed = this.#isColdCompactionSuppressed();
		this.#modelBeforeSwitch = undefined;
		this.#coldCompactionSuppressed = undefined;
		return { modelSwitched, suppressed };
	}

	/**
	 * Run the deferred prefix-free pass (`spotlight`, `shake`, `smolscan`, `snapcompact`) a user submission owes on
	 * cold resumption or a model switch — what {@link getPendingColdCompaction} previews — with the submission's
	 * text as the query, under the idle timer's trigger and threshold gate. `midRun` runs it at a live run's turn
	 * boundary: the finished turn is persisted first and the compacted history spliced into the loop's array.
	 * Returns whether the pass ran.
	 */
	async #runColdResumePass(
		model: Model,
		contextWindow: number,
		modelSwitched: boolean,
		followupQuery: string | undefined,
		midRun?: {
			activeMessages: AgentMessage[];
			context: AgentTurnEndContext | undefined;
			signal: AbortSignal | undefined;
		},
	): Promise<boolean> {
		const settings = this.#compactionSettings;
		if (!settings.idleEnabled) return false;
		let decision = this.#evaluateColdResume(model, contextWindow, settings, modelSwitched);
		// Access still unknown: the evaluation (or the preview) started a probe; a short wait lets the run use its
		// verdict.
		const probe = this.#spotlightProbe;
		if (probe) {
			await Promise.race([probe, Bun.sleep(SPOTLIGHT_PROBE_WAIT_MS)]);
			decision = this.#evaluateColdResume(model, contextWindow, settings, modelSwitched);
		}
		if (!decision.shouldRun || decision.mode !== "cold-resume") return false;
		if (midRun) {
			if (!(await this.#host.persistTurnMessagesForMidRunCompaction(midRun.context))) return false;
			if (midRun.signal?.aborted) return false;
		}
		logger.debug("Cold-resumption idle compaction triggered before prompt", {
			currentTokens: decision.contextTokens,
			threshold: decision.thresholdTokens,
			coldReason: decision.coldReason,
			methods: decision.methods,
			midRun: midRun !== undefined,
		});
		await this.runAutoCompaction("idle", false, {
			autoContinue: false,
			suppressContinuation: true,
			phase: midRun ? "mid_turn" : "pre_turn",
			detachPostCommit: midRun !== undefined,
			methodsOverride: decision.methods,
			followupQuery,
			triggerContextTokens: decision.contextTokens,
			idleTrigger: decision.coldReason === "model-switch" ? "model-switch" : "cold-resume",
		});
		if (midRun && !midRun.signal?.aborted) this.#replaceActiveMessages(midRun.activeMessages);
		return true;
	}

	/**
	 * Query text of the user submission the loop delivers after this turn ({@link queuedSubmissionQuery}): the
	 * queued steering, or at a stop boundary the follow-ups when no steering waits.
	 */
	#queuedSubmissionQuery(context: AgentTurnEndContext | undefined): string | undefined {
		const agent = this.#host.agent;
		const steering = agent.peekSteeringQueue();
		return queuedSubmissionQuery(steering.length > 0 || context?.willContinue ? steering : agent.peekFollowUpQueue());
	}

	#replaceActiveMessages(activeMessages: AgentMessage[]): void {
		const compactedMessages = this.#host.agent.state.messages;
		if (compactedMessages === activeMessages) return;
		replaceLiveMessages(activeMessages, compactedMessages);
	}

	/**
	 * What the provider may bill for `activeMessages`, whose last `added` messages are not stored yet: the prompt it
	 * billed last, the reply to that as far as it is sent back, and everything after the reply at the rate the provider
	 * bills over the local count.
	 */
	#billedRequestTokens(model: Model, activeMessages: AgentMessage[], added: AgentMessage[] = []): number {
		const contextWindow = model.contextWindow ?? 0;
		const contextTokens = this.#estimatePrePromptContextTokens(added, contextWindow);
		if (this.#managesServerContext(model)) return contextTokens;
		const breakdown = this.#host.getContextBreakdown({ contextWindow, pendingMessages: added });
		if (!breakdown?.anchored) return contextTokens;
		const tokenizer = this.#tokenizer;
		const { usedTokens, omittedReply } = breakdown;
		const lastBilledIndex = activeMessages.findLastIndex(isTranscriptUsageAnchor);
		const unseenTokens = countServerOccupancyTail(tokenizer, activeMessages, lastBilledIndex);
		// Counted with the reasoning that is sent back, or that would pass for a higher rate.
		const seenTokens =
			computeNonMessageTokens(this.#host.nonMessageTokenSource(), tokenizer, this.#host.settings.revision) +
			tokenizer.countMessages(activeMessages) -
			unseenTokens -
			(omittedReply ? tokenizer.countMessage(omittedReply) : 0);
		const billingRate = Math.max(1, (usedTokens - unseenTokens) / Math.max(1, seenTokens));
		const replyTokens = omittedReply ? this.#resentReplyTokens(omittedReply, billingRate) : 0;
		return Math.max(contextTokens, Math.ceil(usedTokens + replyTokens + unseenTokens * (billingRate - 1)));
	}

	/**
	 * What `reply` adds to the next prompt: at most its billed output, which also holds reasoning that some providers never
	 * get back. The tokenizer knows which reasoning is sent; output beyond the reported reasoning always is.
	 */
	#resentReplyTokens(reply: AssistantMessage, billingRate: number): number {
		const { output, reasoningTokens } = reply.usage;
		const counted = this.#tokenizer.countLatestTurn(reply) * billingRate;
		if (output <= 0) return counted;
		const billed = Math.max(0, output - (reply.elidedOutputTokens ?? 0));
		return Math.min(billed, reasoningTokens === undefined ? counted : Math.max(counted, billed - reasoningTokens));
	}

	/** Remember where a turn ended in the loop's array, so {@link fitPausedRequest} knows what the loop added since. */
	noteTurnEnd(messages: AgentMessage[], context: AgentTurnEndContext | undefined): void {
		this.#loop = { messages, endedTurn: { length: messages.length, context } };
	}

	/**
	 * Check a pause again right before a request, once the loop has added the steering, follow-ups and asides
	 * that go out with it, or the message that started the run. None of them is stored yet, so a pass treats them like a
	 * prompt about to be sent.
	 */
	async fitPausedRequest(activeMessages: AgentMessage[], signal: AbortSignal | undefined): Promise<void> {
		const loop = this.#loop?.messages === activeMessages ? this.#loop : undefined;
		const checked = this.#checkedPrompt;
		this.#loop = { messages: activeMessages };
		this.#checkedPrompt = undefined;
		if (!this.#maintenancePause?.paused || this.isCompacting) return;
		let storedLength = loop?.endedTurn?.length;
		if (storedLength === undefined) {
			// The same request sampled again: its messages may be stored by now, and it was checked the first time.
			if (loop) return;
			const stored = new Set(this.#host.messages());
			storedLength = activeMessages.findLastIndex(message => stored.has(message)) + 1;
			// The transcript was replaced after the run copied it, so what the run added cannot be told apart.
			if (storedLength === 0) return;
		}
		const added = activeMessages.slice(storedLength);
		const model = this.#model;
		const contextWindow = model?.contextWindow ?? 0;
		const settings = this.#compactionSettings;
		// Nothing new since the last check. A typed prompt had the pre-prompt one; a message that woke the session did not.
		if (added.every(message => checked?.has(message))) return;
		if (!model || settings.midTurnEnabled === false) return;
		if (!(await this.#host.persistTurnMessagesForMidRunCompaction(loop?.endedTurn?.context))) return;
		if (signal?.aborted || this.#host.isDisposed()) return;
		const nextRequestTokens = this.#billedRequestTokens(model, activeMessages, added);
		if (!shouldCompact(nextRequestTokens, contextWindow, settings)) return;
		await this.runAutoCompaction("threshold", false, {
			autoContinue: false,
			suppressContinuation: true,
			triggerContextTokens: nextRequestTokens,
			pendingContextTokens: this.#tokenizer.countMessages(added, { excludeEncryptedReasoning: true }),
			phase: "mid_turn",
			detachPostCommit: true,
		});
		if (signal?.aborted) return;
		replaceLiveMessages(activeMessages, [...this.#host.agent.state.messages, ...added]);
	}

	/**
	 * Compact continuing tool-loop runs before the next provider request.
	 *
	 * `onTurnEnd` is the safe boundary: tool results for the just-finished turn
	 * are already paired in `activeMessages`, the live array the agent loop reads
	 * before its next model call. Before compacting, the just-finished turn is
	 * synchronously persisted if async message hooks have not reached the normal
	 * append path yet.
	 */
	async maintainContextMidRun(
		activeMessages: AgentMessage[],
		signal: AbortSignal | undefined,
		context: AgentTurnEndContext | undefined,
	): Promise<void> {
		if (signal?.aborted || this.#host.isDisposed() || this.isCompacting) return;

		const ready = this.#readyCompaction;
		if (ready && context) {
			try {
				if (
					(await this.#host.persistTurnMessagesForMidRunCompaction(context)) &&
					!signal?.aborted &&
					(await ready.apply(activeMessages))
				) {
					return;
				}
			} catch (error) {
				ready.fail(error);
			}
		}
		// A user submission queued behind this turn goes out next, from a stop boundary too, so it gets what a typed
		// prompt gets before its request: the pass its composer chip previews, then the threshold check.
		const submission = this.#queuedSubmissionQuery(context);
		if ((!context?.willContinue && submission === undefined) || signal?.aborted) return;

		const model = this.#model;
		const contextWindow = model?.contextWindow ?? 0;
		if (contextWindow <= 0) return;
		let coldPassRan = false;
		if (submission !== undefined && model) {
			const cold = this.#takeColdCompactionState(model);
			coldPassRan =
				!cold.suppressed &&
				(await this.#runColdResumePass(model, contextWindow, cold.modelSwitched, submission, {
					activeMessages,
					context,
					signal,
				}));
			if (signal?.aborted) return;
		}
		const compactionSettings = this.#compactionSettings;
		const experimentalNewContextRequest =
			this.#usesExperimentalContextManagement() && this.#host.takeExperimentalContextRolloverRequest(context);

		// An explicit model-requested rollover bypasses the Auto-Compact toggle:
		// `new_context` already acknowledged the request, so silently dropping it
		// here would leave the model believing a boundary landed. Automatic
		// threshold rollover remains gated by `compaction.enabled`.
		if (
			(!compactionSettings.enabled && !experimentalNewContextRequest) ||
			(!this.#usesExperimentalContextManagement() && !hasConfiguredCompactionMethod(compactionSettings)) ||
			(!experimentalNewContextRequest && compactionSettings.midTurnEnabled === false)
		) {
			return;
		}
		if (experimentalNewContextRequest) {
			if (!(await this.#host.persistTurnMessagesForMidRunCompaction(context))) return;
			// An abort or disposal that raced the awaited persistence barrier must
			// not commit a boundary the interrupted turn never observed.
			if (signal?.aborted || this.#host.isDisposed()) return;
			const result = await this.runAutoCompaction("threshold", false, {
				autoContinue: false,
				suppressContinuation: true,
				phase: "mid_turn",
				detachPostCommit: true,
				explicitNewContextRequest: true,
			});

			if (result.automaticContinuationBlocked) {
				this.#midTurnCompactionDeadEnds.set(activeMessages, null);
				this.#midTurnDeadEndPendingPrePrompt = null;
			}
			if (signal?.aborted) return;
			this.#replaceActiveMessages(activeMessages);
			return;
		}

		const lastAssistantIndex = activeMessages.findLastIndex(message => message.role === "assistant");
		const lastAssistant = activeMessages[lastAssistantIndex];
		if (
			lastAssistant?.role !== "assistant" ||
			lastAssistant.stopReason === "aborted" ||
			lastAssistant.stopReason === "error"
		) {
			return;
		}

		// Decide from the live agent context before waiting for the asynchronous
		// session journal. Ordinary turns and grace-band deferrals do not await
		// persistence; rewrites and dead-end cut-point rechecks do. Awaiting it on every tool turn lets
		// a slow message_end listener leave the TUI "generating" with no provider
		// request or tool running.
		let serverTokens: number | undefined;
		if (model && this.#managesServerContext(model)) {
			if (coldPassRan) {
				// The cold pass persisted the turn. Only trust an anchor that survived the rewrite.
				serverTokens = this.#host.getServerManagedOccupancy(model)?.tokens;
			} else if (isAuthoritativeServerAnchor(lastAssistant, model)) {
				serverTokens =
					lastAssistant.usage.contextTokens +
					countServerOccupancyTail(this.#tokenizer, activeMessages, lastAssistantIndex);
			}
		}
		// Billing for the pre-pass history no longer measures the stored conversation.
		const triggerTokens =
			serverTokens ??
			compactionContextTokens(
				coldPassRan ? 0 : calculateContextTokens(lastAssistant.usage),
				this.#estimateStoredContextTokens(),
			);
		// As before a typed prompt, a pause needs the full figure even below the trigger.
		const contextTokens =
			model && this.#maintenancePause?.paused
				? Math.max(triggerTokens, this.#billedRequestTokens(model, activeMessages))
				: triggerTokens;
		// A bridge compaction replaced the long tool call's prompt-cache entry: its result lands here, whatever
		// the threshold says. One still summarizing leaves this turn on the old, still warm, context.
		if (this.#speculation?.bridge && this.#speculation.armed) {
			const bridged = this.#claimArmedSpeculation(contextTokens);
			if (bridged) {
				if (!(await this.#host.persistTurnMessagesForMidRunCompaction(context))) return;
				if (signal?.aborted || this.#host.isDisposed()) return;
				await this.runAutoCompaction("threshold", false, {
					autoContinue: false,
					suppressContinuation: true,
					triggerContextTokens: contextTokens,
					phase: "mid_turn",
					detachPostCommit: true,
					bridgeSpeculation: bridged,
				});
				if (signal?.aborted) return;
				this.#replaceActiveMessages(activeMessages);
				logger.debug("Bridge compaction committed between provider calls", {
					method: bridged.method,
					contextTokens,
				});
				return;
			}
		}
		const persistedDeadEnd = this.#midTurnCompactionDeadEnds.has(activeMessages);
		if (persistedDeadEnd) {
			if (!(await this.#host.persistTurnMessagesForMidRunCompaction(context))) return;
			if (signal?.aborted || this.#host.isDisposed()) return;
			// A prior boundary already ran maintenance/rescue and could not reduce
			// this turn. Re-running on every following tool boundary is wasted work
			// while no new cut point exists. Once a later tool turn advances the
			// cut point (`firstKeptEntryId`), compaction can summarize new history
			// and MUST re-arm rather than stay suppressed until provider overflow.
			const deadEndFirstKeptId = this.#midTurnCompactionDeadEnds.get(activeMessages);
			const prep = model
				? prepareCompaction(this.#host.sessionManager.getModelBranch(), compactionSettings, model, this.#tokenizer)
				: undefined;
			if (prep === undefined || (deadEndFirstKeptId !== null && prep.firstKeptEntryId === deadEndFirstKeptId)) {
				return;
			}
			this.#midTurnCompactionDeadEnds.delete(activeMessages);
			this.#midTurnDeadEndPendingPrePrompt = undefined;
		}
		if (!shouldCompact(contextTokens, contextWindow, compactionSettings)) {
			this.maybeStartSpeculativeCompaction(contextTokens, contextWindow);
			return;
		}
		// Grace band: keep the tool loop moving while a background speculation
		// (live or started here) produces the summary. Unless a prior dead end
		// needed its cut point rechecked, deferred boundaries never await the journal.
		if (this.deferThresholdCompactionToSpeculation(contextTokens, contextWindow)) {
			logger.debug("Mid-run threshold deferred to speculative compaction", {
				contextTokens,
				contextWindow,
			});
			return;
		}

		if (!persistedDeadEnd && !(await this.#host.persistTurnMessagesForMidRunCompaction(context))) return;

		// Promote to a larger-context sibling before compacting, mirroring the
		// pre-prompt (runPrePromptCompactionIfNeeded) and post-turn threshold
		// (checkCompaction) paths. Without this, a long mid-turn tool loop that
		// crosses the threshold compacts the history (and can hit the no-progress
		// dead-end on a single oversized turn) on a model that should have just
		// been promoted to a larger window instead.
		if (await this.#promoteContextModel()) {
			logger.debug("Mid-run context promotion avoided compaction", {
				contextTokens,
				contextWindow,
				from: `${model?.provider}/${model?.id}`,
			});
			return;
		}

		const messagesBefore = activeMessages.length;
		const failureBefore = this.#failedPasses;
		const result = await this.runAutoCompaction("threshold", false, {
			autoContinue: false,
			suppressContinuation: true,
			triggerContextTokens: contextTokens,
			// What the loop adds after this check is measured by {@link fitPausedRequest}.
			nextRequestTokens: model && this.#billedRequestTokens(model, activeMessages),
			phase: "mid_turn",
			detachPostCommit: true,
		});
		// A pause is checked at every step instead: a new cut point gives trim-only methods nothing to work with.
		// So is a pass with a failed request: the next one either gets through or starts the pause.
		const failed = this.#failedPasses !== undefined && this.#failedPasses !== failureBefore;
		if (result.automaticContinuationBlocked && !this.#maintenancePause?.paused && !failed) {
			const deadEndFirstKeptId = model
				? (prepareCompaction(this.#host.sessionManager.getModelBranch(), compactionSettings, model, this.#tokenizer)
						?.firstKeptEntryId ?? null)
				: null;
			this.#midTurnCompactionDeadEnds.set(activeMessages, deadEndFirstKeptId);
			this.#midTurnDeadEndPendingPrePrompt = deadEndFirstKeptId;
		}

		if (signal?.aborted) return;
		this.#replaceActiveMessages(activeMessages);
		const outcome = result.vetoedByHook
			? "vetoed"
			: result.automaticContinuationBlocked
				? "dead_end"
				: result.historyRewritten
					? "committed"
					: "unchanged";
		logger.debug("Mid-run compaction attempted between provider calls", {
			outcome,
			contextTokens,
			contextWindow,
			methods: resolveCompactionMethodOrder(compactionSettings.methodOrder),
			goalActive: this.#goalModeState?.enabled === true && this.#goalModeState.goal.status === "active",
			messagesBefore,
			messagesAfter: activeMessages.length,
		});
	}
	/**
	 * Check if context maintenance or promotion is needed and run it.
	 * Called after agent_end and before prompt submission.
	 *
	 * Four cases (in order):
	 * 1. Input overflow + promotion: promote to larger model, retry without maintenance.
	 * 2. Input overflow + no promotion target: run context maintenance, auto-retry on same model.
	 * 3. Output incomplete (stopReason === "length", e.g. `response.incomplete`): the
	 *    model exhausted its output budget. Try promotion; otherwise compact and
	 *    retry when the context is over threshold (the window, not the output cap,
	 *    ran out), retry as-is when the turn produced nothing actionable, and
	 *    keep a truncated deliverable with a warning otherwise.
	 * 4. Threshold: context over threshold, run context maintenance (no auto-retry).
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @param autoContinue Whether maintenance may schedule the agent-authored continuation prompt.
	 * @returns whether compaction/recovery scheduled a retry, auto-continue, or
	 *   queued-message drain that already owns the next turn. Callers MUST skip
	 *   `session_stop` and other agent continuations when `continuationScheduled`
	 *   is true.
	 */
	async checkCompaction(
		assistantMessage: AssistantMessage,
		skipAbortedCheck = true,
		autoContinue = true,
	): Promise<CompactionCheckResult> {
		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return COMPACTION_CHECK_NONE;
		const providerRequiresCompaction =
			assistantMessage.stopReason === "error" && assistantMessage.errorRequiresCompaction === true;
		// A signed-content 400 fails the same way however short the request gets (#15377).
		if (!providerRequiresCompaction && AIError.isSignedContentRejection(this.#model?.api, assistantMessage)) {
			return COMPACTION_CHECK_NONE;
		}
		const contextWindow = this.#model?.contextWindow ?? 0;
		const generation = this.#host.promptGeneration();
		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model.
		const sameModel =
			this.#model && assistantMessage.provider === this.#model.provider && assistantMessage.model === this.#model.id;
		// This handles the case where an error was kept after compaction (in the "kept" region).
		// The error shouldn't trigger another compaction since we already compacted.
		// Example: opus fails -> switch to codex -> compact -> switch back to opus -> opus error
		// is still in context but shouldn't trigger compaction again.
		const compactionEntry = this.#host.sessionManager.getLatestCompaction();
		const errorIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp < new Date(compactionEntry.timestamp).getTime();
		const payloadRejection =
			!providerRequiresCompaction &&
			sameModel &&
			!errorIsFromBeforeCompaction &&
			AIError.isPayloadRejection(assistantMessage);
		const ambiguousPayloadRejection =
			payloadRejection && AIError.is(assistantMessage.errorId, AIError.Flag.ContextOverflow);
		const storedTokens = payloadRejection && contextWindow > 0 ? this.#estimateStoredContextTokens() : 0;
		const reportedInputTokens =
			assistantMessage.usage.input + assistantMessage.usage.cacheRead + assistantMessage.usage.cacheWrite;
		const trustedPayloadRejection =
			payloadRejection &&
			contextWindow > 0 &&
			reportedInputTokens <= contextWindow &&
			storedTokens < contextWindow * PAYLOAD_REJECTION_OCCUPANCY_CEILING;
		// Provider-reported usage above a known window is authoritative proof of a
		// genuine token overflow (not a byte/media-only rejection), computed once
		// up front so both the media-exclusion decision below and the terminal
		// dead-end check further down agree with each other.
		const usageBackedOverflow = AIError.isUsageBackedContextOverflow(assistantMessage, contextWindow);
		// Concrete media-limit wording (e.g. "image count exceeds the limit of 20")
		// in the error text — computed up front (independent of window or
		// compaction availability) so both the media-exclusion decision below and
		// the terminal dead-end check further down agree with each other.
		const explicitMediaRejection =
			payloadRejection && hasExplicitMediaRejectionEvidence(assistantMessage.errorMessage);
		// `payloadRejection` alone is not sufficient reason to exclude media
		// compaction methods (snapcompact): a *usage-backed* overflow proves the
		// rejection is a genuine token-context problem, not a byte/media budget
		// one, so a user configured with e.g. `methodOrder: ["snapcompact"]` must
		// still be able to use it instead of being told no recovery exists.
		// Explicit media-limit evidence overrides that exception, though: usage
		// proving a token overflow doesn't negate a provider *simultaneously*
		// reporting an image-count limit, and snapcompact adds image frames before
		// retrying — guaranteeing the retry stays over that limit (#11482).
		const excludeMediaForPayloadRejection = payloadRejection && (!usageBackedOverflow || explicitMediaRejection);
		// Whether a compaction method actually exists to attempt shrinking the
		// history. Computed up front so the unknown-context-window branch below
		// can fall through to a real attempt instead of always assuming defeat.
		// Uses the same reason/model-specific selection as `runAutoCompaction`
		// (not just a non-empty `methodOrder`) so an unusable-for-overflow
		// configuration — e.g. `methodOrder: ["handoff"]`, or `snapcompact`-only
		// on a text-only model — isn't reported as available and then silently
		// no-ops instead of surfacing the payload-rejection notice (#11482).
		// For a payload rejection specifically, `snapcompact` is excluded from
		// this availability check too: it archives history onto base64 image
		// frames, which only grows the byte size a payload/byte-limit 413 is
		// already complaining about (#11482).
		// (Named distinctly from the `compactionSettings` used further down in
		// this function's later, unrelated threshold check.)
		const payloadCompactionSettings = this.#compactionSettings;
		const payloadModel = this.#model;
		const compactionAvailable =
			payloadCompactionSettings.enabled &&
			(this.#usesExperimentalContextManagement() ||
				hasUsableCompactionMethod(
					"overflow",
					payloadModel,
					payloadCompactionSettings,
					excludeMediaForPayloadRejection,
					this.#availability(),
				));
		// A cut point inside the failing turn is not older reclaimable history.
		// Require a delivered assistant turn in the part being summarized;
		// shake selects its own victims and has a no-progress guard.
		const payloadBranch = trustedPayloadRejection ? this.#host.sessionManager.getModelBranch() : undefined;
		const reclaimablePayloadHistory =
			trustedPayloadRejection &&
			compactionAvailable &&
			!explicitMediaRejection &&
			payloadModel !== undefined &&
			payloadBranch?.some(
				entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason !== "error",
			) === true &&
			(this.#usesExperimentalContextManagement() ||
				resolveCompactionMethodOrder(payloadCompactionSettings.methodOrder).some(candidate => {
					if (
						!isCompactionMethodUsable(
							candidate,
							"overflow",
							payloadModel,
							payloadCompactionSettings,
							true,
							this.#availability(),
						)
					)
						return false;
					if (candidate === "shake" || candidate === "spotlight" || candidate === "smolscan") return true;
					const preparation = prepareCompaction(
						payloadBranch,
						resolveMethodSettings(payloadCompactionSettings, candidate),
						payloadModel,
						this.#tokenizer,
					);
					return (
						preparation?.messagesToSummarize.some(
							message => message.role === "assistant" && message.stopReason !== "error",
						) === true
					);
				}));
		const unknownWindowDeadEnd =
			payloadRejection && contextWindow <= 0 && !ambiguousPayloadRejection && !compactionAvailable;
		// Explicit media evidence is a terminal signal independent of whether the
		// context window is known: a known window's `trustedPayloadRejection` only
		// requires local headroom, so a message like "too many images" can still
		// fail that check (e.g. the local estimate is near the occupancy ceiling)
		// and fall through to promotion/compaction despite proving an image-count
		// limit neither can raise. Gated to `!usageBackedOverflow` though: when
		// provider-reported usage *also* proves a genuine token overflow, that's a
		// real, separately fixable problem — compaction should still get a shot at
		// it (with media methods excluded per `excludeMediaForPayloadRejection`
		// above), not be discarded just because the same response also named a
		// media limit (#11482).
		if (
			unknownWindowDeadEnd ||
			(trustedPayloadRejection && !reclaimablePayloadHistory) ||
			(explicitMediaRejection && !usageBackedOverflow)
		) {
			// None of these branches has usage-backed overflow evidence; the
			// provider's byte/media limit can still be hit with local token headroom.
			this.#host.removeAssistantMessageFromActiveContext(assistantMessage);
			this.#host.retainTerminalFailure(assistantMessage);
			this.#host.emitNotice("warning", payloadRejectionNotice(storedTokens, contextWindow), "compaction");
			logger.debug("Payload-shaped 413 withheld from token compaction", {
				provider: assistantMessage.provider,
				model: assistantMessage.model,
				message: assistantMessage.errorMessage,
				storedTokens,
				contextWindow,
			});
			return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
		}
		const overflowEvidence =
			sameModel && !errorIsFromBeforeCompaction && AIError.isContextOverflow(assistantMessage, contextWindow);
		if (overflowEvidence || reclaimablePayloadHistory || (payloadRejection && !trustedPayloadRejection)) {
			this.#host.removeAssistantMessageFromActiveContext(assistantMessage);

			// A larger window cannot raise a byte limit or shrink server rebuild work.
			const promoted =
				!trustedPayloadRejection &&
				!providerRequiresCompaction &&
				(await this.#tryContextPromotion(assistantMessage));
			if (promoted) {
				await this.#host.dropPersistedAssistantTurn(assistantMessage);
				// Retry on the promoted (larger) model without compacting
				this.#host.scheduleAgentContinue({
					source: "context-promotion-overflow",
					delayMs: 100,
					generation,
				});
				return COMPACTION_CHECK_CONTINUATION;
			}

			if (
				providerRequiresCompaction &&
				this.#providerCompactRecoveryAttempts >= PROVIDER_COMPACT_RECOVERY_MAX_RETRIES
			) {
				const attempts = this.#providerCompactRecoveryAttempts;
				this.#providerCompactRecoveryAttempts = 0;
				this.#host.retainTerminalFailure(assistantMessage);
				this.#host.emitNotice(
					"warning",
					`Stopped automatic compaction recovery after ${attempts} attempts: the provider still requires a shorter history. Run /compact, /shake, or /new, or raise the provider's rebuild limit before retrying.`,
					"compaction",
				);
				return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
			}

			// No promotion target available fall through to compaction
			if (compactionAvailable) {
				if (providerRequiresCompaction) this.#providerCompactRecoveryAttempts++;
				const compactionResult = await this.#host.runRecoveryCompactionWithRollback("overflow", assistantMessage, {
					autoContinue,
					excludeMediaMethods: excludeMediaForPayloadRejection,
					suppressContinuation: providerRequiresCompaction,
				});
				if (providerRequiresCompaction && !compactionResult.continuationScheduled) {
					// A failed pass can restore the rejected turn; keep it visible out of context.
					if (compactionResult.historyRewritten !== true) {
						this.#host.removeAssistantMessageFromActiveContext(assistantMessage);
					}
					this.#providerCompactRecoveryAttempts = 0;
					this.#host.retainTerminalFailure(assistantMessage);
					if (compactionResult.automaticContinuationBlocked === true) return compactionResult;
					this.#host.emitNotice(
						"warning",
						"This provider needs a shorter history, but automatic compaction could not shrink it further. Use /compact, /shake, or /new before retrying.",
						"compaction",
					);
					return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
				}
				// A statically usable method (per `hasUsableCompactionMethod`) can still
				// reclaim nothing at runtime — e.g. `methodOrder: ["shake"]` with no
				// heavy/droppable content on a plain text history — or `runAutoCompaction`
				// itself can already return `automaticContinuationBlocked` without a
				// rewrite (e.g. a single oversized latest turn `prepareCompaction` can't
				// shrink). Either way, when a payload rejection sees no history rewrite
				// and no scheduled continuation, `runRecoveryCompactionWithRollback` has
				// already restored the failed turn into active context (and, unless
				// already blocked, an unconverted no-op result here has neither a
				// scheduled continuation nor a block: the caller would treat it as an
				// ordinary turn end and could resubmit the same oversized history on the
				// next auto-continue, looping the same 413 silently with no notice ever
				// shown) (#11482).
				if (
					payloadRejection &&
					!compactionResult.continuationScheduled &&
					compactionResult.historyRewritten !== true
				) {
					// `runRecoveryCompactionWithRollback`'s no-rewrite path re-appends the
					// failed turn to active context (so it isn't silently lost) before
					// returning here. Unlike the immediate and no-method dead ends above/
					// below, this branch discovers the no-progress outcome only *after*
					// that restoration, so it must re-remove the turn itself — otherwise
					// the next prompt's pre-prompt maintenance finds the same error via
					// `#findLastAssistantMessage()` and repeats this entire no-progress
					// compaction + warning before accepting new input (#11482). The
					// persisted session history (separate from this active-context view)
					// still keeps the turn visible.
					this.#host.removeAssistantMessageFromActiveContext(assistantMessage);
					this.#host.retainTerminalFailure(assistantMessage);
					if (compactionResult.automaticContinuationBlocked === true) {
						// `runAutoCompaction` already blocked and emitted its own notice for
						// this outcome (e.g. its own compaction dead end) — only the cleanup
						// above was missing; forward its result unchanged (#11482).
						return compactionResult;
					}
					// Same usage-backed/byte-shaped notice selection as the sibling
					// "no compaction available" dead end below: a payload rejection
					// with provider-reported usage above the window IS a genuine
					// token-context problem even though compaction (attempted here,
					// unsuccessfully) couldn't resolve it — say so accurately instead
					// of always claiming "not a token problem" (#11482).
					this.#host.emitNotice(
						"warning",
						usageBackedOverflow
							? usageOverflowDeadEndNotice(reportedInputTokens, contextWindow)
							: payloadRejectionNotice(storedTokens, contextWindow),
						"compaction",
					);
					logger.debug("Payload-shaped 413 compaction attempt made no progress; blocking automatic continuation", {
						provider: assistantMessage.provider,
						model: assistantMessage.model,
						message: assistantMessage.errorMessage,
						storedTokens,
						contextWindow,
					});
					return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
				}
				// No retry replaces the failed turn, so it stays the run's outcome for
				// post-settle readers (print mode, task executor) instead of whatever
				// assistant message preceded it.
				if (!compactionResult.continuationScheduled) {
					this.#host.retainTerminalFailure(assistantMessage);
				}
				return compactionResult;
			}
			if (payloadRejection) {
				this.#host.retainTerminalFailure(assistantMessage);
				this.#host.emitNotice(
					"warning",
					usageBackedOverflow
						? usageOverflowDeadEndNotice(reportedInputTokens, contextWindow)
						: payloadRejectionNotice(storedTokens, contextWindow),
					"compaction",
				);
				logger.debug("Payload-shaped 413 has no runnable recovery; blocking automatic continuation", {
					provider: assistantMessage.provider,
					model: assistantMessage.model,
					message: assistantMessage.errorMessage,
					storedTokens,
					contextWindow,
				});
				return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
			}
			if (providerRequiresCompaction) {
				this.#providerCompactRecoveryAttempts = 0;
				this.#host.retainTerminalFailure(assistantMessage);
				this.#host.emitNotice(
					"warning",
					"This provider needs a shorter history. Use /compact before retrying.",
					"compaction",
				);
				return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
			}
			this.#host.retainTerminalFailure(assistantMessage);
			return COMPACTION_CHECK_NONE;
		}
		// A context promotion can land while the failing call is already in
		// flight (or on a run whose loop predates the switch): the overflow
		// error then arrives stamped with the pre-promotion model while
		// `this.#host.model()` is already the promoted target. The sameModel guard
		// above deliberately ignores stale foreign-model errors, but this
		// state is not stale — recover exactly like the promotion path:
		// drop the dead turn and retry on the already-promoted model. Gated
		// narrowly on "current model IS the failed model's promotion target
		// with a strictly larger window" so genuinely stale errors from
		// old user-switched models keep surfacing untouched.
		if (
			!providerRequiresCompaction &&
			!sameModel &&
			autoContinue &&
			!errorIsFromBeforeCompaction &&
			assistantMessage.stopReason === "error" &&
			this.#model &&
			contextWindow > 0 &&
			cfgContextPromotionEnabled.get(this.#host.settings)
		) {
			const foundModel = this.#host.modelRegistry.find(assistantMessage.provider, assistantMessage.model);
			const failedModel = foundModel && this.#host.modelRegistry.fitContextWindow(foundModel, this.#host.settings);
			const failedWindow = failedModel?.contextWindow ?? 0;
			const promotionTarget = failedModel
				? resolveContextPromotionConfiguredTarget(failedModel, this.#host.modelRegistry.getAvailable())
				: undefined;
			if (
				failedModel &&
				failedWindow > 0 &&
				contextWindow > failedWindow &&
				promotionTarget &&
				modelsAreEqual(promotionTarget, this.#model) &&
				AIError.isContextOverflow(assistantMessage, failedWindow)
			) {
				this.#host.removeAssistantMessageFromActiveContext(assistantMessage);
				await this.#host.dropPersistedAssistantTurn(assistantMessage);
				logger.debug("Overflow on pre-promotion model; retrying on promoted model", {
					failed: `${assistantMessage.provider}/${assistantMessage.model}`,
					current: `${this.#model.provider}/${this.#model.id}`,
				});
				this.#host.scheduleAgentContinue({
					source: "promoted-model-overflow",
					delayMs: 100,
					generation,
				});
				return COMPACTION_CHECK_CONTINUATION;
			}
		}

		// Case 3: Output-side incomplete — `response.incomplete` from OpenAI Responses
		// (and Codex), Anthropic `max_tokens` / `model_context_window_exceeded`, all
		// map to stopReason === "length". Promotion if available; compaction only
		// when the window is what ran out, since shrinking the input cannot raise an
		// output cap. Unlike overflow, the *input* is fine, so a reachable handoff
		// preference may run.
		if (sameModel && !errorIsFromBeforeCompaction && assistantMessage.stopReason === "length") {
			const incompleteCompactionSettings = this.#compactionSettings;
			const incompleteContextTokens = calculateContextTokens(assistantMessage.usage);
			// The cut output is dropped before the next request, so only the prompt
			// counts against the configured trigger (#15870). Subtract the output from
			// occupancy rather than reading prompt buckets: an authoritative
			// `usage.contextTokens` (Cursor checkpoints) already includes this turn's
			// output. Prompt + output still marks the window itself as what ran out
			// (e.g. Anthropic `model_context_window_exceeded`), measured against the
			// window's own prompt budget rather than a trigger the user may have set
			// far lower.
			const incompletePromptTokens = Math.max(0, incompleteContextTokens - assistantMessage.usage.output);
			// Unknown windows keep compacting: there is no evidence the window had room.
			const windowExhausted =
				contextWindow <= 0 ||
				incompletePromptTokens > resolveThresholdTokens(contextWindow, incompleteCompactionSettings) ||
				incompleteContextTokens > promptBudgetTokens(contextWindow, incompleteCompactionSettings);
			if (!windowExhausted && assistantTurnDelivered(assistantMessage)) {
				// The output cap truncated a real deliverable with the window still open:
				// neither a larger window nor compaction buys output room, and a retry
				// would regenerate the same truncation. Keep it and let the user steer.
				logger.warn("response.incomplete: output cap reached below compaction threshold; keeping truncated turn", {
					model: `${assistantMessage.provider}/${assistantMessage.model}`,
					promptTokens: incompletePromptTokens,
					outputTokens: assistantMessage.usage.output,
				});
				this.#host.emitNotice(
					"warning",
					`Response hit the ${assistantMessage.provider}/${assistantMessage.model} output limit (${assistantMessage.usage.output} tokens) and was truncated.`,
					"compaction",
				);
				return COMPACTION_CHECK_NONE;
			}

			// Same active-context vs persisted-history split as the overflow path
			// above: clear the dead turn from agent state so it cannot be replayed,
			// but keep it on the branch unless promotion or compaction actually runs.
			this.#host.removeAssistantMessageFromActiveContext(assistantMessage);

			const promoted = await this.#tryContextPromotion(assistantMessage);
			if (promoted) {
				await this.#host.dropPersistedAssistantTurn(assistantMessage);
				this.#incompleteRecoveryAttempts = 0;
				logger.debug("Context promotion triggered by response.incomplete (length stop)", {
					from: `${assistantMessage.provider}/${assistantMessage.model}`,
				});
				this.#host.scheduleAgentContinue({
					source: "context-promotion-incomplete",
					delayMs: 100,
					generation,
				});
				return COMPACTION_CHECK_CONTINUATION;
			}

			if (
				incompleteCompactionSettings.enabled &&
				(this.#usesExperimentalContextManagement() || hasConfiguredCompactionMethod(incompleteCompactionSettings))
			) {
				// Bound the loop: a model that keeps returning an empty `length` turn
				// (zero usage, no content) re-triggers compaction + shake-retry forever
				// otherwise, persisting an empty assistant turn each pass (#10594). Count
				// no-progress incomplete recoveries; past the cap, drop the dead turn,
				// surface an actionable error, and stop scheduling continuations. Any
				// turn that produced actionable output already reset the counter
				// (noteAssistantTurn), so a genuinely truncated turn that resumes
				// after compaction is never cut short.
				if (this.#incompleteRecoveryAttempts >= INCOMPLETE_RECOVERY_MAX_RETRIES) {
					const attempts = this.#incompleteRecoveryAttempts;
					this.#incompleteRecoveryAttempts = 0;
					const droppedEntryId = await this.#host.dropPersistedAssistantTurn(assistantMessage);
					// Reparenting the live branch is insufficient when this terminal path
					// appends no successor: on restart, the loader selects the last physical
					// journal entry and revives the discarded length turn. Persist the branch
					// marker/rewrite before blocking further continuation.
					if (droppedEntryId) await this.#host.sessionManager.discardEntryDurably(droppedEntryId);
					const finalError = `Length-stop recovery gave up after ${attempts} consecutive \`length\` responses from ${assistantMessage.provider}/${assistantMessage.model} with no text or tool call. Try switching models or raising the model's max output tokens.`;
					logger.warn("response.incomplete recovery cap reached; halting retries", {
						model: `${assistantMessage.provider}/${assistantMessage.model}`,
						attempts,
					});
					this.#host.emitNotice("error", finalError, "compaction");
					// Without this the dropped turn leaves no error behind, so the task
					// executor reads the run as idle and re-prompts it into the same loop.
					this.#host.retainTerminalFailure({ ...assistantMessage, stopReason: "error", errorMessage: finalError });
					return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
				}
				this.#incompleteRecoveryAttempts++;
				if (!windowExhausted) {
					// Nothing delivered and the window still has room: compaction would
					// only rewrite history the next attempt does not need shrunk.
					await this.#host.dropPersistedAssistantTurn(assistantMessage);
					// The dropped turn spent the output cap on reasoning. Re-sending the
					// same context re-runs the same plan into the same cap, so tell the
					// model what happened and to act in smaller steps.
					if (assistantMessage.usage.output > 0) {
						this.#host.agent.appendMessage({
							role: "developer",
							content: [
								{
									type: "text",
									text: prompt.render(lengthStopRetryTemplate, {
										outputTokens: assistantMessage.usage.output,
										retryCount: this.#incompleteRecoveryAttempts,
										maxRetries: INCOMPLETE_RECOVERY_MAX_RETRIES,
									}),
								},
							],
							attribution: "agent",
							timestamp: Date.now(),
						});
					}
					logger.debug("Retrying response.incomplete without compaction (below threshold)", {
						model: `${assistantMessage.provider}/${assistantMessage.model}`,
						promptTokens: incompletePromptTokens,
						attempt: this.#incompleteRecoveryAttempts,
					});
					this.#host.scheduleAgentContinue({ source: "incomplete-retry", delayMs: 100, generation });
					return COMPACTION_CHECK_CONTINUATION;
				}
				logger.debug("Compaction triggered by response.incomplete (length stop, no promotion target)", {
					model: `${assistantMessage.provider}/${assistantMessage.model}`,
					methods: resolveCompactionMethodOrder(incompleteCompactionSettings.methodOrder),
					attempt: this.#incompleteRecoveryAttempts,
				});
				return await this.#host.runRecoveryCompactionWithRollback("incomplete", assistantMessage, {
					autoContinue,
					triggerContextTokens: calculateContextTokens(assistantMessage.usage),
				});
			}
			// Neither promotion nor compaction is available — surface the dead-end so
			// the user understands why the turn yielded with nothing.
			logger.warn("response.incomplete with no recovery path (promotion + compaction both unavailable)", {
				model: `${assistantMessage.provider}/${assistantMessage.model}`,
			});
			return COMPACTION_CHECK_NONE;
		}

		// Stale-result pass runs every turn, before any threshold gating: it is
		// cheap (bails when no candidate) and independent of the compaction
		// setting.
		const supersedeResult = this.#usesExperimentalContextManagement()
			? undefined
			: await this.#pruneStaleToolResults();

		const compactionSettings = this.#compactionSettings;
		if (
			!compactionSettings.enabled ||
			(!this.#usesExperimentalContextManagement() && !hasConfiguredCompactionMethod(compactionSettings))
		)
			return COMPACTION_CHECK_NONE;

		// Case 4: Threshold - turn succeeded but context is getting large
		// Skip if this was an error (non-overflow errors don't have usage data)
		if (assistantMessage.stopReason === "error") return COMPACTION_CHECK_NONE;
		const maintenanceTokensFreed = supersedeResult?.tokensSaved ?? 0;
		// `errorIsFromBeforeCompaction` (computed above) is the general
		// "this assistant message predates the latest compaction" predicate here,
		// not just an error-specific one; alias it locally so the threshold intent
		// reads clearly (#3412 review).
		const assistantPredatesCompaction = errorIsFromBeforeCompaction;
		// An assistant that predates the latest compaction carries stale, pre-rewrite
		// `usage`: the scheduled auto-continue re-enters this check with the kept
		// assistant (#promptWithMessage → checkCompaction), and its old high prompt
		// count would re-trip the threshold on a freshly compacted history. Drop the
		// stale provider number for those messages and let the live stored estimate
		// (the floor applied below) drive the decision instead.
		const assistantUsageContextTokens = assistantPredatesCompaction
			? 0
			: calculateContextTokens(assistantMessage.usage);
		const model = this.#model;
		const serverManaged = model !== undefined && this.#managesServerContext(model);
		const serverTokens =
			serverManaged && !assistantPredatesCompaction && isAuthoritativeServerAnchor(assistantMessage, model)
				? assistantMessage.usage.contextTokens
				: undefined;
		const storedContextTokens = serverTokens === undefined ? this.#estimateStoredContextTokens() : undefined;
		// Pruning frees bytes for the NEXT prompt; it does not change the size of
		// the prompt the LLM just billed for. Earlier revisions subtracted the
		// per-turn supersede/prune `tokensSaved` from the threshold input, which
		// let a long-running `/goal` session sit above `compaction.thresholdTokens`
		// indefinitely whenever per-turn pruning saved enough to drop the
		// post-prune estimate below the user-configured trigger — the visible
		// context (anchored to the same provider billing) still showed >threshold,
		// but `shouldCompact` no-op'd (#3174). Anchor the initial trigger on the
		// last turn's billed context tokens, floored by the post-prune
		// stored-conversation estimate so a payload-compression hook still can't
		// deflate the trigger.
		const contextTokens =
			serverTokens ?? compactionContextTokens(assistantUsageContextTokens, storedContextTokens ?? 0);
		const postMaintenanceContextTokens =
			serverManaged || maintenanceTokensFreed <= 0
				? contextTokens
				: compactionContextTokens(
						Math.max(0, assistantUsageContextTokens - maintenanceTokensFreed),
						storedContextTokens ?? 0,
					);
		const thresholdTokens = resolveThresholdTokens(contextWindow, compactionSettings);
		const shouldThresholdCompact = shouldCompact(contextTokens, contextWindow, compactionSettings);
		logger.debug("Auto-compaction threshold decision", {
			phase: "post-agent-end",
			goalModeEnabled: this.#goalModeState?.enabled === true,
			goalStatus: this.#goalModeState?.goal.status,
			stopReason: assistantMessage.stopReason,
			sameModel: sameModel === true,
			contextWindow,
			methods: resolveCompactionMethodOrder(compactionSettings.methodOrder),
			thresholdTokens,
			assistantUsageContextTokens,
			storedContextTokens,
			resolvedContextTokens: contextTokens,
			postMaintenanceContextTokens,
			maintenanceTokensFreed,
			shouldCompact: shouldThresholdCompact,
			contextPromotionEnabled: cfgContextPromotionEnabled.get(this.#host.settings) === true,
		});
		if (shouldThresholdCompact) {
			// Grace band: a live (or just-started) background speculation absorbs
			// the blocking summarization; the session stays responsive and the
			// armed result lands at the next boundary. Deferral delays promotion
			// by at most the band — the eventual real pass still promotes first.
			if (this.deferThresholdCompactionToSpeculation(postMaintenanceContextTokens, contextWindow)) {
				logger.debug("Post-turn threshold deferred to speculative compaction", {
					postMaintenanceContextTokens,
					contextWindow,
				});
				return COMPACTION_CHECK_NONE;
			}
			// Try promotion first — if a larger model is available, switch instead of compacting
			const promoted = await this.#tryContextPromotion(assistantMessage);
			if (!promoted) {
				return await this.runAutoCompaction("threshold", false, {
					autoContinue,
					triggerContextTokens: postMaintenanceContextTokens,
					// The trigger figure holds the whole output, also reasoning that is never sent back.
					nextRequestTokens:
						model &&
						Math.min(postMaintenanceContextTokens, this.#billedRequestTokens(model, this.#host.messages())),
					phase: "pre_turn",
					terminalTextAnswer: isTerminalTextAssistantAnswer(assistantMessage),
				});
			}
			logger.debug("Auto-compaction threshold satisfied but context promotion took over", {
				contextTokens,
				contextWindow,
				model: `${assistantMessage.provider}/${assistantMessage.model}`,
			});
		} else {
			this.maybeStartSpeculativeCompaction(contextTokens, contextWindow);
		}
		return COMPACTION_CHECK_NONE;
	}

	/**
	 * Attempt context promotion to a larger model.
	 * Returns true if promotion succeeded (caller should retry without compacting).
	 */
	async #tryContextPromotion(assistantMessage: AssistantMessage): Promise<boolean> {
		const currentModel = this.#model;
		if (!currentModel) return false;
		// The overflow/length error may have come from a model the user already
		// switched away from; only promote when the failing turn was this model.
		if (assistantMessage.provider !== currentModel.provider || assistantMessage.model !== currentModel.id)
			return false;
		return this.#promoteContextModel();
	}

	/**
	 * Switch to a larger-context sibling when context promotion is enabled and a
	 * target with a strictly larger window (and a usable key) exists. Returns true
	 * when the model was switched, so the caller can retry without compacting.
	 * Message-independent core shared by the post-turn overflow path
	 * ({@link #tryContextPromotion}) and the pre-prompt threshold path
	 * ({@link runPrePromptCompactionIfNeeded}).
	 */
	async #promoteContextModel(): Promise<boolean> {
		if (!cfgContextPromotionEnabled.get(this.#host.settings) || this.#host.modelFallbackDisabled?.()) return false;
		const currentModel = this.#model;
		if (!currentModel) return false;
		const contextWindow = currentModel.contextWindow ?? 0;
		if (contextWindow <= 0) return false;
		const targetModel = await this.resolveContextPromotionTarget(currentModel, contextWindow);
		if (!targetModel) return false;

		try {
			await this.#host.setModelTemporary(targetModel, undefined, { ephemeral: true });
			logger.debug("Context promotion switched model on overflow", {
				from: `${currentModel.provider}/${currentModel.id}`,
				to: `${targetModel.provider}/${targetModel.id}`,
			});
			return true;
		} catch (error) {
			logger.warn("Context promotion failed", {
				from: `${currentModel.provider}/${currentModel.id}`,
				to: `${targetModel.provider}/${targetModel.id}`,
				error: String(error),
			});
			return false;
		}
	}

	async resolveContextPromotionTarget(
		currentModel: Model,
		contextWindow: number,
		signal?: AbortSignal,
	): Promise<Model | undefined> {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length === 0) return undefined;

		const configured = resolveContextPromotionConfiguredTarget(currentModel, availableModels);
		// Judge the window this session would actually run the target with.
		const candidate = configured && this.#host.modelRegistry.fitContextWindow(configured, this.#host.settings);
		if (!candidate) return undefined;
		if (modelsAreEqual(candidate, currentModel)) return undefined;
		if (candidate.contextWindow == null || candidate.contextWindow <= contextWindow) return undefined;
		// A larger window only helps when the target reads this same context. One
		// that cannot replay the compaction it stands on reads the history behind
		// it instead, so promote only when that history fits too.
		const branch = this.#host.sessionManager.getBranch();
		if (
			getReadableCompactionEntry(branch, candidate) !== getReadableCompactionEntry(branch, currentModel) &&
			!this.contextFitsModel(candidate)
		) {
			return undefined;
		}
		const apiKey = await this.#host.modelRegistry.getApiKey(candidate, this.#host.sessionId(), { signal });
		if (!apiKey) return undefined;
		return candidate;
	}

	#getCompactionModelCandidates(availableModels: Model[], filter?: (model: Model) => boolean): Model[] {
		return this.resolveCompactionModelCandidates(this.#model, availableModels, filter);
	}

	resolveCompactionModelCandidates(
		preferredModel: Model | null | undefined,
		availableModels: Model[],
		filter?: (model: Model) => boolean,
	): Model[] {
		// Shared catalog rows carry the registry's extended-window opt-ins; judge
		// and compact with the window this session's settings select.
		const registry = this.#host.modelRegistry;
		const settings = this.#host.settings;
		availableModels = availableModels.map(model => registry.fitContextWindow(model, settings));
		const candidates: Model[] = [];
		const seen = new Set<string>();
		const activeProvider = this.#model?.provider;
		const offline = cfgOffline.get(settings);
		// Offline mode keeps auxiliary requests on the active provider.
		const offlineBlocked = (model: Model): boolean =>
			offline && (!activeProvider || model.provider !== activeProvider);

		const addCandidate = (model: Model | undefined): void => {
			if (!model || offlineBlocked(model)) return;
			const key = `${model.provider}/${model.id}`;
			if (seen.has(key)) return;
			seen.add(key);
			// `seen` still tracks rejected models so the largest-context fallback
			// scan below doesn't reintroduce them; the filter just suppresses
			// inclusion in this caller's candidate chain.
			if (filter && !filter(model)) return;
			candidates.push(model);
		};

		if (preferredModel) {
			addCandidate(resolveCompactionConfiguredTarget(preferredModel, availableModels));
		}
		addCandidate(preferredModel ?? undefined);
		for (const role of CHAT_MODEL_ROLE_IDS) {
			addCandidate(
				resolveRoleModelFull(this.#host.settings, role, availableModels, preferredModel ?? undefined).model,
			);
		}

		const sortedByContext = [...availableModels].sort((a, b) => (b.contextWindow ?? 0) - (a.contextWindow ?? 0));
		for (const model of sortedByContext) {
			// Offline skips other providers' models without consuming the single
			// largest-context slot; a caller-filter rejection still consumes it.
			if (offlineBlocked(model)) continue;
			if (!seen.has(`${model.provider}/${model.id}`)) {
				addCandidate(model);
				break;
			}
		}

		return candidates;
	}

	#buildCompactionAuthError(): Error {
		const currentModel = this.#model;
		if (!currentModel) {
			return new Error(
				"Compaction requires a model with usable credentials, but no authenticated compaction model is available.",
			);
		}
		return new Error(
			`Compaction requires usable credentials for ${currentModel.provider}/${currentModel.id}. ` +
				`Configure ${currentModel.provider} credentials or assign an authenticated fallback role such as modelRoles.smol.`,
		);
	}

	/**
	 * Reporter for the spend of one compaction attempt under `method`. Only the
	 * spend needs journaling: the summary lands on the compaction entry.
	 */
	#journalCompaction(method: CompactionMethod): CompletionJournal | undefined {
		return journalCompletion(this.#host.sessionManager, { purpose: `compaction:${method}`, usageOnly: true });
	}

	/**
	 * History conversion for a summary request to `candidate`. A summary carries history as text, so when the
	 * candidate or the session's model cannot see images, each summarized image is described first and its
	 * description stands in for it.
	 */
	async #summaryConvertToLlm(
		preparation: CompactionPreparation,
		candidate: Model,
		signal: AbortSignal,
	): Promise<(messages: AgentMessage[]) => Message[]> {
		const describeFor = this.#host.imageDescriptionModel(candidate);
		if (describeFor) {
			await this.#host.prepareImageDescriptions(
				[...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
				describeFor,
				signal,
			);
		}
		return messages =>
			this.#host.convertToLlmForSideRequest(messages, candidate, { withImageDescriptions: !!describeFor });
	}

	async #compactWithFallbackModel(
		method: CompactionMethod,
		preparation: CompactionPreparation,
		customInstructions: string | undefined,
		signal: AbortSignal,
		options?: SummaryOptions,
		precomputedCandidates?: Model[],
		/** Sees every provider attempt's response, billed or failed, beside the spend journal. */
		onAttempt?: (message: AssistantMessage) => void,
	): Promise<CompactionResult> {
		const candidates =
			precomputedCandidates ?? this.#getCompactionModelCandidates(this.#host.modelRegistry.getAvailable());
		const telemetry = resolveTelemetry(this.#host.agent.telemetry, this.#host.sessionId());
		let nativeCompactionFailure: { error: NativeCompactionError; provider: string } | undefined;
		let requested = false;
		const compactionJournal = this.#journalCompaction(method);
		const journal: CompletionJournal | undefined =
			onAttempt === undefined
				? compactionJournal
				: message => {
						compactionJournal?.(message);
						onAttempt(message);
					};

		for (const candidate of candidates) {
			const apiKey = await this.#host.modelRegistry.getApiKey(candidate, this.#host.sessionId());
			if (!apiKey) continue;
			requested = true;
			throwIfNativeCompactionFailureBlocks(nativeCompactionFailure, candidate, preparation.settings);

			try {
				const convertToLlm = await this.#summaryConvertToLlm(preparation, candidate, signal);
				return await compact(
					this.#host.obfuscatePreparationForProvider(preparation),
					candidate,
					this.#host.modelRegistry.resolver(candidate, this.#host.sessionId()),
					this.#host.obfuscateTextForProvider(customInstructions),
					signal,
					{
						...options,
						...this.#sessionSummaryOptions(candidate, convertToLlm, telemetry),
						onPayload: this.#host.extensionRunner?.hasHandlers("before_provider_request")
							? (payload, model, signal) =>
									this.#host.extensionRunner?.emitBeforeProviderRequest(payload, model, signal)
							: undefined,
						// Route every summarization HTTP request through the
						// session's side-stream transport so the provider
						// concurrency cap (e.g. providers.ollama-cloud.maxConcurrency)
						// brackets compaction the same way it brackets the live
						// agent turn — without this, multiple ollama-cloud
						// subagents auto/manually compacting issued uncapped
						// summary requests in parallel (chatgpt-codex review on
						// #3751).
						completeImpl: async (requestModel, requestContext, requestOptions) => {
							const stream = await this.#host.sideStreamFn(requestModel, requestContext, requestOptions);
							const message = await stream.result();
							// One call per provider attempt, so a retried or failed one is billed too.
							journal?.(message);
							return message;
						},
						onRemoteUsage: journal,
					},
				);
			} catch (error) {
				const id = AIError.classify(error instanceof NativeCompactionError ? error.cause : error, candidate.api);
				if (AIError.is(id, AIError.Flag.AuthFailed)) continue;
				if (error instanceof NativeCompactionError) {
					nativeCompactionFailure ??= { error, provider: candidate.provider };
					continue;
				}
				throw error;
			}
		}

		if (nativeCompactionFailure) throw nativeCompactionFailure.error;
		const authError = this.#buildCompactionAuthError();
		throw requested ? authError : new MethodUnavailableError(authError.message);
	}

	/** compact() options shared by the manual and auto summarization calls on `candidate`. */
	#sessionSummaryOptions(
		candidate: Model,
		convertToLlm: SummaryOptions["convertToLlm"],
		telemetry: SummaryOptions["telemetry"],
	): SummaryOptions {
		return {
			metadata: this.#host.agent.metadataForProvider(candidate.provider),
			convertToLlm,
			buildProviderContext: (summarized, retained, signal, model) =>
				this.#host.buildLiveProviderContext(summarized, retained, signal, model),
			isUserAuthored: isUserAuthoredMessage,
			telemetry,
			// Honor the user's /model thinking selection (incl. `off`). Clamped per-model
			// inside compact() via resolveCompactionEffort so unsupported-effort models
			// (xai-oauth/grok-build) don't trip requireSupportedEffort.
			thinkingLevel: this.#host.thinkingLevel(),
			...this.#host.conversationReasoningPolicy(candidate),
			liveEffort: modelsAreEqual(candidate, this.#host.model())
				? { effort: this.#host.agent.state.thinkingLevel }
				: undefined,
			tools: this.#host.agent.state.tools,
			sessionId: this.#host.sessionId(),
			// Explicit cache keys only (never a sessionId fallback): V2
			// treats any truthy key as provenance for x-opencode-session.
			// Conventional summaries run on `candidate`; remote compaction
			// may send a different api/model, so it is gated separately.
			promptCacheKey: this.#host.getPromptCacheKeyForModel(candidate),
			remotePromptCacheKey: this.#host.getPromptCacheKeyForModel(remoteCompactionPolicyModel(candidate)),
			// The live turns' route, so compaction reads their cache and keeps their socket.
			cacheAffinitySessionId: resolveCacheAffinitySessionId({
				cacheAffinitySessionId: this.#host.forkCacheAffinitySessionId(candidate),
				cacheRetention: configuredCacheRetention(this.#host.settings),
			}),
			providerSessionState: this.#host.providerSessionState,
			preferWebsockets: this.#host.preferWebsockets(candidate),
			textVerbosity: this.#host.conversationTextVerbosity?.(candidate) ?? cfgTextVerbosity.get(this.#host.settings),
			codexAccessPrograms: cfgProvidersOpenaiCodexDaybreak.get(this.#host.settings),
		};
	}

	async #prepareCompactionFromHooks(
		preparation: CompactionPreparation,
		hookCompaction: CompactionResult | undefined,
		/** Aborts backend recall when compaction is cancelled or superseded. */
		signal: AbortSignal,
	): Promise<
		| {
				kind: "fromHook";
				summary: string;
				shortSummary: string | undefined;
				firstKeptEntryId: string;
				tokensBefore: number;
				details: unknown;
				preserveData: Record<string, unknown> | undefined;
				providerReplayThroughEntryId: string | undefined;
		  }
		| {
				kind: "needsLlm";
				hookContext: string[] | undefined;
				loadMemoryContext: () => Promise<string[] | undefined>;
				hookPrompt: string | undefined;
				preserveData: Record<string, unknown> | undefined;
		  }
	> {
		let hookContext: string[] | undefined;
		let hookPrompt: string | undefined;
		let preserveData: Record<string, unknown> | undefined;

		if (!hookCompaction && this.#host.extensionRunner?.hasHandlers("session.compacting")) {
			const compactMessages = preparation.messagesToSummarize.concat(preparation.turnPrefixMessages);
			const result = (await this.#host.extensionRunner.emit({
				type: "session.compacting",
				sessionId: this.#host.sessionId(),
				messages: compactMessages,
			})) as { context?: string[]; prompt?: string; preserveData?: Record<string, unknown> } | undefined;

			hookContext = result?.context;
			hookPrompt = result?.prompt;
			preserveData = result?.preserveData;
		}

		if (hookCompaction) {
			preserveData ??= hookCompaction.preserveData;
			return {
				kind: "fromHook",
				summary: hookCompaction.summary,
				shortSummary: hookCompaction.shortSummary,
				firstKeptEntryId: hookCompaction.firstKeptEntryId,
				tokensBefore: hookCompaction.tokensBefore,
				details: hookCompaction.details,
				preserveData,
				providerReplayThroughEntryId: hookCompaction.providerReplayThroughEntryId,
			};
		}

		let memoryContext: Promise<string[] | undefined> | undefined;
		return {
			kind: "needsLlm",
			hookContext,
			hookPrompt,
			preserveData,
			loadMemoryContext: () =>
				(memoryContext ??= this.#collectMemoryBackendContext(preparation, signal).then(context =>
					context ? [context] : undefined,
				)),
		};
	}

	/** Window-independent frame cap for `model`: the bundled default, the per-request payload budget and the provider
	 *  image budget. */
	#snapcompactFrameHardCap(shape: snapcompact.Shape, model: Model | undefined = this.#model): number {
		return Math.min(
			snapcompact.MAX_FRAMES_DEFAULT,
			snapcompact.maxFramesForDataBudget(shape, snapcompact.frameDataBytesBudget(model)),
			snapcompact.providerFrameBudget(model),
		);
	}

	/**
	 * Cap on snapcompact frames, sized from the room under the compaction
	 * trigger rather than the window: {@link SNAPCOMPACT_ARCHIVE_SHARE} of
	 * `threshold − (system prompt + tools + kept recent + cap reserve)`, never
	 * past {@link SNAPCOMPACT_POST_COMPACTION_TARGET} of the threshold, and never
	 * past what the post-compaction context can carry without busting the model
	 * window. Charges each frame {@link snapcompact.plannedFrameTokens}, never
	 * less than the per-frame price the tokenizer will bill, so picking
	 * `maxFrames` from this helper makes
	 * {@link #projectSnapcompactContextTokens} succeed by construction. A reader
	 * of text in place of frames is charged the text each frame holds instead
	 * ({@link snapcompactFrameCost}), which bounds the archive's kept source.
	 *
	 * Skip vs. cap use different reserves on purpose. The **skip** decision
	 * (return `0`) trips only when kept-recent plus non-message tokens already
	 * eat the entire `ctxWindow − reserve` envelope: at that point no archive
	 * shape — frame-bearing or text-only — can fit, and the caller MUST
	 * shortcut to the LLM summarizer instead of re-running snapcompact to
	 * re-emit the "could not bring the context under the limit" warning every
	 * threshold tick. The **cap** calculation subtracts a shape-aware reserve
	 * (`2 × geometry(shape).capacity` chars worth of text edges, billed at the
	 * tiktoken cl100k baseline, plus a 2k summary-template allowance) sized
	 * from the same `shape` snapcompact will use, so the projection still
	 * passes once frames land — but it MUST NOT gate the skip decision, since
	 * a frame-less archive (`text.length <= 2 * edgeCap` short-circuit in
	 * `planArchive`) typically costs only a few hundred tokens of summary
	 * lead and would fit under residual headroom far smaller than the cap
	 * reserve (chatgpt-codex reviews on #3249).
	 *
	 * Returns `1` when the frame charge would overflow but the text-only path
	 * still has room: snapcompact's planner picks the frame-less layout
	 * automatically when the discarded text fits in the edges, so giving it
	 * the minimum cap lets it succeed instead of being skipped outright.
	 *
	 * Without this cap, the bundled `MAX_FRAMES_DEFAULT = 80` × 5024 tokens =
	 * ~402k frame-token projection always overflows any sub-1M-token window
	 * (issue #3247).
	 */
	#computeSnapcompactMaxFrames(
		preparation: CompactionPreparation,
		settings: EngineCompactionSettings,
		pendingTokens: number,
	): number {
		const ctxWindow = this.#model?.contextWindow ?? 0;
		const shape = snapcompact.resolveShape(this.#model, cfgSnapcompactShape.get(this.#host.settings));
		if (ctxWindow <= 0) return this.#snapcompactFrameHardCap(shape);
		const reserve = effectiveReserveTokens(ctxWindow, settings);
		const nonMessageTokens = computeNonMessageTokens(
			this.#host.nonMessageTokenSource(),
			this.#tokenizer,
			this.#host.settings.revision,
		);
		const baseTokens = nonMessageTokens + this.#tokenizer.countMessages(preparation.recentMessages);
		const totalBudget = ctxWindow - reserve;
		// Skip iff there is no headroom whatsoever; a text-only archive costs
		// far less than the cap reserve below, so any positive residual is
		// worth attempting and the projection guard catches actual overflow.
		if (baseTokens >= totalBudget) return 0;
		// Cap reserve mirrors what `countMessage(summaryMessage)` will charge
		// when frames > 0: `countTokens(summaryTemplate ‖ textHead ‖ textTail)`
		// plus each frame at the reading model's frame price. Resolve the shape this
		// snapcompact pass will actually use (matches the `shape` argument
		// passed to `snapcompact.compact` in the auto and manual paths) so the
		// text-edge cost reflects the live frame geometry rather than a fixed
		// approximation. Reviewer (chatgpt-codex on #3249): a 4k reserve
		// undersized the ~7k text-edge cost on the default Anthropic
		// 11on16-bw shape, so the projection then rejected the `maxFrames`
		// the cap had picked and the warning loop reappeared.
		//
		// - `textHead` and `textTail` each consume up to `geometry.capacity`
		//   chars when frames > 0 (one HQ-capacity page per edge: see
		//   `TEXT_EDGE_PAGES = 1` in `planArchive`), so 2 × capacity chars
		//   total. Per-shape capacity: Anthropic 11on16-bw ~13.9k, Opus
		//   1932px ~21k, Gemini 8on22-bw 2048px ~23.8k, OpenAI 1568px ~13.9k.
		// - tiktoken cl100k ≈ 4 chars/token on ASCII (verified empirically
		//   for prose, code, and JSON); a 1.15 multiplier absorbs tokenizer
		//   drift on denser content ({@link archiveTextTokens}).
		// - Summary template (intro + FILES section + grid notes) bills
		//   ~2k tokens for typical sessions.
		const capReserve = snapcompactTextReserveTokens(shape);
		const thresholdTokens = resolveThresholdTokens(ctxWindow, settings);
		// The trigger counts kept turns without opaque reasoning replay bytes and
		// sees the pending prompt too; the window fit keeps the full count.
		const fixedTokens =
			nonMessageTokens +
			this.#tokenizer.countMessages(preparation.recentMessages, { excludeEncryptedReasoning: true }) +
			pendingTokens +
			capReserve;
		const roomBudget = Math.min(
			SNAPCOMPACT_ARCHIVE_SHARE * (thresholdTokens - fixedTokens),
			SNAPCOMPACT_POST_COMPACTION_TARGET * thresholdTokens - fixedTokens,
		);
		const frameBudget = Math.min(totalBudget - baseTokens - capReserve, roomBudget);
		const frameCost = snapcompactFrameCost(this.#model, shape);
		if (roomBudget < frameCost) {
			logger.warn("Snapcompact archive has no room under the compaction trigger", {
				model: this.#model?.id,
				thresholdTokens,
				fixedTokens,
			});
		}
		if (frameBudget < frameCost) return 1;
		return Math.min(Math.floor(frameBudget / frameCost), this.#snapcompactFrameHardCap(shape));
	}

	/**
	 * Pick the snapcompact shape for `preparation`'s history and check the font can render it.
	 * The resolved shape is what {@link snapcompact.compact} would pick from the same probe text,
	 * so callers pass it through instead of letting compact resolve it again.
	 * Serializing a long history runs as the `compaction.snapcompact` loop phase; the font scan
	 * runs on a native worker, since its first call in a process reads every installed font.
	 */
	async #snapcompactPreflight(
		preparation: CompactionPreparation,
		includeThinking: boolean,
		shapeSetting: snapcompact.ShapeVariantName | "auto",
	): Promise<snapcompact.ShapeScan> {
		const probeText = withLoopPhase("compaction.snapcompact", () => {
			const text = snapcompact.serializeConversation(
				convertForSnapcompact(preparation.messagesToSummarize.concat(preparation.turnPrefixMessages)),
				{ includeThinking },
			);
			return snapcompact.renderabilityProbeText(
				text,
				preparation.previousPreserveData,
				preparation.previousSummary,
				includeThinking,
			);
		});
		return snapcompact.resolveShapeAndScan(probeText, this.#model, shapeSetting);
	}

	#snapcompactFramePayloadBytes(result: snapcompact.CompactionResult): number {
		const archive = snapcompact.getPreservedArchive(result.preserveData);
		return archive ? snapcompact.frameDataBytes(archive.frames) : 0;
	}

	/** What the active tokenizer charges for `archive`'s frames inside a compaction summary. */
	#snapcompactArchiveFrameTokens(archive: snapcompact.Archive): number {
		const timestamp = new Date(0).toISOString();
		const blocks = archive.frames.map(frame => ({ type: "image" as const, data: frame.data, mimeType: "image/png" }));
		return (
			this.#tokenizer.countMessage(createCompactionSummaryMessage("", 0, timestamp, { blocks })) -
			this.#tokenizer.countMessage(createCompactionSummaryMessage("", 0, timestamp))
		);
	}

	/** Tokens the live model's window leaves after the compaction reserve; unbounded when the window is unknown. */
	#contextTokenBudget(settings: EngineCompactionSettings): number {
		const ctxWindow = this.#model?.contextWindow ?? 0;
		return ctxWindow > 0 ? ctxWindow - effectiveReserveTokens(ctxWindow, settings) : Number.POSITIVE_INFINITY;
	}

	/**
	 * Render the snapcompact archive at `options.maxFrames`, then re-render it
	 * with the oldest frames dropped while it breaks either budget, at most
	 * twice (the second pass absorbs per-frame variance):
	 * - {@link snapcompact.frameDataBytesBudget} for the active model: the cap from
	 *   {@link #computeSnapcompactMaxFrames} sizes bytes from a per-shape
	 *   estimate, and denser frames (for example, CJK prose) run
	 *   heavier, so the fit is `frames × budget / payload`;
	 * - {@link SNAPCOMPACT_POST_COMPACTION_TARGET} of the threshold, counting
	 *   `pendingTokens` (a pre-prompt pass's prompt, not yet in the session):
	 *   the cap reserves text from an estimate that can run short, so the fit
	 *   drops the measured excess at the archive's mean frame price (for a
	 *   reader of text in place of frames, the measured text a frame holds:
	 *   {@link #textFramesThatFit}).
	 * A single frame cannot shrink further, so 60% is a sizing target, not a
	 * guarantee. A payload still over budget is logged and rejected (`undefined`), and
	 * passes that need the recovery band reject a context above it
	 * ({@link #snapcompactLeavesNoHeadroom}).
	 */
	async #renderSnapcompactArchive(
		preparation: CompactionPreparation,
		options: snapcompact.Options<AgentMessage>,
		settings: EngineCompactionSettings,
		pendingTokens: number,
	): Promise<snapcompact.CompactionResult | undefined> {
		let result = await snapcompact.compact(preparation, options);
		let framePayloadBytes = this.#snapcompactFramePayloadBytes(result);
		const ctxWindow = this.#model?.contextWindow ?? 0;
		const frameByteBudget = snapcompact.frameDataBytesBudget(this.#model);
		const targetTokens =
			ctxWindow > 0
				? Math.floor(SNAPCOMPACT_POST_COMPACTION_TARGET * resolveThresholdTokens(ctxWindow, settings))
				: Number.POSITIVE_INFINITY;
		const readsFrames = !this.#model || !archiveReader(this.#model).withoutFrames;
		for (let rerender = 0; rerender < 2; rerender++) {
			const archive = snapcompact.getPreservedArchive(result.preserveData);
			if (!archive) break;
			const frames = archive.frames.length;
			let maxFrames = frames;
			if (framePayloadBytes > frameByteBudget) {
				maxFrames = Math.floor((frames * frameByteBudget) / framePayloadBytes);
			}
			const projected =
				this.#projectSnapcompactContextTokens(preparation, result, { excludeEncryptedReasoning: true }) +
				pendingTokens;
			if (projected > targetTokens && frames > 1) {
				const fit = readsFrames
					? frames -
						Math.ceil((projected - targetTokens) / (this.#snapcompactArchiveFrameTokens(archive) / frames))
					: this.#textFramesThatFit(archive, projected, targetTokens);
				maxFrames = Math.min(maxFrames, Math.max(1, fit));
			}
			if (maxFrames < 1 || maxFrames >= frames) break;
			logger.debug("Snapcompact re-rendering the archive at fewer frames", {
				model: this.#model?.id,
				frames,
				framePayloadBytes,
				projected,
				targetTokens,
				maxFrames,
			});
			result = await snapcompact.compact(preparation, { ...options, maxFrames });
			framePayloadBytes = this.#snapcompactFramePayloadBytes(result);
		}
		// The rebuild puts the summarized span's user prompts beside the archive; they
		// get the room the frames leave under the target. An unknown window leaves the
		// configured budget.
		if (Number.isFinite(targetTokens)) {
			const projected =
				this.#projectSnapcompactContextTokens(preparation, result, { excludeEncryptedReasoning: true }) +
				pendingTokens;
			result = this.#withRetainedPromptBudget(
				result,
				this.#host.sessionManager.getModelBranch(),
				targetTokens - projected,
			);
		} else {
			// A budget carried from the previous archive was sized for another trigger.
			result = { ...result, preserveData: withoutRetainedPromptBudget(result.preserveData) };
		}
		const finalFrameByteBudget = snapcompact.frameDataBytesBudget(this.#model);
		if (framePayloadBytes > finalFrameByteBudget) {
			logger.warn("Snapcompact exceeded the per-request frame payload budget", {
				model: this.#model?.id,
				framePayloadBytes,
				budget: finalFrameByteBudget,
			});
			return undefined;
		}
		return result;
	}

	/**
	 * Frames of `archive` a reader of its text keeps within `targetTokens` of a
	 * context measured at `projectedTokens`, at the text each imaged frame holds
	 * as the tokenizer counts it (dense text such as CJK costs several times the
	 * chars-per-token estimate). `readBudget` is the reader's text budget when
	 * the measure read the archive through it (it may cut the archive short of
	 * its source, so the room is estimated from that budget); the caller's next
	 * render measures it again.
	 */
	#textFramesThatFit(
		archive: snapcompact.Archive,
		projectedTokens: number,
		targetTokens: number,
		readBudget?: number,
	): number {
		const text = archive.text ?? "";
		const imaged = text.slice(archive.textHead?.length ?? 0, text.length - (archive.textTail?.length ?? 0));
		const sourceTokens = this.#tokenizer.countTokens(text);
		const imagedTokens = this.#tokenizer.countTokens(imaged);
		const readTokens = Math.min(sourceTokens, readBudget ?? sourceTokens);
		const room = targetTokens - (projectedTokens - readTokens) - (sourceTokens - imagedTokens);
		return Math.floor((room * archive.frames.length) / imagedTokens);
	}

	/**
	 * Whether a rendered archive (plus a pre-prompt pass's pending prompt)
	 * would leave the compacted context above
	 * `COMPACTION_RECOVERY_BAND × threshold`, the band
	 * {@link #compactionCreatedHeadroom} requires after a threshold pass.
	 * Committing such an archive there only re-enters the no-headroom rescue, so
	 * the pass rejects it and lets the next configured method try; with no later
	 * usable summarizing method it keeps an archive that still fits the window. Overflow and
	 * incomplete recovery retry the turn and need only the window fit
	 * ({@link #compactionCreatedRetryFit}), idle passes check neither, and manual
	 * `/compact` keeps its window-fit check: the user asked for it.
	 */
	#snapcompactLeavesNoHeadroom(projectedTokens: number, settings: EngineCompactionSettings): boolean {
		const ctxWindow = this.#model?.contextWindow ?? 0;
		if (ctxWindow <= 0) return false;
		return projectedTokens > Math.floor(resolveThresholdTokens(ctxWindow, settings) * COMPACTION_RECOVERY_BAND);
	}

	#deadEndRemedies(defaultRemedies: string, implicatedFrames: number): string {
		if (implicatedFrames <= 0) return defaultRemedies;
		return `reduce archived image frames (${implicatedFrames} held) — providers often bill vision media separately from tokens; ${defaultRemedies}`;
	}

	/**
	 * Project the post-compaction context size of a snapcompact result: kept
	 * recent messages + the summary message as the active model reads it (with
	 * its re-attached frames, or the archive's whole text in their place for a
	 * reader of text, which {@link #archiveTextBudget} leaves whole once it fits
	 * the target) + the fixed non-message overhead (system prompt + tools).
	 * Mirrors how the compacted context is rebuilt, so the estimate matches the
	 * wire shape, and lets the caller decide whether snapcompact brought the
	 * context under the window or should fall back to an LLM summary.
	 */
	#projectSnapcompactContextTokens(
		preparation: CompactionPreparation,
		result: snapcompact.CompactionResult,
		options?: MessageCountOptions,
	): number {
		const original = snapcompact.getPreservedArchive(result.preserveData);
		const model = this.#model;
		const reader = model && archiveReader(model);
		const view =
			original && reader?.withoutFrames && !keepsFrames(reader, original)
				? snapcompact.viewWithoutFrames(result.summary, original, { includeThinking: !reader.excludeThinking })
				: undefined;
		const archive = view?.archive ?? original;
		const blocks = archive
			? snapcompact.historyBlocks(archive, { maxFrameDataBytes: snapcompact.frameDataBytesBudget(model) })
			: undefined;
		const summaryMessage = createCompactionSummaryMessage(
			view?.summary ?? result.summary,
			result.tokensBefore,
			new Date().toISOString(),
			{
				shortSummary: result.shortSummary,
				blocks,
			},
		);
		let tokens =
			computeNonMessageTokens(this.#host.nonMessageTokenSource(), this.#tokenizer, this.#host.settings.revision) +
			this.#tokenizer.countMessage(summaryMessage);
		tokens += this.#tokenizer.countMessages(preparation.recentMessages, options);
		return tokens;
	}

	/**
	 * Estimated context tokens after a compaction commit. The projection uses the
	 * same synthetic compaction boundary and `buildSessionContext` conversion as
	 * the post-commit rebuild, so message-bearing custom entries and branch
	 * summaries are counted alongside ordinary messages. The result is persisted
	 * as `tokensAfter` on the entry so the transcript divider can show the before
	 * → after amounts.
	 */
	#projectCompactedContextTokens(args: CompactionProjectionArgs): number {
		return this.#projectCompactionContextTokens(args);
	}

	#projectCompactionContextTokens(args: CompactionProjectionArgs): number {
		const nonMessageTokens = computeNonMessageTokens(
			this.#host.nonMessageTokenSource(),
			this.#tokenizer,
			this.#host.settings.revision,
		);
		const branch = this.#host.sessionManager.getBranch();
		const leaf = branch.at(-1);
		const archive = snapcompact.getPreservedArchive(args.preserveData);
		const blocks = archive
			? snapcompact.historyBlocks(archive, { maxFrameDataBytes: snapcompact.frameDataBytesBudget(this.#model) })
			: undefined;
		if (!leaf) {
			const summaryMessage = createCompactionSummaryMessage(
				args.summary,
				args.tokensBefore,
				new Date().toISOString(),
				{
					shortSummary: args.shortSummary,
					method: args.method,
					blocks,
				},
			);
			const following = args.followingMessage ? [args.followingMessage] : [];
			return nonMessageTokens + this.#countProjectedMessages([summaryMessage, ...following]);
		}
		const pending: CompactionEntry = {
			type: "compaction",
			id: `${leaf.id}:compaction-tokens-projection`,
			parentId: leaf.id,
			timestamp: new Date().toISOString(),
			summary: args.summary,
			shortSummary: args.shortSummary,
			firstKeptEntryId: args.firstKeptEntryId,
			tokensBefore: args.tokensBefore,
			method: args.method,
			details: args.details,
			preserveData: args.preserveData,
			providerReplayThroughEntryId: args.providerReplayThroughEntryId,
		};
		const projected: SessionEntry[] = [...branch, pending];
		if (args.followingMessage) {
			projected.push({
				type: "message",
				id: `${pending.id}:following`,
				parentId: pending.id,
				timestamp: pending.timestamp,
				message: args.followingMessage,
			});
		}
		const rebuilt = buildSessionContext(projected, undefined, undefined, this.#contextBuildOptions);
		return nonMessageTokens + this.#countProjectedMessages(rebuilt.messages, projected);
	}

	/**
	 * Count a rebuilt context the way {@link #estimateStoredContextTokens} will once it is committed:
	 * a summary carrying frames is counted as itself so each frame gets the active model's frame
	 * price, and an archive as the active model reads it ({@link #messagesAsRead}), found among
	 * `entries` (the projected branch when the compaction is not committed yet). Native Responses
	 * history replaces the display summary and excludes opaque ciphertext.
	 */
	#countProjectedMessages(
		rebuilt: AgentMessage[],
		entries: readonly SessionEntry[] = this.#host.sessionManager.getBranchView(),
	): number {
		const messages = this.#messagesAsRead(rebuilt, entries);
		const options = { excludeEncryptedReasoning: true } as const;
		const archives: AgentMessage[] = [];
		const rest: AgentMessage[] = [];
		let nativeHistoryTokens = 0;
		for (const message of messages) {
			if (message.role === "compactionSummary" && message.providerPayload?.type === "openaiResponsesHistory") {
				nativeHistoryTokens += countResponsesHistoryTokens(message.providerPayload.items, this.#tokenizer);
				continue;
			}
			const hasFrames =
				message.role === "compactionSummary" &&
				(message.blocks !== undefined || message.retainedPrompts !== undefined || message.images !== undefined);
			(hasFrames ? archives : rest).push(message);
		}
		return (
			nativeHistoryTokens +
			this.#tokenizer.countMessages(archives, options) +
			this.#tokenizer.countMessages(convertToLlm(rest, this.#model), options)
		);
	}

	/**
	 * Current branch context tokens in the same `buildSessionContext` +
	 * {@link #countProjectedMessages} domain as {@link #projectCompactionContextTokens}.
	 */
	#projectCurrentBranchContextTokens(branch: SessionEntry[] = this.#host.sessionManager.getBranch()): number {
		const nonMessageTokens = computeNonMessageTokens(
			this.#host.nonMessageTokenSource(),
			this.#tokenizer,
			this.#host.settings.revision,
		);
		if (branch.length === 0) return nonMessageTokens;
		const current = buildSessionContext(branch, undefined, undefined, this.#contextBuildOptions);
		return nonMessageTokens + this.#countProjectedMessages(current.messages);
	}

	/**
	 * Whether a candidate compaction genuinely shrinks the context. Checks both
	 * the trigger/usage baseline (`effectiveTokensBefore`) and — whenever the
	 * replaced branch region exceeds the fixed summary wrapper overhead or
	 * already carries a previous summary — the local branch projection
	 * (`#projectCurrentBranchContextTokens`).
	 */
	#compactionReducesContext(
		preparation: CompactionPreparation,
		branch: SessionEntry[],
		branchBefore: number,
		firstKeptEntryId: string,
		projectedAfter: number,
		effectiveTokensBefore: number,
		method?: CompactionMethod,
	): boolean {
		const nonMessageTokens = computeNonMessageTokens(
			this.#host.nonMessageTokenSource(),
			this.#tokenizer,
			this.#host.settings.revision,
		);
		const firstKeptIdx = firstKeptEntryId ? branch.findIndex(entry => entry.id === firstKeptEntryId) : -1;
		const keptEntries = firstKeptIdx >= 0 ? branch.slice(firstKeptIdx) : [];
		const keptContext =
			keptEntries.length > 0
				? buildSessionContext(keptEntries, undefined, undefined, this.#contextBuildOptions)
				: undefined;
		const keptTokens = keptContext
			? this.#countProjectedMessages(keptContext.messages)
			: this.#countProjectedMessages(preparation.recentMessages);
		const replacedBranchTokens = Math.max(0, branchBefore - nonMessageTokens - keptTokens);
		const emptyWrapperTokens = this.#countProjectedMessages([
			createCompactionSummaryMessage("", 0, new Date(0).toISOString(), { method }),
		]);
		const hasRealReplacedHistory =
			replacedBranchTokens > emptyWrapperTokens || preparation.previousSummary !== undefined;
		const maxBaseline = Math.max(effectiveTokensBefore, branchBefore);
		if ((hasRealReplacedHistory || effectiveTokensBefore > emptyWrapperTokens) && projectedAfter >= maxBaseline) {
			return false;
		}
		if (hasRealReplacedHistory && projectedAfter >= branchBefore) {
			return false;
		}
		return true;
	}

	/**
	 * Project `tokensAfter` for a notes-backed rollover from the same
	 * reconstruction the commit will perform. The rollover details cause
	 * `buildSessionContext` to retain the user-attributed request and injected
	 * notebook in addition to the summary and kept tail. Pure projection: the
	 * synthetic entry never reaches the journal, and the value remains a local
	 * estimate, not provider-billed usage.
	 */
	#projectExperimentalContextRolloverTokens(args: CompactionProjectionArgs): number {
		return this.#projectCompactionContextTokens({
			...args,
			details: { kind: "experimental-context-rollover", version: 1 },
		});
	}

	#fixedContextExceedsRecoveryBand(): boolean {
		const contextWindow = this.#model?.contextWindow ?? 0;
		if (contextWindow <= 0) return false;
		const recoveryBand = Math.floor(
			resolveThresholdTokens(contextWindow, this.#compactionSettings) * COMPACTION_RECOVERY_BAND,
		);
		return (
			computeNonMessageTokens(this.#host.nonMessageTokenSource(), this.#tokenizer, this.#host.settings.revision) >
			recoveryBand
		);
	}

	/**
	 * When the system prompt and tool schemas alone exceed the recovery band, no
	 * threshold pass can land under it, and re-running one every turn loops
	 * (#18589). Returns the blocking result (warning once per session), or
	 * `undefined` when compaction can still help.
	 */
	#thresholdFixedContextDeadEnd(): CompactionCheckResult | undefined {
		if (!this.#fixedContextExceedsRecoveryBand()) {
			this.#fixedContextDeadEndNotifiedSessionId = undefined;
			return undefined;
		}
		const sessionId = this.#host.sessionManager.getSessionId();
		if (this.#fixedContextDeadEndNotifiedSessionId !== sessionId) {
			this.#host.emitNotice("warning", FIXED_CONTEXT_DEAD_END_WARNING, "compaction");
			this.#fixedContextDeadEndNotifiedSessionId = sessionId;
		}
		return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
	}

	#compactionDeadEndWarning(remedies: string): string {
		if (this.#fixedContextExceedsRecoveryBand()) return FIXED_CONTEXT_DEAD_END_WARNING;
		return (
			"Compaction freed too little context to make progress — pausing automatic maintenance to avoid a compaction loop. " +
			`The most recent turn alone is too large to reduce further; ${remedies} or switch to a larger-context model.`
		);
	}

	/**
	 * Post-maintenance progress check for the context-full / snapcompact tail.
	 *
	 * After `appendCompaction` rewrote history and `replaceMessages` swapped in the
	 * compacted context, measure the residual context off the live message set and
	 * decide whether maintenance actually created headroom. Mirrors the shake
	 * recovery-band logic (#2275): a session whose single most-recent turn already
	 * blows the threshold cannot be reduced by compaction (findCutPoint keeps that
	 * turn verbatim), so re-firing on the next agent_end just thrashes. We only
	 * report progress when residual context lands at or below
	 * `COMPACTION_RECOVERY_BAND × threshold` — a band that sits strictly under the
	 * compaction threshold, so reaching it guarantees the next turn cannot
	 * re-trip threshold compaction.
	 *
	 * When the model/window is unknown we cannot evaluate the band, so we
	 * optimistically allow the continuation (preserving prior behavior).
	 * `pendingTokens` (see {@link #archiveTextPendingTokens}) shares the band.
	 */
	#compactionCreatedHeadroom(pendingTokens = 0): boolean {
		const contextWindow = this.#model?.contextWindow ?? 0;
		if (contextWindow <= 0) return true;
		const compactionSettings = this.#compactionSettings;
		const usedTokens = compactionContextTokens(
			this.#host.getContextUsage({ contextWindow })?.tokens ?? 0,
			this.#estimateStoredContextTokens(),
		);
		// Both counts price the just-committed summary's frames: the local one
		// counts the live messages, and usage has no provider anchor past the new
		// compaction, so it counts them too (an in-flight request rebased onto
		// them). A reader of the archive's text is sent the text in their place
		// once the next model call swaps it in.
		const residualTokens = this.#readsArchiveText()
			? Math.max(0, usedTokens + (this.#unswappedArchiveTokens() ?? 0))
			: usedTokens;
		const thresholdTokens = resolveThresholdTokens(contextWindow, compactionSettings);
		const recoveryBand = Math.floor(thresholdTokens * COMPACTION_RECOVERY_BAND);
		// Residual at/below the band is authoritative headroom: the band sits
		// strictly under the compaction threshold, so the next turn cannot
		// re-trip threshold compaction regardless of how little this pass shaved.
		// Don't add a secondary "smaller than the trigger" guard — when stale/
		// tool-output pruning already dropped context under the band before this
		// pass, the trigger is itself sub-band, and requiring a strict reduction
		// would suppress a valid continuation and emit a false no-progress warning
		// even though compaction left the session safe.
		return residualTokens + pendingTokens <= recoveryBand;
	}

	/**
	 * Whether the active model takes images but reads `archive` (by default the
	 * branch's latest) as text (catalog `snapcompact-text-archive`): its
	 * post-commit and dead-end checks count a pre-prompt pass's pending prompt
	 * ({@link #archiveTextPendingTokens}) and price the archive as text. Every
	 * other reader, and this one on an archive whose frames it keeps
	 * ({@link keepsFrames}), measures persisted history and frames as on main.
	 */
	#readsArchiveText(
		archive = snapcompact.getPreservedArchive(this.#host.sessionManager.getLatestCompaction()?.preserveData),
	): boolean {
		const reader = this.#model && archiveReader(this.#model);
		return (
			reader !== undefined &&
			reader.withoutFrames &&
			reader.readsImages &&
			!(archive !== undefined && keepsFrames(reader, archive))
		);
	}

	/** The share of a pre-prompt pass's pending prompt (not yet in the session) its headroom check and dead-end rescue count. */
	#archiveTextPendingTokens(pendingTokens: number | undefined): number {
		return this.#readsArchiveText() ? (pendingTokens ?? 0) : 0;
	}

	/** Whether `reader` cannot replay the native compaction that the active model reads, nor hold the history behind it. */
	overrunsNativeCompaction(reader: Model): boolean {
		const entry = this.#model && getReadableCompactionEntry(this.#host.sessionManager.getBranch(), this.#model);
		return !!entry && !canReplayRemoteCompaction(entry.preserveData, reader) && !this.contextFitsModel(reader);
	}

	/**
	 * Whether the stored context, as `model` reads it, fits `model`'s usable window
	 * (`contextWindow - reserve`), using the same reserve resolution as
	 * compaction. This is deliberately independent of `compaction.enabled`: an
	 * oversized request overflows the provider whether or not compaction would
	 * have run, so a fit check must judge the raw budget.
	 *
	 * The default absolute reserve can exceed bundled small-context windows, or
	 * nearly consume a 16k-class window; those known-impossible defaults fall
	 * back to the proportional 15% reserve. Explicit valid reserves still define
	 * the usable prompt budget so callers do not enter headroom the user
	 * intentionally reserved.
	 *
	 * Used by the retry-fallback selector to skip a candidate whose window cannot
	 * hold the retry context before switching onto it, and (via
	 * {@link #compactionCreatedRetryFit}) to decide whether an overflow recovery
	 * produced a retryable prompt. `excludedMessage` identifies a failed assistant
	 * turn that will be removed before retrying; subtracting it makes the selector
	 * judge the request that will actually be sent. When the window is unknown we
	 * cannot evaluate the budget, so we optimistically report a fit (preserving
	 * prior behavior). A model that stands on another compaction boundary (see
	 * `BuildSessionContextOptions.model`) is judged on its own rebuilt context,
	 * so a switch never lands on re-expanded history its window cannot hold.
	 */
	contextFitsModel(model: Model, excludedMessage?: AssistantMessage): boolean {
		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return true;
		const fitBudget = Math.max(
			0,
			contextWindow - resolveBudgetReserveTokens(contextWindow, this.#compactionSettings),
		);
		const messages = this.#host.messages();
		const activeExcludedMessage = excludedMessage && messages.includes(excludedMessage) ? excludedMessage : undefined;
		// Provider usage describes the active model's last request, so the failed
		// turn comes off it at the active model's count. The local floor counts
		// what `model` itself would be sent: another reader drops the active
		// model's natively replayed reasoning, a cold session drops its own, and
		// a reader of text in place of frames gets each archive as text.
		const providerExcludedTokens = activeExcludedMessage ? this.#tokenizer.countMessage(activeExcludedMessage) : 0;
		const tokenizerOptions = {
			nativeHistoryReplay: openAIResponsesReplaysNativeHistory(model, this.#host.providerSessionState),
		};
		const tokenizer = this.#tokenizer.countsAlike(model, tokenizerOptions)
			? this.#tokenizer
			: new Tokenizer(model, tokenizerOptions);
		const storedExcludedTokens = activeExcludedMessage
			? tokenizer.countMessage(activeExcludedMessage, { excludeEncryptedReasoning: true })
			: 0;
		const branch = this.#host.sessionManager.getBranch();
		if (
			this.#model &&
			getReadableCompactionEntry(branch, model) !== getReadableCompactionEntry(branch, this.#model)
		) {
			// `model` stands on another compaction boundary than the active model
			// (it cannot replay a provider-native compaction, or can replay one the
			// active model cannot), so neither the provider usage nor the live
			// messages describe what it would be sent: count its own context.
			const readerMessages = this.#host.buildDisplaySessionContext(model).messages;
			// The rebuild can return copies (secret deobfuscation), so the failed turn also matches by what
			// it holds; at most one message is dropped, newest first, so an earlier reply sharing its
			// millisecond stays counted.
			const excludedIndex = activeExcludedMessage
				? readerMessages.findLastIndex(
						message =>
							message === activeExcludedMessage ||
							(message.role === "assistant" &&
								message.timestamp === activeExcludedMessage.timestamp &&
								Bun.deepEquals(message.content, activeExcludedMessage.content)),
					)
				: -1;
			const sentMessages =
				excludedIndex === -1 ? readerMessages : readerMessages.filter((_, index) => index !== excludedIndex);
			const readerTokens =
				computeNonMessageTokens(this.#host.nonMessageTokenSource(), tokenizer, this.#host.settings.revision) +
				tokenizer.countMessages(this.#messagesAsRead(sentMessages, branch, model), {
					excludeEncryptedReasoning: true,
				});
			return readerTokens <= fitBudget;
		}
		// Provider usage carries the reasoning the active model's request replayed,
		// so it moves into `model`'s domain by the difference in replayed
		// reasoning. Usage leaves out the anchor turn's own output, so this may
		// subtract reasoning it never held; the local floor below still bounds it.
		let replayedReasoningShift = 0;
		if (tokenizer !== this.#tokenizer) {
			const retained = activeExcludedMessage ? messages.filter(m => m !== activeExcludedMessage) : messages;
			replayedReasoningShift =
				tokenizer.replayedReasoningTokens(retained) - this.#tokenizer.replayedReasoningTokens(retained);
		}
		const sentMessages = this.#messagesAsRead(messages, branch, model);
		const usage = this.#host.getContextBreakdown({ contextWindow });
		const residualTokens = compactionContextTokens(
			Math.max(
				0,
				(usage?.usedTokens ?? 0) -
					providerExcludedTokens +
					replayedReasoningShift +
					this.#archiveTextShift(messages, sentMessages, branch, model, tokenizer, usage?.anchor),
			),
			Math.max(0, this.#estimateStoredContextTokens([], tokenizer, sentMessages) - storedExcludedTokens),
		);
		return residualTokens <= fitBudget;
	}

	/**
	 * Tokens to add to the session's usage for the snapcompact archives it priced in another form than `sentMessages`,
	 * `messages` as `model`, a reader of text in place of frames, reads them: each at `model`'s count, less the form
	 * the usage priced. Usage billed for `anchor` priced the frames its request carried, which image limits may have cut;
	 * an archive whose sent frames were not recorded moves nothing. Zero for a reader of frames.
	 */
	#archiveTextShift(
		messages: AgentMessage[],
		sentMessages: AgentMessage[],
		branch: readonly SessionEntry[],
		model: Model,
		tokenizer: Tokenizer,
		anchor: AssistantMessage | undefined,
	): number {
		if (!archiveReader(model).withoutFrames) return 0;
		if (!messages.some(message => message.role === "compactionSummary" && mayHoldArchive(message))) return 0;
		// The replying model need not be the active one (a fallback that failed without replying). A local count priced
		// the messages as they stand.
		const biller = anchor && (this.#host.modelRegistry.find(anchor.provider, anchor.model) ?? this.#model);
		const pricedMessages = biller ? this.#messagesAsRead(messages, branch, biller) : messages;
		const pricedBy = biller && !this.#tokenizer.countsAlike(biller) ? new Tokenizer(biller) : this.#tokenizer;
		let shift = 0;
		for (const [index, sent] of sentMessages.entries()) {
			let priced = pricedMessages[index]!;
			// Readers with other text budgets get separate copies, equal when neither cut the text.
			if (sent === priced || Bun.deepEquals(sent, priced)) continue;
			if (anchor && priced.role === "compactionSummary" && priced.images?.length) {
				const carried = anchor.contextSnapshot?.archiveFrames;
				if (carried === undefined) continue;
				let unsent = priced.images.length - carried;
				if (unsent > 0) {
					const images = priced.images.slice(unsent);
					const blocks = priced.blocks?.filter(block => block.type !== "image" || unsent-- <= 0);
					priced = { ...priced, images, blocks };
				}
			}
			shift += tokenizer.countMessage(sent) - pricedBy.countMessage(priced);
		}
		return shift;
	}

	/**
	 * Retry-side check: whether an overflow/incomplete recovery rebuilt a prompt
	 * that fits the active model's window again. Callers MUST invoke this AFTER
	 * dropping the failed assistant from `this.#host.messages()` so the just-failed
	 * turn (absent from the retry prompt) is excluded from the estimate. Unlike
	 * the `COMPACTION_RECOVERY_BAND × threshold` hysteresis the auto-continue
	 * thrash guard uses, a retry only needs to *fit* — a 200k-window prompt
	 * compacted from overflow down to ~150k is retryable even though it sits above
	 * `0.8 × 170k` (PR #3412 review).
	 */
	#compactionCreatedRetryFit(): boolean {
		return this.#model ? this.contextFitsModel(this.#model) : true;
	}

	/**
	 * Last-resort tiered reducer when {@link runAutoCompaction} would otherwise
	 * dead-end. The summarizer cut at the only available turn boundary, but the
	 * kept tail is still over the recovery band because a single recent turn (a
	 * large tool-result, a heavy fenced/XML block, attached images) is itself
	 * bigger than the band and `findCutPoint` cannot cut inside one message.
	 *
	 * Tier 1 — `shake("elide")` reaches INSIDE that tail: heavy tool-result /
	 * block content is offloaded to one `local://N.log` spill behind a recoverable
	 * placeholder. Skipped when this pass already ran a shake and no trimming step failed (`skipElide`).
	 * Tier 2 — `dropImages()`: the manual `/shake images` remedy, automated.
	 * Image blocks are stripped from the branch; unlike elided text they are NOT
	 * artifact-recoverable, so this tier only runs once elide has failed the
	 * progress re-test.
	 *
	 * Each tier that rewrote history re-anchors the in-flight context snapshot,
	 * then the caller's progress predicate is re-tested; the first tier that
	 * restores progress emits one info notice describing everything freed and
	 * stops. Returns whether progress was restored — `false` falls through to
	 * the dead-end warning.
	 */
	async #rescueCompactionDeadEnd(
		signal: AbortSignal,
		options: {
			skipElide: boolean;
			/** What the elide tier may touch; omitted uses {@link RESCUE_SHAKE_CONFIG}. */
			elideConfig?: () => ShakeConfig;
			hasProgress: () => boolean;
			pendingTokens?: number;
			/** Exhausting the trim order alone is not a reason to remove images. */
			skipImages?: boolean;
		},
	): Promise<boolean> {
		if (signal.aborted) return false;
		// Tier 0 — a snapcompact pass whose just-written frame archive is itself
		// the over-budget cost (each pass re-renders the carried-forward text
		// into MORE frames, so the archive grows past the recovery band and the
		// elide/image tiers below can never shrink it): rebuild the archive at
		// a threshold-derived frame budget.
		const frameRescue = await this.#rescueSnapcompactFrameOverflow(
			this.#host.sessionManager.getModelBranch(),
			resolveMethodSettings(this.#compactionSettings, "snapcompact"),
			signal,
			options.pendingTokens,
		);
		if (frameRescue !== undefined && options.hasProgress()) return true;
		let elided = 0;
		let elidedTokens = 0;
		let elideSink = "placeholders";
		if (!options.skipElide) {
			try {
				const config = options.elideConfig?.() ?? RESCUE_SHAKE_CONFIG;
				const result = await this.#host.shake("elide", { config, signal });
				elided = countShakenItems(result);
				elidedTokens = result.tokensFreed;
				if (result.artifactId) elideSink = "an artifact";
				if (elided > 0) {
					// The elide pass rewrote history; re-anchor the in-flight snapshot
					// so the caller's headroom/retry-fit re-test measures the shaken
					// context.
					this.#host.rebaseAfterCompaction();
				}
			} catch (error) {
				logger.warn("Dead-end shake rescue failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			if (elided > 0 && options.hasProgress()) {
				this.#host.emitNotice(
					"info",
					`Compaction dead-end recovery: ${this.#describeElideRescue(elided, elidedTokens, elideSink)} so maintenance could make progress.`,
					"compaction",
				);
				return true;
			}
		}
		if (signal.aborted || options.skipImages) return false;
		let imagesDropped = 0;
		try {
			imagesDropped = (await this.#host.dropImages(signal)).removed;
			if (imagesDropped > 0) this.#host.rebaseAfterCompaction();
		} catch (error) {
			logger.warn("Dead-end image-drop rescue failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		if (imagesDropped > 0 && options.hasProgress()) {
			const elidedPart = elided > 0 ? `${this.#describeElideRescue(elided, elidedTokens, elideSink)} and ` : "";
			this.#host.emitNotice(
				"info",
				`Compaction dead-end recovery: ${elidedPart}dropped ${imagesDropped} attached image${imagesDropped === 1 ? "" : "s"} so maintenance could make progress.`,
				"compaction",
			);
			return true;
		}
		return false;
	}

	/** What the last pass was measured for; a change, a /compact included, makes a new pass worthwhile. */
	#maintenanceKey(): string {
		const settings = this.#compactionSettings;
		const model = this.#model;
		const threshold = resolveThresholdTokens(model?.contextWindow ?? 0, settings);
		const compaction = this.#host.sessionManager.getLatestCompaction()?.id;
		const methods = this.#usableMethods();
		return JSON.stringify([this.#host.sessionId(), model?.provider, model?.id, threshold, methods, compaction]);
	}

	/** The configured methods that can run now, `smolscan` only with a model behind `@smol`. */
	#usableMethods(): CompactionMethod[] {
		const settings = this.#compactionSettings;
		const available = this.#host.modelRegistry.getAvailable();
		return resolveCompactionMethodOrder(settings.methodOrder).filter(method =>
			method === "smolscan"
				? resolveRoleModelFull(this.#host.settings, "smol", available, this.#model).model !== undefined
				: isCompactionMethodUsable(method, "threshold", this.#model, settings, false, this.#availability()),
		);
	}

	/**
	 * What a pass could remove from the history the model has read: all of it with a summarizing method, every turn
	 * before the newest one with `smolscan`, and elsewhere the text `spotlight` or `shake` may elide. Results after the
	 * last reply do not count: removing those only makes the model ask for them again.
	 */
	#trimmableTokens(): number {
		const branch = this.#host.sessionManager.getModelBranch();
		const methods = this.#usableMethods();
		const summarizes = methods.some(method => !TRIM_ONLY_METHODS.has(method));
		const lastReply = branch.findLastIndex(entry => entry.type === "message" && isReadingReply(entry.message));
		let tokens = 0;
		let turnStart = 0;
		if (summarizes || methods.includes("smolscan")) {
			const boundaryId = this.#readBoundaryId(branch);
			const start = Math.max(
				branch.findIndex(({ id }) => id === boundaryId),
				branch.findLastIndex(({ type }) => type === "reset_boundary") + 1,
			);
			// `smolscan` replaces whole turns, so one that holds an unread result does not count either.
			const unread = this.#firstUnreadResult(branch);
			turnStart = summarizes
				? lastReply + 1
				: branch.findLastIndex(
						(entry, index) =>
							(unread < 0 || index < unread) && entry.type === "message" && entry.message.role === "user",
					);
			for (let index = start; index < Math.min(turnStart, lastReply + 1); index++) {
				tokens += estimateShakeEntryTokens(branch[index]!, this.#tokenizer);
			}
		}
		if (methods.includes("spotlight") || methods.includes("shake")) {
			const base = methods.includes("spotlight")
				? { ...AGGRESSIVE_SHAKE_CONFIG, targetTokens: 0, compactStage: false }
				: DEFAULT_SHAKE_CONFIG;
			const plan = planProgressiveShake(branch, this.#tokenizer, this.#elideConfig(branch, base));
			for (const { region, replacementTokens } of plan.items) {
				if (region.entryIndex < turnStart || region.entryIndex > lastReply) continue;
				tokens += Math.max(0, region.tokens - replacementTokens);
			}
		}
		return tokens;
	}

	/** Index of the first tool result that no reply has followed, or -1. */
	#firstUnreadResult(branch: readonly SessionEntry[]): number {
		const lastReply = branch.findLastIndex(entry => entry.type === "message" && isReadingReply(entry.message));
		return branch.findIndex(
			(entry, index) => index > lastReply && entry.type === "message" && entry.message.role === "toolResult",
		);
	}

	/**
	 * Whether a pause skips a threshold pass before a request of `nextRequestTokens`. It does until the
	 * methods can remove as much more than after the last pass as lies between the recovery band and the trigger, or
	 * than the window has room for if that is less.
	 */
	#maintenancePauseHolds(nextRequestTokens: number): boolean {
		const last = this.#maintenancePause;
		if (!last) return false;
		if (last.key !== this.#maintenanceKey()) {
			this.#maintenancePause = undefined;
			return false;
		}
		const contextWindow = this.#model?.contextWindow ?? 0;
		const threshold = resolveThresholdTokens(contextWindow, this.#compactionSettings);
		if (!last.paused) {
			const reply = this.#host.messages().findLast(isTranscriptUsageAnchor);
			last.helped =
				reply !== undefined && reply.timestamp >= last.at && calculatePromptTokens(reply.usage) <= threshold;
			return false;
		}
		const trimmable = this.#trimmableTokens();
		// Something else shortened the history: what refills it counts as new.
		last.trimmable = Math.min(last.trimmable, trimmable);
		if (nextRequestTokens >= contextWindow) return false;
		// Kept free for the reply. A trigger near the end of the window leaves the pause half of what is left.
		const margin = Math.min(SPECULATION_LEAD_MIN_TOKENS, (contextWindow - threshold) / 2);
		const room = Math.max(margin / 2, contextWindow - margin - nextRequestTokens);
		return trimmable - last.trimmable < Math.min((1 - COMPACTION_RECOVERY_BAND) * threshold, room);
	}

	/**
	 * `config` that leaves the results the model has not read yet, or `config` itself when the next request would not
	 * fit even without the `removable` tokens of what the model has read.
	 */
	#keepUnreadResults(
		config: ShakeConfig,
		nextRequestTokens: number,
		removable: (kept: ShakeConfig) => number,
	): ShakeConfig {
		const messages = this.#host.messages();
		const unread = new Set<string>();
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index]!;
			if (isReadingReply(message)) break;
			if (message.role === "toolResult") unread.add(message.toolCallId);
		}
		if (unread.size === 0) return config;
		const isUnread: ProtectedToolMatcher = ({ toolResult }) => unread.has(toolResult.toolCallId);
		const kept = { ...config, protectedTools: [...config.protectedTools, isUnread] };
		return nextRequestTokens - removable(kept) < (this.#model?.contextWindow ?? 0) ? kept : config;
	}

	/**
	 * What `spotlight` or `shake` may trim in a trim-only pass over `contextTokens`. A pass that follows a rescue rarely
	 * gets context below the trigger, so it leaves unread results. Spotlight's target gives way to the recovery band
	 * where that is lower so that a pass can make room for a pending prompt.
	 */
	#trimOnlyShakeConfig(action: "shake" | "spotlight", pass: TrimOnlyPass, contextTokens: number): ShakeConfig {
		const settings = this.#compactionSettings;
		const targetTokens = settings.spotlightTargetTokens ?? DEFAULT_SPOTLIGHT_COMPACT_TARGET_TOKENS;
		const config: ShakeConfig =
			action === "shake" ? DEFAULT_SHAKE_CONFIG : { ...AGGRESSIVE_SHAKE_CONFIG, targetTokens };
		if (action === "shake" && !pass.last) return config;
		const kept = this.#keepUnreadResults(config, pass.nextRequestTokens, () => this.#trimmableTokens());
		if (action === "shake") return kept;
		const branch = this.#host.sessionManager.getModelBranch();
		const plan = planProgressiveShake(branch, this.#tokenizer, this.#elideConfig(branch, kept));
		const band = COMPACTION_RECOVERY_BAND * resolveThresholdTokens(this.#model?.contextWindow ?? 0, settings);
		// `contextTokens` counts the pending prompt, so the band makes room for it. Placeholders are numbered after the
		// plan has counted them, so it aims a little below the band.
		const bandTarget = Math.max(0, Math.floor(plan.tokensBefore - (contextTokens - band * 0.98)));
		if (bandTarget >= targetTokens) return pass.last ? kept : config;
		// Unread results go only where the configured target already asks for them, never for the band alone.
		return { ...(pass.last || plan.tokensAfter <= targetTokens ? kept : config), targetTokens: bandTarget };
	}

	/** What a trim-only rescue may elide: not the results the model has not read, unless the request would not fit. */
	#trimOnlyRescueConfig(nextRequestTokens: number): ShakeConfig {
		return this.#keepUnreadResults(RESCUE_SHAKE_CONFIG, nextRequestTokens, kept => {
			const branch = this.#host.sessionManager.getModelBranch();
			return planProgressiveShake(branch, this.#tokenizer, this.#elideConfig(branch, kept)).tokensFreed;
		});
	}

	/**
	 * End a pause and forget failed passes. Tree navigation and rewind call this: the session manager's navigation revision also moves
	 * when turn recovery drops a failed turn, which leaves the context as it was.
	 */
	resetMaintenancePause(): void {
		this.#maintenancePause = undefined;
		this.#failedPasses = undefined;
	}

	#noteMaintenancePause(paused: boolean): void {
		const trimmable = this.#trimmableTokens();
		this.#maintenancePause = { key: this.#maintenanceKey(), trimmable, paused, at: Date.now(), helped: false };
		this.#failedPasses = undefined;
	}

	/**
	 * A pass failed, or a method's request in one that left context too large. The next pass may retry it, but a second
	 * failure in a row starts a pause, and one during a pause makes it wait for new growth. Images stay either way. A
	 * failed `background` run counts too, but only a pass starts the pause.
	 */
	#countFailedPass(background = false): void {
		const count = (this.#failedPasses?.count ?? 0) + 1;
		if (!background && (this.#maintenancePause?.paused || count > 1)) this.#noteMaintenancePause(true);
		this.#failedPasses = { key: this.#maintenanceKey(), count };
	}

	/**
	 * Returns whether the model, session, branch, trigger or configured method order has changed since this call. What a
	 * pass found out says nothing about the ones it did not start on: a pause would hold back what is active now. A
	 * method that becomes unavailable meanwhile is no such change.
	 */
	#overtakenCheck(): () => boolean {
		const manager = this.#host.sessionManager;
		const model = this.#model;
		const sessionId = this.#host.sessionId();
		const navigation = manager.branchNavigationRevision;
		const configured = () => {
			const settings = this.#compactionSettings;
			const threshold = resolveThresholdTokens(this.#model?.contextWindow ?? 0, settings);
			return `${threshold} ${resolveCompactionMethodOrder(settings.methodOrder)}`;
		};
		const configuredBefore = configured();
		return () =>
			configured() !== configuredBefore ||
			!routedModelsAreEqual(this.#model, model) ||
			this.#host.sessionId() !== sessionId ||
			manager.branchNavigationRevision !== navigation;
	}

	/** Count a threshold pass that failed, and show `warning` if that starts a pause. */
	#noteFailedPass(warning: string): void {
		const wasPaused = this.#maintenancePause?.paused;
		this.#countFailedPass();
		if (this.#maintenancePause?.paused && !wasPaused) this.#host.emitNotice("warning", warning, "compaction");
	}

	/**
	 * A threshold pass exhausted a trim-only order. Try archive and text rescue, then pause if still too large. The last
	 * method has already ended its event pair, so a rescue with work to do sends its own: input typed meanwhile is held
	 * until an end event.
	 */
	async #rescueTrimOnlyOrder(
		pass: TrimOnlyPass,
		tokensToFree: number,
		skipElide: boolean,
		detachPostCommit: boolean,
		continuation: CompactionContinuationOptions,
	): Promise<CompactionCheckResult> {
		const { last } = pass;
		const manager = this.#host.sessionManager;
		const compactionBefore = manager.getLatestCompaction();
		const archive = snapcompact.getPreservedArchive(compactionBefore?.preserveData);
		const hasArchive = archive !== undefined && archive.frames.length > 1;
		const announced = hasArchive || !skipElide;
		// Measured on the stored context, so every tier counts, and only for what the next request carries.
		const stored = () => this.#estimateStoredContextTokens() + (this.#unswappedArchiveTokens() ?? 0);
		const storedBefore = stored();
		const target = storedBefore - tokensToFree;
		const tokensOver = () => stored() - target;
		const nextRequestTokens = () => pass.nextRequestTokens - (storedBefore - stored());
		const controller = new AbortController();
		this.#autoCompactionAbortController = controller;
		try {
			if (announced) {
				const action = hasArchive ? "snapcompact" : "shake";
				await this.#autoCompactionEmitter(action)(
					{ type: "auto_compaction_start", reason: "threshold", action },
					false,
				);
			}
			let recovered = false;
			let errorMessage: string | undefined;
			try {
				recovered = await this.#rescueCompactionDeadEnd(controller.signal, {
					skipElide,
					elideConfig: () => this.#trimOnlyRescueConfig(nextRequestTokens()),
					hasProgress: () => tokensOver() <= 0,
					skipImages: true,
				});
			} catch (error) {
				errorMessage = `Compaction rescue failed: ${toError(error).message}`;
			}
			const latest = manager.getLatestCompaction();
			const rebuilt = latest && latest.id !== compactionBefore?.id ? latest : undefined;
			const rewritten = rebuilt !== undefined || stored() < storedBefore;
			// A cancelled rescue says nothing about what the methods can still do.
			const cancelled = controller.signal.aborted || pass.overtaken();
			const repeated = last !== undefined && !last.helped;
			if (!cancelled) this.#noteMaintenancePause(!recovered || repeated);
			if (announced) {
				// The tier that did the work: only a rebuilt archive replaces the transcript.
				const action = rebuilt || skipElide ? "snapcompact" : "shake";
				await this.#autoCompactionEmitter(action)(
					{
						type: "auto_compaction_end",
						action,
						result: rebuilt && {
							summary: rebuilt.summary,
							shortSummary: rebuilt.shortSummary,
							firstKeptEntryId: rebuilt.firstKeptEntryId,
							tokensBefore: rebuilt.tokensBefore,
							details: rebuilt.details,
							preserveData: stripSnapcompactState(rebuilt.preserveData),
						},
						// What was rewritten before a cancel stays, so report that instead.
						aborted: cancelled && !rewritten,
						willRetry: false,
						skipped: !rewritten,
						...(errorMessage && { errorMessage }),
					},
					detachPostCommit,
				);
			}
			if (cancelled) return rewritten ? { ...COMPACTION_CHECK_NONE, historyRewritten: true } : COMPACTION_CHECK_NONE;
			// Repeating a rescue that did not help is unlikely to make progress.
			if (!recovered || (repeated && !last.paused)) {
				// The user already knows of a pause that context never left.
				if (!last?.paused) this.#host.emitNotice("warning", TRIM_ONLY_DEAD_END_WARNING, "compaction");
				return COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION;
			}
			const scheduled = this.#host.scheduleCompactionContinuation(continuation);
			return { ...(scheduled ? COMPACTION_CHECK_CONTINUATION : COMPACTION_CHECK_NONE), historyRewritten: true };
		} finally {
			if (this.#autoCompactionAbortController === controller) this.#autoCompactionAbortController = undefined;
		}
	}

	/**
	 * Save on `result` the retained-prompt budget its rebuild may spend: the largest
	 * budget, at most `compaction.v2RetainedMessageBudget`, whose block (as
	 * {@link buildSessionContext} renders it beside the archive) fits `roomTokens`.
	 * The frames are sized first; the prompts get what they leave under the target.
	 */
	#withRetainedPromptBudget(
		result: snapcompact.CompactionResult,
		path: readonly SessionEntry[],
		roomTokens: number,
	): snapcompact.CompactionResult {
		const room = Math.floor(roomTokens);
		const configured = cfgCompactionV2RetainedMessageBudget.get(this.#host.settings);
		const fits = (budget: number): boolean => {
			const block = pendingRetainedPromptsBlock(path, result.firstKeptEntryId, budget);
			return !block || this.#tokenizer.countTokens(block.text) <= room;
		};
		// The configured budget fits: nothing to save, and no budget carried from the previous archive either.
		if (room >= 0 && fits(configured)) {
			return { ...result, preserveData: withoutRetainedPromptBudget(result.preserveData) };
		}
		let budget = Math.max(0, Math.min(configured, room));
		// The block's real token count drifts from its ~4 chars/token budget and adds
		// the retained-prompts template; shrink by the overshoot until it fits.
		for (let attempt = 0; budget > 0; attempt++) {
			const block = pendingRetainedPromptsBlock(path, result.firstKeptEntryId, budget);
			if (!block) break;
			const overshoot = this.#tokenizer.countTokens(block.text) - room;
			if (overshoot <= 0) break;
			budget = attempt < 3 ? Math.max(0, budget - overshoot) : 0;
		}
		return { ...result, preserveData: { ...result.preserveData, [RETAINED_PROMPT_BUDGET_KEY]: budget } };
	}

	/** Notice fragment for a dead-end elide tier: what was freed and where it went. */
	#describeElideRescue(elided: number, tokensFreed: number, sink: string): string {
		return `elided ${elided} heavy block${elided === 1 ? "" : "s"} (~${tokensFreed.toLocaleString()} tokens) to ${sink}`;
	}

	/**
	 * Frame budget for {@link #rescueSnapcompactFrameOverflow}: targets
	 * `COMPACTION_RECOVERY_BAND × threshold` (the same band
	 * {@link #compactionCreatedHeadroom} re-tests), not the budget
	 * {@link #computeSnapcompactMaxFrames} sizes against — a rebuilt archive
	 * must land back under the maintenance trigger, or the next settle
	 * re-enters the same dead-end. Cap reserve mirrors
	 * #computeSnapcompactMaxFrames (text edges + summary template), and
	 * `keptTailTokens` charges the kept entries AFTER the archive so the
	 * budget mirrors what #compactionCreatedHeadroom will actually measure.
	 * Returns 0 when not even one frame fits that budget — the rebuild could
	 * never create headroom, so the caller must not append it.
	 */
	#computeSnapcompactRescueMaxFrames(
		settings: EngineCompactionSettings,
		keptTailTokens: number,
		readsText: boolean,
	): number {
		const ctxWindow = this.#model?.contextWindow ?? 0;
		const shape = snapcompact.resolveShape(this.#model, cfgSnapcompactShape.get(this.#host.settings));
		if (ctxWindow <= 0) return this.#snapcompactFrameHardCap(shape);
		const thresholdTokens = resolveThresholdTokens(ctxWindow, settings);
		const recoveryBandTokens = Math.floor(thresholdTokens * COMPACTION_RECOVERY_BAND);
		const baseTokens = computeNonMessageTokens(
			this.#host.nonMessageTokenSource(),
			this.#tokenizer,
			this.#host.settings.revision,
		);
		const frameBudget = recoveryBandTokens - baseTokens - keptTailTokens - snapcompactTextReserveTokens(shape);
		const frameCost = readsText
			? archiveTextTokens(snapcompact.geometry(shape).capacity)
			: snapcompact.plannedFrameTokens(shape);
		if (frameBudget < frameCost) return 0;
		// Same hard caps as #computeSnapcompactMaxFrames: a threshold-derived
		// count above the per-request payload or provider image budget would
		// "shrink" a huge archive to a frame count the rebuilt prompt can never
		// attach anyway.
		return Math.min(Math.floor(frameBudget / frameCost), this.#snapcompactFrameHardCap(shape));
	}

	/**
	 * Dead-end rescue for a branch whose latest snapcompact CompactionEntry is
	 * itself billed past the maintenance threshold
	 * (`FRAME_TOKEN_ESTIMATE × frames`). Reaching the `!preparation` dead-end
	 * proves everything after that entry is already kept-recent (nothing to
	 * summarize), so the archive is the irreducible cost — and the elide/image
	 * tiers can never touch it: `collectShakeRegions` and `dropImages()` only
	 * inspect "message"/"custom_message" entries, so a `type: "compaction"`
	 * entry falls through both and the session re-warns on every resume (the
	 * shape issue #4786's rescue does not cover).
	 *
	 * Rebuilds the SAME archive locally — no LLM, no network — by re-running
	 * `snapcompact.compact()` over the entry's carried-forward source text at
	 * a maxFrames derived from the trigger threshold instead of the window:
	 * `planArchive` truncates the oldest chars to fit, so the rebuilt entry
	 * genuinely shrinks. The rebuilt entry keeps the stale entry's
	 * `firstKeptEntryId`, so the kept tail is untouched, and persisting
	 * through `appendCompaction()` lets the write-time superseded-compaction
	 * elision drop the stale frame payload from the JSONL automatically.
	 * `pendingTokens` ({@link #archiveTextPendingTokens}) shares the recovery
	 * band with the rebuilt context.
	 */
	async #rescueSnapcompactFrameOverflow(
		branchEntries: SessionEntry[],
		settings: EngineCompactionSettings,
		signal: AbortSignal,
		pendingTokens = 0,
	): Promise<snapcompact.CompactionResult | undefined> {
		if (signal.aborted) return undefined;
		// Re-rendering frames needs a vision-capable model, same gate as the
		// snapcompact method.
		const model = this.#model;
		if (!model || !sendsImageInputOnWire(model)) return undefined;
		const staleEntry = getLatestCompactionEntry(branchEntries);
		if (!staleEntry) return undefined;
		// Only rescue when the archive is the actual source of the overflow.
		// The frame budget below charges every kept entry the rebuilt context
		// will still carry — the kept-recent region from `firstKeptEntryId`
		// (re-emitted before the archive by buildSessionContext) plus the
		// entries after the archive — on top of the fixed context, mirroring
		// what #compactionCreatedHeadroom will measure. When not even one
		// frame fits (e.g. a huge kept tool result dominates), rebuilding
		// would append the replacement compaction at the leaf — turning the
		// branch tail into a compaction entry, which prepareCompaction's
		// last-entry guard can never summarize past even after an elide
		// shrinks the real culprit. Bail and let the elide/image tiers handle
		// that tail instead.
		let keptTailTokens = 0;
		let inKeptRegion = false;
		for (const entry of branchEntries) {
			if (entry.id === staleEntry.firstKeptEntryId) inKeptRegion = true;
			if (entry.id === staleEntry.id) {
				// Everything after the archive is always kept.
				inKeptRegion = true;
				continue;
			}
			if (!inKeptRegion) continue;
			const message = (entry as { message?: AgentMessage }).message;
			if (message) keptTailTokens += this.#tokenizer.countMessage(message);
		}
		const archive = snapcompact.getPreservedArchive(staleEntry.preserveData);
		if (!archive || archive.frames.length <= 1) return undefined;
		if (!snapcompact.archiveSourceText(archive)) return undefined;
		// A reader of the archive's text is sent this archive's frames when it keeps them, and is priced as a
		// reader of frames then.
		const readsText = this.#readsArchiveText(archive);
		let maxFrames = this.#computeSnapcompactRescueMaxFrames(settings, keptTailTokens + pendingTokens, readsText);
		if (maxFrames < 1 || maxFrames >= archive.frames.length) return undefined;
		const includeThinking = snapcompact.readerIncludesThinking(model);
		const ctxWindow = model.contextWindow;
		const band = ctxWindow
			? COMPACTION_RECOVERY_BAND * resolveThresholdTokens(ctxWindow, settings) - pendingTokens
			: undefined;

		let result: snapcompact.CompactionResult | undefined;
		let rebuilt: snapcompact.Archive | undefined;
		let tokensAfter = 0;
		let evalStateContext: CustomMessage | undefined;
		for (let render = 0; render < 3; render++) {
			try {
				result = await this.#rerenderSnapcompactArchive(staleEntry, model, maxFrames, includeThinking);
			} catch (error) {
				logger.warn("Dead-end snapcompact frame rescue failed", {
					error: error instanceof Error ? error.message : String(error),
				});
				return undefined;
			}
			if (signal.aborted) return undefined;
			// The note appended right after the rebuilt entry, counted below; built after each render, since a
			// kernel can exit while one runs.
			evalStateContext = this.#host.evalStateContextMessage();
			rebuilt = snapcompact.getPreservedArchive(result.preserveData);
			if (!rebuilt || rebuilt.frames.length >= archive.frames.length) return undefined;
			if (band !== undefined) {
				// The retained prompts get what the rebuilt archive leaves under the recovery band.
				const withoutPrompts = this.#projectCompactedContextTokens({
					summary: result.summary,
					shortSummary: result.shortSummary,
					tokensBefore: result.tokensBefore,
					firstKeptEntryId: result.firstKeptEntryId,
					preserveData: { ...result.preserveData, [RETAINED_PROMPT_BUDGET_KEY]: 0 },
					followingMessage: evalStateContext,
				});
				result = this.#withRetainedPromptBudget(result, branchEntries, Math.floor(band) - withoutPrompts);
			}
			tokensAfter = this.#projectCompactedContextTokens({
				summary: result.summary,
				shortSummary: result.shortSummary,
				tokensBefore: result.tokensBefore,
				firstKeptEntryId: result.firstKeptEntryId,
				preserveData: result.preserveData,
				followingMessage: evalStateContext,
			});
			// A reader of the archive's text reads more per frame than the frame's planned price when the middle
			// foveates into the denser companion shape or the text tokenizes densely (CJK): render again (at most
			// twice) with the frames the room under the band holds at the measured text per frame.
			const frames = rebuilt.frames.length;
			if (render === 2 || !readsText || band === undefined || tokensAfter <= band || frames <= 1) break;
			maxFrames = Math.min(
				frames - 1,
				this.#textFramesThatFit(rebuilt, tokensAfter, band, this.#archiveTextBudget(model)),
			);
			if (maxFrames < 1) break;
		}
		if (!result || !rebuilt) return undefined;
		// A text-only rebuild is safe only if the full source fits the recovery target, as is one a reader of the
		// archive's text reads; an unknown window cannot show that.
		if ((rebuilt.frames.length === 0 || readsText) && (band === undefined || tokensAfter > band)) return undefined;

		const rebuiltEntryId = this.#host.sessionManager.appendCompaction(
			result.summary,
			result.shortSummary,
			result.firstKeptEntryId,
			result.tokensBefore,
			{
				details: result.details,
				preserveData: result.preserveData,
				method: "snapcompact",
				idle: staleEntry.idle,
				tokensAfter,
			},
		);
		if (evalStateContext) this.#host.sessionManager.appendMessage(evalStateContext);
		this.#failedSpeculations = undefined;
		const sessionContext = this.#host.buildDisplaySessionContext();
		this.#host.replaceMessagesFromSessionContext(sessionContext.messages);
		this.#host.rebaseAfterCompaction();
		// Same post-rewrite bookkeeping as the regular compaction append: the
		// rebuilt context no longer carries the transient plan reference (#1246),
		// and advisor cursors / todo phases were derived from the replaced
		// history.
		this.#host.resetPlanReference();
		this.#host.resetAdvisorRuntimes("compaction-rescue", { compacted: true });
		this.#host.syncTodoPhasesFromBranch();
		this.#host.closeCodexProviderSessionsForHistoryRewrite();
		// Extensions must see the entry that is now active, not (only) the one
		// this rebuild just superseded — mirror the regular append path's hook.
		const rebuiltEntry = this.#host.sessionManager.getEntries().find(e => e.id === rebuiltEntryId) as
			| CompactionEntry
			| undefined;
		if (this.#host.extensionRunner && rebuiltEntry) {
			await this.#host.extensionRunner.emit({
				type: "session_compact",
				compactionEntry: rebuiltEntry,
				fromExtension: false,
			});
		}
		this.#host.emitNotice(
			"info",
			`Compaction dead-end recovery: rebuilt the trailing snapcompact archive at a smaller frame budget (${archive.frames.length} → ${rebuilt.frames.length} frames) so maintenance could make progress.`,
			"compaction",
		);
		return result;
	}

	/**
	 * Re-render `entry`'s snapcompact archive from its kept source text for
	 * `model`, at most `maxFrames` frames, in the reader's frame shape, with
	 * `¶think:` sections kept when `includeThinking`. Local: no model call.
	 */
	async #rerenderSnapcompactArchive(
		entry: CompactionEntry,
		model: Model,
		maxFrames: number,
		includeThinking: boolean,
	): Promise<snapcompact.CompactionResult> {
		const details = entry.details as snapcompact.CompactionDetails | undefined;
		const fileOps = snapcompact.createFileOps();
		for (const file of details?.readFiles ?? []) fileOps.read.add(file);
		for (const file of details?.modifiedFiles ?? []) fileOps.edited.add(file);
		const shapeSetting = cfgSnapcompactShape.get(this.#host.settings);
		return await snapcompact.compact(
			{
				firstKeptEntryId: entry.firstKeptEntryId,
				messagesToSummarize: [],
				turnPrefixMessages: [],
				tokensBefore: entry.tokensBefore,
				previousSummary: entry.summary,
				previousPreserveData: entry.preserveData,
				fileOps,
			},
			{
				convertToLlm,
				model,
				...(shapeSetting === "auto" ? {} : { shape: snapcompact.resolveShape(model, shapeSetting) }),
				maxFrames,
				includeThinking,
			},
		);
	}

	/**
	 * Show the active model the snapcompact archive it may read, in the agent
	 * context and in `activeMessages` (a running loop's context).
	 * An archive is rendered for the model that compacted, so it may not suit
	 * the model reading it now:
	 * - `includeThinking` is fixed when an archive is rendered, so one built under
	 *   another model still carries `¶think:` sections and the reasoning legend
	 *   once the session moves to Claude; a model whose classifier refuses quoted
	 *   reasoning (the `classifier-cot-extraction` catalog axis) gets the
	 *   archive's no-reasoning view instead.
	 * - A model that takes no image input would read every frame as an
	 *   image-omitted placeholder; it gets the archive's kept source as text in
	 *   place of the frames ({@link snapcompact.viewWithoutFrames}), as does a
	 *   model whose catalog rule says it reads that text better than frames
	 *   ({@link snapcompact.readerTakesArchiveText}).
	 * - Frames are drawn in the shape the compacting model reads best; a model
	 *   that reads another shape best gets them re-rendered in its own shape
	 *   from the archive's kept source ({@link #viewInShape}).
	 * Any other model gets the original.
	 *
	 * Runs on every model change and before every model call; side requests
	 * read through {@link messagesForModel}.
	 */
	async renderArchiveForModel(activeMessages?: AgentMessage[]): Promise<void> {
		const model = this.#model;
		if (!model) return;
		const reader = archiveReader(model);
		const scanKey = this.#summaryScanKey(model, reader);
		const lists = activeMessages
			? [this.#host.agent.state.messages, activeMessages]
			: [this.#host.agent.state.messages];
		const scanned = lists.map(list => list.length);
		const replacements = await this.#summaryReplacements(
			model,
			...lists.map(list => list.slice(this.#summaryScanStart(list, scanKey))),
		);
		if (replacements.size > 0) {
			// Re-read after the awaits: the agent may have appended messages meanwhile.
			const agentMessages = this.#host.agent.state.messages;
			if (agentMessages.some(message => replacements.has(message))) {
				this.#host.agent.replaceMessages(agentMessages.map(message => replacements.get(message) ?? message));
			}
			if (activeMessages) {
				let changed = false;
				for (let index = 0; index < activeMessages.length; index++) {
					const replacement = replacements.get(activeMessages[index]!);
					if (!replacement) continue;
					activeMessages[index] = replacement;
					changed = true;
				}
				if (changed) invalidateConvertToLlmArrayCache(activeMessages);
			}
		}
		lists.forEach((list, index) => {
			this.#summaryScans.set(list, { key: scanKey, length: scanned[index]!, first: list[0] });
		});
	}

	/** Where a scan of `list` for summaries to swap starts: past the prefix already
	 *  scanned for the same reader and budget, unless the list was cleared or refilled. */
	#summaryScanStart(list: readonly AgentMessage[], scanKey: string): number {
		const scan = this.#summaryScans.get(list);
		return scan?.key === scanKey && scan.first === list[0] && scan.length <= list.length ? scan.length : 0;
	}

	/** Key of a summary scan for `reader`: the views it swaps in are fitted to `model`'s window ({@link #viewWithoutFrames})
	 *  and frame shape ({@link #viewInShape}). */
	#summaryScanKey(model: Model, reader: ArchiveReader): string {
		return `${reader.key}|${this.#shapedViewKey(model)}`;
	}

	/**
	 * `messages` as `model` reads them: a copy with each snapcompact summary
	 * swapped for the archive view `model` may read (see
	 * {@link renderArchiveForModel}), or `messages` itself when none changes.
	 */
	async messagesForModel(messages: AgentMessage[], model: Model): Promise<AgentMessage[]> {
		const replacements = await this.#summaryReplacements(model, messages);
		return replacements.size === 0 ? messages : messages.map(message => replacements.get(message) ?? message);
	}

	async #summaryReplacements(
		model: Model,
		...lists: (readonly AgentMessage[] | undefined)[]
	): Promise<Map<AgentMessage, AgentMessage>> {
		const replacements = new Map<AgentMessage, AgentMessage>();
		const reader = archiveReader(model);
		for (const messages of lists) {
			for (const message of messages ?? []) {
				if (message.role !== "compactionSummary" || replacements.has(message)) continue;
				const original = this.#originalSummaries.get(message) ?? message;
				const wanted =
					mayHoldArchive(original) || (reader.excludeThinking && this.#mayReplayThinking(original))
						? await this.#readerSummary(original, model, reader)
						: original;
				if (wanted !== message) replacements.set(message, wanted);
			}
		}
		return replacements;
	}

	/**
	 * Whether `message` may replay reasoning: its summary declares `¶think:` scopes, or the archive behind it
	 * keeps them ({@link snapcompact.archiveIncludesThinking}). Decided once per message; a summary no archive
	 * backs is looked up again only once the branch changes.
	 */
	#mayReplayThinking(message: CompactionSummaryMessage): boolean {
		if (snapcompact.summaryIncludesThinking(message.summary)) return true;
		if (!mayHoldArchive(message)) return false;
		const known = this.#replaysThinking.get(message);
		if (known !== undefined) return known;
		const entry = this.#archiveEntry(message, this.#host.sessionManager.getBranchView());
		if (!entry) return false;
		const replays = snapcompact.archiveIncludesThinking(
			message.summary,
			snapcompact.getPreservedArchive(entry.preserveData)!,
		);
		this.#replaysThinking.set(message, replays);
		return replays;
	}

	/**
	 * `messages`, rebuilt from `entries`, with each snapcompact summary in the form
	 * `model` (the active model by default) reads when it reads text in place of
	 * frames, the way {@link renderArchiveForModel} will send it, so a local count
	 * measures that request; for a reader of frames, a text copy goes back
	 * to its original frames, or to its re-shaped view once one is rendered for
	 * `model` ({@link #viewInShape}). Synchronous: the no-reasoning frames of an
	 * image reader, and re-shaped ones not rendered yet, are left to
	 * {@link messagesForModel}.
	 */
	#messagesAsRead(
		messages: AgentMessage[],
		entries: readonly SessionEntry[],
		model: Model | undefined = this.#model,
	): AgentMessage[] {
		if (!model) return messages;
		const reader = archiveReader(model);
		const settled = reader.withoutFrames ? undefined : this.#settledShapedViews.get(this.#shapedViewKey(model));
		let read: AgentMessage[] | undefined;
		messages.forEach((message, index) => {
			if (message.role !== "compactionSummary") return;
			const original = this.#originalSummaries.get(message) ?? message;
			let wanted: AgentMessage = message;
			if (reader.withoutFrames && mayHoldArchive(original)) {
				const entry = this.#archiveEntry(original, entries);
				const view = entry && this.#viewWithoutFrames(entry, reader, model);
				wanted = view ? this.#readerMessage(original, view, reader, model) : original;
			} else if (!reader.withoutFrames) {
				// A copy redrawn for another reader goes back to the original unless this reader has its own.
				const entry = settled && mayHoldArchive(original) ? this.#archiveEntry(original, entries) : undefined;
				const slot = entry && settled?.get(entry);
				if (slot) wanted = slot.message ??= this.#readerMessage(original, slot.view, reader, model, true);
				else if (this.#redrawnCopies.has(message)) wanted = original;
			}
			if (wanted === message) return;
			read ??= messages.slice();
			read[index] = wanted;
		});
		return read ?? messages;
	}

	/** The compaction entry among `entries` whose snapcompact archive `message` was built from; an entry list
	 *  without one is scanned once. */
	#archiveEntry(message: CompactionSummaryMessage, entries: readonly SessionEntry[]): CompactionEntry | undefined {
		const cached = this.#summaryEntries.get(message);
		if (cached) return cached;
		if (this.#archivelessSummaries.get(message) === entries) return undefined;
		const entry = entries.findLast(
			(entry): entry is CompactionEntry =>
				entry.type === "compaction" &&
				entry.summary === message.summary &&
				new Date(entry.timestamp).getTime() === message.timestamp &&
				snapcompact.getPreservedArchive(entry.preserveData) !== undefined,
		);
		if (entry) this.#summaryEntries.set(message, entry);
		else this.#archivelessSummaries.set(message, entries);
		return entry;
	}

	/** `message` rebuilt from the archive view `reader` reads, or `message` itself when that is the original. */
	async #readerSummary(
		message: CompactionSummaryMessage,
		model: Model,
		reader: ArchiveReader,
	): Promise<CompactionSummaryMessage> {
		const entry = this.#archiveEntry(message, this.#host.sessionManager.getBranchView());
		let view: snapcompact.ArchiveView | undefined;
		if (entry) {
			if (reader.withoutFrames) {
				view = this.#viewWithoutFrames(entry, reader, model);
			} else {
				if (reader.excludeThinking && this.#mayReplayThinking(message)) {
					view = await this.#viewWithoutThinking(entry, model);
				}
				const shaped = await this.#viewInShape(entry, model, view?.archive);
				if (shaped) return this.#readerMessage(message, shaped, reader, model, true);
			}
		} else if (reader.excludeThinking && snapcompact.summaryIncludesThinking(message.summary)) {
			// No archive behind it (e.g. archive text a summarizer folded into a plain
			// summary): scrub the summary text itself and keep no blocks.
			view = {
				summary: snapcompact.textWithoutThinking(message.summary),
				archive: { frames: [], totalChars: 0, truncatedChars: 0 },
			};
		}
		return view ? this.#readerMessage(message, view, reader, model) : message;
	}

	/** `message` rebuilt from `view` for `model` (read as `reader`), one copy per original, reader, view and, for a
	 *  reader of frames, frame byte budget. */
	#readerMessage(
		message: CompactionSummaryMessage,
		view: snapcompact.ArchiveView,
		reader: ArchiveReader,
		model: Model,
		redrawn = reader.withoutFrames,
	): CompactionSummaryMessage {
		let cache = this.#readerSummaries.get(message);
		if (!cache) {
			cache = new Map();
			this.#readerSummaries.set(message, cache);
		}
		const maxFrameDataBytes = snapcompact.frameDataBytesBudget(model);
		// A text view's blocks carry no frames, so its copy does not depend on the budget.
		const key: ReaderSummaryKey = reader.withoutFrames ? reader.key : `${reader.key}|${maxFrameDataBytes}`;
		const cached = cache.get(key);
		if (cached?.view === view) return cached.message;
		// The view replaces only the archive; the retained prompts travel in `retainedPrompts`, untouched.
		// Its frames get the reader's payload budget, as the original's do when the context is built for it.
		const blocks = this.#host.sessionManager.snapcompactHistoryBlocks(view.archive, maxFrameDataBytes);
		const images = blocks.filter(block => block.type === "image");
		const readerMessage: CompactionSummaryMessage = {
			...message,
			summary: view.summary,
			blocks: blocks.length > 0 ? blocks : undefined,
			images: images.length > 0 ? images : undefined,
		};
		cache.set(key, { view, message: readerMessage });
		this.#originalSummaries.set(readerMessage, message);
		if (redrawn) this.#redrawnCopies.add(readerMessage);
		return readerMessage;
	}

	/**
	 * Tokens of archive text a reader of text in place of frames gets in `model`'s
	 * window: the share snapcompact sizes an imaged archive to
	 * ({@link SNAPCOMPACT_POST_COMPACTION_TARGET} of its compaction threshold),
	 * so an archive built for a larger window still leaves the reader room to
	 * work and to compact. `undefined` when the window is unknown.
	 */
	#archiveTextBudget(model: Model): number | undefined {
		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;
		const settings = resolveModelCompactionSettings(this.#host.settings, model);
		return Math.floor(SNAPCOMPACT_POST_COMPACTION_TARGET * resolveThresholdTokens(contextWindow, settings));
	}

	/**
	 * `entry`'s archive as `model`, a reader of text in place of frames, reads it
	 * ({@link snapcompact.viewWithoutFrames}), derived from its kept source once
	 * per entry, reader and budget; `undefined` when that is the original, or when
	 * the reader keeps the frames ({@link keepsFrames}). Text past
	 * {@link #archiveTextBudget} loses its middle.
	 */
	#viewWithoutFrames(
		entry: CompactionEntry,
		reader: ArchiveReader,
		model: Model,
	): snapcompact.ArchiveView | undefined {
		const targetTokens = this.#archiveTextBudget(model);
		const key = `${reader.key}|${model.provider}/${model.id}|${targetTokens}`;
		let views = this.#withoutFramesViews.get(entry);
		if (!views) {
			views = new Map();
			this.#withoutFramesViews.set(entry, views);
		}
		let view = views.get(key);
		if (view === undefined) {
			const archive = snapcompact.getPreservedArchive(entry.preserveData)!;
			if (keepsFrames(reader, archive)) {
				views.set(key, null);
				return undefined;
			}
			const options = { includeThinking: !reader.excludeThinking };
			let unfolded = snapcompact.viewWithoutFrames(entry.summary, archive, options);
			// The original too: a frameless archive was sized for the window that compacted.
			if (targetTokens !== undefined) {
				const tokenizer = this.#tokenizer.countsAlike(model) ? this.#tokenizer : new Tokenizer(model);
				const keptText = (view: snapcompact.ArchiveView) =>
					`${view.archive.textHead ?? ""}${view.archive.textTail ?? ""}`;
				let chars = keptText(unfolded).length;
				let tokens = tokenizer.countTokens(keptText(unfolded));
				// Cut at the measured rate, then measure the kept ends again: they may tokenize more
				// densely than the dropped middle. Each pass cuts at least 2%.
				while (tokens > targetTokens && chars > 0) {
					chars = Math.min(Math.floor((chars * targetTokens) / tokens), Math.floor(chars * 0.98));
					unfolded = snapcompact.viewWithoutFrames(entry.summary, archive, { ...options, maxChars: chars });
					tokens = tokenizer.countTokens(keptText(unfolded));
				}
			}
			view = unfolded.archive === archive ? null : unfolded;
			views.set(key, view);
		}
		return view ?? undefined;
	}

	#viewWithoutThinking(entry: CompactionEntry, model: Model): Promise<snapcompact.ArchiveView> {
		let view = this.#withoutThinkingViews.get(entry);
		if (!view) {
			view = this.#renderViewWithoutThinking(entry, model);
			this.#withoutThinkingViews.set(entry, view);
		}
		return view;
	}

	/**
	 * The no-reasoning view of `entry`'s archive. One the entry lacks is
	 * re-rendered locally from the archive's source at its frame count and
	 * stored next to the original (`Archive.withoutThinking`), which stays
	 * intact for readers that keep reasoning and for other branches. When the
	 * render fails, the text-only form without frames is read instead.
	 */
	async #renderViewWithoutThinking(entry: CompactionEntry, model: Model): Promise<snapcompact.ArchiveView> {
		const archive = snapcompact.getPreservedArchive(entry.preserveData)!;
		const details = entry.details as Partial<snapcompact.CompactionDetails> | undefined;
		// The stored variant, the original when it carries no reasoning, else the
		// text-only form without frames.
		const readableView = () =>
			snapcompact.viewWithoutThinking(
				entry.summary,
				archive,
				Array.isArray(details?.readFiles) && Array.isArray(details?.modifiedFiles)
					? { readFiles: details.readFiles, modifiedFiles: details.modifiedFiles }
					: undefined,
			);
		const archiveText = snapcompact.archiveSourceText(archive);
		if (archive.withoutThinking || !snapcompact.archiveIncludesThinking(entry.summary, archive) || !archiveText) {
			return readableView();
		}
		let view: snapcompact.ArchiveView;
		try {
			view = await this.#rerenderedView(entry, model, archive.frames.length, false);
		} catch (error) {
			logger.warn("Snapcompact archive render without reasoning failed; reading its text without frames", {
				error: error instanceof Error ? error.message : String(error),
			});
			return readableView();
		}
		const preserveData = entry.preserveData;
		const slot = preserveData?.[snapcompact.PRESERVE_KEY];
		entry.preserveData = {
			...preserveData,
			[snapcompact.PRESERVE_KEY]: { ...(isRecord(slot) ? slot : {}), withoutThinking: view },
		};
		try {
			await this.#host.sessionManager.rewriteEntries();
		} catch (error) {
			entry.preserveData = preserveData;
			logger.warn("Persisting the snapcompact archive without reasoning failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return view;
	}

	/**
	 * `entry`'s archive re-rendered for `model` ({@link #rerenderSnapcompactArchive})
	 * as the view it reads; throws when the render fails. A summary an extension
	 * wrote keeps its own words, without reasoning unless `includeThinking`.
	 */
	async #rerenderedView(
		entry: CompactionEntry,
		model: Model,
		maxFrames: number,
		includeThinking: boolean,
	): Promise<snapcompact.ArchiveView> {
		const result = await this.#rerenderSnapcompactArchive(entry, model, maxFrames, includeThinking);
		const rendered = snapcompact.getPreservedArchive(result.preserveData);
		if (!rendered) throw new Error("The re-render produced no archive");
		return { summary: snapcompact.viewSummary(entry.summary, result.summary, !includeThinking), archive: rendered };
	}

	/** What decides `model`'s re-shaped views: its wire, identity, reasoning policy, configured shape, the shape
	 *  setting, the catalog rules in force (a provider registered later can change its shape or dense cutoff) and
	 *  its budgets. */
	#shapedViewKey(model: Model): string {
		const shapeSetting = cfgSnapcompactShape.get(this.#host.settings);
		return `reader|${model.api}|${model.provider}/${model.id}|${snapcompact.readerIncludesThinking(model)}|${JSON.stringify(model.snapcompactShape ?? null)}|${shapeSetting}|${cascadeRulesRevision()}|${this.#archiveTextBudget(model)}|${snapcompact.frameDataBytesBudget(model)}|${snapcompact.providerFrameBudget(model)}`;
	}

	/**
	 * `entry`'s archive as `model` reads it after re-rendering it from its kept
	 * source in the frame shape it reads best ({@link snapcompact.resolveShapeForText}),
	 * at most the frames its budgets and its archive share of the window hold,
	 * when the frames it would otherwise read (`shown`, else the original) are
	 * drawn in another shape ({@link #renderInShape}), or as text within its
	 * budget when no frames of the source can be drawn. `undefined` when they
	 * are not, when the archive keeps no whole source (none, or one older
	 * persistence cut short: re-rendering it would drop history the frames
	 * hold), when not one frame fits the window share (the frames stay, as for
	 * a reader of their shape), or when the render fails. Rendered once per
	 * shape, frame cap and reasoning policy; decided once per
	 * {@link #shapedViewKey}.
	 */
	async #viewInShape(
		entry: CompactionEntry,
		model: Model,
		shown: snapcompact.Archive | undefined,
	): Promise<snapcompact.ArchiveView | undefined> {
		let views = this.#shapedViews.get(entry);
		if (!views) {
			views = new Map();
			this.#shapedViews.set(entry, views);
		}
		const readerKey = this.#shapedViewKey(model);
		let view = views.get(readerKey);
		if (!view) {
			const archive = snapcompact.getPreservedArchive(entry.preserveData)!;
			// The legend declares reasoning scopes only when the reader keeps them and the archive has them.
			const includeThinking =
				snapcompact.readerIncludesThinking(model) && snapcompact.archiveIncludesThinking(entry.summary, archive);
			// What the re-render draws, as compaction builds it for this reader. A source older persistence cut
			// short lost its newest end, which the frames still hold.
			const source =
				archive.text && !isPersistenceTruncatedString(archive.text)
					? snapcompact.renderabilityProbeText("", entry.preserveData, entry.summary, includeThinking)
					: undefined;
			const shape = source
				? snapcompact.resolveShapeForText(source, model, cfgSnapcompactShape.get(this.#host.settings))
				: undefined;
			const textBudget = this.#archiveTextBudget(model);
			const maxFrames =
				shape &&
				!snapcompact.archiveInShape(shown ?? archive, shape, model, data =>
					this.#host.sessionManager.resolveFrameData(data),
				)
					? Math.min(
							this.#snapcompactFrameHardCap(shape, model),
							textBudget === undefined
								? Number.POSITIVE_INFINITY
								: Math.floor(
										(textBudget - snapcompactTextReserveTokens(shape)) /
											snapcompact.plannedFrameTokens(shape),
									),
						)
					: 0;
			if (!source || !shape || maxFrames < 1) {
				view = Promise.resolve(null);
			} else {
				let renders = this.#shapedRenders.get(entry);
				if (!renders) {
					renders = new Map();
					this.#shapedRenders.set(entry, renders);
				}
				const dense = snapcompact.denseCompanion(shape, model);
				// The render resolves its shapes again after an await: a render begun under other rules is never reused.
				const renderKey = `${includeThinking}|${maxFrames}|${JSON.stringify(shape)}|${JSON.stringify(dense)}|${cascadeRulesRevision()}`;
				let render = renders.get(renderKey);
				if (!render) {
					render = this.#renderInShape(entry, source, model, maxFrames, includeThinking);
					renders.set(renderKey, render);
				}
				// A source no frames can draw reads as text within this reader's own budget, as compaction falls back
				// to text; a failed render leaves the frames it has.
				view = render.then(outcome =>
					outcome === "failed"
						? null
						: outcome === "undrawable"
							? (this.#viewWithoutFrames(entry, archiveReader(model), model) ?? null)
							: outcome,
				);
			}
			views.set(readerKey, view);
		}
		const settled = await view;
		if (!settled) return undefined;
		let settledViews = this.#settledShapedViews.get(readerKey);
		if (!settledViews) {
			settledViews = new WeakMap();
			this.#settledShapedViews.set(readerKey, settledViews);
		}
		if (settledViews.get(entry)?.view !== settled) settledViews.set(entry, { view: settled });
		return settled;
	}

	/** {@link #rerenderedView} for {@link #viewInShape}, as a {@link ShapedRender}. */
	async #renderInShape(
		entry: CompactionEntry,
		source: string,
		model: Model,
		maxFrames: number,
		includeThinking: boolean,
	): Promise<ShapedRender> {
		try {
			if (!(await snapcompact.scanRenderability(source)).isSafe) return "undrawable";
			const view = await this.#rerenderedView(entry, model, maxFrames, includeThinking);
			return view.archive.frames.length > 0 ? view : "undrawable";
		} catch (error) {
			logger.warn("Snapcompact archive render in the reader's frame shape failed; sending the frames it has", {
				error: error instanceof Error ? error.message : String(error),
			});
			return "failed";
		}
	}

	/**
	 * Internal: Run auto-compaction with events.
	 *
	 * Every method, handoff included, runs to completion before this resolves,
	 * so the result reports the continuation that was actually scheduled — the
	 * loop-end routing decides from it whether the run pauses for that turn.
	 *
	 * @returns whether auto-compaction scheduled a follow-up turn.
	 */
	async runAutoCompaction(
		reason: "overflow" | "threshold" | "idle" | "incomplete",
		willRetry: boolean,
		options: {
			autoContinue?: boolean;
			triggerContextTokens?: number;
			/** Tokens from pending messages included in triggerContextTokens but absent from the prepared history. */
			pendingContextTokens?: number;
			/** Stored context before pending messages, measured before preparation rewrites its representation. */
			preparedContextTokens?: number;
			suppressContinuation?: boolean;
			phase?: CodexCompactionContext["phase"];
			terminalTextAnswer?: boolean;
			/** Mid-turn: splice history then return; do not await UI/extension fan-out. */
			detachPostCommit?: boolean;
			/** Index to resume from after an earlier preferred method failed. */
			methodIndex?: number;
			/** The preceding shakes already trimmed what they could before this fallback attempt; none of them failed. */
			fallbackFromShake?: boolean;
			/** A preceding shake or Spotlight step failed, so a rescue must still elide text before it drops images. */
			trimFailed?: boolean;
			/** A preceding method's request failed, so what it could have freed is unknown. */
			methodFailed?: boolean;
			/** A usable smolscan inspected the history but could not compact it. */
			smolscanTried?: boolean;
			/** {@link #overtakenCheck} from the start of the pass; set when it moves on to its next method. */
			overtaken?: () => boolean;
			/** What the next request may bill; defaults to the trigger figure. */
			nextRequestTokens?: number;
			/**
			 * This call services an explicit model-requested rollover
			 * (`new_context`): it bypasses the Auto-Compact toggle, and never
			 * falls through to ordinary summary compaction when the experimental
			 * capability is no longer present at dispatch time.
			 */
			explicitNewContextRequest?: boolean;
			/**
			 * Skip `snapcompact` regardless of model image support — a byte/payload-
			 * limit 413 recovery must not retry with an even larger, media-heavy
			 * request (#11482).
			 */
			excludeMediaMethods?: boolean;
			/**
			 * A bridge result the caller already claimed: commit it under its own method whatever the
			 * configured order, with no fallback to another method if the commit fails.
			 */
			bridgeSpeculation?: ArmedSpeculation;
			/** Explicit ordered methods overriding `methodOrder` / `idleMethodOrder` for this pass. */
			methodsOverride?: CompactionMethod[];
			/** Followup query forwarded to query-aware methods (`spotlight`, `smolscan`). */
			followupQuery?: string;
			/** Whether an idle pass came from the immediate timer or deferred cold resumption. */
			idleTrigger?: IdleCompactionTrigger;
			/** First method tried in this pass, for the idle divider's fallback label. */
			fallbackFromMethod?: CompactionMethod;
		} = {},
	): Promise<CompactionCheckResult> {
		const compactionSettings = this.#compactionSettings;
		// An explicit model-requested rollover bypasses the Auto-Compact toggle;
		// automatic threshold rollover stays gated exactly as before.
		const explicitNewContextRequest = options.explicitNewContextRequest === true;
		if (reason !== "idle" && !compactionSettings.enabled && !explicitNewContextRequest) {
			return COMPACTION_CHECK_NONE;
		}
		// Every threshold caller and strategy goes through here, so the fixed-context gate lives here once.
		if (reason === "threshold" && !explicitNewContextRequest) {
			// A competing threshold pass would invalidate the background handoff's snapshot.
			if (this.isBackgroundCompacting) return COMPACTION_CHECK_NONE;

			const deadEnd = this.#thresholdFixedContextDeadEnd();
			if (deadEnd) return deadEnd;
		}
		if (this.#usesExperimentalContextManagement()) {
			return await this.#runExperimentalContextRollover(reason, willRetry, options);
		}
		// The explicit request is valid only on the notes-backed rollover path.
		// If the experimental capability disappeared between request recognition
		// and this dispatch (tool surface or settings changed while tool results
		// were being persisted), drop the stale request rather than fall through
		// to ordinary summary compaction: no summary-provider request was agreed.
		if (explicitNewContextRequest) return COMPACTION_CHECK_NONE;
		const methods =
			options.methodsOverride ??
			resolveCompactionMethodOrder(
				reason === "idle" ? compactionSettings.idleMethodOrder : compactionSettings.methodOrder,
			);
		if (methods.length === 0) return COMPACTION_CHECK_NONE;
		// Whether a method after `index` can still run for this reason on the live model; `skip` excludes one kind.
		const availability = this.#availability();
		const usable = (candidate: CompactionMethod) =>
			isCompactionMethodUsable(
				candidate,
				reason,
				this.#model,
				compactionSettings,
				options.excludeMediaMethods === true,
				availability,
			);
		const laterMethodUsable = (index: number, skip?: CompactionMethod) =>
			methods.slice(index + 1).some(next => next !== skip && usable(next));
		// Without the mid-turn check a paused session could not compact before a long turn fills the window. Subagents
		// have it whatever the user set: their own settings turn it on.
		const canPause = reason === "threshold" && compactionSettings.midTurnEnabled !== false;
		const trimOnly = canPause && !methods.some(candidate => !TRIM_ONLY_METHODS.has(candidate) && usable(candidate));
		const contextTokens = options.triggerContextTokens ?? this.#estimateStoredContextTokens();
		const nextRequestTokens = options.nextRequestTokens ?? contextTokens;
		if (reason === "threshold" && !options.methodIndex && !options.bridgeSpeculation) {
			if (!canPause) this.resetMaintenancePause();
			else if (this.#maintenancePauseHolds(nextRequestTokens)) {
				// The same result as for the failed passes that led here.
				return trimOnly ? COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION : COMPACTION_CHECK_NONE;
			} else if (this.#failedPasses && this.#failedPasses.key !== this.#maintenanceKey()) {
				this.#failedPasses = undefined;
			}
		}
		const overtaken = options.overtaken ?? this.#overtakenCheck();
		const trimOnlyPass: TrimOnlyPass | undefined = trimOnly
			? {
					last: this.#maintenancePause,
					methodFailed: options.methodFailed === true,
					overtaken,
					pendingTokens: options.pendingContextTokens ?? 0,
					nextRequestTokens,
				}
			: undefined;
		let methodFailed = options.methodFailed === true;
		const generation = this.#host.promptGeneration();
		const terminalTextAnswer =
			options.terminalTextAnswer ?? isTerminalTextAssistantAnswer(this.#host.findLastAssistantMessage());
		const suppressContinuation = options.suppressContinuation === true;
		const shouldAutoContinue =
			!suppressContinuation && options.autoContinue !== false && compactionSettings.autoContinue !== false;
		// Only a threshold pass at a turn end may hand off on the live session. Typing cancels an idle pass, which
		// would leave the prompt a cold session, and an incomplete reply already left the transcript behind.
		const betweenTurns = reason === "threshold" && options.phase !== "mid_turn";
		const bridgeSpec = options.bridgeSpeculation;
		const startIndex = options.methodIndex ?? 0;
		// Past the last method: a bridge commit that fails leaves the uncompacted history in place.
		let methodIndex = bridgeSpec ? methods.length : -1;
		let method: CompactionMethod | undefined = bridgeSpec?.method;
		for (let index = startIndex; !bridgeSpec && index < methods.length; index++) {
			const candidate = methods[index];
			if (!usable(candidate)) continue;
			const liveModel = this.#model;
			// Re-sending a request that just failed for good only delays the
			// fallback. Skip it while a later method can still run.
			if (liveModel && this.#failedSpeculationMethods(liveModel).has(candidate) && laterMethodUsable(index)) {
				methodFailed ||= !this.#failedSpeculations?.unavailable.has(candidate);
				logger.debug("Skipping compaction method after a failed speculative attempt", {
					method: candidate,
					model: `${liveModel.provider}/${liveModel.id}`,
				});
				continue;
			}
			if (candidate === "remote" && liveModel && laterMethodUsable(index)) {
				// The native lane hands the history to the model itself, which rejects more than its window holds
				// before summarizing anything ("prompt is too long"). A configured endpoint is its own service.
				const contextWindow = liveModel.contextWindow ?? 0;
				if (
					!compactionSettings.remoteEndpoint &&
					contextWindow > 0 &&
					this.#estimateStoredContextTokens() > contextWindow
				) {
					logger.debug("Skipping native remote compaction of history over the model's window", {
						model: `${liveModel.provider}/${liveModel.id}`,
						contextWindow: liveModel.contextWindow,
					});
					continue;
				}
			}
			// A handoff that misses the prompt cache replays the whole transcript at full price, so it only
			// runs when nothing after it can.
			if (candidate === "handoff" && liveModel && laterMethodUsable(index)) {
				const readsWarmPrefix = betweenTurns
					? canCacheTurnEndHandoff
					: options.phase === "mid_turn"
						? canCacheMidTurnSideTurn
						: canCacheTurnEndSideTurn;
				if (!readsWarmPrefix(liveModel)) {
					logger.debug("Skipping handoff that misses the prompt cache", {
						model: `${liveModel.provider}/${liveModel.id}`,
						reason,
						phase: options.phase,
					});
					continue;
				}
			}
			method = candidate;
			methodIndex = index;
			break;
		}

		if (!method) {
			if (startIndex > 0 && canPause && methodFailed) {
				// Nor may it block the active model: the mid-turn check would take that for a dead end.
				if (overtaken()) return COMPACTION_CHECK_NONE;
				this.#noteFailedPass(trimOnly ? TRIM_ONLY_DEAD_END_WARNING : FAILED_METHODS_WARNING);
				// A failing summarizer never stops the session from continuing, whatever method comes after it: the pause
				// already ends the retries, and it lets a pass run before the window is full.
				return trimOnly ? COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION : COMPACTION_CHECK_NONE;
			}
			if (trimOnlyPass && (options.fallbackFromShake || options.smolscanTried)) {
				const band =
					COMPACTION_RECOVERY_BAND * resolveThresholdTokens(this.#model?.contextWindow ?? 0, compactionSettings);
				const tokensToFree = contextTokens - Math.floor(band);
				const skipElide = options.fallbackFromShake === true;
				const detachPostCommit = options.detachPostCommit === true;
				return await this.#rescueTrimOnlyOrder(trimOnlyPass, tokensToFree, skipElide, detachPostCommit, {
					generation,
					autoContinue: shouldAutoContinue,
					terminalTextAnswer,
					suppressContinuation,
				});
			}
			return startIndex > 0 && reason === "threshold"
				? COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION
				: COMPACTION_CHECK_NONE;
		}

		// A speculative pass may have already produced this compaction's summary
		// in the background, or still be generating one for the same method.
		// Armed results are claimed synchronously; a running pass that still
		// matches the active method, model, branch ancestry, and headroom lower
		// bound is awaited once the auto-compaction controller and start event
		// are installed so hitting the grace cap does not cancel work already
		// paid for and restart from scratch. Any incompatible or doomed run is
		// aborted immediately. Snapcompact/smolscan never use an LLM summary.
		let armedSpec: ArmedSpeculation | undefined;
		let pendingSpec: SpeculationRun | undefined;
		if (bridgeSpec) {
			armedSpec = method === "snapcompact" || method === "smolscan" ? undefined : bridgeSpec;
		} else {
			const liveSpec = this.#speculation;
			if (
				liveSpec &&
				!liveSpec.armed &&
				this.#canAwaitInFlightSpeculation(
					liveSpec,
					method,
					options.triggerContextTokens,
					options.pendingContextTokens,
				)
			) {
				pendingSpec = liveSpec;
			} else {
				const claimedSpec = this.#claimArmedSpeculation(options.triggerContextTokens, options.pendingContextTokens);
				armedSpec = method === "snapcompact" || method === "smolscan" ? undefined : claimedSpec;
			}
		}

		const effectiveSettings = resolveMethodSettings(compactionSettings, method);
		const fallbackFromShake = options.fallbackFromShake === true;
		const inlineShake = !armedSpec && (method === "shake" || method === "spotlight") ? method : undefined;
		// A shake/spotlight that falls back has already trimmed history, so the rest of
		// the chain measures against the trigger figure minus what it freed.
		const tryNextMethod = (tokensFreed = 0, failed = false, smolscanTried = false) => {
			const trimFailed = options.trimFailed === true || (inlineShake !== undefined && failed);
			return this.runAutoCompaction(reason, willRetry, {
				...options,
				...(reason === "threshold" &&
					tokensFreed > 0 &&
					options.triggerContextTokens !== undefined && {
						triggerContextTokens: Math.max(0, options.triggerContextTokens - tokensFreed),
					}),
				...(options.nextRequestTokens !== undefined && {
					nextRequestTokens: Math.max(0, options.nextRequestTokens - tokensFreed),
				}),
				methodIndex: methodIndex + 1,
				fallbackFromShake: !trimFailed && (fallbackFromShake || inlineShake !== undefined),
				trimFailed,
				smolscanTried: options.smolscanTried || smolscanTried,
				methodFailed: methodFailed || failed,
				overtaken,
				fallbackFromMethod: options.fallbackFromMethod ?? armedSpec?.method ?? method,
			});
		};

		// Shake and Spotlight trim inline (no remote summary LLM). If they cannot
		// recover enough context, resume from the next configured method instead of
		// hardcoding a context-full summary.
		if (inlineShake) {
			const outcome = await this.#runAutoShake(
				inlineShake,
				reason,
				willRetry,
				generation,
				shouldAutoContinue,
				terminalTextAnswer,
				options.triggerContextTokens,
				suppressContinuation,
				options.detachPostCommit === true,
				options.followupQuery,
				options.idleTrigger,
				options.fallbackFromMethod,
				trimOnlyPass,
			);
			if (outcome === "failed") {
				if (trimOnly || laterMethodUsable(methodIndex)) return await tryNextMethod(0, true);
				// Like a failed summary, an error in the last method does not stop the session from continuing.
				if (canPause && !overtaken()) this.#noteFailedPass(FAILED_METHODS_WARNING);
				return COMPACTION_CHECK_NONE;
			}
			if (!("tokensFreed" in outcome)) return outcome;
			return await tryNextMethod(outcome.tokensFreed, outcome.failed);
		}

		// Smolscan uses the @smol model to extract and mark key turns verbatim.
		if (method === "smolscan" && !armedSpec) {
			const outcome = await this.#runAutoSmolscan(
				reason,
				willRetry,
				generation,
				shouldAutoContinue,
				terminalTextAnswer,
				suppressContinuation,
				options.detachPostCommit === true,
				options.followupQuery,
				options.pendingContextTokens,
				options.idleTrigger,
				options.fallbackFromMethod,
				trimOnlyPass,
			);
			if (outcome === "unavailable") return await tryNextMethod();
			if (outcome === "fallback" || outcome === "failed") return await tryNextMethod(0, outcome === "failed", true);
			return outcome;
		}

		const emitAuto = this.#autoCompactionEmitter(armedSpec?.method ?? method, options.idleTrigger);
		const action: "context-full" | "handoff" | "snapcompact" | "remote" =
			armedSpec?.action ??
			(method === "remote"
				? "remote"
				: method === "snapcompact"
					? "snapcompact"
					: method === "handoff"
						? "handoff"
						: "context-full");
		// Abort any older auto-compaction before installing this run's controller.
		this.#autoCompactionAbortController?.abort();
		const autoCompactionAbortController = new AbortController();
		this.#autoCompactionAbortController = autoCompactionAbortController;
		const autoCompactionSignal = autoCompactionAbortController.signal;

		let compactionCommitted = false;
		try {
			// Install the controller before announcing the pass so new input
			// waits for the context rewrite instead of entering the live loop.
			await emitAuto({ type: "auto_compaction_start", reason, action }, false);
			if (pendingSpec) {
				const startSessionId = this.#host.sessionId();
				logger.debug("Awaiting in-flight speculative compaction", {
					method: pendingSpec.method,
					action,
					reason,
					contextTokensAtStart: pendingSpec.contextTokensAtStart,
					triggerContextTokens: options.triggerContextTokens,
				});
				await this.#awaitSpeculationOrAbort(pendingSpec.promise, autoCompactionSignal);
				if (autoCompactionSignal.aborted || pendingSpec.controller.signal.aborted || this.#host.isDisposed()) {
					await emitAuto(
						{
							type: "auto_compaction_end",
							action,
							result: undefined,
							aborted: true,
							willRetry: false,
						},
						options.detachPostCommit === true,
					);
					return COMPACTION_CHECK_NONE;
				}
				if (this.#host.sessionId() !== startSessionId) {
					await emitAuto(
						{
							type: "auto_compaction_end",
							action,
							result: undefined,
							aborted: false,
							willRetry: false,
							skipped: true,
						},
						options.detachPostCommit === true,
					);
					return COMPACTION_CHECK_NONE;
				}
				if (this.#speculation === pendingSpec) {
					armedSpec = this.#claimArmedSpeculation(options.triggerContextTokens, options.pendingContextTokens);
				}
				// Awaiting a speculation that failed permanently populates
				// `#failedSpeculations`; advance to the next configured method
				// instead of re-sending the same failing request.
				const liveModelAfterWait = this.#model;
				if (
					!armedSpec &&
					liveModelAfterWait &&
					this.#failedSpeculationMethods(liveModelAfterWait).has(method) &&
					laterMethodUsable(methodIndex)
				) {
					logger.debug("In-flight speculation failed permanently; trying next preference", {
						method,
						model: `${liveModelAfterWait.provider}/${liveModelAfterWait.id}`,
						reason,
					});
					await emitAuto(
						{
							type: "auto_compaction_end",
							action,
							result: undefined,
							aborted: false,
							willRetry: false,
							errorMessage: `Speculative ${method} compaction failed; trying the next preferred compaction method.`,
						},
						options.detachPostCommit === true,
					);
					return await tryNextMethod(0, !this.#failedSpeculations?.unavailable.has(method));
				}
			}
			if (armedSpec) {
				// A background speculation already produced this compaction's
				// summary; splice it in instead of paying for a blocking
				// summarization. tokensBefore reflects the live trigger size when
				// known — the armed value measured the smaller prefix at compute
				// time.
				logger.debug("Applying armed speculative compaction", {
					method: armedSpec.method,
					action,
					reason,
				});
				const liveTriggerBefore =
					options.triggerContextTokens !== undefined
						? Math.max(0, options.triggerContextTokens - (options.pendingContextTokens ?? 0))
						: undefined;
				const branchBefore = this.#projectCurrentBranchContextTokens();
				return await this.#commitAutoCompactionResult({
					summary: armedSpec.result.summary,
					shortSummary: armedSpec.result.shortSummary,
					firstKeptEntryId: armedSpec.result.firstKeptEntryId,
					tokensBefore: Math.max(armedSpec.result.tokensBefore, liveTriggerBefore ?? 0, branchBefore),
					details: armedSpec.result.details,
					preserveData: armedSpec.result.preserveData,
					fromExtension: false,
					codexCompaction: armedSpec.codexCompaction,
					method: armedSpec.method,
					providerReplayThroughEntryId:
						armedSpec.result.providerReplayThroughEntryId ??
						(armedSpec.result.preserveData?.openaiRemoteCompaction ||
						(armedSpec.result.preserveData?.anthropicCompaction &&
							this.#host.sessionManager.getBranch().at(-1)?.id !== armedSpec.snapshotLeafId)
							? armedSpec.snapshotLeafId
							: undefined),
					action,
					reason,
					willRetry,
					generation,
					shouldAutoContinue,
					terminalTextAnswer,
					suppressContinuation,
					fallbackFromShake,
					idleTrigger: options.idleTrigger,
					fallbackFromMethod: options.fallbackFromMethod,
					detachPostCommit: options.detachPostCommit === true,
					pendingContextTokens: options.pendingContextTokens,
					autoCompactionSignal,
					onCommitted: () => {
						compactionCommitted = true;
					},
				});
			}

			if (!this.#model) {
				await emitAuto(
					{
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: false,
						willRetry: false,
						skipped: true,
					},
					options.detachPostCommit === true,
				);
				return COMPACTION_CHECK_NONE;
			}

			const availableModels = this.#host.modelRegistry.getAvailable();
			if (availableModels.length === 0) {
				await emitAuto(
					{
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: false,
						willRetry: false,
						skipped: true,
					},
					options.detachPostCommit === true,
				);
				return COMPACTION_CHECK_NONE;
			}

			const pathEntries = this.#host.sessionManager.getModelBranch();

			let pathEntriesForCompaction = pathEntries;
			let preparation = prepareCompaction(pathEntriesForCompaction, effectiveSettings, this.#model, this.#tokenizer);
			if (!preparation) {
				// prepareCompaction found nothing to summarize because the kept region
				// is a single oversized recent turn — findCutPoint never cuts inside a
				// tool result, so a huge tool-result / fenced block tail leaves nothing
				// on the summarizable side and summary compaction cannot even start.
				// That is exactly the dead-end the elide shake rescues: it reaches
				// INSIDE the tail and offloads heavy content to an artifact placeholder,
				// shrinking the tail so findCutPoint can then move the cut and leave
				// older turns to summarize. Run the same tiered rescue the
				// post-maintenance guard uses (elide, then image drop), with progress
				// defined as "prepareCompaction now succeeds on the rewritten branch",
				// and fall through to the normal compaction body when it does (writing
				// a compaction entry anchors the stale billed usage so the
				// auto-continue re-check cannot re-trip and loop the warning — issue
				// #4786). `skipElide` when we already fell through from a shake
				// method (it tried and found nothing); skip entirely on the idle timer
				// (it re-checks usage on its own cadence).
				let rescueRewroteHistory = false;
				// A snapcompact CompactionEntry is invisible to both rescue tiers
				// below (they only inspect message entries) and to prepareCompaction
				// itself (last-entry-is-compaction guard), so a frame archive billed
				// past the threshold dead-ends here on every resume. Rebuild it at a
				// threshold-derived frame budget first — but treat that as complete
				// only when it actually created headroom: the latest archive may not
				// be the oversized tail (e.g. a huge kept tool result after it), and
				// declaring victory on a mere frame-count shrink would skip the
				// elide/image tiers that can still reach that tail and suppress a
				// warning the user should see.
				let frameRescueResult: snapcompact.CompactionResult | undefined;
				let frameRescueCreatedHeadroom = false;
				if (reason !== "idle") {
					const pendingTokens = this.#archiveTextPendingTokens(options.pendingContextTokens);
					frameRescueResult = await this.#rescueSnapcompactFrameOverflow(
						pathEntriesForCompaction,
						effectiveSettings,
						autoCompactionSignal,
						pendingTokens,
					);
					if (frameRescueResult) {
						rescueRewroteHistory = true;
						pathEntriesForCompaction = this.#host.sessionManager.getModelBranch();
						// A rescue for a reader of the archive's text already fits the pending prompt in the band.
						frameRescueCreatedHeadroom = this.#compactionCreatedHeadroom();
					}
					if (!frameRescueCreatedHeadroom) {
						await this.#rescueCompactionDeadEnd(autoCompactionSignal, {
							skipElide: fallbackFromShake,
							pendingTokens,
							hasProgress: () => {
								// Only reached when a tier actually freed something, so the
								// branch has been rewritten either way.
								rescueRewroteHistory = true;
								pathEntriesForCompaction = this.#host.sessionManager.getModelBranch();
								preparation = prepareCompaction(
									pathEntriesForCompaction,
									effectiveSettings,
									this.#model,
									this.#tokenizer,
								);
								return preparation !== undefined;
							},
						});
					}
				}
				if (!preparation) {
					const noProgressDeadEnd = reason !== "idle" && !frameRescueCreatedHeadroom;
					const implicatedFrames =
						frameRescueResult && !frameRescueCreatedHeadroom
							? (snapcompact.getPreservedArchive(frameRescueResult.preserveData)?.frames.length ?? 0)
							: 0;
					const deadEndWarning = noProgressDeadEnd
						? this.#compactionDeadEndWarning(
								this.#deadEndRemedies("shrink it (e.g. clear large tool output)", implicatedFrames),
							)
						: undefined;
					// A rescue that appended a rebuilt archive without creating
					// headroom must carry the dead-end badge on the entry the
					// transcript actually shows (the rebuilt one), or the pause
					// loses its explanation once the notice scrolls away. Stamp it
					// BEFORE the auto_compaction_end event: a result-carrying event
					// makes the TUI rebuild the chat from the current entries
					// immediately, so a later stamp would not appear until some
					// unrelated rebuild.
					if (deadEndWarning && frameRescueResult) {
						const stampEntry = this.#host.sessionManager.getLatestCompaction();
						if (stampEntry) {
							stampEntry.warning = deadEndWarning;
							await this.#host.sessionManager.rewriteEntries();
						}
					}
					// A successful frame rescue rewrote history and activated a new
					// compaction entry — surface it as a real (non-skipped) result so
					// the TUI rebuilds the transcript instead of treating the pass as
					// a benign no-op.
					const emitRescue = frameRescueResult
						? this.#autoCompactionEmitter("snapcompact", options.idleTrigger)
						: emitAuto;
					await emitRescue(
						{
							type: "auto_compaction_end",
							action,
							result: frameRescueResult && {
								...frameRescueResult,
								preserveData: stripSnapcompactState(frameRescueResult.preserveData),
							},
							aborted: false,
							willRetry: false,
							skipped: frameRescueResult === undefined,
						},
						options.detachPostCommit === true,
					);
					let continuationScheduled = false;
					if (frameRescueCreatedHeadroom) {
						continuationScheduled = this.#host.scheduleCompactionContinuation({
							generation,
							autoContinue: shouldAutoContinue,
							terminalTextAnswer,
							suppressContinuation,
						});
					} else if (!suppressContinuation && this.#host.agent.hasQueuedMessages()) {
						this.#host.scheduleAgentContinue({
							source: "frame-rescue-queued-message",
							delayMs: 100,
							generation,
							shouldContinue: () => this.#host.agent.hasQueuedMessages(),
						});
						continuationScheduled = true;
					}
					if (deadEndWarning) {
						this.#host.emitNotice("warning", deadEndWarning, "compaction");
					}
					// A rescue that offloaded content but still could not produce a
					// preparation rewrote the branch; flag it so the overflow-recovery
					// rollback does not re-restore the just-failed assistant turn on top
					// of the elided tail.
					const base = continuationScheduled
						? COMPACTION_CHECK_CONTINUATION
						: noProgressDeadEnd
							? COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION
							: COMPACTION_CHECK_NONE;
					return rescueRewroteHistory ? { ...base, historyRewritten: true } : base;
				}
			}

			let hookCompaction: CompactionResult | undefined;
			let fromExtension = false;
			let preserveData: Record<string, unknown> | undefined;
			let codexCompaction: CodexCompactionContext | undefined;
			let providerReplayThroughEntryId: string | undefined;

			if (this.#host.extensionRunner?.hasHandlers("session_before_compact")) {
				const hookResult = (await this.#host.extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntriesForCompaction,
					customInstructions: undefined,
					signal: autoCompactionSignal,
				})) as SessionBeforeCompactResult | undefined;

				if (hookResult?.cancel) {
					logger.debug("Automatic compaction vetoed by session_before_compact hook", {
						reason,
						phase: options.phase,
						triggerContextTokens: options.triggerContextTokens,
					});
					await emitAuto(
						{
							type: "auto_compaction_end",
							action,
							result: undefined,
							aborted: true,
							willRetry: false,
						},
						options.detachPostCommit === true,
					);
					return COMPACTION_CHECK_VETOED;
				}

				if (hookResult?.compaction) {
					hookCompaction = hookResult.compaction;
					fromExtension = true;
				}
			}

			const compactionPrep = await this.#prepareCompactionFromHooks(
				preparation,
				hookCompaction,
				autoCompactionSignal,
			);

			// Handoff runs as a summary source: generate the document off the live
			// context (cache-friendly side request), then commit it like any other
			// compaction summary. A failed generation advances to the next
			// configured preference.
			let handoffDocument: string | undefined;
			if (action === "handoff" && compactionPrep.kind !== "fromHook") {
				const model = this.#model;
				if (!model) throw new Error("No model selected for handoff");
				handoffDocument = await this.#host.generateHandoffDocument(AUTO_HANDOFF_THRESHOLD_FOCUS, {
					model,
					autoTriggered: true,
					betweenTurns,
					signal: autoCompactionSignal,
				});
				if (autoCompactionSignal.aborted) {
					await emitAuto(
						{
							type: "auto_compaction_end",
							action,
							result: undefined,
							aborted: true,
							willRetry: false,
						},
						options.detachPostCommit === true,
					);
					return COMPACTION_CHECK_NONE;
				}
				if (!handoffDocument) {
					logger.warn("Auto-handoff returned no document; trying next preferred compaction method", {
						reason,
					});
					await emitAuto(
						{
							type: "auto_compaction_end",
							action,
							result: undefined,
							aborted: false,
							willRetry: false,
							errorMessage: "Auto-handoff returned no document; trying the next preferred compaction method.",
						},
						options.detachPostCommit === true,
					);
					return await tryNextMethod(0, true);
				}
			}

			let summary: string;
			let shortSummary: string | undefined;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let details: unknown;

			// Snapcompact runs locally first. The post-compaction context = kept-recent
			// + a summary message carrying the imaged archive at the reading model's
			// frame price; #computeSnapcompactMaxFrames sizes the frame cap from the
			// room under the trigger so the compaction leaves space for new turns
			// instead of re-firing a few turns later. Any local blocker (missing
			// font coverage, kept-history too large, post-render overflow, no room
			// under the trigger on a threshold pass) advances automatic
			// maintenance to the next
			// configured preference instead of wedging the session (#3659). Manual
			// `/compact snapcompact` remains local-only because its one-method override
			// leaves no fallback.
			let snapcompactResult: snapcompact.CompactionResult | undefined;
			let snapcompactBlocker: string | undefined;
			if (action === "snapcompact" && compactionPrep.kind !== "fromHook") {
				const snapcompactIncludeThinking = snapcompact.readerIncludesThinking(this.#model);
				// The scanned shape and frame cap belong to the model they were sized for; the preflight's
				// font scan and the yield below both let a model switch land.
				const scannedModel = this.#model;
				const renderScan = await this.#snapcompactPreflight(
					preparation,
					snapcompactIncludeThinking,
					cfgSnapcompactShape.get(this.#host.settings),
				);
				const shape = renderScan.shape;
				if (!renderScan.isSafe) {
					logger.warn("Snapcompact disabled: no installed font covers the whole transcript", {
						model: this.#model?.id,
					});
					snapcompactBlocker =
						"snapcompact disabled: no installed font covers the whole transcript; trying the next preferred compaction method.";
				} else {
					const pendingTokens = options.pendingContextTokens ?? 0;
					const maxFrames = this.#computeSnapcompactMaxFrames(preparation, effectiveSettings, pendingTokens);
					if (maxFrames < 1) {
						logger.warn("Snapcompact skipped: kept history alone exceeds the context budget", {
							model: this.#model?.id,
						});
						snapcompactBlocker =
							"snapcompact: kept history alone exceeds the context budget; trying the next preferred compaction method.";
					} else {
						// The preflight and the render each block the loop for a long history; let it breathe between them.
						await Bun.sleep(0);
						if (this.#model !== scannedModel) {
							logger.warn("Snapcompact skipped: the active model changed during preflight", {
								from: scannedModel?.id,
								to: this.#model?.id,
							});
							snapcompactBlocker =
								"snapcompact: the active model changed during preflight; trying the next preferred compaction method.";
						}
					}
					if (!snapcompactBlocker) {
						snapcompactResult = await this.#renderSnapcompactArchive(
							preparation,
							{
								convertToLlm: convertForSnapcompact,
								model: this.#model,
								shape,
								maxFrames,
								includeThinking: snapcompactIncludeThinking,
							},
							effectiveSettings,
							pendingTokens,
						);
						if (!snapcompactResult) {
							snapcompactBlocker =
								"snapcompact produced too much standing image payload; trying the next preferred compaction method.";
						}
						if (snapcompactResult) {
							const budget = this.#contextTokenBudget(effectiveSettings);
							const projected = this.#projectSnapcompactContextTokens(preparation, snapcompactResult);
							// Reduction check in the encrypted-reasoning-excluded domain so opaque
							// replay signatures cannot inflate the removable baseline (#10716);
							// `triggerContextTokens` is already an encrypted-excluded stored
							// estimate, and `#projectPreSnapcompactContextTokens` now matches it.
							const projectedForReduction = this.#projectSnapcompactContextTokens(
								preparation,
								snapcompactResult,
								{
									excludeEncryptedReasoning: true,
								},
							);
							// A stored trigger estimate counts the whole standing summary; take
							// back one a new archive cannot replace, as the local baseline does
							// (which also prices the prepared region when that is set).
							const unreplacedSummary =
								options.triggerContextTokens !== undefined &&
								options.preparedContextTokens === undefined &&
								!this.#replacesStandingSummary(preparation)
									? this.#host.messages().find(message => message.role === "compactionSummary")
									: undefined;
							const reductionBaseline =
								options.triggerContextTokens !== undefined
									? Math.max(
											0,
											options.triggerContextTokens -
												(options.pendingContextTokens ?? 0) -
												(unreplacedSummary ? this.#tokenizer.countMessage(unreplacedSummary) : 0),
										)
									: this.#projectPreSnapcompactContextTokens(preparation);
							const preparedReductionBaseline =
								options.preparedContextTokens === undefined
									? reductionBaseline
									: Math.max(0, reductionBaseline - options.preparedContextTokens) +
										this.#projectPreSnapcompactContextTokens(preparation);
							if (
								projectedForReduction >= preparedReductionBaseline ||
								!this.#compactionReducesContext(
									preparation,
									pathEntriesForCompaction,
									this.#projectCurrentBranchContextTokens(pathEntriesForCompaction),
									snapcompactResult.firstKeptEntryId,
									projectedForReduction,
									preparedReductionBaseline,
									"snapcompact",
								)
							) {
								logger.warn("Snapcompact projection would not reduce context", {
									model: this.#model?.id,
									projected: projectedForReduction,
									reductionBaseline: preparedReductionBaseline,
								});
								snapcompactBlocker =
									"snapcompact would not reduce context; trying the next preferred compaction method.";
								snapcompactResult = undefined;
							} else if (projected > budget) {
								logger.warn("Snapcompact still overflows the window after frame-budget sizing", {
									model: this.#model?.id,
									projected,
									budget,
								});
								snapcompactBlocker =
									"snapcompact could not bring the context under the limit; trying the next preferred compaction method.";
								snapcompactResult = undefined;
							} else if (
								!willRetry &&
								reason !== "idle" &&
								this.#snapcompactLeavesNoHeadroom(projectedForReduction + pendingTokens, effectiveSettings)
							) {
								logger.warn("Snapcompact archive leaves no room under the compaction trigger", {
									model: this.#model?.id,
									projected: projectedForReduction,
									pendingTokens,
								});
								// With no later summarizing method to try, a reducing archive that
								// fits the window still beats sending the whole history. Shake does
								// not count: it only elides what it finds and may drop nothing.
								const laterSummaryUsable = laterMethodUsable(methodIndex, "shake");
								if (laterSummaryUsable || projected + pendingTokens > budget) {
									snapcompactBlocker =
										"snapcompact could not leave room under the compaction trigger; trying the next preferred compaction method.";
									snapcompactResult = undefined;
								} else {
									this.#host.emitNotice(
										"warning",
										"snapcompact could not leave room under the compaction trigger; keeping its archive because no later summarizing compaction method is usable.",
										"compaction",
									);
								}
							}
						}
					}
				}
				if (snapcompactBlocker) {
					this.#host.emitNotice("warning", snapcompactBlocker, "compaction");
					await emitAuto(
						{
							type: "auto_compaction_end",
							action,
							result: undefined,
							aborted: false,
							willRetry: false,
							errorMessage: snapcompactBlocker,
						},
						options.detachPostCommit === true,
					);
					return await tryNextMethod();
				}
			}

			if (compactionPrep.kind === "fromHook") {
				({
					summary,
					shortSummary,
					firstKeptEntryId,
					tokensBefore,
					details,
					preserveData,
					providerReplayThroughEntryId,
				} = compactionPrep);
			} else if (handoffDocument) {
				const handoffSummary = handoffSummaryFromDocument(handoffDocument, preparation);
				summary = handoffSummary.summary;
				shortSummary = undefined;
				firstKeptEntryId = preparation.firstKeptEntryId;
				tokensBefore = preparation.tokensBefore;
				details = handoffSummary.details;
				preserveData = compactionPrep.preserveData;
			} else if (snapcompactResult) {
				({ summary, shortSummary, firstKeptEntryId, tokensBefore, details } = snapcompactResult);
				preserveData = { ...compactionPrep.preserveData, ...snapcompactResult.preserveData };
			} else {
				const liveModel = this.#model;
				const candidates = this.#getCompactionModelCandidates(
					availableModels,
					method === "remote" && !effectiveSettings.remoteEndpoint && liveModel
						? candidate => canUseLiveProviderNativeCompaction(candidate, liveModel, effectiveSettings)
						: undefined,
				);
				const retrySettings = cfgRetry.get(this.#host.settings);
				const telemetry = resolveTelemetry(this.#host.agent.telemetry, this.#host.sessionId());
				let compactResult: CompactionResult | undefined;
				let lastError: unknown;
				let nativeCompactionFailure: { error: NativeCompactionError; provider: string } | undefined;
				const journal = this.#journalCompaction(method);
				codexCompaction = createCodexCompactionContext({
					trigger: "auto",
					reason: "context_limit",
					phase:
						options.phase ??
						(reason === "threshold" ? "pre_turn" : reason === "idle" ? "standalone_turn" : "mid_turn"),
				});

				for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
					const candidate = candidates[candidateIndex];
					const hasMoreCandidates = candidateIndex < candidates.length - 1;
					const hasMoreMethods = methodIndex + 1 < methods.length;
					const apiKey = await this.#host.modelRegistry.getApiKey(candidate, this.#host.sessionId());
					if (!apiKey) continue;
					throwIfNativeCompactionFailureBlocks(nativeCompactionFailure, candidate, preparation.settings);

					let attempt = 0;
					while (true) {
						let summaryProviderRetried = false;
						// Only the last candidate of the last method owns summary retries. Other
						// candidates keep the outer loop's existing fallback behavior. The policy
						// uses the existing retry knobs exactly, replacing rather than multiplying
						// the outer provider-retry budget once an inner retry actually runs.
						const summaryRetry: SummaryOptions["oneshotRetry"] =
							method === "soft" && retrySettings.enabled && !hasMoreCandidates && !hasMoreMethods
								? {
										maxAttempts: retrySettings.maxRetries + 1,
										baseDelayMs: retrySettings.baseDelayMs,
										maxDelayMs:
											retrySettings.maxDelayMs === 0 ? Number.MAX_SAFE_INTEGER : retrySettings.maxDelayMs,
										onRetry: () => {
											summaryProviderRetried = true;
										},
									}
								: false;
						try {
							const convertToLlm = await this.#summaryConvertToLlm(preparation, candidate, autoCompactionSignal);
							compactResult = await compact(
								this.#host.obfuscatePreparationForProvider(preparation),
								candidate,
								this.#host.modelRegistry.resolver(candidate, this.#host.sessionId()),
								undefined,
								autoCompactionSignal,
								{
									promptOverride: this.#host.obfuscateTextForProvider(compactionPrep.hookPrompt),
									extraContext: compactionPrep.hookContext,
									loadExtraContext: compactionPrep.loadMemoryContext,
									remoteSystemPrompt: this.#host.agent.state.systemPrompt,
									...this.#sessionSummaryOptions(candidate, convertToLlm, telemetry),
									initiatorOverride: "agent",
									codexCompaction,
									// On the final soft fallback, split summaries recover independently: a failed
									// prefix does not repeat a successful history request. Other fallbacks and
									// errors deferred by the inner policy remain owned by this outer loop.
									oneshotRetry: summaryRetry,
									// The session's side transport, as manual compaction uses: the live turns'
									// per-request settings (thinking budgets, Kimi format, offline mode, credential
									// redaction), so a native request re-issuing the turn matches its cached prefix.
									// Wrapped so every provider attempt is journaled.
									completeImpl: async (requestModel, requestContext, requestOptions) => {
										const stream = await this.#host.sideStreamFn(
											requestModel,
											requestContext,
											requestOptions,
										);
										const message = await stream.result();
										journal?.(message);
										return message;
									},
									onRemoteUsage: journal,
								},
							);
							break;
						} catch (error) {
							if (autoCompactionSignal.aborted) {
								throw error;
							}

							const message = error instanceof Error ? error.message : String(error);
							const id = AIError.classify(
								error instanceof NativeCompactionError ? error.cause : error,
								candidate.api,
							);
							if (AIError.is(id, AIError.Flag.AuthFailed)) {
								if (!nativeCompactionFailure) lastError = this.#buildCompactionAuthError();
								break;
							}
							if (AIError.is(id, AIError.Flag.Timeout)) {
								const nativeFailure = error instanceof NativeCompactionError;
								logger.warn(
									nativeFailure
										? "Provider-native auto-compaction timed out, preserving native failure"
										: hasMoreCandidates
											? "Auto-compaction summarization timed out, trying next model"
											: "Auto-compaction summarization timed out, not retrying same model",
									{
										error: message,
										model: `${candidate.provider}/${candidate.id}`,
									},
								);
								if (nativeFailure) {
									nativeCompactionFailure ??= { error, provider: candidate.provider };
									lastError = nativeCompactionFailure.error;
								} else {
									lastError = error;
								}
								break;
							}

							// A native transport that retries transient failures itself already
							// spent that budget; replaying the request multiplies it while the
							// next usable method waits (#21885). A single-shot transport, or
							// remote with no usable method after it, keeps the retry below.
							if (
								error instanceof NativeCompactionError &&
								error.transportRetried &&
								laterMethodUsable(methodIndex)
							) {
								logger.warn("Provider-native auto-compaction failed, advancing to the next method", {
									error: message,
									model: `${candidate.provider}/${candidate.id}`,
								});
								nativeCompactionFailure ??= { error, provider: candidate.provider };
								lastError = nativeCompactionFailure.error;
								break;
							}

							const retryAfterMs = this.#host.parseRetryAfterMsFromError(message);
							// An input the summarizer cannot fit is deterministic: the same
							// prompt fails identically every attempt, so the retry budget is
							// pure latency and the next candidate (a larger window) is the
							// only move that can succeed. Overflow therefore vetoes the
							// transient/usage-limit arms, which a provider blob can trip on
							// coincidence alone.
							const shouldRetry =
								!summaryProviderRetried &&
								retrySettings.enabled &&
								attempt < retrySettings.maxRetries &&
								!AIError.is(id, AIError.Flag.ContextOverflow) &&
								(retryAfterMs !== undefined ||
									AIError.is(id, AIError.Flag.Transient) ||
									AIError.is(id, AIError.Flag.UsageLimit));
							if (!shouldRetry) {
								if (error instanceof NativeCompactionError) {
									nativeCompactionFailure ??= { error, provider: candidate.provider };
									lastError = nativeCompactionFailure.error;
								} else {
									lastError = error;
								}
								break;
							}

							const baseDelayMs = retrySettings.baseDelayMs * 2 ** attempt;
							const delayMs = retryAfterMs !== undefined ? Math.max(baseDelayMs, retryAfterMs) : baseDelayMs;

							// With another candidate available, a long wait is not worth it. The
							// last candidate waits within the user's provider-wait cap
							// (`retry.maxDelayMs`, 0 = uncapped); past it, the outer method
							// cascade can still recover or report the failure (#15311).
							// `retry.waitForUsageReset` opts into sleeping through a provider-
							// stated usage-limit reset, as turn recovery does: only on the last
							// candidate, only with the provider's own retry hint, and never
							// longer than that hint.
							const waitForUsageReset =
								!hasMoreCandidates &&
								retrySettings.waitForUsageReset === true &&
								AIError.is(id, AIError.Flag.UsageLimit) &&
								retryAfterMs !== undefined &&
								delayMs <= retryAfterMs;
							const maxAcceptableDelayMs = hasMoreCandidates
								? 30_000
								: retrySettings.maxDelayMs > 0 && !waitForUsageReset
									? retrySettings.maxDelayMs
									: Number.POSITIVE_INFINITY;
							if (delayMs > maxAcceptableDelayMs) {
								if (error instanceof NativeCompactionError) {
									nativeCompactionFailure ??= { error, provider: candidate.provider };
									lastError = nativeCompactionFailure.error;
									break;
								}
								logger.warn("Auto-compaction retry delay too long, advancing fallback", {
									delayMs,
									retryAfterMs,
									error: message,
									model: `${candidate.provider}/${candidate.id}`,
								});
								lastError = error;
								break; // Exit retry loop; try the next candidate or preferred method.
							}

							attempt++;
							logger.warn("Auto-compaction failed, retrying", {
								attempt,
								maxRetries: retrySettings.maxRetries,
								delayMs,
								retryAfterMs,
								error: message,
								model: `${candidate.provider}/${candidate.id}`,
							});
							if (AIError.is(id, AIError.Flag.UsageLimit)) {
								await new UsageResetWait(this.#host.modelRegistry.authStorage, {
									provider: candidate.provider,
									modelId: candidate.id,
									sessionId: this.#host.sessionId(),
								}).until(Date.now() + delayMs, autoCompactionSignal);
							} else {
								await scheduler.wait(delayMs, { signal: autoCompactionSignal });
							}
						}
					}

					if (compactResult) {
						break;
					}
				}

				if (!compactResult) {
					if (lastError) {
						throw lastError;
					}
					throw new MethodUnavailableError("Compaction failed: no available model");
				}

				summary = compactResult.summary;
				shortSummary = compactResult.shortSummary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				details = compactResult.details;
				preserveData = mergeLlmCompactionPreserveData(compactionPrep.preserveData, compactResult.preserveData);
				providerReplayThroughEntryId = compactResult.providerReplayThroughEntryId;
			}

			const liveTriggerTokensBefore =
				options.triggerContextTokens !== undefined
					? Math.max(0, options.triggerContextTokens - (options.pendingContextTokens ?? 0))
					: undefined;
			const branchTokensBefore = this.#projectCurrentBranchContextTokens(pathEntriesForCompaction);
			const effectiveTokensBefore = Math.max(tokensBefore, liveTriggerTokensBefore ?? 0);
			const candidateTokensBefore = Math.max(effectiveTokensBefore, branchTokensBefore);
			const projectedAfter = this.#projectCompactedContextTokens({
				summary,
				shortSummary,
				firstKeptEntryId,
				tokensBefore: candidateTokensBefore,
				details,
				preserveData,
				method: fromExtension ? undefined : method,
				providerReplayThroughEntryId,
			});
			if (
				compactionPrep.kind !== "fromHook" &&
				!this.#compactionReducesContext(
					preparation,
					pathEntriesForCompaction,
					branchTokensBefore,
					firstKeptEntryId,
					projectedAfter,
					effectiveTokensBefore > 0 ? effectiveTokensBefore : branchTokensBefore,
					method,
				)
			) {
				logger.warn("Compaction projection would not reduce context", {
					model: this.#model?.id,
					method,
					projected: projectedAfter,
					branchTokensBefore,
					effectiveTokensBefore,
				});
				const laterUsable = laterMethodUsable(methodIndex);
				const noReductionMessage = laterUsable
					? `${action} compaction would not reduce context; trying the next preferred compaction method.`
					: `${action} compaction would not reduce context.`;
				this.#host.emitNotice("warning", noReductionMessage, "compaction");
				await emitAuto(
					{
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: false,
						willRetry: false,
						skipped: !laterUsable,
						errorMessage: noReductionMessage,
					},
					options.detachPostCommit === true,
				);
				if (laterUsable) {
					return await tryNextMethod();
				}
				// The request worked: the dead-end guard takes over from here.
				this.resetMaintenancePause();
				return reason === "threshold" ? COMPACTION_CHECK_BLOCK_AUTOMATIC_CONTINUATION : COMPACTION_CHECK_NONE;
			}
			if (projectedAfter < candidateTokensBefore) {
				tokensBefore = candidateTokensBefore;
			} else if (liveTriggerTokensBefore !== undefined && liveTriggerTokensBefore > tokensBefore) {
				tokensBefore = liveTriggerTokensBefore;
			}

			return await this.#commitAutoCompactionResult({
				summary,
				shortSummary,
				firstKeptEntryId,
				tokensBefore,
				details,
				preserveData,
				fromExtension,
				codexCompaction,
				method: fromExtension ? undefined : method,
				providerReplayThroughEntryId,
				action,
				reason,
				willRetry,
				generation,
				shouldAutoContinue,
				terminalTextAnswer,
				suppressContinuation,
				fallbackFromShake,
				idleTrigger: options.idleTrigger,
				fallbackFromMethod: options.fallbackFromMethod,
				detachPostCommit: options.detachPostCommit === true,
				pendingContextTokens: options.pendingContextTokens,
				autoCompactionSignal,
				onCommitted: () => {
					compactionCommitted = true;
				},
			});
		} catch (error) {
			if (autoCompactionSignal.aborted) {
				await emitAuto(
					{
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: true,
						willRetry: false,
					},
					options.detachPostCommit === true,
				);
				return COMPACTION_CHECK_NONE;
			}
			const errorMessage = error instanceof Error ? error.message : "compaction failed";
			const contextErrorMessage =
				reason === "overflow"
					? `Context overflow recovery failed: ${errorMessage}`
					: reason === "incomplete"
						? `Incomplete response recovery failed: ${errorMessage}`
						: `Auto-compaction failed: ${errorMessage}`;
			methodFailed ||= !(error instanceof MethodUnavailableError);
			if (!compactionCommitted && methodIndex + 1 < methods.length) {
				logger.warn("Automatic compaction method failed; trying next preference", {
					method,
					error: errorMessage,
				});
				await emitAuto(
					{
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: false,
						willRetry: false,
						errorMessage: `${contextErrorMessage}; trying the next preferred compaction method.`,
					},
					options.detachPostCommit === true,
				);
				return await tryNextMethod();
			}
			await emitAuto(
				{
					type: "auto_compaction_end",
					action,
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage: contextErrorMessage,
				},
				options.detachPostCommit === true,
			);
			if (canPause && !bridgeSpec && !compactionCommitted && methodFailed && !overtaken()) {
				this.#noteFailedPass(FAILED_METHODS_WARNING);
			}
		} finally {
			if (this.#autoCompactionAbortController === autoCompactionAbortController) {
				this.#autoCompactionAbortController = undefined;
			}
		}
		return COMPACTION_CHECK_NONE;
	}

	/**
	 * Shared auto-maintenance commit tail: append the compaction entry, splice
	 * the rebuilt context into the live agent, run the post-commit progress
	 * checks (retry fit / recovery band with the tiered dead-end rescue), emit
	 * `auto_compaction_end`, and schedule the follow-up turn. Used by both the
	 * blocking production path and the armed speculative-apply path.
	 */
	async #commitAutoCompactionResult(args: {
		summary: string;
		shortSummary: string | undefined;
		firstKeptEntryId: string;
		tokensBefore: number;
		details: unknown;
		preserveData: Record<string, unknown> | undefined;
		fromExtension: boolean;
		codexCompaction: CodexCompactionContext | undefined;
		method: CompactionMethod | undefined;
		providerReplayThroughEntryId?: string;
		action: "context-full" | "handoff" | "snapcompact" | "remote" | "smolscan";
		reason: "overflow" | "threshold" | "idle" | "incomplete";
		willRetry: boolean;
		generation: number;
		shouldAutoContinue: boolean;
		terminalTextAnswer: boolean;
		suppressContinuation: boolean;
		fallbackFromShake: boolean;
		idleTrigger?: IdleCompactionTrigger;
		fallbackFromMethod?: CompactionMethod;
		detachPostCommit: boolean;
		autoCompactionSignal: AbortSignal;
		onCommitted: () => void;
		/** A pre-prompt pass's prompt, not yet in the session. */
		pendingContextTokens?: number;
		trimOnly?: TrimOnlyPass;
	}): Promise<CompactionCheckResult> {
		const { action, reason, willRetry, detachPostCommit, autoCompactionSignal } = args;
		const emitAuto = this.#autoCompactionEmitter(args.method, args.idleTrigger);
		if (autoCompactionSignal.aborted) {
			await emitAuto(
				{
					type: "auto_compaction_end",
					action,
					result: undefined,
					aborted: true,
					willRetry: false,
				},
				detachPostCommit,
			);
			return COMPACTION_CHECK_NONE;
		}

		args.onCommitted();
		const { trimOnly } = args;
		if (!trimOnly) this.resetMaintenancePause();
		const storedBefore = trimOnly ? this.#estimateStoredContextTokens() : 0;
		const savedCompactionEntry = await this.#commitCompactionEntry({
			summary: args.summary,
			shortSummary: args.shortSummary,
			firstKeptEntryId: args.firstKeptEntryId,
			tokensBefore: args.tokensBefore,
			details: args.details,
			fromExtension: args.fromExtension,
			preserveData: args.preserveData,
			codexCompaction: args.codexCompaction,
			method: args.method,
			idle:
				reason === "idle"
					? { trigger: args.idleTrigger ?? "idle-timer", fallbackFrom: args.fallbackFromMethod }
					: undefined,
			providerReplayThroughEntryId: args.providerReplayThroughEntryId,
			advisorResetReason: "auto-compaction",
			detachExtensionEmit: detachPostCommit,
		});

		const result: CompactionResult = {
			summary: args.summary,
			shortSummary: args.shortSummary,
			firstKeptEntryId: args.firstKeptEntryId,
			tokensBefore: args.tokensBefore,
			details: args.details,
			preserveData: stripSnapcompactState(args.preserveData),
			...(args.providerReplayThroughEntryId
				? { providerReplayThroughEntryId: args.providerReplayThroughEntryId }
				: {}),
		};
		// Post-maintenance progress guard — evaluated BEFORE emitting
		// auto_compaction_end so the TUI rebuild triggered by that event
		// already reflects any rescue rewrite (elide / image-drop) and the
		// dead-end warning stamped on the compaction entry. Snapcompact can
		// project over budget and fall back to a context-full summary; the
		// summarizer keeps `keepRecentTokens` of recent history verbatim and
		// findCutPoint can only cut at turn boundaries (never tool results),
		// so a single oversized recent turn (e.g. a huge tool result) leaves
		// the rewritten context still above threshold. Scheduling the
		// continuation regardless means the next agent_end re-enters
		// checkCompaction over the same oversized tail and re-fires forever.
		// The retry and the threshold auto-continue use different progress
		// tests (a recoverable overflow only has to fit; the auto-continue
		// thrash needs the stricter recovery band), so each branch evaluates
		// its own below.
		let continuationScheduled = false;
		// A non-idle pass that wanted to continue (retry or auto-continue) but freed
		// too little for that path to proceed is a dead-end: warn once so the user
		// understands why maintenance paused instead of silently looping.
		let noProgressDeadEnd = false;
		let retryFits = false;
		let hasHeadroom = false;
		// The committed entry already counts the context it commits; only a rescue tier changes that context.
		let rescueRan = false;

		if (willRetry) {
			if (this.#dropUnactionableTrailingTurn(reason)) this.#host.rebaseAfterCompaction();

			// Retry only needs the rebuilt prompt to fit the window again — measured
			// AFTER the drop above so the just-failed turn (which the retry prompt
			// won't include) is excluded. Reusing the auto-continue recovery band
			// here turned recoverable overflows into manual dead-ends (#3412 review),
			// so use the looser fit budget.
			retryFits = this.#compactionCreatedRetryFit();
			if (!retryFits) {
				rescueRan = true;
				retryFits = await this.#rescueCompactionDeadEnd(autoCompactionSignal, {
					skipElide: args.fallbackFromShake,
					hasProgress: () => this.#compactionCreatedRetryFit(),
				});
			}
			if (!retryFits) {
				noProgressDeadEnd = true;
			}
		} else if (reason !== "idle") {
			// Mirror the shake recovery-band check: only auto-continue when compaction
			// landed residual context under `COMPACTION_RECOVERY_BAND × threshold`.
			// Re-firing on a history that still sits just over the line is the
			// snapcompact thrash, so require genuine headroom, not a bare fit. Even
			// when auto-continue is disabled, a no-headroom threshold pass must still
			// block later automatic continuations (todo reminders/session_stop hooks)
			// from re-entering the same oversized context.
			// Keep the existing post-commit rescue budget: a pending prompt alone must not trigger image removal.
			const pendingTokens = this.#archiveTextPendingTokens(args.pendingContextTokens);
			hasHeadroom = this.#compactionCreatedHeadroom(pendingTokens);
			if (!hasHeadroom && trimOnly?.methodFailed) {
				if (!trimOnly.overtaken()) this.#countFailedPass();
			} else if (!hasHeadroom) {
				rescueRan = true;
				// The first rescue after a commit may trim everything, as without a trim-only order.
				const nextRequestTokens =
					trimOnly?.last &&
					(() => trimOnly.nextRequestTokens - (storedBefore - this.#estimateStoredContextTokens()));
				hasHeadroom = await this.#rescueCompactionDeadEnd(autoCompactionSignal, {
					skipElide: args.fallbackFromShake,
					elideConfig: nextRequestTokens && (() => this.#trimOnlyRescueConfig(nextRequestTokens())),
					pendingTokens,
					hasProgress: () => this.#compactionCreatedHeadroom(pendingTokens),
				});
				if (trimOnly && !autoCompactionSignal.aborted && !trimOnly.overtaken()) {
					const { last } = trimOnly;
					const repeated = last !== undefined && !last.helped;
					this.#noteMaintenancePause(!hasHeadroom || repeated);
					hasHeadroom &&= !repeated || last.paused;
				}
			}
			if (!hasHeadroom && !trimOnly?.overtaken()) {
				noProgressDeadEnd = true;
			}
		}

		if (
			rescueRan &&
			savedCompactionEntry &&
			this.#host.sessionManager.getLatestCompaction()?.id === savedCompactionEntry.id
		) {
			// Count the committed branch itself: projecting a second compaction on top of it would cut off the
			// eval state note appended after the entry when the compaction keeps no tail.
			const postRescueTokensAfter = this.#projectCurrentBranchContextTokens();
			if (savedCompactionEntry.tokensAfter !== postRescueTokensAfter) {
				savedCompactionEntry.tokensAfter = postRescueTokensAfter;
				await this.#host.sessionManager.rewriteEntries();
			}
		}
		// A trim-only pass that was cancelled, or whose first request failed, starts no pause to warn about.
		const deadEndWarning =
			!noProgressDeadEnd || (trimOnly && this.#maintenancePause === trimOnly.last)
				? undefined
				: trimOnly
					? TRIM_ONLY_DEAD_END_WARNING
					: this.#compactionDeadEndWarning("clear large tool output");
		if (deadEndWarning) {
			// Stamp the divider: the compaction bar badges the dead-end and
			// carries the full warning in its ctrl+o detail, so the pause
			// stays explained even after the notice row scrolls away. Stamp
			// the branch's LATEST compaction entry — a frame rescue may have
			// superseded `savedCompactionEntry` with a rebuilt one, and the
			// collapsed transcript badges only the active entry.
			const stampEntry = this.#host.sessionManager.getLatestCompaction() ?? savedCompactionEntry;
			if (stampEntry) {
				stampEntry.warning = deadEndWarning;
				await this.#host.sessionManager.rewriteEntries();
			}
		}

		await emitAuto({ type: "auto_compaction_end", action, result, aborted: false, willRetry }, detachPostCommit);

		if (retryFits) {
			this.#host.scheduleAgentContinue({
				source: "compaction-retry",
				delayMs: 100,
				generation: args.generation,
			});
			continuationScheduled = true;
		} else {
			continuationScheduled = this.#host.scheduleCompactionContinuation({
				generation: args.generation,
				autoContinue: hasHeadroom && args.shouldAutoContinue,
				terminalTextAnswer: args.terminalTextAnswer,
				suppressContinuation: args.suppressContinuation,
			});
		}

		if (deadEndWarning && !trimOnly?.last?.paused) {
			this.#host.emitNotice("warning", deadEndWarning, "compaction");
		}
		return {
			continuationScheduled,
			...(noProgressDeadEnd && !continuationScheduled ? { automaticContinuationBlocked: true } : {}),
			historyRewritten: true,
		};
	}

	/**
	 * Before a retry, drops the trailing assistant turn when it carries no actionable deliverable: an `error` (kept in
	 * history, but it must not re-enter the next prompt) or, for `incomplete`, a `length`-truncated reply that would
	 * only reproduce the same dead-end. Rows kept out of context may trail the turn; they stay. Returns whether it dropped.
	 */
	#dropUnactionableTrailingTurn(reason: "overflow" | "threshold" | "idle" | "incomplete"): boolean {
		const messages = this.#host.agent.state.messages;
		const lastIndex = lastContextIndex(messages);
		const lastMsg = messages[lastIndex];
		if (lastMsg?.role !== "assistant") return false;
		const lastAssistant = lastMsg as AssistantMessage;
		const shouldDrop =
			lastAssistant.stopReason === "error" || (reason === "incomplete" && lastAssistant.stopReason === "length");
		if (shouldDrop) this.#host.agent.replaceMessages(messages.toSpliced(lastIndex, 1));
		return shouldDrop;
	}

	/**
	 * Run a shake-method auto-maintenance pass. Emits the
	 * `auto_compaction_start`/`auto_compaction_end` pair with a shake `action`,
	 * runs {@link shake} inline against the protect-window config, and schedules
	 * continuation exactly like the context-full tail.
	 *
	 * Returns `"fallback"` when the caller should advance to the next configured
	 * method; returns a check result when shake handled the maintenance itself.
	 */
	/** Run `@smol` extract-and-mark compaction using the configured `smol` role model. */
	async #executeSmolscan(
		branchEntries: SessionEntry[],
		activeModel: Model | undefined,
		query: string | undefined,
		signal: AbortSignal,
		limits?: { roomTokens: number; keepEntryId: string | undefined },
	): Promise<CompactionResult | undefined> {
		const available = this.#host.modelRegistry.getAvailable();
		const resolved = resolveRoleModelFull(this.#host.settings, "smol", available, activeModel);
		const smolModel = resolved.model;
		if (!smolModel) {
			throw new MethodUnavailableError("smolscan requires a configured @smol model");
		}
		const sessionId = this.#host.sessionId();
		const apiKey = await this.#host.modelRegistry.getApiKey(smolModel, sessionId);
		if (!apiKey) {
			throw new MethodUnavailableError(`smolscan: no API key available for ${smolModel.provider}/${smolModel.id}`);
		}
		const journal = journalCompletion(this.#host.sessionManager, {
			purpose: "compaction:smolscan",
			usageOnly: true,
		});
		return await runSmolscanCompaction({
			entries: branchEntries,
			tokenizer: this.#tokenizer,
			smolModel,
			apiKey,
			reasoning: toReasoningEffort(concreteThinkingLevel(resolved.thinkingLevel)),
			keepBoundaryId: this.#readBoundaryId(branchEntries),
			query,
			targetTokens: this.#compactionSettings.spotlightTargetTokens ?? DEFAULT_SPOTLIGHT_COMPACT_TARGET_TOKENS,
			...limits,
			saveArtifact: text => this.#host.sessionManager.saveArtifact(text),
			signal,
			onAttempt: message => journal?.(message),
		});
	}

	async #runAutoSmolscan(
		reason: "overflow" | "threshold" | "idle" | "incomplete",
		willRetry: boolean,
		generation: number,
		autoContinue: boolean,
		terminalTextAnswer: boolean,
		suppressContinuation = false,
		detachPostCommit = false,
		followupQuery?: string,
		pendingContextTokens?: number,
		idleTrigger?: IdleCompactionTrigger,
		fallbackFromMethod?: CompactionMethod,
		trimOnly?: TrimOnlyPass,
	): Promise<CompactionCheckResult | "fallback" | "unavailable" | "failed"> {
		const action = "smolscan";
		const emitAuto = this.#autoCompactionEmitter(action, idleTrigger);
		this.#autoCompactionAbortController?.abort();
		const controller = new AbortController();
		this.#autoCompactionAbortController = controller;
		const signal = controller.signal;
		try {
			await emitAuto({ type: "auto_compaction_start", reason, action }, false);
			const branchEntries = this.#host.sessionManager.getModelBranch();
			let limits: { roomTokens: number; keepEntryId: string | undefined } | undefined;
			if (trimOnly) {
				const contextWindow = this.#model?.contextWindow ?? 0;
				const threshold = resolveThresholdTokens(contextWindow, this.#compactionSettings);
				const nonMessageTokens = computeNonMessageTokens(
					this.#host.nonMessageTokenSource(),
					this.#tokenizer,
					this.#host.settings.revision,
				);
				// A pass that follows a rescue leaves unread results, unless the request would not fit with them.
				const keepsUnread = trimOnly.last && trimOnly.nextRequestTokens - this.#trimmableTokens() < contextWindow;
				limits = {
					// A summary sized past the recovery band would have the rescue drop images to make up for it.
					roomTokens: Math.floor(COMPACTION_RECOVERY_BAND * threshold) - nonMessageTokens - trimOnly.pendingTokens,
					keepEntryId: keepsUnread ? branchEntries[this.#firstUnreadResult(branchEntries)]?.id : undefined,
				};
			}
			const result = await this.#executeSmolscan(branchEntries, this.#model, followupQuery, signal, limits);
			if (signal.aborted) {
				await emitAuto(
					{ type: "auto_compaction_end", action, result: undefined, aborted: true, willRetry: false },
					detachPostCommit,
				);
				return COMPACTION_CHECK_NONE;
			}
			if (!result) {
				await emitAuto(
					{
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: false,
						willRetry: false,
						skipped: true,
						errorMessage: "Auto-smolscan found fewer than 2 turns to compact; trying the next method.",
					},
					detachPostCommit,
				);
				return "fallback";
			}
			return await this.#commitAutoCompactionResult({
				summary: result.summary,
				shortSummary: result.shortSummary,
				firstKeptEntryId: result.firstKeptEntryId,
				tokensBefore: result.tokensBefore,
				details: result.details,
				preserveData: undefined,
				fromExtension: false,
				codexCompaction: undefined,
				method: "smolscan",
				action: "smolscan",
				reason,
				willRetry,
				generation,
				shouldAutoContinue: autoContinue,
				terminalTextAnswer,
				suppressContinuation,
				fallbackFromShake: false,
				idleTrigger,
				fallbackFromMethod,
				detachPostCommit,
				autoCompactionSignal: signal,
				onCommitted: () => {},
				pendingContextTokens,
				trimOnly,
			});
		} catch (error) {
			if (signal.aborted || error instanceof CompactionCancelledError) {
				await emitAuto(
					{ type: "auto_compaction_end", action, result: undefined, aborted: true, willRetry: false },
					detachPostCommit,
				);
				return COMPACTION_CHECK_NONE;
			}
			await emitAuto(
				{
					type: "auto_compaction_end",
					action,
					result: undefined,
					aborted: false,
					willRetry: false,
					skipped: true,
					errorMessage: `Auto-smolscan failed (${toError(error).message}); trying the next method.`,
				},
				detachPostCommit,
			);
			return error instanceof MethodUnavailableError ? "unavailable" : "failed";
		} finally {
			if (this.#autoCompactionAbortController === controller) {
				this.#autoCompactionAbortController = undefined;
			}
		}
	}

	async #runAutoShake(
		action: "shake" | "spotlight",
		reason: "overflow" | "threshold" | "idle" | "incomplete",
		willRetry: boolean,
		generation: number,
		autoContinue: boolean,
		terminalTextAnswer: boolean,
		triggerContextTokens?: number,
		suppressContinuation = false,
		detachPostCommit = false,
		followupQuery?: string,
		idleTrigger?: IdleCompactionTrigger,
		fallbackFromMethod?: CompactionMethod,
		trimOnly?: TrimOnlyPass,
	): Promise<CompactionCheckResult | { tokensFreed: number; failed?: boolean } | "failed"> {
		this.#autoCompactionAbortController?.abort();
		const controller = new AbortController();
		this.#autoCompactionAbortController = controller;
		const signal = controller.signal;
		const emitAuto = this.#autoCompactionEmitter(action, idleTrigger);
		try {
			await emitAuto({ type: "auto_compaction_start", reason, action }, false);
			const targetTokens = this.#compactionSettings.spotlightTargetTokens ?? DEFAULT_SPOTLIGHT_COMPACT_TARGET_TOKENS;
			const tokensBefore =
				typeof triggerContextTokens === "number" && Number.isFinite(triggerContextTokens)
					? Math.max(0, Math.round(triggerContextTokens))
					: Math.max(0, Math.round(this.#projectCurrentBranchContextTokens()));
			const shakeConfig = trimOnly
				? this.#trimOnlyShakeConfig(action, trimOnly, tokensBefore)
				: action === "spotlight" || reason === "idle"
					? { ...AGGRESSIVE_SHAKE_CONFIG, targetTokens }
					: DEFAULT_SHAKE_CONFIG;
			const result = await this.#host.shake("elide", {
				config: shakeConfig,
				signal,
				...(reason === "idle" && {
					idleMarker: {
						method: action,
						trigger: idleTrigger ?? "cold-resume",
						tokensBefore,
						...(fallbackFromMethod && fallbackFromMethod !== action ? { fallbackFrom: fallbackFromMethod } : {}),
					},
				}),
				useSpotlight: action === "spotlight",
				requireSpotlight: action === "spotlight",
				query: action === "spotlight" ? followupQuery : undefined,
			});
			const reclaimed = countShakenItems(result) > 0;
			if (signal.aborted) {
				await emitAuto(
					{
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: true,
						willRetry: false,
					},
					detachPostCommit,
				);
				return COMPACTION_CHECK_NONE;
			}
			// Detect the dead-loop reported in issues #2119/#2275: the threshold check
			// fires, shake runs, but residual context is still above the configured
			// threshold. The next agent_end would re-trigger shake, which has nothing
			// new to drop on the second pass, so the loop spins until the user kills it.
			// Same hazard for "incomplete" (the retry would re-hit the length cap) and
			// for the existing "overflow + nothing reclaimed" case. In every recovery
			// reason we advance to the next preferred method so the situation actually
			// resolves; "idle" is exempt because its 60s+ timer re-checks usage before
			// re-firing and cannot dead-loop on its own.
			//
			// #2275: the post-shake check MUST stay provider-anchored when caller
			// usage and local estimates diverge. The local estimator undercounts
			// thinking-signature payloads, so thinking-heavy sessions can read well
			// below the provider usage that fired the threshold. Prefer the caller's
			// context figure when supplied, then subtract shake's own savings and add
			// hysteresis (80% recovery band) so we don't oscillate at the boundary.
			// Threshold callers pass the provider-billed trigger after accounting for
			// any supersede/drop-useless pruning that already rewrote the next prompt;
			// without that pre-shake savings, shake can advance to the next preference
			// even though the post-prune history is already inside the recovery band.
			const contextWindow = this.#model?.contextWindow ?? 0;
			const compactionSettings = this.#compactionSettings;
			let stillOverThreshold = false;
			if (contextWindow > 0) {
				if (typeof triggerContextTokens === "number" && Number.isFinite(triggerContextTokens)) {
					const correctedTokens = Math.max(0, triggerContextTokens - result.tokensFreed);
					const thresholdTokens = resolveThresholdTokens(contextWindow, compactionSettings);
					const recoveryBand = Math.floor(thresholdTokens * COMPACTION_RECOVERY_BAND);
					stillOverThreshold = correctedTokens > recoveryBand;
				} else {
					const postShakeTokens = this.#host.getContextUsage({ contextWindow })?.tokens ?? 0;
					stillOverThreshold = shouldCompact(postShakeTokens, contextWindow, compactionSettings);
				}
			}
			const spotlightFailed = action === "spotlight" && result.usedSpotlight === false;
			const spotlightUnavailable = spotlightFailed && !this.#isSpotlightAvailable();
			const shouldFallBack =
				spotlightFailed ||
				(reason === "idle" && !reclaimed) ||
				(reason !== "idle" && ((reason === "overflow" && !reclaimed) || stillOverThreshold));
			if (shouldFallBack) {
				const label = action === "spotlight" ? "Auto-spotlight" : "Auto-shake";
				// Auth/privilege skips (missing Stencil login, 403 waitlisted/forbidden, offline policy)
				// advance quietly to the next method without warning spam, matching how `find` skips Spotlight.
				const errorMessage = spotlightUnavailable
					? undefined
					: spotlightFailed
						? `${label} unavailable (${result.spotlightFallbackCause ?? "error"}); trying the next preferred compaction method.`
						: reclaimed
							? `${label} reclaimed ~${result.tokensFreed} tokens but context is still above the threshold; trying the next preferred compaction method.`
							: `${label} found nothing eligible to drop; trying the next preferred compaction method.`;
				await emitAuto(
					{
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: false,
						willRetry: false,
						skipped: !reclaimed,
						...(errorMessage ? { errorMessage } : {}),
					},
					detachPostCommit,
				);
				// Without a cause the ranking had nothing to rank, which a later pass would find again.
				return { tokensFreed: result.tokensFreed, failed: result.spotlightFallbackCause !== undefined };
			}
			// Context is back in the band, or an overflow was trimmed: a pause measured before that no longer applies.
			this.resetMaintenancePause();
			await emitAuto(
				{
					type: "auto_compaction_end",
					action,
					result: undefined,
					aborted: false,
					willRetry,
					skipped: !reclaimed,
				},
				detachPostCommit,
			);

			let continuationScheduled = false;
			if (willRetry) {
				// The shake rebuild replays every entry, so a trailing error/length
				// assistant from the failed turn re-enters agent state — drop it before
				// retrying, same as the context-full tail.
				this.#dropUnactionableTrailingTurn(reason);
				this.#host.scheduleAgentContinue({
					source: "shake-retry",
					delayMs: 100,
					generation,
				});
				continuationScheduled = true;
			} else {
				continuationScheduled = this.#host.scheduleCompactionContinuation({
					generation,
					autoContinue: reason !== "idle" && autoContinue,
					terminalTextAnswer,
					suppressContinuation,
				});
			}
			if (!reclaimed) {
				return willRetry && continuationScheduled
					? { ...COMPACTION_CHECK_CONTINUATION, historyRewritten: true }
					: continuationScheduled
						? COMPACTION_CHECK_CONTINUATION
						: COMPACTION_CHECK_NONE;
			}
			return {
				...(continuationScheduled ? COMPACTION_CHECK_CONTINUATION : COMPACTION_CHECK_NONE),
				historyRewritten: true,
			};
		} catch (error) {
			if (signal.aborted) {
				await emitAuto(
					{
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: true,
						willRetry: false,
					},
					detachPostCommit,
				);
				return COMPACTION_CHECK_NONE;
			}
			const message = error instanceof Error ? error.message : "shake failed";
			await emitAuto(
				{
					type: "auto_compaction_end",
					action,
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage: message,
					skipped: false,
				},
				detachPostCommit,
			);
			// A cancelled step ends the pass, except that an overflow still needs recovery.
			return reason !== "overflow" && error instanceof CompactionCancelledError ? COMPACTION_CHECK_NONE : "failed";
		} finally {
			if (this.#autoCompactionAbortController === controller) {
				this.#autoCompactionAbortController = undefined;
			}
		}
	}

	/**
	 * Toggle auto-compaction. When `persist` is false (the default) the change is
	 * applied as a session-scoped runtime override — like `setThinkingLevel` — so
	 * transient callers (e.g. the `set_auto_compaction` RPC command) configure
	 * only their own session instead of mutating the machine-global `config.yml`.
	 * The settings panel passes `persist: true` to save the preference durably.
	 */
	setAutoCompactionEnabled(enabled: boolean, persist = false): void {
		if (persist) {
			cfgCompactionEnabled.set(this.#host.settings, enabled);
			cfgCompactionEnabled.clearOverride(this.#host.settings);
		} else {
			cfgCompactionEnabled.override(this.#host.settings, enabled);
		}
		if (enabled && resolveCompactionMethodOrder(cfgCompactionMethodOrder.get(this.#host.settings)).length === 0) {
			if (persist) {
				cfgCompactionMethodOrder.set(this.#host.settings, [...DEFAULT_COMPACTION_METHOD_ORDER]);
			} else {
				cfgCompactionMethodOrder.override(this.#host.settings, [...DEFAULT_COMPACTION_METHOD_ORDER]);
			}
		}
	}

	/** Whether automatic maintenance has an enabled method to run. */
	get autoCompactionEnabled(): boolean {
		return (
			cfgCompactionEnabled.get(this.#host.settings) &&
			resolveCompactionMethodOrder(cfgCompactionMethodOrder.get(this.#host.settings)).length > 0
		);
	}
}
