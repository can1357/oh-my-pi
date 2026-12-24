import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { prompt } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { kNoAuth, type ModelRegistry } from "../config/model-registry";
import {
	findOpenRouterRouteVariant,
	formatModelString,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	type ModelLookupRegistry,
	resolveModelOverride,
	resolveModelOverrideWithAuthFallback,
	resolveRoleChain,
	subagentModelFilter,
} from "../config/model-resolver";
import { CHAT_MODEL_ROLE_IDS, isKindRole, roleCandidatePool } from "../config/model-roles";
import { formatModelSelectorValue } from "../config/model-selector";
import listModelsDescription from "../prompts/tools/list-models.md" with { type: "text" };
import listModelsResultTemplate from "../prompts/tools/list-models-result.md" with { type: "text" };
import { configuredAgentModels, isUserTagPinned, listSpawnableAgents } from "../task";
import {
	getAgentModelGrants,
	getPerCallModelAdvertisement,
	isPerCallModelApproved,
	offlinePerCallModelReason,
	type PerCallModelGrants,
	parentModelGrantPattern,
	perCallModelUnavailableReason,
	unapprovedPerCallModelReason,
	unmatchedPerCallModelReason,
} from "../task/model-approval";
import {
	cfgTaskAgentModelOverrides,
	cfgTaskDisabledAgents,
	cfgTaskPerCallModel,
	perCallModelEnabled,
	taskEffortCeiling,
} from "../task/settings";
import { spawnDenial } from "../task/spawn-policy";
import { discoverAgentsShared, hasUserTaggedEffort } from "../task/structured-subagent";
import type { AgentDefinition } from "../task/types";
import {
	AUTO_THINKING,
	assertModelFitsTaskEffortCeiling,
	clampThinkingLevelToCeiling,
	effortCeilingFor,
	type ThinkingLevelCeiling,
} from "../thinking/levels";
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
	 * No model the agent configures is available, so the spawn falls back to the caller's model; or the
	 * spawn fails, when {@link unavailableReason} is set.
	 */
	unavailable: boolean;
	/** The selector the user tagged this agent with; it runs or the spawn fails, never the caller's model. */
	pinnedModel?: string;
	/**
	 * Why a spawn of this agent fails now instead of falling back to the caller's model: its
	 * {@link pinnedModel pinned} model cannot run, or `models.offline` leaves neither its configured
	 * models (if any) nor the caller's model on the caller's provider. Absent when the spawn runs.
	 */
	unavailableReason?: string;
}

/** A chat model role and the model it resolves to now. */
export interface ListModelsRole {
	role: string;
	/**
	 * Resolved `provider/model-id[@upstream][:level]`, the `:level` only when the role's selector sets one;
	 * absent when nothing resolves.
	 */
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
	/**
	 * Operator-configured chat roles and the per-call selectors each approves; empty when no listed
	 * agent accepts a per-call `model`.
	 */
	approved: { role: string; patterns: string[] }[];
	/** Listed agents whose own frontmatter `model` approves per-call selectors on a spawn of that agent. */
	agentGrants: { agent: string; patterns: string[] }[];
	/** The caller's own model, when a per-call `model` may name it on a spawn of some listed agent. */
	parentModel?: string;
	/**
	 * Listed selectors (from `approved`, `agentGrants`, `parentModel`) a spawn would refuse now, each
	 * with the reason: the model is unavailable (approved; it works once available), the catalog model
	 * the selector names is not itself approved, or `task.maxEffort`/`task.maxEffortByModel` is below
	 * every effort it supports.
	 */
	unavailable: Record<string, string>;
	/** Non-blocking notes on listed selectors a spawn accepts: an explicit `:level` the effort ceiling caps. */
	notes: Record<string, string>;
	/** `task.perCallModelAllow` entries every approved model must also match. */
	allowlist: string[];
	meta?: OutputMeta;
}

/**
 * Why a spawn would refuse a per-call `selector` now, checked in the
 * order spawn preflight (exact resolution, available chat model, approval of the resolved model's
 * canonical identity under `grants`) and then the executor (`models.offline`, the task effort ceiling)
 * check it; `reason` is `undefined` when it would run. `note` names an explicit `:level` the effort
 * ceiling caps, as the executor clamps it rather than refusing the spawn.
 */
function perCallSelectorStatus(
	selector: string,
	grants: PerCallModelGrants,
	registry: ModelRegistry,
	allowedProvider: string | null | undefined,
	effortCeiling: ThinkingLevelCeiling,
): { reason?: string; note?: string } {
	const { settings } = grants;
	const available = registry.getAvailable("all");
	const resolved = resolveModelOverride([selector], { getAvailable: () => available }, settings, {
		exactOnly: true,
	});
	const { model } = resolved;
	if (!model) {
		return { reason: unmatchedPerCallModelReason(selector, available, registry.getAll(), settings) };
	}
	const chat = registry.getAvailable("chat");
	if (
		modelKind(model) !== "chat" ||
		(!chat.some(candidate => candidate.provider === model.provider && candidate.id === model.id) &&
			!findOpenRouterRouteVariant(formatModelString(model), chat))
	) {
		return { reason: perCallModelUnavailableReason(model, settings) };
	}
	// A selector is approved as the model it resolves to: a literal `mock/fast:low` id is not `mock/fast`.
	if (!isPerCallModelApproved(model, grants, registry)) {
		return { reason: unapprovedPerCallModelReason(formatModelStringWithRouting(model), settings) };
	}
	if (allowedProvider !== undefined && model.provider !== allowedProvider) {
		return { reason: offlinePerCallModelReason(allowedProvider) };
	}
	try {
		assertModelFitsTaskEffortCeiling(model, effortCeiling);
	} catch (error) {
		if (error instanceof RangeError) return { reason: error.message };
		throw error;
	}
	const level = resolved.thinkingLevel;
	if (resolved.explicitThinkingLevel && level !== undefined && level !== AUTO_THINKING) {
		const maxEffort = effortCeilingFor(effortCeiling, model);
		const capped = clampThinkingLevelToCeiling(model, level, maxEffort);
		if (capped !== level) {
			const setting =
				maxEffort === effortCeilingFor(effortCeiling, undefined) ? "task.maxEffort" : "task.maxEffortByModel";
			return { note: `effort capped at ${capped} by ${setting}` };
		}
	}
	return {};
}

/**
 * Stands in for a credential in the listing's auth lookup: it only says credentials are configured
 * and is never sent anywhere.
 */
const kConfiguredAuth = "configured";

/**
 * Why the executor refuses a pinned (user-tagged) agent's spawn now, given the model its selector
 * `resolved` to without a caller fallback: no available model (or none on the `models.offline`
 * provider), or no configured credentials. `undefined` when the tagged model would run.
 */
function pinnedModelUnavailableReason(
	resolved: Model | undefined,
	registry: ModelRegistry,
	session: ToolSession,
	allowedProvider: string | null | undefined,
): string | undefined {
	if (!resolved) {
		return allowedProvider !== undefined
			? offlinePerCallModelReason(allowedProvider)
			: "not an available model; its provider may be signed out or disabled";
	}
	// As the executor does: a host that resolves credentials itself is the only judge of them.
	if (session.getApiKey) return undefined;
	// Configured, not validated: see the auth lookup in execute().
	if (registry.hasConfiguredAuth(resolved)) return undefined;
	return `no credentials are configured for provider "${resolved.provider}"; \`/login ${resolved.provider}\` signs the provider in again`;
}

/**
 * Why a spawn of an agent that is not pinned fails under `models.offline`: neither its configured
 * models (if any) nor the caller's model resolves on `allowedProvider`, the caller's provider (`null`
 * when it has none).
 */
function offlineAgentModelReason(allowedProvider: string | null): string {
	return allowedProvider
		? `offline mode (models.offline) allows only the active provider "${allowedProvider}", and no model this agent would run on (its configured model or your model) is available there`
		: "offline mode (models.offline) allows only the caller's active provider, and it has none";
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
		// As spawn preflight does: per-call grants are judged against the operator settings behind any overlay,
		// so reload those too before reading any setting.
		await session.settings.reloadFromDisk({ includeParents: true });
		throwIfAborted(signal);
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
		// Listing never resolves a credential: `getApiKey` may run a `!cmd` key or refresh an OAuth
		// token. This lookup answers from configured auth instead, so a configured key that the
		// provider would reject still lists as usable and fails at spawn. A keyless provider answers
		// the `kNoAuth` sentinel, as getApiKey does, so the caller fallback treats it as the spawn does.
		const authLookup: ModelLookupRegistry & Pick<ModelRegistry, "getApiKey"> = {
			getAvailable: kind => registry.getAvailable(kind),
			getApiKey: async model =>
				registry.isKeylessProvider(model.provider)
					? kNoAuth
					: registry.hasConfiguredAuth(model)
						? kConfiguredAuth
						: undefined,
		};
		// Mirrors resolveEffectiveSubagentPolicy + runSubprocessOnThisThread for a spawn without a
		// per-call `model`. Divergence: a spawn that resolves no model retries its patterns once the
		// child session starts, listed as falling back to the caller's model; a user-tagged (pinned)
		// agent and offline mode with no model on the caller's provider fail the spawn instead.
		const agents = await Promise.all(
			spawnable.map(async (agent): Promise<ListModelsAgent> => {
				const { models, modelRole } = configuredAgentModels(
					agent,
					Object.hasOwn(agentModelOverrides, agent.name) ? agentModelOverrides[agent.name] : undefined,
					settings,
				);
				const entry: ListModelsAgent = { name: agent.name, source: agent.source, unavailable: false };
				if (modelRole) entry.modelRole = modelRole;
				if (!models) {
					// The spawn runs the caller's model, which offline must also be on the caller's provider.
					if (allowedProvider !== undefined && activeModelPattern) {
						const own = await resolveModelOverrideWithAuthFallback(
							[activeModelPattern],
							activeModelPattern,
							authLookup,
							settings,
							undefined,
							{ allowedProvider },
						);
						if (!own.model) {
							entry.unavailable = true;
							entry.unavailableReason = offlineAgentModelReason(allowedProvider);
						}
					}
					return entry;
				}
				const pinned = isUserTagPinned(agent, models, sessionAgents);
				const resolved = await resolveModelOverrideWithAuthFallback(
					models,
					// A pinned model never falls back to the caller's.
					pinned ? undefined : activeModelPattern,
					authLookup,
					settings,
					undefined,
					{ allowedProvider },
				);
				if (pinned) {
					entry.pinnedModel = models[0];
					const reason = pinnedModelUnavailableReason(resolved.model, registry, session, allowedProvider);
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
					// Offline, a spawn resolving neither its models nor the caller's on that provider fails.
					if (!resolved.model && allowedProvider !== undefined) {
						entry.unavailableReason = offlineAgentModelReason(allowedProvider);
					}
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
			if (!first) return { role, configured: false };
			// The level a role's selector sets explicitly (`mock/fast:high`), as approved selectors print it.
			const model = formatModelSelectorValue(formatModelStringWithRouting(first.model), first.thinkingLevel);
			return { role, model, configured: first.explicit };
		});

		const mode = cfgTaskPerCallModel.get(settings);
		const operatorMode = cfgTaskPerCallModel.get(settings.grantAuthority());
		const perCallModel = {
			task: perCallModelEnabled(settings, "task"),
			eval: perCallModelEnabled(settings, "eval"),
			// Project settings can turn the gate off but never on, so name both values when they differ.
			setting: mode === operatorMode ? mode : `${operatorMode}, project: ${mode}`,
		};
		// As resolveEffectiveSubagentPolicy does, preflight refuses every per-call `model` for an agent with a
		// task.agentModelOverrides entry or a session agent pinned by the user's `^model:level` tag.
		const perCallCandidates = spawnable.filter(
			agent => !Object.hasOwn(agentModelOverrides, agent.name) && !hasUserTaggedEffort(agent, sessionAgents),
		);
		const advertisement = getPerCallModelAdvertisement(settings, activeModel, registry);
		// With no agent taking a per-call `model`, no role or caller's-model value is approved for any spawn.
		const approved = perCallCandidates.length > 0 ? advertisement.roles : [];
		const parentModel =
			perCallCandidates.length > 0 && activeModel && !advertisement.parentModelWithheld
				? parentModelGrantPattern(activeModel)
				: undefined;

		const agentGrants = getAgentModelGrants(perCallCandidates, settings, registry);
		// The grants preflight builds, judged on the model each selector resolves to: role and caller's-model
		// values without any agent's frontmatter, since they hold on a spawn of every candidate; an agent's own
		// value with that agent's frontmatter.
		const matchPreferences = getModelMatchPreferences(settings.grantAuthority());
		const sharedGrants: PerCallModelGrants = {
			settings,
			agentName: "",
			parentModelPattern: activeModel ? parentModelGrantPattern(activeModel) : activeModelPattern,
			matchPreferences,
		};
		const selectorGrants: (readonly [selector: string, grants: PerCallModelGrants])[] = [
			...approved.flatMap(grant => grant.patterns.map(selector => [selector, sharedGrants] as const)),
			...(parentModel ? [[parentModel, sharedGrants] as const] : []),
			...agentGrants.flatMap(grant => {
				const agent = perCallCandidates.find(candidate => candidate.name === grant.agent);
				const grants: PerCallModelGrants = {
					...sharedGrants,
					agentName: grant.agent,
					agentSource: agent?.source,
					agentModel: agent?.model,
				};
				return grant.patterns.map(selector => [selector, grants] as const);
			}),
		];
		const effortCeiling = taskEffortCeiling(settings);
		const unavailable: Record<string, string> = {};
		const notes: Record<string, string> = {};
		const checked = new Set<string>();
		for (const [selector, grants] of selectorGrants) {
			if (checked.has(selector)) continue;
			checked.add(selector);
			const { reason, note } = perCallSelectorStatus(selector, grants, registry, allowedProvider, effortCeiling);
			if (reason) unavailable[selector] = reason;
			if (note) notes[selector] = note;
		}

		const details: ListModelsToolDetails = {
			agents,
			roles,
			perCallModel,
			approved,
			agentGrants,
			unavailable,
			notes,
			allowlist: advertisement.allowlist,
		};
		if (activeModel) details.activeModel = formatModelStringWithRouting(activeModel);
		if (parentModel) details.parentModel = parentModel;
		return toolResult(details)
			.text(
				prompt.render(listModelsResultTemplate, {
					...details,
					followRoles: roles.filter(role => role.model === undefined).map(role => role.role),
					noPerCallAgents: perCallCandidates.length === 0,
				}),
			)
			.done();
	}
}
