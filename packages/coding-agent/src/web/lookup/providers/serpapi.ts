/**
 * SerpApi lookup backend.
 *
 * Maps each lookup kind onto a SerpApi engine: places → `google_maps` (or
 * `google_maps_reviews` for a `place_id:`/`data_id:` query), shopping →
 * `google_shopping` (or `amazon` for a `site:amazon.<tld>` query), flights →
 * `google_flights`, hotels → `google_hotels`, images → `google_images`, jobs →
 * `google_jobs`, events → `google_events`, news → `google_news`, trends →
 * `google_trends`. Every request carries a `json_restrictor` naming the fields
 * the normalizer reads. Each call spends one search of the account's plan.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";
import {
	hasSerpApiKey,
	requestSerpApi,
	type SerpApiQuery,
	serpApiRecords,
	withSerpApiKey,
} from "../../search/providers/serpapi";
import { normalizeHttpUrl, normalizeSearchText } from "../../search/providers/utils";
import { SearchProviderError } from "../../search/types";
import { clampNumResults } from "../../search/utils";
import {
	LOOKUP_KINDS,
	type LookupBackend,
	LookupError,
	type LookupItem,
	type LookupKind,
	type LookupQuery,
	type LookupRequest,
	type LookupResponse,
} from "../types";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const MAX_TEXT = 300;

/** One planned SerpApi call plus the normalizer for its reply. */
export interface SerpApiLookupPlan {
	engine: string;
	query: SerpApiQuery;
	jsonRestrictor: string;
	normalize: (data: Record<string, unknown>) => LookupItem[];
	warnings?: string[];
}

const PLACE_FIELDS =
	"{title,place_id,data_id,gps_coordinates,rating,reviews,address,phone,website,price,type,hours,open_state}";
const FLIGHT_FIELDS = "{flights,layovers,total_duration,price,type}";
/** Closes every `json_restrictor`: the search id for `requestId`, and SerpApi's error message. */
const RESTRICTOR_TAIL = "search_metadata.{id},error";

const text = (value: unknown, max = MAX_TEXT): string | undefined => {
	const normalized = normalizeSearchText(value);
	return normalized && normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
};
const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

const CURRENCY_SYMBOLS: Record<string, string> = { "€": "EUR", "£": "GBP", "₹": "INR", "¥": "JPY", "₩": "KRW" };

/** ISO currency from a price string's symbol or code; `$` alone is ambiguous and yields nothing. */
function priceCurrency(price: unknown): string | undefined {
	if (typeof price !== "string") return undefined;
	const code = /\b([A-Z]{3})\b/.exec(price)?.[1];
	if (code) return code;
	for (const [symbol, currency] of Object.entries(CURRENCY_SYMBOLS)) if (price.includes(symbol)) return currency;
	return undefined;
}

const AMAZON_CURRENCIES: Record<string, string> = {
	"amazon.com": "USD",
	"amazon.ca": "CAD",
	"amazon.com.mx": "MXN",
	"amazon.com.br": "BRL",
	"amazon.co.uk": "GBP",
	"amazon.de": "EUR",
	"amazon.fr": "EUR",
	"amazon.it": "EUR",
	"amazon.es": "EUR",
	"amazon.nl": "EUR",
	"amazon.com.be": "EUR",
	"amazon.ie": "EUR",
	"amazon.co.jp": "JPY",
	"amazon.cn": "CNY",
	"amazon.in": "INR",
	"amazon.com.au": "AUD",
	"amazon.sg": "SGD",
	"amazon.ae": "AED",
	"amazon.sa": "SAR",
	"amazon.se": "SEK",
	"amazon.pl": "PLN",
	"amazon.com.tr": "TRY",
	"amazon.eg": "EGP",
};

const mapsPlaceUrl = (placeId: string) =>
	`https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(placeId)}`;
const mapsSearchUrl = (query: string) => `https://www.google.com/maps/search/${encodeURIComponent(query)}`;

/** `CC` or `CC-REGION` codes SerpApi takes as `gl`/`geo`; anything else is a place name. */
const COUNTRY_CODE = /^[a-z]{2}(?:-[a-z0-9]{1,3})?$/i;

function requireQuery(request: LookupRequest, hint: string): string {
	const query = request.query?.trim();
	if (!query) throw new LookupError(`SerpApi ${request.kind} lookup needs \`query\` (${hint}).`, "serpapi");
	return query;
}

// --- places -------------------------------------------------------------------

function placeItem(entry: Record<string, unknown>): LookupItem | undefined {
	const title = text(entry.title);
	if (!title) return undefined;
	const placeId = typeof entry.place_id === "string" ? entry.place_id : undefined;
	const gps = asRecord(entry.gps_coordinates);
	const type = text(entry.type);
	const price = text(entry.price);
	return {
		title,
		url: normalizeHttpUrl(entry.website) ?? (placeId ? mapsPlaceUrl(placeId) : mapsSearchUrl(title)),
		description: [type, price, placeId ? `place_id:${placeId}` : undefined].filter(Boolean).join(" · ") || undefined,
		rating: num(entry.rating),
		reviews: num(entry.reviews),
		address: text(entry.address),
		lat: num(gps?.latitude),
		lng: num(gps?.longitude),
		phone: text(entry.phone),
		times: text(entry.hours) ?? text(entry.open_state),
		source: "Google Maps",
	};
}

/** A places query naming one place by id, answered with that place's reviews. */
const PLACE_REVIEWS = /^(place_id|data_id):\s*(\S+)$/i;

function planPlaces(request: LookupRequest): SerpApiLookupPlan {
	const query = requireQuery(request, "a place type or name, or place_id:<id> for its reviews");
	const reviews = PLACE_REVIEWS.exec(query);
	if (reviews) {
		const idKind = reviews[1]!.toLowerCase();
		if (idKind === "place_id" || idKind === "data_id") return planReviews(idKind, reviews[2]!);
	}
	return {
		engine: "google_maps",
		query: { type: "search", q: [query, request.location?.trim()].filter(Boolean).join(" ") },
		jsonRestrictor: `local_results[].${PLACE_FIELDS},place_results.${PLACE_FIELDS},${RESTRICTOR_TAIL}`,
		normalize: data => {
			const single = asRecord(data.place_results);
			return [...serpApiRecords(data.local_results), ...(single ? [single] : [])]
				.map(placeItem)
				.filter((item): item is LookupItem => item !== undefined);
		},
	};
}

function planReviews(idKind: "place_id" | "data_id", id: string): SerpApiLookupPlan {
	return {
		engine: "google_maps_reviews",
		query: { [idKind]: id },
		jsonRestrictor: `place_info.{title,address},reviews[].{link,rating,date,iso_date,snippet,extracted_snippet,user},${RESTRICTOR_TAIL}`,
		normalize: data => {
			const place = asRecord(data.place_info);
			const placeName = text(place?.title);
			return serpApiRecords(data.reviews).map(review => {
				const user = asRecord(review.user);
				const snippet = asRecord(review.extracted_snippet);
				const body = normalizeSearchText(snippet?.original) ?? normalizeSearchText(review.snippet);
				const rating = num(review.rating);
				const author = text(user?.name, 80) ?? "Anonymous";
				return {
					title: rating === undefined ? author : `${author}, ${rating}/5`,
					url: normalizeHttpUrl(review.link) ?? (idKind === "place_id" ? mapsPlaceUrl(id) : mapsSearchUrl(id)),
					description: body,
					rating,
					address: text(place?.address),
					times: text(review.iso_date) ?? text(review.date),
					source: placeName ? `Google Maps reviews of ${placeName}` : "Google Maps reviews",
				};
			});
		},
	};
}

// --- shopping -----------------------------------------------------------------

const AMAZON_SITE = /(?:^|\s)site:(?:www\.)?(amazon\.[a-z.]+?)\.?(?=\s|$)/i;

function planShopping(request: LookupRequest): SerpApiLookupPlan {
	const query = requireQuery(request, "a product");
	const amazon = AMAZON_SITE.exec(query);
	if (amazon) {
		const domain = amazon[1]!.toLowerCase();
		const keywords = query.replace(amazon[0], " ").replace(/\s+/g, " ").trim();
		if (!keywords) throw new LookupError("SerpApi Amazon lookup needs product keywords besides site:.", "serpapi");
		return {
			engine: "amazon",
			query: { k: keywords, amazon_domain: domain },
			jsonRestrictor: `organic_results[].{title,link,price,extracted_price,rating,reviews,asin,delivery},${RESTRICTOR_TAIL}`,
			normalize: data =>
				serpApiRecords(data.organic_results).flatMap(entry => {
					const title = text(entry.title);
					const asin = typeof entry.asin === "string" ? entry.asin : undefined;
					const url = normalizeHttpUrl(entry.link) ?? (asin ? `https://www.${domain}/dp/${asin}` : undefined);
					if (!title || !url) return [];
					return [
						{
							title,
							url,
							description: Array.isArray(entry.delivery)
								? text(entry.delivery.join("; "))
								: text(entry.delivery),
							price: num(entry.extracted_price),
							currency: num(entry.extracted_price) === undefined ? undefined : AMAZON_CURRENCIES[domain],
							rating: num(entry.rating),
							reviews: num(entry.reviews),
							source: "Amazon",
						},
					];
				}),
		};
	}
	const location = request.location?.trim();
	return {
		engine: "google_shopping",
		query: {
			q: query,
			gl: location && COUNTRY_CODE.test(location) ? location.slice(0, 2).toLowerCase() : undefined,
			location: location && !COUNTRY_CODE.test(location) ? location : undefined,
		},
		jsonRestrictor: `shopping_results[].{title,product_link,link,price,extracted_price,rating,reviews,source,delivery},${RESTRICTOR_TAIL}`,
		normalize: data =>
			serpApiRecords(data.shopping_results).flatMap(entry => {
				const title = text(entry.title);
				const url = normalizeHttpUrl(entry.product_link) ?? normalizeHttpUrl(entry.link);
				if (!title || !url) return [];
				const price = num(entry.extracted_price);
				return [
					{
						title,
						url,
						description: text(entry.delivery),
						price,
						currency: price === undefined ? undefined : priceCurrency(entry.price),
						rating: num(entry.rating),
						reviews: num(entry.reviews),
						source: text(entry.source, 120) ?? "Google Shopping",
					},
				];
			}),
	};
}

// --- flights ------------------------------------------------------------------

/** IATA codes (comma-separated) or Google knowledge-graph ids (`/m/…`), the forms `google_flights` accepts. */
const AIRPORTS = /^(?:[A-Z]{3}|\/[mg]\/[\w-]+)(?:,(?:[A-Z]{3}|\/[mg]\/[\w-]+))*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function airports(value: string | undefined, field: "origin" | "destination"): string {
	const codes = value
		?.replace(/\s+/g, "")
		.split(",")
		.map(code => (/^[a-z]{3}$/i.test(code) ? code.toUpperCase() : code))
		.join(",");
	if (!codes || !AIRPORTS.test(codes)) {
		throw new LookupError(
			`SerpApi flight lookup needs \`${field}\` as IATA airport codes (e.g. FRA or JFK,EWR).`,
			"serpapi",
		);
	}
	return codes;
}

function isoDate(value: string | undefined, field: string, required: boolean): string | undefined {
	if (!value) {
		if (required) throw new LookupError(`SerpApi ${field} must be set as YYYY-MM-DD.`, "serpapi");
		return undefined;
	}
	if (!ISO_DATE.test(value)) throw new LookupError(`SerpApi ${field} must be YYYY-MM-DD, got "${value}".`, "serpapi");
	return value;
}

function duration(minutes: unknown): string | undefined {
	const total = num(minutes);
	if (total === undefined) return undefined;
	return `${Math.floor(total / 60)}h ${total % 60}m`;
}

function flightItem(entry: Record<string, unknown>, url: string, currency: string): LookupItem | undefined {
	const legs = serpApiRecords(entry.flights);
	const first = legs[0];
	const last = legs.at(-1);
	if (!first || !last) return undefined;
	const departure = asRecord(first.departure_airport);
	const arrival = asRecord(last.arrival_airport);
	const airlines = [...new Set(legs.map(leg => text(leg.airline, 60)).filter(Boolean))].join(", ");
	const numbers = legs.map(leg => text(leg.flight_number, 20)).filter(Boolean);
	const stops = legs.length - 1;
	const stopText = stops === 0 ? "nonstop" : `${stops} stop${stops > 1 ? "s" : ""}`;
	const via = serpApiRecords(entry.layovers)
		.map(layover => text(layover.id, 10))
		.filter(Boolean);
	const route = `${text(departure?.id, 10) ?? "?"} → ${text(arrival?.id, 10) ?? "?"}`;
	const price = num(entry.price);
	return {
		title: `${airlines || "Flight"} ${numbers.join("/")} ${route}, ${stopText}`.replace(/\s+/g, " ").trim(),
		url,
		description:
			[text(entry.type, 40), via.length > 0 ? `via ${via.join(", ")}` : undefined].filter(Boolean).join(" · ") ||
			undefined,
		price,
		currency: price === undefined ? undefined : currency,
		times: [`${text(departure?.time, 40) ?? "?"} → ${text(arrival?.time, 40) ?? "?"}`, duration(entry.total_duration)]
			.filter(Boolean)
			.join(", "),
		source: airlines || "Google Flights",
	};
}

function planFlights(request: LookupRequest): SerpApiLookupPlan {
	const origin = airports(request.origin, "origin");
	const destination = airports(request.destination, "destination");
	const outbound = isoDate(request.depart, "`depart`", true)!;
	const inbound = isoDate(request.return, "`return`", false);
	return {
		engine: "google_flights",
		query: {
			departure_id: origin,
			arrival_id: destination,
			outbound_date: outbound,
			return_date: inbound,
			type: inbound ? 1 : 2,
			adults: request.guests,
			currency: "USD",
		},
		jsonRestrictor: `best_flights[].${FLIGHT_FIELDS},other_flights[].${FLIGHT_FIELDS},search_metadata.{id,google_flights_url},error`,
		// Google Flights answers a round trip with outbound choices only; each return leg needs another search.
		warnings: inbound
			? [
					`Round trip: these are outbound flights on ${outbound} only; prices are for the whole round trip. Return flights on ${inbound} depend on the outbound choice and need another search: open the link, or use provider parallel for full itineraries.`,
				]
			: undefined,
		normalize: data => {
			const url =
				normalizeHttpUrl(asRecord(data.search_metadata)?.google_flights_url) ??
				`https://www.google.com/travel/flights?q=${encodeURIComponent(`flights from ${origin} to ${destination} on ${outbound}${inbound ? ` returning ${inbound}` : ""}`)}`;
			return [...serpApiRecords(data.best_flights), ...serpApiRecords(data.other_flights)]
				.map(entry => flightItem(entry, url, "USD"))
				.filter((item): item is LookupItem => item !== undefined);
		},
	};
}

// --- hotels -------------------------------------------------------------------

function planHotels(request: LookupRequest): SerpApiLookupPlan {
	const query = [request.query?.trim(), request.location?.trim()].filter(Boolean).join(" ");
	if (!query) throw new LookupError("SerpApi hotel lookup needs `query` or `location`.", "serpapi");
	const checkin = isoDate(request.checkin, "`checkin`", true)!;
	const checkout = isoDate(request.checkout, "`checkout`", true)!;
	return {
		engine: "google_hotels",
		query: { q: query, check_in_date: checkin, check_out_date: checkout, adults: request.guests, currency: "USD" },
		jsonRestrictor: `properties[].{name,link,rate_per_night,total_rate,overall_rating,reviews,gps_coordinates,hotel_class,type},${RESTRICTOR_TAIL}`,
		normalize: data =>
			serpApiRecords(data.properties).flatMap(entry => {
				const title = text(entry.name);
				if (!title) return [];
				const nightly = asRecord(entry.rate_per_night);
				const total = asRecord(entry.total_rate);
				const gps = asRecord(entry.gps_coordinates);
				const price = num(nightly?.extracted_lowest);
				return [
					{
						title,
						url:
							normalizeHttpUrl(entry.link) ??
							`https://www.google.com/travel/search?q=${encodeURIComponent(`${title} ${query}`)}`,
						description:
							[
								text(entry.hotel_class, 40) ?? text(entry.type, 40),
								price === undefined ? undefined : "price per night",
								text(total?.lowest, 40) ? `total ${text(total?.lowest, 40)}` : undefined,
							]
								.filter(Boolean)
								.join(" · ") || undefined,
						price,
						currency: price === undefined ? undefined : "USD",
						rating: num(entry.overall_rating),
						reviews: num(entry.reviews),
						lat: num(gps?.latitude),
						lng: num(gps?.longitude),
						times: `${checkin} → ${checkout}`,
						source: "Google Hotels",
					},
				];
			}),
	};
}

// --- images, jobs, events, news, trends --------------------------------------------

function planImages(request: LookupRequest): SerpApiLookupPlan {
	const query = requireQuery(request, "an image subject");
	const location = request.location?.trim();
	return {
		engine: "google_images",
		query: { q: query, gl: location && COUNTRY_CODE.test(location) ? location.slice(0, 2).toLowerCase() : undefined },
		jsonRestrictor: `images_results[].{title,link,original,source},${RESTRICTOR_TAIL}`,
		normalize: data =>
			serpApiRecords(data.images_results).flatMap(entry => {
				const url = normalizeHttpUrl(entry.original) ?? normalizeHttpUrl(entry.link);
				if (!url) return [];
				const page = normalizeHttpUrl(entry.link);
				return [
					{
						title: text(entry.title) ?? url,
						url,
						description: page && page !== url ? `page: ${page}` : undefined,
						source: text(entry.source, 120) ?? "Google Images",
					},
				];
			}),
	};
}

function planJobs(request: LookupRequest): SerpApiLookupPlan {
	const query = requireQuery(request, "a role or skill");
	return {
		engine: "google_jobs",
		query: { q: query, location: request.location?.trim() || undefined },
		jsonRestrictor: `jobs_results[].{title,company_name,location,via,share_link,apply_options,detected_extensions},${RESTRICTOR_TAIL}`,
		normalize: data =>
			serpApiRecords(data.jobs_results).flatMap(entry => {
				const title = text(entry.title);
				const apply = serpApiRecords(entry.apply_options)[0];
				const url = normalizeHttpUrl(apply?.link) ?? normalizeHttpUrl(entry.share_link);
				if (!title || !url) return [];
				const company = text(entry.company_name, 120);
				const extensions = asRecord(entry.detected_extensions);
				return [
					{
						title: company ? `${title} at ${company}` : title,
						url,
						description:
							[text(extensions?.schedule_type, 40), text(extensions?.salary, 80), text(entry.via, 80)]
								.filter(Boolean)
								.join(" · ") || undefined,
						address: text(entry.location),
						times: text(extensions?.posted_at, 40),
						source: company ?? "Google Jobs",
					},
				];
			}),
	};
}

function planEvents(request: LookupRequest): SerpApiLookupPlan {
	const query = requireQuery(request, "an event type or name");
	const location = request.location?.trim();
	return {
		engine: "google_events",
		query: { q: location ? `${query} in ${location}` : query },
		jsonRestrictor: `events_results[].{title,date,address,link,ticket_info,venue,description},${RESTRICTOR_TAIL}`,
		normalize: data =>
			serpApiRecords(data.events_results).flatMap(entry => {
				const title = text(entry.title);
				if (!title) return [];
				const date = asRecord(entry.date);
				const venue = asRecord(entry.venue);
				// Google lists many events without a page of their own; fall back to a ticket seller, then the venue.
				const url =
					normalizeHttpUrl(entry.link) ??
					normalizeHttpUrl(serpApiRecords(entry.ticket_info)[0]?.link) ??
					normalizeHttpUrl(venue?.link) ??
					`https://www.google.com/search?${new URLSearchParams({ q: `${title} ${text(venue?.name, 120) ?? ""}`.trim(), ibp: "htl;events" })}`;
				const address = Array.isArray(entry.address)
					? entry.address
							.map(line => normalizeSearchText(line))
							.filter(Boolean)
							.join(", ")
					: undefined;
				return [
					{
						title,
						url,
						description: text(entry.description),
						rating: num(venue?.rating),
						reviews: num(venue?.reviews),
						address: address || undefined,
						times: text(date?.when, 120) ?? text(date?.start_date, 40),
						source: text(venue?.name, 120) ?? "Google Events",
					},
				];
			}),
	};
}

function newsItem(entry: Record<string, unknown>): LookupItem | undefined {
	const title = text(entry.title);
	const url = normalizeHttpUrl(entry.link);
	if (!title || !url) return undefined;
	const source = asRecord(entry.source);
	return {
		title,
		url,
		description: text(entry.snippet),
		times: text(entry.iso_date, 40) ?? text(entry.date, 60),
		source: text(source?.name, 120) ?? "Google News",
	};
}

function planNews(request: LookupRequest): SerpApiLookupPlan {
	const query = requireQuery(request, "a topic");
	const location = request.location?.trim();
	return {
		engine: "google_news",
		query: { q: query, gl: location && COUNTRY_CODE.test(location) ? location.slice(0, 2).toLowerCase() : undefined },
		jsonRestrictor: `news_results[].{title,link,source,date,iso_date,snippet,stories},${RESTRICTOR_TAIL}`,
		normalize: data =>
			serpApiRecords(data.news_results)
				.flatMap(entry => [entry, ...serpApiRecords(entry.stories)])
				.map(newsItem)
				.filter((item): item is LookupItem => item !== undefined),
	};
}

function planTrends(request: LookupRequest): SerpApiLookupPlan {
	const query = requireQuery(request, "up to five comma-separated search terms");
	const location = request.location?.trim();
	const geo = location && COUNTRY_CODE.test(location) ? location.toUpperCase() : undefined;
	const warnings =
		location && !geo
			? [`Trends takes a country code as location (e.g. US, DE); "${location}" was ignored.`]
			: undefined;
	const explore = `https://trends.google.com/trends/explore?${new URLSearchParams({ q: query, ...(geo ? { geo } : {}) })}`;
	return {
		engine: "google_trends",
		query: { q: query, geo, data_type: "TIMESERIES" },
		jsonRestrictor: `interest_over_time.timeline_data[].{date,timestamp,values},${RESTRICTOR_TAIL}`,
		warnings,
		normalize: data => {
			const timeline = serpApiRecords(asRecord(data.interest_over_time)?.timeline_data);
			// Newest first: the tail of the series is what a caller usually asks about.
			return timeline.reverse().flatMap(point => {
				const date = text(point.date, 80);
				const values = serpApiRecords(point.values);
				if (!date || values.length === 0) return [];
				const summary = values
					.map(
						value =>
							`${text(value.query, 80) ?? "?"}: ${num(value.extracted_value) ?? text(value.value, 20) ?? "?"}`,
					)
					.join(", ");
				return [{ title: `${date}: ${summary}`, url: explore, times: date, source: "Google Trends" }];
			});
		},
	};
}

const PLANNERS: Partial<Record<LookupKind, (request: LookupRequest) => SerpApiLookupPlan>> = {
	places: planPlaces,
	shopping: planShopping,
	flights: planFlights,
	hotels: planHotels,
	images: planImages,
	jobs: planJobs,
	events: planEvents,
	news: planNews,
	trends: planTrends,
};

/** Exported for testing. The SerpApi engine, parameters and normalizer for one lookup. */
export function planSerpApiLookup(request: LookupRequest): SerpApiLookupPlan {
	const planner = PLANNERS[request.kind];
	if (!planner) throw new LookupError(`SerpApi does not serve lookup kind "${request.kind}".`, "serpapi");
	return planner(request);
}

/** Lookup backend over SerpApi's Google (and Amazon) vertical engines. */
export class SerpApiLookupBackend implements LookupBackend {
	readonly id = "serpapi";
	readonly label = "SerpApi";
	readonly kinds = LOOKUP_KINDS.filter(kind => PLANNERS[kind] !== undefined);
	readonly credentialHint = "SERPAPI_API_KEY (or /login serpapi)";

	isAvailable(authStorage: AuthStorage): boolean {
		return hasSerpApiKey(authStorage);
	}

	ownsQuery(query: LookupQuery): boolean {
		const text = query.query?.trim();
		if (!text) return false;
		if (query.kind === "places") return PLACE_REVIEWS.test(text);
		if (query.kind === "shopping") return AMAZON_SITE.test(text);
		return false;
	}

	async lookup(request: LookupRequest): Promise<LookupResponse> {
		const plan = planSerpApiLookup(request);
		const limit = clampNumResults(request.limit, DEFAULT_LIMIT, MAX_LIMIT);
		let data: Record<string, unknown>;
		try {
			data = await withSerpApiKey(request.authStorage, request, apiKey =>
				requestSerpApi(apiKey, {
					engine: plan.engine,
					query: plan.query,
					jsonRestrictor: plan.jsonRestrictor,
					signal: request.signal,
					timeoutMs: request.timeoutMs,
					fetch: request.fetch,
				}),
			);
		} catch (error) {
			if (error instanceof SearchProviderError) throw new LookupError(error.message, "serpapi", error.status);
			throw error;
		}
		const metadata = asRecord(data.search_metadata);
		return {
			provider: "serpapi",
			kind: request.kind,
			items: plan.normalize(data).slice(0, limit),
			warnings: plan.warnings,
			requestId: typeof metadata?.id === "string" ? metadata.id : undefined,
		};
	}
}
