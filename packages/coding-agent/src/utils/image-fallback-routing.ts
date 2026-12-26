/**
 * Shared routing for image descriptions and `read <image>?q=`.
 *
 * `images.fallbackRouting` is the unified control:
 * - `configured` (default): only `@vision`, `@default`, and the active model
 * - `auto`: configured first, then the cheapest allowed vision model
 *
 * Legacy `images.questionRouting` still maps for `read ?q=` only, and
 * `images.describeForTextModels` still maps for attachment descriptions only,
 * when the new key is unset.
 */
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getEffectiveTokenCost, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "../config/model-registry";
import {
	filterAvailableModelsByEnabledPatterns,
	getModelMatchPreferences,
	resolveAllowedModels,
} from "../config/model-resolver";
import { cfgEnabledModels } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { cfgImagesDescribeForTextModels, cfgImagesFallbackRouting } from "../session/settings";
import { cfgImagesQuestionRouting } from "../tools/settings";

export type ImageFallbackRouting = "configured" | "auto";
export type ImageQuestionRouting = ImageFallbackRouting | "active";

export type ImageFallbackRegistry = Pick<ModelRegistry, "getAvailable" | "getAvailableForProviders">;

/**
 * Attachment-path routing. An explicit `images.fallbackRouting` wins.
 * Otherwise legacy `describeForTextModels: true` restores catalog search for
 * descriptions; `questionRouting` never authorizes attachment uploads.
 */
export function resolveImagesFallbackRouting(settings: Settings): ImageFallbackRouting {
	if (settings.isConfigured(cfgImagesFallbackRouting)) {
		return cfgImagesFallbackRouting.get(settings);
	}
	if (settings.isConfigured(cfgImagesDescribeForTextModels) && cfgImagesDescribeForTextModels.get(settings) === true) {
		return "auto";
	}
	return "configured";
}

/**
 * Question-path routing. An explicit `images.fallbackRouting` wins. Otherwise
 * legacy `images.questionRouting` stays in force (`active` or `auto`).
 * `describeForTextModels` does not change `read ?q=` routing.
 */
export function resolveImageQuestionRouting(settings: Settings): ImageQuestionRouting {
	if (settings.isConfigured(cfgImagesFallbackRouting)) {
		return cfgImagesFallbackRouting.get(settings);
	}
	if (settings.isConfigured(cfgImagesQuestionRouting)) {
		const legacy = cfgImagesQuestionRouting.get(settings);
		if (legacy === "active" || legacy === "auto") return legacy;
	}
	return "configured";
}

/**
 * Candidate pool for image fallback: credentialed models, scoped by
 * `enabledModels`, and held to the active provider in offline mode.
 */
export async function resolveImageFallbackModels(
	registry: ImageFallbackRegistry,
	settings: Settings,
	options: { offline: boolean; activeProvider?: string },
): Promise<Model<Api>[]> {
	if (options.offline) {
		if (!options.activeProvider) return [];
		const available = registry.getAvailableForProviders(new Set([options.activeProvider]));
		const patterns = cfgEnabledModels.get(settings);
		if (!patterns || patterns.length === 0) return available;
		return filterAvailableModelsByEnabledPatterns(available, patterns, settings);
	}
	return resolveAllowedModels(registry, settings, getModelMatchPreferences(settings));
}

/**
 * Price used to rank vision fallbacks. Only declared free/included rows and
 * otherwise known-zero cards rank as 0. Absent, unknown, or variable rate
 * cards rank last so a known-priced model stays preferred.
 */
export function visionFallbackPrice(model: Model<Api>): number {
	const status = getModelPricingStatus(model);
	if (status === "free" || status === "included") return 0;
	if (status === "unknown" || status === "variable") return Number.POSITIVE_INFINITY;
	const cost = getEffectiveTokenCost(model.cost);
	return cost.input + cost.output;
}

/** Cheapest vision-capable model in `models`, or the first vision model if none are priced. */
export function selectCheapestVisionModel(models: readonly Model<Api>[]): Model<Api> | undefined {
	let cheapest: Model<Api> | undefined;
	let cheapestPrice = Number.POSITIVE_INFINITY;
	let firstImageModel: Model<Api> | undefined;
	for (const model of models) {
		if (!sendsImageInputOnWire(model)) continue;
		firstImageModel ??= model;
		const price = visionFallbackPrice(model);
		if (price < cheapestPrice) {
			cheapest = model;
			cheapestPrice = price;
		}
	}
	return cheapest ?? firstImageModel;
}
