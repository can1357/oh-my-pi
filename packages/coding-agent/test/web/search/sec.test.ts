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

/**
 * What a query asks for, read independently of the provider, or undefined when
 * it is outside the supported syntax. Also reads the `q` sent, since EDGAR
 * joins the operands of an upper-case `OR` and excludes a term after `-`.
 */
function meaning(query: string) {
	const read = { required: [] as string[], anyOf: [] as string[], excluded: [] as string[] };
	// Odd pieces between quotes are phrases; `_` keeps a phrase in one term.
	const pieces = query.split('"');
	if (pieces.length % 2 === 0) return undefined;
	const joined = pieces.map((piece, i) => (i % 2 ? `"${piece.trim().split(/\s+/).join("_").toLowerCase()}"` : piece));
	const terms = joined.join("").split(/\s+/);
	const scope = /^(?:|-?site:sec\.gov\/Archives|after:2024-01-01)$/;
	for (let i = terms.length - 1; i >= 0; i--) if (scope.test(terms[i]!)) terms.splice(i, 1);
	const text = terms.join(" ");
	const word = "[a-z]+(?:[-&][a-z]+)*";
	const term = `(?:(?!(?:AND|OR|NOT|NEAR)\\b)${word.replaceAll("a-z", "a-zA-Z")}|"${word}(?:_(?:&_)?${word})*")`;
	if (!new RegExp(`^(?:-?${term} )*(?:${term}(?: OR ${term})+ )?(?:-?${term} )*$`).test(`${text} `)) return undefined;
	for (const [i, value] of terms.entries()) {
		if (value === "OR") continue;
		const list = value.startsWith("-")
			? "excluded"
			: [terms[i - 1], terms[i + 1]].includes("OR")
				? "anyOf"
				: "required";
		read[list].push(value.replace(/^-|"/g, "").toLowerCase());
	}
	return read;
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
				'"going concern" bitcoin OR ethereum -lithium site:sec.gov/Archives after:2026-01-01 before:2026-07-01',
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

	it.each([
		["Merger", "merger"],
		['"cash OR stock"', '"cash or stock"'],
		["Johnson's 10-K, AT&T $5 5%", "johnson's 10-k, at&t $5 5%"],
		['\u201cJohnson & Johnson\u201d -"going\n concern"', '"johnson & johnson" -"going concern"'],
		['-lithium tender OR "share exchange" merger', 'merger tender OR "share exchange" -lithium'],
		["merger -site:sec.gov/Archives/edgar/data/1 after:2024", "merger"],
		// Unicode lower-casing would split `İ` into `i` and a combining dot, another word to EDGAR.
		['İstanbul "Türkiye İş Bankası" -İzmir', 'İstanbul "türkiye İş bankası" -İzmir'],
	])("sends %j as %j", async (query, q) => {
		const capture = captureFetch();

		await searchSecEdgar(makeParams(query, capture.fetchMock));

		expect(capture.requests[0]!.url.searchParams.get("q")).toBe(q);
	});

	it.each([
		["revenue site:sec.gov/Archives -site: solar", "`-site:`"],
		["revenue NOT site: solar", "`NOT`"],
		["revenue solar\\roof", "`solar\\roof`"],
		["revenue NEAR (5) solar", "`NEAR`"],
		["revenue after: 2024-13-45", "`after:`"],
		["revenue before:2024-02-31", "`before:2024-02-31`"],
		["revenue after:2024 after:2025", "a second `after:`"],
		["merger (bitcoin OR ethereum)", "`(bitcoin`"],
		["merger bitcoin OR -ethereum", "`OR -ethereum`"],
		["gold OR silver tin OR lead", "this `OR`"],
		["merger intitle:apple", "`intitle:apple`"],
		["merger bitco*", "`bitco*`"],
		["revenue 0000320193-24-000123", "`0000320193-24-000123`"],
		["merger site:sec.gov/rules", "`site:sec.gov/rules`"],
		["site:sec.gov/Archives", "a query without a word"],
	])("rejects %j before calling EDGAR, naming the part and what works", async (query, part) => {
		const capture = captureFetch();

		const error = await searchSecEdgar(makeParams(query, capture.fetchMock)).catch(err => err);

		expect(error).toMatchObject({ provider: "sec", status: 400 });
		expect(error.message).toContain(`cannot use ${part}`);
		expect(error.message).toContain('It takes words, "quoted phrases"');
		expect(capture.requests).toHaveLength(0);
	});

	it("rejects a random query or sends exactly what it asks for", async () => {
		const valid =
			'alpha ~beta ~Gamma ~-delta ~"alpha beta" ~-"beta & NOT" ~a-b ~OR ~OR ~\t~\n~\u00a0~site:sec.gov/Archives ~after:2024-01-01 ';
		const hostile = ' ~a~B~"~-~(~)~[~]~:~|~!~+~*~\\~&~OR~NOT ~AND ~NEAR ~site:~-site: ~after: ~intitle:';
		const pieces = [valid, valid, valid, valid, hostile].map(list => list.split("~"));
		let seed = 22075;
		const random = (below: number) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return Math.floor((seed / 2 ** 32) * below);
		};
		let sent = 0;
		for (let run = 0; run < 20_000; run++) {
			const query = Array.from({ length: 1 + random(9) }, () => {
				const list = pieces[random(pieces.length)]!;
				return list[random(list.length)];
			}).join("");
			const capture = captureFetch();
			const error = await searchSecEdgar(makeParams(query, capture.fetchMock)).catch(err => err);
			if (capture.requests.length === 0) {
				expect(error).toMatchObject({ provider: "sec", status: 400 });
				continue;
			}
			sent++;
			const { searchParams } = capture.requests[0]!.url;
			const q = searchParams.get("q")!;
			expect(searchParams.get("startdt"), query).toBe(query.includes("after:") ? "2024-01-01" : null);
			expect(meaning(q), q).toBeDefined();
			expect(meaning(query), query).toEqual(meaning(q));
		}
		expect(sent).toBeGreaterThan(2_000);
	});

	it.each([
		["cybersecurity incident", "week", "2026-11-30", "2026-12-07"],
		["tariff before:2010-01-01", undefined, "2001-01-01", "2009-12-31"],
	] as const)("sends the filing-date window of %s (recency: %s)", async (query, recency, startdt, enddt) => {
		setSystemTime(new Date("2026-12-07T15:00:00Z"));
		const capture = captureFetch();

		await searchSecEdgar({ ...makeParams(query, capture.fetchMock), recency });

		expect(Object.fromEntries(capture.requests[0]!.url.searchParams)).toMatchObject({ startdt, enddt });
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

	it("finds a filing outside its filer's first page of hits", async () => {
		const accession = "0000320193-24-000123";
		// EDGAR reads an accession number in `q` as a filing filter; without it, the page holds other filings.
		const fetchMock: FetchImpl = input => {
			const filtered = new URL(input.toString()).searchParams.get("q") === `${accession} revenue`;
			const [adsh, document] = filtered ? [accession, "aapl-20240928.htm"] : ["0001193125-10-012096", "dex993.htm"];
			const hit = { _id: `${adsh}:${document}`, _source: { ciks: ["0000320193"], adsh, form: "10-K" } };
			return Promise.resolve(
				Response.json({ hits: { total: { value: filtered ? 1 : 521, relation: "eq" }, hits: [hit] } }),
			);
		};
		const site = "site:sec.gov/Archives/edgar/data/320193/000032019324000123";

		const result = await searchSecEdgar(makeParams(`revenue ${site}`, fetchMock));

		expect(result.sources.map(source => source.url)).toEqual([
			"https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/aapl-20240928.htm",
		]);
	});

	it("reports an incomplete search when none of the page is in scope but EDGAR has more matches", async () => {
		const adsh = "0001193125-10-012096";
		const hits = [{ _id: `${adsh}:dex993.htm`, _source: { ciks: ["0000320193"], adsh, form: "8-K" } }];
		const page = (value: number) => captureFetch({ hits: { total: { value, relation: "eq" }, hits } }).fetchMock;
		const filings =
			"revenue site:sec.gov/Archives/edgar/data/320193/000032019324000123 site:sec.gov/Archives/edgar/data/320193/000032019323000106";

		await expect(searchSecEdgar(makeParams(filings, page(521)))).rejects.toMatchObject({
			provider: "sec",
			message: expect.stringContaining("none of the first 1 of 521 matches is in scope"),
		});
		// Every match was checked: a plain miss for the pipeline to report.
		await expect(searchSecEdgar(makeParams(filings, page(1)))).resolves.toMatchObject({ provider: "sec" });
	});

	it("leaves out the location when EDGAR does not list one per filer", async () => {
		const source = {
			ciks: ["0001298500", "0000002488"],
			display_names: ["LYMAN KEVIN H  (CIK 0001298500)", "ADVANCED MICRO DEVICES INC  (AMD)  (CIK 0000002488)"],
			adsh: "0001298500-04-000001",
			form: "3",
			file_date: "2004-08-02",
			biz_locations: ["Sunnyvale, CA"],
		};
		const capture = captureFetch({ hits: { hits: [{ _id: "0001298500-04-000001:edgar.xml", _source: source }] } });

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
