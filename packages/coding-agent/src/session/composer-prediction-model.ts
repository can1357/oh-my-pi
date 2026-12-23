import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	filterAvailableModelsByEnabledPatterns,
	findScopedModelIndex,
	formatModelStringWithRouting,
	modelSelectorProviderHint,
	normalizeModelPatternList,
	resolveModelOverride,
} from "../config/model-resolver";
import { MODEL_ROLE_ALIAS_PREFIX } from "../config/model-roles";
import { cfgDisabledProviders, cfgEnabledModels } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { concreteThinkingLevel, resolveThinkingLevelForModel } from "../thinking/levels";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	type RetryFallbackResolutionContext,
	resolveRetryFallbackChainKey,
} from "./retry-fallback-chains";
import { cfgRetryEnabled, cfgRetryModelFallback } from "./settings";

// Normal role expansion inherits the default model and catalog priorities even for an unset or cyclic role.
function configuredSelectors(selector: string, authority: Settings, visited = new Set<string>()): string[] {
	if (!selector.startsWith(MODEL_ROLE_ALIAS_PREFIX)) return modelSelectorProviderHint(selector) ? [selector] : [];
	const role = selector.slice(MODEL_ROLE_ALIAS_PREFIX.length);
	if (visited.has(role)) return [];
	visited.add(role);
	return normalizeModelPatternList(authority.getModelRole(role)).flatMap(entry =>
		configuredSelectors(entry, authority, visited),
	);
}

/** Only operator-configured routes may receive prediction context. Project settings can narrow the pool. */
export function* composerPredictionModels(
	selector: string,
	settings: Settings,
	registry: ModelRegistry,
	active: Model,
): Generator<{ model: Model; thinkingLevel?: ThinkingLevel }> {
	const authority = settings.grantAuthority();
	const requested = selector.trim();
	const pending = configuredSelectors(requested, authority);
	if (!pending.length) return;
	const role = requested.startsWith(MODEL_ROLE_ALIAS_PREFIX)
		? requested.slice(MODEL_ROLE_ALIAS_PREFIX.length)
		: undefined;
	const available = registry.getAvailable("all").filter(model => {
		const kind = modelKind(model);
		return kind === "chat" || kind === "tiny";
	});
	if (!available.length) return;
	const lookup = { getAvailable: () => available };
	const policies = [authority, settings].map(source => {
		const enabled = cfgEnabledModels.get(source);
		const scope = enabled.length
			? filterAvailableModelsByEnabledPatterns(available, enabled, source).map(model => ({ model }))
			: undefined;
		return {
			scope,
			offline: cfgOffline.get(source),
			disabled: cfgDisabledProviders.get(source),
			fallback: cfgRetryEnabled.get(source) && cfgRetryModelFallback.get(source),
		};
	});
	const seen = new Set<string>();
	const walked = new Set<string>();
	let context: RetryFallbackResolutionContext | undefined;
	let effort: ThinkingLevel | undefined;
	for (const [index, pattern] of pending.entries()) {
		const { model, thinkingLevel } = resolveModelOverride([pattern], lookup, authority, { exactOnly: true });
		const route = model ? formatModelStringWithRouting(model) : pattern;
		if (model) {
			if (index > 0 && (routedModelsAreEqual(model, active) || seen.has(route))) continue;
			seen.add(route);
			if (
				policies.every(
					({ offline, disabled, scope }) =>
						(!offline || model.provider === active.provider) &&
						!disabled.includes(model.provider) &&
						(!scope || findScopedModelIndex(scope, model) !== -1),
				)
			) {
				effort =
					thinkingLevel === undefined
						? resolveThinkingLevelForModel(model, effort)
						: concreteThinkingLevel(thinkingLevel);
				yield { model, thinkingLevel: effort };
			}
		}
		if (index === 0 && !policies.every(policy => policy.fallback)) return;
		context ??= {
			chains: getRetryFallbackChains(authority),
			// A default chain may contribute its entries, never the default role's own primary.
			getModelRole: name => (name === role ? pending[0] : undefined),
			modelLookup: registry,
		};
		const key = resolveRetryFallbackChainKey(context, pattern, model, index === 0 ? role : undefined);
		if (!key) continue;
		// A wildcard destination substitutes the source model's id.
		const expansion = `${key}\0${route}`;
		if (walked.has(expansion)) continue;
		walked.add(expansion);
		for (const candidate of findRetryFallbackCandidates(context, key, pattern, model, {
			allowMissingPrimary: true,
		})) {
			pending.push(candidate.raw);
		}
	}
}
