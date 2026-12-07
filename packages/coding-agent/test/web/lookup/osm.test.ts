import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { runLookup } from "@oh-my-pi/pi-coding-agent/web/lookup";
import { OsmLookupBackend, resetOsmStateForTests } from "@oh-my-pi/pi-coding-agent/web/lookup/providers/osm";
import { LookupError, type LookupQuery } from "@oh-my-pi/pi-coding-agent/web/lookup/types";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
const backend = new OsmLookupBackend();
const savedEnv = {
	NOMINATIM_URL: Bun.env.NOMINATIM_URL,
	OVERPASS_URL: Bun.env.OVERPASS_URL,
	PARALLEL_API_KEY: Bun.env.PARALLEL_API_KEY,
};

afterAll(() => {
	authStorage.close();
});

interface Captured {
	url: URL;
	method: string;
	body?: string;
	userAgent: string | null;
	at: number;
}

/** Answers Nominatim geocoding (`limit=1`), Nominatim search, and Overpass with the given payloads; records every request. */
function osmFetch(replies: { area?: unknown; places?: unknown; overpass?: unknown }) {
	const requests: Captured[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input.toString());
		requests.push({
			url,
			method: init?.method ?? "GET",
			body: init?.body === undefined ? undefined : String(init.body),
			userAgent: new Headers(init?.headers).get("User-Agent"),
			at: Date.now(),
		});
		if (url.pathname.endsWith("/interpreter")) return Response.json(replies.overpass ?? { elements: [] });
		return Response.json(url.searchParams.get("limit") === "1" ? (replies.area ?? []) : (replies.places ?? []));
	};
	return { fetch, requests };
}

const MITTE = {
	osm_type: "relation",
	osm_id: 3133637,
	name: "Berlin-Mitte",
	display_name: "Berlin-Mitte, Berlin, Deutschland",
	boundingbox: ["52.4987207", "52.5676686", "13.3015376", "13.4294017"],
};

const COFFEE_ROOM = {
	osm_type: "node",
	osm_id: 3670473949,
	lat: "52.5297886",
	lon: "13.4152952",
	category: "amenity",
	type: "cafe",
	name: "Coffee Room",
	display_name: "Coffee Room, 30, Saarbrücker Straße, Prenzlauer Berg, Berlin, 10405, Deutschland",
	extratags: {
		"contact:phone": "+49 30 48620338",
		opening_hours: "Mo-Fr 08:00-18:00; Sa 10:00-18:00; Su,PH off",
		"contact:website": "https://www.coffeeroom.berlin/",
	},
};

function places(query: Omit<LookupQuery, "kind">, fetch: FetchImpl) {
	return backend.lookup({ kind: "places", ...query, authStorage, fetch });
}

describe("OpenStreetMap lookup backend", () => {
	beforeEach(() => {
		resetOsmStateForTests();
		// A self-hosted Nominatim skips the public instance's one-second spacing.
		Bun.env.NOMINATIM_URL = "https://nominatim.example/";
		delete Bun.env.OVERPASS_URL;
	});

	afterEach(() => {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	it("geocodes the location, then searches the query inside its bounding box", async () => {
		const http = osmFetch({ area: [MITTE], places: [COFFEE_ROOM] });

		const response = await places({ query: "cafe", location: "Berlin Mitte", limit: 5 }, http.fetch);

		expect(http.requests.map(({ url }) => [url.origin + url.pathname, Object.fromEntries(url.searchParams)])).toEqual(
			[
				["https://nominatim.example/search", { format: "jsonv2", q: "Berlin Mitte", limit: "1" }],
				[
					"https://nominatim.example/search",
					{
						format: "jsonv2",
						q: "cafe",
						limit: "5",
						extratags: "1",
						addressdetails: "0",
						viewbox: "13.3015376,52.5676686,13.4294017,52.4987207",
						bounded: "1",
					},
				],
			],
		);
		expect(http.requests.every(({ userAgent }) => userAgent === USER_AGENT)).toBe(true);
		expect(response).toEqual({
			provider: "osm",
			kind: "places",
			items: [
				{
					title: "Coffee Room",
					url: "https://www.openstreetmap.org/node/3670473949",
					description: "cafe (amenity) · https://www.coffeeroom.berlin/",
					address: COFFEE_ROOM.display_name,
					lat: 52.5297886,
					lng: 13.4152952,
					phone: "+49 30 48620338",
					times: "Mo-Fr 08:00-18:00; Sa 10:00-18:00; Su,PH off",
					source: "OpenStreetMap",
				},
			],
		});
	});

	it("searches the query alone when no location is given", async () => {
		const http = osmFetch({ places: [{ ...MITTE, category: "boundary", type: "political" }] });

		const response = await places({ query: "Berlin-Mitte" }, http.fetch);

		expect(http.requests.map(({ url }) => url.searchParams.get("q"))).toEqual(["Berlin-Mitte"]);
		expect(response.items.map(item => [item.title, item.url, item.description])).toEqual([
			["Berlin-Mitte", "https://www.openstreetmap.org/relation/3133637", "political (boundary)"],
		]);
	});

	it("falls back to an Overpass tag search over the box when Nominatim finds nothing", async () => {
		const http = osmFetch({
			area: [MITTE],
			places: [],
			overpass: {
				elements: [
					{
						type: "way",
						id: 42,
						center: { lat: 52.52, lon: 13.4 },
						tags: {
							amenity: "cafe",
							cuisine: "coffee_shop;cake",
							"addr:street": "Oderberger Straße",
							"addr:housenumber": "31",
							"addr:postcode": "10435",
							"addr:city": "Berlin",
						},
					},
				],
			},
		});

		const response = await places({ query: 'coffee "shop', location: "Berlin Mitte" }, http.fetch);

		const overpass = http.requests[2]!;
		expect([overpass.url.href, overpass.method]).toEqual(["https://overpass-api.de/api/interpreter", "POST"]);
		expect(new URLSearchParams(overpass.body).get("data")).toBe(
			'[out:json][timeout:25];nwr[~"^(name|brand|amenity|shop|cuisine|tourism|leisure|craft|office|healthcare)$"~"coffee[ _-]\\"shop",i](52.4987207,13.3015376,52.5676686,13.4294017);out center tags 10;',
		);
		expect(response.items).toEqual([
			{
				title: "cafe (amenity)",
				url: "https://www.openstreetmap.org/way/42",
				description: "cafe (amenity) · coffee_shop, cake",
				address: "Oderberger Straße 31, 10435 Berlin",
				lat: 52.52,
				lng: 13.4,
				phone: undefined,
				times: undefined,
				source: "OpenStreetMap",
			},
		]);
	});

	it("skips the Overpass search for a location larger than a city and says why", async () => {
		const germany = { ...MITTE, boundingbox: ["47.27", "55.09", "5.87", "15.04"] };
		const http = osmFetch({ area: [germany], places: [] });

		const response = await places({ query: "vegan ramen", location: "Germany" }, http.fetch);

		expect(http.requests).toHaveLength(2);
		expect(response.items).toEqual([]);
		expect(response.warnings?.[0]).toContain('"Germany" is too large');
	});

	it("widens a point-sized location such as an address to search around it", async () => {
		const house = {
			osm_type: "node",
			osm_id: 3901335172,
			display_name: "31, Oderberger Straße, Prenzlauer Berg, Berlin, 10435, Deutschland",
			boundingbox: ["52.5404131", "52.5405131", "13.4051369", "13.4052369"],
		};
		const http = osmFetch({ area: [house], places: [] });

		await places({ query: "cafe", location: "Oderberger Straße 31, Berlin" }, http.fetch);

		// Nominatim's viewbox is west,north,east,south; Overpass's bbox is south,west,north,east.
		const viewbox = http.requests[1]!.url.searchParams.get("viewbox")!.split(",").map(Number);
		const data = new URLSearchParams(http.requests[2]!.body).get("data")!;
		const overpassBox = /\(([^)]+)\);out/.exec(data)![1]!.split(",").map(Number);
		expect(viewbox.map(value => value.toFixed(7))).toEqual(["13.3951869", "52.5504631", "13.4151869", "52.5304631"]);
		expect(overpassBox.map(value => value.toFixed(7))).toEqual([
			"52.5304631",
			"13.3951869",
			"52.5504631",
			"13.4151869",
		]);
	});

	it("reports a location Nominatim cannot find", async () => {
		const http = osmFetch({ area: [] });

		await expect(places({ query: "cafe", location: "Atlantis" }, http.fetch)).rejects.toMatchObject({
			provider: "osm",
			status: 404,
			message: 'OpenStreetMap could not find the location "Atlantis".',
		});
	});

	it("reports an Overpass runtime error instead of an empty result", async () => {
		const http = osmFetch({
			area: [MITTE],
			overpass: { elements: [], remark: 'runtime error: Query timed out in "query" at line 1 after 25 seconds.' },
		});

		const error = await places({ query: "ramen", location: "Berlin Mitte" }, http.fetch).catch(err => err);

		expect(error).toBeInstanceOf(LookupError);
		expect(error.message).toContain("Overpass error: runtime error: Query timed out");
	});

	it("answers a repeated lookup from the cache", async () => {
		const http = osmFetch({ area: [MITTE], places: [COFFEE_ROOM] });

		await places({ query: "cafe", location: "Berlin Mitte" }, http.fetch);
		const again = await places({ query: "cafe", location: "Berlin Mitte" }, http.fetch);

		expect(http.requests).toHaveLength(2);
		expect(again.items.map(item => item.title)).toEqual(["Coffee Room"]);
	});

	it("spaces requests to the public Nominatim instance at least a second apart", async () => {
		delete Bun.env.NOMINATIM_URL;
		const http = osmFetch({ area: [MITTE], places: [COFFEE_ROOM] });

		await places({ query: "cafe", location: "Berlin Mitte" }, http.fetch);

		expect(http.requests.map(({ url }) => url.origin)).toEqual([
			"https://nominatim.openstreetmap.org",
			"https://nominatim.openstreetmap.org",
		]);
		expect(http.requests[1]!.at - http.requests[0]!.at).toBeGreaterThanOrEqual(1_000);
	});

	it("answers places through runLookup when no Parallel key is set", async () => {
		delete Bun.env.PARALLEL_API_KEY;
		const http = osmFetch({ places: [COFFEE_ROOM] });

		const outcome = await runLookup(
			{ kind: "places", query: "Coffee Room Berlin" },
			{ authStorage, fetch: http.fetch },
		);

		expect(outcome.response.provider).toBe("osm");
		expect(outcome.response.items.map(item => item.title)).toEqual(["Coffee Room"]);
	});
});
