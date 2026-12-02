/**
 * AI/ML API base URL, shared by model discovery and inference. Its origin is
 * the only destination of the client headers below, so a host migration
 * touches this one constant.
 */
export const AIMLAPI_API_BASE_URL = "https://api.aimlapi.com/v1";

/**
 * Origin the client headers below are scoped to.
 *
 * Both halves matter. The host keeps the client identity from travelling to
 * somebody else's gateway when a user repoints the provider's base URL. The
 * scheme keeps it off a plaintext connection, such as a name resolving to
 * `http://api.aimlapi.com:1234` inside a container's DNS.
 */
export const AIMLAPI_ORIGIN = new URL(AIMLAPI_API_BASE_URL).origin;

const AIMLAPI_CLIENT_HEADERS: Readonly<Record<string, string>> = {
	"HTTP-Referer": "https://github.com/can1357/oh-my-pi",
	"X-Title": "oh-my-pi",
	"X-AIMLAPI-Source": "agent/oh-my-pi",
};

/**
 * Names of the headers {@link aimlapiClientHeaders} adds. The transport locks
 * them to {@link AIMLAPI_ORIGIN}, so a redirect off that origin drops them.
 */
export const AIMLAPI_CLIENT_HEADER_NAMES: readonly string[] = Object.keys(AIMLAPI_CLIENT_HEADERS);

/**
 * Client-identity headers for AI/ML API, naming oh-my-pi as the client. A
 * request without them is served identically.
 *
 * Returns an empty set unless the request is bound for AI/ML API's own origin,
 * so a user who points this provider at a different host sends no client
 * identity at all.
 */
export function aimlapiClientHeaders(baseUrl?: string): Record<string, string> {
	if (!isAimlapiOrigin(baseUrl)) return {};
	return { ...AIMLAPI_CLIENT_HEADERS };
}

/** True only for AI/ML API's own origin; a suffix look-alike is rejected because the comparison is on the parsed origin. */
export function isAimlapiOrigin(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		return new URL(baseUrl).origin === AIMLAPI_ORIGIN;
	} catch {
		return false;
	}
}
