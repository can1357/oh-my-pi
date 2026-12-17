/**
 * Which models a subagent may run on when a call names one with `model` (task items, eval `agent()`
 * and `workpool()`), and how such a request resolves.
 *
 * A subagent can use any chat model the session can call now: its provider has credentials and is
 * not disabled, it is inside the session's `enabledModels` scope, and both the operator's and the
 * live `task.perCallModelAllow` lists admit its canonical identity. A request is either one exact
 * `provider/model-id[@upstream][:level]` selector or a chat role preset (`smol`, `@smol`, `pi/smol`,
 * optionally `:level`) that resolves within those models the way agent frontmatter `@role` does.
 * A request that cannot be satisfied fails; it never falls back to another model.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	filterAvailableModelsByEnabledPatterns,
	findOpenRouterRouteVariant,
	findScopedModelIndex,
	formatModelString,
	formatModelStringWithRouting,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
} from "../config/model-resolver";
import { getKnownRoleIds, isKindRole } from "../config/model-roles";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../config/model-selector";
import { cfgEnabledModels } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { cfgTaskPerCallModelAllow } from "./settings";

/** A per-call model request could not be dispatched or restored. */
export class PerCallModelError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PerCallModelError";
	}
}

/** The per-call model is not an available chat model (unknown, uncredentialed, disabled, or not chat). */
export class PerCallModelUnavailableError extends PerCallModelError {
	constructor(message: string) {
		super(message);
		this.name = "PerCallModelUnavailableError";
	}
}

export type SpawnModelRegistry = Pick<ModelRegistry, "getAll" | "getAvailable">;

const LIST_MODELS_POINTER =
	"Call list_models for the models and role presets you can use; do not substitute another model.";

/** Why a known model cannot run as a subagent model; `unavailable` marks availability rather than policy. */
interface SpawnBlocker {
	reason: string;
	unavailable: boolean;
}

/**
 * The operator's allowlist and the live one, which includes project and subagent-injected layers.
 * A model must satisfy both, so a project list can narrow the operator's but never replace it.
 * Entries are canonical identities compared literally; they are never resolved or case-folded.
 */
function allowlistsAdmit(settings: Settings, identity: string): boolean {
	return [cfgTaskPerCallModelAllow.get(settings.grantAuthority()), cfgTaskPerCallModelAllow.get(settings)].every(
		allow => allow.length === 0 || allow.some(entry => entry.trim() === identity),
	);
}

/** Credentialed, enabled chat models inside the `enabledModels` scope, in registry order. */
function scopedChatModels(settings: Settings, registry: SpawnModelRegistry): Model<Api>[] {
	const disabled = disabledProviderIds(settings);
	const chat = registry.getAvailable("chat");
	const enabled = disabled.size > 0 ? chat.filter(model => !disabled.has(model.provider)) : chat;
	const patterns = cfgEnabledModels.get(settings);
	return patterns.length > 0 ? filterAvailableModelsByEnabledPatterns(enabled, patterns, settings) : enabled;
}

/** Spawnable models in registry order, so role resolution ranks ties exactly as the session does. */
function spawnablePool(settings: Settings, registry: SpawnModelRegistry): Model<Api>[] {
	return scopedChatModels(settings, registry).filter(model =>
		allowlistsAdmit(settings, formatModelStringWithRouting(model)),
	);
}

/** Chat models a subagent can run on now (rule 1), sorted by provider then id. */
export function listSpawnableModels(settings: Settings, registry: SpawnModelRegistry): Model<Api>[] {
	return spawnablePool(settings, registry).sort((a, b) => {
		if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
		const left = formatModelStringWithRouting(a);
		const right = formatModelStringWithRouting(b);
		return left < right ? -1 : left > right ? 1 : 0;
	});
}

function spawnBlocker(model: Model<Api>, settings: Settings, registry: SpawnModelRegistry): SpawnBlocker | undefined {
	if (disabledProviderIds(settings).has(model.provider)) {
		return { reason: `uses provider "${model.provider}", which is disabled (disabledProviders)`, unavailable: true };
	}
	const kind = modelKind(model);
	if (kind !== "chat") {
		return { reason: `is a ${kind} model; a subagent needs a chat model`, unavailable: true };
	}
	const chat = registry.getAvailable("chat");
	// An OpenRouter route variant counts as its listed base model.
	const base = formatModelString(model);
	if (
		!chat.some(candidate => candidate.provider === model.provider && candidate.id === model.id) &&
		!findOpenRouterRouteVariant(base, chat)
	) {
		return {
			reason: `has no credentials: provider "${model.provider}" is not logged in or configured`,
			unavailable: true,
		};
	}
	const patterns = cfgEnabledModels.get(settings);
	if (patterns.length > 0) {
		const scope = filterAvailableModelsByEnabledPatterns(chat, patterns, settings);
		// A pin may take its unpinned scope slot, never another pin's.
		const inScope =
			findScopedModelIndex(
				scope.map(entry => ({ model: entry })),
				model,
			) !== -1 || findOpenRouterRouteVariant(base, scope) !== undefined;
		if (!inScope) return { reason: "is excluded by this session's enabledModels scope", unavailable: false };
	}
	if (!allowlistsAdmit(settings, formatModelStringWithRouting(model))) {
		return { reason: "is not listed in task.perCallModelAllow", unavailable: false };
	}
	return undefined;
}

/**
 * Why `model` cannot run as a subagent model now (rule 1/4 reason text incl. list_models pointer), or
 * undefined when spawnable. OpenRouter route variants count as their listed base model.
 */
export function spawnableModelProblem(
	model: Model<Api>,
	settings: Settings,
	registry: SpawnModelRegistry,
): string | undefined {
	const blocker = spawnBlocker(model, settings, registry);
	return blocker && `Model ${formatModelStringWithRouting(model)} ${blocker.reason}. ${LIST_MODELS_POINTER}`;
}

export interface RolePreset {
	role: string;
	/** The role has its own `modelRoles` value; otherwise it resolves through built-in defaults. */
	configured: boolean;
	/** Exact selector it resolves to now; undefined = no available model. */
	selector?: string;
	/** The preset runs on the caller's own model, as agent frontmatter `@default` (or an unset `@task`) does. */
	inherited?: boolean;
}

/**
 * Whether `role` stands for the caller's own model: agent frontmatter `@default`/`*` always inherits the
 * session model, and `@task` does until the task role is configured.
 */
function inheritsSessionModel(role: string, settings: Settings): boolean {
	return role === "default" || (role === "task" && !settings.getModelRole("task")?.trim());
}

/** A chat role resolved within `pool` the way agent frontmatter `@role[:level]` resolves. */
function resolveRole(
	role: string,
	level: string | undefined,
	settings: Settings,
	pool: Model<Api>[],
	sessionModel: string | undefined,
): Omit<PerCallModelResolution, "role"> | undefined {
	const suffix = level ? `:${level}` : "";
	const source =
		sessionModel && inheritsSessionModel(role, settings)
			? `${level ? splitThinkingSuffix(sessionModel, -1, MAX_THINKING_SUFFIX_OPTIONS).base : sessionModel}${suffix}`
			: `@${role}${suffix}`;
	const patterns = resolveConfiguredModelPatterns(source, settings);
	if (patterns.length === 0) return undefined;
	const resolved = resolveModelOverride(patterns, { getAvailable: () => pool }, settings);
	if (!resolved.model) return undefined;
	const identity = formatModelStringWithRouting(resolved.model);
	const selector =
		resolved.explicitThinkingLevel && resolved.thinkingLevel ? `${identity}:${resolved.thinkingLevel}` : identity;
	return { selector, model: resolved.model };
}

/**
 * Every chat role preset (built-in + custom, kind roles excluded) and what it resolves to now.
 * `sessionModel` is the caller's own model, which `default` (and an unset `task`) stand for.
 */
export function listRolePresets(settings: Settings, registry: SpawnModelRegistry, sessionModel?: string): RolePreset[] {
	const pool = spawnablePool(settings, registry);
	return getKnownRoleIds(settings)
		.filter(role => !isKindRole(role))
		.map(role => {
			const preset: RolePreset = { role, configured: Boolean(settings.getModelRole(role)?.trim()) };
			// Roles known only from tags or cycle order have no value to resolve.
			const resolved = resolveExplicitModelRole(`@${role}`, settings)
				? resolveRole(role, undefined, settings, pool, sessionModel)
				: undefined;
			if (resolved) preset.selector = resolved.selector;
			if (sessionModel && inheritsSessionModel(role, settings)) preset.inherited = true;
			return preset;
		});
}

export interface PerCallModelResolution {
	/** Exact provider/id[@upstream][:level] to dispatch. */
	selector: string;
	model: Model<Api>;
	/** Set when the request named a role preset. */
	role?: string;
}

/**
 * The role a request names (`smol`, `@smol`, `pi/smol`, `*`, each with optional `:level`), if any.
 * `alias` is unset for a bare name that is not a role with a value to resolve.
 */
function requestedRole(
	requested: string,
	settings: Settings,
): { name: string; level?: string; alias?: string } | undefined {
	const { base, level } = splitThinkingSuffix(requested, 0, MAX_THINKING_SUFFIX_OPTIONS);
	const explicit = resolveExplicitModelRole(requested, settings);
	if (explicit) return { name: explicit, level, alias: explicit };
	// Anything else with a slash is a model selector, even `pi/<not a role>`.
	if (requested.includes("/")) return undefined;
	return { name: base, level, alias: resolveExplicitModelRole(`@${base}`, settings) };
}

/**
 * Resolve a per-call request (rule 2). Throws {@link PerCallModelError} (rule 4). Caller has already
 * awaited registry discovery. `sessionModel` is the caller's own model, which the `default` preset
 * (and an unset `task`) resolve to, as in agent frontmatter.
 */
export function resolvePerCallModel(
	requested: string,
	settings: Settings,
	registry: SpawnModelRegistry,
	sessionModel?: string,
): PerCallModelResolution {
	const trimmed = requested.trim();
	const fail = (reason: string, unavailable: boolean): never => {
		const message = `Per-call model ${JSON.stringify(requested)} ${reason}. ${LIST_MODELS_POINTER}`;
		throw unavailable ? new PerCallModelUnavailableError(message) : new PerCallModelError(message);
	};

	const roleRequest = requestedRole(trimmed, settings);
	if (roleRequest) {
		const { name, level, alias } = roleRequest;
		if (isKindRole(name)) {
			return fail(`names the ${name} role, which selects ${name} models; a subagent needs a chat model`, false);
		}
		if (!alias && !getKnownRoleIds(settings).includes(name)) {
			return fail(
				"is an unknown role preset; name a role preset or one exact provider/model-id (patterns and partial ids are not accepted)",
				false,
			);
		}
		const resolved = alias
			? resolveRole(alias, level, settings, spawnablePool(settings, registry), sessionModel)
			: undefined;
		if (!resolved)
			return fail(`names role preset "${name}", which resolves to no model a subagent can use now`, true);
		return { ...resolved, role: name };
	}

	const lookup = (models: Model<Api>[]) =>
		resolveModelOverride([trimmed], { getAvailable: () => models }, settings, { exactOnly: true });
	let resolved = lookup(registry.getAll("all"));
	if (!resolved.model) resolved = lookup(registry.getAvailable("chat"));
	const model = resolved.model;
	if (!model) {
		return fail(
			"is an unknown model: no catalog model has this exact provider/model-id (patterns, lists, and partial ids are not accepted)",
			true,
		);
	}
	const blocker = spawnBlocker(model, settings, registry);
	if (blocker) {
		const identity = formatModelStringWithRouting(model);
		return fail(identity === trimmed ? blocker.reason : `(${identity}) ${blocker.reason}`, blocker.unavailable);
	}
	// The literal id won over a `:level` split unless the match needed the split.
	const level = resolved.explicitThinkingLevel
		? splitThinkingSuffix(trimmed, -1, MAX_THINKING_SUFFIX_OPTIONS).level
		: undefined;
	const identity = formatModelStringWithRouting(model);
	return { selector: level ? `${identity}:${level}` : identity, model };
}
