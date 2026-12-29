/**
 * Thinking metadata: runtime field-read helpers.
 *
 * Derivation lives in the compat engine (`compat/resolve`) and runs exactly
 * once per model — from `buildModel` for dynamic specs and from the catalog
 * generator for bundled entries. Everything here reads baked fields only: no
 * id parsing, no host matching, no compat detection per request.
 */
import { Effort, STANDARD_EFFORTS, type StandardEffort } from "./effort";
import type { Api, Model, ModelSpec, ThinkingConfig } from "./types";

/** Default positive Google thinking budgets, shared by request sizing and unknown-model probes. */
export const GOOGLE_THINKING_BUDGETS: Readonly<Record<StandardEffort, number>> = {
	minimal: 1024,
	low: 4096,
	medium: 8192,
	high: 16384,
	xhigh: 24575,
	max: 32768,
};

/**
 * Runtime helpers read baked metadata only, so they accept both pre-build
 * specs and built models.
 */
type ApiModel<TApi extends Api = Api> = ModelSpec<TApi> | Model<TApi>;

/**
 * Returns the supported thinking efforts declared on the model metadata.
 * Empty for non-reasoning models and for reasoning models without a
 * controllable effort surface (`thinking: undefined`).
 */
export function getSupportedEfforts<TApi extends Api>(model: ApiModel<TApi>): readonly Effort[] {
	if (!model.reasoning) {
		return [];
	}
	return model.thinking?.efforts ?? [];
}

function isDepth(effort: Effort): effort is StandardEffort {
	return effort !== Effort.Persistent;
}

/** Ordered reasoning depths for automatic selection, excluding opt-in modes. */
export function getSupportedStandardEfforts<TApi extends Api>(model: ApiModel<TApi>): readonly StandardEffort[] {
	const efforts = getSupportedEfforts(model);
	return efforts.every(isDepth) ? efforts : efforts.filter(isDepth);
}

/**
 * Neutral view of a model whose thinking ladder is unverified: `reasoning: false`
 * and no ladder. Requests without an effort use this view so
 * no reasoning or disable fields reach an upstream that may reject them.
 */
export function withoutUnverifiedThinking<T extends { reasoning?: boolean; thinking?: ThinkingConfig }>(model: T): T {
	if (!model.thinking?.unverified) return model;
	const { thinking: _derived, ...rest } = model;
	return { ...rest, reasoning: false } as T;
}

/**
 * Clamps a requested thinking level against explicit model metadata.
 *
 * An unserved level first follows `thinking.effortMap` when the map sends it to
 * a served tier that reaches the wire unchanged (a gateway answering `medium`
 * as `high`); otherwise it climbs down to the nearest lower tier.
 *
 * Persistent is not a depth: when unavailable, use only a declared model
 * default. Non-reasoning models always resolve to `undefined`.
 */
export function clampThinkingLevelForModel<TApi extends Api>(
	model: ApiModel<TApi> | undefined,
	requested: Effort | undefined,
): Effort | undefined {
	if (!model) {
		return requested;
	}
	if (!model.reasoning || requested === undefined) {
		return undefined;
	}

	const served = resolveServedEffortForModel(model, requested);
	if (served !== undefined) return served;

	if (requested === Effort.Persistent) {
		const levels = getSupportedEfforts(model);
		const fallback = model.thinking?.defaultLevel;
		return fallback !== undefined && levels.includes(fallback) ? fallback : undefined;
	}

	return resolveEffortCeilingForModel(model, requested) ?? minimumSupportedEffort(model);
}

/**
 * Returns the served effort `requested` maps to: itself when the model serves
 * it, or its explicit effort alias when `requested` is unserved and the alias
 * targets a served tier. Unlike {@link clampThinkingLevelForModel}, unsupported
 * levels return undefined instead of stepping down or rounding to the floor.
 */
export function resolveServedEffortForModel<TApi extends Api>(
	model: ApiModel<TApi> | undefined,
	requested: Effort | undefined,
): Effort | undefined {
	if (!model?.reasoning || requested === undefined) return undefined;
	const levels = getSupportedEfforts(model);
	if (levels.includes(requested)) return requested;
	if (requested === Effort.Persistent) return undefined;
	const effortMap = model.thinking?.effortMap;
	const aliased = effortMap?.[requested] as Effort | undefined;
	if (
		aliased !== undefined &&
		aliased !== Effort.Persistent &&
		levels.includes(aliased) &&
		(effortMap![aliased] ?? aliased) === aliased
	) {
		return aliased;
	}
	return undefined;
}

/**
 * Maps an effort ceiling onto `model`'s supported ladder for clamping bounds.
 * A served ceiling stays; an unserved ceiling follows an explicit effort alias
 * to its served tier (even when that tier sits above it canonically), otherwise
 * it steps down to the highest supported tier at or below it. A Persistent
 * ceiling allows the model's highest standard tier when Persistent is not
 * served. Unlike {@link clampThinkingLevelForModel}, absence of any qualifying
 * tier returns undefined instead of rounding up to the model's floor, so a
 * ceiling below the floor stays unhonorable.
 */
export function resolveEffortCeilingForModel<TApi extends Api>(
	model: ApiModel<TApi>,
	ceiling: Effort,
): Effort | undefined {
	if (!model.reasoning) return undefined;
	const levels = getSupportedEfforts(model);
	if (levels.length === 0) return undefined;
	if (levels.includes(ceiling)) return ceiling;
	if (ceiling === Effort.Persistent) return levels.findLast(level => level !== Effort.Persistent);
	const aliased = resolveServedEffortForModel(model, ceiling);
	if (aliased !== undefined) return aliased;
	const ceilingIndex = STANDARD_EFFORTS.indexOf(ceiling);
	if (ceilingIndex === -1) return undefined;
	let resolved: Effort | undefined;
	for (const effort of levels) {
		if (effort === Effort.Persistent || STANDARD_EFFORTS.indexOf(effort) > ceilingIndex) break;
		resolved = effort;
	}
	return resolved;
}

export function requireSupportedEffort<TApi extends Api>(model: ApiModel<TApi>, effort: Effort): Effort {
	if (!model.reasoning) {
		throw new Error(`Model ${model.provider}/${model.id} does not support thinking`);
	}
	const levels = getSupportedEfforts(model);
	if (!levels.includes(effort)) {
		throw new Error(
			`Thinking effort ${effort} is not supported by ${model.provider}/${model.id}. Supported efforts: ${levels.join(", ")}`,
		);
	}
	return effort;
}

/** Maps a normalized thinking effort to Google's `thinkingLevel` values.
 * When a collapsed family routes `minimal` onto the same wire id as `low`,
 * emit `LOW`: such `-low` SKUs reject `MINIMAL`. `xhigh` reaches here only
 * for ladders that expose it (Gemini 4 Hydrogen); the Gemini API documents it as lowercase
 * `xhigh`, which the SDK enum does not mirror yet.
 * https://ai.google.dev/gemini-api/docs/generate-content/thinking#thinking-levels
 */
export function mapEffortToGoogleThinkingLevel<TApi extends Api>(
	effort: Effort,
	model?: ApiModel<TApi>,
): "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "xhigh" {
	if (effort === Effort.Minimal) {
		const routing = model?.thinking?.effortRouting;
		if (routing?.[Effort.Minimal] && routing[Effort.Minimal] === routing[Effort.Low]) {
			return "LOW";
		}
		return "MINIMAL";
	}
	switch (effort) {
		case Effort.Low:
			return "LOW";
		case Effort.Medium:
			return "MEDIUM";
		case Effort.High:
		case Effort.Max:
			return "HIGH";
		case Effort.XHigh:
			return "xhigh";
		case Effort.Persistent:
			throw new Error("Google thinking levels do not support persistent mode");
	}
}

/**
 * Maps a normalized thinking effort to Anthropic adaptive effort values via
 * the model's baked `thinking.effortMap` (identity for unmapped efforts).
 *
 * The Anthropic adaptive wire vocabulary has no `minimal` tier (valid values:
 * `low`, `medium`, `high`, `xhigh`, `max`); a model ladder that exposes
 * `minimal` — custom `anthropic-messages` providers do, unlike the built-in
 * Claude ladders — would otherwise serialize `output_config.effort: "minimal"`
 * and 400 (`level "minimal" not supported`). Clamp it to the lowest real tier,
 * mirroring {@link mapEffortToGoogleThinkingLevel}'s `minimal` handling.
 */
export function mapEffortToAnthropicAdaptiveEffort<TApi extends Api>(
	model: ApiModel<TApi>,
	effort: Effort,
): "low" | "medium" | "high" | "xhigh" | "max" | "adaptive" {
	const supported = requireSupportedEffort(model, effort);
	const mapped = model.thinking?.effortMap?.[supported] ?? supported;
	if (mapped === Effort.Minimal) return "low";
	return mapped as "low" | "medium" | "high" | "xhigh" | "max" | "adaptive";
}

/**
 * Resolves the upstream wire model id for a request at the given effort
 * (`undefined` = thinking off). Collapsed effort-tier variants route through
 * `thinking.effortRouting`; everything else falls back to
 * `requestModelId ?? id`.
 */
export function resolveWireModelId<TApi extends Api>(model: ApiModel<TApi>, effort: Effort | undefined): string {
	return model.thinking?.effortRouting?.[effort ?? "off"] ?? model.requestModelId ?? model.id;
}

/**
 * Lowest supported effort in canonical order — the clamp target for
 * thinking-off requests on `thinking.requiresEffort` models.
 */
export function minimumSupportedEffort<TApi extends Api>(model: ApiModel<TApi>): Effort | undefined {
	const efforts = model.thinking?.efforts;
	if (!efforts || efforts.length === 0) return undefined;
	for (const effort of STANDARD_EFFORTS) {
		if (efforts.includes(effort)) return effort;
	}
	return undefined;
}

/**
 * Clamp target for effort-less requests on `thinking.requiresEffort` models:
 * the effort whose wire route equals the model's default wire id
 * (`requestModelId`), so a collapsed row clamps to the tier it already
 * advertises as its default rather than the numerically lowest supported tier
 * (e.g. Cursor Grok 4.5/4.6 default to `medium`, the only tier the Start plan
 * serves). Falls back to {@link minimumSupportedEffort} when no route matches
 * the default id — families whose default already is the minimum, or that
 * expose no routing, are unaffected.
 */
export function defaultSupportedEffort<TApi extends Api>(model: ApiModel<TApi>): Effort | undefined {
	const routing = model.thinking?.effortRouting;
	const defaultWireId = model.requestModelId;
	if (routing !== undefined && defaultWireId !== undefined) {
		const efforts = model.thinking?.efforts;
		for (const effort of STANDARD_EFFORTS) {
			if (efforts?.includes(effort) && routing[effort] === defaultWireId) return effort;
		}
	}
	return minimumSupportedEffort(model);
}
