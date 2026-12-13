/**
 * Model-driven surgical context pruning: inspect what fills the active context,
 * replace stale images with placeholders, and elide bulky tool results by id or
 * by size.
 *
 * Build sparse branch-local edits; artifact publication and live-history replay
 * belong to the {@link PruneContextHost}. The raw transcript is never mutated.
 */
import type { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { AGGRESSIVE_SHAKE_CONFIG, getAnthropicCompactionPayload } from "@oh-my-pi/pi-agent-core/compaction";
import {
	collectToolCallsById,
	getToolResultMessage,
	isProtectedToolResult,
	type ProtectedToolMatcher,
} from "@oh-my-pi/pi-agent-core/compaction/tool-protection";
import { base64ImageSize } from "@oh-my-pi/pi-agent-core/image-tokens";
import type { ImageContent, Model, ToolResultMessage, UserContentBlock } from "@oh-my-pi/pi-ai";
import { resolveFactoryDroidPolicy } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { spillUrl, truncate } from "@oh-my-pi/pi-utils";
import {
	isEmptyErrorTurn,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "./messages";
import { getOpenAiRemoteCompactionPayload, getReadableCompactionEntry } from "./session-context";
import type { CompactionEntry, CustomMessageEntry, SessionEntry, SessionMessageEntry } from "./session-entries";
import { PRUNED_IMAGE_PLACEHOLDER, type ShakeDelta, type ShakeEdit, shakeToolResultEdit } from "./shake-delta";

const DEFAULT_INSPECT_LIMIT = 15;
const DEFAULT_KEEP_RECENT_TURNS = 2;
const PREVIEW_MAX_CHARS = 120;
const SUMMARY_MAX_CHARS = 200;
/** Skill bodies and skill reads stay: the agent is following them. */
const DEFAULT_PROTECTED_TOOLS: readonly ProtectedToolMatcher[] = AGGRESSIVE_SHAKE_CONFIG.protectedTools;

export interface ContextPruneItemSummary {
	entryId: string;
	toolCallId: string;
	toolName: string;
	/** Assistant turns on the branch up to and including the one that made the call. */
	turnIndex: number;
	/** Tokens in the result's text, the part elision frees; images are counted separately. */
	tokens: number;
	imageCount: number;
	/** First text of the result on one line, at most 120 characters. */
	preview: string;
	alreadyPruned: boolean;
}

export interface ContextPruneInspection {
	/** Messages the prompt carries after the compaction boundary. */
	totalMessages: number;
	totalImages: number;
	totalImageTokens: number;
	/** Unprotected, not-yet-pruned tool results that carry text. */
	prunableToolResults: number;
	/** Heaviest unprotected tool results, largest first. */
	topToolResults: ContextPruneItemSummary[];
}

export interface ActiveContextWindow {
	/** First entry index in `entries` eligible for the active prompt; equals `entries.length` when empty. */
	startIndex: number;
	/** Active model-readable compaction governing the window, or null when none (or superseded by a reset). */
	compaction: CompactionEntry | null;
	/** Index of `compaction` in `entries`, or -1 when none governs the window. */
	compactionIndex: number;
	/** Index of the latest `reset_boundary` entry in `entries`, or -1 when none. */
	resetBoundaryIndex: number;
}

export interface InspectBranchContextOptions {
	/** Most tool results listed; default 15. */
	limit?: number;
	/** Explicit lower-bound entry id override (never loosens reset or compaction cutoffs). */
	keepBoundaryId?: string;
	/** Active model used for readable-compaction and provider-aware image boundaries. */
	model?: Model;
	protectedTools?: readonly ProtectedToolMatcher[];
}

interface ContextPrunePlan {
	delta: ShakeDelta;
	savings: [entryIndex: number, tokens: number][];
}

export interface PruneImagesOptions {
	/** Most recent image blocks left intact; default 0. */
	keepRecent?: number;
	keepBoundaryId?: string;
	/** Active model used for readable-compaction and provider-aware image boundaries. */
	model?: Model;
	protectedTools?: readonly ProtectedToolMatcher[];
}

export interface PruneImagesInEntriesResult extends PruneImagesResult {
	plan?: ContextPrunePlan;
}

export interface ElideToolResultsRequest {
	/** Elide exactly these results (ids from an inspection), regardless of recency. */
	toolCallIds?: readonly string[];
	/** Also elide every eligible result with at least this many text tokens outside the recent turns. */
	minTokens?: number;
	/** Assistant turns at the end of the branch whose results `minTokens` never touches; default 2. */
	keepRecentTurns?: number;
	/** One-line note standing in for the elided output. */
	summary?: string;
}

export interface ElideToolResultsOptions extends ElideToolResultsRequest {
	/** Artifact the host writes the offloaded sections to; placeholders point at it. */
	artifactId?: string;
	keepBoundaryId?: string;
	/** Active model used for readable-compaction boundaries. */
	model?: Model;
	protectedTools?: readonly ProtectedToolMatcher[];
}

export interface OffloadedToolResultSection {
	/** 1-based section number the placeholder names. */
	section: number;
	entryId: string;
	toolCallId: string;
	toolName: string;
	tokens: number;
	/** The elided text, for the artifact. */
	text: string;
}

export interface ElideToolResultsInEntriesResult {
	elided: number;
	tokensFreed: number;
	offloadedSections: OffloadedToolResultSection[];
	/** Requested ids left in place: unknown, protected, already pruned, before the boundary, or too small to gain. */
	skippedIds: string[];
	plan?: ContextPrunePlan;
}

export interface PruneImagesResult {
	removed: number;
	tokensFreed: number;
}

export interface ElideToolResultsResult {
	elided: number;
	tokensFreed: number;
	artifactId?: string;
	skippedIds: string[];
}

export interface ShakeContextResult {
	toolResultsDropped: number;
	blocksDropped: number;
	tokensFreed: number;
	artifactId?: string;
}

/**
 * What the `prune_context` tool needs from the session: the active branch's
 * inspection plus the three mutations, each persisted as a branch-local
 * journal delta pending until a provider response accepts the pruned history.
 */
export interface PruneContextHost {
	inspectContext(limit?: number): ContextPruneInspection;
	pruneImages(options?: { keepRecent?: number }): Promise<PruneImagesResult>;
	elideToolResults(options: ElideToolResultsRequest): Promise<ElideToolResultsResult>;
	shakeContext(): Promise<ShakeContextResult>;
}

/**
 * Resolve the active-context window using the exact same `/clear` reset,
 * model-readable compaction, and retained-tail rules as `buildSessionContext`.
 */
export function resolveActiveContextWindow(
	entries: readonly SessionEntry[],
	options: { model?: Model; keepBoundaryId?: string } = {},
): ActiveContextWindow {
	const resetBoundaryIndex = entries.reduce((latest, entry, i) => (entry.type === "reset_boundary" ? i : latest), -1);
	const readableCompaction = getReadableCompactionEntry(entries, options.model);
	const readableCompactionIndex = readableCompaction ? entries.lastIndexOf(readableCompaction) : -1;

	let startIndex = 0;
	let compaction: CompactionEntry | null = null;
	let compactionIndex = -1;

	if (resetBoundaryIndex >= 0 && resetBoundaryIndex > readableCompactionIndex) {
		startIndex = resetBoundaryIndex + 1;
	} else if (readableCompaction && readableCompactionIndex >= 0) {
		compaction = readableCompaction;
		compactionIndex = readableCompactionIndex;
		const remotePayload = getOpenAiRemoteCompactionPayload(readableCompaction);
		const anthropicPayload = getAnthropicCompactionPayload(readableCompaction.preserveData);
		const firstKeptIdx = entries.findIndex(
			(entry, index) => index < compactionIndex && entry.id === readableCompaction.firstKeptEntryId,
		);
		const snapshotIdx = readableCompaction.providerReplayThroughEntryId
			? entries.findIndex(entry => entry.id === readableCompaction.providerReplayThroughEntryId)
			: -1;
		const replaced = remotePayload !== undefined;
		const retainedStart =
			!replaced && firstKeptIdx >= 0
				? firstKeptIdx
				: (replaced || (anthropicPayload && readableCompaction.firstKeptEntryId === "")) &&
					  snapshotIdx >= 0 &&
					  snapshotIdx < compactionIndex
					? snapshotIdx + 1
					: compactionIndex;
		startIndex =
			retainedStart < compactionIndex ? Math.max(resetBoundaryIndex + 1, retainedStart) : compactionIndex + 1;
	}

	if (options.keepBoundaryId !== undefined) {
		const explicitIdx = entries.findIndex(entry => entry.id === options.keepBoundaryId);
		if (explicitIdx >= 0) startIndex = Math.max(startIndex, explicitIdx);
	}

	return { startIndex, compaction, compactionIndex, resetBoundaryIndex };
}

/** Whether the entry reaches the model as a message. */
function isContextEntry(entry: SessionEntry): entry is SessionMessageEntry | CustomMessageEntry {
	if (entry.type === "custom_message") {
		if (entry.excludeFromContext === true) return false;
		return (
			entry.customType !== PREWALK_PLAN_MESSAGE_TYPE &&
			entry.customType !== VIBE_MODE_CONTEXT_MESSAGE_TYPE &&
			entry.customType !== PLAN_MODE_CONTEXT_MESSAGE_TYPE
		);
	}
	if (entry.type !== "message") return false;
	const message = entry.message;
	if ("excludeFromContext" in message && message.excludeFromContext === true) return false;
	if (message.role === "assistant" && (message.retryRecovery || isEmptyErrorTurn(message))) return false;
	if (message.role === "toolResult" && message.collapsedAt !== undefined) return false;
	return true;
}

/**
 * Whether `model`'s wire sends a computer tool result's `providerMetadata.screenshot`
 * in place of its generic `content` image blocks (mirrors `provider-image-budget.ts`).
 * When `model` is omitted, computer screenshot metadata is treated as active so
 * provider-agnostic callers still inspect and prune it once.
 */
function sendsComputerScreenshotMetadata(model: Model | undefined): boolean {
	if (!model) return true;
	const api = model.api === "factory-droid-agent" ? resolveFactoryDroidPolicy(model)?.wire : model.api;
	switch (api) {
		case "openai-responses":
		case "azure-openai-responses":
			return true;
		case "openai-codex-responses":
			return model.supportsComputerUse === true;
		default:
			return false;
	}
}

type ImageSlot = { image: ImageContent; placeholder: boolean };

/**
 * Collect images in context order for inspection and oldest-first pruning.
 * Native Responses computer outputs must retain their provider screenshot ref.
 */
function collectEntryImageSlots(entry: SessionMessageEntry | CustomMessageEntry, metadataWire: boolean): ImageSlot[] {
	const slots: ImageSlot[] = [];
	const addContent = (content: string | readonly UserContentBlock[]) => {
		if (typeof content === "string") return;
		for (const block of content) {
			if (block.type === "image") slots.push({ image: block, placeholder: true });
		}
	};
	if (entry.type === "custom_message") {
		addContent(entry.content);
		return slots;
	}
	const message = entry.message;
	switch (message.role) {
		case "user":
		case "developer":
		case "custom":
		case "hookMessage":
			addContent(message.content);
			break;
		case "toolResult":
			if (!metadataWire || message.providerMetadata?.type !== "computer") addContent(message.content);
			break;
		case "bashExecution":
			for (const image of message.images ?? []) slots.push({ image, placeholder: false });
			break;
		case "fileMention":
			for (const file of message.files) {
				if (file.image) slots.push({ image: file.image, placeholder: !file.content });
			}
			break;
	}
	return slots;
}

function imageSlotTokens(slot: ImageSlot, tokenizer: Tokenizer): number {
	return tokenizer.imageTokens(base64ImageSize(slot.image.data), slot.image.detail);
}

/** Non-empty text blocks of a tool result: the part elision replaces. */
function textFragments(message: ToolResultMessage): string[] {
	const fragments: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.length > 0) fragments.push(block.text);
	}
	return fragments;
}

/** Whitespace and control runs collapsed to single spaces, capped at `maxChars`. */
function oneLine(text: string, maxChars: number): string {
	// Only the head can survive the cap; skip flattening the rest of a huge output.
	return truncate(
		text
			.slice(0, maxChars * 4)
			.replace(/[\s\p{Cc}]+/gu, " ")
			.trim(),
		maxChars,
	);
}

/** Index of the oldest of the last `turns` assistant turns inside `[start, entries.length)`. */
function recentTurnsStart(entries: readonly SessionEntry[], turns: number, start: number): number {
	if (turns <= 0) return entries.length;
	let seen = 0;
	for (let i = entries.length - 1; i >= start; i--) {
		const entry = entries[i];
		if (entry.type === "message" && entry.message.role === "assistant" && isContextEntry(entry) && ++seen === turns) {
			return i;
		}
	}
	return start;
}

/**
 * Summarize the active context after reset and compaction boundaries: message
 * and image totals, and the heaviest unprotected tool results ranked by text tokens.
 */
export function inspectBranchContext(
	entries: readonly SessionEntry[],
	tokenizer: Tokenizer,
	options: InspectBranchContextOptions = {},
): ContextPruneInspection {
	const { startIndex: start } = resolveActiveContextWindow(entries, {
		model: options.model,
		keepBoundaryId: options.keepBoundaryId,
	});
	const metadataWire = sendsComputerScreenshotMetadata(options.model);
	const protectedTools = options.protectedTools ?? DEFAULT_PROTECTED_TOOLS;
	const toolCallsById = collectToolCallsById(entries.slice(start));
	let totalMessages = 0;
	let totalImages = 0;
	let totalImageTokens = 0;
	let prunableToolResults = 0;
	let turn = 0;
	// Previews are built only for the listed results.
	const ranked: Array<{ item: Omit<ContextPruneItemSummary, "preview">; head: string }> = [];
	for (let i = start; i < entries.length; i++) {
		const entry = entries[i];
		if (!isContextEntry(entry)) continue;
		if (entry.type === "message" && entry.message.role === "assistant") turn++;
		totalMessages++;
		const slots = collectEntryImageSlots(entry, metadataWire);
		for (const slot of slots) {
			totalImageTokens += imageSlotTokens(slot, tokenizer);
		}
		const imageCount = slots.length;
		totalImages += imageCount;
		const toolResult = getToolResultMessage(entry);
		if (!toolResult) continue;
		if (isProtectedToolResult(toolResult, toolCallsById.get(toolResult.toolCallId), protectedTools)) continue;
		const fragments = textFragments(toolResult);
		const tokens = fragments.length > 0 ? tokenizer.countTokens(fragments) : 0;
		const alreadyPruned = toolResult.prunedAt !== undefined || toolResult.collapsedStub === true;
		if (!alreadyPruned && tokens > 0) prunableToolResults++;
		ranked.push({
			item: {
				entryId: entry.id,
				toolCallId: toolResult.toolCallId,
				toolName: toolResult.toolName,
				turnIndex: turn,
				tokens,
				imageCount,
				alreadyPruned,
			},
			head: fragments[0] ?? "",
		});
	}
	ranked.sort((a, b) => b.item.tokens - a.item.tokens);
	const limit = Math.max(0, options.limit ?? DEFAULT_INSPECT_LIMIT);
	return {
		totalMessages,
		totalImages,
		totalImageTokens,
		prunableToolResults,
		topToolResults: ranked
			.slice(0, limit)
			.map(({ item, head }) => ({ ...item, preview: oneLine(head, PREVIEW_MAX_CHARS) })),
	};
}

/** Plan removing all but the newest `keepRecent` eligible images without touching persisted entries. */
export function planImagePrune(
	entries: readonly SessionEntry[],
	tokenizer: Tokenizer,
	options: PruneImagesOptions = {},
): PruneImagesInEntriesResult {
	const { startIndex: start } = resolveActiveContextWindow(entries, {
		model: options.model,
		keepBoundaryId: options.keepBoundaryId,
	});
	const metadataWire = sendsComputerScreenshotMetadata(options.model);
	const protectedTools = options.protectedTools ?? DEFAULT_PROTECTED_TOOLS;
	const toolCallsById = collectToolCallsById(entries.slice(start));
	let keepBudget = Math.max(0, options.keepRecent ?? 0);
	let removed = 0;
	let tokensFreed = 0;
	let placeholderTokens: number | undefined;
	const ops: Extract<ShakeEdit, { kind: "pruneImages" }>[] = [];
	const savings: ContextPrunePlan["savings"] = [];
	// Newest first, so any kept images within an entry are a suffix.
	for (let i = entries.length - 1; i >= start; i--) {
		const entry = entries[i];
		if (!isContextEntry(entry)) continue;
		const toolResult = getToolResultMessage(entry);
		if (toolResult && isProtectedToolResult(toolResult, toolCallsById.get(toolResult.toolCallId), protectedTools)) {
			continue;
		}
		const slots = collectEntryImageSlots(entry, metadataWire);
		const kept = Math.min(keepBudget, slots.length);
		keepBudget -= kept;
		const count = slots.length - kept;
		if (count === 0) continue;
		let freed = 0;
		for (let j = 0; j < count; j++) {
			const slot = slots[j]!;
			const cost = slot.placeholder ? (placeholderTokens ??= tokenizer.countTokens(PRUNED_IMAGE_PLACEHOLDER)) : 0;
			freed += Math.max(0, imageSlotTokens(slot, tokenizer) - cost);
		}
		removed += count;
		tokensFreed += freed;
		ops.push({ kind: "pruneImages", entryId: entry.id, count });
		savings.push([i, freed]);
	}
	if (ops.length === 0) return { removed, tokensFreed };

	// Invalidate prefix-bound signatures only on the wire, leaving assistant turns untouched.
	const at = Date.now();
	let rewriteAt: number | undefined;
	for (let i = savings.at(-1)![0] + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (
			!isContextEntry(entry) ||
			entry.type !== "message" ||
			entry.message.role !== "assistant" ||
			!entry.message.content.some(
				block =>
					block.type === "redactedThinking" ||
					(block.type === "thinking" && block.thinkingSignature !== undefined),
			)
		)
			continue;
		rewriteAt = Math.max(rewriteAt ?? at, entry.message.timestamp);
	}
	if (rewriteAt !== undefined) ops.at(-1)!.historyRewriteAt = rewriteAt;
	return { removed, tokensFreed, plan: { delta: { at, ops }, savings } };
}

/**
 * Elide tool results after `keepBoundaryId`: every result named in
 * `toolCallIds`, plus (with `minTokens`) every result at least that large
 * that precedes the last `keepRecentTurns` assistant turns. Protected tools,
 * already-pruned results, and results no larger than their placeholder stay.
 *
 * Each elided result keeps its non-text blocks; its text becomes
 * `[pruned: <summary or "<tool> output"> — full output: local://<artifact>.log (section N)]`
 * (no pointer without `artifactId`), and `offloadedSections` carries the
 * original text for the host to write as that artifact
 * ({@link formatPrunedToolResultsArtifact}).
 */
export function planToolResultElision(
	entries: readonly SessionEntry[],
	tokenizer: Tokenizer,
	options: ElideToolResultsOptions,
): ElideToolResultsInEntriesResult {
	const requested = new Set<string>();
	for (const id of options.toolCallIds ?? []) {
		const trimmed = id.trim();
		if (trimmed.length > 0) requested.add(trimmed);
	}
	const minTokens = options.minTokens;
	const { startIndex: start } = resolveActiveContextWindow(entries, {
		model: options.model,
		keepBoundaryId: options.keepBoundaryId,
	});
	const recentStart = recentTurnsStart(entries, options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS, start);
	const protectedTools = options.protectedTools ?? DEFAULT_PROTECTED_TOOLS;
	const summary = options.summary === undefined ? "" : oneLine(options.summary, SUMMARY_MAX_CHARS);
	const toolCallsById = collectToolCallsById(entries.slice(start));

	const ops: ShakeEdit[] = [];
	const savings: ContextPrunePlan["savings"] = [];
	let tokensFreed = 0;
	const offloadedSections: OffloadedToolResultSection[] = [];
	const elidedIds = new Set<string>();
	for (let i = start; i < entries.length; i++) {
		const entry = entries[i];
		if (!isContextEntry(entry)) continue;
		const toolResult = getToolResultMessage(entry);
		if (!toolResult) continue;
		const targeted = requested.has(toolResult.toolCallId);
		if (!targeted && (minTokens === undefined || i >= recentStart)) continue;
		if (toolResult.prunedAt !== undefined || toolResult.collapsedStub) continue;
		if (isProtectedToolResult(toolResult, toolCallsById.get(toolResult.toolCallId), protectedTools)) continue;
		const fragments = textFragments(toolResult);
		if (fragments.length === 0) continue;
		const tokens = tokenizer.countTokens(fragments);
		if (!targeted && minTokens !== undefined && tokens < minTokens) continue;
		const section = ops.length + 1;
		const label = summary.length > 0 ? summary : `${toolResult.toolName} output`;
		const replacement =
			options.artifactId === undefined
				? `[pruned: ${label}]`
				: `[pruned: ${label} — full output: ${spillUrl(options.artifactId)} (section ${section})]`;
		const replacementTokens = tokenizer.countTokens(replacement);
		// A placeholder at least as large as the output only grows the context.
		if (tokens <= replacementTokens) continue;
		const originalText = fragments.join("\n");
		ops.push(shakeToolResultEdit(entry.id, toolResult, replacement, replacementTokens, "elide"));
		const freed = tokens - replacementTokens;
		savings.push([i, freed]);
		tokensFreed += freed;
		offloadedSections.push({
			section,
			entryId: entry.id,
			toolCallId: toolResult.toolCallId,
			toolName: toolResult.toolName,
			tokens,
			text: originalText,
		});
		elidedIds.add(toolResult.toolCallId);
	}
	const skippedIds = [...requested].filter(id => !elidedIds.has(id));
	return {
		elided: ops.length,
		tokensFreed,
		offloadedSections,
		skippedIds,
		...(ops.length > 0 && { plan: { delta: { at: Date.now(), ops }, savings } }),
	};
}

/** Artifact body whose `### section N` headings match the elision placeholders' section numbers. */
export function formatPrunedToolResultsArtifact(sections: readonly OffloadedToolResultSection[]): string {
	const parts: string[] = [];
	for (const section of sections) {
		parts.push(
			`### section ${section.section} (${section.toolName} ${section.toolCallId}, ~${section.tokens} tok)`,
			"",
			section.text,
			"",
		);
	}
	return parts.join("\n");
}
