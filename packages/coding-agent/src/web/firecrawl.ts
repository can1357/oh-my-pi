/**
 * Firecrawl API Client
 *
 * Endpoint and credential configuration for Firecrawl web search and the
 * native reader backend, including self-hosted base URL overrides.
 */
import { getEnvApiKey } from "@oh-my-pi/pi-ai";
import type { AgentStorageApi } from "../session/agent-storage";
import { findCredential } from "./search/providers/utils";
import { parseWebServiceUrl } from "./service-url";

const FIRECRAWL_DEFAULT_BASE_URL = "https://api.firecrawl.dev/v2";

/** Self-hosted Firecrawl base URL from `FIRECRAWL_BASE_URL` (or its `FIRECRAWL_API_URL` alias), if configured. */
export function configuredFirecrawlBaseUrl(): string | undefined {
	return (process.env.FIRECRAWL_BASE_URL ?? process.env.FIRECRAWL_API_URL)?.trim() || undefined;
}

/**
 * Resolve a Firecrawl endpoint URL, applying the `FIRECRAWL_BASE_URL` (or its
 * `FIRECRAWL_API_URL` alias) self-hosting override when set. A configured base
 * keeps an explicit `/v1` or `/v2` suffix and is otherwise defaulted to `/v2`.
 */
export function resolveFirecrawlUrl(endpoint: "/search" | "/scrape"): string {
	const configured = configuredFirecrawlBaseUrl();
	if (!configured) return `${FIRECRAWL_DEFAULT_BASE_URL}${endpoint}`;
	const parsed = parseWebServiceUrl(configured, "Firecrawl base URL");
	if ("error" in parsed) throw new Error(parsed.error);
	const { url, path } = parsed;
	url.search = "";
	url.hash = "";
	url.pathname = (/\/v[12]$/i.test(path) ? path : `${path}/v2`) + endpoint;
	return url.toString();
}

export function findFirecrawlApiKey(storage: AgentStorageApi | null | undefined): Promise<string | null> {
	return findCredential(storage, getEnvApiKey("firecrawl"), "firecrawl");
}
