import { AsyncLocalStorage } from "node:async_hooks";
import {
	type Agent,
	type AgentMessage,
	type AgentTool,
	type AgentToolContext,
	sameToolSchemas,
	systemPromptHash,
	type WireTools,
	wireModelKey,
	wireToolsHash,
} from "@oh-my-pi/pi-agent-core";
import { type Model, type Tool, toolWireSchema } from "@oh-my-pi/pi-ai";
import {
	isRecord,
	logger,
	prompt,
	stringProperty,
	structuredCloneJSON,
	untilAborted,
	VERSION,
} from "@oh-my-pi/pi-utils";
import { reset as resetCapabilities } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString } from "../config/model-resolver";
import { cfgJudgmentAttemptTimeoutMs } from "../config/model-settings";
import { combine } from "../config/registry";
import type { Settings } from "../config/settings";
import { cfgSecretsEnabled } from "../secrets/settings";
import type { CustomTool, CustomToolContext } from "../extensibility/custom-tools/types";
import { clearPluginRootsAndCaches } from "../discovery/helpers";
import { CustomToolAdapter } from "../extensibility/custom-tools/wrapper";
import type {
	ExtensionRunner,
	SourceInfo,
	ToolApprovalRequestedEvent,
	ToolApprovalResolvedEvent,
	ToolInfo,
} from "../extensibility/extensions";
import { type EvalPreludeDefinition, evalPreludeSummary } from "../eval/preludes";
import { isEvalBridgeToolCallable } from "../eval/tool-bridge-policy";
import { ExtensionToolWrapper } from "../extensibility/extensions/wrapper";
import {
	getActiveSkills,
	isSkillListed,
	type LoadSkillsResult,
	loadSkills,
	type Skill,
	type SkillWarning,
	setActiveSkills,
	withExplicitSkills,
} from "../extensibility/skills";
import { isEvalNamespaceTool } from "../mcp/eval-namespaces";
import { namespacedMCPToolNames } from "../mcp/namespaces";
import { deduplicateMCPToolsByName, resolveMCPToolAlias } from "../mcp/tool-bridge";
import { resolveMemoryBackend } from "../memory-backend/resolve";
import { MEMORY_BACKEND_TOOL_NAMES } from "../memory-backend/tool-names";
import { invalidateToolSchemaMetadata, type SystemPromptSources } from "./context-usage";
import type { MemoryBackendStartOptions, MemoryPromptPreparation } from "../memory-backend/types";
import { getPerCallModelAdvertisement, type PerCallModelAdvertisement } from "../task/model-approval";
import type { AgentDefinition } from "../task/types";
import evalPreludeNoticePrompt from "../prompts/system/eval-prelude-notice.md" with { type: "text" };
import mcpInstructionsNoticePrompt from "../prompts/system/mcp-instructions-notice.md" with { type: "text" };
import sessionAgentNoticePrompt from "../prompts/system/session-agent-notice.md" with { type: "text" };
import skillNoticePrompt from "../prompts/system/skill-notice.md" with { type: "text" };
import toolCommandMountNoticePrompt from "../prompts/system/tool-command-mount-notice.md" with { type: "text" };
import toolDefinitionsNoticePrompt from "../prompts/system/tool-definitions-notice.md" with { type: "text" };
import toolRosterNoticePrompt from "../prompts/system/tool-roster-notice.md" with { type: "text" };
import evalPreludeGuidePrompt from "../prompts/tools/eval-prelude-first-call.md" with { type: "text" };
import { type BuildSystemPromptResult, type PromptToolCommands, toolReadsSkillUris } from "../system-prompt";
import { isMCPToolName, normalizeToolNames, presentationOrder } from "../tools/builtin-names";
import {
	type ApprovalMode,
	approvalRestrictions,
	denyError,
	resolveApproval,
	resolveApprovalFromContext,
	restrictedFolderReason,
} from "../tools/approval";
import { getApprovalGrants } from "../tools/approval-cache";
import { wrapToolWithMetaNotice } from "../tools/output-meta";
import { isFilesystemSourcePath } from "../tools/path-utils";
import { supportsExternalThinking } from "../tools/think";
import { supportsVideoRead } from "../tools/video-read";
import { ToolAbortError, ToolError } from "../tools/tool-errors";
import { checkToolInterception, formatInterceptionDenyReason } from "../tools/tool-interceptor";
import {
	isMountableAsToolCommand,
	listUngroupedToolCommands,
	mountedMCPCommands,
	planToolCommandPromptDocs,
	type ToolCommandState,
	toolCommandDocsFor,
	toolCommandEntries,
	toolCommandHostAvailable,
	toolHelpHash,
} from "../tools/tool-commands";
import type { EditModeSetting } from "../edit/settings";
import { resolveEditMode } from "../utils/edit-mode";
import {
	extractPermissionLocations,
	getPermissionIntent,
	PERMISSION_OPTIONS,
	PERMISSION_OPTIONS_BY_ID,
	PERMISSION_REQUIRED_TOOLS,
} from "./acp-permission-gate";
import type { ClientBridge } from "./client-bridge";
import { requestPermissionWithSteering } from "./acp-permission-steering";
import { recordToolApprovalRequested, recordToolApprovalResolved } from "./tool-approval-records";
import { resolveToolWireName } from "../utils/tool-wire-name";
import type { CustomMessage } from "./messages";
import { SESSION_AGENT_NOTICE_TYPE } from "./queued-messages";
import type { SessionManager } from "./session-manager";
import { carriesToolChanges } from "@oh-my-pi/pi-ai/utils/tool-carry";
import { cfgApplyToolChangesImmediately } from "./context-settings";
import { cfgDisabledExtensions, cfgSkills, type SkillsSettings } from "../extensibility/settings";
import {
	cfgExternalThinking,
	cfgIncludeModelInPrompt,
	cfgInlineToolDescriptors,
	cfgSkillful,
	systemPromptTemplatePatterns,
} from "./settings";
import type { ModelInstruction } from "./model-instructions";
import { shouldInlineToolDescriptors } from "../config/inline-tool-descriptors-mode";
import { matchModelPattern } from "../utils/model-patterns";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { cfgStartupQuiet } from "../modes/settings";
import {
	cfgSecurityEnabled,
	cfgToolInterceptorEnabled,
	cfgToolInterceptorRules,
	cfgToolsApproval,
	cfgToolsApprovalMode,
	cfgToolsCommandDocs,
	cfgToolsCommandInline,
	cfgToolsCommandNotices,
} from "../tools/settings";
import type { LocalProtocolOptions } from "../internal-urls";
import { SPECIAL_TOOL_NAMES, specialToolApplies } from "../tools/special-tools";

/**
 * Registered tools a mode may activate mid-session that `active` leaves out, for {@link Agent.setStandbyTools}:
 * goal mode activates `goal`, and declaring it only then re-writes Anthropic's cached prompt (issue #19826).
 * Applied when the session's agent is created and on every active-tool change.
 */
export function standbyTools(registry: ReadonlyMap<string, AgentTool>, active: readonly string[]): AgentTool[] {
	const goal = active.includes("goal") ? undefined : registry.get("goal");
	return goal ? [goal] : [];
}

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionToolsHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	/** Session-local extension roots (explicit + mode + configured) for post-startup reloads. */
	effectiveExtensionRoots(): EffectiveExtensionRoots;
	modelRegistry: ModelRegistry;
	extensionRunner(): ExtensionRunner | undefined;
	clientBridge(): ClientBridge | undefined;
	agentKind(): "main" | "sub";
	isDisposed(): boolean;
	/** Whether `toolName` belongs to an MCP server still in its startup connect (its mount is no mid-session change). */
	mcpStartupMount(toolName: string): boolean;
	isStreaming(): boolean;
	/**
	 * Aborts once per user steering-message arrival; the ACP permission gate
	 * races it against its elicit so a steer supersedes an open dialog.
	 */
	steeringArrivalSignal(): AbortSignal;
	/** Promotes every still-queued user steer in admission order; false when none is queued. */
	steeringArrivalPromote(): boolean;
	queuedMessageCount(): number;
	planModeEnabled(): boolean;
	model(): Model | undefined;
	memoryBackendSession(): MemoryBackendStartOptions["session"];
	/** Monotonic count of forced events (security, explicit rebuilds, mode changes, compaction); see {@link CommittedHead.foldedAtSeq}. */
	forcedSeq(): number;
	/**
	 * Whether a head folded at `foldedAtSeq` for `modelKey` may be replaced now without costing a
	 * warm cache: the transcript has no reply yet, the model's cache is cold, or a forced event
	 * happened since that fold.
	 */
	headFoldAllowed(modelKey: string, foldedAtSeq: number): boolean;
	/** Prompt tokens of the branch's newest reply that used the prompt cache; 0 without one. */
	cachedPromptTokens(): number;
	/** Called after every fold; persists the head and clears an inherited cache key when its bytes changed. */
	onHeadFolded(fold: HeadFold): void;
	/** The newest head the branch persisted for `model` (see {@link PersistedHead}), if any. */
	persistedHead(model: Model): PersistedHead | undefined;
	clearMemoryPromotionSnapshot(): void;
	captureMemoryPromotionSnapshot(prompt: string[]): void;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	notifyCommandMetadataChanged(): void;
	localProtocolOptions(): LocalProtocolOptions;
	/** Live enabled eval preludes; candidates for the next base rebuild's advertised snapshot. */
	evalPreludes(): readonly EvalPreludeDefinition[];
	/** Live user-tagged model agents; candidates for the next base rebuild's advertised snapshot. */
	sessionAgents(): readonly AgentDefinition[];
	/** Runs a wait for the user's answer, such as an ACP client's permission request. */
	waitForUser<T>(dialog: () => Promise<T>): Promise<T>;
}

/** Registry delta applied by the SDK's settings-gated tool reconcile. */
export interface SettingsGatedToolDelta {
	/** Newly registered names: `builtIn` marks built-in factory provenance, `activate` joins the enabled set. */
	readonly added: readonly { readonly name: string; readonly builtIn: boolean; readonly activate: boolean }[];
	/** Names whose registry entries were removed. */
	readonly removed: readonly string[];
	/** Tool command state after following `tools.commands`; undefined while mounting is off. */
	readonly toolCommands: ToolCommandState | undefined;
}

/**
 * Renders the base prompt for an active tool set. `toolCommands` is the tool command state
 * to render: the live state, or the committed head's roster when a fold
 * re-renders it. `hiddenSkillNames` is the visibility selected for this render.
 * Supplied by `sdk.ts`; called on every head render.
 */
export type SystemPromptRebuilder = (
	toolNames: string[],
	tools: Map<string, AgentTool>,
	toolCommands: ToolCommandState | undefined,
	hiddenSkillNames: ReadonlySet<string> | undefined,
) => Promise<BuildSystemPromptResult>;

/** Session-local skill visibility retained across a warm park/revive. */
export interface SkillVisibilitySnapshot {
	readonly hiddenNames: ReadonlySet<string>;
	/** May lag behind live visibility until the base prompt is rebuilt. */
	readonly promptHiddenNames: ReadonlySet<string>;
}

const NO_HIDDEN_SKILLS: ReadonlySet<string> = new Set();
/** A warm revival with no hides still holds the parked listing until its first model call. */
export const EMPTY_SKILL_VISIBILITY: SkillVisibilitySnapshot = {
	hiddenNames: NO_HIDDEN_SKILLS,
	promptHiddenNames: NO_HIDDEN_SKILLS,
};

interface SessionToolsOptions {
	autoApprove?: boolean;
	toolRegistry?: Map<string, AgentTool>;
	createVibeTools?: () => AgentTool[];
	/** Creates the private `think` scratchpad tool for runtime setting changes. */
	createThinkTool?: () => Promise<AgentTool | null>;
	/** Creates the native `video_read` tool when a model switch lands on a model that supports it. */
	createVideoReadTool?: () => Promise<AgentTool | null>;
	builtInToolNames?: Iterable<string>;
	/**
	 * Whether a native built-in of this name is still available behind a same-name
	 * extension override; the command transport needs one to run its commands.
	 */
	hasNativeTool?: (name: string) => boolean;
	presentationPinnedToolNames?: ReadonlySet<string>;
	/** MCP tool names whose current registry entries came from the manager snapshot. */
	mcpManagerToolNames?: Iterable<string>;
	/** Registers the hidden `goal` tool when goal mode is enabled at runtime. */
	ensureGoalRegistered?: () => Promise<boolean>;
	/**
	 * Re-resolves settings-gated tools against live settings, mutating the shared
	 * registry; `isBuiltIn` reports this session's built-in provenance.
	 */
	reconcileSettingsGatedTools?: (isBuiltIn: (name: string) => boolean) => Promise<SettingsGatedToolDelta>;
	rebuildSystemPrompt?: SystemPromptRebuilder;
	/** `model-instructions/*.md` text the prompt carries while `model` is active. */
	modelInstructions?: (model: Model) => readonly ModelInstruction[];
	getMcpServerInstructions?: () => Map<string, string> | undefined;
	/**
	 * Whether enabled MCP tools present as eval namespaces (`mcp.evalNamespaces`)
	 * while `eval` is top-level; read at every apply.
	 */
	bindsMcpToEval?: () => boolean;
	/** Live `mcp.namespaceThreshold`: MCP servers with more tools present as one namespace (0 disables). */
	mcpNamespaceThreshold?: () => number;
	/** Eval-bound names of the construction slate ({@link SessionTools.getEvalBoundToolNames}). */
	evalBoundToolNames?: Iterable<string>;
	toolCommands?: ToolCommandState;
	setActiveToolNames?: (names: Iterable<string>) => void;
	baseSystemPrompt: string[];
	systemPromptSources?: SystemPromptSources;
	/** Tool commands `baseSystemPrompt` lists ({@link BuildSystemPromptResult.toolCommandCatalogNames}). */
	toolCommandCatalogNames?: readonly string[];
	/** See {@link BuildSystemPromptResult.toolCommandHashes}. */
	toolCommandHashes?: PromptToolCommands;
	/** The head a resumed transcript was last sent with, kept while its cache may still be warm. */
	restoredHead?: PersistedHead;
	skills?: Skill[];
	/**
	 * Whether this session republishes its skills as the process-wide list; false for a session that binds no process
	 * state, which never publishes it. Default: true.
	 */
	publishesSkills?: boolean;
	initialSkillVisibility?: SkillVisibilitySnapshot;
	explicitSkills?: Skill[];
	skillWarnings?: SkillWarning[];
	skillsSettings?: SkillsSettings;
	skillsReloadable?: boolean;
}

interface SystemPromptPreparation {
	systemPrompt: string[];
	/** Memory backend note to deliver with the turn ({@link MemoryPromptPreparation.notice}). */
	memoryNotice?: MemoryPromptPreparation["notice"];
	/** Publish staged state at validated delivery; false declines the prepared turn without mutation. */
	commit?(): boolean;
}

export interface MountedMCPToolRouteSource {
	readonly name: string;
	readonly mcpServerName?: unknown;
	readonly mcpToolName?: unknown;
}

export interface MountedMCPToolRoute {
	readonly mcpServerName: string;
	readonly mcpToolName: string;
	readonly name: string;
}

export interface MCPToolCommandGuidanceMapping extends MountedMCPToolRoute {
	readonly label: string;
	/** Command name the route runs as. */
	readonly path: string;
}

export interface MCPToolCommandGuidanceProjection {
	readonly mappings: readonly MCPToolCommandGuidanceMapping[];
	readonly hasOmittedMappings: boolean;
}

const MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPING_DATA_LENGTH = 4000;
const MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPINGS = 64;

/** Yield exact mounted MCP ownership and route metadata. */
export function* collectMountedMCPToolRoutes(
	tools: Iterable<MountedMCPToolRouteSource>,
): Generator<MountedMCPToolRoute> {
	for (const tool of tools) {
		if (typeof tool.mcpServerName !== "string" || typeof tool.mcpToolName !== "string") continue;
		yield {
			mcpServerName: tool.mcpServerName,
			mcpToolName: tool.mcpToolName,
			name: tool.name,
		};
	}
}

function formatMCPToolCommandGuidanceLabel(label: string): string {
	return (JSON.stringify(label) ?? '""')
		.replaceAll("`", "\\u0060")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");
}

/**
 * Project exact live MCP routes into the bounded, Markdown-safe mapping data
 * rendered by the static MCP guidance prompt.
 */
export function projectMountedMCPToolCommandGuidance(
	routes: Iterable<MountedMCPToolRoute>,
): MCPToolCommandGuidanceProjection {
	const mappings: MCPToolCommandGuidanceMapping[] = [];
	let remainingMappingDataLength = MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPING_DATA_LENGTH;
	let hasOmittedMappings = false;
	for (const route of routes) {
		const label = formatMCPToolCommandGuidanceLabel(route.mcpToolName);
		const mappingDataLength = label.length + route.name.length;
		if (mappings.length >= MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPINGS || mappingDataLength > remainingMappingDataLength) {
			hasOmittedMappings = true;
			continue;
		}
		mappings.push({ ...route, label, path: route.name });
		remainingMappingDataLength -= mappingDataLength;
	}
	return { mappings, hasOmittedMappings };
}

const TOOL_ROSTER_NOTICE_MESSAGE_TYPE = "tool-roster-notice";
const TOOL_DEFINITIONS_NOTICE_MESSAGE_TYPE = "tool-definitions-notice";
const TOOL_COMMAND_MOUNT_NOTICE_MESSAGE_TYPE = "tool-command-mount-notice";
const EVAL_PRELUDE_NOTICE_MESSAGE_TYPE = "eval-prelude-notice";
const MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE = "mcp-instructions-notice";
const EVAL_PRELUDE_GUIDE_MESSAGE_TYPE = "eval-prelude-guide";
const SKILL_NOTICE_MESSAGE_TYPE = "skill-notice";

/**
 * Least time between two rediscoveries started by `skill://` names no loaded skill owns, so a typo
 * read in a loop (a shell resolving one URL per spawned command) costs one pass per interval
 * rather than one per read, while a skill installed after a miss is found once it has passed.
 */
const UNKNOWN_SKILL_REDISCOVERY_INTERVAL_MS = 2_000;

/** Folds `addedNames`/`removedNames` into a pending delta: a removal cancels a pending addition and vice versa. */
function coalesceNameDelta(
	pending: { added: Set<string>; removed: Set<string> } | undefined,
	addedNames: readonly string[],
	removedNames: readonly string[],
): { added: Set<string>; removed: Set<string> } | undefined {
	const next = pending ?? { added: new Set<string>(), removed: new Set<string>() };
	for (const name of addedNames) {
		if (!next.removed.delete(name)) next.added.add(name);
	}
	for (const name of removedNames) {
		if (!next.added.delete(name)) next.removed.add(name);
	}
	return next.added.size > 0 || next.removed.size > 0 ? next : undefined;
}

/** Whether two prompts carry the same blocks in the same order. */
export function samePromptBlocks(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((block, index) => block === right[index]);
}

/** Tool names added/removed by one hidden {@link TOOL_ROSTER_NOTICE_MESSAGE_TYPE} message. */
interface ToolRosterNoticeDetails {
	added: string[];
	removed: string[];
	/** Declared tools whose live parameters differ from the declared ones. */
	changed: string[];
	/** Declared tools an earlier notice called removed or changed that are callable as declared again. */
	restored?: string[];
}

/** What one hidden {@link TOOL_DEFINITIONS_NOTICE_MESSAGE_TYPE} message describes. */
interface ToolDefinitionsNoticeDetails {
	/** The model whose kept head the notice updates, and the omp version that rendered that head. */
	modelKey: string;
	headVersion: string | undefined;
	/** The omp version the descriptions are from. */
	version: string;
	tools: string[];
}

const NO_ROSTER_DIFFERENCE: ToolRosterNoticeDetails = { added: [], removed: [], changed: [] };

/**
 * Security settings: each change applies at once, as a forced head fold, whatever the prompt cache
 * holds (see the session's listener).
 */
export const cfgSecuritySettings = combine({
	security: cfgSecurityEnabled,
	secrets: cfgSecretsEnabled,
});

const parameterHashes = new WeakMap<object, string>();

/** Content hash of a tool's live parameter schema as the wire renders it, memoized per schema object. */
function parameterHash(tool: AgentTool): string {
	const parameters = tool.parameters as object;
	let hash = parameterHashes.get(parameters);
	if (hash === undefined) {
		try {
			hash = Bun.hash(JSON.stringify(toolWireSchema(tool))).toString(36);
		} catch {
			hash = "";
		}
		parameterHashes.set(parameters, hash);
	}
	return hash;
}

/**
 * Structured payload persisted on each {@link TOOL_COMMAND_MOUNT_NOTICE_MESSAGE_TYPE}
 * custom message. Lets a resumed session reconstruct which tool commands the
 * model has already been told about, so reconnecting hosts do not re-announce
 * (and re-splice a redundant developer message that busts the provider
 * prompt-cache prefix).
 */
interface ToolCommandMountNoticeDetails {
	added: string[];
	removed: string[];
}

/** Prelude names added/removed by one hidden {@link EVAL_PRELUDE_NOTICE_MESSAGE_TYPE} message. */
interface EvalPreludeNoticeDetails {
	added: string[];
	removed: string[];
}

/** Server instructions one hidden {@link MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE} message announced or withdrew. */
interface McpInstructionsNoticeDetails {
	announced: Array<{ server: string; instructions: string }>;
	removed: string[];
}

/** Order-independent signature of MCP server instructions, as the prompt's instructions section renders them. */
function mcpInstructionsSignature(instructions: ReadonlyMap<string, string>): string {
	const entries: string[] = [];
	for (const [server, text] of instructions) entries.push(`${server}=${text}`);
	return entries.sort().join("\u0006");
}

/** Preludes whose first-call guide one hidden {@link EVAL_PRELUDE_GUIDE_MESSAGE_TYPE} message carries. */
interface EvalPreludeGuideDetails {
	names: string[];
}

/** Skills one hidden {@link SKILL_NOTICE_MESSAGE_TYPE} message announced or withdrew. */
interface SkillNoticeDetails {
	announced: Array<{ name: string; description: string }>;
	removed: string[];
}

/** Agent pseudonyms added/removed by one hidden {@link SESSION_AGENT_NOTICE_TYPE} message. */
interface SessionAgentNoticeDetails {
	added: string[];
	removed: string[];
}

/**
 * Prompt-affecting state committed with each head. Tools render their
 * provider-visible text from this snapshot instead of live settings, so
 * mid-session toggles leave the cached prefix byte-stable and ride hidden
 * notices until the next fold absorbs them.
 */
interface PromptSurface {
	/** Skill names omitted from the rendered listing. */
	hiddenSkillNames: ReadonlySet<string>;
	/** Skill-URI hints in `bash`/`read` (mid-session `/skillful` toggles). */
	skillHintVisible: boolean;
	/** `find` hints in `grep`/`glob`/`bash` (mid-session `find.enabled: auto` withdrawals after a judge rejection). */
	findHintVisible: boolean;
	/** Eval preludes in the system prompt and eval description. */
	evalPreludes: readonly EvalPreludeDefinition[];
	/** User-tagged model agents listed in the task description. */
	sessionAgents: readonly AgentDefinition[];
	/** Tool names the eval description lists as callable from cells. */
	evalToolNames: readonly string[];
	/** Per-call model roles the task/eval descriptions advertise (mid-session role edits). */
	perCallModelAdvertisement: PerCallModelAdvertisement;
	/** MCP server instructions the system prompt's instructions section renders, by server. */
	mcpInstructions: ReadonlyMap<string, string>;
	/** Signature of the mounted MCP route guidance the system prompt renders. */
	mcpRoutes: string;
	/** Whether `security://` prompt guidance is enabled (reconciled via `cfgSessionToolGates`). */
	securityEnabled: boolean;
	/**
	 * What the system prompt renders from the model: its id (with `includeModelInPrompt`), delegation
	 * policy, inline-descriptor choice and matched template. Equal across a model switch ⇒ the new
	 * model's head reuses the rendered prompt.
	 */
	modelPrompt: string | undefined;
}

/**
 * The request head committed for one model: the base system prompt and pinned tool specs every
 * request to that model sends, plus what they were rendered from, so the notices diff live state
 * against what the model was actually shown. Replaced only by a fold (see {@link SessionTools}).
 */
interface CommittedHead {
	readonly modelKey: string;
	readonly systemPrompt: string[];
	readonly sources: SystemPromptSources | undefined;
	readonly wire: WireTools | undefined;
	readonly surface: PromptSurface;
	readonly promptSkills: Skill[];
	readonly signature: string | undefined;
	readonly promptToolCommands: PromptToolCommands;
	readonly routedToolCommandNames: ReadonlySet<string>;
	/** Active tool names the head declares. */
	readonly activeToolNames: readonly string[];
	/** {@link parameterHash} of the live schema of each tool in {@link wire}, standby included, when it was declared. */
	readonly parameterHashes: ReadonlyMap<string, string>;
	/** See {@link PersistedHeadData.security}. */
	readonly security: string | undefined;
	/** See {@link PersistedHeadData.toolCommands}. */
	readonly toolCommands: PersistedHeadData["toolCommands"];
	/** See {@link PersistedHeadData.evalPreludes}. */
	readonly evalPreludes: readonly string[] | undefined;
	/** See {@link PersistedHeadData.version}. */
	readonly version: string | undefined;
	/** {@link SessionToolsHost.forcedSeq} when this head was folded. */
	readonly foldedAtSeq: number;
	/** Whether a request has sent this head; until then replacing it changes no sent bytes. */
	readonly sent: boolean;
	readonly promptHash: string;
	readonly toolsHash: string;
}

/** Content hashes of a head's two halves: equal hashes, equal bytes on the wire. */
export function headHashes(
	systemPrompt: readonly string[],
	wire: WireTools | undefined,
): { promptHash: string; toolsHash: string } {
	return { promptHash: systemPromptHash(systemPrompt), toolsHash: wire ? wireToolsHash(wire) : "" };
}

/**
 * Most tokens the descriptions an update changed may take in a notice, and their largest share of the
 * cached prompt; past either, writing the prompt again is the better deal.
 */
const DEFINITIONS_MAX_TOKENS = 6000;
const DEFINITIONS_MAX_SHARE = 0.25;

/**
 * Whether `head` declares `name` for a mounted bash command, which Cursor requests carry beside the
 * top-level tools: only the latter have a schema hash on record.
 */
function declaredAsCommand({ parameterHashes }: PersistedHead, name: string): boolean {
	return parameterHashes?.[name] === undefined;
}

/** The details of a definitions notice; undefined for any other message. */
function toolDefinitionsOf(message: AgentMessage): ToolDefinitionsNoticeDetails | undefined {
	return message.role === "custom" && message.customType === TOOL_DEFINITIONS_NOTICE_MESSAGE_TYPE
		? (message.details as ToolDefinitionsNoticeDetails)
		: undefined;
}

/** How the model writes a call to `tool`, beyond the parameters {@link parameterHash} covers. */
function callForm({ customFormat, customWireName, native }: Tool): string {
	return JSON.stringify([customFormat, customWireName, native]);
}

/** A base prompt rendered for a candidate surface, not yet committed. */
interface RenderedHead {
	readonly built: BuildSystemPromptResult;
	readonly candidate: PromptSurface;
	readonly signature: string;
	readonly activeToolNames: string[];
}

/** A committed head as persisted on the branch, so a resumed transcript keeps sending its bytes. */
export interface PersistedHeadData {
	/**
	 * The omp version that rendered the head (absent in older entries); a resume under another version
	 * keeps it only while the notices can carry what changed (see `SessionTools`).
	 */
	readonly version?: string;
	readonly modelKey: string;
	readonly systemPrompt: string[];
	readonly wire: WireTools | undefined;
	/**
	 * {@link parameterHash} of each declared tool's schema when it was declared, so a restored head
	 * still tells the model about a schema that changed under the same name. Absent in older entries.
	 */
	readonly parameterHashes?: Readonly<Record<string, string>>;
	/** The security settings the head was rendered under, serialized. Absent in older entries. */
	readonly security?: string;
	/**
	 * Built-in tool commands the system prompt lists: the hash of the `--help` it inlines for one, null for
	 * one with a catalog line alone. Absent in older entries.
	 */
	readonly toolCommands?: Readonly<Record<string, string | null>>;
	/** Names of the eval preludes the head advertises. Absent in older entries. */
	readonly evalPreludes?: readonly string[];
}

/** A {@link PersistedHeadData} as read back, with its {@link headHashes} (computed on read, not stored). */
export interface PersistedHead extends PersistedHeadData {
	readonly promptHash: string;
	readonly toolsHash: string;
}

/** The head a `committed-head` session entry carries, or undefined when its data is malformed. */
export function persistedHeadOf(data: unknown): PersistedHead | undefined {
	if (!isRecord(data) || typeof data.modelKey !== "string" || !Array.isArray(data.systemPrompt)) return undefined;
	const systemPrompt = data.systemPrompt.filter((block): block is string => typeof block === "string");
	if (systemPrompt.length !== data.systemPrompt.length) return undefined;
	let parameterHashes: Record<string, string> | undefined;
	if (isRecord(data.parameterHashes)) {
		parameterHashes = {};
		for (const [name, hash] of Object.entries(data.parameterHashes)) {
			if (typeof hash !== "string") return undefined;
			parameterHashes[name] = hash;
		}
	}
	const version = typeof data.version === "string" ? data.version : undefined;
	const security = typeof data.security === "string" ? data.security : undefined;
	let toolCommands: Record<string, string | null> | undefined;
	if (isRecord(data.toolCommands)) {
		toolCommands = {};
		for (const [name, hash] of Object.entries(data.toolCommands)) {
			if (hash !== null && typeof hash !== "string") return undefined;
			toolCommands[name] = hash;
		}
	}
	const evalPreludes = Array.isArray(data.evalPreludes)
		? data.evalPreludes.filter((name): name is string => typeof name === "string")
		: undefined;
	const wire = data.wire;
	if (wire === undefined) {
		return {
			version,
			modelKey: data.modelKey,
			systemPrompt,
			wire: undefined,
			parameterHashes,
			security,
			toolCommands,
			evalPreludes,
			...headHashes(systemPrompt, undefined),
		};
	}
	if (
		!isRecord(wire) ||
		typeof wire.modelKey !== "string" ||
		!Array.isArray(wire.tools) ||
		!Array.isArray(wire.standby) ||
		typeof wire.intentTracing !== "boolean" ||
		typeof wire.pruned !== "boolean"
	) {
		return undefined;
	}
	// Written by this module from `Agent.commitWireTools()`; the specs are replayed verbatim, not interpreted.
	const restored = wire as unknown as WireTools;
	return {
		version,
		modelKey: data.modelKey,
		systemPrompt,
		wire: restored,
		parameterHashes,
		security,
		toolCommands,
		evalPreludes,
		...headHashes(systemPrompt, restored),
	};
}

/** Opaque head state from {@link SessionTools.captureHeads}. */
export interface HeadsSnapshot {
	readonly heads: ReadonlyMap<string, CommittedHead>;
	readonly headModelKey: string | undefined;
	readonly drift: boolean;
}

/** What a fold reports to the host. */
export interface HeadFold {
	/** See {@link PersistedHeadData.version}. */
	readonly version?: string;
	readonly modelKey: string;
	readonly systemPrompt: readonly string[];
	readonly wire: WireTools | undefined;
	readonly promptHash: string;
	readonly toolsHash: string;
	/** See {@link PersistedHeadData.parameterHashes}. */
	readonly parameterHashes?: Readonly<Record<string, string>>;
	/** See {@link PersistedHeadData.security}. */
	readonly security?: string;
	/** See {@link PersistedHeadData.toolCommands}. */
	readonly toolCommands?: PersistedHeadData["toolCommands"];
	/** See {@link PersistedHeadData.evalPreludes}. */
	readonly evalPreludes?: readonly string[];
	/** Whether the head's bytes differ from the head it replaced for the same model. */
	readonly changed: boolean;
	readonly cause: string;
}

interface PendingNoticePreview<T> {
	notice: CustomMessage<T> | undefined;
	/**
	 * Exact rendered content included in the context estimate. Re-projecting and
	 * comparing this key after maintenance catches every semantically relevant
	 * change — mount membership, base-catalog suppression, summaries, and schemas
	 * — without false-invalidating a byte-identical notice after a hidden rebuild.
	 */
	contentKey: string;
}

interface ToolCommandMountNoticeProjection {
	notice: CustomMessage<ToolCommandMountNoticeDetails> | undefined;
	announcedMounts: Set<string>;
}

/**
 * Owns tool registration, presentation, prompt rendering, skills, and permissions.
 *
 * The request head (base system prompt + pinned tool specs) only changes at a **fold**. Any live
 * change (settings, roster, MCP, skills, memory, workspace roots) proposes one: it folds when the
 * host allows (`headFoldAllowed`: empty transcript, cold cache, or a forced event since this head
 * was folded) and is otherwise held, riding hidden notices until the next allowed fold. Each model
 * keeps its own head, so switching back to a model whose cache is still warm reuses it unchanged.
 */
export class SessionTools {
	readonly #host: SessionToolsHost;
	#autoApprove: boolean;
	#toolRegistry: Map<string, AgentTool>;
	#createVibeTools: (() => AgentTool[]) | undefined;
	#createThinkTool: SessionToolsOptions["createThinkTool"];
	#createVideoReadTool: SessionToolsOptions["createVideoReadTool"];
	#installedVibeToolNames = new Set<string>();
	/** An MCP refresh landed while vibe narrowed the active set; vibe exit activates its manager tools. */
	#vibeDeferredMcpRefresh = false;
	#builtInToolNames: Set<string>;
	#hasNativeTool: SessionToolsOptions["hasNativeTool"];
	#rpcHostToolNames = new Set<string>();
	#mcpManagerToolNames = new Set<string>();
	#extensionMcpTools = new Map<string, AgentTool>();
	#toolCommands: ToolCommandState | undefined;
	#pendingToolCommandMountDelta: { added: Set<string>; removed: Set<string> } | undefined;
	/** Committed head per model (see {@link CommittedHead}); the current model's mirrors the fields below. */
	readonly #heads = new Map<string, CommittedHead>();
	/** Model the current committed head was folded for; undefined before the first fold. */
	#headModelKey: string | undefined;
	/** Live state changed since the current head was folded, and the change is held. */
	#headDrift = false;
	/** `provider\0modelId` of models whose provider refused to carry tool changes ({@link noteToolCarryRefused}). */
	readonly #carryRefused = new Set<string>();
	/**
	 * {@link SessionToolsHost.forcedSeq} when the heads were last started over (construction or
	 * {@link restartHeads}): the fold sequence of a head the branch persisted before then.
	 */
	#restartSeq: number;
	/**
	 * Roster difference the last roster notice told the model, so each is told once and a reversal
	 * (a removed tool enabled again before a fold) is told too. Empty once a fold declares the roster.
	 */
	#rosterAdvertised: ToolRosterNoticeDetails = NO_ROSTER_DIFFERENCE;
	/**
	 * The unsent head a request captured ({@link noteHeadInFlight}) and has not sent yet: replacing it
	 * would change bytes that request is about to send, so it counts as sent until the request goes
	 * out ({@link markHeadSent}) or its run ends without sending it ({@link clearHeadInFlight}).
	 */
	#inFlightHead: { modelKey: string; promptHash: string; foldedAtSeq: number } | undefined;
	/**
	 * Tool commands the model has already been told are mounted.
	 * Seeded lazily from persisted history on resume (see
	 * {@link #ensureAnnouncedMountsSeeded}) and updated as notices are emitted, so
	 * a host reconnect that re-mounts the same command does not re-announce it.
	 */
	#announcedMounts = new Set<string>();
	#announcedMountsSeeded = false;
	/** Presented mounted command names → member tool names of the last applied slate; resolves presented names of tools the registry already dropped. */
	#presentedMounts: ReadonlyMap<string, readonly string[]> = new Map();
	#mcpNamespaceThreshold: SessionToolsOptions["mcpNamespaceThreshold"];
	#presentationPinnedToolNames: ReadonlySet<string> | undefined;
	#runtimeSelectedToolNames: ReadonlySet<string> | undefined;
	#baseSystemPrompt: string[];
	#systemPromptSources: SystemPromptSources | undefined;
	/**
	 * Per-turn system prompt returned by a `before_agent_start` extension hook
	 * ("replace the system prompt for this turn"). While set, base-prompt
	 * rebuilds keep this override on the agent instead of the rebuilt base, so a
	 * rebuild landing in the prompt window (compaction/promotion, memory
	 * promotion, MCP/RPC tool refresh, hindsight MM-TTL refresh) cannot silently
	 * drop it before the request. Cleared when the turn ends.
	 */
	#turnSystemPromptOverride: string[] | undefined;
	/** The latest per-turn override and the base its hook was given; kept after the turn ends. */
	#lastTurnSystemPromptOverride: { prompt: string[]; base: string[] } | undefined;
	#headSignature: string | undefined;
	/** A tool-surface apply committed, or a turn put its notices off, since {@link takeStepNotices} last looked. */
	#stepNoticesDue = false;
	/** Full enabled set, including tools demoted from the model-visible surface. */
	#enabledToolNames = new Set<string>();
	/** Enabled MCP tools presented only as eval namespace methods: neither top-level nor a tool command. */
	#evalBoundNames = new Set<string>();
	/** Enabled mountable tools presented top-level only because `bash`, the command transport, is not enabled. */
	#transportDemotedNames = new Set<string>();
	#bindsMcpToEval: SessionToolsOptions["bindsMcpToEval"];
	/**
	 * Tool commands the current base system prompt renders in its catalog
	 * (the last rebuild's {@link BuildSystemPromptResult.toolCommandCatalogNames}). Consulted
	 * when a pending mount notice is delivered: a command the outgoing prompt already
	 * lists is recorded as announced without a redundant notice line. Empty when the
	 * prompt carries no catalog (no mounts, or a custom prompt that omits the section).
	 */
	#basePromptToolCommands: PromptToolCommands = new Map();
	/**
	 * Mounted MCP commands whose route line, with its catalog summary, the
	 * committed base prompt renders. A command mounted since needs a notice even
	 * when the live route projection lists it: the committed head never declared it.
	 */
	#basePromptRoutedToolCommandNames: ReadonlySet<string> = new Set();
	#toolRegistryMutationScope = new AsyncLocalStorage<boolean>();
	/**
	 * Render-scoped candidate prompt surface. Rebuild frames run inside
	 * `.run(candidate, …)` so tool getters read the candidate during render and
	 * signature computation; everything outside the frame reads the committed
	 * {@link #promptSurface}. Abandoned frames simply exit their scope — no
	 * rollback write that could clobber a newer commit.
	 */
	#promptSurfaceScope = new AsyncLocalStorage<PromptSurface>();
	#toolRegistryMutationTail: Promise<void> = Promise.resolve();
	#rebuildSystemPrompt: SessionToolsOptions["rebuildSystemPrompt"];
	readonly #modelInstructions: SessionToolsOptions["modelInstructions"];
	#getMcpServerInstructions: SessionToolsOptions["getMcpServerInstructions"];
	/**
	 * Session-lifetime factory shared by every custom-tool wrapper. Defining it
	 * outside the refresh frame prevents wrappers from retaining rollback maps
	 * from earlier MCP generations through a shared lexical environment.
	 */
	readonly #getCustomToolContext = (): CustomToolContext => ({
		sessionManager: this.#host.sessionManager,
		modelRegistry: this.#host.modelRegistry,
		model: this.#host.model(),
		isIdle: () => !this.#host.isStreaming(),
		hasQueuedMessages: () => this.#host.queuedMessageCount() > 0,
		abort: () => {
			this.#host.agent.abort();
		},
		settings: this.#host.settings,
		localProtocolOptions: this.#host.localProtocolOptions(),
	});
	#setActiveToolNames: SessionToolsOptions["setActiveToolNames"];
	#ensureGoalRegistered: SessionToolsOptions["ensureGoalRegistered"];
	#reconcileSettingsGatedTools: SessionToolsOptions["reconcileSettingsGatedTools"];
	#skills: Skill[];
	readonly #publishesSkills: boolean;
	#promptSkills: Skill[];
	#skillWarnings: SkillWarning[];
	#skillsSettings: SkillsSettings | undefined;
	#skillsReloadable: boolean;
	/** Explicit `skillPaths` skills, re-added to every discovery so a reload keeps them. */
	#explicitSkills: Skill[];
	/** Skill names extensions hid from the listing (`ctx.hideSkill`); replaced, never mutated, on change. */
	#hiddenSkillNames: ReadonlySet<string>;
	/** On warm revival, the parked prompt's hides until the first primary call captures the prompt. */
	#restoredPromptHiddenSkillNames: ReadonlySet<string> | undefined;
	/** The skill rediscovery in flight, shared by concurrent misses (see {@link shareSkillRediscovery}). */
	#skillsRediscovery: Promise<readonly Skill[]> | undefined;
	/** Earliest time (ms since epoch) a name no loaded skill owns may start another rediscovery. */
	#nextUnknownSkillRediscovery = 0;
	/**
	 * Prompt surface committed by the last system-prompt rebuild. The
	 * provider-visible system prompt is deliberately byte-stable across
	 * mid-session `/skillful` and eval-prelude toggles (a notice rides the next
	 * turn instead), so the provider-side text in `BashTool.description`,
	 * `ReadTool.parameters`, and `EvalTool.description` must render from the same
	 * committed state — reading live settings per request would move the provider
	 * tool prefix without a fold. Only a fold updates it.
	 */
	#promptSurface: PromptSurface;
	#acpPermissionDecisions = new Map<string, "allow_always" | "reject_always">();

	constructor(host: SessionToolsHost, options: SessionToolsOptions) {
		this.#host = host;
		this.#autoApprove = options.autoApprove === true;
		this.#toolRegistry = options.toolRegistry ?? new Map();
		this.#createVibeTools = options.createVibeTools;
		this.#createThinkTool = options.createThinkTool;
		this.#createVideoReadTool = options.createVideoReadTool;
		this.#builtInToolNames = new Set(options.builtInToolNames ?? []);
		this.#hasNativeTool = options.hasNativeTool;
		this.#mcpManagerToolNames = new Set(options.mcpManagerToolNames ?? []);
		if (options.mcpManagerToolNames === undefined) {
			for (const name of this.#toolRegistry.keys()) {
				if (isMCPToolName(name)) this.#mcpManagerToolNames.add(name);
			}
		}
		for (const [name, tool] of this.#toolRegistry) {
			if (isMCPToolName(name) && !this.#mcpManagerToolNames.has(name)) {
				this.#extensionMcpTools.set(name, tool);
			}
		}
		this.#presentationPinnedToolNames = options.presentationPinnedToolNames;
		this.#ensureGoalRegistered = options.ensureGoalRegistered;
		this.#reconcileSettingsGatedTools = options.reconcileSettingsGatedTools;
		this.#rebuildSystemPrompt = options.rebuildSystemPrompt;
		this.#modelInstructions = options.modelInstructions;
		this.#getMcpServerInstructions = options.getMcpServerInstructions;
		this.#bindsMcpToEval = options.bindsMcpToEval;
		this.#mcpNamespaceThreshold = options.mcpNamespaceThreshold;
		this.#toolCommands = options.toolCommands;
		if (this.#toolCommands && this.#toolCommands.tools !== this.#toolRegistry) {
			throw new Error("tool command state must reference the canonical session tool map");
		}
		if (this.#toolCommands) this.#toolCommands.decorateExecution = tool => this.#wrapToolForAcpPermission(tool);
		this.#setActiveToolNames = options.setActiveToolNames;
		this.#baseSystemPrompt = options.baseSystemPrompt;
		this.#systemPromptSources = options.systemPromptSources;
		this.#skills = options.skills ?? [];
		this.#publishesSkills = options.publishesSkills !== false;
		this.#promptSkills = this.#skills;
		this.#hiddenSkillNames = options.initialSkillVisibility?.hiddenNames ?? NO_HIDDEN_SKILLS;
		this.#restoredPromptHiddenSkillNames = options.initialSkillVisibility?.promptHiddenNames;
		this.#skillWarnings = options.skillWarnings ?? [];
		this.#skillsSettings = options.skillsSettings;
		this.#skillsReloadable = options.skillsReloadable ?? true;
		this.#explicitSkills = options.explicitSkills ?? [];
		// Seed from the construction slate (top-level tools plus tool command mounts).
		// Left empty, getEnabledToolNames() falls back to live agent.state.tools,
		// so an early reconcile (think after the startup model resolution)
		// landing while the live set is transiently narrow
		// commits that narrow set as the sticky slate — the session keeps almost
		// no tools and the prompt rebuild without `read` empties the skill list.
		for (const tool of host.agent.state.tools) this.#enabledToolNames.add(tool.name);
		for (const name of this.#toolCommands?.mountedNames ?? []) this.#enabledToolNames.add(name);
		for (const name of options.evalBoundToolNames ?? []) {
			this.#evalBoundNames.add(name);
			this.#enabledToolNames.add(name);
		}
		this.#presentedMounts = this.#collectPresentedMounts();
		this.#promptSurface = this.#derivePromptSurface();
		this.#setBasePromptToolCommands(options);
		this.#restartSeq = host.forcedSeq();
		const restored = options.restoredHead;
		const model = host.model();
		if (restored && model && restored.modelKey === wireModelKey(model)) {
			// A resumed transcript was sent with this head: keep its bytes, and let the first
			// allowed fold absorb whatever the fresh startup render changed.
			this.#adoptPersistedHead(restored);
		} else {
			// Tool specs pinned before session wiring finished (e.g. eval's session tool list): the
			// head is unsent, so the first reconcile pins them again for free.
			const head = this.#recordCommittedHead(
				host.agent.commitWireTools(),
				host.agent.state.tools.map(tool => tool.name),
				false,
			);
			// Nothing was sent from this process yet: an inherited key still matches.
			if (head) host.onHeadFolded({ ...this.#foldOf(head), changed: false, cause: "start" });
		}
	}

	/**
	 * Seeds the head signature of the startup head once host closures referencing the session
	 * have bound (no-op afterwards), so a no-op reconcile before the first fold does not
	 * re-render it.
	 */
	seedHeadSignature(): void {
		if (this.#headSignature !== undefined) return;
		const initialMountedTools = [...(this.#toolCommands?.mountedNames ?? [])].flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		this.#headSignature = this.#computeAppliedToolSignature(
			this.#host.agent.state.tools.map(tool => tool.name),
			this.#host.agent.state.tools,
			initialMountedTools,
		);
		const head = this.#headModelKey && this.#heads.get(this.#headModelKey);
		if (head) this.#heads.set(head.modelKey, { ...head, signature: this.#headSignature });
	}

	/** Mutable registry shared with controller hosts that inspect available tools. */
	get registry(): Map<string, AgentTool> {
		return this.#toolRegistry;
	}

	/** Current stable base system prompt. */
	get baseSystemPrompt(): string[] {
		return this.#baseSystemPrompt;
	}

	/**
	 * Replaces the controller-owned base prompt and its sources without applying them to the agent.
	 * Pass the sources built with `prompt`; a prompt built before an appended memory promotion keeps
	 * the current sources, since promotion only appends a block.
	 */
	restoreBaseSystemPrompt(
		prompt: string[],
		sources: SystemPromptSources | undefined,
		options?: { apply?: boolean },
	): void {
		this.#baseSystemPrompt = prompt;
		this.#systemPromptSources = sources;
		if (options?.apply) this.#applyAgentSystemPrompt(prompt);
	}

	/** Sources committed with the base prompt; appended blocks (memory promotion) keep them valid. */
	get systemPromptSources(): SystemPromptSources | undefined {
		return this.#systemPromptSources;
	}

	/** Tool commands the current base system prompt lists. */
	get promptToolCommands(): PromptToolCommands {
		return this.#basePromptToolCommands;
	}

	/**
	 * Pushes `base` to the agent as the effective system prompt, unless an active
	 * per-turn {@link #turnSystemPromptOverride} takes precedence. Every base
	 * rebuild applies its result through here so a mid-turn rebuild preserves the
	 * override.
	 */
	#applyAgentSystemPrompt(base: string[]): void {
		this.#host.agent.setSystemPrompt(this.#turnSystemPromptOverride ?? base);
	}

	/**
	 * Registers the per-turn `before_agent_start` system-prompt override and
	 * applies it to the agent. Base rebuilds during the turn preserve it until
	 * {@link clearTurnSystemPromptOverride}.
	 */
	setTurnSystemPromptOverride(prompt: string[], base: string[]): void {
		this.#turnSystemPromptOverride = prompt;
		this.#lastTurnSystemPromptOverride = { prompt, base };
		this.#host.agent.setSystemPrompt(prompt);
	}

	/**
	 * The base prompt a system prompt the agent sent was built from: the hook's input when it is a
	 * per-turn override, else the prompt itself, since every other prompt applied to the agent is a base.
	 */
	baseOfSystemPrompt(prompt: string[]): string[] {
		return prompt === this.#lastTurnSystemPromptOverride?.prompt ? this.#lastTurnSystemPromptOverride.base : prompt;
	}

	/**
	 * Drops the active per-turn override. Turn-end `finally` leaves the override on the
	 * agent so idle-time `/compact`, handoff, and `/btw` share that turn's cached prefix;
	 * pass `{ applyBase: true }` on the next turn's commit when no override is returned.
	 */
	clearTurnSystemPromptOverride(options?: { applyBase?: boolean }): void {
		this.#turnSystemPromptOverride = undefined;
		if (options?.applyBase) this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
	}

	/** The live skill registry: what `skill://` and `/skill:` resolve. */
	get skills(): Skill[] {
		return this.#skills;
	}

	/** Skill names extensions hid from the `<skills>` listing and skill notices; still loadable. */
	get hiddenSkillNames(): ReadonlySet<string> {
		return this.#hiddenSkillNames;
	}

	/** Captures the live hides and the hides rendered by the committed base; undefined means both are empty. */
	snapshotSkillVisibility(): SkillVisibilitySnapshot | undefined {
		const promptHiddenNames = this.#promptSurface.hiddenSkillNames;
		if (this.#hiddenSkillNames.size === 0 && promptHiddenNames.size === 0) return undefined;
		return { hiddenNames: this.#hiddenSkillNames, promptHiddenNames };
	}

	/**
	 * Hides (or shows again) skill `name` in the `<skills>` listing and skill notices, for this session
	 * only. The listing follows at the next allowed fold; a skill shown again meanwhile is announced by
	 * the skill notice.
	 */
	setSkillHidden(name: string, hidden: boolean): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			if (this.#hiddenSkillNames.has(name) === hidden) return;
			const next = new Set(this.#hiddenSkillNames);
			if (hidden) next.add(name);
			else next.delete(name);
			this.#hiddenSkillNames = next;
			await this.proposeHeadRefresh();
		});
	}

	/**
	 * Forgets every skill hidden in the previous logical session (`/new`, session switch, tree navigation).
	 * The prompt's snapshot is left alone: a path that rebuilds the prompt syncs it, and one that does not
	 * (a branch) announces the re-shown skills through the skill notice.
	 */
	clearHiddenSkills(): void {
		this.#restoredPromptHiddenSkillNames = undefined;
		this.#hiddenSkillNames = NO_HIDDEN_SKILLS;
	}

	/** Whether {@link refreshSkills} rediscovers the list; false when it was fixed at creation (a subagent's). */
	get skillsReloadable(): boolean {
		return this.#skillsReloadable;
	}

	/**
	 * Stores a re-pointed fixed skill list (see `rediscoverSkills`): lookups follow at once, the
	 * prompt's skill list at the next allowed fold.
	 */
	async replaceSkills(skills: readonly Skill[]): Promise<void> {
		this.#skills = [...skills];
		if (this.#publishesSkills && this.#host.agentKind() === "main") {
			setActiveSkills(this.#skills);
		}
		await this.proposeHeadRefresh();
		this.#host.notifyCommandMetadataChanged();
	}

	/** Runs `rediscover`, or joins the rediscovery already in flight, so concurrent misses share one pass. */
	shareSkillRediscovery(rediscover: () => Promise<readonly Skill[]>): Promise<readonly Skill[]> {
		this.#skillsRediscovery ??= rediscover().finally(() => {
			this.#skillsRediscovery = undefined;
		});
		return this.#skillsRediscovery;
	}

	/**
	 * Skills rediscovered for a `skill://` name the list lacks (one created or installed since the
	 * list was taken, or a typo): joins a pass in flight, else starts one unless another such miss
	 * started one within {@link UNKNOWN_SKILL_REDISCOVERY_INTERVAL_MS}. Undefined when skipped.
	 */
	rediscoverSkillsForUnknownName(): Promise<readonly Skill[]> | undefined {
		if (!this.#skillsRediscovery) {
			const now = Date.now();
			if (now < this.#nextUnknownSkillRediscovery) return undefined;
			this.#nextUnknownSkillRediscovery = now + UNKNOWN_SKILL_REDISCOVERY_INTERVAL_MS;
		}
		return this.shareSkillRediscovery(() => this.#adoptNewSkills());
	}

	/**
	 * Discovers this session's skills again and adopts them when they differ from the list (a skill
	 * added, or one removed, which a stale-skill miss joining this pass must see gone); otherwise the
	 * list and the process snapshot stay as they were. The base prompt is not rebuilt here: a rebuild
	 * re-reads rules and context files, and a read-only miss must not invalidate the prompt cache.
	 * The process snapshot follows only while it is this session's list, so another session's stays
	 * published, and never for a session that does not publish its skills.
	 */
	#adoptNewSkills(): Promise<readonly Skill[]> {
		return this.runToolRegistryMutation(async () => {
			clearPluginRootsAndCaches();
			resetCapabilities();
			const { discovered, skillsSettings } = await this.#discoverSkills();
			const held = new Set(this.#skills.map(skill => `${skill.name}\0${skill.filePath}`));
			if (
				discovered.skills.length === this.#skills.length &&
				discovered.skills.every(skill => held.has(`${skill.name}\0${skill.filePath}`))
			) {
				return this.#skills;
			}
			const published = this.#publishesSkills && getActiveSkills() === this.#skills;
			this.#skills = discovered.skills;
			this.#skillWarnings = discovered.warnings;
			this.#skillsSettings = skillsSettings;
			if (published) setActiveSkills(this.#skills);
			this.#host.notifyCommandMetadataChanged();
			return this.#skills;
		});
	}

	/** A fresh discovery of this session's skills, with the skills settings it ran under. */
	async #discoverSkills(): Promise<{ discovered: LoadSkillsResult; skillsSettings: SkillsSettings }> {
		const skillsSettings = cfgSkills.get(this.#host.settings);
		const discovered = await loadSkills({
			...skillsSettings,
			cwd: this.#host.sessionManager.getCwd(),
			disabledExtensions: cfgDisabledExtensions.get(this.#host.settings),
			extensionRoots: this.#host.effectiveExtensionRoots(),
		});
		return {
			discovered: { ...discovered, skills: withExplicitSkills(discovered.skills, this.#explicitSkills) },
			skillsSettings,
		};
	}

	/** Diagnostics produced while loading the current skills. */
	get skillWarnings(): SkillWarning[] {
		return this.#skillWarnings;
	}

	/** Settings snapshot used for the current skill discovery. */
	get skillsSettings(): SkillsSettings | undefined {
		return this.#skillsSettings;
	}

	/**
	 * Skill-URI hint visibility (see {@link #promptSurface}). Tools read this
	 * instead of the live `skillful` setting so the provider tool prefix stays
	 * byte-stable between system-prompt rebuilds.
	 *
	 * Inside a rebuild frame ({@link #promptSurfaceScope}) this returns the
	 * candidate so the rendered prompt and computed signature see the new
	 * state; outside, the committed snapshot.
	 */
	get skillHintVisible(): boolean {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).skillHintVisible;
	}

	/**
	 * Whether `grep`/`glob`/`bash` descriptions point at `find` (see
	 * {@link #promptSurface}); the candidate inside a rebuild frame. Withdrawing
	 * `find` while the cache is warm leaves these descriptions as the committed
	 * head rendered them until a fold absorbs the change.
	 */
	get findHintVisible(): boolean {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).findHintVisible;
	}

	/**
	 * Eval preludes the system prompt and eval description advertise (see
	 * {@link #promptSurface}); the candidate inside a rebuild frame.
	 */
	get advertisedEvalPreludes(): readonly EvalPreludeDefinition[] {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).evalPreludes;
	}

	/**
	 * User-tagged model agents the task description advertises (see
	 * {@link #promptSurface}); the candidate inside a rebuild frame.
	 */
	get advertisedSessionAgents(): readonly AgentDefinition[] {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).sessionAgents;
	}
	/**
	 * Per-call model roles the task/eval descriptions advertise (see
	 * {@link #promptSurface}); the candidate inside a rebuild frame.
	 */
	get advertisedPerCallModel(): PerCallModelAdvertisement {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).perCallModelAdvertisement;
	}

	/**
	 * Tool names the eval description advertises (see {@link #promptSurface});
	 * the candidate inside a rebuild frame. Tools enabled since the last rebuild
	 * stay callable from cells and ride the mount notice until a rebuild absorbs them.
	 */
	get advertisedEvalToolNames(): readonly string[] {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).evalToolNames;
	}

	/** Derives the candidate surface without publishing it. */
	#derivePromptSurface(): PromptSurface {
		return {
			hiddenSkillNames: this.#restoredPromptHiddenSkillNames ?? this.#hiddenSkillNames,
			skillHintVisible: cfgSkillful.get(this.#host.settings) === true && this.#promptSkills.length > 0,
			findHintVisible: this.getEnabledToolNames().includes("find"),
			evalPreludes: this.#host.evalPreludes(),
			sessionAgents: this.#host.sessionAgents(),
			// Eval-bound tools stay callable by name; their namespaces advertise them.
			evalToolNames: this.getEvalBridgeToolNames().filter(name => !this.#evalBoundNames.has(name)),
			perCallModelAdvertisement: getPerCallModelAdvertisement(
				this.#host.settings,
				this.#host.model(),
				this.#host.modelRegistry,
			),
			// A copy: the committed snapshot must not follow a source that mutates its map.
			mcpInstructions: new Map(this.#getMcpServerInstructions?.()),
			mcpRoutes: this.#mountedMCPRouteSignature(),
			securityEnabled: cfgSecurityEnabled.get(this.#host.settings) === true,
			modelPrompt: this.#modelPromptKey(),
		};
	}

	#modelPromptKey(): string | undefined {
		const model = this.#host.model();
		if (!model) return undefined;
		const settings = this.#host.settings;
		const id = formatModelString(model);
		const template = matchModelPattern(systemPromptTemplatePatterns.get(settings), id) ?? "";
		const shown = cfgIncludeModelInPrompt.get(settings) ? id : "";
		const inline = shouldInlineToolDescriptors(cfgInlineToolDescriptors.get(settings), model.id);
		// JSON keeps instruction text from colliding with the separator.
		const instructions = JSON.stringify(this.#modelInstructions?.(model) ?? []);
		return `${shown}|${resolveDelegationBias(model)}|${inline}|${template}|${instructions}`;
	}

	/** The bounded mounted-MCP projection the route guidance renders: labels, command names, omission flag. */
	#mountedMCPRouteSignature(): string {
		const projection = projectMountedMCPToolCommandGuidance(
			collectMountedMCPToolRoutes(this.#toolCommands ? listUngroupedToolCommands(this.#toolCommands) : []),
		);
		const commands = this.#toolCommands ? mountedMCPCommands(this.#toolCommands) : [];
		return (
			JSON.stringify({
				mappings: projection.mappings.map(mapping => [mapping.label, mapping.path] as const),
				hasOmittedMappings: projection.hasOmittedMappings,
				commands: commands.map(command => [command.name, command.tree.size] as const),
			}) ?? "{}"
		);
	}
	/** Drops cached per-session ACP `allow_always`/`reject_always` decisions. */
	clearAcpPermissionDecisions(): void {
		this.#acpPermissionDecisions.clear();
	}

	/** Drops cached ACP decisions and re-wraps active tools after the client changes. */
	refreshAcpPermissionGates(): void {
		this.#acpPermissionDecisions.clear();
		const activeTools = this.getActiveToolNames()
			.map(name => this.#toolRegistry.get(name))
			.filter((tool): tool is AgentTool => tool !== undefined)
			.map(tool => this.#wrapToolForAcpPermission(tool));
		this.#host.agent.setTools(activeTools);
	}

	#getActiveNonMCPToolNames(): string[] {
		return this.getEnabledToolNames().filter(name => !isMCPToolName(name) && this.#toolRegistry.has(name));
	}

	/** Names of tools currently exposed at the top level. */
	getActiveToolNames(): string[] {
		return this.#host.agent.state.tools.map(t => t.name);
	}
	/** Enabled top-level and tool command names. */
	getEnabledToolNames(): string[] {
		// Union live mounts so commands mounted out-of-band (plugins writing
		// to toolCommands state directly) survive the next apply.
		const mountedNames = this.#toolCommands?.mountedNames;
		const base = this.#enabledToolNames.size > 0 ? [...this.#enabledToolNames] : this.getActiveToolNames();
		if (!mountedNames || mountedNames.size === 0) return base;
		return [...new Set([...base, ...mountedNames])];
	}

	/** Tool command state while the active `bash` tool runs the commands; undefined while tools present top-level. */
	get activeToolCommands(): ToolCommandState | undefined {
		if (!this.#toolCommands || !toolCommandHostAvailable(this.#builtInToolNames, this.#hasNativeTool)) {
			return undefined;
		}
		return this.getActiveToolNames().includes("bash") ? this.#toolCommands : undefined;
	}

	/** Names currently presented as tool commands. */
	getMountedToolCommandNames(): string[] {
		return [...(this.#toolCommands?.mountedNames ?? [])];
	}

	/** Enabled MCP tools presented as eval namespace methods (`mcp.evalNamespaces`); the SDK builds their preludes. */
	getEvalBoundToolNames(): string[] {
		return [...this.#evalBoundNames];
	}

	/** Whether the edit tool is registered. */
	get hasEditTool(): boolean {
		return this.#toolRegistry.has("edit");
	}

	/**
	 * Looks up a registered tool by its canonical name.
	 *
	 * An unmatched `mcp__` name is retried under its canonical registry keys: the
	 * identity prompt primes the Claude Code spelling `mcp__<server>__<tool>`
	 * while `createMCPToolName` mints a single separator, so the doubled form is
	 * a dead end for a tool the session does expose. That retry goes through the
	 * shared {@link resolveMCPToolAlias}, so an alias two registered tools both
	 * answer resolves to nothing here exactly as it does at dispatch — this
	 * method is public and also picks transcript renderers, so a first-match
	 * shortcut could render or return the wrong tool.
	 */
	getToolByName(name: string): AgentTool | undefined {
		const direct = this.#toolRegistry.get(name);
		if (direct) return direct;
		return resolveMCPToolAlias(name, candidate => this.#toolRegistry.get(candidate));
	}

	/**
	 * Looks up an enabled tool through the same ACP permission gate as direct calls.
	 *
	 * Accepts the spellings direct dispatch accepts: the canonical name and the
	 * Claude Code `mcp__<server>__<tool>` alias. The alias resolves in one
	 * {@link resolveMCPToolAlias} pass over every enabled tool (top-level plus
	 * tool commands), so an alias two enabled tools answer resolves to nothing.
	 */
	getToolForEvalBridge(name: string): AgentTool | undefined {
		const enabled = new Set(this.getEnabledToolNames());
		const named = resolveToolWireName(this.#toolRegistry, name);
		// A registered name never falls through to an alias guess, even when disabled.
		if (named) return enabled.has(named.name) ? this.#wrapToolForAcpPermission(named) : undefined;
		const alias = resolveMCPToolAlias(name, candidate =>
			enabled.has(candidate) ? this.#toolRegistry.get(candidate) : undefined,
		);
		return alias && this.#wrapToolForAcpPermission(alias);
	}

	/** Canonical and unambiguous wire names accepted by the eval bridge. */
	getEvalBridgeToolNames(): string[] {
		const names = new Set<string>();
		for (const name of this.getEnabledToolNames()) {
			const tool = this.#toolRegistry.get(name);
			if (!tool || !isEvalBridgeToolCallable(tool)) continue;
			names.add(name);
			if (tool.customWireName && resolveToolWireName(this.#toolRegistry, tool.customWireName) === tool) {
				names.add(tool.customWireName);
			}
		}
		return [...names];
	}

	/**
	 * Whether a registry entry came from a built-in factory.
	 *
	 * Resolves `customWireName` aliases too: a built-in tool may present on the
	 * wire under a different name (e.g. `edit` exposes itself as `apply_patch` in
	 * apply_patch mode), and tool cards render the call under that wire name. An
	 * extension registering the literal alias name shadows it — the agent loop
	 * routes exact-name matches ahead of wire aliases — so a registered non-built-in
	 * tool with that name wins and the alias no longer counts as built-in.
	 */
	hasBuiltInTool(name: string): boolean {
		const tool = resolveToolWireName(this.#toolRegistry, name);
		return tool !== undefined && this.#builtInToolNames.has(tool.name);
	}

	/** Updates source provenance when a live registry entry is replaced or restored. */
	setToolBuiltIn(name: string, builtIn: boolean): void {
		if (builtIn) {
			this.#builtInToolNames.add(name);
		} else {
			this.#builtInToolNames.delete(name);
		}
	}

	/** Whether the live registry entry is owned by the RPC host. */
	hasRpcHostTool(name: string): boolean {
		return this.#rpcHostToolNames.has(name);
	}

	/** Whether the current MCP entry came from the manager snapshot. */
	hasMCPManagerTool(name: string): boolean {
		return this.#mcpManagerToolNames.has(name);
	}

	/** Restores manager ownership after a lifecycle registration rollback. */
	setMCPManagerTool(name: string, managerOwned: boolean): void {
		if (managerOwned) {
			this.#mcpManagerToolNames.add(name);
		} else {
			this.#mcpManagerToolNames.delete(name);
		}
	}

	/** Current extension-owned MCP entry retained across manager refreshes. */
	getExtensionMCPTool(name: string): AgentTool | undefined {
		return this.#extensionMcpTools.get(name);
	}

	/** Updates extension ownership when a lifecycle registration commits or rolls back. */
	setExtensionMCPTool(name: string, tool: AgentTool | undefined): void {
		if (!isMCPToolName(name)) return;
		if (tool) {
			this.#extensionMcpTools.set(name, tool);
			this.#mcpManagerToolNames.delete(name);
		} else {
			this.#extensionMcpTools.delete(name);
		}
	}

	/** Serializes every registry and presentation mutation for this session. */
	runToolRegistryMutation<T>(mutation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (this.#toolRegistryMutationScope.getStore()) return untilAborted(signal, mutation);
		const serialized = this.#toolRegistryMutationTail.then(() => {
			signal?.throwIfAborted();
			return this.#toolRegistryMutationScope.run(true, mutation);
		});
		const operation = untilAborted(signal, serialized);
		this.#toolRegistryMutationTail = serialized.then(
			() => undefined,
			() => undefined,
		);
		return operation;
	}

	/** Names of every registered tool. */
	getAllToolNames(): string[] {
		return Array.from(this.#toolRegistry.keys());
	}

	/**
	 * Full metadata for every registered tool, including source provenance.
	 *
	 * Backs the `getAllTools()` ExtensionAPI method. Returns {@link ToolInfo}
	 * objects (not bare names) so extensions authored against upstream
	 * `@earendil-works/pi-coding-agent` — which promises `ToolInfo[]` — can read
	 * `sourceInfo.source` unchanged.
	 */
	getAllToolInfos(): ToolInfo[] {
		return Array.from(this.#toolRegistry, ([name, tool]) => {
			const source = this.#builtInToolNames.has(name)
				? "builtin"
				: isMCPToolName(name)
					? "mcp"
					: this.#rpcHostToolNames.has(name)
						? "sdk"
						: "extension";
			const sourceInfo: SourceInfo = {
				path: registeredFilesystemSourcePath(this.#host.extensionRunner(), name) ?? `<${source}:${name}>`,
				source,
				scope: "temporary",
				origin: "top-level",
			};
			const info: ToolInfo = {
				name,
				// Lazy: some descriptions are rendered on read (eval); listing tools must not pay for that.
				get description() {
					return tool.description;
				},
				// `ToolInfo` is public and mutable: an assignment replaces the getter with a plain value.
				set description(value) {
					Object.defineProperty(this, "description", {
						value,
						writable: true,
						enumerable: true,
						configurable: true,
					});
				},
				parameters: tool.parameters,
				sourceInfo,
			};
			// MCP-backed tools (MCPTool and its adapters) carry the
			// server, original name and read-only annotation; expose them so
			// extensions can act on the hint the runtime already keeps.
			const mcp = tool as { mcpServerName?: unknown; mcpToolName?: unknown; mcpReadOnlyHint?: unknown };
			if (typeof mcp.mcpServerName === "string") info.mcpServerName = mcp.mcpServerName;
			if (typeof mcp.mcpToolName === "string") info.mcpToolName = mcp.mcpToolName;
			if (typeof mcp.mcpReadOnlyHint === "boolean") info.mcpReadOnlyHint = mcp.mcpReadOnlyHint;
			return info;
		});
	}

	#wrapRuntimeTool(tool: AgentTool): AgentTool {
		const wrapped = wrapToolWithMetaNotice(tool);
		const extensionRunner = this.#host.extensionRunner();
		return extensionRunner ? new ExtensionToolWrapper(wrapped, extensionRunner) : wrapped;
	}

	/** Installs and activates the ephemeral vibe tool set. */
	activateVibeTools(baseToolNames: string[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const createVibeTools = this.#createVibeTools;
			if (!createVibeTools) {
				throw new Error("Vibe tools are unavailable in this session.");
			}

			const tools = createVibeTools();
			const vibeToolNames = tools.map(tool => tool.name);
			if (new Set(vibeToolNames).size !== vibeToolNames.length) {
				throw new Error("Vibe tool names must be unique.");
			}

			for (const tool of tools) {
				if (this.#toolRegistry.has(tool.name)) continue;
				this.#toolRegistry.set(tool.name, this.#wrapRuntimeTool(tool));
				this.#builtInToolNames.add(tool.name);
				this.#installedVibeToolNames.add(tool.name);
			}

			await this.#applyActiveToolsByName([...new Set([...baseToolNames, ...vibeToolNames])]);
		});
	}

	/** Uninstalls vibe tools and activates the replacement set. */
	deactivateVibeTools(nextToolNames: string[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			this.#uninstallVibeTools();
			await this.#applyActiveToolsByName([
				...nextToolNames,
				...(this.#vibeDeferredMcpRefresh ? this.#mcpManagerToolNames : []),
			]);
			this.#vibeDeferredMcpRefresh = false;
		});
	}

	/** Removes vibe tools without restoring a source-session snapshot. */
	removeVibeToolsPreservingActive(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const removed = new Set(this.#installedVibeToolNames);
			this.#uninstallVibeTools();
			const nextEnabled = this.getEnabledToolNames().filter(name => !removed.has(name));
			await this.#applyActiveToolsByName([
				...nextEnabled,
				...(this.#vibeDeferredMcpRefresh ? this.#mcpManagerToolNames : []),
			]);
			this.#vibeDeferredMcpRefresh = false;
		});
	}

	#uninstallVibeTools(): void {
		for (const name of this.#installedVibeToolNames) {
			this.#toolRegistry.delete(name);
			this.#builtInToolNames.delete(name);
		}
		this.#installedVibeToolNames.clear();
	}

	#getEditModeSession() {
		return {
			settings: this.#host.settings,
			getActiveModelString: () => {
				const model = this.#host.model();
				return model ? formatModelString(model) : undefined;
			},
		} as const;
	}

	/** Resolves the edit mode for the active model and settings; `"none"` when the edit tool is disabled. */
	resolveActiveEditMode(): EditModeSetting {
		return resolveEditMode(this.#getEditModeSession());
	}

	/** Enabled MCP tools in their current presentation partition. */
	getSelectedMCPToolNames(): string[] {
		// Every connected MCP tool is enabled; presentation (top-level vs tool command) is
		// decided by loadMode. Return the enabled MCP tools in the current set.
		return this.getEnabledToolNames().filter(name => isMCPToolName(name) && this.#toolRegistry.has(name));
	}

	/**
	 * Wrap a tool with a permission-gate proxy when an ACP client is connected.
	 * Only wraps tools whose name is in PERMISSION_REQUIRED_TOOLS and only when
	 * the bridge exposes `requestPermission`. No-ops for all other cases.
	 *
	 * Bash follows its own approval resolution, including pattern allows, denials,
	 * and critical overrides. The schema's implicit yolo default retains ACP's
	 * client permission gate for unmatched bash commands; explicitly selecting
	 * yolo opts out. Other tools keep their existing ACP gate behavior.
	 */
	#wrapToolForAcpPermission<T extends AgentTool>(tool: T): T {
		const bridge = this.#host.clientBridge();
		// Match the capability+method gating pattern used by read/write/bash.
		if (!bridge?.capabilities.requestPermission || !bridge.requestPermission) return tool;
		if (PERMISSION_REQUIRED_TOOLS[tool.name] !== true) return tool;
		// Default-config ACP sessions still ask for executable calls even though
		// the schema defaults to yolo; explicit yolo is an intentional opt-in.
		if (tool.name !== "bash" && this.#isExplicitAutoApproveMode()) {
			const userPolicies: Record<string, unknown> = cfgToolsApproval.get(this.#host.settings);
			const toolPolicy = userPolicies[tool.name];
			if (!toolPolicy || toolPolicy === "allow") return tool;
		}
		return new Proxy(tool, {
			get: (target, prop) => {
				if (prop !== "execute") return target[prop as keyof T];
				return async (
					toolCallId: string,
					args: unknown,
					signal: AbortSignal | undefined,
					onUpdate: never,
					ctx: AgentToolContext | undefined,
				) => {
					const restrictions = approvalRestrictions(this.#host.settings, this.#host.sessionManager.getCwd());
					// A restricted call is approved per call: a remembered ACP answer never covers it.
					let cacheable = restrictedFolderReason(target, args, restrictions) === undefined;
					const explicitAutoApprove = this.#isExplicitAutoApproveMode();
					const { approvalMode, userPolicies } = resolveApprovalFromContext({
						autoApprove: this.#autoApprove,
						settings: this.#host.settings,
					});
					const mode = approvalMode === "yolo" && !explicitAutoApprove ? "always-ask" : approvalMode;
					const acpResolved = resolveApproval(
						target,
						isRecord(args) ? { ...args } : args,
						mode,
						userPolicies,
						getApprovalGrants(this.#host.settings.getAgentDir(), this.#host.sessionManager.getSessionId()),
						restrictions,
						ctx,
					);
					if (acpResolved.policy === "deny") throw denyError(acpResolved, target.name);
					if (target.name === "bash") {
						if (acpResolved.policy === "allow") {
							return await target.execute(toolCallId, args as never, signal, onUpdate, ctx as never);
						}
						// A prompt forced by a critical command or an explicit pattern
						// remains per-call, even after the client selects Always allow.
						cacheable = !acpResolved.override;
					}
					const permissionIntent = getPermissionIntent(target.name, args);
					if (!permissionIntent) {
						return await target.execute(toolCallId, args as never, signal, onUpdate, ctx as never);
					}
					// Preserve the exact arguments authorized by a selected or
					// persisted ACP grant; inner handlers may mutate `args` in place.
					const approvedCtx = (ctx ? { ...ctx, acpApprovedArgs: structuredCloneJSON(args) } : ctx) as never;
					const command =
						target.name === "bash" && args && typeof args === "object" && !Array.isArray(args)
							? stringProperty(args, "command")
							: undefined;
					const commandContent = command
						? [{ type: "content" as const, content: { type: "text" as const, text: `$ ${command}` } }]
						: undefined;
					// Short-circuit on persisted decisions.
					const persisted = cacheable ? this.#acpPermissionDecisions.get(permissionIntent.cacheKey) : undefined;
					if (persisted === "reject_always") {
						throw new ToolError(`Tool call rejected by user (preference)`);
					}
					if (signal?.aborted) {
						throw new ToolAbortError("Permission request cancelled");
					}
					if (cfgToolInterceptorEnabled.get(this.#host.settings)) {
						const aliases = [acpResolved.policyKey, target.customWireName].filter(
							(alias): alias is string => typeof alias === "string" && alias.length > 0 && alias !== target.name,
						);
						const interception = await untilAborted(signal, () =>
							checkToolInterception(target.name, args, {
								availableTools: ctx?.toolNames ?? this.getActiveToolNames(),
								toolAliases: aliases,
								policy: persisted === "allow_always" ? "allow" : "prompt",
								rules: cfgToolInterceptorRules.get(this.#host.settings),
								judge: () => this.#host.extensionRunner()?.getJudge("tool-interceptor", this.#host.settings),
								timeoutMs: cfgJudgmentAttemptTimeoutMs.get(this.#host.settings),
								warnScope: this.#host.settings,
								signal,
							}),
						);
						if (interception.block) {
							throw denyError(
								{
									policy: "deny",
									tier: acpResolved.tier,
									override: true,
									source: "tool",
									reason: formatInterceptionDenyReason(interception),
									...(acpResolved.policyKey ? { policyKey: acpResolved.policyKey } : {}),
								},
								target.name,
							);
						}
					}
					if (persisted === "allow_always") {
						return await target.execute(toolCallId, args as never, signal, onUpdate, approvedCtx);
					}
					if (ctx?.approvalUnavailable) {
						throw new ToolError(`Tool "${target.name}" requires approval, but ${ctx.approvalUnavailable}.`);
					}
					let settleApproval: (approved: boolean, reason?: string) => Promise<void> = async () => {};
					try {
						const outcome = await requestPermissionWithSteering(
							this.#host,
							signal,
							ctx,
							requestSignal =>
								this.#host.waitForUser(() =>
									bridge.requestPermission!(
										{
											toolCallId,
											toolName: target.name,
											title: permissionIntent.title,
											...(target.name === "bash" ? { kind: "execute" } : {}),
											status: "pending",
											rawInput: args,
											...(commandContent ? { content: commandContent } : {}),
											locations: extractPermissionLocations(
												args,
												this.#host.sessionManager.getCwd(),
												permissionIntent.paths,
											),
										},
										PERMISSION_OPTIONS,
										requestSignal,
									),
								),
							async () => {
								settleApproval = await this.#announceAcpApproval(
									toolCallId,
									target.name,
									mode,
									acpResolved.reason,
									permissionIntent.title,
									ctx,
								);
							},
						);
						if (outcome.outcome === "cancelled") throw new ToolAbortError("Permission request cancelled");
						const selectedOption = PERMISSION_OPTIONS_BY_ID.get(outcome.optionId);
						if (!selectedOption) {
							throw new ToolError(`Tool permission response used unknown option ID: ${outcome.optionId}`);
						}
						if (cacheable && selectedOption.kind === "allow_always") {
							this.#acpPermissionDecisions.set(permissionIntent.cacheKey, "allow_always");
						} else if (cacheable && selectedOption.kind === "reject_always") {
							this.#acpPermissionDecisions.set(permissionIntent.cacheKey, "reject_always");
						}
						if (selectedOption.kind === "reject_once" || selectedOption.kind === "reject_always") {
							throw new ToolError(`Tool call rejected by user (${target.name})`);
						}
					} catch (error) {
						await settleApproval(false, error instanceof Error ? error.message : String(error));
						throw error;
					}
					await settleApproval(true);
					return await target.execute(toolCallId, args as never, signal, onUpdate, approvedCtx);
				};
			},
		}) as T;
	}

	#isExplicitAutoApproveMode(): boolean {
		return (
			this.#autoApprove ||
			(cfgToolsApprovalMode.isConfigured(this.#host.settings) &&
				cfgToolsApprovalMode.get(this.#host.settings) === "yolo")
		);
	}

	/**
	 * Records an ACP permission wait in the session journal and reports it to extensions as
	 * `tool_approval_requested`, returning the reporter for its resolution, so journal readers and
	 * status/hook extensions see the wait the same way they see the interactive gate in
	 * `ExtensionToolWrapper`. The requested record is on disk before this returns, so before the
	 * client's dialog opens; journal reasons are redacted like the interactive gate's. Neither event
	 * emission is awaited: a handler that holds its turn must not delay the client's dialog or the
	 * approved call. The runner's per-extension delivery order still hands each extension the
	 * resolution after the request. The ACP client owns the dialog, so the event is not `answerable`
	 * and its prompt is the client's title.
	 */
	async #announceAcpApproval(
		toolCallId: string,
		toolName: string,
		approvalMode: ApprovalMode,
		reason: string | undefined,
		title: string,
		ctx: AgentToolContext | undefined,
	): Promise<(approved: boolean, reason?: string) => Promise<void>> {
		const records = this.#host.sessionManager;
		const secrets = ctx?.toolSecrets;
		const requestedReason = reason === undefined ? undefined : (secrets?.sanitizeText(reason) ?? reason);
		await recordToolApprovalRequested(records, {
			toolCallId,
			...(ctx?.parentToolCallId !== undefined && { parentToolCallId: ctx.parentToolCallId }),
			toolName,
			approvalMode,
			...(requestedReason ? { reason: requestedReason } : {}),
		});
		const recordResolved = async (approved: boolean, resolvedReason: string | undefined): Promise<void> => {
			const journalReason =
				resolvedReason === undefined ? undefined : (secrets?.sanitizeText(resolvedReason) ?? resolvedReason);
			await recordToolApprovalResolved(records, {
				toolCallId,
				toolName,
				approved,
				...(journalReason ? { reason: journalReason } : {}),
				by: "local",
			});
		};
		const runner = this.#host.extensionRunner();
		if (!runner?.hasHandlers("tool_approval_requested") && !runner?.hasHandlers("tool_approval_resolved")) {
			return recordResolved;
		}
		const sessionId = this.#host.sessionManager.getSessionId();
		const approvalId = crypto.randomUUID();
		const report = (event: ToolApprovalRequestedEvent | ToolApprovalResolvedEvent): void => {
			runner.emit(event).catch(error => {
				logger.warn("Failed to emit ACP approval event", { type: event.type, toolCallId, error: String(error) });
			});
		};
		report({
			type: "tool_approval_requested",
			sessionId,
			approvalId,
			toolCallId,
			toolName,
			...(reason ? { reason } : {}),
			approvalMode,
			prompt: { full: title, compact: title },
			safetyChecks: false,
			answerable: false,
		});
		return async (approved, resolvedReason) => {
			report({
				type: "tool_approval_resolved",
				sessionId,
				approvalId,
				toolCallId,
				toolName,
				approved,
				...(resolvedReason ? { reason: resolvedReason } : {}),
				by: "local",
			});
			await recordResolved(approved, resolvedReason);
		};
	}

	/** Applies an enabled tool set and reconciles its tool command partition. */
	applyActiveToolsByName(toolNames: string[], signal?: AbortSignal): Promise<void> {
		return this.runToolRegistryMutation(() => this.#applyActiveToolsByName(toolNames, undefined, signal), signal);
	}

	/**
	 * Applies an enabled tool set: executable tools follow at once; the head folds only when
	 * `foldCause` is given or a fold is allowed (see {@link #headFoldAllowed}), else the change is held.
	 */
	async #applyActiveToolsByName(
		toolNames: string[],
		foldCause?: string,
		signal?: AbortSignal,
		leavingPlanMode = false,
	): Promise<void> {
		const force = foldCause !== undefined;
		signal?.throwIfAborted();
		// Special tools are never selected: their presentation follows the command
		// transport and whether each has something to act on.
		toolNames = normalizeToolNames(toolNames).filter(name => !SPECIAL_TOOL_NAMES.has(name));
		// Goal mode may have been enabled after session creation, leaving the
		// registry without `goal`. Register it before resolving the selection so
		// `#enterGoalMode`'s `[...tools, "goal"]` request is honored instead of
		// silently dropped (issue #9444).
		if (toolNames.includes("goal") && !this.#toolRegistry.has("goal")) {
			const goalRegistration = this.#ensureGoalRegistered?.();
			if (goalRegistration) await untilAborted(signal, goalRegistration);
		}
		const selectedTools = presentationOrder(toolNames, this.#builtInToolNames).flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [{ name, tool }] : [];
		});
		// Tool commands run inside the `bash` tool: mounting engages only while it
		// is enabled and a tool that can run them is still there; every mountable
		// tool presents top-level otherwise.
		const commandTransportActive =
			this.#toolCommands !== undefined &&
			toolCommandHostAvailable(this.#builtInToolNames, this.#hasNativeTool) &&
			selectedTools.some(({ name }) => name === "bash");
		const isPresentationPinned = (name: string): boolean =>
			this.#presentationPinnedToolNames?.has(name) === true || this.#runtimeSelectedToolNames?.has(name) === true;
		// The setting, not a pin, decides MCP presentation: with `eval` (essential, so
		// never mounted) selected, `mcp.evalNamespaces` replaces both surfaces with eval
		// namespaces, and servers above `mcp.namespaceThreshold` gain one beside their
		// bash command while leaving the top-level list.
		const evalSelected = selectedTools.some(({ name }) => name === "eval");
		const exclusive = evalSelected && this.#bindsMcpToEval?.() === true;
		const namespaced = namespacedMCPToolNames(
			selectedTools.map(({ tool }) => tool),
			this.#mcpNamespaceThreshold?.() ?? 0,
		);
		const evalBound = new Set(
			evalSelected
				? selectedTools
						.filter(({ name, tool }) => isEvalNamespaceTool(tool) && (exclusive || namespaced.has(name)))
						.map(({ name }) => name)
				: [],
		);
		const mountEligible = selectedTools.filter(
			({ name, tool }) =>
				this.#toolCommands !== undefined &&
				!(exclusive && evalBound.has(name)) &&
				!isPresentationPinned(name) &&
				isMountableAsToolCommand(tool),
		);
		const mountNames = new Set(commandTransportActive ? mountEligible.map(({ name }) => name) : []);
		const transportDemotedNames = new Set(
			commandTransportActive ? [] : mountEligible.filter(({ name }) => !evalBound.has(name)).map(({ name }) => name),
		);
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		for (const { name, tool } of selectedTools) {
			if (mountNames.has(name) || evalBound.has(name)) continue;
			tools.push(this.#wrapToolForAcpPermission(tool));
			validToolNames.push(name);
		}
		if (!commandTransportActive) {
			// A restore that leaves plan mode builds the roster plan mode is leaving for, while plan state still guards `write`.
			const planModeEnabled = !leavingPlanMode && this.#host.planModeEnabled();
			for (const name of SPECIAL_TOOL_NAMES) {
				const special = this.#toolRegistry.get(name);
				if (!special || !specialToolApplies(name, { tools, planModeEnabled })) continue;
				tools.push(this.#wrapToolForAcpPermission(special));
				validToolNames.push(name);
			}
		}

		const previousMounted = new Set(this.#toolCommands?.mountedNames ?? []);
		const previousPresented = this.#livePresentedMounts();
		const previousActiveToolNames = this.getActiveToolNames();
		const previousEnabledToolNames = this.#enabledToolNames;
		const previousEvalBoundNames = this.#evalBoundNames;
		const previousTransportDemotedNames = this.#transportDemotedNames;
		this.#enabledToolNames = new Set([...validToolNames, ...mountNames, ...evalBound]);
		this.#evalBoundNames = evalBound;
		this.#transportDemotedNames = transportDemotedNames;
		this.#setMountedNames(mountNames);
		this.#setActiveToolNames?.(validToolNames);

		// Executable tools follow live state at once; the wire head only moves at a fold.
		const candidate = this.#derivePromptSurface();
		const mountedTools = [...mountNames].flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		const signature = this.#promptSurfaceScope.run(candidate, () =>
			this.#computeAppliedToolSignature(validToolNames, tools, mountedTools),
		);
		const changed = signature !== this.#headSignature;
		// `context.applyToolChangesImmediately` trades the cached prefix for tools that apply at once,
		// where the provider cannot carry the change after the prefix for free.
		const model = this.#host.model();
		const immediate =
			cfgApplyToolChangesImmediately.get(this.#host.settings) === true && !(model && this.#carries(model));
		const fold = (force || changed) && (this.#headFoldAllowed(force) || immediate);
		// A new model's first head reuses the rendered prompt when nothing it renders from changed.
		const reusePrompt =
			foldCause === "model" && !changed && candidate.modelPrompt === this.#promptSurface.modelPrompt;
		let rendered: RenderedHead | undefined;
		try {
			if (fold && !reusePrompt && this.#rebuildSystemPrompt) {
				rendered = await untilAborted(signal, this.#renderHead(validToolNames, candidate, signature));
			}
			signal?.throwIfAborted();
		} catch (error) {
			this.#setMountedNames(previousMounted);
			this.#setActiveToolNames?.(previousActiveToolNames);
			this.#enabledToolNames = previousEnabledToolNames;
			this.#evalBoundNames = previousEvalBoundNames;
			this.#transportDemotedNames = previousTransportDemotedNames;
			throw error;
		}

		if (this.#host.isDisposed()) {
			this.#setMountedNames(previousMounted);
			this.#setActiveToolNames?.(previousActiveToolNames);
			this.#enabledToolNames = previousEnabledToolNames;
			this.#evalBoundNames = previousEvalBoundNames;
			this.#transportDemotedNames = previousTransportDemotedNames;
			return;
		}

		this.#notifyToolCommandMountDelta(previousPresented);
		const currentTools = this.#host.agent.state.tools;
		if (currentTools.length !== tools.length || currentTools.some((tool, index) => tool !== tools[index])) {
			this.#host.agent.setTools(tools);
		}
		this.#host.agent.setStandbyTools(standbyTools(this.#toolRegistry, validToolNames));
		if (rendered) {
			this.#commitHead(rendered, foldCause ?? "roster");
		} else if (fold) {
			// No prompt renderer, or a model switch that renders the same prompt: only the tool half moves.
			this.#headSignature = signature;
			if (!this.#rebuildSystemPrompt) this.#promptSurface = candidate;
			this.#commitHead(undefined, foldCause ?? "roster");
		} else if (changed) {
			this.#headDrift = true;
			this.#commitHead(undefined, "tool-change", true);
		}
		this.#stepNoticesDue = true;
	}

	/** Live presented command names mapped to the registry tools each stands for. */
	#collectPresentedMounts(): Map<string, readonly string[]> {
		const presented = new Map<string, readonly string[]>();
		if (!this.#toolCommands) return presented;
		const commandMembers = new Map(
			mountedMCPCommands(this.#toolCommands).map(command => [
				command.name,
				[
					...command.tree.members.map(member => member.tool.name),
					...command.tree.groups.flatMap(group => group.members.map(member => member.tool.name)),
				],
			]),
		);
		for (const { name } of toolCommandEntries(this.#toolCommands)) {
			presented.set(name, commandMembers.get(name) ?? [name]);
		}
		return presented;
	}

	/** Live presented mounts plus mounted names whose tools the registry already dropped, named as the last snapshot presented them. */
	#livePresentedMounts(): Map<string, readonly string[]> {
		const presented = this.#collectPresentedMounts();
		if (!this.#toolCommands) return presented;
		const snapshotOwner = new Map<string, string>();
		for (const [name, members] of this.#presentedMounts) {
			for (const member of members) snapshotOwner.set(member, name);
		}
		for (const name of this.#toolCommands.mountedNames) {
			if (this.#toolCommands.tools.has(name)) continue;
			const owner = snapshotOwner.get(name) ?? name;
			if (!presented.has(owner)) presented.set(owner, this.#presentedMounts.get(owner) ?? [name]);
		}
		return presented;
	}

	#setMountedNames(names: Iterable<string>): void {
		const mountedNames = this.#toolCommands?.mountedNames;
		if (!mountedNames) return;
		mountedNames.clear();
		for (const name of names) mountedNames.add(name);
	}

	#setBasePromptToolCommands({
		toolCommandCatalogNames = [],
		toolCommandHashes,
	}: Pick<BuildSystemPromptResult, "toolCommandCatalogNames" | "toolCommandHashes">): void {
		this.#basePromptToolCommands = new Map(
			toolCommandCatalogNames.map(name => [name, toolCommandHashes?.get(name) ?? null]),
		);
		this.#basePromptRoutedToolCommandNames = this.#routedSummaryToolCommandNames();
	}

	/** Mounted MCP commands the live route projection lists with their catalog summary. */
	#routedSummaryToolCommandNames(): ReadonlySet<string> {
		if (!this.#toolCommands) return new Set();
		const docsPlan = planToolCommandPromptDocs(
			this.#toolCommands,
			cfgToolsCommandDocs.get(this.#host.settings),
			cfgToolsCommandInline.get(this.#host.settings),
		);
		return new Set(
			projectMountedMCPToolCommandGuidance(
				collectMountedMCPToolRoutes(listUngroupedToolCommands(this.#toolCommands)),
			)
				.mappings.filter(mapping => docsPlan.catalog.has(mapping.name))
				.map(mapping => mapping.name),
		);
	}

	/**
	 * Whether the current head may be replaced now. `force` folds regardless (explicit user
	 * rebuilds and forced events); otherwise the host decides from the transcript, the model's
	 * cache state and the forced-event sequence.
	 */
	#headFoldAllowed(force: boolean): boolean {
		if (force) return true;
		const model = this.#host.model();
		if (!model) return true;
		const key = wireModelKey(model);
		const head = this.#heads.get(key);
		if (key !== this.#headModelKey) {
			// A model change not yet reconciled (a model-dependent tool reconciling first): the incoming
			// model's kept head decides, so a still-warm one is not overwritten.
			if (head) return this.#host.headFoldAllowed(key, head.foldedAtSeq);
			const persisted = this.#host.persistedHead(model);
			return !persisted || this.#host.headFoldAllowed(key, this.#persistedFoldedAtSeq(persisted));
		}
		// A head no request has sent can be replaced for free.
		return !head || !this.#headSent(head) || this.#host.headFoldAllowed(key, head.foldedAtSeq);
	}

	/** Whether a request sent `head`, or captured it and is about to. */
	#headSent(head: CommittedHead): boolean {
		const inFlight = this.#inFlightHead;
		return (
			head.sent ||
			(inFlight?.modelKey === head.modelKey &&
				inFlight.promptHash === head.promptHash &&
				inFlight.foldedAtSeq === head.foldedAtSeq)
		);
	}

	/** Renders the base prompt for `activeToolNames` against `candidate`, without publishing anything. */
	async #renderHead(
		activeToolNames: string[],
		candidate: PromptSurface,
		signature: string,
	): Promise<RenderedHead | undefined> {
		const rebuildSystemPrompt = this.#rebuildSystemPrompt;
		if (!rebuildSystemPrompt) return undefined;
		const built = await this.#promptSurfaceScope.run(candidate, () =>
			rebuildSystemPrompt(activeToolNames, this.#toolRegistry, this.#toolCommands, candidate.hiddenSkillNames),
		);
		return { built, candidate, signature, activeToolNames };
	}

	/**
	 * Publishes a rendered head (or, without a renderer, the live tools alone) as the committed
	 * head for the current model: base prompt, pinned wire tools, and the surface the notices diff
	 * against. The only writer of a fold.
	 *
	 * `toolsOnly` moves just the tool half, on a model whose API carries mid-conversation tool
	 * changes ({@link carriesToolChanges}: Anthropic tool controls, OpenAI `additional_tools`): declared tools keep
	 * their pinned specs, and the prompt, the held drift and the fold sequence stay as they are.
	 */
	#commitHead(rendered: RenderedHead | undefined, cause: string, toolsOnly = false): void {
		const model = this.#host.model();
		const previous = model ? this.#heads.get(wireModelKey(model)) : undefined;
		if (toolsOnly) {
			if (!model || !previous || previous.modelKey !== this.#headModelKey || !this.#carries(model)) return;
			const wire = this.#host.agent.carryWireTools();
			// Declared tools keep their pinned specs, so they keep the parameters they were declared with.
			const head: CommittedHead = {
				...previous,
				wire,
				activeToolNames: this.getActiveToolNames(),
				parameterHashes: this.#declaredParameterHashes(wire, previous.parameterHashes),
				toolsHash: headHashes(previous.systemPrompt, wire).toolsHash,
			};
			this.#heads.set(head.modelKey, head);
			// The carry declares the roster; a declared tool's changed parameters, once told, still hold.
			this.#rosterAdvertised = { ...NO_ROSTER_DIFFERENCE, changed: this.#rosterAdvertised.changed };
			this.#host.onHeadFolded({ ...this.#foldOf(head), changed: false, cause });
			return;
		}
		if (rendered) {
			const { built } = rendered;
			this.#baseSystemPrompt = built.systemPrompt;
			this.#systemPromptSources = built.sources;
			this.#promptSurface = rendered.candidate;
			this.#headSignature = rendered.signature;
			this.#setBasePromptToolCommands(built);
			this.#host.clearMemoryPromotionSnapshot();
		}
		// Notice baselines follow only what a render (or a renderer-less head) actually declares.
		if (rendered || !this.#rebuildSystemPrompt) {
			this.#promptSkills = this.#skills;
		}
		this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
		const wire = this.#host.agent.commitWireTools();
		invalidateToolSchemaMetadata(this.#host.agent.state.tools);
		const head = this.#recordCommittedHead(wire, rendered?.activeToolNames ?? this.getActiveToolNames(), false);
		if (!head) return;
		// Only a replaced head some request sent can have moved sent bytes; a model's first head has
		// nothing to differ from (a model switch retires the inherited key on its own).
		const changed =
			previous !== undefined &&
			this.#headSent(previous) &&
			(previous.promptHash !== head.promptHash || previous.toolsHash !== head.toolsHash);
		this.#host.onHeadFolded({ ...this.#foldOf(head), changed, cause });
	}

	/**
	 * {@link parameterHash} of each live tool and each `wire` standby one; names in `kept` keep the hash they
	 * were declared with. A withdrawn tool stays in `kept`: enabled again, it is declared with its old spec.
	 */
	#declaredParameterHashes(wire: WireTools | undefined, kept?: ReadonlyMap<string, string>): Map<string, string> {
		const hashes = new Map(kept);
		for (const tool of this.#host.agent.state.tools) {
			if (!hashes.has(tool.name)) hashes.set(tool.name, parameterHash(tool));
		}
		for (const { name } of wire?.standby ?? []) {
			const tool = hashes.has(name) ? undefined : this.#toolRegistry.get(name);
			if (tool) hashes.set(name, parameterHash(tool));
		}
		return hashes;
	}

	/** `head` as persisted. */
	#foldOf(head: CommittedHead): PersistedHead {
		const { version, modelKey, systemPrompt, wire, promptHash, toolsHash, parameterHashes } = head;
		const { security, toolCommands, evalPreludes } = head;
		return {
			version,
			modelKey,
			systemPrompt,
			wire,
			promptHash,
			toolsHash,
			parameterHashes: Object.fromEntries(parameterHashes),
			security,
			toolCommands,
			evalPreludes,
		};
	}

	#securityKey(): string {
		return JSON.stringify(cfgSecuritySettings.get(this.#host.settings));
	}

	/**
	 * Stores the committed fields as the current model's head; `sent` when its bytes are already on the
	 * wire. `restored` is a head the branch persisted earlier: its fold sequence and what it was
	 * rendered from.
	 */
	#recordCommittedHead(
		wire: WireTools | undefined,
		activeToolNames: readonly string[],
		sent: boolean,
		restored?: PersistedHead & { foldedAtSeq: number },
	): CommittedHead | undefined {
		const model = this.#host.model();
		if (!model) return undefined;
		const head: CommittedHead = {
			modelKey: wireModelKey(model),
			systemPrompt: this.#baseSystemPrompt,
			sources: this.#systemPromptSources,
			wire,
			surface: this.#promptSurface,
			promptSkills: this.#promptSkills,
			signature: this.#headSignature,
			promptToolCommands: this.#basePromptToolCommands,
			routedToolCommandNames: this.#basePromptRoutedToolCommandNames,
			activeToolNames: [...activeToolNames],
			// Older entries did not persist the declared schemas: the live ones are the best guess.
			parameterHashes: restored?.parameterHashes
				? new Map(Object.entries(restored.parameterHashes))
				: this.#declaredParameterHashes(wire),
			security: restored ? restored.security : this.#securityKey(),
			toolCommands: restored
				? restored.toolCommands
				: Object.fromEntries(
						[...this.#basePromptToolCommands].filter(([name]) => this.#toolCommands?.builtInNames.has(name)),
					),
			evalPreludes: restored ? restored.evalPreludes : this.#promptSurface.evalPreludes.map(({ name }) => name),
			version: restored ? restored.version : VERSION,
			foldedAtSeq: restored?.foldedAtSeq ?? this.#host.forcedSeq(),
			sent,
			...headHashes(this.#baseSystemPrompt, wire),
		};
		this.#heads.set(head.modelKey, head);
		this.#headModelKey = head.modelKey;
		this.#headDrift = false;
		this.#rosterAdvertised = NO_ROSTER_DIFFERENCE;
		return head;
	}

	/**
	 * Makes a head the branch persisted for the current model its committed head, bytes unchanged:
	 * the transcript was sent with it, and the first allowed fold absorbs whatever live state changed.
	 */
	#adoptPersistedHead(restored: PersistedHead): void {
		// Before pinning, which resets the description mode the live prompt was rendered in.
		const foldedAtSeq = this.#persistedFoldedAtSeq(restored);
		// The commands follow the prompt: those of another render count only when it has the same bytes.
		this.#basePromptToolCommands = new Map([
			...(samePromptBlocks(this.#baseSystemPrompt, restored.systemPrompt) ? this.#basePromptToolCommands : []),
			...Object.entries(restored.toolCommands ?? {}),
		]);
		this.#baseSystemPrompt = restored.systemPrompt;
		this.#applyAgentSystemPrompt(restored.systemPrompt);
		this.#pinWireTools(restored.wire);
		this.#recordCommittedHead(
			restored.wire,
			restored.wire?.tools.map(tool => tool.name).filter(name => !declaredAsCommand(restored, name)) ??
				this.getActiveToolNames(),
			true,
			{ ...restored, foldedAtSeq },
		);
		this.#headDrift = true;
	}

	/**
	 * The fold sequence a persisted head counts as folded at: the restart, so a fold needs a forced event
	 * or a cold cache. A head another omp version rendered counts the same while the notices can carry
	 * the upgrade ({@link #carriesUpgrade}); otherwise it counts as folded before the restart, so it folds
	 * at its next use when this version renders different bytes. So does a head of any version rendered
	 * under other security settings: they changed while the session was closed.
	 */
	#persistedFoldedAtSeq(persisted: PersistedHead): number {
		const held =
			(persisted.security === undefined || persisted.security === this.#securityKey()) &&
			(persisted.version === VERSION || this.#carriesUpgrade(persisted));
		return held ? this.#restartSeq : this.#restartSeq - 1;
	}

	/**
	 * Whether a head another omp version rendered can stay in use under this one. Added and removed tools,
	 * changed descriptions and eval preludes ride notices. Not carried: an entry that does not record what
	 * it was rendered from, descriptions inlined into the system prompt (the head keeps no copy to compare),
	 * a listed built-in command that is gone or whose inlined help changed, another tool-call dialect, a declared tool that is now a bash command, and a tool the head holds a spec for,
	 * withdrawn ones included, whose parameters or call form (grammar, wire name, provider-native) changed:
	 * a provider that decodes strictly lets the model write only the declared call.
	 * A mounted command the head declares as a tool must still be mounted: the notice names no command as
	 * gone. An MCP one may be missing, since its server can connect later.
	 */
	#carriesUpgrade(persisted: PersistedHead): boolean {
		const { version, wire, parameterHashes, security, toolCommands, evalPreludes } = persisted;
		if (version === undefined || security === undefined) return false;
		if (!wire || wire.pruned || !parameterHashes || !toolCommands || !evalPreludes) return false;
		const mounted = this.#toolCommands?.mountedNames;
		for (const [name, hash] of Object.entries(toolCommands)) {
			const tool = mounted?.has(name) ? this.#toolRegistry.get(name) : undefined;
			if (!tool || (hash !== null && hash !== toolHelpHash(tool))) return false;
		}
		let live: WireTools | undefined;
		try {
			live = this.#host.agent.liveWireTools(wire);
		} catch {
			// An unserializable schema cannot be compared; a fold reports it.
			return false;
		}
		if (!live || live.dialect !== wire.dialect || (!live.dialect && this.#inlinesDescriptions())) return false;
		const liveTools = new Map(live.tools.map(tool => [tool.name, tool]));
		// A disabled tool counts too: enabled later, a carry declares it with the saved spec.
		return [...wire.tools, ...wire.standby].every(sent => {
			if (declaredAsCommand(persisted, sent.name)) {
				const command = liveTools.get(sent.name);
				return command ? sameToolSchemas([sent], [command]) : isMCPToolName(sent.name);
			}
			if (mounted?.has(sent.name)) return false;
			const tool = this.#toolRegistry.get(sent.name);
			return !tool || (parameterHashes[sent.name] === parameterHash(tool) && callForm(sent) === callForm(tool));
		});
	}

	/**
	 * Whether the prompt rendered last inlines tool descriptions and one for the current model would too: during
	 * a model switch the agent still prunes as the model being left needs.
	 */
	#inlinesDescriptions(): boolean {
		return (
			this.#host.agent.pruneToolDescriptions &&
			shouldInlineToolDescriptors(cfgInlineToolDescriptors.get(this.#host.settings), this.#host.model()?.id)
		);
	}

	/** Pins a head sent earlier and its description mode, which the model just left may not share. */
	#pinWireTools(wire: WireTools | undefined): void {
		this.#host.agent.setWireTools(wire);
		if (wire) this.#host.agent.pruneToolDescriptions = wire.pruned;
	}

	/** Makes `head` (folded earlier for the now-current model) the committed head again, bytes unchanged. */
	#restoreCommittedHead(head: CommittedHead): void {
		this.#baseSystemPrompt = head.systemPrompt;
		this.#systemPromptSources = head.sources;
		this.#promptSurface = head.surface;
		this.#promptSkills = head.promptSkills;
		this.#headSignature = head.signature;
		this.#basePromptToolCommands = head.promptToolCommands;
		this.#basePromptRoutedToolCommandNames = head.routedToolCommandNames;
		this.#headModelKey = head.modelKey;
		this.#applyAgentSystemPrompt(head.systemPrompt);
		this.#pinWireTools(head.wire);
		this.#headDrift = true;
		this.#rosterAdvertised = NO_ROSTER_DIFFERENCE;
	}

	/**
	 * Folds held drift when that has become allowed: called before each model call, after a model
	 * change and after a forced event. A no-op while the head is current or the change must stay held.
	 * `messages` are those of a request about to go out: one that would send another version's tool
	 * descriptions without the notice that replaces them folds instead.
	 */
	reconcileHead(messages?: readonly AgentMessage[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			if (this.#host.isDisposed()) return;
			const model = this.#host.model();
			// Hosts without an explicit capture still fold the startup head against its own tools.
			this.seedHeadSignature();
			const switched = model !== undefined && wireModelKey(model) !== this.#headModelKey;
			// Drift held on the head being left must be rendered, not reused, for the new model.
			const reusable = switched && !this.#headDrift;
			if (switched) this.#switchHead(model);
			// A head no request has sent re-pins the live tool specs for free (the startup head is
			// pinned before session wiring finishes).
			const current = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
			if (messages && current && this.#outdatedTools(current, messages).length > 0) {
				this.#foldAtNextCall(current);
			}
			if (!this.#headDrift && current && !this.#headSent(current)) {
				this.#commitHead(undefined, "start");
				return;
			}
			if (!this.#headDrift || !this.#headFoldAllowed(false)) return;
			await this.#applyActiveToolsByName(this.getEnabledToolNames(), reusable ? "model" : "fold");
		});
	}

	/**
	 * Pins the live tools with `owner`'s spec for every tool whose schema matches, so a fork opens
	 * with its owner's cached prefix, and records that as the committed head.
	 */
	adoptWireTools(owner: PersistedHead): void {
		if (owner.wire) this.#host.agent.adoptWireTools(owner.wire);
		// The owner's wording is already in its cache: the fork's head counts as sent.
		const recorded = this.#recordCommittedHead(this.#host.agent.wireTools, this.getActiveToolNames(), true);
		if (!recorded) return;
		// An owner that still sends another version's head passes on its wording and what it advertises.
		const head =
			owner.modelKey === recorded.modelKey
				? { ...recorded, version: owner.version, evalPreludes: owner.evalPreludes }
				: recorded;
		this.#heads.set(head.modelKey, head);
		// Persisted, so a revived or resumed fork keeps the owner's wording.
		this.#host.onHeadFolded({ ...this.#foldOf(head), changed: false, cause: "fork" });
	}

	/** Every model's head and the current one, for a caller that may roll a transcript change back. */
	captureHeads(): HeadsSnapshot {
		return {
			heads: new Map(this.#heads),
			headModelKey: this.#headModelKey,
			drift: this.#headDrift,
		};
	}

	/** Reinstates {@link captureHeads}' state, re-applying the current model's head to the agent. */
	restoreHeads(snapshot: HeadsSnapshot): void {
		this.#heads.clear();
		for (const [key, head] of snapshot.heads) this.#heads.set(key, head);
		const head = snapshot.headModelKey === undefined ? undefined : snapshot.heads.get(snapshot.headModelKey);
		if (head) this.#restoreCommittedHead(head);
		this.#headModelKey = snapshot.headModelKey;
		this.#headDrift = snapshot.drift;
	}

	/** The current model's committed head, as persisted. */
	get committedHead(): PersistedHead | undefined {
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		return head && this.#foldOf(head);
	}

	/**
	 * A request captured the committed head for its model call. It is not sent yet: the call may
	 * still be gated, cancelled or fail its setup, which {@link clearHeadInFlight} reports.
	 */
	noteHeadInFlight(): void {
		// A warm revival renders the parked listing's hides until its first request captured it.
		this.#restoredPromptHiddenSkillNames = undefined;
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		this.#inFlightHead =
			head && !head.sent
				? { modelKey: head.modelKey, promptHash: head.promptHash, foldedAtSeq: head.foldedAtSeq }
				: undefined;
	}

	/** The request that captured the head went out: from now on replacing it changes sent bytes. */
	markHeadSent(): void {
		const inFlight = this.#inFlightHead;
		this.#inFlightHead = undefined;
		const head = inFlight && this.#heads.get(inFlight.modelKey);
		// A forced fold while the request was in flight replaced the head it sent; the new one is unsent.
		if (head && !head.sent && head.promptHash === inFlight.promptHash && head.foldedAtSeq === inFlight.foldedAtSeq) {
			this.#heads.set(head.modelKey, { ...head, sent: true });
		}
	}

	/** The run ended: a head a request captured but never sent is replaceable again. */
	clearHeadInFlight(): void {
		this.#inFlightHead = undefined;
	}

	/**
	 * Forgets every model's head after the transcript changed underneath (new session, reset,
	 * switch, branch move): heads describe what a transcript was sent with. `restored` is the new
	 * transcript's persisted head for the current model; it stays committed until a fold is allowed.
	 */
	restartHeads(restored: PersistedHead | undefined): void {
		this.#heads.clear();
		this.#headDrift = true;
		this.#restartSeq = this.#host.forcedSeq();
		const model = this.#host.model();
		if (!restored || !model || restored.modelKey !== wireModelKey(model)) {
			this.#headModelKey = undefined;
			return;
		}
		this.#adoptPersistedHead(restored);
	}

	/**
	 * Makes the current model's head current after a model change: its own head when one is kept
	 * (folded in this process, else persisted on the branch before a resume) and still warm, so a
	 * round trip back to it reads its cache; otherwise the next reconcile folds one for it (first
	 * use, cold cache, or a forced event since its fold).
	 */
	#switchHead(model: Model): void {
		const key = wireModelKey(model);
		const kept = this.#heads.get(key);
		if (kept) {
			if (!this.#host.headFoldAllowed(key, kept.foldedAtSeq)) {
				this.#restoreCommittedHead(kept);
				return;
			}
		} else {
			const persisted = this.#host.persistedHead(model);
			if (persisted && !this.#host.headFoldAllowed(key, this.#persistedFoldedAtSeq(persisted))) {
				this.#adoptPersistedHead(persisted);
				return;
			}
		}
		this.#headModelKey = undefined;
		this.#headDrift = true;
	}

	/**
	 * Record a mid-session tool command mount delta for the model. Non-MCP mount
	 * churn remains notice-only, leaving the system prompt and provider cache
	 * prefix byte-stable; mounted MCP route changes additionally rebuild the
	 * global route guidance through the applied-tool signature. The delta is NOT
	 * steered immediately — a steered notice landing at a run's stop boundary
	 * (or while the session is idle) forces an unsolicited extra assistant turn
	 * — so it is coalesced into {@link #pendingToolCommandMountDelta} and rides along
	 * with the next prompt (usage stays one `<tool> --help` away).
	 * Full docs join the system prompt opportunistically on a rebuild. Names are
	 * presented command names: `previous` comes from {@link #livePresentedMounts} at
	 * apply start, and the live result becomes the new {@link #presentedMounts}.
	 */
	#notifyToolCommandMountDelta(previous: ReadonlyMap<string, readonly string[]>): void {
		if (!this.#toolCommands) return;
		const current = this.#collectPresentedMounts();
		this.#presentedMounts = current;
		const addedNames = [...current.keys()].filter(name => !previous.has(name));
		const removedNames = [...previous.keys()].filter(name => !current.has(name));
		if (addedNames.length === 0 && removedNames.length === 0) return;
		// Coalesce against the unannounced delta: an unmount cancels a pending
		// mount the model never learned about, and a remount cancels a pending
		// unmount.
		this.#pendingToolCommandMountDelta = coalesceNameDelta(
			this.#pendingToolCommandMountDelta,
			addedNames,
			removedNames,
		);
		if (cfgStartupQuiet.get(this.#host.settings) || !cfgToolsCommandNotices.get(this.#host.settings)) return;
		// The startup connect reports its servers itself ("MCP finished …"): their first mounts are no change to announce.
		const isStartupMount = (members: readonly string[] | undefined): boolean =>
			members !== undefined && members.every(member => this.#host.mcpStartupMount(member));
		const shownAdded = addedNames.filter(name => !isStartupMount(current.get(name)));
		const shownRemoved = removedNames.filter(name => !isStartupMount(previous.get(name)));
		if (shownAdded.length === 0 && shownRemoved.length === 0) return;
		const parts: string[] = [];
		if (shownAdded.length > 0) parts.push(`added ${shownAdded.join(", ")}`);
		if (shownRemoved.length > 0) parts.push(`removed ${shownRemoved.join(", ")}`);
		this.#host.emitNotice("info", `Tool commands: ${parts.join("; ")}`, "toolCommands");
	}

	/**
	 * Forget the announced-mount baseline for a replaced transcript. Called when
	 * session history is swapped wholesale (`/new`, `switchSession`, `branch`): the
	 * previous transcript's persisted notices no longer apply, so the next notice
	 * re-seeds from the new history and a tool reconnecting into it announces
	 * again.
	 *
	 * The pending delta is deliberately preserved: it holds mounts that are still
	 * live but not yet delivered to the model, and `branch()` does not rebuild the
	 * base system prompt, so dropping it would leave the branched transcript
	 * unaware of a still-mounted command that no later refresh would re-queue.
	 */
	resetAnnouncedMounts(): void {
		this.#announcedMounts.clear();
		this.#announcedMountsSeeded = false;
	}

	/**
	 * Seed {@link #announcedMounts} from persisted mount notices the first time a
	 * notice is consumed. On resume the in-memory mount set is rebuilt from
	 * scratch, so without replaying history every already-announced tool command
	 * would look freshly mounted and re-announce.
	 */
	#ensureAnnouncedMountsSeeded(): void {
		if (this.#announcedMountsSeeded) return;
		this.#announcedMountsSeeded = true;
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== TOOL_COMMAND_MOUNT_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (
				isRecord(details) &&
				Array.isArray(details.added) &&
				details.added.every(name => typeof name === "string") &&
				Array.isArray(details.removed) &&
				details.removed.every(name => typeof name === "string")
			) {
				for (const name of details.added) this.#announcedMounts.add(name);
				for (const name of details.removed) this.#announcedMounts.delete(name);
			}
		}
	}

	/**
	 * The hidden notice for a held roster change: tools enabled since the committed head (callable
	 * once a fold declares them), tools no longer enabled (refused when called), declared tools whose
	 * parameters changed, and what an earlier notice said that no longer holds (a removed tool enabled
	 * again). Derived from the committed head, the live roster and the last notice, and told once per
	 * difference.
	 */
	takePendingToolRosterNotice(): CustomMessage<ToolRosterNoticeDetails> | undefined {
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		if (!head) return undefined;
		// Held drift a fold may now absorb (a forced event since, a cold cache) folds before this
		// request's model call: it declares the live roster itself, so there is nothing to tell.
		if (this.#headDrift && this.#headFoldAllowed(false)) return undefined;
		const declared = new Set(head.activeToolNames);
		const liveTools = this.#host.agent.state.tools;
		const live = liveTools.map(tool => tool.name);
		const liveSet = new Set(live);
		const added = live.filter(name => !declared.has(name));
		// Calls are checked against the live schema while the model still sees the declared one.
		const changed = liveTools
			.filter(tool => {
				const declaredHash = declared.has(tool.name) ? head.parameterHashes.get(tool.name) : undefined;
				return declaredHash !== undefined && declaredHash !== parameterHash(tool);
			})
			.map(tool => tool.name);
		const advertised = this.#rosterAdvertised;
		// A tool announced as enabled and disabled again before a fold is withdrawn like a declared one.
		const removed = [
			...head.activeToolNames.filter(name => !liveSet.has(name)),
			...advertised.added.filter(name => !liveSet.has(name) && !declared.has(name)),
		];
		if (
			samePromptBlocks(added, advertised.added) &&
			samePromptBlocks(removed, advertised.removed) &&
			samePromptBlocks(changed, advertised.changed)
		) {
			return undefined;
		}
		const changedSet = new Set(changed);
		const restored = [...advertised.removed, ...advertised.changed].filter(
			(name, index, names) =>
				names.indexOf(name) === index && declared.has(name) && liveSet.has(name) && !changedSet.has(name),
		);
		this.#rosterAdvertised = { added, removed, changed };
		if (added.length === 0 && removed.length === 0 && changed.length === 0 && restored.length === 0) {
			return undefined;
		}
		return {
			role: "custom",
			customType: TOOL_ROSTER_NOTICE_MESSAGE_TYPE,
			content: prompt.render(toolRosterNoticePrompt, {
				added: added.length > 0 ? added.join(", ") : undefined,
				removed: removed.length > 0 ? removed.join(", ") : undefined,
				changed: changed.length > 0 ? changed.join(", ") : undefined,
				restored: restored.length > 0 ? restored.join(", ") : undefined,
			}),
			details: { added, removed, changed, ...(restored.length > 0 ? { restored } : {}) },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Live tools whose description differs from the one another version's kept `head` sends, unless `messages`
	 * tell it. A top-level one whose parameters changed since is left out: its description fits a call the head
	 * does not declare, and the roster notice reports the change.
	 */
	#outdatedTools(head: CommittedHead, messages: readonly AgentMessage[]): Tool[] {
		if (head.version === VERSION || !head.wire) return [];
		let live: readonly Tool[];
		try {
			live = this.#host.agent.liveWireTools(head.wire)?.tools ?? [];
		} catch {
			// An unserializable schema has no spec to compare; a fold reports it.
			return [];
		}
		const sent = new Map(head.wire.tools.map(tool => [tool.name, tool.description]));
		const reshaped = new Set(
			this.#host.agent.state.tools
				.filter(tool => {
					const declaredHash = head.parameterHashes.get(tool.name);
					return declaredHash !== undefined && declaredHash !== parameterHash(tool);
				})
				.map(tool => tool.name),
		);
		const outdated = live.filter(
			tool => sent.has(tool.name) && sent.get(tool.name) !== tool.description && !reshaped.has(tool.name),
		);
		if (outdated.length === 0) return outdated;
		const told = new Set(
			messages.flatMap(message => {
				const details = toolDefinitionsOf(message);
				return details && this.#describesHead(details) ? details.tools : [];
			}),
		);
		return outdated.filter(tool => !told.has(tool.name));
	}

	/** Whether a definitions notice updates the committed head: that model's, still another version's, told by this one. */
	#describesHead({ modelKey, headVersion, version }: ToolDefinitionsNoticeDetails): boolean {
		return (
			modelKey === this.#headModelKey &&
			version === VERSION &&
			headVersion !== VERSION &&
			headVersion === this.#heads.get(modelKey)?.version
		);
	}

	/**
	 * `messages` as a request with the committed head sends them: without the definitions notices written
	 * for another head, whose descriptions would contradict the ones this head declares.
	 */
	withoutForeignDefinitions(messages: AgentMessage[]): AgentMessage[] {
		const foreign = (message: AgentMessage): boolean => {
			const details = toolDefinitionsOf(message);
			return details !== undefined && !this.#describesHead(details);
		};
		return messages.some(foreign) ? messages.filter(message => !foreign(message)) : messages;
	}

	/**
	 * The hidden notice with the current description of each tool that another omp version's kept head
	 * describes differently, told once per tool.
	 */
	#takeToolDefinitionsNotice(): CustomMessage<ToolDefinitionsNoticeDetails> | undefined {
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		if (!head || (this.#headDrift && this.#headFoldAllowed(false))) return undefined;
		const tools = this.#outdatedTools(head, this.#host.agent.state.messages);
		if (tools.length === 0) return undefined;
		// The roster notice covers top-level tools alone: no notice can report a mounted command, declared to
		// Cursor, whose parameters changed too.
		const reshapedCommand = tools.some(tool => {
			const declared = head.wire?.tools.find(({ name }) => name === tool.name);
			return !head.parameterHashes.has(tool.name) && declared && !sameToolSchemas([declared], [tool]);
		});
		const tokens = this.#host.agent.tokenizer.countTokens(tools.map(tool => tool.description));
		if (
			reshapedCommand ||
			tokens > Math.min(DEFINITIONS_MAX_TOKENS, this.#host.cachedPromptTokens() * DEFINITIONS_MAX_SHARE)
		) {
			this.#foldAtNextCall(head);
			return undefined;
		}
		return {
			role: "custom",
			customType: TOOL_DEFINITIONS_NOTICE_MESSAGE_TYPE,
			content: prompt.render(toolDefinitionsNoticePrompt, { tools }),
			details: {
				modelKey: head.modelKey,
				headVersion: head.version,
				version: VERSION,
				tools: tools.map(tool => tool.name),
			},
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * The notices a turn owes the model while another omp version's head is kept. User prompts and step
	 * boundaries take the roster and prelude notices themselves, so they ask for `definitionsOnly`; a turn
	 * the agent starts (a job finished) has no other delivery point.
	 */
	takeUpdateNotices(definitionsOnly = false): CustomMessage[] {
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		if (!head || head.version === VERSION) return [];
		// First: too large a notice folds the head, which leaves the others nothing to tell.
		const definitions = this.#takeToolDefinitionsNotice();
		const notices = definitionsOnly
			? [definitions]
			: [definitions, this.takePendingToolRosterNotice(), this.takeEvalPreludeNotice()];
		return notices.filter(notice => notice !== undefined);
	}

	/**
	 * A turn under another version's head opens with tool calls that run again, where no notice may go:
	 * {@link takeStepNotices} delivers all of them once the calls have their results.
	 */
	deferUpdateNotices(): void {
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		if (head && head.version !== VERSION) this.#stepNoticesDue = true;
	}

	/** Lets `head` fold at the next model call, warm cache or not. */
	#foldAtNextCall(head: CommittedHead): void {
		this.#heads.set(head.modelKey, { ...head, foldedAtSeq: this.#restartSeq - 1 });
		this.#headDrift = true;
	}

	/**
	 * Builds the hidden notice reconciling the eval preludes the model knows with
	 * the live set. Delivered with the next user prompt instead of rebuilding the
	 * system prompt, so toggling `/computer` mid-session keeps the provider
	 * cache prefix intact.
	 *
	 * Known preludes are those the committed head advertises, then every prelude notice
	 * still in context, applied in order. Deriving this from the transcript
	 * rather than tracked state stays truthful across base rebuilds (which absorb
	 * the live set), compaction (which drops old notices), and resume.
	 */
	takeEvalPreludeNotice(): CustomMessage<EvalPreludeNoticeDetails> | undefined {
		const base = this.#baseSystemPrompt.join("\n\n");
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		// A restored head about to fold lists the live preludes itself.
		const advertised = this.#headDrift && this.#headFoldAllowed(false) ? undefined : head?.evalPreludes;
		const names = advertised ?? this.#promptSurface.evalPreludes.map(({ name }) => name);
		const known = new Map(names.map(name => [name, base]));
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== EVAL_PRELUDE_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.added) || !Array.isArray(details.removed)) continue;
			for (const name of details.added) if (typeof name === "string") known.set(name, String(message.content));
			for (const name of details.removed) if (typeof name === "string") known.delete(name);
		}
		const live = this.#host.evalPreludes();
		const liveNames = new Set(live.map(definition => definition.name));
		const added = live.filter(
			definition =>
				!known.has(definition.name) ||
				(Boolean(definition.guidance) && !known.get(definition.name)?.includes(definition.guidance!.trim())),
		);
		const removed = [...known.keys()].filter(name => !liveNames.has(name));
		if (added.length === 0 && removed.length === 0) return undefined;
		// Topic docs are served through `read`; sessions without it get them inline,
		// matching the eval description's `inlineTopics` fallback.
		const canRead = this.getActiveToolNames().includes("read");
		const entries = added.map(definition => ({
			name: definition.name,
			summary: evalPreludeSummary(definition),
			firstCall: canRead && Boolean(definition.firstCallDocumentation?.trim()),
		}));
		return {
			role: "custom",
			customType: EVAL_PRELUDE_NOTICE_MESSAGE_TYPE,
			content: prompt.render(evalPreludeNoticePrompt, {
				added: entries,
				anyFirstCall: entries.some(entry => entry.firstCall),
				removed,
				canRead,
				sections: added.flatMap(definition => [
					...(canRead ? [] : [definition.documentation.trim()]),
					...(definition.guidance ? [definition.guidance.trim()] : []),
				]),
			}),
			details: { added: added.map(definition => definition.name), removed },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Builds the hidden notice of MCP server instructions the live servers send that the
	 * model has not seen: new or changed instructions in full, and servers whose
	 * instructions were withdrawn. Mid-session the system prompt's instructions section
	 * stays byte-stable, so a server mounted or reconnected after the conversation
	 * started is announced here. Known instructions are the committed base snapshot,
	 * then every such notice still in context, applied in order, as in
	 * {@link takeEvalPreludeNotice}.
	 */
	takeMcpInstructionsNotice(): CustomMessage<McpInstructionsNoticeDetails> | undefined {
		const known = new Map(this.#promptSurface.mcpInstructions);
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.announced) || !Array.isArray(details.removed)) continue;
			for (const entry of details.announced) {
				if (isRecord(entry) && typeof entry.server === "string" && typeof entry.instructions === "string") {
					known.set(entry.server, entry.instructions);
				}
			}
			for (const server of details.removed) if (typeof server === "string") known.delete(server);
		}
		const live = this.#getMcpServerInstructions?.() ?? new Map<string, string>();
		const announced = [...live]
			.filter(([server, instructions]) => known.get(server) !== instructions)
			.map(([server, instructions]) => ({ server, instructions }));
		const removed = [...known.keys()].filter(server => !live.has(server));
		if (announced.length === 0 && removed.length === 0) return undefined;
		return {
			role: "custom",
			customType: MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE,
			content: prompt.render(mcpInstructionsNoticePrompt, { announced, removed }),
			details: { announced, removed },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Hidden notices for the tool-surface changes committed since the last delivery,
	 * for the run's step boundary: a tool call that mounted an MCP server (or a server
	 * that connected mid-run) is explained before the next model call rather than with
	 * the next user prompt. Same message types as the user-prompt path, so nothing is
	 * announced twice. When no tool-surface apply ran since the last call and no turn put its notices off,
	 * only descriptions an update changed are left to tell.
	 */
	takeStepNotices(): CustomMessage[] {
		const definitions = this.takeUpdateNotices(true);
		if (!this.#stepNoticesDue) return definitions;
		this.#stepNoticesDue = false;
		const baseDelivered = this.#turnSystemPromptOverride === undefined;
		const mount = this.#projectPendingToolCommandMountNotice(baseDelivered, baseDelivered);
		if (mount) this.#consumeToolCommandMountProjection(mount);
		const notices: Array<CustomMessage | undefined> = [
			mount?.notice,
			...definitions,
			this.takePendingToolRosterNotice(),
			this.takeEvalPreludeNotice(),
			this.takeMcpInstructionsNotice(),
		];
		return notices.filter(notice => notice !== undefined);
	}

	/** Preludes with a first-call guide that this conversation has called; cleared when the conversation changes. */
	#evalPreludesCalled = new Set<string>();
	#evalPreludeGuideHits = new Map<string, { index: number; message: CustomMessage; content: string; guide: string }>();

	noteEvalPreludeCall(name: string): void {
		this.#evalPreludesCalled.add(name);
	}

	clearEvalPreludeCalls(): void {
		this.#evalPreludesCalled.clear();
		this.#evalPreludeGuideHits.clear();
	}

	/**
	 * Builds the hidden message carrying the first-call guide of each prelude
	 * this conversation has called, unless a guide message still in context
	 * holds that guide whole. Like {@link takeEvalPreludeNotice}, what was sent
	 * is read from the transcript's own typed messages, never from tool output
	 * or a delivery flag: a message the loop discarded, or a compaction, rewind
	 * or shake that dropped or shortened a guide, sends it again at the next
	 * delivery point, and a resumed session does not repeat it.
	 */
	takeEvalPreludeGuide(): CustomMessage<EvalPreludeGuideDetails> | undefined {
		const called = this.#evalPreludesCalled;
		if (called.size === 0 || !this.getActiveToolNames().includes("read")) return undefined;
		const messages = this.#host.agent.state.messages;
		const definitions = this.#host.evalPreludes();
		const guides: Array<{ name: string; guide: string }> = [];
		for (const definition of definitions) {
			const guide = called.has(definition.name) ? definition.firstCallDocumentation?.trim() : undefined;
			if (!guide) continue;
			const hit = this.#evalPreludeGuideHits.get(definition.name);
			if (
				hit &&
				messages[hit.index] === hit.message &&
				hit.message.customType === EVAL_PRELUDE_GUIDE_MESSAGE_TYPE &&
				hit.message.content === hit.content &&
				hit.guide === guide
			) {
				continue;
			}
			let found = false;
			for (let index = messages.length - 1; index >= 0; index--) {
				const message = messages[index];
				if (message.role !== "custom" || message.customType !== EVAL_PRELUDE_GUIDE_MESSAGE_TYPE) continue;
				const details = message.details;
				if (!isRecord(details) || !Array.isArray(details.names) || !details.names.includes(definition.name))
					continue;
				const expected = details.names.flatMap(name => {
					const prelude = definitions.find(candidate => candidate.name === name);
					const text = prelude?.firstCallDocumentation?.trim();
					return prelude && text ? [{ name: prelude.name, guide: text }] : [];
				});
				if (expected.length !== details.names.length) continue;
				const content = prompt.render(evalPreludeGuidePrompt, { guides: expected });
				if (message.content !== content) continue;
				this.#evalPreludeGuideHits.set(definition.name, { index, message, content, guide });
				found = true;
				break;
			}
			if (!found) {
				this.#evalPreludeGuideHits.delete(definition.name);
				guides.push({ name: definition.name, guide });
			}
		}
		if (guides.length === 0) return undefined;
		return {
			role: "custom",
			customType: EVAL_PRELUDE_GUIDE_MESSAGE_TYPE,
			content: prompt.render(evalPreludeGuidePrompt, { guides }),
			details: { names: guides.map(guide => guide.name) },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Builds the hidden notice reconciling the user-tagged model agents the task
	 * description advertises with the live set. Delivered with the next user
	 * prompt instead of rewriting the task description, so tagging a model
	 * mid-session keeps the provider cache prefix intact.
	 *
	 * Known agents are the committed base snapshot, then every agent notice still
	 * in context, then every notice in `ahead` (messages queued to reach the model
	 * before this one), applied in order — mirroring {@link takeEvalPreludeNotice}.
	 * `only` limits the notice to announcing those agents, leaving every other
	 * change to the message that carries it.
	 */
	takeSessionAgentNotice(
		ahead: Iterable<AgentMessage> = [],
		only?: ReadonlySet<string>,
	): CustomMessage<SessionAgentNoticeDetails> | undefined {
		const known = new Set(this.#promptSurface.sessionAgents.map(agent => agent.name));
		for (const messages of [this.#host.agent.state.messages, ahead]) {
			for (const message of messages) {
				if (message.role !== "custom" || message.customType !== SESSION_AGENT_NOTICE_TYPE) continue;
				const details = message.details;
				if (!isRecord(details) || !Array.isArray(details.added) || !Array.isArray(details.removed)) continue;
				for (const name of details.added) if (typeof name === "string") known.add(name);
				for (const name of details.removed) if (typeof name === "string") known.delete(name);
			}
		}
		const live = this.#host.sessionAgents();
		const liveNames = new Set(live.map(agent => agent.name));
		const added = live.filter(agent => !known.has(agent.name) && (!only || only.has(agent.name)));
		const removed = only ? [] : [...known].filter(name => !liveNames.has(name));
		if (added.length === 0 && removed.length === 0) return undefined;
		return {
			role: "custom",
			customType: SESSION_AGENT_NOTICE_TYPE,
			content: prompt.render(sessionAgentNoticePrompt, {
				added: added.map(agent => ({ name: agent.name, description: agent.description })),
				removed,
			}),
			details: { added: added.map(agent => agent.name), removed },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Builds the hidden notice of skills the live registry has gained, changed or lost since the system
	 * prompt and the notices still in context listed them. A changed description is announced again
	 * because the model routes on it. Gated like the prompt's skill list: `skillful` on and an enabled
	 * tool, top-level or mounted as a command, that reads `skill://`.
	 */
	takeSkillNotice(): CustomMessage<SkillNoticeDetails> | undefined {
		if (cfgSkillful.get(this.#host.settings) !== true) return undefined;
		if (!this.getEnabledToolNames().some(name => toolReadsSkillUris(this.getToolByName(name)))) return undefined;
		const promptHidden = this.#promptSurface.hiddenSkillNames;
		const known = new Map(
			this.#promptSkills
				.filter(skill => isSkillListed(skill, promptHidden))
				.map(skill => [skill.name, skill.description]),
		);
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== SKILL_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.announced) || !Array.isArray(details.removed)) continue;
			for (const entry of details.announced) {
				if (isRecord(entry) && typeof entry.name === "string" && typeof entry.description === "string") {
					known.set(entry.name, entry.description);
				}
			}
			for (const name of details.removed) if (typeof name === "string") known.delete(name);
		}
		const live = this.#skills.filter(skill => isSkillListed(skill, this.#hiddenSkillNames));
		const liveNames = new Set(live.map(skill => skill.name));
		const added = live.filter(skill => !known.has(skill.name));
		const updated = live.filter(skill => known.has(skill.name) && known.get(skill.name) !== skill.description);
		// A skill an extension hid is still loadable: hiding it never tells the model it is gone.
		const stillLoadable = new Set(
			this.#skills.filter(skill => this.#hiddenSkillNames.has(skill.name)).map(skill => skill.name),
		);
		const removed = [...known.keys()].filter(name => !liveNames.has(name) && !stillLoadable.has(name));
		if (added.length === 0 && updated.length === 0 && removed.length === 0) return undefined;
		return {
			role: "custom",
			customType: SKILL_NOTICE_MESSAGE_TYPE,
			content: prompt.render(skillNoticePrompt, { added, updated, removed }),
			details: {
				announced: [...added, ...updated].map(({ name, description }) => ({ name, description })),
				removed,
			},
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/** Previews the hidden tool command mount notice and its rendered-content fingerprint. */
	peekPendingToolCommandMountNotice(options: {
		baseCatalogDelivered: boolean;
		baseRoutesDelivered: boolean;
	}): PendingNoticePreview<ToolCommandMountNoticeDetails> | undefined {
		const projection = this.#projectPendingToolCommandMountNotice(
			options.baseCatalogDelivered,
			options.baseRoutesDelivered,
		);
		if (!projection) return undefined;
		return {
			notice: projection.notice,
			contentKey: this.#toolCommandNoticeContentKey(projection.notice),
		};
	}

	/**
	 * Consumes the mount notice only when its rendered content still matches the
	 * preview included in the context estimate.
	 */
	takePendingToolCommandMountNotice(options: {
		baseCatalogDelivered: boolean;
		baseRoutesDelivered: boolean;
		expectedContentKey: string;
	}): CustomMessage<ToolCommandMountNoticeDetails> | undefined {
		const projection = this.#projectPendingToolCommandMountNotice(
			options.baseCatalogDelivered,
			options.baseRoutesDelivered,
		);
		if (!projection) return undefined;
		const contentMatches = this.#toolCommandNoticeContentKey(projection.notice) === options.expectedContentKey;
		if (!contentMatches) {
			// Changed rendered content can follow mount/catalog changes or a
			// same-named MCP tool reconnect whose schema replacement does not change
			// mount membership or the applied-tool signature.
			// If maintenance delivered a rebuilt base, commit additions carried by
			// that prompt before deferring the remaining notice content.
			if (options.baseCatalogDelivered) this.#recordBasePromptToolCommandAdditions();
			return undefined;
		}
		// A hidden base rebuild can leave the projected notice byte-identical. The
		// exact content was already budgeted, so consume it rather than withholding
		// both the catalog and its availability notice from this request.
		this.#consumeToolCommandMountProjection(projection);
		return projection.notice;
	}

	/** Marks a projected mount delta delivered: the pending delta clears and its mounts count as announced. */
	#consumeToolCommandMountProjection(projection: ToolCommandMountNoticeProjection): void {
		this.#pendingToolCommandMountDelta = undefined;
		this.#announcedMounts = projection.announcedMounts;
	}

	/** Stable fingerprint of a mount notice's rendered text, ignoring its timestamp. */
	#toolCommandNoticeContentKey(notice: CustomMessage<ToolCommandMountNoticeDetails> | undefined): string {
		if (!notice) return "";
		const { content } = notice;
		if (typeof content === "string") return content;
		return content.map(part => (part.type === "text" ? part.text : "")).join("\u0000");
	}

	#recordBasePromptToolCommandAdditions(): void {
		const pending = this.#pendingToolCommandMountDelta;
		if (!pending) return;
		this.#ensureAnnouncedMountsSeeded();
		let changed = false;
		for (const name of pending.added) {
			if (!this.#basePromptToolCommands.has(name)) continue;
			pending.added.delete(name);
			this.#announcedMounts.add(name);
			changed = true;
		}
		if (!changed) return;
		this.#pendingToolCommandMountDelta = pending.added.size > 0 || pending.removed.size > 0 ? pending : undefined;
	}

	/**
	 * `baseCatalogDelivered`: the request carries the base prompt's tool-command catalog;
	 * `baseRoutesDelivered`: it carries the base's route lines too, which ride a later block (the
	 * append prompt), so an override can keep one and drop the other.
	 */
	#projectPendingToolCommandMountNotice(
		baseCatalogDelivered: boolean,
		baseRoutesDelivered: boolean,
	): ToolCommandMountNoticeProjection | undefined {
		const pending = this.#pendingToolCommandMountDelta;
		if (!pending) return undefined;
		this.#ensureAnnouncedMountsSeeded();
		const announcedMounts = new Set(this.#announcedMounts);
		// A pending add for a command the outgoing base prompt already lists in its
		// catalog needs no notice line — but only when the final provider prompt
		// still carries that base catalog. A `before_agent_start` replacement that
		// drops the base's first block drops it, so its additions must remain in
		// the notice. Record prompt-carried commands announced here, after the
		// final prompt is known and immediately before delivery. The pending
		// delta remains untouched by rebuilds, letting
		// {@link #notifyToolCommandMountDelta} cancel a mount followed by an unmount before
		// any request is sent (issue #7139 reviews).
		if (baseCatalogDelivered || baseRoutesDelivered) {
			// Route guidance ships in the same request's append prompt: a pending
			// add whose route line the committed base prompt already carries with
			// its catalog summary needs no notice line — the route renders the
			// same name and summary. Deferred MCP discovery is the common path —
			// the post-connect mount lands before the next user turn while the
			// base catalog (which the check above consults) never lists routed
			// tools — so without this check the notice would duplicate every route
			// line verbatim. Three commands keep their notice lines: ones the
			// bounded route projection omits (no shipped route line to lean on),
			// ones whose docs the prompt inlines (their route line has no summary;
			// the notice is what delivers their docs), and ones mounted after the
			// head was committed (the committed head never declared their route).
			for (const name of pending.added) {
				if (
					(baseCatalogDelivered && this.#basePromptToolCommands.has(name)) ||
					(baseRoutesDelivered && this.#basePromptRoutedToolCommandNames.has(name))
				) {
					announcedMounts.add(name);
				}
			}
		}
		// Only announce a net change relative to what the model already knows (from
		// this session and persisted history): a re-mount of an already-announced
		// command — the common resume/reconnect case — and an unmount for a command
		// it was never told about are both suppressed, keeping the provider prompt
		// cache prefix byte-stable across resumes.
		const addedNames = [...pending.added].filter(name => !announcedMounts.has(name));
		const removedNames = [...pending.removed].filter(name => announcedMounts.has(name));
		for (const name of addedNames) announcedMounts.add(name);
		for (const name of removedNames) announcedMounts.delete(name);
		if (addedNames.length === 0 && removedNames.length === 0) {
			return { notice: undefined, announcedMounts };
		}
		const summaries = new Map(
			this.#toolCommands ? toolCommandEntries(this.#toolCommands).map(entry => [entry.name, entry.summary]) : [],
		);
		const added = addedNames.map(name => ({ name, summary: summaries.get(name) ?? "" }));
		const removed = removedNames.map(name => ({ name }));
		const docs = this.#toolCommands
			? toolCommandDocsFor(
					this.#toolCommands,
					new Set(addedNames),
					cfgToolsCommandDocs.get(this.#host.settings),
					cfgToolsCommandInline.get(this.#host.settings),
				)
			: "";
		return {
			notice: {
				role: "custom",
				customType: TOOL_COMMAND_MOUNT_NOTICE_MESSAGE_TYPE,
				content: prompt.render(toolCommandMountNoticePrompt, { added, removed, docs }),
				details: { added: addedNames, removed: removedNames },
				attribution: "agent",
				display: false,
				timestamp: Date.now(),
			},
			announcedMounts,
		};
	}

	/**
	 * Rediscovers reloadable skills and proposes the new list for the head: the registry follows at
	 * once, the system prompt's skill list at the next allowed fold, and {@link takeSkillNotice}
	 * tells the model meanwhile.
	 */
	refreshSkills(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#rediscoverSkills();
			await this.proposeHeadRefresh();
			this.#host.notifyCommandMetadataChanged();
		});
	}

	/** Rediscovers reloadable skills without proposing a head change; the caller decides when to fold. */
	rediscoverSkills(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#rediscoverSkills();
			this.#host.notifyCommandMetadataChanged();
		});
	}

	async #rediscoverSkills(): Promise<void> {
		resetCapabilities();
		if (!this.#skillsReloadable) return;
		const { discovered, skillsSettings } = await this.#discoverSkills();
		this.#skills = discovered.skills;
		this.#skillWarnings = discovered.warnings;
		this.#skillsSettings = skillsSettings;
		if (this.#publishesSkills && this.#host.agentKind() === "main") {
			setActiveSkills(this.#skills);
		}
	}

	/** Selects enabled tools, ignoring names absent from the registry. */
	setActiveToolsByName(toolNames: string[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#applyToolPresentation(
				normalizeToolNames(toolNames),
				this.#toolCommands?.mountedNames ?? new Set(),
			);
		});
	}

	/**
	 * Restore an enabled tool set with its exact top-level versus tool command partition.
	 *
	 * Both inputs are required because {@link setActiveToolsByName} only receives the
	 * enabled name list and classifies mounts from the current presentation set.
	 * Rollback/restore callers must pass the snapshotted mounted subset so names that
	 * were top-level stay pinned (`#runtimeSelectedToolNames`) and names that were tool
	 * commands remain mount-eligible, even when the live mount set has drifted.
	 *
	 * Names outside `mountedToolNames` are pinned top-level for this application;
	 * names in the mounted subset remain eligible for toolCommands mounting. A changed
	 * tool schema or prompt-visible metadata reaches the wire at the next fold.
	 *
	 * Delegates the actual apply through {@link applyActiveToolsByName} and restores
	 * the prior runtime selection if that apply throws.
	 */
	setActiveToolPresentation(toolNames: string[], mountedToolNames: string[], signal?: AbortSignal): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#applyToolPresentation(
				normalizeToolNames(toolNames),
				new Set(normalizeToolNames(mountedToolNames)),
				signal,
			);
		}, signal);
	}

	/**
	 * Restores a non-MCP presentation snapshot plus the MCP selection and non-built-in tools registered after it.
	 * `leavingPlanMode` presents the roster without plan-mode special tools while the caller keeps plan state until the restore commits.
	 */
	restoreNonMCPToolPresentation(
		nonMCPToolNames: string[],
		nonMCPMountedToolNames: string[],
		registeredToolNames: readonly string[],
		options?: { leavingPlanMode?: boolean },
	): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const registered = new Set(registeredToolNames);
			const isLateNonBuiltIn = (name: string) =>
				!isMCPToolName(name) && !this.hasBuiltInTool(name) && !registered.has(name);
			const currentMCPToolNames = this.getSelectedMCPToolNames();
			const currentMountedMCPToolNames = this.getMountedToolCommandNames().filter(isMCPToolName);
			await this.#applyToolPresentation(
				normalizeToolNames([
					...nonMCPToolNames,
					...currentMCPToolNames,
					...this.getEnabledToolNames().filter(isLateNonBuiltIn),
				]),
				new Set(
					normalizeToolNames([
						...nonMCPMountedToolNames,
						...currentMountedMCPToolNames,
						...this.getMountedToolCommandNames().filter(isLateNonBuiltIn),
					]),
				),
				undefined,
				options?.leavingPlanMode,
			);
		});
	}

	/**
	 * Shared body for {@link setActiveToolsByName} and {@link setActiveToolPresentation}:
	 * pins non-mounted names as the runtime selection (leaving names top-level only while
	 * `bash` is off mount-eligible) and applies the set, rolling the selection back if
	 * apply throws.
	 */
	async #applyToolPresentation(
		normalized: string[],
		mounted: ReadonlySet<string>,
		signal?: AbortSignal,
		leavingPlanMode?: boolean,
	): Promise<void> {
		const previousRuntimeSelectedToolNames = this.#runtimeSelectedToolNames;
		this.#runtimeSelectedToolNames = new Set(
			normalized.filter(name => !mounted.has(name) && !this.#transportDemotedNames.has(name)),
		);
		try {
			await this.#applyActiveToolsByName(normalized, undefined, signal, leavingPlanMode);
		} catch (error) {
			this.#runtimeSelectedToolNames = previousRuntimeSelectedToolNames;
			throw error;
		}
	}

	/** Replaces memory-backend tools while preserving unrelated selections. */
	replaceMemoryTools(tools: AgentTool[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const removed = new Set<string>(MEMORY_BACKEND_TOOL_NAMES.filter(name => this.#builtInToolNames.has(name)));
			const nextActive = this.getEnabledToolNames().filter(name => !removed.has(name));
			for (const name of removed) {
				this.#toolRegistry.delete(name);
				this.#builtInToolNames.delete(name);
			}

			for (const tool of tools) {
				if (!MEMORY_BACKEND_TOOL_NAMES.some(name => name === tool.name) || this.#toolRegistry.has(tool.name)) {
					continue;
				}
				const wrapped = this.#wrapRuntimeTool(tool);
				this.#toolRegistry.set(wrapped.name, wrapped);
				this.#builtInToolNames.add(wrapped.name);
				nextActive.push(wrapped.name);
			}
			await this.#applyActiveToolsByName([...new Set(nextActive)]);
		});
	}

	/**
	 * Reconciles the private `think` scratchpad with the `externalThinking`
	 * setting and the active model. Enabling constructs the tool once;
	 * disabling removes it from the active set but keeps its registry entry.
	 *
	 * @returns false when enabling was requested but this session cannot build the tool.
	 */
	reconcileThinkTool(): Promise<boolean> {
		return this.#setGatedToolActive(
			"think",
			cfgExternalThinking.get(this.#host.settings) && supportsExternalThinking(this.#host.model()),
			this.#createThinkTool,
		);
	}

	/**
	 * Keeps the native `video_read` tool active exactly while the active model can call it, so a
	 * model without native video reads is never told about a tool its requests do not carry.
	 *
	 * @returns false when enabling was requested but this session cannot build the tool.
	 */
	reconcileVideoReadTool(): Promise<boolean> {
		return this.#setGatedToolActive("video_read", supportsVideoRead(this.#host.model()), this.#createVideoReadTool);
	}

	/** Activates or deactivates built-in `name`, constructing it with `create` the first time it is enabled. */
	#setGatedToolActive(
		name: string,
		enabled: boolean,
		create: (() => Promise<AgentTool | null>) | undefined,
	): Promise<boolean> {
		return this.runToolRegistryMutation(async () => {
			const active = this.getEnabledToolNames();
			if (!enabled) {
				if (active.includes(name)) {
					await this.#applyActiveToolsByName(active.filter(tool => tool !== name));
				}
				return true;
			}
			if (!this.#toolRegistry.has(name)) {
				const tool = await create?.();
				if (tool?.name !== name) return false;
				const wrapped = this.#wrapRuntimeTool(tool);
				this.#toolRegistry.set(wrapped.name, wrapped);
				this.#builtInToolNames.add(wrapped.name);
			}
			if (!active.includes(name)) {
				await this.#applyActiveToolsByName([...active, name]);
			}
			return true;
		});
	}

	/**
	 * Re-resolves settings-gated tools (built-in factories, image/speech generation,
	 * tool command mounting) against live settings: registers newly allowed tools,
	 * unregisters disallowed ones, and reapplies the enabled set. By default, any
	 * registry or tool-command delta forces a single prompt rebuild (keeping mounted
	 * command catalogs, inactive built-in provenance, and inline hints in sync),
	 * while empty-delta reconciles use `"on-change"` so live tool metadata and
	 * reconcile-owned prompt flags (`security.enabled`) still rebuild without
	 * rebuilding on true no-ops. With `refreshPrompt: false` (judge rejections,
	 * role edits) the change is applied as an implicit one: a no-op delta returns
	 * early, and a warm head stays held while the roster change rides its notices.
	 * Unrelated selections and MCP/extension tools are preserved.
	 */
	reconcileBuiltinTools({ refreshPrompt = true }: { refreshPrompt?: boolean } = {}): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const reconcile = this.#reconcileSettingsGatedTools;
			if (!reconcile || this.#host.isDisposed()) return;
			// Sampled before the delta: it still carries names mounted under the
			// tool command state the reconcile may release.
			const enabled = new Set(this.getEnabledToolNames());
			const delta = await reconcile(name => this.#builtInToolNames.has(name));
			for (const name of delta.removed) {
				enabled.delete(name);
				this.#builtInToolNames.delete(name);
			}
			for (const { name, builtIn, activate } of delta.added) {
				this.setToolBuiltIn(name, builtIn);
				if (activate) enabled.add(name);
			}
			const toolCommandChanged = delta.toolCommands !== this.#toolCommands;
			if (toolCommandChanged) {
				this.#toolCommands = delta.toolCommands;
				if (delta.toolCommands) delta.toolCommands.decorateExecution = tool => this.#wrapToolForAcpPermission(tool);
			}
			const hasDelta = toolCommandChanged || delta.added.length > 0 || delta.removed.length > 0;
			if (!refreshPrompt && !hasDelta) return;
			await this.#applyActiveToolsByName([...enabled]);
		});
	}

	/**
	 * Proposes a head re-render after prompt inputs changed (settings, skills, memory, workspace
	 * roots, MCP instructions): it folds now when allowed (see {@link #headFoldAllowed}), else the
	 * change is held for the next allowed fold. `commitIf` lets an asynchronous producer discard
	 * a stale render after its inputs were superseded.
	 */
	proposeHeadRefresh(commitIf?: () => boolean): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			if (!this.#headFoldAllowed(false)) {
				// Held only when it would change what the head sends: a theme or keybinding change
				// renders the same bytes, and reverting a setting clears what it held.
				this.#headDrift = await this.#liveHeadDiffers();
				// A held input change can reshape declared tools (e.g. a setting rewrites a schema).
				if (this.#headDrift) this.#stepNoticesDue = true;
				return;
			}
			// Without a prompt renderer the head is the fixed prompt plus the live tools.
			if (!this.#rebuildSystemPrompt) {
				if (!this.#host.isDisposed() && (!commitIf || commitIf())) this.#commitHead(undefined, "refresh");
				return;
			}
			const prepared = await this.#prepareBaseSystemPrompt();
			if (commitIf && !commitIf()) return;
			prepared?.commit?.();
		});
	}

	/** Whether tool changes on `model` ride after the cached prefix: its provider carries them and has not refused to. */
	#carries(model: Model): boolean {
		if (!carriesToolChanges(model) || this.#carryRefused.has(`${model.provider}\0${model.id}`)) return false;
		const wire = this.#heads.get(wireModelKey(model))?.wire;
		// An owned in-band dialect renders the tools into the system prompt: a tool change rewrites it. Pruned
		// descriptions ride the system prompt's catalogue too: a carried tool would arrive undescribed.
		return wire?.dialect === undefined && wire?.pruned !== true;
	}

	/**
	 * The provider refused to carry tool changes for a model (OpenAI rejected `additional_tools`) and
	 * redeclares its tools from now on: later tool changes on it are held like any uncarried model's.
	 */
	noteToolCarryRefused(provider: string, modelId: string): void {
		this.#carryRefused.add(`${provider}\0${modelId}`);
	}

	/** Whether live state differs from the committed head and the change is held for a warm cache. */
	get headChangeHeld(): boolean {
		return this.#headDrift;
	}

	/** Whether committing now would change what the current model's head sends. Renders; commits nothing. */
	liveHeadDiffers(): Promise<boolean> {
		return this.runToolRegistryMutation(() => this.#liveHeadDiffers());
	}

	async #liveHeadDiffers(): Promise<boolean> {
		const model = this.#host.model();
		const head = model ? this.#heads.get(wireModelKey(model)) : undefined;
		if (!head || head.modelKey !== this.#headModelKey) return true;
		const prepared = await this.#prepareBaseSystemPrompt();
		let wire: WireTools | undefined;
		try {
			wire = this.#host.agent.liveWireTools();
		} catch {
			// An unserializable schema cannot be compared; a fold reports it.
			return true;
		}
		const live = headHashes(prepared?.systemPrompt ?? this.#baseSystemPrompt, wire);
		return live.promptHash !== head.promptHash || live.toolsHash !== head.toolsHash;
	}

	/** Renders the base prompt for the live tools; committing it folds the head. */
	async #prepareBaseSystemPrompt(isCurrent?: () => boolean): Promise<SystemPromptPreparation | undefined> {
		if (this.#host.isDisposed() || !this.#rebuildSystemPrompt || isCurrent?.() === false) return;
		const activeToolNames = this.getActiveToolNames();
		this.#setActiveToolNames?.(activeToolNames);
		const previousBaseSystemPrompt = this.#baseSystemPrompt;
		const candidate = this.#derivePromptSurface();
		const promptTools = activeToolNames
			.map(name => this.#toolRegistry.get(name))
			.filter((tool): tool is AgentTool => tool != null);
		const mountedTools = [...(this.#toolCommands?.mountedNames ?? [])].flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		const signature = this.#promptSurfaceScope.run(candidate, () =>
			this.#computeAppliedToolSignature(activeToolNames, promptTools, mountedTools),
		);
		const rendered = await this.#renderHead(activeToolNames, candidate, signature);
		if (!rendered) return;
		return {
			systemPrompt: rendered.built.systemPrompt,
			commit: () => {
				// Publish only to a live, current session whose base this preparation still owns: a
				// handler may have folded while this preparation awaited its commit.
				if (this.#host.isDisposed() || isCurrent?.() === false) return false;
				if (this.#baseSystemPrompt !== previousBaseSystemPrompt) return true;
				this.#commitHead(rendered, "refresh");
				return true;
			},
		};
	}

	/** Stages memory prompt injection; the owning turn commits it together with extension policy. */
	async buildSystemPromptForAgentStart(
		promptText: string,
		isCurrent: () => boolean,
		signal?: AbortSignal,
	): Promise<SystemPromptPreparation> {
		const backend = await resolveMemoryBackend(this.#host.settings);
		if (!isCurrent() || !backend.beforeAgentStartPrompt) return { systemPrompt: this.#baseSystemPrompt };

		try {
			const memory = await backend.beforeAgentStartPrompt(this.#host.memoryBackendSession(), promptText, signal);
			if (!isCurrent() || !memory) return { systemPrompt: this.#baseSystemPrompt };
			const injected = memory.context;
			// Promotion appends to the head, so it only lands where a fold is free (a transcript's
			// first turn); a warm resumed transcript keeps its head and gets the notice alone.
			if (!injected || !this.#headFoldAllowed(false)) {
				return {
					systemPrompt: this.#baseSystemPrompt,
					memoryNotice: memory.notice,
					commit: () => isCurrent() && memory.commit(),
				};
			}

			let refreshed: SystemPromptPreparation | undefined;
			try {
				refreshed = await this.runToolRegistryMutation(() => this.#prepareBaseSystemPrompt(isCurrent));
			} catch (refreshErr) {
				logger.debug("Memory backend prompt refresh after beforeAgentStartPrompt failed", {
					backend: backend.id,
					error: String(refreshErr),
				});
			}
			if (!isCurrent()) return { systemPrompt: this.#baseSystemPrompt };

			const preparedBase = refreshed?.systemPrompt ?? this.#baseSystemPrompt;
			const stablePrompt = [...preparedBase, injected];
			return {
				systemPrompt: stablePrompt,
				memoryNotice: memory.notice,
				commit: () => {
					if (!isCurrent() || !memory.commit()) return false;
					refreshed?.commit?.();
					// A handler may have refreshed tools or policy. Promote the recall onto
					// that winning base, never replace it with the preparation's snapshot.
					const currentBase = this.#baseSystemPrompt;
					this.#host.captureMemoryPromotionSnapshot(currentBase);
					this.#baseSystemPrompt = currentBase === preparedBase ? stablePrompt : [...currentBase, injected];
					this.#commitHead(undefined, "memory");
					return true;
				},
			};
		} catch (err) {
			logger.debug("Memory backend beforeAgentStartPrompt failed", {
				backend: backend.id,
				error: String(err),
			});
			return { systemPrompt: this.#baseSystemPrompt };
		}
	}

	/**
	 * Compose a stable signature for the inputs that `rebuildSystemPrompt` reads.
	 * Two calls producing identical signatures are guaranteed to produce identical
	 * system prompt bytes, so the rebuild can be skipped.
	 *
	 * The signature covers:
	 *   1. Active tool names in order (the prompt renders them in this order).
	 *   2. Active tool labels, descriptions, wire-visible names, and `skill://`
	 *      read capability — all are rendered into the prompt body (see
	 *      `system-prompt.md` `{{label}}: \`{{name}}\`` and `toolPromptNames` in
	 *      `buildSystemPrompt`). The wire name comes from `tool.customWireName` and
	 *      overrides the internal name on the model wire (e.g. `edit` exposes itself
	 *      as `apply_patch` to GPT-5 in apply_patch mode); a stale wire name would
	 *      desync prompt guidance from actual tool routing. Likewise a flipped
	 *      `readsSkillUris` changes skill catalog/URI guidance with identical
	 *      names and descriptions, so it must rebuild too.
	 *   3. The bounded mounted-MCP projection: escaped original-name labels,
	 *      command names, and the omission flag in catalog order. These are
	 *      the exact values rendered by the global command guidance; catalog
	 *      churn wholly behind the fallback does not change the prompt.
	 *   4. MCP server instructions text (per server), since `rebuildSystemPrompt`
	 *      embeds these in the appended prompt under "## MCP Server Instructions".
	 *      A server upgrade can change instructions while keeping tools identical.
	 *   5. Sorted names of mounted skill-reader commands: mounting, unmounting,
	 *      or flipping such a reader changes skill catalog/URI guidance without
	 *      touching the direct inventory, so it must rebuild. Mount churn of
	 *      capability-less tools leaves this segment empty and the prompt stable.
	 *
	 * Settings-driven tool metadata is covered automatically: built-in tools that
	 * depend on settings expose `description`/`label` via getters (see `TaskTool`,
	 * `SearchToolBm25Tool`, `EditTool`), and the signature reads them live on every
	 * call - so a settings flip that mutates the rendered string differs the signature
	 * the next time {@link applyActiveToolsByName} runs. Do not refactor `describeTool`
	 * to cache per-tool strings without preserving this property.
	 *
	 * Inputs NOT covered: tool input schemas and other settings-driven render inputs
	 * (their setting listeners propose through {@link proposeHeadRefresh}); memory
	 * instructions read from disk; and SDK-init-time closure constants in `sdk.ts`.
	 * A fold re-renders everything regardless of the signature.
	 *
	 * The calendar date is deliberately NOT part of the signature: the date/cwd
	 * reminder rides on the first user turn at request time (`date-cwd-reminder`),
	 * so a session spanning midnight must NOT rebuild a prompt that no longer
	 * embeds the date — the reminder picks up the new day on its own.
	 */
	#computeAppliedToolSignature(
		toolNames: string[],
		tools: AgentTool[],
		mountedTools: readonly AgentTool[] = [],
	): string {
		// Order-preserving join: any reorder must produce a different signature so
		// the rebuild fires and the new tool list reaches the API.
		const nameSegment = toolNames.join("\u0001");
		const describeTool = (tool: AgentTool): string =>
			`${tool.name}=${tool.label ?? ""}|${tool.description ?? ""}|${tool.customWireName ?? ""}|${toolReadsSkillUris(tool)}`;
		const descriptionSegment = tools.map(describeTool).join("\u0002");
		// MCP inputs come from the surface in scope, so a trigger can hold the committed ones.
		const surface = this.#promptSurfaceScope.getStore() ?? this.#promptSurface;
		const mountedMCPRouteSegment = surface.mcpRoutes;
		// Sorted by server name so transport flap order does not perturb the signature.
		const instructionsSegment = mcpInstructionsSignature(surface.mcpInstructions);
		// The non-MCP remainder of the tool command inventory is deliberately NOT part
		// of the signature: its mount/unmount announces itself through
		// `#notifyToolCommandMountDelta` rather than rewriting the system prompt, keeping
		// the provider cache prefix byte-stable. Mounted MCP routes are the narrow
		// exception above, bounded to the exact projection rendered in the global
		// route guidance so churn wholly behind its fallback does not rebuild.
		// Mounted reader commands stay out of the direct inventory, but a mounted
		// skill reader still drives catalog/URI guidance: hash only the sorted
		// names of mounted readers so their mount/unmount/flip rebuilds, while
		// mount churn of capability-less tools keeps the prompt byte-stable.
		const mountedReaderSegment = mountedTools
			.filter(tool => toolReadsSkillUris(tool))
			.map(tool => tool.name)
			.sort()
			.join("\u0002");
		const securitySegment = surface.securityEnabled ? "1" : "0";
		return `${nameSegment}\u0003${descriptionSegment}\u0007${instructionsSegment}\u0008${mountedMCPRouteSegment}\u0009${mountedReaderSegment}\u000a${securitySegment}`;
	}

	/**
	 * Replace MCP tools in the registry, enabling newly discovered manager tools
	 * while preserving the selection of existing ones. Refreshes are serialized
	 * so an older asynchronous prompt rebuild cannot commit after a newer catalog
	 * snapshot. During vibe mode, new tools wait for vibe exit.
	 */
	refreshMCPTools(mcpTools: CustomTool[]): Promise<void> {
		const snapshot = [...mcpTools];
		return this.runToolRegistryMutation(() =>
			this.#host.isDisposed() ? Promise.resolve() : this.#applyMCPToolRefresh(snapshot),
		);
	}

	async #applyMCPToolRefresh(mcpTools: CustomTool[]): Promise<void> {
		const previousMcpTools = new Map<string, AgentTool>();
		for (const [name, tool] of this.#toolRegistry) {
			if (isMCPToolName(name)) previousMcpTools.set(name, tool);
		}
		const previousMcpManagerToolNames = new Set(this.#mcpManagerToolNames);
		const previousActiveMcpToolNames = new Set(this.getEnabledToolNames().filter(isMCPToolName));
		const restorePreviousMcpTools = () => {
			for (const name of this.#toolRegistry.keys()) {
				if (isMCPToolName(name)) this.#toolRegistry.delete(name);
			}
			for (const [name, tool] of previousMcpTools) this.#toolRegistry.set(name, tool);
			this.#mcpManagerToolNames = previousMcpManagerToolNames;
		};

		const extensionRunner = this.#host.extensionRunner();
		const managerTools = deduplicateMCPToolsByName(mcpTools).map(customTool => {
			const wrapped = wrapToolWithMetaNotice(
				CustomToolAdapter.wrap(customTool, this.#getCustomToolContext) as AgentTool,
			);
			return (extensionRunner ? new ExtensionToolWrapper(wrapped, extensionRunner) : wrapped) as AgentTool;
		});
		const managerToolSet = new Set(managerTools);
		const reconciledTools = deduplicateMCPToolsByName([...this.#extensionMcpTools.values(), ...managerTools]);

		for (const name of this.#toolRegistry.keys()) {
			if (isMCPToolName(name)) this.#toolRegistry.delete(name);
		}
		this.#mcpManagerToolNames.clear();
		for (const tool of reconciledTools) {
			this.#toolRegistry.set(tool.name, tool);
			if (managerToolSet.has(tool)) this.#mcpManagerToolNames.add(tool.name);
		}

		// Refresh replaces implementations, not an extension's selection; the
		// apply below fixes the presentation order (`presentationOrder`).
		// Names previously supplied by extensions keep their selection if ownership changes.
		const vibeActive = this.#installedVibeToolNames.size > 0;
		const nextActive = this.#getActiveNonMCPToolNames();
		for (const name of this.#toolRegistry.keys()) {
			if (
				isMCPToolName(name) &&
				(previousActiveMcpToolNames.has(name) ||
					(!vibeActive && this.#mcpManagerToolNames.has(name) && !previousMcpTools.has(name)))
			) {
				nextActive.push(name);
			}
		}
		try {
			await this.#applyActiveToolsByName(nextActive);
			if (this.#host.isDisposed()) {
				restorePreviousMcpTools();
			} else {
				if (vibeActive) this.#vibeDeferredMcpRefresh = true;
				// The settled mutation promise may retain this async frame; drop
				// rollback references as soon as the new generation commits.
				previousMcpTools.clear();
			}
		} catch (error) {
			restorePreviousMcpTools();
			throw error;
		}
	}

	/** Replaces RPC host-owned tools and refreshes the active set before the next model call. */
	refreshRpcHostTools(rpcTools: AgentTool[]): Promise<void> {
		const snapshot = [...rpcTools];
		return this.runToolRegistryMutation(() => this.#applyRpcHostToolRefresh(snapshot));
	}

	async #applyRpcHostToolRefresh(rpcTools: AgentTool[]): Promise<void> {
		const nextToolNames = rpcTools.map(tool => tool.name);
		const uniqueToolNames = new Set(nextToolNames);
		if (uniqueToolNames.size !== nextToolNames.length) {
			throw new Error("RPC host tool names must be unique");
		}

		for (const name of uniqueToolNames) {
			// MCP refreshes replace every `mcp__` registry entry wholesale, so a host
			// tool in that namespace would be dropped by the next catalog refresh.
			if (isMCPToolName(name)) {
				throw new Error(`RPC host tool "${name}" uses the "mcp__" prefix, which is reserved for MCP tools`);
			}
			if (this.#toolRegistry.has(name) && !this.#rpcHostToolNames.has(name)) {
				throw new Error(`RPC host tool "${name}" conflicts with an existing tool`);
			}
		}

		const previousRpcHostToolNames = new Set(this.#rpcHostToolNames);
		const previousActiveToolNames = this.getEnabledToolNames();
		const previousRpcHostTools = new Map(
			[...previousRpcHostToolNames].flatMap(name => {
				const tool = this.#toolRegistry.get(name);
				return tool ? [[name, tool] as const] : [];
			}),
		);
		for (const name of previousRpcHostToolNames) {
			this.#toolRegistry.delete(name);
		}
		this.#rpcHostToolNames.clear();

		const extensionRunner = this.#host.extensionRunner();
		for (const tool of rpcTools) {
			const metaWrapped = wrapToolWithMetaNotice(tool);
			const finalTool = (
				extensionRunner ? new ExtensionToolWrapper(metaWrapped, extensionRunner) : metaWrapped
			) as AgentTool;
			this.#toolRegistry.set(finalTool.name, finalTool);
			this.#rpcHostToolNames.add(finalTool.name);
		}

		const activeNonRpcToolNames = previousActiveToolNames.filter(name => !previousRpcHostToolNames.has(name));
		const preservedRpcToolNames = previousActiveToolNames.filter(
			name => previousRpcHostToolNames.has(name) && this.#rpcHostToolNames.has(name),
		);
		const autoActivatedRpcToolNames = rpcTools
			.filter(tool => !tool.hidden && !previousRpcHostToolNames.has(tool.name))
			.map(tool => tool.name);
		try {
			await this.#applyActiveToolsByName(
				Array.from(new Set([...activeNonRpcToolNames, ...preservedRpcToolNames, ...autoActivatedRpcToolNames])),
			);
		} catch (error) {
			for (const name of this.#rpcHostToolNames) this.#toolRegistry.delete(name);
			this.#rpcHostToolNames = previousRpcHostToolNames;
			for (const [name, tool] of previousRpcHostTools) this.#toolRegistry.set(name, tool);
			throw error;
		}
	}
}

function registeredFilesystemSourcePath(runner: ExtensionRunner | undefined, name: string): string | undefined {
	const path = runner?.getRegisteredTool(name)?.sourceInfo.path;
	return path && isFilesystemSourcePath(path) ? path : undefined;
}
