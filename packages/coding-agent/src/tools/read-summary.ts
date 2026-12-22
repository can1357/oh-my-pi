import * as path from "node:path";
import { type SummaryResult, summarizeCodeAsync, wasmGrammarFor } from "@oh-my-pi/pi-natives";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { isMarkdownPath } from "../utils/lang-from-path";
import type { ToolSession } from "../sdk";
import { resolveFileDisplayMode } from "../utils/file-display-mode";
import { ensureGrammar } from "../utils/grammars";
import { countTextLines } from "./read-format";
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

// Built-in extensionless names from crates/ast/src/language/mod.rs. Wasm names
// are available through wasmGrammarFor even before the grammar is installed.
const SHELL_PROFILES = new Set([
	"zshrc",
	"zshenv",
	"zprofile",
	"zlogin",
	"zlogout",
	"zsh_aliases",
	"bashrc",
	"bash_profile",
	"bash_login",
	"bash_logout",
	"bash_aliases",
	"profile",
	"kshrc",
	"mkshrc",
	"shrc",
]);

/** Recognize direct interpreters and the simple env and env -S forms without evaluating arguments. */
function shebangLanguage(filePath: string, code: string): string | undefined {
	if (!code.startsWith("#!") || path.extname(filePath)) return undefined;
	const stem = path.basename(filePath.trimEnd()).replace(/^\./, "");
	if (SHELL_PROFILES.has(stem) || wasmGrammarFor({ path: filePath })) return undefined;

	const [line] = code.split(/[\r\n]/, 1);
	const [command, arg, splitArg] = line
		.slice(2)
		.trim()
		.split(/[ \t]+/, 3);
	let interpreter = command;
	if (path.posix.basename(command) === "env") {
		interpreter = arg;
		if (arg?.startsWith("-S")) {
			const word = arg.slice(2) || splitArg;
			interpreter = word?.replace(/^(["'])(.+)\1$/, "$2");
		}
	}
	if (!interpreter || interpreter.startsWith("-") || /[='"$\\]/.test(interpreter)) return undefined;
	const name = path.posix.basename(interpreter);
	if (/^python(?:[23](?:\.\d+)?)?$/.test(name)) return "python";
	if (name === "node" || name === "nodejs") return "javascript";
	if (name === "sh" || name === "bash" || name === "dash" || name === "ksh" || name === "zsh") return "bash";
	return undefined;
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
 * Structural summary of `absolutePath`, or `null` when too large, too short, or unparseable. `diskText` spares
 * a caller that already read the file a second read; an ACP bridge still wins (the editor buffer is the truth).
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
		const lineCount = countTextLines(code);
		if (lineCount > MAX_SUMMARY_LINES) return null;
		if (lineCount < cfgReadSummarizeMinTotalLines.get(session.settings)) return null;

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
		const grammar = { path: absolutePath, lang: shebangLanguage(absolutePath, code) };
		await ensureGrammar(grammar);
		throwIfAborted(signal);
		const result = await summarizeCodeAsync({ code, ...grammar, ...folds });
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
