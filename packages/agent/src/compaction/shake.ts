/**
 * Context-reducing surgical compaction ("shake").
 *
 * `shake` reduces live context progressively in relevance order:
 * 1. Dead-weight elision (useless tool results, superseded file reads).
 * 2. Structural compaction (head/tail + structural anchors + recovery pointer)
 *    on low-relevance tool results and blocks.
 * 3. Full elision of low-relevance regions, followed (when `targetTokens` is
 *    set and still over budget) by paired `(toolCall, toolResult)` exchange
 *    collapse so skeleton framing from irrelevant turns never starves
 *    high-relevance turns of budget.
 * 4. High-relevance compaction/elision and (as a last resort under tight
 *    budgets) long non-tail assistant prose and soft protect-tail trimming,
 *    always keeping the latest assistant reply intact, and the newest user
 *    message unless `ShakeConfig.newestUserBlocks` is set.
 *
 * Text the user typed is never trimmed; only large fenced/XML blocks inside
 * their older messages are. Their newest message loses such a block only in a
 * rescue pass or a manual shake (`ShakeConfig.newestUserBlocks`). A parent agent's
 * message to an idle subagent is treated the same way.
 *
 * Assistant thinking is a candidate whenever the caller measures what dropping
 * it saves on the wire (`ShakeConfig.thinkingSavings`); it is only ever elided
 * whole, never compacted, since signed reasoning cannot be rewritten in place.
 * A signature can also cover the turn's other blocks, so rewriting any of them
 * drops the turn's thinking too, even when that saves nothing.
 *
 * Tool-call arguments are never rewritten in place: the model copies its own
 * past calls, placeholders included, into new ones. An oversized call input is
 * reclaimed only by collapsing its whole `(toolCall, toolResult)` exchange into
 * a stub pair (emptied call + harness note in the result).
 *
 * Relevance scores may come from an external contextual ranker (such as
 * Spotlight given a followup query) or fall back to deterministic algorithmic
 * ranking (recency + region kind + dead-weight signals). This module is the
 * pure layer — region detection, progressive planning, and in-place mutation
 * only. Artifact offload, persistence, Spotlight RPC, and provider-session
 * teardown are orchestrated by the caller (`SessionMaintenance`).
 *
 * Layering mirrors `pruning.ts`: no I/O here.
 */

import type { AssistantMessage, Message, TextContent, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	compactShakeText,
	DEFAULT_PROSE_MIN_TOKENS,
	IRC_TAG,
	shakeBlockRanges,
	shakeCompactFooter,
	shakePlaceholder,
} from "@oh-my-pi/pi-utils/shake-text";
import { patchInputPaths } from "@oh-my-pi/pi-utils/edit-input-paths";
import type { Tokenizer } from "../tokenizer";
import type { AgentMessage } from "../types";
import type { CustomMessageEntry, SessionEntry, SessionMessageEntry } from "./entries";
import { invalidateMessageCache } from "./message-cache";
import {
	BASE_PROTECTED_TOOLS,
	collectToolCallsById,
	getToolResultMessage,
	isArtifactRecoveryToolResult,
	isProtectedToolResult,
	type ProtectedToolMatcher,
} from "./tool-protection";

export interface ShakeConfig {
	/** Keep the most recent context tokens (across all entries) intact during Stages 1–3. */
	protectTokens: number;
	/** Leave everything after the latest assistant message intact in every stage: the model has not read it yet. */
	protectUnread?: boolean;
	/** Only shake when total estimated savings meets this threshold. */
	minSavings: number;
	/** Tool-result protection matchers. String entries protect every result from that tool; predicates may inspect the paired tool call. */
	protectedTools: readonly ProtectedToolMatcher[];
	/** Minimum token size for a fenced/XML block to be eligible. */
	fenceMinTokens: number;
	/**
	 * Compaction boundary (`firstKeptEntryId` of the latest compaction). Entries
	 * before it are summarized away and never sent, so they are skipped — shaking
	 * them only churns persisted history. Undefined = no compaction (whole branch
	 * is sent). Note: shake still elides the warm cached prefix at/after the
	 * boundary — that is its job as a compaction-class reducer.
	 */
	keepBoundaryId?: string;
	/**
	 * Target post-shake token budget across entries from `keepBoundaryId` onward.
	 * When set, progressive trimming escalates in ascending relevance order and
	 * stops as soon as estimated context `<= targetTokens`.
	 */
	targetTokens?: number;
	/** Tokens in one string argument (e.g. `write.content`, `edit.input`) that make its exchange collapsible without a token budget. */
	toolCallArgMinTokens?: number;
	/** Minimum token size for non-tail prose text blocks eligible in Stage 4 deep trim. */
	proseMinTokens?: number;
	/**
	 * Whether Stage 2 structural compaction runs before full elision.
	 * Enabled by default; disabled for overflow rescue where maximum immediate
	 * token reduction is required.
	 */
	compactStage?: boolean;
	/**
	 * Make large fenced/XML blocks in the newest user message eligible; `"only"` makes nothing else eligible.
	 * Off by default: only a manual shake and a rescue may cut what the user just sent.
	 */
	newestUserBlocks?: boolean | "only";
	/**
	 * Context tokens the next request stops sending when an assistant turn drops
	 * its thinking blocks; `undefined` when the provider replays the turn
	 * natively, which keeps them. Thinking is a shake candidate only when set:
	 * this layer cannot see the wire.
	 */
	thinkingSavings?: (message: AssistantMessage) => number | undefined;
}

/** Auto-shake config: protects the live tail, conservative thresholds. */
export const DEFAULT_SHAKE_CONFIG: ShakeConfig = {
	protectTokens: 16_000,
	minSavings: 4_000,
	protectedTools: [...BASE_PROTECTED_TOOLS, isArtifactRecoveryToolResult],
	fenceMinTokens: 400,
};

/**
 * Aggressive: no savings threshold and trims eligible regions across history,
 * artifact recovery reads included. Still keeps a small recent tail so it
 * cannot strip the tool results the agent is currently working from (#7776).
 */
export const AGGRESSIVE_SHAKE_CONFIG: ShakeConfig = {
	protectTokens: 4_000,
	minSavings: 0,
	protectedTools: BASE_PROTECTED_TOOLS,
	fenceMinTokens: 400,
};

/** Manual shakes (`/shake`, `/compact shake`, `/compact spotlight`): the user's full escape hatch, newest message included. */
export const MANUAL_SHAKE_CONFIG: ShakeConfig = { ...AGGRESSIVE_SHAKE_CONFIG, newestUserBlocks: true };

/** Compaction dead-end rescue: aggressive reach, full elision, artifact recovery reads stay protected. */
export const RESCUE_SHAKE_CONFIG: ShakeConfig = {
	...AGGRESSIVE_SHAKE_CONFIG,
	// Rescue must be able to elide the newest oversized result even inside the
	// manual preset's recent-tail window (#7776) — a dead-end recovery that
	// cannot drop its blocker is not a recovery.
	protectTokens: 0,
	compactStage: false,
	newestUserBlocks: true,
	protectedTools: [...AGGRESSIVE_SHAKE_CONFIG.protectedTools, isArtifactRecoveryToolResult],
};

/** Rough token cost of a placeholder line; floors tool-result regions and feeds the savings gate. */
const PLACEHOLDER_TOKEN_ESTIMATE = 16;
/**
 * Token cost of the `toolCall` block a collapsed exchange keeps: the call
 * survives with `arguments = {}`, so only the id/name/empty-object shell is
 * billed. This is what the assistant turn still sends, not what it saves.
 */
const COLLAPSED_CALL_STUB_TOKENS = 12;
/**
 * Token cost of the one-line note a collapsed exchange leaves in its tool
 * result. The result itself still reaches the provider (dropping it would
 * orphan the kept `toolCall`), so a collapse saves `region.tokens` minus the
 * call stub and this note, never the whole exchange.
 */
const COLLAPSED_STUB_NOTE_TOKENS = 18;
/** Total survivor cost of one collapsed exchange: kept call stub + result note. */
const COLLAPSED_EXCHANGE_STUB_TOKENS = COLLAPSED_CALL_STUB_TOKENS + COLLAPSED_STUB_NOTE_TOKENS;

/** The note a collapsed exchange writes into its tool result (harness voice, see #22412). */
function collapsedExchangeNote(toolName: string, replacement: string): string {
	const recoverMatch = /— recover: ([^\s]+)/.exec(replacement);
	return `[collapsed 1 tool call (${toolName})${recoverMatch ? ` — recover: ${recoverMatch[1]}` : ""}]`;
}
/** Default {@link ShakeConfig.toolCallArgMinTokens}. */
const DEFAULT_TOOL_CALL_ARG_MIN_TOKENS = 200;
/** Fraction of non-dead-weight eligible regions kept structurally compacted in unbudgeted progressive `/shake`. */
const UNBUDGETED_COMPACT_TOP_FRACTION = 0.3;
/** Minimum relative token reduction required for Stage 2 structural compaction to beat keeping/eliding. */
const MIN_COMPACT_SAVINGS_RATIO = 0.35;
/** Minimum absolute tokens saved for Stage 2 structural compaction to be worthwhile. */
const MIN_COMPACT_SAVINGS_TOKENS = 48;
/** Score boundary separating low-relevance regions (shed aggressively first) from high-relevance regions. */
const HIGH_RELEVANCE_THRESHOLD = 0.55;

interface ShakeRegionBase {
	/** Entry index on the branch. */
	entryIndex: number;
	/** 1-based user turn number (0 for entries before the first user message). */
	turnIndex: number;
	/** Whether this region sits inside the configured `protectTokens` tail. */
	inProtectTail: boolean;
	/** Estimated tokens in the removable/compactable content only; retained images are excluded. */
	tokens: number;
	originalText: string;
	/** Human label for the offload doc (tool name, role, or customType). */
	label: string;
}

/** A located eligible tool-result region. */
export interface ToolResultShakeRegion extends ShakeRegionBase {
	kind: "toolResult";
	entry: SessionMessageEntry;
	toolCallId: string;
	toolName: string;
	/** Compact summary of paired tool-call arguments (path, command, query, etc.). */
	toolArgsSummary: string;
	isError: boolean;
	useless: boolean;
	/** True when a later read of the same target or a later edit/write to the same file supersedes this result. */
	superseded: boolean;
}

/**
 * A paired `(toolCall, toolResult)` exchange that can be collapsed atomically
 * out of LLM context (emptying the `toolCall` arguments in `assistantEntry` and
 * rewriting the paired `toolResult` into a compact note; see
 * {@link applyCollapsedExchanges}). Every exchange is a candidate under a token
 * budget; without one, only exchanges whose call input is oversized.
 */
export interface ToolExchangeCollapseRegion extends ShakeRegionBase {
	kind: "toolExchange";
	/** The `toolResult` entry being collapsed out of LLM context. */
	entry: SessionMessageEntry;
	/** The `assistant` entry owning the paired `toolCall` block. */
	assistantEntry: SessionMessageEntry;
	assistantEntryIndex: number;
	toolCallId: string;
	toolName: string;
	toolArgsSummary: string;
	/** Total estimated tokens of the paired toolCall block + toolResult message. */
	callTokens: number;
	resultTokens: number;
	isError: boolean;
	useless: boolean;
	superseded: boolean;
}

/** A located eligible fenced/XML block inside a message or custom message. */
export interface BlockShakeRegion extends ShakeRegionBase {
	kind: "block";
	entry: SessionMessageEntry | CustomMessageEntry;
	/** Index into the content array, or -1 for string-form content. */
	blockIndex: number;
	/** Character offsets into the target text (start inclusive, end exclusive). */
	start: number;
	end: number;
}

/** A long assistant text block eligible only during Stage 4 deep trim when a strict token budget is set. */
export interface ProseShakeRegion extends ShakeRegionBase {
	kind: "prose";
	entry: SessionMessageEntry | CustomMessageEntry;
	/** Index into the content array, or -1 for string-form content. */
	blockIndex: number;
	start: number;
	end: number;
}

/**
 * Every thinking and redacted-thinking block of one assistant turn. Elision
 * drops them without a placeholder: signed reasoning cannot be rewritten in
 * place, and the turn's visible reply and tool calls carry its outcome.
 * `tokens` is 0 when dropping them saves nothing (e.g. signed empty thinking);
 * such a region is elided only along with another rewrite of the same turn.
 */
export interface ThinkingShakeRegion extends ShakeRegionBase {
	kind: "thinking";
	entry: SessionMessageEntry;
	/** Thinking blocks removed with the region. */
	blocks: number;
}

export type ShakeRegion =
	| ToolResultShakeRegion
	| ToolExchangeCollapseRegion
	| BlockShakeRegion
	| ProseShakeRegion
	| ThinkingShakeRegion;

/** Stable structural key for a {@link ShakeRegion}, independent of object identity across scans. */
export function shakeRegionKey(region: ShakeRegion): string {
	switch (region.kind) {
		case "toolResult":
			return `${region.entryIndex}:toolResult`;
		case "toolExchange":
			return `${region.entryIndex}:toolExchange:${region.toolCallId}`;
		case "block":
		case "prose":
			return `${region.entryIndex}:${region.kind}:${region.blockIndex}:${region.start}:${region.end}`;
		case "thinking":
			return `${region.entryIndex}:thinking`;
	}
}

/** `content` without thinking or redacted-thinking blocks: what an assistant turn keeps once its reasoning is shaken. */
export function stripThinking(content: AssistantMessage["content"]): AssistantMessage["content"] {
	return content.filter(block => block.type !== "thinking" && block.type !== "redactedThinking");
}

/** Session entries mutated when `region` is applied (used for atomic rollback snapshots). */
export function shakeRegionTouchedEntries(region: ShakeRegion): SessionEntry[] {
	return region.kind === "toolExchange" ? [region.entry, region.assistantEntry] : [region.entry];
}

/** Trim decision applied to one region. */
export type ShakeActionLevel = "compact" | "elide" | "collapse";

/** One planned replacement produced by {@link planProgressiveShake}. */
export interface ProgressiveShakeItem {
	region: ShakeRegion;
	level: ShakeActionLevel;
	/** 1-based region number inside the recovery artifact. */
	regionNumber: number;
	/** Relevance score in [0, 1] used to order shedding. */
	score: number;
	replacement: string;
	replacementTokens: number;
}

/** Full output of {@link planProgressiveShake}. */
export interface ProgressiveShakePlan {
	/** Ordered planned mutations (document order; safe to pass straight to `applyShakeRegions`). */
	items: ProgressiveShakeItem[];
	/** Regions whose originals must be persisted to the recovery artifact (in `regionNumber` order). */
	artifactRegions: ShakeRegion[];
	/** Estimated branch tokens (from `keepBoundaryId` onward) before shaking. */
	tokensBefore: number;
	/** Estimated branch tokens (from `keepBoundaryId` onward) after shaking. */
	tokensAfter: number;
	/** Estimated tokens reclaimed (`tokensBefore - tokensAfter`). */
	tokensFreed: number;
	toolResultsCompacted: number;
	toolResultsDropped: number;
	blocksCompacted: number;
	blocksDropped: number;
	proseCompacted: number;
	proseDropped: number;
	thinkingBlocksDropped: number;
	/** Highest aggression stage activated (0 = no-op, 1 = dead-weight, 2 = compact, 3 = elide/collapse, 4 = deep trim). */
	stageReached: 0 | 1 | 2 | 3 | 4;
}

function toolResultText(
	message: ToolResultMessage,
	tokenizer: Tokenizer,
): { originalText: string; tokens: number } | undefined {
	const fragments: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.length > 0) fragments.push(block.text);
	}
	if (fragments.length === 0) return undefined;
	return {
		originalText: fragments.join("\n"),
		tokens: tokenizer.countTokens(fragments),
	};
}

/**
 * Whether `entry` opens a turn: a user message, or a parent agent's message to an idle subagent, which is
 * stored as a custom entry. Peer messages, broadcasts and progress notes are not requests.
 */
export function isInstructionEntry(entry: SessionEntry): boolean {
	if (entry.type === "message") return entry.message.role === "user";
	return (
		entry.type === "custom_message" &&
		entry.customType === "irc:incoming" &&
		isRecord(entry.details) &&
		entry.details.fromParent === true &&
		entry.details.broadcast !== true &&
		entry.details.progress !== true
	);
}

/** Estimate the token contribution of an entry for branch totals and the protect-recent window. */
export function estimateShakeEntryTokens(entry: SessionEntry, tokenizer: Tokenizer): number {
	if (entry.type === "message") {
		return tokenizer.countMessage(entry.message);
	}
	if (entry.type === "custom_message") {
		const content = entry.content;
		if (typeof content === "string") return content.length === 0 ? 0 : tokenizer.countTokens(content);
		const fragments = content.filter((block): block is TextContent => block.type === "text").map(block => block.text);
		return fragments.length === 0 ? 0 : tokenizer.countTokens(fragments);
	}
	return 0;
}

function summarizeToolArgs(call: ToolCall | undefined): string {
	if (!call?.arguments || typeof call.arguments !== "object") return "";
	const args = call.arguments as Record<string, unknown>;
	const primary = args.path ?? args.command ?? args.pattern ?? args.query ?? args.url ?? args.file;
	if (typeof primary === "string" && primary.trim().length > 0) {
		const clean = primary.replace(/\s+/g, " ").trim();
		return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
	}
	return "";
}

/** Whether one string argument of `call` reaches `minTokens`, making its exchange collapsible without a budget. */
function hasOversizedInput(call: ToolCall, tokenizer: Tokenizer, minTokens: number): boolean {
	for (const key in call.arguments) {
		const value = call.arguments[key];
		// The character floor skips tokenizing values that cannot reach `minTokens`.
		if (typeof value === "string" && value.length >= minTokens * 2 && tokenizer.countTokens(value) >= minTokens) {
			return true;
		}
	}
	return false;
}

/** Strip trailing `:line-range` / `:raw` read selectors to obtain the base file path for supersession checks. */
function baseReadPath(rawPath: string): string {
	const trimmed = rawPath.trim();
	const colon = trimmed.indexOf(":");
	if (colon <= 0) return trimmed;
	// Preserve URL schemes like `local://` or `help://` and Windows drive prefixes like `C:\`.
	if (trimmed.slice(colon, colon + 3) === "://" || (colon === 1 && /^[a-zA-Z]$/.test(trimmed[0]))) {
		const second = trimmed.indexOf(":", colon + 3);
		return second > 0 ? trimmed.slice(0, second) : trimmed;
	}
	return trimmed.slice(0, colon);
}

/** Extract path arguments modified by an `edit` or `write` tool call. */
function extractModifiedPaths(call: ToolCall | undefined): string[] {
	if (!call?.arguments || typeof call.arguments !== "object") return [];
	const args = call.arguments as Record<string, unknown>;
	if (call.name === "write" && typeof args.path === "string" && args.path.trim()) {
		return [args.path.trim()];
	}
	if (call.name === "edit") {
		if (typeof args.path === "string" && args.path.trim()) return [args.path.trim()];
		if (typeof args.input === "string") {
			return Array.from(patchInputPaths(args.input));
		}
	}
	return [];
}

/** Detect earlier successful `read` results superseded by a later identical read or later edit/write to the same file. */
function computeSupersededReadEntryIndexes(
	entries: readonly SessionEntry[],
	boundaryIndex: number,
	toolCallsById: ReadonlyMap<string, ToolCall>,
): Set<number> {
	const superseded = new Set<number>();
	const seenExactReads = new Set<string>();
	const seenModifiedBasePaths = new Set<string>();

	for (let i = entries.length - 1; i >= boundaryIndex; i--) {
		const toolResult = getToolResultMessage(entries[i]);
		if (
			!toolResult ||
			toolResult.isError === true ||
			toolResult.collapsedAt !== undefined ||
			toolResult.collapsedStub === true
		)
			continue;
		const call = toolCallsById.get(toolResult.toolCallId);
		if (!call) continue;

		if (call.name === "edit" || call.name === "write") {
			for (const p of extractModifiedPaths(call)) seenModifiedBasePaths.add(baseReadPath(p));
			continue;
		}
		if (call.name === "read" && call.arguments && typeof call.arguments === "object") {
			const rawPath = (call.arguments as Record<string, unknown>).path;
			if (typeof rawPath !== "string" || !rawPath.trim()) continue;
			const exact = rawPath.trim();
			const base = baseReadPath(exact);
			if (seenExactReads.has(exact) || seenModifiedBasePaths.has(base)) {
				superseded.add(i);
			} else {
				seenExactReads.add(exact);
			}
		}
	}
	return superseded;
}

function pushBlockAndProseRegions(
	entry: SessionMessageEntry | CustomMessageEntry,
	entryIndex: number,
	turnIndex: number,
	inProtectTail: boolean,
	blockIndex: number,
	text: string,
	tokenizer: Tokenizer,
	config: ShakeConfig,
	label: string,
	includeProse: boolean,
	out: ShakeRegion[],
): void {
	// A parent agent's message is a request inside an envelope: only blocks within it are eligible, as in a user message.
	const envelopeTag = entry.type === "custom_message" && isInstructionEntry(entry) ? IRC_TAG : undefined;
	for (const range of shakeBlockRanges(text, envelopeTag)) {
		const slice = text.slice(range.start, range.end);
		if (slice.length === 0) continue;
		const tokens = tokenizer.countTokens(slice);
		if (tokens < config.fenceMinTokens) continue;
		out.push({
			kind: "block",
			entry,
			entryIndex,
			turnIndex,
			inProtectTail,
			blockIndex,
			start: range.start,
			end: range.end,
			tokens,
			originalText: slice,
			label,
		});
	}
	if (includeProse && text.length > 0) {
		const proseMin = config.proseMinTokens ?? DEFAULT_PROSE_MIN_TOKENS;
		const tokens = tokenizer.countTokens(text);
		if (tokens >= proseMin) {
			out.push({
				kind: "prose",
				entry,
				entryIndex,
				turnIndex,
				inProtectTail,
				blockIndex,
				start: 0,
				end: text.length,
				tokens,
				originalText: text,
				label,
			});
		}
	}
}

function pushThinkingRegion(
	entry: SessionMessageEntry,
	message: AssistantMessage,
	entryIndex: number,
	turnIndex: number,
	inProtectTail: boolean,
	thinkingSavings: (message: AssistantMessage) => number | undefined,
	out: ShakeRegion[],
): void {
	const texts: string[] = [];
	let blocks = 0;
	for (const block of message.content) {
		if (block.type === "thinking") {
			blocks++;
			if (block.thinking.length > 0) texts.push(block.thinking);
		} else if (block.type === "redactedThinking") {
			blocks++;
			texts.push("[redacted thinking]");
		}
	}
	if (blocks === 0) return;
	const tokens = thinkingSavings(message);
	if (tokens === undefined) return;
	out.push({
		kind: "thinking",
		entry,
		entryIndex,
		turnIndex,
		inProtectTail,
		tokens,
		originalText: texts.join("\n\n"),
		label: "thinking",
		blocks,
	});
}

function collectMessageTextRegions(
	entry: SessionMessageEntry | CustomMessageEntry,
	entryIndex: number,
	turnIndex: number,
	inProtectTail: boolean,
	tokenizer: Tokenizer,
	config: ShakeConfig,
	includeProse: boolean,
	out: ShakeRegion[],
): void {
	if (entry.type === "message") {
		const message = entry.message;
		if (message.role === "assistant") {
			for (let bi = 0; bi < message.content.length; bi++) {
				const block = message.content[bi];
				if (block.type === "text") {
					pushBlockAndProseRegions(
						entry,
						entryIndex,
						turnIndex,
						inProtectTail,
						bi,
						block.text,
						tokenizer,
						config,
						"assistant",
						includeProse,
						out,
					);
				}
			}
			return;
		}
		if (message.role === "user" || message.role === "developer") {
			scanContentBlocks(
				entry,
				entryIndex,
				turnIndex,
				inProtectTail,
				message.content,
				tokenizer,
				config,
				message.role,
				out,
			);
		}
		return;
	}
	scanContentBlocks(
		entry,
		entryIndex,
		turnIndex,
		inProtectTail,
		entry.content,
		tokenizer,
		config,
		entry.customType,
		out,
	);
}

/** Regions of a message the user or an extension wrote: large blocks only, its own text is never trimmed. */
function scanContentBlocks(
	entry: SessionMessageEntry | CustomMessageEntry,
	entryIndex: number,
	turnIndex: number,
	inProtectTail: boolean,
	content: string | Array<{ type: string; text?: string }>,
	tokenizer: Tokenizer,
	config: ShakeConfig,
	label: string,
	out: ShakeRegion[],
): void {
	if (typeof content === "string") {
		pushBlockAndProseRegions(
			entry,
			entryIndex,
			turnIndex,
			inProtectTail,
			-1,
			content,
			tokenizer,
			config,
			label,
			false,
			out,
		);
		return;
	}
	for (let bi = 0; bi < content.length; bi++) {
		const block = content[bi];
		if (block.type === "text" && typeof block.text === "string") {
			pushBlockAndProseRegions(
				entry,
				entryIndex,
				turnIndex,
				inProtectTail,
				bi,
				block.text,
				tokenizer,
				config,
				label,
				false,
				out,
			);
		}
	}
}

/** Which paired exchanges become collapse candidates: none, those with an oversized call input, or all. */
type ExchangeCandidates = "none" | "oversizedInput" | "all";

interface BranchScan {
	boundaryIndex: number;
	totalTokens: number;
	regions: ShakeRegion[];
	lastTurnIndex: number;
	lastAssistantEntryIndex: number;
}

function scanBranchRegions(
	entries: SessionEntry[],
	tokenizer: Tokenizer,
	config: ShakeConfig,
	options: {
		includeProtectedTail: boolean;
		includeProse: boolean;
		toolExchanges: ExchangeCandidates;
		includeThinking: boolean;
	},
): BranchScan {
	const n = entries.length;
	const boundaryIndex =
		config.keepBoundaryId === undefined
			? 0
			: Math.max(
					0,
					entries.findIndex(entry => entry.id === config.keepBoundaryId),
				);
	if (n === 0) {
		return {
			boundaryIndex: 0,
			totalTokens: 0,
			regions: [],
			lastTurnIndex: 0,
			lastAssistantEntryIndex: -1,
		};
	}

	// Tokens of all entries strictly more recent than index i, from the boundary on. Entries
	// before it are neither sent nor shaken, so they are never counted: on a long session they
	// outweigh the live context many times over, and counting them reloads stowed history.
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const accumulatedAfter = new Array<number>(n);
	let totalTokens = 0;
	for (let i = n - 1; i >= boundaryIndex; i--) {
		accumulatedAfter[i] = totalTokens;
		totalTokens += estimateShakeEntryTokens(entries[i], tokenizer);
	}

	// Precompute 1-based user turn index, tail anchors, and assistant call owners.
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const turnByEntry = new Array<number>(n);
	let currentTurn = 0;
	let lastAssistantEntryIndex = -1;
	let lastUserEntryIndex = -1;
	const callOwnerById = new Map<string, { entry: SessionMessageEntry; entryIndex: number; call: ToolCall }>();
	for (let i = 0; i < n; i++) {
		const entry = entries[i];
		if (isInstructionEntry(entry)) {
			currentTurn++;
			lastUserEntryIndex = i;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			lastAssistantEntryIndex = i;
			if (i >= boundaryIndex) {
				for (const block of entry.message.content) {
					if (block.type === "toolCall") {
						callOwnerById.set(block.id, { entry, entryIndex: i, call: block });
					}
				}
			}
		}
		turnByEntry[i] = currentTurn;
	}

	const toolCallsById = collectToolCallsById(entries);
	const supersededReads = computeSupersededReadEntryIndexes(entries, boundaryIndex, toolCallsById);
	const thinkingSavings = options.includeThinking ? config.thinkingSavings : undefined;
	const minInputTokens = config.toolCallArgMinTokens ?? DEFAULT_TOOL_CALL_ARG_MIN_TOKENS;
	const regions: ShakeRegion[] = [];

	const scanEnd = config.protectUnread ? lastAssistantEntryIndex + 1 : n;
	for (let i = boundaryIndex; i < scanEnd; i++) {
		if (config.newestUserBlocks === "only" && i !== lastUserEntryIndex) continue;
		const entry = entries[i];
		const turnIndex = turnByEntry[i];
		const inProtectTail = accumulatedAfter[i] < config.protectTokens;
		const toolResult = getToolResultMessage(entry);
		const uselessResult = toolResult !== undefined && toolResult.useless === true && toolResult.isError !== true;

		if (!options.includeProtectedTail && !uselessResult && inProtectTail) continue;

		if (toolResult) {
			if (toolResult.collapsedAt !== undefined || toolResult.collapsedStub === true) continue;
			const call = toolCallsById.get(toolResult.toolCallId);
			const isProtected = isProtectedToolResult(toolResult, call, config.protectedTools);
			if (isProtected) continue;
			const argsSummary = summarizeToolArgs(call);
			const text = toolResultText(toolResult, tokenizer);
			const hasNonTextContent = toolResult.content.some(block => block.type !== "text");

			if (toolResult.prunedAt === undefined && text && text.tokens > PLACEHOLDER_TOKEN_ESTIMATE) {
				regions.push({
					kind: "toolResult",
					entry: entry as SessionMessageEntry,
					entryIndex: i,
					turnIndex,
					inProtectTail,
					tokens: text.tokens,
					originalText: text.originalText,
					label: toolResult.toolName,
					toolCallId: toolResult.toolCallId,
					toolName: toolResult.toolName,
					toolArgsSummary: argsSummary,
					isError: toolResult.isError === true,
					useless: uselessResult,
					superseded: supersededReads.has(i),
				});
			}

			// Paired exchange collapse candidate. Skip results with non-text content (images)
			// or assistant turns bound to a native providerPayload.
			if (options.toolExchanges !== "none" && !hasNonTextContent) {
				const owner = callOwnerById.get(toolResult.toolCallId);
				if (
					owner &&
					owner.entry.message.role === "assistant" &&
					owner.entry.message.providerPayload === undefined &&
					(options.toolExchanges === "all" || hasOversizedInput(owner.call, tokenizer, minInputTokens))
				) {
					const callJson = JSON.stringify(owner.call.arguments ?? {});
					const callTokens = tokenizer.countTokens(`${owner.call.name}(${callJson})`) + 14;
					const resultTokens = estimateShakeEntryTokens(entry, tokenizer);
					const combinedTokens = callTokens + resultTokens;
					// Only worth collapsing when the pair costs more than the stub pair it leaves.
					if (combinedTokens > COLLAPSED_EXCHANGE_STUB_TOKENS) {
						regions.push({
							kind: "toolExchange",
							entry: entry as SessionMessageEntry,
							assistantEntry: owner.entry,
							assistantEntryIndex: owner.entryIndex,
							entryIndex: i,
							turnIndex,
							inProtectTail,
							tokens: combinedTokens,
							callTokens,
							resultTokens,
							originalText: `${owner.call.name}(${callJson})\n---\n${text?.originalText ?? ""}`,
							label: `${toolResult.toolName} exchange`,
							toolCallId: toolResult.toolCallId,
							toolName: toolResult.toolName,
							toolArgsSummary: argsSummary,
							isError: toolResult.isError === true,
							useless: uselessResult,
							superseded: supersededReads.has(i),
						});
					}
				}
			}
			continue;
		}

		if (entry.type === "message" || entry.type === "custom_message") {
			// Reasoning leads its turn, so its region precedes the turn's text regions in document order.
			if (thinkingSavings && entry.type === "message" && entry.message.role === "assistant") {
				pushThinkingRegion(entry, entry.message, i, turnIndex, inProtectTail, thinkingSavings, regions);
			}
			if (i === lastUserEntryIndex && !config.newestUserBlocks) continue;
			collectMessageTextRegions(
				entry as SessionMessageEntry | CustomMessageEntry,
				i,
				turnIndex,
				inProtectTail,
				tokenizer,
				config,
				options.includeProse,
				regions,
			);
		}
	}

	return {
		boundaryIndex,
		totalTokens,
		regions,
		lastTurnIndex: currentTurn,
		lastAssistantEntryIndex,
	};
}

/**
 * Pure detection: locate every eligible tool-result and block shake region on a branch.
 *
 * Walks outside the protect-recent window (most recent `protectTokens` of
 * context is kept intact), collects the text from eligible tool-result messages
 * (honoring `protectedTools` and skipping already-pruned/collapsed results) and
 * large fenced/XML blocks inside user/developer/assistant/custom messages.
 * Contextually useless tool results bypass the protect window. Returns regions
 * in document order. When combined estimated savings is below `minSavings`,
 * returns `[]`.
 */
export function collectShakeRegions(entries: SessionEntry[], tokenizer: Tokenizer, config: ShakeConfig): ShakeRegion[] {
	const { regions } = scanBranchRegions(entries, tokenizer, config, {
		includeProtectedTail: false,
		includeProse: false,
		toolExchanges: "none",
		includeThinking: false,
	});
	let savings = 0;
	for (const region of regions) savings += Math.max(0, region.tokens - PLACEHOLDER_TOKEN_ESTIMATE);
	if (savings < config.minSavings) return [];
	return regions;
}

/**
 * Collect every rankable candidate region after `keepBoundaryId`, including
 * assistant thinking (when dropping it saves tokens), Stage 4 prose candidates,
 * paired `toolExchange` candidates (all when budgeted, otherwise those with an
 * oversized call input), and regions inside `protectTokens` (flagged with
 * `inProtectTail: true`). Used by external contextual rankers (Spotlight) and
 * budget-targeted progressive trimming.
 */
export function collectAllShakeRegions(
	entries: SessionEntry[],
	tokenizer: Tokenizer,
	config: ShakeConfig,
): ShakeRegion[] {
	const budgeted = typeof config.targetTokens === "number" && Number.isFinite(config.targetTokens);
	return scanBranchRegions(entries, tokenizer, config, {
		includeProtectedTail: true,
		includeProse: budgeted,
		toolExchanges: budgeted ? "all" : "oversizedInput",
		includeThinking: true,
	}).regions.filter(region => region.kind !== "thinking" || region.tokens > 0);
}

/**
 * Deterministic relevance score in `[0, 1]` for score-free progressive trimming.
 *
 * Higher scores are preserved longer; lower scores are compacted, elided, or
 * collapsed first. Dead weight (`useless` non-error results and superseded file
 * reads) always sinks to the bottom; errors, edits, user blocks, and recent
 * turns rise.
 */
export function scoreShakeRegionsAlgorithmically(
	regions: readonly ShakeRegion[],
	totalEntries: number,
): Map<string, number> {
	const scores = new Map<string, number>();
	const denom = Math.max(1, totalEntries - 1);
	for (const region of regions) {
		const key = shakeRegionKey(region);
		if (region.kind === "toolResult" || region.kind === "toolExchange") {
			if (region.useless && !region.isError) {
				scores.set(key, 0);
				continue;
			}
			if (region.superseded) {
				scores.set(key, 0.05);
				continue;
			}
		}
		const recency = Math.min(1, Math.max(0, region.entryIndex / denom));
		let kindBonus = 0;
		if (region.kind === "toolResult" || region.kind === "toolExchange") {
			if (region.isError) kindBonus = 0.25;
			else if (region.toolName === "edit" || region.toolName === "write") kindBonus = 0.15;
		} else if (region.kind === "block") {
			kindBonus = region.label === "user" ? 0.14 : 0.06;
		} else if (region.kind === "prose") {
			kindBonus = 0.12;
		}
		// Thinking earns no bonus: the turn's visible reply and tool calls already carry its outcome.
		const score = Math.min(1, Math.max(0.06, 0.1 + 0.65 * recency + kindBonus));
		scores.set(key, score);
	}
	return scores;
}

/** Options for {@link planProgressiveShake}. */
export interface PlanProgressiveShakeOptions {
	/** External relevance scores in `[0, 1]` keyed by {@link shakeRegionKey} (e.g. from Spotlight). Missing entries fall back to algorithmic scores. */
	scores?: ReadonlyMap<string, number>;
	/** Recovery artifact ID to embed in placeholders and compaction footers. */
	artifactId?: string;
	/** Restrict shedding to tool-result regions only (e.g. body-read timeout recovery). */
	toolResultsOnly?: boolean;
}

function isDeadWeight(region: ShakeRegion): boolean {
	return (
		(region.kind === "toolResult" || region.kind === "toolExchange") &&
		((region.useless && !region.isError) || region.superseded)
	);
}

/** In-context replacement for an elided region; thinking leaves none behind. */
function elisionText(region: ShakeRegion, regionNumber: number, artifactId: string | undefined): string {
	return region.kind === "thinking" ? "" : shakePlaceholder(region.tokens, regionNumber, artifactId);
}

function slotKey(entryIndex: number, blockIndex: number): string {
	return `${entryIndex}:${blockIndex}`;
}

/**
 * Plan a progressive, ranked shake pass over `entries`.
 *
 * When `config.targetTokens` is set, escalates in ascending relevance order and
 * stops the instant estimated context `<= config.targetTokens`:
 * - Stage 1: Dead-weight elision (`useless`, `superseded` file reads), then
 *   thinking, whatever its relevance score: it cannot be compacted, and the
 *   turn's visible reply and tool calls already carry its outcome, so stale
 *   reasoning never costs the working set its files.
 * - Stage 2a → 3a: Low-relevance (`score < 0.55`) tool results and blocks
 *   compacted then elided.
 * - Stage 3.5a: Low-relevance paired `(toolCall, toolResult)` exchanges
 *   collapsed atomically so placeholder framing never starves relevant turns.
 * - Stage 2b → 3b → 3.5b: Only if still over budget, compact/elide/collapse
 *   high-relevance regions in ascending score order.
 * - Stage 4: Older long assistant prose and soft protect-tail trimming (tail thinking
 *   first; still preserving the latest assistant reply, and the newest user
 *   message unless `newestUserBlocks` is set).
 *
 * When `config.targetTokens` is unset:
 * - If `config.compactStage === false` (e.g. overflow rescue), elides all
 *   eligible non-protected tool results and blocks.
 * - Otherwise (default `/shake elide`), elides dead-weight, thinking, and the
 *   lowest-ranked 70% of the other eligible regions (collapsing exchanges whose
 *   call input is oversized) while structurally compacting the top-ranked 30%
 *   (and leaving their oversized-input exchanges verbatim).
 *
 * Either way, an assistant turn with a rewritten text block or collapsed call
 * also drops its thinking, whose signature may cover the original content.
 */
export function planProgressiveShake(
	entries: SessionEntry[],
	tokenizer: Tokenizer,
	config: ShakeConfig,
	options: PlanProgressiveShakeOptions = {},
): ProgressiveShakePlan {
	const budgeted = typeof config.targetTokens === "number" && Number.isFinite(config.targetTokens);
	const targetTokens = budgeted ? Math.max(0, config.targetTokens!) : undefined;
	const allowCompactStage = config.compactStage !== false;

	const scan = scanBranchRegions(entries, tokenizer, config, {
		includeProtectedTail: budgeted,
		includeProse: budgeted && !options.toolResultsOnly,
		toolExchanges: options.toolResultsOnly
			? "none"
			: budgeted
				? "all"
				: allowCompactStage
					? "oversizedInput"
					: "none",
		includeThinking: !options.toolResultsOnly,
	});
	const empty: ProgressiveShakePlan = {
		items: [],
		artifactRegions: [],
		tokensBefore: scan.totalTokens,
		tokensAfter: scan.totalTokens,
		tokensFreed: 0,
		toolResultsCompacted: 0,
		toolResultsDropped: 0,
		blocksCompacted: 0,
		blocksDropped: 0,
		proseCompacted: 0,
		proseDropped: 0,
		thinkingBlocksDropped: 0,
		stageReached: 0,
	};
	if (scan.regions.length === 0) return empty;

	const candidates = options.toolResultsOnly
		? scan.regions.filter(region => region.kind === "toolResult")
		: scan.regions;
	if (candidates.length === 0) return empty;

	const fallbackScores = scoreShakeRegionsAlgorithmically(candidates, entries.length);
	const scoreOf = (region: ShakeRegion): number => {
		const key = shakeRegionKey(region);
		const ext = options.scores?.get(key);
		if (ext !== undefined && Number.isFinite(ext)) {
			if ((region.kind === "toolResult" || region.kind === "toolExchange") && region.useless && !region.isError)
				return 0;
			if ((region.kind === "toolResult" || region.kind === "toolExchange") && region.superseded)
				return Math.min(ext * 0.25, 0.15);
			return Math.min(1, Math.max(0, ext));
		}
		return fallbackScores.get(key) ?? 0.5;
	};

	const byShedOrder = (a: ShakeRegion, b: ShakeRegion): number => {
		const ds = scoreOf(a) - scoreOf(b);
		if (Math.abs(ds) > 1e-6) return ds;
		return b.tokens - a.tokens;
	};
	// Among high-relevance regions competing for a tight budget, prefer compacting/shedding
	// lower value-per-token density (giant dumps) before evicting many smaller relevant items.
	const byHighRelDensity = (a: ShakeRegion, b: ShakeRegion): number => {
		const da = scoreOf(a) / Math.max(1, Math.log2(Math.max(256, a.tokens) / 128));
		const db = scoreOf(b) / Math.max(1, Math.log2(Math.max(256, b.tokens) / 128));
		if (Math.abs(da - db) > 1e-6) return da - db;
		return byShedOrder(a, b);
	};

	interface Decision {
		level: ShakeActionLevel;
		replacement: string;
		replacementTokens: number;
		saved: number;
	}
	const decisions = new Map<ShakeRegion, Decision>();
	const blockDecisionsBySlot = new Map<string, ShakeRegion[]>();
	// Track toolResult decisions by toolCallId so paired toolExchange collapse
	// supersedes them cleanly without double-counting tokens or mutating collapsed results.
	const decisionsByToolCallId = new Map<string, ShakeRegion[]>();
	const collapsedToolCallIds = new Set<string>();
	let currentTokens = scan.totalTokens;
	let stageReached: 0 | 1 | 2 | 3 | 4 = 0;

	const registerToolCallDecision = (toolCallId: string, region: ShakeRegion) => {
		const list = decisionsByToolCallId.get(toolCallId);
		if (list) {
			if (!list.includes(region)) list.push(region);
		} else {
			decisionsByToolCallId.set(toolCallId, [region]);
		}
	};

	const applyElide = (region: ShakeRegion, stage: 1 | 3 | 4): boolean => {
		if (region.kind === "toolExchange") return false;
		if (region.kind === "toolResult" && collapsedToolCallIds.has(region.toolCallId)) return false;
		const prev = decisions.get(region);
		if (prev?.level === "elide") return false;
		const placeholder = elisionText(region, 1, options.artifactId);
		const replTokens = placeholder.length > 0 ? tokenizer.countTokens(placeholder) : 0;
		const newSaved = Math.max(0, region.tokens - replTokens);
		const prevSaved = prev?.saved ?? 0;
		if ((prev !== undefined || targetTokens !== undefined) && newSaved <= prevSaved) return false;
		if (region.kind === "prose") {
			const inner = blockDecisionsBySlot.get(slotKey(region.entryIndex, region.blockIndex));
			if (inner) {
				for (const b of inner) {
					const bd = decisions.get(b);
					if (bd) {
						currentTokens += bd.saved;
						decisions.delete(b);
					}
				}
				blockDecisionsBySlot.delete(slotKey(region.entryIndex, region.blockIndex));
			}
		}
		decisions.set(region, {
			level: "elide",
			replacement: placeholder,
			replacementTokens: replTokens,
			saved: newSaved,
		});
		if (region.kind === "block") {
			const key = slotKey(region.entryIndex, region.blockIndex);
			const list = blockDecisionsBySlot.get(key);
			if (list) {
				if (!list.includes(region)) list.push(region);
			} else {
				blockDecisionsBySlot.set(key, [region]);
			}
		} else if (region.kind === "toolResult") {
			registerToolCallDecision(region.toolCallId, region);
		}
		currentTokens = Math.max(0, currentTokens - (newSaved - prevSaved));
		if (stage > stageReached) stageReached = stage;
		return true;
	};

	const applyCompact = (region: ShakeRegion, stage: 2 | 4): boolean => {
		if (!allowCompactStage || decisions.has(region) || region.kind === "toolExchange" || region.kind === "thinking") {
			return false;
		}
		if (region.kind === "toolResult" && collapsedToolCallIds.has(region.toolCallId)) return false;
		const compacted = compactShakeText(region.originalText, {
			footer: omitted => shakeCompactFooter(omitted, region.tokens, 1, options.artifactId),
		});
		if (!compacted) return false;
		const replTokens = tokenizer.countTokens(compacted);
		const saved = region.tokens - replTokens;
		if (saved < MIN_COMPACT_SAVINGS_TOKENS || saved / Math.max(1, region.tokens) < MIN_COMPACT_SAVINGS_RATIO) {
			return false;
		}
		if (region.kind === "prose") {
			const inner = blockDecisionsBySlot.get(slotKey(region.entryIndex, region.blockIndex));
			if (inner) {
				for (const b of inner) {
					const bd = decisions.get(b);
					if (bd) {
						currentTokens += bd.saved;
						decisions.delete(b);
					}
				}
				blockDecisionsBySlot.delete(slotKey(region.entryIndex, region.blockIndex));
			}
		}
		decisions.set(region, { level: "compact", replacement: compacted, replacementTokens: replTokens, saved });
		if (region.kind === "block") {
			const key = slotKey(region.entryIndex, region.blockIndex);
			const list = blockDecisionsBySlot.get(key);
			if (list) list.push(region);
			else blockDecisionsBySlot.set(key, [region]);
		} else if (region.kind === "toolResult") {
			registerToolCallDecision(region.toolCallId, region);
		}
		currentTokens = Math.max(0, currentTokens - saved);
		if (stage > stageReached) stageReached = stage;
		return true;
	};

	const applyCollapseExchange = (region: ToolExchangeCollapseRegion, stage: 3 | 4): boolean => {
		if (collapsedToolCallIds.has(region.toolCallId)) return false;
		// Credit back any earlier toolResult decision on this exact toolCallId.
		const priorParts = decisionsByToolCallId.get(region.toolCallId) ?? [];
		let priorSaved = 0;
		for (const part of priorParts) {
			const d = decisions.get(part);
			if (d) priorSaved += d.saved;
		}
		// The stub pair survives the collapse, so only the excess over it is saved.
		const totalSaved = Math.max(0, region.tokens - COLLAPSED_EXCHANGE_STUB_TOKENS);
		if (totalSaved <= priorSaved) return false;
		for (const part of priorParts) {
			const d = decisions.get(part);
			if (d) {
				currentTokens += d.saved;
				decisions.delete(part);
			}
		}
		decisionsByToolCallId.delete(region.toolCallId);
		collapsedToolCallIds.add(region.toolCallId);
		decisions.set(region, {
			level: "collapse",
			replacement: "",
			replacementTokens: COLLAPSED_EXCHANGE_STUB_TOKENS,
			saved: totalSaved,
		});
		currentTokens = Math.max(0, currentTokens - totalSaved);
		if (stage > stageReached) stageReached = stage;
		return true;
	};

	const contentRegionsOutsideTail = candidates.filter(
		region =>
			region.kind !== "prose" &&
			region.kind !== "toolExchange" &&
			(!region.inProtectTail || (region.kind === "toolResult" && region.useless && !region.isError)),
	);
	const deadWeight = contentRegionsOutsideTail.filter(isDeadWeight).sort(byShedOrder);
	const thinking = contentRegionsOutsideTail
		.filter(region => region.kind === "thinking" && region.tokens > 0)
		.sort(byShedOrder);
	const regular = contentRegionsOutsideTail
		.filter(region => region.kind !== "thinking" && !isDeadWeight(region))
		.sort(byShedOrder);
	const exchangesOutsideTail = candidates
		.filter((region): region is ToolExchangeCollapseRegion => region.kind === "toolExchange" && !region.inProtectTail)
		.sort(byShedOrder);

	if (targetTokens !== undefined) {
		// Stage 1: Dead weight (always shed first), then thinking before any working-set region.
		for (const region of deadWeight) applyElide(region, 1);
		for (const region of thinking) {
			if (currentTokens <= targetTokens) break;
			applyElide(region, 1);
		}

		const lowRel = regular.filter(region => scoreOf(region) < HIGH_RELEVANCE_THRESHOLD);
		const highRel = regular.filter(region => scoreOf(region) >= HIGH_RELEVANCE_THRESHOLD).sort(byHighRelDensity);
		const lowExchanges = exchangesOutsideTail.filter(region => scoreOf(region) < HIGH_RELEVANCE_THRESHOLD);
		const highExchanges = exchangesOutsideTail
			.filter(region => scoreOf(region) >= HIGH_RELEVANCE_THRESHOLD)
			.sort(byHighRelDensity);

		// Stage 2a → 3a: Compact then fully elide low-relevance content regions first.
		if (currentTokens > targetTokens && allowCompactStage) {
			for (const region of lowRel) {
				if (currentTokens <= targetTokens) break;
				applyCompact(region, 2);
			}
		}
		if (currentTokens > targetTokens) {
			for (const region of lowRel) {
				if (currentTokens <= targetTokens) break;
				applyElide(region, 3);
			}
		}

		// Stage 3.5a: Collapse low-relevance paired (toolCall, toolResult) exchanges so empty
		// placeholder skeletons never force degradation of high-relevance turns.
		if (currentTokens > targetTokens) {
			for (const ex of lowExchanges) {
				if (currentTokens <= targetTokens) break;
				applyCollapseExchange(ex, 3);
			}
		}

		// Stage 2b → 3b → 3.5b: Only if STILL over budget, compact/elide/collapse high-relevance
		// regions in ascending score order.
		if (currentTokens > targetTokens && allowCompactStage) {
			for (const region of highRel) {
				if (currentTokens <= targetTokens) break;
				applyCompact(region, 2);
			}
		}
		if (currentTokens > targetTokens) {
			for (const region of highRel) {
				if (currentTokens <= targetTokens) break;
				applyElide(region, 3);
			}
		}
		if (currentTokens > targetTokens) {
			for (const ex of highExchanges) {
				if (currentTokens <= targetTokens) break;
				applyCollapseExchange(ex, 3);
			}
		}

		// Stage 4a: Deep trim of older long assistant prose (outside protect tail and never the newest reply).
		if (currentTokens > targetTokens) {
			const proseCandidates = candidates
				.filter(
					region =>
						region.kind === "prose" &&
						!region.inProtectTail &&
						region.entryIndex !== scan.lastAssistantEntryIndex,
				)
				.sort(byShedOrder);
			if (allowCompactStage) {
				for (const region of proseCandidates) {
					if (currentTokens <= targetTokens) break;
					applyCompact(region, 4);
				}
			}
			for (const region of proseCandidates) {
				if (currentTokens <= targetTokens) break;
				applyElide(region, 4);
			}
		}

		// Stage 4b: Relax soft protect tail (still preserving the final assistant reply & (unless `newestUserBlocks`) newest user prompt).
		if (currentTokens > targetTokens) {
			const tailCandidates = candidates
				.filter(
					region =>
						region.inProtectTail &&
						region.kind !== "prose" &&
						region.kind !== "toolExchange" &&
						region.entryIndex !== scan.lastAssistantEntryIndex &&
						!decisions.has(region),
				)
				.sort(byShedOrder);
			for (const region of tailCandidates) {
				if (currentTokens <= targetTokens) break;
				if (region.kind === "thinking") applyElide(region, 4);
			}
			if (allowCompactStage) {
				for (const region of tailCandidates) {
					if (currentTokens <= targetTokens) break;
					applyCompact(region, 4);
				}
			}
			for (const region of tailCandidates) {
				if (currentTokens <= targetTokens) break;
				applyElide(region, 4);
			}
			const tailExchanges = candidates
				.filter(
					(region): region is ToolExchangeCollapseRegion =>
						region.kind === "toolExchange" &&
						region.inProtectTail &&
						region.assistantEntryIndex !== scan.lastAssistantEntryIndex,
				)
				.sort(byShedOrder);
			for (const ex of tailExchanges) {
				if (currentTokens <= targetTokens) break;
				applyCollapseExchange(ex, 4);
			}
		}
	} else {
		// Unbudgeted `/shake elide` or rescue pass.
		for (const region of deadWeight) applyElide(region, 1);
		// Thinking cannot be compacted, so it is always elided and the kept share ranks only the rest.
		for (const region of thinking) applyElide(region, 3);
		if (!allowCompactStage) {
			for (const region of regular) applyElide(region, 3);
		} else {
			// Oversized-input exchanges rank alongside: the shed share collapses them, the kept share
			// leaves them verbatim (a call's arguments are never compacted).
			const ranked: ShakeRegion[] = [...exchangesOutsideTail, ...regular].sort(byShedOrder);
			const keepCompactCount =
				ranked.length >= 3 ? Math.max(1, Math.round(ranked.length * UNBUDGETED_COMPACT_TOP_FRACTION)) : 0;
			const elideCount = Math.max(0, ranked.length - keepCompactCount);
			for (let i = 0; i < elideCount; i++) {
				const region = ranked[i];
				if (region.kind === "toolExchange") applyCollapseExchange(region, 3);
				else applyElide(region, 3);
			}
			for (let i = elideCount; i < ranked.length; i++) {
				const region = ranked[i];
				if (region.kind !== "toolExchange" && !applyCompact(region, 2)) applyElide(region, 3);
			}
		}
	}

	if (decisions.size === 0) return empty;

	const rewrittenEntries = new Set<number>();
	for (const region of decisions.keys()) {
		if (region.kind === "toolExchange") rewrittenEntries.add(region.assistantEntryIndex);
		else if (region.kind === "block" || region.kind === "prose") rewrittenEntries.add(region.entryIndex);
	}
	for (const region of candidates) {
		if (region.kind !== "thinking" || decisions.has(region) || !rewrittenEntries.has(region.entryIndex)) continue;
		decisions.set(region, { level: "elide", replacement: "", replacementTokens: 0, saved: region.tokens });
	}

	// Emit artifact regions & planned items in document order with accurate 1-based region numbers.
	const selectedRegions = candidates.filter(region => decisions.has(region));
	let toolResultsCompacted = 0;
	let toolResultsDropped = 0;
	let blocksCompacted = 0;
	let blocksDropped = 0;
	let proseCompacted = 0;
	let proseDropped = 0;
	let thinkingBlocksDropped = 0;
	let totalFreed = 0;

	const items: ProgressiveShakeItem[] = selectedRegions.map((region, index) => {
		const regionNumber = index + 1;
		const decision = decisions.get(region)!;
		let effectiveLevel: ShakeActionLevel = decision.level;
		let replacement: string;
		let replacementTokens: number;

		if (decision.level === "collapse") {
			replacement = shakePlaceholder(region.tokens, regionNumber, options.artifactId);
			replacementTokens = COLLAPSED_EXCHANGE_STUB_TOKENS;
		} else if (decision.level === "compact") {
			const compacted = compactShakeText(region.originalText, {
				footer: omitted => shakeCompactFooter(omitted, region.tokens, regionNumber, options.artifactId),
			});
			if (compacted) {
				replacement = compacted;
			} else {
				effectiveLevel = "elide";
				replacement = shakePlaceholder(region.tokens, regionNumber, options.artifactId);
			}
			replacementTokens = replacement.length > 0 ? tokenizer.countTokens(replacement) : 0;
		} else {
			replacement = elisionText(region, regionNumber, options.artifactId);
			replacementTokens = replacement.length > 0 ? tokenizer.countTokens(replacement) : 0;
		}
		const freed = Math.max(0, region.tokens - replacementTokens);
		totalFreed += freed;

		if (region.kind === "toolResult" || region.kind === "toolExchange") {
			if (effectiveLevel === "compact") toolResultsCompacted++;
			else toolResultsDropped++;
		} else if (region.kind === "block") {
			if (effectiveLevel === "compact") blocksCompacted++;
			else blocksDropped++;
		} else if (region.kind === "thinking") {
			thinkingBlocksDropped += region.blocks;
		} else {
			if (effectiveLevel === "compact") proseCompacted++;
			else proseDropped++;
		}

		return {
			region,
			level: effectiveLevel,
			regionNumber,
			score: scoreOf(region),
			replacement,
			replacementTokens,
		};
	});

	if (totalFreed < config.minSavings) return empty;

	return {
		items,
		artifactRegions: selectedRegions,
		tokensBefore: scan.totalTokens,
		tokensAfter: Math.max(0, scan.totalTokens - totalFreed),
		tokensFreed: totalFreed,
		toolResultsCompacted,
		toolResultsDropped,
		blocksCompacted,
		blocksDropped,
		proseCompacted,
		proseDropped,
		thinkingBlocksDropped,
		stageReached,
	};
}

interface TextSlot {
	read(): string;
	write(value: string): void;
}

function getBlockTextSlot(entry: SessionMessageEntry | CustomMessageEntry, blockIndex: number): TextSlot | undefined {
	if (entry.type === "message") {
		const message = entry.message as { content: unknown };
		if (blockIndex === -1) {
			if (typeof message.content !== "string") return undefined;
			return {
				read: () => message.content as string,
				write: value => {
					message.content = value;
				},
			};
		}
		if (!Array.isArray(message.content)) return undefined;
		const content = message.content;
		const block = content[blockIndex] as TextContent | undefined;
		if (block?.type !== "text") return undefined;
		return {
			read: () => block.text,
			write: value => {
				content[blockIndex] = { ...block, text: value };
			},
		};
	}
	// custom_message
	if (blockIndex === -1) {
		if (typeof entry.content !== "string") return undefined;
		return {
			read: () => entry.content as string,
			write: value => {
				entry.content = value;
			},
		};
	}
	if (!Array.isArray(entry.content)) return undefined;
	const content = entry.content;
	const block = content[blockIndex] as TextContent | undefined;
	if (block?.type !== "text") return undefined;
	return {
		read: () => block.text,
		write: value => {
			content[blockIndex] = { ...block, text: value };
		},
	};
}

/** Projection needs only location, token accounting and tool-pair identity. */
export type ShakeApplicationRegion =
	| Pick<ToolResultShakeRegion, "kind" | "entry">
	| Pick<ToolExchangeCollapseRegion, "kind" | "entry" | "assistantEntry" | "toolCallId" | "toolName" | "callTokens">
	| Pick<BlockShakeRegion | ProseShakeRegion, "kind" | "entry" | "blockIndex" | "start" | "end" | "tokens">
	| Pick<ThinkingShakeRegion, "kind" | "entry">;

/** Record a shake rewrite without moving the prefix boundary back in time. */
export function stampShakeRewrite(target: Pick<Message, "shakeRewriteAt">, now: number): void {
	target.shakeRewriteAt = Math.max(target.shakeRewriteAt ?? now, now);
}

/**
 * Pure mutation: replace a single region's content in place.
 *
 * - `toolResult`: replaces its first non-empty text block with `replacement`,
 *   removes other text blocks, preserves non-text blocks, stamps `prunedAt`
 *   on full elision (`level === "elide"`), and stamps `compactedAt` on
 *   structural compaction (`level === "compact"`).
 * - `toolExchange`: keeps the paired `toolCall` on `assistantEntry` with elided
 *   arguments and rewrites the paired `toolResult` content to a compact note.
 *   The note must live in the **tool result** (harness voice), never in the
 *   assistant message: notes written as assistant text teach the model to
 *   imitate them and stop calling tools (issue #22412). Prefer
 *   {@link applyShakeRegions} to aggregate multiple collapsed calls on one
 *   assistant turn.
 * - `block` / `prose`: splices `replacement` over `[start, end)` of the target
 *   text block and updates `elidedOutputTokens` on assistant messages.
 * - `thinking`: removes the turn's thinking blocks, ignoring `replacement`. It
 *   shifts content indexes, so {@link applyShakeRegions} applies it last.
 */
export function applyShakeRegion(
	region: ShakeApplicationRegion,
	replacement: string,
	replacementTokens: number,
	level: ShakeActionLevel = "elide",
	now = Date.now(),
): void {
	if (region.kind === "toolResult") {
		const message = region.entry.message as ToolResultMessage;
		const replacementIndex = message.content.findIndex(block => block.type === "text" && block.text.length > 0);
		if (replacementIndex < 0) return;
		const kept: typeof message.content = [];
		for (let index = 0; index < message.content.length; index++) {
			const block = message.content[index];
			if (block.type !== "text") kept.push(block);
			else if (index === replacementIndex) kept.push({ type: "text", text: replacement });
		}
		message.content = kept;
		if (level === "elide") message.prunedAt = now;
		else if (level === "compact") message.compactedAt = now;
		invalidateMessageCache(message as AgentMessage);
		return;
	}
	if (region.kind === "toolExchange") {
		applyCollapsedExchanges([{ region, replacement }], now);
		return;
	}
	if (region.kind === "thinking") {
		const message = region.entry.message;
		if (
			message.role !== "assistant" ||
			!message.content.some(b => b.type === "thinking" || b.type === "redactedThinking")
		)
			return;
		message.content = stripThinking(message.content);
		stampShakeRewrite(message, now);
		invalidateMessageCache(message);
		return;
	}
	const slot = getBlockTextSlot(region.entry, region.blockIndex);
	if (!slot) return;
	const text = slot.read();
	if (replacement.length === region.end - region.start && text.startsWith(replacement, region.start)) return;
	slot.write(text.slice(0, region.start) + replacement + text.slice(region.end));
	if (region.entry.type === "custom_message") {
		stampShakeRewrite(region.entry, now);
		return;
	}
	const message = region.entry.message;
	stampShakeRewrite(message, now);
	if (message.role === "assistant") {
		message.elidedOutputTokens = (message.elidedOutputTokens ?? 0) + Math.max(0, region.tokens - replacementTokens);
	}
	invalidateMessageCache(message);
}

function applyCollapsedExchanges(
	exchanges: Array<{
		region: Extract<ShakeApplicationRegion, { kind: "toolExchange" }>;
		replacement: string;
	}>,
	now: number,
): void {
	// Rewrite each collapsed exchange as a stub pair: keep the `toolCall` block
	// (with elided arguments) on the assistant message and rewrite the paired
	// `toolResult` content to a compact note. The note therefore sits in the
	// tool result — the harness's own voice — never as assistant text. Notes
	// written as assistant text teach the model to emit them instead of calling
	// tools (issue #22412).
	for (const item of exchanges) {
		const tr = item.region.entry.message as ToolResultMessage;
		tr.content = [{ type: "text", text: collapsedExchangeNote(item.region.toolName, item.replacement) }];
		tr.useless = undefined;
		// The stub still reaches the provider, so mark it as collapsed input rather
		// than hiding it with `collapsedAt` (which would orphan the kept toolCall).
		tr.collapsedStub = true;
		stampShakeRewrite(item.region.entry.message, now);
		invalidateMessageCache(item.region.entry.message);
	}

	// Collapsed call tokens by call id, per assistant entry.
	const byAssistant = new Map<SessionMessageEntry, Map<string, number>>();
	for (const { region } of exchanges) {
		const calls = byAssistant.get(region.assistantEntry);
		if (calls) calls.set(region.toolCallId, region.callTokens);
		else byAssistant.set(region.assistantEntry, new Map([[region.toolCallId, region.callTokens]]));
	}

	for (const [assistantEntry, calls] of byAssistant) {
		const assistant = assistantEntry.message as AssistantMessage;
		let elidedTokens = 0;
		// Blocks are shared with the visible transcript: replace them, never mutate.
		assistant.content = assistant.content.map(block => {
			const callTokens = block.type === "toolCall" ? calls.get(block.id) : undefined;
			if (callTokens === undefined || block.type !== "toolCall") return block;
			// Only the arguments are elided; the emptied call shell still ships, so
			// `elidedOutputTokens` must not claim the stub's own cost as elided.
			elidedTokens += Math.max(0, callTokens - COLLAPSED_CALL_STUB_TOKENS);
			const { rawBlock: _raw, thoughtSignature: _sig, ...stub } = block;
			return { ...stub, arguments: {} };
		});
		assistant.elidedOutputTokens = (assistant.elidedOutputTokens ?? 0) + elidedTokens;
		stampShakeRewrite(assistantEntry.message, now);
		invalidateMessageCache(assistant);
	}
}

/** Content mutation inputs; planning metadata and original text are unnecessary at replay. */
export interface ShakeApplicationItem {
	region: ShakeApplicationRegion;
	replacement: string;
	replacementTokens: number;
	level?: ShakeActionLevel;
	regionNumber?: number;
}

/**
 * Apply many regions at once. Block and prose regions are applied
 * highest-start-first so that splicing one region never shifts the offsets of
 * another in the same text block; paired tool exchanges on one assistant turn
 * collapse into stub pairs (an emptied `toolCall` plus a one-line note in its
 * tool result). Thinking goes last: removing it shifts the content indexes
 * other regions address.
 */
export function applyShakeRegions(
	items: ShakeApplicationItem[],
	now = Date.now(),
	// The journal can track the persisted prefix of clipped text through this exact splice order.
	observeSplice?: (
		region: Extract<ShakeApplicationRegion, { kind: "block" | "prose" }>,
		replacement: string,
	) => (() => void) | undefined,
): void {
	const exchanges: Array<{ region: Extract<ShakeApplicationRegion, { kind: "toolExchange" }>; replacement: string }> =
		[];
	const others: typeof items = [];
	const thinking: Extract<ShakeApplicationRegion, { kind: "thinking" }>[] = [];
	for (const item of items) {
		if (item.region.kind === "thinking") {
			thinking.push(item.region);
		} else if (item.region.kind === "toolExchange") {
			exchanges.push({ region: item.region, replacement: item.replacement });
		} else {
			others.push(item);
		}
	}
	const ordered = [...others].sort((a, b) => {
		const aStart = a.region.kind === "block" || a.region.kind === "prose" ? a.region.start : -1;
		const bStart = b.region.kind === "block" || b.region.kind === "prose" ? b.region.start : -1;
		return bStart - aStart;
	});
	for (const { region, replacement, replacementTokens, level } of ordered) {
		const finish =
			region.kind === "block" || region.kind === "prose" ? observeSplice?.(region, replacement) : undefined;
		applyShakeRegion(region, replacement, replacementTokens, level, now);
		finish?.();
	}
	if (exchanges.length > 0) applyCollapsedExchanges(exchanges, now);
	for (const region of thinking) applyShakeRegion(region, "", 0, "elide", now);
}
