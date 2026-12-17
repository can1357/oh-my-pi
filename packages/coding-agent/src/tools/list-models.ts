import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { prompt } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { isAuthenticated, kNoAuth, type ModelRegistry } from "../config/model-registry";
import {
	findOpenRouterRouteVariant,
	formatModelString,
	formatModelStringWithRouting,
	resolveModelOverride,
	resolveModelOverrideWithAuthFallback,
	resolveRoleChain,
	subagentModelFilter,
} from "../config/model-resolver";
import { CHAT_MODEL_ROLE_IDS, isKindRole, roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import listModelsDescription from "../prompts/tools/list-models.md" with { type: "text" };
import listModelsResultTemplate from "../prompts/tools/list-models-result.md" with { type: "text" };
import { configuredAgentModels, isUserTagPinned, listSpawnableAgents } from "../task";
import {
	getAgentModelGrants,
	getPerCallModelAdvertisement,
	offlinePerCallModelReason,
	parentModelGrantPattern,
	perCallModelUnavailableReason,
	unmatchedPerCallModelReason,
} from "../task/model-approval";
import {
	cfgTaskAgentModelOverrides,
	cfgTaskDisabledAgents,
	cfgTaskPerCallModel,
	perCallModelEnabled,
} from "../task/settings";
import { spawnDenial } from "../task/spawn-policy";
import { discoverAgentsShared, hasUserTaggedEffort } from "../task/structured-subagent";
import type { AgentDefinition } from "../task/types";
import type { ToolSession } from ".";
import type { OutputMeta } from "./output-meta-format";
import { ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";

const listModelsSchema = type({});

/** A spawnable agent and the model a spawn of it starts on now. */
export interface ListModelsAgent {
	name: string;
	source: AgentDefinition["source"];
	/** Resolved `provider/model-id[@upstream]`; absent when the spawn runs on the caller's model. */
	model?: string;
	/** The `@role` alias, when the agent's whole model selector is one. */
	modelRole?: string;
	/**
	 * The agent configures models, but none is available: the spawn falls back to the caller's model,
	 * or fails when the agent is {@link pinnedModel pinned}.
	 */
	unavailable: boolean;
	/** The selector the user tagged this agent with; it runs or the spawn fails, never the caller's model. */
	pinnedModel?: string;
	/** Why the {@link pinnedModel pinned} model cannot run now; present only when it is unavailable. */
	unavailableReason?: string;
}

/** A chat model role and the model it resolves to now. */
export interface ListModelsRole {
	role: string;
	/** Resolved `provider/model-id[@upstream]`; absent when nothing resolves. */
	model?: string;
	/**
	 * Whether the role's own configured value (or its configured fallback chain) resolved the model;
	 * otherwise it came by default: the built-in defaults or another role the unconfigured role inherits.
	 */
	configured: boolean;
}

export interface ListModelsToolDetails {
	/** The caller's model. */
	activeModel?: string;
	agents: ListModelsAgent[];
	roles: ListModelsRole[];
	/** Whether `task.perCallModel` accepts `model` on task items and in eval agent()/workpool(), and the setting behind it. */
	perCallModel: { task: boolean; eval: boolean; setting: string };
	/** Operator-configured chat roles and the per-call selectors each approves. */
	approved: { role: string; patterns: string[] }[];
	/** Listed agents whose own frontmatter `model` approves per-call selectors on a spawn of that agent. */
	agentGrants: { agent: string; patterns: string[] }[];
	/** The caller's own model, when a per-call `model` may name it. */
	parentModel?: string;
	/**
	 * Approved selectors (from `approved`, `agentGrants`, `parentModel`) a spawn would refuse now as
	 * unavailable, each with the reason; they stay approved and work once the model is available.
	 */
	unavailable: Record<string, string>;
	/** `task.perCallModelAllow` entries every approved model must also match. */
	allowlist: string[];
	meta?: OutputMeta;
}

/**
 * Why a spawn would refuse the per-call `selector` as unavailable now, checked as spawn preflight
 * (exact resolution, available chat model) and then the executor (`models.offline`) check it;
 * `undefined` when it would run.
 */
function perCallSelectorUnavailableReason(
	selector: string,
	registry: ModelRegistry,
	settings: Settings,
	allowedProvider: string | null | undefined,
): string | undefined {
	const available = registry.getAvailable("all");
	const model = resolveModelOverride([selector], { getAvailable: () => available }, settings, {
		exactOnly: true,
	}).model;
	if (!model) return unmatchedPerCallModelReason(selector, available, registry.getAll(), settings);
	const chat = registry.getAvailable("chat");
	if (
		modelKind(model) !== "chat" ||
		(!chat.some(candidate => candidate.provider === model.provider && candidate.id === model.id) &&
			!findOpenRouterRouteVariant(formatModelString(model), chat))
	) {
		return perCallModelUnavailableReason(model, settings);
	}
	if (allowedProvider !== undefined && model.provider !== allowedProvider) {
		return offlinePerCallModelReason(allowedProvider);
	}
	return undefined;
}

/**
 * Why the executor refuses a pinned (user-tagged) agent's spawn now, given the model its selector
 * `resolved` to without a caller fallback: no available model (or none on the `models.offline`
 * provider), or no usable credentials. `undefined` when the tagged model would run.
 */
async function pinnedModelUnavailableReason(
	resolved: Model | undefined,
	registry: ModelRegistry,
	session: ToolSession,
	allowedProvider: string | null | undefined,
): Promise<string | undefined> {
	if (!resolved) {
		return allowedProvider !== undefined
			? offlinePerCallModelReason(allowedProvider)
			: "not an available model; its provider may be signed out or disabled";
	}
	// As the executor does: a host that resolves credentials itself is the only judge of them.
	if (session.getApiKey) return undefined;
	const key = await registry.getApiKey(resolved);
	if (key === kNoAuth || isAuthenticated(key)) return undefined;
	return `no usable credentials; \`/login ${resolved.provider}\` signs the provider in again`;
}

/** Lists the agents, model roles, and per-call models a subagent spawn may use now. */
export class ListModelsTool implements AgentTool<typeof listModelsSchema, ListModelsToolDetails> {
	readonly name = "list_models";
	readonly approval = "read" as const;
	readonly label = "List Models";
	readonly summary = "List the models subagents can be spawned on";
	readonly description = listModelsDescription;
	readonly parameters = listModelsSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly intent = () => "listing models";
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	async execute(
		_toolCallId: string,
		_params: unknown,
		signal?: AbortSignal,
	): Promise<AgentToolResult<ListModelsToolDetails>> {
		const session = this.#session;
		const registry = session.modelRegistry;
		if (!registry) throw new ToolError("No model registry is available in this session.");
		if (registry.isBackgroundRefreshPending()) await registry.awaitBackgroundRefresh();
		// Fresh, as spawn preflight discovers: an agent file edited mid-session takes effect on the next spawn.
		const discovery = await discoverAgentsShared(session.cwd, session.effectiveExtensionRoots?.());
		throwIfAborted(signal);

		const { settings } = session;
		const activeModel = session.getActiveModel?.();
		const activeModelPattern = session.getActiveModelString?.();
		// As a spawn does: `models.offline` confines the child to the caller's provider.
		const allowedProvider = cfgOffline.get(settings) ? (activeModel?.provider ?? null) : undefined;
		// The live session agents preflight resolves, not the prompt's advertised snapshot.
		const sessionAgents = session.getSessionAgents?.() ?? [];
		// A spawn resolves a name to its first definition, discovered agents before session agents.
		const byName = new Map<string, AgentDefinition>();
		for (const agent of [...discovery.agents, ...sessionAgents]) {
			if (!byName.has(agent.name)) byName.set(agent.name, agent);
		}
		// Preflight also refuses agents denied by depth or recursion (PI_BLOCKED_AGENT).
		const spawnable = listSpawnableAgents(
			[...byName.values()],
			cfgTaskDisabledAgents.get(settings),
			session.getSessionSpawns() ?? "*",
		).filter(agent => spawnDenial(session, agent.name) === undefined);
		const agentModelOverrides = cfgTaskAgentModelOverrides.get(settings);
		// Mirrors resolveEffectiveSubagentPolicy + runSubprocessOnThisThread for a spawn without a
		// per-call `model`. Divergences: a spawn that resolves no model retries its patterns once the
		// child session starts, and offline mode with no model on the caller's provider fails it;
		// both are listed as falling back to the caller's model, except for a user-tagged (pinned) agent.
		const agents = await Promise.all(
			spawnable.map(async (agent): Promise<ListModelsAgent> => {
				const { models, modelRole } = configuredAgentModels(
					agent,
					Object.hasOwn(agentModelOverrides, agent.name) ? agentModelOverrides[agent.name] : undefined,
					settings,
				);
				const entry: ListModelsAgent = { name: agent.name, source: agent.source, unavailable: false };
				if (modelRole) entry.modelRole = modelRole;
				if (!models) return entry;
				const pinned = isUserTagPinned(agent, models, sessionAgents);
				const resolved = await resolveModelOverrideWithAuthFallback(
					models,
					// A pinned model never falls back to the caller's.
					pinned ? undefined : activeModelPattern,
					registry,
					settings,
					undefined,
					{ allowedProvider },
				);
				if (pinned) {
					entry.pinnedModel = models[0];
					const reason = await pinnedModelUnavailableReason(resolved.model, registry, session, allowedProvider);
					if (reason === undefined && resolved.model) {
						entry.model = formatModelStringWithRouting(resolved.model);
					} else {
						entry.unavailable = true;
						entry.unavailableReason = reason;
					}
					return entry;
				}
				if (resolved.model && !resolved.authFallbackUsed) {
					entry.model = formatModelStringWithRouting(resolved.model);
				} else {
					entry.unavailable = true;
				}
				return entry;
			}),
		);
		throwIfAborted(signal);

		const configuredRoles = settings.getModelRoles();
		const roleIds: string[] = [...CHAT_MODEL_ROLE_IDS];
		for (const role in configuredRoles) {
			if (!isKindRole(role) && !roleIds.includes(role)) roleIds.push(role);
		}
		// The providers a spawn may use, as resolveModelOverrideWithAuthFallback confines them.
		const usable = subagentModelFilter(settings, allowedProvider);
		const roles = roleIds.map((role): ListModelsRole => {
			const pool = roleCandidatePool(role, settings, registry);
			const [first] = resolveRoleChain(role, settings, usable ? pool.filter(usable) : pool);
			return first
				? { role, model: formatModelStringWithRouting(first.model), configured: first.explicit }
				: { role, configured: false };
		});

		const mode = cfgTaskPerCallModel.get(settings);
		const operatorMode = cfgTaskPerCallModel.get(settings.grantAuthority());
		const perCallModel = {
			task: perCallModelEnabled(settings, "task"),
			eval: perCallModelEnabled(settings, "eval"),
			// Project settings can turn the gate off but never on, so name both values when they differ.
			setting: mode === operatorMode ? mode : `${operatorMode}, project: ${mode}`,
		};
		const advertisement = getPerCallModelAdvertisement(settings, activeModel, registry);
		const parentModel =
			activeModel && !advertisement.parentModelWithheld ? parentModelGrantPattern(activeModel) : undefined;
		// As resolveEffectiveSubagentPolicy does, preflight refuses every per-call `model` for an agent with a
		// task.agentModelOverrides entry or a session agent pinned by the user's `^model:level` tag.
		const perCallCandidates = spawnable.filter(
			agent => !Object.hasOwn(agentModelOverrides, agent.name) && !hasUserTaggedEffort(agent, sessionAgents),
		);

		const agentGrants = getAgentModelGrants(perCallCandidates, settings, registry);
		const unavailable: Record<string, string> = {};
		for (const selector of [
			...advertisement.roles.flatMap(grant => grant.patterns),
			...(parentModel ? [parentModel] : []),
			...agentGrants.flatMap(grant => grant.patterns),
		]) {
			if (Object.hasOwn(unavailable, selector)) continue;
			const reason = perCallSelectorUnavailableReason(selector, registry, settings, allowedProvider);
			if (reason) unavailable[selector] = reason;
		}

		const details: ListModelsToolDetails = {
			agents,
			roles,
			perCallModel,
			approved: advertisement.roles,
			agentGrants,
			unavailable,
			allowlist: advertisement.allowlist,
		};
		if (activeModel) details.activeModel = formatModelStringWithRouting(activeModel);
		if (parentModel) details.parentModel = parentModel;
		return toolResult(details)
			.text(
				prompt.render(listModelsResultTemplate, {
					...details,
					followRoles: roles.filter(role => role.model === undefined).map(role => role.role),
				}),
			)
			.done();
	}
}
