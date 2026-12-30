import type { OutputMeta } from "../output-meta-format";
import type { TruncationResult } from "../streaming-output";

/** Display metadata for grep tool results. */
export interface GrepToolDetails {
	truncation?: TruncationResult;
	fileLimitReached?: number;
	perFileLimitReached?: number;
	linesTruncated?: boolean;
	meta?: OutputMeta;
	scopePath?: string;
	matchCount?: number;
	fileCount?: number;
	files?: string[];
	fileMatches?: Array<{ path: string; count: number }>;
	truncated?: boolean;
	error?: string;
	/** Pre-formatted text for the user-visible TUI render. Mirrors the model-facing
	 * `result.text` lines but uses a `│` gutter and `*` to mark match lines (vs space for
	 * context). The TUI uses this directly so it never parses model-facing hashline anchors. */
	displayContent?: string;
	/** Filesystem hyperlink targets of internal URL and web page headers, resolved at execution time. */
	displayTargets?: Record<string, string>;
	/** Absolute base directory used during search. Used by the renderer to resolve
	 * display-relative paths to absolute paths for OSC 8 hyperlinks. */
	searchPath?: string;
	/** Session cwd at search time. The renderer resolves the display-relative
	 * (cwd-relative) header/match paths against this for OSC 8 hyperlinks;
	 * `searchPath` is the scope label target, not the display-path base. */
	cwd?: string;
	/** User-supplied paths whose base directory was missing on disk. The tool
	 * skipped these and continued with the surviving entries; surfaced as a
	 * non-fatal warning in the renderer and in the model-facing text. */
	missingPaths?: string[];
	/** Files skipped as binary although their content matches (cwd-relative display paths). */
	binaryMatches?: string[];
	/** Tool-owned programmatic result, attached at the result builder boundary. */
	structuredContent?: GrepStructuredContent;
}

/** One kept grep match as a programmatic caller consumes it. */
export interface GrepStructuredMatch {
	/** File path, display-relative. */
	path: string;
	/** 1-indexed line number. */
	line: number;
	/** Matched line text. */
	text: string;
}

/** Tool-owned programmatic grep result (`details.structuredContent`), the contract codemode/eval read. */
export interface GrepStructuredContent {
	/** Matching lines kept, in display order. */
	matches: GrepStructuredMatch[];
	/** Total matches kept across files. */
	count: number;
	/** Files with kept matches, display-relative. */
	files: string[];
	/** True when results were cut (file/per-file limits, match cap, output, or line truncation). */
	truncated: boolean;
}

/** Project final grep details and kept match lines onto {@link GrepStructuredContent}. */
export function grepStructuredContent(
	details: GrepToolDetails,
	matches: readonly GrepStructuredMatch[] = [],
): GrepStructuredContent {
	return {
		matches: [...matches],
		count: details.matchCount ?? 0,
		files: details.files ?? [],
		truncated: details.truncated === true || details.linesTruncated === true,
	};
}
