import { AsyncLocalStorage } from "node:async_hooks";
import type { Agent, AgentMessage, AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { Model, Tool } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { isRecord, logger, prompt, stringProperty, structuredCloneJSON, untilAborted } from "@oh-my-pi/pi-utils";
import { reset as resetCapabilities } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import { shouldInlineToolDescriptors } from "../config/inline-tool-descriptors-mode";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString } from "../config/model-resolver";
import { cfgJudgmentAttemptTimeoutMs } from "../config/model-settings";
import type { Settings } from "../config/settings";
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
import toolRosterNoticePrompt from "../prompts/system/tool-roster-notice.md" with { type: "text" };
import evalPreludeGuidePrompt from "../prompts/tools/eval-prelude-first-call.md" with { type: "text" };
import { type BuildSystemPromptResult, type RenderedToolCatalog, toolReadsSkillUris } from "../system-prompt";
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
import { quotePosixArgumentIfNeeded } from "../utils/shell-quote";
import {
	isMountableAsToolCommand,
	listToolCommands,
	planToolCommandPromptDocs,
	type ToolCommandState,
	toolCommandDocsFor,
	toolCommandEntries,
	toolCommandHostAvailable,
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
import type { ClientBridge, ClientBridgePermissionOutcome } from "./client-bridge";
import { recordToolApprovalRequested, recordToolApprovalResolved } from "./tool-approval-records";
import { matchModelPattern } from "../utils/model-patterns";
import { resolveToolWireName } from "../utils/tool-wire-name";
import type { CustomMessage } from "./messages";
import { SESSION_AGENT_NOTICE_TYPE } from "./queued-messages";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { cfgDisabledExtensions, cfgSkills, type SkillsSettings } from "../extensibility/settings";
import {
	cfgExternalThinking,
	cfgIncludeModelInPrompt,
	cfgInlineToolDescriptors,
	cfgSkillful,
	systemPromptTemplatePatterns,
} from "./settings";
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
	cfgToolsMcpLazyThreshold,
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
	/**
	 * Monotonic count of steering arrivals fired so far. The permission gate
	 * snapshots it when it parks, so its read of
	 * {@link steeringArrivalAdmitted} covers exactly the arrivals inside its
	 * own wait window — never a group that fired before the dialog opened.
	 */
	steeringArrivalSeq(): number;
	/**
	 * The user-message groups admitted by the steering arrivals after `since`
	 * (a snapshot from {@link steeringArrivalSeq}), flattened in admission
	 * order — first post-park arrival first — or `undefined` when none. The
	 * permission gate promotes exactly these messages: an agent-authored
	 * steer enqueued in the same window never fired the signal and must not
	 * ride the promotion ahead of the user's superseding message, and an
	 * earlier pre-dialog steer must not be re-promoted by a later dialog.
	 */
	steeringArrivalAdmitted(since?: number): readonly AgentMessage[] | undefined;
	/**
	 * Release a park snapshot taken by {@link steeringArrivalSeq} once its
	 * dialog ends without superseding (the read in
	 * {@link steeringArrivalAdmitted} releases it on the supersede path).
	 * Without this, sessions that steer often but rarely supersede a dialog
	 * would pin every arrival group since that stale snapshot forever.
	 */
	steeringArrivalRelease(seq: number): void;
	queuedMessageCount(): number;
	planModeEnabled(): boolean;
	model(): Model | undefined;
	memoryBackendSession(): MemoryBackendStartOptions["session"];
	clearInheritedProviderPromptCacheKey(): void;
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
 * to render: the live state, or a frozen prefix's committed roster when a
 * rebuild re-renders it. `hiddenSkillNames` is the visibility selected for this render.
 * Supplied by `sdk.ts`; called on every prompt rebuild.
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
	getMcpServerInstructions?: () => Map<string, string> | undefined;
	/**
	 * Whether `o2ctl mcp help <server>` can serve the named server: the session serves
	 * `o2ctl mcp` and its own manager knows the server. Only such servers' routes collapse
	 * into server-level guidance; omitted, every mounted MCP route lists individually.
	 */
	canInspectMcpServer?: (serverName: string) => boolean;
	/**
	 * Whether enabled MCP tools present as eval namespaces (`mcp.evalNamespaces`)
	 * while `eval` is top-level; read at every apply.
	 */
	bindsMcpToEval?: () => boolean;
	/** Eval-bound names of the construction slate ({@link SessionTools.getEvalBoundToolNames}). */
	evalBoundToolNames?: Iterable<string>;
	toolCommands?: ToolCommandState;
	setActiveToolNames?: (names: Iterable<string>) => void;
	baseSystemPrompt: string[];
	systemPromptSources?: SystemPromptSources;
	/** Tool catalog the initial base prompt renders ({@link BuildSystemPromptResult.toolCatalog}). */
	systemPromptToolCatalog?: RenderedToolCatalog;
	skills?: Skill[];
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

export interface MCPCollapsedServerGuidance {
	readonly serverName: string;
	/** Shell-quoted `<server>` argument for `o2ctl mcp help`/`o2ctl mcp tools`. */
	readonly shellArg: string;
	readonly toolCount: number;
	readonly sampleTools: readonly string[];
}

export interface MCPToolCommandGuidanceOptions {
	/**
	 * Total mounted MCP tool count above which individual tool rows collapse into
	 * deterministic server-level entries (`0` or omitted = always list individually).
	 */
	readonly lazyThreshold?: number;
	/** Whether a server's routes may collapse; omitted, every server's may. The rest list individually. */
	readonly canCollapseServer?: (serverName: string) => boolean;
}

export interface MCPToolCommandGuidanceProjection {
	readonly mappings: readonly MCPToolCommandGuidanceMapping[];
	/** Server rows the collapsed guidance renders, within the row and text bounds `mappings` share. */
	readonly collapsedServers: readonly MCPCollapsedServerGuidance[];
	/** Every server whose routes collapse into server-level guidance, rendered or omitted; empty when none collapse. */
	readonly collapsedServerNames: ReadonlySet<string>;
	/** Collapsed servers the bound leaves out of `collapsedServers`; `o2ctl mcp list` names them. */
	readonly omittedServerCount: number;
	/** Routes the guidance accounts for: every collapsed server's routes, then the listed `mappings`. */
	readonly coveredRoutes: readonly MountedMCPToolRoute[];
	readonly hasOmittedMappings: boolean;
}

const MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPING_DATA_LENGTH = 4000;
const MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPINGS = 64;
const MAX_MCP_COLLAPSED_SAMPLE_TOOLS = 3;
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

/**
 * Projection options for mounted MCP route guidance. A server's routes collapse into one
 * server-level row only when `o2ctl mcp help <server>`, which that row sends readers to, can
 * serve it; the prompt, the route signature, mount-notice suppression and the instructions
 * notice all read this one gate.
 */
export function mcpToolCommandGuidanceOptions(
	settings: Settings,
	canInspectServer: ((serverName: string) => boolean) | undefined,
): MCPToolCommandGuidanceOptions {
	return canInspectServer
		? { lazyThreshold: cfgToolsMcpLazyThreshold.get(settings), canCollapseServer: canInspectServer }
		: {};
}

/**
 * Server instructions the system prompt carries inline: every server's but those whose tools
 * collapse into server-level guidance, which `o2ctl mcp help <server>` shows instead. A copy.
 */
export function inlinedMcpServerInstructions(
	instructions: ReadonlyMap<string, string> | undefined,
	collapsedServerNames: ReadonlySet<string>,
): Map<string, string> {
	const inlined = new Map<string, string>();
	if (!instructions) return inlined;
	for (const [server, text] of instructions) {
		if (text.length > 0 && !collapsedServerNames.has(server)) inlined.set(server, text);
	}
	return inlined;
}

/**
 * Server instructions that collapsed server-level guidance leaves behind `o2ctl mcp help <server>`,
 * keyed by server name so mid-session changes or withdrawals can emit a refetch or removal notice.
 */
function collapsedMcpServerInstructions(
	instructions: ReadonlyMap<string, string> | undefined,
	collapsedServerNames: ReadonlySet<string>,
): Map<string, string> {
	const collapsed = new Map<string, string>();
	if (!instructions) return collapsed;
	for (const [server, text] of instructions) {
		if (text.length > 0 && collapsedServerNames.has(server)) collapsed.set(server, text);
	}
	return collapsed;
}

function formatMCPToolCommandGuidanceLabel(label: string): string {
	return (JSON.stringify(label) ?? '""')
		.replaceAll("`", "\\u0060")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");
}

/**
 * Project exact live MCP routes into the bounded, Markdown-safe guidance data rendered by
 * the static MCP guidance prompt. Above the lazy threshold, servers that may collapse become
 * deterministic server-level rows; the rest list one mapping per route. Rows of both kinds
 * share one row and text bound.
 */
export function projectMountedMCPToolCommandGuidance(
	routes: Iterable<MountedMCPToolRoute>,
	options?: MCPToolCommandGuidanceOptions,
): MCPToolCommandGuidanceProjection {
	const allRoutes = [...routes];
	const lazyThreshold = options?.lazyThreshold ?? 0;
	const collapse = lazyThreshold > 0 && allRoutes.length > lazyThreshold;
	const serverCollapses = new Map<string, boolean>();
	const byServer = new Map<string, MountedMCPToolRoute[]>();
	const coveredRoutes: MountedMCPToolRoute[] = [];
	const listedRoutes: MountedMCPToolRoute[] = [];
	for (const route of allRoutes) {
		let collapses = serverCollapses.get(route.mcpServerName);
		if (collapses === undefined) {
			collapses = collapse && (options?.canCollapseServer?.(route.mcpServerName) ?? true);
			serverCollapses.set(route.mcpServerName, collapses);
		}
		if (!collapses) {
			listedRoutes.push(route);
			continue;
		}
		const serverRoutes = byServer.get(route.mcpServerName);
		if (serverRoutes) serverRoutes.push(route);
		else byServer.set(route.mcpServerName, [route]);
	}

	let remainingRows = MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPINGS;
	let remainingDataLength = MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPING_DATA_LENGTH;
	const collapsedServers: MCPCollapsedServerGuidance[] = [];
	let omittedServerCount = 0;
	const servers = [...byServer].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	for (const [serverName, serverRoutes] of servers) {
		serverRoutes.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
		coveredRoutes.push(...serverRoutes);
		const sampleTools = serverRoutes.slice(0, MAX_MCP_COLLAPSED_SAMPLE_TOOLS).map(route => route.name);
		const shellArg = quotePosixArgumentIfNeeded(serverName);
		let dataLength = shellArg.length;
		for (const sample of sampleTools) dataLength += sample.length;
		if (remainingRows === 0 || dataLength > remainingDataLength) {
			omittedServerCount++;
			continue;
		}
		collapsedServers.push({ serverName, shellArg, toolCount: serverRoutes.length, sampleTools });
		remainingRows--;
		remainingDataLength -= dataLength;
	}

	const mappings: MCPToolCommandGuidanceMapping[] = [];
	let hasOmittedMappings = false;
	for (const route of listedRoutes) {
		const label = formatMCPToolCommandGuidanceLabel(route.mcpToolName);
		const mappingDataLength = label.length + route.name.length;
		if (remainingRows === 0 || mappingDataLength > remainingDataLength) {
			hasOmittedMappings = true;
			continue;
		}
		const mapping = { ...route, label, path: route.name };
		mappings.push(mapping);
		coveredRoutes.push(mapping);
		remainingRows--;
		remainingDataLength -= mappingDataLength;
	}
	return {
		mappings,
		collapsedServers,
		collapsedServerNames: new Set(byServer.keys()),
		omittedServerCount,
		coveredRoutes,
		hasOmittedMappings,
	};
}

const TOOL_ROSTER_NOTICE_MESSAGE_TYPE = "tool-roster-notice";
const TOOL_COMMAND_MOUNT_NOTICE_MESSAGE_TYPE = "tool-command-mount-notice";
const EVAL_PRELUDE_NOTICE_MESSAGE_TYPE = "eval-prelude-notice";
const MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE = "mcp-instructions-notice";
const EVAL_PRELUDE_GUIDE_MESSAGE_TYPE = "eval-prelude-guide";
const SKILL_NOTICE_MESSAGE_TYPE = "skill-notice";

/** Custom entry holding the digest of the base prompt the branch's primary model calls are built from. */
const SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE = "system-prompt-digest";

/**
 * Least time between two rediscoveries started by `skill://` names no loaded skill owns, so a typo
 * read in a loop (a shell resolving one URL per spawned command) costs one pass per interval
 * rather than one per read, while a skill installed after a miss is found once it has passed.
 */
const UNKNOWN_SKILL_REDISCOVERY_INTERVAL_MS = 2_000;

/** Equal digests mean equal prompt blocks. */
function systemPromptDigest(blocks: readonly string[]): string {
	let hash = BigInt(blocks.length);
	for (const block of blocks) hash = Bun.hash.wyhash(block, hash);
	return hash.toString(16);
}

/** Whether two prompts carry the same blocks in the same order. */
function samePromptBlocks(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((block, index) => block === right[index]);
}

/** The digest a branch entry records, `undefined` for a malformed record, or `null` when it is not a record. */
export function promptDigestOfEntry(entry: SessionEntry): string | undefined | null {
	if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE) return null;
	return typeof entry.data === "string" ? entry.data : undefined;
}

/** Tool names added/removed by one hidden {@link TOOL_ROSTER_NOTICE_MESSAGE_TYPE} message. */
interface ToolRosterNoticeDetails {
	added: string[];
	removed: string[];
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

/** Server instructions one hidden {@link MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE} message announced, pointed to, or withdrew. */
interface McpInstructionsNoticeDetails {
	announced: Array<{ server: string; instructions: string }>;
	/** Collapsed servers whose instructions the notice left to `o2ctl mcp help <server>`, with the revision pointed to. */
	pointed: Array<{ server: string; instructions: string }>;
	removed: string[];
}

/** Order-independent signature of MCP server instructions, as the prompt's instructions section renders them. */
function mcpInstructionsSignature(instructions: ReadonlyMap<string, string>): string {
	const entries: string[] = [];
	for (const [server, text] of instructions) entries.push(`${server}=${text}`);
	return entries.sort().join("\u0006");
}

/** Parameter fingerprints by wire schema: `toolWireSchema` returns one cached object per `parameters` value. */
const wireSchemaFingerprints = new WeakMap<object, string>();

/**
 * What the tool catalog renders for one tool besides its name: description, parameters and
 * examples. Parameters hash as JSON, never by object identity, so a getter that builds an equal
 * schema on every read keeps the shape stable.
 */
function catalogEntryShape(tool: Tool): string {
	const schema = toolWireSchema(tool);
	let parameters = wireSchemaFingerprints.get(schema);
	if (parameters === undefined) {
		parameters = Bun.hash(JSON.stringify(schema)).toString(36);
		wireSchemaFingerprints.set(schema, parameters);
	}
	const examples = tool.examples === undefined ? "" : Bun.hash(JSON.stringify(tool.examples)).toString(36);
	return `${tool.description ?? ""}\u0000${parameters}\u0000${examples}`;
}

/** {@link catalogEntryShape} of every entry `catalog` rendered, by tool name; `undefined` without a catalog. */
function catalogShapes(catalog: RenderedToolCatalog | undefined): ReadonlyMap<string, string> | undefined {
	if (!catalog) return undefined;
	const shapes = new Map<string, string>();
	for (const [name, tool] of catalog.tools) shapes.set(name, catalogEntryShape(tool));
	return shapes;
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
 * Prompt-affecting state frozen at each base rebuild. Tools render their
 * provider-visible text from this snapshot instead of live settings, so
 * mid-session toggles leave the cached prefix byte-stable and ride hidden
 * notices until the next rebuild absorbs them.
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
	/** Collapsed servers' instructions left behind `o2ctl mcp help <server>` at the last prompt build, by server. */
	mcpHelpInstructions: ReadonlyMap<string, string>;
	/** Whether `security://` prompt guidance is enabled (reconciled via `cfgSessionToolGates`). */
	securityEnabled: boolean;
}

/**
 * Tool roster a committed base prompt rendered, captured for prefix-bound
 * models. While a roster change is held out of that prompt, a forced rebuild
 * re-renders this roster first (see `SessionTools.#prepareHeldRosterPrompt`).
 */
interface PromptRoster {
	/** Active tool names the render listed. */
	readonly toolNames: string[];
	/** Registry entries the render could read. */
	readonly tools: Map<string, AgentTool>;
	/** Tool command state over {@link tools} with the mounts the render listed. */
	readonly toolCommands: ToolCommandState | undefined;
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

/** Owns tool registration, presentation, prompt rebuilding, skills, and permissions. */
/**
 * How `#applyActiveToolsByName` decides whether to rebuild the base system prompt:
 * - `"implicit"`: rebuild only when `triggerSignature` changed, and freeze if the
 *   transcript is prefix-bound (background/implicit roster updates ride notices).
 * - `"on-change"`: rebuild only when `triggerSignature` changed, never freezing
 *   (explicit settings-gated tool reconciles: skips no-op edits such as raising
 *   `task.maxRecursionDepth` at depth 0, while still rebuilding when a tool was
 *   added/removed or a live tool description/wire name changed).
 * - `"force"`: always rebuild even when `triggerSignature` matches, never freezing.
 */
type PromptRefreshMode = "implicit" | "on-change" | "force";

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
	#pendingToolRosterDelta: { added: Set<string>; removed: Set<string> } | undefined;
	#pendingToolRosterDeltaAfterBase: { added: Set<string>; removed: Set<string> } | undefined;
	#pendingToolCommandMountDelta: { added: Set<string>; removed: Set<string> } | undefined;
	/**
	 * Whether the current {@link #baseSystemPrompt} is a newer roster snapshot than
	 * the provider has received. Changes after that rebuild are tracked separately:
	 * if the base is delivered, only those changes need a notice; if a per-turn
	 * override hides it, the complete pending delta still does.
	 */
	#basePromptReflectsRosterDelta = false;
	/**
	 * Newest assistant reply restored with the transcript this session was
	 * created with, and the recorded digest of the prompt that transcript was
	 * sent with, until this session's first primary model call; see
	 * {@link #implicitRebuildBinding}.
	 */
	#restoredTranscript: { reply: AgentMessage; promptDigest: string } | undefined;
	/** Base-prompt digest of the last primary model call, until its reply ends. */
	#capturedPromptDigest: string | undefined;
	/** Base-prompt digest each primary reply with provider output was produced under. */
	readonly #replyPromptDigests = new WeakMap<AgentMessage, string>();
	/**
	 * Newest digest found in a branch view and how much of it was scanned. The
	 * session manager's memoized view only grows in place, so a later read of
	 * the same array scans just the appended entries.
	 */
	#recordedDigestScan: { branch: readonly SessionEntry[]; scanned: number; digest: string | undefined } | undefined;
	/** {@link currentPromptDigest} for the base prompt array it hashed. */
	#currentPromptDigest: { base: readonly string[]; digest: string } | undefined;
	/**
	 * Tool commands the model has already been told are mounted.
	 * Seeded lazily from persisted history on resume (see
	 * {@link #ensureAnnouncedMountsSeeded}) and updated as notices are emitted, so
	 * a host reconnect that re-mounts the same command does not re-announce it.
	 */
	#announcedMounts = new Set<string>();
	#announcedMountsSeeded = false;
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
	#lastAppliedToolSignature: string | undefined;
	/** Tool signature matching the startup `baseSystemPrompt`, used by no-op reconciles before the first commit. */
	#initialToolSignature: string | undefined;
	/**
	 * {@link catalogEntryShape} of each tool the committed base prompt's catalog
	 * rendered, from the metadata the render used; `undefined` while the prompt
	 * carries no catalog. See {@link refreshToolCatalog}.
	 */
	#promptToolShapes: ReadonlyMap<string, string> | undefined;
	/** Roster {@link #baseSystemPrompt} rendered; captured only for prefix-bound models. */
	#basePromptRoster: PromptRoster | undefined;
	/** A frozen roster change is held out of {@link #baseSystemPrompt}, riding notices instead. */
	#promptRosterHeld = false;
	/** A tool-surface apply committed since {@link takeStepNotices} last looked. */
	#stepNoticesDue = false;
	/** Full enabled set, including tools demoted from the model-visible surface. */
	#enabledToolNames = new Set<string>();
	/** Enabled MCP tools presented only as eval namespace methods: neither top-level nor a tool command. */
	#evalBoundNames = new Set<string>();
	/** Enabled mountable tools presented top-level only because `bash`, the command transport, is not enabled. */
	#transportDemotedNames = new Set<string>();
	#bindsMcpToEval: SessionToolsOptions["bindsMcpToEval"];
	/**
	 * Tool command names the current base system prompt renders in its catalog
	 * (the last rebuild's {@link BuildSystemPromptResult.toolCommandCatalogNames}). Consulted
	 * when a pending mount notice is delivered: a command the outgoing prompt already
	 * lists is recorded as announced without a redundant notice line. Empty when the
	 * prompt carries no catalog (no mounts, or a custom prompt that omits the section).
	 */
	#basePromptToolCommandNames: ReadonlySet<string> = new Set();
	/**
	 * Mounted MCP commands whose route line, with its catalog summary, the
	 * committed base prompt renders. A command mounted since needs a notice even
	 * when the live route projection lists it: a frozen prompt never shipped it.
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
	#promptModelKey: string | undefined;
	/** Inline-descriptor decision of the model the base prompt was rendered for. */
	#promptInlineDescriptors: boolean | undefined;
	/** `systemPromptTemplates` path selected for the model the base prompt was rendered for. */
	#promptTemplate: string | undefined;
	#rebuildSystemPrompt: SessionToolsOptions["rebuildSystemPrompt"];
	#getMcpServerInstructions: SessionToolsOptions["getMcpServerInstructions"];
	#canInspectMcpServer: SessionToolsOptions["canInspectMcpServer"];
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
	 * `ReadTool.parameters`, and `EvalTool.description` must freeze to the same
	 * state — reading live settings per request would mutate the provider tool
	 * prefix without the intended prompt refresh. The refresh lifecycle updates it.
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
		this.#getMcpServerInstructions = options.getMcpServerInstructions;
		this.#canInspectMcpServer = options.canInspectMcpServer;
		this.#bindsMcpToEval = options.bindsMcpToEval;
		this.#toolCommands = options.toolCommands;
		if (this.#toolCommands && this.#toolCommands.tools !== this.#toolRegistry) {
			throw new Error("tool command state must reference the canonical session tool map");
		}
		if (this.#toolCommands) this.#toolCommands.decorateExecution = tool => this.#wrapToolForAcpPermission(tool);
		this.#setActiveToolNames = options.setActiveToolNames;
		this.#baseSystemPrompt = options.baseSystemPrompt;
		this.#systemPromptSources = options.systemPromptSources;
		this.#promptToolShapes = catalogShapes(options.systemPromptToolCatalog);
		const restoredReply = this.#latestReply();
		const restoredPromptDigest = restoredReply && this.recordedPromptDigest();
		this.#restoredTranscript =
			restoredReply && restoredPromptDigest
				? { reply: restoredReply, promptDigest: restoredPromptDigest }
				: undefined;
		this.#skills = options.skills ?? [];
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
		this.#promptSurface = this.#derivePromptSurface();
		this.#basePromptRoutedToolCommandNames = this.#routedSummaryToolCommandNames();
		this.#promptModelKey = this.#currentPromptModelKey();
		this.#promptInlineDescriptors = this.#currentInlineDescriptors();
		this.#promptTemplate = this.#currentPromptTemplate();
		this.captureInitialToolSignature();
	}

	/**
	 * Snapshots the startup tool signature once host closures referencing the session
	 * have bound. No-op `reconcileBuiltinTools` calls before the first commit compare
	 * against this baseline so they do not trigger a redundant prompt rebuild.
	 */
	captureInitialToolSignature(): void {
		if (this.#lastAppliedToolSignature !== undefined) return;
		const initialMountedTools = [...(this.#toolCommands?.mountedNames ?? [])].flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		this.#initialToolSignature = this.#computeAppliedToolSignature(
			this.#host.agent.state.tools.map(tool => tool.name),
			this.#host.agent.state.tools,
			initialMountedTools,
		);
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
	restoreBaseSystemPrompt(prompt: string[], sources: SystemPromptSources | undefined): void {
		this.#baseSystemPrompt = prompt;
		this.#systemPromptSources = sources;
	}

	/** Sources committed with the base prompt; appended blocks (memory promotion) keep them valid. */
	get systemPromptSources(): SystemPromptSources | undefined {
		return this.#systemPromptSources;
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

	/** Drops the active per-turn override; later rebuilds fall back to the base prompt. */
	clearTurnSystemPromptOverride(): void {
		this.#turnSystemPromptOverride = undefined;
	}

	/** The live skill registry: what `skill://` and `/skill:` resolve. */
	get skills(): Skill[] {
		return this.#skills;
	}

	/** Skills the system prompt renders; behind {@link skills} after {@link reloadSkills}. */
	get promptSkills(): Skill[] {
		return this.#promptSkills;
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
	 * only. Before the first message the system prompt is rebuilt at once; mid-session the prompt stays
	 * byte-stable until its next rebuild, and a skill shown again is announced by the skill notice.
	 */
	setSkillHidden(name: string, hidden: boolean): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			if (this.#hiddenSkillNames.has(name) === hidden) return;
			const next = new Set(this.#hiddenSkillNames);
			if (hidden) next.add(name);
			else next.delete(name);
			this.#hiddenSkillNames = next;
			if (this.#host.agent.state.messages.length === 0) await this.refreshBaseSystemPrompt();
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

	/** Stores a re-pointed fixed skill list (see `rediscoverSkills`) and refreshes prompt metadata. */
	async replaceSkills(skills: readonly Skill[]): Promise<void> {
		this.#skills = [...skills];
		this.#promptSkills = this.#skills;
		if (this.#host.agentKind() === "main") {
			setActiveSkills(this.#skills);
		}
		await this.refreshBaseSystemPrompt();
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
	 * published.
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
			const published = getActiveSkills() === this.#skills;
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
	 * `find` from a prefix-bound transcript leaves these descriptions as the
	 * bound prefix rendered them until a rebuild absorbs the change.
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
		const projection = this.#mountedMCPGuidance();
		const liveInstructions = this.#getMcpServerInstructions?.();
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
			// A copy (the committed snapshot must not follow a source that mutates its map) of the
			// instructions the prompt inlines: collapsed servers' stay behind `o2ctl mcp help`.
			mcpInstructions: inlinedMcpServerInstructions(liveInstructions, projection.collapsedServerNames),
			// The bounded mounted-MCP projection the route guidance renders.
			mcpRoutes:
				JSON.stringify({
					mappings: projection.mappings.map(mapping => [mapping.label, mapping.path] as const),
					collapsedServers: projection.collapsedServers.map(
						server => [server.serverName, server.toolCount, server.sampleTools] as const,
					),
					omittedServerCount: projection.omittedServerCount,
					hasOmittedMappings: projection.hasOmittedMappings,
				}) ?? "{}",
			mcpHelpInstructions: collapsedMcpServerInstructions(liveInstructions, projection.collapsedServerNames),
			securityEnabled: cfgSecurityEnabled.get(this.#host.settings) === true,
		};
	}

	/** The live mounted MCP routes' guidance projection, under the per-server `o2ctl mcp help` gate. */
	#mountedMCPGuidance(): MCPToolCommandGuidanceProjection {
		return projectMountedMCPToolCommandGuidance(
			this.#toolCommands ? collectMountedMCPToolRoutes(listToolCommands(this.#toolCommands)) : [],
			mcpToolCommandGuidanceOptions(this.#host.settings, this.#canInspectMcpServer),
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

	/** Whether the active model inlines tool descriptors into the prompt and prunes them from the provider schemas. */
	#currentInlineDescriptors(): boolean | undefined {
		const activeModel = this.#host.model();
		if (!activeModel) return undefined;
		return shouldInlineToolDescriptors(cfgInlineToolDescriptors.get(this.#host.settings), activeModel.id);
	}

	/** `systemPromptTemplates` path the active model selects; a change replaces the whole instruction block. */
	#currentPromptTemplate(): string | undefined {
		const activeModel = this.#host.model();
		if (!activeModel) return undefined;
		return matchModelPattern(systemPromptTemplatePatterns.get(this.#host.settings), formatModelString(activeModel));
	}

	#currentPromptModelKey(): string | undefined {
		const activeModel = this.#host.model();
		if (!activeModel) return undefined;
		if (cfgIncludeModelInPrompt.get(this.#host.settings)) return formatModelString(activeModel);
		// The inline-descriptor decision is per model and selects both the prompt's
		// tool catalog and provider-side description pruning (see `sdk.ts`).
		return `delegation-bias:${resolveDelegationBias(activeModel)}|inline-descriptors:${this.#currentInlineDescriptors()}`;
	}

	/**
	 * Rebuilds model-dependent tool prompts after a model change.
	 *
	 * `retryFallback` marks a hop down the retry fallback chain. It keeps the Model line and the
	 * Delegation wording the prompt was rendered with: re-rendering them changed the prompt's bytes,
	 * and the provider then wrote the whole cached conversation again on every hop. It still rebuilds
	 * when the hop changes what the request must carry for the new model: the edit-mode policy
	 * (#11983), the inline-descriptor decision, which also turns provider-side description pruning
	 * on or off (#14200), or the `systemPromptTemplates` entry the model selects. The kept key makes a
	 * later switch back to the rendered model a no-op, and a deliberate switch (`/model`, `setModel`)
	 * compares against the model the prompt describes.
	 */
	async syncAfterModelChange(previousEditMode: EditModeSetting, options?: { retryFallback?: boolean }): Promise<void> {
		const currentEditMode = this.resolveActiveEditMode();
		const templateChanged = this.#currentPromptTemplate() !== this.#promptTemplate;
		if (options?.retryFallback) {
			const inlineDescriptorsChanged = this.#currentInlineDescriptors() !== this.#promptInlineDescriptors;
			if (previousEditMode !== currentEditMode || inlineDescriptorsChanged || templateChanged) {
				await this.refreshBaseSystemPrompt();
			}
			return;
		}
		const editModeChanged = previousEditMode !== currentEditMode && this.getActiveToolNames().includes("edit");
		// The system prompt selects model-specific policy even when it does not display the model id.
		const modelChanged = this.#currentPromptModelKey() !== this.#promptModelKey;
		if (editModeChanged || modelChanged || templateChanged) {
			await this.refreshBaseSystemPrompt();
		}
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
					type PermissionRaceResult =
						| { kind: "permission"; outcome: ClientBridgePermissionOutcome }
						| { kind: "aborted" }
						| { kind: "steered" };
					const { promise: abortPromise, resolve: resolveAbort } = Promise.withResolvers<PermissionRaceResult>();
					const onAbort = () => resolveAbort({ kind: "aborted" });
					signal?.addEventListener("abort", onAbort, { once: true });
					// The tool call's loop-owned steer signal: aborted when a
					// queued steer is detected while this batch runs, gated on
					// `interruptMode` ("wait" spares side-effecting work — the
					// dialog then simply waits, and the message injects at the
					// next boundary). Racing it instead of a session-level third
					// signal keeps the gate on the loop's own policy. Direct
					// executors without a loop context (e.g. the Cursor bridge)
					// fall back to the session's steering-arrival signal.
					const steeringSignal = ctx?.toolCall?.steeringSignal ?? this.#host.steeringArrivalSignal();
					// Park marker: only arrivals fired after this snapshot
					// belong to this dialog's supersede window — a steer
					// that fired before the dialog opened must keep its
					// natural queue position, not ride this promotion.
					const arrivalParkSeq = this.#host.steeringArrivalSeq();
					// The message that supersedes this dialog delivers at the
					// next batch boundary ahead of older queued steers, so the
					// agent reads the question that stopped the call first —
					// the same "denying steer first" semantics as the TUI
					// approval dialog (agent.prioritizeSteering, #15642).
					// Promote exactly the group whose admission fired the
					// session arrival signal — never whatever else appeared on
					// the queue in the same window: an agent-authored steer
					// enqueued after the dialog opened does not fire it, and
					// promoting it along would deliver it first under the
					// one-at-a-time boundary, making the user's superseding
					// message wait another boundary. Identity-based promotion:
					// text matching could hit an older equal-looking steer.
					const { promise: steerPromise, resolve: resolveSteer } = Promise.withResolvers<PermissionRaceResult>();
					// Only user steering may supersede the dialog. The
					// loop-owned signal aborts — once per run — for ANY queued
					// steering source (agent-authored asides, IRC interrupts
					// included), none of which the user asked to preempt
					// their own dialog, so re-check the arrival channel at
					// the loop abort and only then classify the dialog as
					// superseded. The loop's own interruptMode policy is
					// untouched: a queued non-user steer still injects at
					// the next batch boundary once the call this dialog
					// guards finishes normally.
					const userSteering = new AbortController();
					let superseded = false;
					const finishSteer = (arrived: readonly AgentMessage[]): void => {
						const queued = new Set(this.#host.agent.peekSteeringQueue());
						const promotable = arrived.filter(message => queued.has(message));
						if (promotable.length > 0) {
							this.#host.agent.prioritizeSteering(promotable);
						}
						userSteering.abort();
						resolveSteer({ kind: "steered" });
						superseded = true;
					};
					const onLoopSteer = () => {
						if (superseded) return;
						const arrived = this.#host.steeringArrivalAdmitted(arrivalParkSeq) ?? [];
						// Empty window: agent-authored or IRC steering. Keep
						// waiting — the arrival listener below still catches a
						// user steer admitted later.
						if (arrived.length === 0) {
							return;
						}
						finishSteer(arrived);
					};
					// The arrival channel re-arms on every user-steering
					// admission, so it also covers the case where an
					// agent-authored steer already spent the loop's single
					// soft abort: the loop signal being aborted is the proof
					// the interruptMode policy allowed an interrupt this
					// batch, so a user steer admitted afterwards still
					// supersedes. In "wait" mode the loop signal never
					// aborts and this listener stays inert, preserving the
					// policy.
					const arrivalSignal = this.#host.steeringArrivalSignal();
					const onArrival = () => {
						if (superseded) return;
						if (!steeringSignal.aborted) return;
						const arrived = this.#host.steeringArrivalAdmitted(arrivalParkSeq) ?? [];
						if (arrived.length === 0) return;
						finishSteer(arrived);
					};
					if (steeringSignal.aborted) {
						onLoopSteer();
					} else {
						steeringSignal.addEventListener("abort", onLoopSteer);
					}
					if (arrivalSignal.aborted) {
						onArrival();
					} else {
						arrivalSignal.addEventListener("abort", onArrival);
					}
					const settleApproval = await this.#announceAcpApproval(
						toolCallId,
						target.name,
						mode,
						acpResolved.reason,
						permissionIntent.title,
						ctx,
					);
					try {
						let raced: PermissionRaceResult;
						try {
							raced = await this.#host.waitForUser(() => {
								const permissionPromise = bridge.requestPermission!(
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
									signal,
									// The bridge cancels its pending wire dialog when the
									// steer wins; the gate's own race above classifies the
									// outcome either way. The derived signal keeps the wire
									// cancel on user steering only — an agent-authored or
									// IRC steer that aborted the loop signal leaves the
									// client's dialog open.
									userSteering.signal,
								).then(outcome => ({ kind: "permission" as const, outcome }));
								return Promise.race([permissionPromise, abortPromise, steerPromise]);
							});
						} finally {
							signal?.removeEventListener("abort", onAbort);
							steeringSignal.removeEventListener("abort", onLoopSteer);
							arrivalSignal.removeEventListener("abort", onArrival);
							// The dialog is over; its park window can no longer
							// read. Idempotent when a supersede's drain already
							// released it.
							this.#host.steeringArrivalRelease(arrivalParkSeq);
						}
						if (raced.kind === "steered") {
							throw new ToolAbortError("Permission request superseded by user steering");
						}
						if (raced.kind === "aborted" || signal?.aborted) {
							throw new ToolAbortError("Permission request cancelled");
						}
						const outcome = raced.outcome;
						if (outcome.outcome === "cancelled") {
							throw new ToolAbortError("Permission request cancelled");
						}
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
	applyActiveToolsByName(toolNames: string[], forcePromptRefresh = false, signal?: AbortSignal): Promise<void> {
		return this.runToolRegistryMutation(
			() => this.#applyActiveToolsByName(toolNames, forcePromptRefresh ? "force" : "implicit", signal),
			signal,
		);
	}

	async #applyActiveToolsByName(
		toolNames: string[],
		refreshMode: PromptRefreshMode = "implicit",
		signal?: AbortSignal,
	): Promise<void> {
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
		// The setting, not a pin, decides MCP presentation: eval namespaces replace
		// both surfaces whenever `eval` (essential, so never mounted) is selected.
		const evalBound = new Set(
			this.#bindsMcpToEval?.() === true && selectedTools.some(({ name }) => name === "eval")
				? selectedTools.filter(({ tool }) => isEvalNamespaceTool(tool)).map(({ name }) => name)
				: [],
		);
		const mountEligible = selectedTools.filter(
			({ name, tool }) =>
				this.#toolCommands !== undefined &&
				!evalBound.has(name) &&
				!isPresentationPinned(name) &&
				isMountableAsToolCommand(tool),
		);
		const mountNames = new Set(commandTransportActive ? mountEligible.map(({ name }) => name) : []);
		const transportDemotedNames = new Set(commandTransportActive ? [] : mountEligible.map(({ name }) => name));
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		for (const { name, tool } of selectedTools) {
			if (mountNames.has(name) || evalBound.has(name)) continue;
			tools.push(this.#wrapToolForAcpPermission(tool));
			validToolNames.push(name);
		}
		if (!commandTransportActive) {
			const planModeEnabled = this.#host.planModeEnabled();
			for (const name of SPECIAL_TOOL_NAMES) {
				const special = this.#toolRegistry.get(name);
				if (!special || !specialToolApplies(name, { tools, planModeEnabled })) continue;
				tools.push(this.#wrapToolForAcpPermission(special));
				validToolNames.push(name);
			}
		}

		const previousMounted = new Set(this.#toolCommands?.mountedNames ?? []);
		const previousActiveToolNames = this.getActiveToolNames();
		const previousEnabledToolNames = this.#enabledToolNames;
		const previousEvalBoundNames = this.#evalBoundNames;
		const previousTransportDemotedNames = this.#transportDemotedNames;
		this.#enabledToolNames = new Set([...validToolNames, ...mountNames, ...evalBound]);
		this.#evalBoundNames = evalBound;
		this.#transportDemotedNames = transportDemotedNames;
		this.#setMountedNames(mountNames);
		this.#setActiveToolNames?.(validToolNames);

		let rebuiltSystemPrompt: string[] | undefined;
		let rebuiltSources: SystemPromptSources | undefined;
		let rebuiltSignature: string | undefined;
		let rebuiltToolShapes: ReadonlyMap<string, string> | undefined;
		let frozenSignature: string | undefined;
		// Trigger of an implicit (non-forced) rebuild, rechecked at commit.
		let implicitRebuildSignature: string | undefined;
		let rebuiltToolCommandCatalogNames: readonly string[] | undefined;
		let candidateSurface: PromptSurface | undefined;
		/** Live MCP instructions or routes differ from the committed prompt's and ride notices instead. */
		let mcpHeld = false;
		try {
			if (this.#rebuildSystemPrompt) {
				// Local alias: closures below cannot observe the field narrowing.
				const rebuildSystemPrompt = this.#rebuildSystemPrompt;
				const mountedSignatureTools = [...mountNames].flatMap(name => {
					const tool = this.#toolRegistry.get(name);
					return tool ? [tool] : [];
				});
				// Derive the candidate surface and run both the signature
				// computation and the awaited render inside its scope: the tool
				// getters read the candidate, so prompt, signature and provider
				// schemas describe the same state. Nothing publishes outside this
				// frame until the commit below.
				const candidate = this.#derivePromptSurface();
				const computeSignature = (surface: PromptSurface): string =>
					this.#promptSurfaceScope.run(surface, () =>
						this.#computeAppliedToolSignature(validToolNames, tools, mountedSignatureTools),
					);
				// Eval-prelude, eval tool-name, model-mention and per-call-model advertisement
				// changes alone never trigger a rebuild: they ride their hidden notices. The trigger keeps
				// the committed sets; a rebuild caused by anything else absorbs the
				// live ones. MCP server instructions and mounted routes do the same once the
				// conversation has started; before that the prompt advertises them.
				const conversationStarted = this.#host.agent.state.messages.length > 0;
				const triggerSignature = computeSignature({
					...candidate,
					evalPreludes: this.#promptSurface.evalPreludes,
					sessionAgents: this.#promptSurface.sessionAgents,
					evalToolNames: this.#promptSurface.evalToolNames,
					perCallModelAdvertisement: this.#promptSurface.perCallModelAdvertisement,
					...(conversationStarted && {
						mcpInstructions: this.#promptSurface.mcpInstructions,
						mcpRoutes: this.#promptSurface.mcpRoutes,
					}),
				});
				mcpHeld =
					conversationStarted &&
					(candidate.mcpRoutes !== this.#promptSurface.mcpRoutes ||
						mcpInstructionsSignature(candidate.mcpInstructions) !==
							mcpInstructionsSignature(this.#promptSurface.mcpInstructions) ||
						mcpInstructionsSignature(candidate.mcpHelpInstructions) !==
							mcpInstructionsSignature(this.#promptSurface.mcpHelpInstructions));
				const baselineSignature =
					refreshMode === "on-change"
						? (this.#lastAppliedToolSignature ?? this.#initialToolSignature)
						: this.#lastAppliedToolSignature;
				const signatureChanged = triggerSignature !== baselineSignature;
				const freezeImplicitPromptRefresh =
					refreshMode === "implicit" && signatureChanged && this.#implicitRebuildBinding() === "frozen";
				if (freezeImplicitPromptRefresh) {
					frozenSignature = triggerSignature;
				} else if (refreshMode === "force" || signatureChanged) {
					const signature = computeSignature(candidate);
					const built = await untilAborted(
						signal,
						this.#promptSurfaceScope.run(candidate, () =>
							rebuildSystemPrompt(
								validToolNames,
								this.#toolRegistry,
								this.#toolCommands,
								candidate.hiddenSkillNames,
							),
						),
					);
					rebuiltSystemPrompt = built.systemPrompt;
					rebuiltSources = built.sources;
					if (refreshMode === "implicit") implicitRebuildSignature = triggerSignature;
					rebuiltSignature = signature;
					rebuiltToolShapes = catalogShapes(built.toolCatalog);
					rebuiltToolCommandCatalogNames = built.toolCommandCatalogNames;
					candidateSurface = candidate;
				}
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

		this.#notifyToolCommandMountDelta(previousMounted);
		const currentTools = this.#host.agent.state.tools;
		if (currentTools.length !== tools.length || currentTools.some((tool, index) => tool !== tools[index])) {
			this.#host.agent.setTools(tools);
		}
		this.#host.agent.setStandbyTools(standbyTools(this.#toolRegistry, validToolNames));
		// The first primary model call can capture the prompt while the rebuild
		// awaits; that prompt is bound from then on, so an implicit rebuild ends
		// exactly as if it had frozen up front. Before that call, a resumed
		// transcript binds the prompt it was sent with: only a rebuild that
		// reproduces it commits.
		let restoresTranscriptPrompt = false;
		if (rebuiltSystemPrompt && implicitRebuildSignature !== undefined) {
			const binding = this.#implicitRebuildBinding();
			restoresTranscriptPrompt =
				typeof binding === "object" && systemPromptDigest(rebuiltSystemPrompt) === binding.promptDigest;
			if (binding !== "free" && !restoresTranscriptPrompt) {
				rebuiltSystemPrompt = undefined;
				frozenSignature = implicitRebuildSignature;
			}
		}
		if (rebuiltSystemPrompt && rebuiltSignature) {
			// The restored transcript was sent with this prompt under the inherited cache key.
			if (this.#lastAppliedToolSignature !== undefined && !restoresTranscriptPrompt) {
				this.#host.clearInheritedProviderPromptCacheKey();
			}
			this.#baseSystemPrompt = rebuiltSystemPrompt;
			this.#systemPromptSources = rebuiltSources;
			this.#host.clearMemoryPromotionSnapshot();
			this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
			invalidateToolSchemaMetadata(this.#host.agent.state.tools);
			this.#lastAppliedToolSignature = rebuiltSignature;
			this.#promptToolShapes = rebuiltToolShapes;
			this.#recordPromptRoster(validToolNames);
			this.#promptModelKey = this.#currentPromptModelKey();
			this.#promptInlineDescriptors = this.#currentInlineDescriptors();
			this.#promptTemplate = this.#currentPromptTemplate();
			this.#setBasePromptToolCommandNames(rebuiltToolCommandCatalogNames);
			// The rebuilt prompt is a fresh roster snapshot. Keep the complete
			// pending delta for a turn override that hides it, while separately
			// tracking any later frozen changes that must follow a delivered base.
			this.#basePromptReflectsRosterDelta = true;
			this.#pendingToolRosterDeltaAfterBase = undefined;
			// Publish the exact surface the prompt rendered with — never
			// re-derive from live settings, which could diverge mid-flight.
			this.#promptSurface = candidateSurface ?? this.#promptSurface;
		} else if (frozenSignature) {
			this.#notifyToolRosterDelta(previousActiveToolNames, validToolNames);
			this.#lastAppliedToolSignature = frozenSignature;
			this.#promptRosterHeld = true;
		} else {
			if (refreshMode === "on-change" && this.#lastAppliedToolSignature === undefined && this.#rebuildSystemPrompt) {
				// A no-op explicit reconcile matched the startup signature; adopt it and the
				// startup roster so later implicit changes on a prefix-bound transcript freeze
				// rather than treating the prompt as unbound.
				this.#lastAppliedToolSignature = this.#initialToolSignature;
				this.#recordPromptRoster(validToolNames);
			}
			if (mcpHeld) {
				// The base keeps the MCP state it rendered; a forced rebuild of a prefix-bound
				// prompt re-renders its committed roster first (see #prepareHeldRosterPrompt).
				this.#promptRosterHeld = true;
			}
		}
		this.#stepNoticesDue = true;
	}

	#setMountedNames(names: Iterable<string>): void {
		const mountedNames = this.#toolCommands?.mountedNames;
		if (!mountedNames) return;
		mountedNames.clear();
		for (const name of names) mountedNames.add(name);
	}

	#setBasePromptToolCommandNames(names: readonly string[] | undefined): void {
		this.#basePromptToolCommandNames = new Set(names);
		this.#basePromptRoutedToolCommandNames = this.#routedSummaryToolCommandNames();
	}

	/** Mounted MCP commands the live route projection lists with their catalog summary (or collapses by server). */
	#routedSummaryToolCommandNames(): ReadonlySet<string> {
		if (!this.#toolCommands) return new Set();
		const docsPlan = planToolCommandPromptDocs(
			this.#toolCommands,
			cfgToolsCommandDocs.get(this.#host.settings),
			cfgToolsCommandInline.get(this.#host.settings),
		);
		return new Set(
			this.#mountedMCPGuidance()
				.coveredRoutes.filter(route => docsPlan.catalog.has(route.name))
				.map(route => route.name),
		);
	}

	#latestReply(): AgentMessage | undefined {
		return this.#host.agent.state.messages.findLast(message => message.role === "assistant");
	}

	/** Digest of the base prompt the current branch's newest reply with provider output was produced under. */
	recordedPromptDigest(): string | undefined {
		const branch = this.#host.sessionManager.getBranchView();
		const scan = this.#recordedDigestScan;
		if (scan?.branch === branch) {
			for (let index = scan.scanned; index < branch.length; index++) {
				const digest = promptDigestOfEntry(branch[index]);
				if (digest !== null) scan.digest = digest;
			}
			scan.scanned = branch.length;
			return scan.digest;
		}
		let digest: string | undefined;
		for (let index = branch.length - 1; index >= 0; index--) {
			const found = promptDigestOfEntry(branch[index]);
			if (found !== null) {
				digest = found;
				break;
			}
		}
		this.#recordedDigestScan = { branch, scanned: branch.length, digest };
		return digest;
	}

	/** Digest of the agent's current base prompt, comparable with the digests recorded on the branch. */
	currentPromptDigest(): string {
		const base = this.baseOfSystemPrompt(this.#host.agent.state.systemPrompt);
		const memo = this.#currentPromptDigest;
		if (memo?.base === base) return memo.digest;
		const digest = systemPromptDigest(base);
		this.#currentPromptDigest = { base, digest };
		return digest;
	}

	/**
	 * Called with the prompt a primary model call captures, before the request is
	 * sent. From then on the transcript's signed thinking may be bound to that
	 * prompt, whatever later history edits (`/tree`, fork, recovery) leave as the
	 * newest reply, so the restored transcript is dropped for good. The capture
	 * is not recorded yet: the call may still stop before it is sent; see
	 * {@link bindReplyToCapturedPrompt}. Side requests (`runEphemeralTurn`) do
	 * not count.
	 */
	recordPrimaryModelCall(prompt: string[]): void {
		this.#restoredTranscript = undefined;
		this.#restoredPromptHiddenSkillNames = undefined;
		this.#capturedPromptDigest = systemPromptDigest(this.baseOfSystemPrompt(prompt));
	}

	/**
	 * Called synchronously when a primary reply ends. A reply carrying provider
	 * output was produced under the last captured prompt; one without (a call
	 * stopped before it was sent, an abort before the first event) binds nothing,
	 * so the replies before it keep their prompt.
	 */
	bindReplyToCapturedPrompt(reply: AgentMessage): void {
		const digest = this.#capturedPromptDigest;
		this.#capturedPromptDigest = undefined;
		if (digest === undefined || reply.role !== "assistant") return;
		if (reply.content.some(block => block.type !== "text" || block.text.length > 0)) {
			this.#replyPromptDigests.set(reply, digest);
		}
	}

	/** Called when a run ends: a capture no reply consumed was never sent (a model-call gate refused it) and binds nothing. */
	releaseCapturedPrompt(): void {
		this.#capturedPromptDigest = undefined;
	}

	/**
	 * Called just before a primary reply is appended to the branch: records the
	 * digest of the prompt it was produced under when it differs from the
	 * branch's, ahead of the reply so every path to the reply carries it.
	 */
	recordReplyPrompt(reply: AgentMessage): void {
		this.recordPromptDigest(this.#replyPromptDigests.get(reply));
	}

	/** Records `digest` on the current branch unless it is already the branch's newest record. */
	recordPromptDigest(digest: string | undefined): void {
		if (digest !== undefined && digest !== this.recordedPromptDigest()) {
			this.#host.sessionManager.appendCustomEntry(SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE, digest);
		}
	}

	/** Drops retained transcript references when the session is disposed. */
	releaseRestoredTranscript(): void {
		this.#restoredTranscript = undefined;
		this.#recordedDigestScan = undefined;
	}

	/**
	 * What an implicit prompt rebuild must keep when the model binds signed
	 * thinking to its prompt prefix. `"free"`: no prompt is committed yet, the
	 * model does not bind, or the transcript holds no reply and no primary call
	 * is in flight. `"frozen"`: the transcript may be bound to the current
	 * prompt, including while the first primary call that captured it awaits its
	 * reply. Otherwise the newest reply is the restored one and no primary model
	 * call has run: a resumed process builds its base prompt before tools that
	 * register late (extension tools, MCP servers), so a rebuild may commit only
	 * when it reproduces the prompt the transcript was sent with. A transcript
	 * restored without a recorded digest, or switched in later, stays frozen.
	 */
	#implicitRebuildBinding(): "free" | "frozen" | { promptDigest: string } {
		if (this.#lastAppliedToolSignature === undefined || this.#host.model()?.thinking?.prefixBinding !== true) {
			return "free";
		}
		const latest = this.#latestReply();
		if (latest === undefined) return this.#capturedPromptDigest === undefined ? "free" : "frozen";
		return latest === this.#restoredTranscript?.reply ? this.#restoredTranscript : "frozen";
	}

	/**
	 * Records the roster a just-committed base prompt rendered and ends any hold.
	 * Only prefix-bound models hold roster changes, so others skip the copy.
	 */
	#recordPromptRoster(toolNames: readonly string[]): void {
		this.#promptRosterHeld = false;
		if (this.#host.model()?.thinking?.prefixBinding !== true) {
			this.#basePromptRoster = undefined;
			return;
		}
		const tools = new Map(this.#toolRegistry);
		const toolCommands = this.#toolCommands;
		this.#basePromptRoster = {
			toolNames: [...toolNames],
			tools,
			toolCommands: toolCommands && {
				tools,
				mountedNames: new Set(toolCommands.mountedNames),
				builtInNames: toolCommands.builtInNames,
				isActive: toolCommands.isActive,
			},
		};
	}

	#notifyToolRosterDelta(previousActiveToolNames: readonly string[], appliedNames: readonly string[]): void {
		const previous = new Set(previousActiveToolNames);
		const current = new Set(appliedNames);
		const addedNames = appliedNames.filter(name => !previous.has(name));
		const removedNames = previousActiveToolNames.filter(name => !current.has(name));
		if (addedNames.length === 0 && removedNames.length === 0) return;
		this.#pendingToolRosterDelta = this.#coalesceToolRosterDelta(
			this.#pendingToolRosterDelta,
			addedNames,
			removedNames,
		);
		if (this.#basePromptReflectsRosterDelta) {
			this.#pendingToolRosterDeltaAfterBase = this.#coalesceToolRosterDelta(
				this.#pendingToolRosterDeltaAfterBase,
				addedNames,
				removedNames,
			);
		}
	}

	#coalesceToolRosterDelta(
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

	/**
	 * Record a mid-session tool command mount delta for the model. Non-MCP mount
	 * churn remains notice-only, leaving the system prompt and provider cache
	 * prefix byte-stable; mounted MCP route changes additionally rebuild the
	 * global route guidance through the applied-tool signature. The delta is NOT
	 * steered immediately — a steered notice landing at a run's stop boundary
	 * (or while the session is idle) forces an unsolicited extra assistant turn
	 * — so it is coalesced into {@link #pendingToolCommandMountDelta} and rides along
	 * with the next prompt (usage stays one `<tool> --help` away).
	 * Full docs join the system prompt opportunistically on a rebuild.
	 */
	#notifyToolCommandMountDelta(previousMounted: ReadonlySet<string>): void {
		const current = this.#toolCommands?.mountedNames;
		if (!current) return;
		const addedNames = [...current].filter(name => !previousMounted.has(name));
		const removedNames = [...previousMounted].filter(name => !current.has(name));
		if (addedNames.length === 0 && removedNames.length === 0) return;
		// Coalesce against the unannounced delta: an unmount cancels a pending
		// mount the model never learned about, and a remount cancels a pending
		// unmount.
		this.#pendingToolCommandMountDelta = this.#coalesceToolRosterDelta(
			this.#pendingToolCommandMountDelta,
			addedNames,
			removedNames,
		);
		if (cfgStartupQuiet.get(this.#host.settings) || !cfgToolsCommandNotices.get(this.#host.settings)) return;
		// The startup connect reports its servers itself ("MCP finished …"): their first mounts are no change to announce.
		const shownAdded = addedNames.filter(name => !this.#host.mcpStartupMount(name));
		const shownRemoved = removedNames.filter(name => !this.#host.mcpStartupMount(name));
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
	 * Consumes the hidden provider-visible roster notice for the current pending
	 * delta. This carries no meaningful payload (a short tool-name list), so it is
	 * never previewed or deferred for context budgeting: it is re-derived from the
	 * live delta after pre-prompt maintenance, keeping the model's stated
	 * availability in lockstep with the wire tool list.
	 *
	 * When a rebuilt base is delivered, the notice includes only changes made after
	 * that snapshot. A per-turn `before_agent_start` override that hides the rebuilt
	 * base instead receives the complete delta from the provider's last known
	 * roster.
	 */
	takePendingToolRosterNotice(options: {
		baseDelivered: boolean;
	}): CustomMessage<ToolRosterNoticeDetails> | undefined {
		const pending =
			options.baseDelivered && this.#basePromptReflectsRosterDelta
				? this.#pendingToolRosterDeltaAfterBase
				: this.#pendingToolRosterDelta;
		const notice = this.#buildPendingToolRosterNotice(pending);
		this.#pendingToolRosterDelta = undefined;
		this.#pendingToolRosterDeltaAfterBase = undefined;
		this.#basePromptReflectsRosterDelta = false;
		return notice;
	}

	#buildPendingToolRosterNotice(
		pending: { added: Set<string>; removed: Set<string> } | undefined,
	): CustomMessage<ToolRosterNoticeDetails> | undefined {
		if (!pending) return undefined;
		const added = [...pending.added];
		const removed = [...pending.removed];
		return {
			role: "custom",
			customType: TOOL_ROSTER_NOTICE_MESSAGE_TYPE,
			content: prompt.render(toolRosterNoticePrompt, {
				added: added.length > 0 ? added.join(", ") : undefined,
				removed: removed.length > 0 ? removed.join(", ") : undefined,
			}),
			details: { added, removed },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Builds the hidden notice reconciling the eval preludes the model knows with
	 * the live set. Delivered with the next user prompt instead of rebuilding the
	 * system prompt, so toggling `/computer` mid-session keeps the provider
	 * cache prefix intact.
	 *
	 * Known preludes are the committed base snapshot, then every prelude notice
	 * still in context, applied in order. Deriving this from the transcript
	 * rather than tracked state stays truthful across base rebuilds (which absorb
	 * the live set), compaction (which drops old notices), and resume.
	 */
	takeEvalPreludeNotice(): CustomMessage<EvalPreludeNoticeDetails> | undefined {
		const base = this.#baseSystemPrompt.join("\n\n");
		const known = new Map(this.#promptSurface.evalPreludes.map(definition => [definition.name, base]));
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
	 *
	 * A server whose tools collapse into server-level guidance keeps its instructions behind
	 * `o2ctl mcp help <server>`, as the prompt does: the notice names it with that pointer
	 * unless the base prompt or an earlier notice already did, and marks it as superseding
	 * instructions the model was given inline when those changed since.
	 */
	takeMcpInstructionsNotice(): CustomMessage<McpInstructionsNoticeDetails> | undefined {
		const known = new Map(this.#promptSurface.mcpInstructions);
		const knownPointed = new Map(this.#promptSurface.mcpHelpInstructions);
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.announced) || !Array.isArray(details.removed)) continue;
			for (const entry of details.announced) {
				if (isRecord(entry) && typeof entry.server === "string" && typeof entry.instructions === "string") {
					known.set(entry.server, entry.instructions);
					knownPointed.delete(entry.server);
				}
			}
			if (Array.isArray(details.pointed)) {
				for (const entry of details.pointed) {
					if (isRecord(entry) && typeof entry.server === "string" && typeof entry.instructions === "string") {
						known.delete(entry.server);
						knownPointed.set(entry.server, entry.instructions);
					}
				}
			}
			for (const server of details.removed) {
				if (typeof server !== "string") continue;
				known.delete(server);
				knownPointed.delete(server);
			}
		}
		const rawLive = this.#getMcpServerInstructions?.();
		const live = new Map<string, string>();
		if (rawLive) {
			for (const [server, text] of rawLive) {
				if (text.length > 0) live.set(server, text);
			}
		}
		const collapsed = this.#mountedMCPGuidance().collapsedServerNames;
		const announced: McpInstructionsNoticeDetails["announced"] = [];
		const pointed: Array<{
			server: string;
			shellArg: string;
			instructions: string;
			superseded: boolean;
			refetch: boolean;
		}> = [];
		for (const [server, instructions] of live) {
			const inline = known.get(server);
			if (!collapsed.has(server)) {
				if (inline !== instructions) announced.push({ server, instructions });
			} else if (inline !== undefined) {
				// Instructions the model holds inline stay current until they change.
				if (inline !== instructions) {
					pointed.push({
						server,
						shellArg: quotePosixArgumentIfNeeded(server),
						instructions,
						superseded: true,
						refetch: false,
					});
				}
			} else if (!knownPointed.has(server)) {
				pointed.push({
					server,
					shellArg: quotePosixArgumentIfNeeded(server),
					instructions,
					superseded: false,
					refetch: false,
				});
			} else if (knownPointed.get(server) !== instructions) {
				pointed.push({
					server,
					shellArg: quotePosixArgumentIfNeeded(server),
					instructions,
					superseded: false,
					refetch: true,
				});
			}
		}
		const removedSet = new Set<string>();
		for (const server of known.keys()) {
			if (!live.has(server)) removedSet.add(server);
		}
		for (const server of knownPointed.keys()) {
			if (!live.has(server)) removedSet.add(server);
		}
		const removed = [...removedSet];
		if (announced.length === 0 && pointed.length === 0 && removed.length === 0) return undefined;
		return {
			role: "custom",
			customType: MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE,
			content: prompt.render(mcpInstructionsNoticePrompt, { announced, pointed, removed }),
			details: {
				announced,
				pointed: pointed.map(({ server, instructions }) => ({ server, instructions })),
				removed,
			},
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
	 * announced twice. Empty when no tool-surface apply ran since the last call.
	 */
	takeStepNotices(): CustomMessage[] {
		if (!this.#stepNoticesDue) return [];
		this.#stepNoticesDue = false;
		const baseDelivered = this.#turnSystemPromptOverride === undefined;
		const mount = this.#projectPendingToolCommandMountNotice(baseDelivered, baseDelivered);
		if (mount) this.#consumeToolCommandMountProjection(mount);
		const notices: Array<CustomMessage | undefined> = [
			mount?.notice,
			this.#pendingToolRosterDelta ? this.takePendingToolRosterNotice({ baseDelivered }) : undefined,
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
			if (!this.#basePromptToolCommandNames.has(name)) continue;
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
			// base prompt was committed (a frozen prompt never shipped their route).
			for (const name of pending.added) {
				if (
					(baseCatalogDelivered && this.#basePromptToolCommandNames.has(name)) ||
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

	/** Rediscovers reloadable skills and rebuilds the system prompt's skill list. */
	refreshSkills(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#rediscoverSkills();
			this.#promptSkills = this.#skills;
			await this.refreshBaseSystemPrompt();
			this.#host.notifyCommandMetadataChanged();
		});
	}

	/**
	 * Rediscovers skills for the registry only, after a tool wrote or deleted one. The system prompt keeps
	 * its list so the provider cache prefix survives; {@link takeSkillNotice} tells the model instead.
	 */
	reloadSkills(): Promise<void> {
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
		if (this.#host.agentKind() === "main") {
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
	 * names in the mounted subset remain eligible for toolCommands mounting. Set
	 * `forcePromptRefresh` when an enabled tool's schema or prompt-visible metadata
	 * changed without changing its name or presentation.
	 *
	 * Delegates the actual apply through {@link applyActiveToolsByName} and restores
	 * the prior runtime selection if that apply throws.
	 */
	setActiveToolPresentation(
		toolNames: string[],
		mountedToolNames: string[],
		forcePromptRefresh = false,
		signal?: AbortSignal,
	): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#applyToolPresentation(
				normalizeToolNames(toolNames),
				new Set(normalizeToolNames(mountedToolNames)),
				forcePromptRefresh,
				signal,
			);
		}, signal);
	}

	/** Restores a non-MCP presentation snapshot plus the MCP selection and non-built-in tools registered after it. */
	restoreNonMCPToolPresentation(
		nonMCPToolNames: string[],
		nonMCPMountedToolNames: string[],
		registeredToolNames: readonly string[],
	): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const registered = new Set(registeredToolNames);
			const isLateNonBuiltIn = (name: string) =>
				!isMCPToolName(name) && !this.hasBuiltInTool(name) && !registered.has(name);
			const currentMCPToolNames = this.getSelectedMCPToolNames();
			const currentMountedMCPToolNames = this.getMountedToolCommandNames().filter(isMCPToolName);
			await this.setActiveToolPresentation(
				[...nonMCPToolNames, ...currentMCPToolNames, ...this.getEnabledToolNames().filter(isLateNonBuiltIn)],
				[
					...nonMCPMountedToolNames,
					...currentMountedMCPToolNames,
					...this.getMountedToolCommandNames().filter(isLateNonBuiltIn),
				],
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
		forcePromptRefresh = false,
		signal?: AbortSignal,
	): Promise<void> {
		const previousRuntimeSelectedToolNames = this.#runtimeSelectedToolNames;
		this.#runtimeSelectedToolNames = new Set(
			normalized.filter(name => !mounted.has(name) && !this.#transportDemotedNames.has(name)),
		);
		try {
			await this.#applyActiveToolsByName(normalized, forcePromptRefresh ? "force" : "implicit", signal);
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
	 * early, and a prefix-bound transcript keeps its prompt while the roster change
	 * rides its notices. Unrelated selections and MCP/extension tools are preserved.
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
			const refreshMode: PromptRefreshMode = !refreshPrompt ? "implicit" : hasDelta ? "force" : "on-change";
			await this.#applyActiveToolsByName([...enabled], refreshMode);
		});
	}

	/**
	 * Rebuilds the stable base prompt for the current tools and model.
	 * `commitIf` lets asynchronous producers discard a stale rebuild atomically
	 * after its inputs have been superseded.
	 */
	refreshBaseSystemPrompt(commitIf?: () => boolean): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const prepared = await this.#prepareBaseSystemPrompt();
			if (commitIf && !commitIf()) return;
			prepared?.commit?.();
		});
	}

	/**
	 * Rebuilds the base prompt after a settings change reshaped a tool its catalog
	 * rendered (`task.steps` swaps the task parameter, `tools.maxTimeout` rewrites
	 * bash's `timeout`), so the catalog never advertises a shape the wire no longer
	 * has. Live tools are read against the committed {@link #promptSurface}: state
	 * that rides notices until the next rebuild (skill and find hints, eval preludes,
	 * session agents) keeps the prompt byte-stable. Only tools the committed catalog
	 * rendered count, since roster changes have their own rebuilds and notices; a
	 * prompt without the catalog never rebuilds here.
	 */
	refreshToolCatalog(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const rendered = this.#promptToolShapes;
			if (!rendered || this.#host.isDisposed()) return;
			const reshaped = this.#promptSurfaceScope.run(this.#promptSurface, () => {
				for (const [name, shape] of rendered) {
					const tool = this.#toolRegistry.get(name);
					if (tool && catalogEntryShape(tool) !== shape) return true;
				}
				return false;
			});
			if (!reshaped) return;
			const prepared = await this.#prepareBaseSystemPrompt();
			prepared?.commit?.();
		});
	}

	async #prepareBaseSystemPrompt(isCurrent?: () => boolean): Promise<SystemPromptPreparation | undefined> {
		if (this.#host.isDisposed() || !this.#rebuildSystemPrompt || isCurrent?.() === false) return;
		// Local alias: closures below cannot observe the field narrowing.
		const rebuildSystemPrompt = this.#rebuildSystemPrompt;
		const activeToolNames = this.getActiveToolNames();
		this.#setActiveToolNames?.(activeToolNames);
		const previousBaseSystemPrompt = this.#baseSystemPrompt;
		const heldRoster =
			this.#promptRosterHeld && this.#implicitRebuildBinding() !== "free" ? this.#basePromptRoster : undefined;
		if (heldRoster) {
			const kept = await this.#prepareHeldRosterPrompt(heldRoster, rebuildSystemPrompt, isCurrent);
			if (kept) return kept;
		}
		// Derive the candidate and run the awaited render inside its scope: the
		// tool getters read the candidate while the prompt renders, so the built
		// prompt and the captured signature describe the same state. Nothing is
		// published to {@link #promptSurface} here — an abandoned, stale or
		// throwing preparation leaves the committed snapshot untouched, and the
		// scope frame (not a rollback write) guarantees no clobbering of a newer
		// winner.
		const candidate = this.#derivePromptSurface();
		const built = await this.#promptSurfaceScope.run(candidate, () =>
			rebuildSystemPrompt(activeToolNames, this.#toolRegistry, this.#toolCommands, candidate.hiddenSkillNames),
		);
		const promptTools = activeToolNames
			.map(name => this.#toolRegistry.get(name))
			.filter((tool): tool is AgentTool => tool != null);
		const mountedSignatureTools = [...(this.#toolCommands?.mountedNames ?? [])].flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		const signature = this.#promptSurfaceScope.run(candidate, () =>
			this.#computeAppliedToolSignature(activeToolNames, promptTools, mountedSignatureTools),
		);
		return {
			systemPrompt: built.systemPrompt,
			commit: () => {
				// Publish only to a live, current session whose base this
				// preparation still owns.
				if (this.#host.isDisposed() || isCurrent?.() === false) return false;
				// A handler may have rebuilt policy while this preparation was
				// awaiting its final commit: its own lifecycle published its own
				// snapshot, so only carry the prompt forward.
				if (this.#baseSystemPrompt !== previousBaseSystemPrompt) return true;
				this.#baseSystemPrompt = built.systemPrompt;
				this.#systemPromptSources = built.sources;
				this.#promptSurface = candidate;
				this.#setBasePromptToolCommandNames(built.toolCommandCatalogNames);
				this.#host.clearMemoryPromotionSnapshot();
				if (!samePromptBlocks(previousBaseSystemPrompt, this.#baseSystemPrompt)) {
					this.#host.clearInheritedProviderPromptCacheKey();
				}
				this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
				invalidateToolSchemaMetadata(this.#host.agent.state.tools);
				// The rebuilt prompt is a fresh roster snapshot. Keep the complete pending
				// delta for a turn override that hides it, while separately tracking any
				// later frozen changes that must follow a delivered base.
				this.#basePromptReflectsRosterDelta = true;
				this.#pendingToolRosterDeltaAfterBase = undefined;
				this.#promptModelKey = this.#currentPromptModelKey();
				this.#promptInlineDescriptors = this.#currentInlineDescriptors();
				this.#promptTemplate = this.#currentPromptTemplate();
				this.#lastAppliedToolSignature = signature;
				this.#promptToolShapes = catalogShapes(built.toolCatalog);
				this.#recordPromptRoster(activeToolNames);
				return true;
			},
		};
	}

	/**
	 * Re-renders a frozen prefix's base prompt against the roster it was
	 * committed with, so a forced rebuild that changes nothing else (a body-only
	 * skill update, an unchanged memory refresh) keeps the held roster change
	 * out of the bound prefix — eval description included — and leaves it to its
	 * notices. Returns `undefined` when the rebuild changes the prompt anyway:
	 * the prefix breaks regardless, so the caller absorbs the live roster.
	 */
	async #prepareHeldRosterPrompt(
		roster: PromptRoster,
		rebuildSystemPrompt: SystemPromptRebuilder,
		isCurrent: (() => boolean) | undefined,
	): Promise<SystemPromptPreparation | undefined> {
		const previousBaseSystemPrompt = this.#baseSystemPrompt;
		const candidate: PromptSurface = {
			...this.#derivePromptSurface(),
			findHintVisible: roster.toolNames.includes("find"),
			evalToolNames: this.#promptSurface.evalToolNames,
			perCallModelAdvertisement: this.#promptSurface.perCallModelAdvertisement,
			// The roster's tool commands render the committed routes, not the live ones.
			mcpRoutes: this.#promptSurface.mcpRoutes,
			mcpHelpInstructions: this.#promptSurface.mcpHelpInstructions,
		};
		const built = await this.#promptSurfaceScope.run(candidate, () =>
			rebuildSystemPrompt(roster.toolNames, roster.tools, roster.toolCommands, candidate.hiddenSkillNames),
		);
		if (!samePromptBlocks(built.systemPrompt, previousBaseSystemPrompt)) return undefined;
		return {
			systemPrompt: previousBaseSystemPrompt,
			commit: () => {
				if (this.#host.isDisposed() || isCurrent?.() === false) return false;
				if (this.#baseSystemPrompt !== previousBaseSystemPrompt) return true;
				this.#promptSurface = candidate;
				this.#promptToolShapes = catalogShapes(built.toolCatalog);
				this.#host.clearMemoryPromotionSnapshot();
				this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
				invalidateToolSchemaMetadata(this.#host.agent.state.tools);
				this.#promptModelKey = this.#currentPromptModelKey();
				this.#promptInlineDescriptors = this.#currentInlineDescriptors();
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
			if (!injected) {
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
					this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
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
	 * Inputs NOT covered: tool input schemas (a settings change that reshapes a tool
	 * the committed catalog renders rebuilds through {@link refreshToolCatalog});
	 * memory instructions read from disk;
	 * and SDK-init-time closure constants in `sdk.ts` (`inlineToolDescriptors`,
	 * `eagerTasks`, `intentField`, `mcpDiscoveryEnabled`). The
	 * closure-captured ones cannot change at runtime regardless of skip behavior.
	 * For everything else, callers must explicitly call {@link refreshBaseSystemPrompt}
	 * after side-effecting changes; see the memory hooks and {@link syncAfterModelChange}.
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
