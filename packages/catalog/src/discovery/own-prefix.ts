import { getBundledModel, getBundledModels, isGeneratedProvider } from "../models";
import { toModelSpec } from "../provider-models/bundled-references";
import type { Api, ModelSpec } from "../types";
import { prefixedEffortRouting } from "./listed-wire-id";

/** Whether a generated provider's bundled catalog names its models under its own prefix. */
const ownPrefixedCatalogs = new Map<string, boolean>();

/**
 * The id a listing under a generated provider's own prefix
 * (`anthropic/claude-opus-5-5`, as a proxy in front of the provider lists it)
 * names without that prefix, or undefined. Discovery maps such a listing as it
 * maps the bare one, so it is the same model. A provider whose catalog ids carry
 * its name (`groq/compound`) lists them that way on purpose.
 */
export function bareListingId(provider: string, listedId: string): string | undefined {
	const prefix = `${provider}/`;
	if (!listedId.startsWith(prefix) || listedId.length === prefix.length || !isGeneratedProvider(provider)) {
		return undefined;
	}
	let ownPrefixed = ownPrefixedCatalogs.get(provider);
	if (ownPrefixed === undefined) {
		ownPrefixed = getBundledModels(provider).some(model => model.id.startsWith(prefix));
		ownPrefixedCatalogs.set(provider, ownPrefixed);
	}
	return ownPrefixed ? undefined : listedId.slice(prefix.length);
}

/**
 * A row mapped from its bare listing, sent under the id the listing gave. Its
 * routed effort variants are the provider's models too, listed under the same
 * prefix; a row without thinking metadata takes the bundled routing the model
 * manager would otherwise merge in under the bare ids.
 */
function asListedUnderPrefix<TApi extends Api>(
	provider: string,
	model: ModelSpec<TApi>,
	listedId: string,
): ModelSpec<TApi> {
	const bundled = isGeneratedProvider(provider) ? getBundledModel<TApi>(provider, model.id) : undefined;
	const thinking = "thinking" in model ? model.thinking : bundled && toModelSpec(bundled).thinking;
	const routing = thinking?.effortRouting;
	return {
		...model,
		requestModelId: listedId,
		...(thinking &&
			routing && { thinking: { ...thinking, effortRouting: prefixedEffortRouting(routing, `${provider}/`) } }),
	};
}

/**
 * The rows a provider's discovery reads, one listing at a time. Every fetcher
 * maps its listings through {@link ListingRoster.add}, so a listing under the
 * provider's own prefix reaches the mapper under its bare id, as the bare listing
 * does, and a model listed both ways keeps its bare listing in either order.
 */
export class ListingRoster<TApi extends Api> {
	readonly #rows = new Map<string, ModelSpec<TApi>>();
	readonly #prefixed = new Set<string>();

	/** `keep` picks which of two listings of one id stays: the last (the default) or the first. */
	constructor(
		readonly provider: string,
		readonly keep: "first" | "last" = "last",
	) {}

	/** Maps one listing by its bare id (`id`); `listedId` is the id the endpoint listed, for its wire. */
	add(listedId: string, map: (id: string, listedId: string) => ModelSpec<TApi> | null | undefined): void {
		const bareId = bareListingId(this.provider, listedId);
		const mapped = map(bareId ?? listedId, listedId);
		if (!mapped || typeof mapped.id !== "string" || mapped.id.length === 0) return;
		const prefixed = bareId !== undefined;
		const row = prefixed ? asListedUnderPrefix(this.provider, mapped, listedId) : mapped;
		if (this.#rows.has(row.id)) {
			const heldPrefixed = this.#prefixed.has(row.id);
			if (prefixed && !heldPrefixed) return;
			if (this.keep === "first" && prefixed === heldPrefixed) return;
		}
		if (prefixed) this.#prefixed.add(row.id);
		else this.#prefixed.delete(row.id);
		this.#rows.set(row.id, row);
	}

	rows(): ModelSpec<TApi>[] {
		return Array.from(this.#rows.values());
	}
}
