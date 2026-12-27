import type { Api, CatalogPolicyInputs, ModelSpec } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

/**
 * When a forked `:side:` turn on a model shares the live conversation's prompt cache:
 * - `"always"` (default): both mid-turn and turn-end forks read the parent's warm cache.
 * - `"turn-end"`: only forks taken after a completed turn read the parent's cache; mid-turn forks go cold.
 * - `"never"`: every forked `:side:` session misses the parent's prompt cache.
 */
export type SideTurnCache = "always" | "turn-end" | "never";

/** Session a blocking threshold handoff between turns runs on: its own `:side:` fork (default) or the conversation's own. */
export type HandoffSession = "fork" | "live";

type SideTurnCacheInputs = CatalogPolicyInputs & Pick<ModelSpec<Api>, "sideTurnCache">;
type HandoffSessionInputs = CatalogPolicyInputs & Pick<ModelSpec<Api>, "handoffSession">;

function isSideTurnCache(value: unknown): value is SideTurnCache {
	return value === "always" || value === "turn-end" || value === "never";
}

/** The value the model row carries, else the one a rule assigns; undefined when neither does. */
export function assignedSideTurnCache(model: SideTurnCacheInputs): SideTurnCache | undefined {
	if (isSideTurnCache(model.sideTurnCache)) return model.sideTurnCache;
	const value = resolveCatalogPolicy(model).sideTurnCache;
	return isSideTurnCache(value) ? value : undefined;
}

/** Resolve `side-turn-cache` for {@link model}; unassigned defaults to `"always"`. */
export function resolveSideTurnCache(model: SideTurnCacheInputs): SideTurnCache {
	return assignedSideTurnCache(model) ?? "always";
}

/** Whether automatic mid-turn `:side:` forks (`title-fork`, completion probes, mid-turn handoff) share prompt cache. */
export function canCacheMidTurnSideTurn(model: SideTurnCacheInputs): boolean {
	return resolveSideTurnCache(model) === "always";
}

/** Whether automatic turn-end `:side:` forks (predictions, idle recaps, idle-timer handoff) share prompt cache. */
export function canCacheTurnEndSideTurn(model: SideTurnCacheInputs): boolean {
	return resolveSideTurnCache(model) !== "never";
}

/** The `handoff-session` the model row carries, else the one a rule assigns; undefined when neither does. */
export function assignedHandoffSession(model: HandoffSessionInputs): HandoffSession | undefined {
	const value = model.handoffSession ?? resolveCatalogPolicy(model).handoffSession;
	return value === "fork" || value === "live" ? value : undefined;
}

/** Whether a blocking threshold handoff between turns reads the warm prefix: on the live session, or from a fork that shares it. */
export function canCacheTurnEndHandoff(model: SideTurnCacheInputs & HandoffSessionInputs): boolean {
	return assignedHandoffSession(model) === "live" || canCacheTurnEndSideTurn(model);
}
