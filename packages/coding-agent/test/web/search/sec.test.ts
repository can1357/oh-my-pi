import { afterAll, afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchSecEdgar } from "@oh-my-pi/pi-coding-agent/web/search/providers/sec";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
const secModel = modelRegistry.find("web", "sec")!;
const userAgentEnv = Bun.env.SEC_EDGAR_USER_AGENT;

afterAll(() => {
	authStorage.close();
});

/** Serves `body` as JSON (or text) and records every request. */
function captureFetch(body: unknown = { hits: { hits: [] } }, status = 200) {
	const requests: { url: URL; headers: Headers }[] = [];
	const fetchMock: FetchImpl = (input, init) => {
		requests.push({
			url: new URL(typeof input === "string" ? input : input.toString()),
			headers: new Headers(init?.headers),
		});
		return Promise.resolve(
			typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status }),
		);
	};
	return { fetchMock, requests };
}

function makeParams(query: string, fetch: FetchImpl): SearchParams {
	return {
		query,
		authStorage,
		model: secModel,
		modelRegistry,
		systemPrompt: "SEC EDGAR search test prompt",
		fetch,
	};
}

describe("SEC EDGAR full-text search provider", () => {
	afterEach(() => {
		setSystemTime();
		if (userAgentEnv === undefined) delete Bun.env.SEC_EDGAR_USER_AGENT;
		else Bun.env.SEC_EDGAR_USER_AGENT = userAgentEnv;
	});

	it("maps phrases, exclusions, OR groups, field directives, and date bounds onto the EDGAR query", async () => {
		const capture = captureFetch();

		await searchSecEdgar(
			makeParams(
				'"going concern" (bitcoin OR ethereum) -lithium intitle:mining site:sec.gov after:2026-01-01 before:2026-07-01',
				capture.fetchMock,
			),
		);

		expect(capture.requests.map(({ url }) => url.origin + url.pathname)).toEqual([
			"https://efts.sec.gov/LATEST/search-index",
		]);
		expect(Object.fromEntries(capture.requests[0]!.url.searchParams)).toEqual({
			q: '"going concern" bitcoin OR ethereum -lithium mining',
			dateRange: "custom",
			startdt: "2026-01-01",
			enddt: "2026-06-30",
		});
	});

	it("sends OR alternatives without parentheses, which EDGAR would require as text next to a phrase", async () => {
		const capture = captureFetch();

		await searchSecEdgar(
			makeParams('("going concern" OR "substantial doubt") site:sec.gov/Archives', capture.fetchMock),
		);

		expect(capture.requests[0]!.url.searchParams.get("q")).toBe('"going concern" OR "substantial doubt"');
	});

	it("excludes filings whose text matches -intext:, a multi-word value as one phrase", async () => {
		const capture = captureFetch();

		await searchSecEdgar(
			makeParams(
				'merger -intext:bitcoin -intext:"digital assets" intext:tender site:sec.gov/Archives',
				capture.fetchMock,
			),
		);

		expect(capture.requests[0]!.url.searchParams.get("q")).toBe('merger tender -bitcoin -"digital assets"');
	});

	it("bounds filing dates by recency when the query has no date directive", async () => {
		setSystemTime(new Date("2026-12-07T15:00:00Z"));
		const capture = captureFetch();

		await searchSecEdgar({ ...makeParams("cybersecurity incident", capture.fetchMock), recency: "week" });

		expect(Object.fromEntries(capture.requests[0]!.url.searchParams)).toEqual({
			q: "cybersecurity incident",
			dateRange: "custom",
			startdt: "2026-11-30",
			enddt: "2026-12-07",
		});
	});

	it("starts a before-only window at the first indexed filing date", async () => {
		const capture = captureFetch();

		await searchSecEdgar(makeParams("tariff before:2010-01-01", capture.fetchMock));

		const params = capture.requests[0]!.url.searchParams;
		expect([params.get("startdt"), params.get("enddt")]).toEqual(["2001-01-01", "2009-12-31"]);
	});

	it("identifies itself with SEC_EDGAR_USER_AGENT, else the omp user agent", async () => {
		const capture = captureFetch();

		delete Bun.env.SEC_EDGAR_USER_AGENT;
		await searchSecEdgar(makeParams("revenue", capture.fetchMock));
		Bun.env.SEC_EDGAR_USER_AGENT = "Example Research ops@example.com";
		await searchSecEdgar(makeParams("revenue", capture.fetchMock));

		expect(capture.requests.map(({ headers }) => headers.get("User-Agent"))).toEqual([
			USER_AGENT,
			"Example Research ops@example.com",
		]);
	});

	it.each(["site:sec.gov after:2026-01-01", "-bitcoin -intext:lithium site:sec.gov/Archives"])(
		"rejects a query without keywords before calling EDGAR: %s",
		async query => {
			const capture = captureFetch();

			await expect(searchSecEdgar(makeParams(query, capture.fetchMock))).rejects.toMatchObject({
				provider: "sec",
				status: 400,
			});
			expect(capture.requests).toHaveLength(0);
		},
	);

	it("links each hit's archive document and describes the filer, form, and filing", async () => {
		const capture = captureFetch({
			hits: {
				hits: [
					{
						_id: "0000320193-26-000123:aapl-20260926.htm",
						_source: {
							ciks: ["0000320193"],
							display_names: ["Apple Inc.  (AAPL)  (CIK 0000320193)"],
							adsh: "0000320193-26-000123",
							form: "10-K",
							file_type: "10-K",
							file_description: "FORM 10-K",
							file_date: "2026-10-30",
							period_ending: "2026-09-26",
							biz_locations: ["Cupertino, CA"],
						},
					},
					{
						_id: "0001104659-26-000777:tm2627811d1_ex99-1.htm",
						_source: {
							ciks: ["0001318605"],
							display_names: ["Tesla, Inc.  (TSLA)  (CIK 0001318605)"],
							adsh: "0001104659-26-000777",
							form: "8-K",
							file_type: "EX-99.1",
							file_date: "2026-10-22",
						},
					},
					{ _id: "missing-source" },
				],
			},
		});

		const result = await searchSecEdgar(makeParams("services revenue", capture.fetchMock));

		expect(result.provider).toBe("sec");
		expect(result.sources).toMatchObject([
			{
				title: "Apple Inc. (AAPL): 10-K",
				url: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000123/aapl-20260926.htm",
				snippet: "FORM 10-K · period ending 2026-09-26 · filed 2026-10-30 · Cupertino, CA",
				publishedDate: "2026-10-30",
			},
			{
				title: "Tesla, Inc. (TSLA): 8-K EX-99.1",
				url: "https://www.sec.gov/Archives/edgar/data/1318605/000110465926000777/tm2627811d1_ex99-1.htm",
				snippet: "filed 2026-10-22",
			},
		]);
	});

	it("caps the sources at the requested count", async () => {
		const hit = (index: number) => ({
			_id: `0000000001-26-00000${index}:doc${index}.htm`,
			_source: { ciks: ["0000000001"], adsh: `0000000001-26-00000${index}`, form: "8-K" },
		});
		const capture = captureFetch({ hits: { hits: [1, 2, 3, 4].map(hit) } });

		const result = await searchSecEdgar({ ...makeParams("merger", capture.fetchMock), limit: 2 });

		expect(result.sources.map(source => source.url)).toEqual([
			"https://www.sec.gov/Archives/edgar/data/1/000000000126000001/doc1.htm",
			"https://www.sec.gov/Archives/edgar/data/1/000000000126000002/doc2.htm",
		]);
	});

	it.each([
		["one filer", "site:sec.gov/Archives/edgar/data/320193", "0000320193"],
		[
			"several filers",
			"site:sec.gov/Archives/edgar/data/320193 site:www.sec.gov/Archives/edgar/data/1318605/000110465926000777",
			"0000320193,0001318605",
		],
		["a filer and all filings", "site:sec.gov/Archives/edgar/data/320193 site:sec.gov/Archives", null],
	])("limits EDGAR to the filers whose archive directories scope the query: %s", async (_name, sites, ciks) => {
		const capture = captureFetch();

		await searchSecEdgar(makeParams(`revenue ${sites}`, capture.fetchMock));

		expect(capture.requests[0]!.url.searchParams.get("q")).toBe("revenue");
		expect(capture.requests[0]!.url.searchParams.get("ciks")).toBe(ciks);
	});

	it.each([
		["one filer", "site:sec.gov/Archives/edgar/data/1318605"],
		[
			"another filing of the first filer, and the second filer",
			"site:sec.gov/Archives/edgar/data/1408356/000156459016021389 site:sec.gov/Archives/edgar/data/1318605",
		],
		[
			"another filing of the first filer, and this filing under the second",
			"site:sec.gov/Archives/edgar/data/1408356/000156459016021389 site:sec.gov/Archives/edgar/data/1318605/000119312516747978",
		],
	])("links a joint filing under the filer whose directory is in scope: %s", async (_name, sites) => {
		const capture = captureFetch({
			hits: {
				total: { value: 473, relation: "eq" },
				hits: [
					{
						_id: "0001193125-16-747978:d273228d425.htm",
						_source: {
							ciks: ["0001408356", "0001318605"],
							display_names: ["SOLARCITY CORP  (CIK 0001408356)", "TESLA MOTORS INC  (TSLA)  (CIK 0001318605)"],
							adsh: "0001193125-16-747978",
							form: "425",
							biz_locations: ["San Mateo, CA", "Palo Alto, CA"],
						},
					},
				],
			},
		});

		const result = await searchSecEdgar(makeParams(`merger ${sites}`, capture.fetchMock));

		expect(result.sources).toMatchObject([
			{
				title: "TESLA MOTORS INC (TSLA): 425",
				url: "https://www.sec.gov/Archives/edgar/data/1318605/000119312516747978/d273228d425.htm",
				snippet: "Palo Alto, CA",
			},
		]);
	});

	it("does not link a joint filing under a filer whose CIK only starts with the requested one", async () => {
		const capture = captureFetch({
			hits: {
				hits: [
					{
						_id: "0000000001-26-000001:merger.htm",
						_source: { ciks: ["0001318605", "0000001318"], adsh: "0000000001-26-000001", form: "425" },
					},
				],
			},
		});

		const result = await searchSecEdgar(
			makeParams("merger site:sec.gov/Archives/edgar/data/1318", capture.fetchMock),
		);

		expect(result.sources.map(source => source.url)).toEqual([
			"https://www.sec.gov/Archives/edgar/data/1318/000000000126000001/merger.htm",
		]);
	});

	it("finds a filing outside its filer's first page of hits", async () => {
		const accession = "0000320193-24-000123";
		// EDGAR reads the first accession number in `q` as a filing filter, a repeated one as text no filing contains.
		const respond = (url: URL) => {
			const matches = url.searchParams.get("q")!.split(accession).length - 1;
			const hit = (_id: string, form: string) => ({
				_id,
				_source: {
					ciks: ["0000320193"],
					display_names: ["Apple Inc.  (AAPL)  (CIK 0000320193)"],
					adsh: _id.split(":")[0],
					form,
				},
			});
			if (matches === 0) {
				return {
					hits: { total: { value: 521, relation: "eq" }, hits: [hit("0001193125-10-012096:dex993.htm", "8-K")] },
				};
			}
			const hits = matches === 1 ? [hit(`${accession}:aapl-20240928.htm`, "10-K")] : [];
			return { hits: { total: { value: hits.length, relation: "eq" }, hits } };
		};
		const fetchMock: FetchImpl = input => Promise.resolve(Response.json(respond(new URL(input.toString()))));
		const site = "site:sec.gov/Archives/edgar/data/320193/000032019324000123";

		for (const query of [`revenue ${site}`, `revenue ${accession} ${site}`]) {
			const result = await searchSecEdgar(makeParams(query, fetchMock));
			expect(result.sources.map(source => source.url)).toEqual([
				"https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/aapl-20240928.htm",
			]);
		}
	});

	it("reports an incomplete search when none of the page is in scope but EDGAR has more matches", async () => {
		const page = (value: number) =>
			captureFetch({
				hits: {
					total: { value, relation: "eq" },
					hits: [
						{
							_id: "0001193125-10-012096:dex993.htm",
							_source: { ciks: ["0000320193"], adsh: "0001193125-10-012096", form: "8-K" },
						},
					],
				},
			}).fetchMock;
		const filings =
			"revenue site:sec.gov/Archives/edgar/data/320193/000032019324000123 site:sec.gov/Archives/edgar/data/320193/000032019323000106";

		await expect(searchSecEdgar(makeParams(filings, page(521)))).rejects.toMatchObject({
			provider: "sec",
			message: expect.stringContaining("none of the first 1 of 521 matches is in scope"),
		});
		// Every match was checked, or no filing can match: a plain miss for the pipeline to report.
		await expect(searchSecEdgar(makeParams(filings, page(1)))).resolves.toMatchObject({ provider: "sec" });
		await expect(searchSecEdgar(makeParams("revenue site:sec.gov/rules", page(521)))).resolves.toMatchObject({
			provider: "sec",
		});
	});

	it("leaves out the location when EDGAR does not list one per filer", async () => {
		const capture = captureFetch({
			hits: {
				hits: [
					{
						_id: "0001298500-04-000001:edgar.xml",
						_source: {
							ciks: ["0001298500", "0000002488"],
							display_names: [
								"LYMAN KEVIN H  (CIK 0001298500)",
								"ADVANCED MICRO DEVICES INC  (AMD)  (CIK 0000002488)",
							],
							adsh: "0001298500-04-000001",
							form: "3",
							file_date: "2004-08-02",
							biz_locations: ["Sunnyvale, CA"],
						},
					},
				],
			},
		});

		const result = await searchSecEdgar(makeParams("shares", capture.fetchMock));

		expect(result.sources).toMatchObject([{ title: "LYMAN KEVIN H: 3", snippet: "filed 2004-08-02" }]);
	});

	it("fills the requested count from hits inside the filings' directories", async () => {
		const hit = (accession: string, document: string) => ({
			_id: `${accession}:${document}`,
			_source: { ciks: ["0000000001"], adsh: accession, form: "8-K" },
		});
		const capture = captureFetch({
			hits: { hits: [hit("0000000001-26-000001", "other.htm"), hit("0000000001-26-000002", "wanted.htm")] },
		});

		const result = await searchSecEdgar({
			...makeParams(
				"merger site:sec.gov/Archives/edgar/data/1/000000000126000002 site:sec.gov/Archives/edgar/data/1/000000000126000003",
				capture.fetchMock,
			),
			limit: 1,
		});

		expect(result.sources.map(source => source.url)).toEqual([
			"https://www.sec.gov/Archives/edgar/data/1/000000000126000002/wanted.htm",
		]);
	});

	it("reports an EDGAR query error answered with 200 as a 400", async () => {
		const capture = captureFetch({ error: "Invalid date range.", hits: { hits: [] } });

		await expect(searchSecEdgar(makeParams("merger", capture.fetchMock))).rejects.toMatchObject({
			provider: "sec",
			status: 400,
			message: "SEC EDGAR rejected the query: Invalid date range.",
		});
	});

	it("names SEC_EDGAR_USER_AGENT and keeps SEC's reason when SEC refuses the request", async () => {
		const capture = captureFetch("<html>Undeclared Automated Tool</html>", 403);

		const error = await searchSecEdgar(makeParams("merger", capture.fetchMock)).catch(err => err);

		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({ provider: "sec", status: 403 });
		expect(error.message).toContain("SEC_EDGAR_USER_AGENT");
		expect(error.message).toContain("Undeclared Automated Tool");
	});
});
