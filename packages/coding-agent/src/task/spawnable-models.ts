/**
 * Which models a subagent may run on when a call names one with `model` (task items, eval `agent()`
 * and `workpool()`), and how such a request resolves.
 *
 * A subagent can use any chat model the session can call now: its provider has credentials and is
 * disabled by neither the operator's nor the live `disabledProviders`, it is inside every non-empty
 * `enabledModels` scope (the operator's and the live one), it is on the caller's active provider in
 * offline mode (`models.offline`), and both the operator's and the live `task.perCallModelAllow`
 * lists admit its canonical identity. Project settings replace arrays, so applying the operator's
 * view too lets a repository narrow these lists but never widen them.
 *
 * A request is either one exact `provider/model-id[@upstream][:level]` selector or a chat role preset
 * (`smol`, `@smol`, `pi/smol`, optionally `:level`) that resolves the way agent frontmatter `@role`
 * does among the models above, where an allowlisted pinned route admits its unpinned base; the
 * model it resolves to (pin included) must itself be spawnable. A request that cannot be satisfied
 * fails; it never falls back to another model.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getUpstreamPin } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	filterAvailableModelsByEnabledPatterns,
	findOpenRouterRouteVariant,
	findScopedModelIndex,
	formatModelString,
	formatModelStringWithRouting,
	resolveConfiguredModelPatterns,
	resolveExactModelIdentity,
	resolveExplicitModelRole,
	resolveModelOverride,
} from "../config/model-resolver";
import { getKnownRoleIds, isKindRole, LEGACY_MODEL_ROLE_ALIAS_PREFIX } from "../config/model-roles";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix, splitUpstreamRouting } from "../config/model-selector";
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

const UNKNOWN_ROLE_REASON =
	"is an unknown role preset; name a role preset or one exact provider/model-id (patterns and partial ids are not accepted)";

/** Why a known model cannot run as a subagent model; `unavailable` marks availability rather than policy. */
interface SpawnBlocker {
	reason: string;
	unavailable: boolean;
}

/** One resolved `enabledModels` scope, kept in both shapes its membership checks need. */
interface EnabledScope {
	models: Model<Api>[];
	entries: { model: Model<Api> }[];
}

/** What a subagent may run on now, read once per call from the live and the operator's settings. */
interface SpawnContext {
	/** Live settings: role values, match preferences, and the session's order. */
	settings: Settings;
	/** Credentialed chat models, in registry order. */
	chat: Model<Api>[];
	/** Providers either view disables. */
	disabled: ReadonlySet<string>;
	/** Each non-empty `enabledModels` scope (live first), resolved against its own settings view. */
	scopes: EnabledScope[];
	/** Each non-empty `task.perCallModelAllow` list; entries are canonical identities compared literally. */
	allowlists: string[][];
	/** See {@link offlineSpawnProvider}. */
	offlineProvider: string | null | undefined;
}

/**
 * The live view (project and subagent-injected layers included) and the operator's
 * ({@link Settings.grantAuthority}). A project file replaces arrays, so each list-valued restriction
 * applies from both: a project list can narrow the operator's but never replace it.
 */
function spawnContext(
	settings: Settings,
	registry: SpawnModelRegistry,
	offlineProvider: string | null | undefined,
): SpawnContext {
	const views = [settings, settings.grantAuthority()];
	const disabled = new Set<string>();
	for (const view of views) for (const provider of disabledProviderIds(view)) disabled.add(provider);
	const chat = registry.getAvailable("chat");
	const enabled = disabled.size > 0 ? chat.filter(model => !disabled.has(model.provider)) : chat;
	const scopes: EnabledScope[] = [];
	const allowlists: string[][] = [];
	for (const view of views) {
		const patterns = cfgEnabledModels.get(view);
		if (patterns.length > 0) {
			const models = filterAvailableModelsByEnabledPatterns(enabled, patterns, view);
			scopes.push({ models, entries: models.map(model => ({ model })) });
		}
		const allow = cfgTaskPerCallModelAllow.get(view);
		if (allow.length > 0) allowlists.push(allow.map(entry => entry.trim()));
	}
	return { settings, chat, disabled, scopes, allowlists, offlineProvider };
}

/** Inside every `enabledModels` scope. A pin may take its unpinned scope slot, never another pin's. */
function inEnabledScopes(model: Model<Api>, ctx: SpawnContext): boolean {
	const base = formatModelString(model);
	return ctx.scopes.every(
		scope =>
			findScopedModelIndex(scope.entries, model) !== -1 ||
			findOpenRouterRouteVariant(base, scope.models) !== undefined,
	);
}

/** Every allowlist names `model` or, for an unpinned model, a pinned route of it, so a role may resolve to it. */
function allowlistsMayAdmit(ctx: SpawnContext, model: Model<Api>): boolean {
	const identity = formatModelStringWithRouting(model);
	const unpinned = getUpstreamPin(model) === undefined;
	return ctx.allowlists.every(allow =>
		allow.some(entry => entry === identity || (unpinned && splitUpstreamRouting(entry)?.base === identity)),
	);
}

function offlineBlocker(model: Model<Api>, offlineProvider: string | null | undefined): SpawnBlocker | undefined {
	if (offlineProvider === undefined || model.provider === offlineProvider) return undefined;
	const reason =
		offlineProvider === null
			? "is blocked: offline mode (models.offline) allows no provider: the caller has no active model"
			: `uses provider "${model.provider}", but offline mode (models.offline) allows only provider "${offlineProvider}"`;
	return { reason, unavailable: false };
}

function spawnBlocker(model: Model<Api>, ctx: SpawnContext): SpawnBlocker | undefined {
	if (ctx.disabled.has(model.provider)) {
		return { reason: `uses provider "${model.provider}", which is disabled (disabledProviders)`, unavailable: true };
	}
	const kind = modelKind(model);
	if (kind !== "chat") {
		return { reason: `is a ${kind} model; a subagent needs a chat model`, unavailable: true };
	}
	// An OpenRouter route variant counts as its listed base model.
	if (
		!ctx.chat.some(candidate => candidate.provider === model.provider && candidate.id === model.id) &&
		!findOpenRouterRouteVariant(formatModelString(model), ctx.chat)
	) {
		return {
			reason: `has no credentials: provider "${model.provider}" is not logged in or configured`,
			unavailable: true,
		};
	}
	const offline = offlineBlocker(model, ctx.offlineProvider);
	if (offline) return offline;
	if (!inEnabledScopes(model, ctx)) {
		return { reason: "is excluded by this session's enabledModels scope", unavailable: false };
	}
	const identity = formatModelStringWithRouting(model);
	if (!ctx.allowlists.every(allow => allow.includes(identity))) {
		return { reason: "is not listed in task.perCallModelAllow", unavailable: false };
	}
	return undefined;
}

/**
 * Credentialed chat models no view disables, inside every `enabledModels` scope and on the offline
 * provider, in the live scope's order (registry order without one), so role resolution ranks ties
 * exactly as the session does.
 */
function scopedModels(ctx: SpawnContext): Model<Api>[] {
	let models: Model<Api>[];
	if (ctx.scopes.length === 0) {
		models = ctx.disabled.size > 0 ? ctx.chat.filter(model => !ctx.disabled.has(model.provider)) : ctx.chat;
	} else {
		const seen = new Set<string>();
		models = ctx.scopes
			.flatMap(scope => scope.models)
			.filter(model => {
				const identity = formatModelStringWithRouting(model);
				if (seen.has(identity)) return false;
				seen.add(identity);
				return inEnabledScopes(model, ctx);
			});
	}
	const offline = ctx.offlineProvider;
	return offline === undefined ? models : models.filter(model => model.provider === offline);
}

/** The models a role preset resolves among; the model it picks still has to pass {@link spawnBlocker}. */
function rolePool(ctx: SpawnContext): Model<Api>[] {
	const scoped = scopedModels(ctx);
	return ctx.allowlists.length > 0 ? scoped.filter(model => allowlistsMayAdmit(ctx, model)) : scoped;
}

/**
 * `models.offline`: the only provider a subagent may use — the caller's active provider; `undefined`
 * when not offline, `null` when offline and the caller has no active provider. Reads the live setting,
 * as the executor's dispatch guard does, so preflight and dispatch agree.
 */
export function offlineSpawnProvider(
	settings: Settings,
	activeProvider: string | undefined,
): string | null | undefined {
	if (!cfgOffline.get(settings)) return undefined;
	return activeProvider ?? null;
}

/**
 * Chat models a subagent can run on now (rule 1), sorted by provider then identity. An allowlisted
 * pinned route is listed as its `provider/id@upstream` identity; its unpinned base only when allowed too.
 */
export function listSpawnableModels(
	settings: Settings,
	registry: SpawnModelRegistry,
	offlineProvider?: string | null,
): Model<Api>[] {
	const ctx = spawnContext(settings, registry, offlineProvider);
	const listed = new Map<string, Model<Api>>();
	for (const model of scopedModels(ctx)) {
		const identity = formatModelStringWithRouting(model);
		if (ctx.allowlists.every(allow => allow.includes(identity))) listed.set(identity, model);
	}
	// A pinned allowlist entry names a route the scope may hold only as its unpinned base.
	for (const entry of ctx.allowlists.flat()) {
		if (listed.has(entry) || !splitUpstreamRouting(entry)) continue;
		const route = resolveExactModelIdentity(entry, { getAvailable: () => ctx.chat });
		if (route && !spawnBlocker(route, ctx)) listed.set(entry, route);
	}
	return [...listed.values()].sort((a, b) => {
		if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
		const left = formatModelStringWithRouting(a);
		const right = formatModelStringWithRouting(b);
		return left < right ? -1 : left > right ? 1 : 0;
	});
}

/**
 * Why `model` cannot run as a subagent model now (rule 1/4 reason text incl. list_models pointer), or
 * undefined when spawnable. OpenRouter route variants count as their listed base model.
 */
export function spawnableModelProblem(
	model: Model<Api>,
	settings: Settings,
	registry: SpawnModelRegistry,
	offlineProvider?: string | null,
): string | undefined {
	const blocker = spawnBlocker(model, spawnContext(settings, registry, offlineProvider));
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

/** The selector a role stands for: `@role[:level]`, or the caller's own model with `:level` replacing its own. */
function roleSource(role: string, level: string | undefined, ctx: SpawnContext, sessionModel: string | undefined) {
	if (!sessionModel || !inheritsSessionModel(role, ctx.settings)) return level ? `@${role}:${level}` : `@${role}`;
	if (!level) return sessionModel;
	// A literal id ending in a level-shaped segment wins; only a split-off level is the session's own to replace.
	const own = resolveModelOverride([sessionModel], { getAvailable: () => ctx.chat }, ctx.settings, {
		exactOnly: true,
	}).model;
	const identity = own
		? formatModelStringWithRouting(own)
		: splitThinkingSuffix(sessionModel, -1, MAX_THINKING_SUFFIX_OPTIONS).base;
	return `${identity}:${level}`;
}

/** A role preset's resolution, or the model it reaches that a subagent may not use. */
type RoleOutcome =
	| { resolution: Omit<PerCallModelResolution, "role"> }
	| { blocked: { identity: string; blocker: SpawnBlocker } };

/**
 * A chat role resolved the way agent frontmatter `@role[:level]` resolves, trying its patterns in
 * order within {@link rolePool} and keeping the first whose model (pin included) is spawnable. When
 * none is, the first blocked model it reaches (in the pool, else among all credentialed chat models)
 * explains why.
 */
function resolveRole(
	role: string,
	level: string | undefined,
	ctx: SpawnContext,
	pool: Model<Api>[],
	sessionModel: string | undefined,
): RoleOutcome | undefined {
	const patterns = resolveConfiguredModelPatterns(roleSource(role, level, ctx, sessionModel), ctx.settings);
	if (patterns.length === 0) return undefined;
	let blocked: RoleOutcome | undefined;
	for (const candidates of [pool, ctx.chat]) {
		for (const pattern of patterns) {
			const resolved = resolveModelOverride([pattern], { getAvailable: () => candidates }, ctx.settings);
			if (!resolved.model) continue;
			const identity = formatModelStringWithRouting(resolved.model);
			const blocker = spawnBlocker(resolved.model, ctx);
			if (blocker) {
				blocked ??= { blocked: { identity, blocker } };
				continue;
			}
			// The second pass only explains a failure; the session would not pick outside the pool.
			if (candidates !== pool) continue;
			const selector =
				resolved.explicitThinkingLevel && resolved.thinkingLevel
					? `${identity}:${resolved.thinkingLevel}`
					: identity;
			return { resolution: { selector, model: resolved.model } };
		}
		if (blocked) return blocked;
	}
	return undefined;
}

/**
 * Every chat role preset (built-in + custom, kind roles excluded) and what it resolves to now.
 * `sessionModel` is the caller's own model, which `default` (and an unset `task`) stand for.
 */
export function listRolePresets(
	settings: Settings,
	registry: SpawnModelRegistry,
	sessionModel?: string,
	offlineProvider?: string | null,
): RolePreset[] {
	const ctx = spawnContext(settings, registry, offlineProvider);
	const pool = rolePool(ctx);
	return getKnownRoleIds(settings)
		.filter(role => !isKindRole(role))
		.map(role => {
			const preset: RolePreset = { role, configured: Boolean(settings.getModelRole(role)?.trim()) };
			// Roles known only from tags or cycle order have no value to resolve.
			const outcome = resolveExplicitModelRole(`@${role}`, settings)
				? resolveRole(role, undefined, ctx, pool, sessionModel)
				: undefined;
			if (outcome && "resolution" in outcome) preset.selector = outcome.resolution.selector;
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
 * (and an unset `task`) resolve to, as in agent frontmatter. `offlineProvider`: see {@link offlineSpawnProvider}.
 */
export function resolvePerCallModel(
	requested: string,
	settings: Settings,
	registry: SpawnModelRegistry,
	sessionModel?: string,
	offlineProvider?: string | null,
): PerCallModelResolution {
	const trimmed = requested.trim();
	const fail = (reason: string, unavailable: boolean): never => {
		const message = `Per-call model ${JSON.stringify(requested)} ${reason}. ${LIST_MODELS_POINTER}`;
		throw unavailable ? new PerCallModelUnavailableError(message) : new PerCallModelError(message);
	};
	const ctx = spawnContext(settings, registry, offlineProvider);

	const roleRequest = requestedRole(trimmed, settings);
	if (roleRequest) {
		const { name, level, alias } = roleRequest;
		if (isKindRole(name)) {
			return fail(`names the ${name} role, which selects ${name} models; a subagent needs a chat model`, false);
		}
		if (!alias && !getKnownRoleIds(settings).includes(name)) return fail(UNKNOWN_ROLE_REASON, false);
		const outcome = alias ? resolveRole(alias, level, ctx, rolePool(ctx), sessionModel) : undefined;
		if (!outcome) return fail(`names role preset "${name}", which resolves to no model a subagent can use now`, true);
		if ("blocked" in outcome) {
			const { identity, blocker } = outcome.blocked;
			return fail(
				`names role preset "${name}", which resolves to ${identity}; that model ${blocker.reason}`,
				blocker.unavailable,
			);
		}
		return { ...outcome.resolution, role: name };
	}

	const lookup = (selector: string) => {
		const find = (models: Model<Api>[]) =>
			resolveModelOverride([selector], { getAvailable: () => models }, settings, { exactOnly: true });
		const all = find(registry.getAll("all"));
		return all.model ? all : find(ctx.chat);
	};
	const resolved = lookup(trimmed);
	const model = resolved.model;
	if (!model) {
		// `pi/` is the legacy role prefix: a request no catalog model claims meant a role.
		if (trimmed.startsWith(LEGACY_MODEL_ROLE_ALIAS_PREFIX)) return fail(UNKNOWN_ROLE_REASON, false);
		const routing = splitUpstreamRouting(trimmed);
		const base = routing && lookup(routing.base).model;
		if (routing && base) {
			return fail(
				`pins upstream "${routing.upstream}", but provider "${base.provider}" does not support @upstream routing`,
				true,
			);
		}
		return fail(
			"is an unknown model: no catalog model has this exact provider/model-id (patterns, lists, and partial ids are not accepted)",
			true,
		);
	}
	const blocker = spawnBlocker(model, ctx);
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
