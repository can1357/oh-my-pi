import { isProviderCatalogEndpointUrl } from "../compat/catalog-endpoint";
import { seedModels } from "../compat/providers";
import { getBundledModel, getBundledModels, isGeneratedProvider } from "../models";
import { toModelSpec } from "../provider-models/bundled-references";
import { getDefaultModelDiscoveryBaseUrl } from "../provider-models/cache-provider-id";
import type { Api, ModelSpec, ThinkingConfig } from "../types";

type EffortRouting = NonNullable<ThinkingConfig["effortRouting"]>;

/** Whether a generated provider's bundled catalog names its models under its own prefix. */
const ownPrefixedCatalogs = new Map<string, boolean>();

/**
 * The id `listedId` names in `provider`'s own catalog: without the provider's own prefix
 * (`openai/gpt-4o-mini`, as a proxy in front of the provider lists it, names `gpt-4o-mini`),
 * else `listedId` itself. A provider whose catalog ids carry its name (`groq/compound`) lists
 * them that way on purpose, so they keep it. Only the checks that admit a listing and classify
 * its kind read this id: the listing is still its own row, named and sent by the id the endpoint
 * listed, and it borrows no catalog row by its local id.
 */
export function providerLocalId(provider: string, listedId: string): string {
	const prefix = `${provider}/`;
	if (!listedId.startsWith(prefix) || listedId.length === prefix.length || !isGeneratedProvider(provider)) {
		return listedId;
	}
	let ownPrefixed = ownPrefixedCatalogs.get(provider);
	if (ownPrefixed === undefined) {
		ownPrefixed = getBundledModels(provider).some(model => model.id.startsWith(prefix));
		ownPrefixedCatalogs.set(provider, ownPrefixed);
	}
	return ownPrefixed ? listedId : listedId.slice(prefix.length);
}

/** These managers use seedsServedAt to reconcile authored seeds with their endpoint's listing. */
const listedSeedProviders: Record<string, true> = {
	openai: true,
	commandcode: true,
	"opencode-zen": true,
	"opencode-go": true,
};

/** Whether `baseUrl` is an endpoint redirected away from the provider's own. */
function isRedirected(provider: string, baseUrl: string | undefined): baseUrl is string {
	return baseUrl !== undefined && !isProviderCatalogEndpointUrl(provider, baseUrl);
}

function seedIds(provider: string, keep: (seed: ModelSpec<Api>) => boolean): ReadonlySet<string> {
	const ids = new Set<string>();
	for (const seed of seedModels(provider)) if (keep(seed)) ids.add(seed.id);
	return ids;
}

/**
 * Whether a redirect of `provider` sends `seed` to the endpoint. An override scoped to `apis`
 * sends only those APIs there. A seed authored outside the root of the provider's own gateway
 * (OpenCode Go's free Jev, on the Console's System One endpoint) is hosted apart from it, so a
 * redirect leaves it at its authored root, which serves it listed or not.
 */
function servedAtEndpoint(provider: string, seed: ModelSpec<Api>, apis: readonly Api[] | undefined): boolean {
	if (apis !== undefined && !apis.includes(seed.api)) return false;
	const gateway = getDefaultModelDiscoveryBaseUrl(provider)?.replace(/\/+$/, "").replace(/\/v1$/, "");
	const root = seed.baseUrl.replace(/\/+$/, "");
	return gateway === undefined || root === gateway || root.startsWith(`${gateway}/`);
}

/**
 * The seeds a redirect of `provider` sends to `baseUrl`, an endpoint redirected away from the
 * provider's own ({@link servedAtEndpoint}); undefined at the provider's own endpoint, or when
 * no seed goes there. It tells the OpenAI mapper which bundled seeds this endpoint serves:
 * `openaiModelManagerOptions` (`provider-models/openai-compat.ts`) computes it, and its discovery
 * leaves those ids out of `known`, so that {@link seedsServedAt} can map a seed the proxy hosts to
 * its listed target. It is not a gate: nothing uses it to decide what a provider offers before a
 * list lands, and until then the bundled rows are offered.
 */
export function seedsSentToEndpoint(
	provider: string,
	baseUrl: string | undefined,
	apis: readonly Api[] | undefined,
): ReadonlySet<string> | undefined {
	if (listedSeedProviders[provider] !== true || !isRedirected(provider, baseUrl)) return undefined;
	const ids = seedIds(provider, seed => servedAtEndpoint(provider, seed, apis));
	return ids.size ? ids : undefined;
}

/**
 * The seeds an override scoped to `apis` leaves at their authored vendor root while discovery
 * reads `baseUrl`, an endpoint redirected away from the provider's own. The vendor serves them as
 * authored, so a row that endpoint lists under one of their ids neither hosts one nor renames its
 * wire id, and a cached row for one of them gives way to its bundled row (the model manager's
 * `vendorRootSeedIds`).
 */
export function vendorSeedIds(
	provider: string,
	baseUrl: string | undefined,
	apis: readonly Api[] | undefined,
): ReadonlySet<string> | undefined {
	if (apis === undefined || listedSeedProviders[provider] !== true || !isRedirected(provider, baseUrl)) {
		return undefined;
	}
	const ids = seedIds(provider, seed => !apis.includes(seed.api));
	return ids.size ? ids : undefined;
}

/** Where a provider's discovery reads its listing, and where its requests go. */
export interface SeedEndpoint {
	/** The endpoint discovery reads; undefined or the provider's own when it is not redirected. */
	baseUrl: string | undefined;
	/** The request root of a seed whose requests go to the endpoint; undefined keeps its authored root. */
	root: string | undefined;
	/** The APIs an override scoped to them sends to the endpoint; undefined sends every API. */
	apis: readonly Api[] | undefined;
}

/**
 * The authored seed rows a provider's discovery appends after its listing, as served at
 * `endpoint`. A seed the redirect leaves at its authored root ({@link servedAtEndpoint}) is
 * served as authored. Every other seed moves to the endpoint's root. At the provider's own
 * endpoint it is served, listed or not. An endpoint redirected away from it (a proxy) serves it
 * only when that endpoint lists its wire id (its own id, or an alias's target): as it is, or
 * under the provider's own prefix (`openai/gpt-6-luna` for `gpt-6-luna`), the exact listing
 * first. The seed is then sent under the id the endpoint listed for it.
 */
export function seedsServedAt<TApi extends Api>(
	provider: string,
	endpoint: SeedEndpoint,
	seeds: readonly ModelSpec<TApi>[],
	discovered: readonly ModelSpec<TApi>[],
): ModelSpec<TApi>[] {
	const { root, apis } = endpoint;
	const redirected = isRedirected(provider, endpoint.baseUrl);
	const wireIds = redirected ? new Map(discovered.map(row => [row.id, row.requestModelId ?? row.id])) : undefined;
	// A row listed under the provider's own prefix, by the local id it names.
	const prefixedWireIds = new Map<string, string>();
	if (redirected) {
		for (const row of discovered) {
			const localId = providerLocalId(provider, row.id);
			if (localId !== row.id) prefixedWireIds.set(localId, row.requestModelId ?? row.id);
		}
	}
	return seeds.flatMap(seed => {
		if (!servedAtEndpoint(provider, seed, apis)) return [seed];
		const rooted = root === undefined ? seed : { ...seed, baseUrl: root };
		if (!wireIds) return [rooted];
		const target = seed.requestModelId ?? seed.id;
		const wireId = wireIds.get(target) ?? prefixedWireIds.get(target);
		if (wireId === undefined) return [];
		return [wireId === target ? rooted : { ...rooted, requestModelId: wireId }];
	});
}

/**
 * A listing's own name: a string with something other than whitespace in it, else none.
 * Every mapper reads a listing name through this, so an empty or blank name is no name.
 */
export function listingName(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * The rows a provider's discovery reads, one listing at a time. Every fetcher
 * maps its listings through {@link ListingRoster.add}. A listing is its own row,
 * named by the id the endpoint listed: one under the provider's own prefix
 * (`openai/gpt-4o-mini`) is a row apart from the bare listing (`gpt-4o-mini`).
 * {@link ListingRoster.rows} then sends each row only under ids the endpoint listed.
 */
export class ListingRoster<TApi extends Api> {
	readonly #rows = new Map<string, ModelSpec<TApi>>();
	/** The id the endpoint listed for each kept row. */
	readonly #rowListings = new Map<string, string>();
	/** Every id the endpoint listed, as it listed it. */
	readonly #listed = new Set<string>();

	/**
	 * `keep` picks which of two listings mapped to one row id stays: the last (the default) or
	 * the first. `roster`: the endpoint's list is the provider's roster
	 * (`ModelManagerConfig.redirected`), so an alias it lists without its target is offered and
	 * keeps its authored target, which a gateway can serve without listing it. `endpoint`: the
	 * base URL the listing came from; undefined is the provider's own.
	 */
	constructor(
		readonly provider: string,
		readonly keep: "first" | "last" = "last",
		readonly roster = false,
		readonly endpoint?: string,
	) {}

	/** Maps one listing by the id the endpoint listed it under (`listedId`), which names its row. */
	add(listedId: string, map: (listedId: string) => ModelSpec<TApi> | null | undefined): void {
		this.#listed.add(listedId);
		const row = map(listedId);
		if (!row || typeof row.id !== "string" || row.id.length === 0) return;
		if (this.keep === "first" && this.#rows.has(row.id)) return;
		this.#rows.set(row.id, row);
		this.#rowListings.set(row.id, listedId);
	}

	/**
	 * The rows kept, each sent under the id its listing named it by. At an endpoint redirected
	 * away from the provider's own (`endpoint`), each row is also sent only under ids that
	 * endpoint listed, exactly as it listed them: every other wire id a row carries, its routed
	 * effort variants and an authored alias's target (`gpt-5.6-sol-pro` sends `gpt-5.6-sol`), goes
	 * out only when the endpoint lists that id. An effort routed to an id the endpoint does not
	 * list is not offered, since nothing listed serves it; a row left with no effort does not
	 * reason. A route for `off` to an unlisted id is dropped, so thinking off is sent under the
	 * row's own wire id. An alias whose target the endpoint does not list is not offered, except
	 * on a roster endpoint, where it keeps its authored target: a gateway can serve a target it
	 * does not list. The provider's own endpoint serves the wire ids its catalog and references
	 * name, listed or not.
	 */
	rows(): ModelSpec<TApi>[] {
		const rows: ModelSpec<TApi>[] = [];
		for (const row of this.#rows.values()) {
			const sent = this.#sentAsListed(row);
			if (sent) rows.push(sent);
		}
		return rows;
	}

	/** `wireId` when the endpoint listed it, the row's own listing for its own id; undefined when it is unlisted. */
	#listedWireId(wireId: string, row: ModelSpec<TApi>): string | undefined {
		if (wireId === row.id) return this.#rowListings.get(row.id);
		return this.#listed.has(wireId) ? wireId : undefined;
	}

	/** `routing` with each wire id the endpoint listed kept and unlisted ones dropped; `routing` itself when nothing changes. */
	#listedRouting(routing: EffortRouting, row: ModelSpec<TApi>): EffortRouting | undefined {
		const routes = Object.entries(routing);
		const listed = routes.flatMap(([effort, wireId]) => {
			const listedId = wireId === undefined ? undefined : this.#listedWireId(wireId, row);
			return listedId === undefined ? [] : [[effort, listedId] as const];
		});
		if (
			listed.length === routes.length &&
			listed.every(([effort, listedId]) => routing[effort as keyof EffortRouting] === listedId)
		) {
			return routing;
		}
		return listed.length > 0 ? (Object.fromEntries(listed) as EffortRouting) : undefined;
	}

	#sentAsListed(row: ModelSpec<TApi>): ModelSpec<TApi> | undefined {
		if (!isRedirected(this.provider, this.endpoint)) return row;
		// The bundled row supplies what the mapper left out and the model manager would
		// otherwise merge in unchecked: an alias's target and the effort routes.
		const bundled = isGeneratedProvider(this.provider) ? getBundledModel<TApi>(this.provider, row.id) : undefined;
		const authoredTarget = "requestModelId" in row ? row.requestModelId : bundled?.requestModelId;
		const aliasTarget = authoredTarget !== undefined && authoredTarget !== row.id ? authoredTarget : undefined;
		const requestModelId =
			aliasTarget === undefined
				? row.requestModelId
				: (this.#listedWireId(aliasTarget, row) ?? (this.roster ? aliasTarget : undefined));
		if (aliasTarget !== undefined && requestModelId === undefined) return undefined;
		const thinking = "thinking" in row ? row.thinking : bundled && toModelSpec(bundled).thinking;
		const routing = thinking?.effortRouting;
		const listedRouting = routing && this.#listedRouting(routing, row);
		const routingChanged = routing !== undefined && listedRouting !== routing;
		if (requestModelId === row.requestModelId && !routingChanged) return row;
		return {
			...row,
			...(requestModelId !== row.requestModelId && { requestModelId }),
			...(thinking && routingChanged && withListedEfforts(thinking, routing, listedRouting)),
		};
	}
}

/**
 * The thinking fields of a row once its effort routes became `listed`: an effort whose
 * route was dropped is no longer offered, and a row left with none does not reason. Such
 * a row carries `effortsUnlisted`, so the model manager neither regrows a dial for it nor
 * takes the catalog's reasoning back, while a configured capability can still replace it.
 */
function withListedEfforts(
	thinking: ThinkingConfig,
	routing: EffortRouting,
	listed: EffortRouting | undefined,
): Partial<Pick<ModelSpec, "reasoning" | "thinking" | "effortsUnlisted">> {
	const dropped = new Set(
		Object.keys(routing).filter(effort => listed?.[effort as keyof EffortRouting] === undefined),
	);
	const efforts = thinking.efforts.filter(effort => !dropped.has(effort));
	if (efforts.length === 0) return { reasoning: false, thinking: undefined, effortsUnlisted: true };
	const { defaultLevel, ...rest } = thinking;
	return {
		thinking: {
			...rest,
			efforts,
			effortRouting: listed,
			...(defaultLevel !== undefined && !dropped.has(defaultLevel) && { defaultLevel }),
		},
	};
}
