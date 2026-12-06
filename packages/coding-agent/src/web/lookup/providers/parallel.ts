/**
 * Parallel vertical search APIs behind the `lookup` tool: Places, Shopping,
 * Flights, Hotels, Images and the FindAll fast entity search. One
 * `PARALLEL_API_KEY` covers all of them.
 */
import { type ApiKey, type AuthStorage, withAuth } from "@oh-my-pi/pi-ai";
import { parseParallelErrorResponse, parseParallelJsonResponse } from "../../parallel";
import { withHardTimeout } from "../../search/providers/utils";
import {
	type LookupBackend,
	LookupError,
	type LookupItem,
	type LookupKind,
	type LookupRequest,
	type LookupResponse,
} from "../types";

const PARALLEL_API_URL = "https://api.parallel.ai";

const ENDPOINTS: Readonly<Record<ParallelLookupKind, string>> = {
	places: "/v1/places/search",
	shopping: "/v1/shopping/search",
	flights: "/v1/flights/search",
	hotels: "/v1/hotels/search",
	images: "/v1/images/search",
	entities: "/v1beta/findall/entity-search",
};

export const PARALLEL_LOOKUP_KINDS = ["places", "shopping", "flights", "hotels", "images", "entities"] as const;

type ParallelLookupKind = (typeof PARALLEL_LOOKUP_KINDS)[number];

const DEFAULT_LIMIT = 10;
/** Highest `max_results` the search endpoints accept; larger values come back reduced with a warning. */
const MAX_SEARCH_RESULTS = 20;
/** Entity search requires `match_limit` within 5..1000. */
const MIN_ENTITY_MATCHES = 5;
const MAX_ENTITY_MATCHES = 1000;

const COUNTRY_CODE = /^[A-Za-z]{2}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isParallelKind(kind: LookupKind): kind is ParallelLookupKind {
	return (PARALLEL_LOOKUP_KINDS as readonly string[]).includes(kind);
}

function requireField(request: LookupRequest, field: keyof LookupRequest, hint: string): string {
	const value = request[field];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new LookupError(`lookup kind "${request.kind}" needs \`${String(field)}\` (${hint}).`, "parallel");
	}
	return value.trim();
}

function requireDate(request: LookupRequest, field: "depart" | "return" | "checkin" | "checkout"): string {
	const value = requireField(request, field, "YYYY-MM-DD");
	if (!ISO_DATE.test(value)) {
		throw new LookupError(`\`${field}\` must be a YYYY-MM-DD date, got "${value}".`, "parallel");
	}
	return value;
}

function airports(value: string): string[] {
	return value
		.split(",")
		.map(code => code.trim())
		.filter(code => code.length > 0);
}

function positiveInt(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : undefined;
}

/** Request body for `kind`, after validating the fields that kind requires. */
export function buildParallelLookupBody(
	request: LookupRequest & { kind: ParallelLookupKind },
): Record<string, unknown> {
	const limit = Math.min(Math.max(Math.trunc(request.limit ?? DEFAULT_LIMIT), 1), MAX_SEARCH_RESULTS);
	switch (request.kind) {
		case "places": {
			const location = request.location?.trim();
			return {
				query: requireField(request, "query", "what to find, e.g. `ramen` or a place's name"),
				...(location && { location }),
				advanced_settings: { max_results: limit },
			};
		}
		case "shopping":
		case "images": {
			const query = requireField(
				request,
				"query",
				request.kind === "images" ? "the image subject" : "the product to find",
			);
			// Both endpoints geo-target by country only; any other location stays out of the request.
			const location = request.location?.trim();
			const country = location && COUNTRY_CODE.test(location) ? location.toUpperCase() : undefined;
			return {
				search_queries: [query],
				objective: query,
				advanced_settings: { max_results: limit, ...(country && { location: country }) },
			};
		}
		case "flights": {
			const returnDate = request.return === undefined ? undefined : requireDate(request, "return");
			const adults = positiveInt(request.guests);
			return {
				origins: airports(requireField(request, "origin", "departure airport IATA codes, comma-separated")),
				destinations: airports(requireField(request, "destination", "arrival airport IATA codes, comma-separated")),
				departure_date: requireDate(request, "depart"),
				...(returnDate && { return_date: returnDate }),
				...(adults !== undefined && { adults }),
				advanced_settings: { max_results: limit },
			};
		}
		case "hotels": {
			const location = request.location?.trim() || request.query?.trim();
			if (!location) {
				throw new LookupError(
					'lookup kind "hotels" needs `location` (a city, neighborhood, landmark or address).',
					"parallel",
				);
			}
			const adults = positiveInt(request.guests);
			return {
				location,
				check_in_date: requireDate(request, "checkin"),
				check_out_date: requireDate(request, "checkout"),
				...(adults !== undefined && { adults }),
				advanced_settings: { max_results: limit },
			};
		}
		case "entities": {
			const matches = Math.trunc(request.limit ?? DEFAULT_LIMIT);
			return {
				entity_type: request.entity_type ?? "companies",
				objective: requireField(request, "query", "a description of the people or companies to find"),
				match_limit: Math.min(Math.max(matches, MIN_ENTITY_MATCHES), MAX_ENTITY_MATCHES),
			};
		}
	}
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function objects(value: unknown): Json[] {
	return Array.isArray(value) ? value.filter(isObject) : [];
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function join(parts: Array<string | undefined | false>, separator = " · "): string | undefined {
	const kept = parts.filter((part): part is string => typeof part === "string" && part.length > 0);
	return kept.length > 0 ? kept.join(separator) : undefined;
}

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;

/** `Mon 11:30-22:00; Tue closed; …`, with `open now`/`closed now` first when known. */
function openingHours(place: Json): string | undefined {
	const hours = place.opening_hours;
	const days = isObject(hours)
		? WEEKDAYS.flatMap(day => {
				if (!(day in hours)) return [];
				const spans = objects(hours[day])
					.map(span => join([str(span.opens), str(span.closes)], "-"))
					.filter((span): span is string => span !== undefined);
				const label = `${day[0]!.toUpperCase()}${day.slice(1, 3)}`;
				return [`${label} ${spans.length > 0 ? spans.join(", ") : "closed"}`];
			})
		: [];
	const now = place.open_now === true ? "open now" : place.open_now === false ? "closed now" : undefined;
	return join([now, days.length > 0 ? days.join("; ") : undefined], "; ");
}

function hostOf(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return undefined;
	}
}

function formatMinutes(minutes: number | undefined): string | undefined {
	if (minutes === undefined) return undefined;
	const hours = Math.floor(minutes / 60);
	const rest = Math.round(minutes % 60);
	return hours > 0 ? `${hours}h${rest > 0 ? ` ${rest}m` : ""}` : `${rest}m`;
}

interface Leg {
	route: string;
	times: string;
	airlines: string[];
	flights: string[];
}

function flightLeg(leg: unknown): Leg | undefined {
	if (!isObject(leg)) return undefined;
	const segments = objects(leg.segments);
	const stops = num(leg.stops);
	const route = `${str(leg.departure_airport) ?? "?"}→${str(leg.arrival_airport) ?? "?"}`;
	const times = join(
		[
			`${str(leg.departure_time) ?? "?"} → ${str(leg.arrival_time) ?? "?"}`,
			formatMinutes(num(leg.duration_minutes)),
			stops === undefined ? undefined : stops === 0 ? "nonstop" : `${stops} stop${stops === 1 ? "" : "s"}`,
		],
		", ",
	)!;
	return {
		route,
		times,
		airlines: [...new Set(segments.map(segment => str(segment.airline)).filter(name => name !== undefined))],
		flights: segments.map(segment => str(segment.flight_number)).filter(code => code !== undefined),
	};
}

function placeItem(place: Json): LookupItem | undefined {
	const name = str(place.name);
	const url = str(place.url);
	if (!name && !url) return undefined;
	const priceLevel = num(place.price_level);
	const distance = num(place.distance_km);
	return {
		title: name ?? url!,
		url: url ?? "",
		description: join([
			priceLevel !== undefined ? "$".repeat(priceLevel) : undefined,
			distance !== undefined ? `${distance} km away` : undefined,
			str(place.description),
		]),
		rating: str(place.rating),
		address: str(place.address),
		lat: num(place.latitude),
		lng: num(place.longitude),
		phone: str(place.phone),
		times: openingHours(place),
		source: hostOf(url) ?? "parallel",
	};
}

function shoppingItem(product: Json): LookupItem | undefined {
	const url = str(product.url);
	if (!url) return undefined;
	const original = num(product.original_price);
	const offers = objects(product.offers).length;
	return {
		title: str(product.title) ?? url,
		url,
		description: join([
			str(product.brand),
			str(product.condition),
			str(product.availability)?.replaceAll("_", " "),
			original !== undefined ? `was ${original}` : undefined,
			offers > 0 ? `${offers} other offer${offers === 1 ? "" : "s"}` : undefined,
			str(product.description),
		]),
		price: num(product.price),
		currency: str(product.currency),
		rating: num(product.rating),
		reviews: num(product.review_count),
		source: str(product.merchant) ?? hostOf(url) ?? "parallel",
	};
}

function flightItem(itinerary: Json, currency: string): LookupItem | undefined {
	const url = str(itinerary.url);
	const outbound = flightLeg(itinerary.outbound);
	if (!url || !outbound) return undefined;
	const inbound = flightLeg(itinerary.inbound);
	const airlines = [...new Set([...outbound.airlines, ...(inbound?.airlines ?? [])])];
	const flights = [...outbound.flights, ...(inbound?.flights ?? [])];
	return {
		title: join([inbound ? `${outbound.route} / ${inbound.route}` : outbound.route, flights.join(", ")])!,
		url,
		price: num(itinerary.price),
		currency,
		times: inbound ? `out ${outbound.times}; back ${inbound.times}` : outbound.times,
		source: airlines.length > 0 ? airlines.join(", ") : (hostOf(url) ?? "parallel"),
	};
}

function hotelItem(hotel: Json): LookupItem | undefined {
	const url = str(hotel.url);
	const name = str(hotel.name);
	if (!url || !name) return undefined;
	const stars = num(hotel.hotel_class);
	const total = num(hotel.total_price);
	const firstOffer = objects(hotel.offers)[0];
	return {
		title: name,
		url,
		description: join([
			str(hotel.property_type)?.replaceAll("_", " "),
			stars !== undefined ? `${stars}★` : undefined,
			total !== undefined ? `total ${total}` : undefined,
			hotel.free_cancellation === true ? "free cancellation" : undefined,
			strings(hotel.amenities).slice(0, 6).join(", "),
		]),
		price: num(hotel.price_per_night),
		currency: str(hotel.currency),
		rating: str(hotel.rating),
		address: str(hotel.address),
		lat: num(hotel.latitude),
		lng: num(hotel.longitude),
		times: join([
			str(hotel.check_in_time) && `check-in ${str(hotel.check_in_time)}`,
			str(hotel.check_out_time) && `check-out ${str(hotel.check_out_time)}`,
		]),
		source: (firstOffer && str(firstOffer.seller)) ?? hostOf(url) ?? "parallel",
	};
}

function imageItem(image: Json): LookupItem | undefined {
	const url = str(image.image_url);
	if (!url) return undefined;
	const width = num(image.width);
	const height = num(image.height);
	return {
		title: str(image.title) ?? url,
		url,
		description: width !== undefined && height !== undefined ? `${width}×${height}` : undefined,
		source: str(image.source_page_url) ?? hostOf(url) ?? "parallel",
	};
}

function entityItem(entity: Json): LookupItem | undefined {
	const name = str(entity.name);
	if (!name) return undefined;
	return {
		title: name,
		url: str(entity.url) ?? "",
		description: str(entity.description),
		source: "parallel",
	};
}

function warningsOf(payload: Json): string[] {
	return objects(payload.warnings)
		.map(warning => str(warning.message))
		.filter((message): message is string => message !== undefined);
}

/** Normalized response for `kind` from a Parallel payload. */
export function parseParallelLookupPayload(
	kind: ParallelLookupKind,
	payload: unknown,
	options: { currency?: string; limit?: number } = {},
): LookupResponse {
	if (!isObject(payload)) {
		throw new LookupError(`Parallel ${kind} search returned an invalid response payload.`, "parallel");
	}
	const rows = objects(kind === "entities" ? payload.entities : payload.results);
	const toItem = (row: Json): LookupItem | undefined => {
		switch (kind) {
			case "places":
				return placeItem(row);
			case "shopping":
				return shoppingItem(row);
			case "flights":
				return flightItem(row, options.currency ?? "USD");
			case "hotels":
				return hotelItem(row);
			case "images":
				return imageItem(row);
			case "entities":
				return entityItem(row);
		}
	};
	const items = rows.map(toItem).filter((item): item is LookupItem => item !== undefined);
	const warnings = warningsOf(payload);
	const requestId = str(payload.search_id) ?? str(payload.entity_set_id);
	return {
		provider: "parallel",
		kind,
		// Entity search returns at least five matches; honor a smaller requested limit here.
		items: options.limit !== undefined ? items.slice(0, Math.max(1, Math.trunc(options.limit))) : items,
		...(warnings.length > 0 && { warnings }),
		...(requestId && { requestId }),
	};
}

export class ParallelLookupBackend implements LookupBackend {
	readonly id = "parallel" as const;
	readonly label = "Parallel";
	readonly kinds: readonly LookupKind[] = PARALLEL_LOOKUP_KINDS;
	readonly credentialHint = "PARALLEL_API_KEY";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.keys.source("parallel") !== undefined;
	}

	async lookup(request: LookupRequest): Promise<LookupResponse> {
		const { kind } = request;
		if (!isParallelKind(kind)) {
			throw new LookupError(
				`Parallel does not support lookup kind "${kind}"; it serves ${PARALLEL_LOOKUP_KINDS.join(", ")}.`,
				"parallel",
			);
		}
		const body = buildParallelLookupBody({ ...request, kind });
		const apiKey = await request.authStorage.keys.get("parallel", request.sessionId, { signal: request.signal });
		if (!apiKey) {
			throw new LookupError(
				"Parallel lookup needs an API key: set PARALLEL_API_KEY or log in to Parallel.",
				"parallel",
			);
		}
		const keyOrResolver: ApiKey = request.authStorage.keys.resolver("parallel", { sessionId: request.sessionId });
		const payload = await withAuth(
			keyOrResolver,
			async key => {
				const response = await (request.fetch ?? fetch)(`${PARALLEL_API_URL}${ENDPOINTS[kind]}`, {
					method: "POST",
					headers: {
						Accept: "application/json",
						"Content-Type": "application/json",
						"x-api-key": key,
					},
					body: JSON.stringify(body),
					signal: withHardTimeout(request.signal, request.timeoutMs),
				});
				if (!response.ok) {
					throw parseParallelErrorResponse(response.status, await response.text());
				}
				return parseParallelJsonResponse(response, "search");
			},
			{ signal: request.signal },
		);
		return parseParallelLookupPayload(kind, payload, {
			currency: kind === "flights" ? "USD" : undefined,
			limit: kind === "entities" ? request.limit : undefined,
		});
	}
}
