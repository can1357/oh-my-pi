/**
 * What keeps omp out of a relay tab Chrome detached it from: the page the tab went to (Chrome's PDF viewer, another
 * extension's page, a browser page) or another extension's frame in it. The relay holds such a tab for omp instead
 * of letting go of it, and attaches to it again once the tab leaves that page.
 */
import { redactUrlForLog } from "../../../utils/redact-url";
import { FOREIGN_FRAME_REFUSAL } from "./protocol";

/** The extension id of Chrome's built-in PDF viewer, which renders PDFs in a frame of its own extension origin. */
const PDF_VIEWER_EXTENSION_ID = "mhjfbmdgcfjbbpaeojofohoefgiehjai";
/** Pages `chrome.debugger` may never attach to; the relay hides them from discovery. */
const BROWSER_PAGE_URL = /^(chrome|devtools|edge|view-source|chrome-untrusted|chrome-search):/i;
const PDF_PATH = /\.pdf$/i;

/**
 * - `pdf`: Chrome's PDF viewer.
 * - `extension`: another extension's page.
 * - `browser`: a page of the browser itself (chrome://…).
 * - `frame`: another extension's frame in the page (a password manager's inline menu), or the PDF viewer.
 */
export type WithheldKind = "pdf" | "extension" | "browser" | "frame";

/** A relay tab Chrome keeps omp out of, and the tab's URL when it did. */
export interface WithheldPage {
	kind: WithheldKind;
	url: string;
}

function isPdfUrl(url: string): boolean {
	if (url.startsWith("blob:")) return true;
	try {
		return PDF_PATH.test(new URL(url).pathname);
	} catch {
		return false;
	}
}

/** The kind of page `url` is when Chrome, by its scheme alone, lets no other extension attach to it. */
function pageKindOf(url: string): WithheldKind | undefined {
	if (url.startsWith(`chrome-extension://${PDF_VIEWER_EXTENSION_ID}/`)) return "pdf";
	if (/^chrome-extension:/i.test(url)) return "extension";
	if (BROWSER_PAGE_URL.test(url)) return "browser";
	return undefined;
}

/**
 * Why Chrome keeps omp out of a tab at `url` that refused omp's attach with `refusal` (the relay's report): undefined
 * unless what the tab shows is the cause, so the tab gets attachable again once it leaves that page.
 */
export function withheldPage(url: string, refusal?: string): WithheldPage | undefined {
	const kind = pageKindOf(url);
	if (kind) return { kind, url };
	if (refusal === undefined || !FOREIGN_FRAME_REFUSAL.test(refusal)) return undefined;
	return { kind: refusal.includes(PDF_VIEWER_EXTENSION_ID) || isPdfUrl(url) ? "pdf" : "frame", url };
}

/**
 * The page a tab went to when Chrome detached omp from it, judged by its URL alone; undefined for an ordinary page,
 * where another extension's frame loading is the likelier cause.
 */
export function detachedToPage(url: string | undefined): WithheldPage | undefined {
	if (!url) return undefined;
	const kind = pageKindOf(url) ?? (isPdfUrl(url) ? "pdf" : undefined);
	return kind ? { kind, url } : undefined;
}

/** ` at <url>`, without the query, fragment and userinfo that signed links carry tokens in; empty when nothing is left. */
function atUrl(url: string): string {
	const shown = redactUrlForLog(url, "omit");
	return /^[a-z][a-z0-9+.-]*:$/i.test(shown) ? "" : ` at ${shown}`;
}

/** What the tab shows, as in "the tab went to <this>". */
export function describeWithheldPage(page: WithheldPage): string {
	switch (page.kind) {
		case "pdf":
			return `Chrome's PDF viewer${atUrl(page.url)}`;
		case "extension":
			return `another extension's page${atUrl(page.url)}`;
		case "browser":
			return `the browser's own page${atUrl(page.url)}`;
		case "frame":
			return `a page${atUrl(page.url)} that holds another extension's frame (such as a password manager's inline autofill menu) or Chrome's PDF viewer`;
	}
}

/** How a PDF the tab shows in Chrome's viewer can still be had, for a message about a `pdf` page. */
export const PDF_FETCH_HINT = "to save the PDF, call tab.fetchFile(url) on a tab omp drives";
