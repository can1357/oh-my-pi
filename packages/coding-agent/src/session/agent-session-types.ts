import type {
	Agent,
	AgentMessage,
	AgentTool,
	AgentToolContext,
	StreamFn,
	ThinkingLevel,
	ToolCallContext,
} from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	AudioContent,
	Context,
	ImageContent,
	Message,
	MessageAttribution,
	Model,
	OAuthAccountSummary,
	ServiceTierByFamily,
	SimpleStreamOptions,
	ToolChoice,
} from "@oh-my-pi/pi-ai";
import type { postmortem } from "@oh-my-pi/pi-utils";
import type { AdvisorConfig } from "../advisor/advisor-config-types";
import type { AsyncJob, AsyncJobDeliveryState, AsyncJobManager, AsyncJobManagerApi } from "../async";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { AgentDefinition } from "../task/types";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { SessionAccountPoolScope } from "../config/account-pools";
import type { ModelRegistry } from "../config/model-registry";
import type { PromptTemplate } from "../config/prompt-templates";
import type { Settings } from "../config/settings";
import type { ThinkingLevelCeiling } from "../thinking/levels";
import type { SkillsSettings } from "../extensibility/settings";
import type { CursorMcpResourceAdapter } from "../cursor";
import type { RawSseDebugBuffer } from "../debug/raw-sse-buffer";
import type { EvalPreludeDefinition } from "../eval/preludes";
import type { TtsrManager } from "../export/ttsr";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { ExtensionRunner, PreparedExtension } from "../extensibility/extensions";
import type { ExtensionReloadResult } from "../extensibility/extensions/runner";
import type { MCPLoadResult, MCPManagerApi } from "../mcp";
import type { CacheWarmer } from "./cache-warmer";
import type { SentImages } from "./sent-images";
import type { ContextUsage } from "../extensibility/extensions/types";
import type { MCPEvalNamespaceCatalog } from "../mcp/eval-namespaces";
import type { Skill, SkillWarning } from "../extensibility/skills";
import type { InheritedContext } from "./agent-session-handle";
import type { FileSlashCommand } from "../extensibility/slash-commands";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { SessionSecrets } from "../secrets/session-secrets";
import type { ImageDescriptions } from "../utils/image-vision-fallback";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import type { ShellStream } from "../tools/shell-steps";
import type { JobWidgetView } from "../tools/details/job-widget";
import type { RichText, RichTextPart, ShellTrace } from "@oh-my-pi/pi-wire";
import type { SystemPromptSources } from "./context-usage";
import type { ToolSession } from "../tools";
import type { ToolCommandState } from "../tools/tool-commands";
import type { CodexAutoRedeemCoordinator } from "./codex-auto-reset";
import type { PersistentThinking } from "./persistent-thinking";
import type { SettingsGatedToolDelta, SkillVisibilitySnapshot, SystemPromptRebuilder } from "./session-tools";
import type { ModelInstruction } from "./model-instructions";
import type { AdvisorToolFactory } from "./session-advisors";
import type { CostGateApi } from "./cost-gate";
import type { SessionManager } from "./session-manager";

/** Maximum time the interactive shutdown path waits for memory-backend writes (Mnemopi consolidation, Hindsight's last retain). */
export const SHUTDOWN_CONSOLIDATE_BUDGET_MS = 1_500;

/** Options controlling session disposal. */
export interface AgentSessionDisposeOptions {
	/** Bounds the shutdown memory writes: Mnemopi consolidation, Sharpshooter extraction and Hindsight's last retain. */
	mnemopiConsolidateTimeoutMs?: number;
	/**
	 * Deadline for the settle/drain wait before the terminal memory release
	 * (default 5s). The bounded-teardown paths (signal handlers, tests) may
	 * shorten it; late event handlers are still finalized after they settle.
	 */
	drainTimeoutMs?: number;
	/**
	 * Postmortem reason that triggered this dispose (signal/fatal teardown
	 * paths). When set, the persisted `session_exit` diagnostic records it
	 * instead of the generic `"dispose"` used for normal programmatic disposal
	 * (`/quit`, test teardown, subagent completion). A reason that ends the process
	 * under the turn (`EXIT`, also a subagent cut off by its owner's shutdown;
	 * `SIGTERM`/`SIGHUP` from the host, such as a terminal restarting; a fatal
	 * error) additionally records a turn still in flight as interrupted, so
	 * `omp --restore` goes on with it. `SIGINT` and `MANUAL` stop it, as a quit does.
	 */
	reason?: postmortem.Reason;
}

/** Listener notified when command metadata changes. */
export type CommandMetadataChangedListener = () => void | Promise<void>;
/** Public summary of an asynchronous job. */
export type AsyncJobSnapshotItem = Pick<
	AsyncJob,
	"id" | "type" | "status" | "label" | "intent" | "startTime" | "endTime" | "agentId" | "ownerId"
> & {
	/** Full command line of a job that runs a process; `label` is cut to 120 characters. */
	command?: string;
	/** One line on what the command does and when it ends, while widgets are on (`JobWidgetRegistry.caption`). */
	caption?: string;
	/**
	 * A running task job's latest completion self-estimate (0–100) from the subagent
	 * completion probe (`task.completionProbe`); absent until the first estimate and once settled.
	 */
	completionPercent?: number;
};

/** A background job a finishing subagent handed to its parent (see `AgentSession.handOffBashJobs`). */
export interface HandedOffJob {
	deadlineAt?: number;
	observeOnly?: boolean;
	id: string;
	/** The job's command, cut like {@link AsyncJobSnapshotItem.label}. */
	label: string;
}

/** One async job as a job inspector (the jobs sheet) shows it beyond its snapshot row. */
export interface AsyncJobInspection {
	/** Full command line of a job that runs a process. */
	command?: string;
	/** Directory that command started in. */
	cwd?: string;
	/** Live pids the job's command spawned. */
	pids: readonly number[];
	/** Exit status of a settled command. */
	exitCode?: number;
	/** Output tail while running; the final result or error text once settled. */
	output?: string;
	/** Milliseconds since the UNIX epoch the command last wrote its own output; undefined before it wrote. */
	outputModified?: number;
	/** Artifact holding the full output when `output` is cut. */
	artifactId?: string;
	/** The job's live widget (frozen once it settles). */
	widget?: JobWidgetView;
	/** The command's shell trace (`AsyncJobProcess.trace`): what of it runs now, ran and failed. */
	trace?: ShellTrace;
	/** Where the command's output goes besides `output`: its tapped pipes and redirected files, oldest first. */
	streams?: readonly ShellStream[];
}

/** Snapshot of running, recent, and pending-delivery asynchronous jobs. */
export interface AsyncJobSnapshot {
	running: AsyncJobSnapshotItem[];
	recent: AsyncJobSnapshotItem[];
	delivery: AsyncJobDeliveryState;
}

/** Jobs of an agent and every subagent below it, with the lineage that nests them (see `AgentSession.getAsyncJobTree`). */
export interface AsyncJobTree {
	running: AsyncJobSnapshotItem[];
	recent: AsyncJobSnapshotItem[];
	/** The agent the tree is for; its own jobs are the top level. */
	rootId?: string;
	/** Subagents owning listed jobs, with the ancestors linking them to the root. */
	agents: { id: string; parentId?: string }[];
}

/**
 * What a reload did to the head the model gets: nothing, tool changes sent after the cached prompt, or
 * a fold (the next request rewrites the cached prompt).
 */
export type HeadReload = "unchanged" | "carried" | "folded";

/** The outcome of {@link AgentSession.reloadAll}. */
export interface ReloadOutcome {
	head: HeadReload;
	/** Extensions and tools that did not load; each keeps its previous version when it had one. */
	errors: ExtensionReloadResult["errors"];
}

/** What a host adds to {@link AgentSession.reloadSources}: its own surfaces, never the sources themselves. */
export interface ReloadHost {
	/** Clears UI the previous extensions own, before the restarted ones start. */
	beforeExtensionStart?(): void;
	/** Reconnects the MCP servers the host manages. */
	reconnectMcpServers?(): Promise<void>;
	/** Shows the reloaded commands. */
	refreshCommands?(): Promise<void>;
}

export type { ShakeMode, ShakeResult } from "./compaction";

/**
 * Prewalk switches an active session one-way from its starting model to a
 * fast/cheap target after implementation begins.
 */
export interface Prewalk {
	target: Model;
	thinkingLevel?: ConfiguredThinkingLevel;
}

/**
 * PlanYolo starts in read-only plan mode, auto-approves the proposal, then
 * switches to a target model for implementation.
 */
export interface PlanYolo {
	target: Model;
	thinkingLevel?: ConfiguredThinkingLevel;
}

/** A request held back until its model's quota leaves the reserve (`retry.usageReservePolicy: wait`). */
export interface UsageWait {
	/** Provider whose quota is waited for. */
	provider: string;
	/** The window waited for, as the provider calls it (`5 Hour`), when it reports one. */
	window?: string;
	/** Quota left in that window, 0 to 100. */
	remainingPercent?: number;
	/** Nothing of the quota is left: only its reset, another account or model ends the wait, not `/usage continue`. */
	depleted: boolean;
	/** Epoch ms this quota should be back. */
	resetsAt: number;
	/** Epoch ms the agent should go on at the latest: this quota's reset, or that of a model it can move to when earlier. */
	resumesAt: number;
}

/** A {@link UsageWait} with what `/usage continue` has to release to end it. */
export interface HeldUsageWait extends UsageWait {
	/** The low windows that hold the request, as `provider/account/window`, each with its reset (epoch ms). */
	reserves: Record<string, number>;
}

/** Details shown when confirming a usage-reserve-triggered model fallback. */
export interface UsageFallbackConfirmation {
	from: string;
	to: string;
	remainingPercent: number | undefined;
}

/**
 * Confirms whether a reserve-triggered model fallback may proceed.
 *
 * Interactive callers use the confirmation details to present the pending
 * route change; aborting `signal` cancels that pending confirmation.
 */
export type UsageFallbackConfirmer = (confirmation: UsageFallbackConfirmation, signal: AbortSignal) => Promise<boolean>;

/** Identifies a retry fallback chain already entered during startup model resolution. */
export interface InitialRetryFallbackState {
	/** Chain key that produced this fallback: a model role or a selector. */
	role: string;
	/** Configured primary selector retained for restoration when it becomes available. */
	originalSelector: string;
	/** Thinking selector configured for the unavailable primary. */
	originalThinkingLevel: ConfiguredThinkingLevel | undefined;
	/** Prevent automatic restoration of an explicitly pinned fallback. */
	pinned?: boolean;
	/** Only for usage fallbacks: earliest reported reset in epoch ms, shown to the user, or null when none was reported. */
	usageResetAt?: number | null;
}

/** Dependencies and initial state used to construct an AgentSession. */
export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	/**
	 * Live extension-root policy inherited from the owning session. Subagents use
	 * this provider so explicit roots, discovery mode, configured roots, and
	 * provenance survive recursive task discovery.
	 */
	extensionRoots?: () => EffectiveExtensionRoots;
	/**
	 * Parent-imported extension factories rebound to this session's own
	 * ExtensionAPI. Forwarded by session forks (e.g. `/tan`) so the child
	 * re-registers the parent's runtime providers before the SDK's
	 * `syncExtensionSources` prune runs against the shared model registry.
	 */
	preparedExtensions?: readonly PreparedExtension[];
	/**
	 * Source paths of the parent's loaded extensions. Forwarded alongside
	 * {@link preparedExtensions} as the fallback the child rebinds from when a
	 * parent construction path produced no prepared factories (mirrors the task
	 * subagent forward) — keeps the child from building an empty extension set.
	 */
	extensionPaths?: readonly string[];
	/** Raw SDK `additionalExtensionPaths`; used when no inherited root provider exists. */
	additionalExtensionPaths?: readonly string[];
	/** Mirror of `disableExtensionDiscovery`; used when no inherited root provider exists. */
	disableExtensionDiscovery?: boolean;
	/** Cost gate of the session tree; refuses this session's model requests at `session.maxCost`. */
	costGate?: CostGateApi;
	/** Whether the session spawn policy permits the read-only `scout` subagent. Defaults to true. */
	scoutAllowedBySpawnPolicy?: boolean;
	/** Whether the caller explicitly requested yolo/auto-approve behavior for this session. */
	autoApprove?: boolean;
	/** User-authorized model agents inherited from the parent session for nested delegation. */
	inheritedSessionAgents?: readonly AgentDefinition[];
	/** Models to cycle through with Ctrl+P (from --models flag). */
	scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	/** Whether the cycle scope is derived from enabledModels rather than supplied explicitly. */
	scopedModelsFromSettings?: boolean;
	/** Initial session thinking selector. */
	thinkingLevel?: ConfiguredThinkingLevel;
	/** `--model` (or an SDK `model`/`modelPattern`): the model a fresh transcript starts on with `modelRoleStorage: session`. */
	launchModel?: Model;
	/** `--preset`: the preset a fresh transcript starts on with `modelRoleStorage: session`, over `modelPreset`. */
	launchModelPreset?: string;
	/** `--thinking` (or an SDK `thinkingLevel`): the selector a fresh transcript starts at with `modelRoleStorage: session`. */
	launchThinkingLevel?: ConfiguredThinkingLevel;
	/** Hard ceiling on the session's thinking effort (e.g. a task spawn's `task.maxEffort`-capped hint); every later change, including retry-fallback recovery, is re-clamped to it. */
	thinkingLevelCeiling?: ThinkingLevelCeiling;
	/** Validate a candidate for a model change against the session's dispatch restrictions. */
	assertDispatchModel?: (model: Model) => void;
	/**
	 * Disable retry fallback, context promotion and usage-aware fallback: the turn retries on, or fails
	 * with, its own model instead. Startup model selection, and the return to the primary after a
	 * startup fallback, are not affected.
	 */
	disableModelFallback?: boolean;
	/** Retry chain ownership when startup selected one of its fallback entries. */
	initialRetryFallback?: InitialRetryFallbackState;
	/** Skip retry.fallbackChains validation at construction; the host calls `validateRetryFallbackChains()` later. */
	deferRetryFallbackValidation?: boolean;
	/**
	 * Override for the unexpected-stop judge verdict budget. Test seam so the
	 * slow-verdict boundary runs in milliseconds; production never sets it.
	 */
	unexpectedStopJudgeTimeoutMs?: number;
	/** Prewalk from the starting model to a fast/cheap target after implementation begins. */
	prewalk?: Prewalk;
	/** Keep `prewalk.auto` away from this session until `/new` (`--no-prewalk`). */
	suppressAutoPrewalk?: boolean;
	/**
	 * Created to run an assignment its owner prompts once setup finishes (task executor spawns).
	 * Until the first prompt, IRC messages never wake a turn the assignment would miss; see
	 * `AgentSession.#wakeForIrc`.
	 */
	awaitingAssignment?: boolean;
	/** Force read-only plan mode at start, auto-approve, then switch to the target. */
	planYolo?: PlanYolo;
	/** Initial per-family service tiers for the live session. */
	serviceTierByFamily?: ServiceTierByFamily;
	/** Prompt templates for expansion. */
	promptTemplates?: PromptTemplate[];
	/** File-based slash commands for expansion. */
	slashCommands?: FileSlashCommand[];
	/** Extension runner created with wrapped tools. */
	extensionRunner?: ExtensionRunner;
	/**
	 * Prompt-cache warmer owned by the main agent loop. The session arms it per
	 * main-loop request, settles it when the agent run finishes, and invalidates
	 * it when the context changes; side-channel requests never arm it.
	 */
	cacheWarmer?: CacheWarmer;
	/** Returns the current enabled eval prelude definitions. */
	getEvalPreludes?: () => readonly EvalPreludeDefinition[];
	/** Tool bridge context used by user-initiated Python cells to project enabled eval preludes. */
	evalToolSession?: ToolSession;
	/** Loaded skills already discovered by the SDK. */
	skills?: Skill[];
	/**
	 * Whether this session republishes its skills as the process-wide list; false for a session that binds no process
	 * state, which never publishes it. Default: true.
	 */
	publishesSkills?: boolean;
	/**
	 * On warm revival, restore live hides and hold the committed prompt's hides until the first primary call.
	 * Undefined means both sets start empty with no held visibility; a warm revival passes an empty snapshot instead.
	 */
	initialSkillVisibility?: SkillVisibilitySnapshot;
	/** The rules and context files this session hands its subagents, and how it takes its own parent's on a reload. */
	inheritance?: {
		current(): InheritedContext;
		/** Takes over what applies here; returns the skills to use from now on, if those were handed down. */
		adopt(parent: InheritedContext): Skill[] | undefined;
	};
	/** Skills named by explicit `skillPaths`; a reload keeps them alongside what it rediscovers. */
	explicitSkills?: Skill[];
	/** MCP eval namespace hints; {@link AgentSession.startHintCompression} starts them. */
	mcpNamespaces?: MCPEvalNamespaceCatalog;
	/** Skill loading warnings already captured by the SDK. */
	skillWarnings?: SkillWarning[];
	/** Whether runtime reloads may rediscover disk-backed skills. */
	skillsReloadable?: boolean;
	/** Custom TypeScript slash commands. */
	customCommands?: LoadedCustomCommand[];
	skillsSettings?: SkillsSettings;
	/** Tools are exactly the explicit list (`restrictToolNames` session option); goal and plan mode are unavailable. */
	restrictToolNames?: boolean;
	/** A restricted session admits its bound extensions' tools (`allowRestrictedExtensionTools` session option). */
	allowRestrictedExtensionTools?: boolean;
	/** Whether this session may start memory backends. Defaults to true. */
	memoryEnabled?: boolean;
	/** Agent directory used when changing memory backends in a live session. */
	memoryAgentDir?: string;
	/** Recursion depth used to suppress live backend replacement in subagents. */
	memoryTaskDepth?: number;
	/** Creates built-in memory tools for the current backend. */
	createMemoryTools?: () => Promise<AgentTool[]>;
	/** Creates the private `think` scratchpad tool for runtime setting changes. */
	createThinkTool?: () => Promise<AgentTool | null>;
	/** Creates the native `video_read` tool when a model switch lands on a model that supports it. */
	createVideoReadTool?: () => Promise<AgentTool | null>;
	/** Model registry for API key resolution and model discovery. */
	modelRegistry: ModelRegistry;
	/**
	 * Whether `switchSession` may open a session whose saved models cannot be
	 * restored, keeping the current model and warning, instead of throwing
	 * `Could not restore model <provider/id>`. `retry.modelFallback: false`
	 * still forbids it. `createAgentSession` sets this from `hasUI` and its
	 * `allowSessionModelFallback` option. Default: false.
	 */
	allowSessionModelFallback?: boolean;
	/**
	 * `false` when the extension UI context cannot reach a human: ACP installs one
	 * for every client, but without form elicitation its prompts resolve empty.
	 * Saved-reset consent then takes its no-prompt-UI path. `createAgentSession`
	 * passes its `interactivePrompts` option. Default: true.
	 */
	interactivePrompts?: boolean;
	/** Whether the startup model may be replaced by refreshed same-selector registry metadata. */
	rebindModelAfterDiscovery?: boolean;
	/** Tool registry for LSP and settings. */
	toolRegistry?: Map<string, AgentTool>;
	/** Creates tools registered only while vibe mode is active. */
	createVibeTools?: () => AgentTool[];
	/** Names whose current registry entry is the built-in implementation. */
	builtInToolNames?: Iterable<string>;
	/**
	 * Whether a native built-in of this name survives behind a same-name
	 * extension override; the tool-command transport needs one to run commands.
	 */
	hasNativeTool?: (name: string) => boolean;
	/** MCP names whose initial registry entries came from the manager snapshot. */
	mcpManagerToolNames?: Iterable<string>;
	/** Reconcile browser MCP connections after browser prelude availability changes. */
	reconcileBrowserMcpFilter?: (enabled: boolean) => Promise<CustomTool[]>;
	/** Updates tool-session predicates from the live active tool set. */
	setActiveToolNames?: (names: Iterable<string>) => void;
	/** Registers the hidden `goal` tool when goal mode is enabled at runtime. */
	ensureGoalRegistered?: () => Promise<boolean>;
	/** Re-resolves settings-gated tools against live settings; driven by `SessionTools.reconcileBuiltinTools`. */
	reconcileSettingsGatedTools?: (isBuiltIn: (name: string) => boolean) => Promise<SettingsGatedToolDelta>;
	/** Current session pre-LLM message transform pipeline. */
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => AgentMessage[] | Promise<AgentMessage[]>;
	/** Persistent controls: projected onto main turns by `prepareConversationRequest`, replayed by side turns and native compaction. */
	persistentThinking?: PersistentThinking;
	/** Provider request transform applied after message conversion. */
	transformProviderContext?: (context: Context, model: Model, signal?: AbortSignal) => Context | Promise<Context>;
	/** What the main loop's {@link transformProviderContext} did with images; its evictions are saved with each reply. */
	sentImages?: SentImages;
	/**
	 * Builds one advisor's provider request transform. Each advisor is its own
	 * conversation, so it gets its own transform state (the date/cwd reminder, sent images).
	 * Without it, advisors share {@link transformProviderContext}.
	 */
	createAdvisorTransformProviderContext?: () => (
		context: Context,
		model: Model,
		signal?: AbortSignal,
	) => Context | Promise<Context>;
	/**
	 * Descriptions of input images for text-only models, shared with {@link transformProviderContext}. Summaries
	 * and advisor transcripts, which carry history as text, use them for a summary or advisor model that cannot
	 * see images.
	 */
	imageDescriptions?: ImageDescriptions;
	/** Stream wrapper for side-channel requests. */
	sideStreamFn?: StreamFn;
	/** Stream wrapper for advisor requests. */
	advisorStreamFn?: StreamFn;
	/** Shared saved-reset coordinator; defaults process-wide so concurrent Codex/Claude sessions cannot double-spend. Inject a fresh one in tests. */
	codexResetCoordinator?: CodexAutoRedeemCoordinator;
	/** Provider payload hook used by the active session request path. */
	onPayload?: SimpleStreamOptions["onPayload"];
	/** Provider response hook used by the active session request path. */
	onResponse?: SimpleStreamOptions["onResponse"];
	/** Raw SSE hook used by the active session request path. */
	onSseEvent?: SimpleStreamOptions["onSseEvent"];
	/** Per-session raw SSE diagnostic buffer. */
	rawSseDebugBuffer?: RawSseDebugBuffer;
	/** Current session message-to-LLM conversion pipeline, for the destination receiving the request. */
	convertToLlm?: (messages: AgentMessage[], model: Model | undefined) => Message[] | Promise<Message[]>;
	/** System prompt builder that can consider tool availability. */
	rebuildSystemPrompt?: SystemPromptRebuilder;
	/** `model-instructions/*.md` text the prompt carries while `model` is active. */
	modelInstructions?: (model: Model) => readonly ModelInstruction[];
	/** Sources of the initial base prompt, as returned by `buildSystemPrompt`. */
	systemPromptSources?: SystemPromptSources;
	/** Tools mounted as bash commands, for `/tools` display. */
	getToolCommandEntries?: () => Array<{ name: string; summary: string }>;
	/** Tool command presentation state backed by the canonical tool map. */
	toolCommands?: ToolCommandState;
	/** Names pinned top-level during runtime repartitioning. */
	presentationPinnedToolNames?: ReadonlySet<string>;
	/** Whether enabled MCP tools present as eval namespaces (`mcp.evalNamespaces`); read at every apply. */
	bindsMcpToEval?: () => boolean;
	/** Live `mcp.namespaceThreshold`: MCP servers with more tools present as one namespace (0 disables). */
	mcpNamespaceThreshold?: () => number;
	/** MCP tools of the initial slate presented as eval namespace methods. */
	evalBoundToolNames?: Iterable<string>;
	/** Accessor for live MCP server instructions. */
	getMcpServerInstructions?: () => Map<string, string> | undefined;
	/** Installs a host-owned MCP instructions source; see {@link AgentSession.setMcpServerInstructionsSource}. */
	setMcpServerInstructionsSource?: (source: (() => Map<string, string> | undefined) | undefined) => void;
	/** Installs or clears a host-owned MCP manager; see {@link AgentSession.setHostMcpManager}. */
	setHostMcpManager?: (manager: MCPManagerApi | undefined) => void;
	/** Time-traveling stream-rule manager. */
	ttsrManager?: TtsrManager;
	/** Secret obfuscator for provider and edit content. */
	obfuscator?: SecretObfuscator;
	/** Registry and vault lifecycle shared with the SDK's provider and tool boundaries. */
	secrets?: SessionSecrets;
	/** Logical owner for retained eval kernels created by this session. */
	evalKernelOwnerId?: string;
	/** Async job manager owned and disposed by this session. */
	ownedAsyncJobManager?: AsyncJobManager;
	/** Async job manager visible to this session. */
	asyncJobManager?: AsyncJobManagerApi;
	/** Registry identity used for IRC routing. */
	agentId?: string;
	/** Whether this is a top-level or subagent session. */
	agentKind?: "main" | "sub";
	/** Registry whose awaits table records this agent blocked on the user while a dialog waits for their answer. */
	agentRegistry?: AgentRegistryApi;
	/** Provider-facing session ID override. */
	providerSessionId?: string;
	/** OAuth account pools enforced on the session's key lookups; the session lifts them on dispose. */
	accountPoolScope?: SessionAccountPoolScope;
	/** Whether the provider prompt-cache key was explicit or fork-inherited. */
	providerPromptCacheKeySource?: "explicit" | "fork";
	/** Builds each advisor's own tool slate against a tool session no other advisor shares. */
	advisorTools?: AdvisorToolFactory;
	/**
	 * Builds the tool slate of a side turn that may read (`EphemeralTurnOptions.readTools`), on its own tool
	 * session and under its own agent identity, so main's tool state and attribution stay untouched.
	 */
	sideTools?: AdvisorToolFactory;
	/** Builds the Tern command tool of a side turn (`readTools.tern`); undefined outside a Tern pane. */
	sideTernTool?: (actions: boolean) => AgentTool | undefined;
	/** The execute-time context (approval mode and policies) for side-turn tools; see `advisorGetToolContext`. */
	sideGetToolContext?: (toolCall?: ToolCallContext) => AgentToolContext | undefined;
	/**
	 * The execute-time context for the advisor's loop and bridge tools.
	 *
	 * `ExtensionToolWrapper` reads `tools.approvalMode`, per-tool
	 * `tools.approval.<tool>` policies and `autoApprove` only from this context;
	 * with none it fails closed to `always-ask` with empty policies (no user
	 * grant), so a bridge tool that needs a prompt cannot run unattended.
	 */
	advisorGetToolContext?: (toolCall?: ToolCallContext) => AgentToolContext | undefined;
	/**
	 * The live MCP connections the advisor's Cursor resource frames answer from.
	 *
	 * Advisors share the session's connections and may be granted tools from
	 * those same servers; without this their `list_mcp_resources` reports an
	 * empty catalog and every `read_mcp_resource` a `not_found`.
	 */
	advisorMcpResources?: CursorMcpResourceAdapter;
	/** Preloaded watchdog prompt content for the advisor. */
	advisorWatchdogPrompt?: string;
	/** Shared advisor instructions loaded from WATCHDOG.yml. */
	advisorSharedInstructions?: string;
	/** Shared non-blocker budget from top-level WATCHDOG.yml maxNotesPerUpdate. */
	advisorSharedMaxNotesPerUpdate?: number;
	/** Project context rendered for advisor sessions. */
	advisorContextPrompt?: string;
	/** Memory backend developer instructions rendered for advisor sessions. */
	advisorMemoryPrompt?: string;
	/** Advisors discovered from WATCHDOG.yml. */
	advisorConfigs?: AdvisorConfig[];
	/** Config problems collected during WATCHDOG.yml discovery. */
	advisorConfigWarnings?: string[];
	/** User configuration directory used to rediscover the advisor roster. */
	advisorConfigDir?: string;
	/** Disconnect the MCP manager owned by this session during disposal. */
	disconnectOwnedMcpManager?: () => Promise<void>;
	/**
	 * Reconnect the MCP manager owned by this session against the session's current cwd and
	 * rebind its tools; serialized. Resolves `undefined` once the session is disposed. Absent
	 * when the session borrows or disables MCP.
	 */
	reloadOwnedMcpServers?: () => Promise<MCPLoadResult | undefined>;
	/** System prompt used by automatic session-title generation. */
	titleSystemPrompt?: string;
	/** A one-shot print host cannot carry speculative summaries across invocations. */
	printMode?: boolean;
	/**
	 * Name the unnamed session from the operator's messages, once each reply
	 * begins (see `title.generator`). Only the interactive TUI sets this; print,
	 * RPC, ACP, SDK and subagent sessions stay unnamed. Default: false.
	 */
	autoTitle?: boolean;
	/**
	 * The host shows the main session's title (the TUI, RPC and ACP clients), so a
	 * todo replan may name an untitled session. `autoTitle` implies it. Default: false.
	 */
	showsTitle?: boolean;
}

/** Options for AgentSession.prompt(). */
export interface PromptOptions {
	/** The submitted document. The string input is only its routing projection. */
	richText?: readonly RichTextPart[];
	/** Original submission time when the host has already displayed the prompt. */
	submittedAt?: number;
	/**
	 * What the user typed when the caller already rewrote it (e.g. a builtin `/goal` that returned its
	 * objective). Queued-message removal and promotion match it (default: `text`).
	 */
	typedText?: string;
	/** Whether to expand file-based prompt templates (default: true). */
	expandPromptTemplates?: boolean;
	/**
	 * Whether a leading `/` may run an extension or custom TypeScript command
	 * locally instead of prompting the agent (default: true). Headless task
	 * drivers disable it so an assignment is always delivered to the model.
	 */
	runCommands?: boolean;
	/**
	 * Reject with `PromptDroppedError` when `prompt()` or `promptCustomMessage()`
	 * drops the prompt before reaching the agent (default: false).
	 */
	throwOnDrop?: boolean;
	/** Image attachments. */
	images?: ImageContent[];
	/** Audio recording attachments. */
	audios?: AudioContent[];
	/** Queue behavior while streaming. `"aside"` is non-interrupting — it does not steer/follow-up
	 *  an in-flight tool batch, injecting at the next step boundary instead (see
	 *  AgentSession.sendUserMessage's `deliverAs: "aside"`). */
	streamingBehavior?: "steer" | "followUp" | "aside";
	/** Optional tool choice override for the next LLM call. */
	toolChoice?: ToolChoice;
	/** Send as a developer/system message instead of user. */
	synthetic?: boolean;
	/** Whether this prompt is a deliberate user action. */
	userInitiated?: boolean;
	/** Explicit billing/initiator attribution. */
	attribution?: MessageAttribution;
	/** Skip pre-send compaction checks for this prompt. */
	skipCompactionCheck?: boolean;
	/** Delegator's open-endedness description (task tool `solutionSpace`); replaces the prompt as `auto` thinking classification input. */
	solutionSpace?: string;
	/**
	 * Called synchronously once this prompt is admitted: idle, at the start of
	 * #promptWithMessage's own turn setup (before preflight, image
	 * normalization, or provider dispatch); while streaming, once the message
	 * is pushed onto its steer/follow-up/aside queue (after image
	 * normalization and vision-description preprocessing for that prompt); or
	 * is routed to an extension command, before its handler runs. Admission is
	 * not proof that a model call will occur. A prompt dropped, cancelled, or
	 * failed before admission still only settles through the returned promise.
	 */
	onPromptAdmitted?: () => void;
	/**
	 * Called synchronously, just before {@link onPromptAdmitted}, when this prompt reaches the agent: it starts
	 * its own turn or is pushed onto a steer/follow-up/aside queue. Unlike {@link onPromptAdmitted}, never called
	 * for a prompt that an extension, custom or subagent command handles locally.
	 */
	onPromptReachedAgent?: () => void;
	/**
	 * Called synchronously when this prompt is pushed onto the steer or
	 * follow-up queue, just before {@link onPromptAdmitted}, with the messages it
	 * pushed (its hidden companions, then the prompt), so a caller can tell them
	 * from other queued work. Not called when the prompt starts its own turn or
	 * is queued as an aside.
	 */
	onPromptQueued?: (queued: readonly AgentMessage[]) => void;
	/**
	 * Text prompts that must run after this one, in order. The session holds them off the
	 * queue until this prompt reaches the agent (its run goes live, it lands on a queue, or an
	 * extension or custom command finishes handling it), then queues them right behind it, so
	 * no drain or other run can deliver them first. If this prompt never gets there (dropped,
	 * refused, its setup throws, or its extension command fails), they are reported with it in
	 * {@link DroppedPrompt.followUps}. An extension command among them rejects the whole
	 * prompt before anything is sent.
	 */
	followUps?: readonly PromptFollowUp[];
}

/** Options of `promptCustomMessage()`. */
export type CustomPromptOptions = Pick<
	PromptOptions,
	"streamingBehavior" | "toolChoice" | "onPromptAdmitted" | "onPromptQueued" | "followUps" | "throwOnDrop"
> & {
	/** What the user typed, when the message rewrites it: magic keywords apply from this text. */
	keywordSource?: string;
	queueChipText?: string;
	queueOnly?: boolean;
};

/** Payload for {@link AgentSession.setPromptDropped}: a user prompt cancelled
 *  before it reached the agent (an abort or usage preflight denial raced turn
 *  setup), so it was never persisted to the session. A prompt carrying
 *  {@link PromptOptions.followUps} is also reported when its setup throws or the
 *  extension command it ran fails, so the follow-ups are never lost with it. */
export interface DroppedPrompt {
	/** Original structured draft, when supplied. */
	richText?: readonly RichTextPart[];
	/** The prompt exactly as typed, before template/command expansion. */
	text: string;
	/** Image attachments submitted with the prompt. */
	images?: ImageContent[];
	/** Audio attachments submitted with the prompt. */
	audios?: AudioContent[];
	/** Why the session refused it (e.g. the cost cap), for hosts to show beside the restored text; absent for an abort. */
	reason?: string;
	/** {@link PromptOptions.followUps} that were never sent, in order. */
	followUps?: PromptFollowUp[];
}

/** One queued list item: plain SDK input or a complete structured composer draft. */
export type PromptFollowUp =
	| string
	| { text: string; richText: readonly RichTextPart[]; images?: ImageContent[]; audios?: AudioContent[] };

/** Options for AgentSession.followUp(). */
export interface FollowUpOptions {
	/** Structured prompt brought back to the editor on dequeue. */
	richText?: readonly RichTextPart[];
	/** Audio recording attachments. */
	audios?: AudioContent[];
	/** Enqueue as a hidden developer message instead of a user follow-up. */
	synthetic?: boolean;
	/** Whether to expand file-based prompt templates (default: true). */
	expandPromptTemplates?: boolean;
	/** Explicit billing/initiator attribution. */
	attribution?: MessageAttribution;
	/** Called synchronously with the messages pushed onto the follow-up queue. See {@link PromptOptions.onPromptQueued}. */
	onPromptQueued?: PromptOptions["onPromptQueued"];
}

/** Options for AgentSession.steer(). */
export interface SteerOptions {
	/** Structured prompt brought back to the editor on dequeue. */
	richText?: readonly RichTextPart[];
	/** Audio recording attachments. */
	audios?: AudioContent[];
	/** Explicit billing/initiator attribution. */
	attribution?: MessageAttribution;
	/** Called synchronously with the messages pushed onto the steering queue. See {@link PromptOptions.onPromptQueued}. */
	onPromptQueued?: PromptOptions["onPromptQueued"];
}

/** Options for AgentSession.sendUserMessage(). */
export interface SendUserMessageOptions {
	/** Queue behavior; omitted starts a turn when idle and steers while streaming. */
	deliverAs?: "steer" | "followUp" | "aside";
	/** Explicit billing/initiator attribution. */
	attribution?: MessageAttribution;
}

/** Result from cycleModel(). */
export interface ModelCycleResult {
	model: Model;
	thinkingLevel: ThinkingLevel | undefined;
	/** Whether cycling through scoped models or all available models. */
	isScoped: boolean;
}

/** Result from cycleRoleModels(). */
export interface RoleModelCycleResult {
	model: Model;
	thinkingLevel: ThinkingLevel | undefined;
	role: string;
}

import type { ResolvedRoleModel } from "../modes/view-model/overlays/model-picker";
export type { ResolvedRoleModel } from "../modes/view-model/overlays/model-picker";
import type { AiuTotals } from "./aiu-billing";

/** Resolvable role models and the currently active index. */
export interface RoleModelCycle {
	models: ResolvedRoleModel[];
	currentIndex: number;
}

/** Token breakdown for the current provider context. */
export interface ContextUsageBreakdown {
	contextWindow: number;
	anchored: boolean;
	/** The reply whose billed usage `usedTokens` rests on, also through an in-flight snapshot; absent for a local count. */
	anchor?: AssistantMessage;
	usedTokens: number;
	systemPromptTokens: number;
	systemToolsTokens: number;
	systemContextTokens: number;
	instructionFilesTokens: number;
	skillsTokens: number;
	messagesTokens: number;
}

/** Session statistics for the `/session` command. */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		reasoning: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	premiumRequests: number;
	cost: number;
	credits?: {
		cost: number;
		committedCost: number;
		acuCost: number;
	};
	/** Calls whose provider reported no token counts (`Usage.tokensMissing`): `tokens` and `cost` undercount them. */
	tokensMissingCalls?: number;
	/** Server-reported AI credits of the session and its subagent tree; absent until a call reported or missed one. */
	aiu?: AiuTotals;
	/** Concrete provider-routed model ids with finalized turn counts. */
	routedModels?: Record<string, number>;
	/** Failed edits by the engine's `errorKind`. */
	editRejections?: Record<string, number>;
	contextUsage?: ContextUsage;
}

/** Stored OAuth accounts available to the current model provider. */
export interface SessionOAuthAccountList {
	provider: string;
	accounts: OAuthAccountSummary[];
}

/** IDs for a newly created session and the session it replaced. */
export interface FreshSessionResult {
	previousSessionId: string;
	sessionId: string;
	closedProviderSessions: number;
}

/** Outcome of an in-place `/clear` conversation-context reset. */
export interface ResetSessionContextResult {
	/** Number of live messages dropped from the model's context. */
	droppedCount: number;
}

/** Queued user content restored to the editor. */
export type RestoredQueuedMessage = {
	text: string;
	richText?: RichText;
	images?: ImageContent[];
	audios?: AudioContent[];
};

/** Queue labels for legacy RPC consumers and exact documents for the editor and dock. */
export interface QueueSnapshot {
	steering: readonly string[];
	followUp: readonly string[];
	liveSteered: number;
	richText?: { steering: readonly RichText[]; followUp: readonly RichText[] };
}

/** A queued message the dequeue key took back, tagged with the queue it left so the editor can restore its delivery. */
export type DequeuedMessage = RestoredQueuedMessage & { queue: "steering" | "followUp" };

/** Options for the same ephemeral side turn used by /btw. */
export interface EphemeralTurnOptions {
	promptText: string;
	/** Images sent with `promptText`, normalized for the model like a prompt's attachments. */
	promptImages?: ImageContent[];
	/** Detached prior side-turn messages to prepend to this request. They are copied and never appended to the session history. */
	history?: readonly Message[];
	/** Opaque provider-lineage key for a series of related side turns. Rotate it after cancellation or failure before retrying. */
	conversationKey?: string;
	/** Omit tool definitions and request no tool calls. Rejects before inference on transports with mandatory native tools (Cursor). Without `readTools`, tool calls are never executed, even when this option is omitted. */
	tools?: false;
	/**
	 * Built-in tools the turn may run, for up to `maxRounds` rounds of calls (absent: until the model stops
	 * calling them or the turn is aborted); each round sends the context
	 * again. They run from a fresh tool session (the advisor tool factory), so main's tool state (hashline
	 * snapshots, read counts) is untouched; a call to any other tool, or one whose approval tier is above
	 * `read`, is refused. Absent, or with no factory: no tool runs. Not with `tools: false`.
	 * `tern` adds allowlisted Tern commands when omp runs in a Tern pane and main has `bash`: `look` those
	 * that only read, `actions` also those that open blocks.
	 */
	readTools?: { names: readonly string[]; maxRounds?: number; tern?: "look" | "actions" };
	/** Optional positive safe-integer output-token cap. Transports that omit or overwrite caller output limits reject this option before inference. On budget-thinking models a cap disables optional thinking (models that require it reject the cap). */
	maxTokens?: number;
	/** Run at the model's lowest effort where the provider carries the change as a per-message control that keeps the prompt cache (Anthropic per-message effort, OpenAI `configuration_update`) and the session thinks. Elsewhere the session's reasoning applies, since changing request-level reasoning forfeits the cache. */
	minimizeEffort?: boolean;
	/** Positive safe-integer UTF-8 byte cap. Reject before inference when the serialized post-transform, secret-obfuscated provider context exceeds it. Measured before `before_provider_request` hooks; payload replacements are not re-measured. */
	maxContextBytes?: number;
	/** Awaited in order; a delivery failure rejects the side turn and aborts the request. */
	onTextDelta?: (delta: string) => void | Promise<void>;
	/** Thinking as it streams, a blank line between blocks. Awaited like `onTextDelta`. */
	onThinkingDelta?: (delta: string) => void | Promise<void>;
	/**
	 * Receives the provider's message for every side turn it billed, as soon as the
	 * provider settles it (including an error event that never returns a reply), so
	 * off-transcript callers can journal the spend. A throw is logged, never surfaced.
	 */
	onUsage?: (message: AssistantMessage) => void;
	/**
	 * Names the turn in the session journal (`recap`, `btw`). When set and no
	 * `onUsage` is given, every billed attempt is written as a `model_usage` entry
	 * with its reply; the prompt is left out, since the turn reads the conversation.
	 */
	purpose?: string;
	signal?: AbortSignal;
	dedupeReply?: boolean;
	/** UTF-8 byte cap of the deduped reply (default 4 KiB); `Infinity` keeps a long answer whole. */
	replyMaxBytes?: number;
}

/** A side-turn response that is not appended to session history. */
export interface EphemeralTurnResult {
	replyText: string;
	assistantMessage: AssistantMessage;
	/**
	 * What the turn added after its prompt, in order: each tool round's call and results (`readTools`), then the
	 * final reply without tool calls. Replayed as `history` (after the prompt), a later side turn sees what this
	 * one looked up, not only what it answered.
	 */
	messages: Message[];
}
