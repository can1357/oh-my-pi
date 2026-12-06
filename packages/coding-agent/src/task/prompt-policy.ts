import type { Model } from "@oh-my-pi/pi-ai";
import { DELEGATION_BIASES } from "@oh-my-pi/pi-catalog/compat/axes";
import { type DelegationBias, resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ToolSession } from "..";
import { formatModelString, resolveConfiguredModelPatterns } from "../config/model-resolver";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../config/model-selector";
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

/** Whether `selector` is `model`'s `provider/id` or bare id, in any case (the matcher's exact phases ignore case). */
function isModelIdentity(selector: string, model: Model): boolean {
	const lower = selector.toLowerCase();
	return lower === model.id.toLowerCase() || lower === formatModelString(model).toLowerCase();
}

/**
 * Whether `selector` names `model` itself: its exact identity, optionally with
 * a `:<level>` thinking selector. A substring or fuzzy match never counts:
 * dispatch resolves those against every available model and can pick another
 * (`gpt-4o` while `gpt-4o-mini` is active).
 */
function namesModel(selector: string, model: Model): boolean {
	if (isModelIdentity(selector, model)) return true;
	const { base, level } = splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS);
	if (level === undefined || !isModelIdentity(base, model)) return false;
	// Dispatch takes a literal id over a thinking selector: `nanogpt/coding-router:low` is a model of its own.
	return !getBundledModel(model.provider, `${model.id}:${level}`);
}

/**
 * Whether `smol` names a model other than `model`, from settings and the
 * bundled catalog alone: tool descriptions read this on every render and the
 * session computes it at startup, so it must not compose the session's model
 * registry (catalog and auth I/O) or touch its caches.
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
		// Anything but `model` itself counts as distinct: a pattern naming another
		// model may name an unavailable one, and a fuzzy pattern resolves against
		// models only the registry knows, so the catalog bias stands.
		distinct = pattern !== undefined && !namesModel(pattern, model);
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
