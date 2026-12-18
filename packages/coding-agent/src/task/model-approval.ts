/**
 * Approval for the per-call `model` selector on task items, eval `agent()` and
 * `workpool()`.
 *
 * A model-facing selector may only pick a chat model the operator already
 * names: a configured chat role's value, the selected agent's own frontmatter
 * model (only when that agent is bundled or user-level), or the parent's live
 * model. Glob values route roles as usual but never grant. Grants come from
 * {@link Settings.grantAuthority}, which
 * leaves out project settings: a repository's files are writable by the agent,
 * so they and subagent-injected settings can only narrow the result (allowlist,
 * disabled agents). Catalog membership, credentials, built-in role defaults,
 * project agent frontmatter, other agents' frontmatter and saved transcripts
 * grant nothing. `task.perCallModelAllow`, when set, narrows the result to the
 * exact models it lists.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import type { AgentSource } from "./task-details";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix, splitUpstreamRouting } from "../config/model-selector";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	findOpenRouterRouteVariant,
	formatModelString,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	type ModelMatchPreferences,
	normalizeModelPatternList,
	resolveExplicitModelRole,
	resolveModelOverride,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { isKindRole, LEGACY_MODEL_ROLE_ALIAS_PREFIX } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { cfgTaskDisabledAgents, cfgTaskPerCallModelAllow } from "./settings";

/** Ends every per-call model error a caller sees. */
export const LIST_MODELS_POINTER =
	"Call list_models for the models you may pass as `model`; do not substitute another model.";

/** A per-call model request could not be dispatched or restored. */
export class PerCallModelError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PerCallModelError";
	}
}

/** The per-call model is not an available chat model, so no grant applies. */
export class PerCallModelUnavailableError extends PerCallModelError {
	constructor(message: string) {
		super(message);
		this.name = "PerCallModelUnavailableError";
	}
}

/**
 * Inputs that grant per-call models; nothing here is persisted as a grant. `settings` is read live,
 * so configuration changes apply to the next request: its grant authority grants, while its own
 * merged view (project and subagent-injected layers included) can only narrow. Spawn snapshots the
 * agent, parent model and match preferences; cold revival snapshots the agent and preferences but
 * reads the live parent on each request.
 */
export interface PerCallModelGrants {
	settings: Settings;
	agentName: string;
	agentSource?: AgentSource;
	/** The selected agent's frontmatter `model`. */
	agentModel?: string | string[];
	/** The selected agent is no longer discovered (cold revival): its frontmatter grants nothing. */
	agentRemoved?: boolean;
	/** The parent's model at spawn, or its live model on each cold-revival request, including any `@upstream` pin. */
	parentModelPattern?: string;
	/** Spawn-time selector preferences; unrelated later model usage cannot change a grant. */
	matchPreferences?: ModelMatchPreferences;
}

type ApprovalRegistry = Pick<ModelRegistry, "getAll" | "getAvailable">;

/**
 * The one model an exact entry names: a literal catalog id wins over a `:level`
 * split, and an `@upstream` pin stays part of the identity. Undefined when the
 * entry is not an exact selector in the full catalog, including unavailable models.
 */
function exactIdentity(entry: string, catalog: Model<Api>[]): string | undefined {
	const model = resolveModelOverride([entry], { getAvailable: () => catalog }, undefined, { exactOnly: true }).model;
	return model ? formatModelStringWithRouting(model) : undefined;
}

/** A parent only grants a route that an exact selector can represent without discarding routing policy. */
export function parentModelGrantPattern(model: Model<Api>): string | undefined {
	const selector = formatModelStringWithRouting(model);
	const compat = model.compat;
	if (!compat || typeof compat !== "object") return selector;
	for (const key of ["openRouterRouting", "vercelGatewayRouting"] as const) {
		const routing: unknown = (compat as Readonly<Record<string, unknown>>)[key];
		if (routing === undefined) continue;
		if (
			!routing ||
			typeof routing !== "object" ||
			Object.keys(routing).length !== 1 ||
			!("only" in routing) ||
			!Array.isArray(routing.only) ||
			routing.only.length !== 1 ||
			typeof routing.only[0] !== "string" ||
			!routing.only[0] ||
			selector !== `${formatModelString(model)}@${routing.only[0]}`
		) {
			return undefined;
		}
	}
	return selector;
}

/** Operator-owned grant selectors, with bare role values resolved to exact selectors when a registry is supplied. */
export interface PerCallModelAdvertisement {
	roles: { role: string; patterns: string[] }[];
	allowlist: string[];
	/**
	 * True when the caller's live model cannot be written as one selector, or a non-empty allowlist does not list it,
	 * so the own-model clause would name a model dispatch refuses.
	 */
	parentModelWithheld: boolean;
}

/**
 * Operator-configured selectors that grant a per-call model. Role aliases are
 * skipped rather than expanded: a configured role's value is a grant of its
 * own, and an unconfigured role would only route through built-in defaults.
 */
function modelGrantPatterns(source: string | string[] | undefined, settings: Settings): string[] {
	const patterns = new Set<string>();
	for (const pattern of normalizeModelPatternList(source)) {
		const bare = pattern.toLowerCase();
		if (bare === "default" || bare === "inherit" || resolveExplicitModelRole(pattern, settings)) continue;
		patterns.add(pattern);
	}
	return [...patterns];
}

function configuredRoleGrantPatterns(settings: Settings): PerCallModelAdvertisement["roles"] {
	return Object.entries(settings.getModelRoles()).flatMap(([role, value]) => {
		if (isKindRole(role)) return [];
		const patterns = modelGrantPatterns(value, settings);
		return patterns.length > 0 ? [{ role, patterns }] : [];
	});
}

/** The allowlist compares canonical identities literally; it never resolves or case-folds entries. */
function allowlistAdmitsIdentity(allow: string[], identity: string): boolean {
	return allow.length === 0 || allow.some(entry => entry.trim() === identity);
}

/**
 * The operator's allowlist and the live one, which includes project and subagent-injected layers.
 * A model must satisfy both, so a project list can narrow the operator's but never replace it.
 */
function perCallAllowlists(settings: Settings): [operator: string[], live: string[]] {
	return [cfgTaskPerCallModelAllow.get(settings.grantAuthority()), cfgTaskPerCallModelAllow.get(settings)];
}

function allowlistsAdmitIdentity(allowlists: string[][], identity: string): boolean {
	return allowlists.every(allow => allowlistAdmitsIdentity(allow, identity));
}

/** A non-exact role value resolves by the same preferences for approval and advertisement. */
function resolveGrantPattern(
	pattern: string,
	chat: Model<Api>[],
	catalog: Model<Api>[],
	matchPreferences?: ModelMatchPreferences,
) {
	const knownLiteralId = catalog.some(candidate => candidate.id === pattern);
	const candidates = knownLiteralId ? chat.filter(candidate => candidate.id === pattern) : chat;
	return resolveModelRoleValue(pattern, candidates, { matchPreferences });
}

/**
 * Inputs a cached approval result was computed from: the operator view, the live settings
 * revision, and the catalog snapshot (absent when the computation never read the catalog).
 */
interface ApprovalCacheKey {
	authority: Settings;
	revision: number;
	catalog?: Model<Api>[];
}

function isCurrent(cached: ApprovalCacheKey | undefined, settings: Settings, registry?: ApprovalRegistry): boolean {
	return (
		cached !== undefined &&
		cached.authority === settings.grantAuthority() &&
		cached.revision === settings.revision &&
		(cached.catalog === undefined || cached.catalog === registry?.getAll())
	);
}

type AdvertisedGrants = Omit<PerCallModelAdvertisement, "parentModelWithheld"> & { allowlists: string[][] };

/** Whether startup prompt metadata must resolve a bare operator-granted model against the catalog. */
export function modelGrantAdvertisementNeedsCatalog(settings: Settings): boolean {
	return configuredRoleGrantPatterns(settings.grantAuthority()).some(({ patterns }) =>
		patterns.some(pattern => !/[*?]/.test(pattern) && !pattern.includes("/")),
	);
}

const advertisementCache = new WeakMap<Settings, ApprovalCacheKey & AdvertisedGrants>();

/**
 * Turns granting values into selectors a caller can send; globs never grant, so they are skipped.
 * Provider-qualified values are shown as written (compared to the allowlists
 * without a `:level`), so rendering never composes the full catalog; a bare value needs the registry
 * to name its provider.
 */
function grantAdvertiser(settings: Settings, registry: ApprovalRegistry | undefined) {
	const authority = settings.grantAuthority();
	const allowlists = perCallAllowlists(settings);
	let models: { chat: Model<Api>[]; catalog: Model<Api>[]; preferences: ModelMatchPreferences } | undefined;
	const advertise = (pattern: string): string | undefined => {
		if (/[*?]/.test(pattern)) return undefined;
		if (pattern.includes("/")) {
			const base = splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS).base;
			return allowlistsAdmitIdentity(allowlists, base) || allowlistsAdmitIdentity(allowlists, pattern)
				? pattern
				: undefined;
		}
		if (!registry) return undefined;
		models ??= {
			chat: registry.getAvailable("chat"),
			catalog: registry.getAll(),
			preferences: getModelMatchPreferences(authority),
		};
		const resolved = resolveGrantPattern(pattern, models.chat, models.catalog, models.preferences);
		if (!resolved.model) return undefined;
		const identity = formatModelStringWithRouting(resolved.model);
		if (!allowlistsAdmitIdentity(allowlists, identity)) return undefined;
		return resolved.explicitThinkingLevel && resolved.thinkingLevel
			? `${identity}:${resolved.thinkingLevel}`
			: identity;
	};
	return {
		allowlists,
		/** The catalog snapshot, when advertising read it. */
		catalog: () => models?.catalog,
		/** Each value's advertised selector, without duplicates or values that cannot be sent. */
		selectors: (patterns: string[]): string[] => [
			...new Set(patterns.map(advertise).filter(selector => selector !== undefined)),
		],
	};
}

/** Each granting role value as a selector a caller can send. */
function advertisedGrants(
	settings: Settings,
	registry: ApprovalRegistry | undefined,
): ApprovalCacheKey & AdvertisedGrants {
	const authority = settings.grantAuthority();
	const advertiser = grantAdvertiser(settings, registry);
	const { allowlists } = advertiser;
	const [operatorAllow, liveAllow] = allowlists;
	const roles = configuredRoleGrantPatterns(authority).flatMap(({ role, patterns }) => {
		const selectors = advertiser.selectors(patterns);
		return selectors.length > 0 ? [{ role, patterns: selectors }] : [];
	});
	return {
		authority,
		revision: settings.revision,
		catalog: advertiser.catalog(),
		roles,
		allowlist: [...new Set((operatorAllow.length > 0 ? operatorAllow : liveAllow).map(entry => entry.trim()))].filter(
			entry => allowlistsAdmitIdentity(allowlists, entry),
		),
		allowlists,
	};
}

/**
 * Prompt data: only operator-owned settings grant; they and the live (project or subagent-injected)
 * settings narrow the advertised selectors. Reused until the settings or catalog change.
 */
export function getPerCallModelAdvertisement(
	settings: Settings,
	parentModel?: Model<Api>,
	registry?: ApprovalRegistry,
): PerCallModelAdvertisement {
	let grants = advertisementCache.get(settings);
	if (!grants || !isCurrent(grants, settings, registry)) {
		grants = advertisedGrants(settings, registry);
		advertisementCache.set(settings, grants);
	}
	const parentPattern = parentModel && parentModelGrantPattern(parentModel);
	return {
		roles: grants.roles,
		allowlist: grants.allowlist,
		// Same literal comparison dispatch applies to the allowlist.
		parentModelWithheld:
			parentModel !== undefined &&
			(parentPattern === undefined || !allowlistsAdmitIdentity(grants.allowlists, parentPattern)),
	};
}

/** Whether the agent's own frontmatter may grant: bundled or user-level, and disabled neither by the operator nor live. */
function isTrustedAgent(settings: Settings, name: string, source: AgentSource | undefined): boolean {
	// Live settings can disable an agent the operator left enabled, never the reverse.
	return (
		(source === "bundled" || source === "user") &&
		!cfgTaskDisabledAgents.get(settings.grantAuthority()).includes(name) &&
		!cfgTaskDisabledAgents.get(settings).includes(name)
	);
}

/**
 * Prompt data: per agent, the selectors its own frontmatter `model` grants a per-call `model` on a
 * spawn of that agent, as {@link getPerCallModelAdvertisement} renders role grants. Agents whose
 * frontmatter grants nothing are left out.
 */
export function getAgentModelGrants(
	agents: readonly { name: string; source: AgentSource; model?: string | string[] }[],
	settings: Settings,
	registry?: ApprovalRegistry,
): { agent: string; patterns: string[] }[] {
	const authority = settings.grantAuthority();
	const advertiser = grantAdvertiser(settings, registry);
	return agents.flatMap(({ name, source, model }) => {
		if (!isTrustedAgent(settings, name, source)) return [];
		const selectors = advertiser.selectors(modelGrantPatterns(model, authority));
		return selectors.length > 0 ? [{ agent: name, patterns: selectors }] : [];
	});
}

function perCallModelGrantPatterns(grants: PerCallModelGrants): string[] {
	const settings = grants.settings.grantAuthority();
	const trustedAgent = !grants.agentRemoved && isTrustedAgent(grants.settings, grants.agentName, grants.agentSource);
	return [
		...new Set([
			...configuredRoleGrantPatterns(settings).flatMap(({ patterns }) => patterns),
			...modelGrantPatterns(trustedAgent ? grants.agentModel : undefined, settings),
			...modelGrantPatterns(grants.parentModelPattern, settings),
		]),
	];
}

/** Whether the configuration grants this model; the caller has already checked chat availability. */
function computeGranted(
	target: string,
	grants: PerCallModelGrants,
	chat: Model<Api>[],
	catalog: Model<Api>[],
): boolean {
	if (!allowlistsAdmitIdentity(perCallAllowlists(grants.settings), target)) return false;
	return perCallModelGrantPatterns(grants).some(pattern => {
		// Full-catalog literals win even when unavailable, so :low and [1m] never broaden a grant.
		const exact = exactIdentity(pattern, catalog);
		if (exact !== undefined) return exact === target;
		// A glob routes the role but never grants: the operator must name each per-call model.
		if (/[*?]/.test(pattern)) return false;
		const resolved = resolveGrantPattern(pattern, chat, catalog, grants.matchPreferences).model;
		return resolved !== undefined && formatModelStringWithRouting(resolved) === target;
	});
}

/**
 * Decisions per grants object for models found available, reused until the settings (including
 * disabled providers) or the catalog change. Like the spawn-time match preferences, a fuzzy role
 * value keeps its resolution meanwhile; a credential removed later fails the request itself.
 */
const decisionCache = new WeakMap<
	PerCallModelGrants,
	ApprovalCacheKey & { catalog: Model<Api>[]; decisions: Map<string, boolean> }
>();

/** Why a catalog model is not an available chat model. */
export function perCallModelUnavailableReason(model: Model<Api>, settings: Settings): string {
	const kind = modelKind(model);
	if (kind !== "chat")
		return `it is ${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} model; a subagent needs a chat model`;
	if (
		disabledProviderIds(settings).has(model.provider) ||
		disabledProviderIds(settings.grantAuthority()).has(model.provider)
	) {
		return `provider "${model.provider}" is disabled (disabledProviders)`;
	}
	return `provider "${model.provider}" has no credentials or does not offer it`;
}

/**
 * Why no model in `available` matches a per-call selector, naming a catalog model's missing credentials,
 * a pin the base model cannot take, or a role alias.
 */
export function unmatchedPerCallModelReason(
	perCallModel: string,
	available: Model<Api>[],
	catalog: Model<Api>[],
	settings: Settings,
): string {
	const exact = (selector: string, models: Model<Api>[]) =>
		resolveModelOverride([selector], { getAvailable: () => models }, settings, { exactOnly: true }).model;
	const known = exact(perCallModel.trim(), catalog);
	if (known) return perCallModelUnavailableReason(known, settings);
	const routing = splitUpstreamRouting(perCallModel.trim());
	const base = routing && exact(routing.base, available);
	if (routing && base) {
		return `provider "${base.provider}" does not support @upstream routing, so it cannot pin upstream "${routing.upstream}"`;
	}
	if (perCallModel.trim().startsWith(LEGACY_MODEL_ROLE_ALIAS_PREFIX)) {
		return "per-call `model` takes no role aliases; pass the role's model shown by list_models";
	}
	return "no available model has this exact provider/model-id and thinking level";
}

/** Why `models.offline` hides a per-call model; `allowedProvider` is the caller's provider, `null` when it has none. */
export function offlinePerCallModelReason(allowedProvider: string | null): string {
	return `offline mode (models.offline) allows only ${allowedProvider ? `the active provider "${allowedProvider}"` : "the caller's active provider, and it has none"}, and no available chat model there has this exact provider/model-id`;
}

/** Why a spawn refuses `target`, an available chat model's canonical identity, that no grant approves. */
export function unapprovedPerCallModelReason(target: string, settings: Settings): string {
	return perCallAllowlists(settings).some(allow => allow.length > 0)
		? `it names the catalog model ${target}, which a spawn does not approve: task.perCallModelAllow must list that exact model and an operator setting must name it`
		: `it names the catalog model ${target}, which no operator setting approves`;
}

/**
 * Whether `model` is an available chat model the configuration grants, judged on its canonical
 * identity: `unavailable` when it is not an available chat model, else `approved` or `denied`.
 */
function perCallModelDecision(
	model: Model<Api>,
	target: string,
	grants: PerCallModelGrants,
	registry: ApprovalRegistry,
): "approved" | "denied" | "unavailable" {
	let cache = decisionCache.get(grants);
	if (!cache || !isCurrent(cache, grants.settings, registry)) {
		cache = {
			authority: grants.settings.grantAuthority(),
			revision: grants.settings.revision,
			catalog: registry.getAll(),
			decisions: new Map(),
		};
		decisionCache.set(grants, cache);
	}
	let granted = cache.decisions.get(target);
	if (granted === undefined) {
		const chat = registry.getAvailable("chat");
		// Unavailability is never cached: a login can make the model available without a settings change.
		if (
			!chat.some(candidate => candidate.provider === model.provider && candidate.id === model.id) &&
			!findOpenRouterRouteVariant(formatModelString(model), chat)
		) {
			return "unavailable";
		}
		granted = computeGranted(target, grants, chat, cache.catalog);
		cache.decisions.set(target, granted);
	}
	return granted ? "approved" : "denied";
}

/**
 * Whether {@link assertPerCallModelApproved} accepts `model`: an available chat model whose canonical
 * identity (not the selector that named it) the configuration grants. Never throws.
 */
export function isPerCallModelApproved(
	model: Model<Api>,
	grants: PerCallModelGrants,
	registry: ApprovalRegistry,
): boolean {
	return perCallModelDecision(model, formatModelStringWithRouting(model), grants, registry) === "approved";
}

/** Throw {@link PerCallModelError} unless `model` is an available chat model the configuration approves. */
export function assertPerCallModelApproved(
	model: Model<Api>,
	grants: PerCallModelGrants,
	registry: ApprovalRegistry,
): void {
	const target = formatModelStringWithRouting(model);
	const decision = perCallModelDecision(model, target, grants, registry);
	if (decision === "approved") return;
	if (decision === "unavailable") {
		throw new PerCallModelUnavailableError(
			`Per-call model ${target} is not an available chat model: ${perCallModelUnavailableReason(model, grants.settings)}. ${LIST_MODELS_POINTER}`,
		);
	}
	const allowGuidance = perCallAllowlists(grants.settings).some(allow => allow.length > 0)
		? " It must also be listed in task.perCallModelAllow."
		: "";
	throw new PerCallModelError(
		`Per-call model ${target} is not approved for agent "${grants.agentName}": use a model named by a chat role configured outside project settings, the selected agent's own frontmatter (bundled or user-level agents only), or the parent's model.${allowGuidance} Catalog or credentials alone do not approve a model. ${LIST_MODELS_POINTER}`,
	);
}
