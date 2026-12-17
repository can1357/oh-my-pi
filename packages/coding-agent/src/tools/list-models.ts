import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import {
	formatModelStringWithRouting,
	resolveModelOverrideWithAuthFallback,
	resolveRoleChain,
} from "../config/model-resolver";
import { CHAT_MODEL_ROLE_IDS, isKindRole, roleCandidatePool } from "../config/model-roles";
import listModelsDescription from "../prompts/tools/list-models.md" with { type: "text" };
import listModelsResultTemplate from "../prompts/tools/list-models-result.md" with { type: "text" };
import { configuredAgentModels, listSpawnableAgents, TaskTool } from "../task";
import { getPerCallModelAdvertisement, parentModelGrantPattern } from "../task/model-approval";
import { cfgTaskDisabledAgents, cfgTaskPerCallModel, perCallModelEnabled } from "../task/settings";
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
	/** The agent configures models, but none is available, so the spawn falls back to the caller's model. */
	unavailable: boolean;
}

/** A chat model role and the model it resolves to now. */
export interface ListModelsRole {
	role: string;
	/** Resolved `provider/model-id[@upstream]`; absent when nothing resolves. */
	model?: string;
	/** Whether the operator configured the resolved model, rather than a built-in default. */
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
	/** The caller's own model, when a per-call `model` may name it. */
	parentModel?: string;
	/** `task.perCallModelAllow` entries every approved model must also match. */
	allowlist: string[];
	meta?: OutputMeta;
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
		const discovered = await TaskTool.discoverAgents(session);
		throwIfAborted(signal);

		const { settings } = session;
		const activeModel = session.getActiveModel?.();
		const activeModelPattern = session.getActiveModelString?.();
		// As a spawn does: `models.offline` confines the child to the caller's provider.
		const allowedProvider = cfgOffline.get(settings) ? (activeModel?.provider ?? null) : undefined;
		const sessionAgents = session.advertisedSessionAgents?.() ?? session.getSessionAgents?.() ?? [];
		const spawnable = listSpawnableAgents(
			[...discovered, ...sessionAgents],
			cfgTaskDisabledAgents.get(settings),
			session.getSessionSpawns() ?? "*",
		);
		// Mirrors resolveEffectiveSubagentPolicy + runSubprocessOnThisThread for a spawn without a
		// per-call `model`. Divergences: a spawn that resolves no model retries its patterns once the
		// child session starts, and offline mode with no model on the caller's provider fails it;
		// both are listed as falling back to the caller's model.
		const agents = await Promise.all(
			spawnable.map(async (agent): Promise<ListModelsAgent> => {
				const { models, modelRole } = configuredAgentModels(agent, settings);
				const entry: ListModelsAgent = { name: agent.name, source: agent.source, unavailable: false };
				if (modelRole) entry.modelRole = modelRole;
				if (!models) return entry;
				const resolved = await resolveModelOverrideWithAuthFallback(
					models,
					activeModelPattern,
					registry,
					settings,
					undefined,
					{ allowedProvider },
				);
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
		const roles = roleIds.map((role): ListModelsRole => {
			const [first] = resolveRoleChain(role, settings, roleCandidatePool(role, settings, registry));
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

		const details: ListModelsToolDetails = {
			agents,
			roles,
			perCallModel,
			approved: advertisement.roles,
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
