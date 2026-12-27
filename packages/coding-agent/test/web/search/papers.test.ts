import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import { type PapersSearchOptions, searchPapers } from "@oh-my-pi/pi-coding-agent/web/search/providers/papers/index";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { cfgPapersSources } from "@oh-my-pi/pi-coding-agent/web/settings";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { asGlobalFetch } from "../../helpers/fetch-mock";

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
const model = modelRegistry.find("web", "papers")!;

afterAll(() => authStorage.close());

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

type Index = "openalex" | "semantic" | "europepmc" | "crossref";

const HOSTS: Record<string, Index> = {
	"api.openalex.org": "openalex",
	"api.semanticscholar.org": "semantic",
	"www.ebi.ac.uk": "europepmc",
	"api.crossref.org": "crossref",
};

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>;

/** Routes each index's request by host, recording every requested URL and its init. */
function indexes(routes: Partial<Record<Index, Route>>, calls: { url: URL; init?: RequestInit }[] = []) {
	return async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		calls.push({ url, init });
		const route = routes[HOSTS[url.hostname]];
		if (!route) throw new Error(`Unexpected fetch in papers test: ${url}`);
		return route(url, init);
	};
}

const json = (body: unknown) => () => Response.json(body);
const hang: Route = () => Promise.withResolvers<Response>().promise;
const ALL: Index[] = ["openalex", "semantic", "europepmc", "crossref"];

function search(query: string, fetch: FetchImpl, options: PapersSearchOptions = {}) {
	return searchPapers(
		{ query, authStorage, model, modelRegistry, systemPrompt: "", fetch },
		{ sources: ALL, deadlines: { softMs: 200, hardMs: 400 }, ...options },
	);
}

const DPR_DOI = "10.18653/v1/2020.emnlp-main.550";
const DPR_TITLE = "Dense Passage Retrieval for Open-Domain Question Answering";
const RAG_TITLE = "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks";

const openalex = {
	results: [
		{
			id: "https://openalex.org/W1",
			doi: "https://doi.org/10.18653/V1/2020.EMNLP-MAIN.550",
			display_name: DPR_TITLE,
			publication_date: "2020-11-01",
			authorships: [{ author: { display_name: "First Author" } }],
			cited_by_count: 9000,
			abstract_inverted_index: { Open: [0], retrieval: [2], domain: [1] },
			primary_location: { source: { display_name: "EMNLP" } },
			best_oa_location: { pdf_url: "https://aclanthology.org/2020.emnlp-main.550.pdf" },
		},
		{
			id: "https://openalex.org/W2",
			doi: "https://doi.org/10.48550/arxiv.2005.11401",
			display_name: RAG_TITLE,
			publication_date: "2020-05-22",
			cited_by_count: 100,
		},
	],
};

const semantic = {
	data: [
		{
			title: RAG_TITLE,
			abstract: "Large pre-trained language models store factual knowledge in their parameters.",
			publicationDate: "2020-05-22",
			authors: [{ name: "Author One" }, { name: "Author Two" }, { name: "Author Three" }, { name: "Author Four" }],
			citationCount: 22000,
			externalIds: { ArXiv: "2005.11401" },
			openAccessPdf: { url: "https://arxiv.org/pdf/2005.11401" },
		},
		{
			title: "A Semantic Scholar Only Paper About Retrieval",
			year: 2021,
			url: "https://www.semanticscholar.org/p/1",
		},
	],
};

const europepmc = {
	resultList: {
		result: [
			// No DOI: matches the OpenAlex and Crossref record on normalized title and year.
			{ id: "1", source: "MED", title: `${DPR_TITLE}.`, pubYear: "2020", citedByCount: 12 },
		],
	},
};

const crossref = {
	message: {
		items: [
			{
				DOI: DPR_DOI,
				title: [DPR_TITLE],
				issued: { "date-parts": [[2020]] },
				"is-referenced-by-count": 5000,
				abstract:
					"<jats:title>Abstract</jats:title><jats:p>Open-domain <jats:italic>question answering</jats:italic> relies on efficient passage retrieval.</jats:p>",
			},
		],
	},
};

const allAnswering = {
	openalex: json(openalex),
	semantic: json(semantic),
	europepmc: json(europepmc),
	crossref: json(crossref),
};

describe("papers search provider", () => {
	it("merges one work across indexes by DOI, arXiv id, and title, ranking index agreement first", async () => {
		const response = await search("retrieval", indexes(allAnswering));

		expect(response.provider).toBe("papers");
		expect(response.sources.map(source => source.url)).toEqual([
			`https://doi.org/${DPR_DOI}`,
			"https://arxiv.org/abs/2005.11401",
			"https://www.semanticscholar.org/p/1",
		]);
		const [dpr, rag] = response.sources;
		// Three indexes agree on DPR; the longest abstract and the highest citation count win.
		expect(dpr.title).toBe(DPR_TITLE);
		expect(dpr.snippet).toBe(
			"OpenAlex + Europe PMC + Crossref · 9000 citations · EMNLP · PDF: https://aclanthology.org/2020.emnlp-main.550.pdf\nOpen-domain question answering relies on efficient passage retrieval.",
		);
		expect(dpr.publishedDate).toBe("2020-11-01");
		// OpenAlex's arXiv DOI and Semantic Scholar's arXiv id are the same work.
		expect(rag.snippet).toStartWith("OpenAlex + Semantic Scholar · 22000 citations · arXiv:2005.11401");
		expect(rag.author).toBe("Author One, Author Two, Author Three et al.");
		expect(response.answer).toMatch(
			/^Indexes: OpenAlex 2 \(\d+\.\ds\); Semantic Scholar 2 \(.*\); Europe PMC 1 \(.*\); Crossref 1 \(.*\)\.$/,
		);
	});

	it("returns the surviving indexes' results when one fails or hangs", async () => {
		const response = await search(
			"retrieval",
			indexes({
				openalex: json(openalex),
				semantic: () =>
					Response.json({ message: "Too Many Requests" }, { status: 429, headers: { "Retry-After": "60" } }),
				europepmc: hang,
				crossref: json(crossref),
			}),
		);

		expect(response.sources.map(source => source.url)).toEqual([
			`https://doi.org/${DPR_DOI}`,
			"https://arxiv.org/abs/2005.11401",
		]);
		expect(response.answer).toContain("Semantic Scholar failed: Semantic Scholar HTTP 429: Too Many Requests");
		expect(response.answer).toMatch(/Europe PMC timed out after/);
	});

	it("treats a Europe PMC error body served with HTTP 200 as that index failing", async () => {
		const response = await search(
			"retrieval",
			indexes({
				europepmc: json({ errCode: 404, errMsg: "Invalid page size provided" }),
				crossref: json(crossref),
			}),
			{ sources: ["europepmc", "crossref"] },
		);
		expect(response.sources.map(source => source.url)).toEqual([`https://doi.org/${DPR_DOI}`]);
		expect(response.answer).toContain("Europe PMC failed");
	});

	it("keeps an index's results when an abstract carries an out-of-range numeric entity", async () => {
		const [item] = crossref.message.items;
		const response = await search(
			"retrieval",
			indexes({
				crossref: json({ message: { items: [{ ...item, abstract: "Bad &#1114112; and &#x7FFFFFFF; &#233;" }] } }),
			}),
			{ sources: ["crossref"] },
		);
		expect(response.sources.map(source => source.snippet)).toEqual([
			"Crossref · 5000 citations\nBad &#1114112; and &#x7FFFFFFF; é",
		]);
	});

	it("keeps mathematical text between literal angle brackets while stripping markup", async () => {
		const [item] = crossref.message.items;
		const response = await search(
			"retrieval",
			indexes({
				crossref: json({
					message: {
						items: [
							{
								...item,
								abstract:
									'<jats:sec id="s1"><jats:p>Mortality was lower with treatment (p<0.001). Patients aged >65 had more adverse events. Hypokalemia (< 3.5 mmol/L) differed from hyperkalemia (> 5.0 mmol/L).<br/>Convergence holds when k<n and n>1000.</jats:p></jats:sec>',
							},
						],
					},
				}),
			}),
			{ sources: ["crossref"] },
		);
		expect(response.sources.map(source => source.snippet)).toEqual([
			"Crossref · 5000 citations\nMortality was lower with treatment (p<0.001). Patients aged >65 had more adverse events. Hypokalemia (< 3.5 mmol/L) differed from hyperkalemia (> 5.0 mmol/L). Convergence holds when k<n and n>1000.",
		]);
	});

	it("fails with 503 when no index answers", async () => {
		const error = await search(
			"retrieval",
			indexes({ openalex: () => new Response("down", { status: 500 }), crossref: hang }),
			{ sources: ["openalex", "crossref"] },
		).catch(error => error);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect((error as SearchProviderError).status).toBe(503);
	});

	it("queries only the selected indexes, in the selected ranking order", async () => {
		const calls: { url: URL }[] = [];
		const response = await search("retrieval", indexes(allAnswering, calls), { sources: ["crossref", "openalex"] });
		expect(new Set(calls.map(call => HOSTS[call.url.hostname]))).toEqual(new Set(["crossref", "openalex"]));
		expect(response.answer).toMatch(/^Indexes: Crossref 1 .*; OpenAlex 2 /);
		// Equal agreement and rank: the first selected index's work leads.
		expect(response.sources[0].url).toBe(`https://doi.org/${DPR_DOI}`);
	});

	it("rejects an unknown index in the selection", async () => {
		const error = await search("retrieval", indexes({}), { sources: ["openalex", "arxiv"] }).catch(error => error);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect((error as SearchProviderError).status).toBe(400);
	});

	it("reads the index selection from papers.sources", async () => {
		const settings = await Settings.init({ inMemory: true });
		cfgPapersSources.set(settings, ["crossref"]);
		const calls: { url: URL }[] = [];
		await searchPapers(
			{
				query: "retrieval",
				authStorage,
				model,
				modelRegistry,
				systemPrompt: "",
				fetch: indexes(allAnswering, calls),
			},
			{ deadlines: { softMs: 200, hardMs: 400 } },
		);
		expect(calls.map(call => call.url.hostname)).toEqual(["api.crossref.org"]);
	});

	it("maps phrases and date bounds onto each index's filters, and identifies the caller to polite pools", async () => {
		const calls: { url: URL; init?: RequestInit }[] = [];
		await search('"dense retrieval" after:2021-01-01 before:2023-01-01', indexes(allAnswering, calls), {
			email: "me@example.org",
		});
		const call = (host: string) => calls.find(({ url }) => url.hostname === host)!;
		const params = (host: string) => call(host).url.searchParams;

		expect(params("api.openalex.org").get("search")).toBe('"dense retrieval"');
		expect(params("api.openalex.org").get("filter")).toBe(
			"from_publication_date:2021-01-01,to_publication_date:2022-12-31",
		);
		expect(params("api.semanticscholar.org").get("query")).toBe("dense retrieval");
		expect(params("api.semanticscholar.org").get("publicationDateOrYear")).toBe("2021-01-01:2022-12-31");
		expect(params("www.ebi.ac.uk").get("query")).toBe(
			'("dense retrieval") AND FIRST_PDATE:[2021-01-01 TO 2022-12-31]',
		);
		expect(params("www.ebi.ac.uk").get("email")).toBe("me@example.org");
		expect(params("api.crossref.org").get("query.bibliographic")).toBe("dense retrieval");
		expect(params("api.crossref.org").get("filter")).toBe("from-pub-date:2021-01-01,until-pub-date:2022-12-31");
		expect(params("api.crossref.org").get("mailto")).toBe("me@example.org");
		for (const { init } of calls) {
			expect(new Headers(init?.headers).get("User-Agent")).toMatch(/^omp\/\S+ \(mailto:me@example\.org\)$/);
		}
	});

	it("rejects a query with no keywords", async () => {
		const error = await search("after:2020-01-01", indexes({})).catch(error => error);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect((error as SearchProviderError).status).toBe(400);
	});

	it("runs when web_search names web/papers, without joining the default chain", async () => {
		const settings = await Settings.init({ inMemory: true });
		cfgRetryFallbackChains.set(settings, { web: [] });
		cfgPapersSources.set(settings, ["crossref"]);
		const registry = new ModelRegistry(authStorage, undefined, { settings });
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(indexes(allAnswering)));

		const result = await runSearchQuery(
			{ query: "retrieval", model: "web/papers" },
			{ modelRegistry: registry, settings },
		);

		expect(result.details.response.provider).toBe("papers");
		expect(result.details.response.sources.map(source => source.url)).toEqual([`https://doi.org/${DPR_DOI}`]);
		expect(registry.find("web", "papers")).toBeDefined();
	});

	it("leaves web/papers out of the default web chain, so no search reaches it unless a selector names it", async () => {
		const settings = await Settings.init({ inMemory: true });
		const registry = new ModelRegistry(authStorage, undefined, { settings });
		const pool = roleCandidatePool("web", settings, registry);
		const chain = resolveRoleChain("web", settings, pool);
		const id = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

		// Selectable: the web role's pool resolves it, as `model: "web/papers"` does above.
		expect(pool.map(id)).toContain("web/papers");
		// The chain a search without a selector walks (default role, default fallbacks) never names it.
		expect(chain.map(({ model }) => id(model))).not.toContain("web/papers");
	});
});
