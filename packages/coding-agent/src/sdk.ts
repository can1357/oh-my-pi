import * as path from "node:path";
import { ChangeJournal } from "./commit/selective/journal";
import { createCommitPrelude } from "./commit/selective/prelude-definition";
import { cfgDisasmBackend } from "./disasm/active";
import { createDsmPrelude, releaseDsmReferences } from "./disasm/prelude-definition";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentOptions,
	type AgentTelemetryConfig,
	type AgentTool,
	type AgentToolResult,
	filterProviderReplayMessages,
	resolveTelemetry,
	type StreamFn,
	ThinkingLevel,
	telemetrySessionId,
	wireModelKey,
} from "@oh-my-pi/pi-agent-core";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type {
	AssistantMessageEventStream,
	Context,
	CredentialDisabledEvent,
	Message,
	Model,
	ModelUsageHealth,
	ProviderSessionState,
	ServiceTier,
	ServiceTierByFamily,
	SimpleStreamOptions,
	TextContent,
	ToolCall,
} from "@oh-my-pi/pi-ai";
import { getCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { resolveApiKeyOnce, withRequestServiceTier } from "@oh-my-pi/pi-ai/auth-retry";
import type { Dialect } from "@oh-my-pi/pi-ai/dialect";
import { isJudgmentApi } from "@oh-my-pi/pi-ai/judgment";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { anthropicHostRunsTool } from "@oh-my-pi/pi-ai/providers/anthropic";
import { prewarmModelConnection } from "@oh-my-pi/pi-ai/providers/connection-prewarm";
import { isOpenAICodexWebSocketPreferred } from "@oh-my-pi/pi-ai/providers/openai-codex-transport";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { serviceTierFamily } from "@oh-my-pi/pi-ai/types";
import { syncOpenAIResponsesHistoryTexts } from "@oh-my-pi/pi-ai/utils";
import { markSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import {
	isRefusedTextToolCall,
	textToolCallRefusal,
	writesToolCallsAsText,
} from "@oh-my-pi/pi-ai/utils/stream-markup-healing";
import { FALLBACK_DIALECT, preferredDialect } from "@oh-my-pi/pi-catalog/identity";
import { $env, isBunTestRuntime, isInteractiveHost } from "@oh-my-pi/pi-utils/env";
import { getAgentDir, getHistoryDbPath, getModelDbPath, getProjectDir } from "@oh-my-pi/pi-utils/dirs";
import * as logger from "@oh-my-pi/pi-utils/logger";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { isProjectTrusted } from "@oh-my-pi/pi-utils/project-trust";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { DEFAULT_FRAME_DATA_BYTES_BUDGET, frameDataBytesBudget } from "@oh-my-pi/snapcompact";
import { discoverAdvisorConfigs } from "./advisor/config";
import { cfgAdvisorEnabled } from "./advisor/settings";
import {
	discoverWatchdogFiles,
	formatActiveRepoWatchdogPrompt,
	formatAdvisorContextPrompt,
	formatAdvisorMemoryPrompt,
} from "./advisor/watchdog";
import { AsyncJobManager, type AsyncJobManagerApi } from "./async";
import { AutoLearnController, buildAutoLearnInstructions } from "./autolearn/controller";
import { createAutoresearchExtension } from "./autoresearch";
import { loadCapability, reset as resetCapabilities } from "./capability";
import {
	MAIN_AGENT_RULE_NAME,
	type Rule,
	ruleCapability,
	setActiveRules,
	SUB_AGENT_RULE_NAME,
} from "./capability/rule";
import { bucketRules } from "./capability/rule-buckets";
import type { EffectiveExtensionRoots } from "./capability/types";
import { type OAuthAccountPools, SessionAccountPoolScope } from "./config/account-pools";
import { shouldInlineToolDescriptors } from "./config/inline-tool-descriptors-mode";
import { type HydrateStartupModelCaches, isAuthenticated, kNoAuth, ModelRegistry } from "./config/model-registry";
import { usableProviderRegistrations } from "./config/provider-trial";
import {
	disabledProviderIds,
	formatModelString,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	getStartupModelRoleSelector,
	isLiteralModelId,
	modelSelectorProviderHint,
	parseModelPattern,
	pickDefaultAvailableModel,
	providerModelHint,
	resolveAllowedModels,
	resolveCliModel,
	resolveConfiguredModelPatterns,
	type ResolvedModelRoleValue,
	resolveModelRoleValue,
	resolveModelScope,
	resolveSessionCliModel,
	resolveSessionModelSelector,
	selectorThinkingLevel,
	sessionModelDiscoveryProviders,
	tryResolveStartupModelRole,
} from "./config/model-resolver";
import {
	formatModelSelectorValue,
	MAX_THINKING_SUFFIX_OPTIONS,
	parseModelString,
	splitThinkingSuffix,
} from "./config/model-selector";
import { loadPromptTemplates as loadPromptTemplatesInternal, type PromptTemplate } from "./config/prompt-templates";
import { bindEffects, combine } from "./config/registry";
import {
	MODEL_SPEED_TIERS,
	type ModelSpeed,
	realizesServiceTierSetting,
	serviceTierSettingToTier,
} from "./config/service-tier";
import { Settings } from "./config/settings";
import type { CursorMcpResourceAdapter } from "./cursor";
import type * as CursorBridgeTools from "./cursor-bridge-tools";
import { daemonMutex } from "./daemon/modules/mutex";
import "./discovery";
import { LiveImageUrlService } from "./blob-broker/live-service";
import { resolveProviderFileCredential } from "./blob-broker/provider-file-credential";
import { wrapStreamFnWithBlobUrlFallback } from "./blob-broker/stream-fallback";
import { initializeWithSettings } from "./discovery";
import { clearPluginRootsAndCaches } from "./discovery/helpers";
import { setInvocationConfiguredExtensions, withOmpExtensionRootScope } from "./discovery/omp-extension-roots";
import { disposeVmContextsByOwner } from "./eval/js/context-manager";
import { getEnabledEvalPreludes, type EvalPreludeDefinition } from "./eval/preludes";
import { disposeAllKernelSessions, disposeKernelSessionsByOwner } from "./eval/py/executor";
import { defaultEvalSessionId } from "./eval/session-id";
import type { EditMode } from "./tools/details/edit";
import {
	type CustomCommandsLoadResult,
	type LoadedCustomCommand,
	loadCustomCommands as loadCustomCommandsInternal,
} from "./extensibility/custom-commands";
import { createAnnotationsAPI } from "./extensibility/custom-commands/bundled/annotate/api";
import { discoverCustomToolPaths, loadCustomTools, type ToolPathWithSource } from "./extensibility/custom-tools";
import type {
	CustomTool,
	CustomToolContext,
	CustomToolSessionEvent,
	LoadedCustomTool,
} from "./extensibility/custom-tools/types";
import {
	bindPreparedExtensions,
	discoverAndLoadExtensions,
	discoverExtensionPaths,
	EXTENSION_HANDLER_TIMEOUT_MS,
	type ExtensionAgentIdentity,
	type Extension,
	type ExtensionContext,
	type ExtensionFactory,
	ExtensionRunner,
	ExtensionToolWrapper,
	type ExtensionUIContext,
	extensionToolSourceInfo,
	type LoadExtensionsResult,
	loadExtensionFromFactory,
	loadExtensions,
	type PreparedExtension,
	type RegisteredTool,
	type ToolDefinition,
	wrapRegisteredTools,
} from "./extensibility/extensions";
import { importExtensionModule } from "./extensibility/extensions/loader";
import { formatExtensionLoadNotifications } from "./extensibility/extensions/load-errors";
import type { UserWaitTracker } from "./extensibility/extensions/user-wait";
import {
	discoverSessionExtensionPaths,
	type ExtensionDiscoveryOptions,
	loadSessionExtensions,
} from "./extensibility/extensions/session-discovery";
import { recordStartupVerdicts } from "./extensibility/extensions/startup-deferral";
import {
	createSkillDescriptionCompressor,
	openSessionSkillDescriptionStore,
	type SkillDescriptionStore,
	sharedSkillDescriptionStore,
} from "./extensibility/skill-descriptions";
import { resolvePath } from "./extensibility/utils";
import {
	type LoadSkillsOptions,
	loadSkillPath,
	loadSkills as loadSkillsInternal,
	type Skill,
	type SkillWarning,
	setActiveSkills,
	withExplicitSkills,
} from "./extensibility/skills";
import { type FileSlashCommand, loadSlashCommands as loadSlashCommandsInternal } from "./extensibility/slash-commands";
import type { HindsightSessionStateApi } from "./hindsight/state";
import { LocalProtocolHandler, type LocalProtocolOptions } from "./internal-urls";
import { onJudgeRejection } from "./judgment";
import { holdSharedLsp } from "./lsp/client";
import { trackPerfSession } from "./perf/sampler";
import { holdSharedMcp } from "./mcp/host/access";
import { LSP_STARTUP_EVENT_CHANNEL, type LspStartupEvent } from "./lsp/startup-events";
import {
	deduplicateMCPToolsByName,
	discoverAndLoadMCPTools,
	getMCPToolOriginKey,
	type MCPLoadResult,
	MCPManager,
	type MCPManagerApi,
	type MCPToolScope,
	type MCPToolsLoadResult,
	reconnectMCPServers,
	resolveMCPTransformContext,
	shouldFilterBrowserMCPForPrelude,
} from "./mcp";
import { elicitHandler } from "./mcp/elicitation";
import { parseMCPToolName } from "./tools/details/mcp";
import { isEvalNamespaceTool, MCPEvalNamespaceCatalog } from "./mcp/eval-namespaces";
import { namespacedMCPToolNames } from "./mcp/namespaces";
import { mapPromptArguments, missingRequiredPromptArguments } from "./mcp/prompt-args";
import { scopeMCPManager } from "./mcp/server-scope";
import { MCP_CONNECTION_STATUS_EVENT_CHANNEL, type McpConnectionStatusEvent } from "./mcp/startup-events";
import { resolveMCPToolAlias } from "./mcp/tool-bridge";
import { createSessionMemoryRuntimeContext, resolveMemoryBackend } from "./memory-backend";
import { cfgMemoryBackend } from "./memory-backend/settings";
import { MEMORY_BACKEND_TOOL_NAMES } from "./memory-backend/tool-names";
import type { MnemopiSessionStateApi } from "./mnemopi/state";
import autolearnCaptureRefused from "./prompts/system/autolearn-capture-refused.md" with { type: "text" };
import mcpToolCommandGuidanceTemplate from "./prompts/system/mcp-tool-command-guidance.md" with { type: "text" };
import lateDiagnosticTemplate from "./prompts/tools/lsp-late-diagnostic.md" with { type: "text" };
import { AgentIdOwnedError, AgentLifecycleManager, freeAgentIdForSpawn } from "./registry/agent-lifecycle";
import { IrcBus } from "./irc/bus";
import {
	type AgentKind,
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
} from "./registry/agent-registry";
import {
	deobfuscateToolArguments,
	type NamedSecretEntry,
	obfuscateMessages,
	obfuscateProviderContext,
	obfuscateToolResult,
	obfuscateToolArguments,
	redactToolResult,
	type SecretObfuscator,
	type ToolDetailsRedaction,
} from "./secrets";
import {
	AgentSession,
	CollabReplicaTurnError,
	type InitialRetryFallbackState,
	MCP_DISCOVERY_TURN_WAIT_MS,
	type PlanYolo,
	type Prewalk,
} from "./session/agent-session";
import type { InheritedContext } from "./session/agent-session-handle";
import type { AgentSessionDisposeOptions } from "./session/agent-session-types";
import { isLegacyImageDescription } from "./session/queued-messages";
import type { AdvisorToolFactory } from "./session/session-advisors";
import {
	createAuthStorageSettingsSync,
	discoverSessionAuthStorage as discoverAuthStorage,
} from "./session/auth-broker-config";
import type { AuthStorage } from "./session/auth-storage";
import { CostCapError, type CostGateApi, guardStreamFn } from "./session/cost-gate";
import {
	CREDENTIAL_DISABLED_NOTICE_SOURCE,
	formatCredentialDisabledNotice,
} from "./session/credential-disabled-notice";
import { createSessionDateCwdReminderJournal, DateCwdReminderInjector } from "./session/date-cwd-reminder";
import { SentImages } from "./session/sent-images";
import { createInterruptedToolResults, createInterruptedTurnAbortMessage } from "./session/exit-diagnostics";
import { findInlineSloppyEdit, recoverInlineSloppyEdit } from "./session/inline-edit-recovery";
import { PersistentThinking } from "./session/persistent-thinking";
import {
	type CustomMessage,
	convertToLlm,
	LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
	replaceLlmImagesWithText,
	USER_INTERRUPT_LABEL,
	wrapSteeringForModel,
} from "./session/messages";
import {
	capArchiveFrameBytes,
	countImageBlocks,
	clampProviderContextImageBytes,
	clampProviderContextImages,
	dropUnreadableContextImages,
} from "./session/provider-image-budget";
import { clampProviderContextAudio } from "./session/provider-audio-budget";
import { loadProviderMedia } from "./session/provider-media";
import {
	expandDefaultRetryFallbackChains,
	findRetryFallbackCandidates,
	getRetryFallbackRevertPolicy,
	installRetryFallbackRole,
	parseRetryFallbackSelector,
	type RetryFallbackResolutionContext,
	resolveRetryFallbackChainKey,
} from "./session/retry-fallback-chains";
import { describeUsageFallback, earliestUsageReset } from "./session/retry-fallback-reason";
import { kUsageLimitRequestProvider } from "./session/turn-recovery";
import { getReadableCompactionEntry, getRestorableSessionModels } from "./session/session-context";
import { type SavedThinkingSelection, savedThinkingSelection, savedUserLevel } from "./session/model-controls";
import { completionRecord, journalCompletion } from "./session/model-usage-journal";
import { extractSessionInit, SessionManager } from "./session/session-manager";
import { customSessionStorage } from "./session/session-storage";
import { cfgOffline } from "./config/auxiliary-model-policy";
import { SHAPE_RULE } from "./spotlight/shape";
import { buildCallContext } from "./spotlight/context";
import { type CalledToolShaper, shapeCalledTool } from "./spotlight";
import {
	accessDeniedNotice,
	NO_CREDENTIAL_NOTICE,
	SPOTLIGHT_INTENT_DESCRIPTION,
	SPOTLIGHT_INTENT_GUIDANCE,
	SPOTLIGHT_NOTICE_SOURCE,
	startSpotlightExperiment,
} from "./spotlight/session";
import {
	collectMountedMCPToolRoutes,
	projectMountedMCPToolCommandGuidance,
	type SettingsGatedToolDelta,
	type SkillVisibilitySnapshot,
	type SystemPromptRebuilder,
	standbyTools,
} from "./session/session-tools";
import { anthropicSlowModeHasNoSiblingHeadroom } from "./session/anthropic-slow-mode";
import {
	CacheWarmer,
	type CacheWarmingMode,
	capCacheWarmingMode,
	resolveBridgeCompactionThreshold,
} from "./session/cache-warmer";
import { SessionModelRestoreError } from "./session/model-restore-error";
import { resolvePrewalkTarget } from "./session/prewalk-target";
import { createSettingsAwareStreamFn } from "./session/settings-stream-fn";
import { SettingsToolCallLoopGuard } from "./session/settings-tool-call-loop-guard";
import { SnapcompactInlineTransformer } from "./session/snapcompact-inline";
import { createSnapcompactSavingsRecorder } from "./session/snapcompact-savings-journal";
import { createSpeculativeToolExecutionConfig } from "./speculation/host";
import { closeAllConnections } from "./ssh/connection-manager";
import {
	type BuildSystemPromptResult,
	buildSystemPrompt as buildSystemPromptInternal,
	composeAppendPrompt,
	loadDiscoveredAppendSystemPrompt,
	loadProjectContextFiles as loadContextFilesInternal,
	loadSystemPromptTemplateFile,
	type PromptFiles,
	projectSystemPromptToolMetadata,
	withoutAgentsMd,
} from "./system-prompt";
import { expandAtImports } from "./discovery/at-imports";
import type { AgentDefinition } from "./task/types";
import { refreshAgentDiscovery } from "./task";
import { modelGrantAdvertisementNeedsCatalog } from "./task/model-approval";
import { AgentOutputManager } from "./task/output-manager";
import { PromptCacheFanout, type PromptCacheFanoutMember, sendWithPromptCacheHead } from "./task/prompt-cache-fanout";
import { wrapStreamFnWithProviderConcurrency } from "./task/provider-concurrency";
import { sessionDelegationBias } from "./task/prompt-policy";
import { spawnRootSessionId } from "./task/root-session";
import { isScoutSpawnable } from "./task/spawn-policy";
import { isMainThread } from "./thread/identity";
import type { StructuredSubagentSchemaMode } from "./task/task-details";
import {
	AUTO_THINKING,
	automaticThinkingLevel,
	concreteThinkingLevel,
	namedThinkingLevel,
	newSessionThinkingLevel,
	parseConfiguredThinkingLevel,
	resolveConfiguredThinkingLevel,
	shouldDisableReasoning,
	type ThinkingLevelCeiling,
	toReasoningEffort,
} from "./thinking/levels";
import { type ConfiguredThinkingLevel } from "./utils/render-utils";
import { EditTool } from "./edit";
import { getEditStore } from "./edit/store";
import { discoverStartupLspServers, type LspStartupServerInfo, warmupLspServers } from "./lsp/servers";
import { TaskTool } from "./task";
import { WebSearchTool } from "./web/search";
import { BashTool } from "./tools/bash";
import { releaseComputerSessionsForOwner } from "./tools/computer/owner-state";
import { defaultLoadModeForToolName } from "./tools/essential-tools";
import { EvalTool } from "./tools/eval";
import { GlobTool } from "./tools/glob";
import { GrepTool } from "./tools/grep";
import { ReadTool } from "./tools/read";
import { createSideTernTool } from "./tools/side-tern";
import {
	BUILTIN_TOOLS,
	createTools,
	createToolCommandState,
	type DeferredDiagnosticsEntry,
	HIDDEN_TOOLS,
	isBuiltinTaskPlanned,
	resolveBuiltinToolPlan,
	SETTINGS_GATED_BUILTIN_TOOL_NAMES,
	type Tool,
	type ToolSession,
} from "./tools/registry";
import { SPECIAL_TOOL_NAMES, specialToolApplies } from "./tools/special-tools";
import {
	isMountableAsToolCommand,
	listToolCommands,
	listUngroupedToolCommands,
	planToolCommandPromptDocs,
	renderToolCommandPromptDocs,
	resolveMountedToolCommandExecutable,
	toolCommandEntries,
	toolCommandHostAvailable,
} from "./tools/tool-commands";
import { ToolConversationState } from "./tools/tool-state";
import { WriteTool } from "./tools/write";
import {
	createModelJobCaptionWriter,
	createModelJobWidgetAuthor,
	type JobCaptionWriter,
	type JobWidgetAuthor,
	JobWidgets,
	type ModelJobWidgetAuthorOptions,
	resolveToolCallIntent,
} from "./job-widgets";
import { createBrowserPrelude } from "./tools/browser/host-prelude";
import { isMCPToolName, normalizeToolNames, presentationOrder } from "./tools/builtin-names";
import { createRatchetPrelude } from "./ratchet/prelude-definition";
import { createArchivePrelude } from "./archive/prelude-definition";
import { ToolContextStore, type ToolSecretBoundary } from "./tools/context";
import { isIrcEnabled } from "./irc/messaging";
import { imageGenTool } from "./tools/image-gen";
import { isFindEnabled } from "./tools/jfind";
import { wrapToolWithMetaNotice } from "./tools/output-meta";
import { isFilesystemSourcePath } from "./tools/path-utils";
import { isAutoQaEnabled } from "./tools/report-tool-issue";
import { queueResolveHandler } from "./tools/resolve";
import { ttsTool } from "./tools/tts";
import type { ActiveRepoContext } from "./modes/view-model/status-line/host";
import { resolveActiveRepoContext } from "./utils/active-repo-context";
import { EventBus, emitSubagentFrame } from "./utils/event-bus";
import { normalizeProviderContextImagesForModel } from "./utils/image-loading";
import { ImageDescriptions, shouldDescribeImagesForTextModel } from "./utils/image-vision-fallback";
import { formatLocalCalendarDate } from "./utils/local-date";
import { persistSessionMediaFile } from "./utils/media-file";
import { normalizePromptPath } from "./utils/prompt-path";
import { buildNamedToolChoice } from "./utils/tool-choice";
import { VibeSessionRegistry } from "./vibe/runtime";
import { registerLocalInferenceApi } from "./tiny/local-inference-api";
import { shutdownTinyTitleClient } from "./tiny/title-client";
import { buildWorkspaceTree, type WorkspaceTree } from "./workspace-tree";

import {
	cfgArchiveEnabled,
	cfgAsyncMaxJobs,
	cfgAsyncPrintWake,
	cfgCommitEnabled,
	cfgAsyncWidgets,
	cfgComputerEnabled,
	cfgRatchetEnabled,
	cfgGenerateImageEnabled,
	cfgSecurityEnabled,
	cfgSpeechgenEnabled,
	cfgToolsAbortOnFabricatedResult,
	cfgToolsIntentTracing,
	cfgToolsMaxTimeout,
	cfgToolsCommands,
	cfgToolsCommandDocs,
	cfgToolsCommandInline,
	cfgSessionToolGates,
} from "./tools/settings";
import { cfgToolsFormat } from "./session/context-settings";
import { textToolCallsAllowed } from "./session/text-tool-call-consent";
import { cfgAutolearnEnabled, cfgAutolearnMaxTurns } from "./autolearn/settings";
import { cfgBrowserEnabled } from "./tools/browser/settings";
import {
	cfgDefaultThinkingLevel,
	cfgIncludeModelInPrompt,
	cfgIncludeWorkspaceTree,
	cfgInlineToolDescriptors,
	cfgPersonality,
	cfgProvidersCacheWarming,
	cfgProvidersCacheWarmingCompactPercent,
	cfgProvidersCacheWarmingCompactTokens,
	cfgProvidersCacheWarmingStrategy,
	cfgRetryFallbackChains,
	cfgRetryModelFallback,
	cfgRetryUsageAwareFallback,
	cfgRetryUsageReservePct,
	cfgRetryUsageReservePolicy,
	cfgSampling,
	cfgSkillful,
	cfgThinkingBudgets,
	cfgTiers,
	configuredCacheRetention,
	systemPromptTemplatePatterns,
} from "./session/settings";
import {
	type CompiledModelInstruction,
	loadModelInstructions,
	type ModelInstruction,
	resolveModelInstructions,
} from "./session/model-instructions";
import { cfgInterruptMode } from "./modes/settings";
import { cfgFollowUpMode } from "./modes/settings";
import { cfgSteeringMode } from "./modes/settings";
import { cfgGitChildRepoDiscovery } from "./modes/settings";
import {
	cfgCommandsEnableClaudeProject,
	cfgCommandsEnableOpencodeProject,
	cfgDisabledExtensions,
	cfgExtensions,
	cfgSkills,
	type SkillsSettings,
} from "./extensibility/settings";
import { cfgTtsr } from "./export/ttsr-settings";
import {
	cfgDisabledProviders,
	cfgEnabledModels,
	cfgModelRoles,
	type SessionModelPreset,
} from "./config/model-settings";
import {
	sameSessionModelPreset,
	sessionModelPresetThinkingLevel,
	startupSessionModelPreset,
} from "./config/model-presets";
import { cfgEditRecoverInlineEdits } from "./edit/settings";
import { cfgGoalEnabled } from "./goals/settings";
import {
	cfgImagesEvictionStep,
	cfgImagesNoAutoResize,
	cfgImagesBlockImages,
	cfgStartupQuiet,
	cfgTuiReactions,
	cfgTuiAutoGraph,
	cfgTuiRenderMermaid,
	cfgTuiRenderEmbeds,
	cfgTuiRenderSvg,
} from "./modes/settings";
import { cfgLspEnabled, cfgLspLazy, cfgLspShared, cfgOperatorLspSources } from "./lsp/settings";
import {
	cfgMcpAllowedServers,
	cfgMcpEnableProjectConfig,
	cfgMcpEvalNamespaces,
	cfgMcpNamespaceThreshold,
	cfgMcpNotificationDebounceMs,
	cfgMcpNotifications,
	cfgMcpIdleStopMinutes,
	cfgMcpShared,
	cfgMcpStartupTimeoutMs,
} from "./mcp/settings";
import { maskAssistantMessage, obfuscateProviderError, obfuscateProviderStream } from "./secrets/provider-stream";
import { SessionSecrets } from "./secrets/session-secrets";
import { cfgSecretsEnabled, isSecretsPasteEnabled, isSecretsScannerEnabled } from "./secrets/settings";
import { SecretWireNumbers, SecretWireRequest } from "./secrets/wire-aliases";
import {
	cfgSnapcompactShape,
	cfgSnapcompactSystemPrompt,
	cfgSnapcompactToolResults,
	cfgWorkspaceAdditionalDirectories,
} from "./session/context-settings";
import {
	cfgTaskBatch,
	cfgTaskCrossInstance,
	cfgTaskDisabledAgents,
	cfgTaskEager,
	cfgTaskPendingJobs,
	cfgTaskPromptCacheFanout,
	ovnfsCommand,
} from "./task/settings";

const NON_DEOBFUSCATED_TOOLS = new Set(["task", "ask", "report_issue"]);

/**
 * Security settings: each change applies at once, as a forced head fold, whatever the prompt cache
 * holds (see the session's listener).
 */
const cfgSecuritySettings = combine({
	security: cfgSecurityEnabled,
	secrets: cfgSecretsEnabled,
});

/** Agent-level tool-call switches, snapshotted by the agent loop per prompt run. */
const cfgToolCallSwitches = combine({
	intentTracing: cfgToolsIntentTracing,
	abortOnFabricatedResult: cfgToolsAbortOnFabricatedResult,
});

/**
 * Whether tool calls carry {@link INTENT_FIELD}: an explicit `tools.intentTracing` (any settings layer
 * or `PI_INTENT_TRACING`) wins; unset, it follows {@link isInteractiveHost} — on in the interactive TUI
 * and its subagents, whose transcript and task progress show intents, off in print, RPC, ACP, and SDK
 * processes, where the field only costs tokens.
 */
function intentTracingActive(settings: Settings): boolean {
	return cfgToolsIntentTracing.isConfigured(settings) ? cfgToolsIntentTracing.get(settings) : isInteractiveHost();
}

/** Settings skill and file slash-command discovery reads (provider sources gated by `disabledProviders`). */
const cfgSkillsAndCommandsDiscovery = combine({
	skills: cfgSkills,
	commandsClaudeProject: cfgCommandsEnableClaudeProject,
	commandsOpencodeProject: cfgCommandsEnableOpencodeProject,
	disabledProviders: cfgDisabledProviders,
});

/** Settings deciding which configured extension sources a session loads. */
const cfgExtensionSources = combine({ extensions: cfgExtensions, disabledExtensions: cfgDisabledExtensions });

type McpNotificationEntry = {
	serverName: string;
	uri: string;
};

type LateDiagnosticsDetails = {
	files: Array<{ path: string; summary: string; errored: boolean; messages: string[] }>;
};

function buildLateDiagnosticsBatchMessage(
	entries: DeferredDiagnosticsEntry[],
): CustomMessage<LateDiagnosticsDetails> | null {
	if (entries.length === 0) return null;
	const files = entries.map(entry => ({
		path: entry.path,
		summary: entry.summary,
		messages: entry.messages,
		errored: entry.errored,
	}));
	const details: LateDiagnosticsDetails = {
		files: files.map(file => ({
			path: file.path,
			summary: file.summary,
			errored: file.errored,
			messages: file.messages,
		})),
	};
	return {
		role: "custom",
		customType: LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
		content: prompt.render(lateDiagnosticTemplate, {
			multiple: files.length > 1,
			files,
		}),
		display: true,
		attribution: "agent",
		details,
		timestamp: Date.now(),
	};
}

function buildMcpNotificationBatchMessage(entries: McpNotificationEntry[]): AgentMessage | null {
	const resources: McpNotificationEntry[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		const key = `${entry.serverName}\0${entry.uri}`;
		if (seen.has(key)) continue;
		seen.add(key);
		resources.push(entry);
	}
	if (resources.length === 0) return null;
	const lines = [`[MCP notification] ${resources.length} resource(s) updated:`];
	for (const resource of resources) {
		lines.push(`- server="${resource.serverName}" uri=${resource.uri}`);
	}
	lines.push('Use read(path="mcp://<uri>") to inspect if relevant.');
	return {
		role: "user",
		content: [{ type: "text", text: lines.join("\n") }],
		attribution: "agent",
		timestamp: Date.now(),
	};
}

function createPendingMCPTool(name: string): Tool {
	const parsed = parseMCPToolName(name);
	const serverName = parsed?.serverName;
	const mcpToolName = parsed?.toolName ?? name;
	const label = serverName ? `${serverName}/${mcpToolName}` : name;
	const message = serverName
		? `MCP server "${serverName}" is still connecting; tool "${name}" is not yet available. Retry after the MCP connection completes.`
		: `MCP discovery is still in progress; tool "${name}" is not yet available. Retry after MCP connection completes.`;
	const tool: Tool & { mcpServerName?: string; mcpToolName?: string } = {
		name,
		label,
		description: `Pending MCP tool. ${message}`,
		parameters: {
			type: "object",
			properties: {},
			additionalProperties: true,
		},
		approval: "write",
		intent: "omit",
		mcpServerName: serverName,
		mcpToolName,
		async execute() {
			return {
				content: [{ type: "text", text: message }],
				details: { serverName, mcpToolName, isError: true },
				isError: true,
			};
		},
	};
	return tool;
}

function collectPendingMCPToolNames(explicitToolNames: readonly string[] | undefined): string[] {
	const names = new Set<string>();
	for (const name of explicitToolNames ?? []) {
		const normalized = name.toLowerCase();
		if (isMCPToolName(normalized)) names.add(normalized);
	}
	return [...names];
}

function logMCPLoadErrors(errors: MCPLoadResult["errors"]): void {
	for (const [serverName, error] of errors) {
		logger.error("MCP tool load failed", { path: `mcp:${serverName}`, error });
	}
}

// Types
export interface CreateAgentSessionOptions {
	/** Working directory for project-local discovery. Default: getProjectDir() */
	cwd?: string;
	/** Additional workspace directories beyond cwd (multi-root), absolute or cwd-relative. */
	additionalDirectories?: string[];
	/** Global config directory. Default: ~/.omp/agent */
	agentDir?: string;
	/** Spawns to allow. Default: "*" */
	spawns?: string;
	/** User-authorized model agents inherited from the parent session for nested delegation. */
	inheritedSessionAgents?: readonly AgentDefinition[];
	/** User-authorized secrets inherited by a child, never loaded from unrelated sessions. */
	inheritedNamedSecrets?: readonly NamedSecretEntry[];
	/** Child key scope for reconstructing the same keyed tokens as the parent. */
	inheritedSecretKeyDir?: string;

	/** Auth storage for credentials. Default: discoverAuthStorage(agentDir) */
	authStorage?: AuthStorage;
	/** Model registry. Default: constructed from <agentDir>/models.yml */
	modelRegistry?: ModelRegistry;
	/**
	 * Request credential resolver. Defaults to the model registry's normal
	 * session-affine resolver. Security scans use this narrow seam to keep one
	 * durable OAuth row pinned for the operation without changing ordinary
	 * provider routing.
	 */
	getApiKey?: AgentOptions["getApiKey"];
	/**
	 * Session whose stored credential affinities are copied into this session
	 * before any child credential operation: explicit pins always, automatic
	 * affinity only for providers this session's own transcript has not pinned.
	 * @internal
	 */
	credentialSourceSessionId?: string;
	/**
	 * OAuth account pools for this session: provider id → identity keys (see
	 * `AuthStorage.sessions.restrict`). A listed provider authenticates only with
	 * those accounts, never another account or an API key, and requests fail
	 * when none of them can serve. Applied after {@link credentialSourceSessionId}
	 * affinity is copied, and enforced on every key lookup through the session's
	 * model registry, whatever provider session id it carries (title generation,
	 * advisors, subagents this session spawns). A custom {@link getApiKey}
	 * bypasses it.
	 */
	oauthAccountPools?: OAuthAccountPools;

	/** Model to use. Default: from settings, else first available */
	model?: Model;
	/** Role whose alias selected {@link model} (CLI `--model pi/<role>`); retries walk that role's fallback chain. */
	modelRole?: string;
	/**
	 * Saved model preset to put the host session on (`--preset`), over the one a resumed session
	 * recorded and the configured `modelPreset` a new session starts on. Ignored for subagents and
	 * helper sessions ({@link bindProcessState} off), which keep the host settings' preset.
	 */
	modelPreset?: string;
	/**
	 * Allow an explicit {@link model} to be rebound to its same-selector registry
	 * entry after initial background discovery. The CLI enables this for models
	 * it resolved from the registry; SDK-supplied model objects default to false
	 * so caller-owned routing and limits remain authoritative.
	 */
	rebindModelAfterDiscovery?: boolean;
	/**
	 * Skip retry.fallbackChains validation while building the session; the host
	 * MUST call `session.validateRetryFallbackChains()` once its first frame is
	 * up. Validation composes the catalog slice of every provider a chain names,
	 * so interactive startup keeps it off the first-frame path.
	 */
	deferRetryFallbackValidation?: boolean;
	/** @internal Reuse catalog reads made while preparing this launch. */
	hydrateStartupModelCaches?: HydrateStartupModelCaches;
	/** @internal Interactive host starts any deferred offline catalog reads after its first live frame. */
	deferStartupModelCacheHydration?: boolean;
	/** @internal Leave speculative credential reads and MCP discovery to the interactive host's warmup. */
	deferInteractiveStartupWork?: boolean;
	/** Raw model pattern(s) (e.g. from --model CLI flag) to resolve after extensions load.
	 * Used when model lookup is deferred because extension-provided models aren't registered yet. */
	modelPattern?: string | string[];
	/**
	 * Parent model selector a subagent falls back to when its deferred patterns
	 * resolve to no model, or to one without credentials.
	 */
	modelPatternParentFallback?: string;
	/** Role name used to install retry fallbacks after deferred subagent patterns resolve. */
	modelPatternFallbackRole?: string;
	/** Validated inherited retry chain for a deferred singleton pattern; empty explicitly disables fallbacks. */
	modelPatternDefaultFallbackChain?: string[];
	/**
	 * Called with the model of every main-loop request before it is sent; throw to
	 * refuse it. Per-call `model` subagents use it so no switch reaches a model the
	 * operator did not approve.
	 */
	assertDispatchModel?: (model: Model) => void;
	/**
	 * Disable retry fallback, context promotion and usage-aware fallback: the turn retries on, or fails
	 * with, its own model instead. Startup model selection, and the return to the primary after a
	 * startup fallback, are not affected. Per-call `model` subagents set it.
	 */
	disableModelFallback?: boolean;
	/** Never opt requests into a provider's optional server-side model fallback. Per-call `model` subagents set it. */
	disableServerSideFallback?: boolean;
	/** Thinking selector. Default: from settings, else unset */
	thinkingLevel?: ConfiguredThinkingLevel;
	/**
	 * With {@link thinkingLevel}: the selector the user asked for (`inherit`: none), when a model's effort
	 * ladder or a retry fallback lowered it to that level. Later model switches start from it.
	 */
	requestedThinkingLevel?: ConfiguredThinkingLevel;
	/** Hard ceiling on the session's thinking effort (e.g. a task spawn's `task.maxEffort`-capped hint); retry-fallback recovery re-clamps to it. */
	thinkingLevelCeiling?: ThinkingLevelCeiling;
	/** OpenAI service-tier override for this session. `null` omits `service_tier`. */
	openAIServiceTier?: ServiceTier | null;
	/**
	 * Speed from a `--model …:<speed>` suffix: sets the startup model's family tier (`std` clears it)
	 * over the configured, resumed, and `openAIServiceTier` tiers. Ignored when the model cannot run it.
	 */
	modelSpeed?: ModelSpeed;
	/**
	 * Highest prompt-cache warming mode for this session's main loop; the
	 * effective mode is the lower of this and `providers.cacheWarming`.
	 * Defaults to `"idle"` (the setting alone decides). Task subagents pass
	 * `"streaming"` so their long tool waits are bridged but nothing warms
	 * after they settle; one-shot sessions (standalone compaction, agentic
	 * commit, worker warm-up) pass `"off"`, which builds no warmer.
	 */
	cacheWarming?: CacheWarmingMode;
	/**
	 * Per-family service tiers for this session, replacing the `tier.*` settings
	 * and any persisted tier history. Called once the initial model is final —
	 * after deferred `modelPattern` resolution and auth fallback — so the caller
	 * can scope a tier to that model's provider family. The result is always
	 * persisted, even when empty, so resume and cold revival restore it instead
	 * of re-deriving tiers from settings.
	 */
	resolveServiceTierByFamily?: (model: Model | undefined) => ServiceTierByFamily;
	/** Models available for cycling (Ctrl+P in interactive mode); one without a level switches like any other pick. */
	scopedModels?: Array<{ model: Model; thinkingLevel?: ConfiguredThinkingLevel }>;
	/** The cycling scope was derived from enabledModels rather than an explicit override. */
	scopedModelsFromSettings?: boolean;
	/** @internal The `--models` patterns `scopedModels` was resolved from before extensions registered their providers. */
	scopedModelPatterns?: string[];
	/** @internal The CLI seeded `model` from the startup scope or `default` role, not `--model`. */
	modelFromSettings?: boolean;
	/** @internal The CLI seeded `thinkingLevel` from the startup scope or `default` role, not `--thinking`. */
	thinkingLevelFromSettings?: boolean;
	/**
	 * @internal A level the launch names (`thinkingLevel`, or a `:level` on `modelPattern`) is one the user typed,
	 * not a role's or an agent's: their choice for the starting model in this session.
	 */
	thinkingLevelChosen?: boolean;
	/** Prewalk from the starting model to a fast/cheap target at the first edit/write once the todo list exists. */
	prewalk?: Prewalk;
	/** CLI prewalk selector awaiting extension provider registration; patterns retain role fallback order. */
	deferredPrewalk?: { target: string; patterns: string[] };
	/** Host-owned display sink for non-fatal startup prewalk warnings. */
	onPrewalkWarning?: (warning: string) => void;
	/** Keep `prewalk.auto` away from the startup session (`--no-prewalk`); `/new` lifts it. */
	suppressAutoPrewalk?: boolean;
	/**
	 * Session is IRC-routable before its owner sends the first prompt (task executor spawns): until
	 * then, incoming IRC messages queue for that prompt's turn instead of waking one without it.
	 */
	awaitingAssignment?: boolean;
	/**
	 * A workpool worker for the session's whole life: its `yield` keeps the pooled shape in and out of a
	 * batch. Defaults to what the transcript's `session_init` records (a revived worker).
	 */
	workPoolWorker?: boolean;
	/** Force read-only plan mode at start, auto-approve on the model's first resolve call, then switch to execute. */
	planYolo?: PlanYolo;

	/** Provider-facing system prompt override. Replaces the fully rendered default blocks. */
	systemPrompt?: string | string[] | ((defaultPrompt: string[]) => string | string[]);
	/** Raw template replacing the bundled default system prompt rendering. */
	systemPromptTemplate?: string;
	/** Already-loaded custom prompt text rendered through the bundled custom system prompt template. */
	customSystemPrompt?: string;
	/** Already-loaded text appended through the bundled system prompt templates. */
	appendSystemPrompt?: string;
	/**
	 * Prompt files re-read on every prompt rebuild, so edits apply mid-session; each set field takes the
	 * place of its literal counterpart above. A file that later fails to read keeps its last loaded text.
	 * Setting this also enables `APPEND_SYSTEM.md` discovery when neither append input is set.
	 */
	promptFiles?: PromptFiles;
	/**
	 * Already-loaded title-generation system prompt override (typically
	 * {@link discoverTitleSystemPromptFile} → {@link resolvePromptInput}). When
	 * set, every automatic session-title generation path on this session — the
	 * first-input title and the replan-driven refresh — uses this prompt
	 * instead of the bundled default. Refresh on cwd change via
	 * {@link AgentSession.setTitleSystemPrompt}.
	 */
	titleSystemPrompt?: string;
	/** Optional provider-facing session identifier for prompt caches and sticky auth selection.
	 * Keeps persisted session files isolated while reusing provider-side caches. */
	providerSessionId?: string;
	/** Optional provider-facing prompt cache key, distinct from request lineage. */
	providerPromptCacheKey?: string;
	/**
	 * Persistent-mode controls of the session this one clones (`/tan`): its first requests resend them
	 * where the copied transcript still anchors them, so they share the source's cached prefix.
	 */
	persistentThinkingSource?: PersistentThinking;
	/** Task-derived cache candidate; applied only when the actual request model opts in. */
	taskPromptCacheKey?: string;
	/** Whether `providerPromptCacheKey` is caller-pinned or inherited from a full fork. */
	providerPromptCacheKeySource?: "explicit" | "fork";
	/** Absolute wall-clock deadline in Unix epoch milliseconds. */
	deadline?: number;
	/** Cost gate of the parent session tree; without one the session starts its own from `session.warnCost` / `session.maxCost`. */
	costGate?: CostGateApi;

	/** Custom tools to register (in addition to built-in tools). Accepts both CustomTool and ToolDefinition. */
	customTools?: (CustomTool | ToolDefinition)[];
	/**
	 * Inline extensions (merged with discovery). In-process child sessions (subagents, `/tan` forks)
	 * rebind these factories; worker-thread subagents cannot import a closure, so they run without
	 * them and the parent logs a warning naming each one. Hooks that must also run there belong in an
	 * extension file ({@link additionalExtensionPaths}).
	 */
	extensions?: ExtensionFactory[];
	/**
	 * Inline extensions bound to this session only: never rebound in child sessions or sent to
	 * worker threads. The interactive CLI installs its Warp event bridge here, which belongs to the
	 * top-level terminal session alone.
	 *
	 * @internal
	 */
	topLevelExtensions?: ExtensionFactory[];
	/** Additional extension paths to load (merged with discovery). */
	additionalExtensionPaths?: string[];
	/** Disable extension discovery (explicit paths still load). */
	disableExtensionDiscovery?: boolean;
	/**
	 * Live extension-root policy inherited by a child session. Keeps recursive
	 * sub-discovery aligned with the parent while `preloadedExtensionPaths` only
	 * optimizes extension-module loading.
	 *
	 * @internal
	 */
	extensionRoots?: () => EffectiveExtensionRoots;
	/**
	 * Pre-loaded extensions (skips file discovery and the per-session factory
	 * call). Used by the CLI when extensions are loaded early to parse custom
	 * flags — the same process owns the returned instances, so reusing them is
	 * safe.
	 *
	 * NEVER pass this across session boundaries (e.g. parent → subagent).
	 * `Extension` instances close over a parent-bound `ExtensionAPI` (cwd,
	 * eventBus, runtime), and reusing them would route tools/handlers/commands
	 * back through the parent. For subagents, forward
	 * {@link preloadedPreparedExtensions} instead.
	 *
	 * @internal
	 */
	preloadedExtensions?: LoadExtensionsResult;
	/**
	 * Extension sources whose binding waits until the session's first
	 * {@link AgentSession.loadDeferredExtensions} call (the CLI starts it once the
	 * composer accepts input; every submission and turn awaits it). They bind
	 * into the session runtime of {@link preloadedExtensions}, after it. Ignored
	 * for restricted-tool sessions.
	 *
	 * @internal
	 */
	deferredExtensionPaths?: readonly string[];
	/**
	 * Pre-discovered extension source paths. When provided, the filesystem-scan
	 * inside `discoverExtensionPaths()` is skipped — the session still calls
	 * `loadExtensions()` itself so each `Extension` is bound to THIS session's
	 * `ExtensionAPI` (cwd, eventBus, runtime).
	 *
	 * Compatibility pass-through for callers that do not have prepared factories.
	 */
	preloadedExtensionPaths?: string[];
	/**
	 * Session-independent imported extension factories. Child sessions, including
	 * restricted children, rebind these to their own ExtensionAPI without
	 * re-evaluating the module graph. Restricted children retain hooks/providers,
	 * but never expose extension-contributed tools.
	 * @internal
	 */
	preloadedPreparedExtensions?: readonly PreparedExtension[];
	/**
	 * Pre-discovered custom-tool source paths from `.omp/tools/`, `.claude/tools/`,
	 * plugins, etc. When provided, the filesystem-scan inside
	 * `discoverCustomToolPaths()` is skipped — subagents inherit the parent's
	 * scan result and call `loadCustomTools()` themselves so each session binds
	 * tools to its OWN `CustomToolAPI` (cwd, exec, pushPendingAction, UI).
	 *
	 * Forwarding the loaded `LoadedCustomTool[]` instances directly would reuse
	 * the parent's session-bound API and route tool execution back through the
	 * parent — wrong for isolated tasks and for pending-action routing.
	 */
	preloadedCustomToolPaths?: ToolPathWithSource[];

	/** Shared event bus for tool/extension communication. Default: creates new bus. */
	eventBus?: EventBus;

	/**
	 * Root-scoped bus carrying `task:subagent:*` observability frames for this
	 * session and every subagent it spawns. Default: creates a new bus per
	 * root session; `buildSubagentSessionOptions` inherits the spawner's.
	 */
	subagentEventBus?: EventBus;

	/** Skills. Default: discovered from multiple locations */
	skills?: Skill[];
	/** @internal Restore a parked subagent's live and rendered skill visibility. */
	initialSkillVisibility?: SkillVisibilitySnapshot;
	/** Skill files or directories loaded in addition to `skills`/discovery, even when `skills` is `[]` (`--skill`). */
	skillPaths?: string[];
	/**
	 * @internal Set for a task subagent: picks what it takes from its parent's current context on a reload.
	 * A returned field replaces the explicit `rules`, `contextFiles` or `skills` this session was created with.
	 */
	inheritContext?: (parent: InheritedContext) => InheritedContext;
	/** Rules. Default: discovered from multiple locations */
	rules?: Rule[];
	/** Context files (AGENTS.md content). Default: discovered walking up from cwd */
	contextFiles?: Array<{ path: string; content: string }>;
	/** Discover no context files: not from cwd (on start or a cwd change), not for additional workspace roots, and no nested AGENTS.md list. Explicit `contextFiles` still load. Inherited by subagents. */
	noContextFiles?: boolean;
	/** Drop every context file named `AGENTS.md`: from `contextFiles`, cwd discovery, and additional workspace roots. Set for task subagents. */
	excludeAgentsMd?: boolean;
	/** Pre-built workspace tree (skips re-scanning; passed by parents to subagents). */
	workspaceTree?: WorkspaceTree;
	/** Prompt templates. Default: discovered from cwd/.omp/prompts/ + agentDir/prompts/ */
	promptTemplates?: PromptTemplate[];
	/** File-based slash commands. Default: discovered from commands/ directories */
	slashCommands?: FileSlashCommand[];

	/**
	 * Enable MCP capabilities. `false` skips MCP discovery and ignores
	 * `mcpManager`, preventing process-global or inherited MCP access. Default:
	 * true.
	 */
	enableMCP?: boolean;
	/** Existing MCP manager to reuse when MCP is enabled (skips discovery, propagates to toolSession). */
	mcpManager?: MCPManagerApi;
	/**
	 * MCP servers this session sees (agent `mcp:` narrowed by its spawners): tools, instructions,
	 * resources and the manager its own spawns inherit. Absent = every server; empty = none. A
	 * scoped session never runs its own discovery: it only reuses {@link mcpManager}.
	 */
	mcpServers?: readonly string[];
	/**
	 * MCP tools minted from a parent's shared manager (subagent proxies). They
	 * register as manager-owned MCP tools — active from the start and replaced
	 * wholesale by `refreshMCPTools` — so a parent `/mcp reload` can both add
	 * and remove them. Passed as `customTools` they would instead be retained as
	 * extension-owned tools across every refresh. A same-named `customTools`
	 * entry keeps precedence and drops the proxy. Ignored for restricted sessions.
	 */
	mcpTools?: CustomTool[];
	/** This session's view of {@link mcpManager} when it shares one it does not own (subagents); see `MCPManagerApi.getTools`. */
	mcpToolScope?: MCPToolScope;
	/** Refreshes this session's MCP tools from {@link mcpManager}'s current view at once; set by the follower of a shared manager (`ToolSession.syncMCPTools`). */
	syncMCPTools?: () => Promise<void>;

	/** Enable LSP integration (tool, formatting, diagnostics, warmup). Default: true */
	enableLsp?: boolean;
	/** Restrict LSP to navigation and diagnostics even when enabled. Defaults to true for restricted sessions. */
	lspReadOnly?: boolean;
	/** Whether this invocation may expose IRC. `false` removes it even for subagents. */
	enableIrc?: boolean;
	/** Skip subprocess-kernel availability checks and prelude warmup */
	skipPythonPreflight?: boolean;
	/** Tool names explicitly requested (enables disabled-by-default tools) */
	toolNames?: string[];
	/** Names from `toolNames` that a fork inherits as tool commands rather than explicit top-level tools. */
	mountedToolNames?: string[];
	/** Limit the session to explicitly supplied tool names, without discovered extras. */
	restrictToolNames?: boolean;
	/**
	 * Permit only caller-supplied SDK custom tools inside a restricted session.
	 * They must still be named in {@link toolNames}; discovered extensions, MCP,
	 * and ambient custom tools remain disabled. Default: false.
	 */
	allowRestrictedCustomTools?: boolean;
	/**
	 * Admit tools registered by this restricted session's bound extensions
	 * ({@link preloadedPreparedExtensions}), including same-name overrides of
	 * built-ins. Extension sources stay restricted (no discovery, inline
	 * `extensions`, or extension paths). An admitted tool starts active only
	 * when named in {@link toolNames}; the extension may enable it later via
	 * `pi.setActiveTools`. Restricted subagents spawned from this session
	 * (task tool, revival) inherit the opt-in. Default: false.
	 */
	allowRestrictedExtensionTools?: boolean;

	/** Output schema for structured completion (subagents). */
	outputSchema?: unknown;
	/** Enforcement policy for {@link outputSchema}; defaults to legacy permissive behavior. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
	/** Whether to include the yield tool by default */
	requireYieldTool?: boolean;
	/**
	 * Whether this top-level session takes over, until disposed, the process-global state that
	 * follows one settings instance (setting effects and capability provider toggles), and publishes
	 * its skills and rules as the lists `skill://` and `rule://` read for a caller that names no
	 * session. Helper sessions a host session spawns on its behalf (security scan, agent-spec
	 * generation) pass `false`. Subagents (`parentTaskPrefix`/`taskDepth`) never bind. Default: true.
	 */
	bindProcessState?: boolean;
	/** Task recursion depth (for subagent sessions). Default: 0 */
	taskDepth?: number;
	/**
	 * Mark the session as a `/tan` fork: an idle wait then steers the fork to
	 * wait again while its assignment is blocked.
	 */
	tanFork?: boolean;
	/** Parent Hindsight state to alias for subagent memory tools. */
	parentHindsightSessionState?: HindsightSessionStateApi;
	/** Parent Mnemopi state: subagents alias it; a top-level fork (`/tan`) inherits its delivered recall. */
	parentMnemopiSessionState?: MnemopiSessionStateApi;
	/** Pre-allocated agent identity for IRC routing. Default: "Main" for top-level, parentTaskPrefix-derived for sub. */
	agentId?: string;
	/** Display name for the agent in IRC. Default: "main" or "sub". */
	agentDisplayName?: string;
	/**
	 * Agent definition name used to evaluate rule `agents` scoping. Defaults to
	 * "main" for a top-level session / "sub" for a subagent.
	 */
	agentName?: string;
	/** Optional shared agent registry for IRC routing. Default: AgentRegistry.global(). */
	agentRegistry?: AgentRegistryApi;
	/**
	 * Registry generation authorized for this creation. `null` requires the id
	 * to be absent; an AgentRef allows a parked revival to reuse only that ref.
	 * Undefined preserves legacy unconditional registration for external SDK callers.
	 * @internal
	 */
	expectedAgentRef?: AgentRef | null;
	/** Parent task ID prefix for nested artifact naming (e.g., "Extensions") */
	parentTaskPrefix?: string;
	/** Parent's async jobs and delivery sinks; child sessions never resolve a process-global manager. */
	asyncJobManager?: AsyncJobManagerApi;
	/**
	 * Writes the specs of the root session's live job widgets. Defaults to the
	 * `widget` model role when `hasUI` is true or `async.widgets` is set
	 * explicitly, else none (fallback views only); tests inject a fake. Ignored
	 * for child sessions, which share their root's widgets.
	 */
	jobWidgetAuthor?: JobWidgetAuthor;
	/**
	 * Writes the captions of the root session's long command jobs. Defaults
	 * to the `widget` model role under the same rule as {@link jobWidgetAuthor},
	 * else none; ignored for child sessions, like it.
	 */
	jobCaptionWriter?: JobCaptionWriter;
	/**
	 * Registry id of the spawning agent, recorded as this subagent's parent in
	 * the agent registry. Distinct from `parentTaskPrefix`, which is this agent's
	 * own artifact/output-id prefix (the executor passes the child's own id
	 * there, so it must never double as the parent link). Undefined for the
	 * top-level "Main" session, which has no parent.
	 */
	parentAgentId?: string;
	/** Identity of the live spawning session, recorded alongside its registry id. */
	parentSessionKey?: string;
	/**
	 * Id of the main session whose subagent tree this session joins, which its own spawns join too
	 * (`ToolSession.getRootSessionId`). Undefined for a main session, and for a subagent spawned under none.
	 */
	rootSessionId?: string;

	/** Session manager. Default: session stored under the configured agentDir sessions root */
	sessionManager?: SessionManager;

	/** Override local:// protocol options for subagent local:// sharing. Default: uses the session's own artifacts dir and session ID. */
	localProtocolOptions?: LocalProtocolOptions;

	/**
	 * Settings instance. Default: a {@link Settings.cloneForCwd} of `Settings.init({ cwd, agentDir })` per
	 * session, so a session's model preset binding never reaches another session in the process.
	 */
	settings?: Settings;
	/**
	 * Legacy alias for `settings`. Older Pi extensions pass SettingsManager.create(...)
	 * through this field; accept it so their SDK calls keep the configured settings.
	 */
	settingsManager?: Settings | Promise<Settings>;

	/** Whether UI is available (enables interactive tools like ask). Default: false */
	hasUI?: boolean;
	/**
	 * When a resumed session's saved models cannot be restored even after
	 * discovery, allow continuing with a warning on another model: the settings
	 * default at startup (`modelFallbackMessage`), or the current model when
	 * `switchSession` later opens another session. Applies only when `hasUI` is
	 * true and `retry.modelFallback` is on; otherwise `createAgentSession` and
	 * `switchSession` throw `Could not restore model <provider/id>`. Hosts whose
	 * `hasUI` only enables tool dialogs and cannot show the warning (rpc-ui) set
	 * this to false. Default: true.
	 */
	allowSessionModelFallback?: boolean;
	/**
	 * A human can answer synchronous prompts even without a terminal UI (e.g. an
	 * ACP client rendering elicitation forms). Enables `ask` without enabling
	 * TUI-only session behavior such as eager LSP warmup. An explicit `false` also
	 * keeps saved-reset consent off the extension UI context. Default: `hasUI`.
	 */
	interactivePrompts?: boolean;
	/** Keep `ask` advertised in a headless fork sharing a parent's tool-schema prefix; calls still fail without UI. */
	advertiseHeadlessAsk?: boolean;
	/**
	 * Register the `vibe_*` tools in a fork of a vibe-mode parent (a `/tan` clone) so it keeps the
	 * parent's tool-schema prefix; every call fails. Ignored for top-level sessions, which own the real
	 * vibe tools.
	 */
	advertiseVibeTools?: boolean;
	/**
	 * Whether `read` treats an edit tool as available (hashline output and description), overriding the
	 * value derived from {@link toolNames}. A `/tan` clone passes its parent's value: a vibe-mode parent
	 * keeps `edit` registered but inactive, and its `read` schema must match for the clone to share the
	 * parent's prompt cache.
	 */
	hasEditTool?: boolean;
	/**
	 * The user approves agent `cfg://` settings writes through the process-global
	 * host (`setCfgApprovalHost`). Only the top-level TUI session sets this; every
	 * other session gets no `cfg://` in its prompt and has writes refused. Default: false.
	 */
	settingsApproval?: boolean;
	/**
	 * Replies render in omp's own TUI transcript, which draws Mermaid, ```svg
	 * figures and table charts; only then does the system prompt mention them.
	 * Print, RPC, ACP and subagent sessions read replies as text. Default: false.
	 */
	tuiTranscript?: boolean;
	/** Host policy for observing and cleaning up background processes. Defaults to externalHost. */
	backgroundLifecycle?: ToolSession["backgroundLifecycle"];
	/** External host only: shell jobs with a finite `timeout` hold the run until they finish. Default: false. */
	waitShellJobs?: boolean;
	strictJobScope?: boolean;
	/**
	 * A one-shot print run (`-p`, `--mode json`) whose reply is read as plain text: the system prompt
	 * drops reader-facing chrome (LaTeX/color formatting, personality). RPC and ACP clients keep it.
	 * Default: false.
	 */
	printMode?: boolean;
	/** Foreground-window policy inherited from the root host. */
	timedPromotion?: boolean;
	/**
	 * Name the unnamed session from the operator's messages once each reply begins
	 * (see `title.generator`). Only the interactive TUI sets this; ignored for subagents. Default: false.
	 */
	autoTitle?: boolean;
	/**
	 * The host shows the main session's title (RPC and ACP clients), so a todo replan may name an untitled
	 * session. `autoTitle` implies it; ignored for subagents. Default: false.
	 */
	showsTitle?: boolean;
	/**
	 * Hold background routing-hint compression (MCP namespace hints) until
	 * {@link AgentSession.startHintCompression}: resolving its model composes the
	 * whole model catalog. The interactive TUI sets this and starts it after the first frame.
	 * Default: false, which starts it once the session (and so its cost gate) exists.
	 */
	deferHintCompression?: boolean;
	/**
	 * Defer `confirm` reserve-policy fallback until AgentSession prompt-time UI is configured.
	 * ACP uses this while capabilities are negotiated without enabling UI-only tools.
	 */
	deferUsageReserveConfirmation?: boolean;

	/**
	 * Opt-in OpenTelemetry instrumentation forwarded to the underlying Agent.
	 * Passing `{}` enables the loop's GenAI-semantic-convention spans. See
	 * {@link AgentTelemetryConfig} for the full surface (hooks, content capture,
	 * cost estimator, agent identity).
	 *
	 * Safe to enable without an OTEL SDK registered in the host: the
	 * `@opentelemetry/api` package returns a no-op tracer in that case.
	 */
	telemetry?: AgentTelemetryConfig;

	/**
	 * Fired once, when the agent loop hands its first request to the provider
	 * transport (i.e. the `streamFn` wrapper is first invoked). Used to measure
	 * subagent launch latency — the boundary between "session built" and "model
	 * call dispatched". This is the loop's dispatch point, slightly before the
	 * actual provider HTTP call (per-request prep, identical across all
	 * requests, follows it), which is the right granularity for launch timing.
	 */
	onFirstChatDispatch?: () => void;

	/**
	 * This subagent's place among the subagents its parent starts together: its
	 * first request writes their shared prompt-cache head, or waits for the
	 * sibling writing it (see `task/prompt-cache-fanout.ts`).
	 */
	promptCacheMember?: PromptCacheFanoutMember;

	/** Whether to auto-approve all tool calls (--auto-approve CLI flag). Default: false */
	autoApprove?: boolean;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (loaded extensions + runtime) */
	extensionsResult: LoadExtensionsResult;
	/** Update tool UI context (interactive mode) */
	setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	/** MCP manager for server lifecycle management (undefined if MCP disabled) */
	mcpManager?: MCPManager;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
	/** LSP servers detected for startup; warmup may continue in the background */
	lspServers?: LspStartupServerInfo[];
	/** Start cache-aware online runtime model discovery after the first UI paint. */
	startBackgroundModelDiscovery?: () => Promise<void>;
	/** @internal Replay the remaining offline catalog before starting interactive background discovery. */
	hydrateDeferredModelCaches?: () => Promise<void>;
	/** @internal Starts deferred MCP discovery and credential prefetch once the composer is live. */
	startDeferredInteractiveWork?: () => void;
	/** Shared event bus for tool/extension communication */
	eventBus: EventBus;
	/** Root-scoped bus carrying this session tree's `task:subagent:*` frames. */
	subagentEventBus?: EventBus;
}

export type DialectFormat = "auto" | "native" | Dialect;

export function resolveDialect(
	format: DialectFormat,
	model: (Pick<Model, "supportsTools"> & Partial<Pick<Model, "id">>) | undefined,
): Dialect | undefined {
	if (format === "native") return undefined;
	if (format === "auto") {
		if (model?.supportsTools !== false) return undefined;
		if (!model.id) return "glm";
		const preferred = preferredDialect(model.id);
		return preferred === FALLBACK_DIALECT ? "glm" : preferred;
	}
	return format;
}

// Re-exports

export type { PromptTemplate } from "./config/prompt-templates";
export { Settings } from "./config/settings";
export type { SkillsSettings } from "./extensibility/settings";
export type { CustomCommand, CustomCommandFactory } from "./extensibility/custom-commands/types";
export type { CustomTool, CustomToolFactory } from "./extensibility/custom-tools/types";
export type * from "./extensibility/extensions";
export type { Skill } from "./extensibility/skills";
export type { FileSlashCommand } from "./extensibility/slash-commands";
export type { MCPManager, MCPServerConfig, MCPServerConnection, MCPToolsLoadResult } from "./mcp";
// Agent registry: pass a private instance per `createAgentSession` when
// embedding several concurrent top-level sessions in one process (the default
// global registry admits only one "Main" per process generation).
export { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "./registry/agent-registry";
export type { Tool } from "./tools";
export { buildDirectoryTree, buildWorkspaceTree, type DirectoryTree, type WorkspaceTree } from "./workspace-tree";

export {
	// Individual tool classes (for custom usage)
	BashTool,
	// Tool classes and factories
	BUILTIN_TOOLS,
	createTools,
	EditTool,
	EvalTool,
	GlobTool,
	GrepTool,
	HIDDEN_TOOLS,
	ReadTool,
	type ToolSession,
	WebSearchTool,
	WriteTool,
};

// Helper Functions

// Discovery Functions

export { discoverAuthStorage };
export { discoverSessionExtensionPaths, loadSessionExtensions };
export { SessionModelRestoreError, resolvePrewalkTarget };

/**
 * Discover extensions from cwd.
 */
export async function discoverExtensions(cwd?: string): Promise<LoadExtensionsResult> {
	const resolvedCwd = cwd ?? getProjectDir();

	return discoverAndLoadExtensions([], resolvedCwd);
}

type CliExtensionProviderOptions = ExtensionDiscoveryOptions & {
	/** Discover extension model catalogs after registration (default true); usage-only commands skip it. */
	discoverModels?: boolean;
};

/**
 * Load discovered/configured extensions and register their providers into
 * `modelRegistry`, then discover the dynamic provider catalogs. One-shot CLIs
 * (`omp bench`, dry-balance) build a bare {@link ModelRegistry} that only knows
 * built-in catalog providers; without this, providers contributed by an
 * extension (e.g. a custom OpenAI-compatible provider under
 * `~/.omp/agent/extensions/`) never reach model resolution. Mirrors the
 * session / `omp models` path: drain the queued provider registrations, then
 * `refreshRuntimeProviders` so dynamically-discovered models exist before
 * selectors are resolved, unless `discoverModels: false` (e.g. `omp usage`,
 * which needs only registered usage providers). A provider the registry rejects
 * fails the load, unless `skipInvalid` is set: then a provider that is invalid or whose models cannot be built is
 * skipped with a warning before any of it registers.
 */
export async function loadCliExtensionProviders(
	modelRegistry: ModelRegistry,
	settings: Settings,
	cwd: string,
	options: CliExtensionProviderOptions = {},
): Promise<void> {
	const eventBus = new EventBus();
	const extensionsResult = await loadSessionExtensions(options, cwd, settings, eventBus);
	const activeSources = extensionsResult.extensions.map(extension => extension.path);
	modelRegistry.syncExtensionSources(activeSources);
	modelRegistry.clearSourceRegistrations(new Set(activeSources));
	const pending = extensionsResult.runtime.pendingProviderRegistrations;
	const registrations = options.skipInvalid ? await usableProviderRegistrations(pending, settings) : pending;
	for (const { name, config, sourceId } of registrations) {
		modelRegistry.registerProvider(name, config, sourceId);
	}
	extensionsResult.runtime.pendingProviderRegistrations = [];
	if (options.discoverModels !== false) await modelRegistry.refreshRuntimeProviders();
}

/**
 * Discover skills from cwd and agentDir.
 */
export async function discoverSkills(
	cwd?: string,
	_agentDir?: string,
	settings?: SkillsSettings & Pick<LoadSkillsOptions, "disabledExtensions">,
): Promise<{ skills: Skill[]; warnings: SkillWarning[] }> {
	return await loadSkillsInternal({
		...settings,
		cwd: cwd ?? getProjectDir(),
	});
}

/**
 * Discover context files (AGENTS.md) walking up from cwd.
 * Returns files sorted by depth (farther from cwd first, so closer files appear last/more prominent).
 */
export async function discoverContextFiles(
	cwd?: string,
	_agentDir?: string,
	disabledExtensions?: string[],
): Promise<Array<{ path: string; content: string; depth?: number }>> {
	return await loadContextFilesInternal({
		cwd: cwd ?? getProjectDir(),
		disabledExtensions,
	});
}

/**
 * Discover prompt templates from cwd and agentDir.
 */
export async function discoverPromptTemplates(cwd?: string, agentDir?: string): Promise<PromptTemplate[]> {
	return await loadPromptTemplatesInternal({
		cwd: cwd ?? getProjectDir(),
		agentDir: agentDir ?? getAgentDir(),
	});
}

/**
 * Discover file-based slash commands from commands/ directories.
 */
export async function discoverSlashCommands(cwd?: string): Promise<FileSlashCommand[]> {
	return loadSlashCommandsInternal({ cwd: cwd ?? getProjectDir() });
}

/**
 * Discover custom commands (TypeScript slash commands) from cwd and agentDir.
 */
export async function discoverCustomTSCommands(cwd?: string, agentDir?: string): Promise<CustomCommandsLoadResult> {
	const resolvedCwd = cwd ?? getProjectDir();
	const resolvedAgentDir = agentDir ?? getAgentDir();

	return loadCustomCommandsInternal({
		cwd: resolvedCwd,
		agentDir: resolvedAgentDir,
	});
}

/**
 * Discover MCP servers from .mcp.json files.
 * Returns the manager and loaded tools.
 */
export async function discoverMCPServers(cwd?: string): Promise<MCPToolsLoadResult> {
	const resolvedCwd = cwd ?? getProjectDir();
	return discoverAndLoadMCPTools(resolvedCwd);
}

// API Key Helpers

// System Prompt

export interface BuildSystemPromptOptions {
	tools?: Tool[];
	skills?: Skill[];
	contextFiles?: Array<{ path: string; content: string }>;
	cwd?: string;
	customPrompt?: string;
	/** Raw template replacing the bundled default system prompt rendering. */
	systemPromptTemplate?: string;
	appendPrompt?: string;
	inlineToolDescriptors?: boolean;
	includeWorkspaceTree?: boolean;
	/** Include the read-only security:// resource inventory entry. Default: false. */
	securityEnabled?: boolean;
	/** Eval preludes to advertise; each contributes its `guidance` block. Default: none. */
	evalPreludes?: readonly Pick<EvalPreludeDefinition, "name" | "guidance">[];
}

/**
 * Build the default provider-facing system prompt blocks.
 *
 * The returned `systemPrompt` preserves the stable harness prompt and dynamic project context
 * as separate entries so providers can cache prompt prefixes without concatenating blocks.
 */
export async function buildSystemPrompt(options: BuildSystemPromptOptions = {}): Promise<BuildSystemPromptResult> {
	const toolNames = options.tools?.map(tool => tool.name);
	const toolMap = options.tools ? new Map(options.tools.map(tool => [tool.name, tool])) : undefined;
	const promptTools = toolMap
		? projectSystemPromptToolMetadata(
				toolMap,
				options.inlineToolDescriptors ? { mode: "full" } : { mode: "compact", toolNames: toolNames ?? [] },
			)
		: undefined;
	return await buildSystemPromptInternal({
		cwd: options.cwd,
		customPrompt: options.customPrompt,
		systemPromptTemplate: options.systemPromptTemplate,
		skills: options.skills,
		contextFiles: options.contextFiles,
		appendSystemPrompt: options.appendPrompt,
		inlineToolDescriptors: options.inlineToolDescriptors,
		includeWorkspaceTree: options.includeWorkspaceTree,
		securityEnabled: options.securityEnabled,
		evalPreludes: options.evalPreludes,
		toolNames,
		tools: promptTools,
	});
}

// Internal Helpers

function createCustomToolContext(ctx: ExtensionContext): CustomToolContext {
	return {
		sessionManager: ctx.sessionManager,
		modelRegistry: ctx.modelRegistry,
		model: ctx.model,
		isIdle: ctx.isIdle,
		hasQueuedMessages: ctx.hasPendingMessages,
		abort: ctx.abort,
		localProtocolOptions: ctx.localProtocolOptions,
		// The call's own UI, not the extension's: plain RPC mode gives tools none.
		ui: ctx.toolContext?.ui,
		hasUI: ctx.toolContext?.hasUI,
		toolCall: ctx.toolContext?.toolCall,
	};
}

function isCustomTool(tool: CustomTool | ToolDefinition): tool is CustomTool {
	// To distinguish, we mark converted tools with a hidden symbol property.
	// If the tool doesn't have this marker, it's a CustomTool that needs conversion.
	return !("__isToolDefinition" in tool);
}

function isLegacyBuiltinToolDefinition(tool: CustomTool | ToolDefinition): boolean {
	return !isCustomTool(tool) && "__ompLegacyBuiltinTool" in tool && tool.__ompLegacyBuiltinTool === true;
}

const TOOL_DEFINITION_MARKER = Symbol("__isToolDefinition");
/** Matches the truncation applied to per-server instructions inside `rebuildSystemPrompt`. */
const MAX_MCP_INSTRUCTIONS_LENGTH = 4000;
/** Built-ins `createTools` force-includes into explicit tool lists; the active set mirrors them. */
const SESSION_MANAGED_BUILTIN_TOOL_NAMES = ["manage_skill", "learn", "context_notes", "new_context"];

let sshCleanupRegistered = false;

async function cleanupSshResources(): Promise<void> {
	try {
		await closeAllConnections();
	} catch (error) {
		logger.warn("SSH cleanup failed", { error: String(error) });
	}
}

function registerSshCleanup(): void {
	if (sshCleanupRegistered) return;
	sshCleanupRegistered = true;
	postmortem.register("ssh-cleanup", cleanupSshResources);
}

let evalCleanupRegistered = false;

function registerEvalCleanup(): void {
	if (evalCleanupRegistered) return;
	evalCleanupRegistered = true;
	postmortem.register("python-cleanup", disposeAllKernelSessions);
}

export function customToolToDefinition(tool: CustomTool, sourcePath?: string): ToolDefinition {
	const definition: ToolDefinition & { [TOOL_DEFINITION_MARKER]: true } = {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		hidden: tool.hidden,
		defaultInactive: tool.hidden === true,
		loadMode: defaultLoadModeForToolName(tool.name, tool.loadMode),
		deferrable: tool.deferrable,
		readsSkillUris: tool.readsSkillUris,
		approval: typeof tool.approval === "function" ? tool.approval.bind(tool) : tool.approval,
		// Extension tools take part in Ask-and-remember grants through the same bridge.
		approvalCacheTargets:
			typeof tool.approvalCacheTargets === "function"
				? tool.approvalCacheTargets.bind(tool)
				: tool.approvalCacheTargets,
		// Preserved through RegisteredToolAdapter so MCP-backed tools' explicit
		// `strict: false` (#4336/#4340) survives the custom-tool → definition bridge.
		strict: tool.strict,
		mcpServerName: tool.mcpServerName,
		mcpToolName: tool.mcpToolName,
		mcpReadOnlyHint: tool.mcpReadOnlyHint,
		// Forwarded so MCP tools renamed by the digit-keeping mint keep honoring
		// legacy `deny`/`prompt` policies; RegisteredToolAdapter re-exposes it.
		legacyName: tool.legacyName,
		sourcePath,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			tool.execute(toolCallId, params, onUpdate, createCustomToolContext(ctx), signal),
		onSession: tool.onSession ? (event, ctx) => tool.onSession?.(event, createCustomToolContext(ctx)) : undefined,
		renderCall: tool.renderCall,
		renderResult: tool.renderResult
			? (result, options, theme) =>
					tool.renderResult?.(
						result,
						{ expanded: options.expanded, isPartial: options.isPartial, spinnerFrame: options.spinnerFrame },
						theme,
					)
			: undefined,
		[TOOL_DEFINITION_MARKER]: true,
	};
	return definition;
}

/**
 * Source id of one cwd's file custom tools extension. Distinct from `<inline-N>` so a
 * suspended generation never matches a child runner's own inline source in `followSuspension`.
 */
function customToolsSourceId(scopeKey: string): string {
	return `<custom-tools:${scopeKey}>`;
}

/** One cwd's discovered custom tools as an extension factory; `undefined` when it has none. */
function createFileCustomToolsExtension(loaded: readonly LoadedCustomTool[]): ExtensionFactory | undefined {
	if (loaded.length === 0) return undefined;
	const sourcePaths = new Map<string, string>();
	for (const entry of loaded) {
		if (isFilesystemSourcePath(entry.resolvedPath)) sourcePaths.set(entry.tool.name, entry.resolvedPath);
	}
	return createCustomToolsExtension(
		loaded.map(entry => entry.tool),
		sourcePaths,
	);
}

function createCustomToolsExtension(tools: CustomTool[], sourcePaths?: ReadonlyMap<string, string>): ExtensionFactory {
	const uniqueTools = deduplicateMCPToolsByName(tools);
	return api => {
		for (const tool of uniqueTools) {
			api.registerTool(customToolToDefinition(tool, sourcePaths?.get(tool.name)));
		}

		const runOnSession = async (event: CustomToolSessionEvent, ctx: ExtensionContext) => {
			for (const tool of uniqueTools) {
				if (!tool.onSession) continue;
				try {
					await tool.onSession(event, createCustomToolContext(ctx));
				} catch (err) {
					logger.warn("Custom tool onSession error", { tool: tool.name, error: String(err) });
				}
			}
		};

		api.on("session_start", async (_event, ctx) =>
			runOnSession({ reason: "start", previousSessionFile: undefined }, ctx),
		);
		api.on("session_switch", async (event, ctx) =>
			runOnSession({ reason: "switch", previousSessionFile: event.previousSessionFile }, ctx),
		);
		api.on("session_branch", async (event, ctx) =>
			runOnSession({ reason: "branch", previousSessionFile: event.previousSessionFile }, ctx),
		);
		api.on("session_tree", async (_event, ctx) =>
			runOnSession({ reason: "tree", previousSessionFile: undefined }, ctx),
		);
		api.on("session_shutdown", async (_event, ctx) =>
			runOnSession({ reason: "shutdown", previousSessionFile: undefined }, ctx),
		);
		api.on("auto_compaction_start", async (event, ctx) =>
			runOnSession({ reason: "auto_compaction_start", trigger: event.reason, action: event.action }, ctx),
		);
		api.on("auto_compaction_end", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_compaction_end",
					action: event.action,
					result: event.result,
					aborted: event.aborted,
					willRetry: event.willRetry,
					errorMessage: event.errorMessage,
				},
				ctx,
			),
		);
		api.on("auto_retry_start", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_retry_start",
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
					errorId: event.errorId,
				},
				ctx,
			),
		);
		api.on("auto_retry_end", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_retry_end",
					success: event.success,
					attempt: event.attempt,
					finalError: event.finalError,
					retryErrors: event.retryErrors,
				},
				ctx,
			),
		);
		api.on("ttsr_triggered", async (event, ctx) =>
			runOnSession({ reason: "ttsr_triggered", rules: event.rules }, ctx),
		);
		api.on("todo_reminder", async (event, ctx) =>
			runOnSession(
				{
					reason: "todo_reminder",
					todos: event.todos,
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
				},
				ctx,
			),
		);
	};
}

// Factory

/**
 * Build LoadedCustomCommand entries for all MCP prompts across connected servers.
 * These are re-created whenever prompts change (setOnPromptsChanged callback).
 */
function buildMCPPromptCommands(manager: MCPManager): LoadedCustomCommand[] {
	const commands: LoadedCustomCommand[] = [];
	for (const serverName of manager.getConnectedServers()) {
		const prompts = manager.getServerPrompts(serverName);
		if (!prompts?.length) continue;
		for (const prompt of prompts) {
			const commandName = `${serverName}:${prompt.name}`;
			commands.push({
				path: `mcp:${commandName}`,
				resolvedPath: `mcp:${commandName}`,
				source: "bundled",
				command: {
					name: commandName,
					description: prompt.description ?? `MCP prompt from ${serverName}`,
					async execute(args, ctx) {
						const promptArgs = mapPromptArguments(prompt.arguments, args);
						const missing = missingRequiredPromptArguments(prompt.arguments, promptArgs);
						if (missing.length > 0) {
							const usage = (prompt.arguments ?? [])
								.map(argument => (argument.required ? `<${argument.name}>` : `[${argument.name}=value]`))
								.join(" ");
							throw new Error(
								`Missing required argument(s) for /${commandName}: ${missing.join(", ")}` +
									` — usage: /${commandName} ${usage} (positional values or name=value; quote values containing spaces)`,
							);
						}
						// The server may ask the user while it builds the prompt.
						const result = await manager.executePrompt(serverName, prompt.name, promptArgs, {
							signal: ctx.signal,
							elicit: elicitHandler(ctx),
						});
						if (!result) return "";
						const parts: string[] = [];
						for (const msg of result.messages) {
							const contentItems = Array.isArray(msg.content) ? msg.content : [msg.content];
							for (const item of contentItems) {
								if (item.type === "text") {
									parts.push(item.text);
								} else if (item.type === "resource") {
									const resource = item.resource;
									if (resource.text) parts.push(resource.text);
								}
							}
						}
						return parts.join("\n\n");
					},
				},
			});
		}
	}
	return commands;
}

/** `AgentTool` keys that shape the request's tool list; a capture turn copies them so it keeps the primary's cache prefix. */
const CAPTURE_ADVERTISED_KEYS = [
	"name",
	"description",
	"parameters",
	"strict",
	"deferLoading",
	"customFormat",
	"customWireName",
	"native",
	"examples",
	"editPayload",
	"label",
	"hidden",
	"loadMode",
	"summary",
	"intent",
	"readsSkillUris",
	"deferrable",
	"delegationGuidance",
	"lenientArgValidation",
] as const satisfies readonly (keyof AgentTool)[];

/** `AgentTool` keys that run code or let a call reach an effect; a refused copy has none of them. */
const CAPTURE_DROPPED_KEYS = [
	"execute",
	"servesToolCommandLine",
	"openArgStream",
	"docTopics",
	"effect",
	"speculation",
	"interruptible",
	"handlesToolInterrupt",
	"matcherDigest",
	"matcherPaths",
	"matcherEntries",
	"approval",
	"formatApprovalDetails",
	"approvalCacheTargets",
	"approvalTargets",
	"bindApprovalTargets",
	"approvalRestrictionPaths",
	"renderCall",
	"renderResult",
] as const satisfies readonly (keyof AgentTool)[];

// A new `AgentTool` key must be sorted into one of the lists above before this compiles.
type UnsortedCaptureToolKey = Exclude<
	keyof AgentTool,
	(typeof CAPTURE_ADVERTISED_KEYS)[number] | (typeof CAPTURE_DROPPED_KEYS)[number]
>;
const captureToolKeysSorted: [UnsortedCaptureToolKey] extends [never] ? true : UnsortedCaptureToolKey = true;
void captureToolKeysSorted;

const CAPTURE_REFUSED = autolearnCaptureRefused.trim();

/** Why the capture runner stopped a capture before the model finished on its own. */
export type AutoLearnCaptureStop =
	| { reason: "turn-limit"; turns: number }
	| { reason: "repeated-tool-call"; toolName: string; count: number };

/** `tool` as the capture turn advertises it: the same request shape, and a call that runs nothing. */
function refusedCaptureTool(tool: AgentTool): AgentTool {
	const refused: AgentTool = {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		execute: async () => ({ content: [{ type: "text", text: CAPTURE_REFUSED }], isError: true }),
	};
	for (const key of CAPTURE_ADVERTISED_KEYS) if (tool[key] !== undefined) Object.assign(refused, { [key]: tool[key] });
	return refused;
}

/**
 * The capture turn's tools: the primary turn's list in its order, so the request keeps the primary prompt's cache
 * prefix, with every tool but the capture tools refused; capture tools the primary list lacks go last.
 */
export function captureToolList(primary: readonly AgentTool[], capture: readonly AgentTool[]): AgentTool[] {
	const allowed = new Map(capture.map(tool => [tool.name, tool]));
	const tools = primary.map(tool => allowed.get(tool.name) ?? refusedCaptureTool(tool));
	const advertised = new Set(primary.map(tool => tool.name));
	for (const tool of capture) if (!advertised.has(tool.name)) tools.push(tool);
	return tools;
}

/** Dependencies used to construct an isolated auto-learn capture agent. */
export interface AutoLearnCaptureRunnerOptions {
	sourceAgent: Agent;
	/** Read live for `autolearn.maxTurns` and the `model.toolCallLoopGuard.*` bound on the capture loop. */
	settings: Settings;
	/** Called once when the runner stops a capture: the detached run is otherwise invisible. */
	onCaptureStopped?: (stop: AutoLearnCaptureStop) => void;
	/** Resolves the capture tools per run, so live `autolearn.enabled` / backend changes apply. */
	captureTools: () => AgentTool[];
	createAgent: (options: AgentOptions) => Agent;
	/** The cache key the primary loop sends for `model`; falls back to the source agent's key, then its session id. */
	primaryPromptCacheKey?: (model: Model) => string | undefined;
	onPayload?: SimpleStreamOptions["onPayload"];
	onResponse?: SimpleStreamOptions["onResponse"];
	createSessionId?: () => string;
	/**
	 * Reports a successful skill mutation performed by the capture turn. The capture runs on a
	 * detached agent with no UI event bridge, so its tool cards are invisible; a host uses this to
	 * surface the mutation the same way a foreground `learn` / `manage_skill` call would.
	 */
	onSkillMutated?: (mutation: { name: string; action: "create" | "update" | "delete" }) => void;
}

/** A tool the provider runs itself (a refused copy could not stop it); resolved headers can switch one on. */
function hostRunsTool(model: Model, name: string): boolean {
	return model.api === "anthropic-messages" && anthropicHostRunsTool(model as Model<"anthropic-messages">, name);
}
/** The `details` object a tool returned, when it carries one (name/action for a skill mutation). */
function toolResultDetails(result: unknown): Record<string, unknown> | undefined {
	if (!result || typeof result !== "object" || !("details" in result)) return undefined;
	const { details } = result;
	return details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
}

/**
 * The skill mutation a `learn` / `manage_skill` result reports, when it completed one. `manage_skill`
 * names the skill as `name`, `learn` as `skill`; a refused shadowed create carries no action.
 */
function skillMutationFromDetails(
	details: Record<string, unknown>,
): { name: string; action: "create" | "update" | "delete" } | undefined {
	const name = typeof details.name === "string" ? details.name : details.skill;
	const action = details.action;
	if (typeof name !== "string" || (action !== "create" && action !== "update" && action !== "delete")) {
		return undefined;
	}
	return { name, action };
}

/** Build a private capture runner over a detached message snapshot and provider session. */
export function createAutoLearnCaptureRunner(
	options: AutoLearnCaptureRunnerOptions,
): (content: string, signal?: AbortSignal) => Promise<void> {
	return async (content, signal) => {
		const captureTools = options.captureTools();
		if (captureTools.length === 0 || signal?.aborted) return;
		// One snapshot of the source turn before any await: the primary keeps running while a capture is built.
		const source = options.sourceAgent.state;
		const sourceModel = source.model;
		if (!sourceModel) return;
		const sourceSystemPrompt = [...source.systemPrompt];
		const sourceThinkingLevel = source.thinkingLevel;
		const sourceDisableReasoning = source.disableReasoning;
		const sourceTools = [...source.tools];
		// The committed tool head the primary sends: live tool specs can differ from it while it is held.
		const sourceWire = options.sourceAgent.wireTools;
		const sourceMessages = [...source.messages];
		const sourceSentToolDefinitions = options.sourceAgent.copySentToolDefinitions();
		const capturePromptCacheKey =
			options.primaryPromptCacheKey?.(sourceModel) ??
			options.sourceAgent.promptCacheKey ??
			options.sourceAgent.sessionId;
		// Resolve headers once so the tool list and the request agree on which tools the host runs.
		const captureModel: Model = sourceModel.resolveHeaders
			? { ...sourceModel, resolveHeaders: undefined, headers: { ...(await sourceModel.resolveHeaders(signal)) } }
			: sourceModel;
		if (signal?.aborted) return;
		const hostRuns = (name: string) => hostRunsTool(captureModel, name);

		const captureSessionId = options.createSessionId?.() ?? Bun.randomUUIDv7();
		const captureProviderSessionState = new Map<string, ProviderSessionState>();
		const stripInheritedReasoning =
			captureModel.api === "openai-responses" ||
			(captureModel.api === "openrouter" && $env.PI_OPENROUTER_RESPONSES !== "0");
		const captureMessages = sourceMessages.map((message): AgentMessage => {
			if (message.role === "assistant") {
				let content = message.content;
				if (
					stripInheritedReasoning &&
					message.provider === captureModel.provider &&
					message.api === captureModel.api &&
					message.model === captureModel.id &&
					content.some(block => block.type === "thinking" && block.thinkingSignature !== undefined)
				) {
					// Fresh capture transport skips inherited native reasoning on its first request.
					// Keep that history stable when the transport warms; new capture reasoning is untouched.
					content = content.map(block =>
						block.type === "thinking" && block.thinkingSignature !== undefined
							? { ...block, thinkingSignature: undefined }
							: block,
					);
				}
				return { ...message, content, responseId: undefined, providerPayload: undefined };
			}
			if (message.role === "user" || message.role === "developer") {
				return { ...message, providerPayload: undefined };
			}
			return message;
		});
		const captureAgent = options.createAgent({
			initialState: {
				systemPrompt: sourceSystemPrompt,
				model: captureModel,
				thinkingLevel: sourceThinkingLevel,
				disableReasoning: sourceDisableReasoning,
				// A provider-executed tool is dropped instead: that costs the prefix only where the gateway search is on.
				tools: captureToolList(
					sourceTools.filter(tool => !hostRuns(tool.name)),
					captureTools,
				),
				messages: captureMessages,
			},
			sessionId: captureSessionId,
			// The primary's cache key; the provider session id stays the capture's own (#10869).
			promptCacheKey: capturePromptCacheKey,
			// Withdrawn tools the replayed history declares keep their sent definitions; host-run ones are dropped.
			sentToolDefinitions: sourceSentToolDefinitions.copy(name => !hostRuns(name)),
			providerSessionState: captureProviderSessionState,
			getApiKey: requestModel => options.sourceAgent.getApiKey?.(requestModel),
			onPayload: options.onPayload,
			onResponse: options.onResponse,
		});
		// The request declares the primary's pinned specs verbatim and in order, so it opens with the primary's
		// cached prefix; capture-only tools follow. The refused copies above are only what executes.
		if (sourceWire && sourceWire.modelKey === wireModelKey(captureModel)) {
			const own = captureAgent.commitWireTools();
			if (own) {
				const capturing = new Set(captureTools.map(tool => tool.name));
				const pinned = new Map([...sourceWire.standby, ...sourceWire.tools].map(tool => [tool.name, tool]));
				// A capture tool the primary withdrew stays declared with its pinned spec, now callable.
				const active = new Set(sourceWire.tools.map(tool => tool.name));
				captureAgent.setWireTools({
					...sourceWire,
					tools: [
						...sourceWire.tools.filter(tool => !hostRuns(tool.name)),
						// Live tools the held head does not declare stay undeclared, as on the primary.
						...own.tools
							.filter(tool => capturing.has(tool.name) && !active.has(tool.name))
							.map(tool => pinned.get(tool.name) ?? tool),
					],
					standby: sourceWire.standby.filter(tool => !hostRuns(tool.name) && !capturing.has(tool.name)),
					superseded: sourceWire.superseded?.filter(tool => !hostRuns(tool.name)),
				});
			}
		}
		captureAgent.setMetadataResolver(provider => options.sourceAgent.metadataForProvider(provider));
		// The capture runs detached from the primary session, so its tool cards never reach the UI.
		// Forward a successful skill mutation to the host so an automatic mint stays visible.
		if (options.onSkillMutated) {
			const report = options.onSkillMutated;
			captureAgent.subscribe(event => {
				if (event.type !== "tool_execution_end" || event.isError) return;
				const details = toolResultDetails(event.result);
				if (!details) return;
				if (event.toolName !== "learn" && event.toolName !== "manage_skill") return;
				const mutation = skillMutationFromDetails(details);
				if (mutation) report(mutation);
			});
		}
		// Stop repeats early, but bound the detached loop even when calls keep changing
		// or the repetition guard is disabled.
		const loopGuard = new SettingsToolCallLoopGuard();
		const maxTurns = cfgAutolearnMaxTurns.get(options.settings);
		let turns = 0;
		captureAgent.setOnTurnEnd((_messages, turnSignal, context) => {
			if (turnSignal?.aborted || !context?.willContinue) return;
			if (++turns >= maxTurns) {
				logger.warn("Auto-learn capture reached its model-turn limit; stopping capture", { turns });
				captureAgent.abort(new Error("Auto-learn capture reached its model-turn limit"));
				options.onCaptureStopped?.({ reason: "turn-limit", turns });
				return;
			}
			const detection = loopGuard.recordTurn(options.settings, context);
			if (!detection) return;
			logger.warn("Auto-learn capture tool-call loop detected; stopping capture", {
				kind: detection.kind,
				toolName: detection.toolName,
				count: detection.count,
			});
			captureAgent.abort(new Error(`Auto-learn capture repeated ${detection.toolName}`));
			options.onCaptureStopped?.({
				reason: "repeated-tool-call",
				toolName: detection.toolName,
				count: detection.count,
			});
		});
		const captureMessage: CustomMessage = {
			role: "custom",
			customType: "autolearn-nudge",
			content,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		// Everything before the nudge is the replayed source conversation.
		markSideRequestStart(captureMessage);
		const abortCapture = () => captureAgent.abort(signal?.reason);
		signal?.addEventListener("abort", abortCapture, { once: true });
		try {
			if (signal?.aborted) {
				abortCapture();
				return;
			}
			await captureAgent.prompt(captureMessage);
		} catch (error) {
			if (!signal?.aborted) throw error;
		} finally {
			signal?.removeEventListener("abort", abortCapture);
			for (const [providerKey, state] of captureProviderSessionState) {
				try {
					state.close();
				} catch (error) {
					logger.warn("Failed to close auto-learn capture provider state", {
						providerKey,
						error: String(error),
					});
				}
			}
			captureProviderSessionState.clear();
		}
	};
}
/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { ThinkingLevel } from '@oh-my-pi/pi-agent-core';
 * import { getBundledModel } from '@oh-my-pi/pi-catalog/models';
 * const { session } = await createAgentSession({
 *   model: getBundledModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: ThinkingLevel.High,
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   getApiKey: async () => Bun.env.MY_KEY,
 *   systemPrompt: ['You are helpful.'],
 *   tools: codingTools({ cwd: getProjectDir() }),
 *   skills: [],
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	registerLocalInferenceApi();
	const extensionRoots = options.extensionRoots?.();
	const explicit = extensionRoots?.explicit ?? options.additionalExtensionPaths ?? [];
	const mode = extensionRoots?.mode ?? (options.disableExtensionDiscovery ? "explicit-only" : "merge");
	return await withOmpExtensionRootScope(explicit, mode, () => createAgentSessionScoped(options));
}

async function createAgentSessionScoped(options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> {
	if (
		(options.systemPromptTemplate !== undefined || options.promptFiles?.systemPromptTemplateFile !== undefined) &&
		(options.customSystemPrompt !== undefined || options.promptFiles?.systemPromptFile !== undefined)
	) {
		throw new Error("systemPromptTemplate cannot be combined with a literal custom system prompt");
	}
	const agentRegistry = options.agentRegistry ?? AgentRegistry.global();
	const resolvedAgentId = options.agentId ?? options.parentTaskPrefix ?? MAIN_AGENT_ID;
	// A fresh spawn (`expectedAgentRef: null`) refuses an id another agent holds
	// before it writes anything: the transcript it was handed is then the holder's,
	// and the header rewrites below would land in it.
	if (options.expectedAgentRef === null && !(await freeAgentIdForSpawn(agentRegistry, resolvedAgentId))) {
		throw new AgentIdOwnedError(resolvedAgentId);
	}
	const cwd = options.cwd ?? getProjectDir();
	const agentDir = options.agentDir ?? getAgentDir();
	const eventBus = options.eventBus ?? new EventBus();
	const subagentEventBus = options.subagentEventBus ?? new EventBus();

	registerSshCleanup();
	registerEvalCleanup();

	const settings = await (options.settings ??
		options.settingsManager ??
		logger.time("settings", async () => (await Settings.init({ cwd, agentDir })).cloneForCwd(cwd)));
	// Discovery provider toggles and process-wide setting effects (theme, request limits, …)
	// follow the newest holder: each top-level session holds both on its settings until disposed,
	// then hands them back to the previous holder. Subagents and helper sessions never take them,
	// so a parent's live edits keep reaching discovery and effects.
	const bindsProcessState = options.bindProcessState !== false && !options.parentTaskPrefix && !options.taskDepth;
	const restoreProviderToggles = bindsProcessState
		? logger.time("initializeWithSettings", initializeWithSettings, settings)
		: undefined;
	const unbindSessionEffects = bindsProcessState ? bindEffects(settings) : undefined;
	// Until the session is handed back (its dispose wrapper then owns the process-state holds
	// and the credential listener), any startup failure below releases them.
	using startupCleanup = new DisposableStack();
	if (restoreProviderToggles) startupCleanup.defer(restoreProviderToggles);
	if (unbindSessionEffects) startupCleanup.defer(unbindSessionEffects);
	// Snapshot this session's effective configured lane onto its invocation scope
	// so startup sub-discovery sees the same complete policy that post-startup
	// reloads and recursively spawned children consume.
	// Inherited child roots stay linked to the owning session; top-level roots
	// use live settings so later discoveries still see scope changes.
	const buildSessionExtensionRoots =
		options.extensionRoots ??
		((): EffectiveExtensionRoots => ({
			explicit: options.additionalExtensionPaths ?? [],
			mode: options.disableExtensionDiscovery ? "explicit-only" : "merge",
			configured: cfgExtensions.get(settings),
			configuredLevel: settings.extensionsSourceLevel(),
		}));
	const extensionRoots = buildSessionExtensionRoots();
	setInvocationConfiguredExtensions(extensionRoots.configured, extensionRoots.configuredLevel);

	// Pin authStorage to modelRegistry.authStorage: ModelRegistry.getApiKey() routes refresh
	// failures through that instance, so any divergent storage handed to the bridge / mcpManager
	// / session would silently miss credential_disabled events.
	let modelRegistry =
		options.modelRegistry ??
		new ModelRegistry(
			options.authStorage ?? (await logger.time("discoverModels", discoverAuthStorage, agentDir, { settings, cwd })),
			path.join(agentDir, "models.yml"),
			{
				settings,
				cacheDbPath: getModelDbPath(agentDir),
			},
		);
	let prewalk = options.prewalk;
	let deferredPrewalk = options.deferredPrewalk;
	// Track whether we internally created the authStorage so we can close it
	// if construction fails before the session takes ownership.
	const ownsAuthStorage = !options.authStorage && !options.modelRegistry;
	const authStorage = modelRegistry.authStorage;
	if (options.authStorage && options.authStorage !== authStorage) {
		throw new Error(
			"options.authStorage and options.modelRegistry.authStorage must be the same instance when both are provided",
		);
	}
	// Subscribe before any getApiKey() call so startup model probes can't fire a
	// credential_disabled event past us. An embedder's constructor handler makes the
	// listener set non-empty from construction, which defeats AuthStorage's no-listener
	// buffer — so we can't rely on it to catch startup events for the extension runner.
	const startupCredentialDisabledEvents: CredentialDisabledEvent[] = [];
	let credentialDisabledTarget: ExtensionRunner | undefined;
	// Set once the session exists; the built-in warning covers disables from then on.
	let credentialNoticeSession: AgentSession | undefined;
	const unsubscribeCredentialDisabled = authStorage.credentials.onDisabled(event => {
		if (credentialNoticeSession) {
			const notice = formatCredentialDisabledNotice(event);
			if (notice) credentialNoticeSession.emitNotice("warning", notice, CREDENTIAL_DISABLED_NOTICE_SOURCE);
		}
		if (credentialDisabledTarget) {
			// Discard return: any handler error is routed through runner.onError listeners.
			void credentialDisabledTarget.emitCredentialDisabled(event);
		} else {
			startupCredentialDisabledEvents.push(event);
		}
	});
	startupCleanup.defer(unsubscribeCredentialDisabled);
	const deferredModelPatterns = Array.isArray(options.modelPattern)
		? options.modelPattern.map(pattern => pattern.trim()).filter(Boolean)
		: options.modelPattern?.trim()
			? [options.modelPattern.trim()]
			: [];
	const hasExplicitModel = options.model !== undefined || deferredModelPatterns.length > 0;
	const hydrateStartupModelCaches =
		options.hydrateStartupModelCaches ?? modelRegistry.createStartupModelCacheHydrator();
	const startStartupModelCacheHydration = (providers?: ReadonlySet<string>) => {
		const hydration = hydrateStartupModelCaches(providers);
		// A worker's owner call may reject before we reach the first reader.
		hydration.catch(() => {});
		return hydration;
	};
	let fullStartupModelCaches: Promise<void> | undefined;
	const hydrateFullStartupModelCaches = () => (fullStartupModelCaches ??= startStartupModelCacheHydration());
	// Start local cache I/O while cwd discovery runs, but wait for the journal
	// before naming resume providers. Unknown or unqualified selectors widen.
	const startupDefaultRole = settings.getModelRole("default");
	const startupProvider = options.model
		? options.hydrateStartupModelCaches && options.model.provider.toLowerCase()
		: !hasExplicitModel && cfgEnabledModels.get(settings).length === 0
			? getStartupModelRoleSelector(startupDefaultRole, settings)?.provider
			: undefined;
	// With a caller-supplied model and no CLI work to reuse, start only the
	// broad pass. In particular, worker mirrors need one owner RPC, not two.
	const startupProviderHydration = startupProvider
		? startStartupModelCacheHydration(new Set([startupProvider]))
		: undefined;
	if (
		!startupProvider &&
		(hasExplicitModel ||
			cfgEnabledModels.get(settings).length > 0 ||
			(startupDefaultRole && startupDefaultRole.trim() !== "default") ||
			!options.sessionManager?.getLeafId())
	) {
		void hydrateFullStartupModelCaches();
	}
	// Kick off workspace tree discovery early. The native workspace scan returns
	// both the rendered-tree input and the AGENTS.md directory-context index, so
	// startup does not perform a second recursive filesystem search. Subagents
	// inherit the parent's resolved values via options.
	const STARTUP_SCAN_DEADLINE_MS = 5000;
	const emptyWorkspaceTree: WorkspaceTree = {
		rootPath: cwd,
		rendered: "",
		truncated: false,
		totalLines: 0,
		agentsMdFiles: [],
	};
	const scanWorkspaceTree = (root: string): Promise<WorkspaceTree> => {
		const scan = logger.time("buildWorkspaceTree", () =>
			buildWorkspaceTree(root, { timeoutMs: STARTUP_SCAN_DEADLINE_MS }),
		);
		scan.catch(() => {});
		return scan;
	};
	// Undefined until needed: enabling `includeWorkspaceTree` mid-session scans
	// on the next prompt rebuild (see rebuildSystemPrompt).
	let workspaceTreePromise: Promise<WorkspaceTree> | undefined = options.workspaceTree
		? Promise.resolve(options.workspaceTree)
		: cfgIncludeWorkspaceTree.get(settings)
			? scanWorkspaceTree(cwd)
			: undefined;
	// Conversation, directory, and transcript epoch the current tree describes.
	// A rebuild after the conversation's cwd changes (`/move`, resuming a
	// session from another project) or a fresh transcript starts (`/clear`,
	// `/new`) rescans so the prompt reflects the tree on disk (e.g. after a
	// branch checkout). Every other rebuild keeps the conversation's own tree,
	// so its cached prompt prefix stays byte-stable: `workspaceTrees` hands a
	// resumed conversation back the scan it was last sent with, even when
	// another conversation rescanned in between. A tree the caller supplied is
	// theirs: it is never replaced by a scan.
	let workspaceTreeConversation: string | undefined;
	let workspaceTreeRoot = path.resolve(cwd);
	let workspaceTreeEpoch = 0;
	const workspaceTrees = new Map<string, { root: string; scan: Promise<WorkspaceTree> }>();
	// Tree from a mid-session scan; supersedes the startup value handed to subagents.
	let lateWorkspaceTree: WorkspaceTree | undefined;

	// Independent discoveries that depend only on cwd/agentDir — kicked off in parallel and awaited
	// at their respective consumer sites. Their work can overlap with model resolution, secret loading,
	// session-context build, tool creation, MCP discovery, and extension discovery.
	const excludeAgentsMd = options.excludeAgentsMd === true;
	const contextFileFilter = <T extends { path: string }>(files: T[]): T[] =>
		excludeAgentsMd ? withoutAgentsMd(files) : files;
	let pinnedRules = options.rules;
	let pinnedContextFiles = options.contextFiles
		? contextFileFilter(options.contextFiles)
		: options.noContextFiles
			? []
			: undefined;
	const contextFilesPromise = pinnedContextFiles
		? Promise.resolve(pinnedContextFiles)
		: logger.time("discoverContextFiles", discoverContextFiles, cwd, agentDir).then(contextFileFilter);
	contextFilesPromise.catch(() => {});
	// Races startup work against STARTUP_SCAN_DEADLINE_MS; `undefined` means it timed out. The
	// work keeps running in the background so caches still warm.
	const raceWithDeadline = async <T>(name: string, work: Promise<T>): Promise<T | undefined> => {
		let timedOut = false;
		const deadline = Promise.withResolvers<undefined>();
		// Cleared once the race settles: a pending timer would keep this whole startup
		// scope (settings, session, registries) reachable for the full deadline.
		const timer = setTimeout(() => {
			timedOut = true;
			deadline.resolve(undefined);
		}, STARTUP_SCAN_DEADLINE_MS);
		let result: T | undefined;
		try {
			result = await Promise.race([work, deadline.promise]);
		} finally {
			clearTimeout(timer);
		}
		if (timedOut) {
			logger.warn("Startup scan exceeded deadline; continuing without it", {
				name,
				timeoutMs: STARTUP_SCAN_DEADLINE_MS,
				cwd,
			});
		}
		return result;
	};
	// The lookup stats `.git` in every child of the cwd. A child that is a dead network mount
	// (an NFS mount whose server exited, e.g. a stale ovnfs checkout in /tmp) blocks that stat
	// forever, and every caller awaits this: session start and each prompt rebuild. Past the
	// deadline, go on without a repo context. A lookup still running is shared rather than
	// restarted, and once one has missed the deadline, rebuilds skip it: each retry would park
	// another stat (and an fs worker) on the dead mount and wait the full deadline again.
	const repoLookups = new Map<string, { lookup: Promise<ActiveRepoContext | null>; stuck: boolean }>();
	const resolveRepoContext = async (repoCwd: string) => {
		if (!cfgGitChildRepoDiscovery.get(settings)) return null;
		let entry = repoLookups.get(repoCwd);
		if (entry?.stuck) return null;
		if (!entry) {
			const lookup = resolveActiveRepoContext(repoCwd)
				.catch(err => {
					logger.debug("Failed to resolve active repo context", { err: String(err) });
					return null;
				})
				.finally(() => repoLookups.delete(repoCwd));
			entry = { lookup, stuck: false };
			repoLookups.set(repoCwd, entry);
		}
		const result = await raceWithDeadline("resolveActiveRepoContext", entry.lookup);
		if (result !== undefined) return result;
		entry.stuck = true;
		return null;
	};
	const activeRepoContextPromise = logger.time("resolveActiveRepoContext", resolveRepoContext, cwd);
	activeRepoContextPromise.catch(() => {});
	const watchdogFilesPromise = logger.time("discoverWatchdogFiles", () => discoverWatchdogFiles(cwd, agentDir));
	watchdogFilesPromise.catch(() => {});
	const advisorConfigsPromise = logger.time("discoverAdvisorConfigs", () => discoverAdvisorConfigs(cwd, agentDir));
	advisorConfigsPromise.catch(() => {});
	const promptTemplatesPromise = options.promptTemplates
		? Promise.resolve(options.promptTemplates)
		: logger.time("discoverPromptTemplates", discoverPromptTemplates, cwd, agentDir);
	promptTemplatesPromise.catch(() => {});
	const slashCommandsPromise = options.slashCommands
		? Promise.resolve(options.slashCommands)
		: logger.time("discoverSlashCommands", discoverSlashCommands, cwd);
	slashCommandsPromise.catch(() => {});
	const customCommandsPromise =
		options.disableExtensionDiscovery || options.restrictToolNames === true
			? Promise.resolve<CustomCommandsLoadResult>({ commands: [], errors: [] })
			: logger.time("discoverCustomCommands", loadCustomCommandsInternal, { cwd, agentDir });
	customCommandsPromise.catch(() => {});
	const skillsSettings = cfgSkills.get(settings);
	const disabledExtensionIds = cfgDisabledExtensions.get(settings);
	const discoveredSkillsPromise =
		options.skills === undefined
			? logger.time("discoverSkills", discoverSkills, cwd, agentDir, {
					...skillsSettings,
					disabledExtensions: disabledExtensionIds,
				})
			: undefined;
	discoveredSkillsPromise?.catch(() => {});

	// Agent identity and rule/custom-tool discovery depend only on options/cwd/agentDir;
	// kick off their filesystem scans in parallel with the other independent discoveries.
	const isSubagentSession = (options.taskDepth ?? 0) > 0 || Boolean(options.parentTaskPrefix);
	const agentKind: AgentKind = isSubagentSession ? SUB_AGENT_RULE_NAME : MAIN_AGENT_RULE_NAME;
	// Visuals (Mermaid, SVG figures, table charts) are drawn only in the top-level TUI transcript.
	const tuiTranscript = options.tuiTranscript === true && !isSubagentSession;
	const resolvedAgentName = (options.agentName ?? agentKind).trim().toLowerCase();
	const rawRulesPromise =
		options.rules !== undefined
			? Promise.resolve<{ items: Rule[]; warnings: string[] | undefined }>({
					items: options.rules,
					warnings: undefined,
				})
			: logger.time("discoverTtsrRules", () =>
					loadCapability<Rule>(ruleCapability.id, {
						cwd,
						agentDir,
						disabledExtensions: [...disabledExtensionIds],
					}),
				);
	rawRulesPromise.catch(() => {});
	const customToolPathsPromise =
		options.restrictToolNames === true
			? undefined
			: options.preloadedCustomToolPaths !== undefined
				? Promise.resolve(options.preloadedCustomToolPaths)
				: logger.time("discoverCustomToolPaths", () =>
						discoverCustomToolPaths([], cwd, agentDir, {
							// Explicit-only sessions keep tools of explicit extension roots only, like custom commands.
							ambient: !(options.extensionRoots
								? options.extensionRoots().mode === "explicit-only"
								: options.disableExtensionDiscovery),
						}),
					);
	customToolPathsPromise?.catch(() => {});
	if (
		isBuiltinTaskPlanned(
			{ settings, taskDepth: options.taskDepth, restrictToolNames: options.restrictToolNames },
			options.toolNames,
		)
	) {
		// TaskTool.create joins this scan only if its live cwd/extension scope
		// still matches; the first request never sees a partial agent roster.
		const taskAgents = logger.time("discoverTaskAgents", () =>
			TaskTool.discoverAgents({
				cwd: options.sessionManager?.getCwd() ?? cwd,
				effectiveExtensionRoots: buildSessionExtensionRoots,
			}),
		);
		taskAgents.catch(() => {});
	}

	const sessionManager =
		options.sessionManager ??
		(await logger.time("sessionManager", async () =>
			SessionManager.create(cwd, await SessionManager.getDefaultSessionDirAsync(cwd, agentDir)),
		));
	// The process agent dir's journal is resolved on every write. A session
	// rooted in another agent dir journals its idle recaps in that dir's
	// history.db, so they never reach the default journal or its archive.
	if (path.resolve(agentDir) !== path.resolve(getAgentDir())) {
		sessionManager.setRecapJournalPath(getHistoryDbPath(agentDir));
	}
	const configuredDirs = options.additionalDirectories
		? options.additionalDirectories
		: cfgWorkspaceAdditionalDirectories.get(settings);
	if (configuredDirs.length > 0) {
		// Merge with any roots restored from the session header (resume/fork), not replace.
		const existing = sessionManager.getAdditionalDirectories();
		const merged = [...new Set([...existing, ...configuredDirs])];
		await sessionManager.setAdditionalDirectories(merged);
	}
	const providerSessionId = options.providerSessionId ?? sessionManager.getSessionId();
	const taskPromptCacheKey = options.taskPromptCacheKey ?? sessionManager.getHeader()?.taskPromptCacheKey;
	if (taskPromptCacheKey !== undefined) await sessionManager.setTaskPromptCacheKey(taskPromptCacheKey);
	if (options.credentialSourceSessionId) {
		// A revived or resumed child already pins, in its own transcript, the accounts that
		// hold its conversation cache. Inheriting the parent's automatic sticky for those
		// providers would make seedCredentialPins defer to it (a live sticky for another
		// account wins) and cold-miss the child's whole prefix. An explicit parent pin is
		// the user's choice and still reaches the child.
		const ownPins = sessionManager.getCredentialPins();
		modelRegistry.authStorage.sessions.inherit(
			options.credentialSourceSessionId,
			providerSessionId,
			(provider, explicit) => explicit || !ownPins.has(provider),
		);
	}
	// From here on the session resolves every key through its pools; see
	// SessionAccountPoolScope. A startup failure leaves no session to lift them.
	const accountPoolScope = options.oauthAccountPools
		? new SessionAccountPoolScope(modelRegistry.authStorage, options.oauthAccountPools, providerSessionId)
		: undefined;
	if (accountPoolScope) {
		modelRegistry = accountPoolScope.registry(modelRegistry);
		startupCleanup.defer(() => accountPoolScope.release());
	}
	const forkCacheShapeChanged =
		options.model !== undefined ||
		options.modelPattern !== undefined ||
		options.thinkingLevel !== undefined ||
		options.systemPrompt !== undefined ||
		options.systemPromptTemplate !== undefined ||
		options.customSystemPrompt !== undefined ||
		options.appendSystemPrompt !== undefined ||
		options.promptFiles?.systemPromptFile !== undefined ||
		options.promptFiles?.systemPromptTemplateFile !== undefined ||
		options.promptFiles?.appendSystemPromptFile !== undefined ||
		options.toolNames !== undefined ||
		options.customTools !== undefined ||
		options.mcpTools !== undefined ||
		options.requireYieldTool === true;
	const inheritedPromptCacheKey =
		forkCacheShapeChanged || taskPromptCacheKey !== undefined
			? undefined
			: sessionManager.getHeader()?.providerPromptCacheKey;
	const providerPromptCacheKey =
		taskPromptCacheKey !== undefined && options.providerPromptCacheKeySource === "fork"
			? undefined
			: (options.providerPromptCacheKey ?? inheritedPromptCacheKey);
	const providerPromptCacheKeySource =
		options.providerPromptCacheKey !== undefined
			? (options.providerPromptCacheKeySource ?? "explicit")
			: providerPromptCacheKey !== undefined
				? "fork"
				: undefined;
	// Startup model *selection* only needs to know whether auth is configured for
	// a candidate's provider — never the resolved key bytes. Use the synchronous,
	// side-effect-free probe (`hasConfiguredAuth`): it refreshes no OAuth tokens,
	// executes no `!command` keys, and issues no auth-broker requests. Resolving the
	// real key here (`getApiKey`) blocks resume on those network paths — a slow or
	// unreachable OAuth/broker endpoint stalls startup for the full ~10s refresh
	// timeout per candidate (observed as a hang in `restoreSessionModel`). The real
	// key is resolved lazily per request via ModelRegistry.resolver.
	const hasModelAuth = (candidate: Model): boolean => modelRegistry.hasConfiguredAuth(candidate);

	const secretKeyDir = options.inheritedSecretKeyDir ?? options.agentDir;
	const secrets = new SessionSecrets(settings, agentDir, () => sessionManager.getCwd(), secretKeyDir);
	startupCleanup.defer(() => secrets.dispose());

	// An abnormal process exit after a non-terminal message tail is durable
	// evidence that the old process can no longer finish that turn. Preserve the
	// partial transcript and append one terminal aborted assistant record before
	// rebuilding runtime context. The helper is idempotent once that record exists.
	let existingBranch = logger.time("getSessionBranch", () => sessionManager.getBranch());
	const interruptedTurnAbort = createInterruptedTurnAbortMessage(existingBranch);
	if (interruptedTurnAbort) {
		for (const result of createInterruptedToolResults(existingBranch)) sessionManager.appendMessage(result);
		sessionManager.appendMessage(interruptedTurnAbort);
		existingBranch = logger.time("getRecoveredSessionBranch", () => sessionManager.getBranch());
	}
	let existingSession = logger.time("loadSessionContext", () => sessionManager.buildSessionContext());
	await secrets.load(existingBranch, options.inheritedNamedSecrets);
	const hasExistingSession = existingBranch.length > 0;
	// The host session's model preset decides its role models before any of them resolve.
	const recordedModelPreset = sessionManager.getModelPreset();
	let sessionModelPreset: SessionModelPreset | undefined;
	if (bindsProcessState) {
		sessionModelPreset = startupSessionModelPreset(settings, recordedModelPreset, options.modelPreset);
		settings.setSessionModelPreset(sessionModelPreset);
	}
	const hasThinkingEntry = existingSession.hasSavedThinkingEntry;
	const hasServiceTierEntry = existingBranch.some(entry => entry.type === "service_tier_change");

	// Saved model selectors use exact provider lookup, unlike configured model
	// patterns, which can also be raw aggregator IDs or resolve through aliases.
	const sessionModelStrings =
		!hasExplicitModel && hasExistingSession
			? getRestorableSessionModels(existingSession.models, sessionManager.getLastModelChangeRole())
			: [];
	const modelMatchPreferences = getModelMatchPreferences(settings);
	const defaultRoleValue = settings.getModelRole("default");
	const hasModelScope = cfgEnabledModels.get(settings).length > 0;
	const defaultSelector =
		!hasExplicitModel && !hasModelScope ? getStartupModelRoleSelector(defaultRoleValue, settings) : undefined;
	if (options.model) {
		if (startupProviderHydration) await startupProviderHydration;
	} else if (hasModelScope || hasExplicitModel || fullStartupModelCaches) {
		await hydrateFullStartupModelCaches();
	} else {
		const providers = new Set<string>();
		if (defaultSelector) providers.add(defaultSelector.provider);
		let needsFullCatalog = false;
		for (const selector of sessionModelStrings) {
			const provider = modelSelectorProviderHint(selector);
			if (provider) providers.add(provider);
			else needsFullCatalog = true;
		}
		if (needsFullCatalog) {
			await hydrateFullStartupModelCaches();
		} else {
			if (startupProvider) providers.delete(startupProvider);
			await Promise.all([
				startupProviderHydration,
				providers.size > 0 ? hydrateStartupModelCaches(providers) : undefined,
			]);
		}
	}

	let defaultRoleSpec: ResolvedModelRoleValue = {
		model: undefined,
		thinkingLevel: undefined,
		explicitThinkingLevel: false,
		warning: undefined,
	};
	if (!hasExplicitModel && defaultRoleValue && defaultRoleValue.trim() !== "default") {
		const scoped = defaultSelector
			? await tryResolveStartupModelRole(
					defaultSelector,
					modelRegistry,
					modelMatchPreferences,
					hydrateFullStartupModelCaches,
				)
			: undefined;
		// A path-scoped allow-list can change during hydration. A narrow
		// match was made in an open pool, so it cannot decide the restricted role.
		if (scoped && cfgEnabledModels.get(settings).length === 0) {
			defaultRoleSpec = scoped;
		} else {
			const allowedModels = await logger.time("resolveAllowedModels", async () => {
				await hydrateFullStartupModelCaches();
				return resolveAllowedModels(modelRegistry, settings, modelMatchPreferences);
			});
			defaultRoleSpec = logger.time("resolveDefaultModelRole", () =>
				resolveModelRoleValue(defaultRoleValue, allowedModels, {
					settings,
					matchPreferences: modelMatchPreferences,
				}),
			);
		}
	}
	let model = options.model;
	let modelFallbackMessage: string | undefined;
	let initialRetryFallback: InitialRetryFallbackState | undefined;
	let modelPatternRetryFallbackRole: string | undefined;
	let restoredSessionModelIndex = -1;
	let restoredSessionThinkingLevel: ConfiguredThinkingLevel | undefined;
	// On a startup retry fallback, the level its primary would have started at: what was asked for,
	// whatever the fallback itself runs at.
	let fallbackPrimaryThinkingLevel: ConfiguredThinkingLevel | undefined;
	let launchThinkingLevel = options.thinkingLevel;
	let launchNamesLevel = launchThinkingLevel !== undefined;
	let launchLevelChosen = options.thinkingLevelChosen === true;
	// What a startup retry fallback runs at when the launch level was typed for its primary.
	let launchFallbackThinkingLevel: ConfiguredThinkingLevel | undefined;
	if (!hasExplicitModel && !model && sessionModelStrings.length > 0) {
		logger.time("restoreSessionModel", () => {
			let failedSessionModel: string | undefined;
			for (let i = 0; i < sessionModelStrings.length; i++) {
				const sessionModelStr = sessionModelStrings[i];
				const restored = resolveSessionModelSelector(modelRegistry, sessionModelStr);
				if (restored) {
					model = restored.model;
					restoredSessionModelIndex = i;
					restoredSessionThinkingLevel = restored.thinkingLevel;
					break;
				}
				failedSessionModel ??= sessionModelStr;
			}
			if (failedSessionModel) {
				modelFallbackMessage = `Could not restore model ${failedSessionModel}`;
			}
		});
	}

	// If still no model, try settings default.
	// Skip settings fallback when an explicit model was requested.
	if (!hasExplicitModel && !model && defaultRoleSpec.model) {
		const settingsDefaultModel = defaultRoleSpec.model;
		logger.time("resolveSettingsDefaultModel", () => {
			// defaultRoleSpec.model already comes from modelRegistry.getAvailable(),
			// so re-validating auth here just repeats the expensive lookup path.
			model = settingsDefaultModel;
		});
	}

	const taskDepth = options.taskDepth ?? 0;

	// Resolves the session/agent thinking level using the same precedence we
	// apply at startup: explicit option → persisted session entry → restored
	// model selector suffix → the model's scope entry → default role's explicit selector → the host
	// session preset's defaultThinkingLevel → selected model's defaultLevel →
	// global settings default. A global `auto` is always
	// an explicit user choice (the setting defaults to a concrete level), so it
	// outranks the model's defaultLevel. Run again after extension role reclaim
	// so the final model's own defaults aren't masked by an earlier fallback
	// model's. `requested` is what later model switches start from; `level`
	// differs on a startup retry fallback, or where the model the session was
	// saved on decides what runs. Persistent effort ends on a model without it, except on a startup
	// retry fallback, whose primary may have it.
	const pickInitialThinking = (selectedModel: Model | undefined): SavedThinkingSelection => {
		const requestOn = (requested: ConfiguredThinkingLevel | undefined) =>
			initialRetryFallback ? requested : automaticThinkingLevel(selectedModel, requested);
		if (launchThinkingLevel !== undefined) {
			return {
				level: launchFallbackThinkingLevel ?? launchThinkingLevel,
				requested: options.requestedThinkingLevel ?? requestOn(launchThinkingLevel),
				userLevel: savedUserLevel(sessionManager),
			};
		}
		if (hasExistingSession && hasThinkingEntry) {
			const saved = savedThinkingSelection(existingSession, {
				model: selectedModel,
				ceiling: options.thinkingLevelCeiling,
				onRetryFallback: initialRetryFallback !== undefined,
				modelRegistry,
				sessionManager,
			});
			if (saved.level !== undefined) return { ...saved, requested: requestOn(saved.requested) };
		}
		const level =
			(hasThinkingEntry ? undefined : restoredSessionThinkingLevel) ?? pickNewSessionThinkingLevel(selectedModel);
		return {
			level,
			requested: requestOn(fallbackPrimaryThinkingLevel ?? level),
			userLevel: savedUserLevel(sessionManager),
		};
	};
	let startupScope = options.scopedModels;
	// The caller resolved its scope before extensions and discovery could add models: resolve it again before
	// a model that may come from them takes its entry's level.
	const refreshStartupScope = async (): Promise<void> => {
		const patterns =
			options.scopedModelPatterns ?? (options.scopedModelsFromSettings ? cfgEnabledModels.get(settings) : []);
		if (patterns.length === 0 || hasExistingSession) return;
		const scope = await resolveModelScope(patterns, modelRegistry, modelMatchPreferences, settings);
		startupScope = scope.map(entry => ({ model: entry.model, thinkingLevel: selectorThinkingLevel(entry) }));
	};
	const startupScopeLevel = (selectedModel: Model | undefined): ConfiguredThinkingLevel | undefined =>
		hasExistingSession
			? undefined
			: startupScope?.find(entry => routedModelsAreEqual(entry.model, selectedModel))?.thinkingLevel;
	const pickNewSessionThinkingLevel = (selectedModel: Model | undefined): ConfiguredThinkingLevel | undefined => {
		// The caller seeds the level of an `options.model` itself; one resolved here takes its own scope entry's.
		const scopeLevel = options.model === undefined ? startupScopeLevel(selectedModel) : undefined;
		const roleLevel = !hasExplicitModel && !hasThinkingEntry ? selectorThinkingLevel(defaultRoleSpec) : undefined;
		const presetLevel =
			sessionModelPreset && !hasThinkingEntry ? sessionModelPresetThinkingLevel(settings) : undefined;
		return newSessionThinkingLevel(
			selectedModel,
			scopeLevel ?? roleLevel ?? presetLevel,
			parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings)),
		);
	};
	let {
		level: thinkingLevel,
		requested: requestedThinkingLevel,
		userLevel: userThinkingLevel,
	} = pickInitialThinking(model);
	let autoThinking = thinkingLevel === AUTO_THINKING;
	// Concrete level the agent/session start with. With `auto` this is the
	// provisional level shown until the first per-turn classification resolves;
	// `auto` itself stays a session-only concept handled by AgentSession.
	let effectiveThinkingLevel: ThinkingLevel | undefined = concreteThinkingLevel(thinkingLevel);
	const prefetchCredentialUsage = (selected: Model, sessionId: string): void => {
		// Only warm the usage report; the request still owns credential eligibility and selection.
		void logger
			.time("prefetchCredentialUsage", () =>
				modelRegistry.authStorage.keys.prefetchUsage(selected.provider, sessionId, {
					baseUrl: selected.baseUrl,
					modelId: selected.id,
					accountIds: selected.accountAccess && Object.keys(selected.accountAccess),
				}),
			)
			.catch(error => {
				logger.debug("Startup credential usage prefetch failed", {
					provider: selected.provider,
					error: String(error),
				});
			});
	};
	if (model) {
		const resolvedModel = model;
		effectiveThinkingLevel = logger.time("resolveThinkingLevelForModel", () =>
			resolveConfiguredThinkingLevel(resolvedModel, thinkingLevel),
		);
		if (!options.deferInteractiveStartupWork) {
			void prewarmModelConnection(resolvedModel);
			prefetchCredentialUsage(resolvedModel, providerSessionId);
		}
	}

	// The terminal host can finish the catalog after paint on an ordinary
	// fresh launch. Other hosts and startup code that can list models keep
	// their complete offline snapshot before tool construction.
	const canDeferModelCaches =
		options.deferStartupModelCacheHydration === true &&
		options.hasUI === true &&
		options.modelRegistry !== undefined &&
		options.preloadedExtensions?.extensions.length === 0 &&
		options.preloadedExtensions.runtime.pendingProviderRegistrations.length === 0 &&
		!options.deferredExtensionPaths?.length &&
		!options.extensions?.length &&
		!options.customTools?.length &&
		!hasExistingSession &&
		!fullStartupModelCaches &&
		model !== undefined &&
		!hasModelScope &&
		!options.scopedModels?.length &&
		!deferredPrewalk &&
		!autoThinking &&
		!modelRegistry.hasLazyRuntimeMetadata(model.provider) &&
		!cfgAdvisorEnabled.get(settings) &&
		cfgMemoryBackend.get(settings) === "off" &&
		!modelGrantAdvertisementNeedsCatalog(settings);
	const startupCatalog = (async () => {
		if (canDeferModelCaches) {
			const revision = settings.revision;
			const generation = authStorage.credentials.generation;
			const noNativeJudge = await logger.time("modelRegistry:ruleOutNativeJudge", () =>
				modelRegistry.canRuleOutNativeJudgeAtStartup(isJudgmentApi),
			);
			if (noNativeJudge) {
				return { revision, generation };
			}
		}
		await hydrateFullStartupModelCaches();
		return undefined;
	})();
	startupCatalog.catch(() => {});

	// Re-derives the thinking level whenever startup settles on a different
	// model than the one (possibly none) the level above was resolved against,
	// so the settings default is clamped to the model's actual effort ladder.
	const adoptThinkingForModel = (selectedModel: Model | undefined): void => {
		({
			level: thinkingLevel,
			requested: requestedThinkingLevel,
			userLevel: userThinkingLevel,
		} = pickInitialThinking(selectedModel));
		autoThinking = thinkingLevel === AUTO_THINKING;
		effectiveThinkingLevel = logger.time("resolveThinkingLevelForModel", () =>
			resolveConfiguredThinkingLevel(selectedModel, thinkingLevel),
		);
	};

	let skills: Skill[];
	let skillWarnings: SkillWarning[];
	if (options.skills !== undefined) {
		skills = options.skills;
		skillWarnings = [];
	} else {
		const discovered = await (discoveredSkillsPromise ?? Promise.resolve({ skills: [], warnings: [] }));
		skills = discovered.skills;
		skillWarnings = discovered.warnings;
	}
	const explicitLoads = await Promise.all((options.skillPaths ?? []).map(skillPath => loadSkillPath(skillPath, cwd)));
	const explicitSkills = explicitLoads.flatMap(load => load.skills);
	if (explicitLoads.length > 0) {
		skillWarnings = [...skillWarnings, ...explicitLoads.flatMap(load => load.warnings)];
		skills = withExplicitSkills(skills, explicitSkills);
	}

	// Bucket discovered rules in one pass now that session history (for restored TTSR state) is ready.
	const discovered = await (async () => {
		const [{ TtsrManager }, rulesResult] = await Promise.all([import("./export/ttsr"), rawRulesPromise]);
		const ttsrSettings = cfgTtsr.get(settings);
		// Live source: enable/repeat/interrupt/context changes apply on the next check.
		const ttsrManager = new TtsrManager(() => cfgTtsr.get(settings));
		const { rulebookRules, alwaysApplyRules } = bucketRules(rulesResult.items, ttsrManager, {
			builtinRules: ttsrSettings.builtinRules,
			disabledRules: ttsrSettings.disabledRules,
			agentName: resolvedAgentName,
		});
		if (existingSession.injectedTtsrRules.length > 0) {
			ttsrManager.restoreInjected(existingSession.injectedTtsrRules);
		}
		return { ttsrManager, rulebookRules, alwaysApplyRules, allRules: rulesResult.items };
	})();
	const { ttsrManager, allRules } = discovered;
	// Mutable so the mid-session prompt rebuild (on /clear and /new) can re-discover
	// rules from disk, mirroring the context-file refresh below (issue #10940).
	// Rebuilding alone preserves injection state; a new transcript resets it.
	let rulebookRules = discovered.rulebookRules;
	let alwaysApplyRules = discovered.alwaysApplyRules;

	const [initialContextFiles, resolvedWorkspaceTree, watchdogFiles, initialActiveRepoContext, discoveredAdvisors] =
		await Promise.all([
			contextFilesPromise,
			raceWithDeadline("buildWorkspaceTree", workspaceTreePromise ?? Promise.resolve(emptyWorkspaceTree)),
			watchdogFilesPromise,
			activeRepoContextPromise,
			advisorConfigsPromise,
		]);
	let contextFiles = initialContextFiles;
	let toolRepoContext = initialActiveRepoContext;

	let agent: Agent;
	const effectiveGetApiKey =
		options.getApiKey ?? (requestModel => modelRegistry.resolver(requestModel, agent.sessionId));
	let session!: AgentSession;
	let hasSession = false;
	let hasRegistered = false;
	const restrictToolNames = options.restrictToolNames === true;
	// Unrestricted sessions always admit extension tools; restricted ones only on opt-in.
	const allowRestrictedExtensionTools = restrictToolNames && options.allowRestrictedExtensionTools === true;
	const admitsExtensionTools = !restrictToolNames || allowRestrictedExtensionTools;
	// The session tree shares one cost gate: a subagent is given its parent's; a root
	// session owns one that follows its session file. Read it per request, so a request
	// lands on the gate of the session file it was sent for.
	const currentCostGate = (): CostGateApi | undefined => session?.costGate ?? options.costGate;
	// Language servers run project code themselves: build scripts, the workspace's own TypeScript.
	const enableLsp = (options.enableLsp ?? !restrictToolNames) && isProjectTrusted();
	const lspReadOnly = options.lspReadOnly ?? restrictToolNames;
	// Every root owns its jobs and delivery sinks, even when another root is live.
	// Children use the exact manager passed by their parent; the singleton remains
	// only a legacy pointer to whichever root first installed it, never a routing fallback.
	const asyncJobManager =
		!options.parentTaskPrefix || !options.asyncJobManager
			? new AsyncJobManager({
					backgroundLifecycle: options.backgroundLifecycle,
					maxRunningJobs: () => Math.min(100, cfgAsyncMaxJobs.get(settings)),
				})
			: undefined;
	if (asyncJobManager) {
		const usagePurpose =
			(purpose: string): ModelJobWidgetAuthorOptions["onUsage"] =>
			(message, userPrompt) => {
				if (!message.usage) return;
				sessionManager.appendModelUsage(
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
						completion: completionRecord(userPrompt, message),
					},
					{ sessionId: sessionManager.getSessionId(), parentId: sessionManager.getLeafId() },
				);
			};
		const cheapModelOptions: Omit<ModelJobWidgetAuthorOptions, "onUsage"> = {
			settings,
			modelRegistry,
			sessionId: () => sessionManager.getSessionId(),
			costGate: currentCostGate,
			telemetry: () => agent?.telemetry,
			getSessionProvider: () => (agent?.state.model ?? model)?.provider,
			obfuscate: () => {
				const obfuscator = secrets.obfuscator;
				return obfuscator?.obfuscates() ? text => obfuscator.obfuscate(text) : undefined;
			},
		};
		// Unset, only a UI renders job widgets and captions, so headless sessions
		// keep the local fallback views and send no `widget`-role requests. An
		// explicit `async.widgets` decides everywhere, letting a protocol client
		// that renders `details.jobs[].widget` opt back in.
		const modelWidgets = cfgAsyncWidgets.isConfigured(settings)
			? cfgAsyncWidgets.get(settings)
			: options.hasUI === true;
		asyncJobManager.widgets = new JobWidgets({
			enabled: () => cfgAsyncWidgets.get(settings),
			author:
				options.jobWidgetAuthor ??
				(modelWidgets
					? createModelJobWidgetAuthor({ ...cheapModelOptions, onUsage: usagePurpose("job-widget") })
					: undefined),
			captioner:
				options.jobCaptionWriter ??
				(modelWidgets
					? createModelJobCaptionWriter({ ...cheapModelOptions, onUsage: usagePurpose("job-caption") })
					: undefined),
		});
	}
	const scopedAsyncJobManager = asyncJobManager ?? options.asyncJobManager;

	/** This agent's identity in the session tree's change journal. */
	const journalAgent = { agent: resolvedAgentId, parent: options.parentAgentId };
	/** The session tree's change journal; `null` while the session keeps no artifacts. */
	const changeJournal = (): ChangeJournal | null => {
		const dir = sessionManager.getArtifactsDir();
		return dir ? ChangeJournal.at(dir) : null;
	};
	const resolvedAgentDisplayName = options.agentDisplayName ?? agentKind;
	let registeredAgentRef: AgentRef | undefined;
	/**
	 * Forget the agent ref on teardown — unless it is a retained terminal ref.
	 * Parking disposes the session but keeps the ref addressable (history://,
	 * revive); a hard kill leaves it as a terminal `aborted` tombstone. Both are
	 * detached (session === null) by the time dispose runs, per the AgentRef
	 * invariant, so preserving them never keeps a disposed session reachable — an
	 * aborted ref that still holds a live session is a bug and is unregistered
	 * rather than handed to ensureLive. Only process teardown / a plain release
	 * unregisters.
	 */
	const unregisterUnlessParked = (): void => {
		const ref = registeredAgentRef;
		if (!ref || agentRegistry.get(resolvedAgentId) !== ref) return;
		if (ref.status === "parked" || (ref.status === "aborted" && !ref.session)) return;
		if (AgentLifecycleManager.global().isParking(resolvedAgentId, ref)) return;
		agentRegistry.unregister(resolvedAgentId, ref);
	};
	const evalKernelOwnerId = `agent-session:${Snowflake.next()}`;

	try {
		const getActiveModelString = (): string | undefined => {
			const activeModel = agent?.state.model;
			if (activeModel) return formatModelStringWithRouting(activeModel);
			if (model) return formatModelStringWithRouting(model);
			return undefined;
		};
		// Per-path mutation counter shared across edit/write tools. Late-diagnostics
		// entries capture it at fetch time and are dropped at injection if a newer
		// mutation (any tool) bumped it in the meantime.
		const fileMutationVersions = new Map<string, number>();
		const disposeCallbacks = new Set<() => void>();
		const activeToolNames = new Set<string>();
		const toolRegistry = new Map<string, Tool & Pick<ToolDefinition, "defaultInactive">>();
		const setActiveToolNames = (names: Iterable<string>): void => {
			activeToolNames.clear();
			for (const name of names) {
				activeToolNames.add(name);
			}
		};
		const toolSession: ToolSession = {
			get cwd() {
				return sessionManager.getCwd();
			},
			getActiveRepoRoot: () =>
				toolRepoContext && toolRepoContext.cwd === path.resolve(sessionManager.getCwd())
					? toolRepoContext.repoRoot
					: undefined,
			effectiveExtensionRoots: buildSessionExtensionRoots,
			get costGate() {
				return currentCostGate();
			},
			isToolActive: name => activeToolNames.has(name),
			setActiveToolNames,
			toolRegistry,
			hasUI: options.hasUI ?? false,
			canPromptUser: options.interactivePrompts ?? options.hasUI ?? false,
			advertiseHeadlessAsk: options.advertiseHeadlessAsk,
			advertiseVibeTools: options.advertiseVibeTools === true && isSubagentSession,
			settingsApproval: options.settingsApproval === true && !isSubagentSession,
			tuiTranscript,
			timedPromotion: options.timedPromotion ?? (options.printMode !== true || cfgAsyncPrintWake.get(settings)),
			backgroundLifecycle: options.backgroundLifecycle ?? "externalHost",
			waitShellJobs: options.waitShellJobs,
			strictJobScope:
				options.strictJobScope ??
				(isSubagentSession && (!options.parentAgentId || cfgTaskPendingJobs.get(settings) === "block")),
			// Explicit resolvers retain their existing pass-through contract. Ordinary
			// sessions inherit stored affinity into the child's own provider session.
			getApiKey: options.getApiKey,
			getCredentialSourceSessionId: options.getApiKey ? undefined : () => agent.sessionId,
			obfuscate: text => secrets.obfuscator?.obfuscate(text) ?? text,
			get additionalDirectories() {
				return sessionManager.getAdditionalDirectories();
			},
			enableLsp,
			lspReadOnly,
			enableIrc: restrictToolNames ? false : options.enableIrc,
			/**
			 * Frozen at the last system-prompt rebuild: a mid-session `/skillful`
			 * toggle rides the next turn's notice, never the tool prefix. The
			 * snapshot belongs to `SessionTools` (owner of the rebuild lifecycle);
			 * before SessionTools exists this defaults to the startup settings.
			 */
			get skillHintVisible() {
				return (
					session?.getSkillHintVisible() ??
					(cfgSkillful.get(settings) === true && (session?.skills ?? skills).length > 0)
				);
			},
			/** `find` hints frozen with the primary prompt; see `SessionTools.findHintVisible`. */
			get findHintVisible() {
				return session?.getFindHintVisible();
			},
			restrictToolNames,
			allowRestrictedExtensionTools,
			get hasEditTool() {
				if (options.hasEditTool !== undefined) return options.hasEditTool;
				const requestedToolNames = options.toolNames ? normalizeToolNames(options.toolNames) : undefined;
				return restrictToolNames
					? requestedToolNames?.includes("edit") === true
					: !requestedToolNames || requestedToolNames.includes("edit");
			},
			skipPythonPreflight: options.skipPythonPreflight,
			contextFiles,
			noContextFiles: options.noContextFiles,
			get workspaceTree() {
				return lateWorkspaceTree ?? resolvedWorkspaceTree;
			},
			get skills() {
				return session?.skills ?? skills;
			},
			get hiddenSkillNames() {
				return session?.hiddenSkillNames;
			},
			refreshSkills: () => session.refreshSkills(),
			skillRediscoveryHost: () => session.skillRediscoveryHost(),
			rules: allRules,
			activeRules: [...rulebookRules, ...alwaysApplyRules, ...ttsrManager.getRules()],
			eventBus,
			subagentEventBus,
			outputSchema: options.outputSchema,
			outputSchemaMode: options.outputSchemaMode,
			requireYieldTool: options.requireYieldTool,
			get prewalkOwnsTodo() {
				return session ? session.prewalkOwnsTodo : prewalk !== undefined || deferredPrewalk !== undefined;
			},
			taskDepth: options.taskDepth ?? 0,
			tanFork: options.tanFork === true,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			sessionManager,
			getEvalKernelOwnerId: () => evalKernelOwnerId,
			getEvalSessionId: () => session?.getEvalSessionId() ?? defaultEvalSessionId(toolSession),
			assertEvalExecutionAllowed: () => session?.assertEvalExecutionAllowed(),
			trackEvalExecution: (execution, abortController) =>
				session ? session.trackEvalExecution(execution, abortController) : execution,
			getSessionId: () => sessionManager.getSessionId?.() ?? null,
			getRootSessionId: () => options.rootSessionId,
			isDisposed: () => session?.isDisposed ?? false,
			getHindsightSessionState: () => session?.getHindsightSessionState(),
			getMnemopiSessionState: () => session?.getMnemopiSessionState(),
			getAgentId: () => resolvedAgentId,
			getAgentSession: () => session,
			promptCacheFanout: cfgTaskPromptCacheFanout.get(settings) ? new PromptCacheFanout() : undefined,
			getPromptCacheKey: () => {
				if (!session) return undefined;
				const model = session.agent.state.model;
				if (!model) return undefined;
				return session.sidePromptCacheKey(model);
			},
			getPromptCacheEntry: () => session?.promptCacheEntry,
			hasWakeAfterTurn: () => session?.hasWakeAfterTurn() ?? false,
			getToolByName: name => session?.getToolByName(name),
			getToolForEvalBridge: name => session?.getToolForEvalBridge(name),
			getAdvertisedEvalToolNames: () => session?.getAdvertisedEvalToolNames() ?? [],
			agentRegistry,
			// The global lifecycle releases through AgentRegistry.global(); wiring it
			// onto a caller-supplied registry would report a cancel while releasing an
			// unrelated global ref. With no lifecycle, explicit cancellation falls back to
			// dispose + unregister on the session's own registry.
			agentLifecycle: options.agentRegistry ? undefined : () => AgentLifecycleManager.global(),
			getSessionSpawns: () => options.spawns ?? "*",
			getSessionAgents: () => session?.getSessionAgents() ?? [],
			getNamedSecrets: () => (secrets.enabled ? (secrets.obfuscator?.getNamedSecrets() ?? []) : []),
			secretKeyDir,
			advertisedSessionAgents: () => session?.getAdvertisedSessionAgents() ?? [],
			advertisedPerCallModel: () => session?.getAdvertisedPerCallModel(),
			getModelString: () => (hasExplicitModel && model ? formatModelStringWithRouting(model) : undefined),
			getActiveModelString,
			getActiveModel: () => agent?.state.model ?? model,
			getThinkingLevel: () => session?.thinkingLevel,
			getServiceTierByFamily: () => session?.serviceTierByFamily,
			getImageAttachments: () => session?.getImageAttachments() ?? [],
			resolveVideoAttachment: videoId => session?.resolveVideoAttachment(videoId),
			getVideoInlineMediaBytes: () => session?.getVideoInlineMediaBytes() ?? 0,
			keepMediaFile: (absolutePath, kind) => persistSessionMediaFile(absolutePath, kind, sessionManager),
			getPlanModeState: () => session?.getPlanModeState(),
			getPlanReferencePath: () => session?.getPlanReferencePath() ?? "local://PLAN.md",
			getGoalModeState: () => session?.getGoalModeState(),
			getGoalRuntime: () => session?.goalRuntime,
			getUsageStatistics: () => sessionManager.getUsageStatistics(),
			getTurnBudget: () => sessionManager.getTurnBudget(),
			recordEvalSubagentUsage: output => sessionManager.recordEvalSubagentOutput(output),
			getClientBridge: () => session?.clientBridge,
			emitBeforeSubagentSpawn: (event, signal) =>
				session?.extensionRunner?.emitBeforeSubagentSpawn(event, signal) ?? Promise.resolve(undefined),
			queueDeferredDiagnostics: entry => session?.yieldQueue.enqueue(LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE, entry),
			openAsyncNotify: job => session?.openAsyncNotify(job) ?? (() => {}),
			queueServiceNotify: entry => session?.queueServiceNotify(entry),
			queueLaunchCompletion: notification =>
				session?.queueLaunchCompletion(notification) ??
				Promise.reject(new Error("Session unavailable for launch completion delivery")),
			registerDisposeCallback: callback => {
				disposeCallbacks.add(callback);
				return () => disposeCallbacks.delete(callback);
			},
			registerSessionChangeCallback: callback => session?.registerSessionChangeCallback(callback),
			bumpFileMutationVersion: path => {
				const next = (fileMutationVersions.get(path) ?? 0) + 1;
				fileMutationVersions.set(path, next);
				return next;
			},
			getFileMutationVersion: path => fileMutationVersions.get(path) ?? 0,
			recordFileChange: change => {
				const journal = changeJournal();
				// Session artifacts (local:// plans, outputs) are never commit material.
				if (!journal || change.path.startsWith(`${journal.dir}${path.sep}`)) return;
				const owner = change.agent ?? journalAgent;
				journal.recordChange({
					agent: owner.agent,
					parent: owner.parent,
					tool: change.tool,
					path: change.path,
					before: change.before,
					after: change.after,
				});
			},
			getTodoPhases: () => session.getTodoPhases(),
			setTodoPhases: phases => session.setTodoPhases(phases),
			commitTodoPhases: phases => session.commitTodoPhases(phases),
			applyTodoChange: (change, commit, signal) => session.applyTodoChange(change, commit, signal),
			getWorkPoolYieldItems: () => session?.getWorkPoolYieldItems() ?? [],
			workPoolWorker:
				options.workPoolWorker ?? extractSessionInit(sessionManager.getEntries())?.workPoolYieldItems !== undefined,
			getToolCallIntent: toolCallId => resolveToolCallIntent(session?.messages ?? [], toolCallId),
			getCallContext: (toolCallId, source) => {
				const messages = session?.messages ?? [];
				return buildCallContext(messages, toolCallId, source, resolveToolCallIntent(messages, toolCallId));
			},
			getContextMessages: () => convertToLlm(session?.messages ?? [], session?.model, secrets.obfuscator),
			noteEvalPreludeCall: name => session?.noteEvalPreludeCall(name),
			setWorkPoolYieldItems: items => session.setWorkPoolYieldItems(items),
			getCheckpointState: () => session.getCheckpointState(),
			setCheckpointState: state => session.setCheckpointState(state ?? undefined),
			getLastCompletedRewind: () => session.getLastCompletedRewind(),
			getToolChoiceQueue: () => session.toolChoiceQueue,
			buildToolChoice: name => {
				const m = session.model;
				return m ? buildNamedToolChoice(name, m) : undefined;
			},
			steer: msg =>
				session.agent.steer({
					role: "custom",
					customType: msg.customType,
					content: msg.content,
					display: false,
					details: msg.details,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			peekQueueInvoker: () => session.peekQueueInvoker(),
			peekPendingInvoker: () => session.peekPendingInvoker(),
			clearPendingInvokers: () => session.clearPendingInvokers(),
			peekPlanProposalHandler: () => session.peekPlanProposalHandler(),
			setPlanProposalHandler: handler => session.setPlanProposalHandler(handler),
			allocateOutputArtifact: async () => {
				try {
					return await sessionManager.allocateArtifactPath();
				} catch {
					return {};
				}
			},
			getArtifactManager: () => sessionManager.getArtifactManager(),
			settings,
			authStorage,
			modelRegistry,
			// Children (subagents) inherit this; `sessionId` is the live effective session,
			// which `/fresh` and `/new` rotate, so their spans stay in the parent's session.
			getTelemetry: () =>
				agent?.telemetry && {
					...agent.telemetry,
					sessionId: telemetrySessionId(agent.telemetry, agent.sessionId),
				},
			// Late-bound: the session is constructed after this object; completion()
			// and other oneshots record here so their frames surface in `/debug`.
			get rawSseDebugBuffer() {
				return session?.rawSseDebugBuffer;
			},
			// Tools and nested subagents use this root's manager, never another root's singleton.
			asyncJobManager: scopedAsyncJobManager,
		};
		// The Spotlight experiment starts before the first prompt build: its shaping rule rides the system prompt
		// and its shaping replaces the native read summarizer / bash minimizer for the session.
		// Helper sessions (security scan, spec generation) stay out of it.
		const spotlightExperiment =
			options.bindProcessState === false
				? undefined
				: startSpotlightExperiment(settings, sessionManager, () => toolSession.getActiveModel?.()?.provider);
		if (spotlightExperiment) toolSession.spotlight = spotlightExperiment;
		let browserPrelude: EvalPreludeDefinition | undefined;
		let computerPrelude: EvalPreludeDefinition | undefined;
		let ratchetPrelude: EvalPreludeDefinition | undefined;
		let archivePrelude: EvalPreludeDefinition | undefined;
		let commitPrelude: EvalPreludeDefinition | undefined;
		let dsmPrelude: EvalPreludeDefinition | undefined;
		// MCP servers as eval globals: every server under `mcp.evalNamespaces` (exclusive), plus servers
		// with more than `mcp.namespaceThreshold` tools (auto-namespaced). The catalog is built with the
		// skill description catalog below; until then (and before any MCP tool exists) no namespace is listed.
		const bindsMcpToEval = (): boolean => !restrictToolNames && cfgMcpEvalNamespaces.get(settings);
		const mcpNamespaceThreshold = (): number => (restrictToolNames ? 0 : cfgMcpNamespaceThreshold.get(settings));
		// oxlint-disable-next-line prefer-const -- captured by getEvalPreludes before assignment
		let mcpNamespaces: MCPEvalNamespaceCatalog | undefined;
		let initialEvalBoundToolNames: readonly string[] = [];
		const getEvalPreludes = (): readonly EvalPreludeDefinition[] => {
			if (restrictToolNames || !toolRegistry.has("eval") || !activeToolNames.has("eval")) return [];
			const builtins: EvalPreludeDefinition[] = [];
			if (cfgBrowserEnabled.get(settings)) {
				browserPrelude ??= createBrowserPrelude(toolSession);
				builtins.push(browserPrelude);
			}
			if (cfgComputerEnabled.get(settings)) {
				if (!computerPrelude) {
					const { createComputerPrelude } = require("./tools/computer") as typeof import("./tools/computer");
					computerPrelude = createComputerPrelude(toolSession);
				}
				builtins.push(computerPrelude);
			}
			if (cfgRatchetEnabled.get(settings)) {
				ratchetPrelude ??= createRatchetPrelude(toolSession);
				builtins.push(ratchetPrelude);
			}
			if (cfgArchiveEnabled.get(settings)) {
				archivePrelude ??= createArchivePrelude(toolSession);
				builtins.push(archivePrelude);
			}
			if (cfgCommitEnabled.get(settings)) {
				commitPrelude ??= createCommitPrelude(toolSession);
				builtins.push(commitPrelude);
			}
			if (cfgDisasmBackend.get(settings) !== undefined) {
				dsmPrelude ??= createDsmPrelude(toolSession);
				builtins.push(dsmPrelude);
			}
			const enabled = getEnabledEvalPreludes(builtins);
			if (!mcpNamespaces) return enabled;
			const evalBound = (hasSession ? session.getEvalBoundToolNames() : initialEvalBoundToolNames).flatMap(name => {
				const tool = toolRegistry.get(name);
				return tool ? [tool] : [];
			});
			const taken = new Set(enabled.flatMap(prelude => [prelude.name, ...prelude.exports]));
			return [...enabled, ...mcpNamespaces.preludes(evalBound, { taken, groupAbove: mcpNamespaceThreshold() })];
		};
		toolSession.getEvalPreludes = getEvalPreludes;
		// SessionTools owns the advertised snapshot; before it exists the base
		// prompt is built from, and therefore advertises, the live set.
		toolSession.getAdvertisedEvalPreludes = () => session?.getAdvertisedEvalPreludes() ?? getEvalPreludes();

		// Wire process-wide internal URL singletons owned by their real classes.
		// Top-level sessions that bind process state install the active snapshots;
		// subagents inherit them, and helper sessions leave the host's.
		// Artifact and agent-output URLs resolve via `AgentRegistry.global()` —
		// the protocol handlers walk each ref's `sessionManager.getArtifactsDir()`,
		// which collapses to the parent's dir for subagents (they adopt the
		// parent's ArtifactManager) so one lookup hits everything.
		const getArtifactsDir = () => sessionManager.getArtifactsDir();
		if (bindsProcessState) {
			setActiveSkills(skills);
			// Include TTSR rules so `rule://<name>` can resolve them too. They are
			// registered with the manager and bucketed out before rulebook/always,
			// so without this a TTSR-only rule (e.g. a triggered builtin) is not
			// addressable and `rule://` reports "Available: none".
			setActiveRules([...rulebookRules, ...alwaysApplyRules, ...ttsrManager.getRules()]);
		}
		if (!options.parentTaskPrefix && asyncJobManager && !AsyncJobManager.instance()) {
			AsyncJobManager.setInstance(asyncJobManager);
		}
		const localProtocolOptions = options.localProtocolOptions ?? {
			getArtifactsDir,
			getSessionId: () => sessionManager.getSessionId?.() ?? null,
		};
		if (options.localProtocolOptions && !options.parentTaskPrefix) {
			LocalProtocolHandler.setOverride(options.localProtocolOptions);
		}
		toolSession.getArtifactsDir = getArtifactsDir;
		toolSession.localProtocolOptions = localProtocolOptions;
		toolSession.agentOutputManager = new AgentOutputManager(getArtifactsDir, {
			settings,
			parentPrefix: options.parentTaskPrefix,
			sessionStorage: sessionManager.getStorage(),
			// A subagent's artifacts dir is its root's; its own children are written beside its session file.
			getSessionFile: () => sessionManager.getSessionFile(),
		});

		const nativeJudgeAbsence = await startupCatalog;
		const stillRulesOutNativeJudge = () =>
			nativeJudgeAbsence !== undefined &&
			nativeJudgeAbsence.revision === settings.revision &&
			nativeJudgeAbsence.generation === authStorage.credentials.generation;
		if (!stillRulesOutNativeJudge()) await hydrateFullStartupModelCaches();
		if (!options.modelRegistry) modelRegistry.refreshInBackground();
		// Auto-find normally reads the ordered, cross-provider judge chain.
		// A negative proof makes that read unnecessary, not a later roster fixup.
		await logger.time(
			"createAllTools",
			createTools,
			toolSession,
			options.toolNames,
			nativeJudgeAbsence && {
				resolveAutoFind: async () => {
					if (stillRulesOutNativeJudge()) return false;
					await hydrateFullStartupModelCaches();
					return isFindEnabled(toolSession);
				},
			},
		);
		const initialBrowserPreludeAvailable = shouldFilterBrowserMCPForPrelude({
			restrictToolNames,
			browserEnabled: cfgBrowserEnabled.get(settings),
			evalRegistered: toolRegistry.has("eval"),
			evalActive: activeToolNames.has("eval"),
		});

		// Restricted sessions cannot inherit or discover MCP capabilities.
		const mcpServers = options.mcpServers;
		const enableMCP = !restrictToolNames && (options.enableMCP ?? true) && mcpServers?.length !== 0;
		// Daemon-hosted MCP servers (see mcp/host/contract.ts). The mode is process
		// state read whenever a server is attached, so like the shared-LSP mode below
		// only a session that binds process state holds it, until disposed. Taken
		// before discovery so the first connects already go to the shared host. The test
		// runner must never reach, or spawn, the user's daemon: its sessions hold sharing off.
		const mcpShareable = enableMCP && !isBunTestRuntime();
		const sharedMcp = bindsProcessState ? holdSharedMcp(mcpShareable && cfgMcpShared.get(settings)) : undefined;
		if (sharedMcp) {
			// Released on dispose, and by a startup that fails before any session exists to dispose.
			disposeCallbacks.add(sharedMcp.release);
			startupCleanup.defer(sharedMcp.release);
		}
		const mcpIdleStopMs = cfgMcpIdleStopMinutes.get(settings) * 60_000;
		let mcpManager: MCPManagerApi | undefined = enableMCP ? options.mcpManager : undefined;
		// A subagent worker thread never connects MCP servers itself: it reuses the main thread's manager.
		if (enableMCP && !mcpManager && !isMainThread()) mcpManager = MCPManager.instance();
		if (mcpManager) mcpManager = scopeMCPManager(mcpManager, mcpServers);
		/** Manager this session created by running discovery (it owns its callbacks); unset when reused. */
		let ownedMcpManager: MCPManager | undefined;
		toolSession.mcpManager = mcpManager;
		toolSession.mcpToolScope = options.mcpToolScope;
		toolSession.mcpServers = mcpServers;
		toolSession.syncMCPTools = options.syncMCPTools;
		toolSession.enableMCP = enableMCP;
		const ownsMCPDiscovery = enableMCP && !mcpManager && mcpServers === undefined;
		const deferMCPDiscoveryForUI = ownsMCPDiscovery && options.hasUI === true;
		const initialMcpManagerTools: CustomTool[] = [];
		let startDeferredMCPDiscovery: ((liveSession: AgentSession) => Promise<void>) | undefined;
		let startupMcpSuperseded = false;
		/** Startup-deferred discovery in flight; an owned-manager reload waits for it so stale results never land after. */
		let initialMcpDiscovery: Promise<void> | undefined;
		const onMCPStatus = (event: McpConnectionStatusEvent) => {
			if (!options.hasUI || cfgStartupQuiet.get(settings)) return;
			if (event.type === "connecting" && event.serverNames.length === 0) return;
			eventBus.emit(MCP_CONNECTION_STATUS_EVENT_CHANNEL, event);
		};
		const mcpDiscoverOptions = {
			onStatus: onMCPStatus,
			startupTimeoutMs: cfgMcpStartupTimeoutMs.get(settings),
			enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
			// Filter Exa MCP servers native Exa search already covers; the session's own settings and credentials decide that.
			filterExa: true,
			settings,
			// Filter browser MCP only when Eval can expose the built-in browser prelude.
			filterBrowser: initialBrowserPreludeAvailable,
			builtinTransforms: resolveMCPTransformContext(settings, {
				evalActive: toolRegistry.has("eval") && activeToolNames.has("eval"),
			}),
			extensionRoots: buildSessionExtensionRoots(),
			allowedServers: cfgMcpAllowedServers.get(settings),
		};
		if (ownsMCPDiscovery && isMainThread()) {
			if (deferMCPDiscoveryForUI) {
				const deferredMCPManager = new MCPManager(cwd, undefined, mcpIdleStopMs);
				ownedMcpManager = deferredMCPManager;
				mcpManager = deferredMCPManager;
				deferredMCPManager.setAuthStorage(authStorage);
				toolSession.mcpManager = deferredMCPManager;

				if (cfgMcpNotifications.get(settings)) {
					deferredMCPManager.setNotificationsEnabled(true);
				}
				startDeferredMCPDiscovery = liveSession => {
					if (initialMcpDiscovery) return initialMcpDiscovery;
					if (startupMcpSuperseded || liveSession.isDisposed) return Promise.resolve();
					// Each configured server's first mount, whether discovery or a later `onToolsChanged`
					// (a slow or retried connect) brings it, is part of this startup, not a change.
					liveSession.setMCPStartupMounts(toolName => deferredMCPManager.isStartupMount(toolName));
					const discovery = (async () => {
						try {
							const mcpResult = await logger.time("discoverAndLoadMCPTools", () =>
								deferredMCPManager.discoverAndConnect({
									...mcpDiscoverOptions,
									enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
									startup: true,
								}),
							);
							// The session can be torn down while servers are still connecting.
							// Don't resurrect tools on a disposed session, and don't leak the
							// server leases the connect just took.
							if (liveSession.isDisposed) {
								await deferredMCPManager.disconnectAll();
								return;
							}
							logMCPLoadErrors(mcpResult.errors);
							// Connected MCP tools are
							// enabled and mounted as tool commands right away, so a turn whose
							// wait runs out still carries them.
							await liveSession.refreshMCPTools(mcpResult.tools);
							// Discovery returns after the startup window while slower servers keep
							// connecting. Give them the first turn's wait budget, then publish the
							// final snapshot so that turn's prompt carries their instructions too.
							await deferredMCPManager.waitForStartup(MCP_DISCOVERY_TURN_WAIT_MS);
							if (liveSession.isDisposed) return;
							await liveSession.refreshMCPTools(deferredMCPManager.getTools());
						} catch (error) {
							logger.error("MCP tool load failed", {
								path: ".mcp.json",
								error: error instanceof Error ? error.message : String(error),
							});
						}
					})();
					initialMcpDiscovery = discovery;
					return discovery;
				};
			} else {
				const mcpResult = await logger.time("discoverAndLoadMCPTools", discoverAndLoadMCPTools, cwd, {
					...mcpDiscoverOptions,
					idleStopMs: mcpIdleStopMs,
					authStorage,
				});
				const discoveredMCPManager = mcpResult.manager;
				// Its servers hold host leases from here on; a startup that fails before a
				// session owns the manager must give them back.
				startupCleanup.defer(() => {
					void discoveredMCPManager.disconnectAll().catch(() => {});
				});
				ownedMcpManager = discoveredMCPManager;
				mcpManager = discoveredMCPManager;
				toolSession.mcpManager = discoveredMCPManager;

				if (cfgMcpNotifications.get(settings)) {
					discoveredMCPManager.setNotificationsEnabled(true);
				}

				// Log MCP errors
				for (const { path, error } of mcpResult.errors) {
					logger.error("MCP tool load failed", { path, error });
				}

				// MCP tools are LoadedCustomTool, extract the tool property while
				// retaining their origins for initial registry ownership.
				const loadedMcpTools = mcpResult.tools.map(loaded => loaded.tool);
				initialMcpManagerTools.push(...loadedMcpTools);
			}
		}
		// Only top-level sessions own the global MCPManager. Subagents already
		// receive the parent's manager via `options.mcpManager`, and reassigning
		// the singleton to the same value is a no-op — keep the gate explicit
		// to mirror the AsyncJobManager ownership rule.
		if (mcpManager instanceof MCPManager && !options.parentTaskPrefix) MCPManager.setInstance(mcpManager);

		const builtInToolNames = [...toolRegistry.keys()];
		let customToolPaths: ToolPathWithSource[] = [];
		const inlineExtensions: ExtensionFactory[] = [];
		/** The startup cwd's file custom tools; loaded below as that cwd's custom-tool generation. */
		let customToolsFactory: ExtensionFactory | undefined;
		let startupMcpToolsFactory: ExtensionFactory | undefined;
		if (!restrictToolNames) {
			// Discover custom tools from `.omp/tools/`, `.claude/tools/`, plugins, etc.
			// Subagents reuse the parent's scan via `preloadedCustomToolPaths` to skip
			// the FS walk, but ALWAYS re-call `loadCustomTools` here so factories bind
			// to THIS session's `CustomToolAPI` (cwd, exec, pushPendingAction, UI).
			// Forwarding the parent's `LoadedCustomTool[]` directly would route tool
			// execution back through the parent — wrong for isolated tasks and for
			// pending-action queueing.
			customToolPaths = await (customToolPathsPromise ?? Promise.resolve<ToolPathWithSource[]>([]));
			if (customToolPaths.length > 0) await hydrateFullStartupModelCaches();
			const customToolsLoadResult = await logger.time("loadCustomTools", () =>
				loadCustomTools(customToolPaths, cwd, builtInToolNames, action => queueResolveHandler(toolSession, action)),
			);
			for (const { path, error } of customToolsLoadResult.errors) {
				logger.error("Custom tool load failed", { path, error });
			}
			customToolsFactory = createFileCustomToolsExtension(customToolsLoadResult.tools);

			inlineExtensions.push(...(options.extensions ?? []));
			inlineExtensions.push(...(options.topLevelExtensions ?? []));
			inlineExtensions.push(createAutoresearchExtension);
			// Discovered MCP tools register through their own extension; the file custom
			// tools stay a separate per-cwd extension so a cwd change can swap them alone.
			if (initialMcpManagerTools.length > 0) {
				startupMcpToolsFactory = createCustomToolsExtension([...initialMcpManagerTools]);
				inlineExtensions.push(startupMcpToolsFactory);
			}
		}
		// Forward the path list (NOT the loaded tools) to subagents so they
		// re-bind under their own `CustomToolAPI` while skipping the FS scan.
		toolSession.customToolPaths = customToolPaths;

		// Load extensions. Four paths:
		//   1. `preloadedExtensions` (CLI): caller already loaded — reuse the
		//      Extension instances. Shallow-clone `extensions` so the inline
		//      push below cannot mutate the caller's array. `runtime` is shared
		//      so flag values set pre-creation flow into the live session.
		//   2. `preloadedPreparedExtensions` (subagent): caller imported modules;
		//      re-bind their factories to THIS session's ExtensionAPI without
		//      evaluating the same module graph again.
		//   3. `preloadedExtensionPaths`: compatibility fallback for callers that
		//      only have paths; imports and binds them for this session.
		//   4. No preload: run the full session discovery.
		// `disableExtensionDiscovery` is honored implicitly: a caller that set
		// the flag and pre-resolved the result already reflects that choice.
		let extensionPaths: string[];
		let extensionsResult: LoadExtensionsResult;
		if (!restrictToolNames && options.preloadedExtensions) {
			extensionsResult = {
				...options.preloadedExtensions,
				extensions: [...options.preloadedExtensions.extensions],
				preparedExtensions: options.preloadedExtensions.preparedExtensions?.slice(),
			};
			// Capture paths for downstream forwarding; filter inline-factory
			// entries (`<inline-N>`) — those are per-session, not source paths.
			extensionPaths = extensionsResult.extensions.map(ext => ext.resolvedPath).filter(isFilesystemSourcePath);
		} else if (restrictToolNames || options.preloadedPreparedExtensions) {
			// Restricted children retain parent hooks, not ambient discovery, new
			// extension inputs, or parent-bound instances. Their tools are admitted only
			// with `allowRestrictedExtensionTools`.
			const preparedExtensions = options.preloadedPreparedExtensions ?? [];
			// As above, `<inline-N>` source ids are not source paths: a child falling back to
			// this list would try to import them as modules.
			extensionPaths = preparedExtensions
				.filter(prepared => isFilesystemSourcePath(prepared.resolvedPath))
				.map(prepared => prepared.path);
			extensionsResult = await logger.time(
				"bindPreparedExtensions",
				bindPreparedExtensions,
				preparedExtensions,
				cwd,
				eventBus,
			);
			for (const { path, error } of extensionsResult.errors) {
				logger.error("Failed to bind extension", { path, error });
			}
		} else if (options.preloadedExtensionPaths) {
			extensionPaths = options.preloadedExtensionPaths;
			extensionsResult = await logger.time("loadExtensions", loadExtensions, extensionPaths, cwd, eventBus);
			for (const { path, error } of extensionsResult.errors) {
				logger.error("Failed to load extension", { path, error });
			}
		} else {
			extensionPaths = await logger.time("discoverSessionExtensionPaths", () =>
				discoverSessionExtensionPaths(options, cwd, settings),
			);
			extensionsResult = await logger.time("loadExtensions", loadExtensions, extensionPaths, cwd, eventBus);
			for (const { path, error } of extensionsResult.errors) {
				logger.error("Failed to load extension", { path, error });
			}
		}
		// Forward the source-path list (NOT the loaded instances) so subagents
		// rebuild their own session-scoped extensions.
		toolSession.extensionPaths = extensionPaths;

		// Inline source ids must remain stable when caller factories are rebound in
		// child sessions. Start after any prepared inline sources so SDK-provided
		// factories (autoresearch/custom tools) keep the same ids as the parent.
		let nextInlineExtensionIndex = 0;
		for (const extension of extensionsResult.extensions) {
			const match = /^<inline-(\d+)>$/.exec(extension.path);
			if (match) {
				nextInlineExtensionIndex = Math.max(nextInlineExtensionIndex, Number(match[1]) + 1);
			}
		}

		// Load inline extensions from factories. Only caller-provided `extensions` are
		// prepared for child sessions: in-process children (`/tan`, subagents) rebind the
		// factory itself, while worker threads, which cannot import an `<inline-N>` source
		// id, report it instead (see `thread/services/integrations`). `topLevelExtensions`
		// and this session's own autoresearch/custom-tool factories stay with this session.
		const rebindableInlineExtensionCount = options.extensions?.length ?? 0;
		if (inlineExtensions.length > 0) {
			for (let i = 0; i < inlineExtensions.length; i++) {
				const factory = inlineExtensions[i];
				const sourceId = `<inline-${nextInlineExtensionIndex++}>`;
				const loaded = await loadExtensionFromFactory(factory, cwd, eventBus, extensionsResult.runtime, sourceId);
				extensionsResult.extensions.push(loaded);
				if (i < rebindableInlineExtensionCount) {
					extensionsResult.preparedExtensions ??= [];
					extensionsResult.preparedExtensions.push({
						path: sourceId,
						resolvedPath: sourceId,
						factory,
						error: null,
					});
				}
			}
		}
		// File custom tools load per cwd: each cwd this session is scoped to gets one
		// generation (an extension bound to that cwd), and only the session cwd's stays
		// active (see the project-scope reconcile below).
		const customToolGenerations = new Map<
			string,
			{ extension: Extension | undefined; paths: ToolPathWithSource[] }
		>();
		if (!restrictToolNames) {
			const scopeKey = path.resolve(cwd);
			const extension = customToolsFactory
				? await loadExtensionFromFactory(
						customToolsFactory,
						cwd,
						eventBus,
						extensionsResult.runtime,
						customToolsSourceId(scopeKey),
					)
				: undefined;
			if (extension) extensionsResult.extensions.push(extension);
			customToolGenerations.set(scopeKey, { extension, paths: customToolPaths });
		}
		const startupCustomToolExtension = customToolGenerations.get(path.resolve(cwd))?.extension;
		const reloadInlineExtensions = extensionsResult.extensions.flatMap(
			({ path, resolvedPath, factory }): PreparedExtension[] =>
				factory && path !== startupCustomToolExtension?.path ? [{ path, resolvedPath, factory, error: null }] : [],
		);
		const deferredExtensionPaths = restrictToolNames ? [] : (options.deferredExtensionPaths ?? []);
		// Deferred extensions append to the forwarded lists after the session
		// captured them, so subagents and forks still inherit them.
		if (deferredExtensionPaths.length > 0) extensionsResult.preparedExtensions ??= [];
		toolSession.preparedExtensions = extensionsResult.preparedExtensions;
		// Every extension source this session forwards, suspended ones included: the
		// project-scope reconcile republishes the active subset into the forwarded lists.
		const forwardableExtensionPaths = [...extensionPaths];
		const forwardablePreparedExtensions = new Map(
			(extensionsResult.preparedExtensions ?? []).map(prepared => [prepared.resolvedPath, prepared]),
		);
		// Only file-backed sources enter the import list for callers that supplied an exact set.
		const pinnedReloadPaths =
			restrictToolNames ||
			options.preloadedPreparedExtensions ||
			options.preloadedExtensionPaths ||
			(extensionRoots.mode === "explicit-only" && options.preloadedExtensions)
				? [
						...new Set([
							...extensionPaths.map(source => resolvePath(source, cwd)),
							...[...forwardablePreparedExtensions.keys()].filter(isFilesystemSourcePath),
							...deferredExtensionPaths.map(source => resolvePath(source, cwd)),
						]),
					]
				: undefined;

		// Process provider registrations queued during extension loading.
		// This must happen before the runner is created so that models registered by
		// extensions are available for model selection on session resume / fallback.
		if (!restrictToolNames) {
			const activeExtensionSources = extensionsResult.extensions.map(extension => extension.path);
			modelRegistry.syncExtensionSources(activeExtensionSources);
			modelRegistry.clearSourceRegistrations(new Set(activeExtensionSources));
		}
		if (extensionsResult.runtime.pendingProviderRegistrations.length > 0) {
			for (const { name, config, sourceId } of extensionsResult.runtime.pendingProviderRegistrations) {
				modelRegistry.registerProvider(name, config, sourceId);
			}
			extensionsResult.runtime.pendingProviderRegistrations = [];
		}
		// Hydrate cached runtime (extension) provider catalogs before model
		// resolution. Dynamic-only providers have no synchronous registration side
		// effect, so a cold --model/provider resume must see the same fresh SQLite
		// cache that `omp models find` uses before the online refresh continues in
		// the background.
		await modelRegistry.refreshRuntimeProviders("offline");
		// Online runtime discovery must not steal the event loop from the first UI
		// frame. Explicit deferred model selectors still start it immediately
		// because they await it below; normal UI startup receives a one-shot
		// starter in CreateAgentSessionResult and calls it after mode.init paints.
		let runtimeDiscoveryPromise: Promise<void> | undefined;
		const startRuntimeDiscovery = (): Promise<void> => {
			runtimeDiscoveryPromise ??= modelRegistry.refreshRuntimeProviders().catch(error => {
				logger.warn("runtime provider discovery failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
			return runtimeDiscoveryPromise;
		};
		if (!options.hasUI || deferredModelPatterns.length > 0) {
			void startRuntimeDiscovery();
		}

		// Retry session-model candidates now that extension providers are
		// registered. The initial restore runs before extensions load, so a role
		// model supplied by an extension would have either fallen back to the
		// saved default (`restoredSessionModelIndex > 0`) or failed entirely
		// (`restoredSessionModelIndex === -1`, with the settings default or
		// downstream fallback filling `model`). Reclaim it here so resume
		// honors the last active role in either case.
		const sessionRetryLimit = restoredSessionModelIndex >= 0 ? restoredSessionModelIndex : sessionModelStrings.length;
		if (!hasExplicitModel && sessionRetryLimit > 0) {
			const restoreSessionModel = (): boolean => {
				for (let i = 0; i < sessionRetryLimit; i++) {
					const restored = resolveSessionModelSelector(modelRegistry, sessionModelStrings[i]);
					if (restored) {
						const restoredModel = restored.model;
						model = restoredModel;
						modelFallbackMessage = undefined;
						restoredSessionModelIndex = i;
						restoredSessionThinkingLevel = restored.thinkingLevel;
						// Recompute thinking-level from scratch against the reclaimed
						// model: any value derived from the earlier fallback model's
						// `thinking.defaultLevel` must not become sticky.
						adoptThinkingForModel(restoredModel);
						void prewarmModelConnection(restoredModel);
						return true;
					}
				}
				return false;
			};
			if (!restoreSessionModel()) {
				// The saved candidates weren't in the static+cached catalog. If any
				// belongs to a discovery-backed provider that hasn't been fetched
				// yet (models.yml `discovery:` or extension `fetchDynamicModels`),
				// trigger a cache-aware, provider-scoped discovery pass and retry
				// before resume silently downgrades to the default role. The
				// registry coalesces this with any matching request already running
				// in the SDK's startup background refresh.
				const candidateProviders = sessionModelDiscoveryProviders(
					modelRegistry,
					sessionModelStrings.slice(0, sessionRetryLimit),
					disabledProviderIds(settings),
				);
				if (candidateProviders.size > 0) {
					// This skips the static reload and all-other-runtime restore
					// performed by `refreshProvider`, so unrelated runtime providers
					// continue independently.
					await logger.time("restoreSessionModelDiscoveryFallback", () =>
						modelRegistry.refreshDiscoverableProviders(candidateProviders, "online-if-uncached"),
					);
					restoreSessionModel();
				}
			}
		}
		// Exhaust persisted candidates (including configured and extension discovery)
		// before permitting a settings-default or first-available substitution.
		if (
			sessionModelStrings.length > 0 &&
			restoredSessionModelIndex < 0 &&
			(!options.hasUI || options.allowSessionModelFallback === false || !cfgRetryModelFallback.get(settings))
		) {
			throw new SessionModelRestoreError(sessionModelStrings[0]);
		}
		// Resolve deferred --model/subagent patterns now that extension models are
		// registered. Use the same CLI resolver as the immediate path so bare role
		// names, exact model names, and provider selectors keep one precedence rule.
		if (!model && deferredModelPatterns.length > 0) {
			// Deferred `--model` patterns almost always failed at the immediate
			// path (main.ts:881) precisely because discovery-backed providers
			// hadn't populated yet. Await the in-flight runtime discovery
			// already kicked off above (stash + reuse avoids a second concurrent
			// `#refreshRuntimeDiscoveries` pass for the same runtime model
			// managers; it resolves instantly when no runtime managers are
			// registered). `refreshRuntimeProviders()` only covers runtime model
			// managers, not config-discovery providers (e.g. user-configured
			// ollama); fall back to a full cache-aware refresh only when the
			// runtime pass didn't surface a match AND config-discovery providers
			// exist to fetch from. By then runtime managers short-circuit on the
			// fresh cache written by the awaited pass, closing the double-fetch
			// window.
			await logger.time("resolveModelDiscoveryDeferredRetry", startRuntimeDiscovery);
			const matchPreferences = getModelMatchPreferences(settings);
			const disabledProviders = new Set(cfgDisabledProviders.get(settings));
			const runtimeResolved = deferredModelPatterns.some(pattern =>
				pattern.split(",").some(selector => {
					const trimmedSelector = selector.trim();
					if (!trimmedSelector) return false;
					const resolved = resolveCliModel({
						cliModel: trimmedSelector,
						modelRegistry,
						settings,
						preferences: matchPreferences,
					});
					// Only a concretely resolved model counts as a runtime match. A role
					// alias that expanded to `configuredPatterns` but resolved no model
					// (its discoverable provider hasn't been fetched yet) must NOT
					// short-circuit the fallback refresh below — otherwise `@role`
					// selectors pointing at discovery-backed models never trigger the
					// fetch and fail with `Model "@role" not found`. A disabled provider
					// is unreachable, so a match on one likewise must not count: otherwise
					// a disabled first selector suppresses the discovery refresh an enabled
					// later selector still needs.
					return resolved.model !== undefined && !disabledProviders.has(resolved.model.provider);
				}),
			);
			if (!runtimeResolved && modelRegistry.getDiscoverableProviders().length > 0) {
				await logger.time("resolveModelDiscoveryFallbackNonRuntime", () =>
					modelRegistry.refresh("online-if-uncached"),
				);
			}
			await refreshStartupScope();
			const allEnabledModels =
				disabledProviders.size === 0
					? modelRegistry.getAll()
					: modelRegistry.getAll().filter(candidate => !disabledProviders.has(candidate.provider));
			const availableModels =
				disabledProviders.size === 0
					? modelRegistry.getAvailable()
					: modelRegistry.getAvailable().filter(candidate => !disabledProviders.has(candidate.provider));
			type ExpandedPattern = {
				pattern: string;
				retryFallback: InitialRetryFallbackState | undefined;
				primaryThinkingLevel?: ConfiguredThinkingLevel;
				/** The level on `pattern` comes from a role or an absent model's id, not from the user. */
				levelNotTyped?: boolean;
			};
			const expandedModelPatterns = deferredModelPatterns.flatMap(pattern =>
				pattern.split(",").flatMap((selector): ExpandedPattern[] => {
					const trimmedSelector = selector.trim();
					if (!trimmedSelector) return [];
					const resolved = resolveSessionCliModel({
						cliModel: trimmedSelector,
						modelRegistry,
						settings,
						preferences: matchPreferences,
					});
					if (resolved.configuredPatterns && resolved.configuredPatterns.length > 0) {
						const primaryPatterns: ExpandedPattern[] = resolved.configuredPatterns.map(pattern => ({
							pattern,
							retryFallback: undefined,
							levelNotTyped: resolved.thinkingLevelNotTyped,
						}));
						if (!resolved.configuredRole || !cfgRetryModelFallback.get(settings)) {
							return primaryPatterns;
						}
						const fallbackContext: RetryFallbackResolutionContext = {
							chains: expandDefaultRetryFallbackChains(cfgRetryFallbackChains.get(settings), [
								...Object.keys(settings.getModelRoles()),
								resolved.configuredRole,
							]),
							getModelRole: role => settings.getModelRole(role),
							modelLookup: modelRegistry,
						};
						const originalSelector = resolved.configuredPatterns[0];
						const roleOptions = { settings, matchPreferences, catalog: () => modelRegistry.getAll("all") };
						const availableOriginal = resolveModelRoleValue(originalSelector, availableModels, roleOptions);
						const matchedOriginal = availableOriginal.model
							? availableOriginal
							: resolveModelRoleValue(originalSelector, allEnabledModels, roleOptions);
						const originalModel = matchedOriginal.model;
						const chainKey = resolveRetryFallbackChainKey(
							fallbackContext,
							originalSelector,
							originalModel,
							resolved.configuredRole,
						);
						if (!chainKey) return primaryPatterns;
						const retryFallback: InitialRetryFallbackState = {
							role: chainKey,
							originalSelector,
							originalThinkingLevel: namedThinkingLevel(matchedOriginal.writtenThinkingLevel),
						};
						const primaryThinkingLevel =
							retryFallback.originalThinkingLevel ?? pickNewSessionThinkingLevel(originalModel);
						return [
							...primaryPatterns,
							...findRetryFallbackCandidates(fallbackContext, chainKey, originalSelector, originalModel, {
								allowMissingPrimary: true,
							}).map(candidate => ({
								pattern: candidate.raw,
								retryFallback,
								primaryThinkingLevel,
								levelNotTyped: resolved.thinkingLevelNotTyped,
							})),
						];
					}
					if (resolved.model) {
						return [
							{
								pattern: formatModelSelectorValue(
									resolved.selector ?? formatModelStringWithRouting(resolved.model),
									resolved.thinkingLevel,
								),
								retryFallback: undefined,
								levelNotTyped: resolved.thinkingLevelNotTyped,
							},
						];
					}
					return resolveConfiguredModelPatterns([trimmedSelector], settings).map(pattern => ({
						pattern,
						retryFallback: undefined,
					}));
				}),
			);
			const resolutionModels = expandedModelPatterns.some(
				({ pattern }) => parseModelPattern(pattern, availableModels, matchPreferences).model,
			)
				? availableModels
				: allEnabledModels;
			// A role's primary need not be the first selector the preflight skipped.
			type UsageSkip = {
				from: string;
				thinkingLevel: ConfiguredThinkingLevel | undefined;
				health: ModelUsageHealth;
			};
			let usageSkips: Map<string, UsageSkip> | undefined;
			const noteUsageFallback = (
				pattern: string,
				model: Model,
				thinkingLevel: ConfiguredThinkingLevel | undefined,
				health: ModelUsageHealth,
			) => {
				usageSkips ??= new Map();
				usageSkips.set(pattern, {
					from: formatModelSelectorValue(formatModelStringWithRouting(model), thinkingLevel),
					thinkingLevel,
					health,
				});
			};
			for (let patternIndex = 0; patternIndex < expandedModelPatterns.length; patternIndex += 1) {
				const { pattern, retryFallback, primaryThinkingLevel, levelNotTyped } = expandedModelPatterns[patternIndex];
				const primary = parseModelPattern(pattern, resolutionModels, matchPreferences);
				if (!primary.model || (retryFallback && !hasModelAuth(primary.model))) continue;
				const primaryLevel = namedThinkingLevel(primary.thinkingLevel);
				let hasUsageFallbackCandidate = false;
				for (
					let candidateIndex = patternIndex + 1;
					candidateIndex < expandedModelPatterns.length;
					candidateIndex += 1
				) {
					const candidate = parseModelPattern(
						expandedModelPatterns[candidateIndex].pattern,
						resolutionModels,
						matchPreferences,
					);
					if (candidate.model && hasModelAuth(candidate.model)) {
						hasUsageFallbackCandidate = true;
						break;
					}
				}
				const usageReservePolicy = cfgRetryUsageReservePolicy.get(settings);
				const modelFallbackEnabled = cfgRetryModelFallback.get(settings);
				if (
					((modelFallbackEnabled && (hasUsageFallbackCandidate || usageSkips)) ||
						usageReservePolicy === "fail-closed") &&
					cfgRetryUsageAwareFallback.get(settings)
				) {
					let usageHealth: ModelUsageHealth | undefined;
					try {
						usageHealth = await modelRegistry.authStorage.health.model(primary.model.provider, {
							modelId: primary.model.id,
							baseUrl: primary.model.baseUrl,
							reserveFraction: cfgRetryUsageReservePct.get(settings) / 100,
						});
					} catch (error) {
						logger.debug("Usage-aware model preflight failed open", {
							provider: primary.model.provider,
							model: primary.model.id,
							error: String(error),
						});
					}
					if (usageHealth?.state === "depleted") {
						if (usageReservePolicy === "fail-closed") {
							throw new Error(
								`Usage depleted for ${primary.model.provider}/${primary.model.id}; reserve policy is fail-closed.`,
							);
						}
						if (modelFallbackEnabled) {
							noteUsageFallback(pattern, primary.model, primaryLevel, usageHealth);
							continue;
						}
					}
					if (usageHealth?.state === "reserve") {
						if (usageReservePolicy === "fail-closed") {
							throw new Error(
								`Usage reserve reached for ${primary.model.provider}/${primary.model.id}; reserve policy is fail-closed.`,
							);
						}
						if (
							modelFallbackEnabled &&
							(usageReservePolicy === "auto" || (!options.hasUI && !options.deferUsageReserveConfirmation))
						) {
							noteUsageFallback(pattern, primary.model, primaryLevel, usageHealth);
							continue;
						}
					}
				}
				let selectedModel = primary.model;
				let selectedThinkingLevel = primaryLevel;
				let selectedExplicitThinkingLevel = primary.explicitThinkingLevel && primaryLevel !== undefined;
				// A chain entry without its own `:level` suffix inherits the
				// unavailable primary's configured thinking level, matching
				// runtime fallback-chain semantics.
				if (retryFallback && !selectedExplicitThinkingLevel && retryFallback.originalThinkingLevel !== undefined) {
					selectedThinkingLevel = retryFallback.originalThinkingLevel;
					selectedExplicitThinkingLevel = true;
				}
				let authFallbackUsed = false;
				if (options.modelPatternParentFallback) {
					const primaryKey = await modelRegistry.getApiKey(primary.model);
					if (primaryKey !== kNoAuth && !isAuthenticated(primaryKey)) {
						const fallback = parseModelPattern(
							options.modelPatternParentFallback,
							resolutionModels,
							matchPreferences,
						);
						if (fallback.model) {
							const fallbackKey = await modelRegistry.getApiKey(fallback.model);
							if (isAuthenticated(fallbackKey)) {
								selectedModel = fallback.model;
								selectedThinkingLevel = fallback.thinkingLevel;
								selectedExplicitThinkingLevel = fallback.explicitThinkingLevel;
								authFallbackUsed = true;
							}
						}
					}
				}
				if (!authFallbackUsed && options.modelPatternFallbackRole) {
					const primarySelector = formatModelSelectorValue(
						formatModelStringWithRouting(primary.model),
						primary.thinkingLevel,
					);
					const seenSelectors = new Set<string>([primarySelector]);
					const fallbackSelectors: string[] = [];
					for (const fallbackEntry of expandedModelPatterns.slice(patternIndex + 1)) {
						const fallback = parseModelPattern(fallbackEntry.pattern, resolutionModels, matchPreferences);
						if (!fallback.model) continue;
						const fallbackSelector = formatModelSelectorValue(
							formatModelStringWithRouting(fallback.model),
							fallback.thinkingLevel,
						);
						if (seenSelectors.has(fallbackSelector)) continue;
						seenSelectors.add(fallbackSelector);
						fallbackSelectors.push(fallbackSelector);
					}
					if (fallbackSelectors.length === 0) {
						for (const selector of options.modelPatternDefaultFallbackChain ?? []) {
							if (typeof selector !== "string" || seenSelectors.has(selector)) continue;
							seenSelectors.add(selector);
							fallbackSelectors.push(selector);
						}
					}
					if (fallbackSelectors.length > 0 || options.modelPatternDefaultFallbackChain?.length === 0) {
						installRetryFallbackRole(settings, options.modelPatternFallbackRole, {
							primary: primarySelector,
							chain: fallbackSelectors,
						});
						modelPatternRetryFallbackRole = options.modelPatternFallbackRole;
					}
				}
				model = selectedModel;
				// Only a skip of the chain's own primary holds; a model skipped later in the chain is not
				// what the session returns to.
				const primarySkip = retryFallback && usageSkips?.get(retryFallback.originalSelector);
				initialRetryFallback =
					retryFallback && primarySkip
						? {
								...retryFallback,
								originalSelector: primarySkip.from,
								originalThinkingLevel: primarySkip.thinkingLevel ?? retryFallback.originalThinkingLevel,
								usageResetAt: earliestUsageReset(primarySkip.health, Date.now()) ?? null,
							}
						: retryFallback;
				const usageFallbackReason = primarySkip ?? usageSkips?.values().next().value;
				modelFallbackMessage = undefined;
				if (levelNotTyped && launchThinkingLevel === undefined) launchLevelChosen = false;
				if (selectedExplicitThinkingLevel) {
					restoredSessionThinkingLevel = selectedThinkingLevel;
					// As if the caller had resolved the selector: a level the user typed outranks a resumed session's
					// saved one, a role's or an agent's does not. A fallback's level is not the one asked for.
					if (
						!Array.isArray(options.modelPattern) &&
						!retryFallback &&
						!authFallbackUsed &&
						(launchLevelChosen || !hasThinkingEntry)
					) {
						launchThinkingLevel ??= selectedThinkingLevel;
						launchNamesLevel = true;
					}
				}
				// A level typed after a role stays the launch level on the role's fallback, whose own entry may
				// still name another one to run at.
				if (
					launchLevelChosen &&
					launchThinkingLevel === undefined &&
					retryFallback?.originalThinkingLevel !== undefined
				) {
					launchThinkingLevel = retryFallback.originalThinkingLevel;
					launchNamesLevel = true;
					launchFallbackThinkingLevel = selectedThinkingLevel;
				}
				fallbackPrimaryThinkingLevel = primaryThinkingLevel;
				adoptThinkingForModel(selectedModel);
				if (usageFallbackReason) {
					const target = formatModelSelectorValue(
						formatModelStringWithRouting(selectedModel),
						effectiveThinkingLevel,
					);
					const reason = describeUsageFallback(
						usageFallbackReason.health,
						cfgRetryUsageReservePct.get(settings),
						primarySkip !== undefined && getRetryFallbackRevertPolicy(settings) === "cooldown-expiry",
					);
					modelFallbackMessage = `Fallback: ${usageFallbackReason.from} -> ${target}\n${reason}`;
				}
				void prewarmModelConnection(selectedModel);
				break;
			}
			if (!model) {
				const requested =
					deferredModelPatterns.length === 1
						? `"${deferredModelPatterns[0]}"`
						: `one of ${deferredModelPatterns.map(pattern => `"${pattern}"`).join(", ")}`;
				// A single provider-qualified selector names its closest siblings, the same
				// hint `resolveCliModel` gives before the selector was deferred here.
				const hint =
					deferredModelPatterns.length === 1 ? providerModelHint(deferredModelPatterns[0], allEnabledModels) : "";
				modelFallbackMessage = `Model ${requested} not found${hint ? `.${hint}` : ""}`;
				// A subagent whose own patterns match nothing runs on its parent's model
				// rather than starting with none; the message names the substitution.
				const parentFallback = options.modelPatternParentFallback
					? parseModelPattern(options.modelPatternParentFallback, availableModels, matchPreferences)
					: undefined;
				if (parentFallback?.model) {
					model = parentFallback.model;
					if (parentFallback.explicitThinkingLevel) restoredSessionThinkingLevel = parentFallback.thinkingLevel;
					adoptThinkingForModel(parentFallback.model);
					void prewarmModelConnection(parentFallback.model);
					modelFallbackMessage += `. Using parent model ${parentFallback.model.provider}/${parentFallback.model.id}`;
				} else if (options.thinkingLevelChosen) {
					let taken = launchThinkingLevel && `--thinking ${launchThinkingLevel}`;
					if (taken === undefined) {
						// No extension registered an id this `:level` suffix is part of, so it counts like `--thinking`; of a
						// comma list, the first level named does. An unreachable provider may still have such an id
						// (`phi3:mini`, `phi3:medium`): only a full level name counts, and the message says so.
						for (const selector of deferredModelPatterns.flatMap(pattern => pattern.split(","))) {
							const { level } = splitThinkingSuffix(selector.trim(), -1, MAX_THINKING_SUFFIX_OPTIONS);
							// `:inherit` names no level.
							if (level === undefined || level === ThinkingLevel.Inherit) continue;
							if (!selector.trim().endsWith(`:${level}`)) continue;
							if (isLiteralModelId(selector.trim(), modelRegistry.getAll("all"), matchPreferences)) continue;
							taken = `:${level}`;
							launchThinkingLevel = level;
							launchNamesLevel = true;
							adoptThinkingForModel(undefined);
							break;
						}
					}
					// Any other run without a model exits after the message.
					if (taken !== undefined && options.hasUI === true && options.allowSessionModelFallback !== false) {
						modelFallbackMessage += `${hint ? "" : "."} Took "${taken}" as the effort for the first model you use.`;
					}
				}
			}
		}

		// Fall back to first available model with a valid API key, honoring the
		// path-scoped `enabledModels` allow-list when configured. Skip when the
		// user explicitly requested a model via --model that wasn't found.
		if (!model && deferredModelPatterns.length === 0) {
			await hydrateFullStartupModelCaches();
			// Retry the configured default role against the current catalog,
			// setting `model` (+ thinking level) when it resolves. Extension
			// factories register providers AFTER the early `defaultRoleSpec`
			// resolution, and configured discovery providers may still be
			// mid-discovery, so a role pointing at such a model (an openai-compat
			// plugin's `posthog/claude-opus-4-8`, a models.yml `openai-models-list`
			// endpoint) returned `undefined` there. Without this retry the
			// `pickDefaultAvailableModel` fallback below happily replaces the
			// user's configured default with a bundled provider's default whenever
			// a stray `OPENAI_API_KEY`/`ANTHROPIC_API_KEY` is in the environment.
			// (issues #3569, #6162)
			const tryResolveDefaultRole = async (): Promise<boolean> => {
				if (hasExplicitModel) return false;
				// Re-resolve the allowed set: extension factories and discovery
				// refreshes above may have registered models not visible earlier.
				const fallbackCandidates = await resolveAllowedModels(modelRegistry, settings, modelMatchPreferences);
				await refreshStartupScope();
				const reResolvedRoleSpec = resolveModelRoleValue(settings.getModelRole("default"), fallbackCandidates, {
					settings,
					matchPreferences: modelMatchPreferences,
				});
				if (!reResolvedRoleSpec.model) return false;
				defaultRoleSpec = reResolvedRoleSpec;
				const resolvedDefaultModel = reResolvedRoleSpec.model;
				model = resolvedDefaultModel;
				modelFallbackMessage = undefined;
				// Recompute the thinking level against the now-real model.
				// `pickInitialThinking` closes over `defaultRoleSpec`,
				// so the role's explicit selector (e.g. `:max`) now applies.
				adoptThinkingForModel(resolvedDefaultModel);
				void prewarmModelConnection(resolvedDefaultModel);
				return true;
			};

			const tryResolveDefaultRoleFallback = (fallbackCandidates: Model[]): boolean => {
				const originalSelector = settings.getModelRole("default");
				if (hasExplicitModel || !originalSelector || !cfgRetryModelFallback.get(settings)) return false;
				const chains = expandDefaultRetryFallbackChains(cfgRetryFallbackChains.get(settings), [
					...Object.keys(settings.getModelRoles()),
					"default",
				]);
				// Candidates come only from configured chain entries. Without one,
				// bail before any catalog lookup so the first-paint path never
				// composes the full catalog.
				if (!Object.values(chains).some(chain => Array.isArray(chain) && chain.length > 0)) return false;
				const fallbackContext: RetryFallbackResolutionContext = {
					chains,
					getModelRole: role => settings.getModelRole(role),
					modelLookup: modelRegistry,
				};
				const parsedOriginal = parseModelString(originalSelector, {
					allowMaxSuffix: true,
					allowAutoAlias: true,
					isLiteralModelId: (provider, id) => modelRegistry.find(provider, id) !== undefined,
				});
				// A provider-qualified selector resolves within its provider's
				// catalog; only bare/alias selectors need the full catalog.
				const originalModel = parsedOriginal
					? (modelRegistry.find(parsedOriginal.provider, parsedOriginal.id) ??
						parseModelPattern(
							originalSelector,
							modelRegistry.getProviderModels(parsedOriginal.provider),
							modelMatchPreferences,
						).model)
					: parseModelPattern(originalSelector, modelRegistry.getAll(), modelMatchPreferences).model;
				const chainKey = resolveRetryFallbackChainKey(fallbackContext, originalSelector, originalModel, "default");
				if (!chainKey) return false;
				// The level comes from the first entry of a list or alias, as for `--model`: none was available above.
				const [primarySelector] = resolveConfiguredModelPatterns(originalSelector, settings);
				const primaryProvider = primarySelector && parseModelString(primarySelector)?.provider;
				const primary = resolveModelRoleValue(
					primarySelector,
					primaryProvider ? modelRegistry.getProviderModels(primaryProvider) : modelRegistry.getAll(),
					{ settings, matchPreferences: modelMatchPreferences },
				);
				const retryFallback: InitialRetryFallbackState = {
					role: chainKey,
					originalSelector,
					originalThinkingLevel: namedThinkingLevel(primary.writtenThinkingLevel),
					selectorNamesLevel: options.thinkingLevel === undefined && !hasThinkingEntry,
				};
				// `fallbackCandidates` is the default-availability pool, which ignores
				// cross-provider env aliases (`xai-oauth` borrowing `XAI_API_KEY`).
				// An explicit chain entry is bound only by the `enabledModels` scope,
				// so outside one it resolves from its provider's catalog and
				// `hasModelAuth` decides whether requests can authenticate.
				const scopedByEnabledModels = (cfgEnabledModels.get(settings)?.length ?? 0) > 0;
				const disabledProviders = cfgDisabledProviders.get(settings);
				for (const candidate of findRetryFallbackCandidates(
					fallbackContext,
					chainKey,
					originalSelector,
					originalModel,
					{ allowMissingPrimary: true },
				)) {
					let resolved = parseModelPattern(candidate.raw, fallbackCandidates, modelMatchPreferences);
					if (!resolved.model && !scopedByEnabledModels && !disabledProviders?.includes(candidate.provider)) {
						resolved = parseModelPattern(
							candidate.raw,
							modelRegistry.getProviderModels(candidate.provider),
							modelMatchPreferences,
						);
					}
					if (!resolved.model || !hasModelAuth(resolved.model)) continue;
					model = resolved.model;
					initialRetryFallback = retryFallback;
					modelFallbackMessage = undefined;
					const candidateLevel = namedThinkingLevel(resolved.thinkingLevel);
					if (resolved.explicitThinkingLevel && candidateLevel !== undefined) {
						restoredSessionThinkingLevel = candidateLevel;
					} else {
						// As for any starting model, its scope entry's level outranks the default role's.
						restoredSessionThinkingLevel =
							startupScopeLevel(resolved.model) ??
							retryFallback.originalThinkingLevel ??
							restoredSessionThinkingLevel;
					}
					fallbackPrimaryThinkingLevel =
						retryFallback.originalThinkingLevel ?? pickNewSessionThinkingLevel(primary.model);
					adoptThinkingForModel(resolved.model);
					void prewarmModelConnection(resolved.model);
					return true;
				}
				return false;
			};

			await tryResolveDefaultRole();

			if (!model) {
				let fallbackCandidates = await resolveAllowedModels(modelRegistry, settings, modelMatchPreferences);
				let pick = pickDefaultAvailableModel(fallbackCandidates.filter(hasModelAuth), provider =>
					modelRegistry.hasConcreteAuth(provider),
				);

				// Cold-cache discovery race (issues #6114, #6162): a discovery
				// provider (models.yml openai-models-list, LM Studio/Ollama/
				// llama.cpp, or an openai-compat proxy) ships no static models, so
				// the static+cached catalog resolved nothing above. Background
				// discovery in main.ts fires only AFTER createAgentSession returns,
				// so on a cache-cold boot the configured default stays unresolved.
				// Await one cache-aware discovery pass before choosing either its
				// configured retry fallback or an unrelated provider default.
				const defaultRoleConfigured = Boolean(settings.getModelRole("default"));
				if (
					!hasExplicitModel &&
					(defaultRoleConfigured || !pick) &&
					modelRegistry.getDiscoverableProviders().length > 0
				) {
					await logger.time("resolveModelDiscoveryFallback", () => modelRegistry.refresh("online-if-uncached"));
					if (!(await tryResolveDefaultRole()) && !model) {
						fallbackCandidates = await resolveAllowedModels(modelRegistry, settings, modelMatchPreferences);
						pick = pickDefaultAvailableModel(fallbackCandidates.filter(hasModelAuth), provider =>
							modelRegistry.hasConcreteAuth(provider),
						);
					}
				}

				if (!model && !tryResolveDefaultRoleFallback(fallbackCandidates) && pick) {
					model = pick;
					adoptThinkingForModel(pick);
					// A configured default that no longer resolves (a renamed or retired
					// id) must not be replaced silently; the suffix below names `pick`.
					// The checks above ran against usable models only, so tell a model
					// the catalog lacks apart from one without credentials or scope.
					const configuredDefault = settings.getModelRole("default");
					if (configuredDefault && !hasExplicitModel) {
						const inCatalog = resolveModelRoleValue(configuredDefault, modelRegistry.getAll(), {
							settings,
							matchPreferences: modelMatchPreferences,
						}).model;
						const defaultReason = inCatalog
							? `Default model ${configuredDefault} is unavailable (no credentials, or not in enabledModels)`
							: `Default model ${configuredDefault} not found`;
						// Keep an earlier diagnostic (a saved session model that could not be restored).
						modelFallbackMessage = modelFallbackMessage
							? `${modelFallbackMessage}. ${defaultReason}`
							: defaultReason;
					}
				}
			}
			if (model) {
				if (modelFallbackMessage) {
					modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
				}
			} else {
				const patterns = cfgEnabledModels.get(settings);
				modelFallbackMessage =
					patterns && patterns.length > 0
						? `No model available matching enabledModels (${patterns.join(", ")}) with usable credentials. Configure auth for an allowed provider or adjust enabledModels.`
						: "No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.";
			}
		}

		if (deferredPrewalk) {
			const { target, patterns } = deferredPrewalk;
			const discoveryInFlight = runtimeDiscoveryPromise;
			const selection = await resolvePrewalkTarget(
				patterns,
				target,
				modelRegistry,
				modelMatchPreferences,
				disabledProviderIds(settings),
				{ beforeRefresh: discoveryInFlight ? () => discoveryInFlight : undefined },
			);
			prewalk = selection.prewalk;
			deferredPrewalk = undefined;
			for (const warning of selection.warnings) {
				logger.warn("Prewalk startup warning", { warning });
				options.onPrewalkWarning?.(warning);
			}
		}

		if (model) {
			const selectedModel = model;
			const refreshedModel = await logger.time("refreshInitialModelMetadata", () =>
				modelRegistry.refreshSelectedModelMetadata(selectedModel),
			);
			if (refreshedModel !== selectedModel) {
				model = refreshedModel;
				adoptThinkingForModel(refreshedModel);
			}
		}

		// A first-turn user tail has no assistant metadata to copy. Once startup
		// has selected its final model, use that model to terminate the
		// interrupted turn before the live agent consumes the restored context.
		if (model) {
			const selectedModelAbort = createInterruptedTurnAbortMessage(existingBranch, {
				api: model.api,
				provider: model.provider,
				model: model.id,
			});
			if (selectedModelAbort) {
				for (const result of createInterruptedToolResults(existingBranch)) sessionManager.appendMessage(result);
				sessionManager.appendMessage(selectedModelAbort);
				existingBranch = logger.time("getRecoveredUserTailBranch", () => sessionManager.getBranch());
				existingSession = logger.time("loadRecoveredUserTailContext", () => sessionManager.buildSessionContext());
			}
		}

		// Discovery started with the other cwd/agentDir-only scans, before model
		// resolution and tool construction, so command module I/O stays off the
		// session-creation critical path.
		const customCommandsResult = await customCommandsPromise;
		if (!options.disableExtensionDiscovery && !restrictToolNames) {
			for (const { path, error } of customCommandsResult.errors) {
				logger.error("Failed to load custom command", { path, error });
			}
		}

		// The runner is created unconditionally — even with zero extensions loaded — because the
		// `ExtensionToolWrapper` installed below is the only place the per-tool approval gate runs.
		// A conditional runner means the approval system silently disappears for users with no
		// extensions, contradicting non-yolo `tools.approvalMode` settings without feedback.
		// (The builtin autoresearch extension is unconditionally loaded above, so this scenario
		// is unreachable; unconditional runner construction keeps that invariant explicit and
		// prevents future optional extensions from silently re-opening the hole.)
		const extensionRunner: ExtensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			cwd,
			sessionManager,
			modelRegistry,
			() => (hasSession ? createSessionMemoryRuntimeContext(session, agentDir, cwd) : undefined),
			settings,
			localProtocolOptions,
			{
				getSnapshot: () => (hasSession ? session.getAsyncJobSnapshot() : null),
				cancel: id => hasSession && session.cancelAsyncJob(id),
				manager: scopedAsyncJobManager,
				agents: toolSession.agentOutputManager && {
					registry: agentRegistry,
					bus: () => IrcBus.global(),
					// A custom registry is not the one the global lifecycle releases.
					lifecycle: options.agentRegistry ? undefined : () => AgentLifecycleManager.global(),
					outputManager: toolSession.agentOutputManager,
					emitFrame: (channel, payload) => emitSubagentFrame(eventBus, subagentEventBus, channel, payload),
				},
			},
			Object.freeze({
				kind: isSubagentSession ? "sub" : "main",
				id: resolvedAgentId,
				name: resolvedAgentName,
				depth: taskDepth,
				...(options.parentAgentId ? { parentId: options.parentAgentId } : {}),
			}),
			createAnnotationsAPI,
		);
		// A dialog waits for the user, not the agent: the session lets the display sleep while one is open.
		const trackUserWait: UserWaitTracker = dialog => (hasSession ? session.waitForUser(dialog) : dialog());
		extensionRunner.setUserWaitTracker(trackUserWait);

		credentialDisabledTarget = extensionRunner;
		for (const event of startupCredentialDisabledEvents.splice(0)) {
			// Discard return: any handler error is routed through runner.onError listeners.
			void extensionRunner.emitCredentialDisabled(event);
		}

		// Every tool's result crosses the meta wrapper with this session's tool context, which carries the hook.
		const spotlightShape: CalledToolShaper | undefined = spotlightExperiment
			? call => shapeCalledTool(toolSession, call)
			: undefined;
		function prepareSecretArguments(
			obfuscator: SecretObfuscator | undefined,
			args: Record<string, unknown>,
			toolName: string,
		): Record<string, unknown> {
			if (!obfuscator?.hasSecrets() || NON_DEOBFUSCATED_TOOLS.has(toolName)) return args;
			const prepared = deobfuscateToolArguments(obfuscator, args);
			if (prepared !== args && toolName === "bash" && typeof args.name === "string") {
				throw new Error(
					"Secret placeholders cannot be substituted in a persistent shell service. Use a foreground or session job.",
				);
			}
			return prepared;
		}

		/**
		 * What the secret boundary learned about the details of the tool update
		 * it is delivering right now. The agent loop redacts each update again
		 * inside that delivery (`transformToolResult`), before anything else can
		 * touch it, so that pass reuses this instead of re-walking the same
		 * details. Consumed once; cleared when delivery returns.
		 */
		let deliveringDetails: ToolDetailsRedaction | undefined;
		const toolSecretBoundary = (): ToolSecretBoundary | undefined => {
			const obfuscator = secrets.obfuscator;
			if (!obfuscator?.hasSecrets()) return undefined;
			let redactOutput = obfuscator.obfuscates();
			return {
				prepareArguments: (args, toolName) => {
					const prepared = prepareSecretArguments(obfuscator, args, toolName);
					if (prepared !== args) redactOutput = true;
					return prepared;
				},
				sanitizeArguments: args =>
					redactOutput
						? obfuscator.withOutputRedaction(() => obfuscateToolArguments(obfuscator, args))
						: obfuscateToolArguments(obfuscator, args),
				transformResult: result =>
					redactOutput ? obfuscator.withOutputRedaction(() => obfuscateToolResult(obfuscator, result)) : result,
				deliverUpdate: (update, _toolName, deliver) => {
					if (!redactOutput) return deliver(update);
					const redacted = obfuscator.withOutputRedaction(() => redactToolResult(obfuscator, update));
					deliveringDetails = redacted.details;
					try {
						deliver(redacted.result);
					} finally {
						deliveringDetails = undefined;
					}
				},
				sanitizeText: text =>
					redactOutput ? obfuscator.withOutputRedaction(() => obfuscator.obfuscate(text)) : text,
			};
		};
		const getSessionContext = () => ({
			sessionManager,
			modelRegistry,
			model: agent.state.model,
			isIdle: () => !session.isStreaming,
			hasQueuedMessages: () => session.queuedMessageCount > 0,
			abort: () => {
				session.abort({ reason: USER_INTERRUPT_LABEL });
			},
			settings,
			localProtocolOptions,
			autoApprove: options.autoApprove ?? false,
			toolSecrets: toolSecretBoundary(),
			spotlightShape,
			approvalBroker: extensionRunner.approvalBroker,
		});
		const toolContextStore = new ToolContextStore(getSessionContext, trackUserWait);
		toolSession.getToolContext = () => toolContextStore.getContext();
		const setSessionActiveToolNames = (names: Iterable<string>): void => {
			const snapshot = Array.from(names);
			setActiveToolNames(snapshot);
			toolContextStore.setToolNames(snapshot);
		};
		// Native built-in implementations backing same-tool `ctx.invokeTool`, so a tool that
		// re-registers a built-in (e.g. wrapping `write`) can delegate to the original — reaching the
		// unwrapped native execute, which inherits the caller's already-granted approval rather than
		// re-running the gate. Seeded from the toolCommands registry when present (it retains discoverable
		// built-ins like `browser` that toolCommands partitioning removes from the active tool array), else
		// from the built-in registry; captured before the ExtensionToolWrapper pass so the natives
		// stay unwrapped. The extension runner exposes it to re-registered tools via createContext.
		const nativeToolsByName = new Map<string, Tool>(toolSession.toolCommands?.tools ?? undefined);

		const registeredTools = admitsExtensionTools ? extensionRunner.getAllRegisteredTools() : [];
		const initialRegisteredTools = new WeakSet(registeredTools);
		// Manager-owned proxies register like SDK custom tools but are classified
		// as manager tools via their origins. An explicitly supplied custom tool
		// keeps its name: the proxy is dropped rather than registered as a loser
		// whose manager classification would let a refresh replace the winner.
		const explicitCustomTools =
			restrictToolNames && options.allowRestrictedCustomTools !== true
				? []
				: (options.customTools?.filter(tool => !isLegacyBuiltinToolDefinition(tool)) ?? []);
		const explicitCustomToolNames = new Set(explicitCustomTools.map(tool => tool.name));
		const sdkMcpTools = restrictToolNames
			? []
			: (options.mcpTools ?? []).filter(tool => !explicitCustomToolNames.has(tool.name));
		initialMcpManagerTools.push(...sdkMcpTools);
		const sdkCustomTools = [...sdkMcpTools, ...explicitCustomTools];
		const sdkCustomToolNames = new Set(sdkCustomTools.map(tool => tool.name));
		const allCustomTools = [
			...registeredTools,
			...sdkCustomTools.map(tool => {
				const definition = isCustomTool(tool) ? customToolToDefinition(tool) : tool;
				return { definition, extensionPath: "<sdk>", sourceInfo: extensionToolSourceInfo(definition, "<sdk>") };
			}),
		];
		// `wrapToolWithMetaNotice` runs the centralized large-output → artifact spill.
		// Built-in tools get it in `createTools`; extension, SDK-custom, image-gen,
		// TTS, and startup (non-deferred) MCP tools all funnel through here, so apply
		// it once at this adapter boundary (idempotent — a no-op if already wrapped).
		const wrappedExtensionTools: Tool[] = deduplicateMCPToolsByName(
			wrapRegisteredTools(allCustomTools, extensionRunner).map(wrapToolWithMetaNotice),
		);
		const initialMcpManagerToolNames = new Set<string>();
		for (const tool of wrappedExtensionTools) {
			const originKey = getMCPToolOriginKey(tool);
			const matchesManagerOrigin =
				originKey !== undefined &&
				initialMcpManagerTools.some(
					managerTool => managerTool.name === tool.name && getMCPToolOriginKey(managerTool) === originKey,
				);
			if (matchesManagerOrigin) initialMcpManagerToolNames.add(tool.name);
		}

		// All built-in tools are active (conditional tools like git/ask return null from factory if disabled)
		const builtInRegistryToolNames = toolSession.toolCommands?.builtInNames ?? new Set(toolRegistry.keys());
		// Capture the native built-in implementations before extension re-registration replaces registry
		// entries and before the ExtensionToolWrapper pass below, so `ctx.invokeTool` reaches the
		// unwrapped native execute (inheriting the caller's already-granted approval, not re-gating).
		for (const [name, tool] of toolRegistry) {
			nativeToolsByName.set(name, tool);
		}
		if (!restrictToolNames && !toolRegistry.has("goal") && cfgGoalEnabled.get(settings)) {
			const goalTool = await logger.time("createTools:goal:session", HIDDEN_TOOLS.goal, toolSession);
			if (goalTool) {
				const wrapped = wrapToolWithMetaNotice(goalTool);
				toolRegistry.set(goalTool.name, wrapped);
				builtInRegistryToolNames.add(goalTool.name);
				nativeToolsByName.set(goalTool.name, wrapped);
			}
		}
		for (const tool of wrappedExtensionTools) {
			toolRegistry.set(tool.name, tool);
			builtInRegistryToolNames.delete(tool.name);
		}
		// Expose the native built-ins to same-tool `ctx.invokeTool` on re-registered tools. Set after
		// the override loop so the map holds the natives, not the extension replacements. The context
		// factory is the loop's own tool context, so a delegated native call sees ordinary session state.
		extensionRunner.setNativeToolResolver(name => {
			const tool = nativeToolsByName.get(name);
			return tool ? { tool, makeContext: () => toolContextStore.getContext() } : undefined;
		});
		if (deferMCPDiscoveryForUI && mcpManager) {
			for (const name of collectPendingMCPToolNames(options.toolNames)) {
				if (!toolRegistry.has(name)) {
					toolRegistry.set(name, createPendingMCPTool(name));
					initialMcpManagerToolNames.add(name);
				}
			}
		}

		// Wrap every tool with `ExtensionToolWrapper` so the per-tool approval gate runs on every
		// call site, regardless of whether any user extensions are loaded. See the runner-construction
		// comment above for the safety invariant this enforces.
		for (const tool of toolRegistry.values()) {
			toolRegistry.set(tool.name, new ExtensionToolWrapper(tool, extensionRunner));
		}
		// Image and speech generation are optional custom tools gated by live settings.
		// They install here, not through the custom-tools extension, so the settings
		// reconcile can add and remove exactly the entries it owns and never a
		// same-named extension tool, which keeps precedence over them.
		const settingsGatedCustomEntries = new Map<string, Tool>();
		const reconcileSettingsGatedCustomTools = async (): Promise<{ added: Tool[]; removed: string[] }> => {
			const added: Tool[] = [];
			const removed: string[] = [];
			if (restrictToolNames) return { added, removed };
			const wanted: CustomTool[] = [];
			// Image generation also honors an explicit tool whitelist: custom tools are
			// force-activated, so `--no-tools` or a list without `generate_image` must
			// keep it out (issue #5305).
			const imageGenRequested = !options.toolNames || options.toolNames.includes("generate_image");
			if (cfgGenerateImageEnabled.get(settings) && imageGenRequested) {
				wanted.push(imageGenTool as unknown as CustomTool);
			}
			if (cfgSpeechgenEnabled.get(settings)) wanted.push(ttsTool as unknown as CustomTool);
			const wantedNames = new Set(wanted.map(tool => tool.name));
			for (const [name, entry] of settingsGatedCustomEntries) {
				if (wantedNames.has(name)) continue;
				settingsGatedCustomEntries.delete(name);
				// A later same-named registration superseded this entry; it stays.
				if (toolRegistry.get(name) !== entry) continue;
				toolRegistry.delete(name);
				removed.push(name);
			}
			for (const tool of wanted) {
				if (toolRegistry.has(tool.name)) continue;
				const definition = customToolToDefinition(tool);
				const [adapted] = wrapRegisteredTools(
					[{ definition, extensionPath: "<sdk>", sourceInfo: extensionToolSourceInfo(definition, "<sdk>") }],
					extensionRunner,
				);
				if (!adapted) continue;
				const entry = new ExtensionToolWrapper(wrapToolWithMetaNotice(adapted), extensionRunner) as Tool;
				toolRegistry.set(tool.name, entry);
				settingsGatedCustomEntries.set(tool.name, entry);
				added.push(entry);
			}
			return { added, removed };
		};
		await reconcileSettingsGatedCustomTools();
		// Hashline `edit` stays in the registry so Cursor can call it as MCP.
		// Native StrReplace arrives as `editToolCall` and materializes through
		// exec `readArgs`/`writeArgs`; `pi_edit` still needs a `replace`-mode
		// instance because `PiEditExecArgs` carries `old_string`/`new_string`,
		// which is exactly `replace`'s schema and nothing else's. The registry
		// instance follows the session's configured mode, so the bridge builds
		// its own and serves it through `getEditReplaceTool` — not `getTool`,
		// which doubles as the agent loop's fallback for unadvertised calls.
		//
		// The grant is captured here, independently of the session's provider:
		// a session that starts on another provider can switch to Cursor later,
		// and the roster is built once, at session creation.
		const editWasGranted = toolRegistry.has("edit");
		const grepWasGranted = toolRegistry.has("grep");

		// Goal mode can be enabled after the session was created (settings UI,
		// `/set goal.enabled true`). The eager registration above only runs at
		// creation, so a runtime enable would leave the registry without `goal`
		// and `#enterGoalMode`'s `setActiveToolsByName([...tools, "goal"])` would
		// silently drop the unknown name — goal mode starts, the model is told to
		// use the `goal` tool, and the call fails (issue #9444). Register it
		// lazily on demand.
		let goalRegistration: Promise<boolean> | undefined;
		const ensureGoalRegistered = (): Promise<boolean> => {
			if (toolRegistry.has("goal")) return Promise.resolve(true);
			if (restrictToolNames || !cfgGoalEnabled.get(settings)) return Promise.resolve(false);
			goalRegistration ??= (async () => {
				const goalTool = await logger.time("createTools:goal:session", HIDDEN_TOOLS.goal, toolSession);
				if (!goalTool || toolRegistry.has("goal")) return toolRegistry.has("goal");
				const nativeGoal = wrapToolWithMetaNotice(goalTool);
				toolRegistry.set(goalTool.name, new ExtensionToolWrapper(nativeGoal, extensionRunner) as Tool);
				builtInRegistryToolNames.add(goalTool.name);
				nativeToolsByName.set(goalTool.name, nativeGoal);
				return true;
			})().finally(() => {
				goalRegistration = undefined;
			});
			return goalRegistration;
		};

		// `tools.commands` flips allocate or release the tool command state createTools
		// builds over the canonical map; the session re-partitions on its next apply. Mounting
		// needs a native `bash` to run the commands, in the registry slot or behind a same-name
		// extension override.
		const commandHostAvailable = (): boolean =>
			toolCommandHostAvailable(builtInRegistryToolNames, name => extensionRunner.hasNativeTool(name));
		const syncToolCommandState = (): void => {
			const wanted =
				!restrictToolNames && cfgToolsCommands.get(settings) && toolRegistry.has("bash") && commandHostAvailable();
			if (wanted === (toolSession.toolCommands !== undefined)) return;
			if (wanted) {
				toolSession.toolCommands = createToolCommandState(toolSession, toolRegistry, builtInRegistryToolNames);
				return;
			}
			toolSession.toolCommands?.mountedNames.clear();
			toolSession.toolCommands = undefined;
		};
		// Settings-gated tools follow live settings: `AgentSession.reconcileBuiltinTools`
		// (run on every gating setting change) calls this under the registry lock.
		// Built-ins re-run the shared `createTools` plan, so explicit lists, restricted
		// sessions and task depth are honored exactly as at construction; a same-named
		// extension tool keeps its registry slot and only its native backing changes.
		const reconcileSettingsGatedTools = async (
			isBuiltIn: (name: string) => boolean,
		): Promise<SettingsGatedToolDelta> => {
			const plan = await resolveBuiltinToolPlan(toolSession, options.toolNames);
			const planned = new Set(plan.names);
			const explicitToolNames = options.toolNames ? new Set(normalizeToolNames(options.toolNames)) : undefined;
			const added: { name: string; builtIn: boolean; activate: boolean }[] = [];
			const removed: string[] = [];
			for (const name of SETTINGS_GATED_BUILTIN_TOOL_NAMES) {
				const registered = toolRegistry.has(name);
				if (!plan.isAllowed(name)) {
					nativeToolsByName.delete(name);
					if (!registered || !isBuiltIn(name)) continue;
					toolRegistry.delete(name);
					builtInRegistryToolNames.delete(name);
					removed.push(name);
					continue;
				}
				if (!planned.has(name) || (registered && (isBuiltIn(name) || nativeToolsByName.has(name)))) continue;
				const tool = await logger.time(`createTools:${name}:settings`, BUILTIN_TOOLS[name], toolSession);
				if (!tool) continue;
				const native = wrapToolWithMetaNotice(tool);
				nativeToolsByName.set(name, native);
				if (registered) continue;
				toolRegistry.set(name, new ExtensionToolWrapper(native, extensionRunner) as Tool);
				builtInRegistryToolNames.add(name);
				// As at construction: explicit lists activate requested names, session-managed
				// force-includes and the checkpoint/rewind pair; other auto-includes stay inactive.
				const activate = explicitToolNames
					? explicitToolNames.has(name) ||
						SESSION_MANAGED_BUILTIN_TOOL_NAMES.includes(name) ||
						name === "checkpoint" ||
						name === "rewind"
					: native.hidden !== true;
				added.push({ name, builtIn: true, activate });
			}
			const custom = await reconcileSettingsGatedCustomTools();
			removed.push(...custom.removed);
			for (const entry of custom.added) {
				added.push({ name: entry.name, builtIn: false, activate: entry.hidden !== true });
			}
			syncToolCommandState();
			return { added, removed, toolCommands: toolSession.toolCommands };
		};

		// oxlint-disable-next-line prefer-const -- captured by tool command closures before assignment
		let cursorEventEmitter: ((event: AgentEvent) => void) | undefined;
		// Cursor and the agent loop may call a mounted tool command by its tool
		// name. Resolve that name from the canonical map and apply the same
		// execution-only ACP decorator the command handler uses; docs and
		// renderer lookup continue to use the undecorated canonical instance.
		//
		// `advertised` is the agent loop's per-request tool snapshot, the very set
		// exact-name dispatch just searched. It is NOT read from `agent.state`:
		// an MCP `tools/list_changed` reassigns the agent's tools mid-stream, so
		// live state can hold a roster the model never saw for this request, and
		// recovering a name against it would dispatch a tool that was never
		// advertised while exact dispatch still answered from the snapshot.
		// Callers with no request snapshot (the Cursor exec bridge) pass none and
		// get tool command resolution only.
		const resolveToolCommandTool = (name: string, advertised: readonly AgentTool[] = []): AgentTool | undefined => {
			const state = toolSession.toolCommands;
			// An exact mounted name is the name itself, not a guess.
			const exact = state ? resolveMountedToolCommandExecutable(state, name) : undefined;
			if (exact) return exact;
			// One lookup spanning BOTH presentation sets this request can reach, so
			// the uniqueness rule applies across their union: an alias answered by
			// a mounted command AND by a different advertised tool is ambiguous, not
			// a race the mounted set happens to win.
			//
			// Tool command state exists only when `tools.commands` is on and the
			// session is unrestricted (`createTools`), so the advertised arm is what
			// recovers an MCP alias when there is no state at all. That arm reads a
			// set already execution-wrapped by `#applyActiveToolsByName`, so a
			// deselected, `defaultInactive`, or hidden tool stays unreachable and
			// no permission wrapper is bypassed. Only `mcp__`
			// names yield candidates, so no first-party tool is reachable this way.
			return resolveMCPToolAlias(
				name,
				candidate =>
					(state ? resolveMountedToolCommandExecutable(state, candidate) : undefined) ??
					advertised.find(tool => tool.name === candidate),
			);
		};
		// Mounted commands are absent from the advertised tool set, so a miss on a
		// command name has nothing to suggest unless the loop is told they exist.
		const suggestToolCommandNames = (): Iterable<string> => toolSession.toolCommands?.mountedNames ?? [];
		// Cursor's resource frames ask what THIS client's servers advertise; only
		// live connections have any. Built once: the advisor bridges answer from
		// the same connections the primary does.
		const cursorMcpResources: CursorMcpResourceAdapter | undefined = mcpManager && {
			serverNames: () => mcpManager.getConnectedServers(),
			getServerResources: async name => {
				// The manager registers a server's tools before its background
				// resource load finishes, so a frame arriving in that window
				// would read an empty cache and report "advertises nothing".
				await mcpManager.ensureServerResources(name);
				return mcpManager.getServerResources(name);
			},
			readServerResource: (name, uri) => mcpManager.readServerResource(name, uri),
		};
		const cursorExecHandlers = async () => {
			const [{ CursorExecHandlers }, { createBridgeEditTool, createBridgeGrepFactory }] = await Promise.all([
				import("./cursor"),
				import("./cursor-bridge-tools"),
			]);
			// Built on first use rather than eagerly: a session that never reaches
			// Cursor never constructs it.
			let cursorBridgeEditTool: AgentTool | undefined;
			const getCursorBridgeEditTool = (): AgentTool | undefined => {
				// Only when the session actually granted `edit`. `createTools` omits
				// it entirely for a restricted tool set, and the bridge answers native
				// frames that arrive regardless of the advertised catalog — so
				// building one unconditionally would hand a read-only agent a
				// mutating tool it was denied (the issue #5680 escalation).
				if (!editWasGranted) return undefined;
				cursorBridgeEditTool ??= createBridgeEditTool(toolSession, extensionRunner);
				return cursorBridgeEditTool;
			};
			return new CursorExecHandlers({
				cwd,
				// The session's cwd moves (`/cd`, resume, branch restore) while this
				// bridge is built once at startup. Path-confining frames — the native
				// `delete` and a `download_path` resource read — resolve against
				// whichever of the two they are given, so without the live resolver the
				// primary would write into the workspace the session has left while
				// reporting success for the path the server asked about. The advisor
				// bridge already passes one.
				getCwd: () => sessionManager.getCwd(),
				tools: toolRegistry,
				getExecutableTool: resolveToolCommandTool,
				// `pi_edit` needs the `replace`-mode instance specifically, and the
				// registry may still hold the session's own `edit` (any mode) when
				// this session did not start on Cursor.
				getEditReplaceTool: getCursorBridgeEditTool,
				getToolContext: () => toolContextStore.getContext(undefined, true),
				getJudge: (purpose, s) => extensionRunner.getJudge(purpose, s),
				mcpResources: cursorMcpResources,
				emitEvent: event => cursorEventEmitter?.(event),
				getTodoPhases: () => session.getTodoPhases(),
				commitTodoPhases: phases => session.commitTodoPhases(phases),
				// `pi_grep` carries its own context width and match cap, which the
				// shared grep instance fixed at construction cannot express. Gated on
				// the grant: the factory builds a fresh tool and `executeTool` prefers
				// it over the registry, so installing it unconditionally would let a
				// session without `grep` search anyway.
				createGrepTool: grepWasGranted ? createBridgeGrepFactory(toolSession, extensionRunner) : undefined,
				// Native delete and resource-download frames mutate files without a
				// registry tool. Resolve both the transactional active predicate and
				// live access mode: Agent.state.tools commits only after prompt rebuilding,
				// while this predicate revokes before the await and rolls back on failure.
				allowDirectFileMutation: () =>
					(editWasGranted && toolSession.isToolActive?.("edit") === true) ||
					(toolSession.isToolActive?.("write") === true && toolRegistry.has("write")),
			});
		};

		// Resolve the live inline-descriptors setting against the active model.
		// `auto` enforces the per-model policy (inline for Gemini, off otherwise), so
		// a mid-session model switch re-decides it. Prompt and agent (description
		// pruning) must agree: every prompt rebuild re-syncs the agent's pruning.
		const resolveInlineToolDescriptors = (): boolean =>
			shouldInlineToolDescriptors(cfgInlineToolDescriptors.get(settings), (agent?.state.model ?? model)?.id);
		// Wire descriptions are pruned only when the prompt actually carries the tool inventory;
		// the initial build sets it before the agent exists, later rebuilds re-sync the agent.
		let pruneToolDescriptions = false;
		const setPruneToolDescriptions = (prune: boolean): void => {
			pruneToolDescriptions = prune;
			if (agent) agent.pruneToolDescriptions = prune;
		};
		// Latest memory backend instructions rendered for advisor system prompts.
		// Populated by the initial rebuildSystemPrompt below (before the session is
		// constructed) and refreshed on every later rebuild via
		// `setAdvisorMemoryPrompt`.
		let advisorMemoryPrompt: string | undefined;
		// The process agent dir uses the process-wide store; a session rooted in
		// another agent dir keeps its own, closed when the session is disposed.
		// Either opens only when a hint is first looked up, so a session that
		// renders no MCP namespace never creates the database.
		let ownedSkillDescriptionStore: SkillDescriptionStore | undefined;
		// Set by the disposer: a rebuild still running must not open a store nothing would close.
		let skillDescriptionStoreReleased = false;
		const hintStore =
			path.resolve(agentDir) === path.resolve(getAgentDir())
				? undefined
				: (): SkillDescriptionStore | undefined => {
						if (skillDescriptionStoreReleased) return undefined;
						ownedSkillDescriptionStore = openSessionSkillDescriptionStore(agentDir);
						return ownedSkillDescriptionStore ?? sharedSkillDescriptionStore();
					};
		const hintCompressorOptions = {
			getCostGate: currentCostGate,
			getSessionProvider: () => (agent?.state.model ?? model)?.provider,
			usageLedger: sessionManager,
			getTelemetry: () =>
				agent
					? resolveTelemetry(agent.telemetry, agent.sessionId)
					: resolveTelemetry(options.telemetry, providerSessionId),
		};
		// One omp process asks the model for a hint; the others wait on the daemon and read its answer.
		const hintLock = (job: string) => daemonMutex("routing-hints").lock(job);
		mcpNamespaces = new MCPEvalNamespaceCatalog({
			store: hintStore,
			deferCompression: true,
			resources: () => toolSession.mcpManager,
			compress: createSkillDescriptionCompressor(modelRegistry, settings, {
				...hintCompressorOptions,
				purpose: "mcp-namespace-hint",
				oneshotKind: "mcp_namespace_hint",
			}),
			lock: hintLock,
		});
		// Instructions from MCP servers the host connects outside `mcpManager`
		// (ACP client-declared servers); installed via
		// `AgentSession.setMcpServerInstructionsSource`.
		let hostMcpServerInstructions: (() => Map<string, string> | undefined) | undefined;
		/** Live server instructions from the session's own manager and any host source, sorted by server name. */
		const readMcpServerInstructions = (): Map<string, string> | undefined => {
			const own = mcpManager?.getServerInstructions();
			const hosted = hostMcpServerInstructions?.();
			if (!hosted || hosted.size === 0) return own;
			if (!own || own.size === 0) return hosted;
			return new Map([...own, ...hosted].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
		};
		// Last text each CLI prompt file yielded: the first build fails on an unreadable file, a later
		// rebuild (a mid-save truncation, a moved file) keeps what the model already has.
		const loadedPromptFiles = new Map<string, string>();
		const readPromptFile = async (file: string, read: (file: string) => Promise<string>): Promise<string> => {
			try {
				const text = await read(file);
				loadedPromptFiles.set(file, text);
				return text;
			} catch (error) {
				const last = loadedPromptFiles.get(file);
				if (last === undefined) throw error;
				logger.warn("Prompt file unreadable; keeping its last loaded text", { path: file, error: String(error) });
				return last;
			}
		};
		// Discovered `model-instructions/*.md`, refreshed on every rebuild. Both the build and the
		// session's prompt key select them for the model the session chose: a retry fallback keeps its
		// primary's instructions, so the hop can reuse the rendered prompt and its cache.
		let modelInstructions: readonly CompiledModelInstruction[] = [];
		// A session starting on a fallback builds its first prompt before `session` exists; resolve that
		// primary the way `TurnRecovery.retryFallbackPrimary()` does once it is seeded.
		const initialPrimarySelector =
			initialRetryFallback && parseRetryFallbackSelector(initialRetryFallback.originalSelector, modelRegistry);
		const initialFallbackPrimary =
			initialPrimarySelector && modelRegistry.find(initialPrimarySelector.provider, initialPrimarySelector.id);
		const selectModelInstructions = (active: Model | undefined): readonly ModelInstruction[] =>
			resolveModelInstructions(
				modelInstructions,
				(session ? session.retryFallbackPrimary() : initialFallbackPrimary) ?? active,
			);
		const rebuildSystemPrompt: SystemPromptRebuilder = async (
			toolNames,
			tools,
			toolCommands,
			hiddenSkillNames,
		): Promise<BuildSystemPromptResult> => {
			const promptCwd = sessionManager.getCwd();
			const modelInstructionsLoad = loadModelInstructions(promptCwd, agentDir);
			let activeRepoContext = initialActiveRepoContext;
			// Re-discover rules and context files from disk on every session-scoped
			// rebuild. The rule buckets are otherwise frozen at
			// session creation, so a `RULES.md` (or any rule) created or edited while omp
			// runs never reaches the prompt on /clear or /new until restart (issue #10940).
			// resetCapabilities() clears the fs cache at those boundaries, so this observes
			// the current file. TTSR registrations are replaced from the new snapshot while
			// injection state is retained only for rule names that remain registered.
			// Sessions handed an explicit rule set (subagents inherit the parent's) keep it
			// but still re-bucket, so live `ttsr.*` filter changes apply to them too.
			if (hasSession) {
				const disabledExtensions = [...cfgDisabledExtensions.get(settings)];
				// These reads share only the cwd and discovery scope. Start them together:
				// a slow repository lookup must not delay context files or rules, including
				// the first refresh after session_start hooks have edited those files.
				const [repoContext, refreshedContextFiles, ruleItems] = await Promise.all([
					logger.time("resolveActiveRepoContext", resolveRepoContext, promptCwd),
					pinnedContextFiles === undefined
						? logger.time("discoverContextFiles", discoverContextFiles, promptCwd, agentDir, disabledExtensions)
						: undefined,
					pinnedRules ??
						logger
							.time("rediscoverRules", () =>
								// Rebuilds run outside the creation-time invocation scope; pass the
								// session's effective roots so overlay/runtime `extensions:` survive.
								loadCapability<Rule>(ruleCapability.id, {
									cwd: promptCwd,
									agentDir,
									disabledExtensions,
									extensionRoots: buildSessionExtensionRoots(),
								}),
							)
							.then(result => result.items),
				]);
				activeRepoContext = repoContext;
				toolRepoContext = repoContext;
				if (refreshedContextFiles !== undefined) {
					contextFiles = contextFileFilter(refreshedContextFiles);
					toolSession.contextFiles = contextFiles;
					session.setAdvisorContextPrompt(formatAdvisorContextPrompt(contextFiles));
				}
				const ttsrSettings = cfgTtsr.get(settings);
				const buckets = bucketRules(ruleItems, ttsrManager, {
					builtinRules: ttsrSettings.builtinRules,
					disabledRules: ttsrSettings.disabledRules,
					agentName: resolvedAgentName,
					replaceTtsrRules: true,
				});
				rulebookRules = buckets.rulebookRules;
				alwaysApplyRules = buckets.alwaysApplyRules;
				const nextActiveRules = [...rulebookRules, ...alwaysApplyRules, ...ttsrManager.getRules()];
				// Refresh the session-local snapshots too: `rule://` resolution reads
				// `toolSession.activeRules` and spawned subagents inherit `toolSession.rules`,
				// so leaving the construction-time arrays would advertise a new `rule://<name>`
				// the read tool rejects and hand children the stale set.
				toolSession.rules = ruleItems;
				toolSession.activeRules = nextActiveRules;
				if (bindsProcessState) {
					setActiveRules(nextActiveRules);
				}
			}
			const memoryBackend = restrictToolNames ? undefined : await resolveMemoryBackend(settings);
			const memoryInstructions = memoryBackend
				? await memoryBackend.buildDeveloperInstructions(
						agentDir,
						sessionManager.getCwd(),
						settings,
						session,
						taskDepth,
						sessionManager,
					)
				: undefined;
			// Advisors get the same memory block (sharpshooter decisions, mnemopi/
			// hindsight instructions) wrapped as shared background knowledge; the
			// tool-availability caveat lives in the wrapper template.
			advisorMemoryPrompt = formatAdvisorMemoryPrompt(memoryInstructions);
			if (hasSession) session.setAdvisorMemoryPrompt(advisorMemoryPrompt);
			const inlineToolDescriptors = resolveInlineToolDescriptors();
			// A fixed string or array in systemPrompt replaces all generated blocks.
			// Preserve the bookkeeping above, but skip discovering or rendering a
			// template whose output would be discarded.
			if (options.systemPrompt !== undefined && typeof options.systemPrompt !== "function") {
				setPruneToolDescriptions(inlineToolDescriptors);
				return {
					systemPrompt: typeof options.systemPrompt === "string" ? [options.systemPrompt] : options.systemPrompt,
				};
			}

			// Build combined append prompt: memory instructions + auto-learn guidance
			// + mounted MCP route guidance + optional MCP server instructions. For UI
			// sessions MCP discovery is deferred, so the initial registry and
			// `getServerInstructions()` are empty until the background connect
			// completes; the rebuild that `refreshMCPTools` triggers post-discovery
			// then picks up the mounted routes and any connected-server instructions.
			const serverInstructions = readMcpServerInstructions();
			// Drive guidance off the auto-learn BUILTINS currently registered (provenance,
			// not just an active name): a custom/extension tool that merely shares the
			// name is not built-in, and the settings reconcile adds/removes the built-ins
			// as `autolearn.enabled` flips — so a subagent that filtered them out or a
			// same-named custom tool while auto-learn is off get no guidance.
			const autoLearnInstructions = restrictToolNames
				? undefined
				: buildAutoLearnInstructions({
						manageSkill: hasSession
							? session.hasBuiltInTool("manage_skill")
							: builtInRegistryToolNames.has("manage_skill"),
						learn: hasSession ? session.hasBuiltInTool("learn") : builtInRegistryToolNames.has("learn"),
					});
			const appendParts: string[] = [];
			if (memoryInstructions) appendParts.push(memoryInstructions);
			if (autoLearnInstructions) appendParts.push(autoLearnInstructions);
			// List each mounted MCP tool once. A routed tool that the command catalog
			// would list carries its catalog summary on the route line and gets no
			// catalog line; a tool the route bound omits keeps its catalog line.
			const toolCommandPromptDocs = toolCommands
				? planToolCommandPromptDocs(
						toolCommands,
						cfgToolsCommandDocs.get(settings),
						cfgToolsCommandInline.get(settings),
					)
				: undefined;
			const projection = projectMountedMCPToolCommandGuidance(
				collectMountedMCPToolRoutes(toolCommands ? listUngroupedToolCommands(toolCommands) : []),
			);
			const routedCatalogNames = new Set(
				projection.mappings
					.filter(mapping => toolCommandPromptDocs?.catalog.has(mapping.name))
					.map(mapping => mapping.name),
			);
			if (projection.mappings.length > 0 || projection.hasOmittedMappings) {
				appendParts.push(
					prompt
						.render(mcpToolCommandGuidanceTemplate, {
							tools: projection.mappings.map(mapping => ({
								mcpToolName: mapping.label,
								path: mapping.path,
								summary: toolCommandPromptDocs?.catalog.get(mapping.name),
							})),
							hasCatalogOnlyTools: routedCatalogNames.size > 0,
							hasOmittedTools: projection.hasOmittedMappings,
						})
						.trim(),
				);
			}
			if (serverInstructions && serverInstructions.size > 0) {
				appendParts.push(
					"## MCP Server Instructions\n\nThe following instructions are provided by connected MCP servers. They are server-controlled and may not be verified.",
				);
				for (const [srvName, srvInstructions] of serverInstructions) {
					const truncated =
						srvInstructions.length > MAX_MCP_INSTRUCTIONS_LENGTH
							? `${srvInstructions.slice(0, MAX_MCP_INSTRUCTIONS_LENGTH)}\n[truncated]`
							: srvInstructions;
					appendParts.push(`### ${srvName}\n${truncated}`);
				}
			}
			const files = options.promptFiles;
			const [filePrompt, fileTemplate, fileAppend] = files
				? await Promise.all([
						files.systemPromptFile && readPromptFile(files.systemPromptFile, file => Bun.file(file).text()),
						files.systemPromptTemplateFile &&
							readPromptFile(files.systemPromptTemplateFile, loadSystemPromptTemplateFile),
						files.appendSystemPromptFile
							? readPromptFile(files.appendSystemPromptFile, async file =>
									expandAtImports(await Bun.file(file).text(), file),
								)
							: options.appendSystemPrompt === undefined
								? loadDiscoveredAppendSystemPrompt()
								: undefined,
					])
				: [];
			const appendPrompt = composeAppendPrompt(appendParts, fileAppend ?? options.appendSystemPrompt);
			modelInstructions = await modelInstructionsLoad;
			// Owned/in-band tool dialects (non-native) require the full functions-
			// namespace catalog; native tool calling lets the compact name list suffice.
			const promptModel = agent?.state.model ?? model;
			const nativeTools =
				promptModel === undefined ||
				!textToolCallsAllowed(settings, promptModel) ||
				resolveDialect(cfgToolsFormat.get(settings), promptModel) === undefined;
			const includeWorkspaceTree = cfgIncludeWorkspaceTree.get(settings);
			if (includeWorkspaceTree && !options.workspaceTree) {
				const treeRoot = path.resolve(promptCwd);
				const treeEpoch = hasSession ? session.transcriptEpoch : 0;
				const conversation = sessionManager.getSessionId();
				const held = workspaceTrees.get(conversation);
				const stale =
					treeEpoch !== workspaceTreeEpoch ||
					((workspaceTreeConversation ?? conversation) === conversation && treeRoot !== workspaceTreeRoot);
				// Not stale: a conversation seen before gets its own scan back; one first
				// seen here shares the current scan when it describes the same directory.
				const kept = stale
					? undefined
					: held?.root === treeRoot
						? held.scan
						: treeRoot === workspaceTreeRoot
							? workspaceTreePromise
							: undefined;
				const scan = kept ?? scanWorkspaceTree(treeRoot);
				workspaceTrees.set(conversation, { root: treeRoot, scan });
				workspaceTreeConversation = conversation;
				workspaceTreeRoot = treeRoot;
				workspaceTreeEpoch = treeEpoch;
				if (scan !== workspaceTreePromise) {
					workspaceTreePromise = scan;
					scan.then(
						tree => {
							if (workspaceTreePromise === scan) lateWorkspaceTree = tree;
						},
						() => {},
					);
				}
			}
			// Mounted reader commands stay out of the direct inventory, but their skill
			// capability still drives catalog/URI guidance: project them into the
			// compact metadata map (inventory rendering stays driven by `toolNames`).
			const mountedPromptToolNames = toolCommands ? toolCommandEntries(toolCommands).map(entry => entry.name) : [];
			const promptTools = projectSystemPromptToolMetadata(
				tools,
				nativeTools && !inlineToolDescriptors
					? { mode: "compact", toolNames: [...toolNames, ...mountedPromptToolNames] }
					: { mode: "full" },
			);
			const defaultPrompt = await buildSystemPromptInternal({
				cwd: promptCwd,
				additionalWorkspaceRoots: sessionManager.getAdditionalDirectories(),
				noContextFiles: options.noContextFiles,
				excludeAgentsMd,
				mountedCommands: toolCommands ? toolCommandEntries(toolCommands) : [],
				toolCommandDocs: toolCommandPromptDocs
					? renderToolCommandPromptDocs(toolCommandPromptDocs, routedCatalogNames)
					: "",
				resolvedCustomPrompt: filePrompt ?? options.customSystemPrompt,
				systemPromptTemplate: fileTemplate ?? options.systemPromptTemplate,
				modelSystemPromptTemplates: systemPromptTemplatePatterns.get(settings),
				modelInstructions: selectModelInstructions(agent?.state.model ?? model),
				skills: cfgSkillful.get(settings) ? (session?.skills ?? skills) : [],
				hiddenSkills: hiddenSkillNames,
				contextFiles,
				tools: promptTools,
				toolNames,
				rules: rulebookRules,
				alwaysApplyRules,
				resolvedAppendSystemPrompt: appendPrompt,
				skillsSettings: cfgSkills.get(settings),
				inlineToolDescriptors,
				nativeTools,
				intentField: intentTracingActive(settings) ? INTENT_FIELD : undefined,
				// Spotlight ranks output against the call's intent: experiment sessions ask what each call's output is for.
				intentGuidance: spotlightExperiment ? SPOTLIGHT_INTENT_GUIDANCE : undefined,
				// task.eager steers the top-level agent only; subagents keep the model's own delegation policy.
				eagerTasks: agentKind === "main" && cfgTaskEager.get(settings) !== "default",
				eagerTasksAlways: agentKind === "main" && cfgTaskEager.get(settings) === "always",
				taskBatch: cfgTaskBatch.get(settings),
				scoutAvailable: isScoutSpawnable(cfgTaskDisabledAgents.get(settings), options.spawns ?? "*"),
				delegationBias: sessionDelegationBias(toolSession),
				taskIrcEnabled: !restrictToolNames && isIrcEnabled(settings, options.taskDepth ?? 0, isSubagentSession),
				autoQaEnabled: !restrictToolNames && isAutoQaEnabled(settings),
				ovnfs: ovnfsCommand(settings),
				secretsEnabled: isSecretsPasteEnabled(cfgSecretsEnabled.get(settings)),
				// Shaping needs `read` to bring cut lines back; without it nothing is shaped (`shapingExperiment`).
				resultShaping: spotlightExperiment && toolNames.includes("read") ? SHAPE_RULE : undefined,
				workspaceTree: workspaceTreePromise ?? emptyWorkspaceTree,
				includeWorkspaceTree,
				memoryBackend: memoryBackend?.id,
				securityEnabled: cfgSecurityEnabled.get(settings),
				settingsApproval: toolSession.settingsApproval === true,
				crossInstanceAgents: cfgTaskCrossInstance.get(settings),
				evalPreludes: toolSession.getAdvertisedEvalPreludes?.(),
				model: getActiveModelString(),
				includeModelInPrompt: cfgIncludeModelInPrompt.get(settings),
				personality: agentKind === "sub" || options.printMode === true ? "none" : cfgPersonality.get(settings),
				interactiveChrome: options.printMode !== true,
				subagent: agentKind === "sub",
				agentMessaging: isIrcEnabled(settings, options.taskDepth ?? 0, isSubagentSession),
				mcpUriAccess: options.mcpServers?.length !== 0,
				renderMermaid: tuiTranscript && cfgTuiRenderMermaid.get(settings),
				renderSvg: tuiTranscript && cfgTuiRenderSvg.get(settings),
				renderEmbeds: tuiTranscript && cfgTuiRenderEmbeds.get(settings),
				autoGraph: tuiTranscript && cfgTuiAutoGraph.get(settings) !== "off",
				renderBlocks: tuiTranscript,
				reactions: agentKind === "main" && options.hasUI === true && cfgTuiReactions.get(settings),
				activeRepoContext,
			});

			if (typeof options.systemPrompt !== "function") {
				setPruneToolDescriptions(inlineToolDescriptors && defaultPrompt.toolCatalog !== undefined);
				return defaultPrompt;
			}
			const customPrompt = options.systemPrompt(defaultPrompt.systemPrompt);
			const promptBlocks = typeof customPrompt === "string" ? [customPrompt] : customPrompt;
			const catalog = defaultPrompt.toolCatalog;
			const toolCatalog = catalog && promptBlocks.some(block => block.includes(catalog.text)) ? catalog : undefined;
			setPruneToolDescriptions(inlineToolDescriptors && toolCatalog !== undefined);
			return {
				systemPrompt: promptBlocks,
				// The viewer attributes only default blocks the callback left unchanged.
				sources: defaultPrompt.sources,
				toolCatalog,
			};
		};

		const toolNamesFromRegistry = Array.from(toolRegistry.keys());
		const explicitlyRequestedToolNames = options.toolNames ? normalizeToolNames(options.toolNames) : undefined;
		// When `requireYieldTool` is set, the subagent's prompts and idle-reminders demand a
		// `yield` call to terminate. The tool registry already includes `yield` (see
		// `createTools`), but an explicit `toolNames` list (agent frontmatter `tools` omits
		// it) would otherwise drop it from the active set — leaving the model unable to
		// satisfy the contract.
		if (
			options.requireYieldTool === true &&
			explicitlyRequestedToolNames &&
			!explicitlyRequestedToolNames.includes("yield")
		) {
			explicitlyRequestedToolNames.push("yield");
		}
		// Session-managed builtins may be force-included by createTools. Keep the
		// active set consistent with that registry decision, using built-in
		// provenance so same-named extension tools are never force-activated.
		if (!restrictToolNames && explicitlyRequestedToolNames) {
			for (const name of SESSION_MANAGED_BUILTIN_TOOL_NAMES) {
				if (builtInToolNames.includes(name) && !explicitlyRequestedToolNames.includes(name)) {
					explicitlyRequestedToolNames.push(name);
				}
			}
		}
		// Checkpoint and rewind are a pair: `createTools` auto-includes the sister
		// tool in the registry, but an explicit `toolNames` list would otherwise
		// drop it from the ACTIVE set — leaving the agent able to checkpoint but
		// unable to rewind (or vice versa). Mirror the pairing here. Unlike the
		// manage_skill/learn mirror above, this is a safety pairing — it applies
		// to restricted sessions too.
		if (explicitlyRequestedToolNames) {
			if (builtInToolNames.includes("checkpoint") && !explicitlyRequestedToolNames.includes("rewind")) {
				explicitlyRequestedToolNames.push("rewind");
			} else if (builtInToolNames.includes("rewind") && !explicitlyRequestedToolNames.includes("checkpoint")) {
				explicitlyRequestedToolNames.push("checkpoint");
			}
		}
		const requestedToolNames = explicitlyRequestedToolNames ?? toolNamesFromRegistry;
		const normalizedRequested = requestedToolNames.filter(name => toolRegistry.has(name));
		const defaultInactiveToolNames = new Set(
			toolNamesFromRegistry.filter(name => {
				const tool = toolRegistry.get(name);
				return tool?.defaultInactive === true || tool?.hidden === true;
			}),
		);
		const requestedActiveToolNames = normalizedRequested.filter(name => name !== "goal");
		const explicitlyRequestedToolNameSet = explicitlyRequestedToolNames
			? new Set(explicitlyRequestedToolNames)
			: undefined;
		const inheritedMountedNames = options.mountedToolNames && new Set(options.mountedToolNames);
		const presentationPinnedToolNames =
			explicitlyRequestedToolNames && inheritedMountedNames
				? new Set(explicitlyRequestedToolNames.filter(name => !inheritedMountedNames.has(name)))
				: explicitlyRequestedToolNameSet;
		// Special tools are never requested: their presentation follows the command
		// transport and whether each has something to act on (see below).
		const initialRequestedActiveToolNames = (
			options.toolNames
				? requestedActiveToolNames
				: requestedActiveToolNames.filter(name => !defaultInactiveToolNames.has(name))
		).filter(name => !SPECIAL_TOOL_NAMES.has(name));
		let initialToolNames = [...initialRequestedActiveToolNames];

		// Custom tools and extension-registered tools are always included
		// unless the effective registry winner is hidden / defaultInactive. Restricted callers own the list.
		const alwaysInclude: string[] = restrictToolNames
			? []
			: [
					...sdkCustomTools.map(t => t.name),
					...registeredTools.map(t => t.definition.name),
					...settingsGatedCustomEntries.keys(),
				].filter(name => !defaultInactiveToolNames.has(name));
		for (const name of alwaysInclude) {
			if (toolRegistry.has(name) && !initialToolNames.includes(name)) {
				initialToolNames.push(name);
			}
		}
		initialToolNames = presentationOrder(initialToolNames, builtInRegistryToolNames);

		// Pre-register in the global agent registry BEFORE building the system prompt,
		// so that subagents launched in the same parallel batch can see each other in
		// their initial `# IRC Peers` block (rendered inside `rebuildSystemPrompt`).
		// The session reference is attached after construction below.
		const registrationInput = {
			id: resolvedAgentId,
			displayName: resolvedAgentDisplayName,
			kind: agentKind,
			parentId: options.parentAgentId,
			parentSessionKey: options.parentSessionKey,
			history: options.rootSessionId === undefined ? undefined : { rootSessionId: options.rootSessionId },
			session: null,
			sessionFile: sessionManager.getSessionFile() ?? null,
			// Storage cannot cross threads: only a custom backend's session is pinned to the registry's thread.
			sessionStorage: sessionManager.getSessionFile()
				? customSessionStorage(sessionManager.getStorage())
				: undefined,
			status: "running" as const,
		};
		registeredAgentRef =
			options.expectedAgentRef === undefined
				? agentRegistry.register(registrationInput)
				: agentRegistry.registerIfAvailable(registrationInput, options.expectedAgentRef);
		if (!registeredAgentRef && options.expectedAgentRef === null) {
			// A fresh spawn collided with an id registered since the check at the
			// start. If a provably-dead parked corpse holds it, reclaim it so this new
			// generation can take the id instead of failing forever at construction
			// (#8490).
			if (await freeAgentIdForSpawn(agentRegistry, resolvedAgentId)) {
				registeredAgentRef = agentRegistry.registerIfAvailable(registrationInput, null);
			}
		}
		if (!registeredAgentRef) {
			throw new AgentIdOwnedError(resolvedAgentId);
		}
		// A reused parked ref remains parked until the new AgentSession is fully
		// constructed and attached. Startup failure therefore leaves it revivable.
		hasRegistered = options.expectedAgentRef === undefined || options.expectedAgentRef === null;

		// With `eval` selected, MCP tools of every server (`mcp.evalNamespaces`, exclusive) or of
		// servers above `mcp.namespaceThreshold` present as eval namespace methods (same rule as
		// `SessionTools` applies on every later change). Only exclusive binding keeps them off bash;
		// auto-namespaced tools still mount as their server's command.
		const initialEvalSelected = initialToolNames.includes("eval");
		const initialEvalExclusive = initialEvalSelected && bindsMcpToEval();
		if (initialEvalSelected) {
			const namespaced = namespacedMCPToolNames(
				initialToolNames.flatMap(name => {
					const tool = toolRegistry.get(name);
					return tool ? [tool] : [];
				}),
				mcpNamespaceThreshold(),
			);
			initialEvalBoundToolNames = initialToolNames.filter(
				name => isEvalNamespaceTool(toolRegistry.get(name)) && (initialEvalExclusive || namespaced.has(name)),
			);
		}
		const initialEvalBound = new Set(initialEvalBoundToolNames);
		if (initialEvalExclusive) initialToolNames = initialToolNames.filter(name => !initialEvalBound.has(name));
		// Partition the initial enabled set for the command transport. Tool instances
		// remain in the canonical map; only presentation names move between layers.
		// Tools run as commands inside the `bash` tool, so mounting engages only
		// when `bash` starts enabled and a tool that can run them is still there.
		const commandTransportActive =
			toolSession.toolCommands !== undefined && commandHostAvailable() && initialToolNames.includes("bash");
		if (toolSession.toolCommands) {
			const topLevelToolNames: string[] = [];
			const mountedNames: string[] = [];
			for (const name of initialToolNames) {
				const tool = toolRegistry.get(name);
				const explicitlyRequested = presentationPinnedToolNames?.has(name) === true;
				if (tool && commandTransportActive && !explicitlyRequested && isMountableAsToolCommand(tool))
					mountedNames.push(name);
				else topLevelToolNames.push(name);
			}
			toolSession.toolCommands.mountedNames.clear();
			for (const name of mountedNames) toolSession.toolCommands.mountedNames.add(name);
			initialToolNames = topLevelToolNames;
		}
		initialToolNames = initialToolNames.filter(name => !initialEvalBound.has(name));
		// Without the command transport, the special tools present top-level.
		if (!commandTransportActive) {
			const topLevelTools = initialToolNames.flatMap(name => {
				const tool = toolRegistry.get(name);
				return tool ? [tool] : [];
			});
			const planModeEnabled = toolSession.getPlanModeState?.()?.enabled === true;
			for (const name of SPECIAL_TOOL_NAMES) {
				if (toolRegistry.has(name) && specialToolApplies(name, { tools: topLevelTools, planModeEnabled })) {
					initialToolNames.push(name);
				}
			}
		}

		setSessionActiveToolNames(initialToolNames);
		const { systemPrompt, sources: systemPromptSources } = await logger.time(
			"buildSystemPrompt",
			rebuildSystemPrompt,
			initialToolNames,
			toolRegistry,
			toolSession.toolCommands,
			options.initialSkillVisibility?.promptHiddenNames,
		);

		const promptTemplates = await promptTemplatesPromise;
		toolSession.promptTemplates = promptTemplates;

		const slashCommands = await slashCommandsPromise;

		// Keep image blocks off the wire when they'd be rejected: either the user
		// disabled images (`images.blockImages`) or the active model's wire sends
		// none. The latter covers switching from a vision model to a text-only
		// one mid-session — historical image blocks would otherwise be replayed to
		// a provider that 400s on them (#5400) — and routes that strip images,
		// whose blocks would otherwise be normalized and published for nothing.
		// Read both dynamically so a `/model` switch or setting change takes
		// effect on the next turn.
		const convertToLlmWithBlockImages = (messages: AgentMessage[], reader: Model | undefined): Message[] => {
			const converted = convertToLlm(messages, reader, secrets.obfuscator);
			if (cfgImagesBlockImages.get(settings)) {
				return replaceLlmImagesWithText(converted, "Image reading is disabled.");
			}
			const activeModel = agent?.state.model ?? model;
			// Leave images in place when `images.describeForTextModels` will replace them in
			// `transformProviderContext`. Stripping first leaves only the omitted placeholder,
			// so this turn (and later ones) never see the vision description.
			if (
				activeModel &&
				!sendsImageInputOnWire(activeModel) &&
				!shouldDescribeImagesForTextModel(activeModel, settings)
			) {
				return replaceLlmImagesWithText(
					converted,
					"[image omitted: the active model does not support image input]",
				);
			}
			return converted;
		};

		// Final convertToLlm: live provider replay drops API-level refusal errors,
		// then applies secret obfuscation to the remaining outbound context.
		const convertToLlmFinal = (messages: AgentMessage[], reader: Model | undefined): Message[] => {
			const converted = filterProviderReplayMessages(convertToLlmWithBlockImages(messages, reader));
			const obfuscator = secrets.obfuscator;
			if (!obfuscator?.hasSecrets()) return converted;
			return obfuscateMessages(obfuscator, converted);
		};

		const transformContext = async (messages: AgentMessage[], signal?: AbortSignal) => {
			// Descriptions recorded by older versions were made for the model active back then; the provider
			// transform describes each image for the model actually receiving it.
			const current = messages.some(isLegacyImageDescription)
				? messages.filter(message => !isLegacyImageDescription(message))
				: messages;
			const withContext = await extensionRunner.emitContext(current, signal, extensions =>
				session?.noteExtensionPrefixRewrite("context", extensions),
			);
			return wrapSteeringForModel(withContext);
		};
		// Per-request provider-context transforms. Obfuscate FIRST so secrets are
		// redacted from text before snapcompact rasterizes it into PNG frames. Clamp
		// to the provider budget before normalizing decoder-incompatible images so
		// dropped historical images never pay a transcode cost.
		// URL-mirrored images: providers that fetch image URLs get a broker URL
		// instead of inline base64. Decoration runs LAST among image transforms so
		// the served bytes are exactly the bytes that would have shipped inline.
		// Live-bound: `images.urls.*` changes rebuild the service between requests.
		const blobBroker = new LiveImageUrlService(
			settings,
			() => sessionManager.getCwd(),
			model => resolveProviderFileCredential(modelRegistry, model, providerSessionId),
		);
		disposeCallbacks.add(() => blobBroker.dispose());
		// Always installed; the getter-backed options are snapshotted per request,
		// so `snapcompact.*` changes apply on the next call (a no-op while both are off).
		const snapcompactInline = new SnapcompactInlineTransformer(
			{
				get renderSystemPrompt() {
					return cfgSnapcompactSystemPrompt.get(settings);
				},
				get renderToolResults() {
					return cfgSnapcompactToolResults.get(settings);
				},
				get shape() {
					return cfgSnapcompactShape.get(settings);
				},
				get evictionStepPercent() {
					return cfgImagesEvictionStep.get(settings);
				},
			},
			// Journal the tokens each imaged tool result keeps off the wire
			// (frames never reach session.jsonl, so this is their only trace).
			createSnapcompactSavingsRecorder(() => sessionManager.getSessionFile() ?? null),
			// With a serving blob broker, frames become lazy URLs: rasterized
			// only when a provider fetches them, never held as pixels here.
			blobBroker,
		);
		const sentFormEpoch = (model: Model) => session?.sentFormEpochFor(model) ?? 0;
		const sentImages = new SentImages({
			epoch: sentFormEpoch,
			onPrefixRewrite: model => session?.notePrefixRewrite(model),
			branch: sessionManager,
		});
		// Shared by every conversation, so an image is described once for the session.
		const imageDescriptions = new ImageDescriptions(() => ({
			sentFormEpoch,
			modelRegistry,
			settings,
			localProtocolOptions,
			telemetryConfig: agent?.telemetry,
			sessionId: sessionManager.getSessionId(),
			costGate: currentCostGate(),
			usageLedger: sessionManager,
		}));
		// One transform per conversation: the date/cwd reminder remembers what each
		// conversation was sent, and `sent` what became of its images, so the main loop
		// and every advisor get their own. Only the main loop journals them in the session.
		const createTransformProviderContext = (
			dateCwdReminder = new DateCwdReminderInjector(),
			sent = new SentImages({ epoch: sentFormEpoch }),
		) => {
			return async (context: Context, transformModel: Model, signal?: AbortSignal): Promise<Context> => {
				// First, so the obfuscator also redacts secrets a description read off an image.
				let transformed = await imageDescriptions.transform(context, transformModel, signal);
				// Before the obfuscator, so it also redacts the source paths the dropped recordings' notes name.
				transformed = clampProviderContextAudio(transformed, transformModel, cfgImagesEvictionStep.get(settings));
				transformed = obfuscateProviderContext(secrets.obfuscator, transformed);
				// The archive was sized for the model active at the last context build; a model switch may have lowered the budget.
				const archived = countImageBlocks(transformed, true) > 0;
				transformed = capArchiveFrameBytes(transformed, transformModel);
				const archiveFrames = archived ? countImageBlocks(transformed, true) : 0;
				transformed = await snapcompactInline.transform(transformed, transformModel, sent);
				const images = archived ? countImageBlocks(transformed) : 0;
				const evictedImages = sent.evictedFor(transformModel);
				transformed = clampProviderContextImages(
					transformed,
					transformModel,
					cfgImagesEvictionStep.get(settings),
					evictedImages,
				);
				transformed = await normalizeProviderContextImagesForModel(
					transformed,
					transformModel,
					!cfgImagesNoAutoResize.get(settings),
				);
				transformed = await loadProviderMedia(
					transformed,
					transformModel,
					cfgImagesEvictionStep.get(settings),
					sessionManager,
					signal,
				);
				// After the model-specific normalizers: they carry better wording for the
				// cases they own (STB WebP), so this stays the backstop for everything
				// else, and it runs before the blob broker uploads any of these bytes.
				transformed = await dropUnreadableContextImages(transformed, transformModel);
				// Switching kept-inline images to references over the byte budget is a sanctioned prefix move.
				transformed = await blobBroker.decorateContext(transformed, transformModel, sent);
				// Byte budget after decoration: URL/file-referenced images carry no inline bytes.
				transformed = clampProviderContextImageBytes(
					transformed,
					transformModel,
					cfgImagesEvictionStep.get(settings),
					evictedImages,
				);
				// At least this many: every image the limits above left out is taken to be a frame.
				sent.archiveFrames = archived
					? Math.max(0, archiveFrames - Math.max(0, images - countImageBlocks(transformed)))
					: undefined;
				// Keep per-request volatility out of the system prompt: the date/cwd
				// reminder rides on the first user turn so open-weight providers keep
				// their tool-schema prefix cache (#7404).
				return dateCwdReminder.transform(
					transformed,
					formatLocalCalendarDate(),
					normalizePromptPath(sessionManager.getCwd()),
				);
			};
		};
		const mainReminder = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
		const transformProviderContext = createTransformProviderContext(mainReminder, sentImages);
		const onPayload = async (payload: unknown, model?: Model, signal?: AbortSignal) => {
			return await extensionRunner.emitBeforeProviderRequest(payload, model, signal);
		};
		const onResponse: SimpleStreamOptions["onResponse"] = async (response, model, signal) => {
			await extensionRunner.emitAfterProviderResponse(response, model, signal);
		};

		const setToolUIContext = (uiContext: ExtensionUIContext, hasUI: boolean) => {
			toolContextStore.setUIContext(uiContext, hasUI);
		};

		const initialTools = initialToolNames
			.map(name => toolRegistry.get(name))
			.filter((tool): tool is AgentTool => tool !== undefined);

		// `model` is final here: deferred patterns, auth fallback, and extension
		// role reclaim have all run, so a resolver can scope tiers to its family.
		const resolvedServiceTierByFamily = options.resolveServiceTierByFamily?.(model);
		const configuredServiceTierByFamily =
			resolvedServiceTierByFamily ??
			(hasServiceTierEntry ? (existingSession.serviceTier ?? {}) : cfgTiers.get(settings));
		const persistInitialServiceTier =
			options.openAIServiceTier !== undefined ||
			resolvedServiceTierByFamily !== undefined ||
			options.modelSpeed !== undefined;
		const initialServiceTierByFamily = { ...configuredServiceTierByFamily };
		if (options.openAIServiceTier === null) {
			delete initialServiceTierByFamily.openai;
		} else if (options.openAIServiceTier !== undefined) {
			initialServiceTierByFamily.openai = options.openAIServiceTier;
		}
		if (options.modelSpeed && model) {
			const family = serviceTierFamily(model);
			const setting = MODEL_SPEED_TIERS[options.modelSpeed];
			if (family && realizesServiceTierSetting(setting, model)) {
				const tier = serviceTierSettingToTier(setting);
				if (tier) initialServiceTierByFamily[family] = tier;
				else delete initialServiceTierByFamily[family];
			} else {
				logger.warn("Startup model cannot run the requested speed; keeping its configured tier", {
					model: formatModelString(model),
					speed: options.modelSpeed,
				});
			}
		}

		// One-shot launch-latency marker: fired the first time the loop dispatches
		// a chat request to the provider transport. See onFirstChatDispatch.
		let notifyFirstChatDispatch = options.onFirstChatDispatch;
		// Consumed by the first main-loop request, the only one that can share a head still being written.
		let promptCacheMember = options.promptCacheMember;
		// Shared, settings-aware stream wrapper used by the main agent, advisor,
		// and side-channel requests (`/btw`, `/omfg`, IRC auto-replies, handoff).
		// Keeps configured thinking budgets, Kimi format, OpenRouter sticky-routing
		// variants, in-flight caps, and the loop guard consistent across every
		// provider call the session drives. Wrapped in a per-provider concurrency limiter so
		// each LLM HTTP request — not the whole subagent lifecycle — holds the
		// slot, preventing the nested-spawn deadlock from issue #3749.
		// Every attempt this session sends (primary, side-channel, advisor, cache warming,
		// image-source retries) passes the session tree's cost gate once it holds its
		// concurrency slot, and adds its cost to the gate before releasing the slot.
		const settingsBoundStreamFn = wrapStreamFnWithBlobUrlFallback(
			wrapStreamFnWithProviderConcurrency(
				settings,
				guardStreamFn(
					createSettingsAwareStreamFn(settings, undefined, {
						canAutoAccept: streamModel =>
							anthropicSlowModeHasNoSiblingHeadroom(modelRegistry.authStorage, streamModel, session?.sessionId),
						notify: (level, message) => session?.emitNotice(level, message, "anthropic-slow-mode"),
						onLane: lane => session?.noteAnthropicSlowModeLane(lane),
						disableServerSideFallback: options.disableServerSideFallback,
					}),
					currentCostGate,
				),
			),
			() => blobBroker.current,
			() => cfgImagesEvictionStep.get(settings),
		);
		// Outbound credential-pattern redaction follows THIS session's `secrets.enabled` per
		// request, not the process-wide switch (the newest effect holder's): concurrent ACP/SDK
		// sessions in one process each keep their own policy.
		const secretWireNumbers = new SecretWireNumbers();
		const settingsAwareStreamFn: StreamFn = (streamModel, context, streamOptions) => {
			if (cfgOffline.get(settings) && streamModel.provider !== session?.model?.provider) {
				return Promise.reject(new Error("Offline mode restricts model calls to the active session provider."));
			}
			const obfuscator = secrets.obfuscator?.obfuscates() ? secrets.obfuscator : undefined;
			const secretWire =
				obfuscator && !streamModel.requiresGlyphTokenization
					? new SecretWireRequest(obfuscator, secretWireNumbers, context)
					: undefined;
			// Custom APIs take Context directly. Provider hooks and pi-native routing
			// win before that registry lookup; those paths require payload proof.
			const directContext =
				secretWire !== undefined &&
				streamModel.transport !== "pi-native" &&
				!getProviderHooks(streamModel.provider)?.stream &&
				getCustomApi(streamModel.api) !== undefined;
			const outbound = directContext ? (secretWire?.projectContext(context) ?? context) : context;
			const stream = withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)), () =>
				settingsBoundStreamFn(streamModel, outbound, {
					...streamOptions,
					thinkingCapabilityDbPath: modelRegistry.modelsDbPath,
					onPayload:
						secretWire && !directContext
							? async (payload, model, signal) => {
									const project = secretWire.projectPayload(payload);
									const replacement = await streamOptions?.onPayload?.(payload, model, signal);
									const final = replacement === undefined ? payload : replacement;
									const projected = project(final);
									return projected === final ? replacement : projected;
								}
							: streamOptions?.onPayload,
					// An attempt a replay-safe retry discarded was sent and may be billed: journal it as its
					// own call so its tokens, cost and credits count, apart from the reply that replaced it.
					onDiscardedAttempt:
						streamOptions?.onDiscardedAttempt ??
						((message, reason) =>
							journalCompletion(sessionManager, { purpose: `stream-retry:${reason}`, usageOnly: true })?.(
								message,
							)),
				}),
			);
			if (!obfuscator) return stream;
			const scrub = (inner: AssistantMessageEventStream) =>
				obfuscator.withOutputRedaction(() => obfuscateProviderStream(obfuscator, inner, secretWire?.canonicalize));
			return stream instanceof Promise
				? stream.then(scrub, error => {
						throw obfuscator.withOutputRedaction(() => obfuscateProviderError(obfuscator, error));
					})
				: scrub(stream);
		};
		// The main turn and the requests that share its prompt cache already sent the
		// full settings budget table, including levels the user never set. Advisors
		// call `settingsAwareStreamFn` directly so those unset levels stay off the
		// request and the model keeps its own budget.
		const conversationStreamFn: StreamFn = (streamModel, context, streamOptions) =>
			settingsAwareStreamFn(streamModel, context, {
				...streamOptions,
				thinkingBudgets: streamOptions?.thinkingBudgets ?? cfgThinkingBudgets.get(settings),
			});
		const persistentThinking = new PersistentThinking({ root: !isSubagentSession, deadline: options.deadline });
		if (options.persistentThinkingSource)
			persistentThinking.inherit(options.persistentThinkingSource, providerSessionId);
		// Prompt-cache warmer for the main agent loop only: refreshes the last
		// request through the same stream as the main turn just before the entry
		// would expire, so long tool calls and idle gaps do not force a full-prefix
		// cache re-write, and bridges a wait that outgrows renting with
		// compaction. One-shot sessions opt out via `cacheWarming: "off"`.
		const cacheWarmingCap = options.cacheWarming ?? "idle";
		const cacheWarmer: CacheWarmer | undefined =
			cacheWarmingCap === "off"
				? undefined
				: new CacheWarmer({
						stream: (model, context, streamOptions) => conversationStreamFn(model, context, streamOptions),
						getPromptTokens: () => session.lastPromptTokens(),
						getMode: () => capCacheWarmingMode(cfgProvidersCacheWarming.get(settings), cacheWarmingCap),
						decide: event => extensionRunner.emitCacheWarmingDecision(event),
						bridge: {
							strategy: () => cfgProvidersCacheWarmingStrategy.get(settings),
							thresholdTokens: model =>
								resolveBridgeCompactionThreshold(
									model.contextWindow ?? 0,
									cfgProvidersCacheWarmingCompactPercent.get(settings),
									cfgProvidersCacheWarmingCompactTokens.get(settings),
								),
							contextTokens: () => session.bridgeContextTokens(),
							estimate: promptTokens => session.bridgeCompactionEstimate(promptTokens),
							compact: () => session.startBridgeCompaction(),
						},
					});
		const transformToolCallArguments = (args: Record<string, unknown>): Record<string, unknown> => {
			const obfuscator = secrets.obfuscator;
			const safe = obfuscator?.obfuscates() ? obfuscateToolArguments(obfuscator, args) : args;
			const maxTimeout = cfgToolsMaxTimeout.get(settings);
			return maxTimeout > 0 && typeof safe.timeout === "number"
				? { ...safe, timeout: Math.min(safe.timeout, maxTimeout) }
				: safe;
		};
		const prepareToolExecutionArguments = (args: Record<string, unknown>, toolName: string, tool?: AgentTool) =>
			tool instanceof ExtensionToolWrapper ? args : prepareSecretArguments(secrets.obfuscator, args, toolName);
		const transformToolResult = (result: AgentToolResult<unknown>) => {
			const obfuscator = secrets.obfuscator;
			if (!obfuscator?.obfuscates()) return result;
			const known = deliveringDetails;
			deliveringDetails = undefined;
			return obfuscateToolResult(obfuscator, result, known);
		};
		const sanitizeToolText = (text: string) => secrets.obfuscator?.obfuscate(text) ?? text;
		// Live-bound speculation config: the Agent captures this object once at
		// construction but reads `enabled` per turn through a getter, so
		// mid-session settings UI toggles take effect without a session recreate.
		const speculativeToolExecution = createSpeculativeToolExecutionConfig(settings, toolSession, extensionRunner);
		let mainRequestProvider: string | undefined;

		agent = new Agent({
			initialState: {
				systemPrompt,
				model,
				thinkingLevel: toReasoningEffort(effectiveThinkingLevel),
				disableReasoning: shouldDisableReasoning(effectiveThinkingLevel),
				tools: initialTools,
			},
			cwd,
			// Live cwd: `/move` updates SessionManager (and process cwd) without
			// reconstructing the Agent, so a static cwd would strand GitLab Duo Agent
			// namespace/project discovery on the original repo's git remote. Re-read it
			// per turn from the SessionManager.
			cwdResolver: () => sessionManager.getCwd(),
			convertToLlm: convertToLlmFinal,
			onPayload,
			onResponse,
			sessionId: providerSessionId,
			promptCacheKey: providerPromptCacheKey,
			deadline: options.deadline,
			transformContext,
			transformProviderContext,
			// `/btw` and asides read the main conversation's cached prompt: its reminders, and its images as sent. What
			// they add to the images stays theirs.
			transformSideProviderContext: (context, model, signal) =>
				createTransformProviderContext(mainReminder, sentImages.fork())(context, model, signal),
			steeringMode: cfgSteeringMode.get(settings),
			followUpMode: cfgFollowUpMode.get(settings),
			interruptMode: cfgInterruptMode.get(settings),
			...cfgSampling.get(settings),
			getToolContext: tc => toolContextStore.getContext(tc, true),
			getApiKey: effectiveGetApiKey,
			streamFn: (streamModel, context, streamOptions) => {
				mainRequestProvider = undefined;
				// A collab guest's replica sends nothing: continue, retry and queued input reach the loop without a prompt.
				if (session.isCollabReplica) return Promise.reject(new CollabReplicaTurnError());
				options.assertDispatchModel?.(streamModel);
				// The loop checks the cap before each request, but a side request can finish
				// in between: refuse here, as this run's refusal, before announcing a dispatch.
				const refusal = currentCostGate()?.check();
				if (refusal) {
					session.reportCostCapRefusal(refusal);
					return Promise.reject(new CostCapError(refusal));
				}
				if (notifyFirstChatDispatch) {
					const cb = notifyFirstChatDispatch;
					notifyFirstChatDispatch = undefined;
					try {
						cb();
					} catch (error) {
						logger.warn("onFirstChatDispatch hook threw", {
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
				const fallbackCreditRedemption = session?.consumeActiveFallbackCreditRedemption(streamModel);
				if (streamOptions?.promptCacheKey === undefined) session.promoteTaskSiblingCandidate(streamModel);
				const { context: requestContext, options: merged } = session.prepareConversationRequest(
					streamModel,
					context,
					streamOptions ?? {},
				);
				// The provider calls `onPayload` as it sends, past any wait for an in-flight
				// slot: the prompt cache entry's lifetime starts there, not here.
				const onPayload = merged.onPayload;
				mainRequestProvider = streamModel.provider;
				// The transcript's connection line follows the request from here to its reply's message_end.
				const request = session.requests.begin(streamModel);
				const send = () =>
					conversationStreamFn(streamModel, requestContext, {
						...merged,
						...request.instrument(merged),
						...(fallbackCreditRedemption !== undefined ? { fallbackCreditRedemption } : {}),
						onPayload: (payload, payloadModel, signal) => {
							session.markPromptCacheDispatched(requestContext);
							return onPayload?.(payload, payloadModel, signal);
						},
					});
				const member = promptCacheMember;
				promptCacheMember = undefined;
				const stream = member
					? sendWithPromptCacheHead(
							member,
							{
								model: streamModel,
								context: requestContext,
								options: merged,
								cacheRetention: merged.cacheRetention ?? configuredCacheRetention(settings),
							},
							send,
						)
					: send();
				// A request that waited for a provider slot is checked again when it goes out.
				if (stream instanceof Promise) {
					stream.catch(error => {
						if (error instanceof CostCapError) session.reportCostCapRefusal(error.refusal);
					});
				}
				// Every request through this streamFn is this session's own main
				// loop (side-channel, advisor, and maintenance requests use
				// dedicated wrappers), so it owns the warmer. The replay omits the
				// one-shot fallback-credit redemption.
				session.startCacheWarming(streamModel, requestContext, merged);
				return stream;
			},
			cursorExecHandlers,
			getCursorTools: () => (toolSession.toolCommands ? listToolCommands(toolSession.toolCommands) : []),
			transformToolCallArguments,
			prepareToolExecutionArguments,
			transformToolResult,
			sanitizeToolText,
			// A stray sloppy payload in plain text becomes a real edit tool call so
			// the normal pipeline (validation, approval, rendering) executes it.
			transformAssistantMessage: async (message, signal, request) => {
				const run = textToolCallsAllowed(settings, request.model);
				const calls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
				// While text calls are refused, any other call came through the provider's tool calling.
				if (!run && calls.some(call => !isRefusedTextToolCall(call))) {
					session?.textToolCallConsent.noteNativeCall(request.model);
				}
				// Asked before the failed call reaches the model, so its next attempt already runs once allowed.
				const refused = calls.filter(isRefusedTextToolCall);
				if (refused.length > 0) {
					const written = refused.map(call => ({
						tool: call.name,
						written: typeof call.arguments.__rawJson === "string" ? call.arguments.__rawJson : "",
						lacksIntent: textToolCallRefusal(call) === "no-intent",
					}));
					await session?.textToolCallConsent.ask({ kind: "calls", calls: written }, request.model, signal);
				}
				if (cfgEditRecoverInlineEdits.get(settings)) {
					// The live tool is an ExtensionToolWrapper whose proxy forwards the
					// EditTool `mode` getter; a bridge/custom edit tool without a sloppy
					// mode (e.g. Cursor's replace-pinned pi_edit) never recovers.
					const editTool = agent.state.tools.find(tool => tool.name === "edit") as { mode?: EditMode } | undefined;
					// Only a model that writes its tool calls as text gets an edit
					// recovered from its reply; elsewhere a payload in text is a quote or a slip.
					const payload =
						editTool?.mode === "sloppy" && writesToolCallsAsText(request.model, true)
							? findInlineSloppyEdit(message)
							: undefined;
					// Allowed only just now, this payload is the one in question: it fails, and the next attempt runs.
					// It has no place for an intent, so a missing one says nothing here.
					if (
						payload !== undefined &&
						(run ||
							(await session?.textToolCallConsent.ask(
								{ kind: "edit", written: payload },
								request.model,
								signal,
							)))
					) {
						const recovered = recoverInlineSloppyEdit(message, request, run);
						if (run && recovered > 0) {
							logger.info("recovered inline sloppy edit payload into edit tool call", { regions: recovered });
						}
					}
				}
				const content = await session?.extensionRunner?.emitAssistantMessage(message, signal);
				if (content) {
					// Same-model Responses replay sends the captured payload items
					// verbatim; sync the rewrite into them or it never reaches the wire.
					const texts = content
						.filter((block): block is TextContent => block.type === "text")
						.map(block => block.text);
					const synced = syncOpenAIResponsesHistoryTexts(message.providerPayload, texts);
					message.content = content;
					if (synced) message.providerPayload = synced;
				}
				const obfuscator = secrets.obfuscator;
				if (obfuscator?.obfuscates()) {
					const safe = maskAssistantMessage(obfuscator, message);
					if (safe !== message) Object.assign(message, safe);
				}
			},
			// Recovery only fires on turns without tool calls and appends a new one,
			// so streamed calls (and their speculation sessions) are never rewritten.
			transformAssistantMessagePreservesToolCalls: true,
			resolveFallbackTool: resolveToolCommandTool,
			suggestFallbackToolNames: suggestToolCommandNames,
			intentTracing: intentTracingActive(settings),
			intentDescription: spotlightExperiment ? SPOTLIGHT_INTENT_DESCRIPTION : undefined,
			pruneToolDescriptions,
			// Per request against the model actually requested, so `tools.format`
			// changes and model switches reach the next provider call.
			dialectResolver: dialectModel => resolveDialect(cfgToolsFormat.get(settings), dialectModel),
			textToolCalls: requestModel => textToolCallsAllowed(settings, requestModel),
			abortOnFabricatedToolResult: cfgToolsAbortOnFabricatedResult.get(settings),
			speculativeToolExecution,
			getToolChoice: () => session?.nextToolChoiceDirective(),
			onToolChoiceUnavailable: () => session?.toolChoiceQueue.reject("unavailable"),
			telemetry: options.telemetry,
		});
		agent.setStandbyTools(standbyTools(toolRegistry, initialToolNames));
		// The main Agent's issued provider is available before AgentSession accounts
		// for the finalized message, including errors synthesized after a stream throws.
		agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && mainRequestProvider !== undefined) {
				(event.message as typeof event.message & { [kUsageLimitRequestProvider]?: string })[
					kUsageLimitRequestProvider
				] = mainRequestProvider;
			} else if (event.type === "turn_end" || event.type === "agent_end") {
				mainRequestProvider = undefined;
			}
		});
		// Catalog rows carry the registry settings' extended-window opt-ins; this
		// session adopts every model with the window its own settings select (a
		// subagent with a compaction override must not inherit the parent's).
		agent.setModelResolver(next => modelRegistry.fitContextWindow(next, settings));

		cursorEventEmitter = event => agent.emitExternalEvent(event);

		// The retry role follows the explicit default entry, as the task executor records it,
		// so chain lookup prefers the role's chain while resume still restores this model as the default.
		const retryRole = options.modelRole ?? modelPatternRetryFallbackRole;
		const recordInitialModelChange = (initialModel: string) => {
			sessionManager.appendModelChange(initialModel);
			if (retryRole && retryRole !== "default") sessionManager.appendModelChange(initialModel, retryRole);
		};

		// Restore messages if session has existing data
		if (hasExistingSession) {
			// The restore above built its context before the session model was known: at the default frame
			// payload budget, standing on the newest compaction. Rebuild only when that model sizes the archive
			// differently or cannot replay that compaction.
			const frameBudget = frameDataBytesBudget(model);
			const branch = sessionManager.getBranch();
			const restored =
				frameBudget === DEFAULT_FRAME_DATA_BYTES_BUDGET &&
				getReadableCompactionEntry(branch, model) === getReadableCompactionEntry(branch, undefined)
					? existingSession
					: sessionManager.buildSessionContext({ maxFrameDataBytes: frameBudget, model });
			agent.replaceMessages(restored.messages);
			// Only an explicit role alias re-owns a resumed branch; any other explicit model
			// (subagent revival, SDK callers) keeps the role its history recorded.
			if (model && options.modelRole) recordInitialModelChange(formatModelStringWithRouting(model));
			if (persistInitialServiceTier) {
				sessionManager.appendServiceTierChange(
					Object.keys(initialServiceTierByFamily).length > 0 ? initialServiceTierByFamily : null,
				);
			}
		} else {
			// Save initial model, thinking level, and service tier for new sessions so they can be restored on resume.
			if (model) recordInitialModelChange(formatModelStringWithRouting(model));
			if (!autoThinking) {
				// Do not write the `auto` selector before the first turn resolves; auto
				// classification persists its concrete effort once a real user turn runs.
				sessionManager.appendThinkingLevelChange(effectiveThinkingLevel, undefined, {
					requested: requestedThinkingLevel,
					userLevel: userThinkingLevel ?? null,
				});
			}
			if (persistInitialServiceTier || Object.keys(initialServiceTierByFamily).length > 0) {
				sessionManager.appendServiceTierChange(
					Object.keys(initialServiceTierByFamily).length > 0 ? initialServiceTierByFamily : null,
				);
			}
		}
		if (sessionModelPreset && !sameSessionModelPreset(sessionModelPreset, recordedModelPreset)) {
			sessionManager.appendModelPreset(sessionModelPreset);
		}

		// Advisors share this session's extension runner (for the approval gate
		// below), so their tool calls must name the advisor as `ctx.agent`; the
		// runner's own identity would report them as this session's agent.
		const advisorAgent: ExtensionAgentIdentity = Object.freeze({
			kind: "sub",
			id: "advisor",
			name: "advisor",
			depth: 0,
			parentId: resolvedAgentId,
		});
		// A /btw side turn's reads are its own, not the advisor's or this session's agent's.
		const sideTurnAgent: ExtensionAgentIdentity = Object.freeze({
			kind: "sub",
			id: "btw",
			name: "btw",
			depth: 0,
			parentId: resolvedAgentId,
		});

		// Each advisor is its own conversation and gets its own ToolSession with a
		// fresh `state`: tools keep what a conversation accumulated there
		// (snapshots, conflict history, repeat-read counts), so sharing it across
		// the roster would attribute one advisor's reads to another (#18834). Each
		// is also distinct from the primary (its own `-advisor` session id + agent
		// id), while edit/bash/write stay fully functional: the advisor is a full
		// agent and its config's `tools` selects which of these it actually gets
		// (defaulting to read/grep/glob).
		const createAdvisorToolSession = (): ToolSession => ({
			...toolSession,
			state: new ToolConversationState(),
			// Not the primary's: its callbacks would hold every retired slate's tools until the
			// session ends. A slate registers its own cleanup (see `create`); the roster probe has none.
			registerDisposeCallback: undefined,
			// An advisor is a conversation of its own with no hidden-message channel: its preludes stay read-first.
			noteEvalPreludeCall: undefined,
			get cwd() {
				return sessionManager.getCwd();
			},
			get skillHintVisible() {
				return toolSession.skillHintVisible;
			},
			// The advisor's own roster decides its `find` hints (`isToolActive`), not the primary's prompt.
			findHintVisible: undefined,
			// Live, not the spread's copy: a rediscovery after a plugin upgrade replaces the primary's list.
			get skills() {
				return toolSession.skills;
			},
			get hiddenSkillNames() {
				return toolSession.hiddenSkillNames;
			},
			hasEditTool: true,
			requireYieldTool: false,
			// Subagent-only settings (e.g. `task.peerMessaging`) bind advisors too, though they share the primary's depth.
			advisor: true,
			getSessionId: () => {
				const id = sessionManager.getSessionId?.();
				return id ? `${id}-advisor` : null;
			},
			// Its spawns join the subagent tree of the session it advises, not one named by its own session id.
			getRootSessionId: () => spawnRootSessionId(toolSession),
			queueLaunchCompletion: notification =>
				session?.queueLaunchCompletion(notification) ??
				Promise.reject(new Error("Session unavailable for launch completion delivery")),
			// An advisor's job or service is not the primary's: its matches have no transcript to land in.
			openAsyncNotify: undefined,
			queueServiceNotify: undefined,
			getAgentId: () => advisorAgent.id,
			// The primary's availability signals are wrong for advisors: their tool
			// slate is filtered separately at runtime (default read/grep/glob), so
			// they mount no tool commands. Images are inlined,
			// and the provider boundary handles text-only advisor models.
			toolCommands: undefined,
			// Each slate binds its own predicate in `create`. The primary's active
			// set, and the callback that mutates it, are not advisor state.
			isToolActive: undefined,
			setActiveToolNames: undefined,
		});
		// Advisor rosters build synchronously; `task` is the one built-in that
		// discovers asynchronously, so resolve its agents once up front.
		const advisorTaskAgents = await TaskTool.discoverAgents(createAdvisorToolSession());
		const advisorBuiltinNames = Object.keys(BUILTIN_TOOLS) as Array<keyof typeof BUILTIN_TOOLS>;
		const buildAdvisorTool = (name: keyof typeof BUILTIN_TOOLS, advisorSession: ToolSession): Tool | null => {
			if (name === "task") return TaskTool.withAgents(advisorSession, advisorTaskAgents);
			const tool = BUILTIN_TOOLS[name](advisorSession);
			if (tool instanceof Promise) throw new Error(`Advisor tool "${name}" must build synchronously`);
			return tool;
		};
		let advisorAvailableToolNames: string[] | undefined;
		const advisorTools: AdvisorToolFactory = {
			names: () => {
				if (!advisorAvailableToolNames) {
					const probeSession = createAdvisorToolSession();
					advisorAvailableToolNames = advisorBuiltinNames.filter(name => buildAdvisorTool(name, probeSession));
				}
				return advisorAvailableToolNames;
			},
			create: (granted, agent = advisorAgent) => {
				const {
					createBridgeEditTool,
					createBridgeGrepFactory,
				}: typeof CursorBridgeTools = require("./cursor-bridge-tools");
				const advisorSession = createAdvisorToolSession();
				advisorSession.getAgentId = () => agent.id;
				// Descriptions, schemas, and execute-time gates read this live. A name
				// is active only once its factory returns a tool, so a grant for an
				// unavailable built-in (lsp with language servers off) is not advertised.
				const activeToolNames = new Set<string>();
				advisorSession.isToolActive = name => activeToolNames.has(name);
				// Cleanup the slate's tools register runs when the slate is released, and goes with it.
				const releaseCallbacks = new Set<() => void>();
				advisorSession.registerDisposeCallback = callback => {
					releaseCallbacks.add(callback);
					return () => releaseCallbacks.delete(callback);
				};
				const tools: Tool[] = [];
				for (const name of advisorBuiltinNames) {
					if (!granted.has(name)) continue;
					// Visible to this tool while it builds: bash reads its own launch gate live.
					activeToolNames.add(name);
					const tool = buildAdvisorTool(name, advisorSession);
					if (!tool) {
						activeToolNames.delete(name);
						continue;
					}
					// Wrapped like every registry tool: `ExtensionToolWrapper` is where the
					// approval mode, per-tool `tools.approval.<tool>` policies and
					// `autoApprove` are enforced. The advisor's loop and its Cursor exec
					// bridge both run these instances directly, so a raw one would execute a
					// `bash`/`write` the user configured as `ask` or `deny`. Meta-notice
					// first, matching the registry's wrap order.
					tools.push(new ExtensionToolWrapper(wrapToolWithMetaNotice(tool), extensionRunner, agent));
				}
				return {
					tools,
					// Same per-call `grep` seam the primary bridge gets, built against the
					// advisor's own tool session so a `pi_grep` frame's context width and
					// match cap are honored there too.
					createGrepTool: createBridgeGrepFactory(advisorSession, extensionRunner, agent),
					// Same `replace`-mode requirement as the primary bridge; the advisor
					// path gates it on the advisor's own `edit` grant.
					createEditTool: () => createBridgeEditTool(advisorSession, extensionRunner, agent),
					resetState: () => {
						// Closed first, like the primary's at /new: dropped, the store would keep its
						// native snapshots, and what a call still in flight records into it, until a
						// collection its small JS wrapper never triggers.
						advisorSession.state?.editStore?.close();
						advisorSession.state = new ToolConversationState();
					},
					release: () => {
						// oxlint-disable-next-line unicorn/no-useless-spread -- a callback may unregister another mid-release
						for (const callback of [...releaseCallbacks]) callback();
						releaseCallbacks.clear();
						// Through the getter: a store no call created yet is created closed, so a
						// late call cannot create an open one.
						getEditStore(advisorSession).close();
					},
				};
			},
		};

		const advisorWatchdogPrompts = [...watchdogFiles];
		if (initialActiveRepoContext) {
			advisorWatchdogPrompts.push(formatActiveRepoWatchdogPrompt(initialActiveRepoContext));
		}
		const advisorWatchdogPrompt = advisorWatchdogPrompts.length > 0 ? advisorWatchdogPrompts.join("\n\n") : undefined;
		// Hand the advisor the same project context files (AGENTS.md, etc.) the
		// primary agent gets in its system prompt, so the read-only reviewer judges
		// against the user's standing project rules instead of advising blind.
		const advisorContextPrompt = formatAdvisorContextPrompt(contextFiles);
		// The owning session reloads its manager for the session's current cwd: a
		// `/move` re-points project config and the advertised root, then every server
		// reconnects (roots carry no `listChanged`). Serialized; the first reload also
		// waits out startup-deferred discovery so its stale result cannot land after.
		let ownedMcpReload: Promise<unknown> = Promise.resolve();
		const owningMcpManager = ownedMcpManager;
		const reloadOwnedMcpServers = owningMcpManager
			? (): Promise<MCPLoadResult | undefined> => {
					const takesOverStartup = startDeferredMCPDiscovery && !initialMcpDiscovery && !startupMcpSuperseded;
					startupMcpSuperseded = true;
					const reload = async (): Promise<MCPLoadResult | undefined> => {
						await initialMcpDiscovery;
						// Dispose already ran its one disconnect; never spawn servers after it.
						if (session.isDisposed) return undefined;
						owningMcpManager.setCwd(sessionManager.getCwd());
						const result = await reconnectMCPServers(owningMcpManager, session, {
							...mcpDiscoverOptions,
							enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
							filterBrowser: session.getEvalPreludes().some(definition => definition.name === "browser"),
							builtinTransforms: resolveMCPTransformContext(settings, {
								evalActive: session.getActiveToolNames().includes("eval"),
							}),
							extensionRoots: buildSessionExtensionRoots(),
						});
						if (session.isDisposed) {
							await owningMcpManager.disconnectAll();
							return undefined;
						}
						logMCPLoadErrors(result.errors);
						return result;
					};
					const next = ownedMcpReload.catch(() => {}).then(reload);
					ownedMcpReload = next;
					if (takesOverStartup) session.setPendingMCPDiscovery(next.then(() => {}));
					return next;
				}
			: undefined;
		// Owned only when this session created the manager; subagents receive a
		// parent's manager via `options.mcpManager` and MUST NOT disconnect it.
		// Settings can opt into a synchronous startup reader while other setup yields.
		if (
			!fullStartupModelCaches &&
			(cfgAdvisorEnabled.get(settings) || modelGrantAdvertisementNeedsCatalog(settings))
		) {
			await hydrateFullStartupModelCaches();
		}
		// Advisor spend recorded before this resume is restored off the critical
		// path below (issue #9553): a large advisor transcript would otherwise
		// block createAgentSession for tens of seconds while the whole file is
		// streamed and parsed on the main thread.
		session = new AgentSession({
			cacheWarmer,
			costGate: options.costGate,
			advisorWatchdogPrompt,
			advisorContextPrompt,
			advisorMemoryPrompt,
			advisorSharedInstructions: discoveredAdvisors.sharedInstructions,
			advisorSharedMaxNotesPerUpdate: discoveredAdvisors.sharedMaxNotesPerUpdate,
			advisorConfigs: discoveredAdvisors.advisors,
			advisorConfigWarnings: discoveredAdvisors.warnings,
			advisorConfigDir: agentDir,
			agent,
			thinkingLevel: autoThinking ? AUTO_THINKING : effectiveThinkingLevel,
			// Unclamped, and never the running level by omission: a model switch starts from what was asked for.
			requestedThinkingLevel: requestedThinkingLevel ?? ThinkingLevel.Inherit,
			// A seed from settings is re-derived for each fresh transcript, never pinned as a launch choice;
			// neither is a `--models` scope (a pattern list), whose first entry a fresh transcript takes again.
			launchModel:
				hasExplicitModel && !options.modelFromSettings && !Array.isArray(options.modelPattern) ? model : undefined,
			launchModelPreset: options.modelPreset,
			launchThinkingLevel: options.thinkingLevelFromSettings ? undefined : launchThinkingLevel,
			thinkingLevelChosen: launchLevelChosen && launchNamesLevel && !options.thinkingLevelFromSettings,
			// The CLI seeds `thinkingLevel` without a model only from `--thinking`.
			thinkingLevelForAnyModel: options.thinkingLevel !== undefined,
			thinkingLevelCeiling: options.thinkingLevelCeiling,
			userThinkingLevel,
			assertDispatchModel: options.assertDispatchModel,
			disableModelFallback: options.disableModelFallback,
			// The primary returns at the level asked for, not only at its selector's own suffix.
			initialRetryFallback: initialRetryFallback && {
				...initialRetryFallback,
				originalThinkingLevel: requestedThinkingLevel,
			},
			deferRetryFallbackValidation: options.deferRetryFallbackValidation,
			prewalk,
			suppressAutoPrewalk: options.suppressAutoPrewalk,
			awaitingAssignment: options.awaitingAssignment,
			planYolo: options.planYolo,
			serviceTierByFamily: initialServiceTierByFamily,
			sessionManager,
			settings,
			additionalExtensionPaths: options.additionalExtensionPaths,
			extensionRoots: buildSessionExtensionRoots,
			preparedExtensions: extensionsResult.preparedExtensions,
			extensionPaths,
			disableExtensionDiscovery: options.disableExtensionDiscovery,
			autoApprove: options.autoApprove,
			scoutAllowedBySpawnPolicy: isScoutSpawnable(undefined, options.spawns ?? "*"),
			evalKernelOwnerId,
			// Children borrow their parent's manager but never dispose it.
			ownedAsyncJobManager: asyncJobManager,
			asyncJobManager: scopedAsyncJobManager,
			scopedModels: options.scopedModels,
			scopedModelsFromSettings: options.scopedModelsFromSettings,
			inheritedSessionAgents: options.inheritedSessionAgents,
			promptTemplates,
			slashCommands,
			extensionRunner,
			getEvalPreludes,
			evalToolSession: toolSession,
			customCommands: customCommandsResult.commands,
			skills,
			publishesSkills: bindsProcessState,
			inheritance: {
				current: () => ({ rules: toolSession.rules, contextFiles: toolSession.contextFiles }),
				adopt: parent => {
					const taken = options.inheritContext?.(parent);
					// The prompt rebuild that follows buckets the rules and renders both.
					if (taken?.rules) pinnedRules = taken.rules;
					if (taken?.contextFiles) {
						pinnedContextFiles = contextFileFilter(taken.contextFiles);
						contextFiles = pinnedContextFiles;
						toolSession.contextFiles = contextFiles;
						session.setAdvisorContextPrompt(formatAdvisorContextPrompt(contextFiles));
					}
					return taken?.skills;
				},
			},
			initialSkillVisibility: options.initialSkillVisibility,
			explicitSkills,
			mcpNamespaces,
			skillWarnings,
			skillsReloadable: options.skills === undefined,
			skillsSettings: cfgSkills.get(settings),
			modelRegistry,
			allowSessionModelFallback: options.hasUI === true && options.allowSessionModelFallback !== false,
			interactivePrompts: options.interactivePrompts,
			rebindModelAfterDiscovery: options.model === undefined || options.rebindModelAfterDiscovery === true,
			toolRegistry,
			reconcileBrowserMcpFilter: mcpManager
				? async enabled => {
						await mcpManager.reconcileBrowserFilter(enabled);
						return mcpManager.getTools();
					}
				: undefined,
			restrictToolNames,
			allowRestrictedExtensionTools,
			memoryEnabled: !restrictToolNames,
			memoryAgentDir: agentDir,
			memoryTaskDepth: taskDepth,
			createMemoryTools: restrictToolNames
				? undefined
				: async () => {
						const tools = await Promise.all(
							MEMORY_BACKEND_TOOL_NAMES.map(name => BUILTIN_TOOLS[name](toolSession)),
						);
						return tools.filter((tool): tool is AgentTool => tool !== null);
					},
			createThinkTool: async () => (await HIDDEN_TOOLS.think(toolSession)) ?? null,
			createVideoReadTool: restrictToolNames
				? undefined
				: async () => (await HIDDEN_TOOLS.video_read(toolSession)) ?? null,
			createVibeTools:
				(options.taskDepth ?? 0) === 0 && !options.parentTaskPrefix
					? () => {
							const { createVibeTools } = require("./tools/vibe") as typeof import("./tools/vibe");
							return createVibeTools(toolSession);
						}
					: undefined,
			builtInToolNames: builtInRegistryToolNames,
			hasNativeTool: name => extensionRunner.hasNativeTool(name),
			mcpManagerToolNames: initialMcpManagerToolNames,
			transformContext,
			transformProviderContext,
			sentImages,
			persistentThinking,
			createAdvisorTransformProviderContext: () => createTransformProviderContext(),
			imageDescriptions,
			onPayload,
			onResponse,
			// Side requests keep the full budget table the main turn sends, so they still
			// share its prompt cache. Advisors only receive budgets the user has set;
			// an unset level keeps the model's own budget. Both get Kimi format from
			// the shared wrapper.
			sideStreamFn: conversationStreamFn,
			advisorStreamFn: settingsAwareStreamFn,
			convertToLlm: convertToLlmFinal,
			rebuildSystemPrompt,
			modelInstructions: selectModelInstructions,
			systemPromptSources,
			getToolCommandEntries: () => (toolSession.toolCommands ? toolCommandEntries(toolSession.toolCommands) : []),
			toolCommands: toolSession.toolCommands,
			presentationPinnedToolNames,
			bindsMcpToEval,
			mcpNamespaceThreshold,
			evalBoundToolNames: initialEvalBoundToolNames,
			setActiveToolNames: setSessionActiveToolNames,
			ensureGoalRegistered,
			reconcileSettingsGatedTools,
			getMcpServerInstructions: () => {
				const raw = readMcpServerInstructions();
				if (!raw || raw.size === 0) return raw;
				const out = new Map<string, string>();
				for (const [name, text] of raw) {
					out.set(
						name,
						text.length > MAX_MCP_INSTRUCTIONS_LENGTH ? text.slice(0, MAX_MCP_INSTRUCTIONS_LENGTH) : text,
					);
				}
				return out;
			},
			setMcpServerInstructionsSource: source => {
				hostMcpServerInstructions = source;
			},
			setHostMcpManager: manager => {
				if (restrictToolNames || mcpServers?.length === 0) return;
				if (manager) {
					toolSession.mcpManager = scopeMCPManager(manager, mcpServers);
					toolSession.enableMCP = true;
				} else {
					toolSession.mcpManager = mcpManager;
					toolSession.enableMCP = enableMCP;
				}
			},
			disconnectOwnedMcpManager: ownedMcpManager ? () => ownedMcpManager.disconnectAll() : undefined,
			reloadOwnedMcpServers,
			ttsrManager,
			secrets,
			agentId: resolvedAgentId,
			agentKind,
			agentRegistry,
			providerSessionId: options.providerSessionId,
			accountPoolScope,
			providerPromptCacheKeySource,
			advisorTools,
			// /btw side turns read through their own slate, named as their own agent to extensions and approvals.
			sideTools: {
				names: advisorTools.names,
				create: granted => advisorTools.create(granted, sideTurnAgent),
			},
			// Wrapped like the slate's tools, so a user's `bash` policy and extension hooks cover it.
			sideTernTool: actions => {
				const tool: AgentTool | undefined = createSideTernTool(() => sessionManager.getCwd(), actions);
				return tool && new ExtensionToolWrapper(tool, extensionRunner, sideTurnAgent);
			},
			sideGetToolContext: toolCall => toolContextStore.getContext(toolCall),
			// The advisor's bridge tools are wrapped for approval, but the wrapper
			// reads the mode and per-tool policies only from the execute-time
			// context — the primary bridge passes the same store.
			advisorGetToolContext: toolCall => toolContextStore.getContext(toolCall),
			// Same live connections the primary bridge reads; an advisor's
			// resource frame would otherwise report every server as empty.
			advisorMcpResources: cursorMcpResources,
			titleSystemPrompt: options.titleSystemPrompt,
			autoTitle: options.autoTitle === true && !isSubagentSession,
			showsTitle: options.showsTitle === true && !isSubagentSession,
		});
		hasSession = true;
		session.seedHeadSignature();
		// The session now owns its cost gate; the interactive TUI starts compression after its first frame.
		if (options.deferHintCompression !== true) session.startHintCompression();
		credentialNoticeSession = session;
		// Tool state belongs to one conversation: /new and switchSession fire the
		// change callbacks, so start a fresh one there. Stale hashline tags would
		// otherwise surface as "issued in this session" in mismatch diagnostics
		// (#13370), and conflict ids, already-shown diagnostics and repeat-read
		// counts would leak into the new conversation. The tools and @file
		// mentions keep their state on THIS session. The replaced state's edit
		// store is closed first: dropped, it would keep its native snapshots, and
		// what a call still in flight records into it, until a collection its
		// small JS wrapper never triggers.
		session.registerSessionChangeCallback(() => {
			toolSession.state?.editStore?.close();
			toolSession.state = new ToolConversationState();
		});
		// Dispose closes the tool session's edit store, or a parked subagent's
		// keeps its native snapshots until a collection its small JS wrapper never
		// triggers. Through the getter, so a store no call created yet is created
		// closed and a late call records nothing. Each advisor's store closes when
		// dispose tears the advisor down.
		session.addRetainedMemoryRelease(() => getEditStore(toolSession).close());
		if (hintStore) {
			// Let in-flight compressions land before releasing the file, if a hint opened it.
			session.addDisposer(() => {
				skillDescriptionStoreReleased = true;
				const owned = ownedSkillDescriptionStore;
				if (!owned) return;
				void (mcpNamespaces?.waitForPending() ?? Promise.resolve()).finally(() => owned.close());
			});
		}
		// A caller-supplied store belongs to the caller (the CLI keeps it in sync itself).
		if (ownsAuthStorage) createAuthStorageSettingsSync(session, authStorage, modelRegistry);
		// Prompt inputs (rule bucketing, the `tools.format` dialect, personality, …) reach the
		// head through the settings-wide head refresh below; security settings fold at once (further down).
		// Privacy applies at once: sent messages re-render without images from the next request.
		cfgImagesBlockImages.listen(session, () => session.notePrefixRewrite());
		cfgImagesNoAutoResize.listen(session, () => session.notePrefixRewrite());
		// Agent-level tool-call switches: the loop snapshots them per prompt run, so a
		// change applies from the next run without splitting one response's schema/strip.
		// The prompt listener above republishes the intent-field guidance.
		cfgToolCallSwitches.listen(session, ({ abortOnFabricatedResult }) => {
			agent.intentTracing = intentTracingActive(settings);
			agent.abortOnFabricatedToolResult = abortOnFabricatedResult;
		});
		// Tool-gating settings add or remove the tools they gate and refresh the
		// prompt once per coalesced change. Restricted (structured) sessions keep the
		// exact host-provided tool list they were built with.
		const reconcileGatedTools = async (options?: { refreshPrompt?: boolean }): Promise<void> => {
			try {
				await session.reconcileBuiltinTools(options);
			} catch (error) {
				session.emitNotice("error", `Failed to apply tool settings: ${error}`);
			}
		};
		// Security settings apply at once, warm cache or not: Hide Secrets re-keys the obfuscator,
		// `security.enabled` gates its tools, and either change is a forced head fold, so the guidance
		// the prompt renders for them reaches the model with the first request they shape.
		cfgSecuritySettings.listen(session, async (current, previous) => {
			if (current.secrets !== previous.secrets) {
				try {
					await secrets.reconfigure();
				} catch (error) {
					logger.warn("Hide Secrets change not applied", { error: String(error) });
				}
			}
			if (current.security !== previous.security && !restrictToolNames) await reconcileGatedTools();
			try {
				await session.forceHeadFold();
			} catch (error) {
				session.emitNotice("error", `Failed to apply security settings: ${error}`);
			}
		});
		if (!restrictToolNames) {
			cfgSessionToolGates.listen(session, () => reconcileGatedTools());
			// `find.enabled: auto` follows the judge role; a role change only touches
			// the prompt when it actually adds or removes `find`.
			cfgModelRoles.listen(session, () => reconcileGatedTools({ refreshPrompt: false }));
			// A judge rejecting the account withdraws `find` (and its hints) once no native judge is left.
			session.addDisposer(onJudgeRejection(modelRegistry, () => void reconcileGatedTools({ refreshPrompt: false })));
		}
		// Any setting can reshape what the head renders (`task.steps` swaps the task parameter,
		// `tools.maxTimeout` rewrites bash's `timeout`, a prompt input changes the system prompt):
		// every effective change proposes a head refresh, which folds when free and is held
		// otherwise. Registered last, so the tool-gate reconcile above settles the same change
		// first. Coalesced per microtask, so a bulk reload touching many settings proposes once.
		let headRefreshQueued = false;
		session.addDisposer(
			settings.onAnyEffectiveChange(() => {
				if (headRefreshQueued) return;
				headRefreshQueued = true;
				queueMicrotask(async () => {
					headRefreshQueued = false;
					try {
						const alreadyHeld = session.headChangeHeld;
						await session.proposeHeadRefresh();
						if (!alreadyHeld && session.headChangeHeld) {
							session.emitNotice(
								"info",
								"Settings change applies to the model's context at the next refresh (cold cache or compaction); /reload applies it now (one prompt-cache break).",
							);
						}
					} catch (error) {
						session.emitNotice("error", `Failed to rebuild the system prompt after a settings change: ${error}`);
					}
				});
			}),
		);
		// Backfill the resumed advisor spend without blocking startup: the scan
		// runs after the session is live, so `--resume` no longer scales with the
		// advisor transcript size (issue #9553).
		session.beginInitialAdvisorCostRestore();
		// Lines already seen follow the live context on their own (`getContextMessages`); a new session file starts over.
		if (spotlightExperiment) {
			session.registerSessionChangeCallback(() => spotlightExperiment.onSessionChange());
			spotlightExperiment.client.onCredentialMissing = () =>
				session.emitNotice("warning", NO_CREDENTIAL_NOTICE, SPOTLIGHT_NOTICE_SOURCE);
			spotlightExperiment.client.onAccessDenied = reason =>
				session.emitNotice("warning", accessDeniedNotice(reason), SPOTLIGHT_NOTICE_SOURCE);
		}
		// Extension factories normally register tools before session construction,
		// but Pi-compatible extensions may discover them asynchronously from a
		// session_start handler. Install those late registrations into the live
		// registry and serialize activation so no update can overwrite a sibling.
		const scheduledToolRegistrations = new WeakMap<RegisteredTool, Promise<void>>();
		const scheduleToolRegistration = (registered: RegisteredTool, signal?: AbortSignal): Promise<void> => {
			const scheduled = scheduledToolRegistrations.get(registered);
			if (scheduled) return scheduled;
			const activationSignal = signal ?? AbortSignal.timeout(EXTENSION_HANDLER_TIMEOUT_MS);

			const [wrapped] = wrapRegisteredTools([registered], extensionRunner);
			if (!wrapped) return Promise.resolve();
			const name = registered.definition.name;
			const liveTool = new ExtensionToolWrapper(wrapToolWithMetaNotice(wrapped), extensionRunner);
			// Capture ordinary extension precedence while the listener observes this exact registration.
			// A later same-name registration may replace the extension map before serialized activation runs.
			const isEffectiveRegistrant = extensionRunner.getRegisteredTool(name) === registered;
			const activation = session.runToolRegistryMutation(async () => {
				activationSignal.throwIfAborted();
				const existingTool = toolRegistry.get(name);
				const previousExtensionMcpTool = session.getExtensionMCPTool(name);
				const wasMcpManagerTool = session.hasMCPManagerTool(name);
				if (existingTool) {
					// RPC host tools and SDK custom tools retain their startup precedence when an
					// extension registers the same name later.
					if (session.hasRpcHostTool(name) || sdkCustomToolNames.has(name)) return;
					// Put the replacement first so same-origin MCP re-registration keeps it. Distinct MCP origins still
					// use the stable winner; ordinary tool collisions retain the extension runner's last-wins precedence.
					const competingTools = deduplicateMCPToolsByName([liveTool, existingTool]);
					if (competingTools.length === 1) {
						if (competingTools[0] !== liveTool) return;
					} else if (!isEffectiveRegistrant) {
						return;
					}
				} else if (!isEffectiveRegistrant) {
					return;
				}

				const enabled = session.getEnabledToolNames();
				const alreadyEnabled = enabled.includes(name);
				const explicitlyRequested = explicitlyRequestedToolNameSet?.has(name) === true;
				const mounted = session.getMountedToolCommandNames();
				const wasBuiltIn = builtInRegistryToolNames.has(name);
				// Restricted callers own the active list: an admitted late tool joins the
				// registry but activates only when named or already enabled.
				const activates = !restrictToolNames || explicitlyRequested || alreadyEnabled;
				toolRegistry.set(name, liveTool);
				builtInRegistryToolNames.delete(name);
				session.setToolBuiltIn(name, false);
				session.setExtensionMCPTool(name, liveTool);
				try {
					if ((registered.definition.defaultInactive || registered.definition.hidden) && !explicitlyRequested) {
						if (!alreadyEnabled) return;
						await session.setActiveToolPresentation(
							enabled.filter(enabledName => enabledName !== name),
							mounted.filter(mountedName => mountedName !== name),
							activationSignal,
						);
						return;
					}
					// Re-registration refreshes the implementation, but it must not reverse an
					// explicit setActiveTools() decision that disabled the previous definition.
					if ((existingTool && !alreadyEnabled) || !activates) return;
					const shouldMount =
						!explicitlyRequested &&
						toolSession.toolCommands !== undefined &&
						commandHostAvailable() &&
						enabled.includes("bash") &&
						isMountableAsToolCommand(liveTool);
					const nextMounted = shouldMount
						? mounted.includes(name)
							? mounted
							: [...mounted, name]
						: mounted.filter(mountedName => mountedName !== name);
					await session.setActiveToolPresentation(
						alreadyEnabled ? enabled : [...enabled, name],
						nextMounted,
						activationSignal,
					);
					// A replacement may reword what the head renders (a mounted command's docs) without
					// changing the applied signature: propose a re-render.
					if (existingTool) await session.proposeHeadRefresh();
				} catch (error) {
					if (existingTool) {
						toolRegistry.set(name, existingTool);
					} else {
						toolRegistry.delete(name);
					}
					if (wasBuiltIn) builtInRegistryToolNames.add(name);
					session.setToolBuiltIn(name, wasBuiltIn);
					session.setExtensionMCPTool(name, previousExtensionMcpTool);
					session.setMCPManagerTool(name, wasMcpManagerTool);
					throw error;
				}
			}, activationSignal);
			scheduledToolRegistrations.set(registered, activation);
			return activation;
		};
		if (admitsExtensionTools) {
			const unsubscribeToolRegistrations = extensionRunner.onToolRegistered(scheduleToolRegistration);
			disposeCallbacks.add(unsubscribeToolRegistrations);

			// Close the construction race: a background registration can land after
			// the initial snapshot but before the live listener above is attached.
			for (const registered of extensionRunner.getAllRegisteredTools()) {
				if (!initialRegisteredTools.has(registered)) {
					await scheduleToolRegistration(registered);
				}
			}
		}
		const removeExtensionTool = async (name: string): Promise<void> => {
			await session.runToolRegistryMutation(async () => {
				session.setExtensionMCPTool(name, undefined);
				if (session.hasRpcHostTool(name) || sdkCustomToolNames.has(name) || session.hasMCPManagerTool(name)) return;
				const enabledTools = session.getEnabledToolNames();
				const mounted = session.getMountedToolCommandNames();
				const native = nativeToolsByName.get(name);
				if (native) {
					toolRegistry.set(name, new ExtensionToolWrapper(native, extensionRunner));
					builtInRegistryToolNames.add(name);
					session.setToolBuiltIn(name, true);
					await session.setActiveToolPresentation(enabledTools, mounted);
					return;
				}
				toolRegistry.delete(name);
				await session.setActiveToolPresentation(
					enabledTools.filter(enabledName => enabledName !== name),
					mounted.filter(mountedName => mountedName !== name),
				);
			});
		};
		if (agentKind === "main") {
			// Live skills/commands discovery settings: rediscover skills and file slash
			// commands, rebuild the prompt, and notify command pickers (TUI/RPC/ACP).
			// `disabledProviders` gates provider sources.
			cfgSkillsAndCommandsDiscovery.listen(session, () => session.refreshSkillsAndCommands());
			// Project scope: extensions and file custom tools follow the session cwd (`/move`,
			// cross-project resume) and the live `extensions` / `disabledExtensions` / `enabledExtensions` settings.
			// A governed extension whose source leaves the rediscovered set is suspended
			// (handlers, commands, tools, renderers, shortcuts, file fallbacks), a returning
			// source resumes, and a newly enabled source is imported and joins the live runner.
			// Modules are never unloaded. Governed = discoverable, from any cwd this session
			// was scoped to, with every `extensions` entry seen this session and nothing
			// disabled; caller-preloaded and inline extensions are never touched. Custom tools
			// load as one generation per cwd and only the session cwd's generation is active.
			let extensionReconcile: Promise<void> = Promise.resolve();
			const seenConfiguredExtensions = new Set(buildSessionExtensionRoots().configured);
			const governedExtensionsByScope = new Map<string, Set<string>>();
			// Sources already imported or attempted (startup failures were reported then);
			// deferred sources load through the session's deferred loader instead.
			const attemptedExtensionPaths = new Set(
				[
					...forwardableExtensionPaths,
					...deferredExtensionPaths,
					...extensionsResult.errors.map(failure => failure.path),
				].map(extensionPath => resolvePath(extensionPath, cwd)),
			);
			const discoverGovernedExtensions = async (
				roots: EffectiveExtensionRoots,
				scopeCwd: string,
			): Promise<Set<string>> => {
				const governedPaths = await discoverExtensionPaths(
					[...roots.explicit, ...seenConfiguredExtensions],
					scopeCwd,
					[],
				);
				return new Set(governedPaths.map(extensionPath => resolvePath(extensionPath, scopeCwd)));
			};
			const importCustomTools = async (scopeCwd: string, roots: EffectiveExtensionRoots, reload: boolean) => {
				const paths =
					options.preloadedCustomToolPaths && path.resolve(scopeCwd) === path.resolve(cwd)
						? options.preloadedCustomToolPaths
						: await discoverCustomToolPaths([], scopeCwd, agentDir, {
								ambient: roots.mode !== "explicit-only",
								extensionRoots: roots,
							});
				const loaded = await loadCustomTools(
					paths,
					scopeCwd,
					builtInToolNames,
					action => queueResolveHandler(toolSession, action),
					reload,
				);
				for (const { path: toolPath, error } of loaded.errors) {
					logger.error("Custom tool load failed", { path: toolPath, error });
				}
				return { paths, factory: createFileCustomToolsExtension(loaded.tools), errors: loaded.errors };
			};
			const loadCustomToolGeneration = async (
				scopeCwd: string,
				scopeKey: string,
				roots: EffectiveExtensionRoots,
			): Promise<Extension | undefined> => {
				const { paths, factory } = await importCustomTools(scopeCwd, roots, false);
				const extension = factory
					? await loadExtensionFromFactory(
							factory,
							scopeCwd,
							eventBus,
							extensionsResult.runtime,
							customToolsSourceId(scopeKey),
						)
					: undefined;
				customToolGenerations.set(scopeKey, { extension, paths });
				return extension;
			};
			/** Republish the active extension and custom-tool sources children inherit. */
			const syncForwardedSources = (scopeKey: string): void => {
				const suspendedSources = new Set<string>();
				for (const extension of extensionRunner.getLoadedExtensions()) {
					if (!extensionRunner.isExtensionSuspended(extension.resolvedPath)) continue;
					suspendedSources.add(extension.path);
					suspendedSources.add(extension.resolvedPath);
				}
				extensionPaths.splice(
					0,
					extensionPaths.length,
					...forwardableExtensionPaths.filter(
						extensionPath =>
							!suspendedSources.has(extensionPath) && !suspendedSources.has(resolvePath(extensionPath, cwd)),
					),
				);
				extensionsResult.preparedExtensions?.splice(
					0,
					extensionsResult.preparedExtensions.length,
					...[...forwardablePreparedExtensions.values()].filter(
						prepared => !suspendedSources.has(prepared.resolvedPath),
					),
				);
				const generation = customToolGenerations.get(scopeKey);
				if (generation) toolSession.customToolPaths = generation.paths;
			};
			extensionRunner.setExtensionReloader(
				async () => {
					const cwdNow = sessionManager.getCwd();
					const scopeKey = path.resolve(cwdNow);
					const roots = buildSessionExtensionRoots();
					// Drops cached real paths too: a symlinked extension may point somewhere new.
					clearPluginRootsAndCaches();
					resetCapabilities();
					const reloadPaths =
						pinnedReloadPaths ??
						(await discoverSessionExtensionPaths({ ...options, extensionRoots: () => roots }, cwdNow, settings));
					const prepared = await Promise.all(reloadPaths.map(file => importExtensionModule(file, cwdNow)));
					for (const inline of reloadInlineExtensions) {
						// Startup MCP proxies belong to the live manager and must not replace its refreshed proxies.
						if (inline.factory !== startupMcpToolsFactory) prepared.push(inline);
					}
					const customTools = restrictToolNames ? undefined : await importCustomTools(cwdNow, roots, true);
					const customToolsSource = customToolsSourceId(scopeKey);
					if (customTools?.factory) {
						prepared.push({
							path: customToolsSource,
							resolvedPath: customToolsSource,
							factory: customTools.factory,
							error: null,
						});
					}

					return async () => {
						const runtime = extensionsResult.runtime;
						const loaded = await bindPreparedExtensions(
							prepared,
							cwdNow,
							eventBus,
							undefined,
							runtime,
							forwardablePreparedExtensions,
						);
						const previousSources = extensionRunner.getLoadedExtensions().map(extension => extension.path);
						modelRegistry.clearSourceRegistrations(previousSources);
						for (const { name, config, sourceId } of loaded.runtime.pendingProviderRegistrations) {
							modelRegistry.registerProvider(name, config, sourceId);
						}
						for (const [name, value] of loaded.runtime.flagValues) {
							if (!runtime.flagValues.has(name)) runtime.flagValues.set(name, value);
						}

						// Downstream sessions inherit fresh factories, except the inline factories
						// that were local at startup. Drop cached generations from other cwd scopes.
						const localSources = new Set(reloadInlineExtensions.map(extension => extension.resolvedPath));
						for (const source of forwardablePreparedExtensions.keys()) localSources.delete(source);
						localSources.add(customToolsSource);
						const pathSources = loaded.extensions
							.map(extension => extension.resolvedPath)
							.filter(isFilesystemSourcePath);
						forwardableExtensionPaths.splice(0, forwardableExtensionPaths.length, ...pathSources);
						forwardablePreparedExtensions.clear();
						attemptedExtensionPaths.clear();
						for (const source of loaded.preparedExtensions ?? []) {
							attemptedExtensionPaths.add(source.resolvedPath);
							if (!localSources.has(source.resolvedPath)) {
								forwardablePreparedExtensions.set(source.resolvedPath, source);
							}
						}
						customToolGenerations.clear();
						if (customTools) {
							const extension = loaded.extensions.find(({ path }) => path === customToolsSource);
							customToolGenerations.set(scopeKey, { extension, paths: customTools.paths });
							toolSession.customToolPaths = customTools.paths;
							for (const { path, error } of customTools.errors) loaded.errors.push({ path, error });
						}
						extensionPaths.splice(0, extensionPaths.length, ...forwardableExtensionPaths);
						extensionsResult.preparedExtensions?.splice(
							0,
							extensionsResult.preparedExtensions.length,
							...forwardablePreparedExtensions.values(),
						);
						return loaded;
					};
				},
				async names => {
					for (const name of names) await removeExtensionTool(name);
				},
			);
			const reconcileProjectScope = async (): Promise<void> => {
				// Startup-deferred sources join first so a cwd change suspends them like the rest.
				await session.loadDeferredExtensions();
				const cwdNow = sessionManager.getCwd();
				const scopeKey = path.resolve(cwdNow);
				const roots = buildSessionExtensionRoots();
				const added: Extension[] = [];
				let governed: Set<string> | undefined;
				let enabled: Set<string> | undefined;
				// Explicit-only sessions (`--no-extensions`, trusted allowlists) ignore discovery and both settings.
				if (roots.mode !== "explicit-only") {
					for (const configured of roots.configured) seenConfiguredExtensions.add(configured);
					resetCapabilities();
					const startupScopeKey = path.resolve(cwd);
					const [scopeGoverned, startupGoverned, enabledPaths] = await Promise.all([
						discoverGovernedExtensions(roots, cwdNow),
						governedExtensionsByScope.has(startupScopeKey) || startupScopeKey === scopeKey
							? undefined
							: discoverGovernedExtensions(roots, cwd),
						discoverSessionExtensionPaths({ extensionRoots: () => roots }, cwdNow, settings),
					]);
					governedExtensionsByScope.set(scopeKey, scopeGoverned);
					if (startupGoverned) governedExtensionsByScope.set(startupScopeKey, startupGoverned);
					governed = new Set([...governedExtensionsByScope.values()].flatMap(scope => [...scope]));
					enabled = new Set(enabledPaths.map(extensionPath => resolvePath(extensionPath, cwdNow)));
					const loadedPaths = new Set(
						extensionRunner.getLoadedExtensions().map(extension => extension.resolvedPath),
					);
					const unloaded = [...enabled].filter(
						extensionPath => !loadedPaths.has(extensionPath) && !attemptedExtensionPaths.has(extensionPath),
					);
					if (unloaded.length > 0) {
						for (const extensionPath of unloaded) attemptedExtensionPaths.add(extensionPath);
						const runtime = extensionsResult.runtime;
						const loaded = await loadExtensions(unloaded, cwdNow, eventBus, runtime);
						for (const { path: extensionPath, error } of loaded.errors) {
							logger.error("Failed to load extension", { path: extensionPath, error });
						}
						for (const message of formatExtensionLoadNotifications(loaded.errors)) {
							session.emitNotice("warning", message, "extensions");
						}
						for (const { name, config, sourceId } of runtime.pendingProviderRegistrations.splice(0)) {
							modelRegistry.registerProvider(name, config, sourceId);
						}
						for (const prepared of loaded.preparedExtensions ?? []) {
							forwardablePreparedExtensions.set(prepared.resolvedPath, prepared);
						}
						forwardableExtensionPaths.push(...loaded.extensions.map(extension => extension.resolvedPath));
						added.push(...loaded.extensions);
						// Tools, commands and handlers join the live session; shortcuts, renderers,
						// link schemes and composer shapes are wired into the UI only at startup.
						const needsRestart = loaded.extensions
							.filter(
								extension =>
									extension.shortcuts.size > 0 ||
									extension.composerShapes.size > 0 ||
									extension.assistantTextRenderers.length > 0 ||
									extension.assistantThinkingRenderers.length > 0 ||
									extension.linkSchemes.length > 0 ||
									extension.messageRenderers.size > 0,
							)
							.map(extension => extension.path);
						if (needsRestart.length > 0) {
							session.emitNotice(
								"warning",
								`Loaded extensions that register shortcuts or renderers; restart omp to enable those parts: ${needsRestart.join(", ")}`,
								"extensions",
							);
						}
					}
				}
				if (!restrictToolNames && !customToolGenerations.has(scopeKey)) {
					const generation = await loadCustomToolGeneration(cwdNow, scopeKey, roots);
					if (generation) added.push(generation);
				}
				if (session.isDisposed) return;
				// Join before suspending so a tool both scopes define swaps implementations in
				// place and keeps its selection instead of being dropped and re-added.
				await extensionRunner.addExtensions(added);
				const activeGeneration = customToolGenerations.get(scopeKey)?.extension;
				const generations = new Set<Extension>();
				for (const { extension } of customToolGenerations.values()) if (extension) generations.add(extension);
				const { suspended, resumed } = extensionRunner.setSuspendedExtensions(extension =>
					generations.has(extension)
						? extension !== activeGeneration
						: governed !== undefined &&
							enabled !== undefined &&
							governed.has(extension.resolvedPath) &&
							!enabled.has(extension.resolvedPath),
				);
				syncForwardedSources(scopeKey);
				if (restrictToolNames) return;
				const suspendedToolNames = new Set(suspended.flatMap(extension => [...extension.tools.keys()]));
				const resumedToolNames = new Set(resumed.flatMap(extension => [...extension.tools.keys()]));
				for (const name of new Set([...suspendedToolNames, ...resumedToolNames])) {
					// RPC host, SDK custom, and MCP manager tools keep precedence over extension tools.
					if (session.hasRpcHostTool(name) || sdkCustomToolNames.has(name) || session.hasMCPManagerTool(name)) {
						continue;
					}
					const effective = extensionRunner.getRegisteredTool(name);
					if (effective) {
						// Re-run activation for the surviving registrant, bypassing the once-per-tool cache.
						scheduledToolRegistrations.delete(effective);
						await scheduleToolRegistration(effective);
						continue;
					}
					if (suspendedToolNames.has(name)) await removeExtensionTool(name);
				}
			};
			const queueProjectScopeReconcile = (): Promise<void> => {
				const next = extensionReconcile.catch(() => {}).then(reconcileProjectScope);
				extensionReconcile = next;
				return next;
			};
			cfgExtensionSources.listen(session, () =>
				queueProjectScopeReconcile().then(() => session.refreshSkillsAndCommands()),
			);
			session.setProjectScopeRefresher(async () => {
				await refreshAgentDiscovery(sessionManager.getCwd(), buildSessionExtensionRoots());
				await queueProjectScopeReconcile();
				if (!reloadOwnedMcpServers || session.isDisposed) return;
				// Servers reconnect in the background; turns wait for them, bounded, like startup.
				session.setPendingMCPDiscovery(
					session.reloadMCPServers().then(
						() => {},
						error => {
							logger.error("MCP reload after cwd change failed", {
								error: error instanceof Error ? error.message : String(error),
							});
						},
					),
				);
			});
		}
		session.yieldQueue.register<McpNotificationEntry>("mcp-notification", {
			build: buildMcpNotificationBatchMessage,
		});
		session.yieldQueue.register<DeferredDiagnosticsEntry>(LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE, {
			build: buildLateDiagnosticsBatchMessage,
			isStale: entry => entry.isStale(),
		});

		// Attach the live session to the pre-registered ref so peers can route IRC
		// messages here. Refresh sessionFile in case it was unavailable at pre-register
		// time. The dispose wrapper below unregisters on teardown (unless parked).
		if (
			!registeredAgentRef ||
			!agentRegistry.attachSession(
				resolvedAgentId,
				session,
				sessionManager.getSessionFile() ?? null,
				registeredAgentRef,
			) ||
			!agentRegistry.setStatus(resolvedAgentId, "running", registeredAgentRef)
		) {
			throw new Error(`Agent "${resolvedAgentId}" was replaced during session initialization.`);
		}
		hasRegistered = true;
		// MCP notification bridge cleanup — assigned when the bridge is wired below,
		// invoked from the dispose wrapper AND registered as a postmortem so both
		// explicit-dispose (SDK embedders that reuse the process across sessions) and
		// process-exit paths tear the listener down. Nulled after use so the closure
		// graph (`extensionRunner`, `session`) can be GC'd instead of retained by the
		// process-global postmortem list.
		let unsubscribeMcpNotifications: (() => void) | undefined;
		let unregisterMcpPostmortem: (() => void) | undefined;

		{
			const originalDispose = session.dispose.bind(session);
			let tinyClientReleased = false;
			session.dispose = async (disposeOptions?: AgentSessionDisposeOptions) => {
				try {
					// Reject new session work (eval starts) the moment disposal
					// begins — the lifecycle await below opens an async gap before
					// AgentSession.dispose() would otherwise set its guards.
					session.beginDispose();
					if (agentKind === "main") {
						// Top-level teardown owns the global agent lifecycle: park timers,
						// adopted subagent sessions, revivers. Tear it down while shared
						// resources (kernels, MCP, LSP) are still live. Subagent disposal
						// must NOT touch the global lifecycle.
						const vibeRegistry = VibeSessionRegistry.global();
						const vibeParentSession = {
							getAgentId: () => resolvedAgentId,
							getSessionId: () => sessionManager.getSessionId(),
							getSessionFile: () => sessionManager.getSessionFile() ?? null,
							sessionManager,
							asyncJobManager: scopedAsyncJobManager,
							settings,
							getActiveModelString,
						};
						await vibeRegistry.suspendScope(vibeRegistry.ownerScope(vibeParentSession), scopedAsyncJobManager);
						await AgentLifecycleManager.global().dispose();
					}
					await originalDispose(disposeOptions);
				} finally {
					// The tiny-model client is a process singleton shared by every session.
					// Only the session that owns process state drops its connections, once:
					// that fails every request still in flight, and a repeat dispose must not
					// cancel requests other sessions made since.
					if (bindsProcessState && !tinyClientReleased) {
						tinyClientReleased = true;
						try {
							await shutdownTinyTitleClient();
						} catch (error) {
							logger.warn("Session dispose: tiny-model client shutdown failed", { error: String(error) });
						}
					}
					unregisterUnlessParked();
					unsubscribeCredentialDisabled();
					unbindSessionEffects?.();
					restoreProviderToggles?.();
					unsubscribeMcpNotifications?.();
					unregisterMcpPostmortem?.();
					try {
						for (const callback of disposeCallbacks) callback();
					} finally {
						disposeCallbacks.clear();
						await releaseDsmReferences(toolSession);
					}
					// Drop refs so the process-global postmortem list doesn't retain
					// the bridge closure past explicit dispose.
					unsubscribeMcpNotifications = undefined;
					unregisterMcpPostmortem = undefined;
				}
			};
		}

		const prewarmModel = session.model;
		if (prewarmModel?.api === "openai-codex-responses") {
			// `.api` equality doesn't narrow the generic; the guard makes this cast sound.
			const codexModel = prewarmModel as Model<"openai-codex-responses">;
			if (isOpenAICodexWebSocketPreferred(codexModel, { preferWebsockets: session.preferWebsockets })) {
				void (async () => {
					try {
						// Resolve as the first request will, tier included, so the
						// prewarmed socket belongs to the account that request lands on.
						const serviceTier = session.effectiveServiceTier(codexModel);
						const codexPrewarmApiKey = await resolveApiKeyOnce(
							withRequestServiceTier(
								// `getApiKey` returns a value-or-promise union; unwrap it first.
								options.getApiKey
									? await options.getApiKey(codexModel)
									: modelRegistry.resolver(codexModel, providerSessionId),
								serviceTier,
							),
						);
						if (!codexPrewarmApiKey) return;
						// Load the transport only for an actual Codex prewarm, not unrelated session setup.
						const { prewarmOpenAICodexResponses } =
							await import("@oh-my-pi/pi-ai/providers/openai-codex-responses");
						await logger.time("prewarmOpenAICodexResponses", prewarmOpenAICodexResponses, codexModel, {
							apiKey: codexPrewarmApiKey,
							sessionId: providerSessionId,
							cacheAffinitySessionId: session.forkCacheAffinitySessionId(codexModel),
							cacheRetention: configuredCacheRetention(settings),
							preferWebsockets: session.preferWebsockets,
							providerSessionState: session.providerSessionState,
							captureResponseHeaders: extensionRunner.hasHandlers("after_provider_response"),
							serviceTier,
						});
					} catch (error) {
						const errorMessage = error instanceof Error ? error.message : String(error);
						logger.debug("Codex websocket prewarm failed", {
							error: errorMessage,
							provider: codexModel.provider,
							model: codexModel.id,
						});
					}
				})();
			}
		}

		// Broker-shared language servers (see lsp/mux/protocol.ts). The mode is
		// process state read on every client cold start, so only a session that binds
		// process state holds it, until disposed. A subagent or helper session (usually
		// enableLsp=false) must not switch the parent's later cold starts to private
		// servers. Re-applied live on `lsp.shared` changes; running clients keep
		// their transport until they exit or idle out.
		if (bindsProcessState) {
			const sharedLsp = holdSharedLsp(enableLsp && cfgLspShared.get(settings));
			disposeCallbacks.add(sharedLsp.release);
			if (enableLsp) {
				cfgLspShared.listen(session, shared => sharedLsp.set(shared));
			}
		}
		// Background CPU sampling (`dev.perfSampling`) runs while a top-level session's run is active.
		if (bindsProcessState) disposeCallbacks.add(trackPerfSession(session));

		// Re-applied live on `mcp.shared` changes; attached servers stay where they
		// are until they are reconnected.
		if (sharedMcp && mcpShareable) cfgMcpShared.listen(session, shared => sharedMcp.set(shared));

		// Start LSP warmup in the background so startup does not block on language server initialization.
		// With `lsp.lazy` (the default) the warmup is skipped: recognized servers are still discovered and
		// surfaced in the UI as "available", but cold-start on first use — the lsp tool or an edit/write
		// touching a matching file type — through `getOrCreateClient`.
		// Print/script invocations (`hasUI=false`) skip it regardless: they don't render the warmup status
		// indicator AND typically finish before LSP servers would have stabilized — warming them just spends
		// CPU parsing big `initialize` responses concurrently with the LLM stream consumer, jittering
		// perceived latency.
		// Turning `lsp.lazy` off mid-session kicks off the same warmup once.
		// `lsp.enabled: false` skips discovery and warmup entirely; `lspServers` stays undefined.
		let lspServers: CreateAgentSessionResult["lspServers"];
		if (enableLsp && cfgLspEnabled.get(settings) && options.hasUI) {
			const lspSourcePolicy = cfgOperatorLspSources.get(settings);
			const startupLspServers = discoverStartupLspServers(
				cwd,
				lspSourcePolicy,
				cfgLspLazy.get(settings) ? "available" : "connecting",
			);
			lspServers = startupLspServers;
			let lspWarmupStarted = false;
			const startLspWarmup = () => {
				if (lspWarmupStarted || startupLspServers.length === 0) return;
				lspWarmupStarted = true;
				for (const server of startupLspServers) server.status = "connecting";
				void (async () => {
					try {
						const result = await logger.time("warmupLspServers", warmupLspServers, cwd, lspSourcePolicy);
						const serversByName = new Map(result.servers.map(server => [server.name, server] as const));
						for (const server of startupLspServers) {
							const next = serversByName.get(server.name);
							if (!next) continue;
							server.status = next.status;
							server.fileTypes = next.fileTypes;
							server.error = next.error;
						}
						const event: LspStartupEvent = {
							type: "completed",
							servers: result.servers,
						};
						if (!cfgStartupQuiet.get(settings)) eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, event);
					} catch (error) {
						const errorMessage = error instanceof Error ? error.message : String(error);
						logger.warn("LSP server warmup failed", { cwd, error: errorMessage });
						for (const server of startupLspServers) {
							server.status = "error";
							server.error = errorMessage;
						}
						const event: LspStartupEvent = {
							type: "failed",
							error: errorMessage,
						};
						if (!cfgStartupQuiet.get(settings)) eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, event);
					}
				})();
			};
			if (cfgLspLazy.get(settings)) {
				cfgLspLazy.listen(session, lazy => {
					if (!lazy) startLspWarmup();
				});
			} else {
				startLspWarmup();
			}
		}

		const startMemoryBackend = async () => {
			const memoryBackend = await resolveMemoryBackend(settings);
			await memoryBackend.start({
				session,
				settings,
				modelRegistry,
				agentDir,
				taskDepth,
				parentHindsightSessionState: options.parentHindsightSessionState,
				parentMnemopiSessionState: options.parentMnemopiSessionState,
			});
		};
		// Skill mutations the auto-learn capture reports, batched into one notice per run: the capture
		// is detached from the UI, so without this a mint writes to disk with nothing visible.
		const skillMutations: string[] = [];
		let skillNoticeTimer: NodeJS.Timeout | undefined;
		const scheduleSkillNotice = () => {
			clearTimeout(skillNoticeTimer);
			// A short debounce collects the mutations of one capture turn before the single notice.
			skillNoticeTimer = setTimeout(() => {
				skillNoticeTimer = undefined;
				if (skillMutations.length === 0) return;
				const summary = skillMutations.splice(0);
				session.emitNotice("info", `${summary.join(", ")}.`, "auto-learn");
			}, 200);
		};

		const runAutoLearnCapture = createAutoLearnCaptureRunner({
			sourceAgent: agent,
			settings,
			primaryPromptCacheKey: model => session.sidePromptCacheKey(model),
			captureTools: () =>
				(["manage_skill", "learn"] as const)
					.map(name => session.getToolByName(name))
					.filter((tool): tool is AgentTool => tool !== undefined),
			onPayload,
			onResponse,
			// A stopped capture spent requests nobody saw; say why it ended.
			onCaptureStopped: stop => {
				const message =
					stop.reason === "turn-limit"
						? `Auto-learn capture stopped after ${stop.turns} model requests (autolearn.maxTurns).`
						: `Auto-learn capture stopped: it repeated ${stop.toolName} ${stop.count} times.`;
				session.emitNotice("info", message, "auto-learn");
			},
			// Auto-learn mints run on the detached capture agent, so their tool cards never reach the
			// UI. Surface the mutation as a session notice, the same out-of-band signal the TUI shows
			// for a background condition.
			onSkillMutated: mutation => {
				// One capture can mint several skills; collect them and announce once, so the single
				// status line lists every mutation instead of collapsing to the last.
				const verb =
					mutation.action === "create" ? "Created" : mutation.action === "update" ? "Updated" : "Deleted";
				skillMutations.push(`${verb} "${mutation.name}"`);
				scheduleSkillNotice();
			},
			createAgent: captureOptions => {
				const captureModel = captureOptions.initialState?.model;
				const captureSessionId = captureOptions.sessionId;
				if (!captureModel || !captureSessionId) throw new Error("Auto-learn capture identity is incomplete");
				return new Agent({
					...captureOptions,
					cwd: sessionManager.getCwd(),
					cwdResolver: () => sessionManager.getCwd(),
					convertToLlm: convertToLlmFinal,
					// The primary's context pipeline (extension `context` handlers included), so the replayed
					// history reaches the provider in the bytes the primary sent.
					transformContext,
					// The primary's chain, reminder placements and image forms, so the capture matches its cached prompt.
					transformProviderContext: createTransformProviderContext(
						new DateCwdReminderInjector({
							...createSessionDateCwdReminderJournal(sessionManager),
							record: () => {},
						}),
						sentImages.fork(),
					),
					temperature: agent.temperature,
					topP: agent.topP,
					topK: agent.topK,
					doses: agent.doses,
					minP: agent.minP,
					presencePenalty: agent.presencePenalty,
					repetitionPenalty: agent.repetitionPenalty,
					serviceTierResolver: agent.serviceTierResolver,
					hideThinkingSummary: agent.hideThinkingSummary,
					maxRetryDelayMs: agent.maxRetryDelayMs,
					getToolContext: toolCall => toolContextStore.getContext(toolCall),
					// A side request over the primary's prefix: the same request shaping, cache-routed to it.
					streamFn: (streamModel, context, streamOptions) => {
						const request = session.prepareConversationRequest(streamModel, context, {
							...streamOptions,
							parentSessionId: session.sessionId,
							// The capture keeps its own provider state; the primary's effort updates live in the primary's.
							parentProviderSessionState: session.providerSessionState,
						});
						return conversationStreamFn(streamModel, request.context, request.options);
					},
					transformToolCallArguments,
					prepareToolExecutionArguments,
					transformToolResult,
					sanitizeToolText,
					// No fallback resolver: only `learn`/`manage_skill` execute here (the rest are refused
					// copies), and the primary's resolver could reach main-session MCP tools.
					intentTracing: agent.intentTracing,
					intentDescription: agent.intentDescription,
					pruneToolDescriptions: agent.pruneToolDescriptions,
					dialect: resolveDialect(cfgToolsFormat.get(settings), captureModel),
					textToolCalls: agent.textToolCalls,
					abortOnFabricatedToolResult: cfgToolsAbortOnFabricatedResult.get(settings),
				});
			},
		});

		// Auto-learn can immediately trigger a private capture after the first real
		// stop. When it is enabled at startup and a memory backend is selected,
		// install that backend's per-session state first so the capture turn's
		// `learn` tool observes the same initialized state as normal memory tools.
		// Other sessions keep memory startup in the background to preserve the
		// existing startup profile; it runs in the session's memory transition
		// queue, so a prompt sent before it finishes (`omp -p`, RPC) waits for the
		// backend's state instead of skipping first-turn recall (#22729).
		//
		// The controller is installed for every top-level session and gates each
		// stop on the live `autolearn.enabled`, so enabling or disabling it
		// mid-session takes effect at the next stop; the tool registry reconciles
		// `learn`/`manage_skill` on the same setting, and captures resolve those
		// tools per run. The subscription lives for the session's lifetime; the
		// reference is intentionally discarded (the listener retains it).
		if (!restrictToolNames) {
			const memoryStartup = logger.time("startMemoryStartupTask", () =>
				session.startMemoryBackend(startMemoryBackend),
			);
			if (cfgAutolearnEnabled.get(settings) && taskDepth === 0) {
				await memoryStartup;
			} else {
				void memoryStartup;
			}
			if (taskDepth === 0) {
				new AutoLearnController({
					session,
					settings,
					capture: content => session.runAutolearnCapture(signal => runAutoLearnCapture(content, signal)),
				});
			}
		}

		// MCP manager wiring has two ownership models:
		//   * Single-slot callbacks (tools/prompts/resources changed) — exactly one
		//     owner per manager. When reusing a parent's manager (subagent path,
		//     see task/executor.ts), the parent already owns these slots so we
		//     MUST NOT overwrite them. Guarded by `!options.mcpManager`.
		//   * Notification listener — multi-listener by design. Every session with
		//     an MCP manager (fresh OR reused) needs its own bridge to its own
		//     `extensionRunner` so extensions loaded in that session receive frames.
		//     Guarded only by `mcpManager` (see the second `if` below).
		if (ownedMcpManager) {
			const ownedManager = ownedMcpManager;
			ownedMcpManager.setOnToolsChanged(async tools => {
				try {
					await session.refreshMCPTools(tools);
				} catch (error) {
					logger.warn("MCP tool refresh failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			});
			// Wire prompt refresh → rebuild MCP prompt slash commands
			ownedMcpManager.setOnPromptsChanged(serverName => {
				const promptCommands = buildMCPPromptCommands(ownedManager);
				session.setMCPPromptCommands(promptCommands);
				logger.debug("MCP prompt commands refreshed", { path: `mcp:${serverName}` });
			});
			const notificationDebounceTimers = new Map<string, Timer>();
			const clearDebounceTimers = () => {
				for (const timer of notificationDebounceTimers.values()) clearTimeout(timer);
				notificationDebounceTimers.clear();
			};
			// Cancel on dispose: the process-global postmortem list would otherwise pin
			// this closure's scope (and with it the whole session) forever.
			const unregisterDebounceCleanup = postmortem.register("mcp-notification-cleanup", clearDebounceTimers);
			disposeCallbacks.add(() => {
				clearDebounceTimers();
				unregisterDebounceCleanup();
			});
			ownedMcpManager.setOnResourcesChanged((serverName, uri) => {
				logger.debug("MCP resources changed", { path: `mcp:${serverName}`, uri });
				if (!cfgMcpNotifications.get(settings)) return;
				const debounceMs = cfgMcpNotificationDebounceMs.get(settings);
				const key = `${serverName}:${uri}`;
				const existing = notificationDebounceTimers.get(key);
				if (existing) clearTimeout(existing);
				notificationDebounceTimers.set(
					key,
					setTimeout(() => {
						notificationDebounceTimers.delete(key);
						// Re-check: user may have disabled notifications during the debounce window
						if (!cfgMcpNotifications.get(settings)) return;
						session.yieldQueue.enqueue<McpNotificationEntry>("mcp-notification", { serverName, uri });
					}, debounceMs),
				);
			});
			// Live resource subscribe/unsubscribe as `mcp.notifications` flips.
			cfgMcpNotifications.listen(session, enabled => ownedManager.setNotificationsEnabled(enabled));
		}

		if (mcpManager) {
			// Bridge server-initiated notifications to this session's extension
			// handlers. Multi-listener registration: fresh-manager and reused-manager
			// sessions both install their own listener here, so a subagent's
			// extensions get frames even though the parent owns the single-slot
			// tool/prompt/resource callbacks above. MCPManager fires known
			// list/update refreshes internally, then invokes all registered
			// listeners with (server, method, params) for every frame (including
			// server-custom methods). Two-layer buffering protects the startup
			// race: MCPManager buffers frames received before the first
			// `addNotificationListener` subscriber (drains here); ExtensionRunner
			// buffers frames received before `initialize()` and drains them on
			// init. Both drop-oldest under pressure at cap 100.
			unsubscribeMcpNotifications = mcpManager.addNotificationListener((server, method, params) => {
				void extensionRunner.emitMcpNotification({ server, method, params });
			});
			// postmortem.register returns a cancel function; capture it so explicit
			// session.dispose can remove this from the global list (see finally above).
			unregisterMcpPostmortem = postmortem.register("mcp-notification-listener-cleanup", () =>
				unsubscribeMcpNotifications?.(),
			);
		}

		if (ownedMcpManager) {
			// The owning session keeps project `.mcp.json` servers in step with
			// `mcp.enableProjectConfig` without a `/mcp reload`.
			const ownedMCPManager = ownedMcpManager;
			const owningSession = session;
			cfgMcpEnableProjectConfig.listen(owningSession, async enabled => {
				if (owningSession.isDisposed) return;
				await ownedMCPManager.reconcileProjectConfig(enabled);
				if (owningSession.isDisposed) return;
				await owningSession.refreshMCPTools(ownedMCPManager.getTools());
			});
		}

		if (ownedMcpManager && !deferMCPDiscoveryForUI) {
			const currentMcpManagerTools = ownedMcpManager.getTools();
			let sameMcpManagerTools = currentMcpManagerTools.length === initialMcpManagerTools.length;
			for (let i = 0; sameMcpManagerTools && i < currentMcpManagerTools.length; i++) {
				sameMcpManagerTools = currentMcpManagerTools[i] === initialMcpManagerTools[i];
			}
			if (!sameMcpManagerTools) {
				await session.refreshMCPTools(currentMcpManagerTools);
			}
		}

		if (deferredExtensionPaths.length > 0) {
			const forwardedPreparedExtensions = extensionsResult.preparedExtensions ?? [];
			const runtime = extensionsResult.runtime;
			session.setDeferredExtensionLoader(async () => {
				const loaded = await logger.time(
					"loadDeferredExtensions",
					loadExtensions,
					[...deferredExtensionPaths],
					cwd,
					eventBus,
					runtime,
				);
				const storage = settings.getStorage();
				if (storage) await recordStartupVerdicts(storage, loaded.extensions);
				for (const { path, error } of loaded.errors) logger.error("Failed to load extension", { path, error });
				for (const message of formatExtensionLoadNotifications(loaded.errors)) {
					session.emitNotice("warning", message, "extensions");
				}
				if (session.isDisposed) return;
				// Providers queue until the runner is initialized; drain them as session creation does.
				for (const { name, config, sourceId } of runtime.pendingProviderRegistrations.splice(0)) {
					modelRegistry.registerProvider(name, config, sourceId);
				}
				const deferredPrepared = loaded.preparedExtensions ?? [];
				const deferredPaths = loaded.extensions.map(extension => extension.resolvedPath);
				forwardedPreparedExtensions.push(...deferredPrepared);
				extensionPaths.push(...deferredPaths);
				for (const prepared of deferredPrepared) forwardablePreparedExtensions.set(prepared.resolvedPath, prepared);
				forwardableExtensionPaths.push(...deferredPaths);
				await extensionRunner.addExtensions(loaded.extensions);
			});
		}
		if (startDeferredMCPDiscovery) {
			const startDiscovery = startDeferredMCPDiscovery.bind(undefined, session);
			session.setPendingMCPDiscovery(options.deferInteractiveStartupWork ? startDiscovery : startDiscovery());
		}

		startupCleanup.move();
		return {
			session,
			extensionsResult,
			setToolUIContext,
			mcpManager: ownedMcpManager ?? (mcpManager instanceof MCPManager ? mcpManager : undefined),
			modelFallbackMessage,
			lspServers,
			startBackgroundModelDiscovery: startRuntimeDiscovery,
			hydrateDeferredModelCaches: fullStartupModelCaches === undefined ? hydrateFullStartupModelCaches : undefined,
			startDeferredInteractiveWork: options.deferInteractiveStartupWork
				? () => {
						if (session.isDisposed) return;
						session.startPendingMCPDiscovery();
						if (session.model) {
							prefetchCredentialUsage(session.model, options.providerSessionId ?? sessionManager.getSessionId());
						}
					}
				: undefined,
			eventBus,
			subagentEventBus,
		};
	} catch (error) {
		try {
			if (hasSession) {
				await session.dispose();
				if (hasRegistered) unregisterUnlessParked();
			} else {
				if (hasRegistered) unregisterUnlessParked();
				if (asyncJobManager) {
					if (AsyncJobManager.instance() === asyncJobManager) {
						AsyncJobManager.setInstance(undefined);
					}
					await asyncJobManager.dispose({ timeoutMs: 3_000 });
				}
				await releaseComputerSessionsForOwner(evalKernelOwnerId);
				await disposeKernelSessionsByOwner(evalKernelOwnerId);
				await disposeVmContextsByOwner(evalKernelOwnerId);
				if (ownsAuthStorage) authStorage.close();
			}
		} catch (cleanupError) {
			logger.warn("Failed to clean up createAgentSession resources after startup error", {
				error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
			});
		}
		throw error;
	}
}
