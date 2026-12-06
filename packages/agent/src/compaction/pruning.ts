/**
 * Tool output pruning utilities for compaction.
 */

import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { Tokenizer } from "../tokenizer";
import type { AgentMessage, AgentToolCall } from "../types";
import type { SessionEntry } from "./entries";
import { invalidateMessageCache } from "./message-cache";
import {
	collectToolCallsById,
	getToolResultMessage,
	isProtectedToolResult,
	isSkillReadToolResult,
	type ProtectedToolMatcher,
} from "./tool-protection";
import { isAlternateFormReadSelector, splitReadSelector } from "./utils";

export interface PruneResult {
	prunedCount: number;
	tokensSaved: number;
	/**
	 * Restore every result this pass blanked. Pruning mutates entries in place,
	 * so a caller whose persistence of the pruned history fails calls this to keep
	 * memory matching what is durable.
	 */
	undo(): void;
}

/** One result a {@link pruneSupersededToolResults} pass blanked. */
export interface PrunedResult {
	/** Index of the result's entry in the pass's `entries`. */
	index: number;
	/** Estimated tokens blanking it saved. */
	tokensSaved: number;
}

/** A {@link pruneSupersededToolResults} pass, itemized so callers can attribute its savings by position. */
export interface SupersedePruneResult extends PruneResult {
	/** Every result the pass blanked. */
	pruned: readonly PrunedResult[];
}

const NOTHING_SUPERSEDED: SupersedePruneResult = { prunedCount: 0, tokensSaved: 0, undo: () => {}, pruned: [] };

/** Blank `message` to `notice`, returning the step that restores it. */
function blankToolResult(message: ToolResultMessage, notice: string, prunedAt: number): () => void {
	const { content, prunedAt: previousPrunedAt } = message;
	message.content = [{ type: "text", text: notice }];
	message.prunedAt = prunedAt;
	invalidateMessageCache(message as AgentMessage);
	return () => {
		message.content = content;
		message.prunedAt = previousPrunedAt;
		invalidateMessageCache(message as AgentMessage);
	};
}

/** Combine per-message restore steps into one {@link PruneResult.undo}. */
function undoAll(steps: Array<() => void>): () => void {
	return () => {
		for (const step of steps) step();
	};
}

/** Exact placeholder written over a superseded tool result. */
export const SUPERSEDED_NOTICE = "[Superseded by a newer read of this file]";

/** Exact placeholder written over an elided useless tool result. */
export const USELESS_NOTICE = "[Uneventful result elided]";

/**
 * Maps a tool call to a supersede key. Results sharing a key form a group in
 * which a newer successful result supersedes every older one. A key `K` also
 * covers keys with prefix `K + "\u0000"`: they are superseded only when the
 * newest successful result for `K` is complete (see
 * {@link SupersedeCompleteFn}). Return `undefined` to exempt a call from
 * supersede grouping.
 */
export type SupersedeKeyFn = (toolName: string, args: Record<string, unknown>) => string | undefined;

/**
 * Whether a successful keyed result shows its whole target, so a result for a
 * parent key (e.g. a selector-free read) may supersede child-key results (e.g.
 * range reads). A summary, truncated page, or notice is not complete.
 */
export type SupersedeCompleteFn = (message: ToolResultMessage) => boolean;

export interface SupersedePruneConfig {
	/** Supersede key function; a newer successful result with the same key supersedes older ones (see {@link SupersedeKeyFn}). */
	supersedeKey?: SupersedeKeyFn;
	/**
	 * Whether a successful keyed result is complete. Absent, every successful
	 * result is complete. Child-key results are superseded only when the parent
	 * key's newest successful result is complete; same-key results follow
	 * newest-wins, since a same-key re-read that shows a different view means
	 * the target changed. A failed result supersedes only older failed results.
	 *
	 * Trade-off, by design: after `read foo.ts:50-200` → edit → a bare
	 * `read foo.ts` that returns a summary, the pre-edit range stays in context
	 * until a complete bare read or a same-range re-read. Keeping possibly stale
	 * detail is preferred over losing detail the summary does not show.
	 */
	supersedeComplete?: SupersedeCompleteFn;
	/** Also prune results flagged useless by their tool. Default false. */
	pruneUseless?: boolean;
	/**
	 * First entry a compaction or shake is rewriting, so the next request
	 * re-sends it and everything after it uncached anyway: candidates from it on
	 * prune even though an earlier request already sent them. Undefined on a
	 * normal turn; an id absent from `entries` marks nothing.
	 */
	cacheColdFromId?: string;
	/**
	 * The latest request already carried every entry: its reply is not in
	 * `entries` (a caller may keep an empty error or a refusal out of history),
	 * so the latest assistant turn there does not mark where sent entries end.
	 * Only `cacheColdFromId` or an idle flush then reaches a result.
	 */
	allEntriesSent?: boolean;
	/**
	 * Prune all candidates when the last message is at least this old: the
	 * provider prompt cache is then cold, so re-writing it is free. MUST exceed
	 * the cache retention (Anthropic "long" = 1h) or a still-warm prefix is busted
	 * by the flush. Default 30 min — callers on long retention override it;
	 * `Infinity` never flushes (a cache that does not expire).
	 */
	idleFlushMs?: number;
	/** Clock override for tests. */
	now?: number;
	/**
	 * Compaction boundary (`firstKeptEntryId` of the latest compaction). Entries
	 * before it are summarized away and never sent, so they are skipped in every
	 * path — including the idle flush — to avoid pointless history churn.
	 * Undefined = no compaction (the whole branch is sent).
	 */
	keepBoundaryId?: string;
	/** Tool-result protection matchers. String entries protect every result from that tool; predicates may inspect the paired tool call. */
	protectedTools: ProtectedToolMatcher[];
}

/** Default tool-result protection: skill content stays in context. */
export const DEFAULT_PRUNE_CONFIG: Pick<SupersedePruneConfig, "protectedTools"> = {
	protectedTools: ["skill", isSkillReadToolResult],
};

const DEFAULT_IDLE_FLUSH_MS = 30 * 60_000;

/**
 * Index of the first entry the provider prompt cache cannot serve to the next
 * request, so rewriting results from it on costs no cache: 0 once the last
 * message is `idleFlushMs` old (the cache expired), else the first entry after
 * the latest assistant turn, which no request has sent yet (`entries.length`
 * with `allEntriesSent`), or `cacheColdFromId` when that comes first. Without
 * `allEntriesSent`, a branch with no assistant turn has sent nothing.
 */
function cacheColdStart(entries: readonly SessionEntry[], config: SupersedePruneConfig): number {
	let coldStart = config.allEntriesSent ? entries.length : 0;
	let lastMessage = true;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const message = entry.message as AgentMessage;
		if (lastMessage) {
			lastMessage = false;
			const timestamp = message.timestamp;
			const idleFlushMs = config.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS;
			if (typeof timestamp === "number" && (config.now ?? Date.now()) - timestamp >= idleFlushMs) return 0;
			if (config.allEntriesSent) break;
		}
		if (message.role === "assistant") {
			coldStart = i + 1;
			break;
		}
	}
	if (config.cacheColdFromId !== undefined) {
		for (let i = coldStart - 1; i >= 0; i--) {
			if (entries[i].id === config.cacheColdFromId) return i;
		}
	}
	return coldStart;
}

/**
 * Size floor for blanking a tool result to a size placeholder. Below this the
 * placeholder itself (~8 tokens) recovers nothing, so a sub-floor result grows
 * the context (and churns the prompt cache) instead of shrinking it.
 * Superseded/useless results keep their own rules: useless already drops
 * no-savings candidates, superseded prunes for correctness regardless of size.
 */
export const MIN_PRUNE_TOKENS = 50;

function estimatePrunedSavings(tokens: number, notice: string): number {
	const noticeTokens = Math.ceil(notice.length / 4);
	return Math.max(0, tokens - noticeTokens);
}

/**
 * Resolve the array index of the compaction boundary (`keepBoundaryId`). Entries
 * before this index are summarized away by the latest compaction and never sent,
 * so prune passes must not mutate them. Returns 0 when there is no boundary (no
 * compaction → whole branch is sent) or the id is absent from `entries`.
 */
function resolveBoundaryIndex(entries: readonly SessionEntry[], keepBoundaryId: string | undefined): number {
	if (keepBoundaryId === undefined) return 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].id === keepBoundaryId) return i;
	}
	return 0;
}

/**
 * Tool-call lookup for results in `entries[start, end)`. Calls there are
 * indexed eagerly; earlier ones only on the first miss, so lookups match a
 * whole-branch scan while the common case never walks history before `start`.
 */
class SentToolCalls {
	readonly #entries: readonly SessionEntry[];
	readonly #start: number;
	readonly #sent: Map<string, AgentToolCall>;
	#prefix: Map<string, AgentToolCall> | undefined;

	constructor(entries: readonly SessionEntry[], start: number) {
		this.#entries = entries;
		this.#start = start;
		this.#sent = collectToolCallsById(entries, start);
	}

	get(id: string): AgentToolCall | undefined {
		const call = this.#sent.get(id);
		if (call !== undefined || this.#start === 0) return call;
		this.#prefix ??= collectToolCallsById(this.#entries, 0, this.#start);
		return this.#prefix.get(id);
	}
}

interface SupersedeCandidate {
	/** Index of the result's entry in `entries`. */
	index: number;
	message: ToolResultMessage;
	tokens: number;
	/** Placeholder text written over the blanked result. */
	notice: string;
}

/**
 * Newer results of one key. An entry exists once any newer result (even a
 * failed one) was seen. `complete` describes the newest successful result
 * only: older successes of the key are superseded, so they cannot vouch for
 * child keys.
 */
interface NewerResults {
	success: boolean;
	complete: boolean;
}

/**
 * Collect superseded tool results: for every unpruned, unprotected tool result
 * whose paired call resolves a supersede key, a LATER successful result of the
 * same key supersedes it, as does its `"\u0000"`-prefix parent key when that
 * key's newest successful result is complete. A failed result supersedes only
 * older failed results; an older failed result is superseded by any later
 * result of its key or a later successful result of its parent key.
 */
function collectSupersededResults(
	entries: readonly SessionEntry[],
	start: number,
	tokenizer: Tokenizer,
	toolCalls: SentToolCalls,
	supersedeKey: SupersedeKeyFn,
	supersedeComplete: SupersedeCompleteFn | undefined,
	protectedTools: readonly ProtectedToolMatcher[],
): SupersedeCandidate[] {
	// Walk newest → oldest: supersession only depends on NEWER results, so
	// stopping at `start` yields exactly the full scan's candidates at/after it.
	const candidates: SupersedeCandidate[] = [];
	const newerByKey = new Map<string, NewerResults>();
	for (let i = entries.length - 1; i >= start; i--) {
		const entry = entries[i];
		const message = getToolResultMessage(entry);
		if (!message || message.prunedAt !== undefined) continue;
		const toolCall = toolCalls.get(message.toolCallId);
		if (!toolCall) continue;
		if (isProtectedToolResult(message, toolCall, protectedTools)) continue;
		const key = supersedeKey(toolCall.name, toolCall.arguments as Record<string, unknown>);
		if (key === undefined) continue;
		const separator = key.indexOf("\u0000");
		const sameKey = newerByKey.get(key);
		const parent = separator >= 0 ? newerByKey.get(key.slice(0, separator)) : undefined;
		const superseded = message.isError
			? sameKey !== undefined || parent?.success === true
			: sameKey?.success === true || parent?.complete === true;
		const newer = sameKey ?? { success: false, complete: false };
		if (!message.isError && !newer.success) {
			newer.success = true;
			newer.complete = supersedeComplete?.(message) ?? true;
		}
		newerByKey.set(key, newer);
		if (!superseded) continue;
		candidates.push({
			index: i,
			message,
			tokens: tokenizer.countMessage(message as AgentMessage),
			notice: SUPERSEDED_NOTICE,
		});
	}
	return candidates.reverse();
}

/**
 * Collect tool results their tool flagged contextually useless (zero matches,
 * elapsed wait): unpruned, non-error, unprotected, not in `exclude`, and large
 * enough that blanking to {@link USELESS_NOTICE} actually saves tokens.
 * Returned in message order.
 */
function collectUselessResults(
	entries: readonly SessionEntry[],
	start: number,
	tokenizer: Tokenizer,
	toolCalls: SentToolCalls,
	protectedTools: readonly ProtectedToolMatcher[],
	exclude: ReadonlySet<ToolResultMessage>,
): SupersedeCandidate[] {
	const candidates: SupersedeCandidate[] = [];
	for (let i = start; i < entries.length; i++) {
		const entry = entries[i];
		const message = getToolResultMessage(entry);
		if (message?.useless !== true || message.prunedAt !== undefined || message.isError === true) continue;
		if (exclude.has(message)) continue;
		if (isProtectedToolResult(message, toolCalls.get(message.toolCallId), protectedTools)) continue;
		const tokens = tokenizer.countMessage(message as AgentMessage);
		if (estimatePrunedSavings(tokens, USELESS_NOTICE) <= 0) continue;
		candidates.push({ index: i, message, tokens, notice: USELESS_NOTICE });
	}
	return candidates;
}

/**
 * Prune superseded tool results (e.g. stale `read` outputs replaced by a newer
 * read of the same file) and, when `pruneUseless` is set, results their tool
 * flagged contextually useless — only where the provider prompt cache cannot
 * hold them (see `cacheColdStart`). A result an earlier request already sent
 * stays byte-identical on a normal turn: rewriting it would re-send everything
 * after it uncached. Compactions and shakes, which re-send their span anyway,
 * pass `cacheColdFromId` to reclaim such results; an idle gap past
 * `idleFlushMs` flushes them all. Never mutates entries before
 * `keepBoundaryId` (summarized away — not sent), and walks history before the
 * cold region only to resolve a candidate's tool call.
 */
export function pruneSupersededToolResults(
	entries: readonly SessionEntry[],
	tokenizer: Tokenizer,
	config: SupersedePruneConfig,
): SupersedePruneResult {
	const coldStart = cacheColdStart(entries, config);
	if (coldStart >= entries.length) return NOTHING_SUPERSEDED;
	const start = Math.max(resolveBoundaryIndex(entries, config.keepBoundaryId), coldStart);
	const toolCalls = new SentToolCalls(entries, start);
	const candidates = config.supersedeKey
		? collectSupersededResults(
				entries,
				start,
				tokenizer,
				toolCalls,
				config.supersedeKey,
				config.supersedeComplete,
				config.protectedTools,
			)
		: [];
	if (config.pruneUseless) {
		const exclude = new Set(candidates.map(candidate => candidate.message));
		for (const candidate of collectUselessResults(
			entries,
			start,
			tokenizer,
			toolCalls,
			config.protectedTools,
			exclude,
		)) {
			candidates.push(candidate);
		}
	}
	if (candidates.length === 0) return NOTHING_SUPERSEDED;

	const prunedAt = Date.now();
	let tokensSaved = 0;
	const pruned: PrunedResult[] = [];
	const steps: Array<() => void> = [];
	for (const candidate of candidates) {
		const saved = estimatePrunedSavings(candidate.tokens, candidate.notice);
		tokensSaved += saved;
		pruned.push({ index: candidate.index, tokensSaved: saved });
		steps.push(blankToolResult(candidate.message, candidate.notice, prunedAt));
	}
	return { prunedCount: candidates.length, tokensSaved, pruned, undo: undoAll(steps) };
}

/**
 * Supersede key for the `read` tool: the file path with the trailing line/raw
 * selector stripped (the read tool's own splitter grammar via
 * {@link splitReadSelector}, e.g. `src/foo.ts:50-200`, `:2-4:raw`).
 * Internal/URL-scheme paths (`skill://…`, `https://…`) are exempt.
 * Selector-free reads key on the bare path; line-range reads key on
 * `path + "\u0000" + selector`, so a complete bare-path read can supersede them.
 * `raw` and `conflicts` reads show a different form than a plain read (e.g. raw
 * notebook JSON vs converted notebook text), so they key on
 * `path + "\u0001" + selector` and are superseded only by the same selector.
 */
export function readToolSupersedeKey(toolName: string, args: Record<string, unknown>): string | undefined {
	if (toolName !== "read") return undefined;
	const path = args.path;
	if (typeof path !== "string" || path.length === 0) return undefined;
	if (path.includes("://")) return undefined;
	const { path: base, sel } = splitReadSelector(path);
	if (sel === undefined) return base;
	return `${base}${isAlternateFormReadSelector(sel) ? "\u0001" : "\u0000"}${sel}`;
}
