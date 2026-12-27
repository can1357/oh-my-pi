import { isReadableUrlPath, readSelectorRangeStart } from "./read";
import type { OutputMeta } from "../output-meta-format";

/** Display metadata for fetch tool results. */
export interface ReadUrlToolDetails {
	kind: "url";
	url: string;
	finalUrl: string;
	contentType: string;
	method: string;
	raw?: boolean;
	truncated: boolean;
	notes: string[];
	meta?: OutputMeta;
}

// =============================================================================
// TUI Rendering
// =============================================================================

/** Restore the double slash in a collapsed HTTP URL scheme. */
export function repairCollapsedScheme(value: string): string {
	const m = value.match(/^(https?):\/(?!\/)/i);
	return m ? `${m[1]}://${value.slice(m[0].length)}` : value;
}

/**
 * The absolute URL `readPath` names when `read` takes it as a URL (an `http(s)` scheme, possibly collapsed, or a
 * scheme-less `www.` host, which reads over `https`), else null. Read selectors are not peeled: query values stay whole.
 */
export function readUrlHref(readPath: string): string | null {
	const repaired = repairCollapsedScheme(readPath);
	if (!isReadableUrlPath(repaired)) return null;
	return /^https?:\/\//i.test(repaired) ? repaired : `https://${repaired}`;
}

/** Recognize a valid raw, tail, or line-range URL selector token. */
function isUrlSelectorToken(token: string): boolean {
	if (token.toLowerCase() === "raw") return true;
	if (/^-\d+$/.test(token)) return Number.parseInt(token.slice(1), 10) > 0;
	return readSelectorRangeStart(token) !== undefined;
}

/**
 * Peel one or more selector tokens off the right of a URL string. Walks back through
 * trailing `:tok` segments while each token (a) looks like a selector and (b) leaves
 * behind a string that still parses as a URL. Returns selectors left-to-right so callers
 * can apply them in source order.
 */
export function tryExtractEmbeddedUrlSelector(readPath: string): { path: string; sels: string[] } | null {
	let basePath = readPath;
	const sels: string[] = [];
	while (true) {
		const lastColonIndex = basePath.lastIndexOf(":");
		if (lastColonIndex <= 0) break;

		const candidate = basePath.slice(lastColonIndex + 1);
		const remainder = basePath.slice(0, lastColonIndex);
		if (!isReadableUrlPath(remainder)) break;
		if (!isUrlSelectorToken(candidate)) break;

		try {
			new URL(
				remainder.startsWith("http://") || remainder.startsWith("https://") ? remainder : `https://${remainder}`,
			);
		} catch {
			break;
		}

		// A comma list repeated its colon (`:5-10,:20-30`): fold the earlier chunks into one list.
		let list = candidate;
		let base = remainder;
		while (list.toLowerCase() !== "raw") {
			const colon = base.lastIndexOf(":");
			const head = base.slice(colon + 1);
			if (colon <= 0 || !head.endsWith(",") || !isUrlSelectorToken(`${head}${list}`)) break;
			if (!isReadableUrlPath(base.slice(0, colon))) break;
			list = `${head}${list}`;
			base = base.slice(0, colon);
		}

		sels.unshift(list);
		basePath = base;
	}
	if (sels.length === 0) return null;
	return { path: basePath, sels };
}
