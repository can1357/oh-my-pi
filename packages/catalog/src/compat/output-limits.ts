import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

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
