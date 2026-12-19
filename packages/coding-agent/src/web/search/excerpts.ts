/**
 * Full source excerpts behind a search result's shortened ones. The result text caps
 * each source's excerpt for the context window; when it shortened any, the complete
 * excerpts the provider returned are saved once per search as a session spill, and the
 * text ends with a `local://` line range per shortened source, as URL reads and the
 * `github` tool point at their full text.
 */
import { flattenLine, logger, spillUrl } from "@oh-my-pi/pi-utils";
import type { SearchResultDetails } from "./types";

type SearchToolResult = { content: Array<{ type: "text"; text: string }>; details: SearchResultDetails };

/** Saves text as a new session spill and returns its id; undefined without a session store. */
export type SaveSpill = (text: string) => Promise<string | undefined>;

/** Longest source excerpt the result text shows whole; `formatForLLM` cuts longer ones. */
const MAX_SOURCE_EXCERPT_CHARS = 240;

/**
 * `result` with a raw read range per source whose excerpt the result text shortened,
 * each reopening exactly the excerpt the provider returned. Unchanged when no excerpt
 * was shortened, the search failed, or the spill could not be saved: a pointer is only
 * emitted to a file that holds the excerpt. `sanitize` redacts each saved piece before
 * the ranges are counted, so a redaction that changes line breaks still lines up.
 */
export async function linkFullExcerpts(
	result: SearchToolResult,
	save: SaveSpill,
	sanitize: (text: string) => string = text => text,
): Promise<SearchToolResult> {
	if (result.details.error) return result;
	let spill = "";
	let line = 1;
	const ranges: Array<{ index: number; from: number; to: number }> = [];
	for (const [i, { title, url, snippet }] of result.details.response.sources.entries()) {
		if (!snippet || snippet.length <= MAX_SOURCE_EXCERPT_CHARS) continue;
		if (spill) {
			spill += "\n";
			line++;
		}
		// A one-line title and URL head the block outside the range, so the range reads back the excerpt alone.
		spill += `${flattenLine(sanitize(`[${i + 1}] ${title} ${url}`))}\n`;
		line++;
		const safe = sanitize(snippet);
		const excerpt = safe.endsWith("\n") ? safe : `${safe}\n`;
		const lineCount = excerpt.split("\n").length - 1;
		spill += excerpt;
		ranges.push({ index: i + 1, from: line, to: line + lineCount - 1 });
		line += lineCount;
	}
	if (ranges.length === 0) return result;

	let id: string | undefined;
	try {
		id = await save(spill);
	} catch (error) {
		logger.warn("Failed to save full web search excerpts", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	if (!id) return result;

	const url = spillUrl(id);
	const pointers = ranges.map(({ index, from, to }) => `[${index}] ${url}:${from}-${to}:raw`);
	const text = `${result.content[0]!.text}\n\nFull text of the shortened excerpts, readable without fetching the pages:\n${pointers.join("\n")}`;
	return { ...result, content: [{ type: "text", text }] };
}
