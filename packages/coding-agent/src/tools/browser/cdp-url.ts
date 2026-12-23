import type { CloudBrowserSession } from "./cloud";

/** The path segments of CDP routes; any other can be a browser id or a token. */
const ROUTE_SEGMENT = /^(?:devtools|browser|page|cdp|json|version|list|v\d{1,2})$/;

/**
 * A CDP endpoint as tool output, prompts and logs show it: scheme, host and known route names. A hosted browser's URL is
 * a credential, and each vendor puts its token under a name of its own (`apiKey`, `signingKey`, `jwt`), so userinfo,
 * query and fragment are dropped whole and every other path segment reads `[redacted]`.
 */
export function displayCdpUrl(cdpUrl: string): string {
	const url = URL.parse(cdpUrl);
	if (!url) return "[invalid CDP URL]";
	const route = url.pathname
		.replace(/\/+$/, "")
		.split("/")
		.map(segment => (segment === "" || ROUTE_SEGMENT.test(segment) ? segment : "[redacted]"))
		.join("/");
	return `${url.protocol}//${url.host}${route}`;
}

/** An endpoint as tab code and text show it: a `cloud` session's name, else {@link displayCdpUrl}. */
export function displayEndpoint(endpoint: string, cloud?: CloudBrowserSession): string {
	return cloud ? `${cloud.label} session ${cloud.id}` : displayCdpUrl(endpoint);
}

/**
 * Rewrites the URLs quoted in text to show as {@link displayCdpUrl} does, or as the session's name for a `cloud`
 * session. Matching URLs rather than the exact `endpoints` catches the forms an error quotes them in: normalized, with
 * `/json/version` inserted, or the websocket URL that discovery answered with. `endpointsOnly` leaves URLs on other
 * hosts alone, for text that can also name pages.
 */
export function endpointRedactor(
	endpoints: readonly (string | undefined)[],
	opts: { cloud?: CloudBrowserSession; endpointsOnly?: boolean } = {},
): (text: string) => string {
	const { cloud, endpointsOnly } = opts;
	// An endpoint can hold characters that end a URL in running text, so each also matches literally, longest first.
	const known = endpoints.filter((endpoint): endpoint is string => !!endpoint).sort((a, b) => b.length - a.length);
	const hosts = new Set(known.map(endpoint => URL.parse(endpoint)?.host));
	const starts = [...known.map(endpoint => RegExp.escape(endpoint)), "(?:wss?|https?)://"].join("|");
	const quoted = new RegExp(`(?:${starts})[^\\s'"<>\`\\\\]*`, "gi");
	return text =>
		text.replace(quoted, match => {
			const url = match.replace(/[.,:;)]+$/, "");
			const host = URL.parse(url)?.host;
			if (endpointsOnly && host !== undefined && !hosts.has(host)) return match;
			const shown = displayEndpoint(url, cloud);
			return shown + match.slice(url.length);
		});
}
