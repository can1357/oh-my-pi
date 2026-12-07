/**
 * Shared policy resolution and execution for task and eval subagents.
 *
 * The two public frontends deliberately retain their presentation concerns, but
 * every decision that affects what a child may run lives here.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { logger, prompt, Snowflake } from "@oh-my-pi/pi-utils";
import { shortenPath } from "../utils/render-utils";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import {
	resolveAgentModelSelection,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	getModelMatchPreferences,
	resolveModelOverride,
} from "../config/model-resolver";
import { type OAuthAccountPools, validateAgentAccountPools } from "../config/account-pools";
import {
	type CompactionThresholdPair,
	validateAgentCompactionThresholdOverrides,
} from "../config/compaction-threshold";
import { type ServiceTierInheritSettingValue, validateAgentServiceTierOverrides } from "../config/service-tier";
import type { Settings } from "../config/settings";
import { isProviderEnabled } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { registerArtifactsDir } from "../internal-urls/registry-helpers";
import { setLiveExternalAgentArtifactCleanup } from "./runtime/live-handles";
import { writeAgentArtifactsOwner } from "./runtime/output-owners";
import { MCPManager } from "../mcp/manager";
import { loadOverallPlanReference } from "../plan-mode/plan-handoff";
import planModeSubagentPrompt from "../prompts/system/plan-mode-subagent.md" with { type: "text" };
import subagentUserPromptTemplate from "../prompts/system/subagent-user-prompt.md" with { type: "text" };
import isolationRecoveryHintTemplate from "../prompts/tools/isolation-recovery-hint.md" with { type: "text" };
import salvagedChildHintTemplate from "../prompts/tools/salvaged-child-hint.md" with { type: "text" };
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { journalCompletion } from "../session/model-usage-journal";
import { AUTO_THINKING, type TaskEffort } from "../thinking/levels";
import type { ToolSession } from "../tools";
import { owningSessionId } from "../tools/session-id";
import { isSessionIrcEnabled } from "../irc/messaging";
import { buildOutputValidator } from "../tools/output-schema-validator";
import { trackLateCleanup } from "../utils/late-cleanup";
import { type DiscoveryResult, discoverAgents, getAgent } from "./discovery";
import { renderStepPrompts } from "./steps";
import {
	type ExecutorOptions,
	runSubprocess,
	type SubagentToolResult,
	usesYield,
	type WakeJobUpdate,
} from "./executor";
import {
	applyEligibleNestedPatches,
	type IsolationContext,
	makeIsolationCommitMessage,
	mergeIsolatedChanges,
	nativeWorkspace,
	type OpenWorkspace,
	persistNestedPatches,
	prepareIsolationContext,
	renderIsolationSummary,
	runIsolatedSubprocess,
} from "./isolation-runner";
import { AgentOutputManager } from "./output-manager";
import { ovnfsWorkspace } from "./ovnfs";
import { spawnRootSessionId } from "./root-session";
import { resolveSpawnPolicy, spawnDenial } from "./spawn-policy";
import type { AgentDefinition } from "./types";
import type {
	AgentProgress,
	SingleResult,
	StructuredSubagentSchemaMode,
	StructuredSubagentSchemaSource,
} from "./task-details";
import type { WorkPoolYieldItem } from "./workpool-yield";
import { parseIsolationBackend } from "./worktree";

import {
	cfgIsolationBackend,
	cfgTaskAgentAccountPools,
	cfgTaskAgentCompactionThresholdOverrides,
	cfgTaskAgentModelOverrides,
	cfgTaskAgentServiceTierOverrides,
	cfgTaskDisabledAgents,
	cfgTaskIsolationApply,
	cfgTaskIsolationEnabled,
	cfgTaskIsolationMerge,
	cfgTaskMaxRuntimeMs,
	cfgTaskPerCallModel,
	ovnfsCommand,
	perCallModelEnabled,
} from "./settings";
import { createExternalAgentControl } from "./runtime/agent-control";
import { isMainThread } from "../thread/identity";
import { TaskRuntimeRegistry } from "./runtime/registry";
import { assertExternalFeatureSupport, runExternalSubagent } from "./runtime/external-runner";
import { allowExternalPlanMode, resolveTaskRuntimeModel, resolveTaskRuntimeSelection } from "./runtime/selection";
import { type TaskRuntimeCapabilities, type TaskRuntimeProfile, TaskRuntimeError } from "./runtime/types";
import {
	assertPerCallModelApproved,
	parentModelGrantPattern,
	PerCallModelError,
	type PerCallModelGrants,
} from "./model-approval";

/** A selected schema paired with its source and enforcement mode. */
export interface StructuredSubagentSchemaResolution {
	schema: unknown;
	source: StructuredSubagentSchemaSource;
	mode: StructuredSubagentSchemaMode;
	outputSchemaOverridesAgent: boolean;
}

/** Isolation controls shared by the task and eval surfaces. */
export interface StructuredSubagentIsolationControls {
	requested?: boolean;
	merge?: "patch" | "branch";
	apply?: boolean;
}

/** Identity and presentation metadata supplied by the calling surface. */
export interface StructuredSubagentIdentity {
	/** A previously reserved output/registry id. */
	id?: string;
	/** Stable user-facing label used when allocating a new id. */
	label?: string;
}

/** One normalized child invocation. */
export interface StructuredSubagentRequest {
	session: ToolSession;
	invocationKind: "task" | "eval";
	assignment: string;
	context?: string;
	/**
	 * Ordered stages sent instead of `assignment`, one prompt per delivered stage (see `./steps`);
	 * `assignment` then only labels and displays the run (`renderStepsBrief`).
	 */
	steps?: string[];
	agent?: string;
	/**
	 * Model chosen by host code (SDK callers, `omp cleanse --model`).
	 * Not gated by `task.perCallModel`.
	 */
	model?: string | string[];
	/**
	 * Per-call `model` from the model-facing surfaces (task items, eval `agent()`
	 * and `workpool()`): gated by `task.perCallModel`, exact-only, and limited to
	 * operator-approved models.
	 */
	perCallModel?: string;

	/** Presence, rather than truthiness, makes this the highest-priority schema. */
	outputSchema?: unknown;
	schemaMode?: StructuredSubagentSchemaMode;
	/**
	 * `false` = ignore caller, agent, and session output schemas (`task.structured`
	 * off); an agent declaring `structured: true` keeps them. Default `true`.
	 * Without a resolved schema the child has no `yield` tool and its final
	 * assistant message is its result.
	 */
	structured?: boolean;
	/** Per-spawn thinking effort mapped onto the resolved model's supported range; overrides the agent's default selector. */
	effort?: TaskEffort;
	/** Caller's description of how open-ended the work is; steers the child's `auto` thinking classification. */
	solutionSpace?: string;
	identity?: StructuredSubagentIdentity;
	index?: number;
	parentToolCallId?: string;
	detached?: boolean;
	invokedAt?: number;
	acquiredAt?: number;
	isolation?: StructuredSubagentIsolationControls;
	/** The parent agent name forbidden from recursively spawning itself. */
	blockedAgent?: string;
	/**
	 * Registry id of the spawner when it is not `session`'s own agent. A
	 * remote runtime dispatching a native child sets this to its live agent
	 * id so the child's registry parent reflects the authenticated caller.
	 */
	parentAgentId?: string;
	/**
	 * Absolute task depth of the spawner when it is not `session.taskDepth`.
	 * A remote runtime passes its own depth so the native depth guard counts
	 * the remote generation instead of restarting from its OMP parent.
	 */
	taskDepth?: number;
	/**
	 * Agent-name chain from the task-tree root to the spawner. Used to reject
	 * a spawn that would re-enter an agent already in the chain, including
	 * across the external → native boundary where no process environment
	 * records the recursion label.
	 */
	agentAncestry?: readonly string[];
	/**
	 * True when the caller descends from an external task runtime. Its spawns
	 * may start only native OMP agents, enforced at policy resolution.
	 */
	externalOrigin?: boolean;
	/**
	 * Called once this spawn passed preflight, owns an id, and is about to
	 * dispatch. A caller reporting admission (agent-control `task`) resolves
	 * `spawned` here; any earlier rejection rejects the spawn instead.
	 */
	onAdmitted?: () => void;
	/** Preserve a completed temporary artifacts directory for an agent:// handle. */
	retainArtifacts?: boolean;
	/**
	 * Caller-held global id reservation for an external spawn. The caller uses
	 * the same id for its published job/progress identity; core must not suffix
	 * it a second time. Released after admission or on terminal failure.
	 */
	externalIdReservation?: ExternalAgentIdReservation;
	/** This spawn began as a speculative launch; external runtimes fail closed here too. */
	speculative?: boolean;
	/**
	 * Invoked instead of immediate cleanup when a temporary artifacts
	 * directory is retained (`retainArtifacts`). Callers that outlive this
	 * call — e.g. an async job body — take ownership of the returned
	 * disposal closure and MUST eventually run it once the retained handle
	 * is no longer needed, or the directory leaks for the process lifetime.
	 */
	onArtifactsRetained?: (cleanup: () => Promise<void>) => void;
	/** Task UI agents keep live registry references; eval one-shots normally do not. */
	keepAlive?: boolean;
	/** Task frontends may inherit LSP; eval frontends normally set this false. */
	enableLsp?: boolean;
	/** Explicitly pass false for plan mode or invocation kinds that must not use IRC. */
	enableIrc?: boolean;
	/** `0` disables executor wall-clock timeout. Undefined inherits settings. */
	maxRuntimeMs?: number;
	/** Kernel-defined tools explicitly exposed to this child. */
	customTools?: CustomTool[];
	/** Workpool items accepted by the child yield tool during this turn. */
	workPoolYieldItems?: WorkPoolYieldItem[];
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	/** See {@link ExecutorOptions.onToolResult}. */
	onToolResult?: (result: SubagentToolResult) => void;
	/** See {@link ExecutorOptions.onWakeJob}. */
	onWakeJob?: (update: WakeJobUpdate) => void;
}

/** A normalized preflight result, reusable by tests and adapters. */
export interface EffectiveSubagentPolicy {
	discovery: DiscoveryResult;
	agentName: string;
	agent: AgentDefinition;
	effectiveAgent: AgentDefinition;
	modelOverride?: string[];
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	/** Extension routing note explaining a `before_subagent_spawn` model replacement. */
	modelRoute?: string;
	/** The agent's tagged tier, else its exact-name `task.agentServiceTierOverrides` entry; applied after model resolution. */
	serviceTierOverride?: ServiceTierInheritSettingValue;
	/** Exact-name entry normalized to both child compaction threshold fields. */
	compactionThresholdOverride?: CompactionThresholdPair;
	/** Exact-name `task.agentAccountPools` entry: the only OAuth accounts the child may use, per listed provider. */
	oauthAccountPools?: OAuthAccountPools;
	/** Absent for a per-call `model`: a requested model that cannot run fails instead of falling back to the parent's. */
	parentActiveModelPattern?: string;
	/** Whether the child gets the `yield` tool: exactly when {@link schema} resolved one (see {@link usesYield}). */
	structured: boolean;
	/** Present for a per-call `model`: every model the child sends to must stay approved by these grants. */
	perCallModelGrants?: PerCallModelGrants;
	schema: StructuredSubagentSchemaResolution;
	planMode: boolean;
	isIsolated: boolean;
	mergeMode: "patch" | "branch";
	applyChanges: boolean;
	enableLsp: boolean;
	enableIrc: boolean;
	/** Caller `effort` hint to apply; dropped when the agent's level comes from the user's `^model:level` tag. */
	effort?: TaskEffort;
	/** Selected runtime id; `"omp"` for every native agent. */
	runtimeId: string;
	/** `task.runtimes` profile backing the selected runtime, if the selection named one. */
	runtimeProfile?: TaskRuntimeProfile;
	/** Opaque remote model selector, resolved without the OMP ModelRegistry. */
	runtimeModel?: string;
	runtimeCapabilities: TaskRuntimeCapabilities;
	/** True when the selected runtime is an extension-provided external runtime. */
	external: boolean;
	/** Registration generation the run was admitted against. */
	runtimeGeneration: number;
	/** Aborted when the selected registration is unloaded, replaced, or suspended. */
	runtimeSignal: AbortSignal;
}

/** Settled child execution plus data needed by the frontends' own rendering. */
export interface StructuredSubagentResult {
	result: SingleResult;
	policy: EffectiveSubagentPolicy;
	mergeSummary: string;
	changesApplied: boolean | null;
	artifactsDir: string;
	temporaryArtifacts: boolean;
}

/** Machine-readable failure category so adapters can retain their native errors. */
export class StructuredSubagentError extends Error {
	readonly kind: "preflight" | "isolation" | "execution";
	/** The child's settled result, when the child finished before a later step failed. */
	readonly result?: SingleResult;

	constructor(
		kind: "preflight" | "isolation" | "execution",
		message: string,
		options?: ErrorOptions & { result?: SingleResult },
	) {
		super(message, options);
		this.name = "StructuredSubagentError";
		this.kind = kind;
		this.result = options?.result;
	}
}

const PLAN_MODE_TOOLS = ["read", "grep", "glob", "web_search"] as const;

/** Stands in for the assignment while the template is formatted; `format()` leaves it untouched. */
const ASSIGNMENT_SLOT = "\u0000assignment\u0000";

/**
 * Render the subagent user prompt. Only the template is formatted: the assignment is inserted
 * afterwards with its interior whitespace intact (paragraph breaks, Markdown hard breaks, table
 * padding), so inline and file-backed instructions reach the subagent identically.
 */
export function renderSubagentUserPrompt(assignment: string): string {
	return prompt
		.render(subagentUserPromptTemplate, { assignment: ASSIGNMENT_SLOT })
		.replace(ASSIGNMENT_SLOT, () => assignment.trim().replace(/\r\n?/g, "\n"));
}

/**
 * The prompts a spawn goes out in: `task` first, then the executor sends each later `steps` prompt
 * once the previous one was delivered. A lone step is the whole assignment: it goes out verbatim,
 * without step framing or the assignment wrapper.
 */
function spawnPrompts(
	request: StructuredSubagentRequest,
	structured: boolean,
): Pick<ExecutorOptions, "task" | "steps"> {
	const steps = request.steps ?? [];
	if (steps.length === 1) return { task: steps[0].trim().replace(/\r\n?/g, "\n") };
	if (steps.length === 0) return { task: renderSubagentUserPrompt(request.assignment) };
	const prompts = renderStepPrompts(steps, structured);
	return { task: renderSubagentUserPrompt(prompts[0]), steps: prompts };
}

function trimToUndefined(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed || undefined;
}

function resolveSchema(
	request: StructuredSubagentRequest,
	agent: AgentDefinition,
	schemasAllowed: boolean,
): StructuredSubagentSchemaResolution {
	const mode = request.schemaMode ?? request.session.outputSchemaMode ?? "permissive";
	if (!schemasAllowed) {
		return { schema: undefined, source: "none", mode, outputSchemaOverridesAgent: false };
	}
	if (Object.hasOwn(request, "outputSchema")) {
		return { schema: request.outputSchema, source: "caller", mode, outputSchemaOverridesAgent: true };
	}
	if (agent.output !== undefined) {
		return { schema: agent.output, source: "agent", mode, outputSchemaOverridesAgent: false };
	}
	if (request.session.outputSchema !== undefined) {
		return { schema: request.session.outputSchema, source: "session", mode, outputSchemaOverridesAgent: false };
	}
	return { schema: undefined, source: "none", mode, outputSchemaOverridesAgent: false };
}

function createPlanModeAgent(agent: AgentDefinition): AgentDefinition {
	const tools = [...PLAN_MODE_TOOLS, ...(agent.tools ?? []).filter(tool => tool === "ast_grep")];
	return {
		...agent,
		systemPrompt: `${planModeSubagentPrompt}\n\n${agent.systemPrompt}`,
		tools,
		spawns: undefined,
		prewalk: undefined,
	};
}

function assertPlanControlsAllowed(request: StructuredSubagentRequest, planMode: boolean): void {
	if (!planMode) return;
	if (request.customTools?.length) {
		throw new StructuredSubagentError("preflight", "Eval-defined tools are unavailable in plan mode.");
	}
	const isolation = request.isolation;
	if (
		isolation &&
		(Object.hasOwn(isolation, "requested") || Object.hasOwn(isolation, "apply") || Object.hasOwn(isolation, "merge"))
	) {
		throw new StructuredSubagentError(
			"preflight",
			"Subagent isolation, apply, and merge controls are unavailable in plan mode.",
		);
	}
}

/** The per-call gate's refusal for `invocationKind` calls, or `undefined` when `task.perCallModel` allows them. */
function perCallModelDisabledReason(settings: Settings, invocationKind: "task" | "eval"): string | undefined {
	if (perCallModelEnabled(settings, invocationKind)) return undefined;
	const mode = cfgTaskPerCallModel.get(settings);
	const operatorMode = cfgTaskPerCallModel.get(settings.grantAuthority());
	// Project settings can turn the gate off but never on, so name both values when they differ.
	const setting = mode === operatorMode ? mode : `${operatorMode}, project: ${mode}`;
	return `Per-call model is disabled for ${invocationKind} calls (task.perCallModel: ${setting}). Omit model to use the agent's configured model.`;
}

/**
 * A blank `model` is absence, not a selector: callers that emit JSON pad optional
 * fields with `""` or `[]`, and whitespace alone names no model.
 */
export function normalizeModelSelector<T>(model: T): T | undefined {
	if (typeof model === "string") return model.trim() === "" ? undefined : model;
	return Array.isArray(model) && model.length === 0 ? undefined : model;
}

/**
 * Why a per-call `model` cannot be used before dispatch: the `task.perCallModel` gate first, so a
 * caller is never told to fix a selector it may not send, then anything but one exact
 * `provider/model-id[:level]` selector. `undefined` when there is no problem.
 */
export function invalidModelSelectorReason(
	model: unknown,
	label: string,
	gate: { settings: Settings; invocationKind: "task" | "eval"; opaqueSelector?: boolean },
): string | undefined {
	if (normalizeModelSelector(model) === undefined) return undefined;
	const disabled = perCallModelDisabledReason(gate.settings, gate.invocationKind);
	if (disabled) return disabled;
	// External runtimes select models themselves: a plain `gemini-3-flash`
	// is an opaque remote id, not a malformed OMP `provider/model` selector.
	if (gate.opaqueSelector) return undefined;
	if (
		typeof model !== "string" ||
		!/^[^\s/@,*?[\]{}]+\/[^\s,*?{}]+$/.test(model.trim()) ||
		// Settings make a legacy `pi/<custom role>` alias read as the role it names.
		resolveExplicitModelRole(model.trim(), gate.settings) !== undefined
	) {
		return `${label} has an invalid \`model\` value ${JSON.stringify(model)}. Use one exact provider/model-id selector, optionally followed by a supported :level. Role aliases, patterns, and candidate arrays are not accepted.`;
	}
	return undefined;
}

/** Gate, validate and approve a per-call `model`; returns the grants the running child stays held to. */
function preflightPerCallModel(
	request: StructuredSubagentRequest,
	selector: unknown,
	agent: AgentDefinition,
	hasModelOverride: boolean,
	userTaggedEffort: boolean,
	parentModelPattern: string | undefined,
): PerCallModelGrants {
	const { settings, modelRegistry } = request.session;
	const fail = (message: string): never => {
		throw new StructuredSubagentError("preflight", message);
	};
	if (request.model !== undefined) fail("A call cannot supply both a host model and a per-call model.");
	const disabled = perCallModelDisabledReason(settings, request.invocationKind);
	if (disabled) fail(disabled);
	if (hasModelOverride) {
		fail(
			`Per-call model conflicts with task.agentModelOverrides for agent "${agent.name}". Omit model to use the configured override.`,
		);
	}
	if (userTaggedEffort) {
		fail(
			`Per-call model conflicts with the user's \`^model:level\` tag for agent "${agent.name}". Omit model to use the tagged model and effort.`,
		);
	}
	const selectorProblem = invalidModelSelectorReason(selector, "The call", {
		settings,
		invocationKind: request.invocationKind,
	});
	if (selectorProblem) fail(selectorProblem);
	const perCallModel = selector as string;
	const grants: PerCallModelGrants = {
		settings,
		agentName: agent.name,
		agentModel: agent.model,
		agentSource: agent.source,
		parentModelPattern,
		matchPreferences: structuredClone(getModelMatchPreferences(settings.grantAuthority())),
	};
	// A cold registry is checked again in the executor once models are loaded.
	const available = modelRegistry?.getAvailable("all");
	if (!modelRegistry || !available?.length) return grants;
	const model = resolveModelOverride([perCallModel], { getAvailable: () => available }, settings, {
		exactOnly: true,
	}).model;
	// Discovery still running may add it; the executor checks again once the refresh settles.
	if (!model && modelRegistry.isBackgroundRefreshPending()) return grants;
	if (!model || modelKind(model) !== "chat") {
		throw new StructuredSubagentError(
			"preflight",
			model
				? `\`model\` ${JSON.stringify(perCallModel)} is a ${modelKind(model)} model; a subagent needs a chat model.`
				: `No available model matches \`model\` ${JSON.stringify(perCallModel)}. Use the exact provider/model-id and a supported thinking level. Stop and report an unavailable model instead of substituting another or dropping \`model\`.`,
		);
	}
	try {
		assertPerCallModelApproved(model, grants, modelRegistry);
	} catch (error) {
		if (error instanceof PerCallModelError) fail(error.message);
		throw error;
	}
	return grants;
}

/**
 * In-flight agent discovery, keyed by resolved cwd, the effective extension
 * roots and the provider/source toggles `discoverAgents` consults. Concurrent
 * preflights (task batch items, eval `agent()` fan-out) share one disk scan;
 * the entry is dropped when the scan settles, so any later call rescans and
 * policy resolution stays as fresh as before. A toggle flipped mid-scan changes
 * the key, so later callers rescan under the new policy. The live
 * `discoverAgents` binding is part of the entry so spies swapped mid-flight
 * never receive a stale result.
 */
const inflightDiscovery = new Map<string, { fn: typeof discoverAgents; promise: Promise<DiscoveryResult> }>();

function discoverAgentsShared(cwd: string, extensionRoots?: EffectiveExtensionRoots): Promise<DiscoveryResult> {
	const fn = discoverAgents;
	const policy = [isProviderEnabled("omp-plugins"), isProviderEnabled("claude-plugins")].join(",");
	const key = `${path.resolve(cwd)}\0${policy}\0${JSON.stringify(extensionRoots ?? null)}`;
	const existing = inflightDiscovery.get(key);
	if (existing && existing.fn === fn) return existing.promise;
	const promise = fn(cwd, undefined, extensionRoots);
	const entry = { fn, promise };
	inflightDiscovery.set(key, entry);
	const clear = () => {
		if (inflightDiscovery.get(key) === entry) inflightDiscovery.delete(key);
	};
	promise.then(clear, clear);
	return promise;
}

/**
 * Resolve every policy shared by task and eval before allocating artifacts or
 * dispatching work. Callers translate {@link StructuredSubagentError} into
 * their own wire-level error surface.
 */
export async function resolveEffectiveSubagentPolicy(
	request: StructuredSubagentRequest,
): Promise<EffectiveSubagentPolicy> {
	// A per-call model is approved against the operator settings behind any overlay, so reload those too.
	await request.session.settings.reloadFromDisk({
		includeParents: request.perCallModel !== undefined,
	});
	const spawnPolicy = resolveSpawnPolicy(request.session.getSessionSpawns());
	const agentName = request.agent?.trim() || spawnPolicy.defaultAgent;
	const planMode = request.session.getPlanModeState?.()?.enabled === true;
	assertPlanControlsAllowed(request, planMode);
	const ancestry = [...new Set([...(request.session.agentAncestry ?? []), ...(request.agentAncestry ?? [])])];
	if (ancestry.includes(agentName)) {
		throw new StructuredSubagentError(
			"preflight",
			`Cannot spawn "${agentName}": it is already in this task's agent chain (recursion prevention). Use a different agent type.`,
		);
	}
	const denial = spawnDenial(request.session, agentName, request.blockedAgent, request.taskDepth);
	if (denial) throw new StructuredSubagentError("preflight", denial);

	const discovery = await discoverAgentsShared(request.session.cwd, request.session.effectiveExtensionRoots?.());
	const sessionAgents = request.session.getSessionAgents?.() ?? [];
	const agents = [...discovery.agents, ...sessionAgents];
	const agent = getAgent(agents, agentName);
	if (!agent) {
		const available = agents.map(candidate => candidate.name).join(", ") || "none";
		const searched = discovery.searchedDirs?.map(dir => shortenPath(dir)).join(", ") || "none";
		throw new StructuredSubagentError(
			"preflight",
			`Unknown agent "${agentName}". Available: ${available}. Searched: ${searched}`,
		);
	}
	const disabledAgents = cfgTaskDisabledAgents.get(request.session.settings);
	if (disabledAgents.includes(agentName)) {
		const enabled = agents
			.filter(candidate => !disabledAgents.includes(candidate.name))
			.map(candidate => candidate.name);
		throw new StructuredSubagentError(
			"preflight",
			`Agent "${agentName}" is disabled in settings. Enable it via /agents, or use a different agent type.${enabled.length > 0 ? ` Available: ${enabled.join(", ")}` : ""}`,
		);
	}
	const effectiveAgent = planMode ? createPlanModeAgent(agent) : agent;
	// An agent declaring `structured: true` keeps its result contract when the caller opts out (`task.structured` off).
	const schema = resolveSchema(
		request,
		effectiveAgent,
		request.structured !== false || effectiveAgent.structured === true,
	);
	const structured = usesYield(schema.schema);
	if (schema.source === "caller" || (schema.source !== "none" && schema.mode === "strict")) {
		const { error } = buildOutputValidator(schema.schema);
		if (error) {
			const scope =
				schema.source === "caller" ? (schema.mode === "strict" ? "strict caller" : "caller") : "strict effective";
			throw new StructuredSubagentError("preflight", `Invalid ${scope} output schema: ${error}`);
		}
	}
	const agentModelOverrides = cfgTaskAgentModelOverrides.get(request.session.settings);
	const agentServiceTierOverrides = validateAgentServiceTierOverrides(
		cfgTaskAgentServiceTierOverrides.get(request.session.settings),
	);
	const serviceTierOverride =
		agent.serviceTier ??
		(Object.hasOwn(agentServiceTierOverrides, agentName) ? agentServiceTierOverrides[agentName] : undefined);
	const compactionThresholdOverrides = validateAgentCompactionThresholdOverrides(
		cfgTaskAgentCompactionThresholdOverrides.get(request.session.settings),
	);
	const compactionThresholdOverride = Object.hasOwn(compactionThresholdOverrides, agentName)
		? compactionThresholdOverrides[agentName]
		: undefined;
	const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(request.session.settings));
	const oauthAccountPools = Object.hasOwn(agentAccountPools, agentName) ? agentAccountPools[agentName] : undefined;
	const userTaggedEffort =
		sessionAgents.includes(agent) &&
		agent.thinkingLevel !== undefined &&
		agent.thinkingLevel !== AUTO_THINKING &&
		agent.model?.[0]?.endsWith(`:${agent.thinkingLevel}`) === true;
	const selection = resolveTaskRuntimeSelection(
		request.session.settings,
		effectiveAgent,
		request.session.taskRuntimeRegistry ?? TaskRuntimeRegistry.global(),
	);
	const external = selection.external;
	if (external && !isMainThread()) {
		throw new StructuredSubagentError(
			"preflight",
			`External task runtime "${selection.runtimeId}" cannot run on a subagent worker thread; core cannot route its mailbox, cancellation, or live handles across threads. Run the task from the main session.`,
		);
	}
	if (external && (request.externalOrigin === true || request.session.externalOrigin === true)) {
		throw new StructuredSubagentError(
			"preflight",
			`Cannot start external runtime "${selection.runtimeId}" from an agent below an external runtime; agent_task may start only native OMP agents (cycle guard: external → OMP → external).`,
		);
	}
	const perCallSelector: unknown = request.perCallModel;
	let perCallModelGrants: PerCallModelGrants | undefined;
	let parentActiveModelPattern: string | undefined;
	let modelOverride: string[] | undefined;
	let modelRole: string | undefined;
	let runtimeModel: string | undefined;
	if (external) {
		// Never resolve a remote selector through OMP's registry or role aliases.
		modelOverride = undefined;
		modelRole = undefined;
		parentActiveModelPattern = undefined;
		runtimeModel = resolveTaskRuntimeModel({
			selection,
			agent: effectiveAgent,
			explicitModel: request.perCallModel ?? request.model,
		});
	} else {
		const parentActiveModel = request.session.getActiveModel?.();
		perCallModelGrants =
			perCallSelector === undefined
				? undefined
				: preflightPerCallModel(
						request,
						perCallSelector,
						agent,
						Object.hasOwn(agentModelOverrides, agentName),
						userTaggedEffort,
						// A multi-upstream or otherwise richer parent route cannot grant a simpler selector.
						parentActiveModel
							? parentModelGrantPattern(parentActiveModel)
							: request.session.getActiveModelString?.(),
					);
		parentActiveModelPattern = perCallModelGrants ? undefined : request.session.getActiveModelString?.();
		const modelResolution = {
			requestModel: request.model,
			settingsOverride: agentModelOverrides[agentName],
			agentModel: effectiveAgent.model,
			settings: request.session.settings,
			activeModelPattern: parentActiveModelPattern,
			fallbackModelPattern: request.session.getModelString?.(),
		};
		// Role identity and patterns come from one call so they cannot be derived
		// from different sources: the expansion below discards the alias, and the
		// child's inherited retry-fallback chain is keyed off the role. A per-call
		// model is already one exact selector and stays literal, never a role alias.
		({ patterns: modelOverride, role: modelRole } = perCallModelGrants
			? { patterns: [(perCallSelector as string).trim()], role: undefined }
			: resolveAgentModelSelection(modelResolution));
	}
	const isolationEnabled = cfgTaskIsolationEnabled.get(request.session.settings);
	const isIsolated = request.isolation?.requested === true;
	if (isIsolated && !isolationEnabled) {
		throw new StructuredSubagentError(
			"preflight",
			"Subagent isolated execution requires task.isolation.enabled; it is currently false.",
		);
	}
	const policy: EffectiveSubagentPolicy = {
		discovery,
		agentName,
		agent,
		effectiveAgent,
		modelOverride,
		modelRole,
		serviceTierOverride,
		compactionThresholdOverride,
		oauthAccountPools,
		parentActiveModelPattern,
		perCallModelGrants,
		structured: external ? false : structured,
		schema,
		planMode,
		isIsolated,
		mergeMode: request.isolation?.merge ?? cfgTaskIsolationMerge.get(request.session.settings),
		applyChanges:
			request.isolation?.apply ??
			(request.invocationKind === "task" ? cfgTaskIsolationApply.get(request.session.settings) : true),
		enableLsp: !external && !planMode && (request.enableLsp ?? request.session.enableLsp ?? true),
		enableIrc: external
			? false
			: !planMode &&
				(request.enableIrc ?? (request.session.enableIrc !== false && isSessionIrcEnabled(request.session))),
		effort: userTaggedEffort ? undefined : request.effort,
		runtimeId: selection.runtimeId,
		runtimeProfile: selection.profile,
		runtimeModel,
		runtimeCapabilities: selection.capabilities,
		external,
		runtimeGeneration: selection.runtimeGeneration,
		runtimeSignal: selection.runtimeSignal,
	};
	if (external) {
		assertExternalFeatureSupport(
			request,
			policy,
			request.perCallModel ?? request.model,
			allowExternalPlanMode(request.session.settings, policy.runtimeCapabilities),
		);
		const preflight = selection.runtime.preflight?.({
			agentName,
			cwd: request.session.cwd,
			profile: selection.profile,
			runtimeModel,
			planMode: policy.planMode,
			isolated: policy.isIsolated,
			maxRuntimeMs: request.maxRuntimeMs ?? 0,
		});
		if (preflight) {
			const signal = selection.runtimeSignal
				? request.signal
					? AbortSignal.any([request.signal, selection.runtimeSignal])
					: selection.runtimeSignal
				: request.signal;
			let onAbort: (() => void) | undefined;
			const aborted = new Promise<never>((_, reject) => {
				onAbort = () =>
					reject(
						new StructuredSubagentError(
							"preflight",
							"External runtime preflight was cancelled before it settled.",
						),
					);
				if (signal?.aborted) {
					onAbort();
					return;
				}
				signal?.addEventListener("abort", onAbort, { once: true });
			});
			try {
				await Promise.race([preflight, aborted]);
			} finally {
				if (signal && onAbort) signal.removeEventListener("abort", onAbort);
				if (signal?.aborted) void preflight.catch(() => {});
			}
		}
	}
	return policy;
}

/**
 * Fire `before_subagent_spawn` for an actual child dispatch. Kept out of
 * {@link resolveEffectiveSubagentPolicy} because frontends run that as a
 * side-effect-free preflight too; stateful routing handlers must see exactly
 * one event per spawned child.
 */
async function applySpawnHook(
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
): Promise<EffectiveSubagentPolicy> {
	const emit = request.session.emitBeforeSubagentSpawn;
	if (!emit) return policy;
	const spawnKey =
		request.identity?.id ??
		request.identity?.label ??
		(request.parentToolCallId !== undefined ? `${request.parentToolCallId}:${request.index ?? 0}` : undefined);
	const spawnResult = await emit(
		{
			type: "before_subagent_spawn",
			agent: policy.agentName,
			invocationKind: request.invocationKind,
			modelRole: policy.modelRole,
			patterns: policy.modelOverride ?? [],
			spawnKey,
			...(request.parentToolCallId !== undefined
				? { parentToolCallId: request.parentToolCallId, itemIndex: request.index ?? 0 }
				: {}),
		},
		request.signal,
	);
	if (spawnResult?.block) {
		throw new StructuredSubagentError("preflight", spawnResult.reason ?? "Subagent spawn blocked by extension.");
	}
	if (spawnResult?.model === undefined) return policy;
	const replacement = resolveConfiguredModelPatterns(spawnResult.model, request.session.settings);
	if (replacement.length === 0) return policy;
	return { ...policy, modelOverride: replacement, modelRoute: spawnResult.note };
}

/** Reserve a session-global agent id only after preflight has succeeded. */
export async function reserveStructuredSubagentId(
	session: ToolSession,
	identity: StructuredSubagentIdentity | undefined,
): Promise<string> {
	if (identity?.id) return identity.id;
	const manager =
		session.agentOutputManager ??
		new AgentOutputManager(session.getArtifactsDir ?? (() => null), { settings: session.settings });
	session.agentOutputManager ??= manager;
	return manager.allocate(identity?.label);
}

/** Caller-held global id reservation for an external handle. */
export interface ExternalAgentIdReservation {
	readonly id: string;
	release(): void;
}

/** Reserve a process-global id for an external handle; never overwrite an existing ref or caller-owned name. */
export function reserveExternalAgentId(base: string, isTaken?: (id: string) => boolean): ExternalAgentIdReservation {
	const registry = AgentRegistry.global();
	let candidate = base;
	for (let n = 2; ; n++) {
		if (isTaken?.(candidate)) {
			candidate = `${base}-${n}`;
			continue;
		}
		const token = registry.reserveLaunch(candidate);
		if (token && !registry.get(candidate)) {
			let released = false;
			return {
				id: candidate,
				release: () => {
					if (released) return;
					released = true;
					registry.releaseLaunch(candidate, token);
				},
			};
		}
		if (token) registry.releaseLaunch(candidate, token);
		candidate = `${base}-${n}`;
	}
}

interface ArtifactLease {
	sessionFile: string | null;
	artifactsDir: string;
	/** Root captured with the directory; never re-read after an await. */
	rootSessionKey: string | undefined;
	temporary: boolean;
	unregister: (() => void) | undefined;
}

async function leaseArtifacts(
	session: ToolSession,
	invocationKind: StructuredSubagentRequest["invocationKind"],
): Promise<ArtifactLease> {
	const rootSessionKey =
		spawnRootSessionId(session) ?? session.getSessionId?.() ?? session.getAgentSession?.()?.instanceKey;
	const sessionFile = session.getSessionFile();
	if (sessionFile) {
		const artifactsDir = sessionFile.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true });
		return { sessionFile, artifactsDir, rootSessionKey, temporary: false, unregister: undefined };
	}
	const artifactsDir = path.join(
		os.tmpdir(),
		`${invocationKind === "eval" ? "omp-eval-agent" : "omp-task"}-${Snowflake.next()}`,
	);
	await fs.mkdir(artifactsDir, { recursive: true });
	return {
		sessionFile: null,
		artifactsDir,
		rootSessionKey,
		temporary: true,
		unregister: registerArtifactsDir(artifactsDir),
	};
}

/**
 * Agents are rediscovered on every spawn, but the session's skill list is
 * fixed at startup. Rediscover skills once when an agent autoloads a skill the
 * session has not seen, so a skill added after startup is not silently dropped.
 */
async function refreshSkillsForAutoload(session: ToolSession, agent: AgentDefinition): Promise<void> {
	const names = agent.autoloadSkills;
	if (!names?.length || !session.refreshSkills) return;
	const known = new Set((session.skills ?? []).map(skill => skill.name));
	if (names.every(name => known.has(name))) return;
	await session.refreshSkills();
}

function resolveAutoloadSkills(session: ToolSession, agent: AgentDefinition) {
	// Skills an extension hid from this session's listing stay hidden (still loadable) in the child's.
	const hidden = session.hiddenSkillNames;
	const skills = (session.skills ?? []).map(skill =>
		hidden?.has(skill.name) && skill.hide !== true ? { ...skill, hide: true } : skill,
	);
	const autoloadSkills = agent.autoloadSkills?.length
		? agent.autoloadSkills.map(name => skills.find(skill => skill.name === name)).filter(skill => skill !== undefined)
		: [];
	return { skills, autoloadSkills };
}

function buildExecutorOptions(
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
	lease: ArtifactLease,
	id: string,
): ExecutorOptions {
	const { session } = request;
	const externalOrigin = request.externalOrigin === true || session.externalOrigin === true;
	// Keep the remote-origin chain across native generations. Untouched native
	// spawns carry no ancestry and keep their existing recursion behavior.
	const ancestryChain = [
		...(session.agentAncestry ?? []),
		...(request.agentAncestry ?? []),
		session.agentName,
		policy.agent.name,
	].filter((name): name is string => !!name);
	const agentAncestry = externalOrigin && ancestryChain.length > 0 ? [...new Set(ancestryChain)] : undefined;
	const { skills, autoloadSkills } = resolveAutoloadSkills(session, policy.agent);
	const localProtocolOptions = sessionLocalProtocolOptions(session);
	const restrictToolNames = policy.planMode || session.restrictToolNames === true;
	const enableMCP = !restrictToolNames && (session.enableMCP ?? true);
	return {
		cwd: session.cwd,
		costGate: session.costGate,
		additionalDirectories: session.additionalDirectories,
		getApiKey: session.getApiKey,
		credentialSourceSessionId: session.getCredentialSourceSessionId?.(),
		agent: policy.effectiveAgent,
		...spawnPrompts(request, policy.structured),
		assignment: request.assignment.trim(),
		context: request.context?.trim() || undefined,
		planReference: undefined,
		// Task `name` is the spawn handle (id allocation). Eval `label` is a
		// real UI description. Copy it only for eval so generateTaskLabel can run.
		description: request.invocationKind === "eval" ? trimToUndefined(request.identity?.label) : undefined,
		index: request.index ?? 0,
		parentToolCallId: request.parentToolCallId,
		detached: request.detached,
		id,
		taskDepth: request.taskDepth ?? session.taskDepth ?? 0,
		invokedAt: request.invokedAt,
		acquiredAt: request.acquiredAt,
		modelOverride: policy.modelOverride,
		modelRole: policy.modelRole,
		modelRoute: policy.modelRoute,
		serviceTierOverride: policy.serviceTierOverride,
		compactionThresholdOverride: policy.compactionThresholdOverride,
		oauthAccountPools: policy.oauthAccountPools,
		parentActiveModelPattern: policy.parentActiveModelPattern,
		parentActiveProvider: session.getActiveModel?.()?.provider,
		journalTaskLabel: journalCompletion(session.sessionManager, { purpose: "task-label" }),
		perCallModelGrants: policy.perCallModelGrants,
		callerSelectedModel:
			request.perCallModel !== undefined &&
			policy.modelOverride?.length === 1 &&
			policy.modelOverride[0] === request.perCallModel.trim(),
		thinkingLevel: policy.effectiveAgent.thinkingLevel,
		effort: policy.effort,
		solutionSpace: request.solutionSpace?.trim() || undefined,
		...(policy.schema.source === "none"
			? {}
			: {
					outputSchemaSource: policy.schema.source,
					outputSchema: policy.schema.schema,
					outputSchemaOverridesAgent: policy.schema.outputSchemaOverridesAgent,
					outputSchemaMode: policy.schema.mode,
				}),
		sessionFile: lease.sessionFile,
		persistArtifacts: !lease.temporary,
		artifactsDir: lease.artifactsDir,
		enableLsp: policy.enableLsp,
		enableIrc: policy.enableIrc,
		maxRuntimeMs: request.maxRuntimeMs,
		restrictToolNames,
		// The opt-in belongs to a restricted parent; plan mode restricting an
		// unrestricted parent's child does not admit extension tools.
		allowRestrictedExtensionTools: session.allowRestrictedExtensionTools,
		keepAlive: request.keepAlive,
		signal: request.signal,
		eventBus: session.eventBus,
		subagentEventBus: session.subagentEventBus,
		onProgress: request.onProgress,
		onToolResult: request.onToolResult,
		onAgentRegistered: request.onAdmitted,
		onWakeJob: request.onWakeJob,
		authStorage: session.authStorage,
		modelRegistry: session.modelRegistry,
		settings: session.settings,
		asyncJobManager: session.asyncJobManager,
		inheritedSessionAgents: session.getSessionAgents?.(),
		inheritedNamedSecrets: session.getNamedSecrets?.(),
		inheritedSecretKeyDir: session.secretKeyDir,
		mcpManager: enableMCP ? (session.mcpManager ?? MCPManager.instance()) : undefined,
		mcpToolScope: session.mcpToolScope,
		enableMCP,
		customTools: request.customTools,
		workPoolYieldItems: request.workPoolYieldItems,
		contextFiles: session.contextFiles,
		noContextFiles: session.noContextFiles,
		skills,
		autoloadSkills,
		workspaceTree: session.workspaceTree,
		promptTemplates: session.promptTemplates,
		rules: session.rules,
		// Root policy and module paths have separate jobs: the live policy drives
		// recursive sub-discovery; preloaded paths only avoid re-scanning/reusing
		// parent-bound extension instances while constructing the child.
		// Forward the provider itself, never bound to `session`: the child's revive
		// capture outlives its parking, so a bound copy would keep this parent's
		// whole session graph alive for as long as the child can be revived.
		extensionRoots: session.effectiveExtensionRoots,
		preloadedExtensionPaths: restrictToolNames ? [] : session.extensionPaths,
		preloadedPreparedExtensions: session.preparedExtensions,
		preloadedCustomToolPaths: restrictToolNames ? [] : session.customToolPaths,
		localProtocolOptions,
		parentArtifactManager: session.getArtifactManager?.() ?? undefined,
		parentHindsightSessionState: session.getHindsightSessionState?.(),
		parentMnemopiSessionState: session.getMnemopiSessionState?.(),
		parentTelemetry: session.getTelemetry?.(),
		parentAgentId: request.parentAgentId ?? session.getAgentId?.() ?? MAIN_AGENT_ID,
		externalOrigin,
		agentAncestry,
		rootSessionId: spawnRootSessionId(session),
		parentSessionKey: session.getAgentSession?.()?.instanceKey,
		parentPromptCacheKey: session.getPromptCacheKey?.(),
		parentServiceTier: session.getServiceTierByFamily ? (session.getServiceTierByFamily() ?? null) : undefined,
	};
}

async function loadPlanReference(
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
): Promise<{ path: string; content: string } | undefined> {
	if (policy.planMode) return undefined;
	return loadOverallPlanReference(
		request.session.getPlanReferencePath?.() ?? "local://PLAN.md",
		sessionLocalProtocolOptions(request.session),
	);
}

/**
 * Isolated runs `session` spawns work in ovnfs checkouts, which record it, when
 * `isolation.backend` is auto and ovnfs is found, else in native clones.
 */
function openIsolatedWorkspace(session: ToolSession): OpenWorkspace {
	const backend = cfgIsolationBackend.get(session.settings);
	const ovnfs = backend === "auto" ? ovnfsCommand(session.settings) : undefined;
	return ovnfs ? ovnfsWorkspace(ovnfs, owningSessionId(session)) : nativeWorkspace(parseIsolationBackend(backend));
}

function buildFailureResult(
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
	id: string,
	startedAt: number,
) {
	return (error: unknown): SingleResult => {
		const message = error instanceof Error ? error.message : String(error);
		return {
			index: request.index ?? 0,
			id,
			agent: policy.agent.name,
			agentSource: policy.agent.source,
			task: renderSubagentUserPrompt(request.assignment),
			assignment: request.assignment.trim(),
			description: request.invocationKind === "eval" ? trimToUndefined(request.identity?.label) : undefined,
			exitCode: 1,
			output: "",
			stderr: message,
			truncated: false,
			durationMs: Date.now() - startedAt,
			tokens: 0,
			requests: 0,
			modelOverride: policy.modelOverride,
			modelRole: policy.modelRole,
			error: message,
		};
	};
}

/**
 * Paths of the on-disk nested patches for `result`. The isolation runner
 * writes them before tearing the workspace down; a result that carries
 * `nestedPatches` without paths (older producers, direct callers) is written
 * here as a fallback. Returns the paths and a note when that fallback failed.
 */
async function resolveNestedPatchPaths(
	result: SingleResult,
	artifactsDir: string,
): Promise<{ paths: string[]; failure?: string }> {
	if (result.nestedPatchPaths) return { paths: result.nestedPatchPaths };
	try {
		return { paths: await persistNestedPatches(artifactsDir, result.id, result.nestedPatches ?? []) };
	} catch (error) {
		return { paths: [], failure: error instanceof Error ? error.message : String(error) };
	}
}

/** Recovery hint appended to an isolated run's failure: every preserved artifact, and the nested-persist fallback failure when there is one. */
async function isolationRecoveryHint(result: SingleResult, artifactsDir: string): Promise<string> {
	const nested = await resolveNestedPatchPaths(result, artifactsDir);
	const hint = prompt.render(isolationRecoveryHintTemplate, {
		patchPath: result.patchPath,
		nestedPatchPaths: nested.paths,
		nestedFailure: nested.failure,
		branchName: result.branchName,
	});
	return hint ? ` ${hint}` : "";
}

/**
 * Summary for an isolated run whose changes are captured but deliberately not
 * applied (`task.isolation.apply=false`). Every captured artifact is named:
 * the root patch only when it holds changes, and each nested-repo patch file,
 * so the parent knows exactly where the work lives.
 */
function describeCapturedChanges(result: SingleResult): string {
	const nestedPatchPaths = result.nestedPatchPaths ?? [];
	return renderIsolationSummary({
		kind: "captured",
		branchName: result.branchName,
		rootPatchPath: result.hasRootChanges === false ? undefined : result.patchPath,
		nestedCount: nestedPatchPaths.length || (result.nestedPatches?.length ?? 0),
		nestedPatchPaths,
	});
}

function attachStructuredOutputMetadata(result: SingleResult, schema: StructuredSubagentSchemaResolution): void {
	if (schema.source === "none") {
		delete result.structuredOutput;
		return;
	}
	if (result.structuredOutput) return;
	// The executor attaches metadata for every payload it validated, so a
	// failed run reaching here never submitted one: the model stream died, the
	// run was cancelled, or the agent exited without yielding. That is not a
	// schema verdict — `result.output` is partial prose, not a payload — and
	// labelling it "invalid" reported provider errors as schema failures with
	// the half-streamed text as the offending data (production 2026-09-21).
	if (result.exitCode !== 0) {
		result.structuredOutput = {
			source: schema.source,
			mode: schema.mode,
			status: "unavailable",
			...(result.error ? { error: result.error } : {}),
		};
		return;
	}
	let fallbackData: unknown = result.output;
	try {
		fallbackData = JSON.parse(result.output);
	} catch {}
	result.structuredOutput = {
		source: schema.source,
		mode: schema.mode,
		status: "valid",
		data: fallbackData,
		...(result.error ? { error: result.error } : {}),
	};
}

/** Name a settled child's exit status and artifact for a post-settle failure message. */
function describeSalvagedWork(result: SingleResult): string {
	const hint = prompt.render(salvagedChildHintTemplate, {
		aborted: result.aborted,
		abortReason: result.abortReason,
		exitCode: result.exitCode,
		error: result.error,
		id: result.id,
		outputPath: result.outputPath,
	});
	return `\n${hint.trim()}`;
}

/**
 * Execute a validated subagent. Preflight errors occur before any artifact
 * lease or child dispatch; callers keep responsibility for their result text.
 */
export async function runStructuredSubagent(request: StructuredSubagentRequest): Promise<StructuredSubagentResult> {
	const policy = await applySpawnHook(request, await resolveEffectiveSubagentPolicy(request));
	if (request.speculative === true && policy.external) {
		throw new StructuredSubagentError(
			"preflight",
			`External runtime "${policy.runtimeId}" cannot be launched speculatively; v1 requires the task call to commit first.`,
		);
	}
	const lease = await leaseArtifacts(request.session, request.invocationKind);
	let changesApplied: boolean | null = null;
	let mergeSummary = "";
	let requiresRecoveryArtifacts = false;
	let completedSuccessfully = false;
	let hasValidStructuredOutput = false;
	let deferredCleanup: Promise<void> | undefined;
	// Set once the child returns: every later step (structured-output
	// metadata, isolation merge, nested patch apply) can still throw, and the
	// failure must carry the exit status and artifact the child produced.
	let settled: SingleResult | undefined;
	let retainSalvagedArtifact = false;
	let id = "";
	const onSubprocessResult =
		request.invocationKind === "eval"
			? (result: SingleResult) => request.session.recordEvalSubagentUsage?.(result.usage?.output ?? 0)
			: undefined;
	try {
		if (policy.external) {
			await writeAgentArtifactsOwner(lease.artifactsDir, lease.rootSessionKey);
		}
		id = await reserveStructuredSubagentId(request.session, {
			...request.identity,
			label: request.identity?.label ?? (request.invocationKind === "eval" ? "EvalAgent" : undefined),
		});
		// External handles are process-global even though the name allocator is
		// session-local. A caller that publishes the id (the task tool) reserves
		// it before dispatch so its job/progress identity is the same as the live
		// ref; otherwise reserve here. Never suffix a caller-reserved id twice.
		let externalReservation = request.externalIdReservation;
		if (externalReservation) {
			id = externalReservation.id;
		} else if (policy.external) {
			if (request.identity?.id !== undefined) {
				throw new StructuredSubagentError(
					"preflight",
					`Task runtime changed to external after task identity "${id}" was allocated; retry the task call.`,
				);
			}
			externalReservation = reserveExternalAgentId(id);
			id = externalReservation.id;
		}
		if (!policy.external) {
			externalReservation?.release();
			externalReservation = undefined;
		}
		if (!policy.external) await refreshSkillsForAutoload(request.session, policy.agent);
		const baseOptions = buildExecutorOptions(request, policy, lease, id);
		baseOptions.onCleanupDeferred = completion => {
			deferredCleanup = completion;
		};
		if (!policy.external) baseOptions.planReference = await loadPlanReference(request, policy);
		let isolationContext: IsolationContext | null = null;
		if (policy.isIsolated) {
			try {
				isolationContext = await prepareIsolationContext(request.session.cwd);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new StructuredSubagentError(
					"isolation",
					`Isolated subagent execution could not be prepared: ${message}`,
					{ cause: error },
				);
			}
		}
		// An inline (`detached: false`) spawn keeps its parent's tool call open
		// until the child finishes: no message to the parent lands before then.
		const releaseHold =
			request.detached === false
				? (request.session.agentRegistry ?? AgentRegistry.global()).awaits.hold(
						baseOptions.parentAgentId ?? MAIN_AGENT_ID,
						[id],
						{ interruptible: false },
					)
				: undefined;
		let result: SingleResult;
		// One lifetime for the remote driver and its control plane: the
		// deadline/cancel abort closes both, so a stalled runtime cannot keep
		// admitting agent-control calls or holding a wait that outlives it.
		const lifetime = new AbortController();
		const externalDepth = (baseOptions.taskDepth ?? 0) + 1;
		// The external runtime's own chain: ancestors of its OMP spawner, the
		// spawner itself, then this runtime. Children inherit it so a later
		// native generation cannot re-enter the external agent.
		const ancestry = [
			...new Set(
				[
					...(request.session.agentAncestry ?? []),
					...(request.agentAncestry ?? []),
					request.session.agentName,
					policy.agent.name,
				].filter((name): name is string => !!name),
			),
		];
		if (request.parentAgentId !== undefined && request.signal?.aborted) {
			throw new StructuredSubagentError("preflight", "Spawn cancelled before dispatch.");
		}
		try {
			if (policy.external) {
				const agentControl = createExternalAgentControl({
					session: request.session,
					selfId: id,
					parentAgentId: baseOptions.parentAgentId ?? MAIN_AGENT_ID,
					selfDepth: externalDepth,
					sessionKey: lease.rootSessionKey,
					runtimeId: policy.runtimeId,
					signal: lifetime.signal,
					spawnNativeAgent: async spawn => {
						const ensureLive = (): void => {
							if (lifetime.signal.aborted) {
								throw new TaskRuntimeError(
									"cancelled",
									"The external runtime was cancelled before the native child was admitted.",
								);
							}
						};
						ensureLive();
						const discovery = await discoverAgentsShared(
							request.session.cwd,
							request.session.effectiveExtensionRoots?.(),
						);
						ensureLive();
						const target = getAgent(
							[...discovery.agents, ...(request.session.getSessionAgents?.() ?? [])],
							spawn.agent,
						);
						if (!target) {
							throw new TaskRuntimeError(
								"preflight",
								`Unknown agent "${spawn.agent}"; agent_task may start only native OMP agents in this task tree.`,
							);
						}
						const targetSelection = resolveTaskRuntimeSelection(
							request.session.settings,
							target,
							request.session.taskRuntimeRegistry ?? TaskRuntimeRegistry.global(),
						);
						if (targetSelection.external) {
							throw new TaskRuntimeError(
								"unsupported",
								`agent_task cannot start external runtime "${targetSelection.runtimeId}" from an external runtime; use a native OMP agent (cycle guard).`,
							);
						}
						ensureLive();
						const childId = await reserveStructuredSubagentId(request.session, { label: spawn.name });
						// Admission, not dispatch: the caller learns "spawned" only
						// after the child cleared policy/id allocation, and a blocked
						// launch rejects instead of returning an unused id.
						ensureLive();
						const admitted = Promise.withResolvers<{ id: string; agent: string }>();
						let admissionSettled = false;
						const resolveAdmission = (): void => {
							if (admissionSettled) return;
							admissionSettled = true;
							admitted.resolve({ id: childId, agent: target.name });
						};
						const rejectAdmission = (error: unknown): void => {
							if (admissionSettled) return;
							admissionSettled = true;
							admitted.reject(error);
						};
						void runStructuredSubagent({
							session: request.session,
							invocationKind: "task",
							assignment: spawn.task,
							context: spawn.context?.trim() || undefined,
							agent: target.name,
							identity: { id: childId, label: spawn.name },
							detached: true,
							keepAlive: true,
							signal: lifetime.signal,
							parentAgentId: id,
							taskDepth: externalDepth,
							agentAncestry: ancestry,
							// A native generation below an external runtime may not start
							// another external runtime, even if the runtime selection changes
							// between the gateway's check and the child's policy resolution.
							externalOrigin: true,
							onAdmitted: () => {
								ensureLive();
								resolveAdmission();
							},
						}).then(
							settled => {
								if (admissionSettled) return;
								const result = settled.result;
								rejectAdmission(
									new TaskRuntimeError(
										"spawn",
										`Native child "${childId}" finished without being admitted (exitCode ${result.exitCode}${result.aborted ? `, aborted: ${result.abortReason ?? "cancelled"}` : ""}${result.error ? `, error: ${result.error}` : ""}).`,
									),
								);
							},
							error => {
								rejectAdmission(error);
								logger.warn("Agent-control spawn failed", {
									parent: id,
									childId,
									agent: target.name,
									error: error instanceof Error ? error.message : String(error),
								});
							},
						);
						return admitted.promise;
					},
				});
				result = await runExternalSubagent({
					request,
					policy,
					id,
					artifactsDir: lease.artifactsDir,
					rootSessionKey: lease.rootSessionKey,
					agentControl,
					lifetime,
					onAdmitted: () => {
						externalReservation?.release();
						request.onAdmitted?.();
					},
					maxRuntimeMs: Math.max(
						0,
						Math.trunc(Number(request.maxRuntimeMs ?? cfgTaskMaxRuntimeMs.get(request.session.settings)) || 0),
					),
				});
				onSubprocessResult?.(result);
			} else if (!isolationContext) {
				result = await runSubprocess(baseOptions);
				onSubprocessResult?.(result);
			} else {
				result = await runIsolatedSubprocess({
					baseOptions,
					context: isolationContext,
					openWorkspace: openIsolatedWorkspace(request.session),
					agentId: id,
					mergeMode: policy.mergeMode,
					artifactsDir: lease.artifactsDir,
					description: trimToUndefined(request.identity?.label),
					buildCommitMessage: makeIsolationCommitMessage(request.session),
					buildFailureResult: buildFailureResult(request, policy, id, Date.now()),
					onSubprocessResult,
				});
			}
		} finally {
			releaseHold?.();
			// No-op after successful admission; on a pre-admission failure no ref
			// exists, so the id must not stay reserved forever.
			externalReservation?.release();
		}
		settled = result;
		attachStructuredOutputMetadata(result, policy.schema);
		hasValidStructuredOutput = result.structuredOutput?.status === "valid";
		requiresRecoveryArtifacts =
			policy.isIsolated &&
			(result.exitCode !== 0 || result.error !== undefined || result.aborted === true) &&
			(result.patchPath !== undefined || result.branchName !== undefined || (result.nestedPatches?.length ?? 0) > 0);

		if (
			policy.isIsolated &&
			isolationContext &&
			policy.applyChanges &&
			result.exitCode === 0 &&
			!result.error &&
			!result.aborted
		) {
			const outcome = await mergeIsolatedChanges({
				result,
				repoRoot: isolationContext.repoRoot,
				mergeMode: policy.mergeMode,
				recordFileChange: change => request.session.recordFileChange?.(change),
				parentAgentId: request.parentAgentId ?? request.session.getAgentId?.() ?? MAIN_AGENT_ID,
			});
			mergeSummary = outcome.summary;
			changesApplied = outcome.changesApplied;
			if (outcome.changesApplied !== false) {
				const nestedPatchSummary = await applyEligibleNestedPatches({
					result,
					repoRoot: isolationContext.repoRoot,
					mergeMode: policy.mergeMode,
					changesApplied: outcome.changesApplied,
					mergedBranchForNestedPatches: outcome.mergedBranchForNestedPatches,
					commitMessage: makeIsolationCommitMessage(request.session)(),
				});
				mergeSummary += nestedPatchSummary;
				requiresRecoveryArtifacts ||=
					nestedPatchSummary.includes("<system-notification>") && (result.nestedPatches?.length ?? 0) > 0;
			}
		} else if (policy.isIsolated && isolationContext && result.exitCode === 0 && result.error && !result.aborted) {
			// The agent finished but the runner could not capture, persist, or
			// commit its changes. `result.error` names the recovery route (retained
			// workspace, rescued branch); it is the parent's only way to find it.
			mergeSummary = renderIsolationSummary({
				kind: "capture-error",
				error: result.error,
				branchName: result.branchName,
				rootPatchPath: result.hasRootChanges === false ? undefined : result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths ?? [],
			});
		} else if (policy.isIsolated && isolationContext && !policy.applyChanges) {
			mergeSummary = describeCapturedChanges(result);
		}

		completedSuccessfully = result.exitCode === 0 && !result.error && !result.aborted;
		return {
			result,
			policy,
			mergeSummary,
			changesApplied,
			artifactsDir: lease.artifactsDir,
			temporaryArtifacts: lease.temporary,
		};
	} catch (error) {
		if (error instanceof StructuredSubagentError) throw error;
		// The failure message points the parent at the artifact, so it must
		// survive the cleanup below.
		retainSalvagedArtifact = settled?.outputPath !== undefined;
		throw new StructuredSubagentError(
			"execution",
			`Subagent execution failed: ${error instanceof Error ? error.message : String(error)}${settled ? describeSalvagedWork(settled) : ""}`,
			{ cause: error, result: settled },
		);
	} finally {
		const shouldRetainArtifacts =
			request.detached === true ||
			retainSalvagedArtifact ||
			(policy.external && (completedSuccessfully || hasValidStructuredOutput)) ||
			(request.retainArtifacts && (completedSuccessfully || hasValidStructuredOutput)) ||
			(policy.isIsolated && (!policy.applyChanges || changesApplied === false || requiresRecoveryArtifacts));
		const shouldCleanup = lease.temporary && !shouldRetainArtifacts;
		const cleanupArtifacts = async (): Promise<void> => {
			await fs.rm(lease.artifactsDir, { recursive: true, force: true });
			lease.unregister?.();
		};
		if (shouldCleanup) {
			if (deferredCleanup) {
				trackLateCleanup(deferredCleanup.then(cleanupArtifacts), {
					resource: "artifacts",
					artifactsDir: lease.artifactsDir,
				});
			} else {
				await cleanupArtifacts();
			}
		} else if (lease.temporary) {
			// Retained rather than cleaned up now. External handles can accept
			// follow-ups after the initial inline result, so the directory
			// outlives this call and is released only when the live handle goes.
			if (policy.external && id) {
				setLiveExternalAgentArtifactCleanup(id, cleanupArtifacts);
			} else {
				request.onArtifactsRetained?.(cleanupArtifacts);
			}
		}
	}
}

/** Build the recovery suffix used by adapters after an isolated failure. */
export async function buildStructuredSubagentRecoveryHint(result: SingleResult, artifactsDir: string): Promise<string> {
	return isolationRecoveryHint(result, artifactsDir);
}
