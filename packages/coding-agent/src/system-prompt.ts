/**
 * System prompt construction and project context loading
 */

import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ToolExample, TSchema } from "@oh-my-pi/pi-ai";
import { type InbandTool, renderToolInventory } from "@oh-my-pi/pi-ai/dialect";
import type { DelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import {
	$env,
	getAgentDir,
	getProjectDir,
	hasFsCode,
	isEnoent,
	isInteractiveHost,
	logger,
	prompt,
} from "@oh-my-pi/pi-utils";
import { contextFileCapability } from "./capability/context-file";
import { systemPromptCapability } from "./capability/system-prompt";
import { findConfigFile } from "./config";
import type { SkillsSettings } from "./extensibility/settings";
import type { Personality } from "./session/settings";
import { type ContextFile, loadCapability, type SystemPrompt as SystemPromptFile } from "./discovery";
import { type AtImportRange, expandAtImports, expandAtImportsTracked } from "./discovery/at-imports";
import type { EvalPreludeDefinition } from "./eval/preludes";
import { renderSkillDescriptions } from "./extensibility/skill-descriptions";
import { isSkillListed, loadSkills, type Skill } from "./extensibility/skills";
import { InternalUrlRouter } from "./internal-urls/router";
import type { SchemeHost } from "./internal-urls/types";
import activeRepoContextTemplate from "./prompts/system/active-repo-context.md" with { type: "text" };
import customSystemPromptTemplate from "./prompts/system/custom-system-prompt.md" with { type: "text" };
import defaultPersonality from "./prompts/system/personalities/default.md" with { type: "text" };
import friendlyPersonality from "./prompts/system/personalities/friendly.md" with { type: "text" };
import pragmaticPersonality from "./prompts/system/personalities/pragmatic.md" with { type: "text" };
import projectPromptTemplate from "./prompts/system/project-prompt.md" with { type: "text" };
import systemPromptTemplate from "./prompts/system/system-prompt.md" with { type: "text" };
import userAppendPromptTemplate from "./prompts/system/user-append.md" with { type: "text" };
import type { SystemPromptSource, SystemPromptSourceKind, SystemPromptSources } from "./session/context-usage";
import type { ActiveRepoContext } from "./modes/view-model/status-line/host";
import { resolveActiveRepoContext } from "./utils/active-repo-context";
import { normalizePromptPath } from "./utils/prompt-path";
import { quotePosixArgument } from "./utils/shell-quote";
import { expandTilde } from "./tools/path-utils";
import { matchModelPattern, type ModelPatternEntry } from "./utils/model-patterns";
import { AGENTS_MD_LIMIT, buildWorkspaceTree, type WorkspaceTree } from "./workspace-tree";
import { combine } from "./config/registry";
import { cfgTtsrBuiltinRules, cfgTtsrDisabledRules, cfgTtsrEnabled } from "./export/ttsr-settings";
import {
	cfgTuiAutoGraph,
	cfgTuiReactions,
	cfgTuiRenderEmbeds,
	cfgTuiRenderMermaid,
	cfgTuiRenderSvg,
} from "./modes/settings";
import { cfgSecretsEnabled } from "./secrets/settings";
import { cfgToolsFormat } from "./session/context-settings";
import {
	cfgIncludeModelInPrompt,
	cfgIncludeWorkspaceTree,
	cfgInlineToolDescriptors,
	cfgPersonality,
	cfgSystemPromptTemplates,
} from "./session/settings";
import { cfgOvnfsPath, cfgTaskBatch, cfgTaskCrossInstance, cfgTaskEager } from "./task/settings";
import { cfgBrowserCdpUrl, cfgBrowserRelayUrl } from "./tools/browser/settings";
import {
	cfgOutEnabled,
	cfgToolsIntentTracing,
	cfgToolsCommandDocs,
	cfgToolsCommandInline,
	cfgVaultEnabled,
} from "./tools/settings";

/**
 * Settings the system prompt renders from. A session rebuilds its prompt once per coalesced change, so a bulk
 * settings change rebuilds once. Settings that change the tool set, skills, memory, or workspace
 * roots rebuild through their own reconcile instead.
 */
export const cfgSystemPromptInputs = combine({
	personality: cfgPersonality,
	systemPromptTemplates: cfgSystemPromptTemplates,
	includeModelInPrompt: cfgIncludeModelInPrompt,
	includeWorkspaceTree: cfgIncludeWorkspaceTree,
	inlineToolDescriptors: cfgInlineToolDescriptors,
	toolsFormat: cfgToolsFormat,
	intentTracing: cfgToolsIntentTracing,
	toolCommandDocs: cfgToolsCommandDocs,
	toolCommandInline: cfgToolsCommandInline,
	vaultEnabled: cfgVaultEnabled,
	outEnabled: cfgOutEnabled,
	crossInstanceAgents: cfgTaskCrossInstance,
	renderMermaid: cfgTuiRenderMermaid,
	renderSvg: cfgTuiRenderSvg,
	renderEmbeds: cfgTuiRenderEmbeds,
	autoGraph: cfgTuiAutoGraph,
	reactions: cfgTuiReactions,
	// Rendered into the bash/eval/task tool descriptions (inline catalog) or read by
	// the prompt builder (eager/batch delegation).
	// Browser endpoint changes can enable pre-call platform safety guidance.
	browserCdpUrl: cfgBrowserCdpUrl,
	browserRelayUrl: cfgBrowserRelayUrl,
	taskEager: cfgTaskEager,
	taskBatch: cfgTaskBatch,
	// Separate-checkout guidance names the ovnfs command.
	ovnfsPath: cfgOvnfsPath,
	// Rule bucketing (TTSR registrations, rulebook, always-apply) runs at rebuild time.
	ttsrEnabled: cfgTtsrEnabled,
	ttsrBuiltinRules: cfgTtsrBuiltinRules,
	ttsrDisabledRules: cfgTtsrDisabledRules,
	secretsEnabled: cfgSecretsEnabled,
});

/** Bundled personality specs, keyed by the `personality` setting value. */
const PERSONALITY_SPECS: Record<Exclude<Personality, "none">, string> = {
	default: defaultPersonality,
	friendly: friendlyPersonality,
	pragmatic: pragmaticPersonality,
};

/**
 * Load the user-level PERSONALITY.md override for the system prompt's
 * personality block from `<agentDir>/PERSONALITY.md` (`~/.omp/agent` by
 * default; profile, XDG, and `PI_CODING_AGENT_DIR` aware). Returns null when
 * the file is absent, empty, or unreadable; callers then render the configured
 * preset. Read failures other than a missing file warn instead of failing the
 * build.
 */
async function loadPersonalityOverride(): Promise<string | null> {
	const filePath = path.join(getAgentDir(), "PERSONALITY.md");
	try {
		const content = (await Bun.file(filePath).text()).trim();
		if (content) return content;
		logger.warn("PERSONALITY.md is empty; using the configured personality preset", { path: filePath });
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to read PERSONALITY.md; using the configured personality preset", {
				path: filePath,
				error: String(error),
			});
		}
	}
	return null;
}

interface AlwaysApplyRule {
	name: string;
	content: string;
	path: string;
}

function normalizePromptBlock(content: string): string {
	return prompt.format(content, { renderPhase: "post-render" }).trim();
}

function splitComparablePromptBlocks(content: string | null | undefined): string[] {
	const normalized = firstNonEmpty(content);
	if (!normalized) return [];
	const rendered = normalizePromptBlock(normalized);
	// Split on blank-line paragraph boundaries, but not inside fenced code
	// blocks. A rule that appears only inside a fenced example in another file
	// is an example, not an instruction, so it must not count as containment.
	const blocks: string[] = [];
	let current: string[] = [];
	let inFence = false;
	for (const line of rendered.split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			current.push(line);
			continue;
		}
		if (!inFence && line.trim() === "" && current.length > 0 && current[current.length - 1].trim() !== "") {
			const block = current.join("\n").trim();
			if (block.length > 0) blocks.push(block);
			current = [];
			continue;
		}
		current.push(line);
	}
	const tail = current.join("\n").trim();
	if (tail.length > 0) blocks.push(tail);
	return blocks;
}

/**
 * Check whether `ruleBlocks` appears as a contiguous subsequence of
 * `sourceBlocks`. Both inputs must already be normalized and split via
 * {@link splitComparablePromptBlocks}.
 */
function promptBlocksContain(sourceBlocks: string[], ruleBlocks: string[]): boolean {
	if (sourceBlocks.length === 0 || ruleBlocks.length === 0 || ruleBlocks.length > sourceBlocks.length) {
		return false;
	}
	for (let start = 0; start <= sourceBlocks.length - ruleBlocks.length; start += 1) {
		if (ruleBlocks.every((block, offset) => sourceBlocks[start + offset] === block)) return true;
	}
	return false;
}

function promptSourceContainsRule(source: string | null | undefined, ruleContent: string): boolean {
	return promptBlocksContain(splitComparablePromptBlocks(source), splitComparablePromptBlocks(ruleContent));
}

function dedupeAlwaysApplyRules(
	alwaysApplyRules: AlwaysApplyRule[] | undefined,
	promptSources: Array<string | null | undefined>,
): AlwaysApplyRule[] {
	if (!alwaysApplyRules || alwaysApplyRules.length === 0) return [];

	return alwaysApplyRules.filter(
		rule => !promptSources.some(source => promptSourceContainsRule(source, rule.content)),
	);
}

function dedupePromptSource(source: string | null | undefined, otherSources: Array<string | null | undefined>): string {
	const resolvedSource = firstNonEmpty(source);
	if (!resolvedSource) return "";

	return otherSources.some(otherSource => promptSourceContainsRule(otherSource, resolvedSource)) ? "" : resolvedSource;
}

function firstNonEmpty(...values: (string | undefined | null)[]): string | null {
	for (const value of values) {
		const trimmed = value?.trim();
		if (trimmed) return trimmed;
	}
	return null;
}

function renderActiveRepoContextPrompt(activeRepoContext: ActiveRepoContext | null): string {
	if (!activeRepoContext) return "";
	return prompt
		.render(activeRepoContextTemplate, {
			relativeRepoRoot: normalizePromptPath(activeRepoContext.relativeRepoRoot),
		})
		.trim();
}

const SYSTEM_PROMPT_PREP_TIMEOUT_MS = 5000;
/** Workstation facts the model needs to pick commands and paths: platform/release and CPU architecture. */
function getEnvironmentInfo(): Array<{ label: string; value: string }> {
	return [
		{ label: "OS", value: `${os.platform()} ${os.release()}` },
		{ label: "Arch", value: os.arch() },
	];
}

/** Discover TITLE_SYSTEM.md file for automatic session-title prompt overrides */
export function discoverTitleSystemPromptFile(cwd?: string): string | undefined {
	const projectPath = findConfigFile("TITLE_SYSTEM.md", { user: false, cwd });
	if (projectPath) {
		return projectPath;
	}
	const globalPath = findConfigFile("TITLE_SYSTEM.md", { user: true, cwd });
	if (globalPath) {
		return globalPath;
	}
	return undefined;
}

export interface SystemPromptOverride {
	kind: "template" | "text";
	path: string;
	/** Already-loaded capability content; it must not be resolved as a path again. */
	content?: string;
	/** Files `@`-imported into a text override's `content`. */
	imports?: readonly AtImportRange[];
}

/**
 * Unified discovery for literal and template overrides. Project scope beats
 * user scope; within each scope a literal beats a template: SYSTEM.md is the
 * long-established override, so an existing literal keeps working until its
 * author deliberately removes it in favor of a template. Ancestor walk-up
 * and `.agent/.agents` coverage come from the capability providers, so a
 * repo-root file wins from a nested cwd.
 */
export async function discoverSystemPromptOverride(cwd?: string): Promise<SystemPromptOverride | undefined> {
	const result = await loadCapability<SystemPromptFile>(systemPromptCapability.id, {
		cwd: cwd ?? getProjectDir(),
	});
	for (const level of ["project", "user"] as const) {
		const text = result.items.find(item => item.level === level && (item.kind ?? "text") === "text");
		if (text) {
			const expanded = await expandAtImportsTracked(text.content, text.path);
			return { kind: "text", path: text.path, content: expanded.text, imports: expanded.imports };
		}
		const template = result.items.find(item => item.level === level && (item.kind ?? "text") === "template");
		if (template) {
			if (!template.content.trim()) {
				logger.warn("Ignoring empty system prompt template", { path: template.path });
				continue;
			}
			return { kind: "template", path: template.path, content: template.content };
		}
	}
	return undefined;
}

/** Unlike literal prompt inputs, explicit template paths never fall back to inline text. */
export async function loadSystemPromptTemplateFile(filePath: string): Promise<string> {
	const text = await Bun.file(filePath).text();
	if (!text.trim()) {
		throw new Error(`System prompt template must not be empty: ${filePath}`);
	}
	return text;
}

export interface ResolvePromptInputOptions {
	/** Expand `@path` imports when the input is read from a file. Literal strings are never expanded. */
	expandAtImports?: boolean;
}

/** The file a prompt input was read from and the files `@`-imported into its text. */
export interface PromptInputSource {
	readonly path: string;
	readonly imports: readonly AtImportRange[];
}

export interface ResolvedPromptInput {
	readonly text: string;
	/** Absent for a literal string. */
	readonly source?: PromptInputSource;
}

/** Resolve input as file path or literal string */
export async function resolvePromptInput(
	input: string | undefined,
	description: string,
	options: ResolvePromptInputOptions = {},
): Promise<string | undefined> {
	return (await resolvePromptInputSource(input, description, options))?.text;
}

/** {@link resolvePromptInput} that also reports the file the text was read from and its `@`-imports. */
export async function resolvePromptInputSource(
	input: string | undefined,
	description: string,
	options: ResolvePromptInputOptions = {},
): Promise<ResolvedPromptInput | undefined> {
	if (input === undefined) return undefined;
	if (!input || input.includes("\n")) return { text: input };

	try {
		const text = await Bun.file(input).text();
		if (!options.expandAtImports) return { text, source: { path: input, imports: [] } };
		const expanded = await expandAtImportsTracked(text, input);
		return { text: expanded.text, source: { path: input, imports: expanded.imports } };
	} catch (error) {
		if (!hasFsCode(error, "ENAMETOOLONG") && !isEnoent(error)) {
			logger.warn(`Could not read ${description} file`, { path: input, error: String(error) });
		}
		return { text: input };
	}
}

export interface LoadContextFilesOptions {
	/** Working directory to start walking up from. Default: getProjectDir() */
	cwd?: string;
	/** Disabled extension IDs to honor instead of the process-global settings. */
	disabledExtensions?: string[];
}

/**
 * Deduplicate context files by paragraph containment.
 *
 * Files are sorted by depth descending (farther from cwd first) so that a
 * file is omitted only when a more-authoritative (closer-to-cwd) file
 * contains its entire normalized paragraph sequence as a contiguous run.
 * This makes the function self-contained — it does not rely on callers
 * pre-sorting the array, which matters because some callers concatenate
 * independently sorted workspace roots where array position does not reflect
 * authority. Files whose paragraphs are merely paraphrased or interleaved are
 * kept — containment is exact after normalization, not fuzzy.
 *
 * @internal Exported for testing.
 */
export function dedupeContainedContextFiles(
	contextFiles: Array<{ path: string; content: string; depth?: number }>,
): Array<{ path: string; content: string; depth?: number }> {
	// Sort by depth descending: higher depth (farther from cwd, less
	// authoritative) first, lower depth (closer to cwd, more authoritative)
	// last. Stable sort preserves caller order among equal-depth files.
	const sorted = [...contextFiles].sort((a, b) => {
		const depthA = a.depth ?? Number.POSITIVE_INFINITY;
		const depthB = b.depth ?? Number.POSITIVE_INFINITY;
		return depthB - depthA;
	});
	const blocks = sorted.map(file => splitComparablePromptBlocks(file.content));
	return sorted.filter(
		(_file, index) =>
			!blocks.some(
				(candidateBlocks, candidateIndex) =>
					candidateIndex > index && promptBlocksContain(candidateBlocks, blocks[index]),
			),
	);
}

/** Drop context files named `AGENTS.md` (any case). Task subagents never receive them. */
export function withoutAgentsMd<T extends { path: string }>(files: T[]): T[] {
	return files.filter(file => path.basename(file.path).toLowerCase() !== "agents.md");
}

/**
 * Load all project context files using the capability API.
 * Returns {path, content, depth} entries for all discovered context files.
 * Files are sorted by depth (descending) so files closer to cwd appear last/more prominent.
 */
export async function loadProjectContextFiles(
	options: LoadContextFilesOptions = {},
): Promise<Array<{ path: string; content: string; depth?: number }>> {
	const resolvedCwd = options.cwd ?? getProjectDir();

	const result = await loadCapability(contextFileCapability.id, {
		cwd: resolvedCwd,
		disabledExtensions: options.disabledExtensions,
	});

	// Materialize ContextFile items, expanding any `@path/to/file` includes
	// in their content. The expansion uses the file's own directory as the
	// resolution base so relative imports work the same way Claude Code,
	// Goose, and other tools document.
	const files = await Promise.all(
		result.items.map(async item => {
			const contextFile = item as ContextFile;
			return {
				path: contextFile.path,
				content: await expandAtImports(contextFile.content, contextFile.path),
				depth: contextFile.depth,
			};
		}),
	);

	// Sort by depth (descending): higher depth (farther from cwd) comes first,
	// so files closer to cwd appear later and are more prominent
	files.sort((a, b) => {
		const depthA = a.depth ?? -1;
		const depthB = b.depth ?? -1;
		return depthB - depthA;
	});

	return dedupeContainedContextFiles(files);
}

/**
 * Load the effective system prompt customization from SYSTEM.md.
 * Project-level SYSTEM.md overrides user-level SYSTEM.md.
 */
export async function loadSystemPromptFiles(options: LoadContextFilesOptions = {}): Promise<string | null> {
	const resolvedCwd = options.cwd ?? getProjectDir();

	const result = await loadCapability<SystemPromptFile>(systemPromptCapability.id, { cwd: resolvedCwd });

	if (result.items.length === 0) return null;

	const projectLevel = result.items.find(item => item.level === "project");
	if (projectLevel) {
		return projectLevel.content;
	}

	const userLevel = result.items.find(item => item.level === "user");
	return userLevel?.content ?? null;
}

export const DEFAULT_SYSTEM_PROMPT_TOOL_NAMES = ["read", "bash", "edit", "write"] as const;

export interface SystemPromptToolMetadata {
	label: string;
	description: string;
	/** Tool name the model sees on the provider wire. Defaults to the internal tool name. */
	wireName?: string;
	/** Tool parameters schema (Zod or JSON Schema), fed to the verbose inventory renderer. */
	parameters?: TSchema;
	/** Illustrative examples rendered into the verbose inventory. */
	examples?: readonly ToolExample[];
	/** Whether this concrete tool can read `skill://` instruction content. */
	readsSkillUris?: boolean;
}

export type SystemPromptToolMetadataProjection =
	| {
			mode: "compact";
			toolNames: readonly string[];
			overrides?: Partial<Record<string, Partial<SystemPromptToolMetadata>>>;
	  }
	| {
			mode: "full";
			overrides?: Partial<Record<string, Partial<SystemPromptToolMetadata>>>;
	  };

export function buildSystemPromptToolMetadata(
	tools: Map<string, AgentTool>,
	overrides: Partial<Record<string, Partial<SystemPromptToolMetadata>>> = {},
): Map<string, SystemPromptToolMetadata> {
	return projectSystemPromptToolMetadata(tools, { mode: "full", overrides });
}

/** Whether a tool can read `skill://` instruction content.
 *
 * Shared by initial prompt construction and mid-session skill notices so both
 * consult declared capability instead of the tool name. Accepts live tools
 * (`AgentTool` declares the `readsSkillUris` capability) and projected
 * metadata (`SystemPromptToolMetadata`). Accepts `undefined`/`null` (missing
 * registry/metadata entries) and returns `false` for them. */
export function toolReadsSkillUris(
	tool: Pick<AgentTool, "readsSkillUris"> | SystemPromptToolMetadata | undefined | null,
): boolean {
	return tool != null && tool.readsSkillUris === true;
}

/** Builds a mode-specific metadata snapshot for internal prompt assembly. */
export function projectSystemPromptToolMetadata(
	tools: Map<string, AgentTool>,
	projection: SystemPromptToolMetadataProjection,
): Map<string, SystemPromptToolMetadata> {
	const metadata = new Map<string, SystemPromptToolMetadata>();
	const addTool = (name: string, tool: AgentTool): void => {
		const override = projection.overrides?.[name];
		const labelValue = override?.label ?? tool.label;
		const wireNameValue = override?.wireName ?? tool.customWireName;
		const metadataEntry: SystemPromptToolMetadata = {
			label: typeof labelValue === "string" ? labelValue : "",
			description: "",
			wireName: typeof wireNameValue === "string" ? wireNameValue : undefined,
		};

		if (projection.mode === "full") {
			const descriptionValue = override?.description ?? tool.description;
			metadataEntry.description = typeof descriptionValue === "string" ? descriptionValue : "";
			metadataEntry.parameters = tool.parameters;
			metadataEntry.examples = tool.examples;
		}
		if ((override?.readsSkillUris ?? toolReadsSkillUris(tool)) === true) metadataEntry.readsSkillUris = true;

		metadata.set(name, metadataEntry);
	};

	if (projection.mode === "compact") {
		for (const name of projection.toolNames) {
			const tool = tools.get(name);
			if (tool) addTool(name, tool);
		}
	} else {
		for (const [name, tool] of tools) addTool(name, tool);
	}

	return metadata;
}

export interface BuildSystemPromptOptions {
	/** Custom system prompt (replaces default). */
	customPrompt?: string;
	/** Already-loaded custom system prompt text; bypasses path resolution. */
	resolvedCustomPrompt?: string;
	/** File `resolvedCustomPrompt` was read from, labelling it in the prompt's sources. */
	resolvedCustomPromptSource?: PromptInputSource;
	/** Raw template rendered with the default prompt's live context. */
	systemPromptTemplate?: string;
	/** File `systemPromptTemplate` was read from, labelling it in the prompt's sources. */
	systemPromptTemplatePath?: string;
	/**
	 * Compiled `systemPromptTemplates` setting, matched against `model`. The selected file replaces
	 * only the bundled default and is read only then: explicit and discovered (`SYSTEM.md`/
	 * `SYSTEM_TEMPLATE.md`) prompts win. A missing, empty, or invalid file warns and keeps the bundled prompt.
	 */
	modelSystemPromptTemplates?: readonly ModelPatternEntry<string>[];
	/** Tools to include in prompt. */
	tools?: Map<string, SystemPromptToolMetadata>;
	/** Tool names to include in prompt. */
	toolNames?: string[];
	/** Text to append to system prompt. */
	appendSystemPrompt?: string;
	/** Already-loaded append prompt text; bypasses path resolution. */
	resolvedAppendSystemPrompt?: string;
	/**
	 * The parts composed into `resolvedAppendSystemPrompt`, in order, labelling them in the prompt's sources.
	 * Absent: the whole append text is one `append-prompt` part.
	 */
	appendPromptParts?: readonly AppendPromptPart[];
	/** Inline full tool descriptors in the system prompt. Default: false */
	inlineToolDescriptors?: boolean;
	/**
	 * Whether provider-native tool calling is active (no owned/in-band syntax).
	 * When true and `inlineToolDescriptors` is false, the inventory renders as a
	 * compact tool-name list; otherwise it renders the full Harmony-style
	 * `namespace functions { … }` catalog. Default: true
	 */
	nativeTools?: boolean;
	/** Skills settings for discovery. */
	skillsSettings?: SkillsSettings;
	/** Working directory. Default: getProjectDir() */
	cwd?: string;
	/** Additional workspace directories beyond cwd (multi-root), absolute. Injected into the project prompt. */
	additionalWorkspaceRoots?: string[];
	/** Pre-loaded context files (skips discovery if provided). */
	contextFiles?: Array<{ path: string; content: string; depth?: number }>;
	/** Load no context files beyond `contextFiles`: none for additional workspace roots, no nested AGENTS.md list. */
	noContextFiles?: boolean;
	/** Drop every context file named `AGENTS.md`, including ones discovered for additional workspace roots. */
	excludeAgentsMd?: boolean;
	/** Skills provided directly to system prompt construction. */
	skills?: readonly Skill[];
	/** Skill names extensions hid from the `<skills>` listing (`ctx.hideSkill`); still loadable. */
	hiddenSkills?: ReadonlySet<string>;
	/** Pre-loaded rulebook rules (descriptions, excluding TTSR and always-apply). */
	rules?: Array<{ name: string; description?: string; path: string; globs?: string[] }>;
	/** Intent field name injected into every tool schema. If set, explains the field in the prompt. */
	intentField?: string;
	/** Guidance line explaining the intent field; `PI_INTENT_PROMPT` overrides it. Unset: the template's default. */
	intentGuidance?: string;
	/** Encourage the agent to delegate via tasks unless changes are trivial. */
	eagerTasks?: boolean;
	/** When true, the Eager Tasks section uses the hard MUST/ONLY wording (`task.eager: always`) rather than the softer `preferred` nudge. */
	eagerTasksAlways?: boolean;
	/** Whether `task.batch` is enabled; selects the centralized delegation guidance's call shape. */
	taskBatch?: boolean;
	/** Whether IRC-backed parallel coordination can be included in delegation policy. */
	taskIrcEnabled?: boolean;
	/** Whether the read-only `scout` subagent is spawnable (not disabled, allowed by spawn policy). Defaults to true. */
	scoutAvailable?: boolean;
	/** Active model's delegation appetite (catalog `delegation-bias` axis); selects the Delegation section's wording. Default: `balanced`. */
	delegationBias?: DelegationBias;

	/** Rules with alwaysApply=true — their full content is injected into the prompt. */
	alwaysApplyRules?: AlwaysApplyRule[];
	/** Whether the user can introduce secrets; enables the placeholder rule before the first registration. */
	secretsEnabled?: boolean;
	/** Spotlight's result-shaping notice (`SHAPE_RULE`), rendered under Tool I/O; omitted when Spotlight is off. */
	resultShaping?: string;
	/** Pre-loaded workspace tree (skips discovery if provided). May be a Promise to allow early kick-off. */
	workspaceTree?: WorkspaceTree | Promise<WorkspaceTree>;
	/** Active `memory.backend` id; undefined when memory is off. */
	memoryBackend?: string;
	/** Whether the read-only security:// resource namespace is active. */
	securityEnabled?: boolean;
	/** Whether the user approves `cfg://` writes for this session; gates advertising `cfg://`. */
	settingsApproval?: boolean;
	/** Whether `out://` writes reach the user as transcript replies; gates advertising `out://`. */
	outReplies?: boolean;
	/** Advertise cross-instance agent addressing. */
	crossInstanceAgents?: boolean;
	/** `agent://` writes (messages) reach other agents; false hides the messaging guidance. Default: true. */
	agentMessaging?: boolean;
	/** The session may read MCP resources; false hides `mcp://`. Default: true. */
	mcpUriAccess?: boolean;
	/**
	 * Eval preludes advertised by this prompt. Each prelude's `guidance` is
	 * appended as its own block after the rendered template, so custom templates
	 * keep it; names also set the `browserEnabled`/`computerEnabled` template flags.
	 */
	evalPreludes?: readonly Pick<EvalPreludeDefinition, "name" | "guidance">[];
	/** Active model identifier (e.g. "anthropic/claude-opus-4") surfaced in the workstation block. */
	model?: string;
	/** Whether to surface `model` in the workstation block. Default: true. */
	includeModelInPrompt?: boolean;
	/** Personality preset rendered into the default system prompt. "none" omits the block. Default: "default" */
	personality?: Personality;
	/**
	 * Whether a reader sees the reply rendered (TUI, RPC/ACP clients): keeps the LaTeX/color formatting line. False
	 * for a print run, whose reply is read as plain text. Default: true
	 */
	interactiveChrome?: boolean;
	/** Whether to include the workspace directory tree in the system prompt. Default: false */
	includeWorkspaceTree?: boolean;
	/** Whether Mermaid fenced blocks render as terminal ASCII diagrams. Default: true */
	renderMermaid?: boolean;
	/** Whether the reader's UI draws ```svg fences as themed images, so the prompt invites figures. Default: false */
	renderSvg?: boolean;
	/** Whether the reader's UI draws `<img>` pictures and `<iframe>` page screenshots, so the prompt offers them. Default: false */
	renderEmbeds?: boolean;
	/** Whether the reader's UI charts numeric Markdown tables, so the prompt routes data to tables and forbids duplicate charts. Default: false */
	autoGraph?: boolean;
	/** Whether the TUI lifts an opening emoji into a reaction badge on the user's message. Default: false */
	reactions?: boolean;
	/** Pre-resolved nested active repo context. Undefined resolves from cwd. */
	activeRepoContext?: ActiveRepoContext | null;
	/** Tools mounted as commands; renders the Tool Commands section when non-empty. `dynamic` marks external commands whose summary is third-party metadata. */
	mountedCommands?: Array<{ name: string; summary: string; dynamic?: boolean }>;
	/** Inlined `--help` sections and the one-line catalog for mounted commands. */
	toolCommandDocs?: string;
	/** Whether Auto-QA grievance reporting is enabled; renders the `report_issue` note. */
	autoQaEnabled?: boolean;
	/** ovnfs command when its binary is found (`ovnfsCommand`); renders the separate-checkout guidance. */
	ovnfs?: string;
	/**
	 * Whether this prompt is for a subagent session. Replaces the Verify workflow with a hand-off:
	 * the main agent verifies once after all subagents land, so parallel children don't storm the CPU.
	 */
	subagent?: boolean;
}

/** Result of building provider-facing system prompt messages. */
export interface BuildSystemPromptResult {
	/** Ordered system prompt blocks. Providers should preserve entries as distinct messages/blocks. */
	systemPrompt: string[];
	/** Labelled spans of every block of `systemPrompt`: each block's first source covers it whole. */
	sources?: SystemPromptSources;
	/**
	 * Names of mounted commands whose catalog section this prompt renders.
	 * Empty/undefined when no catalog was emitted (no mounted commands, or a custom
	 * prompt template that omits the section). Lets the session fold these commands
	 * into its announced-mount baseline so a same-turn mount notice does not re-list
	 * a catalog the prompt already carries (issue #7139).
	 */
	toolCommandCatalogNames?: readonly string[];
	/** Tool catalog block 0 renders; undefined when omitted. */
	toolCatalog?: RenderedToolCatalog;
}

/** The tool catalog (`toolInventory`) a prompt renders: every tool's description and parameters. */
export interface RenderedToolCatalog {
	/** Rendered catalog text. */
	readonly text: string;
	/** Metadata each entry was rendered from, by internal tool name. */
	readonly tools: ReadonlyMap<string, InbandTool>;
}

type SourceIdentity = Pick<SystemPromptSource, "id" | "kind" | "label" | "path">;

/** One piece of the composed append prompt and what produced it. */
export interface AppendPromptPart {
	readonly text: string;
	readonly kind: SystemPromptSourceKind;
	readonly label: string;
	readonly path?: string;
	/** Files `@`-imported into `text`, with ranges relative to `text`. */
	readonly imports?: readonly AtImportRange[];
}

/** The `append-prompt` part for user append text, labelled by the file it was read from. */
export function userAppendPromptPart(input: ResolvedPromptInput): AppendPromptPart {
	return {
		text: input.text,
		kind: "append-prompt",
		label: input.source?.path ?? "append system prompt",
		path: input.source?.path,
		imports: input.source?.imports,
	};
}

/** Drops the leading whitespace `String.trim` removes, shifting ranges with it. */
function trimTracked(rendered: prompt.TrackedRender): prompt.TrackedRender {
	const text = rendered.text.trim();
	const lead = rendered.text.length - rendered.text.trimStart().length;
	if (lead === 0) return { text, ranges: rendered.ranges };
	return {
		text,
		ranges: rendered.ranges.map(ranges =>
			ranges
				.filter(range => range.start >= lead)
				.map(range => ({ start: range.start - lead, end: range.end - lead })),
		),
	};
}

/** One source per tracked occurrence in `rendered`, which was built as block `block`. */
function trackedSources(
	rendered: prompt.TrackedRender,
	block: number,
	identities: readonly SourceIdentity[],
): SystemPromptSource[] {
	return rendered.ranges.flatMap((ranges, index) =>
		ranges.map(({ start, end }, occurrence) => ({
			...identities[index]!,
			id: occurrence === 0 ? identities[index]!.id : `${identities[index]!.id}-${occurrence + 1}`,
			block,
			start,
			end,
		})),
	);
}

/**
 * Join generated append blocks (memory, auto-learn, tool-command routes, MCP server
 * instructions) with the user's append prompt. Keep the user text in its own
 * section so it is not misclassified as MCP server-controlled instructions.
 */
export function composeAppendPrompt(appendParts: readonly string[], appendSystemPrompt?: string): string | undefined {
	if (!appendSystemPrompt?.trim()) return appendParts.join("\n\n") || undefined;
	if (!appendParts.length) return appendSystemPrompt;
	const document = prompt.doc(userAppendPromptTemplate, { userAppend: appendSystemPrompt });
	const generated = document.block("generated");
	for (const part of appendParts) generated.append(part);
	return document.render();
}

/** Build the system prompt with tools, guidelines, and context */
export async function buildSystemPrompt(options: BuildSystemPromptOptions = {}): Promise<BuildSystemPromptResult> {
	if ($env.NULL_PROMPT === "true") {
		return { systemPrompt: [] };
	}

	const {
		customPrompt,
		resolvedCustomPrompt: providedResolvedCustomPrompt,
		tools,
		appendSystemPrompt,
		inlineToolDescriptors: providedInlineToolDescriptors,
		resolvedAppendSystemPrompt: providedResolvedAppendPrompt,
		nativeTools = true,
		skillsSettings,
		toolNames: providedToolNames,
		cwd,
		additionalWorkspaceRoots = [],
		contextFiles: providedContextFiles,
		noContextFiles = false,
		excludeAgentsMd = false,
		skills: providedSkills,
		hiddenSkills,
		rules,
		alwaysApplyRules,
		intentField,
		intentGuidance,
		eagerTasks = false,
		eagerTasksAlways = false,
		taskBatch = true,
		taskIrcEnabled = false,
		secretsEnabled = false,
		resultShaping = "",
		workspaceTree: providedWorkspaceTree,
		scoutAvailable = true,
		delegationBias = "balanced",
		memoryBackend,
		securityEnabled = false,
		settingsApproval = false,
		outReplies = false,
		crossInstanceAgents = false,
		agentMessaging = true,
		mcpUriAccess = true,
		evalPreludes = [],
		model,
		includeModelInPrompt = true,
		personality = "default",
		interactiveChrome = true,
		includeWorkspaceTree = false,
		renderMermaid = true,
		renderSvg = false,
		renderEmbeds = false,
		autoGraph = false,
		reactions = false,
		mountedCommands = [],
		toolCommandDocs = "",
		autoQaEnabled = false,
		ovnfs,
		subagent = false,
		activeRepoContext: providedActiveRepoContext,
	} = options;
	const inlineToolDescriptors = providedInlineToolDescriptors ?? false;
	const resolvedCwd = cwd ?? getProjectDir();
	let resolvedSystemPromptTemplate = options.systemPromptTemplate;
	let templateFile = options.systemPromptTemplate === undefined ? undefined : options.systemPromptTemplatePath;
	let resolvedCustomPromptInput = providedResolvedCustomPrompt;
	let customPromptSource = options.resolvedCustomPromptSource;
	const hasExplicitCustomPrompt = customPrompt !== undefined || providedResolvedCustomPrompt !== undefined;
	if (resolvedSystemPromptTemplate !== undefined && hasExplicitCustomPrompt) {
		throw new Error("systemPromptTemplate cannot be combined with a literal custom system prompt");
	}
	if (resolvedSystemPromptTemplate === undefined && !hasExplicitCustomPrompt) {
		const override = await discoverSystemPromptOverride(resolvedCwd);
		if (override?.kind === "template" && override.content !== undefined) {
			resolvedSystemPromptTemplate = override.content;
			templateFile = override.path;
		} else if (override?.content !== undefined) {
			resolvedCustomPromptInput = override.content;
			customPromptSource = { path: override.path, imports: override.imports ?? [] };
		}
	}
	const hasDiscoveredTemplate =
		resolvedSystemPromptTemplate !== undefined && options.systemPromptTemplate === undefined;
	if (resolvedSystemPromptTemplate !== undefined && !resolvedSystemPromptTemplate.trim()) {
		if (hasDiscoveredTemplate) {
			logger.warn("Ignoring empty discovered system prompt template; using the bundled prompt");
			resolvedSystemPromptTemplate = undefined;
		} else {
			throw new Error("System prompt template must not be empty");
		}
	}
	// A `systemPromptTemplates` file is discovered input like SYSTEM_TEMPLATE.md: it applies only when
	// nothing above did, and a missing, empty, or invalid file falls back to the bundled prompt.
	const modelTemplatePath =
		resolvedSystemPromptTemplate === undefined && resolvedCustomPromptInput === undefined && !hasExplicitCustomPrompt
			? matchModelPattern(options.modelSystemPromptTemplates ?? [], model)
			: undefined;
	if (modelTemplatePath !== undefined) {
		templateFile = expandTilde(modelTemplatePath);
		try {
			const content = await Bun.file(templateFile).text();
			if (content.trim()) resolvedSystemPromptTemplate = content;
			else
				logger.warn("Ignoring empty systemPromptTemplates template; using the bundled prompt", {
					model,
					path: templateFile,
				});
		} catch (error) {
			if (!isEnoent(error)) throw error;
			logger.warn("systemPromptTemplates template not found; using the bundled prompt", {
				model,
				path: templateFile,
			});
		}
	}

	const prepDefaults = {
		systemPromptCustomization: null as string | null,
		contextFiles: dedupeContainedContextFiles(
			excludeAgentsMd ? withoutAgentsMd(providedContextFiles ?? []) : (providedContextFiles ?? []),
		),
		skills: providedSkills ?? ([] as Skill[]),
		workspaceTree: {
			rootPath: resolvedCwd,
			rendered: "",
			truncated: false,
			totalLines: 0,
			agentsMdFiles: [],
		} satisfies WorkspaceTree,
		activeRepoContext: null as ActiveRepoContext | null,
	};

	const { promise: deadline, resolve: fireDeadline } = Promise.withResolvers<"__timeout__">();
	const deadlineTimer = setTimeout(() => fireDeadline("__timeout__"), SYSTEM_PROMPT_PREP_TIMEOUT_MS);
	// Unref so a fast prep does not hold a one-shot CLI alive waiting for this timer.
	deadlineTimer.unref();
	const timedOut: string[] = [];
	const failed: Array<{ name: string; error: unknown }> = [];

	async function withDeadline<T>(name: string, work: Promise<T>, fallback: T): Promise<T> {
		const tagged = work
			.then(value => ({ kind: "ok" as const, value }))
			.catch(error => ({ kind: "err" as const, error }));
		const result = await Promise.race([tagged, deadline]);
		if (result === "__timeout__") {
			timedOut.push(name);
			// Let the work continue in the background so its caches still warm; just log on completion.
			void tagged.then(r => {
				if (r.kind === "err") {
					logger.warn("Background system prompt preparation step failed", { name, error: String(r.error) });
				} else {
					logger.debug("Background system prompt preparation step completed after timeout", { name });
				}
			});
			return fallback;
		}
		if (result.kind === "err") {
			failed.push({ name, error: result.error });
			return fallback;
		}
		return result.value;
	}

	// An explicit literal prompt or selected template owns block 0; the secondary
	// capability-path SYSTEM.md walk-up must not silently augment either.
	const callerControlsCustomPrompt =
		hasExplicitCustomPrompt || resolvedSystemPromptTemplate !== undefined || resolvedCustomPromptInput !== undefined;
	const systemPromptCustomizationPromise: Promise<string | null> = callerControlsCustomPrompt
		? Promise.resolve(null)
		: logger.time("loadSystemPromptFiles", loadSystemPromptFiles, { cwd: resolvedCwd });
	const contextFilesPromise = (async () => {
		const primary = providedContextFiles
			? providedContextFiles
			: await logger.time("loadProjectContextFiles", loadProjectContextFiles, { cwd: resolvedCwd });
		// Also discover context files (AGENTS.md, rules, etc.) for each additional workspace root.
		const additionalRoots = additionalWorkspaceRoots.filter(d => path.resolve(d) !== path.resolve(resolvedCwd));
		if (additionalRoots.length === 0 || noContextFiles) return excludeAgentsMd ? withoutAgentsMd(primary) : primary;
		const extra = await Promise.all(
			additionalRoots.map(root => loadProjectContextFiles({ cwd: root }).catch(() => [])),
		);
		const merged = dedupeContainedContextFiles([...primary, ...extra.flat()]);
		return excludeAgentsMd ? withoutAgentsMd(merged) : merged;
	})();
	const additionalRootsForTree = additionalWorkspaceRoots.filter(d => path.resolve(d) !== path.resolve(resolvedCwd));
	const workspaceTreePromise = (async () => {
		const primary =
			providedWorkspaceTree !== undefined
				? await Promise.resolve(providedWorkspaceTree)
				: includeWorkspaceTree
					? await logger.time("buildWorkspaceTree", () =>
							buildWorkspaceTree(resolvedCwd, { timeoutMs: SYSTEM_PROMPT_PREP_TIMEOUT_MS }),
						)
					: { rootPath: resolvedCwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] };
		if (additionalRootsForTree.length === 0 || !includeWorkspaceTree) return primary;
		const extraTrees = await Promise.all(
			additionalRootsForTree.map(root =>
				buildWorkspaceTree(root, { timeoutMs: SYSTEM_PROMPT_PREP_TIMEOUT_MS }).catch(() => ({
					rootPath: root,
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				})),
			),
		);
		return { ...primary, agentsMdFiles: [...primary.agentsMdFiles, ...extraTrees.flatMap(t => t.agentsMdFiles)] };
	})();
	const skillsPromise: Promise<readonly Skill[]> =
		providedSkills !== undefined
			? Promise.resolve(providedSkills)
			: skillsSettings?.enabled !== false
				? loadSkills({ ...skillsSettings, cwd: resolvedCwd }).then(result => result.skills)
				: Promise.resolve([]);
	const activeRepoContextPromise =
		providedActiveRepoContext !== undefined
			? Promise.resolve(providedActiveRepoContext)
			: logger.time("resolveActiveRepoContext", () => resolveActiveRepoContext(resolvedCwd));
	// "none" (explicit off — and every subagent and print run) omits the block and skips the file lookup.
	const bundledPersonality = personality === "none" ? "" : PERSONALITY_SPECS[personality].trim();
	const personalityPromise: Promise<string> =
		personality === "none"
			? Promise.resolve("")
			: logger
					.time("loadPersonalityOverride", loadPersonalityOverride)
					.then(override => override ?? bundledPersonality);

	const [
		customPromptInput,
		appendPromptInput,
		systemPromptCustomization,
		contextFiles,
		skills,
		workspaceTree,
		activeRepoContext,
		personalityBlock,
	] = await Promise.all([
		withDeadline<ResolvedPromptInput | undefined>(
			"customPrompt",
			resolvedCustomPromptInput !== undefined
				? Promise.resolve({ text: resolvedCustomPromptInput, source: customPromptSource })
				: resolvePromptInputSource(customPrompt, "system prompt"),
			undefined,
		),
		withDeadline<ResolvedPromptInput | undefined>(
			"appendSystemPrompt",
			providedResolvedAppendPrompt !== undefined
				? Promise.resolve({ text: providedResolvedAppendPrompt })
				: resolvePromptInputSource(appendSystemPrompt, "append system prompt", { expandAtImports: true }),
			undefined,
		),
		withDeadline("loadSystemPromptFiles", systemPromptCustomizationPromise, prepDefaults.systemPromptCustomization),
		withDeadline("loadProjectContextFiles", contextFilesPromise, prepDefaults.contextFiles).then(
			dedupeContainedContextFiles,
		),
		withDeadline("loadSkills", skillsPromise, prepDefaults.skills),
		withDeadline("buildWorkspaceTree", workspaceTreePromise, prepDefaults.workspaceTree),
		withDeadline("resolveActiveRepoContext", activeRepoContextPromise, prepDefaults.activeRepoContext),
		withDeadline("loadPersonalityOverride", personalityPromise, bundledPersonality),
	]);
	clearTimeout(deadlineTimer);
	const resolvedCustomPrompt = customPromptInput?.text;
	const resolvedAppendPrompt = appendPromptInput?.text;
	const appendPromptParts =
		options.appendPromptParts ?? (appendPromptInput ? [userAppendPromptPart(appendPromptInput)] : []);
	const agentsMdFiles = noContextFiles
		? []
		: Array.from(new Set(workspaceTree.agentsMdFiles)).sort().slice(0, AGENTS_MD_LIMIT);

	if (timedOut.length > 0) {
		logger.warn("System prompt preparation steps timed out; using minimal fallback for those steps", {
			cwd: resolvedCwd,
			timeoutMs: SYSTEM_PROMPT_PREP_TIMEOUT_MS,
			steps: timedOut,
		});
		// An interactive host writes nothing ahead of its UI (a Tern surface
		// would open over the line); the log above has it.
		if (!isInteractiveHost()) {
			process.stderr.write(
				`Warning: system prompt preparation steps timed out after ${SYSTEM_PROMPT_PREP_TIMEOUT_MS}ms (${timedOut.join(", ")}); using minimal fallback for those steps.\n`,
			);
		}
	}
	if (failed.length > 0) {
		for (const { name, error } of failed) {
			logger.warn("System prompt preparation step failed; using minimal fallback", {
				cwd: resolvedCwd,
				step: name,
				error: String(error),
			});
		}
	}

	const promptCwd = normalizePromptPath(resolvedCwd);
	const activeRepoContextPrompt = renderActiveRepoContextPrompt(activeRepoContext);

	// Build tool metadata for system prompt rendering.
	// Priority: explicit list > tools map > conservative SDK fallback.
	let toolNames = providedToolNames;
	if (!toolNames) {
		toolNames = tools ? Array.from(tools.keys()) : [...DEFAULT_SYSTEM_PROMPT_TOOL_NAMES];
	}

	// List mode shows a compact tool-name list; it only applies when descriptors
	// stay in provider-native tool schemas AND native tool calling is active.
	// Otherwise render the full functions-namespace catalog in the system prompt.
	const toolListMode = !inlineToolDescriptors && nativeTools;
	// Build tool descriptions for system prompt rendering.
	const toolPromptNames = new Map<string, string>(toolNames.map(name => [name, tools?.get(name)?.wireName ?? name]));
	// Mounted tool commands count as present for prompt gates ({% if "lsp" in tools %})
	// and are referred to by their bare name, which is also the command to run.
	// The Tool Inventory list stays limited to tools with a top-level definition.
	for (const mounted of mountedCommands) {
		if (!toolPromptNames.has(mounted.name)) toolPromptNames.set(mounted.name, mounted.name);
	}
	const toolRefs = Object.fromEntries(toolPromptNames.entries());
	const mountedCommandNames = new Set(mountedCommands.map(mounted => mounted.name));
	// A direct custom tool can share a name with a mounted tool command.
	// Presence in both toolNames and tools proves it still has a top-level definition.
	const inventoryToolNames =
		mountedCommandNames.size === 0
			? toolNames
			: toolNames.filter(name => tools?.has(name) || !mountedCommandNames.has(name));
	const toolInfo = inventoryToolNames.map(name => ({
		name: toolPromptNames.get(name) ?? name,
		internalName: name,
		label: tools?.get(name)?.label ?? "",
	}));
	const catalogTools = toolListMode
		? undefined
		: new Map<string, InbandTool>(
				inventoryToolNames.map(name => {
					const meta = tools?.get(name);
					return [
						name,
						{
							name: toolPromptNames.get(name) ?? name,
							description: meta?.description ?? "",
							parameters: meta?.parameters ?? ({ type: "object" } as TSchema),
							examples: meta?.examples,
						},
					];
				}),
			);
	const toolInventory = catalogTools ? renderToolInventory([...catalogTools.values()]) : "";

	// Filter skills for the rendered system prompt:
	// - require an active tool that declares `skill://` read capability (any tool
	//   name, not just `read`, so custom resolvers count once projected; mounted
	//   tool commands count too when their metadata is projected);
	// - drop skills with frontmatter `hide: true` or hidden by an extension (still loadable via
	//   skill:// and /skill:<name>).
	const hasSkillReader =
		tools === undefined
			? toolNames.includes("read")
			: toolNames.some(name => toolReadsSkillUris(tools.get(name))) ||
				mountedCommands.some(entry => toolReadsSkillUris(tools.get(entry.name)));
	const hasSkillUriAccess = hasSkillReader && skills.length > 0;
	const schemeHost: SchemeHost = {
		skillUriAccess: hasSkillUriAccess,
		ruleCount: rules?.length ?? 0,
		memoryBackend,
		securityEnabled,
		settingsApproval,
		outReplies,
		crossInstanceAgents,
		subagent,
		agentMessaging,
		mcpUriAccess,
	};
	const filteredSkills = renderSkillDescriptions(
		hasSkillReader ? skills.filter(skill => isSkillListed(skill, hiddenSkills)) : [],
	);

	const effectiveSystemPromptCustomization = dedupePromptSource(systemPromptCustomization, [
		resolvedCustomPrompt,
		resolvedAppendPrompt,
	]);
	const contextPromptSources = contextFiles.map(file => file.content);
	const promptSources = [
		effectiveSystemPromptCustomization,
		resolvedCustomPrompt,
		resolvedAppendPrompt,
		...contextPromptSources,
	];
	const injectedAlwaysApplyRules = dedupeAlwaysApplyRules(alwaysApplyRules, promptSources);

	// A fence a file leaves open is closed at its end, so it never leaves the rest of the prompt unformatted.
	const promptContextFiles = contextFiles.map(file => ({
		...file,
		content: prompt.format(prompt.closeCodeFence(file.content)),
	}));
	// Each `{% for %}` iteration over a context file, skill or rule records where that source landed.
	const sourceItems = [...promptContextFiles, ...filteredSkills, ...injectedAlwaysApplyRules, ...(rules ?? [])];
	const sourceIdentities: SourceIdentity[] = [
		...promptContextFiles.map((file, index) => ({
			id: `instruction-${index}`,
			kind: "instruction-files" as const,
			label: file.path,
		})),
		...filteredSkills.map((skill, index) => ({
			id: `skill-${index}`,
			kind: "skills" as const,
			label: skill.name,
			path: skill.filePath,
		})),
		...[...injectedAlwaysApplyRules, ...(rules ?? [])].map((rule, index) => ({
			id: `rule-${index}`,
			kind: "rules" as const,
			label: rule.name,
			path: rule.path,
		})),
	];
	// Block 0 also records each standalone interpolation of a tool catalog, however many slots render it.
	const catalogs = [
		{ text: toolInventory, identity: { id: "tool-inventory", kind: "tool-inventory", label: "tool descriptions" } },
		{
			text: toolCommandDocs,
			identity: { id: "tool-commands", kind: "tool-commands", label: "tool command catalog" },
		},
	] as const satisfies readonly { text: string; identity: SourceIdentity }[];
	const trackedCatalogs = catalogs.filter(
		(catalog, index) => catalog.text && catalogs.findIndex(other => other.text === catalog.text) === index,
	);
	const block0Items = [...sourceItems, ...trackedCatalogs.map(catalog => catalog.text)];
	const block0Identities = [...sourceIdentities, ...trackedCatalogs.map(catalog => catalog.identity)];
	const selectedTemplate = resolvedCustomPrompt
		? customSystemPromptTemplate
		: (resolvedSystemPromptTemplate ?? systemPromptTemplate);
	const environment = getEnvironmentInfo();
	const data = {
		systemPromptCustomization: effectiveSystemPromptCustomization,
		customPrompt: resolvedCustomPrompt,
		appendPrompt: resolvedAppendPrompt ?? "",
		tools: [...new Set([...toolNames, ...mountedCommands.map(mounted => mounted.name)])],
		toolInfo,
		toolInventory,
		inlineToolDescriptors,
		toolListMode,
		toolRefs,
		environment,
		contextFiles: promptContextFiles,
		agentsMdSearch: { files: agentsMdFiles },
		workspaceTree,
		hasSkillUriAccess,
		internalUrls: InternalUrlRouter.instance().describe(schemeHost),
		internalUrlReference: InternalUrlRouter.instance().reference(),
		skills: filteredSkills,
		rules: rules ?? [],
		alwaysApplyRules: injectedAlwaysApplyRules,
		cwd: promptCwd,
		additionalWorkspaceRoots: additionalWorkspaceRoots.filter(d => path.resolve(d) !== path.resolve(resolvedCwd)),
		model: includeModelInPrompt ? (model ?? "") : "",
		// An explicit eager-tasks mode lifts balanced/restrained wording to eager; gated has its own eager-tasks text.
		delegationTier: eagerTasks && delegationBias !== "gated" ? "eager" : delegationBias,
		personality: personalityBlock,
		interactiveChrome,
		intentTracing: !!intentField,
		intentField: intentField ?? "",
		intentGuidance: $env.PI_INTENT_PROMPT || intentGuidance || "",
		eagerTasks,
		eagerTasksAlways,
		taskBatch,
		scoutAvailable,
		taskIrcEnabled,
		secretsEnabled,
		resultShaping,
		browserEnabled: evalPreludes.some(prelude => prelude.name === "browser"),
		computerEnabled: evalPreludes.some(prelude => prelude.name === "computer"),
		includeWorkspaceTree,
		renderMermaid,
		renderSvg,
		renderEmbeds,
		autoGraph,
		reactions,
		mountedCommands,
		hasDynamicToolCommands: mountedCommands.some(mounted => mounted.dynamic === true),
		toolCommandDocs,
		autoQaEnabled,
		// The guidance pastes it into shell commands: always single-quoted, so no path character splits or expands it.
		ovnfs: ovnfs && quotePosixArgument(ovnfs),
		subagent,
	};
	let rendered: prompt.TrackedRender;
	try {
		// A user-authored template renders missing values as nothing; bundled ones are strict.
		rendered = prompt.renderTracked(selectedTemplate, data, block0Items, {
			lenient: !resolvedCustomPrompt && resolvedSystemPromptTemplate !== undefined,
			name: templateFile,
		});
	} catch (error) {
		if (resolvedSystemPromptTemplate === undefined) throw error;
		if (options.systemPromptTemplate !== undefined) {
			throw new Error(`Invalid system prompt template: ${String(error)}`, { cause: error });
		}
		logger.warn("Ignoring invalid system prompt template file; using the bundled prompt", {
			path: templateFile,
			error: String(error),
		});
		resolvedSystemPromptTemplate = undefined;
		rendered = prompt.renderTracked(systemPromptTemplate, data, block0Items);
	}
	const systemPrompt = [rendered.text];
	const sources: SystemPromptSource[] = [];
	let spanCount = 0;
	const addSpan = (identity: Omit<SourceIdentity, "id">, block: number, start: number, end: number) => {
		sources.push({ ...identity, id: `${identity.kind}-${spanCount++}`, block, start, end });
	};
	// Labels the first occurrence of `part` at or after `from`, and the files `@`-imported into it.
	const addPartSpans = (part: AppendPromptPart, block: number, text: string, from: number): number => {
		const trimmed = part.text.trim();
		const start = trimmed ? text.indexOf(trimmed, from) : -1;
		if (start < 0) return from;
		const end = start + trimmed.length;
		addSpan({ kind: part.kind, label: part.label, path: part.path }, block, start, end);
		const origin = start - (part.text.length - part.text.trimStart().length);
		for (const range of part.imports ?? []) {
			const importStart = Math.max(start, origin + range.start);
			const importEnd = Math.min(end, origin + range.end);
			if (importStart < importEnd) {
				addSpan({ kind: "at-import", label: range.path, path: range.path }, block, importStart, importEnd);
			}
		}
		return end;
	};

	// Each block's whole-block root goes in first: the sort keeps it ahead of a tracked source spanning the same
	// range, so that source, the later one, labels the text.
	if (resolvedCustomPrompt) {
		addSpan({ kind: "base", label: "omp custom system prompt template" }, 0, 0, rendered.text.length);
	} else if (resolvedSystemPromptTemplate !== undefined) {
		addSpan(
			{ kind: "template", label: templateFile ?? "system prompt template", path: templateFile },
			0,
			0,
			rendered.text.length,
		);
	} else {
		addSpan({ kind: "base", label: "omp system prompt" }, 0, 0, rendered.text.length);
	}
	sources.push(...trackedSources(rendered, 0, block0Identities));
	if (resolvedCustomPrompt) {
		// The resolved input's own source: a `customPrompt` path read here carries its file too.
		const resolvedSource = customPromptInput?.source;
		addPartSpans(
			{
				text: resolvedCustomPrompt,
				kind: "custom-prompt",
				label: resolvedSource?.path ?? "custom system prompt",
				path: resolvedSource?.path,
				imports: resolvedSource?.imports,
			},
			0,
			rendered.text,
			0,
		);
	}
	for (const prelude of evalPreludes) {
		const guidance = prelude.guidance?.trim();
		if (!guidance) continue;
		addSpan({ kind: "eval-prelude", label: prelude.name }, systemPrompt.length, 0, guidance.length);
		systemPrompt.push(guidance);
	}
	// Working-directory content (context files with their paths, workspace
	// tree/roots, active repo) and session append text form one trailing
	// `<project-context>` block after every static block, so sessions in
	// different directories share the static prefix and the Anthropic head
	// cache breakpoint lands right before this block.
	const project = prompt.doc(projectPromptTemplate, { ...data, activeRepoContext: activeRepoContextPrompt });
	if (resolvedAppendPrompt) project.block("append").append(resolvedAppendPrompt);
	const projectPrompt = trimTracked(prompt.renderDocumentTracked(project, sourceItems));
	if (projectPrompt.text) {
		const block = systemPrompt.length;
		addSpan({ kind: "project-context", label: "omp project context" }, block, 0, projectPrompt.text.length);
		sources.push(...trackedSources(projectPrompt, block, sourceIdentities));
		// The append slot closes the block; its parts were placed verbatim, in order.
		let cursor = resolvedAppendPrompt ? projectPrompt.text.lastIndexOf(resolvedAppendPrompt.trim()) : -1;
		if (cursor >= 0) {
			for (const part of appendPromptParts) cursor = addPartSpans(part, block, projectPrompt.text, cursor);
		}
		systemPrompt.push(projectPrompt.text);
	}
	sources.sort((a, b) => a.block - b.block || a.start - b.start || b.end - a.end);

	// Claim delivery only when the rendered block 0 actually carries the tool-command
	// catalog, so a template that references {{toolCommandDocs}} keeps mount-notice
	// dedupe while one that omits it stays honest.
	const toolCommandCatalogNames =
		!resolvedCustomPrompt && toolCommandDocs.length > 0 && rendered.text.includes(toolCommandDocs)
			? mountedCommands.map(mounted => mounted.name)
			: undefined;
	const toolCatalog =
		catalogTools && !resolvedCustomPrompt && toolInventory.length > 0 && rendered.text.includes(toolInventory)
			? { text: toolInventory, tools: catalogTools }
			: undefined;
	return {
		systemPrompt,
		toolCommandCatalogNames,
		toolCatalog,
		sources: { blocks: systemPrompt.slice(), sources },
	};
}
