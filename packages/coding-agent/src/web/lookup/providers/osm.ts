/**
 * OpenStreetMap places behind the `lookup` tool, keyless.
 *
 * Nominatim geocodes `location` and searches `query` inside its bounding box
 * (special phrases such as "cafe" or "pharmacy" match OSM tags, other words
 * match names). When that finds nothing, an Overpass tag search over the same
 * box looks for the words in names, brands and category tags.
 *
 * The public Nominatim instance allows one request per second from an
 * identified client and asks clients to cache results
 * (https://operations.osmfoundation.org/policies/nominatim/): requests to it
 * are spaced a second apart per process, carry omp's user agent, and every
 * response is cached for an hour. `NOMINATIM_URL` and `OVERPASS_URL` point at
 * self-hosted instances instead.
 */
import { $env, sleepUntil, tryParseJson, USER_AGENT } from "@oh-my-pi/pi-utils";
import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import { withHardTimeout } from "../../search/providers/utils";
import { type LookupBackend, LookupError, type LookupItem, type LookupRequest, type LookupResponse } from "../types";

const NOMINATIM_PUBLIC_URL = "https://nominatim.openstreetmap.org";
const OVERPASS_PUBLIC_URL = "https://overpass-api.de/api/interpreter";
const OSM_BROWSE_URL = "https://www.openstreetmap.org";
/** The public Nominatim instance allows one request per second; a margin keeps clock skew from crossing it. */
const NOMINATIM_INTERVAL_MS = 1_100;
const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 256;
const DEFAULT_LIMIT = 10;
/** Nominatim returns at most 40 results. */
const MAX_LIMIT = 40;
/** Larger boxes (a country, a state) make the Overpass tag search too heavy for a shared server. */
const MAX_OVERPASS_SPAN_DEGREES = 1;
/** An address or a single POI has a box of a few metres; searches widen it to at least this (1–2 km). */
const MIN_SEARCH_SPAN_DEGREES = 0.02;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 4 * 1024;
const SOURCE = "OpenStreetMap";
/** Tags whose values the Overpass fallback matches against the query words. */
const OVERPASS_SEARCH_KEYS = "^(name|brand|amenity|shop|cuisine|tourism|leisure|craft|office|healthcare)$";

type Tags = Record<string, string | undefined>;

/** One Nominatim `jsonv2` search result, as far as omp reads it. */
interface NominatimPlace {
	osm_type?: string;
	osm_id?: number;
	lat?: string;
	lon?: string;
	category?: string;
	type?: string;
	name?: string;
	display_name?: string;
	/** `[south, north, west, east]` as decimal strings. */
	boundingbox?: string[];
	extratags?: Tags | null;
}

/** One Overpass element with `out center tags`. */
interface OverpassElement {
	type?: string;
	id?: number;
	lat?: number;
	lon?: number;
	center?: { lat?: number; lon?: number };
	tags?: Tags;
}

interface BoundingBox {
	south: number;
	north: number;
	west: number;
	east: number;
}

const cache = new Map<string, { expires: number; value: unknown }>();
/** Start of the next allowed request to the public Nominatim instance, shared by every lookup in this process. */
let nextNominatimAt = 0;

/** Clear the response cache and the request spacing, so tests neither wait on nor see each other. */
export function resetOsmStateForTests(): void {
	cache.clear();
	nextNominatimAt = 0;
}

/**
 * GET (or POST, for Overpass) a JSON document through the cache. Requests to
 * the public Nominatim instance wait for this process's next one-second slot;
 * slots are claimed in call order before waiting.
 */
async function fetchJson<T extends object>(
	request: LookupRequest,
	service: string,
	url: string,
	init: {
		method?: "POST";
		body?: URLSearchParams;
		throttle?: boolean;
		/** Error text for a parsed reply that reports a failure; such replies are not cached. */
		failure?: (value: T) => string | undefined;
	} = {},
): Promise<T> {
	const key = `${url}\n${init.body ?? ""}`;
	const hit = cache.get(key);
	if (hit && hit.expires > Date.now()) return hit.value as T;

	const signal = withHardTimeout(request.signal, request.timeoutMs);
	if (init.throttle) {
		const now = Date.now();
		const slot = Math.max(now, nextNominatimAt);
		nextNominatimAt = slot + NOMINATIM_INTERVAL_MS;
		if (slot > now) await sleepUntil(slot, signal);
	}
	const response = await (request.fetch ?? fetch)(url, {
		method: init.method ?? "GET",
		body: init.body,
		headers: { Accept: "application/json", "User-Agent": USER_AGENT },
		signal,
	});
	const body = await readBoundedBody(response, response.ok ? MAX_RESPONSE_BYTES : MAX_ERROR_BYTES);
	const text = body ? new TextDecoder().decode(body.bytes) : "";
	if (!response.ok) {
		throw new LookupError(
			`${service} error (${response.status}): ${text.trim().slice(0, 300)}`,
			"osm",
			response.status,
		);
	}
	if (body?.truncated) throw new LookupError(`${service} reply exceeded 4 MiB.`, "osm", 502);
	const value = tryParseJson<T>(text);
	if (value === undefined || value === null || typeof value !== "object") {
		throw new LookupError(`${service} returned invalid JSON.`, "osm", 502);
	}
	const failure = init.failure?.(value);
	if (failure) throw new LookupError(`${service} error: ${failure}`, "osm", 502);
	cache.delete(key);
	cache.set(key, { expires: Date.now() + CACHE_TTL_MS, value });
	// Maps iterate in insertion order: the first key is the oldest entry.
	if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
	return value;
}

async function nominatimSearch(request: LookupRequest, params: Record<string, string>): Promise<NominatimPlace[]> {
	const base = ($env.NOMINATIM_URL?.trim() || NOMINATIM_PUBLIC_URL).replace(/\/+$/, "");
	const search = new URLSearchParams({ format: "jsonv2", ...params });
	const places = await fetchJson<NominatimPlace[] | { error?: string }>(
		request,
		"OpenStreetMap Nominatim",
		`${base}/search?${search}`,
		{
			throttle: base === NOMINATIM_PUBLIC_URL,
			failure: value => (Array.isArray(value) ? undefined : (value.error ?? "unexpected reply")),
		},
	);
	return Array.isArray(places) ? places : [];
}

/** Widen `[low, high]` to the minimum search span around its centre when it is narrower. */
function widen(low: number, high: number): [number, number] {
	if (high - low >= MIN_SEARCH_SPAN_DEGREES) return [low, high];
	const centre = (low + high) / 2;
	return [centre - MIN_SEARCH_SPAN_DEGREES / 2, centre + MIN_SEARCH_SPAN_DEGREES / 2];
}

/** The place's bounding box, widened so an address or a single POI searches its surroundings. */
function boundingBox(place: NominatimPlace): BoundingBox | undefined {
	const box = (place.boundingbox ?? []).map(Number);
	if (box.length !== 4 || !box.every(Number.isFinite)) return undefined;
	const [south, north] = widen(box[0]!, box[1]!);
	const [west, east] = widen(box[2]!, box[3]!);
	return { south, north, west, east };
}

/**
 * Overpass tag search: elements in `box` whose name, brand or category tag
 * contains the query, case-insensitively. Spaces also match `_` and `-`, so
 * "coffee shop" finds `cuisine=coffee_shop`.
 */
async function overpassSearch(
	request: LookupRequest,
	query: string,
	box: BoundingBox,
	limit: number,
): Promise<OverpassElement[]> {
	// Regex-escape each word, join with a space/underscore/hyphen class, then escape `\` and `"` for the QL string.
	const pattern = query
		.trim()
		.split(/\s+/)
		.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("[ _-]")
		.replace(/[\\"]/g, "\\$&");
	const bbox = `${box.south},${box.west},${box.north},${box.east}`;
	const ql = `[out:json][timeout:25];nwr[~"${OVERPASS_SEARCH_KEYS}"~"${pattern}",i](${bbox});out center tags ${limit};`;
	const url = $env.OVERPASS_URL?.trim() || OVERPASS_PUBLIC_URL;
	// Overpass reports query timeouts and memory limits in `remark` beside partial or empty `elements`.
	const reply = await fetchJson<{ elements?: OverpassElement[]; remark?: string }>(request, "Overpass", url, {
		method: "POST",
		body: new URLSearchParams({ data: ql }),
		failure: value => (value.remark?.startsWith("runtime error") ? value.remark : undefined),
	});
	return Array.isArray(reply.elements) ? reply.elements : [];
}

/** `amenity=fast_food` → `fast food (amenity)`. */
function categoryText(key: string | undefined, value: string | undefined): string | undefined {
	if (!value || value === "yes") return key;
	return key ? `${value.replaceAll("_", " ")} (${key})` : value.replaceAll("_", " ");
}

function nominatimItem(place: NominatimPlace): LookupItem | undefined {
	if (!place.osm_type || place.osm_id === undefined) return undefined;
	const tags = place.extratags;
	const lat = Number(place.lat);
	const lng = Number(place.lon);
	return {
		title: place.name || place.display_name?.split(",")[0]?.trim() || `${place.osm_type} ${place.osm_id}`,
		url: `${OSM_BROWSE_URL}/${place.osm_type}/${place.osm_id}`,
		description:
			[categoryText(place.category, place.type), tags?.website ?? tags?.["contact:website"]]
				.filter(Boolean)
				.join(" · ") || undefined,
		address: place.display_name,
		lat: Number.isFinite(lat) ? lat : undefined,
		lng: Number.isFinite(lng) ? lng : undefined,
		phone: tags?.phone ?? tags?.["contact:phone"],
		times: tags?.opening_hours,
		source: SOURCE,
	};
}

/** Street address from `addr:*` tags, e.g. `Oderberger Straße 31, 10435 Berlin`. */
function tagAddress(tags: Tags): string | undefined {
	const street = [tags["addr:street"] ?? tags["addr:place"], tags["addr:housenumber"]].filter(Boolean).join(" ");
	const city = [tags["addr:postcode"], tags["addr:city"]].filter(Boolean).join(" ");
	return [street, city].filter(Boolean).join(", ") || undefined;
}

function overpassItem(element: OverpassElement): LookupItem | undefined {
	const tags = element.tags ?? {};
	if (!element.type || element.id === undefined) return undefined;
	const categoryKey = ["amenity", "shop", "tourism", "leisure", "craft", "office", "healthcare"].find(
		key => tags[key],
	);
	const category = categoryKey ? categoryText(categoryKey, tags[categoryKey]) : undefined;
	return {
		title: tags.name ?? tags.brand ?? category ?? `${element.type} ${element.id}`,
		url: `${OSM_BROWSE_URL}/${element.type}/${element.id}`,
		description:
			[category, tags.cuisine?.replaceAll(";", ", "), tags.website ?? tags["contact:website"]]
				.filter(Boolean)
				.join(" · ") || undefined,
		address: tagAddress(tags),
		lat: element.lat ?? element.center?.lat,
		lng: element.lon ?? element.center?.lon,
		phone: tags.phone ?? tags["contact:phone"],
		times: tags.opening_hours,
		source: SOURCE,
	};
}

/** Search OpenStreetMap places: `query` within `location` when given, else anywhere. */
async function lookupPlaces(request: LookupRequest): Promise<LookupResponse> {
	const query = request.query?.trim();
	if (!query) throw new LookupError('lookup kind "places" needs `query` (what or which place).', "osm");
	const limit = Math.min(Math.max(Math.floor(request.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
	const details = { limit: String(limit), extratags: "1", addressdetails: "0" };
	const location = request.location?.trim();
	if (!location) {
		const places = await nominatimSearch(request, { q: query, ...details });
		return { provider: "osm", kind: "places", items: places.flatMap(place => nominatimItem(place) ?? []) };
	}

	const [area] = await nominatimSearch(request, { q: location, limit: "1" });
	const box = area && boundingBox(area);
	if (!box) throw new LookupError(`OpenStreetMap could not find the location "${location}".`, "osm", 404);
	const places = await nominatimSearch(request, {
		q: query,
		...details,
		viewbox: `${box.west},${box.north},${box.east},${box.south}`,
		bounded: "1",
	});
	const items = places.flatMap(place => nominatimItem(place) ?? []);
	if (items.length > 0) return { provider: "osm", kind: "places", items };

	if (box.north - box.south > MAX_OVERPASS_SPAN_DEGREES || box.east - box.west > MAX_OVERPASS_SPAN_DEGREES) {
		return {
			provider: "osm",
			kind: "places",
			items: [],
			warnings: [`No OpenStreetMap match; "${location}" is too large for a tag search, so name a city or district.`],
		};
	}
	const elements = await overpassSearch(request, query, box, limit);
	return { provider: "osm", kind: "places", items: elements.flatMap(element => overpassItem(element) ?? []) };
}

export class OsmLookupBackend implements LookupBackend {
	readonly id = "osm";
	readonly label = "OpenStreetMap";
	readonly kinds = ["places"] as const;
	readonly credentialHint = "nothing (keyless)";

	isAvailable(): boolean {
		return true;
	}

	lookup(request: LookupRequest): Promise<LookupResponse> {
		return lookupPlaces(request);
	}
}
