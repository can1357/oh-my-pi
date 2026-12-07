import { afterAll, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { planSerpApiLookup, SerpApiLookupBackend } from "@oh-my-pi/pi-coding-agent/web/lookup/providers/serpapi";
import { LookupError, type LookupQuery } from "@oh-my-pi/pi-coding-agent/web/lookup/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("serpapi", "lookup-test-key");
afterAll(() => authStorage.close());

const backend = new SerpApiLookupBackend();

/**
 * What SerpApi returns for `json_restrictor`: each comma-separated path keeps only what it names. A path
 * walks `key` (object) or `key[]` (each array element) segments and may end in `{a,b}`, keeping those fields.
 */
function restrict(body: Record<string, unknown>, restrictor: string): Record<string, unknown> {
	const project = (value: unknown, path: string[]): unknown => {
		if (path.length === 0) return value;
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		const [segment, ...rest] = path;
		const fields = /^\{([^}]*)\}$/.exec(segment!)?.[1];
		if (fields !== undefined) {
			return Object.fromEntries(Object.entries(value).filter(([field]) => fields.split(",").includes(field)));
		}
		const [, key, each] = /^(\w+)(\[\])?$/.exec(segment!) ?? [];
		const found = Object.entries(value).find(([name]) => name === key);
		if (!found) return undefined;
		const child = found[1];
		return {
			[found[0]]: each && Array.isArray(child) ? child.map(element => project(element, rest)) : project(child, rest),
		};
	};
	const kept: Record<string, unknown> = {};
	for (const entry of restrictor.split(/,(?![^{]*\})/)) {
		Object.assign(kept, project(body, entry.trim().match(/\{[^}]*\}|[^.]+/g) ?? []));
	}
	return kept;
}

/** Run one lookup against a fetch that answers with `body`, restricted as SerpApi would; returns the response and the requested URL. */
async function lookup(query: LookupQuery, body: Record<string, unknown>, status = 200) {
	let url: URL | undefined;
	const fetch: FetchImpl = async input => {
		url = new URL(String(input));
		return Response.json(restrict(body, url.searchParams.get("json_restrictor") ?? ""), { status });
	};
	const response = await backend.lookup({ ...query, authStorage, fetch });
	return { response, url: url! };
}

describe("SerpApi lookup engine routing", () => {
	it.each([
		[{ kind: "places", query: "ramen", location: "Berlin" }, "google_maps"],
		[{ kind: "places", query: "place_id:ChIJabc" }, "google_maps_reviews"],
		[{ kind: "shopping", query: "usb-c hub" }, "google_shopping"],
		[{ kind: "shopping", query: "usb-c hub site:amazon.de" }, "amazon"],
		[{ kind: "hotels", location: "Lisbon", checkin: "2027-03-01", checkout: "2027-03-03" }, "google_hotels"],
		[{ kind: "images", query: "brutalist library" }, "google_images"],
		[{ kind: "jobs", query: "rust engineer" }, "google_jobs"],
		[{ kind: "events", query: "jazz", location: "Hamburg" }, "google_events"],
		[{ kind: "news", query: "ECB rates" }, "google_news"],
		[{ kind: "trends", query: "bun,deno" }, "google_trends"],
	] as const)("%o → %s", (query, engine) => {
		expect(planSerpApiLookup({ ...query, authStorage }).engine).toBe(engine);
	});

	it("sends reviews by id and Amazon keywords without the site directive", () => {
		expect(planSerpApiLookup({ kind: "places", query: "data_id:0x1:0x2", authStorage }).query).toEqual({
			data_id: "0x1:0x2",
		});
		expect(planSerpApiLookup({ kind: "shopping", query: "site:amazon.co.uk kettle", authStorage }).query).toEqual({
			k: "kettle",
			amazon_domain: "amazon.co.uk",
		});
	});

	it("maps a country code to gl and a place name to location for shopping", () => {
		expect(planSerpApiLookup({ kind: "shopping", query: "kettle", location: "DE", authStorage }).query).toMatchObject(
			{
				gl: "de",
				location: undefined,
			},
		);
		expect(
			planSerpApiLookup({ kind: "shopping", query: "kettle", location: "Austin, Texas", authStorage }).query,
		).toMatchObject({ gl: undefined, location: "Austin, Texas" });
	});

	it("plans a one-way flight with IATA codes and a round trip when return is set", () => {
		const oneWay = planSerpApiLookup({
			kind: "flights",
			origin: "fra",
			destination: "JFK,EWR",
			depart: "2027-02-10",
			authStorage,
		});
		expect(oneWay.query).toMatchObject({
			departure_id: "FRA",
			arrival_id: "JFK,EWR",
			type: 2,
			return_date: undefined,
		});
		const roundTrip = planSerpApiLookup({
			kind: "flights",
			origin: "FRA",
			destination: "JFK",
			depart: "2027-02-10",
			return: "2027-02-17",
			authStorage,
		});
		expect(roundTrip.query).toMatchObject({ type: 1, return_date: "2027-02-17" });
	});

	it.each([
		[{ kind: "flights", origin: "Frankfurt", destination: "JFK", depart: "2027-02-10" }, "IATA"],
		[{ kind: "flights", origin: "FRA", destination: "JFK" }, "depart"],
		[{ kind: "hotels", location: "Lisbon", checkin: "2027-03-01" }, "checkout"],
		[{ kind: "entities", query: "robotics startups" }, "does not serve"],
		[{ kind: "jobs" }, "needs `query`"],
	] as const)("rejects %o before any request", (query, message) => {
		expect(() => planSerpApiLookup({ ...query, authStorage })).toThrow(message);
	});
});

describe("SerpApi lookup request id", () => {
	it.each([
		{ kind: "places", query: "ramen", location: "Berlin" },
		{ kind: "places", query: "place_id:ChIJabc" },
		{ kind: "shopping", query: "usb-c hub" },
		{ kind: "shopping", query: "usb-c hub site:amazon.de" },
		{ kind: "flights", origin: "FRA", destination: "JFK", depart: "2027-02-10" },
		{ kind: "hotels", location: "Lisbon", checkin: "2027-03-01", checkout: "2027-03-03" },
		{ kind: "images", query: "brutalist library" },
		{ kind: "jobs", query: "rust engineer" },
		{ kind: "events", query: "jazz" },
		{ kind: "news", query: "ECB rates" },
		{ kind: "trends", query: "bun,deno" },
	] as const)("keeps the SerpApi search id through the json_restrictor for %o", async query => {
		const { response } = await lookup(query, {
			search_metadata: { id: "6750f0c2", status: "Success", raw_html_file: "https://serpapi.com/x.html" },
		});
		expect(response.requestId).toBe("6750f0c2");
	});
});

describe("SerpApi lookup normalization", () => {
	it("normalizes jobs with the first apply link and caps at limit", async () => {
		const job = (title: string) => ({
			title,
			company_name: "Acme",
			location: "Berlin",
			via: "LinkedIn",
			share_link: "https://www.google.com/search?ibp=htl;jobs#x",
			apply_options: [{ title: "Acme", link: `https://acme.example/jobs/${title}` }],
			detected_extensions: { posted_at: "3 days ago", schedule_type: "Full-time" },
		});
		const { response, url } = await lookup(
			{ kind: "jobs", query: "rust engineer", location: "Berlin", limit: 1 },
			{ jobs_results: [job("a"), job("b")], search_metadata: { id: "abc" } },
		);
		expect(url.searchParams.get("engine")).toBe("google_jobs");
		expect(url.searchParams.get("location")).toBe("Berlin");
		expect(url.searchParams.get("json_restrictor")).toContain("jobs_results");
		expect(response).toMatchObject({ provider: "serpapi", kind: "jobs", requestId: "abc" });
		expect(response.items).toHaveLength(1);
		expect(response.items[0]).toMatchObject({
			title: "a at Acme",
			url: "https://acme.example/jobs/a",
			address: "Berlin",
			times: "3 days ago",
			source: "Acme",
		});
	});

	it("normalizes events with venue, joined address and date text", async () => {
		const { response, url } = await lookup(
			{ kind: "events", query: "jazz", location: "Hamburg" },
			{
				events_results: [
					{
						title: "Late Jazz",
						date: { start_date: "Dec 12", when: "Fri, Dec 12, 8 PM" },
						address: ["Elbphilharmonie", "Platz der Deutschen Einheit 1, Hamburg"],
						link: "https://tickets.example/late-jazz",
						venue: { name: "Elbphilharmonie", rating: 4.8, reviews: 1200 },
					},
					{
						title: "Cotton Session",
						date: { start_date: "Dec 9", when: "Dec 9, 8:00 PM" },
						ticket_info: [{ source: "Eventim", link: "https://eventim.example/cotton" }],
						venue: { name: "Cotton Club", link: "https://www.google.com/search?q=Cotton+Club" },
					},
					{ title: "Jam", venue: { name: "Cotton Club" } },
				],
			},
		);
		expect(url.searchParams.get("q")).toBe("jazz in Hamburg");
		expect(response.items[0]).toMatchObject({
			title: "Late Jazz",
			times: "Fri, Dec 12, 8 PM",
			address: "Elbphilharmonie, Platz der Deutschen Einheit 1, Hamburg",
			source: "Elbphilharmonie",
			rating: 4.8,
		});
		// Google lists many events without a page of their own.
		expect(response.items.slice(1).map(item => item.url)).toEqual([
			"https://eventim.example/cotton",
			"https://www.google.com/search?q=Jam+Cotton+Club&ibp=htl%3Bevents",
		]);
	});

	it("returns trends newest first and warns when location is not a country code", async () => {
		const { response, url } = await lookup(
			{ kind: "trends", query: "bun", location: "Berlin" },
			{
				interest_over_time: {
					timeline_data: [
						{ date: "Nov 23 – 29, 2026", values: [{ query: "bun", value: "61", extracted_value: 61 }] },
						{ date: "Nov 30 – Dec 6, 2026", values: [{ query: "bun", value: "74", extracted_value: 74 }] },
					],
				},
			},
		);
		expect(url.searchParams.get("geo")).toBeNull();
		expect(response.items.map(item => item.title)).toEqual([
			"Nov 30 – Dec 6, 2026: bun: 74",
			"Nov 23 – 29, 2026: bun: 61",
		]);
		expect(response.items[0].url).toStartWith("https://trends.google.com/trends/explore?");
		expect(response.warnings?.[0]).toContain("Berlin");
	});

	it("labels a round trip's flights as outbound only and keeps both dates in the fallback link", async () => {
		const flight = {
			flights: [
				{
					airline: "Lufthansa",
					flight_number: "LH 400",
					departure_airport: { id: "FRA", time: "2027-02-10 10:00" },
					arrival_airport: { id: "JFK", time: "2027-02-10 12:45" },
				},
			],
			total_duration: 525,
			price: 812,
			type: "Round trip",
			departure_token: "WyJ0b2tlbiJd",
		};
		const roundTrip = { kind: "flights", origin: "FRA", destination: "JFK", depart: "2027-02-10" } as const;
		const { response, url } = await lookup({ ...roundTrip, return: "2027-02-17" }, { best_flights: [flight] });
		expect(url.searchParams.get("type")).toBe("1");
		expect(response.warnings).toEqual([expect.stringContaining("outbound flights on 2027-02-10 only")]);
		expect(response.warnings?.[0]).toContain("Return flights on 2027-02-17");
		expect(response.items).toEqual([
			expect.objectContaining({ title: "Lufthansa LH 400 FRA → JFK, nonstop", price: 812, currency: "USD" }),
		]);
		expect(decodeURIComponent(response.items[0]!.url)).toContain("on 2027-02-10 returning 2027-02-17");

		const { response: oneWay } = await lookup(roundTrip, { best_flights: [flight] });
		expect(oneWay.warnings).toBeUndefined();
	});

	it("prices Amazon China results in CNY", async () => {
		const { response, url } = await lookup(
			{ kind: "shopping", query: "kettle site:amazon.cn" },
			{ organic_results: [{ title: "Kettle", link: "https://www.amazon.cn/dp/B0Z", extracted_price: 129 }] },
		);
		expect(url.searchParams.get("amazon_domain")).toBe("amazon.cn");
		expect(response.items).toEqual([expect.objectContaining({ title: "Kettle", price: 129, currency: "CNY" })]);
	});

	it("normalizes Amazon results with the domain's currency", async () => {
		const { response, url } = await lookup(
			{ kind: "shopping", query: "usb-c hub site:amazon.de" },
			{
				organic_results: [
					{
						title: "Hub",
						link: "https://www.amazon.de/dp/B0X",
						price: "29,99 €",
						extracted_price: 29.99,
						rating: 4.5,
						reviews: 812,
						asin: "B0X",
					},
					{ title: "No link", asin: "B0Y" },
				],
			},
		);
		expect(url.searchParams.get("k")).toBe("usb-c hub");
		expect(url.searchParams.get("amazon_domain")).toBe("amazon.de");
		expect(response.items).toEqual([
			expect.objectContaining({
				title: "Hub",
				price: 29.99,
				currency: "EUR",
				rating: 4.5,
				reviews: 812,
				source: "Amazon",
			}),
			expect.objectContaining({ title: "No link", url: "https://www.amazon.de/dp/B0Y", price: undefined }),
		]);
	});

	it("normalizes Google Maps reviews with author, rating and text", async () => {
		const { response } = await lookup(
			{ kind: "places", query: "place_id:ChIJabc" },
			{
				place_info: { title: "Cafe Uno", address: "Main St 1" },
				reviews: [
					{
						link: "https://www.google.com/maps/reviews/data=1",
						rating: 4,
						iso_date: "2026-11-30T10:00:00Z",
						snippet: "Short",
						extracted_snippet: { original: "Great coffee, slow service." },
						user: { name: "Ada" },
					},
				],
			},
		);
		expect(response.items[0]).toMatchObject({
			title: "Ada, 4/5",
			description: "Great coffee, slow service.",
			rating: 4,
			address: "Main St 1",
			times: "2026-11-30T10:00:00Z",
			source: "Google Maps reviews of Cafe Uno",
		});
	});

	it("reports an exhausted plan as a LookupError with the HTTP status", async () => {
		const error = await lookup(
			{ kind: "news", query: "ECB" },
			{ error: "Your account has run out of searches." },
			429,
		).catch(caught => caught);
		expect(error).toBeInstanceOf(LookupError);
		expect(error).toMatchObject({ provider: "serpapi", status: 429 });
		expect(error.message).toContain("quota exhausted");
	});
});
