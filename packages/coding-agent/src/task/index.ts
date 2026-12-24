/**
 * Task tool - Delegate tasks to specialized agents.
 *
 * Discovers agent definitions from:
 *   - Bundled agents (shipped with omp-coding-agent)
 *   - ~/.omp/agent/agents/*.md (user-level)
 *   - .omp/agents/*.md (project-level)
 *
 * Supports:
 *   - Single agent spawn per call (parallelism = parallel task calls)
 *   - Batch spawning + shared context per call when `task.batch` is enabled
 *   - Background execution through AsyncJobManager for nonblocking agents
 *   - Progress tracking via JSON events
 *   - Session artifacts for debugging
 */
import { subprocessToolRegistry } from "./subprocess-tool-registry";
import { isTaskToolDetails } from "./task-details";
import * as path from "node:path";
import type {
	AgentTool,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolSpeculationPolicy,
} from "@oh-my-pi/pi-agent-core";
import type { Usage } from "@oh-my-pi/pi-ai";
import { $env, isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "..";
import type { EffectiveExtensionRoots } from "../capability/types";
import { normalizeModelPatternList, resolveEffectiveAgentModelSelection } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import taskDescriptionTemplate from "../prompts/tools/task.md" with { type: "text" };
import taskAsyncContractTemplate from "../prompts/tools/task-async-contract.md" with { type: "text" };
import taskCoordinationAdvisoryTemplate from "../prompts/tools/task-coordination-advisory.md" with { type: "text" };
import taskFollowUpTemplate from "../prompts/tools/task-follow-up.md" with { type: "text" };
import taskSpawnFeedbackTemplate from "../prompts/tools/task-spawn-feedback.md" with { type: "text" };
import taskSpecializationAdvisoryTemplate from "../prompts/tools/task-specialization-advisory.md" with { type: "text" };
import { AgentRegistry, agentTranscriptStorage, isResumable } from "../registry/agent-registry";
import { truncateForPrompt } from "../tools/approval";
import { normalizeToolName } from "../tools/builtin-names";
import { hasWaitTool } from "../tools/wait";
import { IrcBus } from "../irc/bus";
import { isSessionIrcEnabled } from "../irc/messaging";
import { isReadOnlyAgent } from "./read-only-policy";
import { formatTaskResultSummary } from "./result-summary";
import { isScoutSpawnable, resolveSpawnPolicy } from "./spawn-policy";
import { type AgentDefinition, canSpawnAtDepth, getTaskSchema, type TaskToolSchemaInstance } from "./types";
import type { AgentProgress, SingleResult, TaskItem, TaskParams, TaskToolDetails } from "./task-details";
import { AsyncJobError, type AsyncJobManagerApi } from "../async";
import { cancelAgentRegistration } from "../async/job-control";
import { AGENT_KILL_LABEL } from "../session/messages";
import { callerTranscriptStorage, hasResolvableTranscript } from "../internal-urls/registry-helpers";
import { type DiscoveryResult, discoverAgents, getAgentDiscoverySources } from "./discovery";
import {
	createEvalCustomTools,
	describeEvalTools,
	evalToolsEnabled,
	listEvalTools,
	resolveChildBuiltinToolNames,
	splitRequestedTools,
} from "./eval-tools";
import { getPerCallModelAdvertisement, type PerCallModelAdvertisement } from "./model-approval";
import { generateTaskName } from "./name-generator";
import { AgentOutputManager } from "./output-manager";
import { mapWithConcurrencyLimitAllSettled, Semaphore } from "./parallel";
import { renderStepsBrief } from "./steps";
import { repairTaskParams } from "./repair-args";
import {
	invalidModelSelectorReason,
	normalizeModelSelector,
	renderSubagentUserPrompt,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "./structured-subagent";
import { type SpawnPermit, SpawnRun } from "./spawn-run";
import { type TaskLauncher, TaskLaunchSession } from "./speculative-launch";
import type { TextTap } from "../job-widgets/text-tap";
import { MEMORY_OFF_SETTINGS, type SubagentToolResult, type WakeJobUpdate } from "./executor";
import { appendToolResult, createTaskWidgetInputs } from "./widget-inputs";
import {
	cfgTaskAgentModelOverrides,
	cfgTaskBatch,
	cfgTaskDisabledAgents,
	cfgTaskEnableEffort,
	cfgTaskIsolationApply,
	cfgTaskIsolationEnabled,
	cfgTaskMaxConcurrency,
	cfgTaskMaxRecursionDepth,
	cfgTaskMaxRuntimeMs,
	cfgTaskSpeculativeLaunch,
	cfgTaskSteps,
	cfgTaskStructured,
	perCallModelEnabled,
} from "./settings";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { TASK_EFFORTS, type TaskEffort } from "../thinking/levels";

function createUsageTotals(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function appendTaskNotices(
	result: AgentToolResult<TaskToolDetails>,
	notices: readonly string[],
): AgentToolResult<TaskToolDetails> {
	if (notices.length === 0) return result;
	const noticeText = notices.join("\n");
	let appended = false;
	const content = result.content.map(part => {
		if (!appended && part.type === "text" && typeof part.text === "string") {
			appended = true;
			return { ...part, text: `${part.text}\n\n${noticeText}` };
		}
		return part;
	});
	if (!appended) content.push({ type: "text", text: noticeText });
	return { ...result, content };
}

function addUsageTotals(target: Usage, usage: Partial<Usage>): void {
	const input = usage.input ?? 0;
	const output = usage.output ?? 0;
	const cacheRead = usage.cacheRead ?? 0;
	const cacheWrite = usage.cacheWrite ?? 0;
	const totalTokens = usage.totalTokens ?? input + output + cacheRead + cacheWrite;
	const cost =
		usage.cost ??
		({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		} satisfies Usage["cost"]);

	target.input += input;
	target.output += output;
	target.cacheRead += cacheRead;
	target.cacheWrite += cacheWrite;
	target.totalTokens += totalTokens;
	target.cost.input += cost.input;
	target.cost.output += cost.output;
	target.cost.cacheRead += cost.cacheRead;
	target.cost.cacheWrite += cost.cacheWrite;
	target.cost.total += cost.total;
}

// Re-export types and utilities
export { loadBundledAgents as BUNDLED_AGENTS } from "./agents";
export { discoverCommands, expandCommand, getCommand } from "./commands";
export { discoverAgents, getAgent } from "./discovery";
export { AgentOutputManager } from "./output-manager";
export * from "./read-only-policy";
export type { AgentDefinition, SubagentEventPayload, SubagentLifecyclePayload, SubagentProgressPayload } from "./types";
export type { AgentProgress, SingleResult, TaskParams, TaskToolDetails } from "./task-details";
export * from "./result-summary";
export {
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
	taskSchema,
} from "./types";

interface TaskDescriptionOptions {
	agents: AgentDefinition[];
	sessionAgents: readonly AgentDefinition[];
	isolationEnabled: boolean;
	applyIsolatedChanges: boolean;
	disabledAgents: string[];
	batchEnabled: boolean;
	effortEnabled: boolean;
	perCallModelEnabled: boolean;
	perCallModelAdvertisement?: PerCallModelAdvertisement;
	evalToolsEnabled: boolean;
	structured: boolean;
	steps: boolean;
	ircEnabled: boolean;
	asyncGuidance: string;
	parentSpawns: string;
	strictSchemaDefault: boolean;
	/** Resolves `task.agentModelOverrides` and role aliases so each agent names the model it runs on. */
	settings: Settings;
}

/** Render the tool description from a cached agent list and current settings. */
function renderDescription(options: TaskDescriptionOptions): string {
	const spawnPolicy = resolveSpawnPolicy(options.parentSpawns);
	const spawningDisabled = !spawnPolicy.enabled;
	const agents = [...options.agents, ...options.sessionAgents];
	let filteredAgents =
		options.disabledAgents.length > 0 ? agents.filter(agent => !options.disabledAgents.includes(agent.name)) : agents;
	if (spawningDisabled) {
		filteredAgents = [];
	} else if (spawnPolicy.allowedAgents !== null) {
		const allowed = new Set(spawnPolicy.allowedAgents);
		filteredAgents = filteredAgents.filter(agent => allowed.has(agent.name));
	}
	const overrides = cfgTaskAgentModelOverrides.get(options.settings);
	const renderedAgents = filteredAgents.map(agent => {
		const configured = configuredAgentModels(
			agent,
			Object.hasOwn(overrides, agent.name) ? overrides[agent.name] : undefined,
			options.settings,
		);
		return {
			name: agent.name,
			description: agent.description,
			...configured,
			// A user-tagged model the spawn still dispatches: it runs or the spawn fails, never the caller's model.
			pinned:
				options.sessionAgents.includes(agent) &&
				configured.models?.length === 1 &&
				configured.models[0] === agent.model?.[0],
			readOnly: isReadOnlyAgent(agent),
			// Declared grant so the spawner routes on capability (e.g. no shell); unset = full toolset.
			// `yield` is internal plumbing, never a capability the spawner routes on.
			tools: agent.tools?.filter(tool => tool !== "yield"),
			blocking: agent.blocking === true,
			// Marked only while `task.structured` is off; with it on, every agent's result is structured.
			structured: !options.structured && agent.structured === true,
		};
	});
	const scoutAvailable = isScoutSpawnable(options.disabledAgents, options.parentSpawns);
	return prompt.render(taskDescriptionTemplate, {
		agents: renderedAgents,
		scoutAvailable,
		spawningDisabled,
		defaultAgent: spawnPolicy.defaultAgent,
		isolationEnabled: options.isolationEnabled,
		applyIsolatedChanges: options.applyIsolatedChanges,
		batchEnabled: options.batchEnabled,
		effortEnabled: options.effortEnabled,
		perCallModelEnabled: options.perCallModelEnabled,
		perCallModelAdvertisement: options.perCallModelAdvertisement,
		evalToolsEnabled: options.evalToolsEnabled,
		structured: options.structured,
		steps: options.steps,
		hasBlockingAgents: renderedAgents.some(agent => agent.blocking),
		hasStructuredAgents: renderedAgents.some(agent => agent.structured),
		hasModelMentions: options.sessionAgents.length > 0,
		ircEnabled: options.ircEnabled,
		asyncGuidance: options.asyncGuidance,
		strictSchemaDefault: options.strictSchemaDefault,
	});
}

/**
 * The model candidates an agent's override or frontmatter configures, in the order the spawn
 * tries them, with role aliases expanded (`@slow` names models, not the role's usual one).
 * `modelRole` is set only when the whole selector is one role alias. Static config only, so
 * the description stays prompt-cache stable; which candidate is available is decided at spawn.
 * Empty when the agent follows the caller's model.
 */
function configuredAgentModels(
	agent: AgentDefinition,
	override: string | string[] | undefined,
	settings: Settings,
): { models?: string[]; modelRole?: string } {
	const { source, patterns } = resolveEffectiveAgentModelSelection({
		settingsOverride: override,
		agentModel: agent.model,
		settings,
	});
	if (source === undefined || patterns.length === 0) return {};
	const selectors = normalizeModelPatternList(source);
	const [selector] = selectors;
	const isRole = selectors.length === 1 && selector.startsWith("@") && selector !== patterns[0];
	return isRole ? { models: patterns, modelRole: selector } : { models: patterns };
}
/**
 * Append the spawn advisory to a result's first text part (or as a new part). Returns a fresh result
 * rather than mutating the caller's: an in-place edit on a shared/cached AgentToolResult would be a hidden trap.
 */
function appendAdvisory(
	result: AgentToolResult<TaskToolDetails>,
	advisory: string | undefined,
): AgentToolResult<TaskToolDetails> {
	if (!advisory) return result;
	let appended = false;
	const content = result.content.map(part => {
		if (!appended && part.type === "text" && typeof part.text === "string") {
			appended = true;
			return { ...part, text: `${part.text}\n\n${advisory}` };
		}
		return part;
	});
	if (!appended) content.push({ type: "text", text: advisory });
	return { ...result, content };
}

function createTaskModeError(text: string): AgentToolResult<TaskToolDetails> {
	return {
		content: [{ type: "text", text }],
		isError: true,
		details: { projectAgentsDir: null, results: [], totalDurationMs: 0 },
	};
}

/**
 * Reject legacy fields and shape/configuration combinations the current tool
 * cannot accept. `outputSchema` is a first-class per-spawn field; stale
 * `schema` remains an eval-only alias and is rejected.
 */
function validateShapeParams(batchEnabled: boolean, params: TaskParams): string | undefined {
	if (Object.hasOwn(params, "schema")) {
		return "The task tool uses `outputSchema`; rename the stale `schema` field.";
	}
	if (batchEnabled && params.tasks !== undefined && Object.hasOwn(params, "agent")) {
		return "Top-level `agent` is not part of the batch shape. Set `tasks[].agent` instead.";
	}
	if (batchEnabled && params.tasks !== undefined && params.model !== undefined) {
		return "Top-level `model` is not part of the batch shape. Set `tasks[].model` instead.";
	}
	if (!batchEnabled) {
		const disallowed = (["tasks", "context"] as const).filter(field => params[field] !== undefined);
		if (disallowed.length > 0) {
			return `task.batch is disabled, so the task tool does not accept ${disallowed.map(f => `\`${f}\``).join(" or ")}. Spawn one agent per call with \`task\`, or enable the task.batch setting.`;
		}
	}
	return undefined;
}

/**
 * Validate the spawn parameter contract against the wire shapes. With
 * `task.batch` the model-facing shape is `{ context, tasks[] }` — `tasks`
 * non-empty with one task source per item and unique names, `context`
 * non-empty, no top-level `task` or `steps` alongside. The flat `{ agent?, ...item }`
 * form stays accepted at runtime under either setting (internal callers, stale
 * transcripts). Missing `agent` values resolve against the session spawn
 * policy later, in `spawnParamsFor`. Returns a problem description, or
 * undefined when valid.
 */

/** Reject an out-of-range `effort` selector on internal/stale-transcript calls that bypass the wire schema. */
function validateEffort(effort: TaskEffort | undefined, label: string): string | undefined {
	if (effort === undefined || TASK_EFFORTS.includes(effort)) return undefined;
	return `${label} has an invalid \`effort\` value ${JSON.stringify(effort)}. Use "lo", "med", or "hi".`;
}

/** Reject an unknown `wake` policy on internal/stale-transcript calls that bypass the wire schema. */
function validateWake(wake: TaskParams["wake"], label: string): string | undefined {
	if (wake === undefined || wake === "each" || wake === "all") return undefined;
	return `${label} has an invalid \`wake\` value ${JSON.stringify(wake)}. Use "each" or "all".`;
}

/** Reject a non-array `tools`, or non-string entries, on calls that bypass the wire schema (lenient validation). */
function validateTools(tools: unknown, label: string): string | undefined {
	if (tools === undefined) return undefined;
	if (Array.isArray(tools) && tools.every(name => typeof name === "string")) return undefined;
	return `${label} has an invalid \`tools\` value. Use an array of tool-name strings.`;
}

/**
 * Check a spawn's work: a non-empty `task`, or non-empty `steps`. The wire schema
 * advertises only the one `task.steps` selects, which names the missing field;
 * internal callers and stale transcripts may send either.
 */
function validateTaskInput(item: TaskItem | undefined, label: string, stepsEnabled: boolean): string | undefined {
	if (item?.task !== undefined && item.steps !== undefined) {
		return `${label} takes \`task\` or \`steps\`, not both.`;
	}
	if (item?.steps !== undefined) {
		const { steps } = item;
		const valid =
			Array.isArray(steps) &&
			steps.length > 0 &&
			steps.every(step => typeof step === "string" && step.trim() !== "");
		return valid
			? undefined
			: `${label} has invalid \`steps\`: provide a non-empty list of non-empty instructions, one per stage.`;
	}
	if (typeof item?.task === "string" && item.task.trim() !== "") return undefined;
	if (stepsEnabled && item?.task === undefined) {
		return label === "The call"
			? "Missing `steps`. Provide the agent's ordered stages, one instruction each."
			: `${label} is missing \`steps\`. Every task needs its ordered stages, one instruction each.`;
	}
	return label === "The call"
		? "Missing `task`. Provide complete, self-contained instructions for the agent."
		: `${label} is missing \`task\`. Every task needs complete, self-contained instructions.`;
}

function validateSpawnParams(
	params: TaskParams,
	batchEnabled: boolean,
	stepsEnabled: boolean,
	settings: Settings,
): string | undefined {
	const tasks = params.tasks;
	if (batchEnabled && tasks !== undefined) {
		if (typeof tasks === "string") {
			return '`tasks` must be an array of task items, not a JSON string. Pass a real JSON array, e.g. [{"task":"instructions","solutionSpace":"Open-ended"}].';
		}
		if (!Array.isArray(tasks) || tasks.length === 0) {
			return `Missing \`tasks\`. Provide at least one task item with \`${stepsEnabled ? "steps" : "task"}\`.`;
		}
		if (params.task !== undefined || params.steps !== undefined) {
			return "Top-level `task` or `steps` is not part of the batch shape. Put the work in `tasks[]` items.";
		}
		for (let i = 0; i < tasks.length; i++) {
			const item = tasks[i];
			const label = `Task ${i + 1}${item?.name ? ` (\`${item.name}\`)` : ""}`;
			const inputError = validateTaskInput(item, label, stepsEnabled);
			if (inputError) return inputError;
			const effortError = validateEffort(item.effort, label);
			if (effortError) return effortError;
			const modelError = validateModel(item, label, settings);
			if (modelError) return modelError;
			const wakeError = validateWake(item.wake, label);
			if (wakeError) return wakeError;
			const toolsError = validateTools(item.tools, label);
			if (toolsError) return toolsError;
		}
		const seen = new Map<string, string>();
		for (const item of tasks) {
			const name = item.name?.trim();
			if (!name) continue;
			const key = name.toLowerCase();
			const existing = seen.get(key);
			if (existing !== undefined) {
				return `Duplicate task name ${existing === name ? `\`${name}\`` : `\`${existing}\` / \`${name}\``}. Provided names must be unique within a call (case-insensitive).`;
			}
			seen.set(key, name);
		}
		if (typeof params.context !== "string" || params.context.trim() === "") {
			return "Missing `context`. Provide the shared background for this batch — goal, constraints, and any contract the tasks share.";
		}
		return validateWake(params.wake, "The call");
	}
	if (batchEnabled && params.task === undefined && params.steps === undefined) {
		return "Missing `tasks`. Provide a `tasks` array (one subagent per item) with a shared `context`.";
	}
	return (
		validateTaskInput(params, "The call", stepsEnabled) ??
		validateEffort(params.effort, "The call") ??
		validateTools(params.tools, "The call") ??
		validateModel(params, "The call", settings)
	);
}

function validateModel(item: TaskItem | TaskParams, label: string, settings: Settings): string | undefined {
	return invalidModelSelectorReason(item.model, label, { settings, invocationKind: "task" });
}

function spawnModelFields(params: TaskParams): Pick<StructuredSubagentRequest, "perCallModel"> {
	// `validateModel` rejected anything but one string before dispatch.
	return typeof params.model === "string" ? { perCallModel: params.model } : {};
}

/**
 * Normalize a validated call into its spawn list: the `tasks[]` batch when
 * provided, otherwise the single top-level spawn. The flat form's `isolated`
 * flag is only materialized when the caller sent one — `#runSpawn`
 * distinguishes an absent key from an explicit value.
 */
function resolveSpawnItems(params: TaskParams): TaskItem[] {
	if (Array.isArray(params.tasks) && params.tasks.length > 0) {
		return params.tasks.map(source => ({ ...source }));
	}
	const item: TaskItem = { name: params.name, agent: params.agent, task: params.task };
	if (params.steps !== undefined) item.steps = params.steps;
	if ("solutionSpace" in params) item.solutionSpace = params.solutionSpace;
	if ("outputSchema" in params) item.outputSchema = params.outputSchema;
	if ("schemaMode" in params) item.schemaMode = params.schemaMode;
	if ("tools" in params) item.tools = params.tools;
	if ("effort" in params) item.effort = params.effort;
	if ("isolated" in params) item.isolated = params.isolated;
	if ("model" in params) item.model = params.model;
	return [item];
}

/**
 * Per-spawn params handed to the executor path: top-level call fields with the
 * item's identity substituted in. Each spawn's `agent` resolves here —
 * the item's own value, else `defaultAgent` from the session spawn policy.
 * `tasks` never leaks into a spawn; the shared `context` rides along
 * unchanged. Keys are only materialized when present — `#runSpawn`
 * distinguishes an absent `isolated` from an explicit one. The item's
 * `isolated` (batch form) wins over the top-level flag (flat form).
 */
function spawnParamsFor(params: TaskParams, item: TaskItem, defaultAgent: string): TaskParams {
	const spawn: TaskParams = { agent: item.agent?.trim() || defaultAgent };
	if (item.name !== undefined) spawn.name = item.name;
	if (item.task !== undefined) spawn.task = item.task;
	if (item.steps !== undefined) spawn.steps = item.steps;
	if (item.solutionSpace !== undefined) spawn.solutionSpace = item.solutionSpace;
	if (params.context !== undefined) spawn.context = params.context;
	if ("outputSchema" in item) spawn.outputSchema = item.outputSchema;
	if ("schemaMode" in item) spawn.schemaMode = item.schemaMode;
	if ("tools" in item) spawn.tools = item.tools;
	if ("effort" in item) spawn.effort = item.effort;
	if ("model" in item) spawn.model = item.model;
	if (item.isolated !== undefined) {
		spawn.isolated = item.isolated;
	} else if ("isolated" in params) {
		spawn.isolated = params.isolated;
	}
	return spawn;
}

/** A validated call's spawn list: its items and the per-spawn params each run receives. */
interface SpawnPlan {
	params: TaskParams;
	items: TaskItem[];
	spawns: TaskParams[];
}

/** A present but blank `model` (see {@link normalizeModelSelector}): "use the agent's routing", not a selector. */
function isEmptyModelPlaceholder(model: unknown): boolean {
	return model !== undefined && normalizeModelSelector(model) === undefined;
}

/**
 * Drop empty `model` placeholders from the call and its batch items so they
 * route like an omitted model. Copy-on-write: the submitted arguments are
 * never mutated, and the same reference is returned when nothing changed.
 */
function normalizeTaskModelPlaceholders(params: TaskParams): TaskParams {
	const originalTasks = params.tasks;
	let normalizedTasks: TaskItem[] | undefined;
	if (Array.isArray(originalTasks)) {
		for (let i = 0; i < originalTasks.length; i++) {
			const item = originalTasks[i];
			if (!isRecord(item) || !isEmptyModelPlaceholder(item.model)) continue;
			normalizedTasks ??= originalTasks.slice();
			const copy = { ...item };
			delete copy.model;
			normalizedTasks[i] = copy;
		}
	}
	const emptyRootModel = isEmptyModelPlaceholder(params.model);
	if (!emptyRootModel && !normalizedTasks) return params;
	const copy = { ...params };
	if (emptyRootModel) delete copy.model;
	if (normalizedTasks) copy.tasks = normalizedTasks;
	return copy;
}

/**
 * Repair, validate, and normalize a call into its spawns. Returns the
 * validation error the call reports instead when the shape is rejected. Shared
 * by dispatch and the speculative launcher so both derive identical spawns.
 */
function planSpawns(
	rawParams: unknown,
	batchEnabled: boolean,
	stepsEnabled: boolean,
	defaultAgent: string,
	settings: Settings,
): SpawnPlan | string {
	const params = normalizeTaskModelPlaceholders(repairTaskParams(rawParams as TaskParams));
	const error =
		validateShapeParams(batchEnabled, params) ?? validateSpawnParams(params, batchEnabled, stepsEnabled, settings);
	if (error) return error;
	const items = resolveSpawnItems(params);
	return { params, items, spawns: items.map(item => spawnParamsFor(params, item, defaultAgent)) };
}

/**
 * One sync-executed spawn: its item, position in the original call, (for mixed
 * calls) a pre-claimed agent id, and a run already started speculatively.
 */
interface SyncSpawnRef {
	item: TaskItem;
	index: number;
	run?: SpawnRun;
	preAllocatedId?: string;
}

/** Merged view of a sync spawn set's payloads: joined text plus flattened results/usage/paths. */
interface MergedSyncPayloads {
	contentParts: string[];
	results: SingleResult[];
	usage?: Usage;
	outputPaths?: string[];
	projectAgentsDir: string | null;
	/** Some spawn returned an error result. */
	isError: boolean;
}

/**
 * Merge per-spawn sync payloads into one result view. `index` is each spawn's
 * position in the original call so batch rows keep stable ordering; a missing
 * payload (cancelled before start) becomes an explanatory content line. An
 * error payload from any spawn makes the merged view an error too, the way a
 * one-spawn call returns that payload as is.
 */
function mergeSyncPayloads(
	spawns: SyncSpawnRef[],
	payloads: (AgentToolResult<TaskToolDetails> | undefined)[],
): MergedSyncPayloads {
	const results: SingleResult[] = [];
	const contentParts: string[] = [];
	const outputPaths: string[] = [];
	const usageTotals = createUsageTotals();
	let hasUsage = false;
	let projectAgentsDir: string | null = null;
	let isError = false;
	for (let position = 0; position < spawns.length; position++) {
		const payload = payloads[position];
		const { item, index } = spawns[position];
		if (!payload) {
			contentParts.push(`Task ${item.name?.trim() || `#${index + 1}`}: cancelled before start.`);
			continue;
		}
		isError ||= payload.isError === true;
		projectAgentsDir ??= payload.details?.projectAgentsDir ?? null;
		const text = payload.content.find(part => part.type === "text")?.text;
		if (text) contentParts.push(text);
		for (const result of payload.details?.results ?? []) {
			results.push({ ...result, index });
			if (result.usage) {
				addUsageTotals(usageTotals, result.usage);
				hasUsage = true;
			}
			if (result.outputPath) outputPaths.push(result.outputPath);
		}
	}
	return {
		contentParts,
		results,
		usage: hasUsage ? usageTotals : undefined,
		outputPaths: outputPaths.length > 0 ? outputPaths : undefined,
		projectAgentsDir,
		isError,
	};
}

/** Generic worker agent types; several in one call usually means a more specific type exists. */
const GENERIC_SPAWN_AGENTS: ReadonlySet<string> = new Set(["task", "sonic"]);

/**
 * Advisory — never a rejection — nudging the spawner toward tailored
 * specific agent types when one call resolves ≥2 items to a generic
 * `task`/`sonic` worker and the spawner still holds spawn capacity
 * (DepthCapacity: it currently has the `task` tool). `agentNames` are the
 * per-item resolved agent types. Returns undefined when no nudge applies.
 */
export function buildSpecializationAdvisory(
	agentNames: string[],
	depthCapacity: boolean,
	scoutAvailable = true,
): string | undefined {
	if (!depthCapacity) return undefined;
	const generics = agentNames.filter(name => GENERIC_SPAWN_AGENTS.has(name));
	if (generics.length < 2) return undefined;
	return prompt
		.render(taskSpecializationAdvisoryTemplate, {
			count: generics.length,
			agents: [...new Set(generics)].map(name => `\`${name}\``).join(", "),
			scoutAvailable,
		})
		.trim();
}

/**
 * Suggestion — never a rejection — nudging the spawner to coordinate via the
 * peer messages when one call creates ≥2 live siblings and it still holds spawn
 * capacity. Returns undefined when there is nothing to coordinate or peer
 * messaging is unavailable.
 */
export function buildCoordinationAdvisory(
	items: TaskItem[],
	depthCapacity: boolean,
	ircEnabled: boolean,
): string | undefined {
	if (!depthCapacity || !ircEnabled || items.length < 2) return undefined;
	return prompt.render(taskCoordinationAdvisoryTemplate, { count: items.length }).trim();
}

/**
 * Compose the non-blocking advisory appended to a `task` result: the
 * specialization nudge (from the per-item resolved agent types), plus — only
 * when some spawns keep running after this call (`willRunAsync`) — the
 * coordination suggestion over those still-live spawns (`items`). Coordination
 * is gated on async because a sync spawn has already finished by the time the
 * call returns, so a "coordinate while they run" hint would misfire. Returns
 * undefined when neither applies.
 */
export function composeSpawnAdvisory(args: {
	agents: string[];
	items: TaskItem[];
	depthCapacity: boolean;
	ircEnabled: boolean;
	willRunAsync: boolean;
	scoutAvailable?: boolean;
}): string | undefined {
	return (
		[
			buildSpecializationAdvisory(args.agents, args.depthCapacity, args.scoutAvailable),
			args.willRunAsync ? buildCoordinationAdvisory(args.items, args.depthCapacity, args.ircEnabled) : undefined,
		]
			.filter(Boolean)
			.join("\n\n") || undefined
	);
}

/** Sentinel for async jobs whose subagent finished with a failing result; progress is already updated. */
class TaskJobError extends AsyncJobError {}

/**
 * Process-level create-time discovery memo and published reload snapshots,
 * keyed by resolved cwd, effective extension roots and discovery providers.
 *
 * Startup can begin the scan before a ToolSession exists. `TaskTool.create`
 * looks up the session's current identity so it shares that work only if the
 * scope and settings still match. Explicit reloads replace only the matching
 * snapshot; execution-time discovery stays fresh.
 * The memo tracks the live `discoverAgents` binding, so a test spy invalidates
 * both caches automatically.
 */
const discoveryMemo = new Map<string, Promise<DiscoveryResult>>();
const discoverySnapshots = new Map<string, AgentDefinition[]>();
let discoveryMemoFn: typeof discoverAgents | undefined;

function discoveryCacheKey(
	cwd: string,
	extensionRoots?: EffectiveExtensionRoots,
	sources = getAgentDiscoverySources(),
): string {
	return `${path.resolve(cwd)}\0${sources}\0${JSON.stringify(extensionRoots ?? null)}`;
}

function discoverAgentsForCreate(
	cwd: string,
	extensionRoots?: EffectiveExtensionRoots,
	refresh = false,
): Promise<DiscoveryResult> {
	const fn = discoverAgents;
	if (discoveryMemoFn !== fn) {
		discoveryMemoFn = fn;
		discoveryMemo.clear();
		discoverySnapshots.clear();
	}
	const sources = getAgentDiscoverySources();
	const key = discoveryCacheKey(cwd, extensionRoots, sources);
	let pending = refresh ? undefined : discoveryMemo.get(key);
	if (!pending) {
		pending = fn(cwd, undefined, extensionRoots, sources);
		discoveryMemo.set(key, pending);
		pending.catch(() => {
			if (discoveryMemo.get(key) === pending) discoveryMemo.delete(key);
		});
	}
	if (!refresh) return pending;
	return pending.then(result => {
		if (discoveryMemo.get(key) === pending) discoverySnapshots.set(key, result.agents);
		return result;
	});
}

/** Rescan one cwd and publish its definitions to existing and future task tools. */
export async function refreshAgentDiscovery(cwd: string, extensionRoots?: EffectiveExtensionRoots): Promise<void> {
	await discoverAgentsForCreate(cwd, extensionRoots, true);
}

/** A spawn's `assignment`, labelling and displaying the run: its `task`, or every step as one brief. */
function spawnAssignment(item: TaskItem): string {
	return item.steps ? renderStepsBrief(item.steps) : (item.task ?? "").trim();
}

/** Approval lines for a spawn's `steps`, numbered as the child receives them; none without steps. */
function formatApprovalSteps(steps: unknown): string[] {
	if (!Array.isArray(steps)) return [];
	return steps.flatMap((step, index) =>
		typeof step === "string" ? [`Step ${index + 1}:\n${truncateForPrompt(step)}`] : [],
	);
}

/**
 * An async call's `details.async.state` from its async (non-blocking) spawns' latest runs: running until
 * each settles, then failed if any did.
 */
function asyncCallState(
	spawns: readonly { blocking?: boolean }[],
	progress: readonly AgentProgress[],
): "running" | "completed" | "failed" {
	let failed = false;
	for (let index = 0; index < progress.length; index++) {
		if (spawns[index]?.blocking) continue;
		const status = progress[index]?.status;
		if (status === "pending" || status === "running") return "running";
		if (status === "failed" || status === "aborted") failed = true;
	}
	return failed ? "failed" : "completed";
}

// ═══════════════════════════════════════════════════════════════════════════
// Tool Class
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Task tool - Delegate tasks to specialized agents.
 *
 * Each call spawns one subagent — or, with `task.batch`, one per `tasks[]`
 * item. Blocking agents return inline; other spawns use the session’s job manager.
 */
export class TaskTool implements AgentTool<TaskToolSchemaInstance, TaskToolDetails, Theme> {
	readonly name = "task";
	readonly approval = "exec" as const;
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = args as Partial<TaskParams>;
		const lines: string[] = [];
		if (typeof params.agent === "string") {
			lines.push(`Agent: ${truncateForPrompt(params.agent)}`);
		}
		if (typeof params.name === "string" && params.name.trim()) {
			lines.push(`Name: ${truncateForPrompt(params.name)}`);
		}
		if (typeof params.model === "string") {
			lines.push(`Model: ${truncateForPrompt(params.model)}`);
		}
		if (typeof params.task === "string") {
			lines.push(`Task:\n${truncateForPrompt(params.task)}`);
		}
		lines.push(...formatApprovalSteps(params.steps));
		if (typeof params.context === "string" && params.context.trim()) {
			lines.push(`Context:\n${truncateForPrompt(params.context)}`);
		}
		const tasks: unknown[] = Array.isArray(params.tasks) ? params.tasks : [];
		if (tasks.length > 0) {
			const defaultAgent = this.#defaultAgent();
			const effectiveAgent = (item: unknown): string => {
				if (item && typeof item === "object" && "agent" in item) {
					const agent = item.agent;
					if (typeof agent === "string" && agent.trim()) return agent.trim();
				}
				return defaultAgent;
			};
			const agentCounts = new Map<string, number>();
			for (const item of tasks) {
				const agent = effectiveAgent(item);
				agentCounts.set(agent, (agentCounts.get(agent) ?? 0) + 1);
			}
			const agentSummary = [...agentCounts].map(([agent, count]) => `${agent} ×${count}`).join(", ");
			lines.push(`Batch agents: ${truncateForPrompt(agentSummary)}`);

			const firstTask = tasks[0];
			if (firstTask && typeof firstTask === "object") {
				if ("name" in firstTask && typeof firstTask.name === "string" && firstTask.name.trim()) {
					lines.push(`Name: ${truncateForPrompt(firstTask.name)}`);
				}
				lines.push(`Agent: ${truncateForPrompt(effectiveAgent(firstTask))}`);
				if ("task" in firstTask && typeof firstTask.task === "string") {
					lines.push(`Task:\n${truncateForPrompt(firstTask.task)}`);
				}
				if (isRecord(firstTask)) lines.push(...formatApprovalSteps(firstTask.steps));
			}
			for (const [index, item] of tasks.entries()) {
				if (isRecord(item) && typeof item.model === "string") {
					lines.push(`Task ${index + 1} model: ${truncateForPrompt(item.model)}`);
				}
			}
			if (tasks.length > 1) {
				lines.push(`+${tasks.length - 1} more task${tasks.length === 2 ? "" : "s"}`);
			}
		}
		return lines;
	};
	readonly label = "Task";
	readonly summary = "Spawn subagents to complete delegated tasks";
	readonly strict = false;
	readonly loadMode = "essential";
	// Arktype validates model calls against the active wire schema, but the flat
	// single-spawn schema carries `"+": "delete"`: a batch `{ context, tasks[] }`
	// payload has those keys stripped, then can fail on a missing flat-form field.
	// That preempts the tool's own actionable shape checks (`validateShapeParams` /
	// `validateSpawnParams`), which never run. Lenient validation forwards the
	// raw args to `execute()` on any arktype failure so those checks surface the
	// real reason ("enable task.batch, or use the flat `task` shape"). Valid
	// calls still normalize through arktype; `execute()` resolves `agent`
	// defaults independently, so the success path is unchanged.
	readonly lenientArgValidation = true;
	readonly #discoveredAgents: AgentDefinition[];
	readonly #blockedAgent: string | undefined;
	/**
	 * One semaphore per TaskTool instance (i.e. per session): bounds concurrent
	 * subagents across parallel `task` calls within the session. Resized in
	 * place from `task.maxConcurrency` before every acquire/release so a
	 * mid-session settings change (UI toggle, `/settings`) applies to both new
	 * spawns and work already parked in the semaphore queue.
	 */
	#spawnSemaphore: Semaphore | undefined;
	/** Whether a spawn result already carried the job-lifecycle reference. */
	#lifecycleShown = false;
	readonly #permit: SpawnPermit = {
		acquire: signal => this.#getSpawnSemaphore().acquire(signal),
		release: () => this.#releaseSpawnSemaphore(),
	};
	/** Streamed calls' speculative launches, keyed by tool-call id until dispatch adopts or discards them. */
	readonly #launchSessions = new Map<string, TaskLaunchSession>();
	/**
	 * Report sinks of async calls, keyed by the agent each spawned: a later turn
	 * of that agent (a message after its run ended) reports its job on the call
	 * that started it. Fed through `ExecutorOptions.onWakeJob`. An entry lives
	 * while the registry knows its agent ({@link #setWakeJobSink}).
	 */
	readonly #wakeJobSinks = new Map<string, (update: WakeJobUpdate) => void>();
	/** Drops the sinks of agents the registry removes; subscribed only while {@link #wakeJobSinks} holds any. */
	#unwatchRemovedAgents: (() => void) | undefined;
	readonly #launcher: TaskLauncher = {
		spawns: args => {
			const plan = planSpawns(
				args,
				this.#isBatchEnabled(),
				cfgTaskSteps.get(this.session.settings),
				this.#defaultAgent(),
				this.session.settings,
			);
			if (typeof plan === "string") return undefined;
			if (evalToolsEnabled(this.session)) return plan.spawns;
			// With `eval.tools.enabled=false`, the wire schema deletes `tools` from
			// batch items before dispatch. Omit it here too so streamed launches
			// reconcile identically with `matchesFinalArgs` and `adopt`.
			return plan.spawns.map(spawn => {
				if (!("tools" in spawn)) return spawn;
				const { tools: _tools, ...rest } = spawn;
				return rest;
			});
		},
		start: (toolCallId, spawn, index, signal) => this.#startSpeculative(toolCallId, spawn, index, signal),
	};

	/**
	 * Batch calls start each subagent as soon as its `tasks[]` item streams in;
	 * see `./speculative-launch` for the abort/adoption contract.
	 */
	readonly speculation: ToolSpeculationPolicy = {
		stream: {
			open: async context => {
				if (!cfgTaskSpeculativeLaunch.get(this.session.settings) || !this.#isBatchEnabled()) return undefined;
				const id = context.parentToolCallId;
				const session = new TaskLaunchSession({
					authorizer: context.coordinator,
					tool: this,
					launcher: this.#launcher,
					onClose: () => {
						if (this.#launchSessions.get(id) === session) this.#launchSessions.delete(id);
					},
				});
				this.#launchSessions.set(id, session);
				return session;
			},
		},
	};

	get parameters(): TaskToolSchemaInstance {
		const planMode = this.session.getPlanModeState?.()?.enabled === true;
		const isolationEnabled = !planMode && cfgTaskIsolationEnabled.get(this.session.settings);
		return getTaskSchema({
			isolationEnabled,
			batchEnabled: this.#isBatchEnabled(),
			effortEnabled: cfgTaskEnableEffort.get(this.session.settings),
			evalToolsEnabled: evalToolsEnabled(this.session),
			structured: this.#isStructured(),
			steps: cfgTaskSteps.get(this.session.settings),
			perCallModel: perCallModelEnabled(this.session.settings, "task"),
			defaultAgent: this.#defaultAgent(),
		});
	}

	/** Background-job lifecycle contract; inherited by extension replacements that delegate to Task. */
	get delegationGuidance(): string {
		return prompt.render(taskAsyncContractTemplate, {
			waitTool: hasWaitTool(this.session),
		});
	}

	/** Dynamic description that reflects current task settings. */
	get description(): string {
		const disabledAgents = cfgTaskDisabledAgents.get(this.session.settings);
		const agents =
			discoverySnapshots.get(discoveryCacheKey(this.session.cwd, this.session.effectiveExtensionRoots?.())) ??
			this.#discoveredAgents;
		const sessionAgents = this.session.advertisedSessionAgents?.() ?? this.session.getSessionAgents?.() ?? [];
		const planMode = this.session.getPlanModeState?.()?.enabled === true;
		const isolationEnabled = cfgTaskIsolationEnabled.get(this.session.settings);
		const perCallModel = perCallModelEnabled(this.session.settings, "task");
		const perCallModelAdvertisement =
			this.session.advertisedPerCallModel?.() ??
			(perCallModel
				? getPerCallModelAdvertisement(
						this.session.settings,
						this.session.getActiveModel?.(),
						this.session.modelRegistry,
					)
				: undefined);
		return renderDescription({
			agents,
			sessionAgents,
			isolationEnabled: !planMode && isolationEnabled,
			applyIsolatedChanges: cfgTaskIsolationApply.get(this.session.settings),
			disabledAgents,
			batchEnabled: this.#isBatchEnabled(),
			effortEnabled: cfgTaskEnableEffort.get(this.session.settings),
			perCallModelEnabled: perCallModel,
			perCallModelAdvertisement,
			evalToolsEnabled: evalToolsEnabled(this.session),
			structured: this.#isStructured(),
			steps: cfgTaskSteps.get(this.session.settings),
			ircEnabled: isSessionIrcEnabled(this.session),
			asyncGuidance: this.delegationGuidance,
			parentSpawns: this.session.getSessionSpawns() ?? "*",
			strictSchemaDefault: this.session.outputSchemaMode === "strict",
			settings: this.session.settings,
		});
	}
	private constructor(
		private readonly session: ToolSession,
		discoveredAgents: AgentDefinition[],
	) {
		this.#blockedAgent = $env.PI_BLOCKED_AGENT;
		this.#discoveredAgents = discoveredAgents;
	}

	#isBatchEnabled(): boolean {
		return cfgTaskBatch.get(this.session.settings);
	}

	#isStructured(): boolean {
		return cfgTaskStructured.get(this.session.settings);
	}

	/**
	 * Result contract for a spawn: with `task.structured` the caller's
	 * `outputSchema`/`schemaMode` pass through; without it the child gets no
	 * schema or `yield` tool and returns its final message, unless its agent
	 * declares `structured: true` (resolved in the shared subagent policy).
	 */
	#resultParams(params: TaskParams): Pick<StructuredSubagentRequest, "outputSchema" | "schemaMode" | "structured"> {
		if (!this.#isStructured()) return { structured: false };
		return {
			...(Object.hasOwn(params, "outputSchema") ? { outputSchema: params.outputSchema } : {}),
			...(Object.hasOwn(params, "schemaMode") ? { schemaMode: params.schemaMode } : {}),
		};
	}

	/**
	 * Thinking override for a spawn. `task.enableEffort` gates the caller's
	 * `effort` at runtime, not only in the advertised schema: stale transcripts
	 * and lenient argument fallbacks still deliver the field, and honoring it
	 * would override the agent's configured thinking selector.
	 */
	/** Isolation request plus the session's agent block, LSP/IRC switches, and runtime cap, shared by preflight and dispatch. */
	#sessionRunParams(
		params: TaskParams,
	): Pick<StructuredSubagentRequest, "isolation" | "blockedAgent" | "enableLsp" | "enableIrc" | "maxRuntimeMs"> {
		return {
			...("isolated" in params ? { isolation: { requested: params.isolated } } : {}),
			blockedAgent: this.#blockedAgent,
			enableLsp: this.session.enableLsp ?? true,
			enableIrc: isSessionIrcEnabled(this.session),
			maxRuntimeMs: cfgTaskMaxRuntimeMs.get(this.session.settings),
		};
	}

	#effortParams(params: TaskParams): Pick<StructuredSubagentRequest, "effort"> {
		if (params.effort === undefined || !cfgTaskEnableEffort.get(this.session.settings)) return {};
		return { effort: params.effort };
	}

	#defaultAgent(): string {
		return resolveSpawnPolicy(this.session.getSessionSpawns()).defaultAgent;
	}

	/** Session-retained id allocator; async ids are claimed before job registration. */
	#outputManager(): AgentOutputManager {
		let manager = this.session.agentOutputManager;
		if (!manager) {
			manager = new AgentOutputManager(this.session.getArtifactsDir ?? (() => null), {
				settings: this.session.settings,
				sessionStorage: this.session.sessionManager?.getStorage?.(),
			});
			this.session.agentOutputManager = manager;
		}
		return manager;
	}

	/** Start one spawn's subagent run behind the session semaphore. */
	#launch(spawn: {
		toolCallId: string;
		params: TaskParams;
		index: number;
		agentId?: string;
		detached: boolean;
	}): SpawnRun {
		const { agentId } = spawn;
		const onWakeJob =
			spawn.detached && agentId ? (update: WakeJobUpdate) => this.#wakeJobSinks.get(agentId)?.(update) : undefined;
		return new SpawnRun(
			this.#permit,
			run =>
				this.#runSpawn(
					spawn.toolCallId,
					spawn.params,
					run.signal,
					run.onUpdate,
					agentId,
					spawn.index,
					spawn.detached,
					run.timing,
					spawn.detached ? run.onArtifactsRetained : undefined,
					run.tools,
					onWakeJob,
				),
			{ agentId, detached: spawn.detached },
			agentId ? () => this.#retireDiscarded(agentId) : undefined,
		);
	}

	/**
	 * Kill the agent of a discarded speculative run (#22001). No job or call
	 * result ever carries its outcome, so left alone it would idle, park, and
	 * read as one of this session's children that never reported back.
	 */
	async #retireDiscarded(agentId: string): Promise<void> {
		try {
			const ownerId = this.session.getAgentId?.() ?? undefined;
			const outcome = await cancelAgentRegistration(this.session, ownerId, agentId, AGENT_KILL_LABEL);
			if (outcome.status === "already_completed") {
				logger.warn("task: discarded speculative agent was not fully retired", {
					agentId,
					message: outcome.message,
				});
			}
		} catch (error) {
			logger.warn("task: failed to retire discarded speculative agent", { agentId, error: String(error) });
		}
	}

	/**
	 * Start a streamed item's run ahead of dispatch. Preflight and execution
	 * mode mirror dispatch exactly; refuses (undefined) whenever dispatch would
	 * reject the item, so a refusal halts further speculation for the call.
	 */
	async #startSpeculative(
		toolCallId: string,
		spawn: TaskParams,
		index: number,
		signal: AbortSignal,
	): Promise<SpawnRun | undefined> {
		let policy;
		try {
			policy = await this.#resolveSpawnPreflight(spawn);
		} catch {
			return undefined;
		}
		let launchParams = spawn;
		if (spawn.tools?.length) {
			const planModeEnabled = this.session.getPlanModeState?.()?.enabled === true;
			let evalNames: string[];
			try {
				const childSettings = this.#childSettingsFor(policy.effectiveAgent);
				const childBuiltins = await resolveChildBuiltinToolNames(this.session, {
					agent: policy.effectiveAgent,
					structured: policy.structured,
					settings: childSettings,
				});
				const needsKernelCheck =
					evalToolsEnabled(this.session) &&
					!planModeEnabled &&
					spawn.tools.some(name => {
						const canonical = normalizeToolName(name);
						return name !== canonical && childBuiltins.has(canonical);
					});
				const registeredEvalNames = needsKernelCheck
					? new Set((await listEvalTools(this.session, signal)).map(tool => tool.name))
					: undefined;
				evalNames = splitRequestedTools(spawn.tools, childBuiltins, registeredEvalNames).evalNames;
				if (evalNames.length > 0) {
					if (planModeEnabled) return undefined;
					await describeEvalTools(this.session, evalNames, signal);
				}
			} catch {
				return undefined;
			}
			const { tools: _tools, ...rest } = spawn;
			launchParams = evalNames.length > 0 ? { ...rest, tools: evalNames } : rest;
		}
		const blocking = policy.effectiveAgent.blocking === true;
		const detached = this.session.asyncJobManager !== undefined && !blocking;
		const agentId = await this.#outputManager().allocate(spawn.name?.trim() || generateTaskName());
		if (signal.aborted) return undefined;
		return this.#launch({ toolCallId, params: launchParams, index, agentId, detached });
	}

	#childSettingsFor(agent: AgentDefinition): Settings {
		return agent.memory === false
			? this.session.settings.overlay(MEMORY_OFF_SETTINGS, { derived: true })
			: this.session.settings;
	}

	#getSpawnSemaphore(): Semaphore {
		const max = cfgTaskMaxConcurrency.get(this.session.settings);
		if (this.#spawnSemaphore) {
			this.#spawnSemaphore.resize(max);
		} else {
			this.#spawnSemaphore = new Semaphore(max);
		}
		return this.#spawnSemaphore;
	}

	#releaseSpawnSemaphore(): void {
		this.#getSpawnSemaphore().release();
	}

	/**
	 * Resolve the shared policy before detached work exists. The resulting
	 * policy intentionally stays local: executor dispatch resolves again from
	 * normalized task params rather than smuggling internal policy over the
	 * task wire contract.
	 */
	#resolveSpawnPreflight(params: TaskParams) {
		return resolveEffectiveSubagentPolicy({
			session: this.session,
			invocationKind: "task",
			assignment: spawnAssignment(params),
			context: this.#isBatchEnabled() ? params.context?.trim() || undefined : undefined,
			agent: params.agent,
			...spawnModelFields(params),
			...this.#resultParams(params),
			...this.#effortParams(params),
			...this.#sessionRunParams(params),
		});
	}

	/** Start or reuse discovery of the agents a TaskTool will offer for this session scope. */
	static async discoverAgents(
		session: Pick<ToolSession, "cwd" | "effectiveExtensionRoots">,
	): Promise<AgentDefinition[]> {
		return (await discoverAgentsForCreate(session.cwd, session.effectiveExtensionRoots?.())).agents;
	}

	/** Create a TaskTool synchronously from agents found by {@link TaskTool.discoverAgents}. */
	static withAgents(session: ToolSession, agents: AgentDefinition[]): TaskTool {
		return new TaskTool(session, agents);
	}

	/**
	 * Create a TaskTool instance with async agent discovery.
	 */
	static async create(session: ToolSession): Promise<TaskTool> {
		return new TaskTool(session, await TaskTool.discoverAgents(session));
	}

	async execute(
		toolCallId: string,
		rawParams: unknown,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TaskToolDetails>,
	): Promise<AgentToolResult<TaskToolDetails>> {
		const launchSession = this.#launchSessions.get(toolCallId);
		this.#launchSessions.delete(toolCallId);
		try {
			return await this.#dispatch(toolCallId, rawParams, launchSession, signal, onUpdate);
		} finally {
			// No-op once dispatch adopted; otherwise nothing launched early may outlive the call.
			launchSession?.discard("task call settled without adopting speculative launches");
		}
	}

	async #dispatch(
		toolCallId: string,
		rawParams: unknown,
		launchSession: TaskLaunchSession | undefined,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TaskToolDetails>,
	): Promise<AgentToolResult<TaskToolDetails>> {
		// Schema defaults fill `agent` for model calls, but internal callers
		// and stale transcripts can bypass arktype. `spawnParamsFor` resolves each
		// item's agent type against the session's actual default agent.
		const defaultAgent = this.#defaultAgent();
		const batchEnabled = this.#isBatchEnabled();
		const plan = planSpawns(
			rawParams,
			batchEnabled,
			cfgTaskSteps.get(this.session.settings),
			defaultAgent,
			this.session.settings,
		);
		if (typeof plan === "string") {
			return createTaskModeError(plan);
		}
		const { params } = plan;
		const spawnItems = plan.items;
		const normalizedSpawnParams = spawnItems.map(item => spawnParamsFor(params, item, defaultAgent));
		const resolvedAgents = normalizedSpawnParams.map(spawn => spawn.agent ?? defaultAgent);
		// Resolve every item before choosing an execution path. No executor or
		// job manager may observe a batch unless every effective policy is valid.
		const preflights = await Promise.all(
			normalizedSpawnParams.map(async spawn => {
				try {
					return { policy: await this.#resolveSpawnPreflight(spawn) };
				} catch (error) {
					return { error: error instanceof StructuredSubagentError ? error.message : String(error) };
				}
			}),
		);
		const preflightFailures = preflights
			.map((preflight, index) => ("error" in preflight ? { index, error: preflight.error } : undefined))
			.filter((failure): failure is { index: number; error: string } => failure !== undefined);
		if (preflightFailures.length > 0) {
			if (!batchEnabled) {
				return createTaskModeError(`Task execution failed: ${preflightFailures[0]!.error}`);
			}
			return createTaskModeError(
				preflightFailures
					.map(({ index, error }) => {
						const item = spawnItems[index]!;
						return `Task ${item.name?.trim() || `#${index + 1}`} failed preflight: ${error}`;
					})
					.join("\n"),
			);
		}
		const policies = preflights.map(preflight => preflight.policy!);
		const itemBlocking = policies.map(policy => policy.effectiveAgent.blocking === true);
		const toolNotices: string[] = [];
		const evalToolNames: string[] = [];
		const planModeEnabled = this.session.getPlanModeState?.()?.enabled === true;
		const itemToolPlans = await Promise.all(
			spawnItems.map(async (item, index) => {
				if (!item.tools?.length) return undefined;
				const policy = policies[index]!;
				const childBuiltins = await resolveChildBuiltinToolNames(this.session, {
					agent: policy.effectiveAgent,
					structured: policy.structured,
					settings: this.#childSettingsFor(policy.effectiveAgent),
				});
				return { names: item.tools, childBuiltins, agentName: policy.agentName };
			}),
		);
		const needsKernelCheck =
			evalToolsEnabled(this.session) &&
			!planModeEnabled &&
			itemToolPlans.some(toolPlan =>
				toolPlan?.names.some(name => {
					const canonical = normalizeToolName(name);
					return name !== canonical && toolPlan.childBuiltins.has(canonical);
				}),
			);
		let registeredEvalNames: ReadonlySet<string> | undefined;
		if (needsKernelCheck) {
			try {
				registeredEvalNames = new Set((await listEvalTools(this.session, signal)).map(tool => tool.name));
			} catch (error) {
				return createTaskModeError(
					`Task execution failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		spawnItems.forEach((item, index) => {
			const toolPlan = itemToolPlans[index];
			if (!toolPlan) return;
			const { builtinNames, evalNames } = splitRequestedTools(
				toolPlan.names,
				toolPlan.childBuiltins,
				registeredEvalNames,
			);
			for (const name of new Set(builtinNames)) {
				toolNotices.push(
					`Note: \`${name}\` is a built-in tool provided by agent \`${toolPlan.agentName}\`; it was removed from \`tools\`, which accepts eval-defined tools only.`,
				);
			}
			// Omit `tools` completely when no eval tools remain (never leave `tools: []`).
			if (evalNames.length > 0) item.tools = evalNames;
			else delete item.tools;
			evalToolNames.push(...evalNames);
		});
		if (evalToolNames.length > 0) {
			if (planModeEnabled) {
				return appendTaskNotices(
					createTaskModeError("Task execution failed: Eval-defined tools are unavailable in plan mode."),
					toolNotices,
				);
			}
			try {
				await describeEvalTools(this.session, evalToolNames, signal);
			} catch (error) {
				return appendTaskNotices(
					createTaskModeError(`Task execution failed: ${error instanceof Error ? error.message : String(error)}`),
					toolNotices,
				);
			}
		}

		// Execution mode is per item: an item whose agent type declares
		// `blocking: true` runs inline on this turn (the parent waits on its
		// result); every other item becomes a background job when async
		// execution is available.
		const manager = this.session.asyncJobManager;
		const asyncItems = manager ? spawnItems.filter((_, index) => !itemBlocking[index]) : [];
		// Runs started while the call streamed. An item runs detached iff it
		// becomes a background job here; a run launched under the other mode
		// (settings flipped mid-stream) cannot be re-homed and starts over.
		const adopted = launchSession ? await launchSession.adopt(normalizedSpawnParams) : new Map<number, SpawnRun>();
		for (const [index, run] of adopted) {
			if (run.identity.detached === (manager !== undefined && !itemBlocking[index])) continue;
			run.discard("task execution mode changed after speculative launch");
			adopted.delete(index);
		}
		const depthCapacity = canSpawnAtDepth(
			cfgTaskMaxRecursionDepth.get(this.session.settings),
			this.session.taskDepth ?? 0,
		);
		const ircEnabled = isSessionIrcEnabled(this.session);

		if (!manager || asyncItems.length === 0) {
			// Blocking agents and standalone hosts without a job manager return inline.
			const advisory = this.session.suppressSpawnAdvisory
				? undefined
				: composeSpawnAdvisory({
						agents: resolvedAgents,
						items: asyncItems,
						depthCapacity,
						ircEnabled,
						willRunAsync: false,
						scoutAvailable: isScoutSpawnable(
							cfgTaskDisabledAgents.get(this.session.settings),
							this.session.getSessionSpawns?.() ?? "*",
						),
					});
			const result = await this.#executeSyncFanout(
				toolCallId,
				params,
				spawnItems.map((item, index) => ({ item, index, run: adopted.get(index) })),
				defaultAgent,
				signal,
				onUpdate,
			);
			return appendTaskNotices(appendAdvisory(result, advisory), toolNotices);
		}

		// Coordination only makes sense for spawns that keep running after this
		// call returns (the async subset). Blocking items have already completed
		// by then, so a "coordinate while they run" hint would misfire.
		const advisory = this.session.suppressSpawnAdvisory
			? undefined
			: composeSpawnAdvisory({
					agents: resolvedAgents,
					items: asyncItems,
					depthCapacity,
					ircEnabled,
					willRunAsync: asyncItems.length > 0,
					scoutAvailable: isScoutSpawnable(
						cfgTaskDisabledAgents.get(this.session.settings),
						this.session.getSessionSpawns?.() ?? "*",
					),
				});
		const outputManager = this.#outputManager();
		const callStartedAt = Date.now();
		const spawns: Array<{
			agentId: string;
			item: TaskItem;
			index: number;
			blocking: boolean;
			run: SpawnRun | undefined;
			progress: AgentProgress;
		}> = [];
		for (const [index, item] of spawnItems.entries()) {
			const agentType = resolvedAgents[index]!;
			const policy = policies[index]!;
			const agentSource = policy.agent.source;
			const run = adopted.get(index);
			const agentId =
				run?.identity.agentId ?? (await outputManager.allocate(item.name?.trim() || generateTaskName()));
			const assignment = spawnAssignment(item);
			spawns.push({
				agentId,
				item,
				index,
				blocking: itemBlocking[index],
				run,
				progress: {
					index,
					id: agentId,
					agent: agentType,
					agentSource,
					modelRole: policy.modelRole,
					status: "pending",
					task: renderSubagentUserPrompt(assignment),
					assignment,
					recentTools: [],
					recentOutput: [],
					toolCount: 0,
					requests: 0,
					tokens: 0,
					cost: 0,
					durationMs: 0,
				},
			});
		}
		const asyncSpawns = spawns.filter(spawn => !spawn.blocking);
		const syncSpawns = spawns.filter(spawn => spawn.blocking);
		const agentLabel = [...new Set(asyncSpawns.map(spawn => spawn.progress.agent))].join(", ");

		// Aggregate state for the one tool call. Async spawns report into the
		// shared progress snapshot through their jobs: the async half stays
		// "running" while any spawn is pending or running, then turns "failed"
		// if any spawn failed. A later turn of a spawned agent replaces that
		// spawn's row with its own job's progress and outcome. Blocking spawns
		// run inline below and land in `results` before the call returns, so
		// post-return job updates never drop them.
		let primaryJobId = asyncSpawns[0].agentId;
		/** Each spawned agent's latest later-turn report; its progress is the live monitor's, copied per build. */
		const wakeRuns = new Map<string, WakeJobUpdate>();
		const syncResults: SingleResult[] = [];
		// oxlint-disable-next-line prefer-const -- read by buildAsyncDetails before assignment
		let syncUsage: Usage | undefined;
		// oxlint-disable-next-line prefer-const -- read by buildAsyncDetails before assignment
		let syncOutputPaths: string[] | undefined;
		let syncProjectAgentsDir: string | null = null;
		const buildAsyncDetails = (jobId = primaryJobId): TaskToolDetails => {
			const progress = spawns.map(spawn => {
				const wake = wakeRuns.get(spawn.agentId);
				return wake ? { ...wake.progress, status: wake.state } : { ...spawn.progress };
			});
			return {
				projectAgentsDir: syncProjectAgentsDir,
				results: [...syncResults],
				totalDurationMs: Date.now() - callStartedAt,
				usage: syncUsage,
				outputPaths: syncOutputPaths,
				progress,
				async: {
					state: asyncCallState(spawns, progress),
					jobId,
					...(started.length > 1 ? { jobIds: started.map(entry => entry.jobId) } : {}),
					type: "task",
				},
			};
		};

		const started: Array<{ agentId: string; jobId: string }> = [];
		const failedSchedules: string[] = [];
		// Items whose `wake` (else the call's) is "all" form one wave per call: their
		// results that land close together deliver as one batch (see AsyncJob.deliveryGroup).
		// The key is fresh per call: a provider may reuse a tool-call id while an earlier wave is still open.
		const wave = `wave:${crypto.randomUUID()}`;
		let waveCount = 0;
		for (const spawn of asyncSpawns) {
			const deliveryGroup = (spawn.item.wake ?? params.wake) === "all" ? wave : undefined;
			try {
				const jobId = this.#registerSpawnJob({
					manager,
					toolCallId,
					spawnParams: spawnParamsFor(params, spawn.item, defaultAgent),
					agentId: spawn.agentId,
					run: spawn.run,
					progress: spawn.progress,
					ircEnabled,
					buildDetails: buildAsyncDetails,
					onUpdate,
					deliveryGroup,
				});
				if (deliveryGroup) waveCount += 1;
				if (started.length === 0) primaryJobId = jobId;
				started.push({ agentId: spawn.agentId, jobId });
				this.#setWakeJobSink(manager, jobId, spawn.agentId, update => {
					wakeRuns.set(spawn.agentId, update);
					onUpdate?.({ content: [{ type: "text", text: update.text }], details: buildAsyncDetails(update.jobId) });
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				// An adopted run already executes; without its job nothing would own it.
				spawn.run?.discard(`background job registration failed: ${message}`);
				failedSchedules.push(`${spawn.agentId}: ${message}`);
				spawn.progress.status = "failed";
			}
		}

		if (started.length === 0 && syncSpawns.length === 0) {
			return {
				content: [
					{
						type: "text",
						text: `Failed to start background task job${failedSchedules.length === 1 ? "" : "s"}: ${failedSchedules.join("; ")}`,
					},
				],
				details: { projectAgentsDir: null, results: [], totalDurationMs: 0 },
			};
		}

		const scheduleFailureSummary =
			failedSchedules.length > 0
				? ` Failed to schedule ${failedSchedules.length} spawn${failedSchedules.length === 1 ? "" : "s"}: ${failedSchedules.join("; ")}.`
				: "";
		// Job lifecycle (proc://, expiry, agent://) rides the first spawn result only: later
		// calls reuse it, and sessions that never spawn never pay for it.
		const renderSpawnFeedback = (mixed: boolean): string => {
			const lifecycle = !this.#lifecycleShown;
			this.#lifecycleShown = true;
			return prompt
				.render(taskSpawnFeedbackTemplate, {
					mixed,
					lifecycle,
					ircEnabled,
					singular: started.length === 1,
					singleCall: spawns.length === 1,
					showListing: mixed || spawns.length > 1,
					count: started.length,
					agentId: started[0]?.agentId,
					jobId: started[0]?.jobId,
					agentLabel,
					started,
					scheduleFailureSummary,
					waveCount: waveCount > 1 ? waveCount : 0,
				})
				.trim();
		};

		if (syncSpawns.length === 0) {
			if (spawns.length === 1) {
				const { agentId } = started[0];
				onUpdate?.({
					content: [{ type: "text", text: `Spawned agent \`${agentId}\`...` }],
					details: buildAsyncDetails(),
				});
				return appendTaskNotices(
					appendAdvisory(
						{
							content: [
								{
									type: "text",
									text: renderSpawnFeedback(false),
								},
							],
							details: buildAsyncDetails(),
						},
						advisory,
					),
					toolNotices,
				);
			}
			onUpdate?.({
				content: [{ type: "text", text: `Spawned ${started.length} agents...` }],
				details: buildAsyncDetails(),
			});
			return appendTaskNotices(
				appendAdvisory(
					{
						content: [
							{
								type: "text",
								text: renderSpawnFeedback(false),
							},
						],
						details: buildAsyncDetails(),
					},
					advisory,
				),
				toolNotices,
			);
		}

		// Mixed call: the async jobs above already run detached; the blocking
		// subset runs inline and gates the call's return — exactly what each
		// agent type declares (`blocking: true` = the parent waits on it).
		const syncLabel = syncSpawns.map(spawn => `\`${spawn.agentId}\``).join(", ");
		onUpdate?.({
			content: [
				{
					type: "text",
					text: `Running ${syncLabel} inline; ${started.length} background agent${started.length === 1 ? "" : "s"} spawned...`,
				},
			],
			details: buildAsyncDetails(),
		});
		const payloads = await this.#runSyncSpawns({
			toolCallId,
			params,
			defaultAgent,
			signal,
			spawns: syncSpawns.map(spawn => ({
				item: spawn.item,
				index: spawn.index,
				preAllocatedId: spawn.agentId,
				run: spawn.run,
			})),
			onItemProgress: onUpdate
				? (index, progress) => {
						const spawn = spawns.find(candidate => candidate.index === index);
						if (spawn) spawn.progress = { ...progress, index };
						onUpdate({
							content: [{ type: "text", text: `Running ${syncLabel} inline...` }],
							details: buildAsyncDetails(),
						});
					}
				: undefined,
		});
		const merged = mergeSyncPayloads(
			syncSpawns.map(spawn => ({ item: spawn.item, index: spawn.index })),
			payloads,
		);
		syncResults.push(...merged.results);
		syncUsage = merged.usage;
		syncOutputPaths = merged.outputPaths;
		syncProjectAgentsDir = merged.projectAgentsDir;
		// Settle the inline spawns' progress rows from their merged results so
		// post-return job updates carry final statuses, not the last snapshot.
		for (let position = 0; position < syncSpawns.length; position++) {
			const spawn = syncSpawns[position];
			const result = merged.results.find(r => r.id === spawn.agentId);
			if (result) {
				spawn.progress.status = result.aborted
					? "aborted"
					: result.exitCode === 0 && !result.error
						? "completed"
						: "failed";
				spawn.progress.durationMs = result.durationMs;
			} else {
				spawn.progress.status = payloads[position] ? "failed" : "aborted";
			}
		}

		const spawnedSummary = started.length > 0 ? renderSpawnFeedback(true) : scheduleFailureSummary.trim();
		const text = [merged.contentParts.join("\n\n"), spawnedSummary]
			.filter(section => section.trim().length > 0)
			.join("\n\n");
		return appendTaskNotices(
			appendAdvisory(
				{
					content: [{ type: "text", text: text.length > 0 ? text : "No results." }],
					...(merged.isError ? { isError: true } : {}),
					details: buildAsyncDetails(),
				},
				advisory,
			),
			toolNotices,
		);
	}

	/**
	 * Route `agentId`'s later-turn jobs to `sink` while the registry knows the agent: a
	 * `removed` event drops it, and so does the spawn's job settling with no agent registered
	 * (cancelled while queued, or failed before its session opened). Holding it longer would
	 * keep the call's update callback and progress snapshot for the session's lifetime.
	 */
	#setWakeJobSink(
		manager: AsyncJobManagerApi,
		jobId: string,
		agentId: string,
		sink: (update: WakeJobUpdate) => void,
	): void {
		this.#wakeJobSinks.set(agentId, sink);
		this.#unwatchRemovedAgents ??= AgentRegistry.global().onChange(event => {
			if (event.type === "removed") this.#dropWakeJobSink(event.ref.id);
		});
		const dropIfUnregistered = () => {
			if (!AgentRegistry.global().get(agentId)) this.#dropWakeJobSink(agentId);
		};
		void manager.getJob(jobId)?.promise.then(dropIfUnregistered, dropIfUnregistered);
	}

	#dropWakeJobSink(agentId: string): void {
		if (!this.#wakeJobSinks.delete(agentId) || this.#wakeJobSinks.size > 0) return;
		this.#unwatchRemovedAgents?.();
		this.#unwatchRemovedAgents = undefined;
	}

	/**
	 * Register one background job that runs a single spawn to completion and
	 * delivers its yield text. The job body mirrors the sync path; `buildDetails`
	 * supplies the (possibly batch-shared) progress snapshot, whose `progress`
	 * statuses decide the call's aggregate state.
	 */
	#registerSpawnJob(options: {
		manager: AsyncJobManagerApi;
		toolCallId: string;
		spawnParams: TaskParams;
		agentId: string;
		/** Run already started while the call streamed; the job adopts it instead of launching. */
		run?: SpawnRun;
		progress: AgentProgress;
		ircEnabled: boolean;
		buildDetails: () => TaskToolDetails;
		onUpdate?: AgentToolUpdateCallback<TaskToolDetails>;
		/** See {@link AsyncJob.deliveryGroup}. */
		deliveryGroup?: string;
	}): string {
		const { manager, toolCallId, spawnParams, agentId, run, progress, ircEnabled, buildDetails, onUpdate } = options;
		// A queued job launches (or adopts) its run when it starts; until then
		// its widget has no tool tap to read.
		let spawnRun: SpawnRun | undefined = run;
		const buildFollowUpHint = async (aborted: boolean): Promise<string> => {
			// Isolated runs are parked without a reviver once the run ends
			// (`finalizeSubagentLifecycle`), so "message it" would point the
			// caller at a follow-up path that no longer exists. The template says
			// nothing about the worktree itself: the runner keeps it when captured
			// changes could not be written, and names that path in the result.
			const isolated = spawnParams.isolated === true;
			// A failed or killed run may never have written the transcript a revival
			// reads, so a resumable-looking ref alone does not make it messageable.
			const caller = {
				sessionFile: this.session.getSessionFile() ?? undefined,
				sessionStorage: this.session.sessionManager?.getStorage?.(),
			};
			const transcriptAvailable = await hasResolvableTranscript(agentId, caller);
			const candidate = AgentRegistry.global().get(agentId);
			const ref =
				candidate && agentTranscriptStorage(candidate) === callerTranscriptStorage(caller) ? candidate : undefined;
			return `\n\n${prompt.render(taskFollowUpTemplate, {
				agentId,
				aborted,
				isolated,
				ircEnabled,
				resumable: !isolated && transcriptAvailable && (Boolean(ref?.session) || isResumable(ref)),
				transcriptAvailable,
			})}`;
		};
		const jobId = manager.register(
			"task",
			agentId,
			async ({ jobId, signal: runSignal, reportProgress, markRunning }) => {
				const startedAt = Date.now();
				const forwardSyncProgress: AgentToolUpdateCallback<TaskToolDetails> = async update => {
					const nextProgress = update.details?.progress?.[0];
					if (nextProgress) {
						// The job body owns status and identity (id/index/agent);
						// copy only the live metrics the subagent streams so the
						// polling row reflects the resolved model, reasoning level,
						// and running counters without reverting the "running"
						// status back to the subagent's initial "pending" snapshot.
						progress.description = nextProgress.description ?? progress.description;
						progress.modelRole = nextProgress.modelRole ?? progress.modelRole;
						progress.resolvedModel = nextProgress.resolvedModel;
						progress.resolvedModelIdentity = nextProgress.resolvedModelIdentity;
						progress.resolvedThinkingLevel = nextProgress.resolvedThinkingLevel;
						progress.resolvedModelIsFallback = nextProgress.resolvedModel
							? nextProgress.resolvedModelIsFallback
							: undefined;
						progress.advisor = nextProgress.advisor ?? progress.advisor;
						progress.completionPercent = nextProgress.completionPercent ?? progress.completionPercent;
						progress.stage = nextProgress.stage ?? progress.stage;
						progress.watch = nextProgress.watch ?? progress.watch;
						progress.resolvedModelRoute = nextProgress.resolvedModelRoute ?? progress.resolvedModelRoute;
						progress.tokens = nextProgress.tokens;
						progress.requests = nextProgress.requests;
						progress.contextTokens = nextProgress.contextTokens;
						progress.contextWindow = nextProgress.contextWindow;
						progress.cost = nextProgress.cost;
						progress.toolCount = nextProgress.toolCount;
						progress.currentTool = nextProgress.currentTool;
						progress.currentToolArgs = nextProgress.currentToolArgs;
						progress.currentToolArgsKey = nextProgress.currentToolArgsKey;
						progress.currentToolIntent = nextProgress.currentToolIntent;
						progress.currentToolStartMs = nextProgress.currentToolStartMs;
						progress.lastIntent = nextProgress.lastIntent;
						progress.recentTools = nextProgress.recentTools.slice();
						progress.recentOutput = nextProgress.recentOutput.slice();
						progress.retryState = nextProgress.retryState;
						progress.retryFailure = nextProgress.retryFailure;
					}
					const updateText =
						update.content.find(part => part.type === "text")?.text ?? `Running background task ${agentId}...`;
					await reportProgress(updateText, buildDetails() as unknown as Record<string, unknown>);
				};
				const activeRun = (spawnRun ??= this.#launch({
					toolCallId,
					params: spawnParams,
					index: progress.index,
					agentId,
					detached: true,
				}));
				activeRun.attach({
					signal: runSignal,
					onUpdate: forwardSyncProgress,
					onArtifactsRetained: cleanup => {
						// Tie the retained temp directory's lifetime to this job
						// row: the manager runs `cleanup` exactly once, on
						// eviction or manager disposal, instead of it leaking
						// for the process lifetime. Look up by the resolved
						// `jobId`, not the requested `agentId` — `register()`
						// suffixes `jobId` on collision, and looking up the
						// requested id would hit an unrelated pre-existing row.
						const job = manager.getJob(jobId);
						if (job) job.retainedArtifactsCleanup = cleanup;
						else void cleanup();
					},
				});
				// An acquire-time abort and a post-acquire abort take the same
				// path: the progress status has to settle even when the spawn
				// never reached the executor, otherwise the batch aggregate state
				// stays "running" forever.
				const permitHeld = await activeRun.started.then(
					() => true,
					() => false,
				);
				if (!permitHeld || runSignal.aborted) {
					progress.status = "aborted";
					// Publish the aborted card before throwing: nothing else settles a run that never started.
					await reportProgress(
						`Aborted background task ${agentId} before execution`,
						buildDetails() as unknown as Record<string, unknown>,
					);
					throw new Error("Aborted before execution");
				}
				try {
					markRunning();
					progress.status = "running";
					await reportProgress(
						`Running background task ${agentId}...`,
						buildDetails() as unknown as Record<string, unknown>,
					);
					const result = await activeRun.result;
					const finalText = result.content.find(part => part.type === "text")?.text ?? "(no output)";
					const singleResult = result.details?.results[0];
					// A missing result means the sync path failed at the tool level
					// (results: []) — treat it as a failure, not success. A runner
					// error on a zero exit (changes captured but not landed, or a
					// retained workspace) is a failure too: the work needs manual
					// recovery, which a "completed" job would hide. Mirrors the sync
					// path's status derivation. `isError` marks a child that finished
					// before a later step (isolation merge, nested patch apply) threw.
					const resultFailed =
						result.isError === true ||
						!singleResult ||
						(singleResult.aborted ?? false) ||
						singleResult.exitCode !== 0 ||
						singleResult.error !== undefined;
					progress.status = singleResult?.aborted ? "aborted" : resultFailed ? "failed" : "completed";
					progress.durationMs = singleResult?.durationMs ?? Math.max(0, Date.now() - startedAt);
					progress.tokens = singleResult?.tokens ?? 0;
					progress.requests = singleResult?.requests ?? 0;
					progress.contextTokens = singleResult?.contextTokens;
					progress.contextWindow = singleResult?.contextWindow;
					progress.cost = singleResult?.usage?.cost.total ?? 0;
					progress.extractedToolData = singleResult?.extractedToolData;
					progress.retryFailure = singleResult?.retryFailure;
					progress.retryState = undefined;
					progress.description = singleResult?.description ?? progress.description;
					progress.modelRole = singleResult?.modelRole ?? progress.modelRole;
					progress.advisor = singleResult?.advisor ?? progress.advisor;
					progress.resolvedModelRoute = singleResult?.resolvedModelRoute ?? progress.resolvedModelRoute;
					if (singleResult?.resolvedModel) {
						progress.resolvedModel = singleResult.resolvedModel;
						progress.resolvedModelIdentity = singleResult.resolvedModelIdentity;
						progress.resolvedThinkingLevel = singleResult.resolvedThinkingLevel;
						progress.resolvedModelIsFallback = singleResult.resolvedModelIsFallback;
					} else {
						delete progress.resolvedModel;
						delete progress.resolvedModelIdentity;
						delete progress.resolvedThinkingLevel;
						delete progress.resolvedModelIsFallback;
					}
					const statusText = resultFailed
						? `Background task ${agentId} failed.`
						: `Background task ${agentId} complete.`;
					await reportProgress(statusText, buildDetails() as unknown as Record<string, unknown>);
					const deliveryText = `${finalText}${await buildFollowUpHint(singleResult?.aborted === true)}`;
					const structured = singleResult?.structuredOutput;
					if (resultFailed) {
						// Mark the job itself failed; the failed agent stays interrogable.
						throw new TaskJobError(deliveryText, structured);
					}
					return structured ? { text: deliveryText, structured } : deliveryText;
				} catch (error) {
					if (error instanceof TaskJobError) {
						throw error;
					}
					progress.status = "failed";
					progress.durationMs = Math.max(0, Date.now() - startedAt);
					const statusText = `Background task ${agentId} failed.`;
					await reportProgress(statusText, buildDetails() as unknown as Record<string, unknown>);
					const message = error instanceof Error ? error.message : String(error);
					const hint = AgentRegistry.global().get(agentId) ? await buildFollowUpHint(false) : "";
					throw new TaskJobError(`${message}${hint}`);
				}
			},
			{
				id: agentId,
				agentId,
				queued: true,
				ownerId: this.session.getAgentId?.() ?? undefined,
				deliveryGroup: options.deliveryGroup,
				widgetInputs: createTaskWidgetInputs({
					manager,
					agentId,
					tools: () => spawnRun?.tools,
					progress,
					intent: this.session.getToolCallIntent?.(toolCallId),
				}),
				onProgress: text => {
					onUpdate?.({ content: [{ type: "text", text }], details: buildDetails() });
				},
			},
		);
		// A spawn that ends without ever registering its agent (cancelled while
		// queued, or failed before its session opened) never takes the messages
		// held for it; drop them so none reach a later agent of the same id.
		const dropHeld = () => {
			if (AgentRegistry.global().get(agentId)) return;
			const bus = IrcBus.existing();
			let held = bus?.take(agentId);
			while (held) held = bus?.take(agentId);
		};
		void manager.getJob(jobId)?.promise.then(dropHeld, dropHeld);
		return jobId;
	}

	/**
	 * Sync fan-out (async unavailable, or every item's agent type is
	 * `blocking: true`): run every spawn to completion inline and merge the
	 * per-spawn payloads into a single tool result, an error when any spawn's
	 * payload is. The session-scoped semaphore still bounds concurrency across
	 * parallel task calls.
	 */
	async #executeSyncFanout(
		toolCallId: string,
		params: TaskParams,
		spawns: SyncSpawnRef[],
		defaultAgent: string,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TaskToolDetails>,
	): Promise<AgentToolResult<TaskToolDetails>> {
		if (spawns.length === 1) {
			const spawn = spawns[0]!;
			const run =
				spawn.run ??
				this.#launch({
					toolCallId,
					params: spawnParamsFor(params, spawn.item, defaultAgent),
					index: spawn.index,
					agentId: spawn.preAllocatedId,
					detached: false,
				});
			run.attach({ signal, onUpdate });
			return await run.result;
		}

		const startTime = Date.now();
		const latestProgress = new Map<number, AgentProgress>();
		const emitCombined = () => {
			onUpdate?.({
				content: [{ type: "text", text: `Running ${spawns.length} agents...` }],
				details: {
					projectAgentsDir: null,
					results: [],
					totalDurationMs: Date.now() - startTime,
					progress: Array.from(latestProgress.entries())
						.sort((a, b) => a[0] - b[0])
						.map(([, progress]) => progress),
				},
			});
		};

		const payloads = await this.#runSyncSpawns({
			toolCallId,
			params,
			defaultAgent,
			signal,
			spawns,
			onItemProgress: onUpdate
				? (index, progress) => {
						latestProgress.set(index, { ...progress, index });
						emitCombined();
					}
				: undefined,
		});

		const merged = mergeSyncPayloads(spawns, payloads);
		return {
			content: [{ type: "text", text: merged.contentParts.join("\n\n") }],
			...(merged.isError ? { isError: true } : {}),
			details: {
				projectAgentsDir: merged.projectAgentsDir,
				results: merged.results,
				totalDurationMs: Date.now() - startTime,
				usage: merged.usage,
				outputPaths: merged.outputPaths,
			},
		};
	}

	/**
	 * Run a set of spawns to completion inline, bounded by the session spawn
	 * semaphore. `preAllocatedId` reuses an id claimed up front (mixed calls);
	 * `index` is each item's position in the original call so progress rows and
	 * merged results keep stable ordering. Per-item progress snapshots flow
	 * through `onItemProgress`. Returns per-spawn payloads in input order;
	 * `undefined` marks a spawn cancelled before it started.
	 */
	async #runSyncSpawns(args: {
		toolCallId: string;
		params: TaskParams;
		defaultAgent: string;
		spawns: SyncSpawnRef[];
		signal?: AbortSignal;
		onItemProgress?: (index: number, progress: AgentProgress) => void;
	}): Promise<(AgentToolResult<TaskToolDetails> | undefined)[]> {
		const { toolCallId, params, defaultAgent, spawns, signal, onItemProgress } = args;
		const { results } = await mapWithConcurrencyLimitAllSettled(
			spawns,
			spawns.length,
			async (spawn, _position, workerSignal) => {
				const run =
					spawn.run ??
					this.#launch({
						toolCallId,
						params: spawnParamsFor(params, spawn.item, defaultAgent),
						index: spawn.index,
						agentId: spawn.preAllocatedId,
						detached: false,
					});
				run.attach({
					signal: workerSignal,
					onUpdate: onItemProgress
						? update => {
								const progress = update.details?.progress?.[0];
								if (progress) onItemProgress(spawn.index, progress);
							}
						: undefined,
				});
				try {
					await run.started;
				} catch (error) {
					if (workerSignal.aborted) return undefined;
					throw error;
				}
				return await run.result;
			},
			signal,
		);
		// A worker never invoked (call aborted first) never attached its adopted run.
		spawns.forEach((spawn, position) => {
			if (!results[position]) spawn.run?.discard("task call aborted before the spawn started");
		});
		return results.map((settled, position) => {
			if (!settled) return undefined;
			if (settled.status === "fulfilled") return settled.value;
			const message = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
			const item = spawns[position].item;
			return {
				content: [
					{
						type: "text",
						text: `Task ${item.name?.trim() || `#${spawns[position].index + 1}`} failed: ${message}`,
					},
				],
				details: { projectAgentsDir: null, results: [], totalDurationMs: 0 },
			};
		});
	}

	/** Spawn a fresh subagent and run it to completion; the body of every {@link SpawnRun}. */
	async #runSpawn(
		toolCallId: string,
		params: TaskParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TaskToolDetails>,
		preAllocatedId?: string,
		spawnIndex = 0,
		detached = false,
		launchTiming?: { invokedAt: number; acquiredAt: number },
		onArtifactsRetained?: (cleanup: () => Promise<void>) => void,
		tools?: TextTap,
		onWakeJob?: (update: WakeJobUpdate) => void,
	): Promise<AgentToolResult<TaskToolDetails>> {
		const startTime = Date.now();
		const assignment = spawnAssignment(params);
		const context = this.#isBatchEnabled() ? params.context?.trim() || undefined : undefined;
		let latestProgress: AgentProgress | undefined;
		try {
			const execution = await runStructuredSubagent({
				session: this.session,
				invocationKind: "task",
				assignment,
				context,
				steps: params.steps,
				agent: params.agent,
				...spawnModelFields(params),
				...this.#resultParams(params),
				...this.#effortParams(params),
				solutionSpace: params.solutionSpace,
				...(params.tools?.length
					? {
							customTools: createEvalCustomTools(
								this.session,
								await describeEvalTools(this.session, params.tools, signal),
							),
						}
					: {}),
				// `name` is the spawn handle: keep it for id allocation when this
				// path did not pre-reserve one. Do not treat it as a HUD description.
				identity: { id: preAllocatedId, label: params.name },
				index: spawnIndex,
				parentToolCallId: toolCallId,
				detached,
				// Detached (async) spawns advertise `agent://<id>` handles in the
				// eventual async-result delivery, which can land well after this
				// call returns. Without this, a temporary (in-memory session)
				// artifacts directory is deleted immediately on completion and the
				// advertised URL 404s by the time delivery happens.
				retainArtifacts: detached,
				...(onArtifactsRetained ? { onArtifactsRetained } : {}),
				invokedAt: launchTiming?.invokedAt,
				acquiredAt: launchTiming?.acquiredAt,
				...this.#sessionRunParams(params),
				signal,
				...(tools ? { onToolResult: (result: SubagentToolResult) => appendToolResult(tools, result) } : {}),
				...(onWakeJob ? { onWakeJob } : {}),
				onProgress: progress => {
					latestProgress = { ...progress, recentTools: progress.recentTools.slice() };
					onUpdate?.({
						content: [{ type: "text", text: `Running agent ${progress.id}...` }],
						details: {
							projectAgentsDir: null,
							results: [],
							totalDurationMs: Date.now() - startTime,
							progress: [latestProgress],
						},
					});
				},
			});
			return this.#buildResultPayload(
				execution.result,
				execution.policy.discovery.projectAgentsDir,
				Date.now() - startTime,
				execution.mergeSummary,
			);
		} catch (error) {
			const message = error instanceof StructuredSubagentError ? error.message : String(error);
			// A child that finished before the failure keeps its exit status,
			// usage, and artifact path. `error` is set so nothing reads a zero
			// exit code as a completed run.
			const settled = error instanceof StructuredSubagentError ? error.result : undefined;
			const cause = error instanceof StructuredSubagentError ? error.cause : undefined;
			const salvaged = settled
				? {
						...settled,
						error: settled.error ?? (cause instanceof Error ? cause.message : message),
					}
				: undefined;
			return {
				content: [{ type: "text", text: `Task execution failed: ${message}` }],
				isError: true,
				details: {
					projectAgentsDir: null,
					results: salvaged ? [salvaged] : [],
					totalDurationMs: Date.now() - startTime,
					...(salvaged?.usage ? { usage: salvaged.usage } : {}),
					...(salvaged?.outputPath ? { outputPaths: [salvaged.outputPath] } : {}),
					...(latestProgress ? { progress: [latestProgress] } : {}),
				},
			};
		}
	}

	/** Build the tool result (summary text + details) for a settled run. */
	#buildResultPayload(
		result: SingleResult,
		projectAgentsDir: string | null,
		totalDurationMs: number,
		mergeSummary: string,
	): AgentToolResult<TaskToolDetails> {
		const summary = formatTaskResultSummary(result, { totalDurationMs, mergeSummary });
		return {
			content: [{ type: "text", text: summary }],
			details: {
				projectAgentsDir,
				results: [result],
				totalDurationMs,
				usage: result.usage,
				outputPaths: result.outputPath ? [result.outputPath] : undefined,
			},
		};
	}
}

subprocessToolRegistry.register<TaskToolDetails>("task", {
	extractData: event => (isTaskToolDetails(event.result?.details) ? event.result.details : undefined),
});
