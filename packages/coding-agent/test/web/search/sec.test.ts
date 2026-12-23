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

	it("sends one request with the query text and the filing-date window", async () => {
		const capture = captureFetch();

		await searchSecEdgar(
			makeParams(
				'"going concern" (bitcoin OR ethereum) -lithium site:sec.gov after:2026-01-01 before:2026-07-01',
				capture.fetchMock,
			),
		);

		expect(capture.requests.map(({ url }) => url.origin + url.pathname)).toEqual([
			"https://efts.sec.gov/LATEST/search-index",
		]);
		expect(Object.fromEntries(capture.requests[0]!.url.searchParams)).toEqual({
			q: '"going concern" bitcoin OR ethereum -lithium',
			dateRange: "custom",
			startdt: "2026-01-01",
			enddt: "2026-06-30",
		});
	});

	// EDGAR was seen to parse every form of `q` below as intended.
	it.each([
		["Merger", "merger"],
		['"cash OR stock"', '"cash or stock"'],
		['"-bitcoin" merger', "bitcoin merger"],
		["bitco*", "bitco*"],
		["merger AND 10-K", "merger 10-k"],
		["revenue not (yet) recognized", "revenue not yet recognized"],
		["401(k) plan", "401(k) plan"],
		["-lithium", "-lithium"],
		['merger NOT bitcoin ! ethereum -"going concern"', 'merger -bitcoin -ethereum -"going concern"'],
		["(gold | silver)", "gold OR silver"],
		['"gold"|"silver"', "gold OR silver"],
		['intext:"digital assets" -intext:"related party"', '"digital assets" -"related party"'],
		[
			'-lithium (tender OR "share exchange") merger 0000320193-24-000123',
			'0000320193-24-000123 merger tender OR "share exchange" -lithium',
		],
		// Checked on the results, never sent as text.
		[
			'merger intitle:"apple inc" -intitle:exhibit inurl:ex99 -inurl:ex10 -filetype:xml -site:sec.gov/Archives/edgar/data/1',
			"merger",
		],
		["merger (site:sec.gov/Archives OR site:sec.gov)", "merger"],
		["merger filetype:htm OR filetype:txt", "merger"],
	])("sends %s as %s", async (query, q) => {
		const capture = captureFetch();

		await searchSecEdgar(makeParams(query, capture.fetchMock));

		expect(capture.requests[0]!.url.searchParams.get("q")).toBe(q);
	});

	it.each([
		["merger -bitcoin OR -ethereum", "cannot exclude an OR alternative"],
		["merger bitcoin OR -ethereum", "cannot exclude an OR alternative"],
		["merger -(bitcoin OR ethereum)", "cannot exclude a group"],
		["merger NOT (bitcoin ethereum)", "cannot exclude a group"],
		["merger -after:2026-01-01", "cannot exclude a group, a date range"],
		["merger NOT allintext:bitcoin", "or an allin...: list"],
		["merger - (bitcoin OR ethereum)", "cannot exclude a group"],
		["merger NOT(bitcoin OR ethereum)", "cannot exclude a group"],
		["merger AND(bitcoin OR ethereum)", "put spaces around operators"],
		["merger gold|silver", "put spaces around operators"],
		['merger intext:"gold"|"silver"', "put spaces around operators"],
		["merger !bitcoin", "exclude a word as `-word`"],
		["merger - bitcoin", "exclude a word as `-word`"],
		["merger NOT -bitcoin", "exclude a word as `-word`"],
		["merger intext:-bitcoin", "exclude it as `-intext:word`"],
		["merger -intext:(gold silver)", "one directive per word"],
		["merger -intext: (gold silver)", "needs a word or quoted phrase after `-intext:`"],
		['merger (-intext:"gold silver")', "put spaces around operators and quoted values"],
		["merger after:last-week", "cannot read the date"],
		["merger before:2024-02-31", "cannot read the date"],
		["merger after:2024-01-01 since:2025-01-01", "one `after:` date"],
		["merger NOT site:sec.gov/Archives/a OR site:sec.gov/Archives/b", "cannot exclude an OR alternative"],
		["merger (gold OR silver) (tin OR lead)", "one list of OR alternatives"],
		["intitle:10-K", "needs keywords"],
		["(merger agreement) OR tender", "OR only between single words"],
		["merger OR (tender offer)", "OR only between single words"],
		["merger OR intext:tender", "OR only between single words"],
		["merger -site:sec.gov/a OR -site:sec.gov/b", "OR only between single words"],
		["merger site:sec.gov OR filetype:htm", "OR only between single words"],
		["merger -bitco*", "cannot apply the wildcard"],
		["bitco* OR ether*", "cannot apply the wildcard"],
		['"natural ga*"', "cannot apply the wildcard"],
		["*coin", "cannot apply the wildcard"],
		["merger -inurl:ex10*", "cannot apply the wildcard"],
		["johnson & johnson", "cannot search for `&`"],
		["digital NEAR(5) assets", "NEAR(n)"],
		["digital AROUND(5) assets", "NEAR(n)"],
		["revenue -0000320193-24-000123", "accession number only as a filter"],
		["revenue OR 0000320193-24-000123", "accession number only as a filter"],
		["revenue 0000320193-24-000123 0000320193-23-000106", "one filing at a time"],
		["merger lang:en", "no language filter"],
		["merger site:sec.gov/rules", "covers only filings"],
	])("rejects %s before calling EDGAR", async (query, reason) => {
		const capture = captureFetch();

		await expect(searchSecEdgar(makeParams(query, capture.fetchMock))).rejects.toMatchObject({
			provider: "sec",
			status: 400,
			message: expect.stringContaining(reason),
		});
		expect(capture.requests).toHaveLength(0);
	});

	it.each([
		["intitle:10-K", ["a.htm", "c.xml"]],
		["-intitle:10-K", ["b.htm"]],
		["inurl:b.htm", ["b.htm"]],
		["-inurl:b.htm", ["a.htm", "c.xml"]],
		["filetype:xml", ["c.xml"]],
		["-filetype:xml", ["a.htm", "b.htm"]],
		["site:sec.gov/Archives/edgar/data/1", ["a.htm", "b.htm"]],
		["-site:sec.gov/Archives/edgar/data/1", ["c.xml"]],
		// No title matches, so the search pipeline relaxes intitle: but still enforces inurl:.
		["intitle:zzz inurl:b.htm", ["b.htm"]],
		// The only title that matches is excluded.
		["intitle:8-K -filetype:htm", ["c.xml"]],
	])("checks %s on the results before cutting them to the requested count", async (condition, documents) => {
		const hit = (cik: string, document: string, form: string) => ({
			_id: `0000000009-26-000001:${document}`,
			_source: { ciks: [cik], adsh: "0000000009-26-000001", form },
		});
		const capture = captureFetch({
			hits: {
				hits: [
					hit("0000000001", "a.htm", "10-K"),
					hit("0000000001", "b.htm", "8-K"),
					hit("0000000002", "c.xml", "10-K"),
				],
			},
		});

		for (const limit of [10, 1]) {
			const { sources } = await searchSecEdgar({ ...makeParams(`merger ${condition}`, capture.fetchMock), limit });
			expect(sources.map(source => source.url.split("/").at(-1)!)).toEqual(documents.slice(0, limit));
		}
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

	it("keeps filings of a filer whose CIK only starts with the excluded one", async () => {
		const hit = (cik: string) => ({
			_id: "0000000009-26-000001:merger.htm",
			_source: { ciks: [cik], adsh: "0000000009-26-000001", form: "425" },
		});
		const capture = captureFetch({ hits: { hits: [hit("0000001800"), hit("0001800227")] } });

		const result = await searchSecEdgar(
			makeParams("merger -site:sec.gov/Archives/edgar/data/1800", capture.fetchMock),
		);

		expect(result.sources.map(source => source.url)).toEqual([
			"https://www.sec.gov/Archives/edgar/data/1800227/000000000926000001/merger.htm",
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
			message: expect.stringContaining("none of the first 1 of 521 matches meets"),
		});
		// Every match was checked: a plain miss for the pipeline to report.
		await expect(searchSecEdgar(makeParams(filings, page(1)))).resolves.toMatchObject({ provider: "sec" });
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
