import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";

/** Verticals the `lookup` tool answers. A backend serves a subset (see {@link LookupBackend.kinds}). */
export const LOOKUP_KINDS = [
	"places",
	"shopping",
	"flights",
	"hotels",
	"images",
	"entities",
	"jobs",
	"events",
	"news",
	"trends",
] as const;

export type LookupKind = (typeof LOOKUP_KINDS)[number];

/** Backends `providers.lookup` and the tool's `provider` field can name. */
export const LOOKUP_PROVIDER_IDS = ["parallel", "serpapi"] as const;

export type LookupProviderId = (typeof LOOKUP_PROVIDER_IDS)[number];

export const LOOKUP_ENTITY_TYPES = ["people", "companies"] as const;

export type LookupEntityType = (typeof LOOKUP_ENTITY_TYPES)[number];

/** Model-facing query. Each kind reads only the fields it needs; backends validate the ones they require. */
export interface LookupQuery {
	kind: LookupKind;
	/** What to find: a place type or name, a product, an image subject, an entity description. */
	query?: string;
	/** A city, neighborhood, address or postal code; for shopping and images an ISO 3166-1 alpha-2 country code. */
	location?: string;
	/** Departure airports (IATA codes, comma-separated) for flights. */
	origin?: string;
	/** Arrival airports (IATA codes, comma-separated) for flights. */
	destination?: string;
	/** Outbound date, `YYYY-MM-DD`. */
	depart?: string;
	/** Return date, `YYYY-MM-DD`; makes a flight search a round trip. */
	return?: string;
	/** Hotel check-in date, `YYYY-MM-DD`. */
	checkin?: string;
	/** Hotel check-out date, `YYYY-MM-DD`. */
	checkout?: string;
	/** Adult travelers (flights) or guests (hotels). */
	guests?: number;
	/** Maximum results. */
	limit?: number;
	/** Entity kind for `entities`; defaults to `companies`. */
	entity_type?: LookupEntityType;
}

/** One normalized result. `source` names who offers the item (merchant, airline, seller, page) and falls back to the backend. */
export interface LookupItem {
	title: string;
	url: string;
	description?: string;
	price?: number;
	currency?: string;
	/** A numeric score (out of 5) or the backend's rating tier, e.g. `great`. */
	rating?: number | string;
	reviews?: number;
	address?: string;
	lat?: number;
	lng?: number;
	phone?: string;
	/** Schedule text: flight times, opening hours, check-in windows. */
	times?: string;
	source: string;
}

export interface LookupResponse {
	provider: LookupProviderId;
	kind: LookupKind;
	items: LookupItem[];
	warnings?: string[];
	/** Backend request id, for support tickets and billing lookups. */
	requestId?: string;
}

/** Per-call inputs a backend receives besides the query. */
export interface LookupRequest extends LookupQuery {
	/** The only credential source backends may consult (see `SearchParams.authStorage`). */
	authStorage: AuthStorage;
	sessionId?: string;
	signal?: AbortSignal;
	fetch?: FetchImpl;
	/** Hard timeout for the backend transport, in milliseconds. */
	timeoutMs?: number;
}

export interface LookupBackend {
	readonly id: LookupProviderId;
	readonly label: string;
	readonly kinds: readonly LookupKind[];
	/** Environment variable or login that makes the backend available, named in "not configured" errors. */
	readonly credentialHint: string;
	isAvailable(authStorage: AuthStorage): boolean | Promise<boolean>;
	/**
	 * Whether `query` uses syntax only this backend understands (SerpApi's `place_id:` or `site:amazon.<tld>`).
	 * `auto` tries the backends that own a query first; the others would search its literal text.
	 */
	ownsQuery?(query: LookupQuery): boolean;
	lookup(request: LookupRequest): Promise<LookupResponse>;
}

/** Lookup failure the tool reports verbatim. `status` carries the backend's HTTP status when there was one. */
export class LookupError extends Error {
	constructor(
		message: string,
		readonly provider?: LookupProviderId,
		readonly status?: number,
	) {
		super(message);
		this.name = "LookupError";
	}
}
