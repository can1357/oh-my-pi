import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	filterAvailableModelsByEnabledPatterns,
	findModelByExactId,
	findScopedModelIndex,
	formatModelString,
	formatModelStringWithRouting,
	modelSelectorProviderHint,
	normalizeModelPatternList,
	parseModelRoleAlias,
	resolveModelOverride,
} from "../config/model-resolver";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../config/model-selector";
import { cfgDisabledProviders, cfgEnabledModels } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { concreteThinkingLevel, resolveThinkingLevelForModel } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	type RetryFallbackResolutionContext,
	resolveRetryFallbackChainKey,
} from "./retry-fallback-chains";
import { cfgRetryEnabled, cfgRetryModelFallback } from "./settings";

// Normal role expansion inherits the default model and catalog priorities even for an unset or cyclic role.
// An alias's own thinking level overrides whatever its role's entries carry.
function configuredSelectors(
	selector: string,
	authority: Settings,
	qualify: (selector: string, level: ConfiguredThinkingLevel | undefined) => string,
	outerLevel?: ConfiguredThinkingLevel,
	visited = new Set<string>(),
): string[] {
	const alias = parseModelRoleAlias(selector, authority);
	if (!alias) return [qualify(selector, outerLevel)];
	if (visited.has(alias.role)) return [];
	visited.add(alias.role);
	return normalizeModelPatternList(authority.getModelRole(alias.role)).flatMap(entry =>
		configuredSelectors(entry, authority, qualify, outerLevel ?? alias.level, visited),
	);
}

export interface ComposerPredictionTarget {
	model: Model;
	thinkingLevel?: ThinkingLevel;
	/** Whether the operator configured `thinkingLevel` (a `:low` suffix), rather than the model's own default applying. */
	explicitEffort: boolean;
}

/** Only operator-configured routes may receive prediction context. Project settings can narrow the pool. */
export function* composerPredictionModels(
	selector: string,
	settings: Settings,
	registry: ModelRegistry,
	active: Model,
): Generator<ComposerPredictionTarget> {
	const authority = settings.grantAuthority();
	const requested = selector.trim();
	const role = parseModelRoleAlias(requested, authority)?.role;
	const predicts = (model: Model) => {
		const kind = modelKind(model);
		return kind === "chat" || kind === "tiny";
	};
	const available = registry.getAvailable("all").filter(predicts);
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
	let operatorPool: Model[] | undefined;
	// Pick a bare id's provider by operator policy alone: were a project's `disabledProviders` to count,
	// disabling the preferred provider would redirect the excerpt to another one.
	const findBare = (id: string) => {
		if (!operatorPool) {
			const { disabled, offline } = policies[0]!;
			const narrowed = policies[1]!.disabled.filter(provider => !disabled.includes(provider));
			const hidden = narrowed.length
				? registry
						.getAll("all")
						.filter(
							model => narrowed.includes(model.provider) && predicts(model) && registry.hasConfiguredAuth(model),
						)
				: [];
			const shown = available.filter(model => !narrowed.includes(model.provider));
			operatorPool = [...shown, ...hidden].filter(
				model => !disabled.includes(model.provider) && (!offline || model.provider === active.provider),
			);
			const enabled = cfgEnabledModels.get(authority);
			if (enabled.length) operatorPool = filterAvailableModelsByEnabledPatterns(operatorPool, enabled, authority);
		}
		return findModelByExactId(id, operatorPool, authority);
	};
	const qualify = (entry: string, level: ConfiguredThinkingLevel | undefined): string => {
		const split = splitThinkingSuffix(entry, -1, MAX_THINKING_SUFFIX_OPTIONS);
		let base = split.base;
		let own = split.level;
		if (modelSelectorProviderHint(entry)) {
			// A literal id can end in a level-shaped segment.
			const literal = own && resolveModelOverride([entry], lookup, authority, { exactOnly: true });
			if (literal && literal.model && !literal.explicitThinkingLevel) {
				base = entry;
				own = undefined;
			}
		} else {
			const literal = findBare(entry);
			if (literal) own = undefined;
			const model = literal ?? (own && findBare(base));
			if (!model) return entry;
			base = formatModelString(model);
		}
		const effective = level ?? own;
		return effective ? `${base}:${effective}` : base;
	};
	const pending = configuredSelectors(requested, authority, qualify);
	const seen = new Set<string>();
	const walked = new Set<string>();
	let context: RetryFallbackResolutionContext | undefined;
	let effort: ThinkingLevel | undefined;
	// Fallback entries without a level of their own inherit the previous one, explicit or not.
	let explicitEffort = false;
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
				if (thinkingLevel === undefined) {
					effort = resolveThinkingLevelForModel(model, effort);
				} else {
					effort = concreteThinkingLevel(thinkingLevel);
					explicitEffort = effort !== undefined;
				}
				yield { model, thinkingLevel: effort, explicitEffort };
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
