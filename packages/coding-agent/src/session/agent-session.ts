/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { isPromise } from "node:util/types";

import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	AgentBusyError,
	type AgentEvent,
	type AgentContinueOptions,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCall,
	type AgentToolContext,
	type AgentToolResult,
	type AgentTurnEndContext,
	ASIDE_MESSAGE_DISCARD,
	type AsideMessage,
	type AsideThunk,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	type QueuedMessagePreparation,
	type QueuedMessageQueue,
	resolveTelemetry,
	type StreamFn,
	TERMINAL_TOOL_RESULT_ABORT_REASON,
	type ThinkingLevel,
	type ToolCallContext,
	type ToolChoiceDirective,
	type WireTools,
	systemPromptHash,
	wireModelKey,
	wireToolsHash,
} from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	CompactionCancelledError,
	type CompactionResult,
	calculatePromptTokens,
	collectEntriesForBranchSummary,
	generateBranchSummary,
	getMessageFromEntry,
	markSessionEntry,
	messageEstimateVersion,
	sessionEntryIdOf,
} from "@oh-my-pi/pi-agent-core/compaction";
import type {
	AnthropicFallbackCreditHandle,
	AssistantMessage,
	AudioContent,
	CodexCompactionContext,
	Context,
	ImageContent,
	Judge,
	Message,
	MessageAttribution,
	Model,
	OAuthAccountIdentity,
	ProviderLatch,
	ProviderResponseMetadata,
	ProviderSessionState,
	ResetCreditAccountStatus,
	ResetCreditRedeemOutcome,
	ResetCreditTarget,
	ServiceTier,
	ServiceTierByFamily,
	ServiceTierFamily,
	SimpleStreamOptions,
	TextContent,
	UserContentBlock,
	ToolCall,
	ToolChoice,
	ToolResultMessage,
	UsageReport,
} from "@oh-my-pi/pi-ai";
import {
	type Effort,
	SERVICE_TIER_UNAVAILABLE_FEATURE,
	serviceTierFamily,
	streamSimple,
	validateToolCall,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getOAuthCredentialProvider } from "@oh-my-pi/pi-ai/oauth";
import { clearAnthropicFastModeFallback } from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { noteClaudeCacheActivity } from "@oh-my-pi/pi-ai/providers/anthropic-cache-keepalive";
import { prewarmModelConnection } from "@oh-my-pi/pi-ai/providers/connection-prewarm";
import { resetOpenAICodexHistoryAfterCompaction } from "@oh-my-pi/pi-ai/providers/openai-codex-state";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import {
	type CursorExecResolvedCarrier,
	isSideRequestStart,
	kCursorExecResolved,
	markPerCallContextMessage,
	markSideRequestStart,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { createDispatchRefusalRecord } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { requiresNativeTools, requiresToolFreeHistoryForToolOptOut } from "@oh-my-pi/pi-catalog/compat/tools";
import { modelsAreEqual, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type { CatalogPolicyInputs } from "@oh-my-pi/pi-catalog/types";
import { EditStore, type PowerAssertionOptions } from "@oh-my-pi/pi-natives";
import {
	$env,
	escapeXmlText,
	formatDuration,
	getAgentDbPath,
	isBunTestRuntime,
	isInteractiveHost,
	isRecord,
	Laps,
	logger,
	normalizePathForComparison,
	postmortem,
	prompt,
	Snowflake,
	stringProperty,
	toError,
	untilAborted,
	VERSION,
	withTimeout,
	spillUrl,
	withFileLock,
} from "@oh-my-pi/pi-utils";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";
import { flattenRichText, type RichText, type RichTextPart } from "@oh-my-pi/pi-wire";
import { frameDataBytesBudget, readerIncludesThinking } from "@oh-my-pi/snapcompact";
import type { AdvisorConfig } from "../advisor/advisor-config-types";
import {
	expandUnwrappedPastes,
	type MentionChipHost,
	obfuscateRichText,
	parseTypedRichText,
	maskAtoms,
	unmaskAtoms,
	richTextToLlmText,
	richTextToPlainCopy,
	SessionAtomRefs,
} from "../atoms";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import { ASYNC_NOTIFY_MESSAGE_TYPE } from "./transcript/messages";
import {
	asyncJobState,
	isSettledJobFrame,
	JOB_RESULT_CUSTOM_TYPE,
	type JobResultData,
} from "./transcript/tool-execution";
import { formatUsageResetWindow } from "./usage-display";
import { loadAdvisorTranscriptCosts } from "../advisor/transcript-costs";
import {
	CLOSED_ASYNC_DELIVERY,
	ASYNC_JOB_MANAGER_SHUTDOWN_REASON,
	type AsyncJob,
	AsyncJobManager,
	type AsyncJobManagerApi,
	type JobNotify,
	type NotifyBatch,
} from "../async";
import { planParallel } from "../auto-parallel/planner";
import { classifyAutoPrewalk } from "../auto-prewalk/classifier";
import { reset as resetCapabilities } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { SessionAccountPoolScope } from "../config/account-pools";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	type ResolvedModelRoleValue,
	resolveCliModel,
	resolveSessionModelSelector,
	sessionModelDiscoveryProviders,
	withUpstreamPinOf,
} from "../config/model-resolver";
import { expandPromptTemplate, type PromptTemplate } from "../config/prompt-templates";
import {
	type FastServiceTier,
	isServiceTierForFamily,
	type ModelSpeed,
	serviceTierSettingToTier,
} from "../config/service-tier";
import { combine, type SettingsScope } from "../config/registry";
import { type Settings, withActiveSettings } from "../config/settings";
import { RawSseDebugBuffer } from "../debug/raw-sse-buffer";
import { RequestMonitor } from "./request-trace";
import { releaseCompletionHandles } from "../eval/completion-bridge";
import { releaseJudgmentBatches } from "../eval/judgment-batch-bridge";
import { type MentionablePrelude, mentionedPrelude, switchPrelude } from "../eval/mentionable-preludes";
import type { EvalPreludeDefinition } from "../eval/preludes";
import { livePythonKernelsOwnedBy, type PythonResult } from "../eval/py/executor";
import { PythonMemoryGuard } from "../eval/py/memory-guard";
import { EVAL_STATE_CONTEXT_TYPE, formatEvalStateContext, isEvalStateContext } from "../eval/state";
import { WorkPoolRegistry } from "../task/workpool";
import { type BashResult, drainAbortedShells, releaseShellSessions } from "../exec/bash-executor";
import type { TtsrManager } from "../export/ttsr";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { MCPLoadResult } from "../mcp";
import type {
	ExtensionCommandContext,
	ExtensionRunner,
	ExtensionUIContext,
	PreparedExtension,
	SessionBeforeBranchResult,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionStopEventResult,
	TodoBackendChange,
	ToolInfo,
	TreePreparation,
} from "../extensibility/extensions";
import { emitSessionShutdownEvent, TOP_LEVEL_AGENT, UNAVAILABLE_ANNOTATIONS } from "../extensibility/extensions";
import { runExtensionCompact } from "../extensibility/extensions/compact-handler";
import { extensionEventFromSessionEvent } from "../extensibility/extensions/lifecycle-mirror";
import { ManagedTimers } from "../extensibility/extensions/managed-timers";
import { createExtensionModelQuery } from "../extensibility/extensions/model-api";
import { createNoOpUIContext } from "../extensibility/extensions/noop-ui-context";
import type { CompactOptions, ContextUsage } from "../extensibility/extensions/types";
import type { CustomCommandContext } from "../extensibility/custom-commands/types";
import { renderSkillDescriptions } from "../extensibility/skill-descriptions";
import type { MCPEvalNamespaceCatalog } from "../mcp/eval-namespaces";
import {
	type BuiltSkillPromptMessage,
	isSkillListed,
	loadSkillPrompt,
	parseSkillInvocation,
	readonlySkillCopy,
	renderSkillPromptMessage,
	splitSkillDraft,
	type Skill,
	type SkillPromptInput,
	type SkillRediscoveryHost,
	type SkillWarning,
} from "../extensibility/skills";
import { expandSlashCommand, type FileSlashCommand, loadSlashCommands } from "../extensibility/slash-commands";
import { normalizeToolEventInput, resolveToolEventInput } from "../extensibility/tool-event-input";
import { GoalRuntime } from "../goals/runtime";
import type { GoalModeState, GoalTokenUsage } from "../goals/state";
import type { HindsightSessionState } from "../hindsight/state";
import {
	InternalUrlRouter,
	type LocalProtocolOptions,
	resolveLocalRoot,
	sessionLocalProtocolOptions,
} from "../internal-urls";
import { type ChainJudge, hasNativeJudge, journalJudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import type { IrcMessage } from "../irc/irc-types";
import { agentMesh } from "../irc/mesh";
import type { JobWidgetEntry } from "../tools/details/job-widget";
import type { DaemonCompletionEvent } from "../daemon/protocol";
import { isPublishedMemoryCurrent, refuseMemoryRequest, withdrawPublishedMemory } from "../memory-backend/publication";
import { MEMORY_RECALL_CHANGES_MESSAGE_TYPE } from "../memory-backend/recall-entry";
import { shutdownMnemopiEmbedClient } from "../mnemopi/embed-client";
import { getMnemopiSessionState, type MnemopiSessionState, setMnemopiSessionState } from "../mnemopi/state";
import { MAGIC_KEYWORDS, type MagicKeywordContext, type MagicKeywordId } from "../modes/magic-keywords";
import { containsMagicKeyword } from "./magic-keywords";
import { parseTurnBudget } from "../modes/turn-budget";
import { computeNonMessageTokens, type SystemPromptSources } from "./context-usage";
import { type PlanApprovalDetails, resolveApprovedPlan } from "../plan-mode/approved-plan";
import { listPlanFiles, readPlanFile, resolvePlanFilePath } from "../plan-mode/plan-files";
import { loadOverallPlanReference } from "../plan-mode/plan-handoff";
import type { PlanModeState } from "../plan-mode/state";
import goalModeContextPrompt from "../prompts/goals/goal-mode-context.md" with { type: "text" };
import goalTodoContextPrompt from "../prompts/goals/goal-todo-context.md" with { type: "text" };
import anthropicUsageWrapUpPrompt from "../prompts/system/anthropic-usage-wrap-up.md" with { type: "text" };
import imageDescriptionNoticePrompt from "../prompts/system/image-description-notice.md" with { type: "text" };
import type { ImageDescriptions } from "../utils/image-vision-fallback";
import autoContinuePrompt from "../prompts/system/auto-continue.md" with { type: "text" };
import checkpointActiveNoticeTemplate from "../prompts/system/checkpoint-active-notice.md" with { type: "text" };
import interruptedThinkingTemplate from "../prompts/system/interrupted-thinking.md" with { type: "text" };
import restoredSubagentsTemplate from "../prompts/system/restored-subagents.md" with { type: "text" };
import manualContinuePrompt from "../prompts/system/manual-continue.md" with { type: "text" };
import planModeActivePrompt from "../prompts/system/plan-mode-active.md" with { type: "text" };
import planModeReferencePrompt from "../prompts/system/plan-mode-reference.md" with { type: "text" };
import planModeToolDecisionReminderPrompt from "../prompts/system/plan-mode-tool-decision-reminder.md" with { type: "text" };
import rewindReportTemplate from "../prompts/system/rewind-report.md" with { type: "text" };
import sessionStopBlockedPrompt from "../prompts/system/session-stop-blocked.md" with { type: "text" };
import sideChannelNoToolsReminder from "../prompts/system/side-channel-no-tools.md" with { type: "text" };
import sideChannelReadToolsReminder from "../prompts/system/side-channel-read-tools.md" with { type: "text" };
import titleCardPrompt from "../prompts/system/title-card.md" with { type: "text" };
import titleForkPrompt from "../prompts/system/title-fork.md" with { type: "text" };
import skillfulNoticePrompt from "../prompts/system/skillful-notice.md" with { type: "text" };
import vibeModeActivePrompt from "../prompts/system/vibe-mode-active.md" with { type: "text" };
import { obfuscateProviderContext, obfuscateToolArguments } from "../secrets/message-transform";
import { obfuscateProviderError, obfuscateProviderStream, obfuscateRawSseEvent } from "../secrets/provider-stream";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { stripPendingSecretPlaceholderSuffix } from "../secrets/placeholder";
import { SessionSecrets } from "../secrets/session-secrets";
import { hasLiveOwnedService } from "../launch/services";
import { USER_AWAIT_ID } from "../registry/agent-awaits";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	agentTranscriptStorage,
} from "../registry/agent-registry";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import { releaseSharpshooterSession } from "../sharpshooter/backend";
import { flushSharpshooterExtraction } from "../sharpshooter/extract";
import { toolReadsSkillUris } from "../system-prompt";
import { AUTO_THINKING, parseConfiguredThinkingLevel, shouldDisableReasoning } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { isAttachmentOnlyTitleInput, isLowSignalTitleInput } from "../tiny/text";
import type { ImageAttachmentEntry, ToolSession } from "../tools";
import { resolveApproval } from "../tools/approval";
import { type AskToolDetails } from "../tools/details/ask";
import { recoverAskHtml } from "../tools/ask";
import {
	armIdleCloseForOwner,
	cancelIdleCloseForOwner,
	demotePersistTabsForOwner,
	freezeTabsForOwner,
	releaseIdleTabsForOwner,
	releaseTabsForOwner,
} from "../tools/browser/tab-supervisor";
import type { CheckpointState, CompletedRewindState } from "../tools/checkpoint";
import {
	beginComputerTurnForOwner,
	endComputerTurnForOwner,
	releaseComputerSessionsForOwner,
	resumeComputerTurnForOwner,
	resumeComputerUseForOwner,
	revokeComputerControlForOwner,
} from "../tools/computer/owner-state";
import { isAutoQaEnabled } from "../tools/report-tool-issue";
import {
	buildResolveReminderMessage,
	buildResolveUnsatisfiedNotice,
	isPreviewResolutionToolCall,
	isProposeToolCall,
	type PlanProposalHandler,
	proposeDispatchDetails,
} from "../tools/resolve";
import { toolCommandDispatches } from "../tools/tool-commands";
import { PROPOSE_COMMAND_NAME, REJECT_COMMAND_NAME } from "../tools/details/resolve";
import { supportsExternalThinking } from "../tools/think";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "../tools/todo";
import type { TodoApplyOutcome, TodoPhase } from "../tools/details/todo";
import { ToolError } from "../tools/tool-errors";
import { currentThreadId, isMainThread } from "../thread/identity";
import { isRegisteredLocalSession, registerLocalSession } from "../thread/session-directory";
import { prewarmSubagentWorker } from "../thread/subagent-worker";
import { SubagentSpawnSignal } from "../thread/subagent-spawn-signal";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import { endsRunOnYield, yieldItem } from "../task/yield-sections";
import type { AgentDefinition } from "../task/types";
import type { AgentOutputManager } from "../task/output-manager";
import { spawnRootSessionId } from "../task/root-session";
import type { ModelMention } from "./model-mention-syntax";
import { ModelMentionRegistry, type ResolvedModelMention, referencedModelAgents } from "./model-mentions";
import { parseCommandArgs } from "../utils/command-args";
import type { EditModeSetting } from "../edit/settings";
import { getEditStore } from "../edit/store";
import { resolveFileDisplayMode } from "../utils/file-display-mode";
import { extractFileMentions, generateFileMentionMessages } from "../utils/file-mentions";
import { normalizeModelContextImages } from "../utils/image-loading";
import { TokenRateMeter } from "../utils/token-rate";
import { resumeCommand } from "../utils/resume-command";
import {
	formatCardTitle,
	keepTitleCard,
	parseCardReply,
	parseCardTitleReply,
	splitCardTitle,
} from "../utils/title-card";
import { generateSessionTitle, nerdGlyphsActive } from "../utils/title-generator";
import { buildNamedToolChoice, isToolChoiceActive } from "../utils/tool-choice";
import type { PreciseModeState } from "../precise/state";
import type { VibeModeState } from "../vibe/state";
import type { AgentSessionEvent, AgentSessionEventListener, WakeSources } from "./agent-session-events";
import {
	type AgentModelChange,
	type AgentModelSelectionState,
	type AgentViewSession,
	type ToolExecutionUpdateEvent,
} from "./agent-session-handle";
import {
	asyncJobSnapshot,
	asyncJobTree,
	cancelOwnedAsyncJob,
	inspectAsyncJob,
	requestJobTreeCaptions,
	runningJobWidgets,
} from "./async-job-views";
import type {
	AgentSessionConfig,
	AgentSessionDisposeOptions,
	AsyncJobInspection,
	AsyncJobSnapshot,
	AsyncJobTree,
	CommandMetadataChangedListener,
	ContextUsageBreakdown,
	DequeuedMessage,
	DroppedPrompt,
	EphemeralTurnOptions,
	EphemeralTurnResult,
	FollowUpOptions,
	FreshSessionResult,
	HandedOffJob,
	InputOrigin,
	ModelCycleResult,
	Prewalk,
	PromptFollowUp,
	PromptOptions,
	QueueSnapshot,
	ResetSessionContextResult,
	ResolvedRoleModel,
	RestoredQueuedMessage,
	RoleModelCycle,
	RoleModelCycleResult,
	SendUserMessageOptions,
	SessionOAuthAccountList,
	SessionStats,
	SteerOptions,
	UsageFallbackConfirmer,
} from "./agent-session-types";
import { SHUTDOWN_CONSOLIDATE_BUDGET_MS } from "./agent-session-types";
import { writeArtifact } from "./artifacts";
import { type PowerAssertionHandle, startPowerAssertion } from "./power-assertion-backend";
import { renderAttachmentSourceNotice, renderAudioAttachmentSourceNotice } from "./attachment-source-notice";
import { imageAttachmentSource, tagImageAttachmentSource } from "../utils/image-source";
import { persistSessionMediaFile, resolveSessionMediaPath } from "../utils/media-file";
import { inlineDataUrlLength } from "../utils/audio";
import { formatArtifactErrorNotice, type OutputMeta, stripOutputNotice } from "../tools/output-meta-format";
import { truncateMiddle } from "../tools/streaming-output";
import {
	ASYNC_INLINE_RESULT_MAX_CHARS,
	ASYNC_PREVIEW_MAX_CHARS,
	ASYNC_PREVIEW_TAIL_CHARS,
	ASYNC_RESULT_MESSAGE_TYPE,
	type AsyncResultEntry,
	buildAsyncResultBatchMessage,
	buildTanResultMessages,
} from "./async-job-delivery";
import { type AsyncNotifyEntry, type AsyncNotifySource, buildAsyncNotifyBatchMessage } from "./async-notify";
import { type BashExecuteOptions, BashRunner, type BashRunnerHost, type BashSessionTransition } from "./bash-runner";
import {
	checkpointStartedAtFromEntry,
	completedRewindFromEntry,
	isSuccessfulCheckpointEntry,
	semanticToolResult,
} from "./checkpoint-entries";
import { createAcpToolApprovals } from "./acp-tool-approvals";
import type { ClientBridge } from "./client-bridge";
import {
	type ClaudeResetAction,
	type ClaudeResetPlan,
	claudeResetStatusesFromReports,
	planClaudeResetRedemptions,
} from "./claude-auto-reset";
import {
	type CodexAutoRedeemCoordinator,
	type CodexResetAction,
	type CodexResetPlan,
	type CodexResetTrigger,
	type ResetRecoveryResult,
	ATTEMPT_COOLDOWN_MS,
	resetAccountLockKey,
	defaultCodexAutoRedeemCoordinator,
	isTerminalRedeemOutcome,
	overlayLiveResetCredits,
	planCodexResetRedemptions,
	REDEEM_RETRY_DEFER_MS,
	resetPlanSettings,
	resetWindowMode,
	resetWindowsEnabled,
	SWEEP_MIN_INTERVAL_MS,
} from "./codex-auto-reset";
import { computeSessionContextBreakdownWithSavings } from "./context-usage-runtime";
import { COST_GATE_NOTICE_SOURCE, CostCapError, type CostCapRefusal, CostGate, type CostGateApi } from "./cost-gate";
import { recordCredentialPin, seedCredentialPins } from "./credential-pin";
import { isDateCwdReminderControl } from "./date-cwd-reminder";
import { EvalRunner, type EvalRunnerHost, type PythonExecuteOptions } from "./eval-runner";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	INTERRUPTED_TURN_ERROR,
	type ContinuingSubagents,
	continuingFromLastBatch,
	lastBatchStarted,
	recordSessionActivation,
	restoreTerminatedBashJobs,
	SESSION_EXIT_CUSTOM_TYPE,
	type SessionExitData,
	summarizeToolArguments,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	type ToolExecutionStartData,
} from "./exit-diagnostics";
import { IdleMaintenance, type IdleMaintenanceOptions } from "./idle-maintenance";
import { type ProjectPathMove, remapMovePath } from "./move-control";
import { ProjectMoveWriter } from "./project-move-writer";
import { heldShellProcesses } from "../exec/bash-executor";
import { listLeftoverProcesses } from "../exec/session-processes";
import { hasVmContextOwnedBy } from "../eval/js/context-manager";
import { IrcBridge, type IrcBridgeHost } from "./irc-bridge";
import {
	buildLaunchCompletionBatchMessage,
	isLaunchCompletionOwner,
	LAUNCH_COMPLETION_MESSAGE_TYPE,
	type LaunchCompletionEntry,
} from "./launch-completion";
import {
	assistantTurnDelivered,
	type BashExecutionMessage,
	buildReplanTitleContext,
	buildTitleDriftTurns,
	projectSkillPromptText,
	readSkillPromptDetails,
	CHECKPOINT_ACTIVE_REMINDER_TYPE,
	type CustomMessage,
	type CustomMessagePayload,
	convertToLlm,
	dedupeEphemeralReply,
	demoteInterruptedThinking,
	didSessionMessagesChange,
	type FileMentionMessage,
	type HookMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	type InterruptedThinkingDetails,
	BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
	TAN_RESULT_MESSAGE_TYPE,
	RESTORED_SUBAGENTS_MESSAGE_TYPE,
	isEmptyErrorTurn,
	isInterruptReason,
	titleContextWordCount,
	isUserAuthoredMessage,
	isUserInterruptAbort,
	isUserInvokedSkillPrompt,
	logTurnError,
	markDuringLiveCall,
	normalizeCustomMessagePayload,
	operatorTitleText,
	type PythonExecutionMessage,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	REWIND_REPORT_MESSAGE_TYPE,
	SILENT_ABORT_MARKER,
	SKILL_PROMPT_MESSAGE_TYPE,
	sanitizeAssistantForReparentedHistory,
	USER_INTERRUPT_LABEL,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "./messages";
import { ModelControls, type ModelControlsHost } from "./model-controls";
import {
	isPrewalkPlanNudge,
	PrewalkCoordinator,
	type PrewalkCoordinatorHost,
	type PrewalkRestartResult,
} from "./prewalk";
import {
	formatRefusalReport,
	PROVIDER_REFUSAL_CUSTOM_TYPE,
	providerRefusalData,
	refusalReportFileName,
} from "./provider-refusal";
import {
	isAdvisorCard,
	isDisplayableQueuedMessage,
	isHiddenUserCompanion,
	isUserAuthoredQueuedMessage,
	isUserQueuedMessage,
	queueChipRichText,
	queueChipText,
	queuedSubmissionQuery,
	readMessageRichText,
	toRestoredQueuedMessage,
} from "./queued-messages";
import { checkCodexBalance, logResetSpend, readResetMarker, resetLockPath, withResetFence } from "./reset-fence";
import type { ServingModel } from "./retry-fallback-chains";
import {
	type AdvisorCatchupOptions,
	type AdvisorStats,
	type AdvisorStatusOverviewEntry,
	type AdvisorToolFactory,
	SessionAdvisors,
	type SessionAdvisorsHost,
} from "./session-advisors";
import type { SessionContext, TranscriptSessionContextOptions } from "./session-context";
import { buildSessionContext, getRestorableSessionModels, isTranscriptEntry } from "./session-context";
import { SHAKE_DELTA_TYPE } from "./shake-delta";
import {
	type CacheBridgeEstimate,
	type CacheBridgeOutcome,
	type CacheRefreshOutcome,
	type CacheWarmer,
	type CacheWarmingMode,
	type CacheWarmingStatus,
	observedPromptCacheTier,
	type PromptCacheChange,
	type PromptCacheEntry,
	promptCacheTtlMs,
	promptTokensOf,
	resolvePromptCacheTier,
} from "./cache-warmer";
import { computeOwnerWake, hasOwnerWake, type OwnerWake, type PendingWake, readsOwnerWakeOnMain } from "./owner-wake";
import type { PersistentThinking } from "./persistent-thinking";
import { type ObservedPromptCacheEntry, promptCacheStatus } from "./prompt-cache-status";
import { PromptFollowUps } from "./prompt-follow-ups";
import type { PromptCacheStatus } from "../modes/view-model/status-line/host";
import { isUserRequestEntry } from "./transcript/transcript-entry";
import { carryDraftImageFiles, userTurnForRewind } from "./user-turn-rewind";
import { titleTextFromSkillPrompt } from "./transcript/skill-title-input";
import { anonymizeSessionTranscripts } from "./session-anonymizer";
import {
	formatSessionDumpText,
	formatSubagentDumpText,
	type SessionDumpArchive,
	type SessionDumpLiveState,
} from "./session-dump-format";
import { collectSubSessions, type SubSession } from "./sub-sessions";
import { completionRecord, journalCompletion } from "./model-usage-journal";
import {
	type BranchSummaryEntry,
	COMMITTED_HEAD_CUSTOM_TYPE,
	isAutomaticForkTrigger,
	type NewSessionOptions,
	type PersistedSessionInit,
	type SamplingOverrides,
	type SamplingParameter,
	type SessionEntry,
	type SessionForkTrigger,
} from "./session-entries";
import {
	type CompactionMethod,
	type MaintenanceOwner,
	type PendingColdCompaction,
	SessionHandoff,
	type SessionHandoffHost,
	type ShakeMode,
	type ShakeResult,
	type SpotlightRanker,
} from "./compaction";
import { spotlightSessionAccess } from "../spotlight/access";
import type { IdleCompactionTrigger } from "./compaction/labels";
import {
	COMPACTION_CHECK_NONE,
	createCodexCompactionContext as createMaintenanceCodexCompactionContext,
	SessionMaintenance,
	type SessionMaintenanceHost,
	type SessionShakeOptions,
} from "./session-maintenance";
import { classifyTitleDrift } from "./title-drift-classifier";
import {
	cleanupEmptyMoveSession,
	copySessionArtifacts,
	extractSessionInit,
	type SessionClaimHandle,
	SessionManager,
} from "./session-manager";
import { RefusalHold, restoreHeldAt } from "./refusal-hold";
import { customSessionStorage } from "./session-storage";
import { SessionMemory, type SessionMemoryHost } from "./session-memory";
import { lookupSessionTitle } from "./session-index";
import { buildSessionMetadata } from "./session-metadata";
import { SessionProviderBoundary, type SessionProviderBoundaryHost } from "./session-provider-boundary";
import { SessionStatsTracker, type SessionStatsTrackerHost } from "./session-stats";
import type { AiuTotals } from "./aiu-billing";
import { sessionTreeAiu, sumSubagentTreeCost } from "../modes/agent-hub-runtime";
import type { AgentCostSnapshot, AgentTreeSpend } from "../modes/view-model/overlays/agent-hub-projection";
import { registerPersistedSubagents } from "../registry/persisted-agents";
import type { SessionObserverRegistry } from "../task/session-observer-registry";
import { isPromptCachePersistent } from "@oh-my-pi/pi-catalog/compat/prompt-cache-persistent";
import {
	samePromptBlocks,
	type HeadFold,
	type PersistedHead,
	type PersistedHeadData,
	persistedHeadOf,
	SessionTools,
	type SessionToolsHost,
	type SkillVisibilitySnapshot,
} from "./session-tools";
import { resolveWebsocketPreference } from "./settings-stream-fn";
import { ToolChoiceQueue } from "./tool-choice-queue";
import { planTurnPersistence, sameMessageContent, sessionMessagePersistenceKey } from "./turn-persistence";
import { type TextOutputSink, TurnRecovery, type TurnRecoveryHost } from "./turn-recovery";
import { type IdleDelivery, YieldQueue, yieldQueueStaleMessage } from "./yield-queue";

export * from "./agent-session-events";
export * from "./agent-session-types";
export type { AdvisorStats, AdvisorStatusOverviewEntry, PerAdvisorStat } from "./session-advisors";

const SESSION_STOP_CONTINUATION_CAP = 8;
/** Hidden notice carrying image descriptions that settled after their images were sent. */
const IMAGE_DESCRIPTION_NOTICE_MESSAGE_TYPE = "image-description-notice";
/** Assistant thinking+reply words a deferred auto-title waits for before retitling from context. */
const DEFERRED_TITLE_MIN_WORDS = 40;
/** Cap on the forked title request itself (measured p90 2.3s). */
const TITLE_FORK_TIMEOUT_MS = 15_000;
/** Cap on the judgment that decides whether a `title.refreshAfterPrompts` check regenerates the title. */
const TITLE_DRIFT_JUDGE_TIMEOUT_MS = 15_000;

import { StallGuard, stalledWaiters } from "./stalled-waiters";
import { LoopGuards, type StreamGuardsHost, StreamingEditGuard } from "./stream-guards";
import { AutoParallelCoordinator } from "./auto-parallel";
import { LeftoverProcessTracker } from "./leftover-processes";
import { EAGER_TODO_PRELUDE_MESSAGE_TYPE, TodoTracker, type TodoTrackerHost } from "./todo-tracker";
import { TtsrCoordinator, type TtsrCoordinatorHost } from "./ttsr-coordinator";

import { cfgAdvisorEnabled, cfgAdvisorMaxNotesPerUpdate } from "../advisor/settings";
import { cfgDisasmBackend } from "../disasm/active";
import { cfgBrowserEnabled, cfgBrowserFreezeOnTurnEnd, cfgBrowserIdleCloseSec } from "../tools/browser/settings";
import {
	cfgClaudeResets,
	cfgCodexResets,
	cfgDefaultThinkingLevel,
	cfgExternalThinking,
	cfgPowerSleepPrevention,
	cfgPrewalkAutoTarget,
	cfgPrewalkEnabled,
	cfgPrewalkFrom,
	cfgPrewalkInto,
	cfgProvidersCacheWarming,
	cfgProvidersCacheRetention,
	configuredCacheRetention,
	cfgRetryModelFallback,
	cfgRetryUsageAwareFallback,
	cfgSampling,
	cfgSkillful,
	cfgTierAdvisor,
	cfgTierAnthropic,
	cfgTierDevin,
	cfgTierGoogle,
	cfgTierOpenai,
	cfgTiers,
	cfgProvidersAnthropicSlowMode,
	resetWindowModes,
	resetWindowSettings,
} from "./settings";
import { type AnthropicSlowModeLane, anthropicSlowModeLanes, formatUsageLimitLabel } from "./anthropic-slow-mode";
import type { UsageLimitState } from "./usage-limit";
import { limitMatchesActiveAccount, sessionActiveAccount } from "../slash-commands/helpers/active-oauth-account";
import { lookupBuiltinSlashCommand } from "../slash-commands/builtin-registry";
import { parseSlashCommand } from "../slash-commands/helpers/parse";
import { isSubagentCommand, SUBAGENT_COMMAND_OUTPUT_TYPE } from "../slash-commands/subagent-commands";
import {
	PromptScheduler,
	resolveRateLimitResetAt,
	SCHEDULED_PROMPTS_CUSTOM_TYPE,
	type ScheduledPrompt,
	type ScheduledPromptDelivery,
} from "./scheduled-prompts";
import { cfgInterruptMode } from "../modes/settings";
import { cfgFollowUpMode } from "../modes/settings";
import { cfgSteeringMode } from "../modes/settings";
import { cfgDisabledProviders, cfgModelRoles, type SessionModelPreset } from "../config/model-settings";
import { sameSessionModelPreset } from "../config/model-presets";
import { cfgEvalJs, cfgEvalPy, cfgEvalToolsEnabled, cfgEvalWorkpoolFreshAgents } from "../eval/settings";
import { cfgExtensions, type SkillsSettings } from "../extensibility/settings";
import {
	cfgImagesNoAutoResize,
	cfgMagicKeyword,
	cfgMagicKeywordsEnabled,
	cfgThemeDark,
	cfgThemeLight,
} from "../modes/settings";
import type { PerCallModelAdvertisement } from "../task/model-approval";
import { cfgTaskDisabledAgents, perCallModelEnabled } from "../task/settings";
import {
	cfgBranchSummaryReserveTokens,
	cfgCompactionModelThresholds,
	cfgCompactionModelThresholdsEnabled,
	cfgCompactionV2RetainedMessageBudget,
	cfgExtendedContext,
	cfgWorkspaceAdditionalDirectories,
} from "./context-settings";
import {
	cfgTitleGenerator,
	cfgTitleIcons,
	cfgTitleRefreshAfterPrompts,
	cfgTitleRefreshOnReplan,
	type TitleIcons,
} from "../utils/title-settings";
import {
	cfgArchiveEnabled,
	cfgCommitEnabled,
	cfgComputerEnabled,
	cfgRatchetEnabled,
	cfgDevAutoqa,
	cfgDevAutoqaConsent,
	cfgTodoBackend,
	cfgTodoEnabled,
	NATIVE_TODO_BACKEND,
	cfgToolsApproval,
} from "../tools/settings";
import { cfgTtsrJudge } from "../export/ttsr-settings";

/** Advisor settings whose edit toggles or rebuilds a running advisor. */
const cfgAdvisorRuntimeInputs = combine({
	enabled: cfgAdvisorEnabled,
	maxNotesPerUpdate: cfgAdvisorMaxNotesPerUpdate,
	tier: cfgTierAdvisor,
});
/** Settings behind the session's extra workspace roots and the auto-QA prompt note. */
const cfgWorkspacePromptInputs = combine({
	additionalDirectories: cfgWorkspaceAdditionalDirectories,
	autoqa: cfgDevAutoqa,
	autoqaConsent: cfgDevAutoqaConsent,
});

const PLAN_MODE_REMINDER_MAX = 3;
const POST_PROMPT_DRAIN_TIMEOUT_MS = 5_000;
/**
 * How long an idle session collects background deliveries (job results, notices, IRC messages)
 * before the turn that delivers them starts, so a burst arriving together takes one turn.
 */
const IDLE_DELIVERY_WINDOW_MS = 1_000;
const AGENT_START_POLICY_MAX_ATTEMPTS = 3;
/**
 * How long the first turn waits for deferred UI/RPC MCP startup (the sdk's startup barrier
 * uses it too): covers the 250ms startup window, config load, and servers that connect soon
 * after, while a hung server costs at most 1.5s.
 */
export const MCP_DISCOVERY_TURN_WAIT_MS = 1500;
/** Marks work running inside the deferred extension load so it never waits on itself. */
const deferredExtensionLoadScope = new AsyncLocalStorage<true>();
/**
 * One session transition in its session's tree of transitions. Transitions it starts itself queue
 * on its `childTail`; it hands its parent's queue on once it and every one in `nested` settled.
 */
interface SessionTransitionTurn {
	readonly parent: SessionTransitionTurn | undefined;
	readonly nested: Set<Promise<unknown>>;
	childTail: Promise<void>;
	released: boolean;
}
/**
 * Marks work running inside session transitions with the innermost transition of each session on
 * the path (so one that goes through another session still counts as nested in its own), and the
 * body a transition's entry point is about to run, so a transition started from inside one queues
 * among that one's own instead of behind it.
 */
const sessionTransitionTurnScope = new AsyncLocalStorage<{
	readonly turns: ReadonlyMap<object, SessionTransitionTurn>;
	readonly body?: { readonly session: object; entered: boolean };
}>();
/**
 * Marks work a user-invoked extension command of `session` does while its handler runs: what it sends is that user's
 * new input. The store also reaches timers and promises the handler leaves behind, so the handler's end clears
 * `running`; a later send from them is the extension's own.
 */
const userCommandScope = new AsyncLocalStorage<{ readonly session: object; running: boolean }>();

/** A failed preparation, not a provider failure: the ordinary input can still be restored. */
class AgentStartPolicyChangedError extends Error {
	constructor() {
		super("System prompt changed repeatedly during before_agent_start; original input was not delivered.");
		this.name = "AgentStartPolicyChangedError";
	}
}

/** A missing model or credential rejects a prompt before it reaches the agent. */
class PromptPreflightError extends Error {}

/**
 * A user prompt was dropped before reaching the agent or session file.
 *
 * `refusal` is the cost-gate refusal of the prompt's own dispatch, when the gate refused it, and
 * `message` then names it; resubmitting after the refusal is cleared is safe. Callers of
 * {@link AgentSession.prompt} and {@link AgentSession.promptCustomMessage} opt in with `throwOnDrop`.
 */
export class PromptDroppedError extends Error {
	readonly refusal: CostCapRefusal | undefined;

	constructor(refusal?: CostCapRefusal) {
		super(refusal?.message ?? "Prompt dropped before provider dispatch.");
		this.refusal = refusal;
		this.name = "PromptDroppedError";
	}
}

/**
 * A transcript snapshot ({@link AgentSession.fork} at an entry, a /btw branch) was
 * refused because a turn, user command, or maintenance pass could still write into
 * the transcript. RPC maps it to the `session_busy` error code.
 */
export class SessionBusyError extends Error {
	constructor(action: string) {
		super(`Cannot ${action} while session maintenance or user work is still running`);
		this.name = "SessionBusyError";
	}
}

/**
 * A local turn was refused because the session is a collab guest's replica
 * ({@link AgentSession.setCollabReplica}): the host runs every turn of it.
 */
export class CollabReplicaTurnError extends Error {
	constructor() {
		super("This session mirrors a collab host: its turns run on the host, not here.");
		this.name = "CollabReplicaTurnError";
	}
}

/** Result of {@link AgentSession.navigateTree}. */
export interface NavigateTreeResult {
	editorText?: string;
	/** Exact draft to restore for a modern user message. */
	editorRichText?: RichText;
	/** Image attachments indexed by image and video atoms in the draft. */
	editorImages?: ImageContent[];
	cancelled: boolean;
	aborted?: boolean;
	summaryEntry?: BranchSummaryEntry;
	/** Raw session context built during navigation — pass to renderInitialMessages to skip a second O(N) walk. */
	sessionContext?: SessionContext;
	/**
	 * Set when `targetId` is an `ask` toolResult, `options.allowAskReopen`
	 * was set, and `options.reanswerAskResult` was not supplied: nothing was
	 * mutated. The caller must re-open the ask form from this `html`,
	 * then call `navigateTree(targetId, { ...options,
	 * reanswerAskResult })` with the produced result to actually branch
	 * (issue #5642).
	 */
	reopenAsk?: { toolCallId: string; html: string };
	/**
	 * `true` when this call committed a new sibling answer for an `ask`
	 * re-answer (`reanswerAskResult` was applied). The interactive caller
	 * resumes the agent via {@link AgentSession.resumeAfterAskReanswer} *after* rebuilding
	 * its transcript, so the resumed turn never renders against the stale
	 * pre-rebuild UI (issue #6483).
	 */
	askReanswerCommitted?: boolean;
}

const EXPERIMENTAL_CONTEXT_REQUIRED_TOOLS: Record<string, true> = {
	context_notes: true,
	new_context: true,
	read: true,
	grep: true,
};

/** Internal marker for hook messages queued through the agent loop */
// ============================================================================
// Constants
// ============================================================================

const noOpUIContext = createNoOpUIContext(() => false);

// ============================================================================
// AgentSession Class
// ============================================================================

type AgentEndEvent = Extract<AgentEvent, { type: "agent_end" }>;

/** How a model loop's routing ends it; see {@link AgentSession} `#endLoop`. */
type LoopEndOptions = { continuing?: boolean };

/** A model loop's end, held while its run stays open; see {@link AgentSession} `#endLoop`. */
interface LoopEnd {
	readonly event: AgentEndEvent;
	/** Session messages at the loop end, for the extension `agent_end`. */
	readonly activeMessages: AgentMessage[];
	/** The model finished its turn (`agent_pause.yielded`). */
	readonly yielded: boolean;
	/** `agent_pause` was emitted for this loop. */
	paused: boolean;
}

type PostPromptSkipReason = "aborted" | "stale-generation" | "refused";

/**
 * What input may start once the run that ended last accepted a refusal, decided where the input enters the session
 * (`#entryAuthority`). `"explicit"` (a person's prompt or an explicit host request) starts a run and carries the input
 * that refusal held back, once. `"own"` (outside input relayed through the extension send API, a running user command's
 * send, a host turn, an IRC message, a job's result) starts a run with its own input only. Input without authority is
 * automatic: it waits for the next explicit request.
 */
type InputAuthority = "explicit" | "own";

/**
 * How a run start or a post-prompt task meets that refusal: as input of an {@link InputAuthority}, or `"queued"`, which
 * delivers the queued input that has authority. Unset, it is automatic and does not run.
 */
type AfterRefusal = InputAuthority | "queued";

/** Request inputs outside the transcript that are part of the prompt cache key. */
interface PromptCacheShape {
	/** `provider/id`. */
	model: string;
	modelName: string;
	thinkingLevel: ThinkingLevel | undefined;
	tools: string;
	systemPrompt: string;
	retention: string;
}

function callbackFailureText(value: unknown): string {
	try {
		return value instanceof Error ? value.message : String(value);
	} catch {
		return "<unprintable session callback failure>";
	}
}

/**
 * Sum of the in-place rewrite versions of `messages[0..length)` (see
 * `invalidateMessageCache`). Versions only grow, so over the same objects a
 * changed sum means one of them was rewritten; the prompt-cache warmer checks
 * it to stop replaying a prefix that shake, prune or image drops changed.
 */
function historyRevision(messages: readonly AgentMessage[], length: number): number {
	let revision = 0;
	for (let index = 0; index < length; index++) revision += messageEstimateVersion(messages[index]);
	return revision;
}

/** What a branch says about the prompt cache its newest cached reply left. */
interface BranchPromptCacheObservation {
	reply: AssistantMessage;
	/** Send time of the latest warm refresh after the reply that left the entry cached; 0 without one. */
	warmedAt: number;
	/** The latest warm refresh after the reply neither read nor wrote the cache. */
	refreshMissed: boolean;
	/** A compaction follows the reply. */
	compacted: boolean;
}

/** Key of the model a reply or head belongs to, for matching branch observations: provider and model id. */
function cacheModelKey(provider: string, modelId: string): string {
	return `${provider}\u0000${modelId}`;
}

/** Whether requests to `a` and `b` can share provider sessions: same routed model over the same transport. */
function sameProviderSessionRoute(a: Model, b: Model): boolean {
	return routedModelsAreEqual(a, b) && a.api === b.api && a.baseUrl === b.baseUrl;
}

/**
 * A branch view folded up to `scanned`. The session manager extends its
 * memoized view in place on append and hands out a new array otherwise, so a
 * later read of the same array folds only the appended entries.
 */
interface BranchPromptCacheScan {
	branch: readonly SessionEntry[];
	scanned: number;
	observation: BranchPromptCacheObservation | undefined;
	/** Newest observation per model ({@link cacheModelKey}), for models other than the current one. */
	byModel: Map<string, BranchPromptCacheObservation>;
}

/** Folds `scan.branch`'s unscanned entries into what the newest reply that read or wrote the prompt cache left. */
function scanBranchPromptCache(scan: BranchPromptCacheScan): void {
	const { branch } = scan;
	for (let index = scan.scanned; index < branch.length; index++) {
		const entry = branch[index]!;
		const observation = scan.observation;
		// History rewrites: no earlier cached prefix is a prefix of the next request, for any model.
		if (entry.type === "compaction" || (entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE)) {
			for (const observed of scan.byModel.values()) observed.compacted = true;
			continue;
		}
		// `/clear` starts a new transcript: nothing before the boundary is a prefix of the next request.
		if (entry.type === "reset_boundary") {
			scan.observation = undefined;
			scan.byModel.clear();
			continue;
		}
		// Failed, replaced and outdated refreshes carry no outcome: they say nothing about this entry.
		if (entry.type === "model_usage" && entry.cacheRefresh !== undefined) {
			if (!observation) continue;
			const { sentAt, hit } = entry.cacheRefresh;
			// A refresh that wrote the prefix again left it cached from its send, as a hit does.
			const cached = hit || entry.usage.cacheWrite > 0;
			observation.warmedAt = cached ? sentAt : 0;
			observation.refreshMissed = !cached;
			continue;
		}
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const reply = entry.message;
		if (reply.stopReason === "error" || reply.usage.cacheRead + reply.usage.cacheWrite <= 0) continue;
		scan.observation = { reply, warmedAt: 0, refreshMissed: false, compacted: false };
		scan.byModel.set(cacheModelKey(reply.provider, reply.model), scan.observation);
	}
	scan.scanned = branch.length;
}

type AgentContinueSkipReason =
	| PostPromptSkipReason
	| "session-unavailable"
	| "should-continue-false"
	| "post-restore-unavailable";

type ScheduledAgentContinueOptions = AgentContinueOptions & {
	source: string;
	delayMs?: number;
	generation?: number;
	shouldContinue?: () => boolean;
	onSkip?: (reason: AgentContinueSkipReason) => void;
	onError?: (error: unknown) => void;
	/** Messages the continued turn answers, handed to the turn observer (see `#startTurnObservation`). */
	turnRecords?: AgentMessage[];
	/** An explicit host request (`resume()`, `retry()`, an ask re-answer), which still runs after an accepted refusal. */
	explicit?: boolean;
	/**
	 * The refusal generation an explicit continue or retry read at its public entry: the first request its run sends
	 * carries out that release ({@link RefusalHold.claim}).
	 */
	release?: number;
	/**
	 * Runs once the start passed its checks, before its run claims the agent: a blocked start skips it. It hands each
	 * change it makes to `record`, which puts that change back if the run then does not start.
	 */
	prepareRun?: (record: (restore: () => void) => void) => Promise<void>;
};

type ScheduledAgentContinueRequest = {
	schedulerToken: number;
	options: ScheduledAgentContinueOptions;
	afterRefusal: AfterRefusal | undefined;
};

type AgentContinueOutcome =
	| { status: "completed" }
	| { status: "skipped"; reason: AgentContinueSkipReason }
	| { status: "failed"; error: unknown };

/** Queue custody captured before an attempt awaits; later release or a new hold invalidates an old settlement. */
interface QueuedMessageCohort {
	readonly releaseEpoch: number;
	holdEpoch: number;
	readonly steering?: readonly AgentMessage[];
	readonly followUp?: readonly AgentMessage[];
}

/** A claim the hold check refused right before it: an automatic start found a refusal in force. */
class ClaimHeldError extends Error {
	constructor() {
		super("An accepted refusal holds this run's start");
		this.name = "ClaimHeldError";
	}
}

/**
 * Marks a held next-turn message or background delivery a request carries as an addition: the agent records it only
 * once that request is accepted. The agent reads the same registered symbol; no exported type names it.
 */
const HELD_ADDITION: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/held-addition");

/**
 * Marks the messages of a live frame the provider accepted (`onInputSent`): a live frame is no request of its own and
 * carries no held input. The agent sets the same registered symbol; no exported type names it.
 */
const LIVE_FRAME: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/live-frame");

/**
 * Marks content the session derives for a request (a prompt's mode messages and notices, a batch's preparation
 * context): the agent records it with its turn, but not with a turn whose refusal came before that request was
 * accepted. The agent reads the same registered symbol; no exported type names it.
 */
const DERIVED_INPUT: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/derived-input");

function markDerived(message: AgentMessage): void {
	Object.defineProperty(message, DERIVED_INPUT, { configurable: true, value: true });
}

/** `build` as an aside thunk; `giveBack` returns the input drained for it if the loop drops it unbuilt. */
function asideThunk(build: () => AgentMessage | null, giveBack: ((error: Error) => void) | undefined): AsideThunk {
	return giveBack ? Object.assign(build, { [ASIDE_MESSAGE_DISCARD]: giveBack }) : build;
}

/**
 * Marks input the session drained into a request from a queue of its own (an IRC record or aside): the agent hands it
 * back unrecorded if that request is refused or aborted before it is accepted. The agent reads the same registered
 * symbol; no exported type names it.
 */
const UNACCEPTED_RETURN: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/unaccepted-return");

/** The session that took each agent last: a disposed session stops the model calls only of an agent it still owns. */
const agentOwners = new WeakMap<Agent, AgentSession>();

/**
 * Reported by `#dispatchPrompt` to `prompt()`: whether the prompt took the
 * session — a turn dispatched or queued, or the agent already owning one.
 * Distinct from the public return value, which stays `true` for a dropped
 * prompt. A dispatch that `agent.prompt` rejects started no turn and claims
 * nothing.
 */
type PromptDispatchOutcome = { sessionClaimed: boolean };

/** One turn bracketed by the installed turn observer; see {@link AgentSession} `#startTurnObservation`. */
type TurnObservation = {
	finish: (error?: unknown) => void | Promise<void>;
	/** The observed turn returned; the observation only waits for owned async work. */
	turnEnded: boolean;
	closed: boolean;
	turnError: unknown;
	/** Resolves once {@link finish} has returned: the observer has reported the turn. */
	settled: PromiseWithResolvers<void>;
};

type ActiveAgentContinue = {
	schedulerToken: number;
	turnEnded: boolean;
	source: string;
	coalescedSources: Set<string>;
	promise: Promise<AgentContinueOutcome>;
};

type SessionTitleSource = "auto" | "user";
/** What refreshed an automatic title: a todo-init replan, or a judge finding it stale after `title.refreshAfterPrompts` operator prompts. */
type SessionNameTrigger = "replan" | "drift";
type SetSessionNameWithTrigger = (
	name: string,
	source?: SessionTitleSource,
	trigger?: SessionNameTrigger,
) => Promise<boolean>;

/** The operator's latest message while an auto-titled session is unnamed: what its title names. */
interface TitleInput {
	sessionId: string;
	/** Title-model text: the typed prompt, or a `/skill:` chip rather than the expanded skill body. */
	text: string;
	/** Its reply has started a non-thinking block for a title fork to read. */
	replied: boolean;
	/** A title request ran for it; an interrupt clears this so its next reply tries again. */
	tried: boolean;
}

const kPersistedSessionEntryId = Symbol("persistedSessionEntryId");
type PersistedAssistantMessage = AssistantMessage & { [kPersistedSessionEntryId]?: string };
/** A held record's identity: its session entry id once recorded, else the message itself. */
type HeldRecordKey = string | AgentMessage;

/** A model loop's own records, in the order its accepted requests hold them: see {@link AgentSession} `#runChain`. */
interface RunChain {
	records: AgentMessage[];
	/** The prompt generation under which the selected branch was last seen holding every record. */
	verified: number | undefined;
	/**
	 * The latest history rebuild the transcript was checked against for the chain: a record that ended before a rebuild
	 * and was saved after it is missing from the rebuilt transcript, whenever the reply that answers it ends.
	 */
	shown: HistoryRebuild | undefined;
	/**
	 * Whether the loop's tool turn is open: its results ended and the turn has not. The developer message the loop adds
	 * after a tool batch's results ends in this window, before the turn ends; request input ends after the next starts.
	 */
	toolTurnOpen: boolean;
}

/** A branch's or tree navigation's rebuild of the transcript: the leaf it showed the history through. */
interface HistoryRebuild {
	readonly leaf: string | null;
}

/** A reply, tool result or batch context of a model loop as it ended, with the loop's {@link RunChain}, which holds it. */
interface RunChainPlace {
	readonly chain: RunChain;
	/** The prompt generation net of history moves when it ended: see {@link AgentSession} `#recordGeneration`. */
	readonly generation: number;
	/** The latest history rebuild when it ended. */
	readonly rebuild: HistoryRebuild | undefined;
}

/**
 * One-run instructions never return from persisted history: prewalk nudges are consumed once, plan and Vibe context are
 * rebuilt only while active.
 */
function isOneRunInstruction(message: AgentMessage): boolean {
	return (
		(message.role === "custom" || message.role === "hookMessage") &&
		(isPrewalkPlanNudge(message) ||
			message.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE ||
			message.customType === PLAN_MODE_CONTEXT_MESSAGE_TYPE)
	);
}

const INTERRUPTED_THINKING_MIN_CHARS = 60;
const SESSION_CWD_CHANGE_REJECTED = Symbol("sessionCwdChangeRejected");

/**
 * Translate a `power.sleepPrevention` mode into `PowerAssertion.start` options,
 * or `undefined` when the mode asks for no assertion at all.
 */
export function powerAssertionOptions(mode: "off" | "idle" | "display" | "system"): PowerAssertionOptions | undefined {
	if (mode === "off") return undefined;
	return {
		reason: "omp agent session",
		idle: true,
		display: mode === "display" || mode === "system",
		system: mode === "system",
		user: mode === "system",
	};
}

/**
 * Snapshot a live subagent for `/dump all`: registry status/heartbeat, the
 * partial assistant message still streaming (never persisted until
 * `message_end`), and tool calls dispatched but not finished.
 */
function captureLiveDumpState(ref: AgentRef): SessionDumpLiveState | undefined {
	const session = ref.session;
	if (!session) return undefined;
	const state = session.agent.state;
	const streamMessage = state.streamMessage;
	// Tools run after their assistant message ends, so pending calls live in the newest
	// persisted assistant turns; scan backwards and stop once every pending id is named.
	const toolNames = new Map<string, string>();
	const messages = state.messages;
	for (let i = messages.length - 1; i >= 0 && toolNames.size < state.pendingToolCalls.size; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && state.pendingToolCalls.has(block.id)) toolNames.set(block.id, block.name);
		}
	}
	return {
		status: ref.status,
		capturedAt: Date.now(),
		lastActivity: ref.lastActivity,
		activity: ref.activity,
		busy: session.isStreaming,
		streamMessage,
		pendingToolCalls: [...state.pendingToolCalls].map(id => `${toolNames.get(id) ?? "unknown"} (${id})`),
	};
}

/** A side-turn tool call answered with `text` as an error, without running anything. */
function sideToolResult(call: ToolCall, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: true,
		timestamp: Date.now(),
	};
}

/**
 * Why {@link AgentSession.runEphemeralTurn} would reject a `maxTokens` cap on `model`, or
 * `undefined` when it honors one.
 */
function ephemeralMaxTokensRejection(model: Model): string | undefined {
	const thinking = model.thinking;
	const budgetThinking = thinking?.mode === "budget" || thinking?.mode === "anthropic-budget-effort";
	if (budgetThinking && thinking.requiresEffort && !thinking.suppressWhenOff) {
		return "requires budget thinking and cannot preserve maxTokens for ephemeral turns";
	}
	// Do not silently start an unbounded request when discovery or transport
	// policy says the output limit will be omitted or overwritten.
	if (!supportsOutputTokenLimit(model)) return "does not support maxTokens for ephemeral turns";
	return undefined;
}

/** What a turn's system prompt still carries of the base prompt's tool-command guidance. */
interface ToolCommandPromptDelivery {
	/** The catalog, which rides the base's first block (see `buildSystemPrompt`). */
	catalog: boolean;
	/** The route lines of routed MCP commands, which ride the append prompt in a later block. */
	routes: boolean;
}

/** A prompt's text prepared for its message ({@link AgentSession.prompt}): what the transcript shows and what the model reads. */
interface PreparedUserInput {
	richText?: readonly RichTextPart[];
	display: string;
	model: string;
	imageRefs?: number[];
	audioRefs?: number[];
}

/** Whether a user-invoked skill prompt carries images, which its own request sends normalized for the model. */
function hasUserSkillImages(message: CustomMessage): boolean {
	return (
		isUserInvokedSkillPrompt(message) &&
		Array.isArray(message.content) &&
		message.content.some(part => part.type === "image")
	);
}

/**
 * What a `before_agent_start` system prompt keeps of the base's tool-command guidance, so mount and
 * roster notices repeat only what it dropped. A block counts as kept when the override holds it as
 * an element or inside a part (wrapped or with text appended). The catalog needs only the first
 * block; the routes' block is not tracked, so they need every block.
 */
function toolCommandPromptDelivery(
	base: readonly string[],
	override: readonly string[] | undefined,
): ToolCommandPromptDelivery {
	if (override === undefined) return { catalog: true, routes: true };
	const kept = (block: string): boolean => override.includes(block) || override.some(part => part.includes(block));
	const [catalogBlock, ...later] = base;
	const catalog = catalogBlock !== undefined && kept(catalogBlock);
	return { catalog, routes: catalog && later.every(kept) };
}

/** True for transcript messages that create, use, or report on eval runtime state. */
function isEvalActivity(message: AgentMessage): boolean {
	if (message.role === "pythonExecution" || (message.role === "toolResult" && message.toolName === "eval")) {
		return true;
	}
	return (
		message.role === "assistant" && message.content.some(block => block.type === "toolCall" && block.name === "eval")
	);
}

/** True for context-reset entries that end a tool-call batch's cut resolution. */
function isBatchBoundary(entry: SessionEntry): boolean {
	return entry.type === "reset_boundary" || entry.type === "compaction" || entry.type === "branch_summary";
}

/**
 * Whether a dispose for `reason` ends the process under a running turn (an exit, the
 * host's SIGTERM or SIGHUP, a crash) rather than the user stopping it (a quit, Ctrl+C,
 * manual cleanup); see {@link AgentSessionDisposeOptions.reason}.
 */
export function cutsTurnOff(reason: postmortem.Reason | undefined): boolean {
	switch (reason) {
		case undefined:
		case postmortem.Reason.MANUAL:
		case postmortem.Reason.SIGINT:
			return false;
		default:
			return true;
	}
}

/** A staged UI teardown from {@link AgentSession.onBeforeSessionSwitchHooks}: settled once, by `commit` or `rollback`. */
export interface SessionUiTeardown {
	commit(): void;
	rollback(): void;
}

export class AgentSession implements SettingsScope, AgentViewSession {
	/**
	 * Cross-thread identity token (`${homeThreadId}:${snowflake}`), unique per
	 * session object across threads. Thread bridges encode a session by this key
	 * and decode it back to the local object on its home thread.
	 */
	readonly instanceKey: string = `${currentThreadId()}:${Snowflake.next()}`;
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settings: Settings;
	#samplingOverrides: SamplingOverrides | undefined;
	/** Tools are exactly the explicit list (`--no-tools`, structured children): no goal or plan mode. */
	readonly restrictToolNames: boolean;
	/** Restricted session that admits its bound extensions' tools; revived restricted subagents inherit it. */
	readonly allowRestrictedExtensionTools: boolean;
	/** Session-start policy, independent of the selected project memory backend. */
	readonly memoryEnabled: boolean;
	#costGate: CostGateApi;
	/** False for a subagent, whose gate belongs to its session tree's root. */
	readonly #ownsCostGate: boolean;
	#costCapRefusal: CostCapRefusal | undefined;
	/** Identity of the connected voice call that delegated work here, cleared synchronously on disconnect. */
	activeVoiceCall?: symbol;
	/** Entries of tools mounted as bash commands; empty when none are mounted. */
	getToolCommandEntries: () => Array<{ name: string; summary: string }>;
	readonly yieldQueue: YieldQueue;
	/** Set while the final yield reminder is outstanding: an accepted incremental yield is terminal. Home-thread only. */
	forcedFinalYield = false;
	editStore?: EditStore;

	/** Materializes this session's live extension-root policy per discovery call. */
	readonly #extensionRoots: () => EffectiveExtensionRoots;

	/**
	 * Session-local extension roots for post-startup rediscovery. Subagents may
	 * inherit the owning session's provider so recursive task discovery preserves
	 * explicit roots, mode, configured roots, and provenance.
	 */
	get effectiveExtensionRoots(): EffectiveExtensionRoots {
		return this.#extensionRoots();
	}

	/**
	 * The provider behind {@link effectiveExtensionRoots}: on a worker, a main-thread
	 * function's proxy when the policy is inherited across threads (main evaluates it itself).
	 */
	get extensionRootsProvider(): () => EffectiveExtensionRoots {
		return this.#extensionRoots;
	}

	/** Parent-imported extension factories, forwarded to session forks (`/tan`) to rebind runtime providers. */
	readonly #preparedExtensions: readonly PreparedExtension[] | undefined;

	/**
	 * Session-independent imported extension factories safe to rebind in child
	 * sessions. A `/tan` fork forwards these as `preloadedPreparedExtensions`
	 * so the child re-registers the parent's runtime providers.
	 */
	get preparedExtensions(): readonly PreparedExtension[] | undefined {
		return this.#preparedExtensions;
	}

	/** Source paths of the parent's loaded extensions; forwarded to `/tan` forks as the prepared-extension fallback. */
	readonly #extensionPaths: readonly string[] | undefined;

	/** Source paths of loaded extensions, forwarded to child sessions when prepared factories are unavailable. */
	get extensionPaths(): readonly string[] | undefined {
		return this.#extensionPaths;
	}

	#powerAssertion: PowerAssertionHandle | undefined;
	#scopedModelsRefresher: (() => Promise<void>) | undefined;
	readonly scopedModelsFromSettings: boolean;

	readonly configWarnings: string[] = [];
	/** Construction skipped fallback-chain validation; {@link validateRetryFallbackChains} still owes it. */
	#fallbackChainValidationDeferred = false;

	readonly #models: ModelControls;
	readonly #tools: SessionTools;
	readonly #sessionToolsHost: SessionToolsHost;
	readonly #prewalk: PrewalkCoordinator;

	readonly #providerBoundary: SessionProviderBoundary;
	#promptTemplates: PromptTemplate[];
	#slashCommands: FileSlashCommand[];
	/** Tail of the serialized {@link refreshSkillsAndCommands} chain. */
	#skillsAndCommandsRefresh: Promise<void> = Promise.resolve();
	/**
	 * Raw text the caller originally submitted for a queued plain `role: "user"`
	 * message — before slash/custom-command rewriting, prompt-template expansion,
	 * or `^model` mention substitution. Recorded by `#queueUserMessage`, the same
	 * point `#queueCustomMessage` stamps `__queueChipText` for skill invocations;
	 * a side map (not a message field) because `UserMessage` has no free-form
	 * details slot to carry it, and it must never reach the model or persisted
	 * session content. `removeQueuedMessage` matches against it so an RPC client
	 * removing by the exact text it submitted can find its own transformed queued
	 * entry without unsafely replaying a (possibly side-effecting) slash/custom
	 * command.
	 */
	readonly #queuedMessageRawText = new WeakMap<AgentMessage, string>();

	// Event subscription state
	#unsubscribeAgent?: () => void;
	#unsubscribeQueueChange?: () => void;
	#agentDisconnectGeneration = 0;
	/**
	 * Agent message count when {@link #disconnectFromAgent} unsubscribed; messages past it reached no persisting handler
	 * until {@link #persistMessagesEndedWhileDisconnected} records them.
	 */
	#disconnectedMessageCount?: number;
	#cancelExitRecorder?: () => void;
	#cancelFatalRecoveryHint?: () => void;
	#exitRecorded = false;
	/** Last observed `workspace.additionalDirectories`, diffed on change to add/remove only settings-seeded roots. */
	#settingsWorkspaceDirectories: readonly string[] = [];
	/** Last observed auto-QA gate; the system prompt advertises `report_issue` only while it holds. */
	#autoQaEnabled = false;
	/** Teardowns registered via {@link addDisposer} (including settings listeners bound to this session); drained on dispose. */
	#disposers: Array<() => void> = [];
	/** Releases registered via {@link addRetainedMemoryRelease}; every post-dispose memory release runs them all. */
	#retainedMemoryReleases: Array<() => void> = [];
	/** Idle recap and idle compaction, once the owner opts in via {@link enableIdleMaintenance}. */
	#idleMaintenance: IdleMaintenance | undefined;
	#eventListeners: AgentSessionEventListener[] = [];
	#activeToolExecutionUpdates = new Map<string, Extract<AgentSessionEvent, { type: "tool_execution_update" }>>();
	/**
	 * Calls of this logical session that returned while their background job runs. The job's settled frame
	 * is the call's final state, which {@link #recordJobResult} persists.
	 */
	#runningJobCalls = new Set<string>();
	#runStateListeners = new Set<(state: "running" | "idle") => void>();
	#speculationListeners = new Set<() => void>();
	/** Epoch ms the current run went `running`; undefined while idle. */
	#runStartedAt: number | undefined;
	/** Bumped at every `agent_start`; lets a late loop end tell it was overtaken by a newer loop. */
	#runEpoch = 0;
	/** The last core `agent_end` handed to {@link #endLoop}; a failed maintenance pass ends any other. */
	#settledAgentEnd: AgentEndEvent | undefined;
	/** A run is open: from its first `agent_start` until its `agent_end` (see {@link isRunActive}). */
	#runActive = false;
	/** The open run's latest loop end; undefined while that loop is live or still routing. */
	#loopEnd: LoopEnd | undefined;
	/** Settles when the open run ends or is abandoned; see {@link waitForRunEnd}. */
	#runEnded: PromiseWithResolvers<void> | undefined;
	#runCheckScheduled = false;
	/** In-flight settle-callback flushes; the stranded-message drain after each may still start a loop. */
	#settleCallbackFlushes = 0;
	#commandMetadataChangedListeners: CommandMetadataChangedListener[] = [];
	#sessionChangeCallbacks = new Set<() => void>();
	#observedSessionId: string | undefined;

	/** Messages queued to be included with the next user prompt as context ("asides"). */
	#pendingNextTurnMessagesValue: CustomMessage[] = [];
	/**
	 * Pending next-turn messages an accepted refusal held back, each with the refusal generation it was held under: only
	 * an explicit request that came after that refusal carries them.
	 */
	#heldNextTurnMessages = new WeakMap<CustomMessage, number>();
	/**
	 * Resets that dropped the pending next-turn messages for a new or edited transcript. A next-turn message a turn or
	 * request took before such a reset is dropped with them, not put back, when that turn starts no run or that request
	 * is not accepted ({@link #takeHeldAdditions}). A switch that rolls back restores the count with the list.
	 */
	#nextTurnResets = 0;
	/** Rows kept out of context that arrived while a run was live; drawn and saved once it ends or the next prompt starts. */
	#pendingExcludedRows: CustomMessage[] = [];
	#scheduledHiddenNextTurnGenerationValue: number | undefined = undefined;
	/** Resolvers woken on any change to an input that {@link queuedMessageCount} reads, or on dispose. */
	readonly #queueDrainWaiters = new Set<() => void>();

	get #pendingNextTurnMessages(): readonly CustomMessage[] {
		return this.#pendingNextTurnMessagesValue;
	}
	set #pendingNextTurnMessages(messages: CustomMessage[]) {
		this.#pendingNextTurnMessagesValue = messages;
		this.#wakeQueueDrainWaiters();
	}

	/** Drop the pending next-turn messages: they belong to the transcript a reset replaces. */
	#dropPendingNextTurnMessages(): void {
		this.#pendingNextTurnMessages = [];
		this.#nextTurnResets++;
	}

	get #scheduledHiddenNextTurnGeneration(): number | undefined {
		return this.#scheduledHiddenNextTurnGenerationValue;
	}
	set #scheduledHiddenNextTurnGeneration(generation: number | undefined) {
		if (this.#scheduledHiddenNextTurnGenerationValue === generation) return;
		this.#scheduledHiddenNextTurnGenerationValue = generation;
		this.#wakeQueueDrainWaiters();
	}

	#pushPendingNextTurnMessage(message: CustomMessage): void {
		this.#pendingNextTurnMessagesValue.push(message);
		this.#wakeQueueDrainWaiters();
	}

	#wakeQueueDrainWaiters(): void {
		for (const wake of this.#queueDrainWaiters) wake();
		this.#queueDrainWaiters.clear();
	}
	/** Queued messages a session path took out of the agent queues to put back later (follow-ups
	 *  parked behind an IRC wake turn, a session switch's rollback snapshot), in queue order. */
	readonly #heldQueuedMessages = new Set<AgentMessage>();
	/** Held messages the editor took back meanwhile; their holder does not put them back. */
	readonly #withdrawnHeldMessages = new WeakSet<AgentMessage>();
	/** Queued extension/agent messages that an editor-restoring interrupt withdrew
	 *  (`clearQueue({ forInterrupt: true })`). The abort that follows takes them out of the
	 *  queues and records them in the transcript without starting a turn. */
	#interruptWithdrawnMessages = new WeakSet<AgentMessage>();
	/** Queued input that carries authority ({@link InputAuthority}), recorded when it is queued, with its companions,
	 *  in the IRC bridge's set, which records IRC messages itself. After a refused run every queued message without it
	 *  is withheld, whatever its attribution. */
	get #authorizedInput(): WeakSet<AgentMessage> {
		return this.#irc.authorizedInput;
	}
	/** The hold accepted refusals put on automatic work, and the explicit requests that end it. */
	readonly #hold = new RefusalHold({
		agentRefusals: () => this.agent.refusalGeneration,
		holdAgain: (messages, generation) => this.#holdInputAgain(messages, generation),
		isQueued: message =>
			this.agent.peekSteeringQueue().includes(message) ||
			this.agent.peekFollowUpQueue().includes(message) ||
			this.#pendingNextTurnMessages.includes(message as CustomMessage),
	});
	readonly #queuedMessageCustody = {
		toSession: (generation: number) => this.#hold.sessionGeneration(generation),
		toAgent: (generation: number) => this.#hold.agentGeneration(generation),
	};
	/**
	 * Held queued input released for the request about to carry an explicit item ({@link #releaseHeld}), each message
	 * with the session generation it was withheld under, until a request carrying it is accepted. What the agent's run
	 * took and did not get accepted it withholds again itself; the rest goes back to its hold when the claim fails or the
	 * run ends ({@link #holdCarryAgain}).
	 */
	readonly #pendingCarry = new Map<AgentMessage, number>();
	/**
	 * Input a refusal touched after it was recorded: it stays in the displayed transcript, but every provider request,
	 * side requests included, leaves it out until an explicit request carries it, each under the generation of the
	 * refusal that withheld it. Keyed by session entry once recorded ({@link #heldRecordKey}), so a rebuild of the
	 * transcript (branch, tree navigation, compaction) keeps it withheld; a new session or a switch parks it with its
	 * session ({@link #exchangeHeldRecords}).
	 */
	readonly #withheldRecords = new Map<HeldRecordKey, number>();
	/** Withheld records an explicit claim released ({@link #releaseHeld}), until a request carrying them is accepted. */
	readonly #releasedRecords = new Map<HeldRecordKey, number>();
	/** The released records the run's latest model request contained ({@link #syncHeldRecords}). */
	readonly #releasedInRequest = new Set<HeldRecordKey>();
	/**
	 * Withheld records of sessions this one left by a new session or a committed switch, by session id, with the file
	 * that holds the session: no request in another transcript can carry them, so they wait here until a switch returns
	 * to their session, and go once that file is gone ({@link #exchangeHeldRecords}) or this session is disposed.
	 */
	readonly #parkedHeldRecords = new Map<string, { sessionFile: string; records: Map<HeldRecordKey, number> }>();
	/**
	 * The open run's input recorded without an accepted request yet (its direct prompt input, a wake's records and
	 * deliveries, yield deliveries taken as asides): a refusal ending the run withholds it.
	 */
	#unacceptedPromptInput: ReadonlySet<AgentMessage> = new Set();
	/**
	 * The live model loop's own records, in the order its accepted requests hold them: each accepted request's input and
	 * the held records it carried in place ({@link #extendRunChain}), and the loop's replies, tool results and tool-batch
	 * context as they end. A live branch or tree navigation may move the history off them; a reply of the loop then
	 * records those the selected branch lacks ahead of itself ({@link #recordInRunChain}).
	 */
	#runChain: RunChain | undefined;
	/**
	 * The live loop's latest primary model request: its context as {@link #syncHeldRecords} left it, and, once it is
	 * handed to the provider, the history moves it was written under ({@link #writtenRequestInput}).
	 */
	#modelRequest: { readonly context: readonly AgentMessage[]; written: number | undefined } | undefined;
	/**
	 * Held next-turn messages and background deliveries a request carries as additions ({@link #takeHeldAdditions}),
	 * until it is accepted: `commit` settles a delivery's entries, `restore` puts the message back where it was held.
	 */
	readonly #pendingAdditions = new Map<AgentMessage, { commit?: () => void; restore: () => void }>();
	/**
	 * Tool roster and mount notices handed to a request, each with how to put back the pending delta it consumed: an
	 * unaccepted request returns them ({@link #returnPendingNotices}); one a request recorded is delivered
	 * ({@link #settlePendingNotice}). `run` marks one a run's step boundary took, which the run's end settles.
	 */
	readonly #pendingNotices = new Map<AgentMessage, { restore: () => void; run: boolean }>();
	/**
	 * The stamp of a live frame's explicit item whose carry waits for its run's next request; that request's acceptance
	 * completes it.
	 */
	#deferredOwner: number | undefined;
	/** The claim of an explicit continue under way: `started` once its run emitted `agent_start`. */
	#claiming: { started: boolean } | undefined;
	/** Queued messages the hold already saw, so it records an automatic message's entry once. */
	readonly #noticedQueuedInput = new WeakSet<AgentMessage>();
	#queuedInputNoticeScheduled = false;
	/** A request of the open run carried stamped authority and was accepted: its later calls go on under it. */
	#runAuthority = false;
	/** The request about to go out carries stamped authority: its claim's or its batch's own explicit or own input. */
	#requestAuthority = false;
	/** Removes the session's model-call gate ({@link #syncSessionGate}); undefined while no part of it is active. */
	#removeSessionGate: (() => void) | undefined;
	/** Whether the refusal's hold stands, as {@link #refusalInForce} last read it: the gate's hold part is active. */
	#holdGateActive = false;
	/**
	 * Whether the open run is the claim of a prompt admitted after dispose: dispose discards the history and queues, and
	 * a prompt entered after it is a new owner that may send, carrying nothing from before.
	 */
	#runAdmittedAfterDispose = false;
	/** Whether the hold stopped the open run at a model call: its end withholds what it recorded ({@link #withholdStoppedRunInput}). */
	#holdStoppedRun = false;
	/** A turn ended on its own since the last run-stopping user interrupt, so background
	 *  completions may wake the session again. Separate from the suppression latch, which
	 *  still holds the user's own queued follow-up until they resume deliberately. */
	#turnSettledSinceUserInterrupt = false;
	#queuedMessageDrainScheduled = false;
	/** A single model-only notebook reminder queued for the current prompt generation. */
	#experimentalContextNotesReminder: { prompt: string; generation: number } | undefined;
	#planModeState: PlanModeState | undefined;
	#vibeModeState: VibeModeState | undefined;
	#preciseModeState: PreciseModeState | undefined;
	#goalModeState: GoalModeState | undefined;
	#goalRuntime: GoalRuntime;
	readonly #advisors: SessionAdvisors;
	/** Resolves once the resume-time advisor spend backfill settles. */
	#advisorCostRestore: Promise<void> = Promise.resolve();
	/** Per-subagent spend reads the tree roll-up reuses between calls; see {@link getSubagentTreeSpend}. */
	readonly #subagentSpend = new WeakMap<object, AgentCostSnapshot>();
	/** The current root's persisted-subagent registration; see {@link hydratePersistedSubagents}. */
	#subagentHydration: { root: string; promise: Promise<void> } | undefined;
	/** Live subagent observers of the host; see {@link attachSubagentObservers}. */
	#subagentObservers: SessionObserverRegistry | undefined;
	#goalTurnCounter = 0;
	#planReferenceSent = false;
	#planReferencePath = "local://PLAN.md";
	#planReferenceApproved = false;
	#clientBridge: ClientBridge | undefined;
	/** Session file created by this session's `/move`; removed on dispose if it stayed empty. */
	#movedFromEmptySessionFile?: string;

	readonly #maintenance: SessionMaintenance;

	// Branch summarization state
	#branchSummaryAbortController: AbortController | undefined = undefined;

	readonly #handoff: SessionHandoff;

	// Retry state
	readonly #recovery: TurnRecovery;
	#textOutput: TextOutputSink = "committed";
	#stopTimeTodoRemindersEnabled = true;
	#planModeReminderCount = 0;
	#planModeReminderAwaitingProgress = false;
	/** A refused plan waits for the user's feedback: no `ask`/`propose` reminder until their next turn. */
	#planDecisionAwaitsUser = false;
	readonly #todo: TodoTracker;
	/** Tool results the mid-run todo counter has taken, so the turn-end hook and the agent's event count each once. */
	readonly #todoCountedResults = new WeakSet<AgentMessage>();
	readonly #scheduledPrompts: PromptScheduler;
	/** Set while a collab guest mirrors this session ({@link setCollabReplica}). */
	#collabReplica = false;
	readonly #leftoverProcesses: LeftoverProcessTracker;
	readonly #autoParallel: AutoParallelCoordinator;
	readonly #modelMentions: ModelMentionRegistry;
	readonly #atomRefs = new SessionAtomRefs();
	#workPoolYieldItems: readonly WorkPoolYieldItem[] = [];
	/** Serialized tail of pooled-turn yield contract transitions; never rejects. */
	#workPoolYieldTransition: Promise<void> = Promise.resolve();
	#titleRefreshInFlight: Promise<void> | undefined = undefined;
	/** Resolved TITLE_SYSTEM.md override applied to every automatic session-title
	 *  generation path. Refresh via {@link AgentSession.setTitleSystemPrompt} when
	 *  the session cwd changes. */
	#titleSystemPrompt: string | undefined;
	/** Name the session from the operator's messages (see {@link AgentSessionConfig.autoTitle}). */
	readonly #autoTitle: boolean;
	/** The host shows this session's title (see {@link AgentSessionConfig.showsTitle}). */
	readonly #showsTitle: boolean;
	#titleGenerationInFlightFor: string | undefined;
	/** First-message auto-title that may be retried from conversation context.
	 *  Once the operator's message has been declined — by the title model (too
	 *  ambiguous, e.g. a pasted image plus "help"), or before any request by the
	 *  deterministic pre-filter in {@link #noteTitleInput} (a greeting, or a
	 *  request that is all attachment or markup) — AND the assistant has
	 *  replied, the title is regenerated once from the recent
	 *  user/assistant/thinking turns. At most one such request per operator
	 *  message: no assistant turn ever arms it. */
	#deferredTitle: { sessionId: string; declined: boolean; replied: boolean; words: number } | undefined;
	/** What the next automatic title names (see {@link #maybeStartTitle}). */
	#titleInput: TitleInput | undefined;
	/** Operator prompts since the last title check, toward `title.refreshAfterPrompts`. */
	#titleDrift: { sessionId: string; prompts: number } | undefined;
	#titleProviderSessionId: string | undefined;
	#titleProviderParentSessionId: string | undefined;
	/** Host hook invoked when a typed user prompt is dropped before dispatch;
	 *  see {@link setPromptDropped}. */
	#promptDropped: ((prompt: DroppedPrompt) => void) | undefined;
	#titleGenerationAbortController = new AbortController();
	#toolChoiceQueue = new ToolChoiceQueue();

	readonly #bash: BashRunner;

	readonly #eval: EvalRunner;
	readonly #evalToolSession: ToolSession | undefined;
	readonly #pythonMemory: PythonMemoryGuard;
	readonly #imageDescriptions: ImageDescriptions | undefined;
	/** Manager owned by this top-level session; subagents borrow but never dispose it. */
	readonly #ownedAsyncJobManager: AsyncJobManager | undefined;
	/** Manager of this session's root, used for its own job queries and deliveries. */
	readonly #asyncJobManager: AsyncJobManagerApi | undefined;
	/** Clears this session's owner delivery sink registration; set when a manager + agent id exist. */
	#unregisterAsyncDeliverySink: (() => void) | undefined;
	/**
	 * Async-delivery generation, bumped on every session transition that evicts
	 * this owner's jobs (see {@link AgentSession.#cancelOwnAsyncJobs}). Stamped
	 * onto each queued async-result follow-up so a delivery formatted or drained
	 * across a `/new` or `/resume` is dropped regardless of job-id reuse.
	 */
	#asyncDeliveryEpoch = 0;
	/**
	 * Receipts a released wave's first delivery left its siblings, until each sibling's own delivery takes it. Each
	 * carries the sibling's job generation, so a reused job id never adopts an earlier run's receipt.
	 */
	readonly #waveClaims = new Map<string, { generation: number; receipt: Promise<void> }>();
	/**
	 * Wave members whose entry sits on the yield queue, so a later delivery of their wave does not enqueue them again.
	 * Maps job id to the queued job generation: a reused job id's new run is not the queued one.
	 */
	readonly #waveQueued = new Map<string, number>();
	/** In an external host, shell children observed before this cutoff cannot schedule a later run. */
	#passiveCutoff = 0;

	readonly #irc: IrcBridge;
	#ircWakeTurnObserver:
		| ((records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined)
		| undefined;
	/** Active {@link holdIrcWakes} holds. */
	#ircWakeHolds = 0;
	/** IRC wakes waiting out a context replacement (see {@link #startIrcWake}). */
	#ircWakesAwaitingCompaction = 0;
	/** Signal of the task that closes the open idle delivery window (see {@link #openIdleDeliveryWindow}). */
	#idleDeliveryWindow: AbortSignal | undefined;
	/** The yield queue's pending idle flush, run as the window closes unless an IRC wake takes its deliveries. */
	#idleYieldFlush: (() => Promise<void>) | undefined;
	/** {@link subscribeWakeState} listeners. */
	readonly #wakeStateListeners = new Set<() => void>();
	/** {@link onBeforeSessionSwitchHooks} listeners. */
	readonly #beforeSessionSwitchListeners = new Set<() => SessionUiTeardown>();
	/** Notices of agents left blocked on this one as its run settles; see {@link #continueForStalledWaiters}. */
	readonly #stallGuard = new StallGuard();
	/** Set while an `awaitingAssignment` session has not started its first prompt; see {@link #startIrcWake}. */
	#ircAwaitingAssignment = false;
	/** The observation whose monitor is attached; at most one at a time. */
	#openTurnObservation: TurnObservation | undefined;
	/** Active {@link ownContinuations} holds: an executor monitor is driving this session's run. */
	#continuationOwners = 0;
	/** Observations whose finish has not returned yet, open or closing; see {@link waitForTurnObservations}. */
	readonly #unsettledTurnObservations = new Set<Promise<void>>();
	// Agent identity (registry id) used for IRC routing and job ownership.
	#agentId: string | undefined;
	/** Registry recording this agent blocked on the user while a {@link waitForUser} dialog is open. */
	readonly #agentRegistry: AgentRegistryApi | undefined;
	/** Names `agent://` and `session://` mention chips: this session's agents, mesh peers, indexed session titles. */
	readonly mentionHost: MentionChipHost = {
		localAgentLabel: id => this.#agentRegistry?.get(id)?.displayName,
		peerTitle: pid => agentMesh()?.peer(pid)?.title,
		sessionTitle: lookupSessionTitle,
	};
	#agentKind: "main" | "sub" = "main";
	#scoutAllowedBySpawnPolicy = true;
	#providerSessionId: string | undefined;
	#freshProviderSessionId: string | undefined;
	/** OAuth account pools enforced on this session's key lookups; lifted on dispose. */
	#accountPoolScope: SessionAccountPoolScope | undefined;
	#inheritedProviderPromptCacheKey: string | undefined;
	/** Forced head-fold events so far (see {@link SessionToolsHost.forcedSeq}). */
	#forcedHeadSeq = 0;
	/** The latest fold not yet written to the branch; written when a primary model call sends it. */
	#unpersistedHead: HeadFold | undefined;
	/** The unwritten fold the model call in flight captured; written once that call goes out. */
	#inFlightFold: HeadFold | undefined;
	/**
	 * Sanctioned moves of every model's request prefix so far: forced events, transcript changes and
	 * message-layer rewrites. With {@link #modelPrefixEpochs}, the epoch the transforms that keep a sent
	 * form read ({@link sentFormEpochFor}).
	 */
	#prefixEpoch = 0;
	/** Sanctioned moves of one model's prefix ({@link cacheModelKey}): its head folds and provider latches. */
	readonly #modelPrefixEpochs = new Map<string, number>();
	/** {@link cacheModelKey} of the model a dispatched request awaits a reply from: its cache is being written. */
	#replyPendingFor: string | undefined;
	/** Whether a request of this session has settled; until then a startup change (tools, MCP servers) may fold. */
	#replySettled = false;
	/** {@link #persistedHeadFor}'s last answer, valid while the branch view is the same object of the same length (held weakly: it holds the transcript). */
	#persistedHeadMemo:
		| { branch: WeakRef<object>; length: number; key: string; head: PersistedHead | undefined }
		| undefined;
	/** The previous turn's `before_agent_start` system-prompt override, if it had one. */
	#lastTurnSystemPromptOverride: string[] | undefined;
	#autolearnCaptureAbortController: AbortController | undefined;
	#autolearnCaptureTask: Promise<void> | undefined;
	#isDisposed = false;
	#modelDiscoveryAbortController = new AbortController();
	/** Process-wide by default (double-spend safety across sessions); injectable for tests. */
	#resetCoordinator: CodexAutoRedeemCoordinator;
	/** Each turn stream may adopt a peer's confirmed reset once, not retry on it indefinitely. */
	#adoptedResetMarkers = new Map<string, number>();
	// Extension system
	#extensionRunner: ExtensionRunner | undefined = undefined;
	#getEvalPreludes: (() => readonly EvalPreludeDefinition[]) | undefined;
	#reconcileBrowserMcpFilter: AgentSessionConfig["reconcileBrowserMcpFilter"];
	#setMcpServerInstructionsSource: AgentSessionConfig["setMcpServerInstructionsSource"];
	#mcpNamespaces: MCPEvalNamespaceCatalog | undefined;
	#promptSkillsSource: readonly Skill[] | undefined;
	#promptSkills: readonly Skill[] = [];
	/**
	 * Backs `ctx.setInterval`/`setTimeout`/`clearTimer` for the runner-less
	 * command-context fallback (SDK embeddings with no extension runner). Lazily
	 * created; cleared on dispose alongside the runner's own timers (#5664).
	 */
	#fallbackExtensionTimers: ManagedTimers | undefined = undefined;
	#turnIndex = 0;
	#messageEndPersistenceTail: Promise<void> = Promise.resolve();
	#pendingMessageEndPersistence = new Map<string, Promise<void>>();
	#persistedMessageKeys: { anchor: string; keys: Set<string> } | undefined;
	readonly #promptPreludes = new WeakMap<AgentMessage, boolean>();

	// Custom commands (TypeScript slash commands)
	#customCommands: LoadedCustomCommand[] = [];
	/** MCP prompt commands (updated dynamically when prompts are loaded) */
	#mcpPromptCommands: LoadedCustomCommand[] = [];

	// Model registry for API key resolution
	#modelRegistry: ModelRegistry;
	/** Main thread only: spots streaming spawning tool calls so a subagent worker boots ahead of dispatch. */
	readonly #spawnSignal = isMainThread() ? new SubagentSpawnSignal() : undefined;
	/** Creation-time permission for switchSession to keep the current model when a target's saved model is unrestorable. */
	readonly #allowSessionModelFallback: boolean;
	readonly #disableModelFallback: boolean;
	/** Creation-time: false when the extension UI context cannot reach a human (ACP without form elicitation). */
	readonly #interactivePrompts: boolean;
	/** Newest usage reports, cached by fetchUsageReports. */
	#usageReports: UsageReport[] | undefined;
	#usageFallbackConfirmer: UsageFallbackConfirmer | undefined;
	#usagePreflightAbortControllers = new Set<AbortController>();
	/** Custom and MCP prompt commands still running; abort() cancels them. */
	#commandAbortControllers = new Set<AbortController>();
	#queuedMessageHoldEpoch = 0;
	#queuedMessageDrainHold: QueuedMessageCohort | undefined;
	#queueDrainPauseDepth = 0;
	#projectMoveInput?: PromiseWithResolvers<void>;
	#projectMoveWake?: () => void;
	#projectMoveScope?: { check(): void; adopt(paths: readonly ProjectPathMove[]): void };
	readonly #independentMoveWriter = new ProjectMoveWriter();
	#moveJobsHeld = false;
	#usagePreflightReadyForNextModelCall = false;
	#usagePreflightReadyModel: Model | undefined;
	#detachUsageBeforeQueueDequeue: (() => void) | undefined;
	#detachUsageBeforeModelCall: (() => void) | undefined;
	/** Claude account lane (`cred:<id>`/`key:<hash>`) that served the latest Anthropic request. */
	#anthropicSlowModeLane: string | undefined;
	/** `<lane>#<window>` of the wrap-up window this session already told the model about. */
	#anthropicWrapUpHinted: string | undefined;

	#transformContext: (messages: AgentMessage[], signal?: AbortSignal) => AgentMessage[] | Promise<AgentMessage[]>;
	#onPayload: SimpleStreamOptions["onPayload"] | undefined;
	#onResponse: SimpleStreamOptions["onResponse"] | undefined;
	/**
	 * Providers/models (`${provider}/${id}`) whose runtime context window has
	 * already been re-probed after their first successful inference this session,
	 * so a lazy-load local model (LM Studio JIT, llama.cpp cold start) is
	 * refreshed exactly once rather than on every response (#9001).
	 */
	#lazyContextRefreshed = new Set<string>();
	#onSseEvent: SimpleStreamOptions["onSseEvent"] | undefined;
	readonly #persistentThinking?: PersistentThinking;
	#sideStreamFn: StreamFn;
	/** Fresh tool slates for side turns that may read (`EphemeralTurnOptions.readTools`); shared with advisors. */
	readonly #sideTools: AdvisorToolFactory | undefined;
	readonly #sideToolContext: AgentSessionConfig["sideGetToolContext"];
	#disconnectOwnedMcpManager: (() => Promise<void>) | undefined;
	#reloadOwnedMcpServers: (() => Promise<MCPLoadResult | undefined>) | undefined;
	#projectScopeRefresher: (() => Promise<void>) | undefined;
	#projectScopeRefresh: Promise<void> = Promise.resolve();

	readonly #ttsr: TtsrCoordinator;
	readonly #stats: SessionStatsTracker;

	/** One-shot flag for expected internal plan-mode aborts. Approval actions may
	 *  abort the post-approval continuation before compaction, execution, or
	 *  manual refinement. Consumed inside `#handleAgentEvent` for the matching
	 *  `message_end` + `stopReason: "aborted"`; callers clear it in `finally` so
	 *  it cannot leak into later unrelated aborts. */
	#planInternalAbortPending = false;
	#pendingAbortErrorId?: number;

	#postPromptTasks = new Set<Promise<unknown>>();
	#postPromptTasksPromise: Promise<void> | undefined = undefined;
	#postPromptTasksResolve: (() => void) | undefined = undefined;
	#postPromptTasksAbortController = new AbortController();
	/**
	 * Cancels the current turn's pre-dispatch setup (memory-backend auto-recall and
	 * other awaited preparation in {@link #prepareAgentStart}) when {@link abort} runs.
	 * Bumping {@link #promptGeneration} only makes the cooperative `isCurrent()` checks
	 * return false; a blocking network recall cannot observe that until it resolves, so
	 * Esc would otherwise stall for the full recall timeout (issue #12668).
	 */
	#promptSetupAbortController: AbortController | undefined;
	/**
	 * Deferred UI/RPC MCP discovery still in flight (see `sdk.ts`). A turn waits on it,
	 * bounded, so its system prompt already carries the MCP routes and instructions;
	 * otherwise the prompt changes on the next turn and the provider prompt cache misses.
	 */
	#pendingMCPDiscovery: Promise<void> | (() => Promise<void>) | undefined;
	/** Whether a tool name belongs to an MCP server still in its startup connect (its mount is no change). */
	#mcpStartupMount: ((toolName: string) => boolean) | undefined;
	/**
	 * Startup-deferred extensions (see `startup-deferral.ts`): the loader binding
	 * them into this session, then its in-flight run once started. Submissions and
	 * turns await the run so the first request carries their tools and hooks.
	 */
	#deferredExtensionLoader: (() => Promise<void>) | undefined;
	#deferredExtensionLoad: Promise<void> | undefined;
	#activeAgentContinue: ActiveAgentContinue | undefined;
	#agentContinueSchedulerToken = 0;
	#pendingAgentContinueCount = 0;

	readonly #streamingEditGuard: StreamingEditGuard;
	readonly #loopGuards: LoopGuards;
	#promptInFlightCount = 0;
	/** Resolvers woken when the in-flight bracket drains or is reset (see {@link #waitOutAgentStartedRuns}). */
	readonly #inFlightDrainWaiters = new Set<() => void>();
	/**
	 * Brackets owned by a client-submitted prompt (`#prompt`) only: claimed
	 * synchronously at submission, before any dispatch preprocessing await, and
	 * released when the dispatched turn settles. Autonomous in-flight runs —
	 * IRC wakes (`#wakeForIrc`), idle yield injections, scheduler continuations,
	 * agent-initiated turns, auto-continues, queued-hidden drains — raise
	 * `#promptInFlightCount` but not this, so steer admission
	 * (`joinActiveTurn`), the dispatch-live park, and the defer-client drain
	 * gate can key on real client ownership: a steer must never inject into a
	 * run whose output the client has no prompt turn for (its events would be
	 * dropped by the ACP host).
	 */
	#clientPromptInFlightCount = 0;
	/**
	 * Raised when a client prompt's own run claims the agent; cleared when the
	 * client bracket drains. A run streaming while this is set counts as
	 * client-owned (retries and continuations inside the bracket stay steerable).
	 */
	#clientRunClaimed = false;
	/** Dialogs open and waiting for the user's answer; while any is, the computer turn is ended. */
	#userWaitCount = 0;
	/** Whether the open dialogs ended a prompt's computer turn, which goes on once they settle. */
	#userWaitEndedTurn = false;
	#inFlightEpoch = 0;
	#abortInProgress = false;
	/** Forced sends still unwinding, including while their pending agent_end is flushed. */
	#forcedQueuedMessageDeliveryCount = 0;
	/** In-flight {@link abort} calls (and {@link resume} interrupt handoffs); each settles after scheduling the turn that follows, which {@link waitForIdle} must observe. */
	#abortUnwinds = new Set<Promise<void>>();
	/** Submissions accepted by prompt()/promptCustomMessage()/sendCustomMessage() that have not
	 *  yet dispatched a turn, queued, or bailed. Preprocessing (manual-compaction wait, slash
	 *  commands, image normalization) runs before #promptInFlightCount is
	 *  incremented, so `isStreaming` alone cannot tell a host that a submission is admitted. */
	#admittedSubmissionCount = 0;
	#admittedSubmissionsSettled: PromiseWithResolvers<void> | undefined;
	/** Steers accepted but still being prepared (mentions, images) before they reach the agent queue. */
	readonly #preparingSteers = new Set<Promise<void>>();
	#promptGeneration = 0;
	// abort() can finish in a message_end listener before queued settle work runs.
	#activeAgentPromptGeneration = this.#promptGeneration;
	/**
	 * The {@link #promptGeneration} bumps a branch or tree navigation made: those move the history a live loop records
	 * into and replace no conversation, unlike every other bump (an abort, a new session, a switch).
	 */
	#historyMoves = 0;
	/** The latest transcript rebuild of a branch or tree navigation. */
	#historyRebuild: HistoryRebuild | undefined;
	/** Bumped by newSession()/switchSession() at the same point they clear the pending IRC/aside
	 *  queue (restored on a rolled-back switchSession()). A message-queueing call that spans an
	 *  await (image normalization) captures this before the await and checks
	 *  it again right before enqueueing into IrcBridge, so a record started for the outgoing
	 *  session cannot land in a different session's queue after the transition. Deliberately
	 *  distinct from #promptGeneration, which also changes on a plain abort() — asides must still
	 *  enqueue and fold/resume normally across an in-session interrupt, only a session identity
	 *  change should drop them. */
	#sessionGeneration = 0;
	/** Advances when a fresh transcript starts: `/clear` or `/new`. Resuming or reloading an
	 *  existing session keeps it: that conversation may still have a warm provider cache, so
	 *  prompt content snapshotted from disk (the workspace tree) must stay byte-stable for it. */
	#transcriptEpoch = 0;
	/** Latest `session_init` of the transcript the model calls ran on; `init` is null when it has none. */
	#sessionInit: { sessionFile: string | undefined; init: PersistedSessionInit | null } | undefined;
	/** Settles when switchSession commits or restores its previous generation on rollback.
	 *  newSession never rolls its generation back, so it does not delay stale aside/SDK calls. */
	#sessionGenerationSettled: Promise<void> | undefined;
	/** Readiness barrier for the outermost session/transcript transition, including all
	 *  hooks and rollback reconciliation, independently of when its generation settles. */
	#sessionTransitionSettled: Promise<void> | undefined;
	#resolveSessionTransition: (() => void) | undefined;
	#sessionTransitionDepth = 0;
	/** Root of this session's transition tree: transitions requested from outside any running one queue on it. */
	readonly #sessionTransitionRoot: SessionTransitionTurn = {
		parent: undefined,
		nested: new Set(),
		childTail: Promise.resolve(),
		released: false,
	};
	/** Transitions requested from outside and not yet released (queued, running, or awaiting nested ones). */
	#queuedSessionTransitions = 0;
	/** Each using declaration disposes one depth, so nested transitions reuse this token. */
	readonly #sessionTransitionScope: Disposable = {
		[Symbol.dispose]: () => {
			if (--this.#sessionTransitionDepth !== 0) return;
			const resolve = this.#resolveSessionTransition;
			this.#sessionTransitionSettled = undefined;
			this.#resolveSessionTransition = undefined;
			// Also after rollbacks: a hook may have started a kernel for the abandoned target.
			this.#eval.releaseStaleKernels();
			resolve?.();
			// Deliveries held while the transcript was swapped go to whichever session it settled on.
			this.yieldQueue.requestIdleFlush();
			this.#wakeForIrc(this.#irc.drainIdleWakes());
		},
	};
	#promptSequence = 0;
	#skippedPostTurnSpeculationCompletion: Promise<void> | undefined;
	#inFlightSettledCallbacks: Array<() => void | Promise<void>> = [];
	#sessionStopContinuationCount = 0;
	#sessionStopHookActive = false;
	readonly #secrets: SessionSecrets;

	get #obfuscator(): SecretObfuscator | undefined {
		return this.#secrets.obfuscator;
	}
	/** Last `skillful` value applied to this session; dedupes {@link setSkillful} and its setting watch. */
	#skillfulApplied = false;
	#checkpointState: CheckpointState | undefined = undefined;
	#pendingRewindReport: string | undefined = undefined;
	#lastCompletedRewind: CompletedRewindState | undefined = undefined;
	#rewoundToolResultIds = new Set<string>();
	#lastSuccessfulYieldToolCallId: string | undefined = undefined;
	/**
	 * Sticky across an in-flight prompt run: a successful `yield` makes the run
	 * terminal for execution purposes, so any trailing empty/aborted assistant
	 * stop must NOT trigger empty-stop/unexpected-stop/compaction continuations.
	 * Cleared before every new prompt turn so the next turn evaluates cleanly.
	 */
	#yieldTerminationPending = false;
	#synchronouslyTerminatedYieldToolCallIds = new Set<string>();
	#providerSessionState = new Map<string, ProviderSessionState>();
	/** Sessions a model switch took out of `#providerSessionState` and has not closed yet, with their keys. */
	#retiredProviderSessions = new Map<ProviderSessionState, string>();
	/**
	 * Retired sessions of switches no model call has followed yet, with the model they served. A switch
	 * is committed by the next model call: switching back before it puts them back untouched, the call
	 * closes the rest once its run ends.
	 */
	#parkedProviderSessions = new Map<ProviderSessionState, Model>();
	/**
	 * Model and thinking selection the inherited prompt-cache key's prefix was last sent with, captured
	 * when the first change since the last model call lands. The next call drops the key only if it
	 * goes out with a different shape.
	 */
	#inheritedKeyShape: string | undefined;
	readonly #cacheWarmer: CacheWarmer | undefined;
	/** Transcript the warmer was last armed for: its confirmed entry describes no other transcript. */
	#promptCacheArmSessionId: string | undefined;
	/** Each armed main-loop request's dispatch hook, keyed by the context it was armed with. */
	readonly #promptCacheDispatch = new WeakMap<Context, () => void>();
	/** {@link #branchPromptCacheObservation}'s fold of the current branch view. */
	#branchPromptCacheScan: BranchPromptCacheScan | undefined;
	#hindsightSessionState: HindsightSessionState | undefined = undefined;
	readonly #memory: SessionMemory;
	/** The primary request's admission, retained across later hooks and asynchronous payload construction. */
	#primaryMemoryRequestReady: (() => void) | undefined;
	readonly rawSseDebugBuffer: RawSseDebugBuffer;
	/** The main loop's provider request in flight, traced for the transcript's connection line. */
	readonly requests = new RequestMonitor();

	/** The captured raw provider stream as text (`/debug dump`, the report bundle). */
	async rawSseText(): Promise<string> {
		return this.rawSseDebugBuffer.toRawText();
	}

	#resetPromptMaintenanceState(): void {
		this.#recovery.resetForNewPrompt();
		this.#maintenance.resetForNewPrompt();
		this.#yieldTerminationPending = false;
	}

	#acquirePowerAssertion(): void {
		if (isBunTestRuntime()) return;
		if (this.#powerAssertion) return;
		const options = powerAssertionOptions(cfgPowerSleepPrevention.get(this.settings));
		if (!options) return;
		this.#powerAssertion = startPowerAssertion(options);
	}

	#releasePowerAssertion(): void {
		const assertion = this.#powerAssertion;
		this.#powerAssertion = undefined;
		if (!assertion) return;
		try {
			assertion.stop();
		} catch (error) {
			logger.warn("Failed to release power assertion", { error: String(error) });
		}
	}

	/** Suspend turn-scoped sleep prevention only once the agent has actually parked. */
	#onAgentPauseChange(paused: boolean): void {
		this.#projectMoveWake?.();
		if (paused) {
			this.#releasePowerAssertion();
			this.#endComputerTurn();
		} else if (this.#promptInFlightCount > 0) {
			this.#acquirePowerAssertion();
			this.#resumeComputerTurn();
		}
	}

	#beginInFlight(): number {
		this.#promptInFlightCount++;
		if (this.#promptInFlightCount === 1) {
			this.#acquirePowerAssertion();
			this.#beginComputerTurn();
		}
		return this.#inFlightEpoch;
	}

	#endInFlight(epoch: number, onSettled?: () => void | Promise<void>): void {
		if (onSettled) this.#inFlightSettledCallbacks.push(onSettled);
		// Abort has already taken an earlier epoch's bracket out of the count, so its late finalizer leaves the
		// count to a newer turn; with none in flight it still settles, since a turn begun while abort() was
		// finishing has its bracket reset by it and ends here.
		if (epoch === this.#inFlightEpoch) this.#promptInFlightCount = Math.max(0, this.#promptInFlightCount - 1);
		if (this.#promptInFlightCount !== 0) return;
		this.yieldQueue.requestIdleFlush();
		this.#releasePowerAssertion();
		this.#endComputerTurn();
		// The prompt can unwind before abort() reaches its own idle barrier. Once the core loop is
		// idle its claimed inputs have been restored, so promote forced follow-ups before the drain.
		if (this.#forcedQueuedMessageDeliveryCount > 0) this.#promoteForcedFollowUps();
		// The in-flight bracket drained: wake steers parked on a dispatch that
		// settled without ever going live (setup failure, abort, disposal) —
		// they re-check liveness and keep their content.
		this.#wakeDispatchLiveWaiters();
		this.#wakeInFlightDrainWaiters();
		this.#flushExcludedRows();
		this.#settleInFlight();
	}

	#wakeInFlightDrainWaiters(): void {
		this.#projectMoveWake?.();
		for (const wake of this.#inFlightDrainWaiters) wake();
		this.#inFlightDrainWaiters.clear();
	}

	/**
	 * Parks a prompt that asked for a turn of its own while only agent-started work streams (an
	 * IRC wake, a background delivery, a continuation), so it takes the next turn instead of
	 * failing busy. Returns at once while another client prompt is in flight: that stays busy.
	 */
	async #waitOutAgentStartedRuns(): Promise<void> {
		while (this.isStreaming && this.#clientPromptInFlightCount <= 1 && !this.#isDisposed) {
			// Agent activity outside any in-flight bracket has no drain to wake on.
			if (this.#promptInFlightCount === 0) {
				await this.agent.waitForIdle();
				continue;
			}
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#inFlightDrainWaiters.add(resolve);
			await promise;
		}
	}

	/** Run settle callbacks, then drain stranded input; the open run is re-checked once both are done. */
	#settleInFlight(): void {
		if (this.#inFlightSettledCallbacks.length === 0) {
			this.#drainStrandedQueuedMessages();
			this.#scheduleRunCheck();
			return;
		}
		this.#settleCallbackFlushes++;
		void this.#flushInFlightSettledCallbacks().finally(() => {
			this.#settleCallbackFlushes--;
			this.#drainStrandedQueuedMessages();
			this.#scheduleRunCheck();
		});
	}

	/**
	 * Runs `dialog`, which waits for the user's answer (`ask`, a tool approval, an extension prompt), with the
	 * computer turn ended, so an unattended Mac sleeps and locks on its own timer rather than showing the pending
	 * question. Once the last open dialog settles, if a prompt is still in flight, the turn goes on: the run still active
	 * in it (a dialog can be that run's control confirmation) and later runs hold the display again. While it is open,
	 * the agent counts as blocked on the user ({@link USER_AWAIT_ID}), so a peer's wait for its reply ends.
	 */
	async waitForUser<T>(dialog: () => Promise<T>): Promise<T> {
		if (this.#userWaitCount++ === 0) {
			this.#userWaitEndedTurn = this.#promptInFlightCount > 0;
			this.#endComputerTurn();
		}
		const releaseUserHold = this.#agentId
			? this.#agentRegistry?.awaits.hold(this.#agentId, [USER_AWAIT_ID], { interruptible: false })
			: undefined;
		try {
			return await dialog();
		} finally {
			releaseUserHold?.();
			if (--this.#userWaitCount === 0 && this.#promptInFlightCount > 0) {
				if (!this.#userWaitEndedTurn) this.#beginComputerTurn();
				else this.#resumeComputerTurn();
			}
		}
	}

	/**
	 * Computer runs keep the display awake until {@link #endComputerTurn}. Only a top-level session marks turns: a
	 * subagent's turn can end mid-way through its parent's, so its runs keep the native grace period instead.
	 */
	#beginComputerTurn(): void {
		if (this.#agentKind !== "main" || this.#userWaitCount > 0) return;
		beginComputerTurnForOwner(this.#eval.getKernelOwnerId());
	}

	/** Continues a turn whose display hold a dialog or pause released, re-holding the display for its active run. */
	#resumeComputerTurn(): void {
		if (this.#agentKind !== "main" || this.#userWaitCount > 0) return;
		resumeComputerTurnForOwner(this.#eval.getKernelOwnerId());
	}

	#endComputerTurn(): void {
		if (this.#agentKind !== "main") return;
		endComputerTurnForOwner(this.#eval.getKernelOwnerId());
	}

	async #flushInFlightSettledCallbacks(): Promise<void> {
		const callbacks = this.#inFlightSettledCallbacks;
		this.#inFlightSettledCallbacks = [];
		for (const callback of callbacks) {
			try {
				await callback();
			} catch (error) {
				logger.warn("In-flight settle callback failed", { error: String(error) });
			}
		}
	}

	/** A steer/follow-up can land after the agent loop's final queue poll, or
	 *  after an abort stops an auto-continued queued turn. In both cases the
	 *  agent-core queue still owns the message, but no loop is left to poll it.
	 *  Runs whenever the session settles; the guard makes it a no-op when the
	 *  queue was consumed normally or a new turn already started. */
	#drainStrandedQueuedMessages(): void {
		if (this.#abortInProgress) return;
		// Session transitions (newSession/`/new`, compact, model-switch, session-switch,
		// dispose) call #disconnectFromAgent() BEFORE `await abort()`, so abort's own
		// finally lands here with no listener attached. Auto-resuming now would snapshot
		// the still-old context (the transition hasn't reached agent.reset() yet), start a
		// stale provider turn that races the reset, and — once reconnected — append its
		// output to the fresh session (issue #5800). A disconnected session never owns the
		// queue: the transition does. newSession/switchSession drop the queue (reset /
		// clearAllQueues), so nothing survives; compaction preserves it and re-drains itself
		// after #reconnectToAgent (see compact()'s finally); an explicit prompt flushes it
		// in every case.
		if (this.#unsubscribeAgent === undefined) return;
		// A concern steered into a resumed streaming run after a user interrupt can
		// strand at the turn tail (steered past the loop's final boundary poll). While
		// that interrupt's suppression is still in effect, reclaim such advisor steers
		// as visible advice once idle — mirroring abort's #extractInterruptedQueuedMessages —
		// so they neither auto-resume the run the user stopped (a non-empty steer queue
		// otherwise bypasses the latch in #canAutoContinueForFollowUp) nor linger to
		// flush at the next prompt. Real user steers/follow-ups are left untouched.
		if (this.#advisors.autoResumeSuppressed && !this.isStreaming) {
			for (const card of this.#extractQueuedAdvisorCards()) {
				this.#preserveAdvisorCard(card);
			}
		}
		this.#scheduleQueuedMessageDrain();
		this.#resumeStrandedIrcAsides();
	}

	/** IRC records that arrive after the loop's final aside poll — or while an abort skipped that
	 *  poll — land in pending IRC queues with no loop left to drain them; the queued-message drain's
	 *  gate (#queuedInputDrainable()) does not count peer IRC interrupts. Once idle, wake a turn so
	 *  the agent responds to the peer. Skip only when a queued steer/follow-up will itself drive a
	 *  resume turn whose aside poll already consumes these (no double-wake). */
	#resumeStrandedIrcAsides(): void {
		if (this.#queueDrainPauseDepth > 0 || this.#isDisposed || this.isStreaming || !this.#irc.hasPending()) {
			return;
		}
		// A pooled yield contract means a pool turn owns this worker (installed,
		// dispatching, or dispatch-imminent). Waking here would either emit keyed
		// yields against its items or re-queue into the deferral path forever, so
		// leave the records pending until the contract clears.
		if (this.#workPoolYieldItems.length > 0) {
			return;
		}
		// Session transitions call #disconnectFromAgent() BEFORE `await abort()`, and only bump
		// #sessionGeneration/clear the IRC queue several awaits later once they reach agent.reset().
		// A normalization await that resolves in that gap sees an unchanged generation and an idle,
		// non-streaming session, so without this guard it would wake/refresh into the still-old context
		// and race the transition's own reset — same rationale as #drainStrandedQueuedMessages.
		if (this.#unsubscribeAgent === undefined) return;
		// After a refused run, asides without authority wait for the next explicit request with the input the refusal
		// withheld, also out of a turn a queued follow-up or a peer's IRC message starts. Peer IRC records keep their wake.
		if (this.#refusalInForce()) {
			for (const record of this.#irc.takeUnauthorizedAsides()) this.agent.followUp(record);
			this.#withholdUnauthorizedQueuedInput();
			if (!this.#irc.hasPending()) return;
		}
		if (this.#canAutoContinueForFollowUp() && this.agent.hasDeliverableQueuedMessages()) return;
		// Parked and windowed wake records resume alongside ordinary stranded asides;
		// they were already decided wake-intended when queued.
		const records = [...this.#irc.drainDeferredWakes(), ...this.#irc.drainPending(), ...this.#irc.drainIdleWakes()];
		if (this.#planModeState?.enabled) {
			// Plan mode: fold stranded IRC asides into context without waking an
			// autonomous turn. Convergence to ask/resolve stays user-driven.
			this.#recordWithoutTurn(records);
			return;
		}
		if (this.#advisors.autoResumeSuppressed) {
			// A user interrupt is still in effect (it reclaimed advisor cards, and an
			// editor-restoring one recorded the visible agent work it withdrew, to keep the run
			// the user stopped from auto-resuming). Only a real peer IRC message justifies waking a fresh
			// turn here; extension/user asides fold into context like the plan-mode branch above,
			// staying user-driven until the next deliberate prompt.
			const wake: AgentMessage[] = [];
			const fold: AgentMessage[] = [];
			for (const record of records) {
				if (record.role === "custom" && record.customType === "irc:incoming") wake.push(record);
				else fold.push(record);
			}
			this.#recordWithoutTurn(fold);
			if (wake.length > 0) this.#wakeForIrc(wake);
			return;
		}
		this.#wakeForIrc(records);
	}

	/** Append messages to the transcript without starting a turn; the next turn sends them to the
	 *  model. Used for stranded IRC/extension asides (the plan-mode and post-interrupt fold branches
	 *  of #resumeStrandedIrcAsides), advisor cards, and messages an interrupt records. All records
	 *  (custom and non-custom alike) route through emitExternalEvent so message_end both appends to
	 *  context and notifies event listeners — #persistMessageEnd handles custom-role persistence
	 *  (sessionManager.appendCustomMessageEntry) from that event, and a displayable custom aside that
	 *  went stranded mid-stream gets the message_end its sender's rebuild-skip decision expects
	 *  (extension-ui-controller's #applyCustomMessageDisplay), matching IrcBridge.flushPending(). */
	#recordWithoutTurn(records: readonly AgentMessage[]): void {
		// A record kept without a send is consumed: it carries no release of its own.
		this.#hold.consume(records);
		for (const record of records) {
			this.agent.emitExternalEvent({ type: "message_start", message: record });
			this.agent.emitExternalEvent({ type: "message_end", message: record });
		}
	}

	/** Draw and save the rows kept out of context that a live run queued (see {@link #pendingExcludedRows}). */
	#flushExcludedRows(): void {
		if (this.#pendingExcludedRows.length === 0) return;
		const connected = this.#unsubscribeAgent !== undefined;
		// Rows land only at a turn boundary: mid-stream, their message_start would replace the live stream message.
		if (connected && this.agent.state.isStreaming) return;
		const rows = this.#pendingExcludedRows;
		this.#pendingExcludedRows = [];
		if (connected) {
			this.#recordWithoutTurn(rows);
			return;
		}
		// Disposal detaches last, after its drain: a row still queued then goes with the session.
		if (this.#isDisposed) return;
		// A transition (/new, a switch, /compact) disconnects before it aborts the run, so no handler would save
		// or draw these events: record them directly in the transcript they were sent to, as bash rows are, so a
		// transition that keeps it (compaction, a rolled-back switch) still shows them.
		for (const row of rows) {
			this.agent.appendMessage(row);
			const entryId = this.sessionManager.appendCustomMessageEntry(
				row.customType,
				row.content,
				row.display,
				row.details,
				row.attribution,
				row.timestamp,
				true,
			);
			markSessionEntry(row, entryId);
			this.#rekeyHeldRecord(row, entryId);
		}
	}

	/** Re-validates a #sessionGeneration snapshot captured before an aside/SDK call's await.
	 *  A mismatch alone does not mean the record's source session is gone —
	 *  switchSession() restores the exact prior generation on rollback — so wait out any in-flight
	 *  generation change (#sessionGenerationSettled) and recheck rather than discarding immediately.
	 *  Returns true when the caller should drop its record (no in-flight transition to wait for, or
	 *  the generation is still different once one settles); false once the generation matches again. */
	async #sessionGenerationChanged(sessionGeneration: number): Promise<boolean> {
		while (this.#sessionGeneration !== sessionGeneration) {
			const settled = this.#sessionGenerationSettled;
			if (!settled) return true;
			await settled;
		}
		return false;
	}

	/** Wake a turn for incoming IRC — idle delivery and stranded-aside resume both route here. The
	 *  records wait out the idle delivery window, whose close starts one turn for them and whatever
	 *  else was delivered meanwhile ({@link #closeIdleDeliveryWindow}). */
	#wakeForIrc(records: AgentMessage[]): void {
		if (records.length === 0) return;
		// Records that cannot start a turn now (queue drains paused, the assignment not yet prompted) route at once.
		if (this.#queueDrainPauseDepth > 0 || this.#ircAwaitingAssignment) {
			this.#startIrcWake(records);
			return;
		}
		this.#irc.queueIdleWake(records);
		this.#openIdleDeliveryWindow();
		this.#notifyWakeState();
	}

	/**
	 * Opens the idle delivery window unless one is open. Deliveries queued before it closes start
	 * one turn between them ({@link #closeIdleDeliveryWindow}) instead of one turn each.
	 */
	#openIdleDeliveryWindow(): void {
		// A window cancelled with the post-prompt tasks may not have run its skip yet: open a fresh one.
		if (this.#idleDeliveryWindow && !this.#idleDeliveryWindow.aborted) return;
		const window = this.#postPromptTasksAbortController.signal;
		this.#idleDeliveryWindow = window;
		const skip = (): void => {
			// A newer window delivers what this one held.
			if (this.#idleDeliveryWindow !== undefined && this.#idleDeliveryWindow !== window) return;
			this.#idleDeliveryWindow = undefined;
			// Held IRC wakes stay queued for the stranded-aside resume; abort re-requests the yield flush.
			this.#idleYieldFlush = undefined;
			this.yieldQueue.cancelIdleFlushScheduling();
		};
		this.#schedulePostPromptTask(
			async signal => {
				if (this.#idleDeliveryWindow === window) this.#idleDeliveryWindow = undefined;
				// Wait for compaction to replace history and reconnect persistence before delivering.
				const contextReplacement = this.#maintenance.waitForContextReplacement();
				if (contextReplacement) {
					try {
						await untilAborted(signal, contextReplacement);
					} catch {
						skip();
						return;
					}
				}
				await this.#closeIdleDeliveryWindow();
			},
			{ delayMs: IDLE_DELIVERY_WINDOW_MS, onSkip: skip, afterRefusal: "own" },
		);
	}

	/**
	 * Closes the idle delivery window: held IRC wakes start a turn that takes the queued yield
	 * deliveries along; without any, or when the wake starts no turn, the yield queue's idle
	 * flush starts it. Input admitted meanwhile goes first instead: its prompt takes everything
	 * along ({@link #foldIdleDeliveriesIntoPrompt}), and what it leaves is delivered once it settles.
	 * An abort in progress goes first too: the drain it starts takes the input released for it.
	 */
	async #closeIdleDeliveryWindow(): Promise<void> {
		const flushYield = this.#idleYieldFlush;
		this.#idleYieldFlush = undefined;
		if (this.hasAdmittedSubmission) {
			if (flushYield) this.yieldQueue.cancelIdleFlushScheduling();
			void this.waitForAdmittedSubmissions().then(() => {
				this.#resumeStrandedIrcAsides();
				this.yieldQueue.requestIdleFlush();
			});
			return;
		}
		const wakes = this.#irc.drainIdleWakes();
		if (wakes.length > 0 && this.#startIrcWake(wakes)) {
			// Deliveries the wake turn leaves behind are re-requested once its in-flight bracket ends.
			if (flushYield) this.yieldQueue.cancelIdleFlushScheduling();
			return;
		}
		await flushYield?.();
	}

	/**
	 * While a driven run holds wakes, its monitor would take a turn's answer as the run's
	 * result: park non-parent messages for a turn of their own. Returns the records left.
	 */
	#parkHeldPeerWakes(records: AgentMessage[]): AgentMessage[] {
		if (this.#ircWakeHolds === 0) return records;
		const held = records.filter(record => this.#irc.isPeerMessage(record));
		if (held.length === 0) return records;
		this.#irc.queueDeferredWake(held);
		return records.filter(record => !this.#irc.isPeerMessage(record));
	}

	/**
	 * A prompt starting during the idle delivery window takes what the window holds along, as
	 * the window's turn would have: IRC wakes with the other pending IRC, minus what that turn
	 * would park (everything under a pooled contract, peer messages under a wake hold), then the
	 * queued background deliveries.
	 */
	#foldIdleDeliveriesIntoPrompt(): void {
		const wakes = this.#irc.drainIdleWakes();
		if (this.#workPoolYieldItems.length > 0) this.#irc.queueDeferredWake(wakes);
		else this.#irc.queueAside(this.#parkHeldPeerWakes(wakes));
		// Under a refusal, pending records without authority are held input: they wait, held, for the next explicit
		// request's carry instead of entering the transcript ahead of this prompt.
		if (this.#refusalInForce()) {
			const pending = this.#irc.drainPending();
			this.#irc.returnDrained(pending.filter(record => this.#authorizedInput.has(record)));
			const held = pending.filter(record => !this.#authorizedInput.has(record));
			if (held.length > 0) this.#irc.returnDrained(held, this.#hold.generation);
		}
		this.#irc.flushPending();
		const delivery = this.yieldQueue.takeIdle();
		if (delivery.messages.length === 0) return;
		this.#recordWithoutTurn(this.#withPreludeGuide(delivery.messages));
		delivery.commit();
	}

	/** A background job may have made a prelude's first call: its guide rides the job's delivery. */
	#withPreludeGuide(delivered: AgentMessage[]): AgentMessage[] {
		const guide = this.#tools.takeEvalPreludeGuide();
		return guide ? [...delivered, guide] : delivered;
	}

	/** Fire-and-forget wake turn for IRC records whose idle delivery window closed. Wrapped in
	 *  #beginInFlight/#endInFlight so the turn is tracked and its settle re-drains anything that
	 *  stranded during it. Park follow-ups held by a user interrupt so the wake turn's loop does
	 *  not consume them. Restore them afterwards; the interrupt still suppresses their auto-resume.
	 *  Returns whether the wake dispatches: false when it parked or deferred the records instead. */
	#startIrcWake(wakeRecords: AgentMessage[]): boolean {
		if (this.#queueDrainPauseDepth > 0) {
			this.#irc.queueAside(wakeRecords);
			return false;
		}
		// The owner has not prompted the assignment yet: a wake turn now would run on the
		// system prompt alone and the assignment would then lose the prompt race (#17587).
		// Parent records ride the first prompt's turn (#promptWithMessage flushes asides);
		// a peer's keep a wake turn of their own once that run allows it, as under a hold.
		if (this.#ircAwaitingAssignment) {
			for (const record of wakeRecords) {
				if (this.#irc.isPeerMessage(record)) this.#irc.queueDeferredWake([record]);
				else this.#irc.queueAside([record]);
			}
			return false;
		}
		// Compaction replaces history without this wake owning the turn. Wait without
		// claiming the session, then decide afresh; the records remain in this closure.
		const contextReplacement = this.#maintenance.waitForContextReplacement();
		if (contextReplacement) {
			const promptGeneration = this.#promptGeneration;
			const sessionGeneration = this.#sessionGeneration;
			this.#ircWakesAwaitingCompaction++;
			this.#notifyWakeState();
			void contextReplacement
				.then(async () => {
					// A transition (/new, /clear, a switch) aborts long before it replaces the transcript, so
					// let it settle first: only then does the session generation say which transcript is live.
					if (this.isSessionTransitioning) await this.waitForSessionTransition();
					// The transcript these records were sent to was replaced (/new, /clear, a switch): drop them with it.
					if (
						this.#sessionGeneration !== sessionGeneration &&
						(await this.#sessionGenerationChanged(sessionGeneration))
					) {
						return;
					}
					if (this.#isDisposed) return;
					if (this.hasAdmittedSubmission) {
						// Input admitted during the compaction goes first. Prompt setup folds pending IRC
						// into its turn; whatever is still pending once it settles wakes as usual.
						this.#irc.queueAside(wakeRecords);
						await this.waitForAdmittedSubmissions();
						this.#resumeStrandedIrcAsides();
						return;
					}
					if (this.#promptGeneration !== promptGeneration) {
						// An abort during the wait never saw this wake start, so it does not cancel it: the records
						// take the stranded-aside path, which wakes for IRC messages as a delivery right after the
						// abort would, and folds other asides while the user's interrupt holds.
						this.#irc.queueAside(wakeRecords);
						this.#resumeStrandedIrcAsides();
						return;
					}
					this.#startIrcWake(wakeRecords);
				})
				.catch(error => logger.warn("IRC wake after compaction failed", { error }))
				.finally(() => {
					this.#ircWakesAwaitingCompaction--;
					this.#notifyWakeState();
				});
			return false;
		}
		const records = this.#parkHeldPeerWakes(wakeRecords);
		if (records.length === 0) return false;
		// Park only a *blocked* follow-up (one a user interrupt is intentionally holding); an
		// already-resumable follow-up can ride the wake turn normally without reordering.
		const parkedFollowUps =
			this.agent.peekSteeringQueue().length === 0 &&
			this.agent.peekFollowUpQueue().length > 0 &&
			!this.#canAutoContinueForFollowUp()
				? [...this.agent.peekFollowUpQueue()]
				: [];
		const parkedQueueDrainHold = parkedFollowUps.length > 0 ? this.#queuedMessageDrainHold : undefined;
		if (parkedFollowUps.length > 0) {
			this.#holdQueuedMessages(parkedFollowUps);
			this.agent.replaceQueues([...this.agent.peekSteeringQueue()], [], "pending");
			if (parkedQueueDrainHold) this.#queuedMessageDrainHold = undefined;
		}
		// The wake observer is attached only once prompt ownership is won below: a
		// deferred wake runs no turn, so observing it would capture the next
		// turn's yield/output and relay it as this wake's reply.
		let observation: TurnObservation | undefined;
		this.#resetPromptMaintenanceState();
		// Capture the generation before the wake so its post-prompt recovery wait
		// bails the instant an abort (which bumps #promptGeneration) supersedes
		// this wake — otherwise the wait would follow a successor turn (a queued
		// follow-up or another stranded IRC wake started by abort cleanup),
		// delaying the observation's finish and mis-attributing the successor's RPC
		// progress to this now-dead wake monitor.
		const generation = this.#promptGeneration;
		const inFlightEpoch = this.#beginInFlight();
		let turnError: unknown;
		let delivery: IdleDelivery | undefined;
		let wake = records;
		let ranNoTurn = false;
		// A pooled-turn yield transition (item-set mutation + prompt rebuild) may be
		// in flight when the wake lands. Starting the turn on the stale prompt would
		// advertise one yield schema while the runtime enforces the other, so join
		// the transition before building the turn from a consistent contract.
		void this.whenWorkPoolYieldSettled()
			.then(() => {
				// Synchronous ownership check, atomic with the dispatch below:
				// agent.prompt() claims streaming with no await in between, and the
				// yield contract above mutates synchronously, so no install can
				// interleave here.
				if (this.#workPoolYieldItems.length > 0) {
					// A pooled turn owns this worker (installed, running, or
					// dispatch-imminent): park wake-intended records where pooled
					// turns cannot flush them, for a monitored wake after clearing.
					// Flushing them as ordinary asides would feed them to the batch
					// with no observer to reply to the sender.
					this.#irc.queueDeferredWake(records);
					logger.debug("IRC wake turn parked while pooled");
					return;
				}
				if (this.agent.state.isStreaming) {
					this.#irc.queueAside(records);
					logger.debug("IRC wake turn deferred behind the running turn");
					return;
				}
				// A transition swaps the transcript under the agent: the wake waits for its end, as the yield queue's
				// deliveries do, so no request is built from the transcript it leaves ({@link #sessionTransitionScope}).
				if (this.isSessionTransitioning) {
					this.#irc.queueIdleWake(records);
					return;
				}
				// After a refused run the wake carries only its records with authority; the others wait with the input the
				// refusal withheld.
				wake = this.#ownBatchForRunStart(records);
				if (wake.length === 0) return;
				// An explicit aside in this wake carries what refusals up to its stamp held, after it in the same request.
				const carrier = this.#hold.carrierGeneration(wake, new Set(this.#pendingCarry.keys()));
				if (carrier !== undefined) this.#releaseHeld(carrier);
				const additions = carrier === undefined ? [] : this.#takeHeldAdditions(carrier);
				observation = this.#startTurnObservation(wake);
				// Background deliveries queued meanwhile ride this turn instead of starting the next one.
				delivery = this.yieldQueue.takeIdle();
				const delivered = delivery.messages;
				this.#requestAuthority = wake.some(message => this.#authorizedInput.has(message));
				const guided = this.#withPreludeGuide(delivered);
				const idle = !this.agent.state.isStreaming;
				const run = this.agent.prompt([...wake, ...additions, ...guided]);
				// The wake's own records and deliveries, recorded as its run starts: a refusal of that run touches them.
				if (!this.agent.state.isStreaming) {
					ranNoTurn = true;
					this.#holdCarryAgain();
				} else if (idle) this.#unacceptedPromptInput = new Set([...wake, ...guided]);
				return run;
			})
			.catch(error => {
				// The loop commits its prompt messages as it starts: deliveries of a turn that never started are not sent.
				if (error instanceof AgentBusyError) {
					// Lost the prompt race after passing the checks above. The deliveries go back to their own queue,
					// unrecorded and in order: the running turn's next step takes them, or the idle flush this wake's
					// in-flight bracket requests as it ends. An ordinary running turn takes the wake as asides, but a
					// pooled turn must not flush it, so park it instead.
					delivery?.restore();
					if (this.#workPoolYieldItems.length > 0) {
						this.#irc.queueDeferredWake(wake);
						logger.debug("IRC wake turn parked while pooled");
					} else {
						this.#irc.queueAside(wake);
						logger.debug("IRC wake turn deferred behind the running turn");
					}
					return;
				}
				// A turn that failed to start returns its receipted deliveries to their senders. Its records and the
				// deliveries no sender sends again go into the transcript without a turn, as the stranded-aside fold records
				// what no turn takes ({@link #resumeStrandedIrcAsides}): queued again, they would only wake another start
				// that fails the same way.
				const unsent =
					delivery?.takeReceiptless(error instanceof Error ? error : new Error(callbackFailureText(error))) ?? [];
				this.#recordWithoutTurn(ranNoTurn ? [...wake, ...unsent] : unsent);
				turnError = error;
				logger.warn("IRC wake turn failed", { error });
			})
			.finally(async () => {
				try {
					await this.#waitForPostPromptRecovery(generation);
				} catch (error) {
					turnError ??= error;
					logger.warn("IRC wake turn recovery failed", { error: String(error) });
				}
				if (parkedFollowUps.length > 0) {
					this.agent.replaceQueues(
						[...this.agent.peekSteeringQueue()],
						[...this.#releaseHeldQueuedMessages(parkedFollowUps), ...this.agent.peekFollowUpQueue()],
						"pending",
					);
					if (parkedQueueDrainHold) this.#settleQueuedMessageHold(parkedQueueDrainHold, true);
				}
				// Release the in-flight bracket BEFORE settling owned async work.
				this.#endInFlight(inFlightEpoch);
				await this.#finishTurnObservation(observation, turnError);
			});
		return true;
	}

	/**
	 * Starts the installed turn observer (the task executor's subagent run monitor)
	 * for a turn about to run. At most one observation is open per session, so a
	 * turn's `yield` is never seen by two monitors.
	 *
	 * An open observation whose turn has ended is only waiting for owned async work
	 * (see {@link #finishTurnObservation}). A new wake or user prompt supersedes it:
	 * it is finalized now with its own turn's outcome, and the new turn gets a fresh
	 * monitor. Later async-result continuations then belong to the new turn. An
	 * observation whose turn is still running means the caller is about to lose the
	 * prompt race (AgentBusyError), so nothing is started.
	 */
	#startTurnObservation(records: AgentMessage[]): TurnObservation | undefined {
		// A task executor monitor drives this session's run ({@link ownContinuations}) and already watches every turn
		// in it, whatever starts the turn (a continuation, an idle delivery, a user prompt, an IRC wake): observed here
		// too, its `yield` would also reach the parent as a second job (`<id>-2`).
		if (this.#continuationOwners > 0) return undefined;
		const open = this.#openTurnObservation;
		if (open) {
			if (!open.turnEnded) return undefined;
			void this.#closeTurnObservation(open);
		}
		let finish: TurnObservation["finish"] | undefined;
		try {
			finish = this.#ircWakeTurnObserver?.(records);
		} catch (error) {
			logger.warn("Turn observer failed to start", { error });
		}
		if (!finish) return undefined;
		const observation: TurnObservation = {
			finish,
			turnEnded: false,
			closed: false,
			turnError: undefined,
			settled: Promise.withResolvers<void>(),
		};
		this.#openTurnObservation = observation;
		this.#unsettledTurnObservations.add(observation.settled.promise);
		return observation;
	}

	/**
	 * Finishes a turn observation once the turn's run has ended.
	 * Call only after the turn released its in-flight bracket: the run cannot
	 * end inside it, and the bracket withholds the yield-queue's idle flush that
	 * delivers the results the run waits on (robomp review on #13703).
	 *
	 * The run outlives the turn while background work or child agents can resume
	 * it: the async-result continuation is where the agent may finally yield.
	 * Keeping the observer attached across that pause lets the monitor still see
	 * the eventual yield — finishing first would unsubscribe it and the completion
	 * would dead-letter with no parent-owned job and no refreshed artifact
	 * (#11564). Finishes immediately when nothing can resume the run; an interrupt
	 * ends the run normally. A newer turn may close the observation first (see
	 * {@link #startTurnObservation}).
	 */
	async #finishTurnObservation(observation: TurnObservation | undefined, turnError: unknown): Promise<void> {
		if (!observation) return;
		observation.turnEnded = true;
		observation.turnError = turnError;
		try {
			await this.waitForRunEnd();
		} catch (error) {
			logger.warn("Turn observation run-end wait failed", { error: String(error) });
		}
		await this.#closeTurnObservation(observation);
	}

	/** Runs an observation's finish exactly once; the observer detaches synchronously before the first await. */
	async #closeTurnObservation(observation: TurnObservation): Promise<void> {
		if (observation.closed) return;
		observation.closed = true;
		if (this.#openTurnObservation === observation) this.#openTurnObservation = undefined;
		try {
			await observation.finish(observation.turnError);
		} catch (error) {
			logger.warn("Turn observer failed to finish", { error });
		}
		this.#unsettledTurnObservations.delete(observation.settled.promise);
		observation.settled.resolve();
	}

	/** Remove advisor concern/blocker cards from the agent-core steer/follow-up
	 *  queues and return them. Used by the stranded-queue drain while a user interrupt is
	 *  in effect, so an advisor card steered in after the user stopped cannot auto-resume
	 *  the run, and by the advisor host to drop queued cards at a conversation boundary;
	 *  real user follow-ups stay queued. (The abort path itself uses
	 *  #extractInterruptedQueuedMessages.) */
	#extractQueuedAdvisorCards(): CustomMessage[] {
		const steering = this.agent.peekSteeringQueue();
		const followUp = this.agent.peekFollowUpQueue();
		const cards = [...steering, ...followUp].filter(isAdvisorCard);
		if (cards.length === 0) return [];
		this.agent.replaceQueues(
			steering.filter(m => !isAdvisorCard(m)),
			followUp.filter(m => !isAdvisorCard(m)),
			"pending",
		);
		this.#reconcileQueuedMessageDrain();
		return cards;
	}

	/** Remove the queued messages an abort must not auto-resume on and return them in queue
	 *  order: the agent work an editor-restoring interrupt withdrew ({@link clearQueue} with
	 *  `forInterrupt`), and on a user interrupt also advisor cards. Real user input stays queued.
	 *  Synchronous and await-free so it runs before the abort path polls the queue. */
	#extractInterruptedQueuedMessages(userInterrupt: boolean): AgentMessage[] {
		const interrupted = (m: AgentMessage) =>
			this.#interruptWithdrawnMessages.has(m) || (userInterrupt && isAdvisorCard(m));
		const steering = this.agent.peekSteeringQueue();
		const followUp = this.agent.peekFollowUpQueue();
		const extracted = [...steering, ...followUp].filter(interrupted);
		if (extracted.length === 0) return [];
		this.agent.replaceQueues(
			steering.filter(m => !interrupted(m)),
			followUp.filter(m => !interrupted(m)),
			"pending",
		);
		this.#reconcileQueuedMessageDrain();
		return extracted;
	}

	/** Move forced user follow-ups and their adjacent hidden companions behind existing steers.
	 *  A continuation polls steers before its first model call; follow-ups are otherwise
	 *  polled only after that call, and a user interrupt suppresses their idle drain. */
	#promoteForcedFollowUps(): void {
		if (this.agent.state.isStreaming) return;
		const followUp = this.agent.peekFollowUpQueue();
		const promoted: AgentMessage[] = [];
		const remaining: AgentMessage[] = [];
		let cursor = 0;
		for (let i = 0; i < followUp.length; i++) {
			if (!isUserAuthoredQueuedMessage(followUp[i])) continue;
			const start = this.#queuedUserGroupStart(followUp, i);
			remaining.push(...followUp.slice(cursor, start));
			promoted.push(...followUp.slice(start, i + 1));
			cursor = i + 1;
		}
		if (promoted.length === 0) return;
		remaining.push(...followUp.slice(cursor));
		this.agent.replaceQueues([...this.agent.peekSteeringQueue(), ...promoted], remaining, "pending");
	}

	/** Record a suppressed advisor concern as visible, persisted advice without
	 *  triggering a turn. When the agent is idle (the normal post-interrupt case,
	 *  including the post-prompt unwind window where the core loop has ended), emit
	 *  message_start/message_end like #flushPendingIrcAsides so #handleAgentEvent
	 *  renders it live (TUI/ACP) and persists it as a CustomMessageEntry. Only while
	 *  an abort is still tearing a live turn down do we park it hidden, so abort's
	 *  settle step replays it once idle — never appended into a live streamMessage. */
	#preserveAdvisorCard(card: CustomMessage): void {
		if (this.#abortInProgress && this.isStreaming) {
			this.#pushPendingNextTurnMessage(card);
			return;
		}
		this.#recordWithoutTurn([card]);
		// A card a refusal holds stays visible, out of provider history until an explicit request carries it.
		if (this.#refusalInForce() && !this.#authorizedInput.has(card)) {
			this.#withholdRecord(card);
		}
	}

	#resetInFlight(): void {
		this.#inFlightEpoch++;
		this.#promptInFlightCount = 0;
		this.#clientPromptInFlightCount = 0;
		this.#clientRunClaimed = false;
		this.yieldQueue.requestIdleFlush();
		this.#releasePowerAssertion();
		this.#endComputerTurn();
		// The abort/disposal cleared every in-flight bracket: wake steers
		// parked on a dispatch that will never go live — they re-check
		// `#abortInProgress` and keep their content.
		this.#wakeDispatchLiveWaiters();
		this.#wakeInFlightDrainWaiters();
		this.#settleInFlight();
	}

	/**
	 * Arm prewalk outside the normal startup path so an explicit slash command starts immediately.
	 */
	armPrewalk(target: Model, thinkingLevel?: ConfiguredThinkingLevel): boolean {
		return this.#prewalk.arm(target, thinkingLevel);
	}

	/** Whether prewalk claims `todo` regardless of `todo.enabled`; read by the tool registry (`ToolSession.prewalkOwnsTodo`). */
	get prewalkOwnsTodo(): boolean {
		return this.#prewalk.ownsTodo;
	}

	/**
	 * Cancel only this session's pending prewalk without changing the active model or settings, and keep
	 * `prewalk.auto` from arming again until `/new`.
	 */
	disarmPrewalk(): void {
		this.#prewalk.disarm();
		this.#prewalk.suppressAuto();
	}

	/** Restore a planning model and re-arm prewalk without partially applying a rejected restart. */
	restartPrewalk(
		source: Model,
		sourceThinkingLevel: ConfiguredThinkingLevel | undefined,
		target: Model,
		targetThinkingLevel: ConfiguredThinkingLevel | undefined,
	): Promise<PrewalkRestartResult> {
		return this.#prewalk.restart(source, sourceThinkingLevel, target, targetThinkingLevel);
	}

	/** Validate the active plan artifact and shape a `propose` result for review-mode hosts. */
	async preparePlanForReview(title: string): Promise<AgentToolResult<PlanApprovalDetails>> {
		const state = this.getPlanModeState();
		if (!state?.enabled) {
			throw new ToolError("Plan mode is not active.");
		}
		const { planFilePath, title: resolvedTitle } = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url => this.#readPlanFile(url),
			listPlanFiles: () => this.#listPlanFiles(),
		});
		return {
			content: [{ type: "text", text: "Plan ready for review." }],
			details: { planFilePath, title: resolvedTitle, planExists: true },
		};
	}

	async #readPlanFile(planFilePath: string): Promise<string | null> {
		return readPlanFile(planFilePath, {
			localProtocolOptions: this.#localProtocolOptions(),
			cwd: this.sessionManager.getCwd(),
		});
	}

	/** `local://` URLs of plan files in the session-local root, newest first —
	 *  a fallback for `resolveApprovedPlan` when the agent dropped `extra.title`. */
	async #listPlanFiles(): Promise<string[]> {
		return listPlanFiles({ localProtocolOptions: this.#localProtocolOptions() });
	}

	/** Live generation tok/s for the working row; fed by this session's own streamed deltas. */
	readonly tokenRate: TokenRateMeter;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.scopedModelsFromSettings = config.scopedModelsFromSettings ?? false;
		this.tokenRate = new TokenRateMeter(text => this.agent.tokenizer.countTokens(text));
		this.#reseedTokenRate();
		this.agent.setQueuedMessageGrouping(
			(previous, next) =>
				isHiddenUserCompanion(previous) && (isHiddenUserCompanion(next) || isUserQueuedMessage(next)),
		);
		this.sessionManager = config.sessionManager;
		// Only a recorded approval may turn a draft file into an execution reference.
		for (const entry of this.sessionManager.getBranch().reverse()) {
			if (entry.type !== "mode_change") continue;
			if (entry.mode === "plan" || entry.mode === "plan_paused") break;
			if (typeof entry.data?.approvedPlanFilePath === "string") {
				this.#planReferencePath = entry.data.approvedPlanFilePath;
				this.#planReferenceApproved = true;
				break;
			}
		}
		this.settings = config.settings;
		this.#restoreSamplingOverrides();
		this.#ownsCostGate = config.costGate === undefined;
		this.#costGate = config.costGate ?? this.#createCostGate();
		this.#mcpNamespaces = config.mcpNamespaces;
		this.restrictToolNames = config.restrictToolNames === true;
		this.allowRestrictedExtensionTools = this.restrictToolNames && config.allowRestrictedExtensionTools === true;
		this.memoryEnabled = config.memoryEnabled ?? true;
		this.#modelRegistry = config.modelRegistry;
		this.#allowSessionModelFallback = config.allowSessionModelFallback === true;
		this.#disableModelFallback = config.disableModelFallback === true;
		this.#interactivePrompts = config.interactivePrompts !== false;
		this.#extensionRoots =
			config.extensionRoots ??
			(() => ({
				explicit: config.additionalExtensionPaths ?? [],
				mode: config.disableExtensionDiscovery ? "explicit-only" : "merge",
				configured: cfgExtensions.get(this.settings),
				configuredLevel: this.settings.extensionsSourceLevel(),
			}));
		this.#preparedExtensions = config.preparedExtensions;
		this.#extensionPaths = config.extensionPaths;
		this.#resetCoordinator = config.codexResetCoordinator ?? defaultCodexAutoRedeemCoordinator;
		const bashHost: BashRunnerHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			extensionRunner: () => this.#extensionRunner,
			isStreaming: () => this.isStreaming,
		};
		this.#bash = new BashRunner(bashHost);
		// Power assertions are taken per turn (see #beginInFlight); nothing acquired here.
		const evalHost: EvalRunnerHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			evalToolSession: config.evalToolSession,
			extensionRunner: () => this.#extensionRunner,
			isStreaming: () => this.isStreaming,
			appendSessionMessage: message => {
				this.agent.appendMessage(message);
				this.sessionManager.appendMessage(message);
			},
		};
		this.#eval = new EvalRunner(evalHost, {
			kernelOwnerId: config.evalKernelOwnerId ?? `agent-session:${Snowflake.next()}`,
		});
		this.#evalToolSession = config.evalToolSession;
		const evalKernelOwnerId = this.#eval.getKernelOwnerId();
		this.#pythonMemory = new PythonMemoryGuard(() => livePythonKernelsOwnedBy(evalKernelOwnerId));
		this.#imageDescriptions = config.imageDescriptions;
		const initialEvalStateContext = this.#buildEvalStateContextMessage(this.agent.state.messages);
		if (initialEvalStateContext) {
			// Persist the startup snapshot at the slot this process sends it from, so
			// the next resumed process rebuilds the same request prefix (#15736).
			this.agent.appendMessage(initialEvalStateContext);
			this.#appendEvalStateContextEntry(initialEvalStateContext);
		}
		const ircHost: IrcBridgeHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			isDisposed: () => this.#isDisposed,
			isStreaming: () => this.isStreaming,
			planModeEnabled: () => this.#planModeState?.enabled === true,
			emitSessionEvent: event => this.#emitSessionEvent(event),
			wakeForIrc: records => this.#wakeForIrc(records),
		};
		this.#irc = new IrcBridge(ircHost);
		const prewalkHost: PrewalkCoordinatorHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			model: () => this.model,
			configuredThinkingLevel: () => this.configuredThinkingLevel(),
			restoreThinkingLevel: level => this.#models.restoreThinkingLevel(level),
			resolveDefaultPrewalk: () => this.#resolveDefaultPrewalk(),
			resolveAutoPrewalkTarget: selector => this.#resolveAutoPrewalkTarget(selector),
			resolveAutoPrewalkPlanner: () => {
				const selector = cfgPrewalkFrom.get(this.settings);
				const resolved = this.#resolvePrewalkTarget(selector);
				return typeof resolved === "string" ? `planning model "${selector}": ${resolved}` : resolved;
			},
			prepareAutoPrewalkPlanner: async model => {
				const name = `${model.provider}/${model.id}`;
				try {
					const prepared = await this.#modelRegistry.refreshSelectedModelMetadata(model);
					if (await this.#modelRegistry.getApiKey(prepared, this.sessionId)) return prepared;
					return `no credential for planning model ${name}`;
				} catch (error) {
					return `planning model ${name}: ${callbackFailureText(error)}`;
				}
			},
			classifyAutoPrewalk: (request, signal, timeoutMs) =>
				classifyAutoPrewalk(
					{ request, history: this.agent.state.messages },
					{
						settings: this.settings,
						registry: this.#modelRegistry,
						sessionModel: this.model,
						sessionId: this.sessionId,
						signal,
						onUsage: journalJudgmentUsage(this.sessionManager),
						telemetry: this.agent.telemetry,
					},
					timeoutMs,
				),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			setModelTemporary: (model, thinkingLevel, isCurrent, metadataResolved) =>
				this.#models.setModelTemporary(
					model,
					thinkingLevel,
					{ prewalk: true, metadataResolved },
					"automatic",
					isCurrent,
				),
			setThinkingLevel: level => this.#models.setThinkingLevel(level),
			setActiveToolsByName: names => this.setActiveToolsByName(names),
			// Like a gating setting change, best-effort; an exact host-provided tool list stays as built.
			reconcileBuiltinTools: async () => {
				if (this.restrictToolNames) return;
				try {
					await this.reconcileBuiltinTools();
				} catch (error) {
					this.emitNotice(
						"error",
						`Prewalk: failed to update the todo tool: ${callbackFailureText(error)}`,
						"prewalk",
					);
				}
			},
			restoreNonMCPToolPresentation: (nonMCPToolNames, nonMCPMountedToolNames, registeredToolNames, options) =>
				this.restoreNonMCPToolPresentation(nonMCPToolNames, nonMCPMountedToolNames, registeredToolNames, options),
			proposeHeadRefresh: () => this.proposeHeadRefresh(),
			getAllToolNames: () => this.getAllToolNames(),
			getActiveToolNames: () => this.getActiveToolNames(),
			getEnabledToolNames: () => this.getEnabledToolNames(),
			getMountedToolCommandNames: () => this.getMountedToolCommandNames(),
			hasBuiltInTool: name => this.hasBuiltInTool(name),
			getPlanModeState: () => this.getPlanModeState(),
			setPlanModeState: state => this.setPlanModeState(state),
			getPlanReferencePath: () => this.getPlanReferencePath(),
			setPlanProposalHandler: handler => this.setPlanProposalHandler(handler),
			waitForSessionMessagePersistence: message => this.#waitForSessionMessagePersistence(message),
			localProtocolOptions: () => this.#localProtocolOptions(),
		};
		this.#prewalk = new PrewalkCoordinator(prewalkHost, {
			prewalk: config.prewalk,
			planYolo: config.planYolo,
			suppressAutoPrewalk: config.suppressAutoPrewalk,
		});
		const todoHost: TodoTrackerHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			model: () => this.model,
			agentKind: () => this.#agentKind,
			emitSessionEvent: event => this.#emitSessionEvent(event),
			scheduleAgentContinue: options => this.#scheduleAgentContinue(options),
			promptGeneration: () => this.#promptGeneration,
			hasWakeSources: () => this.#wakeSources() !== undefined,
			getActiveToolNames: () => this.getActiveToolNames(),
			getEnabledToolNames: () => this.getEnabledToolNames(),
			toolRegistry: () => this.#tools.registry,
			planModeEnabled: () => this.#planModeState?.enabled === true,
			goalBudgetLimited: () =>
				this.#goalModeState?.enabled === true && this.#goalModeState.goal.status === "budget-limited",
			prewalkWillHandoff: () => this.#prewalk.willHandoff,
			consumeLastServedToolChoiceLabel: () => this.#toolChoiceQueue.consumeLastServedLabel(),
			phasesChanged: () => this.#mirrorTodoPhases(),
		};
		this.#todo = new TodoTracker(todoHost);
		this.#scheduledPrompts = new PromptScheduler({
			entries: () => this.sessionManager.getEntriesView(),
			persist: data => {
				this.sessionManager.appendCustomEntry(SCHEDULED_PROMPTS_CUSTOM_TYPE, data);
				// A fresh session is written lazily at its first answer: a prompt scheduled before one must survive a quit.
				if (data.prompts.length > 0) {
					this.sessionManager.ensureOnDisk().catch((error: unknown) => {
						logger.warn("Failed to write the session for a scheduled prompt", { error: String(error) });
					});
				}
			},
			deliver: prompt => this.#deliverScheduledPrompt(prompt),
		});
		this.#disposers.push(() => this.#scheduledPrompts.stop());
		this.#leftoverProcesses = new LeftoverProcessTracker({
			agent: this.agent,
			sessionManager: this.sessionManager,
			agentKind: () => this.#agentKind,
			asyncJobManager: () => this.#asyncJobManager,
			ownerId: () => this.#agentId,
			toolSession: () => this.#evalToolSession,
		});
		this.#autoParallel = new AutoParallelCoordinator({
			settings: this.settings,
			planModeEnabled: () => this.#planModeState?.enabled === true,
			getEnabledToolNames: () => this.getEnabledToolNames(),
			toolRegistry: () => this.#tools.registry,
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			planParallel: (request, signal) =>
				planParallel(request, {
					settings: this.settings,
					registry: this.#modelRegistry,
					sessionModel: this.model,
					sessionId: this.sessionId,
					signal,
					onUsage: journalJudgmentUsage(this.sessionManager),
					telemetry: this.agent.telemetry,
				}),
		});
		this.#modelMentions = new ModelMentionRegistry({
			sessionManager: this.sessionManager,
			modelRegistry: this.#modelRegistry,
			scopedModels: () => this.scopedModels.map(s => s.model),
			inheritedAgents: config.inheritedSessionAgents,
		});
		this.#ownedAsyncJobManager = config.ownedAsyncJobManager;
		this.#asyncJobManager = config.asyncJobManager ?? config.ownedAsyncJobManager;
		const modelControlsHost: ModelControlsHost = {
			agent: this.agent,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			sessionManager: this.sessionManager,
			providerSessionState: this.#providerSessionState,
			assertDispatchModel: config.assertDispatchModel,
			model: () => this.model,
			sessionId: () => this.sessionId,
			promptGeneration: () => this.#promptGeneration,
			reconcileHead: () => this.#tools.reconcileHead(),
			setModelWithProviderSessionReset: async (model, selection = "explicit") => {
				// An explicit selection, including same-model reselection, takes ownership when it publishes. The reset
				// publishes before its first await, so releasing first lets an in-flight prewalk switch see the newer
				// selection without a window where the new model is live but the handoff still owns the session.
				if (selection === "explicit") this.#prewalk.releaseHandoff();
				await this.#setModelWithProviderSessionReset(model);
				if (selection === "explicit") this.#recovery.notePickedModel();
			},
			clearActiveRetryFallback: () => this.#recovery.clearActiveRetryFallback(),
			notePromptShapeChanging: () => this.#notePromptShapeChanging(),
			magicKeywordEnabled: keyword => this.#magicKeywordEnabled(keyword),
			emit: event => this.#emit(event),
			emitSessionEvent: event => this.#emitSessionEvent(event),
		};
		this.#models = new ModelControls(modelControlsHost, {
			scopedModels: config.scopedModels,
			thinkingLevel: config.thinkingLevel,
			thinkingLevelCeiling: config.thinkingLevelCeiling,
			serviceTierByFamily: config.serviceTierByFamily,
		});

		this.#promptTemplates = config.promptTemplates ?? [];
		this.#slashCommands = config.slashCommands ?? [];
		this.#extensionRunner = config.extensionRunner;
		this.#cacheWarmer = config.cacheWarmer;
		if (config.cacheWarmer) {
			const warmer = config.cacheWarmer;
			warmer.onWarmed = (message, extensionOverride, refresh) =>
				this.#recordCacheWarmUsage(message, extensionOverride, refresh);
			warmer.onRefreshStart = refresh => void this.#emitSessionEvent({ type: "cache_warming_start", ...refresh });
			warmer.onRefreshEnd = refresh => void this.#emitSessionEvent({ type: "cache_warming_end", ...refresh });
			warmer.refusalInForce = () => this.#refusalInForce();
			this.subscribeRunState(state => {
				if (state === "idle") warmer.onAgentSettled();
			});
			cfgProvidersCacheWarming.listen(this, () => warmer.onModeChanged());
		}
		this.#getEvalPreludes = config.getEvalPreludes;
		this.#reconcileBrowserMcpFilter = config.reconcileBrowserMcpFilter;
		this.#setMcpServerInstructionsSource = config.setMcpServerInstructionsSource;
		this.#customCommands = config.customCommands ?? [];
		const recoveryHost: TurnRecoveryHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			configWarnings: this.configWarnings,
			model: () => this.model,
			contextFitsModel: (model, excludedMessage) => this.#maintenance.contextFitsModel(model, excludedMessage),
			textOutput: () => this.#textOutput,
			thinkingLevel: () => this.thinkingLevel,
			configuredThinkingLevel: () => this.configuredThinkingLevel(),
			setThinkingLevel: level => this.#models.setThinkingLevel(level),
			thinkingLevelCeiling: model => this.#models.thinkingLevelCeilingFor(model),
			modelFallbackDisabled: () => this.#disableModelFallback,
			isDisposed: () => this.#isDisposed,
			isStreaming: () => this.isStreaming,
			isCompacting: () => this.isCompacting,
			abortInProgress: () => this.#abortInProgress,
			streamingEditAbortTriggered: () => this.#streamingEditGuard.abortTriggered,
			promptGeneration: () => this.#promptGeneration,
			promptSequence: () => this.#promptSequence,
			unexpectedStopAbortSignal: () => this.#postPromptTasksAbortController.signal,
			sessionId: () => this.sessionId,
			emitSessionEvent: (event, options) => this.#emitSessionEvent(event, options),
			scheduleAgentContinue: options => this.#scheduleAgentContinue(options),
			waitForSessionMessagePersistence: message => this.#waitForSessionMessagePersistence(message),
			appendSessionMessage: message => this.#appendSessionMessage(message),
			persistedAssistantEntryId: message => (message as PersistedAssistantMessage)[kPersistedSessionEntryId],
			sessionMessageAlreadyPersisted: message => this.#sessionMessageAlreadyPersisted(message),
			setModelWithProviderSessionReset: model => this.#setModelWithProviderSessionReset(model),
			resolveActiveEditMode: () => this.#tools.resolveActiveEditMode(),
			reconcileHead: () => this.#tools.reconcileHead(),
			forceHeadFold: () => this.forceHeadFold(),
			resetCurrentResponsesProviderSession: reason => this.#resetCurrentResponsesProviderSession(reason),
			maybeAutoRedeemReset: activeBlockUnblockAtMs => this.#maybeAutoRedeemReset(activeBlockUnblockAtMs),
			runAutoCompaction: (reason, willRetry, options) =>
				this.#maintenance.runAutoCompaction(reason, willRetry, options),
			shakeForRequestBodyReadTimeout: generation =>
				this.#maintenance.withOwner(undefined, () => this.#maintenance.shakeForRequestBodyReadTimeout(generation)),
			withBranchTransition: operation => {
				const result = this.#bash.withBranchTransition(operation);
				// The cut branch may hold the live preset's entry: record it where the session now continues.
				this.#recordModelPreset();
				this.#keepRunChainOnSelectedBranch();
				return result;
			},
			preciseModeEnabled: () => this.#preciseModeState?.enabled === true,
			agentKind: () => this.#agentKind,
			// Input a refused request holds waits for an explicit request: it is no work a precise continuation defers to.
			hasQueuedMessages: () => this.agent.hasDeliverableQueuedMessages() || this.#hasDeliverableNextTurnMessages(),
			runEphemeralTurn: args => this.runEphemeralTurn(args),
			ephemeralMaxTokensPreservesRequest: () => this.ephemeralMaxTokensPreservesRequest(),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
		};
		this.#fallbackChainValidationDeferred = config.deferRetryFallbackValidation === true;
		this.#recovery = new TurnRecovery(recoveryHost, {
			initialRetryFallback: config.initialRetryFallback,
			deferFallbackChainValidation: this.#fallbackChainValidationDeferred,
			unexpectedStopJudgeTimeoutMs: config.unexpectedStopJudgeTimeoutMs,
		});
		this.#detachUsageBeforeQueueDequeue = this.agent.addBeforeQueuedMessageDequeueHook(async (signal, onRefusal) => {
			if (
				!cfgRetryUsageAwareFallback.get(this.settings) ||
				(this.#usagePreflightReadyForNextModelCall && this.#usagePreflightReadyModel === this.model)
			) {
				return;
			}
			if (!(await this.#runQueuedUsageAwarePreflight(signal, onRefusal))) {
				signal?.throwIfAborted();
				throw new DOMException("Usage preflight cancelled", "AbortError");
			}
		});
		this.agent.prepareQueuedMessages = this.#prepareQueuedUserMessages;
		this.agent.batchCarry = this.#batchCarry;
		this.agent.queuedMessageCustody = this.#queuedMessageCustody;
		this.agent.onInputSent = this.#inputSent;
		agentOwners.set(this.agent, this);
		// Input queued on any path waits under the hold as automatic input unless its entry gave it authority.
		this.addDisposer(this.agent.onQueueChange(() => this.#scheduleQueuedInputNotice()));
		// The primary stream function admits each request against the check this hook prepares, so the hook lives as
		// long as the agent and keeps print mode's sends after dispose checked against live memory. It steps aside once
		// a later session binds the agent: `agent.providerSessionState`, which only the constructor sets and dispose
		// leaves, names the session whose requests the agent sends. Every refusal of this call's memory, the request
		// capture's included, is recorded in the run's record (`onRefusal`), captured before any wait.
		this.agent.addBeforeModelCallHook(async (signal, _context, onRefusal) => {
			if (this.#isDisposed && this.agent.providerSessionState !== this.#providerSessionState) return;
			this.#primaryMemoryRequestReady = await this.#memory.prepareMemoryRequest(signal, "installed", onRefusal);
		});
		this.#detachUsageBeforeModelCall = this.agent.addBeforeModelCallHook(async (signal, _context, onRefusal) => {
			if (!cfgRetryUsageAwareFallback.get(this.settings)) return;
			if (this.#usagePreflightReadyForNextModelCall) {
				const checkedModel = this.#usagePreflightReadyModel;
				this.#usagePreflightReadyForNextModelCall = false;
				this.#usagePreflightReadyModel = undefined;
				if (checkedModel === this.model) return;
			}
			if (!(await this.#runUsageAwarePreflight(signal, onRefusal))) {
				signal?.throwIfAborted();
				throw new DOMException("Usage preflight cancelled", "AbortError");
			}
		});
		const statsHost: SessionStatsTrackerHost = {
			session: this,
			agent: this.agent,
			sessionManager: this.sessionManager,
			modelRegistry: this.#modelRegistry,
			model: () => this.model,
		};
		this.#stats = new SessionStatsTracker(statsHost);
		const memoryHost: SessionMemoryHost = {
			agent: this.agent,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			isDisposed: () => this.#isDisposed,
			cwd: () => this.sessionManager.getCwd(),
			addDisposer: dispose => this.addDisposer(dispose),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			memoryBackendSession: () => this,
			getHindsightSessionState: () => this.getHindsightSessionState(),
			setHindsightSessionState: state => this.setHindsightSessionState(state),
			getMnemopiSessionState: () => this.getMnemopiSessionState(),
			takeMnemopiSessionState: () => setMnemopiSessionState(this, undefined),
			restoreBaseSystemPromptBeforeMemoryPromotion: prompt => {
				this.#tools.restoreBaseSystemPrompt(prompt, this.#tools.systemPromptSources);
				this.agent.setSystemPrompt(prompt);
			},
			proposeHeadRefresh: () => this.#tools.proposeHeadRefresh(),
			requestMemoryPublication: () => this.#tools.requestMemoryPublication,
			baseMemoryPublication: () => this.#tools.memoryPublication,
			repairMemoryPublication: () => this.#tools.proposeHeadRefresh(undefined, { memoryRepair: true }),
			replaceMemoryTools: tools => this.#tools.replaceMemoryTools(tools),
		};
		this.#memory = new SessionMemory(memoryHost, {
			memoryEnabled: this.memoryEnabled,
			memoryAgentDir: config.memoryAgentDir,
			memoryTaskDepth: config.memoryTaskDepth,
			createMemoryTools: config.createMemoryTools,
		});
		// Resolve the wire service-tier per request so the Fireworks Priority
		// toggle scopes priority to Fireworks alone, without mutating the shared
		// session `serviceTier` that drives `/fast` and OpenAI/Anthropic priority.
		this.agent.serviceTierResolver = model => this.#models.effectiveServiceTier(model);
		this.#titleSystemPrompt = config.titleSystemPrompt;
		this.#autoTitle = config.autoTitle === true;
		this.#showsTitle = this.#autoTitle || config.showsTitle === true;
		this.#transformContext = config.transformContext ?? (messages => messages);
		this.#persistentThinking = config.persistentThinking;
		this.#sideStreamFn = config.sideStreamFn ?? streamSimple;
		this.#sideTools = config.sideTools;
		this.#sideToolContext = config.sideGetToolContext;
		this.#onPayload = config.onPayload;
		this.rawSseDebugBuffer = config.rawSseDebugBuffer ?? new RawSseDebugBuffer();
		// Avoid wrapping in an `async` closure when no user callback is configured: the
		// outer await on `#onResponse` (provider-response.ts) tolerates a sync void return,
		// and skipping the wrapper drops a per-event `newPromiseCapability` allocation that
		// shows up as ~3.5% self time in streaming profiles.
		const configuredOnResponse = config.onResponse;
		this.#onResponse = configuredOnResponse
			? async (response, model, signal) => {
					this.rawSseDebugBuffer.recordResponse(response, model);
					this.#stats.ingestProviderUsageHeaders(response, model);
					await this.#maybeRefreshLazyLocalContext(response, model);
					await configuredOnResponse(response, model, signal);
				}
			: (response, model) => {
					this.rawSseDebugBuffer.recordResponse(response, model);
					this.#stats.ingestProviderUsageHeaders(response, model);
					// Returns void (no allocation) unless a one-time lazy-model
					// refresh is actually due, preserving the sync fast path.
					return this.#maybeRefreshLazyLocalContext(response, model);
				};
		const configuredOnSseEvent = config.onSseEvent;
		// Frames are captured masked while secrets are obfuscated: the diagnostics
		// stay usable and only redacted text reaches the buffer or the hook.
		this.#onSseEvent = (event, model) => {
			const obfuscator = this.#obfuscator;
			// The buffer keeps only `event` and `raw`; the payload is masked for the hook alone.
			const shown = obfuscator?.obfuscates()
				? obfuscateRawSseEvent(obfuscator, event, { payload: configuredOnSseEvent !== undefined })
				: event;
			this.rawSseDebugBuffer.recordEvent(shown, model);
			configuredOnSseEvent?.(shown, model);
		};
		this.agent.setProviderResponseInterceptor(this.#onResponse);
		this.agent.setRawSseEventInterceptor(this.#onSseEvent);
		this.agent.setOnTurnEnd(async (messages, signal, context) => {
			// Detached: a memory release must never hold up the loop.
			void this.#pythonMemory.onTurnEnd();
			// The loop polls its work-boundary asides right after this hook, before the agent has emitted these results'
			// events: the mid-run todo nudge must see them counted by then.
			for (const result of context?.toolResults ?? []) this.#countTodoResult(result);
			if (signal?.aborted) return;
			const rewindReport = this.#extractRewindReport(messages);
			if (rewindReport) {
				this.#pendingRewindReport = undefined;
				await this.#applyRewind(rewindReport, messages, context);
			}
			this.#loopGuards.recordTurn(messages, context);
			await this.#prewalk.advanceAtTurnEnd(messages, context);
			// A tool loop reaches neither a new prompt nor a scheduled continuation, where a fallback's
			// primary is otherwise restored once its cooldown ends. So check where a tool batch leads into
			// a new turn: mid-run maintenance below then fits the history to the restored window before
			// that turn's request. Not when the next request continues this turn (after a `pause_turn`
			// reply, a cut-off reply), nor during an open retry saga, as for an automatic-retry
			// continuation. An abort cancels the check's wait and leaves the model as it is.
			if (context?.willContinue && !context.continuesTurn && !this.#recovery.isRetrying) {
				await this.#recovery.maybeRestoreRetryFallbackPrimary(signal);
			}
			if (context?.willContinue) this.#steerAnthropicWrapUp();
			await this.#advisors.onPrimaryTurnEnd(messages, context?.willContinue, signal);
			await this.#maintenance.maintainContextMidRun(messages, signal, context);
		});
		this.yieldQueue = new YieldQueue({
			// A transition swaps the transcript under the agent, and a scheduled
			// continuation is about to claim the loop: hold idle deliveries until
			// either settles, so an async result cannot inject a prompt ahead of it.
			isStreaming: () => this.isStreaming || this.isSessionTransitioning || this.#pendingAgentContinueCount > 0,
			// Background deliveries that are not outside input wait while a refusal is in force, for an explicit request
			// that comes after it.
			refusals: () => ({
				latest: this.#hold.generation,
				holding: this.#refusalInForce() ? this.#hold.generation : undefined,
			}),
			injectIdle: async delivered => {
				const first = delivered[0];
				if (!first) return;
				const messages = this.#withPreludeGuide(delivered);
				if (this.#clientBridge?.deferAgentInitiatedTurns) {
					this.#recordWithoutTurn(messages);
					return;
				}
				// A user interrupt is still in effect: background completions (async job
				// results, launch completions, MCP/LSP/advisor asides) must not restart
				// the run the user stopped. Fold them into context so the next deliberate
				// prompt sees them — same policy as #resumeStrandedIrcAsides — until a later
				// turn has ended on its own.
				if (this.#advisors.autoResumeSuppressed && !this.#turnSettledSinceUserInterrupt) {
					logger.debug("Background delivery folded into context without a turn", {
						count: messages.length,
						customTypes: messages.map(message => (message.role === "custom" ? message.customType : message.role)),
					});
					this.#recordWithoutTurn(messages);
					return;
				}
				const observation =
					this.#ircWakeTurnObserver && !this.#openTurnObservation
						? this.#startTurnObservation(messages)
						: undefined;
				// Job results run as their own input after a refused run, without the input the refusal held back: while the
				// hold stands only outside deliveries reach here, so the run carries their own authority.
				this.#refusalHolds("own");
				this.#requestAuthority = this.#refusalInForce();
				let turnError: unknown;
				const inFlightEpoch = this.#beginInFlight();
				try {
					const idle = !this.agent.state.isStreaming;
					const prompting = this.agent.prompt(messages.length === 1 ? first : messages);
					// The delivery is recorded as its run starts: a refusal of that run withholds it like a refused prompt.
					if (idle && this.agent.state.isStreaming) this.#unacceptedPromptInput = new Set(messages);
					await prompting;
				} catch (error) {
					turnError = error;
					throw error;
				} finally {
					this.#endInFlight(inFlightEpoch);
					// The delivery receipt settles when injectIdle returns; waiting for
					// owned deliveries here would wait on this very flush.
					void this.#finishTurnObservation(observation, turnError);
				}
			},
			recordWithoutTurn: messages => this.#recordWithoutTurn(messages),
			scheduleIdleFlush: run => {
				this.#idleYieldFlush = run;
				this.#openIdleDeliveryWindow();
				this.#notifyWakeState();
			},
		});
		// Registered ahead of `launch-completion` and `async-result`: kinds drain in
		// registration order, so a service's last matches read before its exit notice,
		// and a job's before its result, when both inject at one boundary.
		// A service belongs to a session id, as its completion does: its matches
		// are dropped while another session holds the transcript.
		const staleNotify = (entry: AsyncNotifyEntry & { generation?: number }): boolean => {
			if (this.#isDisposed) return true;
			if (entry.generation === undefined) {
				return (
					entry.owner !== undefined && !isLaunchCompletionOwner(entry.owner, this.sessionManager.getSessionId())
				);
			}
			const manager = this.#asyncJobManager;
			const job = manager?.getJob(entry.id);
			return !manager || !job || job.generation !== entry.generation || this.#staleJobDelivery(manager, job);
		};
		this.yieldQueue.register<AsyncNotifyEntry>(ASYNC_NOTIFY_MESSAGE_TYPE, {
			isStale: staleNotify,
			build: buildAsyncNotifyBatchMessage,
			outside: true,
		});
		// Observe-only work does not hold a run. In external hosts it can only ride a live step.
		this.yieldQueue.register<AsyncNotifyEntry>("passive-job-notify", {
			skipIdleFlush: this.backgroundLifecycle === "externalHost",
			isStale: staleNotify,
			build: buildAsyncNotifyBatchMessage,
			outside: true,
		});
		this.yieldQueue.register<LaunchCompletionEntry>(LAUNCH_COMPLETION_MESSAGE_TYPE, {
			isStale: entry =>
				this.#isDisposed || !isLaunchCompletionOwner(entry.owner, this.sessionManager.getSessionId()),
			build: buildLaunchCompletionBatchMessage,
			outside: true,
		});
		// Background-job completions / late diagnostics are pulled into the run at
		// each step boundary as non-interrupting asides. Peer IRCs share the aside
		// injection boundary; all but progress notes and peer broadcasts (a broadcast
		// from the waiter's ancestor interrupts too) expose a non-consuming interrupt
		// peek so `wait` can return early before the boundary drains them.
		this.agent.hasIrcInterrupts = () => this.#irc.hasInterrupts();
		// Background notices (finished background jobs, exited supervised
		// processes, output a running job was asked to report) queue here for
		// the same boundary; peeking them lets a `wait` return early rather than
		// miss a queued notice. Entries consumed elsewhere since they queued (an
		// eval cell awaiting the job) are dropped by the drain, so they must not
		// cut a wait short.
		this.agent.hasBackgroundCompletions = () =>
			this.yieldQueue.hasDeliverable(LAUNCH_COMPLETION_MESSAGE_TYPE) ||
			this.yieldQueue.hasDeliverable(ASYNC_NOTIFY_MESSAGE_TYPE) ||
			this.yieldQueue.hasDeliverable(ASYNC_RESULT_MESSAGE_TYPE) ||
			this.yieldQueue.hasDeliverable("passive-job-result") ||
			this.yieldQueue.hasDeliverable("passive-job-notify");
		// Passive asides (`deliverAs: "aside"`) also end an interruptible `wait`
		// instead of sitting behind it. Deferred wakes are not peeked: no
		// boundary injection would drain them. Foreground tools are unaffected.
		this.agent.hasQueuedAsides = () => this.#irc.hasAsides();
		this.agent.setAsideMessageProvider(boundary => {
			// A passive result not yet presented when the final answer is ready belongs
			// to explicit wait/proc inspection, not another model call at the stop boundary.
			if (boundary === "stop" && this.backgroundLifecycle === "externalHost" && !this.#wakeSources()) {
				this.#closePassiveDeliveries();
			}
			// A subagent whose messages get turns of their own (its run holds them,
			// or its wake observer answers them) never extends a finished turn with
			// one: that turn's text is its result.
			const keepPeerMessages =
				boundary === "stop" && (this.#ircWakeHolds > 0 || this.#ircWakeTurnObserver !== undefined);
			let hasDelivery = false;
			const records = this.#irc.drainPending({ keepPeerMessages });
			for (const record of records) {
				Object.defineProperty(record, UNACCEPTED_RETURN, { configurable: true, value: this.#returnDrainedAsides });
			}
			// Records the loop drops unbuilt (a refusal accepted during this drain) go back to the head of the queues
			// they came from, in drain order, as if never drained.
			const builtRecords = new Set<AgentMessage>();
			let recordsGivenBack = false;
			const giveBackRecords = (): void => {
				if (recordsGivenBack) return;
				recordsGivenBack = true;
				const unbuilt = records.filter(record => !builtRecords.has(record));
				for (const record of unbuilt) Reflect.deleteProperty(record, UNACCEPTED_RETURN);
				if (unbuilt.length > 0) this.#irc.returnDrained(unbuilt);
			};
			const queued: AsideThunk[] = records.map(record =>
				asideThunk(() => {
					builtRecords.add(record);
					return record;
				}, giveBackRecords),
			);
			// An explicit aside carries what refusals up to its stamp held, after it in the request that takes it: held
			// next-turn messages and deliveries here, held queued input in the follow-up batch dequeued behind the asides.
			const carrier = this.#hold.carrierGeneration(records, new Set(this.#pendingCarry.keys()));
			if (carrier !== undefined) {
				this.#requestAuthority = true;
				this.#releaseHeld(carrier);
				for (const message of this.#takeHeldAdditions(carrier)) queued.push(() => message);
			}
			// A yield delivery taken as an aside is recorded with its request: a refusal of that run withholds it too.
			for (const take of this.yieldQueue.drainLazy()) {
				queued.push(
					asideThunk(() => {
						const message = take();
						if (message) this.#unacceptedPromptInput = new Set([...this.#unacceptedPromptInput, message]);
						return message;
					}, take[ASIDE_MESSAGE_DISCARD]),
				);
			}
			// Content derived from the run's work (step notices, guides, reminders) rides the boundary's request; a refusal
			// before that request is accepted drops it.
			const derived = <M extends AgentMessage>(message: M | null | undefined): M | null => {
				if (!message) return null;
				markDerived(message);
				return message;
			};
			// Tool-surface changes a call made (an `o2ctl mcp` mount) reach the next model call, not the next prompt.
			if (boundary === "work") {
				for (const notice of this.#tools.takeStepNotices()) {
					this.#markPendingNotice(notice, true);
					queued.push(
						asideThunk(
							() => notice,
							() => this.#returnPendingNotice(notice),
						),
					);
				}
				// A description that settled after its image was sent rides the next model call.
				queued.push(() => derived(this.#takeImageDescriptionNotice()));
			}
			const thunks: AsideMessage[] = queued.map(entry =>
				asideThunk(() => {
					const message = entry();
					if (message) hasDelivery = true;
					return message;
				}, entry[ASIDE_MESSAGE_DISCARD]),
			);
			// A guide follows work, or rides an actual delivery; a stale queued entry cannot extend the turn.
			thunks.push(() => (boundary === "work" || hasDelivery ? derived(this.#tools.takeEvalPreludeGuide()) : null));
			thunks.push(() => (boundary === "work" || hasDelivery ? derived(this.#pythonMemory.takeNotice()) : null));
			// Mid-run todo reconciliation — evaluated at injection time so a turn
			// that flips a todo just before this poll suppresses the nudge.
			thunks.push(() => derived(this.#todo.takeMidRunNudge()));
			const contextNotesReminder = this.#experimentalContextNotesReminder;
			if (contextNotesReminder) {
				this.#experimentalContextNotesReminder = undefined;
				if (contextNotesReminder.generation === this.#promptGeneration) {
					thunks.push(() =>
						derived<AgentMessage>({
							role: "custom",
							customType: "experimental-context-notes-reminder",
							content: contextNotesReminder.prompt,
							display: false,
							timestamp: Date.now(),
						}),
					);
				}
			}
			return thunks;
		});
		this.getToolCommandEntries = config.getToolCommandEntries ?? (() => []);
		const sessionToolsHost: SessionToolsHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			effectiveExtensionRoots: () => this.effectiveExtensionRoots,
			modelRegistry: this.#modelRegistry,
			extensionRunner: () => this.#extensionRunner,
			clientBridge: () => this.#clientBridge,
			agentKind: () => this.#agentKind,
			isDisposed: () => this.#isDisposed,
			mcpStartupMount: toolName => this.#mcpStartupMount?.(toolName) === true,
			isStreaming: () => this.isStreaming,
			steeringArrivalSignal: () => this.#steeringArrivalSignal(),
			steeringArrivalPromote: () => this.#steeringArrivalPromote(),
			queuedMessageCount: () => this.queuedMessageCount,
			planModeEnabled: () => this.#planModeState?.enabled === true,
			model: () => this.model,
			memoryBackendSession: () => this,
			forcedSeq: () => this.#forcedHeadSeq,
			headFoldAllowed: (modelKey, foldedAtSeq) =>
				foldedAtSeq < this.#forcedHeadSeq ||
				this.#promptCachePersistentFor(modelKey) ||
				(!this.#promptCacheWarmFor(modelKey) && !this.#promptCacheBeingWritten(modelKey)),
			onHeadFolded: fold => this.#onHeadFolded(fold),
			persistedHead: model => this.#persistedHeadFor(model),
			clearMemoryPromotionSnapshot: () => this.#memory.clearPromotionSnapshot(),
			captureMemoryPromotionSnapshot: prompt => this.#memory.capturePromotionSnapshot(prompt),
			setAdvisorMemoryPrompt: memoryPrompt => this.setAdvisorMemoryPrompt(memoryPrompt),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			notifyCommandMetadataChanged: () => this.#notifyCommandMetadataChanged(),
			localProtocolOptions: () => this.#localProtocolOptions(),
			evalPreludes: () => this.getEvalPreludes(),
			sessionAgents: () => this.getSessionAgents(),
			waitForUser: dialog => this.waitForUser(dialog),
		};
		this.#tools = new SessionTools(sessionToolsHost, {
			autoApprove: config.autoApprove,
			toolRegistry: config.toolRegistry,
			createVibeTools: config.createVibeTools,
			createThinkTool: config.createThinkTool,
			createVideoReadTool: config.createVideoReadTool,
			builtInToolNames: config.builtInToolNames,
			hasNativeTool: config.hasNativeTool,
			mcpManagerToolNames: config.mcpManagerToolNames,
			presentationPinnedToolNames: config.presentationPinnedToolNames,
			ensureGoalRegistered: config.ensureGoalRegistered,
			reconcileSettingsGatedTools: config.reconcileSettingsGatedTools,
			rebuildSystemPrompt: config.rebuildSystemPrompt,
			getMcpServerInstructions: config.getMcpServerInstructions,
			bindsMcpToEval: config.bindsMcpToEval,
			mcpNamespaceThreshold: config.mcpNamespaceThreshold,
			evalBoundToolNames: config.evalBoundToolNames,
			toolCommands: config.toolCommands,
			setActiveToolNames: config.setActiveToolNames,
			baseSystemPrompt: this.agent.state.systemPrompt,
			memoryPublication: config.memoryPublication,
			memoryDigest: config.memoryDigest,
			systemPromptSources: config.systemPromptSources,
			restoredHead: this.#persistedHeadFor(this.model),
			skills: config.skills,
			initialSkillVisibility: config.initialSkillVisibility,
			explicitSkills: config.explicitSkills,
			skillWarnings: config.skillWarnings,
			skillsSettings: config.skillsSettings,
			skillsReloadable: config.skillsReloadable,
		});
		this.#sessionToolsHost = sessionToolsHost;
		this.#disconnectOwnedMcpManager = config.disconnectOwnedMcpManager;
		this.#reloadOwnedMcpServers = config.reloadOwnedMcpServers;
		const ttsrHost: TtsrCoordinatorHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			emitSessionEvent: event => this.#emitSessionEvent(event),
			schedulePostPromptTask: (task, options) => this.#schedulePostPromptTask(task, options),
			scheduleAgentContinue: options => this.#scheduleAgentContinue(options),
			refusalInForce: () => this.#refusalInForce(),
			promptGeneration: () => this.#promptGeneration,
			ruleJudge: () => this.ruleJudge(),
			deliverRuleWarning: (content, ruleNames) => this.#deliverRuleWarning(content, ruleNames),
			sessionGeneration: () => this.#sessionGeneration,
		};
		this.#ttsr = new TtsrCoordinator(ttsrHost, config.ttsrManager);
		this.#extensionRunner?.setToolCallPreflight?.({
			before: (toolCallId, tool, args) => this.#ttsr.beforeBridgedToolCall(toolCallId, tool, args),
			after: (toolCallId, result, context) => this.#ttsr.afterBridgedToolCall(toolCallId, result, context),
			cancel: toolCallId => this.#ttsr.cancelBridgedToolCall(toolCallId),
			judge: (purpose, settingsOverride) => {
				const judgeSettings = settingsOverride ?? this.settings;
				if (!hasNativeJudge(judgeSettings, this.#modelRegistry, this.model)) return undefined;
				const chainJudge = resolveJudge({
					settings: judgeSettings,
					registry: this.#modelRegistry,
					sessionModel: this.model,
					sessionId: this.sessionId,
					metadataResolver: provider => this.agent.metadataForProvider(provider),
					purpose,
					onUsage: journalJudgmentUsage(this.sessionManager),
					telemetry: this.agent.telemetry,
					cache: sharedJudgmentCache(),
					costGate: this.#costGate,
				});
				return {
					label: chainJudge.label,
					judge: (request, options) =>
						chainJudge.withCandidate((candidate, kind) => {
							if (kind !== "native") throw new Error(`${purpose}: the judge role has no native backend`);
							return candidate.judge(request, options);
						}, options),
				};
			},
		});
		this.agent.setOnBeforeYield(() => this.#ttsr.settleJudgments());
		this.agent.setOnModelCallSystemPrompt(prompt => {
			// Captured, not sent: the call may still be transformed, gated or cancelled.
			this.#tools.noteHeadInFlight();
			this.#inFlightFold = this.#unpersistedHead;
			this.#recordModelCallSystemPrompt(prompt);
		});
		// Handed to the provider: its reply writes the cache under the head it captured, so a change landing meanwhile is
		// held. The send's admission may still refuse it, which settles that request with no reply.
		this.agent.setOnModelCallHandoff(() => {
			const model = this.agent.state.model;
			this.#replyPendingFor = model ? cacheModelKey(model.provider, model.id) : undefined;
			if (this.#modelRequest) this.#modelRequest.written = this.#historyMoves;
		});
		// Past the send admission: the captured head went out.
		this.agent.setOnModelCallDispatch(() => {
			this.#persistFoldedHead();
			this.#tools.markHeadSent();
		});
		this.#secrets =
			config.secrets ??
			new SessionSecrets(
				this.settings,
				this.settings.getAgentDir(),
				() => this.sessionManager.getCwd(),
				this.settings.getAgentDir(),
				config.obfuscator,
			);
		const providerBoundaryHost: SessionProviderBoundaryHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			model: () => this.model,
			localProtocolOptions: () => this.#localProtocolOptions(),
			imageDescriptions: config.imageDescriptions,
			transformContext: (messages, signal) => this.#transformContext(messages, signal),
			convertToLlm: config.convertToLlm ?? ((messages, model) => convertToLlm(messages, model, this.#obfuscator)),
			onPayload: this.#onPayload,
			onResponse: this.#onResponse,
			onSseEvent: this.#onSseEvent,
			obfuscator: () => this.#obfuscator,
			runToolCallIds: () => this.#runToolCallIds,
		};
		this.#providerBoundary = new SessionProviderBoundary(providerBoundaryHost);
		const streamGuardsHost: StreamGuardsHost = {
			agent: this.agent,
			settings: this.settings,
			sessionManager: this.sessionManager,
			isDisposed: () => this.#isDisposed,
			promptGeneration: () => this.#promptGeneration,
			promptSequence: () => this.#promptSequence,
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			schedulePostPromptTask: task => this.#schedulePostPromptTask(task),
			refusalInForce: () => this.#refusalInForce(),
		};
		this.#streamingEditGuard = new StreamingEditGuard(streamGuardsHost);
		this.#loopGuards = new LoopGuards(streamGuardsHost);
		this.#agentId = config.agentId;
		this.#agentRegistry = config.agentRegistry;
		this.#agentKind = config.agentKind ?? "main";
		// A subagent's streamed text reaches no output sink until the run settles
		// (the parent sees only the yield), so a failed turn's partial prose is
		// replay-safe and transient provider errors after it stay retryable —
		// same buffering contract print mode declares via setTextOutput.
		this.#textOutput = this.#agentKind === "main" ? "committed" : "buffered";
		this.#scoutAllowedBySpawnPolicy = config.scoutAllowedBySpawnPolicy ?? true;
		this.#ircAwaitingAssignment = config.awaitingAssignment === true;
		this.#providerSessionId = config.providerSessionId;
		this.#accountPoolScope = config.accountPoolScope;
		this.#inheritedProviderPromptCacheKey =
			config.providerPromptCacheKeySource === "fork" ? this.agent.promptCacheKey : undefined;
		// Owner-routed async delivery: completions for jobs this agent owns are
		// injected into THIS session's run as async-result follow-ups. Without a
		// registered sink the manager dead-letters owned deliveries, so this
		// registration is what makes background jobs usable — for the main
		// session and for subagents inheriting the process manager alike.
		if (this.#asyncJobManager && this.#agentId) {
			const manager = this.#asyncJobManager;
			this.#unregisterAsyncDeliverySink = manager.registerDeliverySink(
				this.#agentId,
				(jobId, text, job) => this.#inLogContext(() => this.#deliverAsyncJobResult(manager, jobId, text, job)),
				batch => this.#receiveJobNotify(batch),
			);
			const dispatch = {
				isStale: (entry: AsyncResultEntry) =>
					entry.epoch !== this.#asyncDeliveryEpoch ||
					manager.isDeliverySuppressed(entry.jobId) ||
					manager.isJobResultConsumed(entry.jobId) ||
					this.#staleJobDelivery(manager, entry.job),
				build: (entries: AsyncResultEntry[]) => buildAsyncResultBatchMessage(entries, manager),
				outside: true,
			};
			this.yieldQueue.register("async-result", dispatch);
			this.yieldQueue.register("passive-job-result", {
				...dispatch,
				skipIdleFlush: this.backgroundLifecycle === "externalHost",
			});
		}
		// Wake sources that change without a session event: a job settling (cancelled ones
		// deliver nothing), a delivery ending without starting a turn (stale, suppressed, folded)
		// or being acknowledged, a child agent's run ending, a child starting or ending a block on
		// this agent. Each may end a paused run that no longer has anything to wait on, change
		// {@link hasPendingWake}, or leave an agent blocked on this one (the stall guard). The
		// manager counts a delivery as pending until its attempt has ended, so only its own
		// notice, never the sink's return, shows the run what is left.
		if (this.#asyncJobManager) {
			const manager = this.#asyncJobManager;
			this.#disposers.push(
				manager.onJobSettled(() => this.#notifyWakeState()),
				manager.onDeliverySettled(() => this.#notifyWakeState()),
			);
		}
		const registry = this.#agentRegistry;
		if (registry && this.#agentId) {
			const agentId = this.#agentId;
			this.#disposers.push(
				registry.onChange(event => {
					if (event.ref.parentId === agentId) this.#notifyWakeState();
				}),
				registry.awaits.onChange(() => this.#notifyWakeState()),
			);
		}
		// Tool-result hook owns synchronous post-tool actions that must affect the current loop.
		this.agent.afterToolCall = ctx => this.#afterToolCall(ctx);
		// Pre-scheduling tool_call wiring: extension handlers run at arg-prep
		// time so a block/revision lands before access resolution,
		// tool_execution_start, and the wrapper's approval gate.
		this.agent.beforeToolCall = (ctx, signal) => this.#beforeToolCall(ctx, signal);
		this.agent.providerSessionState = this.#providerSessionState;
		// Records this session's work writes name it; the getter follows every
		// re-key (new session, resume, fork, relocation off a contended file).
		const sessionManager = this.sessionManager;
		this.agent.logContext = {
			get sessionId() {
				return sessionManager.getSessionId();
			},
		};
		this.#syncAgentSessionId();
		this.#todo.syncFromBranch();
		this.#syncBranchRegistries();
		this.#goalRuntime = new GoalRuntime({
			getState: () => this.#goalModeState,
			setState: state => {
				this.#goalModeState = state;
			},
			getCurrentUsage: () => this.#goalUsage(),
			emit: event => {
				if (event.type === "goal_updated") {
					return this.#emitSessionEvent({ type: "goal_updated", goal: event.goal, state: event.state });
				}
			},
			persist: (mode, state) => {
				if (mode === "none") {
					this.sessionManager.appendModeChange("none");
				} else if (state) {
					this.sessionManager.appendModeChange(mode, { goal: state.goal });
				}
			},
			sendHiddenMessage: async message => {
				await this.sendCustomMessage(
					{
						customType: message.customType,
						content: message.content,
						display: false,
						attribution: "agent",
					},
					{ deliverAs: message.deliverAs },
				);
			},
		});
		this.#cancelExitRecorder = postmortem.register(`agent-session:${this.sessionManager.getSessionId()}`, reason => {
			this.#recordSessionExit(reason);
		});
		this.#cancelFatalRecoveryHint = postmortem.registerFatalRecoveryHint(() => {
			const sessionId = this.sessionManager.getSessionId();
			// `--resume <id>` fails on a session that never reached disk (issue #8860), or whose
			// first remote write the exit aborts before the store confirms it.
			if (!sessionId || !this.sessionManager.isSessionConfirmedOnDisk()) return undefined;
			return {
				label: this.#agentId ?? (this.#agentKind === "main" ? "Main" : "Agent"),
				command: resumeCommand(sessionId),
			};
		});

		const advisorsHost: SessionAdvisorsHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			yieldQueue: this.yieldQueue,
			obfuscator: () => this.#obfuscator,
			imageDescriptions: config.imageDescriptions,
			providerSessionState: this.#providerSessionState,
			observeProviderLatches: options => this.observeProviderLatches(options),
			preferWebsockets: model => resolveWebsocketPreference(this.settings, model),
			onPayload: this.#onPayload,
			onResponse: this.#onResponse,
			onSseEvent: this.#onSseEvent,
			isDisposed: () => this.#isDisposed,
			abortInProgress: () => this.#abortInProgress,
			primaryRefused: () => {
				if (this.#refusalInForce()) return true;
				const reply = this.agent.state.messages.findLast(
					(message): message is AssistantMessage => message.role === "assistant",
				);
				return reply !== undefined && this.#recovery.isTerminalRefusal(reply);
			},
			planModeState: () => this.#planModeState,
			clientBridge: () => this.#clientBridge,
			emitSessionEvent: event => this.#emitSessionEvent(event),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			sendCustomMessage: (message, options) => this.sendCustomMessage(message, options),
			extractQueuedAdvisorCards: () => this.#extractQueuedAdvisorCards(),
			dropPendingAdvisorCards: () => {
				this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(message => !isAdvisorCard(message));
			},
			preserveAdvisorCard: card => this.#preserveAdvisorCard(card),
			hasDeliverableNextTurnMessages: () => this.#hasDeliverableNextTurnMessages(),
			convertToLlmForSideRequest: (messages, reader) =>
				this.#providerBoundary.convertToLlmForSideRequest(this.#withoutWithheldRecords(messages), reader),
			effectiveServiceTier: model => this.#models.effectiveServiceTier(model),
			resolveContextPromotionTarget: (model, contextWindow, signal) =>
				this.#maintenance.resolveContextPromotionTarget(model, contextWindow, signal),
			resolveCompactionModelCandidates: (model, availableModels) =>
				this.#maintenance.resolveCompactionModelCandidates(model, availableModels),
			resolveRetryFallbackRole: (selector, model, roleHint) =>
				this.#recovery.resolveRetryFallbackRole(selector, model, roleHint),
			retryFallbackChainKeys: (selector, model, options) =>
				this.#recovery.retryFallbackChainKeys(selector, model, options),
			findRetryFallbackCandidates: (role, selector, model) =>
				this.#recovery.findRetryFallbackCandidates(role, selector, model),
			isRetryFallbackSelectorSuppressed: selector => this.#recovery.isRetryFallbackSelectorSuppressed(selector),
			noteRetryFallbackCooldown: (selector, retryAfterMs, errorMessage) =>
				this.#recovery.noteRetryFallbackCooldown(selector, retryAfterMs, errorMessage),
			createCodexCompactionContext: createMaintenanceCodexCompactionContext,
			sessionId: () => this.sessionId,
			restrictOAuthAccounts: providerSessionId => this.#accountPoolScope?.restrict(providerSessionId),
			agentKind: () => this.#agentKind,
			getJudge: (purpose, settingsOverride) => this.#extensionRunner?.getJudge(purpose, settingsOverride),
		};
		const sharedTransformProviderContext = config.transformProviderContext;
		this.#advisors = new SessionAdvisors(advisorsHost, {
			enabled: cfgAdvisorEnabled.get(this.settings),
			tools: config.advisorTools,
			getToolContext: config.advisorGetToolContext,
			mcpResources: config.advisorMcpResources,
			watchdogPrompt: config.advisorWatchdogPrompt,
			sharedInstructions: config.advisorSharedInstructions,
			sharedMaxNotesPerUpdate: config.advisorSharedMaxNotesPerUpdate,
			contextPrompt: config.advisorContextPrompt,
			memoryPrompt: this.#currentAdvisorMemory(config.advisorMemoryPrompt),
			configs: config.advisorConfigs,
			configWarnings: config.advisorConfigWarnings,
			configDir: config.advisorConfigDir,
			streamFn: config.advisorStreamFn,
			createTransformProviderContext:
				config.createAdvisorTransformProviderContext ??
				(sharedTransformProviderContext ? () => sharedTransformProviderContext : undefined),
		});

		const maintenanceHost: SessionMaintenanceHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			prepareMemoryRequest: (signal, onRefusal) => this.#memory.prepareMemoryRequest(signal, "installed", onRefusal),
			admitCostCap: () => this.#costGate.admit(),
			isHeldEntry: entryId => this.#isHeldEntry(entryId),
			refusalInForce: () => this.#refusalInForce(),
			modelRegistry: this.#modelRegistry,
			extensionRunner: this.#extensionRunner,
			sideStreamFn: this.#sideStreamFn,
			providerSessionState: this.#providerSessionState,
			preferWebsockets: model => resolveWebsocketPreference(this.settings, model),
			model: () => this.model,
			thinkingLevel: () => this.thinkingLevel,
			isDisposed: () => this.#isDisposed,
			modelFallbackDisabled: () => this.#disableModelFallback,
			retryFallbackPrimary: () => this.#recovery.retryFallbackPrimary(),
			isStreaming: () => this.isStreaming,
			isSessionTransitioning: () => this.isSessionTransitioning,
			waitForIdle: () => this.waitForIdle(),
			promptGeneration: () => this.#promptGeneration,
			sessionId: () => this.sessionId,
			messages: () => this.messages,
			baseSystemPrompt: () => this.#tools.baseSystemPrompt,
			goalModeState: () => this.#goalModeState,
			planReferencePath: () => this.#planReferencePath,
			nonMessageTokenSource: () => this,
			hasExperimentalContextRolloverTools: () => {
				const enabled = this.#tools.getEnabledToolNames();
				for (const name in EXPERIMENTAL_CONTEXT_REQUIRED_TOOLS) {
					if (!enabled.includes(name) || !this.#tools.getToolByName(name)) return false;
				}
				return true;
			},
			takeExperimentalContextRolloverRequest: context => {
				for (const toolResult of context?.toolResults ?? []) {
					if (toolResult.isError) continue;
					const details =
						toolResult.toolName === "new_context"
							? [toolResult.details]
							: toolCommandDispatches(toolResult.toolName, toolResult)
									.filter(dispatch => dispatch.mode === "execute" && dispatch.tool === "new_context")
									.map(dispatch => dispatch.inner);
					if (details.some(detail => isRecord(detail) && detail.requested === true)) return true;
				}
				return false;
			},
			queueExperimentalContextNotesReminder: prompt => {
				if (this.#isDisposed) return;
				this.#experimentalContextNotesReminder = { prompt, generation: this.#promptGeneration };
			},
			memoryBackendSession: () => this,
			emitSessionEvent: (event, options) => this.#emitSessionEvent(event, options),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			onSpeculationChange: () => this.#emitSpeculationChange(),
			scheduleAgentContinue: options => this.#scheduleAgentContinue(options),
			scheduleCompactionContinuation: options => this.#scheduleCompactionContinuation(options),
			persistTurnMessagesForMidRunCompaction: context => this.#persistTurnMessagesForMidRunCompaction(context),
			findLastAssistantMessage: () => this.#findLastAssistantMessage(),
			abortDisconnected: async options => {
				await this.#abortDisconnected(options);
			},
			reconnectToAgent: () => this.#reconnectToAgent(),
			drainStrandedQueuedMessages: () => this.#drainStrandedQueuedMessages(),
			buildDisplaySessionContext: model => this.buildDisplaySessionContext(model),
			replaceMessagesFromSessionContext: messages => this.replaceMessagesFromSessionContext(messages),
			// The rewritten history carries no snapshot yet, so always build one.
			evalStateContextMessage: () => this.#buildEvalStateContextMessage([]),
			convertToLlmForSideRequest: (messages, reader, options) =>
				this.#providerBoundary.convertToLlmForSideRequest(this.#withoutWithheldRecords(messages), reader, options),
			imageDescriptionModel: reader => this.#providerBoundary.imageDescriptionModel(reader),
			prepareImageDescriptions: (messages, model, signal) =>
				this.#providerBoundary.prepareImageDescriptions(messages, model, signal),
			buildLiveProviderContext: async (summarized, retained, signal, model) => {
				// compact() rebuilds the previous summary message; send the live
				// agent's own one. Conversion caches key on message identity, so a
				// copy would re-render the bytes the live turns already sent.
				const liveSummary = this.agent.state.messages[0];
				const first = summarized[0];
				const history =
					first?.role === "compactionSummary" &&
					liveSummary?.role === "compactionSummary" &&
					liveSummary.timestamp === first.timestamp
						? [liveSummary, ...summarized.slice(1)]
						: summarized;
				// Transform the whole history as the live turn does, then cut it:
				// provider transforms (inline imaging, image budgets) decide per
				// request, so a separately transformed prefix can differ.
				const prefix = await this.convertMessagesToLlm(history, signal, model);
				const whole = await this.convertMessagesToLlm([...history, ...retained], signal, model);
				// Context hooks see each input whole and may place messages by position
				// (an extension reminder appended after the last message), so the history
				// converted alone need not lead the whole. Cutting at its length would then
				// carry kept turns into the summarized range: a kept tool batch without its
				// results, which replay pairs with "No result provided" (#22308). Cut where
				// the two conversions stop agreeing.
				let prefixLength = 0;
				while (
					prefixLength < prefix.length &&
					(prefix[prefixLength] === whole[prefixLength] ||
						Bun.deepEquals(prefix[prefixLength], whole[prefixLength]))
				) {
					prefixLength++;
				}
				// No memory check here: the compaction's send-time admission refuses a prompt a clear made stale, and
				// its recorded refusal ends the compaction instead of a failed build falling back to another protocol.
				const live = await this.agent.buildSideRequestContext(whole, undefined, signal);
				// Date/cwd reminder controls are the only messages the transforms
				// insert: count past them, and leave out any at the cut, so the kept
				// turns follow the summarized range directly.
				let cut = 0;
				for (let counted = 0; cut < live.messages.length && counted < prefixLength; cut++) {
					if (!isDateCwdReminderControl(live.messages[cut]!)) counted++;
				}
				const messages =
					this.#persistentThinking?.replayPrefix(live.messages, cut, model) ?? live.messages.slice(0, cut);
				return { ...live, messages };
			},
			obfuscateTextForProvider: text => this.#obfuscateTextForProvider(text),
			obfuscatePreparationForProvider: preparation => this.#obfuscatePreparationForProvider(preparation),
			getPromptCacheKeyForModel: model => this.getPromptCacheKeyForModel(model),
			conversationReasoningPolicy: model => this.conversationReasoningPolicy(model),
			closeCodexProviderSessionsForHistoryRewrite: () => this.#closeCodexProviderSessionsForHistoryRewrite(),
			resetCodexProviderAfterCompaction: compaction => this.#resetCodexProviderAfterCompaction(compaction),
			resetPlanReference: () => {
				this.#planReferenceSent = false;
			},
			syncTodoPhasesFromBranch: () => {
				this.#todo.syncFromBranch();
				this.#syncBranchRegistries();
			},
			resetAdvisorRuntimes: (reason, options) => this.#advisors.resetAllRuntimes(reason, options),
			rebaseAdvisorPrefix: reason => this.#advisors.rebaseDeliveredPrefixes(reason),
			rebaseAfterCompaction: () => {
				this.#stats.rebaseAfterCompaction();
				// The history the head's cache covered is gone: fold held drift into the head now.
				this.forceHeadFold().catch(error => {
					logger.warn("Head fold after compaction failed", { error: String(error) });
				});
			},
			shakeAnchorSnapshot: (assistant, tokensRemoved) => this.#stats.shakeAnchorSnapshot(assistant, tokensRemoved),
			getContextBreakdown: options => this.getContextBreakdown(options),
			getContextUsage: options => this.getContextUsage(options),
			getPromptCacheStatus: nowMs => this.getPromptCacheStatus(nowMs),
			isSpotlightCompactionAvailable: () => this.isSpotlightCompactionAvailable(),
			offersSpotlightCompaction: () => this.offersSpotlightCompaction(),
			shake: (mode, options) => this.shake(mode, options),
			dropImages: () => this.dropImages(),
			generateHandoffDocument: (customInstructions, options) =>
				this.#handoff.generateDocument(customInstructions, options),
			removeAssistantMessageFromActiveContext: message =>
				this.#recovery.removeAssistantMessageFromActiveContext(message),
			dropPersistedAssistantTurn: message => this.#recovery.dropPersistedAssistantTurn(message),
			retainTerminalFailure: message => {
				this.#prunedTerminalFailure = message;
			},
			runRecoveryCompactionWithRollback: (reason, message, options) =>
				this.#recovery.runRecoveryCompactionWithRollback(reason, message, options),
			parseRetryAfterMsFromError: errorMessage => this.#recovery.parseRetryAfterMsFromError(errorMessage),
			setModelTemporary: async (model, thinkingLevel, options) => {
				await this.#models.setModelTemporary(model, thinkingLevel, options, "automatic");
			},
			abort: options => this.abort(options),
		};
		this.#maintenance = new SessionMaintenance(maintenanceHost);
		this.addDisposer(
			this.agent.addBeforeModelCallHook((_signal, context) =>
				this.#maintenance.renderArchiveForModel(context.messages),
			),
		);
		this.addDisposer(
			this.agent.addBeforeModelCallHook((_signal, context) => {
				this.#modelRequest = { context: context.messages, written: undefined };
				this.#syncHeldRecords(context.messages);
			}),
		);
		// Every model call folds held head drift when that has become free (cold cache, forced event, model switch).
		this.addDisposer(this.agent.addBeforeModelCallHook(() => this.#tools.reconcileHead()));
		// Model and thinking changes are committed by the call that sends them, not when they are picked.
		this.addDisposer(this.agent.addBeforeModelCallHook(() => this.#commitRequestShape()));
		// A session that moves to another file gets a new id for the same list: no list write tells the todo backend.
		this.addDisposer(this.sessionManager.onPersistenceNotice(() => this.#mirrorTodoPhases()));
		// Past the cap, a run's model call is refused as that run's refusal before it is sent: nothing is billed, and the
		// input the request carried settles as refused. It runs before the session's gate, so the cap's reason wins.
		this.agent.addBeforeModelCallHook((_signal, _context, onRefusal) => {
			if (!this.#costGate.capped || (this.#isDisposed && agentOwners.get(this.agent) !== this)) return;
			const refusal = this.#costGate.check();
			if (!refusal) return;
			this.reportCostCapRefusal(refusal);
			const error = new CostCapError(refusal);
			onRefusal(error);
			throw error;
		});
		this.#syncSessionGate();

		const handoffHost: SessionHandoffHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			// The handoff sends the live prompt, a per-turn override included: the installed prompt must be current.
			prepareMemoryRequest: (signal, onRefusal) => this.#memory.prepareMemoryRequest(signal, "installed", onRefusal),
			modelRegistry: this.#modelRegistry,
			sideStreamFn: this.#sideStreamFn,
			obfuscator: () => this.#obfuscator,
			thinkingLevel: () => this.thinkingLevel,
			sessionId: () => this.sessionId,
			obfuscateTextForProvider: text => this.#obfuscateTextForProvider(text),
			convertMessagesToLlm: (messages, signal, model) => this.convertMessagesToLlm(messages, signal, model),
			sideRequestOptions: (model, sessionId, request) => this.sideRequestOptions(model, sessionId, request),
			prepareConversationRequest: (model, context, options) =>
				this.prepareConversationRequest(model, context, options),
			releaseSideSession: sessionId => this.releaseSideSession(sessionId),
		};
		this.#handoff = new SessionHandoff(handoffHost);

		this.#rehydrateCheckpointRewindState();

		// Always subscribe to agent events for internal handling
		// (session persistence, hooks, auto-compaction, retry logic)
		this.#unsubscribeAgent = this.agent.subscribe(this.#handleAgentEvent);
		this.#unsubscribeQueueChange = this.agent.onQueueChange(() => this.#handleAgentQueueChange());
		this.addDisposer(this.agent.onPauseChange(paused => this.#onAgentPauseChange(paused)));
		cfgModelRoles.listen(this, () => this.#advisors.reconcileModelRoles());
		// A role or thinking edit `/settings` or `cfg://` made to this session's preset: record it for a resume.
		this.addDisposer(this.settings.onSessionModelPresetEdit(() => this.#recordModelPreset()));
		// Re-derive the active model's effective context window when the
		// extended-context setting flips at runtime, or a per-model compaction
		// point moves past (or back inside) a standard window or is switched on/off: the registry
		// re-clamps (or restores) extended windows, and the live model object must
		// follow so compaction thresholds and context display react immediately.
		cfgExtendedContext.listen(this, () => this.#reapplyContextWindowPolicy());
		cfgCompactionModelThresholds.listen(this, () => this.#reapplyContextWindowPolicy());
		cfgCompactionModelThresholdsEnabled.listen(this, () => this.#reapplyContextWindowPolicy());
		cfgBrowserEnabled.listen(this, enabled => this.#reconcileEvalPreludeSetting("browser.enabled", enabled));
		cfgComputerEnabled.listen(this, enabled => this.#reconcileEvalPreludeSetting("computer.enabled", enabled));
		cfgRatchetEnabled.listen(this, enabled => this.#reconcileEvalPreludeSetting("ratchet.enabled", enabled));
		cfgArchiveEnabled.listen(this, enabled => this.#reconcileEvalPreludeSetting("archive.enabled", enabled));
		cfgCommitEnabled.listen(this, enabled => this.#reconcileEvalPreludeSetting("commit.enabled", enabled));
		cfgDisasmBackend.listen(this, backend =>
			this.#reconcileEvalPreludeSetting("disassembler.backend", backend !== undefined),
		);
		cfgBrowserIdleCloseSec.listen(this, seconds => {
			const ownerId = this.sessionManager.getSessionId() ?? "";
			// Any change invalidates the armed deadline: cancel first (its
			// sequence bump stops an in-flight sweep re-arming the old
			// value), then re-arm under the new one. A non-positive value
			// arms nothing, which is the disable path.
			cancelIdleCloseForOwner(ownerId);
			if (seconds > 0) {
				armIdleCloseForOwner(ownerId, seconds * 1000);
			}
		});

		// Config-declared resolution done against the catalog as it stands at
		// construction can be premature: background discovery is started
		// fire-and-forget (before the session in the SDK path, right after it in
		// the CLI path), so discovery-backed providers (e.g. GitHub Copilot, or a
		// models.yml LiteLLM provider with a cold cache) may not be populated yet.
		// Reactivate a `no_model` advisor (#9010), retract stale
		// retry.fallbackChains warnings (#10048), rebind the active model to
		// its refreshed same-selector entry (#10488), and surface registry
		// warnings discovery produced (e.g. an unreachable OLLAMA_BASE_URL)
		// once discovery settles.
		void this.#retryInactiveAdvisorAfterModelDiscovery();
		void this.#revalidateFallbackChainsAfterModelDiscovery();
		if (config.rebindModelAfterDiscovery) void this.#rebindActiveModelAfterModelDiscovery();
		void this.#surfaceModelRegistryWarningsAfterDiscovery();
		this.#watchWorkspaceAndPowerSettings();
		this.#watchSessionSettings();
		this.#watchModelAvailabilitySettings();
		// Last: makes the session addressable by its instance key (and, on a worker, published to main).
		registerLocalSession(this);
	}

	/** Registers teardown to run when this session is disposed (e.g. handle listeners bound to it). */
	addDisposer(dispose: () => void): void {
		this.#disposers.push(dispose);
	}

	/**
	 * Registers a release of memory held for this session, run after dispose's terminal flush and again once a
	 * run that outlived the dispose drain settles (it may refill what the first pass freed), so it must be repeatable.
	 */
	addRetainedMemoryRelease(release: () => void): void {
		this.#retainedMemoryReleases.push(release);
	}

	/**
	 * Opt this session in to autonomous idle maintenance (the idle recap and idle compaction, both governed by
	 * their settings); recaps reach the owner through `options.onRecap`. One scheduler per session: repeating the
	 * call keeps the first owner's options, so a view that re-asserts itself cannot duplicate work or displace them.
	 * A disposed session cannot start any. Teardown is registered with {@link addDisposer}.
	 */
	enableIdleMaintenance(options: IdleMaintenanceOptions = {}): void {
		if (this.#isDisposed || this.#idleMaintenance) return;
		// After a refused run the session starts no recap or compaction of its own until a new run ends.
		const maintenance = new IdleMaintenance(this, {
			...options,
			isBlocked: () =>
				this.#projectMoveInput !== undefined || options.isBlocked?.() === true || this.#refusalInForce(),
		});
		this.#idleMaintenance = maintenance;
		this.addDisposer(() => maintenance.dispose());
	}

	/**
	 * The owner's inputs to idle maintenance changed (draft, focus, a scheduled turn that went away): abort work
	 * that is no longer wanted and re-arm whatever the current idle stretch still owes. No-op until enabled.
	 */
	refreshIdleMaintenance(): void {
		this.#idleMaintenance?.refresh();
	}

	/**
	 * Capability settings change the live eval preludes; the browser toggle also
	 * re-filters its MCP tools first. An empty transcript rebuilds the system prompt to advertise
	 * them; mid-session the cached prompt stays byte-stable and the next user prompt carries a
	 * hidden prelude notice instead (see {@link SessionTools.takeEvalPreludeNotice}).
	 * A failed browser switch-on reverts to off.
	 */
	async #reconcileEvalPreludeSetting(
		path:
			| "browser.enabled"
			| "computer.enabled"
			| "ratchet.enabled"
			| "archive.enabled"
			| "commit.enabled"
			| "disassembler.backend",
		enabled: boolean,
	): Promise<void> {
		try {
			if (path === "browser.enabled" && this.#reconcileBrowserMcpFilter) {
				const tools = await this.#reconcileBrowserMcpFilter(enabled);
				await this.refreshMCPTools(tools);
			}
			if (this.agent.state.messages.length === 0) await this.proposeHeadRefresh();
		} catch (error) {
			if (path === "browser.enabled" && enabled && cfgBrowserEnabled.get(this.settings)) {
				cfgBrowserEnabled.override(this.settings, false);
			}
			logger.warn("Failed to reconcile eval prelude setting change", { path, error });
		}
	}

	/**
	 * `disabledProviders`: reads filter at use time; the catalog rebuild re-seeds
	 * re-enabled providers (implicit local servers, cached discoveries).
	 * `prewalk.enabled` (top-level sessions): arms the default hand-off or drops a
	 * pending one, effective from the next turn.
	 */
	#watchModelAvailabilitySettings(): void {
		cfgDisabledProviders.listen(this, () => this.#modelRegistry.reapplyModelPolicies());
		if (this.#agentKind !== "main") return;
		cfgPrewalkEnabled.listen(this, enabled => {
			if (!enabled) {
				this.#prewalk.disarm();
				return;
			}
			if (this.#prewalk.state) return;
			const prewalk = this.#resolveDefaultPrewalk();
			if (prewalk) this.#prewalk.arm(prewalk.target, prewalk.thinkingLevel);
		});
	}

	/** Resolves a prewalk target selector like `--prewalk-into`: role aliases, scoped models, match preferences. */
	#resolvePrewalkTarget(selector: string): Prewalk | string {
		const scoped = this.scopedModels.map(entry => entry.model);
		const resolved = resolveCliModel({
			cliModel: selector,
			modelRegistry: this.#modelRegistry,
			availableModels: scoped.length > 0 ? scoped : undefined,
			settings: this.settings,
			preferences: getModelMatchPreferences(this.settings),
		});
		const target = resolved.model;
		if (!target) return resolved.error ?? `model "${selector}" not found`;
		if (cfgOffline.get(this.settings) && target.provider !== this.model?.provider) {
			return "offline mode restricts automatic prewalk to the active provider";
		}
		if (cfgDisabledProviders.get(this.settings).includes(target.provider)) {
			return `provider "${target.provider}" is disabled`;
		}
		if (!this.#modelRegistry.hasConfiguredAuth(target)) return `no API key for ${target.provider}/${target.id}`;
		return { target, thinkingLevel: resolved.thinkingLevel };
	}

	/** Resolve the configured startup/new-session handoff using the settings-change selection path. */
	#resolveDefaultPrewalk(): Prewalk | undefined {
		const resolved = this.#resolvePrewalkTarget(cfgPrewalkInto.get(this.settings));
		if (typeof resolved !== "string") return resolved;
		this.emitNotice("warning", `Prewalk not armed: ${resolved}.`, "prewalk");
		return undefined;
	}

	#resolveAutoPrewalkTarget(selector = cfgPrewalkAutoTarget.get(this.settings)): Prewalk | undefined {
		const resolved = this.#resolvePrewalkTarget(selector);
		if (typeof resolved !== "string") return resolved;
		this.emitNotice("warning", `Auto-prewalk not armed: target "${selector}": ${resolved}.`, "prewalk");
		return undefined;
	}

	/**
	 * Applies session-level settings (queue modes, sampling, service tiers,
	 * advisors, think tool, skillful) to the live session whenever they change.
	 * Setters that persist route back here idempotently. `defaultThinkingLevel`
	 * is deliberately absent: it seeds new sessions, and a later write (config
	 * reload, another process, a parent session) must not override a running
	 * session's selection — the settings panel and `cfg://` apply it explicitly.
	 */
	#watchSessionSettings(): void {
		cfgSteeringMode.listen(this, mode => this.agent.setSteeringMode(mode));
		cfgFollowUpMode.listen(this, mode => this.agent.setFollowUpMode(mode));
		cfgInterruptMode.listen(this, mode => this.agent.setInterruptMode(mode));
		cfgSampling.listen(this, sampling => {
			this.#applySamplingOverrides(sampling);
			this.agent.minP = sampling.minP;
			this.agent.presencePenalty = sampling.presencePenalty;
			this.agent.repetitionPenalty = sampling.repetitionPenalty;
			this.agent.hideThinkingSummary = sampling.hideThinkingSummary;
		});
		cfgTierOpenai.listen(this, tier => this.setServiceTierFamily("openai", serviceTierSettingToTier(tier)));
		cfgTierAnthropic.listen(this, tier => this.setServiceTierFamily("anthropic", serviceTierSettingToTier(tier)));
		cfgTierGoogle.listen(this, tier => this.setServiceTierFamily("google", serviceTierSettingToTier(tier)));
		cfgTierDevin.listen(this, tier => this.setServiceTierFamily("devin", serviceTierSettingToTier(tier)));
		cfgAdvisorRuntimeInputs.listen(this, (next, previous) => {
			// A budget/tier edit rebuilds a running advisor (both are part of its
			// runtime signature) without overriding a session-only `/advisor` toggle.
			if (next.enabled !== previous.enabled) this.setAdvisorEnabled(next.enabled);
			else if (this.isAdvisorEnabled()) this.setAdvisorEnabled(true);
		});
		cfgExternalThinking.listen(this, async () => {
			try {
				await this.#tools.reconcileThinkTool();
			} catch (error) {
				this.emitNotice("error", `Failed to apply external thinking: ${callbackFailureText(error)}`);
			}
		});
		this.#skillfulApplied = cfgSkillful.get(this.settings);
		cfgSkillful.listen(this, skillful => this.#applySkillful(skillful));
	}

	/** Keeps workspace roots, the auto-QA prompt note, and the held power assertion in step with live settings. */
	#watchWorkspaceAndPowerSettings(): void {
		this.#settingsWorkspaceDirectories = cfgWorkspaceAdditionalDirectories.get(this.settings);
		this.#autoQaEnabled = isAutoQaEnabled(this.settings);
		cfgPowerSleepPrevention.listen(this, () => {
			// Swap the held assertion for the new mode mid-prompt; idle sessions
			// pick the mode up when the next prompt begins, and a parked one when
			// it resumes (see #onAgentPauseChange).
			if (this.#promptInFlightCount === 0 || this.agent.isPaused) return;
			this.#releasePowerAssertion();
			this.#acquirePowerAssertion();
		});
		cfgWorkspacePromptInputs.listen(this, async () => {
			const rootsChanged = await this.#syncSettingsWorkspaceDirectories();
			const autoQaEnabled = isAutoQaEnabled(this.settings);
			const autoQaChanged = autoQaEnabled !== this.#autoQaEnabled;
			this.#autoQaEnabled = autoQaEnabled;
			if ((rootsChanged || autoQaChanged) && !this.#isDisposed) await this.proposeHeadRefresh();
		});
	}

	/**
	 * Apply a `workspace.additionalDirectories` edit to the live session: roots
	 * dropped from the setting are removed, new ones added. Roots from `--add-dir`,
	 * `/add-dir`, or the resumed session header are left alone. Returns whether
	 * the session's workspace roots changed.
	 */
	async #syncSettingsWorkspaceDirectories(): Promise<boolean> {
		const previous = this.#settingsWorkspaceDirectories;
		const next = cfgWorkspaceAdditionalDirectories.get(this.settings);
		this.#settingsWorkspaceDirectories = next;
		let changed = false;
		for (const directory of previous) {
			if (next.includes(directory)) continue;
			if ((await this.sessionManager.removeWorkspaceDirectory(directory)) !== null) changed = true;
		}
		for (const directory of next) {
			if (previous.includes(directory)) continue;
			try {
				if ((await this.sessionManager.addWorkspaceDirectory(directory)) !== null) changed = true;
			} catch (error) {
				logger.warn("Skipping workspace.additionalDirectories entry", { directory, error: String(error) });
			}
		}
		return changed;
	}

	/** Model registry for API key resolution and model discovery */
	get modelRegistry(): ModelRegistry {
		return this.#modelRegistry;
	}

	/** Host policy inherited by forks and restored tasks. A bare/read-only session is external. */
	get backgroundLifecycle(): NonNullable<ToolSession["backgroundLifecycle"]> {
		return this.#evalToolSession?.backgroundLifecycle ?? "externalHost";
	}

	get timedPromotion(): boolean {
		return this.#evalToolSession?.timedPromotion !== false;
	}

	/** Only a committed change of session identity retires its leftovers; scan while its shells still hold them. */
	async #finishBashTransition(transition: BashSessionTransition, committed: boolean): Promise<void> {
		if (committed && transition.oldSessionId !== this.sessionManager.getSessionId()) {
			await this.#leftoverProcesses.reap(transition.oldSessionId);
		}
		this.#bash.finishSessionTransition(transition, committed);
	}

	get asyncJobManager(): AsyncJobManagerApi | undefined {
		return this.#asyncJobManager;
	}

	/**
	 * Allocator of the ids this session's subagents nest under in its artifacts
	 * directory; `/tan` claims clone ids from it so a tan and a task subagent
	 * never share an id (and so a transcript file).
	 */
	get agentOutputManager(): AgentOutputManager | undefined {
		return this.#evalToolSession?.agentOutputManager;
	}

	getAgentId(): string | undefined {
		return this.#agentId;
	}

	/** `"sub"` for a task subagent's session, else `"main"`. */
	get agentKind(): "main" | "sub" {
		return this.#agentKind;
	}

	/** Main session whose tree work spawned by this session joins. */
	getSpawnRootSessionId(): string | undefined {
		return this.#evalToolSession ? spawnRootSessionId(this.#evalToolSession) : this.sessionId;
	}

	/** Dequeue the next HARD forced tool choice for the upcoming LLM call, dropping
	 *  (and rejecting) one whose named tool is no longer active. */
	#nextHardToolChoice(): ToolChoice | undefined {
		const choice = this.#toolChoiceQueue.nextToolChoice();
		if (isToolChoiceActive(choice, this.agent.state.tools)) {
			return choice;
		}
		this.#toolChoiceQueue.reject("unavailable");
		return undefined;
	}

	/**
	 * The per-turn tool-choice directive for the agent loop's `getToolChoice`. Priority:
	 *   1. a HARD forced choice from the queue (genuine forces: user-force, eager-todo, …) —
	 *      consuming (advances the queue generator);
	 *   2. else, when a non-forcing preview is pending, a {@link SoftToolRequirement} — a
	 *      PEEK (advances/pops nothing), so the agent-loop injects the reminder once per head
	 *      and escalates to a forced call only if the model declines to
	 *      run `resolve` or `reject` (as `bash` commands or top-level tools). A compliant turn
	 *      pays ZERO tool_choice change (no prompt-cache messages-cache invalidation);
	 *   3. else undefined.
	 */
	nextToolChoiceDirective(): ToolChoiceDirective | undefined {
		const hard = this.#nextHardToolChoice();
		if (hard !== undefined) return hard;
		const head = this.#toolChoiceQueue.peekPendingHead();
		if (head !== undefined) {
			const toolCommands = this.#tools.activeToolCommands;
			return {
				soft: true,
				id: head.id,
				// Any `resolve`/`reject` call satisfies it; escalation forces `bash`, or `reject` (recoverable) when commands are inactive.
				toolName: toolCommands ? "bash" : REJECT_COMMAND_NAME,
				satisfies: isPreviewResolutionToolCall,
				unsatisfiedNotice: toolCall => buildResolveUnsatisfiedNotice(toolCall, head.sourceToolName),
				reminder: [buildResolveReminderMessage({ toolCommands }, head.sourceToolName)],
			};
		}
		return undefined;
	}

	/** Peek the head non-forcing pending preview invoker, for the preview-resolution dispatch. */
	peekPendingInvoker(): ((input: unknown) => Promise<unknown> | unknown) | undefined {
		return this.#toolChoiceQueue.peekPendingInvoker();
	}

	/** Clear stale non-forcing pending preview invokers after a resolve dispatch proves none can run. */
	clearPendingInvokers(): void {
		this.#toolChoiceQueue.clearPendingInvokers();
	}

	/**
	 * Force the next model call to target a specific active tool, then terminate
	 * the agent loop. Pushes a two-step sequence [forced, "none"] so the model
	 * calls exactly the forced tool once and then cannot call another.
	 */
	setForcedToolChoice(toolName: string): void {
		if (!this.getActiveToolNames().includes(toolName)) {
			throw new Error(`Tool "${toolName}" is not currently active.`);
		}

		const forced = buildNamedToolChoice(toolName, this.model);
		if (!forced || typeof forced === "string") {
			throw new Error("Current model does not support forcing a specific tool.");
		}

		this.#toolChoiceQueue.pushSequence([forced, "none"], {
			label: "user-force",
			onRejected: info => (info.reason === "unavailable" ? "drop_sequence" : "requeue"),
		});
	}

	/** The tool-choice queue: forces forthcoming tool invocations and carries handlers. */
	get toolChoiceQueue(): ToolChoiceQueue {
		return this.#toolChoiceQueue;
	}

	/** Peek the in-flight directive's invocation handler for the preview-resolution dispatch. */
	peekQueueInvoker(): ((input: unknown) => Promise<unknown> | unknown) | undefined {
		return this.#toolChoiceQueue.peekInFlightInvoker();
	}

	/** Plan-proposal handler consulted by `propose` while plan mode is active. */
	#planProposalHandler: PlanProposalHandler | undefined;

	/**
	 * The installed handler; while plan mode is active without one (a host that never installed it, or a mode
	 * switch that dropped it), proposing still validates the plan and returns it for review.
	 */
	peekPlanProposalHandler(): PlanProposalHandler | undefined {
		if (this.#planProposalHandler) return this.#planProposalHandler;
		return this.#planModeState?.enabled ? title => this.preparePlanForReview(title) : undefined;
	}

	/** The handler can ask the user to approve the plan mid-turn (ACP), so it runs as a {@link waitForUser}. */
	setPlanProposalHandler(handler: PlanProposalHandler | null): void {
		this.#planProposalHandler = handler
			? (title, signal) => this.waitForUser(() => handler(title, signal))
			: undefined;
	}

	#sessionBeforeSwitchReconciler: (() => Promise<void>) | undefined;

	setSessionBeforeSwitchReconciler(reconciler: (() => Promise<void>) | null): void {
		this.#sessionBeforeSwitchReconciler = reconciler ?? undefined;
	}

	#sessionSwitchReconciler: (() => Promise<void>) | undefined;

	setSessionSwitchReconciler(reconciler: (() => Promise<void>) | null): void {
		this.#sessionSwitchReconciler = reconciler ?? undefined;
	}

	/**
	 * Re-anchor mode state to the session a branch or `/new` just minted. Both
	 * mint a new session id/file, so without this the interactive-mode reconciler
	 * keeps the previous session's transient mode: a stale vibe owner scope trips
	 * the guard in `VibeRuntime.#persistModeExit` after a branch (issue #10468),
	 * and plan/goal mode keeps running in a new session that records no mode
	 * (issue #14653). Mirrors the reconcile step `switchSession` runs for the same
	 * reason. Best-effort: a reconcile failure must not roll back an
	 * otherwise-successful transition.
	 */
	async #reconcileModeAfterTransition(): Promise<void> {
		try {
			await this.#sessionSwitchReconciler?.();
		} catch (error) {
			logger.warn("Failed to reconcile session mode after session transition", {
				sessionFile: this.sessionFile,
				error,
			});
		}
	}

	/** Provider-scoped mutable state store for transport/session caches. */
	get providerSessionState(): Map<string, ProviderSessionState> {
		return this.#providerSessionState;
	}

	/** Request preference from the live setting for the current model's API. */
	get preferWebsockets(): boolean | undefined {
		return resolveWebsocketPreference(this.settings, this.model);
	}

	getHindsightSessionState(): HindsightSessionState | undefined {
		return this.#hindsightSessionState;
	}

	/** Whether the hindsight memory backend is active for this session. */
	get hindsightActive(): boolean {
		return this.#hindsightSessionState !== undefined;
	}

	setHindsightSessionState(state: HindsightSessionState | undefined): HindsightSessionState | undefined {
		const previous = this.#hindsightSessionState;
		this.#hindsightSessionState = state;
		return previous;
	}

	getMnemopiSessionState(): MnemopiSessionState | undefined {
		return getMnemopiSessionState(this);
	}

	/** TTSR manager for time-traveling stream rules */
	get ttsrManager(): TtsrManager | undefined {
		return this.#ttsr.manager;
	}

	/** Secret obfuscator, when secrets are configured; /share redaction reuses it. */
	get obfuscator(): SecretObfuscator | undefined {
		return this.#obfuscator;
	}

	/** Open the user's saved-secret store only when listing, saving, or introducing a reference. */
	get userSecretStore() {
		return this.#secrets.store;
	}

	/** Authorize an explicitly supplied value for this session and its tools. */
	registerNamedSecret(id: string, value: string, options?: { ephemeral?: boolean }) {
		return this.#secrets.register(id, value, options);
	}

	/** Introduce one explicitly referenced saved secret without disclosing its value. */
	async activateNamedSecret(id: string) {
		const safe = this.#providerBoundary.obfuscateText(id);
		if (safe !== id) {
			this.emitNotice("warning", "Unknown secret reference");
			return undefined;
		}
		const atom = await this.#secrets.activate(id);
		if (!atom && this.#secrets.enabled) {
			this.emitNotice(
				"warning",
				`Unknown secret @s:${id} — add it with /secrets add ${id} or omp secrets add ${id}`,
			);
		}
		return atom;
	}

	/** Whether a TTSR abort is pending (stream was aborted to inject rules) */
	get isTtsrAbortPending(): boolean {
		return this.#ttsr.abortPending;
	}

	/** Whether an expected internal plan-mode abort is pending. Consumed by
	 *  `#handleAgentEvent` to stamp `SILENT_ABORT_MARKER` on the next aborted
	 *  assistant message_end; callers clear it in `finally`. */
	get isPlanInternalAbortPending(): boolean {
		return this.#planInternalAbortPending;
	}

	/** Arm the silent-abort marker for the next aborted assistant message_end.
	 *  Caller MUST clear via `clearPlanInternalAbortPending()` in a `finally`
	 *  to guarantee no leak. */
	markPlanInternalAbortPending(): void {
		this.#planInternalAbortPending = true;
	}

	/** Unconditionally clear the silent-abort flag. Idempotent: safe when the
	 *  flag was never set OR was already consumed by `#handleAgentEvent`. */
	clearPlanInternalAbortPending(): void {
		this.#planInternalAbortPending = false;
	}

	getAsyncJobSnapshot(options?: { recentLimit?: number }): AsyncJobSnapshot | null {
		const manager = this.#asyncJobManager;
		return manager ? asyncJobSnapshot(manager, this.#agentId, options) : null;
	}

	/**
	 * Live widgets of this session's running async jobs (the owner scope of
	 * {@link getAsyncJobSnapshot}), in job order. Reading a widget marks it
	 * shown, which is what lets its spec be written.
	 */
	getRunningJobWidgets(): JobWidgetEntry[] {
		const manager = this.#asyncJobManager;
		return manager ? runningJobWidgets(manager, this.#agentId) : [];
	}

	/**
	 * Async jobs of this agent and every subagent below it: the running ones and
	 * the `recentLimit` (default 10) newest settled ones across the tree, with the subagents
	 * that own them and the ancestors linking those to this agent. Lineage comes
	 * from the agent registry, falling back to the task job that runs a subagent
	 * once its registry entry is gone.
	 */
	getAsyncJobTree(options?: { recentLimit?: number }): AsyncJobTree | null {
		const manager = this.#asyncJobManager;
		return manager ? asyncJobTree(manager, this.#agentId, options) : null;
	}

	/**
	 * Asks for the captions of the running commands in this agent's job tree
	 * (see {@link getAsyncJobTree}), for a listing that prints them (`/jobs full`).
	 */
	requestJobCaptions(): void {
		const manager = this.#asyncJobManager;
		if (manager) requestJobTreeCaptions(manager, this.#agentId);
	}

	/**
	 * Inspect one async job in this agent's tree (see {@link getAsyncJobTree}):
	 * its command, live pids, exit status and output. Undefined when the job is
	 * unknown, owned outside the tree, or evicted.
	 */
	inspectAsyncJob(id: string): AsyncJobInspection | undefined {
		const manager = this.#asyncJobManager;
		return manager ? inspectAsyncJob(manager, this.#agentId, id) : undefined;
	}

	/** Cancel a running async job this session owns; false when there is none by that id. */
	cancelAsyncJob(id: string): boolean {
		const manager = this.#asyncJobManager;
		return manager !== undefined && cancelOwnedAsyncJob(manager, this.#agentId, id);
	}

	/**
	 * Hands this agent's running background bash jobs to `ownerId` (its parent) so they outlive its
	 * run: the parent receives their results and may wait on or cancel them, and their `notify`
	 * matches stop reaching this session. The open run is re-checked and ends once nothing else can
	 * wake it. Eval cells and child agents stay: they cannot outlive this session. Returns the jobs
	 * handed over. Called by the task executor when a subagent finishes (`task.pendingJobs`).
	 */
	handOffBashJobs(ownerId: string): HandedOffJob[] {
		const manager = this.#asyncJobManager;
		if (!manager || !this.#agentId) return [];
		const jobs = manager.transferJobs(this.#agentId, ownerId);
		if (jobs.length) this.#notifyWakeState();
		return jobs;
	}

	/**
	 * Cancel async jobs registered by *this* agent only. Used by lifecycle
	 * transitions (newSession, switchSession, handoff, dispose) so a subagent
	 * cleans up its own background work without touching its parent's jobs.
	 *
	 * Cleanup runs against this session's scoped manager: running jobs are
	 * cancelled, finished rows are evicted with their pending deliveries, and any
	 * async-result follow-up already queued for injection is dropped. Subagents have
	 * unique agent ids and inherit the parent's manager to clean up their own
	 * jobs. A secondary in-process top-level session gets no scoped manager,
	 * because it defaults to `MAIN_AGENT_ID`; reaching through the global
	 * singleton would tear down the owning primary session's bash/task jobs at
	 * dispose time (issue #1923).
	 *
	 * No-op when no manager is reachable or this session has no agent id.
	 *
	 * The transition also abandons an open run: nothing left can resume it, and the
	 * transcript it belonged to is being replaced, so it closes without `agent_end`.
	 */
	#cancelOwnAsyncJobs(reason?: unknown): void {
		if (this.#runActive) this.#closeRun();
		this.#asyncJobManager?.tailCursors.forgetReader(this.#agentId ?? "");
		if (!this.#agentId) return;
		releaseCompletionHandles(this.#agentId);
		releaseJudgmentBatches(this.#agentId);
		WorkPoolRegistry.global().releaseOwner(this.#agentId);
		const manager = this.#asyncJobManager;
		manager?.closeOwnerJobs(this.#agentId, this.backgroundLifecycle, reason);
		manager?.evictCompletedJobs({ ownerId: this.#agentId });
		// Invalidate this owner's in-flight/drained deliveries and open notify
		// channels against the new generation, then drop any follow-up already
		// queued, so a prior session's background job cannot inject into the next
		// transcript.
		this.#asyncDeliveryEpoch += 1;
		this.#waveClaims.clear();
		this.yieldQueue.clear("async-result");
		this.yieldQueue.clear(ASYNC_NOTIFY_MESSAGE_TYPE);
		this.yieldQueue.clear("passive-job-result");
		this.yieldQueue.clear("passive-job-notify");
	}

	/**
	 * What can resume this session's run without user input once its model loop
	 * stops, whether or not a loop is live now:
	 * - owned background jobs still running with an unsuppressed delivery, or whose
	 *   result is queued or in flight to this session (acknowledged and `wait`-watched
	 *   jobs never wake it, nor does an observed job or a `/tan`: see `holdsOwnerRun`);
	 * - child agents whose own run is open, unless blocked until this agent acts
	 *   (waiting on them would deadlock) or running a `/tan` (the user's work, not this
	 *   agent's); their message wakes this run, so they do not count in plan mode or
	 *   while a driver holds this session's IRC wakes;
	 * - results or peer messages already queued for a wake turn (wakes parked for a
	 *   later run of their own do not count).
	 *
	 * Undefined when nothing can: a client deferring agent-initiated turns, or a user
	 * interrupt that stopped the run (until a later turn ends on its own), folds every
	 * delivery into context instead of waking. While a paused run has wake sources it
	 * awaits them; the stop-time passes (todo reminder, `session_stop` hooks, idle
	 * compaction) defer to the run's end.
	 */
	get wakeSources(): WakeSources | undefined {
		return this.#wakeSources();
	}

	/** Named advisors the run is parked on at a turn boundary (see `advisor_catchup_start`); else undefined. */
	get advisorCatchup(): readonly string[] | undefined {
		return this.#advisors.catchupAdvisors;
	}

	#ownerWake(): OwnerWake {
		const manager = this.#asyncJobManager;
		const registry = this.#agentRegistry;
		return readsOwnerWakeOnMain(manager, registry)
			? manager.ownerWake(registry, this.#agentId)
			: computeOwnerWake(manager, registry, this.#agentId);
	}

	#wakeSources(): WakeSources | undefined {
		return this.#agentInitiatedTurnsSuppressed() ? undefined : this.#wakeSourcesOf(this.#ownerWake());
	}

	#wakeSourcesOf(wake: OwnerWake): WakeSources | undefined {
		// A child wakes this run only with a message. Plan mode folds messages into context
		// without a turn, and a driver holding wakes parks them for a later run of their own.
		const agents = this.#canWakeFromChild() ? wake.agents : [];
		const jobs = wake.jobs;
		const queued = this.#hasQueuedWake();
		if (jobs.length === 0 && agents.length === 0 && !queued) return undefined;
		return { jobs, agents, queued };
	}

	#canWakeFromChild(): boolean {
		return !this.#planModeState?.enabled && this.#ircWakeHolds === 0;
	}

	#hasQueuedWake(): boolean {
		// Delivered but not injected yet: the sink queued the async-result follow-up and the
		// manager no longer reports the job, or a peer message waits for its wake turn. Wakes
		// parked under a wake hold or pooled contract belong to a later run, not this one:
		// counting them would hold the run open against the very driver that parked them.
		return (
			this.yieldQueue.hasDeliverable(ASYNC_RESULT_MESSAGE_TYPE) ||
			this.yieldQueue.hasDeliverable(ASYNC_NOTIFY_MESSAGE_TYPE) ||
			this.yieldQueue.hasDeliverable(LAUNCH_COMPLETION_MESSAGE_TYPE) ||
			this.#irc.hasWakeable() ||
			this.#ircWakesAwaitingCompaction > 0
		);
	}

	/**
	 * Whether nothing the session did not schedule itself may start a turn: a client deferring
	 * agent-initiated turns, or a user interrupt that stopped the run (until a later turn ends
	 * on its own), folds every delivery into context instead.
	 */
	#agentInitiatedTurnsSuppressed(): boolean {
		if (this.#projectMoveInput || this.#clientBridge?.deferAgentInitiatedTurns) return true;
		return this.#advisors.autoResumeSuppressed && !this.#turnSettledSinceUserInterrupt;
	}

	/**
	 * Whether the agent acts again without anyone messaging it: its turn is streaming or a
	 * continuation is scheduled, or {@link hasWakeAfterTurn}. Agents waiting on this one read
	 * it through the registry to tell whether their answer can still come.
	 */
	get hasPendingWake(): boolean {
		return this.isStreaming || this.#postPromptTasks.size > 0 || this.hasWakeAfterTurn();
	}

	/** Part of the pending-wake decision the publisher can read without asking main. */
	get pendingWake(): PendingWake {
		if (this.isStreaming || this.#postPromptTasks.size > 0) return true;
		const pending = this.#wakeAfterTurn();
		if (typeof pending === "boolean" || readsOwnerWakeOnMain(this.#asyncJobManager, this.#agentRegistry)) {
			return pending;
		}
		return hasOwnerWake(this.#ownerWake(), pending);
	}

	/** Registry the mirror uses for child and wait state when both wake inputs live on main. */
	get agentRegistry(): AgentRegistryApi | undefined {
		return this.#agentRegistry;
	}

	/**
	 * Whether something besides the current turn starts this agent's next one: queued input a drain would deliver
	 * (steering, follow-up, IRC; not the input a refused request left withheld), a live service it owns, or a
	 * {@link wakeSources} entry. A background job of a subagent that waits on this agent does not count: it cannot settle
	 * before this agent acts. Without one, the agent stays idle once its turn ends until messaged.
	 */
	hasWakeAfterTurn(): boolean {
		const pending = this.#wakeAfterTurn();
		return typeof pending === "boolean" ? pending : hasOwnerWake(this.#ownerWake(), pending);
	}

	#wakeAfterTurn(): PendingWake {
		if (this.agent.hasDeliverableQueuedMessages() || this.#irc.hasPending()) return true;
		if (this.#evalToolSession && hasLiveOwnedService(this.#evalToolSession)) return true;
		if (this.#agentInitiatedTurnsSuppressed()) return false;
		if (this.#hasQueuedWake()) return true;
		return this.#canWakeFromChild() ? "jobs-or-agents" : "jobs";
	}

	/**
	 * The turn-end stall guard: the run is about to settle (pause or end) while agents stay
	 * blocked on this one (see {@link stalledWaiters}) and nothing will wake it, so continue it
	 * once with a notice naming them, at most once per (waiter, ask) pair. Suppressed like
	 * every automatic continuation: aborts, a successful `yield`, disposal, and suppressed
	 * agent-initiated turns. Returns whether the notice turn was scheduled.
	 */
	#continueForStalledWaiters(): boolean {
		const registry = this.#agentRegistry;
		const agentId = this.#agentId;
		if (!registry || !agentId || this.#isDisposed || this.#abortInProgress || this.#yieldTerminationPending) {
			return false;
		}
		if (this.#agentInitiatedTurnsSuppressed()) return false;
		const waiters = stalledWaiters(registry, agentId);
		if (waiters.length === 0 || this.hasWakeAfterTurn()) return false;
		const notice = this.#stallGuard.take(waiters);
		if (!notice) return false;
		this.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: notice }],
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#scheduleAgentContinue({ source: "stalled-waiters", generation: this.#promptGeneration });
		return true;
	}

	/** A run is open: from its first `agent_start` until its `agent_end`, paused stretches included. */
	get isRunActive(): boolean {
		return this.#runActive;
	}

	/**
	 * Wait until no run is active: the open run ended (or a transition abandoned it)
	 * and no follow-up started another. Resolves at once when none is, and on dispose.
	 */
	async waitForRunEnd(): Promise<void> {
		await this.waitForIdle();
		while (this.#runActive && !this.#isDisposed) {
			await this.#runEnded?.promise;
			await this.waitForIdle();
		}
	}

	/**
	 * Whether a steer is being prepared or waits in the agent queue. The task executor checks this
	 * at a terminal `yield`: an admitted steer extends the run instead of being replayed after it.
	 */
	hasQueuedSteering(): boolean {
		return this.#preparingSteers.size > 0 || this.agent.peekSteeringQueue().length > 0;
	}

	/** True while a submission has been admitted but has not yet started a turn, queued, or bailed. */
	get hasAdmittedSubmission(): boolean {
		return this.#admittedSubmissionCount > 0;
	}

	/** The session tree's cost gate; a root session's is replaced on `/new` and on a switch to another saved session. */
	get costGate(): CostGateApi {
		return this.#costGate;
	}

	/** The latest model request the cost gate refused; print and RPC modes report it as the run's stop reason. */
	get costCapRefusal(): CostCapRefusal | undefined {
		return this.#costCapRefusal;
	}

	/** Records and announces a refused request of this session's own agent loop. */
	reportCostCapRefusal(refusal: CostCapRefusal): void {
		this.#costCapRefusal = refusal;
		this.emitNotice("error", refusal.message, COST_GATE_NOTICE_SOURCE);
	}

	/**
	 * Records and announces a cost-cap refusal of a prompt about to start its run; `undefined` lets it through. The
	 * prompt starts no run, so the session's hold counts the refusal.
	 */
	#refuseOverCostCap(): CostCapRefusal | undefined {
		const refusal = this.#costGate.check();
		if (!refusal) return undefined;
		this.reportCostCapRefusal(refusal);
		this.#hold.refuse();
		return refusal;
	}

	/** A gate seeded with this session file's recorded spend. */
	#createCostGate(): CostGate {
		return new CostGate(this.settings, this.sessionManager.getUsageStatistics().cost, message =>
			this.emitNotice("warning", message, COST_GATE_NOTICE_SOURCE),
		);
	}

	/**
	 * After `/new` or a switch to another saved session, a root session's spend starts
	 * from that file's recorded spend. Fork, branch and `/btw` continue the same
	 * conversation in this process and keep the gate, so they never restore budget.
	 * Requests still in flight finish on the gate they started on; subagents keep
	 * the tree's gate they were given.
	 */
	#reseedCostGate(): void {
		if (this.#ownsCostGate) this.#costGate = this.#createCostGate();
	}

	/** Resolves once every currently admitted submission has dispatched, queued, or bailed. */
	waitForAdmittedSubmissions(): Promise<void> {
		if (this.#admittedSubmissionCount === 0) return Promise.resolve();
		this.#admittedSubmissionsSettled ??= Promise.withResolvers<void>();
		return this.#admittedSubmissionsSettled.promise;
	}

	/**
	 * Resolves once `isStreaming` is false: no agent loop runs and no prompt or continuation is in
	 * flight. Resolves at once when it already is, and on dispose. Unlike {@link waitForIdle}, it
	 * also waits out a prompt or continuation still in flight before (or after) its loop runs.
	 */
	async waitForStreamEnd(): Promise<void> {
		while (this.isStreaming && !this.#isDisposed) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#inFlightDrainWaiters.add(resolve);
			try {
				// Agent activity outside any in-flight bracket has no drain to wake on,
				// so race agent.waitForIdle() with disposal waking #inFlightDrainWaiters.
				await (this.#promptInFlightCount === 0 ? Promise.race([this.agent.waitForIdle(), promise]) : promise);
			} finally {
				this.#inFlightDrainWaiters.delete(resolve);
			}
		}
	}

	/**
	 * Resolves once `queuedMessageCount` is 0: no displayable steers, follow-ups, or counted
	 * pending next-turn messages remain. Resolves at once when it already is, and on dispose.
	 */
	async waitForQueueDrain(): Promise<void> {
		while (this.queuedMessageCount > 0 && !this.#isDisposed) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#queueDrainWaiters.add(resolve);
			await promise;
		}
	}

	/** Run session work outside an agent run (prompt setup, manual maintenance) under the agent's log context. */
	#inLogContext<T>(work: () => T): T {
		return this.agent.logContext ? logger.withContext(this.agent.logContext, work) : work();
	}

	async #admitSubmission<T>(work: () => Promise<T>): Promise<T> {
		while (this.#projectMoveInput) await this.#projectMoveInput.promise;
		this.#admittedSubmissionCount++;
		try {
			if (this.hasPendingDeferredExtensions) await this.loadDeferredExtensions();
			return await this.#inLogContext(work);
		} finally {
			if (--this.#admittedSubmissionCount === 0) this.#scheduleRunCheck();
			this.#projectMoveWake?.();
			if (this.#admittedSubmissionCount === 0 && this.#admittedSubmissionsSettled) {
				const settled = this.#admittedSubmissionsSettled;
				this.#admittedSubmissionsSettled = undefined;
				settled.resolve();
			}
		}
	}

	/**
	 * Delivery sink for async jobs owned by this agent: format the result
	 * (spilling oversized output to an artifact), enqueue it as an async-result
	 * follow-up, and settle only after the yield queue injects or discards it.
	 * This keeps the job body recoverable through `proc://` while injection is pending.
	 * A `/tan` job's completion takes {@link #deliverTanResult} instead.
	 */
	#staleJobDelivery(manager: AsyncJobManagerApi, job?: AsyncJob): boolean {
		if (!job) return false;
		const current = manager.getJob(job.id);
		if (current && (current.generation !== job.generation || current.ownerId !== this.#agentId)) return true;
		return (
			job.holdsRun === false &&
			this.backgroundLifecycle === "externalHost" &&
			(!this.#runActive || job.generation <= this.#passiveCutoff)
		);
	}

	async #deliverAsyncJobResult(
		manager: AsyncJobManagerApi,
		jobId: string,
		text: string,
		job?: AsyncJob,
	): Promise<void> {
		if (this.#isDisposed) return;
		if (this.#staleJobDelivery(manager, job)) throw new Error(CLOSED_ASYNC_DELIVERY);
		if (manager.isDeliverySuppressed(jobId)) throw new Error(yieldQueueStaleMessage("async-result"));
		const tanRequest = job?.request;
		if (job && tanRequest !== undefined) {
			await this.#deliverTanResult(jobId, job, tanRequest);
			return;
		}
		// A tangent's later turns answer messages the user sent it, in its card: never this agent.
		if (job?.agentId !== undefined && this.#isTangent(job.agentId)) return;
		// Snapshot the generation before the async format step: a `/new` during it
		// bumps the epoch, so this delivery belongs to the replaced session and
		// must not enqueue — the suppression marker alone is unreliable because
		// job-id reuse clears it.
		const epoch = this.#asyncDeliveryEpoch;
		if (job?.deliveryGroup !== undefined) return this.#deliverWave(manager, job, text, epoch);
		const entry = await this.#asyncResultEntry(manager, jobId, text, job, epoch);
		if (!entry) return;
		const passive = job?.holdsRun === false;
		const delivery = this.yieldQueue.enqueueWithReceipt<AsyncResultEntry>(
			passive ? "passive-job-result" : "async-result",
			entry,
		);
		if (!passive) return delivery;
		try {
			await delivery;
		} catch (error) {
			if (this.#staleJobDelivery(manager, job)) throw new Error(CLOSED_ASYNC_DELIVERY);
			if (manager.isDeliverySuppressed(jobId)) throw new Error(yieldQueueStaleMessage("async-result"));
			throw error;
		}
	}

	/**
	 * One formatted async-result entry; undefined once the session, its generation, or the delivery moved on.
	 * `checkSuppressed: false` leaves the watch/acknowledgement check to the caller (see {@link #deliverWave}).
	 */
	async #asyncResultEntry(
		manager: AsyncJobManagerApi,
		jobId: string,
		text: string,
		job: AsyncJob | undefined,
		epoch: number,
		checkSuppressed = true,
	): Promise<AsyncResultEntry | undefined> {
		const formatted = await this.#formatAsyncResultForFollowUp(text, job?.latestDetails?.meta);
		if (this.#isDisposed) return;
		if (epoch !== this.#asyncDeliveryEpoch || this.#staleJobDelivery(manager, job))
			throw new Error(CLOSED_ASYNC_DELIVERY);
		if (checkSuppressed && manager.isDeliverySuppressed(jobId))
			throw new Error(yieldQueueStaleMessage("async-result"));
		const durationMs = job ? Math.max(0, (job.endTime ?? Date.now()) - job.startTime) : undefined;
		return { jobId, result: formatted, job, durationMs, epoch };
	}

	/**
	 * A released `wake: "all"` wave queues one delivery per member; formatting each on its own could reorder them,
	 * or split them across follow-ups when an artifact write outlasts the idle window. The first member to arrive
	 * formats every member still owed and enqueues them together in registration order; the others take the
	 * receipts it left them.
	 */
	async #deliverWave(manager: AsyncJobManagerApi, job: AsyncJob, text: string, epoch: number): Promise<void> {
		// The release queues its members synchronously, so one microtask later every one of them is pending.
		await Promise.resolve();
		const claimed = this.#waveClaims.get(job.id);
		if (claimed) {
			this.#waveClaims.delete(job.id);
			if (claimed.generation === job.generation) return claimed.receipt;
		}
		if (this.#isDisposed) return;
		// A wait may have started watching this member since the sink's first check: leave it owed, not delivered.
		if (manager.isDeliverySuppressed(job.id)) throw new Error(yieldQueueStaleMessage("async-result"));
		// Job rows list in registration order; this member reads as the row its delivery carries.
		const members = manager
			.getAllJobs({ ownerId: job.ownerId })
			.filter(
				member =>
					member.id === job.id ||
					(member.deliveryGroup === job.deliveryGroup &&
						this.#waveClaims.get(member.id)?.generation !== member.generation &&
						this.#waveQueued.get(member.id) !== member.generation &&
						manager.isDeliveryPending(member.id) &&
						!manager.isDeliverySuppressed(member.id)),
			)
			.map(member => (member.id === job.id ? job : member));
		if (!members.includes(job)) members.unshift(job);
		const receipts = members.map(member => {
			const receipt = Promise.withResolvers<void>();
			// A sibling whose delivery never arrives (consumed meanwhile) leaves its receipt unobserved.
			receipt.promise.catch(() => {});
			if (member !== job)
				this.#waveClaims.set(member.id, { generation: member.generation, receipt: receipt.promise });
			return receipt;
		});
		const entries = await Promise.allSettled(
			members.map(member => {
				const result = member === job ? text : member.status === "completed" ? member.resultText : member.errorText;
				return this.#asyncResultEntry(manager, member.id, result ?? "", member, epoch, false);
			}),
		);
		// Receipts before `next` are settled or handed to the yield queue.
		let next = 0;
		try {
			// Judged once, after every member formatted: a watch that began or ended mid-format must not split the wave.
			// A member a `wait` watches without having consumed it defers the whole wave; each member's delivery retries,
			// or comes back when the watch ends, and the next batch collects them together.
			const deferred = members.some(
				member => manager.isDeliverySuppressed(member.id) && !manager.isJobResultConsumed(member.id),
			);
			for (; next < entries.length; next++) {
				const settled = entries[next]!;
				const index = next;
				const { resolve, reject } = receipts[index]!;
				if (settled.status === "rejected") {
					reject(settled.reason);
					continue;
				}
				const entry = settled.value;
				if (deferred) {
					reject(new Error(yieldQueueStaleMessage("async-result")));
					continue;
				}
				if (!entry) {
					resolve();
					continue;
				}
				// Consumed meanwhile (a `wait` took it): superseded, as when the check ran inside the format step.
				if (manager.isDeliverySuppressed(entry.jobId)) {
					reject(new Error(yieldQueueStaleMessage("async-result")));
					continue;
				}
				const generation = members[index]!.generation;
				this.#waveQueued.set(entry.jobId, generation);
				this.yieldQueue
					.enqueueWithReceipt<AsyncResultEntry>("async-result", entry)
					.finally(() => {
						if (this.#waveQueued.get(entry.jobId) === generation) this.#waveQueued.delete(entry.jobId);
					})
					.then(resolve, reject);
			}
			// A sibling consumed meanwhile (a `wait` took it) never delivers: drop the claim its delivery would have taken.
			for (const member of members) {
				const claim = this.#waveClaims.get(member.id);
				if (claim?.generation !== member.generation) continue;
				if (!manager.isDeliveryPending(member.id) || manager.isDeliverySuppressed(member.id))
					this.#waveClaims.delete(member.id);
			}
		} catch (error) {
			// A manager read failed (a worker's RPC can time out): settle every receipt not yet handed off and drop its
			// claim, so each of those members' deliveries retries instead of awaiting a batch that never finishes.
			for (let index = next; index < members.length; index++) {
				const receipt = receipts[index]!;
				receipt.reject(error);
				const memberId = members[index]!.id;
				if (this.#waveClaims.get(memberId)?.receipt === receipt.promise) this.#waveClaims.delete(memberId);
			}
		}
		return receipts[members.indexOf(job)]!.promise;
	}

	/**
	 * Whether agent `id` is a `/tan` clone of this session: a `/tan` job ran it, or the shown
	 * branch records its dispatch or its result.
	 */
	#isTangent(id: string): boolean {
		if (this.#asyncJobManager?.getAllJobs().some(job => job.request !== undefined && job.agentId === id)) return true;
		return this.sessionManager
			.getBranch()
			.some(
				entry =>
					entry.type === "custom_message" &&
					(entry.customType === TAN_RESULT_MESSAGE_TYPE ||
						entry.customType === BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE) &&
					isRecord(entry.details) &&
					entry.details.agentId === id,
			);
	}

	/**
	 * A finished `/tan` never starts or extends a turn: the tangent was the user's
	 * work, not this agent's. The user sees its breadcrumb now; the model gets a
	 * hidden record linking the clone's output, appended now when idle, else with
	 * the next prompt (see {@link buildTanResultMessages}).
	 */
	async #deliverTanResult(jobId: string, job: AsyncJob, request: string): Promise<void> {
		// The clone's spend as its observer last reported it: the card's head shows it.
		const progress = this.#subagentObservers?.getSession(job.agentId ?? jobId)?.progress;
		const { breadcrumb, record } = buildTanResultMessages(jobId, job, request, {
			...(progress?.cost ? { cost: progress.cost } : {}),
			...(progress?.tokens ? { tokens: progress.tokens } : {}),
		});
		await this.sendCustomMessage(breadcrumb);
		await this.sendCustomMessage(record, { deliverAs: "nextTurn" });
	}

	/**
	 * Judge for TTSR `question` rules per `ttsr.judge`, used by live judging and
	 * `/omfg` validation. `auto` requires the judge role to resolve to a native
	 * System One model, since every completed output may cost a request. Rebuilt
	 * per call so model, credential, and session switches apply.
	 */
	ruleJudge(): Judge | undefined {
		const mode = cfgTtsrJudge.get(this.settings);
		if (mode === "off" || (mode === "auto" && !hasNativeJudge(this.settings, this.#modelRegistry, this.model)))
			return undefined;
		return resolveJudge({
			settings: this.settings,
			registry: this.#modelRegistry,
			sessionModel: this.model,
			sessionId: this.sessionId,
			metadataResolver: provider => this.agent.metadataForProvider(provider),
			purpose: "ttsr",
			onUsage: journalJudgmentUsage(this.sessionManager),
			telemetry: this.agent.telemetry,
			cache: sharedJudgmentCache(),
		});
	}

	/**
	 * Judge that picks the chart of a multi-series assistant table under
	 * `tui.autoGraph: smart`. Rebuilt per call so model, credential, and session
	 * switches apply.
	 */
	tableChartJudge(): ChainJudge {
		return resolveJudge({
			settings: this.settings,
			registry: this.#modelRegistry,
			sessionModel: this.model,
			sessionId: this.sessionId,
			metadataResolver: provider => this.agent.metadataForProvider(provider),
			purpose: "auto-graph",
			onUsage: journalJudgmentUsage(this.sessionManager),
			telemetry: this.agent.telemetry,
			cache: sharedJudgmentCache(),
		});
	}

	/**
	 * Non-interrupting delivery: mid-run the warning joins the next step; an idle
	 * session starts a turn so the agent can act on it. Persisting the message
	 * records the rules as injected (see #persistMessageEnd).
	 */
	async #deliverRuleWarning(content: string, ruleNames: string[]): Promise<void> {
		if (this.#isDisposed) return;
		await this.sendCustomMessage(
			{ customType: "ttsr-injection", content, display: false, details: { rules: ruleNames }, attribution: "agent" },
			{ deliverAs: "aside" },
		);
	}

	async #formatAsyncResultForFollowUp(result: string, meta?: OutputMeta): Promise<string> {
		if (result.length <= ASYNC_INLINE_RESULT_MAX_CHARS) {
			return result;
		}
		// Strip the already-rendered source notice before taking the smaller preview,
		// then retain its capture warning once even when the original footer is elided.
		const body = meta?.artifactError ? stripOutputNotice(result, meta).trimEnd() : result;
		const preview = `${body.slice(0, ASYNC_PREVIEW_MAX_CHARS)}\n\n[Output truncated. Showing first ${ASYNC_PREVIEW_MAX_CHARS.toLocaleString()} characters.]`;
		if (meta?.artifactError) return `${preview}\n[${formatArtifactErrorNotice(meta.artifactError)}]`;
		// The producing tool's output sink already mirrored the raw stream to an
		// artifact; `result` is its elided inline body, so link the raw capture.
		// The capture lacks notices the tool appended after the stream (exit code,
		// wall time, timeout), so the preview keeps `result`'s tail as well.
		const rawArtifactId =
			meta?.truncation?.artifactId ?? meta?.limits?.columnTruncated?.artifactId ?? meta?.minimized?.artifactId;
		if (rawArtifactId) {
			const headTail = truncateMiddle(result, {
				maxBytes: ASYNC_PREVIEW_MAX_CHARS,
				maxHeadBytes: ASYNC_PREVIEW_MAX_CHARS - ASYNC_PREVIEW_TAIL_CHARS,
			}).content;
			return `${headTail}\nFull output: ${spillUrl(rawArtifactId)}`;
		}
		try {
			const { path: artifactPath, id: artifactId } = await this.sessionManager.allocateArtifactPath();
			if (artifactPath && artifactId) {
				await writeArtifact(artifactPath, result);
				return `${preview}\nFull output: ${spillUrl(artifactId)}`;
			}
		} catch (error) {
			logger.warn("Failed to persist async follow-up artifact", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return preview;
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Emit an event to all listeners */
	#emit(event: AgentSessionEvent): void {
		// Listener array is copy-on-write (see `subscribe`), so iterating the
		// current array is safe against (un)subscribes made by a listener.
		for (const l of this.#eventListeners) {
			try {
				const result = l(event) as unknown;
				// Listener may be an async function whose returned Promise we don't await;
				// attach a catch so a rejection does not become an unhandled rejection.
				if (isPromise(result)) {
					result.catch(err => {
						logger.warn("AgentSession listener rejected", {
							error: callbackFailureText(err),
						});
					});
				}
			} catch (err) {
				logger.warn("AgentSession listener threw", {
					error: callbackFailureText(err),
				});
			}
		}
	}

	#emitRunState(state: "running" | "idle"): void {
		if (state === "idle") this.#runStartedAt = undefined;
		else this.#runStartedAt ??= Date.now();
		for (const listener of this.#runStateListeners) {
			try {
				listener(state);
			} catch (error) {
				logger.warn("AgentSession run-state listener threw", {
					error: callbackFailureText(error),
				});
			}
		}
	}

	#emitSpeculationChange(): void {
		for (const listener of this.#speculationListeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("AgentSession speculation listener threw", {
					error: callbackFailureText(error),
				});
			}
		}
	}

	/**
	 * Emit a UI-only notice to the session. Surfaces in interactive mode as a
	 * `showWarning` / `showError` / `showStatus` line; non-interactive modes
	 * receive the event through the normal subscribe stream.
	 *
	 * Notices are NOT added to agent state and never reach the LLM — use this
	 * for out-of-band conditions the user should see but the model shouldn't
	 * react to (e.g. background queue flush failures).
	 */
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void {
		this.#emit({ type: "notice", level, message, source });
	}

	/** Prompts scheduled with `/schedule`; inert until a host calls `start()`. */
	get scheduledPrompts(): PromptScheduler {
		return this.#scheduledPrompts;
	}

	/** Whether a collab guest mirrors this session, so the host runs its turns. */
	get isCollabReplica(): boolean {
		return this.#collabReplica;
	}

	/**
	 * Mark this session as a collab guest's replica, or release it. While marked, no local
	 * request is sent: a prompt, side turn, side request, compaction or branch summary throws
	 * {@link CollabReplicaTurnError}, idle compaction skips, and scheduled prompts wait. Any
	 * other main-loop request (continue, retry, queued input) is refused in the session's
	 * stream. The host owns the conversation; a local turn would run the
	 * host's transcript on this process's credentials and break the host's prompt cache.
	 */
	setCollabReplica(replica: boolean): void {
		this.#collabReplica = replica;
	}

	/**
	 * Send a due scheduled prompt as the user's turn, queued behind a running one. A prompt the
	 * session refuses before taking it goes back to the host like any dropped prompt.
	 */
	async #deliverScheduledPrompt(scheduled: ScheduledPrompt): Promise<ScheduledPromptDelivery> {
		if (this.#isDisposed || this.#collabReplica) return "busy";
		if (this.isCompacting) return "busy";
		const admitted = Promise.withResolvers<void>();
		let taken = false;
		const run = this.prompt(scheduled.text, {
			streamingBehavior: "followUp",
			userInitiated: true,
			// The person wrote it before any refusal, but its timer firing is not their answer to one: after a refused
			// run it starts a run of its own and leaves the held input for the person's next prompt.
			hostTurn: true,
			onPromptAdmitted: () => {
				taken = true;
				admitted.resolve();
			},
		});
		try {
			await Promise.race([admitted.promise, run]);
		} catch (error) {
			if (error instanceof AgentBusyError) return "busy";
			this.#promptDropped?.({
				text: scheduled.text,
				reason: `Scheduled prompt #${scheduled.id} was not sent: ${callbackFailureText(error)}`,
			});
			return "done";
		}
		if (taken) {
			run.catch((error: unknown) =>
				this.emitNotice(
					"error",
					`Scheduled prompt #${scheduled.id} failed: ${callbackFailureText(error)}`,
					"schedule",
				),
			);
		}
		return "done";
	}

	/**
	 * When the active model's account can send again (epoch ms), from what omp knows: the
	 * provider's usage-limit headers, the newest usage-limit error, and the account's usage
	 * windows (refreshed here). Undefined when none of them says.
	 */
	async resolveRateLimitResetAt(signal?: AbortSignal): Promise<number | undefined> {
		const model = this.model;
		if (!model) return undefined;
		const provider = model.provider;
		let reports = this.#usageReports;
		try {
			reports = (await this.fetchUsageReports(signal)) ?? reports;
		} catch (error) {
			logger.debug("Usage reports unavailable for the rate-limit reset", { error: String(error) });
		}
		const identity = sessionActiveAccount(this.#modelRegistry.authStorage, provider, this.sessionId);
		const limits = (reports ?? []).flatMap(report =>
			report.provider !== provider
				? []
				: report.limits.filter(
						limit =>
							(!limit.scope.modelId || limit.scope.modelId === model.id) &&
							(!identity || limitMatchesActiveAccount(report, limit, identity)),
					),
		);
		const resetsAtSec = this.getUsageLimitState()?.resetsAtSec;
		return resolveRateLimitResetAt({
			nowMs: Date.now(),
			blockedUntil: [
				resetsAtSec === undefined ? undefined : resetsAtSec * 1000,
				this.#recovery.usageLimitResetAt(provider),
			],
			limits,
		});
	}

	#recordToolExecutionStart(event: Extract<AgentEvent, { type: "tool_execution_start" }>): void {
		const data: ToolExecutionStartData = {
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			startedAt: new Date().toISOString(),
		};
		// The assistant message already persists the full arguments; store only
		// the command/path projection the resume warning renders.
		const args = summarizeToolArguments(event.args);
		if (args) data.args = args;
		if (event.intent) data.intent = event.intent;
		this.sessionManager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, data);
	}

	/**
	 * Persist a returned call's background job's settled frame. The call's own result predates the job's
	 * end, so transcripts rebuilt from the session take the call's output and changed files from this entry.
	 */
	#recordJobResult({ toolCallId, toolName, partialResult }: ToolExecutionUpdateEvent): void {
		const data: JobResultData = { toolCallId, toolName, result: partialResult };
		this.sessionManager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, data);
	}

	#recordSessionExit(reason: postmortem.Reason | "dispose"): void {
		if (this.#exitRecorded) return;
		this.#exitRecorded = true;
		const pendingToolCalls = collectPendingToolCalls(this.sessionManager.getBranch());
		if (
			pendingToolCalls.length === 0 &&
			!this.sessionManager.getEntries().some(entry => entry.type === "message" && entry.message.role === "assistant")
		) {
			return;
		}
		// Another live process owns the session, so this process wrote nothing to
		// it (its first write would have moved it to a sibling it owns). Writing
		// the marker would fork the conversation into an "open-elsewhere" copy
		// just to say a reader exited, and any pending tool calls are the owner's.
		if (this.sessionManager.isOwnedElsewhere()) return;
		const kind: SessionExitData["kind"] =
			reason === "dispose" || reason === postmortem.Reason.MANUAL
				? "normal"
				: reason === postmortem.Reason.UNCAUGHT_EXCEPTION || reason === postmortem.Reason.UNHANDLED_REJECTION
					? "fatal"
					: reason === postmortem.Reason.EXIT
						? "process_exit"
						: "signal";
		const data: SessionExitData = {
			reason,
			kind,
			recordedAt: new Date().toISOString(),
		};
		if (pendingToolCalls.length > 0) data.pendingToolCalls = pendingToolCalls;
		try {
			this.sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, data);
			this.sessionManager.flushSync();
			// Only pending tool calls or an abnormal teardown are noteworthy; a
			// clean dispose logs at debug so routine exits don't read as problems.
			const exitLog = pendingToolCalls.length > 0 || kind !== "normal" ? logger.warn : logger.debug;
			exitLog("Session exit recorded", {
				sessionId: this.sessionManager.getSessionId(),
				sessionFile: this.sessionManager.getSessionFile(),
				reason,
				kind,
				pendingToolCalls: pendingToolCalls.length,
			});
		} catch (error) {
			logger.error("Failed to record session exit", {
				sessionId: this.sessionManager.getSessionId(),
				sessionFile: this.sessionManager.getSessionFile(),
				reason,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#queuedExtensionEvents: AgentSessionEvent[] = [];
	#drainingExtensionEvents = false;

	#queueExtensionEvent(event: AgentSessionEvent): void {
		this.#queuedExtensionEvents.push(event);
		if (this.#drainingExtensionEvents) return;
		this.#drainingExtensionEvents = true;
		queueMicrotask(() => void this.#drainExtensionEvents());
	}

	async #drainExtensionEvents(): Promise<void> {
		try {
			while (this.#queuedExtensionEvents.length > 0) {
				const batch = this.#queuedExtensionEvents;
				this.#queuedExtensionEvents = [];
				for (const event of batch) {
					try {
						await this.#emitExtensionEvent(event);
					} catch {
						// A failed notification must not hold later updates in the queue.
					}
				}
			}
		} finally {
			this.#drainingExtensionEvents = false;
		}
	}

	async #emitSessionEvent(event: AgentSessionEvent, options: { detachExtensions?: boolean } = {}): Promise<void> {
		if (event.type === "tool_execution_update") {
			// Returned background calls have no later tool result to persist their
			// terminal frame. Keep the latest update for future focus rebuilds;
			// logical session transitions clear the cache.
			this.#activeToolExecutionUpdates.set(event.toolCallId, event);
			if (isSettledJobFrame(event.partialResult.details) && this.#runningJobCalls.delete(event.toolCallId)) {
				this.#recordJobResult(event);
			}
		} else if (event.type === "tool_execution_end") {
			const frame = this.#activeToolExecutionUpdates.get(event.toolCallId);
			this.#activeToolExecutionUpdates.delete(event.toolCallId);
			if (asyncJobState(event.result.details) === "running") {
				// A job that settled before its call returned already sent its last frame.
				if (frame && isSettledJobFrame(frame.partialResult.details)) this.#recordJobResult(frame);
				else this.#runningJobCalls.add(event.toolCallId);
			}
		}
		if (event.type === "message_update") {
			this.#emit(event);
			// Per-delta hot path: only queue the serialized extension emit when
			// something listens (`#emitExtensionEvent` would return immediately).
			if (this.#extensionRunner?.hasHandlers("message_update")) this.#queueExtensionEvent(event);
			return;
		}
		// Deliver synchronously before awaiting extension notifications. This keeps
		// starts/results in emission order without letting a stalled observer block
		// unrelated events, mid-turn maintenance, or queued steering. `agent_end` needs
		// no deferral: #checkRun emits it only once no prompt is in flight.
		this.#emit(event);
		const extensionEmit = this.#emitExtensionEvent(event);
		if (options.detachExtensions) {
			void extensionEmit.catch(error => {
				logger.warn("Detached session event extension emit failed", {
					type: event.type,
					error,
				});
			});
		} else {
			await extensionEmit;
		}
	}

	// Track last assistant message for auto-compaction check
	#lastAssistantMessage: AssistantMessage | undefined = undefined;
	/**
	 * Tool calls emitted by assistant turns of the current agent run. A mid-turn
	 * transcript rebuild keeps only these unpaired calls live; calls left unpaired
	 * by earlier runs (interrupted, host restarted) must not be revived as active.
	 */
	#runToolCallIds = new Set<string>();

	/** Tool calls emitted by assistant turns of the current agent run (see `buildTranscriptSessionContext`). */
	get runToolCallIds(): ReadonlySet<string> {
		return this.#runToolCallIds;
	}
	/**
	 * Terminal failure whose turn was pruned from history at settle: a classifier
	 * refusal (#3591) or an abandoned length-stop recovery. Retained until the next
	 * run starts so post-settle readers ({@link getLastAssistantMessage}: print
	 * mode, task executor) still see the terminal error instead of a silently
	 * successful-looking state, and manual retry can resume the failed request.
	 * Cleared when the conversation is replaced.
	 */
	#prunedTerminalFailure: AssistantMessage | undefined = undefined;

	/**
	 * In-flight {@link #dispatchAgentEvent} promises. agent-core invokes the
	 * event subscriber fire-and-forget, so a `message_end`/`agent_end` handler
	 * can still be awaiting extension/subscriber/maintenance work — and thus its
	 * `sessionManager`/`agent.state` append — after `agent.waitForIdle()`
	 * resolves. Dispose drains this set so the late append lands *before* the
	 * memory release, never after it.
	 */
	#inFlightEventHandlers = new Set<Promise<void>>();

	/**
	 * In-flight `agent_end` maintenance dispatches — the only event handlers that
	 * can schedule retries/continuations. `abort()` drains just these: other
	 * handlers may sit in extension notification hooks for the full handler
	 * timeout, and their post-notification work is fenced by `#promptGeneration`.
	 */
	#inFlightAgentEndMaintenance = new Set<Promise<void>>();

	/**
	 * Subscriber entry point. Delegates to {@link #dispatchAgentEvent} and
	 * records the dispatch in {@link #inFlightEventHandlers} until it settles so
	 * {@link #drainInFlightEventHandlers} can await the session's async
	 * event/persistence pipeline during teardown.
	 */
	#handleAgentEvent = (event: AgentEvent): Promise<void> => {
		const processing = this.#dispatchAgentEvent(event);
		this.#inFlightEventHandlers.add(processing);
		void processing.finally(() => this.#inFlightEventHandlers.delete(processing)).catch(() => {});
		return processing;
	};

	/**
	 * Await only message persistence already in flight at call time.
	 *
	 * Focus attach uses this after subscribing to the target so a tool result
	 * emitted during the focus blackout is present in the transcript rebuild.
	 * This intentionally excludes agent_end maintenance, which may perform
	 * provider-backed compaction and must not block switching sessions.
	 */
	async settleInFlightMessagePersistence(): Promise<void> {
		await Promise.allSettled(this.#pendingMessageEndPersistence.values());
	}

	/**
	 * Await every in-flight event handler (and any it chains into) so a late
	 * message/entry append cannot land after the caller clears session memory.
	 * The agent must already be idle — otherwise new events keep arriving and
	 * this never drains.
	 */
	async #drainInFlightEventHandlers(): Promise<void> {
		while (this.#inFlightEventHandlers.size > 0) {
			await Promise.allSettled(this.#inFlightEventHandlers);
		}
	}

	/** Await every in-flight `agent_end` maintenance pass, including ones started while waiting. */
	async #drainAgentEndMaintenance(): Promise<void> {
		while (this.#inFlightAgentEndMaintenance.size > 0) {
			await Promise.allSettled(this.#inFlightAgentEndMaintenance);
		}
	}

	/** Internal handler for agent events - shared by subscribe and reconnect.
	 *
	 * `agent_end` handling schedules deferred post-prompt recovery work
	 * (retries, compaction continuations, context promotion). It is invoked
	 * fire-and-forget by the agent's synchronous `#emit`, and only reaches
	 * `#checkCompaction` after several internal awaits. `prompt()` runs
	 * `#waitForPostPromptRecovery()` the instant `agent.prompt()` resolves — which
	 * can land BEFORE the handler registers its tasks, so the wait would observe an
	 * empty task set and return early, letting a deferred continuation/promotion race
	 * prompt completion. Tracking the `agent_end` handler as a post-prompt task
	 * that is registered SYNCHRONOUSLY (before the first await) closes that window:
	 * `#postPromptTasksPromise` is set the moment `#emit` invokes this handler, so
	 * the recovery wait always sees the in-flight handler and blocks until it — and
	 * everything it schedules — settles. */
	#dispatchAgentEvent = async (event: AgentEvent): Promise<void> => {
		// Revoke before the first await: delayed end-of-turn maintenance must
		// never revoke a foreground-control grant acquired by a later prompt.
		const computerControlRevocation =
			event.type === "agent_end"
				? revokeComputerControlForOwner(this.#eval.getKernelOwnerId(), { preserveCanvas: true })
				: undefined;
		// Only the user's own prompt, steer or follow-up lifts the computer-use stop their Escape set;
		// synthetic continues and agent-sent messages (subagent budget steers) never do.
		if (
			event.type === "message_start" &&
			isUserAuthoredMessage(event.message) &&
			!(event.message.role === "user" && (event.message.synthetic || event.message.attribution === "agent"))
		) {
			resumeComputerUseForOwner(this.#eval.getKernelOwnerId());
		}
		if (event.type === "tool_execution_end" && this.#isTerminalYieldToolResult(event)) {
			const alreadyTerminated = this.#synchronouslyTerminatedYieldToolCallIds.delete(event.toolCallId);
			if (!alreadyTerminated) {
				this.#advisors.prepareForTerminalYieldAdvisorDrain();
				this.#markTerminalYieldToolCall(event.toolCallId);
				this.agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
			}
		}
		if (event.type !== "agent_end") {
			const processing = this.#processAgentEvent(event);
			if ((event.type === "message_start" || event.type === "message_end") && isAdvisorCard(event.message)) {
				this.#advisors.trackCardEvent(processing);
			}
			return processing;
		}
		const loopEpoch = this.#runEpoch;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#trackPostPromptTask(promise);
		this.#inFlightAgentEndMaintenance.add(promise);
		try {
			// Maintenance starts now, not behind the revocation ack: it classifies this run's end
			// against live abort state, and a deferred start lets `abort()` settle first, so a
			// deliberate empty abort reads as a reasonless one and is auto-retried.
			await Promise.all([this.#processAgentEvent(event), computerControlRevocation]);
		} catch (error) {
			// Post-turn maintenance (compaction, pruning rewrites, hooks) threw before
			// publishing the settle. Without it the run never reports idle and every
			// surface keeps showing a working turn that will never finish.
			logger.error("agent_end maintenance failed", { error });
			const message = callbackFailureText(error);
			this.emitNotice("warning", `Post-turn maintenance failed: ${message}`, "agent-end");
			if (this.#settledAgentEnd !== event) this.#endLoop(event, [...this.agent.state.messages], loopEpoch);
		} finally {
			this.#inFlightAgentEndMaintenance.delete(promise);
			resolve();
		}
	};

	/** Commit messages in emission order without waiting for notification listeners. */
	#queueMessageEndPersistence(
		message: AgentMessage,
		promptGeneration: number,
		place: RunChainPlace | undefined,
	): Promise<void> {
		const key = sessionMessagePersistenceKey(message);
		const pending = this.#messageEndPersistenceTail
			.then(() => this.#persistMessageEnd(message, promptGeneration, place))
			.finally(() => {
				if (key !== undefined && this.#pendingMessageEndPersistence.get(key) === pending) {
					this.#pendingMessageEndPersistence.delete(key);
				}
			});
		if (key !== undefined) this.#pendingMessageEndPersistence.set(key, pending);
		this.#messageEndPersistenceTail = pending.catch(() => {});
		return pending;
	}

	async #waitForSessionMessagePersistence(message: AgentMessage): Promise<void> {
		const key = sessionMessagePersistenceKey(message);
		if (!key) return;
		await this.#pendingMessageEndPersistence.get(key);
	}

	/**
	 * Index every message entry on the current branch by persistence key, so
	 * the mid-run-compaction planner can ask "is this turn message already on
	 * the branch?" in O(1). The set is memoized through the current leaf path
	 * and validated at use time against a (session file, leaf id) anchor.
	 *
	 * The mid-run ordering check uses key identity alone: same-key content
	 * variants are one logical message at this boundary, because otherwise a
	 * display-side rewrite can make the assistant look missing after its tool
	 * results have already persisted.
	 *
	 * Coherency is anchor-based, not invalidation-based: every branch mutation
	 * (rewind, branch switch, new session, custom-entry append) changes the
	 * session manager's leaf id or session file, so `#ensurePersistedMessageKeys`
	 * detects staleness itself and rebuilds. No mutation call site has to
	 * remember to invalidate anything.
	 *
	 * Pre-#3629 the equivalent was `sessionManager.getBranch()` called twice
	 * per turn message, each call rebuilding the path via O(n²) `unshift` and
	 * structurally JSON-comparing every entry — seconds of synchronous work
	 * per `onTurnEnd` on a long session and the load-bearing source of the
	 * `ui.loop-blocked` warnings in the bug report.
	 */
	#indexPersistedMessageKeys(): Set<string> {
		return this.#ensurePersistedMessageKeys();
	}

	#persistedMessageKeysAnchor(): string {
		return `${this.sessionManager.getSessionFile() ?? ""}\u0000${this.sessionManager.getLeafId() ?? ""}`;
	}

	#ensurePersistedMessageKeys(): Set<string> {
		const anchor = this.#persistedMessageKeysAnchor();
		let cache = this.#persistedMessageKeys;
		if (cache === undefined || cache.anchor !== anchor) {
			cache = { anchor, keys: this.#buildPersistedMessageKeySet() };
			this.#persistedMessageKeys = cache;
		}
		return cache.keys;
	}

	#buildPersistedMessageKeySet(): Set<string> {
		const keys = new Set<string>();
		for (const entry of this.sessionManager.getBranchView()) {
			if (entry.type !== "message") continue;
			const key = sessionMessagePersistenceKey(entry.message);
			if (key !== undefined) keys.add(key);
		}
		return keys;
	}

	/**
	 * True when {@link message} is structurally identical to a message already
	 * appended to the current branch. Uses the current branch's memoized
	 * persistence-key cache for the common missing-key case, and only walks the
	 * branch to verify content when a key hit could be a rare collision.
	 *
	 * Error turns need one extra discriminator. An empty error turn carries no
	 * content at all, so every failed attempt of one retry saga serializes to the
	 * same `[]` — and when two attempts land in the same wall-clock millisecond
	 * (mocked/zero retry delay, or a fast provider failure) they also share a
	 * persistence key of `assistant:<ts>:<provider>:<model>::error`. Content
	 * equality alone then reports the aggregated terminal turn ("Retry budget
	 * exhausted after N retries: …") as a duplicate of the attempt error it
	 * supersedes, and the session journal silently loses the record of why the
	 * run stopped. The failure text is the only thing that distinguishes them.
	 */
	#sessionMessageAlreadyPersisted(message: AgentMessage): boolean {
		const key = sessionMessagePersistenceKey(message);
		if (key === undefined) return false;
		const keys = this.#ensurePersistedMessageKeys();
		if (!keys.has(key)) return false;
		const branch = this.sessionManager.getBranchView();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.type !== "message") continue;
			if (sessionMessagePersistenceKey(entry.message) !== key) continue;
			if (!sameMessageContent(entry.message, message)) continue;
			if (
				entry.message.role === "assistant" &&
				message.role === "assistant" &&
				entry.message.errorMessage !== message.errorMessage
			) {
				continue;
			}
			return true;
		}
		return false;
	}

	#appendSessionMessage(
		message:
			| Message
			| CustomMessage
			| HookMessage
			| BashExecutionMessage
			| PythonExecutionMessage
			| FileMentionMessage,
	): string {
		const cache = this.#persistedMessageKeys;
		const wasFresh = cache !== undefined && cache.anchor === this.#persistedMessageKeysAnchor();
		const entryId = this.sessionManager.appendMessage(message);
		markSessionEntry(message, entryId);
		this.#rekeyHeldRecord(message, entryId);
		if (message.role === "assistant") {
			(message as PersistedAssistantMessage)[kPersistedSessionEntryId] = entryId;
		}
		const key = sessionMessagePersistenceKey(message);
		if (wasFresh && cache && key) {
			cache.keys.add(key);
			cache.anchor = this.#persistedMessageKeysAnchor();
		}
		return entryId;
	}

	#persistSessionMessageIfMissing(message: AgentMessage): void {
		if (
			message.role !== "user" &&
			message.role !== "developer" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "fileMention"
		) {
			return;
		}
		if (this.#sessionMessageAlreadyPersisted(message)) return;
		if (message.role === "assistant") {
			const assistantMsg = message as AssistantMessage;
			if (this.#recovery.isClassifierRefusal(assistantMsg)) return;
			if (isEmptyErrorTurn(assistantMsg)) return;
			if (assistantMsg.stopReason !== "aborted" && assistantMsg.stopReason !== "error" && assistantMsg.usage) {
				assistantMsg.contextSnapshot = {
					promptTokens: calculatePromptTokens(assistantMsg.usage),
					...this.#stats.nonMessageSnapshot(),
					compactionEpoch: this.#stats.compactionEpoch,
				};
			}
		}
		const skipPersistedRewindResult =
			message.role === "toolResult" &&
			semanticToolResult(message.toolName, message)?.toolName === "rewind" &&
			this.#rewoundToolResultIds.delete(message.toolCallId);
		if (!skipPersistedRewindResult) {
			this.#appendSessionMessage(message);
		}
	}

	/**
	 * Session transitions (`/compact`, `/new`, session switch) disconnect before
	 * `await abort()`, so what the abort settles into the transcript reaches no
	 * persisting handler: the turn it cuts short mid-stream, the results it gives
	 * that turn's calls or a running tool, and input the agent held until the
	 * provider accepted its request (a prompt behind its derived notice). Record
	 * them as their `message_end` would, before the transition rewrites or leaves
	 * the session; otherwise the session file lacks what the transcript holds,
	 * and a call is left without a result that replay fills in with a synthetic
	 * one. A tool result qualifies only when the turn that made its call is on
	 * the branch: the last assistant turn before the disconnect, persisted at its
	 * `message_end`, or the cut-short turn once recorded here (a refused turn
	 * keeps a refusal record instead, so its results would be orphans). A
	 * successful `rewind` result is the exception: the aborted turn never applies
	 * it, so recording "rewind requested" would claim a branch cut that never
	 * happened.
	 */
	async #persistMessagesEndedWhileDisconnected(): Promise<void> {
		const start = this.#disconnectedMessageCount;
		if (start === undefined) return;
		// Once per disconnect: the transition may replace the agent's messages next (compaction, reset).
		this.#disconnectedMessageCount = undefined;
		const messages = this.agent.state.messages;
		let lastAssistant: AgentMessage | undefined;
		for (let index = Math.min(start, messages.length) - 1; index >= 0 && !lastAssistant; index--) {
			if (messages[index].role === "assistant") lastAssistant = messages[index];
		}
		const knownCalls = new Set(
			lastAssistant?.role === "assistant"
				? lastAssistant.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []))
				: [],
		);
		// A save can rewrite the transcript (a loop's earlier records go in ahead of its reply): walk what ended here.
		for (const message of messages.slice(start)) {
			if (message.role === "toolResult") {
				if (!knownCalls.has(message.toolCallId)) continue;
				if (semanticToolResult(message.toolName, message)?.toolName === "rewind") continue;
			}
			if (message.role === "custom" || message.role === "hookMessage") {
				// Custom entries have no persistence key; one already saved carries its entry id.
				if (sessionEntryIdOf(message) === undefined) this.#persistCustomMessage(message);
				continue;
			}
			await this.#persistMessageEnd(message, this.#promptGeneration, this.#placeInRunChain(message));
			if (message.role === "assistant" && this.#onSelectedBranch(message)) {
				for (const block of message.content) if (block.type === "toolCall") knownCalls.add(block.id);
			}
		}
	}

	/**
	 * Builds the transient checkpoint-active reminder for a successful
	 * checkpoint tool result, or undefined otherwise. The reminder is queued as
	 * steering synchronously in the message_end handler (before any await), so
	 * the agent loop folds it into the next provider call and persists it through
	 * its normal custom-message event. Because the entry sits after the checkpoint
	 * entry, the rewind branch cut drops it from the active path.
	 */
	#checkpointActiveReminderFor(
		message: AgentMessage,
	): CustomMessage<{ goal?: string; startedAt?: string }> | undefined {
		if (message.role !== "toolResult") return undefined;
		const semanticResult = semanticToolResult(message.toolName, message);
		if (semanticResult?.toolName !== "checkpoint") return undefined;
		const details = isRecord(semanticResult.details) ? semanticResult.details : undefined;
		const goal = details ? stringProperty(details, "goal") : undefined;
		const startedAt = details ? stringProperty(details, "startedAt") : undefined;
		return {
			role: "custom",
			customType: CHECKPOINT_ACTIVE_REMINDER_TYPE,
			content: prompt.render(checkpointActiveNoticeTemplate),
			display: false,
			details: { goal, startedAt },
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	async #persistMessageEnd(message: AgentMessage, promptGeneration: number, place?: RunChainPlace): Promise<void> {
		// Session transitions may replace the transcript before a queued commit runs: never append the previous
		// conversation to the replacement session. A branch or tree navigation replaces none, so a loop's reply or tool
		// result is still recorded where the move left the history, behind what it answers.
		if (this.#promptGeneration !== promptGeneration && this.#recordGeneration() !== place?.generation) {
			// What is dropped may be the live loop's input: its next reply looks for it on the selected branch again.
			if (this.#runChain) this.#runChain.verified = undefined;
			// The message has already left the agent queue. If it was a deferred TTSR
			// delivery, queue cleanup cannot clear its reservation.
			if (message.role === "custom" && message.customType === "ttsr-injection") {
				this.#ttsr.releaseDeferredReservationFromDetails(message.details);
			}
			return;
		}
		if (message.role === "hookMessage" || message.role === "custom") {
			this.#persistCustomMessage(message);
			return;
		}
		// A refused turn stays out of the transcript (#persistSessionMessageIfMissing
		// skips it); keep a non-context record of it instead, with the provider frames
		// that produced it. Recorded here, once per message_end, because mid-run
		// compaction re-offers unpersisted turn messages.
		if (message.role === "assistant" && this.#recovery.isClassifierRefusal(message)) {
			this.sessionManager.appendCustomEntry(PROVIDER_REFUSAL_CUSTOM_TYPE, providerRefusalData(message));
			await this.#saveRefusalReport(message);
			return;
		}
		const index = place ? place.chain.records.indexOf(message) : -1;
		if (place && index >= 0) this.#recordInRunChain(message, place, index);
		else this.#persistSessionMessageIfMissing(message);
	}

	/** {@link #promptGeneration} net of {@link #historyMoves}: what a loop's queued reply or tool result must still match. */
	#recordGeneration(): number {
		return this.#promptGeneration - this.#historyMoves;
	}

	#persistCustomMessage(message: CustomMessage | HookMessage): void {
		if (!isOneRunInstruction(message)) {
			const entryId = this.sessionManager.appendCustomMessageEntry(
				message.customType,
				message.content,
				message.display,
				message.details,
				message.attribution ?? "agent",
				// Preserve the initiating message's own timestamp: the entry
				// otherwise records emission time, which on rebuild excludes
				// provider preparation / hook time from the prompt→yield anchor.
				message.timestamp,
				message.role === "custom" ? message.excludeFromContext : undefined,
				this.#promptPreludes.get(message),
			);
			markSessionEntry(message, entryId);
			this.#rekeyHeldRecord(message, entryId);
		}
		if (message.role === "custom" && message.customType === "ttsr-injection") {
			this.#ttsr.markInjectedFromDetails(message.details);
		}
	}

	/** Places `message` in the live loop's chain when it is a reply, a tool result or its batch's context the loop records. */
	#placeInRunChain(message: AgentMessage): RunChainPlace | undefined {
		const chain = this.#runChain;
		if (!chain) return undefined;
		if (message.role === "assistant") {
			if (
				message.stopReason === "aborted" ||
				message.stopReason === "error" ||
				this.#recovery.isClassifierRefusal(message)
			) {
				return undefined;
			}
		} else if (message.role === "toolResult") {
			chain.toolTurnOpen = true;
		} else if (message.role !== "developer" || !chain.toolTurnOpen) {
			return undefined;
		}
		chain.records.push(message);
		return { chain, generation: this.#recordGeneration(), rebuild: this.#historyRebuild };
	}

	/**
	 * An accepted full request brings its input and the held records it carried in place into the live loop's chain, in
	 * the order of its context: its input follows every record there, and a carried record keeps the place
	 * {@link #syncHeldRecords} gave it, right after a record that sync found by the same identity, never after a reply
	 * (the context holds a copy of each reply). History from before the run that no request of the run carried stays
	 * out, and so do one-run instructions, which are never saved.
	 */
	#extendRunChain(input: readonly AgentMessage[]): void {
		const chain = this.#runChain;
		if (!chain || (input.length === 0 && this.#releasedInRequest.size === 0)) return;
		const known = new Map(chain.records.map((record, at) => [this.#heldRecordKey(record), at]));
		const joins = (message: AgentMessage): boolean =>
			!known.has(this.#heldRecordKey(message)) && !isOneRunInstruction(message);
		const records: AgentMessage[] = [];
		let next = 0;
		for (const message of this.#modelRequest?.context ?? []) {
			const key = this.#heldRecordKey(message);
			const at = known.get(key);
			if (at !== undefined && at >= next) {
				records.push(...chain.records.slice(next, at + 1));
				next = at + 1;
			} else if (this.#releasedInRequest.has(key) && joins(message)) {
				records.push(message);
			}
		}
		records.push(...chain.records.slice(next), ...input.filter(joins));
		if (records.length === chain.records.length) return;
		chain.records = records;
		// Recorded before its request was accepted, a record may have left the selected branch since.
		chain.verified = undefined;
	}

	/**
	 * Records `record`, a reply, a tool result or the context a tool batch adds after its results, at `index` of its
	 * loop's chain, behind the loop's earlier records. Where the history may have moved since the selected branch was last
	 * seen holding them all (a live branch or tree navigation, a dropped save, a record that joined with an accepted
	 * request), those the branch lacks are recorded first, once and in the chain's order. A tool result or a batch's
	 * context leaves them, and itself, to the loop's next reply and stays out of the transcript until then, so a loop that
	 * ends without one adds nothing to the history the move selected and no later request carries it without its call.
	 * The transcript then holds them where the branch does: those recorded here right before `record`, and a record a move
	 * left out of the transcript it rebuilt before the record's save, and one that ended before that rebuild, in the
	 * chain's order. Each change to the transcript here sends one `transcript_rewritten`, and no message events, since
	 * views would draw those records at its tail.
	 */
	#recordInRunChain(record: AgentMessage, { chain, rebuild }: RunChainPlace, index: number): void {
		const recorded: number[] = [];
		if (chain.verified !== this.#promptGeneration) {
			const missing = this.#offSelectedBranch(chain.records, index);
			if (record.role !== "assistant" && missing.length > 0) {
				// The loop builds its next request from its own context, which keeps the record.
				const messages = this.agent.state.messages;
				const at = messages.lastIndexOf(record);
				if (at >= 0) {
					this.agent.replaceMessages(messages.toSpliced(at, 1));
					void this.#emitSessionEvent({ type: "transcript_rewritten" });
				}
				return;
			}
			for (const at of missing) {
				const earlier = chain.records[at];
				if (earlier.role === "custom" || earlier.role === "hookMessage") this.#persistCustomMessage(earlier);
				else this.#persistSessionMessageIfMissing(earlier);
				if (sessionEntryIdOf(earlier) === this.sessionManager.getLeafId()) recorded.push(at);
			}
			chain.verified = this.#promptGeneration;
		}
		this.#persistSessionMessageIfMissing(record);
		const rebuilt = rebuild !== this.#historyRebuild || chain.shown !== this.#historyRebuild;
		chain.shown = this.#historyRebuild;
		if (recorded.length === 0 && !rebuilt) return;
		const messages = this.agent.state.messages;
		const shown = new Set(messages.map(message => this.#heldRecordKey(message)));
		const since = rebuilt ? this.#entriesSinceHistoryRebuild() : new Set<string>();
		const unshown: number[] = [];
		for (let at = 0; at < index; at++) {
			const earlier = chain.records[at];
			if (shown.has(this.#heldRecordKey(earlier))) continue;
			const entryId = sessionEntryIdOf(earlier);
			if (recorded.includes(at) || (entryId !== undefined && since.has(entryId))) unshown.push(at);
		}
		const recordUnshown = !shown.has(this.#heldRecordKey(record)) && this.#onSelectedBranch(record);
		if (unshown.length === 0 && !recordUnshown) return;
		const order = new Map(chain.records.map((message, at) => [this.#heldRecordKey(message), at]));
		const transcript = [...messages];
		const recordKey = this.#heldRecordKey(record);
		for (const at of recordUnshown ? [...unshown, index] : unshown) {
			const later = recorded.includes(at)
				? transcript.findIndex(message => this.#heldRecordKey(message) === recordKey)
				: transcript.findIndex(message => (order.get(this.#heldRecordKey(message)) ?? -1) > at);
			transcript.splice(later < 0 ? transcript.length : later, 0, chain.records[at]);
		}
		this.agent.replaceMessages(transcript);
		void this.#emitSessionEvent({ type: "transcript_rewritten" });
	}

	/**
	 * Entry ids the selected branch gained after the latest history rebuild showed it, which the rebuilt transcript lacks;
	 * none once the branch moved off the point that rebuild showed.
	 */
	#entriesSinceHistoryRebuild(): Set<string> {
		const since = new Set<string>();
		const rebuild = this.#historyRebuild;
		if (!rebuild) return since;
		let id = this.sessionManager.getLeafId();
		while (id !== null && id !== rebuild.leaf) {
			since.add(id);
			id = this.sessionManager.getEntry(id)?.parentId ?? null;
		}
		if (id !== rebuild.leaf) since.clear();
		return since;
	}

	/** Indexes of `records` before `end` whose session entries the selected branch lacks, from one walk up from its leaf. */
	#offSelectedBranch(records: readonly AgentMessage[], end: number): number[] {
		const off: number[] = [];
		const pending = new Map<string, number>();
		for (let at = 0; at < end; at++) {
			const entryId = sessionEntryIdOf(records[at]);
			// A message whose save found an equal one already on the branch keeps no entry of its own.
			if (entryId !== undefined) pending.set(entryId, at);
			else if (!this.#sessionMessageAlreadyPersisted(records[at])) off.push(at);
		}
		for (
			let id = this.sessionManager.getLeafId();
			id !== null && pending.size > 0;
			id = this.sessionManager.getEntry(id)?.parentId ?? null
		) {
			pending.delete(id);
		}
		return [...off, ...pending.values()].sort((left, right) => left - right);
	}

	/** A cut of the live loop's history (a rewind, a discarded turn) leaves what it cut behind: no reply records it again. */
	#keepRunChainOnSelectedBranch(): void {
		const chain = this.#runChain;
		if (!chain) return;
		const off = new Set(this.#offSelectedBranch(chain.records, chain.records.length));
		this.#runChain = {
			records: chain.records.filter((_, at) => !off.has(at)),
			verified: this.#promptGeneration,
			shown: chain.shown,
			toolTurnOpen: chain.toolTurnOpen,
		};
	}

	/** Whether the session entry `message` was recorded as lies on the selected branch. */
	#onSelectedBranch(message: AgentMessage): boolean {
		const entryId = sessionEntryIdOf(message);
		// A message whose save found an equal one already on the branch keeps no entry of its own.
		if (entryId === undefined) return this.#sessionMessageAlreadyPersisted(message);
		for (
			let id = this.sessionManager.getLeafId();
			id !== null;
			id = this.sessionManager.getEntry(id)?.parentId ?? null
		) {
			if (id === entryId) return true;
		}
		return false;
	}

	/** Keep the shareable timeline separate from opt-in, request-tagged raw payloads; a write failure must not change recovery. */
	async #saveRefusalReport(message: AssistantMessage): Promise<void> {
		const dir = this.sessionManager.getArtifactsDir();
		if (!dir) return;
		let file = path.join(dir, refusalReportFileName(message));
		let privateLog: string | undefined;
		const { requestId, refusalTimeline } = message;
		if (requestId && refusalTimeline) {
			const frames = this.rawSseDebugBuffer.toRequestText(message.provider, requestId);
			if (frames)
				privateLog = `: source=${refusalTimeline.source} observed_events=${refusalTimeline.events.length}\n${frames}`;
		}
		try {
			// A session transition's abort awaits this write: a stalled disk must not hold the abort.
			await withTimeout(
				(async () => {
					await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
					const bytes = await writeArtifact(file, formatRefusalReport(message));
					logger.debug("Saved refusal report", { file, bytes });
					if (privateLog) {
						file = path.join(dir, `${path.parse(file).name}.private.sse.log`);
						await writeArtifact(file, privateLog);
					}
				})(),
				3_000,
				"Timed out saving refusal diagnostics",
			);
		} catch (error) {
			logger.warn("Failed to save refusal diagnostics", { file, error: toError(error).message });
		}
	}

	/**
	 * On a user-interrupted (`Esc`) abort, copy a meaningful trailing thinking
	 * run into hidden continuity context for the next turn. Short fragments are
	 * omitted; `convertToLlm` still strips their incomplete thinking from replay.
	 *
	 * Skipped for readers whose classifier refuses quoted reasoning (the
	 * `classifier-cot-extraction` catalog axis): the continuity quote replays the
	 * model's own reasoning as conversation text, which Anthropic's
	 * `reasoning_extraction` classifier refuses (verified live against Fable 5 —
	 * the quoted fragment trips it even inside a full agentic request on
	 * OAuth/subscription auth). transform-messages already drops the unsigned
	 * trailing run from replay, so nothing else is lost. With no model to resolve
	 * the reader from, the quote is skipped too.
	 *
	 * The original thinking stays on the assistant message so live render, reload,
	 * and display-reset rebuilds keep showing it.
	 */
	#demoteInterruptedThinkingOnUserInterrupt(
		message: AssistantMessage,
	): CustomMessage<InterruptedThinkingDetails> | undefined {
		if (message.stopReason !== "aborted" || !isUserInterruptAbort(message)) return undefined;
		const reader = this.agent.state.model ?? this.#modelRegistry.find(message.provider, message.model);
		if (!reader || !readerIncludesThinking(reader)) return undefined;
		const demoted = demoteInterruptedThinking(message);
		if (!demoted || demoted.reasoning.length < INTERRUPTED_THINKING_MIN_CHARS) return undefined;
		const interruptedAt = Date.now();
		return {
			role: "custom",
			customType: INTERRUPTED_THINKING_MESSAGE_TYPE,
			content: prompt.render(interruptedThinkingTemplate, { reasoning: demoted.reasoning }),
			display: false,
			details: {
				interruptedAt,
				provider: message.provider,
				model: message.model,
				blockCount: demoted.blockCount,
			},
			attribution: "agent",
			timestamp: interruptedAt,
		};
	}

	async #persistTurnMessagesForMidRunCompaction(context: AgentTurnEndContext | undefined): Promise<boolean> {
		if (!context) return true;
		const turnMessages = [context.message, ...context.toolResults, ...(context.additionalMessages ?? [])];
		for (const message of turnMessages) {
			await this.#waitForSessionMessagePersistence(message);
		}
		// One branch snapshot + one persistence-key index drives the entire
		// planning pass. Pre-#3629 this re-walked the branch and structurally
		// JSON-compared every entry per turn message, which on long sessions
		// turned each `onTurnEnd` into a seconds-long sync block (the
		// `ui.loop-blocked` warnings tagged `subagent:*` in the bug report).
		const branchKeys = this.#indexPersistedMessageKeys();
		const turnKeys = turnMessages.map(sessionMessagePersistenceKey);
		const persistedKeys = new Set<string>();
		for (let index = 0; index < turnMessages.length; index++) {
			const key = turnKeys[index];
			if (key === undefined) continue;
			// Mid-run ordering is keyed by logical identity. A persisted display
			// variant (for example, redacted/deobfuscated content) must still count;
			// otherwise the assistant can look missing while later tool results are
			// present, producing a false out-of-order skip.
			if (branchKeys.has(key)) {
				persistedKeys.add(key);
			}
		}
		const plan = planTurnPersistence(turnKeys, persistedKeys);
		if (plan.kind === "out-of-order") {
			const message = turnMessages[plan.messageIndex];
			logger.debug("Skipping mid-run compaction because turn persistence is out of order", {
				role: message.role,
				timestamp: message.timestamp,
			});
			return false;
		}
		for (const index of plan.toPersist) {
			this.#persistSessionMessageIfMissing(turnMessages[index]);
		}
		return true;
	}

	/** Re-seed the rate meter from the last completed assistant turn after a conversation swap (resume, branch switch). */
	#reseedTokenRate(): void {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role !== "assistant") continue;
			const assistant = message as AssistantMessage;
			if (assistant.duration === undefined) continue;
			this.tokenRate.seed(assistant.usage.output, assistant.duration);
			return;
		}
		this.tokenRate.reset();
	}

	#todoCallArguments(toolCallId: string): Record<string, unknown> | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role !== "assistant") continue;
			const call = message.content.find(
				(part): part is ToolCall => part.type === "toolCall" && part.id === toolCallId && part.name === "todo",
			);
			if (call) return call.arguments;
		}
		return undefined;
	}

	/**
	 * Drops queued `todo-error-reminder`s superseded by a successful `todo` call, or by one whose
	 * valid payload a todo backend kept from committing.
	 * Exact retries clear every matching failure. Otherwise the call is treated
	 * as a corrected retry of the oldest outstanding failure with the same op
	 * (placeholder task text, missing items, ...); failures of other ops stay queued.
	 */
	#dropSupersededTodoReminders(retry: Record<string, unknown>, op: string | undefined): void {
		const reminders: Array<{ message: CustomMessage; details: Record<string, unknown> }> = [];
		for (const message of this.#pendingNextTurnMessages) {
			if (message.customType === "todo-error-reminder" && isRecord(message.details)) {
				reminders.push({ message, details: message.details });
			}
		}
		const exact = reminders.filter(({ details }) => {
			const failed = details.attemptedArgs;
			return isRecord(failed) && Bun.deepEquals(failed, retry);
		});
		const superseded =
			exact.length > 0
				? exact
				: reminders
						.filter(({ details }) => {
							const failedOp = stringProperty(details, "attemptedOp");
							return failedOp === undefined || failedOp === op;
						})
						.slice(0, 1);
		if (superseded.length === 0) return;
		const dropped = new Set(superseded.map(({ message }) => message));
		this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(message => !dropped.has(message));
	}

	/**
	 * Steps the mid-run todo counter for `result` once. Keyed on the tool result (not the assistant's tool call) so
	 * planned-but-aborted or permission-denied calls never count; only successful mutating tools tick, since read-only
	 * exploration is not progress an agent could mark done.
	 */
	#countTodoResult(result: ToolResultMessage): void {
		if (this.#todoCountedResults.has(result)) return;
		this.#todoCountedResults.add(result);
		this.#todo.onToolResult(result.toolName, result.isError);
	}

	/**
	 * Synchronous bookkeeping for an agent event, run by {@link #processAgentEvent} before its first await.
	 * Returns the hidden thinking a user interrupt demoted off an assistant `message_end`, to persist.
	 */
	#trackAgentEvent(
		event: AgentEvent,
		eventPromptGeneration: number,
	): CustomMessage<InterruptedThinkingDetails> | undefined {
		if (event.type === "agent_end" && this.#activeAgentContinue) {
			this.#activeAgentContinue.turnEnded = true;
		}
		// Held input released for a request of this run that never carried it goes back to its hold.
		if (event.type === "agent_end") {
			this.#holdCarryAgain();
			this.#withholdRefusedPromptInput(event.messages);
			this.#withholdStoppedRunInput(event.messages);
			this.#runAdmittedAfterDispose = false;
			for (const [message, notice] of this.#pendingNotices) if (notice.run) this.#settlePendingNotice(message);
			this.#runAuthority = false;
			this.#requestAuthority = false;
			this.#runChain = undefined;
			this.#modelRequest = undefined;
		}
		// A fresh run supersedes the previously settled (and pruned) refusal
		// turn: state-based lookups take over again.
		if (event.type === "agent_start") {
			this.#activeAgentPromptGeneration = eventPromptGeneration;
			if (this.#claiming) this.#claiming.started = true;
			this.#runAuthority = false;
			this.#claiming = undefined;
			// A run resumed from an unpaired assistant tail (retry of a failed tool
			// batch) executes that turn's calls without a new message_end.
			this.#runToolCallIds = new Set(event.resumedToolCallIds);
			this.#prunedTerminalFailure = undefined;
			this.#advisors.onPrimaryAgentStart();
			this.#models.settleAutoThinkingLevel();
			// The previous loop's end lost the race to this start: announce its pause first,
			// so every subscriber sees it before the next loop.
			if (this.#loopEnd) this.#pauseLoop(this.#loopEnd);
			this.#loopEnd = undefined;
			this.#openRun();
			this.#runChain = {
				records: [],
				verified: this.#promptGeneration,
				shown: this.#historyRebuild,
				toolTurnOpen: false,
			};
			this.#runEpoch++;
			this.#maintenance.noteTurnStarted();
		}
		// This must happen before event fan-out awaits: streamed tool-call deltas
		// can otherwise queue validation that a delayed turn-start reset erases.
		if (event.type === "turn_start") this.#streamingEditGuard.reset();
		if (event.type === "turn_end" && this.#runChain) this.#runChain.toolTurnOpen = false;
		// Count a tool result the turn-end hook did not see (issue #3651), BEFORE any await in this handler: a stale count
		// could trip a spurious nudge after a `todo` call, or miss the threshold until a later turn.
		if (event.type === "message_end" && event.message.role === "toolResult") this.#countTodoResult(event.message);
		// Track the settled assistant turn synchronously as well: agent_end
		// maintenance reads `#lastAssistantMessage`, and when a turn's events all
		// land in one tick its handler can run before this handler's post-emit
		// bookkeeping — leaving maintenance looking at the previous (e.g.
		// toolUse) assistant message and skipping settle-only work.
		if (event.type === "message_end" && event.message.role === "assistant") {
			this.#lastAssistantMessage = event.message;
			for (const block of event.message.content) {
				if (block.type === "toolCall") this.#runToolCallIds.add(block.id);
			}
			this.#cacheWarmer?.onResponse(event.message);
			const deferred = this.#deferredTitle;
			if (deferred && !deferred.replied) {
				deferred.words += titleContextWordCount(event.message);
				if (deferred.words >= DEFERRED_TITLE_MIN_WORDS) this.#advanceDeferredTitle("replied");
			}
		}
		// Spawning tool calls are streaming: boot a subagent worker they will need while their arguments stream.
		const expectedSpawns =
			event.type === "message_update" ? this.#spawnSignal?.observe(event.assistantMessageEvent) : undefined;
		if (expectedSpawns) prewarmSubagentWorker(this.settings, this.#modelRegistry, expectedSpawns);
		// Title the session once the reply to the operator's latest message starts
		// a non-thinking block, synchronously: a title fork snapshots the streaming
		// reply before its first await.
		if (event.type === "message_end") {
			this.#noteTitleInput(event.message);
			this.#noteTitleDrift(event.message);
		} else if (event.type === "message_update" && this.#titleInput) {
			const kind = event.assistantMessageEvent.type;
			if (kind === "text_start" || kind === "toolcall_start") {
				this.#titleInput.replied = true;
				this.#maybeStartTitle();
			}
		}
		// Stamp suppression before emitting or persisting so live and replayed aborts agree.
		// The one-shot plan flag applies only to this aborted message_end; TTSR's
		// abortPending remains set until its deferred retry.
		if (
			event.type === "message_end" &&
			event.message.role === "assistant" &&
			event.message.stopReason === "aborted"
		) {
			const message = event.message as AssistantMessage;
			if (this.#planInternalAbortPending) {
				message.errorMessage = SILENT_ABORT_MARKER;
				message.errorId = AIError.create(AIError.Flag.SilentAbort);
				this.#planInternalAbortPending = false;
			} else if (this.#pendingAbortErrorId) {
				message.errorId = this.#pendingAbortErrorId;
				this.#pendingAbortErrorId = undefined;
			} else if (this.#ttsr.abortPending) {
				// A TTSR rule interruption is control flow, not a failure: the turn
				// re-runs and the injection surfaces via `TtsrNotificationComponent`.
				// Suppress the abort line while keeping the rule reason on the
				// message for transcript/debug (the structural flag drives
				// suppression, not the text).
				message.errorId = AIError.create(AIError.Flag.SilentAbort);
			}
		}

		const interruptedThinkingMessage =
			event.type === "message_end" && event.message.role === "assistant"
				? this.#demoteInterruptedThinkingOnUserInterrupt(event.message as AssistantMessage)
				: undefined;
		// `message_end` handling is fire-and-forget from agent-core. Make the
		// hidden continuity turn visible to the next prompt before any awaited
		// extension delivery or persistence can stall this handler.
		if (interruptedThinkingMessage) {
			this.agent.appendMessage(interruptedThinkingMessage);
		}

		// message_end listeners are fire-and-forget, and the agent loop runs against
		// a context cloned at prompt start. Appending only to agent.state would not
		// reach the next provider call in this tool loop. Queue the reminder as
		// steering before any await so the loop drains it at the next step boundary;
		// its normal custom-message event persists it after the checkpoint entry,
		// allowing the rewind branch cut to drop it from the active path.
		const checkpointReminder =
			event.type === "message_end" && event.message.role === "toolResult"
				? this.#checkpointActiveReminderFor(event.message)
				: undefined;
		if (checkpointReminder) {
			// Set #checkpointState synchronously too: the reminder is now visible to
			// the very next provider call, so a model that immediately calls `rewind`
			// must find an active checkpoint in RewindTool.execute(). The entry id is
			// backfilled post-await (see the toolResult handler) once the checkpoint
			// toolResult entry is persisted; #applyRewind runs on a later rewind turn,
			// never before that backfill.
			this.#checkpointState = {
				checkpointMessageCount: this.agent.state.messages.length,
				checkpointEntryId: null,
				startedAt:
					(checkpointReminder.details && stringProperty(checkpointReminder.details, "startedAt")) ??
					new Date().toISOString(),
			};
			this.#pendingRewindReport = undefined;
			this.#lastCompletedRewind = undefined;
			this.agent.steer(checkpointReminder);
		}

		// Local completion time for prompt→yield timing: stamped here, not by the
		// provider, so the usage row's Δ is exact and provider-independent — some
		// providers never report `duration` (gitlab-duo) or stamp `timestamp` at
		// request start. Persisted with the message and read on rebuild.
		if (event.type === "message_end" && event.message.role === "assistant") {
			event.message.completedAt = Date.now();
			this.requests.finish(event.message);
			// The reply (or its error) settled: the branch's observation of it decides warmth from here.
			this.#replyPendingFor = undefined;
			this.#replySettled = true;
		}
		if (event.type === "agent_end") {
			this.requests.release();
			if (this.#replyPendingFor !== undefined) {
				this.#replyPendingFor = undefined;
				this.#replySettled = true;
			}
			// A model call the run captured but never sent leaves its head and fold as they were.
			this.#tools.clearHeadInFlight();
			this.#inFlightFold = undefined;
		}
		if (event.type === "turn_start") {
			this.#advisors.onPrimaryTurnStart();
			this.#goalRuntime.onTurnStart(`turn-${++this.#goalTurnCounter}`, this.#goalUsage());
		}

		if (event.type === "tool_execution_start") {
			this.#recordToolExecutionStart(event);
		}

		// Both buffer resets run before the awaited fan-out: event handlers run
		// concurrently and message_update skips the await, so a reset placed after
		// it could land behind the new message's first deltas and clear them.
		if (event.type === "turn_start") this.#ttsr.onTurnStart();
		if (event.type === "message_start" && event.message.role === "assistant") this.#ttsr.onAssistantMessageStart();

		// Meter generation per session: each session tracks its own stream, so a
		// background subagent holds a live reading by the time it is focused and
		// the main session's reading survives focus round-trips.
		if (event.type === "message_start" && event.message.role === "assistant") {
			this.tokenRate.begin(event.message.timestamp);
		} else if (event.type === "message_update" && event.message.role === "assistant") {
			const delta = event.assistantMessageEvent;
			if (delta.type === "text_delta" || delta.type === "thinking_delta" || delta.type === "toolcall_delta") {
				this.tokenRate.push(delta.delta, delta.type);
			}
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const assistant = event.message as AssistantMessage;
			this.tokenRate.end(
				assistant.usage.output,
				assistant.duration !== undefined ? assistant.timestamp + assistant.duration : undefined,
			);
		}

		return interruptedThinkingMessage;
	}

	#processAgentEvent = async (event: AgentEvent): Promise<void> => {
		const eventPromptGeneration = this.#promptGeneration;
		// Snapshot before any await: a loop end routed after a newer loop started is folded into the run.
		const loopEpoch = this.#runEpoch;
		let interruptedThinkingMessage: CustomMessage<InterruptedThinkingDetails> | undefined;
		try {
			interruptedThinkingMessage = this.#trackAgentEvent(event, eventPromptGeneration);
		} catch (error) {
			// A message_end is the transcript: a bookkeeping bug must not cost it its save and delivery.
			if (event.type !== "message_end") throw error;
			logger.error("Agent event bookkeeping failed", { event: event.type, role: event.message.role, error });
		}
		// Turn-boundary maintenance awaits this commit before draining steering;
		// extension notifications must not own or delay the persistence work.
		const messageEndPersistence =
			event.type === "message_end"
				? this.#queueMessageEndPersistence(
						event.message,
						eventPromptGeneration,
						this.#placeInRunChain(event.message),
					)
				: undefined;

		if (event.type !== "agent_end") {
			try {
				await this.#emitSessionEvent(event);
			} catch (error) {
				if (event.type === "message_end") {
					try {
						await messageEndPersistence;
					} catch (persistenceError) {
						logger.warn("Failed to persist message after session event emission failed", {
							error: String(persistenceError),
						});
					}
				}
				throw error;
			}
		}

		if (event.type === "turn_end") this.#ttsr.onTurnEnd();
		// Finalize the tool-choice queue's in-flight yield after tools have executed.
		// This must happen at turn_end (not message_end) because onInvoked handlers
		// run during tool execution, which happens between message_end and turn_end.
		if (event.type === "turn_end" && this.#toolChoiceQueue.hasInFlight) {
			const msg = event.message as AssistantMessage;
			if (msg.stopReason === "aborted" || msg.stopReason === "error") {
				this.#toolChoiceQueue.reject(msg.stopReason === "error" ? "error" : "aborted");
			} else {
				this.#toolChoiceQueue.resolve();
			}
		}
		// Settle owned headless browser tabs: close tabs idle past the
		// timeout, then freeze the survivors so animated content stops
		// burning CPU/GPU while idle (issue #8246). Detached — tool results
		// for this turn are already paired, and teardown must never block
		// the event flow.
		if (event.type === "turn_end") {
			void this.#settleOwnedBrowserTabs();
		}
		if (event.type === "tool_execution_end") {
			if (event.toolName === "goal") {
				await this.#goalRuntime.onGoalToolCompleted();
			} else {
				await this.#goalRuntime.onToolCompleted(event.toolName);
			}
			this.#planModeReminderAwaitingProgress = false;
			if (event.toolName === "ask" || proposeDispatchDetails(event.toolName, event.result) !== undefined) {
				this.#planModeReminderCount = 0;
				this.#planModeReminderAwaitingProgress = false;
			}
		}

		if (event.type === "tool_stream_update") this.#streamingEditGuard.maybeAbort(event);

		if (await this.#ttsr.checkMessageUpdate(event)) return;

		// Handle session persistence
		if (event.type === "message_end") {
			await messageEndPersistence;
			if (this.#promptGeneration !== eventPromptGeneration) return;
			if (interruptedThinkingMessage) {
				this.sessionManager.appendCustomMessageEntry(
					interruptedThinkingMessage.customType,
					interruptedThinkingMessage.content,
					interruptedThinkingMessage.display,
					interruptedThinkingMessage.details,
					interruptedThinkingMessage.attribution,
				);
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				// Fold this turn's timing into per-model perf aggregates (drives the
				// /models TPS/TTFT display). Errored turns measure nothing; aborted
				// turns with reported usage are still valid throughput samples.
				if (assistantMsg.stopReason !== "error" && assistantMsg.duration !== undefined) {
					// Attribute the sample to the tier the provider reported serving, so a
					// fast serving path's throughput does not blend into the standard
					// average. Providers that report no tier record against the standard row.
					this.settings.getStorage()?.recordModelPerf(
						`${assistantMsg.provider}/${assistantMsg.model}`,
						{
							outputTokens: assistantMsg.usage.output,
							durationMs: assistantMsg.duration,
							ttftMs: assistantMsg.ttft,
						},
						assistantMsg.serviceTier,
					);
				}
				await this.#settleServiceTier(assistantMsg);
				this.#ttsr.onAssistantMessageEnd(assistantMsg);
				const speculativeHandoff = this.#maintenance.speculationCompletion("handoff");
				// Empty and thinking-only stops still need recovery while the handoff runs.
				// Preserve the existing settle path for completed server-tool output.
				if (
					speculativeHandoff &&
					(assistantMsg.stopReason !== "stop" ||
						assistantTurnDelivered(presentNarrationAsAnswer(assistantMsg)) ||
						assistantMsg.content.some(content => content.type === "anthropicServerTool"))
				) {
					this.#maintenance.skipPostTurnMaintenanceAssistantTimestamp = assistantMsg.timestamp;
					this.#skippedPostTurnSpeculationCompletion = speculativeHandoff;
				}
				await this.#recovery.onAssistantSettledSuccessfully(assistantMsg);
				// Broker deployments: report this request's burn so the broker can
				// attribute token usage per install. No-op with a local auth store.
				this.#modelRegistry.authStorage.usage.observe({
					provider: assistantMsg.provider,
					model: assistantMsg.model,
					at: assistantMsg.timestamp,
					usage: {
						input: assistantMsg.usage.input,
						output: assistantMsg.usage.output,
						cacheRead: assistantMsg.usage.cacheRead,
						cacheWrite: assistantMsg.usage.cacheWrite,
					},
					costUsd: assistantMsg.usage.cost.total,
				});
				// Persist which account served this turn so a resumed process can
				// re-pin it and keep the provider's account-scoped prompt cache
				// warm (broker-mode sticky routing is process-local).
				recordCredentialPin(
					this.#modelRegistry.authStorage,
					this.sessionManager,
					this.sessionId,
					assistantMsg.provider,
				);
			}
			if (event.message.role === "toolResult") {
				const { toolName, toolCallId, isError, content } = event.message;
				const details = isRecord(event.message.details) ? event.message.details : undefined;
				const semanticResult = semanticToolResult(toolName, event.message);
				const semanticDetails = isRecord(semanticResult?.details) ? semanticResult.details : undefined;
				if (toolName === "todo" && !isError && details && this.#todo.onTodoResultDetails(details, toolCallId)) {
					this.#scheduleTitleRefresh("replan");
				}
				if (toolName === "todo" && (!isError || details?.uncommitted !== undefined) && details?.op !== "view") {
					const retry = this.#todoCallArguments(toolCallId);
					if (retry) this.#dropSupersededTodoReminders(retry, details && stringProperty(details, "op"));
				}
				// A call the todo backend kept from committing had a valid payload: retrying it unchanged is the model's call.
				if (toolName === "todo" && isError && details?.uncommitted === undefined) {
					const errorText = content.find(part => part.type === "text")?.text;
					const attemptedArgs = this.#todoCallArguments(toolCallId);
					// The tool result already contains the full snapshot. Only carry the
					// failure reason into a deferred reminder: another mutation can change
					// the list while this specific failed operation remains outstanding.
					const summaryEnd = errorText?.startsWith("Errors: ") ? errorText.indexOf("\n") : -1;
					const failureReason = summaryEnd === -1 ? errorText : errorText?.slice(0, summaryEnd);
					const reminderText = [
						"<system-reminder>",
						"todo failed, so todo progress is not visible to the user.",
						failureReason ? `Failure: ${failureReason}` : "Failure: todo returned an error.",
						"Fix the todo payload and call todo again before continuing.",
						"</system-reminder>",
					].join("\n");
					await this.sendCustomMessage(
						{
							customType: "todo-error-reminder",
							content: reminderText,
							display: false,
							details: {
								toolName,
								errorText: failureReason,
								attemptedArgs,
								attemptedOp:
									(details && stringProperty(details, "op")) ??
									(attemptedArgs && stringProperty(attemptedArgs, "op")),
							},
						},
						{ deliverAs: "nextTurn" },
					);
				}
				if (semanticResult?.toolName === "checkpoint") {
					// Backfill the checkpoint entry id now that the toolResult entry is
					// persisted. #checkpointState was set synchronously pre-await (with a
					// null entry id) so an immediate `rewind` still finds an active
					// checkpoint; locate the toolResult's own entry by identity since the
					// transient reminder entry follows it (last-entry would branch-cut the
					// reminder instead of leaving it on the active path).
					const entries = this.sessionManager.getEntries();
					let checkpointEntryId: string | null = null;
					for (let i = entries.length - 1; i >= 0; i--) {
						const entry = entries[i];
						if (entry.type === "message" && entry.message === event.message) {
							checkpointEntryId = entry.id;
							break;
						}
					}
					if (this.#checkpointState) {
						this.#checkpointState.checkpointEntryId = checkpointEntryId;
					}
				}
				if (semanticResult?.toolName === "rewind" && this.#checkpointState) {
					const detailReport = semanticDetails ? (stringProperty(semanticDetails, "report")?.trim() ?? "") : "";
					const textReport = content?.find(part => part.type === "text")?.text?.trim() ?? "";
					const report = detailReport || textReport;
					if (report.length > 0) {
						this.#pendingRewindReport = report;
					}
				}
			}
		}

		// Check auto-retry and auto-compaction after agent completes
		if (event.type === "agent_end") {
			const settledMessages = event.messages;
			const activeMessages = this.agent.state.messages;
			// TTSR retry work runs concurrently and clears the live flag before
			// maintenance can emit agent_end, so preserve the state at settle entry.
			const ttsrAbortPendingAtAgentEnd = this.#ttsr.abortPending;
			const endLoop = (options?: LoopEndOptions) => this.#endLoop(event, activeMessages, loopEpoch, options);
			await this.#goalRuntime.onAgentEnd({ currentUsage: () => this.#goalUsage() });
			const fallbackAssistant = settledMessages.findLast(
				(message): message is AssistantMessage => message.role === "assistant",
			);
			const msg = this.#lastAssistantMessage ?? fallbackAssistant;
			this.#lastAssistantMessage = undefined;
			if (!msg) {
				this.#lastSuccessfulYieldToolCallId = undefined;
				logger.debug("agent_end maintenance routing", {
					reason: "no-assistant-message",
					goalModeEnabled: this.#goalModeState?.enabled === true,
					goalStatus: this.#goalModeState?.goal.status,
				});
				endLoop();
				return;
			}
			// A turn that ended on its own (not the interrupt's aborted message) closes the stopped run.
			if (!isUserInterruptAbort(msg)) this.#turnSettledSinceUserInterrupt = true;
			if (msg.stopReason !== "aborted" && msg.stopReason !== "error") this.#maybeRefreshTitleAfterPrompts();

			const yieldOnThisMessage = this.#assistantEndedWithSuccessfulYield(msg);
			const successfulYieldMessage = yieldOnThisMessage
				? msg
				: this.#findSuccessfulYieldAssistantMessage(settledMessages);

			const maintenanceRoute = (route: string, extra?: Record<string, unknown>) => {
				logger.debug("agent_end maintenance routing", {
					route,
					stopReason: msg.stopReason,
					provider: msg.provider,
					model: msg.model,
					contentBlocks: msg.content.length,
					hasToolCalls: msg.content.some(content => content.type === "toolCall"),
					hasText: msg.content.some(content => content.type === "text"),
					goalModeEnabled: this.#goalModeState?.enabled === true,
					goalStatus: this.#goalModeState?.goal.status,
					successfulYield: successfulYieldMessage !== undefined,
					...extra,
				});
			};
			maintenanceRoute("entered");

			// Surface failed turns in the main log. The routing trace
			// above is debug-only and drops the error fields, so a session dying
			// repeatedly on provider errors otherwise leaves no actionable trace
			// outside the session transcript (issue #6177).
			logTurnError(msg);

			// A request its own admission refused ended there (`TurnRecovery.isTerminalRefusal`): its error text is the
			// refusal's, not a provider's, so nothing below reads it as a credential, quota, overflow or transient failure.
			const refusedTurn = this.#recovery.isTerminalRefusal(msg);

			// Invalidate GitHub Copilot credentials on a hard auth failure (401, or an
			// expired/revoked token) so stale tokens aren't reused on the next request.
			// Account usage caps and concurrency caps leave the credential valid: the
			// former rotates until its reset window, while the latter is retried after
			// a short backoff without touching the credential pool. Model-policy 403s
			// (plan, model policy, org restriction) also preserve the credential: the
			// token is valid, and wiping it hides the provider from `/model` (#11275).
			if (msg.stopReason === "error" && msg.provider === "github-copilot" && !refusedTurn) {
				const errorId = AIError.classifyMessage(msg);
				const isConcurrencyCap = AIError.parseRateLimitReason(msg.errorMessage ?? "") === "CONCURRENT_LIMIT";
				if (
					AIError.is(errorId, AIError.Flag.AuthFailed) &&
					!AIError.is(errorId, AIError.Flag.UsageLimit) &&
					!isConcurrencyCap &&
					!AIError.isGitHubCopilotPolicyDenial(msg.provider, msg.errorStatus, msg.errorMessage)
				) {
					await this.#modelRegistry.authStorage.credentials.remove("github-copilot");
				}
			}

			if (this.#maintenance.skipPostTurnMaintenanceAssistantTimestamp === msg.timestamp) {
				const skippedSpeculationCompletion = this.#skippedPostTurnSpeculationCompletion;
				this.#maintenance.skipPostTurnMaintenanceAssistantTimestamp = undefined;
				this.#skippedPostTurnSpeculationCompletion = undefined;
				this.#lastSuccessfulYieldToolCallId = undefined;
				const model = this.model;
				const requiresSpeculativeRecovery =
					model !== undefined &&
					msg.provider === model.provider &&
					msg.model === model.id &&
					(msg.stopReason === "length" ||
						(msg.stopReason === "error" &&
							!refusedTurn &&
							AIError.isContextOverflow(msg, model.contextWindow ?? 0)));
				const speculationCompletion = requiresSpeculativeRecovery ? skippedSpeculationCompletion : undefined;
				if (speculationCompletion) {
					const promptSequence = this.#promptSequence;
					const promptGeneration = this.#promptGeneration;
					maintenanceRoute("await-speculative-compaction");
					await speculationCompletion;
					if (
						this.#isDisposed ||
						this.#abortInProgress ||
						this.#promptGeneration !== promptGeneration ||
						this.#promptSequence !== promptSequence
					) {
						maintenanceRoute("skip-superseded-speculative-maintenance");
						endLoop();
						return;
					}
					maintenanceRoute("resume-post-turn-maintenance");
				} else if (msg.stopReason !== "error") {
					maintenanceRoute("skip-post-turn-maintenance");
					endLoop();
					return;
				}
				// Provider failures that don't need compaction can recover while the handoff is still generating.
			}

			const activeGoal = this.#goalModeState?.enabled === true && this.#goalModeState.goal.status === "active";
			// A successful `yield` in this run is terminal for execution purposes.
			// Suppress empty-stop retry, unexpected-stop retry, queued-message drain,
			// and compaction-driven continuations for the rest of this prompt cycle:
			// the executor consumed the yield as the terminal result, so a trailing
			// empty/aborted assistant stop must NOT revive the agent loop. The
			// `#yieldTerminationPending` sticky flag clears on the next `prompt()`. A refused run takes the refused
			// route below even after a successful `yield`: its turn is recorded and nothing is compacted for it.
			if (!refusedTurn && (successfulYieldMessage || this.#yieldTerminationPending)) {
				this.#lastSuccessfulYieldToolCallId = undefined;
				if (successfulYieldMessage && activeGoal) {
					maintenanceRoute(
						yieldOnThisMessage
							? "successful-yield-active-goal-checkCompaction"
							: "post-yield-trailing-stop-active-goal-checkCompaction",
					);
					const compactionTask = this.#maintenance.withOwner(undefined, () =>
						this.#maintenance.checkCompaction(successfulYieldMessage),
					);
					this.#trackPostPromptTask(compactionTask);
					await compactionTask;
				} else if (successfulYieldMessage) {
					maintenanceRoute("successful-yield-no-active-goal");
				} else {
					maintenanceRoute("post-yield-trailing-stop-suppressed");
				}
				endLoop();
				return;
			}
			this.#lastSuccessfulYieldToolCallId = undefined;

			// The refused turn ends before any automatic continuation decision: no retry, credential or quota
			// bookkeeping, model or Fireworks fallback, recovery compaction or reminder acts on it. It ends like an
			// unrecovered error turn, and a `session_stop` hook still hears of the stop (it continues nothing).
			if (refusedTurn) {
				maintenanceRoute("dispatch-refused");
				// Input without authority waits for an explicit request, also out of a turn that new outside input starts.
				this.#withholdUnauthorizedQueuedInput();
				// Background work this run started sends no request of its own after the refusal.
				this.#maintenance.cancelSpeculation();
				this.#cacheWarmer?.stop("agent run refused");
				await this.#recovery.persistTerminalEmptyErrorTurn(msg);
				this.#recovery.resolveRetry();
				await this.#recovery.onErrorSettledWithoutRetry(msg, COMPACTION_CHECK_NONE);
				if (!msg.content.some(content => content.type === "toolCall") && !this.#wakeSources()) {
					await this.#emitSessionStopEvent(activeMessages, msg);
				}
				endLoop();
				return;
			}

			// Empty-stop cleanup MUST run before any compaction continuation: an
			// empty toolUse stop must be stripped from active context + session
			// history before we schedule another turn, otherwise the next
			// Anthropic turn carries a tool_use block with no matching
			// tool_result and corrupts message history. The handler also
			// schedules its own retry, so a real empty stop never needs the
			// active-goal threshold pre-empt below.
			const emptyOutputRecovery = await this.#recovery.handleEmptyAssistantStop(msg);
			if (emptyOutputRecovery === "continue") {
				maintenanceRoute("empty-stop-handled");
				endLoop({ continuing: true });
				return;
			}
			if (emptyOutputRecovery === "terminal") {
				// The cap already closed retry state and made provider-empty errors
				// non-retryable. Continue through terminal maintenance so session_stop
				// hooks and queued follow-up handling retain their normal contract.
				maintenanceRoute("empty-stop-retry-cap");
			}

			// Record quota exhaustion before deciding whether this failed turn may be
			// replayed. Visible/side-effecting output then remains terminal while its
			// credential is still blocked or rotated exactly once.
			await this.#recovery.recordUsageLimitOutcome(msg);

			let compactionResult = COMPACTION_CHECK_NONE;
			let checkedCompaction = false;
			if (activeGoal) {
				// Payload rejections and overflows the chain may take get a pre-compaction chain consult; checkCompaction()'s overflow path commits a remedy before returning (#9235).
				if (
					(AIError.isPayloadRejection(msg) || AIError.isContextOverflow(msg, this.model?.contextWindow ?? 0)) &&
					this.#recovery.isHardErrorFallbackEligible(msg)
				) {
					const didRetry = await this.#recovery.handleRetryableError(msg, { hardErrorFallback: true });
					if (didRetry) {
						endLoop({ continuing: true });
						return;
					}
				}
				maintenanceRoute("active-goal-pre-empt-checkCompaction");
				const compactionTask = this.#maintenance.withOwner(undefined, () => this.#maintenance.checkCompaction(msg));
				this.#trackPostPromptTask(compactionTask);
				compactionResult = await compactionTask;
				checkedCompaction = true;
				if (compactionResult.continuationScheduled || compactionResult.automaticContinuationBlocked) {
					// Early return skips the error tail; persist the terminal 413 so the JSONL records why the goal stopped (#9235).
					if (
						compactionResult.automaticContinuationBlocked &&
						(AIError.isPayloadRejection(msg) || !AIError.isContextOverflow(msg, this.model?.contextWindow ?? 0))
					) {
						await this.#recovery.persistTerminalEmptyErrorTurn(msg);
					}
					maintenanceRoute("active-goal-pre-empt-compaction-handled", {
						continuationScheduled: compactionResult.continuationScheduled,
						automaticContinuationBlocked: compactionResult.automaticContinuationBlocked === true,
					});
					this.#recovery.resolveRetry();
					endLoop(compactionResult.continuationScheduled ? { continuing: true } : undefined);
					return;
				}
			}

			if (await this.#recovery.handleUnexpectedAssistantStop(msg)) {
				maintenanceRoute("unexpected-stop-handled");
				endLoop({ continuing: true });
				return;
			}

			const resolvedInterruptedToolTurn = this.#recovery.classifyResolvedInterruptedToolTurn(msg);
			if (this.#recovery.isRetryableReasonlessAbort(msg) || resolvedInterruptedToolTurn === "reasonless-abort") {
				const didRetry = await this.#recovery.handleRetryableError(
					msg,
					resolvedInterruptedToolTurn === "reasonless-abort"
						? { allowModelFallback: false, preserveFailedTurn: true }
						: { allowModelFallback: false },
				);
				if (didRetry) {
					endLoop({ continuing: true });
					return;
				}
			}

			// A deliberate abort should settle the current turn, not trigger queued
			// continuations — except TTSR self-repair, which already scheduled a
			// hidden retry while #ttsrAbortPending is still true.
			if (msg.stopReason === "aborted") {
				this.#recovery.resolveRetry();
				this.#recovery.resetPreciseCorrectionCount();
				this.#resetSessionStopContinuationState();
				endLoop(ttsrAbortPendingAtAgentEnd ? { continuing: true } : undefined);
				return;
			}
			const requestBodyTimeoutRecovery = await this.#recovery.handleResponsesRequestBodyReadTimeout(msg);
			if (requestBodyTimeoutRecovery === "handled-retry") {
				maintenanceRoute("responses-request-body-timeout-retry");
				endLoop({ continuing: true });
				return;
			}
			const requestBodyTimeoutTerminal = requestBodyTimeoutRecovery === "handled-terminal";
			// Fireworks Fast variants degrade to their base model on a failed turn —
			// including hard router errors the generic retry classifier rejects — so
			// run this gate before the standard retryability check.
			if (!requestBodyTimeoutTerminal && this.#recovery.isFireworksFastFallbackEligible(msg)) {
				const didRetry = await this.#recovery.handleRetryableError(msg, { fireworksFastFallback: true });
				if (didRetry) {
					endLoop({ continuing: true });
					return;
				}
			}
			if (!requestBodyTimeoutTerminal && this.#recovery.handleCommittedTextStreamStall(msg)) {
				// The stream died after text rendered: keep the partial turn and
				// continue from where it stopped. Replay would duplicate committed text
				// and a trailing assistant prefill is rejected.
				maintenanceRoute("committed-text-stream-stall-continued");
				endLoop({ continuing: true });
				return;
			}
			const resumeResolvedStreamStall = resolvedInterruptedToolTurn === "stream-stall";
			if (!requestBodyTimeoutTerminal && (resumeResolvedStreamStall || this.#recovery.isRetryableError(msg))) {
				const didRetry = await this.#recovery.handleRetryableError(
					msg,
					resumeResolvedStreamStall ? { preserveFailedTurn: true } : undefined,
				);
				if (didRetry) {
					endLoop({ continuing: true });
					return;
				}
			} else if (!requestBodyTimeoutTerminal && this.#recovery.handleMalformedFunctionCallStop(msg)) {
				// A malformed call with committed text cannot be replayed, but it
				// never executed anything either: keep the turn and continue with a
				// corrective reminder rather than stopping on a pinned error.
				maintenanceRoute("malformed-function-call-handled");
				endLoop({ continuing: true });
				return;
			} else if (!requestBodyTimeoutTerminal && this.#recovery.isHardErrorFallbackEligible(msg)) {
				// A non-retryable hard error on a model covered by a configured
				// fallback chain: retrying the SAME model is pointless, but a
				// DIFFERENT model is a fresh chance — consult the chain before
				// surfacing the failure. #handleRetryableError bails out (no
				// backoff-retry of the failing model) when no switch happens.
				const didRetry = await this.#recovery.handleRetryableError(msg, { hardErrorFallback: true });
				if (didRetry) {
					endLoop({ continuing: true });
					return;
				}
			}
			// Classifier refusals are persisted-skipped above; also prune the trailing
			// stub from active context so the next turn's prompt does not replay it.
			// Keep a reference for post-settle readers (print mode, task executor via
			// getLastAssistantMessage) — pruning made the terminal error invisible to
			// anything inspecting agent state after prompt() resolved.
			// Fall through to the standard error tail so `session_stop` hooks (block,
			// continue, telemetry) still fire — matching the pre-fix flow for
			// `stopReason === "error"`.
			if (this.#recovery.isClassifierRefusal(msg)) {
				this.#prunedTerminalFailure = msg;
				this.#recovery.removeAssistantMessageFromActiveContext(msg);
			} else if (
				!AIError.isContextOverflow(msg, this.model?.contextWindow ?? 0) ||
				// Compaction never runs for it, so overflow wording on it gets no continuation either.
				AIError.isSignedContentRejection(this.model?.api, msg)
			) {
				// No retry, fallback, or compaction continuation fired: this errored
				// turn ends the run. #persistSessionMessageIfMissing dropped it as an
				// empty error turn, so record it here — otherwise the JSONL stops at
				// the last tool result and the provider's errorMessage is lost (#6249).
				// Idempotent and a no-op for non-empty turns. Content-less overflow
				// rejections stay live-UI only per the auto-compaction progress guard:
				// persisting one would replay an empty assistant turn on reload.
				await this.#recovery.persistTerminalEmptyErrorTurn(msg);
			}
			this.#recovery.resolveRetry();

			if (!checkedCompaction) {
				maintenanceRoute("bottom-checkCompaction");
				const compactionTask = this.#maintenance.withOwner(undefined, () => this.#maintenance.checkCompaction(msg));
				this.#trackPostPromptTask(compactionTask);
				compactionResult = await compactionTask;
			}
			if (compactionResult.automaticContinuationBlocked && AIError.isPayloadRejection(msg)) {
				await this.#recovery.persistTerminalEmptyErrorTurn(msg);
			}
			await this.#recovery.onErrorSettledWithoutRetry(msg, compactionResult);
			// Stop-time todo reconciliation only fires at a text-only final stop. A run
			// that ends still mid-tool-use (deadline hit, context full, etc.) skips the
			// reminder so we don't pile a follow-up onto an already in-flight turn.
			// Mid-run sync is handled separately via #takeMidRunTodoNudge so a long
			// tool-use loop still gets prodded to keep the live HUD honest (issue #3651).
			const hasToolCalls = msg.content.some(content => content.type === "toolCall");
			if (hasToolCalls) {
				endLoop();
				return;
			}
			// When compaction queued recovery or hit a deliberate dead-end, skip the
			// rewind/todo/session_stop passes: any reminder or hook continuation we append
			// here would race the retry, auto-continue prompt, queued-message drain, or
			// the explicit pause that is preventing a compaction loop.
			if (compactionResult.continuationScheduled || compactionResult.automaticContinuationBlocked) {
				endLoop(compactionResult.continuationScheduled ? { continuing: true } : undefined);
				return;
			}
			// A capped empty stop still has stopReason "stop"; built-in reminders
			// must not restart it after recovery has declared the turn terminal.
			if (msg.stopReason !== "error" && emptyOutputRecovery !== "terminal") {
				if (this.#enforceRewindBeforeYield()) {
					endLoop({ continuing: true });
					return;
				}
				const planModeContinuationScheduled = await this.#enforcePlanModeDecisionAtSettle();
				if (planModeContinuationScheduled) {
					endLoop({ continuing: true });
					return;
				}
				const todoContinuationScheduled =
					this.#stopTimeTodoRemindersEnabled && (await this.#todo.checkCompletion(msg));
				if (todoContinuationScheduled) {
					endLoop({ continuing: true });
					return;
				}
				if (await this.#leftoverProcesses.remind()) {
					this.#scheduleAgentContinue({ source: "leftover-processes", generation: this.#promptGeneration });
					endLoop({ continuing: true });
					return;
				}
				// Ahead of the wake-source pause and the stop hooks: agents blocked on this one stay
				// blocked once nothing wakes it (a subagent's job that waits on it included).
				if (this.#continueForStalledWaiters()) {
					maintenanceRoute("stalled-waiters-notice");
					endLoop({ continuing: true });
					return;
				}
			}
			// Something outside the model will resume the run (a background job, a child agent, a
			// queued peer message): the run pauses until it does, so stop hooks wait for a loop that
			// actually ends the run (the todo reminder above defers the same way).
			if (this.#wakeSources()) {
				endLoop();
				return;
			}
			if (
				msg.stopReason === "stop" &&
				emptyOutputRecovery !== "terminal" &&
				(await this.#recovery.handlePreciseModeStop(msg))
			) {
				maintenanceRoute("precise-mode-handled");
				endLoop({ continuing: true });
				return;
			}
			const sessionStopWillContinue = await this.#emitSessionStopEvent(activeMessages, msg);
			endLoop(sessionStopWillContinue ? { continuing: true } : undefined);
		}
	};

	#ensurePostPromptTasksPromise(): void {
		if (this.#postPromptTasksPromise) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#postPromptTasksPromise = promise;
		this.#postPromptTasksResolve = resolve;
	}

	#resolvePostPromptTasks(): void {
		if (!this.#postPromptTasksResolve) return;
		this.#postPromptTasksResolve();
		this.#postPromptTasksResolve = undefined;
		this.#postPromptTasksPromise = undefined;
	}

	#trackPostPromptTask(task: Promise<unknown>): void {
		this.#postPromptTasks.add(task);
		this.#ensurePostPromptTasksPromise();
		void task
			.catch(() => {})
			.finally(() => {
				this.#postPromptTasks.delete(task);
				if (this.#postPromptTasks.size === 0) {
					this.#resolvePostPromptTasks();
					// A skipped or failed continuation never starts its loop: the run may be over.
					this.#scheduleRunCheck();
				}
			});
	}

	/** The meeting point of every scheduled continuation; `afterRefusal` marks the ones an accepted refusal lets run. */
	#schedulePostPromptTask(
		task: (signal: AbortSignal) => Promise<void>,
		options?: {
			delayMs?: number;
			generation?: number;
			onSkip?: (reason: PostPromptSkipReason) => void;
			afterRefusal?: AfterRefusal;
		},
	): void {
		const delayMs = options?.delayMs ?? 0;
		const signal = this.#postPromptTasksAbortController.signal;
		const scheduled = (async () => {
			if (delayMs > 0) {
				try {
					await scheduler.wait(delayMs, { signal });
				} catch {
					if (signal.aborted) options?.onSkip?.("aborted");
					return;
				}
			}
			if (signal.aborted) {
				options?.onSkip?.("aborted");
				return;
			}
			if (options?.generation !== undefined && this.#promptGeneration !== options.generation) {
				options.onSkip?.("stale-generation");
				return;
			}
			if (this.#refusalHolds(options?.afterRefusal)) {
				options?.onSkip?.("refused");
				return;
			}
			await task(signal);
		})();
		this.#trackPostPromptTask(scheduled);
	}

	/**
	 * Whether an accepted refusal holds automatic work ({@link RefusalHold.inForce}): no explicit take since the latest
	 * accepted refusal, in a run or in a dequeue before any run, ended it. A new transcript does not end it, no run of its
	 * own input (a peer's IRC message, a job result) ends it, and neither does a claim before its request is sent.
	 */
	#refusalInForce(): boolean {
		const inForce = this.#hold.inForce;
		this.#syncHoldGate(inForce);
		return inForce;
	}

	#syncHoldGate(inForce: boolean): void {
		this.#holdGateActive = inForce;
		this.#syncSessionGate();
	}

	/**
	 * Installs the session's one before-model-call gate while a part of it is active (the refusal's hold stands, or the
	 * session is disposed) and removes it otherwise: any before-model-call gate turns an abort before the next request
	 * into a clean stop, which leaves no interrupted turn for `/retry`.
	 */
	#syncSessionGate(): void {
		if (this.#isDisposed || this.#holdGateActive) {
			this.#removeSessionGate ??= this.agent.addBeforeModelCall(this.#sessionGate);
		} else if (this.#removeSessionGate) {
			this.#removeSessionGate();
			this.#removeSessionGate = undefined;
		}
	}

	/**
	 * The session's gate, its parts in one fixed order whatever order they were enabled in: the refusal's hold, then
	 * disposal. The cost cap refuses before it, in its own model-call hook. The refusal's hold: while it stands a model
	 * call needs authority stamped at entry (model `model-call-start`), the request's own explicit or own input, or its
	 * run's, from a request of that run already accepted. Disposal: dispose is a reset that discards the history and
	 * every queue, so nothing admitted before it is sent (held input, a retry, a drain, a resend, a prompt admitted
	 * before it), while the run of a prompt admitted after it is a new owner and may send. A disposed session's gate
	 * applies only while the session still owns the agent: once a later session takes the shared agent over, the gate
	 * leaves that agent.
	 */
	readonly #sessionGate = (): { stop: true; reason: string } | undefined => {
		if (this.#isDisposed && agentOwners.get(this.agent) !== this) {
			this.#removeSessionGate?.();
			this.#removeSessionGate = undefined;
			return undefined;
		}
		if (this.#holdGateActive && this.#hold.inForce && !this.#runAuthority && !this.#requestAuthority) {
			this.#holdStoppedRun = true;
			return { stop: true, reason: "An accepted refusal holds this run until an explicit request" };
		}
		if (this.#isDisposed && !this.#runAdmittedAfterDispose) return { stop: true, reason: "session disposed" };
		return undefined;
	};

	/**
	 * At its end, a run the hold stopped at its model call (one no session entry admitted, such as `agent.prompt` called
	 * directly) has recorded the input of that call without sending it: like a refused prompt, that input leaves provider
	 * history until an explicit request carries it ({@link #withheldRecords}). Input an earlier request of the run
	 * delivered, before the last reply, is ordinary history and stays.
	 */
	#withholdStoppedRunInput(runMessages: readonly AgentMessage[]): void {
		if (!this.#holdStoppedRun) return;
		this.#holdStoppedRun = false;
		// The stop message ends a call whose turn was already open; the stopped call's input runs back to the reply before it.
		let index = runMessages.length - 1;
		if (runMessages[index]?.role === "assistant") index--;
		for (; index >= 0; index--) {
			const message = runMessages[index];
			if (message.role === "assistant") break;
			if (message.role === "user" || message.role === "developer" || message.role === "custom") {
				this.#withholdRecord(message);
			}
		}
	}

	/**
	 * The check a run start makes before its setup, and a post-prompt task before it runs: whether an accepted refusal
	 * ({@link #refusalInForce}) holds it back. Without authority it does not start. Queued input without authority is
	 * withheld first, so a run that starts takes it along only when the run is explicit and releases it.
	 */
	#refusalHolds(afterRefusal: AfterRefusal | undefined): boolean {
		if (afterRefusal === "explicit" || !this.#refusalInForce()) return false;
		this.#withholdUnauthorizedQueuedInput();
		if (afterRefusal === "own") return false;
		return afterRefusal !== "queued" || !this.agent.hasDeliverableQueuedMessages();
	}

	/** Leave queued input without authority ({@link #authorizedInput}) to a later explicit request. */
	#withholdUnauthorizedQueuedInput(): void {
		this.agent.withholdSessionQueuedMessages(
			[...this.agent.peekSteeringQueue(), ...this.agent.peekFollowUpQueue()].filter(
				message => !this.#authorizedInput.has(message),
			),
			this.#hold.generation,
		);
	}

	/**
	 * The run start check for a batch that runs as its own input (an IRC wake): after a refused run its messages without
	 * authority leave the batch and wait, withheld, for a later explicit request.
	 */
	#ownBatchForRunStart(messages: AgentMessage[]): AgentMessage[] {
		if (!this.#refusalInForce()) return messages;
		const unauthorized = messages.filter(message => !this.#authorizedInput.has(message));
		for (const message of unauthorized) this.agent.followUp(message);
		this.#refusalHolds("own");
		return unauthorized.length === 0 ? messages : messages.filter(message => this.#authorizedInput.has(message));
	}

	#skipAgentContinue(reason: AgentContinueSkipReason, request: ScheduledAgentContinueRequest): void {
		logger.debug("agent.continue skipped after scheduling", {
			reason,
			source: request.options.source,
			schedulerToken: request.schedulerToken,
		});
		request.options.onSkip?.(reason);
	}

	#handleAgentContinueOutcome(outcome: AgentContinueOutcome, request: ScheduledAgentContinueRequest): void {
		if (outcome.status === "skipped") {
			this.#skipAgentContinue(outcome.reason, request);
		} else if (outcome.status === "failed") {
			request.options.onError?.(outcome.error);
		}
	}

	async #runAgentContinue(
		signal: AbortSignal,
		request: ScheduledAgentContinueRequest,
		coalescedSources: Set<string>,
		onStart?: () => void,
	): Promise<AgentContinueOutcome> {
		// What the run's preparation changed (a retry's dropped reply), put back unless its run starts.
		const restores: Array<() => void> = [];
		const claiming = { started: false };
		const preparationGeneration = this.#promptGeneration;
		const preparationSession = this.sessionId;
		let preparing = true;
		// Whether the queued submission this continuation delivers carries authority of its own (see below).
		let queuedAuthority = false;
		// Latched: once the continue loses its authority, a later end of the hold does not renew it.
		const maintenanceOwner: MaintenanceOwner = {
			signal,
			canStart: () =>
				(preparing &&=
					!signal.aborted &&
					!this.#isDisposed &&
					this.#promptGeneration === preparationGeneration &&
					this.sessionId === preparationSession &&
					(request.afterRefusal === "explicit" ||
						request.afterRefusal === "own" ||
						queuedAuthority ||
						!this.#refusalInForce())),
		};
		try {
			// During an automatic-retry saga the primary model's selector cooldown
			// can expire while a chain-tail fallback is still mid-backoff. Restoring
			// the primary then would reset the retry budget and re-enter a model
			// that just failed — an unbounded loop. Skip the cooldown-expiry revert
			// for retries; the primary can still be restored on the next user
			// prompt or after the saga terminates.
			const isAutomaticRetry = request.options.source === "automatic-retry";
			let reverted = false;
			if (!isAutomaticRetry) {
				try {
					reverted = await this.#recovery.maybeRestoreRetryFallbackPrimary(signal);
				} catch (error) {
					// The abort that cancelled the primary's key lookup ends this continuation quietly.
					if (!signal.aborted) throw error;
				}
			}
			if (signal.aborted || this.#isDisposed || this.#abortInProgress) {
				return { status: "skipped", reason: "post-restore-unavailable" };
			}
			// A cooldown-expiry revert can drop the active window below the
			// accumulated context. The user-prompt path re-checks context after
			// the revert via runPrePromptCompactionIfNeeded; the auto-continue
			// path must do the same so agent.continue() never sends a
			// predictably oversized request to the reverted (smaller) model.
			// Queued input starts a turn as a typed prompt does, so it gets the same
			// maintenance first: a user submission's pass previewed by the composer
			// chip (model switch, cold resume), then the window check.
			const queuedOnly = request.options.queuedOnly === true;
			if (reverted || queuedOnly) {
				// A queued submission's pass runs under the submission's own authority, as its dequeued batch does: input
				// without authority is withheld first, and what an explicit or own entry queued may start the pass.
				if (queuedOnly && this.#refusalHolds(request.afterRefusal)) return { status: "skipped", reason: "refused" };
				const steering = this.agent.peekDeliverableSteeringQueue();
				const queued = !queuedOnly
					? []
					: steering.length > 0
						? steering
						: this.agent.peekDeliverableFollowUpQueue();
				queuedAuthority = queued.length > 0 && queued.every(message => this.#authorizedInput.has(message));
				const submission = queuedSubmissionQuery(queued);
				await this.#maintenance.withOwner(maintenanceOwner, () =>
					this.#maintenance.runPrePromptCompactionIfNeeded([...queued], {
						followupQuery: submission,
						isUserTurn: submission !== undefined,
					}),
				);
				if (signal.aborted || this.#isDisposed || this.#abortInProgress) {
					return { status: "skipped", reason: reverted ? "post-restore-unavailable" : "session-unavailable" };
				}
			}
			if (cfgRetryUsageAwareFallback.get(this.settings)) {
				if (!(await this.#runQueuedUsageAwarePreflight(signal))) {
					return { status: "skipped", reason: "session-unavailable" };
				}
				// A newer hold can land while the check awaits; an older check's success does not lift it, and a queued-only
				// continuation honors it before it delivers anything.
				if (request.options.queuedOnly && !this.#queuedInputDrainable()) {
					return { status: "skipped", reason: "should-continue-false" };
				}
			}
			if (signal.aborted || this.#isDisposed || this.#abortInProgress) {
				return { status: "skipped", reason: "session-unavailable" };
			}
			if (this.#refusalHolds(request.afterRefusal)) return { status: "skipped", reason: "refused" };
			if (request.options.prepareRun) {
				await request.options.prepareRun(restore => restores.push(restore));
				if (signal.aborted || this.#isDisposed || this.#abortInProgress) {
					return { status: "skipped", reason: "session-unavailable" };
				}
			}
			for (;;) {
				try {
					// Every claim, a re-claim after a busy wait included, checks the hold right before it.
					if (this.#refusalHolds(request.afterRefusal)) return { status: "skipped", reason: "refused" };
					const continueOptions = {
						queuedOnly: request.options.queuedOnly,
						firstRequestEffort: request.options.firstRequestEffort,
					};
					if (this.agent.state.isStreaming) {
						await this.agent.continue(signal, continueOptions);
						return { status: "completed" };
					}
					onStart?.();
					// An explicit continue or retry is a control item: its run's first request carries what refusals up to
					// its stamp held.
					const release = request.options.release;
					const settle = release === undefined ? undefined : this.#hold.claim(release);
					if (request.afterRefusal === "explicit") this.#requestAuthority = true;
					if (release !== undefined) this.#releaseHeld(release);
					this.#claiming = claiming;
					try {
						const continued = this.agent.continue(signal, continueOptions);
						if (this.agent.state.isStreaming) preparing = false;
						if (!this.agent.state.isStreaming) this.#holdCarryAgain();
						await continued;
					} finally {
						if (this.#claiming === claiming) this.#claiming = undefined;
						settle?.();
						// A claim that ends with no run spends its control: no authority outlives it, so the next explicit
						// entry claims and carries the held input itself.
						if (!claiming.started) this.#requestAuthority = false;
					}
					return { status: "completed" };
				} catch (error) {
					if (!(error instanceof AgentBusyError)) throw error;

					// A local scheduling overlap is not a failed continuation. Let the
					// active run and its async agent_end routing settle, then revalidate
					// this request before claiming the agent again.
					logger.debug("agent.continue waiting for active run", {
						source: request.options.source,
						schedulerToken: request.schedulerToken,
					});
					await this.agent.waitForIdle();
					await this.#drainInFlightEventHandlers();
					if (signal.aborted || this.#isDisposed || this.#abortInProgress || this.isCompacting) {
						return { status: "skipped", reason: "session-unavailable" };
					}
					if (request.options.generation !== undefined && this.#promptGeneration !== request.options.generation) {
						return { status: "skipped", reason: "stale-generation" };
					}
					if (request.options.shouldContinue && !request.options.shouldContinue()) {
						return { status: "skipped", reason: "should-continue-false" };
					}
				}
			}
		} catch (error) {
			logger.warn("agent.continue failed after scheduling", {
				source: request.options.source,
				schedulerToken: request.schedulerToken,
				coalescedSources: [...coalescedSources].filter(source => source !== request.options.source),
				error,
				stack: error instanceof Error ? error.stack : undefined,
			});
			return { status: "failed", error };
		} finally {
			preparing = false;
			if (!claiming.started) for (const restore of restores.reverse()) restore();
		}
	}

	#scheduleAgentContinue(options: ScheduledAgentContinueOptions): void {
		const request: ScheduledAgentContinueRequest = {
			schedulerToken: ++this.#agentContinueSchedulerToken,
			options,
			afterRefusal: options.explicit ? "explicit" : options.queuedOnly ? "queued" : undefined,
		};
		logger.debug("agent.continue scheduled", {
			source: options.source,
			schedulerToken: request.schedulerToken,
		});
		this.#pendingAgentContinueCount++;
		let pendingReleased = false;
		const releasePending = (flushIfIdle: boolean): void => {
			if (pendingReleased) return;
			pendingReleased = true;
			this.#pendingAgentContinueCount = Math.max(0, this.#pendingAgentContinueCount - 1);
			if (flushIfIdle && this.#pendingAgentContinueCount === 0 && !this.isStreaming && !this.#isDisposed) {
				this.yieldQueue.requestIdleFlush();
			}
		};
		this.#schedulePostPromptTask(
			async signal => {
				try {
					// Foreground compaction may be replacing history or reconnecting persistence.
					if (signal.aborted || this.#isDisposed || this.#abortInProgress || this.isCompacting) {
						this.#skipAgentContinue("session-unavailable", request);
						return;
					}
					if (options.shouldContinue && !options.shouldContinue()) {
						this.#skipAgentContinue("should-continue-false", request);
						return;
					}

					for (;;) {
						const active = this.#activeAgentContinue;
						if (!active) break;
						if (!active.turnEnded) {
							active.coalescedSources.add(options.source);
							logger.debug("agent.continue coalesced after scheduling", {
								source: options.source,
								schedulerToken: request.schedulerToken,
								activeSource: active.source,
								activeSchedulerToken: active.schedulerToken,
							});
							releasePending(false);
							this.#handleAgentContinueOutcome(await active.promise, request);
							return;
						}

						// A request made by the active turn's agent_end is its next step,
						// not a duplicate of that turn. Wait until it settles before starting.
						await active.promise;
						if (signal.aborted || this.#isDisposed || this.isCompacting) {
							this.#skipAgentContinue("session-unavailable", request);
							return;
						}
						if (options.generation !== undefined && this.#promptGeneration !== options.generation) {
							this.#skipAgentContinue("stale-generation", request);
							return;
						}
						if (options.shouldContinue && !options.shouldContinue()) {
							this.#skipAgentContinue("should-continue-false", request);
							return;
						}
						if (this.#refusalHolds(request.afterRefusal)) {
							this.#skipAgentContinue("refused", request);
							return;
						}
					}

					const inFlightEpoch = this.#beginInFlight();
					releasePending(false);
					const coalescedSources = new Set([options.source]);
					let observation: TurnObservation | undefined;
					const onStart = this.#ircWakeTurnObserver
						? () => {
								observation = this.#startTurnObservation(options.turnRecords ?? []);
							}
						: undefined;
					const promise = this.#runAgentContinue(signal, request, coalescedSources, onStart);
					const attempt: ActiveAgentContinue = {
						schedulerToken: request.schedulerToken,
						turnEnded: false,
						source: options.source,
						coalescedSources,
						promise,
					};
					this.#activeAgentContinue = attempt;
					let outcome: AgentContinueOutcome | undefined;
					try {
						outcome = await promise;
						this.#handleAgentContinueOutcome(outcome, request);
					} finally {
						// Clear the active attempt BEFORE #endInFlight(): the settle drain it
						// triggers (#drainStrandedQueuedMessages -> queued-message-drain) runs
						// synchronously and must start a fresh continue for messages queued
						// after this attempt's final poll, not coalesce onto the finished one.
						if (this.#activeAgentContinue === attempt) {
							this.#activeAgentContinue = undefined;
						}
						this.#usagePreflightReadyForNextModelCall = false;
						this.#endInFlight(inFlightEpoch);
						void this.#finishTurnObservation(
							observation,
							outcome?.status === "failed" ? outcome.error : undefined,
						);
					}
				} finally {
					releasePending(true);
				}
			},
			{
				delayMs: options.delayMs,
				generation: options.generation,
				afterRefusal: request.afterRefusal,
				onSkip: reason => {
					releasePending(true);
					this.#skipAgentContinue(reason, request);
				},
			},
		);
	}

	#scheduleCompactionContinuation(options: {
		generation: number;
		autoContinue: boolean;
		terminalTextAnswer: boolean;
		suppressContinuation: boolean;
	}): boolean {
		if (options.suppressContinuation) return false;
		if (this.agent.hasDeliverableQueuedMessages()) {
			this.#scheduleAgentContinue({
				source: "compaction-queued-message",
				queuedOnly: true,
				delayMs: 100,
				generation: options.generation,
				shouldContinue: () => this.#queuedInputDrainable(),
			});
			return true;
		}
		if (!options.autoContinue) return false;
		const activeGoal = this.#goalModeState?.enabled === true && this.#goalModeState.goal.status === "active";
		if (options.terminalTextAnswer && !activeGoal) return false;
		return this.#scheduleAutoContinuePrompt(options.generation);
	}

	#scheduleAutoContinuePrompt(generation: number): boolean {
		const continuePrompt = async () => {
			// Compaction summarizes away the first-message eager preludes, so re-assert the
			// delegate-via-tasks / phased-todo reminders on this auto-resumed turn. This runs
			// at invocation (past the abort check below), so an aborted continuation queues
			// nothing; scoped to this request via prependMessages, never the shared queue.
			const eagerNudges = this.#todo.buildPostCompactionEagerNudges();
			await this.#promptWithMessage(
				{
					role: "developer",
					content: [{ type: "text", text: autoContinuePrompt }],
					attribution: "agent",
					timestamp: Date.now(),
					// Distinguishes this run-initiating prompt from same-turn
					// continuation reminders (todo/plan) that are also persisted as
					// developer messages; replay uses it for the prompt→yield anchor.
					synthetic: true,
				},
				autoContinuePrompt,
				{
					skipPostPromptRecoveryWait: true,
					prependMessages: eagerNudges.length > 0 ? eagerNudges : undefined,
					authority: undefined,
				},
			);
		};
		this.#schedulePostPromptTask(
			async signal => {
				await Promise.resolve();
				if (signal.aborted) return;
				if (this.agent.hasDeliverableQueuedMessages()) {
					this.#scheduleAgentContinue({
						source: "auto-continue-queued-message",
						queuedOnly: true,
						generation,
						shouldContinue: () => this.#queuedInputDrainable(),
					});
					return;
				}
				await continuePrompt();
			},
			{ generation },
		);
		return true;
	}

	/** Cancel scheduled continuations; `reason` labels a continuation already running, as `agent.abort(reason)` does. */
	async #cancelPostPromptTasks(reason?: string): Promise<void> {
		this.#postPromptTasksAbortController.abort(reason);
		this.#postPromptTasksAbortController = new AbortController();
		this.#ttsr.resolveResume();

		const pendingTasks = Array.from(this.#postPromptTasks);
		if (pendingTasks.length === 0) {
			this.#resolvePostPromptTasks();
			return;
		}

		await Promise.allSettled(pendingTasks);
		if (this.#postPromptTasks.size === 0) {
			this.#resolvePostPromptTasks();
		}
	}
	/**
	 * Wait for retry, TTSR resume, and any background continuation to settle.
	 * Loops because a TTSR continuation can trigger a retry (or vice-versa),
	 * and fire-and-forget `agent.continue()` may still be streaming after
	 * the TTSR resume gate resolves.
	 */
	async #waitForPostPromptRecovery(generation?: number): Promise<void> {
		while (true) {
			// An abort bumps #promptGeneration. When this wait runs on behalf of a
			// specific prompt turn, stop as soon as that turn has been superseded:
			// its promise must resolve on the abort, not block on a queued
			// steer/follow-up that the post-abort drain starts as a fresh turn.
			if (generation !== undefined && this.#promptGeneration !== generation) return;
			const retryPromise = this.#recovery.retryPromise;
			if (retryPromise) {
				await retryPromise;
				continue;
			}
			const ttsrResumeGate = this.#ttsr.resumeGate;
			if (ttsrResumeGate) {
				await ttsrResumeGate;
				continue;
			}
			if (this.#postPromptTasksPromise) {
				await this.#postPromptTasksPromise;
				continue;
			}
			// Tracked post-prompt tasks cover deferred continuations scheduled from
			// event handlers. Keep the streaming fallback for direct agent activity
			// outside the scheduler.
			if (this.agent.state.isStreaming) {
				await this.agent.waitForIdle();
				continue;
			}
			break;
		}
	}

	#afterToolCall(ctx: AfterToolCallContext): AfterToolCallResult | undefined {
		if (
			this.#isTerminalYieldToolResult({
				toolName: ctx.toolCall.name,
				isError: ctx.isError,
				result: ctx.result,
			})
		) {
			this.#advisors.prepareForTerminalYieldAdvisorDrain();
			this.#markTerminalYieldToolCall(ctx.toolCall.id);
			this.#synchronouslyTerminatedYieldToolCallIds.add(ctx.toolCall.id);
			this.agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
		}
		return this.#ttsr.afterToolCall(ctx);
	}
	/**
	 * Emits the extension `tool_call` event for a loop-dispatched call at
	 * arg-prep time — before access scheduling, `tool_execution_start`,
	 * and the wrapper's approval gate. A handler block becomes a blocked tool
	 * result; a handler `input` revision becomes the arguments the loop
	 * schedules, displays, persists, and executes, so approval resolves against
	 * what actually runs. Marks the dispatch so `ExtensionToolWrapper` does not
	 * emit a second event (tool commands dispatched inside `bash` and direct
	 * non-loop execution still emit there).
	 */
	async #beforeToolCall(ctx: BeforeToolCallContext, signal?: AbortSignal): Promise<BeforeToolCallResult | undefined> {
		const runner = this.#extensionRunner;
		runner?.markLoopToolCall?.(ctx.toolCall.id, ctx.tool.name);
		const ttsrResult = await this.#ttsr.beforeToolCall(ctx);
		if (ttsrResult) {
			runner?.clearLoopToolCall?.(ctx.toolCall.id, ctx.tool.name);
			return ttsrResult;
		}
		if (!runner?.hasHandlers("tool_call")) return undefined;
		const metadata = ctx.toolCall.providerMetadata;
		const computer = metadata?.type === "computer" ? metadata : undefined;
		// Parity with the wrapper's pre-emit short-circuit: an already-denied
		// call never reaches extensions. Deny is mode-independent (tool decision
		// or user policy), so resolving under the most permissive mode is exact;
		// the wrapper still enforces the mode-accurate gate before execution.
		const userPolicies: Record<string, unknown> = cfgToolsApproval.get(this.settings);
		const approvalArgs = computer ? { actions: computer.actions } : ctx.args;
		if (resolveApproval(ctx.tool, approvalArgs, "yolo", userPolicies).policy === "deny") {
			return undefined;
		}
		const eventArgs = computer
			? { actions: computer.actions, pendingSafetyChecks: computer.pendingSafetyChecks }
			: ctx.args;
		runner.markToolCallEmitted(ctx.toolCall.id, ctx.tool.name);
		let callResult: Awaited<ReturnType<ExtensionRunner["emitToolCall"]>>;
		try {
			callResult = await runner.emitToolCall(
				{
					type: "tool_call",
					toolName: ctx.tool.name,
					toolCallId: ctx.toolCall.id,
					input: normalizeToolEventInput(ctx.tool.name, resolveToolEventInput(ctx.tool, eventArgs)),
				},
				signal,
			);
		} catch (error) {
			runner.clearLoopToolCall?.(ctx.toolCall.id, ctx.tool.name);
			throw obfuscateProviderError(this.#obfuscator, error);
		}
		if (callResult?.block) {
			runner.clearLoopToolCall?.(ctx.toolCall.id, ctx.tool.name);
			return {
				block: true,
				reason:
					this.#providerBoundary.obfuscateText(callResult.reason) || "Tool execution was blocked by an extension",
			};
		}
		// A computer call's event input is a synthetic {actions, pendingSafetyChecks}
		// view, not the execution params — a revision cannot map back onto them.
		const args = callResult?.input !== undefined && !computer ? callResult.input : undefined;
		const additionalContext = callResult?.additionalContext;
		if (args === undefined && additionalContext === undefined) return undefined;
		const obfuscator = this.#obfuscator;
		return {
			args: args && obfuscator?.obfuscates() ? obfuscateToolArguments(obfuscator, args) : args,
			additionalContext,
		};
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	#findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	#localProtocolOptions(): LocalProtocolOptions {
		return {
			getArtifactsDir: () => this.sessionManager.getArtifactsDir(),
			getSessionId: () => this.sessionManager.getSessionId(),
		};
	}

	#resetSessionStopContinuationState(): void {
		this.#sessionStopContinuationCount = 0;
		this.#sessionStopHookActive = false;
	}

	#clearPendingSessionStopContinuations(): void {
		if (!this.#pendingNextTurnMessages.some(message => message.customType === "session-stop-continuation")) {
			return;
		}
		this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(
			message => message.customType !== "session-stop-continuation",
		);
	}

	#sessionStopContinuationContext(result: SessionStopEventResult | undefined): string | undefined {
		if (!result) return undefined;
		const additionalContext =
			typeof result.additionalContext === "string" && result.additionalContext.length > 0
				? result.additionalContext
				: undefined;
		const reason = typeof result.reason === "string" && result.reason.length > 0 ? result.reason : undefined;
		if (result.decision === "block") {
			return reason ?? additionalContext ?? prompt.render(sessionStopBlockedPrompt);
		}
		if (result.continue === true) {
			return additionalContext ?? reason;
		}
		return undefined;
	}

	/**
	 * A model loop's `agent_end` reached its routing decision. `continuing`: the
	 * session scheduled its own follow-up (retry, compaction continuation, reminder,
	 * hook turn), so the loop pauses now. Otherwise the model yielded, and
	 * {@link #checkRun} decides once the session is quiet whether something resumes
	 * the run (pause) or nothing can (the run's `agent_end`). Every core `agent_end`
	 * MUST reach this exactly once; `#dispatchAgentEvent` calls it when maintenance
	 * throws first.
	 */
	#endLoop(event: AgentEndEvent, activeMessages: AgentMessage[], loopEpoch: number, options?: LoopEndOptions): void {
		this.#settledAgentEnd = event;
		// Maintenance awaits before routing, and a wake, steer or scheduled continuation can
		// start the next loop meanwhile. Its `agent_start` already told subscribers the run
		// goes on, so this end folds into the run instead of being announced after it;
		// extensions, notified per loop, still hear of it.
		if (loopEpoch !== this.#runEpoch) {
			void this.#notifyExtensionsLoopEnd(activeMessages, { awaiting: false });
			return;
		}
		// A loop whose start was never observed (it began while the agent was disconnected)
		// still belongs to a run that must end.
		this.#openRun();
		const end: LoopEnd = { event, activeMessages, yielded: !options?.continuing, paused: false };
		this.#loopEnd = end;
		if (options?.continuing) this.#pauseLoop(end);
		this.#scheduleRunCheck();
	}

	#openRun(): void {
		if (this.#runActive) return;
		this.#runActive = true;
		this.#runEnded = Promise.withResolvers<void>();
		this.#emitRunState("running");
	}

	/** Announce `end` as a pause of the open run, once; `awaiting` when only outside work resumes it. */
	#pauseLoop(end: LoopEnd, awaiting = false): void {
		if (end.paused) return;
		end.paused = true;
		void this.#emitSessionEvent({
			type: "agent_pause",
			messages: end.event.messages,
			yielded: end.yielded,
			awaiting,
		}).catch(error => logger.warn("agent_pause session event emission failed", { error: String(error) }));
		void this.#notifyExtensionsLoopEnd(end.activeMessages, { awaiting });
	}

	/**
	 * Extensions keep one `agent_end` per stopped model loop: `pause` marks a loop whose
	 * run goes on (`willContinue`, plus `awaitingAsyncWork` when only outside work resumes
	 * it); without it the notification is the run's end.
	 */
	async #notifyExtensionsLoopEnd(messages: AgentMessage[], pause?: { awaiting: boolean }): Promise<void> {
		try {
			await this.#extensionRunner?.emit({
				type: "agent_end",
				messages: [...messages],
				...(pause ? { willContinue: true } : {}),
				...(pause?.awaiting ? { awaitingAsyncWork: true } : {}),
			});
		} catch (error) {
			logger.error("Agent end extension notification failed", { error });
		}
	}

	/** Re-check the open run on the next microtask; triggers coalesce. */
	#scheduleRunCheck(): void {
		if (this.#runCheckScheduled || !this.#runActive) return;
		this.#runCheckScheduled = true;
		queueMicrotask(() => {
			this.#runCheckScheduled = false;
			this.#checkRun();
		});
	}

	/**
	 * Decide the open run's fate once the session is quiet — no loop or prompt in
	 * flight, no post-prompt work (routing, scheduled continuations, idle flushes),
	 * no abort unwinding, no admitted submission: continue it once with the
	 * stall guard's notice while agents stay blocked on this one with nothing to
	 * wake it ({@link #continueForStalledWaiters}), pause it while
	 * {@link wakeSources} can resume it, otherwise end it.
	 *
	 * Runs after every change that can leave the session quiet: a loop end, the
	 * in-flight bracket or post-prompt work draining, an abort, a job settling, its
	 * delivery ending or being acknowledged, a child agent's status or any block
	 * changing, an IRC wake hold or compaction wait ending, the agent reconnecting.
	 * A source that goes away without waking the run (a cancelled job, a delivery
	 * that started no turn, a child that finished without writing) therefore ends
	 * it here.
	 */
	#checkRun(): void {
		if (!this.#runActive || this.#isDisposed) return;
		if (this.isStreaming || this.#postPromptTasks.size > 0 || this.#abortUnwinds.size > 0) return;
		if (this.#admittedSubmissionCount > 0 || this.#settleCallbackFlushes > 0) return;
		// Transitions and `/compact` detach the agent while they abort and rebuild; the
		// reconnect re-checks.
		if (this.#unsubscribeAgent === undefined) return;
		// The live loop ended while the agent was detached, so its `agent_end` never routed.
		this.#loopEnd ??= {
			event: { type: "agent_end", messages: [] },
			activeMessages: [...this.agent.state.messages],
			yielded: true,
			paused: false,
		};
		// An agent may start blocking on this one after its loop stopped (a paused run): the
		// stall guard's notice turn then continues the run, as at the loop's end.
		if (this.#lastTurnSettledCleanly() && this.#continueForStalledWaiters()) {
			// A stop-time notice, not outside work, resumes the run.
			if (!this.#loopEnd.paused) this.#loopEnd = { ...this.#loopEnd, yielded: false };
			this.#pauseLoop(this.#loopEnd);
			return;
		}
		if (this.#wakeSources()) {
			this.#pauseLoop(this.#loopEnd, true);
			return;
		}
		const end = this.#loopEnd;
		this.#closeRun();
		void this.#emitSessionEvent(end.event).catch(error =>
			logger.warn("agent_end session event emission failed", { error: String(error) }),
		);
		// A subscriber may queue input from `agent_end` itself (a collab guest's steer racing
		// the settle): nothing polls the queue any more, so it starts the next run.
		this.#drainStrandedQueuedMessages();
		void this.#notifyExtensionsLoopEnd(end.activeMessages);
	}

	/** Whether the latest model turn ended on its own with an answer: no error, abort, or stop mid-tool-use. */
	#lastTurnSettledCleanly(): boolean {
		const last = this.getLastAssistantMessage();
		if (!last || last.stopReason === "error" || last.stopReason === "aborted") return false;
		return !last.content.some(content => content.type === "toolCall");
	}

	#closePassiveDeliveries(): void {
		this.#passiveCutoff = this.#asyncJobManager?.latestGeneration ?? 0;
		this.yieldQueue.clear("passive-job-result");
		this.yieldQueue.clear("passive-job-notify");
	}

	/** Close the open run; without a following `agent_end`, a transition or dispose abandons it. */
	#closeRun(): void {
		this.#runActive = false;
		if (this.backgroundLifecycle === "externalHost") this.#closePassiveDeliveries();
		this.#loopEnd = undefined;
		this.#emitRunState("idle");
		const ended = this.#runEnded;
		this.#runEnded = undefined;
		ended?.resolve();
	}

	/** @returns true when a hidden session_stop continuation turn was scheduled. */
	async #emitSessionStopEvent(
		messages: AgentMessage[],
		lastAssistantMessage = this.getLastAssistantMessage(),
	): Promise<boolean> {
		if (this.#abortInProgress || this.#isDisposed || this.#activeAgentPromptGeneration !== this.#promptGeneration) {
			this.#resetSessionStopContinuationState();
			return false;
		}
		if (this.#agentKind === "sub" || !this.#extensionRunner?.hasHandlers("session_stop")) {
			return false;
		}
		const generation = this.#promptGeneration;
		const result = await this.#extensionRunner.emitSessionStop({
			messages,
			turn_id: Math.max(0, this.#turnIndex - 1),
			last_assistant_message: lastAssistantMessage,
			session_id: this.sessionId,
			session_file: this.sessionFile,
			stop_hook_active: this.#sessionStopHookActive,
			signal: this.#postPromptTasksAbortController.signal,
		});
		if (this.#promptGeneration !== generation || this.#abortInProgress || this.#isDisposed) {
			this.#resetSessionStopContinuationState();
			return false;
		}
		// The hook hears of a terminal refusal's stop, but neither its `continue` nor its `block` starts a turn: that
		// turn would send the refused operation again before any new input.
		if (lastAssistantMessage && this.#recovery.isTerminalRefusal(lastAssistantMessage)) {
			this.#resetSessionStopContinuationState();
			return false;
		}
		const additionalContext = this.#sessionStopContinuationContext(result);
		if (!additionalContext) {
			this.#resetSessionStopContinuationState();
			return false;
		}
		if (result?.decision !== "block" && this.#sessionStopContinuationCount >= SESSION_STOP_CONTINUATION_CAP) {
			logger.warn("session_stop continuation cap reached", {
				providerSessionId: this.sessionId,
				cap: SESSION_STOP_CONTINUATION_CAP,
			});
			this.#resetSessionStopContinuationState();
			return false;
		}
		if (result?.decision !== "block") this.#sessionStopContinuationCount++;
		this.#sessionStopHookActive = true;
		this.#queueHiddenNextTurnMessage(
			{
				role: "custom",
				customType: "session-stop-continuation",
				content: additionalContext,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			},
			true,
		);
		return true;
	}

	/** Emit extension events based on session events */
	async #emitExtensionEvent(event: AgentSessionEvent): Promise<void> {
		if (!this.#extensionRunner) return;
		if (event.type === "agent_start") {
			this.#turnIndex = 0;
			await this.#extensionRunner.emit({ type: "agent_start" });
			return;
		}

		// Extensions hear of every stopped loop as `agent_end` from #notifyExtensionsLoopEnd, with
		// the loop's session messages, so `session_stop` control hooks are not blocked by
		// unrelated notification-only work.
		if (event.type === "agent_end" || event.type === "agent_pause") return;
		if (!this.#extensionRunner.hasHandlers(event.type)) return;
		const mapped = extensionEventFromSessionEvent(event, this.#turnIndex);
		if (!mapped) return;
		if (event.type === "turn_end") this.#turnIndex++;
		await this.#extensionRunner.emit(mapped);
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		// Copy-on-write: `#emit` iterates the array it read without copying it.
		this.#eventListeners = [...this.#eventListeners, listener];

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this.#eventListeners.indexOf(listener);
			if (index === -1) return;
			const listeners = this.#eventListeners.slice();
			listeners.splice(index, 1);
			this.#eventListeners = listeners;
		};
	}

	/**
	 * Snapshot the latest unpersisted display result for each active tool or
	 * returned background call. Focus rebuilds replay these after reconstructing
	 * persisted transcript state.
	 */
	activeToolExecutionUpdates(): readonly Extract<AgentSessionEvent, { type: "tool_execution_update" }>[] {
		return [...this.#activeToolExecutionUpdates.values()];
	}

	/**
	 * Observe run-state transitions: `running` when a run opens, `idle` when it ends
	 * (just before its `agent_end`) or a transition abandons it. A paused run stays
	 * `running`. The registry mirrors these into the agent's ref status.
	 */
	subscribeRunState(listener: (state: "running" | "idle") => void): () => void {
		this.#runStateListeners.add(listener);
		return () => this.#runStateListeners.delete(listener);
	}

	subscribeSpeculationState(listener: () => void): () => void {
		this.#speculationListeners.add(listener);
		return () => this.#speculationListeners.delete(listener);
	}

	/**
	 * Epoch ms the current run started, stable across its loops and pauses and
	 * across UI focus switches; undefined while no run is active.
	 */
	get runStartedAt(): number | undefined {
		return this.#runStartedAt;
	}

	/**
	 * Current prompt-cache warming state, for hosts that surface it. Undefined
	 * when the session has no warmer (side-channels, subagents, older hosts).
	 */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this.#cacheWarmer?.status;
	}

	/**
	 * Prompt cache entry the latest main-loop request wrote, while the
	 * conversation still matches it. Undefined when the session has no warmer
	 * or the model declares no cache lifetime.
	 */
	get promptCacheEntry(): PromptCacheEntry | undefined {
		return this.#cacheWarmer?.cacheEntry;
	}

	/**
	 * Arms the prompt-cache warmer for a main-loop request. Called from the
	 * session streamFn with its raw request options; retention settings are
	 * resolved here to match the settings-aware stream wrapper.
	 * {@link markPromptCacheDispatched} starts the armed entry's lifetime once the request is sent.
	 */
	startCacheWarming(model: Model, context: Context, options: SimpleStreamOptions): void {
		const warmer = this.#cacheWarmer;
		if (!warmer) return;
		// The warmer keeps its confirmed entry across requests until a response
		// replaces it; another transcript's entry says nothing about this one.
		const sessionId = this.sessionManager.getSessionId();
		if (this.#promptCacheArmSessionId !== sessionId) warmer.cancel();
		this.#promptCacheArmSessionId = sessionId;
		// A copy: `/clear` truncates the live array in place, which an alias would follow.
		const armMessages = this.messages.slice();
		const armRevision = historyRevision(armMessages, armMessages.length);
		// A refresh is a request of its own: a refusal of it is not the turn's, so it carries no turn observer.
		const warmingOptions = {
			...options,
			onDispatchRefusal: undefined,
			cacheRetention: options.cacheRetention ?? configuredCacheRetention(this.settings),
		};
		const armShape = this.#promptCacheShape(model);
		const dispatched = warmer.start({ model, context, options: warmingOptions }, () =>
			this.#promptCacheChange(armShape, armMessages, armRevision),
		);
		this.#promptCacheDispatch.set(context, dispatched);
	}

	/**
	 * Starts the prompt cache entry's lifetime for the request armed with `context` (see
	 * {@link CacheWarmer.start}). The session streamFn calls it from `onPayload`, as the provider
	 * sends the request, past any wait for an in-flight slot.
	 */
	markPromptCacheDispatched(context: Context): void {
		this.#promptCacheDispatch.get(context)?.();
	}

	/**
	 * What the next request would send differently from the one armed with
	 * `arm`, `armMessages` and their `armRevision`; undefined while it would read
	 * the same prefix. Replaying the old shape would keep an entry nobody reads.
	 */
	#promptCacheChange(
		arm: PromptCacheShape,
		armMessages: readonly AgentMessage[],
		armRevision: number,
	): PromptCacheChange | undefined {
		const next = this.#promptCacheShape(this.model);
		if (next.model !== arm.model) return { kind: "model", from: arm.modelName, to: next.modelName };
		if (next.thinkingLevel !== arm.thinkingLevel) {
			return { kind: "thinking", from: arm.thinkingLevel ?? "off", to: next.thinkingLevel ?? "off" };
		}
		if (next.tools !== arm.tools) return { kind: "tools" };
		if (next.systemPrompt !== arm.systemPrompt) return { kind: "system-prompt" };
		if (next.retention !== arm.retention) return { kind: "retention" };
		// The armed request must still be a prefix of the live messages by
		// entry identity: appends are fine (tool results mid-run), but a
		// rewrite, shallow array copy with new objects, compaction, branch,
		// or session switch invalidates the cache key.
		const current = this.messages;
		if (current.length < armMessages.length) return { kind: "history" };
		for (let index = 0; index < armMessages.length; index++) {
			if (current[index] !== armMessages[index]) return { kind: "history" };
		}
		// In-place pruning can change content under the same identity.
		if (historyRevision(current, armMessages.length) !== armRevision) return { kind: "history" };
		return undefined;
	}

	/** The request inputs outside the transcript that are part of the cache key. */
	#promptCacheShape(model: Model | undefined): PromptCacheShape {
		// The committed head is what requests send; it only changes at a fold. Both hashes are
		// memoized per committed object, so an unchanged head costs two lookups.
		const wire = this.agent.wireTools;
		return {
			model: model ? formatModelStringWithRouting(model) : "",
			modelName: model?.name ?? "no model",
			thinkingLevel: this.thinkingLevel,
			tools: wire ? wireToolsHash(wire) : Bun.hash(JSON.stringify(this.agent.normalizedTools())).toString(36),
			systemPrompt: systemPromptHash(this.agent.state.systemPrompt),
			retention: cfgProvidersCacheRetention.get(this.settings),
		};
	}

	/**
	 * What the next request finds in the prompt cache at `nowMs`. Undefined
	 * without a warmer (side sessions) or a reply that used the cache.
	 * `nextTokens` is the next request's context size when the caller already
	 * counted it (the status line); otherwise it is counted here.
	 */
	getPromptCacheStatus(nowMs = Date.now(), nextTokens?: number): PromptCacheStatus | undefined {
		const warmer = this.#cacheWarmer;
		if (!warmer) return undefined;
		const armed = this.#promptCacheArmSessionId === this.sessionManager.getSessionId();
		const view = armed ? warmer.confirmedView : undefined;
		// Back on a model after another one's turns: the entry this model confirmed speaks for its
		// prefix, not the other model's newer one. It has no warm-up running.
		const model = this.model;
		const modelKey = model && wireModelKey(model);
		const own =
			armed && view?.entry && modelKey !== undefined && wireModelKey(view.entry.model) !== modelKey
				? warmer.confirmedEntryFor(modelKey)
				: undefined;
		const confirmed = own ?? view?.entry;
		const change = confirmed?.change;
		// A replaced transcript (rewind, branch switch, reload, compaction) no longer extends the
		// armed request; the branch now on screen says what its own replies cached.
		const live = confirmed !== undefined && change?.kind !== "history";
		const entry: ObservedPromptCacheEntry | undefined = live
			? { ...confirmed, change, inferred: false }
			: this.#inferredPromptCacheEntry();
		if (!entry) return undefined;
		return promptCacheStatus(entry, {
			nowMs,
			warming: live && !own ? view?.warming : undefined,
			nextTokens: nextTokens ?? this.getContextUsage()?.tokens ?? 0,
		});
	}

	/**
	 * The entry the branch's newest cached reply left, for a transcript this
	 * process has not sent yet (a reopened or switched session): touched at the
	 * reply's send time or a later warm refresh that hit, under the lifetime its
	 * model declares for the tier the reply wrote. Thinking level, tools and
	 * credential at the time are unknown; model, compaction and the system
	 * prompt digest recorded for that reply are not.
	 */
	#inferredPromptCacheEntry(): ObservedPromptCacheEntry | undefined {
		const observed = this.#branchPromptCacheObservation();
		if (!observed) return undefined;
		const { reply } = observed;
		// A server-side fallback retags the reply with the served model; the cache entry is the requested one's.
		const fallback = reply.content.find(block => block.type === "fallback");
		const model = this.#modelRegistry.find(
			reply.provider,
			fallback?.type === "fallback" ? fallback.from.model : reply.model,
		);
		if (!model) return undefined;
		const isOAuth = model.api === "anthropic-messages" && this.#modelRegistry.isUsingOAuth(model);
		const requestedTier = resolvePromptCacheTier(
			model,
			{ cacheRetention: configuredCacheRetention(this.settings) },
			isOAuth,
		);
		// A reply that used the cache wrote some tier even when the next request asks for none; a provider
		// that reports no split (Codex) wrote the default one.
		const tier =
			observedPromptCacheTier(reply.usage) ?? requestedTier ?? resolvePromptCacheTier(model, undefined, isOAuth);
		if (tier === undefined) return undefined;
		const current = this.model;
		let change: ObservedPromptCacheEntry["change"];
		if (current?.provider !== model.provider || current.id !== model.id) {
			change = { kind: "model", from: model.name, to: current?.name ?? "no model" };
		} else if (requestedTier !== tier) {
			// The next request asks for another tier, or for no caching at all.
			change = { kind: "retention" };
		} else if (observed.compacted) {
			change = { kind: "compaction" };
		} else {
			change = this.#headChangeSinceSent(model);
		}
		return {
			model,
			tier,
			touchedAt: Math.max(reply.timestamp, observed.warmedAt),
			ttlMs: promptCacheTtlMs(model, tier),
			change,
			refreshMissed: observed.refreshMissed,
			promptTokens: promptTokensOf(reply.usage),
			inferred: true,
		};
	}

	/** How the live head differs from the head the branch last sent `model`, read off its persisted entry. */
	#headChangeSinceSent(model: Model): ObservedPromptCacheEntry["change"] {
		const sent = this.#persistedHeadFor(model);
		const live = this.#tools.committedHead;
		if (!sent || !live || sent.modelKey !== live.modelKey) return undefined;
		if (sent.promptHash !== live.promptHash) return { kind: "system-prompt" };
		if (sent.toolsHash !== live.toolsHash) return { kind: "tools" };
		return undefined;
	}

	/**
	 * The branch's newest reply that used the prompt cache, with what followed it
	 * (the latest warm refresh, a compaction).
	 */
	#branchPromptCacheObservation(): BranchPromptCacheObservation | undefined {
		return this.#branchPromptCacheScanned().observation;
	}

	/** The branch folded into per-model cache observations; each entry is folded once per branch view. */
	#branchPromptCacheScanned(): BranchPromptCacheScan {
		const branch = this.sessionManager.getBranchView();
		let scan = this.#branchPromptCacheScan;
		if (scan?.branch !== branch) {
			scan = { branch, scanned: 0, observation: undefined, byModel: new Map() };
			this.#branchPromptCacheScan = scan;
		}
		if (scan.scanned < branch.length) scanBranchPromptCache(scan);
		return scan;
	}

	/**
	 * Whether `modelKey`'s prompt cache still holds this branch's prefix: its newest cached reply on
	 * the branch (or the warmer's live entry for it) is within the cache lifetime, with no history
	 * rewrite after it. Persistent caches stay warm. Decides whether a held head may fold.
	 */
	#promptCacheWarmFor(modelKey: string, nowMs = Date.now()): boolean {
		const [provider = "", modelId = ""] = modelKey.split("\u0000");
		const observed = this.#branchPromptCacheScanned().byModel.get(cacheModelKey(provider, modelId));
		if (!observed || observed.compacted || observed.refreshMissed) return false;
		const model = this.#modelRegistry.find(provider, modelId);
		if (!model) return false;
		if (isPromptCachePersistent(model)) return true;
		const isOAuth = model.api === "anthropic-messages" && this.#modelRegistry.isUsingOAuth(model);
		const tier = observedPromptCacheTier(observed.reply.usage) ?? resolvePromptCacheTier(model, undefined, isOAuth);
		if (tier === undefined) return false;
		let expiresAt = Math.max(observed.reply.timestamp, observed.warmedAt) + promptCacheTtlMs(model, tier);
		// The warmer's live keepalive can outlast what the branch records.
		const confirmed =
			this.#promptCacheArmSessionId === this.sessionManager.getSessionId()
				? this.#cacheWarmer?.confirmedEntryFor(modelKey)
				: undefined;
		if (confirmed) {
			expiresAt = Math.max(expiresAt, confirmed.touchedAt + confirmed.ttlMs, confirmed.keptAliveUntil ?? 0);
		}
		return nowMs < expiresAt;
	}

	/**
	 * Starts head bookkeeping over for a transcript change (new session, reset, switch, branch move):
	 * the branch's persisted head for the current model is reused while its cache may be warm, and
	 * the next allowed reconcile folds whatever differs.
	 */
	#restartHeads(): void {
		this.#prefixEpoch++;
		this.#unpersistedHead = undefined;
		this.#inFlightFold = undefined;
		this.#lastTurnSystemPromptOverride = undefined;
		this.#tools.restartHeads(this.#persistedHeadFor(this.model));
		this.#tools.reconcileHead().catch(error => {
			// Logged raw: an unprintable failure must not throw out of its own catch.
			logger.warn("Head reconcile after a transcript change failed", { error });
		});
	}

	/** The newest head persisted on this branch for `model`, kept so a resumed transcript keeps its bytes. */
	#persistedHeadFor(model: Model | undefined): PersistedHead | undefined {
		if (!model) return undefined;
		const key = wireModelKey(model);
		const branch = this.sessionManager.getBranchView();
		const memo = this.#persistedHeadMemo;
		if (memo?.branch.deref() === branch && memo.length === branch.length && memo.key === key) return memo.head;
		let head: PersistedHead | undefined;
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type === "reset_boundary") break;
			if (entry.type !== "custom" || entry.customType !== COMMITTED_HEAD_CUSTOM_TYPE) continue;
			const found = persistedHeadOf(entry.data);
			if (found?.modelKey === key) {
				head = found;
				break;
			}
		}
		this.#persistedHeadMemo = { branch: new WeakRef(branch), length: branch.length, key, head };
		return head;
	}

	/** A fold drops an inherited cache key when it changed bytes, and is persisted ahead of the next model call. */
	#onHeadFolded(fold: HeadFold): void {
		if (fold.changed) this.#clearInheritedProviderPromptCacheKey();
		// A fold that reproduced the branch's persisted head changes nothing on the wire. It is persisted again only when
		// that entry records another memory digest (older entries record none): a later adoption checks the digest.
		const persisted = this.#unpersistedHead ? undefined : this.#persistedHeadFor(this.model);
		const sameBytes =
			persisted?.modelKey === fold.modelKey &&
			persisted.promptHash === fold.promptHash &&
			persisted.toolsHash === fold.toolsHash;
		if (sameBytes && persisted.memoryDigest === fold.memoryDigest) return;
		this.#unpersistedHead = fold;
		if (sameBytes) return;
		// A carried tool change rides the provider's tool controls after the cached prefix: content
		// already sent keeps its form. A fold moves only its own model's prefix.
		if (fold.cause !== "tool-change") {
			const [provider = "", modelId = ""] = fold.modelKey.split("\u0000");
			this.#moveModelPrefix(provider, modelId);
		}
	}

	#moveModelPrefix(provider: string, modelId: string): void {
		const key = cacheModelKey(provider, modelId);
		this.#modelPrefixEpochs.set(key, (this.#modelPrefixEpochs.get(key) ?? 0) + 1);
	}

	/**
	 * Whether `modelKey`'s model keeps its prompt cache without a lifetime: holding a change would wait
	 * for a cold cache that never comes, so its head changes always fold at once.
	 */
	#promptCachePersistentFor(modelKey: string): boolean {
		const [provider = "", modelId = ""] = modelKey.split("\u0000");
		const model = this.#modelRegistry.find(provider, modelId);
		return model !== undefined && isPromptCachePersistent(model);
	}

	/**
	 * Whether a dispatched request to `modelKey`'s model still awaits its reply, which writes the cache
	 * under the head it sent. Not before the session's first request settled: tools and MCP servers
	 * arriving at startup may still fold into the next request.
	 */
	#promptCacheBeingWritten(modelKey: string): boolean {
		if (!this.#replySettled || this.#replyPendingFor === undefined) return false;
		const [provider = "", modelId = ""] = modelKey.split("\u0000");
		return this.#replyPendingFor === cacheModelKey(provider, modelId);
	}

	/**
	 * A message-layer forced event rewrote how sent messages render from the next request on: a
	 * sanctioned prefix move. With `model` (sent-inline images switched to references over its byte
	 * budget) only that model's prefix moves; without (`images.blockImages`, `images.noAutoResize`) every model's.
	 */
	notePrefixRewrite(model?: Model): void {
		if (model) this.#moveModelPrefix(model.provider, model.id);
		else this.#prefixEpoch++;
	}

	/**
	 * An extension moved the request prefix itself: a `before_agent_start` system-prompt override
	 * that differs from the previous turn's, or a `context` hook that rewrote messages already sent.
	 * The break happens anyway, so it is a forced event: held head changes fold with it.
	 */
	noteExtensionPrefixRewrite(event: "before_agent_start" | "context", extensions: readonly string[] = []): void {
		this.#forceHeadEvent();
		logger.debug("Extension rewrote the request prefix", { event, extensions });
	}

	/** Compares a turn's `before_agent_start` override with the previous turn's. */
	#noteTurnSystemPromptOverride(override: string[] | undefined): void {
		const previous = this.#lastTurnSystemPromptOverride;
		this.#lastTurnSystemPromptOverride = override;
		const same =
			override === undefined
				? previous === undefined
				: previous !== undefined && samePromptBlocks(previous, override);
		if (!same) this.noteExtensionPrefixRewrite("before_agent_start");
	}

	/**
	 * Image descriptions that settled after their images were sent in another form, appended as a
	 * hidden notice: the messages the images rode keep their bytes (see `ImageDescriptions`).
	 */
	#takeImageDescriptionNotice(): CustomMessage | undefined {
		const model = this.model;
		const late = model ? this.#imageDescriptions?.takeLateDescriptions(model) : undefined;
		if (!late || late.length === 0) return undefined;
		return {
			role: "custom",
			customType: IMAGE_DESCRIPTION_NOTICE_MESSAGE_TYPE,
			content: prompt.render(imageDescriptionNoticePrompt, { descriptions: late.join("\n\n") }),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	/**
	 * `options` with its latch observer also reporting to {@link noteProviderLatch} when the request runs on
	 * this session's provider state: a latch any request flips there (main turn, side request, advisor,
	 * compaction) changes how every later request on it serializes. A request on its own state (the
	 * auto-learn capture) moves nothing here.
	 */
	observeProviderLatches(options: SimpleStreamOptions): SimpleStreamOptions {
		if (options.providerSessionState !== this.#providerSessionState) return options;
		const observer = options.onProviderLatch;
		return {
			...options,
			onProviderLatch: latch => {
				this.noteProviderLatch(latch);
				observer?.(latch);
			},
		};
	}

	/** A provider changed how it serializes unchanged input for the rest of its session: a sanctioned prefix move. */
	noteProviderLatch(latch: ProviderLatch): void {
		this.#moveModelPrefix(latch.provider, latch.modelId);
		if (latch.name === "additional-tools") this.#tools.noteToolCarryRefused(latch.provider, latch.modelId);
		logger.debug("Provider latch moved the request prefix", { ...latch });
	}

	/**
	 * Writes the fold the dispatched request captured to the branch as that request goes out. A fold
	 * made while it was in flight stays unpersisted until a request sends it.
	 */
	#persistFoldedHead(): void {
		const fold = this.#inFlightFold;
		if (!fold) return;
		this.#inFlightFold = undefined;
		if (this.#unpersistedHead === fold) this.#unpersistedHead = undefined;
		const data: PersistedHeadData = {
			version: VERSION,
			modelKey: fold.modelKey,
			systemPrompt: [...fold.systemPrompt],
			wire: fold.wire,
			parameterHashes: fold.parameterHashes,
			memoryDigest: fold.memoryDigest,
		};
		this.sessionManager.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, data);
	}

	/** Count of forced head-fold events so far (mode changes, compaction, explicit reloads, extension rewrites). */
	get forcedHeadSeq(): number {
		return this.#forcedHeadSeq;
	}

	/**
	 * `model`'s prefix epoch: moves at every sanctioned move of that model's request prefix (its own
	 * folds and latches, and moves of every model's). Request transforms that pick a form for content
	 * already sent to it (image descriptions, blob references) keep their first choice until it moves,
	 * so a switch back to a still-warm model resends what its cache holds.
	 */
	sentFormEpochFor(model: Model): number {
		return this.#prefixEpoch + (this.#modelPrefixEpochs.get(cacheModelKey(model.provider, model.id)) ?? 0);
	}

	/** A forced event: every head may fold at its next use, and the prefix may move. */
	#forceHeadEvent(): void {
		this.#forcedHeadSeq++;
		this.#prefixEpoch++;
	}

	/**
	 * `/reload` on this session alone: reload its skills and commands, then {@link foldHead}. With
	 * `keepCache` the reload only proposes the new head (held while the cache is warm) and returns false.
	 */
	async reloadContext(keepCache = false): Promise<boolean> {
		if (!keepCache) return await this.foldHead(() => this.refreshSkillsAndCommands());
		await this.refreshSkillsAndCommands();
		return false;
	}

	/**
	 * `/reload tree`: {@link AgentSessionHandle.reloadContext} on every live descendant subagent,
	 * worker-homed ones included, one at a time (each rediscovery drops the shared discovery cache).
	 * Parked subagents are skipped; a revive builds its prompt from disk anyway.
	 */
	async reloadSubagents(keepCache = false): Promise<{ reloaded: number; changed: number; failed: string[] }> {
		const registry = this.#agentRegistry;
		const result = { reloaded: 0, changed: 0, failed: [] as string[] };
		if (!registry || !this.#agentId) return result;
		const refs = registry.list();
		const byId = new Map(refs.map(ref => [ref.id, ref]));
		// The registry does not enforce a tree (reclaimed ids, restored records), so stop on a repeated id.
		const descends = (ref: AgentRef): boolean => {
			const seen = new Set<string>([ref.id]);
			for (let parent = ref.parentId; parent && !seen.has(parent); parent = byId.get(parent)?.parentId) {
				if (parent === this.#agentId) return true;
				seen.add(parent);
			}
			return false;
		};
		for (const ref of refs) {
			const session = ref.session;
			if (!session || ref.runsElsewhere || !descends(ref)) continue;
			try {
				if (await session.reloadContext(keepCache)) result.changed++;
				result.reloaded++;
			} catch (error) {
				logger.warn("Subagent refresh failed", { id: ref.id, error: String(error) });
				result.failed.push(ref.id);
			}
		}
		return result;
	}

	/**
	 * `/reload`: applies what the head would render now (held settings, skills, tools, and disk edits
	 * no event reported: prompt files, context files, rules, skills) as a forced fold, after `reload`
	 * (the runtime's plugin/agent/command/MCP reload). False when the head the model gets is unchanged.
	 * `reload` owns skill rediscovery, which also drops the discovery read cache that hides disk edits;
	 * the default does only that.
	 */
	async foldHead(reload: () => Promise<void> = () => this.#tools.rediscoverSkills()): Promise<boolean> {
		const before = this.#tools.committedHead;
		// A reload may itself fold the head when a fold is free; the hash comparison below reports that.
		await reload();
		if (await this.#tools.liveHeadDiffers()) {
			await this.forceHeadFold();
			return true;
		}
		const after = this.#tools.committedHead;
		return before?.promptHash !== after?.promptHash || before?.toolsHash !== after?.toolsHash;
	}

	/**
	 * A forced head-fold event: every model's head may fold at its next use, and the current one
	 * re-renders now, even while the cache is warm. For {@link foldHead}, memory clear, mental-model reload,
	 * compaction, account failover and `security.enabled`; plan/vibe mode changes and mode-switch tool
	 * activations (`setActiveToolsByName`) bump the sequence directly and fold at the next reconcile.
	 */
	async forceHeadFold(): Promise<void> {
		this.#forceHeadEvent();
		await this.#tools.proposeHeadRefresh();
	}

	/** Prompt size (input + cacheRead + cacheWrite) of the most recent real provider response. */
	lastPromptTokens(): number {
		const messages = this.messages;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.role === "assistant")
				return message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
		}
		return 0;
	}

	/**
	 * What bridging a long tool call with compaction would produce for a
	 * `promptTokens` prompt, or undefined when no bridge-capable compaction
	 * method can run now (the cache warmer's buy-out pricing input).
	 */
	bridgeCompactionEstimate(promptTokens: number): CacheBridgeEstimate | undefined {
		return this.#maintenance.bridgeCompactionEstimate(promptTokens);
	}

	/**
	 * Compact the history behind the pending tool call in the background, for
	 * the cache warmer's buy-out. The result replaces the history at the tool's
	 * turn end; resolves once the compaction settles.
	 */
	startBridgeCompaction(): Promise<CacheBridgeOutcome> {
		// A warmer decision taken while the run streamed can arrive once it settled refused: no compaction starts then.
		if (this.#refusalInForce()) return Promise.resolve("failed-unaccepted");
		return this.#maintenance.startBridgeCompaction();
	}

	/** Persist a completed warm request as off-transcript usage so session totals include its cost. */
	#recordCacheWarmUsage(
		message: AssistantMessage,
		extensionOverride: boolean,
		refresh: CacheRefreshOutcome | undefined,
	): void {
		try {
			this.sessionManager.appendModelUsage(
				{
					purpose: extensionOverride ? "cache-warm:extension-override" : "cache-warm",
					api: message.api,
					provider: message.provider,
					model: message.model,
					usage: message.usage,
					stopReason: message.stopReason,
					errorMessage: message.errorMessage,
					duration: message.duration,
					ttft: message.ttft,
					...(refresh ? { cacheRefresh: refresh } : {}),
				},
				{ sessionId: this.sessionId, parentId: this.sessionManager.getLeafId() },
			);
		} catch (error) {
			logger.debug("Failed to persist cache-warm usage", { error: String(error) });
		}
	}

	/**
	 * True while a session identity or transcript transition is still applying or rolling back, or is
	 * requested and waiting for an earlier one to finish.
	 */
	get isSessionTransitioning(): boolean {
		return this.#sessionTransitionDepth > 0 || this.#queuedSessionTransitions > 0;
	}

	/**
	 * Wait until all active and requested session/transcript transitions have settled, including
	 * rollback and the transitions they started.
	 */
	async waitForSessionTransition(): Promise<void> {
		while (this.#sessionTransitionSettled || this.#queuedSessionTransitions > 0) {
			await (this.#sessionTransitionSettled ?? this.#sessionTransitionRoot.childTail);
		}
	}

	#beginSessionTransition(): Disposable {
		// Before anything awaits: a reload keeps the session id, so only the transition itself can supersede
		// a pending idle check or an in-flight recap that belong to the transcript being replaced.
		this.#idleMaintenance?.invalidate();
		if (this.#sessionTransitionDepth++ === 0) {
			const settled = Promise.withResolvers<void>();
			this.#sessionTransitionSettled = settled.promise;
			this.#resolveSessionTransition = settled.resolve;
		}
		return this.#sessionTransitionScope;
	}

	/**
	 * Starts a session transition (switch, new session, fork, branch, tree navigation, context reset).
	 * Each entry point calls this first with a call of itself, and runs its own body when this returns
	 * `undefined`. A transition snapshots the session and restores that snapshot when it rolls back,
	 * so one that overlapped another would either restore over the other's result or snapshot a
	 * session the other was still changing. So transitions run one after another at every level:
	 * one requested from outside queues behind every earlier one, and one that a running transition
	 * starts itself (from its hooks or callbacks, through any session) queues only behind the earlier
	 * ones that same transition started, never behind the transition itself, since that would wait for
	 * itself. A transition hands its queue on once those nested in it have settled too, awaited or not.
	 */
	#enterSessionTransition<T>(rerun: () => Promise<T>): Promise<T> | undefined {
		if (this.#projectMoveInput) return this.#projectMoveInput.promise.then(rerun);
		const store = sessionTransitionTurnScope.getStore();
		const body = store?.body;
		if (body && body.session === this && !body.entered) {
			// This call is the re-entry that runs the transition's body.
			body.entered = true;
			return undefined;
		}
		// The innermost transition of this session on the caller's path, if it is still running.
		let parent = store?.turns.get(this);
		while (parent?.released) parent = parent.parent;
		return this.#runSessionTransition(rerun, parent ?? this.#sessionTransitionRoot, store?.turns);
	}

	/**
	 * Runs a session transition once every transition requested before it under the same parent has
	 * finished, nested ones included. A transition still waiting when the session is disposed never
	 * runs: its caller gets an error instead of a change to a session that is gone.
	 */
	async #runSessionTransition<T>(
		rerun: () => Promise<T>,
		parent: SessionTransitionTurn,
		outerTurns: ReadonlyMap<object, SessionTransitionTurn> | undefined,
	): Promise<T> {
		const previous = parent.childTail;
		const done = Promise.withResolvers<void>();
		parent.childTail = done.promise;
		const fromOutside = parent === this.#sessionTransitionRoot;
		if (fromOutside) this.#queuedSessionTransitions++;
		const turn: SessionTransitionTurn = { parent, nested: new Set(), childTail: Promise.resolve(), released: false };
		const turns = new Map(outerTurns);
		turns.set(this, turn);
		const disposedWhenRequested = this.#isDisposed;
		const run = (async () => {
			try {
				await previous;
				if (this.#isDisposed && !disposedWhenRequested) {
					throw new Error("The session was disposed before this session transition could run.");
				}
				return await sessionTransitionTurnScope.run({ turns, body: { session: this, entered: false } }, rerun);
			} finally {
				void this.#releaseSessionTransitionTurn(turn, done, fromOutside);
			}
		})();
		if (!fromOutside) {
			// The parent waits for this transition's whole subtree, not only its body: `done` settles
			// once this transition and every one nested in it, at any depth, have settled.
			parent.nested.add(done.promise);
			void done.promise.then(() => parent.nested.delete(done.promise));
		}
		return run;
	}

	/** Hands a parent's queue on once a transition and every one nested in it have settled. */
	async #releaseSessionTransitionTurn(
		turn: SessionTransitionTurn,
		done: PromiseWithResolvers<void>,
		fromOutside: boolean,
	): Promise<void> {
		while (turn.nested.size > 0) await Promise.allSettled(turn.nested);
		turn.released = true;
		if (fromOutside) this.#queuedSessionTransitions--;
		done.resolve();
	}

	/** Register cleanup that runs when this AgentSession adopts a different session ID. */
	registerSessionChangeCallback(callback: () => void): () => void {
		this.#sessionChangeCallbacks.add(callback);
		return () => this.#sessionChangeCallbacks.delete(callback);
	}

	subscribeCommandMetadataChanged(listener: CommandMetadataChangedListener): () => void {
		this.#commandMetadataChangedListeners.push(listener);
		return () => {
			const index = this.#commandMetadataChangedListeners.indexOf(listener);
			if (index !== -1) {
				this.#commandMetadataChangedListeners.splice(index, 1);
			}
		};
	}

	#notifyCommandMetadataChanged(): void {
		const listeners = [...this.#commandMetadataChangedListeners];
		for (const listener of listeners) {
			try {
				void listener();
			} catch (err) {
				logger.error("Command metadata listener threw", { err });
			}
		}
	}

	/**
	 * Temporarily disconnect from agent events.
	 * User listeners are preserved and will receive events again after resubscribe().
	 * Used internally during operations that need to pause event processing.
	 */
	#disconnectFromAgent(): number {
		const generation = ++this.#agentDisconnectGeneration;
		if (this.#unsubscribeAgent) {
			this.#unsubscribeAgent();
			this.#unsubscribeAgent = undefined;
			this.#disconnectedMessageCount = this.agent.state.messages.length;
		}
		if (this.#unsubscribeQueueChange) {
			this.#unsubscribeQueueChange();
			this.#unsubscribeQueueChange = undefined;
		}
		return generation;
	}

	/**
	 * Reconnect to agent events after _disconnectFromAgent().
	 * Preserves all existing listeners.
	 */
	#reconnectToAgent(disconnectGeneration?: number): void {
		if (this.#isDisposed) return;
		if (disconnectGeneration !== undefined && disconnectGeneration !== this.#agentDisconnectGeneration) return;
		if (this.#unsubscribeAgent) return; // Already connected
		this.#disconnectedMessageCount = undefined;
		// The loop the disconnect cut off ended unseen: its records leave the run chain.
		this.#runChain = undefined;
		this.#modelRequest = undefined;
		this.#unsubscribeAgent = this.agent.subscribe(this.#handleAgentEvent);
		this.#unsubscribeQueueChange = this.agent.onQueueChange(() => this.#handleAgentQueueChange());
		this.#wakeQueueDrainWaiters();
		this.#scheduleRunCheck();
	}

	/**
	 * Disconnect from the agent, then abort the live run, as a new session, a session switch and a foreground compaction
	 * do before they reset: the abort's own drain must start nothing on the transcript they replace. The run's
	 * `agent_end` then goes unanswered, so what its request took from the hold goes back where it was here, before the
	 * reset keeps or drops it as it would had nothing taken it. Returns the disconnect generation for
	 * {@link #reconnectToAgent}.
	 */
	async #abortDisconnected(options?: { goalReason?: "internal"; preserveCompaction?: boolean }): Promise<number> {
		const disconnectGeneration = this.#disconnectFromAgent();
		await this.abort(options);
		this.#holdCarryAgain();
		return disconnectGeneration;
	}

	#activeProviderSessionId(sessionId?: string): string {
		return this.#freshProviderSessionId ?? this.#providerSessionId ?? sessionId ?? this.sessionManager.getSessionId();
	}

	/**
	 * Replace any automatically inherited prompt-cache key with the one on the current session
	 * header (written by full forks and branches); a caller-pinned key is kept. Called after
	 * every transition onto another session file.
	 */
	#adoptInheritedProviderPromptCacheKey(): void {
		this.#releaseInheritedProviderPromptCacheKey();
		const key = this.sessionManager.getHeader()?.providerPromptCacheKey;
		if (!key || this.agent.promptCacheKey !== undefined) return;
		this.agent.promptCacheKey = key;
		this.#inheritedProviderPromptCacheKey = key;
	}

	/**
	 * Stops sending the automatically inherited key on a session transition; a caller-pinned key is
	 * kept. The header is left alone: it is the incoming session's, not the one that inherited the key.
	 * Returns the key the live agent stopped sending, if any.
	 */
	#releaseInheritedProviderPromptCacheKey(): string | undefined {
		const key = this.#inheritedProviderPromptCacheKey;
		this.#inheritedProviderPromptCacheKey = undefined;
		this.#inheritedKeyShape = undefined;
		if (key === undefined || this.agent.promptCacheKey !== key) return undefined;
		this.agent.promptCacheKey = undefined;
		return key;
	}

	/**
	 * Drops the inherited key because this session's prefix diverged from the one it was inherited
	 * with (model, effort or prompt change). The header forgets it too, so a later resume does not
	 * route this session back to a prefix it no longer shares, and live advisors follow the primary.
	 */
	#clearInheritedProviderPromptCacheKey(): void {
		const key = this.#releaseInheritedProviderPromptCacheKey();
		if (key === undefined) return;
		this.#advisors?.refreshProviderIdentity();
		void this.sessionManager.dropProviderPromptCacheKey(key).catch(error => {
			logger.warn("Failed to drop the inherited prompt-cache key from the session header", {
				error: String(error),
			});
		});
	}

	/** What the inherited prompt-cache key depends on: the routed model and the configured thinking selection. */
	#requestShape(): string {
		const model = this.model;
		const route = model ? `${wireModelKey(model)}\u0000${model.api}\u0000${model.baseUrl ?? ""}` : "";
		return `${route}\u0000${this.configuredThinkingLevel() ?? ""}`;
	}

	/** Called before a model or thinking change lands: remembers the shape the inherited key still matches. */
	#notePromptShapeChanging(): void {
		if (this.#inheritedProviderPromptCacheKey === undefined) return;
		this.#inheritedKeyShape ??= this.#requestShape();
	}

	/**
	 * Commits the model and thinking changes picked since the last model call: closes the provider sessions
	 * the switches retired once this run ends, and drops the inherited prompt-cache key if this call goes out
	 * with another model or thinking selection than the prefix it was inherited with.
	 */
	#commitRequestShape(): void {
		this.#closeParkedProviderSessions();
		const shape = this.#inheritedKeyShape;
		if (shape === undefined) return;
		this.#inheritedKeyShape = undefined;
		if (shape !== this.#requestShape()) this.#clearInheritedProviderPromptCacheKey();
	}

	/**
	 * Set agent.sessionId from the session manager and install a dynamic
	 * metadata resolver so every Anthropic API request carries
	 * `metadata.user_id` shaped like real Claude Code's `getAPIMetadata` output:
	 * `{ device_id, account_uuid, session_id }`. `account_uuid` is included only
	 * when an Anthropic OAuth credential with a known account UUID is loaded;
	 * `device_id` is derived from both the persistent omp install id and that
	 * account UUID. Resolving live keeps the value in sync with auth-state changes
	 * (login/logout, token refresh that surfaces a new account UUID) without
	 * needing to re-call `#syncAgentSessionId()` on every such event.
	 */
	#syncAgentSessionId(sessionId?: string, notifyChange = true): void {
		const currentSessionId = this.sessionManager.getSessionId();
		if (this.#observedSessionId === undefined) {
			this.#observedSessionId = currentSessionId;
		} else if (this.#observedSessionId !== currentSessionId) {
			this.#observedSessionId = currentSessionId;
			if (notifyChange) this.#notifySessionChangeCallbacks();
		}
		const sid = this.#activeProviderSessionId(sessionId);
		// A fork continues the transcript under the new id; Persistent controls a rewritten
		// history no longer anchors are dropped on the next request.
		this.#persistentThinking?.rekey(this.agent.sessionId, sid);
		this.agent.sessionId = sid;
		this.agent.setMetadataResolver((provider: string) =>
			buildSessionMetadata(sid, provider, this.#modelRegistry.authStorage),
		);
		// A fresh or reset id becomes the pool scope's primary id, restricted
		// before restored pins are seeded so they cannot leave the pool.
		this.#accountPoolScope?.adopt(sid);
		// Restore the session's recorded provider accounts before the first
		// request routes: sticky rows are process-local under a remote auth
		// broker, and losing them re-ranks onto a different account, cold-missing
		// the account-scoped prompt cache. Skipped for fresh provider sessions —
		// those explicitly want new routing identity.
		if (!this.#freshProviderSessionId) {
			seedCredentialPins(this.#modelRegistry.authStorage, this.sessionManager, sid);
		}
		// Keep every live advisor's provider identity in lockstep with the primary's
		// across every session-boundary transition — including branch paths that
		// skip conversation restore — so advisors never emit the previous
		// conversation's session id/metadata (issue #6625). Guarded because this
		// runs once during construction before the advisor controller exists.
		if (this.#advisors) this.#advisors.refreshProviderIdentity();
	}

	#notifySessionChangeCallbacks(): void {
		for (const callback of Array.from(this.#sessionChangeCallbacks)) {
			try {
				callback();
			} catch (error) {
				logger.warn("Session change callback failed", { error });
			}
		}
	}

	/** Run one abortable auto-learn capture outside the primary agent loop. */
	async runAutolearnCapture(capture: (signal: AbortSignal) => Promise<void>): Promise<void> {
		if (this.#autolearnCaptureTask || this.#isDisposed) return;
		const controller = new AbortController();
		this.#autolearnCaptureAbortController = controller;
		const task = (async () => {
			try {
				await capture(controller.signal);
			} catch (error) {
				if (!controller.signal.aborted) throw error;
			} finally {
				if (this.#autolearnCaptureAbortController === controller) {
					this.#autolearnCaptureAbortController = undefined;
				}
			}
		})();
		this.#autolearnCaptureTask = task;
		try {
			await task;
		} finally {
			if (this.#autolearnCaptureTask === task) this.#autolearnCaptureTask = undefined;
		}
	}

	#abortAutolearnCapture(): void {
		this.#autolearnCaptureAbortController?.abort();
	}

	async #drainAutolearnCapture(): Promise<void> {
		const task = this.#autolearnCaptureTask;
		if (!task) return;
		try {
			await withTimeout(task, 3_000, "Timed out draining auto-learn capture during dispose");
		} catch (error) {
			logger.warn("Auto-learn capture did not settle during dispose", { error: String(error) });
		}
	}

	/** True once dispose() has begun; deferred background work (e.g. the deferred
	 *  MCP discovery task in sdk.ts) must not touch the session past this point. */
	get isDisposed(): boolean {
		return this.#isDisposed;
	}

	markMovedFromEmptySessionFile(sessionFile: string): void {
		this.#movedFromEmptySessionFile = path.resolve(sessionFile);
	}

	/**
	 * Ask extensions whether an operator-requested close may proceed, via the
	 * cancellable `session_before_shutdown` gate. Hosts call this only for a
	 * close they can still refuse; forced closes go straight to disposal.
	 * Resolves `true` to proceed: only an explicit cancel delivered before
	 * `signal` aborts keeps the session open; errors and timeouts proceed.
	 */
	async confirmClose(signal: AbortSignal): Promise<boolean> {
		if (!this.#extensionRunner?.hasHandlers("session_before_shutdown")) return true;
		const result = await this.#extensionRunner.emit({ type: "session_before_shutdown", signal });
		return result?.cancel !== true || signal.aborted;
	}

	/**
	 * Synchronously mark the session as disposing so new work is rejected
	 * immediately: eval starts throw, queued asides are dropped, the aside
	 * provider is detached, and settings listeners bound to the session stop
	 * (a config reload mid-teardown must not reconnect or re-steer anything).
	 * Idempotent; `dispose()` runs it first.
	 *
	 * Wrappers that await other teardown before delegating to `dispose()` MUST
	 * call this before their first await — otherwise work started in that async
	 * gap slips past the disposal guards.
	 */
	beginDispose(): void {
		this.#independentMoveWriter.assertWritable();
		this.#isDisposed = true;
		// A prompt still in its setup ends there, as an abort ends it; a prompt entered from here on is a new owner.
		this.#promptGeneration++;
		this.#wakeInFlightDrainWaiters();
		this.#wakeQueueDrainWaiters();
		for (const dispose of this.#disposers.splice(0)) dispose();
		if (this.#runActive) this.#closeRun();
		this.#modelDiscoveryAbortController.abort();
		this.#allowQueuedMessageDrainRetry();
		this.#usagePreflightReadyForNextModelCall = false;
		this.#detachUsageBeforeQueueDequeue?.();
		this.#detachUsageBeforeQueueDequeue = undefined;
		this.#detachUsageBeforeModelCall?.();
		this.#detachUsageBeforeModelCall = undefined;
		if (this.agent.prepareQueuedMessages === this.#prepareQueuedUserMessages) {
			this.agent.prepareQueuedMessages = undefined;
		}
		if (this.agent.batchCarry === this.#batchCarry) this.agent.batchCarry = undefined;
		if (this.agent.onInputSent === this.#inputSent) this.agent.onInputSent = undefined;
		this.#holdGateActive = false;
		this.#syncSessionGate();
		this.#memory.cancelLocalMemoryStartup();
		this.#titleGenerationAbortController.abort();
		this.#abortAutolearnCapture();
		this.#irc.flushPending();
		this.yieldQueue.clear();
		this.agent.setAsideMessageProvider(undefined);
		this.agent.hasIrcInterrupts = undefined;
		this.agent.hasBackgroundCompletions = undefined;
		this.agent.hasQueuedAsides = undefined;
		this.#advisors.stopRuntime();
		this.#eval.beginDispose();
	}

	/**
	 * Remove all listeners, flush pending writes, and disconnect from agent.
	 * Call this when completely done with the session.
	 *
	 * Idempotent: concurrent or repeated calls share one settled promise. The
	 * keypress `InteractiveMode.shutdown()` path and the postmortem
	 * `SIGTERM`/`SIGHUP`/`uncaughtException` callback can both target this
	 * method, so a second invocation must never re-emit `session_shutdown` or
	 * double-drain the owned `AsyncJobManager` (issue #4080).
	 */
	#disposeCall?: Promise<void>;
	dispose(options: AgentSessionDisposeOptions = {}): Promise<void> {
		if (this.#projectMoveInput) return this.#projectMoveInput.promise.then(() => this.dispose(options));
		if (!this.#disposeCall) this.#disposeCall = this.#doDispose(options);
		return this.#disposeCall;
	}

	async #disposeOwnedAsyncJobs(): Promise<void> {
		// Unregister before cancelling: a job completing during teardown must
		// dead-letter rather than enqueue a follow-up into a disposing session.
		this.#unregisterAsyncDeliverySink?.();
		this.#unregisterAsyncDeliverySink = undefined;
		const manager = this.#ownedAsyncJobManager;
		// The shutdown reason is reserved for the top-level session that OWNS the
		// manager — the genuine process/handled-shutdown path — so the task
		// executor parks (rather than tombstones) interrupted subagents. A
		// subagent session dispose (e.g. `release({ tombstone: true })` during an
		// explicit hard kill) leaves `#ownedAsyncJobManager` undefined and must
		// propagate a generic cancellation so its nested children stay terminal.
		this.#cancelOwnAsyncJobs(manager ? ASYNC_JOB_MANAGER_SHUTDOWN_REASON : undefined);
		if (!manager) return;

		try {
			const drained = await manager.dispose({ timeoutMs: 3_000 });
			const deliveryState = manager.getDeliveryState();
			if (drained === false && deliveryState) {
				logger.warn("Async job completion deliveries still pending during dispose", { ...deliveryState });
			}
		} finally {
			if (AsyncJobManager.instance() === manager) {
				AsyncJobManager.setInstance(undefined);
			}
		}
	}

	async #releaseOwnedBrowserTabs(ownerId: string | undefined): Promise<void> {
		if (!ownerId) return;
		try {
			const released = await withTimeout(
				releaseTabsForOwner(ownerId, { kill: true }),
				3_000,
				"Timed out releasing owned browser tabs during dispose",
			);
			if (released > 0) {
				logger.debug("Released owned browser tabs during dispose", { ownerId, released });
			}
		} catch (error) {
			logger.warn("Failed to release owned browser tabs during dispose", { error: String(error) });
		}
	}

	/**
	 * Hands `persist` tabs of the conversation being left back to the idle-close sweep
	 * (issue #21359): `/new`, `/delete`, `/resume` of another session and `/clear`. Forks
	 * and branches continue the conversation and keep them; a relay page stays the user's.
	 */
	#releasePersistedBrowserTabs(): void {
		const ownerId = this.#eval.getKernelOwnerId();
		if (!ownerId || demotePersistTabsForOwner(ownerId) === 0) return;
		const idleSec = cfgBrowserIdleCloseSec.get(this.settings);
		if (idleSec > 0) armIdleCloseForOwner(ownerId, idleSec * 1000);
	}

	/**
	 * Turn-settle checkpoint for owned headless browser tabs (issue #8246).
	 * Close tabs idle past `browser.idleCloseSec` as the memory backstop,
	 * then freeze the survivors so idle animated pages stop burning CPU/GPU
	 * while keeping their state for millisecond resume. Scoped to OMP-owned
	 * headless tabs of this session only — relay/CDP/spawned tabs, other
	 * sessions' tabs, and `persist` tabs are never touched. Best-effort:
	 * never throws, so teardown cannot break the event flow.
	 */
	async #settleOwnedBrowserTabs(): Promise<void> {
		const ownerId = this.#eval.getKernelOwnerId();
		if (!ownerId) return;
		try {
			const idleSec = cfgBrowserIdleCloseSec.get(this.settings);
			if (idleSec > 0) {
				const closed = await withTimeout(
					releaseIdleTabsForOwner(ownerId, { idleMs: idleSec * 1000 }),
					3_000,
					"Timed out closing idle browser tabs at turn settle",
				);
				if (closed > 0) {
					logger.debug("Closed idle owned browser tabs at turn settle", { ownerId, closed });
				}
			} else {
				// Idle close disabled at runtime: drop any deadline armed
				// under a previous positive value so it cannot fire stale.
				cancelIdleCloseForOwner(ownerId);
			}
			if (cfgBrowserFreezeOnTurnEnd.get(this.settings)) {
				const frozen = await withTimeout(
					freezeTabsForOwner(ownerId),
					3_000,
					"Timed out freezing owned browser tabs at turn settle",
				);
				if (frozen > 0) {
					logger.debug("Froze owned browser tabs at turn settle", { ownerId, frozen });
				}
			}
		} catch (error) {
			logger.warn("Failed to settle owned browser tabs at turn end", { error: String(error) });
		}
	}

	async #releaseOwnedComputerSessions(ownerId: string | undefined): Promise<void> {
		if (!ownerId) return;
		try {
			await withTimeout(
				releaseComputerSessionsForOwner(ownerId),
				3_000,
				"Timed out releasing native computer session during dispose",
			);
		} catch (error) {
			logger.warn("Failed to release native computer session during dispose", { error: String(error) });
		}
	}

	async #disconnectOwnedMcp(): Promise<void> {
		if (!this.#disconnectOwnedMcpManager) return;
		try {
			await withTimeout(
				this.#disconnectOwnedMcpManager(),
				3_000,
				"Timed out disconnecting owned MCP manager during dispose",
			);
		} catch (error) {
			logger.warn("Failed to disconnect owned MCP manager during dispose", { error });
		}
	}

	async #disposeMnemopi(
		state: MnemopiSessionState | undefined,
		consolidateTimeoutMs: number | undefined,
	): Promise<void> {
		try {
			await state?.dispose({ timeoutMs: consolidateTimeoutMs });
		} finally {
			// Consolidation may embed final memories, so drop the embedding-server connection only afterward.
			await shutdownMnemopiEmbedClient();
		}
	}

	/**
	 * Retains the turns Hindsight's auto-retain left behind (it waits for `retainEveryNTurns`
	 * new turns). Bounded like Mnemopi's consolidation, by default the interactive shutdown
	 * budget, so an unreachable server cannot hold the exit; a retain past the deadline is
	 * cancelled rather than sent late.
	 */
	async #retainHindsightRemainder(
		state: HindsightSessionState | undefined,
		timeoutMs = SHUTDOWN_CONSOLIDATE_BUDGET_MS,
	): Promise<void> {
		if (!state) return;
		const cancel = new AbortController();
		try {
			await withTimeout(
				state.retainRemainingTurns(cancel.signal),
				timeoutMs,
				"Timed out retaining the last Hindsight turns during dispose",
			);
		} catch (error) {
			cancel.abort();
			logger.warn("Session dispose: Hindsight final retain did not finish", { error: String(error) });
		}
	}

	async #doDispose(options: AgentSessionDisposeOptions = {}): Promise<void> {
		this.beginDispose();
		// Stop cache warming before the drain windows below: an armed tick firing
		// mid-dispose would issue a paid warm request and persist usage into the
		// closing session writer.
		if (this.#cacheWarmer) {
			this.#cacheWarmer.onWarmed = undefined;
			this.#cacheWarmer.onRefreshStart = undefined;
			this.#cacheWarmer.onRefreshEnd = undefined;
			this.#cacheWarmer.cancel();
		}
		this.#recordSessionExit(options.reason ?? "dispose");
		this.#cancelExitRecorder?.();
		this.#cancelExitRecorder = undefined;
		this.#cancelFatalRecoveryHint?.();
		this.#cancelFatalRecoveryHint = undefined;
		// The last todo change may still be on its way to the backend: `omp -p` exits right after its final tool call.
		// From here on a backend gets no further list: its extension releases state on `session_shutdown`. Not asked
		// of the setting: a list can still be queued for a backend the user has since switched away from. As with
		// the shutdown event below, a failure here must not keep the session from being torn down.
		try {
			await this.#extensionRunner?.closeTodoBackend();
		} catch (error) {
			logger.warn("Failed to close the todo backend", { error });
		}
		try {
			await emitSessionShutdownEvent(this.#extensionRunner);
		} catch (error) {
			logger.warn("Failed to emit session_shutdown event", { error });
		}

		// Stop fallback extension timers before aborting deferred work they could enqueue.
		this.#fallbackExtensionTimers?.clearAll();
		this.#recovery.abortRetry();
		this.abortCompaction();
		// A process ending under a turn still in flight cuts it off instead of
		// stopping it: label it as interrupted so `omp --restore` goes on with it.
		const abortReason = cutsTurnOff(options.reason) ? INTERRUPTED_TURN_ERROR : undefined;
		const postPromptDrain = this.#cancelPostPromptTasks(abortReason);
		// Dispose is a reset: a prompt still in its setup (a fallback restore, recall, judges) stops there too.
		this.#promptSetupAbortController?.abort(abortReason);
		this.agent.abort(abortReason);
		try {
			await withTimeout(
				postPromptDrain,
				POST_PROMPT_DRAIN_TIMEOUT_MS,
				"Timed out draining post-prompt tasks during dispose",
			);
		} catch (error) {
			logger.warn("Post-prompt tasks still draining at dispose deadline", { error: String(error) });
		}
		await this.#drainAutolearnCapture();
		await this.#memory.transition;

		const hindsightState = this.getHindsightSessionState();
		const mnemopiState = setMnemopiSessionState(this, undefined);
		// Bound the wait for a just-fired sharpshooter extraction before dropping
		// its subscriptions, so print-mode exits don't cut queued-delta writes.
		const sharpshooterFlushed = flushSharpshooterExtraction(this, options.mnemopiConsolidateTimeoutMs);
		try {
			releaseSharpshooterSession(this);
		} catch (error) {
			logger.warn("Session dispose: Sharpshooter release failed", { error: String(error) });
		}
		const advisorRecorderClosed = this.#advisors.recorderClosed();
		await this.#leftoverProcesses.reap();
		releaseShellSessions(this.sessionManager.getSessionId());
		const results = await Promise.allSettled([
			this.#disposeOwnedAsyncJobs(),
			this.#eval.disposeKernels(),
			this.#releaseOwnedBrowserTabs(this.#eval.getKernelOwnerId()),
			this.#releaseOwnedComputerSessions(this.#eval.getKernelOwnerId()),
			this.#disconnectOwnedMcp(),
			advisorRecorderClosed,
			hindsightState?.flushRetainQueue() ?? Promise.resolve(),
			this.#disposeMnemopi(mnemopiState, options.mnemopiConsolidateTimeoutMs),
			sharpshooterFlushed,
		]);
		for (const result of results) {
			if (result.status === "rejected") {
				logger.warn("Session dispose subsystem failed during parallel teardown", {
					error: String(result.reason),
				});
			}
		}

		this.#releasePowerAssertion();
		await cleanupEmptyMoveSession(this.sessionManager, this.#movedFromEmptySessionFile);
		this.#movedFromEmptySessionFile = undefined;
		this.#closeAllProviderSessions("dispose");
		this.#maintenance.cancelSpeculation();
		// Detach before the drain so a late agent_end starts no auto-retain and the tool-retain
		// queue takes no more items. The final retain below still runs on this disposed state:
		// the transcript retain path must not require the session to own the state or the queue
		// to be open (hindsight-auto-retain.test.ts pins this).
		this.setHindsightSessionState(undefined);
		hindsightState?.dispose();

		// A dispose triggered mid-turn (Ctrl-C / timeout / hard-killed subagent)
		// only *signals* the agent loop via the earlier abort(); the loop and the
		// session's fire-and-forget event handlers still unwind asynchronously.
		// Detach the response/SSE interceptors so a late frame cannot re-record
		// into rawSseDebugBuffer, then wait (bounded) for both the core run AND
		// the in-flight event/persistence handlers to settle — the latter can
		// still append the finished message/entries after agent.waitForIdle()
		// alone. Without this the release races the unwind and a disposed session
		// is repopulated with exactly the state we are trying to drop.
		this.agent.setProviderResponseInterceptor(undefined);
		this.agent.setRawSseEventInterceptor(undefined);
		let drained = false;
		try {
			await withTimeout(
				(async () => {
					await this.agent.waitForIdle();
					await this.#drainInFlightEventHandlers();
				})(),
				options.drainTimeoutMs ?? POST_PROMPT_DRAIN_TIMEOUT_MS,
				"Timed out waiting for the active agent run to settle during dispose",
			);
			drained = true;
		} catch (error) {
			logger.warn("Active agent run still settling at dispose deadline", { error: String(error) });
		}
		// The agent turn can finish before the native shell's delayed KILL wave.
		// Keep that wave alive through this session's process teardown, including
		// commands that started under a session id this one has since replaced.
		await Promise.all([drainAbortedShells(this.sessionManager.getSessionId()), this.#bash.drainCancelled()]);
		// After the drain, so a turn the dispose cut off is retained with its last message.
		await this.#retainHindsightRemainder(hindsightState, options.mnemopiConsolidateTimeoutMs);
		// Forwarding stays connected through the drain above so a tool that
		// settles inside it still reaches subscribers (issue #18450); detach now
		// so events past the deadline are neither forwarded nor persisted.
		this.#disconnectFromAgent();
		// beginDispose() drained the rest; this catches registrations made during teardown.
		for (const dispose of this.#disposers.splice(0)) dispose();
		this.#eventListeners = [];
		this.#runStateListeners.clear();
		this.#wakeStateListeners.clear();
		this.#beforeSessionSwitchListeners.clear();
		this.#sessionChangeCallbacks.clear();
		this.#secrets.dispose();

		// Event handlers can reopen the append writer while they persist their
		// terminal message; that pipeline has drained (or hit the deadline).
		// Raise the write barrier BEFORE the final close: a handler that
		// outlived the deadline could otherwise enqueue disk work behind the
		// closing tail while we await it, and that work would run against the
		// file after a revival reopens it. The seal also bumps the disk epoch,
		// superseding queued tail work and fencing already-running atomic
		// rewrites at their commit guard; hot-path appends drained above are
		// already durable, and close() (scheduled post-seal) still flushes and
		// closes the writer.
		this.sessionManager.seal();
		await this.sessionManager.close();

		// Release retained conversation memory. dispose() is terminal, and every
		// revival path reopens the transcript from disk (AgentLifecycleManager
		// reviver / persisted-revive / `history://`), so the in-memory copy is
		// dead weight from here on. Dropping it lets a parked subagent's session
		// graph shed its heavy payloads even while the lifecycle adoption record's
		// reviver closure still references the session object. Fixes #8003.
		this.#releaseRetainedSessionMemory();
		// A run past the deadline may still resolve keys, so the account pools
		// are lifted only once the run has settled: here when it drained,
		// otherwise in the deferred pass below. Each lease lifts only the
		// restriction it installed, never one a revival has installed on the
		// same provider session id since.
		if (drained) this.#accountPoolScope?.release();

		// The deadline does not cancel the drain: a handler parked in a slow
		// extension hook resumes afterwards and would repopulate exactly the
		// state released above. Its disk writes are already dead — the release
		// SEALED the session manager (a revival may reopen the same JSONL
		// through a new manager the moment dispose returns, and this manager
		// must never race that writer) — so re-run only the in-memory reset,
		// and lift the account pools, once the pipeline genuinely settles. The
		// extension runner bounds hook runtime, so this deferred pass is not
		// unbounded.
		if (!drained) {
			void (async () => {
				await this.agent.waitForIdle();
				await this.#drainInFlightEventHandlers();
				this.#releaseRetainedSessionMemory();
				this.#accountPoolScope?.release();
			})().catch(error => logger.warn("Deferred dispose finalization failed", { error }));
		}
	}

	/** Drop the in-memory conversation state and edit snapshots after the terminal dispose flush. */
	#releaseRetainedSessionMemory(): void {
		this.#releaseQueuedTtsrReservations();
		this.agent.reset();
		this.#prunedTerminalFailure = undefined;
		this.rawSseDebugBuffer.clear();
		this.requests.dispose();
		this.sessionManager.releaseRetainedEntries();
		// Native snapshots (up to 64 MiB per store) behind a small JS wrapper that
		// never pressures a collection into freeing them; nothing reads them after dispose.
		// Closed, and created closed when no call made one yet, so a call still in
		// flight records nothing.
		(this.editStore ??= new EditStore()).close();
		for (const release of this.#retainedMemoryReleases) release();
		this.#parkedHeldRecords.clear();
	}

	/** Releases deferred TTSR deliveries discarded by a session reset. */
	#releaseQueuedTtsrReservations(): void {
		this.#releaseTtsrReservations([...this.agent.peekSteeringQueue(), ...this.agent.peekFollowUpQueue()]);
	}

	#releaseTtsrReservations(messages: AgentMessage[]): void {
		for (const message of messages) {
			if (message.role === "custom" && message.customType === "ttsr-injection") {
				this.#ttsr.releaseDeferredReservationFromDetails(message.details);
			}
		}
	}

	#closeAllProviderSessions(reason: string): void {
		this.#closeRetiredProviderSessions();
		for (const [providerKey, state] of this.#providerSessionState) {
			try {
				state.close();
			} catch (error) {
				logger.warn("Failed to close provider session state", {
					providerKey,
					reason,
					error: String(error),
				});
			}
		}

		this.#providerSessionState.clear();
	}

	freshSession(): FreshSessionResult | undefined {
		if (this.isStreaming) return undefined;
		const previousSessionId = this.sessionId;
		const closedProviderSessions = this.#providerSessionState.size;
		this.#closeAllProviderSessions("fresh session");
		this.#maintenance.cancelSpeculation();
		this.#freshProviderSessionId = Bun.randomUUIDv7();
		this.#syncAgentSessionId();
		this.#memory.rekeyForCurrentSessionId();
		this.#restartHeads();
		return {
			previousSessionId,
			sessionId: this.sessionId,
			closedProviderSessions,
		};
	}

	/**
	 * Reset the current conversation in place: drop every message, queued turn,
	 * and pending tool call from the model's context while keeping the session
	 * itself — its id, title, cwd, model, settings, and on-disk transcript all
	 * survive. The next turn is sent with only the base system prompt plus the
	 * project rules/AGENTS.md.
	 *
	 * This is the in-place sibling of {@link newSession}: it reuses the same
	 * conversation-boundary teardown (drop the conversation, rotate provider-side
	 * session state so providers that keep history server-side resume nothing,
	 * re-prime the advisors, and undo any memory promotion) but skips minting a
	 * new session id and opening a fresh transcript file. Unlike
	 * {@link freshSession} (which only rotates provider stream state) it also
	 * clears the conversation.
	 *
	 * Returns `undefined` without mutating anything while a response is
	 * streaming or a foreground bash/python execution is in flight.
	 */
	async resetSessionContext(): Promise<ResetSessionContextResult | undefined> {
		const queued = this.#enterSessionTransition(() => this.resetSessionContext());
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		// Refuse while a response streams OR a foreground user bash/python
		// execution is in flight: those complete via recordBashResult()/
		// recordPythonResult(), which append directly to agent.state when not
		// streaming, so a command finishing after the reset would land its output
		// after the boundary and re-enter the supposedly empty context. The
		// sibling boundary op (branchFromBtw) guards on the same predicates.
		if (this.isStreaming || this.isBashRunning || this.isEvalRunning) return undefined;
		const droppedCount = this.agent.state.messages.length;

		// Tear down the same per-turn runtime state that newSession() resets across
		// a conversation boundary, so work scheduled from the pre-reset turn cannot
		// re-enter the cleared context:
		//   - bump #promptGeneration + drain post-prompt tasks so an already-queued
		//     post-prompt continuation (recovery can be scheduled after agent_end
		//     while isStreaming is false) sees a stale generation and skips
		//     (mirrors abort()).
		//   - cancel this agent's async bash/task jobs so their completions can't
		//     re-deliver stale tool output into the cleared conversation
		//     (mirrors newSession()).
		this.#promptGeneration++;
		await this.#cancelPostPromptTasks();
		this.#cancelOwnAsyncJobs();
		this.#maintenance.cancelSpeculation();

		// Drop the conversation: messages, queued steers/follow-ups, pending tool
		// calls, and error state. agent.reset() keeps the model and system prompt.
		this.#releaseQueuedTtsrReservations();
		this.agent.reset();
		this.#prunedTerminalFailure = undefined;
		// The cleared context is a new transcript: an aside or held message captured for the old one drops
		// its record instead of landing here (mirrors newSession()).
		this.#sessionGeneration++;
		this.#irc.drainIdleWakes();
		this.#dropPendingNextTurnMessages();
		this.#pendingExcludedRows = [];
		this.#experimentalContextNotesReminder = undefined;
		this.#scheduledHiddenNextTurnGeneration = undefined;
		// Reset the session_stop continuation chain: the queued continuation
		// message is gone with the conversation, but the counters would otherwise
		// carry over, so the next post-reset turn is reported to hooks as part of
		// the old chain and can hit SESSION_STOP_CONTINUATION_CAP early (mirrors
		// abort()/newSession()).
		this.#resetSessionStopContinuationState();

		// Drop checkpoint/rewind runtime state and deferred tool directives
		// alongside the messages that carried them: the checkpoint tool result is
		// gone from agent.state, so an intact #checkpointState would otherwise
		// force a rewind onto the pre-reset transcript on the next turn (mirrors
		// newSession()).
		this.#clearCheckpointRuntimeState();
		// The session id survives an in-place reset, so extension skill hides do too.
		this.#clearSessionScopedToolState({ sameSession: true });

		// Rotate provider-side session state so a provider that keeps conversation
		// history server-side starts a brand-new exchange rather than resuming the
		// context we just dropped (mirrors freshSession()).
		this.#closeAllProviderSessions("reset context");
		this.#freshProviderSessionId = Bun.randomUUIDv7();
		this.#syncAgentSessionId();
		this.#memory.rekeyForCurrentSessionId();
		this.#restartHeads();

		// Re-arm the approved-plan reference: the reset dropped the plan-approved
		// prompt/reference from agent.state, so mark it unsent (preserving the
		// path — the plan file on disk is still the active plan) to let
		// #buildPlanReferenceMessage re-read and re-inject it on the next turn.
		// Mirrors the sent-flag reset newSession() and compaction perform after a
		// history rewrite (issue #1246).
		this.#planReferenceSent = false;

		// Re-prime the advisors across the conversation boundary and undo any
		// memory promotion so the next turn rebuilds from the base system prompt.
		this.#advisors.resetSessionState();
		await this.#memory.resetContextForNewTranscript();

		// Record a durable boundary on the persisted branch. The collapsed live
		// transcript and the model-context rebuild start emission after the latest
		// boundary, so a rebuild across a `/clear` (theme change, focus attach,
		// on-disk record and the plain `transcript:true` export path keep the full
		// pre-reset history.
		this.sessionManager.appendResetBoundary();

		resetCapabilities();
		this.#transcriptEpoch++;
		await this.proposeHeadRefresh();
		await this.#extensionRunner?.emit({ type: "session_clear" });

		this.#releasePersistedBrowserTabs();
		return { droppedCount };
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model | undefined {
		return this.agent.state.model;
	}

	/**
	 * On the first successful response from a lazy-load local model, re-probe its
	 * runtime context window and fold the result into the live session model.
	 *
	 * Discovery snapshots a not-yet-loaded LM Studio model with its architectural
	 * `max_context_length`; the runtime `loaded_context_length` only exists once
	 * the model JIT-loads on the first inference (llama.cpp has the same cold-start
	 * gap for `meta.n_ctx`). A 2xx here means the load completed, so the probe now
	 * returns the window the backend actually serves. Compaction and the context
	 * bar read `agent.state.model` every turn, so `agent.setModel` propagates it
	 * immediately without a provider-session reset (#9001).
	 *
	 * Returns `void` synchronously when nothing is due — the common case — so the
	 * no-callback `#onResponse` fast path stays allocation-free.
	 */
	#maybeRefreshLazyLocalContext(response: ProviderResponseMetadata, model: Model | undefined): void | Promise<void> {
		if (!model || response.status < 200 || response.status >= 300) return;
		const key = `${model.provider}/${model.id}`;
		if (this.#lazyContextRefreshed.has(key)) return;
		if (!this.#modelRegistry.hasLazyRuntimeMetadata(model.provider)) return;
		this.#lazyContextRefreshed.add(key);
		return this.#refreshLazyLocalContext(model);
	}

	async #refreshLazyLocalContext(model: Model): Promise<void> {
		try {
			const refreshed = this.#modelRegistry.fitContextWindow(
				await this.#modelRegistry.refreshSelectedModelMetadata(model),
				this.settings,
			);
			const current = this.model;
			// Skip if the user switched models mid-stream, or the runtime window
			// matches what the session already holds.
			if (!current || !modelsAreEqual(current, refreshed) || refreshed.contextWindow === current.contextWindow) {
				return;
			}
			this.agent.setModel(refreshed);
		} catch (error) {
			logger.debug("Lazy local model context refresh failed", {
				provider: model.provider,
				model: model.id,
				error,
			});
		}
	}

	/**
	 * Model this session's produced work is attributed to. Holds the last model
	 * that actually served while a fallback is armed but unproven, so observers
	 * never credit a run to a candidate that produced nothing.
	 */
	get servingModel(): ServingModel | undefined {
		return this.#recovery.servingModel;
	}

	/** Install the interactive decision surface for reserve-triggered model changes; it waits for the user mid-turn. */
	setUsageFallbackConfirmer(confirmer: UsageFallbackConfirmer | undefined): void {
		this.#usageFallbackConfirmer = confirmer
			? (confirmation, signal) => this.waitForUser(() => confirmer(confirmation, signal))
			: undefined;
	}

	#captureQueuedMessageCohort(batch?: {
		messages: readonly AgentMessage[];
		queue: QueuedMessageQueue;
	}): QueuedMessageCohort {
		return {
			releaseEpoch: this.agent.queuedMessageReleaseEpoch,
			holdEpoch: this.#queuedMessageHoldEpoch,
			steering: batch
				? batch.queue === "steering"
					? batch.messages
					: undefined
				: this.agent.peekSteeringQueue().slice(),
			followUp: batch
				? batch.queue === "followUp"
					? batch.messages
					: undefined
				: this.agent.peekFollowUpQueue().slice(),
		};
	}

	get #queuedMessageDrainBlocked(): boolean {
		const hold = this.#queuedMessageDrainHold;
		if (
			!hold ||
			hold.releaseEpoch !== this.agent.queuedMessageReleaseEpoch ||
			hold.holdEpoch !== this.#queuedMessageHoldEpoch
		) {
			return false;
		}
		const steering = this.agent.peekSteeringQueue();
		const followUp = this.agent.peekFollowUpQueue();
		return (
			hold.steering?.some(message => steering.includes(message) || this.#heldQueuedMessages.has(message)) === true ||
			hold.followUp?.some(message => followUp.includes(message) || this.#heldQueuedMessages.has(message)) === true
		);
	}

	/** New input lifts a denial's or a failure's block on the queued drain; it releases no withheld input. */
	#allowQueuedMessageDrainRetry(): void {
		this.#queuedMessageDrainHold = undefined;
		this.#queuedMessageHoldEpoch++;
	}

	/**
	 * Release what refusals up to `generation` held in the agent's queues for the request about to carry the explicit
	 * item stamped at `generation`: the agent's next dequeue other than a live take takes it after that request's batch,
	 * the transcript records it only if the request is accepted, and it is held again otherwise
	 * ({@link Agent.releaseWithheldQueuedMessages}). What a later refusal holds stays held. Queued input can stay held
	 * after the hold ended (out of the queues when the request that ended it was released, or not carried by it), so
	 * this releases whether or not a refusal is still in force.
	 */
	#releaseHeld(generation: number): void {
		for (const [message, heldUnder] of this.#withheldRecords) {
			if (heldUnder > generation) continue;
			this.#withheldRecords.delete(message);
			this.#releasedRecords.set(message, heldUnder);
		}
		// Queued input without authority that no run start's check withheld yet is held by the refusal in force.
		if (this.#refusalInForce()) this.#withholdUnauthorizedQueuedInput();
		for (const [message, heldUnder] of this.agent.releaseSessionQueuedMessages(generation)) {
			this.#authorizedInput.add(message);
			this.#pendingCarry.set(message, heldUnder);
		}
	}

	/**
	 * At its run's end, the direct prompt input no accepted request carried is withheld from provider history when a
	 * refusal ended that run: the refusal touched input already recorded. Any other ending leaves it recorded.
	 */
	#withholdRefusedPromptInput(runMessages: readonly AgentMessage[]): void {
		const unaccepted = this.#unacceptedPromptInput;
		this.#unacceptedPromptInput = new Set();
		if (unaccepted.size === 0) return;
		const last = runMessages.findLast(message => message.role === "assistant");
		if (last?.role !== "assistant" || !this.#recovery.isTerminalRefusal(last)) return;
		for (const message of unaccepted) this.#withholdRecord(message);
	}

	/** The identity a held record keeps across rebuilds of the transcript: its session entry once recorded. */
	#heldRecordKey(message: AgentMessage): HeldRecordKey {
		return sessionEntryIdOf(message) ?? message;
	}

	#withholdRecord(message: AgentMessage): void {
		this.#withheldRecords.set(this.#heldRecordKey(message), this.#hold.generation);
	}

	/** A held record just recorded as session entry `entryId` keeps its state under that id. */
	#rekeyHeldRecord(message: AgentMessage, entryId: string): void {
		for (const records of [this.#withheldRecords, this.#releasedRecords]) {
			const heldUnder = records.get(message);
			if (heldUnder === undefined) continue;
			records.delete(message);
			records.set(entryId, heldUnder);
		}
		if (this.#releasedInRequest.delete(message)) this.#releasedInRequest.add(entryId);
	}

	/**
	 * A committed new session or switch left session `left`: its withheld and released records have no place in the new
	 * transcript, so they leave what the next explicit request must carry, parked with that session, and the records
	 * parked with the session now current come back, withheld, to be carried there. A switch returns only to a session
	 * file, so a set whose file is gone (an in-memory or never-written session, a deleted one) can never be carried and
	 * goes; a new session that takes a deleted session's id thus starts without its records.
	 */
	#exchangeHeldRecords(left: { sessionId: string; sessionFile: string | undefined }): void {
		const outgoing = new Map([...this.#withheldRecords, ...this.#releasedRecords]);
		this.#withheldRecords.clear();
		this.#releasedRecords.clear();
		this.#releasedInRequest.clear();
		if (outgoing.size > 0 && left.sessionFile) {
			this.#parkedHeldRecords.set(left.sessionId, { sessionFile: left.sessionFile, records: outgoing });
		}
		const storage = this.sessionManager.getStorage();
		for (const [sessionId, parked] of this.#parkedHeldRecords) {
			if (!storage.existsSync(parked.sessionFile)) this.#parkedHeldRecords.delete(sessionId);
		}
		const currentSessionId = this.sessionManager.getSessionId();
		const returning = this.#parkedHeldRecords.get(currentSessionId);
		if (!returning) return;
		this.#parkedHeldRecords.delete(currentSessionId);
		for (const [key, heldUnder] of returning.records) this.#withheldRecords.set(key, heldUnder);
	}

	/** Whether session entry `entryId` is a withheld or released record, which compaction must keep unsummarized. */
	#isHeldEntry(entryId: string): boolean {
		return this.#withheldRecords.has(entryId) || this.#releasedRecords.has(entryId);
	}

	/**
	 * Before each primary model call: withheld records leave the run's context, and records an explicit carrier released
	 * return to it at their transcript position, so the request after the carrier contains them; the context is built
	 * once per run, so a record a mid-run carrier released was dropped at an earlier call.
	 */
	#syncHeldRecords(messages: AgentMessage[]): void {
		if (this.#withheldRecords.size > 0) {
			for (let index = messages.length - 1; index >= 0; index--) {
				if (this.#withheldRecords.has(this.#heldRecordKey(messages[index]))) messages.splice(index, 1);
			}
		}
		this.#releasedInRequest.clear();
		if (this.#releasedRecords.size === 0) return;
		const positions = new Map<HeldRecordKey, number>();
		for (let index = 0; index < messages.length; index++) positions.set(this.#heldRecordKey(messages[index]), index);
		let insertAt = 0;
		let inserted = 0;
		for (const message of this.agent.state.messages) {
			const key = this.#heldRecordKey(message);
			const position = positions.get(key);
			if (position !== undefined) {
				insertAt = position + inserted + 1;
				if (this.#releasedRecords.has(key)) this.#releasedInRequest.add(key);
				continue;
			}
			if (!this.#releasedRecords.has(key)) continue;
			messages.splice(insertAt++, 0, message);
			inserted++;
			this.#releasedInRequest.add(key);
		}
	}

	/** `messages` without the withheld records ({@link #withheldRecords}), for a side request. */
	#withoutWithheldRecords(messages: AgentMessage[]): AgentMessage[] {
		if (this.#withheldRecords.size === 0 && this.#releasedRecords.size === 0) return messages;
		return messages.filter(message => {
			const key = this.#heldRecordKey(message);
			return !this.#withheldRecords.has(key) && !this.#releasedRecords.has(key);
		});
	}

	/**
	 * Take the held next-turn messages, background deliveries and IRC records refusals up to `generation` hold, as held
	 * additions to the request about to carry the explicit item stamped at `generation`: its batch's or its prompt's own
	 * messages, after that item. Input can stay held after the hold ended (held while the request that ended it waited
	 * for its provider), so this takes whether or not a refusal is still in force. The transcript records them only if
	 * the request is accepted; otherwise {@link #holdCarryAgain} puts each back where it was held, as it was, except a
	 * next-turn message whose pending list a reset dropped since ({@link #dropPendingNextTurnMessages}): it goes with them.
	 */
	#takeHeldAdditions(generation: number): AgentMessage[] {
		const additions: AgentMessage[] = [];
		const before = this.#pendingNextTurnMessages;
		const resets = this.#nextTurnResets;
		for (const [message, heldUnder] of this.#heldNextTurnMarks()) {
			if (heldUnder > generation) continue;
			this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(pending => pending !== message);
			this.#heldNextTurnMessages.delete(message);
			this.#addHeld(message, {
				restore: () => {
					if (this.#nextTurnResets !== resets) return;
					this.#pendingNextTurnMessages = restoreHeldAt(this.#pendingNextTurnMessages, before, message);
					this.#heldNextTurnMessages.set(message, heldUnder);
				},
			});
			additions.push(message);
		}
		for (const notice of this.yieldQueue.takeHeld(generation)) {
			this.#addHeld(notice.message, notice);
			additions.push(notice.message);
		}
		for (const held of this.#irc.takeHeld(generation)) {
			this.#addHeld(held.record, held);
			additions.push(held.record);
		}
		return additions;
	}

	#addHeld(message: AgentMessage, held: { commit?: () => void; restore: () => void }): void {
		Object.defineProperty(message, HELD_ADDITION, { configurable: true, value: true });
		this.#pendingAdditions.set(message, held);
	}

	/**
	 * Record the entry of automatic input queued on a path that does not stamp it ({@link RefusalHold.enqueue}): held at
	 * once while the hold stands, otherwise by the first refusal after it. Read after the enqueuing code finished, so its
	 * entry decided authority and stamps first.
	 */
	#scheduleQueuedInputNotice(): void {
		if (this.#queuedInputNoticeScheduled) return;
		this.#queuedInputNoticeScheduled = true;
		queueMicrotask(() => {
			this.#queuedInputNoticeScheduled = false;
			const automatic: AgentMessage[] = [];
			for (const message of [...this.agent.peekSteeringQueue(), ...this.agent.peekFollowUpQueue()]) {
				if (this.#noticedQueuedInput.has(message)) continue;
				this.#noticedQueuedInput.add(message);
				if (
					this.#authorizedInput.has(message) ||
					this.#hold.isStamped(message) ||
					this.#pendingCarry.has(message)
				) {
					continue;
				}
				automatic.push(message);
			}
			this.#hold.enqueue(automatic, undefined, this.#hold.generation);
		});
	}

	/** Held input taken for a request that did not carry it goes back to its hold, as it was. */
	#holdCarryAgain(): void {
		for (const [message, heldUnder] of this.#pendingCarry)
			this.agent.withholdSessionQueuedMessages([message], heldUnder);
		this.#pendingCarry.clear();
		for (const [message, held] of this.#pendingAdditions) {
			Reflect.deleteProperty(message, HELD_ADDITION);
			held.restore();
		}
		this.#pendingAdditions.clear();
		for (const [key, heldUnder] of this.#releasedRecords) this.#withheldRecords.set(key, heldUnder);
		this.#releasedRecords.clear();
		this.#releasedInRequest.clear();
		this.#deferredOwner = undefined;
	}

	/**
	 * Held input released for an explicit item that left every queue before a request carried it (withdrawn, or dropped
	 * with a cancelled batch claim) is gone: no carry waits for it, so it keeps no hold standing.
	 */
	#forgetWithdrawnCarry(): void {
		if (this.#pendingCarry.size === 0) return;
		const queued = new Set([
			...this.agent.peekSteeringQueue(),
			...this.agent.peekFollowUpQueue(),
			...this.agent.peekUndeliveredQueuedMessages(),
		]);
		for (const message of this.#pendingCarry.keys()) if (!queued.has(message)) this.#pendingCarry.delete(message);
	}

	/** Hold `messages` again under hold generation `generation`, where they still wait: queued, or pending next turn. */
	#holdInputAgain(messages: readonly AgentMessage[], generation: number): void {
		this.agent.withholdSessionQueuedMessages(messages, generation);
		const pending = new Set<AgentMessage>(this.#pendingNextTurnMessages);
		for (const message of messages) {
			if (!pending.has(message) || this.#heldNextTurnMessages.has(message as CustomMessage)) continue;
			this.#heldNextTurnMessages.set(message as CustomMessage, generation);
		}
	}

	/**
	 * Input reached the model (`Agent.onInputSent`): the take ({@link RefusalHold.inputSent}). A live frame carries no
	 * held input: what its explicit item may carry goes in its run's next request, whose acceptance completes the carry.
	 * That deferral binds only that request: what it did not carry goes back to its hold, and a later live frame (an own
	 * steer) carries only itself.
	 */
	readonly #inputSent = (messages: readonly AgentMessage[]): void => {
		const carried = new Set<AgentMessage>();
		for (const message of messages) {
			this.#pendingNotices.delete(message);
			if (this.#pendingCarry.delete(message)) carried.add(message);
			const held = this.#pendingAdditions.get(message);
			if (!held) continue;
			held.commit?.();
			this.#pendingAdditions.delete(message);
			carried.add(message);
		}
		this.#forgetWithdrawnCarry();
		const live = LIVE_FRAME in messages;
		// Live-steered input joins the chain with the run's next full request, which holds it after the reply it steered.
		if (!live) this.#extendRunChain(messages);
		const carriedRecords = !live && this.#releasedInRequest.size > 0;
		let omittedRecords = false;
		// A full request carried the released records it contained; the others are withheld again. A live frame carries
		// none: they stay released for the run's next request, which contains them ({@link #syncHeldRecords}).
		if (!live) {
			for (const [key, heldUnder] of this.#releasedRecords) {
				if (!this.#releasedInRequest.has(key)) {
					this.#withheldRecords.set(key, heldUnder);
					omittedRecords = true;
				}
			}
			this.#releasedRecords.clear();
			this.#releasedInRequest.clear();
		}
		if (this.#unacceptedPromptInput.size > 0) {
			const unaccepted = new Set(this.#unacceptedPromptInput);
			for (const message of messages) unaccepted.delete(message);
			this.#unacceptedPromptInput = unaccepted;
		}
		const deferredOwner = live ? undefined : this.#deferredOwner;
		const deferring = live ? this.#hold.carrierGeneration(messages, carried) : undefined;
		if (deferring !== undefined) {
			this.#releaseHeld(deferring);
			this.#deferredOwner = Math.max(this.#deferredOwner ?? 0, deferring);
		}
		const completes =
			deferring === undefined && (carried.size > 0 || carriedRecords) ? this.#deferredOwner : undefined;
		const keepsHold =
			this.#pendingCarry.size > 0 ||
			this.#pendingAdditions.size > 0 ||
			this.#releasedRecords.size > 0 ||
			omittedRecords ||
			(deferring !== undefined && this.#deferredOwner !== undefined);
		if (
			this.#requestAuthority ||
			messages.some(message => this.#authorizedInput.has(message) || this.#hold.isStamped(message))
		) {
			this.#runAuthority = true;
		}
		this.#requestAuthority = false;
		this.#hold.inputSent(messages, carried, keepsHold, completes, live);
		if (completes !== undefined && !keepsHold) this.#deferredOwner = undefined;
		if (deferredOwner !== undefined) {
			this.#deferredOwner = undefined;
			if (keepsHold) this.#holdCarryAgain();
		}
	};

	/**
	 * Pending next-turn messages an accepted refusal holds, each with the generation it was held under: marked held, or
	 * without authority while a refusal is in force.
	 */
	#heldNextTurnMarks(): Map<CustomMessage, number> {
		const refused = this.#refusalInForce();
		const held = new Map<CustomMessage, number>();
		for (const message of this.#pendingNextTurnMessages) {
			const heldUnder =
				this.#heldNextTurnMessages.get(message) ??
				(refused && !this.#authorizedInput.has(message) ? this.#hold.generation : undefined);
			if (heldUnder !== undefined) held.set(message, heldUnder);
		}
		return held;
	}

	/** Whether a pending next-turn message waits that no refusal holds ({@link #heldNextTurnMarks}). */
	#hasDeliverableNextTurnMessages(): boolean {
		const held = this.#heldNextTurnMarks();
		return this.#pendingNextTurnMessages.some(message => !held.has(message));
	}

	/**
	 * The authority input carries from where it enters the session ({@link InputAuthority}); separate from who wrote
	 * it and whether it starts an accounted user turn. The entry decides what outside input is. Through a prompt-family
	 * entry (`prompt`, `steer`, `followUp`, `joinActiveTurn`, `promptCustomMessage`) it is a person's request, which
	 * carries the input a refusal held back once. Through the extension send API (`sendCustomMessage`,
	 * `sendUserMessage`) it relays one, which starts only its own run. A running user command's send and a host turn
	 * start their own run. Read it before any await: a command's send does not wait, and its handler may return meanwhile.
	 */
	#entryAuthority(
		entry: "prompt" | "send",
		options: { origin?: InputOrigin; hostTurn?: boolean } | undefined,
	): InputAuthority | undefined {
		if (options?.origin === "outside") return entry === "prompt" ? "explicit" : "own";
		if (options?.hostTurn || this.#userCommandRunning()) return "own";
		return undefined;
	}

	/** A late result changes only its captured hold, never a newer hold or an explicitly released cohort. */
	#settleQueuedMessageHold(cohort: QueuedMessageCohort, blocked: boolean): void {
		if (
			cohort.releaseEpoch !== this.agent.queuedMessageReleaseEpoch ||
			cohort.holdEpoch !== this.#queuedMessageHoldEpoch
		) {
			return;
		}
		if (!blocked) {
			if (this.#queuedMessageDrainHold) this.#allowQueuedMessageDrainRetry();
		} else if (
			this.#queuedMessageDrainHold !== cohort &&
			((cohort.steering?.length ?? 0) > 0 || (cohort.followUp?.length ?? 0) > 0)
		) {
			cohort.holdEpoch = ++this.#queuedMessageHoldEpoch;
			this.#queuedMessageDrainHold = cohort;
		}
	}

	#reconcileQueuedMessageDrain(): void {
		if (this.#queuedMessageDrainHold && !this.#queuedMessageDrainBlocked) {
			this.#allowQueuedMessageDrainRetry();
		}
	}

	async #runQueuedUsageAwarePreflight(signal?: AbortSignal, onRefusal?: (error: unknown) => void): Promise<boolean> {
		const generation = this.#promptGeneration;
		const cohort = this.#captureQueuedMessageCohort();
		try {
			// A denial the check accepts blocks the queued drain when it is accepted, before anything awaits it.
			const allowed = await this.#runUsageAwarePreflight(signal, error => {
				this.#settleQueuedMessageHold(cohort, true);
				// A check outside a run (a scheduled continuation's) has no run record: the session's hold counts it.
				if (onRefusal) onRefusal(error);
				else this.#hold.refuse();
			});
			// An interrupted preflight is not a usage denial. Its queue is still
			// owned by the next turn, so it must not block the post-abort drain.
			if (signal?.aborted || this.#promptGeneration !== generation) return false;
			this.#usagePreflightReadyForNextModelCall = allowed;
			this.#usagePreflightReadyModel = allowed ? this.model : undefined;
			this.#settleQueuedMessageHold(cohort, !allowed);
			return allowed;
		} catch (error) {
			if (!signal?.aborted && this.#promptGeneration === generation) {
				this.#settleQueuedMessageHold(cohort, true);
			}
			throw error;
		}
	}

	async #runUsageAwarePreflightForNextModelCall(signal?: AbortSignal): Promise<boolean> {
		const allowed = await this.#runUsageAwarePreflight(signal);
		this.#usagePreflightReadyForNextModelCall = allowed;
		this.#usagePreflightReadyModel = allowed ? this.model : undefined;
		return allowed;
	}

	/**
	 * The usage check before a model call. A fail-closed denial is accepted only while the check still owns its decision:
	 * it was not cancelled or superseded, and the model it checks is still the session's. An accepted denial is recorded
	 * through `onRefusal`, the record of the run whose call it guards, at once, and stays the check's outcome whatever
	 * cancellation follows. A check outside a run (a prompt's, a scheduled continuation's) has no run to refuse: the
	 * session's hold counts its denial.
	 */
	async #runUsageAwarePreflight(signal?: AbortSignal, onRefusal?: (error: unknown) => void): Promise<boolean> {
		if (signal?.aborted) return false;
		const generation = this.#promptGeneration;

		const controller = new AbortController();
		const onAbort = () => controller.abort(signal?.reason);
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#usagePreflightAbortControllers.add(controller);
		try {
			while (true) {
				const model = this.model;
				const superseded = () => controller.signal.aborted || this.#promptGeneration !== generation;
				const modelChanged = () => this.model !== model && !modelsAreEqual(this.model, model);
				// A check outside a run has no run record to take its denial: the session's hold counts it.
				const denial = createDispatchRefusalRecord(onRefusal ?? (() => this.#hold.refuse()));
				try {
					const fallbackCommitted = await this.#recovery.maybeApplyUsageAwareFallback(
						controller.signal,
						this.#usageFallbackConfirmer,
						error => {
							// Accepted only while this check still owns its decision.
							if (superseded() || modelChanged()) return;
							denial.refuse(error);
						},
					);
					if (fallbackCommitted) return true;
					if (superseded()) return false;
					if (!modelChanged()) return true;
				} catch (error) {
					// A denial accepted first stays the outcome: a later cancellation, supersession or model change does not
					// replace it.
					denial.throwIfRefused();
					if (superseded()) return false;
					if (modelChanged()) continue;
					throw error;
				}
			}
		} finally {
			signal?.removeEventListener("abort", onAbort);
			this.#usagePreflightAbortControllers.delete(controller);
		}
	}

	/** Set or clear one session's sampling override without changing global settings. */
	async setSamplingOverride(parameter: SamplingParameter, value: number | undefined): Promise<void> {
		if (this.#samplingOverrides?.[parameter] === value) return;
		const sampling = { ...this.#samplingOverrides };
		if (value === undefined) delete sampling[parameter];
		else sampling[parameter] = value;
		const manager = this.sessionManager;
		manager.appendSamplingChange(sampling);
		this.#samplingOverrides = sampling;
		this.#applySamplingOverrides();
		await manager.ensureOnDisk();
	}

	#restoreSamplingOverrides(): void {
		const sampling = this.sessionManager.getSamplingOverrides();
		if (sampling === this.#samplingOverrides) return;
		this.#samplingOverrides = sampling;
		this.#applySamplingOverrides();
	}

	#applySamplingOverrides(defaults = cfgSampling.get(this.settings)): void {
		this.agent.temperature = this.#samplingOverrides?.temperature ?? defaults.temperature;
		this.agent.topP = this.#samplingOverrides?.topP ?? defaults.topP;
		this.agent.topK = this.#samplingOverrides?.topK ?? defaults.topK;
	}

	/** Effective thinking level applied to the agent (the resolved level when `auto`). */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#models.thinkingLevel;
	}

	/** The selector the user configured: `auto` when auto mode is active, else the effective level. */
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#models.configuredThinkingLevel();
	}

	/** True when `auto` thinking mode is active. */
	get isAutoThinking(): boolean {
		return this.#models.isAutoThinking;
	}

	/** The level `auto` resolved to for the current turn (undefined until classified). */
	autoResolvedThinkingLevel(): Effort | undefined {
		return this.#models.autoResolvedThinkingLevel;
	}

	/** Live per-family service tiers (OpenAI / Anthropic / Google). */
	get serviceTierByFamily(): ServiceTierByFamily {
		return this.#models.serviceTierByFamily;
	}

	/** Whether agent is currently streaming a response */
	get isStreaming(): boolean {
		return this.agent.state.isStreaming || this.#promptInFlightCount > 0;
	}

	/** Transcript epoch: advances on `/clear` and `/new`, never when resuming an existing session. */
	get transcriptEpoch(): number {
		return this.#transcriptEpoch;
	}

	/**
	 * Warms the active model's API connection while idle, so the next turn
	 * skips connection setup. Throttled and best effort; no-op mid-turn, where
	 * the pooled socket is busy and a warm-up would open a redundant one.
	 */
	prewarmModelConnection(): void {
		const model = this.model;
		if (!model || this.#isDisposed || this.isStreaming) return;
		// The user is active: a live cache-keepalive record keeps renewing.
		const sessionId = this.agent.sessionId;
		if (sessionId) noteClaudeCacheActivity(sessionId);
		void prewarmModelConnection(model);
	}

	get isAborting(): boolean {
		return this.agent.isAborting;
	}

	/**
	 * Wait until streaming, event persistence, and deferred recovery work are fully settled.
	 * Call outside callbacks whose completion the session awaits to avoid waiting on yourself.
	 */
	async waitForIdle(): Promise<void> {
		while (true) {
			await this.agent.waitForIdle();
			// The agent loop stops before abort() finishes unwinding; only its last
			// step schedules the turn that delivers a queued steer (interrupt-and-send).
			await Promise.all(this.#abortUnwinds);
			await Promise.all(this.#preparingSteers);
			await this.#advisors.waitForPendingCardEvents();
			// Core subscribers run asynchronously. Retry recovery can still be
			// rewriting entries before it publishes auto_retry_end.
			await this.#drainInFlightEventHandlers();
			await this.#waitForPostPromptRecovery();
			// An abort can finish (and schedule its drain) after the waits above returned.
			if (
				!this.agent.state.isStreaming &&
				this.#inFlightEventHandlers.size === 0 &&
				this.#abortUnwinds.size === 0 &&
				this.#preparingSteers.size === 0 &&
				this.#postPromptTasks.size === 0
			) {
				return;
			}
		}
	}
	/** Stop todo reminders from starting extra turns in a single-shot print run. */
	disableStopTimeTodoReminders(): void {
		this.#stopTimeTodoRemindersEnabled = false;
	}

	/**
	 * Prevent advisor notes from starting hidden primary turns while a headless
	 * caller prints and drains the final primary response.
	 */
	prepareForHeadlessAdvisorDrain(): void {
		this.#advisors.prepareForHeadlessAdvisorDrain();
	}

	/**
	 * Wait for active advisor reviews and their emitted card events before a
	 * headless caller disposes the session. Returns `false` and logs work disposal
	 * will abandon when the shared deadline expires or an advisor fails;
	 * `waitThroughRecovery` waits through a failing advisor's fallback recovery and
	 * `strictWithoutDeadline` waits on `strict` advisors past the deadline.
	 */
	waitForAdvisorCatchup(timeoutMs: number, options?: AdvisorCatchupOptions): Promise<boolean> {
		return this.#advisors.waitForAdvisorCatchup(timeoutMs, options);
	}

	/**
	 * Drain this owner's queued async deliveries; `true` when the drain made
	 * progress. Whether a drained result starts a turn stays with the bridge's
	 * live `deferAgentInitiatedTurns`: only an open client prompt admits one, so
	 * a drain that outlives its prompt folds results into the next prompt.
	 */
	async drainAsyncJobDeliveriesForAcp(options?: { timeoutMs?: number }): Promise<boolean> {
		const manager = this.#asyncJobManager;
		if (!manager) return false;
		const ownerFilter = this.#agentId ? { ownerId: this.#agentId } : undefined;
		const before = manager.getDeliveryState(ownerFilter);
		if (before.queued === 0 && !before.delivering) return false;
		const drained = await manager.drainDeliveries({ timeoutMs: options?.timeoutMs, filter: ownerFilter });
		const after = manager.getDeliveryState(ownerFilter);
		return drained && (before.queued !== after.queued || before.delivering !== after.delivering);
	}

	/**
	 * Most recent settled assistant message. A classifier-refusal turn pruned
	 * from active context at settle is still reported until the next run
	 * starts, so terminal-outcome consumers (print mode, task executor) see
	 * the refusal error rather than the previous turn — or nothing.
	 */
	getLastAssistantMessage(): AssistantMessage | undefined {
		return this.#prunedTerminalFailure ?? this.#findLastAssistantMessage();
	}
	/** Current effective system prompt blocks (includes any per-turn extension modifications) */
	get systemPrompt(): string[] {
		return this.agent.state.systemPrompt;
	}

	/** Sources committed with the base prompt; the context viewer verifies them against {@link systemPrompt}. */
	get systemPromptSources(): SystemPromptSources | undefined {
		return this.#tools.systemPromptSources;
	}

	/** Base system prompt blocks the next turn builds on, before any `before_agent_start` override. */
	get baseSystemPrompt(): string[] {
		return this.#tools.baseSystemPrompt;
	}

	/**
	 * Keeps a subagent transcript's latest `session_init` on the base prompt and work-pool yield items
	 * its model calls are built from, appending a newer one when either changes: signed thinking is
	 * bound to the system prompt and tools, so cold revival must replay them. A per-turn override is
	 * stored as the base its hook was given, since the revived turn re-runs the hook. Transcripts
	 * without a `session_init` are left alone.
	 */
	#recordModelCallSystemPrompt(prompt: string[]): void {
		const sessionFile = this.sessionManager.getSessionFile();
		let cached = this.#sessionInit;
		if (!cached || cached.sessionFile !== sessionFile) {
			cached = { sessionFile, init: extractSessionInit(this.sessionManager.getEntries()) };
			this.#sessionInit = cached;
		}
		const { init } = cached;
		if (!init) return;
		const base = this.#tools.baseOfSystemPrompt(prompt);
		const items = this.#workPoolYieldItems;
		const persistedItems = init.workPoolYieldItems ?? [];
		if (
			base.length === init.systemPrompt.length &&
			base.every((block, index) => block === init.systemPrompt[index]) &&
			items.length === persistedItems.length &&
			items.every(
				(item, index) => item.id === persistedItems[index]?.id && item.index === persistedItems[index]?.index,
			)
		) {
			return;
		}
		// A worker keeps an (empty) item list between batches: a revival still knows it is one.
		cached.init = {
			...init,
			systemPrompt: base,
			workPoolYieldItems: items.length > 0 || init.workPoolYieldItems ? [...items] : undefined,
		};
		this.sessionManager.appendSessionInit(cached.init);
	}

	/** Declares where streamed text goes, for turn-recovery replay decisions. */
	setTextOutput(sink: TextOutputSink): void {
		this.#textOutput = sink;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this.#recovery.attempt;
	}

	/** Names of tools currently exposed at the top level. */
	getActiveToolNames(): string[] {
		return this.#tools.getActiveToolNames();
	}

	/** Enabled top-level and discoverable tool names. */
	getEnabledToolNames(): string[] {
		return this.#tools.getEnabledToolNames();
	}

	/** Names of tools mounted as bash commands. */
	getMountedToolCommandNames(): string[] {
		return this.#tools.getMountedToolCommandNames();
	}

	/** Whether the edit tool is registered in this session. */
	get hasEditTool(): boolean {
		return this.#tools.hasEditTool;
	}

	/** Looks up a registered tool by name. */
	getToolByName(name: string): AgentTool | undefined {
		return this.#tools.getToolByName(name);
	}

	/** Looks up an enabled eval-bridge tool with the session's permission gate applied. */
	getToolForEvalBridge(name: string): AgentTool | undefined {
		return this.#tools.getToolForEvalBridge(name);
	}

	/** Names currently authorized through the eval bridge. */
	getEvalBridgeToolNames(): string[] {
		return this.#tools.getEvalBridgeToolNames();
	}

	/** Enabled MCP tools presented as eval namespace methods (see {@link SessionTools.getEvalBoundToolNames}). */
	getEvalBoundToolNames(): string[] {
		return this.#tools.getEvalBoundToolNames();
	}

	/** Eval tool names frozen into the provider-visible eval description (see {@link SessionTools.advertisedEvalToolNames}). */
	getAdvertisedEvalToolNames(): readonly string[] {
		return this.#tools.advertisedEvalToolNames;
	}

	/** Whether a registry entry came from a built-in factory. */
	hasBuiltInTool(name: string): boolean {
		return this.#tools.hasBuiltInTool(name);
	}

	/**
	 * Re-resolves settings-gated tools (built-in `*.enabled` toggles, eval backends,
	 * image/speech generation, `tools.commands`) against live settings and refreshes the
	 * prompt once (`refreshPrompt: false` refreshes only if the tool set changed). The
	 * SDK runs it whenever a gating setting changes; other runtime owners may call it
	 * after changing an input the gate reads.
	 */
	reconcileBuiltinTools(options?: { refreshPrompt?: boolean }): Promise<void> {
		return this.#tools.reconcileBuiltinTools(options);
	}

	/** Seeds the startup head's signature after SDK session closures finish binding. */
	seedHeadSignature(): void {
		this.#tools.seedHeadSignature();
	}

	/** Updates source provenance when a live registry entry is replaced or restored. */
	setToolBuiltIn(name: string, builtIn: boolean): void {
		this.#tools.setToolBuiltIn(name, builtIn);
	}

	/** Whether the live registry entry is owned by the RPC host. */
	hasRpcHostTool(name: string): boolean {
		return this.#tools.hasRpcHostTool(name);
	}

	/** Whether the current MCP entry came from the manager snapshot. */
	hasMCPManagerTool(name: string): boolean {
		return this.#tools.hasMCPManagerTool(name);
	}

	/** Restores manager ownership after a lifecycle registration rollback. */
	setMCPManagerTool(name: string, managerOwned: boolean): void {
		this.#tools.setMCPManagerTool(name, managerOwned);
	}

	/** Current extension-owned MCP entry retained across manager refreshes. */
	getExtensionMCPTool(name: string): AgentTool | undefined {
		return this.#tools.getExtensionMCPTool(name);
	}

	/** Updates extension MCP ownership after a lifecycle registration commit or rollback. */
	setExtensionMCPTool(name: string, tool: AgentTool | undefined): void {
		this.#tools.setExtensionMCPTool(name, tool);
	}

	/** Runs a registry/presentation mutation in this session's shared queue. */
	runToolRegistryMutation<T>(mutation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		return this.#tools.runToolRegistryMutation(mutation, signal);
	}

	/** Names of every registered tool. */
	getAllToolNames(): string[] {
		return this.#tools.getAllToolNames();
	}

	/** Full metadata for every registered tool, including source provenance (backs `getAllTools()`). */
	getAllToolInfos(): ToolInfo[] {
		return this.#tools.getAllToolInfos();
	}

	/** Installs and activates the ephemeral vibe tool set. */
	activateVibeTools(baseToolNames: string[]): Promise<void> {
		return this.#tools.activateVibeTools(baseToolNames);
	}

	/** Uninstalls vibe tools and activates the replacement set. */
	deactivateVibeTools(nextToolNames: string[]): Promise<void> {
		return this.#tools.deactivateVibeTools(nextToolNames);
	}

	/** Removes vibe tools without restoring a source-session snapshot. */
	removeVibeToolsPreservingActive(): Promise<void> {
		return this.#tools.removeVibeToolsPreservingActive();
	}

	#resolveActiveEditMode(): EditModeSetting {
		return this.#tools.resolveActiveEditMode();
	}

	/** Enabled MCP tools in their current presentation partition. */
	getSelectedMCPToolNames(): string[] {
		return this.#tools.getSelectedMCPToolNames();
	}

	/** Rediscovers reloadable skills; the prompt's skill list follows at the next allowed fold. */
	refreshSkills(): Promise<void> {
		return this.#tools.refreshSkills();
	}

	/**
	 * This session as the holder `skill://`, `/skill:` and autoload rediscover through when a skill
	 * goes stale: a reloadable session refreshes its skills (also when the plugin registries replaced
	 * a skill's install), a fixed list (a subagent's) re-points the entries whose files are gone and
	 * stores the result, and concurrent misses share one pass. A reloadable session also
	 * rediscovers, at most once per interval, for a name it has no skill for.
	 */
	skillRediscoveryHost(): SkillRediscoveryHost {
		const reloadable = this.#tools.skillsReloadable;
		return {
			skills: this.skills,
			refreshSkills: reloadable
				? async () => {
						await this.refreshSkills();
						return this.skills;
					}
				: undefined,
			replaceSkills: reloadable ? undefined : skills => this.#tools.replaceSkills(skills),
			shareRediscovery: rediscover => this.#tools.shareSkillRediscovery(rediscover),
			rediscoverForUnknownName: reloadable ? () => this.#tools.rediscoverSkillsForUnknownName() : undefined,
			settings: this.settings,
			cwd: this.sessionManager.getCwd(),
			extensionRoots: this.effectiveExtensionRoots,
		};
	}

	/**
	 * Rediscovers skills and file-based slash commands for the current cwd, rebuilds the
	 * system prompt, and notifies command-metadata listeners (TUI autocomplete, RPC/ACP
	 * command lists). Serialized so overlapping reloads apply in call order.
	 */
	refreshSkillsAndCommands(): Promise<void> {
		const refresh = this.#skillsAndCommandsRefresh
			.catch(() => {})
			.then(async () => {
				resetCapabilities();
				this.#slashCommands = await loadSlashCommands({
					cwd: this.sessionManager.getCwd(),
					extensionRoots: this.effectiveExtensionRoots,
				});
				// Resets the capability cache again, rediscovers skills, rebuilds the prompt,
				// and fires the command-metadata notification after both lists are current.
				await this.#tools.refreshSkills();
			});
		this.#skillsAndCommandsRefresh = refresh;
		return refresh;
	}

	/**
	 * Selects enabled tools, ignoring names absent from the registry. `modeSwitch` marks a mode change
	 * (goal mode, the `/guided-goal` interview) whose tools the next request must declare: like entering
	 * plan or vibe mode it is a forced event, so the head folds even while the prompt cache is warm.
	 */
	setActiveToolsByName(toolNames: string[], options?: { modeSwitch?: boolean }): Promise<void> {
		if (options?.modeSwitch) this.#forceHeadEvent();
		return this.#tools.setActiveToolsByName(toolNames);
	}

	/** Restores an exact top-level versus tool command partition. */
	setActiveToolPresentation(toolNames: string[], mountedToolNames: string[], signal?: AbortSignal): Promise<void> {
		return this.#tools.setActiveToolPresentation(toolNames, mountedToolNames, signal);
	}

	/** Opens this fork's head with `owner`'s tool wording where the schemas match (see `SessionTools.adoptWireTools`). */
	adoptWireTools(owner: WireTools): void {
		this.#tools.adoptWireTools(owner);
	}

	/** Restores a non-MCP presentation snapshot plus the MCP selection and non-built-in tools registered after it. */
	restoreNonMCPToolPresentation(
		nonMCPToolNames: string[],
		nonMCPMountedToolNames: string[],
		registeredToolNames: readonly string[],
		options?: { leavingPlanMode?: boolean },
	): Promise<void> {
		return this.#tools.restoreNonMCPToolPresentation(
			nonMCPToolNames,
			nonMCPMountedToolNames,
			registeredToolNames,
			options,
		);
	}

	/** Current enabled eval prelude definitions. */
	getEvalPreludes(): readonly EvalPreludeDefinition[] {
		return this.#getEvalPreludes?.() ?? [];
	}

	/** Records a call into an eval prelude; its first-call guide follows the current tool batch. */
	noteEvalPreludeCall(name: string): void {
		this.#tools.noteEvalPreludeCall(name);
	}

	/** Eval preludes frozen into the provider-visible prompt (see {@link SessionTools.advertisedEvalPreludes}). */
	getAdvertisedEvalPreludes(): readonly EvalPreludeDefinition[] {
		return this.#tools.advertisedEvalPreludes;
	}

	/**
	 * User-tagged model agents frozen into the task description (see
	 * {@link SessionTools.advertisedSessionAgents}). Later tags ride a hidden
	 * notice so the provider cache prefix stays intact.
	 */
	getAdvertisedSessionAgents(): readonly AgentDefinition[] {
		return this.#tools.advertisedSessionAgents;
	}

	/**
	 * Per-call model roles frozen into the task/eval descriptions (see
	 * {@link SessionTools.advertisedPerCallModel}). Another instance's role edit
	 * leaves them untouched until the next base-prompt rebuild.
	 */
	getAdvertisedPerCallModel(): PerCallModelAdvertisement {
		return this.#tools.advertisedPerCallModel;
	}

	/** Cancels the local rollout-memory startup owned by this session. */
	cancelLocalMemoryStartup(): void {
		this.#memory.cancelLocalMemoryStartup();
	}

	/** Starts a new local rollout-memory generation and cancels its predecessor. */
	beginLocalMemoryStartup(): AbortSignal {
		return this.#memory.beginLocalMemoryStartup();
	}

	/** Releases the local startup slot if `signal` still owns it. */
	endLocalMemoryStartup(signal: AbortSignal): void {
		this.#memory.endLocalMemoryStartup(signal);
	}

	/**
	 * Runs the session's initial memory backend start, called once by `createAgentSession`.
	 * Prompts and disposal wait for it, so a first prompt sent right away still gets recall.
	 */
	startMemoryBackend(start: () => Promise<void>): Promise<void> {
		return this.#memory.start(start);
	}

	/** Apply the backend; cwd rebinding can skip Mnemopi auto-retention while still draining writes. */
	applyMemoryBackend(options: { retainMnemopi?: boolean } = {}): Promise<void> {
		if (!this.memoryEnabled) return Promise.resolve();
		return this.#memory.applyMemoryBackend(options);
	}

	/** Resolves once every memory-setting edit so far, and the backend transitions it started, has settled. */
	settleMemoryBackend(): Promise<void> {
		return this.#memory.settle();
	}

	/**
	 * Proposes a head re-render for the live state: folds when allowed, else holds it (see
	 * `SessionTools.proposeHeadRefresh`). `commitIf` discards a stale asynchronous render.
	 */
	proposeHeadRefresh(
		commitIf?: () => boolean,
		options?: {
			/**
			 * Called once, at the end of the commit that makes this render the base prompt; never for a proposal that
			 * commits nothing, is held, or carries forward a base another fold published.
			 */
			onPublished?: () => void;
		},
	): Promise<void> {
		return this.#tools.proposeHeadRefresh(commitIf, options);
	}

	/** Whether a head change is held for a warm cache, to land at the next fold. */
	get headChangeHeld(): boolean {
		return this.#tools.headChangeHeld;
	}

	/** @internal Backend clear entry: withdraw retained memory immediately without waiting for a lifecycle queue. */
	invalidatePublishedMemory(): void {
		this.#memory.clearPromotionSnapshot();
		this.#advisors.setMemoryPrompt(undefined);
		// A warm refresh replays the last request with its armed options, so its admission would refuse it now;
		// cancelling avoids that refused replay.
		this.#cacheWarmer?.cancel();
	}

	/**
	 * Runs the memory check the current primary model call retained, and returns it for the request's synchronous
	 * send-time admission. Refuses through {@link refuseMemoryRequest} when no primary call retained one, recorded first
	 * through `onRefusal` (the call's refusal record); the retained check records its own refusals in its run's record.
	 * @internal Only the SDK's memory admission calls it.
	 */
	capturePublishedMemoryRequest(signal?: AbortSignal, onRefusal?: (error: unknown) => void): () => void {
		signal?.throwIfAborted();
		const ready = this.#primaryMemoryRequestReady;
		if (!ready) throw refuseMemoryRequest(onRefusal);
		ready();
		return ready;
	}

	/**
	 * Whether nothing binds the system prompt yet, on any model: the transcript holds no reply, and no request has
	 * captured or sent a committed head (see {@link SessionTools.promptUnanswered}).
	 * @internal Only memory startup calls it.
	 */
	promptUnanswered(): boolean {
		return this.#tools.promptUnanswered();
	}

	/** Replaces connected MCP tools, enabling new names without changing existing selections. */
	refreshMCPTools(mcpTools: CustomTool[]): Promise<void> {
		return this.#tools.refreshMCPTools(mcpTools);
	}

	/**
	 * Feeds instructions from MCP servers the host connects outside the session's
	 * own manager (ACP `session/new.mcpServers`) into the "## MCP Server
	 * Instructions" prompt section. Takes effect on the next prompt rebuild, which
	 * {@link refreshMCPTools} triggers when the instructions changed.
	 */
	setMcpServerInstructionsSource(source: (() => Map<string, string> | undefined) | undefined): void {
		this.#setMcpServerInstructionsSource?.(source);
	}

	/** Makes turns start or join MCP discovery, with a bounded wait before building their system prompt. */
	setPendingMCPDiscovery(discovery: Promise<void> | (() => Promise<void>)): void {
		if (typeof discovery === "function") this.#pendingMCPDiscovery = discovery;
		else this.#trackMCPDiscovery(discovery);
	}

	/** Start deferred MCP discovery, or join the current connection pass. */
	startPendingMCPDiscovery(): Promise<void> | undefined {
		const pending = this.#pendingMCPDiscovery;
		return typeof pending === "function" ? this.#trackMCPDiscovery(Promise.resolve().then(pending)) : pending;
	}

	#trackMCPDiscovery(discovery: Promise<void>): Promise<void> {
		const settled = () => {
			if (this.#pendingMCPDiscovery === pending) this.#pendingMCPDiscovery = undefined;
		};
		const pending = discovery.then(settled, settled);
		this.#pendingMCPDiscovery = pending;
		return pending;
	}

	/** Names the tools of MCP servers still in their startup connect: their mounts are not announced as changes. */
	setMCPStartupMounts(isStartupMount: (toolName: string) => boolean): void {
		this.#mcpStartupMount = isStartupMount;
	}

	/** Bind startup-deferred extensions on the first {@link loadDeferredExtensions} call. */
	setDeferredExtensionLoader(load: () => Promise<void>): void {
		this.#deferredExtensionLoader = load;
	}

	/** Install the {@link refreshProjectScope} implementation (top-level sessions only). */
	setProjectScopeRefresher(refresh: () => Promise<void>): void {
		this.#projectScopeRefresher = refresh;
	}

	/**
	 * Re-scope what this session discovered from its working directory after the cwd changed
	 * (`/move`, resuming a session from another project): task agents, project extensions and
	 * custom tools, and the owned MCP manager's servers. Serialized; a no-op for sessions without
	 * a project scope (subagents). MCP servers reconnect in the background and turns wait for
	 * them, bounded, as they do for startup discovery.
	 */
	refreshProjectScope(): Promise<void> {
		const refresh = this.#projectScopeRefresher;
		if (!refresh) return Promise.resolve();
		const next = this.#projectScopeRefresh.catch(() => {}).then(refresh);
		this.#projectScopeRefresh = next;
		return next;
	}

	/**
	 * Reconnect the owned MCP manager's servers against the current cwd and rebind MCP tools.
	 * Resolves `undefined` when this session borrows or disables MCP.
	 */
	reloadMCPServers(): Promise<MCPLoadResult | undefined> {
		return this.#reloadOwnedMcpServers?.() ?? Promise.resolve(undefined);
	}

	/** Whether startup-deferred extensions are still unbound (loading or not yet started). */
	get hasPendingDeferredExtensions(): boolean {
		return this.#deferredExtensionLoader !== undefined || this.#deferredExtensionLoad !== undefined;
	}

	/**
	 * Start binding the startup-deferred extensions (once) and resolve when they
	 * are live; never rejects. Resolves at once when none are pending, and inside
	 * the load itself so a deferred extension's `session_start` handler that sends
	 * a message cannot wait on its own load.
	 */
	loadDeferredExtensions(): Promise<void> {
		if (deferredExtensionLoadScope.getStore()) return Promise.resolve();
		const load = this.#deferredExtensionLoader;
		if (load) {
			this.#deferredExtensionLoader = undefined;
			const pending = deferredExtensionLoadScope
				.run(true, load)
				.then(
					() => this.#notifyCommandMetadataChanged(),
					(error: unknown) => {
						logger.error("Deferred extension load failed", {
							error,
						});
					},
				)
				.finally(() => {
					if (this.#deferredExtensionLoad === pending) this.#deferredExtensionLoad = undefined;
				});
			this.#deferredExtensionLoad = pending;
		}
		return this.#deferredExtensionLoad ?? Promise.resolve();
	}

	/** Replaces host-owned RPC tools before the next model call. */
	refreshRpcHostTools(rpcTools: AgentTool[]): Promise<void> {
		return this.#tools.refreshRpcHostTools(rpcTools);
	}

	/** Whether compaction blocks prompt admission and holds new input in the UI. */
	get isCompacting(): boolean {
		return this.#maintenance.isCompacting;
	}

	/** Whether a manual compaction is pending without blocking turns. */
	get isBackgroundCompacting(): boolean {
		return this.#maintenance.isBackgroundCompacting;
	}

	/** Background speculative-compaction state, for UI indicators. */
	get compactionSpeculation(): "idle" | "running" | "armed" {
		return this.#maintenance.speculationState;
	}
	/** Omit the current branch's images from model requests without removing them from the transcript. */
	dropImages(): Promise<{ removed: number; tokensFreed: number }> {
		return this.#maintenance.dropImages();
	}

	/** Reduce the model context on the current branch while keeping the original messages visible. */
	shake(mode: ShakeMode, opts: SessionShakeOptions = {}): Promise<ShakeResult> {
		return this.#inLogContext(() => this.#maintenance.shake(mode, opts));
	}

	/** Contextually compact the session against a followup query via Spotlight-ranked progressive trimming. */
	compactSpotlight(
		query?: string,
		opts: { targetTokens?: number; signal?: AbortSignal; spotlightClient?: SpotlightRanker } = {},
	): Promise<ShakeResult> {
		return this.#inLogContext(() => this.#maintenance.compactSpotlight(query, opts));
	}

	/** Compact the active session history. */
	compact(customInstructions?: string, options?: CompactOptions): Promise<CompactionResult> {
		if (this.#collabReplica) return Promise.reject(new CollabReplicaTurnError());
		if (this.#sideCallHeld(options?.origin)) {
			return Promise.reject(
				new CompactionCancelledError("Compaction waits for an explicit request after a refused run."),
			);
		}
		if (this.#projectMoveInput)
			return this.#projectMoveInput.promise.then(() => this.compact(customInstructions, options));
		return this.#inLogContext(() =>
			this.#maintenance.withOwner(undefined, () => this.#maintenance.compact(customInstructions, options)),
		);
	}

	/** Whether the caller is a user-invoked extension command of this session whose handler still runs. */
	#userCommandRunning(): boolean {
		const command = userCommandScope.getStore();
		return command !== undefined && command.session === this && command.running;
	}

	/**
	 * Whether a side request (a compaction, a branch summary, an ephemeral turn) waits: while an accepted refusal
	 * holds ({@link #refusalInForce}), only an explicit host request (`origin: "outside"`) or a command the user ran,
	 * while its handler runs, starts one.
	 */
	#sideCallHeld(origin: InputOrigin | undefined, userCommand = this.#userCommandRunning()): boolean {
		return origin !== "outside" && !userCommand && this.#refusalInForce();
	}

	/** Cancel active context maintenance, preserving an optional source reason. */
	abortCompaction(reason?: unknown): void {
		void this.#maintenance.abortCompaction(reason);
	}

	/** Deferred cold-resume or model-switch compaction queued for the next user turn, if any. */
	getPendingColdCompaction(): PendingColdCompaction | undefined {
		return this.#maintenance.getPendingColdCompaction();
	}

	/** Cancel any deferred cold-resume or model-switch compaction queued for the next user turn; returns whether one was cleared. */
	cancelPendingColdCompaction(): boolean {
		return this.#maintenance.cancelPendingColdCompaction();
	}

	/** The Spotlight access probe in flight, if any: its answer can change {@link getPendingColdCompaction}. */
	spotlightAccessProbe(): Promise<void> | undefined {
		return this.#maintenance.spotlightAccessProbe;
	}

	/**
	 * Whether Spotlight compaction may run for this session (`spotlight.experiment.enabled`, policy allows
	 * Spotlight, Stencil auth is configured, and the account is not denied).
	 */
	isSpotlightCompactionAvailable(): boolean {
		return (
			spotlightSessionAccess(this.settings, this.#modelRegistry.authStorage, this.model?.provider) !== "unavailable"
		);
	}

	/**
	 * Whether `/compact` offers its `spotlight` mode: only once Spotlight is known to serve this session's Stencil
	 * account. An account not known yet gets one background probe whose answer settles it for the next ask.
	 */
	offersSpotlightCompaction(): boolean {
		const access = spotlightSessionAccess(this.settings, this.#modelRegistry.authStorage, this.model?.provider);
		if (access === "unknown") this.#maintenance.probeSpotlightAccess();
		return access === "granted";
	}

	/** Trigger idle compaction through the automatic maintenance flow. */
	async runIdleCompaction(options?: {
		methods?: CompactionMethod[];
		followupQuery?: string;
		trigger?: IdleCompactionTrigger;
	}): Promise<void> {
		// A paused run is waiting, not idle, and so is a session a background job,
		// child agent or peer message is about to wake. Idle compaction is a stop-time
		// pass like the todo reminder and session_stop hook — defer it until nothing can
		// resume the session, so the resumed turn keeps its context (the threshold path
		// compacts if still needed).
		if (this.#projectMoveInput || this.#runActive || this.#wakeSources() || this.#collabReplica) return;
		// A refused run's history is not compacted on the session's own initiative: only an explicit request does.
		if (this.#refusalInForce()) return;
		// The compaction request reads the warm prefix itself and then rewrites
		// history; a warm replay racing a slow summary would be paid for nothing.
		// A streaming session owns a live run whose warming must survive.
		if (!this.isStreaming && !this.isCompacting) this.#cacheWarmer?.cancel();
		await this.#inLogContext(() =>
			this.#maintenance.withOwner(undefined, () => this.#maintenance.runIdleCompaction(options)),
		);
	}

	/** Override cache warming for this session only, never writing config.yml; returns the effective mode. */
	setCacheWarmingMode(mode: CacheWarmingMode): CacheWarmingMode {
		cfgProvidersCacheWarming.override(this.settings, mode);
		return cfgProvidersCacheWarming.get(this.settings);
	}

	/** Toggle automatic compaction. `persist` saves it to global config; the default applies a session-scoped override. */
	setAutoCompactionEnabled(enabled: boolean, persist = false): void {
		this.#maintenance.setAutoCompactionEnabled(enabled, persist);
	}

	/** Whether automatic compaction is enabled. */
	get autoCompactionEnabled(): boolean {
		return this.#maintenance.autoCompactionEnabled;
	}

	/**
	 * Whether idle-flush tasks, auto-continuations, or other short-lived
	 * post-prompt work are pending.  True in the brief window after
	 * `session.prompt()` returns but before a scheduled background delivery
	 * (e.g. an async-job result) has finished its own streaming turn.
	 * Loop-mode and similar auto-submit paths should treat this as a block
	 * to avoid racing against the delivery turn.
	 */
	get hasPostPromptWork(): boolean {
		return this.#postPromptTasks.size > 0;
	}

	/** Register post-prompt work in tests without driving a full agent turn. */
	trackPostPromptTaskForTests(task: Promise<unknown>): void {
		if (!isBunTestRuntime()) throw new Error("trackPostPromptTaskForTests is test-only");
		this.#trackPostPromptTask(task);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Latest image attachments addressable by tools as `Image #N` or `attachment://N`. */
	getImageAttachments(): ImageAttachmentEntry[] {
		return this.#providerBoundary.getImageAttachments();
	}

	/**
	 * Resolve a session-authorized `video_id` to an existing local video file path for `video_read`.
	 * Strictly matches videos attached or read in this session; never opens arbitrary model-supplied paths.
	 */
	resolveVideoAttachment(videoId: string): string | undefined {
		if (!videoId) return undefined;
		const resolveCandidate = (sourcePath: string | undefined): string | undefined => {
			if (!sourcePath) return undefined;
			const located = resolveSessionMediaPath(sourcePath, this.sessionManager);
			if (!located) return undefined;
			return fs.existsSync(located) ? located : undefined;
		};
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (!message) continue;
			if (message.role === "custom" && message.customType === "video-attachment" && isRecord(message.details)) {
				const idx = typeof message.details.index === "number" ? message.details.index : undefined;
				const ref = typeof message.details.ref === "number" ? message.details.ref : undefined;
				const candidateId =
					typeof message.details.videoId === "string" && message.details.videoId.length > 0
						? message.details.videoId
						: idx !== undefined
							? `vid_${ref ?? idx}`
							: undefined;
				if (candidateId === videoId) {
					const kept = typeof message.details.keptPath === "string" ? message.details.keptPath : undefined;
					const orig = typeof message.details.path === "string" ? message.details.path : undefined;
					const resolved = resolveCandidate(kept) ?? resolveCandidate(orig);
					if (resolved) return resolved;
				}
				continue;
			}
			if (message.role === "fileMention") {
				for (let j = message.files.length - 1; j >= 0; j--) {
					const file = message.files[j];
					if (file?.video?.videoId === videoId) {
						const resolved = resolveCandidate(file.video.sourcePath);
						if (resolved) return resolved;
					}
				}
				continue;
			}
			if (
				(message.role === "user" || message.role === "developer" || message.role === "toolResult") &&
				Array.isArray(message.content)
			) {
				for (let j = message.content.length - 1; j >= 0; j--) {
					const block = message.content[j];
					if (block?.type === "video" && block.videoId === videoId) {
						const resolved = resolveCandidate(block.sourcePath);
						if (resolved) return resolved;
					}
				}
			}
		}
		return undefined;
	}

	/** Total inline media data-URL bytes already carried in session history toward the 512 MiB request cap. */
	getVideoInlineMediaBytes(): number {
		let total = 0;
		for (const message of this.agent.state.messages) {
			if (message.role === "toolResult" && message.providerMetadata?.type === "video_read") {
				const output = message.providerMetadata.output;
				if (output && typeof output === "object") {
					if (Array.isArray(output.frames)) {
						for (const frame of output.frames) total += frame.image_url.length;
					}
					if (output.audio) total += output.audio.audio_url.length;
				}
			}
			if (
				(message.role === "user" || message.role === "developer" || message.role === "toolResult") &&
				Array.isArray(message.content)
			) {
				for (const block of message.content) {
					if (block.type === "audio") {
						total += inlineDataUrlLength(block.mimeType, Math.floor((block.data.length * 3) / 4));
					} else if (block.type === "image") {
						total += inlineDataUrlLength(block.mimeType, Math.floor((block.data.length * 3) / 4));
					}
				}
			}
		}
		return total;
	}

	buildDisplaySessionContext(model = this.model): SessionContext {
		return this.#withEvalStateContext(this.#providerBoundary.buildDisplaySessionContext(model));
	}

	/** Snapshots a rebuild appended that no session entry records yet. */
	readonly #unpersistedEvalStateContexts = new WeakSet<AgentMessage>();

	#withEvalStateContext(context: SessionContext): SessionContext {
		const evalStateContext = this.#buildEvalStateContextMessage(context.messages);
		if (!evalStateContext) return context;
		this.#unpersistedEvalStateContexts.add(evalStateContext);
		return { ...context, messages: [...context.messages, evalStateContext] };
	}

	/**
	 * Make a rebuilt display context the live history. A snapshot the rebuild
	 * appended is persisted first, at the slot this process sends it from, so a
	 * resumed process rebuilds the same request prefix. Without this, an idle
	 * shake or prune sent a snapshot the session file never held, and the next
	 * process's request diverged there. Revisiting a tree node finds the
	 * snapshot an earlier visit persisted under it and moves onto that entry
	 * instead, so browsing the tree adds no duplicates.
	 */
	replaceMessagesFromSessionContext(messages: AgentMessage[]): void {
		this.#persistRebuiltEvalStateContext(messages);
		this.agent.replaceMessages(messages);
	}

	/** Persist the snapshot a rebuild appended to `messages`, if any; see {@link replaceMessagesFromSessionContext}. */
	#persistRebuiltEvalStateContext(messages: AgentMessage[]): void {
		const tail = messages.at(-1);
		if (!tail || !isEvalStateContext(tail) || !this.#unpersistedEvalStateContexts.delete(tail)) return;
		const leafId = this.sessionManager.getLeafId();
		const persisted = leafId
			? this.sessionManager
					.getChildren(leafId)
					.find(
						entry =>
							entry.type === "custom_message" &&
							entry.customType === tail.customType &&
							entry.content === tail.content,
					)
			: undefined;
		if (persisted) this.sessionManager.branch(persisted.id);
		else this.#appendEvalStateContextEntry(tail);
	}

	#appendEvalStateContextEntry(message: CustomMessage): void {
		this.sessionManager.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
			undefined,
			message.attribution,
			message.timestamp,
		);
	}

	/**
	 * Eval runtime snapshot to append after `messages`, or `undefined` when there
	 * is nothing to report or `messages` already ends its eval activity with this
	 * exact snapshot (a persisted one from an earlier process stays at its slot).
	 */
	#buildEvalStateContextMessage(messages: AgentMessage[]): CustomMessage | undefined {
		const session = this.#evalToolSession;
		if (!session) return undefined;
		const historyHasEval = this.sessionManager
			.getBranch()
			.some(entry => entry.type === "message" && isEvalActivity(entry.message));
		const content = formatEvalStateContext(session, { historyHasEval });
		if (!content) return undefined;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (isEvalStateContext(message)) {
				if (message.content === content) return undefined;
				break;
			}
			if (isEvalActivity(message)) break;
		}
		return {
			role: "custom",
			customType: EVAL_STATE_CONTEXT_TYPE,
			content,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	/**
	 * Transcript for TUI display. Full history is kept for export/resume-style
	 * callers; live chat can collapse compacted history to keep the hot render
	 * surface bounded. Display-only — NEVER feed the result to
	 * `agent.replaceMessages` or a provider.
	 */
	buildTranscriptSessionContext(options?: TranscriptSessionContextOptions): SessionContext {
		return this.#providerBoundary.buildTranscriptSessionContext(options);
	}

	#obfuscateTextForProvider(text: string | undefined): string | undefined {
		return this.#providerBoundary.obfuscateText(text);
	}

	#obfuscatePreparationForProvider(preparation: CompactionPreparation): CompactionPreparation {
		return this.#providerBoundary.obfuscateCompactionPreparation(preparation);
	}

	/**
	 * Convert session messages using the same pre-LLM pipeline as the active
	 * session, for a request to `model` (the active model by default): each
	 * snapcompact archive is the view that model may read, swapped in a copy;
	 * interrupted-thinking quotes convert only for an eligible reader.
	 */
	async convertMessagesToLlm(messages: AgentMessage[], signal?: AbortSignal, model = this.model): Promise<Message[]> {
		const sendable = this.#withoutWithheldRecords(messages);
		const readable = model ? await this.#maintenance.messagesForModel(sendable, model) : sendable;
		return await this.#providerBoundary.convertMessagesToLlm(readable, model, signal);
	}

	/** Apply session-level stream hooks to a direct side request. */
	prepareSimpleStreamOptions(options: SimpleStreamOptions, provider = "anthropic"): SimpleStreamOptions {
		return this.#providerBoundary.prepareSimpleStreamOptions(options, provider);
	}

	/**
	 * Cache identity for the main loop and side requests that reuse its context:
	 * the agent's explicit key, else the Task family key (persisted header copy,
	 * then the session stash) when `model` opts into shared prompt caching.
	 */
	getPromptCacheKeyForModel(model: CatalogPolicyInputs | undefined): string | undefined {
		if (this.agent.promptCacheKey !== undefined) return this.agent.promptCacheKey;
		if (model === undefined || resolveCatalogPolicy(model).sharedPromptCache !== true) return undefined;
		return this.sessionManager.getHeader()?.taskPromptCacheKey ?? this.sessionManager.getTaskSiblingCandidate();
	}

	/**
	 * Persist the stashed Task family candidate once a primary request on an
	 * opted-in model consumes it, so fork and reopen — which read only the
	 * header — keep the key. No-op under an explicit key, which wins on the wire.
	 */
	promoteTaskSiblingCandidate(model: CatalogPolicyInputs): void {
		if (this.agent.promptCacheKey !== undefined) return;
		if (this.sessionManager.getHeader()?.taskPromptCacheKey !== undefined) return;
		const candidate = this.sessionManager.getTaskSiblingCandidate();
		if (candidate === undefined || resolveCatalogPolicy(model).sharedPromptCache !== true) return;
		void this.sessionManager
			.setTaskPromptCacheKey(candidate)
			.catch(error => logger.warn("Failed to persist task prompt cache key", { error: String(error) }));
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.getSteeringMode();
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.getFollowUpMode();
	}

	/** Current interrupt mode */
	get interruptMode(): "immediate" | "wait" {
		return this.agent.getInterruptMode();
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	get activeRepoRoot(): string | undefined {
		return this.#evalToolSession?.getActiveRepoRoot?.();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.#activeProviderSessionId();
	}

	/**
	 * Absolute path of the session's `local://` directory, which exists only once something is written there.
	 * Follows the tools' mapping, which an SDK host or a parent session may have pinned elsewhere.
	 */
	get localRoot(): string {
		const tools = this.#evalToolSession;
		return resolveLocalRoot(tools ? sessionLocalProtocolOptions(tools) : this.#localProtocolOptions());
	}
	getEvalSessionId(): string {
		return this.#eval.getSessionId();
	}
	getEvalKernelOwnerId(): string {
		return this.#eval.getKernelOwnerId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
		return this.#models.scopedModels;
	}

	/** Replace the Ctrl+P/`/models` cycle scope (post-discovery rebuild; see {@link ModelControls.setScopedModels}). */
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.#models.setScopedModels(scopedModels);
	}

	setScopedModelsRefresher(refresher: (() => Promise<void>) | undefined): void {
		this.#scopedModelsRefresher = refresher;
	}

	/** Logs a failure instead of throwing, so it cannot fail the sign-in or sign-out that triggered it. */
	async refreshScopedModels(): Promise<void> {
		try {
			await this.#scopedModelsRefresher?.();
			const current = this.model;
			if (current?.provider === "stencil") await this.#rebindDiscoveredModel(current);
		} catch (error) {
			logger.warn("Scoped model refresh failed", { error });
		}
	}

	/**
	 * Finish a sign-in: re-run the just-authenticated provider's discovery online,
	 * rebuild the cycle scope, and adopt a default model when the session still has
	 * none, so the status line stops reading "no-model" without a manual `/model`.
	 *
	 * Provider-scoped `online` (not the default all-provider `online-if-uncached`):
	 * a fresh authoritative cache row fetched before login would otherwise satisfy
	 * the refresh and leave the new credential's models undiscovered (#5780).
	 */
	async refreshAfterLogin(providerId: string): Promise<void> {
		const provider = getOAuthCredentialProvider(providerId);
		await this.modelRegistry.refreshProvider(provider, "online");
		await this.refreshScopedModels();
		await this.#models.adoptDefaultModel(provider);
	}

	/** Prompt templates */
	getPlanModeState(): PlanModeState | undefined {
		return this.#planModeState;
	}

	/** Prewalk state, if armed and active */
	getPrewalkState(): Prewalk | undefined {
		return this.#prewalk.state;
	}

	/** Whether the session was started with `--plan-yolo`, which plans and approves on its own. */
	get planYoloConfigured(): boolean {
		return this.#prewalk.planYoloConfigured;
	}

	/** Lets a plan-mode turn end without `ask` or `propose` until the user's next turn, e.g. after a refused plan. */
	awaitUserBeforePlanDecision(): void {
		this.#planDecisionAwaitsUser = true;
	}

	setPlanModeState(state: PlanModeState | undefined): void {
		// Plan mode swaps the tool set it runs with: entering or leaving it folds the head.
		if ((state?.enabled === true) !== (this.#planModeState?.enabled === true)) {
			this.#forceHeadEvent();
			this.#planDecisionAwaitsUser = false;
		}
		this.#planModeState = state;
		if (state?.enabled) {
			this.#planReferenceSent = false;
			this.#planReferencePath = state.planFilePath;
			this.#planReferenceApproved = false;
		} else {
			this.#planModeReminderCount = 0;
			this.#planModeReminderAwaitingProgress = false;
			// Drop any unconsumed forced decision so a post-plan execution turn
			// does not inherit a stale `required` tool choice.
			this.#toolChoiceQueue.removeByLabel("plan-mode-decision");
			// The read-only rules stop applying; a stale copy left in history reads as
			// a live instruction and makes later turns refuse edits (#20375).
			this.#dropModeContext(PLAN_MODE_CONTEXT_MESSAGE_TYPE, "plan-mode-exit");
		}
	}

	getGoalModeState(): GoalModeState | undefined {
		return this.#goalModeState;
	}

	setGoalModeState(state: GoalModeState | undefined): void {
		this.#goalModeState = state;
	}

	getVibeModeState(): VibeModeState | undefined {
		return this.#vibeModeState;
	}

	setVibeModeState(state: VibeModeState | undefined): void {
		if ((state?.enabled === true) !== (this.#vibeModeState?.enabled === true)) this.#forceHeadEvent();
		this.#vibeModeState = state;
		if (state?.enabled) return;
		this.#dropModeContext(VIBE_MODE_CONTEXT_MESSAGE_TYPE, "vibe-mode-exit");
	}

	/** Current `/precise` mode state for this session, when enabled. */
	getPreciseModeState(): PreciseModeState | undefined {
		return this.#preciseModeState;
	}

	/** Enable or disable `/precise` mode on this session, resetting any in-flight correction count on exit. */
	setPreciseModeState(state: PreciseModeState | undefined): void {
		this.#preciseModeState = state;
		if (!state?.enabled) this.#recovery.resetPreciseCorrectionCount();
	}

	/**
	 * Removes a mode's transient directive from live history, the steering and
	 * follow-up queues, and pending next-turn messages once that mode ends. A
	 * history rewrite resets advisors and provider sessions under `reason`.
	 */
	#dropModeContext(customType: string, reason: string): void {
		const isModeContext = (message: AgentMessage): boolean =>
			message.role === "custom" && message.customType === customType;
		const messages = this.agent.state.messages;
		const filtered = messages.filter(message => !isModeContext(message));
		const historyChanged = filtered.length !== messages.length;
		if (historyChanged) this.agent.replaceMessages(filtered);

		const steering = this.agent.peekSteeringQueue();
		const followUp = this.agent.peekFollowUpQueue();
		const filteredSteering = steering.filter(message => !isModeContext(message));
		const filteredFollowUp = followUp.filter(message => !isModeContext(message));
		if (filteredSteering.length !== steering.length || filteredFollowUp.length !== followUp.length) {
			this.agent.replaceQueues(filteredSteering, filteredFollowUp, "pending");
			this.#reconcileQueuedMessageDrain();
		}
		this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(message => !isModeContext(message));

		if (!historyChanged) return;
		this.#advisors.resetAllRuntimes(reason);
		this.#closeCodexProviderSessionsForHistoryRewrite();
	}

	#assertVibeSessionTransitionAllowed(action: string): void {
		if (this.#vibeModeState?.enabled) {
			throw new Error(`Cannot ${action} while vibe mode is active. Exit vibe mode first.`);
		}
	}

	/**
	 * True while a turn, user bash/eval, compaction, or retry could still write
	 * into the transcript, so a snapshot of it would miss or split that work.
	 */
	get isBusyForSnapshot(): boolean {
		return (
			this.isStreaming ||
			this.isBashRunning ||
			this.isEvalRunning ||
			this.isCompacting ||
			this.isBackgroundCompacting ||
			this.isRetrying
		);
	}

	#assertIdleForSnapshot(action: string): void {
		if (this.isBusyForSnapshot) throw new SessionBusyError(action);
	}

	get goalRuntime(): GoalRuntime {
		return this.#goalRuntime;
	}

	markPlanReferenceSent(): void {
		this.#planReferenceSent = true;
	}

	/** Marks a reviewed plan as approved so later prompts may reference it. */
	setPlanReferencePath(path: string): void {
		this.#planReferencePath = path;
		this.#planReferenceApproved = true;
	}

	getPlanReferencePath(): string {
		return this.#planReferencePath;
	}

	get clientBridge(): ClientBridge | undefined {
		return this.#clientBridge;
	}

	setClientBridge(bridge: ClientBridge | undefined): void {
		this.#clientBridge = bridge;
		if (this.#extensionRunner) {
			this.#extensionRunner.acpToolApprovals = bridge && createAcpToolApprovals(this.#sessionToolsHost, bridge);
		}
		this.#tools.refreshAcpPermissionGates();
	}

	#clearCheckpointRuntimeState(): void {
		this.#checkpointState = undefined;
		this.#pendingRewindReport = undefined;
		this.#lastCompletedRewind = undefined;
		this.#rewoundToolResultIds.clear();
	}

	/** Drop mutable tool decisions and directives owned by the previous logical session. */
	#clearSessionScopedToolState(options?: { readonly sameSession?: boolean }): void {
		this.agent.clearDeferredToolDirectives();
		this.#toolChoiceQueue.clear();
		this.#tools.clearAcpPermissionDecisions();
		this.#tools.resetAnnouncedMounts();
		this.#tools.clearEvalPreludeCalls();
		// Extension skill hides belong to the session id: a reload of the same session keeps them.
		if (options?.sameSession !== true) this.#tools.clearHiddenSkills();
		// A `/new`, session switch, or tree navigation reuses tool-call ids, so a
		// still-cached background-task snapshot from the old conversation must not
		// survive to be replayed by a focus rebuild in the reset session (#10447).
		this.#activeToolExecutionUpdates.clear();
		this.#runningJobCalls.clear();
	}

	/**
	 * Rebuild checkpoint/rewind runtime state from the current branch. Handles two
	 * cases surfaced by session resume, `switchSession()` reloading the same file,
	 * and tree navigation:
	 *   - The branch's most recent checkpoint has already been rewound → restore
	 *     `#lastCompletedRewind` so a repeat `rewind` call receives the
	 *     "checkpoint already completed" recovery guidance.
	 *   - The branch's most recent checkpoint has NOT been rewound (e.g. the run
	 *     was aborted between `checkpoint` and `rewind`) → restore
	 *     `#checkpointState` so the next `rewind` call can complete the
	 *     checkpoint instead of failing with "No active checkpoint".
	 */
	#rehydrateCheckpointRewindState(): void {
		this.#clearCheckpointRuntimeState();
		let completed: CompletedRewindState | undefined;
		let pending: { entryId: string; startedAt: string; messageCount: number } | undefined;
		let messageCount = 0;
		const branch = this.sessionManager.getBranchView();
		// /clear cancels checkpoints as well as clearing messages, including on resume.
		const start = branch.findLastIndex(entry => entry.type === "reset_boundary") + 1;
		for (let i = start; i < branch.length; i++) {
			const entry = branch[i]!;
			if (entry.type === "message") messageCount++;
			if (isSuccessfulCheckpointEntry(entry)) {
				completed = undefined;
				pending = {
					entryId: entry.id,
					startedAt: checkpointStartedAtFromEntry(entry) ?? entry.timestamp,
					messageCount,
				};
				continue;
			}
			const completedFromEntry = completedRewindFromEntry(entry);
			if (completedFromEntry) {
				completed = completedFromEntry;
				pending = undefined;
			}
		}
		if (pending) {
			this.#checkpointState = {
				checkpointEntryId: pending.entryId,
				startedAt: pending.startedAt,
				checkpointMessageCount: pending.messageCount,
			};
			return;
		}
		this.#lastCompletedRewind = completed;
	}

	getCheckpointState(): CheckpointState | undefined {
		return this.#checkpointState;
	}

	getLastCompletedRewind(): CompletedRewindState | undefined {
		return this.#lastCompletedRewind;
	}

	setCheckpointState(state: CheckpointState | undefined): void {
		this.#checkpointState = state;
		if (state) {
			this.#lastCompletedRewind = undefined;
		} else {
			this.#pendingRewindReport = undefined;
		}
	}

	/**
	 * Inject the plan mode context message into the conversation history.
	 */
	async sendPlanModeContext(options?: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" }): Promise<void> {
		const message = await this.#buildPlanModeMessage();
		if (!message) return;
		await this.sendCustomMessage(
			{
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
			},
			options ? { deliverAs: options.deliverAs } : undefined,
		);
	}

	async sendGoalModeContext(options?: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" }): Promise<void> {
		await this.#sendModeContextMessage(this.#buildGoalModeMessage(), options);
	}

	async sendVibeModeContext(options?: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" }): Promise<void> {
		await this.#sendModeContextMessage(this.#buildVibeModeMessage(), options);
	}

	/** Send a mode's context message with its attribution; nothing when the mode has none to send. */
	async #sendModeContextMessage(
		message: CustomMessage | null,
		options: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" } | undefined,
	): Promise<void> {
		if (!message) return;
		await this.sendCustomMessage(
			{
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
				attribution: message.attribution,
			},
			options ? { deliverAs: options.deliverAs } : undefined,
		);
	}

	resolveRoleModel(role: string): Model | undefined {
		return this.#models.resolveRoleModel(role);
	}

	/**
	 * Resolve a role to its model AND thinking level.
	 * Unlike resolveRoleModel(), this preserves the thinking level suffix
	 * from role configuration (e.g., "anthropic/claude-sonnet-4-5:xhigh").
	 */
	resolveRoleModelWithThinking(role: string): ResolvedModelRoleValue {
		return this.#models.resolveRoleModelWithThinking(role);
	}

	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this.#promptTemplates;
	}

	/** Replace file-based slash commands used for prompt expansion. */
	setSlashCommands(slashCommands: FileSlashCommand[]): void {
		this.#slashCommands = [...slashCommands];
	}
	/** File-based slash commands discovered at session construction (or last set). */
	get slashCommands(): ReadonlyArray<FileSlashCommand> {
		return this.#slashCommands;
	}

	/** Custom commands (TypeScript slash commands and MCP prompts) */
	get customCommands(): ReadonlyArray<LoadedCustomCommand> {
		if (this.#mcpPromptCommands.length === 0) return this.#customCommands;
		return [...this.#customCommands, ...this.#mcpPromptCommands];
	}

	/** MCP prompt commands only, for command-list metadata. */
	get mcpPromptCommands(): ReadonlyArray<LoadedCustomCommand> {
		return this.#mcpPromptCommands;
	}

	/** Update the MCP prompt commands list. Called when server prompts are (re)loaded. */
	setMCPPromptCommands(commands: LoadedCustomCommand[]): void {
		this.#mcpPromptCommands = commands;
		this.#notifyCommandMetadataChanged();
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	/**
	 * Build the approved-plan reference message re-injected after a history
	 * rewrite (new session, compaction, edit). Inlines the plan body so the
	 * executor need not re-read it; the durable `local://` path stays in the
	 * prompt as the recovery route when a compressor expires the inline copy.
	 * Returns null during plan mode, once already sent, or when no plan exists.
	 */
	async #buildPlanReferenceMessage(): Promise<CustomMessage | null> {
		if (this.#planModeState?.enabled) return null;
		if (this.#planReferenceSent) return null;
		// A draft exists before approval; its file path alone is not execution consent.
		if (!this.#planReferenceApproved) return null;

		const plan = await loadOverallPlanReference(this.#planReferencePath, this.#localProtocolOptions());
		if (!plan) return null;

		const content = prompt.render(planModeReferencePrompt, {
			planFilePath: plan.path,
			planContent: plan.content,
		});

		return {
			role: "custom",
			customType: "plan-mode-reference",
			content,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	#isScoutAvailable(): boolean {
		return this.#scoutAllowedBySpawnPolicy && !cfgTaskDisabledAgents.get(this.settings).includes("scout");
	}

	async #buildPlanModeMessage(): Promise<CustomMessage | null> {
		const state = this.#planModeState;
		if (!state?.enabled) return null;
		const sessionPlanUrl = "local://PLAN.md";
		const planPathOptions = { localProtocolOptions: this.#localProtocolOptions(), cwd: this.sessionManager.getCwd() };
		const resolvedPlanPath = resolvePlanFilePath(state.planFilePath, planPathOptions);
		const resolvedSessionPlan = resolvePlanFilePath(sessionPlanUrl, planPathOptions);
		const displayPlanPath =
			InternalUrlRouter.instance().canHandle(state.planFilePath) || resolvedPlanPath !== resolvedSessionPlan
				? state.planFilePath
				: sessionPlanUrl;

		const planExists = fs.existsSync(resolvedPlanPath);
		// Capability gates, not the visible surface: mounted tool commands stay callable.
		const capableToolNames = this.getEnabledToolNames();
		const content = prompt.render(planModeActivePrompt, {
			planFilePath: displayPlanPath,
			planExists,
			askToolName: "ask",
			writeToolName: "write",
			bashToolName: "bash",
			proposeIsCommand: this.#tools.activeToolCommands !== undefined,
			editToolName: "edit",
			askAvailable: capableToolNames.includes("ask"),
			taskAvailable: capableToolNames.includes("task"),
			isHashlineEditMode: this.#resolveActiveEditMode() === "hashline",
			reentry: state.reentry ?? false,
			iterative: state.workflow === "iterative",
			scoutAvailable: this.#isScoutAvailable(),
		});

		return {
			role: "custom",
			customType: PLAN_MODE_CONTEXT_MESSAGE_TYPE,
			content,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	#buildGoalModeMessage(): CustomMessage | null {
		const content = this.#goalRuntime.buildActivePrompt();
		if (!content) return null;
		const todoContext = this.#buildGoalTodoContext();
		const document = prompt.doc(goalModeContextPrompt, {});
		document.block("goalContext").append(content);
		if (todoContext) document.block("todoContext").append(todoContext);
		return {
			role: "custom",
			customType: "goal-mode-context",
			content: document.render(),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	#buildVibeModeMessage(): CustomMessage | null {
		if (!this.#vibeModeState?.enabled) return null;
		return {
			role: "custom",
			customType: VIBE_MODE_CONTEXT_MESSAGE_TYPE,
			content: prompt.render(vibeModeActivePrompt, {
				todoAvailable: this.getActiveToolNames().includes("todo"),
			}),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	#sanitizeGoalTodoText(text: string): string {
		return escapeXmlText(text)
			.replace(/\r\n/g, "\\n")
			.replace(/\r/g, "\\r")
			.replace(/\n/g, "\\n")
			.replace(/\t/g, "\\t")
			.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
	}

	#buildGoalTodoContext(): string | undefined {
		if (!cfgTodoEnabled.get(this.settings)) return undefined;
		const canCallTodoTool = this.getActiveToolNames().includes("todo");
		if (!canCallTodoTool) return undefined;
		const phases = this.getTodoPhases().filter(phase => phase.tasks.length > 0);
		if (phases.length === 0) return undefined;

		let total = 0;
		let closed = 0;
		let open = 0;
		const promptPhases = phases.map(phase => ({
			name: this.#sanitizeGoalTodoText(phase.name),
			tasks: phase.tasks.map(task => {
				total++;
				if (task.status === "completed" || task.status === "abandoned") {
					closed++;
				} else {
					open++;
				}
				return { content: this.#sanitizeGoalTodoText(task.content), status: task.status };
			}),
		}));

		return prompt.render(goalTodoContextPrompt, {
			closed: String(closed),
			open: String(open),
			phases: promptPhases,
			total: String(total),
		});
	}

	#normalizeImagesForModel(images: ImageContent[] | undefined): Promise<ImageContent[] | undefined> {
		return normalizeModelContextImages(images, {
			model: this.model,
			autoResize: !cfgImagesNoAutoResize.get(this.settings),
		});
	}

	/**
	 * Emit source paths for file-backed attachments (path-pasted/drag-and-dropped
	 * images, clipboard images committed to the session artifact directory, video
	 * contact-sheet previews) as hidden user context. The visible message
	 * deliberately contains only its `[Image #N]`/`[Video #N]` marker and the
	 * attachment itself, while the agent gets the path required to act on the file
	 * (e.g. `read`, uploads, or video frame subselectors) without exposing the
	 * user's filesystem layout in the TUI. Attachments without a file on disk are
	 * skipped — no path is invented for them.
	 */
	#syncBranchRegistries(): void {
		this.#modelMentions.syncFromBranch();
		this.#atomRefs.syncFromBranch(this.sessionManager.getBranch());
	}

	async #ensureKeptVideoFiles(images: readonly ImageContent[] | undefined): Promise<ImageContent[] | undefined> {
		if (!images?.length) return images ? [...images] : undefined;
		let changed = false;
		const out = await Promise.all(
			images.map(async image => {
				const source = imageAttachmentSource(image);
				if (!source || source.kind !== "video" || source.keptPath) return image;
				const kept = await persistSessionMediaFile(source.path, "video", this.sessionManager);
				if (!kept) return image;
				changed = true;
				return tagImageAttachmentSource(image, source.path, "video", {
					keptPath: kept.url,
					videoId: source.videoId,
				});
			}),
		);
		return changed ? out : [...images];
	}

	#createAttachmentSourceNotices(
		images: readonly ImageContent[] | undefined,
		timestamp: number,
		imageRefs?: readonly number[],
		audios?: readonly AudioContent[],
		audioRefs?: readonly number[],
	): CustomMessage[] {
		const notices: CustomMessage[] = [];
		if (images?.length) {
			for (let index = 0; index < images.length; index++) {
				const notice = renderAttachmentSourceNotice(images[index]!, index + 1, { ref: imageRefs?.[index] });
				if (!notice) continue;
				notices.push({
					role: "custom",
					customType: notice.customType,
					content: notice.content,
					details: notice.details,
					display: false,
					attribution: "user",
					timestamp,
				});
			}
		}
		if (audios?.length) {
			for (let index = 0; index < audios.length; index++) {
				const notice = renderAudioAttachmentSourceNotice(audios[index]!, index + 1, { ref: audioRefs?.[index] });
				if (!notice) continue;
				notices.push({
					role: "custom",
					customType: notice.customType,
					content: notice.content,
					details: notice.details,
					display: false,
					attribution: "user",
					timestamp,
				});
			}
		}
		return notices;
	}

	#normalizeAgentMessageImages<T extends AgentMessage>(message: T, autoResize = true): Promise<T> {
		return this.#providerBoundary.normalizeAgentMessageImages(message, autoResize);
	}

	#magicKeywordEnabled(keyword: MagicKeywordId): boolean {
		return cfgMagicKeywordsEnabled.get(this.settings) && cfgMagicKeyword[keyword].get(this.settings);
	}

	#createMagicKeywordNotices(text: string): CustomMessage[] {
		const timestamp = Date.now();
		const turnBudget = parseTurnBudget(text);
		this.sessionManager.beginTurnBudget(turnBudget?.total ?? null, turnBudget?.hard ?? false);
		const keywordNotices: CustomMessage[] = [];
		let context: MagicKeywordContext | undefined;
		for (const keyword of MAGIC_KEYWORDS) {
			if (!this.#magicKeywordEnabled(keyword.id) || !containsMagicKeyword(text, keyword.word)) continue;
			context ??= {
				tools: this.getEnabledToolNames(),
				scoutAvailable: this.#isScoutAvailable(),
				evalTools: cfgEvalToolsEnabled.get(this.settings),
				py: cfgEvalPy.get(this.settings),
				js: cfgEvalJs.get(this.settings),
				freshAgents: cfgEvalWorkpoolFreshAgents.get(this.settings),
				perCallModel: perCallModelEnabled(this.settings, "eval"),
			};
			// A notice whose contract needs an inactive tool would demand an
			// unavailable capability; skip it rather than mislead the model.
			const tools = context.tools;
			if (!keyword.requires.every(tool => tools.includes(tool))) continue;
			keywordNotices.push({
				role: "custom",
				customType: `${keyword.id}-notice`,
				content: keyword.notice(context),
				display: false,
				attribution: "user",
				timestamp,
			});
		}
		return keywordNotices;
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 *
	 * Returns `false` when a local command consumes the prompt or a refusal hold
	 * keeps it for a later explicit request. Neither starts a turn for this prompt.
	 * Returns `true` when the prompt was forwarded to the agent — either directly
	 * or queued as a steer/follow-up. UI and turn-lifecycle callers use this to
	 * know whether to expect an `agent_end` event.
	 *
	 * A prompt dropped before dispatch also resolves `true` unless `throwOnDrop`
	 * is set. RPC sets it and reports the drop from the {@link PromptDroppedError}
	 * rejection.
	 */
	async prompt(text: string, options?: PromptOptions): Promise<boolean> {
		if (this.#collabReplica) throw new CollabReplicaTurnError();
		return this.#promptWithAuthority(text, options, this.#entryAuthority("prompt", options), this.#hold.stamp());
	}

	/**
	 * {@link prompt} with the authority its entry decided ({@link #entryAuthority}) and the refusal generation stamped
	 * there ({@link RefusalHold.stamp}).
	 */
	async #promptWithAuthority(
		text: string,
		options: PromptOptions | undefined,
		authority: InputAuthority | undefined,
		entryGeneration: number,
	): Promise<boolean> {
		if (this.#refusalKeepsInput(authority)) {
			this.#rejectQueuedExtensionCommands(options?.followUps);
			return this.#admitSubmission(() => this.#keepPromptForExplicitRequest(text, options));
		}
		return this.#admitSubmission(() => this.#prompt(text, options, authority, entryGeneration));
	}

	/**
	 * Whether input waits for the next explicit request: after a refused run, input without authority keeps no model
	 * call of its own. Scheduled continuations, IRC wakes and job results decide at their run start instead.
	 */
	#refusalKeepsInput(authority: InputAuthority | undefined): boolean {
		return authority === undefined && this.#refusalInForce();
	}

	/**
	 * Keep a prompt for the next explicit request in the form its own dispatch gives it ({@link #dispatchPrompt}): its
	 * command runs now, as without a hold, and the text it leaves to send is kept with the same expansion, derived
	 * notices and role, queued as a follow-up with the prompt's own follow-ups behind it. Resolves as the dispatch does:
	 * `false` for a prompt kept or handled by its command, `true` for one dropped without `throwOnDrop`.
	 */
	async #keepPromptForExplicitRequest(text: string, options: PromptOptions | undefined): Promise<boolean> {
		const timestamp = options?.submittedAt ?? Date.now();
		const followUps = this.#createPromptFollowUps(options?.followUps, undefined, this.#hold.stamp());
		try {
			if (followUps) await this.#preparePromptFollowUps(followUps);
			const commandText = await this.#runPromptCommand(text, options, followUps, undefined);
			if (commandText !== undefined) {
				const expanded = this.#expandPrompt(commandText, text, options);
				const input = await this.#prepareUserInput(
					expanded.text,
					expanded.richText,
					!options?.synthetic && options?.attribution !== "agent",
					{ images: options?.images, audios: options?.audios },
				);
				const keywordNotices = options?.synthetic ? [] : this.#createMagicKeywordNotices(input.model);
				const agentNotice = options?.synthetic
					? undefined
					: this.#takeQueuedSessionAgentNotice(input.model, "followUp");
				const kept = await this.#keepForExplicitRequest(input.model, options?.images, "followUp", {
					timestamp,
					attribution: options?.attribution ?? (options?.synthetic ? "agent" : "user"),
					prependMessages: agentNotice ? [...keywordNotices, agentNotice] : keywordNotices,
					rawText: text,
					audios: options?.audios,
					preparedInput: input,
					synthetic: options?.synthetic,
					userInitiated: options?.userInitiated,
					onPromptQueued: options?.onPromptQueued,
				});
				if (!kept) {
					this.#reportDroppedPrompt(text, options, followUps);
					if (options?.throwOnDrop) throw new PromptDroppedError();
					return true;
				}
				followUps?.release();
			}
			// What the command sent and the follow-ups it released have no authority: they wait with the held input.
			this.#withholdUnauthorizedQueuedInput();
			return false;
		} catch (error) {
			// Setup threw before the prompt was kept: its follow-ups go back with it.
			if (followUps?.held) this.#reportDroppedPrompt(text, options, followUps);
			throw error;
		}
	}

	/**
	 * Queue input as {@link #queueUserMessage} does, withheld until an explicit request releases it and its run delivers
	 * it. Returns false when the input was dropped instead (its session changed while it was prepared).
	 */
	async #keepForExplicitRequest(
		text: string,
		images: ImageContent[] | undefined,
		mode: "steer" | "followUp",
		options: {
			timestamp?: number;
			attribution?: MessageAttribution;
			prependMessages?: readonly CustomMessage[];
			rawText: string;
			audios?: AudioContent[];
			preparedInput?: PreparedUserInput;
			preprocessed?: { images?: ImageContent[] };
			synthetic?: boolean;
			userInitiated?: boolean;
			onPromptQueued?: (queued: readonly AgentMessage[]) => void;
		},
	): Promise<boolean> {
		return this.#queueUserMessage(text, images, mode, {
			...options,
			authority: undefined,
			entryGeneration: this.#hold.stamp(),
			skipIdleDrain: true,
			onPromptQueued: queued => {
				this.agent.withholdSessionQueuedMessages(queued, this.#hold.generation);
				options.onPromptQueued?.(queued);
			},
		});
	}

	/**
	 * Resume the agent for the operator's `.`/`c` continue shortcut. A running turn
	 * is interrupted first, as Esc would, so the continuation starts from the
	 * current state (e.g. a model picked mid-turn); input queued behind that turn
	 * continues the run in place of the directive. A prompt the model has not
	 * answered yet (an interrupt before any output) runs again as is: a continue
	 * directive would add nothing. Otherwise the hidden manual-continue directive
	 * asks the model to pick its work back up. A conversation with neither a user
	 * turn nor a compaction/branch summary of earlier ones cannot be continued.
	 * `onAdmitted` fires once a continue directive claims the session; a resume that
	 * schedules the continuation or hands the run to queued input returns without
	 * calling it, once that is under way.
	 *
	 * @throws {AgentBusyError} when another turn claims the session between the interrupt and the continuation.
	 * @throws {Error} when there is no conversation to resume.
	 */
	async resume(options?: { onAdmitted?: () => void }): Promise<void> {
		while (this.#projectMoveInput) await this.#projectMoveInput.promise;
		const onAdmitted = options?.onAdmitted;
		// The resume is an explicit request, stamped here before any await.
		const entryGeneration = this.#hold.stamp();
		if (!this.isStreaming) return this.#resumeIdle(onAdmitted, entryGeneration);
		// waitForIdle() reads a pending unwind as busy. Hold one from the interrupt
		// until the continuation is live, so a host driving this session to a result
		// (the subagent executor) never mistakes the gap for the end of the run.
		const handoff = Promise.withResolvers<void>();
		this.#abortUnwinds.add(handoff.promise);
		const release = (): void => {
			if (this.#abortUnwinds.delete(handoff.promise)) handoff.resolve();
		};
		try {
			// Input on its way into the next request counts here: the abort requeues it, and its
			// own drain must resume the run with it rather than a second continuation racing it.
			const queued =
				this.hasInterruptibleInput || this.agent.peekDeliveringMessages().some(isDisplayableQueuedMessage);
			// Interrupt-and-send: the queued input is the resume's own, whatever it is. It carries the resume's authority
			// and stamp to the request that sends it.
			if (queued) {
				this.#allowQueuedMessageDrainRetry();
				const sent = [
					...this.agent.peekDeliveringMessages(),
					...this.agent.peekSteeringQueue(),
					...this.agent.peekFollowUpQueue(),
				];
				for (const message of sent) this.#authorizedInput.add(message);
				this.#hold.enqueue(sent, "explicit", entryGeneration);
			}
			await this.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: queued, detachTools: queued });
			// The abort's own drain resumes the run with the queued input; with only held input queued and no run on its
			// way, the resume's own continuation goes first and the held input after it.
			if (
				queued &&
				(this.agent.hasDeliverableQueuedMessages() || this.isStreaming || this.#pendingAgentContinueCount > 0)
			) {
				return;
			}
			await this.#resumeIdle(() => {
				onAdmitted?.();
				void this.#waitForPromptDispatchLive().then(release);
			}, entryGeneration);
		} finally {
			release();
		}
	}

	/**
	 * {@link resume} on an idle session. `onAdmitted` fires once the directive
	 * prompt claims the session; the bare resume schedules its continuation
	 * before returning.
	 */
	async #resumeIdle(onAdmitted: (() => void) | undefined, entryGeneration: number): Promise<void> {
		const prompt = this.#recovery.prepareResume();
		if (!prompt) {
			// A handoff or full compaction can leave only the summary: it carries the
			// summarized requests, so it is a conversation the directive can resume.
			const resumable = this.agent.state.messages.some(
				message =>
					isUserAuthoredMessage(message) ||
					message.role === "compactionSummary" ||
					message.role === "branchSummary",
			);
			if (!resumable) {
				throw new Error("Nothing to resume");
			}
			await this.#promptWithAuthority(
				manualContinuePrompt,
				{
					synthetic: true,
					userInitiated: true,
					origin: "outside",
					expandPromptTemplates: false,
					onPromptAdmitted: onAdmitted,
				},
				"explicit",
				entryGeneration,
			);
			return;
		}
		this.#noteUserTurn();
		this.#todo.resetCycle();
		this.#resetPromptMaintenanceState();
		// The operator's continue is a later explicit request: its run takes input a refused request left withheld.
		this.#allowQueuedMessageDrainRetry();
		this.#scheduleAgentContinue({
			source: "manual-continue",
			turnRecords: [prompt],
			explicit: true,
			release: entryGeneration,
		});
	}

	/**
	 * A user turn (typed prompt or `.`/`c` continue) re-enables advisor auto-resume
	 * that a prior user interrupt suppressed and resets plan-mode reminder state.
	 */
	#noteUserTurn(): void {
		this.#advisors.autoResumeSuppressed = false;
		this.#planModeReminderCount = 0;
		this.#planModeReminderAwaitingProgress = false;
		this.#planDecisionAwaitsUser = false;
		// A user turn owns the next decision; drop a queued forced choice from
		// a reminder continuation this prompt just preempted.
		this.#toolChoiceQueue.removeByLabel("plan-mode-decision");
	}

	async #prompt(
		text: string,
		options: PromptOptions | undefined,
		authority: InputAuthority | undefined,
		entryGeneration: number,
	): Promise<boolean> {
		// Stamp the operator's submission instant before ANY async preprocessing —
		// command execution, image normalization, vision-model description — so the
		// prompt→yield delta includes the whole wait, whatever path the prompt takes.
		const submittedAt = options?.submittedAt ?? Date.now();
		// Client-ownership reservation: claimed before the first await so a
		// steer landing anywhere in dispatch preprocessing (maintenance wait,
		// command expansion, image normalization) parks instead of being
		// declined — before this, the claim first appeared in
		// #promptWithMessage, past those awaits. Released when the dispatched
		// turn settles (this bracket spans dispatch + run, matching
		// #promptWithMessage's awaited lifetime) or on every path that never
		// starts a turn. The epoch guard keeps an aborted prompt's finally
		// from eating a later prompt's claim after #resetInFlight zeroed the
		// count.
		const claimEpoch = this.#inFlightEpoch;
		this.#clientPromptInFlightCount++;
		const followUps = this.#createPromptFollowUps(options?.followUps, authority, entryGeneration);
		try {
			this.#rejectQueuedExtensionCommands(options?.followUps);
			if (followUps) await this.#preparePromptFollowUps(followUps);
			// Blocking compaction rewrites history before the next prompt. A prompt
			// parked by a manual pass supersedes its interrupted-turn resume only if
			// it claims the session.
			// Locally handled commands and failed dispatches release that claim.
			const release = await this.#maintenance.waitForMaintenanceCleanup();
			const outcome: PromptDispatchOutcome = { sessionClaimed: false };
			if (!release) {
				return await this.#dispatchPrompt(
					text,
					options,
					submittedAt,
					outcome,
					followUps,
					authority,
					entryGeneration,
				);
			}
			try {
				return await this.#dispatchPrompt(
					text,
					options,
					submittedAt,
					outcome,
					followUps,
					authority,
					entryGeneration,
				);
			} finally {
				release(outcome.sessionClaimed);
			}
		} catch (error) {
			// Setup threw before the prompt went live: its follow-ups go back with it.
			if (followUps?.held) this.#reportDroppedPrompt(text, options, followUps);
			throw error;
		} finally {
			if (claimEpoch === this.#inFlightEpoch) {
				this.#clientPromptInFlightCount = Math.max(0, this.#clientPromptInFlightCount - 1);
				// Dropped after the settle wake inside #endInFlight (this
				// frame settles after #promptWithMessage returns): wake the
				// parked steers again so they re-check against zero and
				// refuse (keeping their content) instead of admitting after
				// settle, mirroring #resetInFlight's wake.
				if (this.#clientPromptInFlightCount === 0) {
					this.#clientRunClaimed = false;
					this.#wakeDispatchLiveWaiters();
				}
			}
		}
	}

	/** Recognize explicit user shortcuts without granting permissions to strings inside a collapsed paste. */
	#parseUserAtoms(rich: RichText): readonly RichTextPart[] {
		const options = {
			resolveSecret: () => this.#secrets.enabled,
			resolveModel: (selector: string) => this.#modelMentions.resolve(selector),
			resolveSkill: (name: string) => this.skills.find(skill => skill.name === name)?.filePath,
			mentionHost: this.mentionHost,
		};
		return flattenRichText(
			flattenRichText(rich).map(part => (typeof part === "string" ? parseTypedRichText(part, options) : part)),
		);
	}

	async #authorizeSecrets(rich: RichText, sessionId: string): Promise<readonly RichTextPart[]> {
		const parts: RichTextPart[] = [];
		for (const part of flattenRichText(rich)) {
			if (typeof part === "string") {
				parts.push(part);
			} else if (part.type === "paste") {
				parts.push({ ...part, content: await this.#authorizeSecrets(part.content, sessionId) });
			} else if (part.type === "secret" && part.id) {
				if (part.ephemeral) {
					const active = this.#secrets.atom(part.id);
					parts.push(active?.ephemeral ? active : { type: "secret", id: "", n: part.n, ephemeral: true });
				} else {
					const active = sessionId === this.sessionId ? await this.activateNamedSecret(part.id) : undefined;
					parts.push(active ?? `@s:${part.id}`);
				}
			} else {
				parts.push(part);
			}
		}
		return parts;
	}

	/**
	 * Register the user's model mentions as task agents and switch on the eval preludes they mention
	 * (`help://eval/computer`); a mention this session cannot honor goes back to plain text.
	 */
	#authorizeMentions(rich: RichText, sessionId: string): readonly RichTextPart[] {
		return flattenRichText(rich).map(part => {
			if (typeof part === "string") return part;
			if (part.type === "paste") return { ...part, content: this.#authorizeMentions(part.content, sessionId) };
			if (part.type === "mention") {
				const prelude = mentionedPrelude(part.url);
				return !prelude || (sessionId === this.sessionId && this.#switchOnMentionedPrelude(prelude))
					? part
					: part.url;
			}
			if (part.type !== "model") return part;
			const mention = sessionId === this.sessionId ? this.#modelMentions.register(part.selector) : undefined;
			return mention
				? { type: "model", selector: mention.selector, name: mention.name, agent: mention.agent }
				: `^${part.selector}`;
		});
	}

	/** Switch `prelude` on for this session, telling the user when that changed it or could not. */
	#switchOnMentionedPrelude(prelude: MentionablePrelude): boolean {
		if (this.getEvalPreludes().some(definition => definition.name === prelude.name)) return true;
		if (!switchPrelude(this, prelude, true)) {
			this.emitNotice("warning", `${prelude.label} is unavailable in this session.`);
			return false;
		}
		this.emitNotice("info", `${prelude.label} enabled for this session.`);
		return true;
	}

	/**
	 * Expand `text` — typed as `richText` describes, or a command's rewrite of it — keeping the atoms
	 * the user chose explicitly: they are masked so the expansion cannot mangle or re-resolve them.
	 * Text that `expand` leaves as typed keeps its whole document.
	 */
	#expandKeepingAtoms(
		text: string,
		typed: string,
		richText: readonly RichTextPart[] | undefined,
		expand: (text: string) => string,
	): { text: string; richText: readonly RichTextPart[] | undefined } {
		if (richText === undefined) return { text: expand(text), richText: undefined };
		// Commands and templates only expand `/…` text; a typed prompt has nothing to rewrite.
		if (text === typed && !text.startsWith("/")) return { text, richText };
		// The command name stays visible to the expander; only its arguments are masked.
		const argsStart = text.startsWith("/") ? text.indexOf(" ") : 0;
		const masked = argsStart === -1 ? undefined : maskAtoms(text, richText, argsStart);
		const input = masked?.text ?? text;
		const expanded = expand(input);
		if (expanded === input && text === typed) return { text, richText };
		if (!masked) return { text: expanded, richText: undefined };
		const parts = unmaskAtoms(expanded, masked.atoms);
		return { text: richTextToLlmText(parts), richText: parts };
	}

	/** `text` expanded as a prompt's own dispatch expands it: file-based slash commands, then prompt templates. */
	#expandPrompt(
		text: string,
		typed: string,
		options: PromptOptions | undefined,
	): { text: string; richText: readonly RichTextPart[] | undefined } {
		return this.#expandKeepingAtoms(text, typed, options?.synthetic ? undefined : options?.richText, value => {
			if (options?.expandPromptTemplates === false) return value;
			const command = value.startsWith("/") ? expandSlashCommand(value, this.#slashCommands) : value;
			return expandPromptTemplate(command, [...this.#promptTemplates]);
		});
	}

	/**
	 * A prompt's command step, run the same way whether or not a refusal holds the prompt: a subagent built-in, an
	 * extension or a custom TS command named by `text` runs as local code, and anything it sends passes its own hold
	 * check. Returns undefined when the command consumed the prompt (its follow-ups released, or handed back with it
	 * when the command failed), else the text the prompt sends: a custom command's rewrite, or `text`.
	 */
	async #runPromptCommand(
		text: string,
		options: PromptOptions | undefined,
		followUps: PromptFollowUps | undefined,
		authority: InputAuthority | undefined,
	): Promise<string | undefined> {
		if (options?.expandPromptTemplates === false || !text.startsWith("/")) return text;
		// A subagent owns a local command surface: a user-authored slash command runs
		// against its own session (output lands in its transcript) instead of being
		// sent to the model. Agent-attributed prompts (the task executor's assignment
		// and yield reminders), synthetic turns, and `runCommands: false` callers are
		// excluded — none of them are the subagent's own command.
		if (
			this.#agentKind === "sub" &&
			options?.runCommands !== false &&
			!options?.synthetic &&
			options?.attribution !== "agent" &&
			(await this.#tryExecuteSubagentBuiltinCommand(text))
		) {
			followUps?.release();
			return undefined;
		}
		if (options?.runCommands === false) return text;
		// Extension commands run first, even during streaming.
		const command = await this.#tryExecuteExtensionCommand(text, options?.onPromptAdmitted, authority !== undefined);
		if (command) {
			// Queued only now, so whatever the command sent runs before them. A failed
			// command hands them back with itself instead of letting them run without it.
			if (command === "ran") followUps?.release();
			else if (followUps) this.#reportDroppedPrompt(text, options, followUps);
			return undefined;
		}
		const customResult = await this.#tryExecuteCustomCommand(text, authority !== undefined);
		if (customResult === "") {
			followUps?.release();
			return undefined;
		}
		return customResult ?? text;
	}

	async #prepareUserInput(
		text: string,
		document: RichText | undefined,
		user: boolean,
		options?: { deferMentions?: boolean; images?: readonly ImageContent[]; audios?: readonly AudioContent[] },
	) {
		const sessionId = this.sessionId;
		let parts = user ? this.#parseUserAtoms(document ?? text) : flattenRichText(document ?? text);
		if (user) parts = expandUnwrappedPastes(parts);
		if (
			user &&
			this.#secrets.enabled &&
			parts.some(part => typeof part !== "string" && (part.type === "secret" || part.type === "paste"))
		) {
			parts = await this.#authorizeSecrets(parts, sessionId);
		}
		const obfuscator = this.#obfuscator;
		if (obfuscator?.obfuscates()) parts = obfuscateRichText(parts, obfuscator);
		if (user && !options?.deferMentions) parts = this.#authorizeMentions(parts, sessionId);
		const hasRichText = document !== undefined || parts.some(part => typeof part !== "string");
		let richText: readonly RichTextPart[] | undefined = hasRichText ? parts : undefined;
		let imageRefs: number[] | undefined;
		let audioRefs: number[] | undefined;
		if (user && !options?.deferMentions && sessionId === this.sessionId) {
			const bound = this.#atomRefs.bindSubmission(richText, options?.images, options?.audios);
			richText = bound.richText;
			imageRefs = bound.imageRefs;
			audioRefs = bound.audioRefs;
		}
		const display = richTextToPlainCopy(richText ?? parts);
		return {
			richText,
			display,
			imageRefs,
			audioRefs,
			model: richText ? richTextToLlmText(richText, { obfuscator }) : display,
		};
	}

	async #dispatchPrompt(
		text: string,
		options: PromptOptions | undefined,
		submittedAt: number,
		outcome: PromptDispatchOutcome,
		followUps: PromptFollowUps | undefined,
		authority: InputAuthority | undefined,
		entryGeneration: number,
	): Promise<boolean> {
		// Slash/custom-command handling below rewrites `text`; keep the original
		// so a dropped prompt is handed back exactly as the user typed it.
		const typedText = text;
		// A prompt that lands on a queue reaches the agent there: its follow-ups queue right behind it.
		const onPromptQueuedAdmitted = followUps
			? () => {
					followUps.release();
					options?.onPromptAdmitted?.();
				}
			: options?.onPromptAdmitted;
		const commandText = await this.#runPromptCommand(text, options, followUps, authority);
		if (commandText === undefined) return false;
		text = commandText;

		// File-based slash commands (markdown files from commands/ directories), only while the text
		// still starts with "/" (not transformed away by a custom command), then prompt templates.
		const expanded = this.#expandPrompt(text, typedText, options);
		const preflightGeneration = this.#promptGeneration;
		const input = await this.#prepareUserInput(
			expanded.text,
			expanded.richText,
			!options?.synthetic && options?.attribution !== "agent",
			{ images: options?.images, audios: options?.audios },
		);
		if (this.#promptGeneration !== preflightGeneration) {
			this.#reportDroppedPrompt(typedText, options, followUps);
			if (options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}
		const expandedText = input.model;

		// Magic keywords (see modes/magic-keywords.ts): append hidden system notices after the
		// user's message that steer this turn. User-authored prompts only — synthetic /
		// agent-initiated turns never trigger them.
		const keywordNotices = options?.synthetic ? [] : this.#createMagicKeywordNotices(expandedText);

		// A turn the agent started on its own (an IRC wake, a background delivery, a continuation)
		// does not make a prompt that asked for a turn of its own busy: it takes the next turn.
		if (!options?.streamingBehavior) await this.#waitOutAgentStartedRuns();

		// A `^` mention in a non-synthetic prompt mints a new alias. The hidden
		// session-agent notice (which tells the model about the alias) must ride
		// with the message via prependMessages — not as a separate steer — so the
		// model sees both in the same turn (#14093). A queued prompt announces only
		// the aliases it references and nothing queued ahead of it announces.
		const sessionAgentNotice = options?.synthetic
			? undefined
			: this.isStreaming
				? this.#takeQueuedSessionAgentNotice(expandedText, options?.streamingBehavior)
				: this.#tools.takeSessionAgentNotice();
		const prependNotices = sessionAgentNotice ? [...keywordNotices, sessionAgentNotice] : keywordNotices;

		// Agent-initiated synthetic prompts (auto-continue, plan, reminders) are not user turns.
		if (options?.userInitiated ?? !options?.synthetic) this.#noteUserTurn();
		const promptAttribution = options?.attribution ?? (options?.synthetic ? "agent" : "user");

		// If streaming, queue via steer()/followUp()/aside based on option
		if (this.isStreaming) {
			const streamingBehavior = options?.streamingBehavior;
			if (!streamingBehavior) {
				// Busy because another client prompt is in flight (agent-started runs were waited
				// out above). Its live turn holds the session; its setup claims nothing yet.
				outcome.sessionClaimed = this.agent.state.isStreaming;
				throw new AgentBusyError();
			}

			// abort() can land while the images are prepared; the message is then
			// dropped instead of queued (same contract as the idle drop below).
			const queueGeneration = this.#promptGeneration;
			const queued = await this.#queueUserMessage(expandedText, options?.images, streamingBehavior, {
				timestamp: submittedAt,
				attribution: promptAttribution,
				prependMessages: prependNotices,
				rawText: typedText,
				audios: options?.audios,
				onPromptQueued: options?.onPromptQueued,
				onPromptAdmitted: onPromptQueuedAdmitted,
				preparedInput: input,
				promptGeneration: queueGeneration,
				authority,
				entryGeneration,
			});
			outcome.sessionClaimed = queued;
			if (!queued) this.#reportDroppedPrompt(typedText, options, followUps);
			if (!queued && options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}

		// Skip eager preludes when the user has already queued a directive
		const hasPendingUserDirective = this.#toolChoiceQueue.inspect().includes("user-force");
		const activeModel = this.agent.state.model;
		const externalThinkingToolChoice =
			!options?.synthetic &&
			!hasPendingUserDirective &&
			cfgExternalThinking.get(this.settings) &&
			this.getEnabledToolNames().includes("think") &&
			supportsExternalThinking(activeModel)
				? buildNamedToolChoice("think", activeModel)
				: undefined;
		const eagerTodoPrelude =
			!options?.synthetic && !hasPendingUserDirective ? this.#todo.createEagerTodoPrelude(expandedText) : undefined;
		const eagerTaskPrelude =
			!options?.synthetic && !hasPendingUserDirective ? this.#todo.createEagerTaskPrelude(expandedText) : undefined;
		const imagesWithKeptVideos = await this.#ensureKeptVideoFiles(options?.images);
		const attachmentSourceNotices = this.#createAttachmentSourceNotices(
			imagesWithKeptVideos,
			submittedAt,
			input.imageRefs,
			options?.audios,
			input.audioRefs,
		);
		const normalizedImages = await this.#normalizeImagesForModel(imagesWithKeptVideos);

		const userContent: UserContentBlock[] = [
			{ type: "text", text: options?.synthetic ? expandedText : input.display },
		];
		if (normalizedImages?.length) {
			userContent.push(...normalizedImages);
		}
		if (options?.audios?.length) {
			userContent.push(...options.audios);
		}

		// An agent-started run may have begun during the awaits above.
		if (!options?.streamingBehavior) await this.#waitOutAgentStartedRuns();
		// abort() bumps #promptGeneration and can land while waiting or while image
		// normalization above is still in flight. #promptWithMessage below
		// captures its own generation fresh at entry, so it cannot see this race and
		// would dispatch a brand-new turn as if the abort never happened. Drop the
		// prompt here instead — same contract as #promptWithMessage's own
		// generation-race checks further down.
		if (this.#promptGeneration !== preflightGeneration) {
			outcome.sessionClaimed = false;
			this.#reportDroppedPrompt(typedText, options, followUps);
			if (options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}

		// A concurrent prompt() can start a turn during the awaits above: image
		// normalization suspends after the
		// isStreaming check at the top, so two callers — the CLI initial message
		// and a freshly typed submission — can both observe an idle session.
		// Re-check before dispatch so the loser queues exactly like the early
		// branch instead of racing #promptWithMessage into AgentBusyError. No
		// await sits between this check and #beginInFlight, so the winner's
		// in-flight increment is visible to every later re-check.
		if (this.isStreaming) {
			const streamingBehavior = options?.streamingBehavior;
			if (!streamingBehavior) {
				outcome.sessionClaimed = this.agent.state.isStreaming;
				throw new AgentBusyError();
			}
			const queued = await this.#queueUserMessage(expandedText, imagesWithKeptVideos, streamingBehavior, {
				timestamp: submittedAt,
				attribution: promptAttribution,
				prependMessages: prependNotices,
				rawText: typedText,
				audios: options?.audios,
				preprocessed: { images: normalizedImages },
				preparedInput: input,
				onPromptAdmitted: onPromptQueuedAdmitted,
				onPromptQueued: options?.onPromptQueued,
				authority,
				entryGeneration,
			});
			outcome.sessionClaimed = queued;
			if (!queued) this.#reportDroppedPrompt(typedText, options, followUps);
			if (!queued && options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}

		if (externalThinkingToolChoice) {
			this.#toolChoiceQueue.pushOnce(externalThinkingToolChoice, {
				label: "external-thinking",
				now: true,
			});
		}
		const message = this.#promptMessage(userContent, promptAttribution, submittedAt, {
			richText: input.richText,
			synthetic: options?.synthetic,
			userInitiated: options?.userInitiated,
		});

		const preludeMessages: AgentMessage[] = [];
		if (eagerTodoPrelude) {
			if (eagerTodoPrelude.toolChoice) {
				this.#toolChoiceQueue.pushOnce(eagerTodoPrelude.toolChoice, {
					label: "eager-todo",
				});
			}
			preludeMessages.push(eagerTodoPrelude.message);
		}
		if (eagerTaskPrelude) {
			preludeMessages.push(eagerTaskPrelude);
		}

		// A user prompt on a kept-alive subagent (focused-session steering) starts a
		// turn no task executor drives: observe it like an IRC wake so an accepted
		// yield rewrites the artifact and reaches the parent (#14428). Executor
		// prompts are agent-attributed and run under their own monitor; a pooled
		// turn owns the worker's yield contract.
		const observation =
			(options?.userInitiated === true || promptAttribution === "user") && this.#workPoolYieldItems.length === 0
				? this.#startTurnObservation([message])
				: undefined;
		let turnError: unknown;
		let dispatchResult: boolean | CostCapRefusal | "held";
		try {
			dispatchResult = await this.#promptWithMessage(message, input.display, {
				...options,
				authority,
				entryGeneration,
				followUpBatch: followUps,
				clientOwned: true,
				images: normalizedImages,
				prependMessages:
					preludeMessages.length > 0 || keywordNotices.length > 0 || attachmentSourceNotices.length > 0
						? [...preludeMessages, ...keywordNotices, ...attachmentSourceNotices]
						: undefined,
			});
		} catch (error) {
			turnError = error;
			if (error instanceof AgentStartPolicyChangedError || error instanceof PromptPreflightError) {
				this.#reportDroppedPrompt(typedText, options, followUps);
			}
			throw error;
		} finally {
			// Clean up residual eager-todo directive if the prompt never consumed it
			// (e.g., compaction aborted, validation failed).
			this.#toolChoiceQueue.removeByLabel("eager-todo");
			this.#toolChoiceQueue.removeByLabel("external-thinking");
			// Detached: settling owned async work may outlast this prompt call.
			void this.#finishTurnObservation(observation, turnError);
		}
		if (dispatchResult === "held") {
			// A refusal accepted during the setup waits above leaves this prompt, as built, to the next explicit request.
			const kept = await this.#keepForExplicitRequest(expandedText, imagesWithKeptVideos, "followUp", {
				timestamp: submittedAt,
				attribution: promptAttribution,
				prependMessages: prependNotices,
				rawText: typedText,
				audios: options?.audios,
				preprocessed: { images: normalizedImages },
				preparedInput: input,
				synthetic: options?.synthetic,
				userInitiated: options?.userInitiated,
				onPromptQueued: options?.onPromptQueued,
			});
			if (!kept) {
				this.#reportDroppedPrompt(typedText, options, followUps);
				if (options?.throwOnDrop) throw new PromptDroppedError();
				return true;
			}
			followUps?.release();
			this.#withholdUnauthorizedQueuedInput();
			return false;
		}
		outcome.sessionClaimed = dispatchResult === true;
		if (dispatchResult !== true) {
			const refusal = dispatchResult === false ? undefined : dispatchResult;
			// An abort (Esc), preflight denial or the cost cap raced turn setup: the
			// prompt never reached the agent or the session file. Hand it back to the
			// host so the user can edit/resubmit instead of losing it (tree/branch
			// can't offer a message that was never persisted).
			this.#reportDroppedPrompt(typedText, options, followUps, refusal?.message);
			if (options?.throwOnDrop) throw new PromptDroppedError(refusal);
		}
		return true;
	}

	/**
	 * @returns true when the message is (or will be) picked up by an agent turn
	 * — queued into a running turn, or a new turn started synchronously. Returns
	 * `false` when a refusal hold keeps it for a later explicit request, without
	 * starting a turn. A drop rejects with {@link PromptDroppedError} under
	 * `throwOnDrop`; without it, a drop during image preparation or aside queueing
	 * resolves `true`, and a drop during turn setup resolves `false`.
	 */
	async promptCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution">,
		options?: Pick<
			PromptOptions,
			"streamingBehavior" | "toolChoice" | "onPromptAdmitted" | "followUps" | "throwOnDrop" | "origin"
		> & {
			queueChipText?: string;
			queueOnly?: boolean;
			onPromptQueued?: PromptOptions["onPromptQueued"];
		},
	): Promise<boolean> {
		const authority = this.#entryAuthority("prompt", options);
		const entryGeneration = this.#hold.stamp();
		// After a refused run custom input without authority waits, queued as a follow-up, for the next explicit prompt.
		if (this.#refusalKeepsInput(authority)) {
			this.#rejectQueuedExtensionCommands(options?.followUps);
			return this.#admitSubmission(() => this.#keepCustomPromptForExplicitRequest(message, options));
		}
		return this.#admitSubmission(() => this.#promptCustomMessage(message, options, authority, entryGeneration));
	}

	/**
	 * Keep a custom prompt for the next explicit request: its message as its own dispatch builds it
	 * ({@link #dispatchCustomPrompt}), with the notices derived from it, queued as the same prompt queues as a follow-up,
	 * so the queue shows it the same way, and its own follow-ups behind it. Resolves as the dispatch does: `false` once
	 * kept, `true` for one dropped without `throwOnDrop`.
	 */
	async #keepCustomPromptForExplicitRequest<T>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution">,
		options:
			| (Pick<PromptOptions, "followUps" | "throwOnDrop" | "onPromptQueued"> & { queueChipText?: string })
			| undefined,
	): Promise<boolean> {
		const followUps = this.#createPromptFollowUps(options?.followUps, undefined, this.#hold.stamp());
		try {
			if (followUps) await this.#preparePromptFollowUps(followUps);
			const skillDetails =
				message.customType === SKILL_PROMPT_MESSAGE_TYPE && message.attribution === "user"
					? readSkillPromptDetails(message.details)
					: undefined;
			let notices: CustomMessage[] = [];
			if (skillDetails) {
				const keywordNotices = this.#createMagicKeywordNotices(skillDetails.args ?? "");
				const textContent = projectSkillPromptText(message.content, skillDetails, this.#obfuscator);
				const agentNotice = this.#takeQueuedSessionAgentNotice(textContent, "followUp");
				notices = agentNotice ? [...keywordNotices, agentNotice] : keywordNotices;
			}
			const customMessage = this.#customPromptMessage(message);
			const hasSkillImages = hasUserSkillImages(customMessage);
			const preparationGeneration = this.#promptGeneration;
			const prepared = hasSkillImages ? await this.#normalizeAgentMessageImages(customMessage) : customMessage;
			// Same drop as the dispatch: abort(), a reset or dispose during normalization drops the prompt.
			const dropped = hasSkillImages && (this.#promptGeneration !== preparationGeneration || this.#isDisposed);
			const kept =
				!dropped &&
				(await this.#keepCustomForExplicitRequest(message, {
					queueChipText: options?.queueChipText,
					preprocessed: { content: prepared.content },
					prependMessages: notices,
					onPromptQueued: options?.onPromptQueued,
				}));
			return this.#settleHeldCustomPrompt(kept, message, options, followUps);
		} catch (error) {
			// Setup threw before the prompt was kept: its follow-ups go back with it.
			this.#reportDroppedCustomPrompt(message, options, followUps);
			throw error;
		}
	}

	/**
	 * Queue a custom prompt as {@link #queueCustomMessage} queues a follow-up, withheld until an explicit request
	 * releases it and its run delivers it. Returns false when the prompt was dropped instead.
	 */
	async #keepCustomForExplicitRequest<T>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution">,
		options: {
			queueChipText?: string;
			preprocessed: { content: CustomMessage<T>["content"] };
			prependMessages: readonly CustomMessage[];
			onPromptQueued?: PromptOptions["onPromptQueued"];
		},
	): Promise<boolean> {
		return this.#queueCustomMessage(message, "followUp", {
			...options,
			authority: undefined,
			entryGeneration: this.#hold.stamp(),
			skipIdleDrain: true,
			onPromptQueued: queued => {
				this.agent.withholdSessionQueuedMessages(queued, this.#hold.generation);
				options.onPromptQueued?.(queued);
			},
		});
	}

	/**
	 * Settle a held custom prompt as its dispatch settles a queued one: kept, its follow-ups released behind it to wait
	 * with it; or dropped, handed back with them, rejecting only under `throwOnDrop`.
	 */
	#settleHeldCustomPrompt<T>(
		kept: boolean,
		message: Pick<CustomMessage<T>, "customType" | "content" | "details" | "attribution">,
		options: { queueChipText?: string; throwOnDrop?: boolean } | undefined,
		followUps: PromptFollowUps | undefined,
	): boolean {
		if (!kept) {
			this.#reportDroppedCustomPrompt(message, options, followUps);
			if (options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}
		followUps?.release();
		this.#withholdUnauthorizedQueuedInput();
		return false;
	}

	/** The message a custom prompt's own run sends. */
	#customPromptMessage<T>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution">,
	): CustomMessage<T> {
		const customMessage: CustomMessage<T> = {
			role: "custom",
			customType: message.customType,
			content: message.content,
			display: message.display,
			details: message.details,
			attribution: message.attribution ?? "agent",
			timestamp: Date.now(),
		};
		if (this.activeVoiceCall) markDuringLiveCall(customMessage);
		return customMessage;
	}

	async #promptCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution">,
		options:
			| (Pick<
					PromptOptions,
					"streamingBehavior" | "toolChoice" | "onPromptAdmitted" | "followUps" | "throwOnDrop" | "origin"
			  > & {
					queueChipText?: string;
					queueOnly?: boolean;
					onPromptQueued?: PromptOptions["onPromptQueued"];
			  })
			| undefined,
		authority: InputAuthority | undefined,
		entryGeneration: number,
	): Promise<boolean> {
		const followUps = this.#createPromptFollowUps(options?.followUps, authority, entryGeneration);
		try {
			this.#rejectQueuedExtensionCommands(options?.followUps);
			if (followUps) await this.#preparePromptFollowUps(followUps);
			// Same barrier/claim protocol as prompt(): skill invocations, collab peer
			// prompts and the CLI initial message must not start during a blocking compaction.
			const release = await this.#maintenance.waitForMaintenanceCleanup();
			const outcome: PromptDispatchOutcome = { sessionClaimed: false };
			if (!release) {
				return await this.#dispatchCustomPrompt(message, options, outcome, followUps, authority, entryGeneration);
			}
			try {
				return await this.#dispatchCustomPrompt(message, options, outcome, followUps, authority, entryGeneration);
			} finally {
				release(outcome.sessionClaimed);
			}
		} catch (error) {
			// Setup threw before the prompt went live: its follow-ups go back with it.
			this.#reportDroppedCustomPrompt(message, options, followUps);
			throw error;
		}
	}

	/**
	 * Hand a custom prompt that never reached the agent back with its unsent follow-ups.
	 * Without follow-ups a dropped custom prompt is not reported.
	 */
	#reportDroppedCustomPrompt(
		message: Pick<CustomMessage, "content" | "customType" | "details" | "attribution">,
		options: { queueChipText?: string } | undefined,
		followUps: PromptFollowUps | undefined,
	): void {
		if (!followUps?.held) return;
		const images =
			typeof message.content === "string"
				? []
				: message.content.filter((part): part is ImageContent => part.type === "image");
		const richText =
			message.customType === SKILL_PROMPT_MESSAGE_TYPE && message.attribution === "user"
				? readSkillPromptDetails(message.details)?.richText
				: undefined;
		this.#reportDroppedPrompt(
			options?.queueChipText ?? this.#getCustomMessageTextContent(message),
			{ images: images.length > 0 ? images : undefined, richText },
			followUps,
		);
	}

	async #dispatchCustomPrompt<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution">,
		options:
			| (Pick<
					PromptOptions,
					"streamingBehavior" | "toolChoice" | "onPromptAdmitted" | "followUps" | "throwOnDrop" | "origin"
			  > & {
					queueChipText?: string;
					queueOnly?: boolean;
					onPromptQueued?: PromptOptions["onPromptQueued"];
			  })
			| undefined,
		outcome: PromptDispatchOutcome,
		followUps: PromptFollowUps | undefined,
		authority: InputAuthority | undefined,
		entryGeneration: number,
	): Promise<boolean> {
		// A prompt that lands on a queue reaches the agent there: its follow-ups queue right behind it.
		const onPromptQueuedAdmitted = followUps
			? () => {
					followUps.release();
					options?.onPromptAdmitted?.();
				}
			: options?.onPromptAdmitted;
		const skillDetails =
			message.customType === SKILL_PROMPT_MESSAGE_TYPE && message.attribution === "user"
				? readSkillPromptDetails(message.details)
				: undefined;
		const textContent = projectSkillPromptText(message.content, skillDetails, this.#obfuscator);
		let keywordNotices: CustomMessage[] = [];
		// Queued deliveries bypass the idle-turn notice injection, so a queued user
		// skill prompt carries the session-agent notice itself, like a queued typed
		// prompt (#14093).
		let queuedNotices: CustomMessage[] = keywordNotices;
		if (skillDetails) {
			keywordNotices = this.#createMagicKeywordNotices(skillDetails.args ?? "");
			const sessionAgentNotice =
				options?.queueOnly || this.isStreaming
					? this.#takeQueuedSessionAgentNotice(textContent, options?.streamingBehavior)
					: this.#tools.takeSessionAgentNotice();
			queuedNotices = sessionAgentNotice ? [...keywordNotices, sessionAgentNotice] : keywordNotices;
		}

		if (options?.queueOnly || this.isStreaming) {
			const streamingBehavior = options?.streamingBehavior;
			if (!streamingBehavior) {
				// Mirrors #dispatchPrompt: busy because the agent owns a turn claims the
				// session; busy only from queueOnly or another prompt's setup claims
				// nothing.
				if (this.isStreaming) outcome.sessionClaimed = this.agent.state.isStreaming;
				throw new AgentBusyError();
			}

			const queued = await this.#queueCustomMessage(message, streamingBehavior, {
				queueChipText: options?.queueChipText,
				prependMessages: queuedNotices,
				onPromptAdmitted: onPromptQueuedAdmitted,
				onPromptQueued: options?.onPromptQueued,
				authority,
				entryGeneration,
			});
			// Still held only if the message was not queued (an aside whose session changed while it was prepared).
			this.#reportDroppedCustomPrompt(message, options, followUps);
			if (!queued && options?.throwOnDrop) {
				outcome.sessionClaimed = false;
				throw new PromptDroppedError();
			}
			outcome.sessionClaimed = true;
			return true;
		}

		const customMessage = this.#customPromptMessage(message);
		const hasSkillImages = hasUserSkillImages(customMessage);
		const preparationGeneration = this.#promptGeneration;
		const preparedMessage = hasSkillImages ? await this.#normalizeAgentMessageImages(customMessage) : customMessage;
		// Same drop as #dispatchPrompt: abort() during normalization must not publish
		// the skill or start a turn afterwards.
		if (hasSkillImages && (this.#promptGeneration !== preparationGeneration || this.#isDisposed)) {
			outcome.sessionClaimed = false;
			this.#reportDroppedCustomPrompt(message, options, followUps);
			if (options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}

		// Image normalization suspends after the
		// isStreaming check above, so a concurrent submission can start a turn in
		// between. Re-check before dispatch and queue with the already-prepared
		// content, mirroring #dispatchPrompt; no await sits between this check and
		// #promptWithMessage's in-flight increment.
		if (this.isStreaming) {
			const streamingBehavior = options?.streamingBehavior;
			if (!streamingBehavior) {
				outcome.sessionClaimed = this.agent.state.isStreaming;
				throw new AgentBusyError();
			}
			const queued = await this.#queueCustomMessage(message, streamingBehavior, {
				queueChipText: options?.queueChipText,
				preprocessed: { content: preparedMessage.content },
				prependMessages: queuedNotices,
				onPromptAdmitted: onPromptQueuedAdmitted,
				onPromptQueued: options?.onPromptQueued,
				authority,
				entryGeneration,
			});
			// Still held only if the message was not queued (an aside whose session changed while it was prepared).
			this.#reportDroppedCustomPrompt(message, options, followUps);
			if (!queued && options?.throwOnDrop) {
				outcome.sessionClaimed = false;
				throw new PromptDroppedError();
			}
			outcome.sessionClaimed = true;
			return true;
		}
		const dispatchResult = await this.#promptWithMessage(preparedMessage, textContent, {
			...options,
			authority,
			entryGeneration,
			followUpBatch: followUps,
			prependMessages: keywordNotices.length > 0 ? keywordNotices : undefined,
		});
		if (dispatchResult === "held") {
			// A refusal accepted during the setup waits above leaves this prompt, as built, to the next explicit request.
			const kept = await this.#keepCustomForExplicitRequest(message, {
				queueChipText: options?.queueChipText,
				preprocessed: { content: preparedMessage.content },
				prependMessages: queuedNotices,
				onPromptQueued: options?.onPromptQueued,
			});
			return this.#settleHeldCustomPrompt(kept, message, options, followUps);
		}
		outcome.sessionClaimed = dispatchResult === true;
		if (dispatchResult !== true) {
			const refusal = dispatchResult === false ? undefined : dispatchResult;
			this.#reportDroppedCustomPrompt(message, options, followUps);
			if (options?.throwOnDrop) throw new PromptDroppedError(refusal);
		}
		return outcome.sessionClaimed;
	}

	/** Prepares a queued batch for its request ({@link #prepareQueuedUserBatch}). */
	#prepareQueuedUserMessages = (
		messages: readonly AgentMessage[],
		signal: AbortSignal,
		queue: QueuedMessageQueue,
		onRefusal?: (error: unknown) => void,
	): Promise<QueuedMessagePreparation> | undefined => this.#prepareQueuedUserBatch(messages, signal, queue, onRefusal);

	/**
	 * The carry of a queued batch about to go out (`Agent.batchCarry`, once its preparation committed, so a batch whose
	 * preparation is refused or cancelled releases nothing; or with no batch, for a run's first request). A batch that
	 * holds explicit input carries what refusals up to that input's stamp held, after it in the same request; live input
	 * the provider declined (`deferred`), sent in that request ahead of the batch, carries as if it were the batch's own.
	 * A batch of held companions alone, or none (a live frame's deferred carry with only held additions), carries for the
	 * live frame that deferred its carry. While the claim of a control (an explicit continue or retry) is under way, any
	 * batch, or none, goes out in the control's first request, so it carries at least what refusals up to the control's
	 * stamp held. A live frame carries nothing: what its explicit item may carry waits for its run's next request
	 * ({@link #inputSent}).
	 */
	readonly #batchCarry = (
		messages: readonly AgentMessage[],
		live: boolean,
		deferred: readonly AgentMessage[] = [],
	): AgentMessage[] => {
		if (live) return [];
		const carriers = deferred.length > 0 ? [...deferred, ...messages] : messages;
		if (carriers.some(message => this.#authorizedInput.has(message) || this.#hold.isStamped(message))) {
			this.#requestAuthority = true;
		}
		const companions = new Set(this.#pendingCarry.keys());
		const own =
			this.#hold.carrierGeneration(carriers, companions) ??
			(carriers.length === 0 || carriers.some(message => companions.has(message)) ? this.#deferredOwner : undefined);
		const control = this.#hold.claimGeneration;
		const carrier = control === undefined ? own : Math.max(own ?? control, control);
		if (carrier === undefined) return [];
		this.#releaseHeld(carrier);
		return this.#takeHeldAdditions(carrier);
	};

	/**
	 * Puts IRC records and asides a request carried back where they were queued when that request is refused or aborted
	 * before it was accepted, as the same records: their stamps and authority stay, and a transcript reset still drops
	 * them. A refusal holds them for the next explicit request ({@link #takeHeldAdditions}).
	 */
	readonly #returnDrainedAsides = (messages: AgentMessage[], refused: boolean): void => {
		this.#irc.returnDrained(messages, refused ? this.#hold.generation : undefined);
	};

	/**
	 * A pending tool-surface notice (tool command mount, tool roster, eval prelude, MCP instructions, skill or
	 * session-agent) is the session's own automatic entry, not content derived for its request: the transcript records it
	 * only when a request carrying it records it, and a request that is refused or aborted first returns it, unrecorded.
	 * The roster and mount notices put back the pending delta they consumed; the others are worked out again from the
	 * transcript at the next take.
	 */
	#markPendingNotice(notice: AgentMessage, run: boolean): void {
		const restore = this.#tools.takeNoticeRestore(notice) ?? (() => {});
		Object.defineProperty(notice, UNACCEPTED_RETURN, { configurable: true, value: this.#returnPendingNotices });
		this.#pendingNotices.set(notice, { restore, run });
	}

	readonly #returnPendingNotices = (messages: AgentMessage[]): void => {
		for (const message of messages) this.#returnPendingNotice(message);
	};

	#returnPendingNotice(message: AgentMessage): void {
		const notice = this.#pendingNotices.get(message);
		if (!notice) return;
		this.#pendingNotices.delete(message);
		Reflect.deleteProperty(message, UNACCEPTED_RETURN);
		notice.restore();
	}

	/** A notice a request recorded (accepted, or ended by a failure or a stop) is delivered; any other goes back. */
	#settlePendingNotice(message: AgentMessage): void {
		if (!this.#pendingNotices.has(message)) return;
		if (this.agent.state.messages.includes(message)) this.#pendingNotices.delete(message);
		else this.#returnPendingNotice(message);
	}

	/** Queue ownership belongs to Agent; only actual user deliveries refresh submission policy. */
	#prepareQueuedUserBatch(
		messages: readonly AgentMessage[],
		signal: AbortSignal,
		queue: QueuedMessageQueue,
		onRefusal?: (error: unknown) => void,
	): Promise<QueuedMessagePreparation> | undefined {
		const userMessages = messages.filter(isUserAuthoredQueuedMessage);
		const first = userMessages[0];
		if (!first) return undefined;
		const text: string[] = [];
		const images: ImageContent[] = [];
		for (const message of userMessages) {
			if (!("content" in message)) continue;
			if (typeof message.content === "string") {
				text.push(message.content);
				continue;
			}
			const parts: string[] = [];
			for (const part of message.content) {
				if (part.type === "text") parts.push(part.text);
				else if (part.type === "image") images.push(part);
			}
			text.push(parts.join(""));
		}
		const promptText = text.join("\n\n");
		const preparationImages = images.length > 0 ? images : undefined;
		const cohort = this.#captureQueuedMessageCohort({ messages, queue });
		// Steering amends the running task; only a follow-up starts a new one worth routing.
		const preparation =
			queue === "followUp" && userMessages.some(message => this.#isUserTask(message))
				? this.#prepareQueuedUserTask(first, promptText, preparationImages, signal, cohort, onRefusal)
				: this.#prepareAgentStart(
						first,
						promptText,
						preparationImages,
						this.#promptGeneration,
						signal,
						cohort,
						onRefusal,
					);
		return this.#commitOnDelivery(preparation, messages, promptText);
	}

	/**
	 * Finish a queued batch when it is delivered: apply `chillax`, so a steer relaxes the running
	 * turn from its next request, and announce any `m<N>` agent the batch's text references
	 * that no notice reaching the model first announces. Queued messages skip a notice queued
	 * ahead of them; when that message was withdrawn or reordered behind this batch, the
	 * reference is announced here instead.
	 */
	async #commitOnDelivery(
		pending: Promise<QueuedMessagePreparation>,
		messages: readonly AgentMessage[],
		promptText: string,
	): Promise<QueuedMessagePreparation> {
		const referenced = referencedModelAgents(promptText);
		function collectModels(rich: RichText): void {
			for (const part of flattenRichText(rich)) {
				if (typeof part === "string") continue;
				if (part.type === "model" && part.agent) referenced.add(part.agent);
				if (part.type === "paste") collectModels(part.content);
			}
		}
		for (const message of messages) {
			const rich = readMessageRichText(message);
			if (rich) collectModels(rich);
			if (message.role === "custom" && isUserInvokedSkillPrompt(message)) {
				const args = readSkillPromptDetails(message.details)?.argsRichText;
				if (args) collectModels(args);
			}
		}
		const preparation = await pending;
		return {
			commit: () => {
				const additional = preparation.commit();
				if (additional === undefined) return undefined;
				this.#models.applyChillax(promptText);
				if (referenced.size === 0) return additional;
				const notice = this.#tools.takeSessionAgentNotice(
					[...this.agent.peekUndeliveredQueuedMessages(), ...messages, ...additional],
					referenced,
				);
				if (!notice) return additional;
				// Unlike a queued companion, a catch-up announcement follows the delivered batch.
				// Rewinding the next user prompt must not take that announcement with it.
				this.#promptPreludes.set(notice, false);
				return [...additional, notice];
			},
		};
	}

	/**
	 * A queued follow-up starts a new task: leave the previous task's auto handoff, judge this one (auto-prewalk,
	 * and auto-parallel for a typed prompt) alongside its preparation, and apply both in the synchronous commit so
	 * their nudges are delivered with the task they belong to. `escalate` settles first, so the preparation runs on
	 * the planner; a retried preparation of the same message keeps that planner and its decision.
	 */
	async #prepareQueuedUserTask(
		message: AgentMessage,
		prompt: string,
		images: ImageContent[] | undefined,
		signal: AbortSignal,
		cohort: QueuedMessageCohort,
		onRefusal?: (error: unknown) => void,
	): Promise<QueuedMessagePreparation> {
		const generation = this.#promptGeneration;
		const laps = new Laps();
		await this.#prewalk.beginAutoTask(message);
		if (signal.aborted || this.#promptGeneration !== generation) return { commit: () => undefined };
		laps.lap("beginTaskMs");
		// Past the cap, the before-model-call gate refuses this task's first request and reports it; judging it, or
		// moving it to an `escalate` planner, would only spend and switch for a request that is never sent.
		const capped = this.#costGate.check() !== undefined;
		const autoParallel = !capped && message.role === "user" ? this.#autoParallel.start(prompt, signal) : undefined;
		const autoPrewalk = capped
			? undefined
			: await this.#prewalk.classifyAuto(
					prompt,
					signal,
					message,
					() => !signal.aborted && this.#promptGeneration === generation,
				);
		laps.lap("prewalkRouteMs");
		const preparation = await this.#prepareAgentStart(message, prompt, images, generation, signal, cohort, onRefusal);
		laps.lap("agentStartMs");
		const decision = await autoPrewalk?.decision;
		laps.lap("prewalkJudgeMs");
		const plan = await autoParallel;
		laps.lap("autoParallelMs");
		logger.debug("Queued task prepared", laps.record());
		return {
			commit: () => {
				const additional = preparation.commit();
				if (additional === undefined) return undefined;
				const hint = this.#autoParallel.apply(plan);
				this.#prewalk.applyAuto(decision);
				return hint ? [...additional, hint] : additional;
			},
		};
	}

	/** A new top-level task the user authored: a typed prompt or a user-invoked skill, never injected or delegated. */
	#isUserTask(message: AgentMessage): boolean {
		if (this.#agentKind !== "main") return false;
		if (message.role === "user") return !message.synthetic && message.attribution !== "agent";
		return message.role === "custom" && isUserInvokedSkillPrompt(message);
	}

	/**
	 * Stage extension results; committing them must remain synchronous with delivery validation.
	 *
	 * `signal` cancels awaited setup (memory auto-recall) for both direct and queued turns.
	 * `owner` carries queued batch custody through preparation; a direct prompt admitted after {@link beginDispose}
	 * still runs to a settled turn, while queued preparation never starts on a disposed session.
	 */
	async #prepareAgentStart(
		message: AgentMessage,
		prompt: string,
		images: ImageContent[] | undefined,
		generation: number,
		signal: AbortSignal | undefined,
		owner: "direct" | QueuedMessageCohort,
		/** The record of the request this preparation's memory refusal ends: a queued batch's run, if any. */
		onRefusal?: (error: unknown) => void,
	): Promise<QueuedMessagePreparation & { toolCommandDelivery: ToolCommandPromptDelivery }> {
		const delivery = owner === "direct" ? "direct" : "queued";
		const sessionGeneration = this.#sessionGeneration;
		const alreadyDisposing = this.#isDisposed && delivery === "direct";
		const isCurrent = () =>
			this.#promptGeneration === generation &&
			this.#sessionGeneration === sessionGeneration &&
			(!this.#isDisposed || alreadyDisposing) &&
			!signal?.aborted;
		const cancelled = { toolCommandDelivery: { catalog: false, routes: false }, commit: () => undefined };
		// Memory recall searches what the user typed; a skill prompt's text is mostly the injected skill body.
		const recallText = (message.role === "custom" && titleTextFromSkillPrompt(message)) || prompt;
		const laps = new Laps();
		if (this.hasPendingDeferredExtensions) await this.loadDeferredExtensions();
		laps.lap("extensionsMs");
		const pendingMCPDiscovery = this.startPendingMCPDiscovery();
		if (pendingMCPDiscovery) {
			const timedOut = new Error("MCP discovery still pending");
			// Abort ends the wait at once.
			await withTimeout(pendingMCPDiscovery, MCP_DISCOVERY_TURN_WAIT_MS, timedOut, signal).catch(error => {
				// Only the first turn pays the wait; later turns take whatever discovery has applied.
				if (error === timedOut && this.#pendingMCPDiscovery === pendingMCPDiscovery) {
					this.#pendingMCPDiscovery = undefined;
				}
				logger.debug("Turn started before MCP discovery finished", { error: String(error) });
			});
		}
		laps.lap("mcpMs");
		// The preparation's own memory record. A refusal is accepted only while this preparation is still current (not
		// aborted, superseded or disposed); accepted, it reaches the request's record and, for a queued delivery, holds the
		// original batch before restoration or notifications. An aborted or superseded preparation records nothing.
		const memoryRefusal = createDispatchRefusalRecord(error => {
			// A refused queued delivery is restored to its queue; the settle drain must not reclaim it.
			if (owner !== "direct") this.#settleQueuedMessageHold(owner, true);
			// A direct prompt's preparation runs outside any run: the session's hold counts its refusal.
			if (onRefusal) onRefusal(error);
			else this.#hold.refuse();
		});
		const refuseMemory = (error: unknown): void => {
			if (isCurrent()) memoryRefusal.refuse(error);
		};
		for (let attempt = 0; attempt < AGENT_START_POLICY_MAX_ATTEMPTS; attempt++) {
			try {
				await this.#memory.ensurePublishedMemory(signal, "installed", refuseMemory);
			} catch (error) {
				// A refusal accepted first is the preparation's outcome, whatever cancellation came after it; otherwise an
				// aborted or superseded preparation is cancelled, not refused.
				memoryRefusal.throwIfRefused();
				if (!isCurrent()) return cancelled;
				throw error;
			}
			laps.lap("memoryMs");
			if (!isCurrent()) return cancelled;
			const sourceBase = this.#tools.baseSystemPrompt;
			const basePreparation = await this.#tools.buildSystemPromptForAgentStart(recallText, isCurrent, signal);
			laps.lap("systemPromptMs");
			if (!isCurrent()) return cancelled;
			const result = await this.#extensionRunner?.emitBeforeAgentStart(prompt, images, basePreparation.systemPrompt);
			laps.lap("hooksMs");
			if (!isCurrent()) return cancelled;
			// Overrides are opaque replacements, not string patches. Re-run only policy preparation
			// against the winning base; discard this attempt's returned context and staged memory.
			const overrideIsCurrent = () => {
				if (result?.systemPrompt === undefined) return true;
				const currentBase = this.#tools.baseSystemPrompt;
				// Refreshing an unchanged tool set may replace the array without changing policy.
				return (
					sourceBase === currentBase ||
					(sourceBase.length === currentBase.length &&
						sourceBase.every((part, index) => part === currentBase[index]))
				);
			};
			if (!overrideIsCurrent()) continue;
			const messages: AgentMessage[] = [];
			if (basePreparation.memoryNotice) {
				messages.push({
					role: "custom",
					customType: MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
					content: basePreparation.memoryNotice.content,
					details: basePreparation.memoryNotice.details,
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				});
			}
			const attribution = "attribution" in message ? message.attribution : undefined;
			for (const payload of result?.messages ?? []) {
				const normalized = normalizeCustomMessagePayload(payload);
				const explicitAttribution =
					payload !== null &&
					typeof payload === "object" &&
					!Array.isArray(payload) &&
					(payload.attribution === "user" || payload.attribution === "agent");
				messages.push(
					await this.#normalizeAgentMessageImages({
						role: "custom",
						customType: normalized.customType,
						content: normalized.content,
						display: normalized.display,
						details: normalized.details,
						attribution: explicitAttribution
							? normalized.attribution
							: (attribution ?? (message.role === "user" ? "user" : "agent")),
						timestamp: Date.now(),
					}),
				);
				if (!isCurrent()) return cancelled;
			}
			laps.lap("messagesMs");
			if (!overrideIsCurrent()) continue;
			logger.debug("Agent start prepared", { origin: delivery, attempts: attempt + 1, ...laps.record() });
			return {
				toolCommandDelivery: toolCommandPromptDelivery(basePreparation.systemPrompt, result?.systemPrompt),
				commit: () => {
					// No await may separate ownership validation from publishing memory and policy.
					if (!isCurrent() || !overrideIsCurrent()) return undefined;
					if (basePreparation.commit?.() === false) return undefined;
					this.#noteTurnSystemPromptOverride(result?.systemPrompt);
					if (result?.systemPrompt !== undefined) {
						this.#tools.setTurnSystemPromptOverride(result.systemPrompt, basePreparation.systemPrompt);
					} else {
						this.#tools.clearTurnSystemPromptOverride();
						this.agent.setSystemPrompt(this.#tools.baseSystemPrompt);
					}
					return messages;
				},
			};
		}
		if (owner !== "direct") {
			// Block the queued settle drain before Agent converts this error into an
			// assistant message and resolves the running turn.
			this.#settleQueuedMessageHold(owner, true);
		}
		throw new AgentStartPolicyChangedError();
	}

	async #promptWithMessage(
		message: AgentMessage,
		expandedText: string,
		options: Pick<
			PromptOptions,
			"toolChoice" | "images" | "skipCompactionCheck" | "solutionSpace" | "onPromptAdmitted"
		> & {
			prependMessages?: AgentMessage[];
			/** `prependMessages` are queued entries of their own (pending next-turn messages), not notices derived for it. */
			prependsEntries?: boolean;
			skipPostPromptRecoveryWait?: boolean;
			acceptTerminalEmptyStop?: boolean;
			/** Follow-ups held until this run goes live; queued behind it then. */
			followUpBatch?: PromptFollowUps;
			/** What the input that starts this run may do after a refused run ({@link InputAuthority}). */
			authority: InputAuthority | undefined;
			/** The refusal generation an explicit prompt stamped at its public entry ({@link RefusalHold.stamp}). */
			entryGeneration?: number;
			/** The client prompt's own run (`#prompt`): its claim admits parked steers. */
			clientOwned?: boolean;
		},
	): Promise<boolean | CostCapRefusal | "held"> {
		// Returns true when dispatched, the prompt's own cost refusal when capped, "held" when the accepted refusal of
		// the run that ended last holds it, or false for another pre-dispatch drop. The caller can hand back the
		// unsent prompt. The run start is checked before setup: its judges, memory, hooks and compaction can make
		// model calls of their own.
		if (this.#refusalHolds(options.authority)) return "held";
		const inFlightEpoch = this.#beginInFlight();
		// Client ownership is reserved by #prompt before dispatch preprocessing
		// and released when its bracket settles; callers that reach this
		// directly (auto-continue, queued-hidden drain) are autonomous and
		// deliberately do not claim it.
		const generation = this.#promptGeneration;
		this.#promptSequence++;
		const setupAbort = new AbortController();
		this.#promptSetupAbortController = setupAbort;
		const entryGeneration = options.entryGeneration ?? this.#hold.stamp();
		// Dispose discards the history and queues: a prompt entered after it is a new owner, carrying nothing from before.
		const admittedAfterDispose = this.#isDisposed;
		let setupActive = true;
		// Latched: once setup loses its authority, a later end of the hold does not renew it.
		const maintenanceOwner: MaintenanceOwner = {
			signal: setupAbort.signal,
			canStart: () =>
				(setupActive &&=
					!setupAbort.signal.aborted &&
					this.#promptGeneration === generation &&
					this.#isDisposed === admittedAfterDispose &&
					(options.authority !== undefined || !this.#refusalInForce())),
		};
		// An explicit prompt's message is the claim's own input: the request that sends it takes its stamp.
		if (options.authority === "explicit") {
			this.#hold.enqueue([...(options.prependMessages ?? []), message], "explicit", entryGeneration);
		}
		// Pending next-turn messages this prompt took, put back ahead of the queue when no run of it takes the agent,
		// unless a reset dropped the pending list since: they go with it ({@link #nextTurnResets}). An abort that ends
		// this prompt's in-flight bracket drops the session-stop continuations still pending, and the taken ones with them.
		let takenNextTurn: CustomMessage[] = [];
		let resetsAtTake = this.#nextTurnResets;
		let runStarted = false;
		try {
			options?.onPromptAdmitted?.();
			await this.#recovery.maybeRestoreRetryFallbackPrimary(setupAbort.signal);
			// Auto-prewalk: return from the previous task's handoff before the usage preflight checks the model,
			// then judge this task alongside the rest of setup; the decision is applied right before dispatch.
			// When `escalate` can move the task to its planner, that settles first, so setup runs on the planner.
			const userTask = this.#isUserTask(message);
			if (userTask) await this.#prewalk.beginAutoTask(message);
			// A capped session hands the prompt back rather than start a run whose first request it refuses; refusing
			// before the judges spares their calls and keeps `escalate` from moving a task that will not run.
			const refusal = this.#refuseOverCostCap();
			if (refusal) return refusal;
			// Auto-parallel splits typed prompts only; a skill prompt's body is instructions, not a list of tasks.
			const autoParallel =
				userTask && message.role === "user" ? this.#autoParallel.start(expandedText, setupAbort.signal) : undefined;
			const autoPrewalk = userTask
				? await this.#prewalk.classifyAuto(
						expandedText,
						setupAbort.signal,
						message,
						() => this.#promptGeneration === generation,
					)
				: undefined;
			if (!(await logger.time("prompt:usagePreflight", () => this.#runUsageAwarePreflightForNextModelCall())))
				return false;
			// Flush any pending bash messages before the new prompt
			await this.#bash.flushPending();
			this.#eval.flushPending();
			this.#flushExcludedRows();
			// This turn carries the assignment: IRC asides parked for it fold in ahead of the message.
			this.#ircAwaitingAssignment = false;
			this.#foldIdleDeliveriesIntoPrompt();

			this.#todo.resetCycle();
			this.#resetPromptMaintenanceState();
			this.#recovery.setAcceptTerminalEmptyStop(options?.acceptTerminalEmptyStop === true);

			// Validate model
			const model = this.model;
			if (!model) {
				throw new PromptPreflightError(
					"No model selected.\n\n" +
						`Use /login, set an API key environment variable, or create ${getAgentDbPath()}\n\n` +
						"Then use /model to select a model.",
				);
			}

			// Validate API key; a provider without one walks the retry fallback chain first.
			const apiKey = await logger.time("prompt:apiKey", () => this.#modelRegistry.getApiKey(model, this.sessionId));
			if (!apiKey && !(await this.#recovery.applyMissingCredentialFallback(setupAbort.signal))) {
				if (setupAbort.signal.aborted) return false;
				throw new PromptPreflightError(
					`No API key found for ${model.provider}.\n\n` +
						`Use /login, set an API key environment variable, or create ${getAgentDbPath()}`,
				);
			}

			// Recover a previously failed/incomplete assistant turn before sending.
			// Successful historical turns take the cheaper pre-prompt threshold path
			// below; re-running the full post-turn check on resume can synchronously
			// rewrite/re-render old context before the new prompt starts.
			const lastAssistant = this.#findLastAssistantMessage();
			if (
				lastAssistant &&
				!options?.skipCompactionCheck &&
				(lastAssistant.stopReason === "error" || lastAssistant.stopReason === "length")
			) {
				await this.#maintenance.withOwner(maintenanceOwner, () =>
					this.#maintenance.checkCompaction(lastAssistant, false, false),
				);
			}

			await this.#prewalk.armPlanYoloIfNeeded();

			// Build messages array (session context, eager todo prelude, then active prompt message)
			const messages: AgentMessage[] = [];
			const planReferenceMessage = await this.#buildPlanReferenceMessage?.();
			if (planReferenceMessage) {
				messages.push(planReferenceMessage);
			}
			const planModeMessage = await this.#buildPlanModeMessage();
			if (planModeMessage) {
				messages.push(planModeMessage);
			}
			const goalModeMessage = this.#buildGoalModeMessage();
			if (goalModeMessage) {
				messages.push(goalModeMessage);
			}
			const vibeModeMessage = this.#buildVibeModeMessage();
			if (vibeModeMessage) {
				messages.push(vibeModeMessage);
			}
			// Pending tool-roster and tool command deltas accompany the next user-authored
			// prompt (or the run's next step boundary, see `takeStepNotices`), never an
			// agent-initiated continuation. Reserve their position ahead of prompt-owned
			// preludes: a rewind cuts before the prompt's first prelude, so anything spliced
			// after one would be cut with it, and one-shot session notices (plan reference,
			// mount/roster deltas) are never re-queued. Non-consuming previews count toward
			// pre-prompt context maintenance, while the live deltas are consumed only after
			// maintenance: promotion/summary can rebuild the base prompt and clear a roster
			// delta it subsumes, avoiding a contradictory materialized notice.
			const toolCommandMountNoticeIndex = messages.length;
			if (options?.prependMessages) {
				messages.push(...options.prependMessages);
			}

			// Early bail-out: if a newer abort/prompt cycle started during setup,
			// return before mutating shared state (nextTurn messages, system prompt).
			if (this.#promptGeneration !== generation) {
				return false;
			}

			messages.push(message);
			// Pending "nextTurn" messages no refusal holds ride along as context; held ones follow the prompt as held
			// additions at its claim ({@link #takeHeldAdditions}).
			takenNextTurn = this.#takePendingNextTurnMessages();
			resetsAtTake = this.#nextTurnResets;
			messages.push(...takenNextTurn);

			// Auto-read @filepath mentions
			const fileMentions = extractFileMentions(expandedText);
			if (fileMentions.length > 0) {
				const autoResizeImages = !cfgImagesNoAutoResize.get(this.settings);
				const fileMentionMessages = await generateFileMentionMessages(fileMentions, this.sessionManager.getCwd(), {
					autoResizeImages,
					useHashLines: resolveFileDisplayMode(this).hashLines,
					// Mentions display tagged rows like `read`: record them where edit
					// checks provenance, the tool session's store.
					snapshotStore: this.#evalToolSession
						? getEditStore(this.#evalToolSession)
						: (this.editStore ??= new EditStore()),
					keepMediaFile: (absolutePath, kind) => persistSessionMediaFile(absolutePath, kind, this.sessionManager),
					signal: setupAbort.signal,
				});
				// Attached-file images follow images.noAutoResize for the WebP pass too; other payloads keep the cap.
				for (const fileMentionMessage of fileMentionMessages) {
					messages.push(await this.#normalizeAgentMessageImages(fileMentionMessage, autoResizeImages));
				}
			}

			const preparation = await logger.time("prompt:prepareAgentStart", () =>
				this.#prepareAgentStart(message, expandedText, options?.images, generation, setupAbort.signal, "direct"),
			);
			const preparedMessages = preparation.commit();
			if (!preparedMessages) return false;
			messages.push(...preparedMessages);
			const { catalog: baseCatalogDelivered, routes: baseRoutesDelivered } = preparation.toolCommandDelivery;

			// Auto thinking: classify this real user turn and set the effective level
			// before the model request. A user-invoked `/skill:<name>` arrives as a
			// user-attributed skill custom message whose expanded body is the task
			// prompt, so it counts as a user turn. Synthetic/tool-continuation turns
			// (developer roles), agent-originated or autoloaded skill injections, and
			// non-auto sessions are skipped. Never blocks the turn — failures fall
			// back to a concrete level inside the helper.
			const isUserTurn = message.role === "user" || (message.role === "custom" && isUserInvokedSkillPrompt(message));
			// `chillax` settles the turn's effort itself, so classification is skipped.
			const relaxed = isUserTurn && this.#models.applyChillax(expandedText);
			if (this.isAutoThinking && isUserTurn && !relaxed) {
				await this.#models.applyAutoThinkingLevel(expandedText, generation, options?.solutionSpace);
				if (this.#promptGeneration !== generation) {
					return false;
				}
			}

			// Only the tool command mount notice can carry substantial inline docs (up to
			// TOOL_COMMAND_DOCS_TOTAL_BUDGET), so preview it in a copy and let context
			// maintenance see the request's true size without consuming a delta a
			// rebuild may supersede. The tool-roster notice is a tiny name list with
			// no budget impact, so it is not previewed here — it must always ship
			// alongside the schema change it describes (see below).
			const previewToolCommandMountNotice = isUserQueuedMessage(message)
				? this.#tools.peekPendingToolCommandMountNotice({ baseCatalogDelivered, baseRoutesDelivered })
				: undefined;
			const maintenanceMessages = previewToolCommandMountNotice?.notice ? [...messages] : messages;
			if (maintenanceMessages !== messages && previewToolCommandMountNotice?.notice) {
				maintenanceMessages.splice(toolCommandMountNoticeIndex, 0, previewToolCommandMountNotice.notice);
			}
			await logger.time("prompt:prePromptCompaction", () =>
				this.#maintenance.withOwner(maintenanceOwner, () =>
					this.#maintenance.runPrePromptCompactionIfNeeded(maintenanceMessages, {
						followupQuery: isUserTurn ? expandedText : undefined,
						isUserTurn: isUserTurn && (message.role !== "user" || message.attribution !== "agent"),
					}),
				),
			);
			if (this.#promptGeneration !== generation) {
				return false;
			}
			// A failed image description due for a retry is retried now, so a description it recovers
			// reaches this request as a notice instead of trailing it.
			const imageDescriptions = this.#imageDescriptions;
			const requestModel = this.model;
			if (imageDescriptions?.describesFor(requestModel)) {
				await imageDescriptions.prepare([...this.messages, ...messages], requestModel, setupAbort.signal);
			}
			if (this.#promptGeneration !== generation) {
				return false;
			}
			if (autoParallel) {
				const plan = await autoParallel;
				if (this.#promptGeneration !== generation) {
					return false;
				}
				const hint = this.#autoParallel.apply(plan);
				if (hint) messages.push(hint);
			}
			if (autoPrewalk) {
				const decision = await autoPrewalk.decision;
				if (this.#promptGeneration !== generation) {
					return false;
				}
				// Synchronous from here to dispatch, so the arm travels with this task.
				if (this.#prewalk.applyAuto(decision)) {
					// The first-turn eager todo reminder was built before this task armed. Like a configured
					// prewalk (#10510), the plan nudge owns todo creation, so the reminder would contradict it.
					this.#toolChoiceQueue.removeByLabel("eager-todo");
					const eager = messages.findIndex(
						candidate => candidate.role === "custom" && candidate.customType === EAGER_TODO_PRELUDE_MESSAGE_TYPE,
					);
					if (eager >= 0) messages.splice(eager, 1);
				}
			}
			// Consume the mount notice only when its previewed revision still holds.
			// A mount delta or catalog rebuild during the await invalidates it: any
			// additions carried by the delivered base are recorded as announced,
			// while remaining notice content waits for the next context check.
			// The roster notice is re-derived from the live delta here and always
			// delivered, keeping the model's stated availability in lockstep with
			// the wire tool list even when a roster change landed during maintenance.
			const toolCommandMountNotice = previewToolCommandMountNotice
				? this.#tools.takePendingToolCommandMountNotice({
						baseCatalogDelivered,
						baseRoutesDelivered,
						expectedContentKey: previewToolCommandMountNotice.contentKey,
					})
				: undefined;
			const toolRosterNotice = isUserQueuedMessage(message) ? this.#tools.takePendingToolRosterNotice() : undefined;
			const evalPreludeNotice = isUserQueuedMessage(message) ? this.#tools.takeEvalPreludeNotice() : undefined;
			const mcpInstructionsNotice = isUserQueuedMessage(message)
				? this.#tools.takeMcpInstructionsNotice()
				: undefined;
			const sessionAgentNotice = isUserQueuedMessage(message) ? this.#tools.takeSessionAgentNotice() : undefined;
			const skillNotice = isUserQueuedMessage(message) ? this.#tools.takeSkillNotice() : undefined;
			const takenNotices = [
				toolCommandMountNotice,
				toolRosterNotice,
				evalPreludeNotice,
				mcpInstructionsNotice,
				sessionAgentNotice,
				skillNotice,
			].filter(notice => notice !== undefined);
			for (const notice of takenNotices) this.#markPendingNotice(notice, false);
			const imageDescriptionNotice = this.#takeImageDescriptionNotice();
			if (
				toolCommandMountNotice ||
				toolRosterNotice ||
				evalPreludeNotice ||
				mcpInstructionsNotice ||
				sessionAgentNotice ||
				skillNotice ||
				imageDescriptionNotice
			) {
				messages.splice(
					toolCommandMountNoticeIndex,
					0,
					...(toolCommandMountNotice ? [toolCommandMountNotice] : []),
					...(toolRosterNotice ? [toolRosterNotice] : []),
					...(evalPreludeNotice ? [evalPreludeNotice] : []),
					...(mcpInstructionsNotice ? [mcpInstructionsNotice] : []),
					...(skillNotice ? [skillNotice] : []),
					...(imageDescriptionNotice ? [imageDescriptionNotice] : []),
					// Last, adjacent to the prompt's preludes: a session-agent notice is a typed
					// companion a rewind takes with the prompt, and the cut must not take the
					// session notices above it along.
					...(sessionAgentNotice ? [sessionAgentNotice] : []),
				);
			}

			const agentPromptOptions = options?.toolChoice ? { toolChoice: options.toolChoice } : undefined;
			const nonMessageTokens = computeNonMessageTokens(this, this.agent.tokenizer, this.settings.revision);
			const contextWindow = this.model?.contextWindow ?? 0;
			const breakdown = this.getContextBreakdown({ contextWindow, pendingMessages: messages });
			const promptTokens =
				breakdown?.usedTokens ??
				nonMessageTokens +
					this.agent.tokenizer.countMessages(this.messages) +
					this.agent.tokenizer.countMessages(messages);
			this.#stats.setPendingSnapshot({
				promptTokens,
				nonMessageTokens,
				cutoffCount: this.messages.length + messages.length,
			});
			// Commit the plan-reference delivery flag only now that the message is
			// actually handed to agent.prompt. Every pre-send setup step above can
			// return (generation-bail) or throw (@-mention reads, before_agent_start
			// hooks, pre-prompt compaction) before this point; setting the flag at
			// construction time (#buildPlanReferenceMessage) stranded it `true` with
			// nothing delivered, so the retry skipped re-injection and the executor
			// lost the approved plan (issue #4094). The compaction-success resets
			// (issue #1246) still clear it for re-injection on the next turn.
			if (planReferenceMessage) {
				this.#planReferenceSent = true;
			}
			const promptInput = new Set<AgentMessage>([
				message,
				...takenNextTurn,
				...(options?.prependsEntries ? (options.prependMessages ?? []) : []),
			]);
			for (const candidate of messages) if (!promptInput.has(candidate)) markDerived(candidate);
			if (options?.prependMessages && (isUserTurn || isUserQueuedMessage(message))) {
				for (const prelude of options.prependMessages) {
					this.#promptPreludes.set(prelude, true);
				}
			}
			try {
				const run = this.#recovery.promptAgentWithIdleRetry(
					messages,
					agentPromptOptions,
					() => {
						// `agent.prompt` claims streaming synchronously before its
						// first await: this callback fires exactly when this run
						// goes live (never on a busy-retry that waits behind an
						// autonomous run). A client prompt's claim wakes steers
						// parked on the dispatch so they admit into the run they
						// targeted.
						if (options?.clientOwned) {
							this.#clientRunClaimed = true;
							this.#wakeDispatchLiveWaiters();
						}
						options?.followUpBatch?.release();
					},
					prompt => {
						// Every claim, a re-claim after a busy wait included, checks the hold right before it: a refusal
						// accepted during setup or the wait stops an automatic start, and input without authority queued
						// meanwhile stays out of a run that only carries its own input.
						if (this.#refusalHolds(options.authority)) return Promise.reject(new ClaimHeldError());
						if (options.authority !== "explicit" || this.agent.state.isStreaming) {
							const busy = this.agent.state.isStreaming;
							const claimed = prompt();
							// Authority goes with the claim that takes the agent, never with a claim that waits behind a run.
							if (!busy && this.agent.state.isStreaming) {
								setupActive = false;
								runStarted = true;
								this.#runAdmittedAfterDispose = admittedAfterDispose;
								if (options.authority) this.#requestAuthority = true;
								this.#unacceptedPromptInput = promptInput;
							}
							return claimed;
						}
						this.#allowQueuedMessageDrainRetry();
						// The explicit prompt carries what refusals up to its stamp held, after it in its first request: held
						// next-turn messages and deliveries in its own messages, held queued input in that request's batch.
						if (!admittedAfterDispose) this.#releaseHeld(entryGeneration);
						const additions = admittedAfterDispose ? [] : this.#takeHeldAdditions(entryGeneration);
						messages.push(...additions);
						const claimed = prompt();
						if (this.agent.state.isStreaming) {
							setupActive = false;
							runStarted = true;
							this.#requestAuthority = true;
							this.#runAdmittedAfterDispose = admittedAfterDispose;
							this.#unacceptedPromptInput = promptInput;
							return claimed;
						}
						messages.splice(messages.length - additions.length, additions.length);
						this.#holdCarryAgain();
						return claimed;
					},
				);
				await run;
			} catch (error) {
				if (!(error instanceof ClaimHeldError)) throw error;
				if (planReferenceMessage) this.#planReferenceSent = false;
				return "held";
			} finally {
				this.#stats.setPendingSnapshot(undefined);
				// A notice no request of this prompt recorded (refused, aborted, or its claim never took the agent) goes back.
				for (const notice of takenNotices) this.#settlePendingNotice(notice);
			}
			if (!options?.skipPostPromptRecoveryWait) {
				await this.#waitForPostPromptRecovery(generation);
			}
			return true;
		} finally {
			if (!runStarted && takenNextTurn.length > 0 && this.#nextTurnResets === resetsAtTake) {
				const putBack =
					this.#inFlightEpoch === inFlightEpoch
						? takenNextTurn
						: takenNextTurn.filter(message => message.customType !== "session-stop-continuation");
				this.#pendingNextTurnMessages = [...putBack, ...this.#pendingNextTurnMessages];
			}
			setupActive = false;
			// The per-turn before_agent_start override lives only for this turn.
			this.#tools.clearTurnSystemPromptOverride();
			this.#usagePreflightReadyForNextModelCall = false;
			// Client ownership is released by #prompt's bracket, which settles
			// after this frame returns; its wake re-checks parked steers
			// against zero.
			this.#endInFlight(inFlightEpoch);
			if (this.#promptSetupAbortController === setupAbort) this.#promptSetupAbortController = undefined;
		}
	}

	/**
	 * Run a built-in slash command this subagent owns, appending its output to the
	 * subagent's transcript (shown to the operator, never sent to the model).
	 *
	 * Returns `true` when a command consumed `text`. Commands resolve through the
	 * shared subagent table ({@link isSubagentCommand}), so the set matches
	 * what a focused subagent view runs; TUI-only commands (no text `handle`) are
	 * skipped here.
	 */
	async #tryExecuteSubagentBuiltinCommand(text: string): Promise<boolean> {
		const parsed = parseSlashCommand(text);
		if (!parsed) return false;
		const command = lookupBuiltinSlashCommand(parsed.name);
		if (!command?.handle) return false;
		if (!isSubagentCommand(command.name, parsed.args)) return false;
		await command.handle(parsed, {
			session: this,
			sessionManager: this.sessionManager,
			settings: this.settings,
			cwd: this.sessionManager.getCwd(),
			output: async output => {
				await this.sendCustomMessage({
					customType: SUBAGENT_COMMAND_OUTPUT_TYPE,
					content: output,
					display: true,
					excludeFromContext: true,
				});
			},
			refreshCommands: () => {},
			reloadPlugins: () => this.refreshSkillsAndCommands(),
		});
		return true;
	}

	/**
	 * Try to execute an extension command: undefined when no command matches, else whether its handler ran or threw.
	 * `onRouted` fires once the command is found, before its handler runs. A `userInvoked` command came with explicit
	 * input: what its handler sends while it runs is that input too ({@link userCommandScope}).
	 */
	async #tryExecuteExtensionCommand(
		text: string,
		onRouted: (() => void) | undefined,
		userInvoked: boolean,
	): Promise<"ran" | "failed" | undefined> {
		if (!this.#extensionRunner) return undefined;

		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this.#extensionRunner.getCommand(commandName);
		if (!command) return undefined;
		onRouted?.();

		const ctx = this.#extensionRunner.createCommandContext(command.extensionPath);

		const scope = userInvoked ? { session: this, running: true } : undefined;
		try {
			await this.#extensionRunner.runScoped(() =>
				scope ? userCommandScope.run(scope, () => command.handler(args, ctx)) : command.handler(args, ctx),
			);
			return "ran";
		} catch (err) {
			// Emit error via extension runner
			this.#extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: callbackFailureText(err),
			});
			return "failed";
		} finally {
			if (scope) scope.running = false;
		}
	}

	#createCommandContext(): ExtensionCommandContext {
		if (this.#extensionRunner) {
			return this.#extensionRunner.createCommandContext();
		}

		// Frozen copies, as the extension runner hands out: extensions never edit the records `skill://` resolves.
		const getSkills = () => this.skills.map(readonlySkillCopy);
		return {
			ui: noOpUIContext,
			mode: "print",
			hasUI: false,
			cwd: this.sessionManager.getCwd(),
			sessionManager: this.sessionManager,
			modelRegistry: this.#modelRegistry,
			isProjectTrusted: () => true,
			// Used only when the session has no extension runner. `createAgentSession` always builds
			// one (carrying the real identity), so only hand-constructed sessions land here.
			agent: TOP_LEVEL_AGENT,

			model: this.model ?? undefined,
			models: createExtensionModelQuery(this.#modelRegistry, this.settings, () => this.model ?? undefined),
			isIdle: () => !this.isStreaming,
			abort: () => {
				void this.abort();
			},
			hasPendingMessages: () => this.queuedMessageCount > 0,
			shutdown: () => {
				// Await the idempotent dispose() before exiting so the browser
				// reaper and other bounded teardown complete — a fire-and-forget
				// `void this.dispose()` raced process.exit() and could leave an
				// OMP-owned Chromium alive (#5643).
				void this.dispose().finally(() => process.exit(0));
			},
			resolvePlanReview: () => false,
			getPendingPlanReview: () => undefined,
			openPlanReview: async () => false,
			resolveToolApproval: () => false,
			getPendingToolApprovals: () => [],
			getContextUsage: () => this.getContextUsage(),
			getContextBreakdown: () => computeSessionContextBreakdownWithSavings(this),
			getAsyncJobSnapshot: () => this.getAsyncJobSnapshot(),
			cancelAsyncJob: id => this.cancelAsyncJob(id),
			waitForIdle: () => this.waitForIdle(),
			newSession: async options => {
				const success = await this.newSession({ parentSession: options?.parentSession });
				if (!success) {
					return { cancelled: true };
				}
				if (options?.setup) {
					await options.setup(this.sessionManager);
				}
				return { cancelled: false };
			},
			branch: async entryId => {
				const result = await this.branch(entryId);
				return { cancelled: result.cancelled };
			},
			navigateTree: async (targetId, options) => {
				const result = await this.navigateTree(targetId, { summarize: options?.summarize });
				return { cancelled: result.cancelled };
			},
			compact: instructionsOrOptions => runExtensionCompact(this, instructionsOrOptions),
			switchSession: async sessionPath => {
				const success = await this.switchSession(sessionPath);
				return { cancelled: !success };
			},
			reload: async () => {
				await this.reload();
			},
			getSystemPrompt: () => this.systemPrompt,
			get skills() {
				return getSkills();
			},
			hideSkill: name => this.setSkillHidden(name, true),
			unhideSkill: name => this.setSkillHidden(name, false),
			runEphemeralTurn: args => this.runEphemeralTurn(args),
			// The SDK always builds a runner (which receives the annotations factory); this runner-less
			// context only exists for directly constructed sessions, which have no `/annotate` wiring.
			annotations: UNAVAILABLE_ANNOTATIONS,
			setInterval: (callback, ms, ...args) => this.#fallbackTimers().setInterval(callback, ms, ...args),
			setTimeout: (callback, ms, ...args) => this.#fallbackTimers().setTimeout(callback, ms, ...args),
			clearTimer: timer => this.#fallbackTimers().clear(timer),
		};
	}

	/** Lazily create the runner-less command-context timer registry (#5664). */
	#fallbackTimers(): ManagedTimers {
		this.#fallbackExtensionTimers ??= new ManagedTimers((event, error) =>
			logger.warn("Extension timer callback threw", { event, error }),
		);
		return this.#fallbackExtensionTimers;
	}

	/**
	 * Try to execute a custom command. Returns the prompt string if found, null otherwise.
	 * If the command returns void, returns empty string to indicate it was handled.
	 * A `userInvoked` command runs in {@link userCommandScope}, as a user-invoked extension command does.
	 */
	async #tryExecuteCustomCommand(text: string, userInvoked: boolean): Promise<string | null> {
		if (this.#customCommands.length === 0 && this.#mcpPromptCommands.length === 0) return null;

		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const argsString = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		// Find matching command
		const loaded =
			this.#customCommands.find(c => c.command.name === commandName) ??
			this.#mcpPromptCommands.find(c => c.command.name === commandName);
		if (!loaded) return null;

		// Get command context from extension runner (includes session control methods)
		const baseCtx = this.#createCommandContext();
		const controller = new AbortController();
		this.#commandAbortControllers.add(controller);
		const ctx = {
			...baseCtx,
			hasQueuedMessages: baseCtx.hasPendingMessages,
			signal: controller.signal,
		} as unknown as CustomCommandContext;

		const scope = userInvoked ? { session: this, running: true } : undefined;
		try {
			const args = parseCommandArgs(argsString);
			// Commands that consult findScopedSettings, including /review, must see this
			// session's cache kill switch instead of the default enabled cache.
			const execute = () => loaded.command.execute(args, ctx, argsString);
			const result = await withActiveSettings(this.settings, () =>
				scope ? userCommandScope.run(scope, execute) : execute(),
			);
			// If result is a string, it's a prompt to send to LLM
			// If void/undefined, command handled everything
			return result ?? "";
		} catch (err) {
			// The command's own abort ends it without an error; anything else it throws is still reported.
			const aborted =
				controller.signal.aborted &&
				(err === controller.signal.reason || (err instanceof Error && err.name === "AbortError"));
			if (aborted) return "";
			// Emit error via extension runner
			if (this.#extensionRunner) {
				this.#extensionRunner.emitError({
					extensionPath: `custom-command:${commandName}`,
					event: "command",
					error: callbackFailureText(err),
				});
			} else {
				logger.error("Custom command failed", { commandName, error: err });
			}
			return ""; // Command was handled (with error)
		} finally {
			this.#commandAbortControllers.delete(controller);
			if (scope) scope.running = false;
		}
	}

	/**
	 * Queue a steering message to interrupt the agent mid-run.
	 */
	async steer(text: string, images?: ImageContent[], options?: SteerOptions): Promise<void> {
		if (text.startsWith("/")) {
			this.#throwIfExtensionCommand(text);
		}

		const expanded = this.#expandKeepingAtoms(text, text, options?.richText, value =>
			expandPromptTemplate(value, [...this.#promptTemplates]),
		);
		// Stamp before image preprocessing so a queued image steer measures from
		// the operator's submission, not after the vision-model description.
		const submittedAt = Date.now();
		const preparing = this.#queueUserMessage(expanded.text, images, "steer", {
			timestamp: submittedAt,
			attribution: options?.attribution,
			richText: expanded.richText,
			audios: options?.audios,
			rawText: text,
			onPromptQueued: options?.onPromptQueued,
			authority: this.#entryAuthority("prompt", options),
			entryGeneration: this.#hold.stamp(),
		});
		const tracked = preparing.then(
			() => {},
			() => {},
		);
		this.#preparingSteers.add(tracked);
		try {
			await preparing;
		} finally {
			this.#preparingSteers.delete(tracked);
		}
	}

	/**
	 * The session-agent notice for a user message queued now in `mode`: the `m<N>` agents its
	 * expanded `text` references that no notice in context or queued ahead of it announces.
	 * Other roster changes ride the next direct prompt, so a message queued in another queue
	 * never repeats them.
	 */
	#takeQueuedSessionAgentNotice(
		text: string,
		mode: "steer" | "followUp" | "aside" | undefined,
	): CustomMessage | undefined {
		const referenced = referencedModelAgents(text);
		if (referenced.size === 0) return undefined;
		return this.#tools.takeSessionAgentNotice(this.#queuedAhead(mode), referenced);
	}

	/**
	 * Queued messages that reach the model before one queued now in `mode`: batches
	 * already being delivered, the steering queue, and for a follow-up the follow-up
	 * queue. Asides fold in on their own schedule, so nothing counts as ahead of them.
	 */
	#queuedAhead(mode: "steer" | "followUp" | "aside" | undefined): AgentMessage[] {
		if (mode !== "steer" && mode !== "followUp") return [];
		const ahead = this.agent.peekUndeliveredQueuedMessages();
		ahead.push(...this.agent.peekSteeringQueue());
		if (mode === "followUp") ahead.push(...this.agent.peekFollowUpQueue());
		return ahead;
	}

	/**
	 * Queue a follow-up message to process after the agent would otherwise stop.
	 * Set `options.synthetic` to enqueue a hidden developer message (agent-attributed
	 * by default) instead of a user-attributed follow-up; the plan-approval flow
	 * uses this to land its execution directive behind a queued user turn without
	 * flipping advisor auto-resume.
	 */
	async followUp(text: string, images?: ImageContent[], options?: FollowUpOptions): Promise<void> {
		if (text.startsWith("/")) {
			this.#throwIfExtensionCommand(text);
		}

		const expand = (value: string) =>
			options?.expandPromptTemplates === false ? value : expandPromptTemplate(value, [...this.#promptTemplates]);
		// Stamp before image preprocessing so a queued image follow-up measures
		// from the operator's submission.
		const submittedAt = Date.now();
		const authority = this.#entryAuthority("prompt", options);
		const entryGeneration = this.#hold.stamp();
		if (!options?.synthetic) {
			const expanded = this.#expandKeepingAtoms(text, text, options?.richText, expand);
			await this.#queueUserMessage(expanded.text, images, "followUp", {
				timestamp: submittedAt,
				attribution: options?.attribution,
				richText: expanded.richText,
				audios: options?.audios,
				rawText: text,
				onPromptQueued: options?.onPromptQueued,
				authority,
				entryGeneration,
			});
			return;
		}
		// Synthetic branch: agent-initiated hidden developer message. Bypass
		// #queueUserMessage (which clears advisor auto-resume suppression and
		// enqueues as a user-role message) and place the developer message
		// directly on the follow-up queue.
		const normalizedImages = await this.#normalizeImagesForModel(images);
		const content: (TextContent | ImageContent)[] = [{ type: "text", text: expand(text) }];
		if (normalizedImages?.length) {
			content.push(...normalizedImages);
		}
		// An outside request stamps this agent-written directive without relabeling it.
		this.#allowQueuedMessageDrainRetry();
		const directive: AgentMessage = {
			role: "developer",
			content,
			attribution: options.attribution ?? "agent",
			timestamp: Date.now(),
			// Run-initiating synthetic prompt (e.g. approved-plan execution queued
			// behind a busy turn): replay uses the marker to clear the preceding
			// user's prompt anchor, matching the live agent_start clear.
			synthetic: true,
		};
		if (authority) this.#authorizedInput.add(directive);
		this.agent.followUp(directive);
		this.#hold.enqueue([directive], authority, entryGeneration);
		options.onPromptQueued?.([directive]);
		this.#scheduleIdleQueueDrain();
	}

	/**
	 * Atomically enqueue a user-authored message onto the steering or follow-up
	 * queue of the currently running turn. The primitive behind the ACP
	 * `_session/steering` extension method (`packages/coding-agent/src/modes/acp/acp-agent.ts`).
	 *
	 * The busy-check is not a TOCTOU snapshot: the message is admitted through
	 * `#queueUserMessage`, which — for this admission — re-checks liveness after
	 * its awaits (image normalization) and never schedules
	 * the idle queue drain, so:
	 *
	 * - a run that settled mid-admission classifies as `false` (not admitted)
	 *   and the caller keeps its content — no invisible autonomous continuation
	 *   can claim it;
	 * - a run that stays live owns delivery: its agent loop polls the steering
	 *   queue at tool-batch and model-call boundaries.
	 *
	 * Everything else that enqueues user input (`prompt()`, `steer()`,
	 * `followUp()`, the idle paths) schedules the idle drain as before; only
	 * this admission does not, because it only ever targets a live run.
	 *
	 * @returns `true` when the message was admitted onto the live run's queue;
	 *   `false` when no run was live at (or survived) admission.
	 */
	async joinActiveTurn(
		text: string,
		images?: ImageContent[],
		options?: { queue?: "steering" | "followUp"; origin?: InputOrigin },
	): Promise<boolean> {
		const authority = this.#entryAuthority("prompt", options);
		const entryGeneration = this.#hold.stamp();
		// Liveness first: an idle session hands the content back
		// (`promptRequired` at the ACP bridge) without validating it — the
		// host resubmits through session/prompt, the only path that can
		// execute an extension slash command anyway. `#abortInProgress` is
		// set synchronously at abort() entry, before its first await, so this
		// read is race-free against a concurrent cancel; a steer admitted
		// during the abort window would land in the post-abort
		// stranded-message drain, whose continuation has no owner on the
		// client side (the ACP promptTurn has already settled and
		// unsubscribed) — refuse instead so the caller keeps its content.
		if (this.#abortInProgress) return false;
		// A client-owned prompt must own the run: `#clientPromptInFlightCount`
		// is raised by `#prompt` (the session.prompt — ACP session/prompt —
		// path) synchronously at submission, before any dispatch
		// preprocessing (commands, normalization), and
		// held across setup and the live run. Autonomous in-flight brackets
		// (IRC wakes, idle yield injections, scheduler continuations,
		// agent-initiated turns, auto-continues, queued-hidden drains) raise
		// the general `#promptInFlightCount` but never this one: their output
		// has no client forwarder (`#handlePromptEvent` drops events with no
		// promptTurn), so a steer admitted into one would answer invisibly
		// and be reported `injected`. Refuse instead — the host keeps its
		// content and resubmits through session/prompt.
		if (this.#clientPromptInFlightCount === 0) return false;
		if (text.startsWith("/")) {
			this.#throwIfExtensionCommand(text);
		}
		// Park-until-live: a steer that lands while the owning prompt is
		// still dispatching (setup awaits; `agent.state.isStreaming` not
		// yet raised) cannot inject mid-dispatch, and refusing it back to
		// the host loses it — agent-shell answers `promptRequired` while
		// busy by interrupting the very turn the steer targeted. Hold it
		// until the owning prompt goes live, then admit: the steer injects
		// at the first batch boundary of the run it was meant for, and the
		// ACP bridge answers `injected`.
		if (!this.#clientRunIsLive()) {
			for (;;) {
				await this.#waitForPromptDispatchLive();
				// The owning prompt settled without going live (setup
				// failure, abort, disposal) or an abort took the window:
				// keep the caller's content instead of injecting into a
				// dead run.
				if (this.#abortInProgress || this.#clientPromptInFlightCount === 0) return false;
				if (this.#clientRunIsLive()) break;
				// The client prompt is still dispatching behind an
				// autonomous run (e.g. an IRC wake its busy-retry is
				// waiting out) that has since ended: keep parking — only
				// the client run's own claim (the dispatch-live wake)
				// admits, never an autonomous run's streaming.
			}
		}
		const mode = options?.queue === "followUp" ? "followUp" : "steer";
		return await this.#queueUserMessage(expandPromptTemplate(text, [...this.#promptTemplates]), images, mode, {
			timestamp: Date.now(),
			rawText: text,
			requireActiveRun: true,
			skipIdleDrain: true,
			authority,
			entryGeneration,
		});
	}

	/**
	 * Hold steer, follow-up and IRC wake turns across a teardown. Mode exits
	 * resume queued input with the restored tools; a rewind discards it.
	 */
	async withQueueDrainPaused(teardown: () => Promise<void>): Promise<void> {
		this.#queueDrainPauseDepth++;
		try {
			await teardown();
		} finally {
			this.#queueDrainPauseDepth--;
			if (this.#queueDrainPauseDepth === 0) {
				this.#scheduleIdleQueueDrain();
				this.#resumeStrandedIrcAsides();
			}
		}
	}

	async #queueUserMessage(
		text: string,
		images: ImageContent[] | undefined,
		mode: "steer" | "followUp" | "aside",
		options: {
			timestamp?: number;
			attribution?: MessageAttribution;
			prependMessages?: readonly CustomMessage[];
			/** Text the caller originally submitted, before slash/custom-command
			 *  rewriting, prompt-template expansion, or `^model` mention substitution.
			 *  Recorded via `#queuedMessageRawText` so `removeQueuedMessage` can match
			 *  it later. Defaults to `text` (the common case: no transformation ran,
			 *  so raw and queued content are identical). */
			rawText?: string;
			/** Original structured prompt for raw queue admission, or a previously prepared input. */
			richText?: readonly RichTextPart[];
			audios?: AudioContent[];
			preparedInput?: PreparedUserInput;
			/** Set only when image normalization already ran for this prompt; its presence suppresses it here. */
			preprocessed?: { images?: ImageContent[] };
			/** Queue the developer message a synthetic prompt sends ({@link PromptOptions.synthetic}). */
			synthetic?: boolean;
			/** {@link PromptOptions.userInitiated} of the queued prompt. */
			userInitiated?: boolean;
			/** Called synchronously once the message is pushed onto its queue. See {@link PromptOptions.onPromptAdmitted}. */
			onPromptAdmitted?: () => void;
			/** Called synchronously with the messages pushed onto the queue. See {@link PromptOptions.onPromptQueued}. */
			onPromptQueued?: (queued: readonly AgentMessage[]) => void;
			/**
			 * `joinActiveTurn` admission: the caller treats "not admitted" as "keep
			 * your content". A run that settled while image normalization
			 * was in flight must not strand a late message on an idle
			 * queue (the idle drain is skipped via `skipIdleDrain`), so classify
			 * as not-admitted instead. Synchronous from this check to the enqueue —
			 * no interleaving drain can race it.
			 */
			requireActiveRun?: boolean;
			/**
			 * `joinActiveTurn` admission: never schedule the idle queue drain —
			 * the live run owns delivery (its loop polls the steering queue at
			 * batch/model-call boundaries), and a message admitted while no run
			 * streams must not auto-continue as an autonomous turn.
			 */
			skipIdleDrain?: boolean;
			/**
			 * `#promptGeneration` captured when prompt() took this submission. abort() (or a
			 * history rewrite) bumps it; if that lands while images are being prepared, the
			 * message is not queued, matching prompt()'s idle drop.
			 */
			promptGeneration?: number;
			/**
			 * What this message may do after a refused run ({@link InputAuthority}), decided at its entry: explicit input
			 * also releases what refused requests withheld; input without authority only lifts the drain's retry latch.
			 */
			authority: InputAuthority | undefined;
			/** The refusal generation stamped at the public entry, before any await ({@link RefusalHold.stamp}). */
			entryGeneration: number;
		},
	): Promise<boolean> {
		while (this.#projectMoveInput) await this.#projectMoveInput.promise;
		using _writer = this.#independentMoveWriter.enter();
		const attribution = options.attribution ?? "user";
		// As in prompt(), a synthetic prompt is a user turn only when the user initiated it.
		const userTurn = options.userInitiated ?? !options.synthetic;
		// A user's steer or follow-up is the feedback a refused plan waits for.
		if (attribution === "user" && userTurn && mode !== "aside") this.#planDecisionAwaitsUser = false;
		const timestamp = options.timestamp;
		const raw = options.rawText ?? text;
		const rawText = this.#providerBoundary.obfuscateText(raw) ?? raw;
		const preprocessed = options.preprocessed;
		// Captured before any await below so the aside branch can detect a
		// newSession()/switchSession() that completed while image normalization
		// was in flight and drop a record that would otherwise land in a
		// different session's queue.
		const sessionGeneration = this.#sessionGeneration;
		const { authority } = options;
		const input =
			options?.preparedInput ??
			(await this.#prepareUserInput(text, options?.richText, attribution === "user", {
				images,
				audios: options?.audios,
			}));
		const richText = input.richText;
		const notice =
			!options?.preparedInput && attribution === "user"
				? this.#takeQueuedSessionAgentNotice(input.model, mode)
				: undefined;
		const prependMessages = options?.prependMessages ?? (notice ? [notice] : []);
		// A queued user message (RPC/SDK/collab steer or follow-up, or a typed message
		// while streaming) is a deliberate resume; re-enable advisor auto-resume that
		// a user interrupt suppressed. An aside is non-interrupting by design — it must
		// not re-enable auto-resume a user interrupt deliberately suppressed, so it stays
		// user-driven (folds into context via #resumeStrandedIrcAsides's post-interrupt
		// branch) until the next deliberate steer/follow-up/prompt, matching the
		// sendCustomMessage aside path (queueAside), which never touches this flag.
		if (mode !== "aside" && userTurn) this.#advisors.autoResumeSuppressed = false;
		// The pre-dispatch re-check in prompt() arrives with normalization already done.
		const imagesWithKeptVideos = preprocessed ? images : await this.#ensureKeptVideoFiles(images);
		const attachmentSourceNotices = this.#createAttachmentSourceNotices(
			imagesWithKeptVideos,
			timestamp ?? Date.now(),
			input.imageRefs,
			options?.audios,
			input.audioRefs,
		);
		const normalizedImages = preprocessed
			? preprocessed.images
			: await this.#normalizeImagesForModel(imagesWithKeptVideos);
		const content: UserContentBlock[] = [{ type: "text", text: options.synthetic ? input.model : input.display }];
		if (normalizedImages?.length) {
			content.push(...normalizedImages);
		}
		if (options?.audios?.length) {
			content.push(...options.audios);
		}
		if (
			(mode !== "aside" && this.#sessionGeneration !== sessionGeneration) ||
			(options?.promptGeneration !== undefined && this.#promptGeneration !== options.promptGeneration)
		) {
			return false;
		}
		// `joinActiveTurn` admission: after every await above, the run that was
		// live at call time may have settled — or `abort()` may have started
		// (its `#abortInProgress` flag is raised synchronously at entry, while
		// `isStreaming` can stay true until cleanup drains) — or, with
		// `requireActiveRun`, the CLIENT turn that admitted this steer may
		// have settled during the preprocessing awaits while an autonomous
		// wake (IRC, scheduler) took over `isStreaming`. Classify either as
		// not-admitted so the caller (the ACP bridge) keeps its content for the
		// host; the enqueue below is synchronous, so nothing interleaves
		// between this check and the message landing on the queue.
		if (options?.requireActiveRun && (this.#abortInProgress || !this.#clientRunIsLive())) {
			return false;
		}
		if (mode === "aside") {
			if (await this.#sessionGenerationChanged(sessionGeneration)) return false;
			if (authority === "explicit") this.#allowQueuedMessageDrainRetry();
			const records: AgentMessage[] = [...prependMessages, ...attachmentSourceNotices];
			const userMessage: AgentMessage = {
				role: "user",
				content,
				...(richText && { richText }),
				attribution,
				timestamp: timestamp ?? Date.now(),
			};
			if (this.activeVoiceCall) markDuringLiveCall(userMessage);
			this.#queuedMessageRawText.set(userMessage, rawText);
			records.push(userMessage);
			if (authority) for (const record of records) this.#authorizedInput.add(record);
			this.#irc.queueAside(records);
			this.#hold.enqueue(records, authority, options.entryGeneration);
			options?.onPromptAdmitted?.();
			// The awaits above (image normalization) can span the run's
			// settle, so the run may already be idle by the time the record lands in the aside
			// queue with no loop left to drain it. Resuming here is a no-op while streaming and
			// wakes/folds correctly once idle (see #resumeStrandedIrcAsides).
			this.#resumeStrandedIrcAsides();
			return true;
		}
		// The session-agent notice rides in prependMessages (from prompt() or
		// #expandQueuedMentions), so it arrives alongside the user message in the same turn (#14093).
		this.#allowQueuedMessageDrainRetry();
		const queued = this.#pushQueuedUserMessage(
			mode,
			[...prependMessages, ...attachmentSourceNotices],
			content,
			attribution,
			timestamp ?? Date.now(),
			rawText,
			richText,
			{ synthetic: options.synthetic, userInitiated: options.userInitiated },
		);
		if (authority) for (const message of queued) this.#authorizedInput.add(message);
		this.#hold.enqueue(queued, authority, options.entryGeneration);
		options?.onPromptQueued?.(queued);
		options?.onPromptAdmitted?.();
		// joinActiveTurn admission must never start an autonomous turn: the
		// live run owns delivery, and an idle queue stays put until the host
		// decides what to do with its content.
		if (!options?.skipIdleDrain) {
			this.#scheduleIdleQueueDrain();
		}
		return true;
	}

	/**
	 * The message a prompt sends: a synthetic prompt ({@link PromptOptions.synthetic}) is a developer message, anything
	 * else a user turn.
	 */
	#promptMessage(
		content: UserContentBlock[],
		attribution: MessageAttribution,
		timestamp: number,
		form: { richText?: readonly RichTextPart[]; steering?: boolean; synthetic?: boolean; userInitiated?: boolean },
	): AgentMessage {
		const message: AgentMessage = form.synthetic
			? {
					role: "developer",
					content,
					attribution,
					timestamp,
					synthetic: true,
					userInitiated: form.userInitiated === true ? true : undefined,
				}
			: {
					role: "user",
					content,
					...(form.richText && { richText: form.richText }),
					...(form.steering && { steering: true }),
					attribution,
					timestamp,
				};
		if (this.activeVoiceCall) markDuringLiveCall(message);
		return message;
	}

	/**
	 * Publish a prompt's message after its hidden companions on the steering or follow-up queue,
	 * without yielding: removal owns contiguous companions. Returns the published group.
	 */
	#pushQueuedUserMessage(
		mode: "steer" | "followUp",
		companions: readonly AgentMessage[],
		content: UserContentBlock[],
		attribution: MessageAttribution,
		timestamp: number,
		rawText: string,
		richText?: readonly RichTextPart[],
		prompt?: Pick<PromptOptions, "synthetic" | "userInitiated">,
	): AgentMessage[] {
		// The caller decides the release origin before it publishes: see #queueUserMessage.
		const prompted = this.#promptMessage(content, attribution, timestamp, {
			...prompt,
			richText,
			steering: mode === "steer",
		});
		this.#queuedMessageRawText.set(prompted, rawText);
		const group = [...companions, prompted];
		if (mode === "followUp") {
			for (const message of group) this.agent.followUp(message);
			return group;
		}
		for (const message of group) this.agent.steer(message);
		// Wake any listener parked on steering arrival (the ACP permission
		// gate): the message is on the queue now, so its wait ends even
		// though the streaming boundary poll has not run yet. The whole
		// admitted group rides along so the gate promotes exactly these
		// messages — never an agent-authored steer that happened to be
		// enqueued in the same window without firing the signal.
		this.#fireSteeringArrival(group);
		return group;
	}

	/**
	 * The {@link PromptOptions.followUps} batch for one prompt, or undefined without follow-ups. It inherits the prompt's
	 * authority and the refusal generation read at the prompt's entry.
	 */
	#createPromptFollowUps(
		drafts: readonly PromptFollowUp[] | undefined,
		authority: InputAuthority | undefined,
		entryGeneration: number,
	): PromptFollowUps | undefined {
		if (!drafts?.length) return undefined;
		return new PromptFollowUps(drafts, released => {
			this.#advisors.autoResumeSuppressed = false;
			// The batch inherits the leading input's authority.
			if (released.length > 0 && authority === "explicit") this.#allowQueuedMessageDrainRetry();
			const timestamp = Date.now();
			for (const item of released) {
				const authorized = item.richText && this.#authorizeMentions(item.richText, this.sessionId);
				const bound = this.#atomRefs.bindSubmission(authorized, item.images);
				const rich = bound.richText;
				const text = rich ? richTextToLlmText(rich, { obfuscator: this.#obfuscator }) : item.modelText;
				const notice = this.#takeQueuedSessionAgentNotice(text, "followUp");
				const attachments = this.#createAttachmentSourceNotices(item.images, timestamp, bound.imageRefs);
				const queued = this.#pushQueuedUserMessage(
					"followUp",
					notice ? [notice, ...attachments] : attachments,
					item.content,
					"user",
					timestamp,
					item.rawText,
					rich,
				);
				if (authority) for (const message of queued) this.#authorizedInput.add(message);
				this.#hold.enqueue(queued, authority, entryGeneration);
			}
			this.#scheduleIdleQueueDrain();
		});
	}

	async #preparePromptFollowUps(batch: PromptFollowUps): Promise<void> {
		const sessionId = this.sessionId;
		await batch.prepare(async draft => {
			const text = typeof draft === "string" ? draft : draft.text;
			const images = typeof draft === "string" ? undefined : draft.images;
			const expanded = this.#expandKeepingAtoms(
				text,
				text,
				typeof draft === "string" ? undefined : draft.richText,
				value => expandPromptTemplate(value, [...this.#promptTemplates]),
			);
			const input = await this.#prepareUserInput(expanded.text, expanded.richText, true, { deferMentions: true });
			const normalized = await this.#normalizeImagesForModel(images);
			if (sessionId !== this.sessionId) throw new PromptDroppedError();
			return {
				rawText: this.#providerBoundary.obfuscateText(text) ?? text,
				modelText: input.model,
				richText: input.richText,
				content: [{ type: "text", text: input.display }, ...(normalized ?? [])],
				images,
				attachments: [],
			};
		});
	}

	/** The follow-up queue cannot hold extension commands: refuse the batch before any of it is sent. */
	#rejectQueuedExtensionCommands(drafts: readonly PromptFollowUp[] | undefined): void {
		for (const item of drafts ?? []) {
			const text = typeof item === "string" ? item : item.text;
			if (text.startsWith("/")) this.#throwIfExtensionCommand(text);
		}
	}

	/**
	 * Hand a prompt that never reached the agent back to the host, with the follow-ups
	 * that rode on it. Synthetic prompts only release their follow-ups.
	 */
	#reportDroppedPrompt(
		text: string,
		options: Pick<PromptOptions, "images" | "richText" | "synthetic"> | undefined,
		followUps: PromptFollowUps | undefined,
		reason?: string,
	): void {
		const unsent = followUps?.handBack() ?? [];
		if (options?.synthetic) return;
		this.#promptDropped?.({
			text: this.#providerBoundary.obfuscateText(text) ?? text,
			...(options?.richText && { richText: options.richText }),
			...(options?.images?.length && { images: options.images }),
			...(reason !== undefined && { reason }),
			...(unsent.length > 0 && { followUps: unsent }),
		});
	}

	/**
	 * Resolvers parked on reserved-but-dispatching client prompts going live
	 * (or settling without streaming): `joinActiveTurn` parks a mid-dispatch
	 * steer here instead of refusing it, so the steer injects at the owning
	 * run's first batch boundary. Fired from the client prompt's own
	 * `agent.prompt` claim (the `onClaimed` hook in
	 * `#promptAgentWithIdleRetry` — an autonomous run's streaming never
	 * fires it), and from `#endInFlight`/`#resetInFlight` when the count
	 * drains without the client run ever going live (setup failure, abort,
	 * disposal).
	 */
	#dispatchLiveWaiters = new Set<() => void>();

	/**
	 * Park until the dispatching CLIENT prompt goes live or settles. No-op
	 * when no client prompt is in flight — an autonomous run streaming in
	 * the meantime is not a go-live for a parked steer and must not un-park
	 * it (`joinActiveTurn`'s loop decides admission from the client claim
	 * wake alone).
	 */
	async #waitForPromptDispatchLive(): Promise<void> {
		if (this.#clientPromptInFlightCount === 0) return;
		const gate = Promise.withResolvers<void>();
		const wake = (): void => {
			this.#dispatchLiveWaiters.delete(wake);
			gate.resolve();
		};
		this.#dispatchLiveWaiters.add(wake);
		// Double-checked after registration: the client prompt may have
		// settled between the caller's reads and this registration.
		if (this.#clientPromptInFlightCount === 0) wake();
		else await gate.promise;
	}

	/** A client prompt's run claimed the agent and is still streaming. */
	#clientRunIsLive(): boolean {
		return this.#clientRunClaimed && this.agent.state.isStreaming;
	}

	/** Resolve every parked dispatch-live waiter (streaming rose, or drained). */
	#wakeDispatchLiveWaiters(): void {
		for (const wake of this.#dispatchLiveWaiters) wake();
		this.#dispatchLiveWaiters.clear();
	}

	/**
	 * Aborted (and replaced) once per user steering-message arrival. The ACP
	 * permission gate (`SessionTools.#wrapToolForAcpPermission`) races a wait
	 * on this signal against its elicit, so a steer sent while a permission
	 * dialog is open ends the wait: the elicit is superseded, its tool call
	 * throws, and the queued message is injected at the next batch boundary
	 * instead of sitting behind the dialog until the user answers. A fire while
	 * no listener is parked is a no-op (the fresh controller replaces the old).
	 */
	#steeringArrivalController = new AbortController();

	/** User arrival groups retained in admission order while queued. */
	#steeringArrivalPendingGroups: (readonly AgentMessage[])[] = [];

	#steeringArrivalSignal(): AbortSignal {
		return this.#steeringArrivalController.signal;
	}

	#pruneSteeringArrivals(): void {
		if (this.#steeringArrivalPendingGroups.length === 0) return;
		// Dequeued messages can still be restored after abort, including live steering.
		const queued = new Set([...this.agent.peekSteeringQueue(), ...this.agent.peekUndeliveredQueuedMessages()]);
		this.#steeringArrivalPendingGroups = this.#steeringArrivalPendingGroups.filter(group =>
			group.some(message => queued.has(message)),
		);
	}

	/** Promotes every still-queued user arrival, in admission order; false when none is queued. */
	#steeringArrivalPromote(): boolean {
		if (this.#steeringArrivalPendingGroups.length === 0) return false;
		const queued = new Set(this.agent.peekSteeringQueue());
		const messages = this.#steeringArrivalPendingGroups.flat().filter(message => queued.has(message));
		if (messages.length === 0) return false;
		this.agent.prioritizeSteering(messages);
		return true;
	}

	#fireSteeringArrival(admitted: readonly AgentMessage[]): void {
		const previous = this.#steeringArrivalController;
		this.#pruneSteeringArrivals();
		this.#steeringArrivalPendingGroups.push(admitted);
		this.#steeringArrivalController = new AbortController();
		previous.abort();
	}

	#scheduleIdleQueueDrain(): void {
		this.#scheduleQueuedMessageDrain();
	}

	/**
	 * Whether an automatic queue drain may deliver queued input now: some is queued that no refused request withheld
	 * (`Agent.hasDeliverableQueuedMessages`), and no denial blocked draining ({@link #queuedMessageDrainBlocked}) since
	 * new input last allowed it. A drain reads it when it is scheduled, when it runs and after it waits.
	 */
	#queuedInputDrainable(): boolean {
		return !this.#queuedMessageDrainBlocked && this.agent.hasDeliverableQueuedMessages();
	}

	#scheduleQueuedMessageDrain(): void {
		if (
			this.#queuedMessageDrainScheduled ||
			this.#queueDrainPauseDepth > 0 ||
			!this.#canAutoContinueForFollowUp() ||
			!this.#queuedInputDrainable()
		) {
			return;
		}
		this.#queuedMessageDrainScheduled = true;
		// The attempt owns the identities captured before it awaits, not whatever happens to be queued when it settles.
		let cohort: QueuedMessageCohort | undefined;
		this.#scheduleAgentContinue({
			source: "queued-message-drain",
			queuedOnly: true,
			shouldContinue: () => {
				this.#queuedMessageDrainScheduled = false;
				if (
					this.#queueDrainPauseDepth !== 0 ||
					!this.#canAutoContinueForFollowUp() ||
					!this.#queuedInputDrainable()
				) {
					return false;
				}
				cohort = this.#captureQueuedMessageCohort();
				return true;
			},
			onSkip: () => {
				this.#queuedMessageDrainScheduled = false;
			},
			onError: () => {
				this.#queuedMessageDrainScheduled = false;
				if (cohort) this.#settleQueuedMessageHold(cohort, true);
			},
		});
	}

	/**
	 * Gate for idle-path queued-message auto-continue (see `#scheduleQueuedMessageDrain`).
	 */
	#canAutoContinueForFollowUp(): boolean {
		if (this.isRetrying) return false;
		// An ACP client that defers agent-initiated turns owns turn
		// lifecycle, and a queued steer/follow-up may only resume while a
		// CLIENT prompt owns the turn: `#clientPromptInFlightCount` covers
		// exactly `#promptWithMessage` brackets, so a drain scheduled inside
		// that bracket continues under the owning prompt — the client sees
		// and can cancel it. Autonomous brackets (IRC wakes, idle injections,
		// scheduler continuations) do not count: a drain there would be an
		// autonomous run the client can neither see nor cancel. Inside a client
		// bracket the ordinary streaming and user-interrupt gates still apply.
		if (this.#clientBridge?.deferAgentInitiatedTurns === true && this.#clientPromptInFlightCount === 0) {
			return false;
		}
		if (this.isStreaming) return false;
		// A deliberate user interrupt holds follow-ups until explicit input resumes the
		// session. A queued steer may still wake it; the drain starts with queued input
		// regardless of the existing context tail.
		return this.agent.peekSteeringQueue().length > 0 || !this.#advisors.autoResumeSuppressed;
	}

	queueDeferredMessage(message: CustomMessage): void {
		this.#queueHiddenNextTurnMessage(message, true);
	}

	/**
	 * Opens the channel for the `notify` matches of a background job this session
	 * started. Each batch sent through it queues as an `async-notify` notice and
	 * is delivered like the job's result: it starts a turn when the session is
	 * idle, injects between requests otherwise, and ends a blocked `wait`. The
	 * manager routes managed channels to the current owner, including after handoff.
	 * An unmanaged channel belongs only to the transcript that opened it.
	 */
	openAsyncNotify(job: AsyncNotifySource): (batch: NotifyBatch) => void {
		const manager = this.#asyncJobManager;
		const row = manager?.getJob(job.id);
		if (manager && row?.ownerId) {
			const { id, command, pattern } = job;
			const generation = row.generation;
			return batch => manager.notifyJob({ ...batch, id, generation, command, pattern });
		}
		const epoch = this.#asyncDeliveryEpoch;
		return batch => {
			if (this.#isDisposed || epoch !== this.#asyncDeliveryEpoch) return;
			this.yieldQueue.enqueue<AsyncNotifyEntry>(ASYNC_NOTIFY_MESSAGE_TYPE, { ...job, ...batch });
		};
	}

	#receiveJobNotify(batch: JobNotify): void {
		const manager = this.#asyncJobManager;
		const row = manager?.getJob(batch.id);
		if (
			this.#isDisposed ||
			!manager ||
			!row ||
			row.generation !== batch.generation ||
			row.ownerId !== this.#agentId ||
			this.#staleJobDelivery(manager, row)
		)
			return;
		this.yieldQueue.enqueue<AsyncNotifyEntry>(
			row.holdsRun === false ? "passive-job-notify" : ASYNC_NOTIFY_MESSAGE_TYPE,
			{
				...batch,
				type: "bash",
				running: () => manager.getJob(batch.id)?.status === "running",
			},
		);
	}

	/**
	 * Queues one batch of `notify` matches from a supervised service, delivered
	 * like {@link openAsyncNotify}'s. A service outlives transcripts, so the
	 * batch names the session id that owns it (`entry.owner`) and is dropped
	 * unless that session holds the transcript when the notice is built.
	 */
	queueServiceNotify(entry: AsyncNotifyEntry): void {
		if (this.#isDisposed) return;
		this.yieldQueue.enqueue<AsyncNotifyEntry>(ASYNC_NOTIFY_MESSAGE_TYPE, entry);
	}

	queueLaunchCompletion(notification: DaemonCompletionEvent): Promise<void> {
		if (this.#isDisposed) return Promise.reject(new Error("Session disposed before launch completion delivery"));
		const delivered = this.yieldQueue.enqueueWithReceipt<LaunchCompletionEntry>(
			LAUNCH_COMPLETION_MESSAGE_TYPE,
			notification,
		);
		this.yieldQueue.requestIdleFlush();
		return delivered;
	}

	#queueHiddenNextTurnMessage(message: CustomMessage, triggerTurn: boolean, authorized = false): void {
		this.#pushPendingNextTurnMessage(message);
		if (authorized) this.#authorizedInput.add(message);
		if (!triggerTurn) return;
		const generation = this.#promptGeneration;
		if (this.#scheduledHiddenNextTurnGeneration === generation) {
			return;
		}
		this.#scheduledHiddenNextTurnGeneration = generation;
		this.#schedulePostPromptTask(
			async signal => {
				if (this.#scheduledHiddenNextTurnGeneration === generation) {
					this.#scheduledHiddenNextTurnGeneration = undefined;
				}
				if (this.#pendingNextTurnMessages.length === 0) {
					return;
				}
				// A turn asked for while a run streams starts once that run ends. After a refused run it carries only the
				// messages with authority, as their own input; the rest wait for the next explicit prompt.
				await this.agent.waitForIdle();
				// Cancelled during that wait: a turn started now would run inside the abort that awaits this task.
				if (signal.aborted) return;
				try {
					await this.#promptQueuedHiddenNextTurnMessages();
				} catch {
					// Leave the hidden next-turn messages queued for the next explicit prompt.
				}
			},
			{
				generation,
				// The task decides once the run it waits for has ended.
				afterRefusal: "explicit",
				onSkip: () => {
					if (this.#scheduledHiddenNextTurnGeneration === generation) {
						this.#scheduledHiddenNextTurnGeneration = undefined;
					}
				},
			},
		);
	}

	async #promptQueuedHiddenNextTurnMessages(): Promise<void> {
		const authority = this.#refusalInForce() ? "own" : undefined;
		const queuedMessages = this.#takePendingNextTurnMessages();
		const resetsAtTake = this.#nextTurnResets;
		const message = queuedMessages.at(-1);
		if (!message) return;

		const prependMessages = queuedMessages.slice(0, -1);
		const textContent = this.#getCustomMessageTextContent(message);
		const restore = () => {
			// A reset since the take dropped the pending list these belong to: they go with it.
			if (this.#nextTurnResets !== resetsAtTake) return;
			this.#pendingNextTurnMessages = [...queuedMessages, ...this.#pendingNextTurnMessages];
		};
		try {
			const result = await this.#promptWithMessage(message, textContent, {
				prependMessages,
				prependsEntries: true,
				skipPostPromptRecoveryWait: true,
				authority,
			});
			// A turn a refusal held, or whose setup was dropped (an abort, a branch, a fork, a tree navigation), sent none.
			if (result !== true) restore();
		} catch (error) {
			restore();
			throw error;
		}
	}

	/**
	 * Take the pending next-turn messages no refusal holds, for the run about to start. While a refusal is in force a
	 * message without authority is held under it and stays pending: only an explicit request carries held ones, as held
	 * additions after its own input ({@link #takeHeldAdditions}).
	 */
	#takePendingNextTurnMessages(): CustomMessage[] {
		const refused = this.#refusalInForce();
		const taken: CustomMessage[] = [];
		const kept: CustomMessage[] = [];
		for (const message of this.#pendingNextTurnMessages) {
			if (refused && !this.#authorizedInput.has(message) && !this.#heldNextTurnMessages.has(message)) {
				this.#heldNextTurnMessages.set(message, this.#hold.generation);
			}
			if (this.#heldNextTurnMessages.has(message)) kept.push(message);
			else taken.push(message);
		}
		this.#pendingNextTurnMessages = kept;
		return taken;
	}

	#getCustomMessageTextContent(message: Pick<CustomMessage, "content">): string {
		if (typeof message.content === "string") {
			return message.content;
		}
		return message.content
			.filter((content): content is TextContent => content.type === "text")
			.map(content => content.text)
			.join("");
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	#throwIfExtensionCommand(text: string): void {
		if (!this.#extensionRunner) return;

		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this.#extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/** @returns true iff `agent.prompt` was actually invoked, or `"superseded"` when a change of the prompt generation
	 *  during the usage-aware preflight cancelled the turn before anything recorded, queued or held the message. A
	 *  session-generation change during setup can also return before dispatch — callers that treat this as proof of
	 *  agent work (e.g. suppressing a local prompt_result because agent events are expected) must not assume dispatch
	 *  happened just because this was awaited. */
	async #promptAgentInitiatedMessage(
		message: CustomMessage,
		authority: InputAuthority | undefined,
		options?: { acceptTerminalEmptyStop?: boolean },
	): Promise<boolean | "superseded"> {
		// The run start's check, before setup: after a refused run a turn without authority waits for the next explicit
		// prompt as a pending next-turn message.
		if (this.#refusalHolds(authority)) {
			this.#heldNextTurnMessages.set(message, this.#hold.generation);
			this.#queueHiddenNextTurnMessage(message, false);
			return false;
		}
		const inFlightEpoch = this.#beginInFlight();
		const sessionGeneration = this.#sessionGeneration;
		const setupAbort = new AbortController();
		this.#promptSetupAbortController = setupAbort;
		let turnError: unknown;
		let observation: TurnObservation | undefined;
		try {
			if (!(await this.#runUsageAwarePreflightForNextModelCall())) return "superseded";
			const acceptTerminalEmptyStop = options?.acceptTerminalEmptyStop === true;
			if (acceptTerminalEmptyStop) {
				this.#resetPromptMaintenanceState();
			}
			this.#recovery.setAcceptTerminalEmptyStop(acceptTerminalEmptyStop);
			const prepared = await this.#prepareUserAuthoredWake(message, setupAbort.signal, sessionGeneration);
			if (!prepared) return false;
			// Like a user prompt on a kept-alive subagent, this turn has no task executor
			// watching it: observe it so a consumed parent steer reaches the parent (#21768).
			// A pooled turn owns the worker's yield contract.
			observation =
				this.#workPoolYieldItems.length === 0
					? this.#startTurnObservation(prepared.length > 1 ? prepared : [message])
					: undefined;
			// The claim checks the hold again right before it: a refusal accepted during setup stops an automatic turn,
			// and input without authority queued meanwhile stays out of a run that only carries its own input.
			if (this.#refusalHolds(authority)) {
				this.#heldNextTurnMessages.set(message, this.#hold.generation);
				this.#queueHiddenNextTurnMessage(message, false);
				return false;
			}
			if (authority) this.#requestAuthority = true;
			const run = this.agent.prompt(prepared.length > 1 ? prepared : message);
			// No dispatch-live wake here: an agent-initiated turn has no
			// client promptTurn, so steers parked on a dispatching CLIENT
			// prompt must keep parking through it — waking on this claim
			// would admit them into a run whose output the client drops.
			await run;
			await this.#waitForPostPromptRecovery();
			return true;
		} catch (error) {
			turnError = error;
			throw error;
		} finally {
			// The per-turn before_agent_start override lives only for this turn.
			this.#tools.clearTurnSystemPromptOverride();
			this.#usagePreflightReadyForNextModelCall = false;
			this.#recovery.setAcceptTerminalEmptyStop(false);
			this.#endInFlight(inFlightEpoch);
			// Release the in-flight bracket BEFORE settling owned async work,
			// matching the idle-delivery and wake paths.
			void this.#finishTurnObservation(observation, turnError);
			if (this.#promptSetupAbortController === setupAbort) this.#promptSetupAbortController = undefined;
		}
	}

	/**
	 * A user-authored message starts user work, so it gets the same before_agent_start preparation as a
	 * prompt; agent-attributed wakes go out unprepared, matching queued delivery. Returns the messages
	 * to send, or undefined when preparation was cancelled: the message is then kept in the transcript
	 * without a turn (dropped only when the session it belonged to is gone).
	 */
	async #prepareUserAuthoredWake(
		message: CustomMessage,
		signal: AbortSignal,
		sessionGeneration: number,
	): Promise<AgentMessage[] | undefined> {
		if (!isUserAuthoredQueuedMessage(message)) return [message];
		const images =
			typeof message.content === "string"
				? []
				: message.content.filter((part): part is ImageContent => part.type === "image");
		let preparedMessages: readonly AgentMessage[] | undefined;
		let refused = false;
		try {
			const preparation = await this.#prepareAgentStart(
				message,
				this.#getCustomMessageTextContent(message),
				images.length > 0 ? images : undefined,
				this.#promptGeneration,
				signal,
				"direct",
				() => {
					refused = true;
					this.#hold.refuse();
				},
			);
			preparedMessages = preparation.commit();
		} catch (error) {
			if (!(await this.#sessionGenerationChanged(sessionGeneration))) {
				this.#recordWithoutTurn([message]);
				// Its own request was refused: the message stays visible, out of provider history until an explicit
				// request carries it.
				if (refused) this.#withholdRecord(message);
			}
			throw error;
		}
		if (!preparedMessages) {
			if (!(await this.#sessionGenerationChanged(sessionGeneration))) this.#recordWithoutTurn([message]);
			return undefined;
		}
		return [message, ...preparedMessages];
	}

	/** Queue a custom message without starting a turn; returns false if a session change drops an aside. */
	async #queueCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution">,
		deliverAs: "steer" | "followUp" | "aside",
		options: {
			queueChipText?: string;
			/** Content already normalized by the caller; skips re-normalizing. */
			preprocessed?: { content: CustomMessage<T>["content"] };
			/** Hidden notices published immediately before this message, in the same synchronous group. */
			prependMessages?: readonly CustomMessage[];
			/** Called synchronously once the message is pushed onto its queue. See {@link PromptOptions.onPromptAdmitted}. */
			onPromptAdmitted?: () => void;
			/** Called synchronously with the messages pushed onto the queue. See {@link PromptOptions.onPromptQueued}. */
			onPromptQueued?: (queued: readonly AgentMessage[]) => void;
			/** Schedule no idle queue drain: the input waits for a request that releases it. */
			skipIdleDrain?: boolean;
			/** What the message may do after a refused run, decided at its entry ({@link InputAuthority}). */
			authority: InputAuthority | undefined;
			/** The refusal generation stamped at the public entry, before any await ({@link RefusalHold.stamp}). */
			entryGeneration: number;
		},
	): Promise<boolean> {
		// Captured before the normalization await below — see #sessionGeneration's doc comment.
		const sessionGeneration = this.#sessionGeneration;
		const { authority } = options;
		const skillSteering =
			deliverAs === "steer" && message.customType === SKILL_PROMPT_MESSAGE_TYPE && message.attribution === "user";
		const details =
			options?.queueChipText !== undefined || skillSteering
				? ({
						...(isRecord(message.details) ? message.details : {}),
						...(options?.queueChipText !== undefined && { __queueChipText: options.queueChipText }),
						...(skillSteering && { steering: true }),
					} as T)
				: message.details;
		const appMessage: CustomMessage<T> = {
			role: "custom",
			customType: message.customType,
			content: message.content,
			display: message.display,
			details,
			attribution: message.attribution ?? "agent",
			timestamp: Date.now(),
		};
		if (this.activeVoiceCall) markDuringLiveCall(appMessage);
		const preprocessed = options?.preprocessed;
		const prependMessages = options?.prependMessages ?? [];
		const onPromptAdmitted = options?.onPromptAdmitted;
		const onPromptQueued = options?.onPromptQueued;
		const normalizedAppMessage = preprocessed
			? { ...appMessage, content: preprocessed.content }
			: await this.#normalizeAgentMessageImages(appMessage);
		const group = [...prependMessages, normalizedAppMessage];
		if (authority) for (const queued of group) this.#authorizedInput.add(queued);
		if (deliverAs === "aside") {
			if (await this.#sessionGenerationChanged(sessionGeneration)) return false;
			if (authority === "explicit") this.#allowQueuedMessageDrainRetry();
			// Non-interrupting: rides the same step-boundary aside poll as
			// sendCustomMessage's streaming aside branch — not an agent-core queue
			// entry, so no drain-retry latch and no idle-queue drain scheduling.
			this.#irc.queueAside(group);
			this.#hold.enqueue(group, authority, options.entryGeneration);
			onPromptAdmitted?.();
			// The image-normalization await above can span the run's settle, so the run may
			// already be idle by the time the record lands in the aside queue with no loop
			// left to drain it. Resuming here is a no-op while streaming and wakes/folds
			// correctly once idle, matching #queueUserMessage's aside branch.
			this.#resumeStrandedIrcAsides();
			return true;
		}
		// Attribution describes the author, never authority to release an older cohort.
		this.#allowQueuedMessageDrainRetry();
		// Keyword notices and their user message must enter the queue in one synchronous phase.
		if (deliverAs === "followUp") {
			for (const notice of prependMessages) this.agent.followUp(notice);
			this.agent.followUp(normalizedAppMessage);
		} else {
			for (const notice of prependMessages) this.agent.steer(notice);
			this.agent.steer(normalizedAppMessage);
		}
		this.#hold.enqueue(group, authority, options.entryGeneration);
		onPromptQueued?.([...prependMessages, normalizedAppMessage]);
		onPromptAdmitted?.();
		if (!options.skipIdleDrain) this.#scheduleIdleQueueDrain();
		return true;
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles three cases:
	 * - Streaming: queue as steer/follow-up, aside (next step boundary), or store for next turn
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn unless the client cannot own it
	 * - Not streaming + no trigger: appends to state/session, no turn; with the default delivery
	 *   (no deliverAs) a display:true message also paints to the interactive transcript
	 *   immediately (message_start/message_end, no turn)
	 * - `excludeFromContext`: never starts or extends a turn (`triggerTurn` and `aside` are ignored);
	 *   while streaming, including prompt setup, it is queued like a `!!` bash row and drawn and
	 *   saved when the run ends, the next prompt starts, or the session changes
	 *
	 * @returns true iff this call synchronously started a new turn (awaited
	 * `agent.prompt`); false when the message was queued/appended without a turn
	 * — including when `triggerTurn` is downgraded because the client defers
	 * agent-initiated turns. Callers that must mirror the resulting `agent_end`
	 * use this to avoid acting on a turn that never ran.
	 */
	async sendCustomMessage<T = unknown>(
		message: CustomMessagePayload<T>,
		options?: {
			triggerTurn?: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
			queueChipText?: string;
			acceptTerminalEmptyStop?: boolean;
			/** Outside input starts its own run after a refused run; automatic custom delivery waits. */
			origin?: InputOrigin;
		},
	): Promise<boolean> {
		const authority = this.#entryAuthority("send", options);
		const entryGeneration = this.#hold.stamp();
		return this.#admitSubmission(() => this.#sendCustomMessage(message, options, authority, entryGeneration));
	}

	/** Append a custom message to the agent context and persist it as a session entry. */
	#appendCustomMessage<T>(message: CustomMessage<T>): void {
		this.agent.appendMessage(message);
		const entryId = this.sessionManager.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
			message.details,
			message.attribution,
			// Its own timestamp, as `#persistMessageEnd` keeps one: a view rebuilt while its events are
			// queued matches the entry to them by it.
			message.timestamp,
			message.excludeFromContext,
		);
		markSessionEntry(message, entryId);
		this.#rekeyHeldRecord(message, entryId);
	}

	async #sendCustomMessage<T = unknown>(
		message: CustomMessagePayload<T>,
		options:
			| {
					triggerTurn?: boolean;
					deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
					queueChipText?: string;
					acceptTerminalEmptyStop?: boolean;
					origin?: InputOrigin;
			  }
			| undefined,
		authority: InputAuthority | undefined,
		entryGeneration: number,
	): Promise<boolean> {
		// An extension command parked on a manual compaction may fire this
		// (`pi.sendMessage(..., { triggerTurn: true })`) and return without awaiting
		// it. Claim synchronously, before the normalization await below, so the
		// parked command's `release(false)` cannot hand the interrupted-turn resume
		// back while this turn is still in setup. Only a definitive dispatch, or a
		// live agent turn this message was queued into, counts as a claim.
		const release = this.#maintenance.claimPendingResume();
		const outcome: PromptDispatchOutcome = { sessionClaimed: false };
		if (!release) return this.#dispatchCustomMessage(message, options, outcome, authority, entryGeneration);
		try {
			return await this.#dispatchCustomMessage(message, options, outcome, authority, entryGeneration);
		} finally {
			release(outcome.sessionClaimed);
		}
	}

	/**
	 * Whether the transcript a custom message was sent to is gone: the session changed or was disposed since
	 * `sessionGeneration`. A transition (/new, /clear, a switch) aborts long before it replaces the transcript, so it
	 * settles first: only then does the session generation tell an abort from a session change.
	 */
	async #customMessageSessionGone(sessionGeneration: number): Promise<boolean> {
		if (this.isSessionTransitioning) await this.waitForSessionTransition();
		return (
			this.#isDisposed ||
			(this.#sessionGeneration !== sessionGeneration && (await this.#sessionGenerationChanged(sessionGeneration)))
		);
	}

	/**
	 * A change of the prompt generation during a custom message's usage check supersedes only its turn, as during the
	 * context-replacement wait: the message is sent again as one that triggers none. Only a session change or disposal
	 * drops it.
	 */
	async #redeliverSupersededCustomMessage<T>(
		message: CustomMessagePayload<T>,
		options:
			| {
					triggerTurn?: boolean;
					deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
					queueChipText?: string;
					acceptTerminalEmptyStop?: boolean;
					origin?: InputOrigin;
			  }
			| undefined,
		outcome: PromptDispatchOutcome,
		authority: InputAuthority | undefined,
		entryGeneration: number,
		sessionGeneration: number,
	): Promise<boolean> {
		if (await this.#customMessageSessionGone(sessionGeneration)) return false;
		return this.#dispatchCustomMessage(
			message,
			{ ...options, triggerTurn: false, deliverAs: undefined },
			outcome,
			authority,
			entryGeneration,
		);
	}

	async #dispatchCustomMessage<T = unknown>(
		message: CustomMessagePayload<T>,
		options:
			| {
					triggerTurn?: boolean;
					deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
					queueChipText?: string;
					acceptTerminalEmptyStop?: boolean;
					origin?: InputOrigin;
			  }
			| undefined,
		outcome: PromptDispatchOutcome,
		authority: InputAuthority | undefined,
		/** The hold generation stamped at the public entry, before any await ({@link RefusalHold.stamp}). */
		entryGeneration: number,
	): Promise<boolean> {
		// Captured before the awaits below — see #sessionGeneration's doc comment.
		const sessionGeneration = this.#sessionGeneration;
		// A turn-triggering message waits out context replacement; plain appends do not.
		const contextReplacement =
			options?.triggerTurn || options?.deliverAs === "aside"
				? this.#maintenance.waitForContextReplacement()
				: undefined;
		if (contextReplacement) {
			const promptGeneration = this.#promptGeneration;
			await contextReplacement;
			// A session change or disposal during the wait drops the message with the transcript it was sent to.
			if (
				(this.isSessionTransitioning || this.#isDisposed || this.#sessionGeneration !== sessionGeneration) &&
				(await this.#customMessageSessionGone(sessionGeneration))
			) {
				return false;
			}
			// An abort supersedes only the turn. The message stays in this session's transcript, as it did when the
			// aborted turn had already started, and is delivered like any message that triggers none.
			if (this.#promptGeneration !== promptGeneration) {
				options = { ...options, triggerTurn: false, deliverAs: undefined };
			}
		}
		const normalizedPayload = normalizeCustomMessagePayload<T>(message);
		const suppressQueueChip = options?.deliverAs === "nextTurn" || options?.deliverAs === "aside";
		const details =
			options?.queueChipText && !suppressQueueChip
				? ({
						...((normalizedPayload.details && typeof normalizedPayload.details === "object"
							? normalizedPayload.details
							: {}) as Record<string, unknown>),
						__queueChipText: options.queueChipText,
					} as T)
				: normalizedPayload.details;
		const appMessage: CustomMessage<T> = {
			role: "custom",
			customType: normalizedPayload.customType,
			content: normalizedPayload.content,
			display: normalizedPayload.display,
			details,
			attribution: normalizedPayload.attribution,
			excludeFromContext: normalizedPayload.excludeFromContext,
			timestamp: Date.now(),
		};
		if (this.activeVoiceCall) markDuringLiveCall(appMessage);
		const normalizedAppMessage = await this.#normalizeAgentMessageImages(appMessage);
		if (normalizedAppMessage.excludeFromContext) {
			// The model never sees this row, so it must not start or extend a turn: a steer or aside would
			// buy a provider call on unchanged context. Mid-run (prompt setup included) it is queued like
			// a `!!` bash row and drawn and saved when the run ends or the next prompt starts; idle it is
			// appended where the caller asked.
			if (this.isStreaming) {
				this.#pendingExcludedRows.push(normalizedAppMessage);
				return false;
			}
			options = {
				...options,
				triggerTurn: false,
				deliverAs: options?.deliverAs === "nextTurn" ? "nextTurn" : undefined,
			};
		}
		// After a refused run, a turn the agent or an extension asks for itself waits for the next explicit prompt as a
		// pending next-turn message, and an aside it queued waits in the withheld queue. Outside input relayed here, and
		// what a user-invoked command sends while it runs, start their own run (`#promptAgentInitiatedMessage`).
		if (this.isStreaming) {
			// Queued into a turn the agent owns: that turn holds the session. Busy only
			// from another prompt's setup claims nothing (that prompt decides).
			outcome.sessionClaimed = this.agent.state.isStreaming;
			if (options?.deliverAs === "nextTurn") {
				this.#queueHiddenNextTurnMessage(
					normalizedAppMessage,
					options?.triggerTurn ?? false,
					authority !== undefined,
				);
				return false;
			}
			if (authority) this.#authorizedInput.add(normalizedAppMessage);
			if (options?.deliverAs === "aside") {
				if (await this.#sessionGenerationChanged(sessionGeneration)) return false;
				// Non-interrupting: the agent loop's step-boundary poll (see the setAsideMessageProvider
				// registration in the constructor) picks this up without interrupting the current tool
				// batch. Not an agent-core queue entry, so no drain-retry latch and no idle-queue drain
				// scheduling here.
				this.#irc.queueAside([normalizedAppMessage]);
				this.#hold.enqueue([normalizedAppMessage], authority, entryGeneration);
				return false;
			}
			this.#allowQueuedMessageDrainRetry();
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(normalizedAppMessage);
			} else {
				this.agent.steer(normalizedAppMessage);
			}
			this.#hold.enqueue([normalizedAppMessage], authority, entryGeneration);
			this.#scheduleIdleQueueDrain();
			return false;
		}

		// A refusal holds input without authority that would fold into the transcript without a turn: it waits, held,
		// for the next explicit request to carry it.
		const holdsFold = !authority && !normalizedAppMessage.excludeFromContext && this.#refusalInForce();
		if (options?.deliverAs === "nextTurn") {
			if (options?.triggerTurn) {
				if (this.#clientBridge?.deferAgentInitiatedTurns) {
					this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
					return false;
				}
				const started = await this.#promptAgentInitiatedMessage(normalizedAppMessage, authority, {
					acceptTerminalEmptyStop: options.acceptTerminalEmptyStop === true,
				});
				if (started === "superseded") {
					return this.#redeliverSupersededCustomMessage(
						message,
						options,
						outcome,
						authority,
						entryGeneration,
						sessionGeneration,
					);
				}
				outcome.sessionClaimed = started;
				return started;
			}
			if (holdsFold) {
				this.#heldNextTurnMessages.set(normalizedAppMessage, this.#hold.generation);
				this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
				return false;
			}
			this.#appendCustomMessage(normalizedAppMessage);
			return false;
		}

		if (options?.deliverAs === "aside") {
			if (await this.#sessionGenerationChanged(sessionGeneration)) return false;
			// A refusal holds an automatic aside: it waits for the next explicit prompt instead of reaching the transcript.
			if (!authority && this.#refusalInForce()) {
				this.#heldNextTurnMessages.set(normalizedAppMessage, this.#hold.generation);
				this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
				return false;
			}
			if (this.#planModeState?.enabled) {
				// Plan mode stays user-driven: fold into context without an autonomous turn, same as
				// IrcBridge.deliver()/#resumeStrandedIrcAsides do in plan mode. Routed through the
				// event-emitting fold path (not a direct append) so a displayable aside that began
				// streaming still gets the message_end its sender's rebuild-skip decision expects.
				this.#recordWithoutTurn([normalizedAppMessage]);
				return false;
			}
			if (this.#advisors.autoResumeSuppressed) {
				// A user interrupt (Esc) is still in effect. isStreaming was true when this method
				// was entered but image normalization above outlasted the interrupt, landing here
				// instead of the streaming branch's queueAside — starting a fresh autonomous turn
				// would undo the user's deliberate stop. Fold into context (same event-emitting path
				// as the plan-mode branch above) and stay user-driven, matching
				// #resumeStrandedIrcAsides's post-interrupt fold branch.
				this.#recordWithoutTurn([normalizedAppMessage]);
				return false;
			}
			if (this.#clientBridge?.deferAgentInitiatedTurns) {
				this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
				return false;
			}
			// The generation check suspends after the isStreaming check above, so a concurrent
			// send (two asides in one tick) can start its turn in between. Re-check and queue
			// behind that turn like the streaming branch, instead of losing the prompt race to
			// AgentBusyError; no await sits between this check and #beginInFlight below.
			if (this.isStreaming) {
				outcome.sessionClaimed = this.agent.state.isStreaming;
				if (authority) this.#authorizedInput.add(normalizedAppMessage);
				this.#irc.queueAside([normalizedAppMessage]);
				return false;
			}
			const started = await this.#promptAgentInitiatedMessage(normalizedAppMessage, authority, {
				acceptTerminalEmptyStop: options.acceptTerminalEmptyStop === true,
			});
			if (started === "superseded") {
				return this.#redeliverSupersededCustomMessage(
					message,
					options,
					outcome,
					authority,
					entryGeneration,
					sessionGeneration,
				);
			}
			outcome.sessionClaimed = started;
			return started;
		}

		if (options?.triggerTurn) {
			if (this.#clientBridge?.deferAgentInitiatedTurns) {
				this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
				return false;
			}
			const started = await this.#promptAgentInitiatedMessage(normalizedAppMessage, authority);
			if (started === "superseded") {
				return this.#redeliverSupersededCustomMessage(
					message,
					options,
					outcome,
					authority,
					entryGeneration,
					sessionGeneration,
				);
			}
			outcome.sessionClaimed = started;
			return started;
		}

		if (holdsFold) {
			this.#heldNextTurnMessages.set(normalizedAppMessage, this.#hold.generation);
			this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
			return false;
		}
		this.#appendCustomMessage(normalizedAppMessage);
		if (normalizedAppMessage.display === true) {
			// Idle display append with no turn: notify session listeners so the interactive
			// transcript paints it now instead of on the next rebuild. The entry is persisted
			// above, before any listener sees these events, so a transcript replay racing this
			// append always finds it — EventController defers pre-initial-render custom paints
			// to that replay. Extension observers are detached so they cannot stall the caller.
			await this.#emitSessionEvent(
				{ type: "message_start", message: normalizedAppMessage },
				{ detachExtensions: true },
			);
			await this.#emitSessionEvent(
				{ type: "message_end", message: normalizedAppMessage },
				{ detachExtensions: true },
			);
		}
		return false;
	}

	/**
	 * Send a user message through the prompt flow.
	 *
	 * Omitted `deliverAs` starts a turn when idle and queues as a steer while streaming.
	 * Explicit `steer` or `followUp` queues the input; the queue drain can start a turn when
	 * idle. Idle `aside` starts a turn directly, since there is no live run to inject into.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: SendUserMessageOptions,
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		// This extension/bridge API is internal input unless it explicitly relays an outside request.
		const origin = options?.origin ?? "inside";
		const authority = this.#entryAuthority("send", options);
		const entryGeneration = this.#hold.stamp();
		const deliverAs = options?.deliverAs;
		const queueMode =
			deliverAs === "followUp" || deliverAs === "steer" || (deliverAs === "aside" && this.isStreaming)
				? deliverAs
				: undefined;
		// After a refused run, text an extension sends on its own waits for the next explicit prompt in every delivery
		// mode, in the form that mode gives it: a queued message, or the prompt it starts.
		if (this.#refusalKeepsInput(authority)) {
			if (queueMode) {
				const kept = await this.#keepForExplicitRequest(
					text,
					images,
					queueMode === "steer" ? "steer" : "followUp",
					{
						attribution: options?.attribution,
						rawText: text,
					},
				);
				if (!kept) throw new PromptDroppedError();
			} else {
				await this.#keepPromptForExplicitRequest(text, {
					attribution: options?.attribution,
					expandPromptTemplates: false,
					images,
					throwOnDrop: true,
				});
			}
			return;
		}
		if (queueMode) {
			if (
				!(await this.#queueUserMessage(text, images, queueMode, {
					attribution: options?.attribution,
					rawText: text,
					authority,
					entryGeneration,
				}))
			) {
				throw new PromptDroppedError();
			}
			return;
		}
		// Idle aside: fall through to the prompt flow below (starts a turn, like an omitted
		// deliverAs) — there is no live run to inject an aside into.
		const deliveredAsAside = deliverAs === "aside";

		// Use prompt() with expandPromptTemplates: false to skip command handling and template
		// expansion. prompt() awaits manual-compaction cleanup and (on the non-streaming path)
		// image normalization before dispatching, so a stream can start in
		// that gap; prompt() re-checks isStreaming at each await boundary and queues via
		// `streamingBehavior` when it does. Passing "aside" through (instead of hard-coding
		// "steer") keeps that race from degrading a non-interrupting aside into a
		// tool-batch-aborting steer.
		await this.#promptWithAuthority(
			text,
			{
				attribution: options?.attribution,
				origin,
				expandPromptTemplates: false,
				images,
				streamingBehavior: deliveredAsAside ? "aside" : "steer",
				throwOnDrop: true,
			},
			authority,
			entryGeneration,
		);
	}

	/** Clear queued messages and return the user-restorable ones (text plus any attached images).
	 *  Only user-authored messages (plain user turns, `attribution:"user"` custom like `/skill`) are
	 *  returned for editor restore; their hidden companions leave with them (submitting the restored
	 *  text builds them again). Plain Alt+Up dequeue leaves every other message queued so a
	 *  continuing stream still delivers it. `forInterrupt` (Esc+abort) must neither lose a visible
	 *  queued message an extension or agent sent (a peer notice, an extension card, an agent-
	 *  attributed prompt) nor let abort()'s #drainStrandedQueuedMessages auto-resume the run the
	 *  user just interrupted on it (the drain fires while #queuedInputDrainable()). So it marks
	 *  those messages for the abort that follows, which takes them out of the queues and records
	 *  them in the transcript without a turn; the next turn delivers them. A recorded prompt keeps
	 *  the hidden companions queued directly before it (keyword notices, image descriptions), as a
	 *  normal delivery would. Other hidden queued context is discarded on interrupt, as before:
	 *  `display: false` custom messages (the session builds its mode context again for the next
	 *  prompt, and a released TTSR reservation lets its rule fire again) and synthetic developer
	 *  directives, which the user never sees.
	 *  `forInterrupt` also withdraws input the run already dequeued but never recorded — live-steered
	 *  into the aborted response, or taken for its next model call — and treats it as queued ahead of
	 *  the rest (it was queued first). */
	clearQueue(options?: { forInterrupt?: boolean }): {
		steering: RestoredQueuedMessage[];
		followUp: RestoredQueuedMessage[];
	} {
		const withdrawn = options?.forInterrupt ? this.agent.withdrawUndeliveredQueuedMessages() : undefined;
		const steeringAll = [...(withdrawn?.steering ?? []), ...this.agent.peekSteeringQueue()];
		const followUpAll = [...(withdrawn?.followUp ?? []), ...this.agent.peekFollowUpQueue()];
		const steering = steeringAll.filter(isUserAuthoredQueuedMessage).map(toRestoredQueuedMessage);
		const followUp = followUpAll.filter(isUserAuthoredQueuedMessage).map(toRestoredQueuedMessage);
		const recordable = (m: AgentMessage): boolean =>
			m.role !== "developer" && isDisplayableQueuedMessage(m) && !isUserAuthoredQueuedMessage(m);
		const recordedOnInterrupt = new Set<AgentMessage>();
		if (options?.forInterrupt) {
			for (const queue of [steeringAll, followUpAll]) {
				let companionOfRecorded = false;
				for (let i = queue.length - 1; i >= 0; i--) {
					const message = queue[i]!;
					if (recordable(message)) {
						recordedOnInterrupt.add(message);
						companionOfRecorded = true;
					} else if (companionOfRecorded && isHiddenUserCompanion(message)) {
						recordedOnInterrupt.add(message);
					} else {
						companionOfRecorded = false;
					}
				}
			}
		}
		const keep: (m: AgentMessage) => boolean = options?.forInterrupt
			? m => recordedOnInterrupt.has(m)
			: m => !isUserAuthoredQueuedMessage(m) && !isHiddenUserCompanion(m);
		for (const message of [...steeringAll, ...followUpAll]) {
			if (!keep(message)) {
				if (message.role === "custom" && message.customType === "ttsr-injection") {
					this.#ttsr.releaseDeferredReservationFromDetails(message.details);
				}
			} else if (options?.forInterrupt) {
				this.#interruptWithdrawnMessages.add(message);
			}
		}
		this.agent.replaceQueues(steeringAll.filter(keep), followUpAll.filter(keep), "pending");
		this.#reconcileQueuedMessageDrain();
		return { steering, followUp };
	}

	/** Number of messages that can wake a session, plus advisor cards parked for abort replay.
	 *  Untriggered hidden next-turn context rides with the next prompt, so it is not queued work for
	 *  hasPendingMessages()/RPC or the empty-submit abort gate. */
	get queuedMessageCount(): number {
		// A scheduled hidden turn runs every pending message; otherwise only advisor cards count.
		let pendingNextTurnCount = this.#pendingNextTurnMessages.length;
		if (this.#scheduledHiddenNextTurnGeneration === undefined) {
			pendingNextTurnCount = 0;
			for (const message of this.#pendingNextTurnMessages) if (isAdvisorCard(message)) pendingNextTurnCount++;
		}
		return (
			this.agent.peekSteeringQueue().filter(isDisplayableQueuedMessage).length +
			this.agent.peekFollowUpQueue().filter(isDisplayableQueuedMessage).length +
			pendingNextTurnCount
		);
	}

	/** Whether an empty submit should interrupt the streaming turn: displayable input is
	 *  queued, or live steering sits in the in-flight response, which the abort requeues
	 *  for the continuation turn. Input already on its way into the next request does not
	 *  count: that request carries it, and interrupting would only restart it. */
	get hasInterruptibleInput(): boolean {
		return this.queuedMessageCount > 0 || this.agent.peekLiveSteeredMessages().some(isDisplayableQueuedMessage);
	}

	/** Chip texts for the queue display. Input the agent already took stays listed, first in its
	 *  queue, until the transcript records it: steering live steering took for the streaming
	 *  response (the model switches to it then), and messages on their way into the next request
	 *  (recorded once it opens). `liveSteered` counts the steering among them. */
	getQueuedMessages(): QueueSnapshot {
		const sent = [...this.agent.peekLiveSteeredMessages(), ...this.agent.peekDeliveringMessages("steering")].filter(
			isUserAuthoredQueuedMessage,
		);
		const steering = [...sent, ...this.agent.peekSteeringQueue().filter(isUserAuthoredQueuedMessage)];
		const followUp = [...this.agent.peekDeliveringMessages("followUp"), ...this.agent.peekFollowUpQueue()].filter(
			isUserAuthoredQueuedMessage,
		);
		return {
			steering: steering.map(queueChipText),
			followUp: followUp.map(queueChipText),
			liveSteered: sent.length,
			richText: { steering: steering.map(queueChipRichText), followUp: followUp.map(queueChipRichText) },
		};
	}

	/** Last {@link getQueuedMessages} snapshot emitted as a `queue_update` event.
	 *  Coalesces the agent's internal `onQueueChange` notification down to the
	 *  externally observable transitions RPC/ACP/TUI subscribers actually care
	 *  about, so a mutation that leaves the displayable queue unchanged (e.g. an
	 *  agent-authored aside, or a claim/restore round-trip) never re-emits. */
	#lastEmittedQueueSnapshot: QueueSnapshot | undefined;

	#handleAgentQueueChange(): void {
		this.#wakeQueueDrainWaiters();
		this.#emitQueueUpdateIfChanged();
	}

	#emitQueueUpdateIfChanged(): void {
		this.#pruneSteeringArrivals();
		const snapshot = this.getQueuedMessages();
		const last = this.#lastEmittedQueueSnapshot;
		const unchanged =
			last !== undefined &&
			last.steering.length === snapshot.steering.length &&
			last.followUp.length === snapshot.followUp.length &&
			last.liveSteered === snapshot.liveSteered &&
			last.steering.every((text, i) => text === snapshot.steering[i]) &&
			last.followUp.every((text, i) => text === snapshot.followUp[i]) &&
			Bun.deepEquals(last.richText, snapshot.richText);
		if (unchanged) return;
		this.#lastEmittedQueueSnapshot = snapshot;
		this.#emit({
			type: "queue_update",
			steering: [...snapshot.steering],
			followUp: [...snapshot.followUp],
			liveSteered: snapshot.liveSteered,
		});
	}

	/**
	 * Remove the first matching user message and its hidden companions from one queue.
	 * Matches the raw text the caller originally submitted — recorded by
	 * `#queueUserMessage` before any slash/custom-command rewrite, prompt-template
	 * expansion, or `^model` mention substitution — first, then the queued chip
	 * text itself (exact). Raw-text matching covers every transformation `prompt()`
	 * can apply, including the slash/custom-command step no replay can safely
	 * redo (custom commands can have side effects); the chip-text fallback keeps
	 * exact matches working for callers that already hold the queued text (e.g. a
	 * skill invocation's `__queueChipText`, or untransformed text). A missing or
	 * already delivered target changes nothing; repeated calls may remove further
	 * duplicates.
	 */
	removeQueuedMessage(text: string, queue: "steering" | "followUp"): boolean {
		return this.takeQueuedMessage(text, queue) !== undefined;
	}

	/**
	 * Remove exactly `messages` from the steering and follow-up queues; everything else queued
	 * stays. A caller takes back what it queued (the groups reported by `onPromptQueued`) without
	 * touching what other sources queued meanwhile. A message no longer queued (already delivered,
	 * or removed before) is skipped.
	 */
	dropQueuedMessages(messages: Iterable<AgentMessage>): void {
		const dropped = new Set(messages);
		if (dropped.size === 0) return;
		const kept = (queue: readonly AgentMessage[]): AgentMessage[] => queue.filter(message => !dropped.has(message));
		this.agent.replaceQueues(kept(this.agent.peekSteeringQueue()), kept(this.agent.peekFollowUpQueue()), "pending");
		this.#reconcileQueuedMessageDrain();
	}

	/**
	 * {@link removeQueuedMessage}, returning the removed message as editor-restorable
	 * content (its chip text and images); undefined when nothing matched.
	 */
	takeQueuedMessage(text: string, queue: "steering" | "followUp"): RestoredQueuedMessage | undefined {
		const selected = queue === "steering" ? this.agent.peekSteeringQueue() : this.agent.peekFollowUpQueue();
		const index = this.#findQueuedUserMessage(selected, text);
		if (index < 0) return undefined;

		const removed = selected[index];
		this.agent.replaceQueue(queue, this.#withoutQueuedUserMessage(selected, index), "pending");
		this.#reconcileQueuedMessageDrain();
		return toRestoredQueuedMessage(removed);
	}

	/**
	 * Move the first matching user follow-up and its hidden companions to the end of the
	 * steering queue without preprocessing them again. Matches exactly like
	 * {@link removeQueuedMessage}; agent-attributed handoffs are never promoted. A missing
	 * or already delivered target changes nothing; repeated calls may promote duplicates.
	 */
	promoteQueuedMessage(text: string): boolean {
		const followUp = this.agent.peekFollowUpQueue();
		const index = this.#findQueuedUserMessage(followUp, text);
		if (index < 0) return false;

		const promoted = followUp.slice(this.#queuedUserGroupStart(followUp, index), index + 1);
		const message = promoted[promoted.length - 1];
		// Plain user turns opt into model-side emphasis. Collab prompts are already
		// recognized by customType in wrapSteeringForModel; other custom types keep
		// their existing rendering semantics. Queue membership controls interruption.
		if (message.role === "user") message.steering = true;
		// One agent-core mutation edits the follow-up queue and appends to steering, so a
		// live steering claim is left alone, queue listeners (and `queue_update`) see a
		// single transition — never the group in both queues or in neither — and the
		// agent's in-flight steering watchers wake.
		this.agent.moveFollowUpsToSteering(this.#withoutQueuedUserMessage(followUp, index), promoted, "pending");
		// Promotion moves queued input; it is no new request, so input a refused request withheld stays withheld.
		this.#allowQueuedMessageDrainRetry();
		this.#scheduleIdleQueueDrain();
		return true;
	}

	/**
	 * Queue-editing matcher shared by removal and promotion (see {@link removeQueuedMessage});
	 * matches the raw text the caller originally submitted first, then the queued chip text
	 * itself (exact); -1 when nothing matches.
	 */
	#findQueuedUserMessage(queue: readonly AgentMessage[], text: string): number {
		let index = queue.findIndex(
			message => isUserAuthoredQueuedMessage(message) && this.#queuedMessageRawText.get(message) === text,
		);
		if (index < 0) {
			index = queue.findIndex(message => isUserAuthoredQueuedMessage(message) && queueChipText(message) === text);
		}
		return index;
	}

	/** Companions are inserted contiguously before their user; this is where that group starts. */
	#queuedUserGroupStart(queue: readonly AgentMessage[], userIndex: number): number {
		let start = userIndex;
		while (start > 0 && isHiddenUserCompanion(queue[start - 1])) start--;
		return start;
	}

	/** Drop one user message together with its companions; preserve every other group. */
	#withoutQueuedUserMessage(queue: readonly AgentMessage[], userIndex: number): AgentMessage[] {
		const start = this.#queuedUserGroupStart(queue, userIndex);
		const remaining = queue.slice();
		remaining.splice(start, userIndex - start + 1);
		return remaining;
	}

	/**
	 * Pop the last queued message (steering first, then follow-up), tagged with its queue.
	 * Used by dequeue keybinding to restore messages to editor one at a time.
	 * Steps over agent-authored queued messages (advisor cards, hidden/internal steers).
	 */
	popLastQueuedMessage(): DequeuedMessage | undefined {
		const steering = this.agent.peekSteeringQueue();
		const followUp = this.agent.peekFollowUpQueue();
		const lastUserIndex = (queue: readonly AgentMessage[]): number => {
			for (let i = queue.length - 1; i >= 0; i--) {
				if (isUserAuthoredQueuedMessage(queue[i])) return i;
			}
			return -1;
		};
		const fromSteer = lastUserIndex(steering);
		if (fromSteer >= 0) {
			const removed = steering[fromSteer];
			this.agent.replaceQueues(this.#withoutQueuedUserMessage(steering, fromSteer), followUp.slice(), "pending");
			this.#reconcileQueuedMessageDrain();
			return { ...toRestoredQueuedMessage(removed), queue: "steering" };
		}
		const fromFollowUp = lastUserIndex(followUp);
		if (fromFollowUp >= 0) {
			const removed = followUp[fromFollowUp];
			this.agent.replaceQueues(steering.slice(), this.#withoutQueuedUserMessage(followUp, fromFollowUp), "pending");
			this.#reconcileQueuedMessageDrain();
			return { ...toRestoredQueuedMessage(removed), queue: "followUp" };
		}
		return undefined;
	}

	/** Queued messages currently held out of the agent queues to be put back later, in queue order. */
	get heldQueuedMessages(): ReadonlySet<AgentMessage> {
		return this.#heldQueuedMessages;
	}

	/**
	 * Remove one queued user-authored message, by identity, together with its hidden companions
	 * from whichever queue holds it, or keep its holder from putting it back (the editor took it
	 * back); false when it is neither queued nor held, so it can never be delivered again.
	 */
	withdrawQueuedMessage(message: AgentMessage): boolean {
		let queue: "steering" | "followUp" = "steering";
		let pending = this.agent.peekSteeringQueue();
		let index = pending.indexOf(message);
		if (index < 0) {
			queue = "followUp";
			pending = this.agent.peekFollowUpQueue();
			index = pending.indexOf(message);
		}
		if (index >= 0) {
			this.agent.replaceQueue(queue, this.#withoutQueuedUserMessage(pending, index), "pending");
			this.#reconcileQueuedMessageDrain();
			return true;
		}
		if (!this.#heldQueuedMessages.has(message)) return false;
		const held = [...this.#heldQueuedMessages];
		const heldIndex = held.indexOf(message);
		for (let i = this.#queuedUserGroupStart(held, heldIndex); i <= heldIndex; i++) {
			this.#heldQueuedMessages.delete(held[i]);
			this.#withdrawnHeldMessages.add(held[i]);
		}
		return true;
	}

	/** Hold `messages`, just taken out of the agent queues, until {@link #releaseHeldQueuedMessages}. */
	#holdQueuedMessages(messages: readonly AgentMessage[]): void {
		for (const message of messages) this.#heldQueuedMessages.add(message);
	}

	/** End the hold on `messages`; returns those the editor did not take back meanwhile. */
	#releaseHeldQueuedMessages(messages: readonly AgentMessage[]): AgentMessage[] {
		for (const message of messages) this.#heldQueuedMessages.delete(message);
		return messages.filter(message => !this.#withdrawnHeldMessages.has(message));
	}

	get skillsSettings(): SkillsSettings | undefined {
		return this.#tools.skillsSettings;
	}

	/** Skills loaded by SDK (empty if --no-skills or skills: [] was passed) */
	get skills(): readonly Skill[] {
		return this.#tools.skills;
	}

	/** Skill names extensions hid from the `<skills>` listing and skill notices; still loadable. */
	get hiddenSkillNames(): ReadonlySet<string> {
		return this.#tools.hiddenSkillNames;
	}

	/** @internal Carries skill visibility into a warm revival of this session. */
	snapshotSkillVisibility(): SkillVisibilitySnapshot | undefined {
		return this.#tools.snapshotSkillVisibility();
	}

	/** Hide (`hidden`) or show skill `name` in the listing, for this session only (`ctx.hideSkill`). */
	setSkillHidden(name: string, hidden: boolean): Promise<void> {
		return this.#tools.setSkillHidden(name, hidden);
	}

	/**
	 * Load a user-invoked skill and authorize model tags in its arguments. A stale skill (its plugin
	 * install was replaced or deleted) is read from this session's rediscovered same-named skill.
	 */
	async buildUserSkillPrompt(
		skill: Pick<Skill, "name" | "filePath" | "baseDir">,
		input: SkillPromptInput,
	): Promise<BuiltSkillPromptMessage> {
		const loaded = await loadSkillPrompt(skill, this);
		return this.renderUserSkillPrompt(loaded.skill, input, loaded.body);
	}

	/** Render an already-loaded skill only after the invoking submission is still current. */
	async renderUserSkillPrompt(
		skill: Pick<Skill, "name" | "filePath" | "baseDir">,
		input: SkillPromptInput,
		body: string,
	): Promise<BuiltSkillPromptMessage> {
		const sessionId = this.sessionId;
		const authored = input.richText ?? input.prompt;
		const original =
			authored === undefined ? undefined : await this.#prepareUserInput(input.prompt ?? "", authored, true);
		if (sessionId !== this.sessionId) throw new PromptDroppedError();
		const richText = original?.richText;
		const split = richText ? splitSkillDraft(richText, skill.name, skill.filePath) : undefined;
		const separate =
			input.prompt !== undefined && parseSkillInvocation(input.prompt, input.richText)?.args !== input.args;
		const args = split && !separate ? undefined : await this.#prepareUserInput(input.args, input.argsRichText, true);
		if (sessionId !== this.sessionId) throw new PromptDroppedError();
		const argsRichText = args?.richText ?? (separate ? undefined : split?.argsRichText);
		const obfuscator = this.#obfuscator;
		return renderSkillPromptMessage(
			skill,
			{
				args: args?.display ?? (argsRichText ? richTextToPlainCopy(argsRichText) : input.args),
				prompt: split ? richTextToPlainCopy(split.richText) : (original?.display ?? input.prompt),
				richText: split?.richText ?? richText,
				argsRichText,
			},
			body,
			"user",
			{
				maskRichText: obfuscator?.obfuscates() ? rich => obfuscateRichText(rich, obfuscator) : undefined,
			},
		);
	}

	/** Descriptions frozen when this session's system prompt was built. */
	get renderedSkills(): readonly Skill[] {
		const skills = this.skills;
		if (skills !== this.#promptSkillsSource) {
			this.#promptSkillsSource = skills;
			this.#promptSkills = renderSkillDescriptions(skills);
		}
		return this.#promptSkills;
	}

	/** Start MCP namespace hint compression held by `deferHintCompression` (see `createAgentSession`). */
	startHintCompression(): void {
		this.#mcpNamespaces?.startCompression();
	}

	/** Frozen skill-URI hint visibility snapshot (see {@link SessionTools.skillHintVisible}). */
	getSkillHintVisible(): boolean {
		return this.#tools.skillHintVisible;
	}

	/** Frozen `find` hint visibility snapshot (see {@link SessionTools.findHintVisible}). */
	getFindHintVisible(): boolean {
		return this.#tools.findHintVisible;
	}

	/** Skill loading warnings captured by SDK */
	get skillWarnings(): readonly SkillWarning[] {
		return this.#tools.skillWarnings;
	}

	/** Session-local general-purpose agents pinned to user-tagged models. */
	getSessionAgents(): AgentDefinition[] {
		return this.#modelMentions.sessionAgents();
	}

	/** Registered model pseudonyms on the active branch. */
	get modelMentions(): readonly ModelMention[] {
		return this.#modelMentions.mentions;
	}

	/** Resolve a `provider/id[:level][:speed]` mention within the session picker's scope. */
	resolveModelMention(selector: string): ResolvedModelMention | undefined {
		return this.#modelMentions.resolve(selector);
	}

	getTodoPhases(): TodoPhase[] {
		return this.#todo.phases;
	}

	setTodoPhases(phases: TodoPhase[]): void {
		this.#todo.setPhases(phases);
	}

	/** Replace the list from outside the `todo` tool: update the cache and record a `user_todo_edit` entry so reloads keep it. */
	commitTodoPhases(phases: TodoPhase[]): void {
		this.#todo.setPhases(phases);
		this.sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases });
	}

	/** `todo.backend` when this main session mirrors its list to an extension backend. */
	#todoBackend(): string | undefined {
		if (this.#agentKind !== "main") return undefined;
		const backend = cfgTodoBackend.get(this.settings);
		return backend === NATIVE_TODO_BACKEND ? undefined : backend;
	}

	/**
	 * Hand the list to the selected todo backend. Native todos never reach the runner. Not ordered
	 * against `session_*` events: after `/new`, a fork, a branch or tree navigation the list can go
	 * out before the event, after a resume it follows `session_switch`, and a resume undone after
	 * `session_switch` may already have sent the other session's list (the old session's follows).
	 */
	#mirrorTodoPhases(): void {
		const backend = this.#todoBackend();
		if (backend !== undefined) this.#extensionRunner?.syncTodoBackend(backend, this.#todo.phases);
	}

	/** Put a `todo` call's change to the selected todo backend; see {@link ExtensionRunner.applyTodoBackend}. */
	applyTodoChange(
		change: TodoBackendChange,
		commit: () => void,
		signal?: AbortSignal,
	): TodoApplyOutcome | Promise<TodoApplyOutcome> {
		const backend = this.#todoBackend();
		if (backend === undefined || !this.#extensionRunner) {
			commit();
			return { kind: "committed" };
		}
		return this.#extensionRunner.applyTodoBackend({
			backend,
			change,
			current: () => this.#todo.phases,
			commit,
			closing: () => this.#isDisposed,
			selected: () => this.#todoBackend(),
			signal,
		});
	}

	/** Active item labels accepted by this pooled turn's incremental yield tool. */
	getWorkPoolYieldItems(): readonly WorkPoolYieldItem[] {
		return this.#workPoolYieldItems;
	}

	/**
	 * Replace the pooled-turn yield contract. The `yield` schema is one shape in and out of pooled
	 * mode (its item number optional, the call checked against the live mode), and each batch message
	 * states its protocol, so any contract change, entering or leaving pooled mode included, is only a
	 * head proposal: it folds when free and is held while the cache is warm.
	 */
	setWorkPoolYieldItems(items: readonly WorkPoolYieldItem[]): Promise<void> {
		// Publish the new contract synchronously: prompt dispatchers (IRC wakes,
		// follow-up turns) decide on live state in await-free sections, so the
		// mutation must be visible before the first await.
		const current = this.#workPoolYieldItems;
		if (
			current.length === items.length &&
			current.every((item, index) => item.id === items[index]?.id && item.index === items[index]?.index)
		) {
			return this.#workPoolYieldTransition;
		}
		this.#workPoolYieldItems = items.map(item => ({ ...item }));
		const run = this.#workPoolYieldTransition.then(async () => {
			await this.proposeHeadRefresh();
			// Persist the contract now: a batch-end clear makes no model call, and a
			// cold revival must not restore the finished batch's items. Only once a
			// model call has resolved this transcript's session_init; before that,
			// the executor has not written it yet.
			if (this.#sessionInit?.init && this.#sessionInit.sessionFile === this.sessionManager.getSessionFile()) {
				this.#recordModelCallSystemPrompt(this.#tools.baseSystemPrompt);
			}
			// A deferred wake may be parked while pooled; now that the fresh
			// contract is published, let it wake (or stay parked when pooled).
			this.#resumeStrandedIrcAsides();
		});
		this.#workPoolYieldTransition = run.catch(() => {});
		return run;
	}

	/** Settles when any in-flight yield prompt rebuild completes. Wake-turn entry
	 *  joins it so a turn never builds from stale provider bytes. */
	whenWorkPoolYieldSettled(): Promise<void> {
		return this.#workPoolYieldTransition;
	}

	#buildReplanTitleContext(): string {
		return buildReplanTitleContext(this.#withoutWithheldRecords(this.agent.state.messages));
	}

	/**
	 * Retitle a generated title from recent conversation: after a todo-init
	 * replan, or once `title.refreshAfterPrompts` operator prompts have run since
	 * it was last refreshed and the judge finds it no longer fits. A title the
	 * user set is never replaced.
	 */
	#scheduleTitleRefresh(trigger: SessionNameTrigger): void {
		if ($env.PI_NO_TITLE) return;
		// A title nobody sees only burns tiny-model calls whose result lands in
		// JSONL. Only hosts that show the title (the TUI, RPC and ACP clients)
		// name an untitled main session here, so print/eval/SDK main sessions never
		// get a first title; one that already carries a generated title (a resumed
		// transcript) keeps its configured refreshes. Headless subagent sessions
		// have no operator-visible title either (issue #5910); in an interactive
		// host the operator can focus a live subagent from the Agent Hub, where
		// the status line renders its session name, so keep the refresh there and
		// only skip subagents when no focusable UI exists.
		if (this.#agentKind === "sub" ? !isInteractiveHost() : !this.#showsTitle && !this.sessionName) return;
		if (this.#titleRefreshInFlight) return;
		const sessionId = this.sessionManager.getSessionId();
		// The first title is still being named: a refreshed title landing first would
		// make that request, which carries the card, drop its reply.
		if (this.#titleGenerationInFlightFor === sessionId) return;
		if (!this.#titleRefreshable(sessionId, trigger)) return;
		// A check consumes the prompts that triggered it whatever its verdict; prompts sent while it runs count toward the next.
		if (trigger === "drift") this.#titleDrift = undefined;
		const refresh = this.#refreshTitle(sessionId, trigger)
			.catch(err => {
				logger.warn("title-generator: title refresh failed", {
					sessionId,
					trigger,
					error: err instanceof Error ? err.message : String(err),
				});
			})
			.finally(() => {
				if (this.#titleRefreshInFlight === refresh) this.#titleRefreshInFlight = undefined;
			});
		this.#titleRefreshInFlight = refresh;
	}

	/** Whether a `trigger` refresh may still replace the title of `sessionId`. */
	#titleRefreshable(sessionId: string, trigger: SessionNameTrigger): boolean {
		return (
			this.sessionManager.getSessionId() === sessionId &&
			this.#titleRefreshEnabled(trigger) &&
			this.sessionManager.titleSource !== "user"
		);
	}

	#titleRefreshEnabled(trigger: SessionNameTrigger): boolean {
		if (trigger === "replan") return cfgTitleRefreshOnReplan.get(this.settings);
		return this.#autoTitle && cfgTitleRefreshAfterPrompts.get(this.settings) > 0;
	}

	/** Count an operator prompt toward `title.refreshAfterPrompts`. */
	#noteTitleDrift(message: AgentMessage): void {
		if (!this.sessionName || !this.#titleRefreshEnabled("drift")) return;
		const text = operatorTitleText(message);
		if (!text || isLowSignalTitleInput(text)) return;
		const sessionId = this.sessionManager.getSessionId();
		if (this.#titleDrift?.sessionId === sessionId) this.#titleDrift.prompts++;
		else this.#titleDrift = { sessionId, prompts: 1 };
	}

	/** At a settled run's end, check the title once `title.refreshAfterPrompts` operator prompts have counted. */
	#maybeRefreshTitleAfterPrompts(): void {
		const drift = this.#titleDrift;
		if (drift?.sessionId !== this.sessionManager.getSessionId()) return;
		if (drift.prompts < cfgTitleRefreshAfterPrompts.get(this.settings)) return;
		this.#scheduleTitleRefresh("drift");
	}

	/**
	 * Record an operator message as the title source while an auto-titled session
	 * is unnamed. A message {@link isLowSignalTitleInput} declines (a greeting, or
	 * one that is all attachment or markup) records no input; it arms
	 * {@link #deferredTitle} instead, so a session launched from one attached brief
	 * is still titled from the assistant's reading. An existing deferral is kept.
	 */
	#noteTitleInput(message: AgentMessage): void {
		if (!this.#autoTitle || this.sessionName || $env.PI_NO_TITLE) return;
		const text = operatorTitleText(message);
		if (!text) return;
		const sessionId = this.sessionManager.getSessionId();
		if (isLowSignalTitleInput(text)) {
			if (this.#deferredTitle?.sessionId !== sessionId) {
				this.#deferredTitle = { sessionId, declined: true, replied: false, words: 0 };
			}
			return;
		}
		this.#titleInput = { sessionId, text, replied: false, tried: false };
	}

	/**
	 * Name the unnamed session from {@link #titleInput} once its reply has begun:
	 * one request at a time, one try per operator message.
	 *
	 * Under `title.generator: fork` the request is an ephemeral side turn forked
	 * from the streaming reply on the same model, system prompt, tools and
	 * prompt-cache key, so it reads the whole prefix from cache, sees the model's
	 * own reading of the task, and asks for a card (icon and code, unless
	 * `title.icons` is `boring`) to head the title. The title model
	 * ({@link generateTitle}) takes over when the fork fails, times out or
	 * declines, and is the only path under `tiny` or a TITLE_SYSTEM.md override.
	 * Under `fork`, a title that comes back without a card gets one from a card
	 * request ({@link #cardTitle}).
	 *
	 * Returns whether a request started.
	 */
	#maybeStartTitle(): boolean {
		const input = this.#titleInput;
		const sessionId = this.sessionManager.getSessionId();
		if (!input?.replied || input.tried || input.sessionId !== sessionId || this.sessionName) return false;
		if (this.#titleGenerationInFlightFor === sessionId) return false;
		input.tried = true;
		this.#deferredTitle = { sessionId, declined: false, replied: false, words: 0 };
		if (this.#cardsAutoTitles() && this.model !== undefined) this.#forkTitle(input);
		else this.#titleWithTitleModel(input);
		return true;
	}

	/** The title model's turn at naming the session from `input`. */
	#titleWithTitleModel(input: TitleInput): void {
		// A request that only points at an attachment ("fix [Image #1]") names no
		// task the text-only title model can see; skip straight to retitling from
		// the assistant's own description of it.
		if (isAttachmentOnlyTitleInput(input.text)) this.#afterTitleRequest();
		else this.#startAutoTitle(input.text, input.sessionId);
	}

	/**
	 * Fork the streaming reply into the title request. Synchronous up to
	 * {@link runEphemeralTurn}'s snapshot, so the side turn branches from exactly
	 * this point while the main turn streams on undisturbed.
	 */
	#forkTitle(input: TitleInput): void {
		const { sessionId } = input;
		this.#titleGenerationInFlightFor = sessionId;
		const signal = this.#titleGenerationAbortController.signal;
		const started = performance.now();
		const icons = this.#cardIcons();
		// The fork is billed to the branch it branches from, even after the main
		// turn moves the leaf while this request streams.
		const usageOwner = { sessionId, parentId: this.sessionManager.getLeafId() };
		this.runEphemeralTurn({
			promptText: prompt.render(titleForkPrompt, {
				card: icons !== "boring",
				nerdFonts: icons === "nf+emoji",
			}),
			// Journaled where the billed message exists, so a fork that ends in a
			// provider error still records its spend before rejecting.
			onUsage: message => this.#reportTitleUsage(usageOwner, "title-fork", message),
			signal: AbortSignal.any([signal, AbortSignal.timeout(TITLE_FORK_TIMEOUT_MS)]),
			// Naming the session starts no turn: a refusal does not hold it.
			offPath: true,
		})
			.then(
				async ({ replyText, assistantMessage }) => {
					const title = parseCardTitleReply(replyText, icons, input.text);
					logger.debug("title-generator: fork reply", {
						sessionId,
						ms: Math.round(performance.now() - started),
						usage: assistantMessage.usage,
						reply: replyText.slice(0, 300),
						title,
					});
					if (signal.aborted || !title) {
						if (this.#titleGenerationInFlightFor === sessionId) this.#titleGenerationInFlightFor = undefined;
						this.#fallBackFromTitleFork(input, signal);
						return;
					}
					// A reply that broke the card form (no code, punctuation in the code) still
					// names the session; the request stays in flight while it gets its card.
					const named = await this.#cardTitle(title).finally(() => {
						if (this.#titleGenerationInFlightFor === sessionId) this.#titleGenerationInFlightFor = undefined;
					});
					if (this.sessionManager.getSessionId() !== sessionId || this.sessionName) return;
					await this.sessionManager.setSessionName(named, "auto");
					this.#deferredTitle = undefined;
				},
				(err: unknown) => {
					logger.debug("title-generator: fork failed", {
						sessionId,
						ms: Math.round(performance.now() - started),
						error: err,
					});
					if (this.#titleGenerationInFlightFor === sessionId) this.#titleGenerationInFlightFor = undefined;
					this.#fallBackFromTitleFork(input, signal);
				},
			)
			.catch(err => {
				logger.warn("title-generator: uncaught fork title error", {
					sessionId,
					error: err instanceof Error ? err.message : String(err),
				});
			});
	}

	/**
	 * Whether automatic titles carry a card: the `fork` generator without a
	 * TITLE_SYSTEM.md override. `tiny` and an override name plain titles.
	 */
	#cardsAutoTitles(): boolean {
		return cfgTitleGenerator.get(this.settings) === "fork" && this.#titleSystemPrompt === undefined;
	}

	/** The icons a new card may show: `title.icons`, an emoji where Nerd Fonts glyphs do not render, no card when boring. */
	#cardIcons(): TitleIcons {
		const icons = cfgTitleIcons.get(this.settings);
		return icons === "nf+emoji" && !nerdGlyphsActive() ? "emoji" : icons;
	}

	#fallBackFromTitleFork(input: TitleInput, signal: AbortSignal): void {
		if (signal.aborted) {
			this.#cancelTitle(input.sessionId);
			return;
		}
		if (this.sessionManager.getSessionId() !== input.sessionId || this.sessionName) return;
		this.#titleWithTitleModel(input);
	}

	/**
	 * Run one title-model request for `sessionId`, applying the result unless the
	 * session was renamed or replaced meanwhile.
	 */
	#startAutoTitle(text: string, sessionId: string): void {
		this.#titleGenerationInFlightFor = sessionId;
		const signal = this.#titleGenerationAbortController.signal;
		this.generateTitle(text)
			.then(async title => {
				// Re-check after generation so a later completion cannot replace
				// the first title, and a request from a replaced session cannot
				// name the current one.
				if (this.sessionManager.getSessionId() !== sessionId) return;
				if (!title || this.sessionName) return;
				const named = this.#cardsAutoTitles() ? await this.#cardTitle(title) : title;
				if (this.sessionManager.getSessionId() !== sessionId || this.sessionName) return;
				await this.sessionManager.setSessionName(named, "auto");
			})
			.catch(err => {
				logger.warn("title-generator: uncaught auto-title error", {
					providerSessionId: this.sessionId,
					reason: "uncaught-auto-title-error",
					error: err instanceof Error ? err.message : String(err),
				});
			})
			.finally(() => {
				if (this.#titleGenerationInFlightFor === sessionId) {
					this.#titleGenerationInFlightFor = undefined;
				}
				if (signal.aborted) this.#cancelTitle(sessionId);
				else this.#afterTitleRequest();
			});
	}

	/**
	 * A title request settled uninterrupted: a newer message whose reply began
	 * while it ran gets its own try, else a decline counts toward
	 * {@link #deferredTitle}.
	 */
	#afterTitleRequest(): void {
		if (!this.#maybeStartTitle()) this.#advanceDeferredTitle("declined");
	}

	/**
	 * An interrupt cancelled `sessionId`'s title request: no title model and no
	 * context retitle, but the operator's latest message tries again when its
	 * next reply begins (a flushed steer or a continue).
	 */
	#cancelTitle(sessionId: string): void {
		this.#deferredTitle = undefined;
		const input = this.#titleInput;
		if (input?.sessionId !== sessionId) return;
		input.tried = false;
		input.replied = false;
	}

	/**
	 * Record one half of the deferred-title condition; once the title model has
	 * declined and the assistant has replied, retitle from conversation context.
	 * The retry runs at most once per deferral, so a still-ambiguous exchange
	 * waits for the next user message instead of retrying every assistant turn.
	 */
	#advanceDeferredTitle(step: "declined" | "replied"): void {
		const deferred = this.#deferredTitle;
		if (!deferred) return;
		const sessionId = this.sessionManager.getSessionId();
		if (deferred.sessionId !== sessionId || this.sessionName) {
			this.#deferredTitle = undefined;
			return;
		}
		deferred[step] = true;
		if (!deferred.declined || !deferred.replied) return;
		// A request still running calls back here when it settles
		// ({@link #afterTitleRequest}), so a ready deferral waits for it rather than
		// being spent on a retry that cannot start — otherwise a brief that arrived
		// while the previous retry ran loses the only try it had.
		if (this.#titleGenerationInFlightFor === sessionId) return;
		this.#deferredTitle = undefined;
		if ($env.PI_NO_TITLE) return;
		const context = this.#buildReplanTitleContext();
		if (!context || isLowSignalTitleInput(context)) return;
		this.#startAutoTitle(context, sessionId);
	}

	#resolveTitleProviderSessionId(parentSessionId: string): string {
		if (this.#titleProviderParentSessionId === parentSessionId && this.#titleProviderSessionId) {
			return this.#titleProviderSessionId;
		}
		const titleSessionId = Bun.randomUUIDv7();
		this.#titleProviderParentSessionId = parentSessionId;
		this.#titleProviderSessionId = titleSessionId;
		return titleSessionId;
	}

	/**
	 * Generate an automatic session title tied to this session's lifecycle.
	 * Input and replan callers share the signal so interruption and disposal cancel
	 * provider and local-worker requests instead of leaving background inference alive.
	 * Online calls use a stable side-request identity so they cannot advance the
	 * foreground provider session while its request is waiting.
	 * `customSystemPrompt` swaps the title prompt for special-purpose titling
	 * (e.g. plan-save filename topics) without touching the session override.
	 */
	async generateTitle(
		firstMessage: string,
		customSystemPrompt?: string,
		signal?: AbortSignal,
	): Promise<string | null> {
		const parentSessionId = this.sessionId;
		const sessionGeneration = this.#sessionGeneration;
		const sessionId = this.#resolveTitleProviderSessionId(parentSessionId);
		// Journal ownership follows the session manager, not the provider-side id
		// titles request under (`sessionId` above is an isolated side identity).
		const usageOwner = { sessionId: this.sessionManager.getSessionId(), parentId: this.sessionManager.getLeafId() };
		// The tiny model is called directly, outside the session's metered stream, so its spend
		// is charged here, to the gate of the session that started the request.
		const costGate = this.#costGate;
		const titleSignal = signal
			? AbortSignal.any([signal, this.#titleGenerationAbortController.signal])
			: this.#titleGenerationAbortController.signal;
		// A capped session sends no further model requests, titles included.
		if (titleSignal.aborted || costGate.check()) return null;
		// The title request carries user text, so it follows this session's own credential
		// redaction policy like its conversation requests (see `settingsAwareStreamFn`).
		const title = await withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(this.settings)), () =>
			generateSessionTitle(
				this.#providerBoundary.obfuscateText(firstMessage) ?? firstMessage,
				this.#modelRegistry,
				this.settings,
				sessionId,
				this.model,
				provider => buildSessionMetadata(sessionId, provider, this.#modelRegistry.authStorage),
				customSystemPrompt ?? this.#titleSystemPrompt,
				titleSignal,
				parentSessionId,
				(message, prompt) => {
					costGate.record(message.usage.cost.total);
					this.#reportTitleUsage(usageOwner, "title", message, prompt);
				},
			),
		);
		if (await this.#sessionGenerationChanged(sessionGeneration)) return null;
		return !titleSignal.aborted && this.sessionId === parentSessionId && title !== null
			? (this.#providerBoundary.obfuscateText(title) ?? title)
			: null;
	}

	/**
	 * Journal a title request as a `model_usage` entry on the branch it ran
	 * from: its billed usage, so `/usage`, `getUsageStatistics()`, and
	 * `omp stats` count title spend, and what it was sent and replied. The
	 * title model (`title`) records its `prompt`; the fork (`title-fork`) has
	 * none, since it reads the conversation at `owner.parentId`. Titles are
	 * cosmetic: a stale session owner or a failed journal write is logged and
	 * dropped rather than failing the title.
	 */
	#reportTitleUsage(
		owner: { sessionId: string; parentId: string | null },
		purpose: "title" | "title-fork",
		message: AssistantMessage,
		prompt?: string,
	): void {
		try {
			this.sessionManager.appendModelUsage(
				{
					purpose,
					api: message.api,
					provider: message.provider,
					model: message.model,
					usage: message.usage,
					stopReason: message.stopReason,
					errorMessage: message.errorMessage,
					duration: message.duration,
					ttft: message.ttft,
					completion: completionRecord(prompt, message),
				},
				owner,
			);
		} catch (err) {
			logger.debug("title-generator: usage accounting failed", {
				sessionId: owner.sessionId,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	/** Capture before generation to detect interruption or disposal of a title request. */
	get titleGenerationSignal(): AbortSignal {
		return this.#titleGenerationAbortController.signal;
	}

	/**
	 * The title `/rename` gives the session: `title` as typed, else a fresh
	 * title-model title for the recent conversation that keeps the current
	 * title's card. A result without a card is headed by one the title model
	 * names for it, unless `title.icons` is `boring`; a failed card leaves it plain.
	 *
	 * A request that asks a model reserves a title revision first, which
	 * discards an older rename still generating; one with nothing to generate
	 * leaves it running.
	 *
	 * Resolves `null` when the conversation names no task or title generation
	 * fails, and `undefined` when a session switch or newer rename invalidated
	 * the request, or an interrupt cancelled a generated title (a typed title
	 * still applies, without the card it was waiting for).
	 */
	async renameTitle(title?: string, signal?: AbortSignal): Promise<string | null | undefined> {
		if (title && (this.#cardIcons() === "boring" || splitCardTitle(title))) return title;
		const context = title ? undefined : this.#buildReplanTitleContext();
		if (context !== undefined && (!context || isLowSignalTitleInput(context))) return null;
		const { sessionManager } = this;
		const revision = sessionManager.reserveTitleRevision();
		const sessionId = sessionManager.getSessionId();
		const titleSignal = this.titleGenerationSignal;
		const stale = () =>
			(!title && titleSignal.aborted) ||
			sessionManager.getSessionId() !== sessionId ||
			sessionManager.titleRevision !== revision;
		const named = context === undefined ? title : await this.#retitle(context, signal);
		if (stale()) return undefined;
		if (!named) return null;
		const carded = await this.#cardTitle(named, signal);
		return stale() ? undefined : carded;
	}

	/**
	 * `title` headed by a card the title model names for it, for `/rename` and
	 * automatic titles that came out plain. `title` unchanged when it already has
	 * a card, `title.icons` is `boring`, or the card request fails or names no valid card.
	 */
	async #cardTitle(title: string, signal?: AbortSignal): Promise<string> {
		const icons = this.#cardIcons();
		if (icons === "boring" || splitCardTitle(title)) return title;
		const cardPrompt = prompt.render(titleCardPrompt, { nerdFonts: icons === "nf+emoji" });
		const reply = await this.generateTitle(title, cardPrompt, signal);
		const card = reply ? parseCardReply(reply, icons) : undefined;
		return card ? formatCardTitle(card, title) : title;
	}

	/** A fresh title-model title for `context` that keeps the current title's card; null when generation fails. */
	async #retitle(context: string, signal?: AbortSignal): Promise<string | null> {
		const title = await this.generateTitle(context, undefined, signal);
		return title && keepTitleCard(this.sessionName, title);
	}

	/**
	 * Regenerate the title from recent conversation. A prompt-count check first
	 * asks the judge, and regenerates only a title it finds stale.
	 */
	async #refreshTitle(sessionId: string, trigger: SessionNameTrigger): Promise<void> {
		// A fitting title, one no judge could rate, or a session renamed or switched meanwhile keeps its title.
		if (trigger === "drift" && !((await this.#titleDrifted()) && this.#titleRefreshable(sessionId, trigger))) return;
		const context = this.#buildReplanTitleContext();
		if (!context) return;
		const retitled = await this.#retitle(context);
		if (!retitled) return;
		// A session first named without a card (a subagent, a title-model title) gets one here.
		const title = this.#cardsAutoTitles() ? await this.#cardTitle(retitled) : retitled;
		if (!this.#titleRefreshable(sessionId, trigger) || title === this.sessionName) return;
		const setSessionName = this.sessionManager.setSessionName as SetSessionNameWithTrigger;
		await setSessionName.call(this.sessionManager, title, "auto", trigger);
	}

	/**
	 * Whether the session title no longer fits the latest conversation, per the
	 * `judge` role; undefined when no judge answered. Interruption and disposal
	 * cancel the judgment as they cancel title generation.
	 */
	async #titleDrifted(): Promise<boolean | undefined> {
		const title = this.sessionName;
		if (!title) return undefined;
		const judge = resolveJudge({
			settings: this.settings,
			registry: this.#modelRegistry,
			sessionModel: this.model,
			sessionId: this.sessionId,
			metadataResolver: provider => this.agent.metadataForProvider(provider),
			purpose: "title-drift",
			onUsage: journalJudgmentUsage(this.sessionManager),
			telemetry: this.agent.telemetry,
			cache: sharedJudgmentCache(),
			costGate: this.#costGate,
		});
		const recent = buildTitleDriftTurns(this.agent.state.messages).map(turn => ({
			...turn,
			text: this.#providerBoundary.obfuscateText(turn.text) ?? turn.text,
		}));
		const signal = AbortSignal.any([
			this.#titleGenerationAbortController.signal,
			AbortSignal.timeout(TITLE_DRIFT_JUDGE_TIMEOUT_MS),
		]);
		// The judgment carries user text, so it follows this session's credential redaction policy like its title requests.
		return withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(this.settings)), () =>
			classifyTitleDrift(judge, this.#providerBoundary.obfuscateText(title) ?? title, recent, signal),
		);
	}

	/** Currently-applied {@link TITLE_SYSTEM.md} override, or undefined when the
	 *  bundled prompt is in effect. Consumed by {@link InteractiveMode} so the
	 *  first-input title path and the replan refresh share one source. */
	get titleSystemPrompt(): string | undefined {
		return this.#titleSystemPrompt;
	}

	/** Replace the title-generation system prompt override. Called by
	 *  `rescopeSessionToCwd` after the session cwd changes (e.g. `/move`
	 *  relocation) so the next replan refresh resolves
	 *  against the destination project's override. */
	setTitleSystemPrompt(prompt: string | undefined): void {
		this.#titleSystemPrompt = prompt;
	}

	/** Install the host hook that receives a typed user prompt dropped before
	 *  dispatch (an Esc abort or usage preflight denial raced turn setup). The
	 *  prompt never reached the agent or the session file, so without this hook
	 *  it would vanish; interactive mode restores it to the editor for editing. */
	setPromptDropped(handler: ((prompt: DroppedPrompt) => void) | undefined): void {
		this.#promptDropped = handler;
	}

	/** Stop work owned by the abandoned conversation before a transcript edit or retry. */
	async abortForRewind(): Promise<void> {
		await this.withQueueDrainPaused(async () => {
			await this.abort({ reason: USER_INTERRUPT_LABEL });
			this.#cancelOwnAsyncJobs();
			await Promise.all([
				this.waitForIdle(),
				this.waitForAdmittedSubmissions(),
				this.#eval.waitForIdleUnlessDisposing(),
				this.#bash.drainCancelled(),
			]);
			this.#eval.flushPending();

			// Abort can put claimed input back on the queues. Drop it after settlement,
			// while nothing can start a continuation, and invalidate deliveries still in preparation.
			this.#sessionGeneration++;
			this.#irc.clearPending();
			this.#dropPendingNextTurnMessages();
			this.#scheduledHiddenNextTurnGeneration = undefined;
			this.#releaseQueuedTtsrReservations();
			this.agent.clearAllQueues();
			this.#toolChoiceQueue.clear();
		});
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 *
	 * `reason` rides the agent's `AbortController` and surfaces verbatim on the aborted assistant
	 * message's `errorMessage`. Interrupt reasons (`USER_INTERRUPT_LABEL` for a person and
	 * `AGENT_KILL_LABEL` for a parent agent's kill) also flag the abort as deliberate. Omit it for
	 * internal/lifecycle aborts.
	 */
	async abort(options?: {
		goalReason?: "interrupted" | "internal";
		reason?: string;
		/** Force queued user follow-ups into the continuation after a user interrupt. */
		deliverQueuedMessages?: boolean;
		/**
		 * Let running tools that can (auto-background bash/eval) move into background jobs instead
		 * of being killed. Interrupts that carry queued user input set it: the user is redirecting
		 * the agent, not stopping its work.
		 */
		detachTools?: boolean;
		/** Internal `/compact` startup keeps the manual-compaction marker alive while aborting the active turn. */
		preserveCompaction?: boolean;
	}): Promise<void> {
		while (this.#projectMoveInput) await this.#projectMoveInput.promise;
		const userInterrupt = isInterruptReason(options?.reason);
		this.#pendingAbortErrorId = userInterrupt ? AIError.create(AIError.Flag.UserInterrupt) : undefined;
		// Latch only when the interrupt stops something; an idle Esc would otherwise fold
		// every later background completion for the rest of the session. A paused run counts:
		// stopping it ends the wait, so the jobs it awaited fold their results into context.
		const pausedRun = this.#runActive && !this.isStreaming;
		// Only deliverable queued work counts: input a refused request withheld is held, not stopped.
		const queuedWork = this.agent.hasDeliverableQueuedMessages();
		if (userInterrupt && (this.isStreaming || queuedWork || pausedRun)) {
			this.#advisors.autoResumeSuppressed = true;
			// The post-turn unwind (`isStreaming` without a live loop) already settled its turn.
			if (this.agent.state.isStreaming || queuedWork || pausedRun) {
				this.#turnSettledSinceUserInterrupt = false;
			}
		}
		// Pull the agent work an editor-restoring interrupt withdrew (clearQueue({ forInterrupt:
		// true })), and on a user interrupt advisor concerns, out of the steer/follow-up queues
		// before any await so the post-abort stranded-message drain can't auto-resume the run on
		// them. They are recorded in the transcript once the agent settles (below).
		const strandedMessages = this.#extractInterruptedQueuedMessages(userInterrupt);
		// Session switch/compact paths disconnect first; explicit aborts should
		// leave any queued steer/follow-up visible for the user rather than
		// auto-starting a fresh turn during cleanup.
		this.#abortInProgress = true;
		const forceQueuedDelivery = userInterrupt && options?.deliverQueuedMessages === true;
		if (forceQueuedDelivery) this.#forcedQueuedMessageDeliveryCount++;
		const unwind = Promise.withResolvers<void>();
		this.#abortUnwinds.add(unwind.promise);
		try {
			this.#titleGenerationAbortController.abort();
			if (!this.#isDisposed) this.#titleGenerationAbortController = new AbortController();
			this.#abortAutolearnCapture();
			for (const controller of this.#usagePreflightAbortControllers) controller.abort();
			for (const controller of this.#commandAbortControllers) controller.abort(options?.reason);
			this.#recovery.abortRetry();
			this.#promptGeneration++;
			// Cancel any awaited pre-dispatch setup (e.g. Hindsight auto-recall) so the
			// admitted submission unwinds now instead of at the recall timeout (#12668).
			this.#promptSetupAbortController?.abort(options?.reason);
			this.#scheduledHiddenNextTurnGeneration = undefined;
			let manualCompactionCleanup: Promise<void> | undefined;
			if (options?.preserveCompaction) {
				// Manual `/compact` installed its own #compactionAbortController before
				// this internal abort and must keep it alive (that marker is what makes
				// isCompacting report true during startup). Any in-flight
				// auto-compaction MUST still be cancelled, though: otherwise a
				// background maintenance pass races the manual run and both
				// appendCompaction/replaceMessages, double-rewriting session history.
				this.#maintenance.abortAutomaticCompaction();
			} else {
				manualCompactionCleanup = this.#maintenance.abortCompaction(options?.reason);
			}
			this.abortBash();
			this.abortEval();
			const computerControlRevocation = revokeComputerControlForOwner(this.#eval.getKernelOwnerId());
			const postPromptDrain = this.#cancelPostPromptTasks(options?.reason);
			this.agent.abort(options?.reason, { detachTools: options?.detachTools });
			await Promise.all([postPromptDrain, computerControlRevocation]);
			await this.agent.waitForIdle();
			// Only a disconnected abort has saves to wait for; an await here would let other work run before the
			// maintenance barrier below.
			if (this.#disconnectedMessageCount !== undefined) await this.#persistMessagesEndedWhileDisconnected();
			// agent_end maintenance can enqueue a retry after the first cancellation.
			// Keep the abort barrier up until those handlers settle, then cancel
			// anything they scheduled before making the session revivable. Only
			// agent_end is awaited: a message_end stalled in an extension hook would
			// otherwise hold /new and every abort for the full handler timeout.
			await this.#drainAgentEndMaintenance();
			this.#recovery.abortRetry();
			await this.#cancelPostPromptTasks();
			await this.#recovery.finishAbortedRetry();
			// `/compact` disconnects the agent subscription until its finally block.
			// Do not let abort-and-replace callers start a new prompt before that cleanup
			// finishes, or the replacement turn's events are neither forwarded nor persisted.
			await manualCompactionCleanup;
			await this.#drainAutolearnCapture();
			await this.#goalRuntime.onTaskAborted({ reason: options?.goalReason ?? "interrupted" });
			// The loop has restored any claimed input by now. Promote forced follow-ups
			// before flushing agent_end so observers see the pending continuation.
			if (forceQueuedDelivery) this.#promoteForcedFollowUps();
			// Clear prompt-in-flight state: waitForIdle resolves when the agent loop's finally
			// block runs, but nested prompt setup/finalizers may still be unwinding. Without this,
			// a subsequent prompt() can incorrectly observe the session as busy after an abort.
			this.#resetInFlight();
			this.#resetSessionStopContinuationState();
			this.#clearPendingSessionStopContinuations();
			// Safety net: if the agent loop aborted without producing an assistant
			// message (e.g. failed before the first stream), the in-flight yield was
			// never resolved or rejected by the normal message_end path. Reject it now
			// so any requeue callback still fires and the queue stays consistent.
			if (this.#toolChoiceQueue.hasInFlight) {
				this.#toolChoiceQueue.reject("aborted");
			}
			// Record the queued messages the interrupt took out of the queues as persisted
			// transcript entries without triggering a turn, plus any advisor cards that
			// arrived via AdviseTool routing mid-abort and were parked hidden in
			// #pendingNextTurnMessages while the turn was still tearing down. Other deferred
			// next-turn context (non-advisor) stays queued, in order. A turn another source
			// started during the awaits above (an idle triggerTurn send, an IRC wake) that is
			// already streaming must not get them spliced into its live stream: they ride that
			// turn as follow-ups instead. A prompt still in its setup has sent nothing yet, so
			// recording them now puts them ahead of it, as for any later prompt.
			const parkedAdvisorCards = this.#pendingNextTurnMessages.filter(isAdvisorCard);
			if (parkedAdvisorCards.length > 0) {
				this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(m => !isAdvisorCard(m));
			}
			for (const message of [...strandedMessages, ...parkedAdvisorCards]) {
				if (isAdvisorCard(message)) this.#preserveAdvisorCard(message);
				else if (this.agent.state.isStreaming) {
					// Requeued as ordinary work: a later abort must not take it out again.
					this.#interruptWithdrawnMessages.delete(message);
					this.agent.followUp(message);
				} else if (this.#refusalInForce() && !this.#authorizedInput.has(message)) {
					// Held input never reaches the transcript before a request carries it: it waits, queued and held.
					this.#interruptWithdrawnMessages.delete(message);
					this.agent.followUp(message);
					this.#holdInputAgain([message], this.#hold.generation);
				} else this.#recordWithoutTurn([message]);
			}
		} finally {
			this.#abortInProgress = false;
			this.#drainStrandedQueuedMessages();
			if (forceQueuedDelivery) this.#forcedQueuedMessageDeliveryCount--;
			this.#abortUnwinds.delete(unwind.promise);
			unwind.resolve();
			this.#scheduleRunCheck();
		}
	}

	#recordActivation(): void {
		if (this.#agentKind === "main") recordSessionActivation(this.sessionManager);
	}

	/**
	 * Record the live model preset when the session file's active branch holds another one. Being on
	 * none is recorded once the branch has recorded a preset, or with `left` (the session left its
	 * preset), so a resume does not put it on the configured default.
	 */
	#recordModelPreset(left = false): void {
		if (this.#agentKind !== "main") return;
		const preset = this.settings.sessionModelPreset;
		const recorded = this.sessionManager.getModelPreset();
		// Never recording a preset and recording none differ: only the latter keeps a resume off the default.
		const recordNone = left && recorded === undefined;
		if (sameSessionModelPreset(preset, recorded) && !recordNone) return;
		this.sessionManager.appendModelPreset(preset ?? null);
	}

	/**
	 * Start a new session, optionally with initial messages and parent tracking.
	 * Clears all messages and starts a new session.
	 * Listeners are preserved and will continue receiving events.
	 * @param options - Optional initial messages and parent session path
	 * @returns true if completed, false if cancelled by hook
	 * @throws SessionIdError when `options.sessionId` is not a lowercase UUID or another session carries it; the
	 *   current session stays.
	 */
	async newSession(options?: NewSessionOptions): Promise<boolean> {
		const queued = this.#enterSessionTransition(() => this.newSession(options));
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		this.#assertVibeSessionTransitionAllowed("start a new session");
		if (options?.sessionId !== undefined) {
			await this.sessionManager.assertSessionIdAvailable(options.sessionId, options.sessionDir);
		}
		const previousSessionFile = this.sessionFile;

		// Emit session_before_switch event with reason "new" (can be cancelled)
		if (this.#extensionRunner?.hasHandlers("session_before_switch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_switch",
				reason: "new",
			})) as SessionBeforeSwitchResult | undefined;

			if (result?.cancel) {
				return false;
			}
		}

		const disconnectGeneration = await this.#abortDisconnected();
		const previousSession = { sessionId: this.sessionManager.getSessionId(), sessionFile: this.sessionFile };
		let advisorRecordersDetached = false;
		this.#cancelOwnAsyncJobs();
		this.#maintenance.cancelSpeculation();
		this.#maintenance.resetColdCompactionState();
		this.#closeAllProviderSessions("new session");
		await this.#bash.flushPending();
		this.#flushExcludedRows();
		const bashTransition = this.#bash.beginSessionTransition({ persistDetached: options?.drop !== true });
		let sessionTransitioned = false;
		try {
			advisorRecordersDetached = true;
			await this.#advisors.drainAndDetachRecorders();
			try {
				this.#releaseQueuedTtsrReservations();
				this.agent.reset();
				this.#prunedTerminalFailure = undefined;
				this.tokenRate.reset();
				if (options?.drop && previousSessionFile) {
					try {
						await this.sessionManager.dropSession(previousSessionFile);
					} catch (err) {
						logger.error("Failed to delete session during /delete", { err });
					}
				} else {
					await this.sessionManager.flush();
				}
				await this.sessionManager.newSession({
					...options,
					additionalDirectories: cfgWorkspaceAdditionalDirectories.get(this.settings),
				});
				await this.#secrets.load([]);
				this.#restoreSamplingOverrides();
				this.ttsrManager?.resetSession();
				this.#recordActivation();
				this.#bash.markSessionTransition(bashTransition);
				// The new session owns the transcript from here, so the previous
				// conversation's advisor spend is retired with it. Clearing at the commit
				// point keeps the status line honest even if a later step below throws.
				this.#advisors.clearCost();
				sessionTransitioned = true;
			} finally {
				await this.#finishBashTransition(bashTransition, sessionTransitioned);
			}
			// The new session is committed: the outgoing session's UI goes now, so a later step that
			// throws cannot leave it on the new session, and before the hooks below register the new one's.
			this.#beginSessionUiTeardown().commit();

			this.#clearSessionScopedToolState();
			this.#clearCheckpointRuntimeState();
			this.setTodoPhases([]);
			this.#freshProviderSessionId = undefined;
			this.#releaseInheritedProviderPromptCacheKey();
			this.#syncAgentSessionId();
			await this.#prewalk.resetForNewSession(this.#agentKind === "main" && cfgPrewalkEnabled.get(this.settings));
			// Re-apply the configured selector so the new session does not inherit
			// the previous session's auto-classified effort: auto stays auto but
			// restarts at the provisional level; a pinned level re-resolves to itself.
			this.#models.restoreThinkingLevel(this.configuredThinkingLevel());
			// The new transcript has no head of its own yet: its first request folds one.
			this.#restartHeads();
			this.#memory.rekeyForCurrentSessionId();
			// Best-effort, as the prewalk reset above: the new session is committed, so a memory backend whose
			// prompt rebuild fails must not stop the rest of its setup. The rebuild below renders the prompt again.
			try {
				await this.#memory.resetContextForNewTranscript();
			} catch (error) {
				logger.warn("Failed to reset the memory context for the new session", { error });
			}
			this.#dropPendingNextTurnMessages();
			this.#exchangeHeldRecords(previousSession);
			this.#pendingExcludedRows = [];
			// The abort above may have skipped the loop's final aside poll (issue: stranded
			// asides survive an aborted turn by design so a resumed session can still see
			// them); discard here so they cannot leak into the new session's transcript via
			// the first ordinary prompt's IrcBridge.flushPending(). Bump #sessionGeneration in
			// the same breath so an aside-queueing call still awaiting normalization for the
			// outgoing session also drops its record instead of landing in this new one.
			this.#irc.clearPending();
			this.#sessionGeneration++;
			this.#scheduledHiddenNextTurnGeneration = undefined;
			this.#allowQueuedMessageDrainRetry();
			this.#usagePreflightReadyForNextModelCall = false;

			this.sessionManager.appendThinkingLevelChange(this.thinkingLevel, this.configuredThinkingLevel());
			this.sessionManager.appendServiceTierChange(this.#models.serviceTierEntry());
			this.#recordModelPreset();

			this.#todo.resetCycle();
			this.#scheduledPrompts.reload();
			this.#planReferenceSent = false;
			this.#planReferencePath = "local://PLAN.md";
			this.#planReferenceApproved = false;
			this.#advisors.resetSessionState();
			advisorRecordersDetached = false;
			this.#reconnectToAgent(disconnectGeneration);
			await this.#reconcileModeAfterTransition();
			// Drop the process-lifetime context-file cache so the rebuild re-reads
			// AGENTS.md and friends from disk: the user may have edited them since
			// the previous session started, and proposeHeadRefresh() re-runs
			// discovery but would otherwise hit stale cached bytes (issue #9273).
			// The workspace-roots block must also reflect the new session's
			// directory set, not the previous session's — refresh before the next
			// turn goes out.
			resetCapabilities();
			this.#transcriptEpoch++;
			await this.proposeHeadRefresh();

			this.#reseedCostGate();
			// Emit session_switch event with reason "new" to hooks
			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_switch",
					reason: "new",
					previousSessionFile,
				});
			}

			this.#releasePersistedBrowserTabs();
			return true;
		} finally {
			try {
				if (advisorRecordersDetached) {
					if (sessionTransitioned) this.#advisors.resetSessionState();
					else this.#advisors.reattachRecorderFeeds();
				}
			} finally {
				// A committed new session keeps answering whatever failed after the commit. A no-op once
				// reconnected, after a nested transition disconnected again, or after dispose.
				if (sessionTransitioned) this.#reconnectToAgent(disconnectGeneration);
			}
		}
	}

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string, source: "auto" | "user" = "auto", trigger?: SessionNameTrigger): Promise<boolean> {
		const setSessionName = this.sessionManager.setSessionName as SetSessionNameWithTrigger;
		return setSessionName.call(this.sessionManager, name, source, trigger);
	}

	/** Write pending bash output and every session entry to the session file, as {@link fork} does before copying it. */
	async flushToDisk(): Promise<void> {
		await this.#bash.flushPending();
		this.#flushExcludedRows();
		await this.sessionManager.flush();
	}

	/**
	 * Fork the current session, creating a new session file with the exact same state.
	 * Copies all entries and artifacts to the new session.
	 * Unlike newSession(), this preserves all messages in the agent state.
	 *
	 * With `entryId`, the new file instead holds only the root-to-entry path through that
	 * transcript message, inclusive, plus the artifacts, and the transition runs like
	 * {@link branch} (`session_before_branch`/`session_branch` hooks with reason `"fork"`,
	 * agent messages rebuilt from the cut). A cut inside an assistant tool-call batch is
	 * extended through the batch's recorded tool results (see {@link #resolveCutLeaf}), and
	 * the hook's `entryId` is that last kept entry. An entry fork always requires an idle
	 * session; `options.requireIdle` applies the same rule to the whole-session fork.
	 * Either refusal throws {@link SessionBusyError} before any session state is discarded.
	 * @returns true if completed, false if cancelled by hook or not persisting
	 */
	async fork(entryId?: string, options?: { requireIdle?: boolean }): Promise<boolean> {
		const queued = this.#enterSessionTransition(() => this.fork(entryId, options));
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		this.#assertVibeSessionTransitionAllowed("fork the session");
		const requireIdleFor = entryId !== undefined || options?.requireIdle ? "fork the session" : undefined;
		if (entryId !== undefined) {
			const target = this.sessionManager.getEntry(entryId);
			if (!target || !isTranscriptEntry(target)) {
				throw new Error(`Invalid entry ID for forking: ${entryId}`);
			}
			const leafId = this.#resolveCutLeaf(entryId);
			// Await inside the `using` scope so the transition stays open until it settles.
			// Kept tool results may cite `local://N.log`, so the fork carries the spills too.
			return await this.#branchIntoNewSession("fork", leafId, leafId, {
				trigger: "fork",
				copyArtifacts: true,
				requireIdleFor,
			});
		}
		if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);
		const previousSessionFile = this.sessionFile;
		const previousSessionId = this.sessionManager.getSessionId();

		// Emit session_before_switch event with reason "fork" (can be cancelled)
		if (this.#extensionRunner?.hasHandlers("session_before_switch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_switch",
				reason: "fork",
			})) as SessionBeforeSwitchResult | undefined;

			if (result?.cancel) {
				return false;
			}
		}

		await this.flushToDisk();
		// Work admitted during the hook or flush awaits would be copied mid-flight.
		if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);
		let advisorRecordersDetached = false;
		try {
			advisorRecordersDetached = true;
			// Fork keeps the conversation, but still needs a quiet artifact boundary:
			// stop and settle in-flight advisors before muting their feeds.
			await this.#advisors.drainAndDetachRecorders();
			const bashTransition = this.#bash.beginSessionTransition();

			// Fork the session (creates new session file with same entries)
			let forkResult: { oldSessionFile: string; newSessionFile: string } | undefined;
			try {
				// No file means fork() is a no-op. Otherwise invalidate admitted
				// prompt setup before the asynchronous identity rewrite begins.
				if (previousSessionFile) this.#promptGeneration++;
				forkResult = await this.sessionManager.fork(this.getSubagentTreeSpend());
			} catch (error) {
				this.#bash.finishSessionTransition(bashTransition, false);
				throw error;
			}
			if (!forkResult) {
				this.#bash.finishSessionTransition(bashTransition, false);
				return false;
			}
			this.#bash.markSessionTransition(bashTransition);
			await this.#finishBashTransition(bashTransition, true);
			// The fork clones the transcript and keeps this recovery state running
			// under a fresh id, so the work already produced is still this session's.
			this.#recovery.reanchorServedAttribution(previousSessionId);
			this.#carrySubagentTree(previousSessionId);

			await copySessionArtifacts(forkResult.oldSessionFile, forkResult.newSessionFile);

			// Update agent session ID
			this.#freshProviderSessionId = undefined;
			this.#adoptInheritedProviderPromptCacheKey();
			this.#syncAgentSessionId();
			// The list is the same, but under a new session id: no list write tells the backend.
			this.#mirrorTodoPhases();
			this.#scheduledPrompts.reload();
			this.#memory.rekeyForCurrentSessionId();
			this.#advisors.reattachRecorderFeeds();
			advisorRecordersDetached = false;
			await this.#memory.resetContextForNewTranscript();
			await this.#reconcileModeAfterTransition();

			this.#recordActivation();
			// Emit session_switch event with reason "fork" to hooks
			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_switch",
					reason: "fork",
					previousSessionFile,
				});
			}

			return true;
		} finally {
			if (advisorRecordersDetached) this.#advisors.reattachRecorderFeeds();
		}
	}

	/**
	 * Branch a copy of assistant message `entryId` cut after its content part `keepPart` off the message's
	 * parent, followed by the recorded results of the tool calls it keeps; returns the new leaf.
	 */
	#appendCutCopy(entryId: string, message: AssistantMessage, keepPart: number): string {
		// The recorded results of the message's calls, in session order.
		const path = this.sessionManager.getBranch(this.#resolveCutLeaf(entryId));
		const results = new Map<string, ToolResultMessage>();
		for (const entry of path.slice(path.findIndex(item => item.id === entryId) + 1)) {
			if (entry.type === "message" && entry.message.role === "toolResult")
				results.set(entry.message.toolCallId, entry.message);
		}
		// A kept call never goes without its result: one that has none is left out.
		const content = message.content
			.slice(0, keepPart + 1)
			.filter(part => part.type !== "toolCall" || results.has(part.id));
		const { errorMessage: _, ...rest } = message;
		let leafId = this.sessionManager.appendMessageToBranch(
			{ ...rest, content, stopReason: content.at(-1)?.type === "toolCall" ? "toolUse" : "stop" },
			this.sessionManager.getEntry(entryId)!.parentId,
			{ preserveActiveLeaf: false },
		);
		for (const part of content) {
			if (part.type !== "toolCall") continue;
			leafId = this.sessionManager.appendMessageToBranch(results.get(part.id)!, leafId, {
				preserveActiveLeaf: false,
			});
		}
		return leafId;
	}

	/**
	 * Extend `entryId` through its batch's tool results on the selected branch, never
	 * beyond the active leaf ({@link fork}, {@link navigateTree} onto a non-user entry).
	 * Off that branch no answer is authoritative: follow the newest recorded result rather
	 * than replay answered calls as unanswered. Bookkeeping entries are kept
	 * only when a later matching result follows them.
	 */
	#resolveCutLeaf(entryId: string): string {
		const answered = new Set<string>();
		let batch: AssistantMessage | undefined;
		const path = this.sessionManager.getBranch(entryId);
		for (let index = path.length - 1; index >= 0; index--) {
			const entry = path[index];
			if (isBatchBoundary(entry)) break;
			if (entry.type !== "message") continue;
			if (entry.message.role === "toolResult") {
				answered.add(entry.message.toolCallId);
				continue;
			}
			if (entry.message.role === "assistant") batch = entry.message;
			break;
		}
		const pending = new Set<string>();
		for (const block of batch?.content ?? []) {
			if (block.type === "toolCall" && !answered.has(block.id)) pending.add(block.id);
		}

		if (pending.size === 0) return entryId;
		const active = this.sessionManager.getBranchView();
		const onActivePath = active[path.length - 1]?.id === entryId;
		let index = path.length;
		let leafId = entryId;
		let cursor = entryId;
		while (pending.size > 0) {
			// The active path, including its leaf, is authoritative: never pick a sibling
			// answer there. Off it, the newest result beats replaying calls as unanswered.
			let next: SessionEntry | undefined;
			if (onActivePath) next = active[index++];
			else {
				const children = this.sessionManager.getChildren(cursor);
				next =
					children.findLast(
						child =>
							child.type === "message" &&
							child.message.role === "toolResult" &&
							pending.has(child.message.toolCallId),
					) ?? (children.length === 1 ? children[0] : undefined);
			}
			if (!next) break;
			if (next.type === "message") {
				if (next.message.role !== "toolResult" || !pending.delete(next.message.toolCallId)) break;
				leafId = next.id;
			} else if (isBatchBoundary(next)) break;
			cursor = next.id;
		}
		return leafId;
	}

	/** Close non-loop input and hold queued turns without interrupting the admitted turn. */
	holdProjectMoveInput(): void {
		this.#projectMoveScope?.check();
		for (const ref of this.#agentRegistry?.list() ?? []) {
			if (
				ref.session === this ||
				!(
					ref.parentSessionKey === this.instanceKey ||
					(this.#agentId && ref.parentId === this.#agentId) ||
					ref.history?.rootSessionId === this.sessionId
				)
			)
				continue;
			if (
				ref.runsElsewhere ||
				(!ref.session && ref.sessionFile) ||
				(ref.session && !isRegisteredLocalSession(ref.session) && !ref.sessionFile)
			) {
				throw new Error(
					`Cannot move: nested agent ${ref.id} has a parked revival or a writer that cannot follow the move`,
				);
			}
		}
		this.#independentMoveWriter.freeze();
		this.#projectMoveInput = Promise.withResolvers<void>();
		this.#queueDrainPauseDepth++;
		this.#idleMaintenance?.refresh();
	}

	/** In-flight streams and foreground tools finish (or park the *whole* batch); never abort to move. */
	async awaitProjectMoveSafePoint(signal: AbortSignal): Promise<void> {
		for (;;) {
			signal.throwIfAborted();
			if (
				this.isDisposed ||
				this.isSessionTransitioning ||
				this.isBashRunning ||
				this.isEvalRunning ||
				this.isCompacting ||
				this.isBackgroundCompacting ||
				this.isRetrying ||
				this.#commandAbortControllers.size ||
				this.#branchSummaryAbortController ||
				this.#titleRefreshInFlight ||
				this.#autolearnCaptureAbortController ||
				this.#deferredExtensionLoad ||
				this.#abortInProgress ||
				this.#asyncJobManager?.getRunningJobs(this.#agentId ? { ownerId: this.#agentId } : undefined).length ||
				(this.#evalToolSession && hasLiveOwnedService(this.#evalToolSession))
			) {
				throw new Error(
					`Cannot freeze session ${this.sessionId}: background work or a session transition is active`,
				);
			}
			if (
				(!this.isStreaming && !this.hasAdmittedSubmission) ||
				(this.agent.isPaused && this.#admittedSubmissionCount <= 1)
			)
				break;
			const wake = Promise.withResolvers<void>();
			const notify = (): void => wake.resolve();
			this.#projectMoveWake = notify;
			signal.addEventListener("abort", notify, { once: true });
			try {
				await wake.promise;
			} finally {
				signal.removeEventListener("abort", notify);
				this.#projectMoveWake = undefined;
			}
		}

		const owner = this.#eval.getKernelOwnerId();
		if (
			this.hasPostPromptWork ||
			livePythonKernelsOwnedBy(owner).length ||
			hasVmContextOwnedBy(owner) ||
			listLeftoverProcesses(this.sessionId, heldShellProcesses(this.sessionId), [], () => []).length
		) {
			throw new Error(`Cannot freeze session ${this.sessionId}: an independent writer is still running`);
		}
		if (this.#asyncJobManager && !this.#moveJobsHeld) {
			this.#asyncJobManager.freezeProjectJobs(this.#agentId);
			this.#moveJobsHeld = true;
		}
	}

	/** Task hosts bind their retained prompt/revival recipe to the same adoption as the live session. */
	setProjectMoveScope(scope: { check(): void; adopt(paths: readonly ProjectPathMove[]): void }): void {
		this.#projectMoveScope = scope;
	}

	adoptProjectReferences(paths: readonly ProjectPathMove[]): void {
		const map = (value: string): string => remapMovePath(value, paths);
		this.#settingsWorkspaceDirectories = this.#settingsWorkspaceDirectories.map(map);
		this.#planReferencePath = map(this.#planReferencePath);
		if (this.#movedFromEmptySessionFile) this.#movedFromEmptySessionFile = map(this.#movedFromEmptySessionFile);
		if (this.#sessionInit?.sessionFile) this.#sessionInit.sessionFile = map(this.#sessionInit.sessionFile);
		this.#projectMoveScope?.adopt(paths);
	}

	releaseProjectMoveInput(): void {
		const input = this.#projectMoveInput;
		if (!input) return;
		this.#projectMoveInput = undefined;
		this.#independentMoveWriter.thaw();
		this.#queueDrainPauseDepth--;
		if (this.#moveJobsHeld) {
			this.#asyncJobManager!.thawProjectJobs(this.#agentId);
			this.#moveJobsHeld = false;
		}
		input.resolve();
		this.#idleMaintenance?.refresh();
		if (this.#queueDrainPauseDepth === 0) {
			this.#scheduleIdleQueueDrain();
			this.#resumeStrandedIrcAsides();
		}
		this.#scheduleRunCheck();
	}

	/** Move the active session and artifacts after enforcing mode transition invariants. */
	async moveSession(newCwd: string, targetSessionDir?: string): Promise<void> {
		this.#assertVibeSessionTransitionAllowed("move the session");
		await this.sessionManager.moveTo(newCwd, targetSessionDir);
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	/**
	 * Set model directly.
	 * Validates that a credential source is configured (synchronously, without
	 * refreshing OAuth or running command-backed key programs). Active switches
	 * always take effect; if the current transcript is too large for the target
	 * model, the next prompt's compaction/error path owns that recovery instead
	 * of leaving the session pinned to the old model.
	 * @throws Error if no API key available for the model
	 */
	async setModel(
		model: Model,
		role: string = "default",
		options?: {
			selector?: string;
			thinkingLevel?: ThinkingLevel;
			persist?: boolean;
		},
	): Promise<{ switched: boolean }> {
		return this.#models.setModel(model, role, options);
	}

	/** Selects a model for this session without updating persisted model settings. */
	async setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: { ephemeral?: boolean },
	): Promise<void> {
		await this.#models.setModelTemporary(model, thinkingLevel, options);
	}

	/** Apply an agent URL change using the same session-only controls as the model and effort pickers. */
	async applyAgentModelChange(change: AgentModelChange): Promise<AgentModelSelectionState> {
		if (this.#isDisposed) throw new Error("Agent session is closed.");
		if ("effort" in change) {
			if (!this.model) throw new Error("Agent session has no active model.");
			this.setThinkingLevel(change.effort);
		} else {
			const generation = this.#sessionGeneration;
			await this.#models.selectAgentModel(change, () => !this.#isDisposed && generation === this.#sessionGeneration);
		}
		const model = this.model;
		if (!model) throw new Error("Agent session has no active model.");
		return { model: formatModelStringWithRouting(model), effort: this.configuredThinkingLevel() };
	}

	/** Cycles the scoped model set, or all available models when no scope exists. */
	cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		return this.#models.cycleModel(direction);
	}

	/** Resolves configured role models and the currently active role index. */
	getRoleModelCycle(roleOrder: readonly string[]): RoleModelCycle | undefined {
		return this.#models.getRoleModelCycle(roleOrder);
	}

	/** Applies a resolved role model without changing global settings. */
	applyRoleModel(entry: ResolvedRoleModel): Promise<void> {
		return this.#models.applyRoleModel(entry);
	}

	/** Cycles the configured role models in the supplied order. */
	cycleRoleModels(
		roleOrder: readonly string[],
		direction: "forward" | "backward" = "forward",
	): Promise<RoleModelCycleResult | undefined> {
		return this.#models.cycleRoleModels(roleOrder, direction);
	}

	/** Lists available models after applying the configured enabled-model filter; see {@link ModelControls.getAvailableModels}. */
	getAvailableModels(roleLookup?: ModelRoleLookup): Model[] {
		return this.#models.getAvailableModels(roleLookup);
	}

	/**
	 * Put this session on a model preset, with role edits of its own or none, and record it in the
	 * session file, so a resume restores it.
	 */
	setModelPreset(preset: SessionModelPreset | undefined): void {
		this.settings.setSessionModelPreset(preset);
		this.#recordModelPreset(preset === undefined);
	}

	/** Selects the session thinking level and optionally persists it as the default. */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean = false): void {
		this.#prewalk.releaseHandoff();
		this.#models.setThinkingLevel(level, persist);
	}

	/** Advances through the thinking selectors supported by the active model. */
	cycleThinkingLevel(): ConfiguredThinkingLevel | undefined {
		// Ownership transfers only when a level is selected; the level is applied synchronously, before any
		// in-flight prewalk switch can resume and read the epoch.
		const level = this.#models.cycleThinkingLevel();
		if (level !== undefined) this.#prewalk.releaseHandoff();
		return level;
	}

	/** Lists all selectable effort selectors for the active model. */
	getAvailableEffortSelectors(): ConfiguredThinkingLevel[] {
		return this.#models.getAvailableEffortSelectors();
	}

	/** Reports whether the active model family has selected Fast or Ultrafast. */
	isFastModeEnabled(): boolean {
		return this.#models.isFastModeEnabled();
	}

	/** Reports whether Fast or Ultrafast service is realized by the active model. */
	isFastModeActive(): boolean {
		return this.#models.isFastModeActive();
	}

	/** Reports whether Fast can be turned on for the active model; turning it off never depends on it. */
	isFastModeSupported(): boolean {
		return this.#models.isFastModeSupported();
	}

	/** Returns the fast tier a fresh session on `model` realizes from configured `tier.*` settings. */
	configuredFastTier(model: Model): FastServiceTier | undefined {
		return this.#models.configuredFastTier(model);
	}

	/** Effective wire service tier for a request to `model` under the live per-family tiers. */
	effectiveServiceTier(model: Model): ServiceTier | undefined {
		return this.#models.effectiveServiceTier(model);
	}

	/** Record the Claude account lane that served this session's latest Anthropic request. */
	noteAnthropicSlowModeLane(lane: string): void {
		this.#anthropicSlowModeLane = lane;
	}

	/**
	 * Slow-mode lane of the Claude account this session last used, or
	 * undefined before its first Anthropic subscription request.
	 */
	getAnthropicSlowModeLane(): AnthropicSlowModeLane | undefined {
		const lane = this.#anthropicSlowModeLane;
		return lane === undefined ? undefined : anthropicSlowModeLanes.lane(lane);
	}

	/**
	 * Status-line label for the Claude account's usage-limit stage, e.g.
	 * `limit reached · wrapping up · resets 14:30` or (with `/slow on`)
	 * `low priority until 14:30 · 62% left`; undefined outside both stages or
	 * off an Anthropic model.
	 */
	getAnthropicSlowModeLabel(): string | undefined {
		return formatUsageLimitLabel(this.getUsageLimitState());
	}

	/**
	 * Usage-limit stage of the active model's account (wrap-up allowance or
	 * low-priority lane); undefined outside both stages. Claude subscriptions
	 * are the only producer today.
	 */
	getUsageLimitState(): UsageLimitState | undefined {
		if (this.model?.provider !== "anthropic") return undefined;
		return this.getAnthropicSlowModeLane()?.status(
			undefined,
			cfgProvidersAnthropicSlowMode.get(this.settings) === "auto",
		);
	}

	/**
	 * Mid-run, once per wrap-up window: tell the model to checkpoint when its
	 * Claude account runs on the wrap-up allowance and nothing (low priority,
	 * extra usage) will carry the work past it.
	 */
	#steerAnthropicWrapUp(): void {
		const lane = this.#anthropicSlowModeLane;
		if (lane === undefined || this.model?.provider !== "anthropic") return;
		const window = anthropicSlowModeLanes
			.lane(lane)
			.wrapUpHintKey(cfgProvidersAnthropicSlowMode.get(this.settings) === "auto");
		if (window === undefined) return;
		const key = `${lane}#${window}`;
		if (this.#anthropicWrapUpHinted === key) return;
		this.#anthropicWrapUpHinted = key;
		this.agent.steer({
			role: "custom",
			customType: "anthropic-usage-wrap-up",
			content: anthropicUsageWrapUpPrompt,
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		});
	}

	/** Sets or clears one model family's live service tier. */
	setServiceTierFamily(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		this.#models.setServiceTierFamily(family, tier);
	}

	/** Enables or disables priority service for the active model family. */
	setFastMode(enabled: boolean): boolean {
		return this.#models.setFastMode(enabled);
	}

	/** Toggles priority service for the active model family. */
	toggleFastMode(): boolean {
		return this.#models.toggleFastMode();
	}

	/**
	 * Account for a turn whose service tier did not reach the wire.
	 *
	 * A provider refusal (Anthropic rejected fast mode and the turn was retried
	 * without it) is recorded against the credential that served it, so later
	 * turns go to an account or API key that offers the tier, or run at
	 * standard speed, while `/fast` stays on. Only a refusal that cannot be
	 * recorded switches the tier off. A tier that credential selection withheld
	 * up front is announced once per transition.
	 */
	async #settleServiceTier(message: AssistantMessage): Promise<void> {
		if (message.disabledFeatures?.includes("priority") && this.serviceTierByFamily.anthropic === "priority") {
			let recorded = false;
			try {
				recorded = await this.#modelRegistry.authStorage.limits.markServiceTierUnavailable(message.provider, {
					credentialId: message.credentialId,
					serviceTier: "priority",
					modelId: message.model,
				});
			} catch (error) {
				logger.warn("Failed to record a refused service tier", { provider: message.provider, error });
			}
			if (recorded) {
				// Credential selection now keeps fast mode away from this account; the
				// provider's session-wide latch would silence the accounts that offer it too.
				clearAnthropicFastModeFallback(this.#providerSessionState);
				this.emitNotice(
					"warning",
					"Fast mode was refused for the account serving this turn; retried without it. Later turns use an account or API key that offers it, else standard speed.",
					"priority",
				);
			} else {
				this.setServiceTierFamily("anthropic", undefined);
				this.emitNotice(
					"warning",
					"Priority/fast mode rejected for this model; retried without it. Fast mode is now off.",
					"priority",
				);
			}
			return;
		}
		const model = this.model;
		if (!model || model.provider !== message.provider || model.id !== message.model) return;
		const withheld = message.disabledFeatures?.includes(SERVICE_TIER_UNAVAILABLE_FEATURE) === true;
		if (this.#models.noteServiceTierWithheld(model, withheld) && withheld) {
			this.emitNotice(
				"info",
				"No available account offers the selected service tier for this model; running at standard speed until one does.",
				"priority",
			);
		}
	}

	/** Reports whether the OpenAI `ultrafast` tier is selected for the active model. */
	isUltrafastModeEnabled(): boolean {
		return this.#models.isUltrafastModeEnabled();
	}

	/** Enables or disables the OpenAI `ultrafast` tier; `false` when the active model does not offer it. */
	setUltrafastMode(enabled: boolean): boolean {
		return this.#models.setUltrafastMode(enabled);
	}

	/** Sets the active model family's tier from a `:<speed>` suffix; `false` when the model cannot run it. */
	setModelSpeed(speed: ModelSpeed): boolean {
		return this.#models.setModelSpeed(speed);
	}

	/**
	 * What `/slow` controls for the active model: the `flex` service tier on the
	 * OpenAI/Google families, or subscription slow mode on direct Anthropic.
	 */
	#slowModeTarget(): { kind: "flex"; family: ServiceTierFamily } | { kind: "anthropic" } | undefined {
		const model = this.model;
		if (!model) return undefined;
		if (model.provider === "anthropic") return { kind: "anthropic" };
		if (model.provider === "stencil") return undefined;
		const family = serviceTierFamily(model);
		return family && isServiceTierForFamily(family, "flex") ? { kind: "flex", family } : undefined;
	}

	/** Whether `/slow` applies to the active model (flex tier or Claude low priority). */
	isSlowModeSupported(): boolean {
		return this.#slowModeTarget() !== undefined;
	}

	/**
	 * Where `/slow` for the active model is stored: `global` for the persisted
	 * config every session shares (`providers.anthropic.slowMode`), `session`
	 * for this session's flex service tier; undefined without a slow mode.
	 */
	getSlowModeScope(): "session" | "global" | undefined {
		const target = this.#slowModeTarget();
		if (!target) return undefined;
		return target.kind === "anthropic" ? "global" : "session";
	}

	/**
	 * Reports whether `/slow` is on for the active model. `false` when the
	 * active model has no slow mode, even while another provider's persisted
	 * setting (`providers.anthropic.slowMode`) stays on.
	 */
	isSlowModeEnabled(): boolean {
		const target = this.#slowModeTarget();
		if (!target) return false;
		if (target.kind === "anthropic") return cfgProvidersAnthropicSlowMode.get(this.settings) === "auto";
		return this.serviceTierByFamily[target.family] === "flex";
	}

	/**
	 * `/slow on|off` for the active model. OpenAI/Google: sets or clears this
	 * session's `flex` tier. Anthropic: sets `providers.anthropic.slowMode` to
	 * `auto`/`off`; on also enters an already-offered (or user-stopped) slow
	 * window right away, off stops the active one. Returns false when the model
	 * has no slow mode.
	 */
	setSlowMode(enabled: boolean): boolean {
		const target = this.#slowModeTarget();
		if (!target) return false;
		if (target.kind === "flex") {
			if (enabled) this.setServiceTierFamily(target.family, "flex");
			else if (this.serviceTierByFamily[target.family] === "flex") {
				this.setServiceTierFamily(target.family, undefined);
			}
			return true;
		}
		cfgProvidersAnthropicSlowMode.set(this.settings, enabled ? "auto" : "off");
		const lane = this.getAnthropicSlowModeLane();
		if (enabled) lane?.accept();
		else lane?.stop("user");
		return true;
	}

	/** Flips the `skillful` setting for this session only. See {@link setSkillful}. */
	async toggleSkillful(): Promise<boolean> {
		return this.setSkillful(!cfgSkillful.get(this.settings));
	}

	/**
	 * Sets the `skillful` setting for this session only (never persisted).
	 * Returns the new value.
	 *
	 * With an empty transcript the rebuilt system prompt simply carries or
	 * drops the `<skills>` listing. Mid-session the provider-visible prompt
	 * stays byte-stable: disabling is a no-op until the next session, and
	 * enabling appends a single hidden notice carrying the listing so the
	 * model learns the skills without a prompt-prefix rewrite.
	 */
	async setSkillful(enabled: boolean): Promise<boolean> {
		if (enabled === cfgSkillful.get(this.settings)) return enabled;
		cfgSkillful.override(this.settings, enabled);
		await this.#applySkillful(enabled);
		return enabled;
	}

	/**
	 * Applies a `skillful` change to the live session per {@link setSkillful};
	 * idempotent per value so the setter and the setting watch never double-apply.
	 */
	async #applySkillful(enabled: boolean): Promise<void> {
		if (enabled === this.#skillfulApplied) return;
		this.#skillfulApplied = enabled;
		if (this.agent.state.messages.length === 0) {
			await this.proposeHeadRefresh();
		} else if (enabled) {
			// Enabled covers top-level tools and tool commands: every path through
			// which the model can still reach a reader.
			const hasSkillReader = this.getEnabledToolNames().some(name => toolReadsSkillUris(this.getToolByName(name)));
			const renderedSkills = renderSkillDescriptions(
				hasSkillReader ? this.skills.filter(skill => isSkillListed(skill, this.hiddenSkillNames)) : [],
			);
			// Hidden-only sessions have no catalog rows, but the notice template
			// still carries the `skill://<name>` syntax the model needs: hidden
			// skills stay reachable by URI even though they are never listed.
			const hasReadableSkills = hasSkillReader && this.skills.length > 0;
			const alreadyAnnounced = this.agent.state.messages.some(
				message => message.role === "custom" && message.customType === "skillful-notice",
			);
			if (hasReadableSkills && !alreadyAnnounced) {
				await this.sendCustomMessage(
					{
						customType: "skillful-notice",
						content: prompt.render(skillfulNoticePrompt, { skills: renderedSkills }),
						display: false,
					},
					{ deliverAs: "nextTurn" },
				);
			}
		}
	}

	/** Lists thinking levels supported by the active model. */
	getAvailableThinkingLevels(): ReadonlyArray<Effort> {
		return this.#models.getAvailableThinkingLevels();
	}

	// =========================================================================
	// Message Queue Mode Management
	// =========================================================================

	/**
	 * Set steering mode. Persists to global config by default; pass
	 * `persist: false` for a session-only change (RPC) that leaves Settings —
	 * and therefore later sessions and subagents — untouched.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time", persist = true): void {
		this.agent.setSteeringMode(mode);
		if (persist) {
			cfgSteeringMode.set(this.settings, mode);
		}
	}

	/**
	 * Set follow-up mode. Persists to global config by default; pass
	 * `persist: false` for a session-only change (RPC) that leaves Settings —
	 * and therefore later sessions and subagents — untouched.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time", persist = true): void {
		this.agent.setFollowUpMode(mode);
		if (persist) {
			cfgFollowUpMode.set(this.settings, mode);
		}
	}

	/**
	 * Set interrupt mode. Persists to global config by default; pass
	 * `persist: false` for a session-only change (RPC) that leaves Settings —
	 * and therefore later sessions and subagents — untouched.
	 */
	setInterruptMode(mode: "immediate" | "wait", persist = true): void {
		this.agent.setInterruptMode(mode);
		if (persist) {
			cfgInterruptMode.set(this.settings, mode);
		}
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this.#branchSummaryAbortController?.abort();
	}

	#isTerminalYieldToolResult(event: { toolName: string; isError?: boolean; result?: { details?: unknown } }): boolean {
		if (event.toolName !== "yield" || event.isError) return false;
		return endsRunOnYield(yieldItem(event.result?.details), this.forcedFinalYield);
	}

	#markTerminalYieldToolCall(toolCallId: string): void {
		this.#lastSuccessfulYieldToolCallId = toolCallId;
		this.#yieldTerminationPending = true;
	}

	#assistantMessageHasSuccessfulYieldToolCall(assistantMessage: AssistantMessage, toolCallId: string): boolean {
		const lastToolCall = assistantMessage.content
			.slice()
			.reverse()
			.find((content): content is ToolCall => content.type === "toolCall");
		return lastToolCall?.name === "yield" && lastToolCall.id === toolCallId;
	}

	#assistantEndedWithSuccessfulYield(assistantMessage: AssistantMessage): boolean {
		const toolCallId = this.#lastSuccessfulYieldToolCallId;
		return toolCallId ? this.#assistantMessageHasSuccessfulYieldToolCall(assistantMessage, toolCallId) : false;
	}

	#findSuccessfulYieldAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | undefined {
		const toolCallId = this.#lastSuccessfulYieldToolCallId;
		if (!toolCallId) return undefined;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message.role !== "assistant") continue;
			if (this.#assistantMessageHasSuccessfulYieldToolCall(message, toolCallId)) return message;
		}
		return undefined;
	}

	#enforceRewindBeforeYield(): boolean {
		if (!this.#checkpointState || this.#pendingRewindReport) {
			return false;
		}
		const reminder = [
			"<system-warning>",
			"You are in an active checkpoint. You MUST call rewind with your investigation findings before yielding. Do NOT yield without completing the checkpoint.",
			"</system-warning>",
		].join("\n");
		this.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: reminder }],
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#scheduleAgentContinue({
			source: "checkpoint-rewind-reminder",
			generation: this.#promptGeneration,
		});
		return true;
	}

	#extractRewindReport(messages: AgentMessage[]): string | undefined {
		const checkpointState = this.#checkpointState;
		if (!checkpointState) return undefined;
		if (this.#pendingRewindReport) return this.#pendingRewindReport;
		for (let i = messages.length - 1; i >= checkpointState.checkpointMessageCount; i--) {
			const message = messages[i];
			if (message?.role !== "toolResult") continue;
			const semanticResult = semanticToolResult(message.toolName, message);
			if (semanticResult?.toolName !== "rewind") continue;
			const details = semanticResult.details;
			const detailReport =
				details && typeof details === "object" && "report" in details && typeof details.report === "string"
					? details.report.trim()
					: "";
			const textReport = message.content.find(part => part.type === "text")?.text.trim() ?? "";
			const report = detailReport || textReport;
			return report.length > 0 ? report : undefined;
		}
		return undefined;
	}

	async #applyRewind(report: string, activeMessages?: AgentMessage[], turn?: AgentTurnEndContext): Promise<void> {
		const checkpointState = this.#checkpointState;
		if (!checkpointState) {
			return;
		}
		this.#bash.withBranchTransition(() => {
			try {
				this.sessionManager.branchWithSummary(checkpointState.checkpointEntryId, report, {
					startedAt: checkpointState.startedAt,
				});
			} catch (error) {
				logger.warn("Rewind branch checkpoint missing, falling back to root", {
					error: error instanceof Error ? error.message : String(error),
				});
				this.sessionManager.branchWithSummary(null, report, { startedAt: checkpointState.startedAt });
			}
		});
		// The cut branch may hold the live preset's entry: record it where the session now continues.
		this.#recordModelPreset();

		const rewoundAt = new Date().toISOString();
		const details = { report, startedAt: checkpointState.startedAt, rewoundAt };
		this.sessionManager.appendCustomMessageEntry(
			REWIND_REPORT_MESSAGE_TYPE,
			prompt.render(rewindReportTemplate, { report }),
			false,
			details,
			"agent",
		);
		// Rewind cuts the exploration branch, but sibling calls in this tool batch
		// have already run. Reparent their calls and results together so the next
		// provider turn (and a resumed session) can see their completed work.
		if (turn?.message.role === "assistant") {
			const siblingResults = turn.toolResults.filter(
				result => semanticToolResult(result.toolName, result)?.toolName !== "rewind",
			);
			if (siblingResults.length > 0) {
				const siblingIds = new Set(siblingResults.map(result => result.toolCallId));
				const calls = turn.message.content.filter(
					(block): block is ToolCall => block.type === "toolCall" && siblingIds.has(block.id),
				);
				if (calls.length > 0) {
					const callIds = new Set(calls.map(call => call.id));
					this.sessionManager.appendMessage(
						sanitizeAssistantForReparentedHistory({ ...turn.message, content: calls }),
					);
					for (const result of siblingResults) {
						if (callIds.has(result.toolCallId)) this.sessionManager.appendMessage(result);
					}
				}
			}
		}
		this.#lastCompletedRewind = { report, startedAt: checkpointState.startedAt, rewoundAt };
		// The branch cut may drop the entry of a fold made while exploring; the rewind branch
		// continues under the live head, so record it there again.
		const head = this.#tools.committedHead;
		if (head) this.#unpersistedHead = { ...head, changed: false, cause: "rewind" };

		if (activeMessages) {
			for (const message of activeMessages) {
				if (message.role === "toolResult" && semanticToolResult(message.toolName, message)?.toolName === "rewind") {
					this.#rewoundToolResultIds.add(message.toolCallId);
				}
			}
		}
		const sessionContext = this.buildDisplaySessionContext();
		if (activeMessages) {
			activeMessages.splice(0, activeMessages.length, ...sessionContext.messages);
		}
		this.replaceMessagesFromSessionContext(activeMessages ?? sessionContext.messages);
		this.#keepRunChainOnSelectedBranch();
		this.#advisors.resetSessionState({ preserveCost: true });
		this.#todo.syncFromBranch();
		this.#syncBranchRegistries();
		this.#closeCodexProviderSessionsForHistoryRewrite();
		this.#checkpointState = undefined;
		this.#pendingRewindReport = undefined;
	}
	/** Plan-mode decision affordances: `ask`, or plan approval via `propose`. */
	#isPlanDecisionTool(toolCall: { name: string; arguments?: Record<string, unknown> }): boolean {
		return toolCall.name === "ask" || isProposeToolCall(toolCall);
	}

	async #enforcePlanModeDecisionAtSettle(): Promise<boolean> {
		if (!this.#planModeState?.enabled) {
			return false;
		}
		const assistantMessage = this.#findLastAssistantMessage();
		if (!assistantMessage) {
			return false;
		}
		if (assistantMessage.stopReason === "error" || assistantMessage.stopReason === "aborted") {
			return false;
		}
		if (this.#planDecisionAwaitsUser) {
			return false;
		}

		const calledDecisionTool = assistantMessage.content.some(
			content => content.type === "toolCall" && this.#isPlanDecisionTool(content),
		);
		if (calledDecisionTool) {
			this.#planModeReminderCount = 0;
			this.#planModeReminderAwaitingProgress = false;
			return false;
		}

		const hasToolCall = assistantMessage.content.some(content => content.type === "toolCall");
		if (hasToolCall) {
			return false;
		}
		if (this.#planModeReminderAwaitingProgress) {
			return false;
		}
		if (this.#planModeReminderCount >= PLAN_MODE_REMINDER_MAX) {
			logger.debug("Plan mode convergence: reminder cap reached; yielding to user");
			return false;
		}
		const hasRequiredTools = this.#tools.registry.has("ask") && this.#tools.registry.has(PROPOSE_COMMAND_NAME);
		if (!hasRequiredTools) {
			logger.warn("Plan mode enforcement skipped because ask/propose tools are unavailable", {
				activeToolNames: this.agent.state.tools.map(tool => tool.name),
			});
			return false;
		}

		this.#planModeReminderCount++;
		this.#planModeReminderAwaitingProgress = true;
		this.#toolChoiceQueue.pushOnce("required", { label: "plan-mode-decision" });
		const reminder = prompt.render(planModeToolDecisionReminderPrompt, {
			askToolName: "ask",
			bashToolName: "bash",
			proposeIsCommand: this.#tools.activeToolCommands !== undefined,
		});
		const reminderMessage: Message = {
			role: "developer",
			content: [{ type: "text", text: reminder }],
			attribution: "agent",
			timestamp: Date.now(),
		};

		this.agent.appendMessage(reminderMessage);
		this.sessionManager.appendMessage(reminderMessage);
		this.#scheduleAgentContinue({
			source: "plan-mode-reminder",
			generation: this.#promptGeneration,
			// If the continuation never runs (new prompt, dispose, compaction,
			// handoff), the forced choice must not leak onto an unrelated turn.
			onSkip: () => this.#toolChoiceQueue.removeByLabel("plan-mode-decision"),
		});
		return true;
	}

	/**
	 * Rebuild the model catalog after an `extendedContext` toggle or a
	 * `compaction.modelThresholds` edit and rebind the active model when its
	 * effective context window changed. Same-model rebinds skip provider-session
	 * resets (`modelsAreEqual` sees no change), so this only refreshes metadata
	 * consumers (compaction thresholds, context display).
	 */
	async #reapplyContextWindowPolicy(): Promise<void> {
		// Refit the bound row right away (the agent's model resolver applies this
		// session's settings to its known tiers), so a prompt started before the
		// catalog rebuild settles already runs with the new window.
		const previousModel = this.model;
		if (previousModel) this.agent.setModel(previousModel);
		try {
			await this.#modelRegistry.reapplyModelPolicies();
			const currentModel = this.model;
			if (!currentModel || this.#isDisposed) return;
			const found = this.#modelRegistry.find(currentModel.provider, currentModel.id);
			const updated =
				found && this.#modelRegistry.fitContextWindow(withUpstreamPinOf(found, currentModel), this.settings);
			// Compare against the window bound before the refit so dependent state
			// still reconciles once even though the refit already moved the row.
			const baseline = previousModel && modelsAreEqual(previousModel, currentModel) ? previousModel : currentModel;
			if (updated && updated.contextWindow !== baseline.contextWindow) {
				if (routedModelsAreEqual(currentModel, updated)) {
					// Same routed model, new window: the provider-side replay state still matches
					// the conversation, so rebind without retiring its provider sessions.
					this.agent.setModel(updated);
					await this.#reconcileModelDependentState();
				} else {
					await this.#setModelWithProviderSessionReset(updated);
				}
			}
		} catch (error) {
			logger.warn("context-window policy reapply failed", { error });
		}
	}

	async #setModelWithProviderSessionReset(
		model: Model,
		options?: { restoringSession: boolean; commit?: boolean },
	): Promise<void> {
		const currentModel = this.model;
		const isChanging = !routedModelsAreEqual(currentModel, model);
		if (currentModel) {
			// Reselecting the same routed model on the same transport keeps its provider sessions: their
			// `previous_response_id` chain and Codex WebSocket still match the conversation, and retiring
			// them forces a full-context replay on a fresh connection that misses the prompt cache.
			// Otherwise requests from here on open fresh provider sessions, while the retired ones stay open
			// (parked) until the next model call commits the switch: switching back first restores them, and
			// a response still streaming over them keeps them until its run ends.
			if (!sameProviderSessionRoute(currentModel, model)) {
				for (const state of this.#retireProviderSessionsForModelSwitch(currentModel, model)) {
					this.#parkedProviderSessions.set(state, currentModel);
				}
				this.#unparkProviderSessions(model);
			}
			// A transcript transition (reload, session switch) commits at once: its new history is
			// no conversation the parked sessions can continue.
			if (options?.commit) this.#closeParkedProviderSessions();
			if (isChanging && !options?.restoringSession) {
				this.#maintenance.noteModelSwitch(currentModel);
				// A restore puts back the model the resumed session's prefix was cached under, so the
				// key it just adopted from that session's header still matches; only a sent switch drops it.
				this.#notePromptShapeChanging();
			}
		}
		this.agent.setModel(model);
		// Model mutations driven through ModelControls (explicit /model, prewalk
		// hand-offs, retry-fallback, model cycling) funnel through this method,
		// so this is the single point that notifies subscribers (ACP config
		// sync, RPC, TUI status line) — callers that bypass ModelControls never
		// need to remember to notify separately. `switchSession`'s rollback
		// restores via `agent.setModel` directly and emits its own corrective
		// event.
		//
		// Fan-out uses the synchronous `#emit`, matching `thinking_level_changed`:
		// `model_changed` has no extension-facing hook (`#emitExtensionEvent`
		// never maps it), so routing it through `#emitSessionEvent` would only
		// add an extension-delivery await inside every model switch — including
		// retry-fallback on the error path.
		if (isChanging) {
			this.#emit({ type: "model_changed" });
		}

		// A model that cannot replay the latest provider-native compaction reads
		// the history behind it instead (see `BuildSessionContextOptions.model`):
		// rebuild the context whenever the two models stand on different boundaries.
		if (isChanging && this.#providerBoundary.readsOtherCompaction(currentModel, model)) {
			this.agent.replaceMessages(this.buildDisplaySessionContext(model).messages);
		}

		await this.#reconcileModelDependentState();
	}

	async #reconcileModelDependentState(): Promise<void> {
		try {
			await this.#maintenance.renderArchiveForModel();
		} catch (error) {
			logger.warn("snapcompact archive view after model change failed", { error: String(error) });
		}

		try {
			await this.#tools.reconcileThinkTool();
		} catch (error) {
			logger.warn("think tool reconcile after model change failed", { error });
		}

		try {
			await this.#tools.reconcileVideoReadTool();
		} catch (error) {
			logger.warn("video_read tool reconcile after model change failed", { error: String(error) });
		}
	}

	#closeCodexProviderSessionsForHistoryRewrite(): void {
		// Parked sessions served the history before the rewrite: switching back must not revive them.
		this.#closeParkedProviderSessions();
		const currentModel = this.model;
		if (currentModel?.api !== "openai-codex-responses") return;
		this.#closeProviderSessionsForModelSwitch(currentModel, currentModel);
	}

	#resetCodexProviderAfterCompaction(compaction: CodexCompactionContext): void {
		resetOpenAICodexHistoryAfterCompaction({
			providerSessionState: this.#providerSessionState,
			sessionId: this.sessionId,
			compaction,
		});
	}

	#resetCurrentResponsesProviderSession(reason: string): void {
		const currentModel = this.model;
		if (currentModel?.api === "openai-responses") {
			// Keep the closed record: it rebuilds history from message content until
			// the next success, while a fresh one on a host without connection
			// binding would resend the native items the server just refused.
			this.#providerSessionState.get(`openai-responses:${currentModel.provider}`)?.close();
		} else if (currentModel?.api === "openai-codex-responses") {
			this.#closeProviderSessionsForModelSwitch(currentModel, currentModel);
		} else {
			return;
		}
		logger.debug("Reset Responses provider session after stale replay error", {
			provider: currentModel.provider,
			model: currentModel.id,
			api: currentModel.api,
			reason,
		});
	}

	/**
	 * Closes at once the provider sessions a switch from `currentModel` to `nextModel` would retire
	 * (see {@link #retireProviderSessionsForModelSwitch}), for resets that invalidate them in place.
	 */
	#closeProviderSessionsForModelSwitch(currentModel: Model, nextModel: Model): void {
		this.#closeRetiredProviderSessions(this.#retireProviderSessionsForModelSwitch(currentModel, nextModel));
	}

	/** Closes the sessions switches parked once the current run ends: nothing can switch back to them any more. */
	#closeParkedProviderSessions(): void {
		if (this.#parkedProviderSessions.size === 0) return;
		const parked = [...this.#parkedProviderSessions.keys()];
		this.#parkedProviderSessions.clear();
		void this.agent.waitForIdle().then(() => this.#closeRetiredProviderSessions(parked));
	}

	/** Puts back the sessions a switch away from `model` parked, where no newer session took their key. */
	#unparkProviderSessions(model: Model): void {
		for (const [state, owner] of this.#parkedProviderSessions) {
			const providerKey = this.#retiredProviderSessions.get(state);
			if (
				providerKey === undefined ||
				!sameProviderSessionRoute(owner, model) ||
				this.#providerSessionState.has(providerKey)
			) {
				continue;
			}
			this.#parkedProviderSessions.delete(state);
			this.#retiredProviderSessions.delete(state);
			this.#providerSessionState.set(providerKey, state);
		}
	}

	/**
	 * Moves the provider sessions a switch from `currentModel` to `nextModel` invalidates out of
	 * `#providerSessionState`, so later requests open fresh ones, and returns them for the caller to close.
	 * `#closeAllProviderSessions` closes whatever is still retired.
	 */
	#retireProviderSessionsForModelSwitch(currentModel: Model, nextModel: Model): ProviderSessionState[] {
		const providerKeys = new Set<string>();
		if (currentModel.api === "openai-codex-responses" || nextModel.api === "openai-codex-responses") {
			providerKeys.add("openai-codex-responses");
		}
		if (currentModel.api === "openai-responses") {
			providerKeys.add(`openai-responses:${currentModel.provider}`);
		}
		if (nextModel.api === "openai-responses") {
			providerKeys.add(`openai-responses:${nextModel.provider}`);
		}

		// `openai-completions` sessions are keyed `openai-completions:<provider>:<resolvedBaseUrl>:<modelId>`
		// and cache backend-specific decisions (strict-tools disable scopes, reasoning-effort
		// fallbacks). The resolved request base URL can differ from the catalog `model.baseUrl`
		// (Moonshot env override, Alibaba Coding Plan enterprise URL, Azure deployment URL),
		// so evict by provider prefix when the user moves away from that completions backend.
		let completionsPrefixToEvict: string | undefined;
		if (currentModel.api === "openai-completions") {
			const currentScope = `${currentModel.provider}:${currentModel.baseUrl ?? ""}`;
			const nextScope =
				nextModel.api === "openai-completions" ? `${nextModel.provider}:${nextModel.baseUrl ?? ""}` : undefined;
			if (currentScope !== nextScope) {
				completionsPrefixToEvict = `openai-completions:${currentModel.provider}:`;
			}
		}

		const retired: ProviderSessionState[] = [];
		for (const providerKey of providerKeys) {
			const state = this.#providerSessionState.get(providerKey);
			if (!state) continue;
			retired.push(state);
			this.#retiredProviderSessions.set(state, providerKey);
			this.#providerSessionState.delete(providerKey);
		}

		if (completionsPrefixToEvict !== undefined) {
			for (const [key, state] of this.#providerSessionState) {
				if (!key.startsWith(completionsPrefixToEvict)) continue;
				retired.push(state);
				this.#retiredProviderSessions.set(state, key);
				this.#providerSessionState.delete(key);
			}
		}

		return retired;
	}

	/** Closes `states` (every retired session by default) that are still open, once each. */
	#closeRetiredProviderSessions(
		states: Iterable<ProviderSessionState> = [...this.#retiredProviderSessions.keys()],
	): void {
		for (const state of states) {
			const providerKey = this.#retiredProviderSessions.get(state);
			if (providerKey === undefined) continue;
			this.#retiredProviderSessions.delete(state);
			this.#parkedProviderSessions.delete(state);
			try {
				state.close();
			} catch (error) {
				logger.warn("Failed to close provider session state during model switch", {
					providerKey,
					error: String(error),
				});
			}
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Cancel an in-progress retry. With the retried request already in flight, the
	 * retry is that turn: stop it too, so one cancel ends both.
	 */
	abortRetry(): void {
		const retriedRequestInFlight = this.isRetryRequestInFlight;
		this.#recovery.abortRetry();
		if (retriedRequestInFlight) void this.abort({ reason: USER_INTERRUPT_LABEL });
	}

	/** Whether auto-retry is currently in progress. */
	get isRetrying(): boolean {
		return this.#recovery.isRetrying;
	}

	/** Whether the pending retry's request is already running, so cancelling it also stops the turn. */
	get isRetryRequestInFlight(): boolean {
		return this.#recovery.isRetrying && this.agent.state.isStreaming;
	}

	/** Whether auto-retry is enabled. */
	get autoRetryEnabled(): boolean {
		return this.#recovery.autoRetryEnabled;
	}

	/** Toggle the auto-retry setting. `persist` saves it to global config; the default applies a session-scoped override. */
	setAutoRetryEnabled(enabled: boolean, persist = false): void {
		this.#recovery.setAutoRetryEnabled(enabled, persist);
	}

	/** Whether the last turn ended aborted/failed on a tool call, so {@link retry} would re-attempt it. */
	get hasAbortedToolCallTail(): boolean {
		return this.#recovery.hasAbortedToolCallTail(this.#prunedTerminalFailure);
	}

	/** Retry the last failed assistant turn when the session is idle. */
	retry(): Promise<boolean> {
		return this.#retry();
	}

	async #retry(options?: { replayTools?: boolean }): Promise<boolean> {
		// The retry is an explicit request, stamped here before any await.
		const entryGeneration = this.#hold.stamp();
		const refused = this.#refusalInForce();
		// A refused reply is the refusal's record: the retry drops it only as its run starts, so a blocked retry leaves
		// that record in place. The retry's control item takes what the refusal held once its run's request is sent.
		const didRetry = await this.#recovery.retry(this.#prunedTerminalFailure, {
			...options,
			dropAtRunStart: refused,
			release: entryGeneration,
		});
		if (didRetry && refused) this.#allowQueuedMessageDrainRetry();
		// A manual retry is the user resuming the run they interrupted, so it lifts the
		// interrupt's auto-resume suppression the same way a typed prompt does.
		if (didRetry) this.#advisors.autoResumeSuppressed = false;
		return didRetry;
	}

	/**
	 * Go on with the turn the previous process was in when it ended (`omp --restore`).
	 *
	 * A turn cut off without an exit record (a crash, SIGKILL or power loss records
	 * none) is first closed the way exit recovery closes one whose exit was recorded:
	 * its unfinished tool calls get "outcome unknown" results and an interrupted-turn
	 * abort ends it. That turn is then retried as `/retry` does: a batch whose every
	 * call was cut off before any of them started runs again, otherwise the model
	 * answers from where the transcript stops. A batch with a call that started never
	 * runs again: its effects may have landed (a `pkill` that took this process down
	 * would take the restored one down too). Nor does a batch holding a call whose
	 * subagents go on as background jobs (`continuing`); a hidden notice names those
	 * subagents instead. A turn that finished, failed, or the user interrupted stays
	 * as it is.
	 *
	 * @returns whether a continuation was scheduled; false while a turn runs, without
	 * a model, or with nothing left unfinished.
	 */
	async restoreInterruptedTurn(continuing: ContinuingSubagents = {}): Promise<boolean> {
		const branch = this.sessionManager.getBranch();
		if (this.isStreaming || !hasRestorableTurn(branch)) return false;
		const model = this.model;
		if (!model) return false;
		const abort = createInterruptedTurnAbortMessage(
			branch,
			{ api: model.api, provider: model.provider, model: model.id },
			{ assumeExit: true },
		);
		if (abort) {
			for (const result of createInterruptedToolResults(branch)) this.sessionManager.appendMessage(result);
			this.sessionManager.appendMessage(abort);
			this.replaceMessagesFromSessionContext(this.buildDisplaySessionContext().messages);
		}
		const ids = continuingFromLastBatch(branch, continuing);
		if (ids.length > 0) {
			this.#appendCustomMessage({
				role: "custom",
				customType: RESTORED_SUBAGENTS_MESSAGE_TYPE,
				content: prompt.render(restoredSubagentsTemplate, { ids }),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
		}
		const restored = await this.#retry({ replayTools: ids.length === 0 && !lastBatchStarted(branch) });
		if (restored && this.#asyncJobManager) {
			restoreTerminatedBashJobs(branch, this.#asyncJobManager, this.getAgentId());
		}
		return restored;
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command and retain the session/branch that owned its start.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.useUserShell If true, allow caller to request configured user-shell routing
	 * @param options.onRecorded Receives the `bashExecution` message the run is recorded as, once it is persisted or queued; a throw is logged
	 */
	executeBash(command: string, onChunk?: (chunk: string) => void, options?: BashExecuteOptions): Promise<BashResult> {
		if (this.#projectMoveInput)
			return this.#projectMoveInput.promise.then(() => this.executeBash(command, onChunk, options));
		return this.#bash.executeBash(command, onChunk, options);
	}

	/** Record a bash result supplied outside executeBash in the current ownership scope. */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		this.#bash.recordBashResult(command, result, options);
	}

	/** Cancel running bash commands. */
	abortBash(): void {
		this.#bash.abort();
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this.#bash.isRunning;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this.#bash.hasPendingMessages;
	}

	// =========================================================================
	// User-Initiated Python Execution
	// =========================================================================

	/**
	 * Execute Python code in the shared kernel.
	 * Uses the same kernel session as eval's Python backend, allowing collaborative editing.
	 * @param code The Python code to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, execution won't be sent to LLM ($$ prefix)
	 * @param options.onRecorded Receives the `pythonExecution` message the cell is recorded as, once it is persisted or queued; a throw is logged
	 */
	executePython(
		code: string,
		onChunk?: (chunk: string) => void,
		options?: PythonExecuteOptions,
	): Promise<PythonResult> {
		if (this.#projectMoveInput)
			return this.#projectMoveInput.promise.then(() => this.executePython(code, onChunk, options));
		return this.#eval.executePython(code, onChunk, options);
	}

	assertEvalExecutionAllowed(): void {
		this.#independentMoveWriter.assertWritable();
		this.#eval.assertExecutionAllowed();
	}

	/**
	 * Track Python work started outside AgentSession.executePython so dispose can await and abort it too.
	 */
	trackEvalExecution<T>(execution: Promise<T>, abortController: AbortController): Promise<T> {
		return this.#eval.trackExecution(execution, abortController);
	}

	/**
	 * Record a Python execution result in session history.
	 */
	recordPythonResult(code: string, result: PythonResult, options?: { excludeFromContext?: boolean }): void {
		this.#eval.recordPythonResult(code, result, options);
	}

	/**
	 * Cancel running Python execution.
	 */
	abortEval(): void {
		this.#eval.abort();
	}

	/** Whether a Python execution is currently running */
	get isEvalRunning(): boolean {
		return this.#eval.isRunning;
	}

	/** Whether there are pending Python messages waiting to be flushed */
	get hasPendingPythonMessages(): boolean {
		return this.#eval.hasPendingMessages;
	}

	/**
	 * Flush pending Python messages to agent state and session.
	 */

	// =========================================================================
	// IRC Delivery
	// =========================================================================

	/** Whether a queued IRC message ends a `wait` (see {@link IrcBridge.hasInterrupts}). */
	hasIrcInterrupts(): boolean {
		return this.#irc.hasInterrupts();
	}

	/** Delivers an IRC message into this recipient session. */
	deliverIrcMessage(msg: IrcMessage): Promise<"injected" | "woken"> {
		// The sender's context is active here; the delivery is the recipient's work.
		return this.#inLogContext(() => this.#irc.deliver(msg));
	}

	/** Recognizes parent IRC steering at message consumption, without promoting queued requests. */
	isParentIrcSteer(message: AgentMessage): boolean {
		return this.#irc.isParentSteer(message);
	}

	/** Waits for any in-flight IRC wake-turn relays. */
	waitForIrcReplies(): Promise<void> {
		return this.#irc.waitForReplies();
	}

	/** Whether a message from `from` still waits here for a turn of its own (a reply can still come). */
	hasQueuedIrcFrom(from: string): boolean {
		return this.#irc.hasQueuedFrom(from);
	}

	/** Senders with an IRC message still queued here for a turn of its own. */
	queuedIrcSenders(): string[] {
		return this.#irc.queuedSenders();
	}

	/** Registers an in-flight IRC wake-turn relay. */
	trackIrcReply(pending: Promise<void>): void {
		this.#irc.trackReply(pending);
	}

	/**
	 * Installs task-executor monitoring around kept-alive subagent turns that
	 * have no executor caller: IRC wakes, focused prompts and bare continuations.
	 */
	setIrcWakeTurnObserver(
		observer: ((records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined) | undefined,
	): void {
		this.#ircWakeTurnObserver = observer;
	}

	/**
	 * Resolves once no turn observation is open or still finishing: every turn the
	 * {@link setIrcWakeTurnObserver} observer started has been reported. An observer
	 * finishes after its turn's run ends, so {@link waitForIdle} can return first.
	 */
	async waitForTurnObservations(): Promise<void> {
		while (this.#unsettledTurnObservations.size > 0) {
			await Promise.all(this.#unsettledTurnObservations);
		}
	}

	/**
	 * Holds IRC wakes from anyone but the parent while the task executor drives
	 * this session's run, whose monitor would take a wake turn's answer as the
	 * run's result. Held messages wait as deferred wakes and get a monitored turn
	 * of their own once every hold is released. Returns the release.
	 */
	holdIrcWakes(): () => void {
		this.#ircWakeHolds++;
		this.#notifyWakeState();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#ircWakeHolds--;
			this.#resumeStrandedIrcAsides();
			this.#notifyWakeState();
		};
	}

	/**
	 * Has every turn of this session (continuations, idle deliveries, user prompts, IRC wakes) belong to the task
	 * executor monitor driving its run, until the returned release: the IRC wake observer opens no observation of
	 * its own for them. The executor takes it only while that monitor is attached. Returns the release.
	 */
	ownContinuations(): () => void {
		this.#continuationOwners++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#continuationOwners--;
		};
	}

	/**
	 * Observe changes of {@link ircWakesPending} and {@link hasPendingWake} that no session
	 * event carries: an IRC wake hold taken or released, an idle compaction's waiting wakes
	 * settling, an owned job settling, its delivery ending or being acknowledged, a child
	 * agent's status or any block changing. A worker-homed session's publisher republishes
	 * on them, so main's lifecycle parks it once it may and agents waiting on it read a
	 * current {@link hasPendingWake}.
	 */
	subscribeWakeState(listener: () => void): () => void {
		this.#wakeStateListeners.add(listener);
		return () => this.#wakeStateListeners.delete(listener);
	}

	#notifyWakeState(): void {
		for (const listener of this.#wakeStateListeners) listener();
		this.#scheduleRunCheck();
	}

	/**
	 * Stage the outgoing conversation's UI teardown when the session moves to a different
	 * conversation (`newSession`, `switchSession`): `listener` runs just before the incoming
	 * `session_switch` hooks, so what they register survives. The switch commits the staged
	 * teardown once it can no longer fail, or rolls it back with the switch. Forks and branches
	 * continue the same conversation and keep its UI.
	 */
	onBeforeSessionSwitchHooks(listener: () => SessionUiTeardown): () => void {
		this.#beforeSessionSwitchListeners.add(listener);
		return () => {
			this.#beforeSessionSwitchListeners.delete(listener);
		};
	}

	#beginSessionUiTeardown(): SessionUiTeardown {
		const staged: SessionUiTeardown[] = [];
		try {
			for (const listener of this.#beforeSessionSwitchListeners) staged.push(listener());
		} catch (error) {
			for (let i = staged.length - 1; i >= 0; i--) staged[i].rollback();
			throw error;
		}
		let settled = false;
		return {
			commit(): void {
				if (settled) return;
				settled = true;
				for (const teardown of staged) teardown.commit();
			},
			rollback(): void {
				if (settled) return;
				settled = true;
				for (let i = staged.length - 1; i >= 0; i--) staged[i].rollback();
			},
		};
	}

	/**
	 * Whether IRC messages still wait here for a turn: under a {@link holdIrcWakes}
	 * hold, behind a running idle compaction, or queued (e.g. behind a pooled yield
	 * contract or the idle delivery window). The lifecycle must not park this session
	 * yet, since parking would drop them.
	 */
	get ircWakesPending(): boolean {
		return this.#ircWakeHolds > 0 || this.#ircWakesAwaitingCompaction > 0 || this.#irc.hasPending();
	}

	/** Emits an IRC relay observation for UI rendering without persisting it. */
	emitIrcRelayObservation(record: CustomMessage): void {
		this.#irc.emitRelayObservation(record);
	}

	/**
	 * Shape a request that sends this conversation's prefix: every main-loop turn, and every side
	 * request replaying it (ephemeral turns, handoff, auto-learn capture). Conversation-level request
	 * policy lives only here, so all of them send the same reasoning parameters, cache key, and
	 * turn-local controls, which providers key prompt caches on.
	 *
	 * A request whose `parentSessionId` names another session is a side request: it replays the
	 * Persistent controls already sent, up to its first own message ({@link markSideRequestStart}),
	 * and leaves the main clock alone. Main turns advance them.
	 */
	prepareConversationRequest(
		model: Model,
		context: Context,
		options: SimpleStreamOptions,
	): { context: Context; options: SimpleStreamOptions } {
		const policy = this.conversationReasoningPolicy(model);
		const prepared: SimpleStreamOptions = {
			...this.observeProviderLatches(options),
			promptCacheKey: options.promptCacheKey ?? this.getPromptCacheKeyForModel(model),
			forceReasoningOff: policy.forceReasoningOff || options.forceReasoningOff,
			omitDemotedReasoning: policy.omitDemotedReasoning || options.omitDemotedReasoning,
		};
		const persistent = this.#persistentThinking;
		if (!persistent) return { context, options: prepared };
		const parent = prepared.parentSessionId;
		return {
			context:
				parent === undefined || parent === prepared.sessionId
					? persistent.transform(context, model, prepared, this.#runStartedAt)
					: persistent.replaySideTurn(context, context.messages.findIndex(isSideRequestStart), model, parent),
			options: prepared,
		};
	}

	/** Persistent-mode controls the main turns send; a clone of this conversation starts from them. */
	get persistentThinking(): PersistentThinking | undefined {
		return this.#persistentThinking;
	}

	/**
	 * Base options for a side request replaying this conversation under its own `sessionId`: the main
	 * loop's conversation options (reasoning, sampling, provider state), routed to the main
	 * conversation's prompt cache, plus the caller's request-specific `request` fields (its signal reaches
	 * the session's payload and response hooks). Pass the result through
	 * {@link prepareConversationRequest}; release the side session with {@link releaseSideSession}.
	 */
	sideRequestOptions(model: Model, sessionId: string, request?: SimpleStreamOptions): SimpleStreamOptions {
		if (this.#collabReplica) throw new CollabReplicaTurnError();
		const parentSessionId = this.sessionId;
		return this.prepareSimpleStreamOptions(
			{
				...this.agent.conversationStreamOptions(),
				apiKey: this.#modelRegistry.resolver(model, parentSessionId),
				// Side requests must not share OpenAI/Codex append-only conversation state with the
				// main turn (IRC and /btw can run while it is mid-tool-call): routing stays their own.
				sessionId,
				// Cache affinity and request controls (OpenAI effort updates) follow the main
				// conversation, so the side request keeps its cached prefix.
				parentSessionId,
				promptCacheKey: this.sidePromptCacheKey(model),
				preferWebsockets: resolveWebsocketPreference(this.settings, model),
				serviceTier: this.#models.effectiveServiceTier(model),
				...request,
			},
			model.provider,
		);
	}

	/**
	 * The main conversation's prompt cache key, named explicitly: the main loop's key falls back to its
	 * own session id on the wire, which a request under another session id does not carry.
	 */
	sidePromptCacheKey(model: Model): string | undefined {
		return this.getPromptCacheKeyForModel(model) ?? this.agent.sessionId;
	}

	/** Drop the provider state a side request kept under its own session id. */
	releaseSideSession(sessionId: string): void {
		for (const [providerKey, state] of this.#providerSessionState) {
			try {
				state.releaseSession?.(sessionId);
			} catch (error) {
				logger.warn("Failed to release side request provider state", { providerKey, error: String(error) });
			}
		}
	}

	/**
	 * Reasoning switches every request replaying this conversation on `model` sends. Requests built
	 * outside {@link prepareConversationRequest} (native compaction re-issuing the turn) read them here.
	 */
	conversationReasoningPolicy(model: Model): { forceReasoningOff: boolean; omitDemotedReasoning: boolean } {
		return {
			forceReasoningOff: this.#forcesReasoningOff(model),
			omitDemotedReasoning: this.omitsDemotedReasoning(model),
		};
	}

	/** Whether native reasoning is forced off on `model` because the `think` scratchpad replaces it. */
	#forcesReasoningOff(model: Model): boolean {
		return (
			cfgExternalThinking.get(this.settings) &&
			this.agent.state.tools.some(tool => tool.name === "think") &&
			supportsExternalThinking(model)
		);
	}

	/**
	 * Whether {@link runEphemeralTurn} would honor a `maxTokens` cap on the current model without
	 * otherwise changing the request. On budget-thinking models a cap forces thinking off; when the
	 * session thinks, that changes the thinking parameters, which providers key their prompt caches
	 * on. Callers whose cap is optional send one only when this holds.
	 */
	ephemeralMaxTokensPreservesRequest(): boolean {
		const model = this.model;
		if (!model || ephemeralMaxTokensRejection(model)) return false;
		const budgetThinking = model.thinking?.mode === "budget" || model.thinking?.mode === "anthropic-budget-effort";
		return !budgetThinking || shouldDisableReasoning(this.thinkingLevel) || this.#forcesReasoningOff(model);
	}

	/**
	 * Run a single ephemeral side-channel turn against this session's current
	 * model + system prompt + history. The main turn's tool catalog is sent
	 * to preserve the prompt cache unless `tools: false` is requested. The
	 * model is reminded not to call tools and any tool calls are discarded. The side request
	 * does not block on, or interfere with, any in-flight main turn. The
	 * session's history is NOT modified by this call (a snapcompact archive's
	 * no-reasoning view may be stored on its compaction entry).
	 *
	 * Used by `BtwController` (`/btw`) and `OmfgController` (`/omfg`) to share
	 * the snapshot + stream pipeline. The snapshot includes any in-flight
	 * streaming assistant text so the model sees the half-finished response
	 * rather than missing context.
	 */
	runEphemeralTurn(args: EphemeralTurnOptions): Promise<EphemeralTurnResult> {
		return this.#inLogContext(() => this.#runEphemeralTurn(args));
	}

	async #runEphemeralTurn(args: EphemeralTurnOptions): Promise<EphemeralTurnResult> {
		if (this.#collabReplica) throw new CollabReplicaTurnError();
		using _writer = this.#independentMoveWriter.enter();
		const model = this.model;
		if (!model) {
			throw new Error("No active model on session");
		}
		const modelDescription = `${model.provider}/${model.id} (${model.api})`;
		const sessionGeneration = this.#sessionGeneration;
		// Read before any await: a command's call does not wait, and its handler may return meanwhile.
		const userCommand = this.#userCommandRunning();
		const assertNotHeld = () => {
			if (!args.offPath && this.#sideCallHeld(args.origin, userCommand)) {
				throw new Error("Ephemeral turn waits for an explicit request after a refused run.");
			}
		};
		assertNotHeld();
		const assertEphemeralTurnReady = () => {
			args.signal?.throwIfAborted();
			// The side request must use the exact model snapshot captured above.
			// `modelsAreEqual` intentionally compares only provider/id, while a
			// replacement with that same identity can still change routing and wire
			// behavior (baseUrl, requestModelId, compatibility settings, etc.).
			if (this.model !== model) throw new Error("Active model changed during ephemeral turn; retry.");
			if (this.#sessionGeneration !== sessionGeneration) {
				throw new Error("Active session changed during ephemeral turn; retry.");
			}
			// A refusal can land while the side turn prepares.
			assertNotHeld();
		};
		for (const field of ["maxTokens", "maxContextBytes"] as const) {
			const cap = args[field];
			if (cap !== undefined && (!Number.isSafeInteger(cap) || cap <= 0)) {
				throw new Error(`${field} must be a positive safe integer.`);
			}
		}
		const cappedBudgetThinking =
			args.maxTokens !== undefined &&
			(model.thinking?.mode === "budget" || model.thinking?.mode === "anthropic-budget-effort");
		const maxTokensRejection = args.maxTokens !== undefined ? ephemeralMaxTokensRejection(model) : undefined;
		if (maxTokensRejection) {
			throw new Error(
				`Model ${modelDescription} ${maxTokensRejection}. Omit the cap or use a model that supports output limits.`,
			);
		}
		if (args.tools === false && requiresNativeTools(model)) {
			throw new Error(
				`Model ${modelDescription} does not support tools: false for ephemeral turns because its transport requires native tools.`,
			);
		}
		const memoryReady = await this.#memory.prepareMemoryRequest(args.signal);
		// Images, those of earlier side turns too, get a prompt's handling: normalized for the model. The
		// provider-context transform describes them for a text-only one.
		const promptImages = await this.#normalizeImagesForModel(args.promptImages);
		const history = args.history && (await this.#prepareSideHistory(args.history));
		assertEphemeralTurnReady();
		const cacheSessionId = this.sessionId;
		// Created with the snapshot so the entry sits on the leaf the turn read.
		const usageReporter =
			args.onUsage ?? (args.purpose ? journalCompletion(this.sessionManager, { purpose: args.purpose }) : undefined);
		if (args.readTools && args.tools === false)
			throw new Error("readTools needs the tool catalog; omit tools: false.");
		// Only names the factory can build: the reminder never offers a tool that would not run.
		// Only side turns that may read pay for the factory's name probe.
		const buildable = new Set(args.readTools ? this.#sideTools?.names() : undefined);
		const toolNames = (args.readTools?.names ?? []).filter(name => buildable.has(name));
		const toolRounds =
			this.#sideTools && toolNames.length > 0 ? (args.readTools?.maxRounds ?? Number.POSITIVE_INFINITY) : 0;
		const reminder =
			toolRounds > 0
				? prompt.render(sideChannelReadToolsReminder, {
						tools: toolNames.join(", "),
						rounds: Number.isFinite(toolRounds) ? toolRounds : undefined,
					})
				: sideChannelNoToolsReminder;
		const snapshot = this.#buildEphemeralSnapshot(
			args.promptText,
			history,
			promptImages,
			args.conversationKey,
			reminder,
		);
		const llmMessages = await this.convertMessagesToLlm(snapshot, args.signal, model);
		assertEphemeralTurnReady();
		const buildSide = () => this.agent.buildSideRequestContext(llmMessages, undefined, args.signal);
		const builtContext = await (this.#imageDescriptions?.sideRequest(buildSide) ?? buildSide());
		// `AssistantMessageEventStream` has no iterator-return cancellation hook, so
		// throwing out of the consumer loop below (a rejected `onTextDelta` delivery,
		// an `error` event) would leave the transport streaming: still burning
		// inference and queueing output nobody reads. Abort the request ourselves when
		// we stop consuming it, without touching the caller's signal.
		const streamAbort = new AbortController();
		const sideSessionId = args.conversationKey
			? `${cacheSessionId}:side:conversation:${args.conversationKey}`
			: `${cacheSessionId}:side:${Snowflake.next()}`;
		// Serialized BTW follow-ups reuse a topic-specific lineage; standalone side
		// requests retain their unique request lineage.
		const { context: sideContext, options } = this.prepareConversationRequest(
			model,
			builtContext,
			this.sideRequestOptions(model, sideSessionId, {
				minimizeEffort: args.minimizeEffort,
				// Budget-thinking transports can raise explicit caps to make room for their
				// default thinking budget. A side turn's cap is a hard resource boundary.
				disableReasoning: this.agent.state.disableReasoning || cappedBudgetThinking,
				maxTokens: args.maxTokens,
				signal: args.signal ? AbortSignal.any([args.signal, streamAbort.signal]) : streamAbort.signal,
				beforeDispatch: memoryReady,
			}),
		);
		const toolHistory = sideContext.messages.some(
			message =>
				message.role === "toolResult" ||
				(message.role === "assistant" &&
					Array.isArray(message.content) &&
					message.content.some(block => block.type === "toolCall")),
		);
		if (args.tools === false && requiresToolFreeHistoryForToolOptOut(model) && toolHistory) {
			throw new Error(
				`Model ${modelDescription} cannot support tools: false with historical tool calls. Omit tools: false or start from tool-free history.`,
			);
		}
		// Apply after context transforms, without mutating a potentially shared context.
		let context = obfuscateProviderContext(
			this.#obfuscator,
			args.tools === false ? { ...sideContext, tools: [] } : sideContext,
		);
		if (
			args.maxContextBytes !== undefined &&
			Buffer.byteLength(JSON.stringify(context), "utf8") > args.maxContextBytes
		) {
			throw new Error(`Ephemeral turn context exceeds the configured ${args.maxContextBytes}-byte limit.`);
		}

		if (args.tools === false) options.toolChoice = "none";

		let providerReplyText = "";
		let emittedReplyText = "";
		let assistantMessage: AssistantMessage | undefined;
		// Reported where the provider settles the request, before any later step can throw it away.
		const reportUsage = (message: AssistantMessage) => {
			try {
				usageReporter?.(message);
			} catch (error) {
				logger.debug("ephemeral-turn: usage reporter failed", {
					error,
				});
			}
		};
		assertEphemeralTurnReady();
		memoryReady();
		// A fresh slate per turn: its tool session, not main's, keeps what the calls record.
		const slate = toolRounds > 0 ? this.#sideTools?.create(new Set(toolNames)) : undefined;
		const sideTools = new Map(slate?.tools.map(tool => [tool.name, tool]));
		const roundMessages: Message[] = [];
		try {
			for (let round = 0; ; round++) {
				// Rounds read as one reply: what the model wrote before its calls, then after them.
				if (round > 0 && providerReplyText && !providerReplyText.endsWith("\n\n")) providerReplyText += "\n\n";
				let roundMessage: AssistantMessage | undefined;
				const source = await this.#sideStreamFn(model, context, options);
				const stream = obfuscateProviderStream(this.#obfuscator, source);
				for await (const event of stream) {
					if (event.type === "text_delta") {
						providerReplyText += event.delta;
						if (args.onTextDelta) {
							const readyText = this.#obfuscator?.hasSecrets()
								? stripPendingSecretPlaceholderSuffix(providerReplyText)
								: providerReplyText;
							if (readyText.length > emittedReplyText.length) {
								const delta = readyText.slice(emittedReplyText.length);
								emittedReplyText = readyText;
								await args.onTextDelta(delta);
							}
						}
						continue;
					}
					if (event.type === "done") {
						// A well-formed provider "done" event carries `content: AssistantContentBlock[]`,
						// but a proxy/wrapper (custom extension providers, gateway-wrapped OAuth streams,
						// see #4323) can hand back a message whose `content` was dropped or replaced with
						// `undefined`. Downstream `.content.filter` at the sanitize step below would then
						// crash the recap turn with `TypeError: undefined is not an object (evaluating
						// 'H.content.filter')`. Normalize to `[]` so the recap surfaces an empty reply
						// instead of turning a malformed side-channel response into a session-mute crash.
						const rawContent = Array.isArray(event.message.content) ? event.message.content : [];
						roundMessage = { ...event.message, content: rawContent };
						reportUsage(roundMessage);
						break;
					}
					if (event.type === "error") {
						reportUsage(event.error);
						throw new Error(event.error.errorMessage || "Ephemeral turn failed");
					}
				}
				assistantMessage = roundMessage;
				if (!roundMessage || !slate || round > toolRounds) break;
				const calls = roundMessage.content.filter(block => block.type === "toolCall");
				// The main loop's rules: a call Cursor already resolved in-stream never runs again, and a reply cut
				// off by the token limit may carry truncated arguments, so neither starts another round.
				const resolved = calls.some(block => (block as CursorExecResolvedCarrier)[kCursorExecResolved] === true);
				const runnableStop = roundMessage.stopReason === "toolUse" || roundMessage.stopReason === "stop";
				if (calls.length === 0 || resolved || !runnableStop) break;
				const batch = { batchId: `side:${Snowflake.next()}`, total: calls.length, toolCalls: calls };
				// Past the budget, one last round answers every call with a refusal so the model replies.
				const results = await Promise.all(
					calls.map((call, index) =>
						round < toolRounds
							? this.#runSideTool(call, sideTools, model, streamAbort, args.signal, {
									batchId: batch.batchId,
									index,
									total: batch.total,
									toolCalls: batch.toolCalls.map(({ id, name }) => ({ id, name })),
								})
							: sideToolResult(call, "The tool budget for this side turn is spent; answer from what you have."),
					),
				);
				roundMessages.push(roundMessage, ...results);
				assertEphemeralTurnReady();
				context = obfuscateProviderContext(this.#obfuscator, {
					...sideContext,
					messages: [...sideContext.messages, ...roundMessages],
				});
			}
		} catch (error) {
			streamAbort.abort();
			throw obfuscateProviderError(this.#obfuscator, error);
		} finally {
			slate?.release?.();
			if (!args.conversationKey) this.releaseSideSession(sideSessionId);
		}

		if (!assistantMessage) {
			throw new Error("Ephemeral turn ended without a final message");
		}
		const replyText = providerReplyText;
		if (args.onTextDelta && replyText.length > emittedReplyText.length) {
			await args.onTextDelta(replyText.slice(emittedReplyText.length));
		}
		const sanitizedMessage: AssistantMessage = {
			...assistantMessage,
			content: assistantMessage.content.filter(block => block.type !== "toolCall"),
		};
		return {
			replyText:
				args.dedupeReply === false ? replyText.trim() : dedupeEphemeralReply(replyText.trim(), args.replyMaxBytes),
			assistantMessage: sanitizedMessage,
			messages: [...roundMessages, sanitizedMessage],
		};
	}

	/**
	 * Runs one side-turn tool call from the turn's own slate; a tool outside it is refused. Errors come back as
	 * the call's result, like the main loop's. Images reach only a model that reads them.
	 */
	async #runSideTool(
		call: ToolCall,
		tools: ReadonlyMap<string, AgentTool>,
		model: Model,
		abort: AbortController,
		callerSignal: AbortSignal | undefined,
		toolCall: ToolCallContext,
	): Promise<ToolResultMessage> {
		const tool = tools.get(call.name);
		if (!tool) {
			return sideToolResult(
				call,
				`${call.name} does not run in a side turn; only ${[...tools.keys()].join(", ")} do.`,
			);
		}
		try {
			const context = this.#sideToolContext?.(toolCall);
			const result = await tool.execute(
				call.id,
				validateToolCall([tool], call),
				// The caller's cancel (Esc on a /btw answer) stops a running call too, not only the next round.
				callerSignal ? AbortSignal.any([callerSignal, abort.signal]) : abort.signal,
				undefined,
				context && { ...context, abort: () => abort.abort(), toolNames: [...tools.keys()] },
			);
			const readsImages = model.input.includes("image");
			return {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: readsImages ? result.content : result.content.filter(block => block.type !== "image"),
				isError: result.isError === true,
				timestamp: Date.now(),
			};
		} catch (error) {
			return sideToolResult(call, toError(error).message);
		}
	}

	#prepareSideHistory(history: readonly Message[]): Promise<AgentMessage[]> {
		return Promise.all(history.map(message => this.#normalizeAgentMessageImages(message)));
	}

	/**
	 * Build a message snapshot for an ephemeral side-channel turn. Includes the
	 * input of the run's written request, the in-flight streaming assistant reply,
	 * detached side history, and the current prompt after the no-tools reminder.
	 * A keyed conversation can cache its replayable side history.
	 */
	#buildEphemeralSnapshot(
		promptText: string,
		history?: readonly AgentMessage[],
		images?: ImageContent[],
		conversationKey?: string,
		reminderText = sideChannelNoToolsReminder,
	): AgentMessage[] {
		const messages = [...this.messages, ...this.#writtenRequestInput()];
		const streaming = this.agent.state.streamMessage;
		if (streaming && streaming.role === "assistant" && Array.isArray(streaming.content)) {
			const preservedBlocks: AssistantMessage["content"] = [];
			// Preserve thinking blocks: DeepSeek-class encoders replay them as
			// `reasoning_content` and reject the request (HTTP 400) when the field
			// goes missing on a turn that previously emitted thinking. A block still
			// streaming has no signature yet, so a reader whose classifier refuses
			// quoted reasoning (Claude's `reasoning_extraction`) would get it as plain
			// assistant text: leave those out.
			const model = this.model;
			const keepUnsigned = model !== undefined && readerIncludesThinking(model);
			for (const c of streaming.content) {
				if (c.type === "thinking" && (keepUnsigned || c.thinkingSignature?.trim())) preservedBlocks.push(c);
			}
			const streamingText = streaming.content
				.filter((c): c is TextContent => c.type === "text")
				.map(c => c.text)
				.join("");
			if (streamingText) {
				preservedBlocks.push({ type: "text", text: streamingText });
			}
			if (preservedBlocks.length > 0) {
				const normalized: AssistantMessage = {
					...streaming,
					content: preservedBlocks,
				};
				markPerCallContextMessage(normalized);
				const lastMessage = messages.at(-1);
				if (lastMessage?.role === "assistant") {
					messages[messages.length - 1] = normalized;
				} else {
					messages.push(normalized);
				}
			}
		}
		const reminder: AgentMessage = {
			role: "developer",
			content: [{ type: "text", text: reminderText }],
			attribution: "agent",
			timestamp: Date.now(),
		};
		markPerCallContextMessage(reminder);
		// Explicit boundary: keyed side history after it is not all marked per-call.
		markSideRequestStart(reminder);
		messages.push(reminder);
		if (history?.length) {
			// Detach before the conversion pipeline can await or mutate caller-owned messages.
			const detachedHistory = structuredClone(history);
			if (!conversationKey) for (const message of detachedHistory) markPerCallContextMessage(message);
			messages.push(...detachedHistory);
		}
		const sidePrompt: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: promptText }, ...(images ?? [])],
			attribution: "agent",
			timestamp: Date.now(),
		};
		if (!conversationKey) markPerCallContextMessage(sidePrompt);
		messages.push(sidePrompt);
		return messages;
	}

	/**
	 * The input of the live loop's written request that the transcript lacks while its events wait for the provider's
	 * acceptance: the tail of that request's context, never saved. A live branch or tree navigation since the write
	 * leaves none, since the selected history lacks what that input follows; a record such a move took off the history
	 * was saved, so the tail stops there.
	 */
	#writtenRequestInput(): AgentMessage[] {
		const request = this.#modelRequest;
		if (request?.written !== this.#historyMoves) return [];
		const shown = new Set(this.messages);
		let start = request.context.length;
		while (start > 0) {
			const message = request.context[start - 1];
			// The previous reply, a copy in the context, and its results end the request's own input.
			if (message.role === "assistant" || message.role === "toolResult") break;
			if (shown.has(message) || sessionEntryIdOf(message) !== undefined) break;
			start--;
		}
		return request.context.slice(start);
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Reload the current session from disk.
	 *
	 * Intended for extension commands and headless modes to re-read the current session
	 * file and re-emit session_switch hooks.
	 */
	async reload(): Promise<void> {
		const sessionFile = this.sessionFile;
		if (!sessionFile) return;
		const switched = await this.switchSession(sessionFile);
		if (!switched) throw new Error("Session reload cancelled");
	}
	/**
	 * Switch to a different session file.
	 * Aborts current operation, loads messages, restores model/thinking.
	 * Listeners are preserved and will continue receiving events.
	 *
	 * When none of the target session's saved models can be restored, the switch
	 * throws `Could not restore model <provider/id>` and the current session stays
	 * active; as with a rejected cwd change, `session_before_switch` has already
	 * run and any in-flight turn has already been aborted (the target's models are
	 * only known once its file is loaded). A session created with `allowSessionModelFallback` (and
	 * `retry.modelFallback` on) instead keeps its current model and reports a
	 * warning. Reloading the current session keeps the current model.
	 *
	 * A target whose recorded directory is missing or cannot be entered resumes in the
	 * current cwd (the session manager keeps it there, runtime-only until relocated);
	 * callers can detect this by comparing `getRecordedCwd()` with `getCwd()`.
	 * @returns true if switch completed, false if cancelled by hook or cwd change
	 */
	async switchSession(
		sessionPath: string,
		options?: {
			onCwdChange?: (newCwd: string, previousCwd: string) => Promise<boolean>;
			/** Collab snapshot adoption keeps the guest's process cwd and marks the replica runtime-only. */
			preserveLocalCwd?: boolean;
			/**
			 * Use this model instead of the target's saved one, like an explicit
			 * `--model` at startup, and record it in the session when it differs.
			 */
			model?: Model;
			/** Keep the current model without restoring the target's (collab replicas mirror the host's model). */
			keepModel?: boolean;
			/**
			 * Receives the model fallback warning after the switch commits, instead of a
			 * `notice` event; for hosts that re-render the transcript after switching.
			 */
			onModelFallback?: (warning: string) => void;
		},
	): Promise<boolean> {
		const queued = this.#enterSessionTransition(() => this.switchSession(sessionPath, options));
		if (queued) return queued;
		const explicitModel = options?.model;
		if (explicitModel && !this.#modelRegistry.hasConfiguredAuth(explicitModel)) {
			throw new Error(`No API key for ${explicitModel.provider}/${explicitModel.id}`);
		}
		using _transition = this.#beginSessionTransition();
		const previousSessionFile = this.sessionManager.getSessionFile();
		const switchingToDifferentSession = previousSessionFile
			? path.resolve(previousSessionFile) !== path.resolve(sessionPath)
			: true;
		// Emit session_before_switch event (can be cancelled)
		if (this.#extensionRunner?.hasHandlers("session_before_switch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_switch",
				reason: "resume",
				targetSessionFile: sessionPath,
			})) as SessionBeforeSwitchResult | undefined;

			if (result?.cancel) {
				return false;
			}
		}

		await this.#abortDisconnected({ goalReason: "internal" });
		await this.#sessionBeforeSwitchReconciler?.();

		await this.#bash.flushPending();
		this.#flushExcludedRows();
		// Flush pending writes before switching so restore snapshots reflect committed state.
		await this.sessionManager.flush();
		const previousSessionState = this.sessionManager.captureState();
		const previousObfuscator = this.#obfuscator;
		const bashTransition = this.#bash.beginSessionTransition();
		// Only same-session reloads compare against the prior context to detect
		// rollback edits (`#didSessionMessagesChange` below). Building it for a
		// different-session switch is a pure waste — and on huge pre-fix sessions
		// it materializes every persisted snapcompact frame plus the
		// `openaiRemoteCompaction.replacementHistory` payload into messages,
		// blowing the heap before the new session even loads (issue #3846). The
		// error-recovery path rebuilds the context on demand from the restored
		// state instead.
		const previousSessionContext = switchingToDifferentSession ? undefined : this.buildDisplaySessionContext();
		// switchSession replaces these arrays wholesale during load/rollback, so retaining
		// the existing message objects is sufficient and avoids structured-clone failures for
		// extension/custom metadata that is valid to persist but not cloneable.
		const previousAgentMessages = [...this.agent.state.messages];
		const previousSteeringMessages = [...this.agent.peekSteeringQueue()];
		const previousFollowUpMessages = [...this.agent.peekFollowUpQueue()];
		const previousPendingNextTurnMessages = [...this.#pendingNextTurnMessages];
		const previousNextTurnResets = this.#nextTurnResets;
		const previousScheduledHiddenNextTurnGeneration = this.#scheduledHiddenNextTurnGeneration;
		const previousQueuedMessageDrainHold = this.#queuedMessageDrainHold;
		const previousUsagePreflightReadyForNextModelCall = this.#usagePreflightReadyForNextModelCall;
		const previousUsagePreflightReadyModel = this.#usagePreflightReadyModel;
		const previousModel = this.model;
		const previousThinkingLevel = this.thinkingLevel;
		const previousAutoThinking = this.isAutoThinking;
		const previousAutoResolvedLevel = this.autoResolvedThinkingLevel();
		const previousServiceTierByFamily = this.serviceTierByFamily;
		const previousModelPreset = this.settings.sessionModelPreset;
		const previousTools = [...this.agent.state.tools];
		const previousBaseSystemPrompt = this.#tools.baseSystemPrompt;
		const previousSystemPromptSources = this.#tools.systemPromptSources;
		const previousMemoryPublication = this.#tools.memoryPublication;
		const previousMemoryDigest = this.#tools.memoryDigest;
		const previousSystemPrompt = this.agent.state.systemPrompt;
		const previousMemoryTracking = this.#memory.conversationTracking();
		// The memory block the advisors read: what this transcript's prompt published (a commit that makes a build the base
		// prompt sets it, never a staged startup candidate).
		const previousAdvisorMemoryPrompt = this.#advisors.memoryPrompt;
		const previousHeads = this.#tools.captureHeads();
		const previousUnpersistedHead = this.#unpersistedHead;
		const previousFreshProviderSessionId = this.#freshProviderSessionId;
		const previousInheritedProviderPromptCacheKey = this.#inheritedProviderPromptCacheKey;
		const previousPromptCacheKey = this.agent.promptCacheKey;
		const previousTaskSiblingCandidate = this.sessionManager.getTaskSiblingCandidate();

		// Snapshot the full checkpoint runtime state: the success path calls
		// #rehydrateCheckpointRewindState(), which clears and rebuilds all four
		// fields from the target branch. On rollback every one must be restored,
		// or a failed switch leaks the target session's checkpoint state.
		const previousCheckpointState = this.#checkpointState;
		const previousPendingRewindReport = this.#pendingRewindReport;
		const previousLastCompletedRewind = this.#lastCompletedRewind;
		const previousRewoundToolResultIds = new Set(this.#rewoundToolResultIds);

		this.agent.clearAllQueues();
		this.#holdQueuedMessages([...previousSteeringMessages, ...previousFollowUpMessages]);
		// Same rationale as newSession: an aborted turn can skip its final aside poll,
		// stranding IRC/extension asides meant for the outgoing transcript. Snapshot so a
		// rolled-back switch (catch block below) restores them for the still-live session.
		// #sessionGeneration bumps in the same breath (and rolls back with it) so an
		// aside-queueing call still awaiting normalization when the switch started drops its
		// record on success but stays valid if the switch is rolled back to this same session.
		const previousIrcPending = this.#irc.clearPending();
		const previousSessionGeneration = this.#sessionGeneration++;
		const generationSettled = Promise.withResolvers<void>();
		const previousSessionGenerationSettled = this.#sessionGenerationSettled;
		this.#sessionGenerationSettled = generationSettled.promise;
		this.#dropPendingNextTurnMessages();
		this.#pendingExcludedRows = [];
		this.#scheduledHiddenNextTurnGeneration = undefined;
		this.#allowQueuedMessageDrainRetry();
		const queueHoldEpoch = this.#queuedMessageHoldEpoch;
		const queueReleaseEpoch = this.agent.queuedMessageReleaseEpoch;
		this.#usagePreflightReadyForNextModelCall = false;
		this.#usagePreflightReadyModel = undefined;

		let cwdChangeTarget: string | undefined;
		let previousSessionClaim: SessionClaimHandle | undefined;
		let claimTaken = false;
		let uiTeardown: SessionUiTeardown | undefined;
		try {
			if (switchingToDifferentSession) {
				// Stop and settle in-flight advisors while the old-session feeds can
				// still observe message_end, then mute before swapping files.
				await this.#advisors.drainAndDetachRecorders();
			}
			// The file may be reloaded at the same path with a different latest contract (or the
			// switch rolled back via restoreState); re-read it on the next model call either way.
			this.#sessionInit = undefined;
			// Hold the outgoing session's ownership lease until the switch commits so a
			// failure or refusal never leaves a window where another process can claim it.
			previousSessionClaim = this.sessionManager.takeSessionClaim();
			claimTaken = true;
			await this.sessionManager.setSessionFile(sessionPath);
			this.#bash.markSessionTransition(bashTransition);
			const newCwd = this.sessionManager.getCwd();
			const recordedCwd = this.sessionManager.getRecordedCwd() ?? previousSessionState.cwd;
			if (options?.preserveLocalCwd) {
				this.sessionManager.setCwdWithoutRelocation(previousSessionState.cwd);
			} else {
				// Compared through the filesystem: a symlink spelling of the same directory is no move (#23311).
				const previousCwd = normalizePathForComparison(previousSessionState.cwd);
				if (!options?.onCwdChange && normalizePathForComparison(recordedCwd) !== previousCwd) {
					throw SESSION_CWD_CHANGE_REJECTED;
				}
				if (options?.onCwdChange) {
					if (normalizePathForComparison(newCwd) !== previousCwd) {
						cwdChangeTarget = newCwd;
						if (!(await options.onCwdChange(newCwd, previousSessionState.cwd))) {
							throw SESSION_CWD_CHANGE_REJECTED;
						}
					}
				}
			}
			if (switchingToDifferentSession) {
				this.#freshProviderSessionId = undefined;
				this.#adoptInheritedProviderPromptCacheKey();
				// The outgoing session's parent-derived family candidate is scoped
				// to it; the resumed session's own header decides affinity from here.
				this.sessionManager.clearTaskSiblingCandidate();
			}
			this.#syncAgentSessionId(undefined, false);
			this.#memory.rekeyForCurrentSessionId();

			// The target's own model preset decides its roles; one recorded before presets keeps the live one.
			if (this.#agentKind === "main") {
				const recorded = this.sessionManager.getModelPreset();
				this.settings.setSessionModelPreset(recorded === undefined ? previousModelPreset : (recorded ?? undefined));
			}
			let sessionContext = this.buildDisplaySessionContext();
			// Resolve the target's model before announcing the switch, so an
			// unrestorable one rolls back before any hook sees the target session.
			const targetModelStrings = getRestorableSessionModels(
				sessionContext.models,
				this.sessionManager.getLastModelChangeRole(),
			);
			let targetModel = explicitModel;
			let modelFallbackWarning: string | undefined;
			if (!targetModel && !options?.keepModel && targetModelStrings.length > 0) {
				targetModel = await this.#resolveSessionModel(targetModelStrings);
				if (!targetModel && switchingToDifferentSession) {
					// Like startup resume: never hand the transcript to a model the
					// session did not choose unless a UI can say so.
					if (!this.#allowSessionModelFallback || !cfgRetryModelFallback.get(this.settings)) {
						throw new Error(`Could not restore model ${targetModelStrings[0]}`);
					}
					const currentModel = this.model;
					modelFallbackWarning = currentModel
						? `Could not restore model ${targetModelStrings[0]}. Using ${currentModel.provider}/${currentModel.id}`
						: `Could not restore model ${targetModelStrings[0]}`;
				}
			}
			// The first build was read by the departing model; rebuild it for the
			// model this session is about to adopt when that one sizes the archive
			// differently or stands on another compaction boundary.
			const contextModel =
				targetModel &&
				(frameDataBytesBudget(targetModel) !== frameDataBytesBudget(this.model) ||
					this.#providerBoundary.readsOtherCompaction(targetModel, this.model))
					? targetModel
					: undefined;
			if (contextModel) sessionContext = this.buildDisplaySessionContext(contextModel);
			const didReloadConversationChange =
				previousSessionContext !== undefined &&
				didSessionMessagesChange(previousSessionContext.messages, sessionContext.messages);
			this.#rehydrateCheckpointRewindState();

			// As on /new: the outgoing session's background jobs share this agent id, so their
			// results would otherwise land in the resumed transcript. Cancelled after the cwd and
			// model checks, so a rejected switch keeps them, and before hooks hear of the switch,
			// so jobs they start belong to the resumed session. Deliveries are held until now.
			if (switchingToDifferentSession) this.#cancelOwnAsyncJobs();
			this.#maintenance.cancelSpeculation();
			this.#maintenance.resetColdCompactionState();

			this.#reseedCostGate();
			await this.#secrets.load(
				this.sessionManager.getBranch(),
				switchingToDifferentSession ? undefined : previousObfuscator?.getNamedSecrets(),
			);
			uiTeardown = this.#beginSessionUiTeardown();
			// Emit session_switch event to hooks
			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_switch",
					reason: "resume",
					previousSessionFile,
				});
			}

			// Rebuilt after the hook, the last await before it is applied: a record saved while the switch awaited is in
			// the target's file. Persisted once the switch can no longer roll back, below.
			sessionContext = this.buildDisplaySessionContext(contextModel);
			this.agent.replaceMessages(sessionContext.messages);
			this.#reseedTokenRate();
			this.#advisors.resetSessionState({ preserveCost: true });
			this.#todo.syncFromBranch();
			this.#scheduledPrompts.reload();
			this.#syncBranchRegistries();
			if (switchingToDifferentSession) {
				this.#closeAllProviderSessions("session switch");
			} else if (didReloadConversationChange) {
				this.#closeAllProviderSessions("session reload");
			}

			if (targetModel) {
				const currentModel = this.model;
				const shouldResetProviderState =
					switchingToDifferentSession ||
					(currentModel !== undefined &&
						(!routedModelsAreEqual(currentModel, targetModel) || currentModel.api !== targetModel.api));
				if (shouldResetProviderState) {
					await this.#setModelWithProviderSessionReset(targetModel, {
						restoringSession: switchingToDifferentSession,
						commit: true,
					});
				} else {
					this.agent.setModel(targetModel);
				}
				// Saved selectors may carry a thinking suffix; compare resolved models.
				const savedModel =
					targetModelStrings.length > 0
						? resolveSessionModelSelector(this.#modelRegistry, targetModelStrings[0])?.model
						: undefined;
				if (explicitModel && !routedModelsAreEqual(savedModel, targetModel)) {
					this.sessionManager.appendModelChange(formatModelStringWithRouting(targetModel));
				}
			}

			const model = this.model;
			if (model) {
				const interruptedTurnAbort = createInterruptedTurnAbortMessage(this.sessionManager.getBranch(), {
					api: model.api,
					provider: model.provider,
					model: model.id,
				});
				if (interruptedTurnAbort) {
					this.sessionManager.appendMessage(interruptedTurnAbort);
					sessionContext = this.buildDisplaySessionContext();
					this.agent.replaceMessages(sessionContext.messages);
				}
			}

			const hasThinkingEntry = sessionContext.hasSavedThinkingEntry;
			const hasServiceTierEntry = this.sessionManager
				.getBranch()
				.some(entry => entry.type === "service_tier_change");
			const defaultThinkingLevel = parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(this.settings));
			const configuredServiceTierByFamily = cfgTiers.get(this.settings);
			// Restore the thinking selector. Each change persists the configured
			// selector (`auto` or a concrete level), so prefer it: an `auto` session
			// resumes in auto mode (reclassifying the next turn) instead of freezing at
			// the last resolved level. Entries written before the `configured` field
			// existed fall back to the concrete level (legacy pin-on-resume behavior).
			// With no saved thinking entry (retry-fallback hops don't count), fall back
			// to the global default so fresh sessions still classify their first turn.
			const restoredConfigured = sessionContext.configuredThinkingLevel;
			const restoredThinkingLevel: ConfiguredThinkingLevel | undefined =
				hasThinkingEntry || (defaultThinkingLevel === AUTO_THINKING && sessionContext.thinkingLevel !== "off")
					? restoredConfigured === AUTO_THINKING
						? AUTO_THINKING
						: (sessionContext.thinkingLevel as ThinkingLevel | undefined)
					: defaultThinkingLevel;
			this.#models.restoreThinkingLevel(restoredThinkingLevel);
			this.#models.restoreServiceTiers(
				hasServiceTierEntry ? (sessionContext.serviceTier ?? {}) : configuredServiceTierByFamily,
			);
			this.#restoreSamplingOverrides();

			if (switchingToDifferentSession) {
				await this.#memory.resetContextForNewTranscript();
			}
			// The switch has committed: a rolled-back one must not write the target's journal.
			this.#persistRebuiltEvalStateContext(this.agent.state.messages);
			if (switchingToDifferentSession || didReloadConversationChange) {
				this.#clearSessionScopedToolState({ sameSession: !switchingToDifferentSession });
				this.#prunedTerminalFailure = undefined;
			}
			this.#reconnectToAgent();
			try {
				await this.#sessionSwitchReconciler?.();
			} catch (error) {
				logger.warn("Failed to reconcile session mode after switch", {
					targetSessionFile: sessionPath,
					error,
				});
			}
			// Refresh the workspace-roots block to match the resumed session's directory set.
			// Wrapped so a rebuild failure (e.g. a gate that intentionally fails in tests)
			// doesn't roll back an otherwise-successful session switch.
			this.#restartHeads();
			try {
				await this.proposeHeadRefresh();
			} catch (refreshErr) {
				logger.warn("Failed to refresh system prompt after session switch", {
					targetSessionFile: sessionPath,
					error: refreshErr,
				});
			}
			// Hand the ledger over to the session that just took over, and only once the
			// switch has committed: an earlier swap would be lost work if any step above
			// rolled it back. The target's own advisor transcripts are the record of what
			// it already spent, so a session with history resumes with its total instead
			// of restarting at zero.
			if (switchingToDifferentSession) {
				const providersBySlug = new Map<string, Set<string>>();
				const costs = await loadAdvisorTranscriptCosts(this.sessionFile, { providersBySlug });
				this.#advisors.restoreCost(costs, providersBySlug);
			}
			// Keep the old reservations during rollback; the target is committed now,
			// so the snapshotted old queues can no longer be restored.
			this.#releaseTtsrReservations(previousSteeringMessages);
			this.#releaseTtsrReservations(previousFollowUpMessages);
			this.#releaseHeldQueuedMessages([...previousSteeringMessages, ...previousFollowUpMessages]);
			this.#exchangeHeldRecords(previousSessionState);
			if (previousSessionState.sessionId !== this.sessionManager.getSessionId()) {
				this.#notifySessionChangeCallbacks();
			}
			generationSettled.resolve();
			this.#sessionGenerationSettled = previousSessionGenerationSettled;
			if (modelFallbackWarning) {
				if (options?.onModelFallback) options.onModelFallback(modelFallbackWarning);
				else this.emitNotice("warning", modelFallbackWarning);
			}
			if (switchingToDifferentSession) {
				this.#recordActivation();
				this.#releasePersistedBrowserTabs();
			}
			this.#recordModelPreset();
			// Last, after every step that can throw (`onModelFallback` included): a throw before this
			// point rolls back in the catch below, which restores the outgoing claim.
			if (claimTaken) this.sessionManager.commitSessionClaim(previousSessionClaim);
			uiTeardown?.commit();
			await this.#finishBashTransition(bashTransition, true);
			return true;
		} catch (error) {
			// Before restoreState, so a throw there cannot leave the outgoing lease detached. The claim goes back
			// only while the file the rollback returns to still holds the outgoing session.
			if (claimTaken) {
				this.sessionManager.restoreSessionClaim(previousSessionClaim, previousSessionState.sessionFile);
			}
			this.sessionManager.restoreState(previousSessionState);
			uiTeardown?.rollback();
			this.#secrets.restore(previousObfuscator);
			this.#restoreSamplingOverrides();
			this.#freshProviderSessionId = previousFreshProviderSessionId;
			this.#syncAgentSessionId(previousSessionState.sessionId, false);
			this.#memory.rekeyForCurrentSessionId();
			this.agent.setTools(previousTools);
			this.#tools.restoreHeads(previousHeads);
			this.#unpersistedHead = previousUnpersistedHead;
			this.#tools.restoreBaseSystemPrompt(
				previousBaseSystemPrompt,
				previousSystemPromptSources,
				previousMemoryPublication,
				previousMemoryDigest,
			);
			const memoryKept = this.#memory.restoreConversationTracking(previousMemoryTracking);
			if (memoryKept) {
				this.#advisors.setMemoryPrompt(previousAdvisorMemoryPrompt);
			} else {
				// A clear won: its empty snapshot was appended on B. Withdraw again, appending it on A once
				// restoreState selected A.
				withdrawPublishedMemory(this);
			}
			this.agent.setSystemPrompt(previousSystemPrompt);
			this.agent.replaceMessages(previousAgentMessages);
			this.agent.replaceQueues(
				this.#releaseHeldQueuedMessages(previousSteeringMessages),
				this.#releaseHeldQueuedMessages(previousFollowUpMessages),
			);
			this.#irc.restorePending(previousIrcPending);
			this.#sessionGeneration = previousSessionGeneration;
			generationSettled.resolve();
			this.#sessionGenerationSettled = previousSessionGenerationSettled;
			this.#pendingNextTurnMessages = previousPendingNextTurnMessages;
			this.#nextTurnResets = previousNextTurnResets;
			this.#scheduledHiddenNextTurnGeneration = previousScheduledHiddenNextTurnGeneration;
			if (
				previousQueuedMessageDrainHold &&
				this.#queuedMessageHoldEpoch === queueHoldEpoch &&
				this.agent.queuedMessageReleaseEpoch === queueReleaseEpoch
			) {
				previousQueuedMessageDrainHold.holdEpoch = ++this.#queuedMessageHoldEpoch;
				this.#queuedMessageDrainHold = previousQueuedMessageDrainHold;
			}
			this.#usagePreflightReadyForNextModelCall = previousUsagePreflightReadyForNextModelCall;
			this.#usagePreflightReadyModel = previousUsagePreflightReadyModel;
			this.#inheritedProviderPromptCacheKey = previousInheritedProviderPromptCacheKey;
			// The tracker and the live key move together: restoring only the tracker left the
			// target's adopted key on the outgoing session, where no later clear matched it.
			this.agent.promptCacheKey = previousPromptCacheKey;
			if (previousTaskSiblingCandidate !== undefined) {
				this.sessionManager.setTaskSiblingCandidate(previousTaskSiblingCandidate);
			}
			this.#checkpointState = previousCheckpointState;
			this.#pendingRewindReport = previousPendingRewindReport;
			this.#lastCompletedRewind = previousLastCompletedRewind;
			this.#rewoundToolResultIds = previousRewoundToolResultIds;
			// The try block may have already reached #setModelWithProviderSessionReset
			// for the target session's model, which emits `model_changed` for it.
			// Restoring here bypasses that method (it also resets provider-session
			// state we're already unwinding above), so if the rollback actually
			// changes the model back, emit the corrective event ourselves —
			// otherwise ACP/RPC/TUI keep advertising the never-committed target.
			// Deferred until after restoreThinkingSnapshot below: #emit's listeners
			// (ACP's #handleLifetimeEvent -> #pushConfigOptionUpdate) read
			// session state synchronously before their first await, so emitting
			// here — before the target session's thinking level is unwound —
			// would push a { previousModel, target-session-thinking } config that
			// was never a real session state.
			let modelRolledBack = false;
			if (previousModel) {
				const rolledBackModel = this.model;
				this.agent.setModel(previousModel);
				modelRolledBack = !routedModelsAreEqual(rolledBackModel, previousModel);
			}
			this.#models.restoreThinkingSnapshot(previousThinkingLevel, previousAutoThinking, previousAutoResolvedLevel);
			this.#models.restoreServiceTiers(previousServiceTierByFamily);
			if (this.settings.sessionModelPreset !== previousModelPreset) {
				this.settings.setSessionModelPreset(previousModelPreset);
			}
			if (modelRolledBack) {
				this.#emit({ type: "model_changed" });
			}
			this.#todo.syncFromBranch();
			this.#scheduledPrompts.reload();
			this.#syncBranchRegistries();
			this.#advisors.resetAllRuntimes();
			this.#advisors.reattachRecorderFeeds();
			this.#reconnectToAgent();
			try {
				await this.#sessionSwitchReconciler?.();
			} catch (reconcileError) {
				logger.warn("Failed to reconcile session mode after switch rollback", {
					targetSessionFile: sessionPath,
					error: reconcileError,
				});
			}
			if (cwdChangeTarget && error !== SESSION_CWD_CHANGE_REJECTED && options?.onCwdChange) {
				let rollbackFailure: string | undefined;
				try {
					if (!(await options.onCwdChange(previousSessionState.cwd, cwdChangeTarget))) {
						rollbackFailure = "cwd rollback was rejected";
					}
				} catch (rollbackError) {
					rollbackFailure = `cwd rollback failed: ${callbackFailureText(rollbackError)}`;
				}
				if (rollbackFailure) {
					this.beginDispose();
					// The session fails closed and the process lives on: give up every claim on the outgoing session
					// (the one the rollback restored above, wherever a switch started since holds it), so another
					// process can claim the session now, not only once this one is torn down.
					this.sessionManager.giveUpSessionClaim(previousSessionState.sessionId);
					this.#bash.finishSessionTransition(bashTransition, false);
					logger.warn("Failed to restore cwd after session switch", { cwd: previousSessionState.cwd });
					const original = callbackFailureText(error);
					throw new Error(`${original} (${rollbackFailure}; the process may remain in ${cwdChangeTarget})`);
				}
			}
			this.#bash.finishSessionTransition(bashTransition, false);
			if (error === SESSION_CWD_CHANGE_REJECTED) return false;
			throw error;
		}
	}

	/**
	 * First restorable saved session model, resolved like startup resume: when
	 * none is in the catalog, refresh the discovery-backed providers among them
	 * once and retry.
	 */
	async #resolveSessionModel(selectors: readonly string[]): Promise<Model | undefined> {
		const resolve = (): Model | undefined => {
			for (const selector of selectors) {
				const restored = resolveSessionModelSelector(this.#modelRegistry, selector);
				if (restored) return restored.model;
			}
			return undefined;
		};
		const restored = resolve();
		if (restored) return restored;
		const providers = sessionModelDiscoveryProviders(
			this.#modelRegistry,
			selectors,
			disabledProviderIds(this.settings),
		);
		if (providers.size === 0) return undefined;
		await this.#modelRegistry.refreshDiscoverableProviders(providers, "online-if-uncached");
		return resolve();
	}

	/**
	 * Move the live session onto a new session file holding the conversation before a user
	 * request (a prompt, or a user-invoked skill/collab prompt); the current file stays on disk
	 * unchanged. Emits before_branch/branch session events to hooks. The new file carries the
	 * artifact spills too, since kept tool results may cite `local://N.log`.
	 *
	 * @param entryId ID of the user request to branch before
	 * @returns Object with:
	 *   - selectedText: The request's editable text (for editor pre-fill)
	 *   - selectedImages: Image attachments of the request (for editor draft restore)
	 *   - cancelled: True if a hook cancelled the branch
	 * @throws Error when `entryId` is not a user request
	 */
	async branch(entryId: string): Promise<{
		selectedText: string;
		selectedImages: ImageContent[];
		cancelled: boolean;
	}> {
		const queued = this.#enterSessionTransition(() => this.branch(entryId));
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		const selectedEntry = this.sessionManager.getEntry(entryId);
		if (!selectedEntry || !isTranscriptEntry(selectedEntry) || !isUserRequestEntry(selectedEntry)) {
			throw new Error("Invalid entry ID for branching");
		}

		const draft = userTurnForRewind(this.sessionManager, selectedEntry);
		const sourceId = this.sessionManager.getSessionId();
		const sourceDir = this.sessionManager.getArtifactsDir();
		const completed = await this.#branchIntoNewSession("branch", entryId, draft.parentId, {
			copyArtifacts: true,
			trigger: "rewind",
		});
		if (completed && draft.images.length) {
			await carryDraftImageFiles(
				draft.images,
				{ getSessionId: () => sourceId, getArtifactsDir: () => sourceDir },
				this.sessionManager,
			);
		}
		return { selectedText: draft.text, selectedImages: draft.images, cancelled: !completed };
	}

	/**
	 * Shared {@link branch}/{@link fork}(entryId) transition: moves the live session onto a
	 * new session file holding the root-to-`leafId` path (an empty one when `leafId` is
	 * null), emitting `session_before_branch`/`session_branch` with `reason` for `entryId`.
	 * `trigger` is recorded on the new session; `copyArtifacts` goes to
	 * {@link SessionManager.createBranchedSession}; `requireIdleFor`
	 * refuses with {@link SessionBusyError} naming that action unless the session is idle.
	 * @returns false when a `session_before_branch` hook cancelled
	 */
	async #branchIntoNewSession(
		reason: "branch" | "fork",
		entryId: string,
		leafId: string | null,
		options: { trigger: SessionForkTrigger; copyArtifacts?: boolean; requireIdleFor?: string },
	): Promise<boolean> {
		const previousSessionFile = this.sessionFile;
		const requireIdleFor = options.requireIdleFor;
		if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);
		let skipConversationRestore = false;

		// Emit session_before_branch event (can be cancelled)
		if (this.#extensionRunner?.hasHandlers("session_before_branch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_branch",
				reason,
				entryId,
			})) as SessionBeforeBranchResult | undefined;

			if (result?.cancel) {
				return false;
			}
			skipConversationRestore = result?.skipConversationRestore ?? false;
			// A turn or user command may have started while the hook awaited.
			if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);
		}

		await this.#bash.flushPending();
		this.#flushExcludedRows();
		// Flush pending writes before branching
		await this.sessionManager.flush();
		// Last refusal point. Nothing below is rolled back when the transition stops, so an
		// idle-only snapshot refuses here, after the flush awaits but before any state of the
		// old session (pending messages, async jobs, auto-learn capture) is discarded.
		if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);

		// Clear pending messages (bound to old session state)
		this.#dropPendingNextTurnMessages();
		this.#pendingExcludedRows = [];
		this.#scheduledHiddenNextTurnGeneration = undefined;
		this.#allowQueuedMessageDrainRetry();
		this.#usagePreflightReadyForNextModelCall = false;

		const bashTransition = this.#bash.beginSessionTransition();
		this.#cancelOwnAsyncJobs();
		this.#maintenance.cancelSpeculation();
		this.#abortAutolearnCapture();
		await this.#drainAutolearnCapture();

		let sessionTransitioned = false;
		let advisorRecordersDetached = false;
		try {
			advisorRecordersDetached = true;
			await this.#advisors.drainAndDetachRecorders();
			try {
				// A prompt admitted during the drain awaits above belongs to the history
				// being replaced; the generation bump drops its pending setup.
				this.#promptGeneration++;
				this.#historyMoves++;
				if (!leafId) {
					const title = this.sessionManager.getSessionName();
					const titleSource = this.sessionManager.titleSource;
					await this.sessionManager.newSession({
						parentSession: previousSessionFile,
						forkTrigger: options.trigger,
						providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(
							this.sessionManager.getHeader() ?? undefined,
						),
					});
					this.#restoreSamplingOverrides();
					if (title) await this.sessionManager.setSessionName(title, titleSource);
				} else {
					const previousSessionId = this.sessionManager.getSessionId();
					// Copied artifacts carry the subagent tree into the new session; without them it starts empty.
					const subagentTree = options.copyArtifacts ? this.getSubagentTreeSpend() : { cost: 0 };
					const origin = isAutomaticForkTrigger(options.trigger)
						? await this.sessionManager.resolveBranchOrigin(leafId)
						: undefined;
					this.sessionManager.createBranchedSession(leafId, {
						trigger: options.trigger,
						origin,
						copyArtifacts: options.copyArtifacts,
						subagentTree,
					});
					if (options.copyArtifacts) this.#carrySubagentTree(previousSessionId);
				}
				await this.#secrets.load(this.sessionManager.getBranch(), this.#obfuscator?.getNamedSecrets());
				this.#recordActivation();
				this.#recordModelPreset();
				this.#bash.markSessionTransition(bashTransition);
				this.#advisors.clearCost();
				sessionTransitioned = true;
			} finally {
				await this.#finishBashTransition(bashTransition, sessionTransitioned);
			}
			this.#prunedTerminalFailure = undefined;
			this.#clearSessionScopedToolState();
			this.#rehydrateCheckpointRewindState();
			this.#todo.syncFromBranch();
			this.#scheduledPrompts.reload();
			this.#syncBranchRegistries();
			this.#freshProviderSessionId = undefined;
			this.#adoptInheritedProviderPromptCacheKey();
			this.#syncAgentSessionId();
			this.#memory.rekeyForCurrentSessionId();
			await this.#memory.resetContextForNewTranscript();

			// Emit session_branch event to hooks (after branch completes)
			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_branch",
					reason,
					previousSessionFile,
				});
			}

			// Reload messages from entries (works for both file and in-memory mode), after the hook, the last await
			// before they are applied: a record saved while it ran is in the new file.
			const sessionContext = this.buildDisplaySessionContext();
			if (!skipConversationRestore) {
				this.#historyRebuild = { leaf: this.sessionManager.getLeafId() };
				this.replaceMessagesFromSessionContext(sessionContext.messages);
				this.#restartHeads();
				this.#advisors.resetSessionState();
				this.#closeCodexProviderSessionsForHistoryRewrite();
			}

			this.#advisors.reattachRecorderFeeds();
			advisorRecordersDetached = false;
			await this.#reconcileModeAfterTransition();
			return true;
		} finally {
			if (advisorRecordersDetached) {
				if (sessionTransitioned) this.#advisors.resetSessionState();
				else this.#advisors.reattachRecorderFeeds();
			}
		}
	}

	/** Promotes a completed /btw answer from the explicitly authorized session and leaf. */
	async branchFromBtw(
		question: string,
		assistantMessage: AssistantMessage,
		leafId: string,
		sessionId: string,
		images?: ImageContent[],
	): Promise<{ cancelled: boolean; sessionFile: string | undefined }> {
		const queued = this.#enterSessionTransition(() =>
			this.branchFromBtw(question, assistantMessage, leafId, sessionId, images),
		);
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		const previousSessionFile = this.sessionFile;
		if (!this.sessionManager.getSessionFile()) {
			throw new Error("Cannot branch /btw: session is not persisted");
		}

		if (!leafId || this.sessionManager.getSessionId() !== sessionId || !this.sessionManager.isLeafUnchanged(leafId)) {
			throw new Error("Cannot branch /btw: session changed since /btw started");
		}

		this.#assertIdleForSnapshot("branch /btw");

		if (this.#extensionRunner?.hasHandlers("session_before_branch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_branch",
				reason: "btw",
				entryId: leafId,
			})) as SessionBeforeBranchResult | undefined;

			if (result?.cancel) {
				return { cancelled: true, sessionFile: previousSessionFile };
			}
		}

		if (this.sessionManager.getSessionId() !== sessionId || !this.sessionManager.isLeafUnchanged(leafId)) {
			throw new Error("Cannot branch /btw: session changed since /btw started");
		}

		// The promoted question gets a prompt's image handling.
		const promotedImages = await this.#normalizeImagesForModel(images);

		await withTimeout(
			this.#cancelPostPromptTasks(),
			POST_PROMPT_DRAIN_TIMEOUT_MS,
			"Timed out draining post-prompt tasks before /btw branch",
		);
		this.#assertIdleForSnapshot("branch /btw");

		this.#dropPendingNextTurnMessages();
		this.#pendingExcludedRows = [];
		this.#scheduledHiddenNextTurnGeneration = undefined;
		this.#releaseQueuedTtsrReservations();
		this.agent.replaceQueues([], []);
		this.#allowQueuedMessageDrainRetry();
		this.#usagePreflightReadyForNextModelCall = false;
		await this.#bash.flushPending();
		await this.sessionManager.flush();
		const bashTransition = this.#bash.beginSessionTransition();
		this.#cancelOwnAsyncJobs();
		this.#maintenance.cancelSpeculation();
		this.#abortAutolearnCapture();
		await this.#drainAutolearnCapture();

		let sessionTransitioned = false;
		let advisorRecordersDetached = false;
		try {
			advisorRecordersDetached = true;
			await this.#advisors.drainAndDetachRecorders();
			try {
				if (this.sessionManager.getSessionId() !== sessionId || !this.sessionManager.isLeafUnchanged(leafId)) {
					throw new Error("Cannot branch /btw: session changed since /btw started");
				}
				// A prompt may have been admitted during the flush/drain awaits
				// after the idle check. It still belongs to the pre-branch context.
				this.#promptGeneration++;
				// No artifacts are copied, so no subagent spend is carried into the branch.
				this.sessionManager.createBranchedSession(leafId, { trigger: "btw", subagentTree: { cost: 0 } });
				await this.#secrets.load(this.sessionManager.getBranch(), this.#obfuscator?.getNamedSecrets());
				this.#bash.markSessionTransition(bashTransition);
				this.#advisors.clearCost();
				sessionTransitioned = true;
			} finally {
				await this.#finishBashTransition(bashTransition, sessionTransitioned);
			}

			this.#prunedTerminalFailure = undefined;
			this.#clearSessionScopedToolState();

			this.#rehydrateCheckpointRewindState();
			this.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: question }, ...(promotedImages ?? [])],
				attribution: "user",
				timestamp: Date.now(),
			});
			this.sessionManager.appendMessage(sanitizeAssistantForReparentedHistory(assistantMessage));
			this.#todo.syncFromBranch();
			this.#scheduledPrompts.reload();
			this.#syncBranchRegistries();
			this.#freshProviderSessionId = undefined;
			this.#adoptInheritedProviderPromptCacheKey();
			this.#syncAgentSessionId();
			this.#memory.rekeyForCurrentSessionId();
			await this.#memory.resetContextForNewTranscript();

			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_branch",
					reason: "btw",
					previousSessionFile,
				});
			}

			// Built after the hook, the last await before it is applied: a record saved while it ran is in the new file.
			this.replaceMessagesFromSessionContext(this.buildDisplaySessionContext().messages);
			this.#restartHeads();
			this.#advisors.resetSessionState();
			this.#closeCodexProviderSessionsForHistoryRewrite();
			advisorRecordersDetached = false;
			await this.#reconcileModeAfterTransition();

			return { cancelled: false, sessionFile: this.sessionFile };
		} finally {
			if (advisorRecordersDetached) {
				if (sessionTransitioned) this.#advisors.resetSessionState();
				else this.#advisors.reattachRecorderFeeds();
			}
		}
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree, in the same session file (unlike
	 * {@link branch} and {@link fork}, which move onto a new one); the path the leaf leaves
	 * stays in the file as a branch. The one move behind every interactive rewind: Esc Esc,
	 * `/branch` (`/rewind`), `/tree`, and a turn's Edit and Retry.
	 *
	 * A user request (prompt, user-invoked skill/collab prompt) rewinds past itself: the leaf
	 * moves to its parent and its draft comes back as `editorText`/`editorImages`. Any other
	 * entry is kept, extended through its tool-call batch's recorded results
	 * ({@link #resolveCutLeaf}).
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @returns Result with editorText/editorImages (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: {
			summarize?: boolean;
			customInstructions?: string;
			/**
			 * Opts into the two-phase `ask` toolResult re-answer protocol
			 * (issue #5642): set only by the interactive `/tree` selector, which
			 * knows how to re-open the picker on `reopenAsk` and complete the
			 * navigation with `reanswerAskResult`. Every other public caller
			 * (extensions, hooks, ACP, session-extension actions) leaves this
			 * unset and gets the pre-#5642 plain leaf move onto `ask`
			 * toolResults instead — they have no picker to re-open and would
			 * otherwise report a successful no-op navigation (roboomp review on
			 * #5895).
			 */
			allowAskReopen?: boolean;
			/**
			 * Completes an in-progress `ask` re-answer (issue #5642): the caller
			 * already received `reopenAsk` from a prior call on the same
			 * `targetId`, re-opened the picker, and is handing back the fresh
			 * answer. Branches a new toolResult sibling instead of landing on
			 * the original one.
			 */
			reanswerAskResult?: AgentToolResult<AskToolDetails>;
			/**
			 * With an assistant message as `targetId`: keep it only up to and including its content part
			 * `keepPart`. The leaf moves onto a new branch holding that cut copy of the message and the
			 * recorded results of the tool calls it keeps; the original stays as a branch.
			 */
			keepPart?: number;
			/**
			 * Refuse with {@link SessionBusyError} when work started while the hooks
			 * or the branch summary were awaited, before any tree change is made.
			 */
			requireIdle?: boolean;
			/**
			 * `"outside"` marks an explicit host request (the tree selector, RPC). After a refused run a branch summary is
			 * a model call no other request starts, unless a command the user ran asks for it while its handler runs.
			 */
			origin?: InputOrigin;
		} = {},
	): Promise<NavigateTreeResult> {
		// A branch summary is a request on the host's transcript; moving the replica's leaf alone sends none.
		if (options.summarize && this.#collabReplica) throw new CollabReplicaTurnError();
		if (options.summarize && this.#sideCallHeld(options.origin)) return { cancelled: true };
		const queued = this.#enterSessionTransition(() => this.navigateTree(targetId, options));
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		await this.#bash.flushPending();
		this.#flushExcludedRows();
		const oldLeafId = this.sessionManager.getLeafId();

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const targetIsAskResult =
			targetEntry.type === "message" &&
			targetEntry.message.role === "toolResult" &&
			targetEntry.message.toolName === "ask";
		const targetIsUserRequest = isTranscriptEntry(targetEntry) && isUserRequestEntry(targetEntry);
		const cutMessage =
			options.keepPart !== undefined && targetEntry.type === "message" && targetEntry.message.role === "assistant"
				? targetEntry.message
				: undefined;
		// Where a non-user pick lands: through the recorded results of its tool-call batch; a cut copy of an
		// assistant message branches off its parent.
		const landingId = targetIsUserRequest
			? targetId
			: cutMessage
				? (targetEntry.parentId ?? targetId)
				: this.#resolveCutLeaf(targetId);

		// No-op if already at target — except for a user request, which always
		// rewinds PAST itself (leaf → parent, text → editor), so a leaf user
		// prompt (turn aborted before any assistant reply) is still a real move
		// — and except mid-flight through the `ask` re-answer protocol (issue
		// #5642): a probe or completion call can legitimately target the
		// *current* leaf (e.g. the user interrupted right after answering
		// `ask`, before a follow-up assistant message landed, or another caller
		// navigated straight onto the ask result), and must still return
		// `reopenAsk` / branch the new answer instead of silently reporting a
		// no-op (chatgpt-codex review on #5895).
		if (landingId === oldLeafId && !targetIsUserRequest && !(options.allowAskReopen && targetIsAskResult)) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// `ask` toolResult, first pass: hand control back to the caller to
		// re-open the picker instead of landing on the stale answer in place.
		// Nothing is mutated here — see the `reanswerAskResult` branch below for
		// the actual sibling-branch construction once the caller has an answer.
		// Gated on `allowAskReopen` — callers that don't understand `reopenAsk`
		// fall straight through to the plain leaf move below instead of
		// reporting a successful no-op (roboomp review on #5895).
		if (
			options.allowAskReopen &&
			!options.reanswerAskResult &&
			targetEntry.type === "message" &&
			targetEntry.message.role === "toolResult" &&
			targetEntry.message.toolName === "ask"
		) {
			const toolCallId = targetEntry.message.toolCallId;
			const html = this.#recoverAskReanswerHtml(targetEntry.parentId, toolCallId);
			if (html !== undefined) {
				return { cancelled: false, reopenAsk: { toolCallId, html } };
			}
			// Original arguments couldn't be recovered (corrupted/legacy session
			// data) — fall through to a plain leaf move so navigation still works.
		}

		const draft = targetIsUserRequest ? userTurnForRewind(this.sessionManager, targetEntry) : undefined;
		// Summarize from the actual branch point, including a request taken back into the editor,
		// a cut assistant copy branching off its parent, or an ask result replaced by a sibling.
		const summaryAnchorId = draft
			? draft.parentId
			: cutMessage || (options.reanswerAskResult !== undefined && targetIsAskResult)
				? targetEntry.parentId
				: landingId;
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			summaryAnchorId,
		);

		// Prepare event data
		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
		};

		// Set up abort controller for summarization
		this.#branchSummaryAbortController = new AbortController();
		let hookSummary: { summary: string; details?: unknown } | undefined;
		let fromExtension = false;

		// Emit session_before_tree event
		if (this.#extensionRunner?.hasHandlers("session_before_tree")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_tree",
				preparation,
				signal: this.#branchSummaryAbortController.signal,
			})) as SessionBeforeTreeResult | undefined;

			if (result?.cancel) {
				return { cancelled: true };
			}

			if (result?.summary && options.summarize) {
				hookSummary = result.summary;
				fromExtension = true;
			}
		}

		// Run default summarizer if needed
		let summaryText: string | undefined;
		let summaryDetails: unknown;
		if (options.summarize && entriesToSummarize.length > 0 && !hookSummary) {
			const model = this.model!;
			const apiKey = await this.#modelRegistry.getApiKey(model, this.sessionId);
			if (!apiKey) {
				throw new Error(`No API key for ${model.provider}`);
			}
			// The summary is stored as a branch summary entry; only the spend needs journaling.
			const journal = journalCompletion(this.sessionManager, { purpose: "branch-summary", usageOnly: true });
			// The summary carries the branch as text: when its model or the session's cannot see images, their
			// descriptions stand in for them.
			const describeFor = this.#providerBoundary.imageDescriptionModel(model);
			const summarySignal = this.#branchSummaryAbortController.signal;
			if (describeFor) {
				try {
					await this.#providerBoundary.prepareImageDescriptions(
						entriesToSummarize.flatMap(entry => getMessageFromEntry(entry) ?? []),
						describeFor,
						summarySignal,
					);
				} catch (error) {
					if (summarySignal.aborted) {
						this.#branchSummaryAbortController = undefined;
						return { cancelled: true, aborted: true };
					}
					throw error;
				}
			}
			const result = await generateBranchSummary(entriesToSummarize, {
				model,
				apiKey: this.#modelRegistry.resolver(model, this.sessionId),
				signal: this.#branchSummaryAbortController.signal,
				customInstructions: this.#obfuscateTextForProvider(options.customInstructions),
				reserveTokens: cfgBranchSummaryReserveTokens.get(this.settings),
				metadata: this.agent.metadataForProvider(model.provider),
				convertToLlm: messages =>
					this.#providerBoundary.convertToLlmForSideRequest(this.#withoutWithheldRecords(messages), model, {
						withImageDescriptions: !!describeFor,
					}),
				telemetry: resolveTelemetry(this.agent.telemetry, this.sessionId),
				// Same per-provider concurrency cap rationale as the compaction
				// path above (chatgpt-codex review on #3751).
				completeImpl: async (requestModel, requestContext, requestOptions) => {
					const stream = await this.#sideStreamFn(requestModel, requestContext, requestOptions);
					const message = await stream.result();
					// One call per provider attempt, so a retried or failed one is billed too.
					journal?.(message);
					return message;
				},
			});
			this.#branchSummaryAbortController = undefined;
			if (result.aborted) {
				return { cancelled: true, aborted: true };
			}
			if (result.error) {
				throw new Error(result.error);
			}
			summaryText = result.summary;
			summaryDetails = {
				readFiles: result.readFiles || [],
				modifiedFiles: result.modifiedFiles || [],
			};
		} else if (hookSummary) {
			summaryText = hookSummary.summary;
			summaryDetails = hookSummary.details;
		}

		// A run admitted during the hook or summary awaits would keep writing into the branch the leaf leaves.
		if (options.requireIdle) this.#assertIdleForSnapshot("navigate the session tree");

		// All cancellation/no-op exits are behind us. Invalidate prompt setup
		// admitted on the abandoned branch before committing any tree changes.
		this.#promptGeneration++;
		this.#historyMoves++;
		this.#maintenance.cancelSpeculation();
		this.#maintenance.resetColdCompactionState();

		// Determine the new leaf position based on target type
		let newLeafId: string | null;
		let editorText: string | undefined;
		let editorRichText: RichText | undefined;
		let editorImages: ImageContent[] | undefined;
		// Set when the second-pass `ask` re-answer branch below actually commits a
		// new sibling answer — the trigger for resuming the agent afterwards so the
		// model consumes it, mirroring a live `ask` completion (issue #6483).
		let isAskReanswerCompletion = false;

		if (draft) {
			// User request (plain prompt, or a user-invoked skill/collab prompt): leaf = parent
			// before its first prelude (null if root), draft goes back to the editor with its images.
			newLeafId = draft.parentId;
			editorText = draft.text;
			editorRichText = draft.richText;
			if (draft.images.length > 0) editorImages = draft.images;
		} else if (
			targetEntry.type === "message" &&
			targetEntry.message.role === "toolResult" &&
			targetIsAskResult &&
			options.reanswerAskResult
		) {
			// `ask` toolResult, second pass: the caller re-opened the picker and
			// is handing back a fresh answer. Branch a *new* sibling toolResult
			// off the same `ask` toolCall instead of reusing `targetId` — the
			// original answer's branch stays reachable (issue #5642).
			const reanswer = options.reanswerAskResult;
			const toolResultMessage: ToolResultMessage = {
				role: "toolResult",
				toolCallId: targetEntry.message.toolCallId,
				toolName: "ask",
				content: reanswer.content,
				details: reanswer.details,
				isError: reanswer.isError === true,
				timestamp: Date.now(),
			};
			// The new sibling answer itself becomes the leaf below (`branch(newLeafId)`),
			// so it must not record the pre-navigation leaf as its own.
			newLeafId = this.sessionManager.appendMessageToBranch(toolResultMessage, targetEntry.parentId, {
				preserveActiveLeaf: false,
			});
			isAskReanswerCompletion = true;
		} else if (cutMessage) {
			newLeafId = this.#appendCutCopy(targetId, cutMessage, options.keepPart!);
		} else {
			// Anything else (assistant/tool messages, notices, an agent/autoload skill-prompt
			// injection): keep the selected node on the active branch. Injected skill prompts
			// must not be re-editable — their content is a large expanded body, not a user
			// turn (issue #5374).
			newLeafId = landingId;
		}

		// Switch leaf (with or without summary)
		// Summary is attached at the navigation target position (newLeafId), not the old branch
		const bashTransition = this.#bash.beginSessionTransition();
		let summaryEntry: BranchSummaryEntry | undefined;
		let branchTransitioned = false;
		try {
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;
			} else if (newLeafId === null) {
				this.sessionManager.resetLeaf();
			} else {
				this.sessionManager.branch(newLeafId);
			}
			this.#bash.markSessionTransition(bashTransition);
			branchTransitioned = true;
			this.#prunedTerminalFailure = undefined;
		} finally {
			this.#bash.finishSessionTransition(bashTransition, branchTransitioned);
		}
		// The live preset stays across the move: record it where the branch now continues, so a resume restores it.
		this.#recordModelPreset();

		await this.#secrets.load(this.sessionManager.getBranch(), this.#obfuscator?.getNamedSecrets());
		// Built after the load, the last await before it is applied: a record saved meanwhile on the branch the leaf
		// moved to (a live run's reply, an extension's message, a job's or a peer's) is in the rebuilt transcript.
		const stateContext = this.sessionManager.buildSessionContext({
			maxFrameDataBytes: frameDataBytesBudget(this.model),
			model: this.model,
			retainedMessageTokenBudget: cfgCompactionV2RetainedMessageBudget.get(this.settings),
		});
		this.#historyRebuild = { leaf: this.sessionManager.getLeafId() };
		const displayContext = this.#withEvalStateContext(stateContext);
		// Re-seed the announced mounts from the retained branch, so the next mount delta is
		// measured against what this branch's model was told. Eval prelude calls stay: their
		// guide delivery is checked against context, and clearing would drop a guide owed
		// for a call the retained branch still holds. Jumping to before the call costs at
		// most one extra hidden guide.
		this.#tools.resetAnnouncedMounts();
		this.replaceMessagesFromSessionContext(displayContext.messages);
		this.#restartHeads();
		this.#rehydrateCheckpointRewindState();
		this.#advisors.resetSessionState({ preserveCost: true });
		this.#todo.syncFromBranch();
		this.#syncBranchRegistries();
		this.#closeCodexProviderSessionsForHistoryRewrite();

		this.#branchSummaryAbortController = undefined;

		// Report a committed `ask` re-answer so the interactive caller can resume
		// the agent via `resumeAfterAskReanswer()` *after* rebuilding its
		// transcript. Scheduling the continue here instead would start a fresh
		// streaming turn whose `agent_start`/`turn_start` events could render
		// against the stale pre-rebuild UI and then be clobbered by the caller's
		// `renderInitialMessages(...)` (issue #6483). Plain leaf moves and the
		// read-only `reopenAsk` probe leave the flag unset.

		// Emit session_tree event; only handlers can mutate session entries, so skip
		// the emit and the context rebuild when no handlers are registered (mirrors
		// the session_before_tree guard above).
		if (this.#extensionRunner?.hasHandlers("session_tree")) {
			await this.#extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});
			const rawContext = this.sessionManager.buildSessionContext({
				maxFrameDataBytes: frameDataBytesBudget(this.model),
				model: this.model,
				retainedMessageTokenBudget: cfgCompactionV2RetainedMessageBudget.get(this.settings),
			});
			return {
				editorText,
				editorRichText,
				editorImages,
				cancelled: false,
				summaryEntry,
				sessionContext: rawContext,
				askReanswerCommitted: isAskReanswerCompletion,
			};
		}
		return {
			editorText,
			editorRichText,
			editorImages,
			cancelled: false,
			summaryEntry,
			sessionContext: stateContext,
			askReanswerCommitted: isAskReanswerCompletion,
		};
	}

	/**
	 * Resume the agent after the interactive `/tree` caller has committed an
	 * `ask` re-answer (`navigateTree` returned `askReanswerCommitted`) and
	 * rebuilt its transcript. Mirrors how a live `ask` completion drives a
	 * follow-up turn, but is deferred to the caller so the resumed turn renders
	 * against the rebuilt UI rather than the stale pre-navigation transcript
	 * (issue #6483). The scheduled continue honors the same disposed/compacting
	 * guards as every other post-prompt continuation.
	 */
	resumeAfterAskReanswer(): void {
		this.#scheduleAgentContinue({ source: "ask-reanswer", explicit: true });
	}

	/**
	 * Look up the `ask` toolCall's persisted `arguments` and validate them
	 * back into its form `html`, for `/tree` `ask` re-answer (issue #5642). Walks
	 * up from the toolResult's parent past any interleaved ancestor entries
	 * — sibling toolResults from other tool calls in the same turn (`ask`
	 * runs `exclusive`, which only serializes *execution*, not persistence
	 * order — roboomp review on #5895), and bookkeeping entries such as the
	 * `tool_execution_start` custom entry `#recordToolExecutionStart()`
	 * appends before every toolResult in real persisted sessions (chatgpt-codex
	 * review on #5895) — until it finds the assistant entry that actually
	 * emitted `toolCallId`. Stops at a `user` message (turn boundary) or a
	 * dead end. Returns `undefined` when no ancestor entry holds a matching
	 * `ask` toolCall, or the arguments can't be resolved — the caller falls
	 * back to a plain leaf move rather than opening a picker with bad data.
	 */
	#recoverAskReanswerHtml(parentId: string | null, toolCallId: string): string | undefined {
		let current = parentId;
		while (current !== null) {
			const entry = this.sessionManager.getEntry(current);
			if (!entry) return undefined;
			if (entry.type === "message") {
				if (entry.message.role === "assistant") {
					const toolCall = entry.message.content.find(
						(block): block is AgentToolCall => block.type === "toolCall" && block.id === toolCallId,
					);
					if (!toolCall) return undefined;
					if (toolCall.name !== "ask") return undefined;
					return recoverAskHtml(toolCall.arguments);
				}
				if (entry.message.role === "user") return undefined;
			}
			current = entry.parentId;
		}
		return undefined;
	}

	/**
	 * Build a standalone `AgentToolContext` for running `AskTool.execute()`
	 * outside a normal agent turn, for `/tree` `ask` re-answer (issue #5642).
	 * `SelectorController` has no reachable `ToolContextStore` (that store is
	 * built inside `sdk.ts` and never threaded through to mode controllers),
	 * so this mirrors `refreshMCPTools()`'s `getCustomToolContext` factory
	 * with real session state instead of a `{ ... } as unknown as
	 * AgentToolContext` cast that could silently compile with an incomplete
	 * context (roboomp review on #5895) — every `CustomToolContext` field is
	 * backed by live session state, so a future required field fails to
	 * compile here instead of surfacing as `undefined` at runtime.
	 */
	buildAskReanswerContext(uiContext: ExtensionUIContext): AgentToolContext {
		return {
			sessionManager: this.sessionManager,
			modelRegistry: this.#modelRegistry,
			model: this.model,
			isIdle: () => !this.isStreaming,
			hasQueuedMessages: () => this.queuedMessageCount > 0,
			abort: () => {
				this.agent.abort();
			},
			settings: this.settings,
			ui: uiContext,
			hasUI: true,
		};
	}

	/**
	 * Get all user messages from session for branch selector.
	 */
	getUserMessagesForBranching(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = this.#extractUserMessageText(entry.message.content);
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	#extractUserMessageText(content: string | Array<{ type: string; text?: string }>): string {
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map(c => c.text)
				.join("");
		}
		return "";
	}

	/**
	 * Get session statistics.
	 */
	getSessionStats(): SessionStats {
		const stats = this.#stats.getSessionStats();
		const aiu = this.getSessionAiu();
		return aiu ? { ...stats, aiu } : stats;
	}

	/** {@link getSessionStats} without `aiu`, the one part that reads the registry (see {@link getSessionAiu}). */
	getSessionStatsWithoutAiu(): SessionStats {
		return this.#stats.getSessionStats();
	}

	/**
	 * The session's server-reported AI credits: its own recorded calls (assistant messages and
	 * `model_usage`, from the usage index) plus its subagent tree's (see {@link getSubagentTreeSpend}).
	 * Advisors bill apart, as their dollars do. Undefined until a call reported a charge or missed its frame.
	 */
	getSessionAiu(): AiuTotals | undefined {
		return sessionTreeAiu(this.sessionManager.getUsageStatistics(), this.getSubagentTreeSpend());
	}

	/**
	 * Spend (dollars and AI credits) of this session's subagent tree, descendants included and its own
	 * advisors excluded: the one sum the status line, `/session`, ACP and RPC report. Reads the registry
	 * only; a host that needs subagents persisted by an earlier process awaits
	 * {@link hydratePersistedSubagents} first. A main session finds its subagents by the session id their
	 * records name, file or none; a subagent session, its own by their transcripts. Unnamed file-less
	 * subagents count while the observers attached by {@link attachSubagentObservers} track them.
	 */
	getSubagentTreeSpend(): AgentTreeSpend {
		const tools = this.#evalToolSession;
		const isMain = (tools?.taskDepth ?? 0) === 0 && tools?.getRootSessionId?.() === undefined;
		return sumSubagentTreeCost({
			refs: AgentRegistry.global().list(),
			observers: this.#subagentObservers,
			rootSessionFile: this.sessionFile,
			rootSessionId: isMain ? this.sessionManager.getSessionId() : undefined,
			sessionCosts: this.#subagentSpend,
		});
	}

	/**
	 * Move the subagents recorded under `previousSessionId` onto this session's id after a fork or branch that
	 * copied their transcripts: they count in its tree now as they will when its file is restored. The fork's
	 * baseline holds their spend so far, so its counters still start at zero.
	 */
	#carrySubagentTree(previousSessionId: string): void {
		const registry = AgentRegistry.global();
		const rootSessionId = this.sessionManager.getSessionId();
		for (const ref of registry.list()) {
			if (ref.history?.rootSessionId === previousSessionId) registry.setHistory(ref.id, { rootSessionId });
		}
	}

	/** Count the file-less subagents `observers` tracks live (a `--no-session` root's) in the tree spend. */
	attachSubagentObservers(observers: SessionObserverRegistry): void {
		this.#subagentObservers = observers;
	}

	/**
	 * Register the subagent and advisor transcripts persisted under this session's file (with their usage
	 * history) as parked registry refs, so a resumed tree's spend counts before anything opens the Agent
	 * Hub. Scans once per stay on a root: switching away and back scans again (another root's scan may have
	 * re-targeted shared ids), and a scan cut short by the switch is not kept as done. Never rejects.
	 */
	hydratePersistedSubagents(): Promise<void> {
		const root = this.sessionFile;
		if (!root || !this.sessionManager.isSessionOnDisk()) return Promise.resolve();
		if (this.#subagentHydration?.root === root) return this.#subagentHydration.promise;
		const promise: Promise<void> = registerPersistedSubagents(AgentRegistry.global(), root, {
			storage: this.sessionManager.getStorage(),
			shouldContinue: () => this.sessionFile === root,
		})
			.catch(error => {
				logger.warn("Persisted subagent cost hydration failed", { rootSessionFile: root, error: String(error) });
			})
			.then(() => {
				if (this.sessionFile !== root && this.#subagentHydration?.promise === promise) {
					this.#subagentHydration = undefined;
				}
			});
		this.#subagentHydration = { root, promise };
		return promise;
	}

	#goalUsage(): GoalTokenUsage {
		const { input, output, cacheRead, cacheWrite } = this.#stats.getTokenTotals();
		return { input, output, cacheRead, cacheWrite };
	}

	/**
	 * Get current context usage statistics.
	 * Uses the last assistant message's usage data when available,
	 * otherwise estimates tokens for all messages.
	 */
	getContextBreakdown(options?: {
		contextWindow?: number;
		pendingMessages?: AgentMessage[];
	}): ContextUsageBreakdown | undefined {
		return this.#stats.getContextBreakdown(options);
	}

	getContextUsage(options?: { contextWindow?: number }): ContextUsage | undefined {
		return this.#stats.getContextUsage(options);
	}

	/**
	 * Monotonic counter that changes whenever the in-flight pending context
	 * snapshot is set or cleared. Status-line context memoization keys on this so
	 * a value computed mid-turn cannot persist after the turn ends/aborts.
	 */
	get contextUsageRevision(): number {
		return this.#stats.revision;
	}

	async fetchUsageReports(signal?: AbortSignal, background = false): Promise<UsageReport[] | null> {
		const authStorage = this.#modelRegistry.authStorage;
		if (!authStorage.usage.reports) return null;
		const reports = await authStorage.usage.reports({
			baseUrlResolver: provider => this.#modelRegistry.getProviderBaseUrl?.(provider),
			background,
			signal,
		});
		// Every fresh usage snapshot doubles as the salvage-sweep heartbeat: the
		// status line calls this every 5 minutes while the TUI is open.
		if (reports) {
			this.#usageReports = reports;
			this.#maybeScheduleResetSweep(reports);
		}
		return reports;
	}

	/** The newest usage snapshot, available without a network call. */
	get cachedUsageReports(): UsageReport[] | undefined {
		return this.#usageReports;
	}

	/** Models whose live `/usage` reports map to a quantitative provider scope. */
	getUsageReportingModelSelectors(reports: readonly UsageReport[]): string[] {
		const modelsByProvider = new Map<string, Model[]>();
		for (const model of this.#modelRegistry.getAvailable()) {
			const models = modelsByProvider.get(model.provider) ?? [];
			models.push(model);
			modelsByProvider.set(model.provider, models);
		}
		const selectors = new Set<string>();
		for (const [provider, models] of modelsByProvider) {
			const modelIds = this.#modelRegistry.authStorage.usage.reportingModelIds(
				provider,
				models.map(model => model.id),
				reports,
			);
			for (const modelId of modelIds) selectors.add(`${provider}/${modelId}`);
		}
		return [...selectors].sort((left, right) => left.localeCompare(right));
	}

	/** List stored OAuth accounts for the current model provider and mark this session's active account. */
	async listCurrentProviderOAuthAccounts(): Promise<SessionOAuthAccountList | undefined> {
		const provider = this.model?.provider;
		if (!provider) return undefined;
		const authStorage = this.#modelRegistry.authStorage;
		await authStorage.credentials.reload();
		return {
			provider,
			accounts: authStorage.oauth.accounts(provider, this.sessionId),
		};
	}

	/**
	 * Pin a stored OAuth account to the current model provider for this session.
	 * Returns false while streaming or when the credential is no longer available.
	 */
	pinCurrentProviderOAuthAccount(credentialId: number): boolean {
		const provider = this.model?.provider;
		if (!provider || this.isStreaming) return false;
		return this.#modelRegistry.authStorage.sessions.pin(provider, this.sessionId, credentialId);
	}

	/**
	 * Drop this session's explicit OAuth account pin for the current model provider,
	 * so the next request re-ranks the provider's accounts. Automatic warm-cache
	 * affinity is left alone. Returns false while streaming or when no account is pinned.
	 */
	unpinCurrentProviderOAuthAccount(): boolean {
		const provider = this.model?.provider;
		if (!provider || this.isStreaming) return false;
		const sessions = this.#modelRegistry.authStorage.sessions;
		// Seams without the read-only sticky view cannot tell a pin from warm affinity; release whatever is held.
		if (sessions.sticky && sessions.sticky(provider, this.sessionId)?.explicit !== true) return false;
		return sessions.release(provider, this.sessionId);
	}

	/**
	 * Redeem one provider-selected saved rate-limit reset for an exact stored
	 * credential. Never throws for business outcomes — inspect `code`.
	 */
	async redeemResetCredit(target: ResetCreditTarget, signal?: AbortSignal): Promise<ResetCreditRedeemOutcome> {
		let outcome: ResetCreditRedeemOutcome;
		try {
			outcome = await this.#modelRegistry.authStorage.resets.redeem({
				target,
				baseUrlResolver: provider => this.#modelRegistry.getProviderBaseUrl?.(provider),
				signal,
			});
		} catch (error) {
			logResetSpend({ trigger: "manual", target, code: "error", error: callbackFailureText(error) });
			throw error;
		}
		logResetSpend({
			trigger: "manual",
			target,
			code: outcome.code,
			creditId: outcome.creditId,
			cleared: outcome.cleared,
		});
		return outcome;
	}

	/**
	 * List live saved-reset eligibility. An explicit provider lists only that
	 * provider; the public default aggregates Codex, Claude and omp pass independently.
	 */
	async listResetCredits(signal?: AbortSignal, provider?: string): Promise<ResetCreditAccountStatus[]> {
		const options = {
			sessionId: this.sessionId,
			baseUrlResolver: (candidate: string) => this.#modelRegistry.getProviderBaseUrl?.(candidate),
			signal,
		};
		if (provider) {
			return this.#modelRegistry.authStorage.resets.list({ ...options, provider });
		}
		const [codex, claude, stencil] = await Promise.all([
			this.#modelRegistry.authStorage.resets.list({ ...options, provider: "openai-codex" }),
			this.#modelRegistry.authStorage.resets.list({ ...options, provider: "anthropic" }),
			this.#modelRegistry.authStorage.resets.list({ ...options, provider: "stencil" }),
		]);
		return [...codex, ...claude, ...stencil];
	}
	/**
	 * Ask before spending resets whose governing window is unset and return the
	 * confirmed actions. The answer is saved to every governing window key still
	 * unset (both chat windows when the window is unknown). A host that cannot
	 * prompt (no extension UI, or one whose prompts cannot reach a human) spends
	 * nothing and gets a one-shot notice instead.
	 */
	async #confirmAutoRedeem(
		provider: "openai-codex" | "anthropic",
		actions: (CodexResetAction | ClaudeResetAction)[],
		coordinator: CodexAutoRedeemCoordinator,
	): Promise<readonly (CodexResetAction | ClaudeResetAction)[]> {
		if (actions.length === 0) return [];
		const providerLabel = provider === "anthropic" ? "Claude" : "Codex";
		const source = provider === "anthropic" ? "claude-auto-reset" : "codex-auto-reset";
		const windowSettings = resetWindowSettings[provider];
		const keys = [
			...new Set(
				actions.flatMap(action =>
					(action.window ? [action.window] : (["5h", "weekly"] as const)).flatMap(
						window => windowSettings[window] ?? [],
					),
				),
			),
		];
		const keyList = keys.map(key => key.id).join(", ");
		const runner = this.#extensionRunner;
		if (!runner?.hasUI() || !this.#interactivePrompts) {
			if (!coordinator.notifiedKeys.has(actions[0].attemptKey)) {
				coordinator.notifiedKeys.add(actions[0].attemptKey);
				this.emitNotice(
					"warning",
					`Saved ${providerLabel} resets are eligible to spend, but auto-redeem is unset and no prompt UI is available. Run \`/usage reset\` or set ${keyList}.`,
					source,
				);
			}
			return [];
		}

		const lines = actions.map(action => {
			if (!("program" in action)) {
				const codex = action;
				return codex.reason === "blocked-account"
					? `${codex.label} is blocked by the Codex ${(codex.blockedWindows ?? []).join(" + ") || "usage"} limit for about ${formatDuration(codex.remainingMs ?? 0)}.`
					: `${codex.label}: a saved reset expires in ${formatDuration(codex.expiresInMs ?? 0)} (${codex.salvageWindow ?? "weekly"} window ${Math.round((codex.salvageUsedFraction ?? codex.weeklyUsedFraction ?? 0) * 100)}% used).`;
			}
			const claude = action;
			const grant = claude.program === "juniper_tide" ? "5h session-only reset" : (claude.title ?? "saved reset");
			const early = claude.requiresLimit
				? ""
				: " This grant permits early use before the covered window is fully blocked.";
			return claude.reason === "blocked-account"
				? `${claude.label}: ${grant} covers ${(claude.blockedWindows ?? []).map(formatUsageResetWindow).join(" + ")} with about ${formatDuration(claude.remainingMs ?? 0)} left.${early}`
				: `${claude.label}: ${grant} expires in ${formatDuration(claude.expiresInMs ?? 0)}; ${formatUsageResetWindow(claude.salvageWindow ?? "")} is ${Math.round((claude.salvageUsedFraction ?? 0) * 100)}% used.${early}`;
		});
		const question =
			actions.length === 1
				? `Spend a saved ${providerLabel} rate-limit reset?\n${lines[0]}`
				: `Spend ${actions.length} saved ${providerLabel} rate-limit resets?\n${lines.join("\n")}`;
		try {
			const choice = await runner.getUIContext().select(question, [
				{ label: "Not now", description: "Do not redeem; ask again next time." },
				{ label: "Redeem once", description: "Redeem now without changing settings." },
				{ label: "Always redeem", description: `Redeem now and set ${keyList} to yes.` },
				{ label: "Never redeem", description: `Do not redeem, and set ${keyList} to no.` },
			]);
			if (choice === "Always redeem" || choice === "Never redeem") {
				for (const key of keys) {
					if (key.get(this.settings) === "unset")
						key.set(this.settings, choice === "Always redeem" ? "yes" : "no");
				}
			}
			if (choice === "Redeem once" || choice === "Always redeem") return actions;
		} catch (error) {
			logger.warn(`${source} prompt failed`, { error });
		}
		return [];
	}

	/** Spend what each governing window allows outright, then ask about the unset ones. */
	async #redeemConsentedResets(
		provider: "openai-codex" | "anthropic",
		trigger: CodexResetTrigger,
		actions: (CodexResetAction | ClaudeResetAction)[],
		coordinator: CodexAutoRedeemCoordinator,
	): Promise<{ restoredCredentialIds: number[]; poolLimited: boolean }> {
		const modes = resetWindowModes(provider, this.settings);
		const approved = actions.filter(action => resetWindowMode(modes, action.window) === "yes");
		const spent = await this.#executeResetActions(provider, trigger, approved, coordinator);
		const unset = actions.filter(action => resetWindowMode(modes, action.window) === "unset");
		const confirmed = await this.#confirmAutoRedeem(provider, unset, coordinator);
		if (confirmed.length === 0) return spent;
		const consented = await this.#executeResetActions(provider, trigger, confirmed, coordinator);
		return {
			restoredCredentialIds: [...spent.restoredCredentialIds, ...consented.restoredCredentialIds],
			poolLimited: spent.poolLimited || consented.poolLimited,
		};
	}

	#planCodexResets(
		trigger: CodexResetTrigger,
		reports: UsageReport[] | null,
		identity: OAuthAccountIdentity | undefined,
		coordinator: CodexAutoRedeemCoordinator,
		activeBlockUnblockAtMs?: number,
	): CodexResetPlan {
		const cfg = cfgCodexResets.get(this.settings);
		const model = this.model;
		const plan = planCodexResetRedemptions({
			nowMs: Date.now(),
			trigger,
			provider: model?.provider ?? "",
			modelId: model?.id ?? "",
			settings: resetPlanSettings(resetWindowModes("openai-codex", this.settings), cfg),
			identity,
			permitsCredential: credentialId =>
				this.#modelRegistry.authStorage.sessions.permits("openai-codex", this.sessionId, credentialId),
			reports,
			attemptedKeys: coordinator.attemptedKeys,
			deferredUntilByKey: coordinator.deferredUntilByKey,
			lastAttemptAtByAccount: coordinator.lastAttemptAtByAccount,
			activeBlockUnblockAtMs,
		});
		if (plan.skipped.length > 0) {
			logger.debug("codex-auto-reset: plan", { trigger, actions: plan.actions.length, skipped: plan.skipped });
		}
		return plan;
	}

	#planClaudeResets(
		trigger: CodexResetTrigger,
		reports: UsageReport[] | null,
		statuses: readonly ResetCreditAccountStatus[],
		coordinator: CodexAutoRedeemCoordinator,
		activeBlockUnblockAtMs?: number,
	): ClaudeResetPlan {
		const cfg = cfgClaudeResets.get(this.settings);
		const model = this.model;
		const plan = planClaudeResetRedemptions({
			nowMs: Date.now(),
			trigger,
			provider: model?.provider ?? "",
			modelId: model?.provider === "anthropic" ? model.id : "",
			settings: resetPlanSettings(resetWindowModes("anthropic", this.settings), cfg),
			reports,
			statuses,
			permitsCredential: credentialId =>
				this.#modelRegistry.authStorage.sessions.permits("anthropic", this.sessionId, credentialId),
			attemptedKeys: coordinator.attemptedKeys,
			deferredUntilByKey: coordinator.deferredUntilByKey,
			lastAttemptAtByAccount: coordinator.lastAttemptAtByAccount,
			activeBlockUnblockAtMs,
		});
		if (plan.skipped.length > 0) {
			logger.debug("claude-auto-reset: plan", { trigger, actions: plan.actions.length, skipped: plan.skipped });
		}
		return plan;
	}

	#adoptResetMarker(lockKey: string, marker: { state: string; atMs: number }): boolean {
		if (
			marker.state !== "reset" ||
			!Number.isFinite(marker.atMs) ||
			Date.now() - marker.atMs >= ATTEMPT_COOLDOWN_MS ||
			marker.atMs <= (this.#adoptedResetMarkers.get(lockKey) ?? 0)
		) {
			return false;
		}
		this.#adoptedResetMarkers.set(lockKey, marker.atMs);
		return true;
	}

	async #adoptRecentReset(
		statuses: readonly ResetCreditAccountStatus[],
		coordinator: CodexAutoRedeemCoordinator,
	): Promise<number | undefined> {
		for (const status of statuses) {
			if (status.provider !== this.model?.provider) continue;
			// A peer's reset of an account outside the session's pool cannot serve its retry.
			if (!this.#modelRegistry.authStorage.sessions.permits(status.provider, this.sessionId, status.credentialId)) {
				continue;
			}
			const lockKey = resetAccountLockKey(status);
			if (!lockKey) continue;
			const lockPath = resetLockPath(lockKey, coordinator.resetLockPath);
			await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
			const adopted = await withFileLock(
				lockPath,
				async () => this.#adoptResetMarker(lockKey, await readResetMarker(lockPath)),
				{ retries: 300, retryDelayMs: 100 },
			);
			if (adopted) {
				await this.#modelRegistry.authStorage.credentials.revalidate();
				return status.credentialId;
			}
		}
		return undefined;
	}

	/**
	 * Shared consume executor for Codex and Claude plans. Attempt keys enter the
	 * process-wide set before mutation, while nonterminal outcomes release and
	 * defer the episode so a still-banked grant is not buried permanently.
	 * Returns the credentials whose reset was spent or adopted from a peer, and
	 * whether the session's account pool dropped a planned restore.
	 */
	async #executeResetActions(
		provider: "openai-codex" | "anthropic",
		trigger: CodexResetTrigger,
		actions: readonly (CodexResetAction | ClaudeResetAction)[],
		coordinator: CodexAutoRedeemCoordinator,
	): Promise<{ restoredCredentialIds: number[]; poolLimited: boolean }> {
		const authStorage = this.#modelRegistry.authStorage;
		const providerLabel = provider === "anthropic" ? "Claude" : "Codex";
		const source = provider === "anthropic" ? "claude-auto-reset" : "codex-auto-reset";
		// Consent, earlier actions, the fence and the live listing all wait after
		// planning: a restore the session's account pool no longer allows is dropped.
		// Checked with no await before the redeem call.
		const outsidePool = (action: CodexResetAction | ClaudeResetAction): boolean =>
			action.reason === "blocked-account" &&
			!authStorage.sessions.permits(provider, this.sessionId, action.target.credentialId);
		const restored: number[] = [];
		let poolLimited = false;
		for (const action of actions) {
			if (coordinator.attemptedKeys.has(action.attemptKey)) continue;
			const previousAttemptAt = coordinator.lastAttemptAtByAccount.get(action.accountKey);
			coordinator.attemptedKeys.add(action.attemptKey);
			coordinator.lastAttemptAtByAccount.set(action.accountKey, Date.now());
			const attempt = { trigger, target: action.target, reason: action.reason, window: action.window };
			let outcome: ResetCreditRedeemOutcome | undefined;
			let sharedReset = false;
			let leftPool = false;
			let fencedBy: string | undefined;
			try {
				const redeemOptions = {
					target: action.target,
					baseUrlResolver: (candidate: string) => this.#modelRegistry.getProviderBaseUrl?.(candidate),
					// Caller cancellation must not leave an ambiguous consume in flight.
					signal: AbortSignal.timeout(15_000),
				};
				const lockKey = resetAccountLockKey(action.target);
				if (!lockKey) {
					// An account without an upstream identity cannot share a cross-process fence.
					leftPool = outsidePool(action);
					if (!leftPool) outcome = await authStorage.resets.redeem(redeemOptions);
				} else {
					// The coordinator is process-local. Fence concurrent processes and
					// remember a recent attempt so a late 429 cannot spend again.
					outcome = await withResetFence<ResetCreditRedeemOutcome | undefined>(
						resetLockPath(lockKey, coordinator.resetLockPath),
						async marker => {
							fencedBy = marker.state;
							sharedReset = this.#adoptResetMarker(lockKey, marker);
							if (sharedReset) await authStorage.credentials.revalidate();
							return undefined;
						},
						async markedRedeem => {
							// Claude's redeem revalidates its exact offer. Codex needs its
							// balance rechecked after acquiring the cross-process fence.
							if (provider === "openai-codex") {
								const statuses = await this.listResetCredits(AbortSignal.timeout(10_000), provider);
								const balance = checkCodexBalance(statuses, action.target.credentialId, action.availableCount);
								if (balance === "spent") return undefined;
								if (balance) return { ok: false, code: balance, provider } satisfies ResetCreditRedeemOutcome;
							}
							const { outcome: result, attemptedAt } = await markedRedeem(async () => {
								// Checked after the pending marker is written, with no await before
								// the redeem. A restore the pool no longer allows is never sent:
								// report a no-op so the fence clears its marker, and drop it below.
								leftPool = outsidePool(action);
								if (leftPool) return { ok: false, code: "nothing_to_reset", provider };
								return authStorage.resets.redeem(redeemOptions);
							});
							if (leftPool) return undefined;
							if (result.code === "reset") this.#adoptedResetMarkers.set(lockKey, attemptedAt);
							return result;
						},
					);
				}
			} catch (error) {
				coordinator.attemptedKeys.delete(action.attemptKey);
				coordinator.deferredUntilByKey.set(action.attemptKey, Date.now() + REDEEM_RETRY_DEFER_MS);
				logger.warn(`${source}: redeem threw, deferred`, {
					account: action.accountKey,
					error: String(error),
				});
				logResetSpend({ ...attempt, code: "error", error: String(error) });
				continue;
			}
			if (!outcome) {
				logResetSpend({
					...attempt,
					code: leftPool ? "left_pool" : fencedBy !== undefined ? "fenced" : "balance_spent",
					marker: fencedBy,
				});
				if (sharedReset) restored.push(action.target.credentialId);
				if (leftPool) {
					// Never attempted: the episode and cooldown stay free if the pool allows it again.
					poolLimited = true;
					coordinator.attemptedKeys.delete(action.attemptKey);
					if (previousAttemptAt === undefined) coordinator.lastAttemptAtByAccount.delete(action.accountKey);
					else coordinator.lastAttemptAtByAccount.set(action.accountKey, previousAttemptAt);
					logger.debug(`${source}: restore dropped, account left the session's pool`, {
						account: action.accountKey,
					});
				}
				continue;
			}
			logResetSpend({ ...attempt, code: outcome.code, creditId: outcome.creditId, cleared: outcome.cleared });
			if (!isTerminalRedeemOutcome(outcome.code)) {
				coordinator.attemptedKeys.delete(action.attemptKey);
				coordinator.deferredUntilByKey.set(action.attemptKey, Date.now() + REDEEM_RETRY_DEFER_MS);
			}
			switch (outcome.code) {
				case "reset": {
					restored.push(action.target.credentialId);
					const left =
						action.availableCount === undefined ? undefined : ` (${Math.max(0, action.availableCount - 1)} left)`;
					const detail =
						action.reason === "expiring-credit"
							? `it was set to expire in ${formatDuration(action.expiresInMs ?? 0)}`
							: outcome.cleared?.length
								? `cleared ${outcome.cleared.map(formatUsageResetWindow).join(" + ")}; retrying now`
								: "retrying now";
					this.emitNotice(
						"info",
						`Auto-redeemed a saved ${providerLabel} rate-limit reset for ${action.label}${left ?? ""}; ${detail}.`,
						source,
					);
					break;
				}
				case "already_redeemed":
					this.emitNotice(
						"warning",
						`A saved ${providerLabel} reset for ${action.label} was already redeemed elsewhere.`,
						source,
					);
					break;
				case "no_credit":
					logger.debug(`${source}: no_credit (snapshot/live mismatch)`, { account: action.accountKey });
					break;
				case "nothing_to_reset":
					if (action.reason === "blocked-account") {
						this.emitNotice(
							"warning",
							`${providerLabel} reset for ${action.label} reported nothing to reset; will retry later.`,
							source,
						);
					} else {
						logger.debug(`${source}: nothing_to_reset deferred`, { account: action.accountKey });
					}
					break;
				default:
					if (action.reason === "blocked-account") {
						this.emitNotice(
							"warning",
							`${providerLabel} auto-redeem for ${action.label} failed (${outcome.code}); will retry later.`,
							source,
						);
					} else {
						logger.warn(`${source}: consume failed, deferred`, {
							account: action.accountKey,
							code: outcome.code,
						});
					}
					break;
			}
		}
		if (restored.length > 0) void this.fetchUsageReports();
		return { restoredCredentialIds: restored, poolLimited };
	}

	async #maybeAutoRedeemReset(activeBlockUnblockAtMs?: number): Promise<ResetRecoveryResult> {
		const provider = this.model?.provider;
		if (provider !== "anthropic" && provider !== "openai-codex") return { restored: false };
		const modes = resetWindowModes(provider, this.settings);
		if (!resetWindowsEnabled(modes)) return { restored: false };
		const coordinator = this.#resetCoordinator;
		const authStorage = this.#modelRegistry.authStorage;
		const identity = authStorage.oauth.identity(provider, this.sessionId);
		const identityValue = (identity?.accountId ?? identity?.email ?? identity?.orgId)?.trim().toLowerCase();
		if (!identityValue) return { restored: false };
		const accountKey = `${provider}|${identity?.orgId?.trim().toLowerCase() ?? "-"}|${identityValue}`;
		// A pass plans within its own session's account pool. A session joining it
		// keeps its outcome only if the pass restored an account this session may
		// use, or restored nothing without its pool excluding a candidate.
		let existing = coordinator.inFlightByAccount.get(accountKey);
		while (existing) {
			const shared = await existing;
			const serves = shared.restored
				? shared.restoredCredentialIds?.some(id => authStorage.sessions.permits(provider, this.sessionId, id))
				: !shared.poolLimited;
			if (serves) return shared;
			existing = coordinator.inFlightByAccount.get(accountKey);
		}

		const run = (async (): Promise<ResetRecoveryResult> => {
			// The reset planner checks snapshot freshness. Live credit status and
			// this request's 429 supply the active-account evidence on a cache miss.
			const reports = provider === "openai-codex" ? (this.cachedUsageReports ?? null) : null;
			// Claude's live reset listing includes the same response's quota
			// windows; a second broker usage poll adds no evidence and can 429.
			const statuses = await this.listResetCredits(AbortSignal.timeout(10_000), provider);
			const plan =
				provider === "anthropic"
					? this.#planClaudeResets("blocked", reports, statuses, coordinator, activeBlockUnblockAtMs)
					: this.#planCodexResets(
							"blocked",
							overlayLiveResetCredits(reports, statuses, { synthesizeActive: true, nowMs: Date.now() }),
							identity,
							coordinator,
							activeBlockUnblockAtMs,
						);
			const poolLimited = plan.skipped.some(skip => skip.reason === "outside-account-pool");
			if (plan.actions.length === 0) {
				const adoptedId = await this.#adoptRecentReset(statuses, coordinator);
				if (adoptedId !== undefined) return { restored: true, restoredCredentialIds: [adoptedId] };
				let retryAfterMs: number | undefined;
				if (provider === "anthropic" && Object.values(modes).includes("yes")) {
					for (const status of statuses) {
						if (!status.error || status.retryAfterMs === undefined || !Number.isFinite(status.retryAfterMs))
							continue;
						const delay = Math.max(0, status.retryAfterMs);
						retryAfterMs = retryAfterMs === undefined ? delay : Math.min(retryAfterMs, delay);
					}
				}
				return { restored: false, retryAfterMs, poolLimited };
			}
			const executed = await this.#redeemConsentedResets(provider, "blocked", plan.actions, coordinator);
			return {
				restored: executed.restoredCredentialIds.length > 0,
				restoredCredentialIds: executed.restoredCredentialIds,
				poolLimited: poolLimited || executed.poolLimited,
			};
		})()
			.catch((error): ResetRecoveryResult => {
				logger.warn("auto-reset: blocked pass failed", { provider, account: accountKey, error: String(error) });
				return { restored: false };
			})
			.finally(() => coordinator.inFlightByAccount.delete(accountKey));
		coordinator.inFlightByAccount.set(accountKey, run);
		return run;
	}

	/**
	 * One process-wide salvage sweep handles both providers, but plans and asks
	 * consent independently. Last-chance expiry checks remain active even with
	 * the broader salvage horizon disabled. Every candidate is refreshed through
	 * its live listing before spend; a failed listing cannot fall back to stale usage.
	 * Claude finds its candidates in the usage reports' reset inventory first, so a
	 * sweep with nothing to salvage lists no Claude account.
	 */
	#maybeScheduleResetSweep(reports: UsageReport[]): void {
		const coordinator = this.#resetCoordinator;
		const codexEnabled =
			resetWindowsEnabled(resetWindowModes("openai-codex", this.settings)) &&
			reports.some(report => report.provider === "openai-codex");
		const claudeEnabled =
			resetWindowsEnabled(resetWindowModes("anthropic", this.settings)) &&
			reports.some(report => report.provider === "anthropic");
		if (!codexEnabled && !claudeEnabled) return;
		if (coordinator.sweepInFlight || coordinator.inFlightByAccount.size > 0) return;
		const now = Date.now();
		if (now - coordinator.lastSweepAt < SWEEP_MIN_INTERVAL_MS) return;
		coordinator.sweepInFlight = true;
		coordinator.lastSweepAt = now;
		coordinator.sweepPromise = (async () => {
			if (codexEnabled) {
				try {
					const statuses = await this.listResetCredits(AbortSignal.timeout(10_000), "openai-codex");
					const effectiveReports = overlayLiveResetCredits(reports, statuses);
					const identity = this.#modelRegistry.authStorage.oauth.identity("openai-codex", this.sessionId);
					const plan = this.#planCodexResets("sweep", effectiveReports, identity, coordinator);
					await this.#redeemConsentedResets("openai-codex", "sweep", plan.actions, coordinator);
				} catch (error) {
					logger.warn("codex-auto-reset: salvage listing failed", { error: String(error) });
				}
			}
			if (claudeEnabled) {
				try {
					const accounts = this.#modelRegistry.authStorage.oauth.accounts("anthropic", this.sessionId);
					const candidates = this.#planClaudeResets(
						"sweep",
						reports,
						claudeResetStatusesFromReports(accounts, reports),
						coordinator,
					);
					const plan =
						candidates.actions.length > 0
							? this.#planClaudeResets(
									"sweep",
									reports,
									await this.listResetCredits(AbortSignal.timeout(10_000), "anthropic"),
									coordinator,
								)
							: candidates;
					if (plan.actions.length > 0) {
						await this.#redeemConsentedResets("anthropic", "sweep", plan.actions, coordinator);
					}
				} catch (error) {
					logger.warn("claude-auto-reset: salvage listing failed", { error: String(error) });
				}
			}
		})()
			.catch(error => logger.warn("reset salvage sweep failed", { error: String(error) }))
			.finally(() => {
				coordinator.sweepInFlight = false;
			});
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path
	 * @param useUserThemes Bundle the dark and light TUI themes selected in settings
	 */
	async exportToHtml(outputPath?: string, useUserThemes = false): Promise<string> {
		// Lazy import: the export module embeds the HTML template and pre-built
		// tool renderers as text; only `/export` should pay that load.
		const { exportSessionToHtml } = await import("../export/html");
		return exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			palette: useUserThemes ? "theme" : "web",
			themeNames: useUserThemes
				? {
						dark: cfgThemeDark.get(this.settings),
						light: cfgThemeLight.get(this.settings),
					}
				: undefined,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Consumed by the `/copy` command and the RPC `get_last_assistant_text` request.
	 * @returns Trimmed text content, or undefined if no assistant message has text
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.#getLastCopyCandidateAssistantMessage();
		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of lastAssistant.content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	hasCopyCandidateAssistantMessage(): boolean {
		return this.#getLastCopyCandidateAssistantMessage() !== undefined;
	}

	#getLastCopyCandidateAssistantMessage(): AssistantMessage | undefined {
		for (let i = this.messages.length - 1; i >= 0; i--) {
			const message = this.messages[i];
			if (message.role !== "assistant") continue;

			const assistantMessage = message as AssistantMessage;
			// Skip aborted messages with no content
			if (assistantMessage.stopReason === "aborted" && assistantMessage.content.length === 0) continue;

			return assistantMessage;
		}

		return undefined;
	}
	/**
	 * Get text content of the most recent visible handoff message.
	 * Sessions created by older versions injected the handoff document as a
	 * custom message at the top of a fresh session; callers that copy the
	 * "last" message use this as a fallback while no assistant response exists.
	 */
	getLastVisibleHandoffText(): string | undefined {
		for (let i = this.messages.length - 1; i >= 0; i--) {
			const message = this.messages[i];
			if (message.role !== "custom") continue;

			const customMessage = message as CustomMessage;
			if (customMessage.customType !== "handoff" || !customMessage.display) continue;

			if (typeof customMessage.content === "string") {
				return customMessage.content.trim() || undefined;
			}

			let text = "";
			for (const content of customMessage.content) {
				if (content.type === "text") {
					text += content.text;
				}
			}
			return text.trim() || undefined;
		}

		return undefined;
	}

	/**
	 * Format the entire session as plain text for clipboard export: system
	 * prompt, model/thinking config, tool inventory, and the full transcript
	 * rendered with markdown role headings (`## User`, `## Assistant`,
	 * `### Tool Call`/`### Tool Result`).
	 */
	formatSessionAsText(): string {
		return formatSessionDumpText({
			messages: this.messages,
			systemPrompt: this.agent.state.systemPrompt,
			model: this.agent.state.model,
			thinkingLevel: this.thinkingLevel,
			tools: this.agent.state.tools,
			inlineToolDescriptors: this.agent.pruneToolDescriptions,
		});
	}

	/**
	 * Write `/dump all` to an auto-named zip in `os.tmpdir()`: `session.md` (the
	 * {@link formatSessionAsText} transcript), `llm-request.json` (the
	 * {@link dumpLlmRequestToTmpDir} payload), and one `subagents/<path>.md` per
	 * persisted subagent transcript stored next to the session file, nested
	 * subagents included. Subagents still live in this process also carry their
	 * registry status, last activity, pending tool calls, and the in-flight
	 * assistant turn that is not persisted yet. Subagents with no messages and
	 * no in-flight turn are skipped. A subagent discovery failure still writes
	 * the main dump and is reported in `subagentError`.
	 *
	 * The archive persists on disk and may contain raw context/secrets.
	 *
	 * @returns the archive path and member names, or `undefined` when the main
	 * session has no messages.
	 */
	async dumpSessionArchiveToTmpDir(): Promise<SessionDumpArchive | undefined> {
		const messages = this.messages;
		if (messages.length === 0) return undefined;
		const entries: Array<readonly [string, string]> = [["session.md", `${this.formatSessionAsText()}\n`]];
		try {
			entries.push(["llm-request.json", await this.#formatLlmRequestJson(messages)]);
		} catch (error) {
			// Best-effort like the `/dump` sidecar: the transcripts are still archived.
			logger.warn("Failed to build LLM request JSON for dump", { error });
		}
		const sessionFile = this.sessionManager.getSessionFile();
		const storage = customSessionStorage(this.sessionManager.getStorage());
		let subSessions: Record<string, SubSession> = {};
		let subagentError: string | undefined;
		try {
			if (sessionFile) subSessions = await collectSubSessions(sessionFile, { storage });
		} catch (error) {
			subagentError = error instanceof Error ? error.message : String(error);
			logger.warn("Failed to collect subagent transcripts for dump", { sessionFile, error: subagentError });
		}
		const liveByFile = new Map<string, AgentRef>();
		for (const ref of AgentRegistry.global().list()) {
			if (ref.session && ref.sessionFile && agentTranscriptStorage(ref) === storage) {
				liveByFile.set(path.resolve(ref.sessionFile), ref);
			}
		}
		const subagentRoot = sessionFile?.endsWith(".jsonl") ? sessionFile.slice(0, -6) : undefined;
		let subagentCount = 0;
		for (const [key, sub] of Object.entries(subSessions)) {
			const context = buildSessionContext(sub.entries, sub.leafId);
			const liveRef = subagentRoot
				? liveByFile.get(path.resolve(path.join(subagentRoot, ...key.split("/")) + ".jsonl"))
				: undefined;
			const live = liveRef ? captureLiveDumpState(liveRef) : undefined;
			if (context.messages.length === 0 && !live?.streamMessage) continue;
			const text = formatSubagentDumpText({
				key,
				messages: context.messages,
				model: context.models.default,
				thinkingLevel: context.thinkingLevel,
				aborted: sub.aborted,
				live,
			});
			entries.push([`subagents/${key}.md`, `${text}\n`]);
			subagentCount++;
		}
		const filePath = path.join(os.tmpdir(), `omp-dump-${Snowflake.next()}.zip`);
		await writeArchive(filePath, "zip", entries);
		return { path: filePath, files: entries.map(([name]) => name), subagentCount, subagentError };
	}

	/**
	 * Write `/dump anon` to an auto-named zip in `os.tmpdir()`: `session.jsonl`
	 * and one `subagents/<path>.jsonl` per persisted subagent, anonymized with one
	 * shared token table (see {@link anonymizeSessionTranscripts}).
	 *
	 * @returns the archive path and member names, or `undefined` when the main
	 * session has no messages.
	 */
	async dumpAnonymizedArchiveToTmpDir(): Promise<SessionDumpArchive | undefined> {
		if (this.messages.length === 0) return undefined;
		const result = await anonymizeSessionTranscripts({
			header: this.sessionManager.getHeader(),
			entries: this.sessionManager.getEntries(),
			sessionFile: this.sessionManager.getSessionFile(),
			malformedRecords: this.sessionManager.loadedMalformedRecords,
		});
		const filePath = path.join(os.tmpdir(), `omp-dump-anon-${Snowflake.next()}.zip`);
		await writeArchive(filePath, "zip", result.files);
		return {
			path: filePath,
			files: result.files.map(([name]) => name),
			subagentCount: result.subagentCount,
			subagentError: result.subagentError,
			anonymized: true,
			malformed: result.malformed,
			unreadable: result.unreadable,
		};
	}

	/**
	 * Dump the current session's LLM-facing request context as JSON to a
	 * auto-named file in `os.tmpdir()`. This is the synchronous
	 * `convertToLlm`-boundary snapshot — system prompt, tools (wire schemas),
	 * thinking/service tier, and converted messages — with no network round-trip
	 * and no arming flag, so advisor/side requests cannot intercept it.
	 *
	 * The file persists on disk and may contain the same raw context/secrets
	 * as `/dump`; treat the path accordingly.
	 *
	 * @returns the written file path, or `undefined` when there are no messages.
	 */
	async dumpLlmRequestToTmpDir(): Promise<string | undefined> {
		const messages = this.messages;
		if (messages.length === 0) return undefined;
		const filePath = path.join(os.tmpdir(), `omp-llm-request-${Snowflake.next()}.json`);
		await Bun.write(filePath, await this.#formatLlmRequestJson(messages));
		return filePath;
	}

	async #formatLlmRequestJson(messages: AgentMessage[]): Promise<string> {
		const llmMessages = await this.convertMessagesToLlm(messages);
		const model = this.agent.state.model;
		const payload = {
			model: model ?? null,
			thinkingLevel: this.thinkingLevel ?? null,
			serviceTier: this.#models.serviceTierEntry(),
			systemPrompt: this.agent.state.systemPrompt,
			tools: this.agent.state.tools.map(tool => ({
				name: tool.name,
				description: tool.description,
				parameters: toolWireSchema(tool),
				...(tool.strict !== undefined ? { strict: tool.strict } : {}),
				...(tool.customWireName ? { customWireName: tool.customWireName } : {}),
			})),
			messages: llmMessages,
		};
		return `${JSON.stringify(payload, null, 2)}\n`;
	}

	/**
	 * Enable or disable the advisor for this session. The setting is overridden for the session,
	 * and the runtime is started or stopped to match.
	 *
	 * @returns true when the advisor is actively running after the call.
	 */
	setAdvisorEnabled(enabled: boolean): boolean {
		return this.#advisors.setAdvisorEnabled(enabled);
	}

	/**
	 * Reactivate an advisor that resolved to `no_model` at construction because a
	 * discovery-backed provider had not populated the model registry yet. Awaits
	 * the initial background refresh, then rebuilds the advisor and emits
	 * `model_changed` so the status line reflects the now-active advisor. See #9010.
	 */
	async #retryInactiveAdvisorAfterModelDiscovery(): Promise<void> {
		if (this.#isDisposed || !this.#advisors.hasInactiveNoModelAdvisor()) return;
		await this.#modelRegistry.awaitInitialBackgroundRefresh(this.#modelDiscoveryAbortController.signal);
		if (this.#isDisposed) return;
		if (this.#advisors.retryAfterModelDiscovery()) this.#emit({ type: "model_changed" });
	}

	/**
	 * Run the retry.fallbackChains validation a `deferRetryFallbackValidation`
	 * session skipped at construction. Validation composes the catalog slice of
	 * every provider a chain names, so interactive startup runs it after the
	 * first frame; the header picks the warnings up via `config_warnings_changed`.
	 */
	validateRetryFallbackChains(): void {
		if (this.#isDisposed || !this.#fallbackChainValidationDeferred) return;
		this.#fallbackChainValidationDeferred = false;
		const warningCount = this.configWarnings.length;
		this.#recovery.validateRetryFallbackChains();
		if (this.configWarnings.length !== warningCount) this.#emit({ type: "config_warnings_changed" });
		void this.#revalidateFallbackChainsAfterModelDiscovery();
	}

	/**
	 * Re-run retry.fallbackChains validation once the initial background discovery
	 * settles. Startup validation suppresses "unknown model" warnings for
	 * config-declared discovery providers whose cold cache left the registry empty
	 * (#10048); this retracts the ones discovery resolved and surfaces any that
	 * stayed unknown. Uses {@link ModelRegistry.awaitInitialBackgroundRefresh}
	 * because the CLI starts that refresh right after the session is built, so an
	 * in-flight snapshot taken in the constructor would always miss it.
	 */
	async #revalidateFallbackChainsAfterModelDiscovery(): Promise<void> {
		if (this.#isDisposed || !this.#recovery.hasPendingDiscoveryDeferredFallbackValidation()) return;
		await this.#modelRegistry.awaitInitialBackgroundRefresh(this.#modelDiscoveryAbortController.signal);
		if (this.#isDisposed) return;
		if (this.#recovery.revalidateRetryFallbackChainsAfterDiscovery()) {
			this.#emit({ type: "config_warnings_changed" });
		}
	}

	/**
	 * Move registry warnings produced by the initial background discovery into
	 * {@link configWarnings} so the interactive header shows them. Startup drains
	 * the registry before discovery runs, so a discovery-time warning (an
	 * env-redirected built-in provider failing) would otherwise only be logged.
	 */
	async #surfaceModelRegistryWarningsAfterDiscovery(): Promise<void> {
		if (this.#isDisposed || typeof this.#modelRegistry.awaitInitialBackgroundRefresh !== "function") return;
		await this.#modelRegistry.awaitInitialBackgroundRefresh(this.#modelDiscoveryAbortController.signal);
		if (this.#isDisposed) return;
		const warnings = this.#modelRegistry.drainConfigWarnings();
		if (warnings.length === 0) return;
		this.configWarnings.push(...warnings);
		this.#emit({ type: "config_warnings_changed" });
	}

	/**
	 * Rebind the active model to its refreshed registry entry once the initial
	 * background discovery settles.
	 *
	 * Startup resolves the active model from the pre-discovery catalog snapshot
	 * (`main.ts` fires `refreshInBackground` only after the session is built), so
	 * a discovery-backed provider that re-clamps or splits a selector after the
	 * fact leaves the live model holding stale metadata. GitHub Copilot caps a
	 * tiered base selector (e.g. `github-copilot/gpt-5.6-sol`) to its default-tier
	 * context window and synthesizes a separate `-1m` sibling only during live
	 * discovery; the bundled base entry still carries the full long-context
	 * window, so a fresh session runs with the 1.05M window that contradicts the
	 * 400K catalog value until the user re-selects the same model. Re-look-up the
	 * active selector post-discovery and, when its window, price class or pass speeds changed, fold
	 * the refreshed spec into the live model. Same selector, so this is a metadata
	 * refresh with no provider-session reset; reconcile model-dependent tools and
	 * the head before `model_changed` notifies the status line and RPC
	 * subscribers. Issue #10488.
	 */
	async #rebindActiveModelAfterModelDiscovery(): Promise<void> {
		const boundAtStartup = this.model;
		if (this.#isDisposed || !boundAtStartup) return;
		if (typeof this.#modelRegistry.awaitInitialBackgroundRefresh !== "function") return;
		await this.#modelRegistry.awaitInitialBackgroundRefresh(this.#modelDiscoveryAbortController.signal);
		if (this.#isDisposed) return;
		// Only silently re-metadata the startup-bound selector: bail if the user
		// switched models while discovery was in flight.
		const current = this.model;
		if (!current || !routedModelsAreEqual(current, boundAtStartup)) return;
		await this.#rebindDiscoveredModel(current);
	}

	async #rebindDiscoveredModel(current: Model): Promise<void> {
		const found = this.#modelRegistry.find(current.provider, current.id);
		const speedsChanged =
			current.provider === "stencil" &&
			(["priority", "ultrafast"] as const).some(
				tier => !!current.serviceTiers?.includes(tier) !== !!found?.serviceTiers?.includes(tier),
			);
		// If discovery delisted the bound row, it no longer offers any pass speeds.
		const refreshed = found
			? this.#modelRegistry.fitContextWindow(withUpstreamPinOf(found, current), this.settings)
			: speedsChanged
				? { ...current, serviceTiers: [] }
				: undefined;
		if (!refreshed) return;
		if (
			!speedsChanged &&
			refreshed.contextWindow === current.contextWindow &&
			refreshed.pricingStatus === current.pricingStatus
		) {
			return;
		}
		this.agent.setModel(refreshed);
		await this.#reconcileModelDependentState();
		if (this.#isDisposed) return;
		this.#emit({ type: "model_changed" });
	}

	/**
	 * Toggle the advisor setting and start/stop the runtime accordingly.
	 *
	 * @returns true when the advisor is actively running after the call.
	 */
	toggleAdvisorEnabled(): boolean {
		return this.#advisors.toggleAdvisorEnabled();
	}

	/**
	 * Replace the live advisor roster from an edited `WATCHDOG.yml` (the `/advisor
	 * configure` save path). Swaps the configs + shared baseline, then rebuilds the
	 * runtimes in place so the change applies without a restart. When the advisor is
	 * disabled the new configs are simply stored for the next enable.
	 *
	 * @returns the number of advisors active after the rebuild.
	 */
	applyAdvisorConfigs(
		advisors: AdvisorConfig[],
		sharedInstructions: string | undefined,
		sharedMaxNotesPerUpdate?: number,
	): number {
		return this.#advisors.applyAdvisorConfigs(advisors, sharedInstructions, sharedMaxNotesPerUpdate);
	}

	/** Reload the advisor roster and its imported instructions from disk. */
	reloadAdvisorConfigs(): Promise<{ count: number; warnings: string[] }> {
		return this.#advisors.reloadConfigs();
	}

	/**
	 * Refresh the project context prompt advisor sessions run against after
	 * context files change on `/reload keep`. Rebuilds live advisor runtimes so
	 * they stop evaluating turns against stale `AGENTS.md` instructions.
	 */
	setAdvisorContextPrompt(contextPrompt: string | undefined): void {
		this.#advisors.setContextPrompt(contextPrompt);
	}

	/**
	 * Refresh the memory backend instructions advisor sessions run against.
	 * Store-only: live advisors pick the new value up at their next runtime
	 * build (compaction, reset, toggle) — see `SessionAdvisors#setMemoryPrompt`.
	 */
	setAdvisorMemoryPrompt(memoryPrompt: string | undefined): void {
		this.#advisors.setMemoryPrompt(this.#currentAdvisorMemory(memoryPrompt));
	}

	/** `memoryPrompt` while the published memory is current; advisors get no memory from a stale render. */
	#currentAdvisorMemory(memoryPrompt: string | undefined): string | undefined {
		return isPublishedMemoryCurrent(this, this.#tools.memoryPublication) ? memoryPrompt : undefined;
	}

	/**
	 * Whether the advisor setting is enabled for this session.
	 */
	isAdvisorEnabled(): boolean {
		return this.#advisors.isAdvisorEnabled();
	}

	/**
	 * Whether a live advisor agent is attached to this session. True only when
	 * `advisor.enabled` is set for this session (subagents opt in per agent via
	 * frontmatter `advisor` / `task.agentAdvisor`) AND a model resolved for the
	 * `advisor` role — i.e. the actual runtime exists, not merely the setting.
	 * Drives the status-line badge and `/dump advisor`.
	 */
	isAdvisorActive(): boolean {
		return this.#advisors.isAdvisorActive();
	}

	/**
	 * The names of the tools available to advisors this session (the pool a
	 * `/advisor configure` editor lists). The advisor is a full agent, so this is the
	 * full built tool set; a tool whose optional factory returns null (e.g. lsp with
	 * no servers) is absent.
	 */
	getAdvisorAvailableToolNames(): string[] {
		return this.#advisors.getAdvisorAvailableToolNames();
	}

	/**
	 * The live advisor `Agent`, or `undefined` when no advisor runtime is
	 * attached. Surfaced for diagnostics (`/dump advisor` already serializes
	 * its transcript via {@link formatAdvisorHistoryAsText}) and so callers can
	 * verify the advisor inherits the session's provider-shaping options
	 * (`streamFn`, `promptCacheKey`, `providerSessionState`, ...).
	 */
	getAdvisorAgent(): Agent | undefined {
		return this.#advisors.getAdvisorAgent();
	}

	/** WATCHDOG.yml problems from startup discovery; shown by the UI once it is ready. */
	getAdvisorConfigWarnings(): readonly string[] {
		return this.#advisors.configWarnings;
	}

	/**
	 * Lightweight advisor status for the status line: returns just the configured
	 * flag and per-advisor name/status without computing token/cost breakdowns.
	 * Avoids re-tokenizing the advisor transcript on every render frame.
	 */
	getAdvisorStatusOverview(): { configured: boolean; advisors: AdvisorStatusOverviewEntry[] } {
		return this.#advisors.getAdvisorStatusOverview();
	}

	/** Return cumulative cost recorded for the current session's advisor activity. */
	getAdvisorCost(): number {
		return this.#advisors.getAdvisorCost();
	}

	/**
	 * Begin backfilling advisor spend recorded before this resume, off the
	 * critical path. A large transcript would otherwise block startup while
	 * the file is streamed; the status-line total hydrates once the scan
	 * settles.
	 */
	beginInitialAdvisorCostRestore(): void {
		let stale = false;
		const unregisterSessionChange = this.registerSessionChangeCallback(() => {
			stale = true;
		});
		const snapshot = this.#advisors.beginCostRestoreSnapshot();
		const providersBySlug = new Map<string, Set<string>>();
		this.#advisorCostRestore = loadAdvisorTranscriptCosts(this.sessionFile, {
			beforeSnapshot: snapshot.ready,
			onSnapshot: snapshot.release,
			shouldContinue: () => !stale && !this.isDisposed,
			providersBySlug,
		})
			.then(costs => {
				if (stale || this.isDisposed) return;
				this.restoreInitialAdvisorCosts(costs, snapshot.costsAtSnapshot, providersBySlug);
				this.#emit({ type: "advisor_cost_changed" });
			})
			.catch(err => logger.debug("advisor cost restore failed", { err: String(err) }))
			.finally(() => {
				snapshot.release();
				unregisterSessionChange();
			});
	}

	/** Resolves once {@link beginInitialAdvisorCostRestore}'s scan has settled. */
	get advisorCostRestore(): Promise<void> {
		return this.#advisorCostRestore;
	}

	/**
	 * Restore persisted advisor spend plus the process-local delta billed after
	 * `costsAtSnapshot`. The recorder barrier fixes every transcript's byte length
	 * after capturing that baseline, so a turn completed while the scan runs is added
	 * exactly once.
	 */
	restoreInitialAdvisorCosts(
		costs: ReadonlyMap<string, number>,
		costsAtSnapshot: ReadonlyMap<string, number> = new Map(),
		providersBySlug?: ReadonlyMap<string, ReadonlySet<string>>,
	): void {
		this.#advisors.restoreInitialCost(costs, costsAtSnapshot, providersBySlug);
	}
	/** Return whether any active or configured advisor is running on an OAuth/subscription model. */
	isAdvisorUsingSubscription(): boolean {
		return this.#advisors.isUsingSubscription();
	}
	/**
	 * Return structured advisor stats for the status command and TUI panel.
	 */
	getAdvisorStats(): AdvisorStats {
		return this.#advisors.getAdvisorStats();
	}

	/**
	 * Format a concise advisor status line for ACP/text output.
	 */
	formatAdvisorStatus(): string {
		return this.#advisors.formatAdvisorStatus();
	}

	/**
	 * Format the advisor agent's own transcript (its system prompt, config,
	 * tools, and the markdown deltas it received plus its thinking/advise/read
	 * calls) as plain text — the advisor-side equivalent of
	 * {@link formatSessionAsText}. Returns null when no advisor is active.
	 */
	formatAdvisorHistoryAsText(options?: { compact?: boolean }): string | null {
		return this.#advisors.formatAdvisorHistoryAsText(options);
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this.#extensionRunner?.hasHandlers(eventType) ?? false;
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner | undefined {
		return this.#extensionRunner;
	}

	/**
	 * Consume any pending Anthropic fallback credit handle for the next retry turn.
	 */
	consumeActiveFallbackCreditRedemption(targetModel?: Model): AnthropicFallbackCreditHandle | undefined {
		return this.#recovery.consumeActiveFallbackCreditRedemption(targetModel);
	}

	/** Whether requests to `model` leave other models' reasoning out of their input. */
	omitsDemotedReasoning(model: Model): boolean {
		return this.#recovery.omitsDemotedReasoning(model);
	}
}
