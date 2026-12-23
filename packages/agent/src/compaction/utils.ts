/**
 * Shared utilities for compaction and branch summarization.
 */

import type { Message, TextContent, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type Dialect, getDialectDefinition } from "@oh-my-pi/pi-ai/dialect";
import { escapeHarmonyControlTokens } from "@oh-my-pi/pi-ai/utils/harmony-leak";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import { isRecord, prompt, splitPathAndSel, stringifyJson } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { AgentMessage } from "../types";
import type { SessionEntry } from "./entries";
import { getMessageFromEntry } from "./messages";
import summarizationSystemPrompt from "./prompts/summarization-system.md" with { type: "text" };

/** @deprecated Import these from `@oh-my-pi/snapcompact`. */
export {
	computeFileLists,
	createFileOps,
	type FileOperations,
	isUrlSchemePath,
	upsertFileOperations,
} from "@oh-my-pi/snapcompact";

/** @deprecated Use `upsertFileOperations("", readFiles, modifiedFiles, readSet)` from `@oh-my-pi/snapcompact`. */
export function formatFileOperations(
	readFiles: string[],
	modifiedFiles: string[],
	readSet?: ReadonlySet<string>,
): string {
	return snapcompact.upsertFileOperations("", readFiles, modifiedFiles, readSet);
}

/** Error text for a summarization call that hit its output limit (`stopReason: "length"`): partial text is never used. */
export function incompleteOutputError(prefix: string): string {
	return `${prefix}: model output ended incomplete (stopReason: length)`;
}

/**
 * Split a read-tool path into its base path and trailing selector, using the
 * shared `splitPathAndSel` grammar in `@oh-my-pi/pi-utils` so this package
 * peels exactly the selectors the read tool peels. The file-operations list
 * strips selectors via {@link stripReadSelector}, and the supersede-prune pass
 * keys on both parts via `readToolSupersedeKey`.
 */
export function splitReadSelector(path: string): { path: string; sel?: string } {
	return splitPathAndSel(path);
}

/**
 * Strip a trailing read-tool selector (`:50-200`, `:raw`, `:1-50:raw`, `:conflicts`, …)
 * so the same file read with different line ranges dedupes to one `<files>` entry
 * and matches its write/edit path when computing Read/Write/RW markers.
 */
export function stripReadSelector(path: string): string {
	return splitReadSelector(path).path;
}

/**
 * Resolve a `read` call's target file and trailing selector, preferring the
 * target and selector the read tool recorded on `result.details.readTarget`
 * after probing literal filesystem paths (so an existing literal file like
 * `notes:-60` stays `notes:-60` rather than peeling as a range of `notes`).
 * Falls back to {@link splitReadSelector} when no read-time target is present.
 */
export function resolveReadTarget(
	path: string,
	result?: Pick<ToolResultMessage, "details">,
): { path: string; sel?: string } {
	const details = result?.details;
	if (isRecord(details) && isRecord(details.readTarget)) {
		const targetPath = details.readTarget.path;
		if (typeof targetPath === "string" && targetPath.length > 0) {
			const sel = typeof details.readTarget.sel === "string" ? details.readTarget.sel : undefined;
			return sel !== undefined ? { path: targetPath, sel } : { path: targetPath };
		}
	}
	return splitReadSelector(path);
}

/** Index `toolResult` messages by `toolCallId` so file-operation extraction can consult read-time targets. */
export function collectToolResultsByCallId(messages: Iterable<AgentMessage>): Map<string, ToolResultMessage> {
	const byCallId = new Map<string, ToolResultMessage>();
	for (const message of messages) {
		if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			byCallId.set(message.toolCallId, message);
		}
	}
	return byCallId;
}

/** Index `toolResult` messages in `entries` (from `start` onward) by `toolCallId`. */
export function collectToolResultsFromEntries(
	entries: readonly SessionEntry[],
	start = 0,
): Map<string, ToolResultMessage> {
	const byCallId = new Map<string, ToolResultMessage>();
	for (let i = start; i < entries.length; i++) {
		const message = getMessageFromEntry(entries[i]);
		if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
			byCallId.set(message.toolCallId, message);
		}
	}
	return byCallId;
}

function addEditSource(file: unknown, fileOps: snapcompact.FileOperations): void {
	if (!isRecord(file) || file.isError || !isRecord(file.meta)) return;
	// Rejected updates have no diff. Moves, creates and deletions can land without changing any lines.
	if (!file.diff && !file.move && file.op !== "create" && file.op !== "delete") return;
	// toPerFileResult in coding-agent/src/edit/index.ts stores the display path here. sourcePath is the absolute pre-move path.
	const source = file.meta.source;
	if (!isRecord(source) || source.type !== "path" || typeof source.value !== "string") return;
	if (!snapcompact.isUrlSchemePath(source.value)) fileOps.edited.add(source.value);
}

/** Extract paths from tool calls and applied edits whose calls carry only an input string. */
export function extractFileOpsFromMessage(
	message: AgentMessage,
	fileOps: snapcompact.FileOperations,
	toolResultsByCallId?: ReadonlyMap<string, ToolResultMessage>,
): void {
	if (message.role === "toolResult" && message.toolName === "edit" && isRecord(message.details)) {
		// A partial edit reports an error for the call but still returns the diffs that landed.
		if (message.isError && !message.details.rejected) return;
		const { perFileResults } = message.details;
		if (Array.isArray(perFileResults)) {
			for (const file of perFileResults) addEditSource(file, fileOps);
		} else {
			addEditSource(message.details, fileOps);
		}
		return;
	}
	if (message.role !== "assistant") return;
	if (!("content" in message) || !Array.isArray(message.content)) return;

	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		if (!("type" in block) || block.type !== "toolCall") continue;
		if (!("arguments" in block) || !("name" in block)) continue;

		const args = block.arguments as Record<string, unknown> | undefined;
		if (!args) continue;

		const path = typeof args.path === "string" ? args.path : undefined;
		if (!path) continue;

		// Internal URIs (conflict://, local://, history://, …) and
		// web URLs are not re-groundable files — keep them out of `<files>`.
		if (snapcompact.isUrlSchemePath(path)) continue;

		switch (block.name) {
			case "read": {
				const callId = "id" in block && typeof block.id === "string" ? block.id : undefined;
				const targetPath = resolveReadTarget(path, callId ? toolResultsByCallId?.get(callId) : undefined).path;
				if (!snapcompact.isUrlSchemePath(targetPath)) fileOps.read.add(targetPath);
				break;
			}
			case "write":
				fileOps.written.add(path);
				break;
			case "edit":
				fileOps.edited.add(path);
				break;
		}
	}
}

// ============================================================================
// Message Serialization
// ============================================================================

/** Maximum characters for a tool result in serialized summaries. */
const TOOL_RESULT_MAX_CHARS = 2000;

/**
 * Truncate tool results to the same representation used in summarization prompts.
 */
/** A tool result's text as the summarizer sees it: text blocks joined and truncated; "" when it has none. */
export function toolResultSummaryText(content: readonly (TextContent | { type: string })[]): string {
	const text = joinTextContent(content, "");
	return text ? truncateToolResultForSummary(text) : "";
}

/** Adds the files a previous pi-generated summary recorded (read and modified) to `fileOps`, for cumulative tracking. */
export function addSummaryFileOps(
	fileOps: snapcompact.FileOperations,
	details: { readFiles: readonly string[]; modifiedFiles: readonly string[] },
): void {
	if (Array.isArray(details.readFiles)) {
		for (const f of details.readFiles) fileOps.read.add(f);
	}
	if (Array.isArray(details.modifiedFiles)) {
		for (const f of details.modifiedFiles) fileOps.edited.add(f);
	}
}

export function truncateToolResultForSummary(text: string): string {
	if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
	const truncatedChars = text.length - TOOL_RESULT_MAX_CHARS;
	return `${text.slice(0, TOOL_RESULT_MAX_CHARS)}\n\n[... ${truncatedChars} more characters truncated]`;
}

const SUMMARY_BOUNDARY_TAG_RE = /<\s*\/?\s*(?:conversation|previous-summary)\s*>/gi;

/** Keep untrusted summary input from closing or impersonating harness-owned boundaries. */
export function escapeSummaryBoundaryTags(text: string): string {
	return text.replace(SUMMARY_BOUNDARY_TAG_RE, tag => `&lt;${tag.slice(1)}`);
}

/**
 * Serialize LLM messages as plain summary input without provider control tokens.
 * `dropThinking` is the summarizer's resolved `classifier-cot-extraction` policy.
 */
export function serializeConversationForSummary(messages: Message[], dialect?: Dialect, dropThinking = false): string {
	const conversation = serializeConversation(messages, dialect, dropThinking);
	const escaped = dialect === "harmony" ? escapeHarmonyControlTokens(conversation) : conversation;
	return escapeSummaryBoundaryTags(escaped);
}

/**
 * Serialize LLM messages to transcript text.
 * Call convertToLlm() first to handle custom message types.
 * `dropThinking` omits assistant reasoning from dialect transcripts: set it from
 * the reader's resolved `classifier-cot-extraction` catalog policy (Claude's
 * classifier refuses inputs that reproduce the model's own reasoning as text,
 * "reasoning_extraction"). Reasoning is ephemeral and low-signal for a summary.
 */
export function serializeConversation(messages: Message[], dialect?: Dialect, dropThinking = false): string {
	// Tool results flagged contextually useless (and their paired calls) are
	// dropped from the serialized text: the source region is discarded after
	// summarization anyway, so excluding them costs nothing and keeps garbage
	// out of the summary input.
	const uselessCallIds = new Set<string>();
	for (const msg of messages) {
		if (msg.role === "toolResult" && msg.useless === true && msg.isError !== true) {
			uselessCallIds.add(msg.toolCallId);
		}
	}
	if (dialect) {
		const processed: Message[] = [];
		for (const msg of messages) {
			if (msg.role === "assistant") {
				const content = msg.content.filter(
					block =>
						(block.type !== "toolCall" || !uselessCallIds.has(block.id)) &&
						(!dropThinking || block.type !== "thinking"),
				);
				if (content.length > 0) processed.push(content.length === msg.content.length ? msg : { ...msg, content });
				continue;
			}
			if (msg.role === "toolResult") {
				if (uselessCallIds.has(msg.toolCallId)) continue;
				const text = toolResultSummaryText(msg.content);
				if (!text) continue;
				processed.push({ ...msg, content: [{ type: "text", text }] });
				continue;
			}
			processed.push(msg);
		}
		return getDialectDefinition(dialect).renderTranscript(processed);
	}

	const parts: string[] = [];
	for (const msg of messages) {
		if (msg.role === "user") {
			const content = typeof msg.content === "string" ? msg.content : joinTextContent(msg.content, "");
			if (content) parts.push(`[User]: ${content}`);
		} else if (msg.role === "assistant") {
			const textParts: string[] = [];
			const thinkingParts: string[] = [];
			const toolCalls: ToolCall[] = [];

			for (const block of msg.content) {
				if (block.type === "text") {
					textParts.push(block.text);
				} else if (block.type === "thinking") {
					thinkingParts.push(block.thinking);
				} else if (block.type === "toolCall") {
					if (uselessCallIds.has(block.id)) continue;
					toolCalls.push(block);
				}
			}

			if (thinkingParts.length > 0) {
				parts.push(`[Think]: ${thinkingParts.join("\n")}`);
			}
			if (textParts.length > 0) {
				parts.push(`[Assistant]: ${textParts.join("\n")}`);
			}
			if (toolCalls.length > 0) {
				parts.push(`[Tool Call]: ${renderToolCalls(toolCalls)}`);
			}
		} else if (msg.role === "toolResult") {
			if (uselessCallIds.has(msg.toolCallId)) continue;
			const text = toolResultSummaryText(msg.content);
			if (text) parts.push(`[Tool Result]: ${text}`);
		}
	}

	return parts.join("\n\n");
}

/**
 * Render an assistant turn's tool calls as a compact `name(args)` list for the
 * legacy serializer.
 */
function renderToolCalls(calls: ToolCall[]): string {
	return calls
		.map(call => {
			const argsStr = Object.entries(call.arguments as Record<string, unknown>)
				.map(([k, v]) => `${k}=${stringifyJson(v) ?? "null"}`)
				.join(", ");
			return `${call.name}(${argsStr})`;
		})
		.join("; ");
}

// ============================================================================
// Summarization System Prompt
// ============================================================================

export const SUMMARIZATION_SYSTEM_PROMPT = prompt.render(summarizationSystemPrompt);
