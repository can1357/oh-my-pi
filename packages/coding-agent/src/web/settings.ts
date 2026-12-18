/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

// Exa
export const cfgExaEnabled = register({
	id: "exa.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Exa",
		description: "Enable the Exa web search provider",
	},
});

export const cfgExaSearchMode = register({
	id: "exa.searchMode",
	type: "enum",
	values: ["lite", "full"] as const,
	default: "lite",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Exa Search Mode",
		description: "How Exa searches with an API key",
		options: [
			{
				value: "lite",
				label: "Lite",
				description: "Low-latency search with query-relevant highlights as snippets",
			},
			{
				value: "full",
				label: "Full",
				description: "Auto search with per-result summaries and a synthesized answer; Exa bills each summary",
			},
		],
	},
});

export const cfgExaSearchDelayMs = register({
	id: "exa.searchDelayMs",
	type: "number",
	default: 1_000,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Exa Search Delay",
		description: "Minimum delay between Exa web search requests in milliseconds; set 0 to disable pacing",
	},
});

// SearXNG
export const cfgSearxngEndpoint = register({
	id: "searxng.endpoint",
	type: "string",
	default: undefined,
	env: { name: "SEARXNG_ENDPOINT", fallback: "blank" },
	ui: {
		tab: "providers",
		group: "Services",
		label: "SearXNG Endpoint",
		description: "Base URL of a self-hosted SearXNG instance used for web search",
	},
});

export const cfgSearxngToken = register({
	id: "searxng.token",
	type: "string",
	default: undefined,
	env: { name: "SEARXNG_TOKEN", fallback: "blank" },
	credential: true,
});

export const cfgSearxngBasicUsername = register({
	id: "searxng.basicUsername",
	type: "string",
	default: undefined,
	// An empty username/password is a valid RFC 7617 credential, so blank text is kept.
	env: { name: "SEARXNG_BASIC_USERNAME", parse: raw => raw, fallback: true },
});

export const cfgSearxngBasicPassword = register({
	id: "searxng.basicPassword",
	type: "string",
	default: undefined,
	env: { name: "SEARXNG_BASIC_PASSWORD", parse: raw => raw, fallback: true },
	credential: true,
});

export const cfgSearxngCategories = register({ id: "searxng.categories", type: "string", default: undefined });

export const cfgSearxngEngines = register({ id: "searxng.engines", type: "string", default: undefined });

export const cfgSearxngLanguage = register({ id: "searxng.language", type: "string", default: undefined });

export const cfgSearxngSafesearch = register({ id: "searxng.safesearch", type: "number", default: undefined });

// Academic papers (`web/papers`)
export const cfgPapersSources = register({
	id: "papers.sources",
	type: "array",
	default: ["openalex", "semantic", "europepmc", "crossref"] as string[],
	env: {
		name: "PAPERS_SOURCES",
		parse: raw => {
			const ids = raw
				.split(",")
				.map(id => id.trim().toLowerCase())
				.filter(Boolean);
			return ids.length > 0 ? ids : undefined;
		},
		fallback: true,
	},
	ui: {
		tab: "providers",
		group: "Services",
		label: "Paper Search Indexes",
		description: "Scholarly indexes the papers search engine queries; order breaks ranking ties",
		options: [
			{ value: "openalex", label: "OpenAlex" },
			{ value: "semantic", label: "Semantic Scholar" },
			{ value: "europepmc", label: "Europe PMC" },
			{ value: "crossref", label: "Crossref" },
		],
		ordered: true,
	},
});

export const cfgPapersEmail = register({
	id: "papers.email",
	type: "string",
	default: undefined,
	env: { name: "PAPERS_EMAIL", fallback: "blank" },
	ui: {
		tab: "providers",
		group: "Services",
		label: "Paper Search Contact Email",
		description:
			"Contact address sent in the User-Agent of every paper search request, as Crossref's mailto (its polite pool), and as Europe PMC's email parameter, which registers the address with EBI for web-service news",
	},
});
