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

/** These managers use seedsServedAt to reconcile authored seeds with their endpoint's listing. */
const listedSeedProviders: Record<string, true> = {
	openai: true,
	commandcode: true,
	"opencode-zen": true,
	"opencode-go": true,
};
const seedIdSets = new Map<string, ReadonlySet<string>>();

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
 * Seed rows that only the endpoint (not the bundle or the shared catalog) may offer: at an
 * endpoint redirected away from the provider's own, each seed whose requests go there
 * ({@link servedAtEndpoint}). A seed the redirect leaves at its authored root is served there,
 * listed or not.
 */
export function listedOnlySeedIds(
	provider: string,
	baseUrl: string | undefined,
	apis?: readonly Api[],
): ReadonlySet<string> | undefined {
	if (listedSeedProviders[provider] !== true || !isRedirected(provider, baseUrl)) return undefined;
	// Even an empty subset is recorded in the cache tag: a previous scope may have sent these
	// seeds to the gateway, whereas the current one sends all of them to the vendor.
	if (apis !== undefined && seedModels(provider).length) {
		return seedIds(provider, seed => servedAtEndpoint(provider, seed, apis));
	}
	let ids = seedIdSets.get(provider);
	if (ids === undefined) {
		ids = seedIds(provider, seed => servedAtEndpoint(provider, seed, undefined));
		seedIdSets.set(provider, ids);
	}
	return ids.size === 0 ? undefined : ids;
}

/**
 * The seeds an override scoped to `apis` leaves at their authored vendor root while discovery
 * reads `baseUrl`, an endpoint redirected away from the provider's own. The vendor serves them as
 * authored, so a row that endpoint lists under one of their ids neither hosts one nor renames its
 * wire id.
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
 * only when its wire id (its own id, or an alias's target) is a row discovered from that
 * endpoint's listing, and the seed is sent as that row is: under the provider's prefix when
 * listed that way.
 */
export function seedsServedAt<TApi extends Api>(
	provider: string,
	endpoint: SeedEndpoint,
	seeds: readonly ModelSpec<TApi>[],
	discovered: readonly ModelSpec<TApi>[],
): ModelSpec<TApi>[] {
	const { root, apis } = endpoint;
	const wireIds = isRedirected(provider, endpoint.baseUrl)
		? new Map(discovered.map(row => [row.id, row.requestModelId ?? row.id]))
		: undefined;
	return seeds.flatMap(seed => {
		if (!servedAtEndpoint(provider, seed, apis)) return [seed];
		const rooted = root === undefined ? seed : { ...seed, baseUrl: root };
		if (!wireIds) return [rooted];
		const target = seed.requestModelId ?? seed.id;
		const wireId = wireIds.get(target);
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
 * The name {@link ListingRoster.add} hands a mapper to give a row when nothing else names it.
 * No listing name can be empty ({@link listingName}), so a row comes back with this one only
 * when nothing named it; the roster then names it by its listed id ({@link listingRowName}).
 */
export const UNNAMED_LISTING_NAME = "";

/** The name of a row a mapper returned for `listedId`: the listed id when nothing named it. */
export function listingRowName(name: string, listedId: string): string {
	return name === UNNAMED_LISTING_NAME ? listedId : name;
}

/**
 * The rows a provider's discovery reads, one listing at a time. Every fetcher
 * maps its listings through {@link ListingRoster.add}, so a listing under the
 * provider's own prefix reaches the mapper under its bare id, as the bare listing
 * does, and a model listed both ways keeps its bare listing in either order.
 * {@link ListingRoster.rows} then sends each row only under ids the endpoint listed.
 */
export class ListingRoster<TApi extends Api> {
	readonly #rows = new Map<string, ModelSpec<TApi>>();
	readonly #prefixed = new Set<string>();
	/** The id the endpoint listed for each kept row. */
	readonly #rowListings = new Map<string, string>();
	/** Every id the endpoint listed, by its bare id: as it was listed, bare when it was listed both ways. */
	readonly #listed = new Map<string, string>();

	/**
	 * `keep` picks which of two listings of one id stays: the last (the default) or the first.
	 * `roster`: the endpoint's list is the provider's roster (`ModelManagerConfig.redirected`), so
	 * it serves each id it lists, an alias it lists without its target included. `endpoint`: the
	 * base URL the listing came from; undefined is the provider's own.
	 */
	constructor(
		readonly provider: string,
		readonly keep: "first" | "last" = "last",
		readonly roster = false,
		readonly endpoint?: string,
	) {}

	/**
	 * Maps one listing by its bare id (`id`); `listedId` is the id the endpoint listed, for its wire.
	 * `unnamedName` is what the mapper names a row with when nothing else names it (no name in the
	 * listing, no catalog or models.dev reference the mapper reads): {@link UNNAMED_LISTING_NAME},
	 * for a listing under the provider's prefix whose bare id the provider's catalog does not
	 * bundle; else undefined, and the mapper keeps its own fallback. A row that comes back with
	 * that name takes the listed id as its name and is marked `unnamedListing`, so the model
	 * manager can still name it from models.dev. A bundled one keeps the mapper's fallback, so the
	 * model manager names it from its catalog row.
	 */
	add(
		listedId: string,
		map: (id: string, listedId: string, unnamedName: string | undefined) => ModelSpec<TApi> | null | undefined,
	): void {
		const bareId = bareListingId(this.provider, listedId);
		if (bareId === undefined || !this.#listed.has(bareId)) this.#listed.set(bareId ?? listedId, listedId);
		const unnamedName =
			bareId !== undefined && !getBundledModel(this.provider, bareId) ? UNNAMED_LISTING_NAME : undefined;
		const mapped = map(bareId ?? listedId, listedId, unnamedName);
		if (!mapped || typeof mapped.id !== "string" || mapped.id.length === 0) return;
		const prefixed = bareId !== undefined;
		const row =
			unnamedName !== undefined && mapped.name === unnamedName
				? { ...mapped, name: listingRowName(mapped.name, listedId), unnamedListing: true }
				: mapped;
		if (this.#rows.has(row.id)) {
			const heldPrefixed = this.#prefixed.has(row.id);
			if (prefixed && !heldPrefixed) return;
			if (this.keep === "first" && prefixed === heldPrefixed) return;
		}
		if (prefixed) this.#prefixed.add(row.id);
		else this.#prefixed.delete(row.id);
		this.#rows.set(row.id, row);
		this.#rowListings.set(row.id, listedId);
	}

	/**
	 * The rows kept. A row listed under the provider's prefix is sent under that id. At an
	 * endpoint redirected away from the provider's own (`endpoint`), each row is also sent only
	 * under ids that endpoint listed: every other wire id a row carries, its routed effort
	 * variants and an authored alias's target (`gpt-5.6-sol-pro` sends `gpt-5.6-sol`), goes out
	 * as the endpoint lists it: bare when it is listed bare, under the prefix when it is listed
	 * only that way. An effort routed to an id the endpoint does not list is not offered, since
	 * nothing listed serves it; a row left with no effort does not reason. A route for `off` to
	 * an unlisted id is dropped, so thinking off is sent under the row's own wire id. An alias
	 * whose target the endpoint does not list is not offered, except on a roster endpoint, which
	 * serves the alias's id itself: there it is sent as it was listed. The provider's own
	 * endpoint serves the wire ids its catalog and references name, listed or not.
	 */
	rows(): ModelSpec<TApi>[] {
		const rows: ModelSpec<TApi>[] = [];
		for (const row of this.#rows.values()) {
			const sent = this.#sentAsListed(row);
			if (sent) rows.push(sent);
		}
		return rows;
	}

	/** The id the endpoint listed for `wireId`, bare or under the provider's prefix; undefined when it lists neither. */
	#listedWireId(wireId: string, row: ModelSpec<TApi>): string | undefined {
		const id = bareListingId(this.provider, wireId) ?? wireId;
		return id === row.id ? this.#rowListings.get(row.id) : this.#listed.get(id);
	}

	/** `routing` with each wire id as the endpoint lists it and unlisted ones dropped; `routing` itself when nothing changes. */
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
		if (!isRedirected(this.provider, this.endpoint)) {
			const listedId = this.#prefixed.has(row.id) ? this.#rowListings.get(row.id) : undefined;
			return listedId === undefined || listedId === row.requestModelId ? row : { ...row, requestModelId: listedId };
		}
		// The bundled row supplies what the mapper left out and the model manager would
		// otherwise merge in unchecked: an alias's target and the effort routes.
		const bundled = isGeneratedProvider(this.provider) ? getBundledModel<TApi>(this.provider, row.id) : undefined;
		const authoredTarget = "requestModelId" in row ? row.requestModelId : bundled?.requestModelId;
		const aliasTarget = authoredTarget !== undefined && authoredTarget !== row.id ? authoredTarget : undefined;
		const listedTarget = aliasTarget !== undefined ? this.#listedWireId(aliasTarget, row) : undefined;
		const requestModelId =
			aliasTarget !== undefined
				? (listedTarget ?? (this.roster ? this.#rowListings.get(row.id) : undefined))
				: this.#prefixed.has(row.id)
					? this.#rowListings.get(row.id)
					: row.requestModelId;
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
