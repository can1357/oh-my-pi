import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { formatLookupResponse } from "@oh-my-pi/pi-coding-agent/tools/lookup";
import { runLookup } from "@oh-my-pi/pi-coding-agent/web/lookup";
import { LOOKUP_PROVIDER_IDS, LookupError, type LookupQuery } from "@oh-my-pi/pi-coding-agent/web/lookup/types";
import { cfgLookupProvider } from "@oh-my-pi/pi-coding-agent/web/settings";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const opened: AuthStorage[] = [];

/** Auth storage whose only Parallel credential is `PARALLEL_API_KEY`, set to `key` or removed. */
function storage(key: string | undefined): AuthStorage {
	if (key === undefined) delete process.env.PARALLEL_API_KEY;
	else process.env.PARALLEL_API_KEY = key;
	const authStorage = createInMemoryAuthStorage();
	opened.push(authStorage);
	return authStorage;
}

function fixture(payload: object, status = 200) {
	const fetch = vi.fn<FetchImpl>(async () => Response.json(payload, { status }));
	return {
		fetch,
		request() {
			const [url, init] = fetch.mock.calls[0]!;
			return {
				url: String(url),
				apiKey: new Headers(init?.headers).get("x-api-key"),
				body: JSON.parse(String(init?.body)),
			};
		},
	};
}

async function lookup(query: LookupQuery, payload: object) {
	const http = fixture(payload);
	const outcome = await runLookup(query, { authStorage: storage("parallel-key"), fetch: http.fetch });
	return { ...outcome, request: http.request() };
}

// Clear every backend's env key so availability depends only on the test's own storage.
const BACKEND_ENV_KEYS = ["PARALLEL_API_KEY", "SERPAPI_API_KEY"] as const;
let savedKeys: Partial<Record<(typeof BACKEND_ENV_KEYS)[number], string>> = {};
beforeEach(() => {
	savedKeys = {};
	for (const name of BACKEND_ENV_KEYS) {
		savedKeys[name] = process.env[name];
		delete process.env[name];
	}
});
afterEach(() => {
	for (const authStorage of opened.splice(0)) authStorage.close();
	for (const name of BACKEND_ENV_KEYS) {
		const saved = savedKeys[name];
		if (saved === undefined) delete process.env[name];
		else process.env[name] = saved;
	}
});

describe("providers.lookup setting", () => {
	it("offers every lookup backend in the settings menu", () => {
		const ui = cfgLookupProvider.definition.ui;
		const options = ui && "options" in ui && Array.isArray(ui.options) ? ui.options : [];
		expect(options.map(option => option.value)).toEqual(["auto", ...LOOKUP_PROVIDER_IDS]);
	});
});

describe("lookup with the Parallel backend", () => {
	it("searches places near a location and keeps address, coordinates, phone and opening hours", async () => {
		const { response, request } = await lookup(
			{ kind: "places", query: "ramen", location: "Kreuzberg, Berlin", limit: 3 },
			{
				search_id: "search_1",
				results: [
					{
						url: "https://www.hakoramenberlin.de",
						name: "Hako Ramen",
						address: "Bergmannstraße 11, 10961 Berlin",
						phone: "+49 30 89733303",
						latitude: 52.4894149,
						longitude: 13.3906657,
						distance_km: 1.7,
						rating: "great",
						price_level: 1,
						opening_hours: { monday: [{ opens: "11:30", closes: "22:00" }], tuesday: [] },
						open_now: false,
						description: "Handmade ramen.",
					},
				],
				warnings: [{ type: "warning", message: "fewer results than requested" }],
			},
		);
		expect(request.url).toBe("https://api.parallel.ai/v1/places/search");
		expect(request.apiKey).toBe("parallel-key");
		expect(request.body).toEqual({
			query: "ramen",
			location: "Kreuzberg, Berlin",
			advanced_settings: { max_results: 3 },
		});
		expect(response).toEqual({
			provider: "parallel",
			kind: "places",
			requestId: "search_1",
			warnings: ["fewer results than requested"],
			items: [
				{
					title: "Hako Ramen",
					url: "https://www.hakoramenberlin.de",
					description: "$ · 1.7 km away · Handmade ramen.",
					rating: "great",
					address: "Bergmannstraße 11, 10961 Berlin",
					lat: 52.4894149,
					lng: 13.3906657,
					phone: "+49 30 89733303",
					times: "closed now; Mon 11:30-22:00; Tue closed",
					source: "hakoramenberlin.de",
				},
			],
		});
	});

	it("searches products, sends a country code as the market and names the merchant as source", async () => {
		const { response, request } = await lookup(
			{ kind: "shopping", query: "sony wh-1000xm5", location: "de" },
			{
				search_id: "search_2",
				results: [
					{
						url: "https://electronics.sony.com/p/wh1000xm5-b",
						title: "WH1000XM5/B",
						description: "Noise cancelling headphones",
						merchant: "electronics.sony.com",
						brand: "Sony",
						price: 198,
						currency: "USD",
						rating: 4.4,
						review_count: 6640,
						availability: "in_stock",
						offers: [],
					},
				],
			},
		);
		expect(request.url).toBe("https://api.parallel.ai/v1/shopping/search");
		expect(request.body).toEqual({
			search_queries: ["sony wh-1000xm5"],
			objective: "sony wh-1000xm5",
			advanced_settings: { max_results: 10, location: "DE" },
		});
		expect(response.items).toEqual([
			{
				title: "WH1000XM5/B",
				url: "https://electronics.sony.com/p/wh1000xm5-b",
				description: "Sony · in stock · Noise cancelling headphones",
				price: 198,
				currency: "USD",
				rating: 4.4,
				reviews: 6640,
				source: "electronics.sony.com",
			},
		]);
	});

	it("does not send a free-text location as the shopping market", async () => {
		const { request } = await lookup({ kind: "shopping", query: "kettle", location: "Berlin" }, { results: [] });
		expect(request.body.advanced_settings).toEqual({ max_results: 10 });
	});

	it("searches round-trip flights and summarizes legs, flight numbers and airlines", async () => {
		const leg = (from: string, to: string, flight: string, day: string) => ({
			departure_airport: from,
			departure_time: `${day} 11:35`,
			arrival_airport: to,
			arrival_time: `${day} 14:20`,
			duration_minutes: 225,
			stops: 0,
			segments: [{ airline: "Ryanair", flight_number: flight }],
		});
		const { response, request } = await lookup(
			{
				kind: "flights",
				origin: "BER, HAM",
				destination: "LIS",
				depart: "2027-01-20",
				return: "2027-01-27",
				guests: 2,
				limit: 50,
			},
			{
				search_id: "search_3",
				results: [
					{
						url: "https://www.ryanair.com",
						price: 116,
						outbound: leg("BER", "LIS", "FR 1142", "2027-01-20"),
						inbound: leg("LIS", "BER", "FR 1143", "2027-01-27"),
					},
				],
			},
		);
		expect(request.url).toBe("https://api.parallel.ai/v1/flights/search");
		expect(request.body).toEqual({
			origins: ["BER", "HAM"],
			destinations: ["LIS"],
			departure_date: "2027-01-20",
			return_date: "2027-01-27",
			adults: 2,
			advanced_settings: { max_results: 20 },
		});
		expect(response.items).toEqual([
			{
				title: "BER→LIS / LIS→BER · FR 1142, FR 1143",
				url: "https://www.ryanair.com",
				price: 116,
				currency: "USD",
				times: "out 2027-01-20 11:35 → 2027-01-20 14:20, 3h 45m, nonstop; back 2027-01-27 11:35 → 2027-01-27 14:20, 3h 45m, nonstop",
				source: "Ryanair",
			},
		]);
	});

	it("searches hotels with dates and names the first offer's seller", async () => {
		const { response, request } = await lookup(
			{ kind: "hotels", location: "Lisbon Alfama", checkin: "2027-01-20", checkout: "2027-01-22" },
			{
				search_id: "search_4",
				results: [
					{
						url: "https://www.booking.com/hotel/pt/alfama.html",
						name: "Alfama Apartments",
						property_type: "vacation_rental",
						address: "Rua dos Remédios 3, Lisbon",
						latitude: 38.71144,
						longitude: -9.127705,
						hotel_class: 4,
						rating: "excellent",
						price_per_night: 76.63,
						total_price: 153.27,
						currency: "USD",
						offers: [{ seller: "Booking.com", price_per_night: 76.63 }],
						amenities: [],
					},
				],
			},
		);
		expect(request.url).toBe("https://api.parallel.ai/v1/hotels/search");
		expect(request.body).toEqual({
			location: "Lisbon Alfama",
			check_in_date: "2027-01-20",
			check_out_date: "2027-01-22",
			advanced_settings: { max_results: 10 },
		});
		expect(response.items).toEqual([
			{
				title: "Alfama Apartments",
				url: "https://www.booking.com/hotel/pt/alfama.html",
				description: "vacation rental · 4★ · total 153.27",
				price: 76.63,
				currency: "USD",
				rating: "excellent",
				address: "Rua dos Remédios 3, Lisbon",
				lat: 38.71144,
				lng: -9.127705,
				source: "Booking.com",
			},
		]);
	});

	it("searches images and links each to its page", async () => {
		const { response, request } = await lookup(
			{ kind: "images", query: "Brandenburg Gate night" },
			{
				results: [
					{
						title: "Brandenburg Gate at night",
						image_url: "https://example.com/gate.jpg",
						source_page_url: "https://example.com/gate.html",
						width: 1920,
						height: 1440,
					},
				],
			},
		);
		expect(request.url).toBe("https://api.parallel.ai/v1/images/search");
		expect(response.items).toEqual([
			{
				title: "Brandenburg Gate at night",
				url: "https://example.com/gate.jpg",
				description: "1920×1440",
				source: "https://example.com/gate.html",
			},
		]);
	});

	it("finds people with the entity search's minimum match limit and trims to the requested limit", async () => {
		const entities = ["Ada", "Grace", "Linus", "Ken", "Dennis"].map(name => ({
			name,
			url: `https://example.com/${name}`,
			description: `${name} profile`,
		}));
		const { response, request } = await lookup(
			{ kind: "entities", query: "early compiler authors", entity_type: "people", limit: 2 },
			{ entity_set_id: "entity_set_1", entities },
		);
		expect(request.url).toBe("https://api.parallel.ai/v1beta/findall/entity-search");
		expect(request.body).toEqual({ entity_type: "people", objective: "early compiler authors", match_limit: 5 });
		expect(response.requestId).toBe("entity_set_1");
		expect(response.items.map(item => item.title)).toEqual(["Ada", "Grace"]);
	});

	it("defaults entity search to companies", async () => {
		const { request } = await lookup({ kind: "entities", query: "vertical farming in Berlin" }, { entities: [] });
		expect(request.body.entity_type).toBe("companies");
	});

	it("rejects a flight search without a departure date before calling the API", async () => {
		const http = fixture({ results: [] });
		await expect(
			runLookup(
				{ kind: "flights", origin: "BER", destination: "LIS" },
				{ authStorage: storage("parallel-key"), fetch: http.fetch },
			),
		).rejects.toThrow('lookup kind "flights" needs `depart`');
		expect(http.fetch).not.toHaveBeenCalled();
	});

	it("reports the Parallel error detail", async () => {
		const http = fixture({ detail: "check_in_date must not be in the past" }, 422);
		await expect(
			runLookup(
				{ kind: "hotels", location: "Lisbon", checkin: "2020-01-01", checkout: "2020-01-02" },
				{ authStorage: storage("parallel-key"), fetch: http.fetch },
			),
		).rejects.toThrow("Parallel API error (422): check_in_date must not be in the past");
	});
});

describe("lookup backend selection", () => {
	it("names the key to set when no backend for the kind is configured", async () => {
		const http = fixture({ results: [] });
		await expect(
			runLookup({ kind: "places", query: "ramen" }, { authStorage: storage(undefined), fetch: http.fetch }),
		).rejects.toThrow(
			'No lookup backend for "places" is configured: set PARALLEL_API_KEY (Parallel) or SERPAPI_API_KEY (or /login serpapi) (SerpApi).',
		);
		expect(http.fetch).not.toHaveBeenCalled();
	});

	it("rejects an explicit backend that does not serve the kind", async () => {
		await expect(
			runLookup({ kind: "news", query: "omp", provider: "parallel" }, { authStorage: storage("k") }),
		).rejects.toThrow('Parallel does not serve lookup kind "news"');
	});

	it("rejects an explicit backend without a key instead of substituting another", async () => {
		await expect(
			runLookup({ kind: "places", query: "ramen", provider: "parallel" }, { authStorage: storage(undefined) }),
		).rejects.toThrow("Parallel is not configured: set PARALLEL_API_KEY.");
	});

	it("reports an explicit backend's HTTP failure as a lookup error, like the automatic path", async () => {
		const http = fixture({ detail: "query too long" }, 400);
		const failure = runLookup(
			{ kind: "places", query: "ramen", provider: "parallel" },
			{ authStorage: storage("parallel-key"), fetch: http.fetch },
		);
		await expect(failure).rejects.toBeInstanceOf(LookupError);
		await expect(failure).rejects.toThrow("Parallel API error (400): query too long");
	});

	it.each([
		[{ kind: "shopping", query: "usb-c hub site:amazon.de" }, "engine=amazon"],
		[{ kind: "places", query: "place_id:ChIJabc" }, "engine=google_maps_reviews"],
	] as const)("sends %o to SerpApi even when Parallel is configured and preferred", async (query, engine) => {
		const authStorage = storage("parallel-key");
		authStorage.keys.setRuntime("serpapi", "serpapi-key");
		const fetch = vi.fn<FetchImpl>(async input =>
			Response.json(String(input).startsWith("https://serpapi.com/") ? {} : { results: [] }),
		);
		const { response, failures } = await runLookup(query, { authStorage, fetch, preference: "parallel" });
		expect(response.provider).toBe("serpapi");
		expect(failures).toEqual([]);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(String(fetch.mock.calls[0]![0])).toContain(engine);
	});

	it.each([
		{ kind: "shopping", query: "usb-c hub site:amazon.de" },
		{ kind: "places", query: "place_id:ChIJabc" },
	] as const)("does not search %o on Parallel when SerpApi has no key", async query => {
		const http = fixture({ results: [{ name: "Unrelated" }] });
		const failure = runLookup(query, { authStorage: storage("parallel-key"), fetch: http.fetch });
		await expect(failure).rejects.toThrow(
			`This ${query.kind} query needs SerpApi, which is not configured: set SERPAPI_API_KEY (or /login serpapi) (SerpApi).`,
		);
		expect(http.fetch).not.toHaveBeenCalled();
	});

	it("does not fall back to Parallel when SerpApi fails on a query only it can interpret", async () => {
		const authStorage = storage("parallel-key");
		authStorage.keys.setRuntime("serpapi", "serpapi-key");
		const fetch = vi.fn<FetchImpl>(async input =>
			String(input).startsWith("https://serpapi.com/")
				? Response.json({ error: "Your account has run out of searches." }, { status: 429 })
				: Response.json({ results: [{ name: "Unrelated" }] }),
		);
		const failure = runLookup({ kind: "places", query: "place_id:ChIJabc" }, { authStorage, fetch });
		await expect(failure).rejects.toMatchObject({ name: "LookupError", provider: "serpapi", status: 429 });
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("keeps the HTTP status when the only backend tried fails", async () => {
		const authStorage = storage(undefined);
		authStorage.keys.setRuntime("serpapi", "serpapi-key");
		const fetch = vi.fn<FetchImpl>(async () =>
			Response.json({ error: "Your account has run out of searches." }, { status: 429 }),
		);
		const failure = runLookup({ kind: "news", query: "omp" }, { authStorage, fetch });
		await expect(failure).rejects.toMatchObject({
			name: "LookupError",
			provider: "serpapi",
			status: 429,
			message: expect.stringContaining("monthly search quota exhausted"),
		});
	});
});

describe("formatLookupResponse", () => {
	it("puts price, rating, link, contact, times and source on their own lines", () => {
		const text = formatLookupResponse({
			provider: "parallel",
			kind: "hotels",
			warnings: ["max_results reduced"],
			items: [
				{
					title: "Alfama Apartments",
					url: "https://example.com/h",
					price: 76.63,
					currency: "USD",
					rating: "excellent",
					address: "Rua 3",
					phone: "+351 1",
					times: "check-in 15:00",
					source: "Booking.com",
				},
			],
		});
		expect(text).toBe(
			[
				"Parallel · hotels · 1 result",
				"Warning: max_results reduced",
				"[1] Alfama Apartments · 76.63 USD · rating excellent",
				"    https://example.com/h",
				"    Rua 3 · +351 1",
				"    check-in 15:00",
				"    source: Booking.com",
			].join("\n"),
		);
	});
});
