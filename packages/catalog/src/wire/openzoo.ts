/**
 * OpenZoo default local proxy endpoint. Override via `OPENZOO_BASE_URL` when
 * the proxy listens on another port or behind a public tunnel URL.
 */
export const OPENZOO_DEFAULT_BASE_URL = "http://localhost:8402/v1";

/**
 * Explicit config wins, then `OPENZOO_BASE_URL`, else {@link OPENZOO_DEFAULT_BASE_URL}.
 * Strips every trailing slash so discovery requests and cache namespaces agree
 * on one canonical endpoint string.
 */
export function resolveOpenzooBaseUrl(baseUrl?: string): string {
	const raw = baseUrl?.trim() || Bun.env.OPENZOO_BASE_URL?.trim() || OPENZOO_DEFAULT_BASE_URL;
	return raw.replace(/\/+$/, "");
}
