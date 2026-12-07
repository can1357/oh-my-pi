/**
 * Model-driven surgical context pruning: inspect what fills the active context,
 * replace stale images with placeholders, and elide bulky tool results by id or
 * by size.
 *
 * Layering mirrors `shake.ts`: these helpers only mutate session entries in
 * place. Artifact offload, `rewriteEntries()`, and live-history replay belong to
 * the {@link PruneContextHost}. Every mutation first captures a
 * {@link PruneRollbackSnapshot}, so a provider rejecting the pruned history
 * (HTTP 400) can be answered by restoring it.
 */
import type { AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	applyShakeRegion,
	getAnthropicCompactionPayload,
	invalidateMessageCache,
	type ToolResultShakeRegion,
} from "@oh-my-pi/pi-agent-core/compaction";
import {
	collectToolCallsById,
	getToolResultMessage,
	isProtectedToolResult,
	type ProtectedToolMatcher,
} from "@oh-my-pi/pi-agent-core/compaction/tool-protection";
import { base64ImageSize } from "@oh-my-pi/pi-agent-core/image-tokens";
import type { AssistantMessage, ImageContent, Model, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isInvalidThinkingSignatureError } from "@oh-my-pi/pi-ai/providers/anthropic";
import { resolveFactoryDroidPolicy } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { spillUrl, truncate } from "@oh-my-pi/pi-utils";
import {
	type BashExecutionMessage,
	type FileMentionMessage,
	isEmptyErrorTurn,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "./messages";
import { getOpenAiRemoteCompactionPayload, getReadableCompactionEntry } from "./session-context";
import type { CompactionEntry, CustomMessageEntry, SessionEntry, SessionMessageEntry } from "./session-entries";

/** Text block that takes a pruned image's place, so the turn keeps its shape. */
export const PRUNED_IMAGE_PLACEHOLDER = "[image pruned from context]";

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

export interface PruneRollbackEntry {
	/** The live entry the prune mutated. */
	entry: SessionEntry;
	/** Deep clone of `entry` taken before the mutation. */
	before: SessionEntry;
}

/** Pre-prune state of every mutated entry; restoring it undoes the prune exactly. */
export interface PruneRollbackSnapshot {
	/** Emptied by {@link restorePruneRollbackSnapshot}: a snapshot restores once. */
	entries: PruneRollbackEntry[];
	createdAt: number;
	description: string;
}

export interface PruneImagesOptions {
	/** Most recent image blocks left intact; default 0. */
	keepRecent?: number;
	keepBoundaryId?: string;
	/** Active model used for readable-compaction and provider-aware image boundaries. */
	model?: Model;
	protectedTools?: readonly ProtectedToolMatcher[];
}

export interface PruneImagesInEntriesResult {
	removed: number;
	tokensFreed: number;
	/** Per-entry token savings for usage-anchor adjustments; absent when nothing was pruned. */
	tokensFreedByEntry?: ReadonlyMap<SessionEntry, number>;
	/** Absent when nothing was pruned. */
	snapshot?: PruneRollbackSnapshot;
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
	/** Per-entry token savings for usage-anchor adjustments; absent when nothing was elided. */
	tokensFreedByEntry?: ReadonlyMap<SessionEntry, number>;
	/** Absent when nothing was elided. */
	snapshot?: PruneRollbackSnapshot;
}

export interface PruneImagesResult {
	removed: number;
	tokensFreed: number;
	rollback?: PruneRollbackSnapshot;
}

export interface ElideToolResultsResult {
	elided: number;
	tokensFreed: number;
	artifactId?: string;
	skippedIds: string[];
	rollback?: PruneRollbackSnapshot;
}

export interface ShakeContextResult {
	toolResultsDropped: number;
	blocksDropped: number;
	tokensFreed: number;
	artifactId?: string;
	rollback?: PruneRollbackSnapshot;
}

/**
 * What the `prune_context` tool needs from the session: the active branch's
 * inspection plus the three mutations, each persisted (artifact offload,
 * `rewriteEntries()`, history replay) and returning its rollback snapshot.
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
	const message = entry.message as AgentMessage & { excludeFromContext?: boolean };
	if (message.excludeFromContext === true) return false;
	if (message.role === "assistant" && (message.retryRecovery || isEmptyErrorTurn(message))) return false;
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

type ImageSlot =
	| {
			kind: "content";
			entry: SessionMessageEntry | CustomMessageEntry;
			content: (TextContent | ImageContent)[];
			index: number;
			image: ImageContent;
	  }
	| {
			kind: "fileMention";
			entry: SessionMessageEntry;
			file: FileMentionMessage["files"][number];
			image: ImageContent;
	  }
	| {
			kind: "bashExecution";
			entry: SessionMessageEntry;
			message: BashExecutionMessage;
			index: number;
			image: ImageContent;
	  };

/**
 * Collect every prunable image slot `convertToLlm` / the active provider wire sends
 * for `entry`, in chronological order. Shared by {@link inspectBranchContext} and
 * {@link pruneImagesInEntries} so counts, `keepRecent`, and pruning agree exactly.
 *
 * Native Responses `computer` tool results carry `providerMetadata.screenshot`
 * inside `computer_call_output.output`, which strictly requires a
 * `computer_screenshot` ref (`image_url` or `file_id`). Wiping `providerMetadata`
 * turns a successful action into `"Computer tool failed before a screenshot was
 * produced"` plus orphan-call repair, so those results are excluded on routes
 * that replay `providerMetadata.screenshot` rather than fabricating a failure.
 */
function collectEntryImageSlots(entry: SessionMessageEntry | CustomMessageEntry, metadataWire: boolean): ImageSlot[] {
	const slots: ImageSlot[] = [];
	if (entry.type === "custom_message") {
		if (typeof entry.content !== "string") {
			for (let index = 0; index < entry.content.length; index++) {
				const block = entry.content[index];
				if (block.type === "image")
					slots.push({ kind: "content", entry, content: entry.content, index, image: block });
			}
		}
		return slots;
	}
	const message = entry.message;
	switch (message.role) {
		case "user":
		case "developer":
		case "custom":
		case "hookMessage":
			if (typeof message.content !== "string") {
				for (let index = 0; index < message.content.length; index++) {
					const block = message.content[index];
					if (block.type === "image") {
						slots.push({ kind: "content", entry, content: message.content, index, image: block });
					}
				}
			}
			break;
		case "bashExecution":
			if (Array.isArray(message.images)) {
				for (let index = 0; index < message.images.length; index++) {
					const block = message.images[index];
					if (block) slots.push({ kind: "bashExecution", entry, message, index, image: block });
				}
			}
			break;
		case "fileMention":
			for (const file of message.files) {
				if (file.image) slots.push({ kind: "fileMention", entry, file, image: file.image });
			}
			break;
		case "toolResult":
			if (metadataWire && message.providerMetadata?.type === "computer") {
				break;
			}
			for (let index = 0; index < message.content.length; index++) {
				const block = message.content[index];
				if (block.type === "image") {
					slots.push({ kind: "content", entry, content: message.content, index, image: block });
				}
			}
			break;
		default:
			break;
	}
	return slots;
}

function imageSlotTokens(slot: ImageSlot, tokenizer: Tokenizer): number {
	return tokenizer.imageTokens(base64ImageSize(slot.image.data), slot.image.detail);
}

function hasSignedThinking(entry: SessionEntry): boolean {
	if (entry.type !== "message" || entry.message.role !== "assistant") return false;
	return entry.message.content.some(
		block =>
			block.type === "redactedThinking" || (block.type === "thinking" && block.thinkingSignature !== undefined),
	);
}

function canCarryHistoryRewriteAt(entry: SessionEntry): entry is SessionMessageEntry | CustomMessageEntry {
	if (!isContextEntry(entry)) return false;
	if (entry.type === "message") return entry.message.role !== "assistant";
	return true;
}

function stampEntryHistoryRewriteAt(entry: SessionMessageEntry | CustomMessageEntry, rewriteAt: number): void {
	if (entry.type === "message") {
		const target = entry.message as AgentMessage & { historyRewriteAt?: number };
		target.historyRewriteAt = Math.max(target.historyRewriteAt ?? rewriteAt, rewriteAt);
		invalidateMessageCache(entry.message);
		return;
	}
	entry.historyRewriteAt = Math.max(entry.historyRewriteAt ?? rewriteAt, rewriteAt);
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
		const alreadyPruned = toolResult.prunedAt !== undefined;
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

/** Deep-clone each distinct entry before a prune mutates it. */
export function createPruneRollbackSnapshot(
	entries: Iterable<SessionEntry>,
	description: string,
): PruneRollbackSnapshot {
	const seen = new Set<SessionEntry>();
	const captured: PruneRollbackEntry[] = [];
	for (const entry of entries) {
		if (seen.has(entry)) continue;
		seen.add(entry);
		captured.push({ entry, before: structuredClone(entry) });
	}
	return { entries: captured, createdAt: Date.now(), description };
}

/** Append additional pre-mutation entry clones to an existing rollback snapshot (deduplicated). */
export function capturePruneRollbackEntries(snapshot: PruneRollbackSnapshot, entries: Iterable<SessionEntry>): void {
	const seen = new Set<SessionEntry>(snapshot.entries.map(captured => captured.entry));
	for (const entry of entries) {
		if (seen.has(entry)) continue;
		seen.add(entry);
		snapshot.entries.push({ entry, before: structuredClone(entry) });
	}
}

/** Make `target`'s own fields exactly `source`'s, keeping `target`'s identity. */
function replaceFields(target: object, source: object): void {
	const fields = target as Record<string, unknown>;
	for (const key of Object.keys(fields)) {
		if (!Object.hasOwn(source, key)) delete fields[key];
	}
	Object.assign(fields, source);
}

/**
 * Restore every captured entry in place and return how many were restored.
 * A message entry keeps its live `message` object (the agent's in-memory
 * history shares it), with that message's cached token/convert results
 * dropped. The snapshot is spent afterwards; restoring it again returns 0.
 */
export function restorePruneRollbackSnapshot(snapshot: PruneRollbackSnapshot): number {
	const restored = snapshot.entries.splice(0);
	for (const { entry, before } of restored) {
		const liveMessage = entry.type === "message" ? entry.message : undefined;
		replaceFields(entry, before);
		if (liveMessage === undefined || entry.type !== "message") continue;
		replaceFields(liveMessage, entry.message);
		entry.message = liveMessage;
		invalidateMessageCache(liveMessage);
	}
	return restored.length;
}

const AUTH_OR_RATE_LIMIT_RE =
	/\b(?:unauthorized|unauthenticated|forbidden|authentication(?:[ _-]?error)?|authorization(?:[ _-]?error)?|invalid[ _-]?api[ _-]?key|permission[ _-]?denied|access[ _-]?denied|rate[ _-]?limit|too[ _-]?many[ _-]?requests|usage[ _-]?limit|resource[ _-]?exhausted|quota|overloaded)\b/i;
const SERVER_ERROR_RE =
	/\b(?:internal[ _-]?server[ _-]?error|bad[ _-]?gateway|service[ _-]?unavailable|gateway[ _-]?timeout)\b/i;
const TOKEN_CONTEXT_OVERFLOW_RE =
	/(?:context[ _-]?(?:length|window)|maximum context|prompt is too long|too many tokens|token[ _-]?limit|tokens?[^\n]{0,40}(?:exceed|maximum|limit)|(?:exceed|maximum|limit)[^\n]{0,40}tokens?)/i;
const THINKING_VALIDATION_RE =
	/(?:thinking|redacted_thinking|signature)[^\n]{0,100}(?:invalid|required|missing|unsupported|not supported|not permitted|must|should|expected|cannot|modified|unrecognized|unexpected|unknown|extra|disallowed)|(?:invalid|required|missing|unsupported|not supported|not permitted|must|should|expected|cannot|modified|unrecognized|unexpected|unknown|extra|disallowed)[^\n]{0,100}(?:thinking|redacted_thinking|signature)/i;
const EFFORT_VALIDATION_RE =
	/\b(?:reasoning[ _.]?effort|reasoning value|effort)\b[^\n]{0,80}\b(?:invalid|unsupported|not supported|not permitted|must be|expected|unknown|unexpected|unrecognized|allowed)\b|\b(?:invalid|unsupported|not supported|not permitted|must be|expected|unknown|unexpected|unrecognized|allowed)\b[^\n]{0,80}\b(?:reasoning[ _.]?effort|reasoning value|effort)\b/i;
const REASONING_VALIDATION_RE =
	/\breasoning\b[^\n]{0,60}\b(?:invalid|unsupported|not supported|required|must|expected|unrecognized|unknown)\b|\b(?:invalid|unsupported|not supported|required|must|expected|unrecognized|unknown)\b[^\n]{0,60}\breasoning\b/i;
const TOOL_DEFINITION_OR_SCHEMA_ERROR_RE =
	/\b(?:tools?(?:\.\d+|\[\d+\])|functions?(?:\.\d+|\[\d+\])|function_declarations(?:\.\d+|\[\d+\])?|input_schema|json[ _-]?schema|structured[ _-]?outputs?|response_format|tool_choice|tool[ _-]?(?:definition|schema|declaration|specification|parameter)s?|function[ _-]?(?:definition|schema|declaration|parameter)s?)\b|\b(?:tools|functions)\s*:\s*(?:too\s+many|exceed|must\s+be|invalid|tool\s+names?\b|duplicate|array)|\b(?:tool|function)\s+names?\b[^\n]{0,40}\b(?:must\s+(?:be\s+unique|match)|invalid|duplicate|too\s+long|exceed)\b|\b(?:invalid|malformed|unsupported|duplicate)\s+(?:schema|tool\s+name|function\s+name|tools\b|functions\b|tool(?!\s+(?:message|result|call|role|use))\b|function(?!\s+call)\b)|\b(?:schema|parameters)\b[^\n]{0,60}\b(?:invalid|malformed|unsupported|must\s+be|required|missing|expected|strict)\b/i;
const BAD_REQUEST_MARKER_RE = /\b(?:bad[ -]request|invalid_request_error|unprocessable(?:\s+entity)?)\b/i;
const MESSAGE_STRUCTURE_RE =
	/\bmessages?(?:\.\d+|\b)[^\n]{0,100}\b(?:invalid|required|unexpected|must|missing|malformed|not supported|tool_use|tool_result|role|content)\b|\b(?:tool_use|tool_result|tool_call)\b[^\n]{0,100}\b(?:without|missing|invalid|unexpected|must|required)\b|\broles?\b[^\n]{0,60}\b(?:alternate|invalid|must)\b/i;
const STATUS_TEXT_PATTERNS = [
	/^\s*(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?([1-5]\d{2})\b/i,
	/\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _]code)?|error(?:\s+code)?|code|returned|responded with|failed with)\s*[:#]?\s*([1-5]\d{2})\b/i,
] as const;

/** HTTP status of a failed request: structured fields first, then the error text. */
function readProviderStatus(message: AssistantMessage): number | undefined {
	if (typeof message.errorStatus === "number" && message.errorStatus >= 100 && message.errorStatus <= 599) {
		return message.errorStatus;
	}
	if (message.errorId !== undefined && message.errorId >= 100 && message.errorId <= 599) {
		return message.errorId;
	}
	const text = message.errorMessage;
	if (!text) return undefined;
	for (const pattern of STATUS_TEXT_PATTERNS) {
		const match = pattern.exec(text);
		if (match) return Number.parseInt(match[1], 10);
	}
	return AIError.status({ message: text });
}

function isEffortOrThinkingSignatureRejection(message: AssistantMessage, text: string): boolean {
	if (AIError.isSignedContentRejection(message.api, message)) return true;
	if (isInvalidThinkingSignatureError(text)) return true;
	return THINKING_VALIDATION_RE.test(text) || EFFORT_VALIDATION_RE.test(text) || REASONING_VALIDATION_RE.test(text);
}

/**
 * A failed request may have been caused by a just-applied surgical context
 * prune (message structure, tool pairing, etc.). This is intentionally broad
 * within 400/422 because the caller's pending-prune check is the authority on
 * whether a prune is actually pending; auth, rate-limit, effort, tool
 * definition/schema, and context overflow failures are never prune-repair
 * candidates.
 */
export function isPruneRollbackProviderError(message: AssistantMessage): boolean {
	if (message.stopReason !== "error") return false;
	const text = message.errorMessage ?? message.errorClassificationMessage ?? "";

	const status = readProviderStatus(message);
	if (status !== undefined) {
		if (status !== 400 && status !== 422) return false;
	} else if (!text) {
		return false;
	}
	if (AIError.is(message.errorId, AIError.Flag.AuthFailed) || AIError.is(message.errorId, AIError.Flag.UsageLimit)) {
		return false;
	}
	if (AIError.is(message.errorId, AIError.Flag.Grammar)) return false;
	if (AUTH_OR_RATE_LIMIT_RE.test(text) || SERVER_ERROR_RE.test(text)) return false;
	if (TOKEN_CONTEXT_OVERFLOW_RE.test(text)) return false;
	if (isEffortOrThinkingSignatureRejection(message, text)) return false;
	if (TOOL_DEFINITION_OR_SCHEMA_ERROR_RE.test(text)) return false;
	if (AIError.isContextOverflow(message)) return false;

	if (status === undefined && !BAD_REQUEST_MARKER_RE.test(text) && !MESSAGE_STRUCTURE_RE.test(text)) {
		return false;
	}
	return true;
}

/**
 * Replace image carriers older than the newest `keepRecent` in every
 * model-visible, unprotected, non-assistant message inside the active context
 * window. Propagates prefix-bound thinking invalidation markers when an edit
 * precedes an assistant turn with signed thinking, and snapshots every mutated
 * entry first.
 */
export function pruneImagesInEntries(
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
	const targets: Array<{
		entryIndex: number;
		entry: SessionMessageEntry | CustomMessageEntry;
		/** Slots to prune in descending order within the entry (safe for index splices). */
		slots: ImageSlot[];
	}> = [];
	// Newest first, so the kept images are the most recent ones.
	for (let i = entries.length - 1; i >= start; i--) {
		const entry = entries[i];
		if (!isContextEntry(entry)) continue;
		const toolResult = getToolResultMessage(entry);
		if (toolResult && isProtectedToolResult(toolResult, toolCallsById.get(toolResult.toolCallId), protectedTools)) {
			continue;
		}
		const allSlots = collectEntryImageSlots(entry, metadataWire);
		if (allSlots.length === 0) continue;
		const prunedSlots: ImageSlot[] = [];
		for (let slotIndex = allSlots.length - 1; slotIndex >= 0; slotIndex--) {
			if (keepBudget > 0) keepBudget--;
			else prunedSlots.push(allSlots[slotIndex]!);
		}
		if (prunedSlots.length > 0) targets.push({ entryIndex: i, entry, slots: prunedSlots });
	}
	if (targets.length === 0) return { removed: 0, tokensFreed: 0 };

	// If any pruned image precedes an assistant turn carrying signed/redacted thinking,
	// record `historyRewriteAt` on the edited entry itself (never mutating persisted
	// assistant entries and never stamping `toolResult.prunedAt`, which is the text-elision
	// sentinel). `convertToLlm` propagates `historyRewriteAt` to `transformMessages` so
	// prefix-bound providers strip stale signatures cleanly while disk history stays intact.
	const earliestMutatedIdx = targets[targets.length - 1]!.entryIndex;
	let firstSignedAssistantIdx = -1;
	let maxSignedAssistantTimestamp = 0;
	for (let i = earliestMutatedIdx + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (!isContextEntry(entry) || !hasSignedThinking(entry)) continue;
		if (firstSignedAssistantIdx < 0) firstSignedAssistantIdx = i;
		if (entry.type === "message" && entry.message.role === "assistant") {
			maxSignedAssistantTimestamp = Math.max(maxSignedAssistantTimestamp, entry.message.timestamp);
		}
	}

	let markerTarget: SessionMessageEntry | CustomMessageEntry | undefined;
	if (firstSignedAssistantIdx >= 0) {
		const earliestEntry = entries[earliestMutatedIdx];
		if (earliestEntry && canCarryHistoryRewriteAt(earliestEntry)) {
			markerTarget = earliestEntry;
		} else {
			for (let i = firstSignedAssistantIdx - 1; i >= start; i--) {
				const candidate = entries[i];
				if (candidate && canCarryHistoryRewriteAt(candidate)) {
					markerTarget = candidate;
					break;
				}
			}
		}
	}

	const entriesToSnapshot: SessionEntry[] = targets.map(target => target.entry);
	if (markerTarget) entriesToSnapshot.push(markerTarget);
	const snapshot = createPruneRollbackSnapshot(entriesToSnapshot, "prune images");
	const placeholderTokens = tokenizer.countTokens(PRUNED_IMAGE_PLACEHOLDER);
	let removed = 0;
	let tokensFreed = 0;
	const tokensFreedByEntry = new Map<SessionEntry, number>();
	for (const { entry, slots } of targets) {
		let entryFreed = 0;
		for (const slot of slots) {
			const beforeTokens = imageSlotTokens(slot, tokenizer);
			let slotFreed = 0;
			switch (slot.kind) {
				case "content": {
					slot.content[slot.index] = { type: "text", text: PRUNED_IMAGE_PLACEHOLDER };
					slotFreed = Math.max(0, beforeTokens - placeholderTokens);
					break;
				}
				case "fileMention": {
					slot.file.image = undefined;
					if (!slot.file.content) {
						slot.file.content = PRUNED_IMAGE_PLACEHOLDER;
						slotFreed = Math.max(0, beforeTokens - placeholderTokens);
					} else {
						slotFreed = beforeTokens;
					}
					break;
				}
				case "bashExecution": {
					if (slot.message.images) {
						slot.message.images.splice(slot.index, 1);
						if (slot.message.images.length === 0) slot.message.images = undefined;
					}
					slotFreed = beforeTokens;
					break;
				}
			}
			entryFreed += slotFreed;
			tokensFreed += slotFreed;
			removed++;
		}
		tokensFreedByEntry.set(entry, entryFreed);
		// Message entries keep a stable message identity across rebuilds; custom
		// messages are re-materialized on every build and cache nothing.
		if (entry.type === "message") invalidateMessageCache(entry.message);
	}

	if (firstSignedAssistantIdx >= 0 && markerTarget) {
		const rewriteAt = Math.max(Date.now(), maxSignedAssistantTimestamp);
		stampEntryHistoryRewriteAt(markerTarget, rewriteAt);
	}

	return { removed, tokensFreed, tokensFreedByEntry, snapshot };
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
 * ({@link formatPrunedToolResultsArtifact}). Snapshots the affected entries first.
 */
export function elideToolResultsInEntries(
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

	const items: Array<{ region: ToolResultShakeRegion; replacement: string; replacementTokens: number }> = [];
	const offloadedSections: OffloadedToolResultSection[] = [];
	const elidedIds = new Set<string>();
	for (let i = start; i < entries.length; i++) {
		const entry = entries[i];
		if (!isContextEntry(entry)) continue;
		const toolResult = getToolResultMessage(entry);
		if (!toolResult) continue;
		const targeted = requested.has(toolResult.toolCallId);
		if (!targeted && (minTokens === undefined || i >= recentStart)) continue;
		if (toolResult.prunedAt !== undefined) continue;
		if (isProtectedToolResult(toolResult, toolCallsById.get(toolResult.toolCallId), protectedTools)) continue;
		const fragments = textFragments(toolResult);
		if (fragments.length === 0) continue;
		const tokens = tokenizer.countTokens(fragments);
		if (!targeted && minTokens !== undefined && tokens < minTokens) continue;
		const section = items.length + 1;
		const label = summary.length > 0 ? summary : `${toolResult.toolName} output`;
		const replacement =
			options.artifactId === undefined
				? `[pruned: ${label}]`
				: `[pruned: ${label} — full output: ${spillUrl(options.artifactId)} (section ${section})]`;
		const replacementTokens = tokenizer.countTokens(replacement);
		// A placeholder at least as large as the output only grows the context.
		if (tokens <= replacementTokens) continue;
		const originalText = fragments.join("\n");
		items.push({
			region: {
				kind: "toolResult",
				entry: entry as SessionMessageEntry,
				tokens,
				originalText,
				label: toolResult.toolName,
			},
			replacement,
			replacementTokens,
		});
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
	if (items.length === 0) return { elided: 0, tokensFreed: 0, offloadedSections, skippedIds };

	const snapshot = createPruneRollbackSnapshot(
		items.map(item => item.region.entry),
		"elide tool results",
	);
	let tokensFreed = 0;
	const tokensFreedByEntry = new Map<SessionEntry, number>();
	for (const { region, replacement, replacementTokens } of items) {
		// Keeps non-text blocks, stamps `prunedAt`, and drops the message's cached counts.
		applyShakeRegion(region, replacement, replacementTokens);
		const freed = Math.max(0, region.tokens - replacementTokens);
		tokensFreed += freed;
		tokensFreedByEntry.set(region.entry, (tokensFreedByEntry.get(region.entry) ?? 0) + freed);
	}
	return { elided: items.length, tokensFreed, offloadedSections, skippedIds, tokensFreedByEntry, snapshot };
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
