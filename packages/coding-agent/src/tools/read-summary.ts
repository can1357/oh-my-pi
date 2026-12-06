import * as path from "node:path";
import { type SummaryResult, summarizeCodeAsync } from "@oh-my-pi/pi-natives";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { isMarkdownPath } from "../utils/lang-from-path";
import type { ToolSession } from "../sdk";
import { resolveFileDisplayMode } from "../utils/file-display-mode";
import { ensureGrammar } from "../utils/grammars";
import { countSplitLines } from "./read-format";
import { formatReadSummary } from "./details/read";
import { throwIfAborted } from "./tool-errors";
import { getToolConversationState } from "./tool-state";
import {
	cfgReadSummarizeMinBodyLines,
	cfgReadSummarizeMinCommentLines,
	cfgReadSummarizeMinTotalLines,
	cfgReadSummarizeUnfoldLimit,
	cfgReadSummarizeUnfoldUntil,
} from "./settings";

// Per-session LRU of tree-sitter summaries keyed on the freshly read content's hash (+ path + fold settings):
// a hit only reuses the deterministic ~15ms parse, so there is no staleness window. Unusable results (not
// parsed, or nothing elided) are memoized as `false`, since their kept segments embed the whole source.
const SUMMARY_CACHE_MAX = 48;
export const MAX_SUMMARY_BYTES = 2 * 1024 * 1024;
export const MAX_SUMMARY_LINES = 20_000;
/** Prose files (Markdown flavors and plain text) skip summarization unless `read.summarize.prose` opts them in. */
export function isProseSummaryPath(filePath: string): boolean {
	return isMarkdownPath(filePath) || path.extname(filePath).toLowerCase() === ".txt";
}

export function routeReadThroughBridge(
	session: ToolSession,
	absolutePath: string,
	options?: { line?: number; limit?: number },
): Promise<string> | undefined {
	const bridge = session.getClientBridge?.();
	if (!bridge?.capabilities.readTextFile || !bridge.readTextFile) return undefined;
	return bridge.readTextFile({ path: absolutePath, ...options });
}
/**
 * Structural summary of `absolutePath`, or `null` when too large, at most `read.summarize.minTotalLines` lines long,
 * or unparseable. `diskText` spares a caller that already read the file a second read; an ACP bridge still wins (the
 * editor buffer is the truth).
 */
export async function trySummarize(
	session: ToolSession,
	absolutePath: string,
	fileSize: number,
	signal?: AbortSignal,
	diskText?: string,
): Promise<SummaryResult | null> {
	if (fileSize > MAX_SUMMARY_BYTES) return null;

	try {
		throwIfAborted(signal);
		const bridgePromise = routeReadThroughBridge(session, absolutePath);
		const readDisk = async () => diskText ?? (await Bun.file(absolutePath).text());
		const code = bridgePromise !== undefined ? await bridgePromise.catch(readDisk) : await readDisk();
		throwIfAborted(signal);
		// Counted as read pages count lines (a terminal LF closes the last one), so a file of exactly
		// `minTotalLines` lines comes back verbatim like any shorter one.
		const lineCount = countSplitLines(code);
		if (lineCount > MAX_SUMMARY_LINES) return null;
		if (lineCount <= cfgReadSummarizeMinTotalLines.get(session.settings)) return null;

		const folds = {
			minBodyLines: cfgReadSummarizeMinBodyLines.get(session.settings),
			minCommentLines: cfgReadSummarizeMinCommentLines.get(session.settings),
			unfoldUntilLines: cfgReadSummarizeUnfoldUntil.get(session.settings),
			unfoldLimitLines: cfgReadSummarizeUnfoldLimit.get(session.settings),
		};
		const cache = (getToolConversationState(session).summaryParses ??= new LRUCache<string, SummaryResult | false>({
			max: SUMMARY_CACHE_MAX,
		}));
		const cacheKey = `${absolutePath}\0${Bun.hash(code)}\0${Object.values(folds).join(",")}`;
		const memoized = cache.get(cacheKey);
		if (memoized !== undefined) return memoized || null;
		await ensureGrammar({ path: absolutePath });
		throwIfAborted(signal);
		const result = await summarizeCodeAsync({ code, path: absolutePath, ...folds });
		const usable = result.parsed && result.elided ? result : false;
		cache.set(cacheKey, usable);
		return usable || null;
	} catch {
		return null;
	}
}

/** Read session display preferences and format a structural summary; `rowPrefixes` records whether its rows carry `N:`/`N|` prefixes. */
export function renderSummary(session: ToolSession, summary: SummaryResult) {
	const displayMode = resolveFileDisplayMode(session);
	return { ...formatReadSummary(displayMode, summary), rowPrefixes: displayMode.lineNumbers };
}
