import { readUrl } from "../read";
import { decodeBody } from "../response-body";

export interface RenderResult {
	url: string;
	finalUrl: string;
	contentType: string;
	method: string;
	content: string;
	fetchedAt: string;
	/** True when the response body was cut mid-stream at {@link MAX_BYTES}. */
	truncated: boolean;
	notes: string[];
}

/** Network read bound for a fetched body; the only size limit on rendered URL content. */
export const MAX_BYTES = 50 * 1024 * 1024;

const INDENTED_CODE = /^(?: {4}| {0,3}\t)/;
const BLANK_LINE = /^[ \t\r]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const PRE_OPEN = /^ {0,3}<pre(?=[\s>])/i;
const PRE_CLOSE = /<\/pre\s*>/i;

/**
 * Compact blank lines outside source blocks and trim the document edges.
 * URL reads page their own previews; the whole body remains searchable.
 */
export function finalizeOutput(content: string): string {
	const first = content.search(/\S/);
	if (first < 0) return "";
	const lineStart = first === 0 ? 0 : content.lastIndexOf("\n", first - 1) + 1;
	const body = content.slice(INDENTED_CODE.test(content.slice(lineStart, first)) ? lineStart : first).trimEnd();
	if (!body.includes("\n\n\n")) return body;

	let fence: string | undefined;
	let pre = false;
	let indented = false;
	let afterBlank = true;
	let copied = 0;
	let parts: string[] | undefined;
	for (const match of body.matchAll(/([^\n]+)(\n*)/g)) {
		const line = match[1]!;
		const gap = match[2]!.length;
		const blank = BLANK_LINE.test(line);
		const end = match.index! + match[0].length;
		const marker = pre ? undefined : FENCE.exec(line);
		if (fence) {
			if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) {
				fence = undefined;
			}
		} else if (pre || PRE_OPEN.test(line)) {
			pre = !PRE_CLOSE.test(line);
			indented = false;
		} else if (marker && (marker[1]![0] === "~" || !marker[2]!.includes("`"))) {
			fence = marker[1];
			indented = false;
		} else {
			indented = ((indented || afterBlank) && INDENTED_CODE.test(line)) || (indented && blank);
		}
		afterBlank = gap > 1 || blank;
		if (gap > 2 && !fence && !pre && !(indented && INDENTED_CODE.test(body.slice(end, end + 4)))) {
			(parts ??= []).push(body.slice(copied, end - gap + 2));
			copied = end;
		}
	}
	return parts ? parts.join("") + body.slice(copied) : body;
}

export interface LoadPageOptions {
	timeout?: number;
	headers?: Record<string, string>;
	method?: string;
	body?: string;
	maxBytes?: number;
	signal?: AbortSignal;
}

export interface LoadPageResult {
	content: string;
	contentType: string;
	finalUrl: string;
	ok: boolean;
	status?: number;
	/** True when the body was cut mid-stream at maxBytes. */
	truncated?: boolean;
	/** Last transport-level error message when ok is false. */
	error?: string;
	/**
	 * Bot protection that answered with its challenge or block page instead of the page. Such a
	 * response is never `ok`, whatever its status, so a caller checking `ok` does not take it as content.
	 */
	blockedBy?: string;
}

/** Fetch a page without formatting its body. */
export async function loadPage(url: string, options: LoadPageOptions = {}): Promise<LoadPageResult> {
	const { timeout = 20, headers, maxBytes = MAX_BYTES, signal, method, body } = options;
	const output = await readUrl(url, {
		raw: true,
		browser: false,
		timeoutMs: timeout * 1000,
		headers: headers && Object.entries(headers).map(([name, value]) => ({ name, value })),
		maxBytes,
		signal,
		method,
		body,
	});
	const contentTypeHeader = output.responseHeaders.find(({ name }) => name.toLowerCase() === "content-type")?.value;
	const contentType = output.contentType ?? output.mime ?? contentTypeHeader ?? "";
	const blockedBy = output.verdict === "wall" ? (output.wall ?? "bot protection") : undefined;
	return {
		content:
			output.content ??
			(output.errorBody && !blockedBy ? decodeBody(output.errorBody, contentTypeHeader ?? "") : ""),
		contentType: contentType.split(";", 1)[0].trim().toLowerCase(),
		finalUrl: output.url || url,
		ok: output.kind !== "failed" && !blockedBy,
		status: output.status || undefined,
		truncated: output.truncated,
		error: output.error,
		blockedBy,
	};
}
