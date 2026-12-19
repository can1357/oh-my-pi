import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

/** Smallest output cap a fitted request will ask for. */
export const MIN_FITTED_OUTPUT_TOKENS = 1024;

/**
 * Absolute headway subtracted from the remaining room when fitting an output
 * cap to the context window (unless {@link outputFitHeadway} resolves a
 * provider-specific reserve). Covers per-request framing no message count
 * sees: the generation prompt, the anchoring turn's end marker, reasoning
 * wrappers. The {@link MIN_FITTED_OUTPUT_TOKENS} floor still applies.
 * Measured against a 262,144-token host: fitted caps landed +11 to +42 tokens
 * over and were rejected with 400s.
 */
export const OUTPUT_FIT_HEADWAY_TOKENS = 64;

/**
 * Whether the host truncates generation at the context window rather than
 * rejecting prompt + output cap overflow; the output fitter skips these models.
 */
export function stopsOutputAtContextWindow(model: Model): boolean {
	return resolveCatalogPolicy(model).stopsOutputAtContextWindow === true;
}

/** Provider-specific fitting reserve for hosts whose usable window can be smaller than advertised. */
export function outputFitHeadway(model: Model): number | undefined {
	const headway = resolveCatalogPolicy(model).outputFitHeadway;
	return typeof headway === "number" && headway > 0 ? headway : undefined;
}

/** Whether discovery and transport policy allow preserving a caller's output cap. */
export function supportsOutputTokenLimit(model: Model): boolean {
	const policy = resolveCatalogPolicy(model);
	return (
		model.omitMaxOutputTokens !== true &&
		policy.omitMaxOutputTokens !== true &&
		policy.preservesMaxOutputTokens !== false
	);
}
