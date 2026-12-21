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

// OpenRouter grounded search
export const cfgOpenRouterWebEngine = register({
	id: "openrouter.webEngine",
	type: "enum",
	values: ["auto", "native", "exa", "parallel", "firecrawl", "perplexity"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Services",
		label: "OpenRouter Web Engine",
		description: "Search engine of OpenRouter's web plugin for grounded search",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "OpenRouter's choice: the model's native search where it has one, else Exa",
			},
			{
				value: "native",
				label: "Native",
				description: "The model provider's own search; none for models without it",
			},
			{ value: "exa", label: "Exa", description: "Exa search" },
			{ value: "parallel", label: "Parallel", description: "Parallel search" },
			{ value: "firecrawl", label: "Firecrawl", description: "Firecrawl search" },
			{ value: "perplexity", label: "Perplexity", description: "Perplexity search" },
		],
	},
});
