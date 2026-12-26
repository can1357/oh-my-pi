/**
 * The fixed entries a session's artifacts folder holds beside its subagents' `<id>.jsonl` files and `<id>/`
 * folders. The subagent id allocator reserves each one, so no id can name one.
 */

/** The session's `local://` root folder; owned by `internal-urls/local-root.ts`. */
export const LOCAL_ROOT_DIR = "local";
/** The BTW history folder; owned by `session/btw-history.ts`. */
export const BTW_HISTORY_DIR = "btw-history";
/** The `/annotate` drafts folder; owned by `extensibility/custom-commands/bundled/annotate/draft-store.ts`. */
export const ANNOTATION_DRAFTS_DIR = "annotation-drafts";
/** The change journal's blob folder; owned by `commit/selective/journal.ts`. */
export const CHANGE_BLOBS_DIR = "blobs";
/** The stem of the change journal file; owned by `commit/selective/journal.ts`. */
export const CHANGE_JOURNAL_STEM = "changes";
/** The change journal file; owned by `commit/selective/journal.ts`. */
export const CHANGE_JOURNAL_FILE = `${CHANGE_JOURNAL_STEM}.jsonl`;
/** Older records of the change journal, compressed by `omp gc`; owned by `commit/selective/journal-file.ts`. */
export const CHANGE_JOURNAL_ARCHIVE_FILE = `${CHANGE_JOURNAL_FILE}.zst`;
/** The folder of media that MCP tools return; owned by `mcp/tool-bridge.ts`. */
export const MCP_MEDIA_DIR = "mcp";
/** The folder of URL bodies saved for tools that need a file; owned by `tools/fetch.ts`. */
export const URL_SEARCH_DIR = "url-search";

/** The id stem of each entry above: an id equal to one, in any letter case, would write into or take that entry. */
export const RESERVED_AGENT_IDS: readonly string[] = [
	LOCAL_ROOT_DIR,
	BTW_HISTORY_DIR,
	ANNOTATION_DRAFTS_DIR,
	CHANGE_BLOBS_DIR,
	CHANGE_JOURNAL_STEM,
	MCP_MEDIA_DIR,
	URL_SEARCH_DIR,
];
