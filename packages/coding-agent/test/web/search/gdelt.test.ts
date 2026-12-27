import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { resetGdeltRequestSlotsForTests, searchGdelt } from "@oh-my-pi/pi-coding-agent/web/search/providers/gdelt";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
const gdeltModel = modelRegistry.find("web", "gdelt")!;

afterAll(() => {
	authStorage.close();
});

/** Serves `body` (JSON for objects, text otherwise) and records every request URL. */
function captureFetch(body: unknown = { articles: [] }, status = 200) {
	const urls: URL[] = [];
	const fetchMock: FetchImpl = input => {
		urls.push(new URL(typeof input === "string" ? input : input.toString()));
		return Promise.resolve(
			typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status }),
		);
	};
	return { fetchMock, urls };
}

function makeParams(query: string, fetch: FetchImpl): SearchParams {
	return {
		query,
		authStorage,
		model: gdeltModel,
		modelRegistry,
		systemPrompt: "GDELT search test prompt",
		fetch,
	};
}

/** Settle every pending promise continuation; `setImmediate` stays real under fake timers. */
function drainPending(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

describe("GDELT search provider", () => {
	beforeEach(() => {
		resetGdeltRequestSlotsForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("maps phrases, exclusions, OR groups, sites, and date bounds onto DOC API parameters", async () => {
		const capture = captureFetch();

		await searchGdelt({
			...makeParams(
				'"rate cut" (ecb OR fed) -crypto intitle:inflation site:reuters.com site:apnews.com/hub -site:example.com -site:ft.com/sports after:2026-11-01 before:2026-11-08',
				capture.fetchMock,
			),
			recency: "day",
			limit: 7,
		});

		expect(capture.urls.map(url => url.origin + url.pathname)).toEqual([
			"https://api.gdeltproject.org/api/v2/doc/doc",
		]);
		expect(Object.fromEntries(capture.urls[0]!.searchParams)).toEqual({
			query: '"rate cut" (ecb OR fed) -crypto inflation (domain:reuters.com OR domain:apnews.com) -domain:example.com',
			mode: "artlist",
			format: "json",
			sort: "hybridrel",
			maxrecords: "7",
			startdatetime: "20261101000000",
			enddatetime: "20261108000000",
		});
	});

	it.each([
		["day", "1d"],
		["week", "1w"],
		["month", "1m"],
		["year", "3m"],
	] as const)("maps recency %s to timespan %s when the query has no date bound", async (recency, timespan) => {
		const capture = captureFetch();

		await searchGdelt({ ...makeParams("semiconductor export controls", capture.fetchMock), recency });

		const params = capture.urls[0]!.searchParams;
		expect(params.get("timespan")).toBe(timespan);
		expect(params.has("startdatetime")).toBe(false);
	});

	it("searches a site-only query by domain", async () => {
		const capture = captureFetch();

		await searchGdelt(makeParams("site:bbc.co.uk", capture.fetchMock));

		expect(capture.urls[0]!.searchParams.get("query")).toBe("domain:bbc.co.uk");
	});

	it("rejects a query with neither keywords nor a site without calling GDELT", async () => {
		const capture = captureFetch();

		await expect(searchGdelt(makeParams("after:2026-11-01", capture.fetchMock))).rejects.toMatchObject({
			provider: "gdelt",
			status: 400,
		});
		expect(capture.urls).toHaveLength(0);
	});

	it("maps articles to sources with origin and first-seen time, skipping articles without a URL", async () => {
		const capture = captureFetch({
			articles: [
				{
					url: "https://www.reuters.com/markets/ecb-cut",
					title: "  ECB   cuts rates  ",
					seendate: "20261206T143000Z",
					domain: "reuters.com",
					sourcecountry: "United States",
					language: "English",
				},
				{ title: "No link" },
				{ url: "https://example.org/untitled", seendate: "not a date" },
			],
		});

		const result = await searchGdelt(makeParams("ecb rates", capture.fetchMock));

		expect(result.provider).toBe("gdelt");
		expect(result.sources).toMatchObject([
			{
				title: "ECB cuts rates",
				url: "https://www.reuters.com/markets/ecb-cut",
				snippet: "reuters.com · United States · English · first seen 2026-12-06T14:30:00Z",
			},
			{ title: "https://example.org/untitled", url: "https://example.org/untitled", snippet: undefined },
		]);
		// Crawl time is not publication time: age display and date constraints must not read it.
		expect(result.sources[0]).not.toHaveProperty("publishedDate");
	});

	it("reports GDELT's plain-text query rejection as a 400", async () => {
		const capture = captureFetch("The specified phrase is too short.");

		const error = await searchGdelt(makeParams('"ab"', capture.fetchMock)).catch(err => err);

		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({ provider: "gdelt", status: 400 });
		expect(error.message).toContain("The specified phrase is too short.");
	});

	it.each([
		["a truncated JSON body", '{"articles":[{"url":"https://example.org/a"'],
		["articles that are not a list", { articles: {} }],
		["a null article", { articles: [null] }],
	])("reports %s as a malformed 502 reply", async (_name, body) => {
		const capture = captureFetch(body);

		await expect(searchGdelt(makeParams("ukraine", capture.fetchMock))).rejects.toMatchObject({
			provider: "gdelt",
			status: 502,
		});
	});

	it("reports the five-second throttle as a 429", async () => {
		const capture = captureFetch("Please limit requests to one every 5 seconds.", 429);

		await expect(searchGdelt(makeParams("ukraine", capture.fetchMock))).rejects.toMatchObject({
			provider: "gdelt",
			status: 429,
		});
	});

	it("waits only on requests actually sent, not on queued searches that were aborted", async () => {
		const start = Date.UTC(2026, 11, 6, 12);
		vi.useFakeTimers({ now: start });
		// Bun's fake timers do not drive `scheduler.wait`, which paces the queue; run it on the faked `setTimeout`.
		vi.spyOn(scheduler, "wait").mockImplementation(ms => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, ms);
			return promise;
		});
		const capture = captureFetch();
		await searchGdelt(makeParams("ukraine", capture.fetchMock));

		const cancel = new AbortController();
		const queued = [
			searchGdelt({ ...makeParams("gaza", capture.fetchMock), signal: cancel.signal }),
			searchGdelt({ ...makeParams("sudan", capture.fetchMock), signal: cancel.signal }),
		];
		cancel.abort();
		expect((await Promise.allSettled(queued)).map(result => result.status)).toEqual(["rejected", "rejected"]);

		vi.advanceTimersByTime(4_900);
		const next = searchGdelt(makeParams("taiwan", capture.fetchMock));
		await drainPending();
		expect(capture.urls).toHaveLength(1);

		vi.advanceTimersByTime(100);
		await drainPending();
		expect(capture.urls.map(url => url.searchParams.get("query"))).toEqual(["ukraine", "taiwan"]);
		await next;
	});
});
