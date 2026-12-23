import type { CloudBrowserSession } from "./cloud";

/** The path segments of CDP routes; any other can be a browser id or a token. */
const ROUTE_SEGMENT = /^(?:devtools|browser|page|cdp|json|version|list|v\d{1,2})$/;

/** A UUID, with or without its hyphens. */
const UUID = /[0-9a-f]{8}(?:-?[0-9a-f]{4}){3}-?[0-9a-f]{12}/i;
/** A generated id: a digit before a letter tells it from a numbered name (`chromium120`), as does sheer length. */
const GENERATED_ID = /^(?:(?=.*\d[a-z])[a-z\d]{10,}|[a-z\d]{20,})$/i;

/**
 * A host with the labels that look like a generated id reading `[redacted]`: some vendors address a browser by host
 * alone (`<session id>.cdp.browser-use.com`), so that label is the credential. The last two labels, the domain, stay.
 */
function displayHost(host: string): string {
	const labels = host.split(".");
	return labels
		.map((label, index) =>
			index < labels.length - 2 && (UUID.test(label) || label.split(/[-_]/).some(part => GENERATED_ID.test(part)))
				? "[redacted]"
				: label,
		)
		.join(".");
}

/**
 * A CDP endpoint as tool output, prompts and logs show it: scheme, host and known route names. A hosted browser's URL is
 * a credential, and each vendor puts its token under a name of its own (`apiKey`, `signingKey`, `jwt`), so userinfo,
 * query and fragment are dropped whole, and every other path segment and any id in the host read `[redacted]`.
 */
export function displayCdpUrl(cdpUrl: string): string {
	const url = URL.parse(cdpUrl);
	if (!url) return "[invalid CDP URL]";
	const route = url.pathname
		.replace(/\/+$/, "")
		.split("/")
		.map(segment => (segment === "" || ROUTE_SEGMENT.test(segment) ? segment : "[redacted]"))
		.join("/");
	return `${url.protocol}//${displayHost(url.host)}${route}`;
}

/** An endpoint as tab code and text show it: a `cloud` session's name, else {@link displayCdpUrl}. */
export function displayEndpoint(endpoint: string, cloud?: CloudBrowserSession): string {
	return cloud ? `${cloud.label} session ${cloud.name}` : displayCdpUrl(endpoint);
}

/**
 * Rewrites the URLs quoted in text to show as {@link displayCdpUrl} does, or as the session's name for a `cloud`
 * session. Matching URLs rather than the exact `endpoints` catches the forms an error quotes them in: normalized, with
 * `/json/version` inserted, or the websocket URL that discovery answered with. `endpointsOnly` leaves URLs on other
 * hosts alone, for text that can also name pages. An endpoint's host is redacted without a URL around it too, as a
 * failed DNS lookup quotes it, and so is the id of a `cloud` session.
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
	const bare = known.flatMap((endpoint): [RegExp, string][] => {
		const hostname = URL.parse(endpoint)?.hostname;
		const shown = hostname && displayHost(hostname);
		return hostname && shown && shown !== hostname ? [[new RegExp(RegExp.escape(hostname), "gi"), shown]] : [];
	});
	if (cloud) bare.push([new RegExp(RegExp.escape(cloud.id), "gi"), cloud.name]);
	return text => {
		const named = text.replace(quoted, match => {
			const url = match.replace(/[.,:;)]+$/, "");
			const host = URL.parse(url)?.host;
			if (endpointsOnly && host !== undefined && !hosts.has(host)) return match;
			const shown = displayEndpoint(url, cloud);
			return shown + match.slice(url.length);
		});
		return bare.reduce((shown, [secret, name]) => shown.replace(secret, name), named);
	};
}
