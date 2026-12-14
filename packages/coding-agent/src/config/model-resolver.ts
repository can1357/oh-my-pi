import {
	MAX_THINKING_SUFFIX_OPTIONS,
	parseThinkingSuffix,
	splitThinkingSuffix,
	parseModelString,
	splitSpeedSuffix,
	splitUpstreamRouting,
} from "./model-selector";
import type { ModelSpeed } from "./service-tier";
/**
 * Model resolution, scoping, and initial selection.
 *
 * Layering:
 * - `matchExactModel`, then `matchPartialModel`, form the matching engine. Order: exact `provider/id`
 *   reference (with variant-alias and OpenRouter routed/date fallbacks) →
 *   exact bare id → retired variant alias → substring (bare selectors only)
 *   with alias-vs-dated pick.
 * - `parseModelPatternWithContext`/`parseModelPattern` layer the selector
 *   grammar on top: trailing `:level` thinking suffixes (`splitThinkingSuffix`)
 *   and `@upstream` provider routing (`splitUpstreamRouting`).
 * - Everything else (`resolveModelFromString`, `resolveModelOverride*`,
 *   `resolveRoleSelection`, `resolveModelScope`, `resolveCliModel`,
 *   `findSmolModel`/`findSlowModel`) adapts inputs — roles, settings patterns,
 *   CLI flags, scope globs — onto that pipeline.
 */

import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import { resolveBareVariantSelector, resolveVariantSelector } from "@oh-my-pi/pi-catalog/compat/collapse";
import { cascadeRulesRevision, catalogAxisProviders } from "@oh-my-pi/pi-catalog/compat/cascade";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { collapseVariantId, stripThinkingVariantSuffix } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { modelMatchesHost } from "@oh-my-pi/pi-catalog/hosts";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity";
import {
	getBundledModelSlice,
	getUpstreamPin,
	modelsAreEqual,
	routedModelsAreEqual,
} from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models";
import { fuzzyMatch } from "../utils/fuzzy";
import { globToRegExp } from "../utils/glob";
import { logger } from "@oh-my-pi/pi-utils";
import {
	AUTO_THINKING,
	automaticThinkingLevel,
	concreteThinkingLevel,
	parseConfiguredThinkingLevel,
	resolveThinkingLevelForModel,
} from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { isAuthenticated, kNoAuth, type ModelRegistry } from "./model-registry";
import {
	DEFAULT_MODEL_ROLE_ALIAS,
	formatModelRoleAlias,
	LEGACY_MODEL_ROLE_ALIAS_PREFIX,
	MODEL_ROLE_ALIAS_PREFIX,
	MODEL_ROLE_IDS,
	type ModelRole,
} from "./model-roles";
import type { Settings } from "./settings";

import { cfgDisabledModels, cfgDisabledProviders, cfgEnabledModels, cfgModelProviderOrder } from "./model-settings";
import { cfgRetryFallbackChains } from "../session/settings";

/**
 * Pick the first auto-selectable provider-default model in availability order.
 * A provider's default is the model its discovery marks as the account default
 * (`isProviderDefault`), else its bundled `default-model`.
 *
 * When `hasConcreteCredential` is supplied and at least one available model
 * belongs to a provider with a concrete credential, the candidate pool is
 * restricted to those providers first. This keeps a provider that is merely
 * *ambiently* available — an `amazon-bedrock`/`google-vertex` transport that
 * self-resolves credentials from a stray `~/.aws` profile or Application
 * Default Credentials — from winning the startup default over the provider the
 * user actually signed into (issue #9967). A provider that is the *only*
 * credentialed option is still selected.
 *
 * If multiple providers expose that same default id, rank only that shared-id
 * group by canonical provider priority so native/OAuth transports beat mirrors
 * without changing unrelated provider fallback precedence.
 * Providers with `automatic-default #false` remain available to explicit model
 * selectors but cannot become the startup fallback.
 */
export function pickDefaultAvailableModel(
	availableModels: Model<Api>[],
	hasConcreteCredential?: (provider: string) => boolean,
): Model<Api> | undefined {
	const autoSelectable = availableModels.filter(model => providerEntry(model.provider)?.automaticDefault !== false);
	const models =
		hasConcreteCredential === undefined
			? autoSelectable
			: (() => {
					const concreteAuthByProvider = new Map<string, boolean>();
					const concrete = autoSelectable.filter(model => {
						const cached = concreteAuthByProvider.get(model.provider);
						if (cached !== undefined) return cached;
						const hasConcreteAuth = hasConcreteCredential(model.provider);
						concreteAuthByProvider.set(model.provider, hasConcreteAuth);
						return hasConcreteAuth;
					});
					return concrete.length > 0 ? concrete : autoSelectable;
				})();
	const accountDefaultProviders = new Set(
		models.filter(model => model.isProviderDefault).map(model => model.provider),
	);
	const isDefaultForProvider = (model: Model<Api>): boolean =>
		accountDefaultProviders.has(model.provider)
			? model.isProviderDefault === true
			: DEFAULT_MODEL_PER_PROVIDER[model.provider] === model.id;
	const firstDefault = models.find(isDefaultForProvider);
	if (!firstDefault) return models[0];

	const providerPriority = buildModelProviderPriorityRank();
	const sharedDefaultMatches = models.filter(model => model.id === firstDefault.id && isDefaultForProvider(model));
	return [...sharedDefaultMatches].sort((a, b) => {
		const aRank = providerPriority.get(a.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
		const bRank = providerPriority.get(b.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
		if (aRank !== bRank) return aRank - bRank;
		return models.indexOf(a) - models.indexOf(b);
	})[0];
}

export interface ScopedModel {
	model: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel: boolean;
}

function matchingGlobModels(pattern: string, availableModels: readonly Model<Api>[]): Model<Api>[] {
	const glob = new Bun.Glob(pattern.toLowerCase());
	return availableModels.filter(model => {
		const fullId = `${model.provider}/${model.id}`;
		return glob.match(fullId.toLowerCase()) || glob.match(model.id.toLowerCase());
	});
}

function resolveGlobScopePattern(
	pattern: string,
	availableModels: readonly Model<Api>[],
): { models: Model<Api>[]; thinkingLevel?: ThinkingLevel; explicitThinkingLevel: boolean } {
	// Glob scopes describe which models are enabled, not per-role thinking.
	// Coerce the `auto` sentinel to a concrete-only view so scope callers stay
	// typed on `ThinkingLevel` and `enabledModels: [\"openai/*:auto\"]` doesn't
	// pin a stray per-model level.
	const strictSuffix = splitThinkingSuffix(pattern);
	if (strictSuffix.level !== undefined) {
		const thinkingLevel = concreteThinkingLevel(strictSuffix.level);
		return {
			models: matchingGlobModels(strictSuffix.base, availableModels),
			thinkingLevel,
			explicitThinkingLevel: thinkingLevel !== undefined,
		};
	}

	const maxSuffix = splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS);
	if (maxSuffix.level !== undefined) {
		const literalMatches = matchingGlobModels(pattern, availableModels);
		if (literalMatches.length > 0) {
			return { models: literalMatches, thinkingLevel: undefined, explicitThinkingLevel: false };
		}
		const thinkingLevel = concreteThinkingLevel(maxSuffix.level);
		return {
			models: matchingGlobModels(maxSuffix.base, availableModels),
			thinkingLevel,
			explicitThinkingLevel: thinkingLevel !== undefined,
		};
	}

	return {
		models: matchingGlobModels(pattern, availableModels),
		thinkingLevel: undefined,
		explicitThinkingLevel: false,
	};
}

/**
 * Format a model as "provider/modelId" string.
 */
export function formatModelString(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

/** A pin can occupy its unpinned scope slot, but never another pin's slot. */
export function findScopedModelIndex(scoped: ReadonlyArray<{ model: Model }>, model: Model | undefined): number {
	if (!model) return -1;
	const exact = scoped.findIndex(entry => routedModelsAreEqual(entry.model, model));
	if (exact !== -1) return exact;
	return scoped.findIndex(entry => modelsAreEqual(entry.model, model) && getUpstreamPin(entry.model) === undefined);
}

/**
 * Split a `:<speed>` suffix off a `--model`/`/model` selector (see {@link splitSpeedSuffix}) unless the
 * whole selector is the id or `provider/id` of one of `models`: a literal id wins over a speed as it
 * does over a thinking level.
 */
export function splitCliModelSpeed(
	selector: string,
	models: readonly Model<Api>[],
): { base: string; speed?: ModelSpeed } {
	const split = splitSpeedSuffix(selector);
	if (!split.speed) return split;
	const lowered = selector.toLowerCase();
	const literal = models.some(
		model => model.id.toLowerCase() === lowered || formatModelString(model).toLowerCase() === lowered,
	);
	return literal ? { base: selector } : split;
}

export function formatModelStringWithRouting(model: Model<Api>): string {
	const selector = formatModelString(model);
	const upstream = getUpstreamPin(model);
	return upstream ? `${selector}@${upstream}` : selector;
}

/** Restore a canonical model identity without interpreting any part of its id as a thinking selector. */
export function resolveExactModelIdentity(
	identity: string,
	modelRegistry: ModelLookupRegistry,
): Model<Api> | undefined {
	const models = modelRegistry.getAvailable();
	const literal = models.find(model => formatModelStringWithRouting(model) === identity);
	if (literal) return literal;
	const routing = splitUpstreamRouting(identity);
	if (!routing) return findOpenRouterRouteVariant(identity, models);
	const base =
		models.find(model => formatModelString(model) === routing.base) ??
		findOpenRouterRouteVariant(routing.base, models);
	if (!base || !supportsUpstreamRouting(base)) return undefined;
	const routed = applyUpstreamRouting(base, routing.upstream);
	return formatModelStringWithRouting(routed) === identity ? routed : undefined;
}

function getOpenRouterRouteSuffix(modelId: string): { baseId: string; suffix: string } | undefined {
	const colonIdx = modelId.lastIndexOf(":");
	if (colonIdx === -1) {
		return undefined;
	}

	const suffix = modelId.slice(colonIdx + 1).trim();
	// `max` is a thinking-level suffix, never an OpenRouter route suffix, so
	// `openrouter/<id>:max` falls through to the max-aware selector split instead of
	// being cloned into a literal `<id>:max` model id with the reasoning level lost.
	if (!suffix || parseThinkingSuffix(suffix, MAX_THINKING_SUFFIX_OPTIONS)) {
		return undefined;
	}

	// `model@rev:free` can derive from `model@rev`; `model:free@host` must resolve its pin separately.
	if (suffix.includes("@") && splitUpstreamRouting(modelId)) return undefined;
	return { baseId: modelId.slice(0, colonIdx), suffix };
}

function stripOpenRouterDateSuffix(modelId: string): string | undefined {
	const stripped = modelId.replace(/-\d{8}(?=$|:)/i, "");
	return stripped !== modelId ? stripped : undefined;
}

function getOpenRouterFallbackModelIds(modelId: string): string[] {
	const orderedCandidates: string[] = [];
	const queue = [modelId];
	const seen = new Set<string>();

	while (queue.length > 0) {
		const candidate = queue.shift();
		if (!candidate || seen.has(candidate)) {
			continue;
		}
		seen.add(candidate);
		orderedCandidates.push(candidate);

		const routedSuffix = getOpenRouterRouteSuffix(candidate);
		if (routedSuffix) {
			queue.push(routedSuffix.baseId);
		}

		const strippedDate = stripOpenRouterDateSuffix(candidate);
		if (strippedDate) {
			queue.push(strippedDate);
		}
	}

	return orderedCandidates;
}

function cloneModelWithRequestedId(model: Model<Api>, requestedId: string): Model<Api> {
	return {
		...model,
		id: requestedId,
		...(model.name === model.id ? { name: requestedId } : {}),
	};
}

/**
 * An OpenRouter route variant (`openrouter/<id>:nitro`) of a literal catalog model, cloned the way
 * full selector resolution clones it, so exact-only lookups accept the variants it accepts.
 * Undefined for other providers, thinking-level suffixes, or a base the catalog lacks.
 */
export function findOpenRouterRouteVariant(selector: string, models: Model<Api>[]): Model<Api> | undefined {
	const prefix = "openrouter/";
	if (!selector.startsWith(prefix)) return undefined;
	const modelId = selector.slice(prefix.length);
	const route = getOpenRouterRouteSuffix(modelId);
	if (!route) return undefined;
	const base = models.find(model => model.provider === "openrouter" && model.id === route.baseId);
	return base ? cloneModelWithRequestedId(base, modelId) : undefined;
}

const AMAZON_BEDROCK_PROVIDER = "amazon-bedrock";
const BEDROCK_INFERENCE_PROFILE_ARN =
	/^arn:aws(?:-[a-z]+)*:bedrock:[a-z0-9-]+:[0-9]*:(?:application-inference-profile|inference-profile)\/[a-z0-9][a-z0-9._:-]*$/i;

function hasBedrockInferenceProfileThinkingSuffix(modelId: string): boolean {
	const { base, level } = splitThinkingSuffix(modelId, -1, MAX_THINKING_SUFFIX_OPTIONS);
	return level !== undefined && BEDROCK_INFERENCE_PROFILE_ARN.test(base.trim());
}

function resolveBedrockInferenceProfileModelId(
	modelId: string,
	availableModels: readonly Model<Api>[],
): Model<Api> | undefined {
	const requestedId = modelId.trim();
	if (hasBedrockInferenceProfileThinkingSuffix(requestedId) || !BEDROCK_INFERENCE_PROFILE_ARN.test(requestedId)) {
		return undefined;
	}

	const template = availableModels.find(model => model.provider.toLowerCase() === AMAZON_BEDROCK_PROVIDER);
	if (!template) return undefined;

	return buildModel({
		id: requestedId,
		name: "Bedrock inference profile",
		api: "bedrock-converse-stream",
		provider: AMAZON_BEDROCK_PROVIDER,
		baseUrl: template.baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...(template.headers ? { headers: template.headers } : {}),
		...(template.resolveHeaders ? { resolveHeaders: template.resolveHeaders } : {}),
		...(template.transport !== undefined ? { transport: template.transport } : {}),
		...(template.guardrailIdentifier !== undefined ? { guardrailIdentifier: template.guardrailIdentifier } : {}),
		...(template.guardrailVersion !== undefined ? { guardrailVersion: template.guardrailVersion } : {}),
		...(template.guardrailTrace !== undefined ? { guardrailTrace: template.guardrailTrace } : {}),
		...(template.requestMetadata !== undefined ? { requestMetadata: template.requestMetadata } : {}),
	});
}

function resolveBedrockInferenceProfileReference(
	provider: string,
	modelId: string,
	availableModels: readonly Model<Api>[],
): Model<Api> | undefined {
	if (provider.toLowerCase() !== AMAZON_BEDROCK_PROVIDER) return undefined;
	return resolveBedrockInferenceProfileModelId(modelId, availableModels);
}

/** OpenRouter and Vercel AI Gateway are the aggregators that honor per-request upstream routing. */
function supportsUpstreamRouting(model: Model<Api>): boolean {
	return modelMatchesHost(model, "openrouter") || modelMatchesHost(model, "vercelAIGateway");
}

/** Pin a resolved aggregator model to a single upstream provider via its compat routing block. */
function applyUpstreamRouting(model: Model<Api>, upstream: string): Model<Api> {
	if (getUpstreamPin(model) === upstream) return model;
	const aggregatorModel = model as Model<"openai-completions">;
	const routing = { only: [upstream] };
	return buildModel({
		...model,
		compat: modelMatchesHost(model, "vercelAIGateway")
			? { ...aggregatorModel.compatConfig, vercelGatewayRouting: routing }
			: { ...aggregatorModel.compatConfig, openRouterRouting: routing },
	} as ModelSpec<Api>);
}

/** A registry row for `source`'s model carrying `source`'s upstream pin, so a metadata refresh keeps the route. */
export function withUpstreamPinOf(model: Model<Api>, source: Model<Api>): Model<Api> {
	const upstream = getUpstreamPin(source);
	return upstream && supportsUpstreamRouting(model) ? applyUpstreamRouting(model, upstream) : model;
}

const kAllowList = Symbol("model-resolver.allowList");
type AllowList = Model<Api>[] & { [kAllowList]?: true };

/**
 * Mark `allowed` as an allow-list, so matching never re-pins its routes. The mark lives on this
 * array instance: a filtered or spread copy is an open pool again.
 */
function markAllowList(allowed: Model<Api>[]): Model<Api>[] {
	(allowed as AllowList)[kAllowList] = true;
	return allowed;
}

function isAllowList(models: readonly Model<Api>[]): boolean {
	return (models as AllowList)[kAllowList] === true;
}

/** An explicit session or startup scope as an allow-list. */
export function scopeAllowList(scoped: ReadonlyArray<{ model: Model<Api> }>): Model<Api>[] {
	return markAllowList(scoped.map(entry => entry.model));
}

const kRevisionSuffixIndex = Symbol("model-resolver.revisionSuffixIndex");
const kProviderModelIndex = Symbol("model-resolver.providerIndex");
const kProviderExactIndex = Symbol("model-resolver.providerExactIndex");
const kProviderSpellingIndex = Symbol("model-resolver.providerSpellingIndex");
type ProviderIndexKey = typeof kProviderModelIndex | typeof kProviderExactIndex | typeof kProviderSpellingIndex;
type ModelsWithProviderIndex = readonly Model<Api>[] & {
	[key in ProviderIndexKey]?: Map<string, Model<Api> | null>;
} & {
	[kRevisionSuffixIndex]?: {
		revision: number;
		byId: Map<string, Model<Api>>;
	};
};

/**
 * Collapse the dotted revision spelling aggregators use (`claude-fable-5.1`,
 * `gpt-4.1`) onto the dashed spelling first-party ids use (`claude-fable-5-1`,
 * `gpt-4-1`). Only digit-bounded dots are separators; anything else stays
 * verbatim so unrelated punctuation never coalesces.
 */
export function revisionSpellingKey(id: string): string {
	return id.toLowerCase().replace(/(?<=\d)\.(?=\d)/g, "-");
}

interface ModelPoolIndexes {
	rows: readonly Model<Api>[];
	providers?: Map<string, Model<Api>[]>;
	ids?: Map<string, Model<Api>[]>;
	order?: Map<string, number>;
	partial?: Map<string, Model<Api>[]>;
}

const kPoolIndexes = Symbol("model-resolver.poolIndexes");
type IndexedPool = readonly Model<Api>[] & { [kPoolIndexes]?: ModelPoolIndexes };
let recentPoolIndexes: WeakRef<ModelPoolIndexes> | undefined;

/**
 * Registry refresh/discovery replaces model rows, but availability and role filters allocate
 * a new array even when no rows changed. Reuse an index only for the same ordered row snapshot:
 * membership, metadata replacements, and preference tie order all invalidate it.
 */
function indexesForPool(rows: IndexedPool): ModelPoolIndexes {
	if (rows[kPoolIndexes]) return rows[kPoolIndexes];
	const recent = recentPoolIndexes?.deref();
	let index: ModelPoolIndexes;
	if (recent && recent.rows.length === rows.length && rows.every((row, i) => row === recent.rows[i])) {
		index = recent;
	} else {
		// Remember the ordered references, not the caller's mutable array: a later
		// filter must not match an old index if the original array was repurposed.
		index = { rows: Object.isFrozen(rows) ? rows : rows.slice() };
		recentPoolIndexes = new WeakRef(index);
	}
	if (Object.isExtensible(rows)) rows[kPoolIndexes] = index;
	return index;
}

/** `pool` contains only the named provider's rows; null means multiple rows matched. */
function lookupProviderId(
	pool: ModelsWithProviderIndex,
	id: string,
	key: ProviderIndexKey,
): Model<Api> | null | undefined {
	let index = pool[key];
	if (!index) {
		index = new Map<string, Model<Api> | null>();
		for (const model of pool) {
			const entry = providerIndexId(model.id, key);
			index.set(entry, index.has(entry) ? null : model);
		}
		pool[key] = index;
	}
	return index.get(id);
}

function providerIndexId(id: string, key: ProviderIndexKey): string {
	if (key === kProviderExactIndex) return id;
	return key === kProviderModelIndex ? id.toLowerCase() : revisionSpellingKey(id);
}

const kProviderWireRouteIndex = Symbol("model-resolver.wireRouteIndex");
type ModelsWithWireRouteIndex = readonly Model<Api>[] & {
	[kProviderWireRouteIndex]?: Map<string, Model<Api> | null>;
};

/**
 * Reverse index over collapsed models' `thinking.effortRouting`:
 * For one provider, `wireId` → the logical model that routes to it. Families collapsed
 * at discovery time (Devin's dynamic catalog) carry no hand-table alias, so
 * their raw upstream uids would otherwise be unselectable. Ambiguous wire ids
 * (two logical models routing to one uid) map to the `null` sentinel and
 * resolve to nothing, exactly like the exact-id index.
 */
function getProviderWireRouteIndex(providerModels: ModelsWithWireRouteIndex): Map<string, Model<Api> | null> {
	const cached = providerModels[kProviderWireRouteIndex];
	if (cached) return cached;
	const index = new Map<string, Model<Api> | null>();
	for (const m of providerModels) {
		const routing = m.thinking?.effortRouting;
		if (routing === undefined) continue;
		for (const effort in routing) {
			const wireId = routing[effort as keyof typeof routing];
			if (wireId === undefined) continue;
			const key = wireId.toLowerCase();
			const existing = index.get(key);
			if (existing === undefined) {
				index.set(key, m);
			} else if (existing !== null && existing !== m) {
				index.set(key, null); // ambiguous sentinel; do not overwrite back
			}
		}
	}
	providerModels[kProviderWireRouteIndex] = index;
	return index;
}

/** Index only rows whose policy provider could assign a suffix (including custom providerType aliases). */
function revisionSuffixMatch(pool: ModelsWithProviderIndex, id: string): Model<Api> | undefined {
	const revision = cascadeRulesRevision();
	let cache = pool[kRevisionSuffixIndex];
	if (cache?.revision !== revision) {
		const scope = catalogAxisProviders("selectorRevisionSuffix");
		const byId = new Map<string, Model<Api>>();
		for (const model of pool) {
			if (scope && !scope.has(model.providerType ?? model.provider)) continue;
			const suffix = resolveCatalogPolicy(model).selectorRevisionSuffix;
			if (typeof suffix !== "string" || !suffix) continue;
			const modelId = model.id.toLowerCase();
			const lowerSuffix = suffix.toLowerCase();
			if (!modelId.endsWith(lowerSuffix)) continue;
			const base = modelId.slice(0, -lowerSuffix.length);
			if (!byId.has(base)) byId.set(base, model); // first candidate wins, even on a case collision
		}
		cache = pool[kRevisionSuffixIndex] = { revision, byId };
	}
	return cache.byId.get(id);
}

/** Partition resolver candidates without changing the order of duplicates in any bucket. */
export function groupModelCandidates(
	models: readonly Model<Api>[],
	field: "id" | "provider",
): Map<string, Model<Api>[]> {
	const groups = new Map<string, Model<Api>[]>();
	for (const model of models) {
		const key = model[field].toLowerCase();
		const bucket = groups.get(key);
		if (bucket) bucket.push(model);
		else groups.set(key, [model]);
	}
	return groups;
}

export function resolveProviderModelReference(
	provider: string,
	modelId: string,
	availableModels: readonly Model<Api>[],
	settings?: Settings,
): Model<Api> | undefined {
	const normalizedProvider = provider.trim().toLowerCase();
	const trimmedModelId = modelId.trim();
	if (!normalizedProvider || !trimmedModelId || availableModels.length === 0) {
		return undefined;
	}

	const indexes = indexesForPool(availableModels);
	const providers = (indexes.providers ??= groupModelCandidates(availableModels, "provider"));
	const providerModels = providers.get(normalizedProvider);
	if (!providerModels) return undefined;
	const exactCase = lookupProviderId(providerModels, trimmedModelId, kProviderExactIndex);
	if (exactCase !== undefined) return exactCase ?? undefined; // duplicate exact ids are also ambiguous folded

	const normalizedModelId = trimmedModelId.toLowerCase();
	const exact = lookupProviderId(providerModels, normalizedModelId, kProviderModelIndex);
	if (exact === null) {
		return undefined; // ambiguous
	}
	if (exact !== undefined) {
		return exact;
	}

	// Retired effort-tier variant ids resolve to their collapsed logical
	// model: hand-table aliases first, then the `X-thinking` → `X` grammar
	// for auto-derived pairs. Exact lookup above always wins while raw is live.
	const collapsedVariant = collapseVariantId(normalizedProvider, normalizedModelId);
	const variantAliasId =
		resolveVariantSelector(normalizedProvider, normalizedModelId) ??
		(collapsedVariant.thinkingVariant ? collapsedVariant.logicalId : undefined);
	if (variantAliasId) {
		const aliased = lookupProviderId(providerModels, variantAliasId.toLowerCase(), kProviderModelIndex);
		if (aliased) {
			return aliased;
		}
	}

	// Dynamically collapsed families have no hand-table alias: fall back to the
	// per-effort wire ids the live model routes to, so a raw upstream uid still
	// selects its logical model. The exact lookup above keeps a live raw model
	// winning over the collapsed carrier.
	const routed = getProviderWireRouteIndex(providerModels).get(normalizedModelId);
	if (routed) {
		return routed;
	}

	const bedrockInferenceProfile = resolveBedrockInferenceProfileReference(provider, modelId, providerModels);
	if (bedrockInferenceProfile) {
		return bedrockInferenceProfile;
	}

	// Dotted vs dashed revision spelling (`anthropic/claude-fable-5.1` for the
	// first-party `claude-fable-5-1`). Resolving it here, inside the named
	// provider, keeps the selector from falling through to the exact-bare-id
	// phase, where the dotted form is verbatim an aggregator id (OpenRouter's
	// `anthropic/claude-fable-5.1`) and would silently re-bind the request.
	const spelled = lookupProviderId(providerModels, revisionSpellingKey(normalizedModelId), kProviderSpellingIndex);
	if (spelled) {
		return spelled;
	}

	// Revision-pinned ids (Vertex `claude-opus-4-8@default`) are also named without
	// the revision the catalog declares for them (`selector-revision-suffix`).
	if (!normalizedModelId.includes("@")) {
		const revisioned = revisionSuffixMatch(providerModels, normalizedModelId);
		if (revisioned) return revisioned;
	}

	if (normalizedProvider !== "openrouter") {
		return undefined;
	}

	for (const fallbackId of getOpenRouterFallbackModelIds(modelId).slice(1)) {
		const fallback = lookupProviderId(providerModels, fallbackId.toLowerCase(), kProviderModelIndex);
		if (fallback === null) {
			return undefined;
		}
		if (fallback !== undefined) {
			const resolved = cloneModelWithRequestedId(fallback, modelId);
			// The synthesized route variant is judged on the same rules as catalog rows so a
			// denied selector cannot slip through by never having a catalog row of its own.
			if (settings && modelIsDisabled(resolved, settings)) return undefined;
			return resolved;
		}
	}

	return undefined;
}

export interface ModelMatchPreferences {
	/** Most-recently-used model keys (provider/modelId) to prefer when ambiguous. */
	usageOrder?: string[];
	/** Provider precedence used for ambiguous unqualified model patterns. */
	providerOrder?: readonly string[];
	/** Providers to deprioritize when no recent usage or provider priority is available. */
	deprioritizeProviders?: string[];
	/**
	 * Whether a provider exists beyond the models matched against, such as a
	 * discovery provider whose cache is still empty: a `provider/id` selector
	 * naming one never falls back to another provider's ids.
	 */
	isKnownProvider?: (provider: string) => boolean;
}

export type ModelLookupRegistry = Pick<ModelRegistry, "getAvailable">;
type CliModelRegistry = Pick<ModelRegistry, "getAll" | "getAvailable"> &
	Partial<Pick<ModelRegistry, "hasProvider" | "getProviderModels">>;

/** `provider/id` → last position in the snapshot, used only to break a preference tie. */
function getModelOrderIndex(availableModels: readonly Model<Api>[]): Map<string, number> {
	const indexes = indexesForPool(availableModels);
	if (indexes.order) return indexes.order;
	const index = new Map<string, number>();
	for (let i = 0; i < availableModels.length; i += 1) {
		index.set(formatModelString(availableModels[i]), i);
	}
	indexes.order = index;
	return index;
}

interface ModelPreferenceContext {
	modelUsageRank: Map<string, number>;
	providerUsageRank: Map<string, number>;
	providerPriorityRank: Map<string, number>;
	deprioritizedProviders: Set<string>;
	modelOrder: Map<string, number>;
	isKnownProvider: ((provider: string) => boolean) | undefined;
}

function buildPreferenceContext(
	availableModels: Model<Api>[],
	preferences: ModelMatchPreferences | undefined,
): ModelPreferenceContext {
	const modelUsageRank = new Map<string, number>();
	const providerUsageRank = new Map<string, number>();
	const usageOrder = preferences?.usageOrder ?? [];
	for (let i = 0; i < usageOrder.length; i += 1) {
		const key = usageOrder[i];
		if (!modelUsageRank.has(key)) {
			modelUsageRank.set(key, i);
		}
		const parsed = parseModelString(key);
		if (parsed && !providerUsageRank.has(parsed.provider)) {
			providerUsageRank.set(parsed.provider, i);
		}
	}
	const providerPriorityRank = buildModelProviderPriorityRank(preferences?.providerOrder);
	const deprioritizedProviders = new Set(preferences?.deprioritizeProviders ?? []);

	return {
		modelUsageRank,
		providerUsageRank,
		providerPriorityRank,
		deprioritizedProviders,
		get modelOrder() {
			return getModelOrderIndex(availableModels);
		},
		isKnownProvider: preferences?.isKnownProvider,
	};
}

export function getModelMatchPreferences(settings?: Settings): ModelMatchPreferences {
	if (!settings) return { usageOrder: undefined, providerOrder: undefined };
	return {
		usageOrder: settings.getStorage()?.getModelUsageOrder(),
		providerOrder: cfgModelProviderOrder.get(settings),
	};
}

function mergeModelMatchPreferences(
	settings: Settings | undefined,
	preferences: ModelMatchPreferences | undefined,
): ModelMatchPreferences {
	const settingsPreferences = getModelMatchPreferences(settings);
	return {
		usageOrder: preferences?.usageOrder ?? settingsPreferences.usageOrder,
		providerOrder: preferences?.providerOrder ?? settingsPreferences.providerOrder,
		deprioritizeProviders: preferences?.deprioritizeProviders,
		isKnownProvider: preferences?.isKnownProvider,
	};
}

function pickPreferredModel(candidates: Model<Api>[], context: ModelPreferenceContext): Model<Api> {
	if (candidates.length <= 1) return candidates[0];
	return [...candidates].sort((a, b) => {
		const aKey = formatModelString(a);
		const bKey = formatModelString(b);
		const aUsage = context.modelUsageRank.get(aKey);
		const bUsage = context.modelUsageRank.get(bKey);
		if (aUsage !== undefined || bUsage !== undefined) {
			return (aUsage ?? Number.POSITIVE_INFINITY) - (bUsage ?? Number.POSITIVE_INFINITY);
		}

		const aProviderPriority = context.providerPriorityRank.get(a.provider.toLowerCase());
		const bProviderPriority = context.providerPriorityRank.get(b.provider.toLowerCase());
		if (aProviderPriority !== undefined || bProviderPriority !== undefined) {
			return (aProviderPriority ?? Number.POSITIVE_INFINITY) - (bProviderPriority ?? Number.POSITIVE_INFINITY);
		}

		const aProviderUsage = context.providerUsageRank.get(a.provider);
		const bProviderUsage = context.providerUsageRank.get(b.provider);
		if (aProviderUsage !== undefined || bProviderUsage !== undefined) {
			return (aProviderUsage ?? Number.POSITIVE_INFINITY) - (bProviderUsage ?? Number.POSITIVE_INFINITY);
		}

		const aDeprioritized = context.deprioritizedProviders.has(a.provider);
		const bDeprioritized = context.deprioritizedProviders.has(b.provider);
		if (aDeprioritized !== bDeprioritized) {
			return aDeprioritized ? 1 : -1;
		}

		const aOrder = context.modelOrder.get(aKey) ?? 0;
		const bOrder = context.modelOrder.get(bKey) ?? 0;
		return aOrder - bOrder;
	})[0];
}

/**
 * Helper to check if a model ID looks like an alias (no date suffix)
 * Dates are typically in format: -20241022 or -20250929
 */
function isAlias(id: string): boolean {
	// Check if ID ends with -latest
	if (id.endsWith("-latest")) return true;

	// Check if ID ends with a date pattern (-YYYYMMDD)
	const datePattern = /-\d{8}$/;
	return !datePattern.test(id);
}

function includeSyntheticAllowedModels(available: Model<Api>[], allowedModels: Iterable<Model<Api>>): Model<Api>[] {
	const allowedByKey = new Map<string, Model<Api>[]>();
	for (const model of allowedModels) {
		const key = formatModelString(model);
		const routes = allowedByKey.get(key);
		if (!routes) {
			allowedByKey.set(key, [model]);
		} else if (!routes.some(route => routedModelsAreEqual(route, model))) {
			routes.push(model);
		}
	}
	if (allowedByKey.size === 0) return [];

	const result: Model<Api>[] = [];
	for (const model of available) {
		const key = formatModelString(model);
		const allowed = allowedByKey.get(key);
		if (allowed) {
			result.push(...allowed);
			allowedByKey.delete(key);
		}
	}

	for (const routes of allowedByKey.values()) result.push(...routes);
	return result;
}

/**
 * Provider-lock a raw-id cross match.
 *
 * A slash-prefixed selector like `anthropic/claude-opus-5` is ambiguous: it is
 * both the `anthropic` provider's canonical selector and — verbatim — an
 * OpenRouter aggregator model id. When the named provider genuinely carries
 * that model id in the bundled catalog but the model is missing from the
 * candidate set (provider disabled, no credentials, or filtered out), letting
 * the raw-id fallback re-bind the request onto a different provider's
 * same-named model is a silent, expensive surprise — typically the aggregator's
 * copy (OpenRouter bills published per-token Claude prices). Such a reference
 * is provider-locked: it must fail rather than shadow.
 *
 * The lock only applies when the named provider carries the exact id in the
 * bundled catalog. An aggregator raw id the named provider does NOT carry
 * (e.g. `openai/gpt-4o:extended` — `openai` bundles `gpt-4o`, not the
 * `:extended` variant) is legitimately an aggregator id and keeps resolving
 * through the raw-id fallback, so bare aggregator selectors keep working.
 */
function isProviderLockedCrossMatch(pattern: string, matchedModel: Model<Api>): boolean {
	const slashIdx = pattern.indexOf("/");
	if (slashIdx <= 0) {
		return false;
	}
	const provider = pattern.slice(0, slashIdx).toLowerCase();
	const modelId = revisionSpellingKey(pattern.slice(slashIdx + 1));
	if (matchedModel.provider.toLowerCase() === provider) {
		return false;
	}
	// A cross-provider exact-id match on a provider that has no bundled
	// catalog at all is a user-configured custom provider (models.json /
	// models.yml): the user wrote this literal id explicitly, so resolving
	// it is stated intent rather than an aggregator shadow, and the lock
	// must not fire (#8800). Bundled providers (e.g. OpenRouter) keep the
	// lock below unchanged.
	if (!getBundledModelSlice(matchedModel.provider.toLowerCase()).length) {
		return false;
	}
	// Case- and revision-spelling-insensitive on both halves: the surrounding
	// matcher lowercases the selector before comparing ids, and
	// resolveProviderModelReference accepts `5.1` for `5-1`, so the lock must
	// not evaporate on either variance (catalog provider keys are lowercase;
	// model ids may not be).
	return getBundledModelSlice(provider).some(m => revisionSpellingKey(m.id) === modelId);
}

/**
 * Find an exact explicit provider/model match.
 */
function findExactModelReferenceMatch(modelReference: string, availableModels: Model<Api>[]): Model<Api> | undefined {
	const trimmedReference = modelReference.trim();
	if (!trimmedReference) {
		return undefined;
	}

	const slashIndex = trimmedReference.indexOf("/");
	if (slashIndex !== -1) {
		const provider = trimmedReference.substring(0, slashIndex).trim();
		const modelId = trimmedReference.substring(slashIndex + 1).trim();
		if (provider && modelId) {
			return resolveProviderModelReference(provider, modelId, availableModels);
		}
	}
	return undefined;
}
/**
 * The exact phase of model matching. Tries, in order:
 * 1. exact `provider/id` reference (variant-alias and OpenRouter routed/date
 *    fallbacks included),
 * 2. exact bare id (preference-ranked),
 * 3. retired effort-tier variant alias (collapsed catalog entries).
 * Returns null for a provider-locked cross match; the caller must not try a substring.
 */
function matchExactModel(
	modelPattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
): Model<Api> | null | undefined {
	const exactRefMatch = findExactModelReferenceMatch(modelPattern, availableModels);
	if (exactRefMatch) {
		return exactRefMatch;
	}

	// Exact ID match (case-insensitive) — this must happen before the
	// provider-qualified cut-off below so raw IDs that contain slashes (for example OpenRouter model
	// IDs like "openai/gpt-4o:extended") still resolve as IDs instead of being
	// misread as a provider-qualified selector. A provider-qualified pattern
	// whose named provider carries the id stays locked to that provider when its
	// only exact-id matches live on a different provider (isProviderLockedCrossMatch).
	const lowerPattern = modelPattern.toLowerCase();
	const indexes = indexesForPool(availableModels);
	const byId = (indexes.ids ??= groupModelCandidates(availableModels, "id"));
	const exactMatches = byId.get(lowerPattern);
	if (exactMatches) {
		const unlockedMatches = exactMatches.filter(m => !isProviderLockedCrossMatch(modelPattern, m));
		if (unlockedMatches.length > 0) {
			return pickPreferredModel(unlockedMatches, context);
		}
		return null;
	}

	const bedrockInferenceProfile = resolveBedrockInferenceProfileModelId(modelPattern, availableModels);
	if (bedrockInferenceProfile) {
		return bedrockInferenceProfile;
	}

	// Retired effort-tier variant ids (bare, no provider prefix) resolve to
	// their collapsed logical model; models from the providers whose table
	// declared the alias win ties. Auto-derived `X-thinking` pairs resolve
	// through the grammar fallback.
	const bareAlias = resolveBareVariantSelector(modelPattern);
	const bareAliasTargetId = bareAlias?.id ?? stripThinkingVariantSuffix(modelPattern);
	if (bareAliasTargetId) {
		const lowerAliasTarget = bareAliasTargetId.toLowerCase();
		const aliasMatches = byId.get(lowerAliasTarget);
		if (aliasMatches) {
			const preferred = bareAlias ? aliasMatches.filter(m => bareAlias.providers.includes(m.provider)) : [];
			return pickPreferredModel(preferred.length > 0 ? preferred : aliasMatches, context);
		}
	}

	return undefined;
}

function matchPartialModel(
	modelPattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
): Model<Api> | undefined {
	const indexes = indexesForPool(availableModels);
	// A `provider/modelId` selector naming a known provider resolves exactly or
	// not at all: the exact phases above already covered its ids and aliases, and
	// fuzzy-matching within the provider would silently run a sibling model
	// (`anthropic/claude-haiku-5-5` → `claude-haiku-4-5`). Returning undefined also
	// lets the aggregator routing fallback apply `@upstream` slugs.
	const slashIndex = modelPattern.indexOf("/");
	if (slashIndex !== -1) {
		const lowerProvider = modelPattern.substring(0, slashIndex).toLowerCase();
		// Known means in this candidate set, a catalog provider (KDL), even one
		// with no bundled rows or credentials, or one the caller knows otherwise (a
		// discovery provider with an empty cache): absent from an availability-filtered
		// pool, its selector must still not fall through to another provider's raw
		// ids (`google/gemini-2.5` → OpenRouter's `google/gemini-2.5-*`).
		if (
			(indexes.providers ??= groupModelCandidates(availableModels, "provider")).has(lowerProvider) ||
			providerEntry(lowerProvider) ||
			context.isKnownProvider?.(lowerProvider)
		) {
			return undefined;
		}
		// The prefix is not a known provider, so treat the slash as part of the
		// raw model ID and continue with generic matching.
	}

	// Cache candidates, not a choice: usage order and provider preferences are live on every call.
	// Keep the cache bounded even for arbitrary user-entered selectors.
	const lowerPattern = modelPattern.toLowerCase();
	const cache = (indexes.partial ??= new Map());
	let candidates = cache.get(lowerPattern);
	if (!candidates) {
		candidates = [];
		let haveAlias = false;
		let newestDateId: string | undefined;
		for (const model of availableModels) {
			if (!model.id.toLowerCase().includes(lowerPattern) && !model.name?.toLowerCase().includes(lowerPattern)) {
				continue;
			}
			if (isAlias(model.id)) {
				if (!haveAlias) candidates.length = 0;
				haveAlias = true;
			} else {
				if (haveAlias) continue;
				if (newestDateId === undefined || model.id.localeCompare(newestDateId) > 0) {
					candidates.length = 0;
					newestDateId = model.id;
				}
				if (model.id !== newestDateId) continue;
			}
			candidates.push(model);
		}
		if (cache.size >= 32) cache.clear();
		cache.set(lowerPattern, candidates);
	}
	return candidates.length ? pickPreferredModel(candidates, context) : undefined;
}

/**
 * The not-found hint for a `provider/id` selector: ` Did you mean a, b, c?` naming up
 * to three ids of that provider that fuzzy-match the id (thinking suffix ignored),
 * or `""` when the selector names no known provider or nothing is close.
 * Provider-qualified selectors never resolve to these; they only feed the message.
 */
export function providerModelHint(selector: string, models: readonly Model<Api>[]): string {
	const slashIndex = selector.indexOf("/");
	if (slashIndex === -1) return "";
	const lowerProvider = selector.slice(0, slashIndex).toLowerCase();
	const modelId = splitThinkingSuffix(selector.slice(slashIndex + 1), -1, MAX_THINKING_SUFFIX_OPTIONS).base;
	const nearMatches = models
		.filter(model => model.provider.toLowerCase() === lowerProvider)
		.map(model => ({ model, match: fuzzyMatch(modelId, model.id) }))
		.filter(entry => entry.match.matches)
		.sort((a, b) => a.match.score - b.match.score)
		.slice(0, 3)
		.map(entry => formatModelString(entry.model));
	return nearMatches.length > 0 ? ` Did you mean ${nearMatches.join(", ")}?` : "";
}

/**
 * Recover the effort a retired wire-tier id (e.g. `gemini-3.8-flash-high`) implied before it was
 * collapsed into a logical model. Only a route owned by exactly one level carries intent: the
 * model's default wire id and ids shared by several levels imply nothing, so the caller's level
 * still applies.
 */
function inferWireRouteThinkingLevel(pattern: string, model: Model<Api>): ConfiguredThinkingLevel | undefined {
	const routing = model.thinking?.effortRouting;
	if (!routing) return undefined;
	const normalized = pattern.trim().toLowerCase();
	const providerPrefix = `${model.provider.toLowerCase()}/`;
	const wireId = normalized.startsWith(providerPrefix) ? normalized.slice(providerPrefix.length) : normalized;
	if (wireId === model.id.toLowerCase() || wireId === model.requestModelId?.toLowerCase()) return undefined;

	const levels = [ThinkingLevel.Off, ...(model.thinking?.efforts ?? [])];
	const matches = levels.filter(level => routing[level]?.toLowerCase() === wireId);
	return matches.length === 1 ? parseConfiguredThinkingLevel(matches[0]) : undefined;
}

export interface ParsedModelResult {
	model: Model<Api> | undefined;
	/** Thinking level if explicitly specified in pattern, undefined otherwise */
	thinkingLevel?: ConfiguredThinkingLevel;
	/** Upstream provider slug from an `@upstream` routing selector, if present. */
	upstream?: string;
	warning: string | undefined;
	explicitThinkingLevel: boolean;
}

function parseExactModelMatch(pattern: string, model: Model<Api>): ParsedModelResult {
	const thinkingLevel = inferWireRouteThinkingLevel(pattern, model);
	return { model, thinkingLevel, warning: undefined, explicitThinkingLevel: thinkingLevel !== undefined };
}
/*
 * An allow-list (a pool marked by filterAvailableModelsByEnabledPatterns, resolveAllowedModels or
 * scopeAllowList) constrains upstream pins only; IDs, variants and thinking suffixes match as in an
 * open pool.
 *
 *  selector        open pool                          allow-list
 *  --------------  ---------------------------------  ---------------------------------------------
 *  provider/id     that model                         the listed unpinned route, else the first
 *                                                     listed pin of that model
 *  id@upstream     literal ID first, else id pinned   literal ID first, else a listed id already
 *                  there                              pinned there or a listed unpinned id pinned
 *                                                     there; never re-pinned
 */

/**
 * Parse a pattern to extract model and thinking level.
 * Handles models with colons in their IDs (e.g., OpenRouter's :exacto suffix).
 *
 * 1. Try to match the full pattern as a model
 * 2. If it names a collapsed wire route, preserve that route's thinking level
 * 3. If not found and it has colons, split on the last colon:
 *    - If the suffix is a valid thinking level, use it and recurse on the prefix
 *    - If the suffix is invalid, warn and recurse on the prefix
 *
 * @internal Exported for testing
 */
function parseModelPatternWithContext(
	pattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
	options?: { allowInvalidThinkingSelectorFallback?: boolean },
): ParsedModelResult {
	const pool = isAllowList(availableModels) ? preferredRoutes(availableModels, undefined) : availableModels;
	return parseModelPatternInPool(pattern, pool, context, options);
}

function parseModelPatternInPool(
	pattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
	options?: { allowInvalidThinkingSelectorFallback?: boolean },
): ParsedModelResult {
	// A literal model ID takes precedence over a thinking suffix.
	const exactMatch = matchExactModel(pattern, availableModels, context);
	if (exactMatch) return parseExactModelMatch(pattern, exactMatch);
	const fallbackMatch = exactMatch === null ? undefined : matchPartialModel(pattern, availableModels, context);

	// Prefer a fuzzy match whose actual id ends in the suffix, preserving
	// shorthand selectors for literal tier models such as `router:low`. Other
	// fuzzy results (e.g. `kimi-for-coding-highspeed`) cannot absorb the suffix.
	const { base, level } = splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS);
	if (level) {
		if (fallbackMatch?.id.toLowerCase().endsWith(`:${level}`)) {
			return {
				model: fallbackMatch,
				thinkingLevel: undefined,
				warning: undefined,
				explicitThinkingLevel: false,
			};
		}

		// Strip a valid thinking suffix and recurse before accepting any other
		// fuzzy match, so `:<level>` cannot be absorbed into a longer sibling
		// id (e.g. `kimi-for-coding:high` must not match
		// `kimi-for-coding-highspeed`). `max` is accepted only after the exact
		// match above failed, so literal model IDs ending in `:max` keep winning.
		const result = parseModelPatternInPool(base, availableModels, context, options);
		if (result.model) {
			// Only use this thinking level if no warning from inner recursion
			const explicitThinkingLevel = !result.warning;
			return {
				model: result.model,
				thinkingLevel: explicitThinkingLevel ? level : undefined,
				warning: result.warning,
				explicitThinkingLevel,
			};
		}
		return result;
	}

	// No valid thinking suffix: fall back to fuzzy/substring matching on the
	// whole pattern.
	if (fallbackMatch) {
		return { model: fallbackMatch, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	}

	const lastColonIndex = pattern.lastIndexOf(":");
	if (lastColonIndex === -1) {
		// No colons, pattern simply doesn't match any model
		return { model: undefined, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	}
	const prefix = pattern.substring(0, lastColonIndex);
	const suffix = pattern.substring(lastColonIndex + 1);

	const allowFallback = options?.allowInvalidThinkingSelectorFallback ?? true;
	if (!allowFallback) {
		return { model: undefined, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	}

	// Invalid suffix - recurse on prefix and warn
	const result = parseModelPatternInPool(prefix, availableModels, context, options);
	if (result.model) {
		return {
			model: result.model,
			thinkingLevel: undefined,
			warning: `Invalid thinking level "${suffix}" in pattern "${pattern}". Using default instead.`,
			explicitThinkingLevel: false,
		};
	}
	return result;
}

/** Upstream rank of an allow-listed route: the requested pin, then the unpinned model, then other pins. */
function routeRank(model: Model<Api>, upstream: string | undefined): number {
	const pin = getUpstreamPin(model);
	return pin === undefined ? 1 : pin === upstream ? 2 : 0;
}

/**
 * One allow-listed route per `provider/id`, by {@link routeRank} and then list order. Every ID stays
 * in contention, so routes of one model never make its `provider/id` ambiguous to the matcher.
 */
function preferredRoutes(models: Model<Api>[], upstream: string | undefined): Model<Api>[] {
	const byIdentity = new Map<string, Model<Api>>();
	for (const model of models) {
		const key = formatModelString(model);
		const existing = byIdentity.get(key);
		if (!existing || routeRank(model, upstream) > routeRank(existing, upstream)) byIdentity.set(key, model);
	}
	return byIdentity.size === models.length ? models : markAllowList([...byIdentity.values()]);
}

function matchScopedUpstream(
	routing: { base: string; upstream: string },
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
): ParsedModelResult {
	const result = parseModelPatternInPool(routing.base, preferredRoutes(availableModels, routing.upstream), context, {
		allowInvalidThinkingSelectorFallback: false,
	});
	const model = result.model;
	if (!model || !supportsUpstreamRouting(model) || routeRank(model, routing.upstream) === 0) {
		return { model: undefined, warning: undefined, explicitThinkingLevel: false };
	}
	return { ...result, model: applyUpstreamRouting(model, routing.upstream), upstream: routing.upstream };
}

/** Match a single pattern with a pre-built preference context (direct match plus
 *  the `@upstream` routing fallback), so role resolution can reuse one context
 *  across every fallback pattern instead of rebuilding it per pattern. */
function matchPatternWithContext(
	pattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
	options?: { allowInvalidThinkingSelectorFallback?: boolean },
): ParsedModelResult {
	const direct = parseModelPatternWithContext(pattern, availableModels, context, options);
	if (direct.model && !direct.warning) {
		return direct;
	}

	// A valid pin beats a match that discarded an invalid thinking suffix, but never a literal match.
	const routing = splitUpstreamRouting(pattern);
	if (routing) {
		if (isAllowList(availableModels)) {
			const scoped = matchScopedUpstream(routing, availableModels, context);
			// Only a listed literal `@` ID survives; a base that dropped `@upstream` with the suffix would widen the list.
			const literalDirect = direct.model?.id.toLowerCase().endsWith(`@${routing.upstream.toLowerCase()}`) === true;
			if (scoped.model && (!literalDirect || !scoped.warning)) return scoped;
			return literalDirect ? direct : scoped;
		}
		const routed = parseModelPatternWithContext(routing.base, availableModels, context, options);
		if (routed.model && supportsUpstreamRouting(routed.model) && (!direct.model || !routed.warning)) {
			return { ...routed, model: applyUpstreamRouting(routed.model, routing.upstream), upstream: routing.upstream };
		}
	}
	return direct;
}

export function parseModelPattern(
	pattern: string,
	availableModels: Model<Api>[],
	preferences?: ModelMatchPreferences,
	options?: { allowInvalidThinkingSelectorFallback?: boolean },
): ParsedModelResult {
	return matchPatternWithContext(
		pattern,
		availableModels,
		buildPreferenceContext(availableModels, preferences),
		options,
	);
}

const DEFAULT_MODEL_ROLE = "default";
const MODEL_ROLE_ALIAS_PREFIXES = [MODEL_ROLE_ALIAS_PREFIX, LEGACY_MODEL_ROLE_ALIAS_PREFIX];

function isModelRole(role: string): role is ModelRole {
	return (MODEL_ROLE_IDS as string[]).includes(role);
}

/**
 * Minimum colon index for splitting a `:<level>` suffix off a role alias, or
 * `undefined` when `value` is not role-alias shaped. Doubles as the slice
 * offset of the role name for prefixed aliases (`@role`, `pi/role`); the bare
 * `*` default alias returns 0 because its colon sits immediately after the
 * one-character token (`*:xhigh`).
 */
function modelRoleAliasPrefixLength(value: string): number | undefined {
	if (value === DEFAULT_MODEL_ROLE_ALIAS || value.startsWith(`${DEFAULT_MODEL_ROLE_ALIAS}:`)) return 0;
	return MODEL_ROLE_ALIAS_PREFIXES.find(prefix => value.startsWith(prefix))?.length;
}

function getModelRoleAlias(value: string, settings?: ModelRoleLookup): string | undefined {
	const normalized = value.trim();
	const prefixLength = modelRoleAliasPrefixLength(normalized);
	if (prefixLength === undefined) return undefined;

	const candidate = normalized === DEFAULT_MODEL_ROLE_ALIAS ? DEFAULT_MODEL_ROLE : normalized.slice(prefixLength);
	if (isModelRole(candidate) || settings?.getModelRole(candidate) !== undefined) return candidate;
	return undefined;
}

/** Normalize comma-separated or array model selectors into an ordered pattern list. */
export function normalizeModelPatternList(value: string | string[] | undefined): string[] {
	if (!value) return [];
	const patterns = Array.isArray(value) ? value.flatMap(pattern => pattern.split(",")) : value.split(",");
	return patterns.map(pattern => pattern.trim()).filter(Boolean);
}

/**
 * Extract the first explicit model-role alias from a raw model selection.
 *
 * This intentionally runs before role expansion so callers can retain the
 * source identity (`@smol`, `pi/slow`, or `*`) even when it resolves to a
 * concrete provider/model or inherited fallback. Bare role names and explicit
 * provider/model selectors are not role aliases.
 */
export function resolveExplicitModelRole(
	value: string | string[] | undefined,
	settings?: ModelRoleLookup,
): string | undefined {
	for (const pattern of normalizeModelPatternList(value)) {
		const prefixLength = modelRoleAliasPrefixLength(pattern);
		if (prefixLength === undefined) continue;
		const { base } = splitThinkingSuffix(pattern, prefixLength, MAX_THINKING_SUFFIX_OPTIONS);
		const role = getModelRoleAlias(base, settings);
		if (role) return role;
	}
	return undefined;
}

function isSessionInheritedAgentPattern(value: string): boolean {
	return (
		value === DEFAULT_MODEL_ROLE ||
		value === formatModelRoleAlias(DEFAULT_MODEL_ROLE) ||
		value === DEFAULT_MODEL_ROLE_ALIAS ||
		value === `${LEGACY_MODEL_ROLE_ALIAS_PREFIX}${DEFAULT_MODEL_ROLE}` ||
		value === formatModelRoleAlias("task") ||
		value === `${LEGACY_MODEL_ROLE_ALIAS_PREFIX}task`
	);
}

function shouldInheritDefaultBeforePriority(role: ModelRole): boolean {
	return role === "smol" || role === "slow";
}

/**
 * Roles that have no catalog default chain (`roleDefaultModels()`) reuse another role's
 * list. The advisor — a second-opinion reviewer — uses a configured `slow`
 * role before that list, but never inherits the primary's model when `slow`
 * is unset, so it stays a distinct strong model out of the box. The `tiny`
 * role — the override for online title/classifier tasks — resolves through
 * `smol` so it picks the same configured, inherited, or built-in fast model.
 * The `memory` role first reuses a configured/effective `tiny` role, then the
 * same `smol` priority list. The `widget` role — the author of background-job
 * widget specs — resolves exactly like `smol` until configured on its own.
 */
const ROLE_PRIORITY_ALIAS: Partial<Record<ModelRole, string>> = {
	advisor: "slow",
	memory: "smol",
	tiny: "smol",
	widget: "smol",
};

interface ConfiguredRoleFallback {
	role: ModelRole;
	/** Skip the target role's default inheritance when it has no explicit configuration. */
	configuredOnly: boolean;
}

const ROLE_CONFIGURED_FALLBACK: Partial<Record<ModelRole, ConfiguredRoleFallback>> = {
	advisor: { role: "slow", configuredOnly: true },
	memory: { role: "tiny", configuredOnly: false },
	tiny: { role: "smol", configuredOnly: false },
	widget: { role: "smol", configuredOnly: false },
};

function hasOwnKey<T extends object>(value: T, key: PropertyKey): key is keyof T {
	return Object.hasOwn(value, key);
}

/** Built-in priority patterns for a role, following {@link ROLE_PRIORITY_ALIAS}. */
export function rolePriorityDefaults(role: string): string[] {
	const alias = hasOwnKey(ROLE_PRIORITY_ALIAS, role) ? ROLE_PRIORITY_ALIAS[role] : undefined;
	const key = alias ?? role;
	const defaults = roleDefaultModels();
	return hasOwnKey(defaults, key) ? normalizeModelPatternList([...defaults[key]]) : [];
}

/** Resolve aliases inside a configured pattern list without leaking cycles to model matching. */
function resolveNestedRolePatterns(
	value: string | string[],
	roleDefaults: string[],
	settings: ModelRoleLookup | undefined,
	visited: Set<string>,
): string[] {
	const resolved: string[] = [];
	for (const pattern of normalizeModelPatternList(value)) {
		const { base: aliasCandidate, level: thinkingLevel } = splitThinkingSuffix(
			pattern,
			modelRoleAliasPrefixLength(pattern) ?? LEGACY_MODEL_ROLE_ALIAS_PREFIX.length,
			MAX_THINKING_SUFFIX_OPTIONS,
		);
		const aliasRole = getModelRoleAlias(aliasCandidate, settings);
		if (!aliasRole) {
			resolved.push(pattern);
			continue;
		}
		if (visited.has(aliasRole)) {
			resolved.push(
				...(thinkingLevel
					? roleDefaults.map(defaultPattern => `${defaultPattern}:${thinkingLevel}`)
					: roleDefaults),
			);
			continue;
		}

		const recursed = resolveConfiguredRolePattern(pattern, settings, new Set(visited));
		if (recursed) resolved.push(...recursed);
	}
	return resolved;
}

function resolveDefaultInheritedPatterns(
	role: ModelRole,
	configuredDefault: string | undefined,
	roleDefaults: string[],
	settings: ModelRoleLookup | undefined,
	visited: Set<string>,
): string[] {
	if (!shouldInheritDefaultBeforePriority(role) || !configuredDefault) return [];
	return resolveNestedRolePatterns(configuredDefault, roleDefaults, settings, visited);
}

function resolveConfiguredRolePattern(
	value: string,
	settings?: ModelRoleLookup,
	visited: Set<string> = new Set(),
): string[] | undefined {
	const normalized = value.trim();
	if (!normalized) return undefined;

	const { base: aliasCandidate, level: thinkingLevel } = splitThinkingSuffix(
		normalized,
		modelRoleAliasPrefixLength(normalized) ?? LEGACY_MODEL_ROLE_ALIAS_PREFIX.length,
		MAX_THINKING_SUFFIX_OPTIONS,
	);
	const role = getModelRoleAlias(aliasCandidate, settings);
	if (!role) return [normalized];
	if (visited.has(role)) return undefined;
	visited.add(role);

	const configured = settings?.getModelRole(role)?.trim();
	const configuredDefault = settings?.getModelRole(DEFAULT_MODEL_ROLE)?.trim();
	// Built-in defaults chain to other roles (judge: `@tiny`, `@smol`, `@default`). Left unexpanded, the
	// matcher reads them as literal ids and `@default` fuzzy-matches Vertex ids like `claude-opus-4-8@default`.
	const roleDefaults = isModelRole(role)
		? resolveNestedRolePatterns(rolePriorityDefaults(role), [], settings, visited)
		: [];
	const configuredFallback = isModelRole(role) ? ROLE_CONFIGURED_FALLBACK[role] : undefined;
	const fallbackPatterns =
		configured ||
		!configuredFallback ||
		(configuredFallback.configuredOnly && !settings?.getModelRole(configuredFallback.role)?.trim())
			? undefined
			: resolveConfiguredRolePattern(formatModelRoleAlias(configuredFallback.role), settings, new Set(visited));
	const resolved = configured
		? resolveNestedRolePatterns(configured, roleDefaults, settings, visited)
		: fallbackPatterns
			? fallbackPatterns
			: isModelRole(role)
				? resolveDefaultInheritedPatterns(role, configuredDefault, roleDefaults, settings, visited)
				: roleDefaults;
	if (resolved.length === 0) {
		resolved.push(...roleDefaults);
	}
	if (resolved.length === 0) {
		return undefined;
	}

	return thinkingLevel ? resolved.map(pattern => `${pattern}:${thinkingLevel}`) : resolved;
}

/**
 * Expand a role alias like "@smol" to the configured model string.
 */
export function expandRoleAlias(value: string, settings?: ModelRoleLookup): string {
	const normalized = value.trim();
	if (normalized === DEFAULT_MODEL_ROLE) {
		return settings?.getModelRole("default") ?? value;
	}

	const resolved = resolveConfiguredRolePattern(value, settings)?.[0];
	return resolved ?? value;
}

export function resolveConfiguredModelPatterns(
	value: string | string[] | undefined,
	settings?: ModelRoleLookup,
): string[] {
	const patterns = normalizeModelPatternList(value);
	return patterns.flatMap(pattern => {
		const resolved = resolveConfiguredRolePattern(pattern, settings);
		return resolved ?? [];
	});
}
export interface AgentModelPatternResolutionOptions {
	/** Highest-priority request selector, when supplied by a caller. */
	requestModel?: string | string[];
	settingsOverride?: string | string[];
	agentModel?: string | string[];
	settings?: Settings;
	activeModelPattern?: string;
	fallbackModelPattern?: string;
}

/**
 * Effective agent model selection: the configured selector it came from (`source`) and its
 * expansion into model patterns, tried in order. No `source` means the session fallback.
 */
export interface EffectiveAgentModelSelection {
	source?: string | string[];
	patterns: string[];
}

/**
 * Expand the highest-priority configured selector (request, then `task.agentModelOverrides`,
 * then the agent's frontmatter `model`) into ordered model patterns, falling back to the
 * session model. Availability and credentials are not checked: a returned pattern is a
 * candidate, not the model that will run; `resolveModelOverride` picks among them at spawn.
 */
export function resolveEffectiveAgentModelSelection(
	options: AgentModelPatternResolutionOptions,
): EffectiveAgentModelSelection {
	const { requestModel, settingsOverride, agentModel, settings, activeModelPattern, fallbackModelPattern } = options;

	const requestPatterns = resolveConfiguredModelPatterns(requestModel, settings);
	if (requestPatterns.length > 0) {
		return { source: requestModel, patterns: requestPatterns };
	}

	const overridePatterns = resolveConfiguredModelPatterns(settingsOverride, settings);
	if (overridePatterns.length > 0) {
		return { source: settingsOverride, patterns: overridePatterns };
	}

	const normalizedAgentPatterns = normalizeModelPatternList(agentModel);
	const configuredAgentPatterns = resolveConfiguredModelPatterns(agentModel, settings);
	const singleAgentPattern = normalizedAgentPatterns.length === 1 ? normalizedAgentPatterns[0] : undefined;
	const agentInheritsSessionModel = singleAgentPattern ? isSessionInheritedAgentPattern(singleAgentPattern) : false;
	if (configuredAgentPatterns.length > 0) {
		if (
			singleAgentPattern === formatModelRoleAlias("task") ||
			singleAgentPattern === `${LEGACY_MODEL_ROLE_ALIAS_PREFIX}task`
		) {
			return { source: agentModel, patterns: configuredAgentPatterns };
		}
		if (!agentInheritsSessionModel) return { source: agentModel, patterns: configuredAgentPatterns };
	}

	const fallback =
		activeModelPattern?.trim() || fallbackModelPattern?.trim() || settings?.getModelRole("default")?.trim() || "";
	return { patterns: resolveConfiguredModelPatterns(fallback, settings) };
}

/** Effective agent model patterns paired with the pre-expansion role alias behind them. */
export interface AgentModelSelection {
	/** Expanded model patterns to spawn with. */
	patterns: string[];
	/** Role alias the patterns came from (`@task` -> `task`), when the source named one. */
	role: string | undefined;
}

/**
 * Resolve an agent's model patterns together with the role identity they were
 * expanded from. Spawn paths MUST take both from this single call: the child's
 * inherited retry-fallback chain is keyed off the role, which the expansion
 * discards, and deriving the two halves separately is how they drift apart.
 */
export function resolveAgentModelSelection(options: AgentModelPatternResolutionOptions): AgentModelSelection {
	const { source, patterns } = resolveEffectiveAgentModelSelection(options);
	return { patterns, role: resolveExplicitModelRole(source, options.settings) };
}

/** Effective agent model patterns alone, for callers with no interest in role identity. */
export function resolveAgentModelPatterns(options: AgentModelPatternResolutionOptions): string[] {
	return resolveEffectiveAgentModelSelection(options).patterns;
}

/** Default prewalk hand-off target when no explicit target is configured. */
export const DEFAULT_PREWALK_TARGET = "@smol";

export interface AgentPrewalkResolutionOptions {
	/** `task.agentPrewalk` settings value for this agent: `"on"`, `"off"`, or a model pattern. */
	settingsOverride?: string;
	/** Agent definition `prewalk` frontmatter: `true` = default target, string = custom target pattern. */
	agentPrewalk?: boolean | string;
}

/**
 * Effective prewalk target pattern for a subagent, or `undefined` when prewalk
 * is disabled. The settings override decides enablement first ("off" wins,
 * "on" enables with the agent's own target or {@link DEFAULT_PREWALK_TARGET},
 * any other value is a custom target pattern); otherwise the agent
 * definition's `prewalk` field applies. Role aliases in the returned pattern
 * are expanded later by {@link resolveModelOverride}.
 */
export function resolveAgentPrewalkPattern(options: AgentPrewalkResolutionOptions): string | undefined {
	const agentPattern =
		typeof options.agentPrewalk === "string" && options.agentPrewalk.trim() ? options.agentPrewalk.trim() : undefined;
	const override = options.settingsOverride?.trim();
	if (override) {
		const lowered = override.toLowerCase();
		if (lowered === "off" || lowered === "false") return undefined;
		if (lowered === "on" || lowered === "true") return agentPattern ?? DEFAULT_PREWALK_TARGET;
		return override;
	}
	if (options.agentPrewalk === true) return DEFAULT_PREWALK_TARGET;
	return agentPattern;
}

export interface AgentAdvisorResolutionOptions {
	/** `task.agentAdvisor` settings value for this agent: `"on"`, `"off"`, or a model pattern. */
	settingsOverride?: string;
	/** Agent definition `advisor` frontmatter: `true` = default advisor-role model, string = custom model pattern. */
	agentAdvisor?: boolean | string;
}

/** Effective advisor for one spawned agent: absent `model` resolves through the `advisor` role. */
export interface AgentAdvisorSelection {
	model?: string;
}

/**
 * Effective advisor selection for a subagent, or `undefined` when the agent
 * runs unadvised. The settings override decides enablement first ("off" wins,
 * "on" enables with the agent's own model pattern or the `advisor` role, any
 * other value is a custom model pattern); otherwise the agent definition's
 * `advisor` field applies. Callers expand a returned pattern against the
 * owner's roles (`resolveAgentAdvisorRolePattern`) before it lands on the
 * spawned session's `modelRoles.advisor`, so `@advisor` cannot point at itself.
 */
export function resolveAgentAdvisorSelection(
	options: AgentAdvisorResolutionOptions,
): AgentAdvisorSelection | undefined {
	const agentPattern =
		typeof options.agentAdvisor === "string" && options.agentAdvisor.trim() ? options.agentAdvisor.trim() : undefined;
	const override = options.settingsOverride?.trim();
	if (override) {
		const lowered = override.toLowerCase();
		if (lowered === "off" || lowered === "false") return undefined;
		if (lowered === "on" || lowered === "true") return { model: agentPattern };
		return { model: override };
	}
	if (options.agentAdvisor === true) return {};
	return agentPattern ? { model: agentPattern } : undefined;
}

/**
 * Expand an agent advisor pattern against the owner's role lookup before it is
 * stamped onto a spawned session's `modelRoles.advisor`. Without this, a
 * self-referential `@advisor` lands as the child's own advisor role, trips the
 * cycle guard, and silently degrades to the built-in `slow` priority list.
 */
export function resolveAgentAdvisorRolePattern(pattern: string, settings?: ModelRoleLookup): string {
	const expanded = resolveConfiguredModelPatterns(pattern, settings);
	return expanded.length > 0 ? expanded.join(",") : pattern;
}

/**
 * Resolve a model role value into a concrete model and thinking metadata.
 */
export interface ResolvedModelRoleValue {
	model: Model<Api> | undefined;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** matchedPatternIndex identifies the first configured pattern that matched an available model. */
	matchedPatternIndex?: number;
	explicitThinkingLevel: boolean;
	warning: string | undefined;
}

/** Keep unresolved selectors for models awaiting discovery, but never invent support for an opt-in mode. */
function resolveExplicitThinkingLevel(model: Model<Api>, level: ThinkingLevel | undefined): ThinkingLevel | undefined {
	const resolved = resolveThinkingLevelForModel(model, level);
	return level === ThinkingLevel.Persistent ? resolved : (resolved ?? level);
}

function toResolvedRoleValue(
	model: Model<Api>,
	parsed: ParsedModelResult,
	matchedPatternIndex: number,
): ResolvedModelRoleValue {
	return {
		model,
		matchedPatternIndex,
		thinkingLevel: parsed.explicitThinkingLevel
			? parsed.thinkingLevel === AUTO_THINKING
				? AUTO_THINKING
				: resolveExplicitThinkingLevel(model, parsed.thinkingLevel)
			: parsed.thinkingLevel,
		explicitThinkingLevel: parsed.explicitThinkingLevel,
		warning: parsed.warning,
	};
}

/**
 * Role cycling's implicit `default` slot: the active model itself. Resolved as a configured
 * selector but without the `@upstream` fallback, so a literal `@` stays part of the ID and a
 * spelling alias of a literal `@` ID cannot replace the pin; the active model's own pin is then
 * re-applied. Unresolved when the resolved model cannot carry that pin.
 */
export function resolveImplicitDefaultRole(
	model: Model<Api>,
	availableModels: Model<Api>[],
	matchPreferences?: ModelMatchPreferences,
): ResolvedModelRoleValue {
	const parsed = parseModelPatternWithContext(
		formatModelString(model),
		availableModels,
		buildPreferenceContext(availableModels, matchPreferences),
	);
	const pin = getUpstreamPin(model);
	if (!parsed.model || (pin && !supportsUpstreamRouting(parsed.model))) {
		return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning: parsed.warning };
	}
	return toResolvedRoleValue(pin ? applyUpstreamRouting(parsed.model, pin) : parsed.model, parsed, 0);
}

export function resolveModelRoleValue(
	roleValue: string | undefined,
	availableModels: Model<Api>[],
	options?: { settings?: Settings; roleLookup?: ModelRoleLookup; matchPreferences?: ModelMatchPreferences },
): ResolvedModelRoleValue {
	if (!roleValue) {
		return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning: undefined };
	}

	const normalized = roleValue.trim();
	if (!normalized || normalized === DEFAULT_MODEL_ROLE) {
		return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning: undefined };
	}

	const effectivePatterns = resolveConfiguredModelPatterns(normalized, options?.roleLookup ?? options?.settings);
	if (!effectivePatterns || effectivePatterns.length === 0) {
		return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning: undefined };
	}

	let warning: string | undefined;
	const matchPreferences = mergeModelMatchPreferences(options?.settings, options?.matchPreferences);
	// Build the O(n) preference context (model-order map over all available
	// models) once and reuse it across every fallback pattern instead of
	// rebuilding it per pattern inside parseModelPattern.
	const preferenceContext = buildPreferenceContext(availableModels, matchPreferences);
	for (const [patternIndex, effectivePattern] of effectivePatterns.entries()) {
		const resolved = matchPatternWithContext(effectivePattern, availableModels, preferenceContext);
		if (resolved.model) {
			if (options?.settings && modelIsDisabled(resolved.model, options.settings)) {
				warning ??= `Model "${formatModelString(resolved.model)}" is disabled by disabledModels`;
				continue;
			}
			return toResolvedRoleValue(resolved.model, resolved, patternIndex);
		}
		if (!warning && resolved.warning) {
			warning = resolved.warning;
		}
	}

	return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning };
}

interface ExplicitThinkingSelectorOptions {
	/** Exact ID lookup; an undefined provider checks unqualified IDs across the caller's model set. */
	isLiteralModelId?: (provider: string | undefined, id: string) => boolean;
}

function isLiteralModelSelector(value: string, options?: ExplicitThinkingSelectorOptions): boolean {
	const parsed = parseModelString(value);
	if (parsed) return options?.isLiteralModelId?.(parsed.provider, parsed.id) === true;
	return options?.isLiteralModelId?.(undefined, value) === true;
}

export function extractExplicitThinkingSelector(
	value: string | undefined,
	settings?: Settings,
	options?: ExplicitThinkingSelectorOptions,
): ConfiguredThinkingLevel | undefined {
	if (!value) return undefined;
	const normalized = value.trim();
	if (!normalized || normalized === DEFAULT_MODEL_ROLE) return undefined;

	const visited = new Set<string>();
	let current = normalized;
	while (!visited.has(current)) {
		visited.add(current);
		const rolePrefixLength = modelRoleAliasPrefixLength(current) ?? 0;
		const strictSelector = splitThinkingSuffix(current, rolePrefixLength).level;
		if (strictSelector) {
			return strictSelector;
		}
		const maxSelector = splitThinkingSuffix(current, rolePrefixLength, MAX_THINKING_SUFFIX_OPTIONS).level;
		if (
			maxSelector &&
			(modelRoleAliasPrefixLength(current) !== undefined || !isLiteralModelSelector(current, options))
		) {
			return maxSelector;
		}
		const expanded = expandRoleAlias(current, settings).trim();
		if (!expanded || expanded === current) break;
		if (expanded === DEFAULT_MODEL_ROLE) return undefined;
		current = expanded;
	}

	return undefined;
}

/**
 * Resolve a model identifier or pattern to a Model instance, refusing the
 * resolved model when `disabledModels` denies it (last match wins, `!`
 * re-enables). Callers without settings keep the raw resolution.
 */
export function resolveModelFromString(
	value: string,
	available: Model<Api>[],
	matchPreferences?: ModelMatchPreferences,
	settings?: Settings,
): Model<Api> | undefined {
	const exact = available.find(model => `${model.provider}/${model.id}` === value);
	if (exact && settings && modelIsDisabled(exact, settings)) return undefined;
	const parsed = parseModelString(value, {
		...MAX_THINKING_SUFFIX_OPTIONS,
		isLiteralModelId: (provider, id) => available.some(model => model.provider === provider && model.id === id),
	});
	if (parsed) {
		const parsedExact = available.find(model => model.provider === parsed.provider && model.id === parsed.id);
		if (parsedExact && settings && modelIsDisabled(parsedExact, settings)) return undefined;
	}
	const resolved = parseModelPattern(value, available, matchPreferences).model;
	return resolved && settings && modelIsDisabled(resolved, settings) ? undefined : resolved;
}

/** A resolved role-chain attempt and whether configuration explicitly admitted it. */
export interface RoleChainCandidate {
	model: Model<Api>;
	explicit: boolean;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** A configured provider-qualified selector earlier in the chain that matched no model. */
	replaces?: string;
}

/** Resolve a role's primary and retry candidates in effective attempt order. */
export function resolveRoleChain(role: string, settings: Settings, pool: Model<Api>[]): RoleChainCandidate[] {
	const configuredRoles = settings.getModelRoles();
	const configured = settings.getModelRole(role)?.trim();
	const primarySelector = configured || formatModelRoleAlias(role);
	const configuredFallbacks = cfgRetryFallbackChains.get(settings)[role];
	const hasConfiguredFallbackChain = Array.isArray(configuredFallbacks);
	const fallbackSelectors = hasConfiguredFallbackChain ? configuredFallbacks : rolePriorityDefaults(role);
	const selectors = [
		{ selector: primarySelector, explicit: Object.hasOwn(configuredRoles, role) },
		...fallbackSelectors.map(selector => ({ selector, explicit: hasConfiguredFallbackChain })),
	];
	const candidates: RoleChainCandidate[] = [];
	const candidateByRoute = new Map<string, RoleChainCandidate>();
	// First explicitly configured provider-qualified selector that resolved to
	// nothing; the next candidate carries it so callers can say what replaced it.
	let unresolvedExplicit: string | undefined;
	for (const { selector, explicit } of selectors) {
		const resolved = resolveModelRoleValue(selector, pool, { settings });
		// An explicit value that resolved nothing, or a list that matched on a later
		// entry, skipped expanded patterns (role aliases included): record the first
		// provider-qualified one among them.
		if (explicit && (!resolved.model || (resolved.matchedPatternIndex ?? 0) > 0)) {
			const patterns = resolveConfiguredModelPatterns(selector, settings) ?? [selector];
			const skipped = resolved.model ? patterns.slice(0, resolved.matchedPatternIndex) : patterns;
			const qualifiedMiss = skipped.find(pattern => pattern.includes("/"));
			if (qualifiedMiss) unresolvedExplicit ??= qualifiedMiss;
		}
		if (!resolved.model) continue;
		const key = formatModelStringWithRouting(resolved.model);
		const existing = candidateByRoute.get(key);
		if (existing) {
			if (explicit) existing.explicit = true;
			continue;
		}
		const candidate: RoleChainCandidate = { model: resolved.model, explicit };
		if (resolved.thinkingLevel !== undefined) candidate.thinkingLevel = resolved.thinkingLevel;
		if (unresolvedExplicit !== undefined && candidates.length === 0) candidate.replaces = unresolvedExplicit;
		candidateByRoute.set(key, candidate);
		candidates.push(candidate);
	}
	return candidates;
}

/**
 * Resolve a list of override patterns to the first matching model.
 *
 * `exactOnly` matches each pattern only as a literal `provider/model-id` or an
 * OpenRouter route variant of one (`openrouter/<id>:nitro`), optionally followed
 * by a supported `:level` and an aggregator `@upstream` pin: no role aliases,
 * globs, or fuzzy ids. Per-call grant matching relies on this contract.
 */
export function resolveModelOverride(
	modelPatterns: string[],
	modelRegistry: ModelLookupRegistry,
	settings?: Settings,
	options?: { exactOnly?: boolean },
): { model?: Model<Api>; thinkingLevel?: ConfiguredThinkingLevel; explicitThinkingLevel: boolean; warning?: string } {
	if (modelPatterns.length === 0) return { explicitThinkingLevel: false };
	const availableModels = modelRegistry.getAvailable();
	if (options?.exactOnly) {
		const find = (selector: string) =>
			availableModels.find(model => `${model.provider}/${model.id}` === selector) ??
			findOpenRouterRouteVariant(selector, availableModels);
		const exact = (selector: string, options?: { allowDenied?: boolean }) => {
			const allowed = (model: Model<Api>) =>
				options?.allowDenied === true || !(settings && modelIsDisabled(model, settings));
			// Some real ids end in a level-shaped segment, so the literal id wins over a suffix split.
			const literal = find(selector);
			if (literal && allowed(literal)) return { model: literal, explicitThinkingLevel: false };
			const { base, level } = splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS);
			if (!level) return undefined;
			const model = find(base);
			if (!model || !allowed(model)) return undefined;
			return {
				model,
				thinkingLevel: level === AUTO_THINKING ? AUTO_THINKING : resolveExplicitThinkingLevel(model, level),
				explicitThinkingLevel: true,
			};
		};
		for (const pattern of modelPatterns) {
			const selector = pattern.trim();
			const direct = exact(selector);
			if (direct) return direct;
			// The pin is part of the selection: it rides the resolved model to dispatch.
			// Resolve its base without the denylist; a `!` rule may re-enable the pin
			// while the unpinned base stays denied.
			const routing = splitUpstreamRouting(selector);
			const routed = routing ? exact(routing.base, { allowDenied: true }) : undefined;
			if (routing && routed && supportsUpstreamRouting(routed.model)) {
				const routedModel = applyUpstreamRouting(routed.model, routing.upstream);
				if (!(settings && modelIsDisabled(routedModel, settings))) return { ...routed, model: routedModel };
			}
		}
		return { explicitThinkingLevel: false };
	}
	const matchPreferences = getModelMatchPreferences(settings);
	let warning: string | undefined;
	for (const pattern of modelPatterns) {
		const {
			model,
			thinkingLevel,
			explicitThinkingLevel,
			warning: patternWarning,
		} = resolveModelRoleValue(pattern, availableModels, {
			settings,
			matchPreferences,
		});
		if (model && settings && modelIsDisabled(model, settings)) {
			warning ??= `Model "${formatModelString(model)}" is disabled by disabledModels`;
			continue;
		}
		if (model) {
			return { model, thinkingLevel, explicitThinkingLevel, warning: patternWarning };
		}
		if (!warning && patternWarning) warning = patternWarning;
	}
	return { explicitThinkingLevel: false, warning };
}

/**
 * Provider ids turned off through the `disabledProviders` setting, already
 * resolved for the current working directory's path scopes.
 *
 * A disabled provider is unreachable however a model is named — catalog
 * listing, configured role, or an explicit `provider/id` pin — so every
 * resolution path filters through this set.
 */
export function disabledProviderIds(settings?: Settings): ReadonlySet<string> {
	return new Set(settings ? cfgDisabledProviders.get(settings) : undefined);
}

function parseSessionModelSelector(modelRegistry: Pick<ModelRegistry, "find">, selector: string) {
	return parseModelString(selector, {
		...MAX_THINKING_SUFFIX_OPTIONS,
		isLiteralModelId: (provider, id) => modelRegistry.find(provider, id) !== undefined,
	});
}

/**
 * Exact registry lookup for a provider-qualified selector, including its pin and thinking level.
 *
 * Journal entries resolve like configured selectors, so a registered literal ID wins over an
 * `@upstream` reading: a routed `x` pinned to `host` journals as `x@host` and restores as a
 * registered literal `x@host` if one exists. That needs an upstream slug equal to a literal ID's
 * `@` suffix; retry-fallback entries already journal configured selectors this way.
 */
export function resolveRoutedModelSelector(
	modelRegistry: Pick<ModelRegistry, "find">,
	selector: string,
): { model: Model<Api>; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	const parsed = parseSessionModelSelector(modelRegistry, selector);
	if (!parsed) return undefined;
	const literal = modelRegistry.find(parsed.provider, parsed.id);
	if (literal) return { model: literal, thinkingLevel: automaticThinkingLevel(literal, parsed.thinkingLevel) };

	const routing = splitUpstreamRouting(parsed.id);
	if (!routing) return undefined;
	let base = modelRegistry.find(parsed.provider, routing.base);
	let thinkingLevel = parsed.thinkingLevel;
	if (!base) {
		// Older selectors put the pin before a literal suffix (`model@host:max`) or after the effort.
		const original = splitUpstreamRouting(selector);
		const unpinned = original && parseSessionModelSelector(modelRegistry, original.base);
		if (!unpinned) return undefined;
		base = modelRegistry.find(unpinned.provider, unpinned.id);
		thinkingLevel = unpinned.thinkingLevel;
	}
	if (!base || !supportsUpstreamRouting(base)) return undefined;
	return {
		model: applyUpstreamRouting(base, routing.upstream),
		thinkingLevel: automaticThinkingLevel(base, thinkingLevel),
	};
}

/**
 * Resolve a saved session model selector (`provider/id`, optionally with an
 * upstream route and thinking suffix) to a registered chat-transport model
 * (`chat` or `tiny`) whose provider is enabled and has credentials configured.
 * Startup resume and runtime session switches share this lookup, so both restore
 * the same models.
 *
 * Uses the side-effect-free `hasConfiguredAuth` probe: it refreshes no OAuth
 * tokens and runs no `!command` keys, which would stall a restore on the network.
 */
export function resolveSessionModelSelector(
	modelRegistry: ModelRegistry,
	selector: string,
	settings?: Settings,
): { model: Model<Api>; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	const resolved = resolveRoutedModelSelector(modelRegistry, selector);
	if (!resolved) return undefined;
	if (settings && modelIsDisabled(resolved.model, settings)) return undefined;
	// A runner kind such as web/exa (`search`, api `web-search`) has no chat transport:
	// mapOptionsForApi throws on its api at the session's next turn.
	const kind = modelKind(resolved.model);
	if (kind !== "chat" && kind !== "tiny") return undefined;
	return modelRegistry.hasConfiguredAuth(resolved.model) ? resolved : undefined;
}

/**
 * Discovery-backed providers (models.yml `discovery:` or extension
 * `fetchDynamicModels`) that could still supply one of the saved selectors
 * after a provider-scoped refresh. Disabled providers are skipped.
 */
export function sessionModelDiscoveryProviders(
	modelRegistry: ModelRegistry,
	selectors: readonly string[],
	disabledProviders: ReadonlySet<string>,
): Set<string> {
	const providers = new Set<string>();
	for (const selector of selectors) {
		const parsed = parseSessionModelSelector(modelRegistry, selector);
		const provider = parsed && modelRegistry.getDiscoveryProviderId(parsed.provider);
		if (provider && !disabledProviders.has(provider)) providers.add(provider);
	}
	return providers;
}

/**
 * Resolve a list of override patterns to the first matching model, with an
 * auth-aware fallback to the parent session's active model.
 *
 * Providers disabled through settings are removed before matching so ordered
 * overrides skip them and an all-disabled list resolves to no model.
 *
 * If the resolved subagent model has no working credentials (provider has no
 * usable auth), and the parent's active model resolves with working auth,
 * use the parent's model instead. This prevents subagent dispatch from
 * silently routing to a provider the user can't actually call (e.g.
 * `modelRoles.task` pointing at an unqualified id whose only available
 * provider variant has no configured credentials — see #985).
 *
 * `sessionId` is forwarded to `getApiKey` so that session-sticky OAuth
 * credentials resolve correctly during the pre-flight auth check. Without it,
 * providers with multiple OAuth accounts may return `undefined` even though
 * the credential is usable once the subagent session starts — see #5325.
 *
 * Keyless-by-design providers (llama.cpp, ollama, lm-studio) advertise the
 * `kNoAuth` sentinel from `getApiKey` to signal that they do not require
 * credentials. Those are treated as authenticated here so an explicitly
 * configured local model is never silently rerouted to the parent's remote
 * provider (see #1008).
 *
 * If neither the subagent nor the parent has working auth, returns the
 * primary resolution unchanged so the existing error path still surfaces
 * a meaningful failure downstream.
 */
export async function resolveModelOverrideWithAuthFallback(
	modelPatterns: string[],
	parentActiveModelPattern: string | undefined,
	modelRegistry: ModelLookupRegistry & Pick<ModelRegistry, "getApiKey">,
	settings?: Settings,
	sessionId?: string,
	options?: { exactOnly?: boolean; allowedProvider?: string | null },
): Promise<{
	model?: Model<Api>;
	thinkingLevel?: ConfiguredThinkingLevel;
	explicitThinkingLevel: boolean;
	authFallbackUsed: boolean;
	warning?: string;
}> {
	const disabledProviders = disabledProviderIds(settings);
	const availableModels = modelRegistry.getAvailable();
	const disabledModels = resolveDisabledModelKeys(availableModels, disabledModelPatterns(settings));
	let lookupRegistry: ModelLookupRegistry = modelRegistry;
	if (disabledProviders.size > 0 || disabledModels.size > 0 || options?.allowedProvider !== undefined) {
		const enabledModels = availableModels.filter(
			model =>
				!disabledProviders.has(model.provider) &&
				!disabledModels.has(formatModelString(model)) &&
				(options?.allowedProvider === undefined || model.provider === options.allowedProvider),
		);
		lookupRegistry = { getAvailable: () => enabledModels };
	}
	const primary = resolveModelOverride(modelPatterns, lookupRegistry, settings, options);
	if (!primary.model && options?.allowedProvider !== undefined && parentActiveModelPattern && !options.exactOnly) {
		const fallback = resolveModelOverride([parentActiveModelPattern], lookupRegistry, settings);
		if (fallback.model) return { ...fallback, authFallbackUsed: true };
	}
	if (!primary.model || !parentActiveModelPattern) {
		return { ...primary, authFallbackUsed: false };
	}

	const primaryKey = await modelRegistry.getApiKey(primary.model, sessionId);
	if (primaryKey === kNoAuth || isAuthenticated(primaryKey)) {
		return { ...primary, authFallbackUsed: false };
	}
	// The ordered override list is the caller's own fallback chain: an
	// authenticated later entry beats the parent's model.
	for (const pattern of resolveConfiguredModelPatterns(modelPatterns, settings)) {
		const candidate = resolveModelOverride([pattern], lookupRegistry, settings);
		if (!candidate.model || modelsAreEqual(candidate.model, primary.model)) continue;
		const candidateKey = await modelRegistry.getApiKey(candidate.model, sessionId);
		if (candidateKey === kNoAuth || isAuthenticated(candidateKey)) {
			return { ...candidate, authFallbackUsed: false };
		}
	}

	const fallback = resolveModelOverride([parentActiveModelPattern], lookupRegistry, settings);
	if (!fallback.model) {
		return { ...primary, authFallbackUsed: false };
	}
	if (modelsAreEqual(fallback.model, primary.model)) {
		return { ...primary, authFallbackUsed: false };
	}
	const fallbackKey = await modelRegistry.getApiKey(fallback.model, sessionId);
	if (!isAuthenticated(fallbackKey)) {
		return { ...primary, authFallbackUsed: false };
	}

	return { ...fallback, authFallbackUsed: true, warning: primary.warning ?? fallback.warning };
}

/**
 * Resolve a list of role patterns to the first matching model.
 */
export function resolveRoleSelection(
	roles: readonly string[],
	settings: Settings,
	availableModels: Model<Api>[],
): { role: string; model: Model<Api>; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	const matchPreferences = getModelMatchPreferences(settings);
	const pool = filterAvailableModelsByDisabledPatterns(availableModels, disabledModelPatterns(settings));
	for (const role of roles) {
		const resolved = resolveModelRoleValue(settings.getModelRole(role), pool, {
			settings,
			matchPreferences,
		});
		if (resolved.model) {
			return { role, model: resolved.model, thinkingLevel: resolved.thinkingLevel };
		}
	}
	return undefined;
}

/**
 * Resolve the model for the `advisor` role. A configured `modelRoles.advisor`
 * wins outright (a bad override surfaces as no model rather than silently
 * running something else); when unset it uses a configured `slow` role before
 * the built-in slow priority chain. It never inherits the primary model through
 * an unconfigured `slow` role. Returns undefined only when no candidate in the
 * resolved chain is available.
 */
export function resolveAdvisorRoleSelection(
	settings: Settings,
	availableModels: Model<Api>[],
	allModels?: Model<Api>[],
): { model: Model<Api>; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	const pool = filterAvailableModelsByDisabledPatterns(availableModels, disabledModelPatterns(settings));
	const resolved = resolveModelRoleValue(formatModelRoleAlias("advisor"), pool, {
		settings,
		matchPreferences: getModelMatchPreferences(settings),
	});
	if (resolved.model) return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
	// A `!`-re-enabled synthesized variant survives the unfiltered resolution but
	// not the filtered pool that dropped its base row; accept it only when allowed.
	if (allModels && !resolved.model) {
		const unfiltered = resolveModelRoleValue(formatModelRoleAlias("advisor"), allModels, {
			settings,
			matchPreferences: getModelMatchPreferences(settings),
		});
		if (unfiltered.model && !modelIsDisabled(unfiltered.model, settings)) {
			return { model: unfiltered.model, thinkingLevel: unfiltered.thinkingLevel };
		}
	}
	return undefined;
}

/**
 * Resolve model patterns to actual Model objects with optional thinking levels
 * Format: "pattern:level" where :level is optional
 * For each pattern, finds all matching models and picks the best version:
 * 1. Prefer alias (e.g., claude-sonnet-4-5) over dated versions (claude-sonnet-4-5-20250929)
 * 2. If no alias, pick the latest dated version
 *
 * Supports models with colons in their IDs (e.g., OpenRouter's model:exacto).
 * The algorithm tries to match the full pattern first, then progressively
 * strips colon-suffixes to find a match.
 */
export async function resolveModelScope(
	patterns: string[],
	modelRegistry: Pick<ModelRegistry, "getAvailable">,
	preferences?: ModelMatchPreferences,
	settings?: Settings,
): Promise<ScopedModel[]> {
	const availableModels = modelRegistry.getAvailable();
	const matchPreferences = mergeModelMatchPreferences(settings, preferences);
	const context = buildPreferenceContext(availableModels, matchPreferences);
	const scopedModels: ScopedModel[] = [];
	const addScopedModel = (model: Model<Api>, thinkingLevel: ThinkingLevel | undefined, explicit: boolean) => {
		if (scopedModels.some(sm => routedModelsAreEqual(sm.model, model))) return;
		scopedModels.push({
			model,
			thinkingLevel: explicit ? resolveExplicitThinkingLevel(model, thinkingLevel) : thinkingLevel,
			explicitThinkingLevel: explicit,
		});
	};
	// The scope is chat-only (it feeds Ctrl+P cycling and the initial model). A
	// pattern naming an available non-chat runner (judge, search, image, …) is
	// not a typo: the model hub and role resolution use runners outside the scope.
	let runnerModels: Model<Api>[] | undefined;
	const reportUnmatched = (pattern: string, glob: boolean) => {
		runnerModels ??= modelRegistry.getAvailable("all").filter(model => modelKind(model) !== "chat");
		const namesRunner = glob
			? resolveGlobScopePattern(pattern, runnerModels).models.length > 0
			: parseModelPatternWithContext(pattern, runnerModels, buildPreferenceContext(runnerModels, matchPreferences))
					.model !== undefined;
		if (namesRunner) {
			logger.debug(`Scope pattern "${pattern}" names a non-chat model; it stays out of the chat scope`);
			return;
		}
		logger.warn(`No models match pattern "${pattern}"`);
	};

	for (const pattern of patterns) {
		// Check if pattern contains glob characters
		if (isGlobPattern(pattern)) {
			// Extract optional thinking level suffix (e.g., "provider/*:high") only
			// after literal `:max` globs had a chance to match real model IDs.
			const {
				models: matchingModels,
				thinkingLevel,
				explicitThinkingLevel,
			} = resolveGlobScopePattern(pattern, availableModels);

			if (matchingModels.length === 0) {
				reportUnmatched(pattern, true);
				continue;
			}

			for (const model of matchingModels) {
				addScopedModel(model, thinkingLevel, explicitThinkingLevel);
			}
			continue;
		}

		// Role aliases (`@smol`, `pi/slow`) resolve to the role's single concrete
		// model — not its whole fallback chain — so a role contributes one scope
		// entry exactly like `--model` would pick. (Bare `*` stays a match-all
		// glob above; scope semantics, not the default-role alias.)
		if (settings && modelRoleAliasPrefixLength(pattern) !== undefined) {
			const resolved = resolveModelRoleValue(pattern, availableModels, { settings, matchPreferences: preferences });
			if (resolved.warning) logger.warn(resolved.warning);
			if (!resolved.model) {
				logger.warn(`No models match pattern "${pattern}"`);
				continue;
			}
			if (resolved.thinkingLevel === AUTO_THINKING) {
				addScopedModel(resolved.model, undefined, false);
			} else {
				addScopedModel(resolved.model, resolved.thinkingLevel, resolved.explicitThinkingLevel);
			}
			continue;
		}

		const { model, thinkingLevel, warning, explicitThinkingLevel } = matchPatternWithContext(
			pattern,
			availableModels,
			context,
		);

		if (warning) {
			logger.warn(warning);
		}

		if (!model) {
			reportUnmatched(pattern, false);
			continue;
		}

		// Scoped models (Ctrl+P cycling) carry concrete per-model overrides;
		// `auto` lives on the session, so drop the sentinel here.
		if (thinkingLevel === AUTO_THINKING) {
			addScopedModel(model, undefined, false);
		} else {
			addScopedModel(model, thinkingLevel, explicitThinkingLevel);
		}
	}

	return scopedModels;
}

/** `disabledModels` patterns resolved for the current path scope; empty turns the denylist off. */
export function disabledModelPatterns(settings?: Settings): readonly string[] {
	return settings ? cfgDisabledModels.get(settings) : [];
}

/** Whether `model` itself (including a synthesized variant) is denied by `disabledModels` in `settings`. */
export function modelIsDisabled(model: Model<Api>, settings?: Settings): boolean {
	return resolveDisabledModelKeys([model], disabledModelPatterns(settings)).has(formatModelString(model));
}

/** Whether a scope pattern is a glob (matches through the glob matchers, not exact/fuzzy). */
function isGlobPattern(pattern: string): boolean {
	return pattern.includes("*") || pattern.includes("?") || pattern.includes("[");
}

/** Models whose selector or bare id the slash-crossing glob regex matches. */
function crossingGlobMatches(pattern: string, available: readonly Model<Api>[]): Model<Api>[] {
	const regex = globToRegExp(pattern.toLowerCase(), { starCrossesSlash: true });
	return available.filter(model => {
		const fullId = `${model.provider}/${model.id}`.toLowerCase();
		// Routed variants share the base id; their `:nitro`/`@pin` suffix lives in compat, so
		// match the routed selector too or synthesized variants slip past suffix rules.
		return (
			regex.test(fullId) ||
			regex.test(model.id.toLowerCase()) ||
			regex.test(formatModelStringWithRouting(model).toLowerCase())
		);
	});
}

/**
 * Models a denylist glob matches when `*` may cross `/`. Aggregator ids embed slashes
 * (`kilo/meta/muse-ember-1.1:free`), which Bun.Glob segment matching cannot express as
 * `kilo/*:free`; selectors are not paths, so `*` matches any characters here. A trailing
 * `:thinkingLevel` suffix is normalized the same way as for segment globs (see
 * {@link resolveGlobScopePattern}): literal matches win first, then the stripped base —
 * so `kilo/*:high` denies every kilo model while literal `:free` ids still match literally.
 */
function matchingCrossingGlobModels(pattern: string, available: readonly Model<Api>[]): Model<Api>[] {
	const strict = splitThinkingSuffix(pattern);
	if (strict.level !== undefined) return crossingGlobMatches(strict.base, available);
	const literal = crossingGlobMatches(pattern, available);
	if (literal.length > 0) return literal;
	const maxSuffix = splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS);
	return maxSuffix.level !== undefined ? crossingGlobMatches(maxSuffix.base, available) : [];
}

/**
 * Models an exact denylist selector matches. A provider-qualified selector matches only that
 * provider's id; a bare selector matches that exact id on any provider. No fuzzy substring or
 * preference-ranked matching: a rule's meaning must not depend on catalog composition, so the
 * same rule decides identically against any pool (picker, CLI fast path, startup).
 */
function exactSelectorModels(pattern: string, available: readonly Model<Api>[]): Model<Api>[] {
	const slash = pattern.indexOf("/");
	const provider = slash > 0 ? pattern.slice(0, slash).toLowerCase() : undefined;
	const qualified = provider !== undefined && available.some(model => model.provider.toLowerCase() === provider);
	const idPart = qualified ? pattern.slice(slash + 1) : pattern;
	const matchesId = (id: string) =>
		available.filter(model => {
			if (qualified && model.provider.toLowerCase() !== provider) return false;
			if (model.id.toLowerCase() === id.toLowerCase()) return true;
			const routed = formatModelStringWithRouting(model);
			return routed.slice(routed.indexOf("/") + 1).toLowerCase() === id.toLowerCase();
		});
	const literal = matchesId(idPart);
	if (literal.length > 0) return literal;
	const strict = splitThinkingSuffix(idPart);
	if (strict.level !== undefined) return matchesId(strict.base);
	const maxSuffix = splitThinkingSuffix(idPart, -1, MAX_THINKING_SUFFIX_OPTIONS);
	return maxSuffix.level !== undefined ? matchesId(maxSuffix.base) : [];
}

/** Glob matches from both dialects, keyed so a model matched by each appears once. */
function unionGlobMatches(pattern: string, available: Model<Api>[]): Model<Api>[] {
	const byKey = new Map<string, Model<Api>>();
	for (const model of matchingGlobModels(pattern, available)) byKey.set(formatModelString(model), model);
	for (const model of crossingGlobMatches(pattern, available)) byKey.set(formatModelString(model), model);
	return [...byKey.values()];
}

/** Concrete models matched by one denylist pattern: glob matchers for globs, exact match otherwise. */
function disabledPatternMatches(pattern: string, available: Model<Api>[]): Model<Api>[] {
	if (!isGlobPattern(pattern)) return exactSelectorModels(pattern, available);
	// A thinking suffix strips in both dialects; a max/id suffix is literal first, and that
	// decision must be made once over both dialects or the segment fallback broadens the rule.
	const strict = splitThinkingSuffix(pattern);
	if (strict.level !== undefined) return unionGlobMatches(strict.base, available);
	const maxSuffix = splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS);
	if (maxSuffix.level !== undefined) {
		const literal = unionGlobMatches(pattern, available);
		return literal.length > 0 ? literal : unionGlobMatches(maxSuffix.base, available);
	}
	return unionGlobMatches(pattern, available);
}

/**
 * `provider/modelId` keys the denylist disables in `available`. Patterns are exact selectors
 * or globs (no fuzzy substrings or role aliases) and evaluate in order: a plain pattern
 * disables its matches, a `!`-prefixed pattern re-enables its matches, so the last match
 * wins: `["kilo/*:free", "!kilo/meta/muse-ember-1.1:free"]` hides every free variant
 * except one.
 */
export function resolveDisabledModelKeys(available: readonly Model<Api>[], patterns: readonly string[]): Set<string> {
	const disabled = new Set<string>();
	if (patterns.length === 0) return disabled;
	const models = [...available];
	for (const rawPattern of patterns) {
		const negated = rawPattern.startsWith("!");
		const pattern = negated ? rawPattern.slice(1) : rawPattern;
		if (!pattern) continue;
		for (const model of disabledPatternMatches(pattern, models)) {
			const key = formatModelString(model);
			if (negated) disabled.delete(key);
			else disabled.add(key);
		}
	}
	return disabled;
}

/**
 * Remove models the `disabledModels` denylist disables, preserving catalog order. A model is
 * disabled when its last matching pattern (exact selector or glob) is not negated.
 */
export function filterAvailableModelsByDisabledPatterns(
	available: Model<Api>[],
	patterns: readonly string[],
): Model<Api>[] {
	if (patterns.length === 0) return available;
	const disabled = resolveDisabledModelKeys(available, patterns);
	if (disabled.size === 0) return available;
	return available.filter(model => !disabled.has(formatModelString(model)));
}

/**
 * Resolve the set of models a session is allowed to use, given the active
 * settings. Starts from `modelRegistry.getAvailable()` (so disabled providers
 * and providers without credentials are already filtered out) and, when
 * `enabledModels` is configured for the current path scope, further restricts
 * the result to models matching those patterns. `disabledModels` patterns then
 * remove models from that result (last match wins, `!` re-enables) — see
 * {@link filterAvailableModelsByDisabledPatterns}.
 *
 * Returns the unfiltered available list when both settings are empty.
 * Returns an empty list when the configured scopes leave no model — callers
 * MUST treat this as "no usable model" rather than falling back to the global
 * default (see issue #1022).
 */
export async function resolveAllowedModels(
	modelRegistry: Pick<ModelRegistry, "getAvailable">,
	settings: Settings | undefined,
	preferences?: ModelMatchPreferences,
): Promise<Model<Api>[]> {
	const available = modelRegistry.getAvailable();
	const patterns = settings ? cfgEnabledModels.get(settings) : undefined;
	const disabledPatterns = disabledModelPatterns(settings);
	if ((!patterns || patterns.length === 0) && disabledPatterns.length === 0) {
		return available;
	}
	if (!patterns || patterns.length === 0) {
		return filterAvailableModelsByDisabledPatterns(available, disabledPatterns);
	}
	const scoped = await resolveModelScope(patterns, modelRegistry, preferences, settings);
	if (scoped.length === 0) {
		return [];
	}
	const allowed = includeSyntheticAllowedModels(
		available,
		scoped.map(entry => entry.model),
	);
	const filtered = filterAvailableModelsByDisabledPatterns(allowed, disabledPatterns);
	return filtered.length === 0 ? [] : markAllowList(filtered);
}

/**
 * Synchronous subset of {@link resolveAllowedModels} for contexts where async is unavailable
 * (e.g. `getAvailableModels()` which is called from the ACP model-list advertisement, RPC
 * `get_available_models`, and the `/model` slash command). Uses the same effective
 * `enabledModels` scope semantics as startup resolution:
 *
 * - Glob selectors match `provider/modelId` and bare model id
 * - Exact `provider/modelId`, bare ids, and bare substring selectors
 *   resolve through the shared model-pattern matcher
 * - Optional `:thinkingLevel` suffixes are stripped only when valid
 * - `disabledModels` patterns then remove models from the result (last match wins,
 *   a `!`-prefixed pattern re-enables), taking precedence over the enabled scope
 *
 * When no pattern resolves to any model (misconfiguration / typo) an empty list is returned,
 * consistent with the empty-list contract of {@link resolveAllowedModels}. Callers that render
 * a UI picker should treat an empty list as "hide the picker entry", matching how the SDK
 * surfaces the same misconfiguration during session initialization.
 *
 * `options.applyDisabledModels: false` keeps the enabled scope but skips the denylist pass, so
 * callers recovering a `!`-re-enabled synthesized variant can still resolve its (denied) base row.
 */
export function filterAvailableModelsByEnabledPatterns(
	available: Model<Api>[],
	patterns: readonly string[],
	settings?: Settings,
	roleLookup?: ModelRoleLookup,
	options?: { applyDisabledModels?: boolean },
): Model<Api>[] {
	const disabledPatterns = options?.applyDisabledModels === false ? [] : disabledModelPatterns(settings);
	if (patterns.length === 0) {
		return filterAvailableModelsByDisabledPatterns(available, disabledPatterns);
	}

	const context = buildPreferenceContext(available, getModelMatchPreferences(settings));
	const allowedModels: Model<Api>[] = [];
	const addAllowed = (model: Model<Api>) => {
		allowedModels.push(model);
	};

	for (const pattern of patterns) {
		if (isGlobPattern(pattern)) {
			for (const model of resolveGlobScopePattern(pattern, available).models) {
				addAllowed(model);
			}
			continue;
		}

		// Mirror resolveModelScope: role aliases resolve to the role's model.
		if ((roleLookup || settings) && modelRoleAliasPrefixLength(pattern) !== undefined) {
			const { model } = resolveModelRoleValue(pattern, available, { settings, roleLookup });
			if (model) addAllowed(model);
			continue;
		}

		const { model } = matchPatternWithContext(pattern, available, context);
		if (model) {
			addAllowed(model);
		}
	}

	const allowed = includeSyntheticAllowedModels(available, allowedModels);
	const filtered = filterAvailableModelsByDisabledPatterns(allowed, disabledPatterns);
	return markAllowList(filtered);
}
function findExactCliModel(
	selector: string,
	allModels: Model<Api>[],
	availableModels: Model<Api>[],
	preferences: ModelMatchPreferences | undefined,
	options?: { catalogFallback?: boolean },
): Model<Api> | undefined {
	// Explicit provider/id references stay authoritative against the full catalog.
	const referenced = findExactModelReferenceMatch(selector, allModels);
	if (referenced) return referenced;

	// Flat-id (or full-selector-string) matches prefer authenticated providers,
	// ranked like any other ambiguous bare id (recent use, modelProviderOrder),
	// then fall back to catalog order. This covers aggregator-style flat ids
	// that merely look provider-qualified (e.g. "openai/gpt-oss-120b" hosted on
	// OpenRouter), where the provider/id decomposition above found nothing. A
	// provider-qualified selector whose named provider carries the id must not
	// re-bind onto another provider's same-named flat id
	// (isProviderLockedCrossMatch); it stays provider-locked and fails instead.
	const lower = selector.toLowerCase();
	const isFlatMatch = (model: Model<Api>) =>
		model.id.toLowerCase() === lower || formatModelString(model).toLowerCase() === lower;
	const preferred = availableModels.filter(m => isFlatMatch(m) && !isProviderLockedCrossMatch(selector, m));
	if (preferred.length > 0) return pickPreferredModel(preferred, buildPreferenceContext(availableModels, preferences));
	// The unauthenticated catalog fallback is a weak match: a bare id like
	// `default` collides with the bundled `cursor/default` model, which must not
	// shadow a configured `modelRoles.default` role the user can actually run.
	// Callers resolving a possible role name pass `catalogFallback: false` so the
	// role gets a chance first; the deferred fuzzy fallback below still recovers
	// the catalog id when no role matches.
	if (options?.catalogFallback === false) return undefined;
	return availableModels === allModels
		? undefined
		: allModels.find(m => isFlatMatch(m) && !isProviderLockedCrossMatch(selector, m));
}

export interface ResolveCliModelResult {
	model: Model<Api> | undefined;
	/** configuredPatterns contains the role's ordered primary candidates. */
	configuredPatterns?: string[];
	/** configuredRole identifies the role expanded into configuredPatterns. */
	configuredRole?: string;
	/** configuredPatternIndex identifies the configured role pattern that matched an available model. */
	configuredPatternIndex?: number;
	selector?: string;
	thinkingLevel?: ConfiguredThinkingLevel;
	warning: string | undefined;
	error: string | undefined;
	/**
	 * Provider the selector wanted but that `disabledProviders` turns off. Set
	 * only alongside `error`, so callers can refuse the selector outright
	 * instead of deferring it to a later resolution pass.
	 */
	disabledProvider?: string;
	/**
	 * `provider/modelId` the selector wanted but that `disabledModels` turns off.
	 * Set only alongside `error`, mirroring `disabledProvider`.
	 */
	disabledModel?: string;
}

/** Inputs accepted by {@link resolveCliModel}. */
interface CliModelOptions {
	cliProvider?: string;
	cliModel?: string;
	modelRegistry: CliModelRegistry;
	/** Authenticated models to prefer for unqualified selectors; defaults to the registry's authenticated set. */
	availableModels?: Model<Api>[];
	settings?: Settings;
	preferences?: ModelMatchPreferences;
}

/**
 * Catalog a CLI selector may bind to: the full set plus the preferred
 * (authenticated, or `--models`-scoped) subset.
 */
interface CliModelScope {
	all: Model<Api>[];
	available: Model<Api>[];
}

/**
 * Resolve a single model from CLI flags.
 *
 * Explicit `provider/id` references and authenticated bare ids take precedence
 * over configured role names, which in turn take precedence over an
 * unauthenticated catalog-only id (so a bundled `cursor/default` never shadows a
 * configured `modelRoles.default`).
 *
 * Disabled providers are dropped from both halves of the scope before matching,
 * so a selector naming one is refused rather than silently spending on it
 * (issue #13079); an unqualified selector falls through to an enabled provider
 * carrying the same id. The unfiltered catalog is consulted only after that
 * failed, to report which disabled provider the selector wanted.
 * `disabledModels` matches are dropped the same way, with a refusal naming the
 * disabled model.
 */
export function resolveCliModel(options: CliModelOptions): ResolveCliModelResult {
	const { cliProvider, cliModel, modelRegistry, settings, availableModels: preferredModels } = options;

	if (!cliModel) {
		return { model: undefined, selector: undefined, warning: undefined, error: undefined };
	}

	const disabled = disabledProviderIds(settings);
	const disabledPatterns = disabledModelPatterns(settings);

	// Fast path: an explicit `provider/model` (or `--provider` + `model`) lookup
	// can resolve directly from that single provider's chat catalog without
	// materializing the full ~5k-model snapshot via `getAll()` / `getAvailable()`.
	// Any miss, ambiguity, or non-exact selector falls through to the full path.
	let available = preferredModels;
	if (modelRegistry.getProviderModels && disabledPatterns.length === 0) {
		const fastResult = tryResolveExplicitProviderCliModel(cliProvider, cliModel, modelRegistry, disabled);
		if (fastResult) return fastResult;

		const alias = cliModel.trim();
		const role = !cliProvider && alias !== DEFAULT_MODEL_ROLE_ALIAS && getModelRoleAlias(alias, settings);
		const pattern = role && settings?.getModelRole(role)?.trim();
		if (pattern && !/[,*?[\]]/.test(pattern) && modelRoleAliasPrefixLength(pattern) === undefined) {
			const target = tryResolveExplicitProviderCliModel(
				undefined,
				pattern,
				modelRegistry,
				disabled,
				settings,
			)?.model;
			if (target) {
				// An authenticated flat id named "@role" or "pi/role" beats the
				// role. Resolve in the preferred pool first, preserving that rule,
				// role metadata, routing and model-specific thinking normalization.
				available ??= modelRegistry.getAvailable();
				const enabled = disabled.size ? available.filter(model => !disabled.has(model.provider)) : available;
				const result = resolveCliModelInScope(
					{ ...options, cliModel },
					{ all: enabled, available: enabled },
					settings,
				);
				if (result.model) return result;
			}
		}
	}

	const scoped = { ...options, cliModel };
	const scope: CliModelScope = {
		all: modelRegistry.getAll(),
		available: available ?? modelRegistry.getAvailable(),
	};
	const disabledModels = resolveDisabledModelKeys(scope.all, disabledPatterns);
	const isDisabledModel = (model: Model<Api>) => disabledModels.has(formatModelString(model));
	// Catalog keys miss synthesized variants (e.g. a `:nitro` route with no catalog row);
	// judge a resolved model itself against the same rules so it cannot slip through.
	const isDenied = (model: Model<Api>) =>
		isDisabledModel(model) ||
		(disabledPatterns.length > 0 &&
			resolveDisabledModelKeys([model], disabledPatterns).has(formatModelString(model)));
	if (disabled.size === 0 && disabledPatterns.length === 0) return resolveCliModelInScope(scoped, scope, settings);
	const refusal = (
		error: string,
		denied: { disabledProvider?: string; disabledModel?: string },
	): ResolveCliModelResult => ({
		model: undefined,
		selector: undefined,
		thinkingLevel: undefined,
		warning: enabled.warning,
		error,
		...denied,
	});

	const enabled = resolveCliModelInScope(
		scoped,
		{
			all: scope.all.filter(model => !disabled.has(model.provider) && !isDisabledModel(model)),
			available: scope.available.filter(model => !disabled.has(model.provider) && !isDisabledModel(model)),
		},
		settings,
	);
	if (enabled.model) {
		if (isDenied(enabled.model)) {
			const selector = formatModelString(enabled.model);
			return refusal(
				`Model "${selector}" is disabled by disabledModels. Remove the matching pattern from disabledModels to use "${cliModel.trim()}".`,
				{ disabledModel: selector },
			);
		}
		// A denied exact id dropped from the filtered pool must refuse, not fade into a
		// fuzzy sibling; an allowed provider exposing the same exact id still wins.
		const exactTarget = resolveCliModelInScope(scoped, scope, settings).model;
		if (exactTarget && exactTarget.id !== enabled.model.id && isDenied(exactTarget)) {
			const selector = formatModelString(exactTarget);
			return refusal(
				`Model "${selector}" is disabled by disabledModels. Remove the matching pattern from disabledModels to use "${cliModel.trim()}".`,
				{ disabledModel: selector },
			);
		}
		return enabled;
	}

	// Nothing enabled matched. An explicit `--provider` names its target
	// directly; otherwise re-resolve unfiltered to see what the selector was
	// aiming at, so the refusal names the provider instead of reading as a typo.
	const unfilteredResult = resolveCliModelInScope(scoped, scope, settings);
	const unfiltered = unfilteredResult.model;
	const blocked = cliProvider
		? scope.all.find(model => model.provider.toLowerCase() === cliProvider.toLowerCase())?.provider
		: unfiltered?.provider;
	if (blocked !== undefined && disabled.has(blocked)) {
		return refusal(
			`Provider "${blocked}" is disabled. Remove "${blocked}" from disabledProviders to use "${cliModel.trim()}".`,
			{ disabledProvider: blocked },
		);
	}
	// A re-enabled synthesized variant (e.g. `!openrouter/vendor/model:nitro` under a denied
	// `openrouter/*`) has no catalog row to survive filtering, but the variant itself is
	// allowed — return the unfiltered resolution rather than reporting it missing.
	if (unfiltered && !isDenied(unfiltered)) return unfilteredResult;
	if (unfiltered && isDenied(unfiltered)) {
		const selector = formatModelString(unfiltered);
		return refusal(
			`Model "${selector}" is disabled by disabledModels. Remove the matching pattern from disabledModels to use "${cliModel.trim()}".`,
			{ disabledModel: selector },
		);
	}
	return enabled;
}

/**
 * Provider prefix worth probing before a broad catalog read. A syntactically
 * qualified selector can still be an aggregator's flat id; a miss must fall back.
 */
export function modelSelectorProviderHint(selector: string): string | undefined {
	const value = selector.trim();
	if (modelRoleAliasPrefixLength(value) !== undefined || /[,*?[\]{}]/.test(value)) return undefined;
	const slash = value.indexOf("/");
	if (slash <= 0 || !value.slice(slash + 1).trim()) return undefined;
	return value.slice(0, slash).trim().toLowerCase() || undefined;
}

interface StartupModelRoleSelector {
	provider: string;
	pattern: string;
}

/** The leading configured pattern, if it names a provider worth hydrating first. */
export function getStartupModelRoleSelector(
	role: string | undefined,
	settings?: Settings,
): StartupModelRoleSelector | undefined {
	const pattern = resolveConfiguredModelPatterns(role, settings)[0];
	if (!pattern) return undefined;
	const provider = modelSelectorProviderHint(pattern);
	return provider ? { provider, pattern } : undefined;
}

function rejectStartupRoleScope(reason: string): undefined {
	logger.time(`resolveDefaultModelRole:scope:${reason}`);
	return undefined;
}

/**
 * Resolve a startup role without widening its catalog. A provider reference wins
 * outright; for a suffix/pin, the ordinary matcher must first rule out literal
 * IDs and bare variant aliases. The registry verifies that no other roster could
 * affect those phases. Probe after hydrating the named provider. If another
 * roster might compete, hydrate it before inspecting its literal/alias sources.
 * An explicit model allow-list must use the full role resolver instead.
 */
export async function tryResolveStartupModelRole(
	selector: StartupModelRoleSelector,
	registry: ModelRegistry,
	preferences?: ModelMatchPreferences,
	hydrateRemaining?: () => Promise<void>,
): Promise<ResolvedModelRoleValue | undefined> {
	const { provider, pattern } = selector;
	const providerScope = new Set([provider]);
	const available = registry.getAvailableForProviders(providerScope);
	const exact = findExactModelReferenceMatch(pattern, available);
	if (exact) {
		logger.time("resolveDefaultModelRole:scope:provider-reference");
		return toResolvedRoleValue(exact, parseExactModelMatch(pattern, exact), 0);
	}
	if (available.length === 0) {
		logger.time("resolveDefaultModelRole:scope:unavailable-provider");
		return undefined;
	}

	const route = splitUpstreamRouting(pattern);
	if (!route && !splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS).level) {
		logger.time("resolveDefaultModelRole:scope:no-exact-reference");
		return undefined;
	}
	const spellings = new Set<string>();
	// The parser may recursively remove colons, including an invalid suffix
	// ahead of a clean route. Check every spelling it could inspect for a
	// globally registered bare variant alias before using the smaller pool.
	for (const spelling of route ? [pattern, route.base] : [pattern]) {
		for (let end = spelling.length; end > 0;) {
			spellings.add(spelling.slice(0, end).trim());
			end = spelling.lastIndexOf(":", end - 1);
		}
	}
	const shadowSelectors = new Set(Array.from(spellings, spelling => spelling.toLowerCase()));
	let parsed = await registry.withStartupModelRoleCatalog(provider, shadowSelectors, models =>
		parseModelPattern(pattern, models, preferences),
	);
	let hydratedModels: Model<Api>[] | undefined;
	if (typeof parsed === "string") {
		if (!hydrateRemaining) return rejectStartupRoleScope(`hydration-unavailable:${parsed}`);
		await hydrateRemaining();
		// Hydration can replace the named provider's rows and register aliases
		// from unkeyed providers. Never reuse the pre-hydration match.
		hydratedModels = registry.getAvailableForProviders(providerScope);
		parsed = parseModelPattern(pattern, hydratedModels, preferences);
	}
	if (!parsed.model || hydratedModels?.length === 0) return rejectStartupRoleScope(`candidate-missing:${provider}`);
	if (parsed.warning) return rejectStartupRoleScope(`candidate-warning:${provider}`);
	if (hydratedModels) {
		shadowSelectors.clear();
		for (const spelling of spellings) {
			// A provider-qualified reference wins before all bare-ID phases,
			// even over an aggregator carrying the base as a literal ID.
			if (!findExactModelReferenceMatch(spelling, hydratedModels)) shadowSelectors.add(spelling.toLowerCase());
		}
		for (const id of shadowSelectors) {
			// Only an intact, known provider prefix forbids cross-provider
			// fuzzy matches (including matches against display names).
			if (!id.startsWith(`${provider}/`)) return rejectStartupRoleScope("conservative:unqualified-spelling");
			if (stripThinkingVariantSuffix(id)) return rejectStartupRoleScope("conservative:thinking-variant");
			if (BEDROCK_INFERENCE_PROFILE_ARN.test(id)) return rejectStartupRoleScope("conservative:bedrock-profile");
		}
		const blocker = registry.hydratedStartupRoleBlocker(provider, shadowSelectors);
		if (blocker) return rejectStartupRoleScope(blocker);
		// Projecting a competing provider may have registered aliases not present in its raw rows.
		for (const id of shadowSelectors) {
			const alias = resolveBareVariantSelector(id);
			if (alias) return rejectStartupRoleScope(`collision:registered-alias:${alias.providers.join(",")}`);
		}
	}
	logger.time("resolveDefaultModelRole:scope:suffix-or-route");
	return toResolvedRoleValue(parsed.model, parsed, 0);
}

/**
 * Single-provider fast path for {@link resolveCliModel}. Resolves an exact
 * `provider/id` (with optional `:thinking` suffix) or `--provider P --model id`
 * against only `P`'s chat models so startup avoids composing the full catalog.
 * Returns `undefined` whenever full-catalog semantics (roles, fuzzy match,
 * aggregator flat ids, unknown provider errors) are needed.
 */
export function tryResolveExplicitProviderCliModel(
	cliProvider: string | undefined,
	cliModel: string,
	modelRegistry: CliModelRegistry,
	disabled: ReadonlySet<string>,
	settings?: Settings,
): ResolveCliModelResult | undefined {
	const getProviderModels = modelRegistry.getProviderModels;
	if (!getProviderModels) return undefined;
	const trimmedModel = cliModel.trim();
	if (!trimmedModel) return undefined;

	if (cliProvider) {
		const rawProvider = cliProvider.trim();
		if (!rawProvider) return undefined;
		const providerModels = getProviderModels.call(modelRegistry, rawProvider).filter(m => modelKind(m) === "chat");
		if (providerModels.length === 0) return undefined;
		const canonicalProvider = providerModels[0].provider;
		if (disabled.has(canonicalProvider)) {
			return {
				model: undefined,
				selector: undefined,
				thinkingLevel: undefined,
				warning: undefined,
				error: `Provider "${canonicalProvider}" is disabled. Remove "${canonicalProvider}" from disabledProviders to use "${trimmedModel}".`,
				disabledProvider: canonicalProvider,
			};
		}
		let pattern = trimmedModel;
		const prefix = `${canonicalProvider}/`;
		if (cliModel.toLowerCase().startsWith(prefix.toLowerCase())) {
			pattern = cliModel.substring(prefix.length);
		}
		const exact = resolveProviderModelReference(canonicalProvider, pattern, providerModels, settings);
		if (!exact) return undefined;
		return {
			model: exact,
			selector: formatModelString(exact),
			warning: undefined,
			thinkingLevel: undefined,
			error: undefined,
		};
	}

	const slashIndex = trimmedModel.indexOf("/");
	if (slashIndex <= 0) return undefined;
	const maybeProvider = trimmedModel.substring(0, slashIndex).trim();
	const maybeModelId = trimmedModel.substring(slashIndex + 1).trim();
	if (!maybeProvider || !maybeModelId) return undefined;

	const providerModels = getProviderModels.call(modelRegistry, maybeProvider).filter(m => modelKind(m) === "chat");
	if (providerModels.length === 0) return undefined;

	const exact = resolveProviderModelReference(maybeProvider, maybeModelId, providerModels, settings);
	if (exact) {
		if (disabled.has(exact.provider)) {
			// Fall back to full resolution: an unqualified/cross-provider flat id might
			// still match an enabled provider, or else the full path reports the disabled provider.
			return undefined;
		}
		return {
			model: exact,
			selector: formatModelString(exact),
			warning: undefined,
			thinkingLevel: undefined,
			error: undefined,
		};
	}

	const { base: exactBase, level: exactThinkingLevel } = splitThinkingSuffix(
		trimmedModel,
		-1,
		MAX_THINKING_SUFFIX_OPTIONS,
	);
	if (exactThinkingLevel) {
		const baseSlash = exactBase.indexOf("/");
		if (baseSlash > 0) {
			const baseProvider = exactBase.substring(0, baseSlash).trim();
			const baseModelId = exactBase.substring(baseSlash + 1).trim();
			if (baseProvider.toLowerCase() === maybeProvider.toLowerCase() && baseModelId) {
				const suffixed = resolveProviderModelReference(baseProvider, baseModelId, providerModels, settings);
				if (suffixed && !disabled.has(suffixed.provider)) {
					return {
						model: suffixed,
						selector: formatModelString(suffixed),
						warning: undefined,
						thinkingLevel: automaticThinkingLevel(suffixed, exactThinkingLevel),
						error: undefined,
					};
				}
			}
		}
	}

	return undefined;
}

function resolveCliModelInScope(
	options: CliModelOptions & { cliModel: string },
	scope: CliModelScope,
	settings?: Settings,
): ResolveCliModelResult {
	const { cliProvider, cliModel, modelRegistry } = options;
	const preferences: ModelMatchPreferences = {
		...mergeModelMatchPreferences(settings, options.preferences),
		isKnownProvider: id => modelRegistry.hasProvider?.(id) ?? false,
	};
	const { all: allModels, available: availableModels } = scope;
	if (allModels.length === 0) {
		return {
			model: undefined,
			selector: undefined,
			warning: undefined,
			error: "No models available. Check your installation or add models to models.json.",
		};
	}

	const providerMap = new Map<string, string>();
	for (const model of allModels) {
		providerMap.set(model.provider.toLowerCase(), model.provider);
	}

	let provider = cliProvider ? providerMap.get(cliProvider.toLowerCase()) : undefined;
	if (cliProvider && !provider) {
		return {
			model: undefined,
			selector: undefined,
			warning: undefined,
			error: `Unknown provider "${cliProvider}". Run "omp models" to see available providers/models.`,
		};
	}

	const trimmedModel = cliModel.trim();
	if (!provider) {
		const exact = findExactCliModel(trimmedModel, allModels, availableModels, preferences, {
			catalogFallback: false,
		});
		if (exact) {
			return {
				model: exact,
				selector: formatModelString(exact),
				warning: undefined,
				thinkingLevel: undefined,
				error: undefined,
			};
		}
		const { base: exactBase, level: exactThinkingLevel } = splitThinkingSuffix(
			trimmedModel,
			-1,
			MAX_THINKING_SUFFIX_OPTIONS,
		);
		if (exactThinkingLevel) {
			const exactSuffixed = findExactCliModel(exactBase, allModels, availableModels, preferences, {
				catalogFallback: false,
			});
			if (exactSuffixed) {
				return {
					model: exactSuffixed,
					selector: formatModelString(exactSuffixed),
					warning: undefined,
					thinkingLevel: automaticThinkingLevel(exactSuffixed, exactThinkingLevel),
					error: undefined,
				};
			}
		}
	}
	let configuredPatterns: string[] | undefined;
	if (!cliProvider) {
		const { base: bareRoleName, level: bareRoleThinkingLevel } = splitThinkingSuffix(
			trimmedModel,
			-1,
			MAX_THINKING_SUFFIX_OPTIONS,
		);
		const roleSelector =
			modelRoleAliasPrefixLength(trimmedModel) !== undefined
				? trimmedModel
				: settings?.getModelRole(bareRoleName) !== undefined
					? `${formatModelRoleAlias(bareRoleName)}${bareRoleThinkingLevel ? `:${bareRoleThinkingLevel}` : ""}`
					: undefined;
		if (roleSelector) {
			const { base: roleAlias } = splitThinkingSuffix(
				roleSelector,
				modelRoleAliasPrefixLength(roleSelector) ?? -1,
				MAX_THINKING_SUFFIX_OPTIONS,
			);
			const configuredRole = getModelRoleAlias(roleAlias, settings);
			configuredPatterns = resolveConfiguredModelPatterns([roleSelector], settings);
			const availableResolved = resolveModelRoleValue(roleSelector, availableModels, {
				settings,
				matchPreferences: preferences,
			});
			const resolved = availableResolved.model
				? availableResolved
				: resolveModelRoleValue(roleSelector, allModels, {
						settings,
						matchPreferences: preferences,
					});
			if (resolved.model) {
				return {
					model: resolved.model,
					selector: formatModelStringWithRouting(resolved.model),
					configuredRole,
					configuredPatterns,
					configuredPatternIndex: resolved.matchedPatternIndex,
					thinkingLevel: resolved.thinkingLevel,
					warning: resolved.warning,
					error: undefined,
				};
			}
			if (configuredPatterns && configuredPatterns.length > 0) {
				return {
					model: undefined,
					configuredPatterns,
					configuredRole,
					selector: undefined,
					thinkingLevel: undefined,
					warning: resolved.warning,
					error: `Model "${trimmedModel}" not found. Run "omp models" to see available models.`,
				};
			}
		}
	}

	let pattern = trimmedModel;

	if (!provider) {
		const slashIndex = cliModel.indexOf("/");
		if (slashIndex !== -1) {
			const maybeProvider = cliModel.substring(0, slashIndex);
			const canonical = providerMap.get(maybeProvider.toLowerCase());
			if (canonical) {
				provider = canonical;
				pattern = cliModel.substring(slashIndex + 1);
			}
		}
	} else {
		const prefix = `${provider}/`;
		if (cliModel.toLowerCase().startsWith(prefix.toLowerCase())) {
			pattern = cliModel.substring(prefix.length);
		}
	}

	if (provider) {
		const exactProviderMatch = resolveProviderModelReference(provider, pattern, allModels, settings);
		if (exactProviderMatch) {
			return {
				model: exactProviderMatch,
				selector: formatModelString(exactProviderMatch),
				warning: undefined,
				thinkingLevel: undefined,
				error: undefined,
			};
		}
	}

	const candidates = provider ? allModels.filter(model => model.provider === provider) : availableModels;
	// Keep the explicit provider on the pattern: the raw-id phase provider-locks
	// `google/gemini-x` to the bundled `google` provider unless the selector
	// names the aggregator carrying it (`openrouter/google/gemini-x@upstream`).
	let parsed = parseModelPattern(provider ? `${provider}/${pattern}` : pattern, candidates, preferences, {
		allowInvalidThinkingSelectorFallback: false,
	});
	if (!parsed.model && !provider) {
		parsed = parseModelPattern(pattern, allModels, preferences, {
			allowInvalidThinkingSelectorFallback: false,
		});
	}
	const { model, thinkingLevel, warning, upstream } = parsed;
	if (model && settings && modelIsDisabled(model, settings)) {
		const disabled = formatModelString(model);
		return {
			model: undefined,
			configuredPatterns,
			selector: undefined,
			thinkingLevel: undefined,
			warning,
			error: `Model "${disabled}" is disabled by disabledModels`,
			disabledModel: disabled,
		};
	}

	if (!model) {
		const display = provider ? `${provider}/${pattern}` : cliModel;
		const hint = provider ? providerModelHint(display, candidates) : "";
		return {
			model: undefined,
			configuredPatterns,
			selector: undefined,
			thinkingLevel: undefined,
			warning,
			error: `Model "${display}" not found.${hint} Run "omp models" to see available models.`,
		};
	}

	let selector = provider ? formatModelString(model) : undefined;
	if (selector !== undefined && upstream) {
		selector = `${selector}@${upstream}`;
	}

	return {
		model,
		selector,
		thinkingLevel: automaticThinkingLevel(model, thinkingLevel),
		warning,
		error: undefined,
	};
}
