/**
 * Full source excerpts behind a search result's shortened ones. The result text caps
 * each source's excerpt for the context window; when it shortened any, the complete
 * excerpts the provider returned are saved once per search as a session spill, and the
 * text ends with a `local://` line range per shortened source, as URL reads and the
 * `github` tool point at their full text.
 */
import * as path from "node:path";
import { flattenLine, logger, spillUrl } from "@oh-my-pi/pi-utils";
import { contextLocalProtocolOptions } from "../../internal-urls/context";
import { resolveLocalRoot } from "../../internal-urls/local-root";
import type { ToolSession } from "../../tools";
import { SNIPPET_CHARS, type SearchResultDetails } from "./types";

type SearchToolResult = { content: Array<{ type: "text"; text: string }>; details: SearchResultDetails };

/** Saves text as a new session spill and returns its id; undefined once the session is released. */
export type SaveSpill = (text: string) => Promise<string | undefined>;

/**
 * Saves into the session's spill store when `read` resolves `local://` to that same root, else
 * undefined: an SDK host can pin `localProtocolOptions` to another root, where the spill's id would
 * name a missing or unrelated file.
 */
export function sessionSpillSaver(session: ToolSession): SaveSpill | undefined {
	const spillDir = session.getArtifactManager?.()?.dir;
	const saveArtifact = session.sessionManager?.saveArtifact;
	if (!spillDir || !saveArtifact) return undefined;
	// Without a caller mapping, read can fall back to a different session's process-wide root.
	const options = contextLocalProtocolOptions(session);
	if (!options || path.resolve(spillDir) !== path.resolve(resolveLocalRoot(options))) return undefined;
	return text => saveArtifact.call(session.sessionManager, text);
}

/**
 * `result` with a raw read range per source whose excerpt the result text shortened,
 * each reopening exactly the excerpt the provider returned. Unchanged when no excerpt
 * was shortened, the search failed, `save` is undefined, or the save failed: a pointer
 * is only emitted to a file that holds the excerpt. `sanitize` redacts each saved piece
 * before the ranges are counted, so a redaction that changes line breaks still lines up.
 */
export async function linkFullExcerpts(
	result: SearchToolResult,
	save: SaveSpill | undefined,
	sanitize: (text: string) => string = text => text,
): Promise<SearchToolResult> {
	if (!save || result.details.error) return result;
	let spill = "";
	let line = 1;
	const ranges: Array<{ index: number; from: number; to: number }> = [];
	for (const [i, { title, url, snippet }] of result.details.response.sources.entries()) {
		if (!snippet || snippet.length <= SNIPPET_CHARS) continue;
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
