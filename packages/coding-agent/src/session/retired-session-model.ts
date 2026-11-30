import type { Model } from "@oh-my-pi/pi-ai";
import {
	disabledProviderIds,
	resolveSessionModelSelector,
	sessionModelDiscoveryProviders,
} from "../config/model-resolver";
import type { ModelRegistry } from "../config/model-registry";
import { splitUpstreamRouting } from "../config/model-selector";
import type { Settings } from "../config/settings";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import {
	findRetryFallbackCandidates,
	isRetryFallbackModelKey,
	isRetryFallbackWildcardKey,
	parseRetryFallbackSelector,
	type RetryFallbackSelector,
	resolveRetryFallbackChainKey,
} from "./retry-fallback-chains";
import { cfgRetryFallbackChains } from "./settings";

/** The saved session model a resume or a session switch lands on. */
export type SavedSessionModel =
	| {
			kind: "restored";
			/** Position of the restored selector among the saved selectors. */
			index: number;
			model: Model;
			thinkingLevel: ConfiguredThinkingLevel | undefined;
			/** True when a retired selector moved to its migration target. */
			migrated: boolean;
	  }
	/** A saved selector whose provider is gone and that no exact chain key migrates. */
	| { kind: "refused"; selector: string }
	| { kind: "missing" };

/**
 * A retired saved selector, one whose provider is gone, with the entries of its
 * own exact `retry.fallbackChains` key: empty when that key is missing, a role or
 * a wildcard. Roles and wildcards are not migrations: they would substitute an
 * unrelated model. Undefined when this install still knows the selector's provider
 * (`ModelRegistry.isKnownProvider`), rows or not.
 */
function retiredSelectorChain(
	modelRegistry: ModelRegistry,
	settings: Settings,
	selector: string,
): { saved: SavedModel; entries: RetryFallbackSelector[] } | undefined {
	const saved = parseSavedModel(selector, modelRegistry);
	if (!saved || modelRegistry.isKnownProvider(saved.provider)) return undefined;
	const context = {
		chains: cfgRetryFallbackChains.get(settings),
		getModelRole: (role: string) => settings.getModelRole(role),
		modelLookup: modelRegistry,
	};
	const chainKey = resolveRetryFallbackChainKey(context, selector);
	if (!chainKey || !isRetryFallbackModelKey(chainKey) || isRetryFallbackWildcardKey(chainKey)) {
		return { saved, entries: [] };
	}
	return {
		saved,
		entries: findRetryFallbackCandidates(context, chainKey, selector, undefined, { allowMissingPrimary: true }),
	};
}

/** A saved selector as the model it names. */
interface SavedModel {
	provider: string;
	/** The ids it may name its model by: as written, and with a routing pin read off. */
	ids: readonly string[];
	thinkingLevel: ConfiguredThinkingLevel | undefined;
}

/**
 * A routing pin (`z-ai/glm-4.7@cerebras`, before or after a thinking suffix) picks
 * the model's upstream, not another model, so the saved selector also names its
 * model by the id it has with the pin read off, as the session-model resolver reads
 * one. A literal id that holds an `@` keeps its id as written.
 */
function parseSavedModel(selector: string, modelRegistry: ModelRegistry): SavedModel | undefined {
	const saved = parseRetryFallbackSelector(selector, modelRegistry);
	if (!saved) return undefined;
	const routing = splitUpstreamRouting(selector.trim());
	const unpinned = routing && parseRetryFallbackSelector(routing.base, modelRegistry);
	return {
		provider: saved.provider,
		ids: unpinned ? [saved.id, unpinned.id] : [saved.id],
		thinkingLevel: saved.thinkingLevel ?? unpinned?.thinkingLevel,
	};
}

/**
 * Whether `model` is the saved selector's model under another provider. A saved
 * id matches the model's own id, or names the model's provider ahead of it, as a
 * gateway that listed `openai/gpt-4o-mini` does for `openai`'s `gpt-4o-mini`.
 */
function isSameModel(saved: SavedModel, model: Model): boolean {
	return saved.ids.some(id => id === model.id || id === `${model.provider}/${model.id}`);
}

/**
 * Resolves a saved session's model the way startup resume and a session switch
 * both do. Saved selectors are tried in order, and a retired selector stops the
 * scan, so an older saved model never bypasses it. When none resolves, one
 * cache-aware discovery pass covers the selectors' providers and the retired
 * selectors' migration targets, and the scan runs again. Last, the first retired
 * selector walks its own exact chain key to the same model under a registered
 * provider, taking that entry's thinking-level suffix, or is refused.
 */
export async function resolveSavedSessionModel(
	modelRegistry: ModelRegistry,
	settings: Settings,
	selectors: readonly string[],
	refreshProviders: (providers: Set<string>) => Promise<unknown>,
): Promise<SavedSessionModel> {
	const scan = (): SavedSessionModel | undefined => {
		for (let index = 0; index < selectors.length; index++) {
			const restored = resolveSessionModelSelector(modelRegistry, selectors[index]);
			if (restored) {
				return {
					kind: "restored",
					index,
					model: restored.model,
					thinkingLevel: restored.thinkingLevel,
					migrated: false,
				};
			}
			if (retiredSelectorChain(modelRegistry, settings, selectors[index])) return undefined;
		}
		return undefined;
	};
	const initial = scan();
	if (initial) return initial;

	const providers = sessionModelDiscoveryProviders(modelRegistry, selectors, disabledProviderIds(settings));
	for (const selector of selectors) {
		for (const entry of retiredSelectorChain(modelRegistry, settings, selector)?.entries ?? []) {
			const provider = modelRegistry.getDiscoveryProviderId(entry.provider);
			if (provider) providers.add(provider);
		}
	}
	if (providers.size > 0) {
		await refreshProviders(providers);
		const discovered = scan();
		if (discovered) return discovered;
	}

	for (let index = 0; index < selectors.length; index++) {
		// Discovery may have registered a saved provider again, so read it afresh.
		const chain = retiredSelectorChain(modelRegistry, settings, selectors[index]);
		if (!chain) continue;
		for (const entry of chain.entries) {
			const restored = resolveSessionModelSelector(modelRegistry, entry.raw);
			if (!restored || !isSameModel(chain.saved, restored.model)) continue;
			return {
				kind: "restored",
				index,
				model: restored.model,
				thinkingLevel: restored.thinkingLevel ?? chain.saved.thinkingLevel,
				migrated: true,
			};
		}
		return { kind: "refused", selector: selectors[index] };
	}
	return { kind: "missing" };
}
