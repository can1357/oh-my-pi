/**
 * Shared utilities for compaction and branch summarization.
 */

import type { Message, TextContent, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type Dialect, getDialectDefinition } from "@oh-my-pi/pi-ai/dialect";
import { escapeHarmonyControlTokens } from "@oh-my-pi/pi-ai/utils/harmony-leak";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import { prompt, splitPathAndSel, stringifyJson } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { AgentMessage, ReadTarget, ToolFileTargets } from "../types";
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

/** The one place a persisted result's untyped `details` are taken for the contract the `read` and `edit` tools fill. */
function fileTargets(result: ToolResultMessage | undefined): ToolFileTargets | null | undefined {
	return result?.details as ToolFileTargets | null | undefined;
}

/**
 * The file and selector a `read` call names: what the read tool recorded in {@link ToolFileTargets.readTarget} after
 * probing for literal filenames, else `path` split by the shared selector grammar.
 */
export function resolveReadTarget(path: string, result?: ToolResultMessage): ReadTarget {
	return fileTargets(result)?.readTarget ?? splitPathAndSel(path);
}

/** Index `toolResult` messages by `toolCallId`, for {@link extractFileOpsFromMessage}. */
export function collectToolResultsByCallId(messages: Iterable<AgentMessage>): Map<string, ToolResultMessage> {
	const byCallId = new Map<string, ToolResultMessage>();
	for (const message of messages) {
		if (message.role === "toolResult") byCallId.set(message.toolCallId, message);
	}
	return byCallId;
}

/**
 * Add the files an assistant message's `read`, `write` and `edit` calls touched to `fileOps`. The
 * {@link ToolFileTargets} on the calls' results in `toolResultsByCallId` win over the arguments; an edit that names
 * its files only inside a patch has no others. Any other message adds nothing.
 */
export function extractFileOpsFromMessage(
	message: AgentMessage,
	fileOps: snapcompact.FileOperations,
	toolResultsByCallId: ReadonlyMap<string, ToolResultMessage>,
): void {
	if (message.role !== "assistant") return;
	if (!("content" in message) || !Array.isArray(message.content)) return;

	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		if (!("type" in block) || block.type !== "toolCall") continue;
		if (!("arguments" in block) || !("name" in block)) continue;

		const args = block.arguments as Record<string, unknown> | undefined;
		if (!args) continue;

		const result = "id" in block && typeof block.id === "string" ? toolResultsByCallId.get(block.id) : undefined;
		const editedPaths = block.name === "edit" ? fileTargets(result)?.editedPaths : undefined;
		if (editedPaths) {
			for (const edited of editedPaths) fileOps.edited.add(edited);
			continue;
		}

		const path = typeof args.path === "string" ? args.path : undefined;
		if (!path) continue;

		// Internal URIs (conflict://, local://, history://, …) and
		// web URLs are not re-groundable files — keep them out of `<files>`.
		if (snapcompact.isUrlSchemePath(path)) continue;

		switch (block.name) {
			case "read":
				fileOps.read.add(resolveReadTarget(path, result).path);
				break;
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
	return prepareSummaryTranscript(messages, dialect, dropThinking).serialize();
}

/**
 * Resolve tool pairs across the entire region before counting or slicing
 * messages. A call and its result can land in different summary windows.
 */
export function prepareSummaryTranscript(messages: Message[], dialect?: Dialect, dropThinking = false) {
	const visible = prepareTranscriptMessages(messages, !!dialect && dropThinking);
	return {
		length: visible.length,
		serialize(start = 0, end = visible.length): string {
			const window = start === 0 && end === visible.length ? visible : visible.slice(start, end);
			const text = renderTranscript(window, dialect);
			return escapeSummaryBoundaryTags(dialect === "harmony" ? escapeHarmonyControlTokens(text) : text);
		},
	};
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
	return renderTranscript(prepareTranscriptMessages(messages, !!dialect && dropThinking), dialect);
}

function prepareTranscriptMessages(messages: Message[], dropThinking: boolean): Message[] {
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
			if (text) processed.push({ ...msg, content: [{ type: "text", text }] });
			continue;
		}
		processed.push(msg);
	}
	return processed;
}

function renderTranscript(messages: Message[], dialect?: Dialect): string {
	if (dialect) return getDialectDefinition(dialect).renderTranscript(messages);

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
			parts.push(`[Tool Result]: ${joinTextContent(msg.content, "")}`);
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
