/**
 * Interactive mode for the coding agent.
 * Handles TUI rendering and user interaction, delegating business logic to AgentSession.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Agent, AgentBusyError, type AgentMessage, agentPauseGate, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { CompactionOutcome } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, AudioContent, ImageContent, Model, Usage, UsageReport } from "@oh-my-pi/pi-ai";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { execReplace } from "@oh-my-pi/pi-natives";
import type { AutocompleteProvider, SlashCommand } from "../autocomplete/autocomplete";
import type { KeyId } from "../config/keybindings/key-id";
import type { ModelSpeed } from "../config/service-tier";

import type { AsyncJob, AsyncJobManagerApi } from "../async/job-manager";
import { stopAgentRun } from "../async/job-control";
import { IrcBus } from "../irc/bus";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { sendOperatorMessage } from "../registry/agent-chat";
import { collectTrayInput, runsInlineAgent, TrayFeed, TrayMainActivity } from "./tray";
import { type FleetRow, FleetThreads } from "./fleet-threads";
import { type TanDispatch, TangentFeed } from "./tangents";
import { FLEET_SENT_MESSAGE_TYPE, type FleetSentDetails } from "../ui/fleet/types";
import type { JobWidgetRegistry } from "../job-widgets/types";
import { type TrackSegment } from "./view-model/chrome/segment-track";
import { actionKey } from "../ui/keys/hints";

import { flattenRichText, type RichText, type RichTextPart, type TspText } from "@oh-my-pi/pi-wire";
import { legacyTextToRichText, obfuscateRichText, richTextToPlainCopy, shiftImageAtoms } from "../atoms";
import {
	$env,
	errorMessage,
	formatDuration,
	formatNumber,
	getActiveProfile,
	getProjectDir,
	isEnoent,
	logger,
	postmortem,
	prompt,
	sanitizeText,
	setProjectDir,
} from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";

import { requestSupervisedRestart } from "../cli/restart-supervisor";
import type { CollabGuestLink } from "../collab/guest";
import { CollabController } from "../collab/controller";
import type { CollabHost } from "../collab/host";
import {
	formatModelStringWithRouting,
	type ResolvedModelRoleValue,
	resolveExactModelIdentity,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { layoutCell } from "@oh-my-pi/pi-tui/driver/images/fit";
import { notifyTerminal } from "@oh-my-pi/pi-tui/driver/session";
import { isSettingsInitialized, Settings, settings } from "../config/settings";
import type {
	AutocompleteProviderFactory,
	ContextUsage,
	ExtensionCustomOptions,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionUISelectItem,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
	TranscriptEvent,
} from "../extensibility/extensions";
import type {
	CompactOptions,
	ExtensionLiveSession,
	ExtensionLiveStartOptions,
	ExtensionSessionModes,
	PlanReviewChoice,
	PlanReviewOption,
	PlanReviewRequestedEvent,
	SessionModeRequest,
	SessionModeResult,
	SessionModeState,
	ExtensionCustomFactory,
} from "../extensibility/extensions/types";
import type { Skill } from "../extensibility/skills";
import { type FileSlashCommand, loadSlashCommands } from "../extensibility/slash-commands";
import { rescopeSessionToCwd } from "../session/cwd-rescope";
import { copyLocalArtifacts, type LocalProtocolOptions, resolveLocalRoot } from "../internal-urls";

import { LSP_STARTUP_EVENT_CHANNEL, type LspStartupEvent } from "../lsp/startup-events";
import type { MCPManager } from "../mcp";
import {
	formatMCPConnectionStatusMessage,
	formatMCPLoginWarning,
	isMcpConnectionStatusEvent,
	MCP_CONNECTION_STATUS_EVENT_CHANNEL,
	type McpConnectionFailure,
	type McpConnectionStatusEvent,
} from "../mcp/startup-events";
import { humanizePlanTitle, type PlanApprovalDetails, resolvePlanTitle } from "../plan-mode/approved-plan";
import {
	isJudgmentBatchProgress,
	JUDGMENT_BATCH_PROGRESS_EVENT_CHANNEL,
	type JudgmentBatchProgress,
} from "../eval/judgment-batch-events";
import { onDownloadActivity } from "../downloads/activity";
import { autosaveApprovedPlan, planSaveFileName } from "../plan-mode/plan-autosave";
import { prePlanJournalData, readPrePlanJournalData } from "../plan-mode/journal";
import { resolvePlanModelTransition } from "../plan-mode/model-transition";
import planFilenamePrompt from "../prompts/system/plan-filename.md" with { type: "text" };
import planModeApprovedPrompt from "../prompts/system/plan-mode-approved.md" with { type: "text" };
import planModeCompactInstructionsPrompt from "../prompts/system/plan-mode-compact-instructions.md" with { type: "text" };
import type { AgentHubRegistry } from "../registry/agent-hub-types";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { isSessionTreeRef } from "../registry/persisted-agents";
import type { AgentTreeSpend } from "./view-model/overlays/agent-hub-projection";
import { DEFAULT_USAGE_ITEMS, type UsageItem } from "./view-model/overlays/usage-row";
import {
	type AgentSession,
	type AgentSessionEvent,
	type DroppedPrompt,
	type PromptFollowUp,
	type ResolvedRoleModel,
	SHUTDOWN_CONSOLIDATE_BUDGET_MS,
} from "../session/agent-session";
import {
	type AgentSessionHandle,
	type AgentViewSession,
	isAgentViewSession,
	isLocalAgentSession,
	localObfuscator,
} from "../session/agent-session-handle";
import { type AiuTotals, sessionAiu } from "../session/aiu-billing";
import { formatScheduledStatus, scheduledStatusRefreshMs } from "../session/scheduled-prompts";
import type { TranscriptEntryLike } from "../session/transcript/transcript-entry";
import {
	type BashExecutionMessage,
	type PythonExecutionMessage,
	TAN_RESULT_MESSAGE_TYPE,
} from "../session/transcript/messages";
import type { CompactMode, ShakeMode } from "../session/compaction";
import type { ForeignSessionSource } from "../session/foreign-session-store";
import { HistoryStorage } from "../session/history-storage";
import { claimLoginExpiryNotices } from "../session/login-expiry";
import { collectStoredAccounts } from "../slash-commands/helpers/usage-accounts";
import { syncTextPrediction, textPredictionBackend } from "../predict/client";
import { isUserAuthoredMessage, USER_INTERRUPT_LABEL } from "../session/messages";
import { resolveMarkdownLinkHrefs } from "../internal-urls/hyperlink-targets";
import type { ResolveContext } from "../internal-urls/index";
import { formatQueuedRichText, stripDraftPrefix } from "./view-model/prompt/queue-input";
import { type SessionContext } from "../session/session-context";
import type { SessionManager } from "../session/session-manager";
import { loadPinnedSessionIds } from "../session/session-pins";
import {
	canAutoCreateWorktree,
	planWorktreeExit,
	removeExitWorktrees,
	type WorktreeExitPlan,
} from "../session/session-worktree";
import type { SessionWorktree } from "../worktree/backend";
import { BUILTIN_SLASH_COMMAND_RESERVED_NAMES, buildTuiBuiltinSlashCommands } from "../slash-commands/builtin-registry";
import { buildStaticInlineHint } from "../slash-commands/builtin-completions";
import { type DictationTarget, MicCursor, type SttCallbacks, STTController, type SttState } from "../stt";
import type { SpaceHoldHandler } from "../config/keybindings/space-hold";

import {
	AUTO_THINKING,
	newSessionThinkingLevel,
	parseConfiguredThinkingLevel,
	resolveConfiguredThinkingLevel,
} from "../thinking/levels";

import { enterPlanTools, leavePlanTools, type PlanToolSnapshot, snapshotPlanTools } from "../plan-mode/plan-tools";
import type { LspStartupServerInfo } from "../tools";
import { listPlanFiles, readPlanFile, resolvePlanFilePath } from "../plan-mode/plan-files";
import { resolveToCwd } from "../tools/path-utils";
import type { StreamFrameSource } from "../stream/paint-encoder";
import { StreamPublisher } from "../stream/publisher";
import { newRecordingPath, SessionRecorder } from "../stream/recording";
import { StreamRedactor } from "../stream/redactor";
import {
	type ConfiguredThinkingLevel,
	shortenEmbeddedPaths,
	shortenPath,
	TRUNCATE_LENGTHS,
} from "../utils/render-utils";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { type AutoQaGrievance, setAutoQaConsentHandler } from "../tools/report-tool-issue";
import { type CfgApproval, type CfgChangeRequest, setCfgApprovalHost } from "../internal-urls/cfg-protocol";
import { createTodoHudStateData, getTodoHudVisibility, TODO_HUD_STATE_CUSTOM_TYPE } from "../tools/todo";
import { isClosedTodo, type TodoItem, type TodoPhase } from "../tools/details/todo";
import type { SpotlightDetails } from "../tools/details/spotlight";
import { readArtifactText } from "../spotlight/sink";
import { hasSpotlightOriginal } from "./view-model/overlays/spotlight-sheet";
import { vocalizer } from "../tts/vocalizer";

import type { StartupChangelogSelection } from "../utils/changelog";
import { copyToClipboard, readTextFromClipboard } from "../utils/clipboard";
import { resolveSessionMediaPath } from "../utils/media-file";
import type { EventBus } from "../utils/event-bus";
import { getEditorCommand, openInEditor } from "../utils/external-editor";

import { resumeCommand } from "../utils/resume-command";
import { messageHasDisplayableThinking } from "../session/transcript/thinking-display";
import type { TokenRateReading } from "../utils/token-rate";
import {
	type DialogKind,
	disposeProgramStatus,
	holdAcceptedRun,
	holdBlockedStatus,
	initProgramStatus,
	promptZonesEnabled,
	setProgramStatusEnabled,
	setProgramStatusSupported,
	settleStartupRun,
} from "../utils/run-status";
import {
	buildResumeArgv,
	clearProgramResume,
	disposeProgramResume,
	initProgramResume,
	reportProgramResume,
} from "../utils/program-resume";
import { getProgramResumeToken, OSC_7577_TOKEN_ENV } from "../utils/program-resume-token";
import {
	disposeTerminalTitleState,
	initTerminalTitleState,
	popTerminalTitle,
	pushTerminalTitle,
	reportTernSession,
	setSessionTerminalTitle,
	setTerminalSessionSource,
	setTerminalTitlePullRequest,
	setTerminalTitleSpinnerInterval,
	setTerminalTitleHandoff,
	setTerminalTitlePrefix,
	setTerminalTitleSpinnerStyle,
	setTerminalTitleStateEnabled,
} from "../utils/title-generator";
import {
	aggregateVibeWorkerTokensPerSecond,
	type VibeOwnerScope,
	type VibeParentSession,
	VibeSessionRegistry,
} from "../vibe/runtime";

import type { VersionUpdate } from "./view-model/prompt/welcome";
import type { HookSelectorSlider } from "./view-model/overlays/hook-selector";
import type { RewindOpen } from "./view-model/overlays/rewind-selector";
import {
	type PlanReviewAnnotationState,
	type PlanReviewOverlayChoice,
} from "./view-model/overlays/plan-review-overlay";
import { type PlanSaveOverlayResult } from "./view-model/overlays/plan-save-overlay";
import { ServedModelTracker } from "../session/transcript/served-model-marker";

import { type BtwAsideStage, BtwController, type BtwSpanMessage } from "./controllers/btw-controller";
import { CleanseCommandController } from "./controllers/cleanse-command-controller";
import { CommandController } from "./controllers/command-controller";
import { EventController } from "./controllers/event-controller";
import { ExtensionUiController } from "./controllers/extension-ui-controller";
import { InputController } from "./controllers/input-controller";
import { LiveCommandController } from "./controllers/live-command-controller";
import { MCPCommandController } from "./controllers/mcp-command-controller";
import { OmfgController } from "./controllers/omfg-controller";
import { SelectorController } from "./controllers/selector-controller";
import { SessionFocusController } from "./controllers/session-focus-controller";
import { SSHCommandController } from "./controllers/ssh-command-controller";
import { TanCommandController } from "./controllers/tan-command-controller";
import { TodoCommandController } from "./controllers/todo-command-controller";
import { evaluateLoopCondition, type LoopConditionVerdict } from "./loop-condition";
import {
	consumeLoopLimitIteration,
	createLoopLimitRuntime,
	isLoopDurationExpired,
	isLoopLimitExhausted,
	parseLoopArgs,
	type LoopLimitConfig,
} from "./loop-limit";
import type { LoopConditionConfig, LoopLimitRuntime } from "./view-model/status-line/loop";
import { OAuthManualInputManager } from "./oauth-manual-input";
import { formatPersistenceNotice } from "./persistence-failure";
import { hintUsage } from "../utils/usage-counter";
import {
	getInspectableSubagentCount,
	getRunningSubagentBadgeAgentIds,
	getRunningSubagentBadgeRegistry,
} from "./view-model/overlays/running-subagent-badge";
import { SessionObserverRegistry } from "../task/session-observer-registry";
import { createSessionTeardown, type SessionTeardown } from "./session-teardown";
import { sanitizeStatusText } from "./view-model/chrome/shared";
import { invokeSkillCommandFromText, isKnownSkillCommand } from "./skill-command";
import type {
	AgentHubOpenOptions,
	AssistantView,
	DockModels,
	ExecRunPresentation,
	PendingTool,
	PresentAssistantOptions,
	PresentOptions,
	ToolCallSpec,
	TranscriptEntry,
	WorkingKind,
	CompactionQueuedMessage,
	ComposerOwner,
	CwdChangeOptions,
	InteractiveModeContext,
	InteractiveModeInitOptions,
	InteractiveSelectorDialogOptions,
	RenderInitialMessagesOptions,
	RenderSessionContextOptions,
	ResumeSessionOptions,
	SubmittedUserInput,
	YieldCompaction,
} from "./types";
import type { ConversationPosition } from "./utils/conversation-position";
import { feedback, type ShowStatusOptions } from "./view-model/chrome/status-notice";
import type { FigureDisplay } from "../ui/overlays/panels/btw-figures";
import { DEFAULT_FIGURE_CELL, type FigureCell, figureMaxRows } from "../ui/transcript/figures/svg";
import { setImageBlobWriter } from "../ui/transcript/image-links";
import { followInlineImageLimits } from "../ui/transcript/messages/image";
import type { SentPrompt } from "../ui/transcript/messages/user-message";
import { imageLinksForMessage, UiHelpers } from "./utils/ui-helpers";

import {
	askTimeoutMs,
	cfgAutocompleteMaxVisible,
	cfgComposerPredictionAlternatives,
	cfgComposerPredictions,
	cfgComposerShape,
	cfgComposerTokenRate,
	cfgComposerProviderIcon,
	cfgComposerBar,
	cfgDisplayAdvisorCollapsedLines,
	cfgDisplayCacheMissMarker,
	cfgDisplayCollapseCompacted,
	cfgDisplayPinnedAgents,
	cfgDisplayRequestStatusDelaySeconds,
	cfgDisplayShellVisualization,
	cfgDisplayStepSummaries,
	cfgDisplayUsageEnabled,
	cfgDisplayUsageItems,
	cfgDisplaySubagentLivePreview,
	cfgDisplayToolActivity,
	cfgGitChildRepoDiscovery,
	cfgGitEnabled,
	cfgLoopConditionTimeoutMs,
	cfgLoopMode,
	cfgRecapEnabled,
	cfgRecapIdleSeconds,
	cfgShowHardwareCursor,
	cfgSpellingAutocomplete,
	cfgSpellingAutocorrect,
	cfgSpellingTypoDetection,
	cfgStartupChangelogMode,
	cfgStartupQuiet,
	cfgStatusLineCompactThinkingLevel,
	cfgStatusLineContextLine,
	cfgStatusLineLeftSegments,
	cfgStatusLinePreset,
	cfgStatusLineRightSegments,
	cfgStatusLineSegmentOptions,
	cfgStatusLineSeparator,
	cfgStatusLineSessionAccent,
	cfgStatusLineShowHookStatus,
	cfgStatusLineTransparent,
	cfgSymbolPreset,
	cfgTerminalProgramStatus,
	cfgTerminalShowImages,
	cfgTuiHyperlinks,
	cfgTuiMaxFps,
	cfgTuiImeSafeCursor,
	cfgTuiMaxInlineImages,
	cfgTuiAutoGraph,
	cfgTuiMouse,
	cfgTuiColorfulMarkdown,
	cfgTuiShowLinkUrl,
	cfgTuiRenderMermaid,
	cfgTuiCodeFrame,
	cfgTuiRenderEmbeds,
	cfgTuiRenderSvg,
	cfgTuiResizeScrollback,
	cfgTuiScreen,
	cfgTuiCopyOnSelect,
	cfgTuiWheelLines,
	cfgTuiScrollbar,
	cfgTuiExitTranscript,
	cfgTuiFullscreenMouse,
	cfgTuiTextSizing,
	cfgTuiTight,
	cfgTuiTitlePrefix,
	cfgTuiTitleSpinner,
	cfgMotionResolved,
	cfgTuiTitleState,
	cfgTuiVimMode,
	cfgTuiVimModeDisplay,
	cfgTuiVimShowCommand,
	cfgTuiVimStartMode,
	cfgTuiVimYankToClipboard,
	cfgCompletionNotify,
	type ToolActivityMode,
	usageItems,
} from "./settings";
import { pickTableChart } from "../auto-graph/planner";
import { hasNativeJudge } from "../judgment";
import { setTableCharts } from "../session/transcript/table-chart";
import {
	cfgArchiveEnabled,
	cfgCommitEnabled,
	cfgComputerEnabled,
	cfgRatchetEnabled,
	cfgReadToolResultPreview,
	cfgTasksTodoClearDelay,
} from "../tools/settings";
import { cfgTaskShowResolvedModelBadge, cfgWorktreeOnExit, cfgWorktreeOnStart } from "../task/settings";
import { cfgMcpRenderMarkdownResults } from "../mcp/settings";
import {
	cfgDefaultThinkingLevel,
	cfgExpandThinkingBlocks,
	cfgHideThinkingBlock,
	cfgProseOnlyThinking,
	cfgTierAdvisor,
} from "../session/settings";
import { cfgCycleOrder, cfgModelRoles } from "../config/model-settings";
import { showProviderIconsFrom } from "../config/provider-icons";
import {
	cfgExtensionAssistantTextRenderers,
	cfgExtensionHandlersModeControl,
	cfgExtensionTranscriptPresenters,
} from "../extensibility/settings";
import { renderGuidedGoalInterview } from "../goals/guided-interview";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "../goals/settings";
import { type GoalModeState, goalContinuationActivity, goalFromModeData } from "../goals/state";
import { renderTutorInterview, renderTutorKickoff } from "../tutor/context";
import { TutorTerms, tutorTermGroups } from "../ui/overlays/panels/tutor-terms";
import type { TutorCourse } from "../tutor/course";
import { cfgTutorEnabled } from "../tutor/settings";
import { createCourse, deleteCourse, listCourses, loadCourse, updateCourseInTurn } from "../tutor/store";
import { label as tutorLabel, presentTutorDashboard } from "../ui/apps/tutor";

/** What the other modes say while tutor mode, or its interview, is on. */
const TUTOR_FIRST = "Exit tutor mode first (/tutor off).";
import {
	formatGoalDetails,
	GOAL_ALREADY_ACTIVE,
	GOAL_RESUME_FIRST,
	type GoalSubcommand,
	parseGoalBudget,
	parseGoalSubcommand,
} from "../slash-commands/helpers/goal";
import { cfgPlanDefaultOnStartup, cfgPlanEnabled } from "../plan-mode/settings";
import { cfgStreamRedactPatterns } from "../stream/settings";
import { cfgSttEnabled } from "../stt/settings";
import { meterValue, voiceEnergy } from "../ui/apps/live-visualizer";
import { presentRawSseViewer } from "../ui/apps/raw-sse";
import { combine, type SettingValueOf } from "../config/registry";
import { cfgAdvisorEnabled, cfgAdvisorMaxNotesPerUpdate } from "../advisor/settings";
import {
	cfgCompactionEnabled,
	cfgCompactionIdleEnabled,
	cfgCompactionIdleMethodOrder,
	cfgCompactionIdleThresholdTokens,
	cfgCompactionIdleTimeoutSeconds,
	cfgCompactionMethodOrder,
	cfgCompactionModelThresholds,
	cfgCompactionModelThresholdsEnabled,
	cfgCompactionReserveTokens,
	cfgCompactionSpotlightTargetTokens,
	cfgCompactionThresholdPercent,
	cfgCompactionThresholdTokens,
} from "../session/context-settings";
import { followTerminal, getThemeLoadError, onThemeChange, setSymbolPreset } from "../ui/theme/service";
import {
	type Accessor,
	actionRef,
	batch,
	createRoot,
	effect,
	type JSXNode,
	jsx,
	type KeyEvent,
	nativeRendering,
	type PresentedFrame,
	type Signal,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";

import { insideMultiplexer } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { setLinkSchemes } from "@oh-my-pi/pi-tui/term/painters/md";
import { setMarkdownLook } from "@oh-my-pi/pi-tui/text/markdown/look";
import { KeybindingsManager } from "../config/keybindings/keybindings";
import { appInterruptKeys } from "../config/keybindings/matchers";
import { setExtensionLinkClicksProvider } from "../extensibility/extensions/link-clicks";
import { getAssistantMessageLinkTargets } from "../session/transcript/link-targets";
import { onTranscriptPresentersChanged } from "../session/transcript/transcript-presentation";
import { followsViewportOnly } from "../session/transcript/tool-execution";
import type { TurnAct } from "../session/transcript/transcript-actions";
import type { Composer } from "../ui/composer";
import type { DialogVim } from "../ui/composer/vim-editor";
import { enabledMagicKeywords } from "../ui/composer/magic-keywords";
import {
	deferredMaxRows,
	jobLines,
	sameJobLines,
	subagentEntries,
	Tape,
	TODO_COMPACT_ROWS,
	type WorkingSpec,
} from "../ui/dock";
import { markdownFenceFor } from "@oh-my-pi/pi-utils/template";
import { CodexResetFireworks, FIREWORKS_SHEET } from "../ui/overlays/panels/codex-reset-fireworks";
import { ErrorBanner, type ErrorBannerAction } from "../ui/overlays/panels/error-banner";
import { PlanReview, planReviewSheet } from "../ui/overlays/panels/plan-review";
import type { SecretPasteAnswer, SecretPasteQuestion } from "../ui/overlays/panels/secret-paste-prompt";
import { SpotlightSheet, spotlightOverlay } from "../ui/overlays/panels/spotlight-sheet";
import { renderAssistantText } from "../ui/transcript/messages/assistant-message";
import { setActiveTodoDescriptions } from "../ui/tools/todo";
import { PlanReviewModel } from "../ui/overlays/panels/plan-review-model";
import { PLAN_SAVE_SHEET, PlanSave } from "../ui/overlays/panels/plan-save";
import { SESSION_INFO_SHEET, SessionInfo } from "../ui/overlays/panels/session-info";
import { JOBS_SHEET, JobsPanel } from "../ui/overlays/pickers/jobs-panel";
import { hasExtensionLinks, LinkBrowser, type LinkReply } from "../ui/overlays/pickers/link-browser";
import { showSheet } from "../ui/overlays/sheet";
import {
	type BlockOptions,
	type InputInterceptor,
	mountNode,
	type OverlayHandle,
	type OverlayOptions,
	type Shell,
	type TranscriptBlock,
	followFocus,
	within,
} from "../ui/shell";
import type { ExecRun } from "../ui/transcript/exec-run";
import { StartupChangelog } from "../ui/transcript/messages/changelog";
import { NoticeLine } from "../ui/transcript/messages/notices";
import { applyFileLinkSetting } from "../utils/file-links";
import { openPath } from "../utils/open";
import { AppFrame } from "./interactive/frame";
import { SessionStatusLine } from "./interactive/status-line";
import type { MessageFaceEnv } from "./interactive/messages";
import { type DisplayFlags, TranscriptPresenter } from "./interactive/transcript";
import { TranscriptReplica } from "./interactive/transcript-replica";
import { WorkingRows } from "./interactive/working";
import { resolveComposerHint } from "./view-model/prompt/composer-hints";
import { WordCompletionProvider } from "./view-model/prompt/word-completion";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

import { composerBorderColor } from "./interactive/border-color";
import { sharedStartupCache } from "./interactive/startup-cache";
import { statusLineHost } from "./status-line-host";
import { statusModel } from "../ui/status/facts";

/** Settings with live UI side effects; one coalesced listener applies them so a bulk reload rebuilds once. */
const cfgLiveUiSettings = combine({
	showHardwareCursor: cfgShowHardwareCursor,
	"tui.maxInlineImages": cfgTuiMaxInlineImages,
	"tui.resizeScrollback": cfgTuiResizeScrollback,
	"tui.imeSafeCursor": cfgTuiImeSafeCursor,
	autocompleteMaxVisible: cfgAutocompleteMaxVisible,
	"spelling.typoDetection": cfgSpellingTypoDetection,
	"spelling.autocomplete": cfgSpellingAutocomplete,
	"spelling.autocorrect": cfgSpellingAutocorrect,
	"composer.shape": cfgComposerShape,
	"tui.vimMode": cfgTuiVimMode,
	"tui.vimModeDisplay": cfgTuiVimModeDisplay,
	"tui.vimShowCommand": cfgTuiVimShowCommand,
	"tui.vimStartMode": cfgTuiVimStartMode,
	"display.pinnedAgents": cfgDisplayPinnedAgents,
	"display.subagentLivePreview": cfgDisplaySubagentLivePreview,
	"task.showResolvedModelBadge": cfgTaskShowResolvedModelBadge,
	"compaction.idleEnabled": cfgCompactionIdleEnabled,
	"compaction.idleThresholdTokens": cfgCompactionIdleThresholdTokens,
	"compaction.idleMethodOrder": cfgCompactionIdleMethodOrder,
	"compaction.idleTimeoutSeconds": cfgCompactionIdleTimeoutSeconds,
	"compaction.spotlightTargetTokens": cfgCompactionSpotlightTargetTokens,
	"recap.enabled": cfgRecapEnabled,
	"recap.idleSeconds": cfgRecapIdleSeconds,
	"composer.predictions": cfgComposerPredictions,
	"composer.predictionAlternatives": cfgComposerPredictionAlternatives,
	"compaction.enabled": cfgCompactionEnabled,
	"compaction.methodOrder": cfgCompactionMethodOrder,
	"compaction.thresholdPercent": cfgCompactionThresholdPercent,
	"compaction.thresholdTokens": cfgCompactionThresholdTokens,
	"compaction.reserveTokens": cfgCompactionReserveTokens,
	"compaction.modelThresholds": cfgCompactionModelThresholds,
	"compaction.modelThresholdsEnabled": cfgCompactionModelThresholdsEnabled,
	"display.toolActivity": cfgDisplayToolActivity,
	"display.shellVisualization": cfgDisplayShellVisualization,
	"terminal.showImages": cfgTerminalShowImages,
	"terminal.programStatus": cfgTerminalProgramStatus,
	hideThinkingBlock: cfgHideThinkingBlock,
	proseOnlyThinking: cfgProseOnlyThinking,
	expandThinkingBlocks: cfgExpandThinkingBlocks,
	"display.advisorCollapsedLines": cfgDisplayAdvisorCollapsedLines,
	"display.cacheMissMarker": cfgDisplayCacheMissMarker,
	"display.collapseCompacted": cfgDisplayCollapseCompacted,
	"display.stepSummaries": cfgDisplayStepSummaries,
	"display.usage.enabled": cfgDisplayUsageEnabled,
	"display.usage.items": cfgDisplayUsageItems,
	"display.requestStatusDelaySeconds": cfgDisplayRequestStatusDelaySeconds,
	"tui.colorfulMarkdown": cfgTuiColorfulMarkdown,
	"tui.showLinkUrl": cfgTuiShowLinkUrl,
	"tui.renderMermaid": cfgTuiRenderMermaid,
	"tui.codeFrame": cfgTuiCodeFrame,
	"tui.renderSvg": cfgTuiRenderSvg,
	"tui.renderEmbeds": cfgTuiRenderEmbeds,
	"extensionRenderers.assistantText": cfgExtensionAssistantTextRenderers,
	"extensionRenderers.transcriptPresenters": cfgExtensionTranscriptPresenters,
	"tui.autoGraph": cfgTuiAutoGraph,
	"tui.textSizing": cfgTuiTextSizing,
	"tui.tight": cfgTuiTight,
	"tui.hyperlinks": cfgTuiHyperlinks,
	"tui.screen": cfgTuiScreen,
	"tui.copyOnSelect": cfgTuiCopyOnSelect,
	"tui.wheelLines": cfgTuiWheelLines,
	"tui.scrollbar": cfgTuiScrollbar,
	"tui.exitTranscript": cfgTuiExitTranscript,
	"tui.fullscreenMouse": cfgTuiFullscreenMouse,
	"tui.titleState": cfgTuiTitleState,
	"tui.titleSpinner": cfgTuiTitleSpinner,
	"tui.titlePrefix": cfgTuiTitlePrefix,
	motion: cfgMotionResolved,
	"statusLine.preset": cfgStatusLinePreset,
	"statusLine.leftSegments": cfgStatusLineLeftSegments,
	"statusLine.rightSegments": cfgStatusLineRightSegments,
	"statusLine.separator": cfgStatusLineSeparator,
	"statusLine.showHookStatus": cfgStatusLineShowHookStatus,
	"statusLine.sessionAccent": cfgStatusLineSessionAccent,
	"statusLine.transparent": cfgStatusLineTransparent,
	"statusLine.segmentOptions": cfgStatusLineSegmentOptions,
	"statusLine.compactThinkingLevel": cfgStatusLineCompactThinkingLevel,
	"statusLine.contextLine": cfgStatusLineContextLine,
	"git.childRepoDiscovery": cfgGitChildRepoDiscovery,
	"git.enabled": cfgGitEnabled,
	"advisor.enabled": cfgAdvisorEnabled,
	"advisor.maxNotesPerUpdate": cfgAdvisorMaxNotesPerUpdate,
	"tier.advisor": cfgTierAdvisor,
});
type LiveUiSettings = SettingValueOf<typeof cfgLiveUiSettings>;

const STILL_CLOSING_DELAY_MS = 3_000;
/** Status-line row of the `/schedule`d prompts' countdown. */
const SCHEDULED_PROMPTS_STATUS_KEY = "omp.schedule";
const STARTUP_BACKGROUND_QUIET_MS = 150;
const STARTUP_BACKGROUND_MAX_DELAY_MS = 1_000;
const JUDGMENT_BATCH_PROGRESS_RETAIN_MS = 1_000;
/** A transcript action naming an agent to view (a live task card's agent row). */
const SUBAGENT_FOCUS_ACT = "subagents.focus=";
/** The composer's hint while an ask waits above it. */
const ASK_COMPOSER_HINT = "↑ answer the questions above, or type here to skip them";
/** Tern's placeholder while an ask waits above the composer. */
const NATIVE_ASK_PLACEHOLDER = "Answer above, or type here to skip the questions";
/** Slash-command type glyph for the autocomplete icon column (none under ASCII symbols), and its name. */
function slashIconFields(iconName: string): { icon: string | undefined; iconName: string } {
	const symbols = currentTheme().symbols;
	return { icon: symbols.preset === "ascii" ? undefined : symbols.icon(iconName) || undefined, iconName };
}

const EDITOR_MAX_HEIGHT_MIN = 6;
const EDITOR_MAX_HEIGHT_MAX = 18;
const EDITOR_RESERVED_ROWS = 12;
const EDITOR_FALLBACK_ROWS = 24;
const EDITOR_MIN_CHROME_ROWS = 4; // rows reserved for transcript + status on small terms
const EDITOR_MIN_RENDERED_ROWS = 3; // bordered editor floor: top+bottom border + 1 content row

/**
 * Editor max-height cap: the [6, 18] band on roomy terminals, shrunk on small ones to leave
 * EDITOR_MIN_CHROME_ROWS, but never below the bordered editor's EDITOR_MIN_RENDERED_ROWS floor.
 * `reservedRows` (the terminal composer's attachment band, above the editor) come out of the
 * budget first, so a draft with attached images keeps the composer inside the terminal.
 */
export function computeEditorMaxHeight(terminalRows: number, reservedRows = 0): number {
	const rows = Number.isFinite(terminalRows) && terminalRows > 0 ? terminalRows : EDITOR_FALLBACK_ROWS;
	const budget = Math.max(0, rows - reservedRows);
	const comfortable = Math.max(EDITOR_MAX_HEIGHT_MIN, Math.min(EDITOR_MAX_HEIGHT_MAX, budget - EDITOR_RESERVED_ROWS));
	return Math.max(EDITOR_MIN_RENDERED_ROWS, Math.min(comfortable, budget - EDITOR_MIN_CHROME_ROWS));
}

/**
 * Rows one transcript figure may take on a terminal of `terminalRows` rows: its share of the rows
 * above the resting composer, not of the whole terminal. A SIXEL/iTerm2 figure whose first row the
 * transcript viewport cuts is left out (`dropCutImages` in pi-tui), so one sized from the full height
 * plus the line after it would never be drawn on a short terminal.
 */
export function computeFigureMaxRows(terminalRows: number): number {
	return figureMaxRows(terminalRows - EDITOR_MIN_RENDERED_ROWS);
}

const PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT = 95;
const PLAN_SAVE_TITLE_LINE_LIMIT = 6;

const CFG_APPROVE_SESSION = "Always for this session";
const CFG_APPROVE_ONCE = "Allow once";
const CFG_DENY = "Deny";
const AUTOQA_SHOW_FULL_REPORT = "Show full report";
/** The consent prompt previews this much of a report; longer ones offer {@link AUTOQA_SHOW_FULL_REPORT}. */
const AUTOQA_PREVIEW_MAX_LINES = 8;
const AUTOQA_PREVIEW_MAX_CHARS = 600;

/** The report bounded to the consent prompt's preview, or `undefined` when it already fits. */
function autoQaReportPreview(report: string): string | undefined {
	const lines = report.split("\n");
	let preview = lines.length > AUTOQA_PREVIEW_MAX_LINES ? lines.slice(0, AUTOQA_PREVIEW_MAX_LINES).join("\n") : report;
	if (preview.length > AUTOQA_PREVIEW_MAX_CHARS) preview = preview.slice(0, AUTOQA_PREVIEW_MAX_CHARS);
	return preview.length < report.length ? `${preview.trimEnd()}…` : undefined;
}

const PLAN_FILENAME_SYSTEM_PROMPT = prompt.render(planFilenamePrompt);

function planSaveTitleExcerpt(planContent: string): string {
	return planContent
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean)
		.slice(0, PLAN_SAVE_TITLE_LINE_LIMIT)
		.join("\n");
}

function formatContextTokenCount(value: number): string {
	return formatNumber(Math.max(0, Math.round(value))).toLowerCase();
}

function hasAssistantToolCall(message: AgentMessage): boolean {
	return message.role === "assistant" && message.content.some(block => block.type === "toolCall");
}

/** Tool-name snapshot from a persisted (user-editable) `mode_change` payload; anything but a string array is absent. */
function readPersistedToolNames(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	if (!value.every(name => typeof name === "string")) return undefined;
	return value as string[];
}

export function shouldEnterPlanModeOnStartup(
	sessionManager: Pick<SessionManager, "buildSessionContext" | "getEntries">,
	sessionSettings: Settings,
): boolean {
	const hasConversationContext = sessionManager.buildSessionContext().messages.length > 0;
	const hasExplicitMode = sessionManager.getEntries().some(entry => entry.type === "mode_change");
	return (
		!hasConversationContext &&
		!hasExplicitMode &&
		cfgPlanDefaultOnStartup.get(sessionSettings) &&
		cfgPlanEnabled.get(sessionSettings)
	);
}

/** Options for creating an InteractiveMode instance */
export interface InteractiveModeOptions {
	migratedProviders?: string[];
	modelFallbackMessage?: string;
	initialMessage?: string;
	initialImages?: ImageContent[];
	initialMessages?: string[];
}

const SUBAGENT_OBSERVER_UI_COALESCE_MS = 100;

const CTRL_L_APPEARANCE_RESPONSE_DEADLINE_MS = 2000;

/** Repaint cadence of the open jobs sheet: output tails, pids and list ages are polled, not pushed. */
const JOBS_SHEET_REFRESH_MS = 250;
/** How often an open session checks whether a login entered its final days. */
const LOGIN_EXPIRY_CHECK_MS = 3_600_000;
interface IdleMaintenanceActivity {
	target: AgentViewSession | undefined;
	ready: boolean;
	isComposing: boolean;
	/** A submitted plan awaits the user's answer: idle work must not summarize its exploration away. */
	isReviewingPlan: boolean;
	scheduledTurn: ((target: AgentViewSession) => boolean) | undefined;
	presentRecap: ((recap: string) => void) | undefined;
}
const IDLE_ACTIVITY_INACTIVE: Readonly<IdleMaintenanceActivity> = {
	target: undefined,
	ready: false,
	isComposing: false,
	isReviewingPlan: false,
	scheduledTurn: undefined,
	presentRecap: undefined,
};
type ModePromptInput = Pick<SubmittedUserInput, "richText" | "images" | "imageLinks">;

function recoveredPrompt(
	input: Pick<SubmittedUserInput, "text" | "richText" | "followUps" | "images" | "imageLinks">,
): { richText: RichText; images: readonly ImageContent[]; links?: readonly (string | undefined)[] } {
	const richText = input.richText ?? legacyTextToRichText(input.text);
	if (!input.followUps?.length) return { richText, images: input.images ?? [], links: input.imageLinks };
	const images = [...(input.images ?? [])];
	const links = images.map((_, i) => input.imageLinks?.[i]);
	const messages: RichText[] = [richText];
	for (const entry of input.followUps) {
		if (typeof entry === "string") {
			messages.push(legacyTextToRichText(entry));
			continue;
		}
		messages.push(shiftImageAtoms(entry.richText, images.length, entry.images?.length ?? 0));
		for (const image of entry.images ?? []) {
			images.push(image);
			links.push(undefined);
		}
	}
	return { richText: formatQueuedRichText(messages), images, links };
}
type PlanPreModelState = {
	model?: Model;
	identity?: string;
	thinkingLevel?: ConfiguredThinkingLevel;
};

export class InteractiveMode implements InteractiveModeContext {
	#ownsStartedUi: boolean;
	#ownsTerminalChrome = false;
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	keybindings: KeybindingsManager;
	agent: Agent;
	historyStorage?: HistoryStorage;

	/** Shell, composer, welcome card and dock models (adopted from the CLI's prepaint when it built one). */
	readonly #frame: AppFrame;
	get shell(): Shell {
		return this.#frame.shell;
	}
	get composer(): Composer {
		return this.#frame.composer;
	}
	get hud(): DockModels {
		return this.#frame.hud;
	}
	statusLinePreviewRow(columns: number): string | undefined {
		return this.#frame.statusPreviewRow(columns);
	}

	readonly statusLine: SessionStatusLine;
	readonly #presenter: TranscriptPresenter;
	readonly #messageEnv: MessageFaceEnv;
	readonly #working: WorkingRows;
	/** The view's display flags as signals the blocks read. */
	readonly #display: DisplayFlags = {
		toolOutputExpanded: signal(false),
		toolActivity: signal<ToolActivityMode>("detailed"),
		hideThinking: signal(false),
		proseOnlyThinking: signal(true),
		expandThinkingBlocks: signal(false),
		showImages: signal(true),
		renderSvg: signal(true),
		renderEmbeds: signal(true),
		figureCell: signal<FigureCell | undefined>(undefined),
		// Set with the terminal's rows (see `init`): a signal, so a resize that keeps the share redraws nothing.
		figureRows: signal<number | undefined>(undefined),
		tableCharts: () => this.tableChartsVisible,
		shellVisualization: signal(true),
		mcpMarkdown: signal(false),
		readPreview: signal(true),
		usageItems: signal<ReadonlySet<UsageItem>>(new Set(DEFAULT_USAGE_ITEMS)),
		requestDelayMs: signal(cfgDisplayRequestStatusDelaySeconds.default * 1000),
	};

	isInitialized = false;
	initialChatRendered = false;
	isBashMode = false;
	get toolOutputExpanded(): boolean {
		return this.#display.toolOutputExpanded();
	}
	set toolOutputExpanded(expanded: boolean) {
		this.#display.toolOutputExpanded.set(expanded);
	}
	get toolActivity(): ToolActivityMode {
		return this.#display.toolActivity();
	}
	set toolActivity(mode: ToolActivityMode) {
		this.#display.toolActivity.set(mode);
	}
	todoExpanded = false;
	planModeEnabled = false;
	goalModeEnabled = false;
	goalModePaused = false;
	tutorModeEnabled = false;
	/** Tutor mode put `tutor` in the active tools, so leaving the mode takes it out again. */
	#tutorToolAddedByMode = false;
	vibeModeEnabled = false;
	preciseModeEnabled = false;
	planModePlanFilePath: string | undefined = undefined;
	loopModeEnabled = false;
	loopModePaused = false;
	loopPrompt: string | undefined = undefined;
	loopLimit: LoopLimitRuntime | undefined = undefined;
	loopCondition: LoopConditionConfig | undefined = undefined;
	/** Last state reported through `mode_changed`; starts inactive so a restored session's modes are reported too. */
	#reportedModeState: SessionModeState = {
		plan: { status: "inactive" },
		vibe: { status: "inactive" },
		precise: { status: "inactive" },
		goal: { status: "inactive" },
		loop: { status: "inactive" },
	};
	#reportedModeKey = JSON.stringify(this.#reportedModeState);
	/** A `ctx.sessionModes.set()` transition is running: concurrent calls are refused. */
	#modeSetInFlight = false;
	/** Open mode transitions; `mode_changed` waits until the outermost one settles. */
	#modeChangeHolds = 0;
	#modeChangeAwaitsSessionTransition = false;
	/** False until init() has restored the journaled modes. */
	#modesRestored = false;
	readonly sessionModes: ExtensionSessionModes = {
		getState: () => this.#getSessionModeState(),
		set: request => this.#setSessionMode(request),
	};
	/** Aborts the in-flight `--while` / `--until` evaluation so its child process cannot outlive the loop. */
	#loopConditionAbort: AbortController | undefined;
	#loopAutoSubmitTimer: NodeJS.Timeout | undefined;
	#pendingLoopIterations = 0;
	#todoAutoClearTimer: NodeJS.Timeout | undefined;
	#todoAutoClearGeneration = 0;
	readonly #judgmentBatchProgressClearTimers = new Map<string, NodeJS.Timeout>();
	todoPhases: TodoPhase[] = [];
	/** Session owning {@link todoPhases}; HUD visibility persists here, since `viewSession` flips before `reloadTodos`. */
	#todoPhasesOwner?: AgentViewSession;
	#todoHudHidden = false;
	#hideThinkingBlock = false;
	/** Ctrl+T: thinking hidden (blocks read {@link effectiveHideThinkingBlock}). */
	get hideThinkingBlock(): boolean {
		return this.#hideThinkingBlock;
	}
	set hideThinkingBlock(hidden: boolean) {
		this.#hideThinkingBlock = hidden;
		this.#syncHideThinking();
	}
	#syncHideThinking(): void {
		this.#display.hideThinking.set(this.effectiveHideThinkingBlock);
	}
	#sessionsWithDisplayableThinkingContent = new WeakSet<AgentViewSession>();
	get hasDisplayableThinkingContent(): boolean {
		return this.#sessionsWithDisplayableThinkingContent.has(this.viewSession);
	}
	/** Record received reasoning content so Ctrl+T can reveal it even when model metadata says thinking is off. */
	noteDisplayableThinkingContent(message: AgentMessage): boolean {
		if (this.hasDisplayableThinkingContent || !messageHasDisplayableThinking(message, this.proseOnlyThinking)) {
			return false;
		}
		this.#sessionsWithDisplayableThinkingContent.add(this.viewSession);
		this.#syncHideThinking();
		return true;
	}
	/** Hidden by setting, or while thinking is off and no displayable thinking was observed (some providers send it unadvertised). */
	get effectiveHideThinkingBlock(): boolean {
		const thinkingOff = (this.viewSession?.thinkingLevel ?? ThinkingLevel.Off) === ThinkingLevel.Off;
		return this.hideThinkingBlock || (thinkingOff && !this.hasDisplayableThinkingContent);
	}
	get proseOnlyThinking(): boolean {
		return this.#display.proseOnlyThinking();
	}
	set proseOnlyThinking(on: boolean) {
		this.#display.proseOnlyThinking.set(on);
	}
	get expandThinkingBlocks(): boolean {
		return this.#display.expandThinkingBlocks();
	}
	set expandThinkingBlocks(on: boolean) {
		this.#display.expandThinkingBlocks.set(on);
	}
	compactionQueuedMessages: CompactionQueuedMessage[] = [];
	yieldCompaction: YieldCompaction | undefined = undefined;
	compactionQueueOrigin: ConversationPosition | undefined = undefined;
	pendingTools = new Map<string, PendingTool>();
	transcriptBlocks = new WeakMap<AgentMessage, TranscriptBlock>();
	bashRun: ExecRun | undefined = undefined;
	pythonRun: ExecRun | undefined = undefined;
	isPythonMode = false;
	isBtwMode = false;
	streaming: AssistantView | undefined = undefined;
	streamingMessage: AssistantMessage | undefined = undefined;
	lastAssistantUsage: Usage | undefined = undefined;
	servedModelTracker = new ServedModelTracker();
	get working(): WorkingKind | undefined {
		return this.#working.kind;
	}
	/** Band composer hides `session_name` in the status band, so the title docks onto the working row. */
	#workingTitleTrailer(): string | undefined {
		if (cfgComposerShape.get(settings) !== "band") return undefined;
		const name = this.sessionManager.getSessionName();
		if (!name) return undefined;
		const theme = currentTheme();
		const pin = this.#sessionPinned ? theme.symbols.symbol("icon.pin") : undefined;
		const memo = this.#workingTitle;
		const title =
			memo?.name === name
				? memo.title
				: (this.#workingTitle = { name, title: `\x1b[2;3m${sanitizeStatusText(name)}\x1b[23;22m` }).title;
		return pin ? `${theme.fg("accent", pin)} ${title}` : title;
	}
	/** The band trailer's styled title for the session name it was built from; the working row repaints it every frame. */
	#workingTitle: { readonly name: string; readonly title: string } | undefined;
	/** Live gen tok/s: the viewed session's own meter. */
	get tokenRate(): TokenRateReading {
		return this.viewSession.tokenRate;
	}
	/** Right-docked suffix of the working row: the tok/s readout, then the band-mode title. */
	#workingRowTrailer(): string | undefined {
		const tokRate = cfgComposerTokenRate.get(settings) ? this.tokenRate.rate() : null;
		const theme = currentTheme();
		const rate =
			tokRate === null
				? undefined
				: theme.fg("dim", `${theme.symbols.symbol("icon.throughput")} ${tokRate.toFixed(1)} tok/s`);
		const title = this.#workingTitleTrailer();
		if (rate && title) return `${rate}  ${title}`;
		return rate ?? title;
	}
	/** The interrupt key id, or undefined while Esc would not cancel a maintenance run (a focused subagent). */
	maintenanceInterruptKey(): KeyId | undefined {
		if (this.focusedAgentId) return undefined;
		return appInterruptKeys(this.keybindings)[0] ?? "escape";
	}
	interruptFromPointer(): void {
		this.#inputController.handleInterrupt({ confirmed: true });
	}

	/** Feed the native HUD pills: running agents and background jobs (the jobs a running agent owns count as its). */
	#syncHudPills(): void {
		const pills = this.hud.pills;
		const showAgents = cfgDisplayPinnedAgents.get(this.settings) !== "off";
		pills.showAgents.set(showAgents);
		pills.agentsRunning.set(showAgents ? this.#runningSubagentCount : 0);
		pills.agentsInSession.set(showAgents ? this.#inspectableSubagentCount : 0);
		this.#syncJobWidgetsListener();
		const background = new Set<string>();
		for (const job of this.session.getAsyncJobSnapshot()?.running ?? []) {
			if (job.agentId === undefined) background.add(job.id);
		}
		pills.jobsRunning.set(background.size);
		pills.jobWidgets.set(this.session.getRunningJobWidgets().filter(entry => background.has(entry.id)));
		this.statusLine.refreshJobs();
		this.#syncJobLines();
	}
	/** Feed the job lines: the main session's live background jobs that run no agent (an agent's job is its card's). */
	#syncJobLines(): void {
		const manager = this.session.asyncJobManager;
		const jobs: AsyncJob[] = [];
		for (const entry of this.session.getAsyncJobSnapshot()?.running ?? []) {
			const job = entry.agentId === undefined ? manager?.getJob(entry.id) : undefined;
			if (job && !job.foreground) jobs.push(job);
		}
		const lines = jobLines(jobs, job => manager?.widgets?.view(job));
		if (!sameJobLines(this.hud.jobs.lines.peek(), lines)) this.hud.jobs.lines.set(lines);
	}
	#jobLinesSyncTimer?: NodeJS.Timeout;
	/** A job printed, started or ended: redraw the job lines once the burst is over. */
	#scheduleJobLinesSync(): void {
		if (this.#jobLinesSyncTimer) return;
		this.#jobLinesSyncTimer = setTimeout(() => {
			this.#jobLinesSyncTimer = undefined;
			this.#syncJobLines();
		}, SUBAGENT_OBSERVER_UI_COALESCE_MS);
		this.#jobLinesSyncTimer.unref?.();
	}
	#jobWidgetsListener: { registry: JobWidgetRegistry; unsubscribe: () => void } | undefined;
	#jobSettleListener: { manager: AsyncJobManagerApi; unsubscribe: () => void } | undefined;
	#jobLinesListener: { manager: AsyncJobManagerApi; unsubscribe: () => void } | undefined;
	/**
	 * Follow the root job manager's widget registry and settled jobs (the pills, the status line's job
	 * count) and every change to its jobs (the job lines' newest output).
	 */
	#syncJobWidgetsListener(): void {
		const manager = this.session.asyncJobManager;
		const registry = manager?.widgets;
		if (this.#jobWidgetsListener?.registry !== registry) {
			this.#jobWidgetsListener?.unsubscribe();
			this.#jobWidgetsListener = registry
				? { registry, unsubscribe: registry.subscribe(() => this.#queueHudPillsSync()) }
				: undefined;
		}
		if (this.#jobSettleListener?.manager !== manager) {
			this.#jobSettleListener?.unsubscribe();
			this.#jobSettleListener = manager
				? { manager, unsubscribe: manager.onJobSettled(() => this.#queueHudPillsSync()) }
				: undefined;
		}
		if (this.#jobLinesListener?.manager !== manager) {
			this.#jobLinesListener?.unsubscribe();
			this.#jobLinesListener = manager
				? { manager, unsubscribe: manager.onJobsChanged(() => this.#scheduleJobLinesSync()) }
				: undefined;
		}
	}
	#hudPillsSyncQueued = false;
	#queueHudPillsSync(): void {
		if (this.#hudPillsSyncQueued) return;
		this.#hudPillsSyncQueued = true;
		queueMicrotask(() => {
			this.#hudPillsSyncQueued = false;
			this.#syncHudPills();
			if (this.#trayShown()) this.#scheduleTraySync();
			// A tangent's running note lives in the transcript, even if Tern has turned the tray off.
			else if (this.hud.tangents.cards.peek().length) this.#tangents.refresh();
		});
	}

	/**
	 * Draw a fleet row at the end of the main transcript now (when it is shown) and save it in the
	 * session there, a display-only message: it emits no message events (this draws it) and, never
	 * in context, needs no turn boundary, so a row landing mid-run is saved where it showed.
	 */
	#recordFleetRow(row: FleetRow): void {
		const timestamp = Date.now();
		if (this.focusedAgentId === undefined) {
			this.#presenter.presentMessage({
				role: "custom",
				customType: row.customType,
				content: row.content,
				display: true,
				details: row.details,
				excludeFromContext: true,
				timestamp,
			});
		}
		this.session.sessionManager.appendCustomMessageEntry(
			row.customType,
			row.content,
			true,
			row.details,
			"agent",
			timestamp,
			true,
		);
	}

	/**
	 * A fleet button's act on its item: tray acts (`tray.thread`, `tray.stop`, `tray.retry`, …) and
	 * `fleet.open` (a wait card's agent; a mention chip sends it as `fleet.thread`) go to the tray
	 * feed; `agent.steer` addresses the draft to the agent; `agent.fold` folds its thread. A terminal
	 * sends `act=value` in one string.
	 */
	#onFleetAction(act: string, value: string | undefined): void {
		const { name, ref } = actionRef(act, value);
		if (!ref) return;
		switch (name) {
			case "fleet.thread":
			case "fleet.open":
				this.#tray.act("fleet.open", ref);
				return;
			case "agent.steer":
				this.#steerAgents([ref]);
				return;
			case "agent.fold":
				this.#fleet.fold(ref);
				return;
			default:
				if (name.startsWith("tray.")) this.#tray.act(name, ref);
		}
	}

	/** Address one draft to the selected agents without leaving the current view. */
	#steerAgents(ids: readonly string[]): void {
		const recipients = ids.filter(id => this.isAddressable(id));
		if (recipients.length === 0) return;
		this.composer.addressTo(recipients);
		this.#selectorController.focusActiveEditorArea();
	}

	/** The model picker acts only on live child session handles, not on transcripts or the root. */
	#trayModelSession(id: string): AgentViewSession | undefined {
		if (this.collabGuest) return undefined;
		const ref = AgentRegistry.global().get(id);
		return ref?.kind === "sub" && ref.status !== "aborted" && ref.session && isAgentViewSession(ref.session)
			? ref.session
			: undefined;
	}

	/** Whether a native host advertising `tray` draws this session. */
	#trayShown(): boolean {
		return this.shell.native() && this.shell.host?.feature("tray") === true;
	}
	/** Follow the tray host (pills, status seat, job-driven card rebuilds); runs when the host or its features change. */
	#syncTrayHost(): void {
		const onHost = this.#trayShown();
		this.hud.pills.trayHost.set(onHost);
		if (!onHost) {
			this.#releaseTray();
			return;
		}
		this.#syncJobWidgetsListener();
		const manager = this.session.asyncJobManager;
		if (this.#trayJobsListener?.manager !== manager) {
			this.#trayJobsListener?.unsubscribe();
			this.#trayJobsListener = manager
				? { manager, unsubscribe: manager.onJobsChanged(() => this.#scheduleTraySync()) }
				: undefined;
		}
		this.#scheduleTraySync();
	}
	#scheduleTraySync(): void {
		if (this.#traySyncTimer) return;
		this.#traySyncTimer = setTimeout(() => {
			this.#traySyncTimer = undefined;
			if (this.#trayShown()) this.#syncTray();
		}, SUBAGENT_OBSERVER_UI_COALESCE_MS);
		this.#traySyncTimer.unref?.();
	}
	#syncTray(): void {
		batch(() => {
			this.#tray.refresh();
			this.#tangents.refresh();
			this.#watchTraySessions();
			const status = this.hud.status;
			status.traySeat.set(this.#tray.items.length > 0);
			status.trayCaption.set(this.#working.kind === undefined ? this.#tray.caption() : undefined);
		});
	}
	#releaseTray(): void {
		this.#trayJobsListener?.unsubscribe();
		this.#trayJobsListener = undefined;
		for (const unsubscribe of this.#traySessionWatches.values()) unsubscribe();
		this.#traySessionWatches.clear();
		if (this.#traySyncTimer) {
			clearTimeout(this.#traySyncTimer);
			this.#traySyncTimer = undefined;
		}
		this.hud.status.traySeat.set(false);
		this.hud.status.trayCaption.set(undefined);
		this.#tray.release();
	}
	/** Follow the registered live agents' sessions: a model or thinking switch rebuilds their cards. */
	#watchTraySessions(): void {
		const live = new Set<AgentSessionHandle>();
		for (const ref of AgentRegistry.global().list()) if (ref.session) live.add(ref.session);
		for (const [session, unsubscribe] of this.#traySessionWatches) {
			if (live.has(session)) continue;
			unsubscribe();
			this.#traySessionWatches.delete(session);
		}
		for (const session of live) {
			if (this.#traySessionWatches.has(session)) continue;
			this.#traySessionWatches.set(
				session,
				session.subscribe(event => {
					if (event.type === "model_changed" || event.type === "thinking_level_changed") this.#scheduleTraySync();
				}),
			);
		}
	}
	/** Follow the main session's turn and calls for the tray's `main` prop. */
	#followTrayMain(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
			case "agent_pause":
			case "agent_end":
			case "tool_execution_start":
			case "tool_execution_end":
				if (
					this.#trayMain.handle(event, this.session.isRunActive, id =>
						runsInlineAgent(this.#observerRegistry.getSessions(), id),
					) &&
					this.#trayShown()
				)
					this.#tray.syncMain();
		}
	}
	/** Stop agent `id`'s current turn from the tray (`tray.stop`); the agent stays. */
	#stopTrayTurn(id: string): void {
		if (this.collabGuest) {
			this.showWarning("Stopping a turn runs on the host's own session.");
			return;
		}
		const ref = AgentRegistry.global().get(id);
		// An agent run elsewhere has no turn to stop apart from its job, and cancelling that ends it: a kill.
		if (ref?.runsElsewhere) {
			this.#killTrayAgent(id);
			return;
		}
		const handle = ref?.session;
		if (!handle) return;
		handle
			.abort({ reason: USER_INTERRUPT_LABEL })
			.catch((error: unknown) => this.showError(error instanceof Error ? error.message : String(error)));
	}

	/** Run failed agent `id` again from the tray (`tray.retry`): revive it and ask for a new run of its assignment. */
	#retryTrayAgent(id: string, why: string): void {
		if (this.collabGuest) {
			this.showWarning("Retrying an agent runs on the host's own session.");
			return;
		}
		const text = `Your last run failed${why ? `: ${why}` : ""}. Run your assignment again from the start.`;
		AgentLifecycleManager.global()
			.ensureLive(id)
			.then(handle => handle.prompt(text))
			.catch((error: unknown) => this.showError(error instanceof Error ? error.message : String(error)));
	}

	/**
	 * Run failed job `id`'s command again from the tray (`tray.retry`): the main agent re-runs it in the
	 * background, so the new job is its own, approved and watched as any of its calls.
	 */
	#retryTrayJob(id: string): void {
		const job = this.session.asyncJobManager?.getJob(id);
		const command = job?.process?.command;
		if (!job || !command) {
			this.showWarning(`Job ${id} has no command to run again.`);
			return;
		}
		const fence = markdownFenceFor(command);
		const text = `Re-run background job ${id} in the background, unchanged (it failed):\n${fence}sh\n${command}\n${fence}`;
		const send = this.session.isStreaming ? this.session.followUp(text) : this.session.prompt(text);
		Promise.resolve(send).catch((error: unknown) =>
			this.showError(error instanceof Error ? error.message : String(error)),
		);
	}

	/** Mount or take down the Tape's full sheet; it draws the tray model's Tape and sends its acts to the feed. */
	#showTapeSheet(open: boolean): void {
		if (!open) {
			const handle = this.#tapeSheetHandle;
			if (!handle) return;
			this.#tapeSheetHandle = undefined;
			handle.close();
			// The keys go back to the composer, as when the sheet closes from outside: what held them when
			// it opened can be undescribed by now (the list a typed `/hub` showed), and Tern then has no
			// field to type into.
			this.#selectorController.focusActiveEditorArea();
			return;
		}
		if (this.#tapeSheetHandle) return;
		const tape = this.hud.tray.tape;
		this.#tapeSheetHandle = showSheet(
			this.shell,
			{ role: "omp.overlay.tape", size: "full", modal: true },
			() => jsx(Tape, { view: tape, onAction: (act: string, value: string) => this.#tray.act(act, value) }),
			{
				mouse: "off",
				onClose: () => {
					// Closed from outside the feed (Esc on the sheet, a replacement): the feed closes the Tape.
					if (!this.#tapeSheetHandle) return;
					this.#tapeSheetHandle = undefined;
					if (this.#tray.tapeOpen) this.#tray.act("fleet.tape", "off");
					this.#selectorController.focusActiveEditorArea();
				},
			},
		);
	}

	/** `/hub` on a tray host: open the Tape; false elsewhere (the TUI keeps the Agent Hub). */
	openFleetTape(): boolean {
		if (!this.#trayShown()) return false;
		this.#syncTray();
		this.#tray.act("fleet.tape", "on");
		return true;
	}

	/** Kill agent `id` from the tray (`tray.kill`), as cancelling its task job from the jobs sheet does. */
	#killTrayAgent(id: string): void {
		const remote = this.collabGuest?.hubRemote;
		if (remote) {
			remote.kill(id);
			return;
		}
		const scope = { agentRegistry: AgentRegistry.global(), agentLifecycle: () => AgentLifecycleManager.global() };
		stopAgentRun(scope, this.session.asyncJobManager, id, USER_INTERRUPT_LABEL).then(
			outcome => {
				if (outcome.status !== "cancelled") this.showWarning(outcome.message);
			},
			(error: unknown) => this.showError(errorMessage(error)),
		);
	}
	unsubscribe?: () => void;
	onInputCallback?: (input: SubmittedUserInput) => void;
	optimisticUserMessageSignature: string | undefined = undefined;
	locallySubmittedUserSignatures: Set<string> = new Set();
	#pendingSubmission: (SubmittedUserInput & { submittedAt: number }) | undefined;
	#pendingSubmissionDispose: (() => void) | undefined;
	/** Settles the `working` reported when the pending submission was accepted; see {@link holdAcceptedRun}. */
	#settleAcceptedRun: (() => void) | undefined;
	#pendingSubmissionPreservesDraft = false;

	get #pendingSubmittedInput(): (SubmittedUserInput & { submittedAt: number }) | undefined {
		return this.#pendingSubmission;
	}

	/**
	 * Taking a pending submission reports `working` through the accepted-run hold; clearing it
	 * settles the hold and resets the draft flag, so no clear path can leave either behind. A
	 * run that started reported its own status, so the settle only returns a submission that
	 * never started to `idle`.
	 */
	set #pendingSubmittedInput(submission: (SubmittedUserInput & { submittedAt: number }) | undefined) {
		this.#pendingSubmission = submission;
		if (submission) {
			this.#settleAcceptedRun ??= holdAcceptedRun();
			return;
		}
		this.#pendingSubmissionPreservesDraft = false;
		const settle = this.#settleAcceptedRun;
		this.#settleAcceptedRun = undefined;
		settle?.();
	}

	#disposeImageBlobWriter: (() => void) | undefined;
	#disposeInlineImageLimits: (() => void) | undefined;
	#optimisticUserMessageBlocks: TranscriptBlock[] = [];
	#optimisticSkillMessageBlocks: TranscriptBlock[] = [];
	/** An optimistically-rendered `/skill:` row awaits its canonical `message_start`. */
	optimisticSkillMessagePending = false;
	lastSigintTime = 0;
	lastEscapeTime = 0;
	/** Owns Esc for every `/mcp test` that is active or whose cancellation hint may still be visible. */
	mcpTestEscapeHandlers = new Set<() => void>();
	lastLeftTapTime = 0;
	shutdownRequested = false;
	#isShuttingDown = false;
	/** Cancellation scope of the current close attempt's pre-teardown prompts. */
	#closeAttempt: AbortController | undefined;
	/** A graceful teardown threw; the memoized teardown would repeat it, so the next shutdown exits without writing (#12238). */
	#teardownFailed = false;
	get teardownFailed(): boolean {
		return this.#teardownFailed;
	}
	/** Worktrees this launch created (auto-start or `/wt`), considered on exit per `worktree.onExit`. */
	#ownedWorktrees: SessionWorktree[] = [];
	/** Owned worktrees whose `post-checkout` hook is still running: an exit keeps them. */
	#worktreesInHook = new Set<SessionWorktree>();
	get isShuttingDown(): boolean {
		return this.#isShuttingDown;
	}
	hookSelector: OverlayHandle | undefined = undefined;
	hookInput: OverlayHandle | undefined = undefined;
	hookEditor: OverlayHandle | undefined = undefined;
	fileSlashCommands: Set<string> = new Set();
	skillCommands: Map<string, Skill> = new Map();
	oauthManualInput: OAuthManualInputManager = new OAuthManualInputManager();
	/** Owns hosting: manual `/collab`, `collab.autoStart`, and room rotation on session switch. */
	readonly collabController: CollabController;
	/** Owned room; use {@link collabController}.host for current-session reuse and links. */
	collabHost?: CollabHost;
	#collabGuest: CollabGuestLink | undefined;
	get collabGuest(): CollabGuestLink | undefined {
		return this.#collabGuest;
	}
	/** Leaving restored the local transcript while the guest held it, so its blocks re-ask the presenters. */
	setCollabGuest(guest: CollabGuestLink | undefined): void {
		this.#collabGuest = guest;
		// The host runs every turn of a joined room: this process sends none while it is a guest. Marked
		// from the claim on, so the host's scheduled prompts the replica switch re-arms can never fire.
		this.session.setCollabReplica(guest !== undefined);
		if (!guest) this.#syncTranscriptPresenters();
	}
	#streamPublisher: StreamPublisher | undefined;
	#recorder: SessionRecorder | undefined;
	#recorderStarting = false;

	/** Command output held while a turn streams (also previewed in the `deferredCommand` slot). */
	#pendingCommandOutput: { factory: () => JSXNode; options?: BlockOptions & { readonly live?: boolean } }[] = [];
	#pendingCommandOutputSessionId: string | undefined;
	/** Commands (not components) shown in the preview, for the deferral hint. */
	#pendingCommandOutputCommands = 0;
	/** First queued panel the preview shows; Esc hides earlier ones (they still mount at the settle). */
	#pendingCommandOutputPreviewFrom = 0;
	#pendingSlashCommands: SlashCommand[] = [];
	#slashIconPreset: string | undefined;
	#baseAutocompleteProvider: AutocompleteProvider | undefined;
	/** Extension-registered provider factories, applied in registration order (#4919). */
	#autocompleteProviderFactories: AutocompleteProviderFactory[] = [];
	#cleanupUnsubscribe?: () => void;
	#signalTeardown?: SessionTeardown;
	readonly #version: string;
	/** Kept so a live config-warning change can rebuild the header (#10048). */
	#headerAfter: (() => JSXNode) | undefined;
	#headerBlocks: TranscriptBlock[] = [];
	/** The theme load failure last warned about, so a repeated fallback does not warn again. */
	#warnedThemeLoadError: string | undefined;
	#planModePreviousToolPresentation: PlanToolSnapshot | undefined;
	/** Goal mode owns the `goal` tool in the live roster; exit strips only that tool. */
	#goalToolAddedByMode = false;
	// From `/guided-goal` kickoff until the interview ends; while set, short replies like "c" are answers.
	#guidedGoalInterviewActive = false;
	#vibeModePreviousTools: string[] | undefined;
	#vibeModeOwnerScope: VibeOwnerScope | undefined;
	// In-flight #enterVibeMode: loop resets treat it as active, a concurrent /vibe awaits it.
	#vibeModeEntry: Promise<void> | undefined;
	// FIFO tail + synchronous count for concurrent /vibe skill dispatches, so later prompts cannot overtake.
	#vibeSkillTail: Promise<void> = Promise.resolve();
	#vibeSkillInFlight = 0;
	#vibeScopeSuspendedForSwitch = false;
	#goalContinuationTimer: NodeJS.Timeout | undefined;
	/** Submitted continuation turns awaiting their asynchronously delivered `agent_end`. */
	#pendingGoalContinuationTurns = 0;
	#previousGoalContinuationActivity: string | undefined;
	#goalSuppressNextContinuation = false;
	#planModePreviousModelState: PlanPreModelState | undefined;
	#pendingModelSwitch: { model: Model; thinkingLevel?: ConfiguredThinkingLevel } | undefined;
	#pendingPlanModelSwitch = false;
	#planModeHasEntered = false;
	#planReview: PlanReviewModel | undefined;
	#planReviewOverlayHandle: OverlayHandle | undefined;
	#sessionInfoOverlayHandle: OverlayHandle | undefined;
	#spotlightSheetHandle: OverlayHandle | undefined;
	#jobsSheetHandle: OverlayHandle | undefined;
	#jobsSheetTimer: NodeJS.Timeout | undefined;
	#loginExpiryTimer: NodeJS.Timeout | undefined;
	/** The last frame presented (seeds a new recorder or stream viewer). */
	#lastFrame: PresentedFrame | undefined;
	#editorAreaDialog: OverlayHandle | undefined;
	/** Until when a theme change replays history again (Ctrl+L's appearance query); 0 when none waits. */
	#appearanceRefreshDeadline = 0;
	#planReviewOwner: object | undefined;
	#planReviewCancel: (() => void) | undefined;
	#planReviewPick: ((choice: string) => boolean) | undefined;
	#planReviewOnHide: (() => void) | undefined;
	/** The open review awaiting an answer; cleared as soon as a local or remote pick settles it. */
	#pendingPlanReview:
		| {
				request: PlanReviewRequestedEvent;
				remote?: { choice: PlanReviewChoice; feedback?: string };
				/** Applies a remote tier pick; false for an unknown/disabled tier. Undefined when the slider is hidden. */
				selectTier?: (role: string, choice: PlanReviewChoice) => boolean;
				/** A remote Save: writes the plan to its default file name; the review stays open. */
				save: () => void;
		  }
		| undefined;
	/** Review annotations keyed by the resolved plan file path. */
	#planReviewAnnotationState = new Map<string, PlanReviewAnnotationState>();
	/** Annotation state held until the associated queued refinement actually starts. */
	#planReviewAnnotationStateBySubmission = new WeakMap<SubmittedUserInput, string>();
	readonly lspServers: LspStartupServerInfo[] | undefined = undefined;
	mcpManager?: MCPManager;
	readonly #toolUiContextSetter: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	#fireworks: OverlayHandle | undefined;
	readonly #btwController: BtwController;
	readonly #tanCommandController: TanCommandController;
	readonly #omfgController: OmfgController;
	readonly #cleanseController: CleanseCommandController;
	readonly #commandController: CommandController;
	readonly #todoCommandController: TodoCommandController;
	readonly #liveCommandController: LiveCommandController;
	readonly #eventController: EventController;
	get eventController(): EventController {
		return this.#eventController;
	}
	get eventBus(): EventBus | undefined {
		return this.#eventBus;
	}
	readonly #extensionUiController: ExtensionUiController;
	/** Settles pending `cfg://` approvals when the mode stops; stays aborted so queued ones deny. Refreshed by `init`. */
	#dialogLifetime = new AbortController();
	#cancelStartupBackground: (() => void) | undefined;
	readonly #inputController: InputController;
	readonly #selectorController: SelectorController;
	readonly #focusController: SessionFocusController;
	/** Sessions retain this small activity record, not the terminal and its transcript, after the view leaves. */
	readonly #idleMaintenanceActivity: IdleMaintenanceActivity = { ...IDLE_ACTIVITY_INACTIVE };

	syncIdleMaintenanceView(target: AgentViewSession | null = this.viewSession): void {
		const activity = this.#idleMaintenanceActivity;
		const previous = activity.target;
		if (target === null) {
			Object.assign(activity, IDLE_ACTIVITY_INACTIVE);
			previous?.refreshIdleMaintenance();
			return;
		}
		if (!activity.scheduledTurn) return;
		activity.target = target;
		activity.isComposing = untrack(this.composer.text).trim() !== "";
		activity.isReviewingPlan = this.#planReviewPick !== undefined;
		target.enableIdleMaintenance({
			isBlocked: () =>
				!activity.ready || activity.target !== target || activity.isComposing || activity.isReviewingPlan,
			scheduledTurn: () => activity.scheduledTurn?.(target) === true,
			// Delivered only while unblocked, so `target` is the session on screen.
			onRecap: recap => activity.presentRecap?.(recap),
		});
		if (previous !== target) previous?.refreshIdleMaintenance();
		target.refreshIdleMaintenance();
	}
	get viewSession(): AgentViewSession {
		return this.#focusController.target ?? this.session;
	}
	commandSession(): AgentSession | undefined {
		const session = this.viewSession;
		if (isLocalAgentSession(session)) return session;
		this.showWarning("That command is unavailable for a subagent running on a worker thread");
		return undefined;
	}
	get figureDisplay(): FigureDisplay {
		return this.#display;
	}
	get tableChartsVisible(): boolean {
		return this.#focusController.target === undefined;
	}
	resolveAssistantMessageLinkHrefs(hrefs: readonly string[]): Promise<ReadonlyMap<string, string>> {
		return resolveMarkdownLinkHrefs(hrefs, this.#linkResolveContext());
	}
	#linkResolveContext(): ResolveContext {
		const session = this.viewSession;
		return {
			cwd: session.sessionManager.getCwd(),
			sessionFile: session.sessionFile,
			settings: session.settings,
			localProtocolOptions: {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			},
			skills: session.skills,
			rules: session.ttsrManager?.getRules(),
		};
	}
	approvalOwnsComposer = false;
	composerOwner?: ComposerOwner;
	get focusedAgentId(): string | undefined {
		return this.#focusController.focusedAgentId;
	}
	get sessionName(): string | undefined {
		return this.session.sessionName;
	}
	focusAgentSession(id: string): Promise<void> {
		// An agent an extension runs elsewhere has no session to focus: show its transcript.
		if (!this.collabGuest && AgentRegistry.global().get(id)?.runsElsewhere) {
			this.showAgentHub({ transcript: id });
			return Promise.resolve();
		}
		// Viewing may revive the agent through `running`: the tray must not read that as work.
		if (!this.#trayShown() || AgentRegistry.global().get(id)?.status === "running") {
			return this.#focusController.focusAgent(id);
		}
		this.#trayReviving.add(id);
		return this.#focusController.focusAgent(id).finally(() => {
			this.#trayReviving.delete(id);
			if (this.#trayShown()) this.#scheduleTraySync();
		});
	}
	isAddressable(id: string): boolean {
		if (this.collabGuest || id === MAIN_AGENT_ID) return false;
		const ref = AgentRegistry.global().get(id);
		return ref !== undefined && ref.kind === "sub";
	}
	async sendToAgent(
		id: string,
		text: string,
		images?: readonly ImageContent[],
		richText?: readonly RichTextPart[],
	): Promise<void> {
		// An agent an extension runs elsewhere takes the text through its extension (images cannot cross).
		if (AgentRegistry.global().get(id)?.runsElsewhere) {
			if (images?.length) throw new Error(`Agent ${id} runs outside this session and takes text only.`);
			await sendOperatorMessage(id, text, { lifecycle: AgentLifecycleManager.global() });
			const receipt = richTextToPlainCopy(obfuscateRichText(richText ?? text, this.session.obfuscator));
			this.#recordFleetRow({
				customType: FLEET_SENT_MESSAGE_TYPE,
				content: `You → ${id}: ${receipt}`,
				details: { ref: id, text: receipt } satisfies FleetSentDetails,
			});
			return;
		}
		// A parked agent revives, as a message sent to it does; the view stays where it is.
		const live = await AgentLifecycleManager.global().ensureLive(id);
		if (!isAgentViewSession(live)) throw new Error(`Agent ${id} is homed on another thread: open it to message it.`);
		const receipt = richTextToPlainCopy(obfuscateRichText(richText ?? text, this.session.obfuscator));
		const sent: FleetSentDetails = { ref: id, text: receipt };
		this.#recordFleetRow({ customType: FLEET_SENT_MESSAGE_TYPE, content: `You → ${id}: ${receipt}`, details: sent });
		// Its turn runs on its own: the composer is free at once, as for any send to a peer.
		live
			.prompt(text, {
				streamingBehavior: "steer",
				...(images?.length ? { images: [...images] } : {}),
				...(richText ? { richText } : {}),
			})
			.catch((error: unknown) => this.showError(error instanceof Error ? error.message : String(error)));
	}
	drawsFleetReceipts(): boolean {
		return this.#trayShown() && this.collabGuest === undefined;
	}
	focusParentSession(): Promise<void> {
		return this.#focusController.focusParent();
	}

	unfocusSession(): Promise<void> {
		return this.#focusController.unfocus();
	}

	invalidatePendingFocus(): void {
		this.#focusController.invalidatePendingFocus();
	}

	/** Rebuild the pinned jump list for a `display.pinnedAgents` change (an explicit change wins over click state). */
	applyPinnedAgentsSetting(): void {
		this.#pinnedHudOverride = undefined;
		this.#renderSubagentList();
		this.#syncHudPills();
		if (this.#trayShown()) this.#syncTray();
	}

	clearTransientSessionUi(options?: { viewOnly?: boolean; sessionReplaced?: boolean }): void {
		this.#hideSessionInfo();
		this.#working.clear();
		this.#presenter.clearPendingExecRuns();
		this.hud.queue.groups.set([]);
		this.#clearJudgmentBatchProgress();
		this.hud.modelCycle.clear();
		this.#resetPendingCommandOutput();
		this.#syncDeferredCommandPreview();
		// A session reset (not a view switch) hands the compaction queue back to the editor.
		if (!options?.viewOnly) {
			if (options?.sessionReplaced) {
				this.#eventController.resetMainRun();
				this.hud.status.background.run.set(undefined);
			} else {
				this.#eventController.reconcileTerminalProgress();
			}
			this.#inputController.restoreCompactionQueueToEditor();
		}
		this.streaming = undefined;
		this.streamingMessage = undefined;
		this.lastAssistantUsage = undefined;
		this.servedModelTracker = new ServedModelTracker();
		this.pendingTools.clear();
		this.syncComposerState();
	}
	readonly #uiHelpers: UiHelpers;
	#sttController: STTController | undefined;
	#dictationStarting = false;
	#micCursor: MicCursor | undefined;
	#observerRegistry: SessionObserverRegistry;
	/** Click override for the pinned jump-list density; undefined follows `display.pinnedAgents`. */
	#pinnedHudOverride: boolean | undefined;
	#eventBus?: EventBus;
	#subagentEventBus?: EventBus;
	#eventBusUnsubscribers: Array<() => void> = [];
	/** Mirror of `tui.mouse`. */
	#mouseCapture = false;
	#linkBrowser: { replies: Signal<readonly LinkReply[]>; handle: OverlayHandle } | undefined;
	#observerUiSyncTimer?: NodeJS.Timeout;
	/** Feeds the dock tray; idle unless a native host advertises `tray`. */
	readonly #tray: TrayFeed;
	/** The fleet's threads in the transcript: unfolded agents and job cards, mention states, receipts. */
	readonly #fleet: FleetThreads<TranscriptBlock>;
	/** Running tangents' cards at the transcript's end, and the tangent the composer talks to. */
	readonly #tangents: TangentFeed;
	/** Agents being opened for viewing; see `TrayInput.reviving`. */
	readonly #trayReviving = new Set<string>();
	readonly #trayMain = new TrayMainActivity(false);
	#trayJobsListener: { manager: AsyncJobManagerApi; unsubscribe: () => void } | undefined;
	/** The Tape's sheet while open. */
	#tapeSheetHandle: OverlayHandle | undefined;
	readonly #traySessionWatches = new Map<AgentSessionHandle, () => void>();
	#traySyncTimer?: NodeJS.Timeout;
	/** Active subagent descriptions the todo HUD last rendered with (joined). */
	#todoHudSubagentKey: string | undefined;
	#runningSubagentCount = 0;
	readonly #wordCompletion = new WordCompletionProvider(textPredictionBackend);
	/** Bumped when state the composer hint reads may have changed. */
	readonly #composerHintRevision = signal(0);
	/** The Spotlight access probe whose answer re-syncs the composer's pending-compaction chip. */
	#watchedSpotlightProbe: Promise<void> | undefined;
	/** Agents the hub can show, running or not. */
	#inspectableSubagentCount = 0;
	#agentRegistryUnsubscribe?: () => void;
	#agentRegistrySubscriptionTarget?: AgentHubRegistry;
	/** MCP servers in first-seen order with their connection state. */
	readonly #mcpStatus = new Map<string, "pending" | "connected" | McpConnectionFailure>();
	/** Root-scoped bus carrying this session tree's `task:subagent:*` frames. */
	get subagentEventBus(): EventBus | undefined {
		return this.#subagentEventBus;
	}

	constructor(
		session: AgentSession,
		version: string,
		setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void = () => {},
		lspServers: LspStartupServerInfo[] | undefined = undefined,
		mcpManager?: MCPManager,
		eventBus?: EventBus,
		frame?: AppFrame,
		subagentEventBus?: EventBus,
	) {
		this.session = session;
		this.sessionManager = session.sessionManager;
		this.settings = session.settings;
		this.#ownsStartedUi = frame?.shell.host !== undefined;
		this.#frame =
			frame ??
			new AppFrame({
				version,
				shape: cfgComposerShape.get(settings),
				quiet: cfgStartupQuiet.get(settings),
				intro: true,
				vim: cfgTuiVimMode.get(settings),
				autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(settings),
				hardwareCursor: cfgShowHardwareCursor.get(settings),
				imeSafeCursor: cfgTuiImeSafeCursor.get(settings),
			});
		this.keybindings = KeybindingsManager.inMemory();
		this.agent = session.agent;
		this.#version = version;
		this.#toolUiContextSetter = setToolUIContext;
		this.lspServers = lspServers;
		this.mcpManager = mcpManager;
		// An MCP sign-in can wait for the user mid-turn, so it runs as a wait for the user.
		this.mcpManager?.setAuthHandler((serverName, challenge) =>
			this.session.waitForUser(() => new MCPCommandController(this).handleMCPAuthChallenge(serverName, challenge)),
		);
		if (this.mcpManager) {
			// Every connect reports here, startup or not; a skipped login needs the user's action even under quiet
			// startup. Each reason shows once per server until a connect with credentials.
			const shownLoginWarnings = new Map<string, string>();
			this.#eventBusUnsubscribers.push(
				this.mcpManager.addConnectionStatusListener(event => {
					if (event.type !== "connected") return;
					if (!event.warning) {
						shownLoginWarnings.delete(event.serverName);
					} else if (shownLoginWarnings.get(event.serverName) !== event.warning) {
						shownLoginWarnings.set(event.serverName, event.warning);
						this.showWarning(formatMCPLoginWarning(event.serverName, event.warning));
					}
				}),
			);
		}
		this.#eventBus = eventBus;
		this.#subagentEventBus = subagentEventBus;
		if (eventBus) {
			this.#eventBusUnsubscribers.push(
				eventBus.on(LSP_STARTUP_EVENT_CHANNEL, data => {
					if (cfgStartupQuiet.get(this.settings)) return;
					this.#handleLspStartupEvent(data as LspStartupEvent);
				}),
				eventBus.on(MCP_CONNECTION_STATUS_EVENT_CHANNEL, data => {
					if (!isMcpConnectionStatusEvent(data)) {
						logger.warn("Ignoring malformed mcp:connection-status event", { data });
						return;
					}
					this.#handleMcpConnectionStatusEvent(data);
				}),
				eventBus.on(JUDGMENT_BATCH_PROGRESS_EVENT_CHANNEL, data => {
					if (!isJudgmentBatchProgress(data)) {
						logger.warn("Ignoring malformed eval:judgment-batch-progress event", { data });
						return;
					}
					this.#handleJudgmentBatchProgress(data);
				}),
			);
		}
		this.#eventBusUnsubscribers.push(onDownloadActivity(activity => this.hud.progress.downloads.update(activity)));
		applyFileLinkSetting();
		this.#mouseCapture = cfgTuiMouse.get(this.settings);
		this.#eventBusUnsubscribers.push(
			cfgTuiMouse.listen(this.settings, on => {
				this.#mouseCapture = on;
				this.shell.setInlineMouse(on ? "any" : "off");
				this.syncExtensionLinks();
			}),
		);
		setExtensionLinkClicksProvider(() => this.#extensionLinkClicksAvailable());

		// A fresh session's meter keeps the prepainted bar's predicted context until startup reads begin.
		const startupContext = session.messages.length === 0 ? this.#frame.predictedContext : undefined;
		this.statusLine = new SessionStatusLine(session, {
			deferStartupReads: true,
			...(startupContext ? { startupContext } : {}),
		});
		this.statusLine.onPullRequest = pr => setTerminalTitlePullRequest(pr?.number);
		this.statusLine.onResetExpiryNotice = notice => this.showWarning(notice);
		this.statusLine.setAutoCompactEnabled(session.autoCompactionEnabled);
		this.statusLine.setModes({
			vibeWorkerTokenRate: () => aggregateVibeWorkerTokensPerSecond(this.session.getAgentId() ?? MAIN_AGENT_ID),
		});
		this.statusLine.onCodexResetFireworks = event => {
			if (this.#fireworks) return;
			const startedAt = Date.now();
			this.#fireworks = showSheet(
				this.shell,
				FIREWORKS_SHEET,
				() => jsx(CodexResetFireworks, { event, startedAt, onClose: () => this.#fireworks?.close() }),
				{ onClose: () => (this.#fireworks = undefined) },
			);
		};

		this.#working = new WorkingRows({
			status: this.hud.status,
			interruptKey: () => appInterruptKeys(this.keybindings)[0] ?? "escape",
			// Read through the status facts so a rename or accent toggle recolors a running row.
			accentTitle: () => {
				this.statusLine.facts();
				return !isSettingsInitialized() || cfgStatusLineSessionAccent.get(settings) !== false
					? this.sessionManager.getSessionName()
					: undefined;
			},
			shimmer: () => cfgMotionResolved.get(this.settings).shimmer,
			trailer: () => this.#workingRowTrailer(),
			runStartedAt: () => this.viewSession.runStartedAt,
			retryHintWanted: () =>
				!this.collabGuest && !this.viewSession.isStreaming && this.viewSession.hasAbortedToolCallTail,
			retryKey: () => this.keybindings.keysFor("app.retry")[0] ?? "f5",
		});
		this.hud.status.onInterrupt = () => this.interruptFromPointer();
		const host = this;
		const obfuscator = () => localObfuscator(this.viewSession);
		this.#messageEnv = {
			expanded: () => this.#display.toolOutputExpanded(),
			activityVisible: () => this.#display.toolActivity() !== "hidden",
			advisorCollapsedLines: () => cfgDisplayAdvisorCollapsedLines.get(this.settings),
			renderer: customType => this.viewSession.extensionRunner?.getMessageRenderer(customType),
			onRenderError: (customType, error) =>
				logger.warn("Extension message renderer failed", { customType, error: String(error) }),
			imageLinks: (_message, images) => imageLinksForMessage(images, this.viewSession.sessionManager),
			audioFile: source => resolveSessionMediaPath(source, this.viewSession.sessionManager),
			showImages: this.#display.showImages,
			obfuscator,
			skillPath: name => this.skillCommands.get(`skill:${name}`)?.filePath,
			actions: () => true,
			hour12: this.shell.hour12,
			promptZones: promptZonesEnabled,
			magicKeywords: () => enabledMagicKeywords(this.settings),
			onUserAction: (act, prompt) => this.#onPromptAction(act, prompt),
			get fleet() {
				return host.#fleet;
			},
			get tangents() {
				return host.#tangents.view;
			},
		};
		this.#presenter = new TranscriptPresenter({
			shell: this.shell,
			get viewSession() {
				return host.viewSession;
			},
			get fleet() {
				return host.#fleet;
			},
			display: this.#display,
			pendingShellRuns: this.#frame.pendingShellRuns,
			linkTargets: () => getAssistantMessageLinkTargets(this),
			obfuscator,
			openSpotlight: (spotlight, reduced) => void this.#showSpotlightSheet(spotlight, reduced),
			onAssistantAction: (act, message, copyText) => this.#onTranscriptAction(act, message, copyText),
			messages: this.#messageEnv,
		});
		// Transcript images without a file of their own link to a blob copy of their bytes.
		this.#disposeImageBlobWriter = setImageBlobWriter((data, options) =>
			this.viewSession.sessionManager.putBlobSync(data, options),
		);
		this.#disposeInlineImageLimits = followInlineImageLimits(() => this.shell.size().rows);
		this.#tray = new TrayFeed(
			{
				input: () => {
					// A collab guest's registry mirrors the host's session: every agent in it is the session's.
					const root = this.collabGuest ? undefined : this.sessionManager.getSessionFile();
					return collectTrayInput({
						observers: this.#observerRegistry,
						refs: getRunningSubagentBadgeRegistry(this.collabGuest, AgentRegistry.global())
							.list()
							.filter(ref => isSessionTreeRef(ref, root)),
						manager: this.session.asyncJobManager,
						snapshot: () => this.session.getAsyncJobSnapshot({ recentLimit: Number.POSITIVE_INFINITY }),
						irc: IrcBus.existing(),
						showAgents: cfgDisplayPinnedAgents.get(this.settings) !== "off",
						canFocus: this.collabGuest === undefined,
						canSwitchModel: id => this.#trayModelSession(id) !== undefined,
						reviving: this.#trayReviving,
					});
				},
				main: () => this.#trayMain.state(id => runsInlineAgent(this.#observerRegistry.getSessions(), id)),
				focusAgent: id => {
					this.focusAgentSession(id).catch((error: unknown) => this.showError(errorMessage(error)));
				},
				showAgentHub: () => this.showAgentHub(),
				showJobsSheet: selected => this.showJobsSheet(selected),
				sheetJobs: () => new Set(this.#jobsSheetSessions().flatMap(session => this.#sheetJobIds(session))),
				steer: ids => this.#steerAgents(ids),
				switchModel: ids => {
					const targets = ids.flatMap(id => {
						const session = this.#trayModelSession(id);
						return session ? [{ id, session }] : [];
					});
					this.#selectorController.showAgentModelPicker(targets);
				},
				stopTurn: id => this.#stopTrayTurn(id),
				killAgent: id => this.#killTrayAgent(id),
				retryAgent: (id, why) => this.#retryTrayAgent(id, why),
				retryJob: id => this.#retryTrayJob(id),
				cancelJob: id => {
					this.session.cancelAsyncJob(id);
				},
				openThread: ref => {
					this.#fleet.open(ref);
				},
				canOpenThread: ref => this.#fleet.canOpen(ref),
				showTape: open => this.#showTapeSheet(open),
			},
			this.hud.tray,
		);
		this.#eventBusUnsubscribers.push(() => {
			this.#releaseTray();
			this.#tray.dispose();
		});
		this.hud.pills.onOpenAgents = () => this.showAgentHub();
		this.hud.pills.onOpenJobs = () => this.showJobsSheet();
		this.hud.jobs.onOpen = id => this.showJobsSheet(id);
		this.hud.jobs.onCancel = id => this.session.cancelAsyncJob(id);
		this.hud.subagents.onFocus = id => this.#focusSubagentFromHud(id);
		this.hud.subagents.onToggle = () => this.#togglePinnedHudExpanded();
		this.hud.queue.onEdit = () => this.handleDequeue();

		this.#display.toolActivity.set(cfgDisplayToolActivity.get(settings));
		this.#display.proseOnlyThinking.set(cfgProseOnlyThinking.get(settings));
		this.#display.expandThinkingBlocks.set(cfgExpandThinkingBlocks.get(settings));
		this.#syncTranscriptDisplaySettings();
		this.#applyAutoGraphSetting();

		const composer = this.composer;
		// Enter waits for init: a submission before the pipeline exists would clear the draft into nowhere.
		if (!this.isInitialized) composer.setDisableSubmit(true);
		this.#wordCompletion.setMethod(cfgSpellingAutocomplete.get(this.settings));
		composer.setWordCompletion(this.#wordCompletion);
		this.#syncEditorMaxHeight();
		this.#effect(() => {
			const { rows } = this.shell.size();
			this.shell.native();
			// Tern lays figures out itself: its rasters keep their full size.
			const figureRows = nativeRendering() ? undefined : computeFigureMaxRows(rows);
			untrack(() => {
				this.#display.figureRows.set(figureRows);
				this.#syncEditorMaxHeight();
				this.hud.todo.compact.set(rows < TODO_COMPACT_ROWS);
				this.hud.deferred.maxRows.set(deferredMaxRows(rows));
			});
		});
		// A chip appearing or leaving changes the terminal attachment band's height: re-reserve the editor's rows.
		this.#effect(() => {
			this.composer.chipsBandRows();
			untrack(() => this.#syncEditorMaxHeight());
		});
		try {
			this.historyStorage = HistoryStorage.open();
			const storage = this.historyStorage;
			composer.setHistory(
				storage.getRecent(100).map(entry => entry.prompt),
				text => {
					storage.add(text, getProjectDir()).catch(error => {
						logger.error("HistoryStorage add failed", { error: String(error) });
					});
				},
			);
			storage.setSessionResolver(() => this.sessionManager.getSessionId());
			storage.setAddListener(syncTextPrediction);
			storage.setErrorListener(() => {
				this.showWarning("Prompt history could not be saved; this prompt may be unavailable after restart.");
			});
		} catch (error) {
			logger.warn("History storage unavailable", { error: String(error) });
		}

		this.#pendingSlashCommands = this.#buildPendingSlashCommands();

		this.#uiHelpers = new UiHelpers(this);
		this.#btwController = new BtwController(this);
		this.#tanCommandController = new TanCommandController(this);
		this.#omfgController = new OmfgController(this);
		this.#cleanseController = new CleanseCommandController(this);
		this.#extensionUiController = new ExtensionUiController(this);
		this.#eventController = new EventController(this);
		this.#commandController = new CommandController(this);
		this.#todoCommandController = new TodoCommandController(this);
		this.#liveCommandController = new LiveCommandController(this);
		this.#selectorController = new SelectorController(this);
		this.#focusController = new SessionFocusController(this);
		// Through the setter: the blocks read the synced signal, and its effective value needs the view session.
		this.hideThinkingBlock = cfgHideThinkingBlock.get(settings);
		this.#inputController = new InputController(this);
		this.collabController = new CollabController(this);
		this.session.setPromptDropped?.(prompt => this.restoreDroppedPrompt(prompt));
		this.#observerRegistry = new SessionObserverRegistry();
		this.session.attachSubagentObservers(this.#observerRegistry);
		const observers = this.#observerRegistry;
		this.#fleet = new FleetThreads({
			items: this.hud.tray.items,
			fleetJobs: this.hud.tray.jobs,
			observers: {
				getSession: id => observers.getSession(id),
				onChange: listener => observers.onChange(() => listener()),
			},
			jobs: () => this.session.asyncJobManager,
			transcript: this.shell.transcript.shownBlocks,
			toolCall: block => {
				const entry = this.#presenter.transcriptEntry(block);
				return entry?.kind === "tool" ? entry.tool.call : undefined;
			},
			receipts: () => this.drawsFleetReceipts(),
			record: row => this.#recordFleetRow(row),
			openableMentions: (refs, canOpenThread) => this.#tray.openableMentions(refs, canOpenThread),
			act: (act, ref) => this.#tray.act(act, ref),
			isTangent: id => this.#tangents.knows(id),
			now: () => Date.now(),
		});
		this.#eventBusUnsubscribers.push(() => this.#fleet.dispose());
		this.#tangents = new TangentFeed(
			{
				jobs: () => this.session.asyncJobManager,
				observers,
				revive: id => AgentLifecycleManager.global().ensureLive(id),
				send: (id, text, images, richText) => this.sendToAgent(id, text, images, richText),
				open: id => void this.focusAgentSession(id),
				cancelJob: id => this.session.cancelAsyncJob(id),
				trayAct: (act, id) => this.#tray.act(act, id),
				record: details =>
					this.#recordFleetRow({ customType: TAN_RESULT_MESSAGE_TYPE, content: details.work, details }),
				copy: text =>
					void copyToClipboard(replaceTabs(text).trim()).then(
						() => this.showStatus("Copied the tangent's report to clipboard", feedback.receipt),
						(error: unknown) => this.showError(error instanceof Error ? error.message : String(error)),
					),
			},
			this.hud.tangents,
		);
		this.#eventBusUnsubscribers.push(() => this.#tangents.dispose());
		// A draft that starts with an agent's mention shows (and goes to) that agent.
		this.composer.setAddressee(id => (this.isAddressable(id) ? this.#fleet.addressee(id) : undefined));
		this.#effect(() => this.composer.setPlaceholder(this.#composerHint()));
		this.#effect(() => this.composer.setNativePlaceholder(this.#nativeComposerPlaceholder()));
		// A `/btw` note or a draft skipping the waiting ask changes the composer's role and chip.
		this.#effect(() => {
			this.#btwController.isFocused();
			this.#tangents.focused();
			this.#extensionUiController.composerAsk();
			untrack(() => this.syncComposerState());
		});
		// Idle, the status row keeps the working row's trailer; the status facts follow renames, pins and events.
		// Also tracks cache-expiry / idle-timeout edges so a pending cold-resume compaction chip appears on time.
		this.#effect(() => {
			this.statusLine.facts();
			const working = this.hud.status.row()?.kind === "working";
			const trailer = working ? undefined : untrack(() => this.#workingRowTrailer());
			untrack(() => {
				this.hud.status.idleTrailer.set(trailer);
				this.syncComposerState();
			});
		});
		this.composer.setPredictions({
			choices: () => this.#eventController.composerPrediction.choices,
			shown: () => this.#eventController.composerPrediction.shown(),
			accepted: rank => this.#eventController.composerPrediction.accepted(rank),
		});
		// Reads the viewed session through the focus controller: after every controller exists.
		this.#attachStatusLine();
		const syncDictation = (enabled: boolean): void =>
			this.#frame.dictation.set(enabled ? (this.#sttController?.state ?? "idle") : undefined);
		syncDictation(cfgSttEnabled.get(settings));
		this.#eventBusUnsubscribers.push(cfgSttEnabled.listen(settings, syncDictation));
	}

	#attachStatusLine(): void {
		const showRate = signal(cfgComposerTokenRate.get(settings));
		this.#eventBusUnsubscribers.push(cfgComposerTokenRate.listen(settings, on => showRate.set(on)));
		const showProviderIcon = signal(cfgComposerProviderIcon.get(settings));
		this.#eventBusUnsubscribers.push(cfgComposerProviderIcon.listen(settings, on => showProviderIcon.set(on)));
		const bar = signal(cfgComposerBar.get(settings));
		this.#eventBusUnsubscribers.push(cfgComposerBar.listen(settings, items => bar.set(items)));
		const showUsage = () => void this.handleUsageCommand();
		let choices: { session: AgentViewSession; model?: Model; levels: readonly string[] } | undefined;
		this.#frame.setStatusLine(this.statusLine, {
			effortLevels: () => {
				// Status facts update every token. Only a new model or viewed session changes the menu.
				this.statusLine.facts();
				const session = this.viewSession;
				const model = session.model;
				if (choices?.session !== session || choices.model !== model) {
					choices = { session, model, levels: session.getAvailableEffortSelectors() };
				}
				return choices.levels;
			},
			actions: {
				"status.model": () => this.showModelSelector({ temporaryOnly: true }),
				"status.context": () => void this.handleContextCommand(),
				"status.git": () => this.showGitUi(),
				"status.cost": showUsage,
				"status.usage": showUsage,
				"status.cache": () => void this.handleSessionCommand(),
				"status.path": () => openPath(this.sessionManager.getCwd()),
				"status.tree": () => void this.showTreeSelector(),
				"thinking.cycle": () => this.#inputController.cycleThinkingFromComposer(),
				"thinking.set": value => this.#inputController.setThinkingFromComposer(value),
				"session.move": dir => void this.handleMoveCommand(dir),
				"dictation.toggle": () => void this.#toggleComposerDictation(),
			},
			rate: () => (showRate() ? this.statusLine.composerRate() : undefined),
			providerIcon: showProviderIcon,
			bar,
		});
	}

	/**
	 * Cache the status bar a fresh session here starts with, for the next launch's first frame. Written once per
	 * launch from persisted config: prepaint runs only for launches without model flags, so `--model` overrides,
	 * session-only switches and a focused agent's facts stay out of it.
	 */
	#predictStatusForNextLaunch(): void {
		const cache = sharedStartupCache();
		if (!cache) return;
		const roles = {
			getModelRole: (role: string) =>
				this.settings.getProjectModelRole(role) ?? this.settings.getGlobalModelRole(role),
		};
		const role = resolveModelRoleValue(roles.getModelRole("default"), this.session.modelRegistry.getAvailable(), {
			settings: this.settings,
			roleLookup: roles,
		});
		const model = role.model;
		// Without a resolvable default the next launch picks a fallback: keep the previous prediction.
		if (!model) return;
		const project = getProjectDir();
		// A fresh session's occupancy (system prompt and tools); a resumed one keeps the last fresh reading.
		const tokens =
			this.session.messages.length === 0
				? this.session.getContextUsage()?.tokens
				: cache.read(project).status?.facts.context.tokens;
		if (tokens === undefined) return;
		const contextWindow = model.contextWindow ?? 0;
		const thinking = newSessionThinkingLevel(
			model,
			role.explicitThinkingLevel ? role.thinkingLevel : undefined,
			parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(this.settings)),
		);
		const thinkingLevel = resolveConfiguredThinkingLevel(model, thinking);
		const fastTier = this.session.configuredFastTier(model);
		const autoCompact = this.session.autoCompactionEnabled;
		const compaction = autoCompact
			? statusLineHost.computeCompactionBoundaries(this.session, contextWindow, model)
			: null;
		const profile = getActiveProfile();
		cache.writeStatus(
			project,
			{
				settings: statusLineHost.getSettings(),
				facts: {
					model: statusModel(model),
					...(thinkingLevel ? { thinkingLevel } : {}),
					...(thinking === AUTO_THINKING ? { autoThinking: true } : {}),
					...(fastTier ? { fastTier } : {}),
					...(compaction ? { compaction } : {}),
					...(profile ? { profile } : {}),
					usingSubscription: this.session.modelRegistry.isUsingSubscription(model),
					autoCompact,
					context: {
						tokens,
						window: contextWindow,
						percent: contextWindow > 0 ? (tokens / contextWindow) * 100 : null,
					},
				},
			},
			// A project-scoped default must not become every other folder's first frame.
			{ local: this.settings.getProjectModelRole("default") !== undefined },
		);
	}

	/** Run `fn` as an effect owned by this mode (disposed at stop). */
	#effect(fn: () => void): void {
		createRoot(dispose => {
			effect(fn);
			this.#eventBusUnsubscribers.push(dispose);
		});
	}

	async #startShell(clearHistory: boolean): Promise<void> {
		await this.#frame.start({ clearHistory, resizeScrollback: cfgTuiResizeScrollback.get(this.settings) });
	}

	/** The terminal renderer's presented frames, for `/record` and the live stream (none natively). */
	#frameSource(): StreamFrameSource {
		return {
			size: () => untrack(this.shell.size),
			onFrame: listener => this.shell.host?.onFrame(listener) ?? (() => {}),
			current: () => this.#lastFrame,
		};
	}

	#syncFrameSettings(): void {
		this.#frame.frameInterval.set(1000 / cfgTuiMaxFps.get(this.settings));
		const motion = cfgMotionResolved.get(this.settings);
		this.#frame.spinnerInterval.set(motion.spinnerInterval);
		this.#frame.reduceMotion.set(!motion.effects);
		this.#frame.screen.set(cfgTuiScreen.get(this.settings));
		this.#frame.copyOnSelect.set(cfgTuiCopyOnSelect.get(this.settings));
		this.#frame.wheelLines.set(cfgTuiWheelLines.get(this.settings));
		this.#frame.scrollbar.set(cfgTuiScrollbar.get(this.settings));
		this.#frame.exitTranscript.set(cfgTuiExitTranscript.get(this.settings));
		this.#frame.fullscreenMouse.set(cfgTuiFullscreenMouse.get(this.settings));
		const hyperlinks = cfgTuiHyperlinks.get(this.settings);
		this.#frame.hyperlinks.set(hyperlinks === "off" ? false : hyperlinks === "always" ? true : undefined);
		this.#frame.textSizing.set(cfgTuiTextSizing.get(this.settings));
	}

	/** Follow the started host: terminal appearance, mouse, link routing, the tray, frame settings. */
	#bindShellHost(): void {
		this.#eventBusUnsubscribers.push(cfgTuiMaxFps.listen(this.settings, () => this.#syncFrameSettings()));
		this.shell.transcript.onSelect = href => this.#onTranscriptSelect(href);
		// Fleet buttons (an unfolded agent's, a job thread's, a receipt's, a wait tile) act on their item.
		this.shell.transcript.onAction = (act, value) => {
			if (act.startsWith(SUBAGENT_FOCUS_ACT)) void this.focusAgentSession(act.slice(SUBAGENT_FOCUS_ACT.length));
			else this.#onFleetAction(act, value);
		};
		const host = this.shell.host;
		if (!host) return;
		host.driver.images.setBudget(cfgTuiMaxInlineImages.get(this.settings));
		const updateFigureCell = (): void => {
			const caps = host.driver.capabilities;
			const next = caps.images ? layoutCell(caps.cell ?? DEFAULT_FIGURE_CELL, caps.cellAspect) : undefined;
			const current = this.#display.figureCell.peek();
			if (current?.w !== next?.w || current?.h !== next?.h) this.#display.figureCell.set(next);
		};
		updateFigureCell();
		// A confirmed Glyph Protocol handshake upgrades the unconfigured `unicode` preset to `nerd` for this
		// session only (the setting travels to terminals where it would show tofu).
		const upgradeGlyphs = (): void => {
			if (
				!host.driver.capabilities.glyphs ||
				cfgSymbolPreset.provenance(settings) !== "default" ||
				currentTheme().symbols.preset !== "unicode"
			)
				return;
			void setSymbolPreset("nerd");
		};
		upgradeGlyphs();
		this.#eventBusUnsubscribers.push(
			host.driver.onCapabilities(upgradeGlyphs),
			host.driver.onCapabilities(updateFigureCell),
			followTerminal(host.driver),
			host.onFrame(frame => (this.#lastFrame = frame)),
		);
		// A palette change Ctrl+L's appearance query reveals recolors the replayed history too.
		this.#effect(() => {
			currentTheme();
			if (Date.now() > this.#appearanceRefreshDeadline) return;
			this.#appearanceRefreshDeadline = 0;
			untrack(() => this.shell.host?.replayHistory());
		});
		this.shell.setInlineMouse(this.#mouseCapture ? "any" : "off");
		// Tern routes link clicks back once it lists `links`: follow it as it comes and goes.
		this.#effect(() => {
			this.shell.native();
			this.shell.host?.feature("links");
			untrack(() => this.syncExtensionLinks());
		});
		// Tern draws the tray itself, and drops `tray` from its features while it cannot (its Agents tray
		// turned off, a Tern too old for the tray attached): follow it as it comes and goes, so cards that
		// settled meanwhile are rebuilt when it is back.
		this.#effect(() => {
			this.#trayShown();
			untrack(() => this.#syncTrayHost());
		});
		// A Tern that predates the job lines (or has such a window attached) leaves `jobs` out of its features.
		this.#effect(() => {
			this.hud.jobs.hosted.set(!this.shell.native() || this.shell.host?.feature("jobs") === true);
		});
		// Tern reads and shows this session's checkout itself: nothing to read here while it does.
		this.#effect(() => {
			const homed = this.shell.native() && this.shell.host?.checkoutShown() === true;
			untrack(() => this.statusLine.setCheckoutHomed(homed));
		});
		this.#probeProgramStatus();
	}

	/** Ask whether the terminal keeps OSC 7501 program-status records; multiplexer panes are not asked (they leak replies). */
	#probeProgramStatus(): void {
		const driver = this.shell.host?.driver;
		if (!driver || insideMultiplexer(Bun.env)) return;
		const stop = this.interceptInput(event => {
			if (event.type !== "osc" || !event.raw.startsWith("\x1b]7501;")) return false;
			stop();
			const fields = /^\x1b\]7501;\?((?::[^\x07\x1b]*)?)(?:\x07|\x1b\\)$/u.exec(event.raw)?.[1];
			if (fields === undefined) return true;
			let states: string[] | undefined;
			for (const pair of fields.split(":")) {
				const eq = pair.indexOf("=");
				if (eq !== -1 && pair.slice(0, eq).trim() === "states")
					states = pair
						.slice(eq + 1)
						.split(",")
						.map(state => state.trim());
			}
			setProgramStatusSupported(states === undefined || (states.includes("working") && states.includes("blocked")));
			return true;
		});
		this.#eventBusUnsubscribers.push(stop);
		driver.writeRaw("\x1b]7501;?\x1b\\");
	}

	#onTranscriptAction(act: string, message: AssistantMessage | undefined, copyText?: string): void {
		switch (act) {
			case "retry":
				void this.#inputController.handleRetry();
				return;
			case "switch-model":
				this.showModelSelector({ temporaryOnly: true });
				return;
			case "copy-answer":
			case "copy-error":
			case "copy-request":
				if (copyText) void this.#copyToClipboardWithStatus(copyText);
				return;
			case "restart-request":
				this.#inputController.restartRequest();
				return;
			case "open-raw-stream":
				void this.#openRawStream();
				return;
			case "edit-turn":
			case "retry-turn":
			case "rewind-turn":
			case "fork-turn":
				if (!message) return;
				void this.#selectorController.runTurnAction(act.slice(0, -"-turn".length) as TurnAct, {
					role: "assistant",
					at: message.timestamp,
				});
				return;
		}
	}

	#onPromptAction(act: string, prompt: SentPrompt): void {
		switch (act) {
			case "copy-message":
				void this.#inputController.copyRichText(prompt.richText, prompt.images).then(
					() => this.showStatus("Copied to clipboard", feedback.receipt),
					(error: unknown) => this.showWarning(`Copy failed: ${errorMessage(error)}`),
				);
				return;
			case "edit-turn":
			case "retry-turn":
			case "rewind-turn":
			case "fork-turn":
				void this.#selectorController.runTurnAction(
					act.slice(0, -"-turn".length) as TurnAct,
					{ role: "user", at: prompt.timestamp },
					this.#pendingSubmittedInput,
				);
		}
	}

	#focusSubagentFromHud(id: string): void {
		if (id === this.focusedAgentId) {
			// Reaffirming the current view is still the user's latest click.
			this.invalidatePendingFocus();
			return;
		}
		this.focusAgentSession(id).catch((error: unknown) => this.showWarning(errorMessage(error)));
	}

	#togglePinnedHudExpanded(): void {
		const expanded = this.#pinnedHudOverride ?? cfgDisplayPinnedAgents.get(this.settings) === "full";
		this.#pinnedHudOverride = !expanded;
		this.#renderSubagentList();
	}

	#handleJudgmentBatchProgress(progress: JudgmentBatchProgress): void {
		const judgments = this.hud.progress.judgments;
		const pendingClear = this.#judgmentBatchProgressClearTimers.get(progress.id);
		if (pendingClear) {
			clearTimeout(pendingClear);
			this.#judgmentBatchProgressClearTimers.delete(progress.id);
		}
		judgments.update(progress);
		if (!progress.running) {
			const timer = setTimeout(() => {
				this.#judgmentBatchProgressClearTimers.delete(progress.id);
				judgments.delete(progress.id);
			}, JUDGMENT_BATCH_PROGRESS_RETAIN_MS);
			timer.unref?.();
			this.#judgmentBatchProgressClearTimers.set(progress.id, timer);
		}
	}

	#clearJudgmentBatchProgress(): void {
		for (const timer of this.#judgmentBatchProgressClearTimers.values()) clearTimeout(timer);
		this.#judgmentBatchProgressClearTimers.clear();
		this.hud.progress.judgments.clear();
	}

	#handleMcpConnectionStatusEvent(event: McpConnectionStatusEvent): void {
		if (cfgStartupQuiet.get(this.settings)) return;
		const status = this.#mcpStatus;
		if (event.type === "connecting") {
			status.clear();
			for (const serverName of event.serverNames) status.set(serverName, "pending");
		} else if (event.type === "failed") {
			status.set(event.serverName, {
				serverName: event.serverName,
				error: event.error,
				sourcePath: event.sourcePath,
			});
		} else if (event.type === "disconnected") {
			status.delete(event.serverName);
		} else {
			status.set(event.serverName, event.type === "connected" ? "connected" : "pending");
		}
		const entries = [...status];
		const named = (state: "pending" | "connected"): string[] =>
			entries.filter(([, value]) => value === state).map(([serverName]) => serverName);
		const message = formatMCPConnectionStatusMessage({
			pendingServers: named("pending"),
			connectedServers: named("connected"),
			failedServers: entries.flatMap(([, value]) => (typeof value === "object" ? [value] : [])),
		});
		if (message) {
			this.showStatus(message, { key: "mcp-status" });
		} else if (this.#uiHelpers.clearKeyedStatus("mcp-status") === "retired") {
			this.showStatus("MCP connections cancelled.", { kind: "state", key: "mcp-status" });
		}
	}

	playWelcomeIntro(): void {
		this.#frame.playWelcomeIntro();
	}

	async init(options: InteractiveModeInitOptions = {}): Promise<void> {
		if (this.isInitialized) return;
		// Picker and composer marks show this session's models.yml icons, not another registry's.
		showProviderIconsFrom(this.session.modelRegistry.modelsConfigPath());
		if (options.suppressWelcomeIntro) this.#frame.welcome.skipIntro();
		this.#idleMaintenanceActivity.scheduledTurn = target =>
			target === this.session &&
			(this.#goalContinuationTimer !== undefined ||
				this.#pendingGoalContinuationTurns > 0 ||
				this.#loopAutoSubmitTimer !== undefined ||
				this.#pendingLoopIterations > 0);
		this.#idleMaintenanceActivity.presentRecap = recap => this.#eventController.presentIdleRecap(recap);
		this.syncIdleMaintenanceView();

		// A previous stop left the old lifetime aborted; queued approvals must prompt on a live signal.
		this.#dialogLifetime.abort();
		this.#dialogLifetime = new AbortController();

		this.keybindings = logger.time("InteractiveMode.init:keybindings", () => KeybindingsManager.create());
		// Before first paint, so hints the user already learned never flash on.
		await logger.time("InteractiveMode.init:hintUsage", () => hintUsage.load());

		// Signals and uncaught exceptions share Ctrl+C's promise-memoized teardown: save the draft, dispose the
		// session (session_shutdown, async jobs, kernels) instead of orphaning processes (#4080).
		this.#signalTeardown = createSessionTeardown({
			getDraftText: () => richTextToPlainCopy(obfuscateRichText(this.composer.richText(), this.session.obfuscator)),
			beginDispose: () => {
				this.#closeAttempt?.abort();
				this.session.beginDispose();
				this.statusLine.dispose();
			},
			saveDraft: text => this.sessionManager.saveDraft(text),
			disposeSession: async reason => {
				await this.#btwController.dispose();
				await this.session.dispose({
					mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS,
					reason,
				});
			},
		});
		// Forward the postmortem reason so `session_exit` records the real trigger (this runs before the
		// session's own recorder: postmortem callbacks run in reverse registration order).
		this.#cleanupUnsubscribe = postmortem.register("session-teardown", reason => this.#signalTeardown!(reason));

		// Process-global consent gate (subagents resolve through it); `Settings.instance` persists the decision to disk.
		setAutoQaConsentHandler(
			grievance => this.session.waitForUser(() => this.#promptAutoQaConsent(grievance)),
			Settings.instance,
		);
		// cfg:// writes are confirmed here; this session's changes get the settings panel's side effects.
		setCfgApprovalHost({
			// A timed prompt settles on its own, so it stays agent time like a timed `ask`.
			approve: (request, options) =>
				askTimeoutMs(this.session.settings) === undefined
					? this.session.waitForUser(() => this.#promptCfgChange(request, options?.signal))
					: this.#promptCfgChange(request, options?.signal),
			applied: change => {
				if (change.settings !== this.session.settings) return;
				this.#selectorController.handleSettingChange(change.path, change.value);
			},
			persistentSettings: Settings.instance,
		});

		await logger.time(
			"InteractiveMode.init:slashCommands",
			this.refreshSlashCommandState.bind(this),
			getProjectDir(),
			this.session.slashCommands,
		);

		if (cfgStartupQuiet.get(settings)) this.#frame.hideWelcome();
		else this.#frame.showWelcome();
		this.#frame.welcome.version.set(this.#version);
		this.#syncHeaderExtras();
		this.syncComposerShape();
		this.#effect(() => this.composer.setFaint(this.#extensionUiController.askHoldsKeys()));

		this.#inputController.setupKeyHandlers();
		this.#inputController.setupEditorSubmitHandler();
		this.#frame.releaseStartupInput({ replay: true });
		if (this.#eventBus) {
			this.#observerRegistry.subscribeToEventBus(this.#eventBus, this.#subagentEventBus ?? this.#eventBus);
		}
		this.#observerRegistry.setMainSession(this.sessionManager.getSessionFile() ?? undefined);
		this.syncRunningSubagentBadge();
		this.#observerRegistry.onChange(() => this.#scheduleObserverUiSync());
		// Resuming from `/pause` repaints so elapsed markers catch up immediately.
		this.#eventBusUnsubscribers.push(
			agentPauseGate.onChange(() => {
				if (!cfgDisplaySubagentLivePreview.get(this.settings)) return;
				this.#renderSubagentList();
			}),
		);

		await logger.time("InteractiveMode.init:todos", () => this.#loadTodoList());

		this.#syncFrameSettings();
		if (!this.#ownsStartedUi) {
			await this.#startShell(options.clearInitialTerminalHistory === true);
			this.#ownsStartedUi = true;
			// The keys were wired before the terminal started: it takes enhanced paste now.
			this.#inputController.enableEnhancedPaste();
		}
		this.#bindShellHost();
		pushTerminalTitle();
		this.#ownsTerminalChrome = true;
		// The one path that releases the teardown latch: a late title write after shutdown cannot reach the parent tab.
		initTerminalTitleState();
		setTerminalTitleStateEnabled(cfgTuiTitleState.get(this.settings));
		setTerminalTitleSpinnerStyle(cfgTuiTitleSpinner.get(this.settings));
		setTerminalTitlePrefix(cfgTuiTitlePrefix.get(this.settings));
		setTerminalTitleSpinnerInterval(cfgMotionResolved.get(this.settings).titleSpinnerInterval);
		initProgramStatus({ startupRun: options.startupRun });
		setProgramStatusEnabled(cfgTerminalProgramStatus.get(this.settings));
		this.#probeProgramStatus();
		initProgramResume({
			sessionFile: () => (this.sessionManager.isSessionOnDisk() ? this.sessionManager.getSessionFile() : undefined),
			cwd: () => this.sessionManager.getCwd(),
		});
		setTerminalSessionSource({
			file: () => this.sessionManager.getSessionFile(),
			cwd: () => this.sessionManager.getCwd(),
		});
		setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
		this.#applyVimModeSetting();
		this.#syncVimStatus();
		void this.#syncSessionPinned();
		// Single side-effect point for title changes; registered before the init steps that can rename.
		this.#eventBusUnsubscribers.push(
			this.sessionManager.onPersistenceError(error => {
				const detail = truncateToWidth(
					replaceTabs(sanitizeText(error.message)).replace(/[\r\n]+/g, " "),
					TRUNCATE_LENGTHS.LINE,
				);
				this.showWarning(
					`Session persistence failed: ${detail}. Unsaved entries remain in memory; persistence will retry on the next entry.`,
				);
			}),
			this.sessionManager.onPersistenceNotice(notice => this.showWarning(formatPersistenceNotice(notice))),
			this.sessionManager.onSessionNameChanged(() => {
				setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
				this.#handleSessionAccentInputsChanged();
			}),
			// Fork and branch adopt a new session file without retitling.
			this.session.registerSessionChangeCallback(() => {
				reportTernSession();
				void this.#syncSessionPinned();
			}),
		);
		this.#syncEditorMaxHeight();
		this.isInitialized = true;

		const streamCwd = this.sessionManager.getCwd();
		this.#streamPublisher =
			(await StreamPublisher.connectLazy({
				cwd: streamCwd,
				sessionId: this.sessionManager.getSessionId(),
				title: path.basename(streamCwd),
				frames: this.#frameSource(),
				loadRedactor: () => StreamRedactor.load(streamCwd, cfgStreamRedactPatterns.get(this.settings)),
				onStatus: status => this.statusLine.setModes({ stream: status ?? undefined }),
				onChat: message => {
					const chat = truncateToWidth(
						replaceTabs(sanitizeText(`${message.name}: ${message.text}`)).replace(/[\r\n]+/g, " "),
						TRUNCATE_LENGTHS.LINE,
					);
					this.showStatus(chat);
				},
			})) ?? undefined;
		if (this.#streamPublisher) {
			// Only the newest `stream.redactPatterns` edit's load applies, however the async loads interleave.
			let redactorLoads = 0;
			this.#eventBusUnsubscribers.push(
				cfgStreamRedactPatterns.listen(this.settings, async patterns => {
					const load = ++redactorLoads;
					const redactor = await StreamRedactor.load(streamCwd, patterns);
					if (load === redactorLoads) this.#streamPublisher?.setRedactor(redactor);
				}),
			);
		}

		// Host before extension hooks run so a `session_start` dialog is retained for the first writer to join.
		if (options.autoStartCollab === true) this.collabController.autoStart();

		await logger.time("InteractiveMode.init:hooks", () => this.initHooksAndCustomTools());
		const extensionRunner = this.session.extensionRunner;
		if (extensionRunner) {
			const syncWidgets = () =>
				this.hud.widgets.setOwnerVisibility(owner => !extensionRunner.isExtensionSuspended(owner));
			syncWidgets();
			this.#eventBusUnsubscribers.push(
				extensionRunner.onSuspensionChange(() => {
					syncWidgets();
					this.registerExtensionShortcuts();
					this.#applyExtensionLinks();
					this.#redrawExtensionLinks();
					this.#syncTranscriptPresenters();
				}),
			);
		}
		this.#eventBusUnsubscribers.push(onTranscriptPresentersChanged(() => this.#syncTranscriptPresenters()));
		this.#applyTranscriptPresenters();

		this.session.setSessionBeforeSwitchReconciler?.(async () => {
			await this.#liveCommandController.stop();
			await this.#quiesceVibeForSessionSwitch();
		});
		this.session.setSessionSwitchReconciler?.(() => this.#reconcileModeFromSession({ preserveActiveGoal: true }));
		{
			// Readiness precedes the restored modes' broadcast: a `mode_changed` handler may act on them.
			using _hold = this.#holdModeChanges();
			await logger.time("InteractiveMode.init:reconcileMode", () => this.#reconcileModeFromSession());
			this.#modesRestored = true;
		}

		// Brand-new sessions (no context, no explicit mode) may start in plan mode. Not part of the switch
		// reconciler: plan-approval handoffs and loop resets must never be dragged back into plan mode.
		await this.#applyPlanModeDefault();

		// One-shot restore of the unsent draft; text typed during startup stays after it.
		try {
			const draft = await logger.time("InteractiveMode.init:draft", () => this.sessionManager.consumeDraft());
			if (draft) {
				const { composer } = this;
				composer.setRichText(
					[draft, composer.richText()],
					[...composer.pendingImages],
					[...composer.pendingImageLinks],
				);
				this.updateEditorBorderColor();
			}
		} catch (err) {
			logger.warn("Failed to restore session draft", { error: String(err) });
		}
		this.#eventController.composerPrediction.restore();

		this.#eventController.subscribeToAgent();

		this.#syncJobWidgetsListener();
		this.#eventBusUnsubscribers.push(() => {
			this.#jobWidgetsListener?.unsubscribe();
			this.#jobWidgetsListener = undefined;
			this.#jobSettleListener?.unsubscribe();
			this.#jobSettleListener = undefined;
			this.#jobLinesListener?.unsubscribe();
			this.#jobLinesListener = undefined;
			clearTimeout(this.#jobLinesSyncTimer);
			this.#jobLinesSyncTimer = undefined;
		});

		this.#eventBusUnsubscribers.push(this.#runScheduledPrompts());

		this.#eventBusUnsubscribers.push(
			// A run opens once (its loops each emit `agent_start`): a /btw topic left by a run a transition
			// abandoned without `agent_end` must not carry into this one.
			this.session.subscribeRunState(state => {
				if (state === "running") this.#btwController.beginWorkingRun();
			}),
			this.session.subscribe(event => {
				this.#followTrayMain(event);
				if (event.type === "model_changed") this.session.prewarmModelConnection();
				if (event.type === "config_warnings_changed") this.#syncHeaderExtras();
				if (event.type === "turn_end" && event.message.role === "assistant") {
					const hasToolCalls =
						event.toolResults.length > 0 || event.message.content.some(part => part.type === "toolCall");
					const hasText = event.message.content.some(part => part.type === "text" && part.text.trim().length > 0);
					this.#btwController.noteMainTurnEnd({
						hasToolCalls,
						hasText,
						aborted: event.message.stopReason === "aborted" || event.message.stopReason === "error",
					});
				}
				// A terminal provider failure is not a loop yield: resubmitting would only append turns.
				if (event.type === "agent_end") {
					const last = event.messages.findLast(message => message.role === "assistant");
					// The run closed: its /btw side topic hands back what it has not judged.
					if (!this.session.isRunActive)
						// A stop or a provider failure gives its unjudged messages back, rather than sending them
						// into the same failure.
						this.#btwController.endWorkingSpan(
							last?.stopReason === "aborted" || last?.stopReason === "error" ? "stopped" : "finished",
						);
					if (last?.stopReason === "error" && this.loopModeEnabled && this.loopPrompt) {
						this.pauseLoop();
					} else if (this.onInputCallback) {
						this.#scheduleLoopAutoSubmit();
					}
				}
				void this.#handleGoalSessionEvent(event);
			}),
			cfgLiveUiSettings.listen(this.settings, (next, previous) => this.#applyUiSettingChanges(next, previous)),
			cfgModelRoles.listen(this.settings, () => this.#reapplyPlanModeModelOnRoleChange()),
			this.session.subscribeTutorCourse(course => this.#onTutorCourseChanged(course)),
			this.session.subscribeCommandMetadataChanged(() => {
				this.#pendingSlashCommands = this.#buildPendingSlashCommands();
				this.#rebuildSlashCommandAutocomplete(this.sessionManager.getCwd());
			}),
			onThemeChange(change => {
				this.composer.relabel();
				this.#refreshSlashCommandIcons();
				this.statusLine.refresh();
				this.updateEditorBorderColor();
				this.#warnThemeLoadError();
				// A committed theme swap replays history (not previews, not multiplexer panes).
				const replay = !change.ephemeral && !insideMultiplexer(Bun.env);
				// The header carries theme colors as text; a retired header block is only rebuilt with the replay.
				if (replay || !this.#headerBlocks.some(block => this.shell.transcript.retired(block)))
					this.#syncHeaderExtras();
				if (replay) this.shell.host?.replayHistory();
			}),
		);
		// These toggles rebuild the system prompt without an event: repaint the context figure behind the rebuild.
		const repaintAfterPromptRebuild = (): void =>
			queueMicrotask(() => {
				void this.session.runToolRegistryMutation(async () => {}).then(() => this.statusLine.refresh());
			});
		for (const cfg of [cfgComputerEnabled, cfgRatchetEnabled, cfgArchiveEnabled, cfgCommitEnabled]) {
			this.#eventBusUnsubscribers.push(cfg.listen(this.settings, repaintAfterPromptRebuild));
		}
		// The startup theme loaded before this listener existed.
		this.#warnThemeLoadError();
		// Config warnings and the symbol preset may have changed before their listeners existed.
		this.composer.relabel();
		this.#syncHeaderExtras();
		this.#refreshSlashCommandIcons();

		// Everything is wired: lift the bootstrap submit gate set in the constructor.
		this.composer.setDisableSubmit(false);
		this.#idleMaintenanceActivity.ready = true;
		if (!options.suppressWelcomeIntro) this.playWelcomeIntro();
		this.syncIdleMaintenanceView();
		this.syncComposerState();
		this.#scheduleStartupBackground(options.startupBackgroundWork);
	}

	#scheduleStartupBackground(work: (() => void) | undefined): void {
		this.#cancelStartupBackground?.();
		let lastInput = performance.now();
		const deadline = lastInput + STARTUP_BACKGROUND_MAX_DELAY_MS;
		const releaseInput = this.interceptInput(event => {
			if (event.type === "paste" || (event.type === "key" && event.key.kind !== "release")) {
				lastInput = performance.now();
			}
			return false;
		});
		let timer: NodeJS.Timeout;
		const cancel = () => {
			clearTimeout(timer);
			releaseInput();
			this.#cancelStartupBackground = undefined;
		};
		const run = (): void => {
			// Give pending input and its redraw priority, without starving discovery while typing.
			const remaining = Math.min(lastInput + STARTUP_BACKGROUND_QUIET_MS, deadline) - performance.now();
			if (remaining > 1) {
				timer = setTimeout(run, remaining).unref();
				return;
			}
			cancel();
			if (this.session.isDisposed) return;
			this.statusLine.finishStartup();
			this.#predictStatusForNextLaunch();
			work?.();
			this.composer.warmAutocomplete();
			this.session.prewarmModelConnection();
			if (!$env.PI_NO_TITLE && !this.sessionManager.getSessionName()) this.#inputController.prewarmTinyTitleModel();
			this.#selectorController
				.warmModelPicker(this.#dialogLifetime.signal)
				.catch(error => logger.warn("Model picker prewarm failed", { error: String(error) }));
		};
		this.#cancelStartupBackground = cancel;
		timer = setTimeout(run, STARTUP_BACKGROUND_QUIET_MS).unref();
	}

	/** Picker icons follow the symbol preset; a preset switch rebuilds the picker. */
	#refreshSlashCommandIcons(): void {
		if (currentTheme().symbols.preset === this.#slashIconPreset) return;
		this.#rebuildSlashCommandAutocomplete(this.sessionManager.getCwd());
	}

	/** Builtin, extension, custom, and `/skill:<name>` commands derived from live session state. */
	#buildPendingSlashCommands(): SlashCommand[] {
		this.#slashIconPreset = currentTheme().symbols.preset;
		const builtinCommands: SlashCommand[] = buildTuiBuiltinSlashCommands(
			{ ctx: this },
			(name, argument) => void this.#inputController.runInlineBuiltin(name, argument),
		).map(cmd => ({
			...cmd,
			...slashIconFields(cmd.icon ?? "action"),
		}));
		const hookCommands: SlashCommand[] = (
			this.session.extensionRunner?.getRegisteredCommands(BUILTIN_SLASH_COMMAND_RESERVED_NAMES) ?? []
		).map(cmd => ({
			name: cmd.name,
			description: cmd.description ?? "(hook command)",
			...slashIconFields("extension"),
			getArgumentCompletions: cmd.getArgumentCompletions,
		}));
		const customCommands: SlashCommand[] = this.session.customCommands.map(loaded => {
			const complete = loaded.command.getArgumentCompletions?.bind(loaded.command);
			return {
				name: loaded.command.name,
				description: `${loaded.command.description} (${loaded.source})`,
				...slashIconFields(loaded.path.startsWith("mcp:") ? "mcp" : "prompt"),
				getArgumentCompletions: complete && (prefix => complete(prefix, this.sessionManager.getCwd())),
			};
		});
		this.skillCommands.clear();
		const skillCommandList: SlashCommand[] = [];
		if (this.session.skillsSettings?.enableSkillCommands !== false) {
			const icon = slashIconFields("skill");
			for (const skill of this.session.skills) {
				const name = `skill:${skill.name}`;
				this.skillCommands.set(name, skill);
				skillCommandList.push({ name, description: skill.description, ...icon });
			}
		}
		return [...builtinCommands, ...hookCommands, ...customCommands, ...skillCommandList];
	}

	/** Reload session skills; the session's command-metadata notification rebuilds the picker. */
	async refreshSkillState(): Promise<void> {
		await this.session.refreshSkills();
	}

	/** Reload slash commands and autocomplete for `cwd`; `preloaded` reuses discovery the session already ran. */
	async refreshSlashCommandState(cwd?: string, preloaded?: ReadonlyArray<FileSlashCommand>): Promise<void> {
		const basePath = cwd ?? this.sessionManager.getCwd();
		const fileCommands = preloaded
			? [...preloaded]
			: await loadSlashCommands({ cwd: basePath, extensionRoots: this.session.effectiveExtensionRoots });
		this.session.setSlashCommands(fileCommands);
		this.#pendingSlashCommands = this.#buildPendingSlashCommands();
		this.#rebuildSlashCommandAutocomplete(basePath);
	}

	/** Rebuild slash-command autocomplete from the pending commands, file commands and prompt templates. */
	#rebuildSlashCommandAutocomplete(basePath: string): void {
		if (currentTheme().symbols.preset !== this.#slashIconPreset)
			this.#pendingSlashCommands = this.#buildPendingSlashCommands();
		const fileCommands = this.session.slashCommands;
		this.fileSlashCommands = new Set(fileCommands.map(cmd => cmd.name));
		const promptIcon = slashIconFields("prompt");
		const fileSlashCommands: SlashCommand[] = fileCommands.map(cmd => {
			const argumentHint = cmd.argumentHint ? replaceTabs(cmd.argumentHint).replace(/[\r\n]+/g, " ") : undefined;
			return {
				name: cmd.name,
				description: cmd.description,
				...promptIcon,
				argumentHint,
				getInlineHint: argumentHint ? buildStaticInlineHint(argumentHint) : undefined,
			};
		});
		// Commands and aliases resolve before template expansion: skip templates any command token shadows.
		const commands = [...this.#pendingSlashCommands, ...fileSlashCommands];
		const reservedNames = new Set(commands.flatMap(command => [command.name, ...(command.aliases ?? [])]));
		const promptTemplateCommands: SlashCommand[] = this.session.promptTemplates
			.filter(template => !reservedNames.has(template.name))
			.map(template => ({ name: template.name, description: template.description, ...promptIcon }));
		this.#baseAutocompleteProvider = this.#inputController.createAutocompleteProvider(
			[...commands, ...promptTemplateCommands],
			basePath,
		);
		this.#applyAutocompleteProvider();
	}

	/** The built-in provider wrapped by each extension factory in order; a broken factory is skipped. */
	#applyAutocompleteProvider(): void {
		const base = this.#baseAutocompleteProvider;
		if (!base) return;
		let provider = base;
		for (const factory of this.#autocompleteProviderFactories) {
			try {
				const wrapped = factory(provider);
				if (
					wrapped &&
					typeof wrapped.getSuggestions === "function" &&
					typeof wrapped.applyCompletion === "function"
				) {
					provider = wrapped;
				} else {
					logger.warn("Extension autocomplete provider factory returned an invalid provider; skipping it");
				}
			} catch (error) {
				logger.warn("Extension autocomplete provider factory threw; skipping it", { error: String(error) });
			}
		}
		this.composer.setAutocomplete(provider);
	}

	/** Stack extension autocomplete behavior on top of the built-in editor provider (#4919). */
	addAutocompleteProvider(factory: AutocompleteProviderFactory): void {
		this.#autocompleteProviderFactories.push(factory);
		this.#applyAutocompleteProvider();
	}

	/**
	 * Re-point the process and every cwd-derived cache at `newCwd` (the SessionManager's cwd must already
	 * reflect it). `false` means nothing was committed; `options.onWarning` runs at most once.
	 */
	async applyCwdChange(newCwd: string, options: CwdChangeOptions): Promise<boolean> {
		const previousCwd = getProjectDir();
		const cannotChange = (error: unknown): false => {
			this.showError(`Cannot change working directory to ${newCwd}: ${errorMessage(error)}`);
			return false;
		};
		try {
			setProjectDir(newCwd);
		} catch (error) {
			return cannotChange(error);
		}
		const scopedSettings = isSettingsInitialized() ? settings : undefined;
		const rescope = async (cwd: string, restore: boolean): Promise<void> => {
			const warning = await rescopeSessionToCwd(this.session, scopedSettings, cwd, { restore });
			if (warning) options.onWarning(warning);
		};
		try {
			await rescope(newCwd, options.restore === true);
		} catch (error) {
			// Undo the whole transition so `false` reliably means nothing was committed.
			this.sessionManager.setCwdWithoutRelocation(previousCwd);
			try {
				setProjectDir(previousCwd);
				await rescope(previousCwd, true);
			} catch (restoreError) {
				const actual = this.sessionManager.getCwd();
				try {
					setProjectDir(actual);
					await rescope(actual, true);
				} catch {}
				this.showError(
					`Failed to switch to ${newCwd} (${errorMessage(error)}), and restoring the previous workspace failed: ${errorMessage(restoreError)}`,
				);
				throw new Error(
					`Failed to restore workspace after failed switch to ${newCwd}: ${errorMessage(restoreError)} (workspace may be inconsistent at ${actual})`,
				);
			}
			return cannotChange(error);
		}
		setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
		this.statusLine.invalidateVcs();
		return true;
	}

	async getUserInput(): Promise<SubmittedUserInput> {
		if (this.session.getGoalModeState()?.mode === "exiting") {
			await this.#exitGoalMode({ reason: "completed", silent: true });
		}
		const { promise, resolve } = Promise.withResolvers<SubmittedUserInput>();
		this.onInputCallback = input => {
			this.onInputCallback = undefined;
			resolve(input);
		};
		this.#scheduleLoopAutoSubmit();
		this.#scheduleGoalContinuation();

		return await promise;
	}

	#scheduleLoopAutoSubmit(): void {
		this.#cancelLoopAutoSubmit();
		if (!this.loopModeEnabled || !this.loopPrompt || this.#isShuttingDown) return;
		const prompt = this.loopPrompt;
		const loopAction = cfgLoopMode.get(settings);
		this.#deferLoopAutoSubmit(() => void this.#runLoopIteration(loopAction, prompt));
	}

	#deferLoopAutoSubmit(callback: () => void): void {
		// Brief delay so the user has a chance to press Esc between iterations.
		this.#loopAutoSubmitTimer = setTimeout(() => {
			this.#loopAutoSubmitTimer = undefined;
			try {
				if (!this.loopModeEnabled || !this.onInputCallback) return;
				callback();
			} finally {
				this.syncIdleMaintenanceView();
			}
		}, 800);
	}

	#cancelLoopAutoSubmit(): void {
		if (this.#loopAutoSubmitTimer) {
			clearTimeout(this.#loopAutoSubmitTimer);
			this.#loopAutoSubmitTimer = undefined;
			this.syncIdleMaintenanceView();
		}
	}

	/** Goal continuation may submit: an idle prompt with an active goal, no pending input and an empty composer. */
	#goalContinuationReady(): boolean {
		if (!this.onInputCallback || !this.goalModeEnabled || this.goalModePaused) return false;
		if (this.#pendingSubmittedInput) return false;
		if (this.#composerHasDraft()) return false;
		const state = this.session.getGoalModeState();
		return state?.enabled === true && state.goal.status === "active";
	}

	#scheduleGoalContinuation(): void {
		this.cancelGoalContinuation();
		if (this.loopModeEnabled || this.#isShuttingDown) return;
		if (!cfgGoalContinuationModes.get(this.session.settings).includes("interactive")) return;
		if (this.planModeEnabled || this.#goalSuppressNextContinuation) return;
		if (!this.#goalContinuationReady()) return;
		const prompt = this.session.goalRuntime.buildContinuationPrompt();
		if (!prompt) return;
		this.#goalContinuationTimer = setTimeout(() => {
			this.#goalContinuationTimer = undefined;
			try {
				// The timer can outlive the idle window (a turn started meanwhile would raise AgentBusyError):
				// drop this tick; the next `agent_end` reschedules.
				if (this.#isShuttingDown || this.#isAutoSubmitBlocked() || !this.#goalContinuationReady()) return;
				this.#pendingGoalContinuationTurns++;
				this.onInputCallback!(
					this.startPendingSubmission({ text: prompt, customType: "goal-continuation", display: false }),
				);
			} finally {
				this.syncIdleMaintenanceView();
			}
		}, 800);
	}

	cancelGoalContinuation(): void {
		if (this.#goalContinuationTimer) {
			clearTimeout(this.#goalContinuationTimer);
			this.#goalContinuationTimer = undefined;
			this.syncIdleMaintenanceView();
		}
	}

	disableGoalMode(message?: string): void {
		const was = this.goalModeEnabled;
		this.goalModeEnabled = false;
		this.goalModePaused = false;
		this.cancelGoalContinuation();
		this.#updateGoalModeStatus();
		if (was) {
			if (message) this.showStatus(message);
			else this.showStatus("Goal mode disabled.", feedback.state);
		}
	}

	/** Loop iterations and goal continuations hold off; an open (even paused) run counts, its `agent_end` re-arms them. */
	#isAutoSubmitBlocked(): boolean {
		return (
			this.session.isStreaming ||
			this.session.isCompacting ||
			this.session.hasPostPromptWork ||
			this.session.isRunActive
		);
	}

	/**
	 * Automatic submissions clear the composer, so they hold while it has a draft.
	 * Image chips show in the text; a deleted chip's leftover `pendingImages` slot does not count.
	 */
	#composerHasDraft(): boolean {
		return this.composer.text().trim().length > 0;
	}

	/** A loop iteration also holds while the user is composing: its submission would replace the draft. */
	#isLoopIterationBlocked(): boolean {
		return this.#isAutoSubmitBlocked() || this.#composerHasDraft();
	}

	#submitLoopPromptWhenReady(prompt: string): void {
		if (!this.loopModeEnabled || this.loopPrompt !== prompt || !this.onInputCallback) return;
		if (isLoopDurationExpired(this.loopLimit)) {
			this.disableLoopMode("Loop time limit reached. Loop mode disabled.");
			return;
		}
		if (this.#isLoopIterationBlocked()) {
			this.#deferLoopAutoSubmit(() => this.#submitLoopPromptWhenReady(prompt));
			return;
		}
		this.onInputCallback(this.startPendingSubmission({ text: prompt }));
	}

	/** One loop iteration; while it runs, idle maintenance treats the loop's next turn as scheduled. */
	async #runLoopIteration(action: "prompt" | "compact" | "reset", prompt: string): Promise<void> {
		this.#pendingLoopIterations++;
		try {
			await this.#loopIteration(action, prompt);
		} finally {
			this.#pendingLoopIterations--;
			this.syncIdleMaintenanceView();
		}
	}

	async #loopIteration(action: "prompt" | "compact" | "reset", prompt: string): Promise<void> {
		if (!this.loopModeEnabled || this.loopPrompt !== prompt || !this.onInputCallback) return;
		const defer = (): void => this.#deferLoopAutoSubmit(() => void this.#runLoopIteration(action, prompt));
		// A reset must not run alongside vibe mode, including its in-flight entry.
		const vibeBlocksReset = (): boolean =>
			action === "reset" && (this.vibeModeEnabled || this.#vibeModeEntry !== undefined);
		const vibeResetMessage = "Exit vibe mode before using reset loops. Loop mode disabled.";
		if (this.#isAutoSubmitBlocked()) return defer();
		if (vibeBlocksReset()) return this.disableLoopMode(vibeResetMessage);
		// An exhausted budget ends the loop before the condition command runs one last time for nothing.
		if (isLoopLimitExhausted(this.loopLimit)) return this.disableLoopMode("Loop limit reached. Loop mode disabled.");
		// A draft holds the iteration but never outlives the budget.
		if (this.#composerHasDraft()) return defer();
		// The gate precedes the budget consume (a halt never burns an iteration) and follows the blocked check.
		if (this.loopCondition && !(await this.#passesLoopCondition(prompt))) return;
		// The gate awaited a child process: a turn or /vibe may have started meanwhile.
		if (this.#isLoopIterationBlocked()) return defer();
		if (vibeBlocksReset()) return this.disableLoopMode(vibeResetMessage);

		if (!consumeLoopLimitIteration(this.loopLimit)) {
			this.disableLoopMode("Loop limit reached. Loop mode disabled.");
			return;
		}
		this.#syncLoopModeStatus();

		if (action === "compact") {
			await this.handleCompactCommand();
		} else if (action === "reset") {
			await this.handleClearCommand();
		}
		this.#submitLoopPromptWhenReady(prompt);
	}

	/** Evaluate the `--while` / `--until` condition; false when it said stop or the loop changed meanwhile. */
	async #passesLoopCondition(prompt: string): Promise<boolean> {
		const condition = this.loopCondition;
		if (!condition) return true;

		const controller = new AbortController();
		// Drop a prior evaluation still in flight instead of leaking a child process Esc can no longer reach.
		this.#abortLoopCondition();
		this.#loopConditionAbort = controller;
		const sessionId = this.sessionManager.getSessionId();
		let verdict: LoopConditionVerdict;
		try {
			verdict = await evaluateLoopCondition(condition, {
				cwd: this.sessionManager.getCwd(),
				timeoutMs: cfgLoopConditionTimeoutMs.get(settings),
				signal: controller.signal,
				sessionId,
				sessionFile: this.sessionManager.getSessionFile(),
				isSessionCurrent: () => this.sessionManager.getSessionId() === sessionId,
			});
		} finally {
			if (this.#loopConditionAbort === controller) this.#loopConditionAbort = undefined;
		}

		// Esc or a second /loop can land mid-command: re-check before acting on a stale verdict.
		if (!this.loopModeEnabled || this.loopPrompt !== prompt || !this.onInputCallback) return false;
		if (verdict.kind === "continue") return true;
		if (verdict.kind === "aborted") return false;
		this.disableLoopMode(verdict.message);
		return false;
	}

	#abortLoopCondition(): void {
		this.#loopConditionAbort?.abort();
		this.#loopConditionAbort = undefined;
	}

	#syncLoopModeStatus(): void {
		const state: "waiting" | "running" | "paused" = this.loopModePaused
			? "paused"
			: this.loopPrompt
				? "running"
				: "waiting";
		this.statusLine.setModes({
			loop: this.loopModeEnabled
				? {
						state,
						...(this.loopLimit ? { limit: this.loopLimit } : {}),
						...(this.loopCondition ? { condition: this.loopCondition } : {}),
					}
				: undefined,
		});
		this.#notifyModeChanged();
	}

	disableLoopMode(message?: string): void {
		const wasEnabled = this.loopModeEnabled;
		this.loopModeEnabled = false;
		this.loopModePaused = false;
		this.loopPrompt = undefined;
		this.loopLimit = undefined;
		this.loopCondition = undefined;
		this.#cancelLoopAutoSubmit();
		this.#abortLoopCondition();
		this.#syncLoopModeStatus();
		if (wasEnabled) {
			if (message) this.showStatus(message);
			else this.showStatus("Loop mode disabled.", feedback.state);
		}
	}

	setLoopPrompt(prompt: string): void {
		if (!this.loopModeEnabled) return;
		// A manual submit supersedes the pending gate, which was checking the previous iteration.
		this.#abortLoopCondition();
		this.loopPrompt = prompt;
		this.loopModePaused = false;
		this.#syncLoopModeStatus();
	}

	/** Arm the next auto-resubmit for a submission that never reached {@link getUserInput} (inline `/skill:`). */
	armLoopAutoSubmit(): void {
		this.#scheduleLoopAutoSubmit();
	}

	/** Pause without exiting: the next submitted prompt becomes the loop prompt and resumes iteration. */
	pauseLoop(): void {
		this.loopPrompt = undefined;
		this.loopModePaused = true;
		this.#cancelLoopAutoSubmit();
		this.#abortLoopCondition();
		this.#syncLoopModeStatus();
	}

	async handleLoopCommand(args = ""): Promise<string | undefined> {
		const parsed = parseLoopArgs(args);
		if (typeof parsed === "string") {
			this.showError(parsed);
			return undefined;
		}
		if (this.loopModeEnabled) {
			// `/loop <prompt>` on an active loop replaces its prompt (typed input only steers it);
			// a bare `/loop` turns the loop off.
			if (!parsed.prompt) {
				this.disableLoopMode();
				return undefined;
			}
			this.setLoopPrompt(parsed.prompt);
			return parsed.prompt;
		}
		this.#enableLoopMode(parsed.limit, parsed.condition);
		// The dispatcher submits an inline prompt as the first iteration, like typing it after enabling.
		return parsed.prompt;
	}

	#enableLoopMode(limit: LoopLimitConfig | undefined, condition: LoopConditionConfig | undefined): void {
		this.loopModeEnabled = true;
		this.loopModePaused = false;
		this.loopPrompt = undefined;
		this.loopLimit = createLoopLimitRuntime(limit);
		this.loopCondition = condition;
		this.#syncLoopModeStatus();
		this.showStatus("Loop mode enabled.", feedback.state);
	}

	#getSessionModeState(): SessionModeState {
		const goalState = this.session.getGoalModeState();
		// A completed goal keeps its tool until the turn ends; it stays active until #exitGoalMode tears it down.
		const goalActive = this.goalModeEnabled || goalState?.mode === "exiting";
		return {
			plan: this.planModeEnabled
				? { status: "active", planFilePath: this.session.getPlanModeState()?.planFilePath }
				: { status: "inactive" },
			vibe: { status: this.vibeModeEnabled ? "active" : "inactive" },
			precise: { status: this.preciseModeEnabled ? "active" : "inactive" },
			goal:
				goalActive || this.goalModePaused
					? {
							status: goalActive ? "active" : "paused",
							objective: goalState?.goal.objective,
							tokenBudget: goalState?.goal.tokenBudget,
						}
					: { status: "inactive" },
			loop: { status: !this.loopModeEnabled ? "inactive" : this.loopModePaused ? "paused" : "active" },
		};
	}

	/** Report a committed mode change; during a session switch it waits so handlers see the restored modes. */
	#notifyModeChanged(): void {
		if (this.#modeChangeHolds > 0) return;
		if (this.session.isSessionTransitioning) {
			if (this.#modeChangeAwaitsSessionTransition) return;
			this.#modeChangeAwaitsSessionTransition = true;
			void this.session.waitForSessionTransition().then(() => {
				this.#modeChangeAwaitsSessionTransition = false;
				this.#notifyModeChanged();
			});
			return;
		}
		const state = this.#getSessionModeState();
		const key = JSON.stringify(state);
		if (key === this.#reportedModeKey) return;
		const previous = this.#reportedModeState;
		this.#reportedModeState = state;
		this.#reportedModeKey = key;
		void this.session.extensionRunner?.emit({ type: "mode_changed", previous, state: structuredClone(state) });
	}

	/** Defer `mode_changed` until a multi-step transition (goal entry/exit, session restore) settles. */
	#holdModeChanges(): Disposable {
		this.#modeChangeHolds++;
		return {
			[Symbol.dispose]: () => {
				this.#modeChangeHolds--;
				this.#notifyModeChanged();
			},
		};
	}

	async #setSessionMode(request: SessionModeRequest): Promise<SessionModeResult> {
		const refuse = (code: Extract<SessionModeResult, { ok: false }>["code"], message: string): SessionModeResult => ({
			ok: false,
			code,
			message,
			state: this.#getSessionModeState(),
		});
		if (!cfgExtensionHandlersModeControl.get(this.session.settings)) {
			return refuse("disabled", "Extension mode control is disabled in settings (extensionHandlers.modeControl).");
		}
		// Refuse rather than queue: a call from a handler of this transition's own events would deadlock.
		if (this.#modeSetInFlight || this.#modeChangeHolds > 0) {
			return refuse("busy", "Another mode transition is running; retry after it settles.");
		}
		if (!this.#modesRestored || this.session.isSessionTransitioning) {
			return refuse("busy", "The session's saved modes are still being restored; retry after the switch settles.");
		}
		if (this.session.getGoalModeState()?.mode === "exiting") {
			return refuse("busy", "The completed goal is still being torn down; retry after its `mode_changed`.");
		}
		const transition = this.#planSessionModeTransition(request);
		if (transition === undefined) return { ok: true, changed: false, state: this.#getSessionModeState() };
		if (typeof transition !== "function") return refuse(transition.code, transition.message);
		if (this.session.isBusyForSnapshot) {
			return refuse("busy", "The session is busy with a turn or compaction; retry once it is idle.");
		}
		const before = JSON.stringify(this.#getSessionModeState());
		this.#modeSetInFlight = true;
		const hold = this.#holdModeChanges();
		try {
			await transition();
		} finally {
			this.#modeSetInFlight = false;
			hold[Symbol.dispose]();
		}
		const state = this.#getSessionModeState();
		return { ok: true, changed: JSON.stringify(state) !== before, state };
	}

	/** Resolve a request against the slash commands' gates: `undefined` when it already holds, a refusal, or the transition. */
	#planSessionModeTransition(
		request: SessionModeRequest,
	): { code: "conflict" | "disabled" | "invalid_request"; message: string } | (() => Promise<void>) | undefined {
		const invalid = (message: string) => ({ code: "invalid_request" as const, message });
		const conflict = (mode: string) => ({ code: "conflict" as const, message: `Exit ${mode} mode first.` });
		const goalDisabled = { code: "disabled" as const, message: "Goal mode is disabled in settings (goal.enabled)." };
		const goalBlocks = this.goalModeEnabled || this.goalModePaused;
		switch (request?.mode) {
			case "plan":
				if (request.action === "exit") return this.planModeEnabled ? () => this.#exitPlanMode() : undefined;
				if (request.action !== "enter") break;
				if (this.planModeEnabled) return undefined;
				if (!cfgPlanEnabled.get(this.session.settings)) {
					return { code: "disabled", message: "Plan mode is disabled in settings (plan.enabled)." };
				}
				if (goalBlocks) return conflict("goal");
				if (this.vibeModeEnabled) return conflict("vibe");
				if (this.preciseModeEnabled) return conflict("precise");
				if (this.#tutorEngaged) return conflict("tutor");
				return () => this.#enterPlanMode();
			case "vibe":
				if (request.action === "exit") return this.vibeModeEnabled ? () => this.#exitVibeMode() : undefined;
				if (request.action !== "enter") break;
				if (this.vibeModeEnabled) return undefined;
				if (this.planModeEnabled) return conflict("plan");
				if (this.preciseModeEnabled) return conflict("precise");
				if (goalBlocks) return conflict("goal");
				if (this.#tutorEngaged) return conflict("tutor");
				return () => this.#enterVibeMode();
			case "precise":
				if (request.action === "exit") return this.preciseModeEnabled ? () => this.#exitPreciseMode() : undefined;
				if (request.action !== "enter") break;
				if (this.preciseModeEnabled) return undefined;
				if (this.planModeEnabled) return conflict("plan");
				if (this.vibeModeEnabled) return conflict("vibe");
				if (goalBlocks) return conflict("goal");
				if (this.#tutorEngaged) return conflict("tutor");
				return () => this.#enterPreciseMode();
			case "goal":
				switch (request.action) {
					case "enter": {
						const objective = typeof request.objective === "string" ? request.objective.trim() : "";
						if (!objective) return invalid("Goal objective must be a non-empty string.");
						const budget = request.tokenBudget;
						if (budget !== undefined && !(Number.isInteger(budget) && budget > 0)) {
							return invalid("Goal tokenBudget must be a positive integer.");
						}
						if (this.goalModeEnabled) {
							const current = this.session.getGoalModeState()?.goal;
							if (current?.objective === objective && current.tokenBudget === budget) return undefined;
							return invalid("A goal is already active; drop it before setting a new objective.");
						}
						if (this.goalModePaused) return invalid("Resume or drop the paused goal first.");
						if (!cfgGoalEnabled.get(this.session.settings)) return goalDisabled;
						if (this.planModeEnabled) return conflict("plan");
						if (this.vibeModeEnabled) return conflict("vibe");
						if (this.preciseModeEnabled) return conflict("precise");
						if (this.#tutorEngaged) return conflict("tutor");
						return () => this.#enterGoalMode({ objective, tokenBudget: budget });
					}
					case "pause":
						if (this.goalModeEnabled) return () => this.#pauseGoalAction();
						return this.goalModePaused ? undefined : invalid("There is no active goal to pause.");
					case "resume":
						if (this.goalModeEnabled) return undefined;
						if (!this.#getPausedGoalState()) return invalid("There is no paused goal to resume.");
						if (!cfgGoalEnabled.get(this.session.settings)) return goalDisabled;
						if (this.planModeEnabled) return conflict("plan");
						if (this.vibeModeEnabled) return conflict("vibe");
						if (this.preciseModeEnabled) return conflict("precise");
						if (this.#tutorEngaged) return conflict("tutor");
						return () => this.#enterGoalMode({ resume: true });
					case "drop":
						if (!goalBlocks) return undefined;
						return async () => {
							await this.session.goalRuntime.dropGoal();
							await this.#exitGoalMode({ reason: "dropped" });
						};
				}
				break;
			case "loop": {
				if (request.action === "exit") return this.loopModeEnabled ? async () => this.disableLoopMode() : undefined;
				if (request.action !== "enter") break;
				const { limit, condition } = request;
				const prompt = typeof request.prompt === "string" ? request.prompt.trim() : request.prompt;
				if (prompt !== undefined && (typeof prompt !== "string" || !prompt)) {
					return invalid("Loop prompt must be a non-empty string.");
				}
				const validLimit =
					limit === undefined ||
					(limit?.kind === "iterations" && Number.isSafeInteger(limit.iterations) && limit.iterations > 0) ||
					(limit?.kind === "duration" && Number.isFinite(limit.durationMs) && limit.durationMs > 0);
				if (!validLimit)
					return invalid("Loop limit needs a positive integer `iterations` or positive `durationMs`.");
				if (
					condition !== undefined &&
					(typeof condition?.command !== "string" ||
						!condition.command.trim() ||
						typeof condition.until !== "boolean")
				) {
					return invalid("Loop condition needs a non-empty `command` and a boolean `until`.");
				}
				if (this.loopModeEnabled) {
					if (limit !== undefined || condition !== undefined) {
						return invalid("Loop mode is already active; exit it before changing its bounds.");
					}
					if (prompt !== undefined && (prompt !== this.loopPrompt || this.loopModePaused)) {
						return async () => this.setLoopPrompt(prompt);
					}
					if (!this.loopModePaused) return undefined;
					// A paused loop resumes waiting: the next prompt becomes its body again.
					return async () => {
						this.loopModePaused = false;
						this.#syncLoopModeStatus();
					};
				}
				return async () => {
					this.#enableLoopMode(limit, condition);
					if (prompt !== undefined) this.setLoopPrompt(prompt);
				};
			}
		}
		return invalid("Unknown mode or action.");
	}

	recordLocalSubmission(text: string, imageCount = 0, richText?: readonly RichTextPart[]): () => void {
		if (this.isKnownSlashCommand(text)) return () => {};
		const display = richText ? richTextToPlainCopy(obfuscateRichText(richText, this.session.obfuscator)) : text;
		return this.#recordLocalSubmissionSignature(`${display}\u0000${imageCount}`);
	}

	#recordLocalSubmissionSignature(signature: string): () => void {
		this.locallySubmittedUserSignatures.add(signature);
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			this.locallySubmittedUserSignatures.delete(signature);
		};
	}

	async withLocalSubmission<T>(
		text: string,
		fn: () => Promise<T>,
		options?: { imageCount?: number; richText?: readonly RichTextPart[] },
	): Promise<T> {
		const dispose = this.recordLocalSubmission(text, options?.imageCount ?? 0, options?.richText);
		try {
			return await fn();
		} catch (err) {
			dispose();
			throw err;
		}
	}
	clearOptimisticUserMessage(): void {
		this.optimisticUserMessageSignature = undefined;
		this.#pendingSubmissionDispose?.();
		this.#pendingSubmissionDispose = undefined;
		this.#optimisticUserMessageBlocks = [];
	}

	replaceOptimisticUserMessage(
		message: AgentMessage,
		options?: { imageLinks?: readonly (string | undefined)[] },
	): void {
		for (const block of this.#optimisticUserMessageBlocks) this.shell.transcript.remove(block);
		this.clearOptimisticUserMessage();
		this.addMessageToChat(message, options);
	}

	/** Render a `/skill:` row before its awaited dispatch so a slow preflight does not hide it (#8895). */
	renderOptimisticSkillMessage(
		message: AgentMessage,
		options?: { imageLinks?: readonly (string | undefined)[] },
	): void {
		this.clearOptimisticSkillMessage();
		this.optimisticSkillMessagePending = true;
		// Held live so it stays removable until reconcile instead of retiring mid-preflight (#11217).
		this.#optimisticSkillMessageBlocks = this.#uiHelpers.addMessageToChat(message, { ...options, live: true });
		this.ensureWorkingRow();
	}

	/**
	 * Reconcile the optimistic `/skill:` row with the canonical message: a row that already retired into
	 * scrollback is adopted in place (#11217); otherwise it is replaced by the appended canonical message.
	 */
	reconcileOptimisticSkillMessage(message: AgentMessage): void {
		this.optimisticSkillMessagePending = false;
		const blocks = this.#optimisticSkillMessageBlocks;
		this.#optimisticSkillMessageBlocks = [];
		const transcript = this.shell.transcript;
		const present = blocks.filter(block => transcript.blocks().includes(block));
		if (present.length > 0 && present.every(block => transcript.retired(block))) {
			for (const block of present) transcript.settle(block);
			// The adopted card now stands for the canonical message (rewind, presenters, link lookups).
			const card = present.at(-1)!;
			this.transcriptBlocks.set(message, card);
			this.#presenter.register(card, { kind: "message", message });
			return;
		}
		for (const block of blocks) transcript.remove(block);
		this.addMessageToChat(message);
	}

	/** Drop the optimistic `/skill:` row when dispatch fails or bails before the message reaches the agent. */
	clearOptimisticSkillMessage(): void {
		const wasPending = this.optimisticSkillMessagePending;
		this.optimisticSkillMessagePending = false;
		if (wasPending && !this.viewSession.isStreaming && this.viewSession.runStartedAt === undefined) {
			this.clearWorking("turn");
		}
		if (this.#optimisticSkillMessageBlocks.length === 0) return;
		for (const block of this.#optimisticSkillMessageBlocks) this.shell.transcript.remove(block);
		this.#optimisticSkillMessageBlocks = [];
	}

	startPendingSubmission(
		input: {
			text: string;
			richText?: readonly RichTextPart[];
			images?: ImageContent[];
			imageLinks?: (string | undefined)[];
			audios?: AudioContent[];
			customType?: string;
			display?: boolean;
			streamingBehavior?: "steer" | "followUp";
			followUps?: PromptFollowUp[];
		},
		options?: { preserveDraft?: boolean; clearEditor?: boolean },
	): SubmittedUserInput {
		const submission = {
			submittedAt: Date.now(),
			text: input.text,
			richText: input.richText,
			images: input.images,
			imageLinks: input.imageLinks,
			audios: input.audios,
			customType: input.customType,
			display: input.display,
			streamingBehavior: input.streamingBehavior,
			followUps: input.followUps,
			cancelled: false,
			started: false,
		};
		if (submission.customType !== "goal-continuation") {
			this.#pendingGoalContinuationTurns = 0;
			this.syncIdleMaintenanceView();
		}
		this.#pendingSubmittedInput = submission;
		this.#pendingSubmissionPreservesDraft = options?.preserveDraft === true;
		// Known `/skill:` text dispatches as a custom message with its own canonical row: no optimistic user row.
		if (!submission.customType && !isKnownSkillCommand(this, submission.text, submission.richText)) {
			this.#resetGoalContinuationSuppression();
			const preview = obfuscateRichText(submission.richText ?? submission.text, this.session.obfuscator);
			const display = richTextToPlainCopy(preview);
			const signature = `${display}\u0000${submission.images?.length ?? 0}`;
			this.optimisticUserMessageSignature = signature;
			if (!this.isKnownSlashCommand(submission.text))
				this.#pendingSubmissionDispose = this.#recordLocalSubmissionSignature(signature);
			this.#replayOptimisticUserMessage(preview, display);
		} else {
			this.clearOptimisticUserMessage();
		}
		if (!options?.preserveDraft && options?.clearEditor !== false) this.composer.setDraft("");
		this.ensureWorkingRow();
		return submission;
	}

	cancelPendingSubmission(): boolean {
		const submission = this.#pendingSubmittedInput;
		if (!submission || submission.started) return false;
		const preserveDraft = this.#pendingSubmissionPreservesDraft;

		submission.cancelled = true;
		this.#pendingSubmittedInput = undefined;
		this.clearOptimisticUserMessage();
		this.#working.setMessage(undefined);
		if (submission.customType === "goal-continuation") this.#releaseGoalContinuationTurn();
		this.clearWorking("turn");
		if (!submission.customType && !preserveDraft) {
			// Keep anything typed or attached since Enter cleared the draft, after the recovered input.
			const composer = this.composer;
			const restored = recoveredPrompt(submission);
			const later = composer.richText();
			const images = [...restored.images, ...composer.pendingImages];
			const links = [...restored.images.map((_, i) => restored.links?.[i]), ...composer.pendingImageLinks];
			this.rebuildChatFromMessages();
			composer.setRichText(
				later.length
					? [restored.richText, "\n", shiftImageAtoms(later, restored.images.length)]
					: restored.richText,
				images,
				links,
			);
		}
		this.updateEditorBorderColor();
		return true;
	}

	/**
	 * Esc on a turn whose model has not answered yet — no text, reasoning, or tool call:
	 * withdraw it like a cancelled submission so its prompt returns to the editor. False once
	 * any output exists, or when no user prompt started the turn (plan approval, a continue
	 * shortcut), leaving the press to stop the turn the ordinary way.
	 */
	restoreUnstartedTurn(beforeAbort?: () => void): boolean {
		if (this.focusedAgentId || this.collabGuest) return false;
		if (!this.session.isStreaming || !this.#awaitingFirstOutput()) return false;
		beforeAbort?.();
		void this.#selectorController.restoreUnstartedTurn();
		return true;
	}

	/**
	 * Whether the running turn answers a user prompt and has emitted no assistant content yet: text,
	 * reasoning, a tool call, an image. Any assistant message after the last user prompt, even an empty
	 * one (a plan proposal's silent abort), closed that prompt's turn: withdrawing it would drop
	 * finished work.
	 */
	#awaitingFirstOutput(): boolean {
		const { streamMessage, messages } = this.session.state;
		if (
			streamMessage?.role === "assistant" &&
			streamMessage.content.some(block => {
				switch (block.type) {
					case "text":
						return block.text.trim().length > 0;
					case "thinking":
						return block.thinking.trim().length > 0;
					case "fallback":
						return false;
					default:
						return true;
				}
			})
		) {
			return false;
		}
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i]!;
			if (message.role === "assistant" || message.role === "toolResult") return false;
			if (isUserAuthoredMessage(message)) return true;
		}
		return false;
	}

	/** Hand a prompt the session dropped before dispatch (never persisted) back to the editor. */
	restoreDroppedPrompt(prompt: DroppedPrompt): void {
		this.clearOptimisticUserMessage();
		this.#working.setMessage(undefined);
		this.clearWorking("turn");
		this.rebuildChatFromMessages();
		// A /btw inject keeps its own retry.
		if (this.#btwController.reclaimDroppedPrompt(prompt)) return;
		// The rebuild drops transient notices, including the one that refused this prompt.
		if (prompt.reason) this.showError(prompt.reason);
		// The drop arrives asynchronously: never clobber a draft typed meanwhile.
		if (!this.composer.text().trim()) {
			const restored = recoveredPrompt(prompt);
			this.composer.setRichText(restored.richText, restored.images, restored.links);
		}
	}

	markPendingSubmissionStarted(input: SubmittedUserInput): boolean {
		if (this.#pendingSubmittedInput !== input || input.cancelled) return false;
		input.started = true;
		this.#pendingSubmissionPreservesDraft = false;
		const annotationStateKey = this.#planReviewAnnotationStateBySubmission.get(input);
		if (annotationStateKey) {
			this.#planReviewAnnotationStateBySubmission.delete(input);
			this.#planReviewAnnotationState.delete(annotationStateKey);
		}
		return true;
	}

	finishPendingSubmission(input: SubmittedUserInput): void {
		// A started continuation the session refused or dropped gets no `agent_end` to release its reservation.
		if (input.customType === "goal-continuation" && input.started && !input.dispatched) {
			this.#releaseGoalContinuationTurn();
		}
		if (this.#pendingSubmittedInput !== input) return;
		this.#pendingSubmittedInput = undefined;
		if (this.session.isStreaming || this.streaming) {
			this.#pendingSubmissionDispose = undefined;
			return;
		}
		this.clearOptimisticUserMessage();
		this.#working.setMessage(undefined);
		this.clearWorking("turn");
	}

	#releaseGoalContinuationTurn(): void {
		this.#pendingGoalContinuationTurns = Math.max(0, this.#pendingGoalContinuationTurns - 1);
		this.syncIdleMaintenanceView();
	}

	#syncEditorMaxHeight(): void {
		// The terminal's attachment band (the chips' card) takes rows above the editor; reserve them
		// so a draft with attached images cannot push the composer past the screen's bottom. Tern
		// draws attachments itself.
		const native = this.shell.native();
		const lines = computeEditorMaxHeight(this.shell.size().rows, native ? 0 : this.composer.chipsBandRows());
		// The terminal composer's two border rows come out of the budget; Tern's editor has none.
		this.composer.setMaxLines(native ? lines : Math.max(1, lines - 2));
	}

	/** Charts under tables per `tui.autoGraph`: `smart` asks the judge; `auto` only while it is native (checked per table). */
	#applyAutoGraphSetting(): void {
		const mode = cfgTuiAutoGraph.get(this.settings);
		if (mode === "off" || mode === "always") {
			setTableCharts(mode);
			return;
		}
		setTableCharts("smart", request =>
			mode === "auto" && !hasNativeJudge(this.settings, this.session.modelRegistry, this.session.model)
				? undefined
				: pickTableChart(request, this.session.tableChartJudge()),
		);
	}

	#syncTranscriptDisplaySettings(): void {
		const display = this.#display;
		display.showImages.set(cfgTerminalShowImages.get(this.settings));
		display.renderSvg.set(cfgTuiRenderSvg.get(this.settings));
		display.renderEmbeds.set(cfgTuiRenderEmbeds.get(this.settings));
		display.shellVisualization.set(cfgDisplayShellVisualization.get(this.settings));
		display.mcpMarkdown.set(cfgMcpRenderMarkdownResults.get(this.settings));
		display.readPreview.set(cfgReadToolResultPreview.get(this.settings));
		display.usageItems.set(usageItems(this.settings));
		display.requestDelayMs.set(cfgDisplayRequestStatusDelaySeconds.get(this.settings) * 1000);
		setMarkdownLook({
			colorful: cfgTuiColorfulMarkdown.get(this.settings),
			mermaid: cfgTuiRenderMermaid.get(this.settings),
			linkUrls: cfgTuiShowLinkUrl.get(this.settings),
			codeFrame: cfgTuiCodeFrame.get(this.settings),
		});
	}

	/** Live UI side effects for settings changed through any path; a bulk reload rebuilds the transcript at most once. */
	#applyUiSettingChanges(next: LiveUiSettings, previous: LiveUiSettings): void {
		const any = (...ids: (keyof LiveUiSettings)[]) => ids.some(id => !Bun.deepEquals(next[id], previous[id]));
		const anyPrefixed = (prefix: string): boolean => {
			for (const id in next) if (id.startsWith(prefix) && any(id as keyof LiveUiSettings)) return true;
			return false;
		};
		let rebuildChat = false;
		let resetDisplay = false;

		if (any("showHardwareCursor"))
			this.composer.setCaret(cfgShowHardwareCursor.get(this.settings) ? "terminal" : "drawn");
		if (any("tui.imeSafeCursor")) this.#frame.setImeSafeCursor(cfgTuiImeSafeCursor.get(this.settings));
		if (any("tui.resizeScrollback")) this.#frame.setResizeScrollback(cfgTuiResizeScrollback.get(this.settings));
		if (any("autocompleteMaxVisible"))
			this.composer.setAutocompleteMaxVisible(cfgAutocompleteMaxVisible.get(this.settings));
		if (any("composer.shape")) this.syncComposerShape();
		if (any("spelling.autocomplete")) this.#wordCompletion.setMethod(cfgSpellingAutocomplete.get(this.settings));
		if (anyPrefixed("tui.vim")) this.#applyVimModeSetting();
		if (any("display.pinnedAgents")) this.applyPinnedAgentsSetting();
		else if (any("display.subagentLivePreview", "task.showResolvedModelBadge")) this.#renderSubagentList();
		const composerPrediction = this.#eventController.composerPrediction;
		if (
			(any("composer.predictions") && !next["composer.predictions"]) ||
			// Alternatives already offered would keep their list until the next turn.
			(any("composer.predictionAlternatives") &&
				!next["composer.predictionAlternatives"] &&
				(composerPrediction.choices?.length ?? 0) > 1)
		) {
			composerPrediction.cancel();
		}
		if (any("compaction.enabled", "compaction.methodOrder")) {
			this.statusLine.setAutoCompactEnabled(this.session.autoCompactionEnabled);
		}
		if (
			any(
				"compaction.idleEnabled",
				"compaction.idleThresholdTokens",
				"compaction.idleMethodOrder",
				"compaction.spotlightTargetTokens",
				// The model's own trigger lowers the idle threshold for a pending switch.
				"compaction.enabled",
				"compaction.thresholdPercent",
				"compaction.thresholdTokens",
				"compaction.reserveTokens",
				"compaction.modelThresholds",
				"compaction.modelThresholdsEnabled",
			)
		) {
			this.syncComposerState();
		}

		// Field comparisons skip effects the keybinding toggles already applied. The blocks read
		// these flags reactively; rows already in scrollback change only with a replay.
		const toolActivity = cfgDisplayToolActivity.get(this.settings);
		if (any("display.toolActivity") && toolActivity !== this.toolActivity) {
			this.toolActivity = toolActivity;
			// A new mode starts folded: Ctrl+O left on would draw every concise row as its full card.
			this.toolOutputExpanded = false;
			resetDisplay = true;
		}
		if (
			any(
				"terminal.showImages",
				"display.shellVisualization",
				"display.usage.enabled",
				"display.usage.items",
				"display.requestStatusDelaySeconds",
			)
		) {
			this.#syncTranscriptDisplaySettings();
		}
		if (any("tui.autoGraph")) {
			this.#applyAutoGraphSetting();
			rebuildChat = true;
		}
		if (any("terminal.showImages")) resetDisplay = true;
		// Images in scrollback were committed under the old budget; the replay redraws them under the new one.
		if (any("tui.maxInlineImages")) {
			this.shell.host?.driver.images.setBudget(next["tui.maxInlineImages"]);
			resetDisplay = true;
		}
		// Thinking flags named as their settings; prose-only changes the built rows, so it rebuilds.
		for (const id of ["hideThinkingBlock", "proseOnlyThinking", "expandThinkingBlocks"] as const) {
			if (!any(id) || next[id] === this[id]) continue;
			this[id] = next[id];
			if (id === "proseOnlyThinking") rebuildChat = true;
			else resetDisplay = true;
		}

		// These are baked in at build time: rebuild, then retire rows already in native scrollback.
		if (
			any(
				"display.advisorCollapsedLines",
				"display.shellVisualization",
				"display.cacheMissMarker",
				"display.collapseCompacted",
				"display.stepSummaries",
				"display.usage.enabled",
				"display.usage.items",
			)
		) {
			rebuildChat = true;
		}
		if (
			any(
				"tui.colorfulMarkdown",
				"tui.showLinkUrl",
				"tui.renderMermaid",
				"tui.codeFrame",
				"tui.renderSvg",
				"tui.renderEmbeds",
			)
		) {
			this.#syncTranscriptDisplaySettings();
			resetDisplay = true;
		}
		// The rebuild keeps the streaming reply's components, so hand them the new renderers directly.
		if (any("extensionRenderers.assistantText")) {
			this.closeLinkBrowser();
			this.#applyExtensionLinks();
			this.#presenter.refreshRenderers();
			this.#eventController.applyAssistantTextRenderers();
			rebuildChat = true;
		}
		if (any("extensionRenderers.transcriptPresenters")) this.#syncTranscriptPresenters();
		// Rows in scrollback were written with the old link and heading forms.
		if (any("tui.hyperlinks", "tui.textSizing")) {
			this.#syncFrameSettings();
			resetDisplay = true;
		}
		if (
			any(
				"tui.screen",
				"tui.copyOnSelect",
				"tui.wheelLines",
				"tui.scrollbar",
				"tui.exitTranscript",
				"tui.fullscreenMouse",
			)
		)
			this.#syncFrameSettings();
		if (any("tui.titleState")) setTerminalTitleStateEnabled(cfgTuiTitleState.get(this.settings));
		if (any("tui.titleSpinner")) setTerminalTitleSpinnerStyle(cfgTuiTitleSpinner.get(this.settings));
		if (any("tui.titlePrefix")) setTerminalTitlePrefix(cfgTuiTitlePrefix.get(this.settings));
		if (any("terminal.programStatus")) setProgramStatusEnabled(cfgTerminalProgramStatus.get(this.settings));
		if (any("motion")) {
			setTerminalTitleSpinnerInterval(next.motion.titleSpinnerInterval);
			this.#syncFrameSettings();
		}

		if (anyPrefixed("statusLine.") || any("git.enabled")) this.statusLine.reloadSettings();
		if (any("git.childRepoDiscovery")) this.statusLine.invalidateVcs();
		if (any("statusLine.sessionAccent")) this.#handleSessionAccentInputsChanged();
		// Advisor runtime start/stop has no session event; repaint its status segment.
		if (any("advisor.enabled", "advisor.maxNotesPerUpdate", "tier.advisor")) this.statusLine.refresh();

		if (rebuildChat) this.rebuildChatFromMessages();
		else if (resetDisplay) this.shell.host?.replayHistory();
	}

	syncComposerShape(): void {
		this.#frame.setShape(cfgComposerShape.get(settings));
		this.updateEditorBorderColor();
	}

	/** The viewed session's extension link schemes, as last pushed to the Markdown painter. */
	#linkSchemes: readonly string[] = [];

	/** Push the viewed session's link schemes to the Markdown painter (only while links route here); true when changed. */
	#applyExtensionLinks(): boolean {
		const viewed = this.viewSession.extensionRunner;
		viewed?.followSuspension(this.session.extensionRunner);
		const schemes = this.#extensionLinkClicksAvailable() ? [...(viewed?.getLinkSchemes() ?? [])].sort() : [];
		const changed =
			schemes.length !== this.#linkSchemes.length || schemes.some((scheme, i) => scheme !== this.#linkSchemes[i]);
		this.#linkSchemes = schemes;
		setLinkSchemes(schemes);
		return changed;
	}

	/**
	 * Schemes are registered, and either Tern routes their clicks back (its `links` feature) or, in a
	 * plain terminal, a hint key or `tui.mouse` can pick links.
	 */
	#extensionLinkClicksAvailable(): boolean {
		const schemes = this.viewSession.extensionRunner?.getLinkSchemes() ?? [];
		if (schemes.length === 0) return false;
		if (this.shell.native()) return this.shell.host?.feature("links") === true;
		return this.#mouseCapture || this.keybindings.keysFor("app.links.hint").length > 0;
	}

	/** Re-evaluate link routing (mouse capture, native rendering, bindings, schemes changed). */
	syncExtensionLinks(): void {
		if (this.#applyExtensionLinks()) this.#redrawExtensionLinks();
	}

	/** Close the stale link browser and replay scrollback so retired rows draw the new links. */
	#redrawExtensionLinks(): void {
		this.closeLinkBrowser();
		this.#presenter.refreshRenderers();
		this.#eventController.applyAssistantTextRenderers();
		this.shell.host?.replayHistory();
	}

	/** Raise `link_activate` for `url` on the extension runner of the transcript it was drawn in. */
	#activateLink(url: string, runner: ExtensionRunner | undefined): boolean {
		if (!runner) return false;
		// A focused subagent's runner is headless: hand its handler the UI drawing that transcript.
		runner.emitLinkActivate(url, this.session.extensionRunner?.getUIContext()).catch((error: unknown) => {
			logger.warn("link_activate dispatch failed", { url, error: String(error) });
		});
		return true;
	}

	#onTranscriptSelect(href: string): void {
		const colon = href.indexOf(":");
		if (colon <= 0 || !this.#linkSchemes.includes(href.slice(0, colon).toLowerCase())) return;
		this.#activateLink(href, this.viewSession.extensionRunner);
	}

	/** Link-hint mode: the link browser tags every extension link of the viewed transcript. */
	startLinkHints(): boolean {
		if (this.#linkSchemes.length === 0) return false;
		if (!this.openLinkBrowser() && !this.#linkBrowser) this.showStatus("No extension links in the transcript");
		return true;
	}

	/** Tags are typed into the link browser, which holds the keys while open. */
	get linkHintsActive(): boolean {
		return false;
	}

	typeLinkHint(_letter: string): void {
		this.closeLinkBrowser();
	}

	cancelLinkHints(): void {
		this.closeLinkBrowser();
	}

	/** The viewed branch's replies as the link browser reads them (a streaming reply as far as it came). */
	#linkReplies(): LinkReply[] {
		const view = this.viewSession;
		const replies: LinkReply[] = [];
		const renderers = view.extensionRunner?.getAssistantTextRenderers() ?? [];
		// A reply as the transcript draws it: the extensions' text renderers may add links.
		const drawn = (message: AssistantMessage, streaming: boolean): string => {
			if (renderers.length === 0) return this.extractAssistantText(message);
			const copy = structuredClone(message);
			let text = "";
			message.content.forEach((content, index) => {
				if (content.type === "text") text += renderAssistantText(renderers, copy, index, content.text, streaming);
			});
			return text.trim();
		};
		for (const entry of view.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const text = drawn(entry.message, false);
			if (text) replies.push({ id: entry.id, text });
		}
		const streaming = view.isStreaming ? this.streamingMessage : undefined;
		if (streaming) replies.push({ id: "omp:link-browser-streaming-reply", text: drawn(streaming, true) });
		return replies;
	}

	openLinkBrowser(): boolean {
		if (this.#linkBrowser || this.#linkSchemes.length === 0) return false;
		const runner = this.viewSession.extensionRunner;
		const replies = signal<readonly LinkReply[]>(this.#linkReplies());
		if (!hasExtensionLinks(replies.peek(), this.#linkSchemes)) return false;
		const schemes = this.#linkSchemes;
		const handle = this.shell.overlays.show(
			() =>
				jsx(LinkBrowser, {
					replies,
					schemes,
					rows: () => this.shell.size().rows,
					onActivate: (url: string) => {
						this.closeLinkBrowser();
						this.#activateLink(url, runner);
					},
					onClose: () => this.closeLinkBrowser(),
				}),
			{ onClose: () => (this.#linkBrowser = undefined) },
		);
		this.#linkBrowser = { replies, handle };
		return true;
	}

	closeLinkBrowser(): void {
		const open = this.#linkBrowser;
		if (!open) return;
		this.#linkBrowser = undefined;
		open.handle.close();
	}

	rerenderInLinkBrowser(_timestamp: number): void {
		this.#linkBrowser?.replies.set(this.#linkReplies());
	}

	/** Install the main session's transcript presenters (subagent views and collab guests draw stock cards); true when changed. */
	#applyTranscriptPresenters(): boolean {
		const runner = this.viewSession === this.session && !this.collabGuest ? this.session.extensionRunner : undefined;
		return this.#presenter.setPresenters(runner?.getTranscriptPresenters() ?? []);
	}

	#syncTranscriptPresenters(): void {
		if (this.#applyTranscriptPresenters()) this.refreshTranscriptPresentation();
	}

	refreshTranscriptPresentation(ids?: ReadonlySet<string>): void {
		this.#presenter.refreshPresentation(ids);
	}

	redrawTranscriptBlocks(
		blocks: Iterable<TranscriptBlock>,
		redraw: (block: TranscriptBlock, entry: TranscriptEntry | undefined) => boolean,
	): void {
		this.shell.transcript.redraw(blocks, block => redraw(block, this.#presenter.transcriptEntry(block)));
	}

	#handleSessionAccentInputsChanged(): void {
		this.statusLine.refresh();
		this.updateEditorBorderColor();
	}

	updateEditorBorderColor(): void {
		const accentEnabled = !isSettingsInitialized() || cfgStatusLineSessionAccent.get(settings) !== false;
		const sessionName = accentEnabled ? this.sessionManager.getSessionName() : undefined;
		const inputMode = this.isBashMode ? "bash" : this.isPythonMode ? "python" : this.isBtwMode ? "btw" : undefined;
		const color = composerBorderColor({
			inputMode,
			vimMode: this.composer.vimMode(),
			sessionName,
			thinkingLevel: this.viewSession.thinkingLevel ?? ThinkingLevel.Off,
		});
		// A focused subagent's view fades the outline so the borrowed session reads as such.
		this.composer.setBorderColor(color, this.focusedAgentId !== undefined);
		this.syncComposerState();
	}

	/** Refresh the composer's mode chips and pending cold-resume/model-switch compaction indicator. */
	syncComposerState(): void {
		this.#composerHintRevision.set(this.#composerHintRevision.peek() + 1);
		const draft = untrack(this.composer.text).trimStart();
		const viewing = this.#viewingLineage();
		const tangent = untrack(this.#tangents.focused);
		const pendingCompaction = this.viewSession.getPendingColdCompaction?.();
		// The preview may have started a Spotlight access probe; its answer can change the chip's method.
		const probe = this.viewSession.spotlightAccessProbe?.();
		if (probe && probe !== this.#watchedSpotlightProbe) {
			this.#watchedSpotlightProbe = probe;
			void probe.then(() => this.syncComposerState());
		}
		this.composer.setState({
			running: this.#working.kind !== undefined || this.session.isStreaming,
			...(this.isBashMode
				? { shell: { kind: "bash", excluded: draft.startsWith("!!") } }
				: this.isPythonMode
					? { shell: { kind: "python", excluded: draft.startsWith("$$") } }
					: this.isBtwMode
						? { shell: { kind: "btw", excluded: false } }
						: {}),
			...(untrack(() => this.isBtwFocused) ? { btw: true } : {}),
			...(tangent !== undefined ? { tangent } : {}),
			...(viewing ? { viewing } : {}),
			...(untrack(() => this.#extensionUiController.composerAsk()) === "skip" ? { skipsAsk: true } : {}),
			...(pendingCompaction
				? {
						pendingCompaction: {
							method: pendingCompaction.method,
							reason: pendingCompaction.reason,
							...(pendingCompaction.targetTokens !== undefined
								? { targetTokens: pendingCompaction.targetTokens }
								: {}),
						},
					}
				: {}),
		});
	}

	/** The focused subagent and its live ancestors below main, outermost first; undefined on the main session. */
	#viewingLineage(): string[] | undefined {
		const id = this.focusedAgentId;
		if (!id) return undefined;
		const registry = AgentRegistry.global();
		const lineage = [id];
		for (
			let parent = registry.get(id)?.parentId;
			parent && parent !== MAIN_AGENT_ID && !lineage.includes(parent) && registry.get(parent);
			parent = registry.get(parent)?.parentId
		) {
			lineage.unshift(parent);
		}
		return lineage;
	}

	#subagentTreeCost = 0;
	#subagentTreeAiu: AiuTotals | undefined;

	/** Refresh the running-subagents badge and (locally) the subagent-tree spend; true when anything changed. */
	syncRunningSubagentBadge(): boolean {
		const registry = getRunningSubagentBadgeRegistry(this.collabGuest, AgentRegistry.global());
		if (this.#agentRegistrySubscriptionTarget !== registry) {
			this.#agentRegistryUnsubscribe?.();
			this.#agentRegistrySubscriptionTarget = registry;
			// A roster restore emits one event per agent: coalesce through the observer scheduler.
			this.#agentRegistryUnsubscribe = registry.onChange(() => this.#scheduleObserverUiSync());
		}
		const agentIds = getRunningSubagentBadgeAgentIds(registry);
		if (this.#runningSubagentCount !== agentIds.length) {
			this.#runningSubagentCount = agentIds.length;
			this.#composerHintRevision.set(this.#composerHintRevision.peek() + 1);
		}
		const inspectable = getInspectableSubagentCount(registry);
		const inspectableChanged = inspectable !== this.#inspectableSubagentCount;
		this.#inspectableSubagentCount = inspectable;
		const agentsChanged = this.statusLine.setRunningSubagents(agentIds);
		let tree: AgentTreeSpend | undefined;
		if (!this.collabGuest) {
			// Registers a resumed root's persisted subagents once per stay; the registry changes it makes re-sync this.
			void this.session.hydratePersistedSubagents();
			tree = this.session.getSubagentTreeSpend();
		}
		const treeCost = tree?.cost ?? 0;
		const treeAiu = tree ? sessionAiu(tree.aiu) : undefined;
		const costChanged = this.#subagentTreeCost !== treeCost;
		const aiuChanged =
			this.#subagentTreeAiu?.nano !== treeAiu?.nano || this.#subagentTreeAiu?.unknownCalls !== treeAiu?.unknownCalls;
		this.#subagentTreeCost = treeCost;
		this.#subagentTreeAiu = treeAiu;
		if (costChanged || aiuChanged) this.statusLine.setModes({ subagentTreeCost: treeCost, subagentTreeAiu: treeAiu });
		const changed = agentsChanged || costChanged || aiuChanged || inspectableChanged;
		if (changed) this.#syncHudPills();
		return changed;
	}

	/** Placeholder for the empty composer; see `COMPOSER_HINTS` for the registered hints. */
	#composerHint(): TspText | undefined {
		this.#composerHintRevision();
		// An ask above holding the keys: its key hints; the keys here: what typing does.
		if (this.#extensionUiController.composerAsk()) {
			const keys = this.#extensionUiController.askKeyHints();
			return keys === undefined ? ASK_COMPOSER_HINT : [{ t: keys, s: "dim" }];
		}
		return resolveComposerHint({
			runningAgents: this.#runningSubagentCount,
			focusedOnAgent: this.focusedAgentId !== undefined,
			conversationStarted: this.viewSession.messages.length > 0,
			keybindings: this.keybindings,
			uses: id => hintUsage.get(id),
		});
	}

	/** Tern's empty-composer text: `/btw`, the ask above, the focused subagent, else the session title in italics. */
	#nativeComposerPlaceholder(): TspText | undefined {
		this.#composerHintRevision();
		if (this.isBtwFocused) return "Ask about this…";
		const tangent = this.#tangents.focused();
		if (tangent !== undefined) return `Message ${tangent}`;
		if (this.#extensionUiController.composerAsk()) return NATIVE_ASK_PLACEHOLDER;
		const agent = this.focusedAgentId;
		if (agent !== undefined) return `Message ${agent}`;
		const title = this.sessionManager.getSessionName();
		return title ? [{ t: title, s: "em" }] : undefined;
	}

	rebuildChatFromMessages(options?: { readonly reuseRows?: boolean }): void {
		this.#uiHelpers.discardParkedView();
		// Mid-stream rebuilds replay committed messages only: the in-flight reply and its pending tool calls keep
		// their live blocks in place, the replay lands above them (#3656).
		const transcript = this.shell.transcript;
		const live = new Set<TranscriptBlock>();
		const livePendingTools = new Map<string, PendingTool>();
		if (this.viewSession?.isStreaming) {
			if (this.streaming) live.add(this.streaming.block);
			for (const segment of this.#eventController.liveAssistantSegments()) live.add(segment.block);
			for (const [id, tool] of this.pendingTools) {
				livePendingTools.set(id, tool);
				live.add(tool.block);
			}
		}
		for (const tool of this.#eventController.takeDisplaceableComponents()) {
			tool.seal();
		}
		const collapseCompactedHistory = cfgDisplayCollapseCompacted.get(settings);
		const context = this.viewSession.buildTranscriptSessionContext({
			collapseCompactedHistory,
			includeLiveTranscript: true,
		});
		const preservedLiveToolCallIds = new Set<string>();
		// A call whose result already landed in the replay is drawn by the replay (#6516), except a running
		// background job's (later frames still fill its block, unless it follows the viewport only) and a read
		// group another pending read still shares.
		const native = this.shell.native();
		for (const message of context.messages) {
			if (message.role !== "toolResult") continue;
			const resolved = livePendingTools.get(message.toolCallId);
			if (!resolved) continue;
			const details = message.details as { async?: { state?: string } } | undefined;
			if (details?.async?.state === "running" && !followsViewportOnly(message.toolName, native)) {
				preservedLiveToolCallIds.add(message.toolCallId);
				continue;
			}
			livePendingTools.delete(message.toolCallId);
			if ([...livePendingTools.values()].includes(resolved)) {
				preservedLiveToolCallIds.add(message.toolCallId);
				continue;
			}
			live.delete(resolved.block);
		}
		this.transcriptBlocks = new WeakMap();
		const replayHistory = () => {
			try {
				this.renderSessionContext(context, { preservedLiveToolCallIds });
			} finally {
				transcript.setInsertionPoint(undefined);
			}
			// `renderSessionContext` clears `pendingTools`: restore the in-flight entries so deltas route into them.
			for (const [id, tool] of livePendingTools) this.pendingTools.set(id, tool);
		};
		const placeUnsaved = () => {
			void this.#btwController.placeNotes();
			// Before its `message_start`, the just-submitted message lives only in the optimistic row (#2372).
			this.#replayOptimisticUserMessage();
		};
		if (options?.reuseRows && native && !transcript.staged) {
			// Sending every row again would show the old and new transcript together while Tern takes the
			// frames of a large one.
			transcript.repairInPlace(live, () => {
				transcript.setInsertionPoint(transcript.blocks().find(block => live.has(block)));
				replayHistory();
				placeUnsaved();
			});
			// A collapsed chat fits Tern's budget again; the full one would only have its oldest rows evicted anew.
			if (collapseCompactedHistory) this.shell.host?.restoreEvicted();
			this.#eventController.reconcileReadGroupAfterRebuild(live);
			return;
		}
		this.#frame.welcomeBlock = undefined;
		// One update for the whole replay: in Tern each update walks the whole transcript.
		batch(() => {
			transcript.retain(live);
			this.#headerBlocks = [];
			transcript.setInsertionPoint(transcript.blocks()[0]);
			try {
				if (!cfgStartupQuiet.get(settings)) this.#frame.showWelcome();
				this.#syncHeaderExtras();
				replayHistory();
			} finally {
				transcript.setInsertionPoint(undefined);
			}
		});
		this.#eventController.reconcileReadGroupAfterRebuild(live);
		placeUnsaved();
	}

	#replayOptimisticUserMessage(preview?: readonly RichTextPart[], display?: string): void {
		if (!this.optimisticUserMessageSignature) return;
		const submission = this.#pendingSubmittedInput;
		if (!submission || submission.cancelled || submission.customType) return;
		const parts = preview ?? obfuscateRichText(submission.richText ?? submission.text, this.session.obfuscator);
		this.#optimisticUserMessageBlocks = this.addMessageToChat(
			{
				role: "user",
				content: [{ type: "text", text: display ?? richTextToPlainCopy(parts) }, ...(submission.images ?? [])],
				richText: submission.richText || parts.some(part => typeof part !== "string") ? parts : undefined,
				attribution: "user",
				timestamp: submission.submittedAt,
			},
			submission.imageLinks ? { imageLinks: submission.imageLinks } : {},
		);
	}

	#getActiveSubagentDescriptions(): string[] {
		return this.#observerRegistry.getSessions().flatMap(session => {
			if (session.kind !== "subagent" || session.status !== "active") return [];
			const candidate =
				session.description?.trim() || session.progress?.description?.trim() || session.label?.trim();
			return candidate ? [candidate] : [];
		});
	}

	#cancelTodoAutoClearTimer(): void {
		this.#todoAutoClearGeneration++;
		if (this.#todoAutoClearTimer) {
			clearTimeout(this.#todoAutoClearTimer);
			this.#todoAutoClearTimer = undefined;
		}
	}

	#syncTodoHudState(owner: AgentViewSession): void {
		this.#cancelTodoAutoClearTimer();
		const phases = this.todoPhases;
		const persisted = getTodoHudVisibility(owner.sessionManager.getBranch(), phases);
		this.#todoHudHidden = persisted === "dismissed";
		if (persisted || phases.length === 0) return;
		const tasks = phases.flatMap(phase => phase.tasks);
		if (tasks.length === 0 || tasks.some(task => !isClosedTodo(task))) return;
		const delaySeconds = cfgTasksTodoClearDelay.get(owner.settings);
		if (!Number.isFinite(delaySeconds) || delaySeconds < 0) return;
		const isCurrent = this.#todoHudSnapshot(owner);
		const persistAndHide = async (): Promise<void> => {
			this.#todoAutoClearTimer = undefined;
			await owner.settleInFlightMessagePersistence();
			if (!isCurrent()) return;
			const data = createTodoHudStateData(owner.sessionManager.getBranch(), this.todoPhases, "dismissed");
			if (!data) return;
			owner.sessionManager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, data);
			await owner.sessionManager.flush();
			if (!isCurrent()) return;
			this.#todoHudHidden = true;
			this.#renderTodoList();
		};
		this.#todoAutoClearTimer = setTimeout(() => {
			void persistAndHide().catch(error => logger.warn("Failed to persist TODO HUD dismissal", { error }));
		}, delaySeconds * 1000);
		this.#todoAutoClearTimer.unref?.();
	}

	/** A check that the todo HUD state captured now (owner, session, plan, timer generation) is still current. */
	#todoHudSnapshot(owner: AgentViewSession): () => boolean {
		const generation = this.#todoAutoClearGeneration;
		const snapshotKey = JSON.stringify(this.todoPhases);
		const sessionId = owner.sessionManager.getSessionId();
		const sessionFile = owner.sessionManager.getSessionFile();
		return () =>
			generation === this.#todoAutoClearGeneration &&
			this.#todoPhasesOwner === owner &&
			owner.sessionManager.getSessionId() === sessionId &&
			owner.sessionManager.getSessionFile() === sessionFile &&
			JSON.stringify(this.todoPhases) === snapshotKey;
	}

	/** The ctrl+p model-role chip track above the composer; it clears itself after a few seconds. */
	showModelCycleTrack(segments: readonly TrackSegment[], activeIndex: number): void {
		this.hud.modelCycle.show(
			segments.map(segment => segment.label),
			activeIndex,
		);
	}

	#scheduleObserverUiSync(): void {
		if (this.#observerUiSyncTimer) return;
		this.#observerUiSyncTimer = setTimeout(() => {
			this.#observerUiSyncTimer = undefined;
			this.#flushObserverUiSync();
		}, SUBAGENT_OBSERVER_UI_COALESCE_MS);
		this.#observerUiSyncTimer.unref?.();
	}

	#flushObserverUiSync(): void {
		this.syncRunningSubagentBadge();
		// Only the pending-todo highlight reads subagent descriptions: repaint, but never re-sync HUD state
		// (that would re-arm the auto-clear timer).
		const descriptionsChanged = this.#getActiveSubagentDescriptions().join("\n") !== this.#todoHudSubagentKey;
		if (descriptionsChanged) this.#renderTodoList();
		this.#renderSubagentList();
		if (this.#trayShown()) this.#syncTray();
	}

	#cancelObserverUiSyncTimer(): void {
		if (this.#observerUiSyncTimer) {
			clearTimeout(this.#observerUiSyncTimer);
			this.#observerUiSyncTimer = undefined;
		}
	}

	#renderTodoList(): void {
		const descriptions = this.#getActiveSubagentDescriptions();
		this.#todoHudSubagentKey = descriptions.join("\n");
		const todo = this.hud.todo;
		batch(() => {
			todo.phases.set(this.todoPhases);
			todo.expanded.set(this.todoExpanded);
			todo.hidden.set(this.#todoHudHidden);
			todo.descriptions.set(descriptions);
		});
		setActiveTodoDescriptions(descriptions);
	}

	async #loadTodoList(source: AgentViewSession = this.session): Promise<void> {
		this.todoPhases = source.getTodoPhases();
		this.#todoPhasesOwner = source;
		this.#syncTodoHudState(source);
		this.#renderTodoList();
	}

	async #getPlanFilePath(): Promise<string> {
		return this.session.getPlanReferencePath() || "local://PLAN.md";
	}

	/** Plan-file resolution options for the current session (local:// root and cwd). */
	#planFileOptions(): { localProtocolOptions: LocalProtocolOptions; cwd: string } {
		return {
			localProtocolOptions: {
				getArtifactsDir: () => this.sessionManager.getArtifactsDir(),
				getSessionId: () => this.sessionManager.getSessionId(),
			},
			cwd: this.sessionManager.getCwd(),
		};
	}

	#resolvePlanFilePath(planFilePath: string): string {
		return resolvePlanFilePath(planFilePath, this.#planFileOptions());
	}

	#readPlanFile(planFilePath: string): Promise<string | null> {
		return readPlanFile(planFilePath, this.#planFileOptions());
	}

	#updatePlanModeStatus(): void {
		this.statusLine.setModes({ plan: this.planModeEnabled });
		this.#notifyModeChanged();
	}

	#updateVibeModeStatus(): void {
		this.statusLine.setModes({ vibe: this.vibeModeEnabled });
		this.#notifyModeChanged();
	}

	#updatePreciseModeStatus(): void {
		this.statusLine.setModes({ precise: this.preciseModeEnabled });
		this.#notifyModeChanged();
	}

	/** Anchored HUD of in-flight subagents, driven by observer-registry change events. */
	#renderSubagentList(): void {
		const hud = this.hud.subagents;
		const mode = cfgDisplayPinnedAgents.get(this.settings);
		const entries =
			mode === "off"
				? []
				: subagentEntries(this.#observerRegistry.getSessions(), cfgTaskShowResolvedModelBadge.get(this.settings));
		batch(() => {
			hud.entries.set(entries);
			hud.expanded.set(this.#pinnedHudOverride ?? mode === "full");
			hud.livePreview.set(cfgDisplaySubagentLivePreview.get(this.settings) && !agentPauseGate.paused);
			hud.hubKey.set(actionKey("app.agents.hub", this.keybindings) || undefined);
		});
	}

	#vibeParentSession(): VibeParentSession {
		return {
			getAgentId: () => this.session.getAgentId() ?? null,
			getSessionId: () => this.sessionManager.getSessionId(),
			getSessionFile: () => this.sessionManager.getSessionFile() ?? null,
			sessionManager: this.sessionManager,
			asyncJobManager: this.session.asyncJobManager,
			settings: this.session.settings,
			// Restored workers resolve against this session's active model, not the settings default.
			getActiveModelString: () =>
				this.session.model ? formatModelStringWithRouting(this.session.model) : undefined,
		};
	}

	async #quiesceVibeForSessionSwitch(): Promise<void> {
		const ownerScope = this.#vibeModeOwnerScope;
		if (!this.vibeModeEnabled || !ownerScope) return;
		await VibeSessionRegistry.global().suspendScope(ownerScope, this.session.asyncJobManager);
		this.#vibeScopeSuspendedForSwitch = true;
	}

	#updateGoalModeStatus(): void {
		const enabled = this.goalModeEnabled;
		const paused = this.goalModePaused;
		this.statusLine.setModes({ goal: enabled || paused ? { enabled, paused } : undefined });
		this.#notifyModeChanged();
	}

	#resetGoalContinuationSuppression(): void {
		this.#goalSuppressNextContinuation = false;
		this.#previousGoalContinuationActivity = undefined;
	}

	#getPausedGoalState(): GoalModeState | undefined {
		const state = this.session.getGoalModeState();
		return !state?.goal || state.enabled || state.goal.status !== "paused" ? undefined : state;
	}

	async #handleGoalSessionEvent(event: AgentSessionEvent): Promise<void> {
		if (event.type === "agent_start") {
			this.cancelGoalContinuation();
			return;
		}
		if (event.type === "message_start" && event.message.role === "user" && !event.message.synthetic) {
			this.#resetGoalContinuationSuppression();
			return;
		}
		if (event.type === "goal_updated") {
			if (event.state) this.#guidedGoalInterviewActive = false;
			// Before clearing goalModeEnabled, so #exitGoalMode can still restore the previous tools.
			if (event.state?.goal?.status === "dropped") {
				await this.#exitGoalMode({ reason: "dropped", silent: true });
				return;
			}
			this.goalModeEnabled = event.state?.enabled === true;
			this.goalModePaused = event.state?.enabled !== true && event.state?.goal?.status === "paused";
			if (!event.state?.enabled) this.cancelGoalContinuation();
			this.#updateGoalModeStatus();
			return;
		}
		if (event.type !== "agent_end") return;
		if (this.#guidedGoalInterviewActive && event.messages.some(hasAssistantToolCall)) {
			this.#guidedGoalInterviewActive = false;
		}
		if (this.#pendingGoalContinuationTurns > 0) {
			this.#pendingGoalContinuationTurns--;
			const activity = goalContinuationActivity(event.messages);
			this.#goalSuppressNextContinuation =
				activity.length === 0 || activity === this.#previousGoalContinuationActivity;
			this.#previousGoalContinuationActivity = activity;
		} else {
			this.#resetGoalContinuationSuppression();
		}
		if (this.session.getGoalModeState()?.mode === "exiting") {
			await this.#exitGoalMode({ reason: "completed", silent: true });
			return;
		}
		this.#scheduleGoalContinuation();
		this.syncIdleMaintenanceView();
	}

	async #applyPlanModeModel(): Promise<void> {
		const currentModel = this.session.model;
		const resolved = this.session.resolveRoleModelWithThinking("plan");
		if (!resolved.model) return;
		// Only an entry captures this; role changes while planning must not overwrite it.
		this.#planModePreviousModelState = {
			...(currentModel ? { model: currentModel, identity: formatModelStringWithRouting(currentModel) } : {}),
			thinkingLevel: this.session.configuredThinkingLevel(),
		};

		await this.#applyPlanModelTransition(currentModel, resolved);
	}

	/** A plan-role reassignment during plan mode moves the active model onto it (#5657). */
	async #reapplyPlanModeModelOnRoleChange(): Promise<void> {
		if (!this.planModeEnabled) return;
		const resolved = this.session.resolveRoleModelWithThinking("plan");
		if (!resolved.model) {
			this.#clearPendingPlanModelSwitch();
			return;
		}
		await this.#applyPlanModelTransition(this.session.model, resolved);
	}

	/** Drop a stale deferred switch queued for a previous plan-role assignment (others stay). */
	#clearPendingPlanModelSwitch(): void {
		if (!this.#pendingPlanModelSwitch) return;
		this.#pendingModelSwitch = undefined;
		this.#pendingPlanModelSwitch = false;
	}

	/** Apply (or defer) the model/thinking change implied by the resolved plan role. */
	async #applyPlanModelTransition(currentModel: Model | undefined, resolved: ResolvedModelRoleValue): Promise<void> {
		const transition = resolvePlanModelTransition(currentModel, resolved, this.session.isStreaming);
		if (transition.kind !== "apply" || !transition.deferred) this.#clearPendingPlanModelSwitch();
		if (transition.kind === "thinking") {
			this.session.setThinkingLevel(transition.thinkingLevel);
		} else if (transition.kind === "apply" && transition.deferred) {
			this.#pendingModelSwitch = { model: transition.model, thinkingLevel: transition.thinkingLevel };
			this.#pendingPlanModelSwitch = true;
		} else if (transition.kind === "apply") {
			try {
				await this.session.setModelTemporary(transition.model, transition.thinkingLevel);
			} catch (error) {
				this.showWarning(`Failed to switch to plan model for plan mode: ${errorMessage(error)}`);
			}
		}
	}

	/** Apply any deferred model switch after the current stream ends. */
	async flushPendingModelSwitch(): Promise<void> {
		const pending = this.#pendingModelSwitch;
		this.#pendingModelSwitch = undefined;
		this.#pendingPlanModelSwitch = false;
		if (!pending) return;
		try {
			await this.session.setModelTemporary(pending.model, pending.thinkingLevel);
		} catch (error) {
			this.showWarning(`Failed to switch model after streaming: ${errorMessage(error)}`);
		}
	}

	async #clearTransientModeState(options?: {
		preserveVibe?: boolean;
		vibeScopeAlreadySuspended?: boolean;
		restorePlanModel?: boolean;
	}): Promise<void> {
		if (this.planModeEnabled) {
			const previousModel = this.#planModePreviousModelState;
			try {
				await this.#restorePrePlanToolPresentation();
			} finally {
				this.session.setPlanModeState(undefined);
				this.session.setPlanProposalHandler?.(null);
				this.planModeEnabled = false;
				this.planModePlanFilePath = undefined;
				this.#planModePreviousToolPresentation = undefined;
				this.#planModePreviousModelState = undefined;
				this.#pendingModelSwitch = undefined;
				this.#pendingPlanModelSwitch = false;
				this.#planModeHasEntered = false;
				this.#updatePlanModeStatus();
			}
			if (options?.restorePlanModel) await this.#restorePlanPreviousModel(previousModel ?? {});
		}

		if (this.goalModeEnabled || this.goalModePaused) {
			await this.#removeGoalToolPreservingRoster();
			this.session.setGoalModeState(undefined);
			this.#resetGoalMode(false);
		}

		if (this.tutorModeEnabled) await this.#deactivateTutor();

		if (this.vibeModeEnabled && !options?.preserveVibe) {
			const ownerScope = this.#vibeModeOwnerScope;
			// The target session's tools are already restored; the snapshot belongs to the source: strip only vibe tools.
			await this.session.removeVibeToolsPreservingActive();
			this.session.setVibeModeState(undefined);
			this.vibeModeEnabled = false;
			this.#vibeModePreviousTools = undefined;
			this.#vibeModeOwnerScope = undefined;
			if (ownerScope && !options?.vibeScopeAlreadySuspended) {
				await VibeSessionRegistry.global().suspendScope(ownerScope, this.session.asyncJobManager);
			}
			this.#updateVibeModeStatus();
		}

		if (this.preciseModeEnabled) {
			this.session.setPreciseModeState(undefined);
			this.preciseModeEnabled = false;
			this.#updatePreciseModeStatus();
		}
	}

	/** Reconcile mode state from session entries on resume/switch. */
	async #reconcileModeFromSession(options?: { preserveActiveGoal?: boolean }): Promise<void> {
		// Report only the restored result, not the cleared state in between.
		using _hold = this.#holdModeChanges();
		const vibeScopeAlreadySuspended = this.#vibeScopeSuspendedForSwitch;
		this.#vibeScopeSuspendedForSwitch = false;
		this.#guidedGoalInterviewActive = false;
		// An interview belongs to the conversation it was opened in.
		this.session.endTutorInterview();
		const sessionContext = this.sessionManager.buildSessionContext();
		const vibeSession = this.#vibeParentSession();
		const targetVibeScope = VibeSessionRegistry.global().ownerScope(vibeSession);
		const preserveVibe =
			this.vibeModeEnabled &&
			sessionContext.mode === "vibe" &&
			this.#vibeModeOwnerScope?.ownerId === targetVibeScope.ownerId &&
			this.#vibeModeOwnerScope.parentSessionId === targetVibeScope.parentSessionId &&
			this.#vibeModeOwnerScope.parentSessionFile === targetVibeScope.parentSessionFile;
		// Only a vibe -> vibe switch needs the persisted pre-vibe snapshot: the live toolset is already reduced.
		const vibeToolsetLostToTeardown = this.vibeModeEnabled && !preserveVibe;
		// A session recording no model keeps the live (transient plan-role) model: restore the pre-plan one.
		await this.#clearTransientModeState({
			preserveVibe,
			vibeScopeAlreadySuspended,
			restorePlanModel: Object.keys(sessionContext.models).length === 0,
		});
		await VibeSessionRegistry.global().rehydrate(vibeSession);
		if (sessionContext.mode === "goal" || sessionContext.mode === "goal_paused") {
			if (!cfgGoalEnabled.get(this.session.settings)) {
				this.session.goalRuntime.clearAccounting();
				this.sessionManager.appendModeChange("none");
				return;
			}
			const goal = goalFromModeData(sessionContext.modeData);
			if (!goal) {
				this.sessionManager.appendModeChange("none");
				return;
			}
			// A --no-tools session cannot run the goal; leave it journaled for a session that can.
			if (this.session.restrictToolNames) {
				this.session.goalRuntime.clearAccounting();
				return;
			}
			this.session.setGoalModeState({ enabled: sessionContext.mode === "goal", mode: "active", goal });
			const restored = await this.session.goalRuntime.onThreadResumed({
				preserveActiveGoal: options?.preserveActiveGoal,
			});
			this.goalModeEnabled = restored?.enabled === true;
			this.goalModePaused = restored?.enabled !== true && restored?.goal.status === "paused";
			// The initial active tool set never includes "goal": re-add it for this goal.
			if (restored?.goal) {
				const enabledTools = this.session.getEnabledToolNames();
				const added = !enabledTools.includes("goal");
				if (added) this.#goalToolAddedByMode = true;
				await this.session.setActiveToolsByName([...new Set([...enabledTools, "goal"])], { modeSwitch: added });
			}
			this.#updateGoalModeStatus();
			return;
		}
		this.session.goalRuntime.clearAccounting();
		if (sessionContext.mode === "tutor") {
			// A session that cannot run the mode now leaves it journaled for one that can.
			if (this.#tutorModeRefusal()) return;
			const courseId = sessionContext.modeData?.courseId;
			const course =
				typeof courseId === "string" ? await loadCourse(courseId, this.settings.getAgentDir()) : undefined;
			// A deleted course leaves nothing to restore.
			if (!course) this.sessionManager.appendModeChange("none");
			else await this.#activateTutor(await this.#rememberTutorSession(course));
			return;
		}
		if (sessionContext.mode === "vibe") {
			if (!preserveVibe) {
				await this.#enterVibeMode({
					persistModeChange: false,
					previousTools: vibeToolsetLostToTeardown
						? readPersistedToolNames(sessionContext.modeData?.previousTools)
						: undefined,
				});
			}
			return;
		}
		if (sessionContext.mode === "precise") {
			await this.#enterPreciseMode({ persistModeChange: false });
			return;
		}
		if (!cfgPlanEnabled.get(this.session.settings)) {
			// Clear stale plan mode so re-enabling the setting later does not restore an old plan session.
			if (sessionContext.mode === "plan") {
				this.sessionManager.appendModeChange("none");
			}
			return;
		}
		if (sessionContext.mode === "plan") {
			const planFilePath = sessionContext.modeData?.planFilePath as string | undefined;
			const prePlan = readPrePlanJournalData(sessionContext.modeData);
			const previousModel = prePlan
				? resolveExactModelIdentity(prePlan.identity, this.session.modelRegistry)
				: undefined;
			await this.#enterPlanMode({
				planFilePath,
				preserveRestoredModel: true,
				previousModelState: prePlan
					? {
							...(previousModel ? { model: previousModel } : {}),
							identity: prePlan.identity,
							thinkingLevel: prePlan.thinkingLevel,
						}
					: undefined,
			});
		}
	}

	/** Enter plan mode when `plan.defaultOnStartup` applies (launch and `/new`). */
	async #applyPlanModeDefault(): Promise<void> {
		if (shouldEnterPlanModeOnStartup(this.sessionManager, this.session.settings)) {
			await this.#enterPlanMode();
		}
	}

	async #enterPlanMode(options?: {
		planFilePath?: string;
		workflow?: "parallel" | "iterative";
		preserveRestoredModel?: boolean;
		previousModelState?: PlanPreModelState;
	}): Promise<void> {
		if (this.planModeEnabled) return;
		if (this.goalModeEnabled || this.goalModePaused) return this.showWarning("Exit goal mode first.");
		if (this.vibeModeEnabled) return this.showWarning("Exit vibe mode first.");
		if (this.preciseModeEnabled) return this.showWarning("Exit precise mode first.");
		if (this.#tutorEngaged) return this.showWarning(TUTOR_FIRST);
		// Plan mode ends by `propose`, which a --no-tools session does not register.
		if (this.session.restrictToolNames) {
			return this.showWarning("Plan mode is unavailable in a --no-tools session.");
		}

		const planFilePath = options?.planFilePath ?? (await this.#getPlanFilePath());
		// The plan is drafted with the built-in `write` (#3165); an extension `write` would break plan mode's
		// read-only guard, so it is dropped (#14030).
		if (!this.session.hasBuiltInTool("write") && this.session.getEnabledToolNames().includes("write")) {
			this.showWarning("Plan mode: the `write` tool is provided by an extension and stays disabled while planning.");
		}

		this.planModePlanFilePath = planFilePath;
		this.planModeEnabled = true;
		// The system prompt changes: suppress the predictable cache-miss marker on the next turn.
		this.lastAssistantUsage = undefined;
		// Recorded before the switch, so a teardown racing it still has the selection to restore.
		const snapshot = snapshotPlanTools(this.session);
		this.#planModePreviousToolPresentation = snapshot;
		try {
			await enterPlanTools(
				this.session,
				{
					enabled: true,
					planFilePath,
					workflow: options?.workflow ?? "parallel",
					reentry: this.#planModeHasEntered,
				},
				snapshot,
			);
		} catch (error) {
			this.#planModePreviousToolPresentation = undefined;
			this.planModeEnabled = false;
			throw error;
		}
		this.session.setPlanProposalHandler?.(title => this.session.preparePlanForReview(title));
		if (this.session.isStreaming) await this.session.sendPlanModeContext({ deliverAs: "steer" });
		this.#planModeHasEntered = true;
		if (options?.previousModelState) this.#planModePreviousModelState = options.previousModelState;
		// Resume already restored the active plan model.
		if (!options?.preserveRestoredModel) await this.#applyPlanModeModel();
		this.#updatePlanModeStatus();
		this.sessionManager.appendModeChange("plan", this.#planModeJournalData(planFilePath));
		this.showStatus(`Plan mode enabled. Plan file: ${planFilePath}`, feedback.state);
	}

	#planModeJournalData(planFilePath: string): Record<string, unknown> {
		const previous = this.#planModePreviousModelState;
		const identity =
			previous?.identity ?? (previous?.model ? formatModelStringWithRouting(previous.model) : undefined);
		return {
			planFilePath,
			...prePlanJournalData(identity ? { identity, thinkingLevel: previous?.thinkingLevel } : undefined),
		};
	}

	async #restorePlanPreviousModel(prev: PlanPreModelState): Promise<void> {
		if (!prev.model) return;
		if (
			this.session.model &&
			formatModelStringWithRouting(this.session.model) === formatModelStringWithRouting(prev.model)
		) {
			// Same model: setModelTemporary() would reset provider-side sessions.
			this.session.setThinkingLevel(prev.thinkingLevel);
		} else if (this.session.isStreaming) {
			this.#pendingModelSwitch = { model: prev.model, thinkingLevel: prev.thinkingLevel };
			this.#pendingPlanModelSwitch = false;
		} else {
			await this.session.setModelTemporary(prev.model, prev.thinkingLevel);
		}
	}

	/** Restores the tools plan mode replaced and clears plan state; a failed restore keeps both. */
	async #restorePrePlanToolPresentation(): Promise<void> {
		const previous = this.#planModePreviousToolPresentation;
		if (previous) await leavePlanTools(this.session, previous);
		else this.session.setPlanModeState(undefined);
	}

	async #exitPlanMode(): Promise<void> {
		this.#hidePlanReview();
		// Abort while the queue drain is paused so a queued turn starts with the normal tools.
		if (this.session.isStreaming) {
			await this.session.withQueueDrainPaused(async () => {
				await this.session.abort({ reason: USER_INTERRUPT_LABEL });
				await this.#tearDownPlanMode();
			});
		} else {
			await this.#tearDownPlanMode();
		}
		this.showStatus("Plan mode disabled.", feedback.state);
	}

	async #tearDownPlanMode(approval?: { deferModelRestore: boolean }): Promise<void> {
		if (!this.planModeEnabled) return;
		const planModeState = this.session.getPlanModeState();
		const planModeTools = this.session.getEnabledToolNames();
		const planModeMountedTools = this.session.getMountedToolCommandNames();
		const planModeModelState = this.session.model
			? { model: this.session.model, thinkingLevel: this.session.configuredThinkingLevel() }
			: undefined;
		try {
			await this.#restorePrePlanToolPresentation();
			if (this.#planModePreviousModelState && !approval?.deferModelRestore) {
				await this.#restorePlanPreviousModel(this.#planModePreviousModelState);
			}
			// A queued plan-role switch must not land after leaving plan mode, deferred restore or not (#816).
			if (this.#planModePreviousModelState) this.#clearPendingPlanModelSwitch();
		} catch (error) {
			this.session.setPlanModeState(planModeState);
			if (
				planModeModelState &&
				(!routedModelsAreEqual(this.session.model, planModeModelState.model) ||
					this.session.configuredThinkingLevel() !== planModeModelState.thinkingLevel)
			) {
				try {
					await this.#restorePlanPreviousModel(planModeModelState);
				} catch (rollbackError) {
					logger.warn("Failed to restore plan model after plan exit failure", { error: String(rollbackError) });
				}
			}
			if (
				!Bun.deepEquals(this.session.getEnabledToolNames(), planModeTools) ||
				!Bun.deepEquals(this.session.getMountedToolCommandNames(), planModeMountedTools)
			) {
				try {
					await this.session.setActiveToolPresentation(planModeTools, planModeMountedTools);
				} catch (rollbackError) {
					logger.warn("Failed to restore plan tools after plan exit failure", { error: String(rollbackError) });
				}
			}
			throw error;
		}
		this.session.setPlanProposalHandler?.(null);
		this.planModeEnabled = false;
		// The system prompt changes: suppress the predictable cache-miss marker on the next turn.
		this.lastAssistantUsage = undefined;
		this.planModePlanFilePath = undefined;
		this.#planModePreviousToolPresentation = undefined;
		if (!approval) this.#planModeHasEntered = false;
		if (!approval?.deferModelRestore || !this.#planModePreviousModelState?.model) {
			this.#planModePreviousModelState = undefined;
		}
		this.sessionManager.appendModeChange("none");
		this.#updatePlanModeStatus();
	}

	async #enterGoalMode(options: {
		objective?: string;
		tokenBudget?: number;
		resume?: boolean;
		silent?: boolean;
	}): Promise<void> {
		using _hold = this.#holdModeChanges();
		if (this.goalModeEnabled) return;
		if (this.planModeEnabled) return this.showWarning("Exit plan mode first.");
		if (this.vibeModeEnabled) return this.showWarning("Exit vibe mode first.");
		if (this.preciseModeEnabled) return this.showWarning("Exit precise mode first.");
		if (this.#tutorEngaged) return this.showWarning(TUTOR_FIRST);
		// Goal mode runs through the `goal` tool, which a --no-tools session does not register.
		if (this.session.restrictToolNames) {
			return this.showWarning("Goal mode is unavailable in a --no-tools session.");
		}
		const enabledTools = this.session.getEnabledToolNames();
		const goalTools = [...new Set([...enabledTools, "goal"])];
		const ownedGoalTool = this.#goalToolAddedByMode;
		if (!enabledTools.includes("goal")) this.#goalToolAddedByMode = true;
		let state: GoalModeState | undefined;
		try {
			state = options.resume
				? await this.session.goalRuntime.resumeGoal()
				: await this.session.goalRuntime.createGoal({
						objective: options.objective ?? "",
						tokenBudget: options.tokenBudget,
					});
			await this.session.setActiveToolsByName(goalTools, { modeSwitch: !enabledTools.includes("goal") });
		} catch (error) {
			this.#goalToolAddedByMode = ownedGoalTool;
			// The journaled goal must not stay active without its tool, or every later entry is refused.
			if (state) {
				const runtime = this.session.goalRuntime;
				await (options.resume ? runtime.pauseGoal() : runtime.dropGoal()).catch((rollbackError: unknown) =>
					logger.warn("Failed to roll back goal after tool activation failed", { error: String(rollbackError) }),
				);
			}
			throw error;
		}
		this.goalModePaused = false;
		this.session.setGoalModeState(state);
		this.goalModeEnabled = true;
		this.#resetGoalContinuationSuppression();
		this.#updateGoalModeStatus();
		if (this.session.isStreaming) await this.session.sendGoalModeContext({ deliverAs: "steer" });
		if (!options.silent)
			this.showStatus(options.resume ? "Goal mode resumed." : "Goal mode enabled.", feedback.state);
	}

	/** Why tutor mode cannot start now, if it cannot. */
	#tutorModeRefusal(): string | undefined {
		if (!cfgTutorEnabled.get(this.session.settings)) {
			return "Tutor mode is disabled. Enable it in settings (tutor.enabled).";
		}
		// Progress is recorded through the `tutor` tool, which a --no-tools session does not register.
		if (this.session.restrictToolNames) return "Tutor mode is unavailable in a --no-tools session.";
		if (this.planModeEnabled) return "Exit plan mode first.";
		if (this.goalModeEnabled || this.goalModePaused) return "Exit goal mode first.";
		if (this.vibeModeEnabled) return "Exit vibe mode first.";
		if (this.preciseModeEnabled) return "Exit precise mode first.";
		return undefined;
	}

	/**
	 * Note in the course's file that this session is where it is being taught, so `/tutor` can offer
	 * to continue this conversation later. A session that keeps no file leaves the course as it is.
	 */
	async #rememberTutorSession(course: TutorCourse): Promise<TutorCourse> {
		const session = this.sessionManager.getSessionFile();
		if (!session || course.session === session) return course;
		const agentDir = this.settings.getAgentDir();
		try {
			return await updateCourseInTurn(course.id, agentDir, async (stored, save) =>
				stored ? save({ ...stored, session }) : course,
			);
		} catch (error) {
			logger.warn("Could not note the tutor course's session", { course: course.id, error: String(error) });
			return course;
		}
	}

	/**
	 * Reopen the session `course` was last taught in. That session's journal turns tutor mode back on;
	 * one that had left the mode gets it turned on here.
	 */
	async #continueTutorConversation(course: TutorCourse, session: string): Promise<void> {
		let switched = false;
		try {
			switched = await this.#selectorController.handleResumeSession(session, { followContinuation: true });
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
		if (!switched) return;
		if (this.session.getTutorCourse()?.id === course.id) return;
		const refusal = this.#tutorModeRefusal();
		if (refusal) {
			this.showWarning(refusal);
			return;
		}
		if (this.tutorModeEnabled) await this.#deactivateTutor();
		if (!(await this.#activateTutor(await this.#rememberTutorSession(course)))) return;
		this.sessionManager.appendModeChange("tutor", { courseId: course.id });
		this.showStatus(`Tutor mode on: ${tutorLabel(course.topic)}`, feedback.state);
	}

	/** Tutor mode is on, or a `/tutor new` interview is open: both keep the other modes out. */
	get #tutorEngaged(): boolean {
		return this.tutorModeEnabled || this.session.isTutorInterviewLive();
	}

	/** Give the session `course` and its `tutor` tool; false when the tool is not registered in this session. */
	async #activateTutor(course: TutorCourse): Promise<boolean> {
		const enabledTools = this.session.getEnabledToolNames();
		if (!enabledTools.includes("tutor")) {
			await this.session.setActiveToolsByName([...enabledTools, "tutor"], { modeSwitch: true });
			// Registered at session start only: `tutor.enabled` turned on mid-session has no tool yet.
			if (!this.session.getEnabledToolNames().includes("tutor")) return false;
			this.#tutorToolAddedByMode = true;
		}
		// Before the course reaches the session: its listener journals a course that turns the mode on by itself.
		this.tutorModeEnabled = true;
		// A course chosen by hand replaces an interview that had not created one.
		this.session.endTutorInterview();
		this.session.setTutorCourse(course);
		return true;
	}

	/**
	 * Draw the session's course in the docked map and mark the subskill the lesson is on. A course that
	 * arrives while the mode is off was created by the `/tutor new` interview: the mode starts here.
	 */
	#onTutorCourseChanged(course: TutorCourse | undefined): void {
		const map = this.hud.tutor;
		const previous = map.course.peek();
		map.course.set(course);
		if (!course) {
			map.focus.set(undefined);
			return;
		}
		const before = previous?.id === course.id ? previous.subskills : undefined;
		const moved = course.subskills.find(skill => {
			const was = before?.find(entry => entry.name === skill.name);
			return was !== undefined && (was.level !== skill.level || was.evidence !== skill.evidence);
		});
		const shown = course.subskills.some(skill => skill.name === map.focus.peek());
		if (moved) map.focus.set(moved.name);
		else if (!before || !shown) map.focus.set(course.subskills.find(skill => skill.level < course.target)?.name);
		if (this.tutorModeEnabled) return;
		this.tutorModeEnabled = true;
		void this.#rememberTutorSession(course);
		this.sessionManager.appendModeChange("tutor", { courseId: course.id });
		this.showStatus(`Tutor mode on: ${tutorLabel(course.topic)}`, feedback.state);
	}

	/** `/tutor new`: have the agent interview the user, then create the course with the `tutor` tool. */
	async #startTutorInterview(initial: string): Promise<void> {
		if (this.#tutorEngaged) {
			this.showWarning(
				this.tutorModeEnabled
					? "Leave the current course first (/tutor off)."
					: "An interview is already open; cancel it with /tutor off.",
			);
			return;
		}
		// The interview ends with `tutor create`; leaving the mode drops only the tool this added.
		const enabledTools = this.session.getEnabledToolNames();
		if (!enabledTools.includes("tutor")) {
			await this.session.setActiveToolsByName([...enabledTools, "tutor"], { modeSwitch: true });
			if (!this.session.getEnabledToolNames().includes("tutor")) {
				this.showWarning("Tutor mode needs a new session after tutor.enabled is turned on.");
				return;
			}
			this.#tutorToolAddedByMode = true;
		}
		// A hidden brief the session keeps out of the journal and drops when the interview ends; the
		// interview itself is the visible conversation.
		await this.session.startTutorInterview(
			renderTutorInterview(initial, this.session.getActiveToolNames().includes("ask")),
		);
	}

	/** `/tutor terms`: the current course's glossary in a lesson, every course's outside one. */
	async #showTutorTerms(): Promise<void> {
		const active = this.session.getTutorCourse();
		const courses = active ? [active] : await listCourses(this.settings.getAgentDir());
		const groups = tutorTermGroups(courses, !active);
		this.showCommandReport({
			title: active ? `Terms · ${tutorLabel(active.topic)}` : "Terms · all courses",
			body: () => TutorTerms({ groups }),
		});
	}

	/** Take the course and tutor mode's own tool change back out of the session. */
	async #deactivateTutor(): Promise<void> {
		if (this.#tutorToolAddedByMode) {
			const liveTools = this.session.getEnabledToolNames();
			if (liveTools.includes("tutor")) {
				await this.session.setActiveToolsByName(liveTools.filter(name => name !== "tutor"));
			}
			this.#tutorToolAddedByMode = false;
		}
		this.session.endTutorInterview();
		this.session.setTutorCourse(undefined);
		this.tutorModeEnabled = false;
	}

	/**
	 * `/tutor`: bare opens the course dashboard, `new` interviews the user before creating a course, `off`
	 * leaves the mode, `map` folds or unfolds the docked subskill rows, `terms` shows the glossary, and
	 * anything else names a topic, resuming the course on it or starting one. Returns the message that
	 * opens the lesson.
	 */
	async handleTutorCommand(args: string): Promise<string | undefined> {
		using _hold = this.#holdModeChanges();
		const topic = args.trim();
		const [verb = "", ...words] = topic.split(/\s+/);
		if (topic.toLowerCase() === "off") {
			if (this.tutorModeEnabled) {
				await this.#deactivateTutor();
				this.sessionManager.appendModeChange("none");
				this.showStatus("Tutor mode off.", feedback.state);
			} else if (this.session.isTutorInterviewLive()) {
				// An interview that has not created its course yet: its brief leaves history with it.
				await this.#deactivateTutor();
				this.showStatus("Tutor interview cancelled.", feedback.state);
			} else this.showStatus("Tutor mode is not on.");
			return undefined;
		}
		if (topic.toLowerCase() === "terms") {
			await this.#showTutorTerms();
			return undefined;
		}
		if (topic.toLowerCase() === "map") {
			const expanded = this.hud.tutor.expanded;
			expanded.set(!expanded.peek());
			return undefined;
		}
		const refusal = this.#tutorModeRefusal();
		if (refusal) {
			this.showWarning(refusal);
			return undefined;
		}
		if (verb.toLowerCase() === "new") {
			await this.#startTutorInterview(words.join(" "));
			return undefined;
		}
		const agentDir = this.settings.getAgentDir();
		let course: TutorCourse | undefined;
		let created = false;
		if (topic) {
			const wanted = topic.toLowerCase();
			course = (await listCourses(agentDir)).find(known => known.topic.toLowerCase() === wanted);
			if (!course) {
				course = await createCourse(topic, this.sessionManager.getCwd(), agentDir);
				created = true;
			}
		} else {
			const choice = await presentTutorDashboard(this.shell, {
				list: () => listCourses(agentDir),
				remove: async id => {
					if (this.session.getTutorCourse()?.id === id) {
						await this.#deactivateTutor();
						this.sessionManager.appendModeChange("none");
					}
					await deleteCourse(id, agentDir);
				},
				hasConversation: async known =>
					known.session !== undefined &&
					known.session !== this.sessionManager.getSessionFile() &&
					(await Bun.file(known.session).exists()),
				activeId: this.session.getTutorCourse()?.id,
			});
			if (!choice) return undefined;
			course = await loadCourse(choice.id, agentDir);
			if (!course) {
				this.showWarning("That course no longer exists.");
				return undefined;
			}
			if (choice.conversation && course.session) {
				await this.#continueTutorConversation(course, course.session);
				return undefined;
			}
		}
		course = await this.#rememberTutorSession(course);
		if (!(await this.#activateTutor(course))) {
			if (created) await deleteCourse(course.id, agentDir);
			this.showWarning("Tutor mode needs a new session after tutor.enabled is turned on.");
			return undefined;
		}
		this.sessionManager.appendModeChange("tutor", { courseId: course.id });
		this.showStatus(`Tutor mode on: ${tutorLabel(course.topic)}`, feedback.state);
		// A running turn takes the lesson's opening as a steer, which carries no mode context of its own.
		if (this.session.isStreaming) await this.session.sendTutorModeContext({ deliverAs: "steer" });
		return renderTutorKickoff(course);
	}

	/** Undo only goal mode's own tool change; tools registered or enabled after entry stay live. */
	async #removeGoalToolPreservingRoster(): Promise<void> {
		if (!this.#goalToolAddedByMode) return;
		const liveTools = this.session.getEnabledToolNames();
		if (liveTools.includes("goal")) {
			await this.session.setActiveToolsByName(liveTools.filter(name => name !== "goal"));
		}
	}

	async #exitGoalMode(options?: {
		silent?: boolean;
		paused?: boolean;
		reason?: "completed" | "paused" | "dropped";
	}): Promise<void> {
		using _hold = this.#holdModeChanges();
		// Not gated on goalModeEnabled: a pause's goal_updated clears that flag before this runs.
		await this.#removeGoalToolPreservingRoster();
		const currentState = this.session.getGoalModeState();
		if (options?.reason === "completed") {
			this.session.setGoalModeState(undefined);
			this.sessionManager.appendModeChange("none");
			this.sessionManager.appendCustomEntry("goal-completed", {
				objective: currentState?.goal?.objective,
				tokensUsed: currentState?.goal?.tokensUsed,
				tokenBudget: currentState?.goal?.tokenBudget,
				timeUsedSeconds: currentState?.goal?.timeUsedSeconds,
			});
		}
		this.#resetGoalMode(options?.paused ?? false);
		if (options?.silent) return;
		if (options?.reason === "completed") this.showStatus("Goal mode completed.", feedback.receipt);
		else if (options?.reason === "dropped") this.showStatus("Goal dropped.", feedback.state);
		else this.showStatus(options?.paused ? "Goal mode paused." : "Goal mode disabled.", feedback.state);
	}

	/** Leave goal mode (optionally paused): continuation state cleared, status refreshed. */
	#resetGoalMode(paused: boolean): void {
		this.goalModeEnabled = false;
		this.goalModePaused = paused;
		this.#goalToolAddedByMode = false;
		this.#pendingGoalContinuationTurns = 0;
		this.#resetGoalContinuationSuppression();
		this.cancelGoalContinuation();
		this.syncIdleMaintenanceView();
		this.#updateGoalModeStatus();
	}

	async #hasPlanModeDraftContent(planFilePath: string): Promise<boolean> {
		const candidates = new Set<string>([planFilePath, ...(await listPlanFiles(this.#planFileOptions()))]);
		for (const candidate of candidates) {
			const content = await this.#readPlanFile(candidate);
			if (content !== null && content.trim().length > 0) return true;
		}
		return false;
	}

	/** Show the plan review; resolves with the picked choice id, or undefined when cancelled. */
	showPlanReview(
		planContent: string,
		title: string,
		options: readonly PlanReviewOverlayChoice[],
		dialogOptions?: {
			helpText?: string;
			/** Refine, offered while the plan has feedback. */
			refine?: { id: string; label: string };
			/** Save with the overlay's current plan text; the review stays open. */
			onSave?: (content: string) => void;
			onExternalEditor?: () => void;
			onPlanEdited?: (content: string) => void;
			onFeedbackChange?: (feedback: string) => void;
			annotationState?: PlanReviewAnnotationState;
			onAnnotationStateChange?: (state: PlanReviewAnnotationState) => void;
			initialIndex?: number;
			/** Called once, with the settled choice, when the review overlay is hidden. */
			onClose?: (choice: string | undefined) => void;
		},
		extra?: { slider?: HookSelectorSlider },
	): Promise<string | undefined> {
		this.#hidePlanReview();
		const pending = this.#pendingPlanReview;
		const owner = pending ?? {};
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		let settled = false;
		let picked: string | undefined;
		const finish = (choice: string | undefined): void => {
			if (settled) return;
			settled = true;
			picked = choice;
			if (this.#planReviewOwner === owner) {
				this.#planReviewCancel = undefined;
				this.#planReviewPick = undefined;
			}
			if (pending && this.#pendingPlanReview === pending) this.#pendingPlanReview = undefined;
			this.syncIdleMaintenanceView();
			resolve(choice);
		};
		this.#planReviewOwner = owner;
		this.#planReviewCancel = () => finish(undefined);
		this.#planReviewPick = choice => model.selectOption(choice);
		const onClose = dialogOptions?.onClose;
		this.#planReviewOnHide = onClose ? () => onClose(picked) : undefined;
		const externalEditorKey = this.keybindings.keysFor("app.editor.external")[0];
		const model = new PlanReviewModel(
			planContent,
			{
				promptTitle: title,
				options,
				...(dialogOptions?.refine ? { refine: dialogOptions.refine } : {}),
				...(dialogOptions?.helpText ? { helpText: dialogOptions.helpText } : {}),
				...(dialogOptions?.initialIndex !== undefined ? { initialIndex: dialogOptions.initialIndex } : {}),
				...(extra?.slider ? { slider: extra.slider } : {}),
				...(externalEditorKey
					? { externalEditorLabel: actionKey("app.editor.external", this.keybindings), externalEditorKey }
					: {}),
				...(dialogOptions?.annotationState ? { annotationState: dialogOptions.annotationState } : {}),
				cancelKey: appInterruptKeys(this.keybindings)[0] ?? "escape",
			},
			{
				onPick: choice => finish(choice),
				onCancel: () => finish(undefined),
				onSave: dialogOptions?.onSave,
				onCopyPlan: content => void this.#copyPlanToClipboard(content),
				onExternalEditor: dialogOptions?.onExternalEditor,
				onAnnotationExternalEditor: (draft, commit) => void this.#openPlanAnnotationInExternalEditor(draft, commit),
				onPlanEdited: dialogOptions?.onPlanEdited,
				onFeedbackChange: dialogOptions?.onFeedbackChange,
				onAnnotationStateChange: dialogOptions?.onAnnotationStateChange,
			},
			{ theme: currentTheme, size: () => this.shell.size() },
		);
		this.#planReview = model;
		this.#planReviewOverlayHandle = showSheet(this.shell, planReviewSheet(model), () => jsx(PlanReview, { model }), {
			mouse: "any",
		});
		this.syncIdleMaintenanceView();
		if (cfgCompletionNotify.get(settings) !== "off") {
			notifyTerminal({
				title: this.sessionManager.getSessionName() || "omp",
				body: "Plan ready for approval",
				type: "completion",
				actions: "focus",
			});
		}
		return promise;
	}

	#hidePlanReview(owner?: object): void {
		if (owner !== undefined && this.#planReviewOwner !== owner) return;
		this.#planReviewCancel?.();
		const onHide = this.#planReviewOnHide;
		this.#planReviewCancel = undefined;
		this.#planReviewPick = undefined;
		this.#planReviewOnHide = undefined;
		this.#planReviewOverlayHandle?.close();
		this.#planReviewOverlayHandle = undefined;
		this.#planReview = undefined;
		this.#planReviewOwner = undefined;
		onHide?.();
	}

	/** The open plan review awaiting an answer, as `plan_review_requested` reported it: backs `ctx.getPendingPlanReview`. */
	getPendingPlanReview(): PlanReviewRequestedEvent | undefined {
		const request = this.#pendingPlanReview?.request;
		return request ? structuredClone(request) : undefined;
	}

	/**
	 * Answer the open plan review as if the operator picked `choice` (backs `ctx.resolvePlanReview`). `input.role`
	 * moves an approval's execution tier first; `save` writes the plan and leaves the review open.
	 */
	resolvePlanReview(
		reviewId: string,
		choice: PlanReviewChoice,
		input?: { feedback?: string; role?: string },
	): boolean {
		const pending = this.#pendingPlanReview;
		const pick = this.#planReviewPick;
		if (!pending || pending.request.reviewId !== reviewId || !pick) return false;
		const option = pending.request.options.find(item => item.id === choice);
		if (!option) return false;
		const feedback = input?.feedback;
		if (choice === "refine" && !feedback?.trim()) return false;
		if (input?.role !== undefined) {
			// The tier decides availability (keep-context is measured against its window).
			const approves = choice === "execute" || choice === "compact" || choice === "keep";
			if (!approves || !pending.selectTier?.(input.role, choice)) return false;
		} else if (option.disabled) {
			return false;
		}
		if (choice === "save") {
			pending.save();
			return true;
		}
		pending.remote = { choice, feedback };
		if (pick(choice)) return true;
		pending.remote = undefined;
		return false;
	}

	/** The keep-context approval, measured against `executionModel`'s window; disabled past the threshold. */
	#planKeepContextChoice(executionModel: Model | undefined): {
		option: PlanReviewOption;
		choice: PlanReviewOverlayChoice;
	} {
		const contextWindow = executionModel?.contextWindow;
		const usage =
			typeof contextWindow === "number"
				? this.session.getContextUsage({ contextWindow })
				: this.session.getContextUsage();
		// The context carried over (`~378k / 1m`), when known.
		const meta = usage
			? `~${formatContextTokenCount(usage.tokens)} / ${formatContextTokenCount(usage.contextWindow)}`
			: undefined;
		const disabled = usage !== undefined && usage.percent > PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT;
		return {
			option: {
				id: "keep",
				label: meta ? `Approve and keep context (${meta})` : "Approve and keep context",
				disabled,
			},
			choice: {
				id: "keep",
				label: "Approve and keep context",
				meta,
				disabled: disabled ? `Context is over ${PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT}% full` : undefined,
			},
		};
	}

	/** Apply the `tui.vimMode` settings to the composer and route its clipboard registers and history search. */
	#applyVimModeSetting(): void {
		const composer = this.composer;
		const vim = this.dialogVim();
		composer.onYank =
			vim &&
			((text, register, payload) => {
				if (register !== "+" && register !== "*" && !cfgTuiVimYankToClipboard.get(settings)) return;
				void this.#inputController.copyRichText(payload?.richText ?? text, payload?.images).catch(error => {
					logger.debug("Vim yank clipboard copy failed", { error: errorMessage(error) });
				});
			});
		composer.readRichClipboard =
			vim &&
			(async () => {
				const payload = await this.#inputController.readRichClipboard();
				return payload && { richText: payload.richText, images: payload.images ?? [] };
			});
		composer.onHistorySearch = () => this.showHistorySearch();
		composer.onUpFromTop = () => this.focusAsk();
		composer.setVimStartMode(cfgTuiVimStartMode.get(settings));
		composer.setVim(cfgTuiVimMode.get(settings));
		this.#vimSettings.set(this.#vimSettings.peek() + 1);
	}

	/** Bumped when a Vim setting changes, so the status line re-reads them. */
	readonly #vimSettings = signal(0);

	/** Vim for a dialog's text box while `tui.vimMode` is on: the start mode and the clipboard registers. */
	dialogVim(): DialogVim | undefined {
		if (!cfgTuiVimMode.get(settings)) return undefined;
		return {
			startMode: () => cfgTuiVimStartMode.get(settings),
			onYank: (text, register) => {
				if (register === "+" || register === "*" || cfgTuiVimYankToClipboard.get(settings))
					void this.#copyYankToClipboard(text);
			},
			readClipboard: readTextFromClipboard,
		};
	}

	/** Follow the composer's Vim mode into the status line's `vim` segment, the border and the cursor shape. */
	#syncVimStatus(): void {
		this.#effect(() => {
			this.#vimSettings();
			const mode = this.composer.vimMode();
			const pending = this.composer.vimPendingText();
			const selectedLines = this.composer.vimSelectedLines();
			const display = cfgTuiVimModeDisplay.get(settings);
			const showCommand = cfgTuiVimShowCommand.get(settings);
			untrack(() => {
				this.statusLine.setModes({
					vim: mode === null ? undefined : { mode, pending: showCommand ? pending : "", selectedLines, display },
				});
				this.shell.host?.driver.setCursorShape(mode === null ? "default" : mode === "insert" ? "bar" : "block");
				this.updateEditorBorderColor();
			});
		});
	}

	/** Bumped by every pin-state write so a slower pins-file read can't overwrite a newer update. */
	#pinStateGeneration = 0;

	/** Reload the pinned set from disk (startup and session switch). */
	async #syncSessionPinned(): Promise<void> {
		const generation = ++this.#pinStateGeneration;
		const pinnedIds = await loadPinnedSessionIds();
		if (generation !== this.#pinStateGeneration) return;
		this.#pinnedSessionIds = new Set(pinnedIds);
		this.#syncPinned();
	}

	applySessionPin(sessionId: string, pinned: boolean): void {
		this.#pinStateGeneration++;
		const next = new Set(this.#pinnedSessionIds);
		if (pinned) next.add(sessionId);
		else next.delete(sessionId);
		this.#pinnedSessionIds = next;
		this.#syncPinned();
	}

	#pinnedSessionIds: ReadonlySet<string> = new Set();

	get #sessionPinned(): boolean {
		return this.#pinnedSessionIds.has(this.sessionManager.getSessionId());
	}

	#syncPinned(): void {
		this.statusLine.setModes({ pinned: this.#sessionPinned });
	}

	async #copyYankToClipboard(content: string): Promise<void> {
		try {
			await copyToClipboard(content);
		} catch (error) {
			// Best-effort (the internal register has it); a per-yank warning would spam headless sessions.
			logger.debug("Vim yank clipboard copy failed", { error: errorMessage(error) });
		}
	}

	async #copyPlanToClipboard(content: string): Promise<void> {
		try {
			await copyToClipboard(content);
			this.showStatus("Copied plan to clipboard", feedback.receipt);
		} catch (error) {
			this.showWarning(`Failed to copy plan to clipboard: ${errorMessage(error)}`);
		}
	}

	async #promptPlanSavePath(planContent: string, title: string): Promise<string | undefined> {
		let suggestedPath = planSaveFileName(title);
		const suggested = signal(suggestedPath);
		const excerpt = planSaveTitleExcerpt(planContent);
		if (excerpt) {
			void this.session
				.generateTitle(excerpt, PLAN_FILENAME_SYSTEM_PROMPT)
				.then(generatedTitle => {
					if (!generatedTitle) return;
					suggestedPath = planSaveFileName(generatedTitle);
					suggested.set(suggestedPath);
				})
				.catch(error => logger.debug("plan-save: filename generation failed", { error: errorMessage(error) }));
		}
		const { promise, resolve } = Promise.withResolvers<PlanSaveOverlayResult | undefined>();
		let result: PlanSaveOverlayResult | undefined;
		const handle = showSheet(
			this.shell,
			PLAN_SAVE_SHEET,
			() =>
				jsx(PlanSave, {
					suggestedPath: suggested,
					onDone: (value: PlanSaveOverlayResult | undefined) => {
						result = value;
						handle.close();
					},
				}),
			{
				focus: root => root.children().find(node => node.kind === "input") ?? root,
				onClose: () => resolve(result),
			},
		);
		return (await promise)?.path;
	}

	/** Export the plan to a chosen or preset path without resolving the review. */
	async #savePlan(planContent: string, title: string, presetPath?: string): Promise<void> {
		const review = presetPath === undefined ? this.#planReview : undefined;
		const selectedPath = presetPath ?? (await this.#promptPlanSavePath(planContent, title));
		if (!selectedPath) return;

		let destination: string;
		try {
			destination = resolveToCwd(selectedPath, this.sessionManager.getCwd());
		} catch (error) {
			this.showError(`Invalid plan save path: ${errorMessage(error)}`);
			return;
		}
		try {
			await Bun.write(destination, planContent);
		} catch (error) {
			this.showError(`Failed to save plan to ${shortenPath(destination)}: ${errorMessage(error)}`);
			return;
		}
		const message = `Saved plan to ${shortenPath(destination)}`;
		if (review && this.#planReview === review && !this.shell.native()) review.setSaveNotice(message);
		this.showStatus(message, feedback.receipt);
	}

	async #openPlanInExternalEditor(planFilePath: string): Promise<void> {
		const editorCmd = getEditorCommand();
		if (!editorCmd) {
			this.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		const resolvedPath = this.#resolvePlanFilePath(planFilePath);
		let currentText: string;
		try {
			currentText = await Bun.file(resolvedPath).text();
		} catch (error) {
			if (isEnoent(error)) {
				this.showError(`Plan file not found at ${planFilePath}`);
				return;
			}
			this.showWarning(`Failed to open external editor: ${errorMessage(error)}`);
			return;
		}

		try {
			const result = await this.suspend(() =>
				openInEditor(editorCmd, currentText, {
					extension: path.extname(resolvedPath) || ".md",
					trimTrailingNewline: false,
				}),
			);
			if (result !== null) {
				await Bun.write(resolvedPath, result);
				this.#planReview?.setPlanContent(result);
			}
		} catch (error) {
			this.showWarning(`Failed to open external editor: ${errorMessage(error)}`);
		}
	}

	async #openPlanAnnotationInExternalEditor(draft: string, commit: (text: string | null) => void): Promise<void> {
		const editorCmd = getEditorCommand();
		if (!editorCmd) {
			this.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		try {
			const result = await this.suspend(() => openInEditor(editorCmd, draft, { extension: ".md" }));
			if (result !== null) commit(result);
		} catch (error) {
			this.showWarning(`Failed to open external editor: ${errorMessage(error)}`);
		}
	}

	async #applyPlanExecutionModel(entry: ResolvedRoleModel | undefined): Promise<void> {
		if (!entry) return;
		try {
			await this.session.applyRoleModel(entry);
			this.statusLine.refresh();
			this.updateEditorBorderColor();
		} catch (error) {
			this.showWarning(`Could not switch to the ${entry.role} model: ${errorMessage(error)}`);
		}
	}

	#resolveLocalRoot(): string {
		return path.resolve(resolveLocalRoot(this.#planFileOptions().localProtocolOptions));
	}

	async #approvePlan(
		planContent: string,
		options: {
			planFilePath: string;
			title: string;
			preserveContext?: boolean;
			compactBeforeExecute?: boolean;
			executionModel?: ResolvedRoleModel;
			reviewOwner: object;
		},
	): Promise<boolean> {
		const previousPresentation = this.#planModePreviousToolPresentation ?? snapshotPlanTools(this.session);

		// Silence the abort the compaction transition raises; the `finally` clears the flag on every outcome.
		if (options.compactBeforeExecute) this.session.markPlanInternalAbortPending();
		let compactOutcome: CompactionOutcome | undefined;
		// One-shot post-compaction model transition: the picked tier, else the deferred pre-plan restore. A failed
		// compaction stays on the plan model (the context is intact). The tier applies even when plan mode
		// recorded no pre-plan model, e.g. without a plan role (#22392).
		let modelTransitioned = false;
		const transitionModel = async (outcome: CompactionOutcome | undefined): Promise<void> => {
			if (modelTransitioned || outcome === "failed") return;
			modelTransitioned = true;
			const deferredPrev = this.#planModePreviousModelState;
			this.#planModePreviousModelState = undefined;
			if (options.executionModel) await this.#applyPlanExecutionModel(options.executionModel);
			else if (deferredPrev) await this.#restorePlanPreviousModel(deferredPrev);
		};
		try {
			await this.#tearDownPlanMode({ deferModelRestore: options.compactBeforeExecute === true });

			if (!options.preserveContext) {
				const oldLocalRoot = this.#resolveLocalRoot();
				await this.handleClearCommand();
				const newLocalRoot = this.#resolveLocalRoot();
				await copyLocalArtifacts(oldLocalRoot, newLocalRoot);
				const newLocalPath = this.#resolvePlanFilePath(options.planFilePath);
				await fs.mkdir(path.dirname(newLocalPath), { recursive: true });
				await fs.writeFile(newLocalPath, planContent);
			} else if (options.compactBeforeExecute) {
				// Distill the plan-mode transcript so the plan-approved prompt lands as a fresh cache anchor.
				const compactionPrompt = prompt.render(planModeCompactInstructionsPrompt, {
					planFilePath: options.planFilePath,
				});
				// Pinned before compaction so messages queued during it see the approved plan.
				this.session.setPlanReferencePath(options.planFilePath);
				// `internalGuidance`, not `customInstructions`, which extensions read as user focus (#4359).
				const readerModel =
					options.executionModel?.model ?? this.#planModePreviousModelState?.model ?? this.session.model;
				compactOutcome = await this.handleCompactCommand(undefined, undefined, transitionModel, {
					internalGuidance: compactionPrompt,
					readerModel,
				});
			}
		} finally {
			this.session.clearPlanInternalAbortPending();
		}

		// Force-enable `read` so the durable local:// plan stays reachable.
		const executionTools = previousPresentation.enabled.includes("read")
			? previousPresentation.enabled
			: [...previousPresentation.enabled, "read"];
		await this.session.restoreNonMCPToolPresentation(
			executionTools,
			previousPresentation.mounted,
			previousPresentation.registered,
		);
		this.session.setPlanReferencePath(options.planFilePath);
		this.sessionManager.appendModeChange("none", { approvedPlanFilePath: options.planFilePath });
		try {
			const autosaved = await autosaveApprovedPlan({
				settings: this.session.settings,
				cwd: this.sessionManager.getCwd(),
				title: options.title,
				planContent,
			});
			if (autosaved) {
				const displayPath = truncateToWidth(replaceTabs(shortenPath(autosaved)), TRUNCATE_LENGTHS.CONTENT);
				this.showStatus(`Saved plan to ${displayPath}.`, feedback.receipt);
			}
		} catch (error) {
			const detail = truncateToWidth(
				shortenEmbeddedPaths(
					replaceTabs(errorMessage(error))
						.replace(/[\r\n]+/g, " ")
						.trim(),
				),
				TRUNCATE_LENGTHS.CONTENT,
			);
			this.showWarning(`Failed to autosave plan: ${detail}`);
		}

		// Idempotent re-run of the compact path's before-flush transition (covers compaction never running); a
		// cancelled compaction still leaves the plan model, only the approval stands.
		if (options.compactBeforeExecute) {
			await transitionModel(compactOutcome);
		} else {
			await this.#applyPlanExecutionModel(options.executionModel);
		}

		if (compactOutcome === "cancelled") {
			// Honor the abort; the plan reference stays unsent so the next prompt injects it.
			this.showWarning(
				"Plan approved, but compaction was cancelled — execution not dispatched. Submit a turn to continue.",
			);
			return false;
		}

		// The synthetic prompt bypasses title generation: seed an auto-name from the plan title.
		const seededName = humanizePlanTitle(options.title);
		if (!$env.PI_NO_TITLE && seededName && !this.sessionManager.getSessionName()) {
			await this.sessionManager.setSessionName(seededName, "auto");
		}

		this.session.markPlanReferenceSent();
		const planModePrompt = prompt.render(planModeApprovedPrompt, {
			planFilePath: options.planFilePath,
			planContent,
			contextPreserved: options.preserveContext === true,
			tools: this.session.getEnabledToolNames(),
		});
		// Hide right before the execution turn queues (#5688): the prompt blocks for the whole run, and earlier
		// restored focus could let keystrokes submit ahead of it. The owner-bound hide is idempotent.
		this.#hidePlanReview(options.reviewOwner);
		// A turn queued during compaction may already run: queue the directive behind it as a follow-up.
		if (this.session.isStreaming) {
			await this.session.followUp(planModePrompt, undefined, { synthetic: true });
		} else {
			try {
				await this.session.prompt(planModePrompt, { synthetic: true });
			} catch (error) {
				if (!(error instanceof AgentBusyError)) throw error;
				await this.session.followUp(planModePrompt, undefined, { synthetic: true });
			}
		}
		return true;
	}
	async #abortPlanApprovalTurnSilently(): Promise<void> {
		this.session.markPlanInternalAbortPending();
		try {
			await this.session.abort();
		} finally {
			this.session.clearPlanInternalAbortPending();
		}
	}

	async handlePlanModeCommand(initialPrompt?: string, input?: ModePromptInput): Promise<boolean> {
		// Refused here, before the prompt that came with the command can be sent.
		if (this.#tutorEngaged) {
			this.showWarning(TUTOR_FIRST);
			return false;
		}
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning("Exit goal mode first.");
			return false;
		}
		if (this.vibeModeEnabled) {
			this.showWarning("Exit vibe mode first.");
			return false;
		}
		if (this.preciseModeEnabled) {
			this.showWarning("Exit precise mode first.");
			return false;
		}
		if (this.planModeEnabled) {
			const planFilePath = this.planModePlanFilePath ?? (await this.#getPlanFilePath());
			if (await this.#hasPlanModeDraftContent(planFilePath)) {
				const confirmed = await this.showHookConfirm(
					"Exit plan mode?",
					"This exits plan mode without approving a plan.",
					undefined,
					{ kind: "user" },
				);
				if (!confirmed) return false;
			}
			await this.#exitPlanMode();
			return false;
		}
		if (!cfgPlanEnabled.get(this.session.settings)) {
			this.showWarning("Plan mode is disabled. Enable it in settings (plan.enabled).");
			return false;
		}
		await this.#enterPlanMode();
		if (!initialPrompt && !input?.richText?.length) return false;
		const text = initialPrompt ?? "";
		if (isKnownSkillCommand(this, text)) {
			await invokeSkillCommandFromText(this, text, "steer", {
				images: input?.images,
				richText: input?.richText,
				propagateErrors: true,
			});
			return true;
		}
		return this.#dispatchModePrompt(text, input);
	}

	/** Submit a mode command's prompt: steered into a streaming turn, else through the input waiter. */
	async #dispatchModePrompt(text: string, input: ModePromptInput | undefined): Promise<boolean> {
		if (!this.session.isStreaming) return this.#submitViaWaiter(text, input);
		await this.#steerPrompt(text, input);
		return true;
	}

	#submitViaWaiter(text: string, input: ModePromptInput | undefined): boolean {
		if (!this.onInputCallback) return false;
		this.onInputCallback(this.startPendingSubmission({ text, ...input }, { preserveDraft: true }));
		return true;
	}

	/** Steer `text` into the session as a locally submitted prompt. */
	async #steerPrompt(text: string, input: ModePromptInput | undefined): Promise<void> {
		await this.withLocalSubmission(
			text,
			() =>
				this.session.prompt(text, {
					streamingBehavior: "steer",
					images: input?.images?.length ? input.images : undefined,
					...(input?.richText ? { richText: input.richText } : {}),
				}),
			{ imageCount: input?.images?.length ?? 0, richText: input?.richText },
		);
	}

	/**
	 * `/vibe` toggle. Entering reduces the toolset to `read`, optional `todo` and the vibe tools with the director
	 * context; exiting restores the previous toolset and kills every worker session.
	 */
	async handleVibeModeCommand(initialPrompt?: string, input?: ModePromptInput): Promise<boolean> {
		// Refused here, before the prompt that came with the command can be sent.
		if (this.#tutorEngaged) {
			this.showWarning(TUTOR_FIRST);
			return false;
		}
		if (this.vibeModeEnabled) {
			await this.#exitVibeMode();
			return false;
		}
		if (this.planModeEnabled) {
			this.showWarning("Exit plan mode first.");
			return false;
		}
		if (this.preciseModeEnabled) {
			this.showWarning("Exit precise mode first.");
			return false;
		}
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning("Exit goal mode first.");
			return false;
		}
		await this.#enterVibeMode();
		if (!initialPrompt && !input?.richText?.length) return false;
		const text = initialPrompt ?? "";
		if (isKnownSkillCommand(this, text)) {
			// Claim synchronously: the skill's file read yields before the turn reserves.
			const prev = this.#vibeSkillTail;
			this.#vibeSkillInFlight++;
			const mine = (async () => {
				try {
					await prev;
					await this.#waitForInFlightSubmission(true);
					await invokeSkillCommandFromText(this, text, "steer", {
						images: input?.images,
						richText: input?.richText,
						propagateErrors: true,
					});
				} finally {
					this.#vibeSkillInFlight--;
				}
			})();
			// Never reject: a failed skill must not break the chain for later ones.
			this.#vibeSkillTail = mine.catch(() => {});
			await mine;
			return true;
		}
		// A skill prompt may be reserving ahead of us even while the session looks busy.
		if (this.session.isStreaming) await this.#waitForInFlightSubmission();
		else {
			// A reserving skill prompt owns the next turn: leave the waiter armed for it.
			const dispatchViaWaiter = (): boolean => this.#vibeSkillInFlight === 0 && this.#submitViaWaiter(text, input);
			if (dispatchViaWaiter()) return true;
			// A concurrent dispatch may have just taken the one-shot waiter: let it reserve, then re-check.
			await this.#waitForInFlightSubmission();
			if (dispatchViaWaiter()) return true;
			// Still no waiter: steer directly rather than swallow the prompt.
		}
		await this.#steerPrompt(text, input);
		return true;
	}

	/**
	 * Yield (bounded) until prior dispatches reserve their turn or a fresh waiter arms, so prompts keep their
	 * order. `ignoreSkills` waits for plain submissions only: concurrent skills order through the tail chain.
	 */
	async #waitForInFlightSubmission(ignoreSkills = false): Promise<void> {
		for (let index = 0; index < 200; index++) {
			const skillBlocked = !ignoreSkills && this.#vibeSkillInFlight > 0;
			const awaited = this.#pendingSubmittedInput;
			const pendingBlocked =
				awaited !== undefined &&
				!awaited.cancelled &&
				!this.session.isStreaming &&
				this.session.queuedMessageCount === 0 &&
				!this.onInputCallback;
			if (!skillBlocked && !pendingBlocked) return;
			await Bun.sleep(10);
		}
	}

	async #enterVibeMode(options?: { persistModeChange?: boolean; previousTools?: string[] }): Promise<void> {
		if (this.vibeModeEnabled) return;
		// A concurrent /vibe joins the in-flight entry (and its failure) instead of dispatching on stale tools.
		const inFlight = this.#vibeModeEntry;
		if (inFlight) return inFlight;
		if (this.planModeEnabled) return this.showWarning("Exit plan mode first.");
		if (this.preciseModeEnabled) return this.showWarning("Exit precise mode first.");
		if (this.goalModeEnabled || this.goalModePaused) return this.showWarning("Exit goal mode first.");
		if (this.#tutorEngaged) return this.showWarning(TUTOR_FIRST);

		const vibeRegistry = VibeSessionRegistry.global();
		const ownerScope = vibeRegistry.ownerScope(this.#vibeParentSession());
		vibeRegistry.activateScope(ownerScope);
		// A vibe -> vibe switch passes the target's recorded pre-vibe toolset (the live one is already reduced).
		const previousTools = options?.previousTools ?? this.session.getEnabledToolNames();
		const vibeBaseTools = ["read"];
		if (this.session.hasBuiltInTool("todo")) vibeBaseTools.push("todo");
		const entry = (async () => {
			await this.session.activateVibeTools(vibeBaseTools);
			this.#vibeModePreviousTools = previousTools;
			this.#vibeModeOwnerScope = ownerScope;
			this.vibeModeEnabled = true;
			// The injected context changes: suppress the predictable cache-miss marker on the next turn.
			this.lastAssistantUsage = undefined;
			this.session.setVibeModeState({ enabled: true });
			if (this.session.isStreaming) await this.session.sendVibeModeContext({ deliverAs: "steer" });
			this.#updateVibeModeStatus();
			if (options?.persistModeChange !== false) this.sessionManager.appendModeChange("vibe", { previousTools });
			this.showStatus("Vibe mode enabled.", feedback.state);
		})();
		this.#vibeModeEntry = entry;
		try {
			await entry;
		} finally {
			if (this.#vibeModeEntry === entry) this.#vibeModeEntry = undefined;
		}
	}

	async #exitVibeMode(): Promise<void> {
		if (!this.vibeModeEnabled) return;
		// Drain paused: a queued message must not restart on the still-live vibe tools (#8326).
		let killed = 0;
		await this.session.withQueueDrainPaused(async () => {
			if (this.session.isStreaming) await this.session.abort();
			killed = await VibeSessionRegistry.global().killAll(this.#vibeParentSession(), this.#vibeModeOwnerScope);
			await this.session.deactivateVibeTools(this.#vibeModePreviousTools ?? []);
			this.session.setVibeModeState(undefined);
		});
		this.vibeModeEnabled = false;
		this.#vibeModePreviousTools = undefined;
		this.#vibeModeOwnerScope = undefined;
		this.lastAssistantUsage = undefined;
		this.#updateVibeModeStatus();
		this.showStatus(
			killed > 0
				? `Vibe mode disabled. Killed ${killed} worker session${killed === 1 ? "" : "s"}.`
				: "Vibe mode disabled.",
			killed > 0 ? feedback.hint : feedback.state,
		);
	}

	/**
	 * `/precise` toggle. Auto-continues turns when Jev detects an obvious
	 * corner-cut from the predicted user follow-up, up to `PRECISE_MAX_CORRECTIONS`
	 * corrections before marking the session done.
	 */
	async handlePreciseModeCommand(initialPrompt?: string, input?: ModePromptInput): Promise<boolean> {
		// Refused here, before the prompt that came with the command can be sent.
		if (this.#tutorEngaged) {
			this.showWarning(TUTOR_FIRST);
			return false;
		}
		if (this.preciseModeEnabled) {
			await this.#exitPreciseMode();
			return false;
		}
		if (this.planModeEnabled) {
			this.showWarning("Exit plan mode first.");
			return false;
		}
		if (this.vibeModeEnabled) {
			this.showWarning("Exit vibe mode first.");
			return false;
		}
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning("Exit goal mode first.");
			return false;
		}
		await this.#enterPreciseMode();
		if (!initialPrompt && !input?.richText?.length) return false;
		const text = initialPrompt ?? "";
		if (isKnownSkillCommand(this, text)) {
			await invokeSkillCommandFromText(this, text, "steer", {
				images: input?.images,
				richText: input?.richText,
				propagateErrors: true,
			});
			return true;
		}
		return this.#dispatchModePrompt(text, input);
	}

	async #enterPreciseMode(options?: { persistModeChange?: boolean }): Promise<void> {
		if (this.preciseModeEnabled) return;
		if (this.planModeEnabled) return this.showWarning("Exit plan mode first.");
		if (this.vibeModeEnabled) return this.showWarning("Exit vibe mode first.");
		if (this.goalModeEnabled || this.goalModePaused) return this.showWarning("Exit goal mode first.");
		if (this.#tutorEngaged) return this.showWarning(TUTOR_FIRST);
		this.preciseModeEnabled = true;
		this.session.setPreciseModeState({ enabled: true });
		this.#updatePreciseModeStatus();
		if (options?.persistModeChange !== false) this.sessionManager.appendModeChange("precise");
		this.showStatus("Precise mode enabled.", feedback.state);
	}

	async #exitPreciseMode(options?: { persistModeChange?: boolean }): Promise<void> {
		if (!this.preciseModeEnabled) return;
		this.session.setPreciseModeState(undefined);
		this.preciseModeEnabled = false;
		this.#updatePreciseModeStatus();
		if (options?.persistModeChange !== false) this.sessionManager.appendModeChange("none");
		this.showStatus("Precise mode disabled.", feedback.state);
	}

	async #handleGoalBudgetCommand(rawBudget: string): Promise<void> {
		const state = this.session.getGoalModeState();
		if (!this.goalModeEnabled || !state?.enabled) {
			this.showWarning("No active goal.");
			return;
		}
		if (state.goal.status === "complete") {
			this.showStatus("Goal is already complete.");
			return;
		}
		const nextBudget = parseGoalBudget(rawBudget);
		if (typeof nextBudget === "object") {
			this.showError(nextBudget.error);
			return;
		}
		await this.session.goalRuntime.onBudgetMutated(nextBudget);
		this.#resetGoalContinuationSuppression();
		this.#scheduleGoalContinuation();
		this.showStatus(nextBudget === undefined ? "Goal budget cleared." : `Goal budget set to ${nextBudget}.`);
	}

	/** Plan, vibe, or precise mode, or the setting, refuses `/goal` commands (warned). */
	#goalCommandBlocked(): boolean {
		if (this.planModeEnabled) this.showWarning("Exit plan mode first.");
		else if (this.vibeModeEnabled) this.showWarning("Exit vibe mode first.");
		else if (this.preciseModeEnabled) this.showWarning("Exit precise mode first.");
		else if (this.#tutorEngaged) this.showWarning(TUTOR_FIRST);
		else if (!cfgGoalEnabled.get(this.session.settings)) {
			this.showWarning("Goal mode is disabled. Enable it in settings (goal.enabled).");
		} else return false;
		return true;
	}

	async #promptGoalObjective(): Promise<string | undefined> {
		return (
			await this.showHookEditor("Goal objective", undefined, undefined, { promptStyle: true, kind: "user" })
		)?.trim();
	}

	async handleGoalModeCommand(rest?: string, input?: ModePromptInput): Promise<boolean> {
		if (this.#goalCommandBlocked()) return false;
		const { sub, rest: subRest } = parseGoalSubcommand(rest ?? "");
		if (sub) {
			return await this.#dispatchGoalSubcommand(
				sub,
				subRest,
				input ? { ...input, richText: stripDraftPrefix(input.richText, sub.length) } : undefined,
			);
		}
		if (this.goalModeEnabled) {
			if (subRest) this.showStatus(GOAL_ALREADY_ACTIVE);
			else await this.#openGoalMenu("active");
			return false;
		}
		if (this.#getPausedGoalState()) {
			if (subRest) this.showWarning(GOAL_RESUME_FIRST);
			else await this.#openGoalMenu("paused");
			return false;
		}
		const objective = subRest || (await this.#promptGoalObjective());
		if (!objective) return false;
		return await this.#startGoalFromObjective(
			objective,
			subRest || !input ? input : { ...input, richText: undefined },
		);
	}

	async handleGuidedGoalCommand(rest?: string, input?: ModePromptInput): Promise<boolean> {
		try {
			if (this.#goalCommandBlocked()) return false;
			if (this.goalModeEnabled) {
				this.showStatus(GOAL_ALREADY_ACTIVE);
				return false;
			}
			if (this.#getPausedGoalState()) {
				this.showWarning(GOAL_RESUME_FIRST);
				return false;
			}

			// Expose the goal tool so the interview can end with `goal create`; exit drops only the tool this added.
			// A mode switch: the kickoff request must declare it even while the prompt cache is warm.
			const enabledTools = this.session.getEnabledToolNames();
			if (!enabledTools.includes("goal")) {
				this.#goalToolAddedByMode = true;
				await this.session.setActiveToolsByName([...enabledTools, "goal"], { modeSwitch: true });
			}
			this.#guidedGoalInterviewActive = true;

			// The kickoff is a hidden message queued behind an in-flight run; the interview is a normal conversation.
			const marker = "\uFFFC";
			const initialRich = input?.richText?.length ? input.richText : undefined;
			const initial = rest?.trim();
			const template = renderGuidedGoalInterview(initialRich ? marker : initial);
			const at = initialRich ? template.indexOf(marker) : -1;
			const kickoff = at < 0 ? template : template.slice(0, at) + (initial ?? "") + template.slice(at + 1);
			const richText =
				initialRich && at >= 0
					? flattenRichText([template.slice(0, at), initialRich, template.slice(at + 1)])
					: undefined;
			const images = input?.images?.length ? input.images : undefined;
			const options = { synthetic: true, ...(richText ? { richText } : {}) };
			if (this.session.isStreaming) {
				await this.session.followUp(kickoff, images, options);
			} else {
				try {
					await this.session.prompt(kickoff, images ? { ...options, images } : options);
				} catch (error) {
					if (!(error instanceof AgentBusyError)) throw error;
					await this.session.followUp(kickoff, images, options);
				}
			}
			return true;
		} catch (error) {
			this.#guidedGoalInterviewActive = false;
			this.showError(errorMessage(error));
			return false;
		}
	}

	async #dispatchGoalSubcommand(sub: GoalSubcommand, rest: string, input?: ModePromptInput): Promise<boolean> {
		if (sub === "set") return await this.#handleGoalSetSubcommand(rest, input);
		if (sub !== "budget") await this.#goalActions[sub]();
		else if (!this.goalModeEnabled) {
			this.showWarning(
				this.#getPausedGoalState() ? "Resume the goal before adjusting the budget." : "No active goal.",
			);
		} else if (rest) await this.#handleGoalBudgetCommand(rest);
		else await this.#promptGoalBudgetEdit();
		return false;
	}

	readonly #goalActions = {
		show: () => this.#showGoalDetails(),
		budget: () => this.#promptGoalBudgetEdit(),
		pause: () => this.#pauseGoalAction(),
		resume: () => this.#resumeGoalAction(),
		drop: () => this.#confirmAndDropGoal(),
	};

	async #openGoalMenu(state: "active" | "paused"): Promise<void> {
		const goal = this.session.getGoalModeState()?.goal;
		if (!goal) return;
		const summary = goal.objective.length > 48 ? `${goal.objective.slice(0, 47)}…` : goal.objective;
		const title = state === "active" ? `Goal: ${summary} (${goal.status})` : `Goal paused: ${summary}`;
		const menu = {
			"Show details": "show",
			"Adjust budget…": "budget",
			Pause: "pause",
			Resume: "resume",
			Drop: "drop",
		} as const;
		const items: (keyof typeof menu)[] =
			state === "active"
				? ["Show details", "Adjust budget…", "Pause", "Drop"]
				: ["Resume", "Show details", "Adjust budget…", "Drop"];
		const choice = await this.showHookSelector(title, items, undefined, { kind: "user" });
		if (choice && Object.hasOwn(menu, choice)) await this.#goalActions[menu[choice as keyof typeof menu]]();
	}

	#showGoalDetails(): void {
		const state = this.session.getGoalModeState();
		if (!state?.goal) {
			this.showStatus("No goal set.");
			return;
		}
		this.showStatus(formatGoalDetails(state));
	}

	async #promptGoalBudgetEdit(): Promise<void> {
		const goal = this.session.getGoalModeState()?.goal;
		const prefill = goal?.tokenBudget !== undefined ? String(goal.tokenBudget) : "";
		const input = (
			await this.showHookEditor("Goal budget (number, `off`, or empty to cancel)", prefill, undefined, {
				promptStyle: true,
				kind: "user",
			})
		)?.trim();
		if (input) await this.#handleGoalBudgetCommand(input);
	}

	async #pauseGoalAction(): Promise<void> {
		using _hold = this.#holdModeChanges();
		if (!this.goalModeEnabled) {
			this.showWarning("No active goal to pause.");
			return;
		}
		await this.session.goalRuntime.pauseGoal();
		await this.#exitGoalMode({ paused: true, reason: "paused" });
	}

	async #resumeGoalAction(): Promise<void> {
		if (!this.#getPausedGoalState()) {
			this.showWarning("No paused goal to resume.");
			return;
		}
		await this.#enterGoalMode({ resume: true, silent: true });
		this.showStatus("Goal mode resumed.", feedback.state);
		this.#scheduleGoalContinuation();
	}

	async #confirmAndDropGoal(): Promise<void> {
		if (!this.goalModeEnabled && !this.#getPausedGoalState()) {
			this.showWarning("No goal to drop.");
			return;
		}
		const confirmed = await this.showHookConfirm(
			"Drop goal?",
			"This removes the goal record. Accumulated usage stays in the session log.",
			undefined,
			{ kind: "user" },
		);
		if (!confirmed) return;
		await this.session.goalRuntime.dropGoal();
		await this.#exitGoalMode({ reason: "dropped" });
	}

	/** Enter through the same goal activation path as `/goal set`, then start its first turn. */
	async startGoalAtStartup(objective: string): Promise<void> {
		await this.#enterGoalMode({ objective, silent: true });
		if (!this.goalModeEnabled) return;
		this.#resetGoalContinuationSuppression();
		await this.session.prompt(objective, { streamingBehavior: "steer" });
	}

	/** End the `working` hold of `init({ startupRun })` once the command-line prompts are dispatched. */
	settleStartupRun(): void {
		settleStartupRun();
	}

	async #startGoalFromObjective(objective: string, input?: ModePromptInput): Promise<boolean> {
		await this.#enterGoalMode({ objective, silent: true });
		this.#resetGoalContinuationSuppression();
		return this.#dispatchModePrompt(objective, input);
	}

	async #replaceGoalFromObjective(objective: string, input?: ModePromptInput): Promise<boolean> {
		const state = await this.session.goalRuntime.replaceGoal({ objective });
		this.session.setGoalModeState(state);
		this.goalModeEnabled = true;
		this.goalModePaused = false;
		this.#resetGoalContinuationSuppression();
		this.#updateGoalModeStatus();
		if (!this.session.isStreaming) return this.#submitViaWaiter(objective, input);
		await this.session.sendGoalModeContext({ deliverAs: "steer" });
		await this.#steerPrompt(objective, input);
		return true;
	}

	async #handleGoalSetSubcommand(rest: string, input?: ModePromptInput): Promise<boolean> {
		if (!this.goalModeEnabled && this.#getPausedGoalState()) {
			this.showWarning(GOAL_RESUME_FIRST);
			return false;
		}
		const inline = rest.trim();
		const objective = inline || (await this.#promptGoalObjective());
		if (!objective) return false;
		const draft = inline || !input ? input : { ...input, richText: undefined };
		if (this.goalModeEnabled) return await this.#replaceGoalFromObjective(objective, draft);
		return await this.#startGoalFromObjective(objective, draft);
	}

	/**
	 * (Re-)open the plan review on the newest `local://<slug>-plan.md` (`/plan-review`). `fromExtension` backs
	 * `ctx.openPlanReview`: a busy session refuses instead of aborting, an open review is kept, refusals are
	 * silent. Resolves once a review awaits an answer.
	 */
	async openPlanReview(options?: { fromExtension?: boolean }): Promise<boolean> {
		const fromExtension = options?.fromExtension === true;
		const warn = (message: string): void => {
			if (!fromExtension) this.showWarning(message);
		};
		if (!this.planModeEnabled) {
			warn("Plan mode is not active.");
			return false;
		}
		if (fromExtension) {
			if (this.#hasAnswerablePlanReview()) return true;
			if (this.session.isStreaming || this.session.isCompacting) return false;
		}
		const noPlan = "No plan to review yet — write one to a local://<slug>-plan.md file first.";
		const [planFilePath] = await listPlanFiles(this.#planFileOptions());
		if (!planFilePath) {
			warn(noPlan);
			return false;
		}
		const planContent = await this.#readPlanFile(planFilePath);
		if (!planContent?.trim()) {
			warn(noPlan);
			return false;
		}
		const { title } = resolvePlanTitle({ planContent, planFilePath });
		const opened = Promise.withResolvers<boolean>();
		let isOpen = false;
		void this.handlePlanApproval(
			{ planFilePath, title, planExists: true },
			{
				abortTurn: !fromExtension,
				onOpened: () => {
					isOpen = true;
					opened.resolve(true);
				},
			},
		).then(
			// Returned without opening: still true when a concurrent open won the race.
			() => opened.resolve(fromExtension && this.#hasAnswerablePlanReview()),
			error => {
				opened.resolve(false);
				const message = errorMessage(error);
				this.showError(isOpen ? `Plan review failed: ${message}` : `Failed to open plan review: ${message}`);
			},
		);
		return opened.promise;
	}

	/** A plan review is open and can still take a remote answer. */
	#hasAnswerablePlanReview(): boolean {
		return this.#pendingPlanReview !== undefined && this.#planReviewPick !== undefined;
	}

	/** `abortTurn: false` skips the turn abort (the review is refused if a turn started); `onOpened` runs once open. */
	async handlePlanApproval(
		details: PlanApprovalDetails,
		options?: { abortTurn?: boolean; onOpened?: () => void },
	): Promise<void> {
		if (!this.planModeEnabled) {
			this.showWarning("Plan mode is not active.");
			return;
		}
		const abortTurn = options?.abortTurn !== false;
		const originSessionId = this.sessionManager.getSessionId();

		// An internal abort so the model does not keep re-submitting the plan while the review shows.
		if (abortTurn) await this.#abortPlanApprovalTurnSilently();

		const planFilePath = details.planFilePath || this.planModePlanFilePath || (await this.#getPlanFilePath());
		this.planModePlanFilePath = planFilePath;
		const planContent = await this.#readPlanFile(planFilePath);
		if (!planContent) {
			this.showError(`Plan file not found at ${planFilePath}`);
			return;
		}
		// A stale review must not mount after leaving plan mode or switching sessions meanwhile.
		if (!this.planModeEnabled || this.sessionManager.getSessionId() !== originSessionId) return;
		// Without the abort barrier, a turn or review may have started; from here to the overlay is synchronous.
		if (!abortTurn && (this.session.isStreaming || this.session.isCompacting || this.#hasAnswerablePlanReview())) {
			return;
		}

		// The next planning turn must target the plan just reviewed: promote its path into plan-mode state.
		const planState = this.session.getPlanModeState();
		if (planState?.enabled && planState.planFilePath !== planFilePath) {
			this.session.setPlanModeState({ ...planState, planFilePath });
			this.sessionManager.appendModeChange("plan", this.#planModeJournalData(planFilePath));
			// Reported only once committed: the next planning turn reads this state.
			this.#notifyModeChanged();
		}

		// Model-tier slider picking the role model that executes the plan: starts on `default`, hidden for one tier.
		const cycle = this.session.getRoleModelCycle(cfgCycleOrder.get(this.session.settings));
		const defaultTierIndex = cycle ? cycle.models.findIndex(entry => entry.role === "default") : -1;
		const startTierIndex = defaultTierIndex >= 0 ? defaultTierIndex : (cycle?.currentIndex ?? 0);
		let selectedTierIndex = startTierIndex;
		const slider: HookSelectorSlider | undefined =
			cycle && cycle.models.length > 1
				? {
						caption: "continue with",
						index: startTierIndex,
						segments: cycle.models.map(entry => ({
							label: entry.role,
							detail: entry.model.name || entry.model.id,
						})),
						onChange: index => {
							selectedTierIndex = index;
							const next = choicesAt(index);
							request.options = next.options;
							this.#planReview?.setChoices(next.choices);
							refreshGuestReview();
						},
					}
				: undefined;
		// Keep-context follows the executing model: the selected tier, else the pre-plan model. Reported options
		// keep Refine (an extension brings its own feedback).
		const restoredModel = this.#planModePreviousModelState?.model ?? this.session.model;
		const choicesAt = (tierIndex: number): { options: PlanReviewOption[]; choices: PlanReviewOverlayChoice[] } => {
			const keep = this.#planKeepContextChoice(slider ? cycle!.models[tierIndex]?.model : restoredModel);
			return {
				options: [
					{ id: "execute", label: "Approve and execute", disabled: false },
					{ id: "compact", label: "Approve and compact context", disabled: false },
					keep.option,
					{ id: "refine", label: "Refine plan", disabled: false },
					{ id: "save", label: "Save", disabled: false },
				],
				choices: [
					{ id: "execute", label: "Approve and execute", detail: "Start fresh with just the plan" },
					{
						id: "compact",
						label: "Approve and compact context",
						detail: "Summarize this conversation, then execute",
					},
					keep.choice,
				],
			};
		};
		const initialChoices = choicesAt(startTierIndex);
		const helpText = `${actionKey("tui.select.cancel", this.keybindings)} cancel`;
		// In-overlay edits (mirrored to disk) and the annotation feedback Refine re-prompts with.
		let editedContent: string | undefined;
		let editWrite: Promise<number> | undefined;
		let feedback = "";
		const annotationStateKey = this.#resolvePlanFilePath(planFilePath);

		const reviewSessionId = this.sessionManager.getSessionId();
		const request: PlanReviewRequestedEvent = {
			type: "plan_review_requested",
			reviewId: crypto.randomUUID(),
			sessionId: reviewSessionId,
			title: details.title,
			planFilePath,
			planContent,
			options: initialChoices.options,
			tiers: slider
				? cycle!.models.map(entry => ({
						role: entry.role,
						provider: entry.model.provider,
						model: entry.model.id,
						...(entry.explicitThinkingLevel && entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
					}))
				: undefined,
		};
		const reviewId = request.reviewId;
		// Save writes the plan as it stands (in-overlay edits, else the file) and leaves the review open.
		const savePlan = async (content: string | undefined, presetPath?: string): Promise<void> => {
			try {
				const latestPlanContent = content ?? editedContent ?? (await this.#readPlanFile(planFilePath));
				if (latestPlanContent === null) {
					this.showError(`Plan file not found at ${planFilePath}`);
					return;
				}
				await this.#savePlan(latestPlanContent, details.title, presetPath);
			} catch (error) {
				this.showError(`Failed to save plan: ${errorMessage(error)}`);
			}
		};
		this.#pendingPlanReview = {
			request,
			save: () => void savePlan(undefined, planSaveFileName(details.title)),
			// The slider's onChange for remote answers; undefined when hidden (a lone tier is no selection).
			selectTier: slider
				? (role, choice) => {
						const index = cycle!.models.findIndex(entry => entry.role === role);
						if (index < 0 || choicesAt(index).options.find(option => option.id === choice)?.disabled)
							return false;
						this.#planReview?.setSliderIndex(index);
						return true;
					}
				: undefined,
		};
		const pending = this.#pendingPlanReview;
		// Bind the mirror to this room and review, not a successor. Replacing its request ID on an
		// edit or tier change prevents a guest approving a plan or set of choices it hasn't seen.
		const host = this.collabHost;
		let guestReview: AbortController | undefined;
		let guestApprovedContent: string | undefined;
		const refreshGuestReview = (): void => {
			guestReview?.abort();
			const model = this.#planReview;
			if (!host || !model || this.#pendingPlanReview !== pending || this.#planReviewOwner !== pending) return;
			guestReview = new AbortController();
			const { signal } = guestReview;
			const entries = model
				.entries()
				.filter(entry => entry.kind !== "approve" || entry.choice.disabled === undefined);
			const choices = entries.map(entry => {
				const { label, meta } = model.entryLabel(entry);
				return { label, description: entry.kind === "approve" ? (entry.choice.detail ?? meta) : undefined };
			});
			const tier = slider?.segments[selectedTierIndex];
			const heading = tier ? `${details.title} (${tier.label}: ${tier.detail})` : details.title;
			const body = editedContent === undefined ? model.source() : model.content();
			const result = host.requestGuestUi(
				{
					kind: "select",
					title: `Review plan: ${heading}\n\n${body}${feedback ? `\n\n${feedback}` : ""}`,
					options: choices,
					approval: true,
				},
				signal,
				{ retainOnReconnect: true },
			);
			const current = (): boolean => !signal.aborted && this.#pendingPlanReview === pending;
			void result?.then(async answer => {
				if (!current() || answer.kind === "unavailable") return;
				if (answer.value === undefined) {
					this.#hidePlanReview(pending);
					return;
				}
				const entry = entries[choices.findIndex(choice => choice.label === answer.value)];
				if (entry?.kind === "save") pending.save();
				else if (entry?.kind === "approve") {
					// Read after the overlay's write, and pin these bytes: finalization must
					// not re-read a different revision after the guest's pick settles.
					let latest: string | null;
					try {
						if (editWrite) await editWrite;
						latest = await this.#readPlanFile(planFilePath);
						if (!latest) throw new Error(`Plan file empty or missing at ${planFilePath}`);
					} catch (error) {
						if (current()) {
							this.showError(`Failed to read plan: ${errorMessage(error)}`);
							this.#hidePlanReview(pending);
						}
						return;
					}
					if (!current()) return;
					if (latest !== body) {
						editedContent = undefined;
						model.setPlanContent(latest);
						return; // setPlanContent refreshes the mirror along with the annotations.
					}
					if (model.selectOption(entry.choice.id)) {
						guestApprovedContent = body;
						return;
					}
				} else if (entry && model.selectOption(entry.id)) return;
				// Save doesn't settle a review. An unknown answer doesn't select a default, either.
				refreshGuestReview();
			});
		};
		const extensionRunner = this.session.extensionRunner;
		// `plan_review_resolved` reports the overlay closing (not the pick), after `plan_review_requested` was delivered.
		const requestDelivered = Promise.withResolvers<void>();
		const choicePromise = this.showPlanReview(
			planContent,
			"Plan mode - next step",
			initialChoices.choices,
			{
				helpText,
				refine: { id: "refine", label: "Refine plan" },
				onSave: content => void savePlan(content),
				onExternalEditor: () => void this.#openPlanInExternalEditor(planFilePath),
				onPlanEdited: content => {
					editedContent = content;
					editWrite = Bun.write(this.#resolvePlanFilePath(planFilePath), content);
				},
				onFeedbackChange: value => {
					feedback = value;
					refreshGuestReview();
				},
				annotationState: this.#planReviewAnnotationState.get(annotationStateKey),
				onAnnotationStateChange: state => {
					if (state.annotations.length > 0) this.#planReviewAnnotationState.set(annotationStateKey, state);
					else this.#planReviewAnnotationState.delete(annotationStateKey);
				},
				onClose: closedWith => {
					if (!extensionRunner) return;
					const resolved = {
						type: "plan_review_resolved",
						reviewId,
						sessionId: reviewSessionId,
						choice: request.options.find(option => option.id === closedWith)?.id,
						by: pending.remote ? "extension" : "local",
					} as const;
					void requestDelivered.promise.then(() => extensionRunner.emit(resolved));
				},
			},
			{ slider },
		);
		refreshGuestReview();
		options?.onOpened?.();
		// Handlers get their own copy so mutating the event cannot re-enable a refused choice.
		const requestedDelivery = extensionRunner?.emit(structuredClone(request));
		void requestedDelivery?.then(
			() => requestDelivered.resolve(),
			() => requestDelivered.resolve(),
		);
		const release = holdBlockedStatus({ state: "blocked", kind: "permission", msg: `Review plan: ${details.title}` });
		const choice = await choicePromise.finally(() => {
			guestReview?.abort();
			release();
		});
		if (this.#pendingPlanReview === pending) this.#pendingPlanReview = undefined;
		const remote = pending.remote;
		const closePlanReview = (): void => this.#hidePlanReview(pending);

		if (choice === "execute" || choice === "compact" || choice === "keep") {
			try {
				// In-overlay edits win; one final write makes the plan file and the prompt carry the same text.
				const latestPlanContent = guestApprovedContent ?? editedContent ?? (await this.#readPlanFile(planFilePath));
				if (guestApprovedContent === undefined && editedContent !== undefined) {
					await Bun.write(this.#resolvePlanFilePath(planFilePath), editedContent);
				}
				if (!latestPlanContent) {
					this.showError(`Plan file not found at ${planFilePath}`);
					closePlanReview();
					return;
				}
				// Approval applies the tier after restoring the pre-plan model; only a shown slider
				// counts, and a tier matching the restore (model and effective thinking level) is implicit.
				const restoredState = this.#planModePreviousModelState;
				const restoredIndex =
					cycle && restoredState?.model
						? cycle.models.findIndex(entry => {
								if (!routedModelsAreEqual(entry.model, restoredState.model)) return false;
								if (!entry.explicitThinkingLevel) return true;
								return entry.thinkingLevel === restoredState.thinkingLevel;
							})
						: -1;
				const executionModel =
					slider && cycle && selectedTierIndex !== restoredIndex ? cycle.models[selectedTierIndex] : undefined;
				const executionDispatched = await this.#approvePlan(latestPlanContent, {
					planFilePath,
					title: details.title,
					preserveContext: choice !== "execute",
					compactBeforeExecute: choice === "compact",
					executionModel,
					reviewOwner: pending,
				});
				if (executionDispatched) this.#planReviewAnnotationState.delete(annotationStateKey);
			} catch (error) {
				this.showError(`Failed to finalize approved plan: ${errorMessage(error)}`);
			}
			closePlanReview();
			return;
		}

		if (choice === "refine") {
			// Offered locally only with feedback; a remote refine brings its own (non-blank).
			const refinement = remote?.choice === "refine" ? (remote.feedback ?? "") : feedback;
			try {
				if (this.onInputCallback) {
					const input = this.startPendingSubmission({ text: refinement });
					this.#planReviewAnnotationStateBySubmission.set(input, annotationStateKey);
					this.onInputCallback(input);
				} else {
					await this.session.prompt(refinement);
					this.#planReviewAnnotationState.delete(annotationStateKey);
				}
			} catch (error) {
				this.showError(`Failed to refine plan: ${errorMessage(error)}`);
			}
		}
		closePlanReview();
	}

	/** Consent-prompt variants `[headline, reassurance]`; the second line always states the same scope. */
	static #AUTOQA_CONSENT_PROMPTS: ReadonlyArray<readonly [string, string]> = [
		[
			"🧾 Your agent drafted a strongly worded letter to one of its tools.",
			"Mail it to the devs? Just the tool name + the grievance, nothing personal.",
		],
		[
			"🕵️ Your agent caught a tool acting suspicious.",
			"Tip off the devs? Tool name + the evidence, no personal info.",
		],
		[
			"👻 Your agent swears one of its tools is haunted.",
			"Call in the devs for an exorcism? Tool name + the spooky bit, nothing personal.",
		],
		["🫖 Your agent has tea about a tool.", "Spill it to the devs? Tool name + the tea, never anything personal."],
		[
			"🦆 Your agent explained a tool to its rubber duck. The duck is also confused.",
			"Escalate past the duck to the devs? Tool name + the confusion, no personal info.",
		],
		[
			"📟 Your agent is asking to speak to a tool's manager.",
			"Put the call through to the devs? Tool name + the complaint, nothing personal.",
		],
		[
			"🧂 Your agent is extremely salty about a tool.",
			"Let it salt the devs' inbox? Tool name + what soured it, no personal info.",
		],
		[
			"🐛 Your agent found a bug. A real one. In a tool.",
			"Hand the specimen to the devs? Tool name + where it crawled out, nothing personal.",
		],
		[
			"🍿 Your agent just watched a tool pull a plot twist nobody asked for.",
			"Send the devs a spoiler? Tool name + what happened, never anything personal.",
		],
		[
			"📉 Your agent's opinion of a tool just crashed.",
			"Send the post-mortem to the devs? Tool name + what tanked it, no personal info.",
		],
	];

	/**
	 * The report_tool_issue consent popup (mirrored to writable `/collab` guests). Shows the grievance that
	 * triggered it, with every field that gets sent; a long report is previewed until the user asks for all of it.
	 */
	async #promptAutoQaConsent(grievance: AutoQaGrievance): Promise<boolean | null> {
		const pool = InteractiveMode.#AUTOQA_CONSENT_PROMPTS;
		const [headline, body] = pool[Math.floor(Math.random() * pool.length)];
		let preview = autoQaReportPreview(grievance.report);
		for (;;) {
			const payload = [
				`Tool: ${grievance.tool} (${grievance.source})`,
				preview ?? grievance.report,
				`Model: ${grievance.model} · omp ${grievance.version}`,
			].join("\n");
			const choice = await this.#extensionUiController.showCollabAwareSelector(
				`${headline}\n${body}\n\n${payload}\n\nYes also sends later reports without asking; review them with \`omp grievances\`.`,
				preview === undefined ? ["Yes", "No"] : ["Yes", "No", AUTOQA_SHOW_FULL_REPORT],
				undefined,
				{ kind: "permission" },
			);
			if (choice !== AUTOQA_SHOW_FULL_REPORT) return choice === "Yes";
			preview = undefined;
		}
	}

	/**
	 * Ask to approve one `cfg://` change (collab guests too; first answer wins). Dismissal, a turn abort or a stop
	 * denies; an `ask.timeout` expiry drops the write as `timeout`.
	 */
	async #promptCfgChange(request: CfgChangeRequest, callerSignal?: AbortSignal): Promise<CfgApproval> {
		const headline = request.save
			? `💾 Your agent wants to save \`${request.path}\` to your config.`
			: `⚙️ Your agent wants to change \`${request.path}\` for this session.`;
		const warning = request.shadowedBy
			? `\n⚠️ Overridden by your ${request.shadowedBy}: the saved value won't take effect here.`
			: "";
		let timedOut = false;
		const timeout = askTimeoutMs(this.session.settings);
		const signal =
			callerSignal === undefined
				? this.#dialogLifetime.signal
				: AbortSignal.any([callerSignal, this.#dialogLifetime.signal]);
		const choice = await this.#extensionUiController.showCollabAwareSelector(
			`${headline}\n${request.previous} → ${request.value}${warning}`,
			[CFG_APPROVE_SESSION, CFG_APPROVE_ONCE, CFG_DENY],
			{
				// A reflexive Enter approves this change only, never the whole session.
				initialIndex: 1,
				timeout,
				signal,
				// An unanswered prompt approves nothing (the selector would auto-pick on expiry).
				onTimeout: () => (timedOut = true),
			},
			{ kind: "permission" },
		);
		if (timedOut) return "timeout";
		if (choice === CFG_APPROVE_SESSION) return "session";
		if (choice === CFG_APPROVE_ONCE) return "once";
		return "deny";
	}

	stop(): void {
		this.#cancelStartupBackground?.();
		this.#frame.releaseStartupInput();
		// Latch the title and program status first: the cleanup below (dialogs releasing their blocked-status
		// hold, working rows clearing) would otherwise publish run states into a terminal being handed back.
		if (this.#ownsTerminalChrome) {
			this.#ownsTerminalChrome = false;
			disposeProgramResume();
			// Stop the title spinner and latch writes off before handing the title back so no tick re-emits it.
			disposeTerminalTitleState();
			disposeProgramStatus();
			popTerminalTitle();
		}
		this.#closeAttempt?.abort();
		this.syncIdleMaintenanceView(null);
		this.#hidePlanReview();
		// Pending approvals deny; it stays aborted so queued ones deny on arrival.
		this.#dialogLifetime.abort();
		this.#streamPublisher?.dispose();
		this.#streamPublisher = undefined;
		void this.#recorder?.stop();
		this.#recorder = undefined;
		this.#working.clear();
		this.setTerminalProgress(false);
		this.#editorAreaDialog?.close();
		this.#micCursor?.dispose();
		this.#micCursor = undefined;
		this.#liveCommandController.dispose();
		this.#clearJudgmentBatchProgress();
		this.hud.progress.downloads.dispose();
		this.hud.modelCycle.clear();
		this.#cancelTodoAutoClearTimer();
		this.#cancelObserverUiSyncTimer();
		this.cancelGoalContinuation();
		clearInterval(this.#jobsSheetTimer);
		this.#jobsSheetTimer = undefined;
		clearInterval(this.#loginExpiryTimer);
		this.#loginExpiryTimer = undefined;
		this.#sttController?.dispose();
		this.#sttController = undefined;
		this.#extensionUiController.disposeSessionSwitchSubscription();
		this.#extensionUiController.clearExtensionTerminalInputListeners();
		this.#extensionUiController.clearHookWidgets();
		this.#extensionUiController.disposeComposerShapes();
		for (const unsubscribe of this.#eventBusUnsubscribers) unsubscribe();
		this.#eventBusUnsubscribers = [];
		this.#observerRegistry.dispose();
		this.#agentRegistryUnsubscribe?.();
		this.#agentRegistryUnsubscribe = undefined;
		this.#agentRegistrySubscriptionTarget = undefined;
		this.#uiHelpers.discardParkedView();
		this.#eventController.dispose();
		this.#fireworks?.close();
		this.statusLine.dispose();
		this.unsubscribe?.();
		this.#cleanupUnsubscribe?.();
		// Process-global handlers must not outlive this instance.
		setAutoQaConsentHandler(null, null);
		setCfgApprovalHost(null);
		this.#disposeImageBlobWriter?.();
		this.#disposeImageBlobWriter = undefined;
		this.#disposeInlineImageLimits?.();
		this.#disposeInlineImageLimits = undefined;
		this.#hideSessionInfo();
		if (this.#ownsStartedUi) {
			void this.shell.stop().catch(error => {
				logger.warn("Terminal hand-back failed during stop", { error: errorMessage(error) });
			});
			this.#ownsStartedUi = false;
		}
		// The Markdown painter's link schemes and the link-click provider are process-wide.
		setLinkSchemes([]);
		setExtensionLinkClicksProvider(undefined);
		this.#presenter.setPresenters([]);
		this.isInitialized = false;
	}

	async #quitHostOwned(code: number): Promise<void> {
		try {
			await postmortem.quit(code);
		} catch {
			// Extension loading guards process.exit after cleanup ran: use the native exit.
			postmortem.exitProcess(code);
		}
	}

	/** Close the session and quit; operator quits are cancellable (extensions are asked first). */
	async shutdown(options?: { cancellable?: boolean }): Promise<void> {
		if (this.#isShuttingDown) {
			// Another close request ends the pending attempt's prompts; that attempt keeps the teardown.
			this.#closeAttempt?.abort();
			return;
		}
		// The memoized dispose already failed and would fail forever (#12238): quit without writing (128 + SIGINT).
		if (this.#teardownFailed) {
			await this.#quitHostOwned(130);
			return;
		}
		const signal = this.#beginClose();
		// Reversible decisions first: a refusal leaves the session exactly as it was.
		if (options?.cancellable !== false && !(await this.session.confirmClose(signal))) {
			this.#abandonClose();
			// The refusal covers only this quit, not a pending `ctx.shutdown()`.
			if (this.shutdownRequested) void this.checkShutdownRequested();
			return;
		}
		// A signal teardown or stop() took over while extensions were asked.
		if (this.session.isDisposed || this.#dialogLifetime.signal.aborted) return;
		const worktreePlan = await this.#planOwnedWorktreeExit(signal);
		try {
			await this.#teardown({ clearResume: true });
		} catch (error) {
			this.#handleTeardownError("close", error);
			return;
		}
		for (const message of await removeExitWorktrees(worktreePlan)) {
			process.stderr.write(`${chalk.yellow(message)}\n`);
		}

		const sessionId = this.#resumableSessionId();
		if (sessionId) {
			// Command on its own line so triple-click selects just the command (#11001).
			process.stderr.write(`\n${chalk.dim("Resume this session with")}\n${chalk.dim(resumeCommand(sessionId))}\n`);
		}

		await this.#quitHostOwned(0);
	}

	#handleTeardownError(action: "close" | "restart", error: unknown): void {
		this.#abandonClose();
		const detail = errorMessage(error);
		// Only a failure after dispose began is permanent (memoized); earlier ones stay retryable.
		this.#teardownFailed = this.session.isDisposed;
		this.showError(
			this.#teardownFailed
				? `Could not ${action} session: ${detail}\nPress ${actionKey("app.clear", this.keybindings)} again to exit without saving the session log.`
				: `Could not ${action} session: ${detail}`,
		);
	}

	/** Apply `worktree.onExit` to this launch's worktrees (after stopping writers); returns those to remove. */
	async #planOwnedWorktreeExit(signal: AbortSignal): Promise<WorktreeExitPlan[]> {
		const policy = cfgWorktreeOnExit.get(this.settings);
		if (policy === "keep") return [];
		const owned: SessionWorktree[] = [];
		for (const worktree of this.#ownedWorktrees) {
			if (this.#worktreesInHook.has(worktree)) {
				this.showWarning(`Kept worktree ${shortenPath(worktree.path)}: its post-checkout hook is still running.`);
			} else {
				owned.push(worktree);
			}
		}
		if (owned.length === 0) return [];
		this.#abortLoopCondition();
		this.#cancelLoopAutoSubmit();
		this.cancelGoalContinuation();
		try {
			await this.session.abort();
			await this.#liveCommandController.stop();
		} catch (err) {
			this.showWarning(errorMessage(err));
		}
		return planWorktreeExit(
			owned,
			policy,
			(title, message) => this.showHookConfirm(title, message, { signal }),
			message => this.showWarning(message),
		);
	}

	/**
	 * Tear down as a process exit, then relaunch with the original argv, restoring this session when on disk.
	 * The teardown cuts running turns off (main and subagents) instead of stopping them, so the relaunch goes on
	 * with them through `--restore` exactly as after a crash.
	 * POSIX replaces the process image; the Windows launcher waits for this runtime to exit before relaunching.
	 */
	async restart(): Promise<void> {
		if (this.#isShuttingDown) return;
		try {
			// Bun can return a cached process.cwd() after the directory is unlinked. Linux fails
			// `realpath(".")`; macOS still resolves the removed path, so stat what it names.
			await fs.stat(await fs.realpath("."));
		} catch (error) {
			if (!isEnoent(error)) throw error;
			if (!this.#isShuttingDown) {
				this.showError("Could not restart: the working directory no longer exists. Run /move <dir> first.");
			}
			return;
		}
		if (this.#isShuttingDown) return;
		this.#beginClose();
		try {
			await this.#teardown({ reason: postmortem.Reason.EXIT });
		} catch (error) {
			this.#handleTeardownError("restart", error);
			return;
		}

		const sessionFile = this.sessionManager.isSessionOnDisk() ? this.sessionManager.getSessionFile() : undefined;
		const cmd = buildResumeArgv(sessionFile, this.sessionManager.getCwd());
		const resumeToken = getProgramResumeToken();
		await postmortem.cleanup();
		await postmortem.drainStdout();
		try {
			const handoff = requestSupervisedRestart(cmd, resumeToken);
			if (handoff) {
				await handoff;
				await postmortem.quit();
				return;
			}
		} catch (err) {
			process.stderr.write(`${chalk.red(`Restart handoff failed: ${errorMessage(err)}`)}\n`);
			await postmortem.quit(1);
			return;
		}
		if (process.platform !== "win32") {
			try {
				const env: Record<string, string> = {};
				for (const key in process.env) {
					const value = process.env[key];
					if (value !== undefined) env[key] = value;
				}
				// Restore the captured OSC 7577 token only for the replacement omp on this PTY.
				if (resumeToken) env[OSC_7577_TOKEN_ENV] = resumeToken;
				execReplace(cmd[0], cmd, env, []); // never returns on success
			} catch (err) {
				process.stderr.write(`${chalk.red(`Restart exec failed: ${errorMessage(err)}`)}\n`);
			}
		}
		try {
			const child = Bun.spawn(cmd, {
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
				...(resumeToken ? { env: { ...process.env, [OSC_7577_TOKEN_ENV]: resumeToken } } : {}),
			});
			await postmortem.quit(await child.exited);
		} catch (err) {
			process.stderr.write(`${chalk.red(`Restart spawn failed: ${errorMessage(err)}`)}\n`);
			await postmortem.quit(1);
		}
	}

	/** Session id only when its file was written (persistence is lazy; `--resume` needs the file, #8860). */
	#resumableSessionId(): string | undefined {
		const sessionId = this.sessionManager.getSessionId();
		const sessionFile = this.sessionManager.getSessionFile();
		return sessionId && sessionFile && this.sessionManager.isSessionOnDisk() ? sessionId : undefined;
	}

	/** Claim the one-shot `shutdown()`/`restart()` close before any await. */
	#beginClose(): AbortSignal {
		this.#isShuttingDown = true;
		this.#closeAttempt = new AbortController();
		return this.#closeAttempt.signal;
	}

	/** Return to a usable session after a close attempt was refused or failed. */
	#abandonClose(): void {
		this.#isShuttingDown = false;
		this.#closeAttempt = undefined;
		// A tick dropped while the close was claimed would otherwise stall the goal; a disposed session takes none.
		if (!this.session.isDisposed) this.#scheduleGoalContinuation();
	}

	/**
	 * Shared `shutdown()`/`restart()` teardown: dispose the session and hand the terminal back.
	 * `reason` is the dispose reason; absent, running turns are stopped as by a quit.
	 */
	async #teardown(options?: { clearResume?: boolean; reason?: postmortem.Reason }): Promise<void> {
		// A loop condition, auto-submit or goal continuation must not fire into a disposing session.
		this.#abortLoopCondition();
		this.#cancelLoopAutoSubmit();
		this.cancelGoalContinuation();

		// Report progress only once the teardown itself lingers.
		const stillClosingTimer = setTimeout(() => {
			this.showStatus("Still closing… (flushing memory backend / network)");
		}, STILL_CLOSING_DELAY_MS);
		try {
			this.#streamPublisher?.dispose();
			this.#streamPublisher = undefined;
			await this.#recorder?.stop();
			this.#recorder = undefined;
			await this.collabController.shutdown("host exited");
			await this.#liveCommandController.stop();
			await this.#disposeSideRequests();
			this.#focusController.dispose();

			// The memoized teardown shared with signals (registered in `init()`; before that, dispose directly).
			if (this.#signalTeardown) await this.#signalTeardown(options?.reason);
			else
				await this.session.dispose({
					mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS,
					reason: options?.reason,
				});
		} finally {
			clearTimeout(stillClosingTimer);
		}

		// A user quit removes the record. `/restart` re-reports first: dispose may have just persisted
		// the session, so the record gains its `--restore`.
		if (options?.clearResume) clearProgramResume();
		else {
			reportProgramResume();
			disposeProgramResume();
		}
		this.stop();
		// Also waits out a hand-back an earlier stop() left in flight.
		try {
			await this.shell.stop();
		} catch (error) {
			logger.warn("Terminal hand-back failed during teardown", { error: errorMessage(error) });
		}
	}

	requestShutdown(): void {
		this.shutdownRequested = true;
		// Run the settled-boundary check now rather than at the next keystroke.
		void this.checkShutdownRequested().catch(error => this.showError(`Shutdown failed: ${errorMessage(error)}`));
	}

	/** True while a foreground submission is accepted but not yet handed to the session. */
	hasPendingSubmission(): boolean {
		return this.#pendingSubmittedInput !== undefined;
	}

	async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested || this.isShuttingDown) return;
		// A settling admitted submission may start a turn whose work waitForIdle() must observe again.
		for (;;) {
			await this.session.waitForIdle();
			if (!this.session.hasAdmittedSubmission) break;
			await this.session.waitForAdmittedSubmissions();
		}
		// No await between this check and shutdown(): nothing can be admitted in between.
		if (
			this.isShuttingDown ||
			this.hasPendingSubmission() ||
			this.session.hasAdmittedSubmission ||
			this.session.isStreaming ||
			this.session.queuedMessageCount > 0 ||
			this.session.isRunActive
		) {
			return;
		}
		await this.shutdown({ cancellable: false });
	}

	setToolUIContext(uiContext: ExtensionUIContext, hasUI: boolean): void {
		this.#toolUiContextSetter(uiContext, hasUI);
	}

	present(factory: () => JSXNode, options?: PresentOptions): TranscriptBlock {
		const transcript = this.shell.transcript;
		const block = options?.before
			? transcript.insertBefore(options.before, factory, options)
			: transcript.append(factory, options);
		if (!options?.live) transcript.settle(block);
		return block;
	}

	presentAssistant(message?: AssistantMessage, options?: PresentAssistantOptions): AssistantView {
		return this.#presenter.presentAssistant(message, options);
	}

	createTranscriptReplica(entries: readonly TranscriptEntryLike[], clipped: boolean): TranscriptReplica {
		return new TranscriptReplica(
			{
				mode: this,
				shell: this.shell,
				display: this.#display,
				messages: this.#messageEnv,
				replaySteps: (target, context) => this.#uiHelpers.replaySteps(target, context),
			},
			entries,
			clipped,
		);
	}

	presentMessage(
		message: AgentMessage,
		options?: {
			readonly imageLinks?: readonly (string | undefined)[];
			readonly live?: boolean;
			readonly before?: TranscriptBlock;
		},
	): TranscriptBlock | undefined {
		return this.#presenter.presentMessage(message, options);
	}

	presentToolCall(spec: ToolCallSpec, options?: { readonly before?: TranscriptBlock }): PendingTool {
		// Publish the block together with its registered tool card: fleet indexes appended blocks.
		return batch(() => this.#presenter.presentToolCall(spec, options));
	}

	presentFileChanges(toolCallId: string, toolName: string, details: unknown, at?: number): void {
		batch(() => this.#presenter.presentFileChanges(toolCallId, toolName, details, at));
	}

	presentReadGroup(options?: { readonly before?: TranscriptBlock; readonly firstReadId?: string }): PendingTool {
		return this.#presenter.presentReadGroup(options);
	}

	presentExecRun(
		run: ExecRun,
		options?: { readonly deferred?: boolean; readonly recorded?: BashExecutionMessage | PythonExecutionMessage },
	): ExecRunPresentation {
		return this.#presenter.presentExecRun(run, options);
	}

	transcriptEntry(block: TranscriptBlock): TranscriptEntry | undefined {
		return this.#presenter.transcriptEntry(block);
	}

	presentEvent(event: Accessor<TranscriptEvent>): TranscriptBlock {
		return this.#presenter.presentEvent(event);
	}

	showWorking(kind: WorkingKind, spec: WorkingSpec): void {
		this.#working.show(kind, spec);
		this.syncComposerState();
	}

	clearWorking(kind?: WorkingKind): boolean {
		const cleared = this.#working.clear(kind);
		if (
			cleared &&
			kind === "maintenance" &&
			this.#working.kind === undefined &&
			(this.viewSession.isStreaming || this.viewSession.runStartedAt !== undefined)
		) {
			this.ensureWorkingRow();
		}
		// A run still waiting on outside work or its advisors gets its row back naming the wait.
		if (cleared) this.#eventController.restoreWaitLabel();
		// Synced regardless: Stop also follows `session.isStreaming`, which clears after the submission returns.
		this.syncComposerState();
		return cleared;
	}

	ensureWorkingRow(): void {
		this.#working.ensureTurn();
		this.syncComposerState();
	}

	interceptInput(handler: InputInterceptor): () => void {
		return this.shell.interceptInput(handler);
	}

	addGlobalKeyHandler(handler: (key: KeyEvent) => boolean): () => void {
		return this.shell.addGlobalKeyHandler(handler);
	}

	async suspend<R>(run: () => Promise<R>): Promise<R> {
		const host = this.shell.host;
		if (!host) return await run();
		try {
			return await host.suspend(async () => {
				setTerminalTitleHandoff(true);
				return await run();
			});
		} finally {
			// The handoff left enhanced paste off with the other input modes.
			setTerminalTitleHandoff(false);
			this.#inputController.enableEnhancedPaste();
		}
	}

	/** The terminal's busy indicator (OSC 9;4; the driver keeps it alive where terminals drop it). */
	setTerminalProgress(busy: boolean): void {
		this.shell.host?.driver.setProgress(busy);
	}

	/** Whether a dialog holds the composer's place ({@link showEditorAreaDialog}). */
	editorAreaDialogOpen(): boolean {
		return this.#editorAreaDialog !== undefined;
	}

	/** Show `factory` in the composer's place, as the shell's home focus while open (#3349). */
	showEditorAreaDialog(factory: () => JSXNode, options?: OverlayOptions): OverlayHandle {
		this.#editorAreaDialog?.close();
		const view = mountNode(factory, "An editor-area dialog");
		const frame = this.#frame;
		let closed = false;
		let stopFocus: (() => void) | undefined;
		const handle: OverlayHandle = {
			node: view.node,
			get closed() {
				return closed;
			},
			close: () => {
				if (closed) return;
				closed = true;
				stopFocus?.();
				if (this.#editorAreaDialog === handle) this.#editorAreaDialog = undefined;
				const focused = this.shell.focused();
				const held = focused !== null && (focused === view.node || within(focused, view.node));
				if (frame.editorArea.peek() === view.node) {
					frame.editorArea.set(undefined);
					this.shell.setHome(this.composer.field);
				}
				view.dispose();
				if (held) this.shell.focus(null);
				options?.onClose?.();
			},
		};
		this.#editorAreaDialog = handle;
		frame.editorArea.set(view.node);
		this.shell.setHome(view.node);
		const focus = options?.focus ?? true;
		if (focus === true) this.shell.focus(view.node);
		else if (focus) stopFocus = followFocus(view.node, focus, this.shell);
		return handle;
	}

	/**
	 * Defer command panels while the agent streams (previewed above the editor), mounting them at the next settle.
	 * Tern has no append-only scrollback, so there they mount at once.
	 */
	presentCommandOutput(factory: () => JSXNode, options?: BlockOptions & { readonly live?: boolean }): void {
		if (!this.session.isStreaming || this.shell.native()) {
			this.present(factory, options);
			return;
		}
		const sessionId = this.sessionManager.getSessionId();
		if (this.#pendingCommandOutputSessionId !== sessionId) this.#resetPendingCommandOutput();
		this.#pendingCommandOutputSessionId = sessionId;
		this.#pendingCommandOutput.push(options ? { factory, options } : { factory });
		this.#pendingCommandOutputCommands += 1;
		this.#syncDeferredCommandPreview();
	}

	#resetPendingCommandOutput(): void {
		this.#pendingCommandOutput = [];
		this.#pendingCommandOutputSessionId = undefined;
		this.#pendingCommandOutputCommands = 0;
		this.#pendingCommandOutputPreviewFrom = 0;
	}

	#syncDeferredCommandPreview(): void {
		const deferred = this.hud.deferred;
		batch(() => {
			deferred.panels.set(
				this.#pendingCommandOutput.slice(this.#pendingCommandOutputPreviewFrom).map(item => item.factory),
			);
			deferred.commands.set(this.#pendingCommandOutputCommands);
			deferred.dismissKey.set(appInterruptKeys(this.keybindings)[0] ?? "escape");
		});
	}

	/** Esc: hide the previewed panels (they still mount at the settle); false when none is shown. */
	dismissDeferredCommandOutput(): boolean {
		if (this.#pendingCommandOutputPreviewFrom >= this.#pendingCommandOutput.length) return false;
		this.#pendingCommandOutputPreviewFrom = this.#pendingCommandOutput.length;
		this.#pendingCommandOutputCommands = 0;
		this.#syncDeferredCommandPreview();
		return true;
	}

	/** Mount every command panel queued for the current session while the agent was streaming. */
	flushPendingCommandOutput(): void {
		if (this.#pendingCommandOutput.length === 0) return;
		const pending = this.#pendingCommandOutput;
		const pendingSessionId = this.#pendingCommandOutputSessionId;
		this.#resetPendingCommandOutput();
		this.#syncDeferredCommandPreview();
		if (pendingSessionId !== this.sessionManager.getSessionId()) return;
		for (const item of pending) this.present(item.factory, item.options);
	}

	/** The Spotlight sheet of a shaped tool result: the original beside the text the model saw (or would have). */
	async #showSpotlightSheet(spotlight: SpotlightDetails, reduced: string): Promise<void> {
		if (this.#spotlightSheetHandle || !hasSpotlightOriginal(spotlight)) return;
		const sessionManager = this.viewSession.sessionManager;
		const original = await readArtifactText(sessionManager, spotlight.original.url);
		if (original === null) {
			this.showWarning(`The original of this result is gone (${spotlight.original.url}).`);
			return;
		}
		if (spotlight.holdout || spotlight.gated) {
			const shapedUrl = spotlight.original.shapedUrl;
			const shaped = shapedUrl ? await readArtifactText(sessionManager, shapedUrl) : null;
			if (shaped === null) {
				this.showWarning(`The would-be text of this held-out result is gone (${shapedUrl ?? "never saved"}).`);
				return;
			}
			reduced = shaped;
		}
		if (this.#spotlightSheetHandle) return;
		this.#spotlightSheetHandle = showSheet(
			this.shell,
			spotlightOverlay(spotlight),
			() =>
				jsx(SpotlightSheet, { spotlight, original, reduced, onClose: () => this.#spotlightSheetHandle?.close() }),
			{ onClose: () => this.#onSheetClosed("spotlight") },
		);
	}

	showSessionInfo(info: string, context?: ContextUsage): void {
		this.#hideSessionInfo();
		this.#sessionInfoOverlayHandle = showSheet(
			this.shell,
			SESSION_INFO_SHEET,
			() =>
				jsx(SessionInfo, {
					report: info,
					theme: currentTheme(),
					...(context ? { context } : {}),
					rows: () => this.shell.size().rows,
					onClose: () => this.#hideSessionInfo(),
					onCopy: (text: string) => void this.#copyToClipboardWithStatus(text),
				}),
			{ mouse: "off", onClose: () => this.#onSheetClosed("info") },
		);
	}

	/** Show the viewed session's raw provider stream (a connection line's Open raw stream). */
	async #openRawStream(): Promise<void> {
		await presentRawSseViewer(this.shell, this.viewSession.rawSseDebugBuffer, message =>
			this.showStatus(message, { dim: true }),
		);
	}

	async #copyToClipboardWithStatus(text: string): Promise<void> {
		try {
			await copyToClipboard(text);
			this.showStatus("Copied to clipboard", feedback.receipt);
		} catch (error) {
			this.showWarning(`Failed to copy: ${errorMessage(error)}`);
		}
	}

	/** The sessions a jobs sheet may show, in preference order: the viewed one, then the main one. */
	#jobsSheetSessions(): AgentViewSession[] {
		const viewed = this.viewSession;
		return viewed === this.session ? [viewed] : [viewed, this.session];
	}

	/** The jobs `session`'s jobs sheet lists. */
	#sheetJobIds(session: AgentViewSession): string[] {
		const tree = session.getAsyncJobTree();
		return tree ? [...tree.running, ...tree.recent].map(job => job.id) : [];
	}

	/**
	 * The jobs sheet: the viewed session's job tree, or the main session's when only it lists `selected`,
	 * opened on `selected`; Cancel only on the main session's own tree.
	 */
	showJobsSheet(selected?: string): void {
		if (this.#jobsSheetHandle) return;
		// The viewed session's sheet, unless only the main one lists the selected job (a mention of it).
		const sessions = this.#jobsSheetSessions();
		const session =
			(selected !== undefined && sessions.find(candidate => this.#sheetJobIds(candidate).includes(selected))) ||
			sessions[0]!;
		if (!session.getAsyncJobTree()) {
			this.showWarning("Async background jobs are unavailable in this session.");
			return;
		}
		// Output tails and pids change without events: the sheet reads the session again on this tick.
		const tick = signal(0);
		this.#jobsSheetTimer = setInterval(() => tick.set(tick.peek() + 1), JOBS_SHEET_REFRESH_MS);
		this.#jobsSheetHandle = showSheet(
			this.shell,
			JOBS_SHEET,
			() =>
				jsx(JobsPanel, {
					source: {
						load: () => session.getAsyncJobTree() ?? { running: [], recent: [] },
						inspect: (id: string) => session.inspectAsyncJob(id),
						...(session !== this.session
							? {}
							: {
									cancel: (id: string) => {
										session.cancelAsyncJob(id);
										tick.set(tick.peek() + 1);
									},
								}),
						close: () => this.#jobsSheetHandle?.close(),
					},
					...(selected ? { selected } : {}),
					refresh: tick,
				}),
			{ mouse: "off", onClose: () => this.#onSheetClosed("jobs") },
		);
	}

	/**
	 * A sheet closed: forget its handle. The overlay stack gives the keys back, to a prompt that asked
	 * for them while the sheet hid it (#3349) or to whatever held them before.
	 */
	#onSheetClosed(sheet: "info" | "jobs" | "spotlight"): void {
		if (sheet === "info") this.#sessionInfoOverlayHandle = undefined;
		else if (sheet === "spotlight") this.#spotlightSheetHandle = undefined;
		else {
			this.#jobsSheetHandle = undefined;
			clearInterval(this.#jobsSheetTimer);
			this.#jobsSheetTimer = undefined;
		}
	}

	#hideSessionInfo(): void {
		this.#sessionInfoOverlayHandle?.close();
	}

	resetTranscript(): void {
		this.#uiHelpers.discardParkedView();
		this.transcriptBlocks = new WeakMap();
		this.#frame.welcomeBlock = undefined;
		this.#headerBlocks = [];
		this.shell.transcript.clear();
		this.#frame.showWelcome();
		this.#syncHeaderExtras();
		this.#commandController.clearCommandReport();
	}

	showStatus(message: string, options?: ShowStatusOptions): void {
		this.#uiHelpers.showStatus(message, options);
	}

	showError(message: string): void {
		this.#pendingSubmittedInput = undefined;
		this.clearOptimisticUserMessage();
		this.#working.setMessage();
		this.clearWorking("turn");
		this.#uiHelpers.showError(message);
	}

	showPinnedError(message: string, actions?: readonly ErrorBannerAction[]): void {
		this.#hidePlanReview();
		this.shell.dock
			.slot("errorBanner")
			.set(() => jsx(ErrorBanner, { message, actions, onDismiss: () => this.clearPinnedError() }));
	}

	clearPinnedError(): void {
		this.shell.dock.slot("errorBanner").set(undefined);
	}

	showWarning(message: string, options?: { hideWithToolActivity?: boolean }): void {
		this.#uiHelpers.showWarning(message, options);
	}

	showActiveModelNotice(): void {
		this.#uiHelpers.showActiveModelNotice();
	}

	#handleLspStartupEvent(event: LspStartupEvent): void {
		if (event.type === "failed") {
			this.showWarning(`LSP startup failed: ${event.error}. It will retry lazily on write.`);
			return;
		}

		const failed = event.servers.filter(server => server.status === "error");
		if (failed.length === 0) return;
		const detail = failed.length === 1 && failed[0].error ? `: ${failed[0].error}` : "";
		const names = failed.map(server => server.name).join(", ");
		this.showWarning(`LSP startup failed for ${names}${detail}. It will retry lazily on write.`);
	}

	#warnThemeLoadError(): void {
		const failure = getThemeLoadError();
		const message = failure && `Theme "${failure.name}" could not load; using "dark". ${failure.error}`;
		if (message === this.#warnedThemeLoadError) return;
		this.#warnedThemeLoadError = message;
		if (message) this.showWarning(message);
	}

	/**
	 * Redraw the header under the welcome card: config warnings (#10048) as warning notices, then the
	 * startup changelog. Natively a notice keeps an empty chat's floating composer (it shows under it).
	 */
	#syncHeaderExtras(): void {
		const transcript = this.shell.transcript;
		for (const block of this.#headerBlocks) transcript.remove(block);
		this.#headerBlocks = [];
		const factories: (() => JSXNode)[] = this.session.configWarnings.map(
			warning => () => jsx(NoticeLine, { tone: "warning", message: warning }),
		);
		if (this.#headerAfter) factories.push(this.#headerAfter);
		if (factories.length === 0) return;
		const blocks = transcript.blocks();
		const welcome = this.#frame.welcomeBlock;
		const anchor = welcome ? blocks[blocks.indexOf(welcome) + 1] : blocks[0];
		for (const factory of factories) {
			const block = anchor
				? transcript.insertBefore(anchor, factory, { head: true })
				: transcript.append(factory, { head: true });
			transcript.settle(block);
			this.#headerBlocks.push(block);
		}
	}

	/** Set the working row's label (a function is re-read every frame); no argument restores the default. */
	setWorkingMessage(message?: string | (() => string)): void {
		this.#working.setMessage(message);
	}

	applyPendingWorkingMessage(): void {
		this.#working.applyPending();
	}

	/** Warn daily about logins about to end, now and while the session stays open. */
	watchLoginExpiry(): void {
		this.#loginExpiryTimer = setInterval(() => void this.#warnLoginExpiry(), LOGIN_EXPIRY_CHECK_MS);
		this.#loginExpiryTimer.unref();
		void this.#warnLoginExpiry();
	}

	async #warnLoginExpiry(): Promise<void> {
		// agent.db records which days were warned about across omp processes; without it, stay quiet.
		const storage = settings.getStorage();
		if (!storage) return;
		const { authStorage } = this.session.modelRegistry;
		try {
			// Another process may have renewed the login since this one last read it.
			await authStorage.credentials.poll();
		} catch (error) {
			logger.debug("Login expiry check could not reload credentials", { error: errorMessage(error) });
			return;
		}
		if (!this.#loginExpiryTimer) return;
		const notices = claimLoginExpiryNotices(collectStoredAccounts(authStorage), Date.now(), (key, expiresAtMs) =>
			storage.claimNotice(key, expiresAtMs),
		);
		for (const notice of notices) this.showWarning(notice);
	}

	showNewVersionNotification(newVersion: string): void {
		this.#uiHelpers.showNewVersionNotification(newVersion);
	}

	/** Show (or with `null`, clear) background auto-update progress after the welcome banner's version. */
	showVersionUpdate(update: VersionUpdate | null): void {
		this.#frame.welcome.update.set(update);
	}

	/** Add this launch's release notes below the welcome header (nothing when quiet or hidden). */
	showStartupChangelog(selection: StartupChangelogSelection): void {
		const mode = cfgStartupChangelogMode.get(settings);
		if (cfgStartupQuiet.get(settings) || mode === "hidden") return;
		this.#headerAfter = () => jsx(StartupChangelog, { selection, mode });
		this.#syncHeaderExtras();
	}

	clearEditor(): void {
		this.#uiHelpers.clearEditor();
	}

	updatePendingMessagesDisplay(): void {
		this.#uiHelpers.updatePendingMessagesDisplay();
	}

	queueCompactionMessage(
		text: string,
		mode: "steer" | "followUp",
		images?: ImageContent[],
		options?: { preserveDraft?: boolean; richText?: readonly RichTextPart[] },
	): void {
		this.#uiHelpers.queueCompactionMessage(text, mode, images, options);
	}

	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		return this.#uiHelpers.flushCompactionQueue(options);
	}

	runYieldCompaction(): void {
		if (!this.yieldCompaction) return;
		// Not awaited: the compaction outlives the event dispatch or submission that starts it.
		void this.#commandController
			.runYieldCompaction()
			.catch(error => logger.warn("Queued compaction failed", { error: String(error) }));
	}

	flushPendingExecRuns(): void {
		this.#presenter.flushPendingExecRuns();
	}

	clearPendingExecRuns(): void {
		this.#presenter.clearPendingExecRuns();
	}

	isKnownSlashCommand(text: string): boolean {
		return this.#uiHelpers.isKnownSlashCommand(text);
	}

	addMessageToChat(
		message: AgentMessage,
		options?: { imageLinks?: readonly (string | undefined)[]; live?: boolean },
	): TranscriptBlock[] {
		return this.#uiHelpers.addMessageToChat(message, options);
	}

	renderSessionContext(sessionContext: SessionContext, options?: RenderSessionContextOptions): void {
		for (const message of sessionContext.messages) this.noteDisplayableThinkingContent(message);
		this.#uiHelpers.renderSessionContext(sessionContext, options);
	}

	/** Build a session context in bounded chunks so terminal input runs between event-loop turns. */
	async renderSessionContextIncrementally(
		sessionContext: SessionContext,
		options: RenderSessionContextOptions,
		renderChunk?: () => void,
	): Promise<void> {
		for (const message of sessionContext.messages) this.noteDisplayableThinkingContent(message);
		await this.#uiHelpers.renderSessionContextIncrementally(sessionContext, options, renderChunk);
	}

	/** Park main before viewing an agent; reconcile optimistic prompts from durable history on return. */
	parkView(): void {
		this.#uiHelpers.parkView({
			optimistic: !!this.#pendingSubmittedInput || this.#optimisticUserMessageBlocks.length !== 0,
		});
	}

	async renderInitialMessages(options?: RenderInitialMessagesOptions): Promise<void> {
		// A focus switch replays another session's transcript: claim that session's link schemes first.
		this.#applyExtensionLinks();
		this.#applyTranscriptPresenters();
		await this.#uiHelpers.renderInitialMessages(options);
		this.#reconcileWithTranscript();
	}

	/** Bring transcript-anchored state in line with a transcript just replayed or cut in place. */
	#reconcileWithTranscript(): void {
		void this.#btwController.placeNotes();
		this.syncRetryHintRow();
		// A switch or tree move that changes the transcript strands a `/compact` queued for the old position.
		this.#inputController.releaseStaleYieldCompaction();
	}
	/** Reconcile the idle "F5 to Retry" row with the transcript tail (turn end and every replay). */
	syncRetryHintRow(): void {
		this.#working.syncRetryHint();
	}

	truncateTranscriptFromMessage(message: AgentMessage): boolean {
		if (!this.#uiHelpers.truncateTranscriptFromMessage(message)) return false;
		this.#reconcileWithTranscript();
		return true;
	}

	transcriptMessages(): readonly AgentMessage[] {
		return this.#uiHelpers.transcriptMessages();
	}

	keepTranscriptPrefix(shown: readonly AgentMessage[]): boolean {
		if (!this.#uiHelpers.keepTranscriptPrefix(shown)) return false;
		this.#reconcileWithTranscript();
		return true;
	}

	findLastAssistantMessage(): AssistantMessage | undefined {
		return this.#uiHelpers.findLastAssistantMessage();
	}

	extractAssistantText(message: AssistantMessage): string {
		return this.#uiHelpers.extractAssistantText(message);
	}

	handleExportCommand(text: string): Promise<void> {
		return this.#commandController.handleExportCommand(text);
	}

	handleTraceCommand(): Promise<void> {
		return this.#commandController.handleTraceCommand();
	}

	async handleDumpCommand(): Promise<void> {
		return this.#commandController.handleDumpCommand();
	}

	async handleDumpAllCommand(): Promise<void> {
		return this.#commandController.handleDumpAllCommand();
	}

	async handleDumpAnonCommand(): Promise<void> {
		return this.#commandController.handleDumpAnonCommand();
	}

	handleAdvisorDumpCommand(isRaw?: boolean) {
		return this.#commandController.handleAdvisorDumpCommand(isRaw);
	}

	handleDebugTranscriptCommand(): Promise<void> {
		return this.#commandController.handleDebugTranscriptCommand();
	}

	handleShareCommand(): Promise<void> {
		return this.#commandController.handleShareCommand();
	}

	handleTodoCommand(args: string): Promise<void> {
		return this.#todoCommandController.handleTodoCommand(args);
	}

	handleSessionCommand(): Promise<void> {
		return this.#commandController.handleSessionCommand();
	}

	handleAdvisorStatusCommand(): Promise<void> {
		return this.#commandController.handleAdvisorStatusCommand();
	}

	handleJobsCommand(options?: { full?: boolean }): Promise<void> {
		return this.#commandController.handleJobsCommand(options);
	}

	handleUsageCommand(reports?: UsageReport[] | null): Promise<void> {
		return this.#commandController.handleUsageCommand(reports);
	}

	async handleChangelogCommand(args = ""): Promise<void> {
		await this.#commandController.handleChangelogCommand(args);
	}

	handleHotkeysCommand(): void {
		this.#commandController.handleHotkeysCommand();
	}

	handleToolsCommand(): void {
		this.#commandController.handleToolsCommand();
	}

	handleContextCommand(): Promise<void> {
		return this.#commandController.handleContextCommand();
	}

	#vibeSessionTransitionBlocked(): boolean {
		if (!this.vibeModeEnabled) return false;
		this.showWarning("Exit vibe mode first.");
		return true;
	}

	/** End the session-bound side requests (`/btw`, `/omfg`, `/cleanse`). */
	async #disposeSideRequests(): Promise<void> {
		await this.#btwController.dispose();
		this.#omfgController.dispose();
		this.#cleanseController.dispose();
	}

	async prepareSessionSwitch(): Promise<void> {
		this.#clearJudgmentBatchProgress();
		await this.#disposeSideRequests();
		this.clearPinnedError();
		this.#hidePlanReview();
	}

	async handleClearCommand(): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		await this.prepareSessionSwitch();
		await this.#commandController.handleClearCommand();
	}

	/** User-initiated `/new`: {@link handleClearCommand}, then `plan.defaultOnStartup` as at launch. */
	async handleNewCommand(): Promise<void> {
		const previousSessionId = this.sessionManager.getSessionId();
		await this.handleClearCommand();
		if (this.sessionManager.getSessionId() === previousSessionId) return;
		await this.#applyPlanModeDefault();
	}

	handleFreshCommand(): Promise<void> {
		return this.#commandController.handleFreshCommand();
	}

	handleResetContextCommand(): Promise<void> {
		return this.#commandController.handleResetContextCommand();
	}

	async handleDeleteCommand(): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		await this.prepareSessionSwitch();
		await this.#commandController.handleDeleteCommand();
	}

	async handleForkCommand(placement?: "pane" | "window"): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		if (!placement) {
			await this.#disposeSideRequests();
		}
		await this.#commandController.handleForkCommand(placement);
	}

	async handleMoveCommand(targetPath?: string): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		await this.#commandController.handleMoveCommand(targetPath);
	}

	async handleWorktreeCommand(branch?: string, options?: { keepChanges?: boolean }): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		const worktree = await this.#commandController.handleWorktreeCommand(branch, options);
		if (!worktree) return;
		this.#ownedWorktrees.push(worktree);
		this.#worktreesInHook.add(worktree);
		try {
			await this.#commandController.runWorktreeHook(worktree);
		} finally {
			this.#worktreesInHook.delete(worktree);
		}
	}

	/** Whether {@link maybeAutoCreateWorktree} may ask the user (before the git check, so possibly yes needlessly). */
	mayAskForStartupWorktree(): boolean {
		return cfgWorktreeOnStart.get(this.settings) === "ask";
	}

	/** Apply `worktree.onStart` to a fresh launch (no-op outside git; failures only warn). */
	async maybeAutoCreateWorktree(): Promise<void> {
		try {
			if (
				cfgWorktreeOnStart.get(this.settings) === "off" ||
				!(await canAutoCreateWorktree(this.sessionManager.getCwd(), this.settings))
			)
				return;
			if (
				!this.mayAskForStartupWorktree() ||
				(await this.showHookConfirm(
					"Create a worktree for this session?",
					"Work happens on a new wt/* branch; this checkout stays untouched.",
				))
			)
				await this.handleWorktreeCommand(undefined, { keepChanges: false });
		} catch (err) {
			this.showWarning(`Worktree not created: ${errorMessage(err)}`);
		}
	}

	withBtwSessionMove(operation: () => Promise<boolean>): Promise<boolean> {
		return this.#btwController.withSessionMove(operation);
	}

	handleRenameCommand(title: string): Promise<void> {
		return this.#commandController.handleRenameCommand(title);
	}

	handleMemoryCommand(text: string): Promise<void> {
		return this.#commandController.handleMemoryCommand(text);
	}

	async handleSTTToggle(): Promise<void> {
		await this.#readySTTController()?.toggle(this.composer, this.#dictationCallbacks(this.composer));
	}

	/** The composer microphone: start a draft-only capture, or stop (or cancel the start of) the running one. */
	async #toggleComposerDictation(): Promise<void> {
		if (this.#dictationStarting || this.#sttController?.state === "recording") {
			await this.#sttController?.stop();
			return;
		}
		if (this.#sttController?.state === "transcribing") return;
		const controller = this.#readySTTController();
		if (!controller) return;
		this.#dictationStarting = true;
		if (this.#frame.dictation.peek() !== undefined) this.#frame.dictation.set("starting");
		try {
			await controller.start(this.composer, { ...this.#dictationCallbacks(this.composer), manualSubmit: true });
		} finally {
			this.#dictationStarting = false;
			// A start that failed or was cancelled reports no state of its own.
			if (this.#frame.dictation.peek() === "starting") this.#frame.dictation.set(controller.state);
		}
	}

	dictationSpaceHold(target: DictationTarget): SpaceHoldHandler {
		return {
			// Reactive (a field's `hold` prop follows it): the frame's dictation state is set exactly while stt.enabled is.
			enabled: () => this.#frame.dictation() !== undefined,
			hosted: () => this.shell.host?.feature("hold") === true,
			onStart: () => void this.#readySTTController()?.start(target, this.#dictationCallbacks(target)),
			onEnd: () => void this.#sttController?.stop(),
		};
	}

	/** The speech-to-text controller, created on first use; undefined (warned) under live mode or disabled STT. */
	#readySTTController(): STTController | undefined {
		if (this.#liveCommandController.active) {
			this.showWarning("End live mode before using push-to-talk speech input.");
			return undefined;
		}
		if (!cfgSttEnabled.get(settings)) {
			this.showWarning("Speech-to-text is disabled. Enable it in settings: stt.enabled");
			return undefined;
		}
		this.#sttController ??= new STTController({
			settings: this.settings,
			registry: this.session.modelRegistry,
			getSessionId: () => this.session.sessionId,
			getSessionProvider: () => this.session.model?.provider,
		});
		return this.#sttController;
	}

	/** Callbacks for a capture dictating into `target` (the mic glyph replaces its cursor meanwhile). */
	#dictationCallbacks(target: DictationTarget): SttCallbacks {
		return {
			showWarning: (msg: string) => this.showWarning(msg),
			showStatus: (msg: string) => this.showStatus(msg, { key: "dictation" }),
			clearStatus: () => this.#uiHelpers.clearKeyedStatus("dictation"),
			onLevel: level => this.#frame.dictationLevel.set(meterValue(voiceEnergy(level))),
			onStateChange: (state: SttState) => {
				// Duck assistant speech while the user is talking.
				if (state === "recording") vocalizer.duck();
				else {
					vocalizer.unduck();
					this.#frame.dictationLevel.set(0);
				}
				if (this.#frame.dictation.peek() !== undefined) this.#frame.dictation.set(state);
				if (state === "recording") {
					this.#micCursor?.dispose();
					this.#micCursor = new MicCursor(target);
				} else if (state === "transcribing") {
					this.#micCursor?.showTranscribing();
				} else {
					this.#micCursor?.dispose();
					this.#micCursor = undefined;
				}
			},
		};
	}

	/** Start a `/record` screen capture, or stop the running one and report where it was saved. */
	async toggleRecording(): Promise<void> {
		const active = this.#recorder;
		if (active) {
			this.#recorder = undefined;
			const elapsed = active.elapsedMs;
			await active.stop();
			this.statusLine.setModes({ recording: false });
			this.showStatus(
				`Saved ${formatDuration(elapsed)} recording to ${active.path} · replay: omp play · share: omp clip`,
			);
			return;
		}
		if (this.#recorderStarting) return;
		this.#recorderStarting = true;
		const cwd = this.sessionManager.getCwd();
		try {
			this.#recorder = await SessionRecorder.start({
				frames: this.#frameSource(),
				redactor: await StreamRedactor.load(cwd, cfgStreamRedactPatterns.get(this.settings)),
				title: this.sessionManager.getSessionName() || path.basename(cwd),
				path: newRecordingPath(this.sessionManager.getSessionId()),
			});
		} catch (error) {
			this.showError(`Could not start recording: ${errorMessage(error)}`);
			return;
		} finally {
			this.#recorderStarting = false;
		}
		this.statusLine.setModes({ recording: true });
		this.showStatus(`Recording to ${this.#recorder.path} · /record again to stop`);
	}

	/** Why live mode cannot start right now, or `undefined` when it can. */
	#liveStartBlocker(): string | undefined {
		return this.#dictationStarting || (this.#sttController && this.#sttController.state !== "idle")
			? "Finish the current speech-to-text capture before starting live mode."
			: undefined;
	}

	/** Start or stop the realtime voice surface. */
	async handleLiveCommand(): Promise<void> {
		const blocker = this.#liveStartBlocker();
		if (blocker) {
			this.showWarning(blocker);
			return;
		}
		await this.#liveCommandController.handleCommand();
	}

	/** Start a live session whose audio runs on an extension's own WebRTC peer. */
	async startRemoteLive(options: ExtensionLiveStartOptions): Promise<ExtensionLiveSession> {
		const blocker = this.#liveStartBlocker();
		if (blocker) throw new Error(blocker);
		return await this.#liveCommandController.startRemote(options);
	}

	async showDebugSelector(): Promise<void> {
		await this.#selectorController.showDebugSelector();
	}

	async runDebugTool(id: string): Promise<void> {
		await this.#selectorController.runDebugTool(id);
	}

	showAgentHub(options?: AgentHubOpenOptions): void {
		// On a tray host the key goes into the tray (or nothing); with its agents off it opens the hub.
		if (options?.trayFirst && this.#trayShown()) {
			if (this.hud.tray.focusTray() || cfgDisplayPinnedAgents.get(this.settings) !== "off") return;
		}
		this.#selectorController.showAgentHub(this.#observerRegistry, options, {
			prompt: (act, prompt) => this.#onPromptAction(act, prompt),
			reply: (act, message, copyText) => this.#onTranscriptAction(act, message, copyText),
		});
	}

	resetObserverRegistry(): void {
		this.#observerRegistry.resetSessions();
		this.#observerRegistry.setMainSession(this.sessionManager.getSessionFile() ?? undefined);
	}

	handleBashCommand(command: string, excludeFromContext?: boolean): Promise<void> {
		return this.#commandController.handleBashCommand(command, excludeFromContext);
	}

	handlePythonCommand(code: string, excludeFromContext?: boolean): Promise<void> {
		return this.#commandController.handlePythonCommand(code, excludeFromContext);
	}

	async handleMCPCommand(text: string): Promise<void> {
		await new MCPCommandController(this).handle(text);
	}

	async handleSSHCommand(text: string): Promise<void> {
		await new SSHCommandController(this).handle(text);
	}

	handleCompactCommand(
		customInstructions?: string,
		mode?: CompactMode,
		beforeFlush?: (outcome: CompactionOutcome) => void | Promise<void>,
		options?: Pick<CompactOptions, "internalGuidance" | "readerModel">,
	): Promise<CompactionOutcome> {
		return this.#commandController.handleCompactCommand(customInstructions, mode, beforeFlush, options);
	}

	handleShakeCommand(mode: ShakeMode): Promise<void> {
		return this.#commandController.handleShakeCommand(mode);
	}

	executeCompaction(
		customInstructionsOrOptions?: string | CompactOptions,
		isAuto?: boolean,
	): Promise<CompactionOutcome> {
		return this.#commandController.executeCompaction(customInstructionsOrOptions, isAuto);
	}

	openInBrowser(urlOrPath: string): void {
		this.#commandController.openInBrowser(urlOrPath);
	}

	showSettingsSelector(): void {
		this.#selectorController.showSettingsSelector();
	}

	showUsageDashboard(reports: UsageReport[], sessionAiu?: AiuTotals): void {
		this.#selectorController.showUsageDashboard(reports, sessionAiu);
	}

	showAdvisorConfigure(): void {
		this.#selectorController.showAdvisorConfigure();
	}

	showHistorySearch(): void {
		this.#selectorController.showHistorySearch();
	}

	showExtensionsDashboard(): void {
		void this.#selectorController.showExtensionsDashboard();
	}

	showAgentsDashboard(): void {
		void this.#selectorController.showAgentsDashboard();
	}

	showGitUi(revision?: string): void {
		void this.#selectorController.showGitTui(revision);
	}

	showModelSelector(options?: { temporaryOnly?: boolean }): void {
		this.#selectorController.showModelSelector(options);
	}

	switchSessionModel(model: Model, thinkingLevel?: ConfiguredThinkingLevel, speed?: ModelSpeed): Promise<void> {
		return this.#selectorController.switchSessionModel(model, thinkingLevel, speed);
	}

	showPluginSelector(mode?: "install" | "uninstall"): Promise<void> {
		return this.#selectorController.showPluginSelector(mode);
	}

	showUserMessageSelector(options?: RewindOpen): Promise<void> {
		return this.#selectorController.showUserMessageSelector(options);
	}

	showCopySelector(): Promise<void> {
		return this.#selectorController.showCopySelector();
	}

	showTreeSelector(): Promise<void> {
		return this.#selectorController.showTreeSelector();
	}

	showThinkingSelector(): void {
		this.#selectorController.showThinkingSelector();
	}

	showSessionSelector(source?: ForeignSessionSource): void {
		void this.#selectorController.showSessionSelector(source);
	}

	async handleResumeSession(sessionPath: string, options?: ResumeSessionOptions): Promise<void> {
		await this.#selectorController.handleResumeSession(sessionPath, options);
	}

	handleSessionDeleteCommand(): Promise<void> {
		return this.#selectorController.handleSessionDeleteCommand();
	}

	showOAuthSelector(mode: "login" | "logout", providerId?: string): Promise<void> {
		return this.#selectorController.showOAuthSelector(mode, providerId);
	}

	showSessionPinSelector(): Promise<void> {
		return this.#selectorController.showSessionPinSelector();
	}

	showResetUsageSelector(): Promise<void> {
		return this.#selectorController.showResetUsageSelector();
	}

	async showProviderSetup(): Promise<void> {
		const { runProviderSetupWizard } = await import("./setup");
		await runProviderSetupWizard(this);
	}

	showHookConfirm(
		title: string,
		message: string,
		dialogOptions?: InteractiveSelectorDialogOptions,
		extra?: { kind?: DialogKind },
	): Promise<boolean> {
		return this.#extensionUiController.showHookConfirm(title, message, dialogOptions, extra);
	}

	handleCtrlC(): void {
		this.#inputController.handleCtrlC();
	}

	handleCtrlD(): void {
		this.#inputController.handleCtrlD();
	}

	handleCtrlZ(): void {
		this.#inputController.handleCtrlZ();
	}

	/** Ctrl+L: replay the display and re-query the terminal's appearance (a prompt theme change replays again). */
	resetDisplayAfterAppearanceRefresh(): void {
		const host = this.shell.host;
		if (!host) return;
		this.#appearanceRefreshDeadline = Date.now() + CTRL_L_APPEARANCE_RESPONSE_DEADLINE_MS;
		host.driver.refreshAppearance();
		host.replayHistory();
	}

	handleDequeue(): void {
		this.#inputController.handleDequeue();
	}

	restoreCompactionQueueToEditor(status?: string): void {
		this.#inputController.restoreCompactionQueueToEditor(status);
	}

	waitForSubmissionDispatches(): Promise<void> {
		return this.#inputController.waitForSubmissionDispatches();
	}

	handleImagePaste(): Promise<boolean> {
		return this.#inputController.handleImagePaste();
	}

	handleImagePathPaste(path: string): Promise<void> {
		return this.#inputController.handleImagePathPaste(path);
	}

	/** Queue slash-command input behind the active turn. */
	handleQueueCommand(
		message: string,
		detached?: Pick<SubmittedUserInput, "text" | "richText" | "images" | "imageLinks">,
	): Promise<void> {
		return this.#inputController.handleQueueCommand(message, detached);
	}

	handleBtwCommand(question: string, images?: ImageContent[], title?: string): Promise<boolean> {
		return this.#btwController.start(question, images, title);
	}

	handleTanCommand(work: string, images?: ImageContent[]): Promise<boolean> {
		return this.#tanCommandController.start(work, images);
	}

	hasActiveBtw(): boolean {
		return this.#btwController.hasActiveRequest();
	}

	handleBtwEscape(): boolean {
		return this.#btwController.handleEscape();
	}

	get isAskWaiting(): boolean {
		return this.#extensionUiController.composerAsk() !== undefined;
	}

	focusAsk(): boolean {
		return this.#extensionUiController.focusAsk();
	}

	cancelAsk(): boolean {
		return this.#extensionUiController.cancelAsk();
	}

	get isBtwFocused(): boolean {
		return this.#btwController.isFocused();
	}

	get tangentFocus(): string | undefined {
		return this.#tangents.focused();
	}

	submitTangentMessage(text: string, images?: ImageContent[], richText?: readonly RichTextPart[]): Promise<void> {
		return this.#tangents.submit(text, images, richText);
	}

	handleTangentEscape(): boolean {
		return this.#tangents.handleEscape();
	}

	dispatchTangent(work: string, start: number): TanDispatch {
		return this.#tangents.dispatch(work, start);
	}

	submitBtwFollowUp(question: string, images?: ImageContent[]): Promise<boolean> {
		return this.#btwController.submitFollowUp(question, images);
	}

	stageBtwAside(message: BtwSpanMessage): BtwAsideStage | undefined {
		return this.#btwController.stageAside(message);
	}

	askBtwWhileWorking(message: BtwSpanMessage): Promise<boolean> {
		return this.#btwController.askWhileWorking(message);
	}

	canBranchBtw(): boolean {
		return this.#btwController.canBranch();
	}

	/** Reserves plain `b` only after /btw has a completed branch action to handle. */
	handlesBtwBranchKey(): boolean {
		return this.#btwController.handlesBranchKey();
	}

	handleBtwBranchKey(): Promise<boolean> {
		return this.#btwController.handleBranch();
	}

	canCopyBtw(): boolean {
		return this.#btwController.canCopy();
	}

	isGuidedGoalInterviewActive(): boolean {
		return this.#guidedGoalInterviewActive && !this.goalModeEnabled && !this.goalModePaused;
	}

	handleBtwCopyKey(): Promise<boolean> {
		return this.#btwController.handleCopy();
	}

	canFollowUpBtw(): boolean {
		return this.#btwController.canFollowUp();
	}

	handleBtwFollowUpKey(): boolean {
		return this.#btwController.handleFollowUp();
	}

	handleBtwInjectKey(): boolean {
		return this.#btwController.handleInject();
	}

	handleBtwTabKey(): boolean {
		return this.#btwController.handleTabKey();
	}

	handleBtwFoldKey(): boolean {
		return this.#btwController.handleFoldKey();
	}

	foldAnsweredAside(): void {
		this.#btwController.foldAnsweredAside();
	}

	async handleBtwBranch(
		question: string,
		assistantMessage: AssistantMessage,
		leafId: string,
		sessionId: string,
		images?: ImageContent[],
	): Promise<void> {
		try {
			const result = await this.session.branchFromBtw(question, assistantMessage, leafId, sessionId, images);
			if (result.cancelled) return;
			await this.#disposeSideRequests();
			await this.renderInitialMessages({ clearTerminalHistory: true });
			this.updateEditorBorderColor();
			this.showStatus(
				result.sessionFile ? `Branched /btw to ${path.basename(result.sessionFile)}` : "Branched /btw",
			);
		} catch (error) {
			this.showError(`Cannot branch /btw: ${errorMessage(error)}`);
		}
	}

	handleOmfgCommand(complaint: string): Promise<void> {
		return this.#omfgController.start(complaint);
	}

	hasActiveOmfg(): boolean {
		return this.#omfgController.hasActiveRequest();
	}

	handleOmfgEscape(): boolean {
		return this.#omfgController.handleEscape();
	}

	handleCleanseCommand(args: string): Promise<void> {
		return this.#cleanseController.start(args);
	}

	hasActiveCleanse(): boolean {
		return this.#cleanseController.hasActiveRun();
	}

	handleCleanseEscape(): boolean {
		return this.#cleanseController.handleEscape();
	}

	showCommandReport(options: { title: string; head?: TspText; body: () => JSXNode }): void {
		this.#commandController.showCommandReport(options);
	}

	dismissCommandReport(): boolean {
		return this.#commandController.dismissCommandReport();
	}

	commandReportRows(): number | undefined {
		const below = this.shell.rowsBelow("report");
		if (below === undefined) return undefined;
		// Fullscreen keeps the screen for the transcript: every report opens as a page there.
		return this.#frame.screen() === "fullscreen" ? 0 : this.shell.size().rows - below;
	}

	cycleThinkingLevel(): void {
		this.#inputController.cycleThinkingLevel();
	}

	cycleRoleModel(direction?: "forward" | "backward"): Promise<void> {
		return this.#inputController.cycleRoleModel(direction);
	}

	toggleToolOutputExpansion(): void {
		this.#inputController.toggleToolOutputExpansion();
	}

	setToolsExpanded(expanded: boolean): void {
		this.#inputController.setToolsExpanded(expanded);
	}

	toggleThinkingBlockVisibility(): void {
		this.#inputController.toggleThinkingBlockVisibility();
	}

	toggleTodoExpansion(): void {
		this.setTodoExpanded(!this.todoExpanded);
	}

	setTodoExpanded(expanded: boolean): void {
		this.todoExpanded = expanded;
		if (expanded) {
			const owner = this.#todoPhasesOwner ?? this.viewSession;
			this.#cancelTodoAutoClearTimer();
			this.#todoHudHidden = false;
			const appendReveal = (): boolean => {
				const data = createTodoHudStateData(owner.sessionManager.getBranch(), this.todoPhases, "revealed");
				if (data) owner.sessionManager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, data);
				return data !== undefined;
			};
			let appended = true;
			try {
				appended = appendReveal();
			} catch (error) {
				logger.warn("Failed to persist TODO HUD reveal", { error });
			}
			if (!appended) {
				const isCurrent = this.#todoHudSnapshot(owner);
				void owner
					.settleInFlightMessagePersistence()
					.then(() => isCurrent() && appendReveal())
					.catch(error => logger.warn("Failed to persist TODO HUD reveal", { error }));
			}
		}
		this.#renderTodoList();
	}

	setTodos(todos: TodoItem[] | TodoPhase[]): void {
		this.todoPhases =
			todos.length > 0 && "tasks" in todos[0]
				? (todos as TodoPhase[])
				: [{ name: "Todos", tasks: todos as TodoItem[] }];
		this.#todoPhasesOwner = this.viewSession;
		this.#syncTodoHudState(this.viewSession);
		this.#renderTodoList();
	}

	async reloadTodos(source: AgentViewSession = this.session): Promise<void> {
		await this.#loadTodoList(source);
	}

	openExternalEditor(): void {
		void this.#inputController.openExternalEditor();
	}

	registerExtensionShortcuts(): void {
		this.#inputController.registerExtensionShortcuts();
	}

	initHooksAndCustomTools(): Promise<void> {
		return this.#extensionUiController.initHooksAndCustomTools();
	}

	getToolUIContext(): ExtensionUIContext | undefined {
		return this.#extensionUiController.getToolUIContext();
	}

	emitCustomToolSessionEvent(
		reason: "start" | "switch" | "branch" | "tree" | "shutdown",
		previousSessionFile?: string,
	): Promise<void> {
		return this.#extensionUiController.emitCustomToolSessionEvent(reason, previousSessionFile);
	}

	setHookWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void {
		this.#extensionUiController.setHookWidget(key, content, options);
	}

	setHookStatus(key: string, text: string | undefined): void {
		this.#extensionUiController.setHookStatus(key, text);
	}

	/**
	 * Send `/schedule`d prompts when due and keep their countdown on the status line; the
	 * returned function stops both.
	 */
	#runScheduledPrompts(): () => void {
		const scheduler = this.session.scheduledPrompts;
		let refresh: NodeJS.Timeout | undefined;
		const render = (): void => {
			clearTimeout(refresh);
			const now = Date.now();
			this.setHookStatus(SCHEDULED_PROMPTS_STATUS_KEY, formatScheduledStatus(scheduler.prompts, now));
			const delay = scheduledStatusRefreshMs(scheduler.prompts, now);
			if (delay === undefined) return;
			refresh = setTimeout(render, delay);
			refresh.unref?.();
		};
		const unsubscribe = scheduler.subscribe(render);
		render();
		scheduler.start();
		return () => {
			unsubscribe();
			clearTimeout(refresh);
			scheduler.stop();
		};
	}

	showHookSelector(
		title: string,
		options: ExtensionUISelectItem[],
		dialogOptions?: InteractiveSelectorDialogOptions,
		extra?: { slider?: HookSelectorSlider; kind?: DialogKind },
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookSelector(title, options, dialogOptions, extra);
	}

	hideHookSelector(): void {
		this.#extensionUiController.hideHookSelector();
	}

	showHookInput(
		title: string,
		placeholder?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		extra?: { kind?: DialogKind },
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookInput(title, placeholder, dialogOptions, extra);
	}

	showSecretPastePrompt(question: SecretPasteQuestion): Promise<SecretPasteAnswer | undefined> {
		return this.#extensionUiController.showSecretPastePrompt(question);
	}

	invalidateSecretsAutocomplete(): void {
		this.#inputController.invalidateSecretsAutocomplete();
	}

	hideHookInput(): void {
		this.#extensionUiController.hideHookInput();
	}

	showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		extra?: { promptStyle?: boolean; kind?: DialogKind },
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookEditor(title, prefill, dialogOptions, extra);
	}

	hideHookEditor(): void {
		this.#extensionUiController.hideHookEditor();
	}

	showHookNotify(message: string, type?: "info" | "warning" | "error"): void {
		this.#extensionUiController.showHookNotify(message, type);
	}

	showHookCustom<T>(factory: ExtensionCustomFactory<T>, options?: ExtensionCustomOptions): Promise<T> {
		return this.#extensionUiController.showHookCustom(factory, options);
	}

	showExtensionError(extensionPath: string, error: string): void {
		this.#extensionUiController.showExtensionError(extensionPath, error);
	}

	showToolError(toolName: string, error: string): void {
		this.#extensionUiController.showToolError(toolName, error);
	}
}
