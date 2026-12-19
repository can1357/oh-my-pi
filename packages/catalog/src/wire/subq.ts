/** SubQ's chat endpoint. Snap's `/v1/systemone` route sits beside its `/v1`. */
export const SUBQ_API_BASE_URL = "https://api.subq.ai/v1";

/** The configured or canonical chat endpoint without a trailing slash. */
export function normalizeSubqBaseUrl(baseUrl?: string): string {
	return (baseUrl?.trim() || SUBQ_API_BASE_URL).replace(/\/+$/, "");
}

/** The Snap request root for a chat endpoint: the same URL without its `/v1`. */
export function subqSystemOneBaseUrl(baseUrl?: string): string {
	const chat = normalizeSubqBaseUrl(baseUrl);
	return chat.endsWith("/v1") ? chat.slice(0, -3) : chat;
}
