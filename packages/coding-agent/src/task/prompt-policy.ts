import type { Model } from "@oh-my-pi/pi-ai";
import { DELEGATION_BIASES } from "@oh-my-pi/pi-catalog/compat/axes";
import { type DelegationBias, resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { type GeneratedProvider, getBundledModelSlice } from "@oh-my-pi/pi-catalog/models";
import type { ToolSession } from "..";
import { resolveConfiguredModelPatterns, resolveExactModelSelector } from "../config/model-resolver";
import { cfgModelRoles } from "../config/model-settings";
import type { Settings } from "../config/settings";

/**
 * Ceiling when the configured `smol` role names the active model: scouts and
 * other `@smol` subagents would rerun the session's own model from a cold cache.
 * Keeps fan-out for genuinely parallel slices, drops reflexive scouts.
 */
const SAME_MODEL_SUBAGENT_BIAS: DelegationBias = "restrained";

/** Last answer per active model, valid while the `modelRoles` value keeps its identity. */
const smolProbeCache = new WeakMap<Model, { modelRoles: unknown; distinct: boolean }>();

/**
 * Whether dispatch would resolve `selector` to `model` itself: the matcher's
 * exact phases (aliases, retired effort-tier ids and wire routes included,
 * plus a `:<level>` thinking selector) against `model` and its provider's
 * bundled catalog, where a literal id beats an alias. A substring or fuzzy
 * match never counts: dispatch resolves those against every available model
 * and can pick another (`gpt-4o` while `gpt-4o-mini` is active).
 */
function namesModel(selector: string, model: Model): boolean {
	const pool = [model];
	for (const row of getBundledModelSlice(model.provider as GeneratedProvider)) {
		if (row.id !== model.id) pool.push(row);
	}
	return resolveExactModelSelector(selector, pool) === model;
}

/**
 * Whether the `smol` role is unset or names a model other than `model`, from settings and the
 * bundled catalog alone: tool descriptions read this on every render and the
 * session computes it at startup, so it must not compose the session's model
 * registry (catalog and auth I/O) or touch its caches.
 */
function hasDistinctSmolModel(model: Model, settings: Settings): boolean {
	const modelRoles = cfgModelRoles.get(settings);
	const cached = smolProbeCache.get(model);
	if (cached?.modelRoles === modelRoles) return cached.distinct;
	// Unset, `smol` falls back to `default` or a built-in list chosen by availability, which
	// may pick a cheaper model: only a configured role that names `model` itself restrains.
	// The role's first concrete pattern counts, after alias expansion (`@default`, nested roles);
	// a pattern naming another model, or resolving only fuzzily, keeps the catalog bias.
	const pattern = settings.getModelRole("smol")?.trim()
		? resolveConfiguredModelPatterns("@smol", settings)[0]
		: undefined;
	const distinct = pattern === undefined || !namesModel(pattern, model);
	smolProbeCache.set(model, { modelRoles, distinct });
	return distinct;
}

/**
 * Delegation bias the prompts render for `model` in a session: the catalog
 * bias, clamped down to {@link SAME_MODEL_SUBAGENT_BIAS} when a configured
 * `smol` role names `model` itself. Never more eager than the catalog.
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
