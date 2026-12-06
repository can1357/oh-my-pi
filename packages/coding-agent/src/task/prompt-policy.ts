import type { Model } from "@oh-my-pi/pi-ai";
import { DELEGATION_BIASES } from "@oh-my-pi/pi-catalog/compat/axes";
import { type DelegationBias, resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import type { ToolSession } from "..";
import { resolveConfiguredModelPatterns, resolveModelRoleValue } from "../config/model-resolver";
import { cfgModelRoles } from "../config/model-settings";
import type { Settings } from "../config/settings";

/**
 * Ceiling when the session has no distinct `smol` model: scouts and other
 * `@smol` subagents would rerun the session's own model from a cold cache.
 * Keeps fan-out for genuinely parallel slices, drops reflexive scouts.
 */
const SAME_MODEL_SUBAGENT_BIAS: DelegationBias = "restrained";

/** Last answer per active model, valid while the `modelRoles` value keeps its identity. */
const smolProbeCache = new WeakMap<Model, { modelRoles: unknown; distinct: boolean }>();

/**
 * Whether `smol` names a model other than `model`, from settings alone: tool
 * descriptions read this on every render and the session computes it at
 * startup, so it must not compose the model catalog or touch its caches.
 */
function hasDistinctSmolModel(model: Model, settings: Settings): boolean {
	const modelRoles = cfgModelRoles.get(settings);
	const cached = smolProbeCache.get(model);
	if (cached?.modelRoles === modelRoles) return cached.distinct;
	let distinct = false;
	// Unset, `smol` inherits `default` or a built-in list chosen by availability:
	// no fast model of its own.
	if (settings.getModelRole("smol")?.trim()) {
		// The role's first concrete pattern, after alias expansion (`@default`, nested roles).
		const pattern = resolveConfiguredModelPatterns("@smol", settings)[0];
		// It names another model unless it matches the active one. An unmatched
		// pattern may name an unavailable model, but that is not known without the
		// catalog, so the catalog bias stands.
		distinct = pattern !== undefined && resolveModelRoleValue(pattern, [model]).model === undefined;
	}
	smolProbeCache.set(model, { modelRoles, distinct });
	return distinct;
}

/**
 * Delegation bias the prompts render for `model` in a session: the catalog
 * bias, clamped down to {@link SAME_MODEL_SUBAGENT_BIAS} when the `smol` role
 * is unset or names `model` itself. Never more eager than the catalog.
 */
export function effectiveDelegationBias(model: Model, settings: Settings): DelegationBias {
	const bias = resolveDelegationBias(model);
	if (DELEGATION_BIASES.indexOf(bias) >= DELEGATION_BIASES.indexOf(SAME_MODEL_SUBAGENT_BIAS)) return bias;
	return hasDistinctSmolModel(model, settings) ? bias : SAME_MODEL_SUBAGENT_BIAS;
}

/**
 * Delegation bias of the session's active model (see {@link effectiveDelegationBias}),
 * for tool descriptions that nudge toward subagents; `balanced` before a model is bound.
 */
export function sessionDelegationBias(session: ToolSession): DelegationBias {
	const model = session.getActiveModel?.();
	return model ? effectiveDelegationBias(model, session.settings) : "balanced";
}
