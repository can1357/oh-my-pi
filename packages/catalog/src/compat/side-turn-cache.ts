import type { CatalogPolicyInputs } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

/**
 * When a forked `:side:` turn on a model shares the live conversation's prompt cache:
 * - `"always"` (default): both mid-turn and turn-end forks read the parent's warm cache.
 * - `"turn-end"`: only forks taken after a completed turn read the parent's cache; mid-turn forks go cold.
 * - `"never"`: every forked `:side:` session misses the parent's prompt cache.
 */
export type SideTurnCache = "always" | "turn-end" | "never";

/** Resolve `side-turn-cache` for {@link model}; unassigned defaults to `"always"`. */
export function resolveSideTurnCache(model: CatalogPolicyInputs): SideTurnCache {
	const value = resolveCatalogPolicy(model).sideTurnCache;
	return value === "turn-end" || value === "never" ? value : "always";
}

/** Whether automatic mid-turn `:side:` forks (`title-fork`, completion probes, mid-turn handoff) share prompt cache. */
export function canCacheMidTurnSideTurn(model: CatalogPolicyInputs): boolean {
	return resolveSideTurnCache(model) === "always";
}

/** Whether automatic turn-end `:side:` forks (predictions, idle recaps, idle-timer handoff) share prompt cache. */
export function canCacheTurnEndSideTurn(model: CatalogPolicyInputs): boolean {
	return resolveSideTurnCache(model) !== "never";
}
