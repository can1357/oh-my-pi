import type { Api, Model, ModelSpec, RemoteCompactionConfig } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getVariantAliasSources, resolveVariantSelector } from "@oh-my-pi/pi-catalog/compat/collapse";
import {
	costReference,
	getBundledModelReferenceIndex,
	inheritReferenceThinking,
	resolveModelReference,
} from "@oh-my-pi/pi-catalog/identity";
import { type InputModality, runnerApiKind } from "@oh-my-pi/pi-catalog/types";
import { logger } from "@oh-my-pi/pi-utils";
import { type ConfigHeaderResolver, type ConfigHeaderSource, createConfigHeaderResolver } from "./resolve-config-value";
import { authoredPatchCompat, type ModelPatch, mergeCompat, mergeRemoteCompactionConfig } from "./model-patch";
import { parseModelString } from "./model-selector";
import { matchesModelOverrideKey } from "./models-config";
import type { ModelOverride, ProviderAuthMode } from "./models-config-schema";
export interface CustomModelDefinitionLike extends ModelPatch {
	id: string;
	api?: Api;
	baseUrl?: string;
	cost?: Model<Api>["cost"];
}

export interface CustomModelBuildOptions {
	useDefaults: boolean;
}

export interface CustomModelOverlay extends ModelPatch {
	id: string;
	provider: string;
	api: Api;
	baseUrl: string;
	cost?: Model<Api>["cost"];
	isOAuth?: boolean;
	/** Provider endpoint type whose catalog rules the model resolves. */
	providerType?: string;
}

function mergeCustomModelHeaders(
	providerHeaders: Record<string, string> | undefined,
	modelHeaders: Record<string, string> | undefined,
	authHeader: boolean | undefined,
	apiKeyConfig: string | undefined,
): ConfigHeaderResolver | undefined {
	return createConfigHeaderResolver([providerHeaders, modelHeaders], { authHeader, apiKeyConfig });
}

export function mergeAuthHeaderSources(
	sources: readonly ConfigHeaderSource[],
	authHeader: boolean | undefined,
	apiKeyConfig: string | undefined,
): ConfigHeaderResolver | undefined {
	return createConfigHeaderResolver(sources, { authHeader, apiKeyConfig });
}

/**
 * Decide whether a custom-yaml model should force OAuth-style request shaping.
 * - Explicit `auth: oauth` → force on.
 *   endpoints are typically Claude-Code-style proxies (e.g. CLIProxyAPI) that expect
 *   the cloaked request shape regardless of how the proxy itself is authenticated.
 * - Otherwise → unset.
 */
function resolveCustomModelIsOAuth(api: Api, providerAuth: ProviderAuthMode | undefined): boolean | undefined {
	if (providerAuth === "oauth") return true;
	if (providerAuth !== undefined) return undefined;
	if (api === "anthropic-messages") return true;
	return undefined;
}

export function buildCustomModelOverlay(
	providerName: string,
	providerBaseUrl: string,
	providerApi: Api | undefined,
	providerHeaders: Record<string, string> | undefined,
	providerApiKey: string | undefined,
	authHeader: boolean | undefined,
	providerCompat: ModelSpec<Api>["compat"] | undefined,
	providerAuth: ProviderAuthMode | undefined,
	providerRemoteCompaction: RemoteCompactionConfig<Api> | undefined,
	modelDef: CustomModelDefinitionLike,
	providerType: string | undefined,
): CustomModelOverlay | undefined {
	const api = modelDef.api ?? providerApi;
	if (!api) return undefined;
	return {
		id: modelDef.id,
		provider: providerName,
		api,
		baseUrl: modelDef.baseUrl ?? providerBaseUrl,
		name: modelDef.name,
		kind: modelDef.kind ?? runnerApiKind(api),
		reasoning: modelDef.reasoning,
		thinking: modelDef.thinking,
		input: modelDef.input,
		imageInputDecoder: modelDef.imageInputDecoder,
		imageCountBudget: modelDef.imageCountBudget,
		snapcompactShape: modelDef.snapcompactShape,
		tokenizer: modelDef.tokenizer,
		supportsTools: modelDef.supportsTools,
		cost: modelDef.cost,
		promptCache: modelDef.promptCache,
		contextWindow: modelDef.contextWindow,
		maxContextWindow: modelDef.maxContextWindow,
		maxTokens: modelDef.maxTokens,
		omitMaxOutputTokens: modelDef.omitMaxOutputTokens,
		sideTurnCache: modelDef.sideTurnCache,
		preferWebsockets: modelDef.preferWebsockets,
		resolveHeaders: mergeCustomModelHeaders(providerHeaders, modelDef.headers, authHeader, providerApiKey),
		compat: mergeCompat(providerCompat, authoredPatchCompat(modelDef)),
		contextPromotionTarget: modelDef.contextPromotionTarget,
		compactionModel: modelDef.compactionModel,
		remoteCompaction: mergeRemoteCompactionConfig(providerRemoteCompaction, modelDef.remoteCompaction),
		premiumMultiplier: modelDef.premiumMultiplier,
		voice: modelDef.voice,
		speechFormats: modelDef.speechFormats,
		isOAuth: resolveCustomModelIsOAuth(api, providerAuth),
		providerType,
	};
}

/**
 * Whether `reasoning_effort` is sent, and which wire value each tier maps to,
 * are host contracts, not model facts: the global reference may belong to
 * another provider, so only a same-provider reference lends them, as with its
 * thinking.
 */
function referenceCompatForProvider(
	reference: Model<Api> | undefined,
	provider: string,
): Model<Api>["compatConfig"] | undefined {
	const compat = reference?.compatConfig;
	if (!compat || reference.provider === provider) return compat;
	const lent: Record<string, unknown> = { ...compat };
	delete lent.supportsReasoningEffort;
	delete lent.omitReasoningEffort;
	delete lent.reasoningEffortMap;
	return lent as Model<Api>["compatConfig"];
}

/** Whether a host forwards audio and video is its own contract, so only a same-provider reference lends them. */
function referenceInputForProvider(
	reference: Model<Api> | undefined,
	provider: string,
): readonly InputModality[] | undefined {
	if (!reference || reference.provider === provider) return reference?.input;
	return reference.input.filter(modality => modality !== "audio" && modality !== "video");
}

export function finalizeCustomModel(resolvedModel: CustomModelOverlay, options: CustomModelBuildOptions): Model<Api> {
	const reference = options.useDefaults
		? resolveModelReference(resolvedModel.id, getBundledModelReferenceIndex())
		: undefined;
	const cost =
		resolvedModel.cost ??
		costReference(resolvedModel.id, reference)?.cost ??
		(options.useDefaults ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : undefined);
	const provider = resolvedModel.providerType ?? resolvedModel.provider;
	const input =
		resolvedModel.input ??
		referenceInputForProvider(reference, provider) ??
		(options.useDefaults ? ["text"] : undefined);
	const supportsTools = resolvedModel.supportsTools ?? reference?.supportsTools;
	const built = buildModel({
		id: resolvedModel.id,
		name: resolvedModel.name ?? (options.useDefaults ? resolvedModel.id : undefined),
		api: resolvedModel.api,
		kindConfig: resolvedModel.kind,
		provider: resolvedModel.provider,
		providerType: resolvedModel.providerType,
		baseUrl: resolvedModel.baseUrl,
		reasoning: resolvedModel.reasoning ?? reference?.reasoning,
		thinking: inheritReferenceThinking(
			resolvedModel.thinking,
			reference,
			resolvedModel.providerType ?? resolvedModel.provider,
		),
		input: input as InputModality[],
		inputConfig: resolvedModel.input,
		imageInputDecoder: resolvedModel.imageInputDecoder,
		imageCountBudget: resolvedModel.imageCountBudget,
		snapcompactShape: resolvedModel.snapcompactShape,
		...(supportsTools !== undefined ? { supportsTools } : {}),
		cost,
		promptCache: resolvedModel.promptCache,
		promptCacheConfig: resolvedModel.promptCache,
		contextWindow: resolvedModel.contextWindow ?? reference?.contextWindow ?? (options.useDefaults ? 128000 : null),
		maxContextWindow: resolvedModel.maxContextWindow,
		maxTokens: resolvedModel.maxTokens ?? reference?.maxTokens ?? (options.useDefaults ? 16384 : null),
		headers: resolvedModel.headers,
		resolveHeaders: resolvedModel.resolveHeaders,
		omitMaxOutputTokens: resolvedModel.omitMaxOutputTokens ?? reference?.omitMaxOutputTokens,
		// The host decides fork caching, not the model id: never lent by a reference.
		sideTurnCache: resolvedModel.sideTurnCache,
		preferWebsockets: resolvedModel.preferWebsockets,
		compat: mergeCompat(
			referenceCompatForProvider(reference, resolvedModel.providerType ?? resolvedModel.provider),
			resolvedModel.compat,
		),
		tokenizer: resolvedModel.tokenizer,
		contextPromotionTarget: resolvedModel.contextPromotionTarget,
		compactionModel: resolvedModel.compactionModel,
		remoteCompaction: resolvedModel.remoteCompaction,
		premiumMultiplier: resolvedModel.premiumMultiplier,
		voice: resolvedModel.voice,
		speechFormats: resolvedModel.speechFormats,
		isOAuth: resolvedModel.isOAuth,
	} as ModelSpec<Api>);
	if (resolvedModel.cost) {
		// Explicit custom prices outrank catalog corrections and schedules, just
		// as they do for same-id model patches.
		built.cost = { ...resolvedModel.cost };
		delete built.cost.timeBased;
	}
	// Explicit custom limits outrank the catalog `limits-patch` buildModel applied.
	if (resolvedModel.contextWindow !== undefined) built.contextWindow = resolvedModel.contextWindow;
	if (resolvedModel.maxTokens !== undefined) built.maxTokens = resolvedModel.maxTokens;
	return built;
}

export function normalizeSuppressedSelector(
	selector: string,
	hasLiveModel?: (provider: string, id: string) => boolean,
): string {
	const trimmed = selector.trim();
	if (!trimmed) return trimmed;
	const parsed = parseModelString(trimmed, {
		allowMaxSuffix: true,
		allowAutoAlias: true,
		isLiteralModelId: (provider, id) => hasLiveModel?.(provider, id) === true,
	});
	if (!parsed) return trimmed;
	// Retired effort-tier variant ids normalize to their collapsed logical id
	// so persisted suppressions keyed by raw member ids still bind.
	const aliasId = resolveVariantSelector(parsed.provider, parsed.id);
	return `${parsed.provider}/${aliasId ?? parsed.id}`;
}

/**
 * Layers `top` over `base` without mutating either. Settings maps (`compat`,
 * `headers`, `cost`, `promptCache`, `remoteCompaction`) merge per field; every
 * other field, including self-contained units like `thinking`, replaces.
 */
function layerOverride(base: ModelOverride, top: ModelOverride): ModelOverride {
	const layered: ModelOverride = { ...base, ...top };
	if (base.compat && top.compat) layered.compat = mergeCompat(base.compat, top.compat);
	if (base.headers && top.headers) layered.headers = { ...base.headers, ...top.headers };
	if (base.cost && top.cost) layered.cost = { ...base.cost, ...top.cost };
	if (base.promptCache && top.promptCache) layered.promptCache = { ...base.promptCache, ...top.promptCache };
	if (base.remoteCompaction && top.remoteCompaction) {
		layered.remoteCompaction = { ...base.remoteCompaction, ...top.remoteCompaction };
	}
	return layered;
}

/**
 * Look up a model's override. Every `*` wildcard key matching the id applies,
 * layered in file order, with the model's own key on top. The own key falls
 * back to entries keyed by retired effort-tier variant ids (models.yml
 * authored before collapsing); a raw key only re-binds when no live model
 * holds that id.
 */
export function resolveModelOverrideWithAliases(
	overrides: Map<string, ModelOverride>,
	model: Model<Api>,
	hasLiveModel: (provider: string, id: string) => boolean,
): ModelOverride | undefined {
	let layered: ModelOverride | undefined;
	for (const [key, override] of overrides) {
		if (!key.includes("*") || !matchesModelOverrideKey(key, model.id)) continue;
		layered = layered ? layerOverride(layered, override) : override;
	}
	const own = findOwnModelOverride(overrides, model, hasLiveModel);
	if (!own) return layered;
	return layered ? layerOverride(layered, own) : own;
}

function findOwnModelOverride(
	overrides: Map<string, ModelOverride>,
	model: Model<Api>,
	hasLiveModel: (provider: string, id: string) => boolean,
): ModelOverride | undefined {
	const direct = overrides.get(model.id);
	if (direct) return direct;
	for (const rawId of getVariantAliasSources(model.provider, model.id)) {
		if (hasLiveModel(model.provider, rawId)) continue;
		const remapped = overrides.get(rawId);
		if (remapped) {
			logger.debug("model override re-keyed through variant alias", {
				provider: model.provider,
				from: rawId,
				to: model.id,
			});
			return remapped;
		}
	}
	return undefined;
}
