/**
 * Internal URL parser that handles colons in the host segment.
 *
 * Standard `new URL()` interprets colons as port separators, which breaks
 * namespaced internal URLs like `skill://plugin:name`. This parser extracts
 * components via regex first, then falls back to a minimal URL-like object
 * when `new URL()` fails.
 *
 * All code that parses internal URLs (router, protocol handlers, tools)
 * MUST use this function instead of calling `new URL()` directly.
 */
import { splitPathAndSel } from "@oh-my-pi/pi-utils";
import type { InternalUrl } from "./types";

const SCHEME_HOST_RE = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i;
const PATHNAME_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/i;
// Opaque URI form (`urn:example:document`, `custom:item`) — an RFC 3986 scheme
// followed by `:` without `//`. Guarded separately in `extractUriScheme`.
const OPAQUE_URI_RE = /^([a-z][a-z0-9+.-]*):(.+)$/is;

/**
 * Extract the lowercased scheme from a URI-shaped input, or `undefined` when
 * the input does not look like a URI.
 *
 * Accepts both hierarchical (`scheme://…`) and opaque (`scheme:rest`) forms —
 * MCP resource URIs may be opaque (`urn:example:document`, `custom:item`).
 * The opaque form is guarded against path-like false positives:
 * - Windows drive paths (`C:\…`, `C:/…`, `C:foo`) — single-letter scheme.
 * - Filenames with extensions (`foo.ts:50`) — dot in the scheme segment.
 * - Read-tool selector tails (`Makefile:12`, `Makefile:50-`, `README:raw:1-20`) and `;` path lists.
 */
export function extractUriScheme(input: string): string | undefined {
	const hierarchical = input.match(SCHEME_HOST_RE);
	if (hierarchical) return hierarchical[1].toLowerCase();
	const opaque = input.match(OPAQUE_URI_RE);
	if (!opaque) return undefined;
	const [, scheme] = opaque;
	if (scheme.length === 1) return undefined;
	if (scheme.includes(".")) return undefined;
	// Local only when the filesystem's own splitter peels a selector off `scheme` itself (or off the
	// first entry of a `;` path list). `splitPathAndSel` tests one chunk at a time without backtracking
	// and peels `:30` off `custom:L5:30` as file `custom:L5`, not as a selector on `custom`, so that
	// URI keeps its MCP route. Genuine collisions like `Makefile:img` go to the file (`mcp://` wraps
	// an MCP resource whose name looks like a selector); `Makefile:1-3,:-3` folds into `1-3,-3`.
	const semicolon = input.indexOf(";");
	const split = splitPathAndSel(semicolon === -1 ? input : input.slice(0, semicolon));
	if (split.sel !== undefined && split.path === scheme) return undefined;
	return scheme.toLowerCase();
}

/**
 * Parse an internal URL into an InternalUrl.
 *
 * Handles URLs where `new URL()` would fail (e.g., `skill://plugin:name`
 * where the colon is not a port separator).
 */
export function parseInternalUrl(input: string): InternalUrl {
	const hostMatch = input.match(SCHEME_HOST_RE);
	const pathMatch = input.match(PATHNAME_RE);

	let parsed: URL;
	try {
		parsed = new URL(input);
	} catch {
		// URL parse failed — build a minimal URL-like object from regex matches.
		if (!hostMatch) {
			throw new Error(`Invalid URL: ${input}`);
		}
		// Extract search and hash from the raw input before constructing the object.
		const hashIdx = input.indexOf("#");
		const hash = hashIdx !== -1 ? input.slice(hashIdx) : "";
		const withoutHash = hashIdx !== -1 ? input.slice(0, hashIdx) : input;
		const queryIdx = withoutHash.indexOf("?");
		const search = queryIdx !== -1 ? withoutHash.slice(queryIdx) : "";
		const queryString = search.slice(1); // strip leading ?

		// Strip search/hash from pathname captured by regex.
		let rawPathname = pathMatch?.[1] ?? "";
		if (queryIdx !== -1 && rawPathname.includes("?")) {
			rawPathname = rawPathname.slice(0, rawPathname.indexOf("?"));
		}

		parsed = {
			protocol: `${hostMatch[1]}:`,
			hostname: hostMatch[2] ?? "",
			host: hostMatch[2] ?? "",
			pathname: rawPathname,
			href: input,
			search,
			hash,
			searchParams: new URLSearchParams(queryString),
		} as unknown as URL;
	}

	let rawHost = hostMatch ? hostMatch[2] : parsed.hostname;
	try {
		rawHost = decodeURIComponent(rawHost);
	} catch {
		// Leave rawHost as-is if decoding fails.
	}

	const result = parsed as InternalUrl;
	result.rawHost = rawHost;
	result.rawPathname = pathMatch?.[1] ?? parsed.pathname;
	result.rawHref = input;
	return result;
}
