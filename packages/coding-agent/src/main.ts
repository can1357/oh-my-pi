import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as tty from "node:tty";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { AudioContent, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { getModelPricingStatus, modelsAreEqual, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import type { ResumeCwdPin } from "./task/persisted-revive";
import { ensureSqliteLockShim, errorMessage, isEisdir, isEnoent, isEnotdir, isFsError } from "@oh-my-pi/pi-utils";
import { bindAgentMesh } from "./irc/mesh";
import {
	APP_NAME,
	directoryIsEnterable,
	directoryIsMissing,
	getAgentDir,
	getLogPath,
	getProjectDir,
	normalizePathForComparison,
	setProjectDir,
	VERSION,
} from "@oh-my-pi/pi-utils/dirs";
import { $env, isBunTestRuntime, isCompiledBinary, setInteractiveHost } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { fuzzyFilter } from "./utils/fuzzy";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { reset as resetCapabilities } from "./capability";
import {
	type Args,
	reportInvalidFlagValues,
	reportUnrecognizedFlags,
	validateGoalLaunch,
	validateGoalStartup,
	validateRestoreLaunch,
	validateRestorePrompt,
	validateToolNames,
} from "./cli/args";
import { applyExtensionFlags, type ExtensionFlagSink } from "./cli/extension-flags";
import { isSessionPathArg } from "./cli/flag-tables";
import type * as FileProcessor from "./cli/file-processor";
import { buildInitialMessage } from "./cli/initial-message";
import { KeybindingsManager } from "./config/keybindings/keybindings";
import { formatKeyHint } from "./ui/keys/hints";
import type { SessionPickerOptions } from "./modes/view-model/apps/session-picker";
import type * as BuildService from "./cli/build-service";
import type * as AutoUpdate from "./cli/auto-update";
import type * as UpdateCli from "./cli/update-cli";
import { applyStartupCwd } from "./cli/startup-cwd";
import { isSourceCheckout, managedInstallName } from "./cli/managed-install";
import { findConfigFile } from "./config";
import { cfgNoJudge, cfgNoSpotlight, cfgOffline } from "./config/auxiliary-model-policy";
import { type HydrateStartupModelCaches, ModelRegistry } from "./config/model-registry";
import {
	getModelPreset,
	sameSessionModelPreset,
	startupSessionModelPreset,
	unsavedModelPresetWarning,
} from "./config/model-presets";
import { formatModelSelectorValue, MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "./config/model-selector";
import { registerDebugSignal } from "./debug/debug-request";
import { sanitizeDisplayWarnings } from "./utils/render-utils";
import {
	disabledProviderIds,
	expandRoleAlias,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	modelSelectorProviderHint,
	resolveCliModel,
	resolveConfiguredModelPatterns,
	resolveModelRoleValue,
	resolveModelScope,
	type ScopedModel,
	scopeAllowList,
	splitCliModelSpeed,
	tryResolveExplicitProviderCliModel,
} from "./config/model-resolver";
import { ModelsConfigFile } from "./config/models-config";
import { modelSpeedError, serviceTierSettingToTier } from "./config/service-tier";
import { all, combine, type ProtocolHost } from "./config/registry";
import { Settings, settings } from "./config/settings";
import { initializeWithSettings } from "./discovery";
import {
	clearPluginRootsAndCaches,
	injectPluginDirRoots,
	preloadPluginRoots,
	resolveActiveProjectRegistryPath,
} from "./discovery/helpers";
import { injectOmpExtensionCliRoots } from "./discovery/omp-extension-roots";
import { aggregateExtensionFlags } from "./extensibility/extensions/flags";
import { formatExtensionLoadNotifications } from "./extensibility/extensions/load-errors";
import {
	loadSessionExtensions,
	loadTrustedSessionExtensions,
	resolveTrustedExtensionPaths,
} from "./extensibility/extensions/session-discovery";
import type { ExtensionUIContext } from "./extensibility/extensions/types";
import {
	scheduleMarketplaceAutoUpdate,
	type MarketplaceAutoUpdateOptions,
} from "./extensibility/plugins/marketplace-auto-update";
import type { MCPManager } from "./mcp";
import { cfgMcpAllowedServers } from "./mcp/settings";
import type { InteractiveMode } from "./modes/interactive-mode";
import { offerForeignConfigMigration, pendingForeignConfigMigration } from "./modes/foreign-config-migration";
import { formatSessionContinuationNotice } from "./modes/persistence-failure";
import { claimRpcInput } from "./modes/rpc/rpc-input";
import type { NoticeEvent } from "./modes/rpc/wire/rpc-wire.generated";
import { CURRENT_SETUP_VERSION } from "./config/setup-version";
import type * as SetupWizardModule from "./modes/setup";
import { invokeSkillCommandFromText, isKnownSkillCommand, submitCliPrompt } from "./modes/skill-command";
import {
	applyStartupComposerPreferences,
	type ComposerLease,
	stopPendingStartupComposer,
	takeStartupComposerLease,
} from "./modes/startup-frame";
import type { SubmittedUserInput } from "./modes/types";
import { createWarpEventBridgeExtension } from "./modes/warp-events";
import { AgentLifecycleManager, type PersistedSubagentReviverFactory } from "./registry/agent-lifecycle";
import type { CreateAgentSessionOptions, CreateAgentSessionResult, createAgentSession } from "./sdk";
import type { AgentSession } from "./session/agent-session";
import {
	createAuthStorageSettingsSync,
	describeAuthBrokerStartupError,
	discoverSessionAuthStorage as discoverAuthStorage,
} from "./session/auth-broker-config";
import type { AuthStorage } from "./session/auth-storage";
import { describePendingToolCalls, recordSessionActivation } from "./session/exit-diagnostics";
import { SessionModelRestoreError } from "./session/model-restore-error";
import { resolvePrewalkTarget } from "./session/prewalk-target";
import type * as ForeignSessionImport from "./session/foreign-session-import";
import type { ForeignSessionInfo, ForeignSessionSource, ForeignSessionStore } from "./session/foreign-session-store";
import {
	findSessionContinuation,
	type PickerListing,
	readFamilyTree,
	readSessionInfo,
	resolveExplicitSessionId,
	resolveResumeTarget,
	resolveResumableSession,
	type SessionContinuation,
	SessionIdError,
	type SessionInfo,
} from "./session/session-listing";
import { ForkSourceNotFoundError, SessionManager, SessionMoveRefusedError } from "./session/session-manager";
import { readSessionHeaderPrefix } from "./session/session-header-id";
import { sessionDirForCwd } from "./session/session-paths";
import { forkIfMovedAway } from "./session/session-transfer";
import { shouldShowStartupSplash } from "./startup-splash";
import { startParentWatchdog } from "./subprocess/parent-watchdog";
import {
	discoverSystemPromptOverride,
	discoverTitleSystemPromptFile,
	loadSystemPromptTemplateFile,
	resolvePromptInput,
} from "./system-prompt";
import type { RestoreOutcome } from "./task/restore";
import { createTelemetryExportConfig, initTelemetryExport, isTelemetryExportEnabled } from "./telemetry-export";
import { cfgTelemetryOtlpExportEnabled } from "./telemetry-settings";
import { registerLocalInferenceApi } from "./tiny/local-inference-api";
import { automaticThinkingLevel, concreteThinkingLevel, parseConfiguredThinkingLevel } from "./thinking/levels";
import type { LspStartupServerInfo } from "./tools";
import { getChangelogPath, readLastChangelogVersion, resolveStartupChangelogForDisplay } from "./utils/changelog";
import { EventBus } from "./utils/event-bus";
import { resolveFirstLaunchPythonEvalWarning } from "./eval/startup-warning";
import {
	OUTPUT_SCHEMA_MODE_REQUIRES_SCHEMA,
	OUTPUT_SCHEMA_NO_RESULT_EXIT_CODE,
	resolveOutputSchema,
} from "./cli/output-schema";
import { CliUsageError } from "./cli/usage-error";
import type * as GcAutoCompress from "./cli/gc-auto-compress";
import { cfgGcAutoCompress } from "./cli/gc-settings";
import { cfgGoalEnabled } from "./goals/settings";
import { cfgPlanDefaultOnStartup, cfgPlanEnabled } from "./plan-mode/settings";

import { cfgAdvisorEnabled } from "./advisor/settings";
import { syncRelayInstallsOnStartup } from "./tools/browser/relay/installs";
import { claimTerminal } from "./tools/browser/terminal-owner";
import { cfgAsyncPrintWake, cfgLaunchPersist, cfgToolsApprovalMode } from "./tools/settings";
import {
	cfgAutocompleteMaxVisible,
	cfgAutoResume,
	cfgColorBlindMode,
	cfgComposerShape,
	cfgImagesNoAutoResize,
	cfgMarketplaceAutoUpdate,
	cfgMotionResolved,
	cfgSetupVersion,
	cfgStartupChangelogMode,
	cfgStartupCheckUpdate,
	cfgStartupModelScopeNotice,
	cfgStartupQuiet,
	cfgStartupSetupWizard,
	cfgStartupShowSplash,
	cfgSymbolPreset,
	cfgThemeDark,
	cfgThemeLight,
	cfgTuiImeSafeCursor,
	cfgTuiResizeScrollback,
	cfgTuiScreen,
	cfgTuiSpinnerInterval,
	cfgTuiVimMode,
	cfgTuiMaxFps,
	cfgTuiMotion,
	cfgUpdateAuto,
	cfgUpdateChannel,
} from "./modes/settings";
import {
	cfgDefaultThinkingLevel,
	cfgExternalThinking,
	cfgHideThinkingBlock,
	cfgOmitThinking,
	cfgPrewalkEnabled,
	cfgPrewalkInto,
	cfgSessionMaxCost,
	cfgSessionWarnCost,
	cfgSessionWorktreeScope,
} from "./session/settings";
import { cfgDisabledProviders, cfgEnabledModels, cfgModelProviderOrder, cfgModelRoles } from "./config/model-settings";
import { cfgTaskAgentIdleTtlMs, cfgTaskMaxRecursionDepth } from "./task/settings";
import { canSpawnAtDepth } from "./task/types";
import { cfgSkillsIncludeSkills } from "./extensibility/settings";
import { cfgWorkspaceAdditionalDirectories } from "./session/context-settings";
import { ensureTheme, getTerminalAppearance, initTheme, stopThemeWatcher } from "./ui/theme/service";

type RunAcpMode = (createSession: AcpSessionFactory) => Promise<never>;

type SessionPicker = (
	sessions: SessionInfo[],
	options?: SessionPickerOptions<SessionInfo>,
) => Promise<SessionInfo | null>;

/** Resume/import-only graph boundary; ordinary launches never construct a picker. */
async function loadSessionPicker(init?: { foreign?: boolean }): Promise<SessionPicker> {
	const [{ selectSession }, { HistoryStorage }, { loadPinnedSessionIds, setSessionPinned }, { FileSessionStorage }] =
		await Promise.all([
			import("./cli/session-picker"),
			import("./session/history-storage"),
			import("./session/session-pins"),
			import("./session/session-storage"),
		]);
	return (sessions, options) => {
		const storage = new FileSessionStorage();
		// The picker runs before interactive mode loads the user's keymap, and its pin keys are remappable.
		KeybindingsManager.create();
		return selectSession(sessions, options, {
			loadPinnedIds: loadPinnedSessionIds,
			loadHistoryMatcher: () => {
				const history = HistoryStorage.open();
				return (query, sessionIds) => history.matchingSessionExcerpts(query, 200, sessionIds);
			},
			deleteSession: async session => {
				await storage.deleteSessionWithArtifacts(session.path);
				return true;
			},
			// Foreign import pickers list source-owned sessions, every project's passed in: the rest is native-only.
			...(init?.foreign
				? {}
				: {
						renameSession: (session: SessionInfo, title: string) =>
							SessionManager.renameSessionTitle(session.path, title, { cwd: session.cwd }),
						setSessionPinned: (session: SessionInfo, pinned: boolean) => setSessionPinned(session.id, pinned),
						loadFamilyTree: paths => readFamilyTree(paths, storage),
						loadAllSessions: () => SessionManager.listAllForPicker(storage),
					}),
		});
	};
}

/**
 * A startup notice goes to stdout, except where stdout carries structured output: `--mode json`, `--output-schema`,
 * and the protocol modes (`rpc`, `rpc-ui`, `acp`), whose clients read only frames there.
 */
export function writeStartupNotice(parsedArgs: Pick<Args, "mode" | "outputSchema">, text: string): void {
	startupNoticeStream(parsedArgs).write(text);
}

function startupNoticeStream(parsedArgs: Pick<Args, "mode" | "outputSchema">): NodeJS.WriteStream {
	return parsedArgs.mode === "acp" || isRpcMode(parsedArgs.mode) ? process.stderr : commandOutputStream(parsedArgs);
}

/** Where a command's own result (`--version`, `--export`) goes: stdout, unless it carries `--mode json` or a schema result. */
function commandOutputStream(parsedArgs: Pick<Args, "mode" | "outputSchema">): NodeJS.WriteStream {
	return parsedArgs.mode === "json" || parsedArgs.outputSchema !== undefined ? process.stderr : process.stdout;
}

/** An RPC startup failing closed on a saved model exits before `ready`: deliver the reason as a stdout `notice`. */
async function writeRpcModelRestoreNotice(message: string): Promise<void> {
	const frame: NoticeEvent = { type: "notice", level: "error", message, source: "session-model-restore" };
	const { promise, resolve } = Promise.withResolvers<void>();
	// The startup error ends the process either way; delivery failure only loses the frame.
	process.stdout.write(`${JSON.stringify(frame)}\n`, () => resolve());
	await promise;
}

/** Print a non-fatal startup warning to stderr, for launches (and `omp render-system`) without a UI to show it in. */
export function writeStartupWarning(warning: string): void {
	process.stderr.write(`${chalk.yellow(`Warning: ${warning}`)}\n`);
}

function exitWithError(message: string, code = 1): never {
	process.stderr.write(`${chalk.red(message)}\n`);
	process.exit(code);
}

/** A schema run's stdout is the result alone, and a picker draws on stdout: refuse it with the way out. */
function schemaLaunchPickerError(flag: string): CliUsageError {
	const fix =
		flag === "--resume"
			? "pass a session id to --resume"
			: `import with plain \`${APP_NAME} ${flag}\` first, then pass its id to --resume`;
	return new CliUsageError(`--output-schema cannot open the session picker; ${fix}.`);
}

/** Writes `text` dimmed and quits: startup armed long-lived handles that would keep the process alive. */
function exitWithNotice(parsedArgs: Pick<Args, "mode" | "outputSchema">, text: string): never {
	writeStartupNotice(parsedArgs, `${chalk.dim(text)}\n`);
	stopStartupWatchdog();
	// An --output-schema launch that ends here printed no result.
	process.exit(parsedArgs.outputSchema !== undefined ? OUTPUT_SCHEMA_NO_RESULT_EXIT_CODE : 0);
}

function unknownErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : "Unknown error occurred";
}

function isRpcMode(mode: Args["mode"]): mode is "rpc" | "rpc-ui" {
	return mode === "rpc" || mode === "rpc-ui";
}

async function checkForNewVersion(currentVersion: string): Promise<string | undefined> {
	if (!cfgStartupCheckUpdate.get(settings) && !cfgUpdateAuto.get(settings)) {
		return;
	}
	try {
		// Checkouts update through git and a manager (Tern) updates its own omp.
		if (isSourceCheckout() || (await managedInstallName(process.execPath))) return;
		const channel = cfgUpdateChannel.get(settings);
		// Naming the running version lets the build service prepare the patch `omp update` will use.
		let version: string;
		if (isCompiledBinary()) {
			const { fetchBuild } = require("./cli/build-service") as typeof BuildService;
			({ version } = await fetchBuild({ channel }, { timeoutMs: 5_000, fromVersion: currentVersion }));
		} else {
			const { getLatestRelease } = require("./cli/update-cli") as typeof UpdateCli;
			({ version } = await getLatestRelease({ timeoutMs: 5_000, channel }));
		}
		return Bun.semver.order(version, currentVersion) > 0 ? version : undefined;
	} catch (error) {
		// Offline or a refused (unsigned, forged) build: no notice, but leave a trace.
		logger.warn("Update check failed", { error: error instanceof Error ? error.message : String(error) });
		return undefined;
	}
}

// Protocol hosts pin OMP's neutral `protocolDefault`s instead of the user's interactive preferences,
// only while nothing configures the setting (#2598, #3207).
function applyProtocolDefaults(host: ProtocolHost, targetSettings: Settings): void {
	for (const setting of all()) {
		if (setting.definition.protocolDefault?.includes(host)) setting.pinDefault(targetSettings);
	}
}

/** `--no-ui` only applies to RPC modes; reject it elsewhere (exit 1). */
function rejectNoUiWithoutRpc(args: Pick<Args, "noUi" | "mode">): void {
	if (args.noUi && !isRpcMode(args.mode)) exitWithError("Error: --no-ui requires --mode rpc or --mode rpc-ui");
}

/** Fail an interactive launch whose stdin is not a terminal: the TUI cannot run there. */
function exitWithoutTerminal(): never {
	process.stderr.write(
		`${chalk.red("Error: interactive mode requires a terminal, but stdin is not a TTY.")}\n` +
			`Pass a prompt (\`${APP_NAME} -p "…"\`), pipe one on stdin, or use \`--mode rpc\`.\n`,
	);
	process.exit(2);
}

/** Reads a non-TTY stdin stream as prompt text. */
export async function readPipedInput(): Promise<string | undefined> {
	if (process.stdin.isTTY === true) return undefined;
	// A producer that never writes nor closes would block startup silently: say so after 1s.
	const notice = isBunTestRuntime()
		? undefined
		: setTimeout(() => {
				process.stderr.write(
					`${chalk.dim(`Reading prompt from piped stdin (waiting for EOF; ${formatKeyHint("ctrl+c")} to abort)…`)}\n`,
				);
			}, 1000);
	notice?.unref?.();
	try {
		const text = await Bun.stdin.text();
		return text.trim().length === 0 ? undefined : text;
	} catch {
		return undefined;
	} finally {
		clearTimeout(notice);
	}
}

// Startup watchdog: until a mode runner takes over, report the deepest in-flight startup
// phase on stderr every 10s so an indefinite hang diagnoses itself.
const STARTUP_WATCHDOG_INTERVAL_MS = 10_000;
let startupWatchdogTimer: NodeJS.Timeout | undefined;
let startupWatchdogActive = false;
let startupWatchdogStartedAt = 0;

function startStartupWatchdog(): void {
	startupWatchdogActive = true;
	startupWatchdogStartedAt = Date.now();
	resumeStartupWatchdog();
}

/** Resume after an interactive prompt, if startup is still being watched. */
function resumeStartupWatchdog(): void {
	if (isBunTestRuntime() || !startupWatchdogActive || startupWatchdogTimer) return;
	startupWatchdogTimer = setInterval(() => {
		const elapsed = Math.round((Date.now() - startupWatchdogStartedAt) / 1000);
		const phase = logger.openSpanPath().join(" > ") || "module load / pre-phase work";
		process.stderr.write(
			`${chalk.yellow(`Still starting after ${elapsed}s`)}${chalk.dim(` — phase: ${phase}`)}\n` +
				`${chalk.dim(`  logs: ${getLogPath()} · re-run with PI_DEBUG_STARTUP=1 for streaming phase markers`)}\n`,
		);
	}, STARTUP_WATCHDOG_INTERVAL_MS);
	startupWatchdogTimer.unref?.();
}

/** Pause while an interactive prompt legitimately waits on the user. */
function pauseStartupWatchdog(): void {
	clearInterval(startupWatchdogTimer);
	startupWatchdogTimer = undefined;
}

/** Permanently stop watching: a mode runner now owns the terminal. */
function stopStartupWatchdog(): void {
	startupWatchdogActive = false;
	pauseStartupWatchdog();
}

export interface InteractiveModeNotify {
	kind: "warn" | "error" | "info";
	message: string;
}

export function buildModelScopeNotification(
	scopedModelsForDisplay: readonly Pick<ScopedModel, "model" | "thinkingLevel" | "explicitThinkingLevel">[],
	suppressed: boolean,
): InteractiveModeNotify | null {
	if (suppressed || scopedModelsForDisplay.length === 0) return null;
	const modelList = scopedModelsForDisplay
		.map(({ model, thinkingLevel, explicitThinkingLevel }) =>
			explicitThinkingLevel && thinkingLevel ? `${model.id}:${thinkingLevel}` : model.id,
		)
		.join(", ");
	return { kind: "info", message: `Model scope: ${modelList} (${formatKeyHint("ctrl+p")} to cycle)` };
}
export async function submitInteractiveInput(
	mode: Pick<
		InteractiveMode,
		| "markPendingSubmissionStarted"
		| "finishPendingSubmission"
		| "showError"
		| "checkShutdownRequested"
		| "skillCommands"
		| "renderOptimisticSkillMessage"
		| "clearOptimisticSkillMessage"
		| "optimisticSkillMessagePending"
		| "restoreDroppedPrompt"
	> &
		Partial<Pick<InteractiveMode, "loopPrompt" | "pauseLoop">>,
	session: Pick<AgentSession, "buildUserSkillPrompt" | "prompt" | "promptCustomMessage" | "resume" | "isStreaming">,
	input: SubmittedUserInput,
): Promise<void> {
	if (input.cancelled) return;

	try {
		// Always pass a queue intent: `isStreaming` is not atomic with `agent.prompt()`, so a background
		// turn could otherwise turn this submit into an AgentBusyError. Idle sessions ignore it.
		const streamingBehavior = input.streamingBehavior ?? ("followUp" as const);
		if (!input.started && !mode.markPendingSubmissionStarted(input)) return;
		const skillHost = {
			skillCommands: mode.skillCommands,
			session,
			showError: mode.showError.bind(mode),
			renderOptimisticSkillMessage: mode.renderOptimisticSkillMessage.bind(mode),
			clearOptimisticSkillMessage: mode.clearOptimisticSkillMessage.bind(mode),
			restoreDroppedPrompt: mode.restoreDroppedPrompt.bind(mode),
			get optimisticSkillMessagePending() {
				return mode.optimisticSkillMessagePending;
			},
		};
		if (input.customType) {
			const message = {
				customType: input.customType,
				content: input.text,
				display: input.display ?? false,
				attribution: "agent" as const,
			};
			input.dispatched = await session.promptCustomMessage(message, { streamingBehavior });
		} else if (input.resume) {
			// No queue intent: a continue shortcut interrupts a running turn instead.
			await session.resume();
		} else if (isKnownSkillCommand(skillHost, input.text, input.richText)) {
			// Otherwise the model receives a literal `/skill:` token.
			await invokeSkillCommandFromText(skillHost, input.text, streamingBehavior, {
				...(input.richText && { richText: input.richText }),
				images: input.images,
				imageLinks: input.imageLinks,
				optimistic: true,
				propagateErrors: true,
				followUps: input.followUps,
			});
		} else {
			let forwarded = false;
			try {
				forwarded = await session.prompt(input.text, {
					submittedAt: input.submittedAt,
					...(input.richText && { richText: input.richText }),
					images: input.images,
					audios: input.audios,
					streamingBehavior,
					followUps: input.followUps,
				});
			} catch (error: unknown) {
				mode.showError(unknownErrorMessage(error));
			}
			// An armed loop body that failed or was consumed locally parks the loop instead of re-looping.
			if (!forwarded && mode.loopPrompt === input.text) mode.pauseLoop?.();
		}
	} catch (error: unknown) {
		mode.showError(unknownErrorMessage(error));
	} finally {
		mode.finishPendingSubmission(input);
		await mode.checkShutdownRequested();
	}
}

interface AcpSessionHandle {
	session: AgentSession;
	setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
}

type AcpSessionFactory = (cwd: string, options?: { interactivePrompts?: boolean }) => Promise<AcpSessionHandle>;

const API_KEY_REQUIRES_MODEL =
	"--api-key requires a model to be specified via --model, --provider/--model, or --models";

export interface AcpSessionFactoryOptions {
	baseOptions: CreateAgentSessionOptions;
	settings: Settings;
	sessionDir?: string;
	authStorage: AuthStorage;
	/** Provider selected at launch, even when the workspace will select a different model. */
	apiKeyProvider?: string;
	modelRegistry: ModelRegistry;
	parsedArgs: Pick<
		Args,
		"apiKey" | "trustedExtensions" | "tools" | "invalidFlagValues" | "model" | "models" | "thinking"
	>;
	rawArgs: string[];
	createSession: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>;
}

/**
 * The provider an ACP `--api-key` belongs to when no launch model names one: the provider of the model the
 * launch scope starts on, else the one provider a declared launch scope names. Without a launch scope, or
 * with one naming zero or several providers, the launch is refused, so no workspace can claim the key.
 */
async function resolveAcpApiKeyProvider(
	parsed: Pick<Args, "model" | "models" | "thinking">,
	modelRegistry: ModelRegistry,
	settings: Settings,
	hydrateModelCaches: HydrateStartupModelCaches,
): Promise<{ provider: string } | { error: string }> {
	// The launch scope names the credential's provider, but must not select the workspace's model.
	const keyTarget: CreateAgentSessionOptions = {};
	applyStartupScopedModels(
		keyTarget,
		parsed,
		await resolveScopedModels(parsed, modelRegistry, settings, hydrateModelCaches),
		settings,
		false,
	);
	if (keyTarget.model) return { provider: keyTarget.model.provider };
	const declaredScope = parsed.models ?? cfgEnabledModels.get(settings);
	if (declaredScope.length === 0) return { error: API_KEY_REQUIRES_MODEL };
	// Without a stored credential the scope matches nothing available, but it still names its provider.
	const disabled = disabledProviderIds(settings);
	const catalog = {
		getAvailable: (kind?: ModelKind | "all") =>
			modelRegistry.getAll(kind).filter(model => !disabled.has(model.provider)),
	};
	const matches = await resolveModelScope(declaredScope, catalog, getModelMatchPreferences(settings), settings);
	const [provider, ...others] = new Set(matches.map(entry => entry.model.provider));
	if (!provider || others.length > 0) {
		return { error: "--api-key requires exactly one enabled provider in the launch scope" };
	}
	return { provider };
}

function assertTrustedExtensionsLoaded(errors: ReadonlyArray<{ error: string }>): void {
	if (errors.length > 0) {
		throw new Error(`Trusted extension failed to load: ${errors.map(item => item.error).join("; ")}`);
	}
}

/**
 * Build the per-`session/new` factory used by ACP mode. ACP clients own MCP servers exclusively
 * (`session/new.mcpServers`), so on-disk `.mcp.json` discovery is off or host tools would shadow them (#1234).
 */
export function createAcpSessionFactory(args: AcpSessionFactoryOptions): AcpSessionFactory {
	const { apiKey } = args.parsedArgs;
	// The launch names the key's provider (a model or the launch scope); without one, only an
	// explicit CLI pattern names it, by the model it resolves to at session creation.
	let apiKeyProvider = args.apiKeyProvider ?? args.baseOptions.model?.provider;
	const bindApiKey = (provider: string | undefined, key: string) => {
		if (!provider) throw new CliUsageError(API_KEY_REQUIRES_MODEL);
		// Auth storage is shared by every session/new. Never copy one CLI key to a second provider.
		if (apiKeyProvider && apiKeyProvider !== provider) {
			throw new CliUsageError(`--api-key is bound to ${apiKeyProvider}, not ${provider}`);
		}
		args.authStorage.keys.setRuntime(provider, key);
		apiKeyProvider = provider;
	};
	return async (cwd, factoryOptions) => {
		// A long-running ACP server outlives rule and context-file edits; each session/new re-reads them.
		resetCapabilities();
		const nextSettings = await args.settings.cloneForCwd(cwd);
		// The clone carries the launch cwd's preset: put it on this workspace's before its scope and default resolve.
		nextSettings.setSessionModelPreset(
			startupSessionModelPreset(nextSettings, undefined, args.baseOptions.modelPreset),
		);
		const hydrateStartupModelCaches = args.modelRegistry.createStartupModelCacheHydrator();
		const nextOptions = { ...args.baseOptions, hydrateStartupModelCaches };
		if (args.parsedArgs.models === undefined) {
			const scope = await resolveScopedModels(
				args.parsedArgs,
				args.modelRegistry,
				nextSettings,
				hydrateStartupModelCaches,
			);
			applyStartupScopedModels(nextOptions, args.parsedArgs, scope, nextSettings, false);
		}
		if (apiKey) {
			if (!apiKeyProvider && !nextOptions.modelPattern) throw new CliUsageError(API_KEY_REQUIRES_MODEL);
			if (nextOptions.model) bindApiKey(nextOptions.model.provider, apiKey);
		}

		const nextSessionManager = SessionManager.create(
			cwd,
			args.sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd)),
		);
		// The launch-cwd title prompt does not apply: re-discover `TITLE_SYSTEM.md` for this workspace (PR #3736).
		const titleSystemPrompt = await resolvePromptInput(discoverTitleSystemPromptFile(cwd), "title system prompt");
		const eventBus = new EventBus();
		const trustedExtensions = args.parsedArgs.trustedExtensions?.length
			? await loadTrustedSessionExtensions(args.baseOptions, cwd, eventBus)
			: undefined;
		if (trustedExtensions) assertTrustedExtensionsLoaded(trustedExtensions.errors);
		// Like every top-level session, it holds process-wide effects on its own project's settings until disposed.
		const { session: nextSession, setToolUIContext } = await args.createSession({
			...nextOptions,
			cwd,
			sessionManager: nextSessionManager,
			settings: nextSettings,
			authStorage: args.authStorage,
			modelRegistry: args.modelRegistry,
			agentId: `acp:${nextSessionManager.getSessionId()}`,
			// ACP defers `ask` and reserve-policy confirmation until client capabilities are known.
			interactivePrompts: factoryOptions?.interactivePrompts,
			deferUsageReserveConfirmation: true,
			enableMCP: false,
			titleSystemPrompt,
			eventBus,
			preloadedExtensions: trustedExtensions,
		});
		const runner = nextSession.extensionRunner;
		const reparsedArgs = applyExtensionFlags(
			runner && {
				getFlags: () => runner.getFlags(),
				setFlagValue: (name, value) => {
					runner.setFlagValue(name, value);
				},
			},
			args.rawArgs,
		);
		try {
			const effectiveArgs = reparsedArgs ?? args.parsedArgs;
			if (effectiveArgs.invalidFlagValues.length > 0) {
				throw new CliUsageError(effectiveArgs.invalidFlagValues.join("\n"));
			}
			const requestedTools = reparsedArgs?.tools ?? args.parsedArgs.tools;
			if (requestedTools) validateToolNames(requestedTools, nextSession.getAllToolNames());
			if (apiKey && !nextOptions.model) bindApiKey(nextSession.model?.provider, apiKey);
		} catch (error) {
			await nextSession.dispose();
			throw error;
		}
		nextSession.setScopedModelsRefresher(async () => {
			await rebuildScopedModels(nextSession, args.parsedArgs, args.modelRegistry, nextSettings);
		});
		watchScopedModelSettings(nextSession, args.parsedArgs, args.modelRegistry, nextSettings);
		if ((args.parsedArgs.models ?? cfgEnabledModels.get(nextSettings)).length > 0) {
			await rebuildScopedModels(nextSession, args.parsedArgs, args.modelRegistry, nextSettings);
			rebuildScopedModelsInBackground(nextSession, args.parsedArgs, args.modelRegistry, nextSettings);
		}
		return { session: nextSession, setToolUIContext };
	};
}

function rebuildScopedModelsInBackground(
	session: ScopedModelSink,
	parsed: Pick<Args, "models">,
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "awaitBackgroundRefresh">,
	activeSettings: Settings,
): void {
	void rebuildScopedModelsAfterDiscovery(session, parsed, modelRegistry, activeSettings).catch(error =>
		logger.warn("Scoped model rebuild after discovery failed", { error: String(error) }),
	);
}

/**
 * How long an orphaned interactive process may run its hangup teardown before
 * its parent watchdog kills it: the cleanup pass waits 10 s, or up to 120 s
 * for an isolated task's hold (`task/isolation-runner.ts`).
 */
const ORPHAN_HANGUP_GRACE_MS = 150_000;

async function runInteractiveMode(
	session: AgentSession,
	version: string,
	notifs: (InteractiveModeNotify | null)[],
	versionCheckPromise: Promise<string | undefined>,
	initialMessages: string[],
	setExtensionUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void,
	lspServers: LspStartupServerInfo[] | undefined,
	mcpManager: MCPManager | undefined,
	resuming: boolean,
	forceSetupWizard: boolean,
	showStartupSplash: boolean,
	eventBus?: EventBus,
	subagentEventBus?: EventBus,
	initialMessage?: string,
	initialImages?: ImageContent[],
	initialCommandStart?: number,
	joinLink?: string,
	startDeferredStartupWork?: (mode: InteractiveMode) => void,
	startupLease?: ComposerLease,
	startupGoal?: string,
	startupRestore?: () => Promise<RestoreOutcome>,
	modelFallbackMessage?: string,
	initialAudios?: AudioContent[],
): Promise<void> {
	// Captured before setup: the setup wizard may replace the model the fallback warning describes.
	const modelBeforeSetup = session.model;
	// Interactive-only graph boundary; login dialogs and overlays load on first real use.
	const { InteractiveMode: InteractiveModeConstructor } = await import("./modes/interactive-mode");
	let mode: InteractiveMode;
	try {
		// The interactive mode adopts a started frame; a frame still starting would be started twice.
		await startupLease?.ready;
		mode = new InteractiveModeConstructor(
			session,
			version,
			setExtensionUIContext,
			lspServers,
			mcpManager,
			eventBus,
			startupLease?.frame,
			subagentEventBus,
		);
		startupLease?.adopt();
	} catch (error) {
		startupLease?.dispose();
		throw error;
	}

	try {
		// Cold-launch gate: the setup wizard barrel is heavy, so load it only when setup is stale,
		// forced, or the startup splash needs its renderer.
		const storedSetupVersion = cfgSetupVersion.get(settings);
		const setupWizard: typeof SetupWizardModule | undefined =
			forceSetupWizard || storedSetupVersion < CURRENT_SETUP_VERSION || showStartupSplash
				? await import("./modes/setup")
				: undefined;
		const setupOptions = {
			resuming,
			isTTY: process.stdin.isTTY && process.stdout.isTTY,
			setupWizardEnabled: cfgStartupSetupWizard.get(settings),
			force: forceSetupWizard,
		};
		const setupScenes = setupWizard
			? await setupWizard.selectSetupScenes(storedSetupVersion, setupWizard.ALL_SCENES, mode, setupOptions)
			: [];
		// Every newer scene declined to run here: record the version as seen, or every launch
		// would load the wizard only to skip it again.
		if (
			setupWizard &&
			setupScenes.length === 0 &&
			storedSetupVersion < CURRENT_SETUP_VERSION &&
			setupWizard.setupWizardAllowed(setupOptions)
		) {
			await setupWizard.markSetupWizardComplete(settings);
		}
		const playStartupSplash = showStartupSplash && setupScenes.length === 0;
		const offersStartupWorktree = !resuming && joinLink === undefined;
		const foreignConfigTools = await pendingForeignConfigMigration([
			settings.getGlobalSettings(),
			settings.getProjectSettings(),
		]);

		// The terminal going away ends the session. When this process has lost
		// its parent (the shell or terminal host exited and it was reparented)
		// and its terminal is gone (no hangup reached it, or its teardown never
		// ended), the watchdog raises SIGHUP for the mode's hangup teardown and
		// kills it if it still lives after the cleanup budget. A process whose
		// terminal is still open keeps running: its user is there. The watchdog
		// polls on its own thread, so a blocked main thread, or an exit held by a
		// wedged native task, cannot leave an orphan that keeps running. It is
		// armed here, once per process: `init` runs again after `stop`, and the
		// modes that `omp render` and tests build are not the terminal's process.
		const terminalFds = [0, 1, 2].filter(fd => tty.isatty(fd));
		if (process.platform !== "win32" && process.ppid > 1 && terminalFds.length > 0) {
			startParentWatchdog(process.ppid, {
				terminal: { fds: terminalFds, hangupGraceMs: ORPHAN_HANGUP_GRACE_MS },
			});
		}

		await logger.time("InteractiveMode.init", () =>
			mode.init({
				suppressWelcomeIntro: resuming || setupScenes.length > 0 || playStartupSplash,
				clearInitialTerminalHistory: true,
				autoStartCollab: joinLink === undefined,
				startupBackgroundWork: startDeferredStartupWork && (() => startDeferredStartupWork(mode)),
				// Setup scenes, the startup worktree question and the foreign-config offer wait on
				// the user before any prompt runs, so they keep the boot `idle`.
				startupRun:
					setupScenes.length === 0 &&
					foreignConfigTools.length === 0 &&
					!(offersStartupWorktree && mode.mayAskForStartupWorktree()) &&
					(startupGoal !== undefined || initialMessage !== undefined || initialMessages.length > 0),
			}),
		);

		if (setupWizard && playStartupSplash) await setupWizard.runStartupSplash(mode);
		if (setupWizard && setupScenes.length > 0) await setupWizard.runSetupWizard(mode, setupScenes);

		const checkedVersionPromise = versionCheckPromise.catch(() => undefined);
		await logger.time("InteractiveMode.renderInitialMessages", () =>
			mode.renderInitialMessages({ preserveExistingChat: true }),
		);
		const notifyNewVersion = (newVersion: string): void => {
			if (cfgStartupCheckUpdate.get(settings)) mode.showNewVersionNotification(newVersion);
		};
		if (cfgUpdateAuto.get(settings)) {
			const { runAutoUpdate } = require("./cli/auto-update") as typeof AutoUpdate;
			void runAutoUpdate(checkedVersionPromise, {
				show: update => mode.showVersionUpdate(update),
				notify: notifyNewVersion,
			});
		} else {
			checkedVersionPromise.then(newVersion => {
				if (newVersion) notifyNewVersion(newVersion);
			});
		}

		const advisorConfigWarnings = session.getAdvisorConfigWarnings();
		if (advisorConfigWarnings.length > 0) {
			// Pulled here: a constructor-time notice fired before the UI subscribed and was lost.
			mode.showWarning(`WATCHDOG.yml: ${sanitizeDisplayWarnings(advisorConfigWarnings).join("; ")}`);
		}

		const show = { warn: mode.showWarning, error: mode.showError, info: mode.showStatus } as const;
		for (const notify of notifs) {
			if (!notify) continue;
			if (
				notify.message === modelFallbackMessage &&
				session.model &&
				!modelsAreEqual(modelBeforeSetup, session.model)
			) {
				continue;
			}
			show[notify.kind].call(mode, notify.message);
		}

		if (offersStartupWorktree) await mode.maybeAutoCreateWorktree();

		if (foreignConfigTools.length > 0) {
			try {
				await offerForeignConfigMigration(mode, foreignConfigTools);
			} catch (error) {
				mode.showWarning(`Could not offer to keep inherited config: ${errorMessage(error)}`);
			}
		}

		// `omp join <link>` dispatches like a typed `/join`, keeping collab guards and errors in one place.
		if (joinLink !== undefined) {
			const { executeBuiltinSlashCommand } = await import("./slash-commands/builtin-registry");
			await executeBuiltinSlashCommand(`/join ${joinLink}`, { ctx: mode });
			// Join failure returns to the local session; success still needs the controller observing its restoration.
			mode.collabController.autoStart();
		}
		// Guest mutations stay gated through setup dialogs and replay; only a successful startup opens the room.
		mode.collabController.startupComplete();
	} catch (error) {
		// Init publishes before startup dialogs: withdraw the room before restoring the terminal.
		try {
			await mode.collabController.shutdown("startup failed");
		} catch (cleanupError) {
			logger.warn("Failed to stop collaboration after startup failure", { error: String(cleanupError) });
		} finally {
			mode.stop();
		}
		throw error;
	}

	const reportErrors = async (run: () => Promise<unknown>): Promise<void> => {
		try {
			await run();
		} catch (error: unknown) {
			mode.showError(unknownErrorMessage(error));
		}
	};
	if (startupGoal !== undefined) await reportErrors(() => mode.startGoalAtStartup(startupGoal));
	if (startupRestore) {
		await reportErrors(async () => {
			const { turn, subagents } = await startupRestore();
			const agents = subagents.length === 1 ? "1 subagent" : `${subagents.length} subagents`;
			mode.showStatus(
				turn && subagents.length > 0
					? `Restored: going on with the interrupted turn and ${agents}.`
					: turn
						? "Restored: going on with the interrupted turn."
						: subagents.length > 0
							? `Restored: ${agents} going on with their interrupted turns.`
							: "Restored: nothing was left unfinished.",
			);
		});
	}
	// `steer` queues a CLI message into a turn the user may have already started instead of AgentBusyError.
	const cliPromptHost = { skillCommands: mode.skillCommands, session };
	if (initialMessage !== undefined) {
		await reportErrors(() =>
			submitCliPrompt(cliPromptHost, initialMessage, {
				images: initialImages,
				audios: initialAudios,
				streamingBehavior: "steer",
				commandStart: initialCommandStart,
			}),
		);
	}
	for (const message of initialMessages) {
		await reportErrors(() => submitCliPrompt(cliPromptHost, message, { streamingBehavior: "steer" }));
	}
	mode.settleStartupRun();

	while (true) {
		await submitInteractiveInput(mode, session, await mode.getUserInput());
	}
}

/** `"keep"`: open the session where it is stored, with the launch directory as its cwd, as `--resume <path>` does. */
type SessionPromptResult = "accepted" | "declined" | "unavailable" | "keep";

type SessionPrompt = (session: SessionInfo) => Promise<SessionPromptResult>;

async function promptMoveSession(
	session: SessionInfo,
	output: NodeJS.WriteStream = process.stdout,
): Promise<SessionPromptResult> {
	if (!process.stdin.isTTY) return "unavailable";
	const message = `Session's directory no longer exists (${session.cwd}). Move (re-root) it into the current directory? [Y/n] `;
	pauseStartupWatchdog();
	// Missing-session-directory prompt boundary; ordinary launches do not need node:readline.
	const { createInterface } = await import("node:readline/promises");
	const rl = createInterface({ input: process.stdin, output });
	try {
		const answer = (await rl.question(message)).trim().toLowerCase();
		return answer === "" || answer === "y" || answer === "yes" ? "accepted" : "declined";
	} finally {
		rl.close();
		resumeStartupWatchdog();
	}
}

/** Protocol modes (`rpc`, `rpc-ui`, `acp`) own stdin and stdout, so they never ask. */
async function keepSessionInPlace(): Promise<SessionPromptResult> {
	return "keep";
}

/**
 * Friendly CLI failure for session-resolution flags (`--resume`/`--fork`/move prompts) that cannot be
 * satisfied; {@link runRootCommand} prints it cleanly instead of an uncaught exception (#2084).
 */
export class SessionResolutionError extends Error {
	readonly hint?: string;
	constructor(message: string, hint?: string) {
		super(message);
		this.name = "SessionResolutionError";
		this.hint = hint;
	}
}

/** Runs `fn`, turning a {@link SessionResolutionError} into a clean CLI exit. */
async function exitOnSessionResolutionError<T>(fn: () => T | Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error: unknown) {
		if (!(error instanceof SessionResolutionError)) throw error;
		process.stderr.write(`${chalk.red(`Error: ${error.message}`)}\n`);
		if (error.hint) process.stderr.write(`${chalk.dim(error.hint)}\n`);
		process.exit(1);
	}
}

function resolveForeignSessionSource(
	parsed: Pick<
		Args,
		"continue" | "fork" | "fromClaude" | "fromCodex" | "fromAgy" | "noSession" | "resume" | "sessionId"
	>,
): ForeignSessionSource | undefined {
	const requested: ForeignSessionSource[] = [];
	if (parsed.fromClaude) requested.push("claude");
	if (parsed.fromCodex) requested.push("codex");
	if (parsed.fromAgy) requested.push("agy");
	if (requested.length > 1) {
		throw new SessionResolutionError(
			`${requested.map(source => `--from-${source}`).join(" and ")} cannot be used together`,
		);
	}
	const source = requested[0];
	if (!source) return undefined;
	if (parsed.noSession) {
		throw new SessionResolutionError(`--from-${source} requires session persistence`);
	}
	if (parsed.continue || parsed.resume || parsed.fork || parsed.sessionId !== undefined) {
		throw new SessionResolutionError(
			`--from-${source} cannot be combined with --continue, --resume, --fork, or --session-id`,
		);
	}
	return source;
}

function isForeignSessionImport(parsed: Pick<Args, "fromClaude" | "fromCodex" | "fromAgy">): boolean {
	return parsed.fromClaude === true || parsed.fromCodex === true || parsed.fromAgy === true;
}

const SESSION_NOT_FOUND_HINT =
	"Run `omp --resume` without an argument to pick from recent sessions, or `omp` to start a new one.";

function sessionNotFound(sessionArg: string): SessionResolutionError {
	return new SessionResolutionError(`Session "${sessionArg}" not found.`, SESSION_NOT_FOUND_HINT);
}

const SESSION_ID_HINT =
	"--session-id opens the session carrying a lowercase UUID, or starts one under it; `--fork` and `--no-session` only start one.";

/**
 * Makes `--session-id <id>` naming a saved session a `--resume <id>`, so the launch opens that session as `--resume`
 * does: only in `--session-dir` when given, else this project's sessions, then every project's. An unused id stays
 * to start a new session under it, as it always does with `--fork` and `--no-session`. Runs before startup reads
 * which session the launch selects; repeated calls change nothing.
 * @throws SessionResolutionError beside `--continue`, `--resume` or `--restore`, or for an id that is not a
 *   lowercase UUID or that it cannot start: a session outside `--session-dir`, the `--fork`/`--no-session` target,
 *   or a running process before its first write already carries it.
 */
export async function normalizeSessionIdArg(parsed: Args, cwd: string): Promise<void> {
	const { sessionId } = parsed;
	if (sessionId === undefined) return;
	if (parsed.continue || parsed.resume !== undefined) {
		throw new SessionResolutionError(
			"--session-id cannot be combined with --continue, --resume, or --restore",
			SESSION_ID_HINT,
		);
	}
	try {
		const action = await resolveExplicitSessionId(sessionId, {
			sessionDir: parsed.sessionDir ?? sessionDirForCwd(cwd),
			resume: parsed.fork || parsed.noSession ? "never" : parsed.sessionDir !== undefined ? "local" : "global",
		});
		if (action === "resume") {
			parsed.resume = sessionId;
			parsed.sessionId = undefined;
		}
	} catch (err) {
		if (err instanceof SessionIdError) throw new SessionResolutionError(err.message, SESSION_ID_HINT);
		throw err;
	}
}

/**
 * Refuses to resume a session recorded in an enterable directory other than an explicit `--cwd`:
 * startup would move into the recorded directory and leave `--cwd` unused. A recorded directory
 * that is gone or cannot be entered keeps its own handling (move prompt, launch-cwd fallback).
 */
async function assertResumeMatchesExplicitCwd(
	parsed: Pick<Args, "cwd" | "restore">,
	sessionArg: string,
	forkArg: string,
	recordedCwd: string | undefined,
): Promise<void> {
	const explicitCwd = parsed.cwd;
	// `--restore` resumes in place in --cwd: omp's own relaunch (`/restart`, OSC 7577) passes the live cwd,
	// which differs from the header when the session fell back to --cwd.
	if (!explicitCwd || !recordedCwd || parsed.restore) return;
	if (path.resolve(recordedCwd) === path.resolve(explicitCwd)) return;
	if (!(await directoryIsEnterable(recordedCwd))) return;
	if (await isSameDirectory(recordedCwd, explicitCwd)) return;
	throw new SessionResolutionError(
		`Session "${sessionArg}" was recorded in ${recordedCwd}, not in --cwd ${explicitCwd}.`,
		`Drop --cwd to resume it in ${recordedCwd}, or replace the resume flag with --fork ${forkArg} to continue it as a new session in ${explicitCwd}.`,
	);
}

/**
 * Whether two paths name one directory: the same spelling, or the same device and inode (a symlink,
 * letter case on a case-insensitive volume). A path that cannot be read (gone, permission revoked) is not proven the same.
 */
async function isSameDirectory(a: string, b: string): Promise<boolean> {
	if (path.resolve(a) === path.resolve(b)) return true;
	let stats: [fsSync.BigIntStats, fsSync.BigIntStats];
	try {
		stats = await Promise.all([fsSync.promises.stat(a, { bigint: true }), fsSync.promises.stat(b, { bigint: true })]);
	} catch (err) {
		if (isFsError(err)) return false;
		throw err;
	}
	const [statA, statB] = stats;
	// Volumes without file IDs report inode 0 for every directory: compare canonical paths there.
	if (statA.ino === 0n || statB.ino === 0n) return normalizePathForComparison(a) === normalizePathForComparison(b);
	return statA.dev === statB.dev && statA.ino === statB.ino;
}

/** The cwd in a session file's header; `undefined` when the file is missing or holds no valid header, which the open then reports. */
async function readRecordedCwd(sessionPath: string): Promise<string | undefined> {
	try {
		return (await readSessionHeaderPrefix(sessionPath))?.header.cwd;
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err) || isEisdir(err)) return undefined;
		throw err;
	}
}

/**
 * Opens a resume target, first moving it into `cwd` when its recorded directory is gone.
 * Returns `undefined` when the user declines the move.
 */
async function openResumeTarget(
	sessionArg: string,
	session: SessionInfo,
	cwd: string,
	sessionDir: string | undefined,
	askToMoveSession: SessionPrompt,
): Promise<SessionManager | undefined> {
	const sourceCwd = session.cwd;
	if (!sourceCwd || fsSync.existsSync(sourceCwd)) return SessionManager.open(session.path, sessionDir);
	// Filed under this folder (or a removed worktree of it): the session belongs here, no question to ask.
	if (!(await SessionManager.isStrandedIn(session, cwd, sessionDir))) {
		const answer = await askToMoveSession(session);
		if (answer === "keep") return SessionManager.open(session.path, sessionDir);
		if (answer === "unavailable") {
			throw new SessionResolutionError(
				`Session "${sessionArg}" belongs to a directory that no longer exists (${sourceCwd}); run interactively to move it into the current project.`,
			);
		}
		if (answer === "declined") return undefined;
	}
	return openRelocatedSession(session, cwd, sessionDir);
}

/** {@link SessionManager.openRelocated} into `cwd`, reporting a live-writer refusal as a CLI error. */
async function openRelocatedSession(
	session: SessionInfo,
	cwd: string,
	sessionDir: string | undefined,
): Promise<SessionManager> {
	try {
		return await SessionManager.openRelocated(session.path, session.cwd, cwd, sessionDir);
	} catch (err) {
		if (!(err instanceof SessionMoveRefusedError)) throw err;
		// Its directory is gone, so it cannot be resumed in place either.
		throw new SessionResolutionError(
			err.message,
			"Close the session in the other omp process, then resume it again.",
		);
	}
}

type ResumedProjectResult = { cwd: string; chdirFailed?: string };

async function switchToResumedProject(
	resumedCwd: string | undefined,
	activeSettings: Settings,
	pluginPreloadPromise: Promise<unknown>,
	sessionManager: SessionManager,
): Promise<ResumedProjectResult> {
	const launchCwd = getProjectDir();
	if (
		!resumedCwd ||
		normalizePathForComparison(resumedCwd) === normalizePathForComparison(launchCwd) ||
		(await directoryIsMissing(resumedCwd))
	) {
		return { cwd: launchCwd };
	}

	// Let the launch-cwd preload settle before clearing and re-warming its caches.
	await pluginPreloadPromise.catch(() => {});
	try {
		setProjectDir(resumedCwd);
	} catch (error) {
		logger.warn("Could not switch to resumed project directory", { cwd: resumedCwd, error: String(error) });
		sessionManager.setCwdWithoutRelocation(launchCwd);
		return { cwd: launchCwd, chdirFailed: resumedCwd };
	}
	clearPluginRootsAndCaches();
	resetCapabilities();
	const cwd = getProjectDir();
	// The clear only kicks off an unawaited re-warm: await a fresh destination preload so sync
	// consumers (plugin LSP/DAP config) never read the launch project's roots during session creation.
	try {
		await preloadPluginRoots(os.homedir(), cwd);
		await activeSettings.reloadForCwd(cwd);
		if (normalizePathForComparison(sessionManager.getCwd()) !== normalizePathForComparison(cwd)) {
			sessionManager.adoptRecordedCwd();
		}
	} catch (error) {
		// The process cwd is already committed: undo the whole transition rather than mix
		// target-scoped cwd with launch-scoped settings.
		logger.warn("Could not rescope to resumed project directory", { cwd, error: String(error) });
		try {
			setProjectDir(launchCwd);
			sessionManager.setCwdWithoutRelocation(launchCwd);
			clearPluginRootsAndCaches();
			await preloadPluginRoots(os.homedir(), launchCwd);
			await activeSettings.reloadForCwd(launchCwd);
		} catch (rollbackError) {
			throw new SessionResolutionError(
				`Could not switch to resumed project ${resumedCwd} (${errorMessage(error)}); failed to restore launch directory ${launchCwd}: ${errorMessage(rollbackError)}`,
			);
		}
		return { cwd: launchCwd, chdirFailed: resumedCwd };
	}
	return { cwd };
}

/**
 * Resolve the model allow-list from `--models` or the active project's `enabledModels`, hydrating
 * credential-scoped catalogs first. A collapsed scope gets one cache-aware discovery pass so an
 * all-discovery scope does not start on an unrelated static model; extension-only scopes stay empty
 * here and defer to the SDK's `modelPattern` resolution ({@link buildSessionOptions}).
 */
export async function resolveScopedModels(
	parsed: Pick<Args, "models">,
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "getDiscoverableProviders" | "refresh">,
	activeSettings: Settings,
	hydrateModelCaches?: HydrateStartupModelCaches,
): Promise<ScopedModel[]> {
	const modelPatterns = parsed.models ?? cfgEnabledModels.get(activeSettings);
	if (!modelPatterns || modelPatterns.length === 0) return [];
	await hydrateModelCaches?.();
	const preferences = getModelMatchPreferences(activeSettings);
	const scopedModels = await resolveModelScope(modelPatterns, modelRegistry, preferences, activeSettings);
	if (scopedModels.length > 0 || modelRegistry.getDiscoverableProviders().length === 0) return scopedModels;
	await modelRegistry.refresh("online-if-uncached");
	return await resolveModelScope(modelPatterns, modelRegistry, preferences, activeSettings);
}

function resolveScope(
	patterns: string[],
	modelRegistry: Pick<ModelRegistry, "getAvailable">,
	activeSettings: Settings,
): Promise<ScopedModel[]> {
	return resolveModelScope(patterns, modelRegistry, getModelMatchPreferences(activeSettings), activeSettings);
}

/**
 * Map resolver scope entries to the session's Ctrl+P cycle shape, filling in the configured default
 * thinking level (coerced to concrete: `auto` is session-level only) for entries without `:level`.
 */
export function toSessionScopedModels(
	scopedModels: readonly ScopedModel[],
	activeSettings: Settings,
): Array<{ model: Model; thinkingLevel?: ThinkingLevel }> {
	if (scopedModels.length === 0) return [];
	const defaultThinkingLevel = concreteThinkingLevel(
		parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(activeSettings)),
	);
	return scopedModels.map(({ model, thinkingLevel, explicitThinkingLevel }) => {
		const fallback = automaticThinkingLevel(model, defaultThinkingLevel);
		return { model, thinkingLevel: explicitThinkingLevel ? (thinkingLevel ?? fallback) : fallback };
	});
}

/** Minimal session surface the post-discovery scope rebuild mutates. */
export interface ScopedModelSink {
	readonly isDisposed: boolean;
	readonly scopedModels: ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void;
}

/** Pushes `mapped` into the session unless it holds the same model set (order-independent). */
function updateScopedModels(
	session: ScopedModelSink,
	mapped: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>,
): boolean {
	const current = session.scopedModels;
	const same =
		current.length === mapped.length &&
		current.every(entry => mapped.some(other => routedModelsAreEqual(entry.model, other.model)));
	if (!same) session.setScopedModels(mapped);
	return !same;
}

/**
 * Background discovery runs after the startup scope snapshot, so a scoped model that first appears
 * through runtime discovery would be missing from the scoped `/models` list and Ctrl+P cycle. Once
 * the initial refresh settles, re-resolve the scope (#9220).
 */
export async function rebuildScopedModelsAfterDiscovery(
	session: ScopedModelSink,
	parsed: Pick<Args, "models">,
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "awaitBackgroundRefresh">,
	activeSettings: Settings,
): Promise<void> {
	await modelRegistry.awaitBackgroundRefresh();
	await rebuildScopedModels(session, parsed, modelRegistry, activeSettings);
}

/**
 * Re-resolve the `--models`/`enabledModels` scope against the registry as it is now and push a changed,
 * non-empty set into the session. Returns the new scope, or `undefined` when the session keeps its own.
 * Extension providers register inside `createSession`, so the CLI calls this right after it (#6694).
 */
export async function rebuildScopedModels(
	session: ScopedModelSink,
	parsed: Pick<Args, "models">,
	modelRegistry: Pick<ModelRegistry, "getAvailable">,
	activeSettings: Settings,
): Promise<ScopedModel[] | undefined> {
	const patterns = parsed.models ?? cfgEnabledModels.get(activeSettings);
	if (!patterns || patterns.length === 0 || session.isDisposed) return undefined;
	const rebuilt = await resolveScope(patterns, modelRegistry, activeSettings);
	if (session.isDisposed) return undefined;
	const mapped = toSessionScopedModels(rebuilt, activeSettings);
	return mapped.length > 0 && updateScopedModels(session, mapped) ? rebuilt : undefined;
}

const cfgScopedModelInputs = combine({
	enabledModels: cfgEnabledModels,
	disabledProviders: cfgDisabledProviders,
	modelProviderOrder: cfgModelProviderOrder,
	// Role aliases in `enabledModels` (`@slow`) resolve through the current roles.
	modelRoles: cfgModelRoles,
});

/**
 * Keep the scoped model list in step with live settings: scope-input edits re-resolve a settings-derived
 * scope (an explicit `--models` stays pinned), and a `disabledProviders` edit re-resolves after the catalog
 * rebuild so re-enabled providers rejoin.
 */
export function watchScopedModelSettings(
	session: ScopedModelSink & Pick<AgentSession, "addDisposer">,
	parsed: Pick<Args, "models">,
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "reapplyModelPolicies">,
	activeSettings: Settings,
): void {
	const stop = cfgScopedModelInputs.listen(activeSettings, async (next, previous) => {
		const providersChanged = !Bun.deepEquals(next.disabledProviders, previous.disabledProviders);
		if (parsed.models && !providersChanged) return;
		if (providersChanged) await modelRegistry.reapplyModelPolicies();
		if (session.isDisposed) return;
		const patterns = parsed.models ?? cfgEnabledModels.get(activeSettings);
		const rebuilt = patterns.length === 0 ? [] : await resolveScope(patterns, modelRegistry, activeSettings);
		updateScopedModels(session, toSessionScopedModels(rebuilt, activeSettings));
	});
	session.addDisposer(stop);
}

const SESSION_ID_ARG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeContinueSessionArgs(parsed: Args, rawArgs?: readonly string[]): void {
	if (!parsed.continue || parsed.resume || parsed.fork) return;

	let message: string | undefined;
	if (parsed.unrecognizedFlags.length === 0 && parsed.messages.length === 1) {
		message = parsed.messages[0]?.trim();
	} else if (rawArgs) {
		const continueIndex = rawArgs.findIndex(arg => arg === "--continue" || arg === "-c");
		message = rawArgs[continueIndex + 1]?.trim();
	}
	if (!message || !SESSION_ID_ARG_RE.test(message)) return;

	const messageIndex = parsed.messages.indexOf(message);
	if (messageIndex === -1) return;
	parsed.resume = message;
	parsed.continue = false;
	parsed.messages.splice(messageIndex, 1);
}

function validateSessionPersistenceArgs(parsed: Pick<Args, "continue" | "noSession" | "resume">): void {
	if (!parsed.noSession) return;
	if (parsed.resume !== undefined) throw new SessionResolutionError("--resume requires session persistence");
	if (parsed.continue) throw new SessionResolutionError("--continue requires session persistence");
}

/**
 * Resolves CLI session flags into an existing, forked, in-memory, new (named by `--session-id`), or cancelled
 * session manager.
 * `"preliminary"` flag ownership is the startup parse, before extensions may claim a built-in-named flag;
 * `onSessionContinuation` hears when the chosen session's conversation went on in a newer file.
 */
export async function createSessionManager(
	parsed: Args,
	cwd: string,
	activeSettings: Settings = settings,
	askToMoveSession: SessionPrompt = promptMoveSession,
	options: {
		nativeFlagOwnership?: "preliminary" | "resolved";
		onSessionContinuation?: (continuation: SessionContinuation) => void;
	} = {},
): Promise<SessionManager | undefined> {
	await normalizeSessionIdArg(parsed, cwd);
	const { sessionDir, sessionId } = parsed;
	if (parsed.fork) {
		if (parsed.noSession) throw new SessionResolutionError("--fork requires session persistence");
		const forkSource = parsed.fork;
		const isPath = isSessionPathArg(forkSource);
		const match = isPath ? undefined : await resolveResumableSession(forkSource, cwd, sessionDir);
		if (!isPath && !match) throw sessionNotFound(forkSource);
		try {
			return await SessionManager.forkFrom(match?.session.path ?? forkSource, cwd, sessionDir, undefined, {
				trigger: "fork",
				repairInterruptedTail: true,
				sessionId,
			});
		} catch (err) {
			if (!(err instanceof ForkSourceNotFoundError)) throw err;
			throw isPath ? new SessionResolutionError(err.message, SESSION_NOT_FOUND_HINT) : sessionNotFound(forkSource);
		}
	}

	normalizeContinueSessionArgs(parsed);
	if (parsed.noSession) {
		if (options.nativeFlagOwnership !== "preliminary") validateSessionPersistenceArgs(parsed);
		return SessionManager.inMemory(undefined, undefined, { sessionId });
	}

	if (typeof parsed.resume === "string") {
		const sessionArg = parsed.resume;
		if (isSessionPathArg(sessionArg)) {
			// The conversation may have gone on in a sibling file while another process held this one.
			const continuation = await findSessionContinuation(sessionArg);
			// Only an explicit --cwd pays for reading the header before the open.
			if (parsed.cwd) {
				// `--fork` does not follow continuations: name the copy that holds the newest turns.
				const recorded = continuation
					? { cwd: continuation.session.cwd, forkArg: continuation.session.path }
					: { cwd: await readRecordedCwd(sessionArg), forkArg: sessionArg };
				await assertResumeMatchesExplicitCwd(parsed, sessionArg, recorded.forkArg, recorded.cwd);
			}
			if (continuation) options.onSessionContinuation?.(continuation);
			let manager: SessionManager;
			try {
				manager = await SessionManager.open(continuation?.session.path ?? sessionArg, sessionDir, undefined, {
					throwIfMissing: true,
				});
			} catch (err) {
				if (isEnoent(err) || isEnotdir(err)) throw sessionNotFound(sessionArg);
				throw err;
			}
			// A copy whose conversation moved to another machine continues as a fork.
			return await forkIfMovedAway(manager, sessionDir);
		}
		const target = await resolveResumeTarget(sessionArg, cwd, sessionDir);
		if (!target) throw sessionNotFound(sessionArg);
		const forkArg = target.continuation ? target.session.path : sessionArg;
		await assertResumeMatchesExplicitCwd(parsed, sessionArg, forkArg, target.session.cwd);
		if (target.continuation) options.onSessionContinuation?.(target.continuation);
		const manager = await openResumeTarget(sessionArg, target.session, cwd, sessionDir, askToMoveSession);
		return manager && (await forkIfMovedAway(manager, sessionDir));
	}
	const continueRecent = async () =>
		forkIfMovedAway(
			await SessionManager.continueRecent(cwd, sessionDir, undefined, {
				onSessionContinuation: options.onSessionContinuation,
			}),
			sessionDir,
		);
	if (parsed.continue) {
		const manager = await continueRecent();
		// Nothing to resume (none left, or all open elsewhere): start up as a plain launch would.
		if (manager.getEntries().length === 0) parsed.continue = false;
		return manager;
	}
	// A named session is new: it never auto-resumes.
	if (sessionDir || sessionId !== undefined) {
		return SessionManager.create(
			cwd,
			sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd)),
			undefined,
			{ sessionId },
		);
	}
	// Auto-resume behaves like --continue (marking it, so the session's model/thinking are restored);
	// an explicit startup goal starts fresh.
	if (parsed.goal === undefined && cfgAutoResume.get(activeSettings)) {
		const manager = await continueRecent();
		if (manager.getEntries().length > 0) parsed.continue = true;
		return manager;
	}
	return undefined;
}

/**
 * Seeds the startup model, thinking level and cycling scope from `scopedModels`. Runs after `--model`
 * resolution and is the only other writer of `options.thinkingLevel`, so a level present on entry
 * alongside `--model` came from its selector and outranks the scope entry for the same model.
 */
function applyStartupScopedModels(
	options: CreateAgentSessionOptions,
	parsed: Pick<Args, "model" | "models" | "thinking">,
	scopedModels: readonly ScopedModel[],
	activeSettings: Settings,
	restoringSession: boolean,
): void {
	const cliModelThinking = parsed.model !== undefined && options.thinkingLevel !== undefined;
	const first = scopedModels[0];
	const cliScope = (parsed.models?.length ?? 0) > 0;
	// A configured `default` role left for createAgentSession's post-extension resolution (#6694);
	// the scoped thinking-level seed is deferred along with the model.
	let deferredDefaultRole = false;
	if (!parsed.model && !options.model && !restoringSession) {
		if (first) {
			const remembered = activeSettings.getModelRole("default");
			if (remembered) {
				const rememberedSpec = resolveModelRoleValue(remembered, scopeAllowList(scopedModels), {
					settings: activeSettings,
					matchPreferences: getModelMatchPreferences(activeSettings),
				});
				// The resolved model keeps its variant and pin; only an unresolved role falls back to an id match.
				const rememberedModel =
					rememberedSpec.model ??
					scopedModels.find(scopedModel => scopedModel.model.id.toLowerCase() === remembered.toLowerCase())?.model;
				if (rememberedModel) {
					options.model = rememberedModel;
					options.rebindModelAfterDiscovery = true;
					if (!parsed.thinking && rememberedSpec.explicitThinkingLevel && rememberedSpec.thinkingLevel) {
						options.thinkingLevel = rememberedSpec.thinkingLevel;
					}
				}
			}
			// A `default` role unresolved within the startup scope may name an extension-registered model, so
			// it is deferred to createAgentSession instead of pinning `scopedModels[0]` (#6694). Only for a
			// settings-derived scope: the SDK never sees CLI `--models`, which the saved default would escape.
			deferredDefaultRole = !options.model && Boolean(remembered) && !cliScope;
			if (!options.model && !deferredDefaultRole) {
				options.model = first.model;
				options.rebindModelAfterDiscovery = true;
			}
		} else if (cliScope) {
			// A CLI scope that matched nothing yet names extension/discovery models: defer the choice to
			// the SDK's post-extension `modelPattern` resolution (#6694, #9220).
			options.modelPattern = parsed.models;
		}
	}

	// Thinking level comes from the scope entry the session starts on, which is not always the
	// first one (e.g. a remembered default). A model outside the scope (an explicit `--model`) keeps its own.
	const startScoped = options.model
		? scopedModels.find(entry => routedModelsAreEqual(entry.model, options.model))
		: first;
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
	} else if (
		startScoped?.explicitThinkingLevel === true &&
		!cliModelThinking &&
		// A deferred default role resolves its own thinking suffix after extensions register.
		!deferredDefaultRole &&
		!restoringSession
	) {
		options.thinkingLevel = startScoped.thinkingLevel;
	}

	if (first) options.scopedModels = toSessionScopedModels(scopedModels, activeSettings);
}

/** Apply resolved CLI/discovered prompt files without bypassing system prompt templates. */
export function applyResolvedSystemPromptInputs(
	options: CreateAgentSessionOptions,
	resolvedSystemPrompt: string | undefined,
	resolvedAppendPrompt: string | undefined,
): void {
	if (resolvedSystemPrompt !== undefined) options.customSystemPrompt = resolvedSystemPrompt;
	if (resolvedAppendPrompt) options.appendSystemPrompt = resolvedAppendPrompt;
}

/**
 * A missed `--model` defers to post-extension resolution unless it ends in a
 * thinking suffix (`id:high`). A colon that is part of the id (`auto:eea`,
 * `org/model:tag`) does not block it: an extension may register that id.
 */
function thinkingSuffixBlocksDeferral(selector: string): boolean {
	return selector.includes(":") && splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS).level !== undefined;
}

/**
 * Builds startup session options from parsed CLI flags, scoped models, and resolved session lineage.
 * Non-fatal warnings go to `warn`, which an interactive launch points at its UI's startup notices.
 */
export async function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	sessionManager: SessionManager | undefined,
	modelRegistry: ModelRegistry,
	activeSettings: Settings,
	warn: (warning: string) => void = writeStartupWarning,
	hydrateModelCaches: HydrateStartupModelCaches = modelRegistry.createStartupModelCacheHydrator(),
	/** The `--output-schema` declaration, read by the caller before session resolution. */
	outputSchema?: unknown,
): Promise<CreateAgentSessionOptions> {
	const options: CreateAgentSessionOptions = {
		cwd: parsed.cwd ?? getProjectDir(),
		autoApprove: parsed.autoApprove ?? false,
		scopedModelsFromSettings: parsed.models === undefined,
		modelPreset: parsed.preset,
	};
	const restoringSession = Boolean(parsed.continue || parsed.resume || isForeignSessionImport(parsed));
	if (parsed.serviceTier !== undefined) {
		options.openAIServiceTier = serviceTierSettingToTier(parsed.serviceTier) ?? null;
	}
	const cliDirs = parsed.addDir ?? [];
	const settingsDirs = cfgWorkspaceAdditionalDirectories.get(activeSettings);
	if (cliDirs.length > 0 || settingsDirs.length > 0) {
		options.additionalDirectories = [...new Set([...cliDirs, ...settingsDirs])];
	}
	if (parsed.maxTime !== undefined) {
		options.deadline = Date.now() + parsed.maxTime * 1000;
	}

	// Explicit prompt inputs win over discovered SYSTEM_TEMPLATE.md/SYSTEM.md.
	if (parsed.systemPrompt !== undefined && parsed.systemPromptTemplate !== undefined) {
		throw new Error("--system-prompt and --system-prompt-template cannot be combined");
	}
	const cwd = options.cwd;
	const discoveredOverride =
		parsed.systemPrompt === undefined && parsed.systemPromptTemplate === undefined
			? await discoverSystemPromptOverride(cwd)
			: undefined;
	const systemPromptSource =
		parsed.systemPrompt ?? (discoveredOverride?.kind === "text" ? discoveredOverride.path : undefined);
	const templatePath =
		parsed.systemPromptTemplate ?? (discoveredOverride?.kind === "template" ? discoveredOverride.path : undefined);
	const appendPromptSource =
		parsed.appendSystemPrompt ??
		findConfigFile("APPEND_SYSTEM.md", { user: false }) ??
		findConfigFile("APPEND_SYSTEM.md", { user: true });
	const titleSystemPromptSource = discoverTitleSystemPromptFile(cwd);
	const [resolvedSystemPrompt, resolvedAppendPrompt, titleSystemPrompt, resolvedSystemPromptTemplate] =
		await Promise.all([
			discoveredOverride?.kind === "text"
				? Promise.resolve(discoveredOverride.content)
				: resolvePromptInput(systemPromptSource, "system prompt"),
			resolvePromptInput(appendPromptSource, "append system prompt", { expandAtImports: true }),
			resolvePromptInput(titleSystemPromptSource, "title system prompt"),
			// Discovered templates arrive pre-loaded; only explicit CLI paths hit the strict file loader.
			discoveredOverride?.kind === "template" && parsed.systemPromptTemplate === undefined
				? Promise.resolve(discoveredOverride.content)
				: templatePath === undefined
					? Promise.resolve(undefined)
					: loadSystemPromptTemplateFile(templatePath),
		]);

	if (sessionManager) options.sessionManager = sessionManager;
	const agentName = parsed.agentName?.trim();
	if (agentName) options.agentName = agentName;
	if (parsed.providerSessionId) options.providerSessionId = parsed.providerSessionId;
	if (parsed.providerPromptCacheKey) {
		options.providerPromptCacheKey = parsed.providerPromptCacheKey;
		options.providerPromptCacheKeySource = "explicit";
	} else {
		const header = sessionManager?.getHeader();
		const forkCacheShapeChanged =
			(scopedModels.length > 0 && !restoringSession) ||
			parsed.model !== undefined ||
			parsed.thinking !== undefined ||
			parsed.systemPrompt !== undefined ||
			parsed.systemPromptTemplate !== undefined ||
			parsed.appendSystemPrompt !== undefined ||
			parsed.tools !== undefined ||
			parsed.noTools === true ||
			outputSchema !== undefined;
		if (!forkCacheShapeChanged && header?.providerPromptCacheKey) {
			options.providerPromptCacheKey = header.providerPromptCacheKey;
			options.providerPromptCacheKeySource = "fork";
		}
	}

	const modelMatchPreferences = getModelMatchPreferences(activeSettings);
	const disabledProviders = disabledProviderIds(activeSettings);
	// `--model` rewrites the `default` role below; explicit prewalk role targets resolve against the original.
	const preModelOverrideDefaultRole = activeSettings.getModelRole("default");
	if (parsed.model) {
		const provider = parsed.provider?.trim().toLowerCase() || modelSelectorProviderHint(parsed.model);
		if (provider) await hydrateModelCaches(new Set([provider]));
		const { base: selector, speed } = splitCliModelSpeed(parsed.model, modelRegistry.getAll());
		if (speed) options.modelSpeed = speed;
		const exact = provider
			? tryResolveExplicitProviderCliModel(parsed.provider, selector, modelRegistry, disabledProviders)
			: undefined;
		// A slash can also belong to a flat id (an aggregator roster): only an exact provider-local winner skips the fallback.
		if (!exact) await hydrateModelCaches();
		const resolved =
			exact ??
			resolveCliModel({
				cliProvider: parsed.provider,
				cliModel: selector,
				modelRegistry,
				settings: activeSettings,
				preferences: modelMatchPreferences,
			});
		if (resolved.warning) warn(resolved.warning);
		// Deferring a disabled pin to post-extension resolution would let it through (#13079).
		if (resolved.disabledProvider !== undefined) {
			exitWithError(resolved.error ?? `Provider "${resolved.disabledProvider}" is disabled.`);
		}
		if ((resolved.configuredPatternIndex ?? 0) > 0) {
			// Extensions may register an earlier configured role candidate.
			options.modelPattern = selector;
		} else if (resolved.error) {
			if (
				parsed.provider &&
				!thinkingSuffixBlocksDeferral(selector) &&
				// Provider-level knowledge: a discovery provider may hold no rows until refresh.
				(modelRegistry.hasProvider(parsed.provider) || modelRegistry.hasProvider(parsed.provider.toLowerCase()))
			) {
				// Extensions and account discovery may still add the id; an unknown `--provider` fails here.
				options.modelPattern = selector.toLowerCase().startsWith(`${parsed.provider.toLowerCase()}/`)
					? selector
					: `${parsed.provider}/${selector}`;
			} else if (
				!parsed.provider &&
				((resolved.configuredPatterns?.length ?? 0) > 0 || !thinkingSuffixBlocksDeferral(selector))
			) {
				// Extensions may still register the model: defer resolution until they load.
				options.modelPattern = selector;
			} else {
				exitWithError(resolved.error);
			}
		} else if (resolved.model) {
			const speedError = speed && modelSpeedError(resolved.model, speed);
			if (speedError) exitWithError(speedError);
			options.model = resolved.model;
			if (resolved.configuredRole) options.modelRole = resolved.configuredRole;
			options.rebindModelAfterDiscovery = true;
			// The recorded role carries the starting effort, or cycling back into `default` overrides it.
			activeSettings.overrideModelRoles({
				default: formatModelSelectorValue(
					resolved.selector ?? formatModelStringWithRouting(resolved.model),
					parsed.thinking ?? resolved.thinkingLevel,
				),
			});
			if (!parsed.thinking && resolved.thinkingLevel) options.thinkingLevel = resolved.thinkingLevel;
		}
	}

	if (parsed.noPrewalk && (parsed.prewalk || parsed.prewalkInto !== undefined)) {
		throw new Error("--no-prewalk cannot be combined with --prewalk or --prewalk-into");
	}
	options.suppressAutoPrewalk = parsed.noPrewalk;
	const explicitPrewalk = parsed.prewalk === true || parsed.prewalkInto !== undefined;
	const prewalkEnabled = parsed.noPrewalk
		? false
		: explicitPrewalk
			? true
			: !restoringSession && cfgPrewalkEnabled.get(activeSettings);
	if (prewalkEnabled) {
		const target = parsed.prewalkInto ?? cfgPrewalkInto.get(activeSettings);
		// An explicit `--prewalk-into` sees the pre-`--model` default role; `prewalk.into` resolves live.
		const roleLookup =
			parsed.prewalkInto === undefined
				? activeSettings
				: {
						getModelRole: (role: string) =>
							role === "default" ? preModelOverrideDefaultRole : activeSettings.getModelRole(role),
					};

		// Bare `default` is a backwards-compatible selector outside the prefixed role-alias grammar.
		const targetSelector = target.trim() === "default" ? expandRoleAlias(target, roleLookup) : target;
		// Keep every role candidate so a later authenticated fallback can still arm prewalk.
		const configuredPatterns = resolveConfiguredModelPatterns(targetSelector, roleLookup);
		const targetPatterns = configuredPatterns.length > 0 ? configuredPatterns : [targetSelector];

		await hydrateModelCaches();
		const selection = await resolvePrewalkTarget(
			targetPatterns,
			target,
			modelRegistry,
			modelMatchPreferences,
			disabledProviders,
			{ deferUnregistered: true },
		);
		if (selection.deferred) {
			// Preserve role fallback order until extensions have registered their providers.
			options.deferredPrewalk = { target, patterns: targetPatterns };
		} else {
			options.prewalk = selection.prewalk;
			for (const warning of selection.warnings) warn(warning);
		}
	}

	if (parsed.planYoloInto !== undefined && !parsed.planYolo) {
		throw new Error("--plan-yolo-into requires --plan-yolo");
	}
	if (parsed.planYolo) {
		await hydrateModelCaches();
		const rolePattern = expandRoleAlias(parsed.planYoloInto ?? "@smol", activeSettings);
		const resolved = resolveCliModel({ cliModel: rolePattern, modelRegistry, preferences: modelMatchPreferences });
		if (resolved.warning) warn(resolved.warning);
		if (resolved.error || !resolved.model) {
			throw new Error(resolved.error ?? `Model "${parsed.planYoloInto ?? "@smol"}" not found`);
		}
		if (disabledProviders.has(resolved.model.provider)) {
			throw new Error(
				`Provider "${resolved.model.provider}" is disabled. Remove it from disabledProviders to hand off to "${rolePattern}".`,
			);
		}
		if (!modelRegistry.hasConfiguredAuth(resolved.model)) {
			throw new Error(`No API key for ${resolved.model.provider}/${resolved.model.id}`);
		}
		options.planYolo = { target: resolved.model, thinkingLevel: resolved.thinkingLevel };
	}

	applyStartupScopedModels(options, parsed, scopedModels, activeSettings, restoringSession);

	applyResolvedSystemPromptInputs(options, resolvedSystemPrompt, resolvedAppendPrompt);
	if (resolvedSystemPromptTemplate !== undefined) options.systemPromptTemplate = resolvedSystemPromptTemplate;
	// First-input titling and replan-driven title refresh both read this one field.
	if (titleSystemPrompt) options.titleSystemPrompt = titleSystemPrompt;

	if (parsed.noTools) {
		// `--tools` is the whole tool surface (no MCP, extensions, custom tools, memory, auto-learn or
		// Auto-QA; subagents inherit it), so extension factories do not run either.
		options.toolNames = parsed.tools && parsed.tools.length > 0 ? parsed.tools : [];
		options.restrictToolNames = true;
		options.disableExtensionDiscovery = true;
	} else if (parsed.tools) {
		options.toolNames = parsed.tools;
	}
	if (outputSchema !== undefined) {
		options.outputSchema = outputSchema;
		options.outputSchemaMode = parsed.outputSchemaMode ?? "strict";
		options.requireYieldTool = true;
	}
	if (parsed.noLsp) options.enableLsp = false;
	if (parsed.noSkills) {
		options.skills = [];
	} else if (parsed.skills && parsed.skills.length > 0) {
		cfgSkillsIncludeSkills.override(activeSettings, parsed.skills as string[]);
	}
	if (parsed.skillPaths && parsed.skillPaths.length > 0) options.skillPaths = parsed.skillPaths;
	if (parsed.noRules) options.rules = [];
	if (parsed.noContextFiles) options.noContextFiles = true;

	// Trusted extension paths are an exact allowlist for extension modules.
	if (parsed.trustedExtensions && parsed.trustedExtensions.length > 0) {
		options.disableExtensionDiscovery = true;
		options.additionalExtensionPaths = resolveTrustedExtensionPaths(parsed.trustedExtensions);
	} else {
		const cliExtensionPaths = [...(parsed.extensions ?? []), ...(parsed.hooks ?? [])];
		if (cliExtensionPaths.length > 0) options.additionalExtensionPaths = cliExtensionPaths;
		if (parsed.noExtensions) options.disableExtensionDiscovery = true;
	}
	return options;
}

export interface RunRootCommandDependencies {
	createAgentSession?: typeof createAgentSession;
	discoverAuthStorage?: typeof discoverAuthStorage;
	selectSession?: SessionPicker;
	runAcpMode?: RunAcpMode;
	createForeignSessionStore?: (source: ForeignSessionSource) => ForeignSessionStore;
	settings?: Settings;
	forceSetupWizard?: boolean;
}

/**
 * Settle the session's dispose promise without letting a failure the caller already reported escape as a
 * raw fatal dump: `dispose()` memoizes, so awaiting it again rethrows the same rejection (#11493).
 */
export async function disposeSessionQuietly(session: AgentSession): Promise<void> {
	await session.dispose().catch(() => undefined);
}

export async function runRootCommand(
	parsedArgs: Args,
	rawArgs: string[],
	deps: RunRootCommandDependencies = {},
): Promise<void> {
	logger.startTiming();
	startStartupWatchdog();
	try {
		// Non-prepaint commands still need a default theme; an existing Composer already initialized one.
		logger.time("initTheme:initial", ensureTheme);

		try {
			await logger.time("applyStartupCwd", applyStartupCwd, parsedArgs);
		} catch (error: unknown) {
			exitWithError(`Error: ${errorMessage(error)}`);
		}

		const notifs: (InteractiveModeNotify | null)[] = [];

		if (parsedArgs.version) {
			commandOutputStream(parsedArgs).write(`${VERSION}\n`);
			process.exit(0);
		}

		if (parsedArgs.export) {
			// Export loads no extensions, so none can own a value the bootstrap parse rejected.
			if (reportInvalidFlagValues(parsedArgs)) process.exit(2);
			let result: string;
			try {
				const { exportFromFile } = await import("./export/html");
				result = await exportFromFile(parsedArgs.export, parsedArgs.messages[0]);
			} catch (error: unknown) {
				exitWithError(`Error: ${error instanceof Error ? error.message : "Failed to export session"}`);
			}
			commandOutputStream(parsedArgs).write(`Exported to: ${result}\n`);
			process.exit(0);
		}

		if (isRpcMode(parsedArgs.mode) && parsedArgs.fileArgs.length > 0) {
			exitWithError("Error: @file arguments are not supported in RPC mode");
		}
		// A pending invalid `--mode` leaves `mode` unset: the post-extension recheck reports it first.
		if (parsedArgs.invalidFlagValues.length === 0) rejectNoUiWithoutRpc(parsedArgs);
		if (!parsedArgs.help && !isBunTestRuntime()) {
			syncRelayInstallsOnStartup();
			// Sessions answer `omp debug <action> <pid>`; one-shot subcommands never advertise it.
			registerDebugSignal();
		}
		const mode = parsedArgs.mode || "text";
		// RPC owns stdin. Claim its singleton stream before plugin/extension discovery can load an in-process consumer.
		const rpcInput = isRpcMode(mode) ? claimRpcInput() : undefined;

		const home = os.homedir();
		const pluginPreloadPromise = parsedArgs.pluginDirs?.length
			? logger.time("injectPluginDirRoots", injectPluginDirRoots, home, parsedArgs.pluginDirs, getProjectDir())
			: logger.time("preloadPluginRoots", preloadPluginRoots, home, getProjectDir());
		pluginPreloadPromise.catch(() => {});

		// Trusted files load as exact module paths, never as package roots with implicitly discovered siblings.
		if (!parsedArgs.trustedExtensions?.length) {
			// CLI extension packages expose their sub-trees to discovery; explicit roots stay
			// authorized under `--no-extensions`.
			injectOmpExtensionCliRoots(
				[...(parsedArgs.extensions ?? []), ...(parsedArgs.hooks ?? [])],
				home,
				getProjectDir(),
				{
					mode: parsedArgs.noExtensions ? "explicit-only" : "merge",
					replace: true,
				},
			);
		}

		let cwd = getProjectDir();
		// Classified before opening storage so database connections pick the right busy timeout.
		const isProtocolMode = isRpcMode(mode) || mode === "acp";
		// Protocol modes own stdin; reading it as a prompt would consume JSON-RPC frames.
		const pipedInput = isProtocolMode ? undefined : await logger.time("readPipedInput", readPipedInput);
		// Without a terminal on stdin the TUI cannot run: such a launch is always headless.
		const autoPrint =
			(pipedInput !== undefined || process.stdin.isTTY !== true) &&
			!parsedArgs.print &&
			parsedArgs.mode === undefined;
		const isInteractive = !parsedArgs.print && !autoPrint && parsedArgs.mode === undefined;
		// The TUI owns its Tern pane or cmux workspace; omp processes it starts keep their browser tabs out.
		if (isInteractive) claimTerminal();
		// Before session resolution, so a usage error leaves no forked/imported transcript behind.
		validateGoalLaunch(parsedArgs, isInteractive);
		validateRestoreLaunch(parsedArgs, isInteractive);
		// Built-in schema flags are judged on the startup parse, as --goal and --restore are, so a bad schema exits
		// before --fork or an import writes anything. An extension that registers the flag owns it: once extensions
		// load, that takes the run out of schema mode (or, for the mode flag alone, back to the default mode).
		const outputSchema = await resolveOutputSchema(parsedArgs, isInteractive, isProtocolMode);
		// An argv prompt is settled only by the post-extension reparse; fail early only when unambiguous.
		const autoPrintNeedsArgPrompt = autoPrint && pipedInput === undefined;
		if (
			autoPrintNeedsArgPrompt &&
			parsedArgs.messages.length === 0 &&
			parsedArgs.fileArgs.length === 0 &&
			parsedArgs.unrecognizedFlags.length === 0 &&
			parsedArgs.invalidFlagValues.length === 0
		) {
			exitWithoutTerminal();
		}
		setInteractiveHost(isInteractive);
		if (!isInteractive) stopPendingStartupComposer();
		let settingsInstance: Settings;
		let authStorage: AuthStorage;
		try {
			settingsInstance =
				deps.settings ??
				(await logger.time("settings:init", Settings.init, { cwd, configFiles: parsedArgs.config }));
			authStorage = await logger.time(
				"discoverAuthStorage",
				deps.discoverAuthStorage ?? discoverAuthStorage,
				undefined,
				{ settings: settingsInstance },
			);
		} catch (error) {
			const message = await describeAuthBrokerStartupError(error);
			if (message === null) throw error;
			exitWithError(`Error: ${message}`);
		}

		// Runtime overrides (not persisted). `--auto-approve`/`--yolo` without `--approval-mode` sets yolo so
		// setup-time checks see it too.
		const approvalMode = parsedArgs.approvalMode || (parsedArgs.autoApprove ? "yolo" : undefined);
		if (approvalMode) cfgToolsApprovalMode.override(settingsInstance, approvalMode);
		if (parsedArgs.warnCost !== undefined) cfgSessionWarnCost.override(settingsInstance, parsedArgs.warnCost);
		if (parsedArgs.maxCost !== undefined) cfgSessionMaxCost.override(settingsInstance, parsedArgs.maxCost);
		if (parsedArgs.noJudge) cfgNoJudge.override(settingsInstance, true);
		if (parsedArgs.noSpotlight) cfgNoSpotlight.override(settingsInstance, true);
		if (parsedArgs.offline) cfgOffline.override(settingsInstance, true);
		if (isRpcMode(parsedArgs.mode)) applyProtocolDefaults("rpc", settingsInstance);
		else if (parsedArgs.mode === "acp") applyProtocolDefaults("acp", settingsInstance);

		const modelRegistry = logger.time(
			"modelRegistry:init",
			() => new ModelRegistry(authStorage, undefined, { settings: settingsInstance }),
		);
		createAuthStorageSettingsSync(settingsInstance, authStorage, modelRegistry);
		if (parsedArgs.noPty || parsedArgs.mode === "rpc-ui") Bun.env.PI_NO_PTY = "1";
		if (parsedArgs.noTitle || isRpcMode(parsedArgs.mode) || parsedArgs.mode === "acp") Bun.env.PI_NO_TITLE = "1";

		logger.time("initializeWithSettings", initializeWithSettings, settingsInstance);

		if (parsedArgs.preset !== undefined) {
			const presetResult = getModelPreset(settingsInstance, parsedArgs.preset);
			if (presetResult.kind !== "found") {
				const rawMessage =
					presetResult.kind === "missing"
						? `Model preset not found: ${parsedArgs.preset}`
						: `Model preset "${parsedArgs.preset}" is malformed: ${presetResult.reason}`;
				// The flag value and a malformed project role key reach the terminal verbatim: sanitize them.
				exitWithError(sanitizeDisplayWarnings([rawMessage])[0] ?? rawMessage);
			}
		}
		// Startup resolves role aliases, scopes and the default model before the session exists: bind
		// its preset first. A resumed session's own preset replaces this once its file is known.
		settingsInstance.setSessionModelPreset(startupSessionModelPreset(settingsInstance, undefined, parsedArgs.preset));

		const smolModel = parsedArgs.smol ?? $env.PI_SMOL_MODEL;
		const slowModel = parsedArgs.slow ?? $env.PI_SLOW_MODEL;
		const planModel = parsedArgs.plan ?? $env.PI_PLAN_MODEL;
		if (smolModel || slowModel || planModel) {
			settingsInstance.overrideModelRoles({ smol: smolModel, slow: slowModel, plan: planModel });
		}

		// --print-thoughts must surface reasoning, so a passive omitThinking cannot suppress the summaries.
		if (parsedArgs.printThoughts && !isProtocolMode && !isInteractive) {
			cfgOmitThinking.override(settingsInstance, false);
		}
		// Print, RPC and ACP callers outlive the session and use the servers a run leaves, as `nohup cmd &` does.
		if (!isInteractive) cfgLaunchPersist.override(settingsInstance, true);
		if (parsedArgs.hideThinking) cfgHideThinkingBlock.override(settingsInstance, true);
		if (parsedArgs.advisor) cfgAdvisorEnabled.override(settingsInstance, true);
		if (parsedArgs.waitAsync) cfgAsyncPrintWake.override(settingsInstance, true);
		if (parsedArgs.externalThinking) cfgExternalThinking.override(settingsInstance, true);
		if (parsedArgs.spinnerInterval !== undefined) {
			cfgTuiSpinnerInterval.override(settingsInstance, parsedArgs.spinnerInterval);
		}
		if (parsedArgs.maxFps !== undefined) cfgTuiMaxFps.override(settingsInstance, parsedArgs.maxFps);
		if (parsedArgs.onlyMcp !== undefined) cfgMcpAllowedServers.override(settingsInstance, parsedArgs.onlyMcp);
		if (parsedArgs.motion !== undefined) cfgTuiMotion.override(settingsInstance, parsedArgs.motion);

		const symbolPreset = cfgSymbolPreset.get(settingsInstance);
		const colorBlindMode = cfgColorBlindMode.get(settingsInstance);
		const darkTheme = cfgThemeDark.get(settingsInstance);
		const lightTheme = cfgThemeLight.get(settingsInstance);
		logger.time("initTheme:final", initTheme, {
			watch: isInteractive,
			appearance: getTerminalAppearance(),
			symbolPreset,
			colorBlindMode,
			dark: darkTheme,
			light: lightTheme,
		});
		applyStartupComposerPreferences({
			quiet: cfgStartupQuiet.get(settingsInstance),
			composerShape: cfgComposerShape.get(settingsInstance),
			resizeScrollback: cfgTuiResizeScrollback.get(settingsInstance),
			autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(settingsInstance),
			vim: cfgTuiVimMode.get(settingsInstance),
			imeSafeCursor: cfgTuiImeSafeCursor.get(settingsInstance),
			screen: cfgTuiScreen.get(settingsInstance),
			theme: { symbolPreset, colorBlindMode, darkTheme, lightTheme },
		});

		let hydrateLaunchModelCaches = modelRegistry.createStartupModelCacheHydrator();
		// ACP's settings-derived scope belongs to each session/new workspace.
		const resolveStartupScopedModels = () =>
			mode === "acp" && parsedArgs.models === undefined
				? Promise.resolve([])
				: resolveScopedModels(parsedArgs, modelRegistry, settingsInstance, hydrateLaunchModelCaches);
		let scopedModels = await logger.time("resolveModelScope", resolveStartupScopedModels);

		normalizeContinueSessionArgs(parsedArgs, rawArgs);
		await exitOnSessionResolutionError(() => normalizeSessionIdArg(parsedArgs, cwd));

		const explicitSessionSelection = Boolean(
			parsedArgs.continue ||
			parsedArgs.resume ||
			parsedArgs.fork ||
			parsedArgs.restore ||
			isForeignSessionImport(parsedArgs),
		);
		// A resumed session whose conversation went on in another file resumes that file; say so.
		const resumedContinuations: SessionContinuation[] = [];
		const importForeignSession = async (source: ForeignSessionSource): Promise<SessionManager> => {
			if (isProtocolMode) throw new SessionResolutionError(`--from-${source} is not supported in ${mode} mode`);
			const { createForeignSessionStore, foreignSessionListings, foreignSessionSourceName, persistForeignSession } =
				require("./session/foreign-session-import") as typeof ForeignSessionImport;
			const sourceName = foreignSessionSourceName(source);
			const store = (deps.createForeignSessionStore ?? createForeignSessionStore)(source);
			let foreignSessions: ForeignSessionInfo[];
			try {
				foreignSessions = await logger.time(`list${sourceName}Sessions`, () => store.list());
			} catch (error) {
				throw new SessionResolutionError(`Failed to list ${sourceName} sessions: ${errorMessage(error)}`);
			}
			if (foreignSessions.length === 0) exitWithNotice(parsedArgs, `No ${sourceName} sessions found`);
			if (outputSchema !== undefined) throw schemaLaunchPickerError(`--from-${source}`);
			// As `--resume`: this folder's sessions, Tab for every project's (never switched to on its own, #3099).
			const { folder, all } = foreignSessionListings(foreignSessions, cwd);
			pauseStartupWatchdog();
			let selected: SessionInfo | null;
			try {
				const selectSessionImpl = deps.selectSession ?? (await loadSessionPicker({ foreign: true }));
				selected = await logger.time(`select${sourceName}Session`, selectSessionImpl, folder, {
					title: `Import ${sourceName} Session`,
					allSessions: { sessions: all },
					allowDelete: false,
					historySearch: false,
				});
			} finally {
				resumeStartupWatchdog();
			}
			if (!selected) exitWithNotice(parsedArgs, `No ${sourceName} session selected`);
			const foreignSession = foreignSessions.find(
				session => session.id === selected.id && session.path === selected.path,
			);
			if (!foreignSession) {
				throw new SessionResolutionError(`Selected ${sourceName} session is no longer available`);
			}
			try {
				return await logger.time(`import${sourceName}Session`, persistForeignSession, store, foreignSession, {
					fallbackCwd: cwd,
					sessionDir: parsedArgs.sessionDir,
				});
			} catch (error) {
				throw new SessionResolutionError(`Failed to import ${sourceName} session: ${errorMessage(error)}`);
			}
		};
		const foreignSource = await exitOnSessionResolutionError(() => resolveForeignSessionSource(parsedArgs));
		let sessionManager = await exitOnSessionResolutionError(() =>
			foreignSource
				? importForeignSession(foreignSource)
				: logger.time(
						"createSessionManager",
						createSessionManager,
						parsedArgs,
						cwd,
						settingsInstance,
						isProtocolMode
							? keepSessionInPlace
							: session => promptMoveSession(session, startupNoticeStream(parsedArgs)),
						{
							nativeFlagOwnership: "preliminary",
							onSessionContinuation: continuation => resumedContinuations.push(continuation),
						},
					),
		);
		const autoResumed = !explicitSessionSelection && parsedArgs.continue === true;

		const warnBeforeSession = (notice: string) => {
			if (isInteractive) notifs.push({ kind: "warn", message: notice });
			else writeStartupNotice(parsedArgs, `${chalk.yellow(notice)}\n`);
		};
		/** Moves startup into a resumed session's recorded project, re-resolving its settings-derived scope. */
		const adoptResumedProject = async (manager: SessionManager, recordedCwd: string | undefined) => {
			const previousCwd = cwd;
			const resumedProject = await switchToResumedProject(
				recordedCwd,
				settingsInstance,
				pluginPreloadPromise,
				manager,
			);
			cwd = resumedProject.cwd;
			if (resumedProject.chdirFailed) {
				warnBeforeSession(`Could not switch to resumed project ${resumedProject.chdirFailed}; staying in ${cwd}.`);
			}
			if (cwd !== previousCwd) {
				// Keep session construction on the destination even past an explicit --cwd: the picker
				// and imports may choose another project's session (`--resume <id>` refuses a mismatch).
				parsedArgs.cwd = cwd;
				scopedModels = await resolveStartupScopedModels();
			}
		};
		/** The move an explicit --cwd made of the resumed session; its revived subagents make the same move. */
		let cwdPin: ResumeCwdPin | undefined;
		if (typeof parsedArgs.resume === "string" && parsedArgs.cwd && sessionManager && !parsedArgs.noSession) {
			// An explicit --cwd keeps startup on that path. The open may still have chosen another: a header directory
			// that became enterable or a session another process moved since the check, a `--restore` in place, or
			// another path to --cwd itself (a bind mount) whose parents and project discovery differ.
			const openedCwd = sessionManager.getCwd();
			if (normalizePathForComparison(openedCwd) !== normalizePathForComparison(cwd)) {
				cwdPin = { rootSessionId: sessionManager.getSessionId(), from: openedCwd, to: cwd };
				sessionManager.setCwdWithoutRelocation(cwd);
				if (!(await isSameDirectory(openedCwd, cwd))) {
					warnBeforeSession(`Resumed session opened in ${openedCwd}; staying in --cwd ${cwd}.`);
				}
			}
		} else if ((typeof parsedArgs.resume === "string" || foreignSource) && sessionManager && !parsedArgs.noSession) {
			await adoptResumedProject(sessionManager, sessionManager.getRecordedCwd() ?? sessionManager.getCwd());
		}

		// The user declined the missing-directory move: exit instead of falling through to a new session.
		if (typeof parsedArgs.resume === "string" && !sessionManager) {
			exitWithNotice(parsedArgs, "Resume cancelled: session was not moved.");
		}

		// `--resume` without a value opens the picker. Under --no-session the deferred persistence check
		// rejects a native --resume, so the picker must not run first.
		if (parsedArgs.resume === true && !parsedArgs.fork && !parsedArgs.noSession) {
			const folder = await logger.time(
				"SessionManager.listForPicker",
				SessionManager.listForPicker,
				cwd,
				parsedArgs.sessionDir,
				undefined,
				cfgSessionWorktreeScope.get(settingsInstance),
			);
			let preloadedAllSessions: PickerListing | undefined;
			if (folder.sessions.length === 0) {
				// Probe globally to exit fast with no sessions at all, but never auto-switch the picker to
				// all-projects scope (#3099); the preload also makes the user's Tab switch instant.
				preloadedAllSessions = await logger.time(
					"SessionManager.listAllForPicker",
					SessionManager.listAllForPicker,
				);
				if (preloadedAllSessions.sessions.length === 0) exitWithNotice(parsedArgs, "No sessions found");
			}
			if (outputSchema !== undefined) throw schemaLaunchPickerError("--resume");
			pauseStartupWatchdog();
			const selectSessionImpl = deps.selectSession ?? (await loadSessionPicker());
			const picked = await logger.time("selectSession", selectSessionImpl, folder.sessions, {
				completeSessions: folder.complete,
				allSessions: preloadedAllSessions,
			});
			resumeStartupWatchdog();
			if (!picked) exitWithNotice(parsedArgs, "No session selected");
			// A preliminary row (indexed title, no content read) lacks the recorded cwd the stranded check needs.
			const selected = (await readSessionInfo(picked.path)) ?? picked;
			const continuation = await findSessionContinuation(selected.path);
			if (continuation) resumedContinuations.push(continuation);
			const chosen = continuation?.session ?? selected;
			const manager = await exitOnSessionResolutionError(async () =>
				forkIfMovedAway(
					(await SessionManager.isStrandedIn(chosen, cwd, parsedArgs.sessionDir))
						? await openRelocatedSession(chosen, cwd, parsedArgs.sessionDir)
						: await SessionManager.open(chosen.path, parsedArgs.sessionDir),
					parsedArgs.sessionDir,
				),
			);
			sessionManager = manager;
			// A relocated session's `chosen.cwd` is its gone directory: missing, so the launch cwd stays.
			await adoptResumedProject(manager, chosen.cwd || manager.getRecordedCwd() || manager.getCwd());
		}

		const startupNotice = (message: string, options?: { plainNewline?: boolean }): void => {
			if (isInteractive) notifs.push({ kind: "warn", message });
			else process.stderr.write(options?.plainNewline ? `${chalk.yellow(message)}\n` : chalk.yellow(`${message}\n`));
		};
		// An interactive launch writes nothing before its UI: the first paint clears the screen.
		const startupWarning = (warning: string): void => {
			if (isInteractive) notifs.push({ kind: "warn", message: warning });
			else writeStartupWarning(warning);
		};
		for (const continuation of resumedContinuations) {
			startupNotice(formatSessionContinuationNotice(continuation), { plainNewline: true });
		}
		const resuming = Boolean(parsedArgs.continue || parsedArgs.resume || parsedArgs.fork || foreignSource);
		if (sessionManager && resuming) {
			const pendingToolWarning = describePendingToolCalls(sessionManager.getBranch());
			if (pendingToolWarning) {
				logger.warn("Resumed session has pending tool calls", {
					sessionId: sessionManager.getSessionId(),
					sessionFile: sessionManager.getSessionFile(),
				});
				startupNotice(pendingToolWarning);
			}
		}
		await pluginPreloadPromise;

		let startupTelemetry: CreateAgentSessionOptions["telemetry"];
		let startupTopLevelExtensions: CreateAgentSessionOptions["topLevelExtensions"];
		// SQLite runs on OFD locks; without them reading a live store in-process can corrupt it (#15586).
		if (process.platform === "linux" && !ensureSqliteLockShim()) {
			startupWarning(
				"SQLite lock protection is unavailable with this Bun build: reading omp's own databases from inside omp (e.g. `grep -r ~/.omp`, `cp ~/.omp/agent/agent.db`) can corrupt them. Avoid it, and report this with your Bun version (#15586).",
			);
		}
		const buildStartupSessionOptions = async (manager: SessionManager | undefined) => {
			const preset = startupSessionModelPreset(settingsInstance, manager?.getModelPreset(), parsedArgs.preset);
			if (!sameSessionModelPreset(preset, settingsInstance.sessionModelPreset)) {
				settingsInstance.setSessionModelPreset(preset);
				scopedModels = await resolveStartupScopedModels();
			}
			const options = await logger.time(
				"buildSessionOptions",
				buildSessionOptions,
				parsedArgs,
				scopedModels,
				manager,
				modelRegistry,
				settingsInstance,
				startupWarning,
				hydrateLaunchModelCaches,
				outputSchema,
			);
			return Object.assign(options, {
				authStorage,
				modelRegistry,
				hasUI: isInteractive || mode === "rpc-ui",
				allowSessionModelFallback: isInteractive,
				settingsApproval: isInteractive,
				tuiTranscript: isInteractive,
				backgroundLifecycle: isInteractive ? "interactive" : "externalHost",
				waitShellJobs: parsedArgs.waitAsync === true && !isInteractive && !isProtocolMode,
				printMode: !isInteractive && !isProtocolMode,
				autoTitle: isInteractive,
				showsTitle: isProtocolMode,
				deferHintCompression: isInteractive,
				settings: settingsInstance,
				telemetry: startupTelemetry,
				topLevelExtensions: startupTopLevelExtensions,
				onPrewalkWarning: startupWarning,
			});
		};
		let sessionOptions = await buildStartupSessionOptions(sessionManager);
		const marketplaceAutoUpdateOptions: MarketplaceAutoUpdateOptions = {
			autoUpdate: cfgMarketplaceAutoUpdate.get(settingsInstance),
			resolveActiveProjectRegistryPath,
			clearPluginRootsCache: clearPluginRootsAndCaches,
		};

		// OTEL: register global OTLP exporters when configured and turn on the agent loop's telemetry hooks.
		await logger.time(
			"initTelemetryExport",
			initTelemetryExport,
			cfgTelemetryOtlpExportEnabled.get(settingsInstance),
		);
		if (isTelemetryExportEnabled()) {
			// A model without a known rate card reports an unavailable cost instead of $0.
			sessionOptions.telemetry = createTelemetryExportConfig(sessionOptions.telemetry, (providerId, modelId) => {
				const model = modelRegistry.find(providerId, modelId);
				return model !== undefined && getModelPricingStatus(model) !== "unknown";
			});
			startupTelemetry = sessionOptions.telemetry;
		}

		let apiKeyProvider = sessionOptions.model?.provider;
		if (parsedArgs.apiKey) {
			if (!apiKeyProvider && !sessionOptions.modelPattern) {
				// ACP sessions select their own workspace's model, so only the launch scope can name the provider.
				const launchKey =
					mode === "acp"
						? await resolveAcpApiKeyProvider(
								parsedArgs,
								modelRegistry,
								settingsInstance,
								hydrateLaunchModelCaches,
							)
						: { error: API_KEY_REQUIRES_MODEL };
				if ("error" in launchKey) exitWithError(launchKey.error);
				apiKeyProvider = launchKey.provider;
			}
			if (apiKeyProvider) authStorage.keys.setRuntime(apiKeyProvider, parsedArgs.apiKey);
		}

		// Keep SDK evaluation off argv error paths and defer it to `session/new` in ACP.
		let startupSessionCreator: Promise<typeof createAgentSession> | undefined;
		const loadStartupSessionCreator = () =>
			(startupSessionCreator ??= logger.time(
				"loadStartupSdk",
				async () => (await import("./sdk")).createAgentSession,
			));
		const createSession = async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
			const createAgentSessionImpl = deps.createAgentSession ?? (await loadStartupSessionCreator());
			const result = await logger.time("createAgentSession", createAgentSessionImpl, options);
			// Background discovery would contend with createAgentSession's parallel arms; interactive startup
			// defers it further, behind the first frame.
			if (!isInteractive) modelRegistry.refreshInBackground();
			return result;
		};

		if (mode === "acp") {
			// Per-session factories settle pending invalid flag values, since any extension may own the flag.
			// With no extension able to load, fail the launch now instead of every `session/new`.
			if (
				sessionOptions.disableExtensionDiscovery &&
				(sessionOptions.additionalExtensionPaths?.length ?? 0) === 0 &&
				reportInvalidFlagValues(parsedArgs)
			) {
				process.exit(2);
			}
			const createAcpSession = createAcpSessionFactory({
				baseOptions: sessionOptions,
				apiKeyProvider,
				settings: settingsInstance,
				sessionDir: parsedArgs.sessionDir,
				authStorage,
				modelRegistry,
				parsedArgs,
				rawArgs,
				createSession,
			});
			const runAcpMode = deps.runAcpMode ?? (await import("./modes/acp/acp-mode")).runAcpMode;
			scheduleMarketplaceAutoUpdate(marketplaceAutoUpdateOptions);
			stopStartupWatchdog();
			// Stop recording spans, or every later session appends to the timing tree for the server's life.
			logger.endTiming();
			await runAcpMode(createAcpSession);
			return;
		}

		// Extension flags resolve before the session exists, so a bad `@file` leaves no junk session and
		// `@file` classification is extension-aware; the result is reused via `preloadedExtensions`.
		if (isInteractive && !parsedArgs.trustedExtensions?.length) {
			// Top-level only: subagents, `/tan` forks, and worker threads never inherit the bridge.
			startupTopLevelExtensions = sessionOptions.topLevelExtensions = [
				...(sessionOptions.topLevelExtensions ?? []),
				createWarpEventBridgeExtension(),
			];
		}

		const eventBus = new EventBus();
		const subagentEventBus = new EventBus();
		// Interactive launches bind startup-safe extensions after the composer accepts input, unless argv may
		// carry extension flags, `--tools` must validate extension tools, or a restored transcript needs renderers.
		const deferStartupSafeExtensions =
			isInteractive &&
			parsedArgs.unrecognizedFlags.length === 0 &&
			!parsedArgs.tools?.length &&
			!(parsedArgs.continue || parsedArgs.resume || parsedArgs.fork || parsedArgs.restore || foreignSource);
		const extensionsResult = parsedArgs.trustedExtensions?.length
			? { ...(await loadTrustedSessionExtensions(sessionOptions, cwd, eventBus)), deferredPaths: [] }
			: await loadSessionExtensions(sessionOptions, cwd, settingsInstance, eventBus, {
					deferStartupSafe: deferStartupSafeExtensions,
				});
		const extensionFlagSink: ExtensionFlagSink = {
			getFlags: () => aggregateExtensionFlags(extensionsResult.extensions),
			setFlagValue: (name, value) => {
				extensionsResult.runtime.flagValues.set(name, value);
			},
		};
		const initialArgs = applyExtensionFlags(extensionFlagSink, rawArgs) ?? parsedArgs;
		{
			const ownedFlags = extensionFlagSink.getFlags();
			if (ownedFlags.has("output-schema")) {
				// Without the schema the built-in mode flag has nothing to qualify, as on a launch without extensions.
				if (initialArgs.outputSchemaMode !== undefined && !ownedFlags.has("output-schema-mode")) {
					throw new CliUsageError(OUTPUT_SCHEMA_MODE_REQUIRES_SCHEMA);
				}
				delete sessionOptions.outputSchema;
				delete sessionOptions.outputSchemaMode;
				delete sessionOptions.requireYieldTool;
			} else if (ownedFlags.has("output-schema-mode") && sessionOptions.outputSchema !== undefined) {
				sessionOptions.outputSchemaMode = "strict";
			}
		}
		normalizeContinueSessionArgs(initialArgs, rawArgs);
		await exitOnSessionResolutionError(() => validateSessionPersistenceArgs(initialArgs));
		if (parsedArgs.trustedExtensions?.length) assertTrustedExtensionsLoaded(extensionsResult.errors);
		for (const message of formatExtensionLoadNotifications(extensionsResult.errors)) startupNotice(message);
		// With the real extension flag set known, fail fast on unknown flags and invalid enum values: an
		// unrecognized token would otherwise leak a positional as the prompt and start a real session (#2459).
		const invalidValues = reportInvalidFlagValues(initialArgs);
		const unknownFlags = reportUnrecognizedFlags(initialArgs);
		if (invalidValues || unknownFlags) process.exit(2);
		rejectNoUiWithoutRpc(parsedArgs);
		validateRestorePrompt(initialArgs);
		if (initialArgs.goal !== undefined) {
			validateGoalStartup(
				initialArgs,
				cfgGoalEnabled.get(settingsInstance),
				pipedInput,
				cfgPlanDefaultOnStartup.get(settingsInstance) && cfgPlanEnabled.get(settingsInstance),
			);
		}
		if (autoPrintNeedsArgPrompt && initialArgs.messages.length === 0 && initialArgs.fileArgs.length === 0) {
			exitWithoutTerminal();
		}
		const processedFiles =
			initialArgs.fileArgs.length > 0
				? await logger.time("processFileArguments", () => {
						const { processFileArguments } = require("./cli/file-processor") as typeof FileProcessor;
						return processFileArguments(initialArgs.fileArgs, {
							autoResizeImages: !cfgImagesNoAutoResize.get(settingsInstance),
						});
					})
				: undefined;
		const {
			initialMessage,
			initialImages,
			initialAudios,
			commandStart: initialCommandStart,
		} = buildInitialMessage({
			parsed: initialArgs,
			fileText: processedFiles?.text,
			fileImages: processedFiles?.images,
			fileAudios: processedFiles?.audios,
			stdinContent: pipedInput,
		});

		const showStartupSplash = shouldShowStartupSplash({
			configured: cfgStartupShowSplash.get(settingsInstance),
			motion: cfgMotionResolved.get(settingsInstance).effects,
			isInteractive,
			resuming,
			quiet: cfgStartupQuiet.get(settingsInstance),
			timing: Boolean($env.PI_TIMING),
			stdinIsTTY: process.stdin.isTTY,
			stdoutIsTTY: process.stdout.isTTY,
		});

		// Read the changelog marker before the post-paint changelog step advances it: the first-launch eval
		// warning judges it as this launch found it. Abort the interpreter probe on exit so Ctrl-C cannot orphan it.
		let lastChangelogVersion: string | undefined;
		let pythonEvalWarningPromise: Promise<string | undefined> | undefined;
		if (isInteractive) {
			// Overlap the SDK load with the changelog read and probe; the cached promise surfaces errors at use.
			if (!deps.createAgentSession) void loadStartupSessionCreator().catch(() => {});
			lastChangelogVersion = await readLastChangelogVersion();
			const pythonEvalProbeAbort = new AbortController();
			const unregisterPythonEvalProbe = postmortem.register(
				"python-eval-startup-probe",
				() => pythonEvalProbeAbort.abort(),
				{ exitOnly: true },
			);
			pythonEvalWarningPromise = resolveFirstLaunchPythonEvalWarning({
				args: parsedArgs,
				lastChangelogVersion,
				cwd: sessionOptions.cwd ?? getProjectDir(),
				settings: settingsInstance,
				signal: pythonEvalProbeAbort.signal,
			}).finally(unregisterPythonEvalProbe);
		}
		const showsStartupChangelog =
			isInteractive && !(parsedArgs.continue || parsedArgs.resume || isForeignSessionImport(parsedArgs));

		const preloadProviderRegistrations =
			isInteractive && autoResumed ? extensionsResult.runtime.pendingProviderRegistrations.slice() : [];
		const startupContext = {
			eventBus,
			subagentEventBus,
			preloadedExtensions: extensionsResult,
			deferredExtensionPaths: extensionsResult.deferredPaths,
			deferRetryFallbackValidation: true,
			deferInteractiveStartupWork: isInteractive,
			deferStartupModelCacheHydration:
				isInteractive &&
				deps.createAgentSession === undefined &&
				!(cfgPlanEnabled.get(settingsInstance) && cfgPlanDefaultOnStartup.get(settingsInstance)),
		};
		const createStartupSession = () =>
			createSession({ ...sessionOptions, ...startupContext, hydrateStartupModelCaches: hydrateLaunchModelCaches });
		let createdSession: CreateAgentSessionResult;
		try {
			createdSession = await createStartupSession();
		} catch (error) {
			if (!isInteractive || !autoResumed || !sessionManager || !(error instanceof SessionModelRestoreError)) {
				if (isRpcMode(mode) && error instanceof SessionModelRestoreError) {
					await writeRpcModelRestoreNotice(error.message);
				}
				throw error;
			}
			await sessionManager.close();
			sessionManager = undefined;
			parsedArgs.continue = false;
			// The failed SDK attempt consumed this queue; the fresh attempt clears source registrations again.
			extensionsResult.runtime.pendingProviderRegistrations.unshift(...preloadProviderRegistrations);
			const startupDeadline = sessionOptions.deadline;
			hydrateLaunchModelCaches = modelRegistry.createStartupModelCacheHydrator();
			sessionOptions = await buildStartupSessionOptions(undefined);
			sessionOptions.deadline = startupDeadline;
			createdSession = await createStartupSession();
			notifs.push({
				kind: "warn",
				message: `Auto resume skipped: ${sanitizeDisplayWarnings([error.message])[0]}. Started a new session without the saved history.`,
			});
		}
		const {
			session,
			setToolUIContext,
			modelFallbackMessage,
			lspServers,
			mcpManager,
			startBackgroundModelDiscovery,
			hydrateDeferredModelCaches,
			startDeferredInteractiveWork,
		} = createdSession;
		// Long-lived hosts join the agent mesh; an RPC client (e.g. a web UI) stands in for the user.
		if (isInteractive || isRpcMode(mode)) {
			session.addDisposer(bindAgentMesh(sessionOptions.cwd ?? getProjectDir(), settingsInstance, session));
		}
		if (!isInteractive) session.validateRetryFallbackChains();

		const sessionToolNames = session.getAllToolNames();
		try {
			validateToolNames(initialArgs.tools, sessionToolNames);
		} catch (error) {
			await session.dispose();
			// Without a working eval backend `--tools eval` fails here: carry the interpreter diagnosis.
			const evalWarning = sessionToolNames.includes("eval") ? undefined : await pythonEvalWarningPromise;
			if (evalWarning && error instanceof CliUsageError) {
				throw new CliUsageError(`${error.message}\n${evalWarning}`);
			}
			const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(settingsInstance);
			if (
				error instanceof CliUsageError &&
				initialArgs.tools?.includes("task") &&
				!sessionToolNames.includes("task") &&
				!canSpawnAtDepth(maxRecursionDepth, 0)
			) {
				throw new CliUsageError(
					`${error.message}\n\`task\` is disabled by task.maxRecursionDepth: ${maxRecursionDepth}; set it to 1 or higher to allow subagents.`,
				);
			}
			throw error;
		}
		recordSessionActivation(session.sessionManager);
		scheduleMarketplaceAutoUpdate(marketplaceAutoUpdateOptions);

		// Cold revive: a `parked` subagent restored from disk has no in-memory reviver, so install one bound to
		// this top-level session that rebuilds it from its JSONL. Not in ACP: one global factory cannot serve
		// several concurrent top-level sessions.
		const reviveContext = {
			session,
			cwdPin,
			authStorage,
			modelRegistry,
			settings: settingsInstance,
			enableLsp: sessionOptions.enableLsp ?? true,
			eventBus,
			subagentEventBus,
		};
		let revive: PersistedSubagentReviverFactory | undefined;
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async ref => {
				if (!revive) {
					const { createPersistedSubagentReviverFactory } = await import("./task/persisted-revive");
					revive ??= createPersistedSubagentReviverFactory(reviveContext);
				}
				return revive(ref);
			},
			() => Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(settingsInstance)) || 0),
		);
		if (parsedArgs.apiKey && !sessionOptions.model && session.model) {
			authStorage.keys.setRuntime(session.model.provider, parsedArgs.apiKey);
		}

		const configuredScope = parsedArgs.models ?? cfgEnabledModels.get(settingsInstance);
		// Extension providers registered inside createSession: pick their models up before the first frame (#6694).
		if (configuredScope.length > 0) {
			const rebuilt = await logger.time(
				"rebuildScopedModels",
				rebuildScopedModels,
				session,
				parsedArgs,
				modelRegistry,
				settingsInstance,
			);
			if (rebuilt) scopedModels = rebuilt;
		}
		// Interactive-only warmup runs after the live composer has had time to handle input; first-turn
		// dependencies (deferred extensions and MCP) also start on demand.
		const startDeferredStartupWork = (interactive: InteractiveMode): void => {
			startDeferredInteractiveWork?.();
			if (showsStartupChangelog) {
				void resolveStartupChangelogForDisplay({
					mode: cfgStartupChangelogMode.get(settingsInstance),
					currentVersion: VERSION,
					lastVersion: lastChangelogVersion,
					changelogPath: getChangelogPath(),
				})
					.then(selection => selection && interactive.showStartupChangelog(selection))
					.catch(error => logger.warn("Startup changelog failed", { error: String(error) }));
			}
			void session.loadDeferredExtensions();
			const startCatalogDependentWork = () => {
				session.startHintCompression();
				session.validateRetryFallbackChains();
				// Discovered configured models join the scope once the tracked background refresh settles (#9220).
				if (configuredScope.length > 0) {
					rebuildScopedModelsInBackground(session, parsedArgs, modelRegistry, settingsInstance);
				}
				void startBackgroundModelDiscovery?.();
			};
			if (hydrateDeferredModelCaches) {
				modelRegistry.refreshInBackgroundAfterStartup(async () => {
					try {
						await hydrateDeferredModelCaches();
					} finally {
						if (!session.isDisposed) startCatalogDependentWork();
					}
				});
			} else {
				modelRegistry.refreshInBackground();
				startCatalogDependentWork();
			}
			if (cfgGcAutoCompress.get(settingsInstance)) {
				const { scheduleGcAutoCompress } = require("./cli/gc-auto-compress") as typeof GcAutoCompress;
				void scheduleGcAutoCompress(getAgentDir()).catch(error =>
					logger.warn("Background session compression failed to start", { error: String(error) }),
				);
			}
		};
		session.setScopedModelsRefresher(async () => {
			await rebuildScopedModels(session, parsedArgs, modelRegistry, settingsInstance);
		});
		watchScopedModelSettings(session, parsedArgs, modelRegistry, settingsInstance);

		// Only a resumed session can start with unsaved role edits to its preset.
		const modelPresetWarning = unsavedModelPresetWarning(session.settings);
		if (modelPresetWarning) notifs.push({ kind: "warn", message: modelPresetWarning });

		if (modelFallbackMessage) {
			notifs.push({ kind: "warn", message: modelFallbackMessage });
			// Non-interactive runs report a substitute model on stderr; a run with no model reports below.
			if (!isInteractive && session.model) writeStartupWarning(modelFallbackMessage);
		}

		const modelRegistryError = modelRegistry.getError();
		for (const warning of modelRegistry.drainConfigWarnings()) startupWarning(warning);
		if (modelRegistryError) notifs.push({ kind: "error", message: modelRegistryError.message });

		if (!isInteractive && !session.model) {
			if (modelRegistryError) process.stderr.write(`${chalk.red(modelRegistryError.message)}\n\n`);
			process.stderr.write(`${chalk.red(modelFallbackMessage || "No models available.")}\n`);
			const availableModels = modelRegistry.getAvailable();
			if (parsedArgs.model && availableModels.length > 0) {
				// Credentials work; the selector failed. A provider-qualified request's message already names
				// that provider's near ids, so suggest across providers only for bare ones.
				const slashIndex = parsedArgs.model.indexOf("/");
				const namedProvider = slashIndex === -1 ? undefined : parsedArgs.model.slice(0, slashIndex).toLowerCase();
				const qualified =
					Boolean(parsedArgs.provider) ||
					(namedProvider !== undefined &&
						modelRegistry.getAll().some(model => model.provider.toLowerCase() === namedProvider));
				const suggestions = qualified
					? []
					: fuzzyFilter(
							availableModels.map(model => `${model.provider}/${model.id}`),
							parsedArgs.model,
							selector => selector,
						).slice(0, 5);
				if (suggestions.length > 0) {
					process.stderr.write(`${chalk.yellow("\nDid you mean:")}\n`);
					for (const selector of suggestions) process.stderr.write(`  ${selector}\n`);
				}
				process.stderr.write(
					`\nRun \`${APP_NAME} models find <pattern>\` to search, or \`${APP_NAME} models\` to list all.\n`,
				);
				process.exit(1);
			}
			process.stderr.write(`${chalk.yellow("\nSet an API key environment variable:")}\n`);
			process.stderr.write("  ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, etc.\n");
			process.stderr.write(`${chalk.yellow(`\nOr create ${ModelsConfigFile.path()}`)}\n`);
			process.exit(1);
		}

		if (isRpcMode(mode) || isInteractive) {
			// Long-lived hosts apply on-disk config edits live (no-op unless this is the persisting global instance).
			settingsInstance.startWatching();
			postmortem.register("settings-file-watcher", () => settingsInstance.stopWatching(), { exitOnly: true });
		}

		if (isRpcMode(mode)) {
			const { runRpcMode } = await import("./modes/rpc/rpc-mode");
			stopStartupWatchdog();
			logger.endTiming();
			await runRpcMode(session, {
				setToolUIContext: mode === "rpc-ui" ? setToolUIContext : undefined,
				headless: parsedArgs.noUi === true,
				subagentEventBus,
				mcpManager,
				input: rpcInput,
			});
		} else if (isInteractive) {
			const versionCheckPromise = checkForNewVersion(VERSION).catch(() => undefined);
			// Routed through the TUI: the startup capture owns the terminal, and the first paint would wipe stdout.
			notifs.push(
				buildModelScopeNotification(
					scopedModels,
					cfgStartupQuiet.get(settingsInstance) || !cfgStartupModelScopeNotice.get(settingsInstance),
				),
			);
			const pythonEvalWarning = await pythonEvalWarningPromise;
			if (pythonEvalWarning) notifs.push({ kind: "warn", message: pythonEvalWarning });

			if ($env.PI_TIMING) {
				logger.printTimings("interactive handoff, before TUI");
				if (logger.shouldExitAfterTimings()) process.exit(0);
			}
			const startupLease = takeStartupComposerLease();
			try {
				stopStartupWatchdog();
				logger.endTiming();
				await runInteractiveMode(
					session,
					VERSION,
					notifs,
					versionCheckPromise,
					initialArgs.messages,
					setToolUIContext,
					lspServers,
					mcpManager,
					// An auto-resume that failed to restore its model started fresh.
					Boolean(parsedArgs.continue || parsedArgs.resume || parsedArgs.fork || foreignSource),
					deps.forceSetupWizard === true,
					showStartupSplash,
					eventBus,
					subagentEventBus,
					initialMessage,
					initialImages,
					initialCommandStart,
					parsedArgs.join,
					startDeferredStartupWork,
					startupLease,
					initialArgs.goal,
					parsedArgs.restore
						? async () => {
								const { restoreSession } = await import("./task/restore");
								return restoreSession(session, { eventBus, subagentEventBus });
							}
						: undefined,
					modelFallbackMessage,
					initialAudios,
				);
			} finally {
				startupLease?.dispose();
			}
		} else {
			stopStartupWatchdog();
			// PI_TIMING prints the tree after the run; otherwise stop recording so subagents do not grow it.
			if (!$env.PI_TIMING) logger.endTiming();
			const { runPrintMode } = await import("./modes/print-mode");
			const exitCode = await runPrintMode(session, {
				mode,
				messages: initialArgs.messages,
				initialMessage,
				initialImages,
				initialAudios,
				initialCommandStart,
				printThoughts: initialArgs.printThoughts,
				planYolo: parsedArgs.planYolo,
				mcpManager,
				deadline: sessionOptions.deadline,
				outputSchema: sessionOptions.outputSchema,
				outputSchemaMode: sessionOptions.outputSchemaMode,
			});
			if ($env.PI_TIMING) logger.printTimings("print batch complete, including prompts");
			await disposeSessionQuietly(session);
			stopThemeWatcher();
			await postmortem.quit(exitCode);
		}
	} catch (error) {
		stopPendingStartupComposer();
		stopStartupWatchdog();
		throw error;
	}
}

export async function main(args: string[]): Promise<void> {
	registerLocalInferenceApi();
	const { runCli } = await import("./cli");
	await runCli(args.length === 0 ? ["launch"] : args);
}
